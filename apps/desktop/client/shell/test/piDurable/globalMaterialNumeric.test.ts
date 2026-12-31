import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { createRequire } from 'node:module';
import JSZip from 'jszip';
import { createModels } from '@earendil-works/pi-ai';
import { createEmptyProjectDocument, saveProject } from '../../main/sync';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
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
import * as factory from '@closure/pi-runtime-host/runtime/piDurable/factory';
import * as service from '../../main/research/documentParseService';
import * as indexConsumer from '../../main/db/documentParseIndexConsumer';
import {
  GlobalMaterialDerivedIndexAdmissionError,
  type GlobalMaterialOwnerRuntime,
  type GlobalMaterialDerivedIndexAction,
  type GlobalMaterialDerivedIndexInput,
} from '../../main/runtime/piDurable/globalMaterialOwner';
import {
  admitGlobalMaterialDerivedIndex,
  bindGlobalMaterialOwner,
  getMaterialRow,
  reindexMaterial,
  readGlobalDocumentParseIndex,
  upsertMaterialRow,
} from '../../main/db/materialIndexer';
import { closeDb, getDb } from '@closure/storage-engine/db';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import {
  runGlobalMaterialDerivedIndex,
  vectorWriterDb,
  vectorIntegrationAvailable,
  closeVectorIntegration,
  installVectorIntegration,
  retireVectorIntegration,
  prepareTargetVectorGeneration,
  publishedVectorIntegrationOwner,
  rebuildDocumentParseIndex,
  type TargetVectorGeneration,
  type VectorIntegrationOwner,
  captureVectorSource,
  prepareWriterVectors,
  hasCurrentVectorProjection,
  qualifyWriterEntries,
  VECTOR_POLICIES,
} from '../../main/db/vectorIntegration';
import {
  documentParseRecipe,
  newDocumentParseJob,
  type DocumentParseOriginal,
} from '@closure/media-research/research/documentParseJob';
import * as nativeStore from '@closure/media-research/research/documentParseNativeStore';
import * as parserRuntime from '@closure/media-research/research/documentParserRuntime';
import {
  decodeDocumentParseArchive,
  documentParseManifestHash,
  persistDocumentParseArchive,
} from '@closure/media-research/research/documentParseArtifacts';
import { readDocumentParseSource } from '@closure/media-research/research/documentParseSource';
import { ingestMaterial, derivedRelPathFor } from '../../main/ipc/toolHandlers/materialIngest';
import { observeSourceLive, resolveProjectWorkIdentity } from '../../main/fs/sourceObserver';
import { readGlobalMaterialPublication } from '../../main/runtime/piDurable/globalMaterialPublication';
import { captureDocumentParserConfig } from '@closure/media-research/research/docParserConfigV2';
import {
  assertDocumentParseIndexReadback,
  documentParseIndexProjection,
} from '../../main/db/documentParseIndexConsumer';
import { hasCurrentGlobalDocumentParseVectors } from '../../main/db/vectorIntegration';
import { stopVectorIntegrationAdmission } from '../../main/db/vectorIntegration';
import { SqliteVecVectorStore } from '@closure/storage-engine/db/sqliteVecVectorStore';
import {
  vectorBindingSchema,
  vectorPayloadSchema,
  vectorPayloadKey,
} from '@closure/storage-engine/db/vectorStore';
import Database from 'better-sqlite3';
import type { DocumentParseIndexLocator } from '../../main/db/documentParseIndexConsumer';
import {
  captureVectorGenerationInputs,
  type VectorGenerationAdmission,
} from '../../main/db/vectorRebuild';
import { createLocalResources } from '@closure/shell-core/core/localResources';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { boot, fixture, mainFrame, readDb } from './globalMaterialOwnerFixture';

const sha = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const opened: GlobalMaterialOwnerRuntime[] = [];
const observationRuntimes: factory.ClosurePiDurableRuntime[] = [];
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
  const require = createRequire(import.meta.url);
  console.info(
    'GLOBAL_NUMERIC_NATIVE_FACTS',
    JSON.stringify({
      versions: process.versions,
      sqlite: require.resolve('better-sqlite3'),
      addons: Object.keys(require.cache).filter((file) => file.endsWith('.node')),
    }),
  );
  const errors: unknown[] = [];
  for (const owned of [...heldActions])
    try {
      await release(owned.action);
    } catch (error) {
      errors.push(error);
    }
  vi.restoreAllMocks();
  try {
    await closeVectorIntegration();
  } catch (error) {
    errors.push(error);
  }
  for (const model of nativeModels.splice(0))
    try {
      await model.runtime.unload();
    } catch (error) {
      errors.push(error);
    }
  for (const owner of opened.splice(0).reverse())
    try {
      await owner.closeForMaintenance();
    } catch (error) {
      errors.push(error);
    }
  for (const runtime of observationRuntimes.splice(0))
    try {
      await runtime.close();
    } catch (error) {
      errors.push(error);
    }
  try {
    closeDb();
  } catch (error) {
    errors.push(error);
  }
  revokePath(state.home);
  state.deliver = false;
  if (errors.length) throw new AggregateError(errors, 'global-numeric-fixture-cleanup-failed');
});
import {
  createRecipe,
  describeEmbeddingRecipe,
  MAX_BATCH,
} from '@closure/pi-runtime-host/model/localEmbedding/recipe';
import type {
  BackendSession,
  EmbeddingDimension,
  LocalEmbeddingSelection,
  GlobalMaterialEmbeddingPort,
} from '@closure/pi-runtime-host/model/localEmbedding/types';

