import type { IpcMainInvokeEvent } from 'electron';
import { beforeEach, expect, it, vi } from 'vitest';
const fixture = vi.hoisted(() => ({
  handle: vi.fn(),
  project: vi.fn(),
  capture: vi.fn(),
  current: vi.fn(),
  dispose: vi.fn(),
}));
vi.mock('electron', () => ({ ipcMain: { handle: fixture.handle } }));
vi.mock('@closure/storage-engine/db/projectRepository', () => ({
  getProjectById: fixture.project,
}));
vi.mock('../main/ipc/sceneAuthorContext', () => ({
  createSceneAuthorCapture: () => fixture.capture,
}));
import { registerCharacterGraphReadIpc } from '../main/characterGraph/readIpc';

type Handler = (event: IpcMainInvokeEvent, input: unknown) => Promise<unknown>;
// This transport fixture supplies no native producer/context/positive owner.
const mainFrame = { routingId: 2, isDestroyed: () => false };
const event = {
  sender: { id: 1, mainFrame, isDestroyed: () => false },
  senderFrame: mainFrame,
} as unknown as IpcMainInvokeEvent;
function handler(channel: string): Handler {
  const registered = fixture.handle.mock.calls.find((call) => call[0] === channel);
  if (!registered) throw new Error(`missing registration: ${channel}`);
  return registered[1];
}
beforeEach(() => {
  vi.clearAllMocks();
  fixture.project.mockReturnValue({
    path: '/controlled/work',
    deletedAt: null,
    identityBackfillPending: false,
  });
  fixture.current.mockResolvedValue(undefined);
  fixture.capture.mockImplementation(() => ({
    projectPath: '/controlled/work',
    signal: new AbortController().signal,
    assertCurrent: fixture.current,
    dispose: fixture.dispose,
  }));
});

it('registers only the fixed read/cancel channels and rejects malformed renderer scopes before capture', async () => {
  const native = vi.fn(async () => {
    throw new Error('actual-native-owner-unavailable');
  });
  registerCharacterGraphReadIpc({
    getMainWindow: () => null,
    rendererDocumentUrl: 'file:///controlled/index.html',
    captureNativeGraph: native,
  });
  expect(fixture.handle.mock.calls.map((call) => call[0]).sort()).toEqual(
    [
      'character-graph:bootstrap',
      'character-graph:context',
      'character-graph:query',
      'character-graph:cancel-read',
      'character-graph:open-evidence',
      'character-graph:open-character',
      'character-graph:read-characters',
      'character-graph:read-layout',
      'character-graph:read-recovery',
      'character-graph:selection-options',
      'character-graph:select-context',
      'character-graph:card-temporal-state',
    ].sort(),
  );
  await expect(
    handler('character-graph:context')(event, {
      projectId: 'p',
      requestId: 'r',
      mode: 'authored',
      readContext: { h: { kind: 'whole-book-author-plan' } },
    }),
  ).rejects.toThrow();
  await expect(
    handler('character-graph:query')(event, {
      projectId: 'p',
      requestId: 'r',
      focusNodeIds: ['guessed-card-id'],
    }),
  ).rejects.toThrow();
  await expect(
    handler('character-graph:card-temporal-state')(event, {
      requestId: 'r',
      cardId: 'card',
      context: {},
      budget: { maxWork: 1200, maxAssertions: 128, maxTokens: 16000 },
      readContext: {},
    }),
  ).rejects.toThrow();
  await expect(
    handler('character-graph:bootstrap')(event, {
      projectId: 'p',
      requestId: 'r',
      mode: 'history',
      horizonRef: 'forged',
    }),
  ).rejects.toThrow();
  await expect(
    handler('character-graph:selection-options')(event, {
      projectId: 'p',
      requestId: 'r',
      mode: 'history',
      readContext: {},
    }),
  ).rejects.toThrow();
  await expect(
    handler('character-graph:select-context')(event, {
      projectId: 'p',
      requestId: 'r',
      mode: 'belief',
      sourceRevision: 's',
      optionsRevision: 'o',
      horizonId: 'h',
      timeId: 't',
      viewpointId: 'v',
      sourceRefs: ['renderer-grant'],
    }),
  ).rejects.toThrow();
  expect(fixture.project).not.toHaveBeenCalled();
  expect(fixture.capture).not.toHaveBeenCalled();
  expect(native).not.toHaveBeenCalled();
});

it('routes both selection reads through the same current native capture and releases unavailable requests', async () => {
  const failure = new Error('actual-native-owner-unavailable');
  const native = vi.fn(async () => {
    throw failure;
  });
  registerCharacterGraphReadIpc({
    getMainWindow: () => null,
    rendererDocumentUrl: 'file:///controlled/index.html',
    captureNativeGraph: native,
  });
  await expect(
    handler('character-graph:selection-options')(event, {
      projectId: 'p',
      requestId: 'same',
      mode: 'history',
      horizonId: 'h',
    }),
  ).rejects.toBe(failure);
  await expect(
    handler('character-graph:select-context')(event, {
      projectId: 'p',
      requestId: 'same',
      mode: 'belief',
      sourceRevision: 's',
      optionsRevision: 'o',
      horizonId: 'h',
      timeId: 't',
      viewpointId: 'v',
    }),
  ).rejects.toBe(failure);
  expect(fixture.capture).toHaveBeenCalledWith(event, '/controlled/work');
  expect(native).toHaveBeenCalledTimes(2);
  expect(fixture.dispose).toHaveBeenCalledTimes(2);
});

it('propagates unavailable native ownership without an empty graph and releases failed read IDs/captures', async () => {
  const failure = new Error('actual-native-owner-unavailable');
  const native = vi.fn(async () => {
    throw failure;
  });
  registerCharacterGraphReadIpc({
    getMainWindow: () => null,
    rendererDocumentUrl: 'file:///controlled/index.html',
    captureNativeGraph: native,
  });
  const input = { projectId: 'p', requestId: 'same-id', mode: 'authored' };
  await expect(handler('character-graph:context')(event, input)).rejects.toBe(failure);
  await expect(handler('character-graph:context')(event, input)).rejects.toBe(failure);
  expect(fixture.capture).toHaveBeenCalledWith(event, '/controlled/work');
  expect(native).toHaveBeenCalledTimes(2);
  expect(fixture.dispose).toHaveBeenCalledTimes(2);
  await expect(
    handler('character-graph:cancel-read')(event, { projectId: 'p', requestId: 'same-id' }),
  ).resolves.toBeUndefined();
  expect(fixture.dispose).toHaveBeenCalledTimes(3);
});
