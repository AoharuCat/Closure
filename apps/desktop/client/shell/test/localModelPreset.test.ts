import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  parseFlatYaml,
  type ApiKeyEntry,
  type ModelConfig,
  type TaskPresetMutationResult,
  type TaskPresetSummary,
} from '@closure/shared-contracts';

const {
  handle,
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
  warn,
  info,
} = vi.hoisted(() => ({
  handle: vi.fn(),
  safeStorage: {
    isEncryptionAvailable: vi.fn(() => true),
    getSelectedStorageBackend: vi.fn(() => 'gnome_libsecret'),
    encryptString: vi.fn((value: string) => Buffer.from(value, 'utf8')),
    decryptString: vi.fn((buf: Buffer) => buf.toString('utf8')),
  },
  reindexAll: vi.fn(),
  reindexAllCraft: vi.fn(),
  reindexAssetCards: vi.fn(),
  reindexAllSettingMd: vi.fn(),
  rebuildChapterChunks: vi.fn(),
  listChapterSummaries: vi.fn(),
  reindexChapterSummaryEntry: vi.fn(),
  getProjectById: vi.fn(),
  getProject: vi.fn(),
  getDb: vi.fn(),
  warn: vi.fn(),
  info: vi.fn(),
}));

vi.mock('electron', () => ({
  ipcMain: { handle },
  safeStorage,
  app: { getPath: () => `${process.cwd()}/test-tmp-user-data` },
}));
vi.mock('../main/db/closureIndexer', () => ({ reindexAll }));
vi.mock('../main/db/closureCraftIndexer', () => ({ reindexAllCraft }));
vi.mock('../main/db/assetCardsIndexer', () => ({ reindexAssetCards }));
vi.mock('../main/db/settingMdIndexer', () => ({ reindexAllSettingMd }));
vi.mock('../main/db/chapterChunkIndexer', () => ({ rebuildChapterChunks }));
vi.mock('../main/db/chapterSummaryIndexer', () => ({ reindexChapterSummaryEntry }));
vi.mock('../main/db/worldStateRepository', () => ({ listChapterSummaries }));
vi.mock('../main/db/projectRepository', () => ({ getProjectById, getProject }));
vi.mock('../main/db/index', () => ({ getDb }));
vi.mock('../main/logger', () => ({ getLogger: () => ({ warn, info }) }));

import {
  _setModelConfigDirForTest,
  readActiveTaskPreset,
  readModelConfigFromDisk,
  readTaskModelSlots,
  registerConfigIpc,
} from '../main/ipc/configIpc';
import { isLocalLoopbackProviderUrl } from '../main/model/localRuntimeProbe';
import { createEmptyProjectDocument } from '../main/sync/projectMigrations';
import { saveProject } from '../main/sync/localProjectRepository';
import { isProjectLocalOnly } from '../main/sync/projectLocalOnlyPolicy';

let rootDir = '';
let modelDir = '';

function handlerFor(channel: string): (event: unknown, input?: unknown) => unknown {
  registerConfigIpc();
  const call = handle.mock.calls.find(([c]) => c === channel);
  if (!call) throw new Error(`channel not registered: ${channel}`);
  const fn = call[1] as (event: unknown, input?: unknown) => unknown;
  const mainFrame = { isDestroyed: () => false };
  const ev = { sender: { id: 1, mainFrame, isDestroyed: () => false }, senderFrame: mainFrame };
  return (_, input?: unknown) => fn(ev, input);
}

function keysDir(): string {
  return path.join(modelDir, 'keys');
}

function keyFile(id: string): string {
  return path.join(keysDir(), `${id}.yaml`);
}

function presetPath(name: string): string {
  return path.join(modelDir, 'task-model-presets', `${name}.yaml`);
}

function keyFlat(id: string): Record<string, unknown> {
  return parseFlatYaml(readFileSync(keyFile(id), 'utf-8'));
}

async function saveModelConfig(config: ModelConfig): Promise<void> {
  await handlerFor('config:save-model')({}, config);
}

