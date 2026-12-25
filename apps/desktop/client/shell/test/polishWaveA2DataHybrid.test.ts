import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { IpcMainInvokeEvent } from 'electron';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type IpcListener = (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown;
const ipcHandlers = new Map<string, IpcListener>();

vi.mock('electron', () => ({
  app: {
    getPath: (name: string) => path.join(os.tmpdir(), `closure-wave-a2-electron-${name}`),
    isPackaged: false,
  },
  dialog: {
    showOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] })),
  },
  shell: {
    trashItem: vi.fn(async () => undefined),
  },
  ipcMain: {
    handle: (channel: string, listener: IpcListener) => {
      ipcHandlers.set(channel, listener);
    },
    removeHandler: (channel: string) => {
      ipcHandlers.delete(channel);
    },
  },
  BrowserWindow: {
    getAllWindows: () => [],
  },
}));

import {
  PRESET_HUB_IPC_CHANNELS,
  CRAFT_KB_IPC_CHANNELS,
  type ForeshadowFooterReminderDto,
  type ForeshadowGanttProjectionDto,
  type UpsertForeshadowIpcResult,
} from '@closure/shared-contracts';
import { closeAllDbs } from '../main/db';
import {
  closeProjectSqliteDatabase,
  openProjectSqliteDatabase,
  PROJECT_SQLITE_TABLE_NAMES,
} from '../main/db/projectDatabase';
import { PROJECT_SCOPED_SQLITE_TABLES } from '../main/db/projectScopedTables';
import {
  clearChapterDerivationStale,
  isChapterDerivationStale,
  markChapterDerivationStale,
  markChaptersDerivationStaleBatch,
  readChapterDerivationStateMapReadOnly,
} from '../main/db/chapterDerivationState';
import { disposeDerivedIndexBus, getDerivedIndexBus } from '../main/db/derivedIndexBus';
import { listForeshadowItems } from '../main/foreshadow/foreshadowLedgerService';
import { registerProjectFileIpc } from '../main/ipc/projectFileIpc';
import { markImportedChapterStaleNoLlm } from '../main/ipc/projectMetaIpc';
import {
  clearChapterStaleAfterReExtractBestEffort,
  listStaleChaptersForProject,
} from '../main/ipc/closureChainIpc';
import { registerCocreationKernelIpc } from '../main/ipc/cocreationKernelIpc';
import {
  _setClosureUserHomeForTest,
  registerWritingRulesAndBatchIpc,
} from '../main/ipc/toolHandlers/writingRulesAndBatchHandlers';
import {
  _setPresetHubDirForTest,
  registerCraftKbAndPresetHubIpc,
} from '../main/ipc/craftKbAndPresetHubIpc';
import { allowPath, revokePath } from '../main/core/pathGuard';
import {
  registerShowcaseSenderProjectResolver,
  resolveProjectEffectiveRatingTrack,
  SHOWCASE_SANDBOX_PROJECT_ID_CONST,
  SHOWCASE_SANDBOX_SUBDIR,
} from '../main/core/showcaseExecutionPolicy';
import { createEmptyProjectDocument, loadProject, saveProject } from '../main/sync';

function makeMainFrameEvent(senderId = 701): IpcMainInvokeEvent {
  const mainFrame = { frameTreeNodeId: 1, isDestroyed: () => false };
  return {
    sender: { id: senderId, mainFrame, isDestroyed: () => false },
    senderFrame: mainFrame,
  } as unknown as IpcMainInvokeEvent;
}

