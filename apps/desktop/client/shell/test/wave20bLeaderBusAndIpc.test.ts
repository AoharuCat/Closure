import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import git from 'isomorphic-git';
import YAML from 'yaml';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  IPC_CHANNEL_REGISTRY,
  PRELOAD_MAX_TOP_LEVEL_KEYS,
  PRELOAD_TOP_LEVEL_KEYS,
  getIpcChannelPolicy,
} from '../../../../../packages/shared-contracts/src/ipc/channelRegistry';

const ipcHandlers = new Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>();
const mockState = vi.hoisted(() => ({
  watchedProjectDir: null as string | null,
  sessionPermissionMode: 'execution' as 'readonly' | 'discussion' | 'execution' | 'auto',
}));

vi.mock('electron', () => ({
  app: { getPath: () => os.tmpdir(), isPackaged: false },
  BrowserWindow: { getAllWindows: () => [] },
  contextBridge: { exposeInMainWorld: vi.fn() },
  ipcRenderer: { invoke: vi.fn(), send: vi.fn(), on: vi.fn(), removeListener: vi.fn() },
  webUtils: { getPathForFile: vi.fn() },
  ipcMain: {
    handle: vi.fn((ch: string, fn: (event: unknown, ...args: unknown[]) => Promise<unknown>) => {
      ipcHandlers.set(ch, fn);
    }),
    removeHandler: vi.fn((ch: string) => {
      ipcHandlers.delete(ch);
    }),
    on: vi.fn(),
  },
}));

vi.mock('@closure/desktop-agent', async (importOriginal) => {
  const orig = await importOriginal<typeof import('@closure/desktop-agent')>();
  return {
    ...orig,
    getAgentSession: vi.fn((sessionId: string) => ({
      id: sessionId,
      projectPath: mockState.watchedProjectDir ?? '',
      permissionMode: mockState.sessionPermissionMode,
    })),
  };
});

import { ipcRenderer } from 'electron';
import { runWithChainNodeScope } from '@closure/desktop-agent';
import { exposedDesktopApi } from '../preload/index';
import { closeAllDbs } from '../main/db/index';
import {
  allowPath,
  allowWritableProjectRoot,
  revokePath,
  revokeWritableProjectRoot,
} from '../main/core/pathGuard';
import {
  SHOWCASE_SANDBOX_SUBDIR,
  registerShowcaseSenderProjectResolver,
} from '../main/core/showcaseExecutionPolicy';
import {
  DEEP_INQUIRY_BRANCH_CHANNELS,
  deleteDeepInquiryRun,
  readPendingInquiryBranchesForTailNote,
  registerDeepInquiryIpc,
  unregisterDeepInquiryIpc,
} from '../main/ipc/deepInquiryIpc';
import {
  deepInquiryReadHandler,
  deepInquiryStartHandler,
  handleDeepInquiryDiscardBranch,
  handleDeepInquiryMerge,
} from '../main/ipc/toolHandlers/deepInquiryHandlers';
import { workbenchEffectTargets } from '../main/core/workbenchEffects';
import {
  commitShadowTreeToProjectBranch,
  ensureProjectGitBaselineCommit,
} from '../main/runtime/deepInquiry/branchGitPlumbing';
import { executeDeepInquiryBranchMerge } from '../main/runtime/deepInquiry/branchMergeCoordinator';
import {
  cleanupShadowBranchWorkspace,
  createShadowBranchWorkspace,
  listActiveShadowWorkspacesForProject,
} from '../main/runtime/deepInquiry/branchShadowWorkspace';
import * as inquiryGraphV20 from '../main/runtime/deepInquiry/inquiryGraphV20';
import {
  closeAllDeepInquiryStores,
  getDeepInquiryStore,
} from '../main/runtime/deepInquiry/sqliteStore';
import { closeAllHindsightDbs } from '../main/runtime/hindsight/store';
import { rmBestEffort } from './rmBestEffort';

