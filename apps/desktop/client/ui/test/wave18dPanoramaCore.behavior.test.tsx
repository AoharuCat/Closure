// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  CoverageMapAuditReport,
  DeepInquiryDetailResult,
  DeepInquiryRunSummary,
  DeepReadingDetailResult,
  ExpertProfileCatalogItem,
  LivingGapTreeSnapshot,
  ReadingDagGraphSnapshot,
} from '@closure/shared-contracts';
import { DeepCreativeView } from '../src/features/deep-creative/DeepCreativeView';
import { DeepReadWorkspace } from '../src/features/deep-creative/v2/DeepReadWorkspace';
import { HotLimitsAndPlanDrawer } from '../src/features/deep-creative/v2/HotLimitsAndPlanDrawer';
import { InquiryDagCanvas } from '../src/features/deep-creative/v2/InquiryDagCanvas';
import {
  DEEP_CREATIVE_HANDOFF_WINDOW_KEY,
  dispatchDeepCreativeHandoff,
} from '../src/features/deep-creative/v2/deepCreativeHandoff';
import { AgentPanel } from '../src/features/agent-panel/AgentPanel';
import { AgentInput } from '../src/features/agent-panel/AgentInput';
import { MethodologyPicker } from '../src/features/agent-panel/MethodologyPicker';
import { useAppStore } from '../src/shared/store/appStore';
import { useModalStackStore } from '../src/shared/store/modalStackStore';

class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
if (typeof window !== 'undefined' && typeof window.ResizeObserver !== 'function') {
  Object.defineProperty(window, 'ResizeObserver', {
    value: ResizeObserverStub,
    configurable: true,
    writable: true,
  });
}

const PROJECT_PATH = '/proj/wave18d-panorama';
const initialState = useAppStore.getState();

function makeRunSummary(overrides: Partial<DeepInquiryRunSummary> = {}): DeepInquiryRunSummary {
  return {
    runId: 'inq-w18d',
    projectPath: PROJECT_PATH,
    slug: '20261202-living-gap-tree',
    mode: 'research',
    title: '北方港城走私链与军饷缺口推演',
    rootQuestion: '寒潮封港后走私银路如何反噬边军补给？',
    genrePreset: 'worldbuilding-progressive',
    scalePreset: 'deep',
    status: 'awaiting-author',
    currentPhase: 'cards',
    dualLoopRound: 3,
    activeSistersCount: 2,
    unreadResults: 0,
    pendingAuthorDecisionCount: 1,
    tokensSettled: 128_000,
    unlimitedCeiling: true,
    leaseHealth: 'healthy',
    maxDepthReached: 2,
    totalNodesCount: 4,
    runtimeLimits: {
      maxDepth: 5,
      maxNodes: 60,
      cardsPerNode: 4,
      maxFollowups: 3,
      maxRevisions: 3,
      parallelNodes: 2,
      sisterParallel: 3,
      executionMode: 'guided_per_level',
    },
    artifactDirRelPath: 'research/20261202-living-gap-tree',
    createdAtMs: 1_700_000_000_000,
    updatedAtMs: 1_700_000_090_000,
    ...overrides,
  };
}

