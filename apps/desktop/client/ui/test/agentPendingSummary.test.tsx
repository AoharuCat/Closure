import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentPanel } from '../src/features/agent-panel/AgentPanel';
import { useAppStore } from '../src/shared/store/appStore';

// ─────────────────────────────────────────────────────────────────────────────
// F4（§7.8）：本会话「待处理」摘要条——现有审批槽位的投影。
//
// 红线（implementation-map 槽契约 #3）：只导航到真卡/真槽，不复制审批实体、不编造
// 计数。本文件锁投影口径：待回答 = pendingQuestions 槽位数；待审阅 = 工具确认 +
// 待决 Diff + 补丁审阅面（非链/链产物各一面）+ 暂停链审阅；无待处理不占位；
// 点击 = 滚动消息列表到流尾（定位语境，不抢焦点）。
// ─────────────────────────────────────────────────────────────────────────────

const sendAgentMessage = vi.fn(async () => true);

function seedStore(overrides: Record<string, unknown> = {}) {
  useAppStore.setState({
    currentProject: { projectId: 'p1', name: 'Cold City', path: 'I:/echo/project', type: 'novel' },
    resolvedLocale: 'en-US',
    agentMessages: [],
    activeSessionRunning: false,
    agentRunStates: {},
    agentError: null,
    agentSessionId: 'session-1',
    agentExpanded: false,
    toggleAgentExpanded: vi.fn(),
    loadAgentSkills: vi.fn().mockResolvedValue(undefined),
    loadAgentSessions: vi.fn().mockResolvedValue(undefined),
    loadAgentBgTasks: vi.fn().mockResolvedValue(undefined),
    agentSessions: [],
    pendingQuestionsBySession: {},
    pendingToolConfirmBySession: {},
    pendingDiffsBySession: {},
    pendingPatchBySession: {},
    pausedReviewBySession: {},
    contextUsageBySession: {},
    sendAgentMessage,
    ...overrides,
  } as any);
}

describe('AgentPanel pending summary strip (F4 §7.8)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    sendAgentMessage.mockClear();
    localStorage.clear();
    (window as any).closureDesktop = { agent: { abortAgentRun: vi.fn() } };
  });

  afterEach(() => {
    cleanup();
    useAppStore.setState({ agentExpanded: false } as any);
  });

  it('no pending slots → strip absent (no placeholder without real work)', () => {
    seedStore();
    render(<AgentPanel />);
    expect(document.querySelector('.agent-pending-summary')).toBeNull();
  });

  it('pending question → 待回答 segment shows the real slot count', () => {
    seedStore({
      pendingQuestionsBySession: {
        'session-1': [{ questionId: 'q1' } as any, { questionId: 'q2' } as any],
      },
    });
    render(<AgentPanel />);
    const strip = document.querySelector('.agent-pending-summary') as HTMLElement;
    expect(strip).not.toBeNull();
    expect(within(strip).getByText('2 awaiting your answer')).toBeInTheDocument();
    // 无审阅槽 → 审阅段不渲染（不编造 0 占位）。
    expect(within(strip).queryByText(/awaiting review/)).toBeNull();
  });

  it('retired review slots do not inflate the strip (only genuine author questions remain actionable)', () => {
    seedStore({
      pendingDiffsBySession: {
        'session-1': [{ toolCallId: 'd1' } as any, { toolCallId: 'd2' } as any],
      },
      pendingPatchBySession: {
        'session-1': {
          patch: { patches: [{ field: 'outline' } as any, { field: 'chapter_candidate' } as any] },
        } as any,
      },
      pausedReviewBySession: { 'session-1': { chapterId: 'ch1' } as any },
    });
    render(<AgentPanel />);
    expect(document.querySelector('.agent-pending-summary')).toBeNull();
  });

  it('retired tool confirm slot does not inflate the strip', () => {
    seedStore({
      pendingToolConfirmBySession: { 'session-1': { callId: 'c1' } as any },
    });
    render(<AgentPanel />);
    expect(document.querySelector('.agent-pending-summary')).toBeNull();
  });

  it('other-session pending never inflates the view-session strip (per-session keying)', () => {
    seedStore({ pendingQuestionsBySession: { 'session-other': [{ questionId: 'q1' } as any] } });
    render(<AgentPanel />);
    expect(document.querySelector('.agent-pending-summary')).toBeNull();
  });

  it('clicking a segment scrolls the message list to the tail (locate, not focus steal)', async () => {
    seedStore({ pendingQuestionsBySession: { 'session-1': [{ questionId: 'q1' } as any] } });
    render(<AgentPanel />);
    const messagesEl = document.querySelector('.agent-messages') as HTMLElement;
    expect(messagesEl).not.toBeNull();
    // jsdom 无布局：给容器一个可观测的 scrollHeight（scrollTop 直赋 = 贴底同款写法）。
    Object.defineProperty(messagesEl, 'scrollHeight', { configurable: true, value: 480 });
    const segment = screen.getByRole('button', { name: '1 awaiting your answer' });
    await userEvent.click(segment);
    expect(messagesEl.scrollTop).toBe(480);
  });
});
