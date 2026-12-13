// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DeepInquiryDesktopApi,
  DeepInquiryDetailResult,
  DeepInquiryRunSummary,
  DeepInquiryStreamEvent,
} from '@closure/shared-contracts';
import { DeepCreativeView } from '../src/features/deep-creative/DeepCreativeView';
import {
  aggregateInquiryToolTraces,
  applyDeepInquiryRetryEvent,
  formatInquiryToolTraceLabel,
  stripInquiryCardTrailingJson,
  stripSisterToolCallTags,
} from '../src/features/deep-creative/v2/inquiryStatusFormat';
import { sisterStreamKey } from '../src/shared/store/deepInquirySlice';
import { useAppStore } from '../src/shared/store/appStore';
import { translate } from '../src/shared/i18n/useI18n';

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

const PROJECT_PATH = '/proj/wave12-ruling';
const initialState = useAppStore.getState();

function makeT(locale: 'zh-CN' | 'en-US') {
  return (key: string, vars?: Record<string, string | number>) => translate(locale, key, vars);
}

function makeRun(overrides: Partial<DeepInquiryRunSummary> = {}): DeepInquiryRunSummary {
  return {
    runId: 'inq-w12',
    projectPath: PROJECT_PATH,
    slug: '20261129-ruling-redesign',
    mode: 'research',
    title: '烈焰猫娘帝国财政与潜台词推演',
    rootQuestion: '主角隐瞒真实身份是否会引发双阵营背叛？',
    genrePreset: 'worldbuilding-progressive',
    scalePreset: 'standard',
    status: 'awaiting-author',
    currentPhase: 'dispose',
    dualLoopRound: 1,
    activeSistersCount: 0,
    unreadResults: 0,
    pendingAuthorDecisionCount: 1,
    tokensSettled: 96_200,
    unlimitedCeiling: true,
    leaseHealth: 'healthy',
    artifactDirRelPath: 'research/20261129-ruling-redesign',
    createdAtMs: 1_700_000_000_000,
    updatedAtMs: 1_700_000_050_000,
    ...overrides,
  };
}

function makeDetail(
  run: DeepInquiryRunSummary,
  overrides: Partial<DeepInquiryDetailResult> = {},
): DeepInquiryDetailResult {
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
        title: '根问题拆解',
        question: '拆解潜台词与阵营博弈',
        coveredByCardIds: ['card-1'],
        coverageStatus: 'verified',
        updatedAtMs: 1_700_000_010_000,
      },
      {
        nodeId: 'node-conclusion',
        runId: run.runId,
        kind: 'conclusion',
        depth: 1,
        status: 'completed',
        title: '综合核对',
        question: '核对全部结论',
        coveredByCardIds: [],
        updatedAtMs: 1_700_000_020_000,
      },
      {
        nodeId: 'node-dispose',
        runId: run.runId,
        kind: 'dispose',
        depth: 2,
        status: 'blocked',
        title: '矛盾分流（等待作者拍板）',
        question: '共 1 项高敏分歧请作者拍板裁决',
        coveredByCardIds: [],
        updatedAtMs: 1_700_000_030_000,
      },
      {
        nodeId: 'node-divergence',
        runId: run.runId,
        kind: 'divergence',
        depth: 3,
        status: 'pending',
        title: '路线分歧',
        question: '待选择落地路线',
        coveredByCardIds: [],
        updatedAtMs: 1_700_000_035_000,
      },
      {
        nodeId: 'node-report',
        runId: run.runId,
        kind: 'report',
        depth: 4,
        status: 'pending',
        title: '定稿报告',
        question: '输出双文体报告',
        coveredByCardIds: [],
        updatedAtMs: 1_700_000_040_000,
      },
    ],
    edges: [
      { fromNodeId: 'node-plan', toNodeId: 'node-conclusion', edgeKind: 'depends_on' },
      { fromNodeId: 'node-conclusion', toNodeId: 'node-dispose', edgeKind: 'depends_on' },
      { fromNodeId: 'node-dispose', toNodeId: 'node-divergence', edgeKind: 'depends_on' },
      { fromNodeId: 'node-divergence', toNodeId: 'node-report', edgeKind: 'depends_on' },
    ],
    cards: [
      {
        cardId: 'card-1',
        runId: run.runId,
        nodeId: 'node-plan',
        sisterId: 'sister-01',
        sisterPersona: '阵营考据官 (faction-verifier)',
        question: '调查私盐与边镇军饷账目',
        status: 'completed',
        deliveryRelPath: 'research/20261129-ruling-redesign/cards/card-1.md',
        deliverySha256: 'abcdef1234567890',
        summaryExcerpt: '一句话短摘要',
        sealedBodyMarkdown:
          '## 完整封存正文\n\n这里是重启后仍应保留的完整多段分析。\n\n```json\n{"summary":"尾块不应泄露","citations":[]}\n```',
        toolTraceSummary: [
          'doc_find(research:20261129-lore-a): 5 hits',
          'doc_find(research:20261129-lore-b): 6 hits',
          'doc_find(research:20261129-lore-c): 5 hits',
          'doc_page_image(research:20261129-lore-a, p.3, fig_1)',
          'query_world_tables: (auto) 4 items (H-gate=0, adult=0)',
          'web_wiki_deep_research: hits=12, deep_read=4, cache_reused=1, cache_persisted=3',
        ],
        updatedAtMs: 1_700_000_025_000,
      },
    ],
    contradictions: [
      {
        contradictionId: 'contra-blocking-1',
        runId: run.runId,
        nodeId: 'node-dispose',
        category: 'dramatic_tension',
        severity: 'high',
        title: '核心冲突：女主是否当场揭穿监军伪造军令',
        claimA: { text: '原大纲倾向忍辱负重至冬猎揭穿', sourceRef: '大纲第2卷' },
        claimB: { text: '新推演显示当场掀桌张力更爆裂', sourceRef: '专家卡1' },
        recommendedDisposition: 'escalate_to_author',
      },
      {
        contradictionId: 'contra-auto-1',
        runId: run.runId,
        nodeId: 'node-dispose',
        category: 'subjective_cognition',
        severity: 'medium',
        title: '角色误判敌方兵力规模',
        claimA: { text: '副将以为只有三千骑', sourceRef: '第4章' },
        claimB: { text: '斥候回报实有八千轻骑', sourceRef: '第7章' },
        nwmDomainHint: 'character_belief',
        recommendedDisposition: 'partition_cognition',
      },
      {
        contradictionId: 'contra-auto-2',
        runId: run.runId,
        nodeId: 'node-dispose',
        category: 'fact_error',
        severity: 'low',
        title: '城门防卫换岗时辰笔误',
        claimA: { text: '前文写子时换岗', sourceRef: '第2章' },
        claimB: { text: '新推演依据军制为亥时三刻', sourceRef: '设定集' },
        recommendedDisposition: 'accept_and_revise',
      },
      {
        contradictionId: 'contra-auto-3',
        runId: run.runId,
        nodeId: 'node-dispose',
        category: 'poetic_ambiguity',
        severity: 'low',
        title: '古碑残缺铭文的真正刻字者',
        claimA: { text: '民间传说是开国女帝亲书', sourceRef: '传闻' },
        claimB: { text: '碑阴暗记似出前朝史官', sourceRef: '考据卡' },
        recommendedDisposition: 'concede_ambiguity',
      },
      {
        contradictionId: 'contra-ruled-1',
        runId: run.runId,
        nodeId: 'node-dispose',
        category: 'dramatic_tension',
        severity: 'medium',
        title: '旧冲突：盟友背刺动机已拍板',
        claimA: { text: '表面因私利背叛', sourceRef: '第5章' },
        claimB: { text: '实为保住人质被迫反水', sourceRef: '伏笔表' },
        recommendedDisposition: 'preserve_tension',
        authorRuling: {
          disposition: 'preserve_tension',
          note: '保留反转到卷末揭晓',
          decidedAtMs: 1_700_000_028_000,
        },
      },
    ],
    divergenceOptions: [],
    consultations: [],
    steerReceipts: [],
    sources: [],
    narrativeReportMarkdown: '## 故事圣经报告',
    auditReportMarkdown: '## 考据报告',
    ...overrides,
  };
}

