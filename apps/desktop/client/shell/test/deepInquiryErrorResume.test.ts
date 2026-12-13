import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import type { RuntimeIncidentInput } from '@closure/shared-contracts';

const mockUserDataDir = mkdtempSync(path.join(tmpdir(), 'closure-di-err-resume-ud-'));

vi.mock('electron', () => ({
  app: {
    getPath: (name: string) => (name === 'userData' ? mockUserDataDir : tmpdir()),
    isPackaged: false,
  },
}));

vi.mock('../main/ipc/configIpc', () => ({
  readModelConfigFromDisk: () => ({ keys: [], defaultModel: undefined }),
}));

vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveModel: vi.fn(),
  handleGenerateText: vi.fn(),
  handleGenerateTextStream: vi.fn(),
}));

vi.mock('../main/db/projectRepository', () => ({
  getProject: () => null,
  listProjects: () => [],
}));

import { allowPath, revokePath } from '../main/ipc/pathGuard';
import {
  clearRuntimeIncidentListenersForTests,
  registerRuntimeIncidentListener,
} from '../main/observability/incidentSink';
import { getSharedRuntimeIncidentCoordinator } from '../main/observability/runtimeIncidentCoordinator';
import { getRuntimeIncidentInbox } from '../main/observability/runtimeIncidentInbox';
import {
  cleanupShadowBranchWorkspace,
  resolveShadowWorkspaceContext,
} from '../main/runtime/deepInquiry/branchShadowWorkspace';
import {
  controlInquiryRun,
  createInquiryRun,
  waitForInquiryRunIdle,
} from '../main/runtime/deepInquiry/inquiryGraphV20';
import {
  classifyDeepInquiryErrorCategory,
  isRecoverableDeepInquiryError,
  reportDeepInquiryBranchWriterFailure,
  reportDeepInquiryFailureIncident,
  reportDeepInquiryPartialRunFailure,
  reportDeepReadingModelFailureIfHard,
  shouldPreserveShadowWorkspaceOnError,
} from '../main/runtime/deepInquiry/inquiryRecoveryHelpers';
import { setDeepInquiryModelDriverForTests } from '../main/runtime/deepInquiry/modelDriver';
import { listInterruptedDeepWorkForProject } from '../main/runtime/deepInquiry/resumabilityBridge';
import {
  closeAllDeepInquiryStores,
  closeDeepInquiryStore,
  getDeepInquiryStore,
} from '../main/runtime/deepInquiry/sqliteStore';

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
});
