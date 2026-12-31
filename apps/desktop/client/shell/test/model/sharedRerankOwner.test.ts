import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ClientRequest, IncomingMessage } from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { files, targets } from './cpuTargetFixtures';
import { createLocalResources } from '@closure/shell-core/core/localResources';
import { createTrustedEmbeddingOwner } from '@closure/pi-runtime-host/model/localEmbedding/owner/factory';
import {
  createEmbeddingWorkerService,
  parseWorkerConfiguration,
} from '@closure/pi-runtime-host/model/localEmbedding/owner/services';
import { createWorkerEndpoint } from '@closure/pi-runtime-host/model/localEmbedding/owner/worker';
import { GTE_GRAPH_BYTES } from '@closure/pi-runtime-host/model/localEmbedding/owner/rerankProxy';
import { RuntimeBroker } from '@closure/pi-runtime-host/model/localEmbedding/owner/broker';
import {
  PROTOCOL,
  routeOf,
  type ObservationMessage,
  type OwnedTransport,
  type ReplyMessage,
  type TransportEvent,
  type WorkMessage,
} from '@closure/pi-runtime-host/model/localEmbedding/owner/protocol';
import { LocalRerankerProvider } from '@closure/pi-runtime-host/model/localReranker/provider';
import { LocalRerankCleanupError } from '@closure/shell-core/model/localReranker/types';
import { EmbeddingSettings } from '../../main/model/embeddingSettings';
import { ARTIFACT_ID } from '@closure/storage-engine/model/localEmbedding/catalog';
import { RerankerResources } from '../../main/model/rerankerResources';
import type {
  ArtifactStoreOptions,
  ArtifactStoreSnapshot,
} from '@closure/pi-runtime-host/model/localEmbedding/artifactStore';
import type { UtilityLauncher } from '@closure/pi-runtime-host/model/localEmbedding/owner/transports';
import type { VectorIntegrationOwner } from '../../main/db/vectorIntegration';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((yes) => {
    resolve = yes;
  });
  return { promise, resolve };
}
const state = vi.hoisted(() => ({
  catalogs: [] as unknown[],
  embeddingLookups: 0,
  modelDirectory: '',
  backend: 'remote' as 'local' | 'remote',
}));
const tiny = vi.hoisted(() => ({
  'onnx/model_quantized.onnx': 'TEST GTE graph',
  'tokenizer.json': '{}',
  'config.json': '{}',
  'tokenizer_config.json': '{}',
  'special_tokens_map.json': '{}',
}));
vi.mock('@closure/pi-runtime-host/model/localReranker/catalog', async () => {
  const { createHash } = await import('node:crypto');
  return {
    GTE_MODEL: 'TEST/gte',
    GTE_REVISION: 'TEST-fixed',
    GTE_FILES: Object.entries(tiny).map(([path, body]) => ({
      path,
      size: Buffer.byteLength(body),
      sha256: createHash('sha256').update(body).digest('hex'),
    })),
  };
});
vi.mock('@closure/pi-runtime-host/model/localEmbedding/owner/runtimeCatalog', () => ({
  getEmbeddingRuntimeCatalogs: () => state.catalogs,
}));
vi.mock('@closure/pi-runtime-host/model/localEmbedding/artifacts', () => ({
  verifyArtifactsForLoad: async (directory: string) => ({ directory, async assertUnchanged() {} }),
}));
vi.mock('../../main/db/vectorIntegration', () => ({
  stopVectorIntegrationAdmission() {},
  vectorIntegrationAvailable: () => false,
}));
vi.mock('../../main/ipc/modelGatewayIpc', () => ({
  resolveEmbeddingModel: () => null,
  resolveModel: () => null,
}));
vi.mock('@closure/shell-core/logger', () => ({ getLogger: () => ({ warn: vi.fn() }) }));
vi.mock('@closure/model-protocols', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@closure/model-protocols')>()),
  generateEmbeddings: () => {
    throw new Error('TEST no HTTP');
  },
}));
vi.mock('@closure/pi-runtime-host/model/localEmbedding/artifactStore', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@closure/pi-runtime-host/model/localEmbedding/artifactStore')>();
  const { ARTIFACT_ID: embedArtifactId } = await import(
    '@closure/storage-engine/model/localEmbedding/catalog'
  );
  return {
    ...actual,
    ArtifactStore: class extends actual.ArtifactStore {
      constructor(private readonly fixtureOptions: ArtifactStoreOptions) {
        super(fixtureOptions);
      }
      override subscribe(listener: (snapshot: Readonly<ArtifactStoreSnapshot>) => void) {
        return this.fixtureOptions.family === 'reranker' ? super.subscribe(listener) : () => {};
      }
      override get snapshot(): Readonly<ArtifactStoreSnapshot> {
        return this.fixtureOptions.family === 'reranker'
          ? super.snapshot
          : {
              phase: 'downloaded',
              operationId: null,
              catalogId: embedArtifactId,
              totalFiles: 12,
              totalBytes: 0,
              verifiedFiles: 12,
              receivedBytes: null,
              errorCode: null,
              canRetry: false,
            };
      }
      override async getVerifiedDirectory() {
        if (this.fixtureOptions.family === 'reranker') return super.getVerifiedDirectory();
        state.embeddingLookups++;
        return state.modelDirectory;
      }
    },
  };
});

interface Controls {
  loadGate?: ReturnType<typeof deferred>;
  scoreGate?: ReturnType<typeof deferred>;
  releaseGate?: ReturnType<typeof deferred>;
  failRelease?: boolean;
  invalidateAfterLoad?: () => Promise<void>;
  loaded: ReturnType<typeof deferred>;
  scoring: ReturnType<typeof deferred>;
  releasing: ReturnType<typeof deferred>;
  loads: unknown[];
  releases: number;
  tensorDisposals: number;
}
const ortEntry = `// TEST-only raw CPU carrier. No native library is imported.
export const env={versions:{node:'1.31.1'}};
export class Tensor {constructor(type,data,dims){Object.assign(this,{type,data,dims})} dispose(){globalThis.__TEST_GTE.tensorDisposals++}}
export const InferenceSession={async create(graph,options){const c=globalThis.__TEST_GTE;c.loads.push({graph:[...graph],options});c.loaded.resolve();if(c.loadGate)await c.loadGate.promise;await c.invalidateAfterLoad?.();
return {inputNames:['input_ids'],outputNames:['logits'],inputMetadata:[{name:'input_ids',isTensor:true,type:'int64'}],
async run(feeds){c.scoring.resolve();if(c.scoreGate)await c.scoreGate.promise;const n=feeds.input_ids.dims[0];return {logits:new Tensor('float32',Float32Array.from([2.5,-1,4,0].slice(0,n)),[n,1])}},
async release(){c.releasing.resolve();if(c.releaseGate)await c.releaseGate.promise;c.releases++;if(c.failRelease)throw new Error('TEST uncertain native release')}}}};
`;
const tokenizerEntry = `
export const AutoTokenizer={from_pretrained:async()=>((query,options)=>{const paired=options.text_pair;
const q=Array.isArray(query)?query:[query],d=Array.isArray(paired)?paired:q.map(()=>paired??'');
const n=Math.max(...q.map((s,i)=>s.length+d[i].length+(paired===undefined?0:3)),1);
return {input_ids:{type:'int64',data:new BigInt64Array(q.length*n),dims:[q.length,n]}}})};
`;
const roots = new Set<string>();
afterEach(async () => {
  for (const root of roots) {
    if (
      path.dirname(path.resolve(root)) !== path.resolve(tmpdir()) ||
      !path.basename(root).startsWith('TEST-shared-owner-')
    )
      throw new Error('TEST cleanup escaped owned root');
    await rm(root, { recursive: true, force: true });
    roots.delete(root);
  }
  Reflect.deleteProperty(globalThis, '__TEST_GTE');
});
const hostTarget =
  targets.find((t) => t.platform === process.platform && t.arch === process.arch) ?? targets[0]!;
