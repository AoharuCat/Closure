// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { FluentProvider, webLightTheme } from '@fluentui/react-components';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeepInquiryRunSummary, RuntimeIncidentCardPayload } from '@closure/shared-contracts';

const apiMocks = vi.hoisted(() => ({
  createAgentSession: vi.fn(),
  fetchAgentSession: vi.fn(),
  deleteAgentSession: vi.fn(async (id: string) => ({ ok: true, deleted: [id] })),
  listAgentSessions: vi.fn(async () => []),
  streamAgentMessage: vi.fn(async () => ({ status: 'completed' })),
  listAgentBgTasks: vi.fn(async () => ({ tasks: [] })),
  getSessionDeletePreview: vi.fn(async () => ({ ok: true, draftCount: 0, draftTitles: [] })),
  abortAgentRun: vi.fn(async () => true),
}));

vi.mock('../src/shared/api/agent', async () => {
  const actual =
    await vi.importActual<typeof import('../src/shared/api/agent')>('../src/shared/api/agent');
  return {
    ...actual,
    ...apiMocks,
  };
});

import { AgentHistory } from '../src/features/agent-panel/AgentHistory';
import { AgentInput } from '../src/features/agent-panel/AgentInput';
import { DeepInquiryFocusStrip } from '../src/features/agent-panel/DeepInquiryFocusStrip';
import { WorkbenchTaskCapsule } from '../src/features/agent-panel/WorkbenchTaskCapsule';
import {
  consumeDeepCreativeHandoff,
  dispatchDeepCreativeHandoff,
} from '../src/features/deep-creative/v2/deepCreativeHandoff';
import { _seedI18nMessagesForTest } from '../src/shared/i18n/useI18n';
import zhAgentRaw from '../src/shared/i18n/zh-CN/agent.yaml?raw';
import zhWorkbenchRaw from '../src/shared/i18n/zh-CN/workbench.yaml?raw';
import enAgentRaw from '../src/shared/i18n/en-US/agent.yaml?raw';
import enWorkbenchRaw from '../src/shared/i18n/en-US/workbench.yaml?raw';
import { loadYamlDocument } from '../src/shared/utils/yaml';
import { useAppStore } from '../src/shared/store/appStore';
import { useDeepInquiryStore } from '../src/shared/store/deepInquiryStore';
import { useToastStore } from '../src/shared/store/toastStore';
import {
  __clearAgentEventTracks,
  forgetSessionTrack,
  handleAgentStreamEvent,
} from '../src/shared/store/agentEvents';
import {
  clearBackgroundToastThrottle,
  makeSessionInputDraftKey,
} from '../src/shared/store/agentBackgroundUnread';

const PROJECT_PATH = '/proj/bg-notify-drafts';
const OTHER_PROJECT_PATH = '/proj/other-book';
const initialAppState = useAppStore.getState();

function seedI18n() {
  const load = (raw: string) => loadYamlDocument(raw) as Record<string, unknown>;
  _seedI18nMessagesForTest('zh-CN', { ...load(zhAgentRaw), ...load(zhWorkbenchRaw) });
  _seedI18nMessagesForTest('en-US', { ...load(enAgentRaw), ...load(enWorkbenchRaw) });
}

const wrapper = ({ children }: { children: ReactNode }) => (
  <FluentProvider theme={webLightTheme}>{children}</FluentProvider>
);

