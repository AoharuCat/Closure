/** Same-registration resource cases: real consumer, source/artifact and SQL;
 * existing controlled native stamp/store and vector resource ports, no model I/O. */
import Database from 'better-sqlite3';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Material, PiNativeGlobalMaterialScope } from '@closure/shared-contracts';
import type { ClosurePiDurableRuntime } from '../main/runtime/piDurable/factory';
import type { GlobalMaterialOwnerRuntime } from '../main/runtime/piDurable/globalMaterialOwner';
import type { DocumentParseJob, DocumentParseOriginal } from '../main/research/documentParseJob';
import { rmBestEffort } from './rmBestEffort';
import { materialFromRowSnapshot } from '../main/db/materialIndexer';
import { materialIdFor } from '../main/ipc/toolHandlers/materialIngest';

const f = vi.hoisted(() => ({
  root: '',
  row: undefined as unknown as Material,
  db: undefined as Database.Database | undefined,
  jobs: new Map<string, DocumentParseJob>(),
  sourceIndexes: new Map<string, string[]>(),
  nativeSeq: 0,
  rowCodec: undefined as ((raw: string) => Material | null) | undefined,
  sourceListGate: undefined as Promise<void> | undefined,
  listEntered: vi.fn(),
  listError: undefined as Error | undefined,
  namespace: undefined as unknown as DocumentParseOriginal['namespace'],
  sourceReadGate: undefined as Promise<void> | undefined,
  vectorGate: undefined as Promise<void> | undefined,
  sharedNativeReads: false,
  currents: [] as Array<() => boolean>,
  insideWriter: undefined as (() => Promise<void>) | undefined,
  readbackGate: undefined as Promise<void> | undefined,
  readbackEntered: vi.fn(),
  readEntered: vi.fn(),
  vectorEntered: vi.fn(),
  factory: vi.fn(),
  dispatch: vi.fn(),
  ownerCurrent: vi.fn(),
  materialAdmission: vi.fn(),
  beforeRow: undefined as unknown as Material,
  globalAdmission: false,
  globalRequest: 'actual-captured-request',
  numeric: true,
  publication: undefined as unknown,
  configCurrent: vi.fn(),
}));
vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('../main/ipc/nativeMainFrame', () => ({ requireCurrentMainFrame: vi.fn() }));
vi.mock('../main/ipc/projectIpc', () => ({ getSenderWatchedProjectDir: () => f.root }));
vi.mock('../main/fs/projectWriteLock', () => ({
  assertProjectRestoreAdmissionOpen: vi.fn(),
  registerShadowWorkspaceLockResolver: vi.fn(),
}));
vi.mock('../main/fs/sourceObserver', () => ({
  resolveProjectWorkIdentity: () => ({
    ok: true,
    identity: { namespace: 'project', workId: 'writer-work', registryId: 'writer-registry' },
  }),
  observeSourceLive: () => ({
    ok: true,
    observation: {
      ref: {
        work:
          f.namespace.kind === 'project'
            ? { namespace: 'project', workId: 'writer-work', registryId: 'writer-registry' }
            : { namespace: 'global' },
        domain: 'material',
        sourceId: f.row.materialId,
        clock: 'material-content-hash',
        revision: f.row.contentHash,
      },
    },
  }),
}));
vi.mock('../main/db/materialIndexer', () => ({
  getMaterialRow: (id: string) => (id === f.row.materialId ? structuredClone(f.row) : null),
  resolveMaterialLane: (lane: { scope: string }) => ({
    scope: lane.scope,
    projectId: lane.scope === 'global' ? null : 'writer-registry',
    materialsRoot: path.join(f.root, 'materials'),
  }),
  relInMaterialsOfSourcePath: (row: Material) =>
    row.provenance.sourcePath.replace(/^materials\//, ''),
  derivedRelPathForMaterial: () => '.derived/a.md',
  materialFromRowSnapshot: (raw: string) => {
    if (!f.rowCodec) throw new Error('fixture-row-codec-not-loaded');
    return f.rowCodec(raw);
  },
  withMaterialResourceAdmission: f.materialAdmission,
  upsertMaterialRow: vi.fn(),
}));
vi.mock('../main/research/docParserConfigV2', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../main/research/docParserConfigV2')>()),
  assertDocumentParserConfigCurrent: f.configCurrent,
  readDocParserV2View: vi.fn(),
  captureDocumentParserConfig: vi.fn(),
}));
vi.mock('../main/research/documentParseNativeStore', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../main/research/documentParseNativeStore')>()),
  createDocumentParseNativeStore: (_runtime: unknown, namespace: string) => ({
    read: async (id: string) => {
      f.readEntered(id);
      if (f.sourceReadGate) await f.sourceReadGate;
      return f.sharedNativeReads ? f.jobs.get(id) : structuredClone(f.jobs.get(id));
    },
    list: async (sourceId: string) => {
      f.listEntered();
      if (f.sourceListGate) await f.sourceListGate;
      if (f.listError) throw f.listError;
      // Controlled native source-index contents, not an inventory selector.
      return (f.sourceIndexes.get(namespace + '\n' + sourceId) ?? []).map((id) => {
        const job = f.jobs.get(id);
        if (!job) throw new Error('mineru-native-job-missing');
        return structuredClone(job);
      });
    },
    listAll: async () =>
      [...f.jobs.values()].filter((job) => JSON.stringify(job.original.namespace) === namespace),
    write: vi.fn(),
  }),
}));
vi.mock('../main/db/vectorIntegration', () => ({
  vectorWriterDb: () => f.db!,
  initVectorProjection: vi.fn(),
  VECTOR_POLICIES: { documentParse: 'controlled-writer-port' },
  captureVectorSource: async () => ({ refs: [], current: () => true }),
  documentParseRowOwned: () => true,
  readVectorOriginal: <T>(read: () => T) => read(),
  prepareWriterVectors: async (
    source: { current: () => boolean },
    _policy: unknown,
    _hash: unknown,
    items: unknown[],
  ) => {
    f.currents.push(source.current);
    f.vectorEntered();
    if (f.insideWriter) await f.insideWriter();
    if (f.vectorGate) await f.vectorGate;
    return {
      vectors: f.numeric ? items.map(() => [1, 0]) : null,
      modelId: 'controlled-vector',
      reason: 'explicit-provider-owner-unavailable',
      assertCurrent: () => {},
      publish: () => {},
      dispose: () => {},
    };
  },
  prepareGlobalMaterialLexicalVectors: () => ({
    vectors: null,
    modelId: null,
    assertCurrent: () => {},
    publish: () => {},
    dispose: () => {},
  }),
  qualifyWriterEntries: async (_lane: unknown, ids: string[]) => {
    f.readbackEntered();
    if (f.readbackGate) await f.readbackGate;
    return ids;
  },
  hasCurrentVectorProjection: async () => true,
  hasCurrentGlobalDocumentParseVectors: async () => true,
}));
// Observe the actual factory and its actual dispatch, never substitute its implementation.
vi.mock('../main/db/documentParseIndexConsumer', async (original) => {
  const actual = await original<typeof import('../main/db/documentParseIndexConsumer')>();
  return {
    ...actual,
    createDocumentParseIndexConsumer: (
      ports: Parameters<typeof actual.createDocumentParseIndexConsumer>[0],
    ) => {
      f.factory(ports);
      const consumer = actual.createDocumentParseIndexConsumer(ports);
      return {
        ...consumer,
        indexArtifact: async (...args: Parameters<typeof consumer.indexArtifact>) => {
          f.dispatch(...args);
          return consumer.indexArtifact(...args);
        },
      };
    },
  };
});

