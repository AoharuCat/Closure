import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import JSZip from 'jszip';
import { afterEach, expect, it, vi } from 'vitest';
import * as protocols from '@closure/model-protocols';
import type { ResolvedModel, SourceRef } from '@closure/shared-contracts';
const state = vi.hoisted(() => ({ home: process.env.HOME!, deliver: false, notify: vi.fn() }));
vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  const homedir = () => state.home;
  return { ...actual, homedir, default: { ...actual, homedir } };
});
vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
  BrowserWindow: {
    getAllWindows: () => (state.deliver ? [{ webContents: { send: state.notify } }] : []),
  },
  app: { isPackaged: false },
}));
vi.mock('../../main/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, async (original) => {
    const actual = await original<typeof import('../../main/ipc/modelGatewayIpc')>();
    return { ...actual, resolveEmbeddingModel: () => model, resolveModel: () => model };
  }),
);
import * as factory from '../../main/runtime/piDurable/factory';
import * as service from '../../main/research/documentParseService';
import * as indexConsumer from '../../main/db/documentParseIndexConsumer';
import {
  openGlobalMaterialOwner,
  GlobalMaterialDerivedIndexAdmissionError,
  type GlobalMaterialOwnerRuntime,
  type GlobalMaterialDerivedIndexAction,
  type GlobalMaterialDerivedIndexInput,
} from '../../main/runtime/piDurable/globalMaterialOwner';
import {
  bindGlobalMaterialOwner,
  currentGlobalMaterialOwnerBinding,
  getMaterialRow,
  readGlobalDocumentParseIndex,
  upsertMaterialRow,
} from '../../main/db/materialIndexer';
import { closeDb, getDb } from '../../main/db';
import {
  closeVectorIntegration,
  installVectorIntegration,
  publishedVectorIntegrationOwner,
  vectorIntegrationAvailable,
  qualifyWriterEntries,
  prepareTargetVectorGeneration,
  type VectorIntegrationOwner,
  type VectorGenerationAdmission,
  type TargetVectorGeneration,
} from '../../main/db/vectorIntegration';
import type {
  DocumentParseIndexLocator,
  DocumentParseIndexObservation,
} from '../../main/db/documentParseIndexConsumer';
import { documentParseRecipe, newDocumentParseJob } from '../../main/research/documentParseJob';
import * as vectors from '../../main/db/vectorIntegration';
import * as vectorRebuild from '../../main/db/vectorRebuild';
import * as nativeStore from '../../main/research/documentParseNativeStore';
import * as parserRuntime from '../../main/research/documentParserRuntime';
import {
  decodeDocumentParseArchive,
  documentParseManifestHash,
  persistDocumentParseArchive,
} from '../../main/research/documentParseArtifacts';
import { readDocumentParseSource } from '../../main/research/documentParseSource';
import { ingestMaterial, derivedRelPathFor } from '../../main/ipc/toolHandlers/materialIngest';
import { observeSourceLive } from '../../main/fs/sourceObserver';
import {
  assertPublicationObserved,
  readGlobalMaterialPublication,
} from '../../main/runtime/piDurable/globalMaterialPublication';
import {
  captureDocumentParserConfig,
  prepareDocParserConfigWrite,
  readDocParserV2View,
} from '../../main/research/docParserConfigV2';
import { readNativeConsumedFile } from '../../main/fs/nativeConsumedFiles';
import { EmbeddingSettings } from '../../main/model/embeddingSettings';
import { createLocalResources } from '../../main/core/localResources';
import { LocalEmbeddingRuntime } from '../../main/model/localEmbedding/runtime';
import { LocalEmbeddingProvider } from '../../main/model/localEmbedding/provider';
import type {
  BackendSession,
  GlobalEmbeddingRequestContext,
  LocalEmbeddingSelection,
} from '../../main/model/localEmbedding/types';
import { createFileRunBudgetPlanStore } from '../../main/runtime/piDurable/runPlanStore';
import { nativeSourceHash } from '../../main/runtime/piDurable/nativeOperationTool';
import { withMaterialResourceAdmission } from '../../main/db/materialIndexer';
import { allowPath, revokePath } from '../../main/core/pathGuard';
import { boot, fixture, mainFrame, unknownOccurrence } from './globalMaterialOwnerFixture';
const model: ResolvedModel = {
  keyId: 'controlled-key',
  modelId: 'controlled-model',
  capability: 'embedding',
  protocol: 'openai-compatible',
  baseUrl: 'https://unused.invalid/v1',
  apiKey: 'unused',
};
const opened: GlobalMaterialOwnerRuntime[] = [];
const actualOpen = factory.openClosurePiDurableRuntime,
  actualRegister = service.registerDocumentParseNativeOwner;
async function library(register = true) {
  const allocated = fixture();
  state.home = allocated.home;
  allowPath(state.home);
  let runtime!: factory.ClosurePiDurableRuntime;
  const opening = vi
    .spyOn(factory, 'openClosurePiDurableRuntime')
    .mockImplementation(async (options) => {
      runtime = await actualOpen(options);
      return runtime;
    });
  return service.withDocumentParseNativeOwnerOpening(async () => {
    const owner = await boot(allocated.roots);
    opening.mockRestore();
    opened.push(owner);
    let registration: service.DocumentParseNativeOwnerRegistration | undefined;
    let input: Parameters<typeof actualRegister>[0] | undefined;
    if (register) {
      const installing = vi
        .spyOn(service, 'registerDocumentParseNativeOwner')
        .mockImplementation((options) => {
          input = options;
          registration = actualRegister(options);
          return registration;
        });
      await owner.registerDocumentParser();
      installing.mockRestore();
    }
    return { ...allocated, owner, runtime, registration, input };
  });
}
afterEach(async () => {
  for (const owned of actions) if (!owned.closing) await releaseAction(owned.action);
  vi.restoreAllMocks();
  await closeVectorIntegration();
  for (const owner of opened.splice(0).reverse()) await owner.closeForMaintenance();
  closeDb();
  revokePath(state.home);
  state.deliver = false;
  actions.splice(0); // Clear ownership only after the real vector/native owners close.
});
function locator(owner: GlobalMaterialOwnerRuntime): DocumentParseIndexLocator {
  return { namespace: owner.binding.scope, sourceId: 'controlled-source', jobId: 'controlled-job' };
}
function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}
function observation(
  owner: GlobalMaterialOwnerRuntime,
  assertCurrent = vi.fn(() => owner.captureReadWitness().assertCurrent()),
): DocumentParseIndexObservation {
  // A deliberately incomplete controlled result for the routing seam only. It is
  // never installed as a native index or claimed to pass the P4 publication proof.
  const file = path.join(owner.binding.canonicalMaterialsRoot, 'controlled.pdf');
  writeFileSync(file, '%PDF controlled reader source');
  const source = readNativeConsumedFile(file, owner.binding.canonicalMaterialsRoot);
  const job = newDocumentParseJob('controlled-source', {
    namespace: owner.binding.scope,
    sourcePath: 'controlled.pdf',
    sourceByteHash: `sha256:${source.source.sha256}`,
    sourceInput: source.source,
    sourceRef: {
      work: { namespace: 'global' },
      domain: 'material',
      sourceId: 'controlled-source',
      clock: 'material-content-hash',
      revision: 'controlled-revision',
    },
    config: captureDocumentParserConfig(),
    recipe: {
      mode: 'online',
      parser: 'mineru',
      parserVersion: null,
      modelRevision: 'controlled-only',
      options: {},
      schema: 'controlled',
      pageScope: 'all',
    },
    registeredMaterialHash: 'a'.repeat(64),
    derivedBeforeHash: null,
    capturedAt: 1,
  });
  return {
    job,
    artifact: {
      schema: 'closure.mineru-artifacts.v1',
      jobId: job.jobId,
      sourceByteHash: job.original.sourceByteHash,
      recipeHash: job.recipeHash,
      archiveHash: 'b'.repeat(64),
      markdown: '',
      coverage: 'unknown',
      pages: [],
      files: [],
    },
    assertCurrent,
  };
}
it('DIR01 missing registration rejects without activation and keeps a stable reader entry', async () => {
  const { owner } = await library(false);
  const register = vi.spyOn(service, 'registerDocumentParseNativeOwner');
  const open = vi.spyOn(factory, 'openClosurePiDurableRuntime');
  const read = owner.documentParseIndexRead;
  await expect(read(locator(owner))).rejects.toThrow('mineru-index-owner-unavailable');
  expect(currentGlobalMaterialOwnerBinding()).toBeUndefined();
  await expect(readGlobalDocumentParseIndex(locator(owner))).rejects.toThrow(
    'mineru-index-owner-unavailable',
  );
  expect(currentGlobalMaterialOwnerBinding()).toBeUndefined();
  expect(register).not.toHaveBeenCalled();
  expect(open).not.toHaveBeenCalled();
  bindGlobalMaterialOwner(owner);
  await expect(readGlobalDocumentParseIndex(locator(owner))).rejects.toThrow(
    'mineru-index-owner-unavailable',
  );
  await service.getDocumentParseState({ scope: 'global', materialId: 'controlled-source' });
  expect(owner.documentParseIndexRead).toBe(read);
  expect(register).not.toHaveBeenCalled();
  expect(open).not.toHaveBeenCalled();
});

it('DIR02 an installed old handle with no reader refuses without reenrollment', async () => {
  const { owner, registration } = await library();
  const descriptor = Object.getOwnPropertyDescriptor(registration!, 'documentParseIndexRead');
  Reflect.deleteProperty(registration!, 'documentParseIndexRead');
  const register = vi.spyOn(service, 'registerDocumentParseNativeOwner');
  try {
    await expect(owner.documentParseIndexRead(locator(owner))).rejects.toThrow(
      'mineru-index-owner-unavailable',
    );
  } finally {
    if (descriptor) Object.defineProperty(registration!, 'documentParseIndexRead', descriptor);
  }
  expect(register).not.toHaveBeenCalled();
});

it('DIR03 the actual registered native reader rejects absent committed documents', async () => {
  const create = vi.spyOn(indexConsumer, 'createDocumentParseIndexConsumer');
  const { owner, runtime, registration } = await library();
  expect(create).toHaveBeenCalledTimes(1);
  const ports = create.mock.calls[0][0];
  expect(ports.runtime).toBe(runtime);
  expect(ports.namespace).toBe(owner.binding.scope);
  expect(ports.globalOwner).toBe(owner);
  expect(ports.artifactRoot).toBe(path.join(path.dirname(owner.dbPath), 'parser-artifacts'));
  const read = vi.spyOn(registration!, 'documentParseIndexRead');
  await expect(owner.documentParseIndexRead(locator(owner))).rejects.toThrow(
    'mineru-index-native-documents-unavailable',
  );
  expect(read).toHaveBeenCalledTimes(1);
});

it('DIR04 the exact installed handle receives the unchanged locator and preserves actual observation facts and errors', async () => {
  const { owner, registration } = await library();
  const target = locator(owner),
    actual = observation(owner);
  const read = vi.spyOn(registration!, 'documentParseIndexRead').mockResolvedValue(actual);
  const observed = await owner.documentParseIndexRead(target);
  expect(observed).toBe(actual);
  expect(read.mock.calls[0][0]).toBe(target);
  expect(observed.job).toBe(actual.job);
  expect(observed.artifact).toBe(actual.artifact);
  const witness = vi.mocked(actual.assertCurrent);
  expect(witness).toHaveBeenCalledTimes(1);
  observed.assertCurrent();
  expect(witness).toHaveBeenCalledTimes(2);
  bindGlobalMaterialOwner(owner);
  expect(await readGlobalDocumentParseIndex(target)).toBe(actual);
  expect(read.mock.calls[1][0]).toBe(target);
  const failure = new Error('controlled-native-reader-rejection');
  read.mockRejectedValue(failure);
  await expect(owner.documentParseIndexRead(target)).rejects.toBe(failure);
});

it.each(['project', 'foreign-global'] as const)(
  'DIR05 %s namespace never reaches the registered handle',
  async (kind) => {
    const { owner, registration, home } = await library();
    const target = locator(owner);
    target.namespace =
      kind === 'project'
        ? { kind: 'project', projectPath: home, workId: 'foreign', registryId: '10001' }
        : { ...owner.binding.scope, libraryGeneration: owner.binding.scope.libraryGeneration + 1 };
    const read = vi.spyOn(registration!, 'documentParseIndexRead');
    await expect(owner.documentParseIndexRead(target)).rejects.toThrow(
      'mineru-index-namespace-mismatch',
    );
    expect(read).not.toHaveBeenCalled();
  },
);

it('DIR06 physical binding replacement during a handle await refuses the observation', async () => {
  const { owner, registration, roots, home } = await library();
  const actual = observation(owner),
    wait = gate(),
    entered = gate();
  vi.spyOn(registration!, 'documentParseIndexRead').mockImplementation(async () => {
    entered.release();
    await wait.promise;
    return actual;
  });
  const pending = owner.documentParseIndexRead(locator(owner));
  const refused = expect(pending).rejects.toThrow();
  await entered.promise;
  const moved = path.join(home, 'moved');
  renameSync(roots.materialsRoot, moved);
  try {
    wait.release();
    await refused;
  } finally {
    renameSync(moved, roots.materialsRoot);
  }
});

it('DIR07 close during a handle await refuses instead of returning a stale observation', async () => {
  const { owner, registration } = await library();
  const actual = observation(owner),
    wait = gate(),
    entered = gate();
  vi.spyOn(registration!, 'documentParseIndexRead').mockImplementation(async () => {
    entered.release();
    await wait.promise;
    return actual;
  });
  const pending = owner.documentParseIndexRead(locator(owner));
  const refused = expect(pending).rejects.toThrow('owner-sealed');
  await entered.promise;
  await owner.closeForMaintenance();
  wait.release();
  await refused;
});

