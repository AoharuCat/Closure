import {
  imageTestRoot,
  imageTestInput,
  imageTestSharpEntry,
  closeImageTestRoot,
} from './imageProducerFixtures';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import { createTrustedEmbeddingOwner } from '@closure/pi-runtime-host/model/localEmbedding/owner/factory';
import { createEmbeddingWorkerService } from '@closure/pi-runtime-host/model/localEmbedding/owner/services';
import { createWorkerEndpoint } from '@closure/pi-runtime-host/model/localEmbedding/owner/worker';
import {
  PROTOCOL,
  route,
  type ReplyMessage,
  type WorkMessage,
} from '@closure/pi-runtime-host/model/localEmbedding/owner/protocol';
import type { UtilityLauncher } from '@closure/pi-runtime-host/model/localEmbedding/owner/transports';
import { createLocalResources } from '@closure/shell-core/core/localResources';
import { MAX_RGB_PIXELS } from '@closure/pi-runtime-host/model/localEmbedding/recipe';
import {
  MAX_IMAGE_ASSET_BYTES,
  type DecodedImageLease,
  type EmbeddingInput,
  type EmbeddingRequestContext,
} from '@closure/pi-runtime-host/model/localEmbedding/types';
import { EmbeddingSettings } from '../main/model/embeddingSettings';
import { ARTIFACT_ID } from '@closure/storage-engine/model/localEmbedding/catalog';
import { closeDb, getDb } from '@closure/storage-engine/db';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { upsertAsset, deleteAsset } from '@closure/storage-engine/db/assetRepository';
import {
  reindexAsset,
  reindexAssetDelete,
  registeredAssetEntryId,
} from '../main/db/closureIndexer';
import * as vectors from '../main/db/vectorIntegration';
import { allowPath } from '@closure/shell-core/core/pathGuard';
import {
  vectorDigest,
  type VectorBinding,
  type VectorPayload,
} from '@closure/storage-engine/db/vectorStore';
import { SqliteVecVectorStore } from '@closure/storage-engine/db/sqliteVecVectorStore';

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const { imageTestRoot } = await import('./imageProducerFixtures');
  const scoped = { ...actual, homedir: imageTestRoot };
  return { ...scoped, default: scoped };
});
vi.mock('electron', () => import('./vectorIntegration.electron'));
vi.mock('@closure/shell-core/logger', () => ({
  getLogger: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() }),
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
const controls = vi.hoisted(() => ({
  build: {
    transformers: '4.3.2' as const,
    ort: '1.31.1' as const,
    provider: 'cpu' as const,
    platform: 'win32' as const,
    arch: 'x64' as const,
    nativePayloadSha256: 'a'.repeat(64),
  },
  nativeSharp: undefined as unknown,
  sharpImports: 0,
  nativeDecodes: 0,
  headers: 0,
  afterNative: undefined as undefined | (() => Promise<void> | void),
  onInfer: undefined as undefined | (() => Promise<void> | void),
  inference: [] as EmbeddingInput[],
  decodeOptions: [] as Record<string, unknown>[],
  replies: [] as ReplyMessage[],
  steps: [] as string[],
  afterReply: undefined as undefined | ((reply: ReplyMessage) => void),
  mutateReply: undefined as undefined | ((reply: ReplyMessage) => void),
}));
// Existing runtime admission/model proofs are inherited. Only the model is numerical;
// production factory, utility transport, broker, endpoint, service and Sharp decode are exercised.
vi.mock('@closure/pi-runtime-host/model/localEmbedding/owner/admission', () => {
  return {
    embeddingRuntimeCatalog: (platform: string = process.platform, arch: string = process.arch) =>
      Object.freeze({
        platform,
        arch,
        entry: 'TEST-admitted-transformers',
        checksumCalibrated: true,
        missingArtifacts: Object.freeze([]),
        files: Object.freeze([
          Object.freeze({ path: 'TEST-admitted-transformers', size: 1, sha256: '0'.repeat(64) }),
        ]),
      }),
    async admitEmbeddingRuntime(directory: string) {
      return { directory, entry: 'TEST-admitted-transformers', build: controls.build };
    },
    async importEmbeddingModule() {
      return {};
    },
    async importEmbeddingSharp() {
      controls.sharpImports++;
      const actual = controls.nativeSharp as SharpFactory;
      const wrapped = ((bytes: Uint8Array, options: Record<string, unknown>) => {
        controls.decodeOptions.push(options);
        const pipeline = actual(bytes, options),
          metadata = pipeline.metadata.bind(pipeline),
          toBuffer = pipeline.toBuffer.bind(pipeline);
        pipeline.metadata = async () => {
          controls.headers++;
          return metadata();
        };
        pipeline.toBuffer = (async (options?: { resolveWithObject: true }) => {
          controls.nativeDecodes++;
          const output = await (options ? toBuffer(options) : toBuffer());
          await controls.afterNative?.();
          return output;
        }) as Pipeline['toBuffer'];
        return pipeline;
      }) as SharpFactory;
      wrapped.versions = { ...actual.versions, sharp: '0.35.4' };
      return { default: wrapped };
    },
  };
});
vi.mock('@closure/pi-runtime-host/model/localEmbedding/artifacts', () => ({
  async verifyArtifactsForLoad(directory: string) {
    return { directory, async assertUnchanged() {} };
  },
}));
vi.mock('@closure/pi-runtime-host/model/localEmbedding/transformersBackend', () => ({
  createTransformersBackend: () => ({
    async load() {
      return {
        runtimeBuild: controls.build,
        async infer(inputs: EmbeddingInput[], signal: AbortSignal) {
          controls.inference.push(...inputs);
          await controls.onInfer?.();
          signal.throwIfAborted();
          return inputs.map(() => [1, ...Array<number>(767).fill(0)]);
        },
        async dispose() {},
      };
    },
  }),
}));
vi.mock('@closure/pi-runtime-host/model/localEmbedding/artifactStore', () => ({
  ArtifactStore: class {
    get snapshot() {
      return {
        phase: 'downloaded',
        catalogId: 'TEST',
        totalFiles: 12,
        totalBytes: 1,
        verifiedFiles: 12,
        receivedBytes: null,
        errorCode: null,
        canRetry: false,
        operationId: null,
      };
    }
    subscribe() {
      return () => {};
    }
    async inspect() {}
    async verify() {}
    async getVerifiedDirectory() {
      return imageTestRoot();
    }
  },
}));

interface Pipeline {
  metadata(): Promise<{ format?: string; width?: number; height?: number }>;
  autoOrient(): Pipeline;
  toColourspace(value: string): Pipeline;
  flatten(value: { background: string }): Pipeline;
  removeAlpha(): Pipeline;
  raw(value: { depth: string }): Pipeline;
  png(): Pipeline;
  withMetadata(value: { orientation: number }): Pipeline;
  toBuffer(options: {
    resolveWithObject: true;
  }): Promise<{ data: Uint8Array; info: { width: number; height: number; channels: number } }>;
  toBuffer(): Promise<Uint8Array>;
  destroy(): void;
}
interface SharpFactory {
  (
    bytes:
      | Uint8Array
      | { create: { width: number; height: number; channels: number; background: string } },
    options?: Record<string, unknown>,
  ): Pipeline;
  versions: { sharp: string };
}
const root = imageTestRoot();
const png = () => readFileSync(imageTestInput());
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const gate = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};
const releaseAll: Array<() => void> = [];
const cleanups: Array<() => Promise<void>> = [];
let serial = 0;
beforeAll(async () => {
  mkdirSync(root, { recursive: true });
  allowPath(root);
  controls.nativeSharp = (await import(pathToFileURL(imageTestSharpEntry()).href)).default;
});
afterEach(async (test) => {
  if (test.task.result?.state === 'fail')
    console.error('TEST-owned-producer-steps', controls.steps);
  releaseAll.splice(0).forEach((release) => release());
  controls.afterNative = undefined;
  controls.onInfer = undefined;
  controls.mutateReply = undefined;
  controls.afterReply = undefined;
  await vectors.closeVectorIntegration();
  for (const close of cleanups.splice(0)) await close();
  controls.inference = [];
  controls.replies = [];
  controls.sharpImports = 0;
  controls.nativeDecodes = 0;
  controls.headers = 0;
  controls.decodeOptions = [];
  controls.steps = [];
});
afterAll(() => {
  closeDb();
  closeImageTestRoot();
});
const context = (
  requestId: string,
  projectId = 'TEST-project',
  signal?: AbortSignal,
): EmbeddingRequestContext => ({
  projectId,
  requestId,
  logicalQueryId: requestId,
  indexGeneration: 'TEST-generation',
  selectionRevision: 'TEST-selected',
  priority: 'background',
  signal,
});
function carrier() {
  const messages: unknown[] = [],
    handles: Array<{
      exit(code: number): void;
      retirements: number;
      postMessage(message: unknown): void;
    }> = [];
  const utility: UtilityLauncher = {
    fork(_entry, args) {
      const configuration = JSON.parse(args![0]);
      const listeners = new Map<string, Array<(...values: unknown[]) => void>>();
      const emit = (event: string, ...values: unknown[]) =>
        listeners.get(event)?.forEach((fn) => fn(...values));
      let exited = false;
      const handle = {
        retirements: 0,
        exit(code: number) {
          if (!exited) {
            exited = true;
            emit('exit', code);
          }
        },
        on(event: string, listener: (...values: unknown[]) => void) {
          listeners.set(event, [...(listeners.get(event) ?? []), listener]);
          return handle;
        },
        postMessage(message: unknown) {
          messages.push(structuredClone(message));
          endpoint.receive(structuredClone(message));
        },
        kill() {
          handle.retirements++;
          handle.exit(1);
          return true;
        },
      };
      const endpoint = createWorkerEndpoint(
        {
          async reply(message) {
            controls.replies.push(message);
            controls.mutateReply?.(message);
            emit('message', structuredClone(message));
            controls.afterReply?.(message);
          },
          observe(message) {
            emit('message', structuredClone(message));
          },
          fault(error) {
            emit('error', String(error));
          },
          close() {
            handle.exit(0);
          },
        },
        createEmbeddingWorkerService(configuration),
      );
      handles.push(handle);
      return handle as unknown as ReturnType<UtilityLauncher['fork']>;
    },
  };
  return { utility, messages, handles };
}
async function residency() {
  const resources = createLocalResources(),
    transport = carrier();
  const owner = createTrustedEmbeddingOwner({
    resources,
    utility: transport.utility,
    dimension: 128,
    selectionRevision: 'TEST-selected',
    workerEntry: path.join(root, 'TEST-worker.cjs'),
    runtimeDirectory: path.join(root, 'TEST-runtime'),
    modelDirectory: path.join(root, 'TEST-model'),
  });
  const value = await owner.open();
  const leases: DecodedImageLease[] = [];
  const decode = value.decodeImage.bind(value);
  value.decodeImage = async (...args) => {
    const image = await decode(...args);
    leases.push(image);
    return image;
  };
  cleanups.push(async () => {
    leases.forEach((image) => image.release());
    if (!value.broker.settled) {
      if (value.broker.evidence.failure) await owner.retireFailed();
      else await owner.shutdown();
    }
    resources.seal();
    await resources.drain();
  });
  return { owner, value, resources, ...transport };
}
function project() {
  const projectPath = path.join(root, 'work' + ++serial);
  mkdirSync(path.join(projectPath, 'assets/images'), { recursive: true });
  saveProject(projectPath, createEmptyProjectDocument('TEST-work'));
  const projectId = ensureProject({
    name: 'TEST-work',
    type: 'novel',
    path: projectPath,
    localFingerprint: projectPath,
  }).projectId;
  const assetId = 'x',
    relativePath = 'assets/images/input.png',
    file = path.join(projectPath, relativePath);
  writeFileSync(file, png());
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
    projectId,
    projectPath,
    assetId,
    file,
    asset,
    entryId: registeredAssetEntryId(projectId, assetId),
  };
}
function attach(f: Awaited<ReturnType<typeof residency>>) {
  const { value, resources } = f;
  const owner: vectors.VectorIntegrationOwner = {
    directory: path.join(root, 'vectors'),
    selectionRevision: 'TEST-selected',
    resources,
    provider: value.provider,
    decodeImage: value.decodeImage.bind(value),
    assertCurrent() {
      if (value.broker.evidence.state !== 'active') throw new Error('TEST-owner-not-current');
    },
    unload: () => f.owner.shutdown(),
  };
  vectors.installVectorIntegration(owner);
  return owner;
}
const entry = (id: string) =>
  getDb().prepare('SELECT * FROM closure_entry WHERE entry_id=?').get(id) as
    | { source_proof_json: string; content_hash: string | null }
    | undefined;
