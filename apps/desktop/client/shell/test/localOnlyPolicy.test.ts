import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import type {
  ApiKeyEntry,
  GenerateFallbackEntry,
  ModelConfig,
  ModelRef,
} from '@closure/shared-contracts';

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
  safeStorage: {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptString: (value: string) => Buffer.from(value, 'utf8'),
    decryptString: (value: Buffer) => value.toString('utf8'),
  },
  app: { getPath: () => `${process.cwd()}/test-tmp-user-data-local-only` },
}));

import { createEmptyProjectDocument } from '@closure/storage-engine/sync/projectMigrations';
import { saveProject } from '@closure/storage-engine/sync/localProjectRepository';
import {
  LocalOnlyModelBlockedError,
  assertRefLocalForProject,
  filterLocalFallbacks,
  isProjectLocalOnly,
  resolveModelForProject,
  scopeConfigForLocalOnly,
} from '@closure/pi-runtime-host/runtime/modelGateway/localOnlyPolicy';
import {
  resolveDefaultNativeModelRef,
  resolveEmbeddingModel,
  resolveRerankModel,
  resolveSummaryModel,
} from '@closure/pi-runtime-host/runtime/modelGateway/modelResolution';
import { resolveEnhancedSafetyFallbackModelRef } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedSafetyFallback';
import { createOptionalDecisionRunner } from '@closure/pi-runtime-host/model/optionalDecisionRunner';

const root = mkdtempSync(join(tmpdir(), 'closure-local-only-policy-'));

function projectWith(localModelOnly?: boolean): string {
  const dir = mkdtempSync(join(root, 'project-'));
  mkdirSync(dir, { recursive: true });
  const document = createEmptyProjectDocument('Local only policy fixture');
  if (localModelOnly !== undefined) {
    (document as unknown as Record<string, unknown>).creative_preferences = { localModelOnly };
  }
  saveProject(dir, document);
  return dir;
}

const localProject = projectWith(true);
const offProject = projectWith(false);
const unsetProject = projectWith(undefined);

const cloud: ApiKeyEntry = {
  id: 'cloud',
  name: 'Cloud',
  protocol: 'openai-compatible',
  baseUrl: 'https://api.cloud.example/v1',
  apiKey: 'sk-cloud-secret',
  models: [
    { id: 'cloud-chat', alias: 'Cloud chat', capability: 'text', enabled: true },
    { id: 'cloud-embed', alias: 'Cloud embed', capability: 'embedding', enabled: true },
    { id: 'cloud-rerank', alias: 'Cloud rerank', capability: 'rerank', enabled: true },
  ],
} as ApiKeyEntry;

const local: ApiKeyEntry = {
  id: 'local',
  name: 'Local loopback',
  protocol: 'openai-compatible',
  baseUrl: 'http://127.0.0.1:11434/v1',
  apiKey: 'local-only-placeholder',
  models: [
    { id: 'local-chat', alias: 'Local chat', capability: 'text', enabled: true },
    { id: 'local-embed', alias: 'Local embed', capability: 'embedding', enabled: true },
    { id: 'local-rerank', alias: 'Local rerank', capability: 'rerank', enabled: true },
  ],
} as ApiKeyEntry;

const localService: ApiKeyEntry = {
  id: 'local-service',
  name: 'Local service on remote address',
  protocol: 'anthropic-compatible',
  baseUrl: 'https://gateway.example/v1',
  apiKey: 'local-service-placeholder',
  localService: true,
  models: [{ id: 'svc-chat', alias: 'Service chat', capability: 'text', enabled: true }],
} as ApiKeyEntry;

const google: ApiKeyEntry = {
  id: 'google',
  name: 'Gemini Developer',
  protocol: 'google-generative-ai',
  apiKey: 'google-placeholder',
  google: { channel: 'gemini-developer', identity: 'fixture@example.invalid' },
  models: [{ id: 'gemini-4-neon', alias: 'Gemini', capability: 'text', enabled: true }],
} as ApiKeyEntry;

const cli: ApiKeyEntry = {
  id: 'cli',
  name: 'CLI',
  protocol: 'antigravity-cli',
  localService: true,
  models: [{ id: 'cli-chat', alias: 'CLI chat', capability: 'text', enabled: true }],
} as unknown as ApiKeyEntry;