async function loadRedactedConfig(): Promise<ModelConfig> {
  return (await handlerFor('config:load-model')({})) as ModelConfig;
}

const LOCAL_HTTP_KEY: ApiKeyEntry = {
  id: 'local-http',
  name: 'Local HTTP',
  protocol: 'openai-compatible',
  baseUrl: 'http://127.0.0.1:11434/v1',
  apiKey: 'sk-local-test',
  models: [
    { id: 'qwen-local', alias: 'Qwen Local', capability: 'text', enabled: true },
    { id: 'qwen-local-small', alias: 'Qwen Local Small', capability: 'text', enabled: true },
  ],
};

const CLOUD_HTTP_KEY: ApiKeyEntry = {
  id: 'cloud-http',
  name: 'Cloud HTTP',
  protocol: 'openai-compatible',
  baseUrl: 'https://api.example.com/v1',
  apiKey: 'sk-cloud-test',
  models: [{ id: 'cloud-text', alias: 'Cloud Text', capability: 'text', enabled: true }],
};

const LOCAL_TASK_MODELS: ModelConfig['taskModels'] = {
  'writer-draft': {
    keyId: 'local-http',
    modelId: 'qwen-local',
    fallbacks: [{ keyId: 'local-http', modelId: 'qwen-local-small' }],
  },
  dialogue: { keyId: 'local-http', modelId: 'qwen-local' },
};

const LOCAL_CONFIG: ModelConfig = {
  keys: [LOCAL_HTTP_KEY, CLOUD_HTTP_KEY],
  taskModels: LOCAL_TASK_MODELS,
};

function listPresets(): TaskPresetSummary[] {
  return handlerFor('taskPresets:list')({}) as TaskPresetSummary[];
}

function presetSummary(name: string): TaskPresetSummary | undefined {
  return listPresets().find((preset) => preset.name === name);
}

async function callSetLocal(input: {
  name: string;
  local: boolean;
}): Promise<TaskPresetMutationResult> {
  return (await handlerFor('taskPresets:set-local')({}, input)) as TaskPresetMutationResult;
}

beforeEach(() => {
  handle.mockReset();
  warn.mockReset();
  info.mockReset();
  rootDir = mkdtempSync(path.join(os.tmpdir(), 'closure-local-model-'));
  modelDir = path.join(rootDir, 'model');
  mkdirSync(modelDir, { recursive: true });
  _setModelConfigDirForTest(modelDir);
});

afterEach(() => {
  _setModelConfigDirForTest(null);
  rmSync(rootDir, { recursive: true, force: true });
});

