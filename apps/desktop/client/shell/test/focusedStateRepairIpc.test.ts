import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { IpcMainInvokeEvent } from 'electron';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  FOCUSED_REPAIR_CHANNELS,
  resolveEffectiveRatingTrack,
  type FocusedRepairCommitResult,
  type FocusedRepairPreviewResult,
  type FocusedRepairUndoResult,
  type WorldPatchInput,
} from '@closure/shared-contracts';
import { rmBestEffort } from './rmBestEffort';

const TEST_HOME = vi.hoisted(
  () => process.cwd() + (process.platform === 'win32' ? '\\' : '/') + 'test-tmp-focused-repair',
);

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const withHome = { ...actual, homedir: () => TEST_HOME };
  return { ...withHome, default: withHome };
});
vi.mock('electron', () => ({
  app: { getPath: () => TEST_HOME, isPackaged: false },
  BrowserWindow: { getAllWindows: () => [] },
}));

import { closeDb } from '@closure/storage-engine/db';
import {
  computeWorldSourceSha256,
  readFocusedRepairChapterSnapshot,
  readLiveWorldSourceSha256,
} from '../main/db/focusedStateRepairRepository';
import {
  clearEphemeralShowcaseProject,
  ensureProject,
} from '@closure/storage-engine/db/projectRepository';
import {
  insertWorldSlice,
  listWorldPatches,
  readWorldSourceProjection,
  reduceWorldSubject,
  resetWorldState,
} from '../main/db/worldStateRepository';
import { registerFocusedStateRepairIpc } from '../main/ipc/focusedStateRepairIpc';
import {
  allowPath,
  allowWritableProjectRoot,
  revokePath,
  revokeWritableProjectRoot,
} from '@closure/shell-core/core/pathGuard';
import {
  isShowcaseSandboxReadonlyError,
  registerShowcaseSenderProjectResolver,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import { nativeChapterWorldSource } from '../main/runtime/nativeChapterSourceReceipt';
import {
  FOCUSED_REPAIR_MAX_CONTEXT_PATCHES,
  FOCUSED_REPAIR_MAX_CONTEXT_SUBJECTS,
  FOCUSED_REPAIR_MAX_PROSE_EXCERPT_CHARS,
  buildBoundedRepairContext,
  runFocusedRepairDryRunInMemory,
} from '../main/runtime/sourceUpdates/focusedStateRepairDryRun';
import {
  FOCUSED_REPAIR_PROPOSAL_TTL_MS,
  clearFocusedRepairSessionStoreForTest,
  evictFocusedRepairProject,
  type FocusedRepairEngineDeps,
} from '../main/runtime/sourceUpdates/focusedStateRepairEngine';

type FakeHandler = (event: IpcMainInvokeEvent, ...args: unknown[]) => Promise<unknown>;

function createFakeIpc() {
  const handlers = new Map<string, FakeHandler>();
  return {
    ipc: {
      handle: (channel: string, fn: FakeHandler) => {
        handlers.set(channel, fn);
      },
      removeHandler: (channel: string) => {
        handlers.delete(channel);
      },
    },
    invoke: <T>(channel: string, event: IpcMainInvokeEvent, ...args: unknown[]): Promise<T> => {
      const fn = handlers.get(channel);
      if (!fn) throw new Error(`Missing handler for ${channel}`);
      return fn(event, ...args) as Promise<T>;
    },
  };
}

function makeMainFrameEvent(senderId = 701): IpcMainInvokeEvent {
  const mainFrame = { isDestroyed: () => false };
  return {
    sender: { id: senderId, isDestroyed: () => false, mainFrame },
    senderFrame: mainFrame,
  } as unknown as IpcMainInvokeEvent;
}

let sqliteUsable = true;
try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const Database = require('better-sqlite3');
  const probe = new Database(':memory:');
  probe.close();
} catch {
  sqliteUsable = false;
}

