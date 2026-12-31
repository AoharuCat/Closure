import {
  imageTestRoot,
  imageTestInput,
  imageTestSharpEntry,
  closeImageTestRoot,
} from './imageProducerFixtures';
import { assetCardSchema } from '@closure/shared-contracts';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { createEmptyProjectDocument, saveProject, loadProject } from '../main/sync';
import { createRecipe, describeEmbeddingRecipe } from '@closure/pi-runtime-host/model/localEmbedding/recipe';
import { createRemoteEmbeddingProvider } from '@closure/pi-runtime-host/model/remoteEmbeddingProvider';
import { createLocalResources } from '@closure/shell-core/core/localResources';
import type { EmbeddingInput, EmbeddingRequestContext } from '@closure/pi-runtime-host/model/localEmbedding/types';
import type { VectorIntegrationOwner } from '../main/db/vectorIntegration';
import {
  vectorDigest,
  vectorPayloadKey,
  type VectorBinding,
  type VectorPayload,
} from '@closure/storage-engine/db/vectorStore';
import { SqliteVecVectorStore } from '@closure/storage-engine/db/sqliteVecVectorStore';
import * as vectors from '../main/db/vectorIntegration';
import { closeDb, getDb } from '@closure/storage-engine/db';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { upsertAsset, deleteAsset } from '@closure/storage-engine/db/assetRepository';
import {
  reindexAsset,
  reindexAssetDelete,
  reindexAll,
  registeredAssetEntryId,
} from '../main/db/closureIndexer';
import { allowPath } from '@closure/shell-core/core/pathGuard';
import { readImageAssetFile, IMAGE_ASSET_PREPROCESSING } from '../main/fs/imageAssetSource';

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const { imageTestRoot } = await import('./imageProducerFixtures');
  const scoped = { ...actual, homedir: imageTestRoot };
  return { ...scoped, default: scoped };
});
vi.mock('electron', () => import('./vectorIntegration.electron'));
const diagnostics = vi.hoisted(() => [] as unknown[]);
vi.mock('@closure/shell-core/logger', () => ({
  getLogger: () => ({
    info: vi.fn(),
    warn: (...args: unknown[]) => diagnostics.push(args),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}));
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => ({}),
}));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveEmbeddingModel: () => null,
  resolveSummaryModel: () => null,
  resolveRerankModel: () => null,
  ModelResolutionError: class extends Error {},
}));
const remote = vi.hoisted(() => ({ requests: [] as unknown[] }));
vi.mock('@closure/model-protocols', () => ({
  normalizeBaseUrl: (value: string) => value,
  generateEmbeddings: async (_model: unknown, request: { input: string[] }) => {
    remote.requests.push(request);
    return { embeddings: request.input.map(() => [1, ...Array<number>(127).fill(0)]) };
  },
}));

const root = imageTestRoot();
const inputFile = imageTestInput();
const sharpEntry = imageTestSharpEntry();
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const vector = () => [1, ...Array<number>(127).fill(0)];
const recipe = createRecipe({
  mode: 'local',
  selectionRevision: 'TEST-local',
  dimension: 128,
  build: {
    transformers: '4.3.2',
    ort: '1.31.1',
    platform: 'win32',
    arch: 'x64',
    provider: 'cpu',
    nativePayloadSha256: 'a'.repeat(64),
  },
});
type Address = {
  payload_key: string;
  binding_json: string;
  payload_json: string;
  source_json: string;
  entry_id: string;
  owner_hash: string | null;
  retired: number;
};
type Decode = NonNullable<VectorIntegrationOwner['decodeImage']>;
interface SharpPipeline {
  autoOrient(): SharpPipeline;
  toColourspace(value: string): SharpPipeline;
  flatten(value: { background: string }): SharpPipeline;
  removeAlpha(): SharpPipeline;
  raw(value: { depth: string }): SharpPipeline;
  toBuffer(value: {
    resolveWithObject: true;
  }): Promise<{ data: Uint8Array; info: { width: number; height: number; channels: number } }>;
}
let sharp: (bytes: Uint8Array, options: Record<string, unknown>) => SharpPipeline;
let serial = 0;
let onDecode: (() => Promise<void> | void) | undefined;
let onEmbed: (() => Promise<void> | void) | undefined;
let onQuery: (() => Promise<void> | void) | undefined;
let currentOwner: VectorIntegrationOwner | undefined;
const inputs: EmbeddingInput[] = [];
const encoded: string[] = [];
const decodeContexts: EmbeddingRequestContext[] = [];
const gate = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};
const releases: Array<() => void> = [];
beforeAll(async () => {
  mkdirSync(root, { recursive: true });
  allowPath(root);
  // TEST-only injection of the already admitted ordinary Sharp tree. This is not production owner wiring.
  sharp = (await import(pathToFileURL(sharpEntry).href)).default as typeof sharp;
  const put = SqliteVecVectorStore.prototype.put;
  vi.spyOn(SqliteVecVectorStore.prototype, 'put').mockImplementation(async function (
    this: SqliteVecVectorStore,
    records,
  ) {
    try {
      return await put.call(this, records);
    } catch (error) {
      diagnostics.push({ actualLancePutError: String(error) });
      throw error;
    }
  });
});
afterEach(async () => {
  releases.splice(0).forEach((release) => release());
  onDecode = undefined;
  onEmbed = undefined;
  onQuery = undefined;
  await vectors.closeVectorIntegration();
  currentOwner = undefined;
  inputs.length = 0;
  encoded.length = 0;
  decodeContexts.length = 0;
  remote.requests.length = 0;
  diagnostics.length = 0;
});
afterAll(() => {
  closeDb();
  closeImageTestRoot();
});
function work() {
  const projectPath = path.join(root, 'TEST-work-' + ++serial);
  mkdirSync(path.join(projectPath, 'assets/images'), { recursive: true });
  saveProject(projectPath, createEmptyProjectDocument('TEST-' + serial));
  const projectId = ensureProject({
    name: 'TEST-' + serial,
    type: 'novel',
    path: projectPath,
    localFingerprint: projectPath,
  }).projectId;
  const assetId = 'same-local-id',
    relativePath = 'assets/images/TEST-image.png',
    file = path.join(projectPath, relativePath);
  writeFileSync(file, readFileSync(inputFile));
  const asset = {
    projectId,
    assetId,
    assetType: 'image',
    assetName: 'TEST-image',
    summary: '',
    relativePath,
  };
  upsertAsset(asset);
  return {
    projectPath,
    projectId,
    assetId,
    file,
    asset,
    entryId: registeredAssetEntryId(projectId, assetId),
  };
}
function install(decoder = true) {
  const resources = createLocalResources();
  const decode: Decode = async (context, bytes) => {
    decodeContexts.push(context);
    const signal = context.signal!;
    encoded.push(sha(bytes));
    await onDecode?.();
    const result = await sharp(bytes, {
      limitInputPixels: 2048 * 2048,
      failOn: 'error',
      page: 0,
      pages: 1,
      animated: false,
      sequentialRead: true,
    })
      .autoOrient()
      .toColourspace('srgb')
      .flatten({ background: '#ffffff' })
      .removeAlpha()
      .raw({ depth: 'uchar' })
      .toBuffer({ resolveWithObject: true });
    signal.throwIfAborted();
    expect(result.info.channels).toBe(3);
    return {
      width: result.info.width,
      height: result.info.height,
      rgb: result.data,
      assertCurrent: () => signal.throwIfAborted(),
      release() {},
    };
  };
  const owner: VectorIntegrationOwner = {
    directory: path.join(root, 'TEST-vectors'),
    selectionRevision: 'TEST-local',
    resources,
    assertCurrent() {},
    unload: async () => {},
    ...(decoder ? { decodeImage: decode } : {}),
    provider: {
      descriptor: describeEmbeddingRecipe(recipe),
      async embed(context, batch) {
        inputs.push(...batch);
        if (batch[0]!.kind === 'query') await onQuery?.();
        else await onEmbed?.();
        return {
          projectId: context.projectId,
          requestId: context.requestId,
          indexGeneration: context.indexGeneration,
          selectionRevision: context.selectionRevision,
          recipe: { id: recipe.id },
          vectors: batch.map(vector),
        };
      },
    },
  };
  currentOwner = owner;
  vectors.installVectorIntegration(owner);
  return owner;
}
const addresses = (id: string) =>
  getDb()
    .prepare(
      'SELECT * FROM closure_vector_payload WHERE entry_id=? AND retired=0 AND owner_hash IS NOT NULL',
    )
    .all(id) as Address[];
