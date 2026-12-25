import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  cancelInflightDeconPipeline,
  hasAnyInflightDeconPipeline,
  listInflightDeconJobIds,
  registerInflightDeconPipeline,
} from '../main/decon/deconInflight';
import {
  allowWritableProjectRoot,
  assertWritableSafePath,
  revokeWritableProjectRoot,
} from '../main/core/pathGuard';
import {
  cleanupShadowBranchWorkspace,
  getProjectShadowSlotUsage,
  rehydrateShadowWorkspaceRegistration,
  resolveShadowWorkspaceContext,
} from '../main/runtime/deepInquiry/branchShadowWorkspace';
import { reconcileOrphanedRunningInquiryRuns } from '../main/runtime/deepInquiry/inquiryGraphV20';
import {
  ensureShadowWorkspaceReadyForResume,
  rehydrateProjectShadowWorkspacesFromStore,
} from '../main/runtime/deepInquiry/inquiryRecoveryHelpers';
import { buildWorkspaceArtifactRelDir } from '../main/runtime/deepInquiry/markdownProjector';
import {
  DynamicRequestLeaseTracker,
  registerActiveRunLeaseTracker,
  settleOutOfBandTokensOnActiveRun,
  unregisterActiveRunLeaseTracker,
} from '../main/runtime/deepInquiry/modelDriver';
import {
  __setNonAcpLlmConcurrencyCapForTest,
  canonicalInquiryProjectKey,
  canonicalInquiryRunKey,
  clearActiveSisterCardsForRun,
  getActiveDeepWorkCounts,
  getActiveSisterCardCount,
  getNonAcpLlmConcurrencyStats,
  hasActiveDeepWork,
  markSisterCardActive,
  onProjectDeepWorkDrained,
  registerActiveDeepWork,
  resetActiveDeepWorkForTest,
  resetActiveSisterCardsForTest,
  unmarkSisterCardActive,
  unregisterActiveDeepWork,
  withDeepReadingSessionLock,
  withNonAcpLlmConcurrencyLimit,
} from '../main/runtime/deepInquiry/multiOpenConcurrency';
import {
  runDeepReadingAction,
  stopAndDrainReadingSession,
} from '../main/runtime/deepInquiry/readingEngine';
import {
  closeAllDeepInquiryStores,
  getDeepInquiryStore,
  isDeepInquiryStoreOpen,
} from '../main/runtime/deepInquiry/sqliteStore';

const tempDirs: string[] = [];
const activeCleanupTargets: Array<{ main: string; runId: string; shadow: string }> = [];

function mkTempProject(label: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), `closure-w3a-${label}-`));
  tempDirs.push(dir);
  allowWritableProjectRoot(dir);
  mkdirSync(path.join(dir, '.closure'), { recursive: true });
  writeFileSync(
    path.join(dir, 'project.yaml'),
    `meta:\n  id: proj-${label}\n  title: Test\n  version: 1\n`,
    'utf8',
  );
  return dir;
}

afterEach(async () => {
  __setNonAcpLlmConcurrencyCapForTest(undefined);
  resetActiveSisterCardsForTest();
  resetActiveDeepWorkForTest();
  closeAllDeepInquiryStores();
  for (const item of activeCleanupTargets.splice(0)) {
    try {
      await cleanupShadowBranchWorkspace({
        mainProjectPath: item.main,
        runId: item.runId,
        shadowWorkspacePath: item.shadow,
      });
    } catch {}
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    revokeWritableProjectRoot(dir);
    rmSync(dir, { recursive: true, force: true });
  }
});

function mkRunRecord(
  projectPath: string,
  runId: string,
  status: 'running' | 'interrupted',
  extra?: Record<string, unknown>,
) {
  return {
    summary: {
      runId,
      projectPath,
      slug: `20261213-${runId}`,
      mode: 'research' as const,
      title: runId,
      rootQuestion: 'Q?',
      genrePreset: 'worldbuilding-progressive' as const,
      scalePreset: 'light' as const,
      status,
      currentPhase: 'cards' as const,
      dualLoopRound: 1,
      activeSistersCount: status === 'running' ? 2 : 0,
      unreadResults: 0,
      pendingAuthorDecisionCount: 0,
      tokensSettled: 0,
      unlimitedCeiling: true,
      leaseHealth: 'healthy' as const,
      artifactDirRelPath: `research/20261213-${runId}`,
      createdAtMs: 1000,
      updatedAtMs: 1000,
      ...extra,
    },
    config: {
      depth: 1,
      sisterParallel: 1,
      materialDocIds: [],
      budget: { unlimitedCeiling: true },
      roleModels: {},
    },
  };
}

