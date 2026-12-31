import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { files, targets, entry } from './cpuTargetFixtures';
import { createLocalResources } from '@closure/shell-core/core/localResources';
import { createTrustedEmbeddingOwner } from '@closure/pi-runtime-host/model/localEmbedding/owner/factory';
import {
  createEmbeddingWorkerService,
  parseWorkerConfiguration,
} from '@closure/pi-runtime-host/model/localEmbedding/owner/services';
import { createWorkerEndpoint } from '@closure/pi-runtime-host/model/localEmbedding/owner/worker';
import type { UtilityLauncher } from '@closure/pi-runtime-host/model/localEmbedding/owner/transports';
import {
  createDocumentParseRegionEmbeddingPort,
  type DocumentParseRegionEmbeddingInput,
} from '@closure/pi-runtime-host/model/localEmbedding/documentParseRegion';
import { sameEmbeddingScope } from '@closure/pi-runtime-host/model/localEmbedding/scope';
import { MAX_RETAINED_RGB_BYTES, MAX_RGB_PIXELS } from '@closure/pi-runtime-host/model/localEmbedding/recipe';
import type {
  GlobalEmbeddingRequestContext,
  EmbeddingRequestContext,
} from '@closure/pi-runtime-host/model/localEmbedding/types';
import { vectorDigest } from '@closure/storage-engine/db/vectorStore';

