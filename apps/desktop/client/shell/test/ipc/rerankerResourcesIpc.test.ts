import { beforeEach, expect, it, vi } from 'vitest';
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron';
import {
  RERANKER_RESOURCES_CHANNELS,
  type RerankerResourceCommand,
  type RerankerResourceResult,
  type RerankerResourceSnapshot,
} from '../../../../../../packages/shared-contracts/src/contracts/local-reranker-resources';

const ports = vi.hoisted(() => ({ handle: vi.fn(), removeHandler: vi.fn() }));
vi.mock('electron', () => ({ ipcMain: ports }));
vi.mock(
  '@closure/shared-contracts',
  async () =>
    import('../../../../../../packages/shared-contracts/src/contracts/local-reranker-resources'),
);

import {
  registerRerankerResourcesIpc,
  type RerankerResourcesIpcService,
} from '../../main/ipc/rerankerResourcesIpc';

const document = 'file:///Closure/renderer/index.html';
const state = {
  frameUrl: document + '#settings',
  contentsUrl: document + '#settings',
  windowDestroyed: false,
  contentsDestroyed: false,
  senderDestroyed: false,
};
const mainFrame = {
  get url() {
    return state.frameUrl;
  },
};
const sender = {
  mainFrame,
  getURL: () => state.contentsUrl,
  isDestroyed: () => state.contentsDestroyed || state.senderDestroyed,
  send: vi.fn(),
};
const window = {
  isDestroyed: () => state.windowDestroyed,
  webContents: sender,
} as unknown as BrowserWindow;
const event = { sender, senderFrame: mainFrame } as unknown as IpcMainInvokeEvent;
const snapshot: RerankerResourceSnapshot = Object.freeze({
  state: 'downloading',
  model: 'fixed-gte-reranker',
  revision: 'revision-1',
  runtimeAvailable: false,
  runtimeReason: 'not loaded',
  files: 'missing',
  offline: false,
  totalBytes: 1234,
  fileCount: 4,
  operationId: 'operation-1',
  receivedBytes: 64,
});
const result: RerankerResourceResult = { ok: true, status: snapshot };
const unsubscribe = vi.fn();
const listeners: Array<(status: RerankerResourceSnapshot) => void> = [];
const service = {
  read: vi.fn(async () => snapshot),
  command: vi.fn(async (_input: RerankerResourceCommand) => result),
  subscribe: vi.fn((listener: (status: RerankerResourceSnapshot) => void) => {
    listeners.push(listener);
    return unsubscribe;
  }),
};

function handler(channel: string): (...args: unknown[]) => unknown {
  return ports.handle.mock.calls.filter((row) => row[0] === channel).at(-1)![1] as (
    ...args: unknown[]
  ) => unknown;
}

function resetSenderState(): void {
  state.frameUrl = document + '#settings';
  state.contentsUrl = document + '#settings';
  state.windowDestroyed = false;
  state.contentsDestroyed = false;
  state.senderDestroyed = false;
}

beforeEach(() => {
  vi.clearAllMocks();
  listeners.length = 0;
  resetSenderState();
  registerRerankerResourcesIpc(
    service as unknown as RerankerResourcesIpcService,
    () => window,
    document,
  );
});

it('delegates reads and every valid command through the actual strict schema', async () => {
  expect(Object.isFrozen(RERANKER_RESOURCES_CHANNELS)).toBe(true);
  expect(handler(RERANKER_RESOURCES_CHANNELS.read)(event)).toBe(
    service.read.mock.results[0]!.value,
  );
  expect(service.read).toHaveBeenCalledTimes(1);

  const valid = [
    { action: 'inspect' },
    { action: 'download' },
    { action: 'cancel-download', operationId: 'operation-1' },
    { action: 'load' },
    { action: 'unload' },
    { action: 'retry' },
  ] as const;
  for (const input of valid) {
    expect(await handler(RERANKER_RESOURCES_CHANNELS.command)(event, input)).toBe(result);
  }

  expect(service.command.mock.calls.map((row) => row[0])).toEqual(valid);
});

