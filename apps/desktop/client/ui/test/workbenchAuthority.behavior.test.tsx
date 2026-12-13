import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkbenchAuthority, WorkbenchScope } from '@closure/shared-contracts';
const port = vi.hoisted(() => ({
  read: vi.fn(),
  answer: vi.fn(),
  revoke: vi.fn(),
  setMode: vi.fn(),
}));
vi.mock('../src/shared/api/workbench', () => ({
  readWorkbench: port.read,
  answerWorkbench: port.answer,
  revokeWorkbench: port.revoke,
  setWorkbenchMode: port.setMode,
}));
import { useWorkbenchAuthority } from '../src/features/agent-panel/useWorkbenchAuthority';

const scope: WorkbenchScope = {
  taskId: 'request-1',
  goal: 'Revise chapter 1',
  targets: [{ domain: 'chapter', id: 'chapter-1' }],
  toolIds: ['rewrite_passage'],
  termination: { kind: 'task', taskId: 'request-1' },
};
const initial = (sessionId: string): WorkbenchAuthority => ({
  version: 1,
  revision: 0,
  workId: 'work-1',
  sessionId,
  state: 'discussion',
});
const question: WorkbenchAuthority = {
  ...initial('session-a'),
  revision: 1,
  question: {
    id: 'question-1',
    entryId: '11',
    text: 'May I revise chapter 1?',
    proposedScope: scope,
  },
};
const executing: WorkbenchAuthority = {
  ...initial('session-a'),
  revision: 2,
  state: 'execution',
  grant: {
    questionId: 'question-1',
    questionEntryId: '11',
    answerEntryId: '12',
    answerText: 'Yes, within this scope',
    scope,
    grantedAtMs: 100,
  },
};
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('host-owned workbench state projection', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });
  afterEach(cleanup);

  it('does not invent a state or read a host before a real session exists', async () => {
    const { result } = renderHook(() => useWorkbenchAuthority('/fixture', null, '', false));
    expect(result.current.authority).toBeUndefined();
    expect(result.current.loading).toBe(false);
    expect(port.read).not.toHaveBeenCalled();
    await expect(result.current.revoke()).resolves.toBe(false);
    expect(port.revoke).not.toHaveBeenCalled();
  });

  it('discards a late read from the previous conversation', async () => {
    const previous = deferred<WorkbenchAuthority>();
    port.read.mockReturnValueOnce(previous.promise).mockResolvedValueOnce(initial('session-b'));
    const { result, rerender } = renderHook(
      ({ sid }) => useWorkbenchAuthority('/fixture', sid, '', false),
      { initialProps: { sid: 'session-a' } },
    );
    rerender({ sid: 'session-b' });
    await waitFor(() => expect(result.current.authority?.sessionId).toBe('session-b'));
    await act(async () => {
      previous.resolve(executing);
      await previous.promise;
    });
    expect(result.current.authority).toEqual(initial('session-b'));
    expect(port.read).toHaveBeenCalledTimes(2);
  });

  it('waits for the real answer, prevents duplicate submissions and sends the exact proposed scope/CAS', async () => {
    const answered = deferred<WorkbenchAuthority>();
    port.read.mockResolvedValueOnce(question).mockResolvedValue(executing);
    port.answer.mockReturnValueOnce(answered.promise);
    const { result } = renderHook(() => useWorkbenchAuthority('/fixture', 'session-a', '', true));
    await waitFor(() => expect(result.current.authority).toEqual(question));
    let pending!: Promise<boolean>;
    await act(async () => {
      pending = result.current.answer(true, 'Yes, within this scope');
      await result.current.answer(true, 'duplicate');
    });
    expect(port.answer).toHaveBeenCalledOnce();
    expect(port.answer).toHaveBeenCalledWith({
      projectPath: '/fixture',
      sessionId: 'session-a',
      id: expect.any(String),
      questionId: 'question-1',
      text: 'Yes, within this scope',
      allow: true,
      scope,
      expectedRevision: 1,
    });
    expect(result.current.authority?.state).toBe('discussion');
    expect(result.current.busy).toBe(true);
    await act(async () => {
      answered.resolve(executing);
      await pending;
    });
    expect(result.current.authority?.state).toBe('execution');
    expect(result.current.busy).toBe(false);
    expect(port.read).toHaveBeenCalledTimes(2);
  });

  it('retains a recovery error while refreshing an answer that reached durable host state', async () => {
    port.read.mockResolvedValueOnce(question).mockResolvedValue(executing);
    port.answer.mockRejectedValueOnce(new Error('workbench:answer-continuation-recovery'));
    const { result } = renderHook(() => useWorkbenchAuthority('/fixture', 'session-a', '', true));
    await waitFor(() => expect(result.current.authority).toEqual(question));
    let accepted = true;
    await act(async () => {
      accepted = await result.current.answer(true, 'Yes');
    });
    expect(accepted).toBe(false);
    expect(result.current.actionError).toBe(true);
    expect(result.current.authority).toEqual(executing);
    expect(port.answer).toHaveBeenCalledOnce();
  });

  it('reconciles a revoke conflict from the host without optimistic state changes', async () => {
    const revoked: WorkbenchAuthority = { ...initial('session-a'), revision: 3 };
    port.read.mockResolvedValueOnce(executing).mockResolvedValue(revoked);
    port.revoke.mockRejectedValueOnce(new Error('workbench-revision-conflict'));
    const { result } = renderHook(() => useWorkbenchAuthority('/fixture', 'session-a', '', true));
    await waitFor(() => expect(result.current.authority).toEqual(executing));
    await act(async () => {
      await result.current.revoke();
    });
    expect(port.revoke).toHaveBeenCalledWith({
      projectPath: '/fixture',
      sessionId: 'session-a',
      expectedRevision: 2,
    });
    expect(result.current.authority).toEqual(revoked);
    expect(result.current.actionError).toBe(true);
  });

  it('refreshes on a post-publication same-question hint without polling, and disables state after a failed read', async () => {
    port.read
      .mockResolvedValueOnce(initial('session-a'))
      .mockResolvedValueOnce(question)
      .mockRejectedValueOnce(new Error('unavailable'));
    const firstHint = [{ questionId: 'workbench-execution:question-1' }];
    const { result, rerender } = renderHook(
      ({ hint }) => useWorkbenchAuthority('/fixture', 'session-a', hint, true),
      { initialProps: { hint: firstHint } },
    );
    await waitFor(() => expect(result.current.authority?.revision).toBe(0));
    rerender({ hint: [...firstHint] });
    await waitFor(() => expect(result.current.authority).toEqual(question));
    await act(async () => {
      await result.current.refresh();
    });
    expect(result.current.authority).toBeUndefined();
    expect(result.current.readError).toBe(true);
    expect(port.read).toHaveBeenCalledTimes(3);
  });

  it('switches directly between discussion and execution via setWorkbenchMode', async () => {
    const directExec: WorkbenchAuthority = {
      ...initial('session-a'),
      revision: 4,
      state: 'execution',
    };
    port.read.mockResolvedValueOnce(initial('session-a')).mockResolvedValue(directExec);
    port.setMode.mockResolvedValueOnce(directExec);
    const { result } = renderHook(() => useWorkbenchAuthority('/fixture', 'session-a', '', false));
    await waitFor(() => expect(result.current.authority?.state).toBe('discussion'));
    let ok = false;
    await act(async () => {
      ok = await result.current.setMode('execution');
    });
    expect(ok).toBe(true);
    expect(port.setMode).toHaveBeenCalledWith({
      projectPath: '/fixture',
      sessionId: 'session-a',
      state: 'execution',
    });
    expect(result.current.authority?.state).toBe('execution');
  });
});