describe('W2 local service flag and task preset local marks', () => {
  it('persists localService:true through write/read/redacted read and drops false/absent', async () => {
    const selfHosted: ApiKeyEntry = {
      ...LOCAL_HTTP_KEY,
      id: 'self-hosted',
      baseUrl: 'https://models.example.org/v1',
      localService: true,
    };
    await saveModelConfig({
      keys: [
        selfHosted,
        { ...CLOUD_HTTP_KEY, id: 'explicit-false', localService: false },
        { ...CLOUD_HTTP_KEY, id: 'absent-flag' },
      ],
    } as ModelConfig);

    expect(keyFlat('self-hosted').localService).toBe(true);
    expect(keyFlat('explicit-false').localService).toBeUndefined();
    expect(keyFlat('absent-flag').localService).toBeUndefined();
    expect(
      readModelConfigFromDisk().keys.find((key) => key.id === 'self-hosted')?.localService,
    ).toBe(true);

    const redacted = await loadRedactedConfig();
    const redactedKey = redacted.keys.find((key) => key.id === 'self-hosted');
    expect(redactedKey).toMatchObject({ localService: true, apiKey: '' });

    // Round-tripping the redacted payload (which carries the mark) keeps the stored label.
    const renamed = structuredClone(redacted);
    const renamedKey = renamed.keys.find((key) => key.id === 'self-hosted');
    if (!renamedKey) throw new Error('expected self-hosted key');
    renamedKey.name = 'Self-hosted renamed';
    await saveModelConfig(renamed);
    expect(keyFlat('self-hosted').localService).toBe(true);
    expect(keyFlat('self-hosted').name).toBe('Self-hosted renamed');

    // An omitted mark means "unchecked": it no longer sticks from the previous file.
    const omitted = await loadRedactedConfig();
    const omittedKey = omitted.keys.find((key) => key.id === 'self-hosted');
    if (!omittedKey) throw new Error('expected self-hosted key');
    delete omittedKey.localService;
    await saveModelConfig(omitted);
    expect(keyFlat('self-hosted').localService).toBeUndefined();

    // An explicit false from the form clears the label (two-state storage).
    await saveModelConfig({ keys: [selfHosted] } as ModelConfig);
    expect(keyFlat('self-hosted').localService).toBe(true);
    const cleared = await loadRedactedConfig();
    const clearedKey = cleared.keys.find((key) => key.id === 'self-hosted');
    if (!clearedKey) throw new Error('expected self-hosted key');
    clearedKey.localService = false;
    await saveModelConfig(cleared);
    expect(keyFlat('self-hosted').localService).toBeUndefined();
    expect(
      (await loadRedactedConfig()).keys.find((key) => key.id === 'self-hosted')?.localService,
    ).toBeUndefined();
  });

  it('ignores hand-written localService on non-HTTP protocols and rejects marking them', async () => {
    mkdirSync(keysDir(), { recursive: true });
    writeFileSync(
      keyFile('google-key'),
      [
        'id: google-key',
        'name: Google key',
        'protocol: google-generative-ai',
        'baseUrl: https://generativelanguage.googleapis.com',
        'localService: true',
        'models.0.id: gemini-text',
        'models.0.capability: text',
        'models.0.enabled: true',
      ].join('\n') + '\n',
      'utf-8',
    );
    writeFileSync(
      keyFile('cli-key'),
      [
        'id: cli-key',
        'name: CLI key',
        'protocol: codex-cli',
        'localService: true',
        'models.0.id: codex-text',
        'models.0.capability: text',
        'models.0.enabled: true',
      ].join('\n') + '\n',
      'utf-8',
    );

    const loaded = await loadRedactedConfig();
    expect(loaded.keys.find((key) => key.id === 'google-key')?.localService).toBeUndefined();
    expect(loaded.keys.find((key) => key.id === 'cli-key')?.localService).toBeUndefined();

    const googleBytes = readFileSync(keyFile('google-key'));
    const marked = {
      ...loaded,
      keys: loaded.keys.map((key) => ({ ...key, localService: true })),
    } as ModelConfig;
    await expect(saveModelConfig(marked)).rejects.toThrow();
    expect(readFileSync(keyFile('google-key')).equals(googleBytes)).toBe(true);
    expect(keyFlat('google-key').localService).toBe(true); // untouched hand-edit, not rewritten
  });

  it('saves/overwrites/local-flag round-trips, applies without leaking mark, and guards invalid presets', async () => {
    await saveModelConfig(LOCAL_CONFIG);

    expect(handlerFor('taskPresets:save')({}, { name: 'local-stack', local: true })).toEqual({
      ok: true,
    });
    expect(parseFlatYaml(readFileSync(presetPath('local-stack'), 'utf-8')).presetLocal).toBe(true);
    expect(presetSummary('local-stack')).toMatchObject({ local: true });
    expect(presetSummary('local-stack')?.localInvalid).toBeUndefined();

    // Plain save and overwrite without local produce no mark fields at all.
    expect(handlerFor('taskPresets:save')({}, { name: 'plain-stack' })).toEqual({ ok: true });
    expect(
      parseFlatYaml(readFileSync(presetPath('plain-stack'), 'utf-8')).presetLocal,
    ).toBeUndefined();
    const plain = presetSummary('plain-stack');
    expect(plain).toEqual({ name: 'plain-stack', slotCount: 2, hasFallbacks: true });
    expect(handlerFor('taskPresets:save')({}, { name: 'local-stack' })).toEqual({ ok: true });
    expect(
      parseFlatYaml(readFileSync(presetPath('local-stack'), 'utf-8')).presetLocal,
    ).toBeUndefined();
    expect(presetSummary('local-stack')).toEqual({
      name: 'local-stack',
      slotCount: 2,
      hasFallbacks: true,
    });

    // set-local toggles the marker without touching the slots.
    expect(await callSetLocal({ name: 'local-stack', local: true })).toEqual({ ok: true });
    expect(presetSummary('local-stack')?.local).toBe(true);
    expect(readTaskModelSlots(presetPath('local-stack'))).toEqual(LOCAL_TASK_MODELS);

    expect(handlerFor('taskPresets:apply')({}, { name: 'local-stack' })).toEqual({ ok: true });
    expect(readActiveTaskPreset()).toBe('local-stack');
    expect(
      parseFlatYaml(readFileSync(path.join(modelDir, 'task-models.yaml'), 'utf-8')).presetLocal,
    ).toBeUndefined();

    expect(await callSetLocal({ name: 'no-such-preset', local: true })).toEqual({
      ok: false,
      error: 'not-found',
    });
    expect(await callSetLocal({ name: 'bad.name', local: true })).toEqual({
      ok: false,
      error: 'invalid-name',
    });

    // Changing the connection to remote invalidates the stored mark without erasing it.
    const remoteConfig = structuredClone(LOCAL_CONFIG);
    const remoteKey = remoteConfig.keys.find((key) => key.id === 'local-http');
    if (!remoteKey) throw new Error('expected local key');
    remoteKey.baseUrl = 'https://remote.example.com/v1';
    remoteKey.localService = false;
    await saveModelConfig(remoteConfig);

    const invalidSummary = presetSummary('local-stack');
    expect(invalidSummary).toMatchObject({ localInvalid: true });
    expect(invalidSummary?.local).toBeUndefined();
    const presetBytes = readFileSync(presetPath('local-stack'));
    const reject = await callSetLocal({ name: 'local-stack', local: true });
    expect(reject.ok).toBe(false);
    if (!reject.ok) {
      expect(reject.error).toBe('local-invalid');
      const paths = (reject.violations ?? []).map((violation) => violation.path);
      expect(paths).toContain('taskModels.writer-draft');
      expect(paths).toContain('taskModels.writer-draft.fallbacks[0]');
      expect(paths).toContain('taskModels.dialogue');
    }
    expect(readFileSync(presetPath('local-stack')).equals(presetBytes)).toBe(true);

    const failedSave = handlerFor('taskPresets:save')(
      {},
      { name: 'rejected-local', local: true },
    ) as TaskPresetMutationResult;
    expect(failedSave).toMatchObject({ ok: false, error: 'local-invalid' });
    expect(existsSync(presetPath('rejected-local'))).toBe(false);

    // Disabled local model and removed key are also reported as stale marks.
    const disabledConfig = structuredClone(LOCAL_CONFIG);
    const disabledKey = disabledConfig.keys.find((key) => key.id === 'local-http');
    if (!disabledKey) throw new Error('expected local key');
    disabledKey.models = disabledKey.models.map((model) => ({ ...model, enabled: false }));
    await saveModelConfig(disabledConfig);
    expect(presetSummary('local-stack')).toMatchObject({ localInvalid: true });
    if (presetSummary('local-stack')?.local !== undefined) {
      expect(presetSummary('local-stack')?.local).toBeUndefined();
    }

    await saveModelConfig({ keys: [CLOUD_HTTP_KEY], taskModels: LOCAL_TASK_MODELS });
    expect(presetSummary('local-stack')).toMatchObject({ localInvalid: true });
    expect(presetSummary('local-stack')?.local).toBeUndefined();

    // Turning local:false on a marked preset removes only the key.
    expect(await callSetLocal({ name: 'local-stack', local: false })).toEqual({ ok: true });
    expect(
      parseFlatYaml(readFileSync(presetPath('local-stack'), 'utf-8')).presetLocal,
    ).toBeUndefined();
    expect(presetSummary('local-stack')?.localInvalid).toBeUndefined();

    // Malformed payloads are rejected before any preset file is touched.
    const cleanBytes = readFileSync(presetPath('local-stack'));
    const setLocal = handlerFor('taskPresets:set-local');
    for (const bad of [
      undefined,
      null,
      { name: 'local-stack' },
      { name: 'local-stack', local: 'true' },
      { local: true },
    ]) {
      await expect(Promise.resolve().then(() => setLocal({}, bad))).rejects.toThrow(/set-local/);
    }
    expect(readFileSync(presetPath('local-stack')).equals(cleanBytes)).toBe(true);
  });

  it('deleting the active preset clears activePreset while slots and main sidecar have no mark', async () => {
    await saveModelConfig(LOCAL_CONFIG);
    expect(handlerFor('taskPresets:save')({}, { name: 'active-local', local: true })).toEqual({
      ok: true,
    });
    expect(handlerFor('taskPresets:apply')({}, { name: 'active-local' })).toEqual({ ok: true });
    expect(handlerFor('taskPresets:delete')({}, { name: 'active-local' })).toEqual({ ok: true });
    expect(readActiveTaskPreset()).toBeUndefined();
    expect(readTaskModelSlots()).toEqual(LOCAL_TASK_MODELS);
    expect(
      parseFlatYaml(readFileSync(path.join(modelDir, 'task-models.yaml'), 'utf-8')).presetLocal,
    ).toBeUndefined();
  });
});

