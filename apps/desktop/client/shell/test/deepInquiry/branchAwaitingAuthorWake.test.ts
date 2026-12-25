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

const notifiedBgTaskIds = new Set<string>();
const rawLeaderCalls: CapturedLeaderNotifyCall[] = [];
const deliveredLeaderCalls: CapturedLeaderNotifyCall[] = [];

const notifyLeaderEventSpy = vi.fn(
  async (sessionId: string, payload: CapturedLeaderNotifyCall['payload']): Promise<boolean> => {
    const entry: CapturedLeaderNotifyCall = { sessionId, payload };
    rawLeaderCalls.push(entry);
    const effectiveKey = payload.dedupeKey.trim();
    if (notifiedBgTaskIds.has(effectiveKey)) {
      return false;
    }
    notifiedBgTaskIds.add(effectiveKey);
    deliveredLeaderCalls.push(entry);
    return true;
  },
);

vi.mock('../../main/ipc/agentIpc/runLeaseRegistry', () => ({
  getAgentRuntime: () => ({
    notifyLeaderEvent: notifyLeaderEventSpy,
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
  buildAwaitingAuthorDedupeKey,
  executeRecursiveInquiryDagLoop,
} from '../../main/runtime/deepInquiry/recursiveDagEngine';
import {
  closeAllDeepInquiryStores,
  getDeepInquiryStore,
} from '@closure/creative-domains/runtime/deepInquiry/sqliteStore';

const tempDirs: string[] = [];

function makeTempProject(prefix = 'closure-di-branch-wake-'): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  allowPath(dir);
  tempDirs.push(dir);
  const doc = createEmptyProjectDocument('分支挂起即时唤醒测试书');
  saveProject(dir, doc);
  return dir;
}

function mockRes(text: string, tokens = 120): InquiryModelCallResult {
  return {
    text,
    inputTokens: Math.floor(tokens / 2),
    outputTokens: Math.ceil(tokens / 2),
    totalTokens: tokens,
    modelLabel: 'mock:di-wake',
    supportsVision: false,
  };
}

function createDeferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function seedRun(input: {
  readonly projectRoot: string;
  readonly runId: string;
  readonly sourceSessionId: string;
  readonly title: string;
  readonly rootQuestion: string;
  readonly planApproval?: boolean;
  readonly parallelNodes?: number;
  readonly maxDepth?: number;
  readonly maxNodes?: number;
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
      rootQuestion: input.rootQuestion,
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
      depth: input.maxDepth ?? 2,
      sisterParallel: 1,
      materialDocIds: [],
      sourceSessionId: input.sourceSessionId,
      budget: {
        unlimitedCeiling: true,
        ...(input.planApproval ? { planApproval: true } : {}),
      },
      roleModels: {},
      runtimeLimits: {
        maxDepth: input.maxDepth ?? 2,
        maxNodes: input.maxNodes ?? 8,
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
  readonly planAlreadyApproved?: boolean;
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
    planAlreadyApproved: input.planAlreadyApproved,
  };
}

afterEach(() => {
  notifiedBgTaskIds.clear();
  rawLeaderCalls.length = 0;
  deliveredLeaderCalls.length = 0;
  notifyLeaderEventSpy.mockClear();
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
});

describe('Deep Inquiry branch awaiting_author immediate wakeup & dedupe', () => {
  it('immediately wakes Leader with awaiting_author_focus while parallel L1 sibling is still running, and avoids double-send on Case 2 convergence', async () => {
    const projectRoot = makeTempProject('closure-di-wake-l1-');
    const runId = 'inq-l1-parallel-wake';
    const sessionId = 'leader-session-l1';
    const store = seedRun({
      projectRoot,
      runId,
      sourceSessionId: sessionId,
      title: '地球联合政府产能与制度推演',
      rootQuestion: '如何设计偏红高阶地球联合政府的工程经济与制度边界？',
      parallelNodes: 2,
      maxDepth: 2,
      maxNodes: 6,
    });

    const now = Date.now();
    store.upsertNode(
      {
        nodeId: 'node-root-l1',
        runId,
        kind: 'plan',
        depth: 0,
        realDepth: 0,
        nodeKind: 'root',
        lifecycleState: 'completed',
        status: 'completed',
        title: '根议题已完成',
        question: '根问题',
        coveredByCardIds: [],
        coverageStatus: 'verified',
        parentNodeIds: [],
        blockedByNodeIds: [],
        updatedAtMs: now - 2000,
      },
      0,
    );
    store.upsertNode(
      {
        nodeId: 'node-l1-suspend',
        runId,
        kind: 'fork_branch',
        depth: 1,
        realDepth: 1,
        nodeKind: 'possibility',
        lifecycleState: 'planning',
        status: 'pending',
        title: '工程经济链与同源制度代价',
        question: '工程经济链是否反推根前提重构？',
        coveredByCardIds: [],
        coverageStatus: 'gap',
        parentNodeIds: ['node-root-l1'],
        blockedByNodeIds: [],
        updatedAtMs: now - 1000,
      },
      1,
    );
    store.upsertNode(
      {
        nodeId: 'node-l1-sibling',
        runId,
        kind: 'fork_branch',
        depth: 1,
        realDepth: 1,
        nodeKind: 'possibility',
        lifecycleState: 'planning',
        status: 'pending',
        title: '外殖民航线与舰队后勤补给',
        question: '外殖民航线的补给瓶颈在哪里？',
        coveredByCardIds: [],
        coverageStatus: 'gap',
        parentNodeIds: ['node-root-l1'],
        blockedByNodeIds: [],
        updatedAtMs: now - 900,
      },
      2,
    );

    const siblingGate = createDeferred();
    const siblingStarted = createDeferred();
    let siblingFinished = false;

    const driver: InquiryModelDriver = {
      supportsVisionForRole: () => false,
      async complete(input: InquiryModelCallInput): Promise<InquiryModelCallResult> {
        const isSibling =
          input.traceContext?.nodeId === 'node-l1-sibling' ||
          input.userPrompt.includes('外殖民航线');
        if (isSibling && input.role === 'coordinator') {
          siblingStarted.resolve();
          await siblingGate.promise;
          return mockRes(
            JSON.stringify({
              subtasks: [
                {
                  title: '航线补给核查',
                  question: '外殖民补给线的燃料与时间成本',
                  sisterId: 'rule-architect',
                  sisterPersona: '规则推演师',
                },
              ],
            }),
          );
        }
        if (input.role === 'coordinator') {
          return mockRes(
            JSON.stringify({
              subtasks: [
                {
                  title: '产能引擎与制度代价',
                  question: '核查产能引擎的制度代价',
                  sisterId: 'rule-architect',
                  sisterPersona: '规则推演师',
                },
              ],
            }),
          );
        }
        if (input.role === 'research') {
          return mockRes('### 调查定稿\n- 核心证据与制度代价已核实并封存。');
        }
        if (input.role === 'review') {
          if (input.traceContext?.nodeId === 'node-l1-suspend') {
            return mockRes(
              JSON.stringify({
                contradictions: [],
                reframedQuestion: {
                  summary: '该支线制度代价动摇原始联合政府前提，需作者拍板定调',
                  proposedQuestion: '是否改按双轨联邦制重构工程经济链？',
                },
              }),
            );
          }
          return mockRes(JSON.stringify({ contradictions: [] }));
        }
        siblingFinished = true;
        return mockRes(JSON.stringify({ gaps: [], possibilities: [], options: [] }));
      },
    };
    setDeepInquiryModelDriverForTests(driver);

    const loopPromise = executeRecursiveInquiryDagLoop(
      makeLoopCtx({ projectRoot, runId, driver, planAlreadyApproved: true }),
    );

    await siblingStarted.promise;
    await vi.waitFor(
      () => {
        expect(deliveredLeaderCalls.length).toBe(1);
      },
      { timeout: 5000 },
    );

    // Crucial: Leader was woken IMMEDIATELY while sibling branch is still mid-flight & run is still `running`!
    expect(siblingFinished).toBe(false);
    expect(store.getRunSummary(runId)?.status).toBe('running');
    const suspendedNode = store.getNode('node-l1-suspend');
    expect(suspendedNode?.lifecycleState).toBe('awaiting_author');
    const expectedKey = buildAwaitingAuthorDedupeKey({
      runId,
      nodeId: 'node-l1-suspend',
      promptCreatedAtMs: suspendedNode?.pendingAuthorPrompt?.createdAtMs,
      fallbackUpdatedAtMs: suspendedNode?.updatedAtMs,
    });
    expect(deliveredLeaderCalls[0]).toMatchObject({
      sessionId,
      payload: {
        dedupeKey: expectedKey,
        notifyMode: 'wake',
        milestone: {
          runId,
          eventKind: 'awaiting_author_focus',
          nodeId: 'node-l1-suspend',
          dedupeKey: expectedKey,
        },
      },
    });
    expect(deliveredLeaderCalls[0]!.payload.userContent).toContain(
      '其他独立兄弟分支仍在后台并行推进',
    );
    expect(deliveredLeaderCalls[0]!.payload.userContent).toContain('deep_inquiry_decide');

    // Release sibling -> completes cleanly -> run parks at Case 2 without double-sending.
    siblingGate.resolve();
    await loopPromise;

    expect(siblingFinished).toBe(true);
    expect(store.getNode('node-l1-sibling')?.lifecycleState).toBe('completed');
    expect(store.getRunSummary(runId)?.status).toBe('awaiting-author');
    expect(
      rawLeaderCalls.filter((c) => c.payload.milestone?.eventKind === 'awaiting_author_focus'),
    ).toHaveLength(1);
    expect(
      deliveredLeaderCalls.filter(
        (c) => c.payload.milestone?.eventKind === 'awaiting_author_focus',
      ),
    ).toHaveLength(1);
  });

  it('deduplicates L0 single-node suspend -> Case 2 with identical prompt.createdAtMs key and preserves restart fallback wakeup', async () => {
    const projectRoot = makeTempProject('closure-di-wake-l0-');
    const runId = 'inq-l0-single-dedupe';
    const sessionId = 'leader-session-l0';
    const store = seedRun({
      projectRoot,
      runId,
      sourceSessionId: sessionId,
      title: '单节点 L0 计划审批',
      rootQuestion: '验证单节点挂起紧接进入 Case 2 不双发',
      planApproval: true,
    });

    const driver: InquiryModelDriver = {
      supportsVisionForRole: () => false,
      async complete(): Promise<InquiryModelCallResult> {
        return mockRes(
          JSON.stringify({
            subtasks: [
              {
                title: '核心前提初探',
                question: '拆解核心设定前提',
                sisterId: 'rule-architect',
                sisterPersona: '规则推演师',
              },
            ],
          }),
        );
      },
    };
    setDeepInquiryModelDriverForTests(driver);

    await executeRecursiveInquiryDagLoop(
      makeLoopCtx({ projectRoot, runId, driver, planAlreadyApproved: false }),
    );

    expect(store.getRunSummary(runId)?.status).toBe('awaiting-author');
    const rootNode = store.listNodes(runId).find((n) => n.lifecycleState === 'awaiting_author');
    expect(rootNode).toBeDefined();
    expect(rootNode?.pendingAuthorPrompt?.createdAtMs).toBeTypeOf('number');

    const expectedKey = buildAwaitingAuthorDedupeKey({
      runId,
      nodeId: rootNode!.nodeId,
      promptCreatedAtMs: rootNode!.pendingAuthorPrompt?.createdAtMs,
      fallbackUpdatedAtMs: rootNode!.updatedAtMs,
    });

    // Only 1 wakeup call across suspendThisBranch + immediate Case 2 convergence.
    expect(rawLeaderCalls).toHaveLength(1);
    expect(deliveredLeaderCalls).toHaveLength(1);
    expect(deliveredLeaderCalls[0]!.payload.dedupeKey).toBe(expectedKey);
    expect(deliveredLeaderCalls[0]!.payload.notifyMode).toBe('wake');
    expect(deliveredLeaderCalls[0]!.payload.milestone?.eventKind).toBe('awaiting_author_focus');

    // Re-entering Case 2 in the same process emits the exact same dedupeKey -> idempotently dropped by notifiedBgTaskIds.
    await executeRecursiveInquiryDagLoop(
      makeLoopCtx({ projectRoot, runId, driver, planAlreadyApproved: false }),
    );
    expect(rawLeaderCalls).toHaveLength(2);
    expect(rawLeaderCalls[1]!.payload.dedupeKey).toBe(expectedKey);
    expect(deliveredLeaderCalls).toHaveLength(1);

    // After process restart (fresh notifiedBgTaskIds), Case 2 still wakes Leader as fallback with the same key.
    notifiedBgTaskIds.clear();
    await executeRecursiveInquiryDagLoop(
      makeLoopCtx({ projectRoot, runId, driver, planAlreadyApproved: false }),
    );
    expect(deliveredLeaderCalls).toHaveLength(2);
    expect(deliveredLeaderCalls[1]!.payload.dedupeKey).toBe(expectedKey);
    expect(deliveredLeaderCalls[1]!.payload.notifyMode).toBe('wake');
  });

  it('generates a new dedupeKey and wakes Leader again when the same node re-suspends after deep_inquiry_decide while dualLoopRound stays 0', async () => {
    const projectRoot = makeTempProject('closure-di-wake-resuspend-');
    const runId = 'inq-same-node-resuspend';
    const sessionId = 'leader-session-resuspend';
    const store = seedRun({
      projectRoot,
      runId,
      sourceSessionId: sessionId,
      title: '同节点二次挂起防撞键测试',
      rootQuestion: '同一节点放行后再次触发作者拍板时 dualLoopRound 仍为 0',
      planApproval: true,
    });

    const driver: InquiryModelDriver = {
      supportsVisionForRole: () => false,
      async complete(input: InquiryModelCallInput): Promise<InquiryModelCallResult> {
        if (input.role === 'coordinator') {
          return mockRes(
            JSON.stringify({
              subtasks: [
                {
                  title: '核心冲突核查',
                  question: '核查阵营分裂的历史因果',
                  sisterId: 'rule-architect',
                  sisterPersona: '规则推演师',
                },
              ],
            }),
          );
        }
        if (input.role === 'research') {
          return mockRes('### 调查定稿\n- 已完成历史因果核查并封存。');
        }
        return mockRes(
          JSON.stringify({
            contradictions: [
              {
                category: 'dramatic_tension',
                severity: 'medium',
                title: '核心阵营分裂导火索口径分歧',
                claimA: { text: '主张制度性财政崩盘引发分裂', sourceRef: 'card-1' },
                claimB: { text: '主张外部殖民危机直接引爆分裂', sourceRef: 'card-1' },
                recommendedDisposition: 'escalate_to_author',
              },
            ],
          }),
        );
      },
    };
    setDeepInquiryModelDriverForTests(driver);

    // 1st suspension: level_approval during planning (dualLoopRound === 0)
    await executeRecursiveInquiryDagLoop(
      makeLoopCtx({ projectRoot, runId, driver, planAlreadyApproved: false }),
    );
    const firstNode = store.listNodes(runId).find((n) => n.lifecycleState === 'awaiting_author');
    expect(firstNode).toBeDefined();
    const firstPromptTs = firstNode!.pendingAuthorPrompt?.createdAtMs;
    expect(firstPromptTs).toBeTypeOf('number');
    expect(store.getRunSummary(runId)?.dualLoopRound).toBe(0);
    expect(deliveredLeaderCalls).toHaveLength(1);
    const firstKey = deliveredLeaderCalls[0]!.payload.dedupeKey;

    // Author resolves 1st suspension via deep_inquiry_decide backing store call
    const resolved = store.resolveBranchRuling(runId, {
      nodeId: firstNode!.nodeId,
      action: 'approve',
      overrideNote: '同意初稿计划，继续执行调查卡片',
    });
    expect(resolved.ok).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 10));

    // 2nd suspension on the EXACT SAME node: escalate_to_author in red-team disposing (dualLoopRound STILL 0!)
    await executeRecursiveInquiryDagLoop(
      makeLoopCtx({ projectRoot, runId, driver, planAlreadyApproved: true }),
    );
    const secondNode = store.getNode(firstNode!.nodeId);
    expect(secondNode?.lifecycleState).toBe('awaiting_author');
    expect(secondNode?.pendingAuthorPrompt?.kind).toBe('contradiction');
    const secondPromptTs = secondNode?.pendingAuthorPrompt?.createdAtMs;
    expect(secondPromptTs).toBeTypeOf('number');
    expect(secondPromptTs!).toBeGreaterThan(firstPromptTs!);
    expect(store.getRunSummary(runId)?.dualLoopRound).toBe(0);

    const expectedSecondKey = buildAwaitingAuthorDedupeKey({
      runId,
      nodeId: firstNode!.nodeId,
      promptCreatedAtMs: secondPromptTs,
      fallbackUpdatedAtMs: secondNode?.updatedAtMs,
    });
    expect(expectedSecondKey).not.toBe(firstKey);
    expect(deliveredLeaderCalls).toHaveLength(2);
    expect(deliveredLeaderCalls[1]!.payload.dedupeKey).toBe(expectedSecondKey);
    expect(deliveredLeaderCalls[1]!.payload.notifyMode).toBe('wake');
    expect(deliveredLeaderCalls[1]!.payload.milestone).toMatchObject({
      runId,
      eventKind: 'awaiting_author_focus',
      nodeId: firstNode!.nodeId,
      dedupeKey: expectedSecondKey,
    });
  });

  it('immediately wakes Leader for _reconcile suspended child branches without blocking runnable sibling children', async () => {
    const projectRoot = makeTempProject('closure-di-wake-reconcile-');
    const runId = 'inq-reconcile-wake';
    const sessionId = 'leader-session-reconcile';
    const store = seedRun({
      projectRoot,
      runId,
      sourceSessionId: sessionId,
      title: '跨层 reconcile 挂起即时唤醒测试',
      rootQuestion: '验证 reconcile 产生 awaiting_author 子节点时立即唤醒且不阻塞兄弟子节点',
      parallelNodes: 2,
      maxDepth: 2,
      maxNodes: 6,
    });

    const childSiblingStarted = createDeferred();
    const childSiblingGate = createDeferred();
    let childSiblingFinished = false;

    const driver: InquiryModelDriver = {
      supportsVisionForRole: () => false,
      async complete(input: InquiryModelCallInput): Promise<InquiryModelCallResult> {
        const isRoot = input.traceContext?.nodeId?.startsWith('node-root-');
        if (input.role === 'coordinator') {
          if (!isRoot) {
            childSiblingStarted.resolve();
            await childSiblingGate.promise;
          }
          return mockRes(
            JSON.stringify({
              subtasks: [
                {
                  title: isRoot ? '根议题初查' : '兄弟子节点调查',
                  question: isRoot ? '根问题基础证据' : '兄弟子节点具体问题',
                  sisterId: 'rule-architect',
                  sisterPersona: '规则推演师',
                },
              ],
            }),
          );
        }
        if (input.role === 'research') {
          return mockRes('### 调查定稿\n- 已完成封存调查。');
        }
        if (input.role === 'review') {
          return mockRes(JSON.stringify({ contradictions: [] }));
        }
        if (isRoot) {
          return mockRes(
            JSON.stringify({
              gaps: [],
              possibilities: [
                {
                  title: '颠覆前提的激进分支',
                  question: '是否推翻根问题重写设定？',
                  reframesRootQuestion: true,
                },
                {
                  title: '常规可并行推进分支',
                  question: '常规分支独立推演问题',
                },
              ],
              options: [],
            }),
          );
        }
        childSiblingFinished = true;
        return mockRes(JSON.stringify({ gaps: [], possibilities: [], options: [] }));
      },
    };
    setDeepInquiryModelDriverForTests(driver);

    const loopPromise = executeRecursiveInquiryDagLoop(
      makeLoopCtx({ projectRoot, runId, driver, planAlreadyApproved: true }),
    );

    await childSiblingStarted.promise;
    await vi.waitFor(
      () => {
        expect(
          deliveredLeaderCalls.filter(
            (c) => c.payload.milestone?.eventKind === 'awaiting_author_focus',
          ),
        ).toHaveLength(1);
      },
      { timeout: 5000 },
    );

    expect(childSiblingFinished).toBe(false);
    expect(store.getRunSummary(runId)?.status).toBe('running');
    const awaitingChild = store
      .listNodes(runId)
      .find((n) => n.lifecycleState === 'awaiting_author');
    expect(awaitingChild).toBeDefined();

    const wakeCalls = deliveredLeaderCalls.filter(
      (c) => c.payload.milestone?.eventKind === 'awaiting_author_focus',
    );
    expect(wakeCalls[0]!.payload.notifyMode).toBe('wake');
    expect(wakeCalls[0]!.payload.milestone?.nodeId).toBe(awaitingChild!.nodeId);

    childSiblingGate.resolve();
    await loopPromise;

    expect(childSiblingFinished).toBe(true);
    expect(store.getRunSummary(runId)?.status).toBe('awaiting-author');
    expect(
      rawLeaderCalls.filter((c) => c.payload.milestone?.eventKind === 'awaiting_author_focus'),
    ).toHaveLength(1);
  });
});
