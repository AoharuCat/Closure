// Regression: late confirmed supplement clears only its original composer revision across remount.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkbenchMessageTarget } from '@closure/shared-contracts';
const port = vi.hoisted(() => ({
  target: vi.fn(),
  send: vi.fn(),
  read: vi.fn(),
  control: vi.fn(),
  cancel: vi.fn(),
}));
vi.mock('../src/shared/api/workbench', () => ({
  readWorkbenchTarget: port.target,
  sendWorkbenchMessage: port.send,
  readWorkbenchMessage: port.read,
  controlWorkbenchTask: port.control,
  cancelWorkbenchMessage: port.cancel,
  listWorkbenchMessages: async () => ({ messages: [] }),
}));
vi.mock('../src/shared/store/appStore', () => {
  const state = { resolvedLocale: 'en-US' };
  const useAppStore = Object.assign(
    (selector?: (s: typeof state) => unknown) => (selector ? selector(state) : state),
    { getState: () => state },
  );
  return { useAppStore };
});
import { WorkbenchChildControls } from '../src/features/agent-panel/WorkbenchChildControls';

const target: WorkbenchMessageTarget = {
  operation: { projectPath: '/fixture', sessionId: 'child-a', originalRequestId: 'request-a' },
  parentSessionId: 'parent-a',
  conversationId: '1',
  taskId: '2',
  attemptId: 'attempt-a',
  inputRevision: 1,
};
function mount(buffers = new Map<string, string>()) {
  return {
    buffers,
    ...render(
      <WorkbenchChildControls
        projectPath="/fixture"
        parentSessionId="parent-a"
        sessionId="child-a"
        locale="en-US"
        running
        boundaryHint={0}
        buffers={buffers}
      />,
    ),
  };
}

