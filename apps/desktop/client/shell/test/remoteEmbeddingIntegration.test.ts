import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import type { ResolvedModel } from '@closure/shared-contracts';
import { projectDocumentSchema } from '@closure/shared-contracts';
import { setGenerationUsageSink, type GenerationCallRecord } from '@closure/model-protocols';
import { saveProject } from '../main/sync';
import {
  createRemoteEmbeddingProvider,
  normalizeRemoteEmbeddingDescriptor,
} from '@closure/pi-runtime-host/model/remoteEmbeddingProvider';
import { RetrievalQuerySession } from '@closure/storage-engine/db/retrievalQuerySession';
import { createLocalResources } from '@closure/shell-core/core/localResources';
import type { EmbeddingRequestContext } from '@closure/pi-runtime-host/model/localEmbedding/types';

const { directory, isolatedHome } = vi.hoisted(() => {
  const fs = require('node:fs') as typeof import('node:fs');
  const os = require('node:os') as typeof import('node:os');
  const p = require('node:path') as typeof import('node:path');
  const dir =
    process.env.REMOTE_EVIDENCE ||
    fs.realpathSync.native(fs.mkdtempSync(p.join(os.tmpdir(), 'closure-remote-embed-')));
  const home = p.join(dir, 'home');
  fs.mkdirSync(home, { recursive: true });
  return { directory: dir, isolatedHome: home };
});
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return {
    ...actual,
    default: { ...actual, homedir: () => isolatedHome },
    homedir: () => isolatedHome,
  };
});
vi.mock('electron', () => import('./vectorIntegration.electron'));
const requests: Array<{ model: string; input: string[] }> = [];
const usage: GenerationCallRecord[] = [];
let server: Server;
let model: ResolvedModel;
let responseMode: 'valid' | 'dimension' | 'count' | 'zero' | 'overflow' | 'error' | 'no-usage' =
  'valid';
let duringResponse: (() => void) | undefined;
const context = (id = 'request', projectId = 'scope-a'): EmbeddingRequestContext => ({
  projectId,
  requestId: id,
  logicalQueryId: 'query',
  indexGeneration: 'generation',
  selectionRevision: 'remote-v1',
  priority: 'foreground',
});
const provider = (selected = model, revision = 'remote-v1', dimension = 1536, current = () => {}) =>
  createRemoteEmbeddingProvider({
    model: selected,
    selectionRevision: revision,
    dimension,
    assertCurrent: current,
  });
