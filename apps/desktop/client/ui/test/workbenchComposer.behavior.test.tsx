import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const port = vi.hoisted(() => ({ target: vi.fn(), send: vi.fn(), read: vi.fn(), cancel: vi.fn() }));
vi.mock('../src/shared/api/workbench', () => ({
  readWorkbenchTarget: port.target,
  sendWorkbenchMessage: port.send,
  readWorkbenchMessage: port.read,
  cancelWorkbenchMessage: port.cancel,
  listWorkbenchMessages: async () => ({ messages: [] }),
}));
import { AgentInput } from '../src/features/agent-panel/AgentInput';
import { useAppStore } from '../src/shared/store/appStore';

const target = {
  operation: {
    projectPath: 'I:/echo/project',
    sessionId: 'session-1',
    originalRequestId: 'request-1',
  },
  conversationId: '1',
  taskId: '2',
  attemptId: 'attempt-1',
  inputRevision: 1,
};
const ordinarySend = vi.fn(async () => true);
const cancel = vi.fn();
function seed(attachments: unknown[] = []) {
  useAppStore.getState().resetAgentForProjectSwitch();
  // Project subscription performs its own synchronous reset before session seed.
  useAppStore.setState({
    currentProject: {
      projectId: 'p1',
      name: 'Cold City',
      path: target.operation.projectPath,
      type: 'novel',
    },
  } as never);
  useAppStore.setState({
    resolvedLocale: 'en-US',
    agentSessionId: 'session-1',
    activeSessionRunning: true,
    sessionSwitching: false,
    agentRunStates: {},
    agentError: null,
    agentMessages: [],
    novelChapters: [],
    openFiles: [],
    pendingAttachments: attachments,
    attachmentUploadStates: {},
    pendingToolConfirmBySession: {},
    pendingPassageResolveBySession: {},
    pendingQuestionsBySession: {},
    agentViewReadonly: false,
    sendAgentMessage: ordinarySend,
    cancelAgent: cancel,
  } as never);
}

describe('active workbench composer', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    localStorage.clear();
    port.target.mockResolvedValue(target);
    port.send.mockImplementation(async (input) => ({
      id: input.id,
      target: input.target,
      submissionId: '3',
      state: 'queued',
      parentNotification: 'not-required',
    }));
    ordinarySend.mockResolvedValue(true);
  });
  afterEach(cleanup);

  it('sends through the boundary queue while keeping Stop separate and the ordinary turn untouched', async () => {
    seed();
    render(<AgentInput />);
    const input = screen.getByPlaceholderText('Add instructions for the next action boundary…');
    expect(input).not.toBeDisabled();
    fireEvent.change(input, { target: { value: 'After this action, add a clue.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send supplement' }));
    await waitFor(() => expect(port.send).toHaveBeenCalledOnce());
    await waitFor(() => expect(input).toHaveValue(''));
    expect(screen.getByText('Queued until the current action finishes')).toBeInTheDocument();
    expect(ordinarySend).not.toHaveBeenCalled();
    expect(cancel).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('retains failed supplemental input and does not silently start a successor task', async () => {
    port.target.mockResolvedValue(undefined);
    (window as unknown as { closureDesktop?: unknown }).closureDesktop = {
      agent: {
        getAgentSession: vi.fn(async () => ({
          id: 'session-1',
          projectPath: target.operation.projectPath,
          status: 'running',
          messages: [],
        })),
      },
    };
    seed();
    render(<AgentInput />);
    const input = screen.getByPlaceholderText('Add instructions for the next action boundary…');
    fireEvent.change(input, { target: { value: 'Keep my instruction' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send supplement' }));
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent(
        'The active turn has already ended. Your draft is preserved—sync state to send it as a new message.',
      ),
    );
    expect(input).toHaveValue('Keep my instruction');
    expect(port.send).not.toHaveBeenCalled();
    expect(ordinarySend).not.toHaveBeenCalled();
    expect(cancel).not.toHaveBeenCalled();
  });

  it('keeps attached references instead of dropping them into the text-only supplement carrier', () => {
    seed([{ type: 'chapter', id: 'chapter-1', label: 'Chapter one' }]);
    render(<AgentInput />);
    fireEvent.change(
      screen.getByPlaceholderText('Add instructions for the next action boundary…'),
      { target: { value: 'Use this chapter' } },
    );
    expect(screen.getByRole('button', { name: 'Send supplement' })).toBeDisabled();
    expect(screen.getByText('Chapter one')).toBeInTheDocument();
    expect(useAppStore.getState().pendingAttachments).toHaveLength(1);
    expect(port.send).not.toHaveBeenCalled();
  });
});
