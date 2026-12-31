import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { stringifyFlatYaml, type ModelConfig } from '@closure/shared-contracts';
import { rmBestEffort } from './rmBestEffort';

const { safeStorage, handle, listModels } = vi.hoisted(() => ({
  safeStorage: {
    isEncryptionAvailable: vi.fn(() => true),
    getSelectedStorageBackend: vi.fn(() => 'gnome_libsecret'),
    encryptString: vi.fn<(value: string) => Buffer>(),
    decryptString: vi.fn<(value: Buffer) => string>(),
  },
  handle: vi.fn(),
  listModels: vi.fn().mockResolvedValue([]),
}));

vi.mock('electron', () => ({
  safeStorage,
  ipcMain: { handle },
  app: { getPath: () => os.tmpdir() },
}));
vi.mock('@closure/model-protocols', async (original) => ({
  ...(await original<typeof import('@closure/model-protocols')>()),
  listModels,
}));
vi.mock('@closure/shell-core/logger', () => ({
  getLogger: () => ({ warn: vi.fn(), info: vi.fn() }),
}));
vi.mock('../main/windowMaterialRuntime', () => ({}));
vi.mock('../main/research/researchSession', () => ({}));
vi.mock('../main/db/closureIndexer', () => ({ reindexAll: vi.fn() }));
vi.mock('../main/db/closureCraftIndexer', () => ({ reindexAllCraft: vi.fn() }));
vi.mock('../main/db/assetCardsIndexer', () => ({ reindexAssetCards: vi.fn() }));
vi.mock('../main/db/settingMdIndexer', () => ({ reindexAllSettingMd: vi.fn() }));
vi.mock('../main/db/chapterChunkIndexer', () => ({ rebuildChapterChunks: vi.fn() }));
vi.mock('../main/db/chapterSummaryIndexer', () => ({ reindexChapterSummaryEntry: vi.fn() }));
vi.mock('../main/db/worldStateRepository', () => ({ listChapterSummaries: vi.fn(() => []) }));
vi.mock('@closure/storage-engine/db', () => ({ getDb: vi.fn() }));
vi.mock('@closure/storage-engine/db/projectRepository', () => ({
  getProjectById: vi.fn(),
  getProject: vi.fn(),
}));
vi.mock('@closure/storage-engine/db/sqliteVecLoader', () => ({}));
vi.mock('@closure/storage-engine/db/embeddingSweepGate', () => ({}));
vi.mock('@closure/shell-core/core/pathGuard', () => ({
  allowPath: vi.fn(),
  allowReadableStaticRoot: vi.fn(),
}));

import {
  _setModelConfigDirForTest,
  decrypt,
  encrypt,
} from '@closure/shell-core/config/configPathsAndSecrets';
import { readModelConfigFromDisk } from '@closure/shell-core/config/modelConfigReaders';
import { registerConfigIpc } from '../main/ipc/configIpc';
import { registerModelProviderIpc } from '../main/ipc/modelProviderIpc';

const TEST_ROOT = mkdtempSync(path.join(os.tmpdir(), 'secret-codec-'));
const MODEL_DIR = path.join(TEST_ROOT, 'model');
const KEY_PATH = path.join(MODEL_DIR, 'keys', 'synthetic.yaml');
const PLAINTEXT = 'synthetic-credential';
// Header plus synthetic bytes: these fixtures never contain user credentials or
// depend on a platform keyring. safeStorage itself is mocked above.
const encryptedFixture = (version: 'v10' | 'v11', payloadLength = 64): string =>
  Buffer.concat([Buffer.from(version), Buffer.alloc(payloadLength, 0xa5)]).toString('base64');

function writeSyntheticKey(apiKey: string): void {
  mkdirSync(path.dirname(KEY_PATH), { recursive: true });
  writeFileSync(
    KEY_PATH,
    stringifyFlatYaml({
      id: 'synthetic',
      name: 'Synthetic key',
      protocol: 'openai-compatible',
      baseUrl: 'https://provider.invalid/v1',
      apiKey,
      'models.0.id': 'synthetic-model',
      'models.0.alias': 'Synthetic model',
      'models.0.capability': 'text',
      'models.0.enabled': true,
    }),
    'utf8',
  );
}

function makeMainFrameEvent() {
  const mainFrame = { isDestroyed: () => false };
  return { sender: { id: 1, mainFrame, isDestroyed: () => false }, senderFrame: mainFrame };
}

