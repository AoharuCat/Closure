import { beforeEach, expect, it, vi } from 'vitest';
import path from 'node:path';
import { createRecipe, describeEmbeddingRecipe } from '../main/model/localEmbedding/recipe';
import { createLocalResources } from '../main/runtime/localResources';
import { RetrievalQuerySession } from '../main/db/retrievalQuerySession';
import type { EmbeddingRequestContext } from '../main/model/localEmbedding/types';
import type { VectorIntegrationOwner, VectorEmbeddingProvider } from '../main/db/vectorIntegration';
import type { VectorBinding, VectorStore } from '../main/db/vectorStore';

const mocks = vi.hoisted(() => ({ open: vi.fn(), prepare: vi.fn(), info: vi.fn(), warn: vi.fn() }));
vi.mock('../main/db/index', () => ({
  getDb: () => ({ prepare: mocks.prepare, transaction: (fn: () => unknown) => fn }),
}));
vi.mock('../main/db/projectRepository', () => ({ getProjectById: vi.fn() }));
vi.mock('../main/db/sqliteVecVectorStore', () => ({ SqliteVecVectorStore: { open: mocks.open } }));
vi.mock('../main/logger', () => ({ getLogger: () => ({ info: mocks.info, warn: mocks.warn }) }));

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
const vector = () => [1, ...new Array<number>(127).fill(0)];
const recipe = createRecipe({
  mode: 'local',
  selectionRevision: 'fixture',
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
const receipt = (context: EmbeddingRequestContext) => ({
  projectId: context.projectId,
  requestId: context.requestId,
  indexGeneration: context.indexGeneration,
  selectionRevision: context.selectionRevision,
  recipe: { id: recipe.id },
  vectors: [vector()],
});
function fixture(resources = createLocalResources(), revision = 'fixture') {
  const embed = vi.fn<VectorEmbeddingProvider['embed']>(async (context) => receipt(context));
  const unload = vi.fn(async () => {});
  const owner: VectorIntegrationOwner = {
    directory: path.resolve(process.env.TEMP!, 'contract-vectors'),
    selectionRevision: revision,
    provider: { descriptor: describeEmbeddingRecipe(recipe), embed },
    resources,
    unload,
    assertCurrent() {},
  };
  return { owner, resources, embed, unload };
}
let integration: typeof import('../main/db/vectorIntegration');
beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  mocks.prepare.mockImplementation(() => ({
    all: () => [],
    get: () => undefined,
    run: () => ({ changes: 0 }),
  }));
  mocks.open.mockImplementation(
    async (_directory: string, binding: VectorBinding): Promise<VectorStore> => {
      const records = new Map<string, { payload: unknown; vector: number[] }>();
      const { vectorPayloadKey } = await import('../main/db/vectorStore');
      return {
        binding,
        put: async (rows) => {
          let inserted = 0;
          for (const row of rows) {
            const key = vectorPayloadKey(binding, row.payload);
            if (!records.has(key)) {
              records.set(key, row);
              inserted++;
            }
          }
          return { inserted };
        },
        get: async (keys) => {
          const out = new Map();
          for (const key of keys) {
            const hit = records.get(key);
            if (hit) out.set(key, hit);
          }
          return out;
        },
        remove: async (keys) => {
          for (const key of keys) records.delete(key);
        },
        count: async () => records.size,
        search: async () => ({ candidates: [], examined: 0, budgetExhausted: false }),
        close: vi.fn(),
      };
    },
  );
  integration = await import('../main/db/vectorIntegration');
}, 30_000);

it('hot retirement leaves the shared pool usable for the next provider and invalidates old witnesses', async () => {
  const old = fixture();
  integration.installVectorIntegration(old.owner);
  const witness = integration.captureVectorIntegrationWitness()!;
  await integration.retireVectorIntegration(old.owner);
  expect(old.unload).toHaveBeenCalledTimes(1);
  expect(integration.vectorIntegrationAvailable()).toBe(false);
  await expect(
    old.resources.runPhysical(
      { requestId: 'other-component', resource: 'download', priority: 'foreground' },
      () => 42,
    ),
  ).resolves.toBe(42);
  const next = fixture(old.resources, 'next');
  integration.installVectorIntegration(next.owner);
  expect(() => witness()).toThrow('admission-closed');
  await expect(
    integration.embedVectorDocument('new', { projectId: 'work-a', generation: 'new' }),
  ).resolves.toEqual(vector());
  await integration.retireVectorIntegration(next.owner);
});