const decisionKey: ApiKeyEntry = {
  id: 'decision-cloud',
  name: 'Decision cloud',
  protocol: 'openai-compatible',
  baseUrl: 'https://decision.example/v1',
  apiKey: 'decision-secret',
  models: [{ id: 'judge', alias: 'Judge', capability: 'decision', enabled: true }],
  decision: { backend: 'semif', executable: 'synthetic-semif' },
} as unknown as ApiKeyEntry;

const decisionLocal: ApiKeyEntry = {
  id: 'decision-local',
  name: 'Decision local service',
  protocol: 'openai-compatible',
  baseUrl: 'https://decision-local.example/v1',
  apiKey: 'decision-local-secret',
  localService: true,
  models: [{ id: 'judge-local', alias: 'Local judge', capability: 'decision', enabled: true }],
  decision: { backend: 'semif', executable: 'synthetic-semif' },
} as unknown as ApiKeyEntry;

const config: ModelConfig = {
  keys: [cloud, google, cli, local, localService, decisionKey, decisionLocal],
} as ModelConfig;

const cloudRef: ModelRef = { keyId: 'cloud', modelId: 'cloud-chat' };
const localRef: ModelRef = { keyId: 'local', modelId: 'local-chat' };
const autoRef: ModelRef = { keyId: 'default', modelId: 'default' };

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('local-only project policy and resolver', () => {
  it('reads the real project switch and treats missing/off projects as baseline', () => {
    expect(isProjectLocalOnly(localProject)).toBe(true);
    expect(isProjectLocalOnly(offProject)).toBe(false);
    expect(isProjectLocalOnly(unsetProject)).toBe(false);
    expect(isProjectLocalOnly(undefined)).toBe(false);
  });

  it('blocks a concrete cloud primary before dispatch without leaking credentials or endpoints', () => {
    let caught: unknown;
    try {
      resolveModelForProject(cloudRef, { projectPath: localProject, config });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(LocalOnlyModelBlockedError);
    const blocked = caught as LocalOnlyModelBlockedError;
    expect(blocked.code).toBe('local-only-model-blocked');
    expect(blocked.reason).toBe('endpoint-not-loopback');
    expect(blocked.violations.length).toBeGreaterThan(0);
    expect(blocked.message).toContain('cloud/cloud-chat');
    expect(blocked.message).not.toContain('sk-cloud-secret');
    expect(blocked.message).not.toContain('api.cloud.example');
    expect(() => assertRefLocalForProject(localProject, config, cloudRef, 'generate')).toThrow(
      LocalOnlyModelBlockedError,
    );
  });

  it('allows local loopback and localService keys, rejects Google/CLI and decision keys', () => {
    expect(resolveModelForProject(localRef, { projectPath: localProject, config })).toMatchObject({
      keyId: 'local',
      modelId: 'local-chat',
    });
    expect(
      resolveModelForProject(
        { keyId: 'local-service', modelId: 'svc-chat' },
        { projectPath: localProject, config },
      ),
    ).toMatchObject({ keyId: 'local-service', modelId: 'svc-chat' });
    for (const ref of [
      { keyId: 'google', modelId: 'gemini-4-neon' },
      { keyId: 'cli', modelId: 'cli-chat' },
      { keyId: 'decision-local', modelId: 'judge-local' },
    ]) {
      expect(() => resolveModelForProject(ref, { projectPath: localProject, config })).toThrow(
        LocalOnlyModelBlockedError,
      );
    }
  });

  it('sentinel auto refs pick only local keys; no local candidate refuses with a clear error', () => {
    expect(resolveModelForProject(autoRef, { projectPath: localProject, config })).toMatchObject({
      keyId: 'local',
      modelId: 'local-chat',
    });
    const cloudOnly: ModelConfig = { keys: [cloud, google, cli, decisionKey] } as ModelConfig;
    expect(() =>
      resolveModelForProject(autoRef, { projectPath: localProject, config: cloudOnly }),
    ).toThrow(LocalOnlyModelBlockedError);
  });

  it('with the switch off or project missing delegates to baseline resolution', () => {
    for (const projectPath of [offProject, unsetProject, undefined]) {
      expect(resolveModelForProject(cloudRef, { projectPath, config })).toMatchObject({
        keyId: 'cloud',
        modelId: 'cloud-chat',
      });
      expect(scopeConfigForLocalOnly(projectPath, config)).toBe(config);
    }
  });

  it('filters cloud fallback entries and preserves local order; switch off leaves them intact', () => {
    const fallbacks: GenerateFallbackEntry[] = [
      { ref: cloudRef },
      { ref: localRef },
      { ref: { keyId: 'local-service', modelId: 'svc-chat' } },
      { ref: { keyId: 'google', modelId: 'gemini-4-neon' } },
      { ref: { keyId: 'local', modelId: 'missing-model' } },
    ];
    expect(filterLocalFallbacks(localProject, config, fallbacks).map((entry) => entry.ref)).toEqual(
      [localRef, { keyId: 'local-service', modelId: 'svc-chat' }],
    );
    expect(filterLocalFallbacks(offProject, config, fallbacks)).toEqual([...fallbacks]);
    expect(filterLocalFallbacks(undefined, config, fallbacks)).toEqual([...fallbacks]);
  });

  it('local-aware auto resolvers select only local models and return null when none exist', () => {
    expect(resolveDefaultNativeModelRef(config)).toEqual(cloudRef);
    expect(resolveDefaultNativeModelRef(config, { localOnly: true })).toEqual(localRef);
    expect(resolveSummaryModel(config, { localOnly: true })).toMatchObject({
      keyId: 'local',
      modelId: 'local-chat',
    });
    expect(resolveEmbeddingModel(config, { localOnly: true })).toMatchObject({
      keyId: 'local',
      modelId: 'local-embed',
    });
    expect(resolveRerankModel(config, { localOnly: true })).toMatchObject({
      keyId: 'local',
      modelId: 'local-rerank',
    });
    const cloudOnly: ModelConfig = { keys: [cloud] } as ModelConfig;
    expect(resolveSummaryModel(cloudOnly, { localOnly: true })).toBeNull();
    expect(resolveEmbeddingModel(cloudOnly, { localOnly: true })).toBeNull();
    expect(resolveRerankModel(cloudOnly, { localOnly: true })).toBeNull();
  });

  it('enhanced safety fallback skips cloud candidates in local-only mode', () => {
    const enhancedConfig = {
      keys: [cloud, local],
      enhancedGeneration: { qwen: { max: 1, temperature: 0.7 }, generators: [] },
    } as unknown as Pick<ModelConfig, 'keys' | 'enhancedGeneration'>;
    const ref = resolveEnhancedSafetyFallbackModelRef(cloudRef, enhancedConfig, 'r18', {
      localOnly: true,
    });
    expect(ref?.keyId).not.toBe('cloud');
  });
});

describe('optional decision runner local-only gate', () => {
  it.each([
    decisionKey,
    {
      ...decisionKey,
      id: 'decision-loopback-missing',
      baseUrl: 'https://other-decision.example/v1',
    },
  ])('returns local-only-blocked for non-local decision key %#', async (key) => {
    const fetchImpl = vi.fn(async () => {
      throw new Error('network must not be called');
    });
    const runner = createOptionalDecisionRunner({
      readModelConfig: () => ({
        keys: [{ ...key, decision: { backend: 'semif', executable: 'synthetic-semif' } }],
        decisionRouting: { defaultModel: { keyId: key.id, modelId: key.models[0]?.id } },
      }),
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const outcome = await runner({
      stage: 'lintClassify',
      projectPath: localProject,
      input: [{ id: 'x', text: 'fixture' }] as never,
      questions: [],
    });
    expect(outcome).toEqual({ status: 'fallback', reason: 'local-only-blocked' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('allows a localService decision key and preserves baseline when switch is off', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error('network must not be called');
    });
    const localRunner = createOptionalDecisionRunner({
      readModelConfig: () => ({
        keys: [decisionLocal],
        decisionRouting: { defaultModel: { keyId: 'decision-local', modelId: 'judge-local' } },
      }),
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const localOutcome = await localRunner({
      stage: 'lintClassify',
      projectPath: localProject,
      input: [{ id: 'x', text: 'fixture' }] as never,
      questions: [],
    });
    expect(localOutcome).not.toEqual({ status: 'fallback', reason: 'local-only-blocked' });
    const offRunner = createOptionalDecisionRunner({
      readModelConfig: () => ({
        keys: [decisionKey],
        decisionRouting: { defaultModel: { keyId: 'decision-cloud', modelId: 'judge' } },
      }),
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const offOutcome = await offRunner({
      stage: 'lintClassify',
      projectPath: offProject,
      input: [{ id: 'x', text: 'fixture' }] as never,
      questions: [],
    });
    expect(offOutcome).not.toEqual({ status: 'fallback', reason: 'local-only-blocked' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
