// Regression: an old child-round await must not mutate a replacement scope/action.
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  WorkbenchChildRoundActionReceipt,
  WorkbenchChildRoundTarget,
} from '@closure/shared-contracts';
const mock = vi.hoisted(() => ({
  target: vi.fn(),
  read: vi.fn(),
  send: vi.fn(),
  state: {} as Record<string, unknown>,
}));
vi.mock('../src/shared/api/workbench', () => ({
  readWorkbenchChildRoundTarget: mock.target,
  readWorkbenchChildRoundAction: mock.read,
  listWorkbenchMessages: async () => ({ messages: [] }),
}));
vi.mock('../src/shared/store/appStore', () => ({ useAppStore: { getState: () => mock.state } }));
import { useWorkbenchChildRound } from '../src/features/agent-panel/useWorkbenchChildRound';
import { WorkbenchChildControls } from '../src/features/agent-panel/WorkbenchChildControls';

const target: WorkbenchChildRoundTarget = {
  projectPath: '/fixture',
  leaderSessionId: 'leader',
  sessionId: 'child',
  conversationId: '1',
  requestId: 'old-request',
  answerEntryId: '2',
  answerSha256: 'a'.repeat(64),
  bindingSha256: 'b'.repeat(64),
};
function receipt(
  actionId: string,
  state: WorkbenchChildRoundActionReceipt['state'],
): WorkbenchChildRoundActionReceipt {
  return {
    actionId,
    requestId: `workbench-child-round:${actionId}`,
    state,
    children: [],
    ...(state === 'unknown' ? {} : { target }),
  };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
const mount = () =>
  renderHook(({ boundary }) => useWorkbenchChildRound('/fixture', 'leader', 'child', boundary), {
    initialProps: { boundary: 0 },
  });

describe('completed child round intent and native receipt recovery', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.resetAllMocks();
    mock.state = {
      currentProject: { path: '/fixture' },
      agentSessionId: 'leader',
      activeSessionRunning: false,
      sessionSwitching: false,
      agentViewReadonly: false,
      sendAgentMessage: mock.send,
    };
    mock.target.mockResolvedValue(target);
    mock.send.mockResolvedValue(true);
    mock.read.mockImplementation(async ({ actionId }: { actionId: string }) =>
      receipt(actionId, 'unknown'),
    );
  });
  afterEach(cleanup);

  it('uses the ordinary leader route with one stable target/action and does not turn dispatch into admission', async () => {
    const { result } = mount();
    await act(async () => {
      expect(await result.current.start('Read the final answer and check its sources')).toBe(true);
    });
    expect(mock.target).toHaveBeenCalledWith({
      projectPath: '/fixture',
      parentSessionId: 'leader',
      sessionId: 'child',
    });
    const actionId = result.current.pending!.actionId;
    expect(mock.send).toHaveBeenCalledWith(
      'Read the final answer and check its sources',
      undefined,
      { childRoundTarget: target, childRoundActionId: actionId },
    );
    expect(result.current.receipt?.state).toBe('unknown');
    expect(result.current.unresolved).toBe(true);
    await act(async () => {
      expect(await result.current.start('Do not duplicate')).toBe(false);
    });
    expect(mock.send).toHaveBeenCalledOnce();
  });

  it('retains ambiguous identity across remount and refreshes without replaying any invocation', async () => {
    mock.send.mockRejectedValue(new Error('IPC response lost'));
    const first = mount();
    await act(async () => {
      expect(await first.result.current.start('Keep this exact wording')).toBe(false);
    });
    const original = first.result.current.pending!;
    first.unmount();
    mock.read.mockImplementation(async ({ actionId }: { actionId: string }) => ({
      ...receipt(actionId, 'completed'),
      children: [
        { sessionId: 'new-child', requestId: 'new-request', memberId: 'member', state: 'bound' },
      ],
    }));
    const second = mount();
    await waitFor(() => expect(second.result.current.receipt?.state).toBe('completed'));
    expect(second.result.current.pending).toEqual(original);
    expect(second.result.current.receipt?.children[0].sessionId).toBe('new-child');
    expect(mock.send).toHaveBeenCalledOnce();
    expect(mock.target).toHaveBeenCalledOnce();
  });

  it('reports the durable action identity before dispatching the ordinary leader message', async () => {
    const prepared = vi.fn();
    mock.send.mockImplementation(async () => {
      expect(prepared).toHaveBeenCalledOnce();
      const stored = JSON.parse(
        localStorage.getItem('closure_workbench-child-round:["/fixture","leader","child"]')!,
      );
      expect(prepared).toHaveBeenCalledWith(stored.actionId);
      expect(stored.text).toBe('Associate this composer revision');
      return true;
    });
    const { result } = mount();
    await act(async () => {
      expect(await result.current.start('Associate this composer revision', prepared)).toBe(true);
    });
    expect(prepared).toHaveBeenCalledWith(result.current.pending!.actionId);
    expect(mock.send).toHaveBeenCalledOnce();
  });

  it('does not publish a prepared identity if recovery storage cannot read back the action', async () => {
    const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {});
    const prepared = vi.fn();
    const { result } = mount();
    try {
      await act(async () => {
        expect(await result.current.start('Keep this unsent', prepared)).toBe(false);
      });
      expect(prepared).not.toHaveBeenCalled();
      expect(mock.send).not.toHaveBeenCalled();
      expect(result.current.pending).toBeUndefined();
    } finally {
      write.mockRestore();
    }
  });

  it('keeps recovery blocked and only permits a genuinely new action after a completed receipt', async () => {
    mock.read.mockImplementation(async ({ actionId }: { actionId: string }) =>
      receipt(actionId, 'recovery'),
    );
    const { result, rerender } = mount();
    await act(async () => {
      await result.current.start('First');
    });
    const firstId = result.current.pending!.actionId;
    expect(result.current.unresolved).toBe(true);
    await act(async () => {
      expect(await result.current.start('Second')).toBe(false);
    });
    mock.read.mockImplementation(async ({ actionId }: { actionId: string }) =>
      receipt(actionId, 'completed'),
    );
    rerender({ boundary: 1 });
    await waitFor(() => expect(result.current.unresolved).toBe(false));
    await act(async () => {
      expect(await result.current.start('Second')).toBe(true);
    });
    expect(result.current.pending!.actionId).not.toBe(firstId);
    expect(mock.send).toHaveBeenCalledTimes(2);
  });

  it.each([
    { currentProject: { path: '/other' } },
    { agentSessionId: 'other-leader' },
    { activeSessionRunning: true },
    { sessionSwitching: true },
    { agentViewReadonly: true },
  ])('does not silently retarget a stale or unavailable leader: %j', async (change) => {
    Object.assign(mock.state, change);
    const { result } = mount();
    await act(async () => {
      expect(await result.current.start('For this exact leader only')).toBe(false);
    });
    expect(mock.send).not.toHaveBeenCalled();
    expect(result.current.failed).toBe(true);
  });

  it('fails closed if recovery storage is unavailable before dispatch', async () => {
    const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('full');
    });
    const { result } = mount();
    await act(async () => {
      expect(await result.current.start('Preserve me')).toBe(false);
    });
    expect(mock.send).not.toHaveBeenCalled();
    expect(result.current.pending).toBeUndefined();
    write.mockRestore();
  });

  it('releases a proven local pre-dispatch refusal without losing the next explicit attempt', async () => {
    mock.send.mockResolvedValue(false);
    const { result } = mount();
    await act(async () => {
      expect(await result.current.start('Not dispatched')).toBe(false);
    });
    expect(result.current.pending).toBeUndefined();
    expect(result.current.unresolved).toBe(false);
    mock.send.mockResolvedValue(true);
    await act(async () => {
      expect(await result.current.start('Explicit new attempt')).toBe(true);
    });
    expect(mock.send).toHaveBeenCalledTimes(2);
  });

  it('does not dispatch after closing during native target qualification or duplicate rapid clicks', async () => {
    const slow = deferred<WorkbenchChildRoundTarget>();
    mock.target.mockReturnValue(slow.promise);
    const { result, unmount } = mount();
    let started!: Promise<boolean>;
    await act(async () => {
      started = result.current.start('Once');
      expect(await result.current.start('Twice')).toBe(false);
    });
    unmount();
    await act(async () => {
      slow.resolve(target);
      expect(await started).toBe(false);
    });
    expect(mock.target).toHaveBeenCalledOnce();
    expect(mock.send).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'keeps scope B intact after scope A dispatch resolves late with %s',
    async (dispatched) => {
      const slow = deferred<boolean>();
      mock.send.mockReturnValueOnce(slow.promise).mockResolvedValue(true);
      const { result, rerender } = renderHook(
        ({ child }) => useWorkbenchChildRound('/fixture', 'leader', child, 0),
        { initialProps: { child: 'child' } },
      );
      let started!: Promise<boolean>;
      await act(async () => {
        started = result.current.start('Scope A');
      });
      const actionA = result.current.pending!;
      rerender({ child: 'child-b' });
      mock.target.mockResolvedValue({ ...target, sessionId: 'child-b' });
      await act(async () => {
        await result.current.start('Scope B');
      });
      const actionB = result.current.pending!;
      const calls = mock.read.mock.calls.length;
      await act(async () => {
        slow.resolve(dispatched);
        await started;
      });
      expect(result.current.pending).toEqual(actionB);
      expect(mock.read).toHaveBeenCalledTimes(calls);
      expect(
        JSON.parse(
          localStorage.getItem('closure_workbench-child-round:["/fixture","leader","child-b"]')!,
        ),
      ).toEqual(actionB);
      expect(
        JSON.parse(
          localStorage.getItem('closure_workbench-child-round:["/fixture","leader","child"]')!,
        ),
      ).toEqual(actionA);
    },
  );

  it('retains scope A intent after unmount even if its old dispatch later refuses', async () => {
    const slow = deferred<boolean>();
    mock.send.mockReturnValue(slow.promise);
    const first = mount();
    let started!: Promise<boolean>;
    await act(async () => {
      started = first.result.current.start('Reconcile after close');
    });
    const action = first.result.current.pending!;
    first.unmount();
    await act(async () => {
      slow.resolve(false);
      await started;
    });
    const second = mount();
    await waitFor(() => expect(second.result.current.pending).toEqual(action));
    expect(mock.send).toHaveBeenCalledOnce();
  });

  it('ignores an old refresh rejection after a completed action is replaced in the same scope', async () => {
    mock.read.mockImplementation(async ({ actionId }: { actionId: string }) =>
      receipt(actionId, 'completed'),
    );
    const { result } = mount();
    await act(async () => {
      await result.current.start('First action');
    });
    let reject!: (reason: Error) => void;
    mock.read.mockReturnValueOnce(
      new Promise((_, fail) => {
        reject = fail;
      }),
    );
    let reading!: Promise<void>;
    await act(async () => {
      reading = result.current.refresh();
    });
    await act(async () => {
      await result.current.start('Replacement action');
    });
    const replacement = result.current.pending!;
    await act(async () => {
      reject(new Error('old request failed'));
      await reading;
    });
    expect(result.current.pending).toEqual(replacement);
    expect(result.current.failed).toBe(false);
    await act(async () => {
      await result.current.refresh();
    });
    expect(result.current.receipt?.actionId).toBe(replacement.actionId);
  });

  it('does not use an A to B to A revisit to revive the first dispatch continuation', async () => {
    const slow = deferred<boolean>();
    mock.send.mockReturnValue(slow.promise);
    const { result, rerender } = renderHook(
      ({ child }) => useWorkbenchChildRound('/fixture', 'leader', child, 0),
      { initialProps: { child: 'child' } },
    );
    let started!: Promise<boolean>;
    await act(async () => {
      started = result.current.start('Retained A');
    });
    const original = result.current.pending!;
    rerender({ child: 'child-b' });
    rerender({ child: 'child' });
    await waitFor(() => expect(result.current.receipt?.state).toBe('unknown'));
    const reads = mock.read.mock.calls.length;
    await act(async () => {
      slow.resolve(false);
      expect(await started).toBe(false);
    });
    expect(result.current.pending).toEqual(original);
    expect(result.current.failed).toBe(false);
    expect(mock.read).toHaveBeenCalledTimes(reads);
    expect(mock.send).toHaveBeenCalledOnce();
  });

  it('clears earlier admitted facts on read failure and rejects a different cutoff receipt', async () => {
    mock.read.mockImplementation(async ({ actionId }: { actionId: string }) =>
      receipt(actionId, 'recorded'),
    );
    const { result } = mount();
    await act(async () => {
      await result.current.start('Check');
    });
    expect(result.current.receipt?.state).toBe('recorded');
    mock.read.mockRejectedValue(new Error('disconnected'));
    await act(async () => {
      await result.current.refresh();
    });
    expect(result.current.receipt).toBeUndefined();
    expect(result.current.failed).toBe(true);
    mock.read.mockImplementation(async ({ actionId }: { actionId: string }) => ({
      ...receipt(actionId, 'completed'),
      target: { ...target, answerEntryId: '3' },
    }));
    await act(async () => {
      await result.current.refresh();
    });
    expect(result.current.receipt).toBeUndefined();
    expect(result.current.unresolved).toBe(true);
    expect(mock.send).toHaveBeenCalledOnce();
  });

  it('keeps the original completed task inert and clears text only after a real recorded receipt', async () => {
    const select = vi.fn();
    const buffers = new Map<string, string>();
    const props = {
      projectPath: '/fixture',
      parentSessionId: 'nearest-parent',
      leaderSessionId: 'leader',
      sessionId: 'child',
      locale: 'en-US',
      running: false,
      buffers,
      onSelectRound: select,
    };
    const { rerender } = render(<WorkbenchChildControls {...props} boundaryHint={0} />);
    const input = screen.getByRole('textbox', { name: 'Instructions for this subagent' });
    expect(screen.getByRole('button', { name: 'Stop this subagent' })).toBeDisabled();
    fireEvent.change(input, { target: { value: 'A new readonly round' } });
    fireEvent.click(screen.getByRole('button', { name: 'Start a new round' }));
    await waitFor(() => expect(mock.send).toHaveBeenCalledOnce());
    expect(input).toHaveValue('A new readonly round');
    await screen.findByText(/Admission is unconfirmed/);
    expect(screen.getByRole('button', { name: 'Start a new round' })).toBeDisabled();
    mock.read.mockImplementation(async ({ actionId }: { actionId: string }) => ({
      ...receipt(actionId, 'recorded'),
      children: [
        { sessionId: 'new-child', requestId: 'new-request', memberId: 'member', state: 'bound' },
      ],
    }));
    rerender(<WorkbenchChildControls {...props} boundaryHint={1} />);
    await waitFor(() => expect(input).toHaveValue(''));
    fireEvent.click(screen.getByRole('button', { name: 'View new task' }));
    expect(select).toHaveBeenCalledWith('new-child');
    expect(mock.send).toHaveBeenCalledOnce();
  });

  it('preserves a later edit when the native receipt arrives and ignores composing Enter', async () => {
    const props = {
      projectPath: '/fixture',
      parentSessionId: 'leader',
      sessionId: 'child',
      locale: 'en-US',
      running: false,
      buffers: new Map<string, string>(),
    };
    const { rerender } = render(<WorkbenchChildControls {...props} boundaryHint={0} />);
    const input = screen.getByRole('textbox', { name: 'Instructions for this subagent' });
    fireEvent.change(input, { target: { value: 'Original' } });
    fireEvent.compositionStart(input);
    fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 });
    expect(mock.target).not.toHaveBeenCalled();
    fireEvent.compositionEnd(input);
    fireEvent.click(screen.getByRole('button', { name: 'Start a new round' }));
    await screen.findByText(/Admission is unconfirmed/);
    fireEvent.change(input, { target: { value: 'Later unsent wording' } });
    mock.read.mockImplementation(async ({ actionId }: { actionId: string }) =>
      receipt(actionId, 'recorded'),
    );
    rerender(<WorkbenchChildControls {...props} boundaryHint={1} />);
    await screen.findByText(/Your request is recorded/);
    expect(input).toHaveValue('Later unsent wording');
    expect(mock.send).toHaveBeenCalledOnce();
  });

  it.each([
    {
      edited: false,
      state: 'recorded' as const,
      outcome: 'clears its unchanged submitted revision',
    },
    {
      edited: true,
      state: 'recorded' as const,
      outcome: 'preserves a later same-text revision on admission',
    },
    {
      edited: true,
      state: 'completed' as const,
      outcome: 'preserves a later same-text revision on completion',
    },
  ])('$outcome after switching away and remounting', async ({ edited, state }) => {
    const buffers = new Map<string, string>();
    const props = {
      projectPath: '/fixture',
      parentSessionId: 'leader',
      locale: 'en-US',
      running: false,
      buffers,
      boundaryHint: 0,
    };
    const { rerender } = render(
      <WorkbenchChildControls key="child" {...props} sessionId="child" />,
    );
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Same wording' } });
    fireEvent.click(screen.getByRole('button', { name: 'Start a new round' }));
    await screen.findByText(/Admission is unconfirmed/);
    const actionId = mock.send.mock.calls[0][2].childRoundActionId as string;
    rerender(<WorkbenchChildControls key="other-child" {...props} sessionId="other-child" />);
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Other child draft' } });
    const pendingReceipt = deferred<WorkbenchChildRoundActionReceipt>();
    mock.read.mockReturnValueOnce(pendingReceipt.promise);
    rerender(<WorkbenchChildControls key="child" {...props} sessionId="child" />);
    const input = screen.getByRole('textbox');
    expect(input).toHaveValue('Same wording');
    if (edited) {
      fireEvent.change(input, { target: { value: 'A later revision' } });
      fireEvent.change(input, { target: { value: 'Same wording' } });
    }
    await act(async () => {
      pendingReceipt.resolve(receipt(actionId, state));
    });
    expect(input).toHaveValue(edited ? 'Same wording' : '');
    expect(buffers.get('["/fixture","leader","child"]')).toBe(edited ? 'Same wording' : '');
    expect(buffers.get('["/fixture","leader","other-child"]')).toBe('Other child draft');
    expect(mock.target).toHaveBeenCalledOnce();
    expect(mock.send).toHaveBeenCalledOnce();
  });

  it('preserves restored same-text buffers without an original composer submission identity', async () => {
    const props = {
      projectPath: '/fixture',
      parentSessionId: 'leader',
      sessionId: 'child',
      locale: 'en-US',
      running: false,
      boundaryHint: 0,
    };
    const buffers = new Map<string, string>();
    const first = render(<WorkbenchChildControls {...props} buffers={buffers} />);
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Restored wording' } });
    fireEvent.click(screen.getByRole('button', { name: 'Start a new round' }));
    await screen.findByText(/Admission is unconfirmed/);
    first.unmount();
    mock.read.mockImplementation(async ({ actionId }: { actionId: string }) =>
      receipt(actionId, 'recorded'),
    );
    const restoredBuffers = new Map(buffers);
    render(<WorkbenchChildControls {...props} buffers={restoredBuffers} />);
    await screen.findByText(/Your request is recorded/);
    expect(screen.getByRole('textbox')).toHaveValue('Restored wording');
    expect(restoredBuffers.get('["/fixture","leader","child"]')).toBe('Restored wording');
    expect(mock.send).toHaveBeenCalledOnce();
  });

  it('clears the original composer only for its exact action receipt', async () => {
    const props = {
      projectPath: '/fixture',
      parentSessionId: 'leader',
      sessionId: 'child',
      locale: 'en-US',
      running: false,
      buffers: new Map<string, string>(),
    };
    const { rerender } = render(<WorkbenchChildControls {...props} boundaryHint={0} />);
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Exact action only' } });
    fireEvent.click(screen.getByRole('button', { name: 'Start a new round' }));
    await screen.findByText(/Admission is unconfirmed/);
    mock.read.mockResolvedValue(receipt('another-action', 'recorded'));
    rerender(<WorkbenchChildControls {...props} boundaryHint={1} />);
    await screen.findByText(/Your request is recorded/);
    expect(screen.getByRole('textbox')).toHaveValue('Exact action only');
    mock.read.mockImplementation(async ({ actionId }: { actionId: string }) =>
      receipt(actionId, 'recorded'),
    );
    rerender(<WorkbenchChildControls {...props} boundaryHint={2} />);
    await waitFor(() => expect(screen.getByRole('textbox')).toHaveValue(''));
    expect(mock.send).toHaveBeenCalledOnce();
  });

  it('does not imply a new child exists when the leader finishes with no bound child', async () => {
    mock.read.mockImplementation(async ({ actionId }: { actionId: string }) =>
      receipt(actionId, 'completed'),
    );
    render(
      <WorkbenchChildControls
        projectPath="/fixture"
        parentSessionId="leader"
        sessionId="child"
        locale="en-US"
        running={false}
        buffers={new Map()}
        boundaryHint={0}
      />,
    );
    fireEvent.change(screen.getByRole('textbox', { name: 'Instructions for this subagent' }), {
      target: { value: 'Check' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Start a new round' }));
    await screen.findByText(
      'The main conversation finished without a verified new child task. Check its reply for the outcome.',
    );
    expect(screen.queryByRole('button', { name: 'View new task' })).not.toBeInTheDocument();
  });
});
