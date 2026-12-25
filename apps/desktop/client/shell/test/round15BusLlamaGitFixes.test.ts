import { createHash } from 'node:crypto';
import fs, { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LLAMA_DECISION_SOURCE_REVISION } from '@closure/model-protocols';
import { promiseRegistrySchema } from '@closure/shared-contracts';
import { rmBestEffort } from './rmBestEffort';

const harness = await vi.hoisted(async () => {
  const fsMod = await import('node:fs');
  const osMod = await import('node:os');
  const pathMod = await import('node:path');
  const tempHome = fsMod.realpathSync.native(
    fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), 'closure-r15-bus-llama-git-')),
  );
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const callOrder: string[] = [];
  return {
    tempHome,
    handlers,
    callOrder,
    appRoot: pathMod.join(tempHome, 'app-root'),
    userRoot: pathMod.join(tempHome, 'user-data'),
  };
});

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const patched = { ...actual, homedir: () => harness.tempHome };
  return { ...patched, default: patched };
});

vi.mock('electron', () => ({
  app: {
    getAppPath: () => harness.appRoot,
    getPath: () => harness.userRoot,
    isPackaged: false,
    getVersion: () => '0.5.0',
  },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: {
    handle: vi.fn((channel: string, fn: (...args: unknown[]) => unknown) => {
      harness.handlers.set(channel, fn);
    }),
    removeHandler: vi.fn((channel: string) => {
      harness.handlers.delete(channel);
    }),
  },
  dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
  shell: { trashItem: vi.fn(async (p: string) => rmSync(p, { recursive: true, force: true })) },
  safeStorage: {
    isEncryptionAvailable: vi.fn(() => false),
    encryptString: vi.fn(),
    decryptString: vi.fn(),
  },
}));

vi.mock('../main/ipc/modelGatewayIpc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../main/ipc/modelGatewayIpc')>()),
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => null,
  resolveSummaryModel: () => null,
  resolveModel: () => null,
}));

vi.mock('../main/ipc/milestoneCheckpointService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../main/ipc/milestoneCheckpointService')>();
  return {
    ...actual,
    createMilestoneCheckpoint: vi.fn(async () => ({
      committed: false,
      skipped: true,
      reason: 'not-git-repo' as const,
    })),
  };
});

vi.mock('@closure/desktop-agent', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@closure/desktop-agent')>()),
  SHELL_EFFECT_EVIDENCE_ADAPTER: 'shell-effect-evidence-v1',
  classifyTool: () => 'read' as const,
  currentChainNodeScope: () => undefined,
  currentNativeChapterOperation: () => undefined,
  sanitizePersonaQuirksFromText: (text: string) => ({ text, strippedCount: 0, matchedLabels: [] }),
  disposeAllSessionTranscriptSinks: vi.fn(),
  setBundledSkillsRoots: vi.fn(),
  setPromptsBaseDir: vi.fn(),
}));

vi.mock('../main/db/derivedIndexBus', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../main/db/derivedIndexBus')>();
  return {
    ...actual,
    cancelAndDrainProject: vi.fn(async (projectDir: string) => {
      harness.callOrder.push(`drain:${path.resolve(projectDir)}`);
      return actual.cancelAndDrainProject(projectDir);
    }),
  };
});

vi.mock('../main/db/projectDatabase', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../main/db/projectDatabase')>();
  return {
    ...actual,
    closeProjectSqliteDatabase: vi.fn((projectDir: string) => {
      harness.callOrder.push(`close:${path.resolve(projectDir)}`);
      return actual.closeProjectSqliteDatabase(projectDir);
    }),
  };
});

