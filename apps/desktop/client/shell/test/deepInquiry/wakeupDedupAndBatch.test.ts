import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

interface CapturedLeaderNotifyCall {
  readonly sessionId: string;
  readonly payload: {
    readonly kind: string;
    readonly dedupeKey: string;
    readonly userContent: string;
    readonly notifyMode?: 'wake' | 'digest_queue';
    readonly milestone?: {
      readonly runId: string;
      readonly eventKind: string;
      readonly nodeId?: string;
      readonly revision: number;
      readonly dedupeKey: string;
    };
    readonly logMeta?: Record<string, unknown>;
  };
}

const rawLeaderCalls: CapturedLeaderNotifyCall[] = [];
const resetGateSpy = vi.fn(() => 1);

const notifyLeaderEventSpy = vi.fn(
  async (sessionId: string, payload: CapturedLeaderNotifyCall['payload']): Promise<boolean> => {
    rawLeaderCalls.push({ sessionId, payload });
    return true;
  },
);

vi.mock('../../main/ipc/agentIpc/runLeaseRegistry', () => ({
  getAgentRuntime: () => ({
    notifyLeaderEvent: notifyLeaderEventSpy,
    resetAwaitingAuthorWakeGate: resetGateSpy,
  }),
}));

vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => ({ keys: [], defaultModel: undefined }),
}));

vi.mock('../../main/ipc/modelGatewayIpc', () => ({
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
import { createEmptyProjectDocument, saveProject } from '../../main/sync';
import {
  DynamicRequestLeaseTracker,
  setDeepInquiryModelDriverForTests,
  type InquiryModelCallInput,
  type InquiryModelCallResult,
  type InquiryModelDriver,
} from '@closure/creative-domains/runtime/deepInquiry/modelDriver';
import {
  executeRecursiveInquiryDagLoop,
  resetAwaitingAuthorWakeGateViaRuntime,
} from '../../main/runtime/deepInquiry/recursiveDagEngine';
import {
  submitLeaderDecision,
  waitForInquiryRunIdle,
} from '../../main/runtime/deepInquiry/inquiryGraphV20';
import {
  currentRunPhaseObserver,
  runWithRunPhaseObserver,
} from '@closure/shell-core/model/runPhaseContext';
import { shouldDowngradeContradictionCriticalToDigest } from '@closure/creative-domains/runtime/deepInquiry/awaitingAuthorNotifyHelpers';
import {
  closeAllDeepInquiryStores,
  getDeepInquiryStore,
} from '@closure/creative-domains/runtime/deepInquiry/sqliteStore';

const tempDirs: string[] = [];

function makeTempProject(prefix = 'closure-di-dedup-'): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  allowPath(dir);
  tempDirs.push(dir);
  const doc = createEmptyProjectDocument('觉醒去重测试书');
  saveProject(dir, doc);
  return dir;
}

function mockRes(text: string, tokens = 100): InquiryModelCallResult {
  return {
    text,
    inputTokens: 50,
    outputTokens: 50,
    totalTokens: tokens,
    modelLabel: 'mock:di-dedup',
    supportsVision: false,
  };
}

function seedRun(input: {
  readonly projectRoot: string;
  readonly runId: string;
  readonly sourceSessionId: string;
  readonly title: string;
  readonly parallelNodes?: number;
}) {
  const store = getDeepInquiryStore(input.projectRoot);
  const now = Date.now();
  store.insertRun({
    summary: {
      runId: input.runId,
      projectPath: input.projectRoot,
      slug: input.runId,
      mode: 'research',
      title: input.title,
      rootQuestion: input.title,
      genrePreset: 'worldbuilding-progressive',
      scalePreset: 'standard',
      status: 'running',
      currentPhase: 'plan',
      dualLoopRound: 0,
      activeSistersCount: 0,
      unreadResults: 0,
      pendingAuthorDecisionCount: 0,
      tokensSettled: 0,
      unlimitedCeiling: true,
      leaseHealth: 'healthy',
      artifactDirRelPath: `${WORKSPACE_DIRECTORY_NAME}/deep-inquiry/${input.runId}`,
      sourceSessionId: input.sourceSessionId,
      createdAtMs: now,
      updatedAtMs: now,
    },
    config: {
      depth: 2,
      sisterParallel: 1,
      materialDocIds: [],
      sourceSessionId: input.sourceSessionId,
      budget: { unlimitedCeiling: true },
      roleModels: {},
      runtimeLimits: {
        maxDepth: 2,
        maxNodes: 8,
        parallelNodes: input.parallelNodes ?? 2,
        sisterParallel: 1,
        cardsPerNode: 1,
        maxFollowups: 0,
        maxRevisions: 0,
        executionMode: 'autonomous',
      },
    },
  });
  return store;
}

function makeLoopCtx(input: {
  readonly projectRoot: string;
  readonly runId: string;
  readonly driver: InquiryModelDriver;
}) {
  const store = getDeepInquiryStore(input.projectRoot);
  return {
    projectRoot: input.projectRoot,
    runId: input.runId,
    store,
    driver: input.driver,
    leaseTracker: new DynamicRequestLeaseTracker({ unlimitedCeiling: true }),
    abortSignal: new AbortController().signal,
    isSuperseded: () => false,
    shouldHalt: () => null,
    applyHaltState: () => {},
    isSettleAfterCurrentRound: () => false,
    isPauseRequested: () => false,
    releaseActiveController: () => {},
    planAlreadyApproved: true,
  };
}

afterEach(() => {
  rawLeaderCalls.length = 0;
  notifyLeaderEventSpy.mockClear();
  resetGateSpy.mockClear();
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
      /* ignore Windows temp cleanup race */
    }
  }
});

