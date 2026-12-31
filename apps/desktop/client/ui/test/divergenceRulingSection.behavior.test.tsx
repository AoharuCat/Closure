// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DeepInquiryDesktopApi,
  DeepInquiryDetailResult,
  DeepInquiryRunSummary,
} from '@closure/shared-contracts';
import { DeepCreativeView } from '../src/features/deep-creative/DeepCreativeView';
import { useAppStore } from '../src/shared/store/appStore';
import { useDeepInquiryStore } from '../src/shared/store/deepInquiryStore';

if (typeof window !== 'undefined' && typeof window.ResizeObserver !== 'function') {
  Object.defineProperty(window, 'ResizeObserver', {
    value: class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
    configurable: true,
    writable: true,
  });
}

const PROJECT_PATH = '/proj/divergence-ruling-ui';
const initialState = useAppStore.getState();

function makeRun(overrides: Partial<DeepInquiryRunSummary> = {}): DeepInquiryRunSummary {
  return {
    runId: 'inq-div-1',
    projectPath: PROJECT_PATH,
    slug: '20261214-divergence-ruling',
    mode: 'research',
    title: '分岔路线拍板回归推演',
    rootQuestion: '女主是否当场揭穿伪造诏书？',
    genrePreset: 'worldbuilding-progressive',
    scalePreset: 'standard',
    status: 'awaiting-author',
    currentPhase: 'divergence',
    dualLoopRound: 1,
    activeSistersCount: 0,
    unreadResults: 0,
    pendingAuthorDecisionCount: 1,
    tokensSettled: 42_000,
    unlimitedCeiling: true,
    leaseHealth: 'healthy',
    artifactDirRelPath: 'research/20261214-divergence-ruling',
    createdAtMs: 1_700_000_000_000,
    updatedAtMs: 1_700_000_010_000,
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
        question: '拆解核心矛盾',
        coveredByCardIds: [],
        updatedAtMs: 1_700_000_001_000,
      },
    ],
    edges: [],
    cards: [],
    contradictions: [],
    divergenceOptions: [
      {
        optionId: 'route-1',
        title: '路线一：当场揭穿伪诏',
        summary: '当庭掀桌，直接引爆朝堂决裂与正面交锋',
        pros: ['爆发力强'],
        cons: ['底牌过早暴露'],
        affectedChaptersHint: '第12-15章',
        recommended: true,
      },
      {
        optionId: 'route-2',
        title: '路线二：暗中留证反杀',
        summary: '隐忍收集人证物证，留待秋猎高潮连根拔起',
        pros: ['伏笔扎实'],
        cons: ['前期憋屈'],
        affectedChaptersHint: '第12-20章',
      },
    ],
    consultations: [],
    steerReceipts: [],
    sources: [],
    narrativeReportMarkdown: '## 故事圣经报告\n\n已按路线更新。',
    auditReportMarkdown: '## 考据报告',
    ...overrides,
  };
}

function routeBox(name: string): HTMLInputElement {
  return screen.getByRole('checkbox', { name }) as HTMLInputElement;
}

async function openRun(title: string) {
  fireEvent.click((await screen.findByText(title)).closest('button')!);
}

function setupBridge(
  runs: DeepInquiryRunSummary[],
  detailsByRunId: Record<string, DeepInquiryDetailResult>,
) {
  const submitDecision = vi.fn();
  const getLivingGapTree = vi.fn().mockResolvedValue({ ok: true, livingGapTree: null });
  const mockBridge = {
    listRuns: vi.fn().mockResolvedValue({ ok: true, runs }),
    getRunDetail: vi.fn(async ({ runId }: { runId: string }) => detailsByRunId[runId]),
    markSeen: vi.fn().mockResolvedValue({ ok: true }),
    submitDecision,
    getLivingGapTree,
    listReadingSessions: vi.fn().mockResolvedValue({ ok: true, sessions: [] }),
    onEvent: vi.fn().mockReturnValue(() => {}),
  } as unknown as DeepInquiryDesktopApi;

  (window as unknown as { closureDesktop: Record<string, unknown> }).closureDesktop = {
    deepInquiry: mockBridge,
    research: { activityList: vi.fn().mockResolvedValue([]) },
  };
  useAppStore.setState({
    resolvedLocale: 'zh-CN',
    currentProject: {
      path: PROJECT_PATH,
      name: 'DivergenceNovel',
      createdAt: '2026-12-14T00:00:00Z',
      updatedAt: '2026-12-14T00:00:00Z',
    } as never,
  });
  return { mockBridge, submitDecision, getLivingGapTree };
}