import {
  registerDocumentParseNativeOwner,
  withDocumentParseNativeOwnerOpening,
  getDocumentParseIndexResources,
  sealDocumentParseIntake,
  withDocumentParseLocalQuiescence,
  type DocumentParseNativeOwnerRegistration,
} from '../main/research/documentParseService';
import { newDocumentParseJob, documentParseRecipe } from '../main/research/documentParseJob';
import { readDocumentParseSource } from '../main/research/documentParseSource';
import {
  decodeDocumentParseArchive,
  persistDocumentParseArchive,
  documentParseManifestHash,
  readDocumentParseArtifact,
} from '../main/research/documentParseArtifacts';

const sha = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');
const globalScope: PiNativeGlobalMaterialScope = {
  kind: 'global-materials',
  storeId: 'actual-store',
  libraryId: 'actual-library',
  libraryGeneration: 1,
  rootBindingRevision: 1,
};
let registration: DocumentParseNativeOwnerRegistration;
const sourceIndexKey = (namespace: DocumentParseOriginal['namespace'], sourceId: string) =>
  JSON.stringify(namespace) + '\n' + sourceId;
// Materialize controlled native records so the REAL consumer runs its exact SQL
// stamp query against the job AND independently ordered source-index documents.
function syncNativeDocuments() {
  const put = (kind: string, key: string, value: unknown) => {
    const record = JSON.stringify(value),
      k = kind,
      v = key;
    const prior = f
      .db!.prepare('SELECT id,record FROM documents WHERE kind=? AND key_value=?')
      .get(k, v) as { id: number; record: string } | undefined;
    if (prior?.record === record) return;
    f.db!.prepare(
      'INSERT INTO documents(kind,key_value,record) VALUES(?,?,?) ON CONFLICT(kind,key_value) DO UPDATE SET record=excluded.record',
    ).run(k, v, record);
    const row = f
      .db!.prepare('SELECT id FROM documents WHERE kind=? AND key_value=?')
      .get(k, v) as { id: number };
    f.db!.prepare('INSERT INTO document_revisions(document_id,seq) VALUES(?,?)').run(
      row.id,
      ++f.nativeSeq,
    );
  };
  for (const job of f.jobs.values())
    put('closure.documentParseJob', sourceIndexKey(job.original.namespace, job.jobId), job);
  for (const [key, jobs] of f.sourceIndexes) put('closure.documentParseSources', key, { jobs });
}
function rowSnapshot(row: Material) {
  return {
    material_id: row.materialId,
    scope: row.scope,
    project_id: row.projectId,
    kind: row.kind,
    name: row.name,
    format: row.format,
    source_path: row.provenance.sourcePath,
    content_hash: row.contentHash,
    source_byte_hash: row.sourceByteHash ?? null,
    char_count: row.quality.charCount,
    status: row.status,
    delete_proof_json: null,
    provenance_json: JSON.stringify(row.provenance),
    quality_json: JSON.stringify(row.quality),
    chapters_json: JSON.stringify(row.chapters),
    chunk_spans_json: JSON.stringify(row.chunkSpans),
  };
}
function install(namespace = f.namespace) {
  const runtime = {
    adapter: {
      transactionSync: (read: (tx: unknown) => unknown) => {
        syncNativeDocuments();
        return read({
          allSync: (sql: string, ...args: unknown[]) => f.db!.prepare(sql).all(...args),
        });
      },
    },
  } as unknown as ClosurePiDurableRuntime;
  const global =
    namespace.kind === 'global-materials'
      ? ({
          binding: { scope: namespace },
          assertParserIntakeCurrent() {
            if (!f.globalAdmission) throw new Error('actual-global-admission-required');
          },
          captureReadWitness: () => ({ assertCurrent: () => f.ownerCurrent() }),
          readRetainedParserOriginals: () => [f.publication],
          readParserPublicationCompletion: () => ({ originalRequestId: f.globalRequest }),
        } as unknown as GlobalMaterialOwnerRuntime)
      : undefined;
  // A parser-specific override must not replace the exposed real factory resource.
  registration = withDocumentParseNativeOwnerOpening(() =>
    registerDocumentParseNativeOwner({
      runtime,
      namespace,
      artifactRoot: path.join(f.root, 'artifacts'),
      assertCurrent: f.ownerCurrent,
      global,
      indexArtifact: async () => {
        throw new Error('parser-only callback must not run');
      },
    }),
  );
  return registration;
}
beforeEach(async () => {
  // Load only the released decoder after all boundary mocks are installed;
  // importing the real cyclic indexer while constructing its mock would bind
  // its real registry/path ports into the consumer instead of controlled ports.
  f.rowCodec = (
    await vi.importActual<typeof import('../main/db/materialIndexer')>('../main/db/materialIndexer')
  ).materialFromRowSnapshot;
  f.root = mkdtempSync(path.join(os.tmpdir(), 'task10-index-writer-'));
  f.jobs.clear();
  f.sourceIndexes.clear();
  f.nativeSeq = 0;
  f.sourceListGate = undefined;
  f.listError = undefined;
  f.listEntered.mockReset();
  for (const fn of [
    f.factory,
    f.dispatch,
    f.ownerCurrent,
    f.materialAdmission,
    f.readEntered,
    f.readbackEntered,
    f.vectorEntered,
    f.configCurrent,
  ])
    fn.mockReset();
  f.sourceReadGate = undefined;
  f.vectorGate = undefined;
  f.readbackGate = undefined;
  f.sharedNativeReads = false;
  f.currents = [];
  f.insideWriter = undefined;
  f.globalAdmission = false;
  f.numeric = true;
  f.namespace = {
    kind: 'project',
    projectPath: f.root,
    workId: 'writer-work',
    registryId: 'writer-registry',
  };
  mkdirSync(path.join(f.root, 'materials', '.derived'), { recursive: true });
  writeFileSync(
    path.join(f.root, 'materials', 'a.pdf'),
    Buffer.from('%PDF controlled binary\0\xff'),
  );
  f.row = {
    materialId: 'mat-123456789abc',
    kind: 'reference',
    chapters: [],
    chunkSpans: [],
    quality: {
      ok: true,
      scanned: false,
      nonUtf8: false,
      parseNotes: [],
      charCount: 0,
      chapterDetection: { method: 'none', confidence: 'low', matchedFormats: [] },
    },
    name: 'Retained PDF',
    scope: 'project',
    projectId: 'writer-registry',
    format: 'pdf',
    status: 'ready',
    contentHash: 'sha256:' + 'a'.repeat(64),
    provenance: {
      sourcePath: 'materials/a.pdf',
      medium: 'pdf',
      tier: 'original',
      via: 'fixture',
      extractor: 'mineru',
      ingestedAt: '2026-11-01',
      author: null,
      lang: null,
      originDate: null,
      description: null,
      url: null,
    },
  };
  f.db = new Database(':memory:');
  f.db.exec(`CREATE TABLE closure_entry(entry_id TEXT PRIMARY KEY,name TEXT,body_text TEXT,content_hash TEXT,model TEXT,dim INTEGER,
    source_proof_json TEXT,project_id TEXT,entry_type TEXT,source_kind TEXT,visibility TEXT,index_text TEXT);
    CREATE TABLE closure_craft_entry(craft_id TEXT PRIMARY KEY,name TEXT,body_text TEXT,content_hash TEXT,model TEXT,dim INTEGER,source_proof_json TEXT,craft_type TEXT,source_kind TEXT,rating_scope TEXT NOT NULL DEFAULT 'general');
    CREATE TABLE closure_vector_payload(lane TEXT,owner_kind TEXT,retired INTEGER,owner_hash TEXT,entry_id TEXT,source_json TEXT);
    CREATE TABLE documents(id INTEGER PRIMARY KEY,kind TEXT,key_value TEXT,record TEXT,retired_at INTEGER,UNIQUE(kind,key_value));
    CREATE TABLE document_revisions(document_id INTEGER,seq INTEGER);
    CREATE TABLE closure_material(material_id TEXT PRIMARY KEY,scope TEXT,project_id TEXT,kind TEXT,name TEXT,format TEXT,source_path TEXT,
      content_hash TEXT,source_byte_hash TEXT,char_count INTEGER,status TEXT,delete_proof_json TEXT,provenance_json TEXT,quality_json TEXT,chapters_json TEXT,chunk_spans_json TEXT)`);
  install();
});
afterEach(async () => {
  await registration.drain().catch(() => {});
  registration();
  f.db!.close();
  rmBestEffort(f.root);
});
async function retained(blank = false) {
  if (f.namespace.kind === 'global-materials')
    f.row.materialId = materialIdFor('global', 'a.pdf', '');
  const input = readDocumentParseSource(
    path.join(f.root, 'materials', 'a.pdf'),
    path.join(f.root, 'materials'),
  );
  f.row.sourceByteHash = 'sha256:' + input.source.sha256;
  f.beforeRow = structuredClone(f.row);
  const config: DocumentParseOriginal['config'] = {
    version: 2,
    revision: 'writer-config',
    mode: 'online',
    local: { tier: 'advanced', ocrMode: 'auto' },
    online: {
      modelVersion: 'vlm',
      isOcr: true,
      enableFormula: true,
      enableTable: true,
      language: 'ch',
      allowAdultCloudUpload: false,
    },
  };
  const original: DocumentParseOriginal = {
    namespace: f.namespace,
    sourcePath: 'a.pdf',
    sourceByteHash: f.row.sourceByteHash,
    sourceInput: input.source,
    sourceRef: {
      work:
        f.namespace.kind === 'project'
          ? { namespace: 'project', workId: 'writer-work', registryId: 'writer-registry' }
          : { namespace: 'global' },
      domain: 'material',
      sourceId: f.row.materialId,
      clock: 'material-content-hash',
      revision: f.row.contentHash,
    },
    config,
    recipe: documentParseRecipe(config),
    registeredMaterialHash: sha(
      JSON.stringify(materialFromRowSnapshot(JSON.stringify(rowSnapshot(f.row)))),
    ),
    derivedBeforeHash: null,
    capturedAt: 1,
    expectedPages: 1,
  };
  const job = newDocumentParseJob(f.row.materialId, original),
    zip = new JSZip();
  zip.file('full.md', blank ? '' : 'retained OCR');
  zip.file(
    'layout.json',
    JSON.stringify({
      _backend: 'vlm',
      _version_name: '3.4.5',
      pdf_info: [
        {
          page_idx: 0,
          page_size: [400, 800],
          para_blocks: blank
            ? []
            : [
                {
                  type: 'text',
                  bbox: [0, 0, 400, 800],
                  lines: [{ spans: [{ type: 'text', content: 'retained OCR' }] }],
                },
              ],
          discarded_blocks: [],
        },
      ],
    }),
  );
  const raw = await zip.generateAsync({ type: 'uint8array' }),
    decoded = await decodeDocumentParseArchive(raw, {
      jobId: job.jobId,
      sourceByteHash: original.sourceByteHash,
      recipeHash: job.recipeHash,
    });
  // Same retained producer normalization as the completed executor: verified full
  // one-page upstream inventory and its actual reported parser/backend recipe.
  expect(decoded.artifact.pages).toHaveLength(1);
  decoded.artifact.coverage = 'complete';
  job.actualRecipeHash = sha(
    JSON.stringify([
      job.original.recipe,
      {
        parserVersion: decoded.artifact.parserVersion ?? null,
        actualTier: decoded.artifact.actualTier ?? null,
        actualBackend: decoded.artifact.actualBackend ?? null,
      },
    ]),
  );
  decoded.artifact.recipeHash = job.actualRecipeHash;
  persistDocumentParseArchive(path.join(f.root, 'artifacts'), job.jobId, raw, decoded);
  const derived = 'retained derived text';
  writeFileSync(path.join(f.root, 'materials', '.derived/a.md'), derived);
  f.row.contentHash = 'sha256:' + sha(derived);
  job.status = 'failed';
  job.coverage = 'complete';
  job.archiveHash = decoded.artifact.archiveHash;
  job.manifestHash = documentParseManifestHash(decoded.artifact);
  job.stages = {
    execution: 'done',
    fetch: 'done',
    persist: 'done',
    import: 'done',
    index: 'failed',
    notify: 'pending',
  };
  job.publicationIntent = {
    contentHash: f.row.contentHash,
    derivedSha256: sha(derived),
    ...(f.namespace.kind === 'global-materials'
      ? { globalPublicationRequestId: f.globalRequest }
      : {}),
  };
  f.jobs.set(job.jobId, structuredClone(job));
  const key = sourceIndexKey(f.namespace, job.sourceId);
  f.sourceIndexes.set(key, [...(f.sourceIndexes.get(key) ?? []), job.jobId]);
  const registryRow = rowSnapshot(f.row),
    columns = Object.keys(registryRow);
  f.db!.prepare(
    'INSERT OR REPLACE INTO closure_material(' +
      columns.join(',') +
      ') VALUES(' +
      columns.map(() => '?').join(',') +
      ')',
  ).run(...Object.values(registryRow));
  f.publication = {
    registeredMaterialRevision: f.row.contentHash,
    locator: { scope: f.namespace, requestId: f.globalRequest },
    sourcePath: 'a.pdf',
    rawSourceWitness: original.sourceByteHash,
    publication: {
      before: {
        registryRowJson: JSON.stringify(rowSnapshot(f.beforeRow)),
        derived: { source: { sha256: null } },
      },
      after: { material: structuredClone(f.row), derivedText: derived },
    },
  };
  const artifact = readDocumentParseArtifact(path.join(f.root, 'artifacts'), job.jobId, {
    sourceByteHash: original.sourceByteHash,
    recipeHash: job.actualRecipeHash,
    archiveHash: job.archiveHash,
    manifestHash: job.manifestHash,
  });
  return {
    job,
    artifact,
    locator: { namespace: f.namespace, sourceId: job.sourceId, jobId: job.jobId },
  };
}
it('exposes both actual ports from one registered factory and dispatches that factory exactly once', async () => {
  const { job, artifact, locator } = await retained(),
    ports = getDocumentParseIndexResources(f.namespace);
  expect(ports.documentParseIndexRead).toBe(registration.documentParseIndexRead);
  expect(ports.indexDocumentParseArtifact).toBe(registration.indexDocumentParseArtifact);
  const observed = await ports.documentParseIndexRead(locator);
  observed.assertCurrent();
  await ports.indexDocumentParseArtifact(observed.job, observed.artifact);
  expect(f.factory).toHaveBeenCalledOnce();
  expect(f.dispatch).toHaveBeenCalledExactlyOnceWith(job, artifact);
  expect(f.materialAdmission).not.toHaveBeenCalled();
  expect(f.vectorEntered).toHaveBeenCalledOnce();
  expect(f.db!.prepare('SELECT COUNT(*) AS n FROM closure_entry').get()).toEqual({ n: 2 });
  await registration.drain();
});
it('routes the real global pair without granting its separate caller admission', async () => {
  registration();
  f.namespace = globalScope;
  f.row = {
    ...f.row,
    scope: 'global',
    projectId: null,
    provenance: { ...f.row.provenance, sourcePath: 'a.pdf' },
  };
  install();
  const { job, artifact, locator } = await retained(true),
    ports = getDocumentParseIndexResources({ ...globalScope });
  await expect(ports.indexDocumentParseArtifact(job, artifact)).rejects.toThrow(
    'actual-global-admission-required',
  );
  expect(f.db!.prepare('SELECT COUNT(*) AS n FROM closure_craft_entry').get()).toEqual({ n: 0 });
  f.globalAdmission = true;
  f.dispatch.mockClear();
  await ports.indexDocumentParseArtifact(job, artifact);
  expect(f.dispatch).toHaveBeenCalledOnce();
  expect(f.factory).toHaveBeenCalledTimes(2);
  expect(f.db!.prepare('SELECT COUNT(*) AS n FROM closure_craft_entry').get()).toEqual({ n: 1 });
  (await ports.documentParseIndexRead(locator)).assertCurrent();
  expect(f.materialAdmission).not.toHaveBeenCalled();
  expect(() => getDocumentParseIndexResources({ ...globalScope, libraryGeneration: 2 })).toThrow(
    'mineru-index-namespace-mismatch',
  );
});
it('refuses missing registrations and foreign project work/path or global namespaces without activation', async () => {
  const namespace = f.namespace;
  if (namespace.kind !== 'project') throw new Error('project fixture');
  for (const foreign of [
    { ...namespace, workId: 'other' },
    { ...namespace, registryId: 'other' },
  ]) {
    expect(() => getDocumentParseIndexResources(foreign)).toThrow(
      'mineru-index-namespace-mismatch',
    );
  }
  expect(() =>
    getDocumentParseIndexResources({ ...namespace, projectPath: path.join(f.root, 'other') }),
  ).toThrow('mineru-native-owner-unavailable');
  expect(() => getDocumentParseIndexResources(globalScope)).toThrow(
    'mineru-native-owner-unavailable',
  );
  expect(f.factory).toHaveBeenCalledOnce();
  expect(f.dispatch).not.toHaveBeenCalled();
});
it.each(['namespace', 'job', 'artifact', 'native', 'source', 'member', 'owner'] as const)(
  'refuses %s mismatch on the actual store/artifact/source boundary',
  async (fault) => {
    const { job, artifact } = await retained();
    if (fault === 'namespace') job.original.namespace = globalScope;
    if (fault === 'job') job.jobId = 'foreign-job';
    if (fault === 'artifact') artifact.archiveHash = 'b'.repeat(64);
    if (fault === 'native') {
      const newer = structuredClone(job);
      newer.jobId = randomUUID();
      f.jobs.set(newer.jobId, newer);
      f.sourceIndexes.get(sourceIndexKey(f.namespace, job.sourceId))!.push(newer.jobId);
    }
    if (fault === 'source') writeFileSync(path.join(f.root, 'materials', 'a.pdf'), '%PDF changed');
    if (fault === 'member')
      writeFileSync(path.join(f.root, 'artifacts', job.jobId, 'members', 'full.md'), 'changed');
    if (fault === 'owner')
      f.ownerCurrent.mockImplementation(() => {
        throw new Error('actual-owner-closed');
      });
    await expect(registration.indexDocumentParseArtifact(job, artifact)).rejects.toThrow();
    expect(f.db!.prepare('SELECT COUNT(*) AS n FROM closure_entry').get()).toEqual({ n: 0 });
    expect(f.materialAdmission).not.toHaveBeenCalled();
  },
);
it.each(['seal', 'stop', 'owner', 'native'] as const)(
  'rechecks %s after an actual vector await and joins that entered write before drain',
  async (fault) => {
    const { job, artifact } = await retained();
    let open!: () => void;
    f.vectorGate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const writing = registration.indexDocumentParseArtifact(job, artifact);
    const rejected = expect(writing).rejects.toThrow();
    await vi.waitFor(() => expect(f.vectorEntered).toHaveBeenCalledOnce());
    if (fault === 'native') f.jobs.get(job.jobId)!.version++;
    if (fault === 'seal') registration.sealIntake();
    if (fault === 'stop') registration.stopWaiting();
    if (fault === 'owner')
      f.ownerCurrent.mockImplementation(() => {
        throw new Error('actual-owner-closed');
      });
    expect(() => registration()).toThrow('mineru-native-owner-drain-required');
    let drained = false;
    const drain = registration.drain().then(
      () => {
        drained = true;
      },
      () => {
        drained = true;
      },
    );
    await Promise.resolve();
    expect(drained).toBe(false);
    open();
    await rejected;
    await drain;
    expect(drained).toBe(true);
    expect(f.db!.prepare('SELECT COUNT(*) AS n FROM closure_entry').get()).toEqual({ n: 0 });
  },
);
it('checks cancellation after native read await before entering vector preparation', async () => {
  const { job, artifact } = await retained();
  let open!: () => void;
  f.sourceReadGate = new Promise<void>((resolve) => {
    open = resolve;
  });
  const writing = registration.indexDocumentParseArtifact(job, artifact),
    rejected = expect(writing).rejects.toThrow('waiting-stopped');
  await vi.waitFor(() => expect(f.readEntered).toHaveBeenCalledOnce());
  registration.stopWaiting();
  const drain = registration.drain().catch(() => {});
  open();
  await rejected;
  await drain;
  expect(f.vectorEntered).not.toHaveBeenCalled();
  await expect(registration.indexDocumentParseArtifact(job, artifact)).rejects.toThrow(
    'waiting-stopped',
  );
});
it('captured resources refuse replacement instead of following a new registration', async () => {
  const { job, artifact } = await retained(),
    old = getDocumentParseIndexResources(f.namespace);
  registration();
  install();
  await expect(old.indexDocumentParseArtifact(job, artifact)).rejects.toThrow(
    'mineru-native-owner-unavailable',
  );
  await expect(
    old.documentParseIndexRead({
      namespace: f.namespace,
      sourceId: job.sourceId,
      jobId: job.jobId,
    }),
  ).rejects.toThrow('mineru-native-owner-intake-sealed');
  expect(getDocumentParseIndexResources(f.namespace).indexDocumentParseArtifact).not.toBe(
    old.indexDocumentParseArtifact,
  );
  expect(f.dispatch).not.toHaveBeenCalled();
});
it('module fence blocks routing and new writes while drain waits for the actual entered factory', async () => {
  const { job, artifact } = await retained();
  let open!: () => void;
  f.vectorGate = new Promise<void>((resolve) => {
    open = resolve;
  });
  const writing = registration.indexDocumentParseArtifact(job, artifact),
    rejected = expect(writing).rejects.toThrow('mineru-native-intake-sealed');
  await vi.waitFor(() => expect(f.vectorEntered).toHaveBeenCalledOnce());
  const fence = sealDocumentParseIntake();
  expect(() => getDocumentParseIndexResources(f.namespace)).toThrow('mineru-native-intake-sealed');
  await expect(registration.indexDocumentParseArtifact(job, artifact)).rejects.toThrow(
    'mineru-native-intake-sealed',
  );
  let drained = false;
  const drain = fence.drain().then(
    () => {
      drained = true;
    },
    () => {
      drained = true;
    },
  );
  await Promise.resolve();
  expect(drained).toBe(false);
  open();
  await rejected;
  await drain;
  expect(drained).toBe(true);
  fence.resume();
  expect(f.db!.prepare('SELECT COUNT(*) AS n FROM closure_entry').get()).toEqual({ n: 0 });
});

