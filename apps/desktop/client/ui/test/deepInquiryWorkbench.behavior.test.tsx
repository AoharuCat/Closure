// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DeepInquiryDesktopApi,
  DeepInquiryDetailResult,
  DeepInquiryRunSummary,
  DeepInquiryStreamEvent,
} from '@closure/shared-contracts';
import { DeepCreativeView } from '../src/features/deep-creative/DeepCreativeView';
import { deriveRunStatusLamp } from '../src/features/deep-creative/v2/DeepInquiryWorkbench';
import { useAppStore } from '../src/shared/store/appStore';
import { translate } from '../src/shared/i18n/useI18n';
import { loadYamlDocument } from '../src/shared/utils/yaml';
import zhDcRaw from '../src/shared/i18n/zh-CN/workbench.yaml?raw';
import enDcRaw from '../src/shared/i18n/en-US/workbench.yaml?raw';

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

const PROJECT_PATH = '/proj/stage2-novel';
const initialState = useAppStore.getState();

function flattenKeys(obj: Record<string, unknown>, prefix = ''): string[] {
  const keys: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    const next = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      keys.push(...flattenKeys(v as Record<string, unknown>, next));
    } else {
      keys.push(next);
    }
  }
  return keys.sort();
}

function makeRunSummary(overrides: Partial<DeepInquiryRunSummary> = {}): DeepInquiryRunSummary {
  return {
    runId: 'inq-1',
    projectPath: PROJECT_PATH,
    slug: '20261112-empire-tax',
    mode: 'research',
    title: '帝国盐铁税与边境兵变推演',
    rootQuestion: '加征三成盐税后边境驻军会在几个月内哗变？',
    genrePreset: 'worldbuilding-progressive',
    scalePreset: 'standard',
    status: 'running',
    currentPhase: 'cards',
    dualLoopRound: 2,
    activeSistersCount: 3,
    unreadResults: 0,
    pendingAuthorDecisionCount: 0,
    tokensSettled: 184_500,
    unlimitedCeiling: false,
    softCeilingTokens: 300_000,
    leaseHealth: 'near-ceiling',
    worldbuildingCoverage: {
      rulesAndCost: 82,
      factionsAndStakes: 74,
      dailyTexture: 61,
      historyAndTaboos: 65,
      narrativeHooks: 88,
    },
    artifactDirRelPath: 'research/20261112-empire-tax',
    createdAtMs: 1_700_000_000_000,
    updatedAtMs: 1_700_000_050_000,
    ...overrides,
  };
}