const entry = (id: string) =>
  getDb().prepare('SELECT * FROM closure_entry WHERE entry_id=?').get(id) as
    | { content_hash: string | null; model: string | null; source_proof_json: string }
    | undefined;
const hits = (w: ReturnType<typeof work>) =>
  vectors.searchWriterVectors('blue square orange circle', 'entry', [w.entryId], 3, {
    projectId: w.projectId,
  });

it('real TEST PNG bytes reach Sharp injection and image writer payload plus dense text query', async () => {
  const w = work(),
    before = readFileSync(w.file),
    row = getDb().prepare('SELECT * FROM project_assets WHERE project_id=?').get(w.projectId);
  install();
  await reindexAsset(w.projectId, w.assetId);
  expect(encoded).toEqual(['9e90e776f95b6054bfa37360d434e865986a397517ef4709ec4e11145530e18f']);
  expect(decodeContexts[0]).toMatchObject({
    projectId: w.projectId,
    selectionRevision: 'TEST-local',
    priority: 'background',
  });
  expect(inputs).toHaveLength(1);
  expect(inputs[0]!.kind).toBe('image');
  const image = inputs[0] as Extract<EmbeddingInput, { kind: 'image' | 'pdf-page' }>;
  expect(image).toMatchObject({
    width: 128,
    height: 96,
    source: { projectId: w.projectId, assetId: w.assetId },
  });
  expect(sha(image.rgb)).toBe('5eb44a34a206286928546e7d1e5c33b0bf481e2011cd79e70b6b82ba203f9b47');
  expect(addresses(w.entryId), JSON.stringify(diagnostics)).toHaveLength(1);
  const address = addresses(w.entryId)[0]!,
    payload = JSON.parse(address.payload_json) as VectorPayload;
  expect(payload.provenance).toMatchObject({
    modality: 'image',
    imagePreprocessing: IMAGE_ASSET_PREPROCESSING,
    imageRelativePath: w.asset.relativePath,
  });
  expect(payload.embeddingInputHash).not.toBe(
    vectorDigest({ kind: 'document', title: '', text: 'TEST-image' }),
  );
  const binding = JSON.parse(address.binding_json) as VectorBinding,
    store = await SqliteVecVectorStore.open(currentOwner!.directory, binding, 'open');
  try {
    expect(vectorPayloadKey(binding, payload)).toBe(address.payload_key);
    expect((await store.get([address.payload_key])).get(address.payload_key)?.payload).toEqual(
      payload,
    );
  } finally {
    store.close();
  }
  expect(await hits(w)).toEqual([
    expect.objectContaining({ entryId: w.entryId, distance: expect.any(Number) }),
  ]);
  expect(inputs.at(-1)!.kind).toBe('query');
  expect(readFileSync(w.file)).toEqual(before);
  expect(
    getDb().prepare('SELECT * FROM project_assets WHERE project_id=?').get(w.projectId),
  ).toEqual(row);
});
it('unchanged source reuses the proven persisted image without decoding or embedding again', async () => {
  const w = work();
  install();
  await reindexAsset(w.projectId, w.assetId);
  const prior = addresses(w.entryId);
  await reindexAsset(w.projectId, w.assetId);
  expect(encoded).toHaveLength(1);
  expect(inputs).toHaveLength(1);
  expect(addresses(w.entryId)).toEqual(prior);
});
it('changed original bytes and replacement source identity cannot reuse the former image vector', async () => {
  const w = work();
  install();
  await reindexAsset(w.projectId, w.assetId);
  const prior = addresses(w.entryId)[0]!;
  // A valid PNG may carry trailing bytes; the original encoded identity still changes.
  writeFileSync(w.file, Buffer.concat([readFileSync(w.file), Buffer.from('TEST-byte-drift')]));
  await reindexAsset(w.projectId, w.assetId);
  expect(encoded).toHaveLength(2);
  expect(inputs).toHaveLength(2);
  expect(addresses(w.entryId)[0]!.payload_key).not.toBe(prior.payload_key);
  expect(JSON.parse(addresses(w.entryId)[0]!.payload_json).embeddingInputHash).not.toBe(
    JSON.parse(prior.payload_json).embeddingInputHash,
  );
});
it('source byte drift during real decoder await cannot publish late pixels', async () => {
  const w = work();
  install();
  onDecode = () => {
    writeFileSync(w.file, Buffer.concat([readFileSync(w.file), Buffer.from('drift')]));
  };
  await expect(reindexAsset(w.projectId, w.assetId)).rejects.toThrow('source-changed');
  expect(entry(w.entryId)).toBeUndefined();
  expect(inputs).toHaveLength(0);
});
it('asset deletion during decoder await cannot resurrect its projection', async () => {
  const w = work();
  install();
  onDecode = () => deleteAsset(w.projectId, w.assetId);
  await expect(reindexAsset(w.projectId, w.assetId)).rejects.toThrow('source-changed');
  expect(entry(w.entryId)).toBeUndefined();
});
it('asset replacement with identical bytes during decoder await invalidates source revision', async () => {
  const w = work();
  install();
  onDecode = () => upsertAsset(w.asset);
  await expect(reindexAsset(w.projectId, w.assetId)).rejects.toThrow('source-changed');
  expect(entry(w.entryId)).toBeUndefined();
});
it('file deletion during inference refuses late numeric publication', async () => {
  const w = work();
  install();
  onEmbed = () => unlinkSync(w.file);
  await expect(reindexAsset(w.projectId, w.assetId)).rejects.toThrow('source-changed');
  expect(entry(w.entryId)).toBeUndefined();
  expect(addresses(w.entryId)).toEqual([]);
});
it('a newer same-work publication survives an older decoder completion', async () => {
  const w = work();
  install();
  const entered = gate(),
    physical = gate();
  releases.push(physical.resolve);
  onDecode = async () => {
    entered.resolve();
    await physical.promise;
  };
  const old = reindexAsset(w.projectId, w.assetId),
    rejected = expect(old).rejects.toThrow('source-changed');
  await entered.promise;
  upsertAsset({ ...w.asset, summary: 'New registered original' });
  onDecode = undefined;
  await reindexAsset(w.projectId, w.assetId);
  const current = addresses(w.entryId);
  expect(current).toHaveLength(1);
  physical.resolve();
  await rejected;
  expect(addresses(w.entryId)).toEqual(current);
  expect(await hits(w)).toHaveLength(1);
});
it('host cancellation during a controlled decoder await joins writer settlement and refuses publication', async () => {
  const w = work();
  install();
  const entered = gate(),
    physical = gate();
  releases.push(physical.resolve);
  onDecode = async () => {
    entered.resolve();
    await physical.promise;
  };
  const pending = reindexAsset(w.projectId, w.assetId);
  const rejected = expect(pending).rejects.toThrow('admission-closed');
  await entered.promise;
  let closed = false;
  const closing = vectors.closeVectorIntegration().then(() => {
    closed = true;
  });
  await Promise.resolve();
  expect(closed).toBe(false);
  physical.resolve();
  await rejected;
  await closing;
  expect(entry(w.entryId)).toBeUndefined();
});
it('selection changes during inference refuse the old result', async () => {
  const w = work(),
    owner = install();
  onEmbed = () => {
    owner.selectionRevision = 'TEST-new-selection';
  };
  await expect(reindexAsset(w.projectId, w.assetId)).rejects.toThrow('admission-closed');
  expect(entry(w.entryId)).toBeUndefined();
});
it('same local asset IDs in two works retain distinct source and dense bindings', async () => {
  const a = work(),
    b = work();
  install();
  await reindexAsset(a.projectId, a.assetId);
  await reindexAsset(b.projectId, b.assetId);
  expect(a.entryId).not.toBe(b.entryId);
  expect(await hits(a)).toHaveLength(1);
  expect(await hits(b)).toHaveLength(1);
  expect(
    await vectors.searchWriterVectors('query', 'entry', [b.entryId], 3, { projectId: a.projectId }),
  ).toEqual([]);
  deleteAsset(a.projectId, a.assetId);
  await reindexAssetDelete(a.projectId, a.assetId);
  expect(await hits(a)).toEqual([]);
  expect(await hits(b)).toHaveLength(1);
});
it('no provider leaves image lexical source pending without a name-only document', async () => {
  const w = work();
  await reindexAsset(w.projectId, w.assetId);
  expect(entry(w.entryId)).toMatchObject({ content_hash: null, model: null });
  expect(addresses(w.entryId)).toEqual([]);
});
it('missing production decoder remains explicitly pending and never substitutes text', async () => {
  const w = work();
  install(false);
  await reindexAsset(w.projectId, w.assetId);
  expect(entry(w.entryId)?.content_hash).toBeNull();
  expect(inputs).toEqual([]);
  expect(encoded).toEqual([]);
});
it('configured remote preserves text assets while refusing image upload or text fallback', async () => {
  const w = work();
  const provider = createRemoteEmbeddingProvider({
    model: {
      keyId: 'TEST',
      modelId: 'TEST-remote',
      capability: 'embedding',
      protocol: 'openai-compatible',
      baseUrl: 'https://TEST.invalid/v1',
      apiKey: 'TEST',
    },
    selectionRevision: 'TEST-remote',
    dimension: 128,
    assertCurrent() {},
  });
  vectors.installVectorIntegration({
    directory: path.join(root, 'TEST-remote-vectors'),
    provider,
    selectionRevision: 'TEST-remote',
    resources: createLocalResources(),
    assertCurrent() {},
    unload: async () => {},
  });
  await reindexAsset(w.projectId, w.assetId);
  expect(remote.requests).toEqual([]);
  expect(entry(w.entryId)?.content_hash).toBeNull();
  upsertAsset({
    ...w.asset,
    assetId: 'text-only',
    assetType: 'character',
    assetName: 'Retained text',
    summary: 'Author text',
  });
  await reindexAsset(w.projectId, 'text-only');
  expect(remote.requests).toEqual([{ input: ['Retained text\nAuthor text'] }]);
  expect(entry(registeredAssetEntryId(w.projectId, 'text-only'))?.content_hash).toBeTruthy();
});
it('local text assets keep document inputs and scoped identity without image decoding', async () => {
  const w = work();
  install();
  upsertAsset({
    ...w.asset,
    assetId: 'ordinary-text',
    assetType: 'character',
    summary: 'Author text',
  });
  await reindexAsset(w.projectId, 'ordinary-text');
  expect(inputs).toEqual([{ kind: 'document', title: '', text: 'TEST-image\nAuthor text' }]);
  expect(encoded).toEqual([]);
  expect(entry(registeredAssetEntryId(w.projectId, 'ordinary-text'))?.content_hash).toBeTruthy();
});
it('legacy filename-document image hashes are rejected and migrated only by the current image writer', async () => {
  const w = work();
  install();
  const row = getDb()
    .prepare(
      'SELECT asset_name,summary,asset_type FROM project_assets WHERE project_id=? AND asset_id=?',
    )
    .get(w.projectId, w.assetId);
  const source = await vectors.captureVectorSource(w.projectId, [], {
    kind: 'asset',
    projectId: w.projectId,
    id: w.assetId,
    value: JSON.stringify(row),
  });
  const hash = vectorDigest('legacy-title-only'),
    prepared = await vectors.prepareWriterVectors(source, vectors.VECTOR_POLICIES.assets, hash, [
      {
        entryId: w.assetId,
        vectorId: w.assetId + '#body',
        kind: 'body',
        title: '',
        text: w.asset.assetName,
        occurrence: w.assetId,
      },
    ]);
  try {
    getDb().transaction(() => {
      getDb()
        .prepare(
          "INSERT INTO closure_entry(entry_id,project_id,entry_type,source_kind,name,body_text,content_hash,model,dim) VALUES(?,?,'image','asset_card',?,?,?,?,128)",
        )
        .run(w.assetId, w.projectId, w.asset.assetName, w.asset.assetName, hash, recipe.model);
      prepared.publish(hash);
    })();
  } finally {
    prepared.dispose();
  }
  expect(
    await vectors.hasCurrentVectorProjection('entry', w.assetId, vectors.VECTOR_POLICIES.assets),
  ).toBe(false);
  expect(
    await vectors.searchWriterVectors('query', 'entry', [w.assetId], 3, { projectId: w.projectId }),
  ).toEqual([]);
  await reindexAsset(w.projectId, w.assetId);
  expect(entry(w.assetId)).toBeUndefined();
  expect(await hits(w)).toHaveLength(1);
});
it('persisted source and payload binding drift are rejected before current readback', async () => {
  const w = work();
  install();
  await reindexAsset(w.projectId, w.assetId);
  const row = addresses(w.entryId)[0]!;
  const payload = JSON.parse(row.payload_json) as VectorPayload;
  payload.embeddingInputHash = vectorDigest({ kind: 'document', title: '', text: 'TEST-image' });
  getDb()
    .prepare('UPDATE closure_vector_payload SET payload_json=? WHERE payload_key=?')
    .run(JSON.stringify(payload), row.payload_key);
  expect(
    await vectors.hasCurrentVectorProjection('entry', w.entryId, vectors.VECTOR_POLICIES.images),
  ).toBe(false);
  expect(await hits(w)).toEqual([]);
  getDb()
    .prepare('UPDATE closure_vector_payload SET payload_json=?,binding_json=? WHERE payload_key=?')
    .run(
      row.payload_json,
      JSON.stringify({ ...JSON.parse(row.binding_json), dimension: 256 }),
      row.payload_key,
    );
  expect(await hits(w)).toEqual([]);
  getDb()
    .prepare('UPDATE closure_vector_payload SET binding_json=? WHERE payload_key=?')
    .run(row.binding_json, row.payload_key);
  upsertAsset({ ...w.asset, summary: 'new original' });
  expect(await hits(w)).toEqual([]);
});
it('source revoked during query inference cannot return the previously eligible image', async () => {
  const w = work();
  install();
  await reindexAsset(w.projectId, w.assetId);
  onQuery = () => deleteAsset(w.projectId, w.assetId);
  expect(await hits(w)).toEqual([]);
});
it('registered source boundary refuses an external path without reading it', () => {
  const w = work();
  expect(() => readImageAssetFile(w.projectPath, '../../outside.png')).toThrow('escapes project');
  expect(() => readImageAssetFile(w.projectPath, inputFile)).toThrow('relative-source-required');
});

