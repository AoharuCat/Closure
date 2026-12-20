import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ModelConfig, ResolvedModel } from '@closure/shared-contracts';

const mocks = vi.hoisted(() => ({
  generateImage: vi.fn(),
  generateEmbeddings: vi.fn(),
  rerank: vi.fn(),
  resolveModel: vi.fn(),
  resolveEmbeddingModel: vi.fn(),
  readConfig: vi.fn(),
  getProjectById: vi.fn(),
}));

vi.mock('electron', () => ({
  app: { getPath: () => path.join(os.tmpdir(), 'closure-localonly-test') },
  BrowserWindow: { getAllWindows: () => [] },
  dialog: {},
  shell: {},
  safeStorage: { isEncryptionAvailable: () => false },
  ipcMain: { handle: vi.fn(), removeHandler: vi.fn() },
}));
vi.mock('@closure/model-protocols', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@closure/model-protocols')>();
  return {
    ...actual,
    generateImage: mocks.generateImage,
    generateEmbeddings: mocks.generateEmbeddings,
    rerank: mocks.rerank,
  };
});
vi.mock('../main/ipc/configIpc', () => ({ readModelConfigFromDisk: mocks.readConfig }));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveModel: mocks.resolveModel,
  resolveEmbeddingModel: mocks.resolveEmbeddingModel,
}));
vi.mock('../main/db/projectRepository', () => ({ getProjectById: mocks.getProjectById }));

import { rerankCandidates } from '../main/db/closureRerank';
import { resolveProductionThreeWayEmbedder } from '../main/graphRag/threeWayProductionBridge';
import { prepareImageOperationTarget } from '../main/imageStudio/imageOperationTarget';
import { resolveConfiguredImageTargetStrict } from '../main/imageStudio/visualPipelineExecutionHelpers';
import { createRemoteEmbeddingProvider } from '../main/model/remoteEmbeddingProvider';
import { saveProject } from '../main/sync/localProjectRepository';
import { createEmptyProjectDocument } from '../main/sync/projectMigrations';

const dirs: string[] = [];
function project(localOnly: boolean): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'closure-localonly-'));
  dirs.push(dir);
  const document = createEmptyProjectDocument('Local-only policy');
  (document as unknown as Record<string, unknown>).creative_preferences = {
    localModelOnly: localOnly,
  };
  saveProject(dir, document);
  return dir;
}

function config(keyId: string, baseUrl: string, modelId: string): ModelConfig {
  return {
    keys: [
      {
        id: keyId,
        name: keyId,
        protocol: 'openai-compatible',
        apiKey: 'sk-test',
        baseUrl,
        models: [{ id: modelId, alias: modelId, capability: 'image', enabled: true }],
      },
    ],
  } as unknown as ModelConfig;
}

const cloudConfig = () => config('cloud-key', 'https://api.example.test/v1', 'gpt-image-cloud');
const localConfig = () => config('local-key', 'http://127.0.0.1:11434/v1', 'gpt-image-local');