const state = vi.hoisted(() => ({ catalogs: [] as unknown[], missingModel: false }));
vi.mock('@closure/pi-runtime-host/model/localEmbedding/owner/runtimeCatalog', () => ({
  getEmbeddingRuntimeCatalogs: () => state.catalogs,
}));
vi.mock('@closure/pi-runtime-host/model/localEmbedding/artifacts', () => ({
  verifyArtifactsForLoad: async (directory: string) => {
    if (state.missingModel)
      throw Object.assign(new Error('TEST missing actual model artifacts'), {
        code: 'artifact-invalid',
      });
    return { directory, async assertUnchanged() {} };
  },
}));
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((yes) => {
    resolve = yes;
  });
  return { promise, resolve };
}
interface Controls {
  decodeGate?: ReturnType<typeof deferred>;
  inferGate?: ReturnType<typeof deferred>;
  decoded: number;
  inferred: number;
  width: number;
  height: number;
  decodes: unknown[];
  images: unknown[];
}
const sharp = `// TEST-only decoder surface; no native library or real image interpretation.
export default Object.assign((bytes,options)=>{const c=globalThis.__TEST_REGION;c.decodes.push({bytes:[...bytes],options});const image={
async metadata(){c.decoded++;if(c.decodeGate)await c.decodeGate.promise;return {format:'png',width:c.width,height:c.height}},
autoOrient(){return image},toColourspace(v){if(v!=='srgb')throw Error('TEST colour');return image},flatten(v){if(v.background!=='#ffffff')throw Error('TEST flatten');return image},removeAlpha(){return image},raw(v){if(v.depth!=='uchar')throw Error('TEST depth');return image},
async toBuffer(){return {data:new Uint8Array(c.width*c.height*3),info:{width:c.width,height:c.height,channels:3}}},destroy(){}};return image},{versions:{sharp:'0.35.4'}});
`;
const model = `// TEST-only numeric model; no real weights or inference.
export const env={version:'4.3.2',backends:{onnx:{versions:{node:'1.31.1'}}},allowRemoteModels:true,allowLocalModels:false,useFSCache:true,useBrowserCache:true};
export const AutoConfig={from_pretrained:async()=>({model_type:'embedding_gemma2',vision_config:{},audio_config:{}})};
const processor=Object.assign(async(text,images)=>{if(images)globalThis.__TEST_REGION.images.push(images.map(row=>({width:row[0].width,height:row[0].height,channels:row[0].channels})));return {input_ids:{dims:[text?.length??images.length,3]},...(images?{num_soft_tokens_per_image:images.map(()=>1)}:{})}}, {tokenizer:()=>({input_ids:{dims:[1,3]}}),image_processor:{max_soft_tokens:280}});
export const AutoProcessor={from_pretrained:async()=>processor};
export const AutoModel={from_pretrained:async()=>Object.assign(async(encoded)=>{const c=globalThis.__TEST_REGION;c.inferred++;if(c.inferGate)await c.inferGate.promise;return {sentence_embedding:{dims:[encoded.input_ids.dims[0],768],tolist:()=>Array.from({length:encoded.input_ids.dims[0]},()=>Array.from({length:768},(_,i)=>i===0?1:0))}}},{sessions:{model:{},vision_encoder:{}},dispose:async()=>{}})};
export class RawImage{constructor(data,width,height,channels){Object.assign(this,{data,width,height,channels})}}
`;
const close: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const dispose of close.splice(0)) await dispose();
  Reflect.deleteProperty(globalThis, '__TEST_REGION');
  state.missingModel = false;
});
async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'TEST-region-global-'));
  const hostTarget =
    targets.find((t) => t.platform === process.platform && t.arch === process.arch) ?? targets[0]!;
  const runtime = path.join(root, 'runtime'),
    entries = files(hostTarget);
  entries.set(entry, model);
  entries.set('node_modules/sharp/dist/index.mjs', sharp);
  state.catalogs.splice(0, state.catalogs.length, {
    ...hostTarget,
    entry,
    missingArtifacts: [],
    files: [...entries].map(([path, body]) => ({
      path,
      size: Buffer.byteLength(body),
      sha256: createHash('sha256').update(body).digest('hex'),
    })),
  });
  for (const [name, body] of entries) {
    const target = path.join(runtime, name);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, body);
  }
  const controls: Controls = {
    decoded: 0,
    inferred: 0,
    width: 1,
    height: 1,
    decodes: [],
    images: [],
  };
  Object.assign(globalThis, { __TEST_REGION: controls });
  const resources = createLocalResources(),
    handles: Array<ReturnType<typeof handle>> = [];
  function handle(args: string[]) {
    const child = Object.assign(new EventEmitter(), {
      killed: false,
      exited: false,
      messages: [] as unknown[],
      postMessage(value: unknown) {
        child.messages.push(value);
        queueMicrotask(() => endpoint.receive(structuredClone(value)));
      },
      kill() {
        child.killed = true;
      },
      exit(code = 1) {
        child.exited = true;
        child.emit('exit', code);
      },
    });
    const endpoint = createWorkerEndpoint(
      {
        async reply(message) {
          child.emit('message', structuredClone(message));
        },
        observe(message) {
          child.emit('message', structuredClone(message));
        },
        fault(error) {
          child.emit('error', error);
        },
        close() {
          child.exit(0);
        },
      },
      createEmbeddingWorkerService(parseWorkerConfiguration(args[0])),
    );
    return child;
  }
  const utility = {
    fork(_entry: string, args: string[]) {
      const child = handle(args);
      handles.push(child);
      return child;
    },
  } as unknown as UtilityLauncher;
  const owner = createTrustedEmbeddingOwner({
    utility,
    resources,
    dimension: 128,
    selectionRevision: 'selection',
    workerEntry: path.join(root, 'worker.cjs'),
    runtimeDirectory: runtime,
    modelDirectory: path.join(root, 'model'),
  });
  close.push(async () => {
    controls.decodeGate?.resolve();
    controls.inferGate?.resolve();
    for (const child of handles) if (child.killed && !child.exited) child.exit();
    if (owner.residency && !owner.residency.broker.settled) await owner.shutdown();
    resources.seal();
    await resources.drain();
    if (
      path.dirname(path.resolve(root)) !== path.resolve(tmpdir()) ||
      !path.basename(root).startsWith('TEST-region-global-')
    )
      throw new Error('TEST cleanup escaped owned root');
    await rm(root, { recursive: true, force: true });
  });
  const residency = await owner.open();
  const context: EmbeddingRequestContext = {
    projectId: '12345',
    requestId: 'request',
    logicalQueryId: 'logical',
    indexGeneration: 'generation',
    selectionRevision: 'selection',
    priority: 'background',
  };
  const namespace = {
    kind: 'global-materials' as const,
    storeId: 'store',
    libraryId: 'library',
    libraryGeneration: 1,
    rootBindingRevision: 1,
  };
  let current = true;
  const guard = () => {
    if (!current) throw new Error('TEST actual native owner/source revoked');
  };
  const global: GlobalEmbeddingRequestContext = {
    ...context,
    projectId: undefined,
    namespace,
    assertCurrent: guard,
  };
  return {
    root,
    resources,
    controls,
    owner,
    residency,
    context,
    global,
    handles,
    guard,
    revoke() {
      current = false;
    },
    port: createDocumentParseRegionEmbeddingPort(residency),
  };
}
const hash = 'a'.repeat(64);
function input(
  f: Awaited<ReturnType<typeof fixture>>,
  global = false,
): DocumentParseRegionEmbeddingInput {
  const ns = global
    ? structuredClone(f.global.namespace)
    : { kind: 'project' as const, registryId: '12345', workId: 'work', projectPath: f.root };
  const work = global
    ? { namespace: 'global' as const }
    : { namespace: 'project' as const, registryId: '12345', workId: 'work' };
  const witness = { device: '1', inode: '1', birthtimeNs: '1' };
  const owner = global
    ? {
        globalMaterialOwner: {
          version: 1 as const,
          scope: structuredClone(f.global.namespace),
          canonicalRegistryStateRoot: f.root,
          canonicalMaterialsRoot: f.root,
          registryRootWitness: witness,
          rootWitness: witness,
          journalWitness: witness,
        },
      }
    : {};
  const ref = {
    work,
    domain: 'material' as const,
    sourceId: 'material',
    clock: 'material-content-hash' as const,
    revision: 'parser-before-import',
    ...owner,
  };
  const encoded = Uint8Array.from([137, 80, 78, 71]);
  const pages = [
    {
      pageIndex: 0,
      displayPage: 1,
      blocks: [
        {
          id: 'figure',
          kind: 'image',
          assetToken: 'token',
          bbox: [0.1, 0.2, 0.3, 0.4] as const,
          coordinateSpace: 'normalized' as const,
        },
      ],
    },
  ];
  return {
    kind: 'extracted-region',
    proof: {
      namespace: ns,
      sourceId: 'material',
      jobId: 'job',
      originalSourceRef: ref,
      sourceByteHash: 'sha256:' + hash,
      requestedRecipeHash: hash,
      recipeHash: hash,
      archiveHash: hash,
      manifestHash: hash,
      jobBasis: hash,
      publicationIntent: { derivedSha256: hash, contentHash: 'imported-material' },
      artifactMetadata: {
        schema: 'closure.mineru-artifacts.v1',
        coverage: 'complete',
        parserVersion: 'TEST-pinned',
      },
      inventory: { pages: 1, blocks: 1, digest: vectorDigest(pages) },
    },
    pages,
    observedMaterialRef: { ...ref, revision: 'imported-material' },
    originalPageIndex: 0,
    blockId: 'figure',
    assetToken: 'token',
    member: {
      name: 'images/figure.png',
      sha256: createHash('sha256').update(encoded).digest('hex'),
      bytes: encoded.length,
    },
    encoded,
    assertCurrent: f.guard,
  };
}

