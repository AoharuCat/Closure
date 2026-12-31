import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stringifyFlatYaml } from '@closure/shared-contracts';
import { rmBestEffort } from './rmBestEffort';

const { safeStorage, handle, storageState } = vi.hoisted(() => {
  const storageState = {
    available: true,
    backend: 'gnome_libsecret',
  };
  const safeStorage = {
    isEncryptionAvailable: vi.fn(() => storageState.available),
    getSelectedStorageBackend: vi.fn(() => storageState.backend),
    encryptString: vi.fn((value: string) => Buffer.from(`v10${value}`, 'utf-8')),
    decryptString: vi.fn((buf: Buffer) => {
      const raw = buf.toString('utf-8');
      if (!raw.startsWith('v10') && !raw.startsWith('v11')) {
        throw new Error('invalid native ciphertext');
      }
      return raw.slice(3);
    }),
  };
  return {
    safeStorage,
    handle: vi.fn(),
    storageState,
  };
});

vi.mock('electron', () => ({
  safeStorage,
  ipcMain: { handle },
  app: { getPath: () => os.tmpdir(), isPackaged: true },
  dialog: { showOpenDialog: vi.fn() },
}));
vi.mock('@closure/shell-core/logger', () => ({
  getLogger: () => ({ warn: vi.fn(), info: vi.fn() }),
}));
vi.mock('../main/appMenu', () => ({ applyApplicationMenu: vi.fn() }));
vi.mock('../main/windowMaterialRuntime', () => ({
  applyNativeThemeSource: vi.fn(),
  applyWindowMaterialFromPrefs: vi.fn(),
  resolveWindowFromSender: vi.fn(),
}));
vi.mock('../main/research/researchSession', () => ({ getResearchSession: vi.fn() }));
vi.mock('@closure/storage-engine/db', () => ({ getDb: vi.fn(), isDbOpen: vi.fn(() => false) }));
vi.mock('@closure/storage-engine/db/embeddingSweepGate', () => ({
  isEmbeddingSweepInflight: vi.fn(() => false),
  runWithEmbeddingSweepGate: vi.fn(),
}));
vi.mock('@closure/shell-core/core/pathGuard', () => ({
  allowPath: vi.fn(),
  allowReadableStaticRoot: vi.fn(),
}));

import {
  SecretDecryptionError,
  StrictSecretVaultError,
  _setModelConfigDirForTest,
  decrypt,
  encrypt,
} from '@closure/shell-core/config/configPathsAndSecrets';
import { readModelConfigFromDisk } from '@closure/shell-core/config/modelConfigReaders';
import { registerConfigIpc } from '../main/ipc/configIpc';

const TEST_ROOT = mkdtempSync(path.join(os.tmpdir(), 'closure-config-ipc-'));
const MODEL_DIR = path.join(TEST_ROOT, 'model');
const originalPlatformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform');
const originalDisplay = process.env.DISPLAY;
const originalWayland = process.env.WAYLAND_DISPLAY;

function setProcessPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', {
    value: platform,
    configurable: true,
    writable: true,
    enumerable: true,
  });
}

function makeMainFrameEvent() {
  const mainFrame = { isDestroyed: () => false };
  return {
    sender: { id: 1, mainFrame, isDestroyed: () => false },
    senderFrame: mainFrame,
  };
}

function getRegisteredHandler(channel: string): (event?: unknown, ...args: unknown[]) => unknown {
  const match = handle.mock.calls.find(([ch]) => ch === channel);
  expect(match).toBeDefined();
  const listener = match![1] as (event: unknown, ...args: unknown[]) => unknown;
  return (event?: unknown, ...args: unknown[]) => listener(event ?? makeMainFrameEvent(), ...args);
}

