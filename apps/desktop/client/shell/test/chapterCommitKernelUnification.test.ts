import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { IpcMainInvokeEvent } from 'electron';
import YAML from 'yaml';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDefaultWritingRulesConfig, type ProjectFieldPatch } from '@closure/shared-contracts';

const testState = vi.hoisted(() => ({
  homeDir: '',
  handlers: new Map<string, (...args: any[]) => any>(),
  selfWrites: [] as string[],
  uiEvents: [] as Array<Record<string, unknown>>,
  derivedPublishes: [] as Array<{ dir: string; file: string; priority?: string }>,
  sdkNwmRefreshes: [] as Array<{ projectPath: string; reason: string; priority?: string }>,
  degradeCalls: [] as Array<{ projectDir: string; chapterId: string }>,
  lintEngine: null as any,
}));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const mod = { ...actual, homedir: () => testState.homeDir || actual.tmpdir() };
  return { ...mod, default: mod };
});

vi.mock('electron', () => ({
  app: { getPath: () => testState.homeDir || os.tmpdir(), isPackaged: false },
  dialog: { showOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] })) },
  shell: { openPath: vi.fn(async () => ''), showItemInFolder: vi.fn(), trashItem: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: {
    handle: vi.fn((ch: string, fn: (...args: any[]) => any) => {
      testState.handlers.set(ch, fn);
    }),
    removeHandler: vi.fn((ch: string) => {
      testState.handlers.delete(ch);
    }),
    on: vi.fn(),
  },
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: vi.fn(),
    decryptString: vi.fn(),
  },
}));

vi.mock('../main/fs/projectWatcher', () => ({
  watchProject: vi.fn(),
  unwatchProject: vi.fn(),
  unwatchProjectForPath: vi.fn(),
  registerSelfWrite: vi.fn((filePath: string) => {
    testState.selfWrites.push(path.resolve(filePath));
  }),
}));

vi.mock('@closure/shell-core/core/toolNotify', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@closure/shell-core/core/toolNotify')>();
  return {
    ...actual,
    notifyUI: vi.fn((evt: Record<string, unknown>) => {
      testState.uiEvents.push(evt);
    }),
  };
});

vi.mock('../main/graphRag/applicationProduction', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../main/graphRag/applicationProduction')>();
  return {
    ...actual,
    scheduleBestEffortSdkNwmPostWriteRefresh: vi.fn(
      (input: { projectPath: string; reason: string; priority?: string }) => {
        testState.sdkNwmRefreshes.push(input);
      },
    ),
  };
});

vi.mock('../main/db/mentionLedgerDegrade', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../main/db/mentionLedgerDegrade')>();
  return {
    ...actual,
    degradeMentionLedgerForChapterFile: vi.fn(async (projectDir: string, chapterId: string) => {
      testState.degradeCalls.push({ projectDir, chapterId });
    }),
  };
});

vi.mock('../main/runtime/nativeChapterSourceReceipt', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../main/runtime/nativeChapterSourceReceipt')>();
  return {
    ...actual,
    assertNativeChapterSourceCurrent: vi.fn(async () => undefined),
  };
});

vi.mock('@closure/desktop-agent', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@closure/desktop-agent')>();
  return {
    ...actual,
    getLintEngine: vi.fn(async () => testState.lintEngine),
    writeLintChapterLedger: vi.fn(async () => true),
  };
});