describe('isProjectLocalOnly and local loopback delegation', () => {
  function projectWith(value: Record<string, unknown> | undefined): string {
    const projectDir = mkdtempSync(path.join(rootDir, 'project-'));
    mkdirSync(projectDir, { recursive: true });
    const document = createEmptyProjectDocument('Local-only policy');
    if (value !== undefined) {
      (document as unknown as Record<string, unknown>).creative_preferences = value;
    }
    saveProject(projectDir, document);
    return projectDir;
  }

  it('reads creative_preferences.localModelOnly from real project.yaml files and fails closed on corruption', () => {
    expect(isProjectLocalOnly(projectWith({ localModelOnly: true }))).toBe(true);
    expect(isProjectLocalOnly(projectWith({ localModelOnly: false }))).toBe(false);
    expect(isProjectLocalOnly(projectWith({}))).toBe(false);
    expect(isProjectLocalOnly(projectWith(undefined))).toBe(false);
    expect(isProjectLocalOnly(undefined)).toBe(false);
    expect(isProjectLocalOnly(path.join(rootDir, 'missing-project'))).toBe(false);

    // Corrupt YAML that never mentions the switch is provably off.
    const corruptDir = mkdtempSync(path.join(rootDir, 'corrupt-'));
    writeFileSync(
      path.join(corruptDir, 'project.yaml'),
      'creative_preferences: [unterminated',
      'utf-8',
    );
    expect(isProjectLocalOnly(corruptDir)).toBe(false);

    // Corrupt YAML that mentions the switch cannot be proven off and fails closed.
    const corruptLocalDir = mkdtempSync(path.join(rootDir, 'corrupt-local-'));
    writeFileSync(
      path.join(corruptLocalDir, 'project.yaml'),
      'creative_preferences:\n  localModelOnly: true\n  broken: [unterminated',
      'utf-8',
    );
    expect(isProjectLocalOnly(corruptLocalDir)).toBe(true);
  });

  it('local loopback helper delegates to the shared strict single source', () => {
    expect(isLocalLoopbackProviderUrl('http://127.0.0.1:11434')).toBe(true);
    expect(isLocalLoopbackProviderUrl('http://[::1]:8080/v1')).toBe(true);
    expect(isLocalLoopbackProviderUrl('https://localhost:8443/v1')).toBe(true);
    expect(isLocalLoopbackProviderUrl('http://localhost.evil.com/v1')).toBe(false);
    expect(isLocalLoopbackProviderUrl('http://192.168.1.50:11434')).toBe(false);
    expect(isLocalLoopbackProviderUrl('file:///etc/passwd')).toBe(false);
    expect(isLocalLoopbackProviderUrl(undefined)).toBe(false);
  });
});
