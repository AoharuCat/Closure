import { EventEmitter } from 'node:events';
import type { IpcMainInvokeEvent } from 'electron';
import { beforeEach, expect, it, vi } from 'vitest';
const f = vi.hoisted(() => ({
  handlers: new Map<string, (event: IpcMainInvokeEvent, raw: unknown) => Promise<unknown>>(),
  capture: vi.fn(),
  query: vi.fn(),
  read: vi.fn(),
  switched: false,
}));
vi.mock('electron', () => ({
  ipcMain: {
    handle: (
      name: string,
      handler: (event: IpcMainInvokeEvent, raw: unknown) => Promise<unknown>,
    ) => f.handlers.set(name, handler),
  },
}));
vi.mock('../main/core/nativeProjectAuthority', () => ({
  captureAuthorizedNativeProject: f.capture,
}));
vi.mock('../main/runtime/piDurable/workbenchRecallRead', () => ({
  readWorkbenchRecallSnapshot: f.read,
}));
vi.mock('../main/ipc/workbenchRecallService', () => ({
  workbenchRecallService: { query: f.query, evidence: vi.fn() },
}));
import { registerWorkbenchRecallIpc } from '../main/ipc/workbenchRecallIpc';
function event(id = 1) {
  const sender = Object.assign(new EventEmitter(), { id, mainFrame: {}, isDestroyed: () => false });
  return { sender, senderFrame: sender.mainFrame } as unknown as IpcMainInvokeEvent;
}
const basis = { projectPath: 'project-a', sessionId: 'owned', entryId: '10' };
const input = { basis, requestId: 'request-a', question: 'Keep the original question' };
function invoke(channel: string, evt: IpcMainInvokeEvent, raw: unknown) {
  return f.handlers.get(channel)!(evt, raw);
}
beforeEach(() => {
  vi.resetAllMocks();
  f.handlers.clear();
  f.switched = false;
  f.capture.mockImplementation(() => ({
    assertCurrent: () => {
      if (f.switched) throw new Error('project-association-changed');
    },
  }));
  registerWorkbenchRecallIpc();
});
it('cancels only the original sender/frame request after project switch, without a new read authorization', async () => {
  const original = event();
  let entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let signal: AbortSignal | undefined;
  f.query.mockImplementation(async (value, abort: AbortSignal) => {
    signal = abort;
    entered();
    await new Promise<void>((resolve) =>
      abort.addEventListener('abort', () => resolve(), { once: true }),
    );
    return {
      status: 'cancelled',
      reason: 'cancelled',
      requestId: value.requestId,
      question: value.question,
    };
  });
  const pending = invoke('agent:query-workbench-recall', original, input).catch(
    (error) => error.message,
  );
  await started;
  f.switched = true;
  await expect(
    invoke('agent:cancel-workbench-recall', event(1), { basis, requestId: input.requestId }),
  ).rejects.toThrow('foreign-owner');
  await expect(
    invoke(
      'agent:cancel-workbench-recall',
      { ...original, senderFrame: {} } as IpcMainInvokeEvent,
      { basis, requestId: input.requestId },
    ),
  ).rejects.toThrow('untrusted-frame');
  expect(signal?.aborted).toBe(false);
  await expect(
    invoke('agent:cancel-workbench-recall', original, { basis, requestId: input.requestId }),
  ).resolves.toEqual({ cancelled: true });
  expect(signal?.aborted).toBe(true);
  expect(await pending).toBe('project-association-changed');
  await expect(
    invoke('agent:cancel-workbench-recall', original, { basis, requestId: input.requestId }),
  ).resolves.toEqual({ cancelled: false });
  expect(f.capture).toHaveBeenCalledTimes(1);
  expect(f.read).not.toHaveBeenCalled();
});
it('limits one actual query per sender/session and releases the request when cancelled', async () => {
  const original = event();
  let entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  f.query.mockImplementation(async (value, abort: AbortSignal) => {
    entered();
    await new Promise<void>((resolve) =>
      abort.addEventListener('abort', () => resolve(), { once: true }),
    );
    return {
      status: 'cancelled',
      reason: 'cancelled',
      requestId: value.requestId,
      question: value.question,
    };
  });
  const pending = invoke('agent:query-workbench-recall', original, input);
  await started;
  await expect(
    invoke('agent:query-workbench-recall', original, { ...input, requestId: 'second' }),
  ).rejects.toThrow('session-active');
  await invoke('agent:cancel-workbench-recall', original, { basis, requestId: input.requestId });
  expect(await pending).toMatchObject({ status: 'cancelled' });
  expect(f.query).toHaveBeenCalledTimes(1);
});