it('rejects not-ready with the real factory reason while retaining complete parse facts', async () => {
  const { job, artifact } = await retained();
  f.numeric = false;
  await expect(registration.indexDocumentParseArtifact(job, artifact)).rejects.toThrow(
    'mineru-index-not-ready:explicit-provider-owner-unavailable',
  );
  expect(f.jobs.get(job.jobId)).toMatchObject({
    coverage: 'complete',
    stages: { execution: 'done', fetch: 'done', persist: 'done', import: 'done', index: 'failed' },
  });
  expect(f.db!.prepare('SELECT COUNT(*) AS n FROM closure_entry').get()).toEqual({ n: 2 });
  expect(f.dispatch).toHaveBeenCalledOnce();
});
it('retains the entered write through SQL readback and rejects the final callback after cancellation', async () => {
  const { job, artifact } = await retained();
  let open!: () => void;
  f.readbackGate = new Promise<void>((resolve) => {
    open = resolve;
  });
  const writing = registration.indexDocumentParseArtifact(job, artifact),
    rejected = expect(writing).rejects.toThrow('waiting-stopped');
  await vi.waitFor(() => expect(f.readbackEntered).toHaveBeenCalledOnce());
  expect(f.db!.prepare('SELECT COUNT(*) AS n FROM closure_entry').get()).toEqual({ n: 2 });
  registration.stopWaiting();
  let drained = false;
  const drain = registration.drain().then(
    () => {
      drained = true;
    },
    () => {
      drained = true;
    },
  );
  await Promise.resolve();
  expect(drained).toBe(false);
  expect(() => registration()).toThrow('mineru-native-owner-drain-required');
  open();
  await rejected;
  await drain;
  expect(drained).toBe(true);
  expect(f.jobs.get(job.jobId)!.stages.index).toBe('failed');
});

