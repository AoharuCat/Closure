/** Only host-confirmed pre-admission recall refusal restores a submitted composer draft. */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const port = vi.hoisted(() => ({ stream: vi.fn(), fetch: vi.fn(), abort: vi.fn() }));
vi.mock('../src/shared/api/agent', async (original) => ({
  ...(await original<typeof import('../src/shared/api/agent')>()),
  streamAgentMessage: port.stream,
  fetchAgentSession: port.fetch,
  listAgentSessions: async () => [],
}));
vi.mock('../src/shared/api/workbench', async (original) => ({
  ...(await original<typeof import('../src/shared/api/workbench')>()),
  readWorkbenchTarget: async () => undefined,
  listWorkbenchMessages: async () => ({ messages: [] }),
}));
import { AgentInput } from '../src/features/agent-panel/AgentInput';
import { useAppStore } from '../src/shared/store/appStore';
import { basis, projectPath, handle } from './workbenchRecallFixtures';
const initial = useAppStore.getState();
const selection = {
  type: 'selection' as const,
  id: 'recall-selection',
  label: 'The letter',
  text: 'A host-qualified span',
  sourceType: 'chapter' as const,
  chapterId: handle.sourceId,
  anchor: {
    quote: 'A host-qualified span',
    prefix: '',
    suffix: '',
    rangeHint: { from: handle.charStart, to: handle.charEnd },
  },
  recallEvidence: { basis, handle },
};
const rejected = {
  status: 'rejected',
  code: 'recall_evidence_rejected',
  admission: 'not-started',
  reason: 'source-revision-changed',
  projectPath,
};
function deferred() {
  let resolve!: (value: unknown) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
function input() {
  return document.querySelector<HTMLTextAreaElement>('.agent-input-textarea')!;
}
async function submit() {
  render(<AgentInput />);
  fireEvent.change(input(), { target: { value: 'Original question' } });
  fireEvent.click(screen.getByRole('button', { name: 'Send' }));
  await waitFor(() => expect(port.stream).toHaveBeenCalledOnce());
  await waitFor(() => expect(input()).toHaveValue(''));
}
beforeEach(() => {
  vi.clearAllMocks();
  useAppStore.getState().resetAgentForProjectSwitch();
  useAppStore.setState(initial, true);
  useAppStore.setState({
    currentProject: { projectId: 'project-ui', name: 'Recall', path: projectPath, type: 'novel' },
  });
  useAppStore.setState({
    resolvedLocale: 'en-US',
    agentSessionId: basis.sessionId,
    agentMessages: [],
    agentSessions: [],
    agentRunStates: {},
    agentError: null,
    agentViewReadonly: false,
    activeSessionRunning: false,
    sessionSwitching: false,
    pendingQuestionsBySession: {},
    pendingAttachments: [selection],
    attachmentUploadStates: {},
    draftPreset: null,
  });
  port.fetch.mockImplementation(async (id: string) => ({ id, status: 'idle', messages: [] }));
  window.closureDesktop = {
    ...window.closureDesktop,
    agent: { ...(window.closureDesktop?.agent ?? {}), abortAgentRun: port.abort },
  } as never;
});
afterEach(cleanup);
describe('typed recall send admission recovery', () => {
  it('restores original text and chips after source drift at host admission without overwriting newer input or attachments', async () => {
    const pending = deferred();
    port.stream.mockReturnValue(pending.promise);
    await submit();
    expect(port.stream.mock.calls[0][2]).toEqual([selection]);
    fireEvent.change(input(), { target: { value: 'New unsent instruction' } });
    act(() =>
      useAppStore.getState().addAttachment({ type: 'chapter', id: 'new', label: 'New attachment' }),
    );
    await act(async () => pending.resolve(rejected));
    await waitFor(() => expect(input()).toHaveValue('New unsent instruction\nOriginal question'));
    expect(useAppStore.getState().pendingAttachments.map((item) => item.id)).toEqual([
      'new',
      selection.id,
    ]);
    expect(useAppStore.getState().agentMessages).toEqual([]);
    expect(useAppStore.getState().agentError).toBe(
      'The evidence reference was refused before sending. Your original message and attachments have been restored.',
    );
    expect(port.stream).toHaveBeenCalledOnce();
  });
  it.each(['new', 'history', 'project', 'reset'] as const)(
    'does not restore a late rejected message into %s intent',
    async (change) => {
      const pending = deferred();
      port.stream.mockReturnValue(pending.promise);
      await submit();
      await act(async () => {
        if (change === 'new') await useAppStore.getState().newAgentSession();
        if (change === 'history') await useAppStore.getState().switchAgentSession('other-session');
        if (change === 'project')
          useAppStore.setState({
            currentProject: { projectId: 'other', name: 'Other', path: 'I:/other', type: 'novel' },
          });
        if (change === 'reset') useAppStore.getState().resetAgentForProjectSwitch();
      });
      fireEvent.change(input(), { target: { value: 'Keep the new intent' } });
      act(() =>
        useAppStore
          .getState()
          .addAttachment({ type: 'chapter', id: 'new', label: 'New attachment' }),
      );
      await act(async () => pending.resolve(rejected));
      expect(input()).toHaveValue('Keep the new intent');
      expect(useAppStore.getState().pendingAttachments.map((item) => item.id)).toEqual(['new']);
      expect(useAppStore.getState().draftPreset).toBeNull();
    },
  );
  it('cannot clear a newer send in the same session or remove its optimistic message', async () => {
    const old = deferred();
    const newer = deferred();
    port.stream.mockReturnValueOnce(old.promise).mockReturnValueOnce(newer.promise);
    await submit();
    act(() => useAppStore.getState().cancelAgent());
    fireEvent.change(input(), { target: { value: 'A newer message' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(port.stream).toHaveBeenCalledTimes(2));
    await act(async () => old.resolve(rejected));
    expect(useAppStore.getState().activeSessionRunning).toBe(true);
    expect(useAppStore.getState().agentMessages).toContainEqual(
      expect.objectContaining({ content: 'A newer message' }),
    );
    expect(useAppStore.getState().pendingAttachments).toEqual([]);
    expect(useAppStore.getState().draftPreset).toBeNull();
    await act(async () => newer.resolve({ status: 'completed' }));
  });
  it.each(['runtime-error', 'transport-error'] as const)(
    'keeps %s distinct from confirmed not-started refusal',
    async (kind) => {
      const pending = deferred();
      port.stream.mockReturnValue(pending.promise);
      await submit();
      await act(async () => {
        if (kind === 'runtime-error') pending.resolve({ status: 'error' });
        else pending.reject(new Error('transport uncertain'));
      });
      expect(input()).toHaveValue('');
      expect(useAppStore.getState().pendingAttachments).toEqual([]);
      expect(useAppStore.getState().agentMessages).toHaveLength(1);
      expect(useAppStore.getState().draftPreset).toBeNull();
      expect(useAppStore.getState().agentError ?? '').not.toContain('refused before sending');
    },
  );
  it('preserves a native-committed row if an inconsistent late refusal arrives', async () => {
    const pending = deferred();
    port.stream.mockReturnValue(pending.promise);
    await submit();
    act(() =>
      useAppStore.setState((state) => ({
        agentMessages: state.agentMessages.map((message) => ({ ...message, nativeEntryId: '85' })),
      })),
    );
    await act(async () => pending.resolve(rejected));
    expect(useAppStore.getState().agentMessages[0].nativeEntryId).toBe('85');
    expect(useAppStore.getState().pendingAttachments).toEqual([]);
    expect(useAppStore.getState().draftPreset).toBeNull();
    expect(useAppStore.getState().agentError).toBe(
      'Delivery could not be reconciled. Check this conversation before sending the same message again.',
    );
  });
});
