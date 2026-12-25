import path from 'node:path';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { rmBestEffort } from './rmBestEffort';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stringifyFlatYaml, type ModelConfig } from '@closure/shared-contracts';

const { handle, safeStorage } = vi.hoisted(() => ({
  handle: vi.fn(),
  safeStorage: {
    isEncryptionAvailable: vi.fn(() => true),
    getSelectedStorageBackend: vi.fn(() => 'gnome_libsecret'),
    encryptString: vi.fn((value: string) => Buffer.from(`v10${value}`, 'utf-8')),
    decryptString: vi.fn((buf: Buffer) => buf.toString('utf-8').slice(3)),
  },
}));

vi.mock('electron', () => ({
  ipcMain: { handle },
  safeStorage,
  // 08-25 背景：registerConfigIpc 注册期 allowPath(userData/wallpaper) → mock getPath。
  app: { getPath: () => `${process.cwd()}/test-tmp-user-data` },
}));

import { _setModelConfigDirForTest } from '@closure/shell-core/config/configPathsAndSecrets';
import { registerConfigIpc } from '../main/ipc/configIpc';

const TEST_MODEL_DIR = path.join(process.cwd(), 'test-tmp-model-config-migration');

describe('config IPC migration profiles -> keys', () => {
  beforeEach(() => {
    handle.mockReset();
    _setModelConfigDirForTest(TEST_MODEL_DIR);
    rmBestEffort(TEST_MODEL_DIR);
  });

  afterEach(() => {
    _setModelConfigDirForTest(null);
    rmBestEffort(TEST_MODEL_DIR);
  });

  it('migrates old profiles/ directory into new keys/ on first read', async () => {
    mkdirSync(path.join(TEST_MODEL_DIR, 'profiles'), { recursive: true });
    writeFileSync(
      path.join(TEST_MODEL_DIR, 'profiles', 'profile_v2.yaml'),
      stringifyFlatYaml({
        schemaVersion: 2,
        id: 'profile_v2',
        name: 'Mixed',
        provider: 'openai',
        apiKey: 'sk-multi',
        baseUrl: 'https://relay.example.com/v1',
        'models.0.id': 'gpt-4o',
        'models.0.alias': 'GPT 4o',
        'models.0.apiFormat': 'openai-chat-completions',
        'models.0.capabilities': 'text',
        'models.1.id': 'dall-e-3',
        'models.1.alias': 'DALL-E 3',
        'models.1.apiFormat': 'openai-images',
        'models.1.capabilities': 'image',
      }),
      'utf-8',
    );

    const mainFrameEvent = () => {
      const mainFrame = { isDestroyed: () => false };
      return { sender: { id: 1, mainFrame, isDestroyed: () => false }, senderFrame: mainFrame };
    };

    registerConfigIpc();
    const loadCall = handle.mock.calls.find(([channel]) => channel === 'config:load-model');
    const [, loadHandler] = loadCall!;
    const config = (await loadHandler(mainFrameEvent())) as ModelConfig;

    expect(config.keys).toHaveLength(1);
    const key = config.keys[0]!;
    expect(key.id).toBe('profile_v2');
    expect(key.name).toBe('Mixed');
    expect(key.apiKey).toBe('');
    expect(key.models).toHaveLength(2);
    expect(key.models[0]).toMatchObject({ id: 'gpt-4o', capability: 'text', enabled: true });
    expect(key.models[1]).toMatchObject({ id: 'dall-e-3', capability: 'image', enabled: true });

    // Should have written keys/ directory
    expect(existsSync(path.join(TEST_MODEL_DIR, 'keys', 'profile_v2.yaml'))).toBe(true);
  });

  it('returns empty config when no profiles/ and no keys/ exist', async () => {
    const mainFrameEvent = () => {
      const mainFrame = { isDestroyed: () => false };
      return { sender: { id: 1, mainFrame, isDestroyed: () => false }, senderFrame: mainFrame };
    };

    registerConfigIpc();
    const loadCall = handle.mock.calls.find(([channel]) => channel === 'config:load-model');
    const [, loadHandler] = loadCall!;
    const config = (await loadHandler(mainFrameEvent())) as ModelConfig;

    expect(config.keys).toEqual([]);
  });
});