async function fixture(model = true, classStyle = false) {
  const root = await mkdtemp(path.join(tmpdir(), 'TEST-shared-owner-'));
  roots.add(root);
  const runtime = path.join(root, 'runtime'),
    entries = files(hostTarget);
  const entry = 'node_modules/@huggingface/transformers/dist/transformers.node.mjs';
  entries.set(entry, entries.get(entry)! + tokenizerEntry);
  entries.set('node_modules/onnxruntime-node/package.json', '{"type":"module"}');
  entries.set(
    'node_modules/onnxruntime-node/dist/index.js',
    classStyle
      ? ortEntry.replace(
          'export const InferenceSession={async create',
          'export class InferenceSession {static async create',
        )
      : ortEntry,
  );
  const catalog = Object.freeze({
    ...hostTarget,
    entry,
    missingArtifacts: [],
    files: [...entries].map(([path, body]) => ({
      path,
      size: Buffer.byteLength(body),
      sha256: createHash('sha256').update(body).digest('hex'),
    })),
  });
  state.catalogs.splice(0, state.catalogs.length, catalog);
  for (const [name, body] of entries) {
    const target = path.join(runtime, name);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, body);
  }
  if (model)
    for (const [name, body] of Object.entries(tiny)) {
      const target = path.join(root, 'reranker', name);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, body);
    }
  const controls: Controls = {
    loaded: deferred(),
    scoring: deferred(),
    releasing: deferred(),
    loads: [],
    releases: 0,
    tensorDisposals: 0,
  };
  Object.assign(globalThis, { __TEST_GTE: controls });
  const resources = createLocalResources(),
    handles: Array<ReturnType<typeof handle>> = [];
  let holdCount: ReturnType<typeof deferred> | undefined;
  let holdInitialize: ReturnType<typeof deferred> | undefined;
  let mutate: ((reply: ReplyMessage) => void) | undefined;
  let afterReply: ((reply: ReplyMessage) => void) | undefined;
  const replies = new Map<string, ReturnType<typeof deferred>>();
  function handle(args: string[]) {
    const configuration = parseWorkerConfiguration(args[0]);
    const child = Object.assign(new EventEmitter(), {
      kills: 0,
      closed: false,
      retired: deferred(),
      postMessage(message: unknown) {
        queueMicrotask(() => endpoint.receive(structuredClone(message)));
      },
      kill() {
        child.kills++;
        child.retired.resolve();
      },
      exit() {
        child.closed = true;
        child.emit('exit', 1);
      },
    });
    const endpoint = createWorkerEndpoint(
      {
        async reply(message) {
          replies.get(message.operation)?.resolve();
          if (message.operation === 'rerank-count' && holdCount) await holdCount.promise;
          if (message.operation === 'initialize' && holdInitialize) await holdInitialize.promise;
          const reply = structuredClone(message);
          mutate?.(reply);
          child.emit('message', reply);
          afterReply?.(reply);
        },
        observe(message) {
          child.emit('message', structuredClone(message));
        },
        fault(error) {
          child.emit('message', { kind: 'fault', message: String(error) });
        },
        close() {
          child.closed = true;
          child.emit('exit', 0);
        },
      },
      createEmbeddingWorkerService(configuration, (reason) => Promise.reject(reason)),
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
    dimension: 768,
    selectionRevision: 'embedding-selection',
    workerEntry: path.join(root, 'TEST-worker.cjs'),
    runtimeDirectory: runtime,
    modelDirectory: path.join(root, 'embedding-model'),
  });
  state.modelDirectory = path.join(root, 'embedding-model');
  state.embeddingLookups = 0;
  const context = {
    projectId: 'TEST-work',
    requestId: 'TEST-request',
    logicalQueryId: 'TEST-query',
    selectionRevision: 'rerank-assignment',
    priority: 'foreground' as const,
  };
  const embedding = {
    ...context,
    selectionRevision: 'embedding-selection',
    indexGeneration: 'TEST-generation',
  };
  return {
    root,
    runtime,
    resources,
    utility,
    owner,
    controls,
    handles,
    context,
    embedding,
    holdCount(gate: ReturnType<typeof deferred>) {
      holdCount = gate;
    },
    mutate(value: (reply: ReplyMessage) => void) {
      mutate = value;
    },
    afterReply(value: (reply: ReplyMessage) => void) {
      afterReply = value;
    },
    holdInitialize(gate: ReturnType<typeof deferred>) {
      holdInitialize = gate;
    },
    nextReply(operation: string) {
      const gate = deferred();
      replies.set(operation, gate);
      return gate.promise;
    },
    async close() {
      controls.loadGate?.resolve();
      controls.scoreGate?.resolve();
      controls.releaseGate?.resolve();
      holdCount?.resolve();
      holdInitialize?.resolve();
      for (const child of handles) if (child.kills && !child.closed) child.exit();
      if (owner.residency && !owner.residency.broker.settled) await owner.shutdown();
      resources.seal();
      await resources.drain();
    },
  };
}
function settings(f: Awaited<ReturnType<typeof fixture>>) {
  return new EmbeddingSettings({
    packageRoot: state.modelDirectory,
    writableRoot: path.join(f.root, 'embedding-writable'),
    rerankerWritableRoot: path.join(f.root, 'rerank-writable'),
    runtimeDirectory: f.runtime,
    workerEntry: path.join(f.root, 'worker.cjs'),
    vectorDirectory: path.join(f.root, 'vectors'),
    resources: f.resources,
    utility: f.utility,
    readConfig: () => ({ keys: [], embeddingBackend: 'remote' }),
    retireVector: async () => {},
    publishedVectorOwner: () => undefined,
    prepareVector: () => {
      throw new Error('TEST resource command must not activate embedding');
    },
  });
}
function transfer(hold = false) {
  const requested: string[] = [],
    started = deferred();
  let response: PassThrough | undefined;
  const request: NonNullable<ArtifactStoreOptions['request']> = (url, listener) => {
    requested.push(url.href);
    const file = Object.keys(tiny).find((name) => url.pathname.endsWith('/' + name));
    if (!file) throw new Error('TEST unexpected fixed file URL');
    const body = Buffer.from(tiny[file as keyof typeof tiny]);
    const carrier = Object.assign(new EventEmitter(), {
      destroyed: false,
      destroy(error?: Error) {
        if (!carrier.destroyed) {
          carrier.destroyed = true;
          if (error) carrier.emit('error', error);
          queueMicrotask(() => carrier.emit('close'));
        }
        return carrier;
      },
    });
    queueMicrotask(() => {
      response = new PassThrough();
      Object.assign(response, {
        statusCode: 200,
        headers: { 'content-length': String(body.length) },
      });
      listener(response as unknown as IncomingMessage);
      response.write(hold ? body.subarray(0, 1) : body);
      if (!hold) response.end();
      started.resolve();
    });
    return carrier as unknown as ClientRequest;
  };
  return {
    request,
    requested,
    started,
    release() {
      response?.end();
    },
  };
}
const frontier = async () => {
  for (let i = 0; i < 12; i++) await Promise.resolve();
};

it('correlates native dispatch and return observations before accepting the score settlement', async () => {
  let deliver!: (event: TransportEvent) => void, request!: WorkMessage;
  const transport: OwnedTransport = {
    send(message) {
      if (message.kind === 'request') request = message;
    },
    listen(listener) {
      deliver = listener;
      return () => {};
    },
    retire() {
      throw new Error('TEST unexpected retirement');
    },
  };
  const broker = new RuntimeBroker(transport, 1),
    observed: Array<readonly [string, number?]> = [];
  const work = broker.request('rerank-score', { query: 'q', documents: ['a', 'b'] }, undefined, 2, {
    onDispatch() {
      observed.push(['dispatch']);
    },
    onReturned(count) {
      observed.push(['returned', count]);
    },
  });
  deliver({
    kind: 'message',
    value: { ...routeOf(request), kind: 'observation', observation: 'rerank-score-dispatch' },
  });
  expect(observed).toEqual([['dispatch']]);
  deliver({
    kind: 'message',
    value: {
      ...routeOf(request),
      kind: 'observation',
      observation: 'rerank-score-returned',
      count: 2,
    },
  });
  expect(observed).toEqual([['dispatch'], ['returned', 2]]);
  deliver({
    kind: 'message',
    value: { ...routeOf(request), kind: 'settled', outcome: { ok: true, value: [2.5, -1] } },
  });
  await expect(work).resolves.toEqual([2.5, -1]);
});

it('emits worker-local score observations as correlated typed events without serializing callbacks', async () => {
  const observations: ObservationMessage[] = [],
    replies: ReplyMessage[] = [];
  const endpoint = createWorkerEndpoint(
    {
      async reply(message) {
        replies.push(message);
      },
      observe(message) {
        observations.push(message);
      },
      fault(error) {
        throw error;
      },
      close() {},
    },
    {
      async initialize() {
        return { build: { target: 'TEST' } };
      },
      async perform(operation, _payload, request, _signal, observe) {
        if (operation !== 'rerank-score') throw new Error('TEST unexpected operation');
        observe({ observation: 'rerank-score-dispatch' });
        observe({ observation: 'rerank-score-returned', count: 2 });
        return { session: request.session, operation, value: [2.5, -1] };
      },
      async dispose() {},
    },
  );
  const route = { protocol: PROTOCOL, session: 'TEST-session', epoch: 1 } as const;
  endpoint.receive({
    ...route,
    kind: 'request',
    physical: 1,
    operation: 'initialize',
    payload: null,
  });
  await frontier();
  endpoint.receive({
    ...route,
    kind: 'request',
    physical: 2,
    operation: 'rerank-score',
    payload: { sessionId: 'TEST-session' },
  });
  await frontier();
  expect(
    observations.map((value) => [
      value.physical,
      value.observation,
      'count' in value ? value.count : undefined,
    ]),
  ).toEqual([
    [2, 'rerank-score-dispatch', undefined],
    [2, 'rerank-score-returned', 2],
  ]);
  expect(replies.at(-1)).toMatchObject({ physical: 2, kind: 'settled', outcome: { ok: true } });
});