it('check: image status uses the published image policy and still reports source drift pending', async () => {
  const w = work();
  install();
  await reindexAsset(w.projectId, w.assetId);
  const { registerClosureIndexIpc } = await import('../main/ipc/closureIndexIpc');
  const { testIpcHandler } = await import('./vectorIntegration.electron');
  registerClosureIndexIpc();
  const mainFrame = { isDestroyed: () => false };
  const mainEvent = {
    sender: { id: 1, mainFrame, isDestroyed: () => false },
    senderFrame: mainFrame,
  };
  const read = async () =>
    (await testIpcHandler('closure:index-status')(mainEvent, { projectId: w.projectId })) as {
      story: { projectAssets: number; pending: number; degraded: boolean };
    };
  expect((await read()).story).toMatchObject({ projectAssets: 1, pending: 0, degraded: false });
  writeFileSync(w.file, Buffer.concat([readFileSync(w.file), Buffer.from('TEST-status-drift')]));
  expect((await read()).story).toMatchObject({ projectAssets: 1, pending: 1, degraded: true });
});
it('check: rebuild migrates a proven legacy prefixed text address before the image that needs it', async () => {
  const w = work();
  install();
  deleteAsset(w.projectId, w.assetId);
  const imageId = '0',
    imageEntry = registeredAssetEntryId(w.projectId, imageId),
    textId = imageEntry,
    textEntry = registeredAssetEntryId(w.projectId, textId);
  upsertAsset({ ...w.asset, assetId: imageId });
  upsertAsset({
    ...w.asset,
    assetId: textId,
    assetType: 'text',
    assetName: 'Legacy author text',
    summary: 'Retained text',
  });
  const row = getDb()
    .prepare(
      'SELECT asset_name,summary,asset_type FROM project_assets WHERE project_id=? AND asset_id=?',
    )
    .get(w.projectId, textId);
  const source = await vectors.captureVectorSource(w.projectId, [], {
    kind: 'asset',
    projectId: w.projectId,
    id: textId,
    value: JSON.stringify(row),
  });
  const hash = vectorDigest('TEST-legacy-text'),
    prepared = await vectors.prepareWriterVectors(source, vectors.VECTOR_POLICIES.assets, hash, [
      {
        entryId: textId,
        vectorId: textId + '#body',
        kind: 'body',
        title: '',
        text: 'Legacy author text\nRetained text',
        occurrence: textId,
      },
    ]);
  try {
    getDb().transaction(() => {
      getDb()
        .prepare(
          "INSERT INTO closure_entry(entry_id,project_id,entry_type,source_kind,name,body_text,content_hash,model,dim) VALUES(?,?,'character','asset_card',?,?,?,?,128)",
        )
        .run(
          textId,
          w.projectId,
          'Legacy author text',
          'Legacy author text\nRetained text',
          hash,
          recipe.model,
        );
      prepared.publish(hash);
    })();
  } finally {
    prepared.dispose();
  }
  const result = await reindexAll(w.projectId);
  expect(result.failures).toEqual([]);
  expect(result.reindexed).toBe(2);
  expect(JSON.parse(entry(imageEntry)!.source_proof_json).original).toMatchObject({
    kind: 'image-asset',
    id: imageId,
  });
  expect(JSON.parse(entry(textEntry)!.source_proof_json).original).toMatchObject({
    kind: 'asset',
    id: textId,
  });
  expect(addresses(imageEntry)).toHaveLength(1);
  expect(addresses(textEntry)).toHaveLength(1);
  expect(
    getDb()
      .prepare(
        "SELECT entry_id FROM closure_entry WHERE project_id=? AND source_kind='asset_card' ORDER BY entry_id",
      )
      .all(w.projectId),
  ).toEqual(
    [{ entry_id: imageEntry }, { entry_id: textEntry }].sort((a, b) =>
      a.entry_id.localeCompare(b.entry_id),
    ),
  );
  deleteAsset(w.projectId, textId);
  await reindexAssetDelete(w.projectId, textId);
  expect(entry(textEntry)).toBeUndefined();
  expect(entry(imageEntry)).toBeDefined();
});
it('check: public relation entry IDs take precedence over colliding raw aliases', async () => {
  const w = work();
  install();
  const textId = `asset:${w.projectId}:${w.assetId}`,
    textEntry = registeredAssetEntryId(w.projectId, textId);
  upsertAsset({ ...w.asset, assetType: 'character' });
  upsertAsset({ ...w.asset, assetId: textId, assetType: 'character', assetName: 'Other text' });
  const thirdId = 'third',
    thirdEntry = registeredAssetEntryId(w.projectId, thirdId);
  upsertAsset({ ...w.asset, assetId: thirdId, assetType: 'character', assetName: 'Third text' });
  await reindexAll(w.projectId);
  const { searchRelations } = await import('../main/db/relationRetrieval');
  getDb()
    .prepare(
      "INSERT INTO closure_relation(relation_id,project_id,src_entry_id,tgt_entry_id,relation_type,source) VALUES(?,?,?,?,'TEST-explicit','graph')",
    )
    .run('TEST-edge-' + w.projectId, w.projectId, w.entryId, textEntry);
  getDb()
    .prepare(
      "INSERT INTO closure_relation(relation_id,project_id,src_entry_id,tgt_entry_id,relation_type,source) VALUES(?,?,?,?,'TEST-explicit','graph')",
    )
    .run('TEST-other-edge-' + w.projectId, w.projectId, w.entryId, thirdEntry);
  const ids = [w.entryId, textEntry, thirdEntry],
    aliases = new Map([
      [w.assetId, w.entryId],
      [textId, textEntry],
      [thirdId, thirdEntry],
    ]);
  const options = {
    depth: 1,
    budget: 3,
    planning: true,
    eligibleEntryIds: new Set(ids),
    entryAliases: aliases,
  };
  expect(
    searchRelations(w.projectId, w.entryId, options)
      .hits.map((hit) => hit.entryId)
      .sort(),
  ).toEqual([textEntry, thirdEntry].sort());
  expect(
    searchRelations(w.projectId, w.assetId, options)
      .hits.map((hit) => hit.entryId)
      .sort(),
  ).toEqual([textEntry, thirdEntry].sort());
  expect(searchRelations(w.projectId, textEntry, options).hits.map((hit) => hit.entryId)).toEqual([
    w.entryId,
  ]);
  expect(searchRelations(w.projectId, w.entryId, { ...options, planning: false }).hits).toEqual([]);
});

