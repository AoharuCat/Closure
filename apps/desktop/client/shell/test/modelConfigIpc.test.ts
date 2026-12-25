import path from 'node:path';
import { existsSync, readFileSync, rmSync, mkdirSync, writeFileSync, utimesSync } from 'node:fs';
import { rmBestEffort } from './rmBestEffort';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  enhancedGenerationConfigSchema,
  parseFlatYaml,
  stringifyFlatYaml,
  resolveModelInfo,
  type ModelConfig,
} from '@closure/shared-contracts';

// CR-005 test seam: node:fs's ESM namespace is frozen (vi.spyOn refuses), so a
// selective pass-through module mock stands in for the spy — it throws ONCE on
// the task-models sidecar removal while armed, everything else hits real fs.
const rmFailArmed = vi.hoisted(() => ({ armed: false }));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    rmSync: ((target: unknown, options: unknown) => {
      if (
        rmFailArmed.armed &&
        typeof target === 'string' &&
        target.endsWith(path.join('task-models.yaml'))
      ) {
        rmFailArmed.armed = false;
        throw new Error('EPERM: locked');
      }
      return actual.rmSync(
        target as Parameters<typeof actual.rmSync>[0],
        options as Parameters<typeof actual.rmSync>[1],
      );
    }) as typeof actual.rmSync,
  };
});

const {
  handle,
  showOpenDialog,
  safeStorage,
  reindexAll,
  reindexAllCraft,
  reindexAssetCards,
  reindexAllSettingMd,
  rebuildChapterChunks,
  listChapterSummaries,
  reindexChapterSummaryEntry,
  getProjectById,
  getProject,
  getDb,
  rebuildRegisteredVectorSources,
  warn,
  info,
} = vi.hoisted(() => ({
  handle: vi.fn(),
  showOpenDialog: vi.fn(),
  safeStorage: {
    isEncryptionAvailable: vi.fn(() => true),
    getSelectedStorageBackend: vi.fn(() => 'gnome_libsecret'),
    encryptString: vi.fn((value: string) => Buffer.from(`v10${value}`, 'utf-8')),
    decryptString: vi.fn((buf: Buffer) => buf.toString('utf-8').slice(3)),
  },
  reindexAll: vi.fn(),
  reindexAllCraft: vi.fn(),
  // Story 2.7 GAP2: reindexAllForChangedModel now also reindexes asset_cards per
  // project (resolved via getProjectById). Mock both so the wiring test can assert
  // the call + the existing tests' incidental embeddingModel changes don't spawn a
  // real asset_cards reindex.
  reindexAssetCards: vi.fn(),
  // dogfood #39 (T2 C1): the sweep's recovery surface now covers the full five
  // story faces — setting_md + chapter chunks + per-episode chapter summaries
  // (mirror the manual rebuild). Mock the three new feeders.
  reindexAllSettingMd: vi.fn(),
  rebuildChapterChunks: vi.fn(),
  listChapterSummaries: vi.fn(),
  reindexChapterSummaryEntry: vi.fn(),
  getProjectById: vi.fn(),
  // settingMdIndexer.runReindexAllSettingMd 调 getProject（按 path 解析 projectId，与 getProjectById 不同）。
  // 缺此 mock 致 unhandled rejection（vi.mock 返 undefined → 调 undefined 抛）。返 undefined → projectId 缺 →
  // runReindexAllSettingMd 早返回 graceful（mirror getProjectById default undefined 模式，Story 2.7 GAP2）。
  getProject: vi.fn(),
  getDb: vi.fn(),
  rebuildRegisteredVectorSources: vi.fn(),
  warn: vi.fn(),
  info: vi.fn(),
}));

vi.mock('electron', () => {
  const testMainFrame = { id: 1, url: 'app://renderer/index.html' };
  const testMainFrameEvent = {
    sender: { id: 1, mainFrame: testMainFrame, isDestroyed: () => false },
    senderFrame: testMainFrame,
  };
  const normalizeMainFrameEvent = (event: unknown): unknown =>
    event && typeof event === 'object' && ('sender' in event || 'senderFrame' in event)
      ? event
      : testMainFrameEvent;
  return {
    ipcMain: {
      handle: (channel: string, listener: (event: unknown, ...args: unknown[]) => unknown) =>
        handle(channel, (event?: unknown, ...args: unknown[]) =>
          listener(normalizeMainFrameEvent(event), ...args),
        ),
    },
    dialog: { showOpenDialog },
    safeStorage,
    // 08-25 背景：registerConfigIpc 注册期 allowPath(userData/wallpaper) → mock getPath。
    app: { getPath: () => `${process.cwd()}/test-tmp-user-data` },
  };
});

// CR-01: configIpc now imports reindexAll (closureIndexer) + reindexAllCraft
// (closureCraftIndexer, Story 2.1) + getDb (db/index) to trigger a reindex on an
// embedding-model change. Mock all three so (a) the existing tests that
// incidentally change embeddingModel don't touch the real DB / spawn a real
// reindex, and (b) the wiring test can assert reindexAll is called per distinct
// project_id. The logger is mocked so the reindex start/done/warn logs do not
// touch ~/.orison/logs.
vi.mock('../main/db/closureIndexer', () => ({ reindexAll }));
vi.mock('../main/db/closureCraftIndexer', () => ({ reindexAllCraft }));
vi.mock('../main/db/assetCardsIndexer', () => ({ reindexAssetCards }));
vi.mock('../main/db/settingMdIndexer', () => ({ reindexAllSettingMd }));
vi.mock('../main/db/chapterChunkIndexer', () => ({ rebuildChapterChunks }));
vi.mock('../main/db/chapterSummaryIndexer', () => ({ reindexChapterSummaryEntry }));
vi.mock('../main/db/worldStateRepository', () => ({ listChapterSummaries }));
vi.mock('../main/db/projectRepository', () => ({
  getProjectById,
  getProject,
  listProjects: vi.fn(() => []),
}));
vi.mock('../main/db/index', () => ({ getDb }));
vi.mock('../main/db/vectorRebuild', () => ({ rebuildRegisteredVectorSources }));
vi.mock('../main/logger', () => ({ getLogger: () => ({ warn, info }) }));

import {
  _setModelConfigDirForTest,
  registerConfigIpc,
  embeddingModelChanged,
  reindexAllForChangedModel,
  readTaskModelSlots,
  readTaskModelPools,
  readModelConfigFromDisk,
} from '../main/ipc/configIpc';
import { isEmbeddingSweepInflight, runWithEmbeddingSweepGate } from '../main/db/embeddingSweepGate';
import {
  importSelectedGoogleCredential,
  resolveSelectedGoogleAuth,
} from '../main/runtime/piDurable/googleCredentials';

const TEST_MODEL_DIR = path.join(process.cwd(), 'test-tmp-model-config');