function createBookProject(
  root: string,
  name: string,
  profile: 'public_serialized' | 'dual_track_hybrid' | 'adult_native_r18',
  chapters: Array<{
    id: string;
    title: string;
    sort_order: number;
    distribution_mode?: 'public_platform' | 'internal_unlocked';
    body?: string;
  }> = [],
): string {
  const dir = path.join(root, name);
  mkdirSync(path.join(dir, 'chapters'), { recursive: true });
  mkdirSync(path.join(dir, 'settings'), { recursive: true });
  writeFileSync(
    path.join(dir, 'settings', 'writing-rules.json'),
    JSON.stringify({ version: 1, bookDistributionProfile: profile }, null, 2),
    'utf8',
  );
  const doc = createEmptyProjectDocument(name, 'novel') as Record<string, any>;
  doc.novel = {
    chapters: chapters.map((ch) => ({
      id: ch.id,
      title: ch.title,
      sort_order: ch.sort_order,
      ...(ch.distribution_mode ? { distribution_mode: ch.distribution_mode } : {}),
      sections: [
        {
          id: `${ch.id}_s1`,
          title: ch.title,
          sort_order: 0,
          content_file: `chapters/${ch.id}.md`,
        },
      ],
    })),
  };
  doc.episode_outlines = chapters.map((ch) => ({
    id: `ep_${ch.id}`,
    index: ch.sort_order,
    title: ch.title,
    summary: '',
    character_progressions: [],
    emotional_beats: [],
    pacing_beats: [],
    foreshadowing: [],
    payoffs: [],
  }));
  saveProject(dir, doc as never);
  for (const ch of chapters) {
    writeFileSync(
      path.join(dir, 'chapters', `${ch.id}.md`),
      ch.body ?? `# ${ch.title}\n\n正文内容。`,
      'utf8',
    );
  }
  allowPath(dir);
  return dir;
}