function handler(channel: string): (...args: unknown[]) => unknown {
  const registration = handle.mock.calls.find(([registered]) => registered === channel);
  expect(registration).toBeDefined();
  const fn = registration![1] as (...args: unknown[]) => unknown;
  return (ev?: unknown, ...rest: unknown[]) => {
    const normalized =
      ev && typeof ev === 'object' && 'senderFrame' in (ev as Record<string, unknown>)
        ? ev
        : makeMainFrameEvent();
    return fn(normalized, ...rest);
  };
}

function expectSecretRefusal(action: () => unknown): void {
  let error: unknown;
  try {
    action();
  } catch (caught) {
    error = caught;
  }
  expect(error).toBeInstanceOf(Error);
  expect(error).toMatchObject({ name: 'SecretDecryptionError', code: 'secret-decryption-failed' });
}

function expectVaultUnavailableRefusal(
  action: () => unknown,
  expectedCode:
    | 'VAULT_ENCRYPTION_UNAVAILABLE'
    | 'VAULT_WEAK_OS_BACKEND' = 'VAULT_ENCRYPTION_UNAVAILABLE',
): void {
  let error: unknown;
  try {
    action();
  } catch (caught) {
    error = caught;
  }
  expect(error).toBeInstanceOf(Error);
  expect(error).toMatchObject({ name: 'StrictSecretVaultError', code: expectedCode });
  expect((error as Error).message).toMatch(new RegExp(`^\\[${expectedCode}\\]`));
}

beforeEach(() => {
  vi.clearAllMocks();
  safeStorage.isEncryptionAvailable.mockReset().mockReturnValue(true);
  safeStorage.getSelectedStorageBackend.mockReset().mockReturnValue('gnome_libsecret');
  safeStorage.decryptString.mockReset().mockReturnValue(PLAINTEXT);
  safeStorage.encryptString
    .mockReset()
    .mockReturnValue(Buffer.from(encryptedFixture('v10'), 'base64'));
  _setModelConfigDirForTest(MODEL_DIR);
  rmBestEffort(MODEL_DIR);
});

afterAll(() => {
  _setModelConfigDirForTest(null);
  rmBestEffort(TEST_ROOT);
});

describe('safeStorage secret codec', () => {
  it.each(['v10', 'v11'] as const)(
    'decrypts recognized %s output with the original decoded bytes',
    (version) => {
      const encoded = encryptedFixture(version);
      expect(decrypt(encoded)).toBe(PLAINTEXT);
      expect(safeStorage.decryptString).toHaveBeenCalledExactlyOnceWith(
        Buffer.from(encoded, 'base64'),
      );
    },
  );

  it.each(['v10', 'v11'] as const)(
    'refuses recognized %s output when encryption is unavailable',
    (version) => {
      safeStorage.isEncryptionAvailable.mockReturnValue(false);
      expectVaultUnavailableRefusal(
        () => decrypt(encryptedFixture(version)),
        'VAULT_ENCRYPTION_UNAVAILABLE',
      );
      expect(safeStorage.decryptString).not.toHaveBeenCalled();
    },
  );

  it.each(['v10', 'v11'] as const)(
    'refuses recognized %s output when native decryption fails',
    (version) => {
      const encoded = encryptedFixture(version);
      safeStorage.decryptString.mockImplementation(() => {
        throw new Error(`native error containing ${encoded}`);
      });
      expectSecretRefusal(() => decrypt(encoded));
      try {
        decrypt(encoded);
      } catch (error) {
        expect(String(error)).not.toContain(encoded);
        expect((error as Error).cause).toBeUndefined();
      }
    },
  );

  it('refuses recognized output when the availability probe throws', () => {
    safeStorage.isEncryptionAvailable.mockImplementation(() => {
      throw new Error('synthetic keyring error');
    });
    expectVaultUnavailableRefusal(
      () => decrypt(encryptedFixture('v10')),
      'VAULT_ENCRYPTION_UNAVAILABLE',
    );
    expect(safeStorage.decryptString).not.toHaveBeenCalled();
  });

  it('refuses a short/truncated recognized payload instead of treating it as plaintext', () => {
    safeStorage.decryptString.mockImplementation(() => {
      throw new Error('synthetic truncated ciphertext');
    });
    expectSecretRefusal(() => decrypt(encryptedFixture('v10', 0)));
  });

  it.each([true, false])(
    'preserves empty/plaintext and long Base64 plaintext with availability=%s',
    (available) => {
      safeStorage.isEncryptionAvailable.mockReturnValue(available);
      const values = [
        '',
        PLAINTEXT,
        'v10-is-plain-text',
        Buffer.from('synthetic plaintext '.repeat(8)).toString('base64'),
      ];
      for (const value of values) expect(decrypt(value)).toBe(value);
      expect(safeStorage.isEncryptionAvailable).not.toHaveBeenCalled();
      expect(safeStorage.decryptString).not.toHaveBeenCalled();
    },
  );

  it('emits csv1 versioned ciphertext when encryption is available and round-trips via decrypt', () => {
    const encoded = encrypt(PLAINTEXT);
    expect(encoded).toBe(`csv1:${encryptedFixture('v10')}`);
    expect(decrypt(encoded)).toBe(PLAINTEXT);
  });

  it('fails closed without plaintext fallback when encryption is unavailable', () => {
    safeStorage.isEncryptionAvailable.mockReturnValue(false);
    expectVaultUnavailableRefusal(() => encrypt(PLAINTEXT), 'VAULT_ENCRYPTION_UNAVAILABLE');
    expect(safeStorage.encryptString).not.toHaveBeenCalled();
  });
});