import * as projectFileIpcMod from '../main/ipc/projectFileIpc';
import { registerProjectFileIpc } from '../main/ipc/projectFileIpc';
import { registerLintIpc } from '../main/ipc/lintIpc';
import { chapterWriteHandler } from '../main/ipc/toolHandlers/chapterHandlers';
import {
  _setAuditRescueRunnerForTest,
  runAuditRescueForProject,
  saveProjectLeaderPersonaOverride,
  saveProjectWritingRules,
} from '../main/ipc/toolHandlers/writingRulesAndBatchHandlers';
import {
  applyFieldPatchesWithSkipped,
  applyFieldPatchesWithSkippedAsync,
} from '../main/sync/projectFieldPatches';
import * as chapterTitleSyncMod from '../main/ipc/chapterTitleSync';
import {
  commitChapterDiskWriteSync,
  emitChapterDiskWrittenEffects,
} from '../main/fs/chapterCommitKernel';
import { acceptChapterCandidate } from '../main/sync/novelProjectRepository';
import { readChapterSwipes } from '@closure/storage-engine/fs/chapterSwipesStore';
import { isChapterDerivationStale } from '@closure/storage-engine/db/chapterDerivationState';
import { closeProjectSqliteDatabase } from '@closure/storage-engine/db/projectDatabase';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { registerShowcaseSenderProjectResolver } from '@closure/shell-core/core/showcaseExecutionPolicy';

const tempRoots: string[] = [];

function makeMainEvent(senderId = 101): IpcMainInvokeEvent {
  const frame = { isDestroyed: () => false };
  return {
    sender: { id: senderId, mainFrame: frame, isDestroyed: () => false },
    senderFrame: frame,
  } as unknown as IpcMainInvokeEvent;
}

function seedBookProject(
  profile: 'public_serialized' | 'dual_track_hybrid' = 'public_serialized',
): string {
  const root = mkdtempSync(path.join(os.tmpdir(), 'closure-commit-kernel-'));
  tempRoots.push(root);
  const projectDir = path.join(root, 'book-a');
  mkdirSync(path.join(projectDir, 'chapters'), { recursive: true });
  mkdirSync(path.join(projectDir, 'settings'), { recursive: true });
  mkdirSync(path.join(projectDir, 'notes'), { recursive: true });
  allowPath(projectDir);

  const doc = {
    meta: {
      id: 'proj-kernel-1',
      name: '内核统一测试书',
      type: 'novel',
      version: 1,
      created_at: '2026-12-05T10:00:00.000Z',
      updated_at: '2026-12-05T10:00:00.000Z',
    },
    storyboard: { scenes: [] },
    novel: {
      chapters: [
        {
          id: 'ch-0001',
          title: '第一章 雨夜港湾',
          sort_order: 0,
          status: 'draft',
          word_count: 20,
          sections: [
            {
              id: 'sec-1',
              title: '第一节',
              sort_order: 0,
              content_file: 'chapters/ch-0001.md',
              word_count: 20,
            },
          ],
        },
        {
          id: 'ch-adult',
          title: '番外 成人标记章',
          sort_order: 1,
          status: 'draft',
          distribution_mode: 'internal_unlocked',
          word_count: 20,
          sections: [
            {
              id: 'sec-2',
              title: '第一节',
              sort_order: 0,
              content_file: 'chapters/ch-adult.md',
              word_count: 20,
            },
          ],
        },
      ],
    },
  };
  writeFileSync(path.join(projectDir, 'project.yaml'), YAML.stringify(doc), 'utf8');
  writeFileSync(
    path.join(projectDir, 'settings', 'writing-rules.json'),
    `${JSON.stringify(createDefaultWritingRulesConfig({ bookDistributionProfile: profile }), null, 2)}\n`,
    'utf8',
  );
  writeFileSync(
    path.join(projectDir, 'chapters', 'ch-0001.md'),
    '---\norder: 0\n---\n\n# 第一章 雨夜港湾\n\n海风卷过旧码头的铁链，这里是敏感原句内容，需要微创转译处理，其余句子保持不变。\n',
    'utf8',
  );
  writeFileSync(
    path.join(projectDir, 'chapters', 'ch-adult.md'),
    '---\norder: 1\nadult_only: true\n---\n\n# 成人限定番外\n\n仅限制级轨道可读写的原稿。\n',
    'utf8',
  );
  writeFileSync(path.join(projectDir, 'notes', 'scratch.txt'), '可删除普通笔记', 'utf8');
  return projectDir;
}