describe('selected native subagent controls', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.resetAllMocks();
    port.target.mockResolvedValue(target);
    port.send.mockImplementation(async (input) => ({
      id: input.id,
      target: input.target,
      submissionId: '3',
      state: 'queued',
      parentNotification: 'recorded',
    }));
    port.control.mockResolvedValue({ target, status: 'requested' });
  });
  afterEach(cleanup);

  it('sends text to the exact native child and preserves the separate Stop action', async () => {
    mount();
    const input = screen.getByRole('textbox', { name: 'Instructions for this subagent' });
    fireEvent.change(input, { target: { value: 'Keep the blue scarf' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send supplement' }));
    await waitFor(() => expect(port.send).toHaveBeenCalledOnce());
    expect(port.send.mock.calls[0][0]).toEqual({
      id: expect.any(String),
      target,
      text: 'Keep the blue scarf',
    });
    await waitFor(() => expect(input).toHaveValue(''));
    expect(screen.getByRole('button', { name: 'Stop this subagent' })).toBeEnabled();
    expect(port.control).not.toHaveBeenCalled();
  });

  it('refuses a child whose actual native parent changed and retains the unsent text', async () => {
    port.target.mockResolvedValue({ ...target, parentSessionId: 'parent-b' });
    mount();
    const input = screen.getByRole('textbox', { name: 'Instructions for this subagent' });
    fireEvent.change(input, { target: { value: 'Only for parent A' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send supplement' }));
    await screen.findByRole('alert');
    expect(input).toHaveValue('Only for parent A');
    expect(port.send).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Stop this subagent' }));
    await screen.findByText(/stop request could not be confirmed/i);
    expect(port.control).not.toHaveBeenCalled();
  });

  it('clears a submitted buffer after closing and does not resend it on return', async () => {
    let resolve!: (value: unknown) => void;
    port.send.mockReturnValue(
      new Promise((done) => {
        resolve = done;
      }),
    );
    const first = mount();
    const key = JSON.stringify(['/fixture', 'parent-a', 'child-a']);
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Submitted once' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send supplement' }));
    await waitFor(() => expect(port.send).toHaveBeenCalledOnce());
    const input = port.send.mock.calls[0][0];
    first.unmount();
    await act(async () => {
      resolve({
        id: input.id,
        target,
        submissionId: '3',
        state: 'queued',
        parentNotification: 'recorded',
      });
    });
    expect(first.buffers.get(key)).toBe('');
    mount(first.buffers);
    expect(screen.getByRole('textbox')).toHaveValue('');
    expect(port.send).toHaveBeenCalledOnce();
  });

  it('preserves a later same-text composer revision when an old mounted send settles', async () => {
    let resolve!: (value: unknown) => void;
    port.send.mockReturnValue(
      new Promise((done) => {
        resolve = done;
      }),
    );
    const first = mount();
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Same words' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send supplement' }));
    await waitFor(() => expect(port.send).toHaveBeenCalledOnce());
    const input = port.send.mock.calls[0][0];
    first.unmount();
    port.read.mockRejectedValue(new Error('not yet readable'));
    mount(first.buffers);
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Intermediate edit' } });
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Same words' } });
    await act(async () => {
      resolve({
        id: input.id,
        target,
        submissionId: '3',
        state: 'queued',
        parentNotification: 'recorded',
      });
    });
    expect(screen.getByRole('textbox')).toHaveValue('Same words');
    expect(first.buffers.get(JSON.stringify(['/fixture', 'parent-a', 'child-a']))).toBe(
      'Same words',
    );
  });

  it('records a scoped Stop request without claiming the current call has already stopped', async () => {
    mount();
    fireEvent.click(screen.getByRole('button', { name: 'Stop this subagent' }));
    await screen.findByText('Stop requested. Waiting for the current call to finish.');
    expect(port.control).toHaveBeenCalledWith({ target, command: 'stop' });
    expect(port.send).not.toHaveBeenCalled();
  });

  it('does not clear a different submission when an already-reconciled original send finally returns', async () => {
    let resolveFirst!: (value: unknown) => void;
    let resolveSecond!: (value: unknown) => void;
    port.send
      .mockReturnValueOnce(
        new Promise((done) => {
          resolveFirst = done;
        }),
      )
      .mockReturnValueOnce(
        new Promise((done) => {
          resolveSecond = done;
        }),
      );
    const first = mount();
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Original submission' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send supplement' }));
    await waitFor(() => expect(port.send).toHaveBeenCalledOnce());
    const inputA = port.send.mock.calls[0][0];
    first.unmount();
    port.read.mockImplementation(async (input) => ({
      id: input.id,
      target,
      submissionId: '3',
      state: 'queued',
      parentNotification: 'recorded',
    }));
    mount(first.buffers);
    await waitFor(() => expect(screen.getByRole('textbox')).toHaveValue(''));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'New unsent revision' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send supplement' }));
    await waitFor(() => expect(port.send).toHaveBeenCalledTimes(2));
    const inputB = port.send.mock.calls[1][0];
    await act(async () => {
      resolveFirst({
        id: inputA.id,
        target,
        submissionId: '3',
        state: 'queued',
        parentNotification: 'recorded',
      });
    });
    expect(screen.getByRole('textbox')).toHaveValue('New unsent revision');
    await act(async () => {
      resolveSecond({
        id: inputB.id,
        target,
        submissionId: '4',
        state: 'queued',
        parentNotification: 'recorded',
      });
    });
    expect(screen.getByRole('textbox')).toHaveValue('');
  });

  it('reconciles a hidden child buffer without clearing the selected sibling composer', async () => {
    let resolve!: (value: unknown) => void;
    port.send.mockReturnValue(
      new Promise((done) => {
        resolve = done;
      }),
    );
    const first = mount();
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'For A only' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send supplement' }));
    await waitFor(() => expect(port.send).toHaveBeenCalledOnce());
    const input = port.send.mock.calls[0][0];
    first.unmount();
    const other = render(
      <WorkbenchChildControls
        projectPath="/fixture"
        parentSessionId="parent-a"
        sessionId="child-b"
        locale="en-US"
        running
        boundaryHint={0}
        buffers={first.buffers}
      />,
    );
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Unsent B wording' } });
    await act(async () => {
      resolve({
        id: input.id,
        target,
        submissionId: '3',
        state: 'queued',
        parentNotification: 'recorded',
      });
    });
    expect(screen.getByRole('textbox')).toHaveValue('Unsent B wording');
    other.unmount();
    mount(first.buffers);
    expect(screen.getByRole('textbox')).toHaveValue('');
    expect(port.send).toHaveBeenCalledOnce();
  });

  it('retains unsent child input across remount and abandons a late Stop qualification after close', async () => {
    let resolve!: (value: WorkbenchMessageTarget) => void;
    port.target.mockReturnValue(
      new Promise<WorkbenchMessageTarget>((done) => {
        resolve = done;
      }),
    );
    const first = mount();
    fireEvent.change(screen.getByRole('textbox', { name: 'Instructions for this subagent' }), {
      target: { value: 'A local unsent instruction' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Stop this subagent' }));
    first.unmount();
    await act(async () => {
      resolve(target);
    });
    expect(port.control).not.toHaveBeenCalled();
    mount(first.buffers);
    expect(screen.getByRole('textbox', { name: 'Instructions for this subagent' })).toHaveValue(
      'A local unsent instruction',
    );
  });
});
