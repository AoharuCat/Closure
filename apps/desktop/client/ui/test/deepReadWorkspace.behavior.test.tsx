// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeepInquiryDesktopApi, DeepReadingDetailResult } from '@closure/shared-contracts';
import { DeepCreativeView } from '../src/features/deep-creative/DeepCreativeView';
import { useAppStore } from '../src/shared/store/appStore';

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

const PROJECT_PATH = '/proj/read-workspace';
const initialState = useAppStore.getState();

function makeReadingDetail(
  overrides: Partial<DeepReadingDetailResult> = {},
): DeepReadingDetailResult {
  return {
    ok: true,
    session: {
      sessionId: 'read-1',
      projectPath: PROJECT_PATH,
      slug: '20261112-salt-monopoly',
      title: '《盐铁论》精读拆解',
      docIds: ['doc-salt-01'],
      status: 'active',
      turnCount: 1,
      artifactDirRelPath: 'reading/20261112-salt-monopoly',
      createdAtMs: 1_700_000_000_000,
      updatedAtMs: 1_700_000_010_000,
    },
    outline: [
      { title: '本议第一', physicalPage: 5, printedPage: '1' },
      { title: '力耕第二', physicalPage: 14, printedPage: '10' },
    ],
    currentPageText: '文学曰：窃闻治人之道，防淫佚之原，广道德之端，抑末利而开仁义。',
    currentPhysicalPage: 5,
    currentPrintedPage: '1',
    turns: [
      {
        turnId: 'turn-1',
        sessionId: 'read-1',
        actionKind: 'overview',
        pageRangeLabel: '物理第 5 页 / 印刷第 1 页',
        physicalPage: 5,
        printedPage: '1',
        notesMarkdown: '### 全书鸟瞰\n\n核心冲突在于中央财政集权与豪强地方利益的拉锯。',
        citations: [],
        createdAtMs: 1_700_000_010_000,
      },
    ],
    ...overrides,
  };
}

