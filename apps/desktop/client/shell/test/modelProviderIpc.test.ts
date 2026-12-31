import path from 'node:path';
import { rmBestEffort } from './rmBestEffort';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  CliDiscoveryResult,
  CliProviderAdapter,
  ModelConfig,
} from '@closure/shared-contracts';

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
  // 08-25 背景：registerConfigIpc 注册期 allowPath(userData/wallpaper) → mock getPath。
  app: { getPath: () => `${process.cwd()}/test-tmp-user-data` },
}));

// CR-25 测试缝：configIpc 的盘上键层尚未持久化 customHeaders/verifySsl（子3 在途，
// 该文件归批B）——本文件只测 resolveListModelsRequest 的**合并契约**（凡
// readModelConfigFromDisk 返回的键带 customHeaders/verifySsl，keyId 路径必须并车），
// 故 partial-mock 该导出为可注入；真实现挂 hoisted holder（vi.mock 工厂提升早于
// 顶层 let 初始化——直接模块级 let 会 TDZ），缺省透传（既有 keyId 存取测试走真盘）。
const configIpcMocks = vi.hoisted(() => ({
  readModelConfigFromDisk: vi.fn(),
  realReadModelConfigFromDisk: undefined as
    | undefined
    | (() => import('@closure/shared-contracts').ModelConfig),
}));
vi.mock('@closure/shell-core/config/modelConfigReaders', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('@closure/shell-core/config/modelConfigReaders')>();
  configIpcMocks.realReadModelConfigFromDisk = original.readModelConfigFromDisk;
  return {
    ...original,
    readModelConfigFromDisk: configIpcMocks.readModelConfigFromDisk,
  };
});

import { _setModelConfigDirForTest } from '@closure/shell-core/config/configPathsAndSecrets';
import { registerConfigIpc } from '../main/ipc/configIpc';
import { registerModelProviderIpc } from '../main/ipc/modelProviderIpc';
import { registerCliProviderAdapter } from '@closure/pi-runtime-host/runtime/cliBridge/providerRegistry';

const ORIGINAL_FETCH = globalThis.fetch;
const TEST_MODEL_DIR = path.join(process.cwd(), 'test-tmp-model-provider');

const SAMPLE_CONFIG: ModelConfig = {
  keys: [
    {
      id: 'key_001',
      name: 'Main relay',
      protocol: 'openai-compatible',
      apiKey: 'sk-from-disk',
      baseUrl: 'https://relay.example.com',
      models: [{ id: 'gpt-4o-mini', alias: 'GPT 4o mini', capability: 'text', enabled: true }],
    },
  ],
};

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

