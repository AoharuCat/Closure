import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { LLAMA_DECISION_SOURCE_REVISION } from '@closure/model-protocols';
import { parseFlatYaml, type ModelConfig } from '@closure/shared-contracts';

const { handle, safeStorage } = vi.hoisted(() => ({
  handle: vi.fn(),
  safeStorage: {
    isEncryptionAvailable: vi.fn(() => true),
    getSelectedStorageBackend: vi.fn(() => 'gnome_libsecret'),
    encryptString: vi.fn((value: string) => Buffer.from(`v10${value}`, 'utf-8')),
    decryptString: vi.fn((buf: Buffer) => {
      const text = buf.toString('utf-8');
      return text.startsWith('v10') ? text.slice(3) : text;
    }),
  },
}));

vi.mock('electron', () => ({
  ipcMain: { handle },
  safeStorage,
  app: {
    isPackaged: false,
    getAppPath: () => process.cwd(),
    getPath: () => path.join(process.cwd(), 'test-tmp-p1-userdata'),
  },
}));

import {
  _setModelConfigDirForTest,
  attachCodexLoginConfigRef,
  readModelConfigFromDisk,
  readSavedCodexLoginConnection,
  registerConfigIpc,
  StrictSecretVaultError,
} from '../main/ipc/configIpc';
import {
  BASE_URL_CHANGED_REQUIRES_SAVE_OR_KEY,
  registerModelProviderIpc,
} from '../main/ipc/modelProviderIpc';
import { handleGenerateText, handleGenerateTextStream } from '../main/ipc/modelGatewayIpc';
import { _resetBreakerForTest } from '../main/ipc/circuitBreaker';
import {
  H2oResourceService,
  type H2oOwnerHandle,
} from '../main/model/localLlama/h2oResourceService';
import { LocalLlamaOwner, type LocalLlamaRegistration } from '../main/model/localLlama/owner';
import { admitLocalLlamaResources } from '../main/model/localLlama/resources';
import { createLocalResources } from '../main/runtime/localResources';
import { createNativeDecisionExecutor } from '../main/runtime/piDurable/nativeDecisionExecutor';

const ORIGINAL_FETCH = globalThis.fetch;

function mainFrameEvent() {
  const mainFrame = { isDestroyed: () => false };
  return { sender: { id: 1, mainFrame, isDestroyed: () => false }, senderFrame: mainFrame };
}

function getHandler(channel: string): (...args: unknown[]) => unknown {
  const call = handle.mock.calls.filter(([name]) => name === channel).at(-1);
  if (!call) throw new Error(`Missing IPC handler: ${channel}`);
  return call[1] as (...args: unknown[]) => unknown;
}

async function allocateFreePort(): Promise<number> {
  const srv = createNetServer();
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = (srv.address() as { port: number }).port;
  await new Promise<void>((resolve, reject) => srv.close((err) => (err ? reject(err) : resolve())));
  return port;
}