describe('Google selected native configuration persistence', () => {
  beforeEach(() => {
    handle.mockReset();
    showOpenDialog.mockReset();
    _setModelConfigDirForTest(TEST_MODEL_DIR);
    rmBestEffort(TEST_MODEL_DIR);
    safeStorage.isEncryptionAvailable.mockReturnValue(true);
    safeStorage.encryptString.mockImplementation((value) => Buffer.from(`v10${value}`));
    safeStorage.decryptString.mockImplementation((value) => value.toString().slice(3));
    registerConfigIpc();
  });
  afterEach(() => {
    _setModelConfigDirForTest(null);
    rmBestEffort(TEST_MODEL_DIR);
    safeStorage.isEncryptionAvailable.mockReturnValue(true);
  });
  it('requires explicit target selection before Main opens the official ADC file picker', async () => {
    mkdirSync(TEST_MODEL_DIR, { recursive: true });
    const source = path.join(TEST_MODEL_DIR, 'official ADC 中文.json');
    const adc = {
      type: 'authorized_user',
      client_id: 'synthetic-selected-client',
      client_secret: 'synthetic-client-secret',
      refresh_token: 'synthetic-refresh',
    };
    writeFileSync(source, JSON.stringify(adc));
    showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [source] });
    const pick = handle.mock.calls.find(
      ([channel]) => channel === 'config:select-google-credential',
    )![1];
    await expect(
      pick({}, { identity: 'label', project: '', location: 'global' }),
    ).rejects.toThrow();
    expect(showOpenDialog).not.toHaveBeenCalled();
    const selection = {
      identity: 'unverified account label',
      project: 'selected-project',
      location: 'global',
    };
    const view = await pick({}, selection);
    expect(view).toMatchObject({
      ...selection,
      sourceType: 'authorized_user',
      principal: 'unknown',
      quotaProject: 'unknown',
      billingProject: 'unknown',
    });
    expect(showOpenDialog).toHaveBeenCalledOnce();
    for (const value of [source, adc.client_id, adc.client_secret, adc.refresh_token])
      expect(JSON.stringify(view)).not.toContain(value);
    expect(view).not.toHaveProperty('expiresAt');
    expect(view).not.toHaveProperty('accessToken');
  });
  it('roundtrips all native channel selections while renderer readback excludes endpoint keys and OAuth tokens', async () => {
    const config: ModelConfig = {
      keys: [
        {
          id: 'google_dev',
          name: 'Developer',
          protocol: 'google-generative-ai',
          apiKey: 'synthetic-google-api-key',
          google: { channel: 'gemini-developer', identity: 'developer@example.invalid' },
          models: [{ id: 'gemini-2.5-flash', alias: 'Gemini', capability: 'text', enabled: true }],
        },
        {
          id: 'google_vertex',
          name: 'Vertex',
          protocol: 'google-vertex',
          google: {
            channel: 'vertex',
            identity: 'vertex@example.invalid',
            project: 'selected-project',
            location: 'global',
            credentialRef: 'google-selected:00000000-0000-0000-0000-000000000001',
          },
          models: [{ id: 'gemini-2.5-pro', alias: 'Gemini', capability: 'text', enabled: true }],
        },
        {
          id: 'google_web',
          name: 'Studio',
          protocol: 'google-studio',
          baseUrl: 'http://127.0.0.1:9187/v1beta',
          apiKey: 'synthetic-proxy-key',
          google: { channel: 'studio-web', identity: 'web@example.invalid' },
          models: [
            { id: 'gemini-3.1-pro-preview', alias: 'Gemini', capability: 'text', enabled: true },
          ],
        },
      ],
    };
    const save = handle.mock.calls.find(([channel]) => channel === 'config:save-model')![1];
    await save({}, config);
    const disk = readModelConfigFromDisk();
    for (let i = 0; i < 3; i++) {
      expect(disk.keys[i].google).toEqual(config.keys[i].google);
      expect(disk.keys[i].protocol).toBe(config.keys[i].protocol);
    }
    const view = handle.mock.calls.find(([channel]) => channel === 'config:load-model')![1]();
    expect(JSON.stringify(view)).not.toContain('synthetic-google-api-key');
    expect(JSON.stringify(view)).not.toContain('synthetic-proxy-key');
    expect(
      readFileSync(path.join(TEST_MODEL_DIR, 'keys/google_vertex.yaml'), 'utf8'),
    ).not.toContain('apiKey:');
    expect(readFileSync(path.join(TEST_MODEL_DIR, 'keys/google_dev.yaml'), 'utf8')).not.toContain(
      'synthetic-google-api-key',
    );
    await save({}, view);
    expect(readModelConfigFromDisk().keys[0].apiKey).toBe('synthetic-google-api-key');
  });
  it('imports an official ADC source encrypted and enforces explicit identity/project/location on every use', async () => {
    mkdirSync(TEST_MODEL_DIR, { recursive: true });
    const source = path.join(TEST_MODEL_DIR, 'synthetic-selected.json');
    const credential = {
      type: 'authorized_user',
      client_id: 'synthetic-client',
      client_secret: 'synthetic-client-secret',
      refresh_token: 'synthetic-refresh-token',
    };
    writeFileSync(source, JSON.stringify(credential));
    const view = importSelectedGoogleCredential(source, {
      identity: 'unverified user label',
      project: 'selected-project',
      location: 'us-central1',
    });
    expect(view).not.toHaveProperty('accessToken');
    const selected = {
      channel: 'vertex' as const,
      identity: view.identity,
      project: view.project,
      location: view.location,
      credentialRef: view.credentialRef,
    };
    const auth = (await resolveSelectedGoogleAuth(selected, {
      fetch: async () =>
        new Response(
          JSON.stringify({
            access_token: 'synthetic-selected-access-token',
            token_type: 'Bearer',
            expires_in: 3600,
          }),
          { headers: { 'Content-Type': 'application/json' } },
        ),
    }))!;
    expect(auth.accessToken).toBe('synthetic-selected-access-token');
    auth.assertCurrent();
    const stored = readFileSync(
      path.join(
        TEST_MODEL_DIR,
        'google-credentials',
        `${view.credentialRef.slice('google-selected:'.length)}.json`,
      ),
      'utf8',
    );
    expect(stored).not.toContain(credential.refresh_token);
    expect(stored).not.toContain(credential.client_secret);
    await expect(
      resolveSelectedGoogleAuth({ ...selected, project: 'other-project' }),
    ).rejects.toThrow('identity-mismatch');
    await expect(
      resolveSelectedGoogleAuth({ ...selected, identity: 'other@example.invalid' }),
    ).rejects.toThrow('identity-mismatch');
    await expect(resolveSelectedGoogleAuth({ ...selected, location: 'global' })).rejects.toThrow(
      'identity-mismatch',
    );
    writeFileSync(
      path.join(
        TEST_MODEL_DIR,
        'google-credentials',
        `${view.credentialRef.slice('google-selected:'.length)}.json`,
      ),
      '{}',
    );
    expect(() => auth.assertCurrent()).toThrow('credential-changed');
  });
  it('refuses unavailable encryption without any plaintext fallback', () => {
    safeStorage.isEncryptionAvailable.mockReturnValue(false);
    expect(() =>
      importSelectedGoogleCredential(path.join(TEST_MODEL_DIR, 'unused.json'), {
        identity: 'unverified label',
        project: 'selected-project',
        location: 'global',
      }),
    ).toThrow('encryption-unavailable');
    expect(existsSync(path.join(TEST_MODEL_DIR, 'google-credentials'))).toBe(false);
  });
  it('does not reuse another channel or identity credential through the redaction sentinel', async () => {
    const save = handle.mock.calls.find(([channel]) => channel === 'config:save-model')![1];
    const config: ModelConfig = {
      keys: [
        {
          id: 'google_dev',
          name: 'Developer',
          protocol: 'google-generative-ai',
          apiKey: 'synthetic-api-key',
          google: { channel: 'gemini-developer', identity: 'selected@example.invalid' },
          models: [{ id: 'gemini-2.5-pro', alias: 'Gemini', capability: 'text', enabled: true }],
        },
      ],
    };
    await save({}, config);
    const before = readFileSync(path.join(TEST_MODEL_DIR, 'keys/google_dev.yaml'), 'utf8');
    await expect(
      save(
        {},
        {
          keys: [
            {
              ...config.keys[0],
              apiKey: '',
              google: { channel: 'gemini-developer', identity: 'other@example.invalid' },
            },
          ],
        },
      ),
    ).rejects.toThrow('key-required-for-selected-identity');
    await expect(
      save({}, { keys: [{ ...config.keys[0], apiKey: 'Bearer synthetic-oauth' }] }),
    ).rejects.toThrow('oauth-token-is-not-an-api-key');
    expect(readFileSync(path.join(TEST_MODEL_DIR, 'keys/google_dev.yaml'), 'utf8')).toBe(before);
  });
  it('refuses a malformed saved Google selection instead of silently picking another paid key', async () => {
    mkdirSync(path.join(TEST_MODEL_DIR, 'keys'), { recursive: true });
    writeFileSync(
      path.join(TEST_MODEL_DIR, 'keys/google_bad.yaml'),
      stringifyFlatYaml({
        id: 'google_bad',
        name: 'Bad',
        protocol: 'google-vertex',
        google: '{"channel":"vertex"}',
        'models.0.id': 'gemini-2.5-pro',
      }),
    );
    expect(() => readModelConfigFromDisk()).toThrow('google-config-invalid');
  });
  describe('D4 Settings repair and plan persistence', () => {
    afterEach(() => vi.unstubAllGlobals());
    const normal = {
      id: 'other',
      name: 'Other',
      protocol: 'openai-compatible' as const,
      baseUrl: 'https://api.example.invalid/v1',
      apiKey: 'synthetic-retained-key',
      models: [
        {
          id: 'normal-model',
          alias: resolveModelInfo('normal-model').alias,
          capability: 'text' as const,
          enabled: true,
        },
      ],
    };
    const vertex = {
      id: 'broken',
      name: 'Repair Vertex',
      protocol: 'google-vertex' as const,
      google: {
        channel: 'vertex' as const,
        identity: 'selected label',
        project: 'selected-project',
        location: 'global',
        credentialRef: 'google-selected:00000000-0000-0000-0000-000000000001',
      },
      models: [
        { id: 'gemini-2.5-pro', alias: 'Gemini', capability: 'text' as const, enabled: true },
      ],
    };
    const handlers = () => ({
      save: handle.mock.calls.find(([channel]) => channel === 'config:save-model')![1],
      load: handle.mock.calls.find(([channel]) => channel === 'config:load-model')![1],
    });
    it.each(['repair', 'remove'] as const)(
      'loads a malformed Google entry for %s while real generation stays closed and other keys/refs survive',
      async (action) => {
        const { save, load } = handlers();
        const ref = { keyId: normal.id, modelId: normal.models[0].id };
        await save({}, { keys: [vertex, normal], rerankBackend: 'local', rerankModel: ref });
        const brokenPath = path.join(TEST_MODEL_DIR, 'keys/broken.yaml');
        const raw = parseFlatYaml(readFileSync(brokenPath, 'utf8'));
        raw.google = '{"channel":"vertex","accessToken":"synthetic-never-echo-invalid-json"}';
        writeFileSync(brokenPath, stringifyFlatYaml(raw));
        const brokenBytes = readFileSync(brokenPath, 'utf8');
        const otherBytes = readFileSync(path.join(TEST_MODEL_DIR, 'keys/other.yaml'), 'utf8');
        const view = load() as ModelConfig;
        expect(view.keys).toHaveLength(2);
        expect(view.keys.find((key) => key.id === vertex.id)).toMatchObject({
          protocol: 'google-vertex',
          models: [expect.objectContaining({ id: vertex.models[0].id, enabled: true })],
        });
        expect(view.keys.find((key) => key.id === vertex.id)?.google).toBeUndefined();
        expect(JSON.stringify(view)).not.toContain(normal.apiKey);
        expect(JSON.stringify(warn.mock.calls)).not.toContain('synthetic-never-echo-invalid-json');
        expect(warn).toHaveBeenCalledWith(
          expect.objectContaining({ keyId: vertex.id }),
          expect.stringContaining('google-config-invalid'),
        );
        const fetch = vi.fn(async () => {
          throw new Error('unqualified model I/O');
        });
        vi.stubGlobal('fetch', fetch);
        const { handleGenerateText } = await import('../main/ipc/modelGatewayIpc');
        await expect(
          handleGenerateText({
            ref: { keyId: vertex.id, modelId: vertex.models[0].id },
            request: {
              model: vertex.models[0].id,
              messages: [{ role: 'user', content: 'must refuse' }],
            },
          }),
        ).rejects.toThrow('google-config-invalid');
        expect(fetch).not.toHaveBeenCalled();
        await expect(save({}, view)).rejects.toThrow();
        expect(readFileSync(brokenPath, 'utf8')).toBe(brokenBytes);
        const keys =
          action === 'remove'
            ? view.keys.filter((key) => key.id !== vertex.id)
            : view.keys.map((key) =>
                key.id === vertex.id ? { ...key, google: vertex.google } : key,
              );
        await save({}, { ...view, keys });
        expect(readModelConfigFromDisk()).toMatchObject({
          rerankBackend: 'local',
          rerankModel: ref,
        });
        expect(readModelConfigFromDisk().keys.find((key) => key.id === normal.id)?.apiKey).toBe(
          normal.apiKey,
        );
        expect(readFileSync(path.join(TEST_MODEL_DIR, 'keys/other.yaml'), 'utf8')).toBe(otherBytes);
        if (action === 'remove') expect(existsSync(brokenPath)).toBe(false);
        else
          expect(
            readModelConfigFromDisk().keys.find((key) => key.id === vertex.id)?.google,
          ).toEqual(vertex.google);
      },
    );
    it('keeps malformed rerankBackend choice strict on both Settings and Main reads', () => {
      mkdirSync(TEST_MODEL_DIR, { recursive: true });
      writeFileSync(
        path.join(TEST_MODEL_DIR, 'rerank-model.yaml'),
        'backend: unsupported\nkeyId: retained\nmodelId: remote-model\n',
      );
      expect(() => handlers().load()).toThrow('rerank-assignment-invalid');
      expect(() => readModelConfigFromDisk()).toThrow('rerank-assignment-invalid');
    });
    it.each([false, true])(
      'preserves a credential-free selected plan through save/load and ordinary fast/fallback dispatch (fallback=%s)',
      async (fallback) => {
        const { save, load } = handlers();
        const plan = {
          id: 'selected-plan',
          name: 'Selected plan',
          protocol: 'openai-chatgpt',
          models: [{ id: 'gpt-6.1-sol', alias: 'Plan model', capability: 'text', enabled: true }],
        };
        await save({}, { keys: [plan, normal] });
        const view = load() as ModelConfig;
        await save({}, view);
        const disk = readModelConfigFromDisk();
        const selected = disk.keys.find((key) => key.id === plan.id)!;
        expect(selected.protocol).toBe('openai-chatgpt');
        expect(selected.apiKey).toBeUndefined();
        expect(selected.baseUrl).toBeUndefined();
        const yaml = readFileSync(path.join(TEST_MODEL_DIR, 'keys/selected-plan.yaml'), 'utf8');
        expect(yaml).not.toContain('apiKey:');
        expect(yaml).not.toContain('baseUrl:');
        const { resolveModel, handleGenerateText, handleGenerateTextStream } = await import(
          '../main/ipc/modelGatewayIpc'
        );
        const ref = { keyId: plan.id, modelId: plan.models[0].id };
        expect(resolveModel(ref).protocol).toBe('openai-chatgpt');
        const fetch = vi.fn(async () => {
          throw new Error('plan reached API billing');
        });
        vi.stubGlobal('fetch', fetch);
        const onFallback = vi.fn();
        const payload = {
          ref,
          request: {
            model: ref.modelId,
            messages: [
              { role: 'user' as const, content: 'must refuse without native registration' },
            ],
          },
          ...(fallback
            ? { fallbacks: [{ ref: { keyId: normal.id, modelId: normal.models[0].id } }] }
            : {}),
        };
        await expect(handleGenerateText(payload, undefined, onFallback)).rejects.toThrow(
          'chatgpt-plan-native-admission-required',
        );
        await expect(
          handleGenerateTextStream(payload, undefined, () => {}, onFallback),
        ).rejects.toThrow('chatgpt-plan-native-admission-required');
        expect(fetch).not.toHaveBeenCalled();
        expect(onFallback).not.toHaveBeenCalled();
      },
    );
    it('rejects plan API credentials/endpoints before changing any persisted key', async () => {
      const { save } = handlers();
      await save({}, { keys: [normal] });
      const file = path.join(TEST_MODEL_DIR, 'keys/other.yaml');
      const before = readFileSync(file, 'utf8');
      for (const fields of [
        { baseUrl: normal.baseUrl },
        { apiKey: normal.apiKey },
        { customHeaders: { Authorization: 'Bearer synthetic-never-save' } },
        { cliConfigRef: 'not-a-plan-registration' },
      ]) {
        await expect(
          save(
            {},
            {
              keys: [
                {
                  id: normal.id,
                  name: normal.name,
                  protocol: 'openai-chatgpt',
                  models: normal.models,
                  ...fields,
                },
              ],
            },
          ),
        ).rejects.toThrow();
        expect(readFileSync(file, 'utf8')).toBe(before);
      }
    });
    it('keeps hand-edited API-shaped plan identity without exposing or consuming its secret fields', async () => {
      mkdirSync(path.join(TEST_MODEL_DIR, 'keys'), { recursive: true });
      writeFileSync(
        path.join(TEST_MODEL_DIR, 'keys/plan-bad.yaml'),
        stringifyFlatYaml({
          id: 'plan-bad',
          name: 'Plan',
          protocol: 'openai-chatgpt',
          baseUrl: normal.baseUrl,
          apiKey: 'never-decrypt-this-plan-field',
          'headers.Authorization': 'Bearer synthetic-never-expose',
          'models.0.id': 'gpt-6.1-sol',
          'models.0.enabled': true,
        }),
      );
      const view = handlers().load() as ModelConfig;
      expect(view.keys[0].protocol).toBe('openai-chatgpt');
      expect(view.keys[0].customHeaders).toBeUndefined();
      expect(JSON.stringify(view)).not.toContain('synthetic-never-expose');
      expect(JSON.stringify(view)).not.toContain('never-decrypt');
      const fetch = vi.fn(async () => {
        throw new Error('API-shaped plan reached I/O');
      });
      vi.stubGlobal('fetch', fetch);
      const { handleGenerateText } = await import('../main/ipc/modelGatewayIpc');
      await expect(
        handleGenerateText({
          ref: { keyId: 'plan-bad', modelId: 'gpt-6.1-sol' },
          request: { model: 'gpt-6.1-sol', messages: [{ role: 'user', content: 'must refuse' }] },
        }),
      ).rejects.toThrow('chatgpt-plan-native-admission-required');
      expect(fetch).not.toHaveBeenCalled();
    });
  });
});

const SAMPLE_CONFIG: ModelConfig = {
  keys: [
    {
      id: 'key_001',
      name: 'Main relay',
      protocol: 'openai-compatible',
      apiKey: 'sk-test',
      baseUrl: 'https://relay.example.com/v1',
      models: [{ id: 'gpt-4o-mini', alias: 'GPT 4o mini', capability: 'text', enabled: true }],
    },
    {
      id: 'key_002',
      name: 'Image relay',
      protocol: 'openai-compatible',
      apiKey: 'sk-image',
      baseUrl: 'https://relay.example.com/v1',
      models: [{ id: 'gpt-image-1', alias: 'GPT Image 1', capability: 'image', enabled: true }],
    },
  ],
};

// Root-level reset: the CR-01 mocks (reindexAll/getDb/warn/info) are shared
// across every describe in this file. Reset their call history before EACH test
// so fire-and-forget reindex calls from one test never bleed into the assertions
// of the next. `mockReset` also clears mockReturnValue/Implementation, so each
// describe's own beforeEach re-establishes the defaults it needs.
beforeEach(() => {
  reindexAll.mockReset();
  getDb.mockReset();
  warn.mockReset();
  info.mockReset();
  // CR-005 seam safety: never let an unconsumed armed rmSync failure from a
  // failed test bleed into the next one.
  rmFailArmed.armed = false;
  // Story 2.7 GAP2: reset the asset_cards wiring mocks too (shared across describes).
  reindexAssetCards.mockReset();
  getProjectById.mockReset();
  // dogfood #39 (T2 C1): reset the sweep's full-recovery-surface mocks (mirror the
  // GAP2 pattern — defaults resolve cleanly / return empty so incidental
  // embeddingModel changes in existing tests stay no-ops).
  reindexAllSettingMd.mockReset();
  reindexAllSettingMd.mockResolvedValue({ reindexed: 0, orphaned: 0 });
  rebuildChapterChunks.mockReset();
  rebuildChapterChunks.mockResolvedValue({ reindexed: 0, orphaned: 0 });
  listChapterSummaries.mockReset();
  listChapterSummaries.mockReturnValue([]);
  reindexChapterSummaryEntry.mockReset();
  reindexChapterSummaryEntry.mockResolvedValue(undefined);
  rebuildRegisteredVectorSources.mockReset();
  rebuildRegisteredVectorSources.mockResolvedValue({
    registeredWorks: [],
    originalUnits: 0,
    attempted: [],
    gaps: [],
    payloads: { current: 0, unpublished: 0, retired: 0, errors: 0 },
  });
});

