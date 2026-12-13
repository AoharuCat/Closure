/** Regression: first-use Drafts needs a real local owner before any model turn. */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const port = vi.hoisted(() => ({
  create: vi.fn(),
  ensure: vi.fn(),
  fetch: vi.fn(),
  gear: vi.fn(),
  stream: vi.fn(),
  browse: vi.fn(),
  read: vi.fn(),
  write: vi.fn(),
  child: vi.fn(),
}));
vi.mock('../src/shared/api/agent', async (original) => ({
  ...(await original<typeof import('../src/shared/api/agent')>()),
  createAgentSession: port.create,
  fetchAgentSession: port.fetch,
  setAgentSessionParticipationGear: port.gear,
  listAgentSessions: async () => [],
  streamAgentMessage: port.stream,
}));
vi.mock('../src/shared/api/workbench', async (original) => ({
  ...(await original<typeof import('../src/shared/api/workbench')>()),
  readWorkbench: async () => undefined,
  readWorkbenchTarget: async () => undefined,
  listWorkbenchMessages: async () => ({ messages: [] }),
}));
import { AgentPanel } from '../src/features/agent-panel/AgentPanel';
import { useAppStore } from '../src/shared/store/appStore';
import { translate } from '../src/shared/i18n/useI18n';
const initial = useAppStore.getState();
const path = 'I:/draft-first-use';
const attachment = { type: 'chapter' as const, id: 'chapter-1', label: 'Chapter one' };
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
function clickDraftsInMoreMenu() {
  fireEvent.click(screen.getByRole('tab', { name: 'Drafts' }));
}
function openDrafts() {
  render(<AgentPanel />);
  clickDraftsInMoreMenu();
  return screen.getByRole('complementary', { name: 'Drafts' });
}
function ensureResult() {
  return { projectPath: path, sessionId: 'local-primary', conversationId: '17' };
}
beforeEach(() => {
  vi.clearAllMocks();
  useAppStore.getState().resetAgentForProjectSwitch();
  useAppStore.setState(initial, true);
  useAppStore.setState({
    currentProject: { projectId: 'first-use', name: 'First use', path, type: 'novel' },
  });
  useAppStore.setState({
    resolvedLocale: 'en-US',
    agentSessionId: null,
    agentMessages: [],
    agentError: null,
    agentRunStates: {},
    activeSessionRunning: false,
    sessionSwitching: false,
    agentViewReadonly: false,
    agentParticipationGear: 'balanced',
    agentBalancedAskCategories: ['direction_turn'],
    agentTrustAdjudication: false,
    pendingAttachments: [attachment],
    attachmentUploadStates: {},
    agentSessions: [],
    workbenchDraftCreateRequest: null,
    workbenchDraftSessionPending: false,
    workbenchDraftSessionError: false,
    loadAgentSkills: vi.fn(async () => {}),
    loadAgentBgTasks: vi.fn(async () => {}),
    dcLoadActivities: vi.fn(async () => {}),
    loadSkillPackages: vi.fn(async () => {}),
    skillPackages: [],
    bgTasksByChildSession: {},
  });
  port.create.mockResolvedValue({ id: 'local-primary' });
  port.fetch.mockImplementation(async (id: string) => ({ id, messages: [], status: 'idle' }));
  port.gear.mockResolvedValue({ ok: true });
  port.ensure.mockResolvedValue(ensureResult());
  port.browse.mockResolvedValue({ drafts: [] });
  port.write.mockImplementation(async (input) => ({
    ...input.draft,
    sessionId: input.sessionId,
    workId: 'work-first',
    version: input.expectedVersion + 1,
    updatedAtMs: 100,
  }));
  window.closureDesktop = {
    ...window.closureDesktop,
    startAgentBgTask: port.child,
    agent: { ...(window.closureDesktop?.agent ?? {}), ensureWorkbenchLocalSession: port.ensure },
    workbench: {
      ...(window.closureDesktop?.workbench ?? {}),
      browseNativeWorkbenchDrafts: port.browse,
      readNativeWorkbenchDraft: port.read,
      writeNativeWorkbenchDraft: port.write,
    },
  } as never;
});
afterEach(cleanup);