it('shares one real factory carrier and finite lanes for embedding plus verified tiny GTE CPU load count score and disposal', async () => {
  const f = await fixture();
  try {
    const residency = await f.owner.open();
    await residency.load(f.embedding);
    const provider = new LocalRerankerProvider(
      residency.rerankBackend,
      f.resources,
      'rerank-assignment',
    );
    await provider.withSession(f.context, async (session, signal) => {
      expect(await session.tokenizer.count('abc', signal)).toBe(3);
      expect(await session.tokenizer.countPair('q', 'doc', signal)).toBe(7);
    });
    expect(residency.broker.evidence.retainedBytes).toBe(GTE_GRAPH_BYTES);
    const observed: Array<readonly [string, number?]> = [];
    const scored = await provider.score(
      f.context,
      'q',
      ['doc', 'other'],
      () => observed.push(['dispatch']),
      (count) => observed.push(['returned', count]),
    );
    expect(scored).toEqual([2.5, -1]);
    expect(observed).toEqual([['dispatch'], ['returned', 2]]);
    expect(f.controls.loads).toEqual([
      {
        graph: [...Buffer.from(tiny['onnx/model_quantized.onnx'])],
        options: {
          enableCpuMemArena: false,
          enableMemPattern: false,
          executionProviders: ['cpu'],
          intraOpNumThreads: 1,
          interOpNumThreads: 1,
          executionMode: 'sequential',
        },
      },
    ]);
    expect(f.handles).toHaveLength(1);
    await provider.unload();
    expect(f.controls.releases).toBe(1);
    expect(residency.broker.evidence.retainedBytes).toBe(0);
    expect(
      (
        await residency.provider.embed(f.embedding, [
          { kind: 'query', text: 'embedding still current' },
        ])
      ).vectors[0]![0],
    ).toBe(1);
  } finally {
    await f.close();
  }
});
it('keeps missing and bad fixed GTE artifacts as refusal before native construction while preserving the embedding carrier', async () => {
  for (const bad of [false, true]) {
    const f = await fixture(bad);
    try {
      if (bad) await writeFile(path.join(f.root, 'reranker/tokenizer.json'), '[]');
      const residency = await f.owner.open();
      await residency.load(f.embedding);
      await expect(
        f.resources.runPhysical(
          { requestId: 'TEST-refusal', resource: 'load', priority: 'foreground' },
          (signal) => residency.rerankBackend.load(signal),
        ),
      ).rejects.toMatchObject({ code: 'artifact-invalid' });
      expect(f.controls.loads).toHaveLength(0);
      expect(f.handles[0]!.kills).toBe(0);
      expect(residency.broker.evidence).toMatchObject({
        state: 'active',
        inflight: 0,
        retainedBytes: 0,
      });
      expect(
        (
          await residency.provider.embed(f.embedding, [
            { kind: 'query', text: 'after model refusal' },
          ])
        ).vectors[0]![0],
      ).toBe(1);
    } finally {
      await f.close();
    }
  }
});
it('retains cancelled native GTE load graph capacity and late acknowledgment until the exact retained carrier exits', async () => {
  const f = await fixture();
  try {
    const residency = await f.owner.open(),
      abort = new AbortController();
    f.controls.loadGate = deferred();
    const reply = f.nextReply('rerank-load');
    const load = f.resources.runPhysical(
      {
        requestId: 'TEST-load-cancel',
        resource: 'load',
        priority: 'foreground',
        signal: abort.signal,
      },
      (signal) => residency.rerankBackend.load(signal),
    );
    void load.catch(() => {});
    await f.controls.loaded.promise;
    abort.abort(new Error('TEST cancel load'));
    await expect(load).rejects.toThrow('TEST cancel load');
    expect(f.handles[0]!.kills).toBe(1);
    let successor = false;
    const next = f.resources.runPhysical(
      { requestId: 'TEST-load-successor', resource: 'load', priority: 'foreground' },
      async () => {
        successor = true;
      },
    );
    f.controls.loadGate.resolve();
    await reply;
    await frontier();
    expect(successor).toBe(false);
    expect(residency.broker.evidence).toMatchObject({
      inflight: 1,
      retainedBytes: GTE_GRAPH_BYTES,
    });
    f.handles[0]!.exit();
    await next;
    expect(successor).toBe(true);
    expect(residency.broker.evidence.retainedBytes).toBe(0);
    await expect(residency.rerankBackend.load(new AbortController().signal)).rejects.toMatchObject({
      code: 'unavailable',
    });
  } finally {
    await f.close();
  }
});
it('keeps failed unpublished-load cleanup sticky in provider unload and joins the exact worker exit once', async () => {
  const f = await fixture();
  try {
    f.controls.failRelease = true;
    f.controls.invalidateAfterLoad = () =>
      writeFile(path.join(f.root, 'reranker/tokenizer.json'), '[]');
    const residency = await f.owner.open(),
      provider = new LocalRerankerProvider(
        residency.rerankBackend,
        f.resources,
        'rerank-assignment',
      );
    let failed = false;
    const load = provider.prepare(f.context).catch((error) => {
      failed = true;
      throw error;
    });
    await f.handles[0]!.retired.promise;
    await frontier();
    expect(failed).toBe(false);
    expect(f.handles[0]!.kills).toBe(1);
    expect(f.controls.releases).toBe(1);
    f.handles[0]!.exit();
    await expect(load).rejects.toBeInstanceOf(LocalRerankCleanupError);
    await expect(provider.unload()).rejects.toBeInstanceOf(LocalRerankCleanupError);
    expect(f.controls.releases).toBe(1);
  } finally {
    await f.close();
  }
});
it('holds actual score and early disposal through cancellation kill return late ack and exact exit and invalidates embedding peers', async () => {
  const f = await fixture();
  try {
    const residency = await f.owner.open();
    await residency.load(f.embedding);
    const session = await f.resources.runPhysical(
      { requestId: 'TEST-load', resource: 'load', priority: 'foreground' },
      (s) => residency.rerankBackend.load(s),
    );
    const abort = new AbortController();
    f.controls.scoreGate = deferred();
    const reply = f.nextReply('rerank-score');
    const score = f.resources.runPhysical(
      {
        requestId: 'TEST-score',
        resource: 'execute',
        priority: 'foreground',
        signal: abort.signal,
      },
      (s) => session.score('q', ['doc'], s),
    );
    void score.catch(() => {});
    await f.controls.scoring.promise;
    abort.abort(new Error('TEST cancel score'));
    await expect(score).rejects.toThrow('TEST cancel score');
    let disposed = false;
    const disposal = f.resources
      .runPhysical(
        { requestId: 'TEST-early-dispose', resource: 'load', priority: 'foreground' },
        () => session.dispose(),
      )
      .then(() => {
        disposed = true;
      });
    let nextEntered = false;
    const next = f.resources.runPhysical(
      { requestId: 'TEST-score-successor', resource: 'execute', priority: 'foreground' },
      async () => {
        nextEntered = true;
      },
    );
    f.controls.scoreGate.resolve();
    await reply;
    await frontier();
    expect(disposed).toBe(false);
    expect(nextEntered).toBe(false);
    expect(f.handles[0]!.kills).toBe(1);
    expect(residency.broker.evidence.retainedBytes).toBeGreaterThanOrEqual(GTE_GRAPH_BYTES);
    await expect(
      residency.provider.embed(f.embedding, [{ kind: 'query', text: 'retired peer' }]),
    ).rejects.toMatchObject({ code: 'fresh-process-required' });
    f.handles[0]!.exit();
    await Promise.all([next, disposal]);
    expect(disposed).toBe(true);
    expect(nextEntered).toBe(true);
  } finally {
    await f.close();
  }
});
it('forwards actual window-count cancellation and keeps its physical execute callback held through exact exit', async () => {
  const f = await fixture();
  try {
    const residency = await f.owner.open(),
      provider = new LocalRerankerProvider(
        residency.rerankBackend,
        f.resources,
        'rerank-assignment',
      );
    await provider.prepare(f.context);
    const gate = deferred();
    f.holdCount(gate);
    const reply = f.nextReply('rerank-count');
    const abort = new AbortController();
    const work = provider.withSession({ ...f.context, signal: abort.signal }, (session, signal) =>
      session.tokenizer.countPair('q', 'doc', signal),
    );
    void work.catch(() => {});
    await reply;
    abort.abort(new Error('TEST cancel count'));
    await expect(work).rejects.toThrow('TEST cancel count');
    let disposed = false;
    const unload = provider.unload().then(() => {
      disposed = true;
    });
    let nextEntered = false;
    const next = f.resources.runPhysical(
      { requestId: 'TEST-count-successor', resource: 'execute', priority: 'foreground' },
      async () => {
        nextEntered = true;
      },
    );
    gate.resolve();
    await frontier();
    expect(nextEntered).toBe(false);
    expect(disposed).toBe(false);
    expect(f.handles[0]!.kills).toBe(1);
    f.handles[0]!.exit();
    await Promise.all([next, unload]);
    expect(residency.broker.evidence.retainedBytes).toBe(0);
  } finally {
    await f.close();
  }
});
it('refuses stale session identities malformed counts scores and routed epochs and joins retirement before returning', async () => {
  for (const kind of ['load', 'count', 'score', 'epoch']) {
    const f = await fixture();
    try {
      const residency = await f.owner.open();
      if (kind === 'load')
        f.mutate((reply) => {
          if (reply.operation === 'rerank-load' && reply.outcome.ok)
            (reply.outcome.value as { sessionId: string }).sessionId = 'TEST-old-session';
        });
      const load = f.resources.runPhysical(
        { requestId: 'TEST-load', resource: 'load', priority: 'foreground' },
        (s) => residency.rerankBackend.load(s),
      );
      void load.catch(() => {});
      let operation: Promise<unknown> = load;
      if (kind !== 'load') {
        const session = await load;
        f.mutate((reply) => {
          if (reply.operation === (kind === 'count' ? 'rerank-count' : 'rerank-score')) {
            if (kind === 'epoch') reply.epoch++;
            else reply.outcome = { ok: true, value: kind === 'count' ? NaN : [NaN] };
          }
        });
        operation = f.resources.runPhysical<unknown>(
          { requestId: 'TEST-invalid-result', resource: 'execute', priority: 'foreground' },
          (s) =>
            kind === 'count' ? session.tokenizer.count('q', s) : session.score('q', ['doc'], s),
        );
        void operation.catch(() => {});
      }
      // Event-driven wait for the controlled carrier retirement, without a timeout or retry.
      await f.handles[0]!.retired.promise;
      let settled = false;
      void operation.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );
      await frontier();
      expect(settled).toBe(false);
      f.handles[0]!.exit();
      await expect(operation).rejects.toMatchObject({ code: 'fresh-process-required' });
    } finally {
      await f.close();
    }
  }
});
it('keeps the model graph lease and disposal handle until the actual GTE release settles', async () => {
  const f = await fixture();
  try {
    const residency = await f.owner.open();
    const session = await f.resources.runPhysical(
      { requestId: 'TEST-load-disposal', resource: 'load', priority: 'foreground' },
      (s) => residency.rerankBackend.load(s),
    );
    f.controls.releaseGate = deferred();
    let disposed = false;
    const disposal = f.resources
      .runPhysical({ requestId: 'TEST-disposal', resource: 'load', priority: 'foreground' }, () =>
        session.dispose(),
      )
      .then(() => {
        disposed = true;
      });
    await f.controls.releasing.promise;
    expect(disposed).toBe(false);
    expect(residency.broker.evidence.retainedBytes).toBe(GTE_GRAPH_BYTES);
    await expect(session.tokenizer.count('late count')).rejects.toMatchObject({
      code: 'unavailable',
    });
    f.controls.releaseGate.resolve();
    await disposal;
    expect(f.controls.releases).toBe(1);
    expect(residency.broker.evidence.retainedBytes).toBe(0);
  } finally {
    await f.close();
  }
});
it('exposes the production Main binding with the identical resource pool and no twelve-artifact embedding load for remote embedding', async () => {
  const f = await fixture();
  let service: EmbeddingSettings | undefined;
  try {
    let published: VectorIntegrationOwner | undefined;
    state.backend = 'remote';
    service = new EmbeddingSettings({
      packageRoot: state.modelDirectory,
      writableRoot: path.join(f.root, 'writable'),
      runtimeDirectory: f.runtime,
      workerEntry: path.join(f.root, 'worker.cjs'),
      vectorDirectory: path.join(f.root, 'vectors'),
      resources: f.resources,
      utility: f.utility,
      readConfig: () => ({ keys: [], embeddingBackend: state.backend }),
      retireVector: async (owner) => {
        await owner.unload();
        if (published === owner) published = undefined;
      },
      publishedVectorOwner: () => published,
      prepareVector(owner) {
        published = owner;
        return { kind: 'initial-provider', owner };
      },
    });
    const first = await service.acquireLocalRerankBackend(),
      again = await service.acquireLocalRerankBackend();
    expect(first.resources).toBe(f.resources);
    expect(typeof again.backend.load).toBe('function');
    expect(state.embeddingLookups).toBe(0);
    expect(f.handles).toHaveLength(1);
    const provider = new LocalRerankerProvider(
      first.backend,
      first.resources,
      'real-main-assignment',
    );
    expect(
      await provider.score(
        { ...f.context, selectionRevision: 'real-main-assignment' },
        'q',
        ['doc', 'two'],
        () => {},
        () => {},
      ),
    ).toEqual([2.5, -1]);
    await provider.unload();
    // A local embedding activation settles the runtime-only host before creating its replacement.
    state.backend = 'local';
    service.configurationChanged();
    const gate = deferred(),
      initializing = f.nextReply('initialize');
    f.holdInitialize(gate);
    const activating = service.command({
      action: 'load',
      catalogId: ARTIFACT_ID,
      selectionRevision: service.snapshot.selectionRevision,
    });
    await initializing;
    await expect(service.acquireLocalRerankBackend()).rejects.toMatchObject({
      code: 'unavailable',
    });
    gate.resolve();
    const result = await activating;
    expect(result.ok).toBe(true);
    expect(f.handles).toHaveLength(2);
    expect(f.handles[0]!.closed).toBe(true);
    expect(f.handles[1]!.closed).toBe(false);
    const shared = await service.acquireLocalRerankBackend();
    expect(shared.resources).toBe(f.resources);
    expect(f.handles).toHaveLength(2);
    await expect(first.backend.load(new AbortController().signal)).rejects.toMatchObject({
      code: 'unavailable',
    });
    if (published) await published.unload();
    await service.prepareQuit();
    await service.finishQuit();
    service = undefined;
  } finally {
    if (service) {
      await service.prepareQuit();
      await service.finishQuit();
    }
    await f.close();
  }
});