import { closeAllDbs } from '../main/db/index';
import {
  cancelAndDrainProject,
  disposeDerivedIndexBus,
  getDerivedIndexBus,
} from '../main/db/derivedIndexBus';
import {
  closeProjectSqliteDatabase,
  openProjectSqliteDatabase,
  resolveProjectSqlitePath,
} from '../main/db/projectDatabase';
import { ensureProject } from '../main/db/projectRepository';
import { allowPath } from '../main/core/pathGuard';
import {
  publishDerivedPathMutationBestEffort,
  publishDerivedSourceFileBestEffort,
  registerProjectFileIpc,
} from '../main/ipc/projectFileIpc';
import {
  isShowcaseSandboxTarget,
  SHOWCASE_SANDBOX_SUBDIR,
} from '../main/core/showcaseExecutionPolicy';
import { executeSafeDelete, restoreTrashEntry } from '../main/ipc/safeDeleteCoordinator';
import { chapterWriteHandler } from '../main/ipc/toolHandlers/chapterHandlers';
import { applyAndPersistSettingMd } from '../main/ipc/toolHandlers/settingMdHandlers';
import { writeFileHandler } from '../main/ipc/toolHandlers/fileHandlers';
import { createNode, executeGitBranchSwitchDirect, initRepo } from '../main/ipc/gitIpc';
import { createEmptyProjectDocument, loadProject, saveProject } from '../main/sync';
import type { LocalLlamaCatalog } from '../main/model/localLlama/catalog';
import {
  probeInstalledLocalLlamaRuntime,
  resolveProductionLocalLlamaPaths,
} from '../main/model/localLlama/production';
import afterPackSlim from '../build/afterPackSlim.mjs';

const mainFrame = { isDestroyed: () => false };
const invokeEvent = {
  sender: { id: 1, mainFrame, isDestroyed: () => false },
  senderFrame: mainFrame,
};

function getIpcHandler(channel: string): (...args: unknown[]) => Promise<unknown> {
  const fn = harness.handlers.get(channel);
  if (!fn) throw new Error(`Missing IPC handler: ${channel}`);
  return fn as (...args: unknown[]) => Promise<unknown>;
}

