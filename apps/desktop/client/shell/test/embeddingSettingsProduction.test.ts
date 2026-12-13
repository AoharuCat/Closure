import { beforeEach, afterAll, expect, it, vi } from 'vitest';
import path from 'node:path';
import os from 'node:os';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createGlobalMaterialRunBudget } from '../main/model/globalMaterialRunBudget';
import { createRecipe, describeEmbeddingRecipe } from '../main/model/localEmbedding/recipe';
import type {
  TargetVectorGeneration,
  VectorGenerationReceipt,
  VectorIntegrationOwner,
} from '../main/db/vectorIntegration';
import type { Material, ResolvedModel, SourceRef } from '@closure/shared-contracts';
import type { captureGlobalLaneSourceManifest, observeSourceLive } from '../main/fs/sourceObserver';
import { createRemoteEmbeddingProvider } from '../main/model/remoteEmbeddingProvider';
import type {
  DocumentParseIndexLocator,
  DocumentParseIndexRead,
} from '../main/db/documentParseIndexConsumer';
import type {
  EmbeddingGlobalIndexCapture,
  EmbeddingSettingsOptions,
  PreparedEmbeddingVector,
} from '../main/model/embeddingSettings';

import type {
  GlobalMaterialDerivedIndexAction,
  GlobalMaterialIndexInventory,
} from '../main/runtime/piDurable/globalMaterialDerivedIndex';
import { GlobalMaterialDerivedIndexAdmissionError } from '../main/runtime/piDurable/globalMaterialDerivedIndex';
import type { RunBudgetPlanStore } from '../main/runtime/piDurable/runPlanStore';
import type { DocumentParseJob } from '../main/research/documentParseJob';
import {
  DEFAULT_DOC_PARSER_V2_SETTINGS,
  WORKSPACE_DIRECTORY_NAME,
} from '@closure/shared-contracts';

const fixture = vi.hoisted(() => ({
  options: undefined as EmbeddingSettingsOptions | undefined,
  globalManifest: vi.fn<typeof captureGlobalLaneSourceManifest>(),
  globalObservation: vi.fn<typeof observeSourceLive>(),
  model: undefined as ResolvedModel | undefined,
  probe: vi.fn(async () => ({ embeddings: [[1, 0]] })),
  projects: [{ projectId: 'registered-a', path: 'unused-project-path' }],
  files: [{ craftId: 'winner-user-over-bundled', filePath: 'unused-craft-path' }],
  cards: [
    { card_id: 'card-valid' },
    { card_id: 'card-with-invalid-contents-must-not-be-silently-skipped' },
  ],
  prepared: Object.freeze({ test: 'actual-handle-identity-forwarded' }),
  admit: vi.fn(),
  run: vi.fn(),
  warn: vi.fn(),
  prepare: vi.fn(),
  query: vi.fn(),
  changed: vi.fn(),
  observer: undefined as (() => void) | undefined,
  published: undefined as VectorIntegrationOwner | undefined,
  pending: undefined as unknown,
  install: vi.fn(),
  updateConfig:
    vi.fn<(updater: (current: Record<string, unknown>) => Record<string, unknown>) => void>(),
}));
vi.mock('electron', () => ({
  app: {
    isPackaged: true,
    getAppPath: () => path.join(process.resourcesPath, 'app.asar'),
    getPath: () => path.resolve(process.env.HOME ?? os.homedir(), 'app-owned-data'),
  },
  utilityProcess: { fork: vi.fn() },
}));
vi.mock('../main/ipc/configIpc', () => ({
  readModelConfigFromDisk: () => ({ keys: [] }),
  updateModelConfigFromMain: fixture.updateConfig,
  setEmbeddingConfigurationChanged: (observer: () => void) => {
    fixture.observer = observer;
  },
}));
vi.mock('../main/db/registryStateRoot', () => ({
  resolveRegistryStateRoot: () => path.resolve(process.env.HOME ?? os.homedir(), 'registry-owner'),
}));
vi.mock('../main/db/projectRepository', () => ({ listProjects: () => fixture.projects }));
vi.mock('../main/fs/sourceObserver', () => ({
  captureGlobalLaneSourceManifest: fixture.globalManifest,
  observeSourceLive: fixture.globalObservation,
}));
vi.mock('../main/db/craftKbPaths', () => ({ listCraftMdFiles: () => fixture.files }));
vi.mock('../main/db/index', () => ({ getDb: () => ({ prepare: fixture.query }) }));
vi.mock('../main/db/materialIndexer', () => ({ admitGlobalMaterialDerivedIndex: fixture.admit }));
vi.mock('../main/db/vectorIntegration', () => ({
  prepareTargetVectorGeneration: fixture.prepare,
  publishedVectorIntegrationOwner: () => fixture.published,
  pendingVectorGeneration: () => fixture.pending,
  installVectorIntegration: fixture.install,
  retireVectorIntegration: vi.fn(),
  runGlobalMaterialDerivedIndex: fixture.run,
  stopVectorIntegrationAdmission: vi.fn(),
  vectorIntegrationAvailable: () => !!fixture.published,
}));
vi.mock('../main/model/embeddingSettings', () => ({
  EmbeddingSettings: class {
    constructor(options: EmbeddingSettingsOptions) {
      fixture.options = options;
    }
    configurationChanged() {
      fixture.changed();
    }
  },
}));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveEmbeddingModel: () => fixture.model ?? null,
  resolveModel: () => fixture.model,
}));
vi.mock('../main/logger', () => ({
  getLogger: () => ({ warn: fixture.warn, info: vi.fn(), error: vi.fn() }),
}));
vi.mock('@closure/model-protocols', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@closure/model-protocols')>()),
  generateEmbeddings: fixture.probe,
}));
vi.mock('../main/model/localEmbedding/artifactStore', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../main/model/localEmbedding/artifactStore')>()),
  ArtifactStore: class {
    snapshot = {
      phase: 'verification-required',
      operationId: null,
      receivedBytes: null,
      errorCode: null,
      verifiedFiles: null,
      canRetry: false,
    };
    subscribe() {
      return () => {};
    }
  },
}));
import { createProductionEmbeddingSettings } from '../main/model/embeddingSettingsProduction';

const originalResources = Object.getOwnPropertyDescriptor(process, 'resourcesPath');
Object.defineProperty(process, 'resourcesPath', {
  configurable: true,
  value: path.resolve(process.env.HOME ?? os.homedir(), 'packaged-resources'),
});
afterAll(() => {
  if (originalResources) Object.defineProperty(process, 'resourcesPath', originalResources);
  else Reflect.deleteProperty(process, 'resourcesPath');
});
beforeEach(() => {
  vi.clearAllMocks();
  fixture.globalManifest
    .mockReset()
    .mockReturnValue({ capturedAtMs: 0, materials: [], crafts: [], originalVectorInputs: [] });
  fixture.globalObservation.mockReset();
  fixture.projects = [{ projectId: 'registered-a', path: 'unused-project-path' }];
  fixture.files = [{ craftId: 'winner-user-over-bundled', filePath: 'unused-craft-path' }];
  fixture.cards = [
    { card_id: 'card-valid' },
    { card_id: 'card-with-invalid-contents-must-not-be-silently-skipped' },
  ];
  fixture.query.mockReturnValue({ all: () => fixture.cards });
  fixture.prepare.mockReturnValue(fixture.prepared);
  fixture.published = undefined;
  fixture.pending = undefined;
  fixture.model = undefined;
  fixture.run.mockImplementation(
    (action: GlobalMaterialDerivedIndexAction, work: () => Promise<unknown>) =>
      action.execute(work),
  );
  createProductionEmbeddingSettings();
});
it('starts the packaged worker inside the application dependency namespace', () => {
  expect(fixture.options!.workerEntry).toBe(
    path.join(process.resourcesPath, 'app.asar', 'dist', 'main', 'embeddingUtilityEntry.cjs'),
  );
});
it('keeps the admitted native runtime and model in ordinary resource roots', () => {
  expect(fixture.options!.runtimeDirectory).toBe(
    path.join(process.resourcesPath, 'local-embedding', 'runtime'),
  );
  expect(fixture.options!.packageRoot).toBe(
    path.join(process.resourcesPath, 'local-embedding', 'model'),
  );
  expect(fixture.options!.defaultLocalWhenUnconfigured).toBe(true);
  fixture.options!.persistDefaultLocalBackend?.();
  const updater = fixture.updateConfig.mock.calls[0]?.[0];
  expect(updater).toBeTypeOf('function');
  expect(updater!({ keys: [] })).toEqual({ keys: [], embeddingBackend: 'local' });
  expect(updater!({ keys: [], embeddingBackend: 'remote' })).toEqual({
    keys: [],
    embeddingBackend: 'remote',
  });
  expect(updater!({ keys: [], embeddingModel: { keyId: 'k', modelId: 'm' } })).toEqual({
    keys: [],
    embeddingModel: { keyId: 'k', modelId: 'm' },
  });
});
it('passes real owner-derived IDs, bounded admission and the same operation signal to the frozen backend', async () => {
  const owner = generationOwner();
  const signal = new AbortController().signal;
  expect(await fixture.options!.prepareVector(owner, signal, 'selection')).toEqual({
    kind: 'generation',
    handle: fixture.prepared,
  });
  const [actualOwner, admission, actualSignal] = fixture.prepare.mock.calls[0]!;
  expect(actualOwner).toBe(owner);
  expect(actualSignal).toBe(signal);
  expect(admission).toMatchObject({
    projectIds: ['registered-a'],
    craftDocumentIds: ['winner-user-over-bundled'],
    craftCardIds: fixture.cards.map((card) => card.card_id),
  });
  expect(Number.isSafeInteger(admission.maxSnapshotBytes) && admission.maxSnapshotBytes > 0).toBe(
    true,
  );
  expect(Number.isSafeInteger(admission.maxPayloads) && admission.maxPayloads > 0).toBe(true);
  expect(JSON.stringify(admission)).not.toContain('unused-project-path');
  expect(JSON.stringify(admission)).not.toContain('unused-craft-path');
  expect(fixture.query).toHaveBeenCalledExactlyOnceWith(
    'SELECT card_id FROM closure_craft_card ORDER BY card_id',
  );
});
it('recaptures trusted scope per generation while retaining the same App resource pool and save observer', async () => {
  const resources = fixture.options!.resources,
    owner = generationOwner(),
    signal = new AbortController().signal;
  await fixture.options!.prepareVector(owner, signal, 'selection');
  fixture.projects.push({ projectId: 'registered-b', path: 'another-unused-path' });
  await fixture.options!.prepareVector(owner, signal, 'selection');
  expect(fixture.prepare.mock.calls[1]![1].projectIds).toEqual(['registered-a', 'registered-b']);
  expect(fixture.options!.resources).toBe(resources);
  fixture.observer!();
  expect(fixture.changed).toHaveBeenCalledTimes(1);
});
it('uses the actual initial install API for a genuinely empty inventory without fabricating a generation', async () => {
  fixture.projects = [];
  fixture.files = [];
  fixture.cards = [];
  const owner = generationOwner();
  expect(
    await fixture.options!.prepareVector(owner, new AbortController().signal, 'selection'),
  ).toEqual({ kind: 'initial-provider', owner });
  expect(fixture.install).toHaveBeenCalledExactlyOnceWith(owner);
  expect(fixture.prepare).not.toHaveBeenCalled();
});
it('keeps an existing or pending owner when an empty inventory cannot qualify a replacement', async () => {
  fixture.projects = [];
  fixture.files = [];
  fixture.cards = [];
  for (const existing of ['published', 'pending'] as const) {
    fixture.published = existing === 'published' ? ({} as VectorIntegrationOwner) : undefined;
    fixture.pending = existing === 'pending' ? {} : undefined;
    await expect(
      fixture.options!.prepareVector(generationOwner(), new AbortController().signal, 'selection'),
    ).rejects.toThrow('No existing supported sources');
  }
  expect(fixture.install).not.toHaveBeenCalled();
  expect(fixture.prepare).not.toHaveBeenCalled();
});
it('cold-restores a qualified provider without preparing a generation or enumerating/re-embedding existing inventory', async () => {
  const owner = generationOwner();
  expect(fixture.projects.length).toBeGreaterThan(0);
  expect(fixture.cards.length).toBeGreaterThan(0);
  expect(
    await fixture.options!.prepareVector(owner, new AbortController().signal, 'startup'),
  ).toEqual({ kind: 'initial-provider', owner });
  expect(fixture.install).toHaveBeenCalledExactlyOnceWith(owner);
  expect(fixture.prepare).not.toHaveBeenCalled();
  expect(fixture.query).not.toHaveBeenCalled();
});
it.each(['published', 'pending'] as const)(
  'does not bootstrap over a %s owner on startup',
  async (existing) => {
    fixture.published = existing === 'published' ? ({} as VectorIntegrationOwner) : undefined;
    fixture.pending = existing === 'pending' ? {} : undefined;
    await expect(
      fixture.options!.prepareVector(generationOwner(), new AbortController().signal, 'startup'),
    ).rejects.toThrow('Another owner');
    expect(fixture.install).not.toHaveBeenCalled();
    expect(fixture.prepare).not.toHaveBeenCalled();
  },
);

