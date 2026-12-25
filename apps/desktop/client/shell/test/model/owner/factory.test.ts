import { beforeEach, expect, it, vi } from 'vitest';
import path from 'node:path';
import { RetrievalQuerySession } from '@closure/storage-engine/db/retrievalQuerySession';
import { createLocalResources } from '@closure/shell-core/core/localResources';
import {
  createTrustedEmbeddingOwner,
  createNodeComponentOwner,
} from '@closure/pi-runtime-host/model/localEmbedding/owner/factory';
import type {
  TransportEvent,
  WorkMessage,
  CancelMessage,
  ExitCommitMessage,
} from '@closure/pi-runtime-host/model/localEmbedding/owner/protocol';
import type { RuntimeBuild } from '@closure/pi-runtime-host/model/localEmbedding/types';

// Controlled capabilities, verification and ports prove lifecycle composition only, never native provenance.
const controls = vi.hoisted(() => ({
  ports: [] as Array<{
    exit(code?: number): void;
    retirements: number;
    paths: Record<string, string>;
    messages: (WorkMessage | CancelMessage | ExitCommitMessage)[];
  }>,
  failLoad: true,
  failDispose: false,
  created: undefined as (() => void) | undefined,
  loadEntered: undefined as (() => void) | undefined,
  holdInfer: false,
  infers: 0,
  entered: undefined as (() => void) | undefined,
  finish: undefined as (() => void) | undefined,
  build: {
    transformers: '4.3.2',
    ort: '1.31.1',
    platform: 'win32',
    arch: 'x64',
    provider: 'cpu',
    nativePayloadSha256: 'a'.repeat(64),
  } as RuntimeBuild,
}));
vi.mock('@closure/pi-runtime-host/model/localEmbedding/owner/admission', () => ({
  async admitEmbeddingRuntime(directory: string) {
    return {
      directory: directory + '/canonical-admitted',
      entry: 'controlled-only',
      build: controls.build,
    };
  },
  async admitOrtComponent(directory: string) {
    return { directory };
  },
}));
vi.mock('@closure/pi-runtime-host/model/localEmbedding/artifacts', () => ({
  async verifyArtifactsForLoad(directory: string) {
    return { directory, async assertUnchanged() {} };
  },
}));
vi.mock('@closure/pi-runtime-host/model/localEmbedding/owner/transports', () => {
  function create(_utility: unknown, paths: Record<string, string>) {
    let sink!: (event: TransportEvent) => void;
    const port = {
      retirements: 0,
      paths,
      messages: [] as (WorkMessage | CancelMessage | ExitCommitMessage)[],
      exit(code = 1) {
        sink({ kind: 'exit', evidence: { code, signal: null } });
      },
    };
    controls.ports.push(port);
    controls.created?.();
    return {
      listen(listener: (event: TransportEvent) => void) {
        sink = listener;
        return () => {};
      },
      retire() {
        ++port.retirements;
      },
      send(message: WorkMessage | CancelMessage | ExitCommitMessage) {
        port.messages.push(message);
        if (message.kind === 'commit-exit') {
          port.exit(0);
          return;
        }
        if (message.kind !== 'request') return;
        let outcome: unknown = { ok: true, value: null };
        if (message.operation === 'initialize')
          outcome = { ok: true, value: { build: controls.build } };
        if (message.operation === 'load')
          outcome = controls.failLoad
            ? { ok: false, code: 'fresh-process-required', message: 'controlled native-load latch' }
            : { ok: true, value: { runtimeBuild: controls.build } };
        if (message.operation === 'dispose' && controls.failDispose)
          outcome = {
            ok: false,
            code: 'disposal-failed',
            message: 'controlled native disposal uncertainty',
          };
        if (message.operation === 'infer') {
          ++controls.infers;
          outcome = {
            ok: true,
            value: [Array.from({ length: 768 }, (_, index) => (index === 0 ? 1 : 0))],
          };
          controls.entered?.();
        }
        const reply = () =>
          sink({ kind: 'message', value: { ...message, kind: 'settled', outcome } });
        if (message.operation === 'infer' && controls.holdInfer) controls.finish = reply;
        else reply();
        if (message.operation === 'load') controls.loadEntered?.();
      },
    };
  }
  return { createElectronEmbeddingTransport: create, createNodeComponentTransport: create };
});

