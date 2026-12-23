import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  WorkbenchCancelMessageInput,
  WorkbenchCancelMessageResult,
  WorkbenchMessageInput,
  WorkbenchMessageReceipt,
  WorkbenchMessageTarget,
} from '@closure/shared-contracts';

const port = vi.hoisted(() => ({
  target: vi.fn(),
  send: vi.fn(),
  read: vi.fn(),
  list: vi.fn(),
  cancel: vi.fn<(input: WorkbenchCancelMessageInput) => Promise<WorkbenchCancelMessageResult>>(),
}));

vi.mock('../src/shared/api/workbench', () => ({
  readWorkbenchTarget: port.target,
  sendWorkbenchMessage: port.send,
  readWorkbenchMessage: port.read,
  listWorkbenchMessages: port.list,
  cancelWorkbenchMessage: port.cancel,
}));

import { AgentInput } from '../src/features/agent-panel/AgentInput';
import { WorkbenchStateControl } from '../src/features/agent-panel/WorkbenchStateControl';
import {
  WorkbenchMessageReceipts,
  isQueuedWithdrawEligible,
  isRecoveryDismissible,
  isReeditEligible,
} from '../src/features/agent-panel/WorkbenchMessageReceipts';
import {
  useWorkbenchMessages,
  type WorkbenchOutgoingMessage,
} from '../src/features/agent-panel/useWorkbenchMessages';
import { useAppStore } from '../src/shared/store/appStore';
import { useToastStore } from '../src/shared/store/toastStore';
import { loadLocale, translate } from '../src/shared/i18n/useI18n';

const PROJECT_PATH = 'I:/closure/wave14-queue-fixture';
const SESSION_ID = 'session-queue-1';
const TARGET: WorkbenchMessageTarget = {
  operation: {
    projectPath: PROJECT_PATH,
    sessionId: SESSION_ID,
    originalRequestId: 'request-queue-1',
  },
  conversationId: '1',
  taskId: '2',
  attemptId: 'attempt-1',
  inputRevision: 1,
};

function makeReceipt(
  input: WorkbenchMessageInput,
  state: WorkbenchMessageReceipt['state'] = 'queued',
  submissionId = '10',
): WorkbenchMessageReceipt {
  return {
    id: input.id,
    target: input.target,
    submissionId,
    state,
    parentNotification: 'not-required',
    ...(['admitted', 'responded'].includes(state)
      ? { entryId: '100', admittedTaskId: '200', admittedAttemptId: 'attempt-2' }
      : {}),
    ...(state === 'responded' ? { answerEntryId: '300' } : {}),
  };
}

function seedRunningAgentComposer(locale = 'zh-CN') {
  useAppStore.getState().resetAgentForProjectSwitch();
  useAppStore.setState({
    currentProject: {
      projectId: 'p-normal',
      name: '普通作品',
      path: PROJECT_PATH,
      type: 'novel',
    },
  } as never);
  useAppStore.setState({
    resolvedLocale: locale,
    agentSessionId: SESSION_ID,
    activeSessionRunning: true,
    sessionSwitching: false,
    agentRunStates: {},
    agentError: null,
    agentMessages: [],
    novelChapters: [],
    openFiles: [],
    pendingAttachments: [],
    attachmentUploadStates: {},
    pendingToolConfirmBySession: {},
    pendingPassageResolveBySession: {},
    pendingQuestionsBySession: {},
    agentViewReadonly: false,
    sendAgentMessage: vi.fn(async () => true),
    cancelAgent: vi.fn(),
  } as never);
}

