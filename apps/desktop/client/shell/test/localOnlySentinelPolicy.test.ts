import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApiKeyEntry, ModelConfig, ModelRef } from '@closure/shared-contracts';

const state = vi.hoisted(() => ({ config: { keys: [] } as unknown as ModelConfig }));

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
  safeStorage: {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptString: (value: string) => Buffer.from(value, 'utf8'),
    decryptString: (value: Buffer) => value.toString('utf8'),
  },
  app: { getPath: () => `${process.cwd()}/test-tmp-user-data-local-only-sentinel` },
}));
vi.mock('@closure/shell-core/config/modelConfigReaders', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@closure/shell-core/config/modelConfigReaders')>()),
  readModelConfigFromDisk: () => state.config,
}));

import { createEmptyProjectDocument } from '@closure/storage-engine/sync/projectMigrations';
import { saveProject } from '@closure/storage-engine/sync/localProjectRepository';
import {
  LocalOnlyModelBlockedError,
  resolveModelForProject,
} from '@closure/pi-runtime-host/runtime/modelGateway/localOnlyPolicy';
import {
  nativeInputForProject,
  resolveNativeModelRefForProject,
  resolveUnifiedLocalOnlyTarget,
} from '@closure/pi-runtime-host/runtime/modelGateway/localOnlyAdapters';
import { ModelResolutionError, resolveModel } from '@closure/pi-runtime-host/runtime/modelGateway/modelResolution';
import type { UnifiedSlotOneShotParams } from '@closure/pi-runtime-host/runtime/piDurable/slotOneShotSupport';

const root = mkdtempSync(join(tmpdir(), 'closure-local-only-sentinel-'));

function projectWith(localModelOnly: boolean): string {
  const dir = mkdtempSync(join(root, 'project-'));
  mkdirSync(dir, { recursive: true });
  const document = createEmptyProjectDocument('Local only sentinel fixture');
  (document as unknown as Record<string, unknown>).creative_preferences = { localModelOnly };
  saveProject(dir, document);
  return dir;
}

const localProject = projectWith(true);
const offProject = projectWith(false);

const cloud = {
  id: 'cloud',
  name: 'Cloud',
  protocol: 'openai-compatible',
  baseUrl: 'https://api.cloud.example/v1',
  apiKey: 'sk-cloud-secret',
  models: [{ id: 'cloud-chat', alias: 'Cloud chat', capability: 'text', enabled: true }],
} as ApiKeyEntry;

// Embedding listed first: a capability-blind auto-pick would choose it.
const local = {
  id: 'local',
  name: 'Local loopback',
  protocol: 'openai-compatible',
  baseUrl: 'http://127.0.0.1:11434/v1',
  apiKey: '',
  models: [
    { id: 'local-embed', alias: 'Local embed', capability: 'embedding', enabled: true },
    { id: 'local-image', alias: 'Local image', capability: 'image', enabled: true },
    { id: 'local-chat', alias: 'Local chat', capability: 'text', enabled: true },
  ],
} as ApiKeyEntry;

const keylessService = {
  id: 'svc',
  name: 'Keyless local service',
  protocol: 'anthropic-compatible',
  baseUrl: 'https://lan-gateway.example/v1',
  apiKey: '',
  localService: true,
  models: [{ id: 'svc-chat', alias: 'Service chat', capability: 'text', enabled: true }],
} as ApiKeyEntry;

const config = { keys: [cloud, local, keylessService] } as ModelConfig;
const autoRef: ModelRef = { keyId: 'default', modelId: 'default' };

function blocked(run: () => unknown): LocalOnlyModelBlockedError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(LocalOnlyModelBlockedError);
    return error as LocalOnlyModelBlockedError;
  }
  throw new Error('expected LocalOnlyModelBlockedError');
}

