/** Cold first-dispatch errors must survive independently of native proposal-read failures.
 * An explicit retry reuses the exact author message's image pointers, never the unsent draft.
 * These bridge fixtures grant no native admission and never invoke a provider.
 */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AuthorSessionPendingResult,
  Attachment,
  StreamAgentMessageResult,
} from '@closure/shared-contracts';

vi.hoisted(() => {
  (window as unknown as { closureDesktop: object }).closureDesktop = {};
});

import { useAppStore } from '../src/shared/store/appStore';
import { useChapterReviewStore } from '../src/shared/store/chapterReviewStore';
import { __clearAgentEventTracks } from '../src/shared/store/agentEvents';
import { nativeForkTarget } from '../src/shared/store/agentSessionSlice';
import { AgentMessages } from '../src/features/agent-panel/AgentMessages';
import { AgentInput } from '../src/features/agent-panel/AgentInput';
import { translate } from '../src/shared/i18n/useI18n';

const projectPath = 'C:/fixture/cold-pre-admission';
const sid = 'failed-first-business-session';
const failure = 'codex-default-auth-file-unavailable';
const mapFailure = 'native-author-presentation-session-map-unavailable';
const images = [
  { path: 'inbox/images/first.png', b64hash: 'a'.repeat(64), name: 'first.png' },
  { path: 'inbox/images/second.png', b64hash: 'b'.repeat(64), name: 'second.png' },
];
const content =
  'Describe both original images; the text path inbox/images/not-an-attachment.png is not an attachment.';
const originalMessage = {
  id: 'author-before-admission',
  role: 'user' as const,
  content,
  images,
  createdAt: 1,
};
const snapshot = (status = 'error', error: string | undefined = failure) => ({
  id: sid,
  projectPath,
  status,
  error,
  permissionMode: 'suggest',
  sessionRole: 'primary',
  messages: [originalMessage],
});
const getSession = vi.fn(async () => structuredClone(snapshot()));
const pending = vi.fn(
  async (): Promise<AuthorSessionPendingResult> => ({ status: 'rejected', reason: mapFailure }),
);
const stream = vi.fn(
  async (_input: unknown): Promise<StreamAgentMessageResult> => ({ status: 'completed' }),
);
const createSession = vi.fn();
const decide = vi.fn();
const apply = vi.fn();
const abort = vi.fn();
const source = () => ({ projectPath, sessionId: sid, messageId: originalMessage.id });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function ColdView({ composer = false }: { composer?: boolean }) {
  const messages = useAppStore((state) => state.agentMessages);
  const error = useAppStore((state) => state.agentError);
  const loading = useAppStore((state) => state.activeSessionRunning);
  return (
    <>
      <AgentMessages messages={messages} error={error} loading={loading} />
      {composer && <AgentInput />}
    </>
  );
}

beforeEach(() => {
  cleanup();
  vi.clearAllMocks();
  __clearAgentEventTracks();
  getSession.mockReset().mockImplementation(async () => structuredClone(snapshot()));
  pending.mockReset().mockImplementation(async () => ({ status: 'rejected', reason: mapFailure }));
  stream.mockReset().mockImplementation(async () => ({ status: 'completed' }));
  ((window.closureDesktop as any).agent = {
    ...((window.closureDesktop as any).agent ?? {}),
    ...{
      getAgentSession: getSession,
      createAgentSession: createSession,
      streamAgentMessage: stream,
      abortAgentRun: abort,
    },
  }),
    ((window.closureDesktop as any).fs = {
      ...((window.closureDesktop as any).fs ?? {}),
      ...{ readFileBinary: vi.fn(async () => ({ base64: 'QUJD', mimeType: 'image/png' })) },
    }),
    ((window.closureDesktop as any).research = {
      ...((window.closureDesktop as any).research ?? {}),
      ...{ authorSessionPending: pending, authorDecide: decide, authorApply: apply },
    }),
    window.closureDesktop;
  useAppStore.getState().resetAgentForProjectSwitch();
  useAppStore.setState({
    currentProject: { path: projectPath, projectId: 'fixture', name: 'Fixture', type: 'novel' },
    resolvedLocale: 'en-US',
    agentSessionId: null,
    agentMessages: [],
    agentRunStates: {},
    agentSessions: [],
    activeSessionRunning: false,
    sessionSwitching: false,
    agentError: null,
    draftSession: false,
    agentViewReadonly: false,
    forkingSessionId: null,
    pendingPatchBySession: {},
    nativeAuthorReadBySession: {},
    pendingQuestionsBySession: {},
    pendingToolConfirmBySession: {},
    pendingDiffsBySession: {},
    pendingAttachments: [],
    attachmentUploadStates: {},
    draftPreset: null,
    projectDocumentHydrated: false,
  });
  useChapterReviewStore.setState({ pausedReviewBySession: {} });
});
afterEach(cleanup);