describe('Deep Inquiry wakeup dedup & batch awaiting-author notification (Layers 1 & 3)', () => {
  it('(a) locked_canon single-node suspend produces only 1 wake (downgrades paired contradiction_critical to digest_queue)', async () => {
    const projectRoot = makeTempProject('closure-di-locked-single-');
    const runId = 'inq-locked-canon-single-wake';
    const sessionId = 'leader-sess-locked';
    seedRun({
      projectRoot,
      runId,
      sourceSessionId: sessionId,
      title: '锁定设定安检门单次唤醒验证',
    });

    const driver: InquiryModelDriver = {
      supportsVisionForRole: () => false,
      async complete(input: InquiryModelCallInput): Promise<InquiryModelCallResult> {
        if (input.role === 'coordinator') {
          return mockRes(
            JSON.stringify({
              subtasks: [
                {
                  title: '核查核心算力架构',
                  question: '异步联邦算力网是否触碰已锁定主设定？',
                  sisterId: 'rule-architect',
                  sisterPersona: '规则推演师',
                },
              ],
            }),
          );
        }
        if (input.role === 'research') {
          return mockRes('### 调查定稿\n- 检出潜在设定触碰。');
        }
        return mockRes(
          JSON.stringify({
            contradictions: [
              {
                category: 'fact_error',
                severity: 'high',
                title: '触及已锁定世界观算力上限',
                claimA: { text: '主设定锁定人类掌舵比例', sourceRef: 'canon' },
                claimB: { text: '支线提议算力自治', sourceRef: 'card-1' },
                recommendedDisposition: 'escalate_to_author',
                touchesLockedCanon: true,
                lockedFieldKeys: ['world.power_system'],
              },
            ],
          }),
        );
      },
    };
    setDeepInquiryModelDriverForTests(driver);

    await executeRecursiveInquiryDagLoop(makeLoopCtx({ projectRoot, runId, driver }));

    const wakeCalls = rawLeaderCalls.filter((c) => (c.payload.notifyMode ?? 'wake') === 'wake');
    const digestContradictions = rawLeaderCalls.filter(
      (c) =>
        c.payload.milestone?.eventKind === 'contradiction_critical' &&
        c.payload.notifyMode === 'digest_queue',
    );
    expect(wakeCalls).toHaveLength(1);
    expect(wakeCalls[0]!.payload.milestone?.eventKind).toBe('awaiting_author_focus');
    expect(digestContradictions).toHaveLength(1);
    expect(
      rawLeaderCalls.filter(
        (c) =>
          c.payload.milestone?.eventKind === 'contradiction_critical' &&
          (c.payload.notifyMode ?? 'wake') === 'wake',
      ),
    ).toHaveLength(0);
  });

  it('keeps contradiction_critical as wake when node will NOT immediately suspend (e.g. revision cards will run)', () => {
    expect(
      shouldDowngradeContradictionCriticalToDigest({
        touchedLockedCanonCount: 1,
        hasCanonicalRuling: false,
        unresolvedEscalationCount: 0,
        willRunRevisionCards: false,
      }),
    ).toBe(true);
    expect(
      shouldDowngradeContradictionCriticalToDigest({
        touchedLockedCanonCount: 0,
        hasCanonicalRuling: false,
        unresolvedEscalationCount: 2,
        willRunRevisionCards: false,
      }),
    ).toBe(true);
    expect(
      shouldDowngradeContradictionCriticalToDigest({
        touchedLockedCanonCount: 0,
        hasCanonicalRuling: false,
        unresolvedEscalationCount: 2,
        willRunRevisionCards: true,
      }),
    ).toBe(false);
  });

  it('batches multiple awaiting_author nodes into 1 single wakeup in _reconcile and Case 2 convergence', async () => {
    const projectRoot = makeTempProject('closure-di-batch-await-');
    const runId = 'inq-multi-awaiting-batch';
    const sessionId = 'leader-sess-batch';
    const store = seedRun({
      projectRoot,
      runId,
      sourceSessionId: sessionId,
      title: '多待拍板节点批量汇总通知验证',
    });

    const now = Date.now();
    store.upsertNode(
      {
        nodeId: 'node-root-done',
        runId,
        kind: 'plan',
        depth: 0,
        realDepth: 0,
        nodeKind: 'root',
        lifecycleState: 'completed',
        status: 'completed',
        title: '根节点已完成',
        question: '根问题',
        coveredByCardIds: [],
        coverageStatus: 'verified',
        parentNodeIds: [],
        blockedByNodeIds: [],
        updatedAtMs: now - 3000,
      },
      0,
    );
    for (const [idx, title] of [
      '安检门一：算力网',
      '安检门二：日常互嵌',
      '安检门三：殖民法',
    ].entries()) {
      store.upsertNode(
        {
          nodeId: `node-await-${idx + 1}`,
          runId,
          kind: 'fork_branch',
          depth: 1,
          realDepth: 1,
          nodeKind: 'possibility',
          lifecycleState: 'awaiting_author',
          status: 'blocked',
          title,
          question: `${title} 细节`,
          pendingAuthorPrompt: {
            kind: 'locked_canon',
            summary: `${title} 触及锁定设定域`,
            createdAtMs: now - 1000 + idx,
          },
          coveredByCardIds: [],
          coverageStatus: 'gap',
          parentNodeIds: ['node-root-done'],
          blockedByNodeIds: [],
          updatedAtMs: now - 1000 + idx,
        },
        idx + 1,
      );
    }

    const driver: InquiryModelDriver = {
      supportsVisionForRole: () => false,
      async complete(): Promise<InquiryModelCallResult> {
        return mockRes('{}');
      },
    };
    setDeepInquiryModelDriverForTests(driver);

    // Enters Case 2 directly (e.g. post-restart convergence with 3 pre-existing awaiting nodes)
    await executeRecursiveInquiryDagLoop(makeLoopCtx({ projectRoot, runId, driver }));

    const wakeCalls = rawLeaderCalls.filter(
      (c) => c.payload.milestone?.eventKind === 'awaiting_author_focus',
    );
    expect(wakeCalls).toHaveLength(1);
    expect(wakeCalls[0]!.payload.dedupeKey).toContain(':batch-3-');
    expect(wakeCalls[0]!.payload.userContent).toContain('node-await-1');
    expect(wakeCalls[0]!.payload.userContent).toContain('node-await-2');
    expect(wakeCalls[0]!.payload.userContent).toContain('node-await-3');
  });

  it('resetAwaitingAuthorWakeGateViaRuntime forwards deep_inquiry_decide reset to agent runtime', async () => {
    await resetAwaitingAuthorWakeGateViaRuntime('inq-reset-1', 'deep_inquiry_decide');
    expect(resetGateSpy).toHaveBeenCalledWith({
      runId: 'inq-reset-1',
      reason: 'deep_inquiry_decide',
    });
  });

  it('direct UI submitLeaderDecision resets awaiting-author wake gate BEFORE background runner starts and isolates runPhaseObserver ALS', async () => {
    const projectRoot = makeTempProject('closure-di-ui-decide-als-');
    const runId = 'inq-ui-decide-als';
    const sessionId = 'leader-sess-ui-decide';
    const store = seedRun({
      projectRoot,
      runId,
      sourceSessionId: sessionId,
      title: 'UI 直接裁决清门与后台 ALS 隔离测试',
    });

    const now = Date.now();
    store.updateRun(runId, {
      status: 'awaiting-author',
      pendingAuthorDecisionCount: 1,
      updatedAtMs: now - 1000,
    });
    store.upsertNode(
      {
        nodeId: 'node-root-ui-decide',
        runId,
        kind: 'plan',
        depth: 0,
        realDepth: 0,
        nodeKind: 'root',
        lifecycleState: 'awaiting_author',
        status: 'blocked',
        title: '待作者 UI 拍板根节点',
        question: '是否采用方案 A？',
        pendingAuthorPrompt: {
          kind: 'locked_canon',
          summary: '触及锁定设定域',
          createdAtMs: now - 1000,
        },
        coveredByCardIds: [],
        coverageStatus: 'gap',
        parentNodeIds: [],
        blockedByNodeIds: [],
        updatedAtMs: now - 1000,
      },
      0,
    );

    const callOrder: string[] = [];
    let observedRunPhaseInsideBg: unknown = 'not-checked';
    resetGateSpy.mockImplementationOnce(() => {
      callOrder.push('reset_gate');
      return 1;
    });

    const driver: InquiryModelDriver = {
      supportsVisionForRole: () => false,
      async complete(input: InquiryModelCallInput): Promise<InquiryModelCallResult> {
        if (callOrder.length === 1 || !callOrder.includes('bg_driver')) {
          callOrder.push('bg_driver');
          observedRunPhaseInsideBg = currentRunPhaseObserver();
        }
        if (input.role === 'coordinator') {
          return mockRes(
            JSON.stringify({
              subtasks: [
                {
                  title: '复核方案 A',
                  question: '验证方案 A 落地边界',
                  sisterId: 'rule-architect',
                  sisterPersona: '规则推演师',
                },
              ],
            }),
          );
        }
        if (input.role === 'research') {
          return mockRes('### 调查定稿\n- 已完成验证。');
        }
        if (input.role === 'review') {
          return mockRes(JSON.stringify({ contradictions: [] }));
        }
        if (input.role === 'synthesis') {
          return mockRes('### 终稿总结\n- 方案 A 已收敛。');
        }
        return mockRes(JSON.stringify({ gaps: [], possibilities: [], options: [] }));
      },
    };
    setDeepInquiryModelDriverForTests(driver);

    const mainSessionOnRunPhase = vi.fn();
    const res = await runWithRunPhaseObserver(
      { targetId: sessionId, onRunPhase: mainSessionOnRunPhase },
      () =>
        submitLeaderDecision({
          projectPath: projectRoot,
          runId,
          nodeId: 'node-root-ui-decide',
          action: 'approve',
          overrideNote: 'UI 面板直接同意方案 A',
        }),
    );

    expect(res.ok).toBe(true);
    await waitForInquiryRunIdle(projectRoot, runId);

    // Gate MUST be reset via submitLeaderDecision BEFORE background runner starts
    expect(resetGateSpy).toHaveBeenCalledWith({
      runId,
      reason: 'submit_leader_decision',
    });
    expect(callOrder[0]).toBe('reset_gate');
    expect(callOrder[1]).toBe('bg_driver');
    // Background Deep Inquiry runner MUST NOT inherit main session's runPhaseObserver ALS!
    expect(observedRunPhaseInsideBg).toBeUndefined();
    expect(mainSessionOnRunPhase).not.toHaveBeenCalled();
  });
});