it('runs retained project region through the actual decoder runtime numeric path and returns the same publication lease', async () => {
  const f = await fixture();
  let actual: unknown;
  const decode = f.residency.decodeImage.bind(f.residency);
  const port = createDocumentParseRegionEmbeddingPort({
    provider: f.residency.provider,
    async decodeImage(context, bytes) {
      return (actual = await decode(context, bytes));
    },
  });
  const lease = await port(f.context, input(f));
  expect(lease).toBe(actual);
  expect(lease.result.vectors[0]).toHaveLength(128);
  expect(lease.result.vectors[0]![0]).toBe(1);
  expect(lease.result.inputs[0]).toMatchObject({
    kind: 'extracted-region',
    source: {
      originalSourceRef: { revision: 'parser-before-import' },
      observedMaterialRef: { revision: 'imported-material' },
      originalPageIndex: 0,
      blockId: 'figure',
      member: { name: 'images/figure.png' },
    },
  });
  expect(f.controls.images).toEqual([[{ width: 1, height: 1, channels: 3 }]]);
  expect(f.controls.decodes).toMatchObject([
    { options: { limitInputPixels: 4194304, page: 0, pages: 1, animated: false } },
  ]);
  expect(f.residency.runtime.retainedInputBytes).toBe(3);
  lease.assertCurrent();
  lease.release();
  lease.release();
  expect(f.residency.runtime.retainedInputBytes).toBe(0);
  expect(() => lease.assertCurrent()).toThrow();
});
it('admits canonical global material text and extracted region without a fabricated project identity', async () => {
  const f = await fixture();
  const text = await f.residency.provider.embed(f.global, [
    { kind: 'document', title: '', text: 'retained OCR text' },
  ]);
  expect(text).not.toHaveProperty('projectId');
  expect(text.namespace).toEqual(f.global.namespace);
  const lease = await f.port(f.global, input(f, true));
  expect(lease.result).not.toHaveProperty('projectId');
  expect(sameEmbeddingScope(lease.result, f.global)).toBe(true);
  expect(lease.result.recipe.dimension).toBe(128);
  expect(f.handles).toHaveLength(1);
  lease.release();
});
it('refuses missing global owner authority and project registered pixels in a global request', async () => {
  const f = await fixture();
  await expect(
    f.residency.provider.embed(
      { ...f.global, assertCurrent: undefined } as unknown as GlobalEmbeddingRequestContext,
      [{ kind: 'query', text: 'x' }],
    ),
  ).rejects.toMatchObject({ code: 'invalid-input' });
  await expect(
    f.residency.provider.embed(f.global, [
      {
        kind: 'image',
        source: { projectId: '12345', assetId: 'registered', sourceRevision: 'r' },
        width: 1,
        height: 1,
        rgb: new Uint8Array(3),
      },
    ]),
  ).rejects.toMatchObject({ code: 'invalid-input' });
  expect(f.controls.inferred).toBe(0);
});
it('rejects mismatched region namespace page block token member digest and bytes before decoding', async () => {
  const f = await fixture();
  const changes = [
    (v: DocumentParseRegionEmbeddingInput) => {
      v.proof.namespace = { ...f.global.namespace };
    },
    (v: DocumentParseRegionEmbeddingInput) => {
      v.originalPageIndex = 1;
    },
    (v: DocumentParseRegionEmbeddingInput) => {
      v.blockId = 'other';
    },
    (v: DocumentParseRegionEmbeddingInput) => {
      v.assetToken = 'other';
    },
    (v: DocumentParseRegionEmbeddingInput) => {
      v.member.sha256 = 'b'.repeat(64);
    },
    (v: DocumentParseRegionEmbeddingInput) => {
      v.member.bytes++;
    },
    (v: DocumentParseRegionEmbeddingInput) => {
      v.member.name = '../escape.png';
    },
  ];
  for (const change of changes) {
    const v = input(f);
    change(v);
    await expect(f.port(f.context, v)).rejects.toMatchObject({ code: 'invalid-input' });
  }
  expect(f.controls.decoded).toBe(0);
  expect(f.residency.runtime.retainedInputBytes).toBe(0);
});
it('checks source revocation after decode and releases a failed region acquisition', async () => {
  const f = await fixture();
  f.controls.decodeGate = deferred();
  const pending = f.port(f.context, input(f));
  const rejected = expect(pending).rejects.toThrow('revoked');
  await vi.waitFor(() => expect(f.controls.decoded).toBe(1));
  f.revoke();
  f.controls.decodeGate.resolve();
  await rejected;
  expect(f.controls.inferred).toBe(0);
  expect(f.residency.runtime.retainedInputBytes).toBe(0);
});
it('retains original region identity when caller metadata changes during decode', async () => {
  const f = await fixture();
  f.controls.decodeGate = deferred();
  const v = input(f);
  const pending = f.port(f.context, v);
  await vi.waitFor(() => expect(f.controls.decoded).toBe(1));
  v.blockId = 'mutated';
  v.proof.originalSourceRef.revision = 'mutated';
  f.controls.decodeGate.resolve();
  const lease = await pending;
  expect(lease.result.inputs[0]).toMatchObject({
    source: { blockId: 'figure', originalSourceRef: { revision: 'parser-before-import' } },
  });
  lease.release();
});
it('checks live global owner revocation after numeric await without poisoning the shared model', async () => {
  const f = await fixture();
  f.controls.inferGate = deferred();
  const pending = f.port(f.global, input(f, true));
  const rejected = expect(pending).rejects.toThrow('revoked');
  await vi.waitFor(() => expect(f.controls.inferred).toBe(1));
  f.revoke();
  f.controls.inferGate.resolve();
  await rejected;
  expect(f.residency.runtime.retainedInputBytes).toBe(0);
  expect(f.residency.runtime.state).toBe('ready');
  await expect(
    f.residency.provider.embed(f.context, [{ kind: 'query', text: 'project remains current' }]),
  ).resolves.toMatchObject({ projectId: '12345' });
});
it('keeps exact library and root generations isolated for cancellation and duplicate request identity', async () => {
  const f = await fixture();
  f.controls.inferGate = deferred();
  const first = f.residency.provider.embed(f.global, [{ kind: 'document', title: '', text: 'a' }]);
  const rejected = expect(first).rejects.toThrow('closed');
  await vi.waitFor(() => expect(f.controls.inferred).toBe(1));
  const next = {
    ...f.global,
    namespace: { ...f.global.namespace, libraryGeneration: 2, rootBindingRevision: 2 },
  };
  const second = f.residency.provider.embed(next, [{ kind: 'document', title: '', text: 'b' }]);
  f.residency.cancelProject('global');
  f.residency.cancelScope({ namespace: f.global.namespace }, new Error('closed'));
  await rejected;
  f.controls.inferGate.resolve();
  expect((await second).namespace).toEqual(next.namespace);
  expect(sameEmbeddingScope(f.global, next)).toBe(false);
  expect(
    sameEmbeddingScope(f.global, {
      ...next,
      namespace: { ...f.global.namespace, rootBindingRevision: 2 },
    }),
  ).toBe(false);
});
it('holds cancelled region inference bytes until physical acknowledgement and releases its decoded loan', async () => {
  const f = await fixture();
  f.controls.inferGate = deferred();
  const abort = new AbortController();
  const pending = f.port({ ...f.context, signal: abort.signal }, input(f));
  const rejected = expect(pending).rejects.toThrow('cancelled');
  await vi.waitFor(() => expect(f.controls.inferred).toBe(1));
  abort.abort(new Error('cancelled'));
  await rejected;
  expect(f.residency.runtime.retainedInputBytes).toBe(3);
  expect(f.residency.broker.evidence.retainedBytes).toBeGreaterThan(0);
  f.controls.inferGate.resolve();
  await vi.waitFor(() => expect(f.residency.runtime.retainedInputBytes).toBe(0));
  expect(f.residency.broker.evidence.inflight).toBe(0);
});
it('holds cancelled decode reservations until acknowledgement and never returns a lease', async () => {
  const f = await fixture();
  f.controls.decodeGate = deferred();
  const abort = new AbortController();
  const pending = f.port({ ...f.context, signal: abort.signal }, input(f));
  const rejected = expect(pending).rejects.toThrow('cancelled');
  await vi.waitFor(() => expect(f.controls.decoded).toBe(1));
  abort.abort(new Error('cancelled'));
  await rejected;
  expect(f.residency.runtime.retainedInputBytes).toBe(4);
  f.controls.decodeGate.resolve();
  await vi.waitFor(() => expect(f.residency.runtime.retainedInputBytes).toBe(0));
  expect(f.controls.inferred).toBe(0);
});
it('preserves honest missing model failure after decoding and returns the failed acquisition loan', async () => {
  const f = await fixture();
  state.missingModel = true;
  await expect(f.port(f.context, input(f))).rejects.toThrow('missing actual model');
  expect(f.controls.decoded).toBe(1);
  expect(f.controls.inferred).toBe(0);
  expect(f.residency.runtime.retainedInputBytes).toBe(0);
});
it('preserves project registered image and text APIs on the same carrier', async () => {
  const f = await fixture();
  const image = await f.residency.provider.embed(f.context, [
    {
      kind: 'image',
      source: { projectId: '12345', assetId: 'registered', sourceRevision: 'r' },
      width: 1,
      height: 1,
      rgb: new Uint8Array(3),
    },
  ]);
  expect(image.projectId).toBe('12345');
  expect(image.inputs[0]).toMatchObject({ kind: 'image', source: { assetId: 'registered' } });
  const text = await f.residency.provider.embed(f.context, [
    { kind: 'document', title: 'title', text: 'text' },
  ]);
  expect(text.vectors[0]).toHaveLength(128);
  expect(f.handles).toHaveLength(1);
});
it('preserves encoded pixel and shared retained byte caps in both decode and inference orders', async () => {
  const f = await fixture();
  const v = input(f);
  v.encoded = new Uint8Array(25 * 1024 * 1024 + 1);
  v.member.bytes = v.encoded.length;
  await expect(f.port(f.context, v)).rejects.toMatchObject({ code: 'invalid-input' });
  f.controls.width = 2049;
  f.controls.height = 2048;
  await expect(f.port(f.context, input(f))).rejects.toMatchObject({ code: 'invalid-input' });
  f.controls.width = 2048;
  f.controls.height = 2048;
  const held = [];
  for (let i = 0; i < 7; i++)
    held.push(
      await f.residency.decodeImage({ ...f.context, requestId: 'held-' + i }, input(f).encoded),
    );
  expect(f.residency.runtime.retainedInputBytes).toBe(7 * MAX_RGB_PIXELS * 3);
  await expect(
    f.residency.provider.embed(
      f.context,
      Array.from({ length: 2 }, () => ({
        kind: 'image' as const,
        source: { projectId: '12345', assetId: 'registered', sourceRevision: 'r' },
        width: 2048,
        height: 2048,
        rgb: new Uint8Array(MAX_RGB_PIXELS * 3),
      })),
    ),
  ).rejects.toMatchObject({ code: 'full' });
  held.forEach((lease) => lease.release());
  f.controls.inferGate = deferred();
  const running = f.residency.provider.embed(
    f.context,
    Array.from({ length: 7 }, () => ({
      kind: 'image' as const,
      source: { projectId: '12345', assetId: 'registered', sourceRevision: 'r' },
      width: 2048,
      height: 2048,
      rgb: new Uint8Array(MAX_RGB_PIXELS * 3),
    })),
  );
  await vi.waitFor(() =>
    expect(f.residency.runtime.retainedInputBytes).toBe(7 * MAX_RGB_PIXELS * 3),
  );
  await expect(
    f.residency.decodeImage({ ...f.context, requestId: 'overflow' }, input(f).encoded),
  ).rejects.toMatchObject({ code: 'full' });
  expect(MAX_RETAINED_RGB_BYTES).toBe(100663296);
  f.controls.inferGate.resolve();
  await running;
});
it('retains delivered region current guards through publication and exact owner shutdown', async () => {
  const f = await fixture();
  const lease = await f.port(f.context, input(f));
  let closed = false;
  const closing = f.owner.shutdown().then(() => {
    closed = true;
  });
  await vi.waitFor(() => expect(() => lease.assertCurrent()).toThrow());
  expect(closed).toBe(false);
  expect(f.residency.runtime.retainedInputBytes).toBe(3);
  lease.release();
  await closing;
  expect(f.handles[0]!.exited).toBe(true);
  expect(f.residency.runtime.retainedInputBytes).toBe(0);
});
it('preserves count32 for admitted numeric requests and retained decode leases', async () => {
  const f = await fixture();
  await f.residency.load(f.context);
  f.controls.inferGate = deferred();
  const pending = Array.from({ length: 32 }, (_, i) =>
    f.residency.provider.embed({ ...f.global, requestId: 'bounded-' + i }, [
      { kind: 'query', text: 'x' },
    ]),
  );
  await vi.waitFor(() => expect(f.controls.inferred).toBe(1));
  await expect(
    f.residency.provider.embed({ ...f.global, requestId: 'overflow' }, [
      { kind: 'query', text: 'x' },
    ]),
  ).rejects.toMatchObject({ code: 'full' });
  f.controls.inferGate.resolve();
  await Promise.all(pending);
  const held = [];
  for (let i = 0; i < 32; i++)
    held.push(
      await f.residency.decodeImage({ ...f.context, requestId: 'lease-' + i }, input(f).encoded),
    );
  await expect(f.residency.decodeImage(f.context, input(f).encoded)).rejects.toMatchObject({
    code: 'full',
  });
  held.forEach((lease) => lease.release());
  expect(f.residency.runtime.retainedInputBytes).toBe(0);
});
it('keeps cancelled region native accounting through kill return until positive exact worker exit', async () => {
  const f = await fixture();
  f.controls.inferGate = deferred();
  const abort = new AbortController();
  const pending = f.port({ ...f.context, signal: abort.signal }, input(f));
  const rejected = expect(pending).rejects.toThrow('cancelled');
  await vi.waitFor(() => expect(f.controls.inferred).toBe(1));
  abort.abort(new Error('cancelled'));
  await rejected;
  let retired = false;
  const retirement = f.owner.retireFailed().then(() => {
    retired = true;
  });
  await vi.waitFor(() => expect(f.handles[0]!.killed).toBe(true));
  expect(retired).toBe(false);
  expect(f.residency.runtime.retainedInputBytes).toBe(3);
  expect(f.residency.broker.evidence.retainedBytes).toBeGreaterThan(0);
  f.handles[0]!.exit();
  await retirement;
  await vi.waitFor(() => expect(f.residency.runtime.retainedInputBytes).toBe(0));
  expect(f.residency.broker.evidence.retainedBytes).toBe(0);
});
it('binds compact full inventory parser metadata and exact global owner evidence', async () => {
  const f = await fixture();
  const changes = [
    (v: DocumentParseRegionEmbeddingInput) => {
      v.proof.inventory.digest = 'b'.repeat(64);
    },
    (v: DocumentParseRegionEmbeddingInput) => {
      v.pages.push({ pageIndex: 1, displayPage: 2, blocks: [] });
    },
    (v: DocumentParseRegionEmbeddingInput) => {
      v.proof.artifactMetadata.coverage = 'partial';
    },
    (v: DocumentParseRegionEmbeddingInput) => {
      delete v.proof.artifactMetadata.parserVersion;
    },
    (v: DocumentParseRegionEmbeddingInput) => {
      v.observedMaterialRef.revision = v.proof.originalSourceRef.revision;
    },
    (v: DocumentParseRegionEmbeddingInput) => {
      v.proof.originalSourceRef.globalMaterialOwner!.scope.libraryGeneration++;
    },
    (v: DocumentParseRegionEmbeddingInput) => {
      v.observedMaterialRef.globalMaterialOwner!.scope.rootBindingRevision++;
    },
  ];
  for (const change of changes) {
    const v = input(f, true);
    change(v);
    await expect(f.port(f.global, v)).rejects.toMatchObject({ code: 'invalid-input' });
  }
  expect(f.controls.decoded).toBe(0);
  for (const key of ['storeId', 'libraryId', 'libraryGeneration', 'rootBindingRevision'] as const) {
    const ns = { ...f.global.namespace };
    if (key === 'storeId' || key === 'libraryId') ns[key] += '-other';
    else ns[key]++;
    expect(sameEmbeddingScope(f.global, { namespace: ns })).toBe(false);
  }
});
