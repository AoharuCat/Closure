import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { ModelConfig, ResolvedModel } from '@closure/shared-contracts';
import type {
  VectorIntegrationOwner,
  TargetVectorGeneration,
  VectorGenerationReceipt,
} from '../main/db/vectorIntegration';
import { createLocalResources } from '../main/runtime/localResources';
import { ARTIFACT_FILES, ARTIFACT_ID } from '../main/model/localEmbedding/catalog';
import type { EmbeddingResidency } from '../main/model/localEmbedding/owner/factory';
import { ResidencyOwner } from '../main/model/localEmbedding/owner/lifecycle';
import { saveProject } from '../main/sync/localProjectRepository';
import { createEmptyProjectDocument } from '../main/sync/projectMigrations';

const fixture = vi.hoisted(() => ({
  model: null as ResolvedModel | null,
  active: undefined as VectorIntegrationOwner | undefined,
  open: vi.fn(),
  load: vi.fn(),
  shutdown: vi.fn(),
  retireFailed: vi.fn(),
  create: vi.fn(),
  download: vi.fn(),
  owner: undefined as ResidencyOwner<EmbeddingResidency> | undefined,
  committed: new WeakSet<VectorIntegrationOwner>(),
  handles: [] as Array<{
    owner: VectorIntegrationOwner;
    handle: TargetVectorGeneration;
    dispose: ReturnType<typeof vi.fn>;
  }>,
  ready: undefined as Promise<void> | undefined,
  verify: vi.fn(),
  inspectPhase: undefined as string | undefined,
  inspectGate: undefined as { entered(): void; released: Promise<void> } | undefined,
  store: undefined as unknown as { phase: string },
}));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveEmbeddingModel: () => fixture.model,
  resolveModel: () => {
    if (!fixture.model) throw new Error('TEST original key removed');
    return fixture.model;
  },
}));
vi.mock('../main/db/vectorIntegration', () => ({
  stopVectorIntegrationAdmission: vi.fn(),
  vectorIntegrationAvailable: () => !!fixture.active,
}));
vi.mock('../main/logger', () => ({ getLogger: () => ({ warn: vi.fn(), error: vi.fn() }) }));
vi.mock('../main/model/localEmbedding/owner/runtimeCatalog', () => ({
  getEmbeddingRuntimeCatalogs: () => [
    Object.freeze({
      platform: process.platform,
      arch: process.arch,
      entry: 'node_modules/@huggingface/transformers/dist/transformers.node.mjs',
      checksumCalibrated: true,
      missingArtifacts: Object.freeze([]),
      files: Object.freeze([
        Object.freeze({
          path: 'node_modules/@huggingface/transformers/dist/transformers.node.mjs',
          size: 1,
          sha256: '0'.repeat(64),
        }),
      ]),
    }),
  ],
}));
vi.mock('../main/model/localEmbedding/owner/factory', () => ({
  createTrustedEmbeddingOwner: (...args: unknown[]) => {
    fixture.create(...args);
    if (fixture.owner) return fixture.owner;
    const broker = { settled: false };
    const residency = {
      broker,
      runtime: { state: 'ready', descriptor: { observedRuntime: { provider: 'cpu' } } },
      provider: {
        descriptor: { model: 'TEST-local', dimension: 768, observedRuntime: { provider: 'cpu' } },
        embed: vi.fn(),
      },
      load: fixture.load,
      decodeImage: vi.fn(),
    };
    return {
      residency,
      async open() {
        await fixture.open();
        return residency;
      },
      async shutdown() {
        await fixture.shutdown();
        broker.settled = true;
      },
      async retireFailed() {
        await fixture.retireFailed();
        broker.settled = true;
      },
    };
  },
}));
vi.mock('../main/model/localEmbedding/artifactStore', () => ({
  ArtifactStore: class {
    phase = 'unknown';
    operationId: string | null = null;
    listeners = new Set<() => void>();
    constructor() {
      fixture.store = this;
    }
    get snapshot() {
      return {
        catalogId: ARTIFACT_ID,
        phase: this.phase,
        operationId: this.operationId,
        totalFiles: 12,
        totalBytes: 541822049,
        verifiedFiles: this.phase === 'downloaded' ? 12 : null,
        receivedBytes: null,
        errorCode: null,
        canRetry: false,
      };
    }
    subscribe(fn: () => void) {
      this.listeners.add(fn);
      return () => this.listeners.delete(fn);
    }
    emit() {
      for (const fn of this.listeners) fn();
    }
    async inspect() {
      const gate = fixture.inspectGate;
      if (gate) {
        fixture.inspectGate = undefined;
        gate.entered();
        await gate.released;
      }
      this.phase = fixture.inspectPhase ?? 'verification-required';
      this.emit();
    }
    async verify() {
      await fixture.verify();
      this.phase = 'downloaded';
      this.emit();
    }
    async getVerifiedDirectory() {
      if (this.phase !== 'downloaded') throw new Error('not-verified');
      return path.resolve('TEST-model');
    }
    async cancel() {
      this.phase = 'cancelled';
      this.emit();
    }
    async download(id: string, signal: AbortSignal) {
      await fixture.download(id, signal);
      this.phase = 'downloaded';
      this.emit();
    }
  },
}));
import { EmbeddingSettings, type EmbeddingSettingsOptions } from '../main/model/embeddingSettings';