describe('first-use local draft intent through the existing workbench', () => {
  it.each([0, 1])(
    'creates one blank retained draft from New draft action %i and keeps composer input and attachments',
    async (buttonIndex) => {
      const pending = deferred<ReturnType<typeof ensureResult>>();
      port.ensure.mockReturnValue(pending.promise);
      const pane = openDrafts();
      const composer = document.querySelector<HTMLTextAreaElement>('.agent-input-textarea')!;
      fireEvent.change(composer, { target: { value: 'My unsent instruction' } });
      const buttons = within(pane).getAllByRole('button', { name: 'New draft' });
      expect(buttons).toHaveLength(2);
      expect(buttons[buttonIndex]).toBeEnabled();
      fireEvent.click(buttons[buttonIndex]);
      fireEvent.click(buttons[1 - buttonIndex]);
      await waitFor(() => expect(port.ensure).toHaveBeenCalledOnce());
      expect(screen.getByRole('status', { name: 'Preparing your draft…' })).toBeInTheDocument();
      expect(port.create).toHaveBeenCalledOnce();
      expect(useAppStore.getState().activeSessionRunning).toBe(false);
      await act(async () => pending.resolve(ensureResult()));
      const body = await screen.findByRole('textbox', { name: 'Draft body' });
      expect(body).toHaveValue('');
      expect(screen.getByText('Unsaved')).toBeInTheDocument();
      expect(port.write).not.toHaveBeenCalled();
      expect(composer).toHaveValue('My unsent instruction');
      expect(useAppStore.getState().pendingAttachments).toEqual([attachment]);
      expect(port.gear).toHaveBeenCalledWith('local-primary', path, 'balanced', {
        balancedAskCategories: ['direction_turn'],
        trustAdjudication: false,
      });
      expect(useAppStore.getState().agentBalancedAskCategories).toEqual(['direction_turn']);
      expect(useAppStore.getState().agentMessages).toEqual([]);
      fireEvent.change(body, { target: { value: 'A possible opening' } });
      fireEvent.click(screen.getByRole('button', { name: 'Save draft' }));
      await screen.findByText('Version 1');
      expect(port.write).toHaveBeenCalledOnce();
      expect(port.write.mock.calls[0][0].expectedVersion).toBe(0);
      expect(port.write.mock.calls[0][0].sessionId).toBe('local-primary');
      fireEvent.click(screen.getByRole('tab', { name: 'Chat' }));
      clickDraftsInMoreMenu();
      expect(screen.getByRole('textbox', { name: 'Draft body' })).toHaveValue('A possible opening');
      expect(screen.getByText('Version 1')).toBeInTheDocument();
      expect(port.stream).not.toHaveBeenCalled();
      expect(port.child).not.toHaveBeenCalled();
    },
  );

  it('shows bootstrap failure and retries without claiming a saved draft', async () => {
    port.ensure.mockRejectedValueOnce(new Error('storage unavailable'));
    openDrafts();
    fireEvent.click(screen.getAllByRole('button', { name: 'New draft' })[0]);
    await screen.findByText('Your draft could not be prepared. Please retry.');
    expect(useAppStore.getState().agentSessionId).toBeNull();
    expect(screen.queryByRole('textbox', { name: 'Draft body' })).not.toBeInTheDocument();
    expect(port.write).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await screen.findByRole('textbox', { name: 'Draft body' });
    expect(screen.getByText('Unsaved')).toBeInTheDocument();
    expect(port.create).toHaveBeenCalledOnce();
    expect(port.ensure).toHaveBeenCalledTimes(2);
    expect(port.stream).not.toHaveBeenCalled();
  });

  it.each(['new', 'history', 'project', 'send'] as const)(
    'discards a late bootstrap after %s intent',
    async (intent) => {
      const pending = deferred<ReturnType<typeof ensureResult>>();
      port.ensure.mockReturnValue(pending.promise);
      const request = useAppStore.getState().ensureWorkbenchDraftSession();
      await waitFor(() => expect(port.ensure).toHaveBeenCalledOnce());
      if (intent === 'new') await useAppStore.getState().newAgentSession();
      if (intent === 'history') await useAppStore.getState().switchAgentSession('history-session');
      if (intent === 'project') {
        useAppStore.getState().resetAgentForProjectSwitch();
        useAppStore.setState({
          currentProject: { projectId: 'other', name: 'Other', path: 'I:/other', type: 'novel' },
        });
      }
      if (intent === 'send') {
        // The genuine send intent is admitted, then held at business-session creation.
        const sendCreate = deferred<{ id: string }>();
        port.create.mockReturnValue(sendCreate.promise);
        void useAppStore.getState().sendAgentMessage('My newer send intent');
      }
      pending.resolve(ensureResult());
      await request;
      expect(useAppStore.getState().agentSessionId).toBe(
        intent === 'history' ? 'history-session' : null,
      );
      expect(useAppStore.getState().workbenchDraftCreateRequest).toBeNull();
      expect(useAppStore.getState().workbenchDraftSessionPending).toBe(false);
      expect(port.write).not.toHaveBeenCalled();
      expect(port.stream).not.toHaveBeenCalled();
    },
  );

  it('ignores late business creation and leaves the newer blank-intent flight pending', async () => {
    const firstCreate = deferred<{ id: string }>();
    const secondEnsure = deferred<ReturnType<typeof ensureResult>>();
    port.create
      .mockReturnValueOnce(firstCreate.promise)
      .mockResolvedValueOnce({ id: 'local-primary' });
    port.ensure.mockReturnValue(secondEnsure.promise);
    const first = useAppStore.getState().ensureWorkbenchDraftSession();
    await useAppStore.getState().newAgentSession();
    const second = useAppStore.getState().ensureWorkbenchDraftSession();
    await waitFor(() => expect(port.ensure).toHaveBeenCalledOnce());
    firstCreate.resolve({ id: 'unused-late-session' });
    await first;
    expect(port.ensure).toHaveBeenCalledOnce();
    expect(useAppStore.getState().workbenchDraftSessionPending).toBe(true);
    expect(useAppStore.getState().agentSessionId).toBeNull();
    secondEnsure.resolve(ensureResult());
    await second;
    expect(useAppStore.getState().agentSessionId).toBe('local-primary');
    expect(useAppStore.getState().workbenchDraftCreateRequest?.requestId).toBeTypeOf('number');
  });

  it.each([
    { ...ensureResult(), sessionId: 'foreign-session' },
    { ...ensureResult(), projectPath: 'I:/foreign' },
    { ...ensureResult(), conversationId: 'not-native' },
    { ...ensureResult(), extra: 'unexpected' },
  ])('refuses mismatched or malformed local bootstrap identities %#', async (result) => {
    port.ensure.mockResolvedValue(result);
    await useAppStore.getState().ensureWorkbenchDraftSession();
    expect(useAppStore.getState().agentSessionId).toBeNull();
    expect(useAppStore.getState().workbenchDraftSessionError).toBe(true);
    expect(useAppStore.getState().workbenchDraftCreateRequest).toBeNull();
    expect(port.stream).not.toHaveBeenCalled();
    expect(port.write).not.toHaveBeenCalled();
  });

  it('keeps New conversation lazy and hides the task capsule when no background tasks are active', async () => {
    openDrafts();
    fireEvent.click(screen.getByRole('button', { name: 'New conversation' }));
    expect(useAppStore.getState().agentSessionId).toBeNull();
    expect(port.create).not.toHaveBeenCalled();
    expect(document.querySelector('.wb-task-capsule')).toBeNull();
    expect(port.child).not.toHaveBeenCalled();
    expect(port.ensure).not.toHaveBeenCalled();
  });

  it('has both locales for all added state and disabled-reason labels', () => {
    for (const locale of ['en-US', 'zh-CN'])
      for (const key of [
        'workbench.drafts.preparing',
        'workbench.drafts.prepareFailed',
        'workbench.childrenNeedSession',
      ]) {
        expect(translate(locale, key)).not.toBe(key);
      }
  });
});