async function restore(autoResume = true) {
  await act(async () => {
    await useAppStore.getState().switchAgentSession(sid, { autoResume });
    await useAppStore.getState().restoreNativeAuthorProposals(sid);
  });
}

describe('cold failed dispatch and explicit author retry', () => {
  it.each(['en-US', 'zh-CN'])(
    'restores managed Codex recovery in %s while retaining the original error and unknown proposal state',
    async (locale) => {
      const raw = 'codex-managed-auth-rotation-uncertain';
      getSession.mockResolvedValueOnce(snapshot('error', raw));
      useAppStore.setState({ resolvedLocale: locale });
      render(<ColdView />);
      await restore();
      expect(
        screen.getByText(translate(locale, 'settings.cliManagedRefreshUncertain')),
      ).toBeVisible();
      expect(screen.queryByText(raw)).toBeNull();
      expect(useAppStore.getState().agentError).toBe(raw);
      expect(useAppStore.getState().nativeAuthorReadBySession[sid]).toEqual({
        status: 'error',
        reason: mapFailure,
      });
      expect(stream).not.toHaveBeenCalled();
      expect(decide).not.toHaveBeenCalled();
      expect(apply).not.toHaveBeenCalled();
    },
  );

  it.each([true, false])(
    'restores the durable error and Retry without hiding unknown native recovery (auto=%s)',
    async (autoResume) => {
      render(<ColdView />);
      await restore(autoResume);
      expect(screen.getByText(failure)).toBeVisible();
      expect(screen.getByRole('button', { name: 'Retry', exact: true })).toBeEnabled();
      expect(useAppStore.getState().nativeAuthorReadBySession[sid]).toEqual({
        status: 'error',
        reason: mapFailure,
      });
      expect(useAppStore.getState().agentMessages[0].references).toEqual(
        images.map((image) => ({
          type: 'image',
          id: image.path,
          path: image.path,
          label: image.name,
          b64hash: image.b64hash,
        })),
      );
      expect(pending).toHaveBeenCalledExactlyOnceWith(projectPath, sid);
      expect(stream).not.toHaveBeenCalled();
      expect(createSession).not.toHaveBeenCalled();
      expect(decide).not.toHaveBeenCalled();
      expect(apply).not.toHaveBeenCalled();
      expect(abort).not.toHaveBeenCalled();
    },
  );

  it('clicks Retry once with original image pointers while preserving unsent composer text, attachments and upload state', async () => {
    await restore();
    const draft: Attachment = { type: 'file', id: 'unsent-material', label: 'unsent.txt' };
    useAppStore.setState({
      pendingAttachments: [draft],
      attachmentUploadStates: {
        'unsent-upload': {
          state: 'error',
          label: 'unsent.png',
          variant: 'image',
          errorKind: 'save-failed',
          message: 'fixture failure',
        },
      },
    });
    const draftUploads = useAppStore.getState().attachmentUploadStates;
    render(<ColdView composer />);
    const textbox = screen.getByRole('textbox');
    fireEvent.change(textbox, { target: { value: 'Keep my unsent draft' } });
    const gate = deferred<StreamAgentMessageResult>();
    stream.mockReturnValueOnce(gate.promise);
    fireEvent.click(screen.getByRole('button', { name: 'Retry', exact: true }));
    expect(stream).toHaveBeenCalledExactlyOnceWith({
      sessionId: sid,
      content,
      attachments: images.map((image) => ({
        type: 'image',
        id: image.path,
        path: image.path,
        label: image.name,
        b64hash: image.b64hash,
      })),
    });
    expect(textbox).toHaveValue('Keep my unsent draft');
    expect(useAppStore.getState().pendingAttachments).toEqual([draft]);
    expect(useAppStore.getState().attachmentUploadStates).toBe(draftUploads);
    expect(await useAppStore.getState().sendAgentMessage(content, source())).toBe(false);
    expect(stream).toHaveBeenCalledTimes(1);
    expect(createSession).not.toHaveBeenCalled();
    await act(async () => {
      gate.resolve({ status: 'completed' });
    });
    expect(textbox).toHaveValue('Keep my unsent draft');
    expect(useAppStore.getState().nativeAuthorReadBySession[sid]).toEqual({
      status: 'error',
      reason: mapFailure,
    });
  });

  it('retains a genuine mapped-history recovery refusal alongside its own failed terminal error', async () => {
    getSession.mockResolvedValueOnce({
      ...snapshot(),
      messages: [
        { ...originalMessage },
        {
          id: 'pi@42',
          nativeEntryId: '42',
          role: 'assistant',
          content: 'Committed earlier reply',
          createdAt: 2,
        },
      ],
    } as ReturnType<typeof snapshot>);
    render(<ColdView />);
    await restore();
    expect(useAppStore.getState().nativeAuthorReadBySession[sid]).toEqual({
      status: 'error',
      reason: mapFailure,
    });
    expect(screen.getByText(failure)).toBeVisible();
    expect(
      nativeForkTarget(useAppStore.getState(), useAppStore.getState().agentMessages[1]).ok,
    ).toBe(true);
    expect(stream).not.toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();
  });

  it.each(['idle', 'completed', 'aborted', 'running'])(
    'does not relabel a %s session with its stale stored error',
    async (status) => {
      getSession.mockResolvedValueOnce(snapshot(status));
      await restore();
      expect(useAppStore.getState().agentError).toBeNull();
      expect(useAppStore.getState().nativeAuthorReadBySession[sid]).toEqual({
        status: 'error',
        reason: mapFailure,
      });
      expect(stream).not.toHaveBeenCalled();
    },
  );

  it.each([
    { projectPath: 'C:/fixture/other', sessionId: sid, messageId: originalMessage.id },
    { projectPath, sessionId: 'other-session', messageId: originalMessage.id },
    { projectPath, sessionId: sid, messageId: 'other-message' },
  ])(
    'refuses a stale or foreign retry source %j without consuming the current draft',
    async (retrySource) => {
      await restore();
      const draft: Attachment = { type: 'file', id: 'draft', label: 'draft.txt' };
      useAppStore.setState({ pendingAttachments: [draft] });
      expect(await useAppStore.getState().sendAgentMessage(content, retrySource)).toBe(false);
      expect(stream).not.toHaveBeenCalled();
      expect(useAppStore.getState().pendingAttachments).toEqual([draft]);
      expect(useAppStore.getState().agentMessages).toHaveLength(1);
    },
  );

  it.each([
    { activeSessionRunning: true },
    { sessionSwitching: true },
    { agentViewReadonly: true },
    { agentError: null },
  ])('refuses disabled retry state %j', async (state) => {
    await restore();
    useAppStore.setState(state);
    expect(await useAppStore.getState().sendAgentMessage(content, source())).toBe(false);
    expect(stream).not.toHaveBeenCalled();
    expect(useAppStore.getState().agentMessages).toHaveLength(1);
  });

  it('requires the exact last author message; neither an older message nor a runtime instruction can be retried', async () => {
    await restore();
    useAppStore.setState((state) => ({
      agentMessages: [
        ...state.agentMessages,
        { id: 'new-author', role: 'user', content: 'My newer question', createdAt: 2 },
        {
          id: 'runtime-note',
          role: 'user',
          kind: 'methodology_nudge',
          content: 'Continue from where you left off.',
          createdAt: 3,
        },
      ],
    }));
    expect(await useAppStore.getState().sendAgentMessage(content, source())).toBe(false);
    expect(
      await useAppStore.getState().sendAgentMessage('Continue from where you left off.', {
        ...source(),
        messageId: 'runtime-note',
      }),
    ).toBe(false);
    expect(
      await useAppStore
        .getState()
        .sendAgentMessage('Changed text', { ...source(), messageId: 'new-author' }),
    ).toBe(false);
    expect(stream).not.toHaveBeenCalled();
    expect(
      await useAppStore
        .getState()
        .sendAgentMessage('My newer question', { ...source(), messageId: 'new-author' }),
    ).toBe(true);
    expect(stream).toHaveBeenCalledExactlyOnceWith({
      sessionId: sid,
      content: 'My newer question',
      attachments: [],
    });
    expect(
      useAppStore
        .getState()
        .agentMessages.filter((m) => m.role === 'user' && m.content === 'My newer question'),
    ).toHaveLength(1);
  });

  it.each(['new-session', 'other-project'])(
    'discards a late failed cold read after %s intent',
    async (intent) => {
      const read = deferred<ReturnType<typeof snapshot>>();
      getSession.mockReturnValueOnce(read.promise);
      const switching = useAppStore.getState().switchAgentSession(sid, { autoResume: true });
      if (intent === 'new-session') await useAppStore.getState().newAgentSession();
      else {
        useAppStore.setState({
          currentProject: { path: 'C:/fixture/other', name: 'Other', type: 'novel' },
        });
        useAppStore.getState().resetAgentForProjectSwitch();
      }
      read.resolve(snapshot());
      await switching;
      expect(useAppStore.getState().agentError).toBeNull();
      expect(useAppStore.getState().agentMessages).toEqual([]);
      expect(pending).not.toHaveBeenCalled();
      expect(stream).not.toHaveBeenCalled();
    },
  );
});