it('wrong or stale owner retirement leaves the healthy active selection untouched', async () => {
  const old = fixture(),
    foreign = fixture(old.resources, 'target');
  integration.installVectorIntegration(old.owner);
  await expect(integration.retireVectorIntegration(foreign.owner)).rejects.toThrow(
    'retirement-owner-mismatch',
  );
  expect(integration.vectorIntegrationDescriptor()).toBe(old.owner.provider.descriptor);
  await expect(
    integration.embedVectorDocument('old remains available', {
      projectId: 'work',
      generation: 'old',
    }),
  ).resolves.toEqual(vector());
  expect(old.unload).not.toHaveBeenCalled();
  await integration.retireVectorIntegration(old.owner);
  integration.installVectorIntegration(foreign.owner);
  await expect(integration.retireVectorIntegration(old.owner)).rejects.toThrow(
    'retirement-owner-mismatch',
  );
  expect(integration.vectorIntegrationAvailable()).toBe(true);
  expect(foreign.unload).not.toHaveBeenCalled();
  await integration.retireVectorIntegration(foreign.owner);
});

it('cancels admission but waits both ignored-cancellation callback settlement and owner exit before detaching', async () => {
  const old = fixture(),
    entered = deferred(),
    physical = deferred(),
    exited = deferred();
  let signal!: AbortSignal;
  old.embed.mockImplementation(async (context) => {
    signal = context.signal!;
    entered.resolve();
    await physical.promise;
    return receipt(context);
  });
  old.unload.mockImplementation(() => exited.promise);
  integration.installVectorIntegration(old.owner);
  const pending = integration.embedVectorDocument('old', { projectId: 'work', generation: 'old' });
  const refusal = expect(pending).rejects.toThrow('admission-closed');
  await entered.promise;
  let detached = false;
  const retiring = integration.retireVectorIntegration(old.owner).then(() => {
    detached = true;
  });
  expect(signal.aborted).toBe(true);
  expect(integration.vectorIntegrationAvailable()).toBe(false);
  expect(() => integration.installVectorIntegration(fixture(old.resources, 'next').owner)).toThrow(
    'owner-already-installed',
  );
  exited.resolve();
  await Promise.resolve();
  expect(detached).toBe(false);
  physical.resolve();
  await refusal;
  await retiring;
  expect(old.unload).toHaveBeenCalledTimes(1);
  expect(
    await integration.embedVectorDocument('not admitted', { projectId: 'work', generation: 'old' }),
  ).toBeNull();
});

it('host cancellation releases its query ticket without cancelling a surviving shared-query consumer', async () => {
  const old = fixture(),
    session = new RetrievalQuerySession(),
    entered = deferred(),
    physical = deferred();
  let physicalSignal!: AbortSignal;
  const identity = {
    projectId: 'work',
    logicalQueryId: 'logical',
    inputFingerprint: 'input',
    modelFingerprint: recipe.id,
    modelRevision: recipe.id,
    recipe: recipe.id,
    modality: 'text',
    preprocessing: 'fixture',
  };
  const run = () =>
    session.embedLocal(identity, (signal) =>
      old.resources.runPhysical(
        { requestId: 'physical-query', resource: 'execute', priority: 'foreground', signal },
        async (owned) => {
          physicalSignal = owned;
          entered.resolve();
          await physical.promise;
          return vector();
        },
      ),
    );
  const survivor = run();
  await entered.promise;
  old.embed.mockImplementation(async (context) => {
    const rows = await session.embedLocal(
      identity,
      () => {
        throw new Error('unexpected second physical operation');
      },
      context.signal,
    );
    return { ...receipt(context), vectors: [rows] };
  });
  old.unload.mockImplementation(async () => {
    await physical.promise;
  });
  integration.installVectorIntegration(old.owner);
  const joined = integration.embedVectorDocument('shared', { projectId: 'work', generation: 'g' });
  const rejected = expect(joined).rejects.toThrow('admission-closed');
  const retiring = integration.retireVectorIntegration(old.owner);
  await rejected;
  expect(physicalSignal.aborted).toBe(false);
  physical.resolve();
  await expect(survivor).resolves.toEqual(vector());
  await retiring;
  expect(session.diagnostics).toMatchObject({ embeddingCalls: 1, embeddingReuses: 1 });
});

