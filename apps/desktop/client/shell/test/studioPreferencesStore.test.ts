import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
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
      throw new Error('invalid ciphertext');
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
  buildAccountAndGenerationStatus,
  getStudioNetworkSettings,
  migrateAndScrubLegacyStudioPreferencesFile,
  readNovelAiCredentialFromMainVault,
  recordVerifiedNovelAiSubscription,
  resetStudioPreferencesCacheForTest,
  resolveStudioProxyPasswordInternal,
  saveStudioAccount,
  saveStudioNetworkSettings,
  saveStudioRelayAccount,
  testStudioNetworkSettings,
} from '@closure/media-research/imageStudio/studioPreferencesStore';
import {
  STRICT_VAULT_CIPHERTEXT_PREFIX,
  StrictSecretVaultError,
  sessionEphemeralSecrets,
} from '@closure/shell-core/security/strictSecretVault';

describe('Wave A1 · studioPreferencesStore zero-plaintext & no fake Opus', () => {
  let appDataDir: string;
  const origAppDataDir = process.env.CLOSURE_APP_DATA_DIR;

  beforeEach(() => {
    appDataDir = mkdtempSync(path.join(os.tmpdir(), 'studio-prefs-vault-'));
    process.env.CLOSURE_APP_DATA_DIR = appDataDir;
    storageState.available = true;
    storageState.backend = 'gnome_libsecret';
    storageState.encryptString.mockClear();
    storageState.decryptString.mockClear();
    sessionEphemeralSecrets.clearAll();
    resetStudioPreferencesCacheForTest();
  });

  afterEach(() => {
    resetStudioPreferencesCacheForTest();
    sessionEphemeralSecrets.clearAll();
    if (origAppDataDir === undefined) delete process.env.CLOSURE_APP_DATA_DIR;
    else process.env.CLOSURE_APP_DATA_DIR = origAppDataDir;
    rmBestEffort(appDataDir);
  });

  it('never writes rawToken/rawKey/password to disk and strips password from all network DTOs', () => {
    const secretToken = 'pst-live-novelai-secret-abcdef123456';
    const secretProxyPass = 'P@ssw0rd-Proxy-Secret-99';

    const savedAccount = saveStudioAccount({
      token: secretToken,
      baseUrl: 'https://image.novelai.net',
      mode: 'official',
    });

    // Strict no-fake-Opus invariant (M-P1-05)
    expect(savedAccount.hasToken).toBe(true);
    expect(savedAccount.subscription).toBeNull();
    expect(savedAccount.subscriptionLabel).toBeNull();
    expect(savedAccount.balance).toBe(0);
    expect(savedAccount.opusFree).toBe(false);
    expect(JSON.stringify(savedAccount)).not.toContain(secretToken);

    const savedNet = saveStudioNetworkSettings({
      mode: 'custom',
      host: '127.0.0.1',
      port: '7890',
      username: 'alice',
      password: secretProxyPass,
    });
    expect(savedNet.hasProxyAuth).toBe(true);
    expect('password' in savedNet).toBe(false);
    expect('proxyPassword' in savedNet).toBe(false);
    expect('encryptedPassword' in savedNet).toBe(false);
    expect(JSON.stringify(savedNet)).not.toContain(secretProxyPass);

    const gotNet = getStudioNetworkSettings();
    expect(gotNet.hasProxyAuth).toBe(true);
    expect('password' in gotNet).toBe(false);
    expect('encryptedPassword' in gotNet).toBe(false);
    expect(JSON.stringify(gotNet)).not.toContain(secretProxyPass);

    const testedNet = testStudioNetworkSettings();
    expect(testedNet.ok).toBe(false);
    expect(testedNet.latencyMs).toBe(0);
    expect('password' in testedNet).toBe(false);
    expect('encryptedPassword' in testedNet).toBe(false);
    expect(JSON.stringify(testedNet)).not.toContain(secretProxyPass);

    // Main-process-only internal decryption still works
    expect(resolveStudioProxyPasswordInternal()).toBe(secretProxyPass);
    expect(readNovelAiCredentialFromMainVault()?.apiKey).toBe(secretToken);

    // Verify studio-preferences.json on disk contains ZERO plaintext secrets
    const prefsPath = path.join(appDataDir, 'studio-preferences.json');
    const diskJson = readFileSync(prefsPath, 'utf-8');
    expect(diskJson).not.toContain(secretToken);
    expect(diskJson).not.toContain(secretProxyPass);
    expect(diskJson).not.toContain('"rawToken"');
    expect(diskJson).not.toContain('"rawKey"');
    expect(diskJson).not.toContain('"password"');

    const parsed = JSON.parse(diskJson) as { network: { encryptedPassword?: string } };
    expect(parsed.network.encryptedPassword?.startsWith(STRICT_VAULT_CIPHERTEXT_PREFIX)).toBe(true);

    // Verify relay account save also never writes rawKey or rawToken
    const relayKey = 'pst-relay-key-9876543210abcd';
    const savedRelay = saveStudioRelayAccount({
      baseUrl: 'https://relay.example.invalid',
      apiKey: relayKey,
      enabled: true,
    });
    expect(savedRelay.subscription).toBeNull();
    expect(savedRelay.balance).toBe(0);
    expect(savedRelay.opusFree).toBe(false);
    const diskAfterRelay = readFileSync(prefsPath, 'utf-8');
    expect(diskAfterRelay).not.toContain(relayKey);
    expect(diskAfterRelay).not.toContain('"rawKey"');
  });

  it('fails closed when OS keyring is unavailable and supports explicit sessionOnly RAM mode', () => {
    storageState.available = false;

    expect(() => saveStudioAccount({ token: 'pst-never-plaintext-123456' })).toThrow(
      StrictSecretVaultError,
    );

    expect(() =>
      saveStudioNetworkSettings({
        mode: 'custom',
        host: '127.0.0.1',
        port: '8080',
        password: 'never-plaintext-password',
      }),
    ).toThrow(StrictSecretVaultError);

    // Explicit sessionOnly keeps proxy password in RAM only without writing disk plaintext
    const net = saveStudioNetworkSettings({
      mode: 'custom',
      host: '127.0.0.1',
      port: '8080',
      username: 'bob',
      password: 'ram-only-proxy-password',
      sessionOnly: true,
    });
    expect(net.hasProxyAuth).toBe(true);
    expect(resolveStudioProxyPasswordInternal()).toBe('ram-only-proxy-password');
    const disk = readFileSync(path.join(appDataDir, 'studio-preferences.json'), 'utf-8');
    expect(disk).not.toContain('ram-only-proxy-password');
    expect(disk).not.toContain('"password"');
  });

  it('automatically migrates and scrubs legacy ~/.orison/studio-preferences.json plaintext & fake Opus', () => {
    const legacyFile = path.join(appDataDir, 'studio-preferences.json');
    const legacyToken = 'pst-legacy-plain-token-11223344';
    const legacyProxyPwd = 'legacy-plain-proxy-pass';
    writeFileSync(
      legacyFile,
      JSON.stringify(
        {
          account: {
            hasToken: true,
            officialToken: true,
            mode: 'official',
            connectionMode: 'official',
            baseUrl: 'https://image.novelai.net',
            tokenPreview: 'pst-••••3344',
            rawToken: legacyToken,
            subscription: {
              active: true,
              tier: 3,
              tierName: 'Opus',
              isOpus: true,
              trainingStepsLeft: 10000,
              purchasedTrainingSteps: 0,
              totalAnlas: 10000,
              fixedAnlas: 10000,
            },
            subscriptionLabel: 'Opus',
            balance: 10000,
            opusFree: true,
            relay: {
              baseUrl: 'https://relay.example.invalid',
              hasKey: true,
              enabled: false,
              rawKey: legacyToken,
            },
          },
          network: {
            mode: 'custom',
            proxyMode: 'custom',
            host: '127.0.0.1',
            port: '7890',
            proxyUrl: 'http://127.0.0.1:7890',
            username: 'legacy-user',
            password: legacyProxyPwd,
            proxyUsername: 'legacy-user',
            hasProxyAuth: true,
          },
        },
        null,
        2,
      ),
      'utf-8',
    );

    const migration = migrateAndScrubLegacyStudioPreferencesFile(legacyFile);
    expect(migration.scrubbed).toBe(true);
    expect(migration.migratedFields).toEqual(
      expect.arrayContaining([
        'account.rawToken',
        'account.relay.rawKey',
        'account.unverifiedSubscription',
        'network.password',
      ]),
    );

    const scrubbedText = readFileSync(legacyFile, 'utf-8');
    expect(scrubbedText).not.toContain(legacyToken);
    expect(scrubbedText).not.toContain(legacyProxyPwd);
    expect(scrubbedText).not.toContain('"rawToken"');
    expect(scrubbedText).not.toContain('"rawKey"');
    expect(scrubbedText).not.toContain('"password"');

    // Migrated secrets remain usable through encrypted vault
    expect(readNovelAiCredentialFromMainVault()?.apiKey).toBe(legacyToken);
    expect(resolveStudioProxyPasswordInternal()).toBe(legacyProxyPwd);

    // Fake Opus 10,000 was wiped to unverified null/0/false
    const status = buildAccountAndGenerationStatus();
    expect(status.hasToken).toBe(true);
    expect(status.subscription).toBeNull();
    expect(status.balance).toBe(0);
    expect(status.opusFree).toBe(false);

    // Only a verified live snapshot sets real subscription/balance
    recordVerifiedNovelAiSubscription({
      active: true,
      tier: 2,
      tierName: 'Scroll',
      isOpus: false,
      trainingStepsLeft: 1000,
      purchasedTrainingSteps: 250,
      totalAnlas: 1250,
      fixedAnlas: 1000,
      verifiedAt: '2026-11-21T12:00:00.000Z',
    });
    const verifiedStatus = buildAccountAndGenerationStatus();
    expect(verifiedStatus.subscription?.tierName).toBe('Scroll');
    expect(verifiedStatus.balance).toBe(1250);
    expect(verifiedStatus.opusFree).toBe(false);
  });
});