it('implements real resource inspect load score unload and changed snapshots on the single production Main carrier', async () => {
  const f = await fixture(),
    core = settings(f),
    service = new RerankerResources({
      core,
      packageRoot: path.join(f.root, 'reranker'),
      writableRoot: path.join(f.root, 'rerank-writable'),
      offline: false,
    });
  const states: string[] = [],
    unsubscribe = service.subscribe((snapshot) => states.push(snapshot.state));
  try {
    expect(service.snapshot).toMatchObject({ files: 'unknown', runtimeAvailable: null });
    expect(await service.read()).toMatchObject({
      state: 'ready',
      files: 'retained',
      runtimeAvailable: true,
      offline: false,
      operationId: null,
      fileCount: 5,
    });
    expect(f.handles).toHaveLength(0);
    expect(state.embeddingLookups).toBe(0);
    const loaded = await service.command({ action: 'load' });
    expect(loaded).toMatchObject({
      ok: true,
      status: { state: 'loaded', runtimeAvailable: true, files: 'retained' },
    });
    const provider = service.currentProvider!;
    expect(provider).toBeDefined();
    expect(
      await provider.score(
        { ...f.context, selectionRevision: provider.selectionRevision },
        'q',
        ['doc'],
        () => {},
        () => {},
      ),
    ).toEqual([2.5]);
    expect(await service.command({ action: 'unload' })).toMatchObject({
      ok: true,
      status: { state: 'ready' },
    });
    expect(service.currentProvider).toBeUndefined();
    expect(f.controls.releases).toBe(1);
    expect(f.handles).toHaveLength(1);
    expect((await core.acquireLocalRerankBackend()).isCurrent()).toBe(true);
    expect(states).toContain('loading');
    expect(states).toContain('loaded');
    unsubscribe();
  } finally {
    await service.close();
    await core.prepareQuit();
    await core.finishQuit();
    await f.close();
  }
});
it('downloads only the locked GTE inventory on explicit request and loads its verified writable root without embedding artifacts', async () => {
  const f = await fixture(false),
    core = settings(f),
    network = transfer(),
    service = new RerankerResources({
      core,
      packageRoot: path.join(f.root, 'reranker'),
      writableRoot: path.join(f.root, 'rerank-writable'),
      offline: false,
      request: network.request,
    });
  try {
    expect(await service.read()).toMatchObject({
      state: 'missing',
      files: 'missing',
      runtimeAvailable: true,
    });
    const downloaded = await service.command({ action: 'download' });
    expect(downloaded).toMatchObject({
      ok: true,
      status: {
        state: 'ready',
        files: 'retained',
        operationId: null,
        receivedBytes: Object.values(tiny).reduce((n, s) => n + Buffer.byteLength(s), 0),
      },
    });
    expect(
      network.requested.map((u) => u.replace('https://hf-mirror.com/', 'https://huggingface.co/')),
    ).toEqual(
      Object.keys(tiny).map((file) => 'https://huggingface.co/TEST/gte/resolve/TEST-fixed/' + file),
    );
    expect(f.handles).toHaveLength(0);
    expect(state.embeddingLookups).toBe(0);
    expect((await service.command({ action: 'load' })).ok).toBe(true);
    expect(f.controls.loads).toHaveLength(1);
    expect(f.handles).toHaveLength(1);
  } finally {
    await service.close();
    await core.prepareQuit();
    await core.finishQuit();
    await f.close();
  }
});
it('matches cancel-download to the actual transfer identity and retains observed partial bytes without native startup', async () => {
  const f = await fixture(false),
    core = settings(f),
    network = transfer(true),
    service = new RerankerResources({
      core,
      packageRoot: path.join(f.root, 'reranker'),
      writableRoot: path.join(f.root, 'rerank-writable'),
      offline: false,
      request: network.request,
    });
  try {
    const observed = deferred();
    service.subscribe((snapshot) => {
      if ((snapshot.receivedBytes ?? 0) > 0) observed.resolve();
    });
    const download = service.command({ action: 'download' });
    await observed.promise;
    expect(service.snapshot).toMatchObject({
      state: 'downloading',
      files: 'retained',
      receivedBytes: 1,
    });
    const operationId = service.snapshot.operationId!;
    expect(operationId).toBeTruthy();
    expect(
      await service.command({ action: 'cancel-download', operationId: 'different-transfer' }),
    ).toMatchObject({ ok: false, error: 'artifact-operation-not-current' });
    expect((await service.command({ action: 'cancel-download', operationId })).ok).toBe(true);
    expect(await download).toMatchObject({
      ok: false,
      error: 'artifact-cancelled',
      status: { operationId: null, files: 'retained' },
    });
    expect(f.handles).toHaveLength(0);
    expect(network.requested).toHaveLength(1);
  } finally {
    network.release();
    await service.close();
    await core.prepareQuit();
    await core.finishQuit();
    await f.close();
  }
});
it('honors Main download policy and retries actual failed verification without destroying a healthy shared carrier', async () => {
  const f = await fixture(),
    core = settings(f),
    network = transfer(),
    service = new RerankerResources({
      core,
      packageRoot: path.join(f.root, 'reranker'),
      writableRoot: path.join(f.root, 'rerank-writable'),
      offline: true,
      request: network.request,
    });
  try {
    const binding = await core.acquireLocalRerankBackend();
    expect(await service.command({ action: 'download' })).toMatchObject({
      ok: false,
      error: 'offline-download-disabled',
      status: { offline: true },
    });
    expect(network.requested).toHaveLength(0);
    await writeFile(path.join(f.root, 'reranker/tokenizer.json'), '[]');
    expect((await service.command({ action: 'inspect' })).ok).toBe(false);
    expect(binding.isCurrent()).toBe(true);
    expect(f.handles[0]!.kills).toBe(0);
    await writeFile(path.join(f.root, 'reranker/tokenizer.json'), tiny['tokenizer.json']);
    expect(await service.command({ action: 'retry' })).toMatchObject({
      ok: true,
      status: { state: 'ready', files: 'retained' },
    });
    expect((await service.command({ action: 'load' })).ok).toBe(true);
    expect(f.handles).toHaveLength(1);
  } finally {
    await service.close();
    await core.prepareQuit();
    await core.finishQuit();
    await f.close();
  }
});
it('joins exact shared-carrier exit on resource unload during pending native load and permits explicit reacquisition only after exit', async () => {
  const f = await fixture(),
    core = settings(f),
    service = new RerankerResources({
      core,
      packageRoot: path.join(f.root, 'reranker'),
      writableRoot: path.join(f.root, 'rerank-writable'),
      offline: false,
    });
  try {
    f.controls.loadGate = deferred();
    const loading = service.command({ action: 'load' });
    await f.controls.loaded.promise;
    let unloaded = false;
    const unload = service.command({ action: 'unload' }).then((value) => {
      unloaded = true;
      return value;
    });
    await f.handles[0]!.retired.promise;
    await frontier();
    expect(unloaded).toBe(false);
    expect(
      await core.acquireLocalRerankBackend().then(
        () => true,
        () => false,
      ),
    ).toBe(false);
    expect(f.handles).toHaveLength(1);
    f.controls.loadGate.resolve();
    f.handles[0]!.exit();
    expect((await loading).ok).toBe(false);
    expect((await unload).ok).toBe(true);
    expect(service.currentProvider).toBeUndefined();
    expect((await service.command({ action: 'load' })).ok).toBe(true);
    expect(f.handles).toHaveLength(2);
    expect(service.snapshot.state).toBe('loaded');
  } finally {
    await service.close();
    await core.prepareQuit();
    await core.finishQuit();
    await f.close();
  }
});
it('keeps physical resource close pending until actual GTE disposal settles and stops new service admission', async () => {
  const f = await fixture(),
    core = settings(f),
    service = new RerankerResources({
      core,
      packageRoot: path.join(f.root, 'reranker'),
      writableRoot: path.join(f.root, 'rerank-writable'),
      offline: false,
    });
  try {
    expect((await service.command({ action: 'load' })).ok).toBe(true);
    f.controls.releaseGate = deferred();
    let closed = false;
    const closing = service.close().then(() => {
      closed = true;
    });
    await f.controls.releasing.promise;
    expect(closed).toBe(false);
    expect(service.currentProvider).toBeUndefined();
    expect(await service.command({ action: 'inspect' })).toMatchObject({
      ok: false,
      error: 'reranker-resources-closed',
    });
    f.controls.releaseGate.resolve();
    await closing;
    expect(f.controls.releases).toBe(1);
  } finally {
    await service.close();
    await core.prepareQuit();
    await core.finishQuit();
    await f.close();
  }
});
it('qualifies real runtime files before enabling the resource Load contract and preserves named unavailable targets', async () => {
  const f = await fixture(),
    core = settings(f),
    service = new RerankerResources({
      core,
      packageRoot: path.join(f.root, 'reranker'),
      writableRoot: path.join(f.root, 'rerank-writable'),
      offline: false,
    });
  try {
    const native = path.join(
      f.runtime,
      [...files(hostTarget).keys()].find(
        (name) => name.includes('/@img/') && name.endsWith('.node'),
      )!,
    );
    const { readFile } = await import('node:fs/promises');
    const original = await readFile(native);
    await writeFile(native, 'wrong native bytes');
    expect(await service.read()).toMatchObject({
      state: 'ready',
      runtimeAvailable: false,
      files: 'retained',
    });
    expect(service.snapshot.runtimeReason).toBeTruthy();
    expect(f.handles).toHaveLength(0);
    await writeFile(native, original);
    const result = await service.command({ action: 'inspect' });
    expect(result).toMatchObject({ ok: true, status: { state: 'ready', runtimeAvailable: true } });
    // Exact host contract consumed by Task11's ready-state Load control.
    expect(result.status.runtimeAvailable === true).toBe(true);
    expect(await service.command({ action: 'load' })).toMatchObject({
      ok: true,
      status: { state: 'loaded' },
    });
    await service.command({ action: 'unload' });
    const catalog = state.catalogs[0] as (typeof targets)[number];
    state.catalogs.splice(0, 1, {
      ...catalog,
      files: [],
      missingArtifacts: [{ name: 'TEST missing target-native closure', version: 'TEST' }],
    });
    expect(await service.command({ action: 'inspect' })).toMatchObject({
      ok: true,
      status: { runtimeAvailable: false },
    });
    expect(service.snapshot.runtimeReason).toContain('TEST missing target-native closure');
  } finally {
    await service.close();
    await core.prepareQuit();
    await core.finishQuit();
    await f.close();
  }
});
it('never retries uncertain native disposal and recovers the resource through exact exit then a fresh shared residency', async () => {
  const f = await fixture(),
    core = settings(f),
    service = new RerankerResources({
      core,
      packageRoot: path.join(f.root, 'reranker'),
      writableRoot: path.join(f.root, 'rerank-writable'),
      offline: false,
    });
  try {
    expect((await service.command({ action: 'load' })).ok).toBe(true);
    f.controls.failRelease = true;
    const unloading = service.command({ action: 'unload' });
    void unloading.catch(() => {});
    await f.handles[0]!.retired.promise;
    expect(f.controls.releases).toBe(1);
    expect(service.currentProvider).toBeUndefined();
    f.handles[0]!.exit();
    expect(await unloading).toMatchObject({ ok: false, error: 'disposal-failed' });
    expect(await service.command({ action: 'retry' })).toMatchObject({
      ok: true,
      status: { state: 'ready', runtimeAvailable: true },
    });
    expect(f.controls.releases).toBe(1);
    f.controls.failRelease = false;
    expect(await service.command({ action: 'load' })).toMatchObject({
      ok: true,
      status: { state: 'loaded' },
    });
    expect(f.handles).toHaveLength(2);
  } finally {
    await service.close();
    await core.prepareQuit();
    await core.finishQuit();
    await f.close();
  }
});
it('physically closes an opening shared carrier before resource close returns and never treats a late initialize reply as exit', async () => {
  const f = await fixture(),
    core = settings(f),
    service = new RerankerResources({
      core,
      packageRoot: path.join(f.root, 'reranker'),
      writableRoot: path.join(f.root, 'rerank-writable'),
      offline: false,
    });
  try {
    const gate = deferred();
    f.holdInitialize(gate);
    const initializing = f.nextReply('initialize');
    const loading = service.command({ action: 'load' });
    await initializing;
    let closed = false;
    const closing = service.close().then(() => {
      closed = true;
    });
    await f.handles[0]!.retired.promise;
    gate.resolve();
    await frontier();
    expect(closed).toBe(false);
    expect(f.controls.loads).toHaveLength(0);
    f.handles[0]!.exit();
    await closing;
    expect((await loading).ok).toBe(false);
  } finally {
    await service.close();
    await core.prepareQuit();
    await core.finishQuit();
    await f.close();
  }
});
it('closes active shared GTE work before the existing embedding prepareQuit vector-close finishQuit sequence seals its pool', async () => {
  const f = await fixture();
  let published: VectorIntegrationOwner | undefined;
  const core = new EmbeddingSettings({
    packageRoot: state.modelDirectory,
    writableRoot: path.join(f.root, 'embedding-writable'),
    runtimeDirectory: f.runtime,
    rerankerWritableRoot: path.join(f.root, 'rerank-writable'),
    workerEntry: path.join(f.root, 'worker.cjs'),
    vectorDirectory: path.join(f.root, 'vectors'),
    resources: f.resources,
    utility: f.utility,
    readConfig: () => ({ keys: [], embeddingBackend: 'local' }),
    retireVector: async (owner) => {
      await owner.unload();
    },
    publishedVectorOwner: () => published,
    prepareVector(owner) {
      published = owner;
      return { kind: 'initial-provider', owner };
    },
  });
  const service = new RerankerResources({
    core,
    packageRoot: path.join(f.root, 'reranker'),
    writableRoot: path.join(f.root, 'rerank-writable'),
    offline: false,
  });
  try {
    expect(
      (
        await core.command({
          action: 'load',
          catalogId: ARTIFACT_ID,
          selectionRevision: core.snapshot.selectionRevision,
        })
      ).ok,
    ).toBe(true);
    expect((await service.command({ action: 'load' })).ok).toBe(true);
    expect(f.handles).toHaveLength(1);
    f.controls.scoreGate = deferred();
    const provider = service.currentProvider!;
    const work = provider.score(
      { ...f.context, selectionRevision: provider.selectionRevision },
      'q',
      ['doc'],
    );
    void work.catch(() => {});
    await f.controls.scoring.promise;
    const order: string[] = [];
    const quitting = (async () => {
      await service.close();
      order.push('resource');
      await core.prepareQuit();
      order.push('prepare');
      await published!.unload();
      published = undefined;
      order.push('vector');
      await core.finishQuit();
      order.push('finish');
    })();
    await f.handles[0]!.retired.promise;
    await frontier();
    expect(order).toEqual([]);
    f.controls.scoreGate.resolve();
    f.handles[0]!.exit();
    await quitting;
    await expect(work).rejects.toThrow();
    expect(order).toEqual(['resource', 'prepare', 'vector', 'finish']);
  } finally {
    await service.close();
    await core.prepareQuit();
    if (published) await published.unload();
    await core.finishQuit();
    await f.close();
  }
});

