import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron';
import type {
  ChatGPTActionResult,
  ChatGPTDesktopApi,
} from '@closure/shared-contracts/contracts/chatgpt';
import type { ChatGPTService } from '@closure/pi-runtime-host/auth/chatgpt/service';

const electron = vi.hoisted(() => ({
  handle: vi.fn(),
  removeHandler: vi.fn(),
  on: vi.fn(),
  removeListener: vi.fn(),
  quit: vi.fn(),
}));
vi.mock('electron', () => ({
  ipcMain: { handle: electron.handle, removeHandler: electron.removeHandler },
  app: { on: electron.on, removeListener: electron.removeListener, quit: electron.quit },
}));
const diagnostics = vi.hoisted(() => vi.fn());
vi.mock('@closure/shell-core/logger', () => ({ getLogger: () => ({ warn: diagnostics }) }));
vi.mock('@closure/storage-engine/db', () => ({ closeDb: () => undefined }));
import { registerChatGPTIpc } from '../main/ipc/chatgptIpc';

const document = 'file:///fixture/renderer/index.html';
const result: ChatGPTActionResult = {
  ok: true,
  snapshot: { planNoticeRequired: false, connections: [], catalog: { status: 'idle', models: [] } },
};
const id = '00000000-0000-4000-8000-000000000001';
let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  dispose = undefined;
});
beforeEach(() => vi.clearAllMocks());
function fixture() {
  const sender = Object.assign(new EventEmitter(), {
    id: 7,
    isDestroyed: () => false,
    mainFrame: { url: document },
    getURL: () => document,
  });
  const window = { webContents: sender, isDestroyed: () => false } as unknown as BrowserWindow;
  const api = Object.fromEntries(
    [
      'getChatGPTSnapshot',
      'startChatGPTLogin',
      'cancelChatGPTLogin',
      'selectChatGPTConnection',
      'disconnectChatGPTConnection',
      'deleteChatGPTConnection',
      'refreshChatGPTModels',
      'openChatGPTUsage',
      'acknowledgeChatGPTPlanNotice',
    ].map((method) => [method, vi.fn().mockResolvedValue(result)]),
  ) as unknown as ChatGPTDesktopApi;
  const service = {
    forOwner: vi.fn().mockReturnValue(api),
    cancelOwner: vi.fn(),
    close: vi.fn().mockResolvedValue(undefined),
  } as unknown as ChatGPTService;
  dispose = registerChatGPTIpc(
    () => window,
    document,
    () => service,
  );
  const handlers = new Map(
    electron.handle.mock.calls.map(([channel, handler]) => [channel, handler]),
  );
  const event = { sender, senderFrame: sender.mainFrame } as unknown as IpcMainInvokeEvent;
  return { sender, api, service, event, handlers };
}

describe('ChatGPT IPC trust boundary', () => {
  it('registers each fixed capability once and validates its input', async () => {
    const { handlers, event, api } = fixture();
    expect(handlers.size).toBe(9);
    await expect(handlers.get('chatgpt:login')!(event, { enablePlan: true })).resolves.toEqual(
      result,
    );
    expect(api.startChatGPTLogin).toHaveBeenCalledWith({ enablePlan: true });
    await expect(
      handlers.get('chatgpt:login')!(event, { accessToken: 'fixture-secret' }),
    ).resolves.toEqual({ ok: false, error: 'invalid-input' });
    await expect(
      handlers.get('chatgpt:select')!(event, {
        connectionId: id,
        baseUrl: 'https://untrusted.example',
      }),
    ).resolves.toEqual({ ok: false, error: 'invalid-input' });
    expect(api.selectChatGPTConnection).not.toHaveBeenCalled();
    await expect(handlers.get('chatgpt:acknowledge-plan-notice')!(event)).resolves.toEqual(result);
    expect(api.acknowledgeChatGPTPlanNotice).toHaveBeenCalledExactlyOnceWith();
  });

  it('rejects a foreign document or subframe before calling the service', async () => {
    const { handlers, event, api } = fixture();
    await expect(
      handlers.get('chatgpt:snapshot')!(
        { ...event, senderFrame: { url: 'https://untrusted.example' } },
        undefined,
      ),
    ).rejects.toThrow('chatgpt-untrusted-sender');
    expect(api.getChatGPTSnapshot).not.toHaveBeenCalled();
    expect(diagnostics).toHaveBeenCalledWith(
      { phase: 'ipc-trust', code: 'operation-failed' },
      'ChatGPT action failed',
    );
  });

  it('returns no unexpected fields or endpoint exception text', async () => {
    const { handlers, event, api } = fixture();
    vi.mocked(api.getChatGPTSnapshot).mockResolvedValue({
      ...result,
      token: 'fixture-secret',
    } as ChatGPTActionResult);
    await expect(handlers.get('chatgpt:snapshot')!(event)).resolves.toEqual({
      ok: false,
      error: 'invalid-response',
    });
    vi.mocked(api.getChatGPTSnapshot).mockRejectedValue(
      new Error('endpoint body contains fixture-secret'),
    );
    await expect(handlers.get('chatgpt:snapshot')!(event)).resolves.toEqual({
      ok: false,
      error: 'operation-failed',
    });
    expect(diagnostics).toHaveBeenCalledWith(
      { phase: 'ipc-response', code: 'invalid-response' },
      'ChatGPT action failed',
    );
    expect(diagnostics).toHaveBeenCalledWith(
      { phase: 'ipc-action', code: 'operation-failed' },
      'ChatGPT action failed',
    );
    expect(JSON.stringify(diagnostics.mock.calls)).not.toContain('fixture-secret');
    expect(
      diagnostics.mock.calls.every(
        ([fields]) => Object.keys(fields).sort().join(',') === 'code,phase',
      ),
    ).toBe(true);
  });

  it('binds attempts to the verified owner and invalidates on navigation and destruction', async () => {
    const { handlers, event, sender, service } = fixture();
    await handlers.get('chatgpt:snapshot')!(event);
    expect(service.forOwner).toHaveBeenCalledWith('7');
    sender.emit('did-start-navigation', {}, 'https://elsewhere.example', false, true);
    sender.emit('destroyed');
    expect(service.cancelOwner).toHaveBeenCalledWith('7');
  });

  it('leaves application shutdown and service draining to the shared Main quit barrier', async () => {
    const { handlers, event, service } = fixture();
    await handlers.get('chatgpt:snapshot')!(event);
    expect(electron.on).not.toHaveBeenCalled();
    expect(electron.quit).not.toHaveBeenCalled();
    dispose?.();
    dispose = undefined;
    expect(service.close).not.toHaveBeenCalled();
    expect(service.cancelOwner).toHaveBeenCalledWith('7');
    expect(electron.removeHandler).toHaveBeenCalledTimes(9);
  });
});