function makeDetail(run: DeepInquiryRunSummary): DeepInquiryDetailResult {
  return {
    ok: true,
    run,
    nodes: [
      {
        nodeId: 'node-plan',
        runId: run.runId,
        kind: 'plan',
        depth: 0,
        status: 'completed',
        title: '财政崩盘根问题拆解',
        question: '军饷缺口与地方私盐势力的博弈链条',
        coveredByCardIds: ['card-1', 'card-2'],
        coverageStatus: 'verified',
        updatedAtMs: 1_700_000_010_000,
      },
      {
        nodeId: 'node-fork',
        runId: run.runId,
        kind: 'fork_branch',
        depth: 1,
        status: 'running',
        title: '北境节度使暗通私盐枭',
        question: '节度使借哗变挟制朝廷的筹码',
        coveredByCardIds: ['card-1'],
        coverageStatus: 'supplementing',
        updatedAtMs: 1_700_000_020_000,
      },
    ],
    edges: [{ fromNodeId: 'node-plan', toNodeId: 'node-fork', edgeKind: 'fork' }],
    cards: [
      {
        cardId: 'card-1',
        runId: run.runId,
        nodeId: 'node-fork',
        sisterId: 'sister-01',
        sisterPersona: '军政财政考据官',
        question: '边军粮饷折色率与哗变临界点',
        status: 'running',
        streamingText: '初步推算折色低于六成时冬季即断炊。',
        toolTraceSummary: ['query_world_state', 'wiki_search'],
        updatedAtMs: 1_700_000_030_000,
      },
      {
        cardId: 'card-2',
        runId: run.runId,
        nodeId: 'node-plan',
        sisterId: 'sister-02',
        sisterPersona: '角色心理博弈师',
        question: '女主对父亲私盐账本的认知盲区',
        status: 'completed',
        deliveryRelPath: 'research/20261112-empire-tax/cards/card-2.md',
        deliverySha256: '9f86d081884c7d659a2feaa0c55ad015',
        deliveryBytes: 4096,
        summaryExcerpt: '女主以为账本只是普通商队往来，实为边军暗饷。',
        updatedAtMs: 1_700_000_040_000,
      },
    ],
    contradictions: [
      {
        contradictionId: 'ctr-1',
        runId: run.runId,
        nodeId: 'node-fork',
        category: 'subjective_cognition',
        severity: 'medium',
        title: '第三章与第九章对盐引印信颜色的叙述冲突',
        claimA: { text: '第三章女主回忆印信为朱砂红印', sourceRef: '第3章' },
        claimB: { text: '第九章户部档案载私盐密印为青矾暗印', sourceRef: '第9章' },
        nwmDomainHint: 'character_belief',
        recommendedDisposition: 'partition_cognition',
      },
    ],
    divergenceOptions: [
      {
        optionId: 'opt-a',
        title: '路线 A：入冬前小规模营啸试探',
        summary: '保留朝堂谈判窗口，张力层层递进',
        pros: ['节奏稳健'],
        cons: ['爆点后移'],
        affectedChaptersHint: '第14-18章',
        recommended: true,
      },
    ],
    consultations: [],
    steerReceipts: [],
    sources: [
      {
        citationId: 'cit-1',
        docId: 'doc-salt',
        docTitle: '古代盐法考略.pdf',
        quoteExcerpt: '边镇折色逾四成则戍卒逃亡相望。',
        verifyStatus: 'on_page',
        physicalPage: 28,
        printedPage: '二十四',
      },
    ],
    narrativeReportMarkdown: '## 故事圣经定稿\n\n北境盐税危机将在腊月引爆。',
    auditReportMarkdown: '## 严谨考据档案\n\n折色率数据核验见 [cit-1]。',
    applyPlanCandidateCount: 3,
  };
}