beforeEach(() => {
  controls.ports = [];
  controls.failLoad = true;
  controls.holdInfer = false;
  controls.infers = 0;
  controls.entered = undefined;
  controls.finish = undefined;
  controls.created = undefined;
  controls.loadEntered = undefined;
  controls.failDispose = false;
});
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function fixture(resources = createLocalResources()) {
  const owner = createTrustedEmbeddingOwner({
    utility: {
      fork() {
        throw new Error('controlled transport replaced this boundary');
      },
    },
    resources,
    dimension: 128,
    selectionRevision: 'selected',
    workerEntry: 'controlled-entry',
    runtimeDirectory: 'controlled-root',
    modelDirectory: 'controlled-model',
  });
  return { resources, owner };
}
const context = (requestId: string) => ({
  projectId: 'project',
  requestId,
  logicalQueryId: 'query',
  indexGeneration: 'generation',
  selectionRevision: 'selected',
  priority: 'foreground' as const,
});

it('replaces a latched parent runtime backend and provider only after owned exit', async () => {
  const { resources, owner } = fixture();
  const old = await owner.open();
  const context = {
    projectId: 'project',
    requestId: 'first',
    logicalQueryId: 'query',
    indexGeneration: 'generation',
    selectionRevision: 'selected',
    priority: 'foreground' as const,
  };
  expect(old.provider.descriptor.observedRuntime).toBeNull();
  const entered = deferred();
  controls.loadEntered = entered.resolve;
  // Owner unload cancels this logical holder; the uncertain physical load remains held independently.
  const failed = expect(
    old.provider.embed(context, [{ kind: 'query', text: 'controlled text' }]),
  ).rejects.toMatchObject({ code: 'selection-changed' });
  await entered.promise;
  expect(old.broker.evidence).toMatchObject({ inflight: 1, exit: null });
  const retirement = owner.retireFailed();
  expect(controls.ports[0].retirements).toBe(1);
  await expect(owner.open()).rejects.toMatchObject({ code: 'unavailable' });
  expect(old.broker.evidence.exit).toBeNull();
  controls.ports[0].exit();
  await retirement;
  await failed;
  expect(old.runtime.state).toBe('failed');
  expect(old.provider.descriptor.observedRuntime).toBeNull();
  controls.failLoad = false;
  const next = await owner.open();
  expect(next.runtime).not.toBe(old.runtime);
  expect(next.provider).not.toBe(old.provider);
  expect(next.runtime.identity.runtimeId).not.toBe(old.runtime.identity.runtimeId);
  expect(next.broker.epoch).toBe(2);
  await expect(
    old.provider.embed({ ...context, requestId: 'stale' }, [
      { kind: 'query', text: 'controlled text' },
    ]),
  ).rejects.toMatchObject({ code: 'fresh-process-required' });
  const result = await next.provider.embed({ ...context, requestId: 'new' }, [
    { kind: 'query', text: 'controlled text' },
  ]);
  expect(result.vectors[0]).toHaveLength(128);
  const finalRetirement = owner.retireFailed();
  controls.ports[1].exit();
  await finalRetirement;
  resources.seal();
  await resources.drain();
});

it('preserves the original duplicate caller guard through the new provider route', async () => {
  controls.failLoad = false;
  controls.holdInfer = true;
  const entered = deferred();
  controls.entered = entered.resolve;
  const { resources, owner } = fixture();
  const residency = await owner.open();
  const first = residency.provider.embed(context('duplicate'), [
    { kind: 'query', text: 'first text' },
  ]);
  await entered.promise;
  await expect(
    residency.provider.embed({ ...context('duplicate'), logicalQueryId: 'other-query' }, [
      { kind: 'query', text: 'different text' },
    ]),
  ).rejects.toMatchObject({ code: 'invalid-input' });
  expect(controls.infers).toBe(1);
  const message = controls.ports[0].messages.find((item) => item.operation === 'infer');
  expect(message).not.toHaveProperty('logical');
  expect(message).not.toHaveProperty('requestId');
  expect(message).not.toHaveProperty('projectId');
  controls.finish!();
  await first;
  const retirement = owner.retireFailed();
  controls.ports[0].exit();
  await retirement;
  resources.seal();
  await resources.drain();
});