describe('persisted credential refusal', () => {
  it.each(['unavailable', 'failed'] as const)(
    'propagates %s decryption refusal before the real provider handler dispatches',
    async (failure) => {
      writeSyntheticKey(encryptedFixture('v10'));
      if (failure === 'unavailable') safeStorage.isEncryptionAvailable.mockReturnValue(false);
      else
        safeStorage.decryptString.mockImplementation(() => {
          throw new Error('synthetic decryption failure');
        });
      registerModelProviderIpc();
      let refusal: unknown;
      try {
        await handler('model:list-remote-models')({}, { keyId: 'synthetic' });
      } catch (error) {
        refusal = error;
      }
      expect(listModels).not.toHaveBeenCalled();
      if (failure === 'unavailable') {
        expect(refusal).toMatchObject({
          name: 'StrictSecretVaultError',
          code: 'VAULT_ENCRYPTION_UNAVAILABLE',
        });
        expect((refusal as Error).message).toMatch(/^\[VAULT_ENCRYPTION_UNAVAILABLE\]/);
        expectVaultUnavailableRefusal(
          () => readModelConfigFromDisk(),
          'VAULT_ENCRYPTION_UNAVAILABLE',
        );
      } else {
        expect(refusal).toMatchObject({
          name: 'SecretDecryptionError',
          code: 'secret-decryption-failed',
        });
        expectSecretRefusal(() => readModelConfigFromDisk());
      }
    },
  );

  it('refuses an unrelated model-settings save without rewriting or reencrypting ciphertext', async () => {
    writeSyntheticKey(encryptedFixture('v10'));
    const before = readFileSync(KEY_PATH);
    safeStorage.decryptString.mockImplementation(() => {
      throw new Error('synthetic decryption failure');
    });
    registerConfigIpc();
    const changed: ModelConfig = {
      keys: [
        {
          id: 'synthetic',
          name: 'Renamed key',
          protocol: 'openai-compatible',
          baseUrl: 'https://provider.invalid/v1',
          apiKey: '',
          models: [
            { id: 'synthetic-model', alias: 'Synthetic model', capability: 'text', enabled: true },
          ],
        },
      ],
    };
    await expect(handler('config:save-model')({}, changed)).rejects.toMatchObject({
      name: 'SecretDecryptionError',
      code: 'secret-decryption-failed',
    });
    expect(readFileSync(KEY_PATH)).toEqual(before);
    expect(safeStorage.encryptString).not.toHaveBeenCalled();
  });

  it('still skips malformed nonsecret key files', () => {
    mkdirSync(path.dirname(KEY_PATH), { recursive: true });
    writeFileSync(KEY_PATH, 'name: missing id\n', 'utf8');
    expect(readModelConfigFromDisk().keys).toEqual([]);
  });

  it.each([PLAINTEXT, Buffer.from('synthetic plaintext '.repeat(8)).toString('base64')])(
    'dispatches legitimate plaintext from disk unchanged',
    async (value) => {
      writeSyntheticKey(value);
      registerModelProviderIpc();
      await handler('model:list-remote-models')({}, { keyId: 'synthetic' });
      expect(listModels).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ apiKey: value }),
      );
      expect(safeStorage.decryptString).not.toHaveBeenCalled();
    },
  );
});