describe('model provider IPC', () => {
  beforeEach(() => {
    handle.mockReset();
    _setModelConfigDirForTest(TEST_MODEL_DIR);
    rmBestEffort(TEST_MODEL_DIR);
    // 缺省透传真实现（partial-mock 只在 CR-25 注入用例里改写返回值）。
    configIpcMocks.readModelConfigFromDisk.mockReset();
    configIpcMocks.readModelConfigFromDisk.mockImplementation(() => {
      const real = configIpcMocks.realReadModelConfigFromDisk;
      if (!real) throw new Error('real readModelConfigFromDisk not captured by mock factory');
      return real();
    });
  });

  afterEach(() => {
    _setModelConfigDirForTest(null);
    rmBestEffort(TEST_MODEL_DIR);
    globalThis.fetch = ORIGINAL_FETCH;
    vi.restoreAllMocks();
  });

  it('fetches model list from /v1/models with Bearer auth', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      mockJsonResponse({
        data: [{ id: 'gpt-4o-mini' }, { id: 'gpt-image-1' }],
      }),
    );

    registerModelProviderIpc();

    expect(handle).toHaveBeenCalledWith('model:list-remote-models', expect.any(Function));

    const [, handler] = handle.mock.calls.find(
      ([channel]) => channel === 'model:list-remote-models',
    )!;
    await expect(
      handler(mainFrameEvent(), {
        protocol: 'openai-compatible',
        apiKey: 'sk-test',
        baseUrl: 'https://relay.example.com',
      }),
    ).resolves.toEqual([
      { id: 'gpt-4o-mini', capability: 'text', alias: 'GPT-4o mini' },
      { id: 'gpt-image-1', capability: 'image', alias: 'GPT Image 1' },
    ]);

    expect(fetchMock).toHaveBeenCalledWith(
      'https://relay.example.com/v1/models',
      expect.objectContaining({
        headers: expect.objectContaining({ authorization: 'Bearer sk-test' }),
      }),
    );
  });

  it('fetches Anthropic-compatible model list using protocol-specific auth', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      mockJsonResponse({
        data: [{ id: 'claude-3-5-sonnet-latest' }],
      }),
    );

    registerModelProviderIpc();

    const [, handler] = handle.mock.calls.find(
      ([channel]) => channel === 'model:list-remote-models',
    )!;
    await expect(
      handler(mainFrameEvent(), {
        protocol: 'anthropic-compatible',
        apiKey: 'sk-ant',
        baseUrl: 'https://api.anthropic.com',
      }),
    ).resolves.toEqual([
      { id: 'claude-3-5-sonnet-latest', capability: 'text', alias: 'Claude 3-5-sonnet-latest' },
    ]);

    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.anthropic.com/v1/models',
      expect.objectContaining({
        headers: expect.objectContaining({ 'x-api-key': 'sk-ant' }),
      }),
    );
  });

  it('lists cross-vendor ids through a relay with correct capability inference', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      mockJsonResponse({
        data: [{ id: 'claude-3-5-sonnet-latest' }, { id: 'gemini-2.5-pro' }, { id: 'gpt-4o' }],
      }),
    );

    registerModelProviderIpc();
    const [, handler] = handle.mock.calls.find(
      ([channel]) => channel === 'model:list-remote-models',
    )!;

    await expect(
      handler(mainFrameEvent(), {
        apiKey: 'sk-relay',
        baseUrl: 'https://newapi.example.com',
      }),
    ).resolves.toEqual([
      { id: 'claude-3-5-sonnet-latest', capability: 'text', alias: 'Claude 3-5-sonnet-latest' },
      { id: 'gemini-2.5-pro', capability: 'text', alias: 'Gemini 2.5-pro' },
      { id: 'gpt-4o', capability: 'text', alias: 'GPT-4o' },
    ]);
  });

  it('can list remote models using only keyId so apiKey stays in the main process', async () => {
    registerConfigIpc();
    const saveCall = handle.mock.calls.find(([channel]) => channel === 'config:save-model');
    const mainFrame = { isDestroyed: () => false };
    await saveCall![1](
      { sender: { id: 1, mainFrame, isDestroyed: () => false }, senderFrame: mainFrame },
      SAMPLE_CONFIG,
    );
    handle.mockClear();

    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      mockJsonResponse({
        data: [{ id: 'gpt-4o-mini' }],
      }),
    );

    registerModelProviderIpc();
    const [, handler] = handle.mock.calls.find(
      ([channel]) => channel === 'model:list-remote-models',
    )!;

    await expect(
      handler(mainFrameEvent(), {
        keyId: 'key_001',
      }),
    ).resolves.toEqual([{ id: 'gpt-4o-mini', capability: 'text', alias: 'GPT-4o mini' }]);

    expect(fetchMock).toHaveBeenCalledWith(
      'https://relay.example.com/v1/models',
      expect.objectContaining({
        headers: expect.objectContaining({ authorization: 'Bearer sk-from-disk' }),
      }),
    );
    // 无 verifySsl 的键：init 不携带 dispatcher 字段（零透传——默认校验路径字节不变）。
    const init = fetchMock.mock.calls[0]![1] as RequestInit & { dispatcher?: unknown };
    expect('dispatcher' in init).toBe(false);
  });

  // ── CR-25（09-12 子3 §3⑦）：listModels 键发现请求并入 customHeaders/verifySsl ──

  it('CR-25: keyId 路径读盘合并键 customHeaders/verifySsl（网关鉴权键的模型发现不再恒 401/431）', async () => {
    // 注入带传输面的键（盘层 round-trip 归子3 在途波次——此处钉合并契约本身）。
    configIpcMocks.readModelConfigFromDisk.mockReturnValue({
      ...SAMPLE_CONFIG,
      keys: [
        {
          ...SAMPLE_CONFIG.keys[0]!,
          customHeaders: { 'X-Gateway-Auth': 'gw-token', 'X-Route': 'pool-a' },
          verifySsl: true,
        },
      ],
    });

    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      mockJsonResponse({
        data: [{ id: 'gpt-4o-mini' }],
      }),
    );

    registerModelProviderIpc();
    const [, handler] = handle.mock.calls.find(
      ([channel]) => channel === 'model:list-remote-models',
    )!;

    await expect(handler(mainFrameEvent(), { keyId: 'key_001' })).resolves.toHaveLength(1);

    expect(fetchMock).toHaveBeenCalledWith(
      'https://relay.example.com/v1/models',
      expect.objectContaining({
        headers: expect.objectContaining({
          authorization: 'Bearer sk-from-disk',
          'X-Gateway-Auth': 'gw-token',
          'X-Route': 'pool-a',
        }),
      }),
    );
    // verifySsl=true → 不安全 undici dispatcher 进 fetch init（per-request，不装全局）。
    const init = fetchMock.mock.calls[0]![1] as RequestInit & { dispatcher?: unknown };
    expect(init.dispatcher).toBeTruthy();
  });

  it('CR-25: ad-hoc 路径（首键设置）请求自带 customHeaders/verifySsl 同样上车', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      mockJsonResponse({
        data: [{ id: 'gpt-4o-mini' }],
      }),
    );

    registerModelProviderIpc();
    const [, handler] = handle.mock.calls.find(
      ([channel]) => channel === 'model:list-remote-models',
    )!;

    await expect(
      handler(mainFrameEvent(), {
        protocol: 'openai-compatible',
        apiKey: 'sk-adhoc',
        baseUrl: 'https://gw.example.com',
        customHeaders: { 'X-Gateway-Auth': 'adhoc-token' },
        verifySsl: true,
      }),
    ).resolves.toHaveLength(1);

    expect(fetchMock).toHaveBeenCalledWith(
      'https://gw.example.com/v1/models',
      expect.objectContaining({
        headers: expect.objectContaining({
          authorization: 'Bearer sk-adhoc',
          'X-Gateway-Auth': 'adhoc-token',
        }),
      }),
    );
    const init = fetchMock.mock.calls[0]![1] as RequestInit & { dispatcher?: unknown };
    expect(init.dispatcher).toBeTruthy();
  });

  it('P1-05: rejects untrusted/iframe invocations on all guarded modelProvider channels', async () => {
    registerModelProviderIpc();
    const iframeEvent = {
      sender: { id: 1, mainFrame: { isDestroyed: () => false }, isDestroyed: () => false },
      senderFrame: { isDestroyed: () => false },
    };
    for (const channel of [
      'model:discover-cli',
      'cli-bridge:get-consent',
      'cli-bridge:set-consent',
      'model:list-remote-models',
      'model:probe-local-runtimes',
    ]) {
      const [, handler] = handle.mock.calls.find(([c]) => c === channel)!;
      await expect(handler(iframeEvent, {})).rejects.toThrow('untrusted-frame');
    }
  });

  it('Wave A1: allows empty apiKey for loopback URLs only while still rejecting empty apiKey for remote providers', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      mockJsonResponse({
        data: [{ id: 'llama3.2:latest' }],
      }),
    );

    registerModelProviderIpc();
    const [, handler] = handle.mock.calls.find(
      ([channel]) => channel === 'model:list-remote-models',
    )!;

    await expect(
      handler(mainFrameEvent(), {
        protocol: 'openai-compatible',
        apiKey: '',
        baseUrl: 'http://127.0.0.1:11434',
      }),
    ).resolves.toEqual([expect.objectContaining({ id: 'llama3.2:latest' })]);
    expect(fetchMock).toHaveBeenCalledWith('http://127.0.0.1:11434/v1/models', expect.any(Object));

    await expect(
      handler(mainFrameEvent(), {
        protocol: 'openai-compatible',
        apiKey: '',
        baseUrl: 'https://api.openai.com',
      }),
    ).rejects.toThrow('baseUrl and apiKey are required');
  });
});