describe('model config IPC', () => {
  beforeEach(() => {
    handle.mockReset();
    _setModelConfigDirForTest(TEST_MODEL_DIR);
    rmBestEffort(TEST_MODEL_DIR);
    // CR-01 mocks: default getDb returns no closure_entry projects (so any
    // incidental embeddingModel change in the existing tests is a no-op sweep),
    // reindexAll resolves cleanly, logs reset.
    getDb.mockReturnValue({ prepare: () => ({ all: () => [] }) });
    reindexAll.mockResolvedValue({ reindexed: 0, dimChanged: false, newDim: null });
    // Story 2.1: reindexAllForChangedModel also reindexes the craft KB. Default
    // mock resolves cleanly so the existing tests' incidental embeddingModel
    // changes don't spawn a real craft reindex. Reset call history so the wiring
    // test can assert exactly one craft reindex (the fire-and-forget sweep from
    // prior tests would otherwise accumulate calls on this shared mock).
    reindexAllCraft.mockReset();
    reindexAllCraft.mockResolvedValue({ reindexed: 0, dimChanged: false, newDim: null });
    // Story 2.7 GAP2: default getProjectById returns undefined (no registry path)
    // so incidental embeddingModel changes in the existing tests skip the
    // asset_cards reindex path. reindexAssetCards resolves cleanly just in case.
    getProjectById.mockReturnValue(undefined);
    reindexAssetCards.mockResolvedValue({ reindexed: 0, orphaned: 0 });
  });

  afterEach(() => {
    _setModelConfigDirForTest(null);
    rmBestEffort(TEST_MODEL_DIR);
  });

  it('writes one YAML file per key in keys/ directory', async () => {
    registerConfigIpc();
    const saveCall = handle.mock.calls.find(([channel]) => channel === 'config:save-model');
    expect(saveCall).toBeTruthy();

    const [, saveHandler] = saveCall!;
    await saveHandler({}, SAMPLE_CONFIG);

    const keyFile = parseFlatYaml(
      readFileSync(path.join(TEST_MODEL_DIR, 'keys', 'key_001.yaml'), 'utf-8'),
    );
    expect(keyFile).toMatchObject({
      id: 'key_001',
      name: 'Main relay',
      protocol: 'openai-compatible',
      apiKey: `csv1:${Buffer.from('v10sk-test', 'utf-8').toString('base64')}`,
      baseUrl: 'https://relay.example.com/v1',
      'models.0.id': 'gpt-4o-mini',
      'models.0.capability': 'text',
      'models.0.alias': 'GPT 4o mini',
      'models.0.enabled': true,
    });
  });

  // dogfood 2026-08-21（#41 追修）：读取时治愈存量脏派生字段——registry 修 bug 后
  // 旧配置（截断 alias、误标 capability）不靠用户重新拉取，加载即重算。
  it('load heals stale derived fields (truncated alias / wrong capability), keeps enabled', async () => {
    registerConfigIpc();
    const saveCall = handle.mock.calls.find(([channel]) => channel === 'config:save-model');
    const loadCall = handle.mock.calls.find(([channel]) => channel === 'config:load-model');

    const staleConfig: ModelConfig = {
      keys: [
        {
          ...SAMPLE_CONFIG.keys[0],
          models: [
            // 盘上实录形态：截断 alias + 误标 text 的 embedding/reranker。
            {
              id: 'Qwen/Qwen3-Embedding-8B',
              alias: 'Embedding Qwen/Qwen3-Embedd',
              capability: 'text',
              enabled: true,
            },
            {
              id: 'Qwen/Qwen3-Reranker-8B',
              alias: 'Qwen/Qwen3-Reranker-8B',
              capability: 'text',
              enabled: false,
            },
          ],
        },
      ],
    };
    await saveCall![1]({}, staleConfig satisfies ModelConfig);
    const result = (await loadCall![1]({})) as ModelConfig;

    expect(result.keys[0].models[0]).toMatchObject({
      id: 'Qwen/Qwen3-Embedding-8B',
      alias: 'Qwen3-Embedding-8B',
      capability: 'embedding',
      enabled: true, // 用户 authored 状态保留
    });
    expect(result.keys[0].models[1]).toMatchObject({
      id: 'Qwen/Qwen3-Reranker-8B',
      alias: 'Qwen3-Reranker-8B',
      capability: 'rerank',
      enabled: false,
    });
  });

  it('round-trips save then load', async () => {
    registerConfigIpc();
    const saveCall = handle.mock.calls.find(([channel]) => channel === 'config:save-model');
    const loadCall = handle.mock.calls.find(([channel]) => channel === 'config:load-model');

    await saveCall![1]({}, SAMPLE_CONFIG);
    const result = (await loadCall![1]({})) as ModelConfig;

    expect(result.keys).toHaveLength(2);
    expect(result.keys[0].id).toBe('key_001');
    expect(result.keys[0].models[0].id).toBe('gpt-4o-mini');
    expect(result.keys[1].id).toBe('key_002');
  });

  // 09-12 agy provider：CLI 键的盘面往返——写侧不落 HTTP 凭据（形态互斥的盘面镜像），
  // cliExecutable 是判别载荷；读回 strict face 原样通过。HTTP 键文件键集不变（零回归门）。
  it('round-trips an antigravity-cli key: cliExecutable persisted, no HTTP credentials on disk', async () => {
    registerConfigIpc();
    const saveCall = handle.mock.calls.find(([channel]) => channel === 'config:save-model');
    const loadCall = handle.mock.calls.find(([channel]) => channel === 'config:load-model');

    const config: ModelConfig = {
      keys: [
        ...SAMPLE_CONFIG.keys,
        {
          id: 'key_agy',
          name: 'Antigravity CLI',
          protocol: 'antigravity-cli',
          // 渲染层 apiKey '' 哨兵（save face tolerate；CLI 分支写侧忽略该字段）。
          apiKey: '',
          cliExecutable: 'C:\\Users\\me\\AppData\\Local\\agy\\bin\\agy.exe',
          models: [
            {
              id: 'gemini-3.8-pro-high',
              alias: 'Gemini 3.8 Pro (high)',
              capability: 'text',
              enabled: true,
            },
          ],
        },
      ],
    };
    await saveCall![1]({}, config);

    const agyFile = parseFlatYaml(
      readFileSync(path.join(TEST_MODEL_DIR, 'keys', 'key_agy.yaml'), 'utf-8'),
    );
    expect(agyFile).toMatchObject({
      id: 'key_agy',
      protocol: 'antigravity-cli',
      cliExecutable: 'C:\\Users\\me\\AppData\\Local\\agy\\bin\\agy.exe',
      'models.0.id': 'gemini-3.8-pro-high',
    });
    // 不落 HTTP 凭据（键不存在，而非空串占位）。
    expect(Object.keys(agyFile)).not.toContain('baseUrl');
    expect(Object.keys(agyFile)).not.toContain('apiKey');

    // HTTP 键文件键集不变（既有写入序零回归）。
    const httpFile = parseFlatYaml(
      readFileSync(path.join(TEST_MODEL_DIR, 'keys', 'key_001.yaml'), 'utf-8'),
    );
    expect(httpFile).toMatchObject({
      protocol: 'openai-compatible',
      baseUrl: 'https://relay.example.com/v1',
    });
    expect(Object.keys(httpFile)).toContain('apiKey');

    // 读回：CLI 键 cliExecutable 在场；baseUrl undefined（盘上本就缺席）。apiKey ''
    // 是 renderer-facing redaction 形态（redactModelConfig 对所有键统一打 ''，非 CLI
    // 键特有——盘级断言已证键不存在）。
    const result = (await loadCall![1]({})) as ModelConfig;
    const agyKey = result.keys.find((k) => k.id === 'key_agy');
    expect(agyKey?.protocol).toBe('antigravity-cli');
    expect(agyKey?.cliExecutable).toContain('agy.exe');
    expect(agyKey?.baseUrl).toBeUndefined();
    expect(agyKey?.apiKey).toBe('');
  });

  it.each(['openai-compatible', 'claude-code-cli'] as const)(
    'saves and reloads true/false/automatic vision for %s without changing the declaration',
    async (protocol) => {
      registerConfigIpc();
      const save = handle.mock.calls.find(([channel]) => channel === 'config:save-model')![1];
      const load = handle.mock.calls.find(([channel]) => channel === 'config:load-model')![1];
      for (const vision of [true, false, undefined]) {
        const config: ModelConfig = {
          keys: [
            {
              id: 'vision-declaration',
              name: 'Owned declaration',
              protocol,
              ...(protocol === 'openai-compatible'
                ? { baseUrl: 'http://127.0.0.1:1', apiKey: 'not-sent' }
                : { cliExecutable: 'owned-fixture', apiKey: '' }),
              models: [
                {
                  id: 'unknown-owned-model',
                  alias: 'Custom',
                  capability: 'text',
                  enabled: true,
                  ...(vision === undefined ? {} : { defaults: { vision } }),
                },
              ],
            },
          ],
        };
        await save({}, config);
        const flat = parseFlatYaml(
          readFileSync(path.join(TEST_MODEL_DIR, 'keys/vision-declaration.yaml'), 'utf8'),
        );
        const reloaded = (await load({})) as ModelConfig;
        expect(reloaded.keys[0].models[0].defaults).toEqual(
          vision === undefined ? undefined : { vision },
        );
        if (vision === undefined) expect(flat).not.toHaveProperty('models.0.defaults.vision');
        else expect(flat['models.0.defaults.vision']).toBe(vision);
      }
    },
  );

  // ── 09-12 子3 W3（design §7）：provider 参数面盘格式往返 + 旧格式字节不变 + lenient 读 ──
  it('round-trips the 子3 params face: headers 平铺 / timeout / 流式禁用 / 证书 / defaults / extraBody JSON-string / pricing', async () => {
    registerConfigIpc();
    const saveCall = handle.mock.calls.find(([channel]) => channel === 'config:save-model');
    const loadCall = handle.mock.calls.find(([channel]) => channel === 'config:load-model');

    const config: ModelConfig = {
      keys: [
        {
          id: 'key_p3rt',
          name: 'Params RT',
          protocol: 'openai-compatible',
          apiKey: 'sk-rt',
          baseUrl: 'https://relay.example.com/v1',
          customHeaders: {
            'X-Route-Tag': 'closure',
            'X-Num': '12345',
            'X-Drift-Null': 'null',
            'X-Drift-Yes': 'yes',
          },
          timeoutSeconds: 90,
          streamingDisabled: true,
          verifySsl: true,
          models: [
            {
              id: 'rt-model',
              alias: 'RT Model',
              capability: 'text',
              enabled: true,
              defaults: {
                temperature: 0.7,
                topP: 0.9,
                frequencyPenalty: -0.2,
                presencePenalty: 0.3,
                contextWindow: 131_072,
                maxOutputTokens: 16_384,
              },
              extraBody: { safe_prompt: true, vendor: { min_p: 0.05 } },
              pricing: { inputPerMillion: 1.5, outputPerMillion: 7.5, cachedInputPerMillion: 0.2 },
            },
          ],
        },
      ],
    };
    await saveCall![1]({}, config);

    const flat = parseFlatYaml(
      readFileSync(path.join(TEST_MODEL_DIR, 'keys', 'key_p3rt.yaml'), 'utf-8'),
    );
    expect(flat).toMatchObject({
      'headers.X-Route-Tag': 'closure',
      // CR-6：header 字符串值写侧一律 flatQuoted（双引号 JSON 串）——裸写时精确数值/布尔
      // 族字符串会被 parseScalar 重释成 number/bool/null（'null' 直接丢头）。测试自身的
      // parseFlatYaml 因此读回 string（下方 load 断言钉逐字保真）。
      'headers.X-Num': '12345',
      'headers.X-Drift-Null': 'null',
      'headers.X-Drift-Yes': 'yes',
      timeoutSeconds: 90,
      streamingDisabled: true,
      verifySsl: true,
      'models.0.defaults.temperature': 0.7,
      'models.0.defaults.topP': 0.9,
      'models.0.defaults.frequencyPenalty': -0.2,
      'models.0.defaults.presencePenalty': 0.3,
      'models.0.defaults.contextWindow': 131_072,
      'models.0.defaults.maxOutputTokens': 16_384,
      'models.0.pricing.inputPerMillion': 1.5,
      'models.0.pricing.outputPerMillion': 7.5,
      'models.0.pricing.cachedInputPerMillion': 0.2,
    });
    // extraBody = 单键 JSON-string（嵌套/带点键不能展平为 dotted 子键）。
    expect(JSON.parse(flat['models.0.extraBody'] as string)).toEqual({
      safe_prompt: true,
      vendor: { min_p: 0.05 },
    });

    const result = (await loadCall![1]({})) as ModelConfig;
    const key = result.keys.find((k) => k.id === 'key_p3rt');
    expect(key?.customHeaders).toEqual({
      'X-Route-Tag': 'closure',
      'X-Num': '12345', // 数值形态读回还原 string（引号形态逐字保真）
      'X-Drift-Null': 'null', // CR-6：漂移族字符串逐字保真（裸写会被重释成 null 而丢头）
      'X-Drift-Yes': 'yes',
    });
    expect(key?.timeoutSeconds).toBe(90);
    expect(key?.streamingDisabled).toBe(true);
    expect(key?.verifySsl).toBe(true);
    expect(key?.models[0]?.defaults).toEqual({
      temperature: 0.7,
      topP: 0.9,
      frequencyPenalty: -0.2,
      presencePenalty: 0.3,
      contextWindow: 131_072,
      maxOutputTokens: 16_384,
    });
    expect(key?.models[0]?.extraBody).toEqual({ safe_prompt: true, vendor: { min_p: 0.05 } });
    expect(key?.models[0]?.pricing).toEqual({
      inputPerMillion: 1.5,
      outputPerMillion: 7.5,
      cachedInputPerMillion: 0.2,
    });
  });

  it('旧格式文件字节不变：无子3 字段的键写盘与既有序列化逐字节一致（零迁移硬门）', async () => {
    registerConfigIpc();
    const saveCall = handle.mock.calls.find(([channel]) => channel === 'config:save-model');
    await saveCall![1]({}, {
      keys: [SAMPLE_CONFIG.keys[0]],
    } satisfies ModelConfig);

    const text = readFileSync(path.join(TEST_MODEL_DIR, 'keys', 'key_001.yaml'), 'utf-8');
    const expectedApiKeyLine = stringifyFlatYaml({
      apiKey: `csv1:${Buffer.from('v10sk-test', 'utf-8').toString('base64')}`,
    }).trim();
    expect(text).toBe(
      [
        'id: key_001',
        'name: "Main relay"',
        'protocol: openai-compatible',
        'baseUrl: https://relay.example.com/v1',
        expectedApiKeyLine,
        'models.0.id: gpt-4o-mini',
        'models.0.capability: text',
        'models.0.alias: "GPT 4o mini"',
        'models.0.enabled: true',
        '',
      ].join('\n'),
    );
  });

  it('lenient 读：病态新键按缺席（坏 header 名/非数字 defaults/坏 JSON extraBody/非正整数超时），合法兄弟键存活', async () => {
    registerConfigIpc();
    const keysDir = path.join(TEST_MODEL_DIR, 'keys');
    mkdirSync(keysDir, { recursive: true });
    writeFileSync(
      path.join(keysDir, 'key_hand.yaml'),
      [
        'id: key_hand',
        'name: Hand',
        'protocol: openai-compatible',
        'baseUrl: https://relay.example.com/v1',
        'apiKey: sk-hand',
        'headers.X-Good: fine',
        'headers.Bad.Name: dropped',
        'headers.X-Num: 12345',
        'timeoutSeconds: abc',
        'streamingDisabled: maybe',
        'verifySsl: true',
        'models.0.id: m1',
        'models.0.capability: text',
        'models.0.alias: m1',
        'models.0.enabled: true',
        'models.0.defaults.temperature: 0.5',
        'models.0.defaults.topP: xyz',
        'models.0.extraBody: {"broken":',
        'models.1.id: m2',
        'models.1.capability: text',
        'models.1.alias: m2',
        'models.1.enabled: true',
        'models.1.defaults.contextWindow: 131072',
        'models.1.pricing.inputPerMillion: 1.5',
      ].join('\n') + '\n',
      'utf8',
    );

    const config = readModelConfigFromDisk();
    const key = config.keys.find((k) => k.id === 'key_hand');
    expect(key).toBeTruthy();
    expect(key?.customHeaders).toEqual({ 'X-Good': 'fine', 'X-Num': '12345' }); // 病态名丢弃、数值形态还原
    expect(key?.timeoutSeconds).toBeUndefined(); // 非数字按缺席
    expect(key?.streamingDisabled).toBeUndefined(); // 非布尔按缺席
    expect(key?.verifySsl).toBe(true);
    expect(key?.models[0]?.defaults).toEqual({ temperature: 0.5 }); // topP 非数字丢弃、兄弟字段存活
    expect(key?.models[0]?.extraBody).toBeUndefined(); // 坏 JSON 按缺席
    expect(key?.models[1]?.defaults).toEqual({ contextWindow: 131_072 });
    expect(key?.models[1]?.pricing).toEqual({ inputPerMillion: 1.5 });
  });

  // ── CR-13（09-12 子3 CR 批）：清除 round-trip——populate → clear → save → reload ──
  // 写侧是从 parsed 键全量重建 flat（仅 apiKey 有 '' 哨兵合并），子3 字段全部条件展开
  // （缺席不落键）——clear 语义 = 删键。本测试钉死「不 merge-with-existing 复活已删字段」。
  it('CR-13: 清除 round-trip——populate → clear → save → reload 后子3 字段全缺席（无 merge 复活）', async () => {
    registerConfigIpc();
    const saveCall = handle.mock.calls.find(([channel]) => channel === 'config:save-model');
    const loadCall = handle.mock.calls.find(([channel]) => channel === 'config:load-model');

    // populate：headers/timeout/流式/证书/defaults/extraBody/pricing 全配。
    await saveCall![1]({}, {
      keys: [
        {
          id: 'key_clr',
          name: 'Clear RT',
          protocol: 'openai-compatible',
          apiKey: 'sk-clr',
          baseUrl: 'https://relay.example.com/v1',
          customHeaders: { 'X-Route-Tag': 'closure' },
          timeoutSeconds: 90,
          streamingDisabled: true,
          verifySsl: true,
          models: [
            {
              id: 'm-clr',
              alias: 'M',
              capability: 'text',
              enabled: true,
              defaults: { temperature: 0.7, contextWindow: 131_072 },
              extraBody: { safe_prompt: true },
              pricing: { inputPerMillion: 1.5 },
            },
          ],
        },
      ],
    } satisfies ModelConfig);
    const seeded = (await loadCall![1]({})) as ModelConfig;
    expect(seeded.keys[0]?.customHeaders).toEqual({ 'X-Route-Tag': 'closure' });

    // clear：同键保存但子3 字段全部缺席（UI 清空后投影的二态空侧）。
    await saveCall![1]({}, {
      keys: [
        {
          id: 'key_clr',
          name: 'Clear RT',
          protocol: 'openai-compatible',
          apiKey: 'sk-clr',
          baseUrl: 'https://relay.example.com/v1',
          models: [{ id: 'm-clr', alias: 'M', capability: 'text', enabled: true }],
        },
      ],
    } satisfies ModelConfig);

    const cleared = (await loadCall![1]({})) as ModelConfig;
    const key = cleared.keys.find((k) => k.id === 'key_clr');
    expect(key?.customHeaders).toBeUndefined();
    expect(key?.timeoutSeconds).toBeUndefined();
    expect(key?.streamingDisabled).toBeUndefined();
    // verifySsl 是 CLI 容忍字段且写侧分支外共写——本用例不设即不落键。
    expect(key?.verifySsl).toBeUndefined();
    expect(key?.models[0]?.defaults).toBeUndefined();
    expect(key?.models[0]?.extraBody).toBeUndefined();
    expect(key?.models[0]?.pricing).toBeUndefined();
    // 盘面断言：flat 键不残留（不是「读侧忽略」而是「写侧删键」）。
    const flat = parseFlatYaml(
      readFileSync(path.join(TEST_MODEL_DIR, 'keys', 'key_clr.yaml'), 'utf-8'),
    );
    expect(Object.keys(flat).some((k) => k.startsWith('headers.'))).toBe(false);
    expect('timeoutSeconds' in flat).toBe(false);
    expect('streamingDisabled' in flat).toBe(false);
    expect('verifySsl' in flat).toBe(false);
    expect(Object.keys(flat).some((k) => k.includes('.defaults.'))).toBe(false);
    expect(Object.keys(flat).some((k) => k.endsWith('.extraBody'))).toBe(false);
    expect(Object.keys(flat).some((k) => k.includes('.pricing.'))).toBe(false);
  });

  // ── CR-2/3/5/7（09-12 子3 CR 批）：lenient 读侧三道闸 + 范围外丢弃 + warn 留痕 ──
  it('CR-2/3/5/7: 读侧守卫——blocked header 名/控制字符 header 值/越域 defaults/超界 timeout 丢弃且 warn，合法兄弟键存活', async () => {
    registerConfigIpc();
    const keysDir = path.join(TEST_MODEL_DIR, 'keys');
    mkdirSync(keysDir, { recursive: true });
    writeFileSync(
      path.join(keysDir, 'key_guard.yaml'),
      [
        'id: key_guard',
        'name: Guard',
        'protocol: openai-compatible',
        'baseUrl: https://relay.example.com/v1',
        'apiKey: sk-guard',
        'headers.X-Good: fine',
        // CR-3：wire 序列化关键头黑名单（与 save 面同源常量集）——手改注入不得零过滤上
        // wire。（authorization 刻意不在黑名单——网关替代鉴权语义，契约测试钉过放行。）
        'headers.Content-Length: 99999',
        // CR-2：控制字符值（引号 JSON 转义读回真实 \t/\n）——undici Headers.set 会抛。
        'headers.X-Tab: "a\tb"',
        // 文件里是两字符转义 `\n`（JS 源双反斜杠）——parseScalar JSON 路径读回真实换行。
        'headers.X-Lf: "line1\\nline2"',
        // CR-7：超界 timeout（86400 上界外 = 数日级 abort 窗）。
        'timeoutSeconds: 9999999',
        'models.0.id: m1',
        'models.0.capability: text',
        'models.0.alias: m1',
        'models.0.enabled: true',
        // CR-7：范围外采样值（temperature 99 → 每请求 400）与 CR-4 的 0 值窗口。
        'models.0.defaults.temperature: 99',
        'models.0.defaults.contextWindow: 0',
        'models.0.defaults.topP: 0.9',
      ].join('\n') + '\n',
      'utf8',
    );

    const config = readModelConfigFromDisk();
    const key = config.keys.find((k) => k.id === 'key_guard');
    expect(key).toBeTruthy();
    // 合法兄弟键存活；三道闸各自拦截。
    expect(key?.customHeaders).toEqual({ 'X-Good': 'fine' });
    expect(key?.timeoutSeconds).toBeUndefined();
    expect(key?.models[0]?.defaults).toEqual({ topP: 0.9 });
    // CR-5：每类丢弃 warn 留痕（静默丢弃 = 配置神秘丢失无迹可查）。
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ keyId: 'key_guard', name: 'Content-Length' }),
      expect.stringContaining('wire-serialization header'),
    );
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ keyId: 'key_guard', name: 'X-Tab' }),
      expect.stringContaining('illegal custom header value'),
    );
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ keyId: 'key_guard' }),
      expect.stringContaining('illegal timeoutSeconds'),
    );
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ keyId: 'key_guard', field: 'temperature' }),
      expect.stringContaining('illegal model default value'),
    );
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ keyId: 'key_guard', field: 'contextWindow' }),
      expect.stringContaining('illegal model default value'),
    );
  });

  // 09-12 agy provider W4：CLI 键的 alias 是 `agy models` TSV 的官方显示名——
  // healDerivedModelFields 不覆盖（registry 族名兜底会把 gemini-* 全落「Gemini」×N
  // 不可分辨）；capability 仍以 registry 重算。
  it('load keeps the provider-supplied alias for CLI keys while healing capability', async () => {
    registerConfigIpc();
    const saveCall = handle.mock.calls.find(([channel]) => channel === 'config:save-model');
    const loadCall = handle.mock.calls.find(([channel]) => channel === 'config:load-model');

    const config: ModelConfig = {
      keys: [
        {
          id: 'key_agy',
          name: 'Antigravity CLI',
          protocol: 'antigravity-cli',
          apiKey: '',
          cliExecutable: 'C:/agy/bin/agy.exe',
          models: [
            {
              id: 'gemini-3.8-pro-high',
              alias: 'Gemini 3.8 Pro (High)',
              capability: 'text',
              enabled: true,
            },
            {
              id: 'claude-sonnet-4-6',
              alias: 'Claude Sonnet 4.6',
              capability: 'text',
              enabled: true,
            },
          ],
        },
      ],
    };
    await saveCall![1]({}, config);
    const result = (await loadCall![1]({})) as ModelConfig;
    const models = result.keys[0]!.models;
    // TSV 显示名原样保留（旧 heal 行为会把两者分别改成「Gemini 3.8-pro-high」/
    // 「Claude sonnet-4-6」的 registry 族别名形态）。
    expect(models[0]).toMatchObject({
      id: 'gemini-3.8-pro-high',
      alias: 'Gemini 3.8 Pro (High)',
      capability: 'text',
    });
    expect(models[1]).toMatchObject({
      id: 'claude-sonnet-4-6',
      alias: 'Claude Sonnet 4.6',
      capability: 'text',
    });
  });

  it('CR-craft-kb-001: a rerank capability survives config reload (not downgraded to text)', async () => {
    // readCapability must keep 'rerank' in its allowlist, else an auto-detected
    // rerank model's capability is silently downgraded to 'text' on the first
    // reload -> resolveRerankModel never auto-detects it again.
    registerConfigIpc();
    const saveCall = handle.mock.calls.find(([channel]) => channel === 'config:save-model');
    const loadCall = handle.mock.calls.find(([channel]) => channel === 'config:load-model');

    const configWithRerank: ModelConfig = {
      keys: [
        {
          ...SAMPLE_CONFIG.keys[0],
          models: [
            {
              id: 'bge-reranker-v2-m3',
              alias: 'BGE reranker v2 m3',
              capability: 'rerank',
              enabled: true,
            },
          ],
        },
      ],
    };
    await saveCall![1]({}, configWithRerank satisfies ModelConfig);
    const result = (await loadCall![1]({})) as ModelConfig;

    expect(result.keys[0].models[0].capability).toBe('rerank');
  });

  it('round-trips the embeddingModel preset via sidecar (VS1)', async () => {
    registerConfigIpc();
    const saveCall = handle.mock.calls.find(([channel]) => channel === 'config:save-model');
    const loadCall = handle.mock.calls.find(([channel]) => channel === 'config:load-model');

    await saveCall![1]({}, {
      ...SAMPLE_CONFIG,
      embeddingModel: { keyId: 'key_001', modelId: 'gpt-4o-mini' },
    } satisfies ModelConfig);
    const result = (await loadCall![1]({})) as ModelConfig;

    expect(result.embeddingModel).toEqual({ keyId: 'key_001', modelId: 'gpt-4o-mini' });
  });

  it('clears the embeddingModel preset when a later save omits it', async () => {
    registerConfigIpc();
    const saveCall = handle.mock.calls.find(([channel]) => channel === 'config:save-model');
    const loadCall = handle.mock.calls.find(([channel]) => channel === 'config:load-model');

    await saveCall![1]({}, {
      ...SAMPLE_CONFIG,
      embeddingModel: { keyId: 'key_001', modelId: 'gpt-4o-mini' },
    } satisfies ModelConfig);
    await saveCall![1]({}, SAMPLE_CONFIG); // no embeddingModel → sidecar removed
    const result = (await loadCall![1]({})) as ModelConfig;

    expect(result.embeddingModel).toBeUndefined();
  });

  it('round-trips the rerankModel preset via sidecar (Story 2.1)', async () => {
    registerConfigIpc();
    const saveCall = handle.mock.calls.find(([channel]) => channel === 'config:save-model');
    const loadCall = handle.mock.calls.find(([channel]) => channel === 'config:load-model');

    await saveCall![1]({}, {
      ...SAMPLE_CONFIG,
      rerankModel: { keyId: 'key_001', modelId: 'bge-reranker-v2-m3' },
    } satisfies ModelConfig);
    const result = (await loadCall![1]({})) as ModelConfig;

    expect(result.rerankModel).toEqual({ keyId: 'key_001', modelId: 'bge-reranker-v2-m3' });
  });

  it('clears the rerankModel preset when a later save omits it (Story 2.1)', async () => {
    registerConfigIpc();
    const saveCall = handle.mock.calls.find(([channel]) => channel === 'config:save-model');
    const loadCall = handle.mock.calls.find(([channel]) => channel === 'config:load-model');

    await saveCall![1]({}, {
      ...SAMPLE_CONFIG,
      rerankModel: { keyId: 'key_001', modelId: 'bge-reranker-v2-m3' },
    } satisfies ModelConfig);
    await saveCall![1]({}, SAMPLE_CONFIG); // no rerankModel → sidecar removed
    const result = (await loadCall![1]({})) as ModelConfig;

    expect(result.rerankModel).toBeUndefined();
  });

  // Story 3.6 R9b: visionModel sidecar — mirror of the rerankModel round-trips.
  it('round-trips the visionModel preset via sidecar (Story 3.6)', async () => {
    registerConfigIpc();
    const saveCall = handle.mock.calls.find(([channel]) => channel === 'config:save-model');
    const loadCall = handle.mock.calls.find(([channel]) => channel === 'config:load-model');

    await saveCall![1]({}, {
      ...SAMPLE_CONFIG,
      visionModel: { keyId: 'key_001', modelId: 'qwen-vl-max' },
    } satisfies ModelConfig);
    const result = (await loadCall![1]({})) as ModelConfig;

    expect(result.visionModel).toEqual({ keyId: 'key_001', modelId: 'qwen-vl-max' });
  });

  it('clears the visionModel preset when a later save omits it (Story 3.6)', async () => {
    registerConfigIpc();
    const saveCall = handle.mock.calls.find(([channel]) => channel === 'config:save-model');
    const loadCall = handle.mock.calls.find(([channel]) => channel === 'config:load-model');

    await saveCall![1]({}, {
      ...SAMPLE_CONFIG,
      visionModel: { keyId: 'key_001', modelId: 'qwen-vl-max' },
    } satisfies ModelConfig);
    await saveCall![1]({}, SAMPLE_CONFIG); // no visionModel → sidecar removed
    const result = (await loadCall![1]({})) as ModelConfig;

    expect(result.visionModel).toBeUndefined();
  });

  // ── C3.2: taskModels sidecar — mirror of the embedding/rerank/vision round-trips ──

  it('round-trips the taskModels record via sidecar and readModelConfig aggregation (C3.2)', async () => {
    registerConfigIpc();
    const saveCall = handle.mock.calls.find(([channel]) => channel === 'config:save-model');
    const loadCall = handle.mock.calls.find(([channel]) => channel === 'config:load-model');

    const taskModels = {
      'writer-selfcheck': { keyId: 'key_001', modelId: 'qwen-flash' },
      'writer-draft': { keyId: 'key_001', modelId: 'qwen-max' },
      'review-judge': { keyId: 'key_002', modelId: 'deepseek-r1' },
    };
    await saveCall![1]({}, { ...SAMPLE_CONFIG, taskModels } satisfies ModelConfig);
    // The load handler goes redactModelConfig(readModelConfig()) — passing here
    // means the aggregation AND the no-secret pass-through both carry the field.
    const result = (await loadCall![1]({})) as ModelConfig;

    expect(result.taskModels).toEqual(taskModels);
    // Sidecar encoding: flat dotted keys per slot (same shape family as
    // `models.N.id` in the key files).
    const sidecar = parseFlatYaml(
      readFileSync(path.join(TEST_MODEL_DIR, 'task-models.yaml'), 'utf-8'),
    );
    expect(sidecar).toMatchObject({
      'writer-selfcheck.keyId': 'key_001',
      'writer-selfcheck.modelId': 'qwen-flash',
      'writer-draft.modelId': 'qwen-max',
      'review-judge.keyId': 'key_002',
    });
  });

  it('clears the taskModels sidecar when a later save omits it (C3.2)', async () => {
    registerConfigIpc();
    const saveCall = handle.mock.calls.find(([channel]) => channel === 'config:save-model');
    const loadCall = handle.mock.calls.find(([channel]) => channel === 'config:load-model');

    await saveCall![1]({}, {
      ...SAMPLE_CONFIG,
      taskModels: { dialogue: { keyId: 'key_001', modelId: 'qwen-max' } },
    } satisfies ModelConfig);
    await saveCall![1]({}, SAMPLE_CONFIG); // no taskModels → sidecar removed
    const result = (await loadCall![1]({})) as ModelConfig;

    expect(result.taskModels).toBeUndefined();
  });

  it('an empty taskModels record (every slot cleared back to Auto) also removes the sidecar (C3.2)', async () => {
    registerConfigIpc();
    const saveCall = handle.mock.calls.find(([channel]) => channel === 'config:save-model');
    const loadCall = handle.mock.calls.find(([channel]) => channel === 'config:load-model');

    await saveCall![1]({}, {
      ...SAMPLE_CONFIG,
      taskModels: { dialogue: { keyId: 'key_001', modelId: 'qwen-max' } },
    } satisfies ModelConfig);
    await saveCall![1]({}, { ...SAMPLE_CONFIG, taskModels: {} } satisfies ModelConfig);
    const result = (await loadCall![1]({})) as ModelConfig;

    expect(result.taskModels).toBeUndefined();
    expect(existsSync(path.join(TEST_MODEL_DIR, 'task-models.yaml'))).toBe(false);
  });

  // ── 08-25 S3：task-models sidecar thinking 策略位（slot.thinking / slot.thinkingCustom）──

  it('round-trips slot thinking policy keys; ref-only entries stay policy-free (08-25)', async () => {
    registerConfigIpc();
    const saveCall = handle.mock.calls.find(([channel]) => channel === 'config:save-model');
    const loadCall = handle.mock.calls.find(([channel]) => channel === 'config:load-model');

    const taskModels: NonNullable<ModelConfig['taskModels']> = {
      dialogue: { keyId: 'key_001', modelId: 'qwen-max', thinking: 'high' },
      'writer-draft': { keyId: 'key_001', modelId: 'glm-5.3', thinkingCustom: '8192' },
      'review-judge': { keyId: 'key_001', modelId: 'deepseek-v4-pro', thinking: 'off' },
      extraction: { keyId: 'key_001', modelId: 'gpt-4o-mini' },
    };
    await saveCall![1]({}, { ...SAMPLE_CONFIG, taskModels } satisfies ModelConfig);
    const result = (await loadCall![1]({})) as ModelConfig;

    // Load path = redactModelConfig(readModelConfig()) — passing means the
    // aggregation AND the sidecar read both carry the policy fields.
    expect(result.taskModels).toEqual(taskModels);
    const sidecar = parseFlatYaml(
      readFileSync(path.join(TEST_MODEL_DIR, 'task-models.yaml'), 'utf-8'),
    );
    expect(sidecar).toMatchObject({
      'dialogue.keyId': 'key_001',
      'dialogue.thinking': 'high',
      // On-disk form is UNQUOTED (formatScalar's safe-charset passes digits), so
      // the test's own parseFlatYaml number-coerces it — the read side
      // canonicalizes back to the string '8192' (asserted by the toEqual above).
      'writer-draft.thinkingCustom': 8192,
      'review-judge.thinking': 'off',
    });
    // Ref-only slots write no policy keys (zero migration on the encoding side).
    expect(Object.keys(sidecar)).not.toContain('extraction.thinking');
    expect(Object.keys(sidecar)).not.toContain('extraction.thinkingCustom');
  });

  // ── 09-12 子2：fallback 链 sidecar 往返（flat 键 `${slot}.fallbacks.N.*`）──

  it('round-trips a slot fallback chain via sidecar flat keys; chain-free slots write no fallback keys (子2)', async () => {
    registerConfigIpc();
    const saveCall = handle.mock.calls.find(([channel]) => channel === 'config:save-model');
    const loadCall = handle.mock.calls.find(([channel]) => channel === 'config:load-model');

    const taskModels: NonNullable<ModelConfig['taskModels']> = {
      'writer-draft': {
        keyId: 'key_001',
        modelId: 'qwen-max',
        fallbacks: [
          { keyId: 'key_002', modelId: 'qwen-plus', thinking: 'low' },
          { keyId: 'key_001', modelId: 'qwen-flash', thinkingCustom: '4096' },
        ],
      },
      dialogue: { keyId: 'key_001', modelId: 'qwen-max' }, // chain-free slot
    };
    await saveCall![1]({}, { ...SAMPLE_CONFIG, taskModels } satisfies ModelConfig);
    // Load path = redactModelConfig(readModelConfig()) — passing means the
    // aggregation AND the sidecar read both carry the chain (kindless models
    // keep their per-entry policies read-side; numeric custom canonicalizes
    // back to the schema's string form, mirror of the 08-25 policy test).
    const result = (await loadCall![1]({})) as ModelConfig;
    expect(result.taskModels).toEqual(taskModels);

    const sidecar = parseFlatYaml(
      readFileSync(path.join(TEST_MODEL_DIR, 'task-models.yaml'), 'utf-8'),
    );
    expect(sidecar).toMatchObject({
      'writer-draft.keyId': 'key_001',
      'writer-draft.fallbacks.0.keyId': 'key_002',
      'writer-draft.fallbacks.0.modelId': 'qwen-plus',
      'writer-draft.fallbacks.0.thinking': 'low',
      'writer-draft.fallbacks.1.keyId': 'key_001',
      'writer-draft.fallbacks.1.modelId': 'qwen-flash',
      'writer-draft.fallbacks.1.thinkingCustom': 4096, // unquoted numeric round-trips number-coerced
    });
    // Unset policy keys and chain-free slots stay absent (two-state write side).
    expect(Object.keys(sidecar)).not.toContain('writer-draft.fallbacks.1.thinking');
    expect(Object.keys(sidecar)).not.toContain('dialogue.fallbacks.0.keyId');
  });

  // ── 9.8 创作模式 W1：模型池 sidecar 往返（`pools.<名>.N.*` flat 键，同文件双面）──

  it('round-trips pools via the task-models sidecar and readModelConfig aggregation (9.8 W1)', async () => {
    registerConfigIpc();
    const saveCall = handle.mock.calls.find(([channel]) => channel === 'config:save-model');
    const loadCall = handle.mock.calls.find(([channel]) => channel === 'config:load-model');

    const pools = {
      council: [
        { keyId: 'key_001', modelId: 'gpt-4o-mini' },
        { keyId: 'key_002', modelId: 'gpt-image-1' },
      ],
      灵感: [{ keyId: 'key_001', modelId: 'gpt-4o-mini' }],
    };
    await saveCall![1]({}, { ...SAMPLE_CONFIG, pools } satisfies ModelConfig);
    // Load path = redactModelConfig(readModelConfig()) — aggregation + sidecar
    // read + no-secret pass-through all carry the pools (CJK pool name included).
    const result = (await loadCall![1]({})) as ModelConfig;
    expect(result.pools).toEqual(pools);
    // Sidecar encoding: flat `pools.<name>.N.*` keys beside the slot keys.
    const sidecar = parseFlatYaml(
      readFileSync(path.join(TEST_MODEL_DIR, 'task-models.yaml'), 'utf-8'),
    );
    expect(sidecar).toMatchObject({
      'pools.council.0.keyId': 'key_001',
      'pools.council.0.modelId': 'gpt-4o-mini',
      'pools.council.1.keyId': 'key_002',
      'pools.council.1.modelId': 'gpt-image-1',
      'pools.灵感.0.keyId': 'key_001',
    });
  });

  it('clearing every slot while pools remain keeps the sidecar (file survives on EITHER face); clearing both removes it (9.8 W1)', async () => {
    registerConfigIpc();
    const saveCall = handle.mock.calls.find(([channel]) => channel === 'config:save-model');
    const loadCall = handle.mock.calls.find(([channel]) => channel === 'config:load-model');
    const sidecarPath = path.join(TEST_MODEL_DIR, 'task-models.yaml');

    await saveCall![1]({}, {
      ...SAMPLE_CONFIG,
      taskModels: { dialogue: { keyId: 'key_001', modelId: 'qwen-max' } },
      pools: { council: [{ keyId: 'key_001', modelId: 'gpt-4o-mini' }] },
    } satisfies ModelConfig);
    // Slots cleared back to Auto — pools alone keep the file alive (a slots-only
    // projection would have deleted the user's pools).
    await saveCall![1]({}, {
      ...SAMPLE_CONFIG,
      taskModels: {},
      pools: { council: [{ keyId: 'key_001', modelId: 'gpt-4o-mini' }] },
    } satisfies ModelConfig);
    let result = (await loadCall![1]({})) as ModelConfig;
    expect(result.taskModels).toBeUndefined();
    expect(result.pools).toEqual({ council: [{ keyId: 'key_001', modelId: 'gpt-4o-mini' }] });
    expect(existsSync(sidecarPath)).toBe(true);

    // Both faces empty → file removed (mirror of the taskModels clear semantics).
    await saveCall![1]({}, { ...SAMPLE_CONFIG, taskModels: {}, pools: {} } satisfies ModelConfig);
    result = (await loadCall![1]({})) as ModelConfig;
    expect(result.pools).toBeUndefined();
    expect(existsSync(sidecarPath)).toBe(false);
  });

  it('save path loudly rejects an empty pool `[]` and an illegal pool name (zod .min(1)/name charset) — leniency is disk-read only (9.8 W1)', async () => {
    registerConfigIpc();
    const saveCall = handle.mock.calls.find(([channel]) => channel === 'config:save-model');

    await expect(
      saveCall![1]({}, { ...SAMPLE_CONFIG, pools: { council: [] } } satisfies ModelConfig),
    ).rejects.toThrow();
    // A dotted pool name would corrupt the flat-key projection — schema rejects.
    await expect(
      saveCall![1]({}, {
        ...SAMPLE_CONFIG,
        pools: { 'bad.name': [{ keyId: 'key_001', modelId: 'm' }] },
      } as unknown as ModelConfig),
    ).rejects.toThrow();
  });

  it('CR-09-23-e9-8-6: save payload WITHOUT the pools field preserves on-disk pools; explicit `{}` still clears', async () => {
    registerConfigIpc();
    const saveCall = handle.mock.calls.find(([channel]) => channel === 'config:save-model');
    const loadCall = handle.mock.calls.find(([channel]) => channel === 'config:load-model');

    const pools = { council: [{ keyId: 'key_001', modelId: 'gpt-4o-mini' }] };
    await saveCall![1]({}, { ...SAMPLE_CONFIG, pools } satisfies ModelConfig);

    // A pools-less save (a surface that doesn't manage pools) rewrites the whole
    // sidecar — the absent `pools` key parses to undefined = preserve (mirror the
    // preset apply path), NOT "the user cleared every pool".
    await saveCall![1]({}, {
      ...SAMPLE_CONFIG,
      taskModels: { dialogue: { keyId: 'key_001', modelId: 'qwen-max' } },
    } satisfies ModelConfig);
    let result = (await loadCall![1]({})) as ModelConfig;
    expect(result.taskModels).toEqual({ dialogue: { keyId: 'key_001', modelId: 'qwen-max' } });
    expect(result.pools).toEqual(pools);

    // The schema preserves the distinction through parse: an explicitly sent `{}`
    // (empty record is schema-legal) is the intentional clear — the save schema is
    // the one face that can distinguish 「没传」 from 「传了空」.
    await saveCall![1]({}, {
      ...SAMPLE_CONFIG,
      taskModels: { dialogue: { keyId: 'key_001', modelId: 'qwen-max' } },
      pools: {},
    } satisfies ModelConfig);
    result = (await loadCall![1]({})) as ModelConfig;
    expect(result.pools).toBeUndefined();
  });

  // ── 09-12 子2 CR 批（CR-18）：空 `fallbacks: []` 载荷的 lenient 归一 ──

  it('CR-18: slot 携 `fallbacks: []` 的 save 载荷 → lenient 归一为缺席再 parse（不砖死整次 save），sidecar 落链-free 形态', async () => {
    registerConfigIpc();
    const saveCall = handle.mock.calls.find(([channel]) => channel === 'config:save-model');
    const loadCall = handle.mock.calls.find(([channel]) => channel === 'config:load-model');

    // 一个 slot 携空数组链（手编/装配边缘形态）+ 一个正常 slot 同载荷——空数组曾使
    // modelConfigSaveSchema.parse（.min(1) 拒收）砖死整次 save（用户连无关设置都存不了）。
    await saveCall![1]({}, {
      ...SAMPLE_CONFIG,
      taskModels: {
        dialogue: { keyId: 'key_001', modelId: 'qwen-max', fallbacks: [] },
        extraction: { keyId: 'key_001', modelId: 'gpt-4o-mini' },
      },
    } as unknown as ModelConfig);
    const result = (await loadCall![1]({})) as ModelConfig;

    // 归一语义 = 空链 ≡ 无链：slot 的 ref 保留、fallbacks 键缺席（二态契约空侧）。
    expect(result.taskModels).toEqual({
      dialogue: { keyId: 'key_001', modelId: 'qwen-max' },
      extraction: { keyId: 'key_001', modelId: 'gpt-4o-mini' },
    });
    const sidecar = parseFlatYaml(
      readFileSync(path.join(TEST_MODEL_DIR, 'task-models.yaml'), 'utf-8'),
    );
    expect(sidecar['dialogue.keyId']).toBe('key_001');
    expect(Object.keys(sidecar).some((k) => k.startsWith('dialogue.fallbacks'))).toBe(false);
  });

  it('save path loudly rejects an illegal slot.thinking value (zod) — leniency is disk-read only (08-25)', async () => {
    registerConfigIpc();
    const saveCall = handle.mock.calls.find(([channel]) => channel === 'config:save-model');

    // 'bogus' is not a unified tier at all.
    await expect(
      saveCall![1](
        {},
        {
          ...SAMPLE_CONFIG,
          taskModels: { dialogue: { keyId: 'key_001', modelId: 'm', thinking: 'bogus' } },
        },
      ),
    ).rejects.toThrow();
    // 'custom' IS in the request-side vocabulary (thinkingControlSchema) but is
    // deliberately NOT legal on the slot assignment (a non-empty thinkingCustom
    // means level=custom) — the most likely payload mistake; the save schema
    // must reject it loudly rather than silently storing a dead value.
    await expect(
      saveCall![1](
        {},
        {
          ...SAMPLE_CONFIG,
          taskModels: { dialogue: { keyId: 'key_001', modelId: 'm', thinking: 'custom' } },
        },
      ),
    ).rejects.toThrow();
  });

  it('rejects an unknown slot key on the save path (loud zod reject) and leaves the sidecar untouched (C3.2)', async () => {
    registerConfigIpc();
    const saveCall = handle.mock.calls.find(([channel]) => channel === 'config:save-model');
    const loadCall = handle.mock.calls.find(([channel]) => channel === 'config:load-model');

    // Seed a valid designation first so "untouched" is observable.
    await saveCall![1]({}, {
      ...SAMPLE_CONFIG,
      taskModels: { dialogue: { keyId: 'key_001', modelId: 'qwen-max' } },
    } satisfies ModelConfig);
    // Unknown slot key ('multi-reader' is a retired GAP slot) →
    // modelConfigSaveSchema.parse throws → the handler rejects as an IPC
    // rejection. The disk read path is the lenient counterpart (see the
    // defensive-parsing describe below) — this contrast is the C3.2 contract.
    await expect(
      saveCall![1](
        {},
        { ...SAMPLE_CONFIG, taskModels: { 'multi-reader': { keyId: 'key_001', modelId: 'm' } } },
      ),
    ).rejects.toThrow();
    const result = (await loadCall![1]({})) as ModelConfig;

    expect(result.taskModels).toEqual({ dialogue: { keyId: 'key_001', modelId: 'qwen-max' } });
  });

  it('redacts api keys from renderer-facing load-model results', async () => {
    registerConfigIpc();
    const saveCall = handle.mock.calls.find(([channel]) => channel === 'config:save-model');
    const loadCall = handle.mock.calls.find(([channel]) => channel === 'config:load-model');

    await saveCall![1]({}, SAMPLE_CONFIG);
    const result = (await loadCall![1]({})) as ModelConfig;

    expect(result.keys[0].apiKey).toBe('');
    expect(result.keys[1].apiKey).toBe('');
    expect(JSON.stringify(result)).not.toContain('sk-test');
    expect(JSON.stringify(result)).not.toContain('sk-image');
  });

  it('preserves the existing encrypted api key when renderer saves a redacted key unchanged', async () => {
    registerConfigIpc();
    const saveCall = handle.mock.calls.find(([channel]) => channel === 'config:save-model');

    await saveCall![1]({}, SAMPLE_CONFIG);
    await saveCall![1]({}, {
      keys: [
        {
          ...SAMPLE_CONFIG.keys[0],
          name: 'Renamed relay',
          apiKey: '',
        },
      ],
    } satisfies ModelConfig);

    const keyFile = parseFlatYaml(
      readFileSync(path.join(TEST_MODEL_DIR, 'keys', 'key_001.yaml'), 'utf-8'),
    );
    expect(keyFile).toMatchObject({
      id: 'key_001',
      name: 'Renamed relay',
      apiKey: `csv1:${Buffer.from('v10sk-test', 'utf-8').toString('base64')}`,
    });
  });

  it('migrates old profile-based config on first read', async () => {
    // Seed old-style profiles directory
    const profilesDir = path.join(TEST_MODEL_DIR, 'profiles');
    mkdirSync(profilesDir, { recursive: true });
    writeFileSync(
      path.join(profilesDir, 'model_001.yaml'),
      stringifyFlatYaml({
        schemaVersion: 2,
        id: 'model_001',
        name: 'Legacy Profile',
        provider: 'openai',
        apiKey: 'legacy-key',
        baseUrl: 'https://relay.example.com/v1',
        'models.0.id': 'gpt-4o-mini',
        'models.0.alias': 'GPT 4o mini',
        'models.0.apiFormat': 'openai-chat-completions',
        'models.0.capabilities': 'text',
      }),
      'utf-8',
    );

    registerConfigIpc();
    const loadCall = handle.mock.calls.find(([channel]) => channel === 'config:load-model');
    const result = (await loadCall![1]({})) as ModelConfig;

    expect(result.keys).toHaveLength(1);
    expect(result.keys[0]).toMatchObject({
      id: 'model_001',
      name: 'Legacy Profile',
      protocol: 'openai-compatible',
      apiKey: '',
      baseUrl: 'https://relay.example.com/v1',
    });
    expect(result.keys[0].models[0]).toMatchObject({
      id: 'gpt-4o-mini',
      capability: 'text',
      enabled: true,
    });
  });
});

