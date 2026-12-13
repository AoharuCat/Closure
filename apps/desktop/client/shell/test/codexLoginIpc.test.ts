import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CodexConfigPublication } from '../main/runtime/cliBridge/codex/dedicatedPublication';

const m = vi.hoisted(() => ({
  handle: vi.fn(),
  appOn: vi.fn(),
  quit: vi.fn(),
  window: vi.fn(),
  get: vi.fn(),
  install: vi.fn(),
  close: vi.fn(),
  capture: vi.fn(),
  assert: vi.fn(),
  attach: vi.fn(),
  changed: vi.fn(),
  warn: vi.fn(),
  start: vi.fn(),
  status: vi.fn(),
  cancel: vi.fn(),
  closeOwner: vi.fn(),
  disconnect: vi.fn(),
  inspect: vi.fn(),
  publish: vi.fn(),
  discoverImage: vi.fn(),
}));
vi.mock('electron', () => ({
  ipcMain: { handle: m.handle },
  app: { on: m.appOn, quit: m.quit },
  BrowserWindow: { fromWebContents: m.window },
}));
vi.mock('../main/logger', () => ({ getLogger: () => ({ warn: m.warn }) }));
vi.mock('../main/db/index', () => ({ closeDb: () => undefined }));
vi.mock('../main/runtime/cliBridge/codexManagedAuthDesktop', () => ({
  getDesktopCodexDedicatedLogin: m.get,
  installDesktopCodexLoginConnections: m.install,
  closeDesktopCodexDedicatedLogin: m.close,
}));
vi.mock('../main/ipc/configIpc', () => ({
  readSavedCodexLoginConnection: m.capture,
  assertSavedCodexLoginConnection: m.assert,
  attachCodexLoginConfigRef: m.attach,
  inspectCodexConfigPublication: m.inspect,
  setCodexLoginConnectionChangeHandler: m.changed,
}));

vi.mock('../main/runtime/cliBridge/codex/imageDiscovery', () => ({
  discoverCodexImageCatalog: m.discoverImage,
}));

const handle = 'operation-owned-1234567890';
const input = { providerId: 'saved', actionId: 'action-owned-1234567890' };
const operation = { providerId: 'saved', handle };
const view = () => ({
  ...operation,
  state: 'authorizing',
  verificationUrl: 'https://auth.openai.com/codex/device',
  userCode: 'ONCE-ONLY',
  expiresAt: Date.now() + 1000,
});
function sender() {
  return Object.assign(new EventEmitter(), { mainFrame: {}, isDestroyed: () => false });
}
function event(owner = sender()) {
  return { sender: owner, senderFrame: owner.mainFrame };
}
function rpc(channel: string) {
  return m.handle.mock.calls.find(([name]) => name === channel)![1] as (
    event: unknown,
    value: unknown,
  ) => Promise<any>;
}
async function register() {
  const module = await import('../main/ipc/codexLoginIpc');
  module.registerCodexLoginIpc();
  return module;
}

beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  m.window.mockReturnValue({ isDestroyed: () => false });
  m.get.mockReturnValue({
    start: m.start,
    status: m.status,
    cancel: m.cancel,
    closeOwner: m.closeOwner,
    disconnect: m.disconnect,
    publishConnectionChanges: m.publish,
  });
  m.publish.mockImplementation(async (_proofs, publish: () => void) => {
    publish();
  });
  m.start.mockImplementation(async () => view());
  m.status.mockResolvedValue({ ...operation, state: 'connected' });
  m.cancel.mockResolvedValue({ ...operation, state: 'cancelled' });
  m.closeOwner.mockResolvedValue(undefined);
  m.disconnect.mockResolvedValue(undefined);
});