async function repairSetting(w: ReturnType<typeof work>) {
  const file = path.join(w.projectPath, 'settings', 'same.md');
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(
    file,
    `---\nid: ${w.assetId}\ntype: character\nsummary: Curated\n---\n# Author setting\nBody`,
  );
  const { reindexSettingMd } = await import('../main/db/settingMdIndexer');
  await reindexSettingMd(w.projectPath, file);
  return { file, id: `${w.projectId}:${w.assetId}` };
}
it('repair1: asset then setting with the same local ID coexist through update delete and rebuild', async () => {
  const w = work();
  install();
  await reindexAsset(w.projectId, w.assetId);
  const setting = await repairSetting(w);
  expect(registeredAssetEntryId(w.projectId, w.assetId)).not.toBe(setting.id);
  expect(
    getDb().prepare('SELECT source_kind FROM closure_entry WHERE entry_id=?').get(setting.id),
  ).toEqual({ source_kind: 'setting_md' });
  const before = entry(setting.id);
  upsertAsset({ ...w.asset, summary: 'Changed asset' });
  await reindexAll(w.projectId);
  expect(entry(setting.id)).toEqual(before);
  expect(await hits(w)).toHaveLength(1);
  deleteAsset(w.projectId, w.assetId);
  await reindexAssetDelete(w.projectId, w.assetId);
  expect(entry(setting.id)).toEqual(before);
});
it('repair1: setting then asset with the same local ID preserve both producers', async () => {
  const w = work();
  install();
  const setting = await repairSetting(w);
  await reindexAsset(w.projectId, w.assetId);
  expect(entry(w.entryId)).toBeDefined();
  const asset = entry(w.entryId);
  const { reindexSettingMdDelete } = await import('../main/db/settingMdIndexer');
  await reindexSettingMdDelete(w.projectId, w.assetId);
  expect(entry(w.entryId)).toEqual(asset);
  expect(entry(setting.id)).toBeUndefined();
});
it('repair3: an existing excluded public ID refuses instead of traversing its eligible raw alias', async () => {
  const w = work();
  install();
  await reindexAsset(w.projectId, w.assetId);
  const other = 'TEST-alias-' + w.projectId,
    target = 'TEST-target-' + w.projectId,
    raw = w.entryId;
  for (const id of [other, target])
    getDb()
      .prepare(
        "INSERT INTO closure_entry(entry_id,project_id,entry_type,source_kind,name,body_text) VALUES(?,?,'character','setting_card',?,'Body')",
      )
      .run(id, w.projectId, id);
  getDb()
    .prepare(
      "INSERT INTO closure_relation(relation_id,project_id,src_entry_id,tgt_entry_id,relation_type,source) VALUES(?,?,?,?,'manual','graph')",
    )
    .run('TEST-excluded-' + w.projectId, w.projectId, raw, target);
  const { searchRelations } = await import('../main/db/relationRetrieval');
  const opts = {
    depth: 1,
    budget: 3,
    planning: true,
    eligibleEntryIds: new Set([other, target]),
    entryAliases: new Map([[raw, other]]),
  };
  expect(searchRelations(w.projectId, raw, opts).hits).toEqual([]);
  expect(searchRelations(w.projectId, other, opts).hits).toEqual([]);
  expect(searchRelations(w.projectId, target, opts).hits).toEqual([]);
});
it('repair4: invalid inner legacy source JSON excludes only that projection', async () => {
  const a = work(),
    b = work();
  install();
  await reindexAsset(a.projectId, a.assetId);
  await reindexAsset(b.projectId, b.assetId);
  const row = addresses(a.entryId)[0]!,
    source = JSON.parse(row.source_json);
  source.original = { kind: 'asset', projectId: a.projectId, id: a.assetId, value: '{' };
  getDb()
    .prepare('UPDATE closure_vector_payload SET source_json=? WHERE payload_key=?')
    .run(JSON.stringify(source), row.payload_key);
  expect(
    await vectors.searchWriterVectors('query', 'entry', [a.entryId, b.entryId], 3, {
      projectId: a.projectId,
    }),
  ).toEqual([]);
  expect(await hits(b)).toHaveLength(1);
});
it('repair4: malformed image provenance excludes a bad row while a good same-work image survives', async () => {
  const w = work();
  install();
  const goodId = 'good';
  upsertAsset({ ...w.asset, assetId: goodId });
  await reindexAsset(w.projectId, w.assetId);
  await reindexAsset(w.projectId, goodId);
  const row = addresses(w.entryId)[0]!,
    payload = JSON.parse(row.payload_json);
  payload.provenance = null;
  getDb()
    .prepare('UPDATE closure_vector_payload SET payload_json=? WHERE payload_key=?')
    .run(JSON.stringify(payload), row.payload_key);
  expect(
    (
      await vectors.searchWriterVectors(
        'query',
        'entry',
        [w.entryId, registeredAssetEntryId(w.projectId, goodId)],
        3,
        { projectId: w.projectId },
      )
    ).map((v) => v.entryId),
  ).toEqual([registeredAssetEntryId(w.projectId, goodId)]);
});
async function nullProvenanceProjection() {
  const w = work(),
    goodId = 'good',
    goodEntry = registeredAssetEntryId(w.projectId, goodId);
  install();
  upsertAsset({ ...w.asset, assetId: goodId });
  await reindexAsset(w.projectId, w.assetId);
  await reindexAsset(w.projectId, goodId);
  const row = addresses(w.entryId)[0]!,
    payload = JSON.parse(row.payload_json),
    owner = entry(w.entryId),
    good = addresses(goodEntry);
  payload.provenance = null;
  getDb()
    .prepare('UPDATE closure_vector_payload SET payload_json=? WHERE payload_key=?')
    .run(JSON.stringify(payload), row.payload_key);
  return { w, goodEntry, owner, good };
}
it('repair4 followup: null provenance refuses readiness while a good same-work image remains ready', async () => {
  const { w, goodEntry, owner } = await nullProvenanceProjection();
  expect(
    await vectors.hasCurrentVectorProjection('entry', w.entryId, vectors.VECTOR_POLICIES.images),
  ).toBe(false);
  expect(
    await vectors.hasCurrentVectorProjection('entry', goodEntry, vectors.VECTOR_POLICIES.images),
  ).toBe(true);
  expect(entry(w.entryId)).toEqual(owner);
});
it('repair4 followup: ordinary unchanged-source reindex repairs null provenance without changing the good row', async () => {
  const { w, goodEntry, owner, good } = await nullProvenanceProjection(),
    bytes = readFileSync(w.file);
  const asset = getDb()
    .prepare('SELECT * FROM project_assets WHERE project_id=? AND asset_id=?')
    .get(w.projectId, w.assetId);
  await reindexAsset(w.projectId, w.assetId);
  expect(
    await vectors.hasCurrentVectorProjection('entry', w.entryId, vectors.VECTOR_POLICIES.images),
  ).toBe(true);
  expect(entry(w.entryId)?.content_hash).toBe(owner?.content_hash);
  expect(JSON.parse(addresses(w.entryId)[0]!.payload_json).provenance.modality).toBe('image');
  expect(inputs.filter((input) => input.kind === 'image')).toHaveLength(3);
  expect(addresses(goodEntry)).toEqual(good);
  expect(readFileSync(w.file)).toEqual(bytes);
  expect(
    getDb()
      .prepare('SELECT * FROM project_assets WHERE project_id=? AND asset_id=?')
      .get(w.projectId, w.assetId),
  ).toEqual(asset);
});
it('repair4 followup: index status retains good counts beside a null-provenance pending image', async () => {
  const { w, goodEntry } = await nullProvenanceProjection();
  const { registerClosureIndexIpc } = await import('../main/ipc/closureIndexIpc');
  const { testIpcHandler } = await import('./vectorIntegration.electron');
  registerClosureIndexIpc();
  const mainFrame = { isDestroyed: () => false };
  const mainEvent = {
    sender: { id: 1, mainFrame, isDestroyed: () => false },
    senderFrame: mainFrame,
  };
  const read = async () =>
    (await testIpcHandler('closure:index-status')(mainEvent, { projectId: w.projectId })) as {
      story: { projectAssets: number; pending: number; degraded: boolean };
    };
  expect((await read()).story).toMatchObject({ projectAssets: 2, pending: 1, degraded: true });
  expect(
    await vectors.hasCurrentVectorProjection('entry', goodEntry, vectors.VECTOR_POLICIES.images),
  ).toBe(true);
  await reindexAsset(w.projectId, w.assetId);
  expect((await read()).story).toMatchObject({ projectAssets: 2, pending: 0, degraded: false });
});
it('repair5: owner hash revoked after image hydration cannot survive the final await', async () => {
  const w = work();
  install();
  const good = registeredAssetEntryId(w.projectId, 'good');
  upsertAsset({ ...w.asset, assetId: 'good' });
  await reindexAsset(w.projectId, w.assetId);
  await reindexAsset(w.projectId, 'good');
  const search = SqliteVecVectorStore.prototype.search;
  let calls = 0,
    revoked = '';
  const before = new Map(
    [w.entryId, good].map((id) => [
      id,
      { payload: addresses(id), proof: entry(id)!.source_proof_json },
    ]),
  );
  const spy = vi.spyOn(SqliteVecVectorStore.prototype, 'search').mockImplementation(async function (
    this: SqliteVecVectorStore,
    ...args
  ) {
    const result = await search.apply(this, args);
    if (++calls === 1)
      revoked = (
        getDb()
          .prepare('SELECT entry_id FROM closure_vector_payload WHERE payload_key=?')
          .get(args[1][0]) as { entry_id: string }
      ).entry_id;
    if (calls === 2)
      getDb().prepare('UPDATE closure_entry SET content_hash=NULL WHERE entry_id=?').run(revoked);
    return result;
  });
  try {
    expect(
      (
        await vectors.searchWriterVectors('query', 'entry', [w.entryId, good], 3, {
          projectId: w.projectId,
        })
      ).map((v) => v.entryId),
    ).toEqual([w.entryId, good].filter((id) => id !== revoked));
    expect(calls).toBe(2);
    expect(addresses(revoked)).toEqual(before.get(revoked)!.payload);
    expect(entry(revoked)!.source_proof_json).toBe(before.get(revoked)!.proof);
  } finally {
    spy.mockRestore();
  }
});
it('repair6: image preparations retain a bounded RGB reservation across store opening', async () => {
  const w = work(),
    owner = install(),
    entered = gate(),
    physical = gate();
  releases.push(physical.resolve);
  let calls = 0;
  owner.decodeImage = async () => {
    if (++calls === 8) entered.resolve();
    return {
      width: 2048,
      height: 2048,
      rgb: new Uint8Array(2048 * 2048 * 3),
      assertCurrent() {},
      release() {},
    };
  };
  const open = SqliteVecVectorStore.open,
    spy = vi.spyOn(SqliteVecVectorStore, 'open').mockImplementation(async (...args) => {
      const store = await open(...args);
      await physical.promise;
      return store;
    });
  const pending = Array.from({ length: 8 }, () => reindexAsset(w.projectId, w.assetId));
  try {
    await entered.promise;
    const ninth = reindexAsset(w.projectId, w.assetId);
    await ninth;
    expect(calls).toBe(8);
    physical.resolve();
    await Promise.all(pending);
  } finally {
    physical.resolve();
    await Promise.allSettled(pending);
    spy.mockRestore();
  }
});