// Task8's real target staging stores this exact factory-created source.current
// closure and calls it later from activate(), outside the writer's ALS context.
it.each(['seal', 'stop', 'module-fence', 'handoff', 'retire', 'owner'] as const)(
  'escaped actual COW guard refuses %s after the writer has settled',
  async (boundary) => {
    const { job, artifact } = await retained();
    await registration.indexDocumentParseArtifact(job, artifact);
    expect(f.currents).toHaveLength(1);
    const current = f.currents[0];
    await registration.drain();
    expect(current()).toBe(true);
    if (boundary === 'seal') {
      registration.sealIntake();
      expect(current).toThrow('mineru-native-owner-intake-sealed');
    } else if (boundary === 'stop') {
      registration.stopWaiting();
      expect(current).toThrow('waiting-stopped');
    } else if (boundary === 'module-fence') {
      const fence = sealDocumentParseIntake();
      try {
        expect(current).toThrow('mineru-native-intake-sealed');
        await fence.drain();
      } finally {
        fence.resume();
      }
    } else if (boundary === 'handoff') {
      await withDocumentParseLocalQuiescence('http://127.0.0.1:8000', async () => {
        await Promise.resolve();
        expect(current).toThrow('mineru-parser-native-handoff');
      });
      expect(current()).toBe(true);
    } else if (boundary === 'retire') {
      registration();
      expect(current).toThrow('mineru-native-owner-unavailable');
    } else {
      f.ownerCurrent.mockImplementation(() => {
        throw new Error('actual-owner-closed');
      });
      expect(current).toThrow('actual-owner-closed');
    }
    expect(f.factory).toHaveBeenCalledOnce();
    expect(f.dispatch).toHaveBeenCalledOnce();
  },
);
it('keeps shared-snapshot accepted readers isolated from each writer original, including a reader entered inside writer scope', async () => {
  const { job, artifact, locator } = await retained();
  f.sharedNativeReads = true;
  const before = await registration.documentParseIndexRead(locator);
  let nested: Awaited<ReturnType<typeof registration.documentParseIndexRead>> | undefined;
  f.insideWriter = async () => {
    nested = await registration.documentParseIndexRead(locator);
  };
  await registration.indexDocumentParseArtifact(job, artifact);
  const after = await registration.documentParseIndexRead(locator),
    current = f.currents[0];
  expect(before.job.original).toBe(f.jobs.get(job.jobId)!.original);
  expect(nested!.job.original).toBe(before.job.original);
  expect(after.job.original).toBe(before.job.original);
  expect(current()).toBe(true);
  registration.stopWaiting();
  expect(current).toThrow('waiting-stopped');
  expect(() => before.assertCurrent()).not.toThrow();
  expect(() => nested!.assertCurrent()).not.toThrow();
  expect(() => after.assertCurrent()).not.toThrow();
  // Failed-maintenance resume may admit new work, but cannot revive the stopped
  // writer witness retained by an older staged target.
  const fence = sealDocumentParseIntake();
  await fence.drain();
  fence.resume();
  expect(current).toThrow('waiting-stopped');
  (await registration.documentParseIndexRead(locator)).assertCurrent();
});
it('captures each writer witness independently and leaves older accepted reader assertions unchanged', async () => {
  const { job, artifact, locator } = await retained();
  f.sharedNativeReads = true;
  await registration.indexDocumentParseArtifact(job, artifact);
  const first = f.currents[0];
  registration.stopWaiting();
  const fence = sealDocumentParseIntake();
  await fence.drain();
  fence.resume();
  await registration.indexDocumentParseArtifact(job, artifact);
  const second = f.currents[1];
  expect(first).toThrow('waiting-stopped');
  expect(second()).toBe(true);
  const reader = await registration.documentParseIndexRead(locator);
  registration.sealIntake();
  expect(second).toThrow('mineru-native-owner-intake-sealed');
  expect(() => reader.assertCurrent()).not.toThrow();
});
it('the same consumer captures caller inputs synchronously once and later guards ignore caller mutation', async () => {
  const { job, artifact } = await retained(),
    writing = registration.indexDocumentParseArtifact(job, artifact);
  expect(f.dispatch).toHaveBeenCalledOnce();
  expect(f.readEntered).toHaveBeenCalledOnce();
  job.original.namespace = globalScope;
  job.original.sourcePath = 'caller-mutated.pdf';
  artifact.archiveHash = 'b'.repeat(64);
  artifact.pages[0].blocks[0].text = 'caller-mutated text';
  await writing;
  expect(f.currents[0]()).toBe(true);
  expect(f.db!.prepare("SELECT body_text FROM closure_entry WHERE body_text<>''").all()).toEqual([
    { body_text: 'retained OCR' },
  ]);
  expect(f.factory).toHaveBeenCalledOnce();
  expect(f.dispatch).toHaveBeenCalledOnce();
});

