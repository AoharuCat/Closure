// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CardBoardRunView, DeepInquiryDesktopApi } from '@closure/shared-contracts';
import { AgentMessages } from '../src/features/agent-panel/AgentMessages';
import { InterruptedWorkBanner } from '../src/features/agent-panel/InterruptedWorkBanner';
import { WorkbenchTaskCapsule } from '../src/features/agent-panel/WorkbenchTaskCapsule';
import { extractDeepInquiryProposals } from '../src/features/agent-panel/DeepInquiryProposalCard';
import { useAppStore } from '../src/shared/store/appStore';
import { useDeepInquiryStore } from '../src/shared/store/deepInquiryStore';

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

const PROJECT_PATH = '/proj/chat-smart-reach';
const initialState = useAppStore.getState();
const initialDiState = useDeepInquiryStore.getState();

describe('Stage 2 Chat Proposal Card, InlineCardOwnerBoard & Stage 1 Resumability Extensions', () => {
  let mockBridge: DeepInquiryDesktopApi;

  beforeEach(() => {
    cleanup();
    useAppStore.setState(initialState, true);
    useDeepInquiryStore.setState(initialDiState, true);

    mockBridge = {
      createRun: vi.fn().mockResolvedValue({
        ok: true,
        run: {
          runId: 'inq-upgraded-99',
          projectPath: PROJECT_PATH,
          slug: 'upgraded-99',
          mode: 'research',
          title: '宗门大比多线暗杀推演',
          rootQuestion: '三方刺客在同一时辰动手的动机与破绽',
          genrePreset: 'mystery-asymmetry',
          scalePreset: 'standard',
          status: 'running',
          currentPhase: 'plan',
          dualLoopRound: 1,
          activeSistersCount: 4,
          unreadResults: 0,
          pendingAuthorDecisionCount: 0,
          tokensSettled: 0,
          unlimitedCeiling: true,
          leaseHealth: 'healthy',
          artifactDirRelPath: 'research/upgraded-99',
          createdAtMs: Date.now(),
          updatedAtMs: Date.now(),
        },
      }),
      listRuns: vi.fn().mockResolvedValue({ ok: true, runs: [] }),
      getRunDetail: vi.fn().mockResolvedValue({
        ok: true,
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
      consultCard: vi.fn().mockImplementation(async (input) => ({
        ok: true,
        consultation: {
          consultationId: 'c-inline-1',
          cardId: input.cardId,
          runId: input.runId,
          question: input.question,
          answerMarkdown: '内嵌只读追问回复：刺客袖口带有药王谷丹灰。',
          createdAtMs: Date.now(),
        },
      })),
      promoteConsultation: vi.fn(),
      stageApplyPlan: vi.fn(),
      startReading: vi.fn(),
      runReadingAction: vi.fn(),
      listReadingSessions: vi.fn().mockResolvedValue({ ok: true, sessions: [] }),
      getReadingDetail: vi.fn(),
      promoteNoteToInquiry: vi.fn(),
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
        name: 'SmartReachProj',
        createdAt: '2026-11-12T00:00:00Z',
        updatedAt: '2026-11-12T00:00:00Z',
      } as never,
    });
    useAppStore.setState({
      agentSessionId: 'sid-chat-1',
    });
  });

  afterEach(() => {
    cleanup();
  });

  it('strips <DEEP_INQUIRY_PROPOSAL> tags cleanly (including trailing partial tags) without leaking raw XML', () => {
    const raw = `我们可以先梳理想法。\n<DEEP_INQUIRY_PROPOSAL>{"proposalId":"prop-1","title":"宗门大比多线暗杀推演","reasonSummary":"涉及四名角色不在场证明交叉核验","rootQuestion":"三方刺客在同一时辰动手的动机与破绽","genrePreset":"mystery-asymmetry","estimatedMinutes":4,"suggestedSisters":4,"relatedDocsCount":2}</DEEP_INQUIRY_PROPOSAL>`;
    const res = extractDeepInquiryProposals(raw);
    expect(res.cleanText).toBe('我们可以先梳理想法。');
    expect(res.proposals).toHaveLength(1);
    expect(res.proposals[0].proposalId).toBe('prop-1');

    const streamingPartial = '前半段正文<DEEP_INQUIRY_PROPOSAL>{"proposalId":"p-half';
    expect(extractDeepInquiryProposals(streamingPartial).cleanText).toBe('前半段正文');
  });

  it('renders DeepInquiryProposalCard at assistant message tail, confirms upgrade to workbench, or dismisses quietly', async () => {
    const content = `这是我的初步建议。\n<DEEP_INQUIRY_PROPOSAL>{"proposalId":"prop-1","title":"宗门大比多线暗杀推演","reasonSummary":"涉及四名角色不在场证明交叉核验","rootQuestion":"三方刺客在同一时辰动手的动机与破绽","genrePreset":"mystery-asymmetry","estimatedMinutes":4,"suggestedSisters":4,"relatedDocsCount":2}</DEEP_INQUIRY_PROPOSAL>`;

    const { container } = render(
      <AgentMessages
        messages={[
          {
            id: 'm-1',
            role: 'assistant',
            content,
            settledHistory: true,
          },
        ]}
        error={null}
        loading={false}
      />,
    );

    expect(container.textContent).not.toContain('DEEP_INQUIRY_PROPOSAL');
    expect(screen.getByTestId('di-proposal-card')).toBeTruthy();
    expect(screen.getByText('宗门大比多线暗杀推演')).toBeTruthy();

    const beforeTick = useDeepInquiryStore.getState().diOpenWorkbenchTick;
    fireEvent.click(
      document.querySelector('[data-proposal-confirm="prop-1"]') as HTMLButtonElement,
    );

    await waitFor(() => {
      expect(mockBridge.createRun).toHaveBeenCalledWith(
        expect.objectContaining({
          projectPath: PROJECT_PATH,
          title: '宗门大比多线暗杀推演',
          genrePreset: 'mystery-asymmetry',
          sisterParallel: 4,
          sourceSessionId: 'sid-chat-1',
        }),
      );
      expect(useDeepInquiryStore.getState().diOpenWorkbenchTick).toBeGreaterThan(beforeTick);
    });
  });

  it('intercepts card_board_dispatch tool result to render 3-lane InlineCardOwnerBoard and supports inline R40 consultation', async () => {
    const boardPayload: CardBoardRunView = {
      ok: true,
      runId: 'board-run-7',
      boardTitle: '三主角支线动机并行核查',
      status: 'running',
      cards: [
        {
          cardId: 'cb-pending',
          runId: 'board-run-7',
          nodeId: 'n1',
          sisterId: 's1',
          sisterPersona: '伏笔核查员',
          question: '第5章玉佩去向',
          status: 'pending',
          updatedAtMs: 1_000,
        },
        {
          cardId: 'cb-running',
          runId: 'board-run-7',
          nodeId: 'n1',
          sisterId: 's2',
          sisterPersona: '时间线精算师',
          question: '朔望月潮汐时刻',
          status: 'running',
          streamingText: '正在核对初三潮位…',
          updatedAtMs: 2_000,
        },
        {
          cardId: 'cb-done',
          runId: 'board-run-7',
          nodeId: 'n1',
          sisterId: 's3',
          sisterPersona: '药理考据官',
          question: '鹤顶红发作时辰',
          status: 'completed',
          deliverySha256: 'abcdef123456',
          summaryExcerpt: '酒中掺入寒潭水后延缓半个时辰发作。',
          updatedAtMs: 3_000,
        },
      ],
    };

    render(
      <AgentMessages
        messages={[
          {
            id: 'm-tool-1',
            role: 'tool',
            content: '',
            toolResults: [
              {
                toolCallId: 'tc-board-1',
                toolName: 'card_board_dispatch',
                output: JSON.stringify(boardPayload),
                metadata: boardPayload,
              },
            ],
          },
        ]}
        error={null}
        loading={false}
      />,
    );

    expect(screen.getByTestId('di-inline-card-board')).toBeTruthy();
    expect(screen.getByText('三主角支线动机并行核查')).toBeTruthy();

    // Click completed card tile to open drawer + send R40 read-only consultation
    fireEvent.click(document.querySelector('[data-kanban-card-id="cb-done"]') as HTMLButtonElement);
    const drawer = await screen.findByTestId('di-kanban-card-drawer');
    expect(drawer).toBeTruthy();
    expect(within(drawer).getByText(/延缓半个时辰发作/)).toBeTruthy();

    const input = screen.getByTestId('di-kanban-consult-input');
    fireEvent.change(input, { target: { value: '这种毒药会留下什么外部症状？' } });
    fireEvent.click(screen.getByTestId('di-kanban-consult-send'));

    expect(await screen.findByText(/刺客袖口带有药王谷丹灰/)).toBeTruthy();
  });

  it('surfaces deep-inquiry and deep-read items in InterruptedWorkBanner and WorkbenchTaskCapsule, hiding capsule when empty', () => {
    const emptyRender = render(
      <WorkbenchTaskCapsule
        locale="zh-CN"
        onInspectChild={vi.fn()}
        onOpenDeepCreative={vi.fn()}
        onShowAll={vi.fn()}
      />,
    );
    expect(emptyRender.container.querySelector('.wb-task-capsule')).toBeNull();
    emptyRender.unmount();

    useAppStore.setState({
      interruptedWorkItems: [
        {
          id: 'deep-inquiry:inq-88',
          kind: 'deep-inquiry',
          projectPath: PROJECT_PATH,
          title: '王都地下水道防线推演',
          detail: '红队质询第 2 轮待恢复',
          updatedAtMs: Date.now(),
          resumable: true,
        },
        {
          id: 'deep-read:read-22',
          kind: 'deep-read',
          projectPath: PROJECT_PATH,
          title: '《考工记》城制拆书',
          detail: '精读至物理第 36 页',
          updatedAtMs: Date.now(),
          resumable: true,
        },
      ],
    });

    render(<InterruptedWorkBanner />);
    expect(screen.getByTestId('interrupted-work-banner').textContent).toContain('深度推演');
    expect(screen.getByTestId('interrupted-work-banner').textContent).toContain('深度共读');

    const capRender = render(
      <WorkbenchTaskCapsule
        locale="zh-CN"
        onInspectChild={vi.fn()}
        onOpenDeepCreative={vi.fn()}
        onShowAll={vi.fn()}
      />,
    );
    expect(capRender.container.querySelector('.wb-task-capsule')).toBeTruthy();
  });
});