let server: Server;
let requests = 0;
let duringHttp: (() => void) | undefined;
let rejectHttp = false;
let stalledHttp: 'headers' | 'body' | undefined;
let retryHttpOnce = false;
let responseClosed: (() => void) | undefined;
let config: ModelConfig;
let baseUrl: string;
function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}
function pendingOpening() {
  const entered = deferred(),
    exit = deferred();
  let aborted = false;
  const broker = {
    settled: false,
    retireFailed: vi.fn(async () => {
      await exit.promise;
      broker.settled = true;
    }),
  };
  const residency = {
    broker,
    unload: vi.fn(async () => {}),
    runtime: { state: 'ready' },
    load: fixture.load,
  } as unknown as EmbeddingResidency;
  fixture.owner = new ResidencyOwner<EmbeddingResidency>(async (_epoch, retain, signal) => {
    retain(residency);
    await new Promise<void>((_resolve, reject) => {
      signal.addEventListener(
        'abort',
        () => {
          aborted = true;
          reject(signal.reason);
        },
        { once: true },
      );
      entered.resolve();
    });
    return residency;
  });
  return {
    entered,
    exit,
    broker,
    get aborted() {
      return aborted;
    },
  };
}
function publish(owner: VectorIntegrationOwner) {
  fixture.active = owner;
  fixture.committed.add(owner);
}
function targetHandle(
  owner: VectorIntegrationOwner,
  activate: (owner: VectorIntegrationOwner) => Promise<void>,
  signal: AbortSignal,
): TargetVectorGeneration {
  let state: VectorGenerationReceipt['state'] = 'preparing';
  let cleanupError: string | undefined;
  const receipt = (): VectorGenerationReceipt => ({
    targetGenerationId: 'TEST-generation',
    selectedTargetRevision: owner.selectionRevision,
    activeGenerationId: fixture.active ? 'TEST-active-generation' : null,
    activeSelectionRevision: fixture.active?.selectionRevision ?? null,
    state,
    activationCommitted: fixture.committed.has(owner),
    originalUnits: 1,
    readbackPayloads: 1,
    admission: {
      projectIds: ['TEST-project'],
      craftDocumentIds: [],
      craftCardIds: [],
      maxSnapshotBytes: 1024 * 1024,
      maxPayloads: 10,
    },
    excludedScopes: ['TEST-held-global-material'],
    ...(cleanupError ? { cleanupError } : {}),
  });
  let rejectReady!: (error: Error) => void;
  const ready = new Promise<void>((resolve, reject) => {
    rejectReady = reject;
    (fixture.ready ?? Promise.resolve()).then(resolve, reject);
  }).then(() => {
    signal.throwIfAborted();
    state = 'qualified';
    return receipt();
  });
  let disposal: Promise<void> | undefined;
  const dispose = vi.fn(() => {
    if (fixture.committed.has(owner))
      return Promise.reject(new Error('vector-generation/already-active'));
    return (disposal ??= (async () => {
      state = 'cancelled';
      rejectReady(new Error('TEST preparation cancelled'));
      await owner.unload();
      state = 'disposed';
    })());
  });
  const handle: TargetVectorGeneration = {
    get receipt() {
      return receipt();
    },
    ready,
    dispose,
    async activate() {
      await ready;
      owner.assertCurrent();
      state = 'activating';
      try {
        await activate(owner);
        if (!fixture.committed.has(owner)) throw new Error('TEST backend did not commit');
        state = 'active';
        return receipt();
      } catch (error) {
        state = fixture.committed.has(owner) ? 'cleanup-failed' : 'failed';
        if (fixture.committed.has(owner)) cleanupError = String(error);
        throw error;
      }
    },
  };
  fixture.handles.push({ owner, handle, dispose });
  return handle;
}
function service(
  options: Partial<EmbeddingSettingsOptions> & {
    onActivate?: (owner: VectorIntegrationOwner) => Promise<void>;
  } = {},
) {
  const { onActivate, ...ports } = options;
  const activate = vi.fn(async (owner: VectorIntegrationOwner) => {
    owner.assertCurrent();
    const old = fixture.active;
    // Controlled handle publication is explicit; it is never inferred from a reply/pointer.
    publish(owner);
    if (old) await old.unload();
  });
  const retire = vi.fn(async (owner: VectorIntegrationOwner) => {
    expect(fixture.active).toBe(owner);
    await owner.unload();
    fixture.active = undefined;
  });
  const value = new EmbeddingSettings({
    packageRoot: path.resolve('TEST-package'),
    writableRoot: path.resolve('TEST-write'),
    runtimeDirectory: path.resolve('TEST-runtime'),
    workerEntry: path.resolve('TEST-worker.cjs'),
    vectorDirectory: path.resolve('TEST-vectors'),
    resources: createLocalResources(),
    utility: { fork: vi.fn() },
    readConfig: () => config,
    prepareVector: (owner, signal, purpose) => {
      if (purpose === 'startup' && !fixture.active) {
        owner.assertCurrent();
        publish(owner);
        return { kind: 'initial-provider', owner };
      }
      return { kind: 'generation', handle: targetHandle(owner, onActivate ?? activate, signal) };
    },
    publishedVectorOwner: () => fixture.active,
    retireVector: retire,
    ...ports,
  });
  const command = (action: 'inspect' | 'download' | 'load' | 'unload') =>
    value.command({
      action,
      catalogId: ARTIFACT_ID,
      selectionRevision: value.snapshot.selectionRevision,
    });
  return { value, command, activate, retire };
}
beforeAll(async () => {
  server = createServer(async (request, response) => {
    requests++;
    for await (const _chunk of request) {
      /* consume the owned loopback request */
    }
    if (retryHttpOnce && requests === 1) {
      response.writeHead(500, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { message: 'TEST transient refusal' } }));
      return;
    }
    duringHttp?.();
    if (stalledHttp) {
      const closed = responseClosed;
      response.once('close', () => closed?.());
      if (stalledHttp === 'body') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.write('{"data":');
      }
      return;
    }
    response.writeHead(rejectHttp ? 400 : 200, { 'content-type': 'application/json' });
    response.end(
      JSON.stringify(
        rejectHttp
          ? { error: { message: 'TEST refusal' } }
          : {
              data: [
                { index: 0, embedding: Array.from({ length: 1536 }, (_, i) => (i === 0 ? 2 : 0)) },
              ],
              usage: { prompt_tokens: 1, total_tokens: 1 },
            },
      ),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('TEST listener');
  baseUrl = `http://127.0.0.1:${address.port}`;
});
afterAll(
  () =>
    new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    ),
);
beforeEach(() => {
  vi.clearAllMocks();
  fixture.open.mockResolvedValue(undefined);
  fixture.load.mockResolvedValue(undefined);
  fixture.shutdown.mockResolvedValue(undefined);
  fixture.download.mockResolvedValue(undefined);
  fixture.retireFailed.mockResolvedValue(undefined);
  fixture.owner = undefined;
  fixture.committed = new WeakSet();
  fixture.handles = [];
  fixture.ready = undefined;
  fixture.verify.mockResolvedValue(undefined);
  fixture.inspectPhase = undefined;
  fixture.inspectGate = undefined;
  config = { keys: [], embeddingBackend: 'local' };
  fixture.active = undefined;
  fixture.model = null;
  requests = 0;
  duringHttp = undefined;
  rejectHttp = false;
  stalledHttp = undefined;
  retryHttpOnce = false;
  responseClosed = undefined;
});
it('defers corrupt config reads until feature access and rejects without inventing a remote selection', async () => {
  const corrupt = new Error('TEST corrupt embedding-backend.yaml');
  const readConfig = vi.fn<() => ModelConfig>(() => {
    throw corrupt;
  });
  const { value } = service({ readConfig });
  expect(readConfig).not.toHaveBeenCalled();
  await expect(value.read()).rejects.toBe(corrupt);
  await expect(
    value.command({ action: 'load', catalogId: ARTIFACT_ID, selectionRevision: 'unobserved' }),
  ).rejects.toBe(corrupt);
  expect(fixture.create).not.toHaveBeenCalled();
  readConfig.mockReturnValue({ keys: [] });
  expect(await value.read()).toMatchObject({
    backend: 'remote',
    runtime: { phase: 'unloaded' },
    activation: { phase: 'idle' },
  });
});
it('keeps file download separate from selection, runtime load and index activation', async () => {
  const { value, command, activate } = service();
  expect((await value.read()).artifacts.phase).toBe('verification-required');
  expect((await command('download')).ok).toBe(true);
  expect(value.snapshot).toMatchObject({
    backend: 'local',
    runtime: { phase: 'unloaded' },
    activation: { phase: 'idle' },
    activeBackend: null,
    vectorAdmission: false,
  });
  expect(value.snapshot.artifacts.phase).toBe('downloaded');
  expect(fixture.create).not.toHaveBeenCalled();
  expect(activate).not.toHaveBeenCalled();
  expect(requests).toBe(0);
});
it('uses explicit verified load, preserves the exact owner, and waits for physical exit before unload resolves', async () => {
  const { value, command, retire } = service();
  await command('inspect');
  expect((await command('load')).ok).toBe(true);
  expect(fixture.load).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      selectionRevision: value.snapshot.selectionRevision,
      priority: 'foreground',
    }),
  );
  const owner = fixture.active;
  const exit = deferred();
  fixture.shutdown.mockReturnValue(exit.promise);
  let completed = false;
  const unload = command('unload').then((result) => {
    completed = true;
    return result;
  });
  await vi.waitFor(() => expect(fixture.shutdown).toHaveBeenCalledTimes(1));
  expect(value.snapshot.runtime.phase).toBe('unloading');
  expect(completed).toBe(false);
  expect(retire).toHaveBeenCalledExactlyOnceWith(owner);
  exit.resolve();
  expect((await unload).ok).toBe(true);
  expect(value.snapshot).toMatchObject({
    runtime: { phase: 'unloaded' },
    activeBackend: null,
    activation: { phase: 'idle' },
  });
});
it('keeps the original qualified owner when target activation fails and rejects late changed-selection work', async () => {
  config.embeddingBackend = 'remote';
  fixture.model = {
    keyId: 'TEST-key',
    modelId: 'TEST-1536',
    capability: 'embedding',
    protocol: 'openai-compatible',
    baseUrl,
    apiKey: 'TEST-secret',
  };
  const gate = deferred();
  let fail = false;
  const { value, command } = service({
    onActivate: async (owner) => {
      if (fail) {
        await gate.promise;
        owner.assertCurrent();
        throw new Error('TEST target gaps');
      }
      publish(owner);
    },
  });
  expect((await command('load')).ok).toBe(true);
  const original = fixture.active!;
  config.embeddingBackend = 'local';
  value.configurationChanged();
  expect(value.snapshot).toMatchObject({
    backend: 'local',
    activeBackend: 'remote',
    activation: { phase: 'pending' },
  });
  original.assertCurrent(); // Still its original recipe, never relabelled as local.
  await command('inspect');
  fail = true;
  const loading = command('load');
  await vi.waitFor(() => expect(value.snapshot.activation.phase).toBe('building'));
  expect(value.snapshot).toMatchObject({
    runtime: { phase: 'ready' },
    activeBackend: 'remote',
    activation: { phase: 'building' },
  });
  config.embeddingBackend = 'remote';
  value.configurationChanged();
  gate.resolve();
  expect((await loading).ok).toBe(false);
  expect(fixture.active).toBe(original);
  expect(value.snapshot.activeBackend).toBe('remote');
  await value.prepareQuit();
  expect(fixture.shutdown).toHaveBeenCalledTimes(1);
});
it('observes 1536 from real loopback HTTP before installing the remote owner, with no local fallback', async () => {
  config.embeddingBackend = 'remote';
  fixture.model = {
    keyId: 'TEST-key',
    modelId: 'TEST-1536',
    capability: 'embedding',
    protocol: 'openai-compatible',
    baseUrl,
    apiKey: 'TEST-secret',
  };
  const { value, command } = service();
  expect(service().value.snapshot.selectionRevision).toBe(value.snapshot.selectionRevision);
  expect((await command('load')).ok).toBe(true);
  expect(requests).toBe(1);
  expect(fixture.active?.provider.descriptor).toMatchObject({
    mode: 'remote',
    dimension: 1536,
    model: 'TEST-1536',
  });
  expect(JSON.stringify(value.snapshot)).not.toContain('TEST-secret');
  expect(fixture.create).not.toHaveBeenCalled();
  await command('unload');
  rejectHttp = true;
  expect((await command('load')).ok).toBe(false);
  expect(requests).toBe(2);
  expect(fixture.active).toBeUndefined();
  expect(fixture.create).not.toHaveBeenCalled();
});
it('rejects a remote response after credentials change before any activation', async () => {
  config.embeddingBackend = 'remote';
  fixture.model = {
    keyId: 'TEST-key',
    modelId: 'TEST-1536',
    capability: 'embedding',
    protocol: 'openai-compatible',
    baseUrl,
    apiKey: 'TEST-secret',
  };
  const { value, command, activate } = service();
  duringHttp = () => {
    fixture.model = { ...fixture.model!, apiKey: 'TEST-changed' };
    value.configurationChanged();
  };
  expect((await command('load')).ok).toBe(false);
  expect(activate).not.toHaveBeenCalled();
  expect(fixture.create).not.toHaveBeenCalled();
  expect(requests).toBe(1);
});
it('aborts owned file work at quit and drains only after physical completion', async () => {
  const started = deferred(),
    physical = deferred();
  let aborted = false;
  fixture.download.mockImplementation(async (_id: string, signal: AbortSignal) => {
    started.resolve();
    signal.addEventListener(
      'abort',
      () => {
        aborted = true;
      },
      { once: true },
    );
    await physical.promise;
    signal.throwIfAborted();
  });
  const { value, command } = service();
  const download = command('download');
  await started.promise;
  let quitComplete = false;
  const quitting = value.prepareQuit().then(() => {
    quitComplete = true;
  });
  expect(aborted).toBe(true);
  await Promise.resolve();
  expect(quitComplete).toBe(false);
  physical.resolve();
  expect((await download).ok).toBe(false);
  await quitting;
  await value.finishQuit();
  expect(quitComplete).toBe(true);
});
it('admits one load before asynchronous cleanup and leaves the first attempt loading when a duplicate is refused', async () => {
  const opening = deferred();
  fixture.open.mockReturnValue(opening.promise);
  const { value, command } = service();
  await command('inspect');
  const first = command('load');
  const duplicate = await command('load');
  expect(duplicate).toMatchObject({ ok: false, error: 'embedding-busy' });
  expect(value.snapshot.runtime.phase).toBe('loading');
  await vi.waitFor(() => expect(fixture.open).toHaveBeenCalledTimes(1));
  opening.resolve();
  expect((await first).ok).toBe(true);
  expect(fixture.create).toHaveBeenCalledTimes(1);
  await command('unload');
});
it('retains a candidate after physical exit failure and refuses replacement ownership on retry', async () => {
  fixture.load.mockRejectedValue(new Error('TEST load refusal'));
  fixture.shutdown.mockRejectedValue(new Error('TEST exit not observed'));
  const { command, activate } = service();
  await command('inspect');
  expect((await command('load')).ok).toBe(false);
  expect((await command('load')).ok).toBe(false);
  expect(fixture.create).toHaveBeenCalledTimes(1);
  expect(fixture.shutdown).toHaveBeenCalledTimes(1);
  expect(activate).not.toHaveBeenCalled();
  expect(fixture.active).toBeUndefined();
});
it('revokes an old remote credential without silently querying it or selecting local', async () => {
  config.embeddingBackend = 'remote';
  fixture.model = {
    keyId: 'TEST-key',
    modelId: 'TEST-1536',
    capability: 'embedding',
    protocol: 'openai-compatible',
    baseUrl,
    apiKey: 'TEST-secret',
  };
  const { value, command } = service();
  expect((await command('load')).ok).toBe(true);
  const original = fixture.active!;
  const revision = original.selectionRevision;
  fixture.model = null;
  value.configurationChanged();
  await expect(
    original.provider.embed(
      {
        projectId: 'a',
        requestId: 'r',
        logicalQueryId: 'q',
        indexGeneration: 'g',
        selectionRevision: revision,
        priority: 'foreground',
      },
      [{ kind: 'query', text: 'TEST revoked' }],
    ),
  ).rejects.toThrow('original key removed');
  expect(requests).toBe(1);
  expect(fixture.create).not.toHaveBeenCalled();
  await command('unload');
});
it('unloads a loading owner only after its exact physical exit and accepts no late activation', async () => {
  const opening = deferred();
  fixture.open.mockReturnValue(opening.promise);
  const { value, command, activate } = service();
  await command('inspect');
  const load = command('load');
  await vi.waitFor(() => expect(fixture.open).toHaveBeenCalledTimes(1));
  const unload = command('unload');
  expect(value.snapshot.runtime.phase).toBe('unloading');
  opening.resolve();
  expect((await load).ok).toBe(false);
  expect((await unload).ok).toBe(true);
  expect(fixture.retireFailed).toHaveBeenCalledTimes(1);
  expect(fixture.shutdown).not.toHaveBeenCalled();
  expect(activate).not.toHaveBeenCalled();
  expect(value.snapshot).toMatchObject({ runtime: { phase: 'unloaded' }, activeBackend: null });
});
it.each(['unload', 'quit'] as const)(
  'interrupts an actual owner opening on %s and waits for its exact physical exit',
  async (action) => {
    const opening = pendingOpening();
    const { value, command, activate } = service();
    await command('inspect');
    const loading = command('load');
    await opening.entered.promise;
    let completed = false;
    const stopping = (action === 'unload' ? command('unload') : value.prepareQuit()).then(
      (result) => {
        completed = true;
        return result;
      },
    );
    expect(opening.aborted).toBe(true);
    expect(opening.broker.retireFailed).toHaveBeenCalledTimes(1);
    await Promise.resolve();
    expect(completed).toBe(false);
    expect(opening.broker.settled).toBe(false);
    opening.exit.resolve();
    await stopping;
    expect((await loading).ok).toBe(false);
    expect(opening.broker.settled).toBe(true);
    expect(activate).not.toHaveBeenCalled();
    expect(fixture.create).toHaveBeenCalledTimes(1);
  },
);
it('retains the exact opening candidate when retirement cannot observe exit and refuses a replacement', async () => {
  const opening = pendingOpening();
  const { command, activate } = service();
  await command('inspect');
  const loading = command('load');
  await opening.entered.promise;
  const stopping = command('unload');
  opening.exit.reject(new Error('TEST exit unobserved'));
  expect((await stopping).ok).toBe(false);
  expect((await loading).ok).toBe(false);
  expect((await command('load')).ok).toBe(false);
  expect(opening.broker.settled).toBe(false);
  expect(opening.broker.retireFailed).toHaveBeenCalledTimes(1);
  expect(fixture.create).toHaveBeenCalledTimes(1);
  expect(activate).not.toHaveBeenCalled();
});
it('adopts a committed owner before reporting a later desired selection as pending', async () => {
  config.embeddingBackend = 'remote';
  fixture.model = {
    keyId: 'TEST-key',
    modelId: 'TEST-1536',
    capability: 'embedding',
    protocol: 'openai-compatible',
    baseUrl,
    apiKey: 'TEST-secret',
  };
  const { value, command } = service({
    onActivate: async (owner) => {
      owner.assertCurrent();
      publish(owner); // Backend atomic commit succeeded.
      config.embeddingBackend = 'local';
      value.configurationChanged(); // Later author action before acknowledgment.
    },
  });
  const result = await command('load');
  expect(result).toMatchObject({ ok: false, error: 'selection-changed' });
  expect(value.snapshot).toMatchObject({
    backend: 'local',
    activeBackend: 'remote',
    runtime: { phase: 'unloaded' },
    activation: { phase: 'pending' },
  });
  fixture.active!.assertCurrent();
  expect(fixture.create).not.toHaveBeenCalled();
  expect((await command('unload')).ok).toBe(true);
  expect(fixture.active).toBeUndefined();
});
it('leaves a synchronously refused target with Main and shuts its exact local owner once', async () => {
  const refused = vi.fn(() => {
    throw new Error('TEST synchronous admission refusal');
  });
  const { command } = service({ prepareVector: refused });
  await command('inspect');
  expect((await command('load')).ok).toBe(false);
  expect(refused).toHaveBeenCalledTimes(1);
  expect(fixture.handles).toHaveLength(0);
  expect(fixture.shutdown).toHaveBeenCalledTimes(1);
});
it('uses the returned handle alone to dispose a failed ready target', async () => {
  const failed = deferred();
  fixture.ready = failed.promise;
  const { command } = service();
  await command('inspect');
  const loading = command('load');
  await vi.waitFor(() => expect(fixture.handles).toHaveLength(1));
  failed.reject(new Error('TEST target build refused'));
  expect((await loading).ok).toBe(false);
  expect(fixture.handles[0]!.dispose).toHaveBeenCalledTimes(1);
  expect(fixture.shutdown).toHaveBeenCalledTimes(1);
  expect(fixture.active).toBeUndefined();
});
it('records a commit with failed old retirement without disposing the published target', async () => {
  config.embeddingBackend = 'remote';
  fixture.model = {
    keyId: 'TEST-key',
    modelId: 'TEST-1536',
    capability: 'embedding',
    protocol: 'openai-compatible',
    baseUrl,
    apiKey: 'TEST-secret',
  };
  const { value, command } = service({
    onActivate: async (owner) => {
      publish(owner);
      throw new Error('TEST old exit unknown');
    },
  });
  expect((await command('load')).ok).toBe(false);
  expect(value.snapshot).toMatchObject({
    activeBackend: 'remote',
    activation: { phase: 'cleanup-failed', errorCode: 'embedding-retirement-failed' },
  });
  expect(fixture.handles[0]!.handle.receipt.activationCommitted).toBe(true);
  expect(fixture.handles[0]!.dispose).not.toHaveBeenCalled();
  expect((await command('load')).ok).toBe(false);
  expect(requests).toBe(1);
  await value.prepareQuit();
  expect(fixture.handles[0]!.dispose).not.toHaveBeenCalled();
});
it('keeps historical committed cleanup rights when a later owner is the current pointer', async () => {
  config.embeddingBackend = 'remote';
  fixture.model = {
    keyId: 'TEST-key',
    modelId: 'TEST-1536',
    capability: 'embedding',
    protocol: 'openai-compatible',
    baseUrl,
    apiKey: 'TEST-secret',
  };
  let later: VectorIntegrationOwner | undefined;
  const { value, command } = service({
    onActivate: async (owner) => {
      publish(owner);
      later = { ...owner, selectionRevision: 'TEST-later-owner', assertCurrent() {} };
      fixture.active = later; // Actual current pointer changed; the first commit fact remains true.
      throw new Error('TEST reply after a later publication');
    },
  });
  expect((await command('load')).ok).toBe(false);
  expect(value.snapshot.activeSelectionRevision).toBe('TEST-later-owner');
  expect(fixture.handles[0]!.handle.receipt.activationCommitted).toBe(true);
  expect(fixture.handles[0]!.dispose).not.toHaveBeenCalled();
  expect(fixture.active).toBe(later);
});
it('does not block prepareQuit or independently unload a transferred target before backend terminal close', async () => {
  const building = deferred();
  fixture.ready = building.promise;
  const { value, command } = service();
  await command('inspect');
  const loading = command('load');
  await vi.waitFor(() => expect(fixture.handles).toHaveLength(1));
  await value.prepareQuit();
  expect(fixture.shutdown).not.toHaveBeenCalled();
  expect(fixture.handles[0]!.dispose).not.toHaveBeenCalled();
  await fixture.handles[0]!.handle.dispose(); // Controlled backend terminal owner, not Main.prepareQuit.
  expect((await loading).ok).toBe(false);
  expect(fixture.shutdown).toHaveBeenCalledTimes(1);
  await value.finishQuit();
});
it('rejects pending ABA with the real operation signal despite an identical restored selection revision', async () => {
  const building = deferred();
  fixture.ready = building.promise;
  const { value, command, activate } = service();
  await command('inspect');
  const original = value.snapshot.selectionRevision;
  const loading = command('load');
  await vi.waitFor(() => expect(fixture.handles).toHaveLength(1));
  config.embeddingBackend = 'remote';
  value.configurationChanged();
  config.embeddingBackend = 'local';
  value.configurationChanged();
  expect(value.snapshot.selectionRevision).toBe(original);
  building.resolve();
  expect((await loading).ok).toBe(false);
  expect(activate).not.toHaveBeenCalled();
  expect(fixture.handles[0]!.dispose).toHaveBeenCalledTimes(1);
});
it('restores an existing configured remote through actual HTTP and leaves an unconfigured remote pending', async () => {
  config.embeddingBackend = 'remote';
  const missing = service();
  await missing.value.restoreStartup();
  expect(missing.value.snapshot).toMatchObject({
    runtime: { phase: 'unloaded' },
    activation: { phase: 'pending', errorCode: 'no-embedding-model' },
  });
  expect(requests).toBe(0);
  fixture.model = {
    keyId: 'TEST-key',
    modelId: 'TEST-1536',
    capability: 'embedding',
    protocol: 'openai-compatible',
    baseUrl,
    apiKey: 'TEST-secret',
  };
  const { value } = service();
  await value.restoreStartup();
  expect(requests).toBe(1);
  expect(value.snapshot).toMatchObject({
    activeBackend: 'remote',
    activation: { phase: 'provider-active' },
  });
  expect(fixture.create).not.toHaveBeenCalled();
  expect(fixture.download).not.toHaveBeenCalled();
});
it('restores persisted local only after verification without downloading', async () => {
  const { value } = service();
  await value.restoreStartup();
  expect(fixture.verify).toHaveBeenCalledTimes(1);
  expect(fixture.load).toHaveBeenCalledTimes(1);
  expect(fixture.download).not.toHaveBeenCalled();
  expect(requests).toBe(0);
  expect(value.snapshot).toMatchObject({
    activeBackend: 'local',
    activation: { phase: 'provider-active' },
  });
});
it('keeps missing local files and a user-initiated download file-only during startup restoration', async () => {
  fixture.inspectPhase = 'missing';
  const missing = service();
  await missing.value.restoreStartup();
  expect(missing.value.snapshot).toMatchObject({
    activeBackend: null,
    activation: { phase: 'pending', errorCode: 'artifact-missing' },
  });
  expect(fixture.create).not.toHaveBeenCalled();
  expect(fixture.download).not.toHaveBeenCalled();
  fixture.inspectPhase = undefined;
  const downloaded = service();
  await downloaded.command('download');
  await downloaded.value.restoreStartup();
  expect(fixture.create).not.toHaveBeenCalled();
  expect(fixture.load).not.toHaveBeenCalled();
  expect(requests).toBe(0);
});
it('does not resurrect a saved local load after Stop supersedes startup verification', async () => {
  const verification = deferred();
  fixture.verify.mockReturnValue(verification.promise);
  const { value, command } = service();
  const restoring = value.restoreStartup();
  await vi.waitFor(() => expect(fixture.verify).toHaveBeenCalledTimes(1));
  expect((await command('unload')).ok).toBe(true);
  verification.resolve();
  await restoring;
  expect(fixture.load).not.toHaveBeenCalled();
  expect(fixture.create).not.toHaveBeenCalled();
  expect(value.snapshot.runtime.phase).toBe('unloaded');
});
it.each(['Stop', 'new selection', 'ABA'] as const)(
  'does not restore after %s supersedes the initial inspection',
  async (action) => {
    const entered = deferred(),
      inspection = deferred();
    fixture.inspectGate = { entered: entered.resolve, released: inspection.promise };
    const { value, command } = service();
    const originalRevision = value.snapshot.selectionRevision;
    const restoring = value.restoreStartup();
    await entered.promise;
    try {
      if (action === 'Stop') expect((await command('unload')).ok).toBe(true);
      else {
        fixture.model = {
          keyId: 'TEST-key',
          modelId: 'TEST-new-choice',
          capability: 'embedding',
          protocol: 'openai-compatible',
          baseUrl,
          apiKey: 'TEST-secret',
        };
        config.embeddingBackend = 'remote';
        value.configurationChanged();
        if (action === 'ABA') {
          config.embeddingBackend = 'local';
          value.configurationChanged();
          expect(value.snapshot.selectionRevision).toBe(originalRevision);
        }
      }
    } finally {
      inspection.resolve();
      await restoring;
    }
    expect(fixture.create).not.toHaveBeenCalled();
    expect(fixture.load).not.toHaveBeenCalled();
    expect(fixture.verify).not.toHaveBeenCalled();
    expect(fixture.active).toBeUndefined();
    expect(requests).toBe(0);
    expect(value.snapshot.runtime.phase).toBe('unloaded');
  },
);
it.each(['verification', 'load'] as const)(
  'does not fall back from saved local when %s fails on startup',
  async (stage) => {
    fixture.model = {
      keyId: 'TEST-key',
      modelId: 'TEST-1536',
      capability: 'embedding',
      protocol: 'openai-compatible',
      baseUrl,
      apiKey: 'TEST-secret',
    };
    if (stage === 'verification')
      fixture.verify.mockRejectedValue(new Error('TEST integrity refusal'));
    else fixture.load.mockRejectedValue(new Error('TEST native load refusal'));
    const { value } = service();
    await expect(value.restoreStartup()).rejects.toThrow();
    expect(fixture.download).not.toHaveBeenCalled();
    expect(requests).toBe(0);
    expect(fixture.active).toBeUndefined();
  },
);

