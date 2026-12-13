import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createStore } from 'zustand/vanilla';
import { setImmediate as nextEventLoopTurn } from 'node:timers';
import type {
  Attachment,
  ClosureDesktopApi,
  StreamAgentMessageResult,
  WorkbenchChildRoundTarget,
} from '@closure/shared-contracts';

// The real API captures window.orisonDesktop on import. Install only the inert
// preload seam before loading it; do not mock the API, slice or native schemas.
const transport = vi.hoisted(() => {
  const stream = vi.fn<ClosureDesktopApi['streamAgentMessage']>();
  const createSession = vi.fn(() => {
    throw new Error('Unexpected session creation');
  });
  const previous = Object.getOwnPropertyDescriptor(window, 'closureDesktop');
  Object.defineProperty(window, 'closureDesktop', {
    configurable: true,
    writable: true,
    value: { agent: { streamAgentMessage: stream, createAgentSession: createSession } },
  });
  return { stream, createSession, previous };
});

import {
  createAgentSessionSlice,
  type AgentSessionSlice,
} from '../src/shared/store/agentSessionSlice';
import { useToastStore } from '../src/shared/store/toastStore';

type TestState = AgentSessionSlice & {
  currentProject: { path: string } | null;
  activeChapterId: string | null;
  resolvedLocale: string;
  clearSessionPending: (sessionId: string) => void;
  clearPausedReviewFor: (sessionId: string) => void;
  clearPendingPatchFor: (sessionId: string) => void;
  clearReviewLocalStateFor: (sessionId: string) => void;
};
const store = createStore<TestState>()((...args) => ({
  currentProject: null,
  activeChapterId: null,
  resolvedLocale: 'en-US',
  clearSessionPending: vi.fn(),
  clearPausedReviewFor: vi.fn(),
  clearPendingPatchFor: vi.fn(),
  clearReviewLocalStateFor: vi.fn(),
  ...createAgentSessionSlice(...args),
}));
const initialState = store.getInitialState();
const projectPath = 'fixture-project';
const leaderSessionId = 'selected-leader';
const content = '沿用孩子的实际答复，继续一轮讨论。';

function round() {
  const childRoundTarget: WorkbenchChildRoundTarget = {
    projectPath,
    leaderSessionId,
    sessionId: 'selected-child',
    conversationId: '21',
    requestId: 'native-request-1',
    answerEntryId: '29',
    answerSha256: 'a'.repeat(64),
    bindingSha256: 'b'.repeat(64),
  };
  return { childRoundTarget, childRoundActionId: 'author-click-1' };
}
function attachments(): Attachment[] {
  return [
    { type: 'chapter', id: 'chapter-1', label: '第一章' },
    {
      type: 'selection',
      id: 'selection-1',
      label: '已选段落',
      text: '不可展平的原文',
      sourceType: 'chapter',
      chapterId: 'chapter-1',
      anchor: { quote: '原文', prefix: '的', suffix: '', rangeHint: { from: 5, to: 7 } },
    },
    {
      type: 'file',
      id: 'inbox/source.md',
      label: '资料',
      preview: '机械预览',
      description: '资料说明',
      describedAt: 11,
      fileMtime: 10,
    },
    {
      type: 'image',
      id: 'image-1',
      label: '示意图',
      path: 'inbox/images/actual.webp',
      b64hash: 'c'.repeat(64),
    },
  ];
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}
function pendingInput() {
  const before = store.getState();
  return {
    pendingAttachments: before.pendingAttachments,
    attachmentUploadStates: before.attachmentUploadStates,
    agentMessages: before.agentMessages,
    agentRunStates: before.agentRunStates,
    agentError: before.agentError,
    activeSessionRunning: before.activeSessionRunning,
    sessionSwitching: before.sessionSwitching,
  };
}
async function expectRefused(
  input = round(),
  retrySource?: Parameters<AgentSessionSlice['sendAgentMessage']>[1],
) {
  const before = pendingInput();
  await expect(store.getState().sendAgentMessage(content, retrySource, input)).resolves.toBe(false);
  const after = store.getState();
  for (const key of [
    'pendingAttachments',
    'attachmentUploadStates',
    'agentMessages',
    'agentRunStates',
  ] as const) {
    expect(after[key]).toBe(before[key]);
  }
  expect(after.agentError).toBe(before.agentError);
  expect(after.activeSessionRunning).toBe(before.activeSessionRunning);
  expect(after.sessionSwitching).toBe(before.sessionSwitching);
  expect(transport.stream).not.toHaveBeenCalled();
  expect(transport.createSession).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.useFakeTimers();
  transport.stream.mockReset().mockResolvedValue({ status: 'completed' });
  transport.createSession.mockClear();
  useToastStore.setState({ toasts: [] });
  store.setState(
    {
      ...initialState,
      currentProject: { path: projectPath },
      agentSessionId: leaderSessionId,
      agentViewSessionRole: 'primary',
      agentMode: 'suggest',
      agentMessages: [],
      pendingAttachments: attachments(),
      attachmentUploadStates: {
        'image-1': {
          state: 'ready',
          label: '示意图',
          variant: 'image',
          thumbDataUrl: 'data:image/webp;base64,UI_PREVIEW_ONLY',
        },
        'inbox/source.md': { state: 'ready', label: '资料' },
      },
    },
    true,
  );
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});
afterAll(() => {
  if (transport.previous) Object.defineProperty(window, 'closureDesktop', transport.previous);
  else Reflect.deleteProperty(window, 'closureDesktop');
});

