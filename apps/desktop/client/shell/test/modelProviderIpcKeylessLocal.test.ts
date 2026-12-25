import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ModelConfig } from '@closure/shared-contracts';
import { rmBestEffort } from './rmBestEffort';

const { handle, safeStorage } = vi.hoisted(() => ({
  handle: vi.fn(),
  safeStorage: {
    isEncryptionAvailable: vi.fn(() => true),
    getSelectedStorageBackend: vi.fn(() => 'gnome_libsecret'),
    encryptString: vi.fn((value: string) => Buffer.from(value, 'utf8')),
    decryptString: vi.fn((buf: Buffer) => buf.toString('utf8')),
  },
}));

vi.mock('electron', () => ({
  ipcMain: { handle },
  safeStorage,
  app: { getPath: () => `${process.cwd()}/test-tmp-user-data-keyless` },
}));

import { _setModelConfigDirForTest } from '@closure/shell-core/config/configPathsAndSecrets';
import { registerConfigIpc } from '../main/ipc/configIpc';
import {
  BASE_URL_CHANGED_REQUIRES_SAVE_OR_KEY,
  registerModelProviderIpc,
} from '../main/ipc/modelProviderIpc';

const ORIGINAL_FETCH = globalThis.fetch;
const TEST_MODEL_DIR = path.join(process.cwd(), 'test-tmp-model-provider-keyless');

function mockJsonResponse(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as Response;
}

function mainFrameEvent() {
  const mainFrame = { isDestroyed: () => false };
  return { sender: { id: 1, mainFrame, isDestroyed: () => false }, senderFrame: mainFrame };
}

function getHandler(channel: string) {
  const found = handle.mock.calls.find(([c]) => c === channel);
  if (!found) throw new Error(`IPC handler not registered: ${channel}`);
  return found[1] as (event: unknown, ...args: unknown[]) => Promise<unknown>;
}

