import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import {
  deepInquiryControlInputSchema,
  type DeepInquiryStreamEvent,
  type RuntimeIncidentInput,
} from '@closure/shared-contracts';

const mockUserDataDir = mkdtempSync(path.join(tmpdir(), 'closure-di-err-resume-ud-'));

vi.mock('electron', () => ({
  app: {
    getPath: (name: string) => (name === 'userData' ? mockUserDataDir : tmpdir()),
    isPackaged: false,
  },
}));

vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => ({ keys: [], defaultModel: undefined }),
}));

vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveModel: vi.fn(),
  handleGenerateText: vi.fn(),
  handleGenerateTextStream: vi.fn(),
}));

vi.mock('@closure/storage-engine/db/projectRepository', () => ({
  SHOWCASE_SANDBOX_PROJECT_ID: '00000',
  getProject: () => null,
  listProjects: () => [],
}));

import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import {
  clearRuntimeIncidentListenersForTests,
  registerRuntimeIncidentListener,
} from '@closure/shell-core/observability/incidentSink';
import { getSharedRuntimeIncidentCoordinator } from '../main/observability/runtimeIncidentCoordinator';
import { getRuntimeIncidentInbox } from '../main/observability/runtimeIncidentInbox';
import {
  cleanupShadowBranchWorkspace,
  resolveShadowWorkspaceContext,
} from '@closure/creative-domains/runtime/deepInquiry/branchShadowWorkspace';
import { isCardRetryActive } from '../main/runtime/deepInquiry/cardRetryManager';
import { resolveInquiryRunTrackExecutionContext } from '@closure/creative-domains/runtime/deepInquiry/deepInquiryDualTrackGuard';
import { subscribeDeepInquiryEvents } from '@closure/creative-domains/runtime/deepInquiry/eventBus';
import {
  controlInquiryRun,
  createInquiryRun,
  getInquiryRunDetail,
  hasActiveInquiryRuns,
  stopAndDrainAllInquiryRunsForProject,
  submitInquiryAuthorDecision,
  waitForInquiryRunIdle,
} from '../main/runtime/deepInquiry/inquiryGraphV20';
import {
  classifyDeepInquiryErrorCategory,
  isCardRecoverableOnResume,
  isRecoverableDeepInquiryError,
  reportDeepInquiryBranchWriterFailure,
  reportDeepInquiryFailureIncident,
  reportDeepInquiryPartialRunFailure,
  reportDeepReadingModelFailureIfHard,
  shouldPreserveShadowWorkspaceOnError,
} from '@closure/creative-domains/runtime/deepInquiry/inquiryRecoveryHelpers';
import {
  buildWorkspaceArtifactRelDir,
  sealCardDeliveryOnDisk,
  verifySealedCardOnDisk,
} from '@closure/creative-domains/runtime/deepInquiry/markdownProjector';
import {
  setDeepInquiryModelDriverForTests,
  type InquiryModelCallInput,
  type InquiryModelCallResult,
} from '@closure/creative-domains/runtime/deepInquiry/modelDriver';
import { listInterruptedDeepWorkForProject } from '../main/runtime/deepInquiry/resumabilityBridge';
import {
  closeAllDeepInquiryStores,
  closeDeepInquiryStore,
  getDeepInquiryStore,
  hasInquiryDbOnDisk,
} from '@closure/creative-domains/runtime/deepInquiry/sqliteStore';

const tempDirs: string[] = [];

function makeTempProject(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'closure-di-err-resume-'));
  writeFileSync(path.join(dir, 'project.yaml'), 'title: 测试作品\n', 'utf8');
  mkdirSync(path.join(dir, 'materials'), { recursive: true });
  allowPath(dir);
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  getSharedRuntimeIncidentCoordinator().stop();
  getRuntimeIncidentInbox().resetForTests();
  clearRuntimeIncidentListenersForTests();
  setDeepInquiryModelDriverForTests(null);
  closeAllDeepInquiryStores();
});

afterAll(() => {
  closeAllDeepInquiryStores();
  for (const dir of tempDirs) {
    revokePath(dir);
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore Windows temp file lock race.
    }
  }
  try {
    rmSync(mockUserDataDir, { recursive: true, force: true });
  } catch {
    // Ignore temp dir lock.
  }
});