describe('Stage 2 DeepInquiryWorkbench v2 Behavior', () => {
  let eventListener: ((ev: DeepInquiryStreamEvent) => void) | null = null;
  let mockBridge: DeepInquiryDesktopApi;

  beforeEach(() => {
    cleanup();
    eventListener = null;
    useAppStore.setState(initialState, true);

    const run1 = makeRunSummary();
    const detail1 = makeDetail(run1);

    mockBridge = {
      createRun: vi.fn().mockImplementation(async (input) => ({
        ok: true,
        run: makeRunSummary({
          runId: 'inq-created',
          title: input.title ?? '新建推演',
          rootQuestion: input.rootQuestion,
          unlimitedCeiling: input.budget?.unlimitedCeiling ?? true,
        }),
      })),
      listRuns: vi.fn().mockResolvedValue({ ok: true, runs: [] }),
      getRunDetail: vi.fn().mockResolvedValue(detail1),
      controlRun: vi.fn().mockImplementation(async (input) => ({
        ok: true,
        run: makeRunSummary({
          runId: input.runId,
          unlimitedCeiling: input.unlimitedCeiling ?? false,
          softCeilingTokens: 500_000,
        }),
      })),
      sendSteerMessage: vi.fn().mockImplementation(async (input) => ({
        ok: true,
        receipt: {
          steerId: 'steer-1',
          runId: input.runId,
          targetCardId: input.targetCardId,
          intent: input.intent,
          message: input.message,
          status: 'queued',
          createdAtMs: Date.now(),
          updatedAtMs: Date.now(),
        },
      })),
      markSeen: vi.fn().mockResolvedValue({ ok: true }),
      submitDecision: vi.fn().mockResolvedValue({ ok: true, detail: detail1 }),
      consultCard: vi.fn().mockImplementation(async (input) => ({
        ok: true,
        consultation: {
          consultationId: 'cons-1',
          cardId: input.cardId,
          runId: input.runId,
          question: input.question,
          answerMarkdown: '只读顾问答复：账本暗语指向北境军需官。',
          createdAtMs: Date.now(),
        },
      })),
      promoteConsultation: vi.fn().mockResolvedValue(detail1),
      stageApplyPlan: vi
        .fn()
        .mockResolvedValue({ ok: true, stagedCount: 3, applicationId: 'app-1' }),
      startReading: vi.fn().mockResolvedValue({ ok: true, turns: [] }),
      runReadingAction: vi.fn().mockResolvedValue({ ok: true, turns: [] }),
      listReadingSessions: vi.fn().mockResolvedValue({ ok: true, sessions: [] }),
      getReadingDetail: vi.fn().mockResolvedValue({ ok: true, turns: [] }),
      promoteNoteToInquiry: vi.fn().mockResolvedValue({ ok: true }),
      dispatchCardBoard: vi.fn().mockResolvedValue({
        ok: true,
        runId: 'board-1',
        boardTitle: '并行看板',
        status: 'running',
        cards: [],
      }),
      onEvent: vi.fn().mockImplementation((cb) => {
        eventListener = cb;
        return () => {
          eventListener = null;
        };
      }),
    };

    (window as unknown as { closureDesktop: Record<string, unknown> }).closureDesktop = {
      deepInquiry: mockBridge,
      research: { activityList: vi.fn().mockResolvedValue([]) },
    };

    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      currentProject: {
        path: PROJECT_PATH,
        name: 'Stage2Novel',
        createdAt: '2026-11-12T00:00:00Z',
        updatedAt: '2026-11-12T00:00:00Z',
      } as never,
    });
  });

  afterEach(() => {
    cleanup();
  });

  it('keeps zh-CN and en-US deepCreative.yaml keys 100% symmetric', () => {
    const zhKeys = flattenKeys(loadYamlDocument(zhDcRaw) as Record<string, unknown>);
    const enKeys = flattenKeys(loadYamlDocument(enDcRaw) as Record<string, unknown>);
    expect(zhKeys).toEqual(enKeys);
  });

  it('computes 4-tier priority status lamps deterministically (P0 > P1 > P2 > P3)', () => {
    const t = (k: string, vars?: Record<string, string | number>) => translate('zh-CN', k, vars);
    expect(
      deriveRunStatusLamp(
        makeRunSummary({ status: 'awaiting-author', pendingAuthorDecisionCount: 2 }),
        t,
      ).tier,
    ).toBe('p0');
    const p1 = deriveRunStatusLamp(
      makeRunSummary({ status: 'running', pendingAuthorDecisionCount: 0 }),
      t,
    );
    expect(p1.tier).toBe('p1');
    expect(p1.lampClass).toContain('closure-di-lamp-running');
    expect(
      deriveRunStatusLamp(makeRunSummary({ status: 'completed', unreadResults: 2 }), t).tier,
    ).toBe('p2');
    expect(
      deriveRunStatusLamp(makeRunSummary({ status: 'completed', unreadResults: 0 }), t).tier,
    ).toBe('p3');
  });

  it('launches a run from ScenarioLauncherSection with unlimited dynamic lease by default and switches to legacy archive cleanly', async () => {
    render(<DeepCreativeView onClose={vi.fn()} />);

    expect(await screen.findByTestId('di-scenario-launcher')).toBeTruthy();
    expect(screen.getByTestId('di-worldbuilding-radar')).toBeTruthy();

    // Switch scenario to psychology and verify dual character inputs appear
    const psychBtn = document.querySelector('[data-scenario-id="psychology"]') as HTMLButtonElement;
    fireEvent.click(psychBtn);
    expect(screen.getByTestId('di-psychology-pair')).toBeTruthy();

    const textarea = screen.getByPlaceholderText(/用自然语言写下你想推演的设定细节/);
    fireEvent.change(textarea, { target: { value: '男女主在雪夜对峙时的真实潜台词是什么？' } });
    fireEvent.click(screen.getByTestId('di-start-run-btn'));

    await waitFor(() => {
      expect(mockBridge.createRun).toHaveBeenCalledWith(
        expect.objectContaining({
          projectPath: PROJECT_PATH,
          scenarioId: 'psychology',
          genrePreset: 'romance-psychological',
          budget: expect.objectContaining({ unlimitedCeiling: true }),
        }),
      );
    });

    // Switch to legacy archive view and verify smooth unified Fluent TabList mode toggle
    fireEvent.click(screen.getByTestId('di-mode-legacy'));
    expect(document.querySelector('.di-legacy-switch-bar')).toBeTruthy();
    expect(screen.getByTestId('di-archive-view')).toBeTruthy();
    expect(screen.getByTestId('di-mode-legacy').getAttribute('aria-selected')).toBe('true');
    expect(screen.queryByRole('button', { name: /新建活动/ })).toBeNull();
  });

  it('supports hot-tuning lease (+200K), DAG keyboard navigation, Sister streaming/steer/R40 consultation+fork, Contradiction ruling, and Dual-Style Report staging', async () => {
    const run1 = makeRunSummary();
    (mockBridge.listRuns as ReturnType<typeof vi.fn>).mockResolvedValue({
      ok: true,
      runs: [run1],
    });

    render(<DeepCreativeView onClose={vi.fn()} />);

    // Open run detail from run list
    const runRow = await screen.findByText('帝国盐铁税与边境兵变推演');
    fireEvent.click(runRow.closest('button')!);

    expect(await screen.findByTestId('di-activity-lease-bar')).toBeTruthy();
    expect(screen.getByTestId('di-inquiry-dag')).toBeTruthy();

    // Hot-tune lease +200K
    fireEvent.click(screen.getByTestId('di-lease-hot-tune-trigger'));
    fireEvent.click(await screen.findByTestId('di-lease-add-200k'));
    await waitFor(() => {
      expect(mockBridge.controlRun).toHaveBeenCalledWith(
        expect.objectContaining({
          runId: 'inq-1',
          action: 'update-budget',
          addTokensDelta: 200_000,
        }),
      );
    });

    // Keyboard navigation on DAG node -> clicking opens Sisters tab
    const firstNode = document.querySelector('[data-node-id="node-plan"]') as HTMLButtonElement;
    firstNode.focus();
    fireEvent.keyDown(firstNode, { key: 'ArrowRight' });
    expect(await screen.findByTestId('di-sister-inspector')).toBeTruthy();

    // Live streaming delta updates card-1 immediately
    eventListener?.({
      projectPath: PROJECT_PATH,
      runId: 'inq-1',
      kind: 'sister-delta',
      cardId: 'card-1',
      deltaText: '实时流式增量：边军火器营亦缺饷三月。',
      timestampMs: Date.now(),
    });
    expect(await screen.findByText(/边军火器营亦缺饷三月/)).toBeTruthy();

    // Send steer message to running Sister card-1
    const steerInput = screen.getByPlaceholderText(/向正在思考的专家补充隐藏设定/);
    fireEvent.change(steerInput, { target: { value: '补一条暗桩线：太守其实早已知情' } });
    fireEvent.keyDown(steerInput, { key: 'Enter' });
    await waitFor(() => {
      expect(mockBridge.sendSteerMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          runId: 'inq-1',
          targetCardId: 'card-1',
          message: '补一条暗桩线：太守其实早已知情',
        }),
      );
    });

    // Clear node filter by switching to Contradictions tab and ruling via Scheme A batch confirm
    fireEvent.click(screen.getByRole('tab', { name: /矛盾裁决/ }));
    expect(await screen.findByTestId('di-contradiction-triage')).toBeTruthy();
    // ctr-1 is auto-handled (non-blocking), so expand Tier ② -> expand row -> stage disposition -> confirm
    const autoZoneToggle = screen
      .getByTestId('di-contradiction-auto-zone')
      .querySelector('button[aria-expanded]') as HTMLButtonElement;
    fireEvent.click(autoZoneToggle);
    fireEvent.click(await screen.findByTestId('di-auto-expand-ctr-1'));
    const partitionBtn = document.querySelector(
      '[data-disposition="partition_cognition"]',
    ) as HTMLButtonElement;
    fireEvent.click(partitionBtn);
    expect(mockBridge.submitDecision).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('di-contradiction-confirm-btn'));
    await waitFor(() => {
      expect(mockBridge.submitDecision).toHaveBeenCalledWith(
        expect.objectContaining({
          runId: 'inq-1',
          contradictionRulings: [
            expect.objectContaining({
              contradictionId: 'ctr-1',
              disposition: 'partition_cognition',
            }),
          ],
        }),
      );
    });

    // Switch to Report tab: toggle Story Bible <-> Audit Dossier, verify SOURCES badge, stage apply plan
    fireEvent.click(screen.getByRole('tab', { name: /双文体报告与落盘/ }));
    expect(await screen.findByText(/故事圣经定稿/)).toBeTruthy();
    fireEvent.click(screen.getByTestId('di-report-style-audit'));
    expect(await screen.findByText(/严谨考据档案/)).toBeTruthy();
    expect(screen.getByTestId('di-verify-badge-cit-1')).toBeTruthy();

    fireEvent.click(screen.getByTestId('di-stage-apply-btn'));
    await waitFor(() => {
      expect(mockBridge.stageApplyPlan).toHaveBeenCalledWith(
        expect.objectContaining({ runId: 'inq-1' }),
      );
    });
  });

  it('renders completed Sister R52 SHA-256 seal, R40 read-only consultation, and one-click Fork promotion', async () => {
    const run1 = makeRunSummary();
    (mockBridge.listRuns as ReturnType<typeof vi.fn>).mockResolvedValue({ ok: true, runs: [run1] });

    render(<DeepCreativeView onClose={vi.fn()} />);
    const runRow = await screen.findByText('帝国盐铁税与边境兵变推演');
    fireEvent.click(runRow.closest('button')!);

    fireEvent.click(await screen.findByRole('tab', { name: /专家卡片流/ }));
    fireEvent.click(screen.getByRole('tab', { name: '角色心理博弈师' }));

    expect(screen.getByTestId('di-r52-seal').textContent).toContain('9f86d081');
    expect(screen.getByTestId('di-sister-consult-box')).toBeTruthy();

    const consultInput = screen.getByPlaceholderText(/基于该专家已读完的文献缓存继续求证/);
    fireEvent.change(consultInput, { target: { value: '这本账册里还有谁的化名？' } });
    fireEvent.click(screen.getByTestId('di-consult-send-btn'));

    expect(await screen.findByText(/账本暗语指向北境军需官/)).toBeTruthy();

    fireEvent.click(screen.getByTestId('di-promote-consultation-btn'));
    await waitFor(() => {
      expect(mockBridge.promoteConsultation).toHaveBeenCalledWith(
        expect.objectContaining({
          runId: 'inq-1',
          consultationId: 'cons-1',
        }),
      );
    });
  });

  it('renders error status in lease badge (never green healthy) and draws vertical connectors for same-depth DAG nodes', async () => {
    const errRun = makeRunSummary({ status: 'error', leaseHealth: 'healthy' });
    const errDetail = makeDetail(errRun);
    errDetail.nodes.push(
      {
        nodeId: 'node-join',
        runId: errRun.runId,
        kind: 'join_merge',
        depth: 2,
        status: 'completed',
        title: '平行卡片汇流',
        question: '汇流',
        coveredByCardIds: ['card-2'],
        coverageStatus: 'verified',
        updatedAtMs: 1_700_000_045_000,
      },
      {
        nodeId: 'node-redteam',
        runId: errRun.runId,
        kind: 'red_team',
        depth: 2,
        status: 'error',
        title: '红队独立质询',
        question: '矛盾四分法',
        coveredByCardIds: [],
        updatedAtMs: 1_700_000_048_000,
      },
    );
    errDetail.edges.push({
      fromNodeId: 'node-join',
      toNodeId: 'node-redteam',
      edgeKind: 'depends_on',
    });
    (mockBridge.listRuns as ReturnType<typeof vi.fn>).mockResolvedValue({
      ok: true,
      runs: [errRun],
    });
    (mockBridge.getRunDetail as ReturnType<typeof vi.fn>).mockResolvedValue(errDetail);

    render(<DeepCreativeView onClose={vi.fn()} />);
    const runRow = await screen.findByText('帝国盐铁税与边境兵变推演');
    fireEvent.click(runRow.closest('button')!);

    const badge = await screen.findByTestId('di-lease-health-badge');
    expect(badge.textContent).toBe('运行异常');
    expect(document.querySelector('g[data-edge-orientation="vertical"]')).toBeTruthy();
    // Detail tab count badges use static tabular-nums spans instead of Web Component AnimatedMetric
    const tabCounts = document.querySelectorAll('.di-detail-tabs .di-detail-tab-count');
    expect(tabCounts.length).toBeGreaterThan(0);
  });
});