// ── C3.2: task-models sidecar defensive parsing (hand-edit tolerance) ──
//
// The disk file is the ONE lenient face of the slot contract: bad entries are
// skipped, not fatal (contrast the zod save path above, which loudly rejects
// unknown slot keys). These tests seed hand-edited yaml directly and call the
// exported reader — the same function agentIpc injects as the slot resolver.
describe('readTaskModelSlots defensive parsing (C3.2)', () => {
  beforeEach(() => {
    _setModelConfigDirForTest(TEST_MODEL_DIR);
    rmBestEffort(TEST_MODEL_DIR);
  });

  afterEach(() => {
    _setModelConfigDirForTest(null);
    rmBestEffort(TEST_MODEL_DIR);
  });

  it('missing file → undefined (every slot auto-picks)', () => {
    mkdirSync(TEST_MODEL_DIR, { recursive: true });
    expect(readTaskModelSlots()).toBeUndefined();
  });

  it('skips bad entries without failing the whole read; valid siblings survive with trim', () => {
    mkdirSync(TEST_MODEL_DIR, { recursive: true });
    // Hand-edited file covering the whole bad-entry family: an unknown slot key
    // ('multi-reader' — a retired GAP slot, never read), a blank-after-trim
    // keyId, a missing keyId line, a non-string (numeric) keyId — none of these
    // may break the one valid sibling, whose padded values must come back trimmed.
    writeFileSync(
      path.join(TEST_MODEL_DIR, 'task-models.yaml'),
      [
        'writer-selfcheck.keyId: "  key_001  "',
        'writer-selfcheck.modelId: "  qwen-flash  "',
        'multi-reader.keyId: key_001',
        'multi-reader.modelId: m',
        'writer-draft.keyId: "   "',
        'writer-draft.modelId: qwen-max',
        'extraction.modelId: glm-4',
        'review-judge.keyId: 42',
        'review-judge.modelId: judge-m',
      ].join('\n') + '\n',
      'utf-8',
    );

    expect(readTaskModelSlots()).toEqual({
      'writer-selfcheck': { keyId: 'key_001', modelId: 'qwen-flash' },
    });
  });

  it('all entries bad → undefined (normalized away, not an empty record)', () => {
    mkdirSync(TEST_MODEL_DIR, { recursive: true });
    writeFileSync(
      path.join(TEST_MODEL_DIR, 'task-models.yaml'),
      'reverse-outline.keyId: key_001\nreverse-outline.modelId: m\n',
      'utf-8',
    );
    expect(readTaskModelSlots()).toBeUndefined();
  });

  // ── 08-25 S3：策略键的读侧按键容错——坏值只丢该策略字段（warn），slot 的 ref 存活 ──

  it('a legacy sidecar without policy keys loads as plain refs (zero migration)', () => {
    mkdirSync(TEST_MODEL_DIR, { recursive: true });
    writeFileSync(
      path.join(TEST_MODEL_DIR, 'task-models.yaml'),
      'dialogue.keyId: key_001\ndialogue.modelId: qwen-max\n',
      'utf-8',
    );
    expect(readTaskModelSlots()).toEqual({ dialogue: { keyId: 'key_001', modelId: 'qwen-max' } });
  });

  it('illegal thinking policy values drop just the field (warn); the slot ref survives', () => {
    mkdirSync(TEST_MODEL_DIR, { recursive: true });
    // Hand-edit family: a non-tier string, the request-vocabulary leak 'custom'
    // (NOT legal on slots — thinkingCustom presence means custom), a boolean
    // custom value, and an empty custom value (YAML null). None may break the
    // slot's ref or its OTHER policy field. NOTE the unquoted number 16384 is
    // NOT in the illegal family — parseFlatYaml number-coerces it and the
    // reader canonicalizes back to the schema's string form (numeric budgets
    // are legitimate; see the round-trip test).
    writeFileSync(
      path.join(TEST_MODEL_DIR, 'task-models.yaml'),
      [
        'dialogue.keyId: key_001',
        'dialogue.modelId: qwen-max',
        'dialogue.thinking: turbo',
        'dialogue.thinkingCustom: "8192"',
        'writer-draft.keyId: key_001',
        'writer-draft.modelId: glm-5.2',
        'writer-draft.thinking: custom',
        'review-judge.keyId: key_001',
        'review-judge.modelId: judge-m',
        'review-judge.thinking: high',
        'review-judge.thinkingCustom: 16384',
        'extraction.keyId: key_001',
        'extraction.modelId: m',
        'extraction.thinking: high',
        'extraction.thinkingCustom:',
        'dispatch.keyId: key_001',
        'dispatch.modelId: m',
        'dispatch.thinking: low',
        'dispatch.thinkingCustom: true',
      ].join('\n') + '\n',
      'utf-8',
    );

    expect(readTaskModelSlots()).toEqual({
      dialogue: { keyId: 'key_001', modelId: 'qwen-max', thinkingCustom: '8192' },
      'writer-draft': { keyId: 'key_001', modelId: 'glm-5.2' },
      'review-judge': {
        keyId: 'key_001',
        modelId: 'judge-m',
        thinking: 'high',
        thinkingCustom: '16384',
      },
      extraction: { keyId: 'key_001', modelId: 'm', thinking: 'high' },
      dispatch: { keyId: 'key_001', modelId: 'm', thinking: 'low' },
    });
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ slot: 'dialogue' }),
      expect.stringContaining('illegal slot.thinking'),
    );
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ slot: 'writer-draft' }),
      expect.stringContaining('illegal slot.thinking'),
    );
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ slot: 'extraction' }),
      expect.stringContaining('illegal slot.thinkingCustom'),
    );
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ slot: 'dispatch' }),
      expect.stringContaining('illegal slot.thinkingCustom'),
    );
  });

  it('comment-contaminated thinkingCustom drops with a warn; the sibling thinking field survives', () => {
    mkdirSync(TEST_MODEL_DIR, { recursive: true });
    // parseFlatYaml does not treat value-position `#` as a comment — both the
    // inline tail and the comment-only value arrive as string garbage and must
    // be rejected by the reader (CR-008 family).
    writeFileSync(
      path.join(TEST_MODEL_DIR, 'task-models.yaml'),
      [
        'dialogue.keyId: key_001',
        'dialogue.modelId: qwen-max',
        'dialogue.thinking: high',
        'dialogue.thinkingCustom: xhigh # my tier',
        'extraction.keyId: key_001',
        'extraction.modelId: m',
        'extraction.thinkingCustom: # note',
      ].join('\n') + '\n',
      'utf-8',
    );

    expect(readTaskModelSlots()).toEqual({
      dialogue: { keyId: 'key_001', modelId: 'qwen-max', thinking: 'high' },
      extraction: { keyId: 'key_001', modelId: 'm' },
    });
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ slot: 'dialogue' }),
      expect.stringContaining('illegal slot.thinkingCustom'),
    );
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ slot: 'extraction' }),
      expect.stringContaining('illegal slot.thinkingCustom'),
    );
  });

  // ── CR-016（2026-08-25）：per-model 合法性第二层（registry kind → THINKING_PROFILES）──

  it('CR-016: per-model illegal policy values drop the field (warn); unlocked gemini and non-thinking/kindless models keep theirs', () => {
    mkdirSync(TEST_MODEL_DIR, { recursive: true });
    // glm-5.3（强制思考 offLegal=false）：'off' 丢、'low' 与 enum custom 存活；
    // gemini-3-pro（已解锁全档位 + numeric budget）：'high' 与 "4096" 存活不告警；
    // glm-4.7（customHint=none）：thinkingCustom 丢、档位存活；
    // gpt-4o（注册表无思考档的纯非思考模型）与 qwen-max（无档案）：读侧宽松保留，由协议层安全回退不注入。
    writeFileSync(
      path.join(TEST_MODEL_DIR, 'task-models.yaml'),
      [
        'dialogue.keyId: key_001',
        'dialogue.modelId: glm-5.3',
        'dialogue.thinking: off',
        'dispatch.keyId: key_001',
        'dispatch.modelId: glm-5.3',
        'dispatch.thinking: low',
        'dispatch.thinkingCustom: max',
        'writer-draft.keyId: key_001',
        'writer-draft.modelId: gemini-3-pro',
        'writer-draft.thinking: high',
        'writer-draft.thinkingCustom: "4096"',
        'extraction.keyId: key_001',
        'extraction.modelId: glm-4.7',
        'extraction.thinking: high',
        'extraction.thinkingCustom: "4096"',
        'review-judge.keyId: key_001',
        'review-judge.modelId: qwen-max',
        'review-judge.thinkingCustom: "8192"',
        'writer-selfcheck.keyId: key_001',
        'writer-selfcheck.modelId: gpt-4o',
        'writer-selfcheck.thinking: high',
      ].join('\n') + '\n',
      'utf-8',
    );

    expect(readTaskModelSlots()).toEqual({
      dialogue: { keyId: 'key_001', modelId: 'glm-5.3' },
      dispatch: { keyId: 'key_001', modelId: 'glm-5.3', thinking: 'low', thinkingCustom: 'max' },
      'writer-draft': {
        keyId: 'key_001',
        modelId: 'gemini-3-pro',
        thinking: 'high',
        thinkingCustom: '4096',
      },
      extraction: { keyId: 'key_001', modelId: 'glm-4.7', thinking: 'high' },
      'review-judge': { keyId: 'key_001', modelId: 'qwen-max', thinkingCustom: '8192' },
      'writer-selfcheck': { keyId: 'key_001', modelId: 'gpt-4o', thinking: 'high' },
    });
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ slot: 'dialogue', modelId: 'glm-5.3', value: 'off' }),
      expect.stringContaining('slot.thinking value not legal for this model'),
    );
    expect(warn).not.toHaveBeenCalledWith(
      expect.objectContaining({ slot: 'writer-draft', modelId: 'gemini-3-pro' }),
      expect.anything(),
    );
    expect(warn).not.toHaveBeenCalledWith(
      expect.objectContaining({ slot: 'writer-selfcheck', modelId: 'gpt-4o' }),
      expect.anything(),
    );
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ slot: 'extraction', modelId: 'glm-4.7' }),
      expect.stringContaining('slot.thinkingCustom not supported by this model'),
    );
  });

  // ── 09-12 子2：fallback 链读侧防御（连续扫描 / 重复 drop / 坏行链止 / 逐条 thinking 合法性）──

  it('reads a hand-edited chain; an index gap stops the scan (contiguous 0..N, 子2)', () => {
    mkdirSync(TEST_MODEL_DIR, { recursive: true });
    writeFileSync(
      path.join(TEST_MODEL_DIR, 'task-models.yaml'),
      [
        'dialogue.keyId: key_001',
        'dialogue.modelId: qwen-max',
        'dialogue.fallbacks.0.keyId: key_002',
        'dialogue.fallbacks.0.modelId: qwen-plus',
        // index 1 deleted by hand → chain stops; index 2 is NEVER read (a gap
        // is a missing entry, not a reason to keep scanning).
        'dialogue.fallbacks.2.keyId: key_001',
        'dialogue.fallbacks.2.modelId: qwen-flash',
      ].join('\n') + '\n',
      'utf-8',
    );
    expect(readTaskModelSlots()).toEqual({
      dialogue: {
        keyId: 'key_001',
        modelId: 'qwen-max',
        fallbacks: [{ keyId: 'key_002', modelId: 'qwen-plus' }],
      },
    });
  });

  it('duplicate entries (vs the main assignment / an earlier entry) drop with a warn; later entries survive (子2)', () => {
    mkdirSync(TEST_MODEL_DIR, { recursive: true });
    writeFileSync(
      path.join(TEST_MODEL_DIR, 'task-models.yaml'),
      [
        'dialogue.keyId: key_001',
        'dialogue.modelId: qwen-max',
        'dialogue.fallbacks.0.keyId: key_001',
        'dialogue.fallbacks.0.modelId: qwen-max', // dup of the MAIN assignment
        'dialogue.fallbacks.1.keyId: key_002',
        'dialogue.fallbacks.1.modelId: qwen-plus',
        'dialogue.fallbacks.2.keyId: key_002',
        'dialogue.fallbacks.2.modelId: qwen-plus', // dup of entry 1
        'dialogue.fallbacks.3.keyId: key_003',
        'dialogue.fallbacks.3.modelId: deepseek-r1',
      ].join('\n') + '\n',
      'utf-8',
    );
    expect(readTaskModelSlots()).toEqual({
      dialogue: {
        keyId: 'key_001',
        modelId: 'qwen-max',
        fallbacks: [
          { keyId: 'key_002', modelId: 'qwen-plus' },
          { keyId: 'key_003', modelId: 'deepseek-r1' },
        ],
      },
    });
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ slot: 'dialogue', entry: 0 }),
      expect.stringContaining('duplicate fallback entry'),
    );
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ slot: 'dialogue', entry: 2 }),
      expect.stringContaining('duplicate fallback entry'),
    );
  });

  it('a comment-contaminated entry stops the chain (warn); the slot ref and earlier entries survive (子2)', () => {
    mkdirSync(TEST_MODEL_DIR, { recursive: true });
    writeFileSync(
      path.join(TEST_MODEL_DIR, 'task-models.yaml'),
      [
        'extraction.keyId: key_001',
        'extraction.modelId: qwen-max',
        'extraction.fallbacks.0.keyId: key_002',
        'extraction.fallbacks.0.modelId: qwen-plus',
        'extraction.fallbacks.1.keyId: key_003 # 备用',
        'extraction.fallbacks.1.modelId: deepseek-r1',
        'extraction.fallbacks.2.keyId: key_004',
        'extraction.fallbacks.2.modelId: glm-5.3',
      ].join('\n') + '\n',
      'utf-8',
    );
    expect(readTaskModelSlots()).toEqual({
      extraction: {
        keyId: 'key_001',
        modelId: 'qwen-max',
        fallbacks: [{ keyId: 'key_002', modelId: 'qwen-plus' }],
      },
    });
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ slot: 'extraction', entry: 1 }),
      expect.stringContaining('trailing comment'),
    );
  });

  it('per-entry thinking legality is judged against EACH entry model — off on a forced kind drops; kindless keeps (子2)', () => {
    mkdirSync(TEST_MODEL_DIR, { recursive: true });
    // Entry 0 targets glm-5.3 (forced thinking, offLegal=false) with 'off' →
    // dropped with a per-entry warn; entry 1 targets a kindless model and keeps
    // its policy (registry silence is not a legality verdict, CR-016).
    writeFileSync(
      path.join(TEST_MODEL_DIR, 'task-models.yaml'),
      [
        'dialogue.keyId: key_001',
        'dialogue.modelId: qwen-max',
        'dialogue.fallbacks.0.keyId: key_002',
        'dialogue.fallbacks.0.modelId: glm-5.3',
        'dialogue.fallbacks.0.thinking: off',
        'dialogue.fallbacks.1.keyId: key_003',
        'dialogue.fallbacks.1.modelId: qwen-plus',
        'dialogue.fallbacks.1.thinking: low',
      ].join('\n') + '\n',
      'utf-8',
    );
    expect(readTaskModelSlots()).toEqual({
      dialogue: {
        keyId: 'key_001',
        modelId: 'qwen-max',
        fallbacks: [
          { keyId: 'key_002', modelId: 'glm-5.3' },
          { keyId: 'key_003', modelId: 'qwen-plus', thinking: 'low' },
        ],
      },
    });
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ slot: 'dialogue', entry: 0, modelId: 'glm-5.3', value: 'off' }),
      expect.stringContaining('not legal for this model'),
    );
  });

  it('fallback keys under a slot with no valid main assignment are never read (the chain hangs off the assignment, 子2)', () => {
    mkdirSync(TEST_MODEL_DIR, { recursive: true });
    writeFileSync(
      path.join(TEST_MODEL_DIR, 'task-models.yaml'),
      [
        'dialogue.keyId: "   "', // blank-after-trim → slot skipped entirely
        'dialogue.modelId: qwen-max',
        'dialogue.fallbacks.0.keyId: key_002',
        'dialogue.fallbacks.0.modelId: qwen-plus',
      ].join('\n') + '\n',
      'utf-8',
    );
    expect(readTaskModelSlots()).toBeUndefined();
  });

  it('an unreadable sidecar (name occupied by a directory) → undefined, never throws', () => {
    mkdirSync(path.join(TEST_MODEL_DIR, 'task-models.yaml'), { recursive: true });
    expect(readTaskModelSlots()).toBeUndefined();
  });
});