describe('model:list-remote-models keyless localService support', () => {
  beforeEach(() => {
    handle.mockReset();
    _setModelConfigDirForTest(TEST_MODEL_DIR);
    rmBestEffort(TEST_MODEL_DIR);
  });

  afterEach(() => {
    _setModelConfigDirForTest(null);
    rmBestEffort(TEST_MODEL_DIR);
    globalThis.fetch = ORIGINAL_FETCH;
    vi.restoreAllMocks();
  });

  it('admits ad-hoc keyless LAN openai-compatible and anthropic-compatible requests with localService: true', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      mockJsonResponse({
        data: [{ id: 'qwen2.5:14b' }],
      }),
    );

    registerModelProviderIpc();
    const listRemote = getHandler('model:list-remote-models');

    await expect(
      listRemote(mainFrameEvent(), {
        protocol: 'openai-compatible',
        apiKey: '',
        baseUrl: 'http://192.168.1.50:11434/v1',
        localService: true,
      }),
    ).resolves.toEqual([expect.objectContaining({ id: 'qwen2.5:14b' })]);

    const openAiInit = fetchMock.mock.calls[0]![1] as RequestInit;
    expect(fetchMock.mock.calls[0]![0]).toBe('http://192.168.1.50:11434/v1/models');
    expect(openAiInit.headers).toEqual({});

    await expect(
      listRemote(mainFrameEvent(), {
        protocol: 'anthropic-compatible',
        apiKey: '',
        baseUrl: 'http://192.168.1.50:11434',
        localService: true,
      }),
    ).resolves.toEqual([expect.objectContaining({ id: 'qwen2.5:14b' })]);

    const anthropicInit = fetchMock.mock.calls[1]![1] as RequestInit;
    expect(fetchMock.mock.calls[1]![0]).toBe('http://192.168.1.50:11434/v1/models');
    expect(anthropicInit.headers).toEqual({ 'anthropic-version': '2023-06-01' });
  });

  it('still rejects keyless non-loopback cloud requests and non-local protocols even with localService: true', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    registerModelProviderIpc();
    const listRemote = getHandler('model:list-remote-models');

    await expect(
      listRemote(mainFrameEvent(), {
        protocol: 'openai-compatible',
        apiKey: '',
        baseUrl: 'https://api.openai.com/v1',
      }),
    ).rejects.toThrow('baseUrl and apiKey are required');

    await expect(
      listRemote(mainFrameEvent(), {
        protocol: 'anthropic-compatible',
        apiKey: '   ',
        baseUrl: 'https://api.anthropic.com',
        localService: false,
      }),
    ).rejects.toThrow('baseUrl and apiKey are required');

    await expect(
      listRemote(mainFrameEvent(), {
        protocol: 'google-studio',
        apiKey: '',
        baseUrl: 'http://192.168.1.50:8080',
        localService: true,
      }),
    ).rejects.toThrow('baseUrl and apiKey are required');

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('admits keyId refresh for saved keyless LAN localService providers (including edited LAN baseUrl without leaking headers) and rejects when localService is cleared', async () => {
    registerConfigIpc();
    registerModelProviderIpc();
    const save = getHandler('config:save-model');
    const listRemote = getHandler('model:list-remote-models');

    await save(mainFrameEvent(), {
      keys: [
        {
          id: 'key_lan',
          name: 'LAN Ollama',
          protocol: 'openai-compatible',
          baseUrl: 'http://192.168.1.50:11434/v1',
          apiKey: '',
          localService: true,
          customHeaders: { 'X-Gateway-Auth': 'lan-secret' },
          models: [{ id: 'qwen2.5:14b', alias: 'Qwen 2.5', capability: 'text', enabled: true }],
        },
        {
          id: 'key_cloud',
          name: 'Cloud Relay',
          protocol: 'openai-compatible',
          baseUrl: 'https://relay.example.com/v1',
          apiKey: 'sk-disk-secret',
          models: [{ id: 'gpt-4o', alias: 'GPT-4o', capability: 'text', enabled: true }],
        },
      ],
    } satisfies ModelConfig);

    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      mockJsonResponse({
        data: [{ id: 'qwen2.5:14b' }],
      }),
    );

    // 1. Saved keyless LAN provider refreshes using stored localService: true
    await expect(listRemote(mainFrameEvent(), { keyId: 'key_lan' })).resolves.toEqual([
      expect.objectContaining({ id: 'qwen2.5:14b' }),
    ]);
    expect(fetchMock).toHaveBeenLastCalledWith(
      'http://192.168.1.50:11434/v1/models',
      expect.objectContaining({
        headers: expect.objectContaining({ 'X-Gateway-Auth': 'lan-secret' }),
      }),
    );

    // 2. Editing LAN baseUrl before saving still works when key has no stored apiKey, without leaking sensitive headers
    await expect(
      listRemote(mainFrameEvent(), {
        keyId: 'key_lan',
        baseUrl: 'http://192.168.1.51:11434/v1',
        customHeaders: { 'X-Gateway-Auth': '', 'X-Trace': 'ok' },
        localService: true,
      }),
    ).resolves.toEqual([expect.objectContaining({ id: 'qwen2.5:14b' })]);
    const editedHeaders = (fetchMock.mock.calls.at(-1)![1] as RequestInit).headers as Record<
      string,
      string
    >;
    expect(editedHeaders['X-Trace']).toBe('ok');
    expect('X-Gateway-Auth' in editedHeaders).toBe(false);

    // 3. Clearing localService on a keyless LAN provider rejects fail-closed
    fetchMock.mockClear();
    await expect(
      listRemote(mainFrameEvent(), {
        keyId: 'key_lan',
        localService: false,
      }),
    ).rejects.toThrow("Model key 'key_lan' has no HTTP baseUrl/apiKey");
    expect(fetchMock).not.toHaveBeenCalled();

    // 4. Saved cloud provider with stored apiKey MUST STILL reject baseUrl change even if localService: true
    await expect(
      listRemote(mainFrameEvent(), {
        keyId: 'key_cloud',
        baseUrl: 'http://192.168.1.99:11434/v1',
        localService: true,
      }),
    ).rejects.toThrow(BASE_URL_CHANGED_REQUIRES_SAVE_OR_KEY);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