it('DIR08 a retained witness and old reader refuse after close and never substitute the reopened owner', async () => {
  const { owner, registration, roots } = await library();
  const target = locator(owner),
    actual = observation(owner);
  vi.spyOn(registration!, 'documentParseIndexRead').mockResolvedValue(actual);
  const read = owner.documentParseIndexRead,
    observed = await read(target);
  await owner.closeForMaintenance();
  const reopened = await service.withDocumentParseNativeOwnerOpening(() =>
    openGlobalMaterialOwner(owner.binding, { roots }),
  );
  opened.push(reopened);
  expect(reopened.documentParseIndexRead).not.toBe(read);
  expect(() => observed.assertCurrent()).toThrow('owner-sealed');
  await expect(read(target)).rejects.toThrow('owner-sealed');
  await expect(reopened.documentParseIndexRead(target)).rejects.toThrow(
    'mineru-index-owner-unavailable',
  );
});

it('DIR09 a read inherits token expiry across its actual handle await while the owner remains open', async () => {
  const { owner, registration } = await library();
  const actual = observation(owner),
    wait = gate(),
    entered = gate();
  vi.spyOn(registration!, 'documentParseIndexRead').mockImplementation(async () => {
    entered.release();
    await wait.promise;
    return actual;
  });
  let pending!: Promise<DocumentParseIndexObservation>;
  await owner.runParserIntake(undefined, async () => {
    pending = owner.documentParseIndexRead(locator(owner));
    await entered.promise;
  });
  const refused = expect(pending).rejects.toThrow('intake-not-accepted');
  wait.release();
  await refused;
  owner.captureReadWitness().assertCurrent();
});

it('DIR10 accepted reader work preserves the real registered guard through seal and is joined before close', async () => {
  const { owner, registration, input, runtime } = await library();
  const wait = gate(),
    entered = gate();
  const actual = observation(
    owner,
    vi.fn(() => input!.assertCurrent()),
  );
  vi.spyOn(registration!, 'documentParseIndexRead').mockImplementation(async () => {
    entered.release();
    await wait.promise;
    return actual;
  });
  const closed = vi.spyOn(runtime, 'close');
  const accepted = owner.runParserIntake(undefined, async () => {
    const result = await owner.documentParseIndexRead(locator(owner));
    result.assertCurrent();
    return result;
  });
  await entered.promise;
  const closing = owner.closeForMaintenance();
  expect(closed).not.toHaveBeenCalled();
  wait.release();
  const result = await accepted;
  await closing;
  expect(result.job).toBe(actual.job);
  expect(closed).toHaveBeenCalledTimes(1);
  expect(() => result.assertCurrent()).toThrow('owner-sealed');
});

it('DIR11 settings reads stay inert and the actual constructed vector owner routes only the bound global reader', async () => {
  const { owner, home } = await library(false);
  bindGlobalMaterialOwner(owner);
  const register = vi.spyOn(service, 'registerDocumentParseNativeOwner'),
    open = vi.spyOn(factory, 'openClosurePiDurableRuntime');
  const probe = vi
    .spyOn(protocols, 'generateEmbeddings')
    .mockResolvedValue({ model: model.modelId, embeddings: [[1, 0]] });
  const settings = new EmbeddingSettings({
    packageRoot: path.join(home, 'package'),
    writableRoot: path.join(home, 'models'),
    runtimeDirectory: path.join(home, 'runtime'),
    workerEntry: path.join(home, 'worker.cjs'),
    vectorDirectory: path.join(home, 'vectors'),
    resources: createLocalResources(),
    utility: {
      fork() {
        throw new Error('unexpected-utility-start');
      },
    },
    readConfig: () => ({ keys: [], embeddingBackend: 'remote' }),
    retireVector: async () => {},
    documentParseIndexRead: readGlobalDocumentParseIndex,
    publishedVectorOwner: publishedVectorIntegrationOwner,
    prepareVector(vector) {
      installVectorIntegration(vector);
      return { kind: 'initial-provider', owner: vector };
    },
  });
  expect(settings.snapshot.runtime.phase).toBe('unloaded');
  expect(probe).not.toHaveBeenCalled();
  await settings.restoreStartup();
  const vector = publishedVectorIntegrationOwner()!;
  expect(vector.documentParseIndexRead).toBe(readGlobalDocumentParseIndex);
  await expect(vector.documentParseIndexRead!(locator(owner))).rejects.toThrow(
    'mineru-index-owner-unavailable',
  );
  expect(register).not.toHaveBeenCalled();
  expect(open).not.toHaveBeenCalled();
  expect(probe).toHaveBeenCalledTimes(1);
});

it('DIR12 replacing the exact handle reader during its await refuses the old result', async () => {
  const { owner, registration } = await library();
  const actual = observation(owner),
    wait = gate(),
    entered = gate();
  const read = vi.spyOn(registration!, 'documentParseIndexRead').mockImplementation(async () => {
    entered.release();
    await wait.promise;
    return actual;
  });
  const pending = owner.documentParseIndexRead(locator(owner));
  const refused = expect(pending).rejects.toThrow('mineru-index-owner-unavailable');
  await entered.promise;
  read.mockRestore();
  wait.release();
  await refused;
});

const sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');

async function retainedGlobal(bodies: string[]) {
  const stores = vi.spyOn(nativeStore, 'createDocumentParseNativeStore');
  const create = vi.spyOn(indexConsumer, 'createDocumentParseIndexConsumer');
  const f = await library();
  bindGlobalMaterialOwner(f.owner);
  expect(stores).toHaveBeenCalledTimes(1);
  expect(create).toHaveBeenCalledTimes(1);
  const store = stores.mock.results[0].value,
    consumer = create.mock.results[0].value;
  const ports = create.mock.calls[0][0];
  expect(ports.runtime).toBe(f.runtime);
  expect(ports.globalOwner).toBe(f.owner);
  expect(stores.mock.calls[0][0]).toBe(f.runtime);
  expect(ports.namespace).toEqual(f.owner.binding.scope);
  const index = vi.spyOn(consumer, 'indexArtifact');
  const read = vi.spyOn(f.registration!, 'documentParseIndexRead');
  const sourcePath = path.join(f.roots.materialsRoot, 'retained.pdf');
  const bytes = Buffer.from('%PDF retained extraction fixture\n\x00\xff');
  writeFileSync(sourcePath, bytes);
  const sourceByteHash = 'sha256:' + sha(bytes);
  const initial = await ingestMaterial(
    { scope: 'global', projectId: null, materialsRoot: f.roots.materialsRoot },
    'retained.pdf',
    {
      parse: async () => ({
        ok: true,
        kind: 'pdf',
        via: 'endpoint-mineru',
        content: 'Previous registered extraction.',
        sourceByteHash,
        notes: [],
      }),
    },
  );
  if (!initial.ok) throw new Error('retained-fixture-initial-material');
  upsertMaterialRow(initial.material);
  const observed = observeSourceLive(f.roots.materialsRoot, {
    work: { namespace: 'global' },
    domain: 'material',
    sourceId: initial.material.materialId,
  });
  if (!observed.ok || typeof observed.observation.ref.revision !== 'string')
    throw new Error('retained-fixture-source-observation');
  const config = captureDocumentParserConfig();
  expect(config.mode).toBe('local');
  // The established Task10 extraction adapter supplies retained output only.
  // No worker, model, calibration or physical release is asserted by this fixture.
  const extraction: parserRuntime.MineruPrivateRuntimeOwner = {
    manifest: {
      version: 1,
      parserVersion: '4.2.3',
      modelRevision: 'same-owner-fixture',
      privateRoot: f.home,
      licenseId: 'LicenseRef-MinerU-Open-Source-License',
      licenseRelativePath: 'LICENSE',
      pythonVersion: '3.11.13',
      pythonRelativePath: 'python.exe',
      workerRelativePath: 'mineru-api.exe',
      resources: [{ relativePath: 'controlled-not-executed', bytes: 0, sha256: 'a'.repeat(64) }],
      calibratedTiers: [config.local.tier],
      calibrationId: 'controlled',
    },
    assertCurrent: () => f.owner.captureReadWitness().assertCurrent(),
    beforeIndex: async (work) => work(),
    withEndpoint: vi.fn(async () => {
      throw new Error('unexpected-physical-extraction');
    }),
  };
  vi.spyOn(parserRuntime, 'captureDocumentParserRuntime').mockReturnValue(extraction);
  const handoff = vi.spyOn(extraction, 'beforeIndex');
  const before = readGlobalMaterialPublication(
    initial.material.materialId,
    path.join(f.roots.materialsRoot, derivedRelPathFor('retained.pdf')),
    f.roots.materialsRoot,
  );
  const job = newDocumentParseJob(initial.material.materialId, {
    namespace: f.owner.binding.scope,
    sourceRef: { ...observed.observation.ref, revision: observed.observation.ref.revision },
    sourcePath: 'retained.pdf',
    sourceByteHash,
    sourceInput: readDocumentParseSource(sourcePath, f.roots.materialsRoot).source,
    derivedBeforeHash: before.derived.source.sha256,
    registeredMaterialHash: sha(JSON.stringify(getMaterialRow(initial.material.materialId))),
    config,
    recipe: documentParseRecipe(config, extraction),
    capturedAt: Date.now(),
    expectedPages: 1,
  });
  // Reuse Task10's actual archive decoder/persistence fixture, not a ready/proof DTO.
  const zip = new JSZip();
  zip.file('markdown.md', bodies.join('\n\n'));
  zip.file(
    'middle_json.json',
    JSON.stringify({
      schema: 'docvortex.middle',
      schema_version: '2.0',
      is_full_document: true,
      extensions: { mineru: { tier: config.local.tier } },
      metadata: { producer: { version: '4.2.3' } },
      pages: [{ page_idx: 0, blocks: bodies.map((content) => ({ type: 'text', content })) }],
    }),
  );
  const archive = await zip.generateAsync({ type: 'uint8array' });
  const decoded = await decodeDocumentParseArchive(archive, {
    jobId: job.jobId,
    sourceByteHash,
    recipeHash: job.recipeHash,
  });
  persistDocumentParseArchive(ports.artifactRoot, job.jobId, archive, decoded);
  Object.assign(job, {
    status: 'failed',
    coverage: decoded.artifact.coverage,
    archiveHash: decoded.artifact.archiveHash,
    manifestHash: documentParseManifestHash(decoded.artifact),
    stages: {
      execution: 'done',
      fetch: 'done',
      persist: 'done',
      import: 'pending',
      index: 'pending',
      notify: 'pending',
    },
  });
  await store.write(job, undefined, () => f.owner.captureReadWitness().assertCurrent());

  const probe = vi
    .spyOn(protocols, 'generateEmbeddings')
    .mockResolvedValue({ model: model.modelId, embeddings: [[1, 0]] });
  const settings = new EmbeddingSettings({
    packageRoot: path.join(f.home, 'package'),
    writableRoot: path.join(f.home, 'models'),
    runtimeDirectory: path.join(f.home, 'runtime'),
    workerEntry: path.join(f.home, 'worker.cjs'),
    vectorDirectory: path.join(f.home, 'vectors'),
    resources: createLocalResources(),
    utility: {
      fork() {
        throw new Error('unexpected-utility-start');
      },
    },
    readConfig: () => ({ keys: [], embeddingBackend: 'remote' }),
    retireVector: async () => {},
    documentParseIndexRead: readGlobalDocumentParseIndex,
    publishedVectorOwner: publishedVectorIntegrationOwner,
    prepareVector(vector) {
      installVectorIntegration(vector);
      return { kind: 'initial-provider', owner: vector };
    },
  });
  await settings.restoreStartup();
  expect(publishedVectorIntegrationOwner()!.documentParseIndexRead).toBe(
    readGlobalDocumentParseIndex,
  );
  state.deliver = true;
  state.notify.mockClear();
  const target = { scope: 'global' as const, materialId: job.sourceId };
  const action = { target, action: 'retry' as const, jobId: job.jobId };
  return {
    ...f,
    store,
    job,
    target,
    action,
    index,
    read,
    handoff,
    extraction,
    probe,
    sourcePath,
    artifact: decoded.artifact,
    archive,
    artifactRoot: ports.artifactRoot,
  };
}

function indexedRows(sourceId: string) {
  return getDb()
    .prepare(`SELECT craft_id,body_text,source_proof_json,content_hash FROM closure_craft_entry
    WHERE source_kind='document_parse' AND json_extract(source_proof_json,'$.documentParse.sourceId')=? ORDER BY craft_id`)
    .all(sourceId) as Array<{
    craft_id: string;
    body_text: string;
    source_proof_json: string;
    content_hash: string | null;
  }>;
}

async function assertActualPublication(
  f: Awaited<ReturnType<typeof retainedGlobal>>,
  rows: ReturnType<typeof indexedRows>,
) {
  const target = { namespace: f.owner.binding.scope, sourceId: f.job.sourceId, jobId: f.job.jobId };
  const observation = await readGlobalDocumentParseIndex(target);
  observation.assertCurrent();
  expect(f.read.mock.calls.at(-1)![0]).toBe(target);
  expect(observation.job).toEqual(await f.store.read(f.job.jobId));
  expect(observation.artifact).toEqual(f.artifact);
  expect(observation.job.original.namespace).toEqual(f.owner.binding.scope);
  expect(observation.job.original.sourceRef).toEqual(f.job.original.sourceRef);
  expect(observation.job.publicationIntent?.contentHash).toBe(
    getMaterialRow(f.job.sourceId)!.contentHash,
  );
  const original = f.owner
    .readRetainedParserOriginals('retained.pdf')
    .find(
      (value) =>
        value.locator.requestId === observation.job.publicationIntent?.globalPublicationRequestId,
    );
  expect(original).toBeDefined();
  expect(original!.locator.scope).toEqual(f.owner.binding.scope);
  expect(original!.publication!.after.material.materialId).toBe(f.job.sourceId);
  expect(original!.rawSourceWitness).toBe(f.job.original.sourceByteHash);
  expect(f.owner.readParserPublicationCompletion(original!)?.originalRequestId).toBe(
    original!.locator.requestId,
  );
  for (const row of rows) {
    const proof = JSON.parse(row.source_proof_json).documentParse;
    expect(indexConsumer.hasDocumentParseIndexProof(proof)).toBe(true);
    expect(proof).toMatchObject({
      namespace: f.owner.binding.scope,
      sourceId: f.job.sourceId,
      jobId: f.job.jobId,
      sourceByteHash: f.job.original.sourceByteHash,
      archiveHash: f.artifact.archiveHash,
      publicationIntent: { globalPublicationRequestId: original!.locator.requestId },
    });
  }
  expect(
    await qualifyWriterEntries(
      'craft',
      rows.map((row) => row.craft_id),
    ),
  ).toEqual(rows.map((row) => row.craft_id));
  expect(f.index).toHaveBeenCalledOnce();
  expect(f.handoff).toHaveBeenCalledOnce();
  expect(f.extraction.withEndpoint).not.toHaveBeenCalled();
  expect(f.probe).toHaveBeenCalledOnce();
  writeFileSync(
    path.join(
      process.env.NATIVE_OWNER_FOUNDATION_TEST_ROOT || process.getBuiltinModule('node:os').tmpdir(),
      `runtime-${process.pid}.json`,
    ),
    JSON.stringify(
      {
        executable: process.execPath,
        versions: process.versions,
        sqlite: getDb().prepare('SELECT sqlite_version() AS version').get(),
        loadedAddons: Object.keys(createRequire(import.meta.url).cache).filter((file) =>
          file.endsWith('.node'),
        ),
      },
      null,
      2,
    ),
  );
  return { observation, target };
}