it('document parser reader and exact index writer ports cross the actual production constructor and every actual Core configuration replacement', async () => {
  const read: DocumentParseIndexRead = vi.fn(async () => {
    throw new Error('fixture-native-job-unavailable');
  });
  const write: NonNullable<VectorIntegrationOwner['indexDocumentParseArtifact']> = vi.fn(
    async () => {
      throw new Error('fixture-native-action-unavailable');
    },
  );
  createProductionEmbeddingSettings(read, write);
  const options = fixture.options;
  if (!options) throw new Error('Production constructor not called');
  expect(options.documentParseIndexRead).toBe(read);
  expect(options.indexDocumentParseArtifact).toBe(write);
  const { EmbeddingSettings } = await vi.importActual<
    typeof import('../main/model/embeddingSettings')
  >('../main/model/embeddingSettings');
  fixture.model = {
    keyId: 'fixture-key',
    modelId: 'fixture-first',
    capability: 'embedding',
    protocol: 'openai-compatible',
    baseUrl: 'https://fixture.invalid/v1',
    apiKey: 'fixture-not-a-credential',
  };
  const owners: VectorIntegrationOwner[] = [];
  const core = new EmbeddingSettings({
    ...options,
    prepareVector(owner) {
      owners.push(owner);
      fixture.published = owner;
      return { kind: 'initial-provider', owner };
    },
    async retireVector() {
      fixture.published = undefined;
    },
  });
  await core.restoreStartup();
  const first = owners[0];
  if (!first) throw new Error('Actual Core initial owner unavailable');
  expect(first.documentParseIndexRead).toBe(read);
  expect(first.indexDocumentParseArtifact).toBe(write);
  first.assertCurrent();
  fixture.model = { ...fixture.model, modelId: 'fixture-next' };
  core.configurationChanged();
  expect(() => first.assertCurrent()).toThrow('Original remote authority changed');
  expect(
    (
      await core.command({
        action: 'load',
        catalogId: core.snapshot.catalog.id,
        selectionRevision: core.snapshot.selectionRevision,
      })
    ).ok,
  ).toBe(true);
  const replacement = owners[1];
  if (!replacement) throw new Error('Actual Core replacement owner unavailable');
  expect(replacement).not.toBe(first);
  expect(replacement.documentParseIndexRead).toBe(read);
  expect(replacement.indexDocumentParseArtifact).toBe(write);
  replacement.assertCurrent();
  expect(write).not.toHaveBeenCalled();
  expect(fixture.probe).toHaveBeenCalledTimes(2);
  await core.prepareQuit();
  expect(() => replacement.assertCurrent()).toThrow('Application shutdown');
  await core.finishQuit();
  fixture.model = undefined;
});