function makeLivingGapTree(runId = 'inq-w18d'): LivingGapTreeSnapshot {
  return {
    runId,
    title: '北方港城走私链与军饷缺口推演',
    status: 'awaiting-author',
    executionMode: 'guided_per_level',
    limits: {
      maxDepth: 5,
      maxNodes: 60,
      cardsPerNode: 4,
      maxFollowups: 3,
      maxRevisions: 3,
      parallelNodes: 2,
      sisterParallel: 3,
      executionMode: 'guided_per_level',
    },
    currentMaxDepthReached: 2,
    totalNodes: 4,
    activeNodes: 1,
    completedNodes: 2,
    awaitingAuthorNodes: 1,
    deferredPathsCount: 0,
    rejectedPathsCount: 1,
    userInstructions: ['不得改动第二卷已锁定的航期设定'],
    nodes: [
      {
        nodeId: 'n-root',
        title: '封港引发的军饷断裂链',
        question: '封港如何传导至前线？',
        nodeKind: 'root',
        realDepth: 0,
        lifecycleState: 'completed',
        parentNodeIds: [],
        blockedByNodeIds: [],
        completedCardCount: 2,
        totalCardCount: 2,
      },
      {
        nodeId: 'n-gap-1',
        title: '港务司暗税分成机制',
        question: '港务司如何向走私商抽成？',
        nodeKind: 'gap',
        realDepth: 1,
        lifecycleState: 'awaiting_author',
        parentNodeIds: ['n-root'],
        blockedByNodeIds: [],
        pendingAuthorPrompt: {
          kind: 'locked_canon',
          summary: '调整港务司抽成比例会触及已锁定的税率设定，请确认是否放行改写。',
          candidateImpact: '影响第12章商队谈判筹码',
          lockedFieldKeys: ['world.harbor_tariff_rate'],
          options: [
            { optionId: 'opt-keep', label: '维持原税率改走暗账', recommended: true },
            { optionId: 'opt-raise', label: '临时加征战时港口税' },
          ],
        },
        completedCardCount: 1,
        totalCardCount: 2,
      },
      {
        nodeId: 'n-poss-1',
        title: '边军私铸铜钱风险',
        question: '边军自铸劣币会否引发民变？',
        nodeKind: 'possibility',
        realDepth: 1,
        lifecycleState: 'executing',
        parentNodeIds: ['n-root'],
        blockedByNodeIds: [],
        completedCardCount: 1,
        totalCardCount: 3,
      },
      {
        nodeId: 'n-join-2',
        title: '税率与劣币合流危机',
        question: '双线危机叠加后的冬季爆发点',
        nodeKind: 'join',
        realDepth: 2,
        lifecycleState: 'completed',
        parentNodeIds: ['n-gap-1', 'n-poss-1'],
        blockedByNodeIds: [],
        completedCardCount: 2,
        totalCardCount: 2,
      },
    ],
    awaitingPrompts: [
      {
        nodeId: 'n-gap-1',
        title: '港务司暗税分成机制',
        realDepth: 1,
        prompt: {
          kind: 'locked_canon',
          summary: '调整港务司抽成比例会触及已锁定的税率设定，请确认是否放行改写。',
          candidateImpact: '影响第12章商队谈判筹码',
          lockedFieldKeys: ['world.harbor_tariff_rate'],
          options: [
            { optionId: 'opt-keep', label: '维持原税率改走暗账', recommended: true },
            { optionId: 'opt-raise', label: '临时加征战时港口税' },
          ],
        },
      },
    ],
    paths: [
      {
        runId,
        pathKey: 'path-foreign-loan',
        topic: '引入南洋海商紧急外债',
        kind: 'possibility',
        status: 'rejected_with_reason',
        reason: '与前期封海孤立背景矛盾',
        authorConstraint: '第三卷结束前不得出现外部海权势力直接介入',
        nodeId: 'n-gap-1',
        createdAtMs: 1_700_000_010_000,
        updatedAtMs: 1_700_000_050_000,
      },
    ],
    compactMarkdown: '# Living Gap Tree',
    generatedAtMs: 1_700_000_090_000,
  };
}

function makeCoverageAudit(runId = 'inq-w18d'): CoverageMapAuditReport {
  return {
    runId,
    auditMethod: 'semantic_gap_tree_presuppose',
    overallClosureRate: 78,
    completedNodes: 2,
    totalNodes: 4,
    verifiedCards: 5,
    totalCards: 7,
    openGapsCount: 2,
    deferredPathsCount: 0,
    rejectedPathsCount: 1,
    unresolvedContradictionsCount: 1,
    dimensions: [
      {
        dimension: 'rulesAndCost',
        label: '规则与代价',
        closureScore: 84,
        verifiedEvidenceCount: 3,
        openGapCount: 1,
        unresolvedContradictionCount: 0,
        blindSpots: ['封港后冰面陆运损耗率尚未量化'],
        presuppositionCount: 1,
      },
      {
        dimension: 'factionsAndStakes',
        label: '势力与筹码',
        closureScore: 72,
        verifiedEvidenceCount: 2,
        openGapCount: 1,
        unresolvedContradictionCount: 1,
        blindSpots: ['盐铁使与节度使的暗约底线缺失'],
        presuppositionCount: 1,
      },
    ],
    presuppositionSymptoms: [
      {
        symptomId: 'sym-ice-road',
        dimension: 'rulesAndCost',
        premise: '默认封港期间完全无替代陆路商道',
        unexaminedRisk: '若存在冰封河道雪橇运输，断炊时间线会整体后移',
        severity: 'high',
        evidenceNodeIds: ['n-root'],
        suggestedProbe: '核查北境冬季冰河雪橇运力能否支撑边军三成粮草？',
      },
    ],
    blindSpots: ['封港后冰面陆运损耗率尚未量化'],
    legacyScores: {
      rulesAndCost: 84,
      factionsAndStakes: 72,
      dailyTexture: 50,
      historyAndTaboos: 60,
      narrativeHooks: 70,
    },
    summaryMarkdown: '## Coverage Audit',
    generatedAtMs: 1_700_000_090_000,
  };
}

