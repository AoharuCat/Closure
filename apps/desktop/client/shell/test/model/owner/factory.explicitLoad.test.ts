import { beforeEach, expect, it, vi } from 'vitest';
import { createLocalResources } from '@closure/shell-core/core/localResources';
import { createTrustedEmbeddingOwner } from '@closure/pi-runtime-host/model/localEmbedding/owner/factory';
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

it('explicit preparation loads through the original owner without a synthetic inference', async () => {
  controls.failLoad = false;
  const { resources, owner } = fixture();
  const residency = await owner.open();
  expect(residency.runtime.state).toBe('unloaded');
  await residency.load(context('explicit-load'));
  expect(residency.runtime.state).toBe('ready');
  expect(controls.infers).toBe(0);
  expect(
    controls.ports[0].messages.filter(
      (message) => message.kind === 'request' && message.operation === 'load',
    ),
  ).toHaveLength(1);
  await residency.load(context('already-loaded'));
  expect(
    controls.ports[0].messages.filter(
      (message) => message.kind === 'request' && message.operation === 'load',
    ),
  ).toHaveLength(1);
  await owner.shutdown();
  expect(residency.broker.evidence.exit?.code).toBe(0);
  await expect(residency.load(context('after-exit'))).rejects.toMatchObject({
    code: 'unavailable',
  });
  resources.seal();
  await resources.drain();
});

it('explicit preparation keeps stale selection and dead residency refusal before load', async () => {
  controls.failLoad = false;
  const { resources, owner } = fixture();
  const residency = await owner.open();
  await expect(
    residency.load({ ...context('stale-selection'), selectionRevision: 'stale' }),
  ).rejects.toMatchObject({ code: 'selection-changed' });
  expect(
    controls.ports[0].messages.some(
      (message) => message.kind === 'request' && message.operation === 'load',
    ),
  ).toBe(false);
  controls.ports[0].exit();
  await expect(residency.load(context('dead-worker'))).rejects.toMatchObject({
    code: 'fresh-process-required',
  });
  await owner.retireFailed();
  resources.seal();
  await resources.drain();
});