it('DIP01 retained text reaches the actual same-owner service SQLite writer and global reader with an idempotent index-only retry', async () => {
  const text = 'The real retained artifact reaches the existing SQLite publication writer.';
  const f = await retainedGlobal([text]);
  const result = await service.runDocumentParseAction(f.action, mainFrame().event);
  expect(result.jobs[0]).toMatchObject({
    jobId: f.job.jobId,
    status: 'failed',
    coverage: 'complete',
    reason: 'mineru-index-not-ready:global-material-qualified-native-embedding-plan-unreleased',
    stages: {
      execution: 'done',
      fetch: 'done',
      persist: 'done',
      import: 'done',
      index: 'failed',
      notify: 'pending',
    },
  });
  const rows = indexedRows(f.job.sourceId);
  expect(rows).toHaveLength(2);
  expect(rows.map((row) => row.body_text).sort()).toEqual(['', text]);
  const inventory = rows.find((row) => row.body_text === '')!;
  expect(JSON.parse(inventory.source_proof_json).documentParseInventory).toEqual(f.artifact.pages);
  const { observation, target } = await assertActualPublication(f, rows);
  const originals = f.owner.readRetainedParserOriginals('retained.pdf');
  expect(originals).toHaveLength(1);
  const retry = await service.runDocumentParseAction(f.action, mainFrame().event);
  expect(retry.jobs[0]).toMatchObject({
    jobId: f.job.jobId,
    status: 'failed',
    stages: { import: 'done', index: 'failed' },
  });
  expect(indexedRows(f.job.sourceId)).toEqual(rows);
  expect(f.owner.readRetainedParserOriginals('retained.pdf')).toEqual(originals);
  const current = await readGlobalDocumentParseIndex(target);
  current.assertCurrent();
  expect(current.job.publicationIntent).toEqual(observation.job.publicationIntent);
  expect(() => observation.assertCurrent()).toThrow('mineru-index-native-publication-changed');
  expect(f.index).toHaveBeenCalledTimes(2);
  expect(f.handoff).toHaveBeenCalledTimes(2);
  expect(state.notify).not.toHaveBeenCalled();
  expect(f.extraction.withEndpoint).not.toHaveBeenCalled();
  expect(f.probe).toHaveBeenCalledOnce();
});

it('DIP02 retained text publishes real lexical rows and global proof while numeric readiness stays refused and stale source invalidates both', async () => {
  const text = 'Retained source identity proof survives the actual SQLite writer.';
  const f = await retainedGlobal([text]);
  const result = await service.runDocumentParseAction(f.action, mainFrame().event);
  expect(result.jobs[0]).toMatchObject({
    jobId: f.job.jobId,
    status: 'failed',
    coverage: 'complete',
    reason: 'mineru-index-not-ready:global-material-qualified-native-embedding-plan-unreleased',
    stages: { import: 'done', index: 'failed', notify: 'pending' },
  });
  expect(state.notify).not.toHaveBeenCalled();
  const rows = indexedRows(f.job.sourceId);
  expect(rows).toHaveLength(2);
  expect(rows.map((row) => row.body_text).sort()).toEqual(['', text]);
  expect(rows.every((row) => row.content_hash === null)).toBe(true);
  const fts = getDb()
    .prepare(`SELECT c.craft_id FROM closure_craft_fts JOIN closure_craft_entry c ON c.rowid=closure_craft_fts.rowid
    WHERE closure_craft_fts MATCH 'body_text : Retained'`)
    .all();
  expect(fts).toHaveLength(1);
  const { observation, target } = await assertActualPublication(f, rows);
  writeFileSync(f.sourcePath, '%PDF changed after the qualified read');
  expect(() => observation.assertCurrent()).toThrow(/source.*changed/);
  await expect(readGlobalDocumentParseIndex(target)).rejects.toThrow(/source.*changed/);
  expect(
    await qualifyWriterEntries(
      'craft',
      rows.map((row) => row.craft_id),
    ),
  ).toEqual([]);
  expect(indexedRows(f.job.sourceId)).toEqual(rows);
});

// New native derived-index cases. The original fifteen reader/lexical cases are
// retained but excluded from this outcome's focused runs.
interface FixtureActionOwnership {
  readonly action: GlobalMaterialDerivedIndexAction;
  raw?: TargetVectorGeneration;
  bound?: TargetVectorGeneration;
  closing?: Promise<void>;
}
const actions: FixtureActionOwnership[] = [];
function localModel(
  f: Pick<Awaited<ReturnType<typeof library>>, 'home' | 'owner'>,
  resources = createLocalResources(),
) {
  const selection: LocalEmbeddingSelection = {
    mode: 'local',
    selectionRevision: 'native-derived-model-v1',
    dimension: 128,
    build: {
      transformers: '4.3.2',
      ort: '1.31.1',
      platform: 'win32',
      arch: 'x64',
      provider: 'cpu',
      nativePayloadSha256: 'a'.repeat(64),
    },
  };
  // Existing LocalEmbeddingRuntime fixture boundary: only model artifacts and
  // physical inference are controlled. Native owner/authority/source/SQL are real.
  const session: BackendSession = {
    runtimeBuild: selection.build,
    infer: vi.fn(async (inputs) =>
      inputs.map(() => Array.from({ length: 768 }, (_, index) => (index === 0 ? 1 : 0))),
    ),
    dispose: vi.fn(async () => {}),
  };
  const runtime = new LocalEmbeddingRuntime({
    directory: path.join(f.home, 'controlled-model'),
    selection,
    resources,
    backend: {
      async load() {
        return session;
      },
    },
    verify: async (directory) => ({ directory, assertUnchanged: async () => {} }),
  });
  const provider = new LocalEmbeddingProvider(runtime),
    identity = runtime.identity;
  const integration: VectorIntegrationOwner = {
    directory: path.join(f.home, 'native-vectors'),
    provider,
    selectionRevision: selection.selectionRevision,
    resources,
    assertCurrent() {
      f.owner.captureReadWitness().assertCurrent();
      runtime.assertCurrent(identity.epoch, identity.selectionRevision);
    },
    unload: () => runtime.unload(),
    documentParseIndexRead: readGlobalDocumentParseIndex,
    embedGlobalMaterial: provider.embed.bind(provider),
    indexDocumentParseArtifact: f.owner.indexDocumentParseArtifact,
  };
  return { selection, session, runtime, provider, integration };
}
async function warmModel(model: ReturnType<typeof localModel>) {
  // Actual Core's explicit model-load stage; this loads the controlled backend,
  // performs no inference and grants no source/model execution permission.
  await model.runtime.prepareLoad({
    projectId: 'settings',
    requestId: 'fixture-model-load',
    logicalQueryId: 'fixture-model-load',
    indexGeneration: 'settings-load',
    selectionRevision: model.integration.selectionRevision,
    priority: 'foreground',
  });
}
function policy(home: string) {
  const directory = path.join(home, '.closure');
  mkdirSync(directory, { recursive: true });
  const file = path.join(directory, 'run-budget-plans.json');
  const save = (ceilingTokens: number) =>
    writeFileSync(
      file,
      JSON.stringify({ schema: 1, plans: { 'derived-index': { ceilingTokens } } }),
    );
  save(10000);
  return { save, plans: createFileRunBudgetPlanStore(home, () => {}) };
}
function currentSource(owner: GlobalMaterialOwnerRuntime, id: string): SourceRef {
  const observed = observeSourceLive(owner.binding.canonicalMaterialsRoot, {
    work: { namespace: 'global' },
    domain: 'material',
    sourceId: id,
  });
  if (!observed.ok) throw new Error('native-derived-fixture-source-unavailable');
  return observed.observation.ref;
}
async function ordinary() {
  const f = await library();
  bindGlobalMaterialOwner(f.owner);
  const sourcePath = path.join(f.roots.materialsRoot, 'ordinary.txt');
  writeFileSync(sourcePath, 'A real registered ordinary global source.');
  const result = await ingestMaterial(
    { scope: 'global', projectId: null, materialsRoot: f.roots.materialsRoot },
    'ordinary.txt',
  );
  if (!result.ok) throw new Error('native-derived-fixture-ingest');
  upsertMaterialRow(result.material);
  const model = localModel(f);
  await warmModel(model);
  installVectorIntegration(model.integration);
  const plan = policy(f.home),
    frame = mainFrame();
  const input: GlobalMaterialDerivedIndexInput = {
    capture: f.owner.captureAuthorizationForMainFrame(frame.event),
    sources: [{ source: currentSource(f.owner, result.material.materialId) }],
    modelOwner: model.integration,
    plans: plan.plans,
    runPlan: { planId: 'derived-index' },
  };
  return { ...f, model, plan, frame, input, sourcePath, material: result.material };
}
async function releaseAction(action: GlobalMaterialDerivedIndexAction) {
  const owned = actions.find((value) => value.action === action);
  // An unadopted raw target is the caller's cleanup responsibility. A rejected
  // disposal keeps this slot and action outstanding; it cannot report closure.
  if (owned?.raw && !owned.bound) await disposeUnboundTarget(owned);
  // Once bound, native close joins cleanup; keep both caller handles until the
  // real owner closes as well, including a rejected resource cleanup attempt.
  const closing = action.close();
  if (owned) owned.closing = closing;
  return closing;
}
async function admit(f: {
  owner: GlobalMaterialOwnerRuntime;
  input: GlobalMaterialDerivedIndexInput;
}) {
  const action = await f.owner.admitGlobalMaterialDerivedIndex(f.input);
  actions.push({ action });
  return action;
}
function actionOwnership(action: GlobalMaterialDerivedIndexAction): FixtureActionOwnership {
  const owned = actions.find((value) => value.action === action);
  if (!owned) throw new Error('fixture-action-not-owned');
  return owned;
}
async function disposeUnboundTarget(owned: FixtureActionOwnership) {
  if (!owned.raw || owned.bound) throw new Error('fixture-unbound-target-required');
  await owned.raw.dispose();
  delete owned.raw; // Never clear the only handle after rejected cleanup.
}
async function prepareBoundTarget(
  owned: FixtureActionOwnership,
  owner: VectorIntegrationOwner,
  globalMaterials: NonNullable<VectorGenerationAdmission['globalMaterials']>,
) {
  const { action } = owned;
  try {
    await action.execute(async () => {
      owned.raw = prepareTargetVectorGeneration(owner, {
        projectIds: [],
        craftDocumentIds: [],
        craftCardIds: [],
        globalMaterials,
        maxSnapshotBytes: 16 * 1024 * 1024,
        maxPayloads: 8,
      });
      try {
        owned.bound = action.bindTarget(owned.raw);
      } catch (error) {
        try {
          await disposeUnboundTarget(owned);
        } catch (cleanup) {
          throw new AggregateError([error, cleanup], 'fixture-target-adoption-cleanup-failed', {
            cause: cleanup,
          });
        }
        throw error;
      }
    });
    if (!owned.bound) throw new Error('fixture-target-not-bound');
    return owned.bound;
  } catch (error) {
    if (owned.bound)
      try {
        await owned.bound.dispose();
      } catch (cleanup) {
        throw new AggregateError([error, cleanup], 'fixture-target-cancellation-cleanup-failed', {
          cause: cleanup,
        });
      }
    throw error;
  }
}
function metadata(selectionRevision: string, requestId = 'actual-dispatch-' + Math.random()) {
  return {
    requestId,
    logicalQueryId: 'actual-query:' + requestId,
    indexGeneration: 'producer-created-generation:' + requestId,
    selectionRevision,
    priority: 'background' as const,
  };
}
function nativeAction(
  f: Pick<Awaited<ReturnType<typeof library>>, 'runtime'>,
  action: GlobalMaterialDerivedIndexAction,
) {
  return f.runtime.adapter.transactionSync((tx) => {
    const row = tx.getSync<{ record: string }>(
      "SELECT record FROM entries WHERE conversation_id=? AND json_extract(record,'$.kind')='closure.global-material-derived-index'",
      Number(action.conversationId),
    );
    const binding = tx.getSync<{ binding_json: string }>(
      'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
      action.conversationId,
      action.requestId,
    );
    if (!row || !binding) throw new Error('actual-native-derived-write-missing');
    return { entry: JSON.parse(row.record), binding: JSON.parse(binding.binding_json) };
  });
}
it('GDI01 ordinary source commits actual native original policy and selected model then late-binds the actual dispatch identity', async () => {
  const f = await ordinary(),
    action = await admit(f);
  try {
    const fact = nativeAction(f, action);
    expect(fact.entry.data.packet.original).toMatchObject({
      kind: 'native-global-material-derived-index-original',
      requestId: action.requestId,
      scope: f.owner.binding.scope,
      runPlan: { planId: 'derived-index', ceilingTokens: 10000 },
    });
    expect(fact.entry.data.packet.original.sources[0].source).toEqual(f.input.sources[0].source);
    expect(fact.entry.data.packet.original.sources[0]).not.toHaveProperty('parsed');
    expect(fact.binding.runBudget).toMatchObject({
      source: 'ordinary-run-plan',
      sourceRef: 'derived-index',
      ceilingTokens: 10000,
    });
    const request = metadata(f.model.integration.selectionRevision),
      seen: GlobalEmbeddingRequestContext[] = [];
    const result = await action.execute(() =>
      action.run(f.input.sources[0].source, request, async (context) => {
        seen.push(context);
        expect(context).toMatchObject(request);
        expect(context.namespace).toBe(f.owner.binding.scope);
        return f.model.provider.embed(context, [
          { kind: 'document', title: 'ordinary', text: 'Actual qualified source.' },
        ]);
      }),
    );
    expect(result.requestId).toBe(request.requestId);
    expect(result.indexGeneration).toBe(request.indexGeneration);
    expect(result.namespace).toEqual(f.owner.binding.scope);
    expect(result.vectors).toHaveLength(1);
    expect(f.model.session.infer).toHaveBeenCalledOnce();
    expect(() => seen[0].assertCurrent()).toThrow('request-released');
    expect(f.owner.globalLLMSuffix(f.input.capture)).toEqual({
      status: 'refused',
      reason: 'global-llm-plan-unqualified',
    });
  } finally {
    await releaseAction(action);
  }
  await expect(
    action.run(
      f.input.sources[0].source,
      metadata(f.model.integration.selectionRevision),
      async () => {},
    ),
  ).rejects.toThrow('action-released');
});