describe('Deep Inquiry error -> resume 5-gap fixes', () => {
  it('Gap 1 & Gap 2 (preserve): emits RuntimeIncident on graph loop failure and preserves empty shadow branch while autoResumeCount < 1', async () => {
    const projectRoot = makeTempProject();
    const incidents: RuntimeIncidentInput[] = [];
    const off = registerRuntimeIncidentListener((inc) => incidents.push(inc));

    setDeepInquiryModelDriverForTests({
      supportsVisionForRole: () => false,
      complete: vi.fn().mockRejectedValue(new Error('transient upstream gateway hiccup')),
    });

    try {
      const created = await createInquiryRun({
        projectPath: projectRoot,
        rootQuestion: '梳理卷一反派动机与暗线伏笔',
        workspaceMode: 'branch_workspace',
        sourceSessionId: 'sess-di-gap1',
        depth: 1,
        sisterParallel: 1,
      });
      expect(created.ok).toBe(true);
      const runId = created.run!.runId;
      const initialShadowPath = created.run!.branchMetadata?.shadowWorkspacePath;
      expect(initialShadowPath).toBeTruthy();
      expect(existsSync(initialShadowPath!)).toBe(true);

      await waitForInquiryRunIdle(projectRoot, runId);

      const store = getDeepInquiryStore(projectRoot);
      const failedSummary = store.getRunSummary(runId);
      expect(failedSummary?.status).toBe('error');

      // Gap 1: RuntimeIncident emitted with deep-inquiry metadata
      const diIncident = incidents.find((i) => i.subsystem === 'deep-inquiry' && i.runId === runId);
      expect(diIncident).toBeDefined();
      expect(diIncident?.recoverable).toBe(true);
      expect(diIncident?.sessionId).toBe('sess-di-gap1');
      expect(diIncident?.autoResumeCount).toBe(0);

      // Gap 2a: empty shadow branch preserved while autoResumeCount < 1
      const branchMeta = store.getRunBranchMetadata(runId);
      expect(branchMeta?.workspaceMode).toBe('branch_workspace');
      expect(branchMeta?.mergeStatus).toBe('active');
      expect(branchMeta?.shadowWorkspacePath).toBe(initialShadowPath);
      expect(existsSync(initialShadowPath!)).toBe(true);

      // Verify immediate autoResume from incident listener never collides with 'run-currently-active'
      let autoResumeFromListenerResult: { ok: boolean; error?: string } | undefined;
      const offListener2 = registerRuntimeIncidentListener((inc) => {
        if (
          inc.subsystem === 'deep-inquiry' &&
          inc.runId === runId &&
          !autoResumeFromListenerResult
        ) {
          void controlInquiryRun({
            projectPath: projectRoot,
            runId,
            action: 'resume',
            autoResume: true,
          }).then((res) => {
            autoResumeFromListenerResult = res;
          });
        }
      });
      try {
        const resumed = await controlInquiryRun({
          projectPath: projectRoot,
          runId,
          action: 'resume',
        });
        expect(resumed.ok).toBe(true);
        await waitForInquiryRunIdle(projectRoot, runId);
        // Wait one tick for async listener resume promise & subsequent idle
        await new Promise((r) => setTimeout(r, 30));
        await waitForInquiryRunIdle(projectRoot, runId);
        expect(autoResumeFromListenerResult?.ok).toBe(true);
      } finally {
        offListener2();
      }

      await cleanupShadowBranchWorkspace({
        mainProjectPath: projectRoot,
        runId,
        shadowWorkspacePath: initialShadowPath!,
      });
    } finally {
      off();
    }
  });

  it('Gap 2 (recreate) & Gap 3 (persisted autoResumeCount <= 1 + manual reset) & Gap 4 (interrupted cards reset)', async () => {
    const projectRoot = makeTempProject();

    setDeepInquiryModelDriverForTests({
      supportsVisionForRole: () => false,
      complete: vi.fn().mockRejectedValue(new Error('transient upstream error')),
    });

    const created = await createInquiryRun({
      projectPath: projectRoot,
      rootQuestion: '验证分支重建、持久化自动续跑上限与卡片重置',
      workspaceMode: 'branch_workspace',
      sourceSessionId: 'sess-di-gap234',
      depth: 1,
      sisterParallel: 1,
    });
    expect(created.ok).toBe(true);
    const runId = created.run!.runId;
    const origShadowPath = created.run!.branchMetadata!.shadowWorkspacePath!;
    await waitForInquiryRunIdle(projectRoot, runId);

    const store = getDeepInquiryStore(projectRoot);

    // Simulate shadow workspace deleted & mergeStatus === 'failed'
    await cleanupShadowBranchWorkspace({
      mainProjectPath: projectRoot,
      runId,
      shadowWorkspacePath: origShadowPath,
    });
    store.updateRunBranchMetadata(runId, { mergeStatus: 'failed', shadowWorkspacePath: null });
    expect(existsSync(origShadowPath)).toBe(false);

    // Seed Gap 4 test cards:
    // - interrupted with errorReason (MUST reset to pending)
    // - interrupted with author-cancelled (MUST NOT reset)
    // - interrupted under a cancelled node (MUST NOT reset)
    const now = Date.now();
    store.upsertNode({
      nodeId: 'n-active',
      runId,
      kind: 'card_pack',
      depth: 0,
      status: 'error',
      lifecycleState: 'failed',
      title: '主节点',
      question: '主问题',
      coveredByCardIds: [],
      errorReason: 'socket hang up',
      updatedAtMs: now,
    });
    store.upsertNode({
      nodeId: 'n-cancelled',
      runId,
      kind: 'fork_branch',
      depth: 1,
      status: 'completed',
      lifecycleState: 'cancelled',
      title: '已取消分支',
      question: '忽略',
      coveredByCardIds: [],
      updatedAtMs: now,
    });
    store.upsertCard({
      cardId: 'c-interrupted-err',
      runId,
      nodeId: 'n-active',
      sisterId: 's1',
      sisterPersona: '结构师',
      question: '检查冲突',
      status: 'interrupted',
      errorReason: 'provider-timeout',
      updatedAtMs: now,
    });
    store.upsertCard({
      cardId: 'c-author-cancelled',
      runId,
      nodeId: 'n-active',
      sisterId: 's2',
      sisterPersona: '逻辑官',
      question: '检查线索',
      status: 'interrupted',
      errorReason: 'author-cancelled',
      updatedAtMs: now,
    });
    store.upsertCard({
      cardId: 'c-under-cancelled-node',
      runId,
      nodeId: 'n-cancelled',
      sisterId: 's3',
      sisterPersona: '设定官',
      question: '已取消节点卡',
      status: 'interrupted',
      errorReason: 'provider-timeout',
      updatedAtMs: now,
    });

    // 1st autoResume succeeds, recreates shadow workspace (Gap 2b), increments persisted autoResumeCount -> 1 (Gap 3),
    // and resets c-interrupted-err while preserving c-author-cancelled & c-under-cancelled-node (Gap 4).
    let capturedCardStatusesAtResume: Record<string, string> = {};
    setDeepInquiryModelDriverForTests({
      supportsVisionForRole: () => false,
      complete: vi.fn().mockImplementation(async () => {
        const s = getDeepInquiryStore(projectRoot);
        capturedCardStatusesAtResume = Object.fromEntries(
          s.listCards(runId).map((c) => [c.cardId, c.status]),
        );
        throw new Error('second transient failure');
      }),
    });

    const firstAuto = await controlInquiryRun({
      projectPath: projectRoot,
      runId,
      action: 'resume',
      autoResume: true,
    });
    expect(firstAuto.ok).toBe(true);
    await waitForInquiryRunIdle(projectRoot, runId);

    // Gap 4 assertions: c-interrupted-err was reset from 'interrupted' -> 'pending' and picked up ('running'),
    // while c-author-cancelled and c-under-cancelled-node stayed untouched ('interrupted').
    expect(['pending', 'running']).toContain(capturedCardStatusesAtResume['c-interrupted-err']);
    expect(capturedCardStatusesAtResume['c-author-cancelled']).toBe('interrupted');
    expect(capturedCardStatusesAtResume['c-under-cancelled-node']).toBe('interrupted');

    // Close and reopen inquiry.sqlite to prove autoResumeCount persisted on disk (zero schema migration!)
    closeDeepInquiryStore(projectRoot);
    const reopenedStore = getDeepInquiryStore(projectRoot);
    expect(reopenedStore.getRunConfig(runId)?.autoResumeCount).toBe(1);
    expect(reopenedStore.getRunConfig(runId)?.lastAutoResumeAtMs).toBeGreaterThan(0);

    // 2nd autoResume MUST be rejected (hard fuse <= 1)
    const secondAuto = await controlInquiryRun({
      projectPath: projectRoot,
      runId,
      action: 'resume',
      autoResume: true,
    });
    expect(secondAuto.ok).toBe(false);
    expect(secondAuto.error).toBe('auto-resume-limit-reached');

    // Manual resume (autoResume omitted) MUST succeed, reset autoResumeCount -> 0, and recreate shadow workspace
    const manualResume = await controlInquiryRun({
      projectPath: projectRoot,
      runId,
      action: 'resume',
    });
    expect(manualResume.ok).toBe(true);
    const recreatedMeta = reopenedStore.getRunBranchMetadata(runId);
    expect(recreatedMeta?.mergeStatus).toBe('active');
    expect(recreatedMeta?.shadowWorkspacePath).toBeTruthy();
    expect(existsSync(recreatedMeta!.shadowWorkspacePath!)).toBe(true);
    expect(resolveShadowWorkspaceContext(recreatedMeta!.shadowWorkspacePath!)).not.toBeNull();
    expect(reopenedStore.getRunConfig(runId)?.autoResumeCount).toBe(0);

    await waitForInquiryRunIdle(projectRoot, runId);
    const latestMeta = reopenedStore.getRunBranchMetadata(runId);
    if (latestMeta?.shadowWorkspacePath) {
      await cleanupShadowBranchWorkspace({
        mainProjectPath: projectRoot,
        runId,
        shadowWorkspacePath: latestMeta.shadowWorkspacePath,
      });
    }
  });

  it('Gap 5: resumabilityBridge lists persisted error runs (excluding archived or zero-artifact runs)', async () => {
    const projectRoot = makeTempProject();
    const store = getDeepInquiryStore(projectRoot);
    const now = Date.now();
    const baseConfig = {
      depth: 2,
      sisterParallel: 1,
      materialDocIds: [],
      budget: { unlimitedCeiling: true },
      roleModels: {},
      autoResumeCount: 1,
    };

    // 1) Error run with persisted node + 1 completed card -> MUST be listed
    store.insertRun({
      summary: {
        runId: 'inq-err-with-cards',
        projectPath: projectRoot,
        slug: 'err-with-cards',
        mode: 'research',
        title: '有落盘卡片的失败推演',
        rootQuestion: '问题 A',
        genrePreset: 'auto',
        scalePreset: 'standard',
        status: 'error',
        currentPhase: 'cards',
        dualLoopRound: 1,
        activeSistersCount: 0,
        unreadResults: 0,
        pendingAuthorDecisionCount: 0,
        tokensSettled: 1200,
        unlimitedCeiling: true,
        leaseHealth: 'healthy',
        artifactDirRelPath: '.closure/inquiry/err-with-cards',
        createdAtMs: now - 10_000,
        updatedAtMs: now - 1_000,
      },
      config: baseConfig,
    });
    store.upsertNode({
      nodeId: 'node-failed-1',
      runId: 'inq-err-with-cards',
      kind: 'card_pack',
      depth: 0,
      status: 'error',
      lifecycleState: 'failed',
      title: '核心推演',
      question: '问题 A',
      coveredByCardIds: ['card-ok-1'],
      errorReason: '上游网关 502 错误',
      updatedAtMs: now - 1_000,
    });
    store.upsertCard({
      cardId: 'card-ok-1',
      runId: 'inq-err-with-cards',
      nodeId: 'node-failed-1',
      sisterId: 's1',
      sisterPersona: '结构师',
      question: '子问题',
      status: 'completed',
      updatedAtMs: now - 2_000,
    });

    // 2) Error run with ONLY 01-plan.md on disk -> MUST be listed
    const planDir = path.join(projectRoot, '.closure', 'inquiry', 'err-with-plan');
    mkdirSync(planDir, { recursive: true });
    writeFileSync(path.join(planDir, '01-plan.md'), '# Plan\n', 'utf8');
    store.insertRun({
      summary: {
        runId: 'inq-err-with-plan',
        projectPath: projectRoot,
        slug: 'err-with-plan',
        mode: 'research',
        title: '仅有计划文件的失败推演',
        rootQuestion: '问题 B',
        genrePreset: 'auto',
        scalePreset: 'standard',
        status: 'error',
        currentPhase: 'plan',
        dualLoopRound: 0,
        activeSistersCount: 0,
        unreadResults: 0,
        pendingAuthorDecisionCount: 0,
        tokensSettled: 200,
        unlimitedCeiling: true,
        leaseHealth: 'healthy',
        artifactDirRelPath: '.closure/inquiry/err-with-plan',
        createdAtMs: now - 9_000,
        updatedAtMs: now - 2_000,
      },
      config: baseConfig,
    });

    // 3) Empty error run (no nodes, no cards, no plan) -> MUST be skipped
    store.insertRun({
      summary: {
        runId: 'inq-err-empty',
        projectPath: projectRoot,
        slug: 'err-empty',
        mode: 'research',
        title: '未落盘的空失败推演',
        rootQuestion: '问题 C',
        genrePreset: 'auto',
        scalePreset: 'standard',
        status: 'error',
        currentPhase: 'plan',
        dualLoopRound: 0,
        activeSistersCount: 0,
        unreadResults: 0,
        pendingAuthorDecisionCount: 0,
        tokensSettled: 0,
        unlimitedCeiling: true,
        leaseHealth: 'healthy',
        artifactDirRelPath: '.closure/inquiry/err-empty',
        createdAtMs: now - 8_000,
        updatedAtMs: now - 3_000,
      },
      config: baseConfig,
    });

    // 4) Archived error run -> MUST be skipped
    store.insertRun({
      summary: {
        runId: 'inq-err-archived',
        projectPath: projectRoot,
        slug: 'err-archived',
        mode: 'research',
        title: '已归档失败推演',
        rootQuestion: '问题 D',
        genrePreset: 'auto',
        scalePreset: 'standard',
        status: 'error',
        currentPhase: 'cards',
        dualLoopRound: 1,
        activeSistersCount: 0,
        unreadResults: 0,
        pendingAuthorDecisionCount: 0,
        tokensSettled: 500,
        unlimitedCeiling: true,
        leaseHealth: 'healthy',
        artifactDirRelPath: '.closure/inquiry/err-archived',
        archivedAtMs: now - 500,
        createdAtMs: now - 7_000,
        updatedAtMs: now - 500,
      },
      config: baseConfig,
    });
    store.upsertNode({
      nodeId: 'node-arch',
      runId: 'inq-err-archived',
      kind: 'card_pack',
      depth: 0,
      status: 'error',
      lifecycleState: 'failed',
      title: '归档节点',
      question: '问题 D',
      coveredByCardIds: [],
      updatedAtMs: now - 500,
    });

    const listed = listInterruptedDeepWorkForProject(projectRoot);
    const ids = listed.map((i) => i.id);
    expect(ids).toEqual(['inq-err-with-cards', 'inq-err-with-plan']);

    const withCards = listed[0]!;
    expect(withCards.status).toBe('error');
    expect(withCards.resumable).toBe(true);
    expect(withCards.autoResumeCount).toBe(1);
    expect(withCards.failedNodeId).toBe('node-failed-1');
    expect(withCards.completedNodeCount).toBe(1);
    expect(withCards.detail).toContain('上游网关 502 错误');
    expect(withCards.detail).toContain('1/1');
  });

  it('Major #2 end-to-end: manual controlInquiryRun(resume) resets Coordinator + Inbox counts so subsequent failure auto-resumes once again', async () => {
    const projectRoot = makeTempProject();
    const coordinator = getSharedRuntimeIncidentCoordinator();
    const inbox = getRuntimeIncidentInbox();
    inbox.resetForTests();

    const autoResumeCalls: string[] = [];
    const wakeLeader = vi.fn().mockResolvedValue({ delivered: true });
    coordinator.setHooks({
      isShowcaseSandbox: () => false,
      resolveAllowAdult: () => false,
      resolveSessionPermissionMode: () => 'execution',
      wakeLeader,
      autoResumeHandlers: {
        'deep-inquiry': async (rec) => {
          if (!rec.runId) return { ok: false, error: 'missing-run-id' };
          autoResumeCalls.push(rec.runId);
          const res = await controlInquiryRun({
            projectPath: projectRoot,
            runId: rec.runId,
            action: 'resume',
            autoResume: true,
          });
          return res.ok ? { ok: true, stillRunning: true } : { ok: false, error: res.error };
        },
      },
    });

    const stopCoord = coordinator.start();
    try {
      setDeepInquiryModelDriverForTests({
        supportsVisionForRole: () => false,
        complete: vi.fn().mockRejectedValue(new Error('transient upstream failure')),
      });

      const created = await createInquiryRun({
        projectPath: projectRoot,
        rootQuestion: '验证人工恢复后重新获得 1 次自动续跑额度',
        workspaceMode: 'readonly_research',
        sourceSessionId: 'sess-e2e-reset',
        depth: 1,
        sisterParallel: 1,
      });
      expect(created.ok).toBe(true);
      const runId = created.run!.runId;

      // Initial failure triggers auto-resume #1, which also fails -> hard fuse at 1
      for (let i = 0; i < 4; i += 1) {
        await waitForInquiryRunIdle(projectRoot, runId);
        await new Promise((r) => setTimeout(r, 30));
      }
      await waitForInquiryRunIdle(projectRoot, runId);

      const store = getDeepInquiryStore(projectRoot);
      expect(autoResumeCalls).toEqual([runId]);
      expect(store.getRunConfig(runId)?.autoResumeCount).toBe(1);

      // Author triggers manual resume -> resets SQLite + Coordinator + Inbox counts
      const manual = await controlInquiryRun({
        projectPath: projectRoot,
        runId,
        action: 'resume',
      });
      expect(manual.ok).toBe(true);

      // Manual run fails -> Coordinator grants 1 fresh auto-resume (#2), which fails and stops
      for (let i = 0; i < 4; i += 1) {
        await waitForInquiryRunIdle(projectRoot, runId);
        await new Promise((r) => setTimeout(r, 30));
      }
      await waitForInquiryRunIdle(projectRoot, runId);

      expect(autoResumeCalls).toEqual([runId, runId]);
      expect(store.getRunConfig(runId)?.autoResumeCount).toBe(1);
    } finally {
      stopCoord();
    }
  });

  it('Location/proxy errors preserve shadow branch, keep resume_deep_inquiry + open_network_settings, report partial & reading failures, and surface partial failed runs in resumabilityBridge', () => {
    const projectRoot = makeTempProject();
    const store = getDeepInquiryStore(projectRoot);
    const now = Date.now();
    const locationErr =
      'cli-acp-location-unsupported: FAILED_PRECONDITION (code 400): User location is not supported for the API use.';

    expect(classifyDeepInquiryErrorCategory(locationErr)).toBe('network');
    expect(isRecoverableDeepInquiryError(locationErr)).toBe(true);

    const runId = 'inq-proxy-branch';
    store.insertRun({
      summary: {
        runId,
        projectPath: projectRoot,
        slug: 'proxy-branch',
        mode: 'research',
        title: '代理中断影子分支测试',
        rootQuestion: '梳理主线伏笔',
        genrePreset: 'auto',
        scalePreset: 'standard',
        status: 'partial',
        currentPhase: 'cards',
        dualLoopRound: 1,
        activeSistersCount: 0,
        unreadResults: 0,
        pendingAuthorDecisionCount: 0,
        tokensSettled: 800,
        unlimitedCeiling: true,
        leaseHealth: 'healthy',
        artifactDirRelPath: '.closure/inquiry/proxy-branch',
        createdAtMs: now - 5_000,
        updatedAtMs: now - 1_000,
      },
      config: {
        depth: 2,
        sisterParallel: 2,
        materialDocIds: [],
        budget: { unlimitedCeiling: true },
        roleModels: {},
        autoResumeCount: 1,
        sourceSessionId: 'sess-proxy-di',
      },
    });
    store.updateRunBranchMetadata(runId, {
      workspaceMode: 'branch_workspace',
      branchName: 'di/proxy-branch',
      baseCommitOid: 'abc123',
      headCommitOid: 'abc123',
      shadowWorkspacePath: path.join(projectRoot, '.shadow'),
      commitCount: 0,
      journalOpCount: 0,
      mergeStatus: 'active',
    });
    store.upsertNode({
      nodeId: 'n-ok',
      runId,
      kind: 'card_pack',
      depth: 0,
      status: 'completed',
      lifecycleState: 'completed',
      title: '完成节点',
      question: '子问题 1',
      coveredByCardIds: ['c-ok'],
      updatedAtMs: now - 2_000,
    });
    store.upsertNode({
      nodeId: 'n-fail-proxy',
      runId,
      kind: 'card_pack',
      depth: 1,
      status: 'error',
      lifecycleState: 'failed',
      title: '地区受限节点',
      question: '子问题 2',
      coveredByCardIds: [],
      errorReason: locationErr,
      updatedAtMs: now - 1_000,
    });
    store.upsertCard({
      cardId: 'c-ok',
      runId,
      nodeId: 'n-ok',
      sisterId: 's1',
      sisterPersona: '结构师',
      question: '子问题 1',
      status: 'completed',
      updatedAtMs: now - 2_000,
    });

    // Budget-only partial run (zero failed nodes/cards) MUST NOT pollute resumabilityBridge
    store.insertRun({
      summary: {
        runId: 'inq-partial-budget-only',
        projectPath: projectRoot,
        slug: 'partial-budget-only',
        mode: 'research',
        title: '仅软预算上限收束',
        rootQuestion: '问题预算',
        genrePreset: 'auto',
        scalePreset: 'standard',
        status: 'partial',
        currentPhase: 'report',
        dualLoopRound: 1,
        activeSistersCount: 0,
        unreadResults: 0,
        pendingAuthorDecisionCount: 0,
        tokensSettled: 2000,
        unlimitedCeiling: false,
        leaseHealth: 'healthy',
        artifactDirRelPath: '.closure/inquiry/partial-budget-only',
        createdAtMs: now - 4_000,
        updatedAtMs: now - 500,
      },
      config: {
        depth: 1,
        sisterParallel: 1,
        materialDocIds: [],
        budget: { unlimitedCeiling: false },
        roleModels: {},
      },
    });

    // Shadow workspace preserved on network/location error even when autoResumeCount === 1
    expect(shouldPreserveShadowWorkspaceOnError({ store, runId, errMessage: locationErr })).toBe(
      true,
    );

    const incidents: RuntimeIncidentInput[] = [];
    const off = registerRuntimeIncidentListener((inc) => incidents.push(inc));
    try {
      // 1) Full failure incident keeps resume_deep_inquiry + open_network_settings + Tier-D
      reportDeepInquiryFailureIncident({ projectRoot, runId, store, errMessage: locationErr });
      expect(incidents.at(-1)).toMatchObject({
        subsystem: 'deep-inquiry',
        category: 'network',
        tier: 'D',
        recoverable: true,
        actions: ['resume_deep_inquiry', 'open_network_settings', 'dismiss'],
      });

      // 2) Branch writer failure on location error preserves branch & surfaces resume_deep_inquiry + open_network_settings
      const kept = reportDeepInquiryBranchWriterFailure({
        projectRoot,
        runId,
        store,
        config: store.getRunConfig(runId)!,
        error: locationErr,
      });
      expect(kept).toBe(true);
      expect(incidents.at(-1)).toMatchObject({
        subsystem: 'deep-inquiry-branch',
        category: 'network',
        tier: 'D',
        recoverable: true,
        actions: ['resume_deep_inquiry', 'open_network_settings', 'dismiss'],
      });
      const genericKept = reportDeepInquiryBranchWriterFailure({
        projectRoot,
        runId,
        store,
        config: store.getRunConfig(runId)!,
        error: 'writer git patch conflict',
      });
      expect(genericKept).toBe(false);
      expect(incidents.at(-1)).toMatchObject({
        subsystem: 'deep-inquiry-branch',
        category: 'task_failed',
        tier: 'B',
        actions: ['dismiss'],
      });

      // 3) Partial run with failed node releases controller and reports Tier-D incident
      const releaseSpy = vi.fn();
      const alertReasons = reportDeepInquiryPartialRunFailure(
        { projectRoot, runId, store, releaseActiveController: releaseSpy },
        [{ errorReason: locationErr }],
        { finalStatus: 'partial' },
      );
      expect(releaseSpy).toHaveBeenCalledTimes(1);
      expect(alertReasons).toContain('1 个节点执行失败');
      expect(incidents.at(-1)).toMatchObject({
        subsystem: 'deep-inquiry',
        category: 'network',
        tier: 'D',
        persistedOutput: true,
        actions: ['resume_deep_inquiry', 'open_network_settings', 'dismiss'],
      });

      // 4) Deep reading hard network/location error surfaces Tier-D incident with open_network_settings
      const beforeReadCount = incidents.length;
      reportDeepReadingModelFailureIfHard(
        projectRoot,
        'read-sess-1',
        '原典共读',
        new Error('generic parse glitch'),
      );
      expect(incidents).toHaveLength(beforeReadCount);
      reportDeepReadingModelFailureIfHard(
        projectRoot,
        'read-sess-1',
        '原典共读',
        new Error(locationErr),
      );
      expect(incidents.at(-1)).toMatchObject({
        subsystem: 'provider',
        category: 'network',
        tier: 'D',
        runId: 'read-sess-1',
        actions: ['open_network_settings', 'dismiss'],
      });
    } finally {
      off();
    }

    // 5) resumabilityBridge lists partial run with failed node and excludes budget-only partial run
    const listed = listInterruptedDeepWorkForProject(projectRoot);
    expect(listed.map((i) => i.id)).toEqual([runId]);
    expect(listed[0]).toMatchObject({
      id: runId,
      status: 'partial',
      failedNodeId: 'n-fail-proxy',
      resumable: true,
    });
  });

  it('Major #524: DAG all-completed + shadow branch paused as partial on location-unsupported surfaces in resumabilityBridge while ordinary/finalized partial runs stay excluded', () => {
    const projectRoot = makeTempProject();
    const store = getDeepInquiryStore(projectRoot);
    const now = Date.now();
    const baseCfg = {
      depth: 1,
      sisterParallel: 1,
      materialDocIds: [],
      budget: { unlimitedCeiling: true },
      roleModels: {},
    };

    const seedCompletedPartial = (runId: string, title: string, updatedOffsetMs: number) => {
      store.insertRun({
        summary: {
          runId,
          projectPath: projectRoot,
          slug: runId,
          mode: 'research',
          title,
          rootQuestion: `问题：${title}`,
          genrePreset: 'auto',
          scalePreset: 'standard',
          status: 'partial',
          currentPhase: 'report',
          dualLoopRound: 1,
          activeSistersCount: 0,
          unreadResults: 1,
          pendingAuthorDecisionCount: 0,
          tokensSettled: 1200,
          unlimitedCeiling: true,
          leaseHealth: 'healthy',
          artifactDirRelPath: `.closure/inquiry/${runId}`,
          createdAtMs: now - 10_000,
          updatedAtMs: now - updatedOffsetMs,
        },
        config: baseCfg,
      });
      store.upsertNode({
        nodeId: `${runId}-n1`,
        runId,
        kind: 'card_pack',
        depth: 0,
        status: 'completed',
        lifecycleState: 'completed',
        title: '全部完成节点',
        question: '问题',
        coveredByCardIds: [`${runId}-c1`],
        updatedAtMs: now - updatedOffsetMs,
      });
      store.upsertCard({
        cardId: `${runId}-c1`,
        runId,
        nodeId: `${runId}-n1`,
        sisterId: 's1',
        sisterPersona: '结构师',
        question: '子问题',
        status: 'completed',
        updatedAtMs: now - updatedOffsetMs,
      });
    };

    // 1) Shadow branch writer paused on location-unsupported (mergeStatus='active', DAG all completed) -> MUST be listed
    seedCompletedPartial('inq-shadow-paused', '影子分支代理暂停', 1_000);
    store.updateRunBranchMetadata('inq-shadow-paused', {
      workspaceMode: 'branch_workspace',
      branchName: 'di/shadow-paused',
      baseCommitOid: 'base-1',
      headCommitOid: 'base-1',
      shadowWorkspacePath: path.join(projectRoot, '.shadow-paused'),
      commitCount: 0,
      journalOpCount: 0,
      mergeStatus: 'active',
    });

    // 2) Shadow branch preserved on failure with commits (mergeStatus='failed' + shadowWorkspacePath) -> MUST be listed
    seedCompletedPartial('inq-shadow-failed-kept', '影子分支失败保留', 2_000);
    store.updateRunBranchMetadata('inq-shadow-failed-kept', {
      workspaceMode: 'branch_workspace',
      branchName: 'di/shadow-failed-kept',
      baseCommitOid: 'base-2',
      headCommitOid: 'head-2',
      shadowWorkspacePath: path.join(projectRoot, '.shadow-failed'),
      commitCount: 1,
      journalOpCount: 2,
      mergeStatus: 'failed',
    });

    // 3) Shadow branch already finalized (mergeStatus='ready_clean', budget-only partial) -> MUST be excluded
    seedCompletedPartial('inq-shadow-ready', '影子分支已就绪', 3_000);
    store.updateRunBranchMetadata('inq-shadow-ready', {
      workspaceMode: 'branch_workspace',
      branchName: 'di/shadow-ready',
      baseCommitOid: 'base-3',
      headCommitOid: 'head-3',
      shadowWorkspacePath: path.join(projectRoot, '.shadow-ready'),
      commitCount: 1,
      journalOpCount: 1,
      mergeStatus: 'ready_clean',
    });

    // 4) Empty failed shadow branch already cleaned up & fell back (shadowWorkspacePath=null) -> MUST be excluded
    seedCompletedPartial('inq-shadow-cleaned', '影子分支已清理回退', 4_000);
    store.updateRunBranchMetadata('inq-shadow-cleaned', {
      workspaceMode: 'branch_workspace',
      branchName: 'di/shadow-cleaned',
      baseCommitOid: 'base-4',
      headCommitOid: 'base-4',
      shadowWorkspacePath: null,
      commitCount: 0,
      journalOpCount: 0,
      mergeStatus: 'failed',
    });

    // 5) Ordinary readonly_research budget-only partial run (zero failed nodes/cards) -> MUST be excluded
    seedCompletedPartial('inq-readonly-partial', '普通预算收束', 5_000);

    const listed = listInterruptedDeepWorkForProject(projectRoot);
    expect(listed.map((i) => i.id).sort()).toEqual(['inq-shadow-failed-kept', 'inq-shadow-paused']);
    const pausedItem = listed.find((i) => i.id === 'inq-shadow-paused');
    expect(pausedItem).toMatchObject({
      id: 'inq-shadow-paused',
      kind: 'deep-inquiry',
      status: 'partial',
      resumable: true,
      completedNodeCount: 1,
      totalNodeCount: 1,
    });
    expect(pausedItem?.detail).toContain('影子分支写入暂停');
    expect(pausedItem?.detail).toContain('di/shadow-paused');
    expect(pausedItem?.failedNodeId).toBeUndefined();
  });

  it('P1-1: resume never revives reframed-by-author-ruling or plan-cancelled discarded cards while recovering real error cards', async () => {
    const projectRoot = makeTempProject();
    const store = getDeepInquiryStore(projectRoot);
    const now = Date.now();
    const runId = 'inq-resume-no-revive-reframed';
    const { slug, artifactDirRelPath } = buildWorkspaceArtifactRelDir(
      'research',
      '改题废卡禁复活测试',
      runId,
      now,
    );

    const makeCard = (
      cardId: string,
      status: 'error' | 'interrupted' | 'completed',
      errorReason?: string,
    ) => ({
      cardId,
      runId,
      nodeId: 'n-reframe',
      sisterId: 'rule-architect',
      sisterPersona: '规则推演师',
      question: `问题 ${cardId}`,
      status,
      ...(errorReason !== undefined ? { errorReason } : {}),
      updatedAtMs: now,
    });

    // Unit-level verification of `isCardRecoverableOnResume`
    expect(
      isCardRecoverableOnResume(makeCard('c-r', 'interrupted', 'reframed-by-author-ruling')),
    ).toBe(false);
    expect(isCardRecoverableOnResume(makeCard('c-ac', 'interrupted', 'author-cancelled'))).toBe(
      false,
    );
    expect(
      isCardRecoverableOnResume(makeCard('c-pc', 'interrupted', 'cancelled-by-plan-change')),
    ).toBe(false);
    expect(isCardRecoverableOnResume(makeCard('c-bp', 'interrupted', 'branch-pruned'))).toBe(false);
    expect(isCardRecoverableOnResume(makeCard('c-err', 'error', 'upstream-502'))).toBe(true);
    expect(isCardRecoverableOnResume(makeCard('c-to', 'interrupted', 'provider-timeout'))).toBe(
      true,
    );
    expect(isCardRecoverableOnResume(makeCard('c-crash', 'interrupted'))).toBe(true);

    store.insertRun({
      summary: {
        runId,
        projectPath: projectRoot,
        slug,
        mode: 'research',
        title: '改题废卡禁复活测试',
        rootQuestion: '新题：重构后的炼金代价规则',
        genrePreset: 'worldbuilding-progressive',
        scalePreset: 'light',
        status: 'partial',
        currentPhase: 'cards',
        dualLoopRound: 1,
        activeSistersCount: 0,
        unreadResults: 0,
        pendingAuthorDecisionCount: 0,
        tokensSettled: 100,
        unlimitedCeiling: true,
        leaseHealth: 'healthy',
        artifactDirRelPath,
        createdAtMs: now - 5_000,
        updatedAtMs: now - 1_000,
      },
      config: {
        depth: 1,
        sisterParallel: 2,
        materialDocIds: [],
        budget: { unlimitedCeiling: true },
        roleModels: {},
      },
    });
    store.upsertNode({
      nodeId: 'n-reframe',
      runId,
      kind: 'card_pack',
      depth: 0,
      realDepth: 0,
      nodeKind: 'root',
      lifecycleState: 'failed',
      status: 'error',
      title: '重构后核心节点',
      question: '新题：重构后的炼金代价规则',
      coveredByCardIds: [],
      errorReason: 'upstream-502',
      updatedAtMs: now,
    });
    store.upsertCard(makeCard('c-reframed-old', 'interrupted', 'reframed-by-author-ruling'), 0);
    store.upsertCard(makeCard('c-plan-cancelled', 'interrupted', 'cancelled-by-plan-change'), 1);
    store.upsertCard(makeCard('c-real-error', 'error', 'upstream-502'), 2);

    const executedResearchCardIds: string[] = [];
    setDeepInquiryModelDriverForTests({
      supportsVisionForRole: () => false,
      async complete(input: InquiryModelCallInput): Promise<InquiryModelCallResult> {
        if (input.role === 'research') {
          if (input.traceContext?.cardId) executedResearchCardIds.push(input.traceContext.cardId);
          return {
            text: '### 恢复卡定稿\n新题下已完成炼金代价核验。',
            inputTokens: 50,
            outputTokens: 50,
            totalTokens: 100,
            modelLabel: 'mock:research',
            supportsVision: false,
          };
        }
        if (input.role === 'review') {
          return {
            text: JSON.stringify({ contradictions: [] }),
            inputTokens: 40,
            outputTokens: 20,
            totalTokens: 60,
            modelLabel: 'mock:review',
            supportsVision: false,
          };
        }
        if (input.systemPrompt.includes('divergence') || input.systemPrompt.includes('options')) {
          return {
            text: JSON.stringify({ gaps: [], possibilities: [], options: [] }),
            inputTokens: 40,
            outputTokens: 20,
            totalTokens: 60,
            modelLabel: 'mock:div',
            supportsVision: false,
          };
        }
        return {
          text: '# 故事圣经终稿\n已完成新题收束。',
          inputTokens: 60,
          outputTokens: 40,
          totalTokens: 100,
          modelLabel: 'mock:synth',
          supportsVision: false,
        };
      },
    });

    const resumed = await controlInquiryRun({
      projectPath: projectRoot,
      runId,
      action: 'resume',
    });
    expect(resumed.ok).toBe(true);
    const settled = await waitForInquiryRunIdle(projectRoot, runId);
    expect(settled.run?.status).toBe('completed');
    expect(executedResearchCardIds).toEqual(['c-real-error']);
    expect(settled.cards.find((c) => c.cardId === 'c-reframed-old')).toMatchObject({
      status: 'interrupted',
      errorReason: 'reframed-by-author-ruling',
    });
    expect(settled.cards.find((c) => c.cardId === 'c-plan-cancelled')).toMatchObject({
      status: 'interrupted',
      errorReason: 'cancelled-by-plan-change',
    });
    const recovered = settled.cards.find((c) => c.cardId === 'c-real-error')!;
    expect(recovered.status).toBe('completed');
    expect(verifySealedCardOnDisk(projectRoot, recovered).verified).toBe(true);

    // resumabilityBridge must NOT misclassify a partial run whose only interrupted card is reframed-by-author-ruling
    const reframedOnlyRunId = 'inq-reframed-only-partial';
    store.insertRun({
      summary: {
        runId: reframedOnlyRunId,
        projectPath: projectRoot,
        slug: reframedOnlyRunId,
        mode: 'research',
        title: '仅含改题废卡的阶段收束',
        rootQuestion: '问题',
        genrePreset: 'auto',
        scalePreset: 'light',
        status: 'partial',
        currentPhase: 'report',
        dualLoopRound: 1,
        activeSistersCount: 0,
        unreadResults: 0,
        pendingAuthorDecisionCount: 0,
        tokensSettled: 100,
        unlimitedCeiling: true,
        leaseHealth: 'healthy',
        artifactDirRelPath: `.closure/inquiry/${reframedOnlyRunId}`,
        createdAtMs: now,
        updatedAtMs: now,
      },
      config: {
        depth: 1,
        sisterParallel: 1,
        materialDocIds: [],
        budget: { unlimitedCeiling: true },
        roleModels: {},
      },
    });
    store.upsertCard({
      cardId: 'c-reframed-only',
      runId: reframedOnlyRunId,
      nodeId: 'n-reframe-only',
      sisterId: 's1',
      sisterPersona: '结构师',
      question: '旧题',
      status: 'interrupted',
      errorReason: 'reframed-by-author-ruling',
      updatedAtMs: now,
    });
    expect(listInterruptedDeepWorkForProject(projectRoot).map((i) => i.id)).not.toContain(
      reframedOnlyRunId,
    );
  });

  it('P1-2: resume executes recovered pending cards under an already-advanced diverging node without re-running SHA-256 sealed completed cards', async () => {
    const projectRoot = makeTempProject();
    const store = getDeepInquiryStore(projectRoot);
    const now = Date.now();
    const runId = 'inq-resume-diverging-catchup';
    const { slug, artifactDirRelPath } = buildWorkspaceArtifactRelDir(
      'research',
      '已推进节点补跑测试',
      runId,
      now,
    );

    store.insertRun({
      summary: {
        runId,
        projectPath: projectRoot,
        slug,
        mode: 'research',
        title: '已推进节点补跑测试',
        rootQuestion: '排查星髓能源危机与派系分歧',
        genrePreset: 'worldbuilding-progressive',
        scalePreset: 'light',
        status: 'paused',
        currentPhase: 'divergence',
        dualLoopRound: 1,
        activeSistersCount: 0,
        unreadResults: 0,
        pendingAuthorDecisionCount: 0,
        tokensSettled: 200,
        unlimitedCeiling: true,
        leaseHealth: 'healthy',
        artifactDirRelPath,
        createdAtMs: now - 6_000,
        updatedAtMs: now - 1_000,
      },
      config: {
        depth: 1,
        sisterParallel: 2,
        materialDocIds: [],
        budget: { unlimitedCeiling: true },
        roleModels: {},
      },
    });

    const sealedOk = sealCardDeliveryOnDisk({
      projectPath: projectRoot,
      artifactDirRelPath,
      cardId: 'c-sealed-ok',
      markdown: '# 规则推演师（`c-sealed-ok`）\n\n> **追问**：已封存旧卡\n\n星髓配额已核验完毕。',
    });

    store.upsertNode({
      nodeId: 'n-diverging',
      runId,
      kind: 'plan',
      depth: 0,
      realDepth: 0,
      nodeKind: 'root',
      lifecycleState: 'diverging',
      status: 'pending',
      title: '星髓能源危机主节点',
      question: '排查星髓能源危机与派系分歧',
      coveredByCardIds: ['c-sealed-ok'],
      coverageStatus: 'verified',
      errorReason: 'partial-card-timeout',
      updatedAtMs: now,
    });
    store.upsertCard(
      {
        cardId: 'c-sealed-ok',
        runId,
        nodeId: 'n-diverging',
        sisterId: 'rule-architect',
        sisterPersona: '规则推演师',
        question: '已封存旧卡',
        status: 'completed',
        deliveryRelPath: sealedOk.deliveryRelPath,
        deliverySha256: sealedOk.deliverySha256,
        deliveryBytes: sealedOk.deliveryBytes,
        summaryExcerpt: '星髓配额已核验完毕。',
        updatedAtMs: now - 2_000,
      },
      0,
    );
    store.upsertCard(
      {
        cardId: 'c-error-to-catchup',
        runId,
        nodeId: 'n-diverging',
        sisterId: 'faction-analyst',
        sisterPersona: '派系分析师',
        question: '核查下城行会真实筹码',
        status: 'error',
        errorReason: 'partial-card-timeout',
        updatedAtMs: now - 1_000,
      },
      1,
    );
    store.upsertCard(
      {
        cardId: 'c-reframed-stay-dead',
        runId,
        nodeId: 'n-diverging',
        sisterId: 'legacy-expert',
        sisterPersona: '旧题专家',
        question: '已被作者改题作废的问题',
        status: 'interrupted',
        errorReason: 'reframed-by-author-ruling',
        updatedAtMs: now - 3_000,
      },
      2,
    );

    const researchCalledIds: string[] = [];
    let sawCaughtUpCardInDiverging = false;
    setDeepInquiryModelDriverForTests({
      supportsVisionForRole: () => false,
      async complete(input: InquiryModelCallInput): Promise<InquiryModelCallResult> {
        if (input.role === 'research') {
          if (input.traceContext?.cardId) researchCalledIds.push(input.traceContext.cardId);
          return {
            text: '### 补跑卡定稿\n下城行会握有旧管道备用阀门。',
            inputTokens: 60,
            outputTokens: 50,
            totalTokens: 110,
            modelLabel: 'mock:research',
            supportsVision: false,
          };
        }
        if (input.systemPrompt.includes('divergence') || input.systemPrompt.includes('options')) {
          if (input.userPrompt.includes('下城行会握有旧管道备用阀门')) {
            sawCaughtUpCardInDiverging = true;
          }
          return {
            text: JSON.stringify({ gaps: [], possibilities: [], options: [] }),
            inputTokens: 40,
            outputTokens: 30,
            totalTokens: 70,
            modelLabel: 'mock:div',
            supportsVision: false,
          };
        }
        return {
          text: '# 故事圣经终稿\n已融合全部封存卡片结论。',
          inputTokens: 60,
          outputTokens: 40,
          totalTokens: 100,
          modelLabel: 'mock:synth',
          supportsVision: false,
        };
      },
    });

    const resumed = await controlInquiryRun({
      projectPath: projectRoot,
      runId,
      action: 'resume',
    });
    expect(resumed.ok).toBe(true);
    const settled = await waitForInquiryRunIdle(projectRoot, runId);

    expect(settled.run?.status).toBe('completed');
    expect(settled.run?.failedCardsCount).toBe(0);
    // ONLY c-error-to-catchup was executed; sealed completed card & reframed card had ZERO re-runs!
    expect(researchCalledIds).toEqual(['c-error-to-catchup']);
    expect(sawCaughtUpCardInDiverging).toBe(true);

    const okCardAfter = settled.cards.find((c) => c.cardId === 'c-sealed-ok')!;
    expect(okCardAfter.deliverySha256).toBe(sealedOk.deliverySha256);

    const caughtUpCard = settled.cards.find((c) => c.cardId === 'c-error-to-catchup')!;
    expect(caughtUpCard.status).toBe('completed');
    expect(caughtUpCard.errorReason).toBeUndefined();
    expect(verifySealedCardOnDisk(projectRoot, caughtUpCard).verified).toBe(true);

    expect(settled.cards.find((c) => c.cardId === 'c-reframed-stay-dead')?.status).toBe(
      'interrupted',
    );
    const finalNode = settled.nodes.find((n) => n.nodeId === 'n-diverging')!;
    expect(finalNode.status).toBe('completed');
    expect(finalNode.lifecycleState).toBe('completed');
    expect(finalNode.errorReason).toBeUndefined();
    expect(finalNode.coveredByCardIds).toEqual(
      expect.arrayContaining(['c-sealed-ok', 'c-error-to-catchup']),
    );
  });

  it('P1-3a: action retry-card in !live mode supports cardId + omitted cardId, concurrent dedup, rejects completed/discarded cards, preserves unresolved prompts/contradictions, and clears partial-error', async () => {
    // Contract lock verification
    expect(
      deepInquiryControlInputSchema.safeParse({
        projectPath: '/tmp/proj',
        runId: 'inq-1',
        action: 'retry-card',
        cardId: 'c-1',
      }).success,
    ).toBe(true);
    expect(
      deepInquiryControlInputSchema.safeParse({
        projectPath: '/tmp/proj',
        runId: 'inq-1',
        action: 'retry-card',
      }).success,
    ).toBe(true);
    expect(
      deepInquiryControlInputSchema.safeParse({
        projectPath: '/tmp/proj',
        runId: 'inq-1',
        action: 'retry-card',
        cardId: '',
      }).success,
    ).toBe(false);

    const projectRoot = makeTempProject();
    const store = getDeepInquiryStore(projectRoot);
    const now = Date.now();
    const runId = 'inq-retry-card-static';
    const { slug, artifactDirRelPath } = buildWorkspaceArtifactRelDir(
      'research',
      '静态态单卡精准重试',
      runId,
      now,
    );

    store.insertRun({
      summary: {
        runId,
        projectPath: projectRoot,
        slug,
        mode: 'research',
        title: '静态态单卡精准重试',
        rootQuestion: '核查帝国财政缺口',
        genrePreset: 'worldbuilding-progressive',
        scalePreset: 'light',
        status: 'awaiting-author',
        currentPhase: 'divergence',
        dualLoopRound: 1,
        activeSistersCount: 0,
        unreadResults: 0,
        pendingAuthorDecisionCount: 1,
        tokensSettled: 180,
        unlimitedCeiling: true,
        leaseHealth: 'healthy',
        artifactDirRelPath,
        createdAtMs: now - 5_000,
        updatedAtMs: now - 1_000,
      },
      config: {
        depth: 2,
        sisterParallel: 2,
        materialDocIds: [],
        budget: { unlimitedCeiling: true },
        roleModels: {},
      },
    });

    const sealedOk = sealCardDeliveryOnDisk({
      projectPath: projectRoot,
      artifactDirRelPath,
      cardId: 'c-ok',
      markdown: '# 规则推演师（`c-ok`）\n\n> **追问**：已完成封存卡\n\n已封存财税结论。',
    });

    store.upsertNode(
      {
        nodeId: 'n-completed-partial-err',
        runId,
        kind: 'card_pack',
        depth: 0,
        realDepth: 0,
        nodeKind: 'root',
        lifecycleState: 'completed',
        status: 'completed',
        title: '主节点（含部分异常卡）',
        question: '核查帝国财政缺口',
        coveredByCardIds: ['c-ok'],
        coverageStatus: 'verified',
        errorReason: '502 gateway',
        updatedAtMs: now,
      },
      0,
    );
    store.upsertNode(
      {
        nodeId: 'n-awaiting-sibling',
        runId,
        kind: 'fork_branch',
        depth: 1,
        realDepth: 1,
        nodeKind: 'possibility',
        lifecycleState: 'awaiting_author',
        status: 'blocked',
        title: '待作者拍板支线',
        question: '是否开启北境战时税？',
        coveredByCardIds: [],
        parentNodeIds: ['n-completed-partial-err'],
        pendingAuthorPrompt: {
          kind: 'divergence',
          summary: '请拍板是否启用北境战时税',
          createdAtMs: now,
        },
        updatedAtMs: now,
      },
      1,
    );
    store.upsertContradiction({
      contradictionId: 'contra-unresolved-1',
      runId,
      nodeId: 'n-completed-partial-err',
      category: 'dramatic_tension',
      severity: 'high',
      title: '皇室私库与军费赤字矛盾',
      claimA: { text: '公开账册赤字严重' },
      claimB: { text: '密档显示皇室另有隐秘储备' },
      recommendedDisposition: 'escalate_to_author',
    });
    store.replaceDivergenceOptions(runId, [
      {
        optionId: 'opt-tax-a',
        title: '加征北境战时税',
        summary: '快速补窟窿但引发叛乱风险',
        pros: ['立刻回血'],
        cons: ['民怨沸腾'],
        recommended: true,
      },
    ]);

    store.upsertCard(
      {
        cardId: 'c-ok',
        runId,
        nodeId: 'n-completed-partial-err',
        sisterId: 'rule-architect',
        sisterPersona: '规则推演师',
        question: '已完成封存卡',
        status: 'completed',
        deliveryRelPath: sealedOk.deliveryRelPath,
        deliverySha256: sealedOk.deliverySha256,
        deliveryBytes: sealedOk.deliveryBytes,
        summaryExcerpt: '已封存财税结论。',
        updatedAtMs: now,
      },
      0,
    );
    store.upsertCard(
      {
        cardId: 'c-err-1',
        runId,
        nodeId: 'n-completed-partial-err',
        sisterId: 'fiscal-expert',
        sisterPersona: '财税考据官',
        question: '核验关税账目漏洞',
        status: 'error',
        errorReason: '502 gateway',
        updatedAtMs: now,
      },
      1,
    );
    store.upsertCard(
      {
        cardId: 'c-err-2',
        runId,
        nodeId: 'n-completed-partial-err',
        sisterId: 'supply-expert',
        sisterPersona: '军需核算官',
        question: '核验北境补给损耗',
        status: 'error',
        errorReason: 'upstream timeout',
        updatedAtMs: now,
      },
      2,
    );
    store.upsertCard(
      {
        cardId: 'c-reframed',
        runId,
        nodeId: 'n-completed-partial-err',
        sisterId: 'old-expert',
        sisterPersona: '旧题专家',
        question: '已作废旧题',
        status: 'interrupted',
        errorReason: 'reframed-by-author-ruling',
        updatedAtMs: now,
      },
      3,
    );
    store.upsertCard(
      {
        cardId: 'c-cancelled',
        runId,
        nodeId: 'n-completed-partial-err',
        sisterId: 'old-expert-2',
        sisterPersona: '已取消专家',
        question: '作者取消问题',
        status: 'interrupted',
        errorReason: 'author-cancelled',
        updatedAtMs: now,
      },
      4,
    );

    // Reject completed, discarded, and missing cards cleanly without throwing
    expect(
      await controlInquiryRun({
        projectPath: projectRoot,
        runId,
        action: 'retry-card',
        cardId: 'c-ok',
      }),
    ).toMatchObject({ ok: false, error: 'card-not-retryable:completed' });
    expect(
      await controlInquiryRun({
        projectPath: projectRoot,
        runId,
        action: 'retry-card',
        cardId: 'c-reframed',
      }),
    ).toMatchObject({ ok: false, error: 'card-not-retryable:discarded' });
    expect(
      await controlInquiryRun({
        projectPath: projectRoot,
        runId,
        action: 'retry-card',
        cardId: 'c-cancelled',
      }),
    ).toMatchObject({ ok: false, error: 'card-not-retryable:discarded' });
    expect(
      await controlInquiryRun({
        projectPath: projectRoot,
        runId,
        action: 'retry-card',
        cardId: 'c-missing',
      }),
    ).toMatchObject({ ok: false, error: 'card-not-found:c-missing' });

    // Specific cardId retry + concurrent double-click dedup
    const calledCardIds: string[] = [];
    let releaseErr1: () => void = () => {};
    const err1Started = new Promise<void>((resolve) => {
      setDeepInquiryModelDriverForTests({
        supportsVisionForRole: () => false,
        async complete(input: InquiryModelCallInput): Promise<InquiryModelCallResult> {
          const cid = input.traceContext?.cardId ?? 'unknown';
          calledCardIds.push(cid);
          if (cid === 'c-err-1') {
            resolve();
            await new Promise<void>((r) => {
              releaseErr1 = r;
            });
            input.onDelta?.('关税账目实证片段');
            return {
              text: '### 关税账目实证\n港口税吏截留三成税款。',
              inputTokens: 50,
              outputTokens: 50,
              totalTokens: 100,
              modelLabel: 'mock:research',
              supportsVision: false,
            };
          }
          input.onDelta?.('军需补给实证片段');
          return {
            text: '### 北境补给实证\n冬运损耗集中在雪隘道。',
            inputTokens: 50,
            outputTokens: 50,
            totalTokens: 100,
            modelLabel: 'mock:research',
            supportsVision: false,
          };
        },
      });
    });

    const events: DeepInquiryStreamEvent[] = [];
    const offEvents = subscribeDeepInquiryEvents((e) => {
      if (e.runId === runId) events.push(e);
    });
    try {
      const [firstClick, dupClick] = await Promise.all([
        controlInquiryRun({
          projectPath: projectRoot,
          runId,
          action: 'retry-card',
          cardId: 'c-err-1',
        }),
        controlInquiryRun({
          projectPath: projectRoot,
          runId,
          action: 'retry-card',
          cardId: 'c-err-1',
        }),
      ]);
      expect(firstClick.ok).toBe(true);
      expect(dupClick.ok).toBe(true);
      await err1Started;
      expect(hasActiveInquiryRuns(projectRoot)).toBe(true);
      releaseErr1();
      await waitForInquiryRunIdle(projectRoot, runId);

      // Concurrent double-click MUST execute c-err-1 exactly ONCE
      expect(calledCardIds).toEqual(['c-err-1']);
      expect(store.getCard('c-err-1')?.status).toBe('completed');
      expect(verifySealedCardOnDisk(projectRoot, store.getCard('c-err-1')!).verified).toBe(true);
      // Untargeted cards & unresolved author state remained untouched
      expect(store.getCard('c-ok')?.deliverySha256).toBe(sealedOk.deliverySha256);
      expect(store.getCard('c-err-2')?.status).toBe('error');
      expect(store.getRunSummary(runId)?.status).toBe('awaiting-author');
      expect(store.getRunSummary(runId)?.failedCardsCount).toBe(1);
      expect(events.some((e) => e.kind === 'sister-delta' && e.cardId === 'c-err-1')).toBe(true);
      expect(events.some((e) => e.kind === 'card-completed' && e.cardId === 'c-err-1')).toBe(true);
      expect(events.some((e) => e.kind === 'run-updated')).toBe(true);

      // Omitted cardId retries ALL remaining status === 'error' cards (only c-err-2)
      const retryAllRes = await controlInquiryRun({
        projectPath: projectRoot,
        runId,
        action: 'retry-card',
      });
      expect(retryAllRes.ok).toBe(true);
      const afterAll = await waitForInquiryRunIdle(projectRoot, runId);

      expect(calledCardIds).toEqual(['c-err-1', 'c-err-2']);
      expect(afterAll.run?.status).toBe('awaiting-author');
      expect(afterAll.run?.failedCardsCount).toBe(0);
      expect(afterAll.run?.activeSistersCount).toBe(0);

      // Node partial-error cleared & coveredByCardIds synced
      const updatedNode = afterAll.nodes.find((n) => n.nodeId === 'n-completed-partial-err')!;
      expect(updatedNode.status).toBe('completed');
      expect(updatedNode.errorReason).toBeUndefined();
      expect(updatedNode.coveredByCardIds).toEqual(
        expect.arrayContaining(['c-ok', 'c-err-1', 'c-err-2']),
      );

      // Unresolved contradiction, divergence option, and awaiting_author sibling preserved intact
      expect(afterAll.contradictions).toHaveLength(1);
      expect(afterAll.contradictions[0]?.authorRuling).toBeUndefined();
      expect(afterAll.divergenceOptions.map((o) => o.optionId)).toEqual(['opt-tax-a']);
      const siblingNode = afterAll.nodes.find((n) => n.nodeId === 'n-awaiting-sibling')!;
      expect(siblingNode.lifecycleState).toBe('awaiting_author');
      expect(siblingNode.status).toBe('blocked');
      expect(siblingNode.pendingAuthorPrompt?.kind).toBe('divergence');

      // Retrying again when zero error cards remain returns clean controlled no-op failure
      expect(
        await controlInquiryRun({ projectPath: projectRoot, runId, action: 'retry-card' }),
      ).toMatchObject({ ok: false, error: 'no-retryable-error-cards' });
    } finally {
      offEvents();
    }
  });

  it('P1-3b: action retry-card works in live mode without disturbing active cards and drains cleanly on shutdown/abort', async () => {
    const projectRoot = makeTempProject();
    let releaseMainCard: () => void = () => {};
    const mainCardStarted = new Promise<void>((resolve) => {
      setDeepInquiryModelDriverForTests({
        supportsVisionForRole: () => false,
        async complete(input: InquiryModelCallInput): Promise<InquiryModelCallResult> {
          if (input.role === 'coordinator' && input.systemPrompt.includes('subtasks')) {
            return {
              text: JSON.stringify({
                subtasks: [
                  {
                    title: '主推演卡',
                    question: '评估主线冲突',
                    sisterId: 'rule-architect',
                    sisterPersona: '规则推演师',
                  },
                ],
              }),
              inputTokens: 40,
              outputTokens: 40,
              totalTokens: 80,
              modelLabel: 'mock:coord',
              supportsVision: false,
            };
          }
          if (input.role === 'research') {
            if (input.traceContext?.cardId === 'c-live-err') {
              return {
                text: '### 热态单卡重试成功\n已补齐失败专家卡实证。',
                inputTokens: 40,
                outputTokens: 40,
                totalTokens: 80,
                modelLabel: 'mock:research-retry',
                supportsVision: false,
              };
            }
            resolve();
            await new Promise<void>((r) => {
              releaseMainCard = r;
            });
            return {
              text: '### 主推演卡完成\n主线冲突评估结束。',
              inputTokens: 40,
              outputTokens: 40,
              totalTokens: 80,
              modelLabel: 'mock:research-main',
              supportsVision: false,
            };
          }
          if (input.role === 'review') {
            return {
              text: JSON.stringify({ contradictions: [] }),
              inputTokens: 30,
              outputTokens: 20,
              totalTokens: 50,
              modelLabel: 'mock:review',
              supportsVision: false,
            };
          }
          if (input.systemPrompt.includes('divergence') || input.systemPrompt.includes('options')) {
            return {
              text: JSON.stringify({ gaps: [], possibilities: [], options: [] }),
              inputTokens: 30,
              outputTokens: 20,
              totalTokens: 50,
              modelLabel: 'mock:div',
              supportsVision: false,
            };
          }
          return {
            text: '# 热态终稿\n已完成收束。',
            inputTokens: 50,
            outputTokens: 40,
            totalTokens: 90,
            modelLabel: 'mock:synth',
            supportsVision: false,
          };
        },
      });
    });

    const created = await createInquiryRun({
      projectPath: projectRoot,
      rootQuestion: '热态下同时补跑异常专家卡',
      scalePreset: 'light',
      depth: 1,
      sisterParallel: 2,
    });
    expect(created.ok).toBe(true);
    const runId = created.run!.runId;
    await mainCardStarted;

    // Seed an errored sibling card on the active root node while run is live
    const store = getDeepInquiryStore(projectRoot);
    const rootNodeId = store.listNodes(runId)[0]!.nodeId;
    store.upsertCard(
      {
        cardId: 'c-live-err',
        runId,
        nodeId: rootNodeId,
        sisterId: 'faction-analyst',
        sisterPersona: '派系分析师',
        question: '核验外围派系立场',
        status: 'error',
        errorReason: 'socket hang up',
        updatedAtMs: Date.now(),
      },
      5,
    );

    const retryLiveRes = await controlInquiryRun({
      projectPath: projectRoot,
      runId,
      action: 'retry-card',
      cardId: 'c-live-err',
    });
    expect(retryLiveRes.ok).toBe(true);

    // Wait briefly for c-live-err to finish while main card is still paused at gate
    for (let i = 0; i < 40 && store.getCard('c-live-err')?.status !== 'completed'; i += 1) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(store.getCard('c-live-err')?.status).toBe('completed');
    expect(verifySealedCardOnDisk(projectRoot, store.getCard('c-live-err')!).verified).toBe(true);

    // Release main card -> full live run finishes cleanly with zero failed cards
    releaseMainCard();
    const settled = await waitForInquiryRunIdle(projectRoot, runId);
    expect(settled.run?.status).toBe('completed');
    expect(settled.run?.failedCardsCount).toBe(0);
    expect(hasActiveInquiryRuns(projectRoot)).toBe(false);

    // Verify shutdown/teardown drain aborts an in-flight !live retry-card cleanly with zero dangling controllers
    store.upsertCard(
      {
        cardId: 'c-abort-me',
        runId,
        nodeId: rootNodeId,
        sisterId: 'slow-expert',
        sisterPersona: '长耗时专家',
        question: '测试关闭排空中止',
        status: 'error',
        errorReason: 'timeout',
        updatedAtMs: Date.now(),
      },
      6,
    );
    let sawAbortSignal = false;
    const slowStarted = new Promise<void>((resolve) => {
      setDeepInquiryModelDriverForTests({
        supportsVisionForRole: () => false,
        complete: (input) =>
          new Promise<InquiryModelCallResult>((_res, reject) => {
            resolve();
            input.signal?.addEventListener(
              'abort',
              () => {
                sawAbortSignal = true;
                reject(new Error('aborted'));
              },
              { once: true },
            );
          }),
      });
    });
    const slowRetry = await controlInquiryRun({
      projectPath: projectRoot,
      runId,
      action: 'retry-card',
      cardId: 'c-abort-me',
    });
    expect(slowRetry.ok).toBe(true);
    await slowStarted;
    expect(hasActiveInquiryRuns(projectRoot)).toBe(true);

    await stopAndDrainAllInquiryRunsForProject(projectRoot, 2_000);
    expect(sawAbortSignal).toBe(true);
    expect(hasActiveInquiryRuns(projectRoot)).toBe(false);
    expect(store.getCard('c-abort-me')?.status).toBe('interrupted');
  });

  it('P1-3c: action retry-card enforces 00000 showcase sandbox Fail-Closed (zero lazy DB creation) and inherits dual-track EffectiveRatingTrack / sessionTrackScope / canonMemoryPolicy', async () => {
    // 1. 00000 showcase sandbox Fail-Closed + zero lazy inquiry.sqlite creation
    const sandboxParent = makeTempProject();
    const sandboxDir = path.join(sandboxParent, 'showcase-sandbox', 'magical-girl-rice-shower');
    mkdirSync(sandboxDir, { recursive: true });
    allowPath(sandboxDir);
    tempDirs.push(sandboxDir);

    await expect(
      controlInquiryRun({
        projectPath: sandboxDir,
        runId: 'inq-any',
        action: 'retry-card',
      }),
    ).rejects.toThrow(/showcase-sandbox-readonly|SHOWCASE_SANDBOX_READONLY_ERROR/i);
    expect(hasInquiryDbOnDisk(sandboxDir)).toBe(false);
    expect(existsSync(path.join(sandboxDir, '.closure', 'inquiry', 'inquiry.sqlite'))).toBe(false);

    // 2. dual_track_hybrid project with public & adult materials and chapter canonMemoryPolicy
    const dualRoot = makeTempProject();
    mkdirSync(path.join(dualRoot, 'settings'), { recursive: true });
    writeFileSync(
      path.join(dualRoot, 'settings', 'writing-rules.json'),
      JSON.stringify({ bookDistributionProfile: 'dual_track_hybrid' }, null, 2),
      'utf8',
    );
    writeFileSync(
      path.join(dualRoot, 'settings', 'chapter-rule-overrides.json'),
      JSON.stringify(
        {
          'ch-pub': {
            distributionPolicy: { distributionMode: 'public_serialized' },
          },
          'ch-r18': {
            distributionPolicy: {
              distributionMode: 'internal_unlocked',
              canonMemoryPolicy: 'isolated_if_branch',
            },
          },
        },
        null,
        2,
      ),
      'utf8',
    );
    writeFileSync(
      path.join(dualRoot, 'materials', 'public-lore.md'),
      '# 公开世界观\n公开线索 PUBLIC_LORE_MARKER。\n',
      'utf8',
    );
    mkdirSync(path.join(dualRoot, 'materials', 'r18'), { recursive: true });
    writeFileSync(
      path.join(dualRoot, 'materials', 'r18', 'secret-adult.md'),
      '---\nrating_scope: adult_only\n---\n成人线索 ADULT_MATERIAL_SECRET_MARKER。\n',
      'utf8',
    );

    const store = getDeepInquiryStore(dualRoot);
    const now = Date.now();
    const pubRunId = 'inq-dt-pub-retry';
    const pubDir = buildWorkspaceArtifactRelDir('research', '公开轨单卡重试', pubRunId, now);
    store.insertRun({
      summary: {
        runId: pubRunId,
        projectPath: dualRoot,
        slug: pubDir.slug,
        mode: 'research',
        title: '公开轨单卡重试',
        rootQuestion: '核查世界观线索',
        genrePreset: 'worldbuilding-progressive',
        scalePreset: 'light',
        status: 'paused',
        currentPhase: 'cards',
        dualLoopRound: 1,
        activeSistersCount: 0,
        unreadResults: 0,
        pendingAuthorDecisionCount: 0,
        tokensSettled: 50,
        unlimitedCeiling: true,
        leaseHealth: 'healthy',
        artifactDirRelPath: pubDir.artifactDirRelPath,
        ratingTrack: 'dual_track_public',
        targetChapterId: 'ch-pub',
        createdAtMs: now,
        updatedAtMs: now,
      },
      config: {
        depth: 1,
        sisterParallel: 1,
        materialDocIds: [],
        budget: { unlimitedCeiling: true },
        roleModels: {},
        ratingTrack: 'dual_track_public',
        targetChapterId: 'ch-pub',
        enableWebResearch: false,
      },
    });
    store.upsertNode({
      nodeId: 'n-dt-pub',
      runId: pubRunId,
      kind: 'card_pack',
      depth: 0,
      realDepth: 0,
      nodeKind: 'root',
      lifecycleState: 'completed',
      status: 'completed',
      title: '公开轨节点',
      question: '核查世界观线索',
      coveredByCardIds: [],
      updatedAtMs: now,
    });
    store.upsertCard({
      cardId: 'c-dt-pub-err',
      runId: pubRunId,
      nodeId: 'n-dt-pub',
      sisterId: 'rule-architect',
      sisterPersona: '规则推演师',
      question: '核查世界观与秘密线索',
      status: 'error',
      errorReason: '502',
      updatedAtMs: now,
    });

    const adultRunId = 'inq-dt-adult-retry';
    const adultDir = buildWorkspaceArtifactRelDir('research', '成人轨单卡重试', adultRunId, now);
    store.insertRun({
      summary: {
        runId: adultRunId,
        projectPath: dualRoot,
        slug: adultDir.slug,
        mode: 'research',
        title: '成人轨单卡重试',
        rootQuestion: '核查里界支线 <adult_only>ADULT_BRANCH_TAG</adult_only>',
        genrePreset: 'worldbuilding-progressive',
        scalePreset: 'light',
        status: 'paused',
        currentPhase: 'cards',
        dualLoopRound: 1,
        activeSistersCount: 0,
        unreadResults: 0,
        pendingAuthorDecisionCount: 0,
        tokensSettled: 50,
        unlimitedCeiling: true,
        leaseHealth: 'healthy',
        artifactDirRelPath: adultDir.artifactDirRelPath,
        ratingTrack: 'dual_track_adult',
        targetChapterId: 'ch-r18',
        createdAtMs: now,
        updatedAtMs: now,
      },
      config: {
        depth: 1,
        sisterParallel: 1,
        materialDocIds: [],
        budget: { unlimitedCeiling: true },
        roleModels: {},
        ratingTrack: 'dual_track_adult',
        targetChapterId: 'ch-r18',
        enableWebResearch: false,
      },
    });
    store.upsertNode({
      nodeId: 'n-dt-adult',
      runId: adultRunId,
      kind: 'card_pack',
      depth: 0,
      realDepth: 0,
      nodeKind: 'root',
      lifecycleState: 'completed',
      status: 'completed',
      title: '成人轨节点',
      question: '核查里界支线',
      coveredByCardIds: [],
      updatedAtMs: now,
    });
    store.upsertCard({
      cardId: 'c-dt-adult-err',
      runId: adultRunId,
      nodeId: 'n-dt-adult',
      sisterId: 'rule-architect',
      sisterPersona: '规则推演师',
      question: '核查里界秘密线索',
      status: 'error',
      errorReason: '502',
      updatedAtMs: now,
    });

    const capturedPromptsByCard = new Map<string, string>();
    setDeepInquiryModelDriverForTests({
      supportsVisionForRole: () => false,
      async complete(input: InquiryModelCallInput): Promise<InquiryModelCallResult> {
        const cid = input.traceContext?.cardId ?? 'unknown';
        capturedPromptsByCard.set(cid, input.userPrompt);
        return {
          text: `### 双轨重试定稿 (${cid})\n核验完成。`,
          inputTokens: 40,
          outputTokens: 30,
          totalTokens: 70,
          modelLabel: 'mock:research',
          supportsVision: false,
        };
      },
    });

    // Explicit dual-track context inheritance check: EffectiveRatingTrack + sessionTrackScope + canonMemoryPolicy
    expect(
      resolveInquiryRunTrackExecutionContext({
        projectRoot: dualRoot,
        storedRatingTrack: 'dual_track_public',
        targetChapterId: 'ch-pub',
      }),
    ).toMatchObject({
      effectiveRatingTrack: 'dual_track_public',
      allowAdult: false,
      sessionTrackScope: 'public',
      targetChapterId: 'ch-pub',
    });
    expect(
      resolveInquiryRunTrackExecutionContext({
        projectRoot: dualRoot,
        storedRatingTrack: 'dual_track_adult',
        targetChapterId: 'ch-r18',
      }),
    ).toMatchObject({
      effectiveRatingTrack: 'dual_track_adult',
      allowAdult: true,
      sessionTrackScope: 'adult',
      targetChapterId: 'ch-r18',
      canonMemoryPolicy: 'isolated_if_branch',
    });
    expect(
      resolveInquiryRunTrackExecutionContext({
        projectRoot: sandboxDir,
        storedRatingTrack: 'dual_track_adult',
        targetChapterId: 'ch-r18',
      }),
    ).toEqual({
      effectiveRatingTrack: 'all_ages',
      allowAdult: false,
      sessionTrackScope: 'public',
    });

    // Public-track run retry MUST NOT leak adult material even on dual_track_hybrid project
    const pubRes = await controlInquiryRun({
      projectPath: dualRoot,
      runId: pubRunId,
      action: 'retry-card',
      cardId: 'c-dt-pub-err',
    });
    expect(pubRes.ok).toBe(true);
    await waitForInquiryRunIdle(dualRoot, pubRunId);
    const pubPrompt = capturedPromptsByCard.get('c-dt-pub-err') ?? '';
    expect(pubPrompt).not.toContain('ADULT_MATERIAL_SECRET_MARKER');
    expect(store.getCard('c-dt-pub-err')?.status).toBe('completed');

    // Calling retry-card on an adult run with requestedTrack='public' MUST fail-closed (zero model call)
    const deniedAdult = await controlInquiryRun({
      projectPath: dualRoot,
      runId: adultRunId,
      action: 'retry-card',
      cardId: 'c-dt-adult-err',
      requestedTrack: 'public',
    });
    expect(deniedAdult.ok).toBe(false);
    expect(capturedPromptsByCard.has('c-dt-adult-err')).toBe(false);

    // Inheriting run's own dual_track_adult + ch-r18 (isolated_if_branch) succeeds cleanly
    const adultRes = await controlInquiryRun({
      projectPath: dualRoot,
      runId: adultRunId,
      action: 'retry-card',
      cardId: 'c-dt-adult-err',
    });
    expect(adultRes.ok).toBe(true);
    await waitForInquiryRunIdle(dualRoot, adultRunId);
    expect(store.getCard('c-dt-adult-err')?.status).toBe('completed');
    expect(
      getInquiryRunDetail({ projectPath: dualRoot, runId: pubRunId }).run?.failedCardsCount,
    ).toBe(0);
  });

  it('P1-1-race: live retry-card is never double-dispatched by main DAG/catchup and drains before POST-FRONTIER CONVERGENCE', async () => {
    const projectRoot = makeTempProject();
    let releaseMainCard: () => void = () => {};
    let releaseRetryCards: () => void = () => {};
    const retryCardGate = new Promise<void>((resolve) => {
      releaseRetryCards = resolve;
    });
    const retryCallCounts = new Map<string, number>();
    let divOkCalls = 0;
    let synthesisCallCount = 0;
    let capturedSynthesisPrompt = '';
    let resolveBothRetriesStarted: () => void = () => {};
    const bothRetriesStarted = new Promise<void>((resolve) => {
      resolveBothRetriesStarted = resolve;
    });
    let retriesStartedCount = 0;

    const mainCardStarted = new Promise<void>((resolveMainStarted) => {
      setDeepInquiryModelDriverForTests({
        supportsVisionForRole: () => false,
        async complete(input: InquiryModelCallInput): Promise<InquiryModelCallResult> {
          if (input.role === 'coordinator' && input.systemPrompt.includes('subtasks')) {
            return {
              text: JSON.stringify({
                subtasks: [
                  {
                    title: '主推演主卡',
                    question: '评估主线骨架',
                    sisterId: 'rule-architect',
                    sisterPersona: '规则推演师',
                  },
                ],
              }),
              inputTokens: 40,
              outputTokens: 40,
              totalTokens: 80,
              modelLabel: 'mock:coord',
              supportsVision: false,
            };
          }
          if (input.role === 'research') {
            const cid = input.traceContext?.cardId ?? 'unknown';
            if (cid === 'c-div-ok') {
              divOkCalls += 1;
            }
            if (cid === 'c-sib-err' || cid === 'c-div-err') {
              retryCallCounts.set(cid, (retryCallCounts.get(cid) ?? 0) + 1);
              retriesStartedCount += 1;
              if (retriesStartedCount >= 2) resolveBothRetriesStarted();
              await retryCardGate;
              const marker =
                cid === 'c-sib-err' ? 'LIVE_RETRY_SIB_EVIDENCE' : 'LIVE_RETRY_DIV_EVIDENCE';
              return {
                text: `### ${cid} 重试完成\n关键实证：${marker}`,
                inputTokens: 40,
                outputTokens: 40,
                totalTokens: 80,
                modelLabel: 'mock:research-retry',
                supportsVision: false,
              };
            }
            resolveMainStarted();
            await new Promise<void>((r) => {
              releaseMainCard = r;
            });
            return {
              text: '### 主节点实证完成\n主线推进完毕。',
              inputTokens: 40,
              outputTokens: 40,
              totalTokens: 80,
              modelLabel: 'mock:research-main',
              supportsVision: false,
            };
          }
          if (input.role === 'review') {
            return {
              text: JSON.stringify({ contradictions: [] }),
              inputTokens: 30,
              outputTokens: 20,
              totalTokens: 50,
              modelLabel: 'mock:review',
              supportsVision: false,
            };
          }
          if (input.systemPrompt.includes('divergence') || input.systemPrompt.includes('options')) {
            return {
              text: JSON.stringify({ gaps: [], possibilities: [], options: [] }),
              inputTokens: 30,
              outputTokens: 20,
              totalTokens: 50,
              modelLabel: 'mock:div',
              supportsVision: false,
            };
          }
          synthesisCallCount += 1;
          capturedSynthesisPrompt += `\n${input.userPrompt}`;
          return {
            text: '## 终稿综合结论\n已汇合全部重试卡片实证。',
            inputTokens: 40,
            outputTokens: 40,
            totalTokens: 80,
            modelLabel: 'mock:synth',
            supportsVision: false,
          };
        },
      });
    });

    const created = await createInquiryRun({
      projectPath: projectRoot,
      rootQuestion: '验证 live retry-card 零双派发与终态前排空',
      scalePreset: 'light',
      depth: 2,
      sisterParallel: 2,
    });
    expect(created.ok).toBe(true);
    const runId = created.run!.runId;
    await mainCardStarted;

    const store = getDeepInquiryStore(projectRoot);
    const summary = store.getRunSummary(runId)!;
    const rootNodeId = store.listNodes(runId)[0]!.nodeId;
    const nowMs = Date.now();

    // Seed two downstream nodes that the live DAG loop will schedule right after root finishes:
    // 1) `node-sib` at `executing` (exercises recursiveDagEngine.ts pending card filter)
    // 2) `node-div` at `diverging` with 1 sealed card + 1 error card (exercises dagNodeRecoveryCatchup.ts filter)
    store.upsertNode({
      nodeId: 'node-sib',
      runId,
      kind: 'card_pack',
      nodeKind: 'possibility',
      parentNodeIds: [rootNodeId],
      depth: 1,
      realDepth: 1,
      title: '待执行分支节点',
      question: '检验主循环 pending 过滤',
      status: 'pending',
      lifecycleState: 'executing',
      coverageStatus: 'gap',
      coveredByCardIds: [],
      updatedAtMs: nowMs,
    });
    store.upsertCard(
      {
        cardId: 'c-sib-err',
        runId,
        nodeId: 'node-sib',
        sisterId: 'sib-expert',
        sisterPersona: '分支专家',
        question: '核对分支线索',
        status: 'error',
        errorReason: 'cli-acp-stream-idle-timeout:post-text:120000ms',
        updatedAtMs: nowMs,
      },
      2,
    );

    store.upsertNode({
      nodeId: 'node-div',
      runId,
      kind: 'card_pack',
      nodeKind: 'possibility',
      parentNodeIds: [rootNodeId],
      depth: 1,
      realDepth: 1,
      title: '已推进发散节点',
      question: '检验 catchup pending 过滤',
      status: 'pending',
      lifecycleState: 'diverging',
      coverageStatus: 'verified',
      coveredByCardIds: ['c-div-ok'],
      updatedAtMs: nowMs,
    });
    const sealedDivOk = sealCardDeliveryOnDisk({
      projectPath: projectRoot,
      artifactDirRelPath: summary.artifactDirRelPath,
      cardId: 'c-div-ok',
      markdown: '### 已封存发散证据\n无需重跑。',
    });
    store.upsertCard(
      {
        cardId: 'c-div-ok',
        runId,
        nodeId: 'node-div',
        sisterId: 'div-ok-expert',
        sisterPersona: '已封存发散专家',
        question: '已完成取证',
        status: 'completed',
        deliveryRelPath: sealedDivOk.deliveryRelPath,
        deliverySha256: sealedDivOk.deliverySha256,
        deliveryBytes: sealedDivOk.deliveryBytes,
        summaryExcerpt: '已封存证据',
        updatedAtMs: nowMs,
      },
      3,
    );
    store.upsertCard(
      {
        cardId: 'c-div-err',
        runId,
        nodeId: 'node-div',
        sisterId: 'div-err-expert',
        sisterPersona: '补跑发散专家',
        question: '补跑发散缺口',
        status: 'error',
        errorReason: 'cli-acp-stream-idle-timeout:post-text:120000ms',
        updatedAtMs: nowMs,
      },
      4,
    );

    // Trigger two concurrent live retry-card calls (for node-sib and node-div) while root is actively running
    const [liveRetrySib, liveRetryDiv] = await Promise.all([
      controlInquiryRun({
        projectPath: projectRoot,
        runId,
        action: 'retry-card',
        cardId: 'c-sib-err',
      }),
      controlInquiryRun({
        projectPath: projectRoot,
        runId,
        action: 'retry-card',
        cardId: 'c-div-err',
      }),
    ]);
    expect(liveRetrySib.ok).toBe(true);
    expect(liveRetryDiv.ok).toBe(true);
    expect(isCardRetryActive(projectRoot, runId, 'c-sib-err')).toBe(true);
    expect(isCardRetryActive(projectRoot, runId, 'c-div-err')).toBe(true);
    await bothRetriesStarted;

    // Release main card -> main DAG visits node-sib & node-div and reaches POST-FRONTIER CONVERGENCE
    releaseMainCard();
    await new Promise((r) => setTimeout(r, 140));

    // Zero double-dispatch & convergence MUST remain blocked waiting for in-flight retry cards!
    expect(retryCallCounts.get('c-sib-err')).toBe(1);
    expect(retryCallCounts.get('c-div-err')).toBe(1);
    expect(divOkCalls).toBe(0);
    expect(synthesisCallCount).toBe(0);
    expect(store.getRunSummary(runId)?.status).toBe('running');

    // Release retry cards -> convergence drains them and embeds both markers into final synthesis prompt
    releaseRetryCards();
    const settled = await waitForInquiryRunIdle(projectRoot, runId);
    expect(settled.run?.status).toBe('completed');
    expect(settled.run?.failedCardsCount).toBe(0);
    expect(retryCallCounts.get('c-sib-err')).toBe(1);
    expect(retryCallCounts.get('c-div-err')).toBe(1);
    expect(divOkCalls).toBe(0);
    expect(synthesisCallCount).toBeGreaterThan(0);
    expect(capturedSynthesisPrompt).toContain('LIVE_RETRY_SIB_EVIDENCE');
    expect(capturedSynthesisPrompt).toContain('LIVE_RETRY_DIV_EVIDENCE');
    expect(hasActiveInquiryRuns(projectRoot)).toBe(false);
  });

  it('P1-2-race: !live in-flight retry-card drains before update-budget, update-limits, force-finalize, and submitInquiryAuthorDecision auto-launch', async () => {
    const scenarios: Array<{
      readonly name: string;
      readonly runStatus: 'partial' | 'paused' | 'awaiting-author';
      readonly trigger: (projectRoot: string, runId: string, nodeId: string) => Promise<unknown>;
    }> = [
      {
        name: 'update-budget',
        runStatus: 'partial',
        trigger: (projectRoot, runId) =>
          controlInquiryRun({
            projectPath: projectRoot,
            runId,
            action: 'update-budget',
            addTokensDelta: 5_000,
          }),
      },
      {
        name: 'update-limits',
        runStatus: 'partial',
        trigger: (projectRoot, runId) =>
          controlInquiryRun({
            projectPath: projectRoot,
            runId,
            action: 'update-limits',
            limitsPatch: { maxNodes: 80 },
          }),
      },
      {
        name: 'force-finalize',
        runStatus: 'paused',
        trigger: (projectRoot, runId) =>
          controlInquiryRun({
            projectPath: projectRoot,
            runId,
            action: 'force-finalize',
          }),
      },
      {
        name: 'submitInquiryAuthorDecision',
        runStatus: 'awaiting-author',
        trigger: (projectRoot, runId) =>
          submitInquiryAuthorDecision({
            projectPath: projectRoot,
            runId,
            selectedOptionIds: ['opt-1'],
            authorNote: '采纳方案一',
          }),
      },
    ];

    for (const sc of scenarios) {
      const projectRoot = makeTempProject();
      const store = getDeepInquiryStore(projectRoot);
      const runId = `inq-p12-${sc.name}`;
      const nodeId = `node-root-${sc.name}`;
      const retryCardId = `c-err-${sc.name}`;
      const nowMs = Date.now();
      const dirInfo = buildWorkspaceArtifactRelDir('research', sc.name, runId, nowMs);

      store.insertRun({
        summary: {
          runId,
          projectPath: projectRoot,
          slug: dirInfo.slug,
          mode: 'research',
          title: `测试 ${sc.name} 排空竞态`,
          rootQuestion: `测试 ${sc.name} 排空竞态`,
          genrePreset: 'worldbuilding-progressive',
          scalePreset: 'light',
          status: sc.runStatus,
          currentPhase: 'cards',
          dualLoopRound: 0,
          activeSistersCount: 0,
          unreadResults: 0,
          failedCardsCount: 1,
          pendingAuthorDecisionCount: sc.runStatus === 'awaiting-author' ? 1 : 0,
          unlimitedCeiling: false,
          softCeilingTokens: 10_000,
          tokensSettled: 1_000,
          leaseHealth: 'healthy',
          artifactDirRelPath: dirInfo.artifactDirRelPath,
          ratingTrack: 'all_ages',
          createdAtMs: nowMs,
          updatedAtMs: nowMs,
        },
        config: {
          depth: 1,
          sisterParallel: 2,
          materialDocIds: [],
          budget: { unlimitedCeiling: false, softCeilingTokens: 10_000 },
          roleModels: {},
          ratingTrack: 'all_ages',
          enableWebResearch: false,
        },
      });
      store.upsertNode({
        nodeId,
        runId,
        kind: 'card_pack',
        nodeKind: 'root',
        depth: 0,
        realDepth: 0,
        title: '根节点',
        question: `测试 ${sc.name}`,
        status: sc.runStatus === 'awaiting-author' ? 'blocked' : 'pending',
        lifecycleState:
          sc.runStatus === 'awaiting-author'
            ? 'awaiting_author'
            : sc.runStatus === 'partial'
              ? 'partial'
              : 'deciding',
        ...(sc.runStatus === 'awaiting-author'
          ? {
              suspendedFromState: 'deciding' as const,
              pendingAuthorPrompt: {
                kind: 'divergence' as const,
                summary: '请选择路线',
                options: [{ optionId: 'opt-1', label: '方案一', summary: '主方案' }],
              },
            }
          : {}),
        coverageStatus: 'verified',
        coveredByCardIds: ['c-ok-seed'],
        updatedAtMs: nowMs,
      });
      if (sc.runStatus === 'awaiting-author') {
        store.replaceDivergenceOptions(runId, [
          {
            optionId: 'opt-1',
            title: '方案一',
            summary: '主方案',
            pros: ['稳定'],
            cons: [],
            recommended: true,
          },
        ]);
      }
      const okSeed = sealCardDeliveryOnDisk({
        projectPath: projectRoot,
        artifactDirRelPath: dirInfo.artifactDirRelPath,
        cardId: 'c-ok-seed',
        markdown: '### 已完成取证\n基线实证。',
      });
      store.upsertCard(
        {
          cardId: 'c-ok-seed',
          runId,
          nodeId,
          sisterId: 'ok-expert',
          sisterPersona: '已完成专家',
          question: '已完成取证',
          status: 'completed',
          deliveryRelPath: okSeed.deliveryRelPath,
          deliverySha256: okSeed.deliverySha256,
          deliveryBytes: okSeed.deliveryBytes,
          summaryExcerpt: '已完成取证',
          updatedAtMs: nowMs,
        },
        1,
      );
      store.upsertCard(
        {
          cardId: retryCardId,
          runId,
          nodeId,
          sisterId: 'retry-expert',
          sisterPersona: '待重试专家',
          question: '补齐失败取证',
          status: 'error',
          errorReason: 'socket hang up',
          updatedAtMs: nowMs,
        },
        2,
      );

      const timeline: string[] = [];
      let releaseRetry: () => void = () => {};
      let resolveRetryEntered: () => void = () => {};
      const retryEntered = new Promise<void>((r) => {
        resolveRetryEntered = r;
      });
      const retryGate = new Promise<void>((r) => {
        releaseRetry = r;
      });

      setDeepInquiryModelDriverForTests({
        supportsVisionForRole: () => false,
        async complete(input: InquiryModelCallInput): Promise<InquiryModelCallResult> {
          if (input.role === 'research' && input.traceContext?.cardId === retryCardId) {
            timeline.push('retry-start');
            resolveRetryEntered();
            await retryGate;
            timeline.push('retry-done');
            return {
              text: '### 单卡重试完成\n补齐实证。',
              inputTokens: 150,
              outputTokens: 100,
              totalTokens: 250,
              modelLabel: 'mock:retry',
              supportsVision: false,
            };
          }
          timeline.push('main-loop-start');
          if (input.role === 'review') {
            return {
              text: JSON.stringify({ contradictions: [] }),
              inputTokens: 30,
              outputTokens: 20,
              totalTokens: 50,
              modelLabel: 'mock:review',
              supportsVision: false,
            };
          }
          if (input.systemPrompt.includes('divergence') || input.systemPrompt.includes('options')) {
            return {
              text: JSON.stringify({ gaps: [], possibilities: [], options: [] }),
              inputTokens: 30,
              outputTokens: 20,
              totalTokens: 50,
              modelLabel: 'mock:div',
              supportsVision: false,
            };
          }
          return {
            text: '## 终稿报告\n收束完成。',
            inputTokens: 40,
            outputTokens: 40,
            totalTokens: 80,
            modelLabel: 'mock:synth',
            supportsVision: false,
          };
        },
      });

      const retryRes = await controlInquiryRun({
        projectPath: projectRoot,
        runId,
        action: 'retry-card',
        cardId: retryCardId,
      });
      expect(retryRes.ok).toBe(true);
      await retryEntered;

      // Invoke the !live auto-launch entry while retry-card is STILL in flight
      let triggerResolved = false;
      const triggerPromise = sc.trigger(projectRoot, runId, nodeId).then((res) => {
        triggerResolved = true;
        return res;
      });
      await new Promise((r) => setTimeout(r, 80));

      // Trigger MUST wait for in-flight retry-card to drain; main loop MUST NOT overlap!
      expect(triggerResolved).toBe(false);
      expect(timeline).toEqual(['retry-start']);

      releaseRetry();
      await triggerPromise;
      const settled = await waitForInquiryRunIdle(projectRoot, runId);

      // Strict ordering: retry-done ALWAYS precedes main-loop-start, and tokensSettled includes retry's 250 tokens
      const retryDoneIdx = timeline.indexOf('retry-done');
      const mainStartIdx = timeline.indexOf('main-loop-start');
      expect(retryDoneIdx).toBeGreaterThanOrEqual(0);
      expect(mainStartIdx).toBeGreaterThan(retryDoneIdx);
      expect(settled.run?.status).toBe('completed');
      expect(settled.run?.failedCardsCount).toBe(0);
      expect(settled.run?.tokensSettled).toBeGreaterThanOrEqual(1_250);
      expect(hasActiveInquiryRuns(projectRoot)).toBe(false);
    }
  });
});