it('D4 admits the ORT class static create surface through the recognized full-capability production factory', async () => {
  const f = await fixture(true, true);
  try {
    const residency = await f.owner.open();
    const loading = f.resources.runPhysical(
      { requestId: 'TEST-class-ORT', resource: 'load', priority: 'foreground' },
      (signal) => residency.rerankBackend.load(signal),
    );
    void loading.catch(() => {});
    await Promise.race([f.controls.loaded.promise, f.handles[0]!.retired.promise]);
    if (f.handles[0]!.kills) f.handles[0]!.exit();
    const session = await loading;
    expect(f.handles[0]!.kills).toBe(0);
    expect(f.controls.loads).toHaveLength(1);
    expect(
      await f.resources.runPhysical(
        { requestId: 'TEST-class-score', resource: 'execute', priority: 'foreground' },
        (signal) => session.score('q', ['doc'], signal),
      ),
    ).toEqual([2.5]);
    await session.dispose();
    expect(f.controls.releases).toBe(1);
  } finally {
    await f.close();
  }
});
it('D4 retires acknowledged unpublished GTE loads after late abort invalidation or stopped admission before releasing capacity', async () => {
  for (const lost of ['abort', 'invalidate', 'stop']) {
    const f = await fixture();
    try {
      const residency = await f.owner.open();
      await residency.load(f.embedding);
      const abort = new AbortController(),
        acknowledged = deferred();
      let physicalSettled = false;
      f.afterReply((reply) => {
        if (reply.operation !== 'rerank-load' || !reply.outcome.ok) return;
        // The real broker consumed this ACK and detached its request abort listener.
        expect(residency.broker.evidence.inflight).toBe(0);
        if (lost === 'abort') abort.abort(new Error('TEST post-ACK abort'));
        else if (lost === 'invalidate')
          residency.broker.invalidate(new Error('TEST post-ACK invalidation'));
        else residency.broker.stopAdmission();
        acknowledged.resolve();
      });
      const loading = f.resources.runPhysical(
        {
          requestId: 'TEST-post-ACK',
          resource: 'load',
          priority: 'foreground',
          signal: abort.signal,
        },
        async (signal) => {
          try {
            return await residency.rerankBackend.load(signal);
          } finally {
            physicalSettled = true;
          }
        },
      );
      void loading.catch(() => {});
      await acknowledged.promise;
      await frontier();
      expect(f.handles[0]!.kills).toBe(1);
      expect(physicalSettled).toBe(false);
      expect(residency.broker.evidence).toMatchObject({
        state: 'failed',
        inflight: 0,
        retainedBytes: GTE_GRAPH_BYTES,
      });
      let successor = false;
      const next = f.resources.runPhysical(
        { requestId: 'TEST-post-ACK-next', resource: 'load', priority: 'foreground' },
        async () => {
          successor = true;
        },
      );
      await frontier();
      expect(successor).toBe(false);
      await expect(
        residency.provider.embed(f.embedding, [{ kind: 'query', text: 'retired embedding peer' }]),
      ).rejects.toMatchObject({ code: 'fresh-process-required' });
      expect(f.controls.releases).toBe(0); // No made-up disposal of a handle Main never received.
      f.handles[0]!.exit();
      await next;
      await expect(loading).rejects.toThrow();
      expect(physicalSettled).toBe(true);
      expect(successor).toBe(true);
      expect(residency.broker.evidence.retainedBytes).toBe(0);
    } finally {
      for (const child of f.handles) if (!child.closed) child.exit();
      await f.close();
    }
  }
});
it('D4 forgets a retired resource binding only after successful physical release and refreshes unload inspect retry and reload', async () => {
  const f = await fixture(),
    core = settings(f),
    service = new RerankerResources({
      core,
      packageRoot: path.join(f.root, 'reranker'),
      writableRoot: path.join(f.root, 'rerank-writable'),
      offline: false,
    });
  try {
    expect((await service.command({ action: 'load' })).ok).toBe(true);
    const binding = await core.acquireLocalRerankBackend(),
      retiring = binding.retire();
    await f.handles[0]!.retired.promise;
    let released = false;
    const unload = service.command({ action: 'unload' }).then((value) => {
      released = true;
      return value;
    });
    await frontier();
    expect(released).toBe(false);
    expect(service.snapshot).toMatchObject({ state: 'error', runtimeAvailable: false });
    f.handles[0]!.exit();
    await retiring;
    expect(await unload).toMatchObject({
      ok: true,
      status: { state: 'ready', runtimeAvailable: true },
    });
    expect(await service.command({ action: 'inspect' })).toMatchObject({
      ok: true,
      status: { state: 'ready', runtimeAvailable: true },
    });
    expect(await service.command({ action: 'retry' })).toMatchObject({
      ok: true,
      status: { state: 'ready', runtimeAvailable: true },
    });
    expect(service.currentProvider).toBeUndefined();
    expect(service.snapshot.error).toBeUndefined();
    expect(await service.command({ action: 'load' })).toMatchObject({
      ok: true,
      status: { state: 'loaded' },
    });
    expect(f.handles).toHaveLength(2);
  } finally {
    for (const child of f.handles) if (child.kills && !child.closed) child.exit();
    await service.close();
    await core.prepareQuit();
    await core.finishQuit();
    await f.close();
  }
});
it('D4 joins one physical rerank-carrier close when local activation races prepareQuit', async () => {
  const f = await fixture();
  state.backend = 'remote';
  const core = new EmbeddingSettings({
    packageRoot: state.modelDirectory,
    writableRoot: path.join(f.root, 'embedding-writable'),
    runtimeDirectory: f.runtime,
    workerEntry: path.join(f.root, 'worker.cjs'),
    vectorDirectory: path.join(f.root, 'vectors'),
    resources: f.resources,
    utility: f.utility,
    readConfig: () => ({ keys: [], embeddingBackend: state.backend }),
    retireVector: async () => {},
    publishedVectorOwner: () => undefined,
    prepareVector: () => {
      throw new Error('TEST quit must preempt new embedding publication');
    },
  });
  let activating: Promise<unknown> | undefined, quitting: Promise<void> | undefined;
  try {
    const binding = await core.acquireLocalRerankBackend();
    await f.resources.runPhysical(
      { requestId: 'TEST-close-flight-load', resource: 'load', priority: 'foreground' },
      (signal) => binding.backend.load(signal),
    );
    f.controls.releaseGate = deferred();
    state.backend = 'local';
    core.configurationChanged();
    activating = core.command({
      action: 'load',
      catalogId: ARTIFACT_ID,
      selectionRevision: core.snapshot.selectionRevision,
    });
    await f.controls.releasing.promise;
    let quitSettled = false;
    quitting = core.prepareQuit();
    void quitting.then(
      () => {
        quitSettled = true;
      },
      () => {
        quitSettled = true;
      },
    );
    await frontier();
    expect(quitSettled).toBe(false);
    expect(f.handles[0]!.closed).toBe(false);
    expect(f.controls.releases).toBe(0);
    f.controls.releaseGate.resolve();
    await quitting;
    expect(await activating).toMatchObject({ ok: false, error: 'selection-changed' });
    expect(f.controls.releases).toBe(1);
    expect(f.handles).toHaveLength(1);
    expect(f.handles[0]!.closed).toBe(true);
    expect(f.handles[0]!.kills).toBe(0);
  } finally {
    f.controls.releaseGate?.resolve();
    for (const child of f.handles) if (!child.closed) child.exit();
    await Promise.allSettled([activating, quitting]);
    await core.prepareQuit();
    await core.finishQuit();
    await f.close();
  }
});
it('D4 allows an explicit carrier-close retry after positive retirement without reissuing failed native disposal', async () => {
  const f = await fixture(),
    core = settings(f);
  try {
    const binding = await core.acquireLocalRerankBackend();
    await f.resources.runPhysical(
      { requestId: 'TEST-close-retry-load', resource: 'load', priority: 'foreground' },
      (signal) => binding.backend.load(signal),
    );
    f.controls.failRelease = true;
    let settled = false;
    const closing = core.prepareQuit();
    void closing.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await f.handles[0]!.retired.promise;
    await frontier();
    expect(settled).toBe(false);
    expect(f.controls.releases).toBe(1);
    f.handles[0]!.exit();
    await expect(closing).rejects.toBeInstanceOf(LocalRerankCleanupError);
    await core.prepareQuit();
    expect(f.controls.releases).toBe(1);
    expect(f.handles).toHaveLength(1);
  } finally {
    for (const child of f.handles) if (!child.closed) child.exit();
    await core.prepareQuit();
    await core.finishQuit();
    await f.close();
  }
});