it('keeps shared physical inference independent of its canceled creator', async () => {
  controls.failLoad = false;
  controls.holdInfer = true;
  const entered = deferred();
  controls.entered = entered.resolve;
  const { resources, owner } = fixture();
  const residency = await owner.open();
  const shared = new RetrievalQuerySession();
  const cancel = new AbortController();
  const creator = residency.provider.embed(
    { ...context('creator'), signal: cancel.signal },
    [{ kind: 'query', text: 'same text' }],
    shared,
  );
  const rejected = expect(creator).rejects.toBe('creator-canceled');
  await entered.promise;
  const survivor = residency.provider.embed(
    context('survivor'),
    [{ kind: 'query', text: 'same text' }],
    shared,
  );
  cancel.abort('creator-canceled');
  await rejected;
  expect(controls.infers).toBe(1);
  expect(controls.ports[0].messages.filter((message) => message.kind === 'cancel')).toHaveLength(0);
  expect(residency.broker.evidence.inflight).toBe(1);
  controls.finish!();
  expect((await survivor).requestId).toBe('survivor');
  expect(shared.diagnostics).toMatchObject({ embeddingCalls: 1, embeddingReuses: 1 });
  const retirement = owner.retireFailed();
  controls.ports[0].exit();
  await retirement;
  resources.seal();
  await resources.drain();
});

it('cancels one project while retaining physical capacity until its actual settlement', async () => {
  controls.failLoad = false;
  controls.holdInfer = true;
  const entered = deferred();
  controls.entered = entered.resolve;
  const { resources, owner } = fixture();
  const residency = await owner.open();
  const first = residency.provider.embed(context('project-a'), [{ kind: 'query', text: 'work A' }]);
  const rejected = expect(first).rejects.toBe('project-closed');
  await entered.promise;
  residency.cancelProject('project', 'project-closed');
  await rejected;
  expect(residency.broker.evidence.inflight).toBe(1);
  expect(controls.ports[0].messages.filter((message) => message.kind === 'cancel')).toHaveLength(1);
  const oldFinish = controls.finish!;
  const secondEntered = deferred();
  controls.entered = secondEntered.resolve;
  const other = residency.provider.embed({ ...context('project-b'), projectId: 'other-project' }, [
    { kind: 'query', text: 'work B' },
  ]);
  expect(controls.infers).toBe(1);
  oldFinish();
  await secondEntered.promise;
  expect(controls.infers).toBe(2);
  controls.finish!();
  expect((await other).projectId).toBe('other-project');
  const retirement = owner.retireFailed();
  controls.ports[0].exit();
  await retirement;
  resources.seal();
  await resources.drain();
});

it('refuses a cached vector delivered after the exact worker has exited', async () => {
  controls.failLoad = false;
  const { resources, owner } = fixture();
  const residency = await owner.open();
  const shared = new RetrievalQuerySession();
  await residency.provider.embed(context('warm'), [{ kind: 'query', text: 'cached text' }], shared);
  expect(residency.runtime.state).toBe('ready');
  expect(residency.provider.descriptor.observedRuntime).not.toBeNull();
  const cached = residency.provider.embed(
    context('late-cache'),
    [{ kind: 'query', text: 'cached text' }],
    shared,
  );
  const rejected = expect(cached).rejects.toMatchObject({ code: 'fresh-process-required' });
  controls.ports[0].exit();
  await rejected;
  expect(controls.infers).toBe(1);
  expect(residency.runtime.state).toBe('failed');
  expect(residency.runtime.descriptor.observedRuntime).toBeNull();
  expect(residency.provider.descriptor.observedRuntime).toBeNull();
  await owner.retireFailed();
  resources.seal();
  await resources.drain();
});