const addresses = (id: string) =>
  getDb()
    .prepare(
      'SELECT * FROM closure_vector_payload WHERE entry_id=? AND retired=0 AND owner_hash IS NOT NULL',
    )
    .all(id) as Array<{ payload_key: string; binding_json: string; payload_json: string }>;

it('production factory worker decode and existing image provider publish exact real PNG pixels in SQLite and Lance', async () => {
  const f = await residency(),
    w = project();
  attach(f);
  const original = png(),
    asset = getDb().prepare('SELECT * FROM project_assets WHERE project_id=?').get(w.projectId);
  controls.steps.push('factory-open:source-ready');
  await reindexAsset(w.projectId, w.assetId);
  controls.steps.push('writer-published');
  expect(controls.inference).toHaveLength(1);
  const image = controls.inference[0]!;
  expect(image.kind).toBe('image');
  if (image.kind !== 'image') throw new Error('image input required');
  expect(image).toMatchObject({
    width: 128,
    height: 96,
    source: { projectId: w.projectId, assetId: w.assetId },
  });
  expect(sha(image.rgb)).toBe('5eb44a34a206286928546e7d1e5c33b0bf481e2011cd79e70b6b82ba203f9b47');
  const decoded = f.messages.find(
    (value): value is WorkMessage =>
      route(value) && value.kind === 'request' && value.operation === 'decode-image',
  )!;
  expect(decoded.payload).toBeInstanceOf(Uint8Array);
  expect(decoded).toMatchObject({ protocol: PROTOCOL, epoch: 1 });
  expect(Object.keys(decoded).sort()).toEqual([
    'epoch',
    'kind',
    'operation',
    'payload',
    'physical',
    'protocol',
    'session',
  ]);
  expect(controls.decodeOptions[0]).toMatchObject({
    limitInputPixels: MAX_RGB_PIXELS,
    page: 0,
    pages: 1,
    animated: false,
  });
  const row = addresses(w.entryId)[0]!,
    binding = JSON.parse(row.binding_json) as VectorBinding,
    payload = JSON.parse(row.payload_json) as VectorPayload;
  expect(payload.provenance).toMatchObject({
    modality: 'image',
    imageOriginalSha256: sha(original),
  });
  const store = await SqliteVecVectorStore.open(path.join(root, 'vectors'), binding, 'open');
  controls.steps.push('readback-open');
  try {
    expect((await store.get([row.payload_key])).get(row.payload_key)?.payload).toEqual(payload);
  } finally {
    store.close();
  }
  expect(
    await vectors.searchWriterVectors('scene', 'entry', [w.entryId], 1, { projectId: w.projectId }),
  ).toHaveLength(1);
  controls.steps.push('dense-query-returned');
  expect(readFileSync(w.file)).toEqual(original);
  expect(
    getDb().prepare('SELECT * FROM project_assets WHERE project_id=?').get(w.projectId),
  ).toEqual(asset);
  const decodedCount = controls.nativeDecodes,
    inferredCount = controls.inference.length;
  await reindexAsset(w.projectId, w.assetId);
  expect(controls.nativeDecodes).toBe(decodedCount);
  expect(controls.inference).toHaveLength(inferredCount);
});
it('production settings attaches its actual loaded residency decoder without a separate Main decoder', async () => {
  const resources = createLocalResources(),
    transport = carrier();
  let active: vectors.VectorIntegrationOwner | undefined;
  const service = new EmbeddingSettings({
    packageRoot: root,
    writableRoot: root,
    runtimeDirectory: path.join(root, 'TEST-runtime'),
    workerEntry: path.join(root, 'TEST-worker.cjs'),
    vectorDirectory: path.join(root, 'settings-vectors'),
    resources,
    utility: transport.utility,
    readConfig: () => ({ keys: [], embeddingBackend: 'local' }),
    publishedVectorOwner: () => active,
    retireVector: async (owner) => {
      await owner.unload();
      active = undefined;
    },
    prepareVector(owner) {
      active = owner;
      vectors.installVectorIntegration(owner);
      return { kind: 'initial-provider', owner };
    },
  });
  cleanups.push(async () => {
    await service.prepareQuit();
    await service.finishQuit();
  });
  const status = await service.read(),
    result = await service.command({
      action: 'load',
      catalogId: ARTIFACT_ID,
      selectionRevision: status.selectionRevision,
    });
  expect(result.ok).toBe(true);
  expect(active?.decodeImage).toBeTypeOf('function');
  controls.steps.push('settings-loaded');
  const w = project();
  await reindexAsset(w.projectId, w.assetId);
  expect(addresses(w.entryId)).toHaveLength(1);
  expect(controls.inference.at(-1)?.kind).toBe('image');
});
it('decode-only project cancellation retains encoded and RGB reservation until physical settlement and preserves the other project', async () => {
  const f = await residency(),
    entered = gate(),
    physical = gate();
  releaseAll.push(physical.resolve);
  controls.afterNative = async () => {
    entered.resolve();
    await physical.promise;
  };
  const first = f.value.decodeImage(context('shared', 'A'), png()),
    rejected = expect(first).rejects.toBe('A-cancelled');
  await entered.promise;
  f.value.cancelProject('A', 'A-cancelled');
  await rejected;
  expect(f.value.broker.evidence).toMatchObject({
    inflight: 1,
    retainedBytes: png().length + MAX_RGB_PIXELS * 3,
  });
  expect(f.value.runtime.retainedInputBytes).toBe(png().length);
  let drained = false;
  const drain = f.resources.drain().then(() => {
    drained = true;
  });
  const other = f.value.decodeImage(context('shared', 'B'), png());
  expect(controls.nativeDecodes).toBe(1);
  expect(drained).toBe(false);
  controls.afterNative = undefined;
  physical.resolve();
  const otherImage = await other;
  expect(otherImage).toMatchObject({ width: 128, height: 96 });
  otherImage.release();
  await drain;
  expect(f.value.runtime.retainedInputBytes).toBe(0);
  expect(f.value.broker.evidence.inflight).toBe(0);
});
it('queued decoder cancellation never starts that project or releases another native operation early', async () => {
  const f = await residency(),
    entered = gate(),
    physical = gate();
  releaseAll.push(physical.resolve);
  controls.afterNative = async () => {
    entered.resolve();
    await physical.promise;
  };
  const first = f.value.decodeImage(context('first', 'A'), png());
  await entered.promise;
  const second = f.value.decodeImage(context('second', 'B'), png()),
    rejected = expect(second).rejects.toBe('B-cancelled');
  f.value.cancelProject('B', 'B-cancelled');
  await rejected;
  expect(f.value.broker.evidence.inflight).toBe(1);
  expect(controls.nativeDecodes).toBe(1);
  controls.afterNative = undefined;
  physical.resolve();
  expect(await first).toMatchObject({ width: 128 });
});
it('shutdown waits for cancelled decoder physical ack before the original shutdown and exit commit', async () => {
  const f = await residency(),
    entered = gate(),
    physical = gate();
  releaseAll.push(physical.resolve);
  controls.afterNative = async () => {
    entered.resolve();
    await physical.promise;
  };
  const decoding = f.value.decodeImage(context('shutdown'), png()),
    rejected = expect(decoding).rejects.toMatchObject({ code: 'selection-changed' });
  await entered.promise;
  let closed = false;
  const closing = f.owner.shutdown().then(() => {
    closed = true;
  });
  await rejected;
  expect(closed).toBe(false);
  expect(f.messages.some((value) => route(value) && value.operation === 'shutdown')).toBe(false);
  physical.resolve();
  await closing;
  expect(f.value.broker.evidence).toMatchObject({
    inflight: 0,
    retainedBytes: 0,
    exit: { code: 0, signal: null },
  });
});
it('stale selection and exited owner refuse before decoder dispatch', async () => {
  const f = await residency();
  await expect(
    f.value.decodeImage({ ...context('stale'), selectionRevision: 'old' }, png()),
  ).rejects.toMatchObject({ code: 'selection-changed' });
  expect(controls.sharpImports).toBe(0);
  await f.owner.shutdown();
  await expect(f.value.decodeImage(context('dead'), png())).rejects.toMatchObject({
    code: 'unavailable',
  });
  expect(controls.nativeDecodes).toBe(0);
});
it('bounded bytes unsupported input and oversized source pixels refuse before pixel decode', async () => {
  const f = await residency();
  await expect(
    f.value.decodeImage(context('large'), new Uint8Array(MAX_IMAGE_ASSET_BYTES + 1)),
  ).rejects.toMatchObject({ code: 'invalid-input' });
  expect(controls.sharpImports).toBe(0);
  await expect(
    f.value.decodeImage(context('path'), Buffer.from('C:/private/file.png')),
  ).rejects.toMatchObject({ code: 'invalid-input' });
  const sharp = controls.nativeSharp as SharpFactory,
    oversize = await sharp({
      create: { width: 2049, height: 2049, channels: 3, background: '#ffffff' },
    })
      .png()
      .toBuffer();
  await expect(f.value.decodeImage(context('pixels'), oversize)).rejects.toMatchObject({
    code: 'invalid-input',
  });
  expect(controls.nativeDecodes).toBe(0);
});
it('fixed Sharp importer refuses a forged runtime capability before importing a caller path', async () => {
  const admission = await vi.importActual<
    typeof import('@closure/pi-runtime-host/model/localEmbedding/owner/admission')
  >('@closure/pi-runtime-host/model/localEmbedding/owner/admission');
  await expect(
    admission.importEmbeddingSharp({
      directory: root,
      entry: 'invented-sharp',
      build: controls.build,
    }),
  ).rejects.toMatchObject({ code: 'unavailable' });
  expect(controls.sharpImports).toBe(0);
});
it('real Sharp decoder applies EXIF orientation sRGB white alpha and RGB8', async () => {
  const f = await residency(),
    sharp = controls.nativeSharp as SharpFactory;
  const transparent = await sharp({
    create: { width: 2, height: 3, channels: 4, background: '#00000000' },
  })
    .png()
    .withMetadata({ orientation: 6 })
    .toBuffer();
  const decoded = await f.value.decodeImage(context('policy'), transparent);
  expect(decoded).toMatchObject({ width: 3, height: 2 });
  expect(Array.from(decoded.rgb)).toEqual(Array<number>(18).fill(255));
});
it('malformed decoded reply fails the exact owner and replacement requires its retained exit', async () => {
  const f = await residency();
  controls.mutateReply = (reply) => {
    if (reply.operation === 'decode-image' && reply.outcome.ok)
      reply.outcome.value = { width: 99999, height: 1, rgb: new Uint8Array(3) };
  };
  await expect(f.value.decodeImage(context('corrupt'), png())).rejects.toMatchObject({
    code: 'fresh-process-required',
  });
  expect(f.value.runtime.state).toBe('failed');
  await expect(f.owner.open()).rejects.toMatchObject({ code: 'unavailable' });
  await f.owner.retireFailed();
  expect(f.handles[0]!.retirements).toBe(1);
  expect(f.value.broker.evidence.exit?.code).toBe(1);
});
it('actual worker rejects an old decode epoch without starting another decode', async () => {
  const f = await residency();
  (await f.value.decodeImage(context('first'), png())).release();
  const count = controls.nativeDecodes;
  const decoded = f.messages.find(
    (value): value is WorkMessage =>
      route(value) && value.kind === 'request' && value.operation === 'decode-image',
  )!;
  expect(route({ ...decoded, operation: 'decode-image' })).toBe(true);
  expect(route({ ...decoded, operation: 'invented-decode' })).toBe(false);
  f.handles[0]!.postMessage({
    ...decoded,
    physical: decoded.physical + 1,
    epoch: decoded.epoch + 1,
  });
  expect(f.value.broker.evidence.state).toBe('failed');
  expect(controls.nativeDecodes).toBe(count);
  await f.owner.retireFailed();
  expect(f.value.broker.evidence.exit?.code).toBe(1);
});
it('current source drift across production Sharp settlement cannot publish its late image', async () => {
  const f = await residency(),
    w = project();
  attach(f);
  controls.afterNative = () => {
    writeFileSync(w.file, Buffer.concat([png(), Buffer.from('changed')]));
  };
  await expect(reindexAsset(w.projectId, w.assetId)).rejects.toThrow('source-changed');
  expect(entry(w.entryId)).toBeUndefined();
  expect(controls.inference).toEqual([]);
});
it('actual owner inference cannot publish after the registered image is deleted', async () => {
  const f = await residency(),
    w = project();
  attach(f);
  controls.onInfer = () => {
    deleteAsset(w.projectId, w.assetId);
  };
  await expect(reindexAsset(w.projectId, w.assetId)).rejects.toThrow('source-changed');
  expect(entry(w.entryId)).toBeUndefined();
  expect(addresses(w.entryId)).toEqual([]);
});
it('same-project image and prefixed text IDs coexist through inverse delete and type changes', async () => {
  const f = await residency(),
    w = project();
  attach(f);
  const textId = `${w.projectId}:x`,
    textEntry = registeredAssetEntryId(w.projectId, textId);
  const text = { ...w.asset, assetId: textId, assetType: 'character', assetName: 'Author text' };
  upsertAsset(text);
  await reindexAsset(w.projectId, textId);
  await reindexAsset(w.projectId, w.assetId);
  expect(entry(textEntry)).toBeDefined();
  expect(entry(w.entryId)).toBeDefined();
  const textBefore = vectorDigest(entry(textEntry));
  deleteAsset(w.projectId, w.assetId);
  await reindexAssetDelete(w.projectId, w.assetId);
  expect(entry(w.entryId)).toBeUndefined();
  expect(vectorDigest(entry(textEntry))).toBe(textBefore);
  upsertAsset(w.asset);
  await reindexAsset(w.projectId, w.assetId);
  const imageBefore = vectorDigest(entry(w.entryId));
  deleteAsset(w.projectId, textId);
  await reindexAssetDelete(w.projectId, textId);
  expect(entry(textEntry)).toBeUndefined();
  expect(vectorDigest(entry(w.entryId))).toBe(imageBefore);
  upsertAsset({ ...text, assetType: 'image' });
  await reindexAsset(w.projectId, textId);
  upsertAsset({ ...w.asset, assetType: 'character' });
  await reindexAsset(w.projectId, w.assetId);
  expect(entry(w.entryId)).toBeDefined();
  expect(entry(textEntry)).toBeDefined();
  upsertAsset(w.asset);
  await reindexAsset(w.projectId, w.assetId);
  upsertAsset(text);
  await reindexAsset(w.projectId, textId);
  expect(addresses(w.entryId)).toHaveLength(1);
  expect(addresses(textEntry)).toHaveLength(1);
});