function makeDetail(run: DeepInquiryRunSummary): DeepInquiryDetailResult {
  return {
    ok: true,
    run,
    nodes: [
      {
        nodeId: 'n-root',
        runId: run.runId,
        kind: 'plan',
        depth: 0,
        realDepth: 0,
        status: 'completed',
        lifecycleState: 'completed',
        title: '封港引发的军饷断裂链',
        question: '封港如何传导至前线？',
        coveredByCardIds: ['card-1'],
        coverageStatus: 'verified',
        canonicalRuling: {
          action: 'approve',
          authorConstraints: ['航期严格锁定为45日'],
          decidedAtMs: 1_700_000_030_000,
        },
        updatedAtMs: 1_700_000_030_000,
      },
      {
        nodeId: 'n-gap-1',
        runId: run.runId,
        kind: 'fork_branch',
        depth: 1,
        realDepth: 1,
        status: 'blocked',
        lifecycleState: 'awaiting_author',
        title: '港务司暗税分成机制',
        question: '港务司如何向走私商抽成？',
        coveredByCardIds: ['card-1'],
        updatedAtMs: 1_700_000_050_000,
      },
    ],
    edges: [{ fromNodeId: 'n-root', toNodeId: 'n-gap-1', edgeKind: 'fork' }],
    cards: [
      {
        cardId: 'card-1',
        runId: run.runId,
        nodeId: 'n-gap-1',
        sisterId: 'sister-tax',
        sisterPersona: '财政考据官',
        question: '核实港口暗税与盐引折色',
        status: 'completed',
        summaryExcerpt: '暗税主要通过船引虚报吨位实现。',
        updatedAtMs: 1_700_000_060_000,
      },
    ],
    contradictions: [],
    divergenceOptions: [],
    consultations: [],
    steerReceipts: [],
    sources: [],
    livingGapTree: makeLivingGapTree(run.runId),
    coverageAudit: makeCoverageAudit(run.runId),
  };
}

function makeReadingGraph(): ReadingDagGraphSnapshot {
  return {
    sessionId: 'read-dag-1',
    title: '《盐铁论》多视角共读',
    docIds: ['doc-salt'],
    status: 'active',
    turnCount: 2,
    rootTurnIds: ['turn-1'],
    leafTurnIds: ['turn-2'],
    lenses: ['财政制度', '叙事冲突'],
    forkCount: 1,
    compareCount: 0,
    rereadCount: 0,
    presupposeCount: 0,
    turns: [
      {
        turnId: 'turn-1',
        sessionId: 'read-dag-1',
        actionKind: 'overview',
        notesMarkdown: '首轮全篇鸟瞰。',
        citations: [],
        parentTurnIds: [],
        lens: '财政制度',
        derivesKind: 'linear',
        relationEdges: [],
        createdAtMs: 1_700_000_010_000,
      },
      {
        turnId: 'turn-2',
        sessionId: 'read-dag-1',
        actionKind: 'reconstruct',
        notesMarkdown: '从叙事冲突视角分叉拆解。',
        citations: [],
        parentTurnIds: ['turn-1'],
        lens: '叙事冲突',
        derivesKind: 'fork',
        relationEdges: [
          { fromTurnId: 'turn-1', toTurnId: 'turn-2', kind: 'fork', lens: '叙事冲突' },
        ],
        createdAtMs: 1_700_000_020_000,
      },
    ],
    edges: [{ fromTurnId: 'turn-1', toTurnId: 'turn-2', kind: 'fork', lens: '叙事冲突' }],
    updatedAtMs: 1_700_000_020_000,
  };
}

function makeReadingDetail(): DeepReadingDetailResult {
  const graph = makeReadingGraph();
  return {
    ok: true,
    session: {
      sessionId: graph.sessionId,
      projectPath: PROJECT_PATH,
      slug: 'salt-dag',
      title: graph.title,
      docIds: graph.docIds,
      status: 'active',
      turnCount: graph.turns.length,
      artifactDirRelPath: 'reading/salt-dag',
      createdAtMs: 1_700_000_000_000,
      updatedAtMs: 1_700_000_020_000,
    },
    currentPageText: '大夫曰：匈奴背叛不臣，数为寇暴于边鄙。',
    currentPhysicalPage: 3,
    currentPrintedPage: '1',
    turns: graph.turns,
  };
}