it.each(['project', 'global'] as const)(
  'current port: %s returns the actual source-index CURRENT from the same factory, never a historical inventory choice',
  async (scope) => {
    if (scope === 'global') {
      registration();
      f.namespace = globalScope;
      f.row = {
        ...f.row,
        scope: 'global',
        projectId: null,
        provenance: { ...f.row.provenance, sourcePath: 'a.pdf' },
      };
      install();
    }
    const { job } = await retained(true),
      resources = getDocumentParseIndexResources(f.namespace),
      constructors = f.factory.mock.calls.length;
    const hidden = structuredClone(job);
    hidden.jobId = randomUUID();
    hidden.createdAt = Date.now() + 100000;
    f.jobs.set(hidden.jobId, hidden);
    expect(resources.documentParseIndexReadCurrent).toBe(
      registration.documentParseIndexReadCurrent,
    );
    expect(resources.documentParseIndexRead).toBe(registration.documentParseIndexRead);
    expect(resources.indexDocumentParseArtifact).toBe(registration.indexDocumentParseArtifact);
    const observed = await resources.documentParseIndexReadCurrent(job.sourceId);
    expect(observed?.job.jobId).toBe(job.jobId);
    observed!.assertCurrent();
    expect(observed?.globalPublicationRequestId).toBe(
      scope === 'global' ? f.globalRequest : undefined,
    );
    expect(f.factory).toHaveBeenCalledTimes(constructors);
    expect(f.dispatch).not.toHaveBeenCalled();
    expect(f.globalAdmission).toBe(false);
    expect(f.materialAdmission).not.toHaveBeenCalled();
  },
);
it('current port: no current source-index entry forwards undefined even when native job documents exist', async () => {
  const { job } = await retained();
  f.sourceIndexes.clear();
  expect(f.jobs.size).toBe(1);
  await expect(registration.documentParseIndexReadCurrent(job.sourceId)).resolves.toBeUndefined();
  expect(f.listEntered).toHaveBeenCalledOnce();
  expect(f.readEntered).not.toHaveBeenCalled();
});
it('current port: actual list refusal propagates the identical error instead of becoming no-current', async () => {
  const { job } = await retained(),
    error = new Error('controlled-current-refused');
  f.listError = error;
  await expect(registration.documentParseIndexReadCurrent(job.sourceId)).rejects.toBe(error);
  expect(f.readEntered).not.toHaveBeenCalled();
});
it.each(['pending', 'stale', 'corrupt'] as const)(
  'current port: %s CURRENT refuses without returning the formerly usable older job',
  async (state) => {
    const older = await retained();
    (await registration.documentParseIndexReadCurrent(older.job.sourceId))!.assertCurrent();
    const current = await retained();
    if (state === 'corrupt')
      writeFileSync(
        path.join(f.root, 'artifacts', current.job.jobId, 'members', 'full.md'),
        'corrupt current member',
      );
    else f.jobs.get(current.job.jobId)!.status = state;
    f.readEntered.mockClear();
    await expect(registration.documentParseIndexReadCurrent(current.job.sourceId)).rejects.toThrow(
      state === 'corrupt'
        ? 'mineru-artifact-corrupt'
        : 'mineru-index-retained-publication-incomplete',
    );
    expect(f.readEntered.mock.calls.every((call) => call[0] === current.job.jobId)).toBe(true);
    if (state === 'pending') expect(f.readEntered).not.toHaveBeenCalled();
  },
);
it.each(['list', 'read'] as const)(
  'current port: source-index mutation across the actual %s await rejects',
  async (boundary) => {
    const { job } = await retained();
    let open!: () => void;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    if (boundary === 'list') f.sourceListGate = gate;
    else f.sourceReadGate = gate;
    const reading = registration.documentParseIndexReadCurrent(job.sourceId),
      rejected = expect(reading).rejects.toThrow('mineru-index-native-job-changed');
    await vi.waitFor(() =>
      expect(boundary === 'list' ? f.listEntered : f.readEntered).toHaveBeenCalledOnce(),
    );
    const pending = structuredClone(job);
    pending.jobId = randomUUID();
    pending.status = 'pending';
    f.jobs.set(pending.jobId, pending);
    f.sourceIndexes.get(sourceIndexKey(f.namespace, job.sourceId))!.push(pending.jobId);
    open();
    await rejected;
  },
);
it('current port: the actual final witness refuses a later source-index replacement', async () => {
  const { job } = await retained(),
    observed = await registration.documentParseIndexReadCurrent(job.sourceId);
  observed!.assertCurrent();
  const pending = structuredClone(job);
  pending.jobId = randomUUID();
  pending.status = 'pending';
  f.jobs.set(pending.jobId, pending);
  f.sourceIndexes.get(sourceIndexKey(f.namespace, job.sourceId))!.push(pending.jobId);
  expect(() => observed!.assertCurrent()).toThrow('mineru-index-native-publication-changed');
});
it('current port: full namespace routing and captured disposal refuse without activating another factory', async () => {
  const { job } = await retained(),
    old = getDocumentParseIndexResources(f.namespace),
    namespace = f.namespace;
  if (namespace.kind !== 'project') throw new Error('project fixture');
  expect(() => getDocumentParseIndexResources({ ...namespace, workId: 'foreign-work' })).toThrow(
    'mineru-index-namespace-mismatch',
  );
  expect(() => getDocumentParseIndexResources({ ...globalScope })).toThrow(
    'mineru-native-owner-unavailable',
  );
  expect(f.factory).toHaveBeenCalledOnce();
  registration();
  install();
  await expect(old.documentParseIndexReadCurrent(job.sourceId)).rejects.toThrow(
    'mineru-native-owner-intake-sealed',
  );
  const resources = getDocumentParseIndexResources(namespace);
  expect(resources.documentParseIndexReadCurrent).toBe(registration.documentParseIndexReadCurrent);
  (await resources.documentParseIndexReadCurrent(job.sourceId))!.assertCurrent();
  expect(f.factory).toHaveBeenCalledTimes(2);
});
it('current port: entered current read retains accepted-reader semantics and drain joins it through sealing', async () => {
  const { job } = await retained();
  let open!: () => void;
  f.sourceListGate = new Promise<void>((resolve) => {
    open = resolve;
  });
  const reading = registration.documentParseIndexReadCurrent(job.sourceId);
  await vi.waitFor(() => expect(f.listEntered).toHaveBeenCalledOnce());
  const fence = sealDocumentParseIntake();
  let drained = false;
  const drain = fence.drain().then(() => {
    drained = true;
  });
  expect(() => registration()).toThrow('mineru-native-owner-drain-required');
  await expect(registration.documentParseIndexReadCurrent(job.sourceId)).rejects.toThrow(
    'mineru-native-intake-sealed',
  );
  await Promise.resolve();
  expect(drained).toBe(false);
  open();
  const observed = await reading;
  await drain;
  expect(drained).toBe(true);
  expect(() => observed!.assertCurrent()).not.toThrow();
  fence.resume();
});
it('current port: owner refusal during entered source-index read propagates while drain still waits', async () => {
  const { job } = await retained();
  let open!: () => void;
  f.sourceListGate = new Promise<void>((resolve) => {
    open = resolve;
  });
  const reading = registration.documentParseIndexReadCurrent(job.sourceId),
    error = new Error('controlled-owner-closed');
  const rejected = expect(reading).rejects.toBe(error);
  await vi.waitFor(() => expect(f.listEntered).toHaveBeenCalledOnce());
  f.ownerCurrent.mockImplementation(() => {
    throw error;
  });
  let drained = false;
  const drain = registration.drain().catch(() => {
    drained = true;
  });
  await Promise.resolve();
  expect(drained).toBe(false);
  open();
  await rejected;
  await drain;
  expect(drained).toBe(true);
});
it('current port: nested current observation exits writer scope and cannot inherit the escaped COW writer guard', async () => {
  const { job, artifact } = await retained();
  f.sharedNativeReads = true;
  let observed: Awaited<ReturnType<typeof registration.documentParseIndexReadCurrent>>;
  f.insideWriter = async () => {
    observed = await registration.documentParseIndexReadCurrent(job.sourceId);
  };
  await registration.indexDocumentParseArtifact(job, artifact);
  expect(observed!.job.original).toBe(f.jobs.get(job.jobId)!.original);
  registration.stopWaiting();
  expect(f.currents[0]).toThrow('waiting-stopped');
  expect(() => observed!.assertCurrent()).not.toThrow();
});