// ── 9.8 创作模式 W1：模型池读侧 defensive parsing（hand-edit tolerance）──
//
// Mirror of the slot family above: the disk file is the ONE lenient face — bad
// entries are skipped, not fatal. These tests seed hand-edited `pools.*` yaml
// directly and call the exported reader (the same function agentIpc injects as
// the pool resolver).
describe('readTaskModelPools defensive parsing (9.8 W1)', () => {
  beforeEach(() => {
    _setModelConfigDirForTest(TEST_MODEL_DIR);
    rmBestEffort(TEST_MODEL_DIR);
  });

  afterEach(() => {
    _setModelConfigDirForTest(null);
    rmBestEffort(TEST_MODEL_DIR);
  });

  it('missing file → undefined; a pools-free sidecar → undefined (no empty record)', () => {
    mkdirSync(TEST_MODEL_DIR, { recursive: true });
    expect(readTaskModelPools()).toBeUndefined();
    writeFileSync(
      path.join(TEST_MODEL_DIR, 'task-models.yaml'),
      'dialogue.keyId: key_001\ndialogue.modelId: qwen-max\n',
      'utf-8',
    );
    expect(readTaskModelPools()).toBeUndefined();
  });

  it('parses flat pool keys alongside slots; slot reading is unaffected by pool keys', () => {
    mkdirSync(TEST_MODEL_DIR, { recursive: true });
    writeFileSync(
      path.join(TEST_MODEL_DIR, 'task-models.yaml'),
      [
        'dialogue.keyId: key_001',
        'dialogue.modelId: qwen-max',
        'pools.council.0.keyId: key_001',
        'pools.council.0.modelId: glm-5.3',
        'pools.council.1.keyId: key_002',
        'pools.council.1.modelId: deepseek-chat',
        'pools.灵感.0.keyId: key_001',
        'pools.灵感.0.modelId: kimi-k3',
      ].join('\n') + '\n',
      'utf-8',
    );

    expect(readTaskModelPools()).toEqual({
      council: [
        { keyId: 'key_001', modelId: 'glm-5.3' },
        { keyId: 'key_002', modelId: 'deepseek-chat' },
      ],
      灵感: [{ keyId: 'key_001', modelId: 'kimi-k3' }],
    });
    // Slot face unaffected (the reader iterates the slot enum only).
    expect(readTaskModelSlots()).toEqual({ dialogue: { keyId: 'key_001', modelId: 'qwen-max' } });
  });

  it('duplicate member refs drop (warn); a comment-tail value stops the member chain (CR-008 family)', () => {
    mkdirSync(TEST_MODEL_DIR, { recursive: true });
    writeFileSync(
      path.join(TEST_MODEL_DIR, 'task-models.yaml'),
      [
        'pools.council.0.keyId: key_001',
        'pools.council.0.modelId: glm-5.3',
        'pools.council.1.keyId: key_001', // exact dup of member 0 → dropped
        'pools.council.1.modelId: glm-5.3',
        'pools.council.2.keyId: key_002 # relay',
        'pools.council.2.modelId: deepseek-chat',
        'pools.council.3.keyId: key_003', // after the chain stop → never read
        'pools.council.3.modelId: kimi-k3',
      ].join('\n') + '\n',
      'utf-8',
    );

    expect(readTaskModelPools()).toEqual({
      council: [{ keyId: 'key_001', modelId: 'glm-5.3' }],
    });
    expect(warn).toHaveBeenCalled();
  });

  it('CR-09-23-e9-8-17: a hand-deleted middle row (index gap with later entries) warns the early stop; a contiguous end stays silent', () => {
    mkdirSync(TEST_MODEL_DIR, { recursive: true });
    writeFileSync(
      path.join(TEST_MODEL_DIR, 'task-models.yaml'),
      [
        'pools.council.0.keyId: key_001',
        'pools.council.0.modelId: glm-5.3',
        // Index 1 deleted by hand — the scan stops there; entry 2 still exists.
        'pools.council.2.keyId: key_002',
        'pools.council.2.modelId: deepseek-chat',
      ].join('\n') + '\n',
      'utf-8',
    );
    // Stop-at-first-gap semantics unchanged: only the pre-gap member survives —
    // but the gap itself is no longer silent.
    expect(readTaskModelPools()).toEqual({
      council: [{ keyId: 'key_001', modelId: 'glm-5.3' }],
    });
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ pool: 'council', stoppedAtEntry: 1 }),
      expect.stringContaining('stopped early'),
    );

    // Negative form: a contiguous 0..N chain (plain end of list) fires no gap warn.
    warn.mockReset();
    writeFileSync(
      path.join(TEST_MODEL_DIR, 'task-models.yaml'),
      [
        'pools.council.0.keyId: key_001',
        'pools.council.0.modelId: glm-5.3',
        'pools.council.1.keyId: key_002',
        'pools.council.1.modelId: deepseek-chat',
      ].join('\n') + '\n',
      'utf-8',
    );
    expect(readTaskModelPools()).toEqual({
      council: [
        { keyId: 'key_001', modelId: 'glm-5.3' },
        { keyId: 'key_002', modelId: 'deepseek-chat' },
      ],
    });
    expect(warn).not.toHaveBeenCalledWith(
      expect.objectContaining({ pool: 'council' }),
      expect.stringContaining('stopped early'),
    );
  });

  it('an illegal pool name drops the whole pool (schema-legal names only); all-bad pools → undefined', () => {
    mkdirSync(TEST_MODEL_DIR, { recursive: true });
    writeFileSync(
      path.join(TEST_MODEL_DIR, 'task-models.yaml'),
      [
        // Name with a space — parseable as a flat key but not schema-legal.
        'pools.bad name.0.keyId: key_001',
        'pools.bad name.0.modelId: glm-5.3',
      ].join('\n') + '\n',
      'utf-8',
    );
    expect(readTaskModelPools()).toBeUndefined();
    expect(warn).toHaveBeenCalled();
  });

  it('a pool whose every entry is bad normalizes away (empty pool ≡ no pool, .min(1) two-state)', () => {
    mkdirSync(TEST_MODEL_DIR, { recursive: true });
    writeFileSync(
      path.join(TEST_MODEL_DIR, 'task-models.yaml'),
      [
        'pools.council.0.keyId: key_001',
        'pools.council.0.modelId: glm-5.3',
        'pools.broken.0.keyId: "  "',
        'pools.broken.0.modelId: m',
      ].join('\n') + '\n',
      'utf-8',
    );
    expect(readTaskModelPools()).toEqual({
      council: [{ keyId: 'key_001', modelId: 'glm-5.3' }],
    });
  });
});

