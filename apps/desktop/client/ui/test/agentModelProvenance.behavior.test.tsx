/** Live assistant replacement and session switching dropped exact per-message provenance, hiding labels after the first reply/reload. */
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { create } from 'zustand';
import type { ModelConfig } from '@closure/shared-contracts';

// The real API helper captures this object at import time. Mutate it in place to test the native-history fetch seam.
vi.hoisted(() => {
  (window as any).closureDesktop = {};
});

import { fetchAgentSession, type AgentMessage } from '../src/shared/api/agent';
import {
  createAgentSessionSlice,
  type AgentSessionSlice,
} from '../src/shared/store/agentSessionSlice';
import {
  __clearAgentEventTracks,
  handleAgentStreamEvent,
  type AgentStreamWireEvent,
} from '../src/shared/store/agentEvents';
import { __clearAgentStreamBuffers } from '../src/shared/store/agentStreamBuffer';
import { useAppStore } from '../src/shared/store/appStore';
import { AgentMessageItem } from '../src/features/agent-panel/AgentMessageItem';
import { translate } from '../src/shared/i18n/useI18n';

const path = 'C:/fixture/provenance-project';
type TestState = AgentSessionSlice & {
  currentProject: { path?: string } | null;
  activeChapterId: string | null;
  fieldMetadata: Record<string, { version: number } | undefined>;
  setPendingToolConfirm: ReturnType<typeof vi.fn>;
  pushPendingDiff: ReturnType<typeof vi.fn>;
  setPausedReview: ReturnType<typeof vi.fn>;
  setPendingPatch: ReturnType<typeof vi.fn>;
  restoreNativeAuthorProposals: () => Promise<void>;
};
const store = create<TestState>()((...args) => ({
  currentProject: { path },
  activeChapterId: null,
  fieldMetadata: {},
  setPendingToolConfirm: vi.fn(),
  pushPendingDiff: vi.fn(),
  setPausedReview: vi.fn(),
  setPendingPatch: vi.fn(),
  restoreNativeAuthorProposals: vi.fn(async () => {}),
  ...createAgentSessionSlice(...args),
}));
const config: ModelConfig = {
  keys: [
    {
      id: 'codex',
      name: 'Codex',
      protocol: 'codex-cli',
      cliExecutable: 'C:/fixture/codex.exe',
      models: [
        { id: 'gpt-6-luna', alias: 'GPT-6-Luna', capability: 'text', enabled: true },
        { id: 'gpt-6-sol', alias: 'GPT-6-Sol', capability: 'text', enabled: true },
      ],
    },
    {
      id: 'claude',
      name: 'Third-party CLI configuration',
      protocol: 'claude-code-cli',
      cliExecutable: 'C:/fixture/claude.exe',
      models: [{ id: 'fable', alias: 'Claude Haiku', capability: 'text', enabled: true }],
    },
  ],
  taskModels: { dialogue: { keyId: 'codex', modelId: 'gpt-6-sol' } },
};
const history: AgentMessage[] = [
  {
    id: 'first',
    nativeEntryId: 'entry-first',
    role: 'assistant',
    content: 'First answer',
    createdAt: 1,
    generatedBy: { keyId: 'codex', modelId: 'gpt-6-luna', reportedModelIds: ['gpt-6-luna'] },
  },
  {
    id: 'second',
    nativeEntryId: 'entry-second',
    role: 'assistant',
    content: 'Second answer',
    createdAt: 2,
    generatedBy: { keyId: 'codex', modelId: 'gpt-6-sol', reportedModelIds: ['gpt-6-sol'] },
  },
  {
    id: 'third',
    nativeEntryId: 'entry-third',
    role: 'assistant',
    content: 'Third answer',
    createdAt: 3,
    generatedBy: {
      keyId: 'claude',
      modelId: 'fable',
      reportedModelIds: ['glm-5.3-flash', 'glm-5.3'],
      fallbackFrom: [{ keyId: 'codex', modelId: 'gpt-6-sol', reason: 'fixture fallback' }],
    },
  },
];
function emit(event: AgentStreamWireEvent) {
  handleAgentStreamEvent(store, event);
}
function renderMessages(messages: AgentMessage[]) {
  return render(
    <>
      {messages.map((message) => (
        <AgentMessageItem key={message.id} message={message} />
      ))}
    </>,
  );
}
function LiveMessages() {
  const messages = store((state) => state.agentMessages);
  return (
    <>
      {messages.map((message) => (
        <AgentMessageItem key={message.id} message={message} />
      ))}
    </>
  );
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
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
      getAgentSession: vi.fn(async () => ({ id: 'parent', status: 'idle', messages: history })),
      abortAgentRun: vi.fn(),
    },
  }),
    ((bridge as any).models = {
      ...((bridge as any).models ?? {}),
      ...{
        getCliBridgeConsent: vi.fn(async (protocol: string) => ({
          protocol,
          state: 'missing-consent',
          conflicts: [],
        })),
      },
    }),
    bridge;
  store.setState({
    currentProject: { path },
    agentSessionId: 'parent',
    agentMessages: [],
    agentSessions: [],
    agentRunStates: {},
    activeSessionRunning: false,
    agentError: null,
    pendingAttachments: [],
  });
  useAppStore.setState({
    modelConfig: config,
    resolvedLocale: 'en-US',
    resolvedAuthorProfilePatches: {},
    resolvedSettingMdPatches: {},
  });
});
afterEach(() => {
  cleanup();
  __clearAgentStreamBuffers();
});