describe('Wave 12 Deep Inquiry Ruling UI/UX Redesign & Card Purification', () => {
  let eventListener: ((ev: DeepInquiryStreamEvent) => void) | null = null;
  let mockBridge: DeepInquiryDesktopApi;

  beforeEach(() => {
    cleanup();
    eventListener = null;
    useAppStore.setState(initialState, true);

    const run = makeRun();
    const detail = makeDetail(run);

    mockBridge = {
      createRun: vi.fn().mockResolvedValue({ ok: true, run }),
      listRuns: vi.fn().mockResolvedValue({ ok: true, runs: [run] }),
      getRunDetail: vi.fn().mockResolvedValue(detail),
      controlRun: vi.fn().mockResolvedValue({ ok: true, run }),
      sendSteerMessage: vi.fn().mockResolvedValue({ ok: true }),
      markSeen: vi.fn().mockResolvedValue({ ok: true }),
      submitDecision: vi.fn().mockImplementation(async () => ({
        ok: true,
        detail: makeDetail(makeRun({ status: 'running', pendingAuthorDecisionCount: 0 })),
      })),
      consultCard: vi.fn().mockResolvedValue({ ok: true }),
      promoteConsultation: vi.fn().mockResolvedValue(detail),
      stageApplyPlan: vi.fn().mockResolvedValue({ ok: true, stagedCount: 0 }),
      startReading: vi.fn().mockResolvedValue({ ok: true, turns: [] }),
      runReadingAction: vi.fn().mockResolvedValue({ ok: true, turns: [] }),
      listReadingSessions: vi.fn().mockResolvedValue({ ok: true, sessions: [] }),
      getReadingDetail: vi.fn().mockResolvedValue({ ok: true, turns: [] }),
      promoteNoteToInquiry: vi.fn().mockResolvedValue({ ok: true }),
      dispatchCardBoard: vi.fn().mockResolvedValue({
        ok: true,
        runId: 'board-1',
        boardTitle: 'board',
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
        name: 'Wave12Novel',
        createdAt: '2026-11-29T00:00:00Z',
        updatedAt: '2026-11-29T00:00:00Z',
      } as never,
    });
  });

  afterEach(() => {
    cleanup();
  });

  it('auto-lands on contradictions for awaiting-author(dispose), enforces 3-tier decluttering, zero pre-selected blue escalate button, and atomic Scheme A batch submit', async () => {
    render(<DeepCreativeView onClose={vi.fn()} />);

    const runRow = await screen.findByText('烈焰猫娘帝国财政与潜台词推演');
    fireEvent.click(runRow.closest('button')!);

    // Initial open auto-lands directly on Contradictions tab for awaiting-author + dispose
    expect(await screen.findByTestId('di-contradiction-triage')).toBeTruthy();

    // Top awaiting-author warning banner renders accurate step ⑤ count
    const banner = screen.getByTestId('di-awaiting-author-banner');
    expect(banner.textContent).toContain('1 项核心分歧');

    // Tab badge isolates blocking count (待拍板 1), NOT total count 5
    const tabBadge = screen.getByTestId('di-tab-contradictions-blocking-badge');
    expect(tabBadge.textContent).toContain('待拍板 1');

    // Tier ① shows ONLY the 1 blocking item expanded at top
    const blockingZone = screen.getByTestId('di-contradiction-blocking-zone');
    expect(blockingZone.querySelectorAll('[data-blocking-card="true"]').length).toBe(1);
    expect(blockingZone.textContent).toContain('阻断推进 · 待拍板');
    expect(blockingZone.textContent).toContain('保留冲突当看点');
    expect(blockingZone.textContent).toContain('按新方案修正设定');
    expect(blockingZone.textContent).toContain('记为角色误解 / 潜台词');
    expect(blockingZone.textContent).toContain('暂不定性，先继续推演');

    // ZERO pre-selected option initially; escalate_to_author is NEVER highlighted by default
    const blockingActionBtns = Array.from(
      blockingZone.querySelectorAll<HTMLButtonElement>('[data-disposition]'),
    );
    expect(blockingActionBtns.length).toBe(6);
    for (const btn of blockingActionBtns) {
      expect(btn.getAttribute('data-selected')).toBe('false');
      expect(btn.getAttribute('aria-pressed')).toBe('false');
    }

    // Tier ② and Tier ③ are collapsed by default via shared Collapsible (zero native <details>)
    expect(document.querySelectorAll('details').length).toBe(0);
    const autoZone = screen.getByTestId('di-contradiction-auto-zone');
    const autoToggle = autoZone.querySelector('button[aria-expanded]') as HTMLButtonElement;
    expect(autoToggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByTestId('di-auto-row-contra-auto-1')).toBeNull();

    const ruledZone = screen.getByTestId('di-contradiction-ruled-zone');
    const ruledToggle = ruledZone.querySelector('button[aria-expanded]') as HTMLButtonElement;
    expect(ruledToggle.getAttribute('aria-expanded')).toBe('false');

    // Sticky Scheme A confirm bar starts locked at 0/1
    expect(screen.getByTestId('di-contradiction-confirm-status').textContent).toContain(
      '已定 0/1 项待拍板',
    );
    const confirmBtn = screen.getByTestId('di-contradiction-confirm-btn') as HTMLButtonElement;
    expect(confirmBtn.disabled).toBe(true);

    // Selecting a disposition stages locally without submitting
    const protectBtn = blockingZone.querySelector(
      '[data-disposition="preserve_tension"]',
    ) as HTMLButtonElement;
    fireEvent.click(protectBtn);
    expect(protectBtn.getAttribute('data-selected')).toBe('true');
    expect(mockBridge.submitDecision).not.toHaveBeenCalled();
    expect(screen.getByTestId('di-contradiction-confirm-status').textContent).toContain(
      '已定 1/1 项待拍板',
    );
    expect(confirmBtn.disabled).toBe(false);

    // Author can also write a note and optionally expand Tier ② to override an auto-handled item
    const noteInput = within(blockingZone).getByPlaceholderText(/补充裁决批注/);
    fireEvent.change(noteInput, { target: { value: '保留当场掀桌的高燃戏份' } });

    fireEvent.click(autoToggle);
    const autoRow1 = await screen.findByTestId('di-auto-row-contra-auto-1');
    // Compact 1-line summary row does not reveal full A/B claims until expanded
    expect(autoRow1.textContent).toContain('角色误判敌方兵力规模');
    expect(autoRow1.textContent).not.toContain('副将以为只有三千骑');

    fireEvent.click(screen.getByTestId('di-auto-expand-contra-auto-1'));
    expect(autoRow1.textContent).toContain('副将以为只有三千骑');
    fireEvent.click(
      autoRow1.querySelector('[data-disposition="accept_and_revise"]') as HTMLButtonElement,
    );
    expect(screen.getByTestId('di-contradiction-confirm-status').textContent).toContain(
      '另改判 1 项',
    );
    expect(mockBridge.submitDecision).not.toHaveBeenCalled();

    // Clicking Confirm submits BOTH rulings atomically in a single batch
    fireEvent.click(confirmBtn);
    await waitFor(() => {
      expect(mockBridge.submitDecision).toHaveBeenCalledTimes(1);
      expect(mockBridge.submitDecision).toHaveBeenCalledWith({
        projectPath: PROJECT_PATH,
        runId: 'inq-w12',
        contradictionRulings: [
          {
            contradictionId: 'contra-blocking-1',
            disposition: 'preserve_tension',
            note: '保留当场掀桌的高燃戏份',
          },
          {
            contradictionId: 'contra-auto-1',
            disposition: 'accept_and_revise',
            note: undefined,
          },
        ],
      });
    });
  });

  it('shows prerequisite EmptyState in divergence tab, routes DAG clicks by node.kind, shows blocked DAG pill & no-card fallback notice, and never hijacks tab mid-run', async () => {
    // Start with a RUNNING run first so we can verify no mid-run tab hijack
    const runningRun = makeRun({
      status: 'running',
      currentPhase: 'cards',
      pendingAuthorDecisionCount: 0,
    });
    const runningDetail = makeDetail(runningRun);
    (mockBridge.listRuns as ReturnType<typeof vi.fn>).mockResolvedValue({
      ok: true,
      runs: [runningRun],
    });
    (mockBridge.getRunDetail as ReturnType<typeof vi.fn>).mockResolvedValue(runningDetail);

    render(<DeepCreativeView onClose={vi.fn()} />);
    const runRow = await screen.findByText('烈焰猫娘帝国财政与潜台词推演');
    fireEvent.click(runRow.closest('button')!);

    // Running run opens on DAG tab and renders blocked pill + jump target titles
    expect(await screen.findByTestId('di-inquiry-dag')).toBeTruthy();
    const blockedNode = document.querySelector(
      '[data-node-id="node-dispose"]',
    ) as HTMLButtonElement;
    expect(blockedNode.getAttribute('title')).toBe('点击前往：矛盾裁决');
    expect(screen.getByTestId('di-dag-node-blocked-badge').textContent).toContain(
      '待你拍板 · 点击处理',
    );

    // Clicking conclusion node (0 linked cards) clears filter and shows fallback notice on Sisters tab
    fireEvent.click(
      document.querySelector('[data-node-id="node-conclusion"]') as HTMLButtonElement,
    );
    expect(await screen.findByTestId('di-sister-inspector')).toBeTruthy();
    expect(screen.getByTestId('di-sisters-fallback-notice').textContent).toContain(
      '该节点无独立专家卡，已展示全部专家成果',
    );

    // Mid-run transition to awaiting-author must NOT hijack the user's current Sisters tab
    const pausedRun = makeRun({
      status: 'awaiting-author',
      currentPhase: 'dispose',
      pendingAuthorDecisionCount: 1,
    });
    (mockBridge.getRunDetail as ReturnType<typeof vi.fn>).mockResolvedValue(makeDetail(pausedRun));
    await act(async () => {
      eventListener?.({
        projectPath: PROJECT_PATH,
        runId: 'inq-w12',
        kind: 'run-updated',
        timestampMs: Date.now(),
      });
    });

    expect(await screen.findByTestId('di-awaiting-author-banner')).toBeTruthy();
    // Still on Sisters tab — not hijacked!
    expect(screen.getByTestId('di-sister-inspector')).toBeTruthy();

    // Clicking banner primary button jumps straight to Contradictions
    fireEvent.click(screen.getByTestId('di-awaiting-banner-action'));
    expect(await screen.findByTestId('di-contradiction-triage')).toBeTruthy();

    // Switching to Divergence tab while blocking contradictions remain shows EmptyState (decorated={false}) with jump button
    fireEvent.click(screen.getByRole('tab', { name: /路线拍板/ }));
    const blockedEmpty = await screen.findByTestId('di-divergence-blocked-empty');
    expect(blockedEmpty.textContent).toContain('需先完成前置矛盾拍板');
    expect(blockedEmpty.querySelectorAll('.closure-empty-state__sparkle').length).toBe(0);
    fireEvent.click(within(blockedEmpty).getByRole('button', { name: /前往矛盾裁决/ }));
    expect(await screen.findByTestId('di-contradiction-triage')).toBeTruthy();

    // Go back to DAG and test smart routing for dispose -> contradictions, divergence -> divergence, report -> report
    fireEvent.click(screen.getByRole('tab', { name: /推演脉络/ }));
    fireEvent.click(document.querySelector('[data-node-id="node-dispose"]') as HTMLButtonElement);
    expect(await screen.findByTestId('di-contradiction-triage')).toBeTruthy();

    fireEvent.click(screen.getByRole('tab', { name: /推演脉络/ }));
    fireEvent.click(
      document.querySelector('[data-node-id="node-divergence"]') as HTMLButtonElement,
    );
    expect(await screen.findByTestId('di-divergence-section')).toBeTruthy();

    fireEvent.click(screen.getByRole('tab', { name: /推演脉络/ }));
    fireEvent.click(document.querySelector('[data-node-id="node-report"]') as HTMLButtonElement);
    expect(await screen.findByText(/故事圣经报告/)).toBeTruthy();
  });

  it('supports plan-phase awaiting-author approval banner and clean ActivityLeaseBar awaiting badge', async () => {
    const planRun = makeRun({
      status: 'awaiting-author',
      currentPhase: 'plan',
      pendingAuthorDecisionCount: 1,
    });
    const planDetail = makeDetail(planRun, { contradictions: [] });
    (mockBridge.listRuns as ReturnType<typeof vi.fn>).mockResolvedValue({
      ok: true,
      runs: [planRun],
    });
    (mockBridge.getRunDetail as ReturnType<typeof vi.fn>).mockResolvedValue(planDetail);

    render(<DeepCreativeView onClose={vi.fn()} />);
    const runRow = await screen.findByText('烈焰猫娘帝国财政与潜台词推演');
    fireEvent.click(runRow.closest('button')!);

    const banner = await screen.findByTestId('di-awaiting-author-banner');
    expect(banner.textContent).toContain('推演规划已就绪');
    // ActivityLeaseBar awaiting-author badge renders cleanly with zero literal {count}
    const leaseBadge = screen.getByTestId('di-lease-health-badge');
    expect(leaseBadge.textContent).toBe('待你拍板');
    expect(leaseBadge.textContent).not.toContain('{count}');

    fireEvent.click(screen.getByTestId('di-awaiting-banner-action'));
    await waitFor(() => {
      expect(mockBridge.submitDecision).toHaveBeenCalledWith({
        projectPath: PROJECT_PATH,
        runId: 'inq-w12',
      });
    });
  });

  it('auto-lands on divergence tab with warning badge for awaiting-author(divergence) and uses save-and-refresh label on completed runs', async () => {
    const divRun = makeRun({
      runId: 'inq-w12-div',
      title: '路线分岔待选推演',
      status: 'awaiting-author',
      currentPhase: 'divergence',
      pendingAuthorDecisionCount: 2,
    });
    const divDetail = makeDetail(divRun, {
      contradictions: [],
      divergenceOptions: [
        {
          optionId: 'route-1',
          title: '路线一：当场揭穿',
          summary: '高张力直接引爆',
          pros: ['爽点密集'],
          cons: ['提前暴露底牌'],
          recommended: true,
        },
        {
          optionId: 'route-2',
          title: '路线二：暗中留证',
          summary: '长线反杀布局',
          pros: ['伏笔扎实'],
          cons: ['前期憋屈'],
        },
      ],
    });
    (mockBridge.listRuns as ReturnType<typeof vi.fn>).mockResolvedValue({
      ok: true,
      runs: [divRun],
    });
    (mockBridge.getRunDetail as ReturnType<typeof vi.fn>).mockResolvedValue(divDetail);

    render(<DeepCreativeView onClose={vi.fn()} />);
    fireEvent.click((await screen.findByText('路线分岔待选推演')).closest('button')!);
    expect(await screen.findByTestId('di-divergence-section')).toBeTruthy();
    expect(screen.getByTestId('di-tab-divergence-pending-badge').textContent).toContain('待选路线');
    expect(screen.getByTestId('di-awaiting-author-banner').textContent).toContain('2 套落地路线');
    // Awaiting banner keeps its action button mounted on the divergence tab so `.di-detail-tabs` never jumps vertically
    expect(screen.getByTestId('di-awaiting-banner-action')).toBeTruthy();
  });

  it('displays save-and-refresh-report label when editing rulings on an already completed run', async () => {
    const completedRun = makeRun({
      runId: 'inq-w12-done',
      title: '已定稿复查推演',
      status: 'completed',
      currentPhase: 'report',
      pendingAuthorDecisionCount: 0,
    });
    const completedDetail = makeDetail(completedRun, {
      contradictions: makeDetail(completedRun).contradictions.filter((c) =>
        Boolean(c.authorRuling),
      ),
    });
    (mockBridge.listRuns as ReturnType<typeof vi.fn>).mockResolvedValue({
      ok: true,
      runs: [completedRun],
    });
    (mockBridge.getRunDetail as ReturnType<typeof vi.fn>).mockResolvedValue(completedDetail);

    render(<DeepCreativeView onClose={vi.fn()} />);
    fireEvent.click((await screen.findByText('已定稿复查推演')).closest('button')!);
    fireEvent.click(await screen.findByRole('tab', { name: /矛盾裁决/ }));
    const ruledToggle = screen
      .getByTestId('di-contradiction-ruled-zone')
      .querySelector('button[aria-expanded]') as HTMLButtonElement;
    fireEvent.click(ruledToggle);
    fireEvent.click(await screen.findByTestId('di-ruled-edit-contra-ruled-1'));
    const ruledRow = screen.getByTestId('di-ruled-row-contra-ruled-1');
    fireEvent.click(
      ruledRow.querySelector('[data-disposition="accept_and_revise"]') as HTMLButtonElement,
    );
    expect(screen.getByTestId('di-contradiction-confirm-btn').textContent).toContain(
      '保存裁决修改并刷新报告',
    );
  });

  it('strips closed & unclosed trailing JSON fences, prefers sealedBodyMarkdown, cleans diStreamingByCard on card-completed, and fixes doc_find date-count leak with trace aggregation', async () => {
    // 1. Unit assertions for stripInquiryCardTrailingJson
    expect(
      stripInquiryCardTrailingJson(
        '## 正文\n\n分析内容。\n\n```json\n{\n  "summary": "摘要",\n  "citations": []\n}\n```',
      ),
    ).toBe('## 正文\n\n分析内容。');

    expect(
      stripInquiryCardTrailingJson(
        '## 流式正文\n\n正在推理中。\n\n```json\n{\n  "summary": "流式尚未闭合',
      ),
    ).toBe('## 流式正文\n\n正在推理中。');

    expect(stripInquiryCardTrailingJson('## 流式正文\n\n刚打出围栏。\n```json')).toBe(
      '## 流式正文\n\n刚打出围栏。',
    );

    const proseWithNormalCode = '## 示例\n\n```ts\nconst ok = true;\n```\n\n继续正文。';
    expect(stripInquiryCardTrailingJson(proseWithNormalCode)).toBe(proseWithNormalCode);

    const ordinaryJsonBlock = '## 数值表\n\n```json\n{"hp": 100, "mp": 50}\n```';
    expect(stripInquiryCardTrailingJson(ordinaryJsonBlock)).toBe(ordinaryJsonBlock);

    // 2. Unit assertions for doc_find date leak fix + all newly mapped tools + aggregation
    const tZh = makeT('zh-CN');
    const tEn = makeT('en-US');

    expect(formatInquiryToolTraceLabel('doc_find(research:20261129-lore): 5 hits', tZh)).toBe(
      '本地材料检索 · 5 处',
    );
    expect(
      formatInquiryToolTraceLabel('doc_find(research:20261129-lore): 5 hits', tZh),
    ).not.toContain('20261129');
    expect(formatInquiryToolTraceLabel('doc_read(research:20261129-lore, p.1-2)', tZh)).toBe(
      '本地材料检索',
    );
    expect(
      formatInquiryToolTraceLabel('doc_page_image(research:20261129-lore, p.3, img_1)', tZh),
    ).toBe('图表视觉核验');
    expect(
      formatInquiryToolTraceLabel('analyze_image: (auto) 2 items (H-gate=0, adult=0)', tZh),
    ).toBe('图表视觉核验 · 2 处');
    expect(
      formatInquiryToolTraceLabel('card_schema_read: (auto) 3 items (H-gate=0, adult=0)', tZh),
    ).toBe('设定卡读取 · 3 项');
    expect(
      formatInquiryToolTraceLabel('query_world_tables: (auto) 4 items (H-gate=0, adult=0)', tZh),
    ).toBe('世界观数据表核查 · 4 项');
    expect(formatInquiryToolTraceLabel('wiki_read(moegirl): 2 hits', tZh)).toBe('百科考据 · 2 条');
    expect(formatInquiryToolTraceLabel('parse_document(book.pdf): 1 items', tZh)).toBe(
      '本地材料查阅 · 1 项',
    );
    expect(
      formatInquiryToolTraceLabel(
        'web_wiki_deep_research: hits=12, deep_read=4, cache_reused=1, cache_persisted=3',
        tZh,
      ),
    ).toBe('联网百科深研 · 12 条（精读 4 篇）');
    expect(
      formatInquiryToolTraceLabel(
        'web_wiki_deep_research: hits=12, deep_read=4, cache_reused=1, cache_persisted=3',
        tEn,
      ),
    ).toBe('Web & wiki deep research · 12 (4 read)');

    const aggregated = aggregateInquiryToolTraces(
      [
        'doc_find(research:20261129-lore-a): 5 hits',
        'doc_find(research:20261129-lore-b): 6 hits',
        'doc_find(research:20261129-lore-c): 5 hits',
      ],
      tZh,
    );
    expect(aggregated).toHaveLength(1);
    expect(aggregated[0]?.label).toBe('本地材料检索 · 16 处');
    expect(aggregated[0]?.details).toHaveLength(3);
    expect(aggregated[0]?.hasDetailTooltip).toBe(true);

    // 3. UI & store verification: sealedBodyMarkdown renders cleanly without JSON tail, aggregated chip renders once,
    // and card-completed cleans diStreamingByCard[key]
    render(<DeepCreativeView onClose={vi.fn()} />);
    fireEvent.click((await screen.findByText('烈焰猫娘帝国财政与潜台词推演')).closest('button')!);
    fireEvent.click(await screen.findByRole('tab', { name: /专家卡片流/ }));

    expect(await screen.findByText(/这里是重启后仍应保留的完整多段分析/)).toBeTruthy();
    expect(screen.queryByText(/尾块不应泄露/)).toBeNull();

    const docFindChips = document.querySelectorAll('[data-tool-trace-group="doc_find"]');
    expect(docFindChips.length).toBe(1);
    expect(docFindChips[0]?.textContent).toBe('本地材料检索 · 16 处');
    expect(document.body.textContent).not.toContain('20261129 项');

    // Simulate streaming buffer then card-completed cleanup
    const key = sisterStreamKey('inq-w12', 'card-1');
    act(() => {
      useAppStore.getState().diApplyStreamEvent({
        projectPath: PROJECT_PATH,
        runId: 'inq-w12',
        kind: 'sister-delta',
        cardId: 'card-1',
        deltaText: '临时流式草稿\n```json\n{"summary":"未闭合',
        timestampMs: Date.now(),
      });
    });
    expect(useAppStore.getState().diStreamingByCard[key]).toContain('临时流式草稿');

    await act(async () => {
      useAppStore.getState().diApplyStreamEvent({
        projectPath: PROJECT_PATH,
        runId: 'inq-w12',
        kind: 'card-completed',
        cardId: 'card-1',
        timestampMs: Date.now(),
      });
    });
    expect(useAppStore.getState().diStreamingByCard[key]).toBeUndefined();
  });

  it('strips <sister_tool_call> tags, resets stream on resetStream, filters internal telemetry, and localizes sister:* tool traces', async () => {
    const tZh = makeT('zh-CN');
    const tEn = makeT('en-US');

    // 1. stripSisterToolCallTags unit assertions
    expect(
      stripSisterToolCallTags(
        '<sister_tool_call>{"tool":"doc_list","args":{}}</sister_tool_call>\n\n## 正文结论\n\n保留 <系统提示> 与 Markdown。',
      ),
    ).toBe('## 正文结论\n\n保留 <系统提示> 与 Markdown。');

    expect(
      stripSisterToolCallTags(
        '第一段分析。\n<sister_tool_call id="r2">{"tool":"request_help","args":{"topic":"WEF',
      ),
    ).toBe('第一段分析。');

    expect(stripSisterToolCallTags('继续推理中。<sister_tool')).toBe('继续推理中。');

    expect(
      stripSisterToolCallTags(
        '前文。\n{"sisterToolCalls":[{"tool":"web_search","args":{"query":"TFR"}}]}\n后文。',
      ),
    ).toBe('前文。\n后文。');

    expect(
      stripSisterToolCallTags('前文。\n<sister_tool_call tool="doc_list" />\n后文正文应完整保留。'),
    ).toBe('前文。\n\n后文正文应完整保留。');

    expect(stripSisterToolCallTags('前文。\n<sister_tool_call/>\n保留尾段。')).toBe(
      '前文。\n\n保留尾段。',
    );

    expect(
      stripSisterToolCallTags(
        '前文。\n{"toolCall":{"tool":"wiki_search","args":{"query":"WEF"}}}\n后文。',
      ),
    ).toBe('前文。\n后文。');

    expect(
      stripSisterToolCallTags(
        '```json\n{"toolCall":{"tool":"doc_list","args":{}}}\n```\n\n## 单条协议后正文',
      ),
    ).toBe('## 单条协议后正文');

    expect(
      stripSisterToolCallTags(
        '```json\n{"sisterToolCalls":[{"tool":"doc_find","args":{"query":"salt"}}]}\n```\n\n## 最终结论',
      ),
    ).toBe('## 最终结论');

    const normalCode = '## 代码示例\n\n```ts\nconst x = 1;\n```\n\n正文完。';
    expect(stripSisterToolCallTags(normalCode)).toBe(normalCode);

    // 2. Telemetry suppression & sister:* prefix stripping + 10-locale request_help mapping
    expect(formatInquiryToolTraceLabel('expert_soul_lazy_loaded(lore:verifier)', tZh)).toBe('');
    expect(formatInquiryToolTraceLabel('sister:expert_soul_lazy_loaded(lore:verifier)', tEn)).toBe(
      '',
    );
    expect(formatInquiryToolTraceLabel('local_work_fast_path(maxRounds=2)', tZh)).toBe('');

    expect(formatInquiryToolTraceLabel('sister:doc_list(3)', tZh)).toBe('本地材料查阅 · 3 项');
    expect(formatInquiryToolTraceLabel('sister:doc_find(research:20261206-tfr):4', tZh)).toBe(
      '本地材料检索 · 4 处',
    );
    expect(formatInquiryToolTraceLabel('sister:recall_story(hits=2)', tZh)).toBe(
      '前文记忆检索 · 2 项',
    );
    expect(formatInquiryToolTraceLabel('sister:web_search(The Fire Rises):5', tZh)).toBe(
      '联网检索 · 5 条',
    );
    expect(formatInquiryToolTraceLabel('sister:wiki_search(WEF @miraheze):3', tZh)).toBe(
      '百科考据 · 3 条',
    );
    expect(formatInquiryToolTraceLabel('sister:wiki_read(The Fire Rises)', tZh)).toBe('百科考据');
    expect(formatInquiryToolTraceLabel('sister:web_fetch(https://example.com)', tZh)).toBe(
      '联网检索',
    );
    expect(formatInquiryToolTraceLabel('sister:request_help(evidence->card-help-1)', tZh)).toBe(
      '协作补查',
    );
    expect(formatInquiryToolTraceLabel('sister:request_help(evidence->card-help-1)', tEn)).toBe(
      'Collaboration help',
    );

    const agg = aggregateInquiryToolTraces(
      [
        'expert_soul_lazy_loaded(lore:verifier)',
        'local_work_fast_path(maxRounds=2)',
        'sister:request_help(evidence->card-help-1)',
        'sister:request_help(lore->card-help-2)',
        'sister:doc_list(3)',
      ],
      tZh,
    );
    expect(agg.map((a) => a.label)).toEqual(['协作补查 · 2 次', '本地材料查阅 · 3 项']);
    expect(agg.some((a) => /lazy|fast path|^sister$/i.test(a.label))).toBe(false);

    // 3. Running card streaming resetStream + UI XML/telemetry purification
    const runningRun = makeRun({
      runId: 'inq-w12-stream',
      title: '流式净标与重置推演',
      status: 'running',
      currentPhase: 'cards',
      pendingAuthorDecisionCount: 0,
    });
    const runningDetail = makeDetail(runningRun, {
      cards: [
        {
          cardId: 'card-stream',
          runId: runningRun.runId,
          nodeId: 'node-plan',
          sisterId: 'sister-01',
          sisterPersona: '世界线考据官 (world-verifier)',
          question: '核对跨线时间锚点',
          status: 'running',
          streamingText:
            '<sister_tool_call>{"tool":"doc_list","args":{}}</sister_tool_call>\n旧轮未清文本',
          toolTraceSummary: [
            'expert_soul_lazy_loaded(world-verifier:explorer)',
            'local_work_fast_path(maxRounds=2)',
            'sister:doc_list(4)',
            'sister:request_help(evidence->card-help-9)',
          ],
          updatedAtMs: 1_700_000_030_000,
        },
      ],
    });
    (mockBridge.listRuns as ReturnType<typeof vi.fn>).mockResolvedValue({
      ok: true,
      runs: [runningRun],
    });
    (mockBridge.getRunDetail as ReturnType<typeof vi.fn>).mockResolvedValue(runningDetail);

    render(<DeepCreativeView onClose={vi.fn()} />);
    fireEvent.click((await screen.findByText('流式净标与重置推演')).closest('button')!);
    fireEvent.click(await screen.findByRole('tab', { name: /专家卡片流/ }));

    expect(await screen.findByText(/旧轮未清文本/)).toBeTruthy();
    expect(document.body.textContent).not.toContain('sister_tool_call');
    expect(document.body.textContent).not.toContain('expert soul lazy loaded');
    expect(document.body.textContent).not.toContain('local work fast path');
    expect(document.querySelector('[data-tool-trace-group="request_help"]')?.textContent).toBe(
      '协作补查',
    );
    expect(document.querySelector('[data-tool-trace-group="materials"]')?.textContent).toBe(
      '本地材料查阅 · 4 项',
    );

    const streamKey = sisterStreamKey('inq-w12-stream', 'card-stream');
    await act(async () => {
      eventListener?.({
        projectPath: PROJECT_PATH,
        runId: 'inq-w12-stream',
        kind: 'sister-delta',
        cardId: 'card-stream',
        deltaText:
          '<sister_tool_call>{"tool":"web_search","args":{"query":"WEF"}}</sister_tool_call>',
        timestampMs: Date.now(),
      });
    });
    expect(document.body.textContent).not.toContain('sister_tool_call');

    // Reset stream between rounds with empty deltaText, then stream final prose
    await act(async () => {
      eventListener?.({
        projectPath: PROJECT_PATH,
        runId: 'inq-w12-stream',
        kind: 'sister-delta',
        cardId: 'card-stream',
        deltaText: '',
        resetStream: true,
        timestampMs: Date.now(),
      });
    });
    expect(useAppStore.getState().diStreamingByCard[streamKey]).toBe('');
    expect(screen.queryByText(/旧轮未清文本/)).toBeNull();

    await act(async () => {
      eventListener?.({
        projectPath: PROJECT_PATH,
        runId: 'inq-w12-stream',
        kind: 'sister-delta',
        cardId: 'card-stream',
        deltaText: '新一轮纯净定稿正文。',
        resetStream: true,
        timestampMs: Date.now(),
      });
    });
    expect(useAppStore.getState().diStreamingByCard[streamKey]).toBe('新一轮纯净定稿正文。');
    expect(await screen.findByText(/新一轮纯净定稿正文/)).toBeTruthy();

    // 4. applyDeepInquiryRetryEvent immediately flips pending card -> running on valid sister-delta
    const pendingRun = makeRun({
      runId: 'inq-pending-flip',
      status: 'running',
      currentPhase: 'cards',
      activeSistersCount: 0,
      pendingAuthorDecisionCount: 0,
    });
    const pendingDetail = makeDetail(pendingRun, {
      cards: [
        {
          cardId: 'card-pending-1',
          runId: pendingRun.runId,
          nodeId: 'node-plan',
          sisterId: 'sister-01',
          sisterPersona: '世界线考据官',
          question: '核对年表',
          status: 'pending',
          updatedAtMs: 1_700_000_030_000,
        },
      ],
    });
    const ignoredEmpty = applyDeepInquiryRetryEvent(pendingDetail, [pendingRun], pendingRun.runId, {
      projectPath: PROJECT_PATH,
      runId: pendingRun.runId,
      kind: 'sister-delta',
      cardId: 'card-pending-1',
      deltaText: '',
      timestampMs: Date.now(),
    });
    expect(ignoredEmpty.changed).toBe(false);

    const flipped = applyDeepInquiryRetryEvent(pendingDetail, [pendingRun], pendingRun.runId, {
      projectPath: PROJECT_PATH,
      runId: pendingRun.runId,
      kind: 'sister-delta',
      cardId: 'card-pending-1',
      deltaText: '首段流式分析',
      timestampMs: Date.now(),
    });
    expect(flipped.changed).toBe(true);
    expect(flipped.detail?.cards[0]?.status).toBe('running');
    expect(flipped.detail?.run?.activeSistersCount).toBe(1);
    expect(flipped.runs[0]?.activeSistersCount).toBe(1);

    const flippedOnReset = applyDeepInquiryRetryEvent(
      pendingDetail,
      [pendingRun],
      pendingRun.runId,
      {
        projectPath: PROJECT_PATH,
        runId: pendingRun.runId,
        kind: 'sister-delta',
        cardId: 'card-pending-1',
        deltaText: '',
        resetStream: true,
        timestampMs: Date.now(),
      },
    );
    expect(flippedOnReset.changed).toBe(true);
    expect(flippedOnReset.detail?.cards[0]?.status).toBe('running');
  });
});