//
// The reader backs the agentIpc slot resolver (hot path: 12+ resolves per chain
// assembly, up to ~50 per dialogue turn), so it stat()-gates the read. These
// tests pin the semantics — fresh query (a change becomes visible), cached
// misses (no per-call warn spam), hand-edit comment tolerance, and the
// write-path rmSync guard — using utimesSync for deterministic stat keys
// (consecutive same-length writes can collide on mtimeMs alone).
describe('readTaskModelSlots mtime cache + logging (CR-004/CR-005/CR-008)', () => {
  const SIDECAR = () => path.join(TEST_MODEL_DIR, 'task-models.yaml');

  beforeEach(() => {
    handle.mockReset();
    _setModelConfigDirForTest(TEST_MODEL_DIR);
    rmBestEffort(TEST_MODEL_DIR);
    mkdirSync(TEST_MODEL_DIR, { recursive: true });
  });

  afterEach(() => {
    _setModelConfigDirForTest(null);
    rmBestEffort(TEST_MODEL_DIR);
  });

  it('same mtime+size → cached record served; changed mtime → re-read (fresh-query semantics held)', () => {
    writeFileSync(SIDECAR(), 'dialogue.keyId: key_001\ndialogue.modelId: model-one\n', 'utf8');
    const fixed = new Date(1_700_000_000_000);
    utimesSync(SIDECAR(), fixed, fixed);
    expect(readTaskModelSlots()).toEqual({ dialogue: { keyId: 'key_001', modelId: 'model-one' } });

    // Same-length rewrite pinned to the SAME stat → the gate holds the cached
    // record (that staleness is itself the proof no disk re-read happened).
    writeFileSync(SIDECAR(), 'dialogue.keyId: key_001\ndialogue.modelId: model-two\n', 'utf8');
    utimesSync(SIDECAR(), fixed, fixed);
    expect(readTaskModelSlots()).toEqual({ dialogue: { keyId: 'key_001', modelId: 'model-one' } });

    // mtime bump → the rewrite becomes visible (a slot change takes effect immediately).
    const bumped = new Date(1_700_000_001_000);
    utimesSync(SIDECAR(), bumped, bumped);
    expect(readTaskModelSlots()).toEqual({ dialogue: { keyId: 'key_001', modelId: 'model-two' } });
  });

  it('removing the sidecar invalidates the cache (cleared back to Auto → undefined)', () => {
    writeFileSync(SIDECAR(), 'dialogue.keyId: key_001\ndialogue.modelId: m\n', 'utf8');
    expect(readTaskModelSlots()).toEqual({ dialogue: { keyId: 'key_001', modelId: 'm' } });
    rmSync(SIDECAR(), { force: true });
    expect(readTaskModelSlots()).toBeUndefined();
    writeFileSync(SIDECAR(), 'dialogue.keyId: key_001\ndialogue.modelId: m2\n', 'utf8');
    expect(readTaskModelSlots()).toEqual({ dialogue: { keyId: 'key_001', modelId: 'm2' } });
  });

  it('save → read sees the new designation immediately (write path never serves a stale cache)', async () => {
    registerConfigIpc();
    const saveCall = handle.mock.calls.find(([channel]) => channel === 'config:save-model');
    const t0 = new Date(1_700_000_000_000);
    const t1 = new Date(1_700_000_001_000);
    // Consecutive same-length saves can collide on mtimeMs granularity — pin
    // distinct stat keys so the cache-invalidation correctness is deterministic.
    await saveCall![1]({}, {
      ...SAMPLE_CONFIG,
      taskModels: { dialogue: { keyId: 'key_001', modelId: 'qwen-max' } },
    } satisfies ModelConfig);
    utimesSync(SIDECAR(), t0, t0);
    expect(readTaskModelSlots()).toEqual({ dialogue: { keyId: 'key_001', modelId: 'qwen-max' } });

    await saveCall![1]({}, {
      ...SAMPLE_CONFIG,
      taskModels: { dialogue: { keyId: 'key_001', modelId: 'qwen-min' } },
    } satisfies ModelConfig);
    utimesSync(SIDECAR(), t1, t1);
    expect(readTaskModelSlots()).toEqual({ dialogue: { keyId: 'key_001', modelId: 'qwen-min' } });
  });

  it('an unreadable sidecar warns once per file change, not per call (CR-005)', () => {
    // Name occupied by a directory → statSync succeeds, readFileSync throws.
    mkdirSync(SIDECAR(), { recursive: true });
    expect(readTaskModelSlots()).toBeUndefined();
    expect(readTaskModelSlots()).toBeUndefined();
    // First call refreshed (warned); the cached miss serves the second silently.
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      expect.anything(),
      expect.stringContaining('task-models sidecar read failed'),
    );
  });

  it('a comment-contaminated entry is skipped with a warn; valid siblings survive (CR-008)', () => {
    writeFileSync(
      SIDECAR(),
      [
        'dialogue.keyId: key_001 # 主力中转',
        'dialogue.modelId: qwen-max',
        'extraction.keyId: key_001',
        'extraction.modelId: glm-4-flash',
      ].join('\n') + '\n',
      'utf8',
    );

    expect(readTaskModelSlots()).toEqual({
      extraction: { keyId: 'key_001', modelId: 'glm-4-flash' },
    });
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ slot: 'dialogue' }),
      expect.stringContaining('trailing comment'),
    );
  });

  it('a failed sidecar removal during a clearing save warns but never blocks config:save-model (CR-005)', async () => {
    registerConfigIpc();
    const saveCall = handle.mock.calls.find(([channel]) => channel === 'config:save-model');
    // Seed the sidecar so the clearing save takes the rmSync branch.
    await saveCall![1]({}, {
      ...SAMPLE_CONFIG,
      taskModels: { dialogue: { keyId: 'key_001', modelId: 'm' } },
    } satisfies ModelConfig);
    rmFailArmed.armed = true; // next task-models.yaml removal throws exactly once

    // Clearing save (no taskModels) must resolve despite the failed removal.
    await expect(saveCall![1]({}, SAMPLE_CONFIG)).resolves.toBeUndefined();
    expect(rmFailArmed.armed).toBe(false); // the armed throw was actually consumed
    expect(warn).toHaveBeenCalledWith(
      expect.anything(),
      expect.stringContaining('task-models sidecar removal failed'),
    );
  });
});

