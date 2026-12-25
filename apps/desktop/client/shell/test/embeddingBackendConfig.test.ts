// Real sidecar IO with existing IPC/atomic-write seams; no DB/native runtime.
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ModelConfig } from '@closure/shared-contracts';
import { rmBestEffort } from './rmBestEffort';

const mocks = vi.hoisted(() => ({ handle: vi.fn(), failSuffix: '', warn: vi.fn() }));
vi.mock('electron', () => ({
  ipcMain: { handle: mocks.handle },
  app: { getPath: () => process.env.TEMP },
  dialog: {},
  safeStorage: {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptString: (text: string) => Buffer.from(`synthetic:${text}`),
    decryptString: (bytes: Buffer) => bytes.toString().slice(10),
  },
}));
vi.mock('../main/logger', () => ({ getLogger: () => ({ warn: mocks.warn, info: vi.fn() }) }));
vi.mock('../main/windowMaterialRuntime', () => ({
  applyNativeThemeSource: vi.fn(),
  applyWindowMaterialFromPrefs: vi.fn(),
  resolveWindowFromSender: vi.fn(),
}));
vi.mock('../main/research/researchSession', () => ({ getResearchSession: vi.fn() }));
vi.mock('../main/core/pathGuard', () => ({
  allowPath: vi.fn(),
  allowReadableStaticRoot: vi.fn(),
}));
vi.mock('../main/db/embeddingSweepGate', () => ({
  isEmbeddingSweepInflight: () => true,
  runWithEmbeddingSweepGate: vi.fn(),
}));
vi.mock('@closure/model-protocols', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@closure/model-protocols')>()),
  ProtocolNotImplementedError: class extends Error {},
  ProtocolCapabilityError: class extends Error {},
  ProtocolTimeoutError: class extends Error {},
  CircuitOpenError: class extends Error {},
  FallbackChainExhaustedError: class extends Error {},
  generateImage: vi.fn(),
  generateEmbeddings: vi.fn(),
  rerank: vi.fn(),
}));
vi.mock('../main/runtime/piDurable/nativeOneShotRouting', () => ({
  runRoutedHostContextOneShot: vi.fn(),
}));
vi.mock('../main/runtime/piDurable/piTextCarrier', () => ({
  classifyPiTextFailure: vi.fn(),
  generatePiTextAttempt: vi.fn(),
}));
vi.mock('../main/ipc/agentImageParts', () => ({ resolveImageParts: vi.fn() }));
vi.mock('@closure/shared-contracts/fs/atomicWrite', async (original) => {
  const actual = await original<typeof import('@closure/shared-contracts/fs/atomicWrite')>();
  return {
    ...actual,
    atomicWriteFileSync: ((
      file: string,
      ...args: Parameters<typeof actual.atomicWriteFileSync> extends [unknown, ...infer Rest]
        ? Rest
        : never
    ) => {
      if (mocks.failSuffix && file.endsWith(mocks.failSuffix))
        throw new Error('synthetic sidecar write failure');
      return actual.atomicWriteFileSync(file, ...args);
    }) as typeof actual.atomicWriteFileSync,
  };
});
import {
  _setModelConfigDirForTest,
  registerConfigIpc,
  readModelConfigFromDisk,
  setEmbeddingConfigurationChanged,
} from '../main/ipc/configIpc';

let directory: string;
function makeMainFrameEvent() {
  const mainFrame = { isDestroyed: () => false };
  return { sender: { id: 1, mainFrame, isDestroyed: () => false }, senderFrame: mainFrame };
}

function handler(name: string): (...args: any[]) => any {
  const entry = mocks.handle.mock.calls.find(([channel]) => channel === name);
  if (!entry) throw new Error('Missing handler ' + name);
  const fn = entry[1];
  return (ev?: unknown, ...rest: unknown[]) => {
    const normalized =
      ev && typeof ev === 'object' && 'senderFrame' in (ev as Record<string, unknown>)
        ? ev
        : makeMainFrameEvent();
    return fn(normalized, ...rest);
  };
}
const load = (): ModelConfig => handler('config:load-model')();
const save = (config: ModelConfig): Promise<void> => handler('config:save-model')({}, config);
const ref = { keyId: 'cloud', modelId: 'text-embedding-3-small' };
const cloud: ModelConfig = {
  keys: [
    {
      id: 'cloud',
      name: 'Cloud',
      protocol: 'openai-compatible',
      baseUrl: 'https://fixture.invalid/v1',
      apiKey: 'synthetic-secret',
      models: [{ id: ref.modelId, alias: 'Embedding', capability: 'embedding', enabled: true }],
    },
  ],
  embeddingModel: ref,
  rerankModel: ref,
  visionModel: ref,
  taskModels: { extraction: ref },
  pools: { authors: [ref] },
};

beforeEach(() => {
  directory = mkdtempSync(path.join(os.tmpdir(), 'embedding-config-'));
  _setModelConfigDirForTest(directory);
  setEmbeddingConfigurationChanged(undefined);
  mocks.handle.mockReset();
  mocks.failSuffix = '';
  mocks.warn.mockClear();
  registerConfigIpc();
});
afterEach(() => {
  setEmbeddingConfigurationChanged(undefined);
  _setModelConfigDirForTest(null);
  rmBestEffort(directory);
});