it('a held prepared writer cannot publish during retirement or into the newly installed host', async () => {
  const old = fixture(),
    gate = deferred();
  old.unload.mockImplementation(() => gate.promise);
  integration.installVectorIntegration(old.owner);
  const prepared = await integration.prepareWriterVectors(
    { work: { namespace: 'global' }, projectPath: '', refs: [], derived: [], current: () => true },
    integration.VECTOR_POLICIES.claims,
    'assembly',
    [
      {
        entryId: 'card:c1',
        vectorId: 'card:c1#claim',
        kind: 'claim',
        text: 'claim',
        title: '',
        occurrence: 'c1',
      },
    ],
    'claim',
  );
  mocks.prepare.mockClear();
  const retiring = integration.retireVectorIntegration(old.owner);
  expect(() => prepared.publish('old-owner')).toThrow('admission-closed');
  expect(mocks.prepare).not.toHaveBeenCalled();
  prepared.dispose();
  gate.resolve();
  await retiring;
  const store = (await mocks.open.mock.results[0]!.value) as VectorStore;
  expect(store.close).toHaveBeenCalledTimes(1);
  const next = fixture(old.resources, 'next');
  integration.installVectorIntegration(next.owner);
  mocks.prepare.mockClear();
  expect(() => prepared.publish('new-owner')).toThrow('preparation-disposed');
  expect(mocks.prepare).not.toHaveBeenCalled();
  await integration.retireVectorIntegration(next.owner);
});

it('concurrent and abort-reentrant retirement share one captured owner unload', async () => {
  const old = fixture(),
    entered = deferred(),
    physical = deferred();
  let reentrant: Promise<void> | undefined;
  old.embed.mockImplementation(async (context) => {
    context.signal!.addEventListener(
      'abort',
      () => {
        reentrant = integration.retireVectorIntegration(old.owner);
      },
      { once: true },
    );
    entered.resolve();
    await physical.promise;
    return receipt(context);
  });
  integration.installVectorIntegration(old.owner);
  const pending = integration.embedVectorDocument('old', { projectId: 'work', generation: 'g' });
  const refusal = expect(pending).rejects.toThrow('admission-closed');
  await entered.promise;
  const first = integration.retireVectorIntegration(old.owner),
    second = integration.retireVectorIntegration(old.owner);
  physical.resolve();
  await refusal;
  await Promise.all([first, second, reentrant]);
  expect(old.unload).toHaveBeenCalledTimes(1);
});

it('terminal close joins hot retirement and keeps install blocked through native barrier and shared drain', async () => {
  const resources = createLocalResources(),
    old = fixture(resources),
    exited = deferred(),
    native = deferred(),
    otherStarted = deferred(),
    otherDone = deferred();
  const seal = vi.spyOn(resources, 'seal'),
    drain = vi.spyOn(resources, 'drain');
  old.unload.mockImplementation(() => exited.promise);
  integration.installVectorIntegration(old.owner);
  const unrelated = resources.runPhysical(
    { requestId: 'other-native-owner', resource: 'download', priority: 'foreground' },
    async () => {
      otherStarted.resolve();
      await otherDone.promise;
    },
  );
  await otherStarted.promise;
  const retiring = integration.retireVectorIntegration(old.owner);
  const retiredByClose = expect(retiring).rejects.toThrow('terminal-close-started');
  const barrier = vi.fn(() => native.promise);
  const closing = integration.closeVectorIntegration(barrier);
  expect(integration.closeVectorIntegration(barrier)).toBe(closing);
  exited.resolve();
  await retiredByClose;
  expect(seal).not.toHaveBeenCalled();
  expect(barrier).toHaveBeenCalledTimes(1);
  expect(() => integration.installVectorIntegration(fixture(resources, 'next').owner)).toThrow(
    'terminal-close-started',
  );
  native.resolve();
  await Promise.resolve();
  await Promise.resolve();
  expect(seal).toHaveBeenCalledTimes(1);
  expect(drain).toHaveBeenCalledTimes(1);
  let closed = false;
  void closing.then(() => {
    closed = true;
  });
  await Promise.resolve();
  expect(closed).toBe(false);
  otherDone.resolve();
  await unrelated;
  await closing;
  expect(old.unload).toHaveBeenCalledTimes(1);
  await expect(
    resources.runPhysical(
      { requestId: 'after-close', resource: 'load', priority: 'foreground' },
      () => {},
    ),
  ).rejects.toMatchObject({ code: 'sealed' });
});