describe.skipIf(!sqliteUsable)('focused state repair shell backend & 6-gate IPC', () => {
  let tmpRoot: string;
  let projectDir: string;
  let projectId: string;
  let senderDirs: Map<number, string>;

  beforeAll(() => {
    mkdirSync(TEST_HOME, { recursive: true });
    tmpRoot = mkdtempSync(path.join(TEST_HOME, 'proj-root-'));
    projectDir = path.join(tmpRoot, 'book-alpha');
    mkdirSync(path.join(projectDir, 'chapters'), { recursive: true });
    writeFileSync(
      path.join(projectDir, 'chapters', 'ch-01.md'),
      [
        '第一章正文：沈砚离开了旧书店，带着青铜钥匙来到塔楼。',
        '',
        '<!-- AUTHOR_ONLY -->',
        '作者私密大纲草稿绝不能泄露。',
        '<!-- /AUTHOR_ONLY -->',
        '',
        '<!-- ADULT_ONLY -->',
        '限制级剧情段落绝不能进入全龄上下文。',
        '<!-- /ADULT_ONLY -->',
      ].join('\n'),
      'utf8',
    );
    writeFileSync(
      path.join(projectDir, 'chapters', 'ch-adult.md'),
      '---\nrating_scope: adult_only\n---\n成人章节正文内容。',
      'utf8',
    );
    const rec = ensureProject({
      name: 'Book Alpha',
      type: 'novel',
      localFingerprint: projectDir,
      path: projectDir,
    });
    projectId = rec.projectId;
    allowPath(tmpRoot);
    allowWritableProjectRoot(projectDir);
    senderDirs = new Map([[701, projectDir]]);
    registerShowcaseSenderProjectResolver((id) => senderDirs.get(id));
  });

  afterAll(() => {
    registerShowcaseSenderProjectResolver(null);
    revokeWritableProjectRoot(projectDir);
    revokePath(tmpRoot);
    closeDb();
    rmBestEffort(TEST_HOME);
  });

  beforeEach(() => {
    clearFocusedRepairSessionStoreForTest();
    resetWorldState(projectId);
    insertWorldSlice(
      projectId,
      { id: 'ep-01:100', storyTime: 100, title: '塔楼会面', episodeId: 'ep-01' },
      [
        {
          subjectId: 'character:shen-yan',
          path: '/location',
          op: 'replace',
          value: '旧书店',
          axis: 'physical',
          summary: '初始提取位置',
        },
        {
          subjectId: 'character:shen-yan',
          path: '/hp',
          op: 'replace',
          value: 80,
          axis: 'physical',
          summary: '当前生命值',
        },
        {
          subjectId: 'character:shen-yan',
          path: '/mood',
          op: 'replace',
          value: '警惕',
          axis: 'emotional',
          summary: '情绪状态',
        },
      ],
      [{ id: 'character:shen-yan', type: 'character', name: '沈砚', firstSeenStoryTime: 100 }],
      'derived',
      false,
    );
  });

  afterEach(() => {
    clearFocusedRepairSessionStoreForTest();
  });

  function buildTestDeps(
    overrides: Partial<FocusedRepairEngineDeps> = {},
  ): Partial<FocusedRepairEngineDeps> {
    return {
      resolveEpisodeMetaForChapter: vi.fn(async (_dir, chId) =>
        chId === 'ch-01'
          ? { episodeId: 'ep-01', episodeIndex: 0 }
          : chId === 'ch-adult'
            ? { episodeId: 'ep-adult', episodeIndex: 1 }
            : { episodeId: undefined, episodeIndex: null },
      ),
      buildProjectChapterTrackMap: vi.fn(() => new Map()),
      collectAdultProjectEpisodeIds: vi.fn(() => new Set<string>()),
      readModelConfig: vi.fn(() => ({
        keys: [],
        taskModels: { extraction: { keyId: 'k1', modelId: 'm1' } },
      })) as unknown as FocusedRepairEngineDeps['readModelConfig'],
      syncUndercurrents: vi.fn(() => ({ supersededSimPatchIds: [] })),
      notifyWorldChanged: vi.fn(),
      scheduleNwmRefresh: vi.fn(),
      ...overrides,
    };
  }

  it('aligns computeWorldSourceSha256 bit-for-bit with nativeChapterWorldSource', () => {
    const projection = readWorldSourceProjection(projectId);
    expect(computeWorldSourceSha256(projection)).toBe(
      nativeChapterWorldSource(projection).valueSha256,
    );
  });

  it('bounds dry-run context (<=12 subjects, <=40 patches, <=3000 chars) and strips restricted blocks', () => {
    const extraPatches: WorldPatchInput[] = [];
    const extraSubjects = [];
    for (let i = 1; i <= 18; i += 1) {
      const subId = `character:npc-${i}`;
      extraSubjects.push({
        id: subId,
        type: 'character',
        name: `配角${i}`,
        firstSeenStoryTime: 100,
      });
      for (let j = 1; j <= 3; j += 1) {
        extraPatches.push({
          subjectId: subId,
          path: `/attr_${j}`,
          op: 'replace',
          value: `v-${i}-${j}`,
          axis: 'physical',
        });
      }
    }
    insertWorldSlice(
      projectId,
      { id: 'ep-01:200', storyTime: 200, title: '群像场景', episodeId: 'ep-01' },
      extraPatches,
      extraSubjects,
      'derived',
      false,
    );

    const snapshot = readFocusedRepairChapterSnapshot(projectId, 'ep-01');
    const longBody =
      '<!-- AUTHOR_ONLY -->绝密草稿<!-- /AUTHOR_ONLY -->\n\n' +
      '<!-- ADULT_ONLY -->成人限定<!-- /ADULT_ONLY -->\n\n' +
      '沈砚来到塔楼。'.repeat(600);

    const bounded = buildBoundedRepairContext({
      snapshot,
      chapterBody: longBody,
      instruction: '修正沈砚的位置为塔楼',
      allowAdult: false,
    });

    expect(bounded.subjects.length).toBeLessThanOrEqual(FOCUSED_REPAIR_MAX_CONTEXT_SUBJECTS);
    expect(bounded.existingPatches.length).toBeLessThanOrEqual(FOCUSED_REPAIR_MAX_CONTEXT_PATCHES);
    expect(bounded.proseExcerpt.length).toBeLessThanOrEqual(FOCUSED_REPAIR_MAX_PROSE_EXCERPT_CHARS);
    expect(bounded.proseExcerpt).not.toContain('绝密草稿');
    expect(bounded.proseExcerpt).not.toContain('成人限定');
  });

  it('enforces all 3 in-memory dry-run hard rejection gates', () => {
    const snapshot = readFocusedRepairChapterSnapshot(projectId, 'ep-01');

    // Gate 1: prototype pollution, out-of-episode slice, disallowed axis, general-track adult text
    const protoRes = runFocusedRepairDryRunInMemory({
      snapshot,
      allowAdult: false,
      candidateOps: [
        {
          sliceId: 'ep-01:100',
          subjectId: 'character:shen-yan',
          axis: 'physical',
          path: '/__proto__/polluted',
          op: 'replace',
          value: true,
          rationale: 'attempt prototype pollution',
        },
      ],
    });
    expect(protoRes.ok).toBe(false);
    if (!protoRes.ok) expect(protoRes.code).toBe('dry_run_rejected');

    const crossSliceRes = runFocusedRepairDryRunInMemory({
      snapshot,
      allowAdult: false,
      candidateOps: [
        {
          sliceId: 'ep-99:999',
          subjectId: 'character:shen-yan',
          axis: 'physical',
          path: '/location',
          op: 'replace',
          value: '塔楼',
          rationale: 'cross-episode slice escape',
        },
      ],
    });
    expect(crossSliceRes.ok).toBe(false);
    if (!crossSliceRes.ok) expect(crossSliceRes.code).toBe('dry_run_rejected');

    const adultPayloadRes = runFocusedRepairDryRunInMemory({
      snapshot,
      allowAdult: false,
      candidateOps: [
        {
          sliceId: 'ep-01:100',
          subjectId: 'character:shen-yan',
          axis: 'physical',
          path: '/note',
          op: 'replace',
          value: '<!-- ADULT_ONLY -->secret',
          rationale: 'adult injection',
        },
      ],
    });
    expect(adultPayloadRes.ok).toBe(false);
    if (!adultPayloadRes.ok) expect(adultPayloadRes.code).toBe('dry_run_rejected');

    // Gate 2: reducer error (increment on string /location)
    const reducerErr = runFocusedRepairDryRunInMemory({
      snapshot,
      allowAdult: false,
      candidateOps: [
        {
          sliceId: 'ep-01:100',
          subjectId: 'character:shen-yan',
          axis: 'physical',
          path: '/location',
          op: 'increment',
          value: 5,
          rationale: 'invalid increment on string',
        },
      ],
    });
    expect(reducerErr.ok).toBe(false);
    if (!reducerErr.ok) expect(reducerErr.code).toBe('dry_run_rejected');

    // Gate 3: zero_effective_change when value matches current reduced state
    const noOp = runFocusedRepairDryRunInMemory({
      snapshot,
      allowAdult: false,
      candidateOps: [
        {
          sliceId: 'ep-01:100',
          subjectId: 'character:shen-yan',
          axis: 'physical',
          path: '/location',
          op: 'replace',
          value: '旧书店',
          rationale: 'same value no-op',
        },
      ],
    });
    expect(noOp.ok).toBe(false);
    if (!noOp.ok) expect(noOp.code).toBe('zero_effective_change');
  });

  it('retries once on dry-run failure, commits amendment overlay atomically, and undoes bit-for-bit', async () => {
    const fakeIpc = createFakeIpc();
    const lockCalls: string[] = [];
    let callCount = 0;
    const runOneShot = vi.fn(async (params) => {
      callCount += 1;
      if (callCount === 1) {
        // Attempt 1 fails Gate 2 (increment on string) -> triggers bounded retry
        return {
          content: JSON.stringify({
            summary: '初次错误尝试',
            ops: [
              {
                sliceId: 'ep-01:100',
                subjectId: 'character:shen-yan',
                axis: 'physical',
                path: '/location',
                op: 'increment',
                value: 1,
                rationale: 'bad op',
              },
            ],
          }),
          modelRef: params.modelRef,
          nativeEntryId: 'e1',
          replayed: false,
        };
      }
      expect(params.history?.length).toBeGreaterThan(0);
      return {
        content: JSON.stringify({
          summary: '将沈砚位置更新为塔楼并调整生命值',
          ops: [
            {
              sliceId: 'ep-01:100',
              subjectId: 'character:shen-yan',
              axis: 'physical',
              path: '/location',
              op: 'replace',
              value: '塔楼',
              rationale: '正文显示已到达塔楼',
            },
            {
              sliceId: 'ep-01:100',
              subjectId: 'character:shen-yan',
              axis: 'physical',
              path: '/hp',
              op: 'replace',
              value: 65,
              rationale: '攀爬受伤',
            },
          ],
        }),
        modelRef: params.modelRef,
        nativeEntryId: 'e2',
        replayed: false,
      };
    });

    const deps = buildTestDeps({ runOneShot });
    const registrar = registerFocusedStateRepairIpc({
      registrarDefaults: {
        ipc: fakeIpc.ipc,
        resolveRatingTrack: () =>
          resolveEffectiveRatingTrack({
            bookDistributionProfile: 'public_serialized',
            inProjectContext: true,
          }),
        withLock: async (dir, fn) => {
          lockCalls.push(dir);
          return await fn();
        },
      },
      engineDeps: deps,
    });

    const event = makeMainFrameEvent(701);
    const preview = await fakeIpc.invoke<FocusedRepairPreviewResult>(
      FOCUSED_REPAIR_CHANNELS.preview,
      event,
      {
        projectPath: projectDir,
        chapterId: 'ch-01',
        instruction: '把沈砚位置改成塔楼，生命值改为 65',
      },
    );

    expect(preview.ok).toBe(true);
    if (!preview.ok) return;
    expect(preview.attempts).toBe(2);
    expect(preview.diffs).toHaveLength(2);
    expect(lockCalls).toEqual([]); // Preview MUST NOT hold project write lock

    // Commit only the first diff via selectedDiffIds subset
    const commit = await fakeIpc.invoke<FocusedRepairCommitResult>(
      FOCUSED_REPAIR_CHANNELS.commit,
      event,
      {
        projectPath: projectDir,
        proposalId: preview.proposalId,
        expectedBaseWorldSha256: preview.baseWorldSha256,
        selectedDiffIds: [preview.diffs[0]!.id],
      },
    );

    expect(commit.ok).toBe(true);
    if (!commit.ok) return;
    expect(lockCalls).toHaveLength(1);
    expect(commit.appliedCount).toBe(1);
    expect(commit.afterWorldSha256).not.toBe(commit.beforeWorldSha256);
    expect(deps.syncUndercurrents).toHaveBeenCalledWith(projectId);
    expect(deps.notifyWorldChanged).toHaveBeenCalledWith(
      expect.objectContaining({ projectId, kind: 'amendment', sliceT: 100 }),
    );
    expect(deps.scheduleNwmRefresh).toHaveBeenCalledWith(
      expect.objectContaining({ projectPath: projectDir, reason: 'focused_repair_commit' }),
    );

    // Derived patches untouched, reduced state reflects amendment overlay
    const patchesAfterCommit = listWorldPatches(projectId, 'character:shen-yan');
    expect(patchesAfterCommit.filter((p) => p.source === 'derived')).toHaveLength(3);
    expect(patchesAfterCommit.filter((p) => p.source === 'amendment')).toHaveLength(1);
    const reducedAfter = reduceWorldSubject(projectId, 'character:shen-yan');
    expect(reducedAfter.state.location).toBe('塔楼');
    expect(reducedAfter.state.hp).toBe(80); // unselected diff untouched

    // Double commit of consumed proposalId fails
    const replayCommit = await fakeIpc.invoke<FocusedRepairCommitResult>(
      FOCUSED_REPAIR_CHANNELS.commit,
      event,
      {
        projectPath: projectDir,
        proposalId: preview.proposalId,
        expectedBaseWorldSha256: commit.afterWorldSha256,
      },
    );
    expect(replayCommit.ok).toBe(false);
    if (!replayCommit.ok) expect(replayCommit.code).toBe('proposal_not_found');

    // One-click undo restores exact beforeWorldSha256 bit-for-bit
    const undo = await fakeIpc.invoke<FocusedRepairUndoResult>(
      FOCUSED_REPAIR_CHANNELS.undo,
      event,
      {
        projectPath: projectDir,
        undoToken: commit.undoToken,
        expectedAfterWorldSha256: commit.afterWorldSha256,
      },
    );
    expect(undo.ok).toBe(true);
    if (!undo.ok) return;
    expect(lockCalls).toHaveLength(3); // commit + replayCommit + undo (0 during preview)
    expect(undo.restoredWorldSha256).toBe(commit.beforeWorldSha256);
    expect(reduceWorldSubject(projectId, 'character:shen-yan').state.location).toBe('旧书店');
    expect(
      listWorldPatches(projectId, 'character:shen-yan').filter((p) => p.source === 'derived'),
    ).toHaveLength(3);

    registrar.dispose();
  });

  it('rejects commit and undo on CAS conflicts without overwriting concurrent writes', async () => {
    const fakeIpc = createFakeIpc();
    const runOneShot = vi.fn(async (params) => ({
      content: JSON.stringify({
        summary: '修正位置',
        ops: [
          {
            sliceId: 'ep-01:100',
            subjectId: 'character:shen-yan',
            axis: 'physical',
            path: '/location',
            op: 'replace',
            value: '钟楼',
            rationale: '同步钟楼',
          },
        ],
      }),
      modelRef: params.modelRef,
      nativeEntryId: 'e-cas',
      replayed: false,
    }));

    const registrar = registerFocusedStateRepairIpc({
      registrarDefaults: {
        ipc: fakeIpc.ipc,
        resolveRatingTrack: () =>
          resolveEffectiveRatingTrack({
            bookDistributionProfile: 'public_serialized',
            inProjectContext: true,
          }),
        withLock: async (_dir, fn) => await fn(),
      },
      engineDeps: buildTestDeps({ runOneShot }),
    });

    const event = makeMainFrameEvent(701);
    const preview1 = await fakeIpc.invoke<FocusedRepairPreviewResult>(
      FOCUSED_REPAIR_CHANNELS.preview,
      event,
      { projectPath: projectDir, chapterId: 'ch-01', instruction: '改为钟楼' },
    );
    expect(preview1.ok).toBe(true);
    if (!preview1.ok) return;

    // Concurrent external write mutates world state before commit
    insertWorldSlice(
      projectId,
      { id: 'ep-01:150', storyTime: 150, title: '并发插入', episodeId: 'ep-01' },
      [
        {
          subjectId: 'character:shen-yan',
          path: '/mood',
          op: 'replace',
          value: '平静',
          axis: 'emotional',
        },
      ],
      [],
      'derived',
      false,
    );

    const casCommit = await fakeIpc.invoke<FocusedRepairCommitResult>(
      FOCUSED_REPAIR_CHANNELS.commit,
      event,
      {
        projectPath: projectDir,
        proposalId: preview1.proposalId,
        expectedBaseWorldSha256: preview1.baseWorldSha256,
      },
    );
    expect(casCommit.ok).toBe(false);
    if (!casCommit.ok) {
      expect(casCommit.code).toBe('cas_conflict');
      expect(casCommit.currentWorldSha256).toMatch(/^[0-9a-f]{64}$/);
    }

    // Re-preview and commit cleanly, then simulate concurrent write before undo
    const preview2 = await fakeIpc.invoke<FocusedRepairPreviewResult>(
      FOCUSED_REPAIR_CHANNELS.preview,
      event,
      { projectPath: projectDir, chapterId: 'ch-01', instruction: '改为钟楼' },
    );
    expect(preview2.ok).toBe(true);
    if (!preview2.ok) return;
    const committed = await fakeIpc.invoke<FocusedRepairCommitResult>(
      FOCUSED_REPAIR_CHANNELS.commit,
      event,
      {
        projectPath: projectDir,
        proposalId: preview2.proposalId,
        expectedBaseWorldSha256: preview2.baseWorldSha256,
      },
    );
    expect(committed.ok).toBe(true);
    if (!committed.ok) return;

    insertWorldSlice(
      projectId,
      { id: 'ep-01:180', storyTime: 180, title: '后续新改写', episodeId: 'ep-01' },
      [
        {
          subjectId: 'character:shen-yan',
          path: '/mood',
          op: 'replace',
          value: '决意',
          axis: 'emotional',
        },
      ],
      [],
      'derived',
      false,
    );

    const casUndo = await fakeIpc.invoke<FocusedRepairUndoResult>(
      FOCUSED_REPAIR_CHANNELS.undo,
      event,
      {
        projectPath: projectDir,
        undoToken: committed.undoToken,
        expectedAfterWorldSha256: committed.afterWorldSha256,
      },
    );
    expect(casUndo.ok).toBe(false);
    if (!casUndo.ok) expect(casUndo.code).toBe('undo_cas_conflict');
    expect(reduceWorldSubject(projectId, 'character:shen-yan').state.location).toBe('钟楼');

    registrar.dispose();
  });

  it('enforces zero-trust schemas, TTL expiry, project close eviction, 00000 sandbox denial, and dual-track zero-oracle block', async () => {
    const fakeIpc = createFakeIpc();
    let clockMs = 1_000_000;
    let allowAdultTrack = false;
    const runOneShot = vi.fn(async (params) => ({
      content: JSON.stringify({
        summary: '修正位置',
        ops: [
          {
            sliceId: 'ep-01:100',
            subjectId: 'character:shen-yan',
            axis: 'physical',
            path: '/location',
            op: 'replace',
            value: '码头',
            rationale: '同步码头',
          },
        ],
      }),
      modelRef: params.modelRef,
      nativeEntryId: 'e-sec',
      replayed: false,
    }));

    const registrar = registerFocusedStateRepairIpc({
      registrarDefaults: {
        ipc: fakeIpc.ipc,
        resolveRatingTrack: () =>
          resolveEffectiveRatingTrack({
            bookDistributionProfile: allowAdultTrack ? 'adult_native_r18' : 'public_serialized',
            inProjectContext: true,
          }),
        withLock: async (_dir, fn) => await fn(),
      },
      engineDeps: buildTestDeps({ runOneShot, now: () => clockMs }),
    });

    const event = makeMainFrameEvent(701);

    // 1. Dual-track Fail-Closed blocks adult chapter (frontmatter adult_only) with 0 LLM calls
    const adultBlocked = await fakeIpc.invoke<FocusedRepairPreviewResult>(
      FOCUSED_REPAIR_CHANNELS.preview,
      event,
      { projectPath: projectDir, chapterId: 'ch-adult', instruction: '修正角色位置' },
    );
    expect(adultBlocked.ok).toBe(false);
    if (!adultBlocked.ok) expect(adultBlocked.code).toBe('rating_track_blocked');
    expect(runOneShot).not.toHaveBeenCalled();

    // 2. 00000 showcase sandbox is hard-blocked at Gate 2 on preview/commit/undo (0 LLM calls)
    const sandboxDir = path.join(tmpRoot, '00000-showcase');
    mkdirSync(sandboxDir, { recursive: true });
    ensureProject({
      projectId: '00000',
      name: 'Showcase Sandbox',
      type: 'novel',
      localFingerprint: sandboxDir,
      path: sandboxDir,
    });
    allowWritableProjectRoot(sandboxDir);
    senderDirs.set(702, sandboxDir);
    const sandboxEvent = makeMainFrameEvent(702);
    for (const [channel, payload] of [
      [
        FOCUSED_REPAIR_CHANNELS.preview,
        { projectPath: sandboxDir, chapterId: 'ch-01', instruction: '试跑沙盒' },
      ],
      [
        FOCUSED_REPAIR_CHANNELS.commit,
        { projectPath: sandboxDir, proposalId: 'p1', expectedBaseWorldSha256: 'a'.repeat(64) },
      ],
      [
        FOCUSED_REPAIR_CHANNELS.undo,
        { projectPath: sandboxDir, undoToken: 'u1', expectedAfterWorldSha256: 'b'.repeat(64) },
      ],
    ] as const) {
      let caught: unknown;
      try {
        await fakeIpc.invoke(channel, sandboxEvent, payload);
      } catch (err) {
        caught = err;
      }
      expect(isShowcaseSandboxReadonlyError(caught)).toBe(true);
    }
    expect(runOneShot).not.toHaveBeenCalled();
    clearEphemeralShowcaseProject();
    revokeWritableProjectRoot(sandboxDir);

    // 3. Zero-trust strict schema rejects raw patch payloads from renderer on commit
    await expect(
      fakeIpc.invoke(FOCUSED_REPAIR_CHANNELS.commit, event, {
        projectPath: projectDir,
        proposalId: 'p1',
        expectedBaseWorldSha256: 'a'.repeat(64),
        rawPatches: [{ path: '/location', value: 'hacked' }],
      }),
    ).rejects.toThrow();

    // 4. Proposal TTL expiry + evictFocusedRepairProject on project close
    const prevA = await fakeIpc.invoke<FocusedRepairPreviewResult>(
      FOCUSED_REPAIR_CHANNELS.preview,
      event,
      { projectPath: projectDir, chapterId: 'ch-01', instruction: '改为码头' },
    );
    expect(prevA.ok).toBe(true);
    if (!prevA.ok) return;

    clockMs += FOCUSED_REPAIR_PROPOSAL_TTL_MS + 1;
    const expiredRes = await fakeIpc.invoke<FocusedRepairCommitResult>(
      FOCUSED_REPAIR_CHANNELS.commit,
      event,
      {
        projectPath: projectDir,
        proposalId: prevA.proposalId,
        expectedBaseWorldSha256: prevA.baseWorldSha256,
      },
    );
    expect(expiredRes.ok).toBe(false);
    if (!expiredRes.ok) expect(expiredRes.code).toBe('proposal_expired');

    const prevB = await fakeIpc.invoke<FocusedRepairPreviewResult>(
      FOCUSED_REPAIR_CHANNELS.preview,
      event,
      { projectPath: projectDir, chapterId: 'ch-01', instruction: '改为码头' },
    );
    expect(prevB.ok).toBe(true);
    if (!prevB.ok) return;

    evictFocusedRepairProject(projectDir);
    const evictedRes = await fakeIpc.invoke<FocusedRepairCommitResult>(
      FOCUSED_REPAIR_CHANNELS.commit,
      event,
      {
        projectPath: projectDir,
        proposalId: prevB.proposalId,
        expectedBaseWorldSha256: prevB.baseWorldSha256,
      },
    );
    expect(evictedRes.ok).toBe(false);
    if (!evictedRes.ok) expect(evictedRes.code).toBe('proposal_not_found');

    // 5. Proposal created on adult track cannot commit after switching to general track
    allowAdultTrack = true;
    const adultPrev = await fakeIpc.invoke<FocusedRepairPreviewResult>(
      FOCUSED_REPAIR_CHANNELS.preview,
      event,
      { projectPath: projectDir, chapterId: 'ch-01', instruction: '改为码头' },
    );
    expect(adultPrev.ok).toBe(true);
    if (!adultPrev.ok) return;
    allowAdultTrack = false;
    const blockedCommit = await fakeIpc.invoke<FocusedRepairCommitResult>(
      FOCUSED_REPAIR_CHANNELS.commit,
      event,
      {
        projectPath: projectDir,
        proposalId: adultPrev.proposalId,
        expectedBaseWorldSha256: adultPrev.baseWorldSha256,
      },
    );
    expect(blockedCommit.ok).toBe(false);
    if (!blockedCommit.ok) expect(blockedCommit.code).toBe('rating_track_blocked');

    registrar.dispose();
  });

  it('preserves prior amendment rows on commit/undo and caps retries at 2 attempts on persistent failure', async () => {
    // Pre-existing amendment on another path in the same slice must survive commit and undo intact
    insertWorldSlice(
      projectId,
      { id: 'ep-01:100', storyTime: 100, title: '塔楼会面', episodeId: 'ep-01' },
      [
        {
          subjectId: 'character:shen-yan',
          path: '/mood',
          op: 'replace',
          value: '专注',
          axis: 'emotional',
          summary: '先前人工修正',
        },
      ],
      [],
      'amendment',
      false,
    );

    const fakeIpc = createFakeIpc();
    let mode: 'fail-always' | 'ok' = 'fail-always';
    const runOneShot = vi.fn(async (params) => {
      if (mode === 'fail-always') {
        return {
          content: JSON.stringify({
            summary: '无变化尝试',
            ops: [
              {
                sliceId: 'ep-01:100',
                subjectId: 'character:shen-yan',
                axis: 'physical',
                path: '/location',
                op: 'replace',
                value: '旧书店',
                rationale: 'no-op',
              },
            ],
          }),
          modelRef: params.modelRef,
          nativeEntryId: 'e-fail',
          replayed: false,
        };
      }
      return {
        content: JSON.stringify({
          summary: '修正位置为书库',
          ops: [
            {
              sliceId: 'ep-01:100',
              subjectId: 'character:shen-yan',
              axis: 'physical',
              path: '/location',
              op: 'replace',
              value: '书库',
              rationale: '正文进入书库',
            },
          ],
        }),
        modelRef: params.modelRef,
        nativeEntryId: 'e-ok',
        replayed: false,
      };
    });

    const registrar = registerFocusedStateRepairIpc({
      registrarDefaults: {
        ipc: fakeIpc.ipc,
        resolveRatingTrack: () =>
          resolveEffectiveRatingTrack({
            bookDistributionProfile: 'public_serialized',
            inProjectContext: true,
          }),
        withLock: async (_dir, fn) => await fn(),
      },
      engineDeps: buildTestDeps({ runOneShot }),
    });

    const event = makeMainFrameEvent(701);
    const exhausted = await fakeIpc.invoke<FocusedRepairPreviewResult>(
      FOCUSED_REPAIR_CHANNELS.preview,
      event,
      { projectPath: projectDir, chapterId: 'ch-01', instruction: '改成旧书店' },
    );
    expect(exhausted.ok).toBe(false);
    if (!exhausted.ok) {
      expect(exhausted.code).toBe('zero_effective_change');
      expect(exhausted.attempts).toBe(2);
    }
    expect(runOneShot).toHaveBeenCalledTimes(2);

    mode = 'ok';
    const prev = await fakeIpc.invoke<FocusedRepairPreviewResult>(
      FOCUSED_REPAIR_CHANNELS.preview,
      event,
      { projectPath: projectDir, chapterId: 'ch-01', instruction: '改为书库' },
    );
    expect(prev.ok).toBe(true);
    if (!prev.ok) return;

    const commit = await fakeIpc.invoke<FocusedRepairCommitResult>(
      FOCUSED_REPAIR_CHANNELS.commit,
      event,
      {
        projectPath: projectDir,
        proposalId: prev.proposalId,
        expectedBaseWorldSha256: prev.baseWorldSha256,
      },
    );
    expect(commit.ok).toBe(true);
    if (!commit.ok) return;
    // Both prior amendment (/mood='专注') and new amendment (/location='书库') coexist
    const midState = reduceWorldSubject(projectId, 'character:shen-yan').state;
    expect(midState.mood).toBe('专注');
    expect(midState.location).toBe('书库');

    const undo = await fakeIpc.invoke<FocusedRepairUndoResult>(
      FOCUSED_REPAIR_CHANNELS.undo,
      event,
      {
        projectPath: projectDir,
        undoToken: commit.undoToken,
        expectedAfterWorldSha256: commit.afterWorldSha256,
      },
    );
    expect(undo.ok).toBe(true);
    if (!undo.ok) return;
    expect(undo.restoredWorldSha256).toBe(commit.beforeWorldSha256);
    const restoredState = reduceWorldSubject(projectId, 'character:shen-yan').state;
    expect(restoredState.mood).toBe('专注');
    expect(restoredState.location).toBe('旧书店');

    registrar.dispose();
  });

  it('blocks CAS bypass attempts even when caller spoofs live world hash on commit/undo', async () => {
    const fakeIpc = createFakeIpc();
    const runOneShot = vi.fn(async (params) => ({
      content: JSON.stringify({
        summary: '修正位置为北门',
        ops: [
          {
            sliceId: 'ep-01:100',
            subjectId: 'character:shen-yan',
            axis: 'physical',
            path: '/location',
            op: 'replace',
            value: '北门',
            rationale: '到达北门',
          },
        ],
      }),
      modelRef: params.modelRef,
      nativeEntryId: 'e-bypass',
      replayed: false,
    }));

    const registrar = registerFocusedStateRepairIpc({
      registrarDefaults: {
        ipc: fakeIpc.ipc,
        resolveRatingTrack: () =>
          resolveEffectiveRatingTrack({
            bookDistributionProfile: 'public_serialized',
            inProjectContext: true,
          }),
        withLock: async (_dir, fn) => await fn(),
      },
      engineDeps: buildTestDeps({ runOneShot }),
    });

    const event = makeMainFrameEvent(701);
    const preview = await fakeIpc.invoke<FocusedRepairPreviewResult>(
      FOCUSED_REPAIR_CHANNELS.preview,
      event,
      { projectPath: projectDir, chapterId: 'ch-01', instruction: '改为北门' },
    );
    expect(preview.ok).toBe(true);
    if (!preview.ok) return;

    // World state changes from SHA_A -> SHA_B concurrently
    insertWorldSlice(
      projectId,
      { id: 'ep-01:120', storyTime: 120, title: '旁路并发写', episodeId: 'ep-01' },
      [
        {
          subjectId: 'character:shen-yan',
          path: '/mood',
          op: 'replace',
          value: '紧张',
          axis: 'emotional',
        },
      ],
      [],
      'derived',
      false,
    );
    const shaB = readLiveWorldSourceSha256(projectId);
    expect(shaB).not.toBe(preview.baseWorldSha256);

    // Caller tries to bypass CAS by passing live shaB instead of proposal's baseWorldSha256
    const spoofCommit = await fakeIpc.invoke<FocusedRepairCommitResult>(
      FOCUSED_REPAIR_CHANNELS.commit,
      event,
      {
        projectPath: projectDir,
        proposalId: preview.proposalId,
        expectedBaseWorldSha256: shaB,
      },
    );
    expect(spoofCommit.ok).toBe(false);
    if (!spoofCommit.ok) {
      expect(spoofCommit.code).toBe('cas_conflict');
      expect(spoofCommit.currentWorldSha256).toBe(shaB);
    }
    expect(reduceWorldSubject(projectId, 'character:shen-yan').state.location).toBe('旧书店');

    // Now preview cleanly on shaB, commit to shaC, then mutate to shaD and try spoofing undo with shaD
    const preview2 = await fakeIpc.invoke<FocusedRepairPreviewResult>(
      FOCUSED_REPAIR_CHANNELS.preview,
      event,
      { projectPath: projectDir, chapterId: 'ch-01', instruction: '改为北门' },
    );
    expect(preview2.ok).toBe(true);
    if (!preview2.ok) return;
    const commit2 = await fakeIpc.invoke<FocusedRepairCommitResult>(
      FOCUSED_REPAIR_CHANNELS.commit,
      event,
      {
        projectPath: projectDir,
        proposalId: preview2.proposalId,
        expectedBaseWorldSha256: preview2.baseWorldSha256,
      },
    );
    expect(commit2.ok).toBe(true);
    if (!commit2.ok) return;

    insertWorldSlice(
      projectId,
      { id: 'ep-01:130', storyTime: 130, title: '提交后新写', episodeId: 'ep-01' },
      [
        {
          subjectId: 'character:shen-yan',
          path: '/mood',
          op: 'replace',
          value: '松弛',
          axis: 'emotional',
        },
      ],
      [],
      'derived',
      false,
    );
    const shaD = readLiveWorldSourceSha256(projectId);
    expect(shaD).not.toBe(commit2.afterWorldSha256);

    const spoofUndo = await fakeIpc.invoke<FocusedRepairUndoResult>(
      FOCUSED_REPAIR_CHANNELS.undo,
      event,
      {
        projectPath: projectDir,
        undoToken: commit2.undoToken,
        expectedAfterWorldSha256: shaD,
      },
    );
    expect(spoofUndo.ok).toBe(false);
    if (!spoofUndo.ok) {
      expect(spoofUndo.code).toBe('undo_cas_conflict');
      expect(spoofUndo.currentWorldSha256).toBe(shaD);
    }
    expect(reduceWorldSubject(projectId, 'character:shen-yan').state.location).toBe('北门');

    registrar.dispose();
  });

  it('preserves epistemic_meta_json across commit and undo, deduplicates selectedDiffIds, and forwards targetChapterId for dual_track_hybrid', async () => {
    // 1. Seed a prior cognitive amendment carrying epistemicMeta on the same slice
    const priorEpistemicMeta = {
      acquisitionTier: 'WITNESS' as const,
      sourceSubjectId: 'character:witness-a',
      noticedCue: '塔楼门锁被撬动',
    };
    insertWorldSlice(
      projectId,
      { id: 'ep-01:100', storyTime: 100, title: '塔楼会面', episodeId: 'ep-01' },
      [
        {
          subjectId: 'character:shen-yan',
          path: '/knows/lock_broken',
          op: 'replace',
          value: true,
          axis: 'cognitive',
          summary: '目击门锁被撬',
          epistemicMeta: priorEpistemicMeta,
        },
      ],
      [],
      'amendment',
      false,
    );

    const fakeIpc = createFakeIpc();
    const ratingTrackCalls: Array<{
      targetChapterId?: string | null;
      targetEpisodeId?: string | null;
    }> = [];
    const runOneShot = vi.fn(async (params) => ({
      content: JSON.stringify({
        summary: '增量调整生命值 +10',
        ops: [
          {
            sliceId: 'ep-01:100',
            subjectId: 'character:shen-yan',
            axis: 'physical',
            path: '/hp',
            op: 'increment',
            value: 10,
            rationale: '包扎恢复 10 点生命',
          },
        ],
      }),
      modelRef: params.modelRef,
      nativeEntryId: 'e-meta',
      replayed: false,
    }));

    const registrar = registerFocusedStateRepairIpc({
      registrarDefaults: {
        ipc: fakeIpc.ipc,
        resolveRatingTrack: (_dir, opts) => {
          ratingTrackCalls.push({
            targetChapterId: opts?.targetChapterId,
            targetEpisodeId: opts?.targetEpisodeId,
          });
          return resolveEffectiveRatingTrack({
            bookDistributionProfile: 'dual_track_hybrid',
            chapterDistributionMode:
              opts?.targetChapterId === 'ch-adult' ? 'internal_unlocked' : 'public_safe',
            inProjectContext: true,
          });
        },
        withLock: async (_dir, fn) => await fn(),
      },
      engineDeps: buildTestDeps({ runOneShot }),
    });

    const event = makeMainFrameEvent(701);

    // 2. Preview + Commit with DUPLICATE selectedDiffIds -> increment applies only ONCE (80 -> 90, NOT 100)
    const preview = await fakeIpc.invoke<FocusedRepairPreviewResult>(
      FOCUSED_REPAIR_CHANNELS.preview,
      event,
      { projectPath: projectDir, chapterId: 'ch-01', instruction: '恢复 10 点生命' },
    );
    expect(preview.ok).toBe(true);
    if (!preview.ok) return;
    expect(ratingTrackCalls[0]?.targetChapterId).toBe('ch-01');

    const diffId = preview.diffs[0]!.id;
    const commit = await fakeIpc.invoke<FocusedRepairCommitResult>(
      FOCUSED_REPAIR_CHANNELS.commit,
      event,
      {
        projectPath: projectDir,
        proposalId: preview.proposalId,
        expectedBaseWorldSha256: preview.baseWorldSha256,
        selectedDiffIds: [diffId, diffId, diffId],
      },
    );
    expect(commit.ok).toBe(true);
    if (!commit.ok) return;
    expect(commit.appliedCount).toBe(1);
    expect(reduceWorldSubject(projectId, 'character:shen-yan').state.hp).toBe(90);
    expect(ratingTrackCalls[1]).toEqual({ targetChapterId: 'ch-01', targetEpisodeId: 'ep-01' });

    // Prior cognitive amendment epistemicMeta survived commit
    const afterCommitCog = listWorldPatches(
      projectId,
      'character:shen-yan',
      undefined,
      'cognitive',
    );
    expect(afterCommitCog).toHaveLength(1);
    expect(afterCommitCog[0]?.epistemicMeta).toEqual(priorEpistemicMeta);

    // Undo restores exact beforeWorldSha256 AND preserves epistemicMeta
    const undo = await fakeIpc.invoke<FocusedRepairUndoResult>(
      FOCUSED_REPAIR_CHANNELS.undo,
      event,
      {
        projectPath: projectDir,
        undoToken: commit.undoToken,
        expectedAfterWorldSha256: commit.afterWorldSha256,
      },
    );
    expect(undo.ok).toBe(true);
    if (!undo.ok) return;
    expect(ratingTrackCalls[2]).toEqual({ targetChapterId: 'ch-01', targetEpisodeId: 'ep-01' });
    expect(undo.restoredWorldSha256).toBe(commit.beforeWorldSha256);
    const afterUndoCog = listWorldPatches(projectId, 'character:shen-yan', undefined, 'cognitive');
    expect(afterUndoCog).toHaveLength(1);
    expect(afterUndoCog[0]?.epistemicMeta).toEqual(priorEpistemicMeta);

    // 3. dual_track_hybrid + internal_unlocked chapter ('ch-adult') is allowed through Gate 5 targetChapterId passthrough
    insertWorldSlice(
      projectId,
      { id: 'ep-adult:500', storyTime: 500, title: '内部解锁章', episodeId: 'ep-adult' },
      [
        {
          subjectId: 'character:shen-yan',
          path: '/location',
          op: 'replace',
          value: '密室',
          axis: 'physical',
        },
      ],
      [],
      'derived',
      false,
    );
    runOneShot.mockResolvedValueOnce({
      content: JSON.stringify({
        summary: '修正内部解锁章位置',
        ops: [
          {
            sliceId: 'ep-adult:500',
            subjectId: 'character:shen-yan',
            axis: 'physical',
            path: '/location',
            op: 'replace',
            value: '暗廊',
            rationale: '正文进入暗廊',
          },
        ],
      }),
      modelRef: { keyId: 'k1', modelId: 'm1' },
      nativeEntryId: 'e-adult-ok',
      replayed: false,
    });
    const adultPreview = await fakeIpc.invoke<FocusedRepairPreviewResult>(
      FOCUSED_REPAIR_CHANNELS.preview,
      event,
      { projectPath: projectDir, chapterId: 'ch-adult', instruction: '改为暗廊' },
    );
    expect(adultPreview.ok).toBe(true);
    if (!adultPreview.ok) return;
    const adultCommit = await fakeIpc.invoke<FocusedRepairCommitResult>(
      FOCUSED_REPAIR_CHANNELS.commit,
      event,
      {
        projectPath: projectDir,
        proposalId: adultPreview.proposalId,
        expectedBaseWorldSha256: adultPreview.baseWorldSha256,
      },
    );
    expect(adultCommit.ok).toBe(true);
    if (!adultCommit.ok) return;
    const adultUndo = await fakeIpc.invoke<FocusedRepairUndoResult>(
      FOCUSED_REPAIR_CHANNELS.undo,
      event,
      {
        projectPath: projectDir,
        undoToken: adultCommit.undoToken,
        expectedAfterWorldSha256: adultCommit.afterWorldSha256,
      },
    );
    expect(adultUndo.ok).toBe(true);
    expect(ratingTrackCalls.slice(-3)).toEqual([
      { targetChapterId: 'ch-adult', targetEpisodeId: undefined },
      { targetChapterId: 'ch-adult', targetEpisodeId: 'ep-adult' },
      { targetChapterId: 'ch-adult', targetEpisodeId: 'ep-adult' },
    ]);

    registrar.dispose();
  });
});