it('GDI02 parsed native admission qualifies the exact real publication and routes the existing v2 registration writer without creating another factory', async () => {
  const f = await retainedGlobal(['Retained artifact native action source.']);
  await service.runDocumentParseAction(f.action, mainFrame().event);
  const model = localModel(f),
    plan = policy(f.home),
    frame = mainFrame();
  await warmModel(model);
  const target = { namespace: f.owner.binding.scope, sourceId: f.job.sourceId, jobId: f.job.jobId };
  const input: GlobalMaterialDerivedIndexInput = {
    capture: f.owner.captureAuthorizationForMainFrame(frame.event),
    sources: [{ source: currentSource(f.owner, f.job.sourceId), documentParse: target }],
    modelOwner: model.integration,
    plans: plan.plans,
    runPlan: { planId: 'derived-index' },
  };
  await expect(
    f.owner.admitGlobalMaterialDerivedIndex({
      ...input,
      modelOwner: publishedVectorIntegrationOwner()!,
    }),
  ).rejects.toThrow('local-model-plan-required');
  const action = await admit({ owner: f.owner, input });
  try {
    const fact = nativeAction(f, action),
      parsed = fact.entry.data.packet.original.sources[0].parsed;
    const observed = await f.owner.documentParseIndexRead(target);
    expect(parsed.locator).toEqual(target);
    expect(parsed.nativeJob).toEqual(observed.job);
    expect(parsed.completion.originalRequestId).toBe(
      observed.job.publicationIntent!.globalPublicationRequestId,
    );
    await action.run(
      input.sources[0].source,
      metadata(model.integration.selectionRevision),
      (context) =>
        model.provider.embed(context, [
          { kind: 'document', title: 'retained', text: f.artifact.markdown },
        ]),
    );
    const create = vi.spyOn(indexConsumer, 'createDocumentParseIndexConsumer');
    const created = create.mock.calls.length;
    expect(created).toBe(1);
    const write = vi.spyOn(f.registration!, 'indexDocumentParseArtifact');
    await expect(
      action.execute(() =>
        withMaterialResourceAdmission({ scope: 'global' }, () =>
          f.owner.indexDocumentParseArtifact(observed.job, observed.artifact),
        ),
      ),
    ).rejects.toThrow('global-material-qualified-native-embedding-plan-unreleased');
    // The frozen Task8 kernel has no native action producer entry yet. This is
    // the real writer rejection; local action permission is not numeric completion.
    expect(write).toHaveBeenCalledExactlyOnceWith(observed.job, observed.artifact);
    expect(create).toHaveBeenCalledTimes(created);
    expect(f.extraction.withEndpoint).not.toHaveBeenCalled();
  } finally {
    await releaseAction(action);
    await model.runtime.unload();
  }
});

it.each([
  'foreign-namespace',
  'foreign-owner',
  'stale-proof',
  'delete-pending',
  'replaced-bytes',
] as const)('GDI03 %s refuses source admission before the native derived write', async (kind) => {
  const f = await ordinary();
  const source = structuredClone(f.input.sources[0].source);
  if (kind === 'foreign-namespace')
    source.work = { namespace: 'project', workId: 'other', registryId: 'other' };
  if (kind === 'foreign-owner')
    source.globalMaterialOwner = {
      ...f.owner.binding,
      scope: { ...f.owner.binding.scope, libraryId: 'other-library' },
    };
  if (kind === 'stale-proof') source.contentHash = 'sha256:' + '0'.repeat(64);
  if (kind === 'delete-pending')
    getDb()
      .prepare("UPDATE closure_material SET status='delete-pending' WHERE material_id=?")
      .run(f.material.materialId);
  if (kind === 'replaced-bytes')
    writeFileSync(f.sourcePath, 'Replacement raw bytes without registered import.');
  await expect(
    f.owner.admitGlobalMaterialDerivedIndex({ ...f.input, sources: [{ source }] }),
  ).rejects.toThrow(/source-/);
  expect(
    f.runtime.adapter.transactionSync(
      (tx) =>
        tx.getSync<{ count: number }>(
          "SELECT count(*) AS count FROM entries WHERE json_extract(record,'$.kind')='closure.global-material-derived-index'",
        )!.count,
    ),
  ).toBe(0);
});

it('GDI04 explicit missing policy refuses and policy or actual model generation changes revoke the local action', async () => {
  const f = await ordinary();
  await expect(
    f.owner.admitGlobalMaterialDerivedIndex({ ...f.input, runPlan: { planId: 'missing' } }),
  ).rejects.toThrow('plan-unresolvable');
  const action = await admit(f);
  f.plan.save(20000);
  expect(() => action.assertCurrent()).toThrow('model-plan-changed');
  await releaseAction(action);
  f.plan.save(10000);
  const next = await admit(f);
  await f.model.runtime.select({ ...f.model.selection, selectionRevision: 'changed-selection' });
  expect(() => next.assertCurrent()).toThrow(/selection/);
  await releaseAction(next);
});

it('GDI05 per-call identity is exact and source selection cancellation and escaped context cannot forge another dispatch', async () => {
  const f = await ordinary(),
    action = await admit(f);
  try {
    const request = metadata(f.model.integration.selectionRevision);
    for (const wrong of [
      { ...request, requestId: '' },
      { ...request, logicalQueryId: '' },
      { ...request, indexGeneration: '' },
      { ...request, selectionRevision: 'other-selection' },
    ]) {
      await expect(action.run(f.input.sources[0].source, wrong, async () => {})).rejects.toThrow(
        'request-mismatch',
      );
    }
    await expect(
      action.run({ ...f.input.sources[0].source, sourceId: 'different' }, request, async () => {}),
    ).rejects.toThrow('source-not-admitted');
    const controller = new AbortController();
    controller.abort(new Error('dispatch-only-cancel'));
    await expect(
      action.run(
        f.input.sources[0].source,
        { ...request, signal: controller.signal },
        async () => {},
      ),
    ).rejects.toThrow('dispatch-only-cancel');
    action.assertCurrent();
    let escaped!: GlobalEmbeddingRequestContext;
    await action.run(f.input.sources[0].source, request, async (context) => {
      escaped = context;
      request.indexGeneration = 'mutated-caller';
      expect(context.indexGeneration).not.toBe(request.indexGeneration);
    });
    expect(() => escaped.assertCurrent()).toThrow('request-released');
    expect(f.model.session.infer).not.toHaveBeenCalled();
  } finally {
    await releaseAction(action);
  }
});

it('GDI06 cancellation revokes new work but joins the genuinely entered action until actual callback cleanup settles', async () => {
  const f = await ordinary(),
    controller = new AbortController();
  const action = await admit({ owner: f.owner, input: { ...f.input, signal: controller.signal } });
  const entered = gate(),
    cleanup = gate();
  let settled = false;
  const work = action.execute(async () => {
    entered.release();
    await cleanup.promise;
  });
  const rejected = expect(work).rejects.toThrow(/author-cancel|action-released/);
  await entered.promise;
  controller.abort(new Error('author-cancel'));
  const closing = expect(
    releaseAction(action).finally(() => {
      settled = true;
    }),
  ).rejects.toThrow(/author-cancel|action-released/);
  await Promise.resolve();
  expect(settled).toBe(false);
  expect(() => action.assertCurrent()).toThrow();
  cleanup.release();
  await rejected;
  await closing;
});

it('GDI07 maintenance close joins the live native action and refuses admission reuse after the actual owner closes', async () => {
  const f = await ordinary(),
    action = await admit(f),
    entered = gate(),
    cleanup = gate();
  const nativeClose = vi.spyOn(f.runtime, 'close');
  const work = action.execute(async () => {
    entered.release();
    await cleanup.promise;
  });
  const rejected = expect(work).rejects.toThrow(/sealed|released/);
  await entered.promise;
  const closing = f.owner.closeForMaintenance();
  expect(nativeClose).not.toHaveBeenCalled();
  cleanup.release();
  await rejected;
  await expect(releaseAction(action)).rejects.toThrow(/sealed|released/);
  await closing;
  expect(nativeClose).toHaveBeenCalledOnce();
  await expect(f.owner.admitGlobalMaterialDerivedIndex(f.input)).rejects.toThrow(/sealed/);
});

it('GDI08 actual durable unknown effects with no model attempt block the native action and invalidate an existing one', async () => {
  const f = await ordinary(),
    action = await admit(f);
  unknownOccurrence(f.owner.dbPath);
  expect(f.owner.durableUnknownReceipts()).toMatchObject({ attempts: 0, occurrences: 1 });
  expect(() => action.assertCurrent()).toThrow('reconciliation-required');
  await releaseAction(action);
  await expect(f.owner.admitGlobalMaterialDerivedIndex(f.input)).rejects.toThrow(
    'reconciliation-required',
  );
});

it('GDI09 inventory is readonly and its complete empty-to-new membership witness cannot be reused', async () => {
  const f = await library(false);
  bindGlobalMaterialOwner(f.owner);
  const install = vi.spyOn(service, 'registerDocumentParseNativeOwner'),
    open = vi.spyOn(factory, 'openClosurePiDurableRuntime');
  const inventory = await f.owner.readDerivedIndexInventory();
  expect(inventory.materials).toEqual([]);
  expect(inventory.retainedJobs).toEqual([]);
  inventory.assertCurrent();
  writeFileSync(path.join(f.roots.materialsRoot, 'added.txt'), 'An actual new registered source.');
  const added = await ingestMaterial(
    { scope: 'global', projectId: null, materialsRoot: f.roots.materialsRoot },
    'added.txt',
  );
  if (!added.ok) throw new Error('inventory-fixture-ingest');
  upsertMaterialRow(added.material);
  expect(() => inventory.assertCurrent()).toThrow('inventory-changed');
  expect((await f.owner.readDerivedIndexInventory()).materials[0].source).toEqual(
    currentSource(f.owner, added.material.materialId),
  );
  expect(install).not.toHaveBeenCalled();
  expect(open).not.toHaveBeenCalled();
});

it('GDI10 exact native cancellation and owner replacement revoke old actions without redirecting the registration router', async () => {
  const f = await ordinary(),
    action = await admit(f);
  await f.runtime.authority.cancelAuthorityQueued('conversation', action.conversationId);
  expect(() => action.assertCurrent()).toThrow('native-action-changed');
  await releaseAction(action);
  const savedRead = f.owner.documentParseIndexRead,
    savedWrite = f.owner.indexDocumentParseArtifact;
  await f.owner.closeForMaintenance();
  const replacement = await service.withDocumentParseNativeOwnerOpening(async () => {
    const owner = await openGlobalMaterialOwner(f.owner.binding, { roots: f.roots });
    opened.push(owner);
    await owner.registerDocumentParser();
    return owner;
  });
  expect(replacement).not.toBe(f.owner);
  await expect(savedRead(locator(replacement))).rejects.toThrow(/sealed/);
  const invalid = observation(replacement);
  await expect(savedWrite(invalid.job, invalid.artifact)).rejects.toThrow(/accepted|sealed/);
  await expect(replacement.documentParseIndexRead(locator(replacement))).rejects.toThrow(
    'native-documents-unavailable',
  );
});

it('GDI11 retained inventory names actual committed jobs and rejects a nonmember parsed locator without a native grant', async () => {
  const f = await retainedGlobal(['Actual retained job inventory.']);
  await service.runDocumentParseAction(f.action, mainFrame().event);
  const inventory = await f.owner.readDerivedIndexInventory(),
    native = await f.store.read(f.job.jobId);
  expect(inventory.retainedJobs).toEqual([native]);
  expect(inventory.materials[0].source).toEqual(currentSource(f.owner, f.job.sourceId));
  inventory.assertCurrent();
  const model = localModel(f);
  await warmModel(model);
  const plan = policy(f.home);
  try {
    await expect(
      f.owner.admitGlobalMaterialDerivedIndex({
        capture: f.owner.captureAuthorizationForMainFrame(mainFrame().event),
        sources: [
          {
            source: inventory.materials[0].source!,
            documentParse: {
              namespace: f.owner.binding.scope,
              sourceId: f.job.sourceId,
              jobId: 'not-a-retained-job',
            },
          },
        ],
        modelOwner: model.integration,
        plans: plan.plans,
        runPlan: { planId: 'derived-index' },
      }),
    ).rejects.toThrow('native-documents-unavailable');
    await service.runDocumentParseAction(f.action, mainFrame().event);
    expect(() => inventory.assertCurrent()).toThrow('inventory-changed');
  } finally {
    await model.runtime.unload();
  }
});