describe('configIpc Linux diagnostics channel and Fail-Closed decrypt propagation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    storageState.available = true;
    storageState.backend = 'gnome_libsecret';
    safeStorage.decryptString.mockImplementation((buf: Buffer) => {
      const raw = buf.toString('utf-8');
      if (!raw.startsWith('v10') && !raw.startsWith('v11')) {
        throw new Error('invalid native ciphertext');
      }
      return raw.slice(3);
    });
    _setModelConfigDirForTest(MODEL_DIR);
    rmBestEffort(MODEL_DIR);
  });

  afterEach(() => {
    if (originalPlatformDescriptor) {
      Object.defineProperty(process, 'platform', originalPlatformDescriptor);
    }
    if (originalDisplay === undefined) delete process.env.DISPLAY;
    else process.env.DISPLAY = originalDisplay;
    if (originalWayland === undefined) delete process.env.WAYLAND_DISPLAY;
    else process.env.WAYLAND_DISPLAY = originalWayland;
  });

  afterAll(() => {
    _setModelConfigDirForTest(null);
    rmBestEffort(TEST_ROOT);
  });

  it('registers config:get-key-encryption-diagnostics via registerGuardedIpc and returns KeyEncryptionDiagnostics', async () => {
    registerConfigIpc();
    const diagHandler = getRegisteredHandler('config:get-key-encryption-diagnostics');

    setProcessPlatform('linux');
    process.env.DISPLAY = ':0';
    storageState.backend = 'gnome_libsecret';
    expect(await diagHandler()).toEqual({
      available: true,
      platform: 'linux',
      backend: 'gnome_libsecret',
      reason: 'ok',
      remediationCode: 'none',
    });

    storageState.backend = 'basic_text';
    expect(await diagHandler()).toMatchObject({
      available: false,
      platform: 'linux',
      backend: 'basic_text',
      reason: 'weak-linux-backend',
      remediationCode: 'linux-keyring-unlock-required',
    });

    delete process.env.DISPLAY;
    delete process.env.WAYLAND_DISPLAY;
    expect(await diagHandler()).toMatchObject({
      available: false,
      platform: 'linux',
      backend: 'basic_text',
      reason: 'weak-linux-backend',
      remediationCode: 'linux-headless-session-only',
    });
  });

  it('preserves StrictSecretVaultError VAULT_WEAK_OS_BACKEND and VAULT_ENCRYPTION_UNAVAILABLE in decrypt() without collapsing to SecretDecryptionError', () => {
    setProcessPlatform('linux');
    process.env.DISPLAY = ':0';
    storageState.backend = 'gnome_libsecret';
    const ciphertext = encrypt('sk-synthetic-linux-key');

    // Weak Linux backend (basic_text) must throw StrictSecretVaultError with [VAULT_WEAK_OS_BACKEND]
    storageState.backend = 'basic_text';
    let weakErr: unknown;
    try {
      decrypt(ciphertext);
    } catch (err) {
      weakErr = err;
    }
    expect(weakErr).toBeInstanceOf(StrictSecretVaultError);
    expect((weakErr as StrictSecretVaultError).code).toBe('VAULT_WEAK_OS_BACKEND');
    expect((weakErr as Error).message).toMatch(/^\[VAULT_WEAK_OS_BACKEND\]/);
    expect((weakErr as Error).message).not.toContain('sk-synthetic-linux-key');

    // Unavailable safeStorage must throw StrictSecretVaultError with [VAULT_ENCRYPTION_UNAVAILABLE]
    storageState.available = false;
    let unavailErr: unknown;
    try {
      decrypt(ciphertext);
    } catch (err) {
      unavailErr = err;
    }
    expect(unavailErr).toBeInstanceOf(StrictSecretVaultError);
    expect((unavailErr as StrictSecretVaultError).code).toBe('VAULT_ENCRYPTION_UNAVAILABLE');
    expect((unavailErr as Error).message).toMatch(/^\[VAULT_ENCRYPTION_UNAVAILABLE\]/);

    // Native decryptString failure (wrong profile key) still throws typed SecretDecryptionError
    storageState.available = true;
    storageState.backend = 'gnome_libsecret';
    safeStorage.decryptString.mockImplementation(() => {
      throw new Error('corrupted ciphertext');
    });
    expect(() => decrypt(ciphertext)).toThrow(SecretDecryptionError);
  });

  it('propagates VAULT_WEAK_OS_BACKEND Fail-Closed when reading encrypted model keys from disk', () => {
    setProcessPlatform('linux');
    process.env.DISPLAY = ':0';
    storageState.backend = 'gnome_libsecret';
    const ciphertext = encrypt('sk-disk-secret');

    const keysDir = path.join(MODEL_DIR, 'keys');
    mkdirSync(keysDir, { recursive: true });
    writeFileSync(
      path.join(keysDir, 'linux-key.yaml'),
      stringifyFlatYaml({
        id: 'linux-key',
        name: 'Linux Key',
        protocol: 'openai-compatible',
        baseUrl: 'https://api.example.invalid/v1',
        apiKey: ciphertext,
        'models.0.id': 'test-model',
        'models.0.alias': 'Test Model',
        'models.0.capability': 'text',
        'models.0.enabled': true,
      }),
      'utf8',
    );

    storageState.backend = 'basic_text';
    expect(() => readModelConfigFromDisk()).toThrow(StrictSecretVaultError);
    expect(() => readModelConfigFromDisk()).toThrow(/^\[VAULT_WEAK_OS_BACKEND\]/);
  });
});