beforeEach(() => {
  state.config = config;
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('local-only sentinel resolution', () => {
  it('auto-picks a text model for text slots and the named capability for non-text slots', () => {
    const opts = { projectPath: localProject, config };
    expect(resolveModelForProject(autoRef, opts)).toMatchObject({ modelId: 'local-chat' });
    expect(resolveModelForProject({ keyId: 'local', modelId: 'default' }, opts)).toMatchObject({
      keyId: 'local',
      modelId: 'local-chat',
    });
    expect(resolveModelForProject(autoRef, { ...opts, slot: 'image' })).toMatchObject({
      modelId: 'local-image',
    });
    expect(resolveModelForProject(autoRef, { ...opts, slot: 'embedding' })).toMatchObject({
      modelId: 'local-embed',
    });
  });

  it('reports a key violation for an explicit cloud key with a default model', () => {
    const error = blocked(() =>
      resolveModelForProject(
        { keyId: 'cloud', modelId: 'default' },
        { projectPath: localProject, config },
      ),
    );
    expect(error.reason).toBe('endpoint-not-loopback');
    expect(error.violations[0]).toMatchObject({ keyId: 'cloud' });
  });

  it('rejects a default key paired with a cloud-only model instead of swapping models', () => {
    const error = blocked(() =>
      resolveModelForProject(
        { keyId: 'default', modelId: 'cloud-chat' },
        { projectPath: localProject, config },
      ),
    );
    expect(error.violations[0]).toMatchObject({ keyId: 'cloud', modelId: 'cloud-chat' });
    expect(
      resolveModelForProject(
        { keyId: '', modelId: 'svc-chat' },
        { projectPath: localProject, config },
      ),
    ).toMatchObject({ keyId: 'svc', modelId: 'svc-chat' });
    expect(
      blocked(() =>
        resolveModelForProject(
          { keyId: 'default', modelId: 'ghost' },
          { projectPath: localProject, config },
        ),
      ).reason,
    ).toBe('model-not-found');
  });

  it('refuses text auto-pick when local keys only expose non-text models', () => {
    const nonText = {
      keys: [cloud, { ...local, models: local.models.filter((m) => m.capability !== 'text') }],
    } as ModelConfig;
    expect(
      blocked(() => resolveModelForProject(autoRef, { projectPath: localProject, config: nonText }))
        .reason,
    ).toBe('no-local-model');
  });
});

describe('native ref rewriting under local-only', () => {
  it('rewrites missing and sentinel refs to a concrete local target', () => {
    expect(resolveNativeModelRefForProject(undefined, localProject)).toEqual({
      keyId: 'local',
      modelId: 'local-chat',
    });
    expect(
      resolveNativeModelRefForProject({ keyId: 'default', modelId: '' }, localProject),
    ).toEqual({ keyId: 'local', modelId: 'local-chat' });
    expect(resolveNativeModelRefForProject(autoRef, offProject)).toEqual(autoRef);
  });

  it('nativeInputForProject replaces sentinel modelRef and still blocks concrete cloud refs', () => {
    const rewritten = nativeInputForProject(
      { projectPath: localProject, modelRef: autoRef },
      'native-turn',
    );
    expect(rewritten.modelRef).toEqual({ keyId: 'local', modelId: 'local-chat' });
    const bare: { projectPath: string; modelRef?: ModelRef } = { projectPath: localProject };
    const missing = nativeInputForProject(bare, 'native-turn');
    expect(missing.modelRef).toBeUndefined();
    expect(() =>
      nativeInputForProject(
        { projectPath: localProject, modelRef: { keyId: 'cloud', modelId: 'cloud-chat' } },
        'native-turn',
      ),
    ).toThrow(LocalOnlyModelBlockedError);
  });

  it('resolveUnifiedLocalOnlyTarget no longer masks unexpected exceptions', () => {
    const params = {
      projectPath: localProject,
      explicitRef: { keyId: 'local', modelId: 'local-chat' },
    } as UnifiedSlotOneShotParams;
    const boom = () => {
      throw new TypeError('unexpected resolver bug');
    };
    expect(() => resolveUnifiedLocalOnlyTarget(params, config, undefined, boom)).toThrow(TypeError);
    const configError = () => {
      throw new ModelResolutionError('missing baseUrl');
    };
    expect(() => resolveUnifiedLocalOnlyTarget(params, config, undefined, configError)).toThrow(
      LocalOnlyModelBlockedError,
    );
  });
});

describe('keyless localService resolution', () => {
  it('waives the apiKey only for localService or loopback HTTP keys', () => {
    expect(resolveModel({ keyId: 'svc', modelId: 'svc-chat' }, config)).toMatchObject({
      keyId: 'svc',
      apiKey: '',
    });
    expect(resolveModel({ keyId: 'local', modelId: 'local-chat' }, config)).toMatchObject({
      keyId: 'local',
    });
    const unmarked = { keys: [{ ...keylessService, localService: undefined }] } as ModelConfig;
    expect(() => resolveModel({ keyId: 'svc', modelId: 'svc-chat' }, unmarked)).toThrow(
      ModelResolutionError,
    );
  });
});