describe('Wave 14 Addendum — Top Docked Queue Drawer, Re-edit/Cancel & Default Execution Mode', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    localStorage.clear();
    useToastStore.setState({ toasts: [] });
    let seq = 0;
    port.target.mockResolvedValue(TARGET);
    port.list.mockResolvedValue({ messages: [] });
    port.send.mockImplementation(async (input: WorkbenchMessageInput) => {
      seq += 1;
      return makeReceipt(input, 'queued', String(10 + seq));
    });
    port.cancel.mockImplementation(async (input: WorkbenchCancelMessageInput) => ({
      cancelled: true,
      messageId: input.messageId,
      submissionId: input.submissionId ?? '11',
    }));
  });

  afterEach(() => {
    cleanup();
  });

  it('Fix 4: newAgentSession respects defaultWorkbenchMode (remember/execution/discussion) and locks 00000 sandbox to discussion', () => {
    localStorage.setItem('closure_agentMode', 'discussion');
    useAppStore.getState().setDefaultWorkbenchMode('remember');
    useAppStore.setState({
      currentProject: {
        projectId: 'p-normal',
        name: '普通作品',
        path: PROJECT_PATH,
        type: 'novel',
        isSandboxShowcase: false,
      },
      agentSessionId: 'old-discussion-session',
      agentMode: 'execution',
    } as never);

    // default 'remember' restores persisted 'discussion' choice
    useAppStore.getState().newAgentSession();
    expect(useAppStore.getState().agentSessionId).toBeNull();
    expect(useAppStore.getState().agentMode).toBe('discussion');

    // Manual override on draft session updates last choice and persists for 'remember'
    useAppStore.getState().setAgentMode('execution');
    expect(useAppStore.getState().agentMode).toBe('execution');
    useAppStore.getState().newAgentSession();
    expect(useAppStore.getState().agentMode).toBe('execution');

    // Explicit 'execution' overrides persisted 'discussion'
    useAppStore.getState().recordWorkbenchModeChoice('discussion', 'session-abc');
    useAppStore.getState().setDefaultWorkbenchMode('execution');
    useAppStore.getState().newAgentSession();
    expect(useAppStore.getState().agentMode).toBe('execution');

    // Explicit 'discussion' overrides persisted 'execution'
    useAppStore.getState().recordWorkbenchModeChoice('execution', 'session-abc');
    useAppStore.getState().setDefaultWorkbenchMode('discussion');
    useAppStore.getState().newAgentSession();
    expect(useAppStore.getState().agentMode).toBe('discussion');

    // Updating defaultWorkbenchMode while on an open empty draft immediately syncs agentMode
    // without overwriting the persisted last choice ('execution') in AGENT_MODE_KEY.
    expect(localStorage.getItem('closure_agentMode')).toBe('execution');
    useAppStore.getState().setDefaultWorkbenchMode('execution');
    expect(useAppStore.getState().agentMode).toBe('execution');
    useAppStore.getState().setDefaultWorkbenchMode('discussion');
    expect(useAppStore.getState().agentMode).toBe('discussion');
    expect(localStorage.getItem('closure_agentMode')).toBe('execution');

    // Reset back to default 'remember' restores persisted 'execution' on the empty draft
    useAppStore.getState().setDefaultWorkbenchMode('remember');
    expect(useAppStore.getState().agentMode).toBe('execution');

    // Sandbox 00000 via isSandboxShowcase always locks to discussion mode on newAgentSession
    useAppStore.setState({
      currentProject: {
        projectId: 'sandbox-flag',
        name: '示范沙盒',
        path: 'I:/closure/00000',
        type: 'novel',
        isSandboxShowcase: true,
      },
      agentSessionId: 'sandbox-s1',
      agentMode: 'execution',
    } as never);
    useAppStore.getState().newAgentSession();
    expect(useAppStore.getState().agentMode).toBe('discussion');

    // Sandbox 00000 via projectId === '00000' also locks to discussion mode
    useAppStore.setState({
      currentProject: {
        projectId: '00000',
        name: '示范沙盒',
        path: 'I:/closure/00000',
        type: 'novel',
      },
      agentSessionId: 'sandbox-s2',
      agentMode: 'execution',
    } as never);
    useAppStore.getState().newAgentSession();
    expect(useAppStore.getState().agentMode).toBe('discussion');
  });

  it('Fix 3a: useWorkbenchMessages transitions recovery receipt to responded and clears localStorage', async () => {
    const recoveryKey = `closure_workbench-message-inputs:${JSON.stringify([PROJECT_PATH, SESSION_ID, undefined])}`;
    let sentInput!: WorkbenchMessageInput;
    port.send.mockImplementationOnce(async (input: WorkbenchMessageInput) => {
      sentInput = input;
      return makeReceipt(input, 'recovery', '91');
    });

    const { result } = renderHook(() => useWorkbenchMessages(PROJECT_PATH, SESSION_ID, 0, true));
    await act(async () => {
      expect(await result.current.send('补一段雪景细节')).toBe(false);
    });
    expect(result.current.items).toHaveLength(1);
    expect(result.current.items[0]?.receipt?.state).toBe('recovery');
    expect(localStorage.getItem(recoveryKey)).not.toBeNull();

    const respondedReceipt = makeReceipt(sentInput, 'responded', '91');
    port.read.mockResolvedValueOnce(respondedReceipt);

    await act(async () => {
      await result.current.refresh();
    });

    await waitFor(() => expect(result.current.items[0]?.receipt?.state).toBe('responded'));
    expect(localStorage.getItem(recoveryKey)).toBeNull();
  });

  it('mounts queue drawer outside/before composer capsule, queues 3 messages in order, supports collapse/expand, cancel, and blocks stale resurrection', async () => {
    seedRunningAgentComposer('zh-CN');
    const { container } = render(<AgentInput />);

    const textarea = screen.getByPlaceholderText('补充要求，等当前动作结束后送达…');

    // Send 3 follow-up messages sequentially while active run is in progress
    for (const msg of ['第一条补充', '第二条补充', '第三条补充']) {
      fireEvent.change(textarea, { target: { value: msg } });
      const sendBtn = screen.getByRole('button', { name: '发送补充' });
      fireEvent.click(sendBtn);
      await waitFor(() => expect(textarea).toHaveValue(''));
    }

    expect(port.send).toHaveBeenCalledTimes(3);
    const firstSentInput = port.send.mock.calls[0]![0] as WorkbenchMessageInput;
    const secondSentInput = port.send.mock.calls[1]![0] as WorkbenchMessageInput;
    const thirdSentInput = port.send.mock.calls[2]![0] as WorkbenchMessageInput;

    const drawer = screen.getByTestId('workbench-queue-drawer');
    const capsule = container.querySelector('.agent-input-area.closure-composer-capsule');
    expect(capsule).not.toBeNull();
    // Drawer must be mounted OUTSIDE the capsule, directly preceding it
    expect(capsule!.contains(drawer)).toBe(false);
    expect(drawer.nextElementSibling).toBe(capsule);

    expect(drawer).toHaveAttribute('data-expanded', 'true');
    expect(screen.getByText('待送达队列 · 3 条')).toBeInTheDocument();
    expect(screen.getByText('第一条补充')).toBeInTheDocument();
    expect(screen.getByText('第二条补充')).toBeInTheDocument();
    expect(screen.getByText('第三条补充')).toBeInTheDocument();

    // Manual collapse and re-expand work at any time
    const toggleBtn = drawer.querySelector<HTMLButtonElement>('.workbench-queue-drawer__toggle')!;
    expect(toggleBtn).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(toggleBtn);
    expect(toggleBtn).toHaveAttribute('aria-expanded', 'false');
    expect(drawer).toHaveAttribute('data-expanded', 'false');
    fireEvent.click(toggleBtn);
    expect(toggleBtn).toHaveAttribute('aria-expanded', 'true');

    // Cancel item #1 only; items #2 and #3 remain in order
    const cancelButtons = screen.getAllByRole('button', { name: '取消插入' });
    expect(cancelButtons).toHaveLength(3);
    fireEvent.click(cancelButtons[0]!);

    await waitFor(() =>
      expect(port.cancel).toHaveBeenCalledWith({
        projectPath: PROJECT_PATH,
        sessionId: SESSION_ID,
        messageId: firstSentInput.id,
        submissionId: '11',
      }),
    );

    await waitFor(() => expect(screen.queryByText('第一条补充')).not.toBeInTheDocument());
    expect(screen.getByText('待送达队列 · 2 条')).toBeInTheDocument();
    expect(screen.getByText('第二条补充')).toBeInTheDocument();
    expect(screen.getByText('第三条补充')).toBeInTheDocument();

    // Even if a stale listWorkbenchMessages returns the cancelled #1, it must NOT resurrect
    port.list.mockResolvedValueOnce({
      messages: [
        { input: firstSentInput, receipt: makeReceipt(firstSentInput, 'queued', '11') },
        { input: secondSentInput, receipt: makeReceipt(secondSentInput, 'queued', '12') },
        { input: thirdSentInput, receipt: makeReceipt(thirdSentInput, 'queued', '13') },
      ],
    });
    const refreshBtn = screen.getByRole('button', { name: '刷新回执' });
    fireEvent.click(refreshBtn);
    await waitFor(() => expect(port.list).toHaveBeenCalled());
    expect(screen.queryByText('第一条补充')).not.toBeInTheDocument();
    expect(screen.getByText('第二条补充')).toBeInTheDocument();
    expect(screen.getByText('第三条补充')).toBeInTheDocument();
  });

  it('re-edit cancels first, restores into empty input or appends with \\n\\n to existing draft, and handles already-consumed safely', async () => {
    seedRunningAgentComposer('zh-CN');
    render(<AgentInput />);

    const textarea = screen.getByPlaceholderText(
      '补充要求，等当前动作结束后送达…',
    ) as HTMLTextAreaElement;

    for (const msg of ['可撤回编辑A', '拼接保留草稿B', '已被消费C']) {
      fireEvent.change(textarea, { target: { value: msg } });
      const sendBtn = screen.getByRole('button', { name: '发送补充' });
      fireEvent.click(sendBtn);
      await waitFor(() => expect(textarea).toHaveValue(''));
    }

    const inputA = port.send.mock.calls[0]![0] as WorkbenchMessageInput;
    const inputB = port.send.mock.calls[1]![0] as WorkbenchMessageInput;
    const inputC = port.send.mock.calls[2]![0] as WorkbenchMessageInput;

    // 1) Re-edit into empty textarea: cancels A, fills A, focuses textarea
    const reeditBtns1 = screen.getAllByRole('button', { name: '重新编辑' });
    fireEvent.click(reeditBtns1[0]!);
    await waitFor(() => expect(textarea).toHaveValue('可撤回编辑A'));
    expect(document.activeElement).toBe(textarea);
    expect(port.cancel).toHaveBeenCalledWith({
      projectPath: PROJECT_PATH,
      sessionId: SESSION_ID,
      messageId: inputA.id,
      submissionId: '11',
    });
    expect(
      within(screen.getByTestId('workbench-queue-drawer')).queryByText('可撤回编辑A'),
    ).not.toBeInTheDocument();

    // 2) Re-edit when user already has unsent draft text: appends with \n\n without overwriting draft
    fireEvent.change(textarea, { target: { value: '已有未发草稿' } });
    const reeditBtns2 = screen.getAllByRole('button', { name: '重新编辑' });
    fireEvent.click(reeditBtns2[0]!); // now item B
    await waitFor(() => expect(textarea).toHaveValue('已有未发草稿\n\n拼接保留草稿B'));
    expect(port.cancel).toHaveBeenLastCalledWith({
      projectPath: PROJECT_PATH,
      sessionId: SESSION_ID,
      messageId: inputB.id,
      submissionId: '12',
    });

    // 3) Re-edit when backend responds already-consumed: do NOT overwrite/append textarea, refresh receipt, emit gentle info toast
    fireEvent.change(textarea, { target: { value: '保留我的草稿不动' } });
    port.cancel.mockResolvedValueOnce({
      cancelled: false,
      messageId: inputC.id,
      submissionId: '13',
      reason: 'already-consumed',
    });
    port.read.mockResolvedValueOnce(makeReceipt(inputC, 'admitted', '13'));

    const reeditBtns3 = screen.getAllByRole('button', { name: '重新编辑' });
    fireEvent.click(reeditBtns3[0]!);

    await waitFor(() => {
      expect(
        useToastStore
          .getState()
          .toasts.some(
            (item) =>
              item.level === 'info' && item.message === '该消息已被模型接收处理，无法撤回编辑',
          ),
      ).toBe(true);
    });
    expect(textarea).toHaveValue('保留我的草稿不动');
    expect(port.read).toHaveBeenCalledWith(inputC);
  });

  it('dismissing or re-editing a confirmed recovery terminal item clears localStorage lock and unblocks resending the same text', async () => {
    const recoveryKey = `closure_workbench-message-inputs:${JSON.stringify([PROJECT_PATH, SESSION_ID, undefined])}`;
    const recInput: WorkbenchMessageInput = {
      id: 'msg-rec-ui',
      text: '卡住的补充消息',
      target: TARGET,
    };
    localStorage.setItem(recoveryKey, JSON.stringify([recInput]));
    port.read.mockResolvedValue(makeReceipt(recInput, 'recovery', '92'));

    seedRunningAgentComposer('zh-CN');
    render(<AgentInput />);

    // Wait until readWorkbenchMessage confirms terminal recovery state (unconfirmed === false)
    await waitFor(() =>
      expect(screen.getByText('需要恢复，请查看任务状态后继续')).toBeInTheDocument(),
    );
    const textarea = screen.getByPlaceholderText(
      '补充要求，等当前动作结束后送达…',
    ) as HTMLTextAreaElement;

    // Re-edit on a confirmed recovery terminal item dismisses locally (no cancel IPC) and fills textarea
    fireEvent.click(screen.getByRole('button', { name: '重新编辑' }));
    await waitFor(() => expect(textarea).toHaveValue('卡住的补充消息'));
    expect(port.cancel).not.toHaveBeenCalled();
    expect(localStorage.getItem(recoveryKey)).toBeNull();
    expect(screen.queryByTestId('workbench-queue-drawer')).not.toBeInTheDocument();

    // Resending the exact same text is immediately unblocked
    const sendBtn = screen.getByRole('button', { name: '发送补充' });
    expect(sendBtn).not.toBeDisabled();
    fireEvent.click(sendBtn);
    await waitFor(() => expect(port.send).toHaveBeenCalledOnce());
    expect((port.send.mock.calls[0]![0] as WorkbenchMessageInput).text).toBe('卡住的补充消息');
  });

  it('Blocker 2: unconfirmed items route through cancelWorkbenchMessage, block re-edit while sendBusy, and never restore already-consumed', async () => {
    const recoveryKey = `closure_workbench-message-inputs:${JSON.stringify([PROJECT_PATH, SESSION_ID, undefined])}`;
    const unconfirmedInput: WorkbenchMessageInput = {
      id: 'msg-unconf-1',
      text: '未确认提交A',
      target: TARGET,
    };
    localStorage.setItem(recoveryKey, JSON.stringify([unconfirmedInput]));
    port.read.mockRejectedValue(new Error('transient ipc read error'));

    seedRunningAgentComposer('zh-CN');
    render(<AgentInput />);

    await waitFor(() => expect(screen.getByText('未确认提交A')).toBeInTheDocument());
    await waitFor(() =>
      expect(screen.getByText('送达状态尚未确认，正在保留原消息')).toBeInTheDocument(),
    );
    const textarea = screen.getByPlaceholderText(
      '补充要求，等当前动作结束后送达…',
    ) as HTMLTextAreaElement;

    // 1) If backend reports already-consumed for an unconfirmed item, MUST NOT restore into textarea or dismiss
    port.cancel.mockResolvedValueOnce({
      cancelled: false,
      messageId: unconfirmedInput.id,
      reason: 'already-consumed',
    });
    fireEvent.click(screen.getByRole('button', { name: '重新编辑' }));
    await waitFor(() =>
      expect(port.cancel).toHaveBeenCalledWith({
        projectPath: PROJECT_PATH,
        sessionId: SESSION_ID,
        messageId: unconfirmedInput.id,
      }),
    );
    await waitFor(() => {
      expect(
        useToastStore
          .getState()
          .toasts.some(
            (item) =>
              item.level === 'info' && item.message === '该消息已被模型接收处理，无法撤回编辑',
          ),
      ).toBe(true);
    });
    expect(textarea).toHaveValue('');
    expect(localStorage.getItem(recoveryKey)).not.toBeNull();

    // 2) If backend confirms not-found for an unconfirmed item, dismiss locally and restore text
    port.cancel.mockResolvedValueOnce({
      cancelled: false,
      messageId: unconfirmedInput.id,
      reason: 'not-found',
    });
    fireEvent.click(screen.getByRole('button', { name: '重新编辑' }));
    await waitFor(() => expect(textarea).toHaveValue('未确认提交A'));
    expect(localStorage.getItem(recoveryKey)).toBeNull();
  });

  it('Blocker 2: queued with parentNotification=recovery calls cancelWorkbenchMessage; admitted/responded with parentNotification=recovery hides re-edit; sendBusy disables actions', async () => {
    const queuedChildInput: WorkbenchMessageInput = {
      id: 'msg-child-q',
      text: '子任务排队中',
      target: TARGET,
    };
    const queuedChildReceipt: WorkbenchMessageReceipt = {
      ...makeReceipt(queuedChildInput, 'queued', '51'),
      parentNotification: 'recovery',
    };
    const admittedChildInput: WorkbenchMessageInput = {
      id: 'msg-child-a',
      text: '子任务已接收',
      target: TARGET,
    };
    const admittedChildReceipt: WorkbenchMessageReceipt = {
      ...makeReceipt(admittedChildInput, 'admitted', '52'),
      parentNotification: 'recovery',
    };
    const respondedChildInput: WorkbenchMessageInput = {
      id: 'msg-child-r',
      text: '子任务已回应',
      target: TARGET,
    };
    const respondedChildReceipt: WorkbenchMessageReceipt = {
      ...makeReceipt(respondedChildInput, 'responded', '53'),
      parentNotification: 'recovery',
    };

    const queuedItem: WorkbenchOutgoingMessage = {
      input: queuedChildInput,
      receipt: queuedChildReceipt,
      unconfirmed: false,
    };
    const admittedItem: WorkbenchOutgoingMessage = {
      input: admittedChildInput,
      receipt: admittedChildReceipt,
      unconfirmed: false,
    };
    const respondedItem: WorkbenchOutgoingMessage = {
      input: respondedChildInput,
      receipt: respondedChildReceipt,
      unconfirmed: false,
    };

    // Predicates: queued+parentRecovery IS withdrawable & re-editable; admitted/responded+parentRecovery is NOT re-editable
    expect(isQueuedWithdrawEligible(queuedItem)).toBe(true);
    expect(isReeditEligible(queuedItem)).toBe(true);
    expect(isQueuedWithdrawEligible(admittedItem)).toBe(false);
    expect(isRecoveryDismissible(admittedItem)).toBe(true);
    expect(isReeditEligible(admittedItem)).toBe(false);
    expect(isReeditEligible(respondedItem)).toBe(false);

    // UI rendering: admitted/responded+parentRecovery render ONLY 清除提示 (never 重新编辑 / 取消插入);
    // queued+parentRecovery renders 重新编辑 + 取消插入 (never local bypass 清除提示); sendBusy disables all buttons
    const onCancel = vi.fn();
    const onReedit = vi.fn();
    const onDismiss = vi.fn();
    const { rerender } = render(
      <WorkbenchMessageReceipts
        locale="zh-CN"
        items={[queuedItem, admittedItem, respondedItem]}
        error={false}
        historyError={false}
        historyBusy={false}
        sendBusy={true}
        hasMore={false}
        onRefresh={vi.fn()}
        onLoadMore={vi.fn()}
        onCancel={onCancel}
        onReedit={onReedit}
        onDismiss={onDismiss}
      />,
    );

    const reeditBtns = screen.getAllByRole('button', { name: '重新编辑' });
    const cancelBtns = screen.getAllByRole('button', { name: '取消插入' });
    const dismissBtns = screen.getAllByRole('button', { name: '清除提示' });
    expect(reeditBtns).toHaveLength(1);
    expect(cancelBtns).toHaveLength(1);
    expect(dismissBtns).toHaveLength(2);
    for (const btn of [...reeditBtns, ...cancelBtns, ...dismissBtns]) {
      expect(btn).toBeDisabled();
    }

    rerender(
      <WorkbenchMessageReceipts
        locale="zh-CN"
        items={[queuedItem, admittedItem, respondedItem]}
        error={false}
        historyError={false}
        historyBusy={false}
        sendBusy={false}
        hasMore={false}
        onRefresh={vi.fn()}
        onLoadMore={vi.fn()}
        onCancel={onCancel}
        onReedit={onReedit}
        onDismiss={onDismiss}
      />,
    );
    expect(screen.getByRole('button', { name: '重新编辑' })).not.toBeDisabled();

    // Hook state machine: cancel() refuses while submitting, calls backend for queued+parentRecovery,
    // and rejects admitted/responded with already-consumed without dismissing
    let resolveSend!: (receipt: WorkbenchMessageReceipt) => void;
    port.send.mockImplementationOnce(
      () =>
        new Promise<WorkbenchMessageReceipt>((resolve) => {
          resolveSend = resolve;
        }),
    );
    const { result } = renderHook(() => useWorkbenchMessages(PROJECT_PATH, SESSION_ID, 0, true));

    let inFlightSend!: Promise<boolean>;
    await act(async () => {
      inFlightSend = result.current.send('在途提交');
    });
    expect(result.current.busy).toBe(true);
    const busyOutcome = await act(async () => result.current.cancel(queuedItem));
    expect(busyOutcome).toEqual({ status: 'failed' });
    expect(port.cancel).not.toHaveBeenCalled();

    const sentInFlightInput = port.send.mock.calls[0]![0] as WorkbenchMessageInput;
    await act(async () => {
      resolveSend({
        ...makeReceipt(sentInFlightInput, 'queued', '61'),
        parentNotification: 'recovery',
      });
      await inFlightSend;
    });

    // queued + parentNotification=recovery MUST call backend cancelWorkbenchMessage
    const liveQueuedItem = result.current.items[0]!;
    const qOutcome = await act(async () => result.current.cancel(liveQueuedItem));
    expect(qOutcome).toEqual({ status: 'cancelled' });
    expect(port.cancel).toHaveBeenCalledWith({
      projectPath: PROJECT_PATH,
      sessionId: SESSION_ID,
      messageId: sentInFlightInput.id,
      submissionId: '61',
    });

    // admitted & responded return already-consumed directly without calling backend or dismissing
    expect(await act(async () => result.current.cancel(admittedItem))).toEqual({
      status: 'already-consumed',
    });
    expect(await act(async () => result.current.cancel(respondedItem))).toEqual({
      status: 'already-consumed',
    });
  });

  it('shows execution label on non-sandbox empty draft session while preserving stateNew for sandbox/omitted draftMode', () => {
    const onStateRequest = vi.fn();
    const { rerender } = render(
      <WorkbenchStateControl
        locale="zh-CN"
        state={undefined}
        pending={false}
        emptySession
        draftMode="execution"
        sandboxReadonly={false}
        onStateRequest={onStateRequest}
      />,
    );
    const trigger = screen.getByRole('button', { name: '工作状态' });
    expect(trigger).toHaveTextContent('执行');
    expect(trigger).toBeEnabled();
    expect(trigger).toHaveAttribute('data-workbench-state', 'none');
    expect(trigger).toHaveAttribute('data-draft-mode', 'execution');

    // Sandbox 00000 ignores execution draftMode, locks disabled, and shows discussion without inventing a host grant
    rerender(
      <WorkbenchStateControl
        locale="zh-CN"
        state={undefined}
        pending={false}
        emptySession
        draftMode="execution"
        sandboxReadonly={true}
        onStateRequest={onStateRequest}
      />,
    );
    const sandboxTrigger = screen.getByRole('button', { name: '工作状态' });
    expect(sandboxTrigger).toHaveTextContent('讨论');
    expect(sandboxTrigger).toBeDisabled();
    expect(sandboxTrigger).toHaveAttribute('data-workbench-state', 'none');
    expect(sandboxTrigger).not.toHaveAttribute('data-draft-mode');
  });

  it('resolves new queue drawer i18n keys cleanly across locales', async () => {
    await loadLocale('de-DE');
    expect(translate('zh-CN', 'workbench.messages.queueSummary', { count: 2 })).toBe(
      '待送达队列 · 2 条',
    );
    expect(translate('en-US', 'workbench.messages.queueSummary', { count: 2 })).toBe(
      'Pending queue · 2',
    );
    expect(translate('de-DE', 'workbench.messages.queueSummary', { count: 2 })).toBe(
      'Warteschlange · 2',
    );
    expect(translate('zh-CN', 'workbench.messages.reedit')).toBe('重新编辑');
    expect(translate('zh-CN', 'workbench.messages.cancelInsert')).toBe('取消插入');
    expect(translate('zh-CN', 'workbench.messages.reeditAlreadyConsumed')).toBe(
      '该消息已被模型接收处理，无法撤回编辑',
    );
  });
});