// ── CR-01 (AC7): embedding-model change → reindexAll wiring ──
describe('enhanced generation configuration persistence', () => {
  const ref = { keyId: 'judge-key', modelId: 'judge' };
  const classifier = { keyId: 'judge-key', modelId: 'classifier' };
  function configuration(): ModelConfig {
    return {
      keys: [
        {
          ...SAMPLE_CONFIG.keys[0]!,
          providerTag: 'unmoderated',
          models: [
            SAMPLE_CONFIG.keys[0]!.models[0]!,
            { id: 'other-exact', alias: 'other', capability: 'text', enabled: true },
          ],
        },
        {
          id: 'judge-key',
          name: 'Local decision models',
          protocol: 'openai-compatible',
          decision: { backend: 'llama-systemone', endpoint: 'http://127.0.0.1:8099/v1/systemone' },
          models: [
            { id: 'judge', alias: 'exact judge', capability: 'decision', enabled: true },
            { id: 'classifier', alias: 'exact classifier', capability: 'decision', enabled: true },
          ],
        },
      ],
      enhancedGeneration: enhancedGenerationConfigSchema.parse({
        manualEnabled: true,
        sexAuto: { enabled: true, threshold: 'S4' },
        violenceAuto: { enabled: false, threshold: 'V3' },
        classifier,
        evaluator: ref,
        taggedRetry: {
          enabled: true,
          models: [
            { keyId: 'key_001', modelId: 'other-exact', thinking: 'high' },
            { keyId: 'key_001', modelId: 'gpt-4o-mini' },
          ],
        },
        tvdModel: { mode: 'original' },
      }),
    };
  }
  function handler(channel: string) {
    return handle.mock.calls.find(([name]) => name === channel)![1];
  }
  function judgeKey(config: ModelConfig) {
    return config.keys.find((key) => key.id === 'judge-key')!;
  }
  beforeEach(() => {
    handle.mockReset();
    _setModelConfigDirForTest(TEST_MODEL_DIR);
    rmBestEffort(TEST_MODEL_DIR);
    registerConfigIpc();
  });
  afterEach(() => {
    _setModelConfigDirForTest(null);
    rmBestEffort(TEST_MODEL_DIR);
  });

  it('loads legacy config with enhancement absent, then round-trips exact roles, ordered labels and independent axes', async () => {
    await handler('config:save-model')({}, SAMPLE_CONFIG);
    expect(handler('config:load-model')()).toHaveProperty('enhancedGeneration', undefined);
    const config = configuration();
    await handler('config:save-model')({}, config);
    const loaded: ModelConfig = handler('config:load-model')();
    expect(loaded.enhancedGeneration).toEqual(config.enhancedGeneration);
    expect(loaded.keys.find((key) => key.id === 'key_001')!.providerTag).toBe('unmoderated');
    expect(judgeKey(loaded).models.map((model) => model.id)).toEqual(['judge', 'classifier']);
    expect(judgeKey(loaded).models[0]).toMatchObject({
      alias: 'exact judge',
      capability: 'decision',
    });
    expect(judgeKey(readModelConfigFromDisk()).decision).toEqual(config.keys[1]!.decision);
    expect(
      parseFlatYaml(readFileSync(path.join(TEST_MODEL_DIR, 'keys/judge-key.yaml'), 'utf8')),
    ).not.toHaveProperty('baseUrl');
    await handler('config:save-model')({}, { keys: loaded.keys });
    expect(handler('config:load-model')().enhancedGeneration).toEqual(config.enhancedGeneration);
  });

  it('round-trips explicit mixed-unit currency prices while leaving unknown counters out of configuration', async () => {
    const config = configuration();
    config.keys[1]!.models[0]!.pricing = {
      currency: 'USD',
      components: [
        { unit: 'input-tokens', per: 1_000_000, amount: 0.1 },
        { unit: 'requests', per: 1, amount: 0.02 },
        { unit: 'decisions', per: 1, amount: 0.003 },
      ],
    };
    await handler('config:save-model')({}, config);
    expect(judgeKey(handler('config:load-model')()).models[0]!.pricing).toEqual(
      config.keys[1]!.models[0]!.pricing,
    );
  });

  it('clears a user tag and disables all enhancement through an explicit off save', async () => {
    const config = configuration();
    await handler('config:save-model')({}, config);
    delete config.keys[0]!.providerTag;
    config.enhancedGeneration = enhancedGenerationConfigSchema.parse({});
    await handler('config:save-model')({}, config);
    const loaded: ModelConfig = handler('config:load-model')();
    expect(loaded.keys.find((key) => key.id === 'key_001')).not.toHaveProperty('providerTag');
    expect(loaded.enhancedGeneration).toMatchObject({
      manualEnabled: false,
      sexAuto: { enabled: false },
      violenceAuto: { enabled: false },
      tvdModel: { mode: 'original' },
    });
  });

  it('rejects malformed references, missing tags and external local-backend endpoints before writing', async () => {
    const config = configuration();
    await handler('config:save-model')({}, config);
    const original = readFileSync(path.join(TEST_MODEL_DIR, 'enhanced-generation.yaml'), 'utf8');
    const untagged = structuredClone(config);
    delete untagged.keys[0]!.providerTag;
    await expect(handler('config:save-model')({}, untagged)).rejects.toThrow();
    const wrongModel = structuredClone(config);
    wrongModel.enhancedGeneration!.evaluator!.modelId = 'other-account-model';
    await expect(handler('config:save-model')({}, wrongModel)).rejects.toThrow();
    const remote = structuredClone(config);
    remote.keys[1]!.decision = { backend: 'llama-systemone', endpoint: 'https://unrequested.test' };
    await expect(handler('config:save-model')({}, remote)).rejects.toThrow();
    expect(readFileSync(path.join(TEST_MODEL_DIR, 'enhanced-generation.yaml'), 'utf8')).toBe(
      original,
    );
  });

  it('retains a redacted secret only for the exact hosted decision connection', async () => {
    const config = configuration();
    config.keys[1]!.decision = {
      backend: 'google-decisions',
      endpoint: 'https://generativelanguage.googleapis.com/v1beta/decisions',
    };
    config.keys[1]!.apiKey = 'synthetic-decision-key';
    await handler('config:save-model')({}, config);
    const loaded: ModelConfig = handler('config:load-model')();
    expect(judgeKey(loaded).apiKey).toBe('');
    await handler('config:save-model')({}, loaded);
    expect(judgeKey(readModelConfigFromDisk()).apiKey).toBe('synthetic-decision-key');
    judgeKey(loaded).decision = {
      backend: 'typesafe-systemone',
      endpoint: 'https://api.typesafe.ai/v1/systemone',
    };
    await expect(handler('config:save-model')({}, loaded)).rejects.toThrow(
      'decision-key-required-for-selected-connection',
    );
  });

  it('round-trips an explicitly protected local server without inheriting credentials when changing backends', async () => {
    const config = configuration();
    const localKey = 'local-server-fixture';
    config.keys[1]!.apiKey = localKey;
    await handler('config:save-model')({}, config);
    const loaded: ModelConfig = handler('config:load-model')();
    await handler('config:save-model')({}, loaded);
    expect(judgeKey(readModelConfigFromDisk()).apiKey).toBe(localKey);
    judgeKey(loaded).decision = { backend: 'semif', executable: 'synthetic-semif' };
    await handler('config:save-model')({}, loaded);
    expect(judgeKey(readModelConfigFromDisk()).apiKey).toBeUndefined();
  });

  it('does not turn malformed on-disk enhancement/decision configuration into disabled or chat defaults', async () => {
    await handler('config:save-model')({}, configuration());
    const file = path.join(TEST_MODEL_DIR, 'enhanced-generation.yaml');
    const original = readFileSync(file, 'utf8');
    writeFileSync(file, stringifyFlatYaml({ enhancedGeneration: '{malformed' }));
    expect(() => handler('config:load-model')()).toThrow('model-config-invalid:enhancedGeneration');
    writeFileSync(file, original);
    const keyPath = path.join(TEST_MODEL_DIR, 'keys/judge-key.yaml');
    const raw = parseFlatYaml(readFileSync(keyPath, 'utf8'));
    raw.decision = '{malformed';
    writeFileSync(keyPath, stringifyFlatYaml(raw));
    expect(() => handler('config:load-model')()).toThrow('model-config-invalid:decision');
  });
});

