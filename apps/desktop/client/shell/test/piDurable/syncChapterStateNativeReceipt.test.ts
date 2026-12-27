import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PI_NATIVE_CHAPTER_SOURCE_WRITE_TOOL_IDS,
  worldSettingSchema,
} from '@closure/shared-contracts';

const state = vi.hoisted(() => ({
  home: '',
  syncImpl: vi.fn(),
  currentOccurrence: undefined as
    | {
        operation: { projectPath: string; sessionId: string; originalRequestId: string };
        toolId: string;
        assertCurrent: () => Promise<void>;
        markEffectStarted: () => void;
        recordSourceMutation: (mutation: unknown) => Promise<void>;
      }
    | undefined,
  insideChildOccurrence: 'unset' as unknown,
}));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return {
    ...actual,
    homedir: () => state.home,
    default: { ...actual, homedir: () => state.home },
  };
});
vi.mock('electron', () => ({
  app: { getPath: () => state.home, isPackaged: false },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: () => undefined },
}));
vi.mock('../../main/runtime/piDurable/nativeOperationTool', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../main/runtime/piDurable/nativeOperationTool')>();
  return {
    ...actual,
    currentNativeToolOccurrence: () =>
      actual.currentNativeToolOccurrence() ?? state.currentOccurrence,
    runOutsideNativeOccurrence: <T>(fn: () => Promise<T> | T) => {
      const prev = state.currentOccurrence;
      state.currentOccurrence = undefined;
      return actual.runOutsideNativeOccurrence(async () => {
        try {
          return await fn();
        } finally {
          state.currentOccurrence = prev;
        }
      });
    },
  };
});

import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { closeDb } from '@closure/storage-engine/db';
import { ensureProject, getProject } from '@closure/storage-engine/db/projectRepository';
import { resetSqliteVecState } from '@closure/storage-engine/db/sqliteVecLoader';
import { createEmptyProjectDocument, loadProject, saveProject } from '../../main/sync';
import { upsertWorldSubject } from '../../main/db/worldStateRepository';
import {
  NATIVE_CHAPTER_SOURCE_TOOL_IDS,
  nativeChapterSourceMutationSchema,
} from '../../main/runtime/nativeChapterSourceReceipt';
import {
  currentNativeToolOccurrence,
  runOutsideNativeOccurrence,
} from '../../main/runtime/piDurable/nativeOperationTool';
import { createSyncChapterStateHandler } from '../../main/ipc/syncChapterStateToolHandler';

const syncChapterStateHandler = createSyncChapterStateHandler({
  executeSync: (...args) => state.syncImpl(...args),
});