function embeddingModel(baseUrl: string): ResolvedModel {
  return {
    keyId: 'embed-key',
    modelId: 'embed-model',
    protocol: 'openai-compatible',
    baseUrl,
    apiKey: 'sk-test',
    capability: 'embedding',
  } as ResolvedModel;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.resolveModel.mockImplementation((ref: { modelId: string }) => ({
    keyId: 'cloud-key',
    modelId: ref.modelId,
    protocol: 'openai-compatible',
    baseUrl: 'https://api.example.test/v1',
    apiKey: 'sk-test',
    capability: 'image',
  }));
  mocks.generateEmbeddings.mockResolvedValue({ embeddings: [[1, 2, 3]] });
});

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('local-only direct protocol faces', () => {
  it('Image Studio rejects a cloud target before resolution in a local-only project and keeps local targets working', async () => {
    const dir = project(true);
    const cloud = { keyId: 'cloud-key', modelId: 'gpt-image-cloud' };
    mocks.readConfig.mockReturnValue(cloudConfig());
    expect(() => prepareImageOperationTarget(cloud, dir)).toThrowError(/local-only-model-blocked/);
    expect(mocks.resolveModel).not.toHaveBeenCalled();
    expect(mocks.generateImage).not.toHaveBeenCalled();

    mocks.readConfig.mockReturnValue(localConfig());
    mocks.resolveModel.mockReturnValue({
      keyId: 'local-key',
      modelId: 'gpt-image-local',
      protocol: 'openai-compatible',
      baseUrl: 'http://127.0.0.1:11434/v1',
      apiKey: 'sk-test',
      capability: 'image',
    });
    const target = prepareImageOperationTarget(
      { keyId: 'local-key', modelId: 'gpt-image-local' },
      dir,
    );
    expect(target.target).toMatchObject({ connectionId: 'local-key', modelId: 'gpt-image-local' });
    expect(mocks.generateImage).not.toHaveBeenCalled();
  });

  it('visual pipeline strict target resolution blocks cloud models in local-only projects and admits local ones', () => {
    const dir = project(true);
    const resolve = vi.fn((ref: { keyId: string; modelId: string }) => ({
      keyId: ref.keyId,
      modelId: ref.modelId,
      protocol: 'openai-compatible' as const,
      baseUrl: 'http://127.0.0.1:11434/v1',
      apiKey: 'sk-test',
      capability: 'image' as const,
    }));
    expect(() =>
      resolveConfiguredImageTargetStrict('openai_gpt_image_1_5', cloudConfig(), resolve, dir),
    ).toThrow(/local-only-model-blocked/);
    expect(resolve).not.toHaveBeenCalled();
    const selected = resolveConfiguredImageTargetStrict(
      'openai_gpt_image_1_5',
      localConfig(),
      resolve,
      dir,
    );
    expect(selected?.resolved.modelId).toBe('gpt-image-local');
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(mocks.generateImage).not.toHaveBeenCalled();
  });

  it('remote embedding provider makes zero protocol calls in a local-only project', async () => {
    const local = project(true);
    const normal = project(false);
    mocks.getProjectById.mockImplementation((id: string) =>
      id === 'local-only-proj'
        ? { path: local }
        : id === 'normal-proj'
          ? { path: normal }
          : undefined,
    );
    const provider = createRemoteEmbeddingProvider({
      model: embeddingModel('https://embed.example.test/v1'),
      selectionRevision: 'rev-1',
      dimension: 3,
      assertCurrent: () => undefined,
    });
    const ctx = (projectId: string) => ({
      projectId,
      requestId: 'req-1',
      logicalQueryId: 'query-1',
      indexGeneration: 'gen-1',
      selectionRevision: 'rev-1',
      priority: 'foreground' as const,
    });
    const inputs = [{ kind: 'query' as const, text: 'hello' }];
    await expect(provider.embed(ctx('local-only-proj'), inputs)).rejects.toMatchObject({
      code: 'local-only-model-blocked',
    });
    expect(mocks.generateEmbeddings).not.toHaveBeenCalled();
    await expect(provider.embed(ctx('normal-proj'), inputs)).resolves.toMatchObject({
      vectors: [[1, 2, 3]],
    });
    expect(mocks.generateEmbeddings).toHaveBeenCalledTimes(1);
  });

  it('graphRag production fallback asks for local-only resolution and never calls remote embeddings', async () => {
    const local = project(true);
    mocks.getProjectById.mockImplementation((id: string) =>
      id === 'local-only-proj' ? { path: local } : undefined,
    );
    mocks.resolveEmbeddingModel.mockReturnValue(null);
    const embedder = await resolveProductionThreeWayEmbedder('local-only-proj');
    expect(embedder).toBeNull();
    expect(mocks.resolveEmbeddingModel).toHaveBeenCalledWith(undefined, { localOnly: true });
    expect(mocks.generateEmbeddings).not.toHaveBeenCalled();
  });

  it('remote rerank is never resolved or invoked for a local-only project and normal remote rerank still works', async () => {
    const local = project(true);
    const normal = project(false);
    const resolve = vi.fn(() => ({
      keyId: 'k',
      modelId: 'rerank-stub',
      protocol: 'openai-compatible' as const,
      baseUrl: 'https://rerank.example.test/v1',
      apiKey: 'sk-test',
      capability: 'rerank' as const,
    }));
    const rerank = vi.fn(async (_model: unknown, _query: unknown, docs: unknown[]) =>
      docs.map((_doc, index) => (index === 0 ? 0.2 : 0.9)),
    );
    const hits = [
      { id: 'A', bodyText: 'alpha' },
      { id: 'B', bodyText: 'beta' },
    ];
    const blocked = await rerankCandidates('q', hits, 2, {
      projectPath: local,
      localOnly: false,
      resolveModel: resolve,
      rerank,
    });
    expect(blocked.map((hit) => hit.id)).toEqual(['A', 'B']);
    expect(resolve).not.toHaveBeenCalled();
    expect(rerank).not.toHaveBeenCalled();
    expect(mocks.rerank).not.toHaveBeenCalled();

    const allowed = await rerankCandidates('q', hits, 2, {
      projectPath: normal,
      resolveModel: resolve,
      rerank,
    });
    expect(allowed.map((hit) => hit.id)).toEqual(['B', 'A']);
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(rerank).toHaveBeenCalledTimes(1);
    expect(mocks.rerank).not.toHaveBeenCalled();
  });
});