describe('Wave 18D Panorama Core UI Behavior', () => {
  let mockDeepInquiry: Record<string, ReturnType<typeof vi.fn>>;

  beforeEach(() => {
    cleanup();
    useAppStore.setState(initialState, true);
    delete (window as unknown as Record<string, unknown>)[DEEP_CREATIVE_HANDOFF_WINDOW_KEY];

    const run = makeRunSummary();
    const detail = makeDetail(run);
    const tree = makeLivingGapTree(run.runId);
    const audit = makeCoverageAudit(run.runId);
    const readingDetail = makeReadingDetail();
    const readingGraph = makeReadingGraph();

    mockDeepInquiry = {
      createRun: vi.fn().mockResolvedValue({ ok: true, run }),
      listRuns: vi.fn().mockResolvedValue({ ok: true, runs: [run] }),
      getRunDetail: vi.fn().mockResolvedValue(detail),
      controlRun: vi.fn().mockResolvedValue({ ok: true, run }),
      sendSteerMessage: vi.fn().mockResolvedValue({ ok: true }),
      markSeen: vi.fn().mockResolvedValue({ ok: true }),
      submitDecision: vi.fn().mockResolvedValue({ ok: true, detail }),
      consultCard: vi.fn().mockResolvedValue({ ok: true }),
      promoteConsultation: vi.fn().mockResolvedValue(detail),
      stageApplyPlan: vi.fn().mockResolvedValue({ ok: true, stagedCount: 0 }),
      startReading: vi.fn().mockResolvedValue(readingDetail),
      runReadingAction: vi.fn().mockResolvedValue(readingDetail),
      listReadingSessions: vi
        .fn()
        .mockResolvedValue({ ok: true, sessions: [readingDetail.session!] }),
      getReadingDetail: vi.fn().mockResolvedValue(readingDetail),
      promoteNoteToInquiry: vi.fn().mockResolvedValue({ ok: true, run }),
      dispatchCardBoard: vi.fn().mockResolvedValue({
        ok: true,
        runId: 'b1',
        boardTitle: 'b',
        status: 'running',
        cards: [],
      }),
      onEvent: vi.fn().mockReturnValue(() => {}),
      // Wave 18D 6 deepInquiry IPC methods
      getLivingGapTree: vi.fn().mockResolvedValue({
        ok: true,
        livingGapTree: tree,
        coverageAudit: audit,
      }),
      updateLimits: vi.fn().mockResolvedValue({ ok: true, run }),
      planChange: vi.fn().mockImplementation(async (input) => {
        if (input.op.op === 'consult') {
          return {
            ok: true,
            consultation: {
              consultationId: 'c-w18',
              cardId: input.op.cardId,
              runId: input.runId,
              question: input.op.question,
              answerMarkdown: '专家短咨询答复：冰河雪橇运力最多补齐两成军粮。',
              createdAtMs: Date.now(),
            },
          };
        }
        return { ok: true, affectedCardId: 'card-new', livingGapTree: tree };
      }),
      branchRuling: vi.fn().mockResolvedValue({ ok: true, detail }),
      readingDagAction: vi.fn().mockImplementation(async (input) => {
        if (input.action === 'graph') {
          return { ok: true, graph: readingGraph };
        }
        return {
          ok: true,
          session: readingDetail.session,
          graph: {
            ...readingGraph,
            forkCount:
              input.action === 'fork' ? readingGraph.forkCount + 1 : readingGraph.forkCount,
            compareCount:
              input.action === 'compare'
                ? readingGraph.compareCount + 1
                : readingGraph.compareCount,
            rereadCount:
              input.action === 'reread' ? readingGraph.rereadCount + 1 : readingGraph.rereadCount,
            presupposeCount:
              input.action === 'presuppose'
                ? readingGraph.presupposeCount + 1
                : readingGraph.presupposeCount,
          },
        };
      }),
      listExpertProfiles: vi.fn().mockResolvedValue({
        ok: true,
        profiles: [
          {
            id: 'exp-clean',
            name: '财政制度考据官',
            focusDimension: '盐铁与军费账目',
            roleKind: 'verifier',
            describe: '交叉核验古代财政账簿与折色率',
            domainTags: ['finance'],
            supportsLocalWorkFastPath: true,
            source: 'builtin',
            securityVerdict: 'clean',
            securityFindings: [],
            blockedReasons: [],
            warnings: [],
            selectable: true,
          },
          {
            id: 'exp-warn',
            name: '外挂史料检索员',
            focusDimension: '外部引文溯源',
            roleKind: 'reader',
            describe: '深度检索引文与版本差异',
            domainTags: ['archive'],
            supportsLocalWorkFastPath: false,
            source: 'project',
            securityVerdict: 'warn',
            securityFindings: [],
            blockedReasons: [],
            warnings: ['包含较宽泛的检索指令措辞'],
            selectable: true,
          },
          {
            id: 'exp-blocked',
            name: '越权指令注入样本',
            focusDimension: '禁用样例',
            roleKind: 'explorer',
            describe: '应被安全扫描拦截',
            domainTags: ['unsafe'],
            supportsLocalWorkFastPath: false,
            source: 'user',
            securityVerdict: 'blocked',
            securityFindings: [],
            blockedReasons: ['命中提示词越权注入规则'],
            warnings: [],
            selectable: false,
          },
        ] satisfies ExpertProfileCatalogItem[],
      }),
    };

    (window as unknown as { closureDesktop: Record<string, unknown> }).closureDesktop = {
      deepInquiry: mockDeepInquiry,
      research: { activityList: vi.fn().mockResolvedValue([]) },
    };

    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      currentProject: {
        projectId: 'p-w18d',
        path: PROJECT_PATH,
        name: 'Wave18DNovel',
        createdAt: '2026-12-02T00:00:00Z',
        updatedAt: '2026-12-02T00:00:00Z',
      } as never,
    });
  });

  afterEach(() => {
    cleanup();
    delete (window as unknown as Record<string, unknown>)[DEEP_CREATIVE_HANDOFF_WINDOW_KEY];
  });

  it('renders Living Gap Tree Panorama (multi-depth, join, canonical lock, paths ledger reopen), non-blocking BranchRulingStrip, Hot Limits/Plan Drawer, and Semantic Coverage Audit with Pull-to-Chat', async () => {
    render(<DeepCreativeView onClose={vi.fn()} />);

    const runRow = await screen.findByText('北方港城走私链与军饷缺口推演');
    fireEvent.click(runRow.closest('button')!);

    // Living Gap Tree Panorama renders multi-depth lanes, multi-parent join badge, and canonical lock badge
    expect(await screen.findByTestId('di-living-gap-tree-panorama')).toBeTruthy();
    expect(document.querySelector('[data-panorama-depth="0"]')).toBeTruthy();
    expect(document.querySelector('[data-panorama-depth="1"]')).toBeTruthy();
    expect(document.querySelector('[data-panorama-depth="2"]')).toBeTruthy();
    expect(screen.getByTestId('di-node-join-badge-n-join-2')).toBeTruthy();
    expect(screen.getByTestId('di-node-canonical-badge-n-root')).toBeTruthy();

    // Paths Ledger displays rejection reason + author constraint and supports reopen with rebuttalToReason
    expect(screen.getByTestId('di-paths-ledger')).toBeTruthy();
    expect(screen.getByText(/第三卷结束前不得出现外部海权势力直接介入/)).toBeTruthy();
    fireEvent.click(screen.getByTestId('di-path-reopen-btn-path-foreign-loan'));
    fireEvent.change(screen.getByTestId('di-path-reopen-input-path-foreign-loan'), {
      target: { value: '新增暗线：仅由流亡海商私下借贷，不涉及海权势力介入' },
    });
    fireEvent.click(screen.getByTestId('di-path-reopen-confirm-path-foreign-loan'));
    await waitFor(() => {
      expect(mockDeepInquiry.branchRuling).toHaveBeenCalledWith(
        expect.objectContaining({
          projectPath: PROJECT_PATH,
          runId: 'inq-w18d',
          pathKey: 'path-foreign-loan',
          action: 'reopen',
          rebuttalToReason: '新增暗线：仅由流亡海商私下借贷，不涉及海权势力介入',
        }),
      );
    });

    // Non-blocking BranchRulingStrip supports reject (with reason + hard constraint) and approve
    expect(screen.getByTestId('di-branch-ruling-strip')).toBeTruthy();
    fireEvent.click(screen.getByTestId('di-ruling-reject-btn'));
    fireEvent.change(screen.getByTestId('di-ruling-reason-input'), {
      target: { value: '港口税率不可临时改动' },
    });
    fireEvent.change(screen.getByTestId('di-ruling-constraint-input'), {
      target: { value: '严禁修改既定税率表' },
    });
    fireEvent.click(screen.getByTestId('di-ruling-confirm-btn'));
    await waitFor(() => {
      expect(mockDeepInquiry.branchRuling).toHaveBeenCalledWith(
        expect.objectContaining({
          runId: 'inq-w18d',
          nodeId: 'n-gap-1',
          action: 'reject',
          reason: '港口税率不可临时改动',
          authorConstraint: '严禁修改既定税率表',
        }),
      );
    });

    // Open Hot Limits & Plan Change Drawer (registers in modalStackStore)
    fireEvent.click(screen.getByTestId('di-open-hot-controls-btn'));
    expect(await screen.findByTestId('di-hot-controls-drawer')).toBeTruthy();
    expect(
      useModalStackStore.getState().entries.some((e) => e.id === 'di-hot-controls-inq-w18d'),
    ).toBe(true);

    fireEvent.change(screen.getByTestId('di-limit-max-depth-input'), { target: { value: '8' } });
    fireEvent.change(screen.getByTestId('di-limit-max-nodes-input'), { target: { value: '120' } });
    fireEvent.change(screen.getByTestId('di-limit-execution-mode-select'), {
      target: { value: 'autonomous' },
    });
    fireEvent.click(screen.getByTestId('di-apply-limits-btn'));
    await waitFor(() => {
      expect(mockDeepInquiry.updateLimits).toHaveBeenCalledWith(
        expect.objectContaining({
          projectPath: PROJECT_PATH,
          runId: 'inq-w18d',
          limitsPatch: expect.objectContaining({
            maxDepth: 8,
            maxNodes: 120,
            executionMode: 'autonomous',
          }),
        }),
      );
    });

    // Plan change: consult
    fireEvent.change(screen.getByTestId('di-plan-op-select'), { target: { value: 'consult' } });
    fireEvent.change(screen.getByTestId('di-plan-question-input'), {
      target: { value: '冰河雪橇运力究竟够不够？' },
    });
    fireEvent.click(screen.getByTestId('di-apply-plan-btn'));
    await waitFor(() => {
      expect(mockDeepInquiry.planChange).toHaveBeenCalledWith(
        expect.objectContaining({
          runId: 'inq-w18d',
          op: expect.objectContaining({
            op: 'consult',
            cardId: 'card-1',
            question: '冰河雪橇运力究竟够不够？',
          }),
        }),
      );
    });
    expect(await screen.findByTestId('di-hot-consult-result')).toBeTruthy();

    // Switch to Semantic Coverage Audit tab -> real closure rate + presuppose symptom + Pull-to-Chat
    fireEvent.click(screen.getByTestId('di-tab-coverage'));
    expect(await screen.findByTestId('di-semantic-coverage-audit')).toBeTruthy();
    expect(screen.getByTestId('di-coverage-overall-rate').textContent).toContain('78%');
    expect(screen.getByTestId('di-presuppose-symptoms')).toBeTruthy();

    const handoffSpy = vi.fn();
    window.addEventListener('closure:deep-inquiry-handoff', handoffSpy);
    fireEvent.click(screen.getByTestId('di-symptom-pull-chat-sym-ice-road'));
    window.removeEventListener('closure:deep-inquiry-handoff', handoffSpy);

    expect(handoffSpy).toHaveBeenCalledTimes(1);
    const pendingHandoff = (
      window as unknown as Record<string, { target: string; prompt?: string }>
    )[DEEP_CREATIVE_HANDOFF_WINDOW_KEY];
    expect(pendingHandoff?.target).toBe('leader_chat');
    expect(pendingHandoff?.prompt).toContain('冰河雪橇运力');
  });

  it('upgrades DeepReadWorkspace with Reading DAG graph, Fork/Compare/Reread/Presuppose actions, and cold-mount deep_read_dag handoff', async () => {
    // Seed cold-mount handoff before mounting DeepReadWorkspace
    (window as unknown as Record<string, unknown>)[DEEP_CREATIVE_HANDOFF_WINDOW_KEY] = {
      target: 'deep_read_dag',
      materialId: 'doc-salt',
      materialTitle: '古代盐铁论.pdf',
      sourceLabel: '资料库',
    };

    render(<DeepReadWorkspace />);

    // Cold-mount handoff banner shown & global handoff cleared
    expect(await screen.findByTestId('di-read-handoff-banner')).toBeTruthy();
    expect(
      (window as unknown as Record<string, unknown>)[DEEP_CREATIVE_HANDOFF_WINDOW_KEY],
    ).toBeUndefined();

    // Open existing session to verify Reading DAG graph & all 4 operations
    const sessBtn = await screen.findByText('《盐铁论》多视角共读');
    fireEvent.click(sessBtn.closest('button')!);

    expect(await screen.findByTestId('di-reading-dag-graph')).toBeTruthy();
    expect(screen.getByTestId('di-dag-lens-turn-2').textContent).toContain('叙事冲突');

    // 1. Fork multi-lens
    fireEvent.click(screen.getByTestId('di-turn-fork-turn-1'));
    fireEvent.change(screen.getByTestId('di-turn-dag-input-turn-1'), {
      target: { value: '经济代价, 人物潜台词' },
    });
    fireEvent.click(screen.getByTestId('di-turn-dag-submit-turn-1'));
    await waitFor(() => {
      expect(mockDeepInquiry.readingDagAction).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'fork',
          sessionId: 'read-dag-1',
          sourceTurnId: 'turn-1',
          lenses: ['经济代价', '人物潜台词'],
        }),
      );
    });

    // 2. Compare multi-parent
    fireEvent.click(screen.getByTestId('di-turn-compare-turn-1'));
    fireEvent.click(screen.getByTestId('di-turn-compare-turn-2'));
    fireEvent.click(screen.getByTestId('di-reading-dag-compare-run-btn'));
    await waitFor(() => {
      expect(mockDeepInquiry.readingDagAction).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'compare',
          sessionId: 'read-dag-1',
          parentTurnIds: ['turn-1', 'turn-2'],
        }),
      );
    });

    // 3. Reread with new lens
    fireEvent.click(screen.getByTestId('di-turn-reread-turn-2'));
    fireEvent.change(screen.getByTestId('di-turn-dag-input-turn-2'), {
      target: { value: '反派军需官视角' },
    });
    fireEvent.click(screen.getByTestId('di-turn-dag-submit-turn-2'));
    await waitFor(() => {
      expect(mockDeepInquiry.readingDagAction).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'reread',
          sessionId: 'read-dag-1',
          sourceTurnId: 'turn-2',
          lens: '反派军需官视角',
        }),
      );
    });

    // 4. Presuppose hidden premise
    fireEvent.click(screen.getByTestId('di-turn-presuppose-turn-1'));
    fireEvent.click(screen.getByTestId('di-turn-dag-submit-turn-1'));
    await waitFor(() => {
      expect(mockDeepInquiry.readingDagAction).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'presuppose',
          sessionId: 'read-dag-1',
          sourceTurnId: 'turn-1',
        }),
      );
    });
  });

  it('keeps DeepInquiryFocusStrip silent when idle, surfaces live awaiting branch without hijacking tab, and pre-fills AgentInput without auto-sending', async () => {
    const sendAgentMessage = vi.fn().mockResolvedValue(true);
    mockDeepInquiry.listRuns.mockResolvedValue({ ok: true, runs: [] });
    useAppStore.setState({
      diRuns: [],
      agentMessages: [],
      activeSessionRunning: false,
      agentSessionId: 'sess-1',
      sendAgentMessage,
      loadAgentSkills: vi.fn().mockResolvedValue(undefined),
      loadAgentBgTasks: vi.fn().mockResolvedValue(undefined),
      loadInterruptedWork: vi.fn().mockResolvedValue(undefined),
      dcLoadActivities: vi.fn().mockResolvedValue(undefined),
    } as never);

    render(<AgentPanel />);

    // Silent-by-default: zero placeholder when no active/awaiting run exists
    expect(screen.queryByTestId('agent-di-focus-strip')).toBeNull();

    // Inject active awaiting-author run + trigger branch-awaiting-author milestone refresh
    const awaitingRun = makeRunSummary();
    mockDeepInquiry.listRuns.mockResolvedValue({ ok: true, runs: [awaitingRun] });
    act(() => {
      useAppStore.setState({ diRuns: [awaitingRun] });
      useAppStore.getState().diApplyStreamEvent({
        projectPath: PROJECT_PATH,
        runId: awaitingRun.runId,
        kind: 'inquiry_milestone',
        nodeId: 'n-gap-1',
        promptSummary: '税率锁定冲突待确认',
        timestampMs: Date.now(),
      });
    });

    expect(await screen.findByTestId('agent-di-focus-strip')).toBeTruthy();
    expect(await screen.findByTestId('agent-di-focus-branch-summary')).toBeTruthy();

    // Clicking "在对话中回应" pre-fills composer without auto-sending or switching away from chat
    fireEvent.click(screen.getByTestId('agent-di-focus-reply-chat'));
    const textarea = document.querySelector<HTMLTextAreaElement>('.agent-input-textarea');
    expect(textarea?.value).toContain('港务司暗税分成机制');
    expect(sendAgentMessage).not.toHaveBeenCalled();

    // Verify cold-mount leader_chat handoff directly on AgentInput also consumes and clears global payload
    cleanup();
    dispatchDeepCreativeHandoff({
      target: 'leader_chat',
      prompt: '请帮我评估这条跨页深挖问题',
      sourceLabel: '设定页',
    });
    render(<AgentInput />);
    const coldTextarea = document.querySelector<HTMLTextAreaElement>('.agent-input-textarea');
    expect(coldTextarea?.value).toContain('请帮我评估这条跨页深挖问题');
    expect(
      (window as unknown as Record<string, unknown>)[DEEP_CREATIVE_HANDOFF_WINDOW_KEY],
    ).toBeUndefined();
  });

  it('shows 2-layer Expert Profiles & /learn badge in MethodologyPicker with silent clean, warn notice, and disabled blocked profile', async () => {
    useAppStore.setState({
      agentSkills: [
        {
          name: 'salt-crisis-method',
          kind: 'methodology',
          source: 'project',
          location: '/proj/wave18d-panorama/.closure/skills/learned-abc1234567/SKILL.md',
          format: 'directory',
          capabilities: [],
          description: '从共读中结晶的危机推演法',
          learned: true,
        },
        {
          name: 'ordinary-project-method',
          kind: 'methodology',
          source: 'project',
          location: '/proj/wave18d-panorama/.closure/skills/ordinary-project-method/SKILL.md',
          format: 'directory',
          capabilities: [],
          description: '普通项目方法论',
        },
      ],
      agentSkillError: null,
      loadAgentSkills: vi.fn().mockResolvedValue(undefined),
      sendAgentMessage: vi.fn().mockResolvedValue(true),
      activeSessionRunning: false,
      agentViewReadonly: false,
    } as never);

    const onClose = vi.fn();
    render(<MethodologyPicker onClose={onClose} />);

    expect(await screen.findByTestId('agent-expert-profiles-section')).toBeTruthy();
    // Learned crystallized skill badge visible ONLY on real learned skill (learned: true / learned-*)
    expect(screen.getAllByText('经验结晶')).toHaveLength(1);

    // Clean profile: silent-by-default (zero security badge)
    expect(screen.queryByTestId('agent-expert-security-exp-clean')).toBeNull();
    expect(
      (screen.getByTestId('agent-expert-invoke-exp-clean') as HTMLButtonElement).disabled,
    ).toBe(false);

    // Warn profile: restrained warning badge + still selectable
    expect(screen.getByTestId('agent-expert-security-exp-warn')).toBeTruthy();
    expect((screen.getByTestId('agent-expert-invoke-exp-warn') as HTMLButtonElement).disabled).toBe(
      false,
    );

    // Blocked profile: danger badge + disabled button + explicit reason
    expect(screen.getByTestId('agent-expert-security-exp-blocked')).toBeTruthy();
    expect(
      (screen.getByTestId('agent-expert-invoke-exp-blocked') as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(screen.getByTestId('agent-expert-blocked-reason-exp-blocked').textContent).toContain(
      '命中提示词越权注入规则',
    );
  });

  it('resets lastConsultation and ignores stale async responses when HotLimitsAndPlanDrawer switches runId', async () => {
    let resolveStaleConsult!: (value: unknown) => void;
    mockDeepInquiry.planChange.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveStaleConsult = resolve;
        }),
    );

    const cards = makeDetail(makeRunSummary()).cards;
    const { rerender } = render(
      <HotLimitsAndPlanDrawer
        open
        onClose={vi.fn()}
        runId="inq-run-a"
        cards={cards}
        initialOp="consult"
        initialCardId="card-1"
      />,
    );

    fireEvent.change(screen.getByTestId('di-plan-question-input'), {
      target: { value: '旧 run 的短咨询请求' },
    });
    fireEvent.click(screen.getByTestId('di-apply-plan-btn'));

    // Switch to another runId while consult for inq-run-a is still in flight
    rerender(
      <HotLimitsAndPlanDrawer
        open
        onClose={vi.fn()}
        runId="inq-run-b"
        cards={cards}
        initialOp="consult"
        initialCardId="card-1"
      />,
    );

    await act(async () => {
      resolveStaleConsult({
        ok: true,
        consultation: {
          consultationId: 'stale-c1',
          cardId: 'card-1',
          runId: 'inq-run-a',
          question: '旧 run 的短咨询请求',
          answerMarkdown: '过期答复绝不应串入新 run',
          createdAtMs: Date.now(),
        },
      });
    });

    expect(screen.queryByTestId('di-hot-consult-result')).toBeNull();
    expect(screen.queryByText(/过期答复绝不应串入新 run/)).toBeNull();
  });

  it('closes legacy v1 dcCurrentActivityId when AgentPanel receives living_gap_tree or deep_read_dag handoff', async () => {
    const dcCloseActivity = vi.fn();
    const diSetWorkbenchMode = vi.fn();
    useAppStore.setState({
      agentMessages: [],
      activeSessionRunning: false,
      agentSessionId: 'sess-v1-clear',
      dcCurrentActivityId: 'legacy-act-1',
      dcCloseActivity,
      diSetWorkbenchMode,
      loadAgentSkills: vi.fn().mockResolvedValue(undefined),
      loadAgentBgTasks: vi.fn().mockResolvedValue(undefined),
      loadInterruptedWork: vi.fn().mockResolvedValue(undefined),
      dcLoadActivities: vi.fn().mockResolvedValue(undefined),
    } as never);

    render(<AgentPanel />);

    act(() => {
      dispatchDeepCreativeHandoff({
        target: 'living_gap_tree',
        runId: 'inq-w18d',
        sourceLabel: '总览页',
      });
    });
    expect(dcCloseActivity).toHaveBeenCalledTimes(1);
    expect(diSetWorkbenchMode).toHaveBeenCalledWith('inquiry');

    act(() => {
      dispatchDeepCreativeHandoff({
        target: 'deep_read_dag',
        materialId: 'doc-salt',
        sourceLabel: '资料库',
      });
    });
    expect(dcCloseActivity).toHaveBeenCalledTimes(2);
    expect(diSetWorkbenchMode).toHaveBeenCalledWith('read');
  });

  it('safely falls back in InquiryDagCanvas when a legacy node has an unknown kind', () => {
    render(
      <InquiryDagCanvas
        runId="inq-legacy-kind"
        nodes={[
          {
            nodeId: 'n-legacy-unknown',
            runId: 'inq-legacy-kind',
            kind: 'legacy_unrecognized_kind' as never,
            depth: 0,
            realDepth: 0,
            title: '历史遗留节点',
            question: '测试遗留节点问题',
            status: 'completed',
            lifecycleState: 'completed',
            coveredByCardIds: [],
            updatedAtMs: 1_710_000_001_000,
          },
        ]}
        edges={[]}
        cards={[]}
        selectedNodeId={null}
        onSelectNode={vi.fn()}
      />,
    );

    expect(screen.getByText('历史遗留节点')).toBeTruthy();
    expect(screen.getByText('① 规划')).toBeTruthy();
  });
});