it.each(['headers', 'body'] as const)(
  'remote probe deadline physically closes stalled %s',
  async (stage) => {
    const deadline = new AbortController(),
      entered = deferred(),
      closed = deferred();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
    config.embeddingBackend = 'remote';
    fixture.model = {
      keyId: 'TEST-key',
      modelId: 'TEST-1536',
      capability: 'embedding',
      protocol: 'openai-compatible',
      baseUrl,
      apiKey: 'TEST-secret',
    };
    stalledHttp = stage;
    retryHttpOnce = stage === 'body';
    duringHttp = entered.resolve;
    responseClosed = closed.resolve;
    const { value, command } = service();
    const restoring = value.restoreStartup().then(
      () => true,
      () => false,
    );
    try {
      await entered.promise;
      expect(timeout).toHaveBeenCalledTimes(1);
      expect(timeout).toHaveBeenCalledWith(30_000);
      deadline.abort(new DOMException('TEST total probe deadline', 'TimeoutError'));
      expect(await restoring).toBe(false);
      await closed.promise;
      expect(requests).toBe(stage === 'body' ? 2 : 1);
      expect(fixture.active).toBeUndefined();
      expect(fixture.handles).toHaveLength(0);
      expect(value.snapshot.runtime.phase).toBe('failed');
    } finally {
      await command('unload');
      await restoring;
      timeout.mockRestore();
    }
  },
);
it('remote probe obeys Stop before its deadline', async () => {
  const deadline = new AbortController(),
    entered = deferred(),
    closed = deferred();
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
  config.embeddingBackend = 'remote';
  fixture.model = {
    keyId: 'TEST-key',
    modelId: 'TEST-1536',
    capability: 'embedding',
    protocol: 'openai-compatible',
    baseUrl,
    apiKey: 'TEST-secret',
  };
  stalledHttp = 'headers';
  duringHttp = entered.resolve;
  responseClosed = closed.resolve;
  const { value, command } = service();
  const restoring = value.restoreStartup().then(
    () => true,
    () => false,
  );
  try {
    await entered.promise;
    expect(timeout).toHaveBeenCalledTimes(1);
    expect(timeout).toHaveBeenCalledWith(30_000);
    expect((await command('unload')).ok).toBe(true);
    expect(await restoring).toBe(false);
    await closed.promise;
    expect(deadline.signal.aborted).toBe(false);
    expect(fixture.active).toBeUndefined();
    expect(value.snapshot.runtime.phase).toBe('unloaded');
  } finally {
    await command('unload');
    await restoring;
    timeout.mockRestore();
  }
});