it('GDI12 actual zero-output COW target holds native authority through ready later activation old physical cleanup and final readback', async () => {
  const f = await ordinary();
  // Honest zero-output source, not a numeric-completion fixture. The original
  // exists and the actual current manually edited derivative is whitespace.
  writeFileSync(path.join(f.roots.materialsRoot, derivedRelPathFor('ordinary.txt')), ' \n');
  const candidate = localModel(f, f.model.integration.resources);
  await warmModel(candidate);
  const input = {
    ...f.input,
    modelOwner: candidate.integration,
    sources: [{ source: currentSource(f.owner, f.material.materialId) }],
  };
  const action = await admit({ owner: f.owner, input });
  const entered = gate(),
    cleanup = gate();
  vi.spyOn(f.model.session, 'dispose').mockImplementation(async () => {
    entered.release();
    await cleanup.promise;
  });
  try {
    const target = await prepareBoundTarget(
      actionOwnership(action),
      candidate.integration,
      input.sources,
    );
    expect(await target.ready).toMatchObject({
      state: 'qualified',
      originalUnits: 1,
      readbackPayloads: 0,
    });
    action.assertCurrent();
    const activation = target.activate();
    await entered.promise;
    action.assertCurrent();
    expect(
      f.runtime.adapter.transactionSync((tx) =>
        tx.getSync<{ cancelled: number }>(
          'SELECT cancelled FROM closure_pi_authority WHERE scope_id=?',
          action.conversationId,
        ),
      )!.cancelled,
    ).toBe(0);
    cleanup.release();
    expect(await activation).toMatchObject({ state: 'active', activationCommitted: true });
    await action.execute(async () => {
      expect(getMaterialRow(f.material.materialId)!.chunkSpans).toEqual([]);
      (await f.owner.readDerivedIndexInventory()).assertCurrent();
    });
    action.assertCurrent();
  } finally {
    cleanup.release();
    await releaseAction(action);
  }
  expect(() => action.assertCurrent()).toThrow('action-released');
});

it('GDI13 actual COW disposal revokes native authority before waiting for physical target cleanup and releases only after it settles', async () => {
  const f = await ordinary();
  writeFileSync(path.join(f.roots.materialsRoot, derivedRelPathFor('ordinary.txt')), ' \n');
  const candidate = localModel(f, f.model.integration.resources);
  await warmModel(candidate);
  const input = {
    ...f.input,
    modelOwner: candidate.integration,
    sources: [{ source: currentSource(f.owner, f.material.materialId) }],
  };
  const action = await admit({ owner: f.owner, input }),
    entered = gate(),
    cleanup = gate();
  const target = await prepareBoundTarget(
    actionOwnership(action),
    candidate.integration,
    input.sources,
  );
  await target.ready;
  vi.spyOn(candidate.session, 'dispose').mockImplementation(async () => {
    entered.release();
    await cleanup.promise;
  });
  let settled = false;
  const closing = releaseAction(action).then(() => {
    settled = true;
  });
  try {
    await entered.promise;
    expect(settled).toBe(false);
    expect(
      f.runtime.adapter.transactionSync((tx) =>
        tx.getSync<{ cancelled: number }>(
          'SELECT cancelled FROM closure_pi_authority WHERE scope_id=?',
          action.conversationId,
        ),
      )!.cancelled,
    ).toBe(1);
    expect(() => action.assertCurrent()).toThrow('action-released');
  } finally {
    cleanup.release();
    await closing;
  }
  expect(target.receipt.activationCommitted).toBe(false);
});

it.each(['raw', 'derived', 'delete-pending'] as const)(
  'GDI14 %s change during real controlled inference invalidates its native result before delivery',
  async (kind) => {
    const f = await ordinary(),
      action = await admit(f),
      entered = gate(),
      inference = gate();
    vi.spyOn(f.model.session, 'infer').mockImplementation(async (inputs) => {
      entered.release();
      await inference.promise;
      return inputs.map(() => Array.from({ length: 768 }, (_, index) => (index === 0 ? 1 : 0)));
    });
    const work = action.run(
      f.input.sources[0].source,
      metadata(f.model.integration.selectionRevision),
      (context) =>
        f.model.provider.embed(context, [
          {
            kind: 'document',
            title: 'source',
            text: 'Actual native source consumed before mutation.',
          },
        ]),
    );
    const rejected = expect(work).rejects.toThrow(/source|inventory/);
    try {
      await entered.promise;
      if (kind === 'raw') writeFileSync(f.sourcePath, 'Changed real raw original.');
      if (kind === 'derived')
        writeFileSync(
          path.join(f.roots.materialsRoot, derivedRelPathFor('ordinary.txt')),
          'Changed real derived text.',
        );
      if (kind === 'delete-pending')
        getDb()
          .prepare("UPDATE closure_material SET status='delete-pending' WHERE material_id=?")
          .run(f.material.materialId);
      inference.release();
      await rejected;
    } finally {
      inference.release();
      await releaseAction(action);
    }
  },
);

it.each(['source', 'selection', 'cancel'] as const)(
  'GDI15 %s invalidation after actual COW ready refuses later activation and drains the same target',
  async (kind) => {
    const f = await ordinary();
    writeFileSync(path.join(f.roots.materialsRoot, derivedRelPathFor('ordinary.txt')), ' \n');
    const candidate = localModel(f, f.model.integration.resources);
    await warmModel(candidate);
    const controller = new AbortController();
    const input = {
      ...f.input,
      signal: controller.signal,
      modelOwner: candidate.integration,
      sources: [{ source: currentSource(f.owner, f.material.materialId) }],
    };
    const action = await admit({ owner: f.owner, input });
    const target = await prepareBoundTarget(
      actionOwnership(action),
      candidate.integration,
      input.sources,
    );
    await target.ready;
    try {
      if (kind === 'source')
        writeFileSync(f.sourcePath, 'Changed after private generation readiness.');
      if (kind === 'selection')
        await candidate.runtime.select({
          ...candidate.selection,
          selectionRevision: 'different-target-selection',
        });
      if (kind === 'cancel') controller.abort(new Error('cancel-ready-target'));
      await expect(target.activate()).rejects.toThrow();
      expect(target.receipt.activationCommitted).toBe(false);
    } finally {
      await releaseAction(action);
    }
  },
);

it('GDI16 a stale result after actual COW commit still joins completed physical cleanup and can close its native action', async () => {
  const f = await ordinary();
  writeFileSync(path.join(f.roots.materialsRoot, derivedRelPathFor('ordinary.txt')), ' \n');
  const candidate = localModel(f, f.model.integration.resources);
  await warmModel(candidate);
  const input = {
    ...f.input,
    modelOwner: candidate.integration,
    sources: [{ source: currentSource(f.owner, f.material.materialId) }],
  };
  const action = await admit({ owner: f.owner, input }),
    entered = gate(),
    cleanup = gate();
  vi.spyOn(f.model.session, 'dispose').mockImplementation(async () => {
    entered.release();
    await cleanup.promise;
  });
  const target = await prepareBoundTarget(
    actionOwnership(action),
    candidate.integration,
    input.sources,
  );
  await target.ready;
  const activation = target.activate(),
    rejected = expect(activation).rejects.toThrow(/source|inventory/);
  try {
    await entered.promise;
    expect(target.receipt.activationCommitted).toBe(true);
    writeFileSync(
      f.sourcePath,
      'Changed after SQL publication while actual old cleanup was pending.',
    );
    cleanup.release();
    await rejected;
  } finally {
    cleanup.release();
    await releaseAction(action);
  }
  expect(target.receipt).toMatchObject({ state: 'active', activationCommitted: true });
  expect(
    f.runtime.adapter.transactionSync((tx) =>
      tx.getSync<{ cancelled: number }>(
        'SELECT cancelled FROM closure_pi_authority WHERE scope_id=?',
        action.conversationId,
      ),
    )!.cancelled,
  ).toBe(1);
});

it('GDI17 cancelled real provider waiter cannot release the native hold before its physical inference settles', async () => {
  const f = await ordinary(),
    controller = new AbortController();
  const action = await admit({ owner: f.owner, input: { ...f.input, signal: controller.signal } });
  const entered = gate(),
    physicalExit = gate();
  vi.spyOn(f.model.session, 'infer').mockImplementation(async (inputs) => {
    entered.release();
    await physicalExit.promise;
    return inputs.map(() => Array.from({ length: 768 }, (_, index) => (index === 0 ? 1 : 0)));
  });
  const work = action.run(
    f.input.sources[0].source,
    metadata(f.model.integration.selectionRevision),
    (context) =>
      f.model.provider.embed(context, [
        { kind: 'document', title: 'physical', text: 'Actual controlled physical inference.' },
      ]),
  );
  const rejected = expect(work).rejects.toThrow(/physical-waiter-cancel|action-released/);
  await entered.promise;
  controller.abort(new Error('physical-waiter-cancel'));
  await rejected; // The actual provider waiter has already stopped waiting.
  let settled = false;
  const closing = expect(
    releaseAction(action).finally(() => {
      settled = true;
    }),
  ).rejects.toThrow(/physical-waiter-cancel|action-released/);
  const nativeClose = vi.spyOn(f.runtime, 'close');
  const ownerClose = f.owner.closeForMaintenance();
  try {
    await f.runtime.adapter.transactionSyncQueued((tx) => {
      expect(
        tx.getSync<{ cancelled: number }>(
          'SELECT cancelled FROM closure_pi_authority WHERE scope_id=?',
          action.conversationId,
        )!.cancelled,
      ).toBe(1);
    });
    expect(settled).toBe(false);
    expect(nativeClose).not.toHaveBeenCalled();
  } finally {
    physicalExit.release();
    await closing;
    await ownerClose;
  }
  expect(nativeClose).toHaveBeenCalledOnce();
});

it('GDI18 binding an actual target then closing before awaiting ready observes and joins its original rejected readiness', async () => {
  const f = await ordinary();
  writeFileSync(path.join(f.roots.materialsRoot, derivedRelPathFor('ordinary.txt')), ' \n');
  const candidate = localModel(f, f.model.integration.resources);
  await warmModel(candidate);
  const controller = new AbortController(),
    entered = gate(),
    cleanup = gate();
  const input = {
    ...f.input,
    signal: controller.signal,
    modelOwner: candidate.integration,
    sources: [{ source: currentSource(f.owner, f.material.materialId) }],
  };
  const action = await admit({ owner: f.owner, input });
  vi.spyOn(candidate.session, 'dispose').mockImplementation(async () => {
    entered.release();
    await cleanup.promise;
  });
  let target: TargetVectorGeneration | undefined;
  const ownership = actionOwnership(action);
  const preparing = action
    .execute(async () => {
      const raw = (ownership.raw = prepareTargetVectorGeneration(candidate.integration, {
        projectIds: [],
        craftDocumentIds: [],
        craftCardIds: [],
        globalMaterials: input.sources,
        maxSnapshotBytes: 16 * 1024 * 1024,
        maxPayloads: 8,
      }));
      // Cancel on actual build readiness before the bound wrapper's continuation.
      // Acquisition/adoption still precede this callback's first await.
      void raw.ready.then(
        () => controller.abort(new Error('ready-cancelled')),
        () => undefined,
      );
      try {
        target = ownership.bound = action.bindTarget(raw);
      } catch (error) {
        try {
          await disposeUnboundTarget(ownership);
        } catch (cleanup) {
          throw new AggregateError([error, cleanup], 'fixture-target-adoption-cleanup-failed', {
            cause: cleanup,
          });
        }
        throw error;
      }
    })
    .catch((error) => {
      expect(String(error)).toMatch(/ready-cancelled|action-released/);
    });
  try {
    await entered.promise;
    await new Promise<void>((resolve) => setImmediate(resolve));
  } finally {
    cleanup.release();
    await preparing;
    await releaseAction(action).catch((error) => {
      expect(String(error)).toMatch(/ready-cancelled|action-released/);
    });
  }
  if (!target) throw new Error('fixture-target-not-bound');
  await expect(target.ready).rejects.toThrow(/ready-cancelled|action-released/);
  expect(target.receipt.activationCommitted).toBe(false);
  expect(candidate.session.dispose).toHaveBeenCalledOnce();
});

it.each(['artifact', 'config'] as const)(
  'GDI19 %s changing in the real native authority commit before author write refuses the derived original transaction',
  async (kind) => {
    const f = await retainedGlobal(['Actual parsed publication for commit-time qualification.']);
    await service.runDocumentParseAction(f.action, mainFrame().event);
    const model = localModel(f);
    await warmModel(model);
    const plan = policy(f.home);
    const manifest = path.join(
      path.dirname(f.owner.dbPath),
      'parser-artifacts',
      f.job.jobId,
      'manifest.json',
    );
    const before = readFileSync(manifest);
    const authorities = f.runtime.adapter.transactionSync(
      (tx) => tx.getSync<{ n: number }>('SELECT count(*) AS n FROM closure_pi_authority')!.n,
    );
    let mutated = false;
    // Existing additive native before-commit seam: actual authority is issued,
    // then the next queued native author write must recheck parsed files/config.
    f.runtime.adapter.appendBeforeCommitHook((tx) => {
      if (
        mutated ||
        tx.getSync<{ n: number }>('SELECT count(*) AS n FROM closure_pi_authority')!.n <=
          authorities
      )
        return;
      mutated = true;
      if (kind === 'artifact') writeFileSync(manifest, Buffer.concat([before, Buffer.from('\n')]));
      else {
        const view = readDocParserV2View();
        const write = prepareDocParserConfigWrite({
          v2: {
            version: 2,
            expectedRevision: view.revision,
            mode: view.mode,
            local: { ...view.local, ocrMode: view.local.ocrMode === 'auto' ? 'ocr' : 'auto' },
            online: view.online,
          },
        });
        try {
          write.commit();
        } finally {
          write.release();
        }
      }
    });
    try {
      await expect(
        f.owner.admitGlobalMaterialDerivedIndex({
          capture: f.owner.captureAuthorizationForMainFrame(mainFrame().event),
          sources: [
            {
              source: currentSource(f.owner, f.job.sourceId),
              documentParse: {
                namespace: f.owner.binding.scope,
                sourceId: f.job.sourceId,
                jobId: f.job.jobId,
              },
            },
          ],
          modelOwner: model.integration,
          plans: plan.plans,
          runPlan: { planId: 'derived-index' },
        }),
      ).rejects.toThrow(/artifact-corrupt|configuration changed/);
      expect(mutated).toBe(true);
      expect(
        f.runtime.adapter.transactionSync((tx) =>
          tx.getSync<{ n: number }>(
            "SELECT count(*) AS n FROM entries WHERE json_extract(record,'$.kind')='closure.global-material-derived-index'",
          ),
        ),
      ).toEqual({ n: 0 });
    } finally {
      if (kind === 'artifact') writeFileSync(manifest, before);
      await model.runtime.unload();
    }
  },
);

