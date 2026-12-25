import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_DEEP_INQUIRY_MAX_DEPTH,
  DEFAULT_DEEP_INQUIRY_MAX_NODES,
  MAX_DEEP_INQUIRY_MAX_DEPTH,
  MAX_DEEP_INQUIRY_MAX_NODES,
  WORKSPACE_DIRECTORY_NAME,
  deepInquiryCreateInputSchema,
  resolveDeepInquiryRuntimeLimits,
  type DeepInquiryStreamEvent,
} from '@closure/shared-contracts';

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

import { openManagedSqliteDatabase } from '@closure/storage-engine/db';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import { subscribeDeepInquiryEvents } from '@closure/creative-domains/runtime/deepInquiry/eventBus';
import {
  applyInquiryPlanChange,
  controlInquiryRun,
  createInquiryRun,
  getInquiryRunDetail,
  getLivingGapTreeSnapshot,
  listInquiryRuns,
  stopAndDrainAllInquiryRuns,
  submitInquiryBranchRuling,
  updateInquiryRunLimits,
  waitForInquiryRunIdle,
} from '../main/runtime/deepInquiry/inquiryGraphV20';
import {
  reconcileProposedPossibilities,
  readLockedProjectFieldKeys,
} from '../main/runtime/deepInquiry/inquiryReconcile';
import {
  setDeepInquiryModelDriverForTests,
  type InquiryModelCallInput,
  type InquiryModelCallResult,
} from '@closure/creative-domains/runtime/deepInquiry/modelDriver';
import {
  closeAllDeepInquiryStores,
  closeDeepInquiryStoreForProject,
  DeepInquirySqliteStore,
  getDeepInquiryStore,
  hasInquiryDbOnDisk,
  INQUIRY_DB_USER_VERSION,
  resolveInquiryDbPath,
} from '@closure/creative-domains/runtime/deepInquiry/sqliteStore';

const tempDirs: string[] = [];

function makeTempProject(prefix = 'closure-w18a-dag-'): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  allowPath(dir);
  tempDirs.push(dir);
  return dir;
}

function makeShowcaseSandboxDir(): string {
  const parent = mkdtempSync(path.join(tmpdir(), 'closure-w18a-showcase-'));
  tempDirs.push(parent);
  const sandbox = path.join(parent, 'showcase-sandbox', 'magical-girl-rice-shower');
  mkdirSync(sandbox, { recursive: true });
  allowPath(sandbox);
  tempDirs.push(sandbox);
  return sandbox;
}

function mockRes(text: string, tokens = 120): InquiryModelCallResult {
  return {
    text,
    inputTokens: Math.floor(tokens / 2),
    outputTokens: Math.ceil(tokens / 2),
    totalTokens: tokens,
    modelLabel: 'mock:w18a',
    supportsVision: false,
  };
}