it('blocks the remote embedding probe when load is scoped to a local-only project', async () => {
  const projectDir = mkdtempSync(path.join(tmpdir(), 'closure-embedding-local-only-'));
  try {
    const document = createEmptyProjectDocument('Embedding local-only') as unknown as Record<
      string,
      unknown
    >;
    document.creative_preferences = { localModelOnly: true };
    saveProject(projectDir, document as never);
    fixture.model = {
      keyId: 'remote-embedding-key',
      modelId: 'remote-embedding-model',
      protocol: 'openai-compatible',
      capability: 'embedding',
      baseUrl: 'https://embeddings.example.test/v1',
      apiKey: 'sk-test',
    } as ResolvedModel;
    config = {
      keys: [
        {
          id: 'remote-embedding-key',
          name: 'Remote embedding',
          protocol: 'openai-compatible',
          baseUrl: 'https://embeddings.example.test/v1',
          apiKey: 'sk-test',
          models: [
            {
              id: 'remote-embedding-model',
              alias: 'Remote embedding',
              capability: 'embedding',
              enabled: true,
            },
          ],
        },
      ],
      embeddingBackend: 'remote',
      embeddingModel: { keyId: 'remote-embedding-key', modelId: 'remote-embedding-model' },
    } as ModelConfig;
    const scoped = service({ readConfig: () => config });
    const before = requests;
    const result = await scoped.value.command(
      {
        action: 'load',
        catalogId: ARTIFACT_ID,
        selectionRevision: scoped.value.snapshot.selectionRevision,
      },
      undefined,
      projectDir,
    );
    expect(result).toMatchObject({ ok: false, error: 'local-only-model-blocked' });
    expect(requests).toBe(before);
  } finally {
    rmSync(projectDir, { recursive: true, force: true });
  }
});