function writeFile(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

function makeMainFrameEvent(senderId = 101) {
  const mainFrame = { isDestroyed: () => false };
  return { sender: { id: senderId, mainFrame, isDestroyed: () => false }, senderFrame: mainFrame };
}

function makeBaseYaml(logline = '原始构思概念', locked = false): string {
  return YAML.stringify({
    meta: { id: 'work-20b', title: '测试作品', version: 1, updated_at: '2026-12-05T00:00:00.000Z' },
    creative_brief: { logline, genre: 'scifi' },
    asset_cards: [
      { id: 'char-1', type: 'character', name: '林渊', role: '主角', summary: '旧简介' },
    ],
    field_metadata: {
      creative_brief: { version: 1, source: 'user', locked },
    },
  });
}

describe('Wave 20B — Guarded Branch IPC Channels, Preload Budget & Leader Tool Handlers', () => {
  let tmpRoot: string;
  let fakeHomeDir: string;
  let mainProjectDir: string;
  let homedirSpy: ReturnType<typeof vi.spyOn>;
  const senderProjectMap = new Map<number, string>();
  const cleanupRuns: Array<{
    mainProjectPath: string;
    runId: string;
    shadowWorkspacePath?: string;
  }> = [];

  beforeEach(() => {
    vi.clearAllMocks();
    ipcHandlers.clear();
    senderProjectMap.clear();
    mockState.sessionPermissionMode = 'execution';

    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'closure-w20b-ipc-'));
    fakeHomeDir = path.join(tmpRoot, 'home');
    mainProjectDir = path.join(tmpRoot, 'novel-main');
    fs.mkdirSync(fakeHomeDir, { recursive: true });
    fs.mkdirSync(mainProjectDir, { recursive: true });
    homedirSpy = vi.spyOn(os, 'homedir').mockReturnValue(fakeHomeDir);

    allowPath(mainProjectDir);
    allowWritableProjectRoot(mainProjectDir);
    mockState.watchedProjectDir = mainProjectDir;
    senderProjectMap.set(101, mainProjectDir);
    registerShowcaseSenderProjectResolver((senderId) => senderProjectMap.get(senderId));

    writeFile(path.join(mainProjectDir, 'project.yaml'), makeBaseYaml());
    writeFile(
      path.join(mainProjectDir, 'settings', 'writing-rules.json'),
      JSON.stringify({
        bookDistributionProfile: 'public_serialized',
        projectContentMode: 'all_ages',
      }),
    );
    registerDeepInquiryIpc();
  });

  afterEach(async () => {
    unregisterDeepInquiryIpc();
    registerShowcaseSenderProjectResolver(null);
    senderProjectMap.clear();
    for (const item of cleanupRuns.splice(0)) {
      await cleanupShadowBranchWorkspace(item).catch(() => undefined);
    }
    closeAllDeepInquiryStores();
    closeAllHindsightDbs();
    closeAllDbs();
    revokeWritableProjectRoot(mainProjectDir);
    revokePath(mainProjectDir);
    homedirSpy.mockRestore();
    await rmBestEffort(tmpRoot);
  });

  async function seedBranchRun(
    runId: string,
    opts?: { branchNote?: string; branchLogline?: string; locked?: boolean },
  ) {
    if (opts?.locked) {
      writeFile(path.join(mainProjectDir, 'project.yaml'), makeBaseYaml('原始构思概念', true));
    }
    await ensureProjectGitBaselineCommit(mainProjectDir);
    const created = await createShadowBranchWorkspace({
      mainProjectPath: mainProjectDir,
      runId,
      effectiveRatingTrack: 'all_ages',
    });
    cleanupRuns.push({
      mainProjectPath: mainProjectDir,
      runId,
      shadowWorkspacePath: created.shadowWorkspacePath,
    });

    const store = getDeepInquiryStore(mainProjectDir);
    const now = Date.now();
    store.insertRun({
      summary: {
        runId,
        projectPath: mainProjectDir,
        slug: `slug-${runId}`,
        mode: 'research',
        title: `分支推演 ${runId}`,
        rootQuestion: '如何完善世界观？',
        genrePreset: 'worldbuilding-progressive',
        scalePreset: 'standard',
        status: 'completed',
        currentPhase: 'report',
        dualLoopRound: 1,
        activeSistersCount: 0,
        unreadResults: 1,
        pendingAuthorDecisionCount: 0,
        tokensSettled: 1200,
        unlimitedCeiling: true,
        leaseHealth: 'healthy',
        artifactDirRelPath: `research/${runId}`,
        branchMetadata: {
          workspaceMode: 'branch_workspace',
          branchName: created.branchName,
          baseCommitOid: created.baseCommitOid,
          headCommitOid: created.baseCommitOid,
          shadowWorkspacePath: created.shadowWorkspacePath,
          mergeStatus: 'active',
          commitCount: 0,
          journalOpCount: 0,
        },
        createdAtMs: now,
        updatedAtMs: now,
      },
      config: {
        depth: 2,
        sisterParallel: 2,
        materialDocIds: [],
        budget: {},
        roleModels: {},
        workspaceMode: 'branch_workspace',
      },
    });

    if (opts?.branchNote) {
      writeFile(
        path.join(created.shadowWorkspacePath, 'research', 'world-note.md'),
        opts.branchNote,
      );
    }
    if (opts?.branchLogline) {
      writeFile(
        path.join(created.shadowWorkspacePath, 'project.yaml'),
        makeBaseYaml(opts.branchLogline, opts.locked),
      );
    }
    const commitRes = await commitShadowTreeToProjectBranch({
      mainProjectPath: mainProjectDir,
      shadowWorkspacePath: created.shadowWorkspacePath,
      branchName: created.branchName,
      baseCommitOid: created.baseCommitOid,
      parentCommitOid: created.baseCommitOid,
      message: 'shadow edit',
    });
    store.updateRunBranchMetadata(runId, {
      headCommitOid: commitRes.commitOid,
      commitCount: 1,
      mergeStatus: 'ready_clean',
    });
    return created;
  }

  it('enforces <=800L budget on channelRegistry.ts & desktopApi.ts, ===25 preload namespaces, and wires all 3 deepInquiry:branch-* channels', async () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const registryLines = fs
      .readFileSync(
        resolve(here, '../../../../../packages/shared-contracts/src/ipc/channelRegistry.ts'),
        'utf8',
      )
      .split(/\r?\n/).length;
    const desktopApiLines = fs
      .readFileSync(
        resolve(here, '../../../../../packages/shared-contracts/src/ipc/desktopApi.ts'),
        'utf8',
      )
      .split(/\r?\n/).length;

    const archBaseline = JSON.parse(
      fs.readFileSync(
        resolve(here, '../../../../../scripts/quality/architecture-baseline.json'),
        'utf8',
      ),
    ) as { entries?: Array<{ file?: string; rule?: string; maxLines?: number }> };
    const desktopApiRatchet =
      archBaseline.entries?.find(
        (e) =>
          e.rule === 'no-god-file-over-800-lines' &&
          e.file === 'packages/shared-contracts/src/ipc/desktopApi.ts',
      )?.maxLines ?? 800;

    expect(registryLines).toBeLessThanOrEqual(800);
    expect(desktopApiLines).toBeLessThanOrEqual(desktopApiRatchet);
    expect(PRELOAD_TOP_LEVEL_KEYS).toHaveLength(25);
    expect(PRELOAD_TOP_LEVEL_KEYS.length).toBeLessThanOrEqual(PRELOAD_MAX_TOP_LEVEL_KEYS);
    expect(IPC_CHANNEL_REGISTRY.some((e) => e.preloadPath === 'deepInquiry.branchDryRun')).toBe(
      true,
    );

    expect(getIpcChannelPolicy('deepInquiry:branch-dry-run')).toMatchObject({
      risk: 'read',
      sandboxPolicy: 'allow',
      mainFrameOnly: true,
      preloadPaths: ['deepInquiry.branchDryRun'],
    });
    expect(getIpcChannelPolicy('deepInquiry:branch-merge')).toMatchObject({
      risk: 'write',
      sandboxPolicy: 'deny-showcase-write',
      mainFrameOnly: true,
      preloadPaths: ['deepInquiry.branchMerge'],
    });
    expect(getIpcChannelPolicy('deepInquiry:branch-discard')).toMatchObject({
      risk: 'write',
      sandboxPolicy: 'deny-showcase-write',
      mainFrameOnly: true,
      preloadPaths: ['deepInquiry.branchDiscard'],
    });

    vi.mocked(ipcRenderer.invoke).mockResolvedValueOnce({ ok: true });
    await exposedDesktopApi.deepInquiry.branchDryRun({ projectPath: '/p', runId: 'inq-1' });
    expect(ipcRenderer.invoke).toHaveBeenLastCalledWith('deepInquiry:branch-dry-run', {
      projectPath: '/p',
      runId: 'inq-1',
    });

    vi.mocked(ipcRenderer.invoke).mockResolvedValueOnce({ ok: true });
    await exposedDesktopApi.deepInquiry.branchMerge({ projectPath: '/p', runId: 'inq-1' });
    expect(ipcRenderer.invoke).toHaveBeenLastCalledWith('deepInquiry:branch-merge', {
      projectPath: '/p',
      runId: 'inq-1',
    });

    vi.mocked(ipcRenderer.invoke).mockResolvedValueOnce({ ok: true });
    await exposedDesktopApi.deepInquiry.branchDiscard({ projectPath: '/p', runId: 'inq-1' });
    expect(ipcRenderer.invoke).toHaveBeenLastCalledWith('deepInquiry:branch-discard', {
      projectPath: '/p',
      runId: 'inq-1',
    });
  });

  it('guards deepInquiry:branch-dry-run, branch-merge, and branch-discard with sender binding, 00000 sandbox denial, and main-process Fail-Closed rating track', async () => {
    // Pure-read pending-branch provider returns null with ZERO inquiry.sqlite creation on empty project
    expect(readPendingInquiryBranchesForTailNote(mainProjectDir)).toBeNull();
    expect(fs.existsSync(path.join(mainProjectDir, '.closure', 'inquiry', 'inquiry.sqlite'))).toBe(
      false,
    );

    await seedBranchRun('inq-ipc-clean', { branchNote: '# 设定补充\n安全全龄内容\n' });
    const pendingBeforeMerge = readPendingInquiryBranchesForTailNote(mainProjectDir);
    expect(pendingBeforeMerge).toEqual([
      expect.objectContaining({
        runId: 'inq-ipc-clean',
        branchName: 'di/inq-ipc-clean',
        mergeStatus: 'ready_clean',
      }),
    ]);
    const dryRunFn = ipcHandlers.get(DEEP_INQUIRY_BRANCH_CHANNELS.branchDryRun)!;
    const mergeFn = ipcHandlers.get(DEEP_INQUIRY_BRANCH_CHANNELS.branchMerge)!;
    const discardFn = ipcHandlers.get(DEEP_INQUIRY_BRANCH_CHANNELS.branchDiscard)!;
    const mainEvent = makeMainFrameEvent(101);

    // Cross-project sender binding rejection
    const otherProject = path.join(tmpRoot, 'other-project');
    fs.mkdirSync(otherProject, { recursive: true });
    senderProjectMap.set(202, otherProject);
    await expect(
      dryRunFn(makeMainFrameEvent(202), { projectPath: mainProjectDir, runId: 'inq-ipc-clean' }),
    ).rejects.toThrow(/cross-project|mismatch|unbound/i);

    // 00000 sandbox write denial on merge & discard + zero lazy DB creation on tail-note provider
    const sandboxDir = path.join(tmpRoot, SHOWCASE_SANDBOX_SUBDIR);
    fs.mkdirSync(sandboxDir, { recursive: true });
    expect(readPendingInquiryBranchesForTailNote(sandboxDir)).toBeNull();
    expect(fs.existsSync(path.join(sandboxDir, '.closure', 'inquiry', 'inquiry.sqlite'))).toBe(
      false,
    );
    await expect(
      mergeFn(mainEvent, { projectPath: sandboxDir, runId: 'inq-ipc-clean' }),
    ).rejects.toThrow();
    await expect(
      discardFn(mainEvent, { projectPath: sandboxDir, runId: 'inq-ipc-clean' }),
    ).rejects.toThrow();

    // Live dry-run succeeds
    const dryRes = (await dryRunFn(mainEvent, {
      projectPath: mainProjectDir,
      runId: 'inq-ipc-clean',
    })) as { ok: boolean; report?: { status: string; canDirectMerge: boolean } };
    expect(dryRes.ok).toBe(true);
    expect(dryRes.report?.status).toBe('clean');
    expect(dryRes.report?.canDirectMerge).toBe(true);

    // Renderer forged allowAdult=true is ignored; main-process all_ages blocks adult payload
    const adultRejected = (await mergeFn(mainEvent, {
      projectPath: mainProjectDir,
      runId: 'inq-ipc-clean',
      allowAdult: true,
      commitMessage: '含 R18 成人限制级剧情',
    })) as { ok: boolean; reason?: string };
    expect(adultRejected.ok).toBe(false);
    expect(adultRejected.reason).toBe('dual_track_adult_rejected');

    // Clean merge succeeds and lands research/world-note.md onto main
    const mergeRes = (await mergeFn(mainEvent, {
      projectPath: mainProjectDir,
      runId: 'inq-ipc-clean',
      requireCleanDirectMerge: true,
    })) as { ok: boolean; mergeCommitOid?: string; writtenPaths?: string[] };
    expect(mergeRes.ok).toBe(true);
    expect(mergeRes.mergeCommitOid).toBeTruthy();
    expect(mergeRes.writtenPaths).toContain('research/world-note.md');
    expect(fs.existsSync(path.join(mainProjectDir, 'research', 'world-note.md'))).toBe(true);
  });

  it('refreshes live branch dry-run report in deep_inquiry_read and handles conflict refusal + resolved merge + discard in Leader handlers', async () => {
    await seedBranchRun('inq-conflict-run', {
      branchLogline: '分支修改后的构思概念',
      locked: true,
    });

    // 1. workbenchEffectTargets enforces runId & declares derived + git targets
    expect(workbenchEffectTargets('deep_inquiry_merge', { runId: 'inq-conflict-run' })).toEqual([
      { domain: 'derived', id: 'deep-inquiry:inq-conflict-run' },
      { domain: 'git', id: 'project' },
    ]);
    expect(
      workbenchEffectTargets('deep_inquiry_discard_branch', { runId: 'inq-conflict-run' }),
    ).toEqual([
      { domain: 'derived', id: 'deep-inquiry:inq-conflict-run' },
      { domain: 'git', id: 'project' },
    ]);
    expect(() => workbenchEffectTargets('deep_inquiry_merge', {})).toThrow(
      /workbench-effect-target-required/,
    );

    // 2. deep_inquiry_read computes live dry-run report showing locked field conflict
    const abort = new AbortController().signal;
    const readRes = await deepInquiryReadHandler({
      params: { runId: 'inq-conflict-run' },
      projectDir: mainProjectDir,
      sessionId: 'sess-1',
      abort,
    });
    expect(readRes.metadata?.ok).toBe(true);
    expect(readRes.output).toContain('影子分支工作区与三方合并预览');
    expect(readRes.output).toContain('di/inq-conflict-run');
    const report = readRes.metadata?.branchMergeReport as {
      status: string;
      lockedConflictCount: number;
      conflicts: Array<{ id: string }>;
    };
    expect(report?.status).toBe('conflict');
    expect(report?.lockedConflictCount).toBeGreaterThanOrEqual(1);

    // 3. handleDeepInquiryMerge blocks readonly session and chapter-chain scope
    mockState.sessionPermissionMode = 'readonly';
    const readonlyRes = await handleDeepInquiryMerge({
      params: { runId: 'inq-conflict-run' },
      projectDir: mainProjectDir,
      sessionId: 'sess-readonly',
      abort,
    });
    expect(readonlyRes.metadata?.ok).toBe(false);
    expect(readonlyRes.metadata?.error).toBe('readonly-session-forbidden');

    mockState.sessionPermissionMode = 'execution';
    await expect(
      runWithChainNodeScope(
        {
          projectPath: mainProjectDir,
          parentSessionId: 'leader-1',
          chainNodeId: 'draft-writer-agent',
          chainRunId: 'chain-run-1',
        },
        false,
        () =>
          handleDeepInquiryMerge({
            params: { runId: 'inq-conflict-run' },
            projectDir: mainProjectDir,
            sessionId: 'sess-chain',
            abort,
          }),
      ),
    ).rejects.toThrow('deep-inquiry-tools-forbidden-in-chapter-chain');

    // 4. Unresolved locked conflict returns structured conflicts cleanly without mutating main
    const conflictMergeRes = await handleDeepInquiryMerge({
      params: { runId: 'inq-conflict-run' },
      projectDir: mainProjectDir,
      sessionId: 'sess-1',
      abort,
    });
    expect(conflictMergeRes.metadata?.ok).toBe(false);
    expect(conflictMergeRes.metadata?.reason).toBe('unresolved_conflicts');
    expect((conflictMergeRes.metadata?.conflicts as unknown[]).length).toBeGreaterThanOrEqual(1);
    expect(fs.readFileSync(path.join(mainProjectDir, 'project.yaml'), 'utf8')).toContain(
      '原始构思概念',
    );

    // 5. Passing explicit conflict resolution + allowLockedOverride merges cleanly
    const conflictId = report.conflicts[0]!.id;
    const resolvedMergeRes = await handleDeepInquiryMerge({
      params: {
        runId: 'inq-conflict-run',
        selection: {
          allowLockedOverride: true,
          resolutions: [{ conflictId, action: 'take_branch' }],
        },
      },
      projectDir: mainProjectDir,
      sessionId: 'sess-1',
      abort,
    });
    expect(resolvedMergeRes.metadata?.ok).toBe(true);
    expect(fs.readFileSync(path.join(mainProjectDir, 'project.yaml'), 'utf8')).toContain(
      '分支修改后的构思概念',
    );

    // 6. Discard branch cleans up shadow workspace & ref without touching main
    const discardCreated = await seedBranchRun('inq-discard-run', {
      branchNote: '# 临时草案\n将被丢弃\n',
    });
    const discardRes = await handleDeepInquiryDiscardBranch({
      params: { runId: 'inq-discard-run' },
      projectDir: mainProjectDir,
      sessionId: 'sess-1',
      abort,
    });
    expect(discardRes.metadata?.ok).toBe(true);
    expect(discardRes.metadata?.branchName).toBe('di/inq-discard-run');
    expect(fs.existsSync(discardCreated.shadowWorkspacePath)).toBe(false);
    expect(fs.existsSync(path.join(mainProjectDir, 'research', 'world-note.md'))).toBe(false);
  });

  it('enforces dual-track zero-oracle on adult branch conflicts, forwards readContext in deep_inquiry_start, and frees max-3 slot in deleteDeepInquiryRun', async () => {
    const adultSecret = 'nsfw_r18_adult_conflict_secret_token';
    await seedBranchRun('inq-adult-conflict', {
      branchLogline: `r18成人密谋：${adultSecret}`,
      locked: true,
    });

    // 1a. Coordinator rejects adult branch conflict BEFORE unresolved_conflicts & redacts report
    const coordRes = await executeDeepInquiryBranchMerge({
      mainProjectPath: mainProjectDir,
      runId: 'inq-adult-conflict',
      effectiveRatingTrack: 'all_ages',
    });
    expect(coordRes.ok).toBe(false);
    expect(coordRes.reason).toBe('dual_track_adult_rejected');
    expect(coordRes.report.conflicts).toEqual([]);
    expect(coordRes.report.changedFiles).toEqual([]);
    expect(JSON.stringify(coordRes)).not.toContain(adultSecret);

    // 1b. Guarded IPC branch-dry-run & branch-merge hide adult conflict diffs on all_ages
    const dryRunHandler = ipcHandlers.get(DEEP_INQUIRY_BRANCH_CHANNELS.branchDryRun)!;
    const mergeHandler = ipcHandlers.get(DEEP_INQUIRY_BRANCH_CHANNELS.branchMerge)!;
    const ipcDryRes = (await dryRunHandler(makeMainFrameEvent(101), {
      projectPath: mainProjectDir,
      runId: 'inq-adult-conflict',
    })) as { ok: boolean };
    expect(ipcDryRes.ok).toBe(false);
    expect(JSON.stringify(ipcDryRes)).not.toContain(adultSecret);

    const ipcMergeRes = (await mergeHandler(makeMainFrameEvent(101), {
      projectPath: mainProjectDir,
      runId: 'inq-adult-conflict',
    })) as { ok: boolean; reason?: string; report?: unknown };
    expect(ipcMergeRes.ok).toBe(false);
    expect(ipcMergeRes.reason).toBe('dual_track_adult_rejected');
    expect(ipcMergeRes.report).toBeUndefined();
    expect(JSON.stringify(ipcMergeRes)).not.toContain(adultSecret);

    // 1c. Leader handlers (handleDeepInquiryMerge & deepInquiryReadHandler) hide adult conflict diffs
    const abort = new AbortController().signal;
    const toolMergeRes = await handleDeepInquiryMerge({
      params: { runId: 'inq-adult-conflict' },
      projectDir: mainProjectDir,
      sessionId: 'sess-1',
      abort,
    });
    expect(toolMergeRes.metadata?.ok).toBe(false);
    expect(toolMergeRes.metadata?.reason).toBe('dual_track_adult_rejected');
    expect(JSON.stringify(toolMergeRes)).not.toContain(adultSecret);

    const toolReadRes = await deepInquiryReadHandler({
      params: { runId: 'inq-adult-conflict' },
      projectDir: mainProjectDir,
      sessionId: 'sess-1',
      abort,
    });
    expect(toolReadRes.metadata?.ok).toBe(false);
    expect(JSON.stringify(toolReadRes)).not.toContain(adultSecret);

    // 2. deepInquiryStartHandler forwards ctx.readContext into createInquiryRun
    const fakeReadContext = {
      h: { kind: 'ok' as const, snapshotVersion: 'v1' },
      t: { kind: 'author-plan' as const },
      pov: { kind: 'author' as const },
    };
    const createSpy = vi.spyOn(inquiryGraphV20, 'createInquiryRun').mockResolvedValueOnce({
      ok: false,
      error: 'mocked-stop',
    });
    try {
      await deepInquiryStartHandler({
        params: {
          mode: 'research',
          title: '验证透传',
          rootQuestion: '如何设计双线暗伏？',
        },
        projectDir: mainProjectDir,
        sessionId: 'sess-start-1',
        readContext: fakeReadContext as never,
        abort,
      });
      expect(createSpy).toHaveBeenCalledTimes(1);
      expect(createSpy.mock.calls[0]?.[0]).toEqual(
        expect.objectContaining({ readContext: fakeReadContext }),
      );
    } finally {
      createSpy.mockRestore();
    }

    // 3. deleteDeepInquiryRun cleans up shadow workspace + `di/<runId>` ref and frees max-3 slot
    const s1 = await seedBranchRun('inq-slot-1', { branchNote: '# slot 1\n' });
    await seedBranchRun('inq-slot-2', { branchNote: '# slot 2\n' });
    // Now 3 active slots exist (inq-adult-conflict, inq-slot-1, inq-slot-2) -> 4th must fail
    await expect(
      createShadowBranchWorkspace({
        mainProjectPath: mainProjectDir,
        runId: 'inq-slot-overflow',
        effectiveRatingTrack: 'all_ages',
      }),
    ).rejects.toThrow(/Maximum active shadow branch workspaces/);

    const delRes = await deleteDeepInquiryRun(mainProjectDir, 'inq-slot-1');
    expect(delRes.ok).toBe(true);
    expect(delRes.deleted).toBe(true);
    expect(fs.existsSync(s1.shadowWorkspacePath)).toBe(false);
    expect(
      listActiveShadowWorkspacesForProject(mainProjectDir).some((r) => r.runId === 'inq-slot-1'),
    ).toBe(false);
    await expect(
      git.resolveRef({
        fs,
        gitdir: path.join(mainProjectDir, '.git'),
        ref: 'refs/heads/di/inq-slot-1',
      }),
    ).rejects.toThrow();

    // Slot is freed -> creating a new shadow workspace succeeds!
    const s4 = await createShadowBranchWorkspace({
      mainProjectPath: mainProjectDir,
      runId: 'inq-slot-4',
      effectiveRatingTrack: 'all_ages',
    });
    cleanupRuns.push({
      mainProjectPath: mainProjectDir,
      runId: 'inq-slot-4',
      shadowWorkspacePath: s4.shadowWorkspacePath,
    });
    expect(fs.existsSync(s4.shadowWorkspacePath)).toBe(true);
  });

  it('succeeds on default all_ages project.yaml containing meta.content_rating.r18=false and rejects genuine adult content BEFORE mutating main HEAD (zero split-brain)', async () => {
    const makeDefaultAllAgesYaml = (logline: string, r18Flag = false) =>
      YAML.stringify({
        meta: {
          id: 'work-all-ages-default',
          title: '默认全龄作品',
          content_rating: {
            sex: 'S0',
            violence: 'V0',
            r18: r18Flag,
            rubricVersion: 'closure-content-v1',
            origin: 'automatic',
          },
          version: 1,
          updated_at: '2026-12-05T00:00:00.000Z',
        },
        creative_brief: { logline, genre: 'scifi' },
        asset_cards: [
          { id: 'char-1', type: 'character', name: '林渊', role: '主角', summary: '旧简介' },
        ],
        field_metadata: { creative_brief: { version: 1, source: 'user', locked: false } },
      });

    writeFile(
      path.join(mainProjectDir, 'project.yaml'),
      makeDefaultAllAgesYaml('默认全龄原始构思', false),
    );
    await ensureProjectGitBaselineCommit(mainProjectDir, 'baseline-all-ages-r18-false');

    const dryRunFn = ipcHandlers.get(DEEP_INQUIRY_BRANCH_CHANNELS.branchDryRun)!;
    const mergeFn = ipcHandlers.get(DEEP_INQUIRY_BRANCH_CHANNELS.branchMerge)!;
    const mainEvent = makeMainFrameEvent(101);

    // 1. Benign branch edit touching project.yaml with `meta.content_rating.r18: false` MUST pass dry-run & merge cleanly
    const cleanWs = await createShadowBranchWorkspace({
      mainProjectPath: mainProjectDir,
      runId: 'inq-all-ages-r18-false',
      effectiveRatingTrack: 'all_ages',
    });
    cleanupRuns.push({
      mainProjectPath: mainProjectDir,
      runId: cleanWs.runId,
      shadowWorkspacePath: cleanWs.shadowWorkspacePath,
    });
    const store = getDeepInquiryStore(mainProjectDir);
    const now = Date.now();
    const registerRun = (runId: string, ws: typeof cleanWs, headCommitOid: string) => {
      store.insertRun({
        summary: {
          runId,
          projectPath: mainProjectDir,
          slug: `slug-${runId}`,
          mode: 'research',
          title: `推演 ${runId}`,
          rootQuestion: '如何完善大纲？',
          genrePreset: 'worldbuilding-progressive',
          scalePreset: 'standard',
          status: 'completed',
          currentPhase: 'report',
          dualLoopRound: 1,
          activeSistersCount: 0,
          unreadResults: 1,
          pendingAuthorDecisionCount: 0,
          tokensSettled: 500,
          unlimitedCeiling: true,
          leaseHealth: 'healthy',
          artifactDirRelPath: `research/${runId}`,
          branchMetadata: {
            workspaceMode: 'branch_workspace',
            branchName: ws.branchName,
            baseCommitOid: ws.baseCommitOid,
            headCommitOid,
            shadowWorkspacePath: ws.shadowWorkspacePath,
            mergeStatus: 'ready_clean',
            commitCount: 1,
            journalOpCount: 0,
          },
          createdAtMs: now,
          updatedAtMs: now,
        },
        config: {
          depth: 2,
          sisterParallel: 2,
          materialDocIds: [],
          budget: {},
          roleModels: {},
          workspaceMode: 'branch_workspace',
        },
      });
    };

    writeFile(
      path.join(cleanWs.shadowWorkspacePath, 'project.yaml'),
      makeDefaultAllAgesYaml('分支完善后的全龄构思', false),
    );
    const cleanCommit = await commitShadowTreeToProjectBranch({
      mainProjectPath: mainProjectDir,
      shadowWorkspacePath: cleanWs.shadowWorkspacePath,
      branchName: cleanWs.branchName,
      baseCommitOid: cleanWs.baseCommitOid,
      parentCommitOid: cleanWs.baseCommitOid,
      message: 'clean all_ages project.yaml edit',
    });
    registerRun(cleanWs.runId, cleanWs, cleanCommit.commitOid);

    const dryOk = (await dryRunFn(mainEvent, {
      projectPath: mainProjectDir,
      runId: cleanWs.runId,
    })) as {
      ok: boolean;
      report?: {
        status: string;
        canDirectMerge: boolean;
        changedFiles: Array<{ filePath: string; previewUnifiedDiff?: string }>;
      };
    };
    expect(dryOk.ok).toBe(true);
    expect(dryOk.report?.status).toBe('clean');
    expect(dryOk.report?.canDirectMerge).toBe(true);
    const projDiff = dryOk.report?.changedFiles.find((f) => f.filePath === 'project.yaml');
    expect(projDiff?.previewUnifiedDiff ?? '').not.toContain('r18: false');

    const mergeOk = (await mergeFn(mainEvent, {
      projectPath: mainProjectDir,
      runId: cleanWs.runId,
      requireCleanDirectMerge: true,
    })) as { ok: boolean; mergeCommitOid?: string; writtenPaths?: string[] };
    expect(mergeOk.ok).toBe(true);
    expect(mergeOk.mergeCommitOid).toBeTruthy();
    expect(mergeOk.writtenPaths).toContain('project.yaml');
    const mergedMainYaml = fs.readFileSync(path.join(mainProjectDir, 'project.yaml'), 'utf8');
    expect(mergedMainYaml.startsWith('meta:\n')).toBe(true);
    expect(mergedMainYaml).toContain('分支完善后的全龄构思');

    // 2a. Genuine adult flip (`meta.content_rating.r18: true`) MUST be rejected BEFORE advancing main HEAD
    const mainHeadBeforeR18True = await git.resolveRef({ fs, dir: mainProjectDir, ref: 'HEAD' });
    const badFlagWs = await createShadowBranchWorkspace({
      mainProjectPath: mainProjectDir,
      runId: 'inq-adult-r18-true',
      effectiveRatingTrack: 'all_ages',
    });
    cleanupRuns.push({
      mainProjectPath: mainProjectDir,
      runId: badFlagWs.runId,
      shadowWorkspacePath: badFlagWs.shadowWorkspacePath,
    });
    writeFile(
      path.join(badFlagWs.shadowWorkspacePath, 'project.yaml'),
      makeDefaultAllAgesYaml('企图解锁 R18 标记', true),
    );
    const badFlagCommit = await commitShadowTreeToProjectBranch({
      mainProjectPath: mainProjectDir,
      shadowWorkspacePath: badFlagWs.shadowWorkspacePath,
      branchName: badFlagWs.branchName,
      baseCommitOid: badFlagWs.baseCommitOid,
      parentCommitOid: badFlagWs.baseCommitOid,
      message: 'flip r18 to true',
    });
    registerRun(badFlagWs.runId, badFlagWs, badFlagCommit.commitOid);

    const dryBadFlag = (await dryRunFn(mainEvent, {
      projectPath: mainProjectDir,
      runId: badFlagWs.runId,
    })) as { ok: boolean };
    expect(dryBadFlag.ok).toBe(false);
    const mergeBadFlag = (await mergeFn(mainEvent, {
      projectPath: mainProjectDir,
      runId: badFlagWs.runId,
    })) as { ok: boolean; reason?: string };
    expect(mergeBadFlag.ok).toBe(false);
    expect(mergeBadFlag.reason).toBe('dual_track_adult_rejected');
    expect(await git.resolveRef({ fs, dir: mainProjectDir, ref: 'HEAD' })).toBe(
      mainHeadBeforeR18True,
    );
    expect(
      YAML.parse(fs.readFileSync(path.join(mainProjectDir, 'project.yaml'), 'utf8')).meta
        .content_rating.r18,
    ).toBe(false);

    // 2b. Genuine explicit adult prose in a chapter file (no frontmatter) MUST be rejected BEFORE advancing main HEAD
    const mainHeadBeforeProse = await git.resolveRef({ fs, dir: mainProjectDir, ref: 'HEAD' });
    const badProseWs = await createShadowBranchWorkspace({
      mainProjectPath: mainProjectDir,
      runId: 'inq-adult-prose',
      effectiveRatingTrack: 'all_ages',
    });
    cleanupRuns.push({
      mainProjectPath: mainProjectDir,
      runId: badProseWs.runId,
      shadowWorkspacePath: badProseWs.shadowWorkspacePath,
    });
    writeFile(
      path.join(badProseWs.shadowWorkspacePath, 'chapters', 'ch-adult-leak.md'),
      '# 第二章\n含限制级成人向肉文床戏描写。\n',
    );
    const badProseCommit = await commitShadowTreeToProjectBranch({
      mainProjectPath: mainProjectDir,
      shadowWorkspacePath: badProseWs.shadowWorkspacePath,
      branchName: badProseWs.branchName,
      baseCommitOid: badProseWs.baseCommitOid,
      parentCommitOid: badProseWs.baseCommitOid,
      message: 'adult prose chapter',
    });
    registerRun(badProseWs.runId, badProseWs, badProseCommit.commitOid);

    const dryBadProse = (await dryRunFn(mainEvent, {
      projectPath: mainProjectDir,
      runId: badProseWs.runId,
    })) as { ok: boolean };
    expect(dryBadProse.ok).toBe(false);
    const mergeBadProse = (await mergeFn(mainEvent, {
      projectPath: mainProjectDir,
      runId: badProseWs.runId,
    })) as { ok: boolean; reason?: string };
    expect(mergeBadProse.ok).toBe(false);
    expect(mergeBadProse.reason).toBe('dual_track_adult_rejected');
    expect(await git.resolveRef({ fs, dir: mainProjectDir, ref: 'HEAD' })).toBe(
      mainHeadBeforeProse,
    );
    expect(fs.existsSync(path.join(mainProjectDir, 'chapters', 'ch-adult-leak.md'))).toBe(false);

    // 3. Leader tools (`deepInquiryReadHandler` & `handleDeepInquiryMerge`) match IPC zero-false-positive & zero-split-brain behavior
    const abort = new AbortController().signal;
    const leaderBadRead = await deepInquiryReadHandler({
      params: { runId: badProseWs.runId },
      projectDir: mainProjectDir,
      sessionId: 'sess-leader-sec',
      abort,
    });
    expect(leaderBadRead.metadata?.ok).toBe(false);
    const leaderBadMerge = await handleDeepInquiryMerge({
      params: { runId: badProseWs.runId },
      projectDir: mainProjectDir,
      sessionId: 'sess-leader-sec',
      abort,
    });
    expect(leaderBadMerge.metadata?.ok).toBe(false);
    expect(leaderBadMerge.metadata?.reason).toBe('dual_track_adult_rejected');
    expect(await git.resolveRef({ fs, dir: mainProjectDir, ref: 'HEAD' })).toBe(
      mainHeadBeforeProse,
    );
  });
});