describe('message-local model provenance', () => {
  it('preserves streamed replacement provenance and all second/third non-stream answers without borrowing the current role', () => {
    emit({
      sessionId: 'parent',
      projectPath: path,
      type: 'delta',
      data: { messageId: 'first', channel: 'text', delta: 'First' },
    });
    for (const message of history) {
      emit({
        sessionId: 'parent',
        projectPath: path,
        type: 'assistant',
        data: {
          id: message.id,
          content: message.content,
          generatedBy: message.generatedBy,
        },
      });
    }
    const messages = store.getState().agentMessages;
    expect(messages).toHaveLength(3);
    expect(messages.map((message) => message.generatedBy)).toEqual(
      history.map((message) => message.generatedBy),
    );
    expect(messages[0]!.streaming).toBe(false);
    renderMessages(messages);
    expect(screen.getByText('Requested model: GPT-6-Luna (gpt-6-luna)')).toBeInTheDocument();
    expect(screen.getByText('Requested model: GPT-6-Sol (gpt-6-sol)')).toBeInTheDocument();
    expect(screen.getByText('Requested model: Claude Haiku (fable)')).toBeInTheDocument();
    expect(screen.getByText(/Provider-reported model: glm-5.3-flash, glm-5.3/)).toHaveAttribute(
      'title',
      translate('en-US', 'agent.messageProviderReportedHint'),
    );
    expect(document.body.textContent).not.toContain('Served by');
  });

  it.each(['parent', 'child'] as const)(
    'preserves child provenance while viewing the %s session',
    (view) => {
      store.setState({ agentSessionId: view });
      emit({
        sessionId: view,
        ...(view === 'child' ? { sessionRole: 'child' as const } : {}),
        projectPath: path,
        type: 'child',
        data: {
          sessionId: 'child',
          source: 'subagent',
          role: 'writer',
          depth: 1,
          event: {
            type: 'assistant',
            data: {
              id: 'child-answer',
              content: 'Child answer',
              generatedBy: history[2]!.generatedBy,
            },
          },
        },
      });
      const message = store.getState().agentMessages[0]!;
      expect(message.generatedBy).toEqual(history[2]!.generatedBy);
      expect(message.content).toContain('Child answer');
    },
  );

  it.each([false, true])(
    'real fetch and session hydration preserve each historical model with autoResume=%s',
    async (autoResume) => {
      store.setState({ agentSessionId: null });
      const fetched = await fetchAgentSession('parent', path);
      expect(fetched?.messages.map((message) => message.generatedBy)).toEqual(
        history.map((message) => message.generatedBy),
      );
      await store.getState().switchAgentSession('parent', { autoResume });
      const messages = store.getState().agentMessages;
      expect(messages.map((message) => message.generatedBy)).toEqual(
        history.map((message) => message.generatedBy),
      );
      expect(messages.map((message) => message.nativeEntryId)).toEqual(
        history.map((message) => message.nativeEntryId),
      );
      // Current dialogue is Sol; the first history entry must remain Luna and the third remains fable/GLM claims.
      renderMessages(messages);
      expect(screen.getByText('Requested model: GPT-6-Luna (gpt-6-luna)')).toBeInTheDocument();
      expect(screen.getByText('Requested model: Claude Haiku (fable)')).toBeInTheDocument();
      expect(
        screen.getByText(/Provider-reported model: glm-5.3-flash, glm-5.3/),
      ).toBeInTheDocument();
      expect((window.closureDesktop.agent.getAgentSession as any).mock.calls.at(-1)).toEqual([
        'parent',
        path,
      ]);
    },
  );

  it('done reconciliation carries persisted claims through the normal fetch replacement', async () => {
    store.setState({ agentMessages: [history[0]!] });
    emit({ sessionId: 'parent', projectPath: path, type: 'done', data: { status: 'completed' } });
    await waitFor(() => expect(store.getState().agentMessages).toHaveLength(3));
    expect(store.getState().agentMessages[2]!.generatedBy).toEqual(history[2]!.generatedBy);
  });

  it('repairs second-turn live provenance from equal-count committed history after user/delta/assistant/done', async () => {
    const user: AgentMessage = {
      id: 'user-second',
      role: 'user',
      content: 'Second prompt',
      createdAt: 20,
    };
    const snapshot = [history[0]!, user, history[2]!];
    (window.closureDesktop.agent.getAgentSession as any).mockResolvedValue({
      id: 'parent',
      status: 'idle',
      messages: snapshot,
    });
    store.setState({ agentMessages: [history[0]!, user] });
    emit({
      sessionId: 'parent',
      projectPath: path,
      type: 'delta',
      data: { messageId: 'third', channel: 'text', delta: 'Third' },
    });
    emit({
      sessionId: 'parent',
      projectPath: path,
      type: 'assistant',
      data: { id: 'third', content: history[2]!.content },
    });
    const before = store.getState().agentMessages;
    expect(before).toHaveLength(snapshot.length);
    expect(before[2]!.generatedBy).toBeUndefined();
    const originalCreatedAt = before[2]!.createdAt;
    render(<LiveMessages />);
    expect(screen.queryByText('Requested model: Claude Haiku (fable)')).toBeNull();
    await act(async () => {
      emit({ sessionId: 'parent', projectPath: path, type: 'done', data: { status: 'completed' } });
    });
    await waitFor(() =>
      expect(store.getState().agentMessages[2]!.generatedBy).toEqual(history[2]!.generatedBy),
    );
    expect(store.getState().agentMessages[0]).toBe(before[0]);
    expect(store.getState().agentMessages[1]).toBe(user);
    expect(store.getState().agentMessages[2]).toMatchObject({
      content: history[2]!.content,
      streaming: false,
      createdAt: originalCreatedAt,
    });
    expect(await screen.findByText('Requested model: Claude Haiku (fable)')).toBeInTheDocument();
    expect(screen.getByText(/Provider-reported model: glm-5.3-flash, glm-5.3/)).toBeInTheDocument();
  });

  it('fills late reported claims for the same admitted route without replacing already known claims or fallback sources', async () => {
    const fallback = [{ keyId: 'original', modelId: 'failed-model', reason: 'original reason' }];
    const local: AgentMessage = {
      ...history[2]!,
      generatedBy: {
        keyId: 'claude',
        modelId: 'fable',
        reportedModelIds: [],
        fallbackFrom: fallback,
      },
    };
    store.setState({ agentMessages: [local] });
    (window.closureDesktop.agent.getAgentSession as any).mockResolvedValue({
      id: 'parent',
      status: 'idle',
      messages: [history[2]!],
    });
    emit({ sessionId: 'parent', projectPath: path, type: 'done', data: { status: 'completed' } });
    await waitFor(() =>
      expect(store.getState().agentMessages[0]!.generatedBy?.reportedModelIds).toEqual(
        history[2]!.generatedBy!.reportedModelIds,
      ),
    );
    expect(store.getState().agentMessages[0]!.generatedBy!.fallbackFrom).toBe(fallback);
    const enriched = store.getState().agentMessages[0]!;
    (window.closureDesktop.agent.getAgentSession as any).mockResolvedValue({
      id: 'parent',
      status: 'idle',
      messages: [
        {
          ...history[2]!,
          generatedBy: { ...history[2]!.generatedBy!, reportedModelIds: ['older-claim'] },
        },
      ],
    });
    emit({ sessionId: 'parent', projectPath: path, type: 'done', data: { status: 'completed' } });
    await act(async () => {
      await Promise.resolve();
    });
    expect(store.getState().agentMessages[0]).toBe(enriched);
  });

  it.each([
    'session',
    'snapshot-session',
    'project',
    'streaming',
    'content',
    'native-entry',
    'route',
  ] as const)(
    'ignores stale or mismatched %s provenance while a done fetch is pending',
    async (change) => {
      const read = deferred<{ id: string; status: string; messages: AgentMessage[] }>();
      (window.closureDesktop.agent.getAgentSession as any).mockReturnValue(read.promise);
      const original: AgentMessage = { ...history[2]!, generatedBy: undefined };
      store.setState({ agentMessages: [original] });
      emit({ sessionId: 'parent', projectPath: path, type: 'done', data: { status: 'completed' } });
      let current = original;
      if (change === 'session') store.setState({ agentSessionId: 'other-session' });
      else if (change === 'project')
        store.setState({ currentProject: { path: 'C:/fixture/another-project' } });
      else if (change !== 'snapshot-session') {
        current =
          change === 'streaming'
            ? { ...original, streaming: true }
            : change === 'content'
              ? { ...original, content: 'Newer content on this message' }
              : change === 'native-entry'
                ? { ...original, nativeEntryId: 'different-branch-entry' }
                : { ...original, generatedBy: { keyId: 'codex', modelId: 'gpt-6-sol' } };
        store.setState({ agentMessages: [current] });
      }
      await act(async () => {
        read.resolve({
          id: change === 'snapshot-session' ? 'other-session' : 'parent',
          status: 'idle',
          messages: [history[2]!],
        });
        await read.promise;
      });
      expect(store.getState().agentMessages[0]).toBe(current);
    },
  );

  it('an old message without provenance remains unknown despite a configured current dialogue model', async () => {
    (window.closureDesktop.agent.getAgentSession as any).mockResolvedValue({
      id: 'parent',
      status: 'idle',
      messages: [{ id: 'legacy', role: 'assistant', content: 'Old answer', createdAt: 1 }],
    });
    await store.getState().switchAgentSession('parent');
    const messages = store.getState().agentMessages;
    expect(messages[0]!.generatedBy).toBeUndefined();
    renderMessages(messages);
    expect(document.querySelector('.agent-msg-generated-by')).toBeNull();
  });

  it('keeps a missing provider claim absent, while a deleted requested connection still displays its recorded route', () => {
    useAppStore.setState({ modelConfig: { keys: [] } });
    renderMessages([
      { ...history[0]!, generatedBy: { keyId: 'deleted-key', modelId: 'old-requested-alias' } },
    ]);
    const badge = document.querySelector('.agent-msg-generated-by');
    expect(badge?.textContent).toContain('Requested model:');
    expect(badge?.textContent).toContain('old-requested-alias');
    expect(badge?.textContent).not.toContain('Provider-reported');
  });

  it.each(['en-US', 'zh-CN'] as const)(
    '%s labels requested routes and unverified provider claims separately',
    (locale) => {
      for (const key of [
        'messageGeneratedBy',
        'messageProviderReportedModel',
        'messageProviderReportedHint',
      ]) {
        expect(translate(locale, `agent.${key}`)).not.toBe(`agent.${key}`);
      }
      expect(translate(locale, 'agent.messageGeneratedBy', { model: 'fixture' })).toContain(
        locale === 'en-US' ? 'Requested model' : '请求模型',
      );
      expect(translate(locale, 'agent.messageProviderReportedHint')).toContain(
        locale === 'en-US' ? 'do not verify' : '并不证明',
      );
    },
  );

  it('allows long requested/provider identifiers to wrap in the existing compact message label', () => {
    const css = readFileSync(resolve('src/features/agent-panel/agent-panel.css'), 'utf8');
    const badge = css.match(/\.agent-msg-generated-by\s*\{([^}]+)\}/)![1]!;
    expect(badge).toContain('flex-wrap: wrap');
    expect(badge).toContain('max-width: 100%');
    expect(badge).toContain('overflow-wrap: anywhere');
  });
});