it('ensureLoadedForCall transparently cold-starts EmbeddingGemma 2 after manual unload and coalesces concurrent callers into a single load', async () => {
  config.embeddingBackend = 'local';
  const { value, command } = service();
  try {
    await value.restoreStartup();
    expect(fixture.active).toBeDefined();
    expect(fixture.load).toHaveBeenCalledTimes(1);

    // User clicks "释放显存" (unload)
    expect((await command('unload')).ok).toBe(true);
    expect(fixture.active).toBeUndefined();
    expect(value.snapshot.runtime.phase).toBe('unloaded');

    // Gate the next load to verify 3 concurrent cold-start calls share ONE launch
    const loadGate = deferred();
    const loadEntered = deferred();
    fixture.load.mockImplementationOnce(async () => {
      loadEntered.resolve();
      await loadGate.promise;
    });

    const c1 = value.ensureLoadedForCall();
    const c2 = value.ensureLoadedForCall();
    const c3 = value.ensureLoadedForCall();
    await loadEntered.promise;
    loadGate.resolve();

    expect(await Promise.all([c1, c2, c3])).toEqual([true, true, true]);
    expect(fixture.active).toBeDefined();
    expect(fixture.load).toHaveBeenCalledTimes(2);
    expect(value.snapshot.runtime.phase).toBe('ready');
  } finally {
    await value.prepareQuit();
    await value.finishQuit();
  }
});