describe('DivergenceRulingSection behavior & state machine', () => {
  beforeEach(() => {
    cleanup();
    useAppStore.setState(initialState, true);
  });

  afterEach(() => {
    cleanup();
    useAppStore.setState(initialState, true);
  });
  it('disables empty submit, supports note-only label, locks inputs while submitting, and retains ruled echo with resumed next-step CTA', async () => {
    const run = makeRun();
    const { submitDecision, getLivingGapTree } = setupBridge([run], {
      [run.runId]: makeDetail(run),
    });
    let resolveSubmit!: (value: { ok: boolean; detail: DeepInquiryDetailResult }) => void;
    submitDecision.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSubmit = resolve;
        }),
    );
    render(<DeepCreativeView onClose={vi.fn()} />);
    await openRun('分岔路线拍板回归推演');
    expect(await screen.findByTestId('di-divergence-section')).toBeTruthy();

    const submitBtn = screen.getByTestId('di-submit-divergence-btn') as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(true);
    expect(submitBtn.textContent).toContain('(0)');
    expect(screen.getByTestId('di-divergence-hint').textContent).toContain('至少勾选一条路线');

    const noteBox = screen.getByPlaceholderText(/融合设想/) as HTMLTextAreaElement;
    fireEvent.change(noteBox, { target: { value: '只写融合方向不选单项' } });
    expect(submitBtn.disabled).toBe(false);
    expect(submitBtn.textContent).toBe('按备注设想确认');

    const route1 = routeBox('路线一：当场揭穿伪诏');
    fireEvent.click(route1);
    expect(route1.checked).toBe(true);
    expect(route1.closest('article')?.className).toContain('is-selected');
    expect(submitBtn.textContent).toContain('(1)');

    fireEvent.click(submitBtn);
    expect(submitBtn.disabled).toBe(true);
    expect(submitBtn.textContent).toBe('正在提交确认…');
    expect(route1.disabled).toBe(true);
    expect(noteBox.disabled).toBe(true);
    fireEvent.click(submitBtn);
    expect(submitDecision).toHaveBeenCalledTimes(1);

    const resumedRun = makeRun({
      status: 'running',
      currentPhase: 'report',
      pendingAuthorDecisionCount: 0,
    });
    const resumedDetail = makeDetail(resumedRun, {
      selectedDivergenceOptionIds: ['route-1'],
      authorDecisionNote: '只写融合方向不选单项',
    });
    await act(async () => {
      resolveSubmit({ ok: true, detail: resumedDetail });
    });

    const successBanner = await screen.findByTestId('di-divergence-submit-success');
    expect(successBanner.textContent).toContain('已确认，推演已继续推进');
    expect(route1.checked).toBe(true);
    expect(noteBox.value).toBe('只写融合方向不选单项');
    expect(route1.closest('article')?.className).toContain('is-ruled');
    expect(screen.getByTestId('di-divergence-ruled-badge-route-1').textContent).toBe('已确认');
    expect(screen.getByTestId('di-tab-divergence-ruled-badge').textContent).toBe('已确认');
    expect(submitBtn.disabled).toBe(true);
    expect(submitBtn.textContent).toBe('当前路线已确认');
    expect(getLivingGapTree).toHaveBeenCalled();

    // Does not hijack tab automatically; clicking next-step CTA jumps to DAG tab
    expect(screen.getByTestId('di-divergence-section')).toBeTruthy();
    fireEvent.click(screen.getByTestId('di-divergence-next-step-btn'));
    expect(await screen.findByTestId('di-inquiry-dag')).toBeTruthy();
  });

  it('shows tailored running and completed post-submit next-step banners and jumps to report', async () => {
    const runningRun = makeRun({
      runId: 'inq-running',
      title: '进行中推演',
      status: 'running',
      currentPhase: 'cards',
      pendingAuthorDecisionCount: 0,
    });
    const completedRun = makeRun({
      runId: 'inq-done',
      title: '已完成推演',
      status: 'completed',
      currentPhase: 'report',
      pendingAuthorDecisionCount: 0,
    });
    const { submitDecision } = setupBridge([runningRun, completedRun], {
      [runningRun.runId]: makeDetail(runningRun),
      [completedRun.runId]: makeDetail(completedRun),
    });
    submitDecision
      .mockResolvedValueOnce({
        ok: true,
        detail: makeDetail(runningRun, { selectedDivergenceOptionIds: ['route-1'] }),
      })
      .mockResolvedValueOnce({
        ok: true,
        detail: makeDetail(completedRun, { selectedDivergenceOptionIds: ['route-2'] }),
      });

    render(<DeepCreativeView onClose={vi.fn()} />);
    fireEvent.click((await screen.findByText('进行中推演')).closest('button')!);
    fireEvent.click(await screen.findByRole('tab', { name: /路线选择/ }));
    fireEvent.click(routeBox('路线一：当场揭穿伪诏'));
    fireEvent.click(screen.getByTestId('di-submit-divergence-btn'));
    expect((await screen.findByTestId('di-divergence-submit-success')).textContent).toContain(
      '路线选择已生效',
    );
    expect(screen.getByTestId('di-divergence-next-step-btn').textContent).toContain('查看推演进度');

    // Switch to completed run: previous success banner must not leak
    fireEvent.click(screen.getByTestId('di-detail-back-btn'));
    fireEvent.click((await screen.findByText('已完成推演')).closest('button')!);
    fireEvent.click(await screen.findByRole('tab', { name: /路线选择/ }));
    expect(screen.queryByTestId('di-divergence-submit-success')).toBeNull();

    fireEvent.click(screen.getByRole('checkbox', { name: '路线二：暗中留证反杀' }));
    fireEvent.click(screen.getByTestId('di-submit-divergence-btn'));

    const completedSuccess = await screen.findByTestId('di-divergence-submit-success');
    expect(completedSuccess.textContent).toContain('已按所选路线更新结果');
    fireEvent.click(screen.getByTestId('di-divergence-next-step-btn'));
    expect(await screen.findByText(/故事圣经报告/)).toBeTruthy();
  });

  it('rehydrates saved decision summary on reopen and supports editing & resetting draft changes', async () => {
    const run = makeRun({
      runId: 'inq-rehydrated',
      title: '重进回显推演',
      status: 'completed',
      currentPhase: 'report',
      pendingAuthorDecisionCount: 0,
    });
    const detail = makeDetail(run, {
      selectedDivergenceOptionIds: ['route-1'],
      authorDecisionNote: '保留反转伏笔',
    });
    const { submitDecision } = setupBridge([run], { [run.runId]: detail });
    submitDecision
      .mockResolvedValueOnce({
        ok: true,
        detail: makeDetail(run, {
          selectedDivergenceOptionIds: ['route-1', 'route-2'],
          authorDecisionNote: '双线融合',
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        detail: makeDetail(run, {
          selectedDivergenceOptionIds: [],
          authorDecisionNote: '仅靠批注推进',
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        detail: makeDetail(run, {
          selectedDivergenceOptionIds: ['route-1'],
          authorDecisionNote: '',
        }),
      });

    render(<DeepCreativeView onClose={vi.fn()} />);
    fireEvent.click((await screen.findByText('重进回显推演')).closest('button')!);
    fireEvent.click(await screen.findByRole('tab', { name: /路线选择/ }));

    const summary = await screen.findByTestId('di-divergence-ruled-summary');
    expect(summary.textContent).toContain('路线一：当场揭穿伪诏');

    const route1 = routeBox('路线一：当场揭穿伪诏');
    const route2 = routeBox('路线二：暗中留证反杀');
    const noteBox = screen.getByPlaceholderText(/融合设想/) as HTMLTextAreaElement;
    const submitBtn = screen.getByTestId('di-submit-divergence-btn') as HTMLButtonElement;

    expect(route1.checked).toBe(true);
    expect(route2.checked).toBe(false);
    expect(noteBox.value).toBe('保留反转伏笔');
    expect(submitBtn.disabled).toBe(true);
    expect(submitBtn.textContent).toBe('当前路线已确认');

    // Modify selection -> enables update button & shows reset button
    fireEvent.click(route2);
    fireEvent.change(noteBox, { target: { value: '双线融合' } });
    expect(submitBtn.disabled).toBe(false);
    expect(submitBtn.textContent).toContain('更新所选路线 (2)');
    const resetBtn = screen.getByTestId('di-reset-divergence-draft-btn');

    // Reset restores saved state cleanly
    fireEvent.click(resetBtn);
    expect(route2.checked).toBe(false);
    expect(noteBox.value).toBe('保留反转伏笔');
    expect(submitBtn.disabled).toBe(true);

    const expectSubmitted = (patch: Record<string, unknown>) =>
      waitFor(() =>
        expect(submitDecision).toHaveBeenLastCalledWith(expect.objectContaining(patch)),
      );

    // Edit again and submit update
    fireEvent.click(route2);
    fireEvent.change(noteBox, { target: { value: '双线融合' } });
    fireEvent.click(submitBtn);
    await expectSubmitted({
      runId: 'inq-rehydrated',
      selectedOptionIds: ['route-1', 'route-2'],
      authorNote: '双线融合',
    });
    expect(await screen.findByTestId('di-divergence-ruled-badge-route-2')).toBeTruthy();

    // Switch from routes -> note-only (explicit selectedOptionIds: [])
    fireEvent.click(route1);
    fireEvent.click(route2);
    fireEvent.change(noteBox, { target: { value: '仅靠批注推进' } });
    expect(submitBtn.textContent).toBe('更新路线备注');
    fireEvent.click(submitBtn);
    await expectSubmitted({
      runId: 'inq-rehydrated',
      selectedOptionIds: [],
      authorNote: '仅靠批注推进',
    });
    expect(route1.checked).toBe(false);
    expect(route2.checked).toBe(false);

    // Clear saved note while selecting route-1 (explicit authorNote: '')
    fireEvent.click(route1);
    fireEvent.change(noteBox, { target: { value: '' } });
    fireEvent.click(submitBtn);
    await expectSubmitted({
      runId: 'inq-rehydrated',
      selectedOptionIds: ['route-1'],
      authorNote: '',
    });
    expect(noteBox.value).toBe('');
  });

  it('isolates submit errors from diDetailError, preserves partial resume banner, guards res.detail.ok, and guides to blocking contradictions', async () => {
    const partialRun = makeRun({
      runId: 'inq-err-div',
      title: '报错回显分岔推演',
      status: 'partial',
      currentPhase: 'divergence',
      pendingAuthorDecisionCount: 0,
    });
    const planRun = makeRun({
      runId: 'inq-err-plan',
      title: '规划审批失败推演',
      status: 'awaiting-author',
      currentPhase: 'plan',
    });
    const blockedRun = makeRun({
      runId: 'inq-blocked-contra',
      title: '尚有矛盾待裁决推演',
      status: 'awaiting-author',
      currentPhase: 'divergence',
    });
    const blockedDetail = makeDetail(blockedRun, {
      contradictions: [
        {
          contradictionId: 'contra-b1',
          runId: blockedRun.runId,
          nodeId: 'node-plan',
          category: 'fact_error',
          severity: 'high',
          title: '核心时间线冲突',
          claimA: { text: '甲说子时' },
          claimB: { text: '乙说亥时' },
          recommendedDisposition: 'escalate_to_author',
        },
      ],
    });
    const { submitDecision } = setupBridge([partialRun, planRun, blockedRun], {
      [partialRun.runId]: makeDetail(partialRun),
      [planRun.runId]: makeDetail(planRun, { divergenceOptions: [] }),
      [blockedRun.runId]: blockedDetail,
    });
    submitDecision
      .mockResolvedValueOnce({ ok: false, error: 'backend_rejected_empty_ruling' })
      .mockResolvedValueOnce({
        ok: true,
        detail: { ...makeDetail(partialRun, { divergenceOptions: [] }), ok: false },
      })
      .mockResolvedValueOnce({ ok: false, error: 'plan_dispatch_timeout' })
      .mockResolvedValueOnce({
        ok: true,
        detail: makeDetail(
          makeRun({
            ...planRun,
            status: 'running',
            currentPhase: 'cards',
            pendingAuthorDecisionCount: 0,
          }),
          { divergenceOptions: [] },
        ),
      })
      .mockResolvedValueOnce({
        ok: true,
        detail: { ...blockedDetail, selectedDivergenceOptionIds: ['route-1'] },
      });

    render(<DeepCreativeView onClose={vi.fn()} />);
    await openRun('报错回显分岔推演');
    fireEvent.click(await screen.findByRole('tab', { name: /路线选择/ }));

    expect(screen.getByTestId('di-partial-error-banner')).toBeTruthy();
    const route1 = routeBox('路线一：当场揭穿伪诏');
    const noteBox = screen.getByPlaceholderText(/融合设想/) as HTMLTextAreaElement;
    fireEvent.click(route1);
    fireEvent.change(noteBox, { target: { value: '保留我的失败草稿' } });
    fireEvent.click(screen.getByTestId('di-submit-divergence-btn'));
    expect((await screen.findByTestId('di-divergence-submit-error')).textContent).toContain(
      '提交确认失败',
    );
    expect(route1.checked).toBe(true);
    expect(noteBox.value).toBe('保留我的失败草稿');
    // Error stays isolated in local FieldError: no diDetailError pollution, no double error, partial banner preserved
    expect(useDeepInquiryStore.getState().diDetailErrorByRunId['inq-err-div']).toBeUndefined();
    const bars = Array.from(document.querySelectorAll('.fui-MessageBar'));
    expect(bars.some((el) => el.textContent?.includes('backend_rejected_empty_ruling'))).toBe(
      false,
    );
    expect(screen.getByTestId('di-partial-error-banner')).toBeTruthy();
    expect(screen.getByTestId('di-partial-resume-btn')).toBeTruthy();
    await act(async () => {
      await useDeepInquiryStore
        .getState()
        .diSubmitDecision({ runId: 'inq-err-div', selectedOptionIds: ['route-1'] });
    });
    expect(useDeepInquiryStore.getState().diCurrentDetail?.divergenceOptions.length).toBe(2);
    fireEvent.click(screen.getByTestId('di-detail-back-btn'));
    await openRun('规划审批失败推演');
    fireEvent.click(await screen.findByTestId('di-awaiting-banner-action'));
    expect((await screen.findByTestId('di-plan-approve-error')).textContent).toContain(
      '批准规划失败',
    );
    fireEvent.click(screen.getByTestId('di-awaiting-banner-action'));
    await waitFor(() => expect(screen.queryByTestId('di-plan-approve-error')).toBeNull());
    fireEvent.click(screen.getByTestId('di-detail-back-btn'));
    await openRun('尚有矛盾待裁决推演');
    fireEvent.click(await screen.findByRole('checkbox', { name: '路线一：当场揭穿伪诏' }));
    fireEvent.click(screen.getByTestId('di-submit-divergence-btn'));
    expect((await screen.findByTestId('di-divergence-submit-success')).textContent).toContain(
      '矛盾裁决',
    );
    fireEvent.click(screen.getByTestId('di-divergence-next-step-btn'));
    expect(await screen.findByTestId('di-contradiction-triage')).toBeTruthy();
  });
});