describe('P1 Batch 1 — configIpc, modelProviderIpc, modelGatewayIpc, and H2O localLlama fixes', () => {
  const tempDirs: string[] = [];
  const servers: HttpServer[] = [];
  const services: H2oResourceService[] = [];
  const owners: LocalLlamaOwner[] = [];
  let modelDir: string;

  function makeTempDir(prefix = 'p1-batch1-'): string {
    const dir = mkdtempSync(path.join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  beforeEach(() => {
    handle.mockReset();
    _resetBreakerForTest();
    safeStorage.isEncryptionAvailable.mockReturnValue(true);
    safeStorage.encryptString.mockImplementation((value: string) =>
      Buffer.from(`v10${value}`, 'utf-8'),
    );
    safeStorage.decryptString.mockImplementation((buf: Buffer) => {
      const text = buf.toString('utf-8');
      return text.startsWith('v10') ? text.slice(3) : text;
    });
    modelDir = makeTempDir('p1-model-dir-');
    _setModelConfigDirForTest(modelDir);
  });

  afterEach(async () => {
    globalThis.fetch = ORIGINAL_FETCH;
    _setModelConfigDirForTest(null);
    while (services.length) await services.pop()!.close();
    while (owners.length) await owners.pop()!.close();
    while (servers.length) {
      const srv = servers.pop()!;
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('#6: encrypts sensitive customHeaders via StrictSecretVault, redacts on load, preserves unchanged secret headers on save, and keeps non-sensitive headers readable', async () => {
    registerConfigIpc();
    const save = getHandler('config:save-model');
    const load = getHandler('config:load-model');

    await save(mainFrameEvent(), {
      keys: [
        {
          id: 'key_hdr',
          name: 'Header Key',
          protocol: 'openai-compatible',
          baseUrl: 'https://relay.example.com/v1',
          apiKey: 'sk-main-123',
          customHeaders: {
            Authorization: 'Bearer custom-auth-secret',
            'X-API-Key': 'secret-header-key',
            'X-Route-Tag': 'closure-public',
          },
          models: [{ id: 'gpt-4o', alias: 'GPT-4o', capability: 'text', enabled: true }],
        },
      ],
    } satisfies ModelConfig);

    // 1. Disk file has encrypted csv1: ciphertexts for sensitive headers, never plaintext
    const diskText = readFileSync(path.join(modelDir, 'keys', 'key_hdr.yaml'), 'utf-8');
    expect(diskText).not.toContain('custom-auth-secret');
    expect(diskText).not.toContain('secret-header-key');
    const flat = parseFlatYaml(diskText);
    expect(String(flat['headers.Authorization'])).toMatch(/^csv1:/);
    expect(String(flat['headers.X-API-Key'])).toMatch(/^csv1:/);
    expect(flat['headers.X-Route-Tag']).toBe('closure-public');

    // 2. Renderer load redacts sensitive headers to '' while preserving non-sensitive headers
    const loaded = (await load(mainFrameEvent())) as ModelConfig;
    expect(loaded.keys[0]?.customHeaders).toEqual({
      Authorization: '',
      'X-API-Key': '',
      'X-Route-Tag': 'closure-public',
    });

    // 3. Renderer edits unrelated field and saves redacted config -> stored secret headers survive!
    await save(mainFrameEvent(), {
      keys: [
        {
          ...loaded.keys[0]!,
          name: 'Renamed Header Key',
        },
      ],
    } satisfies ModelConfig);

    const onDisk = readModelConfigFromDisk();
    expect(onDisk.keys[0]?.name).toBe('Renamed Header Key');
    expect(onDisk.keys[0]?.customHeaders).toEqual({
      Authorization: 'Bearer custom-auth-secret',
      'X-API-Key': 'secret-header-key',
      'X-Route-Tag': 'closure-public',
    });
  });

  it('#8: config:save-model and attachCodexLoginConfigRef preserve activePreset and embeddingBackend when unchanged/omitted', async () => {
    registerConfigIpc();
    const save = getHandler('config:save-model');
    const load = getHandler('config:load-model');
    const savePreset = getHandler('taskPresets:save');
    const applyPreset = getHandler('taskPresets:apply');

    const baseKey = {
      id: 'key_p',
      name: 'Main',
      protocol: 'openai-compatible' as const,
      baseUrl: 'https://relay.example.com/v1',
      apiKey: 'sk-123',
      models: [{ id: 'gpt-4o', alias: 'GPT-4o', capability: 'text' as const, enabled: true }],
    };
    const codexKey = {
      id: 'key_codex',
      name: 'Codex',
      protocol: 'codex-cli' as const,
      models: [
        { id: 'gpt-image-1', alias: 'GPT Image', capability: 'image' as const, enabled: true },
      ],
    };

    await save(mainFrameEvent(), {
      keys: [baseKey, codexKey],
      embeddingBackend: 'local',
      taskModels: { dialogue: { keyId: 'key_p', modelId: 'gpt-4o' } },
    } satisfies ModelConfig);
    expect(savePreset(mainFrameEvent(), { name: 'story_default' })).toEqual({ ok: true });
    expect(applyPreset(mainFrameEvent(), { name: 'story_default' })).toEqual({ ok: true });

    // Save model config with SAME taskModels and OMITTED embeddingBackend -> both preserved
    await save(mainFrameEvent(), {
      keys: [{ ...baseKey, name: 'Main Renamed', apiKey: '' }, codexKey],
      taskModels: { dialogue: { keyId: 'key_p', modelId: 'gpt-4o' } },
    } satisfies ModelConfig);
    let current = (await load(mainFrameEvent())) as ModelConfig;
    expect(current.activePreset).toBe('story_default');
    expect(current.embeddingBackend).toBe('local');

    // attachCodexLoginConfigRef preserves activePreset too
    const snap = readSavedCodexLoginConnection('key_codex', new AbortController().signal);
    attachCodexLoginConfigRef(
      snap,
      'codex-dedicated:v1:abcdefghijklmnop1234',
      new AbortController().signal,
    );
    current = (await load(mainFrameEvent())) as ModelConfig;
    expect(current.activePreset).toBe('story_default');

    // Changing taskModels clears activePreset as intended
    await save(mainFrameEvent(), {
      keys: [
        { ...baseKey, apiKey: '' },
        { ...codexKey, cliConfigRef: 'codex-dedicated:v1:abcdefghijklmnop1234' },
      ],
      taskModels: { dispatch: { keyId: 'key_p', modelId: 'gpt-4o' } },
    } satisfies ModelConfig);
    current = (await load(mainFrameEvent())) as ModelConfig;
    expect(current.activePreset).toBeUndefined();
    expect(current.embeddingBackend).toBe('local');
  });

  it('#9: model:list-remote-models keyId path overlays unsaved overrides on same baseUrl and rejects changed baseUrl without new apiKey', async () => {
    registerConfigIpc();
    registerModelProviderIpc();
    const save = getHandler('config:save-model');
    const listRemote = getHandler('model:list-remote-models');

    await save(mainFrameEvent(), {
      keys: [
        {
          id: 'key_prov',
          name: 'Provider',
          protocol: 'openai-compatible',
          baseUrl: 'https://relay.example.com',
          apiKey: 'sk-disk-secret',
          customHeaders: { 'X-Gateway-Auth': 'stored-gw-secret', 'X-Old': '1' },
          models: [{ id: 'gpt-4o', alias: 'GPT-4o', capability: 'text', enabled: true }],
        },
      ],
    } satisfies ModelConfig);

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () =>
        new Response(JSON.stringify({ data: [{ id: 'claude-sonnet-4-5' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    );

    // 1. Same normalized baseUrl with unsaved protocol/customHeaders (redacted '' restored) / verifySsl
    const models = await listRemote(mainFrameEvent(), {
      keyId: 'key_prov',
      protocol: 'anthropic-compatible',
      baseUrl: 'https://RELAY.EXAMPLE.COM/v1/',
      customHeaders: { 'X-Gateway-Auth': '', 'X-Draft-Only': 'yes' },
      verifySsl: true,
    });
    expect(models).toHaveLength(1);
    expect(fetchSpy).toHaveBeenCalledWith(
      'https://RELAY.EXAMPLE.COM/v1/models',
      expect.objectContaining({
        headers: expect.objectContaining({
          'x-api-key': 'sk-disk-secret',
          'X-Gateway-Auth': 'stored-gw-secret',
          'X-Draft-Only': 'yes',
        }),
      }),
    );
    const firstHeaders = (fetchSpy.mock.calls[0]![1] as RequestInit).headers as Record<
      string,
      string
    >;
    expect('X-Old' in firstHeaders).toBe(false);

    // 2. Changed baseUrl without explicit apiKey MUST reject fail-closed without calling fetch
    fetchSpy.mockClear();
    await expect(
      listRemote(mainFrameEvent(), {
        keyId: 'key_prov',
        baseUrl: 'https://attacker.example.com/v1',
      }),
    ).rejects.toThrow(BASE_URL_CHANGED_REQUIRES_SAVE_OR_KEY);
    expect(fetchSpy).not.toHaveBeenCalled();

    // 3. Changed baseUrl WITH explicit apiKey is allowed and never leaks stored sensitive headers
    await listRemote(mainFrameEvent(), {
      keyId: 'key_prov',
      baseUrl: 'https://new-host.example.com/v1',
      apiKey: 'sk-brand-new',
      customHeaders: { 'X-Gateway-Auth': '', 'X-Public': 'ok' },
    });
    const newHostHeaders = (fetchSpy.mock.calls[0]![1] as RequestInit).headers as Record<
      string,
      string
    >;
    expect(newHostHeaders.authorization).toBe('Bearer sk-brand-new');
    expect(newHostHeaders['X-Public']).toBe('ok');
    expect(newHostHeaders['X-Gateway-Auth']).toBeUndefined();
  });

  it('#10: runFallbackLoop skips openai-chatgpt and CLI entries with trace and succeeds on subsequent HTTP candidate', async () => {
    registerConfigIpc();
    const save = getHandler('config:save-model');

    await save(mainFrameEvent(), {
      keys: [
        {
          id: 'key_primary_503',
          name: 'Primary 503',
          protocol: 'openai-compatible',
          baseUrl: 'https://down.example.com/v1',
          apiKey: 'sk-down',
          models: [{ id: 'gpt-4o-mini', alias: 'GPT-4o mini', capability: 'text', enabled: true }],
        },
        {
          id: 'key_chatgpt',
          name: 'ChatGPT',
          protocol: 'openai-chatgpt',
          models: [{ id: 'gpt-5', alias: 'GPT-5', capability: 'text', enabled: true }],
        },
        {
          id: 'key_cli',
          name: 'Agy CLI',
          protocol: 'antigravity-cli',
          models: [{ id: 'gemini-3-pro', alias: 'Gemini 3', capability: 'text', enabled: true }],
        },
        {
          id: 'key_http',
          name: 'HTTP Fallback',
          protocol: 'openai-compatible',
          baseUrl: 'https://fallback.example.com/v1',
          apiKey: 'sk-fb',
          models: [{ id: 'gpt-4o-mini', alias: 'GPT-4o mini', capability: 'text', enabled: true }],
        },
      ],
    } satisfies ModelConfig);

    globalThis.fetch = vi.fn(async (input, init) => {
      const url = String(input);
      if (url.startsWith('https://down.example.com')) {
        return new Response(JSON.stringify({ error: { message: 'overloaded' } }), {
          status: 503,
          headers: { 'content-type': 'application/json' },
        });
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as { stream?: boolean };
      if (body.stream) {
        return new Response(
          `data: ${JSON.stringify({ id: 'c1', model: 'gpt-4o-mini', choices: [{ index: 0, delta: { role: 'assistant', content: 'stream-ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\ndata: [DONE]\n\n`,
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        );
      }
      return new Response(
        JSON.stringify({
          id: 'c1',
          object: 'chat.completion',
          model: 'gpt-4o-mini',
          choices: [
            { index: 0, message: { role: 'assistant', content: 'json-ok' }, finish_reason: 'stop' },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    const switches: string[] = [];
    const nonStream = await handleGenerateText(
      {
        ref: { keyId: 'key_primary_503', modelId: 'gpt-4o-mini' },
        request: { model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'hi' }] },
        fallbacks: [
          { ref: { keyId: 'key_chatgpt', modelId: 'gpt-5' } },
          { ref: { keyId: 'key_cli', modelId: 'gemini-3-pro' } },
          { ref: { keyId: 'key_http', modelId: 'gpt-4o-mini' } },
        ],
      },
      undefined,
      (ev) => switches.push(ev.reason),
    );
    expect(nonStream.text).toBe('json-ok');
    expect(nonStream.modelRef).toEqual({ keyId: 'key_http', modelId: 'gpt-4o-mini' });
    expect(nonStream.fallbackTrace).toHaveLength(3);
    expect(switches).toHaveLength(3);

    const streamed = await handleGenerateTextStream(
      {
        ref: { keyId: 'key_cli', modelId: 'gemini-3-pro' },
        request: { model: 'gemini-3-pro', messages: [{ role: 'user', content: 'hi' }] },
        fallbacks: [{ ref: { keyId: 'key_http', modelId: 'gpt-4o-mini' } }],
      },
      undefined,
      () => {},
    );
    expect(streamed.text).toBe('stream-ok');
    expect(streamed.modelRef).toEqual({ keyId: 'key_http', modelId: 'gpt-4o-mini' });
    expect(streamed.fallbackTrace).toHaveLength(1);
  });

  it('#12A: readKeyFile rethrows StrictSecretVaultError fail-closed and writeModelConfig never blindly deletes unloaded key files', async () => {
    registerConfigIpc();
    const save = getHandler('config:save-model');
    const keysDir = path.join(modelDir, 'keys');
    mkdirSync(keysDir, { recursive: true });

    // Unloaded yaml file (missing id -> readKeyFile returns null) MUST NOT be deleted on unrelated save
    const unloadedFile = path.join(keysDir, 'orphan_unloaded.yaml');
    writeFileSync(unloadedFile, 'name: Corrupted without id\n', 'utf-8');

    await save(mainFrameEvent(), {
      keys: [
        {
          id: 'key_ok',
          name: 'OK',
          protocol: 'openai-compatible',
          baseUrl: 'https://ok.example.com/v1',
          apiKey: 'sk-ok',
          models: [{ id: 'gpt-4o', alias: 'GPT-4o', capability: 'text', enabled: true }],
        },
      ],
    } satisfies ModelConfig);
    expect(existsSync(unloadedFile)).toBe(true);

    // Oversized vault file triggers StrictSecretVaultError -> MUST be rethrown Fail-Closed, not swallowed
    const hugeFile = path.join(keysDir, 'huge_bad.yaml');
    writeFileSync(hugeFile, Buffer.alloc(4 * 1024 * 1024 + 16, 0x20));
    expect(() => readModelConfigFromDisk()).toThrow(StrictSecretVaultError);
  });

  it('#4: H2oResourceService immediately clears dead activeOwner on broker settlement and allows getStatus/download/cold-start recovery', async () => {
    const modelsDir = makeTempDir('h2o-liveness-');
    writeFileSync(
      path.join(modelsDir, 'h2o-lightning-4b-q4_k_m.gguf'),
      Buffer.concat([Buffer.from('GGUF'), Buffer.alloc(64)]),
    );

    let openCount = 0;
    let triggerCrash!: () => void;
    let ownerAlive = true;

    const service = new H2oResourceService({
      modelsDir,
      acquireOwner: () => {
        const idx = ++openCount;
        let alive = true;
        ownerAlive = true;
        const listeners = new Set<() => void>();
        const reg: LocalLlamaRegistration = {
          endpoint: `http://127.0.0.1:${38451 + idx}/v1/systemone`,
          modelRevision: 'main',
          resourceIdentity: `id-${idx}`,
          epoch: idx,
          llama: {
            modelId: 'H2O-Lightning-4B-Q4_K_M',
            serverRevision: LLAMA_DECISION_SOURCE_REVISION,
            questionTypes: ['noul', 'choice', 'score'],
            maxChoices: 255,
          },
        };
        const handleObj: H2oOwnerHandle = {
          open: async () => reg,
          close: async () => {
            alive = false;
            ownerAlive = false;
            for (const fn of listeners) fn();
          },
          assertSelection: () => {
            if (!alive) throw new Error('runtime-unavailable');
          },
          runDecision: async (_b, s, p) => p(s, {}, reg.endpoint),
          isAlive: () => alive,
          onSettled: (fn) => {
            listeners.add(fn);
            return () => listeners.delete(fn);
          },
        };
        if (idx === 1) {
          triggerCrash = () => {
            alive = false;
            ownerAlive = false;
            for (const fn of listeners) fn();
          };
        }
        return { supplied: true, owner: handleObj };
      },
    });
    services.push(service);

    const firstLoad = await service.load();
    expect(firstLoad.ok).toBe(true);
    expect(firstLoad.status?.state).toBe('loaded');
    expect(ownerAlive).toBe(true);

    // Simulate unexpected llama-server crash / retireFailed() settlement
    triggerCrash();

    const afterCrash = await service.getStatus();
    expect(afterCrash.state).toBe('ready');
    expect(afterCrash.endpoint).toBeNull();
    expect(service.getActiveRegistration()).toBeUndefined();

    // Cold start transparently recovers with a fresh owner
    const recovered = await service.ensureLoadedForCall();
    expect(recovered).toBeDefined();
    expect(openCount).toBe(2);
    expect((await service.getStatus()).state).toBe('loaded');
  });

  it('#5: ignores unrelated 404 loopback server on defaultPort and executes decisions over ephemeral fallback port without selection-binding error', async () => {
    const occupiedPort = await allocateFreePort();
    // 1. Unrelated HTTP server occupying defaultPort and returning 404 on /health
    const unrelated = createHttpServer((_req, res) => {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not llama');
    });
    servers.push(unrelated);
    await new Promise<void>((resolve) => unrelated.listen(occupiedPort, '127.0.0.1', resolve));

    const root = makeTempDir('h2o-port-conflict-');
    const modelsDir = path.join(root, 'models');
    mkdirSync(modelsDir, { recursive: true });
    writeFileSync(
      path.join(modelsDir, 'h2o-lightning-4b-q4_k_m.gguf'),
      Buffer.concat([Buffer.from('GGUF'), Buffer.alloc(64)]),
    );

    // Build a real LocalLlamaOwner with synthetic llama-server script whose catalog port IS occupiedPort
    const runtimeRoot = path.join(root, 'runtime');
    const modelRoot = path.join(root, 'model-pack');
    mkdirSync(runtimeRoot, { recursive: true });
    mkdirSync(modelRoot, { recursive: true });
    const sha = (buf: Buffer) => createHash('sha256').update(buf).digest('hex');
    const writeTracked = (base: string, rel: string, text: string) => {
      const full = path.join(base, rel);
      const buf = Buffer.from(text, 'utf8');
      writeFileSync(full, buf);
      return { path: rel, bytes: buf.byteLength, sha256: sha(buf) };
    };
    const fakeServerCode = [
      "const http = require('node:http');",
      'const value = f => process.argv[process.argv.indexOf(f) + 1];',
      'const key = process.env.LLAMA_API_KEY;',
      'const srv = http.createServer((req, res) => {',
      "  if (req.url === '/health') { res.writeHead(200, {'content-type':'application/json'}); res.end(JSON.stringify({status:'ok'})); return; }",
      "  if (req.headers.authorization !== 'Bearer ' + key) { res.writeHead(401, {'content-type':'application/json'}); res.end(JSON.stringify({error:'auth'})); return; }",
      "  if (req.url === '/v1/models') { res.writeHead(200, {'content-type':'application/json'}); res.end(JSON.stringify({data:[{id:'H2O-Lightning-4B-Q4_K_M',architecture:{input_modalities:['text'],output_modalities:['decisions']}}]})); return; }",
      "  res.writeHead(200, {'content-type':'application/json'}); res.end(JSON.stringify({model:'H2O-Lightning-4B-Q4_K_M',answers:{q1:{type:'choice',choice:'safe',probabilities:{safe:0.75,unsafe:0.25}}},usage:{input_tokens:5,output_tokens:0}}));",
      '});',
      "srv.listen(Number(value('--port')), value('--host'));",
      "process.on('SIGTERM', () => srv.close(() => process.exit(0)));",
    ].join('\n');
    const runtimeFiles = [
      writeTracked(runtimeRoot, 'fake-llama.js', fakeServerCode),
      writeTracked(runtimeRoot, 'LICENSE', 'MIT'),
    ];
    const modelFiles = [
      writeTracked(modelRoot, 'h2o.gguf', 'GGUF-FAKE'),
      writeTracked(modelRoot, 'LICENSE', 'Apache-2.0'),
    ];
    const manifestPath = path.join(root, 'catalog.json');
    writeFileSync(
      manifestPath,
      JSON.stringify({
        version: 1,
        serverRevision: LLAMA_DECISION_SOURCE_REVISION,
        buildId: 'test-conflict',
        target: { platform: process.platform, arch: process.arch, backend: 'cpu' },
        executable: 'fake-llama.js',
        runtimeFiles,
        runtimeLicense: 'LICENSE',
        model: {
          id: 'H2O-Lightning-4B-Q4_K_M',
          revision: 'main',
          gguf: 'h2o.gguf',
          license: 'LICENSE',
          files: modelFiles,
          questionTypes: ['noul', 'choice', 'score'],
          maxChoices: 255,
          noBatching: true,
        },
        port: occupiedPort,
        contextSize: 4096,
        threads: 1,
        gpuLayers: 0,
      }),
    );

    const resources = createLocalResources();
    const release = await admitLocalLlamaResources({ manifestPath, runtimeRoot, modelRoot });
    const service = new H2oResourceService({
      modelsDir,
      defaultPort: occupiedPort,
      autoEnableWhenUnconfigured: true,
      acquireOwner: () => {
        const owner = new LocalLlamaOwner({
          resources,
          release,
          launch: (_exec, args, opts) =>
            spawn(process.execPath, [release.executable, ...args], {
              ...opts,
              env: { ...opts?.env, ELECTRON_RUN_AS_NODE: '1' },
              stdio: ['pipe', 'pipe', 'pipe'],
            }),
        });
        owners.push(owner);
        return { supplied: true, owner };
      },
    });
    services.push(service);

    // Must NOT falsely report 'loaded' due to the unrelated 404 server on occupiedPort!
    expect((await service.getStatus()).state).toBe('ready');

    // load() must spawn our managed owner on an ephemeral fallback port != occupiedPort
    const loaded = await service.load();
    expect(loaded.ok).toBe(true);
    expect(loaded.status?.state).toBe('loaded');
    expect(loaded.status?.port).toBeTruthy();
    expect(loaded.status?.port).not.toBe(occupiedPort);

    // NativeDecisionExecutor configured with the preferred defaultEndpoint (:occupiedPort)
    // passes assertSelection() and routes HTTP cleanly to the live ephemeral port!
    const runtime = service.getColdStartDecisionRuntime()!;
    const reg = service.getActiveRegistration()!;
    const selection = {
      modelRef: { keyId: 'local-h2o-lightning-4b', modelId: 'H2O-Lightning-4B-Q4_K_M' },
      connection: {
        backend: 'llama-systemone' as const,
        endpoint: `http://127.0.0.1:${occupiedPort}/v1/systemone`,
      },
    };
    const executor = createNativeDecisionExecutor({
      selection,
      localRuntime: runtime,
      qualification: {
        provenance: 'test',
        rubricVersion: 'v1',
        adapterVersion: 'v1',
        modelRevision: reg.modelRevision,
        prepareOptions: { llama: reg.llama },
      },
      readModelConfig: () => ({
        keys: [
          {
            id: 'local-h2o-lightning-4b',
            name: 'H2O',
            protocol: 'openai-compatible',
            decision: selection.connection,
            models: [
              {
                id: 'H2O-Lightning-4B-Q4_K_M',
                alias: 'H2O',
                capability: 'decision',
                enabled: true,
              },
            ],
          },
        ],
      }),
      admit: async () => ({ attemptId: 'att-1' }),
      services: {
        markAttemptDispatchingQueued: async () => {},
        settleBudgetAttemptQueued: async () => {},
      },
      assertCurrent: () => {},
      revalidate: async () => {},
    });

    const result = await executor(
      {
        requestId: 'req-ephemeral-1',
        backend: 'llama-systemone',
        purpose: 'content-rating',
        model: selection.modelRef,
        modelRevision: reg.modelRevision,
        rubricVersion: 'v1',
        adapterVersion: 'v1',
        input: [{ type: 'text', text: 'hello' }],
        questions: [
          { id: 'q1', type: 'choice', instructions: 'classify', choices: ['safe', 'unsafe'] },
        ],
      },
      {
        operationId: 'op-1',
        budgetRef: 'b-1',
        cancelGeneration: 0,
        signal: new AbortController().signal,
      },
    );
    expect(result.answers).toMatchObject([{ id: 'q1', type: 'choice', value: 'safe' }]);
    await resources.drain();
  });
});