it('repair2: proven raw asset migration moves its manual and derived relation endpoints atomically', async () => {
  const w = work();
  install();
  upsertAsset({ ...w.asset, assetType: 'character' });
  const other = 'TEST-peer-' + w.projectId;
  getDb()
    .prepare(
      "INSERT INTO closure_entry(entry_id,project_id,entry_type,source_kind,name,body_text) VALUES(?,?,'character','setting_card','Peer','Body')",
    )
    .run(other, w.projectId);
  const document = loadProject(w.projectPath);
  if (!document) throw new Error('TEST project missing');
  document.asset_cards = [assetCardSchema.parse({ id: other, type: 'character', name: 'Peer' })];
  document.relationship_graph = {
    nodes: [
      { id: 'a', assetCardId: w.assetId, label: 'Asset', type: 'character', locked: false },
      { id: 'b', assetCardId: other, label: 'Peer', type: 'character', locked: false },
    ],
    edges: [
      { id: 'derived', from: 'a', to: 'b', relationType: 'custom', sourceRefs: [], locked: false },
    ],
    version: 0,
    updatedBy: 'user',
  };
  saveProject(w.projectPath, document);
  await seedRepairLegacyAsset(w);
  const { reindexRelationGraph } = await import('../main/db/relationIndexer');
  reindexRelationGraph(document.relationship_graph, w.projectId);
  getDb()
    .prepare('UPDATE closure_relation SET src_entry_id=? WHERE relation_id=?')
    .run(w.assetId, `${w.projectId}:graph:derived`);
  const manual = 'TEST-manual-' + w.projectId,
    unrelated = `setting_link:${w.projectId}:history:${other}`;
  const settingFile = path.join(w.projectPath, 'settings/history.md');
  mkdirSync(path.dirname(settingFile), { recursive: true });
  writeFileSync(
    settingFile,
    `---\nid: history\nsummary: Curated\nlinked_entities: [${other}]\n---\n# History\nBody`,
  );
  const { reindexSettingMd } = await import('../main/db/settingMdIndexer');
  await reindexSettingMd(w.projectPath, settingFile);
  getDb()
    .prepare(
      "INSERT INTO closure_relation(relation_id,project_id,src_entry_id,tgt_entry_id,relation_type,source) VALUES(?,?,?,?,'manual','graph')",
    )
    .run(manual, w.projectId, other, w.assetId);
  const kept = getDb().prepare('SELECT * FROM closure_relation WHERE relation_id=?').get(unrelated);
  await reindexAsset(w.projectId, w.assetId);
  const rows = getDb()
    .prepare(
      "SELECT src_entry_id,tgt_entry_id,basis_json FROM closure_relation WHERE project_id=? AND source='graph'",
    )
    .all(w.projectId) as Array<{
    src_entry_id: string;
    tgt_entry_id: string;
    basis_json: string | null;
  }>;
  expect(rows).toHaveLength(2);
  expect(rows.every((r) => r.src_entry_id === w.entryId || r.tgt_entry_id === w.entryId)).toBe(
    true,
  );
  expect(rows.every((r) => r.basis_json === null)).toBe(true);
  expect(
    getDb().prepare('SELECT * FROM closure_relation WHERE relation_id=?').get(unrelated),
  ).toEqual(kept);
  const { searchRelations, relationEntryAliases } = await import('../main/db/relationRetrieval');
  const options = {
    depth: 1,
    budget: 3,
    planning: true,
    eligibleEntryIds: new Set([w.entryId, other]),
    entryAliases: relationEntryAliases(w.projectId, [w.entryId, other]),
  };
  expect(searchRelations(w.projectId, w.assetId, options).hits.map((h) => h.entryId)).toEqual([
    other,
  ]);
  expect(searchRelations(w.projectId, w.entryId, options).hits.map((h) => h.entryId)).toEqual([
    other,
  ]);
  expect(searchRelations(w.projectId, other, options).hits.map((h) => h.entryId)).toEqual([
    w.entryId,
  ]);
  reindexRelationGraph(document.relationship_graph, w.projectId);
  expect(
    getDb()
      .prepare('SELECT src_entry_id,tgt_entry_id FROM closure_relation WHERE relation_id=?')
      .get(`${w.projectId}:graph:derived`),
  ).toEqual({ src_entry_id: w.entryId, tgt_entry_id: other });
  expect(
    getDb().prepare('SELECT * FROM closure_relation WHERE relation_id=?').get(unrelated),
  ).toEqual(kept);
  const { qualifySettingLinkIndex } = await import('../main/db/settingLinkQualification');
  expect(
    qualifySettingLinkIndex(getDb(), w.projectPath, w.projectId).qualifications.get(unrelated)
      ?.status,
  ).toBe('current');
});

