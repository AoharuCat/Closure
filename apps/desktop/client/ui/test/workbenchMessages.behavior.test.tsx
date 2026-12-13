// Regression: native history/send races, retained ambiguous input and gapped cursor coverage.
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
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { WorkbenchMessageReceipts } from '../src/features/agent-panel/WorkbenchMessageReceipts';
import type {
  WorkbenchMessageInput,
  WorkbenchMessageReceipt,
  WorkbenchMessageTarget,
} from '@closure/shared-contracts';
const port = vi.hoisted(() => ({
  target: vi.fn(),
  send: vi.fn(),
  read: vi.fn(),
  list: vi.fn(),
  cancel: vi.fn(),
}));
vi.mock('../src/shared/api/workbench', () => ({
  readWorkbenchTarget: port.target,
  sendWorkbenchMessage: port.send,
  readWorkbenchMessage: port.read,
  listWorkbenchMessages: port.list,
  cancelWorkbenchMessage: port.cancel,
}));
import { useWorkbenchMessages } from '../src/features/agent-panel/useWorkbenchMessages';

const target: WorkbenchMessageTarget = {
  operation: { projectPath: '/fixture', sessionId: 'session-a', originalRequestId: 'request-a' },
  conversationId: '1',
  taskId: '2',
  attemptId: 'attempt-a',
  inputRevision: 1,
};
const receipt = (
  input: WorkbenchMessageInput,
  state: WorkbenchMessageReceipt['state'] = 'queued',
): WorkbenchMessageReceipt => ({
  id: input.id,
  target: input.target,
  submissionId: '3',
  state,
  parentNotification: 'not-required',
  ...(['admitted', 'responded'].includes(state)
    ? { entryId: '4', admittedTaskId: '5', admittedAttemptId: 'attempt-b' }
    : {}),
  ...(state === 'responded' ? { answerEntryId: '6' } : {}),
});
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('workbench supplements at a native action boundary', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.resetAllMocks();
    port.list.mockResolvedValue({ messages: [] });
    port.target.mockResolvedValue(target);
    port.send.mockImplementation(async (input) => receipt(input));
  });
  afterEach(cleanup);

  it('qualifies the real target and keeps queued distinct from admitted until a boundary read', async () => {
    const { result, rerender } = renderHook(
      ({ boundary }) => useWorkbenchMessages('/fixture', 'session-a', boundary, true),
      { initialProps: { boundary: 0 } },
    );
    await act(async () => {
      expect(await result.current.send('  Add a clue  ')).toBe(true);
    });
    expect(port.target).toHaveBeenCalledWith({ projectPath: '/fixture', sessionId: 'session-a' });
    const input = port.send.mock.calls[0][0] as WorkbenchMessageInput;
    expect(input).toEqual({ id: expect.any(String), text: 'Add a clue', target });
    expect(result.current.items[0].receipt?.state).toBe('queued');
    expect(port.read).not.toHaveBeenCalled();
    port.read.mockResolvedValue(receipt(input, 'admitted'));
    rerender({ boundary: 1 });
    await waitFor(() => expect(result.current.items[0].receipt?.state).toBe('admitted'));
    expect(port.send).toHaveBeenCalledOnce();
    expect(port.read).toHaveBeenCalledWith(input);
  });

  it('prevents duplicate clicks while target qualification is still pending', async () => {
    const pending = deferred<WorkbenchMessageTarget>();
    port.target.mockReturnValue(pending.promise);
    const { result } = renderHook(() => useWorkbenchMessages('/fixture', 'session-a', 0, true));
    let sent!: Promise<boolean>;
    await act(async () => {
      sent = result.current.send('Only once');
      expect(await result.current.send('Only once')).toBe(false);
    });
    expect(port.target).toHaveBeenCalledOnce();
    await act(async () => {
      pending.resolve(target);
      await sent;
    });
    expect(port.send).toHaveBeenCalledOnce();
    expect(result.current.busy).toBe(false);
  });

  it('does not convert a vanished active target into a new ordinary task', async () => {
    port.target.mockResolvedValue(undefined);
    const { result } = renderHook(() => useWorkbenchMessages('/fixture', 'session-a', 0, true));
    await act(async () => {
      expect(await result.current.send('Keep this input')).toBe(false);
    });
    expect(result.current.error).toBe(true);
    expect(port.send).not.toHaveBeenCalled();
    expect(result.current.items).toEqual([]);
  });

  it('does not send to a stale conversation after a slow target read', async () => {
    const pending = deferred<WorkbenchMessageTarget>();
    port.target.mockReturnValue(pending.promise);
    const { result, rerender } = renderHook(
      ({ sid }) => useWorkbenchMessages('/fixture', sid, 0, true),
      { initialProps: { sid: 'session-a' } },
    );
    let sent!: Promise<boolean>;
    await act(async () => {
      sent = result.current.send('For a only');
    });
    rerender({ sid: 'session-b' });
    await act(async () => {
      pending.resolve(target);
      expect(await sent).toBe(false);
    });
    expect(port.send).not.toHaveBeenCalled();
    expect(result.current.items).toEqual([]);
  });

  it('reconciles a possibly committed send using the exact original input instead of enqueueing twice', async () => {
    port.send.mockRejectedValue(new Error('lost IPC response'));
    port.read.mockImplementation(async (input) => receipt(input, 'responded'));
    const { result } = renderHook(() => useWorkbenchMessages('/fixture', 'session-a', 0, true));
    await act(async () => {
      expect(await result.current.send('Do not duplicate')).toBe(true);
    });
    expect(port.send).toHaveBeenCalledOnce();
    expect(port.read).toHaveBeenCalledWith(port.send.mock.calls[0][0]);
    expect(result.current.items[0].receipt?.state).toBe('responded');
  });

  it('retains an unconfirmed original id, refuses foreign receipts, and recovers by reading', async () => {
    port.send.mockRejectedValue(new Error('unknown outcome'));
    port.read.mockImplementation(async (input) => ({ ...receipt(input), id: 'foreign-id' }));
    const { result } = renderHook(() => useWorkbenchMessages('/fixture', 'session-a', 0, true));
    await act(async () => {
      expect(await result.current.send('Retain me')).toBe(false);
    });
    const input = port.send.mock.calls[0][0] as WorkbenchMessageInput;
    expect(result.current.items[0]).toEqual({ input, unconfirmed: true });
    await act(async () => {
      expect(await result.current.send('Retain me')).toBe(false);
    });
    expect(port.send).toHaveBeenCalledOnce();
    port.read.mockResolvedValue(receipt(input, 'admitted'));
    await act(async () => {
      await result.current.refresh();
    });
    expect(result.current.items[0].unconfirmed).toBe(false);
    expect(result.current.items[0].receipt?.state).toBe('admitted');
    expect(result.current.error).toBe(false);
    expect(port.send).toHaveBeenCalledOnce();
  });

  it('keeps parent synchronization recovery independent of model response', async () => {
    port.send.mockImplementation(async (input) => ({
      ...receipt(input, 'responded'),
      parentNotification: 'recovery',
    }));
    const { result } = renderHook(() => useWorkbenchMessages('/fixture', 'session-a', 0, true));
    await act(async () => {
      expect(await result.current.send('Tell the child')).toBe(false);
    });
    expect(result.current.items[0].receipt?.state).toBe('responded');
    await act(async () => {
      expect(await result.current.send('Tell the child')).toBe(false);
    });
    expect(port.send).toHaveBeenCalledOnce();
  });

  it('rehydrates exact native messages after a remount without submitting again', async () => {
    const input = { id: 'retained-message', text: 'A persisted supplement', target };
    port.list.mockResolvedValue({
      messages: [{ input, intakeEntryId: '10', receipt: receipt(input, 'responded') }],
    });
    const first = renderHook(() => useWorkbenchMessages('/fixture', 'session-a', 0, false));
    await waitFor(() => expect(first.result.current.items[0]?.input).toEqual(input));
    first.unmount();
    const second = renderHook(() => useWorkbenchMessages('/fixture', 'session-a', 0, false));
    await waitFor(() => expect(second.result.current.items[0]?.receipt?.state).toBe('responded'));
    expect(port.send).not.toHaveBeenCalled();
    expect(port.target).not.toHaveBeenCalled();
  });

  it('shows retained intake without inventing a native submission after recovery', async () => {
    const input = { id: 'crash-intake', text: 'Retained before submission', target };
    port.list.mockResolvedValue({
      messages: [{ input, intakeEntryId: '10', recoveryReason: 'submission not recorded' }],
    });
    port.read.mockRejectedValue(new Error('workbench-message-not-found'));
    const { result } = renderHook(() => useWorkbenchMessages('/fixture', 'session-a', 0, false));
    await waitFor(() =>
      expect(result.current.items[0]?.recoveryReason).toBe('submission not recorded'),
    );
    expect(result.current.items[0].receipt).toBeUndefined();
    await act(async () => {
      expect(await result.current.send(input.text)).toBe(false);
    });
    expect(port.send).not.toHaveBeenCalled();
  });

  it('loads older native pages in chronological order without another queue', async () => {
    const newer = { id: 'newer', text: 'Newer', target };
    const older = { id: 'older', text: 'Older', target };
    port.list
      .mockResolvedValueOnce({
        messages: [{ input: newer, intakeEntryId: '20', receipt: receipt(newer, 'responded') }],
        nextBeforeEntryId: '20',
      })
      .mockResolvedValueOnce({
        messages: [{ input: older, intakeEntryId: '10', receipt: receipt(older, 'responded') }],
      });
    const { result } = renderHook(() => useWorkbenchMessages('/fixture', 'session-a', 0, false));
    await waitFor(() => expect(result.current.hasMore).toBe(true));
    await act(async () => {
      await result.current.loadMore();
    });
    expect(port.list).toHaveBeenLastCalledWith({
      projectPath: '/fixture',
      sessionId: 'session-a',
      limit: 25,
      beforeEntryId: '20',
    });
    expect(result.current.items.map((item) => item.input.id)).toEqual(['older', 'newer']);
    expect(result.current.hasMore).toBe(false);
    expect(port.send).not.toHaveBeenCalled();
  });

  it('discards a history request after switching conversations', async () => {
    const pending = deferred<{
      messages: {
        input: WorkbenchMessageInput;
        intakeEntryId: string;
        receipt: WorkbenchMessageReceipt;
      }[];
    }>();
    port.list.mockReturnValueOnce(pending.promise).mockResolvedValue({ messages: [] });
    const { result, rerender } = renderHook(
      ({ sid }) => useWorkbenchMessages('/fixture', sid, 0, false),
      { initialProps: { sid: 'session-a' } },
    );
    rerender({ sid: 'session-b' });
    const input = { id: 'old-owner', text: 'Session A only', target };
    await act(async () => {
      pending.resolve({
        messages: [{ input, intakeEntryId: '10', receipt: receipt(input, 'responded') }],
      });
    });
    expect(result.current.items).toEqual([]);
    expect(result.current.historyError).toBe(false);
  });

  it('refuses a different submission id on refresh and retains the original receipt', async () => {
    const { result } = renderHook(() => useWorkbenchMessages('/fixture', 'session-a', 0, true));
    await act(async () => {
      expect(await result.current.send('Same native submission')).toBe(true);
    });
    const input = port.send.mock.calls[0][0] as WorkbenchMessageInput;
    port.read.mockResolvedValue({ ...receipt(input, 'responded'), submissionId: '999' });
    await act(async () => {
      await result.current.refresh();
    });
    expect(result.current.items[0].receipt?.submissionId).toBe('3');
    expect(result.current.items[0].unconfirmed).toBe(true);
    expect(port.send).toHaveBeenCalledOnce();
  });

  it('upserts history that arrives during send and keeps its newer native receipt after a queued ACK', async () => {
    const history = deferred<{
      messages: {
        input: WorkbenchMessageInput;
        intakeEntryId: string;
        receipt: WorkbenchMessageReceipt;
      }[];
    }>();
    const ack = deferred<WorkbenchMessageReceipt>();
    port.list.mockReturnValueOnce(history.promise);
    port.send.mockReturnValue(ack.promise);
    const { result } = renderHook(() => useWorkbenchMessages('/fixture', 'session-a', 0, true));
    let sent!: Promise<boolean>;
    await act(async () => {
      sent = result.current.send('One original input');
    });
    const input = port.send.mock.calls[0][0] as WorkbenchMessageInput;
    port.read.mockResolvedValue(receipt(input, 'responded'));
    await act(async () => {
      history.resolve({
        messages: [{ input, intakeEntryId: '71', receipt: receipt(input, 'responded') }],
      });
    });
    await act(async () => {
      ack.resolve(receipt(input));
      expect(await sent).toBe(true);
    });
    expect(result.current.items).toHaveLength(1);
    expect(result.current.items[0]).toMatchObject({
      input,
      intakeEntryId: '71',
      receipt: { state: 'responded' },
    });
  });

  it('rejects a history identity mismatch while the exact original send is pending', async () => {
    const ack = deferred<WorkbenchMessageReceipt>();
    port.send.mockReturnValue(ack.promise);
    const { result } = renderHook(() => useWorkbenchMessages('/fixture', 'session-a', 0, true));
    await waitFor(() => expect(result.current.historyBusy).toBe(false));
    let sent!: Promise<boolean>;
    await act(async () => {
      sent = result.current.send('Original words');
    });
    const input = port.send.mock.calls[0][0] as WorkbenchMessageInput;
    port.list.mockResolvedValue({
      messages: [{ input: { ...input, text: 'Different words' }, intakeEntryId: '71' }],
    });
    port.read.mockRejectedValue(new Error('not yet readable'));
    await act(async () => {
      await result.current.refresh();
    });
    expect(result.current.historyError).toBe(true);
    await act(async () => {
      ack.resolve(receipt(input));
      await sent;
    });
    expect(result.current.items).toHaveLength(1);
    expect(result.current.items[0].input).toEqual(input);
  });

  it('fills gapped refresh intervals after more than one page and a refresh requested during older loading', async () => {
    const row = (id: number) => {
      const input = { id: `input-${id}`, text: `Text ${id}`, target };
      return { input, intakeEntryId: String(id * 7 + 3), receipt: receipt(input, 'responded') };
    };
    let newest = 49;
    const page = (before?: string) => {
      const rows = Array.from({ length: newest + 1 }, (_, i) => row(i))
        .reverse()
        .filter((item) => !before || BigInt(item.intakeEntryId) < BigInt(before));
      const messages = rows.slice(0, 25);
      return {
        messages,
        ...(rows.length > 25 ? { nextBeforeEntryId: messages.at(-1)!.intakeEntryId } : {}),
      };
    };
    port.list.mockImplementation(async ({ beforeEntryId }) => page(beforeEntryId));
    const { result, rerender } = renderHook(
      ({ boundary }) => useWorkbenchMessages('/fixture', 'session-a', boundary, true),
      { initialProps: { boundary: 0 } },
    );
    await waitFor(() => expect(result.current.items).toHaveLength(25));
    const older = deferred<ReturnType<typeof page>>();
    const oldPage = page('178');
    port.list.mockReturnValueOnce(older.promise);
    let loading!: Promise<void>;
    await act(async () => {
      loading = result.current.loadMore();
    });
    newest = 114;
    rerender({ boundary: 1 });
    await act(async () => {
      older.resolve(oldPage);
      await loading;
    });
    // The overlapping boundary must run a latest read once the old read settles.
    await waitFor(() =>
      expect(result.current.items.some((item) => item.input.id === 'input-114')).toBe(true),
    );
    newest = 129;
    await act(async () => {
      await result.current.refresh();
    });
    for (let i = 0; i < 10 && result.current.hasMore; i += 1)
      await act(async () => {
        await result.current.loadMore();
      });
    expect(result.current.items.map((item) => item.input.id)).toEqual(
      Array.from({ length: 130 }, (_, i) => `input-${i}`),
    );
    expect(result.current.hasMore).toBe(false);
  });

  it('retains an inflight input across same-scope remount and never resubmits before native reconciliation', async () => {
    const ack = deferred<WorkbenchMessageReceipt>();
    port.send.mockReturnValue(ack.promise);
    port.read.mockRejectedValue(new Error('unknown native outcome'));
    const first = renderHook(() => useWorkbenchMessages('/fixture', 'session-a', 0, true));
    let sent!: Promise<boolean>;
    await act(async () => {
      sent = first.result.current.send('Retain through close');
    });
    const input = port.send.mock.calls[0][0] as WorkbenchMessageInput;
    first.unmount();
    const second = renderHook(() => useWorkbenchMessages('/fixture', 'session-a', 0, true));
    await waitFor(() => expect(second.result.current.items[0]?.input).toEqual(input));
    await act(async () => {
      expect(await second.result.current.send(input.text)).toBe(false);
    });
    expect(port.send).toHaveBeenCalledOnce();
    expect(port.read).toHaveBeenCalledWith(input);
    await act(async () => {
      ack.resolve(receipt(input));
      expect(await sent).toBe(true);
    });
    port.read.mockResolvedValue(receipt(input, 'responded'));
    await act(async () => {
      await second.result.current.refresh();
    });
    expect(second.result.current.items[0].receipt?.state).toBe('responded');
    expect(port.send).toHaveBeenCalledOnce();
  });

  it('fails before IPC if the recovery key cannot persist', async () => {
    const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('full');
    });
    const { result } = renderHook(() => useWorkbenchMessages('/fixture', 'session-a', 0, true));
    try {
      await act(async () => {
        expect(await result.current.send('Must persist first')).toBe(false);
      });
      expect(port.send).not.toHaveBeenCalled();
    } finally {
      write.mockRestore();
    }
  });

  it.each([
    '{broken',
    'null',
    JSON.stringify([
      {
        id: 'foreign',
        text: 'Retained',
        target: { ...target, operation: { ...target.operation, projectPath: '/other' } },
      },
    ]),
  ])('does not overwrite an invalid recovery key or dispatch a replacement: %s', async (raw) => {
    const key = 'closure_workbench-message-inputs:["/fixture","session-a",null]';
    localStorage.setItem(key, raw);
    const { result } = renderHook(() => useWorkbenchMessages('/fixture', 'session-a', 0, true));
    await act(async () => {
      expect(await result.current.send('Retained')).toBe(false);
    });
    expect(port.send).not.toHaveBeenCalled();
    expect(localStorage.getItem(key)).toBe(raw);
    expect(result.current.error).toBe(true);
  });

  it('fails closed on a transient recovery read failure before writing a new identity', async () => {
    const { result } = renderHook(() => useWorkbenchMessages('/fixture', 'session-a', 0, true));
    await waitFor(() => expect(result.current.historyBusy).toBe(false));
    const read = vi.spyOn(Storage.prototype, 'getItem').mockImplementationOnce(() => {
      throw new Error('denied');
    });
    try {
      await act(async () => {
        expect(await result.current.send('Keep the original identity')).toBe(false);
      });
      expect(port.send).not.toHaveBeenCalled();
      expect(result.current.error).toBe(true);
    } finally {
      read.mockRestore();
    }
  });

  it('accepts a progressed send receipt after overlapping history observed only queued intake', async () => {
    const ack = deferred<WorkbenchMessageReceipt>();
    port.send.mockReturnValue(ack.promise);
    const { result } = renderHook(() => useWorkbenchMessages('/fixture', 'session-a', 0, true));
    await waitFor(() => expect(result.current.historyBusy).toBe(false));
    let sent!: Promise<boolean>;
    await act(async () => {
      sent = result.current.send('One submission');
    });
    const input = port.send.mock.calls[0][0] as WorkbenchMessageInput;
    port.list.mockResolvedValue({
      messages: [{ input, intakeEntryId: '71', receipt: receipt(input) }],
    });
    port.read.mockResolvedValue(receipt(input));
    await act(async () => {
      await result.current.refresh();
    });
    await act(async () => {
      ack.resolve(receipt(input, 'responded'));
      expect(await sent).toBe(true);
    });
    expect(result.current.items).toHaveLength(1);
    expect(result.current.items[0]).toMatchObject({
      intakeEntryId: '71',
      receipt: { state: 'responded' },
      unconfirmed: false,
    });
  });

  it('keeps a confirmed send when an older intake-only snapshot settles afterwards', async () => {
    const history = deferred<{
      messages: { input: WorkbenchMessageInput; intakeEntryId: string; recoveryReason: string }[];
    }>();
    port.list.mockReturnValueOnce(history.promise);
    port.send.mockImplementation(async (input) => receipt(input, 'responded'));
    const { result } = renderHook(() => useWorkbenchMessages('/fixture', 'session-a', 0, true));
    await act(async () => {
      await result.current.send('Already responded');
    });
    const input = port.send.mock.calls[0][0] as WorkbenchMessageInput;
    // The historical read captured the intake before the submission was committed.
    port.read.mockRejectedValue(new Error('old read unavailable'));
    await act(async () => {
      history.resolve({
        messages: [{ input, intakeEntryId: '71', recoveryReason: 'submission not recorded' }],
      });
    });
    await waitFor(() => expect(result.current.historyBusy).toBe(false));
    expect(result.current.items).toHaveLength(1);
    expect(result.current.items[0].receipt?.state).toBe('responded');
    expect(result.current.items[0].recoveryReason).toBeUndefined();
    expect(port.read).not.toHaveBeenCalled();
  });

  it('does not replace a newer send acknowledgement with a stale failed reconciliation read', async () => {
    const ack = deferred<WorkbenchMessageReceipt>();
    port.send.mockReturnValue(ack.promise);
    let rejectRead!: (reason: Error) => void;
    port.read.mockReturnValue(
      new Promise((_, reject) => {
        rejectRead = reject;
      }),
    );
    const { result } = renderHook(() => useWorkbenchMessages('/fixture', 'session-a', 0, true));
    await waitFor(() => expect(result.current.historyBusy).toBe(false));
    let sent!: Promise<boolean>;
    await act(async () => {
      sent = result.current.send('Native confirmation wins');
    });
    const input = port.send.mock.calls[0][0] as WorkbenchMessageInput;
    let refreshing!: Promise<void>;
    await act(async () => {
      refreshing = result.current.refresh();
    });
    await waitFor(() => expect(port.read).toHaveBeenCalledWith(input));
    await act(async () => {
      ack.resolve(receipt(input, 'responded'));
      await sent;
    });
    await act(async () => {
      rejectRead(new Error('old read failed'));
      await refreshing;
    });
    expect(result.current.items[0]).toMatchObject({
      receipt: { state: 'responded' },
      unconfirmed: false,
    });
    expect(result.current.error).toBe(false);
  });

  it('preserves the original ambiguous input through A to B to A without contaminating B', async () => {
    const ack = deferred<WorkbenchMessageReceipt>();
    port.send.mockReturnValueOnce(ack.promise);
    port.read.mockRejectedValue(new Error('native outcome unavailable'));
    const { result, rerender } = renderHook(
      ({ project, sid }) => useWorkbenchMessages(project, sid, 0, true),
      { initialProps: { project: '/fixture', sid: 'session-a' } },
    );
    let sent!: Promise<boolean>;
    await act(async () => {
      sent = result.current.send('A only');
    });
    const input = port.send.mock.calls[0][0] as WorkbenchMessageInput;
    rerender({ project: '/other', sid: 'session-b' });
    await act(async () => {
      ack.resolve({ ...receipt(input), id: 'foreign' });
      expect(await sent).toBe(false);
    });
    expect(result.current.items).toEqual([]);
    expect(result.current.error).toBe(false);
    rerender({ project: '/fixture', sid: 'session-a' });
    await waitFor(() => expect(result.current.items[0]?.input).toEqual(input));
    await act(async () => {
      expect(await result.current.send('A only')).toBe(false);
    });
    expect(port.send).toHaveBeenCalledOnce();
    expect(port.read).toHaveBeenCalledWith(input);
  });

  it('rejects foreign or inconsistent history as a history error rather than a send failure', async () => {
    const input = {
      id: 'foreign',
      text: 'Another session',
      target: { ...target, operation: { ...target.operation, sessionId: 'session-b' } },
    };
    port.list.mockResolvedValue({
      messages: [{ input, intakeEntryId: '10', receipt: receipt(input, 'responded') }],
    });
    const { result } = renderHook(() => useWorkbenchMessages('/fixture', 'session-a', 0, false));
    await waitFor(() => expect(result.current.historyError).toBe(true));
    expect(result.current.error).toBe(false);
    expect(result.current.items).toEqual([]);
    expect(port.send).not.toHaveBeenCalled();
  });

  it('clears stuck sendFailed/targetUnavailable when turn ends (running true->false) even with historical responded items', async () => {
    const historical: WorkbenchMessageInput = { id: 'hist-1', text: 'Prior supplement', target };
    port.list.mockResolvedValue({
      messages: [
        { input: historical, intakeEntryId: '50', receipt: receipt(historical, 'responded') },
      ],
    });
    port.target.mockResolvedValue(null);
    const { result, rerender } = renderHook(
      ({ running }) => useWorkbenchMessages('/fixture', 'session-a', 0, running),
      { initialProps: { running: true } },
    );
    await waitFor(() => expect(result.current.items).toHaveLength(1));
    await act(async () => {
      expect(await result.current.send('Late supplement')).toBe(false);
    });
    expect(result.current.error).toBe(true);
    expect(result.current.targetUnavailable).toBe(true);

    rerender({ running: false });
    await waitFor(() => expect(result.current.error).toBe(false));
    expect(result.current.targetUnavailable).toBe(false);
  });

  it('clears transient sendFailed on refresh when pending=[] and storage is healthy, while keeping corrupt storage fail-closed', async () => {
    const { result } = renderHook(() => useWorkbenchMessages('/fixture', 'session-a', 0, true));
    await waitFor(() => expect(result.current.historyBusy).toBe(false));
    port.target.mockRejectedValueOnce(new Error('transient ipc failure'));
    await act(async () => {
      expect(await result.current.send('Transient send failure')).toBe(false);
    });
    expect(result.current.error).toBe(true);

    await act(async () => {
      await result.current.refresh();
    });
    expect(result.current.error).toBe(false);
    expect(result.current.targetUnavailable).toBe(false);

    // Corrupted recovery storage MUST remain fail-closed across refresh and clearTransientError.
    const key = 'closure_workbench-message-inputs:["/fixture","session-a",null]';
    localStorage.setItem(key, '{broken');
    await act(async () => {
      await result.current.refresh();
    });
    expect(result.current.error).toBe(true);
    act(() => {
      result.current.clearTransientError();
    });
    expect(result.current.error).toBe(true);
  });

  it('renders targetUnavailable (not sendFailed) alongside historical responded items and lets user dismiss transient banner errors', () => {
    const historical: WorkbenchMessageInput = { id: 'hist-2', text: 'Done note', target };
    const onDismissError = vi.fn();
    render(
      <ClosureFluentProvider>
        <WorkbenchMessageReceipts
          locale="zh-CN"
          items={[
            {
              input: historical,
              intakeEntryId: '60',
              receipt: receipt(historical, 'responded'),
              unconfirmed: false,
            },
          ]}
          error={true}
          targetUnavailable={true}
          historyError={false}
          historyBusy={false}
          hasMore={false}
          onRefresh={vi.fn()}
          onSyncStaleSession={vi.fn()}
          onLoadMore={vi.fn()}
          onDismissError={onDismissError}
        />
      </ClosureFluentProvider>,
    );
    expect(screen.queryByText(/暂时无法确认送达/)).toBeNull();
    expect(screen.getByTestId('workbench-sync-stale-session-btn')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('workbench-receipts-dismiss-error-btn'));
    expect(onDismissError).toHaveBeenCalledTimes(1);
  });
});
