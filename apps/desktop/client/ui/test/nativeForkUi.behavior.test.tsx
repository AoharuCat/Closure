/** Exact native fork existed in main but had no normal message action; live replies also lost their committed anchor. */
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { create } from 'zustand';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

vi.hoisted(() => {
  (window as any).closureDesktop = {};
});

import { forkAgentSession, type AgentMessage } from '../src/shared/api/agent';
import {
  createAgentSessionSlice,
  nativeForkTarget,
  type AgentSessionSlice,
} from '../src/shared/store/agentSessionSlice';
import { __clearAgentEventTracks, handleAgentStreamEvent } from '../src/shared/store/agentEvents';
import { __clearAgentStreamBuffers } from '../src/shared/store/agentStreamBuffer';
import { useAppStore } from '../src/shared/store/appStore';
import { useToastStore } from '../src/shared/store/toastStore';
import { AgentMessageItem } from '../src/features/agent-panel/AgentMessageItem';
import { translate } from '../src/shared/i18n/useI18n';

const path = 'C:/fixture/fork-project';
const messages: AgentMessage[] = [
  { id: 'u1', nativeEntryId: 'native-u1', role: 'user', content: 'First prompt', createdAt: 1 },
  {
    id: 'a1',
    nativeEntryId: 'native-a1',
    role: 'assistant',
    content: 'First answer',
    createdAt: 2,
  },
  { id: 'u2', nativeEntryId: 'native-u2', role: 'user', content: 'Later prompt', createdAt: 3 },
  {
    id: 'a2',
    nativeEntryId: 'native-a2',
    role: 'assistant',
    content: 'Later answer',
    createdAt: 4,
  },
];
function forkResult(overrides: Record<string, unknown> = {}) {
  return {
    id: 'fork',
    projectPath: path,
    status: 'idle',
    sessionRole: 'fork',
    parentId: 'source',
    branchFromMessageId: 'a1',
    messages: messages.slice(0, 2).map((message) => ({ ...message })),
    ...overrides,
  };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
type TestState = AgentSessionSlice & {
  currentProject: { path?: string } | null;
  activeChapterId: string | null;
  resolvedLocale: string;
  clearSessionPending: ReturnType<typeof vi.fn>;
  clearPausedReviewFor: ReturnType<typeof vi.fn>;
  clearPendingPatchFor: ReturnType<typeof vi.fn>;
  clearReviewLocalStateFor: ReturnType<typeof vi.fn>;
  restoreNativeAuthorProposals: ReturnType<typeof vi.fn>;
  setPendingToolConfirm: ReturnType<typeof vi.fn>;
  pushPendingDiff: ReturnType<typeof vi.fn>;
  setPausedReview: ReturnType<typeof vi.fn>;
  setPendingPatch: ReturnType<typeof vi.fn>;
  pendingQuestionsBySession: Record<
    string,
    Array<{ questionId: string; question: string; createdAt: number }>
  >;
  upsertPendingQuestion: (
    sessionId: string,
    value: { questionId: string; question: string; createdAt: number },
  ) => void;
};
let store: ReturnType<typeof create<TestState>>;
const originalForkAction = useAppStore.getState().forkAgentMessage;
beforeEach(() => {
  __clearAgentEventTracks();
  __clearAgentStreamBuffers();
  const bridge = (window as any).closureDesktop;
  Object.keys(bridge).forEach((key) => {
    delete bridge[key];
  });
  ((bridge as any).agent = {
    ...((bridge as any).agent ?? {}),
    ...{
      forkAgentSession: vi.fn(async () => forkResult()),
      getAgentSession: vi.fn(async (id: string) =>
        id === 'fork' ? forkResult() : { id, projectPath: path, status: 'idle', messages },
      ),
      listAgentSessions: vi.fn(async () => ({
        sessions: [
          {
            id: 'source',
            title: 'Original',
            projectPath: path,
            createdAt: 1,
            updatedAt: 4,
            messageCount: 4,
          },
          {
            id: 'fork',
            title: 'Branch',
            projectPath: path,
            createdAt: 5,
            updatedAt: 5,
            messageCount: 2,
            sessionRole: 'fork',
          },
        ],
      })),
      streamAgentMessage: vi.fn(),
      abortAgentRun: vi.fn(),
    },
  }),
    bridge;
  store = create<TestState>()((...args) => ({
    currentProject: { path },
    activeChapterId: null,
    resolvedLocale: 'en-US',
    clearSessionPending: vi.fn(),
    clearPausedReviewFor: vi.fn(),
    clearPendingPatchFor: vi.fn(),
    clearReviewLocalStateFor: vi.fn(),
    restoreNativeAuthorProposals: vi.fn(async () => true),
    setPendingToolConfirm: vi.fn(),
    pushPendingDiff: vi.fn(),
    setPausedReview: vi.fn(),
    setPendingPatch: vi.fn(),
    pendingQuestionsBySession: {},
    upsertPendingQuestion: (sessionId, value) =>
      args[0]((state) => ({
        pendingQuestionsBySession: {
          ...state.pendingQuestionsBySession,
          [sessionId]: [value],
        },
      })),
    ...createAgentSessionSlice(...args),
  }));
  useToastStore.setState({ toasts: [] });
  useAppStore.setState({
    currentProject: { path } as any,
    resolvedLocale: 'en-US',
    modelConfig: { keys: [] },
    agentSessionId: 'source',
    agentMessages: messages,
    agentSessions: [],
    agentRunStates: {},
    activeSessionRunning: false,
    sessionSwitching: false,
    forkingSessionId: null,
    pendingToolConfirmBySession: {},
    pendingDiffsBySession: {},
    pendingPatchBySession: {},
    nativeAuthorReadBySession: {},
    pausedReviewBySession: {},
    pendingQuestionsBySession: {},
  });
  store.setState({
    agentSessionId: 'source',
    agentMessages: messages,
    activeSessionRunning: false,
    agentRunStates: {},
    forkingSessionId: null,
  });
});
afterEach(() => {
  cleanup();
  __clearAgentStreamBuffers();
  useAppStore.setState({ forkAgentMessage: originalForkAction });
});

describe('normal exact-entry native fork', () => {
  it('forks the chosen earlier native entry, selects the returned branch normally and preserves original history without inference', async () => {
    const original = store.getState().agentMessages;
    const originalSnapshot = JSON.stringify(original);
    const result = await store.getState().forkAgentMessage('a1');
    expect(
      result,
      JSON.stringify({
        toasts: useToastStore.getState().toasts,
        error: store.getState().agentError,
      }),
    ).toBe(true);
    expect(window.closureDesktop.agent.forkAgentSession).toHaveBeenCalledExactlyOnceWith(
      'source',
      'native-a1',
    );
    expect(window.closureDesktop.agent.getAgentSession).toHaveBeenCalledWith('fork', path);
    expect(store.getState().agentSessionId).toBe('fork');
    expect(store.getState().agentMessages.map((message) => message.id)).toEqual(['u1', 'a1']);
    expect(store.getState().agentViewSessionRole).toBe('fork');
    expect(store.getState().agentViewReadonly).toBe(false);
    expect(JSON.stringify(original)).toBe(originalSnapshot);
    expect(original.map((message) => message.id)).toEqual(['u1', 'a1', 'u2', 'a2']);
    expect((window as any).closureDesktop.agent.streamAgentMessage).not.toHaveBeenCalled();
    expect(store.getState().forkingSessionId).toBeNull();
  });

  it.each([
    'running',
    'switching',
    'author-question',
    'no-anchor',
    'foreign',
    'other-project',
  ] as const)(
    'refuses %s before invoking native fork and never substitutes the latest entry',
    async (reason) => {
      if (reason === 'running') store.setState({ activeSessionRunning: true });
      if (reason === 'switching') store.setState({ sessionSwitching: true });
      if (reason === 'author-question')
        store.setState({
          pendingQuestionsBySession: {
            source: [{ questionId: 'scope-q', question: 'May I execute?', createdAt: 1 }],
          },
        });
      if (reason === 'no-anchor')
        store.setState({
          agentMessages: [{ ...messages[1]!, nativeEntryId: undefined }, messages[3]!],
        });
      if (reason === 'foreign')
        store.setState({
          agentMessages: [
            {
              ...messages[1]!,
              childSource: {
                parentSessionId: 'source',
                childSessionId: 'foreign-child',
                role: 'writer',
                depth: 1,
              },
            },
          ],
        });
      if (reason === 'other-project')
        store.setState({
          agentSessions: [
            {
              id: 'source',
              projectPath: 'C:/fixture/foreign',
              title: 'Foreign',
              createdAt: 1,
              updatedAt: 1,
              messageCount: 1,
            },
          ],
        });
      const original = store.getState().agentMessages;
      expect(await store.getState().forkAgentMessage('a1')).toBe(false);
      expect(window.closureDesktop.agent.forkAgentSession).not.toHaveBeenCalled();
      expect(store.getState().agentSessionId).toBe('source');
      expect(store.getState().agentMessages).toBe(original);
      expect(useToastStore.getState().toasts).toHaveLength(1);
    },
  );

  it('does not let retired approval slots or their read failures block an exact native branch', async () => {
    const legacy = {
      pendingToolConfirmBySession: { source: { callId: 'old' } },
      pendingDiffsBySession: { source: [{ id: 'unapplied', replacement: 'Keep the original' }] },
      pendingPatchBySession: { source: { patches: [{ data: 'Keep the structure' }] } },
      pausedReviewBySession: { source: { draftContent: 'Keep this draft' } },
      nativeAuthorReadBySession: { source: { status: 'error' } },
    };
    store.setState(legacy as any);
    expect(await store.getState().forkAgentMessage('a1')).toBe(true);
    expect(window.closureDesktop.agent.forkAgentSession).toHaveBeenCalledExactlyOnceWith(
      'source',
      'native-a1',
    );
    expect((store.getState() as any).pendingDiffsBySession).toBe(legacy.pendingDiffsBySession);
    expect((store.getState() as any).pausedReviewBySession).toBe(legacy.pausedReviewBySession);
    expect(store.getState().restoreNativeAuthorProposals).not.toHaveBeenCalled();
  });

  it('surfaces a host refusal unchanged and keeps the original conversation', async () => {
    (window.closureDesktop.agent.forkAgentSession as any).mockRejectedValue(
      new Error('native-session-fork:source-running'),
    );
    expect(await store.getState().forkAgentMessage('a1')).toBe(false);
    expect(store.getState().agentSessionId).toBe('source');
    expect(store.getState().agentMessages).toBe(messages);
    expect(useToastStore.getState().toasts.at(-1)?.message).toContain(
      'native-session-fork:source-running',
    );
    expect(store.getState().forkingSessionId).toBeNull();
    expect(window.closureDesktop.agent.getAgentSession).not.toHaveBeenCalled();
  });

  it.each(['identity', 'anchor', 'project'] as const)(
    'rejects a malformed %s receipt without opening a guessed branch',
    async (kind) => {
      (window.closureDesktop.agent.forkAgentSession as any).mockResolvedValue(
        kind === 'identity'
          ? forkResult({ id: 'source' })
          : kind === 'anchor'
            ? forkResult({ messages: messages.slice(0, 4) })
            : forkResult({ projectPath: 'C:/fixture/foreign' }),
      );
      expect(await store.getState().forkAgentMessage('a1')).toBe(false);
      expect(store.getState().agentSessionId).toBe('source');
      expect(window.closureDesktop.agent.getAgentSession).not.toHaveBeenCalled();
      expect(useToastStore.getState().toasts.at(-1)?.message).toMatch(
        /identity-conflict|project-conflict|invalid-result/,
      );
    },
  );

  it('rejects a wrong business branch id instead of treating it as a native entry id', async () => {
    (window.closureDesktop.agent.forkAgentSession as any).mockResolvedValue(
      forkResult({ branchFromMessageId: 'native-a1' }),
    );
    await expect(forkAgentSession('source', messages[1]!)).rejects.toThrow(
      'native-session-fork:invalid-result',
    );
  });

  it('reports an unavailable main operation and does not attempt another endpoint', async () => {
    delete (window as any).closureDesktop.agent.forkAgentSession;
    expect(await store.getState().forkAgentMessage('a1')).toBe(false);
    expect(useToastStore.getState().toasts.at(-1)?.message).toContain('port-unavailable');
    expect(window.closureDesktop.agent.getAgentSession).not.toHaveBeenCalled();
  });

  it('keeps a created branch in history when normal selection fails', async () => {
    (window.closureDesktop.agent.getAgentSession as any).mockRejectedValue(
      new Error('fixture history unavailable'),
    );
    expect(await store.getState().forkAgentMessage('a1')).toBe(false);
    expect(useToastStore.getState().toasts.at(-1)?.message).toBe(
      translate('en-US', 'agent.forkOpenFailed'),
    );
    expect(store.getState().agentSessionId).toBe('source');
    expect(store.getState().agentMessages).toBe(messages);
  });

  it('uses one in-flight create and refuses send/truncate/delete of its source while it is pending', async () => {
    const pending = deferred<ReturnType<typeof forkResult>>();
    (window.closureDesktop.agent.forkAgentSession as any).mockReturnValue(pending.promise);
    const creating = store.getState().forkAgentMessage('a1');
    expect(store.getState().forkingSessionId).toBe('source');
    expect(await store.getState().forkAgentMessage('a2')).toBe(false);
    expect(await store.getState().sendAgentMessage('Do not infer while forking')).toBe(false);
    expect(await store.getState().truncateAgentMessages('a1')).toEqual({
      ok: false,
      reason: 'running',
    });
    await store.getState().deleteAgentSession('source');
    expect(window.closureDesktop.agent.abortAgentRun).not.toHaveBeenCalled();
    expect(window.closureDesktop.agent.forkAgentSession).toHaveBeenCalledTimes(1);
    pending.resolve(forkResult());
    expect(await creating).toBe(true);
  });

  it.each(['session', 'project'] as const)(
    'does not steal the %s view after asynchronous creation',
    async (change) => {
      const pending = deferred<ReturnType<typeof forkResult>>();
      (window.closureDesktop.agent.forkAgentSession as any).mockReturnValue(pending.promise);
      const creating = store.getState().forkAgentMessage('a1');
      if (change === 'session') store.setState({ agentSessionId: 'other-session' });
      else {
        store.setState({ currentProject: { path: 'C:/fixture/other-project' } });
        store.getState().resetAgentForProjectSwitch();
      }
      const view = store.getState().agentSessionId;
      pending.resolve(forkResult());
      expect(await creating).toBe(true);
      expect(store.getState().agentSessionId).toBe(view);
      expect(window.closureDesktop.agent.getAgentSession).not.toHaveBeenCalled();
      expect(store.getState().forkingSessionId).toBeNull();
    },
  );

  it('does not overwrite deliberate navigation while the new branch is being fetched', async () => {
    const pending = deferred<ReturnType<typeof forkResult>>();
    (window.closureDesktop.agent.getAgentSession as any).mockImplementation((id: string) =>
      id === 'fork' ? pending.promise : Promise.resolve({ id, status: 'idle', messages: [] }),
    );
    const creating = store.getState().forkAgentMessage('a1');
    await waitFor(() =>
      expect(window.closureDesktop.agent.getAgentSession).toHaveBeenCalledWith('fork', path),
    );
    await store.getState().switchAgentSession('chosen-other');
    pending.resolve(forkResult());
    expect(await creating).toBe(true);
    expect(store.getState().agentSessionId).toBe('chosen-other');
    expect(
      useToastStore
        .getState()
        .toasts.some((toast) => toast.message === translate('en-US', 'agent.forkOpenFailed')),
    ).toBe(false);
  });
});

describe('ordinary accessible message action', () => {
  it('is keyboard reachable at a committed message and calls the store with that business message id', async () => {
    const action = vi.fn(async () => true);
    useAppStore.setState({ forkAgentMessage: action });
    const user = userEvent.setup();
    render(<AgentMessageItem message={messages[1]!} />);
    const button = screen.getByRole('button', { name: 'Branch from here' });
    expect(button).toHaveAttribute('title', translate('en-US', 'agent.forkFromHereHint'));
    await user.tab();
    expect(button).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(action).toHaveBeenCalledExactlyOnceWith('a1');
  });

  it.each(['uncommitted', 'running', 'foreign'] as const)(
    'does not offer a %s message as a valid target',
    (reason) => {
      const displayed =
        reason === 'uncommitted'
          ? { ...messages[1]!, nativeEntryId: undefined }
          : reason === 'foreign'
            ? {
                ...messages[1]!,
                childSource: {
                  parentSessionId: 'source',
                  childSessionId: 'foreign-child',
                  role: 'writer',
                  depth: 1,
                },
              }
            : messages[1]!;
      if (reason === 'running') useAppStore.setState({ activeSessionRunning: true });
      render(<AgentMessageItem message={displayed} />);
      expect(screen.queryByRole('button', { name: 'Branch from here' })).toBeNull();
    },
  );

  it('acquires an actual committed anchor from equal-count done history so live branching requires no reload', async () => {
    store.setState({ agentMessages: [] });
    handleAgentStreamEvent(store, {
      sessionId: 'source',
      projectPath: path,
      type: 'assistant',
      data: { id: 'a1', content: 'First answer' },
    });
    expect(nativeForkTarget(store.getState(), store.getState().agentMessages[0]!).ok).toBe(false);
    (window.closureDesktop.agent.getAgentSession as any).mockResolvedValue({
      id: 'source',
      status: 'idle',
      messages: [messages[1]!],
    });
    handleAgentStreamEvent(store, {
      sessionId: 'source',
      projectPath: path,
      type: 'done',
      data: { status: 'completed' },
    });
    await waitFor(() => expect(store.getState().agentMessages[0]!.nativeEntryId).toBe('native-a1'));
    expect(nativeForkTarget(store.getState(), store.getState().agentMessages[0]!).ok).toBe(true);
    expect(window.closureDesktop.agent.forkAgentSession).not.toHaveBeenCalled();
  });

  it('keeps a supplied native terminal anchor separate from its business id', () => {
    store.setState({ agentMessages: [] });
    handleAgentStreamEvent(store, {
      sessionId: 'source',
      projectPath: path,
      type: 'assistant',
      data: { id: 'a1', nativeEntryId: 'native-a1', content: 'First answer' },
    });
    expect(store.getState().agentMessages[0]!.nativeEntryId).toBe('native-a1');
  });

  it('restores recovered-author attribution before done while keeping the question pending and fork unavailable', async () => {
    store.setState({ agentMessages: [] });
    handleAgentStreamEvent(store, {
      sessionId: 'source',
      projectPath: path,
      type: 'assistant',
      data: {
        id: 'a1',
        content: 'First answer',
        toolCalls: [{ id: 'ask', name: 'ask_author', input: {} }],
      },
    });
    const committed: AgentMessage = {
      ...messages[1]!,
      generatedBy: {
        keyId: 'agy-key',
        modelId: 'gemini-fixture',
        reportedModelIds: ['vendor-fixture'],
      },
    };
    (window.closureDesktop.agent.getAgentSession as any).mockResolvedValue({
      id: 'source',
      status: 'running',
      messages: [committed],
    });
    handleAgentStreamEvent(store, {
      sessionId: 'source',
      projectPath: path,
      type: 'question_pending',
      data: { questionId: 'q-four', question: 'Recovered fourth question' },
    });
    await waitFor(() =>
      expect(store.getState().agentMessages[0]!.generatedBy).toEqual(committed.generatedBy),
    );
    expect(store.getState().agentMessages[0]!.nativeEntryId).toBe('native-a1');
    expect(store.getState().pendingQuestionsBySession.source![0]!.questionId).toBe('q-four');
    expect(nativeForkTarget(store.getState(), store.getState().agentMessages[0]!).ok).toBe(false);
    useAppStore.setState({
      agentMessages: store.getState().agentMessages,
      pendingQuestionsBySession: store.getState().pendingQuestionsBySession,
    });
    render(<AgentMessageItem message={store.getState().agentMessages[0]!} />);
    expect(screen.getByText(/Requested model:.*gemini-fixture/)).toBeInTheDocument();
    expect(screen.getByText(/Provider-reported model: vendor-fixture/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Branch from here' })).toBeNull();
    expect(window.closureDesktop.agent.forkAgentSession).not.toHaveBeenCalled();
    expect((window as any).closureDesktop.agent.streamAgentMessage).not.toHaveBeenCalled();
  });

  it('keeps the author wait usable with unknown attribution when its committed-facts read fails', async () => {
    store.setState({ agentMessages: [] });
    handleAgentStreamEvent(store, {
      sessionId: 'source',
      projectPath: path,
      type: 'assistant',
      data: { id: 'a1', content: 'First answer' },
    });
    (window.closureDesktop.agent.getAgentSession as any).mockRejectedValue(
      new Error('fixture metadata unavailable'),
    );
    await act(async () => {
      handleAgentStreamEvent(store, {
        sessionId: 'source',
        projectPath: path,
        type: 'question_pending',
        data: { questionId: 'q-four', question: 'Recovered question' },
      });
    });
    expect(store.getState().pendingQuestionsBySession.source![0]!.questionId).toBe('q-four');
    expect(store.getState().agentMessages[0]!.generatedBy).toBeUndefined();
    expect(nativeForkTarget(store.getState(), store.getState().agentMessages[0]!).ok).toBe(false);
  });

  it('keeps the new control visible to keyboard users rather than in the absolute hover-only truncate slot', () => {
    const css = readFileSync(resolve('src/features/agent-panel/agent-panel.css'), 'utf8');
    const rule = css.match(/\.agent-msg-fork\.agent-msg-fork\s*\{([^}]+)\}/)![1]!;
    expect(rule).toContain('max-width: 100%');
    expect(rule).not.toMatch(/opacity:\s*0|position:\s*absolute/);
  });

  it.each(['en-US', 'zh-CN'] as const)(
    '%s has complete action, preservation and truthful error labels',
    (locale) => {
      for (const key of [
        'forkFromHere',
        'forkFromHereHint',
        'forkCreating',
        'forkBusy',
        'forkSourceBusy',
        'forkNoAnchor',
        'forkCreated',
        'forkOpenFailed',
        'forkFailed',
      ]) {
        expect(translate(locale, `agent.${key}`)).not.toBe(`agent.${key}`);
      }
    },
  );
});
