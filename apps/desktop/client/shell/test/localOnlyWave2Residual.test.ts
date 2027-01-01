import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApiKeyEntry, ModelConfig, ResolvedModel } from '@closure/shared-contracts';

const state = vi.hoisted(() => ({
  config: { keys: [] } as unknown as ModelConfig,
  localOnlyPaths: new Set<string>(),
  resolveRerankModel: vi.fn(),
  publishedOwner: undefined as
    | { provider: { descriptor: { mode?: string; modelRef?: { keyId: string } } } }
    | undefined,
}));

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
  safeStorage: {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptString: (value: string) => Buffer.from(value, 'utf8'),
    decryptString: (value: Buffer) => value.toString('utf8'),
  },
  app: { getPath: () => `${process.cwd()}/test-tmp-user-data-local-only-wave2` },
}));
vi.mock('@closure/shell-core/config/modelConfigReaders', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@closure/shell-core/config/modelConfigReaders')>()),
  readModelConfigFromDisk: () => state.config,
}));
vi.mock('@closure/storage-engine/sync/projectLocalOnlyPolicy', () => ({
  isProjectLocalOnly: (path: string | undefined) => !!path && state.localOnlyPaths.has(path),
  isProjectIdLocalOnly: (id: string | undefined) => !!id && state.localOnlyPaths.has(id),
}));
vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (importOriginal) => {
  const { mirrorModelMock } = await import('./piDurable/fixtures/mockModelPort');
  return mirrorModelMock(importOriginal, () => ({
    resolveRerankModel: state.resolveRerankModel,
  }));
});
vi.mock('../main/db/vectorIntegration', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  publishedVectorIntegrationOwner: () => state.publishedOwner,
}));

import {
  activeEmbeddingAllowed,
  assertEmbeddingLoadAllowed,
  embeddingAllowedForProject,
  localOnlyVectorIds,
} from '@closure/pi-runtime-host/model/embeddingLocalOnlyGuard';
import { resolveConfiguredImageTargetStrict } from '@closure/media-research/imageStudio/visualPipelineExecutionHelpers';
import {
  LocalOnlyModelBlockedError,
  ModelResolutionError,
} from '@closure/pi-runtime-host/runtime/modelGateway/localOnlyPolicy';
import {
  createDefaultTavernDecisionRunner,
  selectTavernNovelizeModelRef,
} from '@closure/creative-domains/runtime/tavernCompat/store/novelizerModelBridge';
import { isAsrCapableApiKey } from '@closure/media-research/research/media/asrTranscribe';
import { rerankCandidates } from '../main/db/closureRerank';

const LOCAL_PROJECT = 'C:/projects/local-only';

const cloudEmbed = {
  id: 'cloud-embed',
  name: 'Cloud embed',
  protocol: 'openai-compatible',
  baseUrl: 'https://api.cloud.example/v1',
  apiKey: 'sk-cloud',
  models: [{ id: 'embed-cloud', alias: 'Cloud', capability: 'embedding', enabled: true }],
} as ApiKeyEntry;
const lanEmbed = {
  id: 'lan-embed',
  name: 'LAN embed service',
  protocol: 'openai-compatible',
  baseUrl: 'https://embed.lan.example/v1',
  apiKey: '',
  localService: true,
  models: [{ id: 'embed-lan', alias: 'LAN', capability: 'embedding', enabled: true }],
} as ApiKeyEntry;
const loopbackEmbed = {
  ...cloudEmbed,
  id: 'loop-embed',
  baseUrl: 'http://127.0.0.1:8080/v1',
  apiKey: '',
} as ApiKeyEntry;

const remoteDescriptor = (keyId: string) => ({
  mode: 'remote',
  modelRef: { keyId, modelId: 'm' },
});

beforeEach(() => {
  state.config = { keys: [cloudEmbed, lanEmbed, loopbackEmbed] } as ModelConfig;
  state.localOnlyPaths = new Set([LOCAL_PROJECT]);
  state.resolveRerankModel.mockReset();
  state.publishedOwner = undefined;
});
afterEach(() => vi.clearAllMocks());