it.each(['cancel-after-bind', 'bind-source-refusal'] as const)(
  'GDI20 %s preserves actual target ownership before execute post-await refusal and joins cleanup',
  async (kind) => {
    const f = await ordinary();
    writeFileSync(path.join(f.roots.materialsRoot, derivedRelPathFor('ordinary.txt')), ' \n');
    const candidate = localModel(f, f.model.integration.resources);
    await warmModel(candidate);
    const controller = new AbortController();
    const input = {
      ...f.input,
      signal: controller.signal,
      modelOwner: candidate.integration,
      sources: [{ source: currentSource(f.owner, f.material.materialId) }],
    };
    const action = await admit({ owner: f.owner, input });
    let owned: TargetVectorGeneration | undefined, raw: TargetVectorGeneration | undefined;
    const ownership = actionOwnership(action);
    const prepare = action.execute(async () => {
      raw = ownership.raw = prepareTargetVectorGeneration(candidate.integration, {
        projectIds: [],
        craftDocumentIds: [],
        craftCardIds: [],
        globalMaterials: input.sources,
        maxSnapshotBytes: 16 * 1024 * 1024,
        maxPayloads: 8,
      });
      if (kind === 'bind-source-refusal')
        writeFileSync(f.sourcePath, 'Changed after actual private target acquisition.');
      try {
        owned = ownership.bound = action.bindTarget(raw);
      } catch (error) {
        try {
          await disposeUnboundTarget(ownership);
        } catch (cleanup) {
          throw new AggregateError([error, cleanup], 'fixture-target-adoption-cleanup-failed', {
            cause: cleanup,
          });
        }
        throw error;
      }
      if (kind === 'cancel-after-bind') controller.abort(new Error('cancel-acquired-target'));
    });
    try {
      await expect(prepare).rejects.toThrow(
        /cancel-acquired-target|action-released|source|inventory/,
      );
      expect(raw).toBeDefined();
      expect(Boolean(owned)).toBe(kind === 'cancel-after-bind');
    } finally {
      if (owned) await owned.dispose();
      await releaseAction(action).catch((error) => {
        expect(String(error)).toMatch(/cancel-acquired-target|action-released/);
      });
    }
    expect(candidate.session.dispose).toHaveBeenCalledOnce();
    expect(raw!.receipt.activationCommitted).toBe(false);
  },
);

it('GDI21 an actually published target refuses new binding without disposing App ownership or holding the new action', async () => {
  const f = await ordinary();
  writeFileSync(path.join(f.roots.materialsRoot, derivedRelPathFor('ordinary.txt')), ' \n');
  const candidate = localModel(f, f.model.integration.resources);
  await warmModel(candidate);
  const input = {
    ...f.input,
    modelOwner: candidate.integration,
    sources: [{ source: currentSource(f.owner, f.material.materialId) }],
  };
  const first = await admit({ owner: f.owner, input });
  const target = await prepareBoundTarget(
    actionOwnership(first),
    candidate.integration,
    input.sources,
  );
  await target.ready;
  await target.activate();
  await releaseAction(first);
  expect(target.receipt.activationCommitted).toBe(true);
  expect(publishedVectorIntegrationOwner()).toBe(candidate.integration);
  const second = await admit({ owner: f.owner, input });
  expect(() => second.bindTarget(target)).toThrow('target-mismatch');
  await releaseAction(second);
  expect(publishedVectorIntegrationOwner()).toBe(candidate.integration);
  expect(candidate.session.dispose).not.toHaveBeenCalled();
  expect(target.receipt).toMatchObject({ state: 'active', activationCommitted: true });
});

it('GDI22 failed native admission revocation retains both errors and the same owner until explicit reconciliation joins close', async () => {
  const f = await ordinary();
  let broken = false,
    allowRevoke = false;
  f.runtime.adapter.appendBeforeCommitHook((tx) => {
    const entry = tx.getSync<{ record: string }>(
      "SELECT record FROM entries WHERE json_extract(record,'$.kind')='closure.global-material-derived-index' LIMIT 1",
    );
    if (!entry) return;
    if (!broken) {
      broken = true;
      f.frame.destroy();
    }
    const id = String(JSON.parse(entry.record).conversationId);
    if (
      !allowRevoke &&
      tx.getSync<{ cancelled: number }>(
        "SELECT cancelled FROM closure_pi_authority WHERE scope='conversation' AND scope_id=?",
        id,
      )?.cancelled === 1
    )
      throw new Error('actual-cancel-commit-fault');
  });
  let failed: GlobalMaterialDerivedIndexAdmissionError | undefined;
  try {
    await f.owner.admitGlobalMaterialDerivedIndex(f.input);
    throw new Error('fixture-admission-should-refuse');
  } catch (error) {
    if (!(error instanceof GlobalMaterialDerivedIndexAdmissionError)) throw error;
    failed = error;
  }
  if (!failed) throw new Error('fixture-native-revocation-error-missing');
  let closing: Promise<unknown> | undefined;
  try {
    expect(failed.errors.map(String)).toEqual([
      expect.stringContaining('untrusted-frame'),
      expect.stringContaining('actual-cancel-commit-fault'),
    ]);
    expect(
      f.runtime.adapter.transactionSync((tx) =>
        tx.getSync<{ cancelled: number }>(
          'SELECT cancelled FROM closure_pi_authority WHERE scope_id=?',
          failed.conversationId,
        ),
      )!.cancelled,
    ).toBe(0);
    await expect(failed.reconcile()).rejects.toBeInstanceOf(
      GlobalMaterialDerivedIndexAdmissionError,
    );
    const close = vi.spyOn(f.runtime, 'close');
    let closed = false;
    closing = f.owner.closeForMaintenance().then((value) => {
      closed = true;
      return value;
    });
    await f.runtime.adapter.transactionSyncQueued(() => {
      expect(closed).toBe(false);
      expect(close).not.toHaveBeenCalled();
    });
    allowRevoke = true;
    await failed.reconcile();
    await closing;
    expect(close).toHaveBeenCalledOnce();
    await failed.reconcile();
  } finally {
    allowRevoke = true;
    await failed.reconcile();
    await closing;
  }
});

async function parsedAdmissionFixture() {
  const f = await retainedGlobal([
    'Actual retained publication selection for native derived admission.',
  ]);
  await service.runDocumentParseAction(f.action, mainFrame().event);
  const model = localModel(f);
  await warmModel(model);
  const plan = policy(f.home),
    target = { namespace: f.owner.binding.scope, sourceId: f.job.sourceId, jobId: f.job.jobId };
  const input: GlobalMaterialDerivedIndexInput = {
    capture: f.owner.captureAuthorizationForMainFrame(mainFrame().event),
    sources: [{ source: currentSource(f.owner, f.job.sourceId), documentParse: target }],
    modelOwner: model.integration,
    plans: plan.plans,
    runPlan: { planId: 'derived-index' },
  };
  const originals = f.owner.readRetainedParserOriginals('retained.pdf');
  expect(originals).toHaveLength(1);
  return { ...f, model, input, locator: target, original: originals[0]! };
}
async function changePublicationLink(
  f: Awaited<ReturnType<typeof parsedAdmissionFixture>>,
  requestId: string | undefined,
) {
  const stored = structuredClone(await f.store.read(f.job.jobId));
  if (!stored?.publicationIntent) throw new Error('fixture-publication-intent-required');
  const version = stored.version;
  if (requestId === undefined) delete stored.publicationIntent.globalPublicationRequestId;
  else stored.publicationIntent.globalPublicationRequestId = requestId;
  ++stored.version;
  await f.store.write(stored, version, () => f.owner.captureReadWitness().assertCurrent());
}
async function admitDuplicatePublication(f: Awaited<ReturnType<typeof parsedAdmissionFixture>>) {
  // Reuse the real already-recorded publication preimage/afterimage. The new
  // original, authority, writer entry and completion are all actual native APIs.
  const original = f.owner.captureParserOriginal({
    sourcePath: f.original.sourcePath,
    registeredMaterialRevision: f.original.registeredMaterialRevision,
    rawSourceWitness: f.original.rawSourceWitness,
    derivedContentProof: f.original.derivedContentProof,
    publication: f.original.publication,
  });
  const observed = readGlobalMaterialPublication(
    f.job.sourceId,
    path.join(f.roots.materialsRoot, derivedRelPathFor('retained.pdf')),
    f.roots.materialsRoot,
  );
  const current = () => {
    f.owner.captureReadWitness().assertCurrent();
    assertPublicationObserved(original, observed, f.roots.materialsRoot);
  };
  const capture = f.owner.captureAuthorizationForMainFrame(mainFrame().event);
  await f.owner.runParserIntake(capture, async () => {
    await f.owner.parserSourceAdmission(capture, original, current);
    await f.owner.completeParserPublication(original, observed, current);
  });
  expect(f.owner.readParserPublicationCompletion(original)?.originalRequestId).toBe(
    original.locator.requestId,
  );
  return original;
}

it.each(['exact-rid', 'legacy-no-rid'] as const)(
  'GDI23 %s uses the actual reader-selected publication scalar for real same-owner native admission without changing the job',
  async (kind) => {
    const f = await parsedAdmissionFixture();
    try {
      if (kind === 'legacy-no-rid') await changePublicationLink(f, undefined);
      const before = await f.store.read(f.job.jobId),
        observed = await f.owner.documentParseIndexRead(f.locator);
      observed.assertCurrent();
      expect(observed.globalPublicationRequestId).toBe(f.original.locator.requestId);
      const action = await admit(f);
      try {
        const parsed = nativeAction(f, action).entry.data.packet.original.sources[0].parsed;
        expect(parsed.original).toEqual(f.original);
        expect(parsed.completion.originalRequestId).toBe(observed.globalPublicationRequestId);
        expect(parsed.nativeJob).toEqual(before);
        await action.run(
          f.input.sources[0].source,
          metadata(f.model.integration.selectionRevision),
          (context) =>
            f.model.provider.embed(context, [
              { kind: 'document', title: 'qualified', text: f.artifact.markdown },
            ]),
        );
        expect(f.model.session.infer).toHaveBeenCalledOnce();
        expect(await f.store.read(f.job.jobId)).toEqual(before);
        if (kind === 'legacy-no-rid')
          expect(before!.publicationIntent).not.toHaveProperty('globalPublicationRequestId');
        observed.assertCurrent();
      } finally {
        await releaseAction(action);
      }
    } finally {
      await f.model.runtime.unload();
    }
  },
);

it('GDI24 a persisted wrong modern RID rejects actual reader and native admission without legacy fallback', async () => {
  const f = await parsedAdmissionFixture();
  try {
    await changePublicationLink(f, 'wrong-publication-request');
    await expect(f.owner.documentParseIndexRead(f.locator)).rejects.toThrow(
      'global-publication-request-mismatch',
    );
    await expect(f.owner.admitGlobalMaterialDerivedIndex(f.input)).rejects.toThrow(
      'global-publication-request-mismatch',
    );
    expect(
      f.runtime.adapter.transactionSync((tx) =>
        tx.getSync<{ n: number }>(
          "SELECT count(*) AS n FROM entries WHERE json_extract(record,'$.kind')='closure.global-material-derived-index'",
        ),
      ),
    ).toEqual({ n: 0 });
    expect(f.model.session.infer).not.toHaveBeenCalled();
  } finally {
    await f.model.runtime.unload();
  }
});

it.each(['before-admission', 'after-observation'] as const)(
  'GDI25 %s rejects genuine native duplicate-publication ambiguity and invalidates the previously selected observation',
  async (when) => {
    const f = await parsedAdmissionFixture();
    let action: GlobalMaterialDerivedIndexAction | undefined;
    try {
      await changePublicationLink(f, undefined);
      const observed = await f.owner.documentParseIndexRead(f.locator);
      expect(observed.globalPublicationRequestId).toBe(f.original.locator.requestId);
      if (when === 'after-observation') action = await admit(f);
      const duplicate = await admitDuplicatePublication(f);
      expect(duplicate.locator.requestId).not.toBe(observed.globalPublicationRequestId);
      expect(f.owner.readRetainedParserOriginals('retained.pdf')).toHaveLength(2);
      expect(() => observed.assertCurrent()).toThrow('global-publication-identity-ambiguous');
      await expect(f.owner.documentParseIndexRead(f.locator)).rejects.toThrow(
        'global-publication-identity-ambiguous',
      );
      if (action) {
        const held = action;
        expect(() => held.assertCurrent()).toThrow('global-publication-identity-ambiguous');
        await expect(
          held.run(
            f.input.sources[0].source,
            metadata(f.model.integration.selectionRevision),
            async () => {},
          ),
        ).rejects.toThrow('global-publication-identity-ambiguous');
      } else
        await expect(f.owner.admitGlobalMaterialDerivedIndex(f.input)).rejects.toThrow(
          'global-publication-identity-ambiguous',
        );
      expect(f.model.session.infer).not.toHaveBeenCalled();
    } finally {
      if (action) await releaseAction(action);
      await f.model.runtime.unload();
    }
  },
);