describe('BUG-P0-05: sync_chapter_state native source receipt & nested occurrence isolation', () => {
  let root: string;
  let projectDir: string;
  let projectId: string;

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'closure-sync-ch-native-'));
    state.home = path.join(root, 'home');
    projectDir = path.join(root, 'book');
    mkdirSync(path.join(state.home, '.orison', 'data'), { recursive: true });
    mkdirSync(path.join(projectDir, 'settings'), { recursive: true });
    allowPath(projectDir);
    const doc = createEmptyProjectDocument('Sync Receipt Book');
    saveProject(projectDir, doc);
    ensureProject({
      name: 'Sync Receipt Book',
      type: 'novel',
      path: path.resolve(projectDir),
      localFingerprint: path.resolve(projectDir),
    });
    projectId = getProject(path.resolve(projectDir))!.projectId;
    state.currentOccurrence = undefined;
    state.insideChildOccurrence = 'unset';
    state.syncImpl.mockReset();
  });

  afterEach(() => {
    state.currentOccurrence = undefined;
    closeDb();
    resetSqliteVecState();
    revokePath(projectDir);
    rmSync(root, { recursive: true, force: true });
  });

  it('registers sync_chapter_state in PI_NATIVE_CHAPTER_SOURCE_WRITE_TOOL_IDS and isolates nested calls via runOutsideNativeOccurrence', async () => {
    expect(PI_NATIVE_CHAPTER_SOURCE_WRITE_TOOL_IDS).toContain('sync_chapter_state');
    expect(NATIVE_CHAPTER_SOURCE_TOOL_IDS).toContain('sync_chapter_state');

    const markEffectStarted = vi.fn();
    const recordSourceMutation = vi.fn(async (_mutation: unknown) => undefined);
    state.currentOccurrence = {
      operation: {
        projectPath: projectDir,
        sessionId: 'sess-sync',
        originalRequestId: 'req-sync',
      },
      toolId: 'sync_chapter_state',
      assertCurrent: async () => undefined,
      markEffectStarted,
      recordSourceMutation,
    };

    state.syncImpl.mockImplementationOnce(async () => {
      state.insideChildOccurrence = currentNativeToolOccurrence();
      // Mutate world SQLite tables, project.yaml creative field, and a setting file
      upsertWorldSubject(projectId, {
        id: 'char-hero',
        type: 'character',
        sourceCardId: 'card-hero',
        firstSeenStoryTime: 10,
      });
      const updated = loadProject(projectDir)!;
      updated.meta = { ...updated.meta, version: (updated.meta.version ?? 0) + 1 };
      updated.world_setting = worldSettingSchema.parse({
        ...(updated.world_setting ?? {}),
        premise: '同步后更新的世界观设定',
      });
      saveProject(projectDir, updated);
      writeFileSync(
        path.join(projectDir, 'settings', 'sync-note.md'),
        '---\nid: sync-note\ntitle: 同步笔记\n---\n更新后的设定正文。\n',
        'utf8',
      );
      return { ok: true, chapterId: 'ch-0001', episodeId: 'ep-1' };
    });

    const result = await syncChapterStateHandler({
      params: { chapterId: 'ch-0001' },
      projectDir,
      sessionId: 'sess-sync',
      abort: new AbortController().signal,
    });

    expect(state.insideChildOccurrence).toBeUndefined();
    expect(markEffectStarted).toHaveBeenCalledTimes(1);
    expect(recordSourceMutation).toHaveBeenCalledTimes(1);
    const mutation = nativeChapterSourceMutationSchema.parse(
      recordSourceMutation.mock.calls[0]?.[0],
    );
    const kinds = mutation.targets.map((t) => t.kind);
    expect(kinds).toContain('world-project');
    expect(kinds).toContain('project-document');
    expect(kinds).toContain('creative-field');
    expect(kinds).toContain('setting-file');
    expect(result.metadata?.ok).toBe(true);
    expect(result.metadata?.nativeChapterSourceMutation).toEqual(mutation);
    expect(result.effectEvidence?.applied).toBe(true);
  });

  it('settles zero-mutation refusals and zero-mutation successes without calling markEffectStarted, and records partial writes on mid-run failure', async () => {
    const markEffectStarted = vi.fn();
    const recordSourceMutation = vi.fn(async (_mutation: unknown) => undefined);
    state.currentOccurrence = {
      operation: {
        projectPath: projectDir,
        sessionId: 'sess-sync',
        originalRequestId: 'req-sync-2',
      },
      toolId: 'sync_chapter_state',
      assertCurrent: async () => undefined,
      markEffectStarted,
      recordSourceMutation,
    };

    // 1. Clean refusal with zero mutations -> no markEffectStarted, failed-no-effect disposition
    state.syncImpl.mockResolvedValueOnce({ ok: false, reason: 'no-stale-chapters' });
    const refused = await syncChapterStateHandler({
      params: {},
      projectDir,
      sessionId: 'sess-sync',
      abort: new AbortController().signal,
    });
    expect(markEffectStarted).not.toHaveBeenCalled();
    expect(recordSourceMutation).not.toHaveBeenCalled();
    expect(refused.metadata).toMatchObject({
      ok: false,
      applied: false,
      nativeLeafDisposition: { status: 'failed-no-effect' },
    });
    expect(refused.effectEvidence).toMatchObject({ applied: false, noEffect: true });

    // 2. Zero tracked mutations with ok:true -> no markEffectStarted, clean no_change no-op
    state.syncImpl.mockResolvedValueOnce({ ok: true, chapterId: 'ch-0001' });
    const noChange = await syncChapterStateHandler({
      params: { chapterId: 'ch-0001' },
      projectDir,
      sessionId: 'sess-sync',
      abort: new AbortController().signal,
    });
    expect(markEffectStarted).not.toHaveBeenCalled();
    expect(recordSourceMutation).not.toHaveBeenCalled();
    expect(noChange.metadata).toMatchObject({
      ok: true,
      applied: false,
      reason: 'no_change',
      nativeLeafDisposition: { status: 'failed-no-effect' },
    });
    expect(noChange.effectEvidence).toMatchObject({ applied: false, noEffect: true });

    // 3. Partial world write followed by mid-run ok:false -> settles receipt in finally
    state.syncImpl.mockImplementationOnce(async () => {
      upsertWorldSubject(projectId, {
        id: 'char-partial',
        type: 'character',
        sourceCardId: 'card-partial',
        firstSeenStoryTime: 20,
      });
      return { ok: false, chapterId: 'ch-0002', reason: 'workbench-legacy-archive-failed' };
    });
    const partial = await syncChapterStateHandler({
      params: { chapterId: 'ch-0002' },
      projectDir,
      sessionId: 'sess-sync',
      abort: new AbortController().signal,
    });
    expect(markEffectStarted).toHaveBeenCalledTimes(1);
    expect(recordSourceMutation).toHaveBeenCalledTimes(1);
    expect(partial.metadata?.possiblePartialEffect).toBe(true);
    expect(partial.metadata?.nativeChapterSourceMutation).toBeDefined();
    expect(partial.effectEvidence).toBeUndefined();

    // 4. Non-native direct call (outside any native occurrence) succeeds cleanly
    state.currentOccurrence = undefined;
    state.syncImpl.mockResolvedValueOnce({ ok: true, chapterId: 'ch-0003' });
    const direct = await syncChapterStateHandler({
      params: { chapterId: 'ch-0003' },
      projectDir,
      sessionId: 'sess-direct',
      abort: new AbortController().signal,
    });
    expect(direct.metadata?.ok).toBe(true);
    expect(direct.effectEvidence?.applied).toBe(true);

    // 5. Direct helper check for runOutsideNativeOccurrence
    expect(await runOutsideNativeOccurrence(() => currentNativeToolOccurrence())).toBeUndefined();
  });
});