describe('local-only embedding guard admits local HTTP keys and blocks cloud', () => {
  it('load admission follows the key, not the remote/local backend label', () => {
    expect(() => assertEmbeddingLoadAllowed({ keyId: 'lan-embed' }, LOCAL_PROJECT)).not.toThrow();
    expect(() => assertEmbeddingLoadAllowed({ keyId: 'loop-embed' }, LOCAL_PROJECT)).not.toThrow();
    expect(() => assertEmbeddingLoadAllowed({ keyId: 'cloud-embed' }, LOCAL_PROJECT)).toThrow(
      expect.objectContaining({ code: 'local-only-model-blocked' }),
    );
    expect(() => assertEmbeddingLoadAllowed({ keyId: 'cloud-embed' }, undefined)).not.toThrow();
    expect(() => assertEmbeddingLoadAllowed(null, undefined)).toThrow(
      expect.objectContaining({ code: 'no-embedding-model' }),
    );
  });

  it('an already-active cloud owner cannot short-circuit a local-only load', () => {
    const owner = (keyId: string) => ({ provider: { descriptor: remoteDescriptor(keyId) } });
    expect(() => activeEmbeddingAllowed(owner('cloud-embed'), LOCAL_PROJECT)).toThrow(
      /local-only-model-blocked/,
    );
    expect(activeEmbeddingAllowed(owner('lan-embed'), LOCAL_PROJECT)).toBe(true);
    expect(activeEmbeddingAllowed({ provider: { descriptor: {} } }, LOCAL_PROJECT)).toBe(true);
    expect(activeEmbeddingAllowed(owner('cloud-embed'), undefined)).toBe(true);
  });

  it('published vector owners are gated per project id', () => {
    expect(embeddingAllowedForProject(LOCAL_PROJECT, remoteDescriptor('cloud-embed'))).toBe(false);
    expect(embeddingAllowedForProject(LOCAL_PROJECT, remoteDescriptor('loop-embed'))).toBe(true);
    expect(embeddingAllowedForProject('other', remoteDescriptor('cloud-embed'))).toBe(true);
  });
});

describe('local-only rerank resolves configured local HTTP rerank models', () => {
  const hits = [
    { bodyText: 'alpha body', name: 'a' },
    { bodyText: 'beta body', name: 'b' },
  ];
  const localRerank = {
    keyId: 'loop-rerank',
    modelId: 'rerank-local',
    protocol: 'openai-compatible',
    baseUrl: 'http://127.0.0.1:8081/v1',
    apiKey: '',
    capability: 'rerank',
  } as ResolvedModel;

  it('asks the resolver for a local-only target and dispatches to it', async () => {
    state.resolveRerankModel.mockReturnValue(localRerank);
    const rerank = vi.fn(async (_model: ResolvedModel, _q: string, docs: string[]) =>
      docs.map((_doc, index) => index),
    );
    const out = await rerankCandidates('query', hits, 2, { projectPath: LOCAL_PROJECT, rerank });
    expect(state.resolveRerankModel).toHaveBeenCalledWith(undefined, { localOnly: true });
    expect(rerank).toHaveBeenCalledTimes(1);
    expect(rerank.mock.calls[0]?.[0]).toMatchObject({ keyId: 'loop-rerank' });
    expect(out).toHaveLength(2);
  });

  it('never calls a local-only-unaware injected resolver under local-only', async () => {
    const resolveModel = vi.fn(() => localRerank);
    const rerank = vi.fn();
    const out = await rerankCandidates('query', hits, 2, {
      projectPath: LOCAL_PROJECT,
      resolveModel,
      rerank,
    });
    expect(resolveModel).not.toHaveBeenCalled();
    expect(rerank).not.toHaveBeenCalled();
    expect(out).toEqual(hits);
  });
});

describe('tavern novelizer and decision runner (B4 + local-only)', () => {
  const vertex = {
    id: 'vertex',
    name: 'Vertex',
    protocol: 'google-vertex',
    google: {
      channel: 'vertex',
      identity: 'fixture@example.invalid',
      project: 'fixture-project',
      location: 'us-central1',
      credentialRef: 'google-selected:00000000-0000-4000-8000-000000000000',
    },
    models: [{ id: 'gemini-pro', alias: 'Gemini', capability: 'text', enabled: true }],
  } as unknown as ApiKeyEntry;
  const keylessService = {
    id: 'svc',
    name: 'Keyless local service',
    protocol: 'openai-compatible',
    baseUrl: 'https://lan.example/v1',
    apiKey: '',
    localService: true,
    models: [{ id: 'svc-chat', alias: 'Svc', capability: 'text', enabled: true }],
  } as ApiKeyEntry;

  it('admits Vertex credentialRef keys and keyless localService keys', () => {
    expect(selectTavernNovelizeModelRef({ keys: [vertex] } as ModelConfig)).toEqual({
      keyId: 'vertex',
      modelId: 'gemini-pro',
    });
    expect(selectTavernNovelizeModelRef({ keys: [keylessService] } as ModelConfig)).toEqual({
      keyId: 'svc',
      modelId: 'svc-chat',
    });
  });

  it('blocks a hosted cloud decision key for local-only projects but keeps a localService one', () => {
    const hosted = (id: string, extra: Partial<ApiKeyEntry> = {}) =>
      ({
        id,
        name: id,
        protocol: 'openai-compatible',
        apiKey: 'sk-decision',
        providerTag: 'unmoderated',
        decision: { backend: 'openrouter-decisions', endpoint: 'https://decision.example/v1' },
        models: [{ id: 'judge', alias: 'Judge', capability: 'decision', enabled: true }],
        ...extra,
      }) as unknown as ApiKeyEntry;
    const build = (keys: ApiKeyEntry[], projectPath?: string) =>
      createDefaultTavernDecisionRunner({
        readConfig: () => ({ keys }) as ModelConfig,
        localResolver: undefined,
        ...(projectPath ? { projectPath } : {}),
      });
    expect(build([hosted('cloud-judge')])).toBeDefined();
    expect(build([hosted('cloud-judge')], LOCAL_PROJECT)).toBeUndefined();
    expect(build([hosted('lan-judge', { localService: true })], LOCAL_PROJECT)).toBeDefined();
  });
});