describe('embedding backend sidecar IPC', () => {
  it('loads missing sidecar as remote without writing a migration', () => {
    expect(load().embeddingBackend ?? 'remote').toBe('remote');
    expect(existsSync(path.join(directory, 'embedding-backend.yaml'))).toBe(false);
  });
  it('round trips local remote and absent without requiring provider keys', async () => {
    await save({ keys: [], embeddingBackend: 'local' });
    expect(readFileSync(path.join(directory, 'embedding-backend.yaml'), 'utf8')).toContain(
      'embeddingBackend: local',
    );
    expect(load().embeddingBackend).toBe('local');
    expect(readModelConfigFromDisk().embeddingBackend).toBe('local');
    await save({ keys: [], embeddingBackend: 'remote' });
    expect(load().embeddingBackend).toBe('remote');
    await save({ keys: [] });
    expect(load().embeddingBackend).toBe('remote');
    await save({ keys: [], embeddingBackend: undefined });
    expect(load().embeddingBackend).toBeUndefined();
    expect(existsSync(path.join(directory, 'embedding-backend.yaml'))).toBe(false);
  });
  it('keeps secret refs slots pools and preset behavior independent of backend', async () => {
    await save({ ...cloud, embeddingBackend: 'local' });
    expect(readModelConfigFromDisk().keys[0].apiKey).toBe('synthetic-secret');
    const first = load();
    expect(first.keys[0].apiKey).toBe('');
    await save({ ...first, embeddingBackend: 'remote' });
    expect(load()).toEqual({ ...first, embeddingBackend: 'remote' });
    expect(readModelConfigFromDisk().keys[0].apiKey).toBe('synthetic-secret');
    expect(handler('taskPresets:save')({}, { name: 'Saved' })).toMatchObject({ ok: true });
    expect(handler('taskPresets:apply')({}, { name: 'Saved' })).toMatchObject({ ok: true });
    expect(load()).toMatchObject({
      embeddingBackend: 'remote',
      embeddingModel: ref,
      activePreset: 'Saved',
      pools: cloud.pools,
    });
  });
  it('rejects corrupt existing backend while retaining legacy sidecar leniency', async () => {
    writeFileSync(path.join(directory, 'embedding-model.yaml'), 'broken legacy ref');
    expect(load().embeddingModel).toBeUndefined();
    for (const text of [
      '',
      'embeddingBackend: auto',
      'embeddingBackend: false',
      'backend: local',
    ]) {
      writeFileSync(path.join(directory, 'embedding-backend.yaml'), text);
      expect(load).toThrow();
      await expect(save({ keys: [], embeddingBackend: 'remote' })).rejects.toThrow();
      expect(readFileSync(path.join(directory, 'embedding-backend.yaml'), 'utf8')).toBe(text);
    }
  });
  it('rejects invalid save value before any selection change', async () => {
    await save({ keys: [], embeddingBackend: 'local' });
    await expect(
      save({ keys: [], embeddingBackend: 'auto' } as unknown as ModelConfig),
    ).rejects.toThrow();
    expect(load().embeddingBackend).toBe('local');
  });
  it('retains prior backend when legacy key save fails', async () => {
    await save({ ...cloud, embeddingBackend: 'local' });
    mocks.failSuffix = path.join('keys', 'cloud.yaml');
    await expect(save({ ...load(), embeddingBackend: 'remote' })).rejects.toThrow(
      'Failed to persist credential file.',
    );
    expect(load().embeddingBackend).toBe('local');
  });
  it('retains prior backend when the new atomic sidecar write fails', async () => {
    await save({ keys: [], embeddingBackend: 'remote' });
    mocks.failSuffix = 'embedding-backend.yaml';
    await expect(save({ keys: [], embeddingBackend: 'local' })).rejects.toThrow(
      'synthetic sidecar write failure',
    );
    expect(load().embeddingBackend).toBe('remote');
  });
  it('notifies synchronously after backend persistence and keeps observer errors out of save success', async () => {
    const listener = vi.fn(() => {
      expect(load().embeddingBackend).toBe('local');
      throw new Error('observer failed');
    });
    setEmbeddingConfigurationChanged(listener);
    await save({ keys: [], embeddingBackend: 'local' });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(mocks.warn).toHaveBeenCalled();
    await save({ keys: [], embeddingBackend: 'local' });
    expect(listener).toHaveBeenCalledTimes(1);
  });
  it('observes actual auto-resolved credentials protocol endpoint and flags without a ref change', async () => {
    const initial = { ...cloud, embeddingModel: undefined };
    await save(initial);
    const listener = vi.fn();
    setEmbeddingConfigurationChanged(listener);
    for (const patch of [
      { apiKey: 'changed-secret' },
      { baseUrl: 'https://changed.invalid/v1' },
      { protocol: 'anthropic-compatible' as const },
      { verifySsl: true },
      { streamingDisabled: true },
    ]) {
      const current = readModelConfigFromDisk();
      await save({ ...current, keys: [{ ...current.keys[0], ...patch }] });
    }
    expect(listener).toHaveBeenCalledTimes(5);
    const current = readModelConfigFromDisk();
    await save({ ...current, keys: [{ ...current.keys[0], name: 'Display name only' }] });
    expect(listener).toHaveBeenCalledTimes(5);
  });
  it('does not notify failed saves and skips inherited sweep when Main owns selection sync', async () => {
    await save(cloud);
    const listener = vi.fn();
    setEmbeddingConfigurationChanged(listener);
    mocks.failSuffix = 'embedding-backend.yaml';
    await expect(save({ ...load(), embeddingBackend: 'local' })).rejects.toThrow();
    expect(listener).not.toHaveBeenCalled();
    mocks.failSuffix = '';
    mocks.warn.mockClear();
    await save({ keys: [], embeddingBackend: 'local' });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(mocks.warn).not.toHaveBeenCalledWith(expect.stringContaining('closure reindexAll'));
  });
});