it('keeps snapshot checking during slow runtime inspect and lets explicit download preempt inspect without reranker-resource-busy', async () => {
  const f = await fixture(false),
    core = settings(f),
    network = transfer(),
    service = new RerankerResources({
      core,
      packageRoot: path.join(f.root, 'reranker'),
      writableRoot: path.join(f.root, 'rerank-writable'),
      offline: false,
      request: network.request,
    });
  const loadBlocker = deferred(),
    loadEntered = deferred();
  const holdingLoad = f.resources.runPhysical(
    { requestId: 'TEST-hold-load-lane', resource: 'load', priority: 'foreground' },
    async () => {
      loadEntered.resolve();
      await loadBlocker.promise;
    },
  );
  try {
    await loadEntered.promise;
    const states: string[] = [];
    const off = service.subscribe((s) => states.push(s.state));
    // Start startup/page-open read() while load lane is occupied: artifacts.inspect() finishes immediately
    // with files='missing', while inspectRuntime() waits on the load lane.
    const reading = service.read();
    await vi.waitFor(() => expect(service.snapshot.files).toBe('missing'), { timeout: 5000 });
    // Snapshot MUST stay 'checking' (not leak 'missing') while inspect still owns active.
    expect(service.snapshot.state).toBe('checking');
    expect(states).not.toContain('missing');
    // User clicks download while background inspect is waiting on the load lane:
    // download cleanly preempts inspect (never returns reranker-resource-busy) and immediately reports 'downloading'.
    const downloading = service.command({ action: 'download' });
    await vi.waitFor(() => expect(service.snapshot.state).toBe('downloading'), { timeout: 5000 });
    expect(service.snapshot.operationId).toBeTruthy();
    loadBlocker.resolve();
    await holdingLoad;
    await reading;
    const downloadResult = await downloading;
    expect(downloadResult).toMatchObject({
      ok: true,
      status: { state: 'ready', files: 'retained', runtimeAvailable: true },
    });
    off();
  } finally {
    loadBlocker.resolve();
    await holdingLoad.catch(() => {});
    await service.close();
    await core.prepareQuit();
    await core.finishQuit();
    await f.close();
  }
});