function installModel(owner: GlobalMaterialOwnerRuntime, home: string) {
  const recipe = createRecipe({
    mode: 'local',
    selectionRevision: 'controlled-global-numeric',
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
  const project = vi.fn(async () => {
    throw new Error('global-material-used-project-embedding');
  });
  const embed: GlobalMaterialEmbeddingPort = async (context, inputs) => {
    context.assertCurrent();
    context.signal?.throwIfAborted();
    return {
      namespace: context.namespace,
      requestId: context.requestId,
      indexGeneration: context.indexGeneration,
      selectionRevision: context.selectionRevision,
      epoch: 1,
      recipe,
      inputs: inputs.map((input) => ({ kind: input.kind })),
      vectors: inputs.map((input) => {
        if (input.kind !== 'document') throw new Error('controlled-document-only');
        const bytes = createHash('sha256').update(input.text).digest();
        return Array.from({ length: 128 }, (_, index) => (bytes[index % bytes.length]! + 1) / 256);
      }),
      usage: { kind: 'local', providerTokens: 'unknown' },
    };
  };
  const global = vi.fn(embed);
  const integration: VectorIntegrationOwner = {
    directory: path.join(home, 'vectors'),
    selectionRevision: 'controlled-global-numeric',
    assertCurrent: () => owner.captureReadWitness().assertCurrent(),
    resources: createLocalResources(),
    async unload() {},
    provider: { descriptor: describeEmbeddingRecipe(recipe), embed: project },
    embedGlobalMaterial: global,
    documentParseIndexRead: readGlobalDocumentParseIndex,
  };
  installVectorIntegration(integration);
  return { project, global, integration };
}

async function retainedGlobal(bodies: string[], markdown = bodies.join('\n\n')) {
  const stores = vi.spyOn(nativeStore, 'createDocumentParseNativeStore');
  const actualCreate = indexConsumer.createDocumentParseIndexConsumer;
  let observedConsumer: ReturnType<typeof actualCreate> | undefined;
  const create = vi
    .spyOn(indexConsumer, 'createDocumentParseIndexConsumer')
    .mockImplementation((ports) => {
      observedConsumer = actualCreate(ports);
      return observedConsumer;
    });
  const f = await library();
  bindGlobalMaterialOwner(f.owner);
  expect(stores).toHaveBeenCalledTimes(1);
  expect(create).toHaveBeenCalledTimes(1);
  const store = stores.mock.results[0].value,
    consumer = observedConsumer;
  if (!consumer) throw new Error('actual-index-consumer-not-observed');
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
  zip.file('markdown.md', markdown);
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

  const inference = installModel(f.owner, f.home);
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
    inference,
    sourcePath,
    artifact: decoded.artifact,
    archive,
    artifactRoot: ports.artifactRoot,
    consumer,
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

it('GN01 real retained global publication stays index-not-ready without native model permission despite an installed global provider', async () => {
  const f = await retainedGlobal(['真实保留的全文正文，不以读取权限代替模型权限。']);
  const result = await service.runDocumentParseAction(f.action, mainFrame().event);
  expect(result.jobs[0]).toMatchObject({
    jobId: f.job.jobId,
    status: 'failed',
    coverage: 'complete',
    reason: 'mineru-index-not-ready:global-material-qualified-native-embedding-plan-unreleased',
    stages: { import: 'done', index: 'failed' },
  });
  const rows = indexedRows(f.job.sourceId);
  expect(rows).toHaveLength(2);
  expect(rows.every((row) => row.content_hash === null)).toBe(true);
  const locator = {
    namespace: f.owner.binding.scope,
    sourceId: f.job.sourceId,
    jobId: f.job.jobId,
  };
  const observed = await readGlobalDocumentParseIndex(locator);
  observed.assertCurrent();
  const original = f.owner
    .readRetainedParserOriginals('retained.pdf')
    .find(
      (row) => row.locator.requestId === observed.job.publicationIntent?.globalPublicationRequestId,
    );
  expect(original).toBeDefined();
  expect(f.owner.readParserPublicationCompletion(original!)?.originalRequestId).toBe(
    original!.locator.requestId,
  );
  expect(
    await qualifyWriterEntries(
      'craft',
      rows.map((row) => row.craft_id),
    ),
  ).toEqual(rows.map((row) => row.craft_id));
  for (const row of rows.filter((row) => row.body_text))
    expect(
      await hasCurrentVectorProjection('craft', row.craft_id, VECTOR_POLICIES.documentParse),
    ).toBe(false);
  expect(f.inference.project).not.toHaveBeenCalled();
  expect(f.inference.global).not.toHaveBeenCalled();
  expect(f.extraction.withEndpoint).not.toHaveBeenCalled();
  writeFileSync(f.sourcePath, '%PDF changed source');
  expect(() => observed.assertCurrent()).toThrow(/source.*changed/);
  expect(
    await qualifyWriterEntries(
      'craft',
      rows.map((row) => row.craft_id),
    ),
  ).toEqual([]);
  expect(f.inference.global).not.toHaveBeenCalled();
});

it('GN02 ordinary global material chunks preserve actual UTF16 spans and lexical truth while unadmitted numeric work has no effects', async () => {
  const f = await retainedGlobal(['全局正文包含𠮷和🙂，沿用原有 UTF16 跨度。']);
  await service.runDocumentParseAction(f.action, mainFrame().event);
  const result = await reindexMaterial(f.job.sourceId, { force: true });
  expect(result.outcome).toBe('written');
  const material = getMaterialRow(f.job.sourceId)!;
  const derived = readFileSync(
    path.join(f.roots.materialsRoot, derivedRelPathFor('retained.pdf')),
    'utf8',
  );
  const chunks = getDb()
    .prepare(
      'SELECT chunk_id AS craft_id,body_text,content_hash,source_proof_json FROM closure_global_material_chunk WHERE material_id=?',
    )
    .all(f.job.sourceId) as Array<{
    craft_id: string;
    body_text: string;
    content_hash: string | null;
    source_proof_json: string;
  }>;
  expect(chunks.length).toBeGreaterThan(0);
  expect(material.chunkSpans).toHaveLength(chunks.length);
  for (const span of material.chunkSpans!)
    expect(
      chunks.some((row) => row.body_text === derived.slice(span.charStart, span.charEnd)),
    ).toBe(true);
  expect(chunks.every((row) => row.content_hash === null)).toBe(true);
  expect(
    await qualifyWriterEntries(
      'craft',
      chunks.map((row) => row.craft_id),
    ),
  ).toHaveLength(chunks.length);
  expect(f.inference.global).not.toHaveBeenCalled();
  expect(f.inference.project).not.toHaveBeenCalled();
  expect(getDb().prepare('SELECT count(*) AS n FROM closure_vector_payload').get()).toEqual({
    n: 0,
  });
});

it('GN03 a current global source read cannot admit numeric preparation or survive vector owner replacement', async () => {
  const f = await retainedGlobal(['实际已登记的来源。']);
  await service.runDocumentParseAction(f.action, mainFrame().event);
  const source = await captureVectorSource(null, [
    { domain: 'material', sourceId: f.job.sourceId },
  ]);
  const prepared = await prepareWriterVectors(
    source,
    VECTOR_POLICIES.materials,
    'controlled-assembly',
    [
      {
        entryId: 'unpublished-negative-control',
        vectorId: 'unpublished-negative-control',
        kind: 'chunk',
        title: '',
        text: '来源读取不是执行许可',
        occurrence: '0:0',
      },
    ],
  );
  try {
    expect(prepared.vectors).toBeNull();
    expect(prepared.reason).toBe('global-material-qualified-native-embedding-plan-unreleased');
    await retireVectorIntegration(f.inference.integration);
    installModel(f.owner, f.home);
    expect(() => prepared.assertCurrent()).toThrow(/admission-closed/);
  } finally {
    prepared.dispose();
  }
  expect(f.inference.project).not.toHaveBeenCalled();
  expect(f.inference.global).not.toHaveBeenCalled();
  expect(getDb().prepare('SELECT count(*) AS n FROM closure_vector_payload').get()).toEqual({
    n: 0,
  });
});

function generationAdmission(
  source: Awaited<ReturnType<typeof captureVectorSource>>,
  job?: DocumentParseIndexLocator,
): VectorGenerationAdmission {
  return {
    projectIds: [],
    craftDocumentIds: [],
    craftCardIds: [],
    maxSnapshotBytes: 64 * 1024 * 1024,
    maxPayloads: 128,
    globalMaterials: [{ source: source.refs[0]!, ...(job ? { documentParse: job } : {}) }],
  };
}

it('GN04 explicit global generation capture binds the actual retained job and invalidates on raw source replacement', async () => {
  const f = await retainedGlobal(['实际的全局全文和来源。']);
  await service.runDocumentParseAction(f.action, mainFrame().event);
  const source = await captureVectorSource(null, [
    { domain: 'material', sourceId: f.job.sourceId },
  ]);
  const inputs = await captureVectorGenerationInputs(
    generationAdmission(source, {
      namespace: f.owner.binding.scope,
      sourceId: f.job.sourceId,
      jobId: f.job.jobId,
    }),
  );
  expect(inputs.globalMaterials).toHaveLength(1);
  expect(inputs.originalUnits).toBe(2);
  expect(
    inputs.globalMaterials[0]!.documentParse?.job.publicationIntent?.globalPublicationRequestId,
  ).toBeTruthy();
  await inputs.assertCurrent();
  inputs.assertOriginalsCurrent();
  writeFileSync(f.sourcePath, '%PDF replaced raw original');
  expect(() => inputs.assertOriginalsCurrent()).toThrow(/source.*changed/);
  await expect(inputs.assertCurrent()).rejects.toThrow(/source.*changed/);
  expect(f.inference.global).not.toHaveBeenCalled();
  expect(f.inference.project).not.toHaveBeenCalled();
});

it('GN05 a global generation inventory rejects added registrations and explicit foreign namespace membership', async () => {
  const f = await retainedGlobal(['已完成发布的成员。']);
  await service.runDocumentParseAction(f.action, mainFrame().event);
  const source = await captureVectorSource(null, [
    { domain: 'material', sourceId: f.job.sourceId },
  ]);
  const admission = generationAdmission(source);
  const inputs = await captureVectorGenerationInputs(admission);
  expect(inputs.originalUnits).toBe(1);
  await inputs.assertCurrent();
  const bytes = Buffer.from('新增的真实文件');
  writeFileSync(path.join(f.roots.materialsRoot, 'added.txt'), bytes);
  const added = await ingestMaterial(
    { scope: 'global', projectId: null, materialsRoot: f.roots.materialsRoot },
    'added.txt',
  );
  if (!added.ok) throw new Error('new-registration-fixture');
  upsertMaterialRow(added.material);
  expect(() => inputs.assertOriginalsCurrent()).toThrow(/original-inventory-changed/);
  const foreign = {
    ...admission,
    globalMaterials: [
      {
        source: {
          ...source.refs[0]!,
          work: { namespace: 'project' as const, workId: 'foreign', registryId: 'foreign' },
        },
      },
    ],
  };
  await expect(captureVectorGenerationInputs(foreign)).rejects.toThrow();
  const wrongJob = generationAdmission(source, {
    namespace: {
      ...f.owner.binding.scope,
      libraryGeneration: f.owner.binding.scope.libraryGeneration + 1,
    },
    sourceId: f.job.sourceId,
    jobId: f.job.jobId,
  });
  await expect(captureVectorGenerationInputs(wrongJob)).rejects.toThrow(
    /namespace|owner|unavailable/,
  );
  expect(f.inference.global).not.toHaveBeenCalled();
  expect(f.inference.project).not.toHaveBeenCalled();
});

it('GN06 an admitted global target cannot activate lexical-only output and retains the live generation when native execution is absent', async () => {
  const f = await retainedGlobal(['不能把词法索引激活成数值就绪。']);
  await service.runDocumentParseAction(f.action, mainFrame().event);
  const source = await captureVectorSource(null, [
    { domain: 'material', sourceId: f.job.sourceId },
  ]);
  const before = getDb().prepare('SELECT * FROM closure_craft_entry ORDER BY craft_id').all();
  const next = {
    ...f.inference.integration,
    selectionRevision: 'next-controlled-global',
    directory: path.join(f.home, 'target-vectors'),
  };
  const target = prepareTargetVectorGeneration(next, generationAdmission(source));
  try {
    await expect(target.ready).rejects.toThrow(
      /global-material-numeric-not-ready|global-material-target-incomplete/,
    );
    expect(target.receipt).toMatchObject({
      state: 'failed',
      activationCommitted: false,
      originalUnits: 1,
      readbackPayloads: 0,
    });
    expect(target.receipt.excludedScopes).toContain(
      `global/material/${f.job.sourceId}/retained-parsed-jobs:not-admitted`,
    );
    await expect(target.activate()).rejects.toThrow();
    expect(publishedVectorIntegrationOwner()).toBe(f.inference.integration);
    expect(getDb().prepare('SELECT * FROM closure_craft_entry ORDER BY craft_id').all()).toEqual(
      before,
    );
  } finally {
    await target.dispose();
  }
  expect(f.inference.global).not.toHaveBeenCalled();
  expect(f.inference.project).not.toHaveBeenCalled();
  expect(getDb().prepare('SELECT count(*) AS n FROM closure_vector_payload').get()).toEqual({
    n: 0,
  });
});

it('GN07 cancelled global target and omitted data membership never publish or infer', async () => {
  const f = await retainedGlobal(['取消之前的原件保持当前。']);
  await service.runDocumentParseAction(f.action, mainFrame().event);
  const source = await captureVectorSource(null, [
    { domain: 'material', sourceId: f.job.sourceId },
  ]);
  const next = {
    ...f.inference.integration,
    selectionRevision: 'cancelled-global',
    directory: path.join(f.home, 'cancelled-vectors'),
  };
  const admission = generationAdmission(source),
    omitted = { ...admission, globalMaterials: undefined };
  expect(() => prepareTargetVectorGeneration(next, omitted)).toThrow(/bounded-admission-required/);
  const abort = new AbortController();
  const target = prepareTargetVectorGeneration(next, admission, abort.signal);
  abort.abort();
  try {
    await expect(target.ready).rejects.toThrow(/admission-changed|admission-closed/);
    expect(target.receipt.activationCommitted).toBe(false);
    expect(publishedVectorIntegrationOwner()).toBe(f.inference.integration);
  } finally {
    await target.dispose();
  }
  expect(source.current()).toBe(true);
  expect(f.inference.global).not.toHaveBeenCalled();
  expect(f.inference.project).not.toHaveBeenCalled();
  expect(getDb().prepare('SELECT count(*) AS n FROM closure_vector_payload').get()).toEqual({
    n: 0,
  });
});

it('GN08 the actual registered factory rebuild port retries only retained indexing and preserves native not-ready without model permission', async () => {
  const f = await retainedGlobal(['同一实际工厂只重建已保留索引。']);
  await service.runDocumentParseAction(f.action, mainFrame().event);
  const observed = await readGlobalDocumentParseIndex({
    namespace: f.owner.binding.scope,
    sourceId: f.job.sourceId,
    jobId: f.job.jobId,
  });
  const before = await f.store.read(f.job.jobId);
  await expect(rebuildDocumentParseIndex(observed)).rejects.toThrow(
    /registered-document-index-writer-unavailable/,
  );
  const resources = service.getDocumentParseIndexResources(f.owner.binding.scope);
  expect(resources.indexDocumentParseArtifact).toBe(f.registration!.indexDocumentParseArtifact);
  f.inference.integration.indexDocumentParseArtifact = resources.indexDocumentParseArtifact;
  await expect(rebuildDocumentParseIndex(observed)).rejects.toThrow(
    'mineru-index-not-ready:global-material-qualified-native-embedding-plan-unreleased',
  );
  expect(await f.store.read(f.job.jobId)).toEqual(before);
  observed.assertCurrent();
  expect(f.extraction.withEndpoint).not.toHaveBeenCalled();
  expect(f.inference.global).not.toHaveBeenCalled();
  expect(f.inference.project).not.toHaveBeenCalled();
  expect(
    await qualifyWriterEntries(
      'craft',
      indexedRows(f.job.sourceId).map((row) => row.craft_id),
    ),
  ).toHaveLength(2);
  expect(getDb().prepare('SELECT count(*) AS n FROM closure_vector_payload').get()).toEqual({
    n: 0,
  });
});

const emptyAdmission = (): VectorGenerationAdmission => ({
  projectIds: [],
  craftDocumentIds: [],
  craftCardIds: [],
  globalMaterials: [],
  maxSnapshotBytes: 64 * 1024 * 1024,
  maxPayloads: 128,
});
function nextOwner(f: { home: string; inference: ReturnType<typeof installModel> }, label: string) {
  return {
    ...f.inference.integration,
    selectionRevision: label,
    directory: path.join(f.home, label),
  };
}
async function emptyOutputMaterial() {
  const f = await retainedGlobal(['有实际旧分块的已发布材料。']);
  await service.runDocumentParseAction(f.action, mainFrame().event);
  await reindexMaterial(f.job.sourceId, { force: true });
  const material = getMaterialRow(f.job.sourceId)!;
  expect(material.chunkSpans.length).toBeGreaterThan(0);
  getDb()
    .prepare("UPDATE closure_material SET updated_at='2000-01-01T00:00:00Z' WHERE material_id=?")
    .run(f.job.sourceId);
  writeFileSync(path.join(f.roots.materialsRoot, derivedRelPathFor('retained.pdf')), '');
  const source = await captureVectorSource(null, [
    { domain: 'material', sourceId: f.job.sourceId },
  ]);
  return { ...f, source, material };
}

it('GN09 an unchanged explicitly captured empty native global inventory activates an actual zero-payload generation', async () => {
  const f = await library();
  bindGlobalMaterialOwner(f.owner);
  const inference = installModel(f.owner, f.home);
  const inventory = await f.owner.readDerivedIndexInventory();
  expect(inventory.materials).toEqual([]);
  expect(inventory.retainedJobs).toEqual([]);
  expect(inventory.currentDocumentParseLocators).toEqual([]);
  const next = {
    ...inference.integration,
    selectionRevision: 'empty-global-control',
    directory: path.join(f.home, 'empty-global-control'),
  };
  const target = prepareTargetVectorGeneration(next, emptyAdmission());
  const ready = await target.ready;
  expect(ready).toMatchObject({ state: 'qualified', originalUnits: 0, readbackPayloads: 0 });
  expect(await target.activate()).toMatchObject({
    state: 'active',
    activationCommitted: true,
    originalUnits: 0,
    readbackPayloads: 0,
  });
  inventory.assertCurrent();
  expect(getDb().prepare('SELECT count(*) AS n FROM closure_vector_payload').get()).toEqual({
    n: 0,
  });
  expect(inference.global).not.toHaveBeenCalled();
  expect(inference.project).not.toHaveBeenCalled();
});

it('GN10 an actual zero to one global registration after ready refuses activation without publishing a target', async () => {
  const f = await library();
  bindGlobalMaterialOwner(f.owner);
  const inference = installModel(f.owner, f.home);
  const inventory = await f.owner.readDerivedIndexInventory();
  expect(inventory.currentDocumentParseLocators).toEqual([]);
  const next = {
    ...inference.integration,
    selectionRevision: 'empty-to-one',
    directory: path.join(f.home, 'empty-to-one'),
  };
  const target = prepareTargetVectorGeneration(next, emptyAdmission());
  try {
    await target.ready;
    writeFileSync(path.join(f.roots.materialsRoot, 'added.txt'), 'actual added registration');
    const added = await ingestMaterial(
      { scope: 'global', projectId: null, materialsRoot: f.roots.materialsRoot },
      'added.txt',
    );
    if (!added.ok) throw new Error('empty-to-one-registration');
    upsertMaterialRow(added.material);
    expect(() => inventory.assertCurrent()).toThrow(/inventory-changed/);
    await expect(target.activate()).rejects.toThrow(/original-inventory-changed/);
    expect(publishedVectorIntegrationOwner()).toBe(inference.integration);
    expect(getDb().prepare('SELECT count(*) AS n FROM closure_craft_entry').get()).toEqual({
      n: 0,
    });
    expect(getMaterialRow(added.material.materialId)).not.toBeNull();
  } finally {
    await target.dispose();
  }
  expect(inference.global).not.toHaveBeenCalled();
  expect(inference.project).not.toHaveBeenCalled();
});

it('GN11 a genuine empty-output material COW publishes actual writer spans and derived state with its SQL projection', async () => {
  const f = await emptyOutputMaterial();
  const before = getDb()
    .prepare('SELECT * FROM closure_material WHERE material_id=?')
    .get(f.job.sourceId);
  const target = prepareTargetVectorGeneration(
    nextOwner(f, 'empty-material-state'),
    generationAdmission(f.source),
  );
  await target.ready;
  expect(
    getDb().prepare('SELECT * FROM closure_material WHERE material_id=?').get(f.job.sourceId),
  ).toEqual(before);
  const activated = await target.activate();
  expect(activated.readbackPayloads).toBe(0);
  const current = getMaterialRow(f.job.sourceId)!;
  expect(current.chunkSpans).toEqual([]);
  expect(current.contentHash).toBe(f.material.contentHash);
  expect(current.sourceByteHash).toBe(f.material.sourceByteHash);
  expect(current.provenance).toEqual(f.material.provenance);
  expect(current.scope).toBe('global');
  expect(
    getDb()
      .prepare('SELECT count(*) AS n FROM closure_global_material_chunk WHERE material_id=?')
      .get(f.job.sourceId),
  ).toEqual({ n: 0 });
  expect(
    getDb()
      .prepare('SELECT updated_at FROM closure_material WHERE material_id=?')
      .get(f.job.sourceId),
  ).not.toEqual({ updated_at: '2000-01-01T00:00:00Z' });
  expect(f.inference.global).not.toHaveBeenCalled();
  expect(f.inference.project).not.toHaveBeenCalled();
});

it('GN12 material live-state CAS preserves a concurrent actual curation update after an empty-output target is ready', async () => {
  const f = await emptyOutputMaterial();
  const rows = getDb()
    .prepare('SELECT * FROM closure_global_material_chunk WHERE material_id=? ORDER BY chunk_id')
    .all(f.job.sourceId);
  const target = prepareTargetVectorGeneration(
    nextOwner(f, 'material-cas'),
    generationAdmission(f.source),
  );
  try {
    await target.ready;
    getDb()
      .prepare("UPDATE closure_material SET name='concurrent actual curation' WHERE material_id=?")
      .run(f.job.sourceId);
    await expect(target.activate()).rejects.toThrow(/publication-cas-changed/);
    expect(getMaterialRow(f.job.sourceId)!.name).toBe('concurrent actual curation');
    expect(getMaterialRow(f.job.sourceId)!.chunkSpans).toEqual(f.material.chunkSpans);
    expect(
      getDb()
        .prepare(
          'SELECT * FROM closure_global_material_chunk WHERE material_id=? ORDER BY chunk_id',
        )
        .all(f.job.sourceId),
    ).toEqual(rows);
    expect(publishedVectorIntegrationOwner()).toBe(f.inference.integration);
  } finally {
    await target.dispose();
  }
});

it('GN13 a persisted foreign namespace proof is preserved by a real empty-output source replacement', async () => {
  const f = await emptyOutputMaterial();
  const row = getDb()
    .prepare(
      'SELECT chunk_id AS craft_id,source_proof_json FROM closure_global_material_chunk WHERE material_id=? LIMIT 1',
    )
    .get(f.job.sourceId) as { craft_id: string; source_proof_json: string };
  const corrupt = JSON.parse(row.source_proof_json);
  corrupt.refs[0].globalMaterialOwner.scope.libraryGeneration++;
  const proof = JSON.stringify(corrupt);
  getDb()
    .prepare('UPDATE closure_global_material_chunk SET source_proof_json=? WHERE chunk_id=?')
    .run(proof, row.craft_id);
  const target = prepareTargetVectorGeneration(
    nextOwner(f, 'foreign-proof-control'),
    generationAdmission(f.source),
  );
  await target.ready;
  await target.activate();
  expect(
    getDb()
      .prepare('SELECT source_proof_json FROM closure_global_material_chunk WHERE chunk_id=?')
      .get(row.craft_id),
  ).toEqual({ source_proof_json: proof });
  expect(f.inference.global).not.toHaveBeenCalled();
  expect(f.inference.project).not.toHaveBeenCalled();
});

it('GN14 a retained blank page inventory with nonempty archive markdown completes without fabricated numeric readiness', async () => {
  const f = await retainedGlobal(
    [],
    'Retained document metadata; the structured page contains no text blocks.',
  );
  const result = await service.runDocumentParseAction(f.action, mainFrame().event);
  expect(result.jobs[0]).toMatchObject({
    status: 'completed',
    coverage: 'complete',
    stages: { index: 'done' },
  });
  const rows = indexedRows(f.job.sourceId);
  expect(rows).toHaveLength(1);
  expect(rows[0]!.content_hash).toBeNull();
  expect(
    await hasCurrentVectorProjection('craft', rows[0]!.craft_id, VECTOR_POLICIES.documentParse),
  ).toBe(false);
  const observed = await readGlobalDocumentParseIndex({
    namespace: f.owner.binding.scope,
    sourceId: f.job.sourceId,
    jobId: f.job.jobId,
  });
  await assertDocumentParseIndexReadback(observed);
  expect(f.inference.global).not.toHaveBeenCalled();
  expect(f.inference.project).not.toHaveBeenCalled();
});

it('GN15 whitespace-only retained blocks remain unsupported while complete parse coverage stays true', async () => {
  const f = await retainedGlobal(
    ['   \n\t'],
    'Retained markdown; structured blocks contain only whitespace.',
  );
  const result = await service.runDocumentParseAction(f.action, mainFrame().event);
  expect(result.jobs[0]).toMatchObject({
    status: 'failed',
    coverage: 'complete',
    reason: 'mineru-index-region-or-block-resource-unavailable',
    stages: { execution: 'done', fetch: 'done', persist: 'done', import: 'done', index: 'failed' },
  });
  expect(indexedRows(f.job.sourceId)).toHaveLength(1);
  const observed = await readGlobalDocumentParseIndex({
    namespace: f.owner.binding.scope,
    sourceId: f.job.sourceId,
    jobId: f.job.jobId,
  });
  await expect(assertDocumentParseIndexReadback(observed)).rejects.toThrow(
    /region-or-block-resource-unavailable/,
  );
  expect(f.inference.global).not.toHaveBeenCalled();
  expect(f.inference.project).not.toHaveBeenCalled();
});

it('GN16 the public same-registration writer repairs real blank inventory and exact-job readback rejects persisted proof corruption', async () => {
  const f = await retainedGlobal(
    [],
    'Retained document metadata; the structured page contains no text blocks.',
  );
  await service.runDocumentParseAction(f.action, mainFrame().event);
  const observed = await readGlobalDocumentParseIndex({
    namespace: f.owner.binding.scope,
    sourceId: f.job.sourceId,
    jobId: f.job.jobId,
  });
  const resources = service.getDocumentParseIndexResources(f.owner.binding.scope);
  f.inference.integration.indexDocumentParseArtifact = resources.indexDocumentParseArtifact;
  const row = indexedRows(f.job.sourceId)[0]!;
  getDb().prepare('DELETE FROM closure_craft_entry WHERE craft_id=?').run(row.craft_id);
  await expect(assertDocumentParseIndexReadback(observed)).rejects.toThrow(/readback/);
  await rebuildDocumentParseIndex(observed);
  await assertDocumentParseIndexReadback(observed);
  getDb()
    .prepare('UPDATE closure_craft_entry SET source_proof_json=NULL WHERE craft_id=?')
    .run(row.craft_id);
  await rebuildDocumentParseIndex(observed);
  await assertDocumentParseIndexReadback(observed);
  const actual = indexedRows(f.job.sourceId)[0]!,
    corrupt = JSON.parse(actual.source_proof_json);
  corrupt.documentParse.jobId = 'persisted-unadmitted-job';
  getDb()
    .prepare('UPDATE closure_craft_entry SET source_proof_json=? WHERE craft_id=?')
    .run(JSON.stringify(corrupt), actual.craft_id);
  await expect(assertDocumentParseIndexReadback(observed)).rejects.toThrow(/readback/);
  expect(f.inference.global).not.toHaveBeenCalled();
  expect(f.inference.project).not.toHaveBeenCalled();
});

it('GN17 actually empty retained markdown preserves complete extraction but refuses native material import before indexing', async () => {
  const f = await retainedGlobal([]);
  const result = await service.runDocumentParseAction(f.action, mainFrame().event);
  expect(result.jobs[0]).toMatchObject({
    status: 'failed',
    coverage: 'complete',
    reason: 'mineru-artifact-import-failed',
    stages: {
      execution: 'done',
      fetch: 'done',
      persist: 'done',
      import: 'failed',
      index: 'pending',
    },
  });
  expect(indexedRows(f.job.sourceId)).toEqual([]);
  expect(f.inference.global).not.toHaveBeenCalled();
  expect(f.inference.project).not.toHaveBeenCalled();
  expect(f.extraction.withEndpoint).not.toHaveBeenCalled();
});

// Actual API-v2 issuer + actual Task9 runtime/provider. Only physical model
// verification/loading/inference is controlled, as in Task2's released fixture.
import { LocalEmbeddingRuntime } from '@closure/pi-runtime-host/model/localEmbedding/runtime';
import { LocalEmbeddingProvider } from '@closure/pi-runtime-host/model/localEmbedding/provider';
import { createFileRunBudgetPlanStore } from '@closure/pi-runtime-host/runtime/piDurable/runPlanStore';
const heldActions: Array<{
  action: GlobalMaterialDerivedIndexAction;
  raw?: TargetVectorGeneration;
  bound?: TargetVectorGeneration;
}> = [];
const nativeModels: Array<{ runtime: LocalEmbeddingRuntime }> = [];
async function numericModel(
  f: { home: string; owner: GlobalMaterialOwnerRuntime },
  resources = createLocalResources(),
  label = 'native-numeric-v1',
  payload = 'a',
  dimension: EmbeddingDimension = 128,
) {
  const selection: LocalEmbeddingSelection = {
    mode: 'local',
    selectionRevision: label,
    dimension,
    build: {
      transformers: '4.3.2',
      ort: '1.31.1',
      platform: 'win32',
      arch: 'x64',
      provider: 'cpu',
      nativePayloadSha256: payload.repeat(64),
    },
  };
  const session: BackendSession = {
    runtimeBuild: selection.build,
    infer: vi.fn(async (inputs) =>
      inputs.map(() => Array.from({ length: 768 }, (_, i) => (i === 0 ? 1 : 0))),
    ),
    dispose: vi.fn(async () => {}),
  };
  const runtime = new LocalEmbeddingRuntime({
    directory: path.join(f.home, label + '-model'),
    selection,
    resources,
    backend: {
      async load() {
        return session;
      },
    },
    verify: async (directory) => ({ directory, assertUnchanged: async () => {} }),
  });
  nativeModels.push({ runtime });
  const provider = new LocalEmbeddingProvider(runtime),
    identity = runtime.identity;
  const global = vi.fn<GlobalMaterialEmbeddingPort>((context, inputs) =>
    provider.embed(context, inputs),
  );
  const integration: VectorIntegrationOwner = {
    directory: path.join(f.home, label + '-vectors'),
    provider,
    selectionRevision: label,
    resources,
    assertCurrent() {
      f.owner.captureReadWitness().assertCurrent();
      runtime.assertCurrent(identity.epoch, identity.selectionRevision);
    },
    unload: () => runtime.unload(),
    embedGlobalMaterial: global,
    documentParseIndexRead: readGlobalDocumentParseIndex,
    indexDocumentParseArtifact: service.getDocumentParseIndexResources(f.owner.binding.scope)
      .indexDocumentParseArtifact,
  };
  await runtime.prepareLoad({
    projectId: 'settings',
    requestId: 'explicit-test-load',
    logicalQueryId: 'explicit-test-load',
    indexGeneration: 'explicit-test-load',
    selectionRevision: label,
    priority: 'foreground',
  });
  return { runtime, provider, session, integration, global };
}
function nativePolicy(home: string) {
  mkdirSync(path.join(home, '.closure'), { recursive: true });
  const file = path.join(home, '.closure', 'run-budget-plans.json');
  const save = (ceilingTokens: number) =>
    writeFileSync(
      file,
      JSON.stringify({ schema: 1, plans: { 'explicit-global-test': { ceilingTokens } } }),
    );
  save(10000);
  return { save, plans: createFileRunBudgetPlanStore(home, () => {}) };
}
async function ordinaryNumeric(many = false) {
  const f = await library();
  bindGlobalMaterialOwner(f.owner);
  const body = many
    ? Array.from(
        { length: MAX_BATCH + 1 },
        (_, i) => `第${i + 1}章 实际材料\n\n真实全局材料𠮷🙂按UTF16分块。`,
      ).join('\n\n')
    : '实际全局材料的数值读回。';
  const sourcePath = path.join(f.roots.materialsRoot, 'ordinary.txt');
  writeFileSync(sourcePath, body);
  const ingested = await ingestMaterial(
    { scope: 'global', projectId: null, materialsRoot: f.roots.materialsRoot },
    'ordinary.txt',
  );
  if (!ingested.ok) throw new Error('numeric-fixture-ingest');
  upsertMaterialRow(ingested.material);
  const model = await numericModel(f);
  installVectorIntegration(model.integration);
  const source = await captureVectorSource(null, [
    { domain: 'material', sourceId: ingested.material.materialId },
  ]);
  return {
    ...f,
    body,
    sourcePath,
    material: ingested.material,
    source,
    model,
    policy: nativePolicy(f.home),
  };
}
async function issued(
  f: { owner: GlobalMaterialOwnerRuntime; home: string },
  source: GlobalMaterialDerivedIndexInput['sources'],
  modelOwner: VectorIntegrationOwner,
  policy = nativePolicy(f.home),
  signal?: AbortSignal,
) {
  const action = await admitGlobalMaterialDerivedIndex({
    capture: f.owner.captureAuthorizationForMainFrame(mainFrame().event),
    sources: source,
    modelOwner,
    plans: policy.plans,
    runPlan: { planId: 'explicit-global-test' },
    signal,
  });
  heldActions.push({ action });
  return action;
}
async function release(action: GlobalMaterialDerivedIndexAction) {
  const owned = heldActions.find((item) => item.action === action);
  if (owned?.raw && !owned.bound) {
    await owned.raw.dispose();
    delete owned.raw;
  }
  await action.close();
  const i = heldActions.findIndex((item) => item.action === action);
  if (i >= 0) heldActions.splice(i, 1);
}
async function prepareHeldTarget(
  action: GlobalMaterialDerivedIndexAction,
  owner: VectorIntegrationOwner,
  admission: VectorGenerationAdmission,
  signal?: AbortSignal,
  beforeBind?: () => void,
) {
  const owned = heldActions.find((item) => item.action === action);
  if (!owned) throw new Error('numeric-action-not-owned');
  try {
    await runGlobalMaterialDerivedIndex(action, async () => {
      owned.raw = prepareTargetVectorGeneration(owner, admission, signal);
      try {
        beforeBind?.();
        owned.bound = action.bindTarget(owned.raw);
      } catch (primary) {
        try {
          await owned.raw.dispose();
          delete owned.raw;
        } catch (cleanup) {
          throw new AggregateError([primary, cleanup], 'numeric-target-bind-cleanup-failed', {
            cause: cleanup,
          });
        }
        throw primary;
      }
    });
    if (!owned.bound) throw new Error('numeric-target-not-bound');
    return owned.bound;
  } catch (primary) {
    if (owned.bound)
      try {
        await owned.bound.dispose();
      } catch (cleanup) {
        throw new AggregateError([primary, cleanup], 'numeric-target-cancellation-cleanup-failed', {
          cause: cleanup,
        });
      }
    throw primary;
  }
}
function materialRows(id: string) {
  return getDb()
    .prepare(
      "SELECT chunk_id AS craft_id,body_text,content_hash FROM closure_global_material_chunk WHERE material_id=? AND json_extract(source_proof_json,'$.refs[0].sourceId')=? ORDER BY chunk_id",
    )
    .all(id, id) as Array<{ craft_id: string; body_text: string; content_hash: string | null }>;
}
async function currentNumericRows(
  rows: Array<{ craft_id: string }>,
  policy: typeof VECTOR_POLICIES.materials | typeof VECTOR_POLICIES.documentParse,
) {
  expect(rows.length).toBeGreaterThan(0);
  const ends = rows.length > 1 ? [rows[0]!, rows.at(-1)!] : rows;
  for (const row of ends)
    expect(await hasCurrentVectorProjection('craft', row.craft_id, policy)).toBe(true);
  expect(
    await qualifyWriterEntries(
      'craft',
      ends.map((row) => row.craft_id),
    ),
  ).toHaveLength(ends.length);
}

let ordinaryBatchFixture: Awaited<ReturnType<typeof ordinaryNumeric>> | undefined;
let ordinaryBatchAction: GlobalMaterialDerivedIndexAction | undefined;
beforeEach(async (context) => {
  ordinaryBatchFixture = undefined;
  ordinaryBatchAction = undefined;
  if (context.task.name.startsWith('GN18')) ordinaryBatchFixture = await ordinaryNumeric(true);
});
beforeEach(async () => {
  if (ordinaryBatchFixture) {
    const f = ordinaryBatchFixture;
    ordinaryBatchAction = await issued(
      f,
      [{ source: f.source.refs[0]! }],
      f.model.integration,
      f.policy,
    );
  }
});
it('GN18 real native ordinary action publishes more than MAX_BATCH numeric chunks into SQLite and Lance with current source readback', async () => {
  const f = ordinaryBatchFixture!;
  const action = ordinaryBatchAction!;
  try {
    await runGlobalMaterialDerivedIndex(action, async () => {
      const result = await reindexMaterial(f.material.materialId, { force: true });
      expect(result.outcome).toBe('written');
      expect(result.chunkCount).toBeGreaterThan(MAX_BATCH);
      const rows = materialRows(f.material.materialId);
      expect(rows).toHaveLength(result.chunkCount);
      expect(rows.every((row) => row.content_hash !== null)).toBe(true);

      const spans = getMaterialRow(f.material.materialId)!.chunkSpans;
      const derived = readFileSync(
        path.join(f.roots.materialsRoot, derivedRelPathFor('ordinary.txt')),
        'utf8',
      );
      for (const span of spans!)
        expect(
          rows.some((row) => row.body_text === derived.slice(span.charStart, span.charEnd)),
        ).toBe(true);
      const calls = f.model.global.mock.calls;
      expect(calls.length).toBeGreaterThan(1);
      expect(calls.every(([, inputs]) => inputs.length <= MAX_BATCH)).toBe(true);
      expect(new Set(calls.map(([context]) => context.requestId)).size).toBe(calls.length);
      console.info(
        'NUMERIC_BATCH_ACK',
        JSON.stringify({ chunks: rows.length, batches: calls.map(([, inputs]) => inputs.length) }),
      );
    });
  } finally {
    await release(action);
  }
  expect(
    await hasCurrentVectorProjection(
      'craft',
      materialRows(f.material.materialId)[0]!.craft_id,
      VECTOR_POLICIES.materials,
    ),
  ).toBe(true);
  expect(
    getDb()
      .prepare(
        'SELECT count(*) AS n FROM closure_vector_payload WHERE retired=0 AND owner_hash IS NOT NULL',
      )
      .get(),
  ).toEqual({ n: materialRows(f.material.materialId).length });
});

it('GN19 real retained parsed action batches numeric blocks through the same registered writer and exact native reader', async () => {
  const { f, model, locator, observation, before, action } = parsedFixture!;
  try {
    await runGlobalMaterialDerivedIndex(action, async () => {
      await assertDocumentParseIndexReadback(observation);
    });
  } finally {
    await release(action);
  }
  expect(await f.store.read(f.job.jobId)).toEqual(before);
  (await readGlobalDocumentParseIndex(locator)).assertCurrent();
  expect(indexedRows(f.job.sourceId).filter((row) => row.body_text !== '')).toHaveLength(
    MAX_BATCH + 1,
  );
  expect(model.global.mock.calls.map(([, inputs]) => inputs.length)).toEqual([MAX_BATCH, 1]);
  expect(f.extraction.withEndpoint).not.toHaveBeenCalled();
});

it('GN20 held native action survives ready then late activation and publishes actual ordinary numeric COW only once', async () => {
  const { f, next, action, staged } = switchTargetFixture!;
  try {
    expect((await staged.ready).state).toBe('qualified');
    action.assertCurrent();
    expect(materialRows(f.material.materialId)).toEqual(f.oldRows);
    expect((await staged.activate()).activationCommitted).toBe(true);
    await currentNumericRows(materialRows(f.material.materialId), VECTOR_POLICIES.materials);
    const bindings = getDb()
      .prepare('SELECT binding_json,retired FROM closure_vector_payload ORDER BY payload_key')
      .all() as Array<{ binding_json: string; retired: number }>;
    expect(
      bindings.some((row) => row.retired === 1 && JSON.parse(row.binding_json).dimension === 128),
    ).toBe(true);
    expect(
      bindings
        .filter((row) => row.retired === 0)
        .every((row) => JSON.parse(row.binding_json).dimension === 256),
    ).toBe(true);
  } finally {
    await release(action);
  }
  expect(publishedVectorIntegrationOwner()).toBe(next.integration);
});

it('GN21 held native action keeps ready staging private until explicit late dispose and joins actual model resources', async () => {
  const f = await ordinaryNumeric(),
    next = await numericModel(f, f.model.integration.resources, 'native-dispose');
  const admission = generationAdmission(f.source),
    action = await issued(f, admission.globalMaterials!, next.integration, f.policy);
  const staged = await prepareHeldTarget(action, next.integration, admission);
  await staged.ready;
  action.assertCurrent();
  expect(materialRows(f.material.materialId)).toHaveLength(0);
  await release(action);
  expect(publishedVectorIntegrationOwner()).toBe(f.model.integration);
  expect(materialRows(f.material.materialId)).toHaveLength(0);
  expect(next.session.dispose).toHaveBeenCalledOnce();
  await f.model.integration.resources.drain();
});

it('GN22 actual policy mutation after numeric target ready refuses late activation without live SQL publication', async () => {
  const f = await ordinaryNumeric(),
    next = await numericModel(f, f.model.integration.resources, 'policy-change');
  const admission = generationAdmission(f.source),
    action = await issued(f, admission.globalMaterials!, next.integration, f.policy);
  const staged = await prepareHeldTarget(action, next.integration, admission);
  try {
    await staged.ready;
    f.policy.save(9999);
    await expect(staged.activate()).rejects.toThrow(/model-plan-changed/);
    expect(materialRows(f.material.materialId)).toHaveLength(0);
  } finally {
    await release(action);
  }
  expect(publishedVectorIntegrationOwner()).toBe(f.model.integration);
});

it('GN23 actual raw source edit after numeric ready refuses late activation and keeps old namespace projection', async () => {
  const f = await ordinaryNumeric(),
    next = await numericModel(f, f.model.integration.resources, 'source-change');
  const admission = generationAdmission(f.source),
    action = await issued(f, admission.globalMaterials!, next.integration, f.policy);
  const staged = await prepareHeldTarget(action, next.integration, admission);
  try {
    await staged.ready;
    writeFileSync(f.sourcePath, 'changed raw original');
    await expect(staged.activate()).rejects.toThrow(/source|inventory/);
    expect(materialRows(f.material.materialId)).toHaveLength(0);
  } finally {
    await release(action);
  }
  expect(publishedVectorIntegrationOwner()).toBe(f.model.integration);
});

it('GN24 failed actual target unload retains cleanup state and explicit same-target disposal retry settles without publication', async () => {
  const f = await ordinaryNumeric(),
    next = await numericModel(f, f.model.integration.resources, 'cleanup-retry');
  const unload = next.integration.unload;
  let tries = 0;
  next.integration.unload = async () => {
    if (++tries === 1) throw new Error('controlled-owned-unload-failed');
    await unload();
  };
  const admission = generationAdmission(f.source),
    action = await issued(f, admission.globalMaterials!, next.integration, f.policy);
  const staged = await prepareHeldTarget(action, next.integration, admission);
  await staged.ready;
  await expect(release(action)).rejects.toThrow(/retirement-incomplete/);
  expect(staged.receipt).toMatchObject({ state: 'cleanup-failed', activationCommitted: false });
  expect(vectorIntegrationAvailable()).toBe(true);
  await release(action);
  expect(tries).toBe(2);
  expect(next.session.dispose).toHaveBeenCalledOnce();
  expect(materialRows(f.material.materialId)).toHaveLength(0);
  expect(publishedVectorIntegrationOwner()).toBe(f.model.integration);
});

it('GN25 postcommit old cleanup failure keeps actual active pointer and explicit disposal retry never recommits SQL', async () => {
  const f = await ordinaryNumeric(),
    next = await numericModel(f, f.model.integration.resources, 'postcommit-retry');
  const unload = f.model.integration.unload;
  let tries = 0;
  f.model.integration.unload = async () => {
    if (++tries === 1) throw new Error('controlled-old-unload-failed');
    await unload();
  };
  const admission = generationAdmission(f.source),
    action = await issued(f, admission.globalMaterials!, next.integration, f.policy);
  const staged = await prepareHeldTarget(action, next.integration, admission);
  await staged.ready;
  await expect(staged.activate()).rejects.toThrow(/retirement-incomplete/);
  expect(staged.receipt.activationCommitted).toBe(true);
  expect(publishedVectorIntegrationOwner()).toBe(next.integration);
  const committed = getDb()
    .prepare('SELECT * FROM closure_global_material_chunk ORDER BY chunk_id')
    .all();
  expect(committed.length).toBeGreaterThan(0);
  const changes = getDb().prepare('SELECT total_changes() AS n').get(),
    payloads = getDb().prepare('SELECT * FROM closure_vector_payload ORDER BY payload_key').all();
  await release(action);
  expect(tries).toBe(2);
  expect(
    getDb().prepare('SELECT * FROM closure_global_material_chunk ORDER BY chunk_id').all(),
  ).toEqual(committed);
  expect(getDb().prepare('SELECT total_changes() AS n').get()).toEqual(changes);
  expect(
    getDb().prepare('SELECT * FROM closure_vector_payload ORDER BY payload_key').all(),
  ).toEqual(payloads);
  expect(publishedVectorIntegrationOwner()).toBe(next.integration);
  expect(vectorIntegrationAvailable()).toBe(false);
  expect(f.model.session.dispose).toHaveBeenCalledOnce();
  expect(next.session.dispose).not.toHaveBeenCalled();
});

it('GN26 actual terminal close failure preserves the same owner and an explicit retry rejoins only incomplete cleanup', async () => {
  const f = await ordinaryNumeric(),
    action = await issued(f, [{ source: f.source.refs[0]! }], f.model.integration, f.policy);
  await runGlobalMaterialDerivedIndex(action, async () => {
    await reindexMaterial(f.material.materialId, { force: true });
  });
  await release(action);
  const unload = f.model.integration.unload;
  let tries = 0;
  f.model.integration.unload = async () => {
    if (++tries === 1) throw new Error('controlled-terminal-unload-failed');
    await unload();
  };
  let barrierCalls = 0;
  const barrier = async () => {
    f.owner.captureReadWitness().assertCurrent();
    barrierCalls++;
  };
  await expect(closeVectorIntegration(barrier)).rejects.toThrow(/close-incomplete/);
  expect(publishedVectorIntegrationOwner()).toBe(f.model.integration);
  expect(vectorIntegrationAvailable()).toBe(false);
  await closeVectorIntegration(barrier);
  expect(barrierCalls).toBe(1);
  expect(tries).toBe(2);
  expect(f.model.session.dispose).toHaveBeenCalledOnce();
  expect(publishedVectorIntegrationOwner()).toBeUndefined();
});

it('GN27 native cancellation after numeric ready prevents activation and joins the same unpublished target', async () => {
  const f = await ordinaryNumeric(),
    next = await numericModel(f, f.model.integration.resources, 'native-cancel');
  const admission = generationAdmission(f.source),
    abort = new AbortController(),
    action = await issued(f, admission.globalMaterials!, next.integration, f.policy, abort.signal);
  const staged = await prepareHeldTarget(action, next.integration, admission, abort.signal);
  await staged.ready;
  abort.abort(new Error('exact-native-cancellation'));
  await expect(staged.activate()).rejects.toThrow(/exact-native-cancellation|action-released/);
  await release(action);
  expect(materialRows(f.material.materialId)).toHaveLength(0);
  expect(publishedVectorIntegrationOwner()).toBe(f.model.integration);
  expect(next.session.dispose).toHaveBeenCalledOnce();
});

it('GN28 actual selected runtime replacement after ready refuses activation and cannot revive an obsolete model epoch', async () => {
  const f = await ordinaryNumeric(),
    next = await numericModel(f, f.model.integration.resources, 'native-selection');
  const admission = generationAdmission(f.source),
    action = await issued(f, admission.globalMaterials!, next.integration, f.policy);
  const staged = await prepareHeldTarget(action, next.integration, admission);
  try {
    await staged.ready;
    await next.runtime.unload();
    await expect(staged.activate()).rejects.toThrow();
    expect(materialRows(f.material.materialId)).toHaveLength(0);
  } finally {
    await release(action);
  }
  expect(publishedVectorIntegrationOwner()).toBe(f.model.integration);
});

it('GN29 native admission refuses absent explicit policy and project membership without dispatching or changing global SQL', async () => {
  const f = await ordinaryNumeric(),
    capture = f.owner.captureAuthorizationForMainFrame(mainFrame().event);
  const base = {
    capture,
    sources: [{ source: f.source.refs[0]! }],
    modelOwner: f.model.integration,
    plans: f.policy.plans,
  };
  await expect(
    admitGlobalMaterialDerivedIndex({ ...base, runPlan: { planId: 'missing-global-policy' } }),
  ).rejects.toThrow(/plan-unresolvable/);
  const source = {
    ...f.source.refs[0]!,
    work: { namespace: 'project' as const, workId: 'foreign-work', registryId: 'foreign-registry' },
  };
  await expect(
    admitGlobalMaterialDerivedIndex({
      ...base,
      sources: [{ source }],
      runPlan: { planId: 'explicit-global-test' },
    }),
  ).rejects.toThrow(/source-unqualified/);
  expect(f.model.session.infer).not.toHaveBeenCalled();
  expect(materialRows(f.material.materialId)).toHaveLength(0);
});

it('GN30 retained parsed native COW uses the actual held issuer and registered writer through delayed target activation', async () => {
  const { f, action, locator, staged } = parsedFixture!;
  if (!staged) throw new Error('parsed-cow-fixture-required');
  try {
    await staged.ready;
    action.assertCurrent();
    await staged.activate();
    await assertDocumentParseIndexReadback(await readGlobalDocumentParseIndex(locator));
  } finally {
    await release(action);
  }
  expect(f.extraction.withEndpoint).not.toHaveBeenCalled();
});

async function prepareParsedNumeric(cow: boolean, count = MAX_BATCH + 1, legacy = false) {
  const f = await retainedGlobal(
    cow
      ? ['实际保留解析正文。']
      : Array.from({ length: count }, (_, i) => `保留的实际解析块${i}。`),
  );
  // Start from a genuinely failed resource admission AFTER retained import.
  // The existing controlled physical-runtime port refuses before index entry;
  // no writer, native store, publication proof or successful result is replaced.
  const beforeIndex = f.extraction.beforeIndex;
  f.extraction.beforeIndex = async () => {
    throw new Error(
      'mineru-index-not-ready:global-material-qualified-native-embedding-plan-unreleased',
    );
  };
  try {
    const result = await service.runDocumentParseAction(f.action, mainFrame().event);
    expect(result.jobs[0]).toMatchObject({
      status: 'failed',
      stages: {
        execution: 'done',
        fetch: 'done',
        persist: 'done',
        import: 'done',
        index: 'failed',
      },
    });
  } finally {
    f.extraction.beforeIndex = beforeIndex;
  }
  if (legacy) {
    const job = structuredClone((await f.store.read(f.job.jobId))!);
    delete job.publicationIntent!.globalPublicationRequestId;
    await f.store.write(job, job.version, () => f.owner.captureReadWitness().assertCurrent());
  }
  await retireVectorIntegration(f.inference.integration);
  const model = await numericModel(f);
  installVectorIntegration(model.integration);
  const locator = {
    namespace: f.owner.binding.scope,
    sourceId: f.job.sourceId,
    jobId: f.job.jobId,
  };
  const observation = await readGlobalDocumentParseIndex(locator),
    source = await captureVectorSource(null, [{ domain: 'material', sourceId: f.job.sourceId }]);
  const before = await f.store.read(f.job.jobId),
    next = cow ? await numericModel(f, model.integration.resources, 'parsed-cow') : undefined;
  const admission = generationAdmission(source, locator);
  return { f, model, locator, observation, before, next, admission };
}
let parsedFixture:
  | (Awaited<ReturnType<typeof prepareParsedNumeric>> & {
      action: GlobalMaterialDerivedIndexAction;
      staged?: TargetVectorGeneration;
    })
  | undefined;
let parsedPreparation: Awaited<ReturnType<typeof prepareParsedNumeric>> | undefined;
beforeEach(async (context) => {
  parsedFixture = undefined;
  parsedPreparation = undefined;
  if (context.task.name.startsWith('GN19')) parsedPreparation = await prepareParsedNumeric(false);
  if (context.task.name.startsWith('GN30')) parsedPreparation = await prepareParsedNumeric(true);
  if (context.task.name.startsWith('GN35'))
    parsedPreparation = await prepareParsedNumeric(false, 1);
  if (context.task.name.startsWith('GN45'))
    parsedPreparation = await prepareParsedNumeric(false, 1, true);
  if (context.task.name.startsWith('GN48')) parsedPreparation = await prepareParsedNumeric(false);
  if (context.task.name.startsWith('GN49') || context.task.name.startsWith('GN50'))
    parsedPreparation = await prepareParsedNumeric(true);
  if (/^GN5[1-4] /.test(context.task.name))
    parsedPreparation = await prepareParsedNumeric(false, 1);
});

beforeEach(async () => {
  if (parsedPreparation) {
    const prepared = parsedPreparation;
    const action = await issued(
      prepared.f,
      prepared.admission.globalMaterials!,
      prepared.next?.integration ?? prepared.model.integration,
    );
    parsedFixture = { ...prepared, action };
  }
});

beforeEach(async () => {
  if (!parsedFixture) return;
  const prepared = parsedFixture;
  if (prepared.next) {
    prepared.staged = await prepareHeldTarget(
      prepared.action,
      prepared.next!.integration,
      prepared.admission,
    );
  } else {
    await runGlobalMaterialDerivedIndex(prepared.action, async () =>
      rebuildDocumentParseIndex(prepared.observation),
    );
  }
}, 30_000);
beforeEach(async () => {
  if (parsedFixture?.staged) await parsedFixture.staged.ready;
}, 30_000);

let proofFixture: Awaited<ReturnType<typeof retainedGlobal>> | undefined;
beforeEach(async (context) => {
  proofFixture = undefined;
  if (context.task.name.startsWith('GN31')) {
    proofFixture = await retainedGlobal(['真实发布后的解析证明。']);
    await service.runDocumentParseAction(proofFixture.action, mainFrame().event);
  }
});
it('GN31 actual derived chunk bookkeeping preserves parsed source proof but curation and provided wrong publication ID still refuse', async () => {
  const f = proofFixture!,
    locator = { namespace: f.owner.binding.scope, sourceId: f.job.sourceId, jobId: f.job.jobId };
  const observed = await readGlobalDocumentParseIndex(locator);
  expect(observed.globalPublicationRequestId).toBe(
    observed.job.publicationIntent!.globalPublicationRequestId,
  );
  expect(
    f.owner
      .readRetainedParserOriginals('retained.pdf')
      .filter((original) => original.locator.requestId === observed.globalPublicationRequestId),
  ).toHaveLength(1);
  await reindexMaterial(f.job.sourceId, { force: true });
  expect(getMaterialRow(f.job.sourceId)!.chunkSpans.length).toBeGreaterThan(0);
  observed.assertCurrent();
  const name = getMaterialRow(f.job.sourceId)!.name;
  getDb()
    .prepare('UPDATE closure_material SET name=? WHERE material_id=?')
    .run('changed author name', f.job.sourceId);
  expect(() => observed.assertCurrent()).toThrow(/native-publication-changed/);
  getDb()
    .prepare('UPDATE closure_material SET name=? WHERE material_id=?')
    .run(name, f.job.sourceId);
  observed.assertCurrent();
  const job = (await f.store.read(f.job.jobId))!;
  await f.store.write(
    {
      ...job,
      publicationIntent: {
        ...job.publicationIntent!,
        globalPublicationRequestId: 'provided-wrong-native-request',
      },
    },
    job.version,
    () => f.owner.captureReadWitness().assertCurrent(),
  );
  await expect(readGlobalDocumentParseIndex(locator)).rejects.toThrow(
    /global-publication-request-mismatch/,
  );
  expect(f.inference.global).not.toHaveBeenCalled();
  expect(f.inference.project).not.toHaveBeenCalled();
  expect(f.extraction.withEndpoint).not.toHaveBeenCalled();
});

let switchFixture:
  | (Awaited<ReturnType<typeof ordinaryNumeric>> & { oldRows: ReturnType<typeof materialRows> })
  | undefined;
let switchTargetFixture:
  | {
      f: NonNullable<typeof switchFixture>;
      next: Awaited<ReturnType<typeof numericModel>>;
      action: GlobalMaterialDerivedIndexAction;
      staged: TargetVectorGeneration;
    }
  | undefined;
beforeEach(async (context) => {
  switchFixture = undefined;
  switchTargetFixture = undefined;
  if (context.task.name.startsWith('GN20')) {
    const f = await ordinaryNumeric(),
      action = await issued(f, [{ source: f.source.refs[0]! }], f.model.integration, f.policy);
    try {
      await runGlobalMaterialDerivedIndex(action, async () => {
        await reindexMaterial(f.material.materialId, { force: true });
      });
    } finally {
      await release(action);
    }
    switchFixture = { ...f, oldRows: materialRows(f.material.materialId) };
  }
});
beforeEach(async () => {
  if (switchFixture) {
    const f = switchFixture,
      next = await numericModel(f, f.model.integration.resources, 'native-numeric-v2', 'b', 256);
    const admission = generationAdmission(f.source),
      action = await issued(f, admission.globalMaterials!, next.integration, f.policy);
    const staged = await prepareHeldTarget(action, next.integration, admission);
    switchTargetFixture = { f, next, action, staged };
  }
});
beforeEach(async () => {
  if (switchTargetFixture) await switchTargetFixture.staged.ready;
});
it('GN32 actual global owner maintenance after numeric ready revokes the held action before any late publication', async () => {
  const f = await ordinaryNumeric(),
    next = await numericModel(f, f.model.integration.resources, 'owner-change');
  const admission = generationAdmission(f.source),
    action = await issued(f, admission.globalMaterials!, next.integration, f.policy);
  const staged = await prepareHeldTarget(action, next.integration, admission);
  await staged.ready;
  f.owner.sealForMaintenance();
  await expect(staged.activate()).rejects.toThrow();
  await release(action);
  expect(materialRows(f.material.materialId)).toHaveLength(0);
  expect(publishedVectorIntegrationOwner()).toBe(f.model.integration);
  expect(next.session.dispose).toHaveBeenCalledOnce();
});
it('GN33 actual original deletion after numeric ready refuses activation and preserves the unmodified live projection', async () => {
  const f = await ordinaryNumeric(),
    next = await numericModel(f, f.model.integration.resources, 'source-delete');
  const admission = generationAdmission(f.source),
    action = await issued(f, admission.globalMaterials!, next.integration, f.policy);
  const staged = await prepareHeldTarget(action, next.integration, admission);
  try {
    await staged.ready;
    unlinkSync(f.sourcePath);
    await expect(staged.activate()).rejects.toThrow();
    expect(materialRows(f.material.materialId)).toHaveLength(0);
  } finally {
    await release(action);
  }
  expect(publishedVectorIntegrationOwner()).toBe(f.model.integration);
});

it('GN34 actual SQLite publication and disposal faults retain the same preparation for explicit target cleanup retry', async () => {
  const f = await ordinaryNumeric(),
    next = await numericModel(f, f.model.integration.resources, 'sql-cleanup-retry');
  const embed = next.integration.embedGlobalMaterial!;
  let privateDb: ReturnType<typeof vectorWriterDb> | undefined;
  next.integration.embedGlobalMaterial = async (context, inputs) => {
    const result = await embed(context, inputs);
    privateDb = vectorWriterDb();
    privateDb.exec(
      "CREATE TEMP TRIGGER fail_publication BEFORE INSERT ON closure_global_material_chunk BEGIN SELECT RAISE(ABORT,'controlled-publication-failed'); END",
    );
    privateDb.exec(
      "CREATE TEMP TRIGGER fail_disposal BEFORE UPDATE OF retired ON closure_vector_payload WHEN NEW.retired=1 AND OLD.owner_hash IS NULL BEGIN SELECT RAISE(ABORT,'controlled-disposal-failed'); END",
    );
    return result;
  };
  const admission = generationAdmission(f.source),
    action = await issued(f, admission.globalMaterials!, next.integration, f.policy);
  const staged = await prepareHeldTarget(action, next.integration, admission);
  await expect(staged.ready).rejects.toThrow(/controlled-disposal-failed/);
  await expect(release(action)).rejects.toThrow(/retirement-incomplete|preparations-not-disposed/);
  expect(staged.receipt.state).toBe('cleanup-failed');
  expect(privateDb!.open).toBe(true);
  privateDb!.exec('DROP TRIGGER fail_publication; DROP TRIGGER fail_disposal');
  await release(action);
  expect(privateDb!.open).toBe(false);
  expect(next.session.dispose).toHaveBeenCalledOnce();
  expect(materialRows(f.material.materialId)).toHaveLength(0);
  expect(publishedVectorIntegrationOwner()).toBe(f.model.integration);
});
it('GN35 real retained parsed text publishes numeric SQLite and Lance payload through native issuer and current registered reader', async () => {
  const { f, model, locator, observation, before, action } = parsedFixture!;
  try {
    await runGlobalMaterialDerivedIndex(action, async () =>
      assertDocumentParseIndexReadback(observation),
    );
  } finally {
    await release(action);
  }
  expect(indexedRows(f.job.sourceId).filter((row) => row.body_text !== '')).toHaveLength(1);
  expect(model.global.mock.calls.map(([, inputs]) => inputs.length)).toEqual([1]);
  expect(await f.store.read(f.job.jobId)).toEqual(before);
  (await readGlobalDocumentParseIndex(locator)).assertCurrent();
  expect(f.extraction.withEndpoint).not.toHaveBeenCalled();
});
it('GN36 equal selection fingerprint cannot dispatch through another actual Core model owner', async () => {
  const f = await ordinaryNumeric(),
    other = await numericModel(f, f.model.integration.resources);
  expect(other.integration.selectionRevision).toBe(f.model.integration.selectionRevision);
  const admission = generationAdmission(f.source),
    action = await issued(f, admission.globalMaterials!, f.model.integration, f.policy);
  const staged = await prepareHeldTarget(action, other.integration, admission);
  try {
    await expect(staged.ready).rejects.toThrow(/global-material-model-owner-mismatch/);
  } finally {
    await release(action);
  }
  expect(other.global).not.toHaveBeenCalled();
  expect(f.model.global).not.toHaveBeenCalled();
  expect(materialRows(f.material.materialId)).toHaveLength(0);
  expect(publishedVectorIntegrationOwner()).toBe(f.model.integration);
});

// Reuses the accepted P4 successor/repeat-publication fixture pattern. Every
// original/completion below is committed by the actual native owner, not a DTO.
async function repeatObservationPublication(f: Awaited<ReturnType<typeof retainedGlobal>>) {
  const owner = f.owner,
    material = getMaterialRow(f.job.sourceId)!,
    root = f.roots.materialsRoot;
  const derivedPath = path.join(root, derivedRelPathFor('retained.pdf')),
    derivedText = readFileSync(derivedPath, 'utf8');
  const publication = readGlobalMaterialPublication(material.materialId, derivedPath, root);
  const original = owner.captureParserOriginal({
    sourcePath: f.job.original.sourcePath,
    registeredMaterialRevision: material.contentHash,
    rawSourceWitness: f.job.original.sourceByteHash,
    derivedContentProof: 'sha256:' + sha(derivedText),
    publication: { version: 1, before: publication, after: { material, derivedText } },
  });
  const capture = owner.captureAuthorizationForMainFrame(mainFrame().event),
    guard = () => owner.captureReadWitness().assertCurrent();
  await owner.runParserIntake(capture, async () => {
    await owner.parserSourceAdmission(capture, original, guard);
    await owner.completeParserPublication(
      original,
      readGlobalMaterialPublication(material.materialId, derivedPath, root),
      guard,
    );
  });
  return { original, publication, material, derivedText, guard };
}
async function successorObservation(f: Awaited<ReturnType<typeof retainedGlobal>>) {
  const publication = await repeatObservationPublication(f);
  const observed = observeSourceLive(f.roots.materialsRoot, f.job.original.sourceRef);
  if (!observed.ok || typeof observed.observation.ref.revision !== 'string')
    throw new Error('observation-successor-source');
  const job = newDocumentParseJob(f.job.sourceId, {
    ...f.job.original,
    sourceRef: { ...observed.observation.ref, revision: observed.observation.ref.revision },
    registeredMaterialHash: sha(JSON.stringify(publication.material)),
    derivedBeforeHash: publication.publication.derived.source.sha256,
    recipe: { ...f.job.original.recipe, modelRevision: 'controlled-observation-successor' },
  });
  const decoded = await decodeDocumentParseArchive(f.archive, {
    jobId: job.jobId,
    sourceByteHash: job.original.sourceByteHash,
    recipeHash: job.recipeHash,
  });
  const artifact = decoded.artifact;
  Object.assign(job, {
    status: 'failed',
    coverage: 'complete',
    archiveHash: artifact.archiveHash,
    manifestHash: documentParseManifestHash(artifact),
    stages: {
      execution: 'done',
      fetch: 'done',
      persist: 'done',
      import: 'done',
      index: 'failed',
      notify: 'pending',
    },
    publicationIntent: {
      derivedSha256: sha(publication.derivedText),
      contentHash: publication.material.contentHash,
    },
  });
  persistDocumentParseArchive(f.artifactRoot, job.jobId, f.archive, decoded);
  await f.store.write(job, undefined, publication.guard);
  return {
    ...publication,
    job,
    locator: { namespace: f.owner.binding.scope, sourceId: job.sourceId, jobId: job.jobId },
  };
}
let observationBase: Awaited<ReturnType<typeof retainedGlobal>> | undefined;
let observationSuccessor: Awaited<ReturnType<typeof successorObservation>> | undefined;
beforeEach(async (context) => {
  observationBase = undefined;
  observationSuccessor = undefined;
  if (context.task.name.startsWith('GN37') || context.task.name.startsWith('GN38')) {
    observationBase = await retainedGlobal(['现有原生发布的选择身份。']);
    await service.runDocumentParseAction(observationBase.action, mainFrame().event);
  }
});
beforeEach(async () => {
  if (observationBase) observationSuccessor = await successorObservation(observationBase);
});
it('GN37 legacy observation exposes the unique real publication and never redirects its held selection after actual native record removal', async () => {
  const f = observationBase!,
    next = observationSuccessor!,
    first = await f.consumer.read(next.locator);
  expect(first.job.publicationIntent!.globalPublicationRequestId).toBeUndefined();
  expect(first.globalPublicationRequestId).toBe(next.original.locator.requestId);
  first.assertCurrent();
  const repeated = await repeatObservationPublication(f);
  expect(f.owner.readParserPublicationCompletion(repeated.original)?.originalRequestId).toBe(
    repeated.original.locator.requestId,
  );
  await expect(f.consumer.read(next.locator)).rejects.toThrow(
    /global-publication-identity-ambiguous/,
  );
  expect(() => first.assertCurrent()).toThrow(/global-publication-identity-ambiguous/);
  // Remove only the first source record from real temporary native history.
  // The remaining original and completion stay genuine/qualified. No proof or
  // completion result is mocked, and restoration uses the exact recorded bytes.
  const removed = f.runtime.adapter.transactionSync((tx) => {
    const row = tx.getSync<{ id: number; record: string }>(
      "SELECT id,record FROM entries WHERE json_extract(record,'$.kind')='closure.global-material-parser-source' AND json_extract(record,'$.data.packet.original.locator.requestId')=?",
      next.original.locator.requestId,
    );
    if (!row) throw new Error('observation-original-entry-missing');
    tx.runSync(
      "UPDATE entries SET record=json_set(record,'$.kind','fixture.removed-original') WHERE id=?",
      row.id,
    );
    return row;
  });
  try {
    const replacement = await f.consumer.read(next.locator);
    expect(replacement.globalPublicationRequestId).toBe(repeated.original.locator.requestId);
    replacement.assertCurrent();
    expect(() => first.assertCurrent()).toThrow(/global-publication-request-mismatch/);
    expect(first.globalPublicationRequestId).toBe(next.original.locator.requestId);
  } finally {
    f.runtime.adapter.transactionSync((tx) => {
      tx.runSync('UPDATE entries SET record=? WHERE id=?', removed.record, removed.id);
    });
  }
  expect(f.inference.global).not.toHaveBeenCalled();
  expect(f.extraction.withEndpoint).not.toHaveBeenCalled();
});
it('GN38 modern observation selects the provided real publication among identical preimages and wrong retained RID never falls back', async () => {
  const f = observationBase!,
    next = observationSuccessor!,
    repeated = await repeatObservationPublication(f);
  const link = async (requestId: string | undefined) => {
    const job = (await f.store.read(next.job.jobId))!,
      publicationIntent = {
        derivedSha256: job.publicationIntent!.derivedSha256,
        contentHash: job.publicationIntent!.contentHash,
        ...(requestId === undefined ? {} : { globalPublicationRequestId: requestId }),
      };
    await f.store.write({ ...job, publicationIntent }, job.version, next.guard);
  };
  await link(repeated.original.locator.requestId);
  const current = await f.consumer.read(next.locator);
  expect(current.globalPublicationRequestId).toBe(repeated.original.locator.requestId);
  current.assertCurrent();
  expect(f.owner.readParserPublicationCompletion(repeated.original)?.originalRequestId).toBe(
    current.globalPublicationRequestId,
  );
  const previous = (await f.store.read(f.job.jobId))!.publicationIntent!
    .globalPublicationRequestId!;
  expect(
    f.owner
      .readRetainedParserOriginals('retained.pdf')
      .some((original) => original.locator.requestId === previous),
  ).toBe(true);
  await link(previous);
  await expect(f.consumer.read(next.locator)).rejects.toThrow(
    /global-publication-request-mismatch/,
  );
  expect(() => current.assertCurrent()).toThrow(/native-publication-changed/);
  await link(undefined);
  await expect(f.consumer.read(next.locator)).rejects.toThrow(
    /global-publication-identity-ambiguous/,
  );
  expect(f.inference.global).not.toHaveBeenCalled();
  expect(f.extraction.withEndpoint).not.toHaveBeenCalled();
});
it('GN39 actual PROJECT native observation omits the global publication property entirely', async () => {
  const f = fixture();
  state.home = f.home;
  allowPath(f.home);
  const dbPath = path.join(f.home, 'project-native.sqlite');
  const runtime = await actualOpen({
    dbPath,
    openMode: 'create',
    ownerId: 'controlled-project-observation',
    actor: 'controlled-project-observation',
    models: createModels(),
  });
  observationRuntimes.push(runtime);
  const projectPath = path.join(f.home, 'project');
  mkdirSync(projectPath, { recursive: true });
  saveProject(projectPath, createEmptyProjectDocument('Observation fixture'));
  const registered = ensureProject({
    name: 'Observation fixture',
    type: 'novel',
    path: projectPath,
    localFingerprint: projectPath,
  });
  const identity = resolveProjectWorkIdentity(projectPath);
  if (!identity.ok) throw new Error('observation-project-identity');
  const materialsRoot = path.join(projectPath, 'materials');
  mkdirSync(materialsRoot, { recursive: true });
  const raw = Buffer.from('%PDF actual project source'),
    sourcePath = path.join(materialsRoot, 'project.pdf');
  writeFileSync(sourcePath, raw);
  const sourceByteHash = 'sha256:' + sha(raw),
    content = '项目的保留解析观察。';
  const imported = await ingestMaterial(
    { scope: 'project', projectId: registered.projectId, materialsRoot },
    'project.pdf',
    {
      parse: async () => ({
        ok: true,
        kind: 'pdf',
        via: 'endpoint-mineru',
        content,
        sourceByteHash,
        notes: [],
      }),
    },
  );
  if (!imported.ok) throw new Error('observation-project-import');
  upsertMaterialRow(imported.material);
  const observed = observeSourceLive(projectPath, {
    work: identity.identity,
    domain: 'material',
    sourceId: imported.material.materialId,
  });
  if (!observed.ok || typeof observed.observation.ref.revision !== 'string')
    throw new Error('observation-project-source');
  const namespace: DocumentParseOriginal['namespace'] = {
    kind: 'project',
    projectPath,
    workId: identity.identity.workId,
    registryId: registered.projectId,
  };
  const config = captureDocumentParserConfig(),
    derived = readFileSync(path.join(materialsRoot, derivedRelPathFor('project.pdf')), 'utf8');
  const job = newDocumentParseJob(imported.material.materialId, {
    namespace,
    sourceRef: { ...observed.observation.ref, revision: observed.observation.ref.revision },
    sourcePath: 'project.pdf',
    sourceByteHash,
    sourceInput: readDocumentParseSource(sourcePath, materialsRoot).source,
    registeredMaterialHash: sha(JSON.stringify(imported.material)),
    derivedBeforeHash: sha(derived),
    config,
    recipe: {
      mode: config.mode,
      parser: 'mineru',
      parserVersion: '4.2.3',
      modelRevision: 'controlled-project-observation',
      options: config.local,
      schema: 'closure.mineru-artifacts.v1',
      pageScope: 'all',
    },
    capturedAt: Date.now(),
    expectedPages: 1,
  });
  const zip = new JSZip();
  zip.file('markdown.md', derived);
  zip.file(
    'middle_json.json',
    JSON.stringify({
      schema: 'docvortex.middle',
      schema_version: '2.0',
      is_full_document: true,
      extensions: { mineru: { tier: config.local.tier } },
      metadata: { producer: { version: '4.2.3' } },
      pages: [{ page_idx: 0, blocks: [{ type: 'text', content }] }],
    }),
  );
  const archive = await zip.generateAsync({ type: 'uint8array' }),
    decoded = await decodeDocumentParseArchive(archive, {
      jobId: job.jobId,
      sourceByteHash,
      recipeHash: job.recipeHash,
    });
  const artifactRoot = path.join(f.home, 'project-artifacts');
  persistDocumentParseArchive(artifactRoot, job.jobId, archive, decoded);
  Object.assign(job, {
    status: 'failed',
    coverage: 'complete',
    archiveHash: decoded.artifact.archiveHash,
    manifestHash: documentParseManifestHash(decoded.artifact),
    stages: {
      execution: 'done',
      fetch: 'done',
      persist: 'done',
      import: 'done',
      index: 'failed',
      notify: 'pending',
    },
    publicationIntent: { derivedSha256: sha(derived), contentHash: imported.material.contentHash },
  });
  const guard = () =>
    readDb(dbPath, (db) => {
      const row = db
        .prepare('SELECT owner_id,owner_epoch FROM closure_pi_owner WHERE singleton=1')
        .get() as { owner_id: string; owner_epoch: number } | undefined;
      if (
        row?.owner_id !== runtime.owner.lease.ownerId ||
        row.owner_epoch !== runtime.owner.lease.epoch
      )
        throw new Error('observation-native-owner-changed');
    });
  const store = nativeStore.createDocumentParseNativeStore(
    runtime,
    JSON.stringify(namespace),
    guard,
  );
  await store.write(job, undefined, guard);
  const consumer = indexConsumer.createDocumentParseIndexConsumer({
    namespace,
    runtime,
    store,
    artifactRoot,
    assertOwnerCurrent: guard,
    assertSourceCurrent: guard,
  });
  const observation = await consumer.read({ namespace, sourceId: job.sourceId, jobId: job.jobId });
  observation.assertCurrent();
  expect(observation.globalPublicationRequestId).toBeUndefined();
  expect(Object.hasOwn(observation, 'globalPublicationRequestId')).toBe(false);
  const current = await consumer.readCurrent(job.sourceId);
  expect(current?.job.jobId).toBe(job.jobId);
  current!.assertCurrent();
  expect(Object.hasOwn(current!, 'globalPublicationRequestId')).toBe(false);
});

function readGate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}
let currentReaderFixture: Awaited<ReturnType<typeof retainedGlobal>> | undefined;
beforeEach(async (context) => {
  currentReaderFixture = undefined;
  if (
    ['GN40', 'GN41', 'GN42', 'GN43', 'GN44'].some((prefix) => context.task.name.startsWith(prefix))
  ) {
    currentReaderFixture = await retainedGlobal(['原生 source-index 的当前解析。']);
    await service.runDocumentParseAction(currentReaderFixture.action, mainFrame().event);
  }
});
it('GN40 readCurrent returns undefined only without a native member and follows actual source-index order despite older timestamps', async () => {
  const f = currentReaderFixture!,
    readCurrent = service.getDocumentParseIndexResources(
      f.owner.binding.scope,
    ).documentParseIndexReadCurrent;
  expect(await readCurrent('no-native-source-index-job')).toBeUndefined();
  const first = await readCurrent(f.job.sourceId);
  expect(first?.job.jobId).toBe(f.job.jobId);
  first!.assertCurrent();
  const inventory = await f.owner.readDerivedIndexInventory();
  expect(inventory.currentDocumentParseLocators).toEqual([
    { namespace: f.owner.binding.scope, sourceId: f.job.sourceId, jobId: f.job.jobId },
  ]);
  inventory.assertCurrent();
  const next = await successorObservation(f),
    job = structuredClone((await f.store.read(next.job.jobId))!);
  job.createdAt = f.job.createdAt - 10000;
  await f.store.write(job, job.version, next.guard);
  const current = await readCurrent(f.job.sourceId);
  expect(current?.job.jobId).toBe(next.job.jobId);
  expect(current!.job.createdAt).toBeLessThan(first!.job.createdAt);
  expect(current!.globalPublicationRequestId).toBe(next.original.locator.requestId);
  current!.assertCurrent();
  expect(() => first!.assertCurrent()).toThrow(/native-publication-changed/);
  expect(() => inventory.assertCurrent()).toThrow(/inventory-changed/);
  const updated = await f.owner.readDerivedIndexInventory();
  expect(updated.currentDocumentParseLocators).toEqual([
    { namespace: f.owner.binding.scope, sourceId: f.job.sourceId, jobId: next.job.jobId },
  ]);
  expect(
    updated.retainedJobs
      .filter((job) => job.sourceId === f.job.sourceId)
      .map((job) => job.jobId)
      .sort(),
  ).toEqual([f.job.jobId, next.job.jobId].sort());
  updated.assertCurrent();
});
it('GN41 readCurrent refuses pending stale or corrupt current even when an older full publication was valid', async () => {
  const f = currentReaderFixture!,
    readCurrent = service.getDocumentParseIndexResources(
      f.owner.binding.scope,
    ).documentParseIndexReadCurrent,
    older = await readCurrent(f.job.sourceId);
  older!.assertCurrent();
  const next = await successorObservation(f);
  for (const status of ['pending', 'stale'] as const) {
    const job = structuredClone((await f.store.read(next.job.jobId))!);
    job.status = status;
    await f.store.write(job, job.version, next.guard);
    await expect(readCurrent(f.job.sourceId)).rejects.toThrow(/retained-publication-incomplete/);
    await expect(f.owner.readDerivedIndexInventory()).rejects.toThrow(
      /retained-publication-incomplete/,
    );
  }
  const corrupt = structuredClone((await f.store.read(next.job.jobId))!);
  corrupt.status = 'failed';
  corrupt.manifestHash = '0'.repeat(64);
  await f.store.write(corrupt, corrupt.version, next.guard);
  await expect(readCurrent(f.job.sourceId)).rejects.toThrow(/artifact/);
  await expect(f.owner.readDerivedIndexInventory()).rejects.toThrow(/artifact/);
  expect(() => older!.assertCurrent()).toThrow(/native-publication-changed/);
});
it('GN42 readCurrent refuses a real source-index append across the list await instead of switching selected job', async () => {
  const f = currentReaderFixture!,
    readCurrent = service.getDocumentParseIndexResources(
      f.owner.binding.scope,
    ).documentParseIndexReadCurrent,
    entered = readGate(),
    resume = readGate(),
    actual = f.store.list.bind(f.store);
  let once = true;
  const list = vi.spyOn(f.store, 'list').mockImplementation(async (...args) => {
    const jobs = await actual(...args);
    if (once) {
      once = false;
      entered.release();
      await resume.promise;
    }
    return jobs;
  });
  const reading = f.owner.readDerivedIndexInventory(),
    rejected = expect(reading).rejects.toThrow(/native-job-changed|inventory-changed/);
  try {
    await entered.promise;
    await successorObservation(f);
    resume.release();
    await rejected;
  } finally {
    resume.release();
    list.mockRestore();
  }
  expect((await readCurrent(f.job.sourceId))?.job.jobId).not.toBe(f.job.jobId);
});
it('GN43 readCurrent refuses a real source-index append across the delegated read await', async () => {
  const f = currentReaderFixture!,
    readCurrent = service.getDocumentParseIndexResources(
      f.owner.binding.scope,
    ).documentParseIndexReadCurrent,
    entered = readGate(),
    resume = readGate(),
    actual = f.store.read.bind(f.store);
  let once = true;
  const read = vi.spyOn(f.store, 'read').mockImplementation(async (...args) => {
    const job = await actual(...args);
    if (once) {
      once = false;
      entered.release();
      await resume.promise;
    }
    return job;
  });
  const reading = readCurrent(f.job.sourceId),
    rejected = expect(reading).rejects.toThrow(/native-job-changed/);
  try {
    await entered.promise;
    await successorObservation(f);
    resume.release();
    await rejected;
  } finally {
    resume.release();
    read.mockRestore();
  }
});
it('GN44 readCurrent keeps the same owner guard across its actual native list await', async () => {
  const f = currentReaderFixture!,
    readCurrent = service.getDocumentParseIndexResources(
      f.owner.binding.scope,
    ).documentParseIndexReadCurrent,
    entered = readGate(),
    resume = readGate(),
    actual = f.store.list.bind(f.store);
  let once = true;
  const list = vi.spyOn(f.store, 'list').mockImplementation(async (...args) => {
    const jobs = await actual(...args);
    if (once) {
      once = false;
      entered.release();
      await resume.promise;
    }
    return jobs;
  });
  const reading = readCurrent(f.job.sourceId),
    rejected = expect(reading).rejects.toThrow(/owner|sealed|closed|unavailable/);
  try {
    await entered.promise;
    f.owner.sealForMaintenance();
    resume.release();
    await rejected;
  } finally {
    resume.release();
    list.mockRestore();
  }
});
it('GN45 actual v5 native legacy action uses the qualified selected RID for real parsed numeric publication without mutating its job', async () => {
  const { f, locator, observation, before, action } = parsedFixture!;
  expect(before!.publicationIntent).not.toHaveProperty('globalPublicationRequestId');
  expect(observation.globalPublicationRequestId).toBeDefined();
  try {
    await runGlobalMaterialDerivedIndex(action, async () =>
      assertDocumentParseIndexReadback(observation),
    );
  } finally {
    await release(action);
  }
  expect(await f.store.read(f.job.jobId)).toEqual(before);
  (await readGlobalDocumentParseIndex(locator)).assertCurrent();
  expect(indexedRows(f.job.sourceId).filter((row) => row.body_text !== '')).toHaveLength(1);
  expect(f.extraction.withEndpoint).not.toHaveBeenCalled();
});
it('GN46 bound issuer preserves actual admission revocation errors and explicit same-owner reconciliation joins the retained hold', async () => {
  const f = await ordinaryNumeric(),
    frame = mainFrame();
  let broken = false,
    allowRevoke = false;
  f.runtime.adapter.appendBeforeCommitHook((tx) => {
    const entry = tx.getSync<{ record: string }>(
      "SELECT record FROM entries WHERE json_extract(record,'$.kind')='closure.global-material-derived-index' LIMIT 1",
    );
    if (!entry) return;
    if (!broken) {
      broken = true;
      frame.destroy();
    }
    const id = String(JSON.parse(entry.record).conversationId);
    if (
      !allowRevoke &&
      tx.getSync<{ cancelled: number }>(
        "SELECT cancelled FROM closure_pi_authority WHERE scope='conversation' AND scope_id=?",
        id,
      )?.cancelled === 1
    )
      throw new Error('controlled-native-revocation-failed');
  });
  let failed: GlobalMaterialDerivedIndexAdmissionError | undefined,
    closing: Promise<unknown> | undefined;
  try {
    try {
      await admitGlobalMaterialDerivedIndex({
        capture: f.owner.captureAuthorizationForMainFrame(frame.event),
        sources: [{ source: f.source.refs[0]! }],
        modelOwner: f.model.integration,
        plans: f.policy.plans,
        runPlan: { planId: 'explicit-global-test' },
      });
    } catch (error) {
      if (!(error instanceof GlobalMaterialDerivedIndexAdmissionError)) throw error;
      failed = error;
    }
    if (!failed) throw new Error('expected-actual-native-admission-error');
    expect(failed.errors.map(String)).toEqual([
      expect.stringContaining('untrusted-frame'),
      expect.stringContaining('controlled-native-revocation-failed'),
    ]);
    await expect(failed.reconcile()).rejects.toBeInstanceOf(
      GlobalMaterialDerivedIndexAdmissionError,
    );
    const nativeClose = vi.spyOn(f.runtime, 'close');
    closing = f.owner.closeForMaintenance();
    await f.runtime.adapter.transactionSyncQueued(() => {
      expect(nativeClose).not.toHaveBeenCalled();
    });
    allowRevoke = true;
    await failed.reconcile();
    await closing;
    expect(nativeClose).toHaveBeenCalledOnce();
    expect(f.model.global).not.toHaveBeenCalled();
  } finally {
    allowRevoke = true;
    if (failed) await failed.reconcile();
    await closing;
  }
});
it('GN47 actual bind refusal plus physical cleanup failure retains raw target until explicit same-target recovery before native close', async () => {
  const f = await ordinaryNumeric(),
    next = await numericModel(f, f.model.integration.resources, 'bind-cleanup-retry');
  const unload = next.integration.unload;
  let attempts = 0;
  next.integration.unload = async () => {
    if (++attempts === 1) throw new Error('controlled-unbound-unload-failed');
    await unload();
  };
  const admission = generationAdmission(f.source),
    action = await issued(f, admission.globalMaterials!, next.integration, f.policy);
  try {
    let refusal: unknown;
    try {
      await prepareHeldTarget(action, next.integration, admission, undefined, () =>
        writeFileSync(f.sourcePath, 'Actual edit between raw prepare and bind.'),
      );
    } catch (error) {
      refusal = error;
    }
    expect(refusal).toBeInstanceOf(AggregateError);
    if (!(refusal instanceof AggregateError))
      throw new Error('expected-aggregate-bind-and-cleanup-errors', { cause: refusal });
    expect(String(refusal.errors[0])).toMatch(/source|inventory/);
    expect(String(refusal.errors[1])).toMatch(/retirement-incomplete/);
    expect(refusal.cause).toBe(refusal.errors[1]);
    const owned = heldActions.find((value) => value.action === action)!;
    expect(owned.raw).toBeDefined();
    expect(owned.bound).toBeUndefined();
    expect(owned.raw!.receipt.state).toBe('cleanup-failed');
    expect(
      f.runtime.adapter.transactionSync((tx) =>
        tx.getSync<{ cancelled: number }>(
          'SELECT cancelled FROM closure_pi_authority WHERE scope_id=?',
          action.conversationId,
        ),
      )!.cancelled,
    ).toBe(0);
    await release(action);
    expect(attempts).toBe(2);
    expect(next.session.dispose).toHaveBeenCalledOnce();
    expect(materialRows(f.material.materialId)).toHaveLength(0);
  } finally {
    if (heldActions.some((value) => value.action === action)) await release(action);
  }
});

it('GN48 shared qualified parsed readback checks every block proof and persisted numeric readiness before real native delivery', async () => {
  const { f, observation, action } = parsedFixture!,
    db = getDb();
  const expected = documentParseIndexProjection(observation.job, observation.artifact),
    last = expected.ids.at(-1)!;
  const owner = db
    .prepare('SELECT source_proof_json FROM closure_craft_entry WHERE craft_id=?')
    .get(last) as { source_proof_json: string };
  const payload = db
    .prepare(
      'SELECT payload_key,source_json FROM closure_vector_payload WHERE entry_id=? AND retired=0',
    )
    .get(last) as { payload_key: string; source_json: string };
  try {
    await runGlobalMaterialDerivedIndex(action, async () => {
      expect(expected.ids).toHaveLength(MAX_BATCH + 1);
      const foreign = JSON.parse(owner.source_proof_json);
      foreign.work = { namespace: 'project', workId: 'foreign', registryId: 'foreign' };
      db.prepare('UPDATE closure_craft_entry SET source_proof_json=? WHERE craft_id=?').run(
        JSON.stringify(foreign),
        last,
      );
      expect(await hasCurrentGlobalDocumentParseVectors(expected.inventoryId, expected.ids)).toBe(
        false,
      );
      db.prepare('UPDATE closure_craft_entry SET source_proof_json=? WHERE craft_id=?').run(
        owner.source_proof_json,
        last,
      );
      const wrong = JSON.parse(payload.source_json);
      wrong.documentParse.jobId = 'different-retained-job';
      db.prepare('UPDATE closure_vector_payload SET source_json=? WHERE payload_key=?').run(
        JSON.stringify(wrong),
        payload.payload_key,
      );
      expect(await hasCurrentGlobalDocumentParseVectors(expected.inventoryId, expected.ids)).toBe(
        false,
      );
      db.prepare(
        'UPDATE closure_vector_payload SET source_json=?,effect_error=? WHERE payload_key=?',
      ).run(payload.source_json, 'actual-unresolved-write', payload.payload_key);
      expect(await hasCurrentGlobalDocumentParseVectors(expected.inventoryId, expected.ids)).toBe(
        false,
      );
      db.prepare('UPDATE closure_vector_payload SET effect_error=NULL WHERE payload_key=?').run(
        payload.payload_key,
      );
      await assertDocumentParseIndexReadback(observation);
    });
  } finally {
    db.prepare('UPDATE closure_craft_entry SET source_proof_json=? WHERE craft_id=?').run(
      owner.source_proof_json,
      last,
    );
    db.prepare(
      'UPDATE closure_vector_payload SET source_json=?,effect_error=NULL WHERE payload_key=?',
    ).run(payload.source_json, payload.payload_key);
    await release(action);
  }
  expect(f.extraction.withEndpoint).not.toHaveBeenCalled();
});

it('GN49 parsed numeric target refuses a real source edit after ready without publishing late SQL or replacing the live owner', async () => {
  const { f, model, next, action, staged } = parsedFixture!;
  if (!staged || !next) throw new Error('parsed-cow-fixture-required');
  const rows = getDb().prepare('SELECT * FROM closure_craft_entry ORDER BY craft_id').all();
  const changes = getDb().prepare('SELECT total_changes() AS n').get();
  writeFileSync(f.sourcePath, '%PDF actual replacement after parsed target ready');
  try {
    await expect(staged.activate()).rejects.toThrow(/source|inventory/);
  } finally {
    await release(action);
  }
  expect(getDb().prepare('SELECT * FROM closure_craft_entry ORDER BY craft_id').all()).toEqual(
    rows,
  );
  expect(getDb().prepare('SELECT total_changes() AS n').get()).toEqual(changes);
  expect(publishedVectorIntegrationOwner()).toBe(model.integration);
  expect(next.session.dispose).toHaveBeenCalledOnce();
  expect(f.extraction.withEndpoint).not.toHaveBeenCalled();
});

it('GN50 parsed numeric ready target remains private until explicit late disposal and drains the same held native resources', async () => {
  const { f, model, next, action, staged } = parsedFixture!;
  if (!staged || !next) throw new Error('parsed-cow-fixture-required');
  const rows = getDb().prepare('SELECT * FROM closure_craft_entry ORDER BY craft_id').all();
  action.assertCurrent();
  expect(staged.receipt.state).toBe('qualified');
  expect(next.global).toHaveBeenCalled();
  await release(action);
  expect(getDb().prepare('SELECT * FROM closure_craft_entry ORDER BY craft_id').all()).toEqual(
    rows,
  );
  expect(publishedVectorIntegrationOwner()).toBe(model.integration);
  expect(next.session.dispose).toHaveBeenCalledOnce();
  expect(model.session.dispose).not.toHaveBeenCalled();
  await model.integration.resources.drain();
  expect(f.extraction.withEndpoint).not.toHaveBeenCalled();
});

it('GN51 schema-valid missing numeric or null assembly provenance with a consistent SQL key refuses without dispatching SDK reads', async () => {
  const { observation } = parsedFixture!,
    db = getDb(),
    expected = documentParseIndexProjection(observation.job, observation.artifact);
  const row = db
    .prepare(
      'SELECT payload_key,payload_json,binding_json FROM closure_vector_payload WHERE entry_id=? AND retired=0',
    )
    .get(expected.ids[0]!) as { payload_key: string; payload_json: string; binding_json: string };
  const binding = vectorBindingSchema.parse(JSON.parse(row.binding_json)),
    get = vi.spyOn(SqliteVecVectorStore.prototype, 'get');
  for (const assembly of [undefined, 42, null]) {
    const payload = JSON.parse(row.payload_json);
    if (assembly === undefined) delete payload.provenance.assemblyHash;
    else payload.provenance.assemblyHash = assembly;
    expect(vectorPayloadSchema.safeParse(payload).success).toBe(true);
    const key = vectorPayloadKey(binding, payload);
    db.prepare(
      'UPDATE closure_vector_payload SET payload_key=?,payload_json=? WHERE payload_key=?',
    ).run(key, JSON.stringify(payload), row.payload_key);
    try {
      await expect(
        hasCurrentGlobalDocumentParseVectors(expected.inventoryId, expected.ids),
      ).resolves.toBe(false);
    } finally {
      db.prepare(
        'UPDATE closure_vector_payload SET payload_key=?,payload_json=? WHERE payload_key=?',
      ).run(row.payload_key, row.payload_json, key);
    }
  }
  expect(get).not.toHaveBeenCalled();
});

it('GN52 grouped readback refuses a genuinely missing SDK record and actual native payload corruption then reopens the repaired table', async () => {
  const { model, observation } = parsedFixture!,
    expected = documentParseIndexProjection(observation.job, observation.artifact);
  const row = getDb()
    .prepare(
      'SELECT payload_key,payload_json,binding_json FROM closure_vector_payload WHERE entry_id=? AND retired=0',
    )
    .get(expected.ids[0]!) as { payload_key: string; payload_json: string; binding_json: string };
  const binding = vectorBindingSchema.parse(JSON.parse(row.binding_json)),
    rawDb = new Database(SqliteVecVectorStore.filePathFor(model.integration.directory, binding));
  const sdk = await SqliteVecVectorStore.open(model.integration.directory, binding, 'open'),
    record = (await sdk.get([row.payload_key])).get(row.payload_key)!;
  const close = vi.spyOn(SqliteVecVectorStore.prototype, 'close'),
    get = vi.spyOn(SqliteVecVectorStore.prototype, 'get');
  try {
    await sdk.remove([row.payload_key]);
    await expect(
      hasCurrentGlobalDocumentParseVectors(expected.inventoryId, expected.ids),
    ).resolves.toBe(false);
    expect(get).toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
    await sdk.put([record]);
    const wrong = JSON.parse(row.payload_json);
    wrong.entryId = 'corrupted-native-entry';
    expect(vectorPayloadSchema.safeParse(wrong).success).toBe(true);
    rawDb
      .prepare('UPDATE vector_records SET payload_json=? WHERE payload_key=?')
      .run(JSON.stringify(wrong), row.payload_key);
    await expect(sdk.get([row.payload_key])).rejects.toThrow('vector-store/corrupt-payload');
    await expect(
      hasCurrentGlobalDocumentParseVectors(expected.inventoryId, expected.ids),
    ).resolves.toBe(false);
    expect(close).toHaveBeenCalledOnce();
    rawDb
      .prepare('UPDATE vector_records SET payload_json=? WHERE payload_key=?')
      .run(row.payload_json, row.payload_key);
    const open = vi.spyOn(SqliteVecVectorStore, 'open');
    await expect(
      hasCurrentGlobalDocumentParseVectors(expected.inventoryId, expected.ids),
    ).resolves.toBe(true);
    expect(open).toHaveBeenCalledOnce();
  } finally {
    rawDb.close();
    sdk.close();
  }
});

it('GN53 an actual SDK get suspension preserves the exact SQL race refusal and retains the healthy native handle', async () => {
  const { observation } = parsedFixture!,
    db = getDb(),
    expected = documentParseIndexProjection(observation.job, observation.artifact),
    id = expected.ids[0]!;
  const row = db.prepare('SELECT body_text FROM closure_craft_entry WHERE craft_id=?').get(id) as {
    body_text: string;
  };
  const entered = readGate(),
    resume = readGate(),
    actualGet = SqliteVecVectorStore.prototype.get;
  const get = vi.spyOn(SqliteVecVectorStore.prototype, 'get').mockImplementation(async function (
    this: SqliteVecVectorStore,
    keys,
  ) {
    const records = await actualGet.call(this, keys);
    entered.release();
    await resume.promise;
    return records;
  });
  const close = vi.spyOn(SqliteVecVectorStore.prototype, 'close'),
    open = vi.spyOn(SqliteVecVectorStore, 'open');
  const reading = hasCurrentGlobalDocumentParseVectors(expected.inventoryId, expected.ids),
    rejected = expect(reading).rejects.toThrow('vector-integration/document-parse-readback-raced');
  try {
    await entered.promise;
    db.prepare('UPDATE closure_craft_entry SET body_text=? WHERE craft_id=?').run(
      'actual concurrent SQL change',
      id,
    );
    resume.release();
    await rejected;
  } finally {
    resume.release();
    get.mockRestore();
    db.prepare('UPDATE closure_craft_entry SET body_text=? WHERE craft_id=?').run(
      row.body_text,
      id,
    );
  }
  expect(close).not.toHaveBeenCalled();
  expect(open).not.toHaveBeenCalled();
  await expect(
    hasCurrentGlobalDocumentParseVectors(expected.inventoryId, expected.ids),
  ).resolves.toBe(true);
  expect(close).not.toHaveBeenCalled();
  expect(open).not.toHaveBeenCalled();
});

it('GN54 a successful real SDK read cannot return ready after cancellation during its final actual idle-cleanup await', async () => {
  const { f, model, observation, action } = parsedFixture!,
    expected = documentParseIndexProjection(observation.job, observation.artifact);
  await runGlobalMaterialDerivedIndex(action, async () => {
    expect((await reindexMaterial(f.job.sourceId, { force: true })).outcome).toBe('written');
  });
  const id = materialRows(f.job.sourceId)[0]!.craft_id;
  const row = getDb()
    .prepare(
      'SELECT payload_key,payload_json,binding_json FROM closure_vector_payload WHERE entry_id=? AND retired=0',
    )
    .get(id) as { payload_key: string; payload_json: string; binding_json: string };
  const binding = vectorBindingSchema.parse(JSON.parse(row.binding_json)),
    rawDb = new Database(SqliteVecVectorStore.filePathFor(model.integration.directory, binding));
  const actualClose = SqliteVecVectorStore.prototype.close;
  let refuseClose = true;
  const close = vi.spyOn(SqliteVecVectorStore.prototype, 'close').mockImplementation(function (
    this: SqliteVecVectorStore,
  ) {
    if (refuseClose) {
      refuseClose = false;
      throw new Error('controlled-native-close-unacknowledged');
    }
    actualClose.call(this);
  });
  const entered = readGate(),
    resume = readGate();
  let pauseCleanup = false;
  const actualSettled = Promise.allSettled.bind(Promise);
  const settle = vi.spyOn(Promise, 'allSettled').mockImplementation(async (values) => {
    const results = await actualSettled(values);
    if (
      pauseCleanup &&
      results.length &&
      results.every(
        (result) => result.status === 'fulfilled' && result.value instanceof SqliteVecVectorStore,
      )
    ) {
      entered.release();
      await resume.promise;
    }
    return results;
  });
  try {
    const wrong = JSON.parse(row.payload_json);
    wrong.entryId = 'corrupted-ordinary-native-entry';
    rawDb
      .prepare('UPDATE vector_records SET payload_json=? WHERE payload_key=?')
      .run(JSON.stringify(wrong), row.payload_key);
    expect(await hasCurrentVectorProjection('craft', id, VECTOR_POLICIES.materials)).toBe(false);
    expect(close).toHaveBeenCalledOnce();
    rawDb
      .prepare('UPDATE vector_records SET payload_json=? WHERE payload_key=?')
      .run(row.payload_json, row.payload_key);
    pauseCleanup = true;
    const get = vi.spyOn(SqliteVecVectorStore.prototype, 'get'),
      abort = vi.spyOn(AbortController.prototype, 'abort');
    const reading = hasCurrentGlobalDocumentParseVectors(expected.inventoryId, expected.ids),
      rejected = expect(reading).rejects.toThrow('vector-integration/admission-closed');
    await entered.promise;
    expect(get).toHaveBeenCalled();
    stopVectorIntegrationAdmission();
    const reason = abort.mock.calls.at(-1)![0];
    resume.release();
    await rejected;
    await expect(reading).rejects.toBe(reason);
  } finally {
    resume.release();
    settle.mockRestore();
    close.mockRestore();
    rawDb.close();
  }
});

it('GN55 real nonempty COW without the numeric writer port has no completed target acknowledgement and cannot publish', async () => {
  const f = await ordinaryNumeric(),
    next = await numericModel(f, f.model.integration.resources, 'missing-target-ack');
  const admission = generationAdmission(f.source),
    action = await issued(f, admission.globalMaterials!, next.integration, f.policy);
  delete next.integration.embedGlobalMaterial;
  const before = getDb().prepare('SELECT * FROM closure_craft_entry ORDER BY craft_id').all(),
    changes = getDb().prepare('SELECT total_changes() AS n').get();
  const staged = await prepareHeldTarget(action, next.integration, admission);
  try {
    await expect(staged.ready).rejects.toThrow(
      'vector-generation/global-material-target-incomplete',
    );
    expect(staged.receipt.activationCommitted).toBe(false);
  } finally {
    await release(action);
  }
  expect(getDb().prepare('SELECT * FROM closure_craft_entry ORDER BY craft_id').all()).toEqual(
    before,
  );
  expect(getDb().prepare('SELECT total_changes() AS n').get()).toEqual(changes);
  expect(publishedVectorIntegrationOwner()).toBe(f.model.integration);
  expect(next.session.dispose).toHaveBeenCalledOnce();
  expect(next.global).not.toHaveBeenCalled();
});

it('GN56 actual partial multi-batch native persistence never acknowledges a complete numeric target or publishes its private SQL', async () => {
  const f = await ordinaryNumeric(true),
    next = await numericModel(f, f.model.integration.resources, 'partial-target-ack');
  const admission = generationAdmission(f.source),
    action = await issued(f, admission.globalMaterials!, next.integration, f.policy);
  const actualPut = SqliteVecVectorStore.prototype.put,
    actualGet = SqliteVecVectorStore.prototype.get,
    writes: number[] = [],
    reads: number[] = [];
  const put = vi.spyOn(SqliteVecVectorStore.prototype, 'put').mockImplementation(async function (
    this: SqliteVecVectorStore,
    records,
  ) {
    const ack = await actualPut.call(this, records);
    writes.push(ack.inserted);
    if (writes.length === 1)
      await this.remove([vectorPayloadKey(this.binding, records[0]!.payload)]);
    return ack;
  });
  const get = vi.spyOn(SqliteVecVectorStore.prototype, 'get').mockImplementation(async function (
    this: SqliteVecVectorStore,
    keys,
  ) {
    const records = await actualGet.call(this, keys);
    reads.push(records.size);
    return records;
  });
  const before = getDb().prepare('SELECT * FROM closure_craft_entry ORDER BY craft_id').all(),
    changes = getDb().prepare('SELECT total_changes() AS n').get();
  const staged = await prepareHeldTarget(action, next.integration, admission);
  try {
    await expect(staged.ready).rejects.toThrow(
      'vector-generation/global-material-target-incomplete',
    );
    expect(writes).toEqual([MAX_BATCH, 1]);
    expect(reads).toContain(MAX_BATCH);
    expect(staged.receipt.activationCommitted).toBe(false);
  } finally {
    put.mockRestore();
    get.mockRestore();
    await release(action);
  }
  expect(getDb().prepare('SELECT * FROM closure_craft_entry ORDER BY craft_id').all()).toEqual(
    before,
  );
  expect(getDb().prepare('SELECT total_changes() AS n').get()).toEqual(changes);
  expect(publishedVectorIntegrationOwner()).toBe(f.model.integration);
  expect(next.session.dispose).toHaveBeenCalledOnce();
});

let parsedRevocationPreparation: Awaited<ReturnType<typeof prepareParsedNumeric>> | undefined;
let parsedRevocationFixture:
  | {
      prepared: NonNullable<typeof parsedRevocationPreparation>;
      action: GlobalMaterialDerivedIndexAction;
      abort: AbortController;
    }
  | undefined;
beforeEach(async (context) => {
  parsedRevocationPreparation = undefined;
  parsedRevocationFixture = undefined;
  if (/^GN5[7-9] /.test(context.task.name))
    parsedRevocationPreparation = await prepareParsedNumeric(false, 1);
});
beforeEach(async () => {
  if (!parsedRevocationPreparation) return;
  const prepared = parsedRevocationPreparation,
    abort = new AbortController();
  const action = await issued(
    prepared.f,
    prepared.admission.globalMaterials!,
    prepared.model.integration,
    undefined,
    abort.signal,
  );
  parsedRevocationFixture = { prepared, action, abort };
});

async function assertParsedSdkRevocation(kind: 'source' | 'native-cancel' | 'model') {
  const { prepared, action, abort } = parsedRevocationFixture!,
    { f, model, observation } = prepared;
  const rows = indexedRows(f.job.sourceId),
    entered = readGate(),
    resume = readGate();
  const actualPut = SqliteVecVectorStore.prototype.put,
    actualGet = SqliteVecVectorStore.prototype.get;
  // Suspend only after the actual SDK has completed; the real records/acks pass
  // through unchanged. This exercises the preparation's post-await gate.
  const put =
    kind === 'source'
      ? vi.spyOn(SqliteVecVectorStore.prototype, 'put').mockImplementation(async function (
          this: SqliteVecVectorStore,
          records,
        ) {
          const result = await actualPut.call(this, records);
          entered.release();
          await resume.promise;
          return result;
        })
      : undefined;
  const get =
    kind !== 'source'
      ? vi.spyOn(SqliteVecVectorStore.prototype, 'get').mockImplementation(async function (
          this: SqliteVecVectorStore,
          keys,
        ) {
          const records = await actualGet.call(this, keys);
          entered.release();
          await resume.promise;
          return records;
        })
      : undefined;
  const rebuilding = runGlobalMaterialDerivedIndex(action, async () =>
    rebuildDocumentParseIndex(observation),
  );
  const settled = rebuilding.then(
    () => ({ completed: true as const }),
    (error: unknown) => ({ error }),
  );
  let rejection: unknown;
  try {
    await entered.promise;
    expect(model.global).toHaveBeenCalledOnce();
    if (kind === 'source')
      writeFileSync(f.sourcePath, '%PDF actual edit during parsed native put acknowledgement');
    else if (kind === 'native-cancel') abort.abort(new Error('exact-parsed-native-cancel'));
    else await model.runtime.unload();
    resume.release();
    const outcome = await settled;
    expect('error' in outcome).toBe(true);
    if (!('error' in outcome)) throw new Error('parsed-revocation-published');
    rejection = outcome.error;
    expect(rejection).toBeInstanceOf(Error);
    expect(String(rejection)).toMatch(
      kind === 'source'
        ? /source|inventory/
        : kind === 'native-cancel'
          ? /exact-parsed-native-cancel|action-released/
          : /stale|epoch|unloaded|selection|not-ready/,
    );
  } finally {
    resume.release();
    put?.mockRestore();
    get?.mockRestore();
    if (kind === 'native-cancel' && rejection !== undefined) {
      // Native abort already closes and joins the actual in-flight callback;
      // its settled close deliberately rethrows that same callback refusal.
      await expect(action.close()).rejects.toBe(rejection);
      expect(
        f.runtime.adapter.transactionSync((tx) =>
          tx.getSync<{ cancelled: number }>(
            'SELECT cancelled FROM closure_pi_authority WHERE scope_id=?',
            action.conversationId,
          ),
        )!.cancelled,
      ).toBe(1);
      await model.integration.resources.drain();
      const index = heldActions.findIndex((value) => value.action === action);
      expect(index).toBeGreaterThanOrEqual(0);
      heldActions.splice(index, 1);
    } else await release(action);
  }
  expect(indexedRows(f.job.sourceId)).toEqual(rows);
  expect(
    getDb()
      .prepare(
        'SELECT count(*) AS n FROM closure_vector_payload WHERE owner_hash IS NOT NULL AND retired=0',
      )
      .get(),
  ).toEqual({ n: 0 });
  expect(publishedVectorIntegrationOwner()).toBe(model.integration);
  expect(f.extraction.withEndpoint).not.toHaveBeenCalled();
}
it('GN57 actual parsed SDK put acknowledgement cannot publish after its retained raw source changes', async () => {
  await assertParsedSdkRevocation('source');
});
it('GN58 actual parsed SDK readback cannot publish after the genuine held native action is cancelled', async () => {
  await assertParsedSdkRevocation('native-cancel');
});
it('GN59 actual parsed SDK readback cannot publish after the actual selected model runtime is unloaded', async () => {
  await assertParsedSdkRevocation('model');
});
