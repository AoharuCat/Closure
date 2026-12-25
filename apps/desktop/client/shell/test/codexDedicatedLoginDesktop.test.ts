import { resolve, join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  path: vi.fn(),
  managed: vi.fn(),
  dedicated: vi.fn(),
  encrypt: vi.fn(),
  decrypt: vi.fn(),
  available: vi.fn(),
  backend: vi.fn(() => 'gnome_libsecret'),
  close: vi.fn(),
}));
vi.mock('electron', () => ({
  app: { getPath: m.path },
  safeStorage: {
    isEncryptionAvailable: m.available,
    encryptString: m.encrypt,
    decryptString: m.decrypt,
    getSelectedStorageBackend: m.backend,
  },
}));
vi.mock('@closure/pi-runtime-host/runtime/cliBridge/codex/managedAuth', () => ({
  createCodexManagedAuthService: m.managed,
}));
vi.mock('@closure/pi-runtime-host/runtime/cliBridge/codex/dedicatedLogin', () => ({
  createCodexDedicatedLoginService: m.dedicated,
}));

beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  m.path.mockReturnValue(resolve('owned-private-app'));
  m.dedicated.mockReturnValue({ close: m.close });
  m.close.mockResolvedValue(undefined);
});
describe('desktop dedicated login owner', () => {
  it('is lazy, uses the private App path and mandatory codec, and does not resolve the rotating owner eagerly', async () => {
    const module = await import('../main/runtime/cliBridge/codexManagedAuthDesktop');
    expect(m.path).not.toHaveBeenCalled();
    expect(module.closeDesktopCodexDedicatedLogin()).toBeUndefined();
    expect(() => module.getDesktopCodexDedicatedLogin()).toThrow('codex-login-invalid-operation');
    const port = { capture: vi.fn(), assertCurrent: vi.fn(), attach: vi.fn() };
    module.installDesktopCodexLoginConnections(port);
    expect(module.getDesktopCodexDedicatedLogin()).toBe(module.getDesktopCodexDedicatedLogin());
    expect(m.dedicated).toHaveBeenCalledOnce();
    expect(m.managed).not.toHaveBeenCalled();
    const options = m.dedicated.mock.calls[0][0];
    expect(options.directory).toBe(join(resolve('owned-private-app'), 'codex-dedicated-auth'));
    expect(options.connections).toBe(port);
    expect(options.managedAuth).toBe(module.getDesktopCodexManagedAuth);
    m.available.mockReturnValue(false);
    expect(options.codec.available()).toBe(false);
    expect(() => options.codec.encrypt('synthetic')).toThrow(/unavailable|refusing plaintext/i);
    expect(m.encrypt).not.toHaveBeenCalled();
    m.available.mockReturnValue(true);
    m.backend.mockReturnValue('gnome_libsecret');
    m.encrypt.mockReturnValue(Buffer.from('cipher'));
    expect(options.codec.encrypt('synthetic')).toEqual(Buffer.from('cipher'));
    expect(m.encrypt).toHaveBeenCalledExactlyOnceWith('synthetic');
    await module.closeDesktopCodexDedicatedLogin();
    expect(m.close).toHaveBeenCalledOnce();
  });
});