it('publishes downloading immediately when queued behind another download lane owner, coalesces duplicate download calls, and cancels cleanly while queued', async () => {
  const f = await fixture(false),
    core = settings(f),
    network = transfer(),
    service = new RerankerResources({
      core,
      packageRoot: path.join(f.root, 'reranker'),
      writableRoot: path.join(f.root, 'rerank-writable'),
      offline: false,
      request: network.request,
    });
  try {
    expect(await service.read()).toMatchObject({ state: 'missing', files: 'missing' });
    // Hold the shared download lane (e.g. EmbeddingGemma 2 downloading)
    const downloadBlocker = deferred(),
      downloadEntered = deferred();
    const holdingDownload = f.resources.runPhysical(
      { requestId: 'TEST-hold-download-lane', resource: 'download', priority: 'foreground' },
      async () => {
        downloadEntered.resolve();
        await downloadBlocker.promise;
      },
    );
    await downloadEntered.promise;

    const first = service.command({ action: 'download' });
    // Must immediately show downloading with an operationId even while queued on shared download lane
    expect(service.snapshot.state).toBe('downloading');
    const queuedOpId = service.snapshot.operationId;
    expect(queuedOpId).toBeTruthy();

    // A second concurrent download command attaches idempotently instead of returning reranker-resource-busy
    const second = service.command({ action: 'download' });
    expect(service.snapshot.state).toBe('downloading');

    // Cancelling while still queued settles both callers cleanly without waiting for the other lane owner
    const cancelled = await service.command({
      action: 'cancel-download',
      operationId: queuedOpId!,
    });
    expect(cancelled.ok).toBe(true);
    expect(await first).toMatchObject({ ok: false, error: 'artifact-cancelled' });
    expect(await second).toMatchObject({ ok: false, error: 'artifact-cancelled' });

    // Release the lane and verify a fresh download succeeds cleanly
    downloadBlocker.resolve();
    await holdingDownload;
    expect(await service.command({ action: 'download' })).toMatchObject({
      ok: true,
      status: { state: 'ready', files: 'retained' },
    });
  } finally {
    await service.close();
    await core.prepareQuit();
    await core.finishQuit();
    await f.close();
  }
});

it('exposes downloading with cancellable operationId when retrying after a failed download while queued on the download lane', async () => {
  const f = await fixture(false),
    core = settings(f);
  let failNetwork = true;
  const okTransfer = transfer();
  const request: NonNullable<ArtifactStoreOptions['request']> = (url, listener) => {
    if (failNetwork) {
      const carrier = Object.assign(new EventEmitter(), {
        destroyed: false,
        destroy() {
          carrier.destroyed = true;
          return carrier;
        },
      });
      queueMicrotask(() => {
        carrier.emit(
          'error',
          Object.assign(new Error('TEST transient network failure'), { code: 'ECONNRESET' }),
        );
        carrier.emit('close');
      });
      return carrier as unknown as ClientRequest;
    }
    return okTransfer.request(url, listener);
  };
  const service = new RerankerResources({
    core,
    packageRoot: path.join(f.root, 'reranker'),
    writableRoot: path.join(f.root, 'rerank-writable'),
    offline: false,
    request,
  });
  const downloadBlocker = deferred(),
    downloadEntered = deferred();
  let holdingDownload: Promise<void> | undefined;
  try {
    // First attempt fails -> artifacts.phase === 'failed', snapshot.state === 'error'
    const failedAttempt = await service.command({ action: 'download' });
    expect(failedAttempt.ok).toBe(false);
    expect(service.snapshot.state).toBe('error');

    // Occupy the shared download lane, then retry -> must immediately show downloading + non-null operationId
    holdingDownload = f.resources.runPhysical(
      { requestId: 'TEST-hold-after-fail', resource: 'download', priority: 'foreground' },
      async () => {
        downloadEntered.resolve();
        await downloadBlocker.promise;
      },
    );
    await downloadEntered.promise;
    failNetwork = false;

    const retrying = service.command({ action: 'retry' });
    expect(service.snapshot.state).toBe('downloading');
    expect(service.snapshot.error).toBeUndefined();
    const queuedOpId = service.snapshot.operationId;
    expect(queuedOpId).toBeTruthy();

    // Cancel while still queued behind the other lane owner must succeed
    const cancelled = await service.command({
      action: 'cancel-download',
      operationId: queuedOpId!,
    });
    expect(cancelled.ok).toBe(true);
    expect(await retrying).toMatchObject({ ok: false, error: 'artifact-cancelled' });

    downloadBlocker.resolve();
    await holdingDownload;
    expect(await service.command({ action: 'download' })).toMatchObject({
      ok: true,
      status: { state: 'ready', files: 'retained' },
    });
  } finally {
    downloadBlocker.resolve();
    await holdingDownload?.catch(() => {});
    await service.close();
    await core.prepareQuit();
    await core.finishQuit();
    await f.close();
  }
});

