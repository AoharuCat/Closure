import {
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rmBestEffort } from './rmBestEffort';

const storageState = vi.hoisted(() => ({
  available: true,
  backend: 'gnome_libsecret',
  encryptString: vi.fn((plaintext: string) => Buffer.from(`v10${plaintext}`, 'utf-8')),
  decryptString: vi.fn((buf: Buffer) => {
    const raw = buf.toString('utf-8');
    if (!raw.startsWith('v10') && !raw.startsWith('v11')) {
      throw new Error('invalid native ciphertext');
    }
    return raw.slice(3);
  }),
}));

vi.mock('electron', () => ({
  safeStorage: {
    isEncryptionAvailable: () => storageState.available,
    getSelectedStorageBackend: () => storageState.backend,
    encryptString: storageState.encryptString,
    decryptString: storageState.decryptString,
  },
}));

import {
  STRICT_VAULT_CIPHERTEXT_PREFIX,
  StrictSecretVault,
  StrictSecretVaultError,
  assertNoSecretLeakInDto,
  createSessionEphemeralSecretStore,
  createStrictSecretVault,
  decryptSecret,
  encryptSecret,
  getOsEncryptionDiagnostics,
  isStrongOsEncryptionAvailable,
  readVaultFileSync,
  registerSecretRevealObserver,
  writeVaultFileSync,
} from '@closure/shell-core/security/strictSecretVault';
import { FileBackedCredentialStore, createStrictMcpSecretCodec } from '@closure/pi-runtime-host/mcp/oauthStore';
import { OpenRouterStore } from '@closure/pi-runtime-host/auth/openrouter/openrouterStore';