describe('main dedicated Codex Settings boundary', () => {
  it('exposes only image login/catalog channels and resolves the catalog from the actual saved Main selection', async () => {
    await register();
    expect(m.handle.mock.calls.map(([name]) => name)).not.toContain('codexLogin:start');
    const saved = {
      providerId: 'saved',
      selectionRevision: 'saved-image-selection',
      executable: 'C:/owned/codex.exe',
      configRef: 'codex-dedicated:v1:image-owned-source-12345',
    };
    m.capture.mockReturnValue(saved);
    const catalog = {
      protocol: 'codex-cli',
      checkedAt: 1,
      status: 'catalog',
      models: [{ id: 'image-model', name: 'Image target', availability: 'catalog' }],
    };
    m.discoverImage.mockResolvedValue(catalog);
    await expect(rpc('codexImage:discover')(event(), { providerId: 'saved' })).resolves.toEqual(
      catalog,
    );
    expect(m.discoverImage).toHaveBeenCalledExactlyOnceWith(saved, expect.any(AbortSignal));
    expect(m.assert).toHaveBeenCalledExactlyOnceWith(saved, expect.any(AbortSignal));
    expect(m.get).not.toHaveBeenCalled();
    await expect(
      rpc('codexImage:discover')(event(), { providerId: 'saved', executable: 'C:/forged.exe' }),
    ).rejects.toThrow();
    expect(m.discoverImage).toHaveBeenCalledTimes(1);
  });
  it('registers exactly once and injects main saved-connection ports without creating a credential service', async () => {
    const module = await register();
    module.registerCodexLoginIpc();
    expect(m.handle.mock.calls.map(([name]) => name)).toEqual([
      'codexImage:discover',
      'codexImageLogin:start',
      'codexImageLogin:status',
      'codexImageLogin:cancel',
    ]);
    expect(m.get).not.toHaveBeenCalled();
    const port = m.install.mock.calls[0][0],
      signal = new AbortController().signal;
    m.capture.mockReturnValue({ providerId: 'saved', selectionRevision: 'saved-private-revision' });
    const snapshot = await port.capture('saved', signal);
    await port.assertCurrent(snapshot, signal);
    await port.attach(snapshot, 'codex-dedicated:v1:source-owned-12345678', signal);
    expect(m.capture).toHaveBeenCalledExactlyOnceWith('saved', signal);
    expect(m.assert).toHaveBeenCalledExactlyOnceWith(snapshot, signal);
    expect(m.attach).toHaveBeenCalledExactlyOnceWith(
      snapshot,
      'codex-dedicated:v1:source-owned-12345678',
      signal,
    );
  });

  it('rejects renderer-supplied source authority and subframes before service resolution', async () => {
    await register();
    await expect(
      rpc('codexImageLogin:start')(event(), { ...input, issuer: 'https://evil.test' }),
    ).rejects.toThrow();
    await expect(
      rpc('codexImageLogin:start')({ ...event(), senderFrame: {} }, input),
    ).rejects.toThrow('codex-login-invalid-operation');
    expect(m.get).not.toHaveBeenCalled();
  });

  it('binds start/status/cancel to the same document, while another window gets another owner', async () => {
    await register();
    const first = event();
    await rpc('codexImageLogin:start')(first, input);
    await rpc('codexImageLogin:status')(first, operation);
    await rpc('codexImageLogin:cancel')(first, operation);
    const owner = m.start.mock.calls[0][1];
    expect(m.status).toHaveBeenCalledExactlyOnceWith(operation, owner);
    expect(m.cancel).toHaveBeenCalledExactlyOnceWith(operation, owner);
    await rpc('codexImageLogin:start')(event(), input);
    expect(m.start.mock.calls[1][1]).not.toBe(owner);
  });

  it('closes only the old document on navigation, and installs listeners once across reloads', async () => {
    await register();
    const a = event(),
      b = event();
    await rpc('codexImageLogin:start')(a, input);
    await rpc('codexImageLogin:start')(b, input);
    const oldOwner = m.start.mock.calls[0][1],
      otherOwner = m.start.mock.calls[1][1];
    a.sender.emit('did-start-navigation', {}, 'about:blank', false, true);
    expect(m.closeOwner).toHaveBeenCalledExactlyOnceWith(oldOwner);
    a.sender.mainFrame = {};
    a.senderFrame = a.sender.mainFrame;
    await rpc('codexImageLogin:start')(a, input);
    expect(m.start.mock.calls[2][1]).not.toBe(oldOwner);
    expect(a.sender.listenerCount('did-start-navigation')).toBe(1);
    a.sender.emit('destroyed');
    expect(m.closeOwner.mock.calls.map(([owner]) => owner)).not.toContain(otherOwner);
  });

  it('strips unexpected secret fields and unsafe URLs, including a failing cleanup, from IPC failures', async () => {
    await register();
    m.start.mockResolvedValue({
      ...view(),
      verificationUrl: 'https://evil.test',
      access_token: 'synthetic-secret',
    });
    m.closeOwner.mockRejectedValue(new Error('synthetic-secret-cleanup'));
    await expect(rpc('codexImageLogin:start')(event(), input)).rejects.toThrow(
      /^codex-login-official-login-failed$/,
    );
    expect(m.warn).toHaveBeenCalledExactlyOnceWith('Codex sign-in owner cleanup failed');
  });

  it('does not return a foreign handle or service error text on status', async () => {
    await register();
    m.status.mockResolvedValue({
      ...operation,
      handle: 'other-operation-12345678',
      state: 'connected',
    });
    await expect(rpc('codexImageLogin:status')(event(), operation)).rejects.toThrow(
      /^codex-login-invalid-operation$/,
    );
    m.status.mockRejectedValue(new Error('synthetic-secret-official-error'));
    await expect(rpc('codexImageLogin:status')(event(), operation)).rejects.toThrow(
      /^codex-login-invalid-operation$/,
    );
  });

  it('delegates only actual dedicated publication proofs and never disconnects before publication', async () => {
    await register();
    const change = m.changed.mock.calls[0][0] as (
      proofs: readonly CodexConfigPublication[],
      publish: () => void,
    ) => Promise<void>;
    const publish = vi.fn();
    await change([], publish);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(m.get).not.toHaveBeenCalled();
    const proof: CodexConfigPublication = {
      providerId: 'saved',
      nonce: '00000000-0000-0000-0000-000000000001',
      before: { protocol: 'codex-cli', configRef: 'codex-dedicated:v1:source-owned-12345678' },
      after: null,
      originalFile: { dev: '1', ino: '2', size: '3', mtimeNs: '4' },
    };
    await change([proof], publish);
    expect(m.publish).toHaveBeenCalledExactlyOnceWith([proof], publish);
    expect(publish).toHaveBeenCalledTimes(2);
    expect(m.disconnect).not.toHaveBeenCalled();
  });

  it('drains an active service once before quitting without initializing an unused service', async () => {
    await register();
    const quit = m.appOn.mock.calls.find(([name]) => name === 'will-quit')![1];
    const empty = { preventDefault: vi.fn() };
    quit(empty);
    expect(empty.preventDefault).not.toHaveBeenCalled();
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    m.close.mockReturnValue(pending);
    const active = { preventDefault: vi.fn() };
    quit(active);
    quit(active);
    expect(active.preventDefault).toHaveBeenCalledTimes(2);
    expect(m.quit).not.toHaveBeenCalled();
    finish();
    await pending;
    await Promise.resolve();
    await Promise.resolve();
    expect(m.quit).toHaveBeenCalledOnce();
  });
});