it('clears stale no-embedding-model error when auto-switching to local after download and while loading', async () => {
  config = { keys: [] };
  fixture.inspectPhase = 'missing';
  const persistDefaultLocalBackend = vi.fn(() => {
    if (config.embeddingBackend === undefined && !config.embeddingModel)
      config.embeddingBackend = 'local';
  });
  const loadEntered = deferred();
  const loadGate = deferred();
  fixture.load.mockImplementationOnce(async () => {
    loadEntered.resolve();
    await loadGate.promise;
  });

  const { value, command } = service({
    defaultLocalWhenUnconfigured: true,
    persistDefaultLocalBackend,
  });
  const loadingSnapshots: Array<{
    backend: string;
    runtimePhase: string;
    activationPhase: string;
    activationError: string | null;
  }> = [];
  const off = value.subscribe((snap) => {
    if (snap.runtime.phase === 'loading') {
      loadingSnapshots.push({
        backend: snap.backend,
        runtimePhase: snap.runtime.phase,
        activationPhase: snap.activation.phase,
        activationError: snap.activation.errorCode,
      });
    }
  });

  try {
    await value.restoreStartup();
    expect(value.snapshot).toMatchObject({
      backend: 'remote',
      activation: { phase: 'pending', errorCode: 'no-embedding-model' },
    });

    const downloading = command('download');
    await loadEntered.promise;
    expect(persistDefaultLocalBackend).toHaveBeenCalledTimes(1);
    expect(value.snapshot).toMatchObject({
      backend: 'local',
      runtime: { phase: 'loading', errorCode: null },
      activation: { phase: 'pending', errorCode: null },
    });
    expect(loadingSnapshots.length).toBeGreaterThan(0);
    expect(loadingSnapshots.every((snap) => snap.activationError === null)).toBe(true);

    loadGate.resolve();
    expect((await downloading).ok).toBe(true);
    expect(value.snapshot).toMatchObject({
      backend: 'local',
      runtime: { phase: 'ready', errorCode: null },
      activation: { phase: 'provider-active', errorCode: null },
    });
  } finally {
    off();
    await value.prepareQuit();
    await value.finishQuit();
  }
});