let vectors: typeof import('../main/db/vectorIntegration');
let db: ReturnType<typeof import('@closure/storage-engine/db')['getDb']>;
let closeDb: typeof import('@closure/storage-engine/db')['closeDb'];
let previousHome: string | undefined;
let previousUserProfile: string | undefined;
let registry: typeof import('@closure/storage-engine/db/projectRepository');
let assets: typeof import('@closure/storage-engine/db/assetRepository');
let writer: typeof import('../main/db/closureIndexer');
let a: string;
let b: string;
let revision = 'remote-v1';
async function install(selected = provider()) {
  const captured = revision;
  vectors.installVectorIntegration({
    directory: path.join(directory, 'lance'),
    provider: selected,
    selectionRevision: revision,
    resources: createLocalResources(),
    assertCurrent() {
      if (revision !== captured) throw new Error('test/selection-changed');
    },
    async unload() {},
  });
}
beforeAll(async () => {
  previousHome = process.env.HOME;
  previousUserProfile = process.env.USERPROFILE;
  process.env.HOME = isolatedHome;
  process.env.USERPROFILE = isolatedHome;
  const expectedHome = process.env.HOME || process.env.USERPROFILE || homedir();
  expect(path.resolve(homedir())).toBe(path.resolve(expectedHome));
  server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    expect(request.url).toBe('/v1/embeddings');
    const body = JSON.parse(Buffer.concat(chunks).toString()) as { model: string; input: string[] };
    requests.push(body);
    duringResponse?.();
    if (responseMode === 'error') {
      response.writeHead(400, { 'content-type': 'application/json' });
      response.end('{"error":{"message":"TEST explicit transport refusal"}}');
      return;
    }
    const count = responseMode === 'count' ? 0 : body.input.length;
    const rows = Array.from({ length: count }, (_, index) => ({
      index,
      embedding: Array.from({ length: responseMode === 'dimension' ? 768 : 1536 }, (_, i) =>
        responseMode === 'zero' ? 0 : i === 0 ? (responseMode === 'overflow' ? 1e100 : 2) : 0,
      ),
    }));
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(
      JSON.stringify({
        model: body.model,
        data: rows,
        ...(responseMode === 'no-usage' ? {} : { usage: { prompt_tokens: 7, total_tokens: 7 } }),
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('test/listener-address');
  model = {
    keyId: 'TEST-key',
    modelId: 'TEST-remote-1536',
    capability: 'embedding',
    protocol: 'openai-compatible',
    baseUrl: `http://127.0.0.1:${address.port}`,
    apiKey: 'TEST-secret',
    customHeaders: { 'x-test-secret': 'TEST-header-secret' },
  };
  setGenerationUsageSink((record) => {
    usage.push(record);
  });
  vectors = await import('../main/db/vectorIntegration');
  const dbMod = await import('@closure/storage-engine/db');
  db = dbMod.getDb();
  closeDb = dbMod.closeDb;
  registry = await import('@closure/storage-engine/db/projectRepository');
  const { allowPath } = await import('@closure/shell-core/core/pathGuard');
  allowPath(directory);
  assets = await import('@closure/storage-engine/db/assetRepository');
  writer = await import('../main/db/closureIndexer');
  for (const id of ['a', 'b']) {
    const project = path.join(directory, `作品${id}`);
    mkdirSync(project, { recursive: true });
    const baseDoc = projectDocumentSchema.parse({
      meta: {
        id: `work-${id}`,
        name: `作品${id}`,
        type: 'novel',
        version: 1,
        created_at: '2026-10-30T00:00:00.000Z',
        updated_at: '2026-10-30T00:00:00.000Z',
      },
      storyboard: { shots: [] },
    });
    saveProject(project, baseDoc);
    const registered = registry.ensureProject({
      name: id,
      type: 'novel',
      path: project,
      localFingerprint: project,
    }).projectId;
    baseDoc.meta.project_id = registered;
    saveProject(project, baseDoc);
    if (id === 'a') a = registered;
    else b = registered;
  }
  await install();
}, 30_000);
afterAll(async () => {
  duringResponse = undefined;
  await vectors?.closeVectorIntegration();
  closeDb?.();
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  if (previousUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = previousUserProfile;
  setGenerationUsageSink(undefined);
  if (server)
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  writeFileSync(path.join(directory, 'HTTP.json'), JSON.stringify({ requests, usage }, null, 2));
});

it('real HTTP 1536 passes actual writer CAS/readback and project-scoped Lance query', async () => {
  for (const [project, id] of [
    [a, 'asset-a'],
    [b, 'asset-b'],
  ]) {
    assets.upsertAsset({
      projectId: project!,
      assetId: id!,
      assetType: 'character',
      assetName: '原名 灯笼',
      relativePath: `assets/${id}.md`,
      summary: '原始正文 星港',
    });
    await writer.reindexAsset(project!, id!);
  }
  expect(requests[0]!.input).toEqual(['原名 灯笼\n原始正文 星港']);
  const idA = `asset:${a}:asset-a`,
    idB = `asset:${b}:asset-b`;
  const session = new RetrievalQuerySession();
  const found = await vectors.searchWriterVectors('灯笼查询', 'entry', [idA, idB], 5, {
    projectId: a,
    session,
  });
  expect(found.map((hit) => hit.entryId)).toEqual([idA]);
  const calls = requests.length;
  expect(
    await vectors.searchWriterVectors('灯笼查询', 'entry', [idA], 5, { projectId: a, session }),
  ).toHaveLength(1);
  expect(requests).toHaveLength(calls);
  expect(requests.at(-1)!.input).toEqual(['灯笼查询']);
  const rows = db.prepare('SELECT dim,content_hash FROM closure_entry').all() as Array<{
    dim: number;
    content_hash: string;
  }>;
  expect(rows).toHaveLength(2);
  expect(rows.every((row) => row.dim === 1536 && row.content_hash)).toBe(true);
  expect(usage).toHaveLength(3);
  expect(usage[0]).toMatchObject({ taskType: 'kb-index-embed', inputTokens: 7, totalTokens: 7 });
});
it('remote descriptor separates endpoint/ref/selection/dimension and contains no local artifacts or secrets', () => {
  const descriptor = provider().descriptor;
  expect(
    normalizeRemoteEmbeddingDescriptor(
      descriptor as Parameters<typeof normalizeRemoteEmbeddingDescriptor>[0],
    ),
  ).toEqual(descriptor);
  const encoded = JSON.stringify(descriptor);
  for (const value of [
    'TEST-secret',
    'TEST-header-secret',
    'nativePayload',
    'tokenizerHashes',
    'observedRuntime',
    'q8',
  ])
    expect(encoded).not.toContain(value);
  const variants = [
    provider({ ...model, keyId: 'other-key' }),
    provider({ ...model, baseUrl: model.baseUrl + '/other' }),
    provider(model, 'remote-v2'),
    provider(model, 'remote-v1', 1024),
  ];
  expect(variants.every((value) => value.descriptor.recipeId !== descriptor.recipeId)).toBe(true);
});
it('keeps document title and body byte-exact without Gemma prefixes; missing usage stays absent', async () => {
  responseMode = 'no-usage';
  const result = await provider().embed(context(), [
    { kind: 'document', title: ' 原title ', text: '\n原body\n' },
  ]);
  expect(requests.at(-1)!.input).toEqual([' 原title \n\n原body\n']);
  expect(result.vectors[0]![0]).toBe(2); // Remote output is not silently L2-normalized/truncated.
  expect(result).not.toHaveProperty('usage');
  expect(usage.at(-1)).not.toHaveProperty('inputTokens');
  expect(usage.at(-1)).not.toHaveProperty('totalTokens');
  responseMode = 'valid';
});
it('rejects wrong count/dimension/zero/float32 overflow and transport failures without fallback', async () => {
  for (const mode of ['count', 'dimension', 'zero', 'overflow', 'error'] as const) {
    responseMode = mode;
    const before = requests.length;
    await expect(provider().embed(context(), [{ kind: 'query', text: '拒绝' }])).rejects.toThrow();
    expect(requests).toHaveLength(before + 1); // 400 is nonretryable under the unchanged transport policy.
  }
  responseMode = 'valid';
});
it('rejects image/PDF and stale selection before HTTP; rejects selection mutation while HTTP is in flight', async () => {
  const selected = { ...model };
  const remote = provider(selected);
  const before = requests.length;
  await expect(
    remote.embed({ ...context(), selectionRevision: 'stale' }, [{ kind: 'query', text: 'q' }]),
  ).rejects.toThrow('selection-changed');
  for (const kind of ['image', 'pdf-page'] as const)
    await expect(
      remote.embed(context(), [
        {
          kind,
          width: 1,
          height: 1,
          rgb: new Uint8Array(3),
          source: { projectId: 'scope-a', assetId: 'i', sourceRevision: 's' },
        },
      ]),
    ).rejects.toThrow('text-only');
  expect(requests).toHaveLength(before);
  duringResponse = () => {
    selected.customHeaders = { 'x-test-secret': 'changed' };
  };
  try {
    await expect(remote.embed(context(), [{ kind: 'query', text: 'q' }])).rejects.toThrow(
      'selection-changed',
    );
  } finally {
    duringResponse = undefined;
  }
});
it('source race cannot publish stale HTTP vectors through the real writer', async () => {
  assets.upsertAsset({
    projectId: a,
    assetId: 'race',
    assetType: 'character',
    assetName: '旧源',
    relativePath: 'assets/race.md',
    summary: '旧正文',
  });
  duringResponse = () => assets.updateAsset(a, 'race', { summary: '新正文' });
  try {
    await expect(writer.reindexAsset(a, 'race')).rejects.toThrow('source-changed');
  } finally {
    duringResponse = undefined;
  }
  expect(
    db.prepare('SELECT content_hash FROM closure_entry WHERE entry_id=?').get(`asset:${a}:race`),
  ).toBeUndefined();
});
it('selection race cannot publish or reuse another remote space', async () => {
  assets.upsertAsset({
    projectId: a,
    assetId: 'selection-race',
    assetType: 'character',
    assetName: '换选择',
    relativePath: 'assets/s.md',
  });
  duringResponse = () => {
    revision = 'remote-v2';
  };
  try {
    await expect(writer.reindexAsset(a, 'selection-race')).rejects.toThrow('selection-changed');
  } finally {
    duringResponse = undefined;
    revision = 'remote-v1';
  }
  expect(
    db
      .prepare('SELECT content_hash FROM closure_entry WHERE entry_id=?')
      .get(`asset:${a}:selection-race`),
  ).toBeUndefined();
  await vectors.closeVectorIntegration();
  revision = 'remote-v2';
  await install(provider(model, revision));
  expect(
    await vectors.searchWriterVectors('灯笼', 'entry', [`asset:${a}:asset-a`], 5, { projectId: a }),
  ).toEqual([]);
});