describe('Stage 2 DeepReadWorkspace (/read) Behavior', () => {
  let mockBridge: DeepInquiryDesktopApi;

  beforeEach(() => {
    cleanup();
    useAppStore.setState(initialState, true);

    const detail = makeReadingDetail();
    mockBridge = {
      createRun: vi.fn(),
      listRuns: vi.fn().mockResolvedValue({ ok: true, runs: [] }),
      getRunDetail: vi.fn().mockResolvedValue({
        ok: true,
        run: {
          runId: 'inq-from-read',
          projectPath: PROJECT_PATH,
          slug: 'promoted-salt',
          mode: 'research',
          title: '从精读笔记升舱：盐铁专营权力寻租推演',
          rootQuestion: '专营官署如何催生走私黑市？',
          genrePreset: 'niche-lore-archivist',
          scalePreset: 'standard',
          status: 'running',
          currentPhase: 'plan',
          dualLoopRound: 1,
          activeSistersCount: 2,
          unreadResults: 0,
          pendingAuthorDecisionCount: 0,
          tokensSettled: 12_000,
          unlimitedCeiling: true,
          leaseHealth: 'healthy',
          artifactDirRelPath: 'research/promoted-salt',
          createdAtMs: Date.now(),
          updatedAtMs: Date.now(),
        },
        nodes: [],
        edges: [],
        cards: [],
        contradictions: [],
        divergenceOptions: [],
        consultations: [],
        steerReceipts: [],
        sources: [],
      }),
      controlRun: vi.fn(),
      sendSteerMessage: vi.fn(),
      markSeen: vi.fn(),
      submitDecision: vi.fn(),
      consultCard: vi.fn(),
      promoteConsultation: vi.fn(),
      stageApplyPlan: vi.fn(),
      startReading: vi.fn().mockResolvedValue(detail),
      runReadingAction: vi.fn().mockImplementation(async (input) =>
        makeReadingDetail({
          turns: [
            ...detail.turns,
            {
              turnId: `turn-${input.actionKind}`,
              sessionId: 'read-1',
              actionKind: input.actionKind,
              notesMarkdown: `已执行动作：${input.actionKind}`,
              citations: [],
              createdAtMs: Date.now(),
            },
          ],
        }),
      ),
      listReadingSessions: vi.fn().mockResolvedValue({ ok: true, sessions: [] }),
      getReadingDetail: vi.fn().mockImplementation(async ({ physicalPage }) =>
        makeReadingDetail({
          currentPhysicalPage: physicalPage ?? 5,
          currentPrintedPage: physicalPage === 14 ? '10' : '1',
          currentPageText:
            physicalPage === 14 ? '大夫曰：王者塞天财，禁关市。' : detail.currentPageText,
        }),
      ),
      promoteNoteToInquiry: vi.fn().mockResolvedValue({
        ok: true,
        run: {
          runId: 'inq-from-read',
          projectPath: PROJECT_PATH,
          slug: 'promoted-salt',
          mode: 'research',
          title: '从精读笔记升舱：盐铁专营权力寻租推演',
          rootQuestion: '专营官署如何催生走私黑市？',
          genrePreset: 'niche-lore-archivist',
          scalePreset: 'standard',
          status: 'running',
          currentPhase: 'plan',
          dualLoopRound: 1,
          activeSistersCount: 2,
          unreadResults: 0,
          pendingAuthorDecisionCount: 0,
          tokensSettled: 12_000,
          unlimitedCeiling: true,
          leaseHealth: 'healthy',
          artifactDirRelPath: 'research/promoted-salt',
          createdAtMs: Date.now(),
          updatedAtMs: Date.now(),
        },
      }),
      dispatchCardBoard: vi.fn(),
      onEvent: vi.fn().mockReturnValue(() => {}),
    };

    (window as unknown as { closureDesktop: Record<string, unknown> }).closureDesktop = {
      deepInquiry: mockBridge,
    };

    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      currentProject: {
        path: PROJECT_PATH,
        name: 'ReadProj',
        createdAt: '2026-11-12T00:00:00Z',
        updatedAt: '2026-11-12T00:00:00Z',
      } as never,
    });
  });

  afterEach(() => {
    cleanup();
  });

  it('starts a /read session, jumps physical/printed dual pages, triggers 8 reading actions, and promotes notes to Deep Inquiry', async () => {
    render(<DeepCreativeView onClose={vi.fn()} />);

    // Switch to /read mode
    fireEvent.click(await screen.findByTestId('di-mode-read'));
    expect(await screen.findByTestId('di-deep-read-workspace')).toBeTruthy();

    // Enter a doc ID and start reading
    const docInput = screen.getByTestId('di-read-custom-doc-input');
    fireEvent.change(docInput, { target: { value: 'doc-salt-01' } });
    fireEvent.click(screen.getByTestId('di-start-reading-btn'));

    expect(await screen.findByText(/窃闻治人之道/)).toBeTruthy();
    expect(screen.getByText(/物理页：5/)).toBeTruthy();
    expect(screen.getByText(/书印页：1/)).toBeTruthy();

    // Jump to physical page 14 -> updates printed page to 10
    const pageInput = screen.getByTestId('di-read-page-input');
    fireEvent.change(pageInput, { target: { value: '14' } });
    fireEvent.click(screen.getByTestId('di-read-jump-btn'));
    expect(await screen.findByText(/王者塞天财/)).toBeTruthy();

    // Verify all 8 action buttons exist and run `presuppose`
    for (const kind of [
      'overview',
      'reconstruct',
      'presuppose',
      'transform',
      'compare',
      'translate',
      'reread',
      'generate',
    ]) {
      expect(document.querySelector(`[data-read-action="${kind}"]`)).toBeTruthy();
    }
    fireEvent.click(document.querySelector('[data-read-action="presuppose"]') as HTMLButtonElement);
    expect(await screen.findByText(/已执行动作：presuppose/)).toBeTruthy();

    // Promote turn-1 note directly into Deep Inquiry workbench
    fireEvent.click(screen.getByTestId('di-promote-note-turn-1'));
    await waitFor(() => {
      expect(mockBridge.promoteNoteToInquiry).toHaveBeenCalledWith({
        projectPath: PROJECT_PATH,
        sessionId: 'read-1',
        turnId: 'turn-1',
      });
    });

    // Workbench automatically switches to 'inquiry' mode and opens the promoted run!
    const detail = await screen.findByTestId('di-run-detail');
    expect(detail).toBeTruthy();
    expect(detail.textContent).toContain('从精读笔记升舱：盐铁专营权力寻租推演');
  });

  it('localizes reading error, retries last failed action, and clears lastRetryAction when switching reading session or project', async () => {
    const failedDetail = {
      ok: false as const,
      error: 'cli-acp-location-unsupported',
    };
    (mockBridge.runReadingAction as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce(failedDetail)
      .mockResolvedValueOnce(
        makeReadingDetail({
          turns: [
            ...makeReadingDetail().turns,
            {
              turnId: 'turn-retry-ok',
              sessionId: 'read-1',
              actionKind: 'presuppose',
              notesMarkdown: '重试成功',
              citations: [],
              createdAtMs: Date.now(),
            },
          ],
        }),
      );

    render(<DeepCreativeView onClose={vi.fn()} />);
    fireEvent.click(await screen.findByTestId('di-mode-read'));
    fireEvent.change(screen.getByTestId('di-read-custom-doc-input'), {
      target: { value: 'doc-salt-01' },
    });
    fireEvent.click(screen.getByTestId('di-start-reading-btn'));
    expect(await screen.findByText(/窃闻治人之道/)).toBeTruthy();

    // Trigger action that fails with raw location-unsupported error -> localized proxy guidance + retry button
    fireEvent.click(document.querySelector('[data-read-action="presuppose"]') as HTMLButtonElement);
    const retryBtn = await screen.findByTestId('di-read-retry-btn');
    expect(document.body.textContent).toContain('代理');
    expect(document.body.textContent).not.toContain('cli-acp-location-unsupported');

    // Clicking retry replays the failed action and succeeds
    fireEvent.click(retryBtn);
    expect(await screen.findByText(/重试成功/)).toBeTruthy();

    // Fail again, then switch reading session -> stale lastRetryAction MUST be cleared
    (mockBridge.runReadingAction as ReturnType<typeof vi.fn>).mockResolvedValueOnce(failedDetail);
    fireEvent.click(document.querySelector('[data-read-action="presuppose"]') as HTMLButtonElement);
    expect(await screen.findByTestId('di-read-retry-btn')).toBeTruthy();

    act(() => {
      useAppStore.setState({
        diCurrentReadingId: 'read-2',
        diReadingError: 'cli-acp-location-unsupported',
      });
    });
    await waitFor(() => {
      expect(screen.queryByTestId('di-read-retry-btn')).toBeNull();
    });

    // Switch back, fail again, then switch project -> lastRetryAction MUST also be cleared
    act(() => {
      useAppStore.setState({
        diCurrentReadingId: 'read-1',
        diReadingError: null,
      });
    });
    (mockBridge.runReadingAction as ReturnType<typeof vi.fn>).mockResolvedValueOnce(failedDetail);
    fireEvent.click(document.querySelector('[data-read-action="presuppose"]') as HTMLButtonElement);
    expect(await screen.findByTestId('di-read-retry-btn')).toBeTruthy();

    act(() => {
      useAppStore.setState({
        currentProject: {
          path: '/proj/other-read-workspace',
          name: 'OtherReadProj',
          createdAt: '2026-11-12T00:00:00Z',
          updatedAt: '2026-11-12T00:00:00Z',
        } as never,
        diReadingError: 'cli-acp-location-unsupported',
      });
    });
    await waitFor(() => {
      expect(screen.queryByTestId('di-read-retry-btn')).toBeNull();
    });
  });
});