function seedProject(overrides: Record<string, unknown> = {}) {
  useAppStore.setState(initialAppState, true);
  useDeepInquiryStore.setState({ diRuns: [] });
  useAppStore.setState({
    resolvedLocale: 'zh-CN',
    projectOpenEpoch: 1,
    currentProject: {
      projectId: 'p-bg',
      name: 'Background Novel',
      path: PROJECT_PATH,
      type: 'novel',
    } as never,
  });
  useAppStore.setState({
    agentSessionId: 's1',
    agentMessages: [],
    activeSessionRunning: false,
    sessionSwitching: false,
    agentError: null,
    agentRunStates: {},
    pendingQuestionsBySession: {},
    pendingAttachments: [],
    attachmentUploadStates: {},
    unreadReplyBySession: {},
    inputDraftsBySessionKey: {},
    activeDraftSlotKey: makeSessionInputDraftKey(PROJECT_PATH, 's1'),
    runtimeIncidentCards: [],
    agentSessions: [
      { id: 's1', title: '当前主线会话', updatedAt: 1730000300000, messageCount: 4 },
      { id: 's2', title: '后台人物线推演', updatedAt: 1730000200000, messageCount: 6 },
      { id: 's3', title: '后台世界观查漏', updatedAt: 1730000100000, messageCount: 3 },
      {
        id: 'child-1',
        title: '后台子代理',
        updatedAt: 1730000050000,
        messageCount: 2,
        sessionRole: 'child',
        parentId: 's2',
      },
    ],
    ...overrides,
  } as never);
}

function makeIncidentCard(
  overrides: Partial<RuntimeIncidentCardPayload> = {},
): RuntimeIncidentCardPayload {
  return {
    incidentId: 'inc-bg-1',
    projectPath: PROJECT_PATH,
    sessionId: 's2',
    subsystem: 'dialogue',
    tier: 'D',
    severity: 'error',
    category: 'provider',
    title: 'Provider failed',
    summary: '上游接口暂时不可用',
    occurrences: 1,
    autoResumeState: 'exhausted',
    actions: ['dismiss'],
    createdAtMs: Date.now(),
    ...overrides,
  };
}