beforeEach(() => {
  testState.homeDir = mkdtempSync(path.join(os.tmpdir(), 'closure-commit-home-'));
  tempRoots.push(testState.homeDir);
  testState.handlers.clear();
  testState.selfWrites.length = 0;
  testState.uiEvents.length = 0;
  testState.derivedPublishes.length = 0;
  testState.sdkNwmRefreshes.length = 0;
  testState.degradeCalls.length = 0;
  testState.lintEngine = null;
  _setAuditRescueRunnerForTest(null);
  vi.spyOn(projectFileIpcMod, 'publishDerivedSourceFileBestEffort').mockImplementation(
    async (dir, file, _content, opts) => {
      testState.derivedPublishes.push({
        dir: path.resolve(dir),
        file: path.resolve(file),
        priority: opts?.priority,
      });
    },
  );
});

afterEach(() => {
  _setAuditRescueRunnerForTest(null);
  registerShowcaseSenderProjectResolver(null);
  vi.restoreAllMocks();
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!;
    const bookDir = path.join(dir, 'book-a');
    try {
      closeProjectSqliteDatabase(bookDir);
    } catch {}
    revokePath(bookDir);
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

describe('ChapterCommitKernel unification & P0 guardrails', () => {
  it('P0-1: project:delete-entry hard-rejects chapters/ch-0001.md and chapters/ dir while allowing non-chapter entries', async () => {
    const projectDir = seedBookProject('public_serialized');
    const trashSpy = vi.fn(async () => undefined);
    registerShowcaseSenderProjectResolver(() => projectDir);
    registerProjectFileIpc({ trashItem: trashSpy });
    const deleteEntry = testState.handlers.get('project:delete-entry')!;
    const ev = makeMainEvent();

    const ch1Path = path.join(projectDir, 'chapters', 'ch-0001.md');
    const chaptersDir = path.join(projectDir, 'chapters');
    await expect(deleteEntry(ev, ch1Path)).rejects.toThrow(
      /chapter-delete-requires-safe-delete.*delete:execute-safe/,
    );
    await expect(deleteEntry(ev, chaptersDir)).rejects.toThrow(
      /chapter-delete-requires-safe-delete.*delete:execute-safe/,
    );
    expect(existsSync(ch1Path)).toBe(true);
    expect(trashSpy).not.toHaveBeenCalled();

    const notePath = path.join(projectDir, 'notes', 'scratch.txt');
    expect(await deleteEntry(ev, notePath)).toBe(true);
    expect(trashSpy).toHaveBeenCalledWith(notePath);
  });

  it('P0-1/Dual-Track: project:write-file rejects adult chapters on all_ages track and keeps priority=draft on public chapters', async () => {
    const projectDir = seedBookProject('public_serialized');
    registerShowcaseSenderProjectResolver(() => projectDir);
    registerProjectFileIpc();
    const writeFile = testState.handlers.get('project:write-file')!;
    const ev = makeMainEvent();

    // 1) Adult chapter marked in project.yaml + frontmatter -> rejected loudly
    const adultPath = path.join(projectDir, 'chapters', 'ch-adult.md');
    const adultBefore = readFileSync(adultPath, 'utf8');
    await expect(writeFile(ev, adultPath, '# 企图覆写成人章\n新内容')).rejects.toThrow(
      /dual-track-adult-write-denied/,
    );
    expect(readFileSync(adultPath, 'utf8')).toBe(adultBefore);

    // 2) Public chapter with adult_only frontmatter injection -> rejected loudly
    const ch1Path = path.join(projectDir, 'chapters', 'ch-0001.md');
    const ch1Before = readFileSync(ch1Path, 'utf8');
    await expect(
      writeFile(ev, ch1Path, '---\nrating_scope: adult_only\n---\n# 偷塞成人头\n正文'),
    ).rejects.toThrow(/dual-track-adult-write-denied/);
    expect(readFileSync(ch1Path, 'utf8')).toBe(ch1Before);

    // 3) Clean public chapter autosave succeeds with priority='draft' and marks stale=1
    const ok = await writeFile(
      ev,
      ch1Path,
      '---\norder: 0\n---\n\n# 第一章 编辑器保存\n\n干净正文。',
    );
    expect(ok).toBe(true);
    expect(testState.selfWrites).toContain(path.resolve(ch1Path));
    expect(testState.derivedPublishes).toContainEqual({
      dir: path.resolve(projectDir),
      file: path.resolve(ch1Path),
      priority: 'draft',
    });
    expect(testState.sdkNwmRefreshes).toContainEqual({
      projectPath: projectDir,
      reason: 'project_write_file:ch-0001',
      priority: 'draft',
    });
    expect(isChapterDerivationStale(projectDir, 'ch-0001')).toBe(true);
  });

  it('P0-2: projectFieldPatches(chapter_candidate) blocks adult chapter on all_ages and fires full guardrails on public chapter', async () => {
    const projectDir = seedBookProject('public_serialized');
    const adultPath = path.join(projectDir, 'chapters', 'ch-adult.md');
    const adultBefore = readFileSync(adultPath, 'utf8');

    const adultPatch: ProjectFieldPatch = {
      runId: 'run-adult-deny',
      createdAt: '2026-12-05T10:10:00.000Z',
      patches: [
        {
          field: 'chapter_candidate' as any,
          action: 'set',
          data: {
            chapterId: 'ch-adult',
            runId: 'run-adult-deny',
            candidate: { title: '企图写入成人章', content: '# 越轨写入\n正文内容。' },
          },
          fieldVersion: 1,
          generatedBy: 'draft-writer-agent',
        },
      ],
    };
    await expect(applyFieldPatchesWithSkippedAsync(projectDir, adultPatch)).rejects.toThrow(
      /dual-track-adult-write-denied/,
    );
    expect(() => applyFieldPatchesWithSkipped(projectDir, adultPatch)).toThrow(
      /dual-track-adult-write-denied/,
    );
    expect(readFileSync(adultPath, 'utf8')).toBe(adultBefore);

    const publicPatch: ProjectFieldPatch = {
      runId: 'run-pub-ok',
      createdAt: '2026-12-05T10:15:00.000Z',
      patches: [
        {
          field: 'chapter_candidate' as any,
          action: 'set',
          data: {
            chapterId: 'ch-0001',
            runId: 'run-pub-ok',
            candidate: {
              title: '第一章 港湾新稿',
              content: '# 第一章 港湾新稿\n\n灯塔在雾里划出一道缓慢的光弧，林岚收起望远镜。',
              summary: '人审采纳后的新稿。',
            },
          },
          fieldVersion: 1,
          generatedBy: 'draft-writer-agent',
        },
      ],
    };
    await applyFieldPatchesWithSkippedAsync(projectDir, publicPatch);

    const ch1Path = path.resolve(projectDir, 'chapters', 'ch-0001.md');
    const yamlPath = path.resolve(projectDir, 'project.yaml');
    const written = readFileSync(ch1Path, 'utf8');
    expect(written).toContain('order: 0');
    expect(written).toContain('灯塔在雾里划出一道缓慢的光弧');
    // LocalHistory snapshot created
    expect(existsSync(path.join(projectDir, '.closure', 'history', 'chapters', 'ch-0001.md'))).toBe(
      true,
    );
    // Self-write registered for both chapter .md and project.yaml
    expect(testState.selfWrites).toContain(ch1Path);
    expect(testState.selfWrites).toContain(yamlPath);
    // Draft Swipes captured (pre_revision + revised)
    const swipes = readChapterSwipes(projectDir, 'ch-0001', { allowAdult: false });
    expect(swipes.swipes.map((s) => s.source)).toEqual(['pre_revision', 'revised']);
    // Persistent stale=1 in SQLite
    expect(isChapterDerivationStale(projectDir, 'ch-0001')).toBe(true);
    // DerivedIndexBus + SDK-NWM triggered
    expect(testState.derivedPublishes.some((d) => d.file === ch1Path)).toBe(true);
    expect(testState.sdkNwmRefreshes).toContainEqual({
      projectPath: projectDir,
      reason: 'field_patch_chapter_candidate:ch-0001',
    });
    // Paired chapter:changed + file:changed broadcast
    expect(testState.uiEvents).toContainEqual({
      type: 'chapter:changed',
      projectPath: projectDir,
      chapterId: 'ch-0001',
    });
    expect(testState.uiEvents).toContainEqual({
      type: 'file:changed',
      projectPath: projectDir,
      path: 'chapters/ch-0001.md',
    });
  });

  it('P0-2: chapterWriteHandler registers self-write, avoids duplicate degradeMentionLedger, and broadcasts paired UI events; acceptChapterCandidate guards .md self-write & LocalHistory', async () => {
    const projectDir = seedBookProject('public_serialized');
    const ch1Path = path.resolve(projectDir, 'chapters', 'ch-0001.md');

    await chapterWriteHandler({
      params: {
        chapterId: 'ch-0001',
        content: '# 第一章 雨夜港湾\n\n雾笛从防波堤外传来，铁门缓缓合拢。',
      },
      projectDir,
      sessionId: 'sess-cw-1',
      abort: new AbortController().signal,
    });

    expect(testState.selfWrites).toContain(ch1Path);
    expect(testState.degradeCalls).toHaveLength(1);
    expect(testState.uiEvents).toContainEqual({
      type: 'chapter:changed',
      projectPath: projectDir,
      chapterId: 'ch-0001',
    });
    expect(testState.uiEvents).toContainEqual({
      type: 'file:changed',
      projectPath: projectDir,
      path: 'chapters/ch-0001.md',
    });

    // acceptChapterCandidate records LocalHistory snapshot and calls registerSelfWrite for .md
    testState.selfWrites.length = 0;
    acceptChapterCandidate(projectDir, 'ch-0001', 'run-repo-1', {
      title: '第一章 仓库采纳稿',
      content: '# 第一章 仓库采纳稿\n\n潮水退去后露出湿滑的青石台阶。',
    });
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 10));
    expect(testState.selfWrites).toContain(ch1Path);
    expect(existsSync(path.join(projectDir, '.closure', 'history', 'chapters', 'ch-0001.md'))).toBe(
      true,
    );
  });

  it('P0-3: audit-rescue:run & lint:apply-fix emit paired file:changed + chapter:changed, audit-rescue captures Draft Swipes, and rules/persona saves emit self-write + file:changed', async () => {
    const projectDir = seedBookProject('public_serialized');
    const ch1Path = path.resolve(projectDir, 'chapters', 'ch-0001.md');

    // 1) audit-rescue:run
    const anchor = '这里是敏感原句内容，需要微创转译处理';
    const replacement = '此处已改为克制含蓄的叙事描写与情绪承接';
    _setAuditRescueRunnerForTest(async ({ chapterText }) => {
      const startOffset = chapterText.indexOf(anchor);
      return {
        anchors: [
          {
            spanId: 'sp-1',
            startOffset,
            endOffset: startOffset + anchor.length,
            originalText: anchor,
            riskLevel: 'high_redline',
            matchedTerms: ['敏感原句'],
            reason: 'test',
          },
        ],
        candidates: [
          {
            candidateId: 'cand-1',
            spanId: 'sp-1',
            strategy: 'imagery_metaphor',
            replacementText: replacement,
            lengthRatio: replacement.length / anchor.length,
            redlineHitsAfter: 0,
            rationale: 'keep tone',
          },
        ],
      };
    });
    const rescueOut = await runAuditRescueForProject(projectDir, {
      chapterId: 'ch-0001',
      applyToChapter: true,
      preserveWordCount: false,
      selectedCandidateIds: ['cand-1'],
    });
    expect(rescueOut.ok).toBe(true);
    expect(testState.uiEvents).toContainEqual({
      type: 'chapter:changed',
      projectPath: projectDir,
      chapterId: 'ch-0001',
    });
    expect(testState.uiEvents).toContainEqual({
      type: 'file:changed',
      projectPath: projectDir,
      path: 'chapters/ch-0001.md',
    });
    const rescueSwipes = readChapterSwipes(projectDir, 'ch-0001', { allowAdult: false });
    expect(rescueSwipes.swipes.map((s) => s.source)).toEqual(['pre_revision', 'revised']);

    // 2) lint:apply-fix
    testState.uiEvents.length = 0;
    testState.selfWrites.length = 0;
    testState.lintEngine = {
      upstream: { repo: 'r', commit: 'c', ruleVersion: 'v' },
      scanText: vi.fn((text: string, opts: { chapterId: string }) => ({
        chapterId: opts.chapterId,
        issues: [],
        densityIssues: [],
        summary: { total: 0, high: 0, medium: 0, low: 0, visibleChars: text.length },
        upstream: { repo: 'r', commit: 'c', ruleVersion: 'v' },
      })),
      projectAutoFixes: vi.fn(({ text }: { text: string }) => ({
        changed: text.includes('其余句子保持不变'),
        fixedText: text.replace('其余句子保持不变', '其余句子自然流畅'),
        patches: [{ ruleId: 'mechanical-zero-width' }],
      })),
    };
    registerShowcaseSenderProjectResolver(() => projectDir);
    registerLintIpc();
    const applyFix = testState.handlers.get('lint:apply-fix')!;
    const fixRes = await applyFix(makeMainEvent(), {
      projectPath: projectDir,
      patches: [
        {
          chapterId: 'ch-0001',
          filePath: 'chapters/ch-0001.md',
          ruleId: 'mechanical-zero-width',
          span: { line: 1, column: 1, endLine: 1, endColumn: 1 },
          replacements: [''],
        },
      ],
    });
    expect(fixRes.ok).toBe(true);
    expect(fixRes.results?.[0]?.written).toBe(true);
    expect(testState.selfWrites).toContain(ch1Path);
    expect(testState.uiEvents).toContainEqual({
      type: 'chapter:changed',
      projectPath: projectDir,
      chapterId: 'ch-0001',
    });
    expect(testState.uiEvents).toContainEqual({
      type: 'file:changed',
      projectPath: projectDir,
      path: 'chapters/ch-0001.md',
    });

    // 3) writing-rules:save & leader-persona:save-project self-write suppression + explicit file:changed
    testState.uiEvents.length = 0;
    testState.selfWrites.length = 0;
    const savedRules = await saveProjectWritingRules(projectDir, {
      cameraDiscipline: { rhetoric: { projectCustomLexicon: ['禁忌词A'] } },
    });
    expect(savedRules.ok).toBe(true);
    expect(testState.selfWrites).toContain(
      path.resolve(projectDir, 'settings', 'writing-rules.json'),
    );
    expect(testState.uiEvents).toContainEqual({
      type: 'file:changed',
      projectPath: projectDir,
      path: 'settings/writing-rules.json',
    });

    testState.uiEvents.length = 0;
    testState.selfWrites.length = 0;
    await saveProjectLeaderPersonaOverride(projectDir, { mode: 'inherit_global' });
    expect(testState.selfWrites).toContain(
      path.resolve(projectDir, 'settings', 'leader-persona.json'),
    );
    expect(testState.uiEvents).toContainEqual({
      type: 'file:changed',
      projectPath: projectDir,
      path: 'settings/leader-persona.json',
    });
  });

  it('acceptChapterCandidate emits DerivedIndexBus & paired UI events with markStale=false, and registerSelfWrite strictly precedes disk writes', async () => {
    const projectDir = seedBookProject('public_serialized');
    const ch1Path = path.resolve(projectDir, 'chapters', 'ch-0001.md');
    const yamlPath = path.resolve(projectDir, 'project.yaml');

    // 1) Async hooks path (chain direct landing): awaits bus + paired events, keeps markStale=false, avoids duplicate SDK-NWM
    const hookOrder: string[] = [];
    await acceptChapterCandidate(
      projectDir,
      'ch-0001',
      'run-chain-async',
      {
        title: '第一章 链内直落稿',
        content: '# 第一章 链内直落稿\n\n灯塔钟声敲过三下，雾气渐散。',
      },
      undefined,
      true,
      {
        beforeWrite: async () => {
          hookOrder.push('before');
        },
        afterWrite: async () => {
          hookOrder.push('after');
        },
      },
    );
    expect(hookOrder).toEqual(['before', 'after', 'before', 'after']);
    expect(testState.selfWrites).toContain(ch1Path);
    expect(testState.selfWrites).toContain(yamlPath);
    expect(testState.derivedPublishes.some((d) => d.file === ch1Path)).toBe(true);
    expect(testState.uiEvents).toContainEqual({
      type: 'chapter:changed',
      projectPath: projectDir,
      chapterId: 'ch-0001',
    });
    expect(testState.uiEvents).toContainEqual({
      type: 'file:changed',
      projectPath: projectDir,
      path: 'chapters/ch-0001.md',
    });
    expect(isChapterDerivationStale(projectDir, 'ch-0001')).toBe(false);
    expect(testState.degradeCalls).toHaveLength(0);
    expect(testState.sdkNwmRefreshes).toHaveLength(0);

    // 2) Sync path: registers self-write synchronously before returning, and triggers bus + SDK-NWM + paired events
    testState.selfWrites.length = 0;
    testState.derivedPublishes.length = 0;
    testState.uiEvents.length = 0;
    testState.sdkNwmRefreshes.length = 0;
    acceptChapterCandidate(projectDir, 'ch-0001', 'run-chain-sync', {
      title: '第一章 同步直落稿',
      content: '# 第一章 同步直落稿\n\n海鸥掠过防波堤上的积水。',
    });
    expect(testState.selfWrites).toContain(ch1Path);
    expect(testState.selfWrites).toContain(yamlPath);
    await new Promise((r) => setTimeout(r, 25));
    expect(testState.derivedPublishes.some((d) => d.file === ch1Path)).toBe(true);
    expect(testState.sdkNwmRefreshes).toContainEqual({
      projectPath: projectDir,
      reason: 'accept_chapter_candidate:ch-0001',
    });
    expect(testState.uiEvents).toContainEqual({
      type: 'chapter:changed',
      projectPath: projectDir,
      chapterId: 'ch-0001',
    });
    expect(testState.uiEvents).toContainEqual({
      type: 'file:changed',
      projectPath: projectDir,
      path: 'chapters/ch-0001.md',
    });
    expect(testState.degradeCalls).toHaveLength(0);

    // 3) emitChapterDiskWrittenEffects registers project.yaml self-write BEFORE syncChapterMetaInProjectDocumentUnlocked
    testState.selfWrites.length = 0;
    let yamlAlreadyRegisteredOnSyncEntry = false;
    const syncSpy = vi
      .spyOn(chapterTitleSyncMod, 'syncChapterMetaInProjectDocumentUnlocked')
      .mockImplementation(async () => {
        yamlAlreadyRegisteredOnSyncEntry = testState.selfWrites.includes(yamlPath);
        return true;
      });
    await emitChapterDiskWrittenEffects({
      projectPath: projectDir,
      chapterId: 'ch-0001',
      absPath: ch1Path,
      writtenContent: '# 第一章 标题同步测试\n\n新正文。',
      mode: 'agent_write',
      syncProjectMeta: true,
      markStale: false,
      reason: 'pre_write_order_check',
    });
    expect(syncSpy).toHaveBeenCalledTimes(1);
    expect(yamlAlreadyRegisteredOnSyncEntry).toBe(true);

    // 4) commitChapterDiskWriteSync invokes registerSelfWriteFn strictly BEFORE writing to disk
    const contentBeforeSyncCommit = readFileSync(ch1Path, 'utf8');
    let diskContentAtSelfWriteTime = '';
    commitChapterDiskWriteSync({
      projectPath: projectDir,
      chapterId: 'ch-0001',
      absPath: ch1Path,
      incomingContent: '# 第一章 同步写前登记\n\n全新落盘文本。',
      registerSelfWriteFn: (targetPath) => {
        expect(path.resolve(targetPath)).toBe(ch1Path);
        diskContentAtSelfWriteTime = readFileSync(ch1Path, 'utf8');
      },
    });
    expect(diskContentAtSelfWriteTime).toBe(contentBeforeSyncCommit);
    expect(readFileSync(ch1Path, 'utf8')).toContain('全新落盘文本');
  });
});
