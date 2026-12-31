import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentPanel } from '../src/features/agent-panel/AgentPanel';
import { AgentHistory } from '../src/features/agent-panel/AgentHistory';
import { useAppStore } from '../src/shared/store/appStore';
import { useChapterReviewStore } from '../src/shared/store/chapterReviewStore';

// ─────────────────────────────────────────────────────────────────────────────
// 全屏历史细栏（dogfood 2026-08-21）：历史钮双模行为 + 双渲染回归。
// 复现路径（用户实录）：docked 点历史（整面视图）→ 展开 → 再点历史 → 旧 view 残留
// 'history' 与细栏同时渲染 = 两个历史面板。修复：expanded 分支先清 view 回 chat
// + 进入全屏时 effect 兜底回落；细栏挂右侧（历史钮在头部右侧，就近原则）。
// ─────────────────────────────────────────────────────────────────────────────

function panelHistoryButton(): HTMLElement {
  return screen.getByRole('button', { name: 'History' });
}

describe('AgentPanel fullscreen history rail', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    useAppStore.setState({
      currentProject: {
        projectId: 'p1',
        name: 'Cold City',
        path: 'I:/echo/project',
        type: 'novel',
      },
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
      agentSessions: [],
    } as any);
  });

  afterEach(() => {
    cleanup();
    useAppStore.setState({ agentExpanded: false } as any);
  });

  it('docked：历史钮切整面视图（无细栏）', async () => {
    render(<AgentPanel />);
    await userEvent.click(panelHistoryButton());
    // 整面历史（无细栏容器）；AgentHistory 头部自带关闭钮（F4 fluent2 迁移后
    // aria-label = agent.closePanel，en 值 "Close"——图标钮可访问名不再来自字形连字）。
    // U-501（task 09-25 W3）：头部增「显示派生子会话」开关钮后按钮非唯一——按名取 close。
    await waitFor(() => expect(document.querySelectorAll('.agent-history').length).toBe(1));
    expect(document.querySelector('.agent-history-rail')).toBeNull();
    const historyHeader = document.querySelector('.agent-history-header') as HTMLElement;
    expect(within(historyHeader).getByRole('button', { name: 'Close' })).toBeInTheDocument();
  });

  it('expanded：历史钮开右侧细栏，聊天保留', async () => {
    useAppStore.setState({ agentExpanded: true } as any);
    render(<AgentPanel />);
    await userEvent.click(panelHistoryButton());
    await waitFor(() =>
      expect(document.querySelector('.agent-history-rail .agent-history')).not.toBeNull(),
    );
    // 聊天输入仍在（细栏不顶掉聊天）。
    expect(screen.getByPlaceholderText(/Ask Closure/)).toBeInTheDocument();
  });

  it('回归：docked 点历史→展开→再点历史 = 只有一个历史面板（view 残留清理）', async () => {
    render(<AgentPanel />);
    // ① docked 点历史 → 整面视图。
    await userEvent.click(panelHistoryButton());
    await waitFor(() => expect(document.querySelectorAll('.agent-history').length).toBe(1));
    // ② 展开（store 直改，绕过 toggle mock）。
    actSetExpanded(true);
    // effect 兜底：整面历史回落聊天。
    await waitForChatRestored();
    // ③ 再点历史 → 细栏开启，仍只有一个 .agent-history。
    await userEvent.click(panelHistoryButton());
    await waitFor(() =>
      expect(document.querySelector('.agent-history-rail .agent-history')).not.toBeNull(),
    );
    expect(document.querySelectorAll('.agent-history').length).toBe(1);
  });

  it('细栏在主列右侧（DOM 顺序：main 在前，rail 在后）', async () => {
    useAppStore.setState({ agentExpanded: true } as any);
    render(<AgentPanel />);
    await userEvent.click(panelHistoryButton());
    const body = document.querySelector('.agent-panel-body') as HTMLElement;
    const children = Array.from(body.children).map((c) => c.className);
    expect(children[0]).toContain('agent-panel-main');
    expect(children[children.length - 1]).toContain('agent-history-rail');
  });

  it('未命名历史行与消息数随语言显示，仍切换到原会话 ID', async () => {
    const switchAgentSession = vi.fn();
    const onClose = vi.fn();
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      agentSessions: [{ id: 'session-1', title: '', updatedAt: Date.now(), messageCount: 12 }],
      switchAgentSession,
    } as any);
    render(<AgentHistory onClose={onClose} />);
    const rowButton = screen.getByRole('button', { name: /未命名对话/ });
    expect(rowButton).toHaveTextContent('12 条消息');
    expect(rowButton).toHaveAttribute('aria-current', 'true');
    await userEvent.click(rowButton);
    expect(switchAgentSession).toHaveBeenCalledExactlyOnceWith('session-1');
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// dogfood T1 Stage 3 D3（#47② 弹窗退役）：切会话/新建会话**不再中断**在途 run——二次确认
// 弹窗退役，徽标 + 停止钮接岗。此处负断言新行为：运行中切换**无确认弹窗**、立即切换、
// run 不被 abort（switchAgentSession 不再调 abortAgentRun）。
// ─────────────────────────────────────────────────────────────────────────────
describe('session-leave 弹窗退役（dogfood T1 Stage 3 D3）', () => {
  const SAMPLE_SESSIONS = [
    { id: 'session-2', title: 'Second', updatedAt: Date.now(), messageCount: 3 },
    { id: 'session-3', title: 'Third', updatedAt: Date.now(), messageCount: 1 },
  ];

  beforeEach(() => {
    vi.restoreAllMocks();
    (globalThis as any).window = globalThis.window ?? {};
    (window as any).closureDesktop = { agent: { abortAgentRun: vi.fn() } };
    useAppStore.setState({
      currentProject: {
        projectId: 'p1',
        name: 'Cold City',
        path: 'I:/echo/project',
        type: 'novel',
      },
      resolvedLocale: 'en-US',
      agentMessages: [],
      activeSessionRunning: true, // 在途 run（旧守卫的触发条件——新行为下不该再拦）
      agentRunStates: {},
      agentError: null,
      agentSessionId: 'session-1',
      agentExpanded: false,
      toggleAgentExpanded: vi.fn(),
      loadAgentSkills: vi.fn().mockResolvedValue(undefined),
      loadAgentSessions: vi.fn().mockResolvedValue(undefined),
      newAgentSession: vi.fn().mockResolvedValue(undefined),
      switchAgentSession: vi.fn().mockResolvedValue(undefined),
      agentSessions: SAMPLE_SESSIONS,
    } as any);
  });

  afterEach(() => {
    cleanup();
    useAppStore.setState({ activeSessionRunning: false } as any);
  });

  it('运行中点历史会话：无确认弹窗，立即切换，run 不被 abort（D3）', async () => {
    const switchAgentSession = vi.fn().mockResolvedValue(undefined);
    useAppStore.setState({ switchAgentSession } as any);
    render(<AgentPanel />);
    await userEvent.click(panelHistoryButton());

    await userEvent.click(await screen.findByRole('button', { name: /Second/ }));
    // 弹窗退役负断言：无 alertdialog；切换已发生；abortAgentRun 未被调（run 留在后台）。
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(switchAgentSession).toHaveBeenCalledWith('session-2');
    expect((window as any).closureDesktop.agent.abortAgentRun).not.toHaveBeenCalled();
  });

  it('运行中点新建会话：无确认弹窗，直接新建（不 abort 在途 run）', async () => {
    const newAgentSession = vi.fn().mockResolvedValue(undefined);
    useAppStore.setState({ newAgentSession } as any);
    render(<AgentPanel />);

    await userEvent.click(screen.getByRole('button', { name: 'New conversation' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(newAgentSession).toHaveBeenCalledTimes(1);
    expect((window as any).closureDesktop.agent.abortAgentRun).not.toHaveBeenCalled();
  });

  it('非运行中切换：同样直接切（行为与运行中一致——守卫整体退役）', async () => {
    const switchAgentSession = vi.fn().mockResolvedValue(undefined);
    useAppStore.setState({ switchAgentSession, activeSessionRunning: false } as any);
    render(<AgentPanel />);
    await userEvent.click(panelHistoryButton());

    await userEvent.click(await screen.findByRole('button', { name: /Second/ }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(switchAgentSession).toHaveBeenCalledWith('session-2');
  });

  it('运行中的后台会话行显 running 徽标 + 行内停止钮（徽标接岗 #47②）', async () => {
    useAppStore.setState({
      switchAgentSession: vi.fn().mockResolvedValue(undefined),
      agentRunStates: {
        'session-2': {
          sessionId: 'session-2',
          phase: 'running',
          projectPath: 'I:/echo/project',
          updatedAt: 1,
        },
      },
    } as any);
    render(<AgentPanel />);
    await userEvent.click(panelHistoryButton());

    await waitFor(() =>
      expect(document.querySelector('.agent-history-badge--running')).not.toBeNull(),
    );
    const stopBtn = document.querySelector('.agent-history-item-stop') as HTMLButtonElement;
    expect(stopBtn).toBeTruthy();
    await userEvent.click(stopBtn);
    expect((window as any).closureDesktop.agent.abortAgentRun).toHaveBeenCalledWith('session-2');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// CR-09-27-fluent2-workbench-2（F4 三层 CR HIGH）：历史行 awaiting_answer 徽标真实接线。
// 旧缺陷：deriveSessionBadge 已支持 awaiting_answer（label 分支也在），但 AgentHistory
// 的 selector 从不取 pendingQuestionsBySession、BadgeStateInput 从不传——历史列表的
// 「等回答」徽标是不可达死代码。此处锁定：ask_author 未答提问在历史行真实出徽标，
// 清槽后回落，他会话提问不泄漏（数据源与 AgentPanel 头部聚合同槽）。
// ─────────────────────────────────────────────────────────────────────────────
describe('AgentHistory awaiting_answer 徽标接线（CR-09-27-fluent2-workbench-2）', () => {
  const SESSIONS = [
    { id: 's-ask', title: 'Asked', updatedAt: Date.now(), messageCount: 2 },
    { id: 's-plain', title: 'Plain', updatedAt: Date.now(), messageCount: 1 },
  ];

  beforeEach(() => {
    vi.restoreAllMocks();
    useAppStore.setState({
      currentProject: {
        projectId: 'p1',
        name: 'Cold City',
        path: 'I:/echo/project',
        type: 'novel',
      },
      resolvedLocale: 'en-US',
      agentMessages: [],
      activeSessionRunning: false,
      agentRunStates: {},
      agentError: null,
      agentSessionId: 's-ask',
      agentExpanded: false,
      loadAgentSkills: vi.fn().mockResolvedValue(undefined),
      loadAgentSessions: vi.fn().mockResolvedValue(undefined),
      switchAgentSession: vi.fn().mockResolvedValue(undefined),
      deleteAgentSession: vi.fn().mockResolvedValue(undefined),
      agentSessions: SESSIONS,
      draftSession: false,
      sessionListIncludeChildren: false,
      pendingToolConfirmBySession: {},
      pendingDiffsBySession: {},
      pendingPatchBySession: {},
    } as any);
    useChapterReviewStore.setState({ pausedReviewBySession: {} });
  });

  afterEach(() => {
    cleanup();
    useAppStore.setState({ pendingQuestionsBySession: {} } as any);
  });

  it('未答提问槽非空 → 历史行 awaiting_answer 徽标（真实等待态，非死代码）', () => {
    useAppStore.setState({
      pendingQuestionsBySession: {
        's-ask': [{ questionId: 'q1', question: '?', candidates: [], createdAt: 1 }],
      },
    } as any);
    render(<AgentHistory onClose={vi.fn()} />);
    const badge = document.querySelector('.agent-history-badge--awaiting_answer');
    expect(badge).not.toBeNull();
    expect(badge!.textContent).toContain('Waiting for your answer');
  });

  it('提问清槽（question_resolved / submitAnswer）→ 徽标回落不驻留', () => {
    useAppStore.setState({
      pendingQuestionsBySession: {
        's-ask': [{ questionId: 'q1', question: '?', candidates: [], createdAt: 1 }],
      },
    } as any);
    const { rerender } = render(<AgentHistory onClose={vi.fn()} />);
    expect(document.querySelector('.agent-history-badge--awaiting_answer')).not.toBeNull();

    useAppStore.setState({ pendingQuestionsBySession: { 's-ask': [] } } as any);
    rerender(<AgentHistory onClose={vi.fn()} />);
    expect(document.querySelector('.agent-history-badge--awaiting_answer')).toBeNull();
  });

  it('他会话提问不泄漏到无提问会话行（键控隔离）', () => {
    useAppStore.setState({
      pendingQuestionsBySession: {
        's-ask': [{ questionId: 'q1', question: '?', candidates: [], createdAt: 1 }],
      },
    } as any);
    render(<AgentHistory onClose={vi.fn()} />);
    const badges = document.querySelectorAll('.agent-history-badge--awaiting_answer');
    expect(badges).toHaveLength(1);
  });
});

function actSetExpanded(v: boolean) {
  useAppStore.setState({ agentExpanded: v } as any);
}

async function waitForChatRestored() {
  await vi.waitFor(() => {
    expect(document.querySelector('.agent-panel-main')).not.toBeNull();
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// dogfood R2 #14（2026-08-25）：「新会话」草稿行 + 列表实时刷新。
// 懒建语义保留（首条消息才真建会话）——点「新会话」后列表顶部渲染草稿占位行；
// run 结束（running 集合收缩）刷新列表一次（updated_at 重排/计数实时可见）。
// ─────────────────────────────────────────────────────────────────────────────
describe('R2 #14：新会话草稿行 + 列表实时刷新', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    useAppStore.setState({
      currentProject: {
        projectId: 'p1',
        name: 'Cold City',
        path: 'I:/echo/project',
        type: 'novel',
      },
      resolvedLocale: 'en-US',
      agentMessages: [],
      activeSessionRunning: false,
      agentRunStates: {},
      agentError: null,
      agentSessionId: null,
      agentExpanded: false,
      toggleAgentExpanded: vi.fn(),
      loadAgentSkills: vi.fn().mockResolvedValue(undefined),
      loadAgentSessions: vi.fn().mockResolvedValue(undefined),
      agentSessions: [],
      draftSession: false,
    } as any);
  });

  afterEach(() => {
    cleanup();
    useAppStore.setState({ agentRunStates: {}, draftSession: false } as any);
  });

  it('点过「新会话」（草稿态）：列表顶部草稿行，空态文案让位', async () => {
    useAppStore.setState({ draftSession: true } as any);
    render(<AgentPanel />);
    await userEvent.click(panelHistoryButton());
    await waitFor(() =>
      expect(document.querySelector('.agent-history-item-btn--draft')).not.toBeNull(),
    );
    const draft = document.querySelector('.agent-history-item-btn--draft') as HTMLElement;
    expect(draft.textContent).toContain('New chat');
    // 草稿行即当前视图，不再叠加「暂无历史」空态。
    expect(document.querySelector('.agent-history-empty')).toBeNull();
  });

  it('未点过（挂载空白视图）：无草稿行，空列表显空态', async () => {
    render(<AgentPanel />);
    await userEvent.click(panelHistoryButton());
    await waitFor(() => expect(document.querySelector('.agent-history-empty')).not.toBeNull());
    expect(document.querySelector('.agent-history-item-btn--draft')).toBeNull();
  });

  it('run 结束（running 集合收缩）→ 刷新列表一次（实时重排/计数）', async () => {
    // effect 挂在 AgentHistory 上——先开历史视图让组件挂载，再触发 running→idle 迁移。
    useAppStore.setState({ agentRunStates: { 's-run': { phase: 'running' } } } as any);
    render(<AgentPanel />);
    await userEvent.click(panelHistoryButton());
    await waitFor(() => expect(document.querySelector('.agent-history')).not.toBeNull());
    const loadAgentSessions = useAppStore.getState().loadAgentSessions as ReturnType<typeof vi.fn>;
    loadAgentSessions.mockClear(); // 面板挂载期的首次拉取不计入。
    useAppStore.setState({ agentRunStates: {} } as any);
    await waitFor(() => expect(loadAgentSessions).toHaveBeenCalledTimes(1));
  });
});