describe('embeddingModelChanged (pure predicate, CR-01)', () => {
  it('both absent → false (no change)', () => {
    expect(embeddingModelChanged(undefined, undefined)).toBe(false);
    expect(embeddingModelChanged(null, undefined)).toBe(false);
  });

  it('one absent → true (designation added or removed)', () => {
    const ref = { keyId: 'k1', modelId: 'm1' };
    expect(embeddingModelChanged(undefined, ref)).toBe(true);
    expect(embeddingModelChanged(ref, undefined)).toBe(true);
    expect(embeddingModelChanged(ref, null)).toBe(true);
  });

  it('same keyId + modelId → false', () => {
    expect(
      embeddingModelChanged({ keyId: 'k1', modelId: 'm1' }, { keyId: 'k1', modelId: 'm1' }),
    ).toBe(false);
  });

  it('different keyId OR modelId → true', () => {
    expect(
      embeddingModelChanged({ keyId: 'k1', modelId: 'm1' }, { keyId: 'k2', modelId: 'm1' }),
    ).toBe(true);
    expect(
      embeddingModelChanged({ keyId: 'k1', modelId: 'm1' }, { keyId: 'k1', modelId: 'm2' }),
    ).toBe(true);
  });
});

describe('reindexAllForChangedModel (CR-01 wiring)', () => {
  const defaultReport = () => ({
    registeredWorks: ['p1', 'p2'],
    originalUnits: 5,
    attempted: ['p1/assets', 'p2/assets'],
    gaps: [],
    payloads: { current: 5, unpublished: 0, retired: 0, errors: 0 },
  });

  beforeEach(() => {
    rebuildRegisteredVectorSources.mockReset();
    rebuildRegisteredVectorSources.mockResolvedValue(defaultReport());
    info.mockClear();
    warn.mockClear();
  });

  it('delegates to rebuildRegisteredVectorSources and logs structured summary report', async () => {
    await reindexAllForChangedModel();

    expect(rebuildRegisteredVectorSources).toHaveBeenCalledTimes(1);
    expect(rebuildRegisteredVectorSources).toHaveBeenCalledWith({ force: undefined });
    expect(info).toHaveBeenCalledWith(
      expect.objectContaining({
        registeredWorks: ['p1', 'p2'],
        originalUnits: 5,
        gaps: [],
        payloads: { current: 5, unpublished: 0, retired: 0, errors: 0 },
      }),
      'embedding sweep observed original writers; pending and unknown remain explicit',
    );
  });

  it('forwards force=false when invoked from startup reconcile', async () => {
    await reindexAllForChangedModel({ force: false });

    expect(rebuildRegisteredVectorSources).toHaveBeenCalledTimes(1);
    expect(rebuildRegisteredVectorSources).toHaveBeenCalledWith({ force: false });
  });

  it('forwards force=true when invoked for explicit migration rebuild', async () => {
    await reindexAllForChangedModel({ force: true, configuredModelId: 'embed-new' });

    expect(rebuildRegisteredVectorSources).toHaveBeenCalledTimes(1);
    expect(rebuildRegisteredVectorSources).toHaveBeenCalledWith({ force: true });
  });

  it('propagates unexpected rebuild failure so callers can log and recover', async () => {
    rebuildRegisteredVectorSources.mockRejectedValueOnce(new Error('vector store unavailable'));

    await expect(reindexAllForChangedModel()).rejects.toThrow('vector store unavailable');
  });
});

describe('config:save-model → reindexAll fire-and-forget (CR-01/AC7)', () => {
  // Helper: pull the registered config:save-model handler off the ipcMain mock.
  async function saveHandler(config: ModelConfig): Promise<unknown> {
    registerConfigIpc();
    const saveCall = handle.mock.calls.find(([channel]) => channel === 'config:save-model');
    return saveCall![1]({}, config);
  }

  beforeEach(() => {
    _setModelConfigDirForTest(TEST_MODEL_DIR);
    rmBestEffort(TEST_MODEL_DIR);
    handle.mockReset();
    rebuildRegisteredVectorSources.mockReset();
    rebuildRegisteredVectorSources.mockResolvedValue({
      registeredWorks: ['p1', 'p2'],
      originalUnits: 2,
      attempted: ['p1/assets', 'p2/assets'],
      gaps: [],
      payloads: { current: 2, unpublished: 0, retired: 0, errors: 0 },
    });
    info.mockClear();
    warn.mockClear();
  });

  afterEach(() => {
    _setModelConfigDirForTest(null);
    rmBestEffort(TEST_MODEL_DIR);
  });

  it('embeddingModel added → fires rebuildRegisteredVectorSources (after the IPC returns)', async () => {
    await saveHandler({
      ...SAMPLE_CONFIG,
      embeddingModel: { keyId: 'key_001', modelId: 'text-embedding-3-small' },
    } satisfies ModelConfig);

    await vi.waitFor(() => {
      expect(rebuildRegisteredVectorSources).toHaveBeenCalledTimes(1);
    });
    expect(info).toHaveBeenCalledWith(
      expect.objectContaining({ registeredWorks: ['p1', 'p2'] }),
      'embedding sweep observed original writers; pending and unknown remain explicit',
    );
  });

  it('embeddingModel UNCHANGED (none before, none after) → rebuildRegisteredVectorSources NOT called', async () => {
    await saveHandler(SAMPLE_CONFIG);

    await new Promise((resolve) => setImmediate(resolve));
    expect(rebuildRegisteredVectorSources).not.toHaveBeenCalled();
  });

  it('config save returns immediately (does NOT await the slow reindex)', async () => {
    let reindexDoneAt = 0;
    rebuildRegisteredVectorSources.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 100));
      reindexDoneAt = Date.now();
      return {
        registeredWorks: ['p1'],
        originalUnits: 1,
        attempted: ['p1/assets'],
        gaps: [],
        payloads: { current: 1, unpublished: 0, retired: 0, errors: 0 },
      };
    });

    const start = Date.now();
    await saveHandler({
      ...SAMPLE_CONFIG,
      embeddingModel: { keyId: 'key_001', modelId: 'm-new' },
    } satisfies ModelConfig);
    const saveResolvedAt = Date.now();

    await vi.waitFor(() =>
      expect(info).toHaveBeenCalledWith(
        expect.objectContaining({ registeredWorks: ['p1'] }),
        'embedding sweep observed original writers; pending and unknown remain explicit',
      ),
    );

    expect(saveResolvedAt - start).toBeLessThan(reindexDoneAt - start);
  });

  it('rebuild rejects → save still succeeds, no unhandled rejection', async () => {
    rebuildRegisteredVectorSources.mockRejectedValue(new Error('embed endpoint down'));

    await expect(
      saveHandler({
        ...SAMPLE_CONFIG,
        embeddingModel: { keyId: 'key_001', modelId: 'm-new' },
      } satisfies ModelConfig),
    ).resolves.toBeUndefined();

    await vi.waitFor(() => {
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({ err: 'embed endpoint down' }),
        'closure reindexAll: unexpected failure after embedding-model change',
      );
    });
  });

  // ── CR-T2-005（2026-08-25）：save-model 触发扫与在途扫互斥 ──

  it('CR-T2-005: sweep 在途时 save-model 不再触发第二路扫（跳过 + warn，下次启动 reconcile 兜底）', async () => {
    let releaseSweep!: () => void;
    const gated = runWithEmbeddingSweepGate(
      () =>
        new Promise<void>((resolve) => {
          releaseSweep = resolve;
        }),
    );
    expect(isEmbeddingSweepInflight()).toBe(true);

    await saveHandler({
      ...SAMPLE_CONFIG,
      embeddingModel: { keyId: 'key_001', modelId: 'm-x' },
    } satisfies ModelConfig);
    await new Promise((resolve) => setImmediate(resolve));

    expect(rebuildRegisteredVectorSources).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      'closure reindexAll: sweep already in flight - deferring model-swap rebuild to next launch reconcile',
    );

    releaseSweep();
    await gated;
    expect(isEmbeddingSweepInflight()).toBe(false);
  });

  it('CR-T2-005: save-model 自身触发的扫也置闸（扫在途时手动重建/status 可见）', async () => {
    let releaseSweep!: () => void;
    rebuildRegisteredVectorSources.mockImplementation(async () => {
      await new Promise<void>((resolve) => {
        releaseSweep = resolve;
      });
      return {
        registeredWorks: ['p1'],
        originalUnits: 1,
        attempted: ['p1/assets'],
        gaps: [],
        payloads: { current: 1, unpublished: 0, retired: 0, errors: 0 },
      };
    });

    await saveHandler({
      ...SAMPLE_CONFIG,
      embeddingModel: { keyId: 'key_001', modelId: 'm-y' },
    } satisfies ModelConfig);
    await vi.waitFor(() => expect(rebuildRegisteredVectorSources).toHaveBeenCalledTimes(1));
    expect(isEmbeddingSweepInflight()).toBe(true);

    releaseSweep();
    await vi.waitFor(() => expect(isEmbeddingSweepInflight()).toBe(false));
  });

  it('persists requestTimeoutPolicy sidecar and openai-chatgpt timeoutSeconds without HTTP secrets', async () => {
    await saveHandler({
      keys: [
        {
          id: 'key_chatgpt',
          name: 'ChatGPT Plan',
          protocol: 'openai-chatgpt',
          timeoutSeconds: 240,
          models: [{ id: 'gpt-5', capability: 'text', alias: 'GPT-5', enabled: true }],
        },
      ],
      requestTimeoutPolicy: 'extended',
    } satisfies ModelConfig);
    const loaded = readModelConfigFromDisk();
    expect(loaded.requestTimeoutPolicy).toBe('extended');
    expect(loaded.keys[0]?.timeoutSeconds).toBe(240);
    expect(loaded.keys[0]?.apiKey).toBeUndefined();
    expect(loaded.keys[0]?.baseUrl).toBeUndefined();
  });
});