describe('Wave 3A Deep Creation True Multi-Open Backend Guardrails (B1-B9)', () => {
  it('B1: preserves full random ID entropy in artifact dir names and avoids 8-char node ID truncation', () => {
    const now = Date.UTC(2026, 11, 13, 12, 0, 0);
    const r1 = buildWorkspaceArtifactRelDir('reading', '同书共读', 'read-a1b2c3d4e5f6', now);
    const r2 = buildWorkspaceArtifactRelDir('reading', '同书共读', 'read-a1ffff999999', now);
    expect(r1.artifactDirRelPath).not.toBe(r2.artifactDirRelPath);
    expect(r1.slug).toContain('a1b2c3d4e5f6');
    expect(r2.slug).toContain('a1ffff999999');

    const i1 = buildWorkspaceArtifactRelDir('research', '主线推演', 'inq-a1b2c3d4e5f6', now);
    const i2 = buildWorkspaceArtifactRelDir('research', '主线推演', 'inq-a1ffff999999', now);
    expect(i1.artifactDirRelPath).not.toBe(i2.artifactDirRelPath);
    expect(i1.slug).toContain('a1b2c3d4e5f6');

    const dagSrc = readFileSync(
      path.resolve('main/runtime/deepInquiry/recursiveDagEngine.ts'),
      'utf8',
    );
    const graphSrc = readFileSync(
      path.resolve('main/runtime/deepInquiry/inquiryGraphV20.ts'),
      'utf8',
    );
    expect(dagSrc).not.toContain('node-root-${runId.slice(0, 8)}');
    expect(graphSrc).not.toContain('const runSlice = runId.slice(0, 8)');
  });

  it('B2: protects active DI/DR runs across project:unwatch, drains before closing project SQLite, and marks orphaned running rows interrupted', () => {
    const projDir = mkTempProject('b2');
    const store = getDeepInquiryStore(projDir);
    store.insertRun(mkRunRecord(projDir, 'inq-orphan-1', 'running'));

    expect(reconcileOrphanedRunningInquiryRuns(projDir)).toBe(1);
    expect(store.getRunSummary('inq-orphan-1')?.status).toBe('interrupted');
    expect(store.getRunSummary('inq-orphan-1')?.activeSistersCount).toBe(0);

    const projectIpcSrc = readFileSync(path.resolve('main/ipc/projectIpc.ts'), 'utf8');
    expect(projectIpcSrc).toContain('hasActiveDeepWork(watchedDir)');
    const unwatchDrainIdx = projectIpcSrc.indexOf(
      "await drainDeepInquiryForProject(projectPath, 'triggerUnwatchHostClose')",
    );
    const unwatchCloseDbIdx = projectIpcSrc.indexOf('closeProjectSqliteDatabase(projectPath)');
    expect(unwatchDrainIdx).toBeGreaterThan(-1);
    expect(unwatchCloseDbIdx).toBeGreaterThan(unwatchDrainIdx);

    const lifecycleSrc = readFileSync(path.resolve('main/ipc/projectLifecycle.ts'), 'utf8');
    const lcDrainIdx = lifecycleSrc.indexOf('stopAndDrainAllInquiryRunsForProject');
    const lcCloseDbIdx = lifecycleSrc.indexOf('closeProjectSqliteDatabase(projectPath)');
    expect(lcDrainIdx).toBeGreaterThan(-1);
    expect(lcCloseDbIdx).toBeGreaterThan(lcDrainIdx);
  });

  it('B3: rehydrates surviving shadow workspaces from SQLite after restart without wiping uncommitted shadow edits and reports slot usage', async () => {
    const projDir = mkTempProject('b3');
    const userDataDir = mkdtempSync(path.join(os.tmpdir(), 'closure-w3a-ud-'));
    tempDirs.push(userDataDir);
    const shadowDir = path.join(
      userDataDir,
      'inquiry-workspaces',
      path.basename(projDir),
      'inq-survive-1',
    );
    mkdirSync(shadowDir, { recursive: true });
    const draftFile = path.join(shadowDir, 'outline_v2.md');
    writeFileSync(draftFile, '# Uncommitted shadow edit surviving restart\n', 'utf8');
    activeCleanupTargets.push({ main: projDir, runId: 'inq-survive-1', shadow: shadowDir });

    const store = getDeepInquiryStore(projDir);
    store.insertRun(
      mkRunRecord(projDir, 'inq-survive-1', 'interrupted', {
        branchMetadata: {
          workspaceMode: 'branch_workspace',
          branchName: 'di/inq-survive-1',
          baseCommitOid: 'abc123',
          headCommitOid: 'abc123',
          shadowWorkspacePath: shadowDir,
          mergeStatus: 'active',
          commitCount: 0,
          journalOpCount: 0,
        },
      }),
    );

    const rehydrateScoped = (reg: Parameters<typeof rehydrateShadowWorkspaceRegistration>[0]) =>
      rehydrateShadowWorkspaceRegistration(reg, { userDataDir });
    expect(resolveShadowWorkspaceContext(shadowDir)).toBeNull();
    const hydratedCount = rehydrateProjectShadowWorkspacesFromStore({
      projectRoot: projDir,
      store,
      resolveEffectiveRatingTrack: () => 'all_ages',
      resolveShadowWorkspaceContext,
      rehydrateShadowWorkspaceRegistration: rehydrateScoped,
    });
    expect(hydratedCount).toBe(1);
    expect(resolveShadowWorkspaceContext(shadowDir)?.runId).toBe('inq-survive-1');

    const slots = getProjectShadowSlotUsage(projDir);
    expect(slots.activeCount).toBe(1);
    expect(slots.maxConcurrent).toBe(3);
    expect(slots.activeRunIds).toContain('inq-survive-1');

    let cleanupCalled = false;
    const resumeRes = await ensureShadowWorkspaceReadyForResume({
      projectRoot: projDir,
      runId: 'inq-survive-1',
      store,
      deps: {
        resolveEffectiveRatingTrack: () => 'all_ages',
        resolveShadowWorkspaceContext,
        rehydrateShadowWorkspaceRegistration: rehydrateScoped,
        cleanupShadowBranchWorkspace: async () => {
          cleanupCalled = true;
        },
        createShadowBranchWorkspace: async () => {
          throw new Error('should-not-recreate-surviving-shadow');
        },
      },
    });
    expect(resumeRes.ok).toBe(true);
    expect(cleanupCalled).toBe(false);
    expect(existsSync(draftFile)).toBe(true);
    expect(readFileSync(draftFile, 'utf8')).toContain('Uncommitted shadow edit surviving restart');
  });

  it('B4: serializes commitShadowTreeToProjectBranch under runWithinProjectLock', () => {
    const plumbingSrc = readFileSync(
      path.resolve('main/runtime/deepInquiry/branchGitPlumbing.ts'),
      'utf8',
    );
    const fnIdx = plumbingSrc.indexOf('export async function commitShadowTreeToProjectBranch');
    const nextFnIdx = plumbingSrc.indexOf('export async function createMainMergeCommitFromFiles');
    expect(fnIdx).toBeGreaterThan(-1);
    expect(nextFnIdx).toBeGreaterThan(fnIdx);
    const fnBody = plumbingSrc.slice(fnIdx, nextFnIdx);
    expect(fnBody).toContain('runWithinProjectLock(params.mainProjectPath');
  });

  it('B5: serializes same-session Deep Reading actions FIFO and assigns atomic monotonic ordinals in SQLite', async () => {
    const projDir = mkTempProject('b5');
    const events: string[] = [];
    await Promise.all([
      withDeepReadingSessionLock(projDir, 'read-serial-1', async () => {
        events.push('start-1');
        await new Promise((r) => setTimeout(r, 25));
        events.push('end-1');
      }),
      withDeepReadingSessionLock(projDir, 'read-serial-1', async () => {
        events.push('start-2');
        await new Promise((r) => setTimeout(r, 5));
        events.push('end-2');
      }),
    ]);
    expect(events).toEqual(['start-1', 'end-1', 'start-2', 'end-2']);

    const store = getDeepInquiryStore(projDir);
    store.insertReadingSession({
      sessionId: 'read-serial-1',
      projectPath: projDir,
      slug: '20261213-serial-1',
      title: 'Serial Reading',
      docIds: ['doc-1'],
      status: 'active',
      turnCount: 0,
      artifactDirRelPath: 'reading/20261213-serial-1',
      createdAtMs: 1000,
      updatedAtMs: 1000,
    });
    for (let i = 1; i <= 4; i++) {
      store.insertReadingTurn({
        turnId: `rturn-atomic-${i}`,
        sessionId: 'read-serial-1',
        actionKind: 'overview',
        notesMarkdown: `Turn ${i}`,
        citations: [],
        createdAtMs: 1000 + i,
      });
    }
    const turns = store.listReadingTurns('read-serial-1');
    expect(turns.map((t) => t.turnId)).toEqual([
      'rturn-atomic-1',
      'rturn-atomic-2',
      'rturn-atomic-3',
      'rturn-atomic-4',
    ]);
  });

  it('B6: tracks activeSistersCount with a per-run cardId Set so parallel sibling nodes never clobber each other', () => {
    const proj = 'C:/Projects/MultiNode';
    const runId = 'inq-b6-run';
    expect(markSisterCardActive(proj, runId, 'nodeA-card1')).toBe(1);
    expect(markSisterCardActive(proj, runId, 'nodeB-card1')).toBe(2);
    expect(markSisterCardActive(proj, runId, 'nodeB-card2')).toBe(3);
    // Node A completes while Node B still has 2 active cards -> count MUST stay 2 (never overwritten to 0!)
    expect(unmarkSisterCardActive(proj, runId, 'nodeA-card1')).toBe(2);
    expect(getActiveSisterCardCount(proj, runId)).toBe(2);
    clearActiveSisterCardsForRun(proj, runId);
    expect(getActiveSisterCardCount(proj, runId)).toBe(0);
  });

  it('B7: caps cross-run non-ACP LLM concurrency and aborts queued waiters cleanly without permit leaks', async () => {
    __setNonAcpLlmConcurrencyCapForTest(2);
    let inFlight = 0;
    let peak = 0;
    const runTask = (ms: number, signal?: AbortSignal) =>
      withNonAcpLlmConcurrencyLimit(async () => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((r) => setTimeout(r, ms));
        inFlight -= 1;
        return 'ok';
      }, signal);

    const abortCtrl = new AbortController();
    const p1 = runTask(40);
    const p2 = runTask(40);
    const p3QueuedAborted = runTask(10, abortCtrl.signal);
    const p4 = runTask(15);
    abortCtrl.abort();

    await expect(p3QueuedAborted).rejects.toThrow(/aborted/i);
    expect(await Promise.all([p1, p2, p4])).toEqual(['ok', 'ok', 'ok']);
    expect(peak).toBe(2);
    expect(getNonAcpLlmConcurrencyStats().inFlight).toBe(0);
    expect(getNonAcpLlmConcurrencyStats().queued).toBe(0);
  });

  it.skipIf(process.platform !== 'win32')(
    'B8: normalizes Windows path keys case-insensitively across run lease & active registries',
    () => {
      const upper = 'C:\\ClosureTest\\MyBook';
      const lower = 'c:/closuretest/mybook';
      expect(canonicalInquiryProjectKey(upper)).toBe(canonicalInquiryProjectKey(lower));
      expect(canonicalInquiryRunKey(upper, 'inq-1')).toBe(canonicalInquiryRunKey(lower, 'inq-1'));

      const tracker = new DynamicRequestLeaseTracker({ unlimitedCeiling: true });
      registerActiveRunLeaseTracker(upper, 'inq-win-case', tracker);
      try {
        expect(settleOutOfBandTokensOnActiveRun(lower, 'inq-win-case', 250)?.settledTokens).toBe(
          250,
        );
        expect(tracker.snapshot().settledTokens).toBe(250);
      } finally {
        unregisterActiveRunLeaseTracker(lower, 'inq-win-case', tracker);
      }
    },
  );

  it('B9: main-process tray close-guard detects active Deep Reading and background-project Deep Creation runs', () => {
    expect(hasActiveDeepWork()).toBe(false);
    registerActiveDeepWork('reading', 'C:/Books/ActiveBook', 'read-1');
    expect(hasActiveDeepWork()).toBe(true);
    expect(hasActiveDeepWork('C:/Books/ActiveBook')).toBe(true);
    expect(hasActiveDeepWork('C:/Books/OtherBook')).toBe(false);

    registerActiveDeepWork('inquiry', 'C:/Books/BackgroundBook', 'inq-bg-1');
    expect(getActiveDeepWorkCounts()).toEqual({ inquiry: 1, reading: 1, total: 2 });

    unregisterActiveDeepWork('reading', 'C:/Books/ActiveBook', 'read-1');
    expect(hasActiveDeepWork()).toBe(true);
    expect(hasActiveDeepWork('C:/Books/BackgroundBook')).toBe(true);

    unregisterActiveDeepWork('inquiry', 'C:/Books/BackgroundBook', 'inq-bg-1');
    expect(hasActiveDeepWork()).toBe(false);

    const indexSrc = readFileSync(path.resolve('main/index.ts'), 'utf8');
    expect(indexSrc).toContain(
      'hasMainProcessActiveWork: () => hasActiveDeepWork() || hasAnyInflightDeconPipeline()',
    );

    expect(hasAnyInflightDeconPipeline()).toBe(false);
    expect(listInflightDeconJobIds()).toEqual([]);
    const cancelled: string[] = [];
    const release = registerInflightDeconPipeline('decon-guard-1', {
      cancel: () => {
        cancelled.push('decon-guard-1');
      },
    });
    expect(release).not.toBeNull();
    expect(hasAnyInflightDeconPipeline()).toBe(true);
    expect(listInflightDeconJobIds()).toEqual(['decon-guard-1']);
    expect(cancelInflightDeconPipeline('decon-guard-1')).toBe(true);
    expect(cancelled).toEqual(['decon-guard-1']);
    release!();
    expect(hasAnyInflightDeconPipeline()).toBe(false);
    expect(listInflightDeconJobIds()).toEqual([]);
  });

  it('3A-1: notifies deferred unwatch cleanup when last deep work drains and defers in cancelled>0 branch', () => {
    const drained: string[] = [];
    const off = onProjectDeepWorkDrained((p) => drained.push(p));
    try {
      registerActiveDeepWork('inquiry', 'C:/Books/Deferred', 'inq-1');
      registerActiveDeepWork('reading', 'C:/Books/Deferred', 'read-1');
      unregisterActiveDeepWork('inquiry', 'C:/Books/Deferred', 'inq-1');
      expect(drained).toEqual([]);
      unregisterActiveDeepWork('reading', 'C:/Books/Deferred', 'read-1');
      expect(drained).toEqual(['C:/Books/Deferred']);
    } finally {
      off();
    }
    const projectIpcSrc = readFileSync(path.resolve('main/ipc/projectIpc.ts'), 'utf8');
    expect(projectIpcSrc).toContain(
      'onProjectDeepWorkDrained((projectPath) => consumeDeferredUnwatchHostClose(projectPath))',
    );
    expect(
      (projectIpcSrc.match(/deferredUnwatchHostCloses\.add\(key\)/g) ?? []).length,
    ).toBeGreaterThanOrEqual(2);
  });

  it('3A-2: Fail-Closed rejects evil, symlink, and 00000 shadow paths on rehydration with zero writable grant', () => {
    const projDir = mkTempProject('3a2');
    const userDataDir = mkdtempSync(path.join(os.tmpdir(), 'closure-w3a-ud2-'));
    const evilOutside = mkdtempSync(path.join(os.tmpdir(), 'closure-w3a-evil-'));
    tempDirs.push(userDataDir, evilOutside);

    const projectWsDir = path.join(userDataDir, 'inquiry-workspaces', 'proj-3a2');
    mkdirSync(projectWsDir, { recursive: true });
    const symlinkShadow = path.join(projectWsDir, 'inq-link');
    symlinkSync(evilOutside, symlinkShadow, process.platform === 'win32' ? 'junction' : 'dir');

    const baseReg = {
      mainProjectPath: projDir,
      parentProjectId: 'proj-3a2',
      runId: 'inq-evil',
      branchName: 'di/inq-evil',
      effectiveRatingTrack: 'all_ages' as const,
      baseCommitOid: 'abc',
      headCommitOid: 'abc',
      materialsSourcePath: null,
      createdAt: new Date().toISOString(),
    };
    expect(
      rehydrateShadowWorkspaceRegistration(
        { ...baseReg, shadowWorkspacePath: evilOutside },
        { userDataDir },
      ),
    ).toBeNull();
    expect(
      rehydrateShadowWorkspaceRegistration(
        { ...baseReg, shadowWorkspacePath: symlinkShadow },
        { userDataDir },
      ),
    ).toBeNull();
    expect(() => assertWritableSafePath(evilOutside)).toThrow();
    expect(() => assertWritableSafePath(symlinkShadow)).toThrow();

    const showcaseDir = mkdtempSync(path.join(os.tmpdir(), 'closure-w3a-00000-'));
    tempDirs.push(showcaseDir);
    mkdirSync(path.join(showcaseDir, '.closure'), { recursive: true });
    writeFileSync(
      path.join(showcaseDir, 'project.yaml'),
      'meta:\n  id: "00000"\n  title: Showcase\n  version: 1\n',
      'utf8',
    );
    const showcaseShadow = path.join(userDataDir, 'inquiry-workspaces', '00000', 'inq-sc');
    mkdirSync(showcaseShadow, { recursive: true });
    expect(
      rehydrateShadowWorkspaceRegistration(
        {
          ...baseReg,
          mainProjectPath: showcaseDir,
          parentProjectId: '00000',
          shadowWorkspacePath: showcaseShadow,
        },
        { userDataDir },
      ),
    ).toBeNull();
    expect(() => assertWritableSafePath(showcaseShadow)).toThrow();
    const recSrc = readFileSync(
      path.resolve('main/runtime/deepInquiry/inquiryRecoveryHelpers.ts'),
      'utf8',
    );
    expect(recSrc).not.toContain('`deep-inquiry/${');
  });

  it('3A-3: aborts queued runDeepReadingAction during teardown before it can re-open inquiry.sqlite', async () => {
    const projDir = mkTempProject('3a3');
    let releaseLock!: () => void;
    const lockHeld = withDeepReadingSessionLock(
      projDir,
      'read-q1',
      () =>
        new Promise<void>((r) => {
          releaseLock = r;
        }),
    );
    await new Promise((r) => setTimeout(r, 10));
    expect(isDeepInquiryStoreOpen(projDir)).toBe(false);

    const queuedAction = runDeepReadingAction({
      projectPath: projDir,
      sessionId: 'read-q1',
      actionKind: 'overview',
    });
    expect(hasActiveDeepWork(projDir)).toBe(true);
    const drainPromise = stopAndDrainReadingSession(projDir, 'read-q1', 2000);
    releaseLock();
    await lockHeld;
    const res = await queuedAction;
    await drainPromise;

    expect(res.ok).toBe(false);
    expect(res.error).toBe('reading-session-stopped');
    expect(isDeepInquiryStoreOpen(projDir)).toBe(false);
    expect(hasActiveDeepWork(projDir)).toBe(false);
  });

  it('3A-4: preserves active work token across drain and prevents superseded handle cleanup from wiping relaunched runs', () => {
    registerActiveDeepWork('inquiry', 'C:/Books/Relaunch', 'inq-1#1');
    registerActiveDeepWork('inquiry', 'C:/Books/Relaunch', 'inq-1#2');
    unregisterActiveDeepWork('inquiry', 'C:/Books/Relaunch', 'inq-1#1');
    expect(hasActiveDeepWork('C:/Books/Relaunch')).toBe(true);
    unregisterActiveDeepWork('inquiry', 'C:/Books/Relaunch', 'inq-1#2');
    expect(hasActiveDeepWork('C:/Books/Relaunch')).toBe(false);

    const graphSrc = readFileSync(
      path.resolve('main/runtime/deepInquiry/inquiryGraphV20.ts'),
      'utf8',
    );
    const detachStart = graphSrc.indexOf('function detachAndTrackDraining(');
    const detachEnd = graphSrc.indexOf('async function raceWithTimeout(');
    expect(graphSrc.slice(detachStart, detachEnd)).not.toContain('unregisterActiveDeepWork');
    expect(graphSrc).toContain(
      "unregisterActiveDeepWork('inquiry', projectRoot, handle.workToken)",
    );
  });
});
