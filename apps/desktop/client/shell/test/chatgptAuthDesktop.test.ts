import { afterEach, describe, expect, it, vi } from 'vitest';
const storage = vi.hoisted(() => ({
  enabled: true,
  backend: 'gnome_libsecret',
  encrypt: vi.fn((s: string) => Buffer.from(`protected:${s}`)),
  decrypt: vi.fn((s: Buffer) => s.toString().slice('protected:'.length)),
}));
vi.mock('electron', () => ({
  safeStorage: {
    isEncryptionAvailable: () => storage.enabled,
    getSelectedStorageBackend: () => storage.backend,
    encryptString: storage.encrypt,
    decryptString: storage.decrypt,
  },
}));
import { createDesktopChatGPTCodec } from '@closure/pi-runtime-host/auth/chatgpt/desktop';
afterEach(() => {
  vi.unstubAllGlobals();
  storage.enabled = true;
  storage.backend = 'gnome_libsecret';
});
describe('desktop strict secret codec', () => {
  it('uses Electron protection without a plaintext substitute', () => {
    const codec = createDesktopChatGPTCodec();
    expect(codec.available()).toBe(true);
    expect(codec.decrypt(codec.encrypt('synthetic-token'))).toBe('synthetic-token');
    expect(storage.encrypt).toHaveBeenCalledWith('synthetic-token');
    storage.enabled = false;
    expect(codec.available()).toBe(false);
  });
  it.each(['basic_text', 'unknown'])('rejects Linux unprotected backend %s', (backend) => {
    const actualProcess = process;
    vi.stubGlobal(
      'process',
      new Proxy(actualProcess, {
        get(target, property) {
          return property === 'platform' ? 'linux' : Reflect.get(target, property);
        },
      }),
    );
    storage.backend = backend;
    expect(createDesktopChatGPTCodec().available()).toBe(false);
  });
});