async function seedRepairLegacyAsset(w: ReturnType<typeof work>): Promise<void> {
  const original = getDb()
    .prepare(
      'SELECT asset_name,summary,asset_type FROM project_assets WHERE project_id=? AND asset_id=?',
    )
    .get(w.projectId, w.assetId);
  const source = await vectors.captureVectorSource(w.projectId, [], {
      kind: 'asset',
      projectId: w.projectId,
      id: w.assetId,
      value: JSON.stringify(original),
    }),
    hash = vectorDigest('TEST-owned-legacy');
  const prepared = await vectors.prepareWriterVectors(
    source,
    vectors.VECTOR_POLICIES.assets,
    hash,
    [
      {
        entryId: w.assetId,
        vectorId: w.assetId + '#body',
        kind: 'body',
        title: '',
        text: 'Legacy',
        occurrence: w.assetId,
      },
    ],
  );
  try {
    getDb().transaction(() => {
      getDb()
        .prepare(
          "INSERT INTO closure_entry(entry_id,project_id,entry_type,source_kind,name,body_text,content_hash) VALUES(?,?,'character','asset_card','Legacy','Legacy',?)",
        )
        .run(w.assetId, w.projectId, hash);
      prepared.publish(hash);
    })();
  } finally {
    prepared.dispose();
  }
}