function maximumImages(projectId: string): EmbeddingInput[] {
  return Array.from({ length: 8 }, (_, i) => ({
    kind: 'image' as const,
    width: 2048,
    height: 2048,
    rgb: new Uint8Array(2048 * 2048 * 3),
    source: { projectId, assetId: String(i), sourceRevision: 'TEST-max' },
  }));
}
it('repair6: retained runtime inference refuses decoder admission before encoded copying', async () => {
  const f = await residency(),
    entered = gate(),
    physical = gate();
  releaseAll.push(physical.resolve);
  controls.onInfer = async () => {
    entered.resolve();
    await physical.promise;
  };
  const infer = f.value.provider
    .embed(context('max', 'A'), maximumImages('A'))
    .catch((error) => error);
  await entered.promise;
  const decode = f.value.decodeImage(context('overflow', 'B'), png()).catch((error) => error);
  expect(f.value.runtime.retainedInputBytes).toBe(8 * MAX_RGB_PIXELS * 3);
  physical.resolve();
  await infer;
  expect(await decode).toMatchObject({ code: 'full' });
});
it('repair6: decoder reservation refuses runtime RGB admission before the runtime snapshot', async () => {
  const f = await residency(),
    entered = gate(),
    physical = gate();
  releaseAll.push(physical.resolve);
  controls.afterNative = async () => {
    entered.resolve();
    await physical.promise;
  };
  const decode = f.value.decodeImage(context('held', 'A'), png()).catch((error) => error);
  await entered.promise;
  const infer = f.value.provider
    .embed(context('overflow', 'B'), maximumImages('B'))
    .catch((error) => error);
  expect(f.value.runtime.retainedInputBytes).toBe(png().length);
  physical.resolve();
  await decode;
  expect(await infer).toMatchObject({ code: 'full' });
});
it('repair8: real bounded SVG reaches production service image provider SQLite and Lance', async () => {
  const f = await residency(),
    w = project();
  attach(f);
  const svg = Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" width="2" height="3"><rect width="2" height="3" fill="#123456"/></svg>',
  );
  writeFileSync(w.file, svg);
  await reindexAsset(w.projectId, w.assetId);
  const image = controls.inference[0]!;
  expect(image).toMatchObject({ kind: 'image', width: 2, height: 3 });
  if (image.kind !== 'image') throw new Error('image required');
  expect(Array.from(image.rgb)).toEqual(Array.from({ length: 6 }, () => [18, 52, 86]).flat());
  expect(addresses(w.entryId)).toHaveLength(1);
  expect(
    await vectors.searchWriterVectors('scene', 'entry', [w.entryId], 1, { projectId: w.projectId }),
  ).toHaveLength(1);
});
it('repair8: SVG source pixels refuse before RGB rasterization and external file images confer no authority', async () => {
  const f = await residency();
  await expect(
    f.value.decodeImage(
      context('svg-large'),
      Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="2049" height="2049"/>'),
    ),
  ).rejects.toMatchObject({ code: 'invalid-input' });
  expect(controls.nativeDecodes).toBe(0);
  const file = path.join(root, 'TEST-external.png');
  writeFileSync(file, png());
  const result = await f.value.decodeImage(
    context('svg-external'),
    Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" width="2" height="2"><image href="${pathToFileURL(file).href}" width="2" height="2"/></svg>`,
    ),
  );
  expect(Array.from(result.rgb)).toEqual(Array<number>(12).fill(255));
});