it('GTE Reranker preserves local binding on manual unload and transparently cold-starts on demand with single-flight concurrency dedup and stable identity', async () => {
  const f = await fixture(),
    core = settings(f);
  let boundLocal = true;
  const clearAutoLocal = vi.fn(() => {
    boundLocal = false;
  });
  const bindAutoLocal = vi.fn(() => {
    boundLocal = true;
  });
  const service = new RerankerResources({
    core,
    packageRoot: path.join(f.root, 'reranker'),
    writableRoot: path.join(f.root, 'rerank-writable'),
    offline: true,
    autoEnablePort: {
      shouldAutoEnable: () => !boundLocal,
      isBoundLocal: () => boundLocal,
      bindAutoLocal,
      clearAutoLocal,
    },
  });
  try {
    expect(await service.command({ action: 'load' })).toMatchObject({
      ok: true,
      status: { state: 'loaded' },
    });
    expect(f.controls.loads).toHaveLength(1);
    expect(service.currentProvider).toBeDefined();

    // User clicks "释放显存" -> unloads native handle, keeps local binding intact
    expect(await service.command({ action: 'unload' })).toMatchObject({
      ok: true,
      status: { state: 'ready' },
    });
    expect(boundLocal).toBe(true);
    expect(clearAutoLocal).not.toHaveBeenCalled();
    expect(service.currentProvider).toBeUndefined();

    // Standby callable facade is exposed immediately for retrieval rerank
    const callable = service.getCallableProvider();
    expect(callable).toBeDefined();
    expect(service.getCallableProvider()).toBe(callable);
    const revBeforeColdStart = callable!.selectionRevision;

    // Gate the next backend load to prove 3 concurrent rerank calls trigger exactly 1 load
    f.controls.loadGate = deferred();
    const ctx = (id: string) => ({
      projectId: 'p1',
      requestId: id,
      logicalQueryId: id,
      priority: 'foreground' as const,
      selectionRevision: revBeforeColdStart,
    });
    const r1 = callable!.score(ctx('r1'), 'hero', ['alpha', 'beta']);
    const r2 = callable!.score(ctx('r2'), 'hero', ['alpha', 'beta']);
    const r3 = callable!.withSession(ctx('r3'), async (session) => session.fingerprint);

    await vi.waitFor(() => expect(f.controls.loads).toHaveLength(2));
    f.controls.loadGate.resolve();

    const [scores1, scores2, fp] = await Promise.all([r1, r2, r3]);
    expect(scores1).toEqual([2.5, -1]);
    expect(scores2).toEqual([2.5, -1]);
    expect(fp).toBeTruthy();
    expect(f.controls.loads).toHaveLength(2); // 1 initial + 1 single-flight cold-start
    expect(service.snapshot.state).toBe('loaded');

    // Callable provider keeps identical reference & selectionRevision across cold-start transition (archive assertCurrent safety)
    expect(service.getCallableProvider()).toBe(callable);
    expect(service.getCallableProvider()!.selectionRevision).toBe(revBeforeColdStart);

    // Subsequent unload invalidates previous facade so stale archive assertions detect change
    expect(await service.command({ action: 'unload' })).toMatchObject({
      ok: true,
      status: { state: 'ready' },
    });
    const nextCallable = service.getCallableProvider();
    expect(nextCallable).toBeDefined();
    expect(nextCallable).not.toBe(callable);
    expect(nextCallable!.selectionRevision).not.toBe(revBeforeColdStart);
  } finally {
    await service.close();
    await core.prepareQuit();
    await core.finishQuit();
    await f.close();
  }
});

it('exposes downloading with cancellable operationId when preempting an unfinished startup inspect queued on the download lane', async () => {
  const f = await fixture(false),
    core = settings(f),
    network = transfer();
  const service = new RerankerResources({
    core,
    packageRoot: path.join(f.root, 'reranker'),
    writableRoot: path.join(f.root, 'rerank-writable'),
    offline: false,
    request: network.request,
  });
  const downloadBlocker = deferred(),
    downloadEntered = deferred();
  const holdingDownload = f.resources.runPhysical(
    { requestId: 'TEST-hold-before-inspect', resource: 'download', priority: 'foreground' },
    async () => {
      downloadEntered.resolve();
      await downloadBlocker.promise;
    },
  );
  try {
    await downloadEntered.promise;
    // Startup read() triggers inspect while download lane is busy -> artifacts.phase stays 'unknown'
    const reading = service.read();
    await frontier();
    expect(service.snapshot.state).toBe('checking');

    // Explicit download preempts unfinished inspect and queues on download lane while artifacts.phase is still 'unknown'
    const downloading = service.command({ action: 'download' });
    await vi.waitFor(() => expect(service.snapshot.state).toBe('downloading'));
    const queuedOpId = service.snapshot.operationId;
    expect(queuedOpId).toBeTruthy();

    // Cancel while queued succeeds cleanly
    const cancelled = await service.command({
      action: 'cancel-download',
      operationId: queuedOpId!,
    });
    expect(cancelled.ok).toBe(true);
    expect(await downloading).toMatchObject({ ok: false, error: 'artifact-cancelled' });
    await reading;

    downloadBlocker.resolve();
    await holdingDownload;
    expect(await service.command({ action: 'download' })).toMatchObject({
      ok: true,
      status: { state: 'ready', files: 'retained' },
    });
  } finally {
    downloadBlocker.resolve();
    await holdingDownload.catch(() => {});
    await service.close();
    await core.prepareQuit();
    await core.finishQuit();
    await f.close();
  }
});

it('P1-2: GTE Reranker cold-starts cleanly on demand after shared Embedding carrier retires (Embedding VRAM release)', async () => {
  const f = await fixture(),
    core = settings(f);
  const service = new RerankerResources({
    core,
    packageRoot: path.join(f.root, 'reranker'),
    writableRoot: path.join(f.root, 'rerank-writable'),
    offline: true,
  });
  try {
    expect(await service.command({ action: 'load' })).toMatchObject({
      ok: true,
      status: { state: 'loaded' },
    });
    expect(f.controls.loads).toHaveLength(1);
    expect(service.currentProvider).toBeDefined();

    // Simulate user clicking "释放显存" on EmbeddingGemma 2 -> shared carrier retires and triggers binding.invalidated
    const binding = await core.acquireLocalRerankBackend();
    const retiring = binding.retire();
    await f.handles[0]!.retired.promise;
    f.handles[0]!.exit();
    await retiring;

    // binding.invalidated marks the old binding retired while keeping snapshot.error = 'shared-runtime-retired'
    await vi.waitFor(() =>
      expect(service.snapshot).toMatchObject({
        state: 'error',
        runtimeAvailable: false,
        error: 'shared-runtime-retired',
      }),
    );
    expect(service.currentProvider).toBeUndefined();

    // Retrieval asks for callable provider -> MUST NOT be blocked by retired old carrier,
    // and cold-start load() MUST NOT invalidate the newly issued pending facade while releasing the stale provider
    const callable = service.getCallableProvider();
    expect(callable).toBeDefined();
    const rev = callable!.selectionRevision;
    const scores = await callable!.score(
      {
        projectId: 'p1',
        requestId: 'after-embedding-unload',
        logicalQueryId: 'q1',
        priority: 'foreground',
        selectionRevision: rev,
      },
      'hero',
      ['alpha', 'beta'],
    );
    expect(scores).toEqual([2.5, -1]);
    expect(f.handles).toHaveLength(2);
    expect(f.controls.loads).toHaveLength(2);
    expect(service.snapshot).toMatchObject({ state: 'loaded', runtimeAvailable: true });
    expect(service.getCallableProvider()).toBe(callable);
  } finally {
    for (const child of f.handles) if (!child.closed) child.exit();
    await service.close();
    await core.prepareQuit();
    await core.finishQuit();
    await f.close();
  }
});