describe('background unread notifications, per-session drafts, and DeepInquiry runId anchor', () => {
  beforeEach(() => {
    seedI18n();
    vi.clearAllMocks();
    __clearAgentEventTracks();
    clearBackgroundToastThrottle();
    consumeDeepCreativeHandoff();
    useToastStore.setState({ toasts: [] });
    (window as unknown as { closureDesktop?: unknown }).closureDesktop = {
      agent: { abortAgentRun: apiMocks.abortAgentRun },
    };
    apiMocks.fetchAgentSession.mockImplementation(async (sessionId: string) => ({
      id: sessionId,
      projectPath: PROJECT_PATH,
      messages: [],
      permissionMode: 'execution',
      behaviorMode: 'normal',
      status: 'completed',
    }));
    seedProject();
  });

  afterEach(() => {
    cleanup();
    consumeDeepCreativeHandoff();
    __clearAgentEventTracks();
    clearBackgroundToastThrottle();
    useToastStore.setState({ toasts: [] });
    useAppStore.setState(initialAppState, true);
  });

  it('marks unread on background main-session done/error/incident, pops throttled switchback toast, and clears on switch/delete/reset', async () => {
    // 1. Background main session done -> records unread + pops clickable toast
    act(() => {
      handleAgentStreamEvent(useAppStore, {
        type: 'done',
        sessionId: 's2',
        projectPath: PROJECT_PATH,
        data: {},
      });
    });

    expect(useAppStore.getState().unreadReplyBySession.s2).toMatchObject({
      kind: 'done',
      sessionTitle: '后台人物线推演',
    });
    const toastsAfterDone = useToastStore.getState().toasts;
    expect(toastsAfterDone).toHaveLength(1);
    expect(toastsAfterDone[0]?.message).toBe('后台会话「后台人物线推演」有新回复');
    expect(toastsAfterDone[0]?.action?.label).toBe('切回查看');

    // Duplicate done within cooldown is throttled (no toast spam)
    act(() => {
      handleAgentStreamEvent(useAppStore, {
        type: 'done',
        sessionId: 's2',
        projectPath: PROJECT_PATH,
        data: {},
      });
    });
    expect(useToastStore.getState().toasts).toHaveLength(1);

    // Clicking toast switchback action switches into s2 and clears s2 unread
    await act(async () => {
      toastsAfterDone[0]?.action?.onClick();
      await waitFor(() => expect(useAppStore.getState().agentSessionId).toBe('s2'));
    });
    expect(useAppStore.getState().unreadReplyBySession.s2).toBeUndefined();

    // 2. Background error + back-to-back runtime_incident_card for s3 -> marks error unread,
    // keeps active s2 runtimeIncidentCards clean, and deduplicates the second error toast
    useToastStore.setState({ toasts: [] });
    act(() => {
      handleAgentStreamEvent(useAppStore, {
        type: 'error',
        sessionId: 's3',
        projectPath: PROJECT_PATH,
        data: { message: 'timeout' },
      });
      handleAgentStreamEvent(useAppStore, {
        type: 'runtime_incident_card',
        sessionId: 's3',
        projectPath: PROJECT_PATH,
        projectOpenEpoch: 1,
        card: makeIncidentCard({ incidentId: 'inc-s3', sessionId: 's3' }),
      });
    });

    expect(useAppStore.getState().unreadReplyBySession.s3).toMatchObject({
      kind: 'error',
      sessionTitle: '后台世界观查漏',
    });
    expect(useAppStore.getState().runtimeIncidentCards).toHaveLength(0);
    expect(useToastStore.getState().toasts).toHaveLength(1);
    expect(useToastStore.getState().toasts[0]?.message).toBe('后台会话「后台世界观查漏」遇到异常');

    // 3. Standalone background runtime_incident_card for s1 (now inactive) also marks error unread + toast
    act(() => {
      handleAgentStreamEvent(useAppStore, {
        type: 'runtime_incident_card',
        sessionId: 's1',
        projectPath: PROJECT_PATH,
        projectOpenEpoch: 1,
        card: makeIncidentCard({ incidentId: 'inc-s1', sessionId: 's1' }),
      });
    });
    expect(useAppStore.getState().unreadReplyBySession.s1).toMatchObject({
      kind: 'error',
      sessionTitle: '当前主线会话',
    });
    expect(useAppStore.getState().runtimeIncidentCards).toHaveLength(0);

    // 4. Child session, cross-project session, and aborted background session do NOT mark unread or toast
    useToastStore.setState({ toasts: [] });
    useAppStore.setState({ runOutcomeBySession: { s3: 'aborted' } });
    act(() => {
      handleAgentStreamEvent(useAppStore, {
        type: 'done',
        sessionId: 'child-1',
        sessionRole: 'child',
        projectPath: PROJECT_PATH,
        data: {},
      });
      handleAgentStreamEvent(useAppStore, {
        type: 'done',
        sessionId: 'other-proj-sess',
        projectPath: OTHER_PROJECT_PATH,
        data: {},
      });
      handleAgentStreamEvent(useAppStore, {
        type: 'done',
        sessionId: 's3',
        projectPath: PROJECT_PATH,
        data: {},
      });
    });
    expect(useAppStore.getState().unreadReplyBySession['child-1']).toBeUndefined();
    expect(useAppStore.getState().unreadReplyBySession['other-proj-sess']).toBeUndefined();
    // s3 stays error (aborted done did not overwrite with done or pop toast)
    expect(useAppStore.getState().unreadReplyBySession.s3?.kind).toBe('error');
    expect(useToastStore.getState().toasts).toHaveLength(0);

    // 5. Deleting a session clears its unread; project switch clears all unread
    await act(async () => {
      await useAppStore.getState().deleteAgentSession('s3');
    });
    expect(useAppStore.getState().unreadReplyBySession.s3).toBeUndefined();
    expect(useAppStore.getState().unreadReplyBySession.s1).toBeDefined();

    act(() => {
      useAppStore.getState().resetAgentForProjectSwitch();
    });
    expect(useAppStore.getState().unreadReplyBySession).toEqual({});
  });

  it('shows unread badges in AgentHistory and unread group + switchback action in WorkbenchTaskCapsule', async () => {
    useAppStore.setState({
      unreadReplyBySession: {
        s2: { kind: 'done', sessionTitle: '后台人物线推演', at: 2000 },
        s3: { kind: 'error', sessionTitle: '后台世界观查漏', at: 1000 },
      },
    });

    const onClose = vi.fn();
    render(
      <>
        <AgentHistory onClose={onClose} />
        <WorkbenchTaskCapsule locale="zh-CN" onInspectChild={vi.fn()} onShowAll={vi.fn()} />
      </>,
      { wrapper },
    );

    expect(screen.getByTestId('agent-history-unread-s2')).toHaveTextContent('新回复');
    expect(screen.getByTestId('agent-history-unread-s3')).toHaveTextContent('有异常');

    // Top capsule stays gently visible when idle with unread background replies
    const capsuleBtn = screen.getByRole('button', { name: /后台任务/ });
    expect(capsuleBtn).toHaveTextContent('2 条待查看');

    await userEvent.click(capsuleBtn);
    expect(screen.getByText('新回复 / 待查看')).toBeInTheDocument();
    expect(screen.getByText('有新回复')).toBeInTheDocument();
    expect(screen.getByText('遇到异常')).toBeInTheDocument();

    const switchButtons = screen.getAllByRole('button', { name: '切回查看' });
    await userEvent.click(switchButtons[0]);

    await waitFor(() => expect(useAppStore.getState().agentSessionId).toBe('s2'));
    expect(useAppStore.getState().unreadReplyBySession.s2).toBeUndefined();
  });

  it('isolates AgentInput text drafts and pending attachments across sessions without bleed and clears on send', async () => {
    render(<AgentInput />, { wrapper });
    const getTextarea = () => document.querySelector<HTMLTextAreaElement>('.agent-input-textarea')!;

    // Switch to s2, type half a prompt, attach a chapter
    await act(async () => {
      await useAppStore.getState().switchAgentSession('s2');
    });
    await userEvent.type(getTextarea(), 'S2 写了一半的反转思路');
    act(() => {
      useAppStore.getState().addAttachment({ type: 'chapter', id: 'ch-2', label: '第二章' });
    });
    expect(getTextarea().value).toBe('S2 写了一半的反转思路');
    expect(useAppStore.getState().pendingAttachments.map((a) => a.id)).toEqual(['ch-2']);

    // Switch back to s1 -> s1 must be completely clean (no text or attachment bleed)
    await act(async () => {
      await useAppStore.getState().switchAgentSession('s1');
    });
    await waitFor(() => expect(getTextarea().value).toBe(''));
    expect(useAppStore.getState().pendingAttachments).toEqual([]);

    // Type distinct draft in s1
    await userEvent.type(getTextarea(), 'S1 自己的草稿');
    expect(getTextarea().value).toBe('S1 自己的草稿');

    // Switch back to s2 -> s2's draft text and attachment are restored intact
    await act(async () => {
      await useAppStore.getState().switchAgentSession('s2');
    });
    await waitFor(() => expect(getTextarea().value).toBe('S2 写了一半的反转思路'));
    expect(useAppStore.getState().pendingAttachments.map((a) => a.id)).toEqual(['ch-2']);

    // Switch to a brand new draft session, type & send -> clears draft slot without touching s2
    await act(async () => {
      await useAppStore.getState().newAgentSession();
    });
    await waitFor(() => expect(getTextarea().value).toBe(''));
    expect(useAppStore.getState().pendingAttachments).toEqual([]);

    apiMocks.createAgentSession.mockResolvedValue({
      id: 's-new-created',
      projectPath: PROJECT_PATH,
      messages: [],
    });
    await userEvent.type(getTextarea(), '新会话直接发出');
    await userEvent.keyboard('{Enter}');

    await waitFor(() => expect(useAppStore.getState().agentSessionId).toBe('s-new-created'));
    expect(getTextarea().value).toBe('');
    expect(
      useAppStore.getState().inputDraftsBySessionKey[makeSessionInputDraftKey(PROJECT_PATH, null)],
    ).toBeUndefined();
    expect(
      useAppStore.getState().inputDraftsBySessionKey[makeSessionInputDraftKey(PROJECT_PATH, 's2')]
        ?.text,
    ).toBe('S2 写了一半的反转思路');
  });

  it('preserves runId anchor when DeepInquiryFocusStrip or leader_chat handoff prefills AgentInput without duplication', async () => {
    const run: DeepInquiryRunSummary = {
      runId: 'di-run-anchor-42',
      title: '北境补给线疑点推演',
      status: 'running',
      executionMode: 'interactive',
      dualLoopRound: 2,
      activeSistersCount: 3,
      pendingAuthorDecisionCount: 0,
      unreadResults: 0,
      maxDepthReached: 2,
      totalNodesCount: 6,
      createdAtMs: 1730000000000,
      updatedAtMs: 1730000100000,
    };
    useDeepInquiryStore.setState({ diRuns: [run] });

    render(
      <>
        <DeepInquiryFocusStrip />
        <AgentInput />
      </>,
      { wrapper },
    );

    fireEvent.click(screen.getByTestId('agent-di-focus-reply-chat'));

    const textarea = document.querySelector<HTMLTextAreaElement>('.agent-input-textarea')!;
    await waitFor(() => expect(textarea.value).toContain('北境补给线疑点推演'));
    expect(textarea.value).toContain('（关联推演 ID：di-run-anchor-42）');
    // Must appear exactly once (idempotent between DeepInquiryFocusStrip and AgentInput)
    expect(textarea.value.split('di-run-anchor-42')).toHaveLength(2);

    // Direct leader_chat handoff from another caller with runId not yet inside prompt also appends anchor
    await act(async () => {
      await useAppStore.getState().switchAgentSession('s2');
    });
    await waitFor(() => expect(textarea.value).toBe(''));
    act(() => {
      dispatchDeepCreativeHandoff({
        target: 'leader_chat',
        runId: 'di-run-direct-99',
        prompt: '请基于最新证据裁决这条分支',
      });
    });
    await waitFor(() =>
      expect(textarea.value).toBe('请基于最新证据裁决这条分支 （关联推演 ID：di-run-direct-99）'),
    );
  });

  it('guards stale switchback toasts on deleted sessions or switched/closed projects and never deadlocks sessionSwitching', async () => {
    // 1. Toast for s2, then delete s2 before clicking toast -> no-op, no deadlock
    act(() => {
      handleAgentStreamEvent(useAppStore, {
        type: 'done',
        sessionId: 's2',
        projectPath: PROJECT_PATH,
        data: {},
      });
    });
    const deletedToast = useToastStore.getState().toasts[0];
    expect(deletedToast?.action).toBeDefined();

    await act(async () => {
      await useAppStore.getState().deleteAgentSession('s2');
    });
    apiMocks.fetchAgentSession.mockClear();

    await act(async () => {
      deletedToast?.action?.onClick();
    });
    expect(apiMocks.fetchAgentSession).not.toHaveBeenCalled();
    expect(useAppStore.getState().sessionSwitching).toBe(false);
    expect(useAppStore.getState().agentSessionId).toBe('s1');

    // 2. In-flight deletion during switchAgentSession must still reset sessionSwitching to false
    let resolveFetch: ((val: unknown) => void) | null = null;
    apiMocks.fetchAgentSession.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFetch = resolve;
        }),
    );
    const switchPromise = useAppStore.getState().switchAgentSession('s3');
    expect(useAppStore.getState().sessionSwitching).toBe(true);
    forgetSessionTrack('s3');
    resolveFetch?.({
      id: 's3',
      projectPath: PROJECT_PATH,
      messages: [],
      status: 'completed',
    });
    await act(async () => {
      await switchPromise;
    });
    expect(useAppStore.getState().sessionSwitching).toBe(false);
    expect(useAppStore.getState().agentSessionId).toBe('s1');

    // 3. Stale toast clicked after switching to another project or closing to bookshelf
    __clearAgentEventTracks();
    clearBackgroundToastThrottle();
    useToastStore.setState({ toasts: [] });
    act(() => {
      handleAgentStreamEvent(useAppStore, {
        type: 'done',
        sessionId: 's3',
        projectPath: PROJECT_PATH,
        data: {},
      });
    });
    const crossProjectToast = useToastStore.getState().toasts[0];
    expect(crossProjectToast?.action).toBeDefined();

    apiMocks.fetchAgentSession.mockClear();
    useAppStore.setState({
      currentProject: {
        projectId: 'p-other',
        name: 'Other Book',
        path: OTHER_PROJECT_PATH,
        type: 'novel',
      } as never,
    });
    useAppStore.setState({
      agentPanelOpen: false,
      agentError: null,
      agentSessionId: 'other-s1',
    });
    await act(async () => {
      crossProjectToast?.action?.onClick();
    });
    expect(apiMocks.fetchAgentSession).not.toHaveBeenCalled();
    expect(useAppStore.getState().agentSessionId).toBe('other-s1');
    expect(useAppStore.getState().agentError).toBeNull();
    expect(useAppStore.getState().agentPanelOpen).toBe(false);

    // Closed to bookshelf (currentProject: null)
    useAppStore.setState({ currentProject: null, agentPanelOpen: false, agentSessionId: null });
    await act(async () => {
      crossProjectToast?.action?.onClick();
    });
    expect(apiMocks.fetchAgentSession).not.toHaveBeenCalled();
    expect(useAppStore.getState().agentPanelOpen).toBe(false);
  });

  it('ignores user-aborted background done(status: aborted) and late abort errors from AgentHistory stop', async () => {
    // 1. Background done with status='aborted' without prior runOutcome does NOT mark unread or pop toast
    act(() => {
      handleAgentStreamEvent(useAppStore, {
        type: 'done',
        sessionId: 's2',
        projectPath: PROJECT_PATH,
        data: { status: 'aborted' } as never,
      });
      handleAgentStreamEvent(useAppStore, {
        type: 'done',
        sessionId: 's3',
        projectPath: PROJECT_PATH,
        data: { status: 'error' } as never,
      });
    });
    expect(useAppStore.getState().runOutcomeBySession.s2).toBe('aborted');
    expect(useAppStore.getState().runOutcomeBySession.s3).toBe('error');
    expect(useAppStore.getState().unreadReplyBySession.s2).toBeUndefined();
    expect(useAppStore.getState().unreadReplyBySession.s3).toBeUndefined();
    expect(useToastStore.getState().toasts).toHaveLength(0);

    // 2. Stopping background s2 from AgentHistory marks aborted synchronously and suppresses late error toast
    useAppStore.setState({
      runOutcomeBySession: {},
      agentRunStates: {
        s2: { sessionId: 's2', phase: 'running', projectPath: PROJECT_PATH, updatedAt: Date.now() },
      },
    });
    render(<AgentHistory onClose={vi.fn()} />, { wrapper });
    const stopBtn = screen.getByRole('button', { name: '停止' });
    fireEvent.click(stopBtn);

    expect(apiMocks.abortAgentRun).toHaveBeenCalledWith('s2');
    expect(useAppStore.getState().runOutcomeBySession.s2).toBe('aborted');

    act(() => {
      handleAgentStreamEvent(useAppStore, {
        type: 'error',
        sessionId: 's2',
        projectPath: PROJECT_PATH,
        data: { message: 'aborted by user' },
      });
    });
    expect(useAppStore.getState().runOutcomeBySession.s2).toBe('aborted');
    expect(useAppStore.getState().unreadReplyBySession.s2).toBeUndefined();
    expect(useToastStore.getState().toasts).toHaveLength(0);
  });

  it('clears local text on __draft__ -> __draft__ newAgentSession and preserves __draft__ attachments across delete and project round-trip', async () => {
    // 1. __draft__ -> __draft__ newAgentSession clears local AgentInput text and attachments
    useAppStore.setState({
      agentSessionId: null,
      activeDraftSlotKey: makeSessionInputDraftKey(PROJECT_PATH, null),
    });
    render(<AgentInput />, { wrapper });
    const getTextarea = () => document.querySelector<HTMLTextAreaElement>('.agent-input-textarea')!;

    await userEvent.type(getTextarea(), '空白草稿旧文本');
    act(() => {
      useAppStore.getState().addAttachment({ type: 'chapter', id: 'ch-draft', label: '草稿章' });
    });
    expect(getTextarea().value).toBe('空白草稿旧文本');
    expect(useAppStore.getState().pendingAttachments.map((a) => a.id)).toEqual(['ch-draft']);

    await act(async () => {
      await useAppStore.getState().newAgentSession();
    });
    await waitFor(() => expect(getTextarea().value).toBe(''));
    expect(useAppStore.getState().pendingAttachments).toEqual([]);

    // 2. Deleting active session s1 restores __draft__ text and attachments cleanly
    await userEvent.type(getTextarea(), '回到空白草稿的文字');
    act(() => {
      useAppStore.getState().addAttachment({ type: 'chapter', id: 'ch-keep', label: '保留章' });
    });
    await act(async () => {
      await useAppStore.getState().switchAgentSession('s1');
    });
    await waitFor(() => expect(getTextarea().value).toBe(''));
    expect(useAppStore.getState().pendingAttachments).toEqual([]);

    await act(async () => {
      await useAppStore.getState().deleteAgentSession('s1');
    });
    expect(useAppStore.getState().agentSessionId).toBeNull();
    await waitFor(() => expect(getTextarea().value).toBe('回到空白草稿的文字'));
    expect(useAppStore.getState().pendingAttachments.map((a) => a.id)).toEqual(['ch-keep']);

    // 3. Project A -> B -> A round-trip restores Project A __draft__ attachments before auto-resume switches to s2
    act(() => {
      useAppStore.setState({
        currentProject: {
          projectId: 'p-other',
          name: 'Other Book',
          path: OTHER_PROJECT_PATH,
          type: 'novel',
        } as never,
      });
    });
    expect(useAppStore.getState().pendingAttachments).toEqual([]);

    act(() => {
      useAppStore.setState({
        currentProject: {
          projectId: 'p-bg',
          name: 'Background Novel',
          path: PROJECT_PATH,
          type: 'novel',
        } as never,
      });
    });
    expect(useAppStore.getState().pendingAttachments.map((a) => a.id)).toEqual(['ch-keep']);

    await act(async () => {
      await useAppStore.getState().switchAgentSession('s2');
    });
    expect(
      useAppStore
        .getState()
        .inputDraftsBySessionKey[makeSessionInputDraftKey(PROJECT_PATH, null)]?.attachments.map(
          (a) => a.id,
        ),
    ).toEqual(['ch-keep']);
  });

  it('prefers live agentSessions title over stale unread snapshot title in WorkbenchTaskCapsule', async () => {
    useAppStore.setState({
      agentSessions: [
        { id: 's1', title: '当前主线会话', updatedAt: 1730000300000, messageCount: 4 },
        { id: 's2', title: '重命名后的实时标题', updatedAt: 1730000200000, messageCount: 6 },
      ],
      unreadReplyBySession: {
        s2: { kind: 'done', sessionTitle: '旧完成快照标题', at: 2000 },
      },
    });

    render(<WorkbenchTaskCapsule locale="zh-CN" onInspectChild={vi.fn()} onShowAll={vi.fn()} />, {
      wrapper,
    });
    await userEvent.click(screen.getByRole('button', { name: /后台任务/ }));
    expect(screen.getByText('重命名后的实时标题')).toBeInTheDocument();
    expect(screen.queryByText('旧完成快照标题')).not.toBeInTheDocument();
  });
});