afterEach(async () => {
  setDeepInquiryModelDriverForTests(null);
  await stopAndDrainAllInquiryRuns(2_000).catch(() => {});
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

describe('Wave 18A Lane 1 — Multi-Level Recursive DAG Engine, _reconcile, inquiry_paths & Safety Guards', () => {
  it('lifts legacy caps: defaults to maxDepth=5, maxNodes=60 and validates hot limits up to 12 / 500', () => {
    const defaults = resolveDeepInquiryRuntimeLimits();
    expect(defaults.maxDepth).toBe(DEFAULT_DEEP_INQUIRY_MAX_DEPTH);
    expect(defaults.maxDepth).toBe(5);
    expect(defaults.maxNodes).toBe(DEFAULT_DEEP_INQUIRY_MAX_NODES);
    expect(defaults.maxNodes).toBe(60);
    expect(defaults.executionMode).toBe('guided_per_level');

    const maxed = deepInquiryCreateInputSchema.parse({
      projectPath: 'C:/tmp/proj',
      rootQuestion: '深层世界观演化',
      maxDepth: MAX_DEEP_INQUIRY_MAX_DEPTH,
      maxNodes: MAX_DEEP_INQUIRY_MAX_NODES,
      cardsPerNode: 12,
      maxFollowups: 8,
      maxRevisions: 8,
      parallelNodes: 6,
      sisterParallel: 8,
      executionMode: 'autonomous',
    });
    expect(maxed.maxDepth).toBe(12);
    expect(maxed.maxNodes).toBe(500);
    expect(maxed.cardsPerNode).toBe(12);
  });

  it('recursively advances through realDepth 0 -> 5, defers depth 6 to inquiry_paths as partial, and losslessly resumes to depth 6 after hot-raising maxDepth without re-running sealed cards', async () => {
    const projectRoot = makeTempProject();
    const executedCardQuestions: string[] = [];

    setDeepInquiryModelDriverForTests({
      supportsVisionForRole: () => false,
      async complete(input: InquiryModelCallInput): Promise<InquiryModelCallResult> {
        if (input.role === 'coordinator' && input.systemPrompt.includes('subtasks')) {
          const depthMatch = /当前节点深度：L(\d+)/.exec(input.userPrompt);
          const d = Number(depthMatch?.[1] ?? 0);
          return mockRes(
            JSON.stringify({
              subtasks: [
                {
                  title: `L${d} 核心考据卡`,
                  question: `L${d} 层的核心因果机制是什么？`,
                  sisterId: 'rule-architect',
                  sisterPersona: `L${d} 规则推演师`,
                },
              ],
            }),
          );
        }
        if (input.role === 'research') {
          const qMatch = /L\d+ 层的核心因果机制是什么？/.exec(input.userPrompt);
          executedCardQuestions.push(qMatch?.[0] ?? input.userPrompt.slice(0, 40));
          return mockRes('### 深度考据结论\n已查明该层级能量守恒边界与社会代价链条。');
        }
        if (input.role === 'review') {
          return mockRes(JSON.stringify({ contradictions: [] }));
        }
        if (input.systemPrompt.includes('divergence')) {
          const depthMatch = /当前节点（L(\d+)/.exec(input.userPrompt);
          const d = Number(depthMatch?.[1] ?? 0);
          if (d < 6) {
            return mockRes(
              JSON.stringify({
                gaps: [],
                possibilities: [
                  {
                    title: `深度第 ${d + 1} 层因果追问`,
                    question: `沿 L${d} 结论继续深挖第 ${d + 1} 层反噬效应`,
                    pathKey: `chain-level-${d + 1}`,
                  },
                ],
                options: [
                  {
                    title: `L${d} 路线 A`,
                    summary: `保留 L${d} 层代价约束`,
                    pros: ['自洽'],
                    cons: ['推进克制'],
                    recommended: true,
                  },
                ],
              }),
            );
          }
          return mockRes(JSON.stringify({ gaps: [], possibilities: [], options: [] }));
        }
        return mockRes('# 多层递归推演总报告\n完整覆盖 L0 至最深层级的因果闭环。');
      },
    });

    const created = await createInquiryRun({
      projectPath: projectRoot,
      title: '五层递归因果树测试',
      rootQuestion: '星髓体系如何在五层因果链中持续反噬帝国经济？',
      executionMode: 'autonomous',
      // Default maxDepth = 5, maxNodes = 60!
    });
    expect(created.ok).toBe(true);
    const runId = created.run!.runId;
    expect(created.run!.runtimeLimits?.maxDepth).toBe(5);
    expect(created.run!.runtimeLimits?.maxNodes).toBe(60);

    const partialDetail = await waitForInquiryRunIdle(projectRoot, runId);
    expect(partialDetail.run?.status).toBe('partial');

    const depths = partialDetail.nodes.map((n) => n.realDepth ?? n.depth);
    expect(Math.max(...depths)).toBe(5);
    expect(partialDetail.nodes.length).toBe(6); // L0..L5

    // Depth 6 candidate MUST NOT be silently dropped — recorded in inquiry_paths as deferred!
    const deferredL6 = (partialDetail.paths ?? []).find(
      (p) => p.pathKey === 'chain-level-6' && p.status === 'deferred',
    );
    expect(deferredL6).toBeDefined();
    expect(deferredL6?.reason).toContain('limit_reached:maxDepth');

    const cardsCountBeforeResume = executedCardQuestions.length;
    expect(cardsCountBeforeResume).toBe(6);

    // Hot-raise maxDepth from 5 -> 6 and resume losslessly!
    const raised = await updateInquiryRunLimits({
      projectPath: projectRoot,
      runId,
      limitsPatch: { maxDepth: 6 },
    });
    expect(raised.ok).toBe(true);

    const completedDetail = await waitForInquiryRunIdle(projectRoot, runId);
    expect(completedDetail.run?.status).toBe('completed');
    expect(Math.max(...completedDetail.nodes.map((n) => n.realDepth ?? n.depth))).toBe(6);
    expect(completedDetail.nodes.length).toBe(7); // L0..L6
    // Sealed SHA-256 cards from L0..L5 were NOT re-run — only L6 ran (+1 card)!
    expect(executedCardQuestions.length).toBe(cardsCountBeforeResume + 1);

    const snapshot = getLivingGapTreeSnapshot({ projectPath: projectRoot, runId });
    expect(snapshot).toBeDefined();
    expect(snapshot?.currentMaxDepthReached).toBe(6);
    expect(snapshot?.completedNodes).toBe(7);
    expect(snapshot?.compactMarkdown).toContain('深度=6/6');
  });

  it('merges converging branches into a Multi-Parent Join node that waits for ALL non-cancelled parents, and separates in-node Gaps from child Possibilities', async () => {
    const projectRoot = makeTempProject();
    const executionOrder: string[] = [];

    setDeepInquiryModelDriverForTests({
      supportsVisionForRole: () => false,
      async complete(input: InquiryModelCallInput): Promise<InquiryModelCallResult> {
        if (input.role === 'coordinator' && input.systemPrompt.includes('subtasks')) {
          const titleMatch = /议题标题：([^\n]+)/.exec(input.userPrompt);
          const title = titleMatch?.[1]?.trim() ?? 'unknown';
          executionOrder.push(`plan:${title}`);
          return mockRes(
            JSON.stringify({
              subtasks: [
                {
                  title: `${title} 主查`,
                  question: `查证 ${title}`,
                  sisterId: 'rule-architect',
                  sisterPersona: '考据师',
                },
              ],
            }),
          );
        }
        if (input.role === 'research') {
          return mockRes('### 调查交付\n已核实关键事实与暗线关联。');
        }
        if (input.role === 'review') {
          return mockRes(JSON.stringify({ contradictions: [] }));
        }
        if (input.systemPrompt.includes('divergence')) {
          if (input.userPrompt.includes('当前节点（L0')) {
            return mockRes(
              JSON.stringify({
                // Gap MUST stay inside L0 (filling_gaps), NOT spawn a child node!
                gaps: [
                  {
                    title: '税率换算单位缺失',
                    question: '补齐下城工分券与银币的法定折算比例',
                  },
                ],
                // Two sibling possibilities at L1
                possibilities: [
                  {
                    title: '经济断供线',
                    question: '矿脉减产如何冲击粮价？',
                    pathKey: 'branch-econ',
                  },
                  {
                    title: '军事兵变线',
                    question: '边军欠饷如何引发倒戈？',
                    pathKey: 'branch-mil',
                  },
                ],
              }),
            );
          }
          if (input.userPrompt.includes('当前节点（L1')) {
            // BOTH L1 branches converge on the exact same canonical topic!
            return mockRes(
              JSON.stringify({
                gaps: [],
                possibilities: [
                  {
                    title: '帝国财政崩盘汇聚点',
                    question: '经济断供与边军兵变叠加后，帝国财政会在哪一节点彻底失衡？',
                    pathKey: 'converged-fiscal-collapse',
                  },
                ],
              }),
            );
          }
          return mockRes(JSON.stringify({ gaps: [], possibilities: [], options: [] }));
        }
        return mockRes('# 汇聚推演总报告\n完成双线汇聚 Join 分析。');
      },
    });

    const created = await createInquiryRun({
      projectPath: projectRoot,
      title: '双线汇聚根题',
      rootQuestion: '矿脉减产与欠饷如何共同引爆帝国危机？',
      executionMode: 'autonomous',
      parallelNodes: 2,
      maxDepth: 3,
    });
    const runId = created.run!.runId;
    const detail = await waitForInquiryRunIdle(projectRoot, runId);
    expect(detail.run?.status).toBe('completed');

    // Root (L0) + branch-econ (L1) + branch-mil (L1) + ONE merged Join node (L2) = 4 nodes total!
    // Notably, the `gap` ("税率换算单位缺失") did NOT create a 5th node — it spawned an in-node gap-fill card on L0!
    expect(detail.nodes).toHaveLength(4);
    const rootNode = detail.nodes.find((n) => (n.realDepth ?? n.depth) === 0)!;
    const rootCards = detail.cards.filter((c) => c.nodeId === rootNode.nodeId);
    expect(rootCards.some((c) => c.cardId.startsWith('card-gap-'))).toBe(true);
    expect((detail.paths ?? []).some((p) => p.kind === 'gap' && p.status === 'approved')).toBe(
      true,
    );

    const joinNode = detail.nodes.find((n) => n.pathKey === 'converged-fiscal-collapse')!;
    expect(joinNode).toBeDefined();
    expect(joinNode.nodeKind).toBe('join');
    expect(joinNode.realDepth).toBe(2);
    expect(joinNode.parentNodeIds).toHaveLength(2);
    const joinEdges = detail.edges.filter(
      (e) => e.toNodeId === joinNode.nodeId && e.edgeKind === 'join',
    );
    expect(joinEdges).toHaveLength(2);

    // Join node MUST have planned AFTER both L1 parents planned!
    const idxEcon = executionOrder.indexOf('plan:经济断供线');
    const idxMil = executionOrder.indexOf('plan:军事兵变线');
    const idxJoin = executionOrder.indexOf('plan:帝国财政崩盘汇聚点');
    expect(idxEcon).toBeGreaterThanOrEqual(0);
    expect(idxMil).toBeGreaterThanOrEqual(0);
    expect(idxJoin).toBeGreaterThan(idxEcon);
    expect(idxJoin).toBeGreaterThan(idxMil);
  });

  it('enforces inquiry_paths rejection ledger: blocks re-proposing rejected path without rebuttal, admits with explicit rebuttal', () => {
    const projectRoot = makeTempProject();
    const store = getDeepInquiryStore(projectRoot);
    const now = Date.now();
    store.insertRun({
      summary: {
        runId: 'inq-reject-1',
        projectPath: projectRoot,
        slug: 'reject-test',
        mode: 'research',
        title: '拒否账本测试',
        rootQuestion: '主角是否应该黑化灭世？',
        genrePreset: 'worldbuilding-progressive',
        scalePreset: 'standard',
        status: 'running',
        currentPhase: 'divergence',
        dualLoopRound: 0,
        activeSistersCount: 0,
        unreadResults: 0,
        pendingAuthorDecisionCount: 0,
        tokensSettled: 0,
        unlimitedCeiling: true,
        leaseHealth: 'healthy',
        artifactDirRelPath: 'research/reject-test',
        createdAtMs: now,
        updatedAtMs: now,
      },
      config: {
        depth: 5,
        sisterParallel: 3,
        materialDocIds: [],
        budget: { unlimitedCeiling: true },
        roleModels: {},
      },
    });
    store.upsertNode({
      nodeId: 'node-root-1',
      runId: 'inq-reject-1',
      kind: 'plan',
      depth: 0,
      realDepth: 0,
      nodeKind: 'root',
      lifecycleState: 'completed',
      status: 'completed',
      title: '根议题',
      question: '主角路线',
      coveredByCardIds: [],
      parentNodeIds: [],
      updatedAtMs: now,
    });
    store.upsertInquiryPath({
      runId: 'inq-reject-1',
      pathKey: 'protagonist-apocalypse',
      topic: '主角彻底黑化灭世线',
      kind: 'possibility',
      status: 'rejected_with_reason',
      reason: '违背本书治愈救赎基调',
      authorConstraint: '主角不得主动屠城',
    });

    const limits = resolveDeepInquiryRuntimeLimits({ executionMode: 'autonomous' });

    // 1. Re-propose WITHOUT rebuttal -> MUST be blocked!
    const blockedRes = reconcileProposedPossibilities({
      store,
      runId: 'inq-reject-1',
      limits,
      projectLockedFieldKeys: new Set(),
      proposals: [
        {
          parentNodeId: 'node-root-1',
          parentDepth: 0,
          parentUserInstructions: [],
          title: '主角彻底黑化灭世线',
          question: '强行让主角灭世会怎样？',
          pathKey: 'protagonist-apocalypse',
        },
      ],
    });
    expect(blockedRes.createdNodes).toHaveLength(0);
    expect(blockedRes.blockedRejected).toHaveLength(1);
    expect(blockedRes.blockedRejected[0]?.rejectedReason).toContain('治愈救赎基调');

    // 2. Re-propose WITH explicit rebuttal addressing the rejection reason -> ADMITTED!
    const admittedRes = reconcileProposedPossibilities({
      store,
      runId: 'inq-reject-1',
      limits,
      projectLockedFieldKeys: new Set(),
      proposals: [
        {
          parentNodeId: 'node-root-1',
          parentDepth: 0,
          parentUserInstructions: ['严守作者基调'],
          title: '主角彻底黑化灭世线',
          question: '若仅作为幻境试炼而非真实屠城，能否在治愈基调下放大救赎张力？',
          pathKey: 'protagonist-apocalypse',
          rebuttalToReason: '仅在梦境幻象中推演而不违背现实治愈救赎基调与不屠城约束',
        },
      ],
    });
    expect(admittedRes.blockedRejected).toHaveLength(0);
    expect(admittedRes.createdNodes).toHaveLength(1);
    expect(admittedRes.createdNodes[0]?.userInstructions).toEqual(
      expect.arrayContaining(['严守作者基调', expect.stringContaining('梦境幻象')]),
    );
  });

  it('suspends ONLY the locked-canon branch in autonomous mode while independent sibling branch finishes concurrently, and propagates user_instructions + authorConstraints downward', async () => {
    const projectRoot = makeTempProject();
    // Create real project.yaml with `field_metadata.world_setting.locked = true`!
    const doc = createEmptyProjectDocument('锁设定测试书', 'novel') as unknown as Record<
      string,
      unknown
    >;
    doc.field_metadata = {
      world_setting: {
        locked: true,
        source: 'user',
        version: 1,
        updated_at: '2026-12-01T00:00:00Z',
      },
    };
    saveProject(projectRoot, doc as never);
    expect(readLockedProjectFieldKeys(projectRoot).has('world_setting')).toBe(true);

    const events: DeepInquiryStreamEvent[] = [];
    const unsub = subscribeDeepInquiryEvents((e) => events.push(e));
    const seenPlanningPrompts: string[] = [];

    setDeepInquiryModelDriverForTests({
      supportsVisionForRole: () => false,
      async complete(input: InquiryModelCallInput): Promise<InquiryModelCallResult> {
        if (input.role === 'coordinator' && input.systemPrompt.includes('subtasks')) {
          seenPlanningPrompts.push(input.userPrompt);
          return mockRes(
            JSON.stringify({
              subtasks: [
                {
                  title: '支线调查卡',
                  question: '执行支线核查',
                  sisterId: 'rule-architect',
                  sisterPersona: '规则推演师',
                },
              ],
            }),
          );
        }
        if (input.role === 'research') {
          return mockRes('### 支线完成\n推演证据完整。');
        }
        if (input.role === 'review') {
          return mockRes(JSON.stringify({ contradictions: [] }));
        }
        if (input.systemPrompt.includes('divergence')) {
          if (input.userPrompt.includes('当前节点（L0')) {
            return mockRes(
              JSON.stringify({
                gaps: [],
                possibilities: [
                  {
                    title: '改写已锁核心法则线',
                    question: '废除世界观核心法则？',
                    pathKey: 'locked-canon-branch',
                    lockedFieldKeys: ['world_setting'],
                  },
                  {
                    title: '独立日常风物支线',
                    question: '市井货币与饮食习俗推演',
                    pathKey: 'independent-sibling-branch',
                  },
                ],
              }),
            );
          }
          return mockRes(JSON.stringify({ gaps: [], possibilities: [], options: [] }));
        }
        return mockRes('# 推演定稿\n锁定支线经作者授权后顺利合流。');
      },
    });

    try {
      const created = await createInquiryRun({
        projectPath: projectRoot,
        title: '非阻塞单点挂起与约束透传测试',
        rootQuestion: '如何扩充世界观而不违背已锁定法则？',
        executionMode: 'autonomous',
        userInstructions: ['严禁引入穿越系统流金手指'],
      });
      const runId = created.run!.runId;

      const paused = await waitForInquiryRunIdle(projectRoot, runId);
      // Run parks in awaiting-author ONLY AFTER the independent sibling finished!
      expect(paused.run?.status).toBe('awaiting-author');

      const lockedNode = paused.nodes.find((n) => n.pathKey === 'locked-canon-branch')!;
      const siblingNode = paused.nodes.find((n) => n.pathKey === 'independent-sibling-branch')!;
      expect(lockedNode.lifecycleState).toBe('awaiting_author');
      expect(lockedNode.pendingAuthorPrompt?.kind).toBe('locked_canon');
      expect(lockedNode.pendingAuthorPrompt?.lockedFieldKeys).toContain('world_setting');
      // Independent sibling ALREADY completed concurrently without being blocked!
      expect(siblingNode.lifecycleState).toBe('completed');
      expect(siblingNode.status).toBe('completed');
      expect(
        events.some((e) => e.kind === 'branch-awaiting-author' && e.nodeId === lockedNode.nodeId),
      ).toBe(true);

      // Sibling received root `userInstructions` in its planning prompt!
      expect(seenPlanningPrompts.some((p) => p.includes('严禁引入穿越系统流金手指'))).toBe(true);

      // Author rules on the suspended branch with new `authorConstraints`!
      const ruled = await submitInquiryBranchRuling({
        projectPath: projectRoot,
        runId,
        nodeId: lockedNode.nodeId,
        action: 'override',
        overrideNote: '允许仅在番外梦境试探改写，不可改动正史法则',
        authorConstraints: ['仅限梦境分支且不可改写正史'],
      });
      expect(ruled.ok).toBe(true);

      const finalDetail = await waitForInquiryRunIdle(projectRoot, runId);
      expect(finalDetail.run?.status).toBe('completed');
      // Newly added `authorConstraints` were propagated into the resumed lockedNode's planning prompt!
      expect(seenPlanningPrompts.some((p) => p.includes('仅限梦境分支且不可改写正史'))).toBe(true);
    } finally {
      unsub();
    }
  });

  it('supports live plan_change ops (add_card, reassign_card, cancel_card, add_child_node, prune_branch) without disturbing running or completed cards', async () => {
    const projectRoot = makeTempProject();
    const store = getDeepInquiryStore(projectRoot);
    const now = Date.now();
    const runId = 'inq-planchange-1';

    store.insertRun({
      summary: {
        runId,
        projectPath: projectRoot,
        slug: 'plan-change',
        mode: 'research',
        title: '热改计划测试',
        rootQuestion: '热增删改卡验证',
        genrePreset: 'worldbuilding-progressive',
        scalePreset: 'standard',
        status: 'running',
        currentPhase: 'cards',
        dualLoopRound: 0,
        activeSistersCount: 1,
        unreadResults: 0,
        pendingAuthorDecisionCount: 0,
        tokensSettled: 0,
        unlimitedCeiling: true,
        leaseHealth: 'healthy',
        artifactDirRelPath: 'research/plan-change',
        createdAtMs: now,
        updatedAtMs: now,
      },
      config: {
        depth: 5,
        sisterParallel: 3,
        materialDocIds: [],
        budget: { unlimitedCeiling: true },
        roleModels: {},
      },
    });
    store.upsertNode({
      nodeId: 'node-r0',
      runId,
      kind: 'plan',
      depth: 0,
      realDepth: 0,
      nodeKind: 'root',
      lifecycleState: 'executing',
      status: 'running',
      title: '根节点',
      question: '根问题',
      coveredByCardIds: [],
      parentNodeIds: [],
      updatedAtMs: now,
    });
    store.upsertCard({
      cardId: 'card-running',
      runId,
      nodeId: 'node-r0',
      sisterId: 's1',
      sisterPersona: '运行中专家',
      question: '正在跑的问题',
      status: 'running',
      updatedAtMs: now,
    });
    store.upsertCard({
      cardId: 'card-pending',
      runId,
      nodeId: 'node-r0',
      sisterId: 's2',
      sisterPersona: '待命专家',
      question: '旧待命问题',
      status: 'pending',
      updatedAtMs: now,
    });

    // Running card MUST NOT be interrupted by reassign_card or cancel_card!
    const badReassign = await applyInquiryPlanChange({
      projectPath: projectRoot,
      runId,
      op: { op: 'reassign_card', cardId: 'card-running', question: '强行覆盖' },
    });
    expect(badReassign.ok).toBe(false);
    expect(badReassign.error).toContain('cannot-reassign-card-in-status:running');

    const badCancel = await applyInquiryPlanChange({
      projectPath: projectRoot,
      runId,
      op: { op: 'cancel_card', cardId: 'card-running' },
    });
    expect(badCancel.ok).toBe(false);
    expect(badCancel.error).toBe('cannot-cancel-running-card-midflight');

    // Reassign pending card + add_card + cancel_card + add_child_node + prune_branch
    const okReassign = await applyInquiryPlanChange({
      projectPath: projectRoot,
      runId,
      op: {
        op: 'reassign_card',
        cardId: 'card-pending',
        question: '热改后的新问题',
        sisterPersona: '新专家',
      },
    });
    expect(okReassign.ok).toBe(true);
    expect(store.getCard('card-pending')?.question).toBe('热改后的新问题');

    const okAddCard = await applyInquiryPlanChange({
      projectPath: projectRoot,
      runId,
      op: { op: 'add_card', nodeId: 'node-r0', question: '中途热增补查卡' },
    });
    expect(okAddCard.ok).toBe(true);
    expect(okAddCard.affectedCardId).toBeTruthy();

    const okCancel = await applyInquiryPlanChange({
      projectPath: projectRoot,
      runId,
      op: { op: 'cancel_card', cardId: okAddCard.affectedCardId!, reason: '作者取消该增卡' },
    });
    expect(okCancel.ok).toBe(true);
    expect(store.getCard(okAddCard.affectedCardId!)?.status).toBe('interrupted');

    const okAddChild = await applyInquiryPlanChange({
      projectPath: projectRoot,
      runId,
      op: {
        op: 'add_child_node',
        parentNodeIds: ['node-r0'],
        title: '热增子节点',
        question: '中途追问的新分支',
        nodeKind: 'possibility',
      },
    });
    expect(okAddChild.ok).toBe(true);
    const childId = okAddChild.affectedNodeId!;
    expect(store.getNode(childId)?.realDepth).toBe(1);

    const okPrune = await applyInquiryPlanChange({
      projectPath: projectRoot,
      runId,
      op: {
        op: 'prune_branch',
        nodeId: childId,
        reason: '与主线脱节',
        authorConstraint: '聚焦核心矛盾',
      },
    });
    expect(okPrune.ok).toBe(true);
    expect(store.getNode(childId)?.lifecycleState).toBe('cancelled');
    // Still running card on root was untouched!
    expect(store.getCard('card-running')?.status).toBe('running');
    // Pruned branch recorded in inquiry_paths as rejected_with_reason!
    const rej = store.listInquiryPaths(runId, { status: 'rejected_with_reason' });
    expect(rej.some((p) => p.nodeId === childId && p.reason === '与主线脱节')).toBe(true);
  });

  it('self-repairs malformed structured JSON up to 2 times and fails explicitly without fabricating fake fallback templates when all repairs fail', async () => {
    const projectRoot = makeTempProject();

    // Case A: Bad output on attempt 1 -> receives Zod error diagnostic -> self-repairs on attempt 2!
    let planAttempts = 0;
    let sawRepairDiagnostic = false;
    setDeepInquiryModelDriverForTests({
      supportsVisionForRole: () => false,
      async complete(input: InquiryModelCallInput): Promise<InquiryModelCallResult> {
        if (input.role === 'coordinator' && input.systemPrompt.includes('subtasks')) {
          planAttempts += 1;
          if (planAttempts === 1) {
            return mockRes('这不是合法 JSON，没有 subtasks 字段');
          }
          if (input.userPrompt.includes('结构化校验自修')) {
            sawRepairDiagnostic = true;
          }
          return mockRes(
            JSON.stringify({
              subtasks: [{ title: '自修成功子题', question: '核实核心机制' }],
            }),
          );
        }
        if (input.role === 'research') return mockRes('### 定稿\n验证通过。');
        if (input.role === 'review') return mockRes(JSON.stringify({ contradictions: [] }));
        if (input.systemPrompt.includes('divergence')) {
          return mockRes(JSON.stringify({ gaps: [], possibilities: [], options: [] }));
        }
        return mockRes('# 总报告\n自修闭环完成。');
      },
    });

    const repairedRun = await createInquiryRun({
      projectPath: projectRoot,
      title: '自修成功测试',
      rootQuestion: '验证强 Schema 自修',
      executionMode: 'autonomous',
    });
    const repairedDetail = await waitForInquiryRunIdle(projectRoot, repairedRun.run!.runId);
    expect(repairedDetail.run?.status).toBe('completed');
    expect(planAttempts).toBe(2);
    expect(sawRepairDiagnostic).toBe(true);

    // Case B: Persistent invalid output on all 3 attempts -> explicit error, ZERO fabricated fallback cards/branches!
    let failedPlanAttempts = 0;
    setDeepInquiryModelDriverForTests({
      supportsVisionForRole: () => false,
      async complete(input: InquiryModelCallInput): Promise<InquiryModelCallResult> {
        if (input.role === 'coordinator') {
          failedPlanAttempts += 1;
          return mockRes('{"subtasks": []}'); // Violates min(1) every time!
        }
        return mockRes('unexpected');
      },
    });

    const failedRun = await createInquiryRun({
      projectPath: projectRoot,
      title: '拒绝静默假模板测试',
      rootQuestion: '验证永不静默伪造假分支',
      executionMode: 'autonomous',
    });
    const failedDetail = await waitForInquiryRunIdle(projectRoot, failedRun.run!.runId);
    expect(failedPlanAttempts).toBe(3); // 1 initial + 2 self-repairs
    expect(failedDetail.run?.status).toBe('error');
    expect(failedDetail.cards).toHaveLength(0); // ZERO fake fallback cards!
    expect(
      failedDetail.nodes.some(
        (n) => n.lifecycleState === 'failed' && n.errorReason?.includes('schema-validation-failed'),
      ),
    ).toBe(true);
  });

  it('preserves 00000 showcase sandbox zero-DB/zero-write isolation and idempotently migrates legacy v20 SQLite DBs to v21', async () => {
    const showcaseDir = makeShowcaseSandboxDir();

    // Pure read-only paths create ZERO DB/directory on 00000 sandbox
    expect(listInquiryRuns({ projectPath: showcaseDir })).toEqual({
      ok: true,
      runs: [],
      shadowSlotUsage: { activeCount: 0, activeRunIds: [], maxConcurrent: 3 },
    });
    expect(getInquiryRunDetail({ projectPath: showcaseDir, runId: 'inq-any' }).ok).toBe(false);
    expect(
      getLivingGapTreeSnapshot({ projectPath: showcaseDir, runId: 'inq-any' }),
    ).toBeUndefined();
    expect(hasInquiryDbOnDisk(showcaseDir)).toBe(false);
    expect(existsSync(path.join(showcaseDir, WORKSPACE_DIRECTORY_NAME, 'inquiry'))).toBe(false);

    // All write paths hard-reject 00000 sandbox
    await expect(
      createInquiryRun({ projectPath: showcaseDir, rootQuestion: '越权测试' }),
    ).rejects.toThrow('showcase-sandbox-readonly');
    await expect(
      applyInquiryPlanChange({
        projectPath: showcaseDir,
        runId: 'inq-x',
        op: { op: 'add_card', nodeId: 'n1', question: '越权增卡' },
      }),
    ).rejects.toThrow('showcase-sandbox-readonly');
    expect(() => new DeepInquirySqliteStore(showcaseDir)).toThrow('showcase-sandbox-readonly');
    expect(hasInquiryDbOnDisk(showcaseDir)).toBe(false);

    // Idempotent v20 -> v21 legacy DB migration
    const legacyDir = makeTempProject('closure-w18a-legacy-');
    const dbPath = resolveInquiryDbPath(legacyDir);
    mkdirSync(path.dirname(dbPath), { recursive: true });
    const legacyDb = openManagedSqliteDatabase(dbPath);
    legacyDb.exec(`
      CREATE TABLE inquiry_runs (
        run_id TEXT PRIMARY KEY, project_path TEXT NOT NULL, slug TEXT NOT NULL, mode TEXT NOT NULL,
        title TEXT NOT NULL, root_question TEXT NOT NULL, scenario_id TEXT, genre_preset TEXT NOT NULL,
        scale_preset TEXT NOT NULL, status TEXT NOT NULL, current_phase TEXT NOT NULL,
        dual_loop_round INTEGER NOT NULL DEFAULT 0, active_sisters_count INTEGER NOT NULL DEFAULT 0,
        unread_results INTEGER NOT NULL DEFAULT 0, pending_author_decision_count INTEGER NOT NULL DEFAULT 0,
        tokens_settled INTEGER NOT NULL DEFAULT 0, unlimited_ceiling INTEGER NOT NULL DEFAULT 1,
        soft_ceiling_tokens INTEGER, lease_health TEXT NOT NULL DEFAULT 'healthy',
        worldbuilding_coverage_json TEXT, artifact_dir_rel_path TEXT NOT NULL,
        config_json TEXT NOT NULL DEFAULT '{}', narrative_report_markdown TEXT, audit_report_markdown TEXT,
        apply_plan_json TEXT, source_session_id TEXT, landing_execution_report_json TEXT,
        archived_at_ms INTEGER, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL
      );
      CREATE TABLE inquiry_nodes (
        node_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, kind TEXT NOT NULL, depth INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL, title TEXT NOT NULL, question TEXT NOT NULL,
        covered_by_card_ids_json TEXT NOT NULL DEFAULT '[]', coverage_status TEXT,
        markdown_rel_path TEXT, summary_excerpt TEXT, ordinal INTEGER NOT NULL DEFAULT 0, updated_at_ms INTEGER NOT NULL
      );
    `);
    legacyDb.pragma('user_version = 20');
    legacyDb.close();

    // Even before migration, pure readonly getLivingGapTreeSnapshot must NOT crash on missing v21 columns/table
    expect(getLivingGapTreeSnapshot({ projectPath: legacyDir, runId: 'missing' })).toBeUndefined();

    // Opening writable store migrates idempotently to current schema version (v22)
    const store = getDeepInquiryStore(legacyDir);
    expect(store.getUserVersion()).toBe(INQUIRY_DB_USER_VERSION);
    expect(store.getUserVersion()).toBe(22);
    expect(store.listInquiryPaths('missing')).toEqual([]);
    closeDeepInquiryStoreForProject(legacyDir);
    // Re-open second time -> still idempotent!
    const store2 = getDeepInquiryStore(legacyDir);
    expect(store2.getUserVersion()).toBe(22);
  });

  it('transitions to partial (not paused) on Sister soft-ceiling exhaustion, tracks 6-category lease accounting + traceContext, preserves cancelled cards, and losslessly finishes after update-budget', async () => {
    const projectRoot = makeTempProject('closure-w18a-p0-budget-');
    const seenCalls: Array<{
      role: string;
      leaseCategory?: string;
      runId?: string;
      cardId?: string;
    }> = [];

    setDeepInquiryModelDriverForTests({
      supportsVisionForRole: () => false,
      async complete(input: InquiryModelCallInput): Promise<InquiryModelCallResult> {
        seenCalls.push({
          role: input.role,
          leaseCategory: input.leaseCategory,
          runId: input.traceContext?.runId,
          cardId: input.traceContext?.cardId,
        });
        if (input.role === 'coordinator' && input.systemPrompt.includes('subtasks')) {
          return mockRes(
            JSON.stringify({
              subtasks: [
                {
                  title: '预算测试卡 A',
                  question: '核实世界观预算边界 A',
                  sisterId: 's-a',
                  sisterPersona: '考据师 A',
                },
                {
                  title: '预算测试卡 B',
                  question: '核实世界观预算边界 B',
                  sisterId: 's-b',
                  sisterPersona: '考据师 B',
                },
              ],
            }),
            400,
          );
        }
        if (input.role === 'research') {
          return mockRes('### 卡片结论\n预算内考据完成。', 300);
        }
        if (input.role === 'review') {
          return mockRes(JSON.stringify({ contradictions: [] }), 150);
        }
        if (input.systemPrompt.includes('divergence')) {
          return mockRes(JSON.stringify({ gaps: [], possibilities: [], options: [] }), 150);
        }
        return mockRes('# 预算续跑总报告\n全部卡片无损合流。', 200);
      },
    });

    // Soft ceiling = 1900: planning reserves ~1200+prompt and settles 400; Sister card requests 1600+prompt -> 400 + 1600+ > 1900 -> soft ceiling reached!
    const created = await createInquiryRun({
      projectPath: projectRoot,
      title: '预算软上限无损续跑测试',
      rootQuestion: '测试 Sister 撞软上限落 partial 并提额续跑',
      executionMode: 'autonomous',
      budget: {
        unlimitedCeiling: false,
        softCeilingTokens: 1900,
      },
      sisterParallel: 1,
    });
    expect(created.ok).toBe(true);
    const runId = created.run!.runId;

    const partialDetail = await waitForInquiryRunIdle(projectRoot, runId);
    expect(partialDetail.run?.status).toBe('partial');
    expect(
      partialDetail.cards.some(
        (c) => c.status === 'interrupted' && c.errorReason?.startsWith('[budget_exhausted]'),
      ),
    ).toBe(true);

    // Add and explicitly cancel a separate card via plan_change -> update-budget must NOT revive it!
    const rootNode = partialDetail.nodes[0]!;
    const added = await applyInquiryPlanChange({
      projectPath: projectRoot,
      runId,
      op: { op: 'add_card', nodeId: rootNode.nodeId, question: '将被作者取消的卡片' },
    });
    expect(added.ok).toBe(true);
    const cancelledCardId = added.affectedCardId!;
    const cancelled = await applyInquiryPlanChange({
      projectPath: projectRoot,
      runId,
      op: { op: 'cancel_card', cardId: cancelledCardId, reason: '作者主动取消' },
    });
    expect(cancelled.ok).toBe(true);

    // Raise budget to unlimited -> budget-interrupted cards resume losslessly!
    const resumed = await controlInquiryRun({
      projectPath: projectRoot,
      runId,
      action: 'update-budget',
      unlimitedCeiling: true,
    });
    expect(resumed.ok).toBe(true);

    const finalDetail = await waitForInquiryRunIdle(projectRoot, runId);
    expect(finalDetail.run?.status).toBe('completed');
    const finalCancelled = finalDetail.cards.find((c) => c.cardId === cancelledCardId)!;
    expect(finalCancelled.status).toBe('interrupted');
    expect(finalCancelled.errorReason).toBe('作者主动取消');
    const completedCards = finalDetail.cards.filter((c) => c.status === 'completed');
    expect(completedCards).toHaveLength(2);

    // Verify 6-category lease accounting + traceContext propagation across stages
    expect(seenCalls.some((c) => c.leaseCategory === 'leader' && c.runId === runId)).toBe(true);
    expect(
      seenCalls.some((c) => c.leaseCategory === 'sister' && c.runId === runId && Boolean(c.cardId)),
    ).toBe(true);
    expect(seenCalls.some((c) => c.leaseCategory === 'red_team' && c.runId === runId)).toBe(true);
  });

  it('_reconcile guards against DAG cycles, recomputes merged depth & defers maxDepth overflow, skips failed nodes, suspends late locked-canon merges, and inherits authorConstraint on rebuttal reopen', () => {
    const projectRoot = makeTempProject('closure-w18a-p1-reconcile-');
    const store = getDeepInquiryStore(projectRoot);
    const now = Date.now();
    const runId = 'inq-reconcile-guards';

    store.insertRun({
      summary: {
        runId,
        projectPath: projectRoot,
        slug: 'reconcile-guards',
        mode: 'research',
        title: 'Reconcile 护栏测试',
        rootQuestion: '检验成环、深度溢出、失败节点、晚到锁域与约束继承',
        genrePreset: 'worldbuilding-progressive',
        scalePreset: 'standard',
        status: 'running',
        currentPhase: 'divergence',
        dualLoopRound: 0,
        activeSistersCount: 0,
        unreadResults: 0,
        pendingAuthorDecisionCount: 0,
        tokensSettled: 0,
        unlimitedCeiling: true,
        leaseHealth: 'healthy',
        artifactDirRelPath: 'research/reconcile-guards',
        createdAtMs: now,
        updatedAtMs: now,
      },
      config: {
        depth: 2,
        sisterParallel: 2,
        materialDocIds: [],
        budget: { unlimitedCeiling: true },
        roleModels: {},
      },
    });

    // A (L0) -> B (L1) -> C (L2), plus D (L1 pending) and F (L1 failed)
    store.upsertNode({
      nodeId: 'n-a',
      runId,
      kind: 'plan',
      depth: 0,
      realDepth: 0,
      nodeKind: 'root',
      lifecycleState: 'completed',
      status: 'completed',
      title: 'A',
      question: 'QA',
      coveredByCardIds: [],
      parentNodeIds: [],
      pathKey: 'topic-a',
      updatedAtMs: now,
    });
    store.upsertNode({
      nodeId: 'n-b',
      runId,
      kind: 'fork_branch',
      depth: 1,
      realDepth: 1,
      nodeKind: 'possibility',
      lifecycleState: 'planning',
      status: 'pending',
      title: 'B',
      question: 'QB',
      coveredByCardIds: [],
      parentNodeIds: ['n-a'],
      pathKey: 'topic-b',
      updatedAtMs: now,
    });
    store.upsertNode({
      nodeId: 'n-c',
      runId,
      kind: 'fork_branch',
      depth: 2,
      realDepth: 2,
      nodeKind: 'possibility',
      lifecycleState: 'completed',
      status: 'completed',
      title: 'C',
      question: 'QC',
      coveredByCardIds: [],
      parentNodeIds: ['n-b'],
      pathKey: 'topic-c',
      updatedAtMs: now,
    });
    store.upsertNode({
      nodeId: 'n-d',
      runId,
      kind: 'fork_branch',
      depth: 1,
      realDepth: 1,
      nodeKind: 'possibility',
      lifecycleState: 'planning',
      status: 'pending',
      title: 'D',
      question: 'QD',
      coveredByCardIds: [],
      parentNodeIds: ['n-a'],
      pathKey: 'topic-d',
      updatedAtMs: now,
    });
    store.upsertNode({
      nodeId: 'n-f',
      runId,
      kind: 'fork_branch',
      depth: 1,
      realDepth: 1,
      nodeKind: 'possibility',
      lifecycleState: 'failed',
      status: 'error',
      title: 'F',
      question: 'QF',
      coveredByCardIds: [],
      parentNodeIds: ['n-a'],
      pathKey: 'topic-f',
      updatedAtMs: now,
    });
    store.upsertInquiryPath({
      runId,
      pathKey: 'topic-reopen',
      topic: '被否决的路线',
      kind: 'possibility',
      status: 'rejected_with_reason',
      reason: '原理由不成立',
      authorConstraint: '绝不可越过主线禁令',
    });

    const limits = resolveDeepInquiryRuntimeLimits({
      maxDepth: 2,
      maxNodes: 20,
      executionMode: 'autonomous',
    });
    const res1 = reconcileProposedPossibilities({
      store,
      runId,
      limits,
      projectLockedFieldKeys: new Set(['world_setting']),
      proposals: [
        // 1. Cycle attempt: C -> A (A is already an ancestor of C)
        {
          parentNodeId: 'n-c',
          parentDepth: 2,
          parentUserInstructions: [],
          title: 'A',
          question: '成环测试',
          pathKey: 'topic-a',
        },
        // 2. Depth overflow late merge: C (L2) -> D (L1) would make D depth 3 > maxDepth 2 -> defer!
        {
          parentNodeId: 'n-c',
          parentDepth: 2,
          parentUserInstructions: [],
          title: 'D',
          question: '超深汇入',
          pathKey: 'topic-d',
        },
        // 3. Failed node dedup skip: should create a brand-new node instead of merging into failed n-f
        {
          parentNodeId: 'n-a',
          parentDepth: 0,
          parentUserInstructions: [],
          title: 'F 重建',
          question: '重建失败分支',
          pathKey: 'topic-f',
        },
        // 4. Reopen rejected path with rebuttal -> must inherit authorConstraint!
        {
          parentNodeId: 'n-a',
          parentDepth: 0,
          parentUserInstructions: [],
          title: '被否决的路线',
          question: '带反驳证据重开',
          pathKey: 'topic-reopen',
          rebuttalToReason: '新证据推翻原理由',
        },
      ],
    });

    // Cycle prevented: n-a must NOT have n-c as parent
    expect(store.getNode('n-a')?.parentNodeIds ?? []).not.toContain('n-c');
    // Depth overflow deferred without corrupting n-d's depth beyond maxDepth=2
    expect(
      res1.deferredByLimits.some(
        (p) => p.pathKey.startsWith('topic-d') && p.reason?.includes('limit_reached:maxDepth'),
      ),
    ).toBe(true);
    expect(store.getNode('n-d')?.realDepth).toBe(1);
    // Failed n-f was skipped -> fresh node created for topic-f
    expect(res1.createdNodes.some((n) => n.pathKey === 'topic-f' && n.nodeId !== 'n-f')).toBe(true);
    // Reopened rejected path inherited original authorConstraint into BOTH node & inquiry_paths
    const reopenedNode = res1.createdNodes.find((n) => n.pathKey === 'topic-reopen')!;
    expect(reopenedNode).toBeDefined();
    expect(reopenedNode.userInstructions).toContain('绝不可越过主线禁令');
    const reopenedPath = store.listInquiryPaths(runId).find((p) => p.pathKey === 'topic-reopen')!;
    expect(reopenedPath.authorConstraint).toBe('绝不可越过主线禁令');

    // 5. Separate wave: valid late locked-canon merge: B (L1) -> D (L1 -> L2 <= maxDepth 2) carrying lockedFieldKeys
    const res2 = reconcileProposedPossibilities({
      store,
      runId,
      limits,
      projectLockedFieldKeys: new Set(['world_setting']),
      proposals: [
        {
          parentNodeId: 'n-b',
          parentDepth: 1,
          parentUserInstructions: [],
          title: 'D',
          question: '晚到锁域汇入',
          pathKey: 'topic-d',
          lockedFieldKeys: ['world_setting'],
        },
      ],
    });
    expect(res2.suspendedForAuthorNodes.some((n) => n.nodeId === 'n-d')).toBe(true);
    const updatedD = store.getNode('n-d')!;
    expect(updatedD.realDepth).toBe(2);
    expect(updatedD.nodeKind).toBe('join');
    expect(updatedD.parentNodeIds).toEqual(expect.arrayContaining(['n-a', 'n-b']));
    expect(updatedD.lifecycleState).toBe('awaiting_author');
    expect(updatedD.pendingAuthorPrompt?.kind).toBe('locked_canon');
  });

  it('resolveBranchRuling reject cascades across diamond DAGs and failed parent forces run to partial instead of completed', async () => {
    const projectRoot = makeTempProject('closure-w18a-p1-diamond-');
    const store = getDeepInquiryStore(projectRoot);
    const now = Date.now();
    const runId = 'inq-diamond-1';

    store.insertRun({
      summary: {
        runId,
        projectPath: projectRoot,
        slug: 'diamond',
        mode: 'research',
        title: '菱形 DAG 级联测试',
        rootQuestion: '测试 P->C1->C2 与 P->C2 级联取消',
        genrePreset: 'worldbuilding-progressive',
        scalePreset: 'standard',
        status: 'awaiting-author',
        currentPhase: 'divergence',
        dualLoopRound: 0,
        activeSistersCount: 0,
        unreadResults: 0,
        pendingAuthorDecisionCount: 1,
        tokensSettled: 0,
        unlimitedCeiling: true,
        leaseHealth: 'healthy',
        artifactDirRelPath: 'research/diamond',
        createdAtMs: now,
        updatedAtMs: now,
      },
      config: {
        depth: 5,
        sisterParallel: 2,
        materialDocIds: [],
        budget: { unlimitedCeiling: true },
        roleModels: {},
      },
    });

    store.upsertNode({
      nodeId: 'n-p',
      runId,
      kind: 'fork_branch',
      depth: 1,
      realDepth: 1,
      nodeKind: 'possibility',
      lifecycleState: 'awaiting_author',
      status: 'blocked',
      title: 'P',
      question: 'QP',
      coveredByCardIds: [],
      parentNodeIds: [],
      updatedAtMs: now,
      pendingAuthorPrompt: { kind: 'divergence', summary: '待裁决' },
    });
    store.upsertNode({
      nodeId: 'n-c1',
      runId,
      kind: 'fork_branch',
      depth: 2,
      realDepth: 2,
      nodeKind: 'possibility',
      lifecycleState: 'planning',
      status: 'pending',
      title: 'C1',
      question: 'QC1',
      coveredByCardIds: [],
      parentNodeIds: ['n-p'],
      updatedAtMs: now,
    });
    store.upsertNode({
      nodeId: 'n-c2',
      runId,
      kind: 'join_merge',
      depth: 3,
      realDepth: 3,
      nodeKind: 'join',
      lifecycleState: 'planning',
      status: 'pending',
      title: 'C2',
      question: 'QC2',
      coveredByCardIds: [],
      parentNodeIds: ['n-p', 'n-c1'],
      updatedAtMs: now,
    });

    const ruled = store.resolveBranchRuling(runId, {
      nodeId: 'n-p',
      action: 'reject',
      overrideNote: '整支否决',
    });
    expect(ruled.ok).toBe(true);
    expect(store.getNode('n-p')?.lifecycleState).toBe('cancelled');
    expect(store.getNode('n-c1')?.lifecycleState).toBe('cancelled');
    expect(store.getNode('n-c2')?.lifecycleState).toBe('cancelled');

    // Part B: Failed sibling/parent node must prevent run from claiming 'completed' -> converges to 'partial'
    setDeepInquiryModelDriverForTests({
      supportsVisionForRole: () => false,
      async complete(input: InquiryModelCallInput): Promise<InquiryModelCallResult> {
        if (input.role === 'coordinator' && input.systemPrompt.includes('subtasks')) {
          if (input.userPrompt.includes('必败支线')) {
            return mockRes('{"subtasks": []}'); // Always fails schema validation
          }
          return mockRes(JSON.stringify({ subtasks: [{ title: '主查', question: '查证' }] }));
        }
        if (input.role === 'research') return mockRes('### 结论\n正常完成。');
        if (input.role === 'review') return mockRes(JSON.stringify({ contradictions: [] }));
        if (input.systemPrompt.includes('divergence')) {
          if (input.userPrompt.includes('当前节点（L0')) {
            return mockRes(
              JSON.stringify({
                gaps: [],
                possibilities: [
                  { title: '正常支线', question: '正常执行', pathKey: 'ok-branch' },
                  { title: '必败支线', question: '故意触发失败', pathKey: 'fail-branch' },
                ],
              }),
            );
          }
          return mockRes(JSON.stringify({ gaps: [], possibilities: [], options: [] }));
        }
        return mockRes('# 部分收束报告\n记录已完成与失败分支。');
      },
    });

    const partialCreated = await createInquiryRun({
      projectPath: projectRoot,
      title: '部分失败诚实收束测试',
      rootQuestion: '验证存在 failed 节点时不虚报 completed',
      executionMode: 'autonomous',
    });
    const partialDetail = await waitForInquiryRunIdle(projectRoot, partialCreated.run!.runId);
    expect(partialDetail.run?.status).toBe('partial');
    expect(partialDetail.nodes.some((n) => n.lifecycleState === 'failed')).toBe(true);
    expect(partialDetail.nodes.some((n) => n.lifecycleState === 'completed')).toBe(true);
  });

  it('enforces R18 dual-track isolation in getLivingGapTreeSnapshot including adult content stored only in inquiry_paths', () => {
    const projectRoot = makeTempProject('closure-w18a-p1-r18-');
    const doc = createEmptyProjectDocument('全龄连载书', 'novel');
    saveProject(projectRoot, doc);

    const store = getDeepInquiryStore(projectRoot);
    const now = Date.now();

    // Run 1: Clean summary/nodes, but inquiry_paths carries an ADULT_ONLY marker
    store.insertRun({
      summary: {
        runId: 'inq-adult-path',
        projectPath: projectRoot,
        slug: 'adult-path',
        mode: 'research',
        title: '常规标题',
        rootQuestion: '常规问题',
        genrePreset: 'worldbuilding-progressive',
        scalePreset: 'standard',
        status: 'completed',
        currentPhase: 'report',
        dualLoopRound: 0,
        activeSistersCount: 0,
        unreadResults: 0,
        pendingAuthorDecisionCount: 0,
        tokensSettled: 0,
        unlimitedCeiling: true,
        leaseHealth: 'healthy',
        artifactDirRelPath: 'research/adult-path',
        createdAtMs: now,
        updatedAtMs: now,
      },
      config: {
        depth: 5,
        sisterParallel: 2,
        materialDocIds: [],
        budget: { unlimitedCeiling: true },
        roleModels: {},
      },
    });
    store.upsertInquiryPath({
      runId: 'inq-adult-path',
      pathKey: 'secret-adult-branch',
      topic: '<!-- ADULT_ONLY --> 隐藏成人支线',
      kind: 'possibility',
      status: 'active',
    });

    // Run 2: Completely clean run
    store.insertRun({
      summary: {
        runId: 'inq-clean-path',
        projectPath: projectRoot,
        slug: 'clean-path',
        mode: 'research',
        title: '全龄正常推演',
        rootQuestion: '城邦贸易法则',
        genrePreset: 'worldbuilding-progressive',
        scalePreset: 'standard',
        status: 'completed',
        currentPhase: 'report',
        dualLoopRound: 0,
        activeSistersCount: 0,
        unreadResults: 0,
        pendingAuthorDecisionCount: 0,
        tokensSettled: 0,
        unlimitedCeiling: true,
        leaseHealth: 'healthy',
        artifactDirRelPath: 'research/clean-path',
        createdAtMs: now,
        updatedAtMs: now,
      },
      config: {
        depth: 5,
        sisterParallel: 2,
        materialDocIds: [],
        budget: { unlimitedCeiling: true },
        roleModels: {},
      },
    });

    expect(
      getLivingGapTreeSnapshot({ projectPath: projectRoot, runId: 'inq-adult-path' }),
    ).toBeUndefined();
    expect(getInquiryRunDetail({ projectPath: projectRoot, runId: 'inq-adult-path' }).ok).toBe(
      false,
    );
    expect(
      getLivingGapTreeSnapshot({ projectPath: projectRoot, runId: 'inq-clean-path' }),
    ).toBeDefined();
  });

  it('does not re-suspend an approved reframe in an infinite loop, and defers forceFinalize possibilities into inquiry_paths', async () => {
    const projectRoot = makeTempProject('closure-w18a-p1-reframe-');

    setDeepInquiryModelDriverForTests({
      supportsVisionForRole: () => false,
      async complete(input: InquiryModelCallInput): Promise<InquiryModelCallResult> {
        if (input.role === 'coordinator' && input.systemPrompt.includes('subtasks')) {
          // Always emits reframedQuestion on L0 — must suspend ONCE, and NOT loop after author ruling!
          const isRoot = input.userPrompt.includes('当前节点深度：L0');
          return mockRes(
            JSON.stringify({
              subtasks: [{ title: '核查卡', question: '核实核心前提' }],
              ...(isRoot
                ? {
                    reframedQuestion: {
                      summary: '该设定可能推翻原根前提',
                      proposedQuestion: '建议重构根问题',
                    },
                  }
                : {}),
            }),
          );
        }
        if (input.role === 'research') return mockRes('### 结论\n完成核查。');
        if (input.role === 'review') return mockRes(JSON.stringify({ contradictions: [] }));
        if (input.systemPrompt.includes('divergence')) {
          if (input.userPrompt.includes('当前节点（L0')) {
            // Settle 93,000 tokens out of 100,000 softCeiling so L1 enters `forceFinalize` (>= 92% hardRatio)
            // while still having 7,000 tokens of headroom to finish L1 cleanly!
            return mockRes(
              JSON.stringify({
                gaps: [],
                possibilities: [
                  { title: 'L1 常规子支线', question: '继续推演 L1', pathKey: 'l1-child' },
                ],
              }),
              93_000,
            );
          }
          // On L1 (`forceFinalize === true`), still emit a possibility -> must be deferred as `limit_reached:nodes`, NOT dropped!
          return mockRes(
            JSON.stringify({
              gaps: [],
              possibilities: [
                {
                  title: '收尾期新增的 L2 候选',
                  question: '等待提限后展开',
                  pathKey: 'l2-deferred-at-finalize',
                },
              ],
            }),
          );
        }
        return mockRes('# 推演收束报告\n完成。');
      },
    });

    const created = await createInquiryRun({
      projectPath: projectRoot,
      title: 'Reframe 防死循环与收尾延迟入库测试',
      rootQuestion: '检验 reframe 放行后不循环，且 forceFinalize 不静默丢弃候选',
      executionMode: 'autonomous',
      maxNodes: 20,
      maxDepth: 5,
      budget: {
        unlimitedCeiling: false,
        softCeilingTokens: 100_000,
      },
    });
    const runId = created.run!.runId;

    const suspended = await waitForInquiryRunIdle(projectRoot, runId);
    expect(suspended.run?.status).toBe('awaiting-author');
    const rootNode = suspended.nodes[0]!;
    expect(rootNode.pendingAuthorPrompt?.kind).toBe('reframe');

    const approved = await submitInquiryBranchRuling({
      projectPath: projectRoot,
      runId,
      nodeId: rootNode.nodeId,
      action: 'approve',
      overrideNote: '维持原前提继续执行',
    });
    expect(approved.ok).toBe(true);

    const settled = await waitForInquiryRunIdle(projectRoot, runId);
    // Must NOT loop back to awaiting-author; settles cleanly to partial because L2 possibility was deferred!
    expect(settled.run?.status).toBe('partial');
    expect(settled.nodes.find((n) => n.nodeId === rootNode.nodeId)?.lifecycleState).toBe(
      'completed',
    );
    const deferredAtFinalize = (settled.paths ?? []).find(
      (p) => p.pathKey === 'l2-deferred-at-finalize' && p.status === 'deferred',
    );
    expect(deferredAtFinalize).toBeDefined();
    expect(deferredAtFinalize?.reason).toContain('limit_reached:nodes');
  });
});