describe('Wave A1 · Unified StrictSecretVault', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), 'strict-secret-vault-'));
    storageState.available = true;
    storageState.backend = 'gnome_libsecret';
    storageState.encryptString.mockClear();
    storageState.decryptString.mockClear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmBestEffort(tmpDir);
  });

  it('rejects Linux basic_text and unknown backends while allowing strong OS keyrings', () => {
    expect(isStrongOsEncryptionAvailable({ platform: 'win32' })).toBe(true);
    expect(isStrongOsEncryptionAvailable({ platform: 'darwin' })).toBe(true);
    expect(isStrongOsEncryptionAvailable({ platform: 'linux' })).toBe(true);

    for (const weak of ['basic_text', 'unknown', '']) {
      storageState.backend = weak;
      expect(isStrongOsEncryptionAvailable({ platform: 'linux' })).toBe(false);
      expect(getOsEncryptionDiagnostics({ platform: 'linux' })).toMatchObject({
        available: false,
        reason: 'weak-linux-backend',
      });
      expect(() => encryptSecret('pst-super-secret', { platform: 'linux' })).toThrow(
        StrictSecretVaultError,
      );
      try {
        encryptSecret('pst-super-secret', { platform: 'linux' });
      } catch (err) {
        expect((err as StrictSecretVaultError).code).toBe('VAULT_WEAK_OS_BACKEND');
        expect(String(err)).not.toContain('pst-super-secret');
      }
    }

    storageState.backend = 'kwallet6';
    expect(isStrongOsEncryptionAvailable({ platform: 'linux' })).toBe(true);
  });

  it('emits versioned csv1 ciphertext, round-trips cleanly, and supports legacy v10/v11 reads', () => {
    const encrypted = encryptSecret('pst-live-novelai-token');
    expect(encrypted.startsWith(STRICT_VAULT_CIPHERTEXT_PREFIX)).toBe(true);
    expect(encrypted).not.toContain('pst-live-novelai-token');
    expect(decryptSecret(encrypted)).toBe('pst-live-novelai-token');

    // Backward read of pre-vault raw Base64 Electron v10 payload
    const legacyV10 = Buffer.from('v10legacy-secret-key', 'utf-8').toString('base64');
    expect(decryptSecret(legacyV10)).toBe('legacy-secret-key');

    // Strict mode rejects unrecognized plaintext
    expect(() => decryptSecret('unencrypted-plain-key')).toThrow(StrictSecretVaultError);
  });

  it('fails closed without plaintext fallback when OS encryption is unavailable', () => {
    storageState.available = false;
    expect(isStrongOsEncryptionAvailable()).toBe(false);
    expect(() => encryptSecret('sk-secret-value')).toThrow(StrictSecretVaultError);
    try {
      encryptSecret('sk-secret-value');
    } catch (err) {
      expect((err as StrictSecretVaultError).code).toBe('VAULT_ENCRYPTION_UNAVAILABLE');
      expect((err as Error).cause).toBeUndefined();
      expect(String(err)).not.toContain('sk-secret-value');
    }
    expect(storageState.encryptString).not.toHaveBeenCalled();
  });

  it('provides explicit RAM-only session ephemeral secret storage without disk writes', () => {
    const ephemeral = createSessionEphemeralSecretStore();
    ephemeral.set('studio-proxy', 'password', 'ram-only-pass');
    expect(ephemeral.has('studio-proxy', 'password')).toBe(true);
    expect(ephemeral.get('studio-proxy', 'password')).toBe('ram-only-pass');
    ephemeral.clearNamespace('studio-proxy');
    expect(ephemeral.has('studio-proxy', 'password')).toBe(false);
  });

  it('enforces lstat non-symlink checks, size cap, and atomic writes for vault files', () => {
    const file = path.join(tmpDir, 'vault', 'cred.json');
    writeVaultFileSync(file, '{"ok":true}');
    expect(readVaultFileSync(file)).toBe('{"ok":true}');

    if (process.platform !== 'win32') {
      expect(statSync(file).mode & 0o777).toBe(0o600);
    }

    // Oversized file rejection
    const bigFile = path.join(tmpDir, 'big.json');
    writeFileSync(bigFile, 'x'.repeat(2048), 'utf-8');
    expect(() => readVaultFileSync(bigFile, { maxBytes: 1024 })).toThrow(StrictSecretVaultError);

    // Symlink rejection (when OS permits symlink creation)
    const targetFile = path.join(tmpDir, 'real.json');
    const linkFile = path.join(tmpDir, 'link.json');
    writeFileSync(targetFile, '{"secret":1}', 'utf-8');
    let symlinkCreated = false;
    try {
      symlinkSync(targetFile, linkFile);
      symlinkCreated = true;
    } catch {
      // Unprivileged Windows environments may disallow file symlinks
    }
    if (symlinkCreated) {
      expect(() => readVaultFileSync(linkFile)).toThrow(StrictSecretVaultError);
      expect(() => writeVaultFileSync(linkFile, '{"overwrite":true}')).toThrow(
        StrictSecretVaultError,
      );
    }
  });

  it('notifies secret reveal observers on encrypt/decrypt and detects DTO secret leaks', () => {
    const observed: string[] = [];
    const unsubscribe = registerSecretRevealObserver((s) => observed.push(s));
    try {
      const enc = encryptSecret('pst-observed-secret-9999');
      expect(decryptSecret(enc)).toBe('pst-observed-secret-9999');
      expect(observed).toContain('pst-observed-secret-9999');
    } finally {
      unsubscribe();
    }

    expect(() => assertNoSecretLeakInDto({ host: '127.0.0.1', hasProxyAuth: true })).not.toThrow();

    expect(() =>
      assertNoSecretLeakInDto({ host: '127.0.0.1', password: 'secret-proxy-password' }),
    ).toThrow(StrictSecretVaultError);

    expect(() =>
      assertNoSecretLeakInDto(
        { message: 'connected with my-secret-pass-42' },
        { knownSecrets: ['my-secret-pass-42'] },
      ),
    ).toThrow(StrictSecretVaultError);

    expect(() => assertNoSecretLeakInDto({ preview: 'pst-1234567890abcdef' })).toThrow(
      StrictSecretVaultError,
    );
  });

  it('enforces Fail-Closed via StrictSecretVault in MCP OAuth store and OpenRouterStore', async () => {
    const mcpStore = new FileBackedCredentialStore({
      rootDir: path.join(tmpDir, 'mcp'),
      codec: createStrictMcpSecretCodec(),
    });
    await mcpStore.set('srv:1', { access_token: 'mcp-tok-1234' });
    expect(await mcpStore.get('srv:1')).toEqual({ access_token: 'mcp-tok-1234' });

    storageState.available = false;
    await expect(mcpStore.set('srv:2', { access_token: 'mcp-tok-fail' })).rejects.toThrow(
      StrictSecretVaultError,
    );

    const orStore = new OpenRouterStore({ modelDir: path.join(tmpDir, 'or') });
    expect(() => orStore.saveAuthorizedKey({ apiKey: 'sk-or-test-key' })).toThrow(/unavailable/i);

    storageState.available = true;
    const saved = orStore.saveAuthorizedKey({ apiKey: 'sk-or-test-key' });
    expect(saved.hasStoredKey).toBe(true);
    expect(orStore.readApiKey()).toBe('sk-or-test-key');
    const rawOnDisk = readFileSync(orStore.getFilePath(), 'utf-8');
    expect(rawOnDisk).toContain('csv1:');
    expect(rawOnDisk).not.toContain('sk-or-test-key');

    const vault = createStrictSecretVault();
    expect(vault.isAvailable()).toBe(true);
    mkdirSync(path.join(tmpDir, 'sub'), { recursive: true });
  });

  it('forwards strictLinuxBackendAllowlist in StrictSecretVault constructor (default true) and writes sync vault files via atomic temp+0o600 rename', () => {
    storageState.backend = 'custom_unrecognized_backend';
    const defaultVault = new StrictSecretVault({ platform: 'linux', env: { DISPLAY: ':0' } });
    const relaxedVault = new StrictSecretVault({
      platform: 'linux',
      strictLinuxBackendAllowlist: false,
    });
    const strictVault = new StrictSecretVault({
      platform: 'linux',
      strictLinuxBackendAllowlist: true,
      env: { DISPLAY: ':0' },
    });
    expect(defaultVault.isAvailable()).toBe(false);
    expect(isStrongOsEncryptionAvailable({ platform: 'linux', env: { DISPLAY: ':0' } })).toBe(
      false,
    );
    expect(relaxedVault.isAvailable()).toBe(true);
    expect(strictVault.isAvailable()).toBe(false);
    expect(() => defaultVault.encryptSecret('sk-secret-default-strict')).toThrow(
      /\[VAULT_WEAK_OS_BACKEND\]/,
    );
    expect(() => strictVault.encryptSecret('sk-secret-strict')).toThrow(StrictSecretVaultError);

    const vaultDir = path.join(tmpDir, 'sync-atomic');
    const targetFile = path.join(vaultDir, 'tokens.json');
    writeVaultFileSync(targetFile, '{"v":1}');
    writeVaultFileSync(targetFile, '{"v":2}');
    expect(readVaultFileSync(targetFile)).toBe('{"v":2}');
    expect(readdirSync(vaultDir)).toEqual(['tokens.json']);
  });

  it('returns structured KeyEncryptionDiagnostics and machine-prefixed errors for Linux desktop vs headless sessions', () => {
    // Strong Linux keyring returns ok/none
    storageState.backend = 'gnome_libsecret';
    expect(getOsEncryptionDiagnostics({ platform: 'linux', env: { DISPLAY: ':0' } })).toEqual({
      available: true,
      platform: 'linux',
      backend: 'gnome_libsecret',
      reason: 'ok',
      remediationCode: 'none',
    });

    // Linux desktop with basic_text -> linux-keyring-unlock-required + [VAULT_WEAK_OS_BACKEND]
    storageState.backend = 'basic_text';
    const desktopDiag = getOsEncryptionDiagnostics({ platform: 'linux', env: { DISPLAY: ':0' } });
    expect(desktopDiag).toMatchObject({
      available: false,
      platform: 'linux',
      backend: 'basic_text',
      reason: 'weak-linux-backend',
      remediationCode: 'linux-keyring-unlock-required',
    });
    expect(desktopDiag.guidance).toMatch(/GNOME Keyring|libsecret/i);
    expect(desktopDiag.guidance).toMatch(/KWallet/i);
    expect(() =>
      encryptSecret('sk-linux-desktop', { platform: 'linux', env: { DISPLAY: ':0' } }),
    ).toThrow(/^\[VAULT_WEAK_OS_BACKEND\]/);

    // Linux headless (neither DISPLAY nor WAYLAND_DISPLAY) -> linux-headless-session-only
    const headlessDiag = getOsEncryptionDiagnostics({ platform: 'linux', env: {} });
    expect(headlessDiag).toMatchObject({
      available: false,
      platform: 'linux',
      backend: 'basic_text',
      reason: 'weak-linux-backend',
      remediationCode: 'linux-headless-session-only',
    });
    expect(headlessDiag.guidance).toMatch(/headless/i);
    expect(() => encryptSecret('sk-linux-headless', { platform: 'linux', env: {} })).toThrow(
      /^\[VAULT_WEAK_OS_BACKEND\]/,
    );

    // Non-Linux safeStorage unavailable -> os-encryption-unavailable + [VAULT_ENCRYPTION_UNAVAILABLE]
    storageState.available = false;
    const winDiag = getOsEncryptionDiagnostics({ platform: 'win32', env: {} });
    expect(winDiag).toMatchObject({
      available: false,
      platform: 'win32',
      backend: null,
      reason: 'safe-storage-unavailable',
      remediationCode: 'os-encryption-unavailable',
    });
    expect(() => encryptSecret('sk-win-unavail', { platform: 'win32', env: {} })).toThrow(
      /^\[VAULT_ENCRYPTION_UNAVAILABLE\]/,
    );
  });
});
