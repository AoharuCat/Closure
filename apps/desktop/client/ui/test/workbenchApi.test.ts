import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  controlWorkbenchTask,
  listWorkbenchMessages,
  readWorkbench,
  readWorkbenchTarget,
  readWorkbenchTaskView,
  sendWorkbenchMessage,
  readWorkbenchChildRoundTarget,
  readWorkbenchChildRoundAction,
} from '../src/shared/api/workbench';

const previous = Object.getOwnPropertyDescriptor(window, 'closureDesktop');
const read = vi.fn();
const target = vi.fn();
const send = vi.fn();
const control = vi.fn();
const list = vi.fn();
const taskView = vi.fn();
const roundTarget = vi.fn();
const roundAction = vi.fn();
const session = { projectPath: '/fixture', sessionId: 'session-a' };
const authority = {
  version: 1,
  revision: 0,
  workId: 'work-a',
  sessionId: session.sessionId,
  state: 'discussion',
};

describe('workbench renderer bridge boundary', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    Object.defineProperty(window, 'closureDesktop', {
      configurable: true,
      value: {
        workbench: {
          readNativeWorkbench: read,
          readNativeWorkbenchTarget: target,
          sendNativeWorkbenchMessage: send,
          controlNativeWorkbenchTask: control,
          listNativeWorkbenchMessages: list,
          readNativeWorkbenchTaskView: taskView,
          readNativeWorkbenchChildRoundTarget: roundTarget,
          readNativeWorkbenchChildRoundAction: roundAction,
        },
      },
    });
  });
  afterEach(() => {
    if (previous) Object.defineProperty(window, 'closureDesktop', previous);
    else Reflect.deleteProperty(window, 'closureDesktop');
  });

  it('accepts the real initial revision-zero discussion representation', async () => {
    read.mockResolvedValueOnce(authority);
    expect(await readWorkbench(session)).toEqual(authority);
    expect(read).toHaveBeenCalledWith(session);
  });

  it('retains the exact completed answer cutoff and rejects another leader or original operation', async () => {
    const input = {
      ...session,
      parentSessionId: 'leader',
      operation: { ...session, originalRequestId: 'original' },
    };
    const value = {
      ...session,
      leaderSessionId: 'leader',
      conversationId: '1',
      requestId: 'original',
      answerEntryId: '2',
      answerSha256: 'a'.repeat(64),
      bindingSha256: 'b'.repeat(64),
    };
    roundTarget
      .mockResolvedValueOnce(value)
      .mockResolvedValueOnce({ ...value, leaderSessionId: 'other' })
      .mockResolvedValueOnce({ ...value, requestId: 'other' });
    await expect(readWorkbenchChildRoundTarget(input)).resolves.toEqual(value);
    await expect(readWorkbenchChildRoundTarget(input)).rejects.toThrow(
      'workbench child round owner mismatch',
    );
    await expect(readWorkbenchChildRoundTarget(input)).rejects.toThrow(
      'workbench child round owner mismatch',
    );
  });

  it('accepts unknown action evidence without manufacturing a target and requires owner evidence for known states', async () => {
    const input = { projectPath: session.projectPath, sessionId: 'leader', actionId: 'action' };
    const value = {
      actionId: 'action',
      requestId: 'workbench-child-round:action',
      state: 'unknown',
      children: [],
    };
    roundAction
      .mockResolvedValueOnce(value)
      .mockResolvedValueOnce({ ...value, state: 'recorded' })
      .mockResolvedValueOnce({ ...value, actionId: 'another' });
    await expect(readWorkbenchChildRoundAction(input)).resolves.toEqual(value);
    await expect(readWorkbenchChildRoundAction(input)).rejects.toThrow(
      'workbench child round action owner mismatch',
    );
    await expect(readWorkbenchChildRoundAction(input)).rejects.toThrow(
      'workbench child round action owner mismatch',
    );
  });

  it('keeps unavailable task facts explicit and rejects another selected child projection', async () => {
    const request = { ...session, parentSessionId: 'parent-a' };
    const unavailable = { status: 'unavailable' as const, reason: 'fixture-unavailable' };
    taskView.mockResolvedValueOnce(unavailable);
    await expect(readWorkbenchTaskView(request)).resolves.toEqual(unavailable);
    const view = {
      ...request,
      sessionId: 'different-child',
      workId: 'work-a',
      conversationId: '11',
      operation: { ...session, originalRequestId: 'request-a' },
      observedAtMs: 1,
      consistency: 'sequential-reads',
      selection: 'history',
      ancestry: [
        { sessionId: 'parent-a', conversationId: '10' },
        { sessionId: 'different-child', conversationId: '11', parentSessionId: 'parent-a' },
      ],
      goal: unavailable,
      boundary: unavailable,
      current: unavailable,
      tasks: [],
      unavailableTaskIds: [],
      recovery: unavailable,
      usage: unavailable,
    };
    taskView.mockResolvedValueOnce({ status: 'ok', view });
    await expect(readWorkbenchTaskView(request)).rejects.toThrow(
      'workbench task view owner mismatch',
    );
  });

  it('rejects execution without native grant evidence rather than showing an optimistic state', async () => {
    read.mockResolvedValueOnce({ ...authority, revision: 1, state: 'execution' });
    await expect(readWorkbench(session)).rejects.toMatchObject({ name: 'ZodError' });
  });

  it('keeps a missing row distinct from a missing transport', async () => {
    read.mockResolvedValueOnce(undefined);
    await expect(readWorkbench(session)).resolves.toBeUndefined();
    Object.defineProperty(window, 'closureDesktop', { configurable: true, value: undefined });
    await expect(readWorkbench(session)).rejects.toThrow('desktop workbench bridge unavailable');
  });

  it('retains the actual attempt and rejects another conversation owner', async () => {
    const current = {
      operation: { ...session, originalRequestId: 'request-1' },
      conversationId: '11',
      taskId: '12',
      attemptId: 'attempt-3',
      inputRevision: 4,
    };
    target
      .mockResolvedValueOnce({
        ...current,
        operation: { ...current.operation, sessionId: 'different-child' },
      })
      .mockResolvedValueOnce(current);
    await expect(readWorkbenchTarget(session)).rejects.toThrow('workbench target owner mismatch');
    await expect(readWorkbenchTarget(session)).resolves.toEqual(current);
  });

  it('rejects a target belonging to another project even if its session id matches', async () => {
    target.mockResolvedValueOnce({
      operation: { ...session, projectPath: '/another-project', originalRequestId: 'request-1' },
      conversationId: '11',
      taskId: '12',
      attemptId: 'attempt-3',
      inputRevision: 4,
    });
    await expect(readWorkbenchTarget(session)).rejects.toThrow('workbench target owner mismatch');
  });

  it('does not accept a responded label without actual native admission and answer evidence', async () => {
    const current = {
      operation: { ...session, originalRequestId: 'request-1' },
      conversationId: '11',
      taskId: '12',
      attemptId: 'attempt-3',
      inputRevision: 4,
    };
    const input = { id: 'supplement-1', target: current, text: 'A real supplement' };
    const queued = {
      id: input.id,
      target: current,
      submissionId: '15',
      state: 'queued',
      parentNotification: 'not-required',
    };
    send.mockResolvedValueOnce({ ...queued, state: 'responded' }).mockResolvedValueOnce(queued);
    await expect(sendWorkbenchMessage(input)).rejects.toMatchObject({ name: 'ZodError' });
    await expect(sendWorkbenchMessage(input)).resolves.toEqual(queued);
  });

  it('rejects a Stop receipt for another attempt instead of claiming the selected child stopped', async () => {
    const current = {
      operation: { ...session, originalRequestId: 'request-1' },
      conversationId: '11',
      taskId: '12',
      attemptId: 'attempt-3',
      inputRevision: 4,
    };
    control.mockResolvedValue({
      target: { ...current, attemptId: 'a-different-attempt' },
      status: 'cancelled',
    });
    await expect(controlWorkbenchTask({ target: current, command: 'stop' })).rejects.toThrow(
      'workbench control receipt owner mismatch',
    );
  });

  it('rejects a historical receipt belonging to another message or project', async () => {
    const current = {
      operation: { ...session, originalRequestId: 'request-1' },
      conversationId: '11',
      taskId: '12',
      attemptId: 'attempt-3',
      inputRevision: 4,
    };
    const input = { id: 'history-1', target: current, text: 'A retained message' };
    list
      .mockResolvedValueOnce({
        messages: [
          {
            input,
            intakeEntryId: '10',
            receipt: {
              id: 'different-message',
              target: current,
              submissionId: '15',
              state: 'queued',
              parentNotification: 'not-required',
            },
          },
        ],
      })
      .mockResolvedValueOnce({
        messages: [
          {
            input: {
              ...input,
              target: {
                ...current,
                operation: { ...current.operation, projectPath: '/another-project' },
              },
            },
            intakeEntryId: '10',
            recoveryReason: 'Missing submission',
          },
        ],
      });
    await expect(listWorkbenchMessages(session)).rejects.toThrow(
      'workbench message history owner mismatch',
    );
    await expect(listWorkbenchMessages(session)).rejects.toThrow(
      'workbench message history owner mismatch',
    );
  });
});