// Synthetic external observation metadata only; no source/write/model permit.
const globalRef: SourceRef = {
  work: { namespace: 'global' },
  domain: 'material',
  sourceId: 'registered-global-a',
  clock: 'material-content-hash',
  revision: 'registered-revision',
  contentHash: 'a'.repeat(64),
  locator: { kind: 'material', key: 'registered-global-a' },
  globalMaterialOwner: {
    version: 1,
    scope: {
      kind: 'global-materials',
      storeId: 'fixture-store',
      libraryId: 'fixture-library',
      libraryGeneration: 1,
      rootBindingRevision: 1,
    },
    canonicalRegistryStateRoot: 'C:/fixture/registry',
    canonicalMaterialsRoot: 'C:/fixture/materials',
    registryRootWitness: { device: '1', inode: '1', birthtimeNs: '1' },
    rootWitness: { device: '1', inode: '2', birthtimeNs: '1' },
    journalWitness: { device: '1', inode: '3', birthtimeNs: '1' },
  },
};
function generationOwner(): VectorIntegrationOwner {
  const options = fixture.options;
  if (!options) throw new Error('Production options unavailable');
  const selectionRevision = 'fixture-selection';
  return {
    directory: path.resolve(process.env.HOME ?? os.homedir(), 'fixture-vector-owner'),
    selectionRevision,
    resources: options.resources,
    assertCurrent() {},
    async unload() {},
    provider: createRemoteEmbeddingProvider({
      model: {
        keyId: 'fixture-key',
        modelId: 'fixture-model',
        capability: 'embedding',
        protocol: 'openai-compatible',
        baseUrl: 'https://fixture.invalid/v1',
        apiKey: 'fixture-not-a-credential',
      },
      dimension: 2,
      selectionRevision,
      assertCurrent() {},
    }),
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
function nativeInventory(refs: SourceRef[] = [globalRef]): GlobalMaterialIndexInventory {
  return {
    materials: refs.map((source) => ({
      source,
      material: {
        materialId: source.sourceId,
        scope: 'global',
        projectId: null,
        kind: 'document',
        name: 'fixture',
        format: 'txt',
        provenance: {
          medium: 'other',
          tier: 'original',
          sourcePath: 'fixture.txt',
          via: 'direct-read',
          extractor: 'fixture',
          ingestedAt: 'fixture',
          author: null,
          lang: null,
          originDate: null,
          description: null,
          url: null,
        },
        quality: {
          ok: true,
          scanned: false,
          nonUtf8: false,
          parseNotes: [],
          charCount: 1,
          chapterDetection: { method: 'none', confidence: 'high', matchedFormats: [] },
        },
        chapters: [],
        chunkSpans: [],
        contentHash: 'sha256:' + 'a'.repeat(64),
        status: 'ready',
      } satisfies Material,
    })),
    retainedJobs: [],
    currentDocumentParseLocators: [],
    assertCurrent: vi.fn(),
  };
}
function nativeCapture(inventory = nativeInventory()): EmbeddingGlobalIndexCapture {
  const binding = globalRef.globalMaterialOwner!;
  return {
    owner: { readDerivedIndexInventory: vi.fn(async () => inventory) },
    capture: {
      kind: 'native-global-material-capture',
      binding,
      scope: binding.scope,
      assertCurrent: vi.fn(),
    },
    assertCurrent: vi.fn(),
  };
}
function configuredPlans(): RunBudgetPlanStore {
  return {
    resolveDefaultPlanId: vi.fn(() => ({ planId: 'configured-fixture-plan' })),
    resolve: vi.fn(() => ({ ceilingTokens: 1234 })),
  };
}
function targetFor(owner: VectorIntegrationOwner, ready?: Promise<VectorGenerationReceipt>) {
  let receipt: VectorGenerationReceipt = {
    targetGenerationId: 'fixture-target',
    selectedTargetRevision: owner.selectionRevision,
    activeGenerationId: null,
    activeSelectionRevision: null,
    state: 'qualified',
    activationCommitted: false,
    originalUnits: 1,
    readbackPayloads: 1,
    admission: {
      projectIds: [],
      globalMaterials: [],
      craftDocumentIds: [],
      craftCardIds: [],
      maxSnapshotBytes: 1024,
      maxPayloads: 1,
    },
    excludedScopes: [],
  };
  return {
    get receipt() {
      return receipt;
    },
    ready: ready ?? Promise.resolve(receipt),
    activate: vi.fn(async () => {
      receipt = {
        ...receipt,
        state: 'active',
        activationCommitted: true,
        activeGenerationId: receipt.targetGenerationId,
        activeSelectionRevision: owner.selectionRevision,
      };
      fixture.published = owner;
      return receipt;
    }),
    dispose: vi.fn(async () => {
      if (receipt.activationCommitted) throw new Error('active-target-must-not-be-disposed');
    }),
  } satisfies TargetVectorGeneration;
}
function heldAction(target: TargetVectorGeneration) {
  const action: GlobalMaterialDerivedIndexAction = {
    requestId: 'fixture-native-index',
    conversationId: 'fixture-native-author',
    assertCurrent: vi.fn(),
    execute: vi.fn(async (work) => work()),
    run: vi.fn(async () => {
      throw new Error('No native inference in caller fixture');
    }),
    bindTarget: vi.fn((value) => {
      expect(value).toBe(target);
      return value;
    }),
    close: vi.fn(async () => {
      if (!target.receipt.activationCommitted) await target.dispose();
    }),
  };
  fixture.admit.mockResolvedValue(action);
  fixture.prepare.mockReturnValue(target);
  return action;
}

it('global native COW passes the actual capture, complete inventory, model owner, shared resources and configured plan into the released seams', async () => {
  const plans = configuredPlans();
  createProductionEmbeddingSettings(undefined, undefined, plans);
  const owner = generationOwner(),
    inventory = nativeInventory(),
    capture = nativeCapture(inventory);
  const target = targetFor(owner),
    action = heldAction(target),
    signal = new AbortController().signal;
  const result = await fixture.options!.prepareVector(owner, signal, 'selection', capture);
  expect(result.kind).toBe('generation');
  if (result.kind !== 'generation') throw new Error('Missing actual target');
  const input = fixture.admit.mock.calls[0]![0];
  expect(input).toEqual({
    capture: capture.capture,
    sources: [{ source: globalRef }],
    modelOwner: owner,
    plans,
    runPlan: { planId: 'configured-fixture-plan' },
    signal,
  });
  expect(input.modelOwner.resources).toBe(fixture.options!.resources);
  expect(fixture.prepare.mock.calls[0]![1].globalMaterials).toBe(input.sources);
  expect(action.bindTarget).toHaveBeenCalledExactlyOnceWith(target);
  expect(action.close).not.toHaveBeenCalled();
  expect(await result.handle.ready).toBe(await target.ready);
  await result.handle.activate();
  expect(fixture.run).toHaveBeenCalledTimes(2);
  expect(action.close).toHaveBeenCalledTimes(1);
  expect(target.dispose).not.toHaveBeenCalled();
  expect(inventory.assertCurrent).toHaveBeenCalled();
  expect(plans.resolve).toHaveBeenCalledExactlyOnceWith('configured-fixture-plan');
});

it('global native COW recaptures additions and refuses a changed complete inventory before any target exists', async () => {
  createProductionEmbeddingSettings(undefined, undefined, configuredPlans());
  const owner = generationOwner(),
    target = targetFor(owner);
  heldAction(target);
  const inventory = nativeInventory(),
    capture = nativeCapture(inventory);
  const nextRef: SourceRef = {
    ...globalRef,
    sourceId: 'registered-global-b',
    contentHash: 'b'.repeat(64),
  };
  const read = vi.mocked(capture.owner.readDerivedIndexInventory);
  read
    .mockResolvedValueOnce(inventory)
    .mockResolvedValueOnce(nativeInventory([globalRef, nextRef]));
  await fixture.options!.prepareVector(owner, new AbortController().signal, 'selection', capture);
  await fixture.options!.prepareVector(owner, new AbortController().signal, 'selection', capture);
  expect(fixture.admit.mock.calls[1]![0].sources).toEqual([
    { source: globalRef },
    { source: nextRef },
  ]);
  const failure = new Error('actual-inventory-membership-changed');
  read.mockResolvedValueOnce({
    ...inventory,
    assertCurrent() {
      throw failure;
    },
  });
  await expect(
    fixture.options!.prepareVector(owner, new AbortController().signal, 'selection', capture),
  ).rejects.toBe(failure);
  expect(fixture.prepare).toHaveBeenCalledTimes(2);
});

it.each(['missing', 'unresolvable'] as const)(
  'global native COW refuses %s trusted policy without creating a default grant',
  async (kind) => {
    const plans = configuredPlans();
    if (kind === 'unresolvable') vi.mocked(plans.resolve).mockReturnValue(undefined);
    createProductionEmbeddingSettings(undefined, undefined, kind === 'missing' ? undefined : plans);
    await expect(
      fixture.options!.prepareVector(
        generationOwner(),
        new AbortController().signal,
        'selection',
        nativeCapture(),
      ),
    ).rejects.toMatchObject({ code: 'run-budget-plan-unresolvable' });
    expect(fixture.admit).not.toHaveBeenCalled();
    expect(fixture.prepare).not.toHaveBeenCalled();
    expect(fixture.install).not.toHaveBeenCalled();
  },
);

it('global native COW refuses unadmitted registered globals rather than omitting them or accepting a read receipt as authority', async () => {
  createProductionEmbeddingSettings(undefined, undefined, configuredPlans());
  const inventory = nativeInventory();
  const capture = nativeCapture({
    ...inventory,
    materials: inventory.materials.map((item) => ({ material: item.material })),
  });
  await expect(
    fixture.options!.prepareVector(
      generationOwner(),
      new AbortController().signal,
      'selection',
      capture,
    ),
  ).rejects.toMatchObject({ code: 'embedding-global-source-unadmitted' });
  fixture.globalManifest.mockReturnValue({
    capturedAtMs: 0,
    materials: [globalRef],
    crafts: [],
    originalVectorInputs: [],
  });
  await expect(
    fixture.options!.prepareVector(generationOwner(), new AbortController().signal, 'selection'),
  ).rejects.toMatchObject({ code: 'embedding-global-capture-unavailable' });
  expect(fixture.admit).not.toHaveBeenCalled();
  expect(fixture.prepare).not.toHaveBeenCalled();
});

it('global native COW closes actual admission after a late stale capture and never constructs a target', async () => {
  createProductionEmbeddingSettings(undefined, undefined, configuredPlans());
  const owner = generationOwner(),
    target = targetFor(owner),
    action = heldAction(target),
    capture = nativeCapture();
  const admitted = deferred<GlobalMaterialDerivedIndexAction>();
  fixture.admit.mockReturnValueOnce(admitted.promise);
  const pending = fixture.options!.prepareVector(
    owner,
    new AbortController().signal,
    'selection',
    capture,
  );
  await vi.waitFor(() => expect(fixture.admit).toHaveBeenCalledTimes(1));
  vi.mocked(capture.assertCurrent).mockImplementation(() => {
    throw new Error('actual-frame-replaced');
  });
  admitted.resolve(action);
  await expect(pending).rejects.toThrow('actual-frame-replaced');
  expect(action.close).toHaveBeenCalledTimes(1);
  expect(fixture.prepare).not.toHaveBeenCalled();
});

it('global native COW surfaces actual ready failure and keeps cleanup with the held action until explicit disposal', async () => {
  createProductionEmbeddingSettings(undefined, undefined, configuredPlans());
  const owner = generationOwner(),
    ready = deferred<VectorGenerationReceipt>(),
    target = targetFor(owner, ready.promise),
    action = heldAction(target);
  const result = await fixture.options!.prepareVector(
    owner,
    new AbortController().signal,
    'selection',
    nativeCapture(),
  );
  if (result.kind !== 'generation') throw new Error('Missing target');
  const failure = new Error('actual-ready-failed');
  const rejected = expect(result.handle.ready).rejects.toBe(failure);
  ready.reject(failure);
  await rejected;
  expect(action.close).not.toHaveBeenCalled();
  await result.handle.dispose();
  expect(action.close).toHaveBeenCalledTimes(1);
  expect(target.dispose).toHaveBeenCalledTimes(1);
});

function retainedParserJob(jobId: string, updatedAt = 0, source = globalRef): DocumentParseJob {
  const hash = 'a'.repeat(64),
    namespace = source.globalMaterialOwner!.scope;
  return {
    version: 1,
    jobId,
    sourceId: source.sourceId,
    original: {
      namespace,
      sourceRef: { ...source, revision: hash },
      sourcePath: 'C:/fixture/material.pdf',
      sourceByteHash: `sha256:${hash}`,
      config: { version: 2, revision: `sha256:${hash}`, ...DEFAULT_DOC_PARSER_V2_SETTINGS },
      recipe: {
        mode: 'local',
        parser: 'mineru',
        parserVersion: 'fixture',
        modelRevision: 'fixture',
        options: {},
        schema: 'fixture',
        pageScope: 'all',
      },
      capturedAt: 0,
      sourceInput: { sha256: hash, fingerprint: null },
      derivedBeforeHash: null,
      registeredMaterialHash: hash,
    },
    status: 'completed',
    stages: {
      execution: 'done',
      fetch: 'done',
      persist: 'done',
      import: 'done',
      index: 'done',
      notify: 'done',
    },
    recipeHash: hash,
    coverage: 'unknown',
    createdAt: 0,
    updatedAt,
  };
}
function currentLocator(job: DocumentParseJob): DocumentParseIndexLocator {
  return { namespace: job.original.namespace, sourceId: job.sourceId, jobId: job.jobId };
}

it('CR43 canonical current locators pair by sourceId despite multiple historical jobs and reversed timestamps', async () => {
  createProductionEmbeddingSettings(undefined, undefined, configuredPlans());
  const owner = generationOwner(),
    target = targetFor(owner),
    action = heldAction(target);
  const current = retainedParserJob('actual-current-from-inventory', 0),
    historical = retainedParserJob('historical-with-later-timestamp', 900);
  const otherRef: SourceRef = {
    ...globalRef,
    sourceId: 'registered-global-b',
    locator: { kind: 'material', key: 'registered-global-b' },
  };
  const other = retainedParserJob('actual-other-current', 10, otherRef);
  const locator = currentLocator(current),
    otherLocator = currentLocator(other),
    history = Object.freeze([historical, other, current]);
  const inventory: GlobalMaterialIndexInventory = {
    ...nativeInventory([globalRef, otherRef]),
    retainedJobs: history,
    currentDocumentParseLocators: Object.freeze([otherLocator, locator]),
  };
  const result = await fixture.options!.prepareVector(
    owner,
    new AbortController().signal,
    'selection',
    nativeCapture(inventory),
  );
  if (result.kind !== 'generation') throw new Error('Missing target');
  const sources = fixture.admit.mock.calls[0]![0].sources;
  expect(sources).toEqual([
    { source: globalRef, documentParse: locator },
    { source: otherRef, documentParse: otherLocator },
  ]);
  expect(sources[0].documentParse).toBe(locator);
  expect(sources[1].documentParse).toBe(otherLocator);
  expect(fixture.prepare.mock.calls[0]![1].globalMaterials).toBe(sources);
  expect(inventory.retainedJobs).toBe(history);
  expect(inventory.retainedJobs).toEqual([historical, other, current]);
  expect(inventory.assertCurrent).toHaveBeenCalled();
  expect(action.run).not.toHaveBeenCalled();
  await result.handle.ready;
  await result.handle.dispose();
  expect(action.close).toHaveBeenCalledOnce();
});

it.each(['ordinary', 'absent-current', 'orphan-history'] as const)(
  'CR43 %s has no invented parser locator or reader activation',
  async (kind) => {
    const read: DocumentParseIndexRead = vi.fn(async () => {
      throw new Error('Caller must not qualify current history itself');
    });
    const write: NonNullable<VectorIntegrationOwner['indexDocumentParseArtifact']> = vi.fn(
      async () => {
        throw new Error('No indexing permission from inventory');
      },
    );
    createProductionEmbeddingSettings(read, write, configuredPlans());
    const owner = generationOwner(),
      target = targetFor(owner),
      action = heldAction(target);
    const job = retainedParserJob('historical-only');
    const inventory: GlobalMaterialIndexInventory = {
      ...nativeInventory(),
      currentDocumentParseLocators: [],
      retainedJobs:
        kind === 'ordinary'
          ? []
          : [{ ...job, ...(kind === 'orphan-history' ? { sourceId: 'unregistered-orphan' } : {}) }],
    };
    const capture = nativeCapture(inventory);
    const result = await fixture.options!.prepareVector(
      owner,
      new AbortController().signal,
      'selection',
      capture,
    );
    if (result.kind !== 'generation') throw new Error('Missing target');
    expect(fixture.admit.mock.calls[0]![0].sources).toEqual([{ source: globalRef }]);
    expect(fixture.admit.mock.calls[0]![0].capture).toBe(capture.capture);
    expect(capture.owner.readDerivedIndexInventory).toHaveBeenCalledOnce();
    expect(read).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(action.run).not.toHaveBeenCalled();
    expect(inventory.currentDocumentParseLocators).toEqual([]);
    await result.handle.dispose();
  },
);

it('CR43 genuinely ambiguous current locators refuse before native admission without choosing historical data', async () => {
  createProductionEmbeddingSettings(undefined, undefined, configuredPlans());
  const first = retainedParserJob('first-current'),
    second = retainedParserJob('second-current');
  const inventory: GlobalMaterialIndexInventory = {
    ...nativeInventory(),
    retainedJobs: [first, second],
    currentDocumentParseLocators: [currentLocator(first), currentLocator(second)],
  };
  await expect(
    fixture.options!.prepareVector(
      generationOwner(),
      new AbortController().signal,
      'selection',
      nativeCapture(inventory),
    ),
  ).rejects.toMatchObject({ code: 'embedding-global-current-locator-ambiguous' });
  expect(fixture.admit).not.toHaveBeenCalled();
  expect(fixture.prepare).not.toHaveBeenCalled();
});

it.each(['project', 'store', 'library', 'generation', 'binding'] as const)(
  'CR43 refuses a current locator with mismatched %s namespace at source pairing',
  async (mismatch) => {
    createProductionEmbeddingSettings(undefined, undefined, configuredPlans());
    const owner = generationOwner();
    heldAction(targetFor(owner));
    const job = retainedParserJob('registered-current'),
      scope = globalRef.globalMaterialOwner!.scope;
    const namespace: DocumentParseIndexLocator['namespace'] =
      mismatch === 'project'
        ? {
            kind: 'project',
            projectPath: 'C:/fixture/project',
            workId: 'fixture-work',
            registryId: 'fixture-registry',
          }
        : {
            ...scope,
            ...(mismatch === 'store' ? { storeId: 'another-store' } : {}),
            ...(mismatch === 'library' ? { libraryId: 'another-library' } : {}),
            ...(mismatch === 'generation'
              ? { libraryGeneration: scope.libraryGeneration + 1 }
              : {}),
            ...(mismatch === 'binding'
              ? { rootBindingRevision: scope.rootBindingRevision + 1 }
              : {}),
          };
    const inventory: GlobalMaterialIndexInventory = {
      ...nativeInventory(),
      retainedJobs: [job],
      currentDocumentParseLocators: [{ ...currentLocator(job), namespace }],
    };
    await expect(
      fixture.options!.prepareVector(
        generationOwner(),
        new AbortController().signal,
        'selection',
        nativeCapture(inventory),
      ),
    ).rejects.toMatchObject({ code: 'embedding-global-current-locator-mismatch' });
    expect(fixture.admit).not.toHaveBeenCalled();
    expect(fixture.prepare).not.toHaveBeenCalled();
  },
);

it('CR43 refuses a locator whose paired material SourceRef names a different source', async () => {
  createProductionEmbeddingSettings(undefined, undefined, configuredPlans());
  const owner = generationOwner();
  heldAction(targetFor(owner));
  const job = retainedParserJob('registered-current'),
    inventory = nativeInventory();
  const capture = nativeCapture({
    ...inventory,
    retainedJobs: [job],
    currentDocumentParseLocators: [currentLocator(job)],
    materials: inventory.materials.map((item) => ({
      ...item,
      source: { ...globalRef, sourceId: 'another-source' },
    })),
  });
  await expect(
    fixture.options!.prepareVector(owner, new AbortController().signal, 'selection', capture),
  ).rejects.toMatchObject({ code: 'embedding-global-current-locator-mismatch' });
  expect(fixture.admit).not.toHaveBeenCalled();
  expect(fixture.prepare).not.toHaveBeenCalled();
});

it.each(['pending', 'stale', 'invalid'] as const)(
  'CR43 propagates actual %s current-inventory refusal without retrying older history',
  async (reason) => {
    createProductionEmbeddingSettings(undefined, undefined, configuredPlans());
    const inventory = {
        ...nativeInventory(),
        retainedJobs: [retainedParserJob('historically-eligible')],
      },
      capture = nativeCapture(inventory);
    const failure = new Error('actual-current-reader-' + reason);
    vi.mocked(capture.owner.readDerivedIndexInventory).mockRejectedValue(failure);
    await expect(
      fixture.options!.prepareVector(
        generationOwner(),
        new AbortController().signal,
        'selection',
        capture,
      ),
    ).rejects.toBe(failure);
    expect(capture.owner.readDerivedIndexInventory).toHaveBeenCalledOnce();
    expect(fixture.admit).not.toHaveBeenCalled();
    expect(fixture.prepare).not.toHaveBeenCalled();
  },
);

it.each(['capture', 'missing-policy', 'unresolvable-policy'] as const)(
  'CR43 a current locator grants no execution with %s unavailable',
  async (missing) => {
    const plans = configuredPlans();
    if (missing === 'unresolvable-policy') vi.mocked(plans.resolve).mockReturnValue(undefined);
    createProductionEmbeddingSettings(
      undefined,
      undefined,
      missing === 'missing-policy' ? undefined : plans,
    );
    const job = retainedParserJob('qualified-current'),
      capture = nativeCapture({
        ...nativeInventory(),
        retainedJobs: [job],
        currentDocumentParseLocators: [currentLocator(job)],
      });
    const failure = new Error('actual-command-capture-expired');
    if (missing === 'capture')
      vi.mocked(capture.assertCurrent).mockImplementation(() => {
        throw failure;
      });
    const pending = fixture.options!.prepareVector(
      generationOwner(),
      new AbortController().signal,
      'selection',
      capture,
    );
    if (missing === 'capture') await expect(pending).rejects.toBe(failure);
    else await expect(pending).rejects.toMatchObject({ code: 'run-budget-plan-unresolvable' });
    expect(fixture.admit).not.toHaveBeenCalled();
    expect(fixture.prepare).not.toHaveBeenCalled();
  },
);

it.each(['before-admission', 'after-admission', 'ready', 'activation'] as const)(
  'CR43 canonical pairing preserves inventory currentness at %s',
  async (phase) => {
    createProductionEmbeddingSettings(undefined, undefined, configuredPlans());
    const owner = generationOwner(),
      ready = deferred<VectorGenerationReceipt>();
    const target = targetFor(owner, phase === 'ready' ? ready.promise : undefined),
      action = heldAction(target),
      job = retainedParserJob('qualified-current');
    const inventory: GlobalMaterialIndexInventory = {
      ...nativeInventory(),
      retainedJobs: [job],
      currentDocumentParseLocators: [currentLocator(job)],
    };
    const capture = nativeCapture(inventory),
      failure = new Error('actual-canonical-inventory-changed');
    const invalidate = () =>
      vi.mocked(inventory.assertCurrent).mockImplementation(() => {
        throw failure;
      });
    if (phase === 'before-admission') {
      invalidate();
      await expect(
        fixture.options!.prepareVector(owner, new AbortController().signal, 'selection', capture),
      ).rejects.toBe(failure);
      expect(fixture.admit).not.toHaveBeenCalled();
      expect(fixture.prepare).not.toHaveBeenCalled();
      return;
    }
    if (phase === 'after-admission') {
      const admitted = deferred<GlobalMaterialDerivedIndexAction>();
      fixture.admit.mockReturnValueOnce(admitted.promise);
      const pending = fixture.options!.prepareVector(
        owner,
        new AbortController().signal,
        'selection',
        capture,
      );
      await vi.waitFor(() => expect(fixture.admit).toHaveBeenCalledOnce());
      invalidate();
      admitted.resolve(action);
      await expect(pending).rejects.toBe(failure);
      expect(fixture.prepare).not.toHaveBeenCalled();
      expect(action.close).toHaveBeenCalledOnce();
      return;
    }
    const result = await fixture.options!.prepareVector(
      owner,
      new AbortController().signal,
      'selection',
      capture,
    );
    if (result.kind !== 'generation') throw new Error('Missing target');
    if (phase === 'ready') {
      invalidate();
      const rejected = expect(result.handle.ready).rejects.toBe(failure);
      ready.resolve(target.receipt);
      await rejected;
    } else {
      await result.handle.ready;
      invalidate();
      await expect(result.handle.activate()).rejects.toBe(failure);
    }
    expect(target.activate).not.toHaveBeenCalled();
    expect(action.close).not.toHaveBeenCalled();
    await result.handle.dispose();
    expect(action.close).toHaveBeenCalledOnce();
  },
);

it('global native COW refuses new membership during readiness and does not release the held action as successful activation', async () => {
  createProductionEmbeddingSettings(undefined, undefined, configuredPlans());
  const owner = generationOwner(),
    ready = deferred<VectorGenerationReceipt>(),
    target = targetFor(owner, ready.promise),
    action = heldAction(target);
  const inventory = nativeInventory();
  const result = await fixture.options!.prepareVector(
    owner,
    new AbortController().signal,
    'selection',
    nativeCapture(inventory),
  );
  if (result.kind !== 'generation') throw new Error('Missing actual target');
  const failure = new Error('actual-new-global-member');
  vi.mocked(inventory.assertCurrent).mockImplementation(() => {
    throw failure;
  });
  const rejected = expect(result.handle.ready).rejects.toBe(failure);
  ready.resolve(target.receipt);
  await rejected;
  expect(target.activate).not.toHaveBeenCalled();
  expect(action.close).not.toHaveBeenCalled();
  await result.handle.dispose();
  expect(action.close).toHaveBeenCalledTimes(1);
});

it('zero-global membership remains fenced through project readiness without inventing global admission', async () => {
  const owner = generationOwner(),
    ready = deferred<VectorGenerationReceipt>(),
    target = targetFor(owner, ready.promise);
  fixture.prepare.mockReturnValue(target);
  const inventory = nativeInventory([]),
    capture = nativeCapture(inventory);
  const result = await fixture.options!.prepareVector(
    owner,
    new AbortController().signal,
    'selection',
    capture,
  );
  if (result.kind !== 'generation') throw new Error('Missing actual project target');
  const failure = new Error('actual-zero-to-new-global-membership');
  vi.mocked(inventory.assertCurrent).mockImplementation(() => {
    throw failure;
  });
  const rejected = expect(result.handle.ready).rejects.toBe(failure);
  ready.resolve(target.receipt);
  await rejected;
  await expect(result.handle.activate()).rejects.toBe(failure);
  expect(target.activate).not.toHaveBeenCalled();
  expect(fixture.admit).not.toHaveBeenCalled();
  await result.handle.dispose();
  expect(target.dispose).toHaveBeenCalledTimes(1);
});

it('global native COW closes the actual action after a target reports postcommit failure without disposing the published target', async () => {
  createProductionEmbeddingSettings(undefined, undefined, configuredPlans());
  const owner = generationOwner(),
    target = targetFor(owner),
    action = heldAction(target),
    activate = target.activate.getMockImplementation()!;
  const failure = new Error('actual-target-postcommit-failure');
  target.activate.mockImplementation(async () => {
    await activate();
    throw failure;
  });
  const result = await fixture.options!.prepareVector(
    owner,
    new AbortController().signal,
    'selection',
    nativeCapture(),
  );
  if (result.kind !== 'generation') throw new Error('Missing target');
  await result.handle.ready;
  await expect(result.handle.activate()).rejects.toBe(failure);
  expect(action.close).toHaveBeenCalledTimes(1);
  expect(target.dispose).not.toHaveBeenCalled();
});

it('startup neither enumerates native inventory nor borrows an explicit command capture or configured policy', async () => {
  const plans = configuredPlans();
  createProductionEmbeddingSettings(undefined, undefined, plans);
  const capture = nativeCapture(),
    owner = generationOwner();
  expect(
    await fixture.options!.prepareVector(owner, new AbortController().signal, 'startup', capture),
  ).toEqual({ kind: 'initial-provider', owner });
  expect(capture.owner.readDerivedIndexInventory).not.toHaveBeenCalled();
  expect(plans.resolveDefaultPlanId).not.toHaveBeenCalled();
  expect(fixture.admit).not.toHaveBeenCalled();
});

async function coreFor(prepareVector: EmbeddingSettingsOptions['prepareVector']) {
  const options = fixture.options;
  if (!options) throw new Error('Production options missing');
  fixture.model = {
    keyId: 'fixture-key',
    modelId: 'fixture-first',
    capability: 'embedding',
    protocol: 'openai-compatible',
    baseUrl: 'https://fixture.invalid/v1',
    apiKey: 'fixture-not-a-credential',
  };
  const { EmbeddingSettings } = await vi.importActual<
    typeof import('../main/model/embeddingSettings')
  >('../main/model/embeddingSettings');
  return new EmbeddingSettings({
    ...options,
    prepareVector,
    retireVector: vi.fn(async (owner) => {
      expect(fixture.published).toBe(owner);
      fixture.published = undefined;
      await owner.unload();
    }),
  });
}
function command(
  core: import('../main/model/embeddingSettings').EmbeddingSettings,
  action: 'load' | 'unload' = 'load',
) {
  return {
    action,
    catalogId: core.snapshot.catalog.id,
    selectionRevision: core.snapshot.selectionRevision,
  };
}

it('Core awaitable preparation forwards only this command capture and waits for real readiness before activation', async () => {
  const prepared = deferred<PreparedEmbeddingVector>(),
    ready = deferred<VectorGenerationReceipt>();
  let target: ReturnType<typeof targetFor> | undefined;
  const prepare = vi.fn<EmbeddingSettingsOptions['prepareVector']>((owner) => {
    target = targetFor(owner, ready.promise);
    return prepared.promise;
  });
  const core = await coreFor(prepare),
    capture = nativeCapture();
  const pending = core.command(command(core), capture);
  await vi.waitFor(() => expect(prepare).toHaveBeenCalledTimes(1));
  expect(prepare.mock.calls[0]![3]).toBe(capture);
  expect(target!.activate).not.toHaveBeenCalled();
  prepared.resolve({ kind: 'generation', handle: target! });
  await Promise.resolve();
  expect(target!.activate).not.toHaveBeenCalled();
  ready.resolve(target!.receipt);
  expect((await pending).ok).toBe(true);
  expect(core.snapshot.activation.phase).toBe('active');
  expect(target!.dispose).not.toHaveBeenCalled();
  await core.command(command(core, 'unload'));
  prepare.mockImplementationOnce((owner) => {
    fixture.published = owner;
    return { kind: 'initial-provider', owner };
  });
  await core.restoreStartup();
  expect(prepare.mock.calls.at(-1)![2]).toBe('startup');
  expect(prepare.mock.calls.at(-1)![3]).toBeUndefined();
});

it('actual Core and production COW keep the same native action through asynchronous ready, activation and close', async () => {
  createProductionEmbeddingSettings(undefined, undefined, configuredPlans());
  const prepare = fixture.options!.prepareVector,
    ready = deferred<VectorGenerationReceipt>();
  let target: ReturnType<typeof targetFor> | undefined,
    action: GlobalMaterialDerivedIndexAction | undefined;
  const core = await coreFor(async (...args) => {
    target = targetFor(args[0], ready.promise);
    action = heldAction(target);
    return prepare(...args);
  });
  const capture = nativeCapture(),
    load = core.command(command(core), capture);
  await vi.waitFor(() => expect(fixture.admit).toHaveBeenCalledTimes(1));
  expect(action!.close).not.toHaveBeenCalled();
  expect(target!.activate).not.toHaveBeenCalled();
  expect(fixture.admit.mock.calls[0]![0].modelOwner.indexDocumentParseArtifact).toBe(
    fixture.options!.indexDocumentParseArtifact,
  );
  ready.resolve(target!.receipt);
  expect((await load).ok).toBe(true);
  expect(target!.activate).toHaveBeenCalledTimes(1);
  expect(action!.close).toHaveBeenCalledTimes(1);
  expect(target!.dispose).not.toHaveBeenCalled();
});

it.each(['post-callback', 'bind'] as const)(
  'actual Core owns the created target after native %s refusal and cleans only its real handle',
  async (phase) => {
    createProductionEmbeddingSettings(undefined, undefined, configuredPlans());
    const prepare = fixture.options!.prepareVector,
      failure = new Error('actual-native-' + phase + '-refused');
    let target: ReturnType<typeof targetFor> | undefined,
      action: GlobalMaterialDerivedIndexAction | undefined;
    const unload = vi.fn();
    const core = await coreFor(async (...args) => {
      vi.spyOn(args[0], 'unload').mockImplementation(unload);
      target = targetFor(args[0]);
      action = heldAction(target);
      if (phase === 'post-callback')
        vi.mocked(action.execute).mockImplementation(async (work) => {
          await work();
          throw failure;
        });
      else {
        vi.mocked(action.bindTarget).mockImplementation(() => {
          throw failure;
        });
        vi.mocked(action.close).mockResolvedValue(); // No target was bound to this native action.
      }
      return prepare(...args);
    });
    expect((await core.command(command(core), nativeCapture())).ok).toBe(false);
    expect(target!.dispose).toHaveBeenCalledTimes(1);
    expect(action!.close).toHaveBeenCalledTimes(1);
    expect(target!.activate).not.toHaveBeenCalled();
    expect(unload).not.toHaveBeenCalled();
  },
);

it.each(['unload', 'selection'] as const)(
  'Core late %s preparation disposes only the returned old target exactly once before another owner can publish',
  async (kind) => {
    const prepared = deferred<PreparedEmbeddingVector>();
    let target: ReturnType<typeof targetFor> | undefined,
      oldOwner: VectorIntegrationOwner | undefined;
    const prepare = vi.fn<EmbeddingSettingsOptions['prepareVector']>((owner) => {
      oldOwner = owner;
      target = targetFor(owner);
      return prepared.promise;
    });
    const core = await coreFor(prepare),
      load = core.command(command(core));
    await vi.waitFor(() => expect(prepare).toHaveBeenCalledTimes(1));
    const unloading = kind === 'unload' ? core.command(command(core, 'unload')) : undefined;
    if (kind === 'selection') {
      fixture.model = { ...fixture.model!, modelId: 'fixture-next' };
      core.configurationChanged();
    }
    prepared.resolve({ kind: 'generation', handle: target! });
    expect((await load).ok).toBe(false);
    await unloading;
    expect(target!.activate).not.toHaveBeenCalled();
    expect(target!.dispose).toHaveBeenCalledTimes(1);
    let replacement: ReturnType<typeof targetFor> | undefined,
      nextOwner: VectorIntegrationOwner | undefined;
    prepare.mockImplementationOnce((owner) => {
      nextOwner = owner;
      replacement = targetFor(owner);
      return { kind: 'generation', handle: replacement };
    });
    expect((await core.command(command(core))).ok).toBe(true);
    expect(oldOwner).not.toBe(nextOwner);
    expect(oldOwner!.resources).toBe(nextOwner!.resources);
    if (kind === 'unload') expect(oldOwner!.selectionRevision).toBe(nextOwner!.selectionRevision);
    expect(() => oldOwner!.assertCurrent()).toThrow();
    nextOwner!.assertCurrent();
    expect(fixture.published).toBe(nextOwner);
    expect(replacement!.dispose).not.toHaveBeenCalled();
    expect(target!.dispose).toHaveBeenCalledTimes(1);
  },
);

it.each(['ready', 'activate'] as const)(
  'Core actual %s failure keeps the published old owner and disposes the actual failed target',
  async (phase) => {
    const failure = Object.assign(new Error('actual-' + phase + '-failed'), {
      code: 'actual-' + phase + '-failed',
    });
    const ready = deferred<VectorGenerationReceipt>();
    let target: ReturnType<typeof targetFor> | undefined;
    const prepare = vi.fn<EmbeddingSettingsOptions['prepareVector']>((owner) => {
      target = targetFor(owner, phase === 'ready' ? ready.promise : undefined);
      if (phase === 'activate') target.activate.mockRejectedValue(failure);
      return Promise.resolve({ kind: 'generation', handle: target });
    });
    const core = await coreFor(prepare),
      old = generationOwner();
    fixture.published = old;
    core.read();
    const pending = core.command(command(core));
    await vi.waitFor(() => expect(prepare).toHaveBeenCalledTimes(1));
    if (phase === 'ready') ready.reject(failure);
    expect(await pending).toMatchObject({ ok: false, error: failure.code });
    expect(fixture.published).toBe(old);
    expect(target!.dispose).toHaveBeenCalledTimes(1);
  },
);

it('Core cleanup rejection permits a later explicit retry of the same real target without rerunning commit', async () => {
  let target: ReturnType<typeof targetFor> | undefined;
  const core = await coreFor((owner) => {
    target = targetFor(owner);
    target.activate.mockRejectedValue(new Error('actual-activation-refused'));
    target.dispose
      .mockRejectedValueOnce(new Error('actual-target-close-failed'))
      .mockRejectedValueOnce(new Error('actual-target-close-failed-again'));
    return Promise.resolve({ kind: 'generation', handle: target });
  });
  expect((await core.command(command(core))).ok).toBe(false);
  expect(target!.dispose).toHaveBeenCalledTimes(1);
  expect((await core.command(command(core, 'unload'))).ok).toBe(false);
  expect(target!.dispose).toHaveBeenCalledTimes(2);
  expect((await core.command(command(core, 'unload'))).ok).toBe(true);
  expect(target!.dispose).toHaveBeenCalledTimes(3);
  expect(target!.activate).toHaveBeenCalledTimes(1);
});

it.each(['native-close', 'postcommit-guard'] as const)(
  'CR38 actual Core retains %s cleanup failure until an explicit load retries only native close',
  async (phase) => {
    createProductionEmbeddingSettings(undefined, undefined, configuredPlans());
    const prepare = fixture.options!.prepareVector,
      capture = nativeCapture(),
      failure = new Error('actual-native-close-failed');
    let target: ReturnType<typeof targetFor> | undefined,
      action: GlobalMaterialDerivedIndexAction | undefined;
    let owner: VectorIntegrationOwner | undefined,
      closing = false;
    const core = await coreFor(async (...args) => {
      owner = args[0];
      vi.spyOn(owner, 'unload');
      target = targetFor(owner);
      action = heldAction(target);
      vi.mocked(action.execute).mockImplementation(async (work) => {
        if (closing) throw new Error('cancelled-action-must-not-be-reentered');
        return work();
      });
      vi.mocked(action.close).mockImplementation(async () => {
        closing = true;
        if (vi.mocked(action!.close).mock.calls.length <= 2) throw failure;
      });
      if (phase === 'postcommit-guard') {
        const activate = target.activate.getMockImplementation()!;
        target.activate.mockImplementation(async () => {
          const receipt = await activate();
          vi.mocked(capture.assertCurrent).mockImplementation(() => {
            throw new Error('actual-postcommit-frame-expired');
          });
          return receipt;
        });
      }
      return prepare(...args);
    });
    const first = await core.command(command(core), capture);
    expect(first.ok).toBe(false);
    expect(target!.receipt.activationCommitted).toBe(true);
    expect(core.snapshot).toMatchObject({
      activeBackend: 'remote',
      activation: { phase: 'cleanup-failed', errorCode: 'embedding-retirement-failed' },
    });
    expect((await core.command(command(core))).ok).toBe(false);
    expect(action!.close).toHaveBeenCalledTimes(2);
    expect(target!.activate).toHaveBeenCalledTimes(1);
    expect(core.snapshot.activation.phase).toBe('cleanup-failed');
    expect((await core.command(command(core))).ok).toBe(true);
    expect(core.snapshot).toMatchObject({
      runtime: { phase: 'ready' },
      activation: { phase: 'active', errorCode: null },
    });
    expect(action!.close).toHaveBeenCalledTimes(3);
    expect(fixture.admit).toHaveBeenCalledTimes(1);
    expect(fixture.prepare).toHaveBeenCalledTimes(1);
    expect(fixture.probe).toHaveBeenCalledTimes(1);
    expect(action!.execute).toHaveBeenCalledTimes(2);
    expect(target!.dispose).not.toHaveBeenCalled();
    expect(fixture.published).toBe(owner);
    expect(owner!.unload).not.toHaveBeenCalled();
    expect((await core.command(command(core, 'unload'))).ok).toBe(true);
    expect(owner!.unload).toHaveBeenCalledTimes(1);
    expect(target!.dispose).not.toHaveBeenCalled();
  },
);

it('CR38 explicit unload joins failed native close before retiring its exact active owner', async () => {
  createProductionEmbeddingSettings(undefined, undefined, configuredPlans());
  const prepare = fixture.options!.prepareVector;
  let action: GlobalMaterialDerivedIndexAction | undefined;
  let target: ReturnType<typeof targetFor> | undefined, owner: VectorIntegrationOwner | undefined;
  const core = await coreFor(async (...args) => {
    owner = args[0];
    vi.spyOn(owner, 'unload');
    target = targetFor(owner);
    action = heldAction(target);
    vi.mocked(action.close)
      .mockRejectedValueOnce(new Error('native-close-unconfirmed'))
      .mockRejectedValueOnce(new Error('native-close-still-unconfirmed'))
      .mockResolvedValue();
    return prepare(...args);
  });
  expect((await core.command(command(core), nativeCapture())).ok).toBe(false);
  expect((await core.command(command(core, 'unload'))).ok).toBe(false);
  expect(owner!.unload).not.toHaveBeenCalled();
  expect(fixture.published).toBe(owner);
  expect(core.snapshot.activation.phase).toBe('cleanup-failed');
  expect((await core.command(command(core, 'unload'))).ok).toBe(true);
  expect(action!.close).toHaveBeenCalledTimes(3);
  expect(owner!.unload).toHaveBeenCalledTimes(1);
  expect(fixture.published).toBeUndefined();
  expect(target!.dispose).not.toHaveBeenCalled();
});

it('CR38 native cleanup cannot retire a later owner with the same config fingerprint and shared pool', async () => {
  createProductionEmbeddingSettings(undefined, undefined, configuredPlans());
  const prepare = fixture.options!.prepareVector;
  let action: GlobalMaterialDerivedIndexAction | undefined;
  let owner: VectorIntegrationOwner | undefined, target: ReturnType<typeof targetFor> | undefined;
  const core = await coreFor(async (...args) => {
    owner = args[0];
    vi.spyOn(owner, 'unload');
    target = targetFor(owner);
    action = heldAction(target);
    vi.mocked(action.close).mockRejectedValueOnce(new Error('native-close-unconfirmed'));
    return prepare(...args);
  });
  expect((await core.command(command(core), nativeCapture())).ok).toBe(false);
  const newer: VectorIntegrationOwner = { ...owner!, unload: vi.fn(async () => {}) };
  vi.mocked(action!.close).mockImplementationOnce(async () => {
    fixture.published = newer;
  });
  expect(await core.command(command(core, 'unload'))).toMatchObject({
    ok: false,
    error: 'selection-changed',
  });
  expect(newer.selectionRevision).toBe(owner!.selectionRevision);
  expect(newer.resources).toBe(owner!.resources);
  expect(fixture.published).toBe(newer);
  expect(newer.unload).not.toHaveBeenCalled();
  expect(owner!.unload).not.toHaveBeenCalled();
  expect(target!.dispose).not.toHaveBeenCalled();
  expect(action!.close).toHaveBeenCalledTimes(2);
});

it.each([false, true])(
  'CR39 refused bind attempts both disposals and retries only unfinished responsibilities (native close fails=%s)',
  async (nativeFails) => {
    createProductionEmbeddingSettings(undefined, undefined, configuredPlans());
    const owner = generationOwner(),
      target = targetFor(owner),
      action = heldAction(target);
    const bindFailure = new Error('actual-bind-refused'),
      disposalFailure = new Error('actual-unbound-target-close-failed'),
      nativeFailure = new Error('actual-native-action-close-failed');
    vi.mocked(action.bindTarget).mockImplementation(() => {
      throw bindFailure;
    });
    vi.mocked(action.close).mockResolvedValue();
    if (nativeFails) vi.mocked(action.close).mockRejectedValueOnce(nativeFailure);
    target.dispose.mockRejectedValueOnce(disposalFailure);
    const result = await fixture.options!.prepareVector(
      owner,
      new AbortController().signal,
      'selection',
      nativeCapture(),
    );
    if (result.kind !== 'generation') throw new Error('Actual created target missing');
    await expect(result.handle.ready).rejects.toBe(bindFailure);
    const failed = await result.handle.dispose().then(
      () => undefined,
      (error) => error,
    );
    expect(action.close).toHaveBeenCalledTimes(1);
    expect(target.dispose).toHaveBeenCalledTimes(1);
    if (nativeFails) {
      expect(failed).toBeInstanceOf(AggregateError);
      expect(failed.errors).toEqual([disposalFailure, nativeFailure]);
    } else expect(failed).toBe(disposalFailure);
    expect(result.handle.receipt.cleanupError).toBeDefined();
    await result.handle.dispose();
    await result.handle.dispose();
    expect(target.dispose).toHaveBeenCalledTimes(2);
    expect(action.close).toHaveBeenCalledTimes(nativeFails ? 2 : 1);
    expect(result.handle.receipt.cleanupError).toBeUndefined();
    expect(target.activate).not.toHaveBeenCalled();
  },
);

it.each([false, true])(
  'CR40 late prepare cleanup is attempted once per unload and only a real failed cleanup holds the old active owner (fails=%s)',
  async (fails) => {
    const prepared = deferred<PreparedEmbeddingVector>();
    let target: ReturnType<typeof targetFor> | undefined;
    const prepare = vi.fn<EmbeddingSettingsOptions['prepareVector']>((owner) => {
      target = targetFor(owner);
      if (fails)
        target.dispose.mockRejectedValueOnce(new Error('actual-late-target-cleanup-failed'));
      return prepared.promise;
    });
    const core = await coreFor(prepare),
      old = generationOwner();
    vi.spyOn(old, 'unload');
    fixture.published = old;
    const load = core.command(command(core));
    await vi.waitFor(() => expect(prepare).toHaveBeenCalledTimes(1));
    const unload = core.command(command(core, 'unload'));
    prepared.resolve({ kind: 'generation', handle: target! });
    expect((await load).ok).toBe(false);
    expect((await unload).ok).toBe(!fails);
    expect(target!.dispose).toHaveBeenCalledTimes(1);
    expect(target!.activate).not.toHaveBeenCalled();
    if (fails) {
      expect(old.unload).not.toHaveBeenCalled();
      expect(fixture.published).toBe(old);
      expect((await core.command(command(core, 'unload'))).ok).toBe(true);
      expect(target!.dispose).toHaveBeenCalledTimes(2);
    }
    expect(old.unload).toHaveBeenCalledTimes(1);
    expect(fixture.published).toBeUndefined();
  },
);

it('CR41 an expired post-install capture reports refusal while retaining truthful actual initial publication and its resources', async () => {
  fixture.projects = [];
  fixture.files = [];
  fixture.cards = [];
  const capture = nativeCapture(nativeInventory([]));
  let owner: VectorIntegrationOwner | undefined;
  fixture.install.mockImplementationOnce((installed) => {
    owner = installed;
    vi.spyOn(installed, 'unload');
    fixture.published = installed;
    queueMicrotask(() =>
      vi.mocked(capture.assertCurrent).mockImplementation(() => {
        throw new Error('actual-initial-frame-expired');
      }),
    );
  });
  const core = await coreFor(fixture.options!.prepareVector);
  expect((await core.command(command(core), capture)).ok).toBe(false);
  expect(core.snapshot).toMatchObject({
    activeBackend: 'remote',
    runtime: { phase: 'ready', errorCode: null },
    activation: { phase: 'provider-active', errorCode: null },
  });
  expect(fixture.published).toBe(owner);
  owner!.assertCurrent();
  expect(owner!.unload).not.toHaveBeenCalled();
  expect((await core.command(command(core))).ok).toBe(true);
  expect(fixture.install).toHaveBeenCalledTimes(1);
  expect(fixture.probe).toHaveBeenCalledTimes(1);
  fixture.model = { ...fixture.model!, modelId: 'fixture-next' };
  core.configurationChanged();
  expect((await core.command(command(core), capture)).ok).toBe(false);
  expect(core.snapshot.activation.phase).toBe('failed');
  expect(fixture.install).toHaveBeenCalledTimes(1);
  expect(owner!.unload).not.toHaveBeenCalled();
  await core.command(command(core, 'unload'));
  expect(owner!.unload).toHaveBeenCalledTimes(1);
});

it('CR41 capture expiry before installation still refuses without publishing a provider', async () => {
  fixture.projects = [];
  fixture.files = [];
  fixture.cards = [];
  const capture = nativeCapture(nativeInventory([]));
  vi.mocked(capture.assertCurrent).mockImplementation(() => {
    throw new Error('actual-initial-frame-expired');
  });
  const core = await coreFor(fixture.options!.prepareVector);
  expect((await core.command(command(core), capture)).ok).toBe(false);
  expect(core.snapshot.activation.phase).toBe('failed');
  expect(fixture.published).toBeUndefined();
  expect(fixture.install).not.toHaveBeenCalled();
  expect(fixture.probe).not.toHaveBeenCalled();
});

function admissionFailure() {
  const admission = new Error('actual-native-admission-failed'),
    revocation = new Error('actual-native-revocation-failed');
  const revoke = vi.fn(async () => {});
  const error = new GlobalMaterialDerivedIndexAdmissionError(
    'fixture-original-native-conversation',
    admission,
    revocation,
    revoke,
  );
  return { error, admission, revocation, revoke };
}

it('CR42 Production transfers the exact exported admission error, conversation and real reconcile without a target-shaped substitute', async () => {
  createProductionEmbeddingSettings(undefined, undefined, configuredPlans());
  const failure = admissionFailure();
  fixture.admit.mockReset().mockRejectedValueOnce(failure.error);
  const result = await fixture.options!.prepareVector(
    generationOwner(),
    new AbortController().signal,
    'selection',
    nativeCapture(),
  );
  expect(result.kind).toBe('native-cleanup');
  if (result.kind !== 'native-cleanup') throw new Error('Native obligation was dropped');
  expect(result.cleanup.error).toBe(failure.error);
  expect(result.cleanup.conversationId).toBe(failure.error.conversationId);
  expect(failure.error.errors).toEqual([failure.admission, failure.revocation]);
  expect(failure.error.cause).toBe(failure.admission);
  expect(result).not.toHaveProperty('handle');
  expect(failure.revoke).not.toHaveBeenCalled();
  await result.cleanup.reconcile();
  expect(failure.revoke).toHaveBeenCalledOnce();
  expect(fixture.prepare).not.toHaveBeenCalled();
  expect(fixture.run).not.toHaveBeenCalled();
});

it('CR42 repeated native reconciliation failures retain the original owner/error and cleanup never consumes an expired capture for execution', async () => {
  createProductionEmbeddingSettings(undefined, undefined, configuredPlans());
  const prepare = fixture.options!.prepareVector,
    failure = admissionFailure(),
    capture = nativeCapture();
  const retryError = new GlobalMaterialDerivedIndexAdmissionError(
    failure.error.conversationId,
    failure.admission,
    new Error('second-revocation-failed'),
    failure.revoke,
  );
  failure.revoke
    .mockRejectedValueOnce(retryError)
    .mockRejectedValueOnce(new Error('third-revocation-failed'));
  fixture.admit.mockReset().mockRejectedValueOnce(failure.error);
  const owners: VectorIntegrationOwner[] = [];
  const core = await coreFor(async (...args) => {
    owners.push(args[0]);
    vi.spyOn(args[0], 'unload');
    if (owners.length > 1) heldAction(targetFor(args[0]));
    return prepare(...args);
  });
  const staleCommand = command(core);
  expect((await core.command(staleCommand, capture)).ok).toBe(false);
  expect(fixture.warn).toHaveBeenCalledWith(
    expect.objectContaining({ err: failure.error }),
    'embedding settings operation failed',
  );
  expect(core.snapshot).toMatchObject({
    activation: { phase: 'cleanup-failed' },
    vectorAdmission: false,
  });
  expect(failure.revoke).not.toHaveBeenCalled();
  expect(owners[0]!.unload).not.toHaveBeenCalled();
  vi.mocked(capture.assertCurrent).mockImplementation(() => {
    throw new Error('original-capture-expired');
  });
  const captureCalls = vi.mocked(capture.assertCurrent).mock.calls.length;
  fixture.model = { ...fixture.model!, modelId: 'fixture-next' };
  core.configurationChanged();
  expect((await core.command(staleCommand, capture)).ok).toBe(false);
  expect((await core.command(staleCommand, capture)).ok).toBe(false);
  expect(core.snapshot.activation.phase).toBe('cleanup-failed');
  expect(owners[0]!.unload).not.toHaveBeenCalled();
  expect((await core.command(staleCommand, capture)).ok).toBe(true);
  expect(core.snapshot).toMatchObject({
    runtime: { phase: 'unloaded' },
    activation: { phase: 'pending' },
  });
  expect(failure.revoke).toHaveBeenCalledTimes(3);
  expect(owners[0]!.unload).toHaveBeenCalledTimes(1);
  expect(vi.mocked(capture.assertCurrent).mock.calls.length).toBe(captureCalls);
  expect(fixture.admit).toHaveBeenCalledTimes(1);
  expect(fixture.prepare).not.toHaveBeenCalled();
  expect((await core.command(command(core), capture)).ok).toBe(false);
  expect(fixture.admit).toHaveBeenCalledTimes(1);
  const fresh = nativeCapture();
  expect((await core.command(command(core), fresh)).ok).toBe(true);
  expect(fixture.admit).toHaveBeenCalledTimes(2);
  expect(fixture.admit.mock.calls[1]![0].capture).toBe(fresh.capture);
  expect(owners[1]).not.toBe(owners[0]);
  expect(owners[1]!.resources).toBe(owners[0]!.resources);
});

it.each(['guard', 'execute'] as const)(
  'CR42 admitted pre-target %s failure retains the exact open action and both errors until explicit close',
  async (phase) => {
    createProductionEmbeddingSettings(undefined, undefined, configuredPlans());
    const prepare = fixture.options!.prepareVector,
      primary = new Error('actual-pre-target-' + phase + '-failed'),
      closeFailure = new Error('actual-pre-target-close-failed');
    let action: GlobalMaterialDerivedIndexAction | undefined,
      owner: VectorIntegrationOwner | undefined;
    const core = await coreFor(async (...args) => {
      owner = args[0];
      vi.spyOn(owner, 'unload');
      action = heldAction(targetFor(owner));
      vi.mocked(action.close)
        .mockRejectedValueOnce(closeFailure)
        .mockRejectedValueOnce(new Error('retry-native-close-failed'))
        .mockResolvedValue();
      if (phase === 'guard')
        vi.mocked(action.assertCurrent).mockImplementation(() => {
          throw primary;
        });
      else
        fixture.run.mockImplementationOnce(async () => {
          throw primary;
        });
      return prepare(...args);
    });
    const capture = nativeCapture();
    expect((await core.command(command(core), capture)).ok).toBe(false);
    expect(core.snapshot.activation.phase).toBe('cleanup-failed');
    expect(action!.close).toHaveBeenCalledTimes(1);
    expect(owner!.unload).not.toHaveBeenCalled();
    expect(fixture.prepare).not.toHaveBeenCalled();
    const original = fixture.warn.mock.calls.find(
      ([meta]) => meta.err instanceof AggregateError,
    )?.[0].err;
    expect(original.errors).toEqual([primary, closeFailure]);
    const executes = fixture.run.mock.calls.length;
    vi.mocked(capture.assertCurrent).mockImplementation(() => {
      throw new Error('capture-expired-after-failure');
    });
    expect((await core.command(command(core), capture)).ok).toBe(false);
    expect((await core.command(command(core), capture)).ok).toBe(true);
    expect(action!.close).toHaveBeenCalledTimes(3);
    expect(fixture.admit).toHaveBeenCalledTimes(1);
    expect(fixture.run).toHaveBeenCalledTimes(executes);
    expect(fixture.prepare).not.toHaveBeenCalled();
    expect(owner!.unload).toHaveBeenCalledTimes(1);
    expect(core.snapshot.activation.phase).toBe('pending');
  },
);

it.each(['unload', 'quit'] as const)(
  'CR42 a failed admission returning after %s remains held without an automatic revocation retry',
  async (stop) => {
    createProductionEmbeddingSettings(undefined, undefined, configuredPlans());
    const prepare = fixture.options!.prepareVector,
      failure = admissionFailure(),
      admission = deferred<GlobalMaterialDerivedIndexAction>();
    fixture.admit.mockReset().mockReturnValueOnce(admission.promise);
    let owner: VectorIntegrationOwner | undefined;
    const core = await coreFor(async (...args) => {
      owner = args[0];
      vi.spyOn(owner, 'unload');
      return prepare(...args);
    });
    const old = generationOwner();
    vi.spyOn(old, 'unload');
    fixture.published = old;
    const load = core.command(command(core), nativeCapture());
    await vi.waitFor(() => expect(fixture.admit).toHaveBeenCalledOnce());
    const stopped =
      stop === 'quit'
        ? core.prepareQuit().then(
            () => ({ ok: true }),
            (error) => ({ ok: false, error }),
          )
        : core.command(command(core, 'unload'));
    admission.reject(failure.error);
    expect((await load).ok).toBe(false);
    expect((await stopped).ok).toBe(false);
    expect(failure.revoke).not.toHaveBeenCalled();
    expect(owner!.unload).not.toHaveBeenCalled();
    expect(old.unload).not.toHaveBeenCalled();
    expect(core.snapshot.activation.phase).toBe('cleanup-failed');
    const seal = vi.spyOn(core.sharedLocalResources, 'seal');
    await expect(core.finishQuit()).rejects.toBe(failure.error);
    expect(seal).not.toHaveBeenCalled();
    if (stop === 'quit') await core.prepareQuit();
    else expect((await core.command(command(core, 'unload'))).ok).toBe(true);
    expect(failure.revoke).toHaveBeenCalledTimes(1);
    expect(owner!.unload).toHaveBeenCalledTimes(1);
    expect(old.unload).not.toHaveBeenCalled();
    expect(fixture.published).toBe(old);
    expect(fixture.admit).toHaveBeenCalledOnce();
    expect(fixture.prepare).not.toHaveBeenCalled();
  },
);

it('CR42 expired-capture cleanup while stopped joins one actual revocation flight and blocks shared finalization until positive closure', async () => {
  createProductionEmbeddingSettings(undefined, undefined, configuredPlans());
  const failure = admissionFailure(),
    gate = deferred<void>(),
    capture = nativeCapture();
  fixture.admit.mockReset().mockRejectedValueOnce(failure.error);
  failure.revoke.mockReturnValueOnce(gate.promise);
  const core = await coreFor(fixture.options!.prepareVector);
  expect((await core.command(command(core), capture)).ok).toBe(false);
  vi.mocked(capture.assertCurrent).mockImplementation(() => {
    throw new Error('expired-original-frame');
  });
  const calls = vi.mocked(capture.assertCurrent).mock.calls.length,
    request = command(core);
  const cleanup = core.command(request, capture),
    quitting = core.prepareQuit();
  await vi.waitFor(() => expect(failure.revoke).toHaveBeenCalledOnce());
  const seal = vi.spyOn(core.sharedLocalResources, 'seal');
  await expect(core.finishQuit()).rejects.toBe(failure.error);
  expect(seal).not.toHaveBeenCalled();
  expect(core.snapshot.activation.phase).toBe('cleanup-failed');
  gate.resolve();
  expect((await cleanup).ok).toBe(true);
  await quitting;
  expect(vi.mocked(capture.assertCurrent).mock.calls.length).toBe(calls);
  expect(failure.revoke).toHaveBeenCalledOnce();
  expect(fixture.admit).toHaveBeenCalledOnce();
  expect(fixture.prepare).not.toHaveBeenCalled();
  await core.finishQuit();
  expect(seal).toHaveBeenCalledOnce();
});

it.each(['load', 'unload', 'quit'] as const)(
  'CR42 %s cleanup closes only its original obligation when a later same-config/shared-pool owner is published',
  async (action) => {
    createProductionEmbeddingSettings(undefined, undefined, configuredPlans());
    const prepare = fixture.options!.prepareVector,
      failure = admissionFailure();
    fixture.admit.mockReset().mockRejectedValueOnce(failure.error);
    let owner: VectorIntegrationOwner | undefined;
    const core = await coreFor(async (...args) => {
      owner = args[0];
      vi.spyOn(owner, 'unload');
      return prepare(...args);
    });
    expect((await core.command(command(core), nativeCapture())).ok).toBe(false);
    const newer: VectorIntegrationOwner = { ...owner!, unload: vi.fn(async () => {}) };
    fixture.published = newer;
    if (action === 'quit')
      await expect(core.prepareQuit()).rejects.toMatchObject({ code: 'selection-changed' });
    else
      expect(await core.command(command(core, action))).toMatchObject({
        ok: false,
        error: 'selection-changed',
      });
    expect(newer.selectionRevision).toBe(owner!.selectionRevision);
    expect(newer.resources).toBe(owner!.resources);
    expect(newer.unload).not.toHaveBeenCalled();
    expect(owner!.unload).toHaveBeenCalledOnce();
    expect(failure.revoke).toHaveBeenCalledOnce();
    expect(fixture.published).toBe(newer);
    expect(fixture.admit).toHaveBeenCalledOnce();
    expect(fixture.prepare).not.toHaveBeenCalled();
  },
);

const budget09Roots: string[] = [];
afterAll(() => {
  for (const root of budget09Roots) rmSync(root, { recursive: true, force: true });
});
function budget09Fixture() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'global-budget-production09-'));
  budget09Roots.push(root);
  const budget = createGlobalMaterialRunBudget(root, () => {}),
    prepare = vi.spyOn(budget, 'prepareForRebuild');
  createProductionEmbeddingSettings(undefined, undefined, budget.plans, prepare);
  return {
    budget,
    prepare,
    file: path.join(
      root,
      'settings',
      'global-material-rebuild',
      WORKSPACE_DIRECTORY_NAME,
      'run-budget-plans.json',
    ),
  };
}
/** External local-model descriptor only; this test never invokes model/native I/O. */
function budget09LocalOwner(): VectorIntegrationOwner {
  const owner = generationOwner();
  const recipe = createRecipe({
    mode: 'local',
    selectionRevision: owner.selectionRevision,
    dimension: 768,
    build: {
      transformers: '4.3.2',
      ort: '1.31.1',
      platform: 'win32',
      arch: 'x64',
      nativePayloadSha256: '0'.repeat(64),
      provider: 'cpu',
    },
  });
  return {
    ...owner,
    provider: {
      descriptor: { ...describeEmbeddingRecipe(recipe), mode: 'local' },
      embed: vi.fn(async () => {
        throw new Error('No physical or paid inference in budget caller fixture');
      }),
    },
  };
}
it('budget09 genuine current global rebuild supplies the actual persisted plan, locator and same pool to native admission', async () => {
  const { budget, prepare, file } = budget09Fixture(),
    owner = budget09LocalOwner(),
    target = targetFor(owner),
    action = heldAction(target);
  const job = retainedParserJob('current-budget-fixture'),
    locator = currentLocator(job);
  const capture = nativeCapture({
    ...nativeInventory(),
    retainedJobs: [retainedParserJob('historical-budget-fixture'), job],
    currentDocumentParseLocators: [locator],
  });
  expect(existsSync(file)).toBe(false);
  const result = await fixture.options!.prepareVector(
    owner,
    new AbortController().signal,
    'selection',
    capture,
  );
  if (result.kind !== 'generation') throw new Error('Missing actual target');
  const input = fixture.admit.mock.calls[0]![0];
  expect(input.capture).toBe(capture.capture);
  expect(input.plans).toBe(budget.plans);
  expect(input.runPlan).toEqual({ planId: 'ordinary-default-v1' });
  expect(input.plans.resolve(input.runPlan.planId)).toEqual({ ceilingTokens: 8_000_000 });
  expect(input.sources[0].documentParse).toBe(locator);
  expect(input.modelOwner).toBe(owner);
  expect(input.modelOwner.resources).toBe(fixture.options!.resources);
  expect(prepare).toHaveBeenCalledOnce();
  expect(JSON.parse(readFileSync(file, 'utf8')).plans['ordinary-default-v1'].ceilingTokens).toBe(
    8_000_000,
  );
  await result.handle.ready;
  await result.handle.activate();
  expect(action.close).toHaveBeenCalledOnce();
  expect(action.run).not.toHaveBeenCalled();
});
it.each(['startup', 'project-only'] as const)(
  'budget09 %s preparation never initializes global policy',
  async (purpose) => {
    const { prepare, file } = budget09Fixture(),
      owner = budget09LocalOwner();
    fixture.prepare.mockReturnValue(targetFor(owner));
    await fixture.options!.prepareVector(
      owner,
      new AbortController().signal,
      purpose === 'startup' ? 'startup' : 'selection',
      nativeCapture(nativeInventory([])),
    );
    expect(prepare).not.toHaveBeenCalled();
    expect(existsSync(file)).toBe(false);
    expect(fixture.admit).not.toHaveBeenCalled();
  },
);
it.each(['capture', 'inventory', 'owner', 'abort', 'remote-model'] as const)(
  'budget09 invalid %s rebuild cannot initialize or obtain a native action',
  async (invalid) => {
    const { prepare, file } = budget09Fixture(),
      owner = invalid === 'remote-model' ? generationOwner() : budget09LocalOwner();
    const inventory = nativeInventory(),
      capture = nativeCapture(inventory),
      controller = new AbortController(),
      failure = new Error('actual-invalid-' + invalid);
    if (invalid === 'capture')
      vi.mocked(capture.assertCurrent).mockImplementation(() => {
        throw failure;
      });
    if (invalid === 'inventory')
      vi.mocked(inventory.assertCurrent).mockImplementation(() => {
        throw failure;
      });
    if (invalid === 'owner')
      owner.assertCurrent = () => {
        throw failure;
      };
    if (invalid === 'abort') controller.abort(failure);
    await expect(
      fixture.options!.prepareVector(owner, controller.signal, 'selection', capture),
    ).rejects.toThrow();
    expect(prepare).not.toHaveBeenCalled();
    expect(existsSync(file)).toBe(false);
    expect(fixture.admit).not.toHaveBeenCalled();
    expect(fixture.prepare).not.toHaveBeenCalled();
  },
);
it.each(['native-admission', 'ready', 'activation'] as const)(
  'budget09 adjusted policy invalidates the old %s await without publishing or replaying',
  async (phase) => {
    const { budget, prepare } = budget09Fixture(),
      owner = budget09LocalOwner(),
      ready = deferred<VectorGenerationReceipt>();
    const target = targetFor(owner, phase === 'ready' ? ready.promise : undefined),
      action = heldAction(target),
      capture = nativeCapture();
    if (phase === 'native-admission') {
      const admitted = deferred<GlobalMaterialDerivedIndexAction>();
      fixture.admit.mockReturnValueOnce(admitted.promise);
      vi.mocked(action.close).mockResolvedValue();
      const pending = fixture.options!.prepareVector(
        owner,
        new AbortController().signal,
        'selection',
        capture,
      );
      await vi.waitFor(() => expect(fixture.admit).toHaveBeenCalledOnce());
      expect(
        budget.update(
          { ceilingTokens: 7654321, expectedRevision: budget.read().revision },
          () => {},
        ),
      ).toMatchObject({ ok: true });
      admitted.resolve(action);
      await expect(pending).rejects.toMatchObject({ code: 'budget-changed' });
      expect(fixture.prepare).not.toHaveBeenCalled();
      expect(action.close).toHaveBeenCalledOnce();
    } else {
      const result = await fixture.options!.prepareVector(
        owner,
        new AbortController().signal,
        'selection',
        capture,
      );
      if (result.kind !== 'generation') throw new Error('Missing target');
      if (phase === 'activation') await result.handle.ready;
      expect(
        budget.update(
          { ceilingTokens: 7654321, expectedRevision: budget.read().revision },
          () => {},
        ),
      ).toMatchObject({ ok: true });
      if (phase === 'ready') {
        const rejected = expect(result.handle.ready).rejects.toMatchObject({
          code: 'budget-changed',
        });
        ready.resolve(target.receipt);
        await rejected;
      } else
        await expect(result.handle.activate()).rejects.toMatchObject({ code: 'budget-changed' });
      expect(target.activate).not.toHaveBeenCalled();
      await result.handle.dispose();
      expect(action.close).toHaveBeenCalledOnce();
    }
    expect(prepare).toHaveBeenCalledOnce();
    expect(fixture.admit).toHaveBeenCalledOnce();
    expect(action.run).not.toHaveBeenCalled();
    expect(budget.read().ceilingTokens).toBe(7654321);
  },
);
it('budget09 old native admission cleanup ignores expired author and changed policy and never initializes or admits again', async () => {
  const { budget, prepare } = budget09Fixture(),
    owner = budget09LocalOwner(),
    capture = nativeCapture();
  const reconcile = vi.fn(async () => {}),
    failure = new GlobalMaterialDerivedIndexAdmissionError(
      'real-cleanup-conversation-fixture',
      new Error('admission-failed'),
      new Error('revocation-failed'),
      reconcile,
    );
  fixture.admit.mockRejectedValueOnce(failure);
  const result = await fixture.options!.prepareVector(
    owner,
    new AbortController().signal,
    'selection',
    capture,
  );
  if (result.kind !== 'native-cleanup') throw new Error('Exact native cleanup obligation missing');
  expect(result.cleanup.error).toBe(failure);
  budget.update({ ceilingTokens: 7654321, expectedRevision: budget.read().revision }, () => {});
  vi.mocked(capture.assertCurrent).mockImplementation(() => {
    throw new Error('expired-author');
  });
  await result.cleanup.reconcile();
  expect(reconcile).toHaveBeenCalledOnce();
  expect(prepare).toHaveBeenCalledOnce();
  expect(fixture.admit).toHaveBeenCalledOnce();
  expect(fixture.prepare).not.toHaveBeenCalled();
  expect(budget.read().ceilingTokens).toBe(7654321);
});