async function inventoryText(f: Awaited<ReturnType<typeof library>>, name: string) {
  writeFileSync(
    path.join(f.roots.materialsRoot, name),
    'Actual registered inventory source ' + name,
  );
  const result = await ingestMaterial(
    { scope: 'global', projectId: null, materialsRoot: f.roots.materialsRoot },
    name,
  );
  if (!result.ok) throw new Error('fixture-inventory-source-required');
  upsertMaterialRow(result.material);
  return result.material;
}
async function appendRetainedJob(
  f: Awaited<ReturnType<typeof retainedGlobal>>,
  status: 'failed' | 'pending' | 'stale' = 'failed',
) {
  const prior = await f.store.read(f.job.jobId);
  if (!prior) throw new Error('fixture-retained-job-required');
  const created = newDocumentParseJob(prior.sourceId, prior.original);
  const decoded = await decodeDocumentParseArchive(f.archive, {
    jobId: created.jobId,
    sourceByteHash: created.original.sourceByteHash,
    recipeHash: created.recipeHash,
  });
  persistDocumentParseArchive(f.artifactRoot, created.jobId, f.archive, decoded);
  // The established retained extraction fixture supplies output; the native
  // original/completion remain real and unchanged. Index is still failed.
  const next = {
    ...structuredClone(prior),
    jobId: created.jobId,
    version: created.version,
    status,
    createdAt: 1,
    updatedAt: 1,
    archiveHash: decoded.artifact.archiveHash,
    manifestHash: documentParseManifestHash(decoded.artifact),
  };
  await f.store.write(next, undefined, () => f.owner.captureReadWitness().assertCurrent());
  return next;
}
function pauseNativeSourceList(f: Awaited<ReturnType<typeof retainedGlobal>>) {
  const entered = gate(),
    resume = gate(),
    list = f.store.list.bind(f.store);
  let paused = false;
  const spy = vi.spyOn(f.store, 'list').mockImplementation(async (...args) => {
    const result = await list(...args);
    if (!paused) {
      paused = true;
      entered.release();
      await resume.promise;
    }
    return result;
  });
  return { entered: entered.promise, resume: resume.release, restore: () => spy.mockRestore() };
}

it('GDI26 inventory uses the exact same registered current factory for two historical jobs and ignores timestamp order', async () => {
  const f = await retainedGlobal(['Current native inventory publication.']);
  await service.runDocumentParseAction(f.action, mainFrame().event);
  const next = await appendRetainedJob(f),
    current = vi.spyOn(f.registration!, 'documentParseIndexReadCurrent');
  const inventory = await f.owner.readDerivedIndexInventory();
  expect(inventory.retainedJobs).toEqual(await f.store.list(f.job.sourceId));
  expect(inventory.retainedJobs).toHaveLength(2);
  expect(inventory.retainedJobs[0].createdAt).toBeGreaterThan(next.createdAt);
  expect(inventory.currentDocumentParseLocators).toEqual([
    { namespace: next.original.namespace, sourceId: next.sourceId, jobId: next.jobId },
  ]);
  expect(current).toHaveBeenCalledExactlyOnceWith(f.job.sourceId);
  const observed = await f.registration!.documentParseIndexReadCurrent(f.job.sourceId);
  expect(observed!.job).toEqual(next);
  observed!.assertCurrent();
  inventory.assertCurrent();
  expect(vi.mocked(nativeStore.createDocumentParseNativeStore)).toHaveBeenCalledOnce();
  expect(vi.mocked(indexConsumer.createDocumentParseIndexConsumer)).toHaveBeenCalledOnce();
});

it('GDI27 ordinary inventory without any parser tasks stays inert and preserves complete membership when no source ref is eligible', async () => {
  const f = await library(false);
  bindGlobalMaterialOwner(f.owner);
  const register = vi.spyOn(service, 'registerDocumentParseNativeOwner'),
    open = vi.spyOn(factory, 'openClosurePiDurableRuntime');
  const empty = await f.owner.readDerivedIndexInventory();
  expect(empty.currentDocumentParseLocators).toEqual([]);
  const material = await inventoryText(f, 'inventory.txt');
  expect(() => empty.assertCurrent()).toThrow('inventory-changed');
  const derived = path.join(f.roots.materialsRoot, derivedRelPathFor('inventory.txt'));
  renameSync(derived, derived + '.unavailable');
  try {
    const inventory = await f.owner.readDerivedIndexInventory();
    expect(inventory.materials.map((item) => item.material.materialId)).toEqual([
      material.materialId,
    ]);
    expect(inventory.materials[0].source).toBeDefined();
    expect(inventory.materials[0].source).not.toHaveProperty('contentHash');
    expect(inventory.retainedJobs).toEqual([]);
    expect(inventory.currentDocumentParseLocators).toEqual([]);
    inventory.assertCurrent();
    await inventoryText(f, 'membership-added.txt');
    expect(() => inventory.assertCurrent()).toThrow('inventory-changed');
    expect(register).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
  } finally {
    renameSync(derived + '.unavailable', derived);
  }
});

it('GDI28 the actual registered current port returns undefined only for absent history and ordinary inventory does not call it', async () => {
  const f = await library();
  bindGlobalMaterialOwner(f.owner);
  const material = await inventoryText(f, 'no-native-history.txt');
  const current = vi.spyOn(f.registration!, 'documentParseIndexReadCurrent');
  const inventory = await f.owner.readDerivedIndexInventory();
  expect(inventory.currentDocumentParseLocators).toEqual([]);
  expect(current).not.toHaveBeenCalled();
  expect(await f.registration!.documentParseIndexReadCurrent(material.materialId)).toBeUndefined();
  inventory.assertCurrent();
});

it.each(['pending', 'stale', 'artifact'] as const)(
  'GDI29 %s latest retained current rejects instead of falling back to an older qualified historical job',
  async (kind) => {
    const f = await retainedGlobal(['Qualified older native publication.']);
    await service.runDocumentParseAction(f.action, mainFrame().event);
    const next = await appendRetainedJob(f, kind === 'artifact' ? 'failed' : kind);
    const manifest = path.join(f.artifactRoot, next.jobId, 'manifest.json'),
      before = readFileSync(manifest);
    if (kind === 'artifact') writeFileSync(manifest, Buffer.concat([before, Buffer.from('\n')]));
    try {
      await expect(f.owner.readDerivedIndexInventory()).rejects.toThrow(
        kind === 'artifact' ? /artifact-corrupt/ : /retained-publication-incomplete/,
      );
      expect(await f.store.list(f.job.sourceId)).toHaveLength(2);
      await expect(
        f.owner.documentParseIndexRead({
          namespace: f.owner.binding.scope,
          sourceId: f.job.sourceId,
          jobId: f.job.jobId,
        }),
      ).rejects.toThrow('native-job-changed');
    } finally {
      if (kind === 'artifact') writeFileSync(manifest, before);
    }
  },
);

it.each(['append', 'current-update'] as const)(
  'GDI30 %s across the real native source-index await rejects the inventory snapshot',
  async (kind) => {
    const f = await retainedGlobal(['Current selection changes across the actual native await.']);
    await service.runDocumentParseAction(f.action, mainFrame().event);
    const paused = pauseNativeSourceList(f),
      reading = f.owner.readDerivedIndexInventory();
    const rejected = expect(reading).rejects.toThrow(/native-job-changed|inventory-changed/);
    try {
      await paused.entered;
      if (kind === 'append') await appendRetainedJob(f);
      else {
        const job = structuredClone(await f.store.read(f.job.jobId));
        if (!job) throw new Error('fixture-current-job-required');
        const version = job.version;
        ++job.version;
        job.reason = 'fixture-current-version-change';
        await f.store.write(job, version, () => f.owner.captureReadWitness().assertCurrent());
      }
    } finally {
      paused.resume();
      await rejected;
      paused.restore();
    }
  },
);

it('GDI31 replacing the actual current function during its native await refuses without redirecting and invalidates a retained inventory witness', async () => {
  const f = await retainedGlobal(['Same registration current function identity.']);
  await service.runDocumentParseAction(f.action, mainFrame().event);
  const inventory = await f.owner.readDerivedIndexInventory(),
    paused = pauseNativeSourceList(f);
  const reading = f.owner.readDerivedIndexInventory(),
    rejected = expect(reading).rejects.toThrow('owner-unavailable');
  await paused.entered;
  const replaced = vi.spyOn(f.registration!, 'documentParseIndexReadCurrent');
  try {
    expect(() => inventory.assertCurrent()).toThrow('owner-unavailable');
    paused.resume();
    await rejected;
    expect(replaced).not.toHaveBeenCalled();
  } finally {
    paused.resume();
    paused.restore();
    replaced.mockRestore();
  }
});

it('GDI32 accepted actual inventory reads join seal and native close while new and escaped reads refuse', async () => {
  const f = await retainedGlobal(['Accepted current read joins the real native close.']);
  await service.runDocumentParseAction(f.action, mainFrame().event);
  const paused = pauseNativeSourceList(f),
    close = vi.spyOn(f.runtime, 'close');
  const reading = f.owner.runParserIntake(undefined, () => f.owner.readDerivedIndexInventory());
  await paused.entered;
  const closing = f.owner.closeForMaintenance();
  try {
    await expect(f.owner.readDerivedIndexInventory()).rejects.toThrow(/sealed/);
    expect(close).not.toHaveBeenCalled();
    paused.resume();
    const inventory = await reading;
    expect(inventory.currentDocumentParseLocators).toEqual([
      { namespace: f.owner.binding.scope, sourceId: f.job.sourceId, jobId: f.job.jobId },
    ]);
    await closing;
    expect(close).toHaveBeenCalledOnce();
    expect(() => inventory.assertCurrent()).toThrow(/sealed/);
    await expect(f.owner.readDerivedIndexInventory()).rejects.toThrow(/sealed/);
  } finally {
    paused.resume();
    paused.restore();
    await reading;
    await closing;
  }
});

it('GDI33 reopened inventory refuses a missing registration and an actual previous-incarnation current handle instead of activating or redirecting', async () => {
  const f = await retainedGlobal(['Reopened same journal current inventory.']);
  await service.runDocumentParseAction(f.action, mainFrame().event);
  const oldCurrent = f.registration!.documentParseIndexReadCurrent;
  await f.owner.closeForMaintenance();
  await service.withDocumentParseNativeOwnerOpening(async () => {
    const replacement = await openGlobalMaterialOwner(f.owner.binding, { roots: f.roots });
    opened.push(replacement);
    bindGlobalMaterialOwner(replacement);
    const installing = vi.spyOn(service, 'registerDocumentParseNativeOwner');
    await expect(replacement.readDerivedIndexInventory()).rejects.toThrow('owner-unavailable');
    expect(installing).not.toHaveBeenCalled();
    await replacement.registerDocumentParser();
    const registration = installing.mock.results.at(-1)!.value,
      current = registration.documentParseIndexReadCurrent;
    Object.defineProperty(registration, 'documentParseIndexReadCurrent', {
      value: oldCurrent,
      writable: true,
      configurable: true,
    });
    try {
      await expect(replacement.readDerivedIndexInventory()).rejects.toThrow(
        /sealed|registered|unavailable/,
      );
    } finally {
      Object.defineProperty(registration, 'documentParseIndexReadCurrent', {
        value: current,
        writable: true,
        configurable: true,
      });
    }
    const inventory = await replacement.readDerivedIndexInventory();
    inventory.assertCurrent();
    expect(inventory.currentDocumentParseLocators[0].jobId).toBe(f.job.jobId);
    await expect(f.owner.readDerivedIndexInventory()).rejects.toThrow(/sealed/);
  });
});

it('GDI34 retained orphan history stays visible without yielding a current locator or reading an unregistered material', async () => {
  const f = await retainedGlobal(['Historical orphan remains retained.']);
  await service.runDocumentParseAction(f.action, mainFrame().event);
  getDb().prepare('DELETE FROM closure_material WHERE material_id=?').run(f.job.sourceId);
  const current = vi.spyOn(f.registration!, 'documentParseIndexReadCurrent'),
    inventory = await f.owner.readDerivedIndexInventory();
  expect(inventory.materials).toEqual([]);
  expect(inventory.retainedJobs).toEqual([await f.store.read(f.job.jobId)]);
  expect(inventory.currentDocumentParseLocators).toEqual([]);
  expect(current).not.toHaveBeenCalled();
  inventory.assertCurrent();
});

it('GDI35 ordinary native admission does not qualify an unrelated unselected retained artifact while public current inventory honestly refuses it', async () => {
  const f = await retainedGlobal([
    'Unselected parser artifact must not broaden ordinary source admission.',
  ]);
  await service.runDocumentParseAction(f.action, mainFrame().event);
  const material = await inventoryText(f, 'selected-ordinary.txt'),
    model = localModel(f);
  await warmModel(model);
  const plan = policy(f.home),
    manifest = path.join(f.artifactRoot, f.job.jobId, 'manifest.json'),
    before = readFileSync(manifest);
  const current = vi.spyOn(f.registration!, 'documentParseIndexReadCurrent');
  writeFileSync(manifest, Buffer.concat([before, Buffer.from('\n')]));
  try {
    await expect(f.owner.readDerivedIndexInventory()).rejects.toThrow(/artifact-corrupt/);
    current.mockClear();
    const input: GlobalMaterialDerivedIndexInput = {
      capture: f.owner.captureAuthorizationForMainFrame(mainFrame().event),
      sources: [{ source: currentSource(f.owner, material.materialId) }],
      modelOwner: model.integration,
      plans: plan.plans,
      runPlan: { planId: 'derived-index' },
    };
    const action = await admit({ owner: f.owner, input });
    try {
      expect(nativeAction(f, action).entry.data.packet.original.sources[0]).not.toHaveProperty(
        'parsed',
      );
      await action.run(
        input.sources[0].source,
        metadata(model.integration.selectionRevision),
        (context) =>
          model.provider.embed(context, [
            {
              kind: 'document',
              title: 'selected',
              text: 'Only the selected ordinary native source.',
            },
          ]),
      );
      expect(model.session.infer).toHaveBeenCalledOnce();
      expect(current).not.toHaveBeenCalled();
    } finally {
      await releaseAction(action);
    }
  } finally {
    writeFileSync(manifest, before);
    await model.runtime.unload();
  }
});