describe('ASR key admission', () => {
  it('requires an enabled Gemini model on Google keys and admits keyless local whisper', () => {
    const google = {
      id: 'g',
      name: 'Google',
      protocol: 'google-generative-ai',
      apiKey: 'AIza-test',
      models: [{ id: 'imagen-x', alias: 'Imagen', capability: 'image', enabled: true }],
    } as ApiKeyEntry;
    expect(isAsrCapableApiKey(google)).toBe(false);
    const localWhisper = {
      id: 'w',
      name: 'Local whisper',
      protocol: 'openai-compatible',
      baseUrl: 'http://127.0.0.1:9000/v1',
      apiKey: '',
      models: [{ id: 'whisper-large', alias: 'Whisper', capability: 'text', enabled: true }],
    } as ApiKeyEntry;
    expect(isAsrCapableApiKey(localWhisper)).toBe(true);
    expect(isAsrCapableApiKey({ ...localWhisper, baseUrl: 'https://api.openai.com/v1' })).toBe(
      false,
    );
  });
});

describe('localOnlyVectorIds explicit FTS degrade', () => {
  it('records a fallback diagnostic and returns empty ids for cloud owners under local-only', async () => {
    state.publishedOwner = { provider: { descriptor: remoteDescriptor('cloud-embed') } };
    const fallbacks: string[] = [];
    expect(await localOnlyVectorIds(true, ['e1', 'e2'], fallbacks)).toEqual([]);
    expect(fallbacks).toEqual(['local-only-cloud-embedding:fts-only']);

    const nonLocalFallbacks: string[] = [];
    expect(await localOnlyVectorIds(false, ['e1'], nonLocalFallbacks)).toEqual(['e1']);
    expect(nonLocalFallbacks).toEqual([]);

    state.publishedOwner = { provider: { descriptor: remoteDescriptor('lan-embed') } };
    const localHttpFallbacks: string[] = [];
    expect(await localOnlyVectorIds(true, ['e1'], localHttpFallbacks)).toEqual(['e1']);
    expect(localHttpFallbacks).toEqual([]);
  });
});

describe('resolveConfiguredImageTargetStrict error handling', () => {
  const imageKey = (id: string, baseUrl: string, apiKey: string): ApiKeyEntry =>
    ({
      id,
      name: id,
      protocol: 'openai-compatible',
      baseUrl,
      apiKey,
      models: [{ id: `${id}-img`, alias: id, capability: 'image', enabled: true }],
    }) as ApiKeyEntry;

  it('skips ModelResolutionError, surfaces LocalOnlyModelBlockedError, and propagates unexpected errors', () => {
    const cloudImg = imageKey('cloud-img', 'https://api.cloud.example/v1', 'sk-cloud');
    const localImg = imageKey('local-img', 'http://127.0.0.1:8188/v1', '');
    const cfg = { keys: [cloudImg, localImg] } as ModelConfig;

    // ModelResolutionError on the first candidate is skipped so the local candidate still admits.
    const picked = resolveConfiguredImageTargetStrict('custom_compatible', cfg, (ref) => {
      if (ref.keyId === 'cloud-img') throw new ModelResolutionError('incomplete key');
      return {
        keyId: localImg.id,
        modelId: 'local-img-img',
        protocol: 'openai-compatible',
        baseUrl: localImg.baseUrl!,
        apiKey: '',
        capability: 'image',
      } as ResolvedModel;
    });
    expect(picked?.resolved.keyId).toBe('local-img');

    // Unexpected resolver bugs propagate instead of being swallowed.
    expect(() =>
      resolveConfiguredImageTargetStrict('custom_compatible', cfg, () => {
        throw new TypeError('unexpected image resolver bug');
      }),
    ).toThrow(TypeError);

    // Local-only blocks surface when no local candidate admits.
    expect(() =>
      resolveConfiguredImageTargetStrict(
        'custom_compatible',
        { keys: [cloudImg] } as ModelConfig,
        () => {
          throw new Error('should not dispatch');
        },
        LOCAL_PROJECT,
      ),
    ).toThrow(LocalOnlyModelBlockedError);
  });
});
