import { join, resolve } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  create: vi.fn(),
  getPath: vi.fn(),
  available: vi.fn(),
  backend: vi.fn(),
  encrypt: vi.fn(),
  decrypt: vi.fn(),
}));
vi.mock('electron', () => ({
  app: { getPath: mocks.getPath },
  safeStorage: {
    isEncryptionAvailable: mocks.available,
    getSelectedStorageBackend: mocks.backend,
    encryptString: mocks.encrypt,
    decryptString: mocks.decrypt,
  },
}));
vi.mock('@closure/pi-runtime-host/runtime/cliBridge/codex/managedAuth', () => ({
  createCodexManagedAuthService: mocks.create,
}));

function onPlatform<T>(platform: string, run: () => T): T {
  const previous = Object.getOwnPropertyDescriptor(process, 'platform')!;
  try {
    Object.defineProperty(process, 'platform', { value: platform });
    return run();
  } finally {
    Object.defineProperty(process, 'platform', previous);
  }
}

beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  mocks.getPath.mockReturnValue(resolve('owned-private-user-data'));
  mocks.create.mockReturnValue(Object.freeze({ owner: 'synthetic-managed-owner' }));
});

async function resolveCodec() {
  const { getDesktopCodexManagedAuth } = await import(
    '../main/runtime/cliBridge/codexManagedAuthDesktop'
  );
  getDesktopCodexManagedAuth();
  return mocks.create.mock.calls[0][0].codec as {
    available(): boolean;
    encrypt(plaintext: string): Buffer;
    decrypt(ciphertext: Buffer): string;
  };
}

describe('desktop Codex managed-auth binding', () => {
  it('does no eager App or crypto work and shares one service at the selected private userData path', async () => {
    const { getDesktopCodexManagedAuth } = await import(
      '../main/runtime/cliBridge/codexManagedAuthDesktop'
    );
    expect(mocks.getPath).not.toHaveBeenCalled();
    expect(mocks.create).not.toHaveBeenCalled();
    const first = getDesktopCodexManagedAuth();
    expect(getDesktopCodexManagedAuth()).toBe(first);
    expect(mocks.getPath).toHaveBeenCalledExactlyOnceWith('userData');
    expect(mocks.create).toHaveBeenCalledOnce();
    expect(mocks.create.mock.calls[0][0].directory).toBe(
      join(resolve('owned-private-user-data'), 'codex-managed-auth'),
    );
    expect(mocks.available).not.toHaveBeenCalled();
    expect(mocks.backend).not.toHaveBeenCalled();
    expect(mocks.encrypt).not.toHaveBeenCalled();
    expect(mocks.decrypt).not.toHaveBeenCalled();
  });

  it('refuses unavailable encryption and does not consult a Linux-only backend on Windows or macOS', async () => {
    const codec = await resolveCodec();
    mocks.available.mockReturnValue(false);
    expect(onPlatform('linux', () => codec.available())).toBe(false);
    expect(mocks.backend).not.toHaveBeenCalled();
    mocks.available.mockReturnValue(true);
    for (const platform of ['win32', 'darwin'])
      expect(onPlatform(platform, () => codec.available())).toBe(true);
    expect(mocks.backend).not.toHaveBeenCalled();
  });

  it('refuses Linux plaintext, unresolved, and unrecognized backends while accepting known strong Linux backends', async () => {
    const codec = await resolveCodec();
    mocks.available.mockReturnValue(true);
    for (const backend of ['basic_text', 'unknown', 'future-secure-store']) {
      mocks.backend.mockReturnValue(backend);
      expect(onPlatform('linux', () => codec.available())).toBe(false);
    }
    for (const backend of ['gnome_libsecret', 'kwallet', 'kwallet5', 'kwallet6']) {
      mocks.backend.mockReturnValue(backend);
      expect(onPlatform('linux', () => codec.available())).toBe(true);
    }
  });

  it('delegates exact crypto inputs via StrictSecretVault, fails closed when unavailable, and sanitizes native errors', async () => {
    const codec = await resolveCodec(),
      ciphertext = Buffer.from('synthetic-ciphertext');
    // Fail-closed when encryption is unavailable
    mocks.available.mockReturnValue(false);
    expect(() => codec.encrypt('synthetic-secret')).toThrow(/unavailable|refusing plaintext/i);
    expect(() => codec.decrypt(ciphertext)).toThrow(/unavailable|refusing plaintext/i);
    expect(mocks.encrypt).not.toHaveBeenCalled();
    expect(mocks.decrypt).not.toHaveBeenCalled();

    // Available strong backend delegates through StrictSecretVault
    mocks.available.mockReturnValue(true);
    mocks.backend.mockReturnValue('gnome_libsecret');
    mocks.encrypt.mockReturnValue(ciphertext);
    mocks.decrypt.mockReturnValue('synthetic-secret');
    expect(codec.encrypt('synthetic-secret')).toBe(ciphertext);
    expect(mocks.encrypt).toHaveBeenCalledExactlyOnceWith('synthetic-secret');
    expect(codec.decrypt(ciphertext)).toBe('synthetic-secret');
    expect(mocks.decrypt.mock.calls[0][0]).toBe(ciphertext);

    // Native crypto failures are converted to StrictSecretVaultError without leaking plaintext
    const failure = new Error('native-keyring-error-echoing-synthetic-secret');
    mocks.encrypt.mockImplementation(() => {
      throw failure;
    });
    mocks.decrypt.mockImplementation(() => {
      throw failure;
    });
    expect(() => codec.encrypt('synthetic-secret')).toThrow(/Failed to encrypt secret buffer/);
    expect(() => codec.decrypt(ciphertext)).toThrow(/cannot be decrypted/);
  });
});