it('holds worker native initialization behind the existing physical load lane', async () => {
  const resources = createLocalResources();
  const gate = deferred();
  const entered = deferred();
  const created = deferred();
  controls.created = created.resolve;
  const occupied = resources.runPhysical(
    { requestId: 'existing-load', resource: 'load', priority: 'foreground' },
    async () => {
      entered.resolve();
      await gate.promise;
    },
  );
  await entered.promise;
  const { owner } = fixture(resources);
  const opening = owner.open();
  await created.promise;
  expect(controls.ports[0].messages).toHaveLength(0);
  gate.resolve();
  await occupied;
  const residency = await opening;
  expect(controls.ports[0].messages[0].operation).toBe('initialize');
  const retirement = owner.retireFailed();
  controls.ports[0].exit();
  await retirement;
  expect(residency.runtime.descriptor.observedRuntime).toBeNull();
  resources.seal();
  await resources.drain();
});

it('passes canonical admitted runtime and parent verified absolute model roots', async () => {
  controls.failLoad = false;
  const { resources, owner } = fixture();
  await owner.open();
  const port = controls.ports[0];
  expect(port.paths.runtimeDirectory).toBe(path.resolve('controlled-root') + '/canonical-admitted');
  expect(port.paths.workerEntry).toBe(path.resolve('controlled-entry'));
  expect(port.paths.modelDirectory).toBe(path.resolve('controlled-model'));
  await owner.residency!.provider.embed(context('canonical'), [
    { kind: 'query', text: 'canonical path' },
  ]);
  const load = port.messages.find(
    (message): message is WorkMessage => message.kind === 'request' && message.operation === 'load',
  );
  expect(load?.payload).toMatchObject({ directory: path.resolve('controlled-model') });
  const retirement = owner.retireFailed();
  port.exit();
  await retirement;
  resources.seal();
  await resources.drain();
});

it('retries component release only after proven pre-dispatch resource full while keeping admission stopped', async () => {
  const resources = createLocalResources();
  const owner = createNodeComponentOwner(
    'controlled-node',
    { workerEntry: 'entry', runtimeDirectory: 'runtime', modelDirectory: 'identity' },
    resources,
  );
  const residency = await owner.open();
  const gate = deferred();
  const entered = deferred();
  const occupied = resources.runPhysical(
    { requestId: 'occupied-load', resource: 'load', priority: 'foreground' },
    async () => {
      entered.resolve();
      await gate.promise;
    },
  );
  await entered.promise;
  const queued = Array.from({ length: 4 }, (_, index) =>
    resources.runPhysical(
      { requestId: 'queued-' + index, resource: 'load', priority: 'foreground' },
      () => {},
    ),
  );
  await expect(residency.release()).rejects.toMatchObject({ code: 'full', retryable: true });
  const port = controls.ports[0];
  expect(port.messages.filter((message) => message.operation === 'dispose')).toHaveLength(0);
  await expect(residency.infer([1])).rejects.toMatchObject({ code: 'unavailable' });
  gate.resolve();
  await occupied;
  await Promise.all(queued);
  await residency.release();
  expect(port.messages.filter((message) => message.operation === 'dispose')).toHaveLength(1);
  await owner.shutdown();
  expect(residency.broker.evidence.exit?.code).toBe(0);
  resources.seal();
  await resources.drain();
});
it('never retries entered uncertain component disposal before or after actual exit', async () => {
  const resources = createLocalResources();
  const owner = createNodeComponentOwner(
    'controlled-node',
    { workerEntry: 'entry', runtimeDirectory: 'runtime', modelDirectory: 'identity' },
    resources,
  );
  const residency = await owner.open();
  controls.failDispose = true;
  const first = residency.release();
  const rejected = expect(first).rejects.toMatchObject({ code: 'disposal-failed' });
  await Promise.resolve();
  await Promise.resolve();
  const second = residency.release();
  const alsoRejected = expect(second).rejects.toMatchObject({ code: 'disposal-failed' });
  expect(second).toBe(first);
  expect(residency.broker.evidence.exit).toBeNull();
  controls.ports[0].exit();
  await rejected;
  await alsoRejected;
  await expect(residency.release()).rejects.toMatchObject({ code: 'disposal-failed' });
  expect(
    controls.ports[0].messages.filter((message) => message.operation === 'dispose'),
  ).toHaveLength(1);
  resources.seal();
  await resources.drain();
});