describe('generic and legacy CLI discovery share the registered metadata service', () => {
  let unregister: (() => void) | undefined;
  const capabilities: CliProviderAdapter['capabilities'] = {
    text: true,
    closureTools: true,
    streaming: true,
    structuredOutput: true,
    vision: false,
    toolIsolation: 'verified',
    dynamicTools: 'rebuild',
    roundLimit: 'host-tool-boundary',
    usage: 'turn',
    exactResume: true,
  };
  beforeEach(() => {
    handle.mockReset();
  });
  afterEach(() => {
    unregister?.();
    unregister = undefined;
    vi.restoreAllMocks();
  });
  it('generic IPC and the Antigravity alias preserve identical actual selected-source/catalog facts with zero inference', async () => {
    const discovery: CliDiscoveryResult = {
      protocol: 'antigravity-cli',
      executable: 'C:/fixture/agy.exe',
      version: 'fixture',
      status: 'catalog',
      checkedAt: 55,
      configurationSource: 'cli-login',
      authenticationMethod: 'cli-session',
      models: [
        {
          id: 'fixture-provider-model',
          name: 'Fixture provider model',
          availability: 'catalog',
          capabilities,
        },
      ],
    };
    const discover = vi.fn(async () => discovery);
    const runTurn = vi.fn();
    unregister = registerCliProviderAdapter({
      protocol: 'antigravity-cli',
      capabilities,
      discover,
      runTurn,
    });
    const fetch = vi.spyOn(globalThis, 'fetch');
    registerModelProviderIpc();
    const generic = handle.mock.calls.find(([name]) => name === 'model:discover-cli')?.[1];
    expect(generic).toBeTypeOf('function');
    const current = await generic(mainFrameEvent(), {
      protocol: 'antigravity-cli',
      executable: 'C:/selected/agy.exe',
    });
    expect(current).toEqual(discovery);
    expect(discover).toHaveBeenNthCalledWith(
      1,
      { protocol: 'antigravity-cli', executable: 'C:/selected/agy.exe' },
      undefined,
    );
    expect(runTurn).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(current.status).toBe('catalog');
    expect(current.models[0].availability).toBe('catalog');
  });
  it('generic discovery validates its provider input before the adapter and does not infer from a legacy field', async () => {
    const discover = vi.fn();
    const runTurn = vi.fn();
    unregister = registerCliProviderAdapter({
      protocol: 'antigravity-cli',
      capabilities,
      discover,
      runTurn,
    });
    registerModelProviderIpc();
    const generic = handle.mock.calls.find(([name]) => name === 'model:discover-cli')?.[1];
    await expect(
      generic(mainFrameEvent(), { protocol: 'unknown', cliExecutable: 'x' }),
    ).rejects.toThrow();
    await expect(
      generic(mainFrameEvent(), { protocol: 'antigravity-cli', executable: 42 }),
    ).rejects.toThrow();
    expect(discover).not.toHaveBeenCalled();
    expect(runTurn).not.toHaveBeenCalled();
  });
});