it('repair2: explicit creative graph and setting-link owners do not retain a manual asset edge', async () => {
  const w = work();
  install();
  upsertAsset({ ...w.asset, assetType: 'character' });
  const peer = 'TEST-creative-peer';
  const document = loadProject(w.projectPath);
  if (!document) throw new Error('TEST project missing');
  document.asset_cards = [
    assetCardSchema.parse({ id: w.assetId, type: 'character', name: 'Creative card' }),
    assetCardSchema.parse({ id: peer, type: 'character', name: 'Peer' }),
  ];
  document.relationship_graph = {
    nodes: [
      { id: 'a', assetCardId: w.assetId, label: 'Card', type: 'character', locked: false },
      { id: 'b', assetCardId: peer, label: 'Peer', type: 'character', locked: false },
    ],
    edges: [
      {
        id: 'card-owner',
        from: 'a',
        to: 'b',
        relationType: 'custom',
        sourceRefs: [],
        locked: false,
      },
    ],
    version: 0,
    updatedBy: 'user',
  };
  saveProject(w.projectPath, document);
  await seedRepairLegacyAsset(w);
  const { reindexRelationGraph } = await import('../main/db/relationIndexer');
  reindexRelationGraph(document.relationship_graph, w.projectId);
  const graphId = `${w.projectId}:graph:card-owner`,
    before = getDb().prepare('SELECT * FROM closure_relation WHERE relation_id=?').get(graphId);
  const file = path.join(w.projectPath, 'settings/card-owner.md');
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(
    file,
    `---\nid: card-owner\nsummary: Curated\nlinked_entities: [${w.assetId}]\n---\n# Card owner\nBody`,
  );
  const { reindexSettingMd } = await import('../main/db/settingMdIndexer');
  await reindexSettingMd(w.projectPath, file);
  const links = getDb()
    .prepare("SELECT * FROM closure_relation WHERE project_id=? AND source='setting_link'")
    .all(w.projectId);
  expect(links).toHaveLength(1);
  const manual = 'TEST-manual-card-spelling-' + w.projectId;
  getDb()
    .prepare(
      "INSERT INTO closure_relation(relation_id,project_id,src_entry_id,tgt_entry_id,relation_type,source) VALUES(?,?,?,?,'custom','graph')",
    )
    .run(manual, w.projectId, w.assetId, peer);
  await reindexAsset(w.projectId, w.assetId);
  expect(
    getDb()
      .prepare('SELECT src_entry_id,basis_json FROM closure_relation WHERE relation_id=?')
      .get(manual),
  ).toEqual({ src_entry_id: w.entryId, basis_json: null });
  expect(
    getDb().prepare('SELECT * FROM closure_relation WHERE relation_id=?').get(graphId),
  ).toEqual(before);
  expect(
    getDb()
      .prepare("SELECT * FROM closure_relation WHERE project_id=? AND source='setting_link'")
      .all(w.projectId),
  ).toEqual(links);
});