it('repair6: delivered decoder RGB remains charged until its consumer returns the lease', async () => {
  const f = await residency(),
    image = await f.value.decodeImage(context('delivered'), png());
  const owned = image as typeof image & { release?: () => void };
  try {
    expect(f.value.runtime.retainedInputBytes).toBe(128 * 96 * 3);
    expect(typeof owned.release).toBe('function');
    let closed = false;
    const closing = f.owner.shutdown().then(() => {
      closed = true;
    });
    await Promise.resolve();
    expect(closed).toBe(false);
    owned.release!();
    await closing;
    expect(f.value.runtime.retainedInputBytes).toBe(0);
  } finally {
    owned.release?.();
  }
});
it('repair6: production writer keeps delivered RGB charged through a cancelled store await', async () => {
  const f = await residency(),
    w = project();
  attach(f);
  const entered = gate(),
    physical = gate();
  releaseAll.push(physical.resolve);
  const open = SqliteVecVectorStore.open;
  const spy = vi.spyOn(SqliteVecVectorStore, 'open').mockImplementation(async (...args) => {
    const store = await open(...args);
    entered.resolve();
    await physical.promise;
    return store;
  });
  const pending = reindexAsset(w.projectId, w.assetId);
  void pending.catch(() => {});
  try {
    await entered.promise;
    expect(f.value.broker.evidence.inflight).toBe(0);
    expect(f.value.runtime.retainedInputBytes).toBe(128 * 96 * 3);
    let closed = false;
    const closing = vectors.closeVectorIntegration().then(() => {
      closed = true;
    });
    await Promise.resolve();
    expect(closed).toBe(false);
    expect(f.value.runtime.retainedInputBytes).toBe(128 * 96 * 3);
    physical.resolve();
    await expect(pending).rejects.toThrow('admission-closed');
    await closing;
    expect(f.value.runtime.retainedInputBytes).toBe(0);
    expect(entry(w.entryId)).toBeUndefined();
  } finally {
    const closing = vectors.closeVectorIntegration();
    physical.resolve();
    await Promise.allSettled([pending, closing]);
    spy.mockRestore();
  }
});

it('repair6: a delivered lease observes project cancellation without revoking another work', async () => {
  const f = await residency(),
    a = await f.value.decodeImage(context('a', 'A'), png()),
    b = await f.value.decodeImage(context('b', 'B'), png());
  f.value.cancelProject('A', 'A-cancelled');
  expect(() => a.assertCurrent()).toThrow('A-cancelled');
  expect(() => b.assertCurrent()).not.toThrow();
  expect(f.value.runtime.retainedInputBytes).toBe(2 * 128 * 96 * 3);
  a.release();
  b.release();
  expect(f.value.runtime.retainedInputBytes).toBe(0);
});

it('repair6: owner exit between physical acknowledgement and decoder delivery refuses the orphaned lease', async () => {
  const f = await residency();
  controls.afterReply = (reply) => {
    if (reply.operation === 'decode-image') queueMicrotask(() => f.handles[0]!.exit(1));
  };
  const decoding = f.value.decodeImage(context('delivery-exit'), png());
  try {
    await expect(decoding).rejects.toMatchObject({ code: 'fresh-process-required' });
    expect(f.value.runtime.retainedInputBytes).toBe(0);
  } finally {
    const image = await decoding.catch(() => undefined);
    image?.release();
  }
});
