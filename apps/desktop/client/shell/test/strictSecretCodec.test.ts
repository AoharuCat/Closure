import { describe, expect, it, vi } from 'vitest';
vi.mock('electron', () => ({ safeStorage: {} }));
vi.mock('@closure/shell-core/logger', () => ({ getLogger: () => ({}) }));
import {
  createStrictSecretCodec,
  type StrictSecretStorage,
} from '@closure/media-research/research/strictSecretCodec';
import {
  createStrictXSecretCodec,
  XSecretEncryptionUnavailableError,
} from '@closure/media-research/research/searchBoostXAuth';
function storage(backend = 'gnome_libsecret'): StrictSecretStorage {
  return {
    isEncryptionAvailable: vi.fn(() => true),
    getSelectedStorageBackend: vi.fn(() => backend),
    encryptString: vi.fn((value: string) => Buffer.from(`v10${value}`)),
    decryptString: vi.fn((value: Buffer) => value.toString().slice(3)),
  } as StrictSecretStorage;
}
function mineru(value: StrictSecretStorage, platform: NodeJS.Platform = 'linux') {
  return createStrictSecretCodec({
    storage: value,
    platform,
    rejectUnknownBackend: true,
    unavailable: () => new Error('unavailable'),
    invalidFormat: () => new Error('invalid-format'),
  });
}
describe('strict codec policy seams, not proof of OS keyring availability', () => {
  it('preserves X public unavailable error and no plaintext fallback', () => {
    const value = storage();
    vi.mocked(value.isEncryptionAvailable).mockReturnValue(false);
    const codec = createStrictXSecretCodec(value, 'win32');
    expect(() => codec.encrypt('private')).toThrow(XSecretEncryptionUnavailableError);
    expect(() => codec.decrypt('plaintext')).toThrow('明文');
    expect(value.encryptString).not.toHaveBeenCalled();
  });
  it('preserves X Linux basic_text refusal before either transport call', () => {
    const value = storage('basic_text');
    const codec = createStrictXSecretCodec(value, 'linux');
    expect(() => codec.encrypt('private')).toThrow('明文');
    expect(() => codec.decrypt('private')).toThrow('明文');
    expect(value.encryptString).not.toHaveBeenCalled();
    expect(value.decryptString).not.toHaveBeenCalled();
  });
  it.each(['win32', 'darwin', 'linux'] as const)(
    'preserves X usable-backend round trip on %s',
    (platform) => {
      const value = storage();
      const codec = createStrictXSecretCodec(value, platform);
      expect(codec.decrypt(codec.encrypt('private'))).toBe('private');
      expect(value.getSelectedStorageBackend).toHaveBeenCalledTimes(platform === 'linux' ? 2 : 0);
    },
  );
  it('fails closed on Linux unknown backend for both X and MinerU (CR-waves-acd-8)', () => {
    const value = storage('unknown');
    expect(() => createStrictXSecretCodec(value, 'linux').encrypt('private')).toThrow(
      XSecretEncryptionUnavailableError,
    );
    expect(mineru(value).available()).toBe(false);
    expect(() => mineru(value).encrypt('private')).toThrow('unavailable');
    expect(value.encryptString).not.toHaveBeenCalled();
  });
  it.each(['basic_text', 'unknown', 'future_backend'])(
    'MinerU refuses Linux %s before crypto transport',
    (backend) => {
      const value = storage(backend);
      expect(() => mineru(value).decrypt('djEwcHJpdmF0ZQ==')).toThrow('unavailable');
      expect(value.decryptString).not.toHaveBeenCalled();
    },
  );
  it.each(['gnome_libsecret', 'kwallet', 'kwallet5', 'kwallet6'])(
    'MinerU accepts protected Linux %s codec behavior',
    (backend) => {
      const codec = mineru(storage(backend));
      expect(codec.available()).toBe(true);
      expect(codec.decrypt(codec.encrypt('private'))).toBe('private');
    },
  );
  it('preserves strict canonical base64 and v10/v11 framing rejection', () => {
    const value = storage();
    const codec = createStrictXSecretCodec(value, 'win32');
    for (const encoded of [
      'plaintext',
      Buffer.from('v09secret').toString('base64'),
      'djEwcHJpdmF0ZQ==\n',
    ])
      expect(() => codec.decrypt(encoded)).toThrow('加密格式');
    expect(value.decryptString).not.toHaveBeenCalled();
    expect(codec.encrypt('')).toBe('');
    expect(codec.decrypt('')).toBe('');
  });
});