it('auto-switches unconfigured startup to local when weights already exist on disk, without overwriting explicit remote', async () => {
  const tempWritable = mkdtempSync(path.join(tmpdir(), 'TEST-embedding-autolocal-'));
  try {
    for (const file of ARTIFACT_FILES) {
      const fullPath = path.join(tempWritable, file.path);
      mkdirSync(path.dirname(fullPath), { recursive: true });
      writeFileSync(fullPath, 'fixture');
    }

    // 1) Unconfigured profile + existing weights on disk -> auto-switch & persist 'local'
    config = { keys: [] };
    const persistLocal = vi.fn(() => {
      if (config.embeddingBackend === undefined && !config.embeddingModel)
        config.embeddingBackend = 'local';
    });
    const autoSvc = service({
      writableRoot: tempWritable,
      defaultLocalWhenUnconfigured: true,
      persistDefaultLocalBackend: persistLocal,
    });
    try {
      await autoSvc.value.restoreStartup();
      expect(persistLocal).toHaveBeenCalledTimes(1);
      expect(config.embeddingBackend).toBe('local');
      expect(autoSvc.value.snapshot).toMatchObject({
        backend: 'local',
        activeBackend: 'local',
        activation: { phase: 'provider-active', errorCode: null },
      });
    } finally {
      await autoSvc.value.prepareQuit();
      await autoSvc.value.finishQuit();
    }

    // 2) Explicit 'remote' profile + existing weights on disk -> never overwritten
    fixture.active = undefined;
    config = { keys: [], embeddingBackend: 'remote' };
    const persistRemote = vi.fn();
    const remoteSvc = service({
      writableRoot: tempWritable,
      defaultLocalWhenUnconfigured: true,
      persistDefaultLocalBackend: persistRemote,
    });
    try {
      await remoteSvc.value.restoreStartup();
      expect(persistRemote).not.toHaveBeenCalled();
      expect(config.embeddingBackend).toBe('remote');
      expect(remoteSvc.value.snapshot).toMatchObject({
        backend: 'remote',
        activation: { phase: 'pending', errorCode: 'no-embedding-model' },
      });
    } finally {
      await remoteSvc.value.prepareQuit();
      await remoteSvc.value.finishQuit();
    }
  } finally {
    rmSync(tempWritable, { recursive: true, force: true });
  }
});