it('GDI36 an expired inherited accepted token cannot obtain the actual bound-owner read witness before sealing', async () => {
  const f = await library(false);
  bindGlobalMaterialOwner(f.owner);
  const resume = gate();
  let inherited: Promise<unknown> | undefined;
  await f.owner.runParserIntake(undefined, async () => {
    inherited = resume.promise.then(() => currentGlobalMaterialOwnerBinding());
  });
  const rejected = expect(inherited).rejects.toThrow('intake-not-accepted');
  resume.release();
  await rejected;
  expect(currentGlobalMaterialOwnerBinding()).toEqual(f.owner.binding);
  expect((await f.owner.readDerivedIndexInventory()).currentDocumentParseLocators).toEqual([]);
});

it('GDI37 committed activation failure retains both cleanup errors and the native hold until one explicit coalesced close retry settles the captured target', async () => {
  const f = await ordinary();
  writeFileSync(path.join(f.roots.materialsRoot, derivedRelPathFor('ordinary.txt')), ' \n');
  const candidate = localModel(f, f.model.integration.resources);
  await warmModel(candidate);
  const input = {
    ...f.input,
    modelOwner: candidate.integration,
    sources: [{ source: currentSource(f.owner, f.material.materialId) }],
  };
  const action = await admit({ owner: f.owner, input }),
    owned = actionOwnership(action);
  const target = await prepareBoundTarget(owned, candidate.integration, input.sources);
  await target.ready;
  const raw = owned.raw!;
  const activate = vi.spyOn(raw, 'activate'),
    dispose = vi.spyOn(raw, 'dispose');
  const primary = new Error('controlled-old-activation-disposal-failed'),
    secondary = new Error('controlled-old-cleanup-disposal-failed');
  const cleanupEntered = gate(),
    failCleanup = gate(),
    retryEntered = gate(),
    finishCleanup = gate();
  let attempts = 0,
    allowCleanup = false;
  vi.spyOn(f.model.session, 'dispose').mockImplementation(async () => {
    if (++attempts === 1) throw primary;
    if (attempts === 2) {
      cleanupEntered.release();
      await failCleanup.promise;
      if (!allowCleanup) throw secondary;
    }
    if (attempts === 3) {
      retryEntered.release();
      await finishCleanup.promise;
    }
  });
  let nativeClosing: ReturnType<GlobalMaterialOwnerRuntime['closeForMaintenance']> | undefined;
  try {
    const activation = target.activate();
    const activationError: unknown = await activation.catch((error: unknown) => error);
    expect(activationError).toMatchObject({
      message: 'vector-integration/retirement-incomplete',
      errors: [{ cause: primary }],
    });
    expect(target.receipt).toMatchObject({
      activationCommitted: true,
      state: 'cleanup-failed',
      readbackPayloads: 0,
    });
    const generation = target.receipt.activeGenerationId;
    const material = getDb()
      .prepare('SELECT * FROM closure_material WHERE material_id=?')
      .get(f.material.materialId);
    const sqlChanges = getDb().prepare('SELECT total_changes() AS n').get();
    expect(publishedVectorIntegrationOwner()).toBe(candidate.integration);
    expect(vectorIntegrationAvailable()).toBe(false);
    const first = (owned.closing = action.close());
    expect(action.close()).toBe(first);
    const failed = first.catch((error: unknown) => error);
    await cleanupEntered.promise;
    const nativeClose = vi.spyOn(f.runtime, 'close');
    nativeClosing = f.owner.closeForMaintenance();
    void nativeClosing.catch(() => undefined); // Observe now; join the same close below.
    failCleanup.release();
    const failure = await failed;
    if (!(failure instanceof AggregateError))
      throw new Error('fixture-cleanup-aggregate-missing', { cause: failure });
    expect(failure.message).toBe('global-material-derived-index-target-cleanup-failed');
    expect(failure.cause).toBe(failure.errors[1]);
    expect(failure.errors[0]).toBe(activationError);
    expect(failure.errors[1]).toMatchObject({
      message: 'vector-integration/retirement-incomplete',
      errors: [{ cause: secondary }],
    });
    expect(
      f.runtime.adapter.transactionSync((tx) =>
        tx.getSync<{ cancelled: number }>(
          'SELECT cancelled FROM closure_pi_authority WHERE scope_id=?',
          action.conversationId,
        ),
      )!.cancelled,
    ).toBe(1);
    expect(nativeClose).not.toHaveBeenCalled();
    expect(attempts).toBe(2);
    expect(dispose).toHaveBeenCalledOnce();
    const retry = (owned.closing = action.close());
    expect(action.close()).toBe(retry);
    await retryEntered.promise;
    expect(nativeClose).not.toHaveBeenCalled();
    expect(dispose).toHaveBeenCalledTimes(2);
    finishCleanup.release();
    await retry;
    await nativeClosing;
    expect(nativeClose).toHaveBeenCalledOnce();
    expect(activate).toHaveBeenCalledOnce();
    expect(attempts).toBe(3);
    await expect(activation).rejects.toBe(activationError);
    expect(target.receipt).toMatchObject({
      activationCommitted: true,
      state: 'active',
      activeGenerationId: generation,
    });
    expect(target.receipt.cleanupError).toBeUndefined();
    expect(target.receipt.error).toBe(String(activationError));
    expect(publishedVectorIntegrationOwner()).toBe(candidate.integration);
    expect(vectorIntegrationAvailable()).toBe(false);
    expect(
      getDb()
        .prepare('SELECT * FROM closure_material WHERE material_id=?')
        .get(f.material.materialId),
    ).toEqual(material);
    expect(getDb().prepare('SELECT total_changes() AS n').get()).toEqual(sqlChanges);
    expect(f.model.session.infer).not.toHaveBeenCalled();
    expect(candidate.session.infer).not.toHaveBeenCalled();
    expect(candidate.session.dispose).not.toHaveBeenCalled();
  } finally {
    allowCleanup = true;
    failCleanup.release();
    finishCleanup.release();
    await releaseAction(action);
    await nativeClosing;
  }
});

it('GDI38 retrying the captured committed target after a newer actual publication never replays CAS or disposes the live replacement', async () => {
  const f = await ordinary();
  writeFileSync(path.join(f.roots.materialsRoot, derivedRelPathFor('ordinary.txt')), ' \n');
  const candidate = localModel(f, f.model.integration.resources);
  await warmModel(candidate);
  const input = {
    ...f.input,
    modelOwner: candidate.integration,
    sources: [{ source: currentSource(f.owner, f.material.materialId) }],
  };
  const action = await admit({ owner: f.owner, input }),
    owned = actionOwnership(action);
  const target = await prepareBoundTarget(owned, candidate.integration, input.sources);
  await target.ready;
  const raw = owned.raw!,
    activate = vi.spyOn(raw, 'activate'),
    dispose = vi.spyOn(raw, 'dispose');
  const primary = new Error('controlled-old-activation-failure'),
    secondary = new Error('controlled-old-explicit-cleanup-failure');
  let attempts = 0,
    allowCleanup = false;
  vi.spyOn(f.model.session, 'dispose').mockImplementation(async () => {
    attempts++;
    if (!allowCleanup && attempts <= 2) throw attempts === 1 ? primary : secondary;
  });
  try {
    const activation = target.activate(),
      activationError: unknown = await activation.catch((error: unknown) => error);
    expect(activationError).toMatchObject({
      message: 'vector-integration/retirement-incomplete',
      errors: [{ cause: primary }],
    });
    const first = (owned.closing = action.close()),
      failure: unknown = await first.catch((error: unknown) => error);
    expect(failure).toMatchObject({
      errors: [
        activationError,
        { message: 'vector-integration/retirement-incomplete', errors: [{ cause: secondary }] },
      ],
    });
    if (!(failure instanceof AggregateError))
      throw new Error('fixture-cleanup-aggregate-missing', { cause: failure });
    expect(failure.cause).toBe(failure.errors[1]);
    expect(target.receipt.activationCommitted).toBe(true);
    expect(attempts).toBe(2);
    // An explicit owner of the same captured resource rejoins its real OLD
    // cleanup. This permits a newer actual target before the held action retries.
    allowCleanup = true;
    await raw.dispose();
    expect(attempts).toBe(3);
    const newer = localModel(f, candidate.integration.resources);
    await warmModel(newer);
    const nextInput = {
      ...input,
      modelOwner: newer.integration,
      sources: [{ source: currentSource(f.owner, f.material.materialId) }],
    };
    const nextAction = await admit({ owner: f.owner, input: nextInput });
    const nextTarget = await prepareBoundTarget(
      actionOwnership(nextAction),
      newer.integration,
      nextInput.sources,
    );
    try {
      await nextTarget.ready;
      await nextTarget.activate();
    } finally {
      await releaseAction(nextAction);
    }
    const generation = nextTarget.receipt.activeGenerationId;
    expect(generation).toBe(nextTarget.receipt.targetGenerationId);
    expect(generation).not.toBe(target.receipt.targetGenerationId);
    const material = getDb()
      .prepare('SELECT * FROM closure_material WHERE material_id=?')
      .get(f.material.materialId);
    const sqlChanges = getDb().prepare('SELECT total_changes() AS n').get();
    expect(publishedVectorIntegrationOwner()).toBe(newer.integration);
    expect(vectorIntegrationAvailable()).toBe(true);
    await releaseAction(action);
    await expect(activation).rejects.toBe(activationError);
    expect(publishedVectorIntegrationOwner()).toBe(newer.integration);
    expect(vectorIntegrationAvailable()).toBe(true);
    expect(nextTarget.receipt).toMatchObject({
      state: 'active',
      activeGenerationId: generation,
      activationCommitted: true,
    });
    expect(
      getDb()
        .prepare('SELECT * FROM closure_material WHERE material_id=?')
        .get(f.material.materialId),
    ).toEqual(material);
    expect(getDb().prepare('SELECT total_changes() AS n').get()).toEqual(sqlChanges);
    expect(activate).toHaveBeenCalledOnce();
    expect(dispose).toHaveBeenCalledTimes(3);
    expect(attempts).toBe(3);
    expect(candidate.session.dispose).toHaveBeenCalledOnce();
    expect(newer.session.dispose).not.toHaveBeenCalled();
    expect(f.model.session.infer).not.toHaveBeenCalled();
    expect(candidate.session.infer).not.toHaveBeenCalled();
    expect(newer.session.infer).not.toHaveBeenCalled();
  } finally {
    allowCleanup = true;
    await releaseAction(action);
  }
});

it('ACQ5 target parser reader keeps its producing host across original-read isolation and refuses stale target guards', async () => {
  const f = await retainedGlobal([
    'The actual parsed publication remains readable in the target copy.',
  ]);
  const publication = await service.runDocumentParseAction(f.action, mainFrame().event);
  expect(publication.jobs[0]).toMatchObject({ stages: { import: 'done' } });
  expect(f.index).toHaveBeenCalledOnce();
  await expect(f.index.mock.results[0]!.value).rejects.toThrow(
    'mineru-index-not-ready:global-material-qualified-native-embedding-plan-unreleased',
  );
  const ids = indexedRows(f.job.sourceId).map((row) => row.craft_id);
  expect(ids, publication.jobs[0]?.reason).toHaveLength(2);
  expect(await qualifyWriterEntries('craft', ids)).toEqual(ids);
  const source = await vectors.captureVectorSource(null, [
    { domain: 'material', sourceId: f.job.sourceId },
  ]);
  const live = publishedVectorIntegrationOwner()!;
  const targetRead = vi.fn(readGlobalDocumentParseIndex);
  let ownerCurrent = true;
  const next = {
    ...live,
    directory: path.join(f.home, 'target-reader'),
    documentParseIndexRead: targetRead,
    assertCurrent() {
      live.assertCurrent();
      if (!ownerCurrent) throw new Error('test/target-owner-stale');
    },
  };
  const entered = gate(),
    finish = gate();
  const reads: Array<{ id: string; proof: string; assertCurrent(): void }> = [];
  let qualified: string[] = [];
  let isolated = false;
  // Exercise the real COW/source reader with the actual retained native proof.
  // Stop before rebuilding/inference: this test grants no numeric readiness.
  vi.spyOn(vectorRebuild, 'rebuildTargetVectorSources').mockImplementation(async () => {
    isolated =
      vectors.isTargetVectorWriter() &&
      vectors.vectorWriterDb() !== getDb() &&
      vectors.readVectorOriginal(() => vectors.vectorWriterDb()) === getDb();
    qualified = await qualifyWriterEntries('craft', ids, undefined, (read) => reads.push(read));
    entered.release();
    await finish.promise;
    throw new Error('test/reader-only-complete');
  });
  const target = vectors.prepareTargetVectorGeneration(next, {
    projectIds: [],
    craftDocumentIds: [],
    craftCardIds: [],
    globalMaterials: [
      {
        source: source.refs[0]!,
        documentParse: {
          namespace: f.owner.binding.scope,
          sourceId: f.job.sourceId,
          jobId: f.job.jobId,
        },
      },
    ],
    maxSnapshotBytes: 64 * 1024 * 1024,
    maxPayloads: 128,
  });
  const stopped = expect(target.ready).rejects.toThrow('test/reader-only-complete');
  try {
    await Promise.race([entered.promise, target.ready]);
    expect(isolated).toBe(true);
    expect(qualified).toEqual(ids);
    expect(targetRead).toHaveBeenCalledTimes(ids.length);
    for (const read of reads) expect(() => read.assertCurrent()).not.toThrow();
    next.documentParseIndexRead = vi.fn(readGlobalDocumentParseIndex);
    for (const read of reads)
      expect(() => read.assertCurrent()).toThrow('archive-entry-source-changed');
    next.documentParseIndexRead = targetRead;
    ownerCurrent = false;
    for (const read of reads)
      expect(() => read.assertCurrent()).toThrow('archive-entry-source-changed');
    ownerCurrent = true;
    for (const read of reads) expect(() => read.assertCurrent()).not.toThrow();
  } finally {
    finish.release();
    await stopped;
    await target.dispose();
  }
  expect(publishedVectorIntegrationOwner()).toBe(live);
  for (const read of reads)
    expect(() => read.assertCurrent()).toThrow('archive-entry-source-changed');
  expect(await qualifyWriterEntries('craft', ids)).toEqual(ids);
  expect(f.extraction.withEndpoint).not.toHaveBeenCalled();
});