describe('Polish Wave A2: 3A (DerivedIndexBus + promise_registry + sqlite derivationStale) & 7A (dual_track_hybrid presets)', () => {
  let tmpRoot: string;
  const allowedDirs: string[] = [];
  const disposers: Array<() => void> = [];

  beforeEach(() => {
    tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'closure-polish-a2-'));
    ipcHandlers.clear();
    _setClosureUserHomeForTest(path.join(tmpRoot, 'user-home'));
    _setPresetHubDirForTest(path.join(tmpRoot, 'preset-hub'));
    registerShowcaseSenderProjectResolver(null);
  });

  afterEach(async () => {
    for (const d of disposers.splice(0)) {
      try {
        d();
      } catch {
        /* noop */
      }
    }
    registerShowcaseSenderProjectResolver(null);
    _setClosureUserHomeForTest(null);
    _setPresetHubDirForTest(null);
    await disposeDerivedIndexBus();
    for (const dir of allowedDirs.splice(0)) {
      revokePath(dir);
      try {
        closeProjectSqliteDatabase(dir);
      } catch {
        /* noop */
      }
    }
    closeAllDbs();
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('3A-1: project:write-file & buffer import publish to DerivedIndexBus with real dual-track ratingScope (never washing adult chapters to general)', async () => {
    registerProjectFileIpc();
    const projectDir = createBookProject(tmpRoot, 'dual-bus-book', 'dual_track_hybrid', [
      { id: 'ch-pub', title: '公开章', sort_order: 0, distribution_mode: 'public_platform' },
      { id: 'ch-r18', title: '内部番外', sort_order: 1, distribution_mode: 'internal_unlocked' },
    ]);
    allowedDirs.push(projectDir);

    const bus = getDerivedIndexBus();
    const publishSpy = vi.spyOn(bus, 'publish');
    const writeFile = ipcHandlers.get('project:write-file')!;
    const importBuffers = ipcHandlers.get('project:import-file-buffers')!;
    const ev = makeMainFrameEvent();

    // 1. Writing a public_platform chapter publishes ratingScope='general'
    const pubPath = path.join(projectDir, 'chapters', 'ch-pub.md');
    expect(await writeFile(ev, pubPath, '# 公开章\n\n雨夜码头钟声响起。')).toBe(true);
    expect(publishSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        projectDir: path.resolve(projectDir),
        scope: 'chapters',
        chapterIds: ['ch-pub'],
        fileRelPaths: ['chapters/ch-pub.md'],
        ratingScope: 'general',
        fileRatingScopes: { 'chapters/ch-pub.md': 'general' },
      }),
    );

    // 2. Writing an internal_unlocked adult chapter MUST publish ratingScope='adult_only' (never washed to general!)
    publishSpy.mockClear();
    const r18Path = path.join(projectDir, 'chapters', 'ch-r18.md');
    expect(await writeFile(ev, r18Path, '# 内部番外\n\n未删减深度章节正文。')).toBe(true);
    expect(publishSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: 'chapters',
        chapterIds: ['ch-r18'],
        fileRelPaths: ['chapters/ch-r18.md'],
        ratingScope: 'adult_only',
        fileRatingScopes: { 'chapters/ch-r18.md': 'adult_only' },
      }),
    );

    // 3. Writing an adult setting .md publishes scope='settings' & ratingScope='adult_only'
    publishSpy.mockClear();
    const r18SettingPath = path.join(projectDir, 'settings', 'secret-lore.md');
    expect(
      await writeFile(
        ev,
        r18SettingPath,
        '---\nrating_scope: adult_only\ntitle: 暗轨设定\n---\n仅成人轨可见设定。',
      ),
    ).toBe(true);
    expect(publishSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: 'settings',
        fileRelPaths: ['settings/secret-lore.md'],
        ratingScope: 'adult_only',
      }),
    );

    // 4. Wait for DerivedIndexBus batch to settle (gracefully degrades when embedder unavailable, still commits chunks!)
    const snap = await bus.waitForIdle(projectDir);
    expect(snap).not.toBeNull();
    expect(snap!.indexedFileCount).toBeGreaterThanOrEqual(3);

    // 5. Importing a chapter via project:import-file-buffers also publishes to DerivedIndexBus
    publishSpy.mockClear();
    const imported = await importBuffers(ev, projectDir, 'chapters', [
      { name: 'ch-imported.md', bytes: Buffer.from('# 导入章\n\n外部导入章节。', 'utf8') },
    ]);
    expect(Array.isArray(imported) && imported.length === 1).toBe(true);
    expect(publishSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: 'chapters',
        fileRelPaths: ['chapters/ch-imported.md'],
      }),
    );

    // 6. 00000 showcase sandbox rejects write and NEVER publishes to DerivedIndexBus
    publishSpy.mockClear();
    const showcaseDir = path.join(tmpRoot, SHOWCASE_SANDBOX_SUBDIR);
    mkdirSync(path.join(showcaseDir, 'chapters'), { recursive: true });
    writeFileSync(path.join(showcaseDir, 'chapters', 'ch01.md'), '# 示范章\n\n原文', 'utf8');
    allowPath(showcaseDir);
    allowedDirs.push(showcaseDir);
    await expect(
      writeFile(ev, path.join(showcaseDir, 'chapters', 'ch01.md'), '# 篡改'),
    ).rejects.toThrow(/showcase-sandbox-readonly/);
    expect(publishSpy).not.toHaveBeenCalled();
  });

  it('3A-2: locks project.yaml:promise_registry as single editable source of truth with unidirectional projection to project_foreshadow_items', async () => {
    const projectDir = createBookProject(tmpRoot, 'foreshadow-ssot-book', 'public_serialized', [
      { id: 'ch01', title: '第一章', sort_order: 0 },
      { id: 'ch02', title: '第二章', sort_order: 1 },
      { id: 'ch03', title: '第三章', sort_order: 2 },
    ]);
    allowedDirs.push(projectDir);

    const fakeHandlers = new Map<string, IpcListener>();
    const dispose = registerCocreationKernelIpc({
      ipc: {
        handle: (ch, fn) => {
          fakeHandlers.set(ch, fn as IpcListener);
        },
        removeHandler: (ch) => {
          fakeHandlers.delete(ch);
        },
      },
      assertSender: () => undefined,
    });
    disposers.push(dispose);
    const ev = makeMainFrameEvent();

    // 1. Upsert via cocreation:foreshadow-upsert writes authoritative project.yaml:promise_registry AND projects to SQLite
    const upsertRes = (await fakeHandlers.get('cocreation:foreshadow-upsert')!(ev, {
      projectPath: projectDir,
      itemId: 'fs-bronze-key',
      kind: 'info_gap',
      title: '青铜钥匙下落',
      summary: '只有女主知道钥匙藏在旧钟楼',
      plantedChapter: 'ch01',
      plantedChapterOrder: 1,
      deadlineChapterOrder: 2,
      holderCharacter: '苏晚',
      secretFromCharacters: ['陆沉'],
      importance: 85,
      lockedFields: ['holderCharacter'],
    })) as UpsertForeshadowIpcResult;
    expect(upsertRes.blockedLockedFields).toEqual([]);

    const yamlDoc = loadProject(projectDir) as Record<string, any>;
    expect(yamlDoc.promise_registry?.promises).toHaveLength(1);
    expect(yamlDoc.promise_registry.promises[0].id).toBe('fs-bronze-key');
    expect(yamlDoc.promise_registry.promises[0].title).toBe('青铜钥匙下落');

    const db = openProjectSqliteDatabase(projectDir);
    const projectedRows = listForeshadowItems(db, { projectId: path.basename(projectDir) });
    expect(projectedRows.map((r) => r.itemId)).toEqual(['fs-bronze-key']);
    expect(projectedRows[0]?.holderCharacter).toBe('苏晚');

    // 2. Direct edit in project.yaml:promise_registry (author edits title + adds new promise, WITHOUT touching SQLite)
    const editedDoc = structuredClone(yamlDoc);
    editedDoc.promise_registry.promises[0].title = '青铜钥匙（已修订）';
    editedDoc.promise_registry.promises.push({
      id: 'fs-yaml-direct',
      title: '密室暗门',
      summary: '书房壁炉后藏着第二出口',
      status: 'open',
      statusOrigin: 'author',
      paused: false,
      importance: 0.9,
      category: 'foreshadow',
      tags: [],
      deadlineEpisodeId: 'ep_ch02',
      source_type: 'manual',
      related_asset_ids: [],
      related_promise_ids: [],
      autoFulfill: true,
      sourceRefs: [],
    });
    editedDoc.promise_registry.beats.push({
      id: 'beat-direct-1',
      promiseId: 'fs-yaml-direct',
      sceneRef: 'ch01',
      episodeId: 'ch01',
      kind: 'plant',
    });
    saveProject(projectDir, editedDoc as never);

    // 3. Reading Gantt / Footer Reminder automatically reconciles projection from promise_registry (no split-brain!)
    const gantt = (await fakeHandlers.get('cocreation:foreshadow-gantt')!(ev, {
      projectPath: projectDir,
      currentChapterOrder: 3,
      totalChapters: 5,
    })) as ForeshadowGanttProjectionDto;
    expect(gantt.rows.map((r) => r.title).sort()).toEqual(['密室暗门', '青铜钥匙（已修订）']);

    const footer = (await fakeHandlers.get('cocreation:foreshadow-footer-reminder')!(ev, {
      projectPath: projectDir,
      currentChapterOrder: 3,
      lookaheadChapters: 1,
    })) as ForeshadowFooterReminderDto;
    expect(footer.overdueCount).toBe(2);
    expect(footer.activeInfoGapCount).toBe(1);

    // SQLite projection is now in sync with project.yaml:promise_registry
    const syncedRows = listForeshadowItems(db, { projectId: path.basename(projectDir) });
    expect(syncedRows.map((r) => r.itemId).sort()).toEqual(['fs-bronze-key', 'fs-yaml-direct']);
    expect(syncedRows.find((r) => r.itemId === 'fs-bronze-key')?.title).toBe('青铜钥匙（已修订）');

    // 4. [Review P2 #2] Clearing plantedChapter/resolvedChapter removes stale plant/payoff beats without bounce-back (while keeping advance beats)
    const seededWithAdvance = loadProject(projectDir) as Record<string, any>;
    seededWithAdvance.promise_registry.beats.push({
      id: 'beat-adv-bronze',
      promiseId: 'fs-bronze-key',
      sceneRef: 'ch02',
      episodeId: 'ch02',
      kind: 'advance',
    });
    saveProject(projectDir, seededWithAdvance as never);

    const resolvedRes = (await fakeHandlers.get('cocreation:foreshadow-upsert')!(ev, {
      projectPath: projectDir,
      itemId: 'fs-bronze-key',
      kind: 'info_gap',
      title: '青铜钥匙（已修订）',
      plantedChapter: 'ch01',
      plantedChapterOrder: 1,
      resolvedChapter: 'ch03',
      resolvedChapterOrder: 3,
      status: 'resolved',
    })) as UpsertForeshadowIpcResult;
    expect(resolvedRes.record.resolvedChapter).toBe('ch03');

    const clearedRes = (await fakeHandlers.get('cocreation:foreshadow-upsert')!(ev, {
      projectPath: projectDir,
      itemId: 'fs-bronze-key',
      kind: 'info_gap',
      title: '青铜钥匙（清空章节）',
      plantedChapter: null,
      plantedChapterOrder: 1,
      resolvedChapter: null,
      resolvedChapterOrder: null,
      status: 'planted',
    })) as UpsertForeshadowIpcResult;
    expect(clearedRes.record.plantedChapter).toBeNull();
    expect(clearedRes.record.resolvedChapter).toBeNull();
    const afterClearDoc = loadProject(projectDir) as Record<string, any>;
    const bronzeBeats = (
      afterClearDoc.promise_registry.beats as Array<{ promiseId: string; kind: string }>
    ).filter((b) => b.promiseId === 'fs-bronze-key');
    expect(bronzeBeats.some((b) => b.kind === 'plant' || b.kind === 'payoff')).toBe(false);
    expect(bronzeBeats.some((b) => b.kind === 'advance')).toBe(true);

    // 5. [Review P1 #1] Dual-track anti-washout: all_ages CANNOT overwrite adult_only foreshadow, and partial update on adult track preserves adult_only when ratingScope is omitted
    const dualFsDir = createBookProject(tmpRoot, 'foreshadow-dual-guard', 'dual_track_hybrid', [
      { id: 'ch-pub', title: '公开章', sort_order: 0, distribution_mode: 'public_platform' },
      { id: 'ch-r18', title: '成人章', sort_order: 1, distribution_mode: 'internal_unlocked' },
    ]);
    allowedDirs.push(dualFsDir);

    const createdAdult = (await fakeHandlers.get('cocreation:foreshadow-upsert')!(ev, {
      projectPath: dualFsDir,
      targetChapterId: 'ch-r18',
      itemId: 'fs-adult-secret',
      kind: 'info_gap',
      title: '成人轨暗线',
      summary: '仅成人轨可见秘密',
      plantedChapter: 'ch-r18',
      plantedChapterOrder: 2,
      holderCharacter: '暗影主角',
      ratingScope: 'adult_only',
    })) as UpsertForeshadowIpcResult;
    expect(createdAdult.record.ratingScope).toBe('adult_only');

    // All-ages track (public chapter OR chapter-less) MUST reject modifying existing adult_only foreshadow even when omitting ratingScope or passing 'general'
    await expect(
      fakeHandlers.get('cocreation:foreshadow-upsert')!(ev, {
        projectPath: dualFsDir,
        targetChapterId: 'ch-pub',
        itemId: 'fs-adult-secret',
        kind: 'info_gap',
        title: '试图全龄洗白',
        plantedChapterOrder: 1,
      }),
    ).rejects.toThrow(/rating-track-blocked/);

    // Verify disk project.yaml was NOT mutated or stripped of R18 tag
    const intactAdultDoc = loadProject(dualFsDir) as Record<string, any>;
    const intactEntry = intactAdultDoc.promise_registry.promises.find(
      (p: any) => p.id === 'fs-adult-secret',
    );
    expect(intactEntry?.title).toBe('成人轨暗线');
    expect(intactEntry?.tags).toContain('R18');

    // Partial update on adult track WITHOUT re-passing ratingScope MUST preserve adult_only and R18 tag
    const updatedAdult = (await fakeHandlers.get('cocreation:foreshadow-upsert')!(ev, {
      projectPath: dualFsDir,
      targetChapterId: 'ch-r18',
      itemId: 'fs-adult-secret',
      kind: 'info_gap',
      title: '成人轨暗线（局部修订）',
      plantedChapterOrder: 2,
    })) as UpsertForeshadowIpcResult;
    expect(updatedAdult.record.ratingScope).toBe('adult_only');
    expect(updatedAdult.record.title).toBe('成人轨暗线（局部修订）');
    const updatedAdultDoc = loadProject(dualFsDir) as Record<string, any>;
    const updatedEntry = updatedAdultDoc.promise_registry.promises.find(
      (p: any) => p.id === 'fs-adult-secret',
    );
    expect(updatedEntry?.tags).toContain('R18');
  });

  it('3A-3: stores derivationStale in project.sqlite:chapter_derivation_state without dirtying project.yaml and stays backward-compatible with legacy YAML flags', async () => {
    // 1. Table registered in both PROJECT_SQLITE_TABLE_NAMES and PROJECT_SCOPED_SQLITE_TABLES
    expect(PROJECT_SQLITE_TABLE_NAMES).toContain('chapter_derivation_state');
    expect(
      PROJECT_SCOPED_SQLITE_TABLES.some(
        (s) => s.table === 'chapter_derivation_state' && s.strategy === 'project_id',
      ),
    ).toBe(true);

    const projectDir = createBookProject(tmpRoot, 'stale-sqlite-book', 'public_serialized', [
      { id: 'ch-1', title: '第一章', sort_order: 0, body: '# 第一章\n\n首章内容。' },
      { id: 'ch-2', title: '第二章', sort_order: 1, body: '# 第二章\n\n次章内容。' },
    ]);
    allowedDirs.push(projectDir);

    // Seed legacy project.yaml derivationStale=true on ch-2 to verify backward compatibility
    const docWithLegacy = loadProject(projectDir) as Record<string, any>;
    docWithLegacy.novel.chapters[1].derivationStale = true;
    saveProject(projectDir, docWithLegacy as never);
    const yamlSnapshotBefore = readFileSync(path.join(projectDir, 'project.yaml'), 'utf8');

    // 2. Mark ch-1 stale via markImportedChapterStaleNoLlm -> writes ONLY to SQLite, project.yaml untouched!
    await markImportedChapterStaleNoLlm(projectDir, 'ch-1');
    expect(readFileSync(path.join(projectDir, 'project.yaml'), 'utf8')).toBe(yamlSnapshotBefore);
    expect(isChapterDerivationStale(projectDir, 'ch-1')).toBe(true);
    expect(readChapterDerivationStateMapReadOnly(projectDir).get('ch-1')?.stale).toBe(true);

    // 3. listStaleChaptersForProject merges SQLite (ch-1) AND legacy YAML (ch-2)
    const staleList = await listStaleChaptersForProject(projectDir);
    expect(staleList.map((item) => item.chapterId).sort()).toEqual(['ch-1', 'ch-2']);

    // 4. Clearing BOTH ch-1 and legacy ch-2 updates SQLite (stale=0) WITHOUT ever rewriting project.yaml!
    await clearChapterStaleAfterReExtractBestEffort(projectDir, 'ch-1');
    await clearChapterStaleAfterReExtractBestEffort(projectDir, 'ch-2');
    expect(readFileSync(path.join(projectDir, 'project.yaml'), 'utf8')).toBe(yamlSnapshotBefore);
    expect(isChapterDerivationStale(projectDir, 'ch-1', false)).toBe(false);
    expect(isChapterDerivationStale(projectDir, 'ch-2', true)).toBe(false);
    expect(await listStaleChaptersForProject(projectDir)).toEqual([]);

    // 5. Batch mark & clear work cleanly and never touch 00000 sandbox
    expect(
      markChaptersDerivationStaleBatch(projectDir, ['ch-1', 'ch-2'], { reason: 'git-transition' }),
    ).toBe(2);
    expect(isChapterDerivationStale(projectDir, 'ch-1')).toBe(true);
    expect(clearChapterDerivationStale(projectDir, 'ch-1')).toBe(true);
    expect(isChapterDerivationStale(projectDir, 'ch-1')).toBe(false);
    expect(markChapterDerivationStale(path.join(tmpRoot, SHOWCASE_SANDBOX_SUBDIR), 'ch-1')).toBe(
      false,
    );
  });

  it('7A-backend: allows dual_track_hybrid book-level settings to manage adult_only presets & cross-book packs while keeping public_serialized, 00000, and prose/retrieval Fail-Closed', async () => {
    registerWritingRulesAndBatchIpc();
    const disposeHub = registerCraftKbAndPresetHubIpc();
    disposers.push(disposeHub);

    const dualDir = createBookProject(tmpRoot, 'dual-hybrid-7a', 'dual_track_hybrid', [
      { id: 'ch-pub', title: '公开主线', sort_order: 0, distribution_mode: 'public_platform' },
      { id: 'ch-r18', title: '内部番外', sort_order: 1, distribution_mode: 'internal_unlocked' },
    ]);
    const publicDir = createBookProject(tmpRoot, 'public-book-7a', 'public_serialized', [
      { id: 'ch-1', title: '全龄章', sort_order: 0, distribution_mode: 'public_platform' },
    ]);
    const showcaseDir = path.join(tmpRoot, SHOWCASE_SANDBOX_SUBDIR);
    mkdirSync(path.join(showcaseDir, 'settings'), { recursive: true });
    // Even if someone tampers writing-rules.json inside 00000 showcase to claim dual_track_hybrid, 00000 MUST stay blocked!
    writeFileSync(
      path.join(showcaseDir, 'settings', 'writing-rules.json'),
      JSON.stringify({ version: 1, bookDistributionProfile: 'dual_track_hybrid' }),
      'utf8',
    );
    allowPath(showcaseDir);
    allowedDirs.push(dualDir, publicDir, showcaseDir);

    const ev = makeMainFrameEvent();
    const savePreset = ipcHandlers.get('writing-presets:save')!;
    const listPresets = ipcHandlers.get('writing-presets:list')!;
    const loadPreset = ipcHandlers.get('writing-presets:load')!;
    const deletePreset = ipcHandlers.get('writing-presets:delete')!;
    const savePack = ipcHandlers.get(PRESET_HUB_IPC_CHANNELS.savePack)!;
    const listPacks = ipcHandlers.get(PRESET_HUB_IPC_CHANNELS.listPacks)!;
    const deletePack = ipcHandlers.get(PRESET_HUB_IPC_CHANNELS.deletePack)!;
    const listCraftDocs = ipcHandlers.get(CRAFT_KB_IPC_CHANNELS.listDocs)!;

    // 1. Security iron rule: chapter-less prose/retrieval track for dual_track_hybrid MUST remain Fail-Closed!
    expect(resolveProjectEffectiveRatingTrack(dualDir).allowAdult).toBe(false);
    expect(
      resolveProjectEffectiveRatingTrack(dualDir, { targetChapterId: 'ch-pub' }).allowAdult,
    ).toBe(false);
    expect(
      resolveProjectEffectiveRatingTrack(dualDir, { targetChapterId: 'ch-r18' }).allowAdult,
    ).toBe(true);

    // 2. dual_track_hybrid book-level settings CAN save/list/load/delete adult_only personal writing preset (forced physical isAdultR18Only=true)
    const savedPreset = (await savePreset(
      ev,
      {
        presetId: 'dual-r18-preset-01',
        name: '双轨亲密预设',
        isAdultR18Only: false, // Intentionally omit/false while carrying adultIntimacy -> must force true on disk!
        adultIntimacy: { dictionTier: 'direct_candid' },
      },
      { projectDir: dualDir },
    )) as { presetId: string; isAdultR18Only: boolean };
    expect(savedPreset.presetId).toBe('dual-r18-preset-01');
    expect(savedPreset.isAdultR18Only).toBe(true);

    expect(
      ((await listPresets(ev, { projectDir: dualDir })) as Array<{ presetId: string }>).map(
        (p) => p.presetId,
      ),
    ).toContain('dual-r18-preset-01');
    expect(await loadPreset(ev, 'dual-r18-preset-01', { projectDir: dualDir })).not.toBeNull();

    // 3. public_serialized CANNOT see, load, save, or delete adult_only writing presets (even with forged allowAdult: true)
    expect(
      (
        (await listPresets(ev, { projectDir: publicDir, allowAdult: true })) as Array<{
          presetId: string;
        }>
      ).map((p) => p.presetId),
    ).not.toContain('dual-r18-preset-01');
    expect(
      await loadPreset(ev, 'dual-r18-preset-01', { projectDir: publicDir, allowAdult: true }),
    ).toBeNull();
    await expect(
      savePreset(
        ev,
        { presetId: 'pub-bad-r18', name: '全龄越权', isAdultR18Only: true },
        { projectDir: publicDir, allowAdult: true },
      ),
    ).rejects.toThrow(/ADULT_RAIL_RESTRICTED/);
    await expect(
      deletePreset(ev, 'dual-r18-preset-01', { projectDir: publicDir, allowAdult: true }),
    ).rejects.toThrow(/ADULT_RAIL_RESTRICTED/);

    // 4. 00000 showcase sandbox CANNOT see or save/delete adult_only presets
    expect(
      (
        (await listPresets(ev, { projectDir: showcaseDir, allowAdult: true })) as Array<{
          presetId: string;
        }>
      ).map((p) => p.presetId),
    ).not.toContain('dual-r18-preset-01');
    await expect(
      savePreset(
        ev,
        { presetId: 'showcase-bad-r18', name: '示范越权', isAdultR18Only: true },
        { projectDir: showcaseDir, allowAdult: true },
      ),
    ).rejects.toThrow(/ADULT_RAIL_RESTRICTED|showcase-sandbox-readonly/);

    // 5. Chapter-scoped request on a public_platform chapter in dual_track_hybrid STILL stays blocked!
    await expect(
      savePreset(
        ev,
        { presetId: 'dual-pub-ch-r18', name: '公开章越权', isAdultR18Only: true },
        { projectDir: dualDir, chapterId: 'ch-pub' },
      ),
    ).rejects.toThrow(/ADULT_RAIL_RESTRICTED/);

    // 6. dual_track_hybrid book-level settings CAN save/list/delete adult_only cross-book style pack in Preset Hub (forced ratingScope='adult_only')
    const savedPackRes = (await savePack(ev, {
      projectDir: dualDir,
      packId: 'dual-style-pack-r18',
      kind: 'writing_rules',
      name: '双轨跨书成人文风包',
      ratingScope: 'general', // Carrying adult payload must force ratingScope='adult_only'
      payload: { isAdultR18Only: true, adultIntimacy: { dictionTier: 'direct_candid' } },
    })) as { ok: boolean; pack?: { packId: string; ratingScope: string } };
    expect(savedPackRes.ok).toBe(true);
    expect(savedPackRes.pack?.ratingScope).toBe('adult_only');

    const dualPacks = (await listPacks(ev, { projectDir: dualDir })) as {
      packs: Array<{ packId: string }>;
    };
    expect(dualPacks.packs.map((p) => p.packId)).toContain('dual-style-pack-r18');

    // public_serialized & 00000 showcase & public_platform chapter cannot see or mutate adult_only packs
    const publicPacks = (await listPacks(ev, { projectDir: publicDir, allowAdult: true })) as {
      packs: Array<{ packId: string }>;
    };
    expect(publicPacks.packs.map((p) => p.packId)).not.toContain('dual-style-pack-r18');
    const pubSavePackRes = (await savePack(ev, {
      projectDir: publicDir,
      allowAdult: true,
      packId: 'public-forged-r18',
      kind: 'writing_rules',
      name: '全龄越权包',
      ratingScope: 'adult_only',
      payload: {},
    })) as { ok: boolean; error?: string };
    expect(pubSavePackRes.ok).toBe(false);
    expect(pubSavePackRes.error).toBe('adult-restricted');

    const dualPubChPacks = (await listPacks(ev, { projectDir: dualDir, chapterId: 'ch-pub' })) as {
      packs: Array<{ packId: string }>;
    };
    expect(dualPubChPacks.packs.map((p) => p.packId)).not.toContain('dual-style-pack-r18');

    await expect(
      Promise.resolve().then(() =>
        savePack(ev, {
          projectDir: showcaseDir,
          projectId: SHOWCASE_SANDBOX_PROJECT_ID_CONST,
          packId: 'showcase-forged-r18',
          kind: 'writing_rules',
          name: '示范书越权包',
          ratingScope: 'adult_only',
          payload: {},
        }),
      ),
    ).rejects.toThrow(/showcase-sandbox-readonly/);

    // Craft-KB docs listing (non-preset-hub) remains strictly Fail-Closed for chapter-less dual_track_hybrid
    const craftDocsRes = (await listCraftDocs(ev, { projectDir: dualDir, allowAdult: true })) as {
      docs: Array<{ ratingScope: string }>;
    };
    expect(craftDocsRes.docs.every((d) => d.ratingScope === 'general')).toBe(true);

    // dual_track_hybrid book-level settings can cleanly delete its adult_only preset & pack
    expect(await deletePreset(ev, 'dual-r18-preset-01', { projectDir: dualDir })).toEqual({
      deleted: true,
    });
    expect(await deletePack(ev, { projectDir: dualDir, packId: 'dual-style-pack-r18' })).toEqual({
      ok: true,
      deleted: true,
      packId: 'dual-style-pack-r18',
    });
    expect(existsSync(path.join(tmpRoot, 'preset-hub', 'packs', 'dual-style-pack-r18.json'))).toBe(
      false,
    );
  });
});