function makeProjectFixture(
  name: string,
  opts?: { withForeshadow?: boolean },
): { projectDir: string; projectId: string } {
  const rawDir = path.join(
    harness.tempHome,
    'projects',
    `${name}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
  );
  mkdirSync(path.join(rawDir, 'chapters'), { recursive: true });
  mkdirSync(path.join(rawDir, 'settings'), { recursive: true });
  const projectDir = fs.realpathSync.native(rawDir);
  allowPath(projectDir);

  const doc = createEmptyProjectDocument(name, 'novel');
  doc.novel = {
    ...(doc.novel ?? {}),
    chapters: [
      {
        id: 'ch01',
        title: '第一章 启程',
        sort_order: 1,
        word_count: 10,
        sections: [
          {
            id: 'sec_01',
            title: '正文',
            sort_order: 1,
            content_file: 'chapters/ch01.md',
            word_count: 10,
          },
        ],
      },
    ],
  };
  if (opts?.withForeshadow) {
    doc.promise_registry = promiseRegistrySchema.parse({
      promises: [
        {
          id: 'p-iron-key',
          title: '铁钥匙的秘密',
          summary: '主角在第一章拾得生锈铁钥匙',
          status: 'open',
          importance: 0.8,
          related_asset_ids: [],
        },
      ],
      beats: [
        {
          id: 'beat-plant-1',
          promiseId: 'p-iron-key',
          kind: 'plant',
          sceneRef: 'ch01',
          note: '开篇埋笔',
        },
      ],
    });
  }
  saveProject(projectDir, doc);
  const reg = ensureProject({
    path: projectDir,
    localFingerprint: projectDir,
    name,
    type: 'novel',
  });
  return { projectDir, projectId: reg.projectId };
}

function readActiveDerivedFiles(
  projectDir: string,
): Array<{ file_rel_path: string; rating_scope: string }> {
  const db = openProjectSqliteDatabase(projectDir);
  const meta = db.prepare('SELECT active_generation FROM project_meta WHERE singleton = 1').get() as
    | { active_generation: number }
    | undefined;
  const gen = meta?.active_generation ?? 0;
  return db
    .prepare(
      'SELECT file_rel_path, rating_scope FROM derived_index_files WHERE generation_id = ? ORDER BY file_rel_path ASC',
    )
    .all(gen) as Array<{ file_rel_path: string; rating_scope: string }>;
}

function readActiveDerivedChunkPaths(projectDir: string): string[] {
  const db = openProjectSqliteDatabase(projectDir);
  const meta = db.prepare('SELECT active_generation FROM project_meta WHERE singleton = 1').get() as
    | { active_generation: number }
    | undefined;
  const gen = meta?.active_generation ?? 0;
  const rows = db
    .prepare(
      'SELECT DISTINCT file_rel_path FROM derived_index_chunks WHERE generation_id = ? ORDER BY file_rel_path ASC',
    )
    .all(gen) as Array<{ file_rel_path: string }>;
  return rows.map((r) => r.file_rel_path);
}

function writeCatalogRuntimeFixture(
  baseDir: string,
  target: { platform: string; arch: string },
  opts?: { createExe?: boolean },
): void {
  const runtimeRoot = path.join(baseDir, 'runtime');
  mkdirSync(runtimeRoot, { recursive: true });
  const exeName = target.platform === 'win32' ? 'llama-server.exe' : 'llama-server';
  const exeBytes =
    target.platform === 'linux'
      ? Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), Buffer.from('-fixture-llama')])
      : Buffer.from('MZ-fixture-llama');
  const licBytes = Buffer.from('MIT');
  if (opts?.createExe !== false) {
    writeFileSync(path.join(runtimeRoot, exeName), exeBytes, { mode: 0o755 });
  }
  writeFileSync(path.join(runtimeRoot, 'LICENSE'), licBytes);
  const catalog: LocalLlamaCatalog = {
    version: 1,
    serverRevision: LLAMA_DECISION_SOURCE_REVISION,
    buildId: `${target.platform}-${target.arch}-fixture`,
    target: {
      platform: target.platform as LocalLlamaCatalog['target']['platform'],
      arch: target.arch as LocalLlamaCatalog['target']['arch'],
      backend: 'cpu',
    },
    executable: exeName,
    runtimeLicense: 'LICENSE',
    runtimeFiles: [
      {
        path: exeName,
        bytes: exeBytes.length,
        sha256: createHash('sha256').update(exeBytes).digest('hex'),
      },
      {
        path: 'LICENSE',
        bytes: licBytes.length,
        sha256: createHash('sha256').update(licBytes).digest('hex'),
      },
    ],
    model: {
      id: 'fixture-decision',
      revision: 'rev-1',
      gguf: 'fixture.gguf',
      license: 'LICENSE',
      files: [
        {
          path: 'fixture.gguf',
          bytes: 4,
          sha256: createHash('sha256').update('GGUF').digest('hex'),
        },
        {
          path: 'LICENSE',
          bytes: licBytes.length,
          sha256: createHash('sha256').update(licBytes).digest('hex'),
        },
      ],
      questionTypes: ['choice'],
      maxChoices: 255,
      noBatching: true,
    },
    port: 18080,
    contextSize: 4096,
    threads: 1,
    gpuLayers: 0,
  };
  writeFileSync(path.join(baseDir, 'catalog.json'), JSON.stringify(catalog), 'utf8');
}

describe('Round 15 (Convergence #11) — DerivedIndexBus closure, local-llama cross-arch, Git branch switch drain', () => {
  beforeEach(() => {
    harness.handlers.clear();
    harness.callOrder.length = 0;
  });

  afterEach(async () => {
    await disposeDerivedIndexBus();
    closeAllDbs();
  });

  afterAll(async () => {
    await disposeDerivedIndexBus();
    closeAllDbs();
    rmBestEffort(harness.tempHome);
  });

  it('P1-1a: Agent chapter_write, write_file, and applyAndPersistSettingMd publish to DerivedIndexBus with accurate dual-track ratingScope (excluding 00000)', async () => {
    const { projectDir } = makeProjectFixture('agent-write-bus');
    writeFileSync(
      path.join(projectDir, 'settings', 'writing-rules.json'),
      JSON.stringify({ bookDistributionProfile: 'dual_track_hybrid' }),
      'utf8',
    );
    const abort = new AbortController().signal;

    await chapterWriteHandler({
      sessionId: 'test-session',
      abort,
      params: { chapterId: 'ch01', content: '# 第一章\n\n主角在晨雾中推开青铜门。' },
      projectDir,
    });
    await getDerivedIndexBus().waitForIdle(projectDir);

    expect(readActiveDerivedFiles(projectDir)).toEqual([
      { file_rel_path: 'chapters/ch01.md', rating_scope: 'general' },
    ]);
    expect(readActiveDerivedChunkPaths(projectDir)).toEqual(['chapters/ch01.md']);

    // Agent write_file: R18 chapter (with ch02 registered as internal_unlocked on dual_track_hybrid) + general setting + non-indexed scratch file
    writeFileSync(
      path.join(projectDir, 'settings', 'chapter-rule-overrides.json'),
      JSON.stringify({ ch02: { distributionMode: 'internal_unlocked' } }),
      'utf8',
    );
    const docForCh02 = loadProject(projectDir)!;
    docForCh02.novel = {
      ...(docForCh02.novel ?? {}),
      chapters: [
        ...(docForCh02.novel?.chapters ?? []),
        {
          id: 'ch02',
          title: '第二章 暗夜支线',
          sort_order: 2,
          word_count: 10,
          distribution_mode: 'internal_unlocked',
          sections: [
            {
              id: 'sec_02',
              title: '正文',
              sort_order: 1,
              content_file: 'chapters/ch02.md',
              word_count: 10,
            },
          ],
        },
      ],
    };
    saveProject(projectDir, docForCh02);
    await writeFileHandler({
      sessionId: 'test-session',
      abort,
      readContext: { targetChapterId: 'ch02' } as never,
      params: {
        filePath: 'chapters/ch02.md',
        content: '---\ntags: [R18]\n---\n\n# 第二章 暗夜支线\n\n仅成人轨内容段落。',
      },
      projectDir,
    });
    await writeFileHandler({
      sessionId: 'test-session',
      abort,
      params: {
        filePath: 'settings/magic-system.md',
        content: '---\ntitle: 术法体系\n---\n\n灵力流转依赖星辰共鸣。',
      },
      projectDir,
    });
    await writeFileHandler({
      sessionId: 'test-session',
      abort,
      params: { filePath: 'notes/scratch.txt', content: '不应进入 DerivedIndexBus 的草稿。' },
      projectDir,
    });
    await getDerivedIndexBus().waitForIdle(projectDir);

    expect(readActiveDerivedFiles(projectDir)).toEqual([
      { file_rel_path: 'chapters/ch01.md', rating_scope: 'general' },
      { file_rel_path: 'chapters/ch02.md', rating_scope: 'adult_only' },
      { file_rel_path: 'settings/magic-system.md', rating_scope: 'general' },
    ]);

    // applyAndPersistSettingMd
    const settingRes = await applyAndPersistSettingMd(projectDir, 'world-lore', [
      { op: 'create_file', title: '世界观', content: '旧大陆沉没于千年之前的星坠事件。' },
    ]);
    expect(settingRes.ok).toBe(true);
    await getDerivedIndexBus().waitForIdle(projectDir);

    expect(readActiveDerivedChunkPaths(projectDir)).toContain('settings/world-lore.md');
    expect(readActiveDerivedChunkPaths(projectDir)).not.toContain('notes/scratch.txt');

    // Negative: real 00000 showcase sandbox must never publish or create project.sqlite
    const showcaseDir = path.join(harness.tempHome, SHOWCASE_SANDBOX_SUBDIR);
    mkdirSync(path.join(showcaseDir, 'chapters'), { recursive: true });
    const showcaseChapterPath = path.join(showcaseDir, 'chapters', 'ch01.md');
    writeFileSync(showcaseChapterPath, '# 示范书章节', 'utf8');
    expect(isShowcaseSandboxTarget(showcaseDir)).toBe(true);
    await publishDerivedSourceFileBestEffort(showcaseDir, showcaseChapterPath, '# 示范书章节');
    await publishDerivedPathMutationBestEffort(showcaseDir, [showcaseChapterPath]);
    expect(await getDerivedIndexBus().waitForIdle(showcaseDir)).toBeNull();
    expect(getDerivedIndexBus().getSnapshot(showcaseDir)).toBeNull();
    expect(existsSync(resolveProjectSqlitePath(showcaseDir))).toBe(false);
  });

  it('P1-1b: restoreTrashEntry re-projects project_foreshadow_items and publishes restored chapters/*.md & settings/*.md to DerivedIndexBus', async () => {
    const { projectDir, projectId } = makeProjectFixture('trash-restore-bus', {
      withForeshadow: true,
    });
    const ch01Path = path.join(projectDir, 'chapters', 'ch01.md');
    writeFileSync(ch01Path, '# 第一章 启程\n\n主角拾得生锈铁钥匙，踏入迷雾。', 'utf8');
    await publishDerivedSourceFileBestEffort(projectDir, ch01Path);
    await getDerivedIndexBus().waitForIdle(projectDir);
    expect(readActiveDerivedChunkPaths(projectDir)).toEqual(['chapters/ch01.md']);

    // Safe-delete ch01 (archives to trash and cleans chapter derived rows from project.sqlite)
    const delRes = await executeSafeDelete({
      projectPath: projectDir,
      target: { kind: 'chapter', id: 'ch01' },
      chapterPolicy: 'preserve_gap_freeze',
    });
    expect(delRes.ok).toBe(true);
    expect(delRes.opId).toBeTruthy();
    expect(existsSync(ch01Path)).toBe(false);

    // Wipe project_foreshadow_items to prove restoreTrashEntry re-projects it with projectDir
    const pDbBefore = openProjectSqliteDatabase(projectDir);
    pDbBefore.prepare('DELETE FROM project_foreshadow_items WHERE project_id = ?').run(projectId);
    expect(
      (
        pDbBefore
          .prepare('SELECT COUNT(*) as c FROM project_foreshadow_items WHERE project_id = ?')
          .get(projectId) as { c: number }
      ).c,
    ).toBe(0);

    // Restore from trash
    const restoreRes = await restoreTrashEntry({
      projectPath: projectDir,
      opId: delRes.opId,
    });
    expect(restoreRes.ok).toBe(true);
    expect(restoreRes.restored).toBe(true);
    expect(existsSync(ch01Path)).toBe(true);

    await getDerivedIndexBus().waitForIdle(projectDir);

    // 1. DerivedIndexBus re-indexed the restored chapter
    expect(readActiveDerivedChunkPaths(projectDir)).toEqual(['chapters/ch01.md']);

    // 2. reindexForeshadowRegistry received projectDir and restored project_foreshadow_items projection
    const pDbAfter = openProjectSqliteDatabase(projectDir);
    const foreshadowRows = pDbAfter
      .prepare('SELECT item_id, title FROM project_foreshadow_items WHERE project_id = ?')
      .all(projectId) as Array<{ item_id: string; title: string }>;
    expect(foreshadowRows.some((r) => r.item_id === 'p-iron-key')).toBe(true);
  });

  it('P1-1c: file tree delete/rename/move (single file and whole directory) evicts stale ghost chunks and reuses hashes on rename', async () => {
    const { projectDir } = makeProjectFixture('file-tree-bus');
    registerProjectFileIpc({
      trashItem: async (targetPath: string) => rmSync(targetPath, { recursive: true, force: true }),
    });
    const renameEntry = getIpcHandler('project:rename-entry');
    const moveFile = getIpcHandler('project:move-file');
    const deleteFile = getIpcHandler('project:delete-file');
    const deleteEntry = getIpcHandler('project:delete-entry');

    mkdirSync(path.join(projectDir, 'chapters', 'arc1'), { recursive: true });
    mkdirSync(path.join(projectDir, 'settings', 'sub'), { recursive: true });
    const chA = path.join(projectDir, 'chapters', 'ch_a.md');
    const chSub = path.join(projectDir, 'chapters', 'arc1', 'ch_sub.md');
    const st1 = path.join(projectDir, 'settings', 's1.md');
    const stSub = path.join(projectDir, 'settings', 'sub', 's2.md');
    writeFileSync(chA, '# 甲章\n\n固定段落用于校验重命名向量与哈希复用。', 'utf8');
    writeFileSync(chSub, '# 卷一子章\n\n子目录中的章节正文。', 'utf8');
    writeFileSync(st1, '---\ntitle: 设定一\n---\n\n山海经纬设定正文。', 'utf8');
    writeFileSync(stSub, '---\ntitle: 子目录设定\n---\n\n深层设定内容。', 'utf8');

    for (const f of [chA, chSub, st1, stSub]) {
      await publishDerivedSourceFileBestEffort(projectDir, f);
    }
    await getDerivedIndexBus().waitForIdle(projectDir);
    expect(readActiveDerivedChunkPaths(projectDir)).toEqual([
      'chapters/arc1/ch_sub.md',
      'chapters/ch_a.md',
      'settings/s1.md',
      'settings/sub/s2.md',
    ]);

    // 1. project:rename-entry single chapter -> old path evicted, new path indexed with hash reuse
    const chB = path.join(projectDir, 'chapters', 'ch_b.md');
    expect(await renameEntry(invokeEvent, chA, chB)).toBe(true);
    const renameSnap = await getDerivedIndexBus().waitForIdle(projectDir);
    expect(renameSnap?.renamedFileReuses).toBeGreaterThanOrEqual(1);
    expect(readActiveDerivedChunkPaths(projectDir)).toContain('chapters/ch_b.md');
    expect(readActiveDerivedChunkPaths(projectDir)).not.toContain('chapters/ch_a.md');

    // 2. project:move-file setting -> old path evicted, new path indexed
    await moveFile(invokeEvent, projectDir, 'settings/s1.md', 'settings/s1_moved.md');
    await getDerivedIndexBus().waitForIdle(projectDir);
    expect(readActiveDerivedChunkPaths(projectDir)).toContain('settings/s1_moved.md');
    expect(readActiveDerivedChunkPaths(projectDir)).not.toContain('settings/s1.md');

    // 3. project:rename-entry whole directory chapters/arc1 -> chapters/arc2
    expect(
      await renameEntry(
        invokeEvent,
        path.join(projectDir, 'chapters', 'arc1'),
        path.join(projectDir, 'chapters', 'arc2'),
      ),
    ).toBe(true);
    await getDerivedIndexBus().waitForIdle(projectDir);
    expect(readActiveDerivedChunkPaths(projectDir)).toContain('chapters/arc2/ch_sub.md');
    expect(readActiveDerivedChunkPaths(projectDir)).not.toContain('chapters/arc1/ch_sub.md');

    // 4. project:delete-file single chapter
    expect(await deleteFile(invokeEvent, projectDir, 'chapters/ch_b.md')).toBe(true);
    await getDerivedIndexBus().waitForIdle(projectDir);
    expect(readActiveDerivedChunkPaths(projectDir)).not.toContain('chapters/ch_b.md');

    // 5. project:delete-entry whole directory settings/sub
    expect(await deleteEntry(invokeEvent, path.join(projectDir, 'settings', 'sub'))).toBe(true);
    await getDerivedIndexBus().waitForIdle(projectDir);
    expect(readActiveDerivedChunkPaths(projectDir)).toEqual([
      'chapters/arc2/ch_sub.md',
      'settings/s1_moved.md',
    ]);
  });

  it('P1-2: resolveProductionLocalLlamaPaths falls back to userData on cross-arch/unusable bundled catalog and afterPackSlim removes mismatched catalog.json', async () => {
    const resRoot = mkdtempSync(path.join(harness.tempHome, 'llama-res-'));
    const userRoot = mkdtempSync(path.join(harness.tempHome, 'llama-user-'));
    const foreignArch = process.arch === 'x64' ? 'arm64' : 'x64';

    // 1. Cross-arch bundled catalog (e.g. win32/arm64 on win32/x64) + valid user runtime -> MUST select 'user'
    writeCatalogRuntimeFixture(
      path.join(resRoot, 'local-llama'),
      { platform: process.platform, arch: foreignArch },
      { createExe: true },
    );
    writeCatalogRuntimeFixture(
      path.join(userRoot, 'local-llama'),
      { platform: process.platform, arch: process.arch },
      { createExe: true },
    );

    const resolvedCrossArch = resolveProductionLocalLlamaPaths(resRoot, userRoot);
    expect(resolvedCrossArch.source).toBe('user');
    expect(resolvedCrossArch.baseDir).toBe(path.join(userRoot, 'local-llama'));

    harness.appRoot = path.dirname(resRoot);
    harness.userRoot = userRoot;
    expect(probeInstalledLocalLlamaRuntime()).toBe(true);

    // 2. Matching-arch bundled catalog WITHOUT executable -> STILL unusable -> MUST fall back to 'user'
    rmSync(path.join(resRoot, 'local-llama', 'runtime'), { recursive: true, force: true });
    writeCatalogRuntimeFixture(
      path.join(resRoot, 'local-llama'),
      { platform: process.platform, arch: process.arch },
      { createExe: false },
    );
    const resolvedMissingExe = resolveProductionLocalLlamaPaths(resRoot, userRoot);
    expect(resolvedMissingExe.source).toBe('user');

    // 3. Matching-arch bundled catalog WITH real executable -> prefers 'bundled'
    writeCatalogRuntimeFixture(
      path.join(resRoot, 'local-llama'),
      { platform: process.platform, arch: process.arch },
      { createExe: true },
    );
    const resolvedUsableBundled = resolveProductionLocalLlamaPaths(resRoot, userRoot);
    expect(resolvedUsableBundled.source).toBe('bundled');
    expect(resolvedUsableBundled.baseDir).toBe(path.join(resRoot, 'local-llama'));

    // 4. afterPackSlim on Win-ARM64 removes BOTH mismatched runtime/ AND catalog.json (and empty local-llama dir)
    const armOutDir = mkdtempSync(path.join(harness.tempHome, 'afterpack-arm64-'));
    const writePackFile = (rootDir: string, rel: string, data: string | Buffer) => {
      const full = path.join(rootDir, rel);
      mkdirSync(path.dirname(full), { recursive: true });
      writeFileSync(full, data);
      return full;
    };
    writePackFile(
      armOutDir,
      'resources/visual-kb/visual-dictionary.sqlite',
      Buffer.from('SQLite format 3\0'),
    );
    const mismatchedCatalog = writePackFile(
      armOutDir,
      'resources/local-llama/catalog.json',
      JSON.stringify({ target: { platform: 'win32', arch: 'x64', backend: 'cpu' } }),
    );
    const mismatchedExe = writePackFile(
      armOutDir,
      'resources/local-llama/runtime/llama-server.exe',
      'MZ',
    );

    await afterPackSlim({ appOutDir: armOutDir, electronPlatformName: 'win32', arch: 3 });

    expect(existsSync(mismatchedExe)).toBe(false);
    expect(existsSync(mismatchedCatalog)).toBe(false);
    expect(existsSync(path.join(armOutDir, 'resources/local-llama'))).toBe(false);

    // 5. afterPackSlim keeps non-empty local-llama dir if unrelated file exists, while still pruning mismatched catalog.json
    const armKeepDir = mkdtempSync(path.join(harness.tempHome, 'afterpack-arm64-nonempty-'));
    writePackFile(
      armKeepDir,
      'resources/visual-kb/visual-dictionary.sqlite',
      Buffer.from('SQLite format 3\0'),
    );
    const mismatchedCatalog2 = writePackFile(
      armKeepDir,
      'resources/local-llama/catalog.json',
      JSON.stringify({ target: { platform: 'win32', arch: 'x64', backend: 'cpu' } }),
    );
    const keepNote = writePackFile(armKeepDir, 'resources/local-llama/README.txt', 'keep');
    writePackFile(armKeepDir, 'resources/local-llama/runtime/llama-server.exe', 'MZ');

    await afterPackSlim({ appOutDir: armKeepDir, electronPlatformName: 'win32', arch: 'arm64' });

    expect(existsSync(mismatchedCatalog2)).toBe(false);
    expect(existsSync(path.join(armKeepDir, 'resources/local-llama/runtime'))).toBe(false);
    expect(existsSync(keepNote)).toBe(true);

    // 6. afterPackSlim on matching Win-x64 retains BOTH runtime/ and catalog.json
    const x64OutDir = mkdtempSync(path.join(harness.tempHome, 'afterpack-x64-'));
    writePackFile(
      x64OutDir,
      'resources/visual-kb/visual-dictionary.sqlite',
      Buffer.from('SQLite format 3\0'),
    );
    const matchedCatalog = writePackFile(
      x64OutDir,
      'resources/local-llama/catalog.json',
      JSON.stringify({ target: { platform: 'win32', arch: 'x64', backend: 'cpu' } }),
    );
    const matchedExe = writePackFile(
      x64OutDir,
      'resources/local-llama/runtime/llama-server.exe',
      'MZ',
    );

    await afterPackSlim({ appOutDir: x64OutDir, electronPlatformName: 'win32', arch: 1 });

    expect(existsSync(matchedCatalog)).toBe(true);
    expect(existsSync(matchedExe)).toBe(true);

    // 7. afterPackSlim on non-Windows (darwin-arm64) prunes foreign agy-bridge/native dirs AND legacy manifest.json + empty runtime/
    const darwinOutDir = mkdtempSync(path.join(harness.tempHome, 'afterpack-darwin-arm64-'));
    const macResources = path.join(darwinOutDir, 'Closure.app', 'Contents', 'Resources');
    const writeMacFile = (rel: string, data: string | Buffer) => {
      const full = path.join(macResources, rel);
      mkdirSync(path.dirname(full), { recursive: true });
      writeFileSync(full, data);
      return full;
    };
    writeMacFile('visual-kb/visual-dictionary.sqlite', Buffer.from('SQLite format 3\0'));
    const foreignWinBridge = writeMacFile(
      'agy-bridge/native/win32-x64/closure-agy-launch.exe',
      'MZ',
    );
    const foreignMacX64Bridge = writeMacFile(
      'agy-bridge/native/darwin-x64/closure-agy-launch',
      'macho',
    );
    const matchingMacArmBridge = writeMacFile(
      'agy-bridge/native/darwin-arm64/closure-agy-launch',
      'macho',
    );
    const legacyManifest = writeMacFile(
      'local-llama/manifest.json',
      JSON.stringify({ target: { platform: 'win32', arch: 'x64', backend: 'cpu' } }),
    );
    const foreignArchRuntimeExe = writeMacFile(
      'local-llama/runtime/win32-x64/llama-server.exe',
      'MZ',
    );

    await afterPackSlim({ appOutDir: darwinOutDir, electronPlatformName: 'darwin', arch: 'arm64' });

    expect(existsSync(foreignWinBridge)).toBe(false);
    expect(existsSync(foreignMacX64Bridge)).toBe(false);
    expect(existsSync(matchingMacArmBridge)).toBe(true);
    expect(existsSync(foreignArchRuntimeExe)).toBe(false);
    expect(existsSync(legacyManifest)).toBe(false);
    expect(existsSync(path.join(macResources, 'local-llama', 'runtime'))).toBe(false);
    expect(existsSync(path.join(macResources, 'local-llama'))).toBe(false);
  });

  it('P2-1: executeGitBranchSwitchDirect calls cancelAndDrainProject strictly before closeProjectSqliteDatabase', async () => {
    const { projectDir } = makeProjectFixture('git-switch-drain');
    const ch01Path = path.join(projectDir, 'chapters', 'ch01.md');
    writeFileSync(ch01Path, '# 第一章\n\n主线内容。', 'utf8');

    await initRepo(projectDir);
    await createNode(projectDir, '初始主线节点');

    // Open project.sqlite and enqueue a pending DerivedIndexBus batch right before branch switch
    openProjectSqliteDatabase(projectDir);
    await publishDerivedSourceFileBestEffort(projectDir, ch01Path);
    harness.callOrder.length = 0;

    const switchRes = await executeGitBranchSwitchDirect({
      projectPath: projectDir,
      branchName: 'alt-route',
      ensureIfPrefix: true,
      createIfMissing: true,
    });
    expect(switchRes.ok).toBe(true);
    expect(switchRes.currentBranch).toBe('if/alt-route');

    const resolvedRoot = path.resolve(projectDir);
    const drainIdx = harness.callOrder.indexOf(`drain:${resolvedRoot}`);
    const closeIdx = harness.callOrder.indexOf(`close:${resolvedRoot}`);
    expect(drainIdx).toBeGreaterThanOrEqual(0);
    expect(closeIdx).toBeGreaterThan(drainIdx);
    expect(vi.mocked(cancelAndDrainProject)).toHaveBeenCalledWith(projectDir);
    expect(vi.mocked(closeProjectSqliteDatabase)).toHaveBeenCalledWith(projectDir);
  });
});