describe('real selected child-round store → API → preload submission', () => {
  it('sends the exact child-round target without consuming the main composer attachments or uploads', async () => {
    const pending = deferred<StreamAgentMessageResult>();
    transport.stream.mockReturnValueOnce(pending.promise);
    const input = round();
    const pinned = store.getState().pendingAttachments;
    const uploads = store.getState().attachmentUploadStates;
    await expect(store.getState().sendAgentMessage(content, undefined, input)).resolves.toBe(true);
    expect(transport.stream).toHaveBeenCalledExactlyOnceWith({
      sessionId: leaderSessionId,
      content,
      attachments: [],
      ...input,
    });
    const wire = transport.stream.mock.calls[0]![0];
    expect(wire.childRoundTarget).toBe(input.childRoundTarget);
    expect(wire.attachments).toEqual([]);
    expect(JSON.stringify(wire)).not.toContain('UI_PREVIEW_ONLY');
    expect(store.getState().agentMessages).toHaveLength(1);
    expect(store.getState().agentMessages[0]).toMatchObject({ role: 'user', content });
    expect(store.getState().agentMessages[0].references).toBeUndefined();
    expect(store.getState().pendingAttachments).toBe(pinned);
    expect(store.getState().attachmentUploadStates).toBe(uploads);
    expect(store.getState().agentRunStates[leaderSessionId]).toMatchObject({
      phase: 'running',
      projectPath,
    });
    expect(store.getState().activeSessionRunning).toBe(true);
    expect(transport.createSession).not.toHaveBeenCalled();
    // A true return precedes any native answer; it acknowledges dispatch only.
    pending.resolve({ status: 'completed' });
    await pending.promise;
    expect(store.getState().agentRunStates[leaderSessionId]?.phase).toBe('idle');
    expect(store.getState().activeSessionRunning).toBe(false);
  });

  it('keeps an ordinary send on the existing three-field stream packet', async () => {
    const pinned = store.getState().pendingAttachments;
    await expect(store.getState().sendAgentMessage('普通问题')).resolves.toBe(true);
    expect(transport.stream).toHaveBeenCalledExactlyOnceWith({
      sessionId: leaderSessionId,
      content: '普通问题',
      attachments: pinned,
    });
    expect(Object.keys(transport.stream.mock.calls[0]![0]).sort()).toEqual([
      'attachments',
      'content',
      'sessionId',
    ]);
    expect(store.getState().agentRunStates[leaderSessionId]?.phase).toBe('idle');
    expect(store.getState().activeSessionRunning).toBe(false);
  });

  it('accepts the existing maximum action-id length without rewriting it', async () => {
    const input = { ...round(), childRoundActionId: 'x'.repeat(256) };
    await expect(store.getState().sendAgentMessage(content, undefined, input)).resolves.toBe(true);
    expect(transport.stream.mock.calls[0]![0].childRoundActionId).toBe(input.childRoundActionId);
  });

  it.each(['', 'x'.repeat(257)])(
    'refuses an empty/oversized action id and leaves pending input intact (length %s)',
    async (actionId) => {
      await expectRefused({ ...round(), childRoundActionId: actionId });
    },
  );

  it.each([
    'foreign-project',
    'foreign-leader',
    'missing-answer',
    'invalid-answer-hash',
    'invalid-binding-hash',
  ] as const)('refuses %s before IPC while retaining pending input', async (reason) => {
    const input = round();
    if (reason === 'foreign-project') input.childRoundTarget.projectPath = 'other-project';
    if (reason === 'foreign-leader') input.childRoundTarget.leaderSessionId = 'other-leader';
    if (reason === 'missing-answer') input.childRoundTarget.answerEntryId = '';
    if (reason === 'invalid-answer-hash') input.childRoundTarget.answerSha256 = 'digest-not-a-sha';
    if (reason === 'invalid-binding-hash')
      input.childRoundTarget.bindingSha256 = 'digest-not-a-sha';
    await expectRefused(input);
  });

  it.each([
    'no-project',
    'no-selected-leader',
    'different-selected-leader',
    'switching',
    'readonly-view',
    'active-run',
    'fork-in-progress',
  ] as const)('refuses a round in %s state without clearing pending input', async (state) => {
    if (state === 'no-project') store.setState({ currentProject: null });
    if (state === 'no-selected-leader') store.setState({ agentSessionId: null });
    if (state === 'different-selected-leader')
      store.setState({ agentSessionId: 'other-selected-session' });
    if (state === 'switching') store.setState({ sessionSwitching: true });
    if (state === 'readonly-view')
      store.setState({ agentViewReadonly: true, agentViewSessionRole: 'child' });
    if (state === 'active-run') store.setState({ activeSessionRunning: true });
    if (state === 'fork-in-progress') store.setState({ forkingSessionId: leaderSessionId });
    await expectRefused();
  });

  it('refuses retrySource combined with a new round even when the retry source is otherwise exact', async () => {
    store.setState({
      agentError: 'Earlier run failed',
      agentMessages: [{ id: 'old-author-message', role: 'user', content, createdAt: 1 }],
    });
    await expectRefused(round(), {
      projectPath,
      sessionId: leaderSessionId,
      messageId: 'old-author-message',
    });
  });

  it('keeps ordinary exact-message retry pointer semantics and the unsent composer attachments', async () => {
    const oldImage = {
      type: 'image',
      id: 'previous-image',
      label: '旧图',
      path: 'inbox/images/previous.webp',
      b64hash: 'd'.repeat(64),
      dataUrl: 'data:image/webp;base64,OLD_UI_PREVIEW',
    } as const;
    store.setState({
      agentError: 'Earlier run failed',
      agentMessages: [
        { id: 'old-author-message', role: 'user', content, references: [oldImage], createdAt: 1 },
      ],
    });
    const pending = store.getState().pendingAttachments;
    const uploadState = store.getState().attachmentUploadStates;
    await expect(
      store.getState().sendAgentMessage(content, {
        projectPath,
        sessionId: leaderSessionId,
        messageId: 'old-author-message',
      }),
    ).resolves.toBe(true);
    expect(transport.stream).toHaveBeenCalledExactlyOnceWith({
      sessionId: leaderSessionId,
      content,
      attachments: [
        {
          type: 'image',
          id: oldImage.id,
          label: oldImage.label,
          path: oldImage.path,
          b64hash: oldImage.b64hash,
        },
      ],
    });
    expect(store.getState().pendingAttachments).toBe(pending);
    expect(store.getState().attachmentUploadStates).toBe(uploadState);
    expect(store.getState().agentMessages.at(-1)?.references).toBe(
      store.getState().agentMessages[0]?.references,
    );
  });

  it('refuses a duplicate while the first round is pending and preserves a newly composed attachment', async () => {
    const pending = deferred<StreamAgentMessageResult>();
    transport.stream.mockReturnValueOnce(pending.promise);
    await expect(store.getState().sendAgentMessage(content, undefined, round())).resolves.toBe(
      true,
    );
    const next = attachments().slice(0, 1);
    store.setState({ pendingAttachments: next });
    await expect(
      store.getState().sendAgentMessage('下一条未发输入', undefined, {
        ...round(),
        childRoundActionId: 'author-click-2',
      }),
    ).resolves.toBe(false);
    expect(store.getState().pendingAttachments).toBe(next);
    expect(store.getState().agentMessages).toHaveLength(1);
    expect(transport.stream).toHaveBeenCalledTimes(1);
    pending.resolve({ status: 'completed' });
    await pending.promise;
  });

  it('retains the existing project-run gate before IPC without consuming attachments', async () => {
    const pending = store.getState().pendingAttachments;
    store
      .getState()
      .setAgentRunState('other-leader', { phase: 'running', projectPath, sessionRole: 'primary' });
    await expect(store.getState().sendAgentMessage(content, undefined, round())).resolves.toBe(
      false,
    );
    expect(transport.stream).not.toHaveBeenCalled();
    expect(store.getState().pendingAttachments).toBe(pending);
    expect(store.getState().agentMessages).toEqual([]);
    expect(store.getState().activeSessionRunning).toBe(false);
    expect(store.getState().agentRunStates['other-leader']?.phase).toBe('running');
  });

  it('allows a real child run to coexist with a leader round submission', async () => {
    store
      .getState()
      .setAgentRunState('selected-child', { phase: 'running', projectPath, sessionRole: 'child' });
    await expect(store.getState().sendAgentMessage(content, undefined, round())).resolves.toBe(
      true,
    );
    expect(transport.stream).toHaveBeenCalledTimes(1);
    expect(store.getState().agentRunStates['selected-child']?.phase).toBe('running');
  });

  for (const kind of ['ordinary', 'child-round'] as const) {
    it(`${kind}: dispatch true remains true when native admission later refuses`, async () => {
      const pending = deferred<StreamAgentMessageResult>();
      transport.stream.mockReturnValueOnce(pending.promise);
      const dispatched = await store
        .getState()
        .sendAgentMessage(content, undefined, kind === 'child-round' ? round() : undefined);
      expect(dispatched).toBe(true);
      expect(store.getState().activeSessionRunning).toBe(true);
      pending.resolve({
        status: 'rejected',
        code: 'project_run_active',
        heldBySessionId: 'another-session',
        projectPath,
      });
      await pending.promise;
      expect(dispatched).toBe(true);
      expect(store.getState().activeSessionRunning).toBe(false);
      expect(store.getState().agentRunStates[leaderSessionId]?.phase).toBe('idle');
      expect(store.getState().agentError).toBeNull();
      expect(useToastStore.getState().toasts).toHaveLength(1);
    });

    it(`${kind}: preserves actual running state on session_run_active refusal`, async () => {
      transport.stream.mockResolvedValueOnce({
        status: 'rejected',
        code: 'session_run_active',
        heldBySessionId: leaderSessionId,
        projectPath,
      });
      await expect(
        store
          .getState()
          .sendAgentMessage(content, undefined, kind === 'child-round' ? round() : undefined),
      ).resolves.toBe(true);
      expect(store.getState().activeSessionRunning).toBe(false);
      expect(store.getState().agentRunStates[leaderSessionId]?.phase).toBe('running');
      expect(store.getState().agentError).toBeNull();
    });

    it(`${kind}: settles a terminal error result into the existing error run state`, async () => {
      transport.stream.mockResolvedValueOnce({
        status: 'error',
        message: 'native operation failed',
      });
      await expect(
        store
          .getState()
          .sendAgentMessage(content, undefined, kind === 'child-round' ? round() : undefined),
      ).resolves.toBe(true);
      expect(store.getState().activeSessionRunning).toBe(false);
      expect(store.getState().agentRunStates[leaderSessionId]?.phase).toBe('error');
    });

    it(`${kind}: records a transport rejection without stranding the running view`, async () => {
      const pending = deferred<StreamAgentMessageResult>();
      transport.stream.mockReturnValueOnce(pending.promise);
      await expect(
        store
          .getState()
          .sendAgentMessage(content, undefined, kind === 'child-round' ? round() : undefined),
      ).resolves.toBe(true);
      const unhandled: unknown[] = [];
      const observeUnhandled = (reason: unknown) => {
        unhandled.push(reason);
      };
      process.on('unhandledRejection', observeUnhandled);
      try {
        pending.reject(new Error('transport connection lost'));
        await expect(pending.promise).rejects.toThrow('transport connection lost');
        expect(store.getState().agentError).toBe('transport connection lost');
        expect(store.getState().activeSessionRunning).toBe(false);
        expect(store.getState().agentRunStates[leaderSessionId]?.phase).toBe('error');
        // Promise reactions settle before Node reports a rejected derived promise.
        // Cross a real turn so a dangling .then cannot pass through microtask-only assertions.
        await new Promise<void>((resolve) => nextEventLoopTurn(resolve));
        expect(unhandled).toEqual([]);
      } finally {
        process.off('unhandledRejection', observeUnhandled);
      }
    });
  }

  it('does not stop a newly selected view when the old round completes', async () => {
    const pending = deferred<StreamAgentMessageResult>();
    transport.stream.mockReturnValueOnce(pending.promise);
    await store.getState().sendAgentMessage(content, undefined, round());
    store.setState({ agentSessionId: 'other-view', activeSessionRunning: true });
    store.getState().setAgentRunState('other-view', { phase: 'running', projectPath });
    pending.resolve({ status: 'completed' });
    await pending.promise;
    expect(store.getState().activeSessionRunning).toBe(true);
    expect(store.getState().agentRunStates['other-view']?.phase).toBe('running');
    expect(store.getState().agentRunStates[leaderSessionId]?.phase).toBe('idle');
  });
});