it('failed unload remains held on explicit retry without pool sealing and cannot admit a replacement', async () => {
  const old = fixture(),
    seal = vi.spyOn(old.resources, 'seal');
  old.unload.mockRejectedValue(new Error('owned-exit-unobserved'));
  integration.installVectorIntegration(old.owner);
  await expect(integration.retireVectorIntegration(old.owner)).rejects.toThrow(
    'retirement-incomplete',
  );
  await expect(integration.retireVectorIntegration(old.owner)).rejects.toThrow(
    'retirement-incomplete',
  );
  expect(old.unload).toHaveBeenCalledTimes(2);
  expect(seal).not.toHaveBeenCalled();
  expect(() => integration.installVectorIntegration(fixture(old.resources).owner)).toThrow(
    'owner-already-installed',
  );
  const barrier = vi.fn(async () => {});
  await expect(integration.closeVectorIntegration(barrier)).rejects.toThrow('close-incomplete');
  expect(barrier).toHaveBeenCalledTimes(1);
  expect(old.unload).toHaveBeenCalledTimes(3);
  expect(seal).not.toHaveBeenCalled();
});

it('terminal close still seals and drains the shared pool after retirement to no provider', async () => {
  const old = fixture(),
    native = deferred(),
    entered = deferred(),
    physical = deferred();
  const seal = vi.spyOn(old.resources, 'seal'),
    drain = vi.spyOn(old.resources, 'drain');
  integration.installVectorIntegration(old.owner);
  await integration.retireVectorIntegration(old.owner);
  const other = old.resources.runPhysical(
    { requestId: 'retained-other-owner', resource: 'download', priority: 'foreground' },
    async () => {
      entered.resolve();
      await physical.promise;
    },
  );
  await entered.promise;
  const closed = integration.closeVectorIntegration(() => native.promise);
  expect(seal).not.toHaveBeenCalled();
  native.resolve();
  await Promise.resolve();
  await Promise.resolve();
  expect(seal).toHaveBeenCalledTimes(1);
  expect(drain).toHaveBeenCalledTimes(1);
  expect(old.unload).toHaveBeenCalledTimes(1);
  physical.resolve();
  await other;
  await closed;
  await expect(
    old.resources.runPhysical(
      { requestId: 'sealed-empty-host', resource: 'load', priority: 'foreground' },
      () => {},
    ),
  ).rejects.toMatchObject({ code: 'sealed' });
});

it('undisposed preparations and a failed native terminal barrier remain truthful failures', async () => {
  const old = fixture(),
    seal = vi.spyOn(old.resources, 'seal');
  integration.installVectorIntegration(old.owner);
  const prepared = await integration.prepareWriterVectors(
    { work: { namespace: 'global' }, projectPath: '', refs: [], derived: [], current: () => true },
    integration.VECTOR_POLICIES.claims,
    'assembly',
    [
      {
        entryId: 'card:c1',
        vectorId: 'card:c1#claim',
        kind: 'claim',
        text: 'claim',
        title: '',
        occurrence: 'c1',
      },
    ],
    'claim',
  );
  await expect(integration.retireVectorIntegration(old.owner)).rejects.toThrow(
    'preparations-not-disposed',
  );
  prepared.dispose();
  await expect(
    integration.closeVectorIntegration(async () => {
      throw new Error('native-barrier-failed');
    }),
  ).rejects.toThrow('close-incomplete');
  expect(old.unload).toHaveBeenCalledTimes(1);
  expect(seal).not.toHaveBeenCalled();
  expect(() => integration.installVectorIntegration(fixture(old.resources).owner)).toThrow(
    'terminal-close-started',
  );
});
