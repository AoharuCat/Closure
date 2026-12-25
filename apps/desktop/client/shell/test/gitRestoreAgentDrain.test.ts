import fs from 'node:fs';
import path from 'node:path';
import { afterAll, expect, it, vi } from 'vitest';
import type { BrowserWindow } from 'electron';
const state = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => Promise<unknown>>(),
  project: '',
  work: undefined as undefined | ((signal: AbortSignal) => Promise<void>),
  calls: 0,
  abort: vi.fn(),
}));
vi.mock('electron', () => ({
  ipcMain: {
    handle: (name: string, fn: (...args: unknown[]) => Promise<unknown>) =>
      state.handlers.set(name, fn),
  },
  BrowserWindow: { getAllWindows: () => [] },
  app: { getPath: () => process.env.USERPROFILE, isPackaged: false },
  safeStorage: { isEncryptionAvailable: () => false },
}));
vi.mock('@closure/shell-core/logger', () => ({
  getLogger: () => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('../main/ipc/codexLoginIpc', () => ({ registerCodexLoginIpc() {} }));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  handleGenerateText() {
    throw new Error('provider forbidden');
  },
  handleGenerateTextStream() {
    throw new Error('provider forbidden');
  },
  enrichSlotAssignment: (value: unknown) => value,
  resolveModel: () => null,
}));
vi.mock('@closure/shell-core/config/taskModelSlots', () => ({
  readTaskModelSlots: () => undefined,
}));
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => ({ keys: [] }),
}));
vi.mock('../main/config/userPreferencesStore', () => ({
  readUserPreferencesFromDisk: () => ({}),
}));
vi.mock('../main/ipc/toolExecution', () => ({
  handleToolExecute() {
    throw new Error('tools forbidden');
  },
}));
vi.mock('../main/runtime/piDurable/dialogueHostRegistry', () => ({
  captureNativeOperationForAuthor: vi.fn(),
  nativeDialoguePorts: {},
  prepareOrdinaryAuthorRunPlan: () => undefined,
  readSessionPresentationHistory: () => undefined,
}));
vi.mock('@closure/desktop-agent', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@closure/desktop-agent')>();
  return {
    ...actual,
    createWorkflowRuntime: () => ({
      getSession: (id: string) => ({ id, projectPath: state.project, status: 'running' }),
      streamMessage: async (input: { abortSignal: AbortSignal }) => {
        state.calls++;
        await state.work?.(input.abortSignal);
      },
      abortRun: state.abort,
    }),
  };
});
import {
  getSessionTranscriptSink,
  disposeAllSessionTranscriptSinks,
  sealProjectPersistence,
} from '@closure/desktop-agent';
import { registerAgentIpc } from '../main/ipc/agentIpc';
import { sealAgentRunsForRestore } from '../main/ipc/agentIpc/runLeaseRegistry';
import { createNativeRestoreWriteOwner } from '@closure/pi-runtime-host/runtime/piDurable/nativeRestoreAuthorWrite';
import { sealProjectWritesForRestore } from '@closure/storage-engine/fs/projectWriteLock';
function deferred() {
  let resolve!: () => void;
  return {
    promise: new Promise<void>((r) => {
      resolve = r;
    }),
    resolve: () => resolve(),
  };
}
function fixture() {
  const temp = path.resolve(process.env.TEMP!);
  return fs.mkdtempSync(path.join(temp, 'agent-drain-'));
}
registerAgentIpc(() => ({ webContents: { send() {} } }) as unknown as BrowserWindow);
afterAll(disposeAllSessionTranscriptSinks);
it('actual stream handler retains pre-seal persistence through abort finally, joins its real lease and transcript, and refuses a new run', async () => {
  const root = fixture(),
    other = fixture(),
    entered = deferred(),
    aborted = deferred(),
    cleanup = deferred();
  state.project = root;
  const sink = getSessionTranscriptSink(root, 'accepted'),
    otherSink = getSessionTranscriptSink(other, 'other');
  const message = {
    id: 'settled',
    role: 'assistant' as const,
    content: 'actual abort-finally transcript',
    createdAt: Date.now(),
  };
  state.work = async (signal) => {
    entered.resolve();
    await new Promise<void>((resolve) => {
      if (signal.aborted) {
        aborted.resolve();
        resolve();
      } else
        signal.addEventListener(
          'abort',
          () => {
            aborted.resolve();
            resolve();
          },
          { once: true },
        );
    });
    await cleanup.promise;
    sink.appendMessageSync(message);
    throw new DOMException('settled abort', 'AbortError');
  };
  const mainFrame = { isDestroyed: () => false },
    mainEvent = { sender: { id: 1, mainFrame, isDestroyed: () => false }, senderFrame: mainFrame };
  const stream = state.handlers.get('agent:stream-message')!,
    running = stream(mainEvent, { sessionId: 'accepted', content: 'discussion' });
  await entered.promise;
  const owner = createNativeRestoreWriteOwner(
    { projectPath: root, targetOid: 'a'.repeat(40), actionId: 'agent-settlement' },
    { projectPath: root, assertCurrent() {} },
    { namespace: 'project', workId: 'A', registryId: '10001' },
  );
  sealProjectWritesForRestore(owner);
  sealAgentRunsForRestore(owner);
  owner.attach('transcripts', sealProjectPersistence(root));
  for (const kind of ['native', 'materials', 'backup', 'watchers'] as const)
    owner.attach(kind, { assertSealed() {}, async drain() {}, release() {} });
  let drained = false;
  const drain = owner.drain().then(() => {
    drained = true;
  });
  try {
    await aborted.promise;
    expect(drained).toBe(false);
    expect(() => sink.appendMessageSync({ ...message, id: 'late' })).toThrow('restore');
    otherSink.appendMessageSync({ ...message, id: 'other' });
    await expect(
      stream(mainEvent, { sessionId: 'new-run', content: 'never dispatched' }),
    ).rejects.toThrow('restore');
    expect(state.calls).toBe(1);
    cleanup.resolve();
    expect(await running).toMatchObject({ status: 'aborted' });
    await drain;
    expect(drained).toBe(true);
    expect(state.abort).toHaveBeenCalledWith('accepted');
    const persisted = fs.readFileSync(path.join(root, '.closure/sessions/accepted.jsonl'), 'utf8');
    expect(persisted).toContain(message.content);
    expect(persisted).not.toContain('"late"');
    await owner.release();
  } finally {
    cleanup.resolve();
    await running;
    await drain;
  }
});