it('rejects extra, unknown, missing, blank, and oversized commands before service work', () => {
  const command = handler(RERANKER_RESOURCES_CHANNELS.command);
  const invalid = [
    { action: 'inspect', path: 'C:/outside' },
    { action: 'download', url: 'https://arbitrary.example/model' },
    { action: 'load', model: 'renderer-selected-model' },
    { action: 'unload', revision: 'renderer-selected-revision' },
    { action: 'retry', hash: 'renderer-selected-hash' },
    { action: 'download', callback: 'unexpected' },
    { action: 'cancel-download' },
    { action: 'cancel-download', operationId: '   ' },
    { action: 'cancel-download', operationId: 'x'.repeat(129) },
    { action: 'cancel-download', operationId: 'operation-1', path: 'C:/outside' },
    { action: 'execute' },
  ];

  for (const input of invalid) expect(() => command(event, input)).toThrow();
  expect(service.command).not.toHaveBeenCalled();
});

it('rejects wrong windows, frames, contents, and documents before service work', () => {
  const read = handler(RERANKER_RESOURCES_CHANNELS.read);
  const command = handler(RERANKER_RESOURCES_CHANNELS.command);
  const wrongFrame = { url: state.frameUrl };
  const wrongWindowContents = {
    mainFrame,
    getURL: () => state.contentsUrl,
    isDestroyed: () => false,
  };

  for (const invalid of [
    { ...event, senderFrame: wrongFrame },
    { ...event, sender: wrongWindowContents },
  ]) {
    expect(() => read(invalid)).toThrow('reranker-resources/untrusted-sender');
    expect(() => command(invalid, { action: 'inspect' })).toThrow(
      'reranker-resources/untrusted-sender',
    );
  }

  state.frameUrl = 'https://external.example/';
  expect(() => command(event, { action: 'inspect' })).toThrow(
    'reranker-resources/untrusted-sender',
  );
  state.frameUrl = document + '#settings';
  state.contentsUrl = 'https://external.example/';
  expect(() => command(event, { action: 'inspect' })).toThrow(
    'reranker-resources/untrusted-sender',
  );
  state.contentsUrl = document + '#settings';

  state.windowDestroyed = true;
  expect(() => read(event)).toThrow('reranker-resources/untrusted-sender');
  state.windowDestroyed = false;
  state.contentsDestroyed = true;
  state.senderDestroyed = true;
  expect(() => read(event)).toThrow('reranker-resources/untrusted-sender');
  resetSenderState();

  registerRerankerResourcesIpc(
    service as unknown as RerankerResourcesIpcService,
    () => window,
    'malformed',
  );
  expect(() => handler(RERANKER_RESOURCES_CHANNELS.read)(event)).toThrow(
    'reranker-resources/untrusted-sender',
  );

  expect(service.read).not.toHaveBeenCalled();
  expect(service.command).not.toHaveBeenCalled();
});

it('sends subscribed changes only to the current live trusted document', () => {
  const listener = listeners.at(-1)!;
  listener(snapshot);
  expect(sender.send).toHaveBeenCalledExactlyOnceWith(
    RERANKER_RESOURCES_CHANNELS.changed,
    snapshot,
  );

  state.contentsUrl = 'https://external.example/';
  listener(snapshot);
  state.contentsUrl = document + '#settings';
  state.contentsDestroyed = true;
  listener(snapshot);
  state.contentsDestroyed = false;
  state.windowDestroyed = true;
  listener(snapshot);

  expect(sender.send).toHaveBeenCalledTimes(1);
});

it('unregisters its exact subscription and both handlers', () => {
  const dispose = registerRerankerResourcesIpc(
    service as unknown as RerankerResourcesIpcService,
    () => window,
    document,
  );
  dispose();

  expect(unsubscribe).toHaveBeenCalledTimes(1);
  expect(ports.removeHandler.mock.calls.map((row) => row[0])).toEqual([
    RERANKER_RESOURCES_CHANNELS.read,
    RERANKER_RESOURCES_CHANNELS.command,
  ]);
});
