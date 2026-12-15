import Database from 'better-sqlite3';
import { readNativeConsumedFile } from '../main/runtime/nativeConsumedFiles';
/** Real service + controller boundary, with synthetic owner/registry/network ports.
 * Native fencing and owner capture are exercised separately on the real adapter. */
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, renameSync, readFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import JSZip from 'jszip';
import type { IpcMainInvokeEvent } from 'electron';
import type { Material } from '@closure/shared-contracts';
import { afterEach, beforeEach, it, expect, vi } from 'vitest';
import type {
  DocumentParseJob,
  DocumentParseOriginal,
  DocumentParseJobOriginal,
  DocumentParseNativeInboxOriginal,
} from '../main/research/documentParseJob';
import type { ClosurePiDurableRuntime } from '../main/runtime/piDurable/factory';
import type { GlobalMaterialOwnerRuntime } from '../main/runtime/piDurable/globalMaterialOwner';
import { rmBestEffort } from './rmBestEffort';
import { boot, mainFrame } from './piDurable/globalMaterialOwnerFixture';

const f = vi.hoisted(() => ({
  root: '',
  material: undefined as unknown as Material,
  mode: 'online' as 'local' | 'online',
  revision: 'sha256:' + 'a'.repeat(64),
  hydrated: 0,
  jobs: new Map<string, DocumentParseJob<DocumentParseJobOriginal>>(),
  listGate: null as Promise<void> | null,
  listStarted: vi.fn(),
  readGate: null as Promise<void> | null,
  readStarted: vi.fn(),
  prepare: vi.fn(),
  resume: vi.fn(),
  fetch: vi.fn(),
  localResume: vi.fn(),
  localFetch: vi.fn(),
  upload: vi.fn(),
  write: vi.fn(),
  upsert: vi.fn(),
  index: vi.fn(),
  structuredIndex: vi.fn(),
  notify: vi.fn(),
  bait: false,
  directReads: 0,
  archiveReads: 0,
  crashCacheChild: false,
  rowLookup: undefined as undefined | ((id: string) => Material | null),
  bytes: Buffer.alloc(0),
  indexDb: undefined as Database.Database | undefined,
  numericReady: true,
  prepareVectors: vi.fn(),
  ownerGuard: vi.fn(),
  globalRead: undefined as unknown,
  onlineModel: 'vlm' as 'vlm' | 'pipeline',
  configTag: 'fixture-revision',
  metadataGate: null as Promise<void> | null,
  metadataStarted: vi.fn(),
  decodeSnapshot: vi.fn(),
}));
vi.mock('node:fs', async (original) => {
  const actual = await original<typeof import('node:fs')>();
  return {
    ...actual,
    readFileSync: (...args: unknown[]) => {
      if (typeof args[0] === 'string' && args[0].endsWith('original.zip')) f.archiveReads++;
      if (f.bait && args[0] === path.join(f.root, 'materials', 'a.pdf')) {
        f.directReads++;
        return Buffer.from('%PDF substituted bytes B');
      }
      return Reflect.apply(actual.readFileSync, actual, args);
    },
  };
});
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
    identity: { namespace: 'project', workId: 'fixture-work', registryId: 'fixture-registry' },
  }),
  observeSourceLive: () => ({
    ok: true,
    observation: {
      ref: {
        work: { namespace: 'project', workId: 'fixture-work', registryId: 'fixture-registry' },
        domain: 'material',
        sourceId: f.material.materialId,
        clock: 'material-content-hash',
        revision: f.revision,
      },
    },
  }),
}));
vi.mock('../main/db/materialIndexer', () => ({
  getMaterialRow: (id: string) => (f.rowLookup ? f.rowLookup(id) : f.material),
  resolveMaterialLane: (lane: { scope: string }) => ({
    scope: lane.scope,
    projectId: lane.scope === 'global' ? null : 'fixture-registry',
    materialsRoot: path.join(f.root, 'materials'),
  }),
  relInMaterialsOfSourcePath: (row: Material) =>
    row.scope === 'project'
      ? row.provenance.sourcePath.replace(/^materials\//, '')
      : row.provenance.sourcePath,
  derivedRelPathForMaterial: () => '.derived/a.md',
  materialFromRowSnapshot: (value: string) => f.decodeSnapshot(value),
  reindexMaterial: f.index,
  upsertMaterialRow: (row: Material) => {
    f.upsert(row);
    f.material = structuredClone(row);
    f.revision = row.contentHash;
  },
  withMaterialResourceAdmission: async (_lane: unknown, work: () => Promise<unknown>) => work(),
}));
vi.mock('../main/db/vectorIntegration', () => ({
  vectorWriterDb: () => {
    if (!f.indexDb) throw new Error('synthetic vector port not installed');
    return f.indexDb;
  },
  initVectorProjection: vi.fn(),
  readVectorOriginal: <T>(read: () => T) => read(),
  captureVectorSource: async () => ({
    work: { namespace: 'project', workId: 'fixture-work', registryId: 'fixture-registry' },
    refs: [],
    current: () => true,
  }),
  VECTOR_POLICIES: { documentParse: 'controlled-parsed-policy' },
  documentParseRowOwned: () => true,
  prepareWriterVectors: async (
    _source: unknown,
    _policy: unknown,
    _hash: unknown,
    items: unknown[],
  ) => {
    f.prepareVectors();
    return {
      vectors: f.numericReady ? items.map(() => [1, 0]) : null,
      modelId: f.numericReady ? 'controlled-numeric-port' : null,
      reason: 'explicit-provider-owner-unavailable',
      assertCurrent: () => {},
      publish: () => {},
      dispose: () => {},
    };
  },
  qualifyWriterEntries: async (_lane: unknown, ids: string[]) => ids,
  hasCurrentVectorProjection: async () => f.numericReady,
  hasCurrentGlobalDocumentParseVectors: async () => f.numericReady,
}));
vi.mock('../main/ipc/materialNotify', () => ({ sendMaterialChanged: f.notify }));
vi.mock('../main/runtime/piDurable/globalMaterialPublication', () => ({
  readGlobalMaterialPublication: () =>
    f.globalRead ?? { registryRowJson: null, derived: { text: null, source: { sha256: null } } },
}));
vi.mock('../main/research/docParserConfigV2', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../main/research/docParserConfigV2')>()),
  readDocParserV2View: () => ({
    revision: f.configTag,
    mode: f.mode,
    readiness: f.mode === 'local' ? 'local-runtime-not-ready' : 'ready',
    local: { tier: 'advanced' },
  }),
  captureDocumentParserConfig: () => ({
    revision: f.configTag,
    mode: f.mode,
    local: { tier: 'advanced', ocrMode: 'auto' },
    online: {
      modelVersion: f.onlineModel,
      isOcr: true,
      enableFormula: true,
      enableTable: true,
      language: 'ch',
    },
  }),
  assertDocumentParserConfigCurrent: vi.fn(),
  documentParserSnapshotKey: () => 'synthetic-key',
}));
vi.mock('../main/research/documentParserRuntime', () => ({
  captureDocumentParserRuntime: vi.fn(),
  documentParserLocalCapability: () => ({
    available: false,
    reason: 'local-runtime-not-installed',
    recommendOnline: true,
  }),
}));
vi.mock('../main/research/docParsing', async (original) => ({
  ...(await original<typeof import('../main/research/docParsing')>()),
  readPdfPageCount: async () => {
    f.metadataStarted();
    if (f.metadataGate) await f.metadataGate;
    return { pageCount: 2 };
  },
}));
vi.mock('../main/research/mineruProtocol', async (original) => ({
  ...(await original<typeof import('../main/research/mineruProtocol')>()),
  prepareMineruHosted: f.prepare,
  resumeMineruHosted: f.resume,
  fetchMineruHostedArtifact: f.fetch,
  uploadMineruHosted: f.upload,
  resumeMineruLocal: f.localResume,
  fetchMineruLocalArtifact: f.localFetch,
}));
vi.mock('../main/research/documentParseNativeStore', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../main/research/documentParseNativeStore')>()),
  createDocumentParseNativeStore: (_runtime: unknown, namespaceKey: string) => ({
    listAll: async () =>
      [...f.jobs.values()]
        .filter((job) => JSON.stringify(job.original.namespace) === namespaceKey)
        .map((job) => structuredClone(job)),
    read: async (id: string) => {
      f.readStarted();
      if (f.readGate) await f.readGate;
      return structuredClone(f.jobs.get(id));
    },
    list: async (source: string, options?: { limit?: number; newestFirst?: boolean }) => {
      f.listStarted();
      if (f.listGate) await f.listGate;
      let jobs = [...f.jobs.values()].filter((job) => job.sourceId === source);
      if (options?.newestFirst) jobs.reverse();
      if (options?.limit !== undefined) jobs = jobs.slice(0, options.limit);
      f.hydrated += jobs.length;
      return jobs.map((x) => structuredClone(x));
    },
    write: async (
      job: DocumentParseJob<DocumentParseJobOriginal>,
      version: number | undefined,
      assertCurrent: () => void,
    ) => {
      assertCurrent();
      await f.write(job, version);
      assertCurrent();
      expect(f.jobs.get(job.jobId)?.version).toBe(version);
      f.jobs.set(job.jobId, structuredClone(job));
      if (f.crashCacheChild && job.cacheFromJobId && version === undefined) {
        f.crashCacheChild = false;
        throw new Error('synthetic lost child commit acknowledgement');
      }
    },
  }),
}));

import {
  registerDocumentParseNativeOwner,
  runDocumentParseAction,
  getDocumentParseState,
  getDocumentParseAsset,
  readRetainedDocumentParse,
  readRetainedDocumentPdf,
  parseNativeInboxDocumentPdf,
  readNativeInboxDocumentParse,
  withDocumentParseLocalQuiescence,
  sealDocumentParseIntake,
  withDocumentParseNativeOwnerOpening,
  type DocumentParseNativeInboxContext,
  type DocumentParseNativeOwnerRegistration,
  type DocumentParseIndexContext,
} from '../main/research/documentParseService';
import { captureDocumentParserRuntime } from '../main/research/documentParserRuntime';
import type { MineruPrivateRuntimeOwner } from '../main/research/documentParserRuntime';
import { newDocumentParseJob, documentParseRecipe } from '../main/research/documentParseJob';
import { readDocumentParseSource } from '../main/research/documentParseSource';
import {
  decodeDocumentParseArchive,
  persistDocumentParseArchive,
  documentParseManifestHash,
} from '../main/research/documentParseArtifacts';
import { composeDerivedText, materialIdFor } from '../main/ipc/toolHandlers/materialIngest';
function registerOwner(input: Parameters<typeof registerDocumentParseNativeOwner>[0]) {
  return withDocumentParseNativeOwnerOpening(() => registerDocumentParseNativeOwner(input));
}
let release: DocumentParseNativeOwnerRegistration;
beforeEach(() => {
  f.root = mkdtempSync(path.join(os.tmpdir(), 'task10-service-'));
  f.jobs.clear();
  f.mode = 'online';
  f.revision = 'sha256:' + 'a'.repeat(64);
  f.hydrated = 0;
  f.listGate = null;
  f.listStarted.mockReset();
  f.readGate = null;
  f.readStarted.mockReset();
  f.bait = false;
  f.directReads = 0;
  f.archiveReads = 0;
  f.crashCacheChild = false;
  f.rowLookup = undefined;
  f.upload.mockReset().mockImplementation(async (upload) => ({
    state: 'submission-unknown',
    reason: 'transport',
    remote: upload.remote,
  }));
  f.prepare.mockReset().mockResolvedValue({ state: 'submission-unknown', reason: 'transport' });
  f.resume.mockReset().mockImplementation(async (remote) => ({
    state: 'execution-completed',
    remote,
    raw: {},
    coverage: 'unknown',
    files: [],
    zipUrl: 'https://synthetic.invalid/refreshed-result',
  }));
  f.localResume.mockReset();
  f.localFetch.mockReset();
  f.fetch.mockReset().mockRejectedValue(new Error('mineru-artifact-fetch-failed'));
  f.index.mockReset().mockResolvedValue({ outcome: 'hash-skip' });
  f.notify.mockReset().mockReturnValue({ sent: 1, failed: 0 });
  vi.mocked(captureDocumentParserRuntime)
    .mockReset()
    .mockImplementation(() => {
      throw new Error('mineru-local-runtime-not-ready');
    });
  f.onlineModel = 'vlm';
  f.configTag = 'fixture-revision';
  f.metadataGate = null;
  f.metadataStarted.mockReset();
  f.decodeSnapshot.mockReset().mockReturnValue(null);
  f.globalRead = undefined;
  f.indexDb = undefined;
  f.numericReady = true;
  f.prepareVectors.mockReset();
  f.ownerGuard.mockReset();
  f.write.mockReset();
  f.upsert.mockReset();
  f.structuredIndex.mockReset().mockResolvedValue(undefined);
  const materials = path.join(f.root, 'materials');
  mkdirSync(materials);
  f.bytes = Buffer.concat([
    Buffer.from('%PDF synthetic binary source'),
    Buffer.from([255, 254, 128, 0]),
  ]);
  writeFileSync(path.join(materials, 'a.pdf'), f.bytes);
  f.material = {
    materialId: materialIdFor('project', 'materials/a.pdf', 'fixture-registry'),
    scope: 'project',
    projectId: 'fixture-registry',
    format: 'pdf',
    status: 'parsed',
    contentHash: 'sha256:' + 'a'.repeat(64),
    sourceByteHash: 'sha256:' + createHash('sha256').update(f.bytes).digest('hex'),
    provenance: { sourcePath: 'materials/a.pdf' },
  } as unknown as Material;
  release = registerOwner({
    runtime: {} as ClosurePiDurableRuntime,
    namespace: {
      kind: 'project',
      projectPath: f.root,
      workId: 'fixture-work',
      registryId: 'fixture-registry',
    },
    artifactRoot: path.join(f.root, 'artifacts'),
    assertCurrent: () => {},
    indexArtifact: f.structuredIndex,
  });
});
afterEach(() => {
  release();
  f.indexDb?.close();
  f.indexDb = undefined;
  rmBestEffort(f.root);
});

function seedJob() {
  const read = readDocumentParseSource(
    path.join(f.root, 'materials', 'a.pdf'),
    path.join(f.root, 'materials'),
  );
  const config = {
    revision: 'fixture-revision',
    mode: 'online',
    local: { tier: 'advanced', ocrMode: 'auto' },
    online: {
      modelVersion: 'vlm',
      isOcr: true,
      enableFormula: true,
      enableTable: true,
      language: 'ch',
    },
  } as DocumentParseOriginal['config'];
  const original = {
    namespace: {
      kind: 'project',
      projectPath: f.root,
      workId: 'fixture-work',
      registryId: 'fixture-registry',
    },
    sourcePath: 'a.pdf',
    sourceByteHash: 'sha256:' + read.source.sha256,
    sourceInput: read.source,
    sourceRef: {
      work: { namespace: 'project', workId: 'fixture-work', registryId: 'fixture-registry' },
      domain: 'material',
      sourceId: f.material.materialId,
      clock: 'material-content-hash',
      revision: 'sha256:' + 'a'.repeat(64),
    },
    config,
    recipe: documentParseRecipe(config),
    registeredMaterialHash: createHash('sha256').update(JSON.stringify(f.material)).digest('hex'),
    derivedBeforeHash: null,
    capturedAt: 1,
    expectedPages: 2,
  } as unknown as DocumentParseOriginal;
  return newDocumentParseJob(f.material.materialId, original);
}
async function retainFixture(
  job: DocumentParseJob<DocumentParseJobOriginal>,
  persist = true,
  coverage: 'complete' | 'partial' | 'unknown' = 'complete',
) {
  const zip = new JSZip(),
    pages = [0, 1].map((page_idx) => ({
      page_idx,
      blocks: [{ type: 'text', content: 'synthetic OCR' }],
    }));
  zip.file('markdown.md', 'synthetic OCR');
  zip.file(
    'middle_json.json',
    JSON.stringify({
      schema: 'docvortex.middle',
      schema_version: '2.0',
      extensions: { mineru: { tier: 'advanced' } },
      ...(coverage === 'complete'
        ? { is_full_document: true }
        : coverage === 'partial'
          ? { is_full_document: false }
          : {}),
      pages,
      metadata: { producer: { version: '4.2.3' } },
    }),
  );
  const raw = await zip.generateAsync({ type: 'uint8array' }),
    decoded = await decodeDocumentParseArchive(raw, {
      jobId: job.jobId,
      sourceByteHash: job.original.sourceByteHash,
      recipeHash: job.recipeHash,
    });
  if (!persist) return raw;
  persistDocumentParseArchive(path.join(f.root, 'artifacts'), job.jobId, raw, decoded);
  job.archiveHash = decoded.artifact.archiveHash;
  job.manifestHash = documentParseManifestHash(decoded.artifact);
  job.coverage = decoded.artifact.coverage;
  job.parserVersion = decoded.artifact.parserVersion;
  job.stages.execution = 'done';
  job.stages.fetch = 'done';
  job.stages.persist = 'done';
  return raw;
}
it('actual start resumes a same-recipe completed-upstream failed-download job without another native creation or POST', async () => {
  const job = seedJob();
  job.status = 'failed';
  job.stages.execution = 'done';
  job.stages.fetch = 'failed';
  job.remote = { mode: 'online', batchId: 'retained-batch', dataId: job.jobId, fileName: 'a.pdf' };
  job.zipUrl = 'https://synthetic.invalid/retained-result';
  f.jobs.set(job.jobId, job);
  const input = {
    target: { scope: 'project' as const, projectPath: f.root, materialId: job.sourceId },
    action: 'start' as const,
    expectedConfigRevision: 'fixture-revision',
  };
  for (let i = 0; i < 2; i++) {
    const result = await runDocumentParseAction(input, { sender: { id: 1 } } as IpcMainInvokeEvent);
    expect(result.jobs[0]).toMatchObject({
      jobId: job.jobId,
      mode: 'online',
      stages: { execution: 'done', fetch: 'failed', persist: 'pending' },
    });
  }
  expect(f.jobs.size).toBe(1);
  expect(f.prepare).not.toHaveBeenCalled();
  expect(f.fetch).toHaveBeenCalledTimes(2);
});
it('service retry refreshes an expired completed result on the same retained batch/job without creation or upload', async () => {
  const job = seedJob(),
    raw = await retainFixture(job, false);
  job.stages.execution = 'done';
  job.remote = { mode: 'online', batchId: 'retained-batch', dataId: job.jobId, fileName: 'a.pdf' };
  job.zipUrl = 'https://synthetic.invalid/expired';
  f.jobs.set(job.jobId, job);
  const target = { scope: 'project' as const, projectPath: f.root, materialId: job.sourceId },
    event = { sender: { id: 1 } } as IpcMainInvokeEvent;
  const first = await runDocumentParseAction(
    { target, action: 'start', expectedConfigRevision: 'fixture-revision' },
    event,
  );
  expect(first.jobs[0].stages.fetch).toBe('failed');
  expect(f.resume).not.toHaveBeenCalled();
  f.fetch.mockResolvedValueOnce(raw);
  const second = await runDocumentParseAction({ target, action: 'retry', jobId: job.jobId }, event);
  expect(second.jobs[0]).toMatchObject({
    jobId: job.jobId,
    stages: { execution: 'done', fetch: 'done', persist: 'done' },
  });
  expect(f.jobs.size).toBe(1);
  expect(f.resume).toHaveBeenCalledExactlyOnceWith(job.remote, 'synthetic-key', expect.any(Object));
  expect(f.fetch.mock.calls.map((args) => args[0])).toEqual([
    'https://synthetic.invalid/expired',
    'https://synthetic.invalid/refreshed-result',
  ]);
  expect(f.prepare).not.toHaveBeenCalled();
  expect(f.upload).not.toHaveBeenCalled();
  expect(f.jobs.get(job.jobId)?.original).toEqual(job.original);
});
it('read-only missing runtime keeps the shared public readiness value and cannot create a job', async () => {
  f.mode = 'local';
  const state = await getDocumentParseState({
    scope: 'project',
    projectPath: f.root,
    materialId: f.material.materialId,
  });
  expect(state.configuration).toMatchObject({
    mode: 'local',
    readiness: 'local-runtime-not-ready',
  });
  expect(f.jobs.size).toBe(0);
  expect(f.prepare).not.toHaveBeenCalled();
  expect(f.fetch).not.toHaveBeenCalled();
});
it('uploads the same qualified binary descriptor snapshot, never a separate substituted path read', async () => {
  const remote = {
    mode: 'online',
    batchId: 'synthetic-batch',
    dataId: 'synthetic-data',
    fileName: 'a.pdf',
  };
  f.prepare.mockResolvedValue({
    state: 'upload-prepared',
    upload: { remote, uploadUrl: 'https://synthetic.invalid/upload' },
    raw: {},
  });
  f.bait = true;
  await runDocumentParseAction(
    {
      target: { scope: 'project', projectPath: f.root, materialId: f.material.materialId },
      action: 'start',
      expectedConfigRevision: 'fixture-revision',
    },
    { sender: { id: 1 } } as IpcMainInvokeEvent,
  );
  expect(f.upload).toHaveBeenCalledTimes(1);
  expect(Buffer.from(f.upload.mock.calls[0][1])).toEqual(Buffer.from(f.bytes));
  expect(f.directReads).toBe(0);
});
it('actual service accepts existing-index hash-skip and resumes only index/notify', async () => {
  f.prepare.mockResolvedValue({ state: 'submission-unknown', reason: 'transport' });
  await runDocumentParseAction(
    {
      target: { scope: 'project', projectPath: f.root, materialId: f.material.materialId },
      action: 'start',
      expectedConfigRevision: 'fixture-revision',
    },
    { sender: { id: 1 } } as IpcMainInvokeEvent,
  );
  const job = [...f.jobs.values()][0];
  delete job.effect;
  await retainFixture(job);
  job.status = 'failed';
  job.stages = {
    execution: 'done',
    fetch: 'done',
    persist: 'done',
    import: 'done',
    index: 'running',
    notify: 'pending',
  };
  f.jobs.set(job.jobId, job);
  f.prepare.mockClear();
  f.fetch.mockClear();
  const state = await runDocumentParseAction(
    {
      target: { scope: 'project', projectPath: f.root, materialId: f.material.materialId },
      action: 'start',
      expectedConfigRevision: 'fixture-revision',
    },
    { sender: { id: 1 } } as IpcMainInvokeEvent,
  );
  expect(state.jobs[0]).toMatchObject({
    jobId: job.jobId,
    status: 'completed',
    stages: { index: 'done', notify: 'done' },
  });
  expect(f.index).not.toHaveBeenCalled();
  expect(f.notify).toHaveBeenCalledOnce();
  expect(f.notify).toHaveBeenCalledWith({
    materialId: job.sourceId,
    scope: 'project',
    projectId: 'fixture-registry',
    reason: 'reingested',
  });
  expect(f.prepare).not.toHaveBeenCalled();
  expect(f.fetch).not.toHaveBeenCalled();
  expect(f.upload).not.toHaveBeenCalled();
});
it.each(['failed', 'canceled'] as const)(
  'explicit known-%s retry creates one linked frozen occurrence; its unknown create cannot replay',
  async (terminal) => {
    const parent = seedJob();
    parent.status = 'failed';
    parent.upstreamTerminal = terminal;
    parent.stages.execution = 'failed';
    parent.remote = {
      mode: 'online',
      batchId: 'terminal-batch',
      dataId: parent.jobId,
      fileName: 'a.pdf',
    };
    f.jobs.set(parent.jobId, parent);
    const input = {
      target: { scope: 'project' as const, projectPath: f.root, materialId: parent.sourceId },
      action: 'retry' as const,
      jobId: parent.jobId,
    };
    await runDocumentParseAction(input, { sender: { id: 1 } } as IpcMainInvokeEvent);
    const next = [...f.jobs.values()].find((x) => x.jobId !== parent.jobId)!;
    expect(next.retryOfJobId).toBe(parent.jobId);
    expect(next.original.config).toEqual(parent.original.config);
    expect(f.jobs.get(parent.jobId)).toEqual(parent);
    await runDocumentParseAction({ ...input, jobId: next.jobId }, {
      sender: { id: 1 },
    } as IpcMainInvokeEvent);
    expect(f.prepare).toHaveBeenCalledOnce();
    expect(f.jobs.size).toBe(2);
    expect(f.fetch).not.toHaveBeenCalled();
  },
);
it('byte-identical replacement reuses immutable successful artifacts with a fresh source capture/job, never old publication authority', async () => {
  const parent = seedJob();
  await retainFixture(parent);
  parent.status = 'completed';
  parent.stages = {
    execution: 'done',
    fetch: 'done',
    persist: 'done',
    import: 'done',
    index: 'done',
    notify: 'done',
  };
  f.jobs.set(parent.jobId, parent);
  const source = path.join(f.root, 'materials', 'a.pdf'),
    replacement = path.join(f.root, 'materials', 'replacement.pdf');
  writeFileSync(replacement, f.bytes);
  renameSync(replacement, source);
  f.revision = 'replacement-clock';
  const now = readDocumentParseSource(source, path.join(f.root, 'materials'));
  expect(now.source.sha256).toBe(parent.original.sourceInput.sha256);
  expect(now.source).not.toEqual(parent.original.sourceInput);
  await runDocumentParseAction(
    {
      target: { scope: 'project', projectPath: f.root, materialId: parent.sourceId },
      action: 'start',
      expectedConfigRevision: 'fixture-revision',
    },
    { sender: { id: 1 } } as IpcMainInvokeEvent,
  );
  const next = [...f.jobs.values()].find((x) => x.jobId !== parent.jobId)!;
  expect(next.cacheFromJobId).toBe(parent.jobId);
  expect((next.original as DocumentParseOriginal).sourceRef.revision).toBe('replacement-clock');
  expect(next.original.sourceInput).toEqual(now.source);
  expect(next.stages).toMatchObject({ execution: 'done', fetch: 'done', persist: 'done' });
  expect(f.prepare).not.toHaveBeenCalled();
  expect(f.fetch).not.toHaveBeenCalled();
  expect(f.upload).not.toHaveBeenCalled();
  expect(f.jobs.get(parent.jobId)).toEqual(parent);
});
it('reads only the newest twenty native jobs before hydrating the UI state', async () => {
  for (let i = 0; i < 45; i++) {
    const job = seedJob();
    job.createdAt = i;
    f.jobs.set(job.jobId, job);
  }
  f.hydrated = 0;
  const state = await getDocumentParseState({
    scope: 'project',
    projectPath: f.root,
    materialId: f.material.materialId,
  });
  expect(state.jobs).toHaveLength(20);
  expect(state.jobs[0].createdAt).toBe(44);
  expect(f.hydrated).toBe(20);
});

it('actual completed Hosted service path decodes legacy output and finishes persist/import/index/notify without resubmission', async () => {
  const job = seedJob(),
    zip = new JSZip();
  zip.file('full.md', '# Hosted source\n\nActual retained Hosted OCR text.');
  zip.file(
    'layout.json',
    JSON.stringify({
      _backend: 'vlm',
      _version_name: '3.4.5',
      pdf_info: [
        {
          page_idx: 0,
          page_size: [400, 800],
          para_blocks: [
            {
              type: 'text',
              bbox: [40, 80, 360, 720],
              lines: [{ spans: [{ type: 'text', content: 'Actual retained Hosted OCR text.' }] }],
            },
          ],
          discarded_blocks: [],
        },
        { page_idx: 1, page_size: [400, 800], para_blocks: [], discarded_blocks: [] },
      ],
    }),
  );
  job.stages.execution = 'done';
  job.remote = { mode: 'online', batchId: 'completed-batch', dataId: job.jobId, fileName: 'a.pdf' };
  job.zipUrl = 'https://synthetic.invalid/completed';
  f.jobs.set(job.jobId, job);
  f.fetch.mockResolvedValue(await zip.generateAsync({ type: 'uint8array' }));
  const state = await runDocumentParseAction(
    {
      target: { scope: 'project', projectPath: f.root, materialId: job.sourceId },
      action: 'start',
      expectedConfigRevision: 'fixture-revision',
    },
    { sender: { id: 1 } } as IpcMainInvokeEvent,
  );
  expect(state.jobs[0]).toMatchObject({
    jobId: job.jobId,
    status: 'completed',
    coverage: 'complete',
    parserVersion: '3.4.5',
    stages: {
      execution: 'done',
      fetch: 'done',
      persist: 'done',
      import: 'done',
      index: 'done',
      notify: 'done',
    },
  });
  expect(f.jobs.size).toBe(1);
  expect(f.fetch).toHaveBeenCalledOnce();
  expect(f.prepare).not.toHaveBeenCalled();
  expect(f.upload).not.toHaveBeenCalled();
  expect(f.resume).not.toHaveBeenCalled();
  expect(f.index).not.toHaveBeenCalled();
  expect(f.notify).toHaveBeenCalledOnce();
  const completed = f.jobs.get(job.jobId)!;
  expect(completed.publicationIntent).toBeDefined();
  expect(completed.publicationIntent!.contentHash).toBe(f.material.contentHash);
  expect(f.material.contentHash).not.toBe(
    (completed.original as DocumentParseOriginal).sourceRef.revision,
  );
  const read = await readRetainedDocumentParse(f.root, 'materials/a.pdf', f.bytes);
  expect(read.state).toBe('retained');
  if (read.state !== 'retained') throw new Error('expected retained');
  expect(read).toMatchObject({
    pages: 2,
    registeredMaterialBasis: {
      sourceByteHash: completed.original.sourceByteHash,
      contentHash: completed.publicationIntent!.contentHash,
    },
    provenance: {
      sourceRef: { revision: (completed.original as DocumentParseOriginal).sourceRef.revision },
      stages: { import: 'done' },
    },
  });
  expect(() => read.assertCurrent()).not.toThrow();
  expect(JSON.stringify(read)).not.toMatch(/api[-_]?key|secret|materialOffsets|charStart|charEnd/);
  await expect(readRetainedDocumentPdf(f.root, 'materials/a.pdf', f.bytes)).resolves.toMatchObject({
    pages: 2,
    assertCurrent: expect.any(Function),
  });
});
it('state uses bounded manifest metadata even when retained ZIP members are corrupt', async () => {
  const job = seedJob();
  await retainFixture(job);
  job.stages = {
    execution: 'done',
    fetch: 'done',
    persist: 'done',
    import: 'done',
    index: 'done',
    notify: 'done',
  };
  job.status = 'completed';
  f.jobs.set(job.jobId, job);
  const artifactDir = path.join(f.root, 'artifacts', job.jobId);
  writeFileSync(path.join(artifactDir, 'original.zip'), 'corrupt archive');
  writeFileSync(path.join(artifactDir, 'members', 'markdown.md'), 'corrupt member');
  const state = await getDocumentParseState({
    scope: 'project',
    projectPath: f.root,
    materialId: job.sourceId,
  });
  expect(state.jobs[0]).toMatchObject({
    jobId: job.jobId,
    status: 'completed',
    coverage: 'complete',
    parserVersion: '4.2.3',
  });
  expect(state.jobs[0].pages).toHaveLength(2);
  expect(f.write).not.toHaveBeenCalled();
  expect(f.prepare).not.toHaveBeenCalled();
  expect(f.fetch).not.toHaveBeenCalled();
  expect(f.upload).not.toHaveBeenCalled();
  const read = await readRetainedDocumentParse(f.root, 'materials/a.pdf', f.bytes);
  expect(read).toMatchObject({ state: 'unavailable', reason: 'mineru-artifact-corrupt' });
  expect(read).not.toHaveProperty('content');
});
it.each([true, false])(
  'recovers file-after row-before project publication (prior byte proof %s) without rewriting the exact intended derived body',
  async (priorByteProof) => {
    if (!priorByteProof) delete f.material.sourceByteHash;
    const job = seedJob();
    await retainFixture(job);
    const sourceText = 'synthetic OCR',
      derivedText = composeDerivedText(
        sourceText,
        [{ start: 0, end: sourceText.length, title: null }],
        'none',
        'low',
      ).derived;
    const derived = path.join(f.root, 'materials', '.derived', 'a.md');
    mkdirSync(path.dirname(derived), { recursive: true });
    writeFileSync(derived, derivedText);
    job.publicationIntent = {
      derivedSha256: createHash('sha256').update(derivedText, 'utf8').digest('hex'),
      contentHash: 'sha256:' + createHash('sha256').update(sourceText, 'utf8').digest('hex'),
    };
    job.status = 'failed';
    job.stages = {
      execution: 'done',
      fetch: 'done',
      persist: 'done',
      import: 'unknown',
      index: 'pending',
      notify: 'pending',
    };
    f.jobs.set(job.jobId, job);
    const state = await runDocumentParseAction(
      {
        target: { scope: 'project', projectPath: f.root, materialId: job.sourceId },
        action: 'retry',
        jobId: job.jobId,
      },
      { sender: { id: 1 } } as IpcMainInvokeEvent,
    );
    expect(state.jobs[0]).toMatchObject({
      jobId: job.jobId,
      status: 'completed',
      stages: { import: 'done', index: 'done', notify: 'done' },
    });
    expect(f.upsert).toHaveBeenCalledOnce();
    expect(f.material.contentHash).toBe(job.publicationIntent.contentHash);
    expect(readFileSync(derived, 'utf8')).toBe(derivedText);
    expect(f.prepare).not.toHaveBeenCalled();
    expect(f.fetch).not.toHaveBeenCalled();
    expect(f.upload).not.toHaveBeenCalled();
  },
);
it.each([true, false])(
  'recovers the same row suffix (prior byte proof %s) through the retained global parser-original owner boundary',
  async (priorByteProof) => {
    if (!priorByteProof) delete f.material.sourceByteHash;
    const scope = {
      kind: 'global-materials' as const,
      storeId: 'fixture-store',
      libraryId: 'fixture-library',
      libraryGeneration: 1,
      rootBindingRevision: 1,
    };
    f.material = {
      ...f.material,
      materialId: materialIdFor('global', 'a.pdf', ''),
      scope: 'global',
      projectId: null,
      provenance: { ...f.material.provenance, sourcePath: 'a.pdf' },
    };
    const job = seedJob();
    job.original.namespace = scope;
    job.original.sourceRef.work = { namespace: 'global' };
    await retainFixture(job);
    const sourceText = 'synthetic OCR',
      derivedText = composeDerivedText(
        sourceText,
        [{ start: 0, end: sourceText.length, title: null }],
        'none',
        'low',
      ).derived;
    const derived = path.join(f.root, 'materials', '.derived', 'a.md');
    mkdirSync(path.dirname(derived), { recursive: true });
    writeFileSync(derived, derivedText);
    const intent = {
      derivedSha256: createHash('sha256').update(derivedText, 'utf8').digest('hex'),
      contentHash: 'sha256:' + createHash('sha256').update(sourceText, 'utf8').digest('hex'),
    };
    const after = {
      ...f.material,
      contentHash: intent.contentHash,
      sourceByteHash: job.original.sourceByteHash,
    };
    const nativeOriginal = {
      sourcePath: job.original.sourcePath,
      locator: { scope: job.original.namespace, requestId: 'qualified-legacy-original' },
      rawSourceWitness: job.original.sourceByteHash,
      publication: {
        before: {
          registryRowJson: 'exact-legacy-preimage',
          derived: { source: { sha256: job.original.derivedBeforeHash } },
        },
        after: { material: after, derivedText },
      },
    };
    const beforeMaterial = structuredClone(f.material);
    f.decodeSnapshot.mockImplementation((value) =>
      value === 'exact-legacy-preimage' ? beforeMaterial : null,
    );
    const reconcileParserSource = vi.fn(async () => ({ kind: 'global-material-source-admission' }));
    const completeParserPublication = vi.fn(async () => ({
      kind: 'global-material-publication-completion',
      originalRequestId: 'qualified-legacy-original',
    }));
    release();
    release = registerOwner({
      runtime: {} as ClosurePiDurableRuntime,
      namespace: scope,
      artifactRoot: path.join(f.root, 'artifacts'),
      assertCurrent: () => {},
      indexArtifact: f.structuredIndex,
      global: {
        binding: { scope },
        captureAuthorizationForMainFrame: () => ({ assertCurrent: () => {} }),
        runParserIntake: async (_capture: unknown, work: () => Promise<unknown>) => work(),
        readRetainedParserOriginals: () => [nativeOriginal],
        reconcileParserSource,
        completeParserPublication,
        readParserPublicationCompletion: () => undefined,
      } as unknown as GlobalMaterialOwnerRuntime,
    });
    job.publicationIntent = intent;
    job.status = 'failed';
    job.stages = {
      execution: 'done',
      fetch: 'done',
      persist: 'done',
      import: 'unknown',
      index: 'pending',
      notify: 'pending',
    };
    f.jobs.set(job.jobId, job);
    const state = await runDocumentParseAction(
      { target: { scope: 'global', materialId: job.sourceId }, action: 'retry', jobId: job.jobId },
      { sender: { id: 1 } } as IpcMainInvokeEvent,
    );
    expect(state.jobs[0]).toMatchObject({
      jobId: job.jobId,
      status: 'completed',
      stages: { import: 'done', index: 'done', notify: 'done' },
    });
    expect(reconcileParserSource).toHaveBeenCalledExactlyOnceWith(
      nativeOriginal,
      expect.any(Function),
    );
    expect(completeParserPublication).toHaveBeenCalledExactlyOnceWith(
      nativeOriginal,
      expect.any(Object),
      expect.any(Function),
    );
    expect(f.upsert).toHaveBeenCalledOnce();
    expect(readFileSync(derived, 'utf8')).toBe(derivedText);
    expect(f.jobs.get(job.jobId)?.publicationIntent).not.toHaveProperty(
      'globalPublicationRequestId',
    );
  },
);
it('does not overwrite a manually edited derived body or infer a completed row from an interrupted intent', async () => {
  const job = seedJob();
  await retainFixture(job);
  const manual = 'manually edited body';
  const derived = path.join(f.root, 'materials', '.derived', 'a.md');
  mkdirSync(path.dirname(derived), { recursive: true });
  writeFileSync(derived, manual);
  job.publicationIntent = {
    derivedSha256: createHash('sha256').update('synthetic OCR', 'utf8').digest('hex'),
    contentHash: 'sha256:' + createHash('sha256').update('synthetic OCR', 'utf8').digest('hex'),
  };
  job.status = 'failed';
  job.stages = {
    execution: 'done',
    fetch: 'done',
    persist: 'done',
    import: 'unknown',
    index: 'pending',
    notify: 'pending',
  };
  f.jobs.set(job.jobId, job);
  const state = await runDocumentParseAction(
    {
      target: { scope: 'project', projectPath: f.root, materialId: job.sourceId },
      action: 'retry',
      jobId: job.jobId,
    },
    { sender: { id: 1 } } as IpcMainInvokeEvent,
  );
  expect(state.jobs[0]).toMatchObject({
    jobId: job.jobId,
    status: 'unknown',
    reason: 'publication-effect-unknown',
    stages: { import: 'unknown' },
  });
  expect(readFileSync(derived, 'utf8')).toBe(manual);
  expect(f.upsert).not.toHaveBeenCalled();
});
it('retained projection returns the exact native relation and no material offsets or config secrets', async () => {
  const job = seedJob();
  await retainFixture(job);
  job.status = 'completed';
  job.stages = {
    execution: 'done',
    fetch: 'done',
    persist: 'done',
    import: 'done',
    index: 'done',
    notify: 'done',
  };
  f.jobs.set(job.jobId, job);
  const read = await readRetainedDocumentParse(f.root, 'materials/a.pdf', f.bytes);
  expect(read.state).toBe('retained');
  if (read.state !== 'retained') throw new Error('expected retained');
  expect(read.content).toBe('synthetic OCR');
  expect(read.pages).toBe(2);
  expect(read.provenance).toMatchObject({
    namespace: job.original.namespace,
    sourceRef: job.original.sourceRef,
    sourceId: f.material.materialId,
    sourceByteHash: job.original.sourceByteHash,
    requestedRecipeHash: job.recipeHash,
    status: 'completed',
    coverage: 'complete',
    parserVersion: '4.2.3',
    artifact: {
      jobId: job.jobId,
      sourceByteHash: job.original.sourceByteHash,
      recipeHash: job.recipeHash,
      archiveHash: job.archiveHash,
      manifestHash: job.manifestHash,
      coverage: 'complete',
    },
  });
  expect(read.registeredMaterialBasis).toEqual({
    sourceByteHash: f.material.sourceByteHash,
    contentHash: f.material.contentHash,
  });
  expect(JSON.stringify(read)).not.toMatch(
    /api[-_]?key|secret|charStart|charEnd|paraStart|paraEnd|materialOffsets/,
  );
  expect(() => read.assertCurrent()).not.toThrow();
  expect(f.write).not.toHaveBeenCalled();
  expect(f.prepare).not.toHaveBeenCalled();
  expect(f.resume).not.toHaveBeenCalled();
  expect(f.fetch).not.toHaveBeenCalled();
  expect(f.upload).not.toHaveBeenCalled();
  expect(f.index).not.toHaveBeenCalled();
  expect(f.notify).not.toHaveBeenCalled();
  await expect(readRetainedDocumentPdf(f.root, 'materials/a.pdf', f.bytes)).resolves.toMatchObject({
    content: 'synthetic OCR',
    pages: 2,
    assertCurrent: expect.any(Function),
  });
});
it('retained content does not promote a failed later suffix or hide its reason and stages', async () => {
  const job = seedJob();
  await retainFixture(job);
  job.status = 'failed';
  job.reason = 'parser-stage-failed';
  job.stages = {
    execution: 'done',
    fetch: 'done',
    persist: 'done',
    import: 'done',
    index: 'done',
    notify: 'failed',
  };
  f.jobs.set(job.jobId, job);
  const read = await readRetainedDocumentParse(f.root, 'materials/a.pdf', f.bytes);
  expect(read).toMatchObject({
    state: 'retained',
    provenance: { status: 'failed', reason: 'parser-stage-failed', stages: { notify: 'failed' } },
  });
});
it.each(['partial', 'unknown'] as const)(
  'preserves matching %s coverage and reason without exposing content',
  async (coverage) => {
    const job = seedJob();
    await retainFixture(job, true, coverage);
    job.status = 'completed';
    job.coverage = 'complete';
    job.reason = 'document-coverage-' + coverage;
    f.jobs.set(job.jobId, job);
    const read = await readRetainedDocumentParse(f.root, 'materials/a.pdf', f.bytes);
    expect(read).toMatchObject({
      state: coverage,
      reason: 'document-coverage-' + coverage,
      provenance: { status: 'completed', coverage: 'complete', artifact: { coverage } },
    });
    expect(read).not.toHaveProperty('content');
    expect(read).not.toHaveProperty('assertCurrent');
  },
);
it('rejects a complete artifact that fails the existing actual-recipe usable predicate', async () => {
  const job = seedJob(),
    zip = new JSZip();
  zip.file('full.md', 'legacy actual recipe mismatch');
  zip.file(
    'layout.json',
    JSON.stringify({
      _backend: 'pipeline',
      _version_name: '3.4.5',
      pdf_info: [
        { page_idx: 0, page_size: [100, 100], para_blocks: [], discarded_blocks: [] },
        { page_idx: 1, page_size: [100, 100], para_blocks: [], discarded_blocks: [] },
      ],
    }),
  );
  const raw = await zip.generateAsync({ type: 'uint8array' }),
    decoded = await decodeDocumentParseArchive(raw, {
      jobId: job.jobId,
      sourceByteHash: job.original.sourceByteHash,
      recipeHash: job.recipeHash,
    });
  decoded.artifact.coverage = 'complete';
  persistDocumentParseArchive(path.join(f.root, 'artifacts'), job.jobId, raw, decoded);
  job.archiveHash = decoded.artifact.archiveHash;
  job.manifestHash = documentParseManifestHash(decoded.artifact);
  job.coverage = 'complete';
  job.status = 'completed';
  job.stages = {
    execution: 'done',
    fetch: 'done',
    persist: 'done',
    import: 'done',
    index: 'done',
    notify: 'done',
  };
  f.jobs.set(job.jobId, job);
  const read = await readRetainedDocumentParse(f.root, 'materials/a.pdf', f.bytes);
  expect(read).toMatchObject({
    state: 'mismatched',
    reason: 'actual-parser-recipe-unverified',
    provenance: { actualBackend: 'pipeline', parserVersion: '3.4.5' },
  });
  expect(read).not.toHaveProperty('content');
});
it('distinguishes stale, mismatched and absent observations without promoting them to retained', async () => {
  const staleJob = seedJob();
  await retainFixture(staleJob);
  staleJob.status = 'completed';
  f.jobs.set(staleJob.jobId, staleJob);
  f.revision = 'newer-clock';
  await expect(
    readRetainedDocumentParse(f.root, 'materials/a.pdf', f.bytes),
  ).resolves.toMatchObject({ state: 'stale', reason: 'source-revision-changed' });
  f.revision = 'sha256:' + 'a'.repeat(64);
  staleJob.original.config.revision = 'older-config';
  f.jobs.set(staleJob.jobId, staleJob);
  await expect(
    readRetainedDocumentParse(f.root, 'materials/a.pdf', f.bytes),
  ).resolves.toMatchObject({ state: 'mismatched', reason: 'parse-config-mismatch' });
  f.jobs.clear();
  await expect(readRetainedDocumentParse(f.root, 'materials/a.pdf', f.bytes)).resolves.toEqual({
    state: 'unextracted',
    reason: 'no-retained-parse-job',
    registeredMaterialBasis: {
      sourceByteHash: f.material.sourceByteHash,
      contentHash: f.material.contentHash,
    },
  });
});
it('Main fence refuses registrations/actions synchronously and resumes a still-current owner after failed restore', async () => {
  const fence = sealDocumentParseIntake();
  expect(sealDocumentParseIntake()).toBe(fence);
  fence.stopWaiting();
  const input = {
    runtime: {} as ClosurePiDurableRuntime,
    namespace: {
      kind: 'project' as const,
      projectPath: f.root,
      workId: 'fixture-work',
      registryId: 'fixture-registry',
    },
    artifactRoot: path.join(f.root, 'artifacts'),
    assertCurrent: () => {},
  };
  expect(() => registerDocumentParseNativeOwner(input)).toThrow('mineru-native-intake-sealed');
  expect(() =>
    withDocumentParseNativeOwnerOpening(() => registerDocumentParseNativeOwner(input)),
  ).toThrow('mineru-native-intake-sealed');
  await expect(
    runDocumentParseAction(
      {
        target: { scope: 'project', projectPath: f.root, materialId: f.material.materialId },
        action: 'start',
        expectedConfigRevision: 'fixture-revision',
      },
      { sender: { id: 1 } } as IpcMainInvokeEvent,
    ),
  ).rejects.toThrow('mineru-native-intake-sealed');
  await fence.drain();
  expect(f.jobs.size).toBe(0);
  // A refused restore changed no native/source ownership. Resume rechecks it;
  // stopping observation did not permanently abort the retained registration.
  fence.resume();
  expect(() => fence.resume()).toThrow('mineru-native-intake-fence-expired');
  await expect(
    runDocumentParseAction(
      {
        target: { scope: 'project', projectPath: f.root, materialId: f.material.materialId },
        action: 'start',
        expectedConfigRevision: 'fixture-revision',
      },
      { sender: { id: 1 } } as IpcMainInvokeEvent,
    ),
  ).resolves.toMatchObject({ jobs: [{ status: 'unknown' }] });
});
it('Main drain joins an async opening begun before seal and fences its late registration even after failed-restore resume', async () => {
  let finish!: () => void;
  const gate = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const input = {
    runtime: {} as ClosurePiDurableRuntime,
    namespace: {
      kind: 'project' as const,
      projectPath: f.root + '-late',
      workId: 'fixture-work',
      registryId: 'fixture-registry',
    },
    artifactRoot: path.join(f.root, 'artifacts'),
    assertCurrent: () => {},
  };
  let inherited!: () => void;
  const opening = withDocumentParseNativeOwnerOpening(async () => {
    await gate;
    inherited = () => registerDocumentParseNativeOwner(input);
    return inherited();
  });
  const rejected = expect(opening).rejects.toThrow('mineru-native-owner-opening-expired');
  const fence = sealDocumentParseIntake();
  let drained = false;
  const drain = fence.drain().finally(() => {
    drained = true;
  });
  const refused = expect(drain).rejects.toThrow('mineru-native-owner-drain-failed');
  await Promise.resolve();
  expect(drained).toBe(false);
  expect(() => fence.resume()).toThrow('mineru-native-owner-drain-required');
  finish();
  await rejected;
  await refused;
  fence.resume();
  expect(() => inherited()).toThrow('mineru-native-owner-opening-required');
  // A genuinely inherited asynchronous callback cannot reserve a fresh scope
  // after the opening that created it has already returned.
  let wake!: () => void, late!: Promise<unknown>;
  const pending = new Promise<void>((resolve) => {
    wake = resolve;
  });
  withDocumentParseNativeOwnerOpening(() => {
    late = pending.then(() =>
      withDocumentParseNativeOwnerOpening(() => registerDocumentParseNativeOwner(input)),
    );
  });
  const expired = expect(late).rejects.toThrow('mineru-native-owner-opening-expired');
  wake();
  await expired;
});
it('restore rebind requires actual unregister, retains failed replacement ownership, and permits a fresh retry', async () => {
  const fence = sealDocumentParseIntake();
  fence.stopWaiting();
  await fence.drain();
  await expect(fence.rebind(async () => {})).rejects.toThrow(
    'mineru-native-owner-unregister-required',
  );
  release();
  let current = true;
  const runtime = {} as ClosurePiDurableRuntime;
  const input = {
    runtime,
    namespace: {
      kind: 'project' as const,
      projectPath: f.root,
      workId: 'fixture-work',
      registryId: 'fixture-registry',
    },
    artifactRoot: path.join(f.root, 'artifacts'),
    assertCurrent: () => {
      if (!current) throw new Error('actual-native-owner-closed');
    },
  };
  await expect(
    fence.rebind(async () => {
      release = registerOwner(input);
      throw new Error('restore-open-failed');
    }),
  ).rejects.toThrow('restore-open-failed');
  await expect(fence.rebind(async () => {})).rejects.toThrow(
    'mineru-native-owner-unregister-required',
  );
  current = false;
  expect(() => fence.resume()).toThrow('actual-native-owner-closed');
  // Real owner cleanup retains its handle until it can actually unregister.
  release();
  current = true;
  await expect(
    fence.rebind(async () => {
      release = registerOwner(input);
    }),
  ).rejects.toThrow('mineru-native-owner-runtime-retired');
  await fence.rebind(async () => {
    release = registerOwner({ ...input, runtime: {} as ClosurePiDurableRuntime });
  });
  await expect(
    getDocumentParseState({
      scope: 'project',
      projectPath: f.root,
      materialId: f.material.materialId,
    }),
  ).resolves.toMatchObject({ jobs: [] });
});
it('Main drain retains a rejected accepted native write and joins its settlement before restore can release the fence', async () => {
  let entered!: () => void, settle!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  f.write.mockImplementationOnce(async () => {
    entered();
    await new Promise<void>((resolve) => {
      settle = resolve;
    });
    throw new Error('actual-native-save-failed');
  });
  const action = runDocumentParseAction(
    {
      target: { scope: 'project', projectPath: f.root, materialId: f.material.materialId },
      action: 'start',
      expectedConfigRevision: 'fixture-revision',
    },
    { sender: { id: 1 } } as IpcMainInvokeEvent,
  );
  const rejected = expect(action).rejects.toThrow('actual-native-save-failed');
  await started;
  const fence = sealDocumentParseIntake();
  fence.stopWaiting();
  const drain = fence.drain();
  const refused = expect(drain).rejects.toThrow('mineru-native-owner-drain-failed');
  expect(() => release()).toThrow('mineru-native-owner-drain-required');
  expect(() => fence.resume()).toThrow('mineru-native-owner-drain-required');
  settle();
  await rejected;
  await refused;
  // A repeated drain preserves the real failure instead of reporting empty success.
  await expect(fence.drain()).rejects.toThrow('mineru-native-owner-drain-failed');
  fence.resume();
  expect(f.jobs.size).toBe(0);
});
it.each(['state', 'retained', 'native', 'asset'] as const)(
  'Main drain joins an entered %s read and refuses a new read across seal',
  async (kind) => {
    const job = seedJob();
    await retainFixture(job);
    job.status = 'completed';
    f.jobs.set(job.jobId, job);
    const target = { scope: 'project' as const, projectPath: f.root, materialId: job.sourceId };
    let read: () => Promise<unknown>;
    if (kind === 'native') {
      const native = nativeInboxFixture();
      await nativeProducerSuccess();
      await parseNativeInboxDocumentPdf(f.root, 'inbox/a.pdf', f.bytes, native);
      read = () => readNativeInboxDocumentParse(f.root, 'inbox/a.pdf', f.bytes, native);
    } else if (kind === 'retained')
      read = () => readRetainedDocumentParse(f.root, 'materials/a.pdf', f.bytes);
    else if (kind === 'asset')
      read = () => getDocumentParseAsset(target, job.jobId, 'not-an-authorized-asset');
    else read = () => getDocumentParseState(target);
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    f.listGate = gate;
    f.readGate = gate;
    f.listStarted.mockClear();
    f.readStarted.mockClear();
    const entered = read().catch((error: Error) => ({ reason: error.message }));
    await vi.waitFor(() =>
      expect(f.listStarted.mock.calls.length + f.readStarted.mock.calls.length).toBeGreaterThan(0),
    );
    const calls = f.listStarted.mock.calls.length + f.readStarted.mock.calls.length;
    const fence = sealDocumentParseIntake();
    let drained = false;
    const drain = fence.drain().then(() => {
      drained = true;
    });
    await Promise.resolve();
    expect(drained).toBe(false);
    expect(() => release()).toThrow('mineru-native-owner-drain-required');
    const refused = await read().catch((error: Error) => ({ reason: error.message }));
    expect(JSON.stringify(refused)).toContain('mineru-native-intake-sealed');
    expect(f.listStarted.mock.calls.length + f.readStarted.mock.calls.length).toBe(calls);
    finish();
    await entered;
    await drain;
    expect(drained).toBe(true);
    f.listGate = null;
    f.readGate = null;
    fence.resume();
  },
);
it('seals intake after an action has started awaiting and before it can write or dispatch', async () => {
  let open!: () => void;
  f.listGate = new Promise<void>((resolve) => {
    open = resolve;
  });
  const action = runDocumentParseAction(
    {
      target: { scope: 'project', projectPath: f.root, materialId: f.material.materialId },
      action: 'start',
      expectedConfigRevision: 'fixture-revision',
    },
    { sender: { id: 1 } } as IpcMainInvokeEvent,
  );
  await vi.waitFor(() => expect(f.listStarted).toHaveBeenCalled());
  release.sealIntake();
  open();
  await expect(action).rejects.toThrow('mineru-native-owner-intake-sealed');
  expect(f.jobs.size).toBe(0);
  expect(f.write).not.toHaveBeenCalled();
  expect(f.prepare).not.toHaveBeenCalled();
  expect(f.fetch).not.toHaveBeenCalled();
  expect(f.upload).not.toHaveBeenCalled();
  await release.drain();
});
it('drain waits a real native write and propagates its rejection instead of reporting an empty drain', async () => {
  let rejectWrite!: (error: Error) => void;
  f.write.mockImplementationOnce(
    () =>
      new Promise<void>((_resolve, reject) => {
        rejectWrite = reject;
      }),
  );
  const action = runDocumentParseAction(
    {
      target: { scope: 'project', projectPath: f.root, materialId: f.material.materialId },
      action: 'start',
      expectedConfigRevision: 'fixture-revision',
    },
    { sender: { id: 1 } } as IpcMainInvokeEvent,
  );
  await vi.waitFor(() => expect(f.write).toHaveBeenCalledOnce());
  const drain = release.drain();
  expect(() => release()).toThrow('mineru-native-owner-drain-required');
  rejectWrite(new Error('write-failed'));
  await expect(action).rejects.toThrow('write-failed');
  await expect(drain).rejects.toThrow('write-failed');
  expect(f.jobs.size).toBe(0);
});
it('sealing preserves admitted commit guards and stopWaiting covers a job not yet entered in the execution map', async () => {
  let open!: () => void;
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  f.write.mockImplementationOnce(() => gate);
  const action = runDocumentParseAction(
    {
      target: { scope: 'project', projectPath: f.root, materialId: f.material.materialId },
      action: 'start',
      expectedConfigRevision: 'fixture-revision',
    },
    { sender: { id: 1 } } as IpcMainInvokeEvent,
  );
  await vi.waitFor(() => expect(f.write).toHaveBeenCalledOnce());
  release.sealIntake();
  release.stopWaiting();
  let drained = false;
  const drain = release.drain().then(() => {
    drained = true;
  });
  await Promise.resolve();
  expect(drained).toBe(false);
  expect(() => release()).toThrow('mineru-native-owner-drain-required');
  open();
  await expect(action).resolves.toMatchObject({
    jobs: [{ status: 'stopped', reason: 'waiting-stopped' }],
  });
  await drain;
  expect(drained).toBe(true);
  expect([...f.jobs.values()]).toMatchObject([{ status: 'stopped', reason: 'waiting-stopped' }]);
  expect(f.prepare).not.toHaveBeenCalled();
  expect(f.upload).not.toHaveBeenCalled();
  expect(f.fetch).not.toHaveBeenCalled();
});
it('stopWaiting aborts only the registered owner execution, preserves its effect receipt and drain gates unregister', async () => {
  const job = seedJob();
  job.status = 'pending';
  job.remote = { mode: 'online', batchId: 'stop-batch', dataId: job.jobId, fileName: 'a.pdf' };
  job.upload = { remote: job.remote, uploadUrl: 'https://synthetic.invalid/upload' };
  job.uploadAttempted = false;
  f.jobs.set(job.jobId, job);
  let entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  f.upload.mockImplementation(
    (_upload: unknown, _bytes: unknown, options: { signal: AbortSignal }) =>
      new Promise((_resolve, reject) => {
        entered();
        options.signal.addEventListener('abort', () => reject(new Error('aborted')), {
          once: true,
        });
      }),
  );
  const action = runDocumentParseAction(
    {
      target: { scope: 'project', projectPath: f.root, materialId: job.sourceId },
      action: 'retry',
      jobId: job.jobId,
    },
    { sender: { id: 1 } } as IpcMainInvokeEvent,
  );
  await started;
  expect(f.jobs.get(job.jobId)).toMatchObject({ effect: 'upload-dispatching', remote: job.remote });
  release.sealIntake();
  expect(() => release()).toThrow('mineru-native-owner-drain-required');
  release.stopWaiting();
  await expect(action).resolves.toMatchObject({
    jobs: [
      {
        jobId: job.jobId,
        status: 'stopped',
        reason: 'waiting-stopped',
        stages: { execution: 'unknown' },
        canRetry: true,
      },
    ],
  });
  expect(f.jobs.get(job.jobId)).toMatchObject({
    status: 'stopped',
    reason: 'waiting-stopped',
    effect: 'upload-dispatching',
    remote: job.remote,
    stages: { execution: 'unknown' },
  });
  await release.drain();
  await expect(
    runDocumentParseAction(
      {
        target: { scope: 'project', projectPath: f.root, materialId: job.sourceId },
        action: 'retry',
        jobId: job.jobId,
      },
      { sender: { id: 1 } } as IpcMainInvokeEvent,
    ),
  ).rejects.toThrow('mineru-native-owner-intake-sealed');
  await release.drain();
  release();
});
it.each(['partial', 'unavailable'] as const)(
  'keeps %s structured indexing retryable without changing complete parse coverage or replaying earlier stages',
  async (state) => {
    const job = seedJob();
    await retainFixture(job);
    job.stages.import = 'done';
    f.jobs.set(job.jobId, job);
    f.structuredIndex.mockRejectedValueOnce(new Error(state + '-numeric-model-not-configured'));
    const action = {
      target: { scope: 'project' as const, projectPath: f.root, materialId: job.sourceId },
      action: 'retry' as const,
      jobId: job.jobId,
    };
    const first = await runDocumentParseAction(action, { sender: { id: 1 } } as IpcMainInvokeEvent);
    expect(first.jobs[0]).toMatchObject({
      status: 'failed',
      coverage: 'complete',
      reason: state + '-numeric-model-not-configured',
      canRetry: true,
      stages: {
        execution: 'done',
        fetch: 'done',
        persist: 'done',
        import: 'done',
        index: 'failed',
        notify: 'pending',
      },
    });
    expect(f.notify).not.toHaveBeenCalled();
    const second = await runDocumentParseAction(action, {
      sender: { id: 1 },
    } as IpcMainInvokeEvent);
    expect(second.jobs[0]).toMatchObject({
      status: 'completed',
      coverage: 'complete',
      stages: { index: 'done', notify: 'done' },
    });
    expect(f.structuredIndex).toHaveBeenCalledTimes(2);
    expect(f.index).not.toHaveBeenCalled();
    expect(f.prepare).not.toHaveBeenCalled();
    expect(f.upload).not.toHaveBeenCalled();
    expect(f.fetch).not.toHaveBeenCalled();
    expect(f.upsert).not.toHaveBeenCalled();
  },
);
it.each(['numeric config changed', 'numeric index stale'])(
  'preserves consumer rejection %s as an index-only retryable reason',
  async (reason) => {
    const job = seedJob();
    await retainFixture(job);
    job.stages.import = 'done';
    f.jobs.set(job.jobId, job);
    f.structuredIndex.mockRejectedValueOnce(new Error(reason));
    const action = {
      target: { scope: 'project' as const, projectPath: f.root, materialId: job.sourceId },
      action: 'retry' as const,
      jobId: job.jobId,
    };
    const state = await runDocumentParseAction(action, { sender: { id: 1 } } as IpcMainInvokeEvent);
    expect(state.jobs[0]).toMatchObject({
      status: 'failed',
      reason,
      canRetry: true,
      coverage: 'complete',
      stages: {
        execution: 'done',
        fetch: 'done',
        persist: 'done',
        import: 'done',
        index: 'failed',
        notify: 'pending',
      },
    });
    const retry = await runDocumentParseAction(action, { sender: { id: 1 } } as IpcMainInvokeEvent);
    expect(retry.jobs[0]).toMatchObject({ status: 'completed', coverage: 'complete' });
    expect(f.prepare).not.toHaveBeenCalled();
    expect(f.upload).not.toHaveBeenCalled();
    expect(f.fetch).not.toHaveBeenCalled();
    expect(f.upsert).not.toHaveBeenCalled();
  },
);
it('still invalidates a real changed parser source while handling an index readiness rejection', async () => {
  const job = seedJob();
  await retainFixture(job);
  job.stages.import = 'done';
  f.jobs.set(job.jobId, job);
  f.structuredIndex.mockImplementationOnce(async () => {
    writeFileSync(path.join(f.root, 'materials', 'a.pdf'), '%PDF actual replacement');
    throw new Error('numeric index stale');
  });
  const state = await runDocumentParseAction(
    {
      target: { scope: 'project', projectPath: f.root, materialId: job.sourceId },
      action: 'retry',
      jobId: job.jobId,
    },
    { sender: { id: 1 } } as IpcMainInvokeEvent,
  );
  expect(state.jobs[0]).toMatchObject({
    status: 'stale',
    reason: 'source-or-config-changed',
    coverage: 'complete',
    canRetry: false,
  });
  expect(f.notify).not.toHaveBeenCalled();
});
it('invalidates a retained reader capability when its captured registration is removed', async () => {
  const job = seedJob();
  await retainFixture(job);
  f.jobs.set(job.jobId, job);
  const read = await readRetainedDocumentParse(f.root, 'materials/a.pdf', f.bytes);
  expect(read.state).toBe('retained');
  if (read.state !== 'retained') throw new Error('expected retained');
  release();
  expect(() => read.assertCurrent()).toThrow('mineru-native-owner-unavailable');
});
it('default factory refuses an imported-stage marker without actual retained publication proof', async () => {
  const job = seedJob();
  await retainFixture(job);
  job.stages.import = 'done';
  f.jobs.set(job.jobId, job);
  release();
  release = registerOwner({
    runtime: {} as ClosurePiDurableRuntime,
    namespace: {
      kind: 'project',
      projectPath: f.root,
      workId: 'fixture-work',
      registryId: 'fixture-registry',
    },
    artifactRoot: path.join(f.root, 'artifacts'),
    assertCurrent: () => {},
  });
  const state = await runDocumentParseAction(
    {
      target: { scope: 'project', projectPath: f.root, materialId: job.sourceId },
      action: 'retry',
      jobId: job.jobId,
    },
    { sender: { id: 1 } } as IpcMainInvokeEvent,
  );
  expect(state.jobs[0]).toMatchObject({
    status: 'failed',
    coverage: 'complete',
    reason: 'mineru-index-retained-publication-incomplete',
    canRetry: true,
    stages: { index: 'failed' },
  });
  expect(f.index).not.toHaveBeenCalled();
  expect(f.notify).not.toHaveBeenCalled();
});
it('supplies only job-bound retained image tokens and rejects changed native state or corrupt member bytes', async () => {
  const job = seedJob(),
    zip = new JSZip(),
    image = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  zip.file('markdown.md', 'synthetic OCR');
  zip.file('images/shared.png', image);
  zip.file(
    'middle_json.json',
    JSON.stringify({
      schema: 'docvortex.middle',
      schema_version: '2.0',
      is_full_document: true,
      metadata: { producer: { version: '4.2.3' } },
      pages: [0, 1].map((page_idx) => ({
        page_idx,
        blocks: [{ type: 'image', image_path: 'images/shared.png' }],
      })),
    }),
  );
  const raw = await zip.generateAsync({ type: 'uint8array' }),
    decoded = await decodeDocumentParseArchive(raw, {
      jobId: job.jobId,
      sourceByteHash: job.original.sourceByteHash,
      recipeHash: job.recipeHash,
    });
  persistDocumentParseArchive(path.join(f.root, 'artifacts'), job.jobId, raw, decoded);
  job.archiveHash = decoded.artifact.archiveHash;
  job.manifestHash = documentParseManifestHash(decoded.artifact);
  job.coverage = 'complete';
  job.stages = {
    execution: 'done',
    fetch: 'done',
    persist: 'done',
    import: 'done',
    index: 'pending',
    notify: 'pending',
  };
  f.jobs.set(job.jobId, job);
  let captured: DocumentParseIndexContext | undefined;
  f.structuredIndex.mockImplementationOnce(async (context: DocumentParseIndexContext) => {
    captured = context;
    const token = context.regions[0].image!.assetToken;
    const read = await context.readImage(token);
    expect(read).toMatchObject({
      mime: 'image/png',
      sourceByteHash: job.original.sourceByteHash,
      assetToken: token,
    });
    expect(Buffer.from(read.bytes)).toEqual(image);
    expect(read).not.toHaveProperty('pageIndex');
    await expect(context.readImage('../outside.png')).rejects.toThrow('mineru-asset-unavailable');
    const native = f.jobs.get(job.jobId)!;
    native.version++;
    await expect(context.readImage(token)).rejects.toThrow('mineru-index-source-unqualified');
    native.version--;
    writeFileSync(
      path.join(f.root, 'artifacts', job.jobId, 'members', 'images', 'shared.png'),
      Buffer.from('changed member'),
    );
    await expect(context.readImage(token)).rejects.toThrow('mineru-asset-unavailable');
    throw new Error('synthetic-consumer-observed-corruption');
  });
  await runDocumentParseAction(
    {
      target: { scope: 'project', projectPath: f.root, materialId: job.sourceId },
      action: 'retry',
      jobId: job.jobId,
    },
    { sender: { id: 1 } } as IpcMainInvokeEvent,
  );
  const token = captured!.regions[0].image!.assetToken;
  await expect(captured!.readImage(token)).rejects.toThrow('mineru-index-source-unqualified');
});
it('reads the action response within the real sealed global owner accepted lifetime', async () => {
  const registry = path.join(f.root, 'registry');
  mkdirSync(registry);
  const native = await boot({
    registryStateRoot: registry,
    materialsRoot: path.join(f.root, 'materials'),
  });
  let sealed = false,
    open: (() => void) | undefined,
    action: ReturnType<typeof runDocumentParseAction> | undefined,
    fence: ReturnType<typeof sealDocumentParseIntake> | undefined;
  try {
    const job = seedJob();
    job.original.namespace = native.binding.scope;
    job.original.sourceRef.work = { namespace: 'global' };
    f.material = {
      ...f.material,
      scope: 'global',
      projectId: null,
      provenance: { ...f.material.provenance, sourcePath: 'a.pdf' },
    };
    f.jobs.set(job.jobId, job);
    release();
    release = registerOwner({
      runtime: {} as ClosurePiDurableRuntime,
      namespace: native.binding.scope,
      global: native,
      artifactRoot: path.join(registry, 'parser-artifacts'),
      assertCurrent: () => {
        if (sealed) native.assertParserIntakeCurrent();
        else native.captureReadWitness().assertCurrent();
      },
    });
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    f.write.mockImplementationOnce(() => gate);
    const target = { scope: 'global' as const, materialId: job.sourceId };
    action = runDocumentParseAction(
      { target, action: 'stop-waiting', jobId: job.jobId },
      mainFrame().event,
    );
    await vi.waitFor(() => expect(f.write).toHaveBeenCalledOnce());
    fence = sealDocumentParseIntake();
    fence.stopWaiting();
    native.sealForMaintenance();
    sealed = true;
    const drain = fence.drain();
    open!();
    await expect(action).resolves.toMatchObject({
      jobs: [{ jobId: job.jobId, status: 'stopped', reason: 'waiting-stopped' }],
    });
    await drain;
    await expect(getDocumentParseState(target)).rejects.toThrow(
      'global-material-intake-not-accepted',
    );
    expect(() => native.assertParserIntakeCurrent()).toThrow('global-material-intake-not-accepted');
  } finally {
    open?.();
    await action?.catch(() => undefined);
    release();
    await native.closeForMaintenance();
    if (fence) await fence.rebind(async () => {});
  }
});
it('keeps the callable registration compatible when idle and removes only its captured owner', () => {
  expect(() => release.stopWaiting()).not.toThrow();
  expect(() => release.sealIntake()).not.toThrow();
  expect(() => release()).not.toThrow();
  expect(() => release()).not.toThrow();
});

/** Synthetic adapter boundary only; 1C owns the real native bookend/ALS proof. */
function nativeInboxFixture(): DocumentParseNativeInboxContext {
  mkdirSync(path.join(f.root, 'inbox'));
  writeFileSync(path.join(f.root, 'inbox', 'a.pdf'), f.bytes);
  return {
    kind: 'native-inbox',
    projectPath: f.root,
    work: { namespace: 'project', workId: 'fixture-work', registryId: 'fixture-registry' },
    original: {
      projectPath: f.root,
      sessionId: 'native-session',
      originalRequestId: 'native-request',
      conversationId: 'native-conversation',
      actor: 'native-actor',
      submissionId: 1,
      inputEntryId: 2,
      taskId: 3,
      toolTaskId: 4,
    },
    assertCurrent: vi.fn(),
  };
}
function inboxJobs() {
  return [...f.jobs.values()].filter(
    (job): job is DocumentParseJob<DocumentParseNativeInboxOriginal> =>
      job.original.sourceKind === 'native-inbox',
  );
}
async function nativeProducerSuccess() {
  const raw = await retainFixture(seedJob(), false);
  f.prepare.mockImplementation(async (input) => ({
    state: 'upload-prepared',
    upload: {
      remote: {
        mode: 'online',
        batchId: 'native-batch',
        dataId: input.dataId,
        fileName: input.fileName,
      },
      uploadUrl: 'https://synthetic.invalid/upload',
    },
    raw: {},
  }));
  f.upload.mockImplementation(async (upload) => ({
    state: 'pending',
    remote: upload.remote,
    raw: {},
  }));
  f.fetch.mockResolvedValue(raw);
}
it('runs native Inbox bytes on the registered parser and returns a qualified receipt without Material publication', async () => {
  const native = nativeInboxFixture();
  await nativeProducerSuccess();
  const row = structuredClone(f.material),
    result = await parseNativeInboxDocumentPdf(f.root, 'inbox/a.pdf', f.bytes, native);
  expect(result).toMatchObject({
    ok: true,
    via: 'endpoint-mineru',
    pages: 2,
    content: 'synthetic OCR',
    sourceByteHash: row.sourceByteHash,
  });
  if (!result.ok) throw new Error('expected Inbox retained result');
  expect(() => result.assertCurrent!()).not.toThrow();
  const job = inboxJobs()[0];
  expect(f.jobs.size).toBe(1);
  expect(job).toMatchObject({
    status: 'completed',
    coverage: 'complete',
    stages: {
      execution: 'done',
      fetch: 'done',
      persist: 'done',
      import: 'pending',
      index: 'pending',
      notify: 'pending',
    },
    original: {
      sourceKind: 'native-inbox',
      nativeOriginal: native.original,
      work: native.work,
      sourcePath: 'inbox/a.pdf',
    },
  });
  expect(job.original).not.toHaveProperty('sourceRef');
  expect(job.original).not.toHaveProperty('registeredMaterialHash');
  expect(job.original).not.toHaveProperty('derivedBeforeHash');
  expect(job.original.sourceInput).toEqual(
    readDocumentParseSource(path.join(f.root, 'inbox', 'a.pdf'), f.root).source,
  );
  expect(Buffer.from(f.upload.mock.calls[0][1])).toEqual(f.bytes);
  expect(f.material).toEqual(row);
  expect(f.upsert).not.toHaveBeenCalled();
  expect(f.index).not.toHaveBeenCalled();
  expect(f.structuredIndex).not.toHaveBeenCalled();
  expect(f.notify).not.toHaveBeenCalled();
  const next = {
    ...native,
    original: {
      ...native.original,
      originalRequestId: 'next-qualified-request',
      submissionId: 5,
      inputEntryId: 6,
      taskId: 7,
    },
  };
  const read = await readNativeInboxDocumentParse(f.root, 'inbox/a.pdf', f.bytes, next);
  expect(read).toMatchObject({
    state: 'retained',
    provenance: { producerOriginal: native.original, consumerOriginal: next.original },
  });
  expect(JSON.stringify(read)).not.toMatch(/synthetic-key|apiKey|sourceRef|registeredMaterialHash/);
  await expect(
    parseNativeInboxDocumentPdf(f.root, 'inbox/a.pdf', f.bytes, next),
  ).resolves.toMatchObject({ ok: true });
  expect(f.prepare).toHaveBeenCalledOnce();
  expect(f.upload).toHaveBeenCalledOnce();
  expect(f.fetch).toHaveBeenCalledOnce();
  expect(f.jobs.size).toBe(1);
  release();
  expect(() => result.assertCurrent!()).toThrow('mineru-native-owner-unavailable');
});
it('rebinds a byte-identical native Inbox replacement to a fresh binary original using retained bytes only', async () => {
  const native = nativeInboxFixture();
  await nativeProducerSuccess();
  await expect(
    parseNativeInboxDocumentPdf(f.root, 'inbox/a.pdf', f.bytes, native),
  ).resolves.toMatchObject({ ok: true });
  const parent = inboxJobs()[0],
    replacement = path.join(f.root, 'inbox', 'replacement.pdf');
  writeFileSync(replacement, f.bytes);
  renameSync(replacement, path.join(f.root, 'inbox/a.pdf'));
  const next = {
    ...native,
    original: {
      ...native.original,
      originalRequestId: 'replacement-request',
      submissionId: 5,
      inputEntryId: 6,
      taskId: 7,
    },
  };
  await expect(
    parseNativeInboxDocumentPdf(f.root, 'inbox/a.pdf', f.bytes, next),
  ).resolves.toMatchObject({ ok: true });
  const child = inboxJobs()[1];
  expect(child.cacheFromJobId).toBe(parent.jobId);
  expect(child.original.nativeOriginal).toEqual(next.original);
  expect(child.original.sourceInput).not.toEqual(parent.original.sourceInput);
  expect(child.original.sourceByteHash).toBe(parent.original.sourceByteHash);
  expect(f.jobs.get(parent.jobId)).toEqual(parent);
  expect(f.prepare).toHaveBeenCalledOnce();
  expect(f.upload).toHaveBeenCalledOnce();
  expect(f.fetch).toHaveBeenCalledOnce();
});
it('accepts a qualified project-relative PDF outside the Inbox prefix without adding source context fields', async () => {
  const native = nativeInboxFixture();
  mkdirSync(path.join(f.root, 'documents'));
  writeFileSync(path.join(f.root, 'documents', 'a.pdf'), f.bytes);
  await nativeProducerSuccess();
  await expect(
    parseNativeInboxDocumentPdf(f.root, 'documents/a.pdf', f.bytes, native),
  ).resolves.toMatchObject({ ok: true });
  expect(inboxJobs()[0].original.sourcePath).toBe('documents/a.pdf');
  expect(native).not.toHaveProperty('relativePath');
  await expect(
    parseNativeInboxDocumentPdf(f.root, '../outside.pdf', f.bytes, native),
  ).resolves.toMatchObject({ ok: false });
  expect(f.prepare).toHaveBeenCalledOnce();
});
it.each([
  'missing-context',
  'revoked-context',
  'wrong-kind',
  'wrong-work',
  'wrong-project',
  'wrong-bytes',
  'missing-owner',
] as const)('refuses native Inbox %s before native job or network effects', async (failure) => {
  let native: DocumentParseNativeInboxContext | undefined = nativeInboxFixture(),
    bytes = f.bytes;
  if (failure === 'missing-context') native = undefined;
  if (failure === 'revoked-context')
    native = {
      ...native!,
      assertCurrent: () => {
        throw new Error('native-context-unavailable');
      },
    };
  if (failure === 'wrong-kind') native = { ...native!, projectPath: path.join(f.root, 'foreign') };
  if (failure === 'wrong-work')
    native = { ...native!, work: { ...native!.work, workId: 'foreign-work' } };
  if (failure === 'wrong-project')
    native = {
      ...native!,
      original: { ...native!.original, projectPath: path.join(f.root, 'foreign') },
    };
  if (failure === 'wrong-bytes') bytes = Buffer.from('different input');
  if (failure === 'missing-owner') release();
  const result = await parseNativeInboxDocumentPdf(f.root, 'inbox/a.pdf', bytes, native);
  expect(result).toMatchObject({
    ok: false,
    reason: 'parse-failed',
    error:
      failure === 'missing-context' || failure === 'revoked-context'
        ? 'native-context-unavailable'
        : expect.stringMatching(/^native-/),
  });
  await expect(
    readNativeInboxDocumentParse(f.root, 'inbox/a.pdf', bytes, native),
  ).resolves.toMatchObject({ state: 'unavailable' });
  expect(f.jobs.size).toBe(0);
  expect(f.prepare).not.toHaveBeenCalled();
  expect(f.upload).not.toHaveBeenCalled();
  expect(f.fetch).not.toHaveBeenCalled();
});
it.each(['create', 'upload'] as const)(
  'keeps native Inbox %s ambiguity on the same occurrence and never replays POST/PUT',
  async (effect) => {
    const native = nativeInboxFixture();
    if (effect === 'upload') {
      f.prepare.mockImplementation(async (input) => ({
        state: 'upload-prepared',
        upload: {
          remote: {
            mode: 'online',
            batchId: 'native-batch',
            dataId: input.dataId,
            fileName: input.fileName,
          },
          uploadUrl: 'https://synthetic.invalid/upload',
        },
        raw: {},
      }));
      f.resume.mockImplementation(async (remote) => ({
        state: 'upload-required',
        remote,
        upload: { remote, uploadUrl: 'https://synthetic.invalid/upload' },
        raw: {},
      }));
    }
    for (let i = 0; i < 2; i++)
      await expect(
        parseNativeInboxDocumentPdf(f.root, 'inbox/a.pdf', f.bytes, native),
      ).resolves.toMatchObject({
        ok: false,
        error: expect.stringMatching(/unknown|reconciliation/),
      });
    expect(f.jobs.size).toBe(1);
    expect(inboxJobs()[0]).toMatchObject({
      status: 'unknown',
      effect: effect + '-unknown',
      stages: { execution: 'unknown' },
    });
    expect(f.prepare).toHaveBeenCalledOnce();
    expect(f.upload).toHaveBeenCalledTimes(effect === 'upload' ? 1 : 0);
    expect(f.fetch).not.toHaveBeenCalled();
    await expect(
      readNativeInboxDocumentParse(f.root, 'inbox/a.pdf', f.bytes, native),
    ).resolves.toMatchObject({ state: 'unknown' });
  },
);
it('rechecks the native author, binary snapshot, actual recipe and retained member bytes before publication', async () => {
  const native = nativeInboxFixture();
  await nativeProducerSuccess();
  const result = await parseNativeInboxDocumentPdf(f.root, 'inbox/a.pdf', f.bytes, native);
  if (!result.ok) throw new Error('expected Inbox retained result');
  vi.mocked(native.assertCurrent).mockImplementationOnce(() => {
    throw new Error('native-context-unavailable');
  });
  expect(() => result.assertCurrent!()).toThrow('native-context-unavailable');
  const artifactFile = path.join(
    f.root,
    'artifacts',
    inboxJobs()[0].jobId,
    'members',
    'markdown.md',
  );
  writeFileSync(artifactFile, 'changed extraction');
  expect(() => result.assertCurrent!()).toThrow('mineru-artifact-corrupt');
  await expect(
    readNativeInboxDocumentParse(f.root, 'inbox/a.pdf', f.bytes, native),
  ).resolves.toMatchObject({ state: 'unavailable', reason: 'mineru-artifact-corrupt' });
  writeFileSync(path.join(f.root, 'inbox/a.pdf'), 'replaced source');
  expect(() => result.assertCurrent!()).toThrow('mineru-source-input-changed');
});
it('drains an entered native Inbox initial write after seal and stops observation before dispatch', async () => {
  const native = nativeInboxFixture();
  let open: (() => void) | undefined;
  f.write.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        open = resolve;
      }),
  );
  const result = parseNativeInboxDocumentPdf(f.root, 'inbox/a.pdf', f.bytes, native);
  await vi.waitFor(() => expect(f.write).toHaveBeenCalledOnce());
  release.sealIntake();
  release.stopWaiting();
  expect(() => release()).toThrow('mineru-native-owner-drain-required');
  let drained = false;
  const drain = release.drain().then(() => {
    drained = true;
  });
  await Promise.resolve();
  expect(drained).toBe(false);
  open!();
  await expect(result).resolves.toMatchObject({ ok: false, error: 'waiting-stopped' });
  await drain;
  expect(inboxJobs()[0]).toMatchObject({ status: 'stopped', stages: { execution: 'failed' } });
  expect(f.prepare).not.toHaveBeenCalled();
  await expect(
    parseNativeInboxDocumentPdf(f.root, 'inbox/a.pdf', f.bytes, native),
  ).resolves.toMatchObject({ ok: false, error: 'mineru-native-owner-intake-sealed' });
  expect(f.jobs.size).toBe(1);
  expect(() => release()).not.toThrow();
});
it.each(['native-unknown', 'missing-retained-artifact'] as const)(
  'qualifies every registered owner and refuses retirement for peer %s',
  async (problem) => {
    const native = nativeInboxFixture(),
      peerRoot = path.join(f.root, 'peer');
    mkdirSync(peerRoot);
    const peerNamespace = {
      kind: 'project' as const,
      projectPath: peerRoot,
      workId: 'fixture-work',
      registryId: 'fixture-registry',
    };
    const peer = registerOwner({
      runtime: {} as ClosurePiDurableRuntime,
      namespace: peerNamespace,
      artifactRoot: path.join(peerRoot, 'artifacts'),
      assertCurrent: () => {},
    });
    try {
      const material = seedJob(),
        config = { ...material.original.config, mode: 'local' as const };
      const original: DocumentParseNativeInboxOriginal = {
        sourceKind: 'native-inbox',
        namespace: peerNamespace,
        work: native.work,
        nativeOriginal: { ...native.original, projectPath: peerRoot },
        sourcePath: 'inbox/a.pdf',
        sourceByteHash: material.original.sourceByteHash,
        sourceInput: material.original.sourceInput,
        config,
        recipe: documentParseRecipe(config),
        capturedAt: 1,
        expectedPages: 2,
      };
      const job = newDocumentParseJob('peer-native-source', original);
      if (problem === 'native-unknown') {
        job.effect = 'create-unknown';
        job.status = 'unknown';
        job.stages.execution = 'unknown';
      } else {
        job.status = 'completed';
        job.stages.execution = 'done';
        job.stages.fetch = 'done';
        job.stages.persist = 'done';
      }
      f.jobs.set(job.jobId, job);
      const retire = vi.fn(async () => {});
      await expect(
        withDocumentParseLocalQuiescence('http://127.0.0.1:8000', retire),
      ).rejects.toThrow('mineru-local-tasks-unsettled');
      expect(retire).not.toHaveBeenCalled();
      expect(f.jobs.get(job.jobId)).toEqual(job);
    } finally {
      peer();
    }
  },
);
it('fences registration, unregister and new parser actions during actual retirement without replacing seal/drain guards', async () => {
  let entered: (() => void) | undefined, finish: (() => void) | undefined;
  const started = new Promise<void>((resolve) => {
      entered = resolve;
    }),
    gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
  const work = withDocumentParseLocalQuiescence('http://127.0.0.1:8000', async () => {
    entered!();
    await gate;
    return 'retired';
  });
  await started;
  try {
    expect(() =>
      registerOwner({
        runtime: {} as ClosurePiDurableRuntime,
        namespace: {
          kind: 'project',
          projectPath: path.join(f.root, 'peer'),
          workId: 'fixture-work',
          registryId: 'fixture-registry',
        },
        artifactRoot: path.join(f.root, 'peer-artifacts'),
        assertCurrent: () => {},
      }),
    ).toThrow('mineru-parser-native-handoff');
    expect(() => release()).toThrow('mineru-parser-native-handoff');
    await expect(
      runDocumentParseAction(
        {
          target: { scope: 'project', projectPath: f.root, materialId: f.material.materialId },
          action: 'start',
          expectedConfigRevision: 'fixture-revision',
        },
        { sender: { id: 1 } } as IpcMainInvokeEvent,
      ),
    ).rejects.toThrow('mineru-parser-native-handoff');
    release.sealIntake();
    release.stopWaiting();
    await release.drain();
    expect(f.jobs.size).toBe(0);
    expect(f.prepare).not.toHaveBeenCalled();
  } finally {
    finish!();
    await expect(work).resolves.toBe('retired');
  }
  expect(() => release()).not.toThrow();
});
it('recovers a durably saved native cache child when the process lost its commit acknowledgement before ZIP copy', async () => {
  const native = nativeInboxFixture();
  await nativeProducerSuccess();
  await expect(
    parseNativeInboxDocumentPdf(f.root, 'inbox/a.pdf', f.bytes, native),
  ).resolves.toMatchObject({ ok: true });
  const parent = inboxJobs()[0],
    replacement = path.join(f.root, 'inbox', 'replacement.pdf');
  writeFileSync(replacement, f.bytes);
  renameSync(replacement, path.join(f.root, 'inbox/a.pdf'));
  const next = { ...native, original: { ...native.original, toolTaskId: 99 } };
  f.crashCacheChild = true;
  await expect(
    parseNativeInboxDocumentPdf(f.root, 'inbox/a.pdf', f.bytes, next),
  ).resolves.toMatchObject({ ok: false });
  const child = inboxJobs()[1];
  expect(child).toMatchObject({
    cacheFromJobId: parent.jobId,
    stages: { execution: 'done', fetch: 'pending' },
  });
  await expect(
    parseNativeInboxDocumentPdf(f.root, 'inbox/a.pdf', f.bytes, next),
  ).resolves.toMatchObject({ ok: true });
  expect(f.jobs.size).toBe(2);
  expect(f.jobs.get(child.jobId)).toMatchObject({
    status: 'completed',
    stages: { persist: 'done' },
  });
  expect(f.prepare).toHaveBeenCalledOnce();
  expect(f.upload).toHaveBeenCalledOnce();
  expect(f.fetch).toHaveBeenCalledOnce();
});
it('coalesces simultaneous first native callers before history/metadata/create and dispatch', async () => {
  const first = nativeInboxFixture(),
    second = {
      ...first,
      original: { ...first.original, actor: 'second-actual-consumer', toolTaskId: 99 },
      assertCurrent: vi.fn(),
    };
  await nativeProducerSuccess();
  let open!: () => void;
  f.metadataGate = new Promise<void>((resolve) => {
    open = resolve;
  });
  const a = parseNativeInboxDocumentPdf(f.root, 'inbox/a.pdf', f.bytes, first);
  await vi.waitFor(() => expect(f.metadataStarted).toHaveBeenCalledOnce());
  const b = parseNativeInboxDocumentPdf(f.root, 'inbox/a.pdf', f.bytes, second);
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  expect(f.metadataStarted).toHaveBeenCalledOnce();
  expect(f.jobs.size).toBe(0);
  open();
  await expect(a).resolves.toMatchObject({ ok: true });
  await expect(b).resolves.toMatchObject({ ok: true });
  expect(f.jobs.size).toBe(1);
  expect(f.prepare).toHaveBeenCalledOnce();
  expect(f.upload).toHaveBeenCalledOnce();
});
it.each(['history', 'metadata'] as const)(
  'cancellation during %s prevents initial native creation or dispatch',
  async (phase) => {
    const native = nativeInboxFixture(),
      abort = new AbortController();
    let open!: () => void;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    if (phase === 'history') f.listGate = gate;
    else f.metadataGate = gate;
    const caller = parseNativeInboxDocumentPdf(
      f.root,
      'inbox/a.pdf',
      f.bytes,
      native,
      abort.signal,
    );
    await vi.waitFor(() =>
      expect(phase === 'history' ? f.listStarted : f.metadataStarted).toHaveBeenCalled(),
    );
    abort.abort();
    await expect(caller).resolves.toMatchObject({ ok: false, error: 'waiting-stopped' });
    open();
    await release.drain();
    expect(f.jobs.size).toBe(0);
    expect(f.write).not.toHaveBeenCalled();
    expect(f.prepare).not.toHaveBeenCalled();
  },
);
it.each([false, true])(
  'uses an older authorized participant only for actual context expiry, preserving unexpected errors (%s)',
  async (unexpected) => {
    const first = nativeInboxFixture();
    await nativeProducerSuccess();
    let open!: () => void;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    f.resume.mockImplementationOnce(async (remote) => {
      await gate;
      return {
        state: 'execution-completed',
        remote,
        zipUrl: 'https://synthetic.invalid/result',
        raw: {},
        files: [],
        coverage: 'unknown',
      };
    });
    const a = parseNativeInboxDocumentPdf(f.root, 'inbox/a.pdf', f.bytes, first);
    await vi.waitFor(() => expect(f.resume).toHaveBeenCalledOnce());
    const second = {
      ...first,
      original: { ...first.original, toolTaskId: 99 },
      assertCurrent: vi.fn(),
    };
    const b = parseNativeInboxDocumentPdf(f.root, 'inbox/a.pdf', f.bytes, second);
    await vi.waitFor(() => expect(f.listStarted.mock.calls.length).toBeGreaterThan(1));
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    second.assertCurrent.mockImplementation(() => {
      throw unexpected
        ? new TypeError('unexpected private programming failure')
        : new Error('native-inbox-context-expired');
    });
    open();
    await expect(a).resolves.toMatchObject(
      unexpected ? { ok: false, error: 'parser-stage-failed' } : { ok: true },
    );
    await expect(b).resolves.toMatchObject({
      ok: false,
      error: unexpected ? 'parser-stage-failed' : 'native-inbox-context-expired',
    });
    expect(f.prepare).toHaveBeenCalledOnce();
  },
);
it('rejects runtime replacement during native metadata before any job creation', async () => {
  const native = nativeInboxFixture();
  f.mode = 'local';
  let runtime = {
    manifest: { parserVersion: '4.2.3', modelRevision: 'before' },
    assertCurrent: vi.fn(),
    withEndpoint: vi.fn(),
  } as unknown as MineruPrivateRuntimeOwner;
  vi.mocked(captureDocumentParserRuntime).mockImplementation(() => runtime);
  let open!: () => void;
  f.metadataGate = new Promise<void>((resolve) => {
    open = resolve;
  });
  const caller = parseNativeInboxDocumentPdf(f.root, 'inbox/a.pdf', f.bytes, native);
  await vi.waitFor(() => expect(f.metadataStarted).toHaveBeenCalledOnce());
  runtime = { ...runtime, manifest: { ...runtime.manifest, modelRevision: 'after' } };
  open();
  await expect(caller).resolves.toMatchObject({
    ok: false,
    error: 'mineru-runtime-recipe-changed',
  });
  expect(f.jobs.size).toBe(0);
  expect(f.write).not.toHaveBeenCalled();
  expect(runtime.withEndpoint).not.toHaveBeenCalled();
});
it.each(['execution-completed', 'failed', 'pending', 'upload-required'] as const)(
  'observes older changed-source work by GET only (%s) before deciding whether a current parse is safe',
  async (outcome) => {
    const native = nativeInboxFixture();
    f.prepare.mockResolvedValueOnce({
      state: 'submission-unknown',
      reason: 'transport',
      remote: { mode: 'online', batchId: 'old-batch', dataId: 'retained-old', fileName: 'a.pdf' },
    });
    await parseNativeInboxDocumentPdf(f.root, 'inbox/a.pdf', f.bytes, native);
    const old = inboxJobs()[0],
      immutable = structuredClone(old.original);
    const changed = Buffer.from('%PDF actual new native bytes');
    writeFileSync(path.join(f.root, 'inbox/a.pdf'), changed);
    const remote = old.remote!;
    f.resume.mockResolvedValueOnce(
      outcome === 'execution-completed'
        ? {
            state: outcome,
            remote,
            zipUrl: 'https://synthetic.invalid/old-result',
            coverage: 'unknown',
            raw: {},
            files: [],
          }
        : outcome === 'upload-required'
          ? {
              state: outcome,
              remote,
              upload: { remote, uploadUrl: 'https://synthetic.invalid/old-upload' },
              raw: {},
            }
          : { state: outcome, remote, raw: {} },
    );
    f.prepare.mockResolvedValueOnce({ state: 'submission-unknown', reason: 'transport' });
    if (outcome === 'execution-completed')
      f.fetch.mockResolvedValueOnce(await retainFixture(seedJob(), false));
    const result = await parseNativeInboxDocumentPdf(f.root, 'inbox/a.pdf', changed, {
      ...native,
      original: { ...native.original, toolTaskId: 99 },
    });
    expect(f.resume).toHaveBeenCalledExactlyOnceWith(
      remote,
      expect.any(String),
      expect.any(Object),
    );
    expect(f.jobs.get(old.jobId)?.original).toEqual(immutable);
    expect(f.upload).not.toHaveBeenCalled();
    expect(f.upsert).not.toHaveBeenCalled();
    if (outcome === 'execution-completed') {
      expect(f.fetch).toHaveBeenCalledOnce();
      expect(f.jobs.get(old.jobId)).toMatchObject({
        stages: { execution: 'done', fetch: 'done', persist: 'done' },
        archiveHash: expect.any(String),
        manifestHash: expect.any(String),
      });
    } else expect(f.fetch).not.toHaveBeenCalled();
    if (outcome === 'execution-completed' || outcome === 'failed') {
      expect(f.jobs.size).toBe(2);
      expect(f.prepare).toHaveBeenCalledTimes(2);
    } else {
      expect(result).toMatchObject({
        ok: false,
        error: 'mineru-existing-upstream-reconciliation-required',
      });
      expect(f.jobs.size).toBe(1);
      expect(f.prepare).toHaveBeenCalledOnce();
    }
  },
);
it('permits a fresh actual occurrence to retry known partial output, while reentry never buys another parse', async () => {
  const native = nativeInboxFixture();
  await nativeProducerSuccess();
  f.fetch.mockResolvedValueOnce(await retainFixture(seedJob(), false, 'partial'));
  for (let i = 0; i < 2; i++)
    await expect(
      parseNativeInboxDocumentPdf(f.root, 'inbox/a.pdf', f.bytes, native),
    ).resolves.toMatchObject({ ok: false, error: 'document-coverage-partial' });
  expect(f.prepare).toHaveBeenCalledOnce();
  const parent = inboxJobs()[0];
  const next = { ...native, original: { ...native.original, toolTaskId: 99 } };
  await expect(
    parseNativeInboxDocumentPdf(f.root, 'inbox/a.pdf', f.bytes, next),
  ).resolves.toMatchObject({ ok: true });
  expect(inboxJobs()[1]).toMatchObject({
    retryOfJobId: parent.jobId,
    original: { nativeOriginal: next.original },
  });
  expect(f.prepare).toHaveBeenCalledTimes(2);
  expect(f.jobs.get(parent.jobId)).toEqual(parent);
});
it('uses the actual different consumer actor without changing the immutable producer or resubmitting', async () => {
  const native = nativeInboxFixture();
  await nativeProducerSuccess();
  await parseNativeInboxDocumentPdf(f.root, 'inbox/a.pdf', f.bytes, native);
  expect(inboxJobs()[0].publicationIntent).toBeUndefined();
  const producer = inboxJobs()[0],
    consumer = {
      ...native,
      original: { ...native.original, actor: 'actual-second-actor', taskId: 99 },
      assertCurrent: vi.fn(),
    };
  const read = await readNativeInboxDocumentParse(f.root, 'inbox/a.pdf', f.bytes, consumer);
  expect(read).toMatchObject({
    state: 'retained',
    provenance: { producerOriginal: native.original, consumerOriginal: consumer.original },
  });
  await expect(
    parseNativeInboxDocumentPdf(f.root, 'inbox/a.pdf', f.bytes, consumer),
  ).resolves.toMatchObject({ ok: true });
  expect(f.jobs.get(producer.jobId)).toEqual(producer);
  expect(f.prepare).toHaveBeenCalledOnce();
  vi.mocked(consumer.assertCurrent).mockImplementation(() => {
    throw new Error('native-context-unavailable');
  });
  if (read.state !== 'retained') throw new Error('retained expected');
  expect(() => read.assertCurrent()).toThrow('native-context-unavailable');
});
it('consumes an unchanged captured legacy row before import publishes sourceByteHash and rejects a changed row', async () => {
  delete f.material.sourceByteHash;
  const job = seedJob();
  await retainFixture(job);
  job.status = 'failed';
  job.stages.import = 'failed';
  job.reason = 'mineru-manual-edits-preserved';
  f.jobs.set(job.jobId, job);
  const read = await readRetainedDocumentParse(f.root, 'materials/a.pdf', f.bytes);
  expect(read.state).toBe('retained');
  if (read.state !== 'retained') throw new Error('retained expected');
  expect(() => read.assertCurrent()).not.toThrow();
  f.material = { ...f.material, name: 'actual row mutation' };
  expect(() => read.assertCurrent()).toThrow('mineru-material-changed');
});
it('continues past a containing global owner that has no registered row to the real project registration', async () => {
  release();
  const scope = {
    kind: 'global-materials' as const,
    storeId: 'overlap-store',
    libraryId: 'overlap-library',
    libraryGeneration: 1,
    rootBindingRevision: 1,
  };
  const global = {
    binding: { scope, canonicalMaterialsRoot: f.root },
  } as GlobalMaterialOwnerRuntime;
  const foreign = registerOwner({
    runtime: {} as ClosurePiDurableRuntime,
    namespace: scope,
    global,
    artifactRoot: path.join(f.root, 'global-artifacts'),
    assertCurrent: () => {},
  });
  try {
    release = registerOwner({
      runtime: {} as ClosurePiDurableRuntime,
      namespace: {
        kind: 'project',
        projectPath: f.root,
        workId: 'fixture-work',
        registryId: 'fixture-registry',
      },
      artifactRoot: path.join(f.root, 'artifacts'),
      assertCurrent: () => {},
    });
    const job = seedJob();
    await retainFixture(job);
    f.jobs.set(job.jobId, job);
    const lookups: string[] = [];
    f.rowLookup = (id) => {
      lookups.push(id);
      return id === f.material.materialId ? f.material : null;
    };
    await expect(
      readRetainedDocumentParse(f.root, 'materials/a.pdf', f.bytes),
    ).resolves.toMatchObject({ state: 'retained', content: 'synthetic OCR' });
    expect(lookups).toContain(materialIdFor('global', 'materials/a.pdf', ''));
    expect(f.write).not.toHaveBeenCalled();
  } finally {
    foreign();
  }
});
it('verifies a retained native cache hit once, and verifies again only at actual receipt consumption', async () => {
  const native = nativeInboxFixture();
  await nativeProducerSuccess();
  await parseNativeInboxDocumentPdf(f.root, 'inbox/a.pdf', f.bytes, native);
  f.archiveReads = 0;
  const read = await readNativeInboxDocumentParse(f.root, 'inbox/a.pdf', f.bytes, native);
  expect(read.state).toBe('retained');
  expect(f.archiveReads).toBe(1);
  if (read.state !== 'retained') throw new Error('retained expected');
  read.assertCurrent();
  expect(f.archiveReads).toBe(2);
  f.archiveReads = 0;
  await expect(
    parseNativeInboxDocumentPdf(f.root, 'inbox/a.pdf', f.bytes, native),
  ).resolves.toMatchObject({ ok: true });
  expect(f.archiveReads).toBe(1);
});
it.each([true, false])(
  'separates both native caller aborts from the shared actual execution (first %s)',
  async (cancelFirst) => {
    const native = nativeInboxFixture();
    await nativeProducerSuccess();
    let finish: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    f.resume.mockImplementationOnce(async (remote) => {
      await gate;
      return {
        state: 'execution-completed',
        remote,
        zipUrl: 'https://synthetic.invalid/result',
        raw: {},
        files: [],
        coverage: 'unknown',
      };
    });
    const firstAbort = new AbortController(),
      secondAbort = new AbortController();
    const first = parseNativeInboxDocumentPdf(
      f.root,
      'inbox/a.pdf',
      f.bytes,
      native,
      firstAbort.signal,
    );
    await vi.waitFor(() => expect(f.resume).toHaveBeenCalledOnce());
    const secondContext = {
      ...native,
      original: { ...native.original, toolTaskId: 99 },
      assertCurrent: vi.fn(),
    };
    const second = parseNativeInboxDocumentPdf(
      f.root,
      'inbox/a.pdf',
      f.bytes,
      secondContext,
      secondAbort.signal,
    );
    await vi.waitFor(() => expect(f.listStarted.mock.calls.length).toBeGreaterThan(1));
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    (cancelFirst ? firstAbort : secondAbort).abort();
    await expect(cancelFirst ? first : second).resolves.toMatchObject({
      ok: false,
      error: 'waiting-stopped',
    });
    vi.mocked(cancelFirst ? native.assertCurrent : secondContext.assertCurrent).mockImplementation(
      () => {
        throw new Error('native-inbox-context-expired');
      },
    );
    finish!();
    await expect(cancelFirst ? second : first).resolves.toMatchObject({ ok: true });
    await release.drain();
    expect(f.prepare).toHaveBeenCalledOnce();
    expect(f.upload).toHaveBeenCalledOnce();
    expect(f.fetch).toHaveBeenCalledOnce();
    expect(inboxJobs()[0].status).toBe('completed');
  },
);
it('uses current requested local recipe after a model upgrade and never relabels or resubmits unresolved older work', async () => {
  const native = nativeInboxFixture();
  await nativeProducerSuccess();
  await parseNativeInboxDocumentPdf(f.root, 'inbox/a.pdf', f.bytes, native);
  const online = inboxJobs()[0];
  f.jobs.clear();
  const job = { ...online, jobId: '7557c1cc-8ed1-4393-a259-1977897474c2' };
  f.mode = 'local';
  job.original.config.mode = 'local';
  const runtime = {
    manifest: { parserVersion: '4.2.3', modelRevision: 'previous' },
    assertCurrent: vi.fn(),
  } as unknown as MineruPrivateRuntimeOwner;
  job.original.recipe = documentParseRecipe(job.original.config, runtime);
  job.recipeHash = createHash('sha256').update(JSON.stringify(job.original.recipe)).digest('hex');
  // Seed an old local producer with genuinely matching retained artifact hashes.
  const oldRaw = await retainFixture(job, false);
  job.actualRecipeHash = createHash('sha256')
    .update(
      JSON.stringify([
        job.original.recipe,
        { parserVersion: '4.2.3', actualTier: 'advanced', actualBackend: null },
      ]),
    )
    .digest('hex');
  const oldDecoded = await decodeDocumentParseArchive(oldRaw, {
    jobId: job.jobId,
    sourceByteHash: job.original.sourceByteHash,
    recipeHash: job.actualRecipeHash,
  });
  persistDocumentParseArchive(path.join(f.root, 'artifacts'), job.jobId, oldRaw, oldDecoded);
  job.archiveHash = oldDecoded.artifact.archiveHash;
  job.manifestHash = documentParseManifestHash(oldDecoded.artifact);
  job.status = 'completed';
  job.stages.execution = 'done';
  job.stages.fetch = 'done';
  job.stages.persist = 'done';
  f.jobs.set(job.jobId, job);
  vi.mocked(captureDocumentParserRuntime).mockReturnValue(runtime);
  const beforeUpgrade = await readNativeInboxDocumentParse(f.root, 'inbox/a.pdf', f.bytes, native);
  expect(beforeUpgrade.state).toBe('retained');
  runtime.manifest = { ...runtime.manifest, modelRevision: 'current' };
  runtime.withEndpoint = async () => {
    throw new Error('mineru-current-runtime-start-refused');
  };
  if (beforeUpgrade.state !== 'retained') throw new Error('retained expected');
  expect(() => beforeUpgrade.assertCurrent()).toThrow('mineru-native-recipe-changed');
  const read = await readNativeInboxDocumentParse(f.root, 'inbox/a.pdf', f.bytes, native);
  expect(read).toMatchObject({ state: 'mismatched', reason: 'parse-recipe-mismatch' });
  await expect(
    parseNativeInboxDocumentPdf(f.root, 'inbox/a.pdf', f.bytes, {
      ...native,
      original: { ...native.original, toolTaskId: 99 },
    }),
  ).resolves.toMatchObject({ ok: false });
  const child = inboxJobs()[1];
  expect(child.original.recipe.modelRevision).toBe('current');
  expect(child.cacheFromJobId).toBeUndefined();
  expect(f.jobs.get(job.jobId)).toEqual(job);
  child.effect = 'create-unknown';
  child.status = 'unknown';
  child.stages.execution = 'unknown';
  f.jobs.set(child.jobId, child);
  runtime.manifest = { ...runtime.manifest, modelRevision: 'next' };
  const before = structuredClone(child);
  await expect(
    parseNativeInboxDocumentPdf(f.root, 'inbox/a.pdf', f.bytes, native),
  ).resolves.toMatchObject({
    ok: false,
    error: 'mineru-existing-upstream-reconciliation-required',
  });
  expect(f.jobs.get(child.jobId)).toEqual(before);
  expect(f.jobs.size).toBe(2);
  expect(f.prepare).toHaveBeenCalledOnce();
});
it('does not expose arbitrary consumer exception text and uses only existing safe error codes', async () => {
  const job = seedJob();
  await retainFixture(job);
  job.stages.import = 'done';
  f.jobs.set(job.jobId, job);
  const action = {
    target: { scope: 'project' as const, projectPath: f.root, materialId: job.sourceId },
    action: 'retry' as const,
    jobId: job.jobId,
  };
  f.structuredIndex.mockRejectedValueOnce(
    new Error('mineru-secret-key=sensitive https://signed.invalid/?secret=1 C:/private/request'),
  );
  const state = await runDocumentParseAction(action, { sender: { id: 1 } } as IpcMainInvokeEvent);
  expect(state.jobs[0]).toMatchObject({
    reason: 'mineru-index-incomplete',
    canRetry: true,
    coverage: 'complete',
  });
  expect(JSON.stringify(state)).not.toMatch(/sensitive|signed.invalid|private/);
  f.structuredIndex.mockRejectedValueOnce(
    Object.assign(new Error('arbitrary private model request'), { code: 'selection-changed' }),
  );
  const retry = await runDocumentParseAction(action, { sender: { id: 1 } } as IpcMainInvokeEvent);
  expect(retry.jobs[0].reason).toBe('selection-changed');
  expect(f.index).not.toHaveBeenCalled();
});
it('keeps the actual native execution in owner drain after its sole caller stops waiting during a commit', async () => {
  const native = nativeInboxFixture(),
    abort = new AbortController();
  let open: (() => void) | undefined;
  f.write.mockImplementation(async (job: DocumentParseJob<DocumentParseJobOriginal>) => {
    if (job.effect === 'create-dispatching')
      await new Promise<void>((resolve) => {
        open = resolve;
      });
  });
  const caller = parseNativeInboxDocumentPdf(f.root, 'inbox/a.pdf', f.bytes, native, abort.signal);
  await vi.waitFor(() => expect(open).toBeTypeOf('function'));
  abort.abort();
  await expect(caller).resolves.toMatchObject({ ok: false, error: 'waiting-stopped' });
  vi.mocked(native.assertCurrent).mockImplementation(() => {
    throw new Error('native-inbox-context-expired');
  });
  const fence = sealDocumentParseIntake();
  fence.stopWaiting();
  expect(() => release()).toThrow('mineru-native-owner-drain-required');
  let drained = false;
  const drain = fence.drain().then(() => {
    drained = true;
  });
  await Promise.resolve();
  expect(drained).toBe(false);
  open!();
  await drain;
  expect(f.prepare).not.toHaveBeenCalled();
  expect(inboxJobs()[0]).toMatchObject({ status: 'stopped', reason: 'waiting-stopped' });
  expect(inboxJobs()[0].effect).toBeUndefined();
  expect(() => release()).not.toThrow();
  await fence.rebind(async () => {});
});
it('observes an already cancelled native caller before persisting or dispatching a job', async () => {
  const native = nativeInboxFixture(),
    abort = new AbortController();
  abort.abort();
  await expect(
    parseNativeInboxDocumentPdf(f.root, 'inbox/a.pdf', f.bytes, native, abort.signal),
  ).resolves.toMatchObject({ ok: false, error: 'waiting-stopped' });
  expect(f.jobs.size).toBe(0);
  expect(f.prepare).not.toHaveBeenCalled();
});

// These cases run the released factory itself. Native job/stamp and vector
// resources are controlled ports; source, derived bytes, artifact, SQL readback,
// service admission and callable-owner lifecycle remain on their actual paths.
function registerDefaultIndexOwner() {
  release();
  const runtime = {
    adapter: {
      transactionSync: (read: (tx: unknown) => unknown) =>
        read({
          allSync: (
            _sql: unknown,
            _kind: unknown,
            key: string,
            _indexKind: unknown,
            sourceKey: string,
          ) => {
            const jobId = key.split('\n').at(-1)!,
              sourceId = sourceKey.split('\n').at(-1)!;
            const job = f.jobs.get(jobId);
            if (!job || job.sourceId !== sourceId) return [];
            return [
              { id: 1, record: JSON.stringify(job), seq: job.version },
              {
                id: 2,
                record: JSON.stringify(
                  [...f.jobs.values()].filter((x) => x.sourceId === sourceId).map((x) => x.jobId),
                ),
                seq: f.jobs.size,
              },
            ];
          },
        }),
    },
  } as unknown as ClosurePiDurableRuntime;
  release = registerOwner({
    runtime,
    namespace: {
      kind: 'project',
      projectPath: f.root,
      workId: 'fixture-work',
      registryId: 'fixture-registry',
    },
    artifactRoot: path.join(f.root, 'artifacts'),
    assertCurrent: f.ownerGuard,
  });
  f.indexDb = new Database(':memory:');
  f.indexDb.exec(`CREATE TABLE closure_entry(entry_id TEXT PRIMARY KEY,name TEXT,body_text TEXT,content_hash TEXT,model TEXT,dim INTEGER,
    source_proof_json TEXT,project_id TEXT,entry_type TEXT,source_kind TEXT,visibility TEXT,index_text TEXT);
    CREATE TABLE closure_vector_payload(entry_id TEXT,lane TEXT,owner_kind TEXT,retired INTEGER,owner_hash TEXT,source_json TEXT)`);
}
async function seedDefaultIndexJob() {
  f.mode = 'local';
  const runtime: MineruPrivateRuntimeOwner = {
    manifest: {
      version: 1,
      parserVersion: '4.2.3',
      modelRevision: 'same-owner-fixture',
      privateRoot: f.root,
      licenseId: 'LicenseRef-MinerU-Open-Source-License',
      licenseRelativePath: 'LICENSE',
      pythonVersion: '3.11.13',
      pythonRelativePath: 'python.exe',
      workerRelativePath: 'mineru-api.exe',
      resources: [{ relativePath: 'controlled-not-executed', bytes: 0, sha256: 'a'.repeat(64) }],
      calibratedTiers: ['advanced'],
      calibrationId: 'controlled',
    },
    assertCurrent: () => {},
    beforeIndex: async (work) => work(),
    withEndpoint: async () => {
      throw new Error('unexpected parser startup');
    },
  };
  vi.mocked(captureDocumentParserRuntime).mockReturnValue(runtime);
  const job = seedJob();
  job.original.config.mode = 'local';
  job.original.recipe = documentParseRecipe(job.original.config, runtime);
  job.recipeHash = createHash('sha256').update(JSON.stringify(job.original.recipe)).digest('hex');
  await retainFixture(job);
  f.jobs.set(job.jobId, job);
  return job;
}
it.each([true, false])(
  'default same-owner actual factory settles complete vs not-ready without the legacy proxy (numeric=%s)',
  async (numeric) => {
    registerDefaultIndexOwner();
    f.numericReady = numeric;
    const job = await seedDefaultIndexJob();
    const action = {
      target: { scope: 'project' as const, projectPath: f.root, materialId: job.sourceId },
      action: 'retry' as const,
      jobId: job.jobId,
    };
    const state = await runDocumentParseAction(action, { sender: { id: 1 } } as IpcMainInvokeEvent);
    expect(state.jobs[0]).toMatchObject(
      numeric
        ? { status: 'completed', coverage: 'complete', stages: { import: 'done', index: 'done' } }
        : {
            status: 'failed',
            reason: 'mineru-index-not-ready:explicit-provider-owner-unavailable',
            canRetry: true,
            coverage: 'complete',
            stages: { import: 'done', index: 'failed' },
          },
    );
    expect(f.prepareVectors).toHaveBeenCalledOnce();
    expect(f.index).not.toHaveBeenCalled();
    expect(f.structuredIndex).not.toHaveBeenCalled();
    expect(f.indexDb!.prepare('SELECT COUNT(*) AS n FROM closure_entry').get()).toMatchObject({
      n: 3,
    });
    const locator = { namespace: job.original.namespace, sourceId: job.sourceId, jobId: job.jobId };
    const observation = await release.documentParseIndexRead(locator);
    expect(() => observation.assertCurrent()).not.toThrow();
    expect(observation.job.publicationIntent).not.toHaveProperty('globalPublicationRequestId');
    expect(observation.job.original.sourceRef.revision).not.toBe(f.material.contentHash);
    expect(observation.job.publicationIntent?.contentHash).toBe(f.material.contentHash);
    if (locator.namespace.kind !== 'project') throw new Error('project fixture expected');
    await expect(
      release.documentParseIndexRead({
        ...locator,
        namespace: { ...locator.namespace, workId: 'wrong-work' },
      }),
    ).rejects.toThrow('mineru-index-namespace-mismatch');
    if (!numeric) {
      f.numericReady = true;
      const retry = await runDocumentParseAction(action, {
        sender: { id: 1 },
      } as IpcMainInvokeEvent);
      expect(retry.jobs[0].status).toBe('completed');
      expect(f.upsert).toHaveBeenCalledOnce();
    }
    writeFileSync(
      path.join(f.root, 'materials', 'a.pdf'),
      Buffer.from('%PDF actual changed source'),
    );
    expect(() => observation.assertCurrent()).toThrow(/source.*changed/);
    f.ownerGuard.mockImplementation(() => {
      throw new Error('actual-owner-stale');
    });
    await expect(release.documentParseIndexRead(locator)).rejects.toThrow('actual-owner-stale');
    f.ownerGuard.mockReset();
    expect(f.prepare).not.toHaveBeenCalled();
    expect(f.fetch).not.toHaveBeenCalled();
    expect(f.upload).not.toHaveBeenCalled();
  },
);
it('the default reader is an entered owner flight across seal/drain and excludes real native Inbox originals', async () => {
  registerDefaultIndexOwner();
  const job = await seedDefaultIndexJob();
  await runDocumentParseAction(
    {
      target: { scope: 'project', projectPath: f.root, materialId: job.sourceId },
      action: 'retry',
      jobId: job.jobId,
    },
    { sender: { id: 1 } } as IpcMainInvokeEvent,
  );
  const locator = { namespace: job.original.namespace, sourceId: job.sourceId, jobId: job.jobId };
  let open!: () => void;
  f.listGate = new Promise<void>((resolve) => {
    open = resolve;
  });
  f.listStarted.mockClear();
  const read = release.documentParseIndexRead(locator);
  await vi.waitFor(() => expect(f.listStarted).toHaveBeenCalled());
  const fence = sealDocumentParseIntake();
  let drained = false;
  const drain = fence.drain().then(() => {
    drained = true;
  });
  await Promise.resolve();
  expect(drained).toBe(false);
  await expect(release.documentParseIndexRead(locator)).rejects.toThrow(
    'mineru-native-intake-sealed',
  );
  open();
  const accepted = await read;
  await drain;
  expect(() => accepted.assertCurrent()).not.toThrow();
  f.listGate = null;
  fence.resume();
  release();
  release = registerOwner({
    runtime: {
      adapter: {
        transactionSync: (read: (tx: unknown) => unknown) =>
          read({
            allSync: () => [
              { id: 1, record: 'native', seq: 1 },
              { id: 2, record: 'source', seq: 1 },
            ],
          }),
      },
    } as unknown as ClosurePiDurableRuntime,
    namespace: {
      kind: 'project',
      projectPath: f.root,
      workId: 'fixture-work',
      registryId: 'fixture-registry',
    },
    artifactRoot: path.join(f.root, 'artifacts'),
    assertCurrent: () => {},
  });
  const native = nativeInboxFixture();
  f.mode = 'online';
  await nativeProducerSuccess();
  await parseNativeInboxDocumentPdf(f.root, 'inbox/a.pdf', f.bytes, native);
  const inbox = inboxJobs()[0];
  expect(inbox.original).not.toHaveProperty('sourceRef');
  await expect(
    release.documentParseIndexRead({
      namespace: inbox.original.namespace,
      sourceId: inbox.sourceId,
      jobId: inbox.jobId,
    }),
  ).rejects.toThrow('mineru-index-native-job-changed');
});

it('saves the real captured global publication request before source admission, without claiming rejected admission completed', async () => {
  const registry = path.join(f.root, 'producer-registry');
  mkdirSync(registry);
  const native = await boot({
    registryStateRoot: registry,
    materialsRoot: path.join(f.root, 'materials'),
  });
  try {
    f.material = {
      ...f.material,
      materialId: materialIdFor('global', 'a.pdf', ''),
      scope: 'global',
      projectId: null,
      provenance: { ...f.material.provenance, sourcePath: 'a.pdf' },
    };
    const job = seedJob();
    job.original.namespace = native.binding.scope;
    job.original.sourceRef.work = { namespace: 'global' };
    await retainFixture(job);
    f.jobs.set(job.jobId, job);
    f.globalRead = {
      registryRowJson: null,
      derived: {
        text: null,
        source: readNativeConsumedFile(
          path.join(f.root, 'materials', '.derived', 'a.md'),
          path.join(f.root, 'materials'),
        ).source,
      },
    };
    const trace: string[] = [];
    let captured: ReturnType<GlobalMaterialOwnerRuntime['captureParserOriginal']> | undefined;
    const capture = vi.fn(
      (input: Parameters<GlobalMaterialOwnerRuntime['captureParserOriginal']>[0]) => {
        trace.push('capture');
        captured = native.captureParserOriginal(input);
        return captured;
      },
    );
    const admit = vi.fn(
      async (...args: Parameters<GlobalMaterialOwnerRuntime['parserSourceAdmission']>) => {
        trace.push('admit');
        args[2]();
        expect(args[1]).toBe(captured);
        expect(f.jobs.get(job.jobId)?.publicationIntent?.globalPublicationRequestId).toBe(
          captured!.locator.requestId,
        );
        expect(f.upsert).not.toHaveBeenCalled();
        throw new Error('mineru-synthetic-native-admission-refused');
      },
    );
    f.write.mockImplementation(async (saved: DocumentParseJob) => {
      if (saved.publicationIntent?.globalPublicationRequestId) {
        expect(captured).toBeDefined();
        expect(saved.publicationIntent.globalPublicationRequestId).toBe(
          captured!.locator.requestId,
        );
        trace.push('persist');
      }
    });
    release();
    release = registerOwner({
      runtime: {} as ClosurePiDurableRuntime,
      namespace: native.binding.scope,
      global: { ...native, captureParserOriginal: capture, parserSourceAdmission: admit },
      artifactRoot: path.join(f.root, 'artifacts'),
      assertCurrent: () => native.captureReadWitness().assertCurrent(),
      indexArtifact: f.structuredIndex,
    });
    const state = await runDocumentParseAction(
      { target: { scope: 'global', materialId: job.sourceId }, action: 'retry', jobId: job.jobId },
      mainFrame().event,
    );
    expect(capture.mock.results[0]?.value).not.toBeInstanceOf(Error);
    expect(trace.slice(0, 3)).toEqual(['capture', 'persist', 'admit']);
    expect(capture).toHaveBeenCalledOnce();
    expect(admit).toHaveBeenCalledOnce();
    expect(state.jobs[0]).toMatchObject({
      stages: { execution: 'done', persist: 'done', import: 'unknown', index: 'pending' },
      coverage: 'complete',
    });
    expect(f.jobs.get(job.jobId)?.publicationIntent?.globalPublicationRequestId).toBe(
      captured!.locator.requestId,
    );
    expect(f.upsert).not.toHaveBeenCalled();
    expect(f.structuredIndex).not.toHaveBeenCalled();
    expect(native.readRetainedParserOriginals('a.pdf')).toEqual([]);
  } finally {
    release();
    await native.closeForMaintenance();
  }
});
it.each([undefined, 'not-an-existing-original'])(
  'does not invent or substitute a global request relation for ambiguous legacy/missing evidence (%s)',
  async (requestId) => {
    const scope = {
      kind: 'global-materials' as const,
      storeId: 'fixture-store',
      libraryId: 'fixture-library',
      libraryGeneration: 1,
      rootBindingRevision: 1,
    };
    f.material = {
      ...f.material,
      materialId: materialIdFor('global', 'a.pdf', ''),
      scope: 'global',
      projectId: null,
      provenance: { ...f.material.provenance, sourcePath: 'a.pdf' },
    };
    const job = seedJob();
    job.original.namespace = scope;
    job.original.sourceRef.work = { namespace: 'global' };
    await retainFixture(job);
    const text = 'actual retained intended body',
      intent = {
        derivedSha256: createHash('sha256').update(text).digest('hex'),
        contentHash: 'sha256:' + 'f'.repeat(64),
        ...(requestId ? { globalPublicationRequestId: requestId } : {}),
      };
    f.material = { ...f.material, contentHash: intent.contentHash };
    const file = path.join(f.root, 'materials', '.derived', 'a.md');
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text);
    const originals = ['retained-original-a', 'retained-original-b'].map((id) => ({
      sourcePath: 'a.pdf',
      locator: { scope, requestId: id },
      rawSourceWitness: job.original.sourceByteHash,
      publication: {
        before: {
          registryRowJson: 'unqualified-snapshot',
          derived: { source: { sha256: job.original.derivedBeforeHash } },
        },
        after: { material: f.material, derivedText: text },
      },
    }));
    const reconcile = vi.fn(),
      complete = vi.fn();
    release();
    release = registerOwner({
      runtime: {} as ClosurePiDurableRuntime,
      namespace: scope,
      artifactRoot: path.join(f.root, 'artifacts'),
      assertCurrent: () => {},
      indexArtifact: f.structuredIndex,
      global: {
        binding: { scope },
        captureAuthorizationForMainFrame: () => ({ assertCurrent: () => {} }),
        runParserIntake: async (_capture: unknown, work: () => Promise<unknown>) => work(),
        readRetainedParserOriginals: () => originals,
        reconcileParserSource: reconcile,
        completeParserPublication: complete,
      } as unknown as GlobalMaterialOwnerRuntime,
    });
    job.publicationIntent = intent;
    job.status = 'unknown';
    job.stages.import = 'unknown';
    f.jobs.set(job.jobId, job);
    const state = await runDocumentParseAction(
      { target: { scope: 'global', materialId: job.sourceId }, action: 'retry', jobId: job.jobId },
      mainFrame().event,
    );
    expect(state.jobs[0]).toMatchObject({
      status: 'unknown',
      reason: 'publication-effect-unknown',
      stages: { import: 'unknown', index: 'pending' },
    });
    expect(f.jobs.get(job.jobId)?.publicationIntent).toEqual(intent);
    expect(reconcile).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
    expect(f.upsert).not.toHaveBeenCalled();
  },
);

it.each(['linked', 'wrong-completion', 'wrong-preimage', 'legacy-ambiguous'] as const)(
  'qualifies the owned global publication selection with full preimage and actual completion ID (%s)',
  async (mode) => {
    const scope = {
      kind: 'global-materials' as const,
      storeId: 'fixture-store',
      libraryId: 'fixture-library',
      libraryGeneration: 1,
      rootBindingRevision: 1,
    };
    f.material = {
      ...f.material,
      materialId: materialIdFor('global', 'a.pdf', ''),
      scope: 'global',
      projectId: null,
      provenance: { ...f.material.provenance, sourcePath: 'a.pdf' },
    };
    const before = structuredClone(f.material),
      job = seedJob();
    job.original.namespace = scope;
    job.original.sourceRef.work = { namespace: 'global' };
    await retainFixture(job);
    const text = 'exact qualified publication',
      intent = {
        contentHash: 'sha256:' + 'f'.repeat(64),
        derivedSha256: createHash('sha256').update(text).digest('hex'),
        ...(mode === 'legacy-ambiguous' ? {} : { globalPublicationRequestId: 'chosen' }),
      };
    f.material = { ...before, contentHash: intent.contentHash };
    const file = path.join(f.root, 'materials', '.derived', 'a.md');
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text);
    f.decodeSnapshot.mockImplementation((value) =>
      value === 'retained-preimage'
        ? mode === 'wrong-preimage'
          ? { ...before, name: 'changed' }
          : before
        : null,
    );
    const originals = ['chosen', 'other-real-producer'].map((requestId) => ({
      sourcePath: 'a.pdf',
      locator: { scope, requestId },
      rawSourceWitness: job.original.sourceByteHash,
      publication: {
        before: {
          registryRowJson: 'retained-preimage',
          derived: { source: { sha256: job.original.derivedBeforeHash } },
        },
        after: { material: f.material, derivedText: text },
      },
    }));
    const reconcile = vi.fn(async () => {}),
      complete = vi.fn(async () => ({ originalRequestId: 'chosen' }));
    release();
    release = registerOwner({
      runtime: {} as ClosurePiDurableRuntime,
      namespace: scope,
      artifactRoot: path.join(f.root, 'artifacts'),
      assertCurrent: () => {},
      indexArtifact: f.structuredIndex,
      global: {
        binding: { scope },
        captureAuthorizationForMainFrame: () => ({ assertCurrent: () => {} }),
        runParserIntake: async (_capture: unknown, work: () => Promise<unknown>) => work(),
        readRetainedParserOriginals: () => originals,
        readParserPublicationCompletion: (original: (typeof originals)[number]) => ({
          originalRequestId:
            mode === 'wrong-completion' ? 'other-real-producer' : original.locator.requestId,
        }),
        reconcileParserSource: reconcile,
        completeParserPublication: complete,
      } as unknown as GlobalMaterialOwnerRuntime,
    });
    job.publicationIntent = intent;
    job.stages.import = 'unknown';
    f.jobs.set(job.jobId, job);
    const result = await runDocumentParseAction(
      { target: { scope: 'global', materialId: job.sourceId }, action: 'retry', jobId: job.jobId },
      mainFrame().event,
    );
    if (mode === 'linked') {
      expect(result.jobs[0]).toMatchObject({ status: 'completed' });
      expect(reconcile).toHaveBeenCalledExactlyOnceWith(originals[0], expect.any(Function));
    } else {
      expect(result.jobs[0]).toMatchObject({
        status: 'unknown',
        reason: 'publication-effect-unknown',
      });
      expect(reconcile).not.toHaveBeenCalled();
    }
    expect(f.prepare).not.toHaveBeenCalled();
    expect(f.upsert).not.toHaveBeenCalled();
  },
);
it('recovers a saved actual ID after rejected admission using the real empty native journal and unchanged preimage', async () => {
  const registry = path.join(f.root, 'no-admission-registry');
  mkdirSync(registry);
  const native = await boot({
    registryStateRoot: registry,
    materialsRoot: path.join(f.root, 'materials'),
  });
  try {
    f.material = {
      ...f.material,
      materialId: materialIdFor('global', 'a.pdf', ''),
      scope: 'global',
      projectId: null,
      provenance: { ...f.material.provenance, sourcePath: 'a.pdf' },
    };
    const job = seedJob();
    job.original.namespace = native.binding.scope;
    job.original.sourceRef.work = { namespace: 'global' };
    const raw = await retainFixture(job, false);
    const decoded = await decodeDocumentParseArchive(raw, {
      jobId: job.jobId,
      sourceByteHash: job.original.sourceByteHash,
      recipeHash: job.recipeHash,
    });
    persistDocumentParseArchive(
      path.join(path.dirname(native.dbPath), 'parser-artifacts'),
      job.jobId,
      raw,
      decoded,
    );
    job.archiveHash = decoded.artifact.archiveHash;
    job.manifestHash = documentParseManifestHash(decoded.artifact);
    job.coverage = 'complete';
    job.stages.execution = 'done';
    job.stages.fetch = 'done';
    job.stages.persist = 'done';
    f.jobs.set(job.jobId, job);
    f.globalRead = {
      registryRowJson: null,
      derived: {
        text: null,
        source: readNativeConsumedFile(
          path.join(f.root, 'materials', '.derived', 'a.md'),
          path.join(f.root, 'materials'),
        ).source,
      },
    };
    const admit = vi.spyOn(native, 'parserSourceAdmission').mockImplementation(async () => {
      throw new Error('controlled refusal before any admission');
    });
    const capture = vi.spyOn(native, 'captureParserOriginal');
    release();
    await withDocumentParseNativeOwnerOpening(() => native.registerDocumentParser());
    const input = {
      target: { scope: 'global' as const, materialId: job.sourceId },
      action: 'retry' as const,
      jobId: job.jobId,
    };
    await runDocumentParseAction(input, mainFrame().event);
    const first = f.jobs.get(job.jobId)!.publicationIntent!.globalPublicationRequestId;
    expect(native.readPublicationHistory('a.pdf')).toEqual([]);
    await runDocumentParseAction(input, mainFrame().event);
    expect(admit).toHaveBeenCalledTimes(2);
    expect(capture).toHaveBeenCalledTimes(2);
    expect(first).toBe(capture.mock.results[0].value.locator.requestId);
    expect(f.jobs.get(job.jobId)!.publicationIntent!.globalPublicationRequestId).toBe(
      capture.mock.results[1].value.locator.requestId,
    );
    expect(first).not.toBe(capture.mock.results[1].value.locator.requestId);
    expect(native.readPublicationHistory('a.pdf')).toEqual([]);
    expect(f.prepare).not.toHaveBeenCalled();
    expect(f.upsert).not.toHaveBeenCalled();
  } finally {
    await native.closeForMaintenance();
  }
});

it('coalesces concurrent native cache-child creation and ZIP-copy recovery without a second commit or upload', async () => {
  const native = nativeInboxFixture();
  await nativeProducerSuccess();
  await parseNativeInboxDocumentPdf(f.root, 'inbox/a.pdf', f.bytes, native);
  const replacement = path.join(f.root, 'inbox', 'replace.pdf');
  writeFileSync(replacement, f.bytes);
  renameSync(replacement, path.join(f.root, 'inbox', 'a.pdf'));
  let open!: () => void;
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  let children = 0;
  f.write.mockImplementation(
    async (job: DocumentParseJob<DocumentParseJobOriginal>, version: number | undefined) => {
      if (job.cacheFromJobId && version === undefined) {
        children++;
        await gate;
      }
    },
  );
  const a = parseNativeInboxDocumentPdf(f.root, 'inbox/a.pdf', f.bytes, {
    ...native,
    original: { ...native.original, toolTaskId: 91 },
  });
  await vi.waitFor(() => expect(children).toBe(1));
  const b = parseNativeInboxDocumentPdf(f.root, 'inbox/a.pdf', f.bytes, {
    ...native,
    original: { ...native.original, toolTaskId: 92 },
  });
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  expect(children).toBe(1);
  open();
  await expect(a).resolves.toMatchObject({ ok: true });
  await expect(b).resolves.toMatchObject({ ok: true });
  expect(f.jobs.size).toBe(2);
  expect(f.prepare).toHaveBeenCalledOnce();
  expect(f.upload).toHaveBeenCalledOnce();
});
it('does not call absence of retained originals no-effect when the same native journal contains an unresolved request', async () => {
  const scope = {
    kind: 'global-materials' as const,
    storeId: 'fixture-store',
    libraryId: 'fixture-library',
    libraryGeneration: 1,
    rootBindingRevision: 1,
  };
  f.material = {
    ...f.material,
    materialId: materialIdFor('global', 'a.pdf', ''),
    scope: 'global',
    projectId: null,
    provenance: { ...f.material.provenance, sourcePath: 'a.pdf' },
  };
  const job = seedJob();
  job.original.namespace = scope;
  job.original.sourceRef.work = { namespace: 'global' };
  await retainFixture(job);
  job.stages.import = 'unknown';
  job.publicationIntent = {
    contentHash: 'sha256:' + 'f'.repeat(64),
    derivedSha256: 'a'.repeat(64),
    globalPublicationRequestId: 'actual-unresolved-request',
  };
  f.jobs.set(job.jobId, job);
  const query = vi.fn(() => ({ present: 1 })),
    capture = vi.fn();
  release();
  release = registerOwner({
    namespace: scope,
    runtime: {
      adapter: {
        transactionSyncQueued: async (read: (tx: unknown) => unknown) => read({ getSync: query }),
      },
    } as unknown as ClosurePiDurableRuntime,
    artifactRoot: path.join(f.root, 'artifacts'),
    assertCurrent: () => {},
    global: {
      binding: { scope },
      captureAuthorizationForMainFrame: () => ({ assertCurrent: () => {} }),
      runParserIntake: async (_capture: unknown, work: () => Promise<unknown>) => work(),
      readRetainedParserOriginals: () => [],
      captureParserOriginal: capture,
    } as unknown as GlobalMaterialOwnerRuntime,
  });
  const result = await runDocumentParseAction(
    { target: { scope: 'global', materialId: job.sourceId }, action: 'retry', jobId: job.jobId },
    mainFrame().event,
  );
  expect(result.jobs[0]).toMatchObject({ status: 'unknown', reason: 'publication-effect-unknown' });
  expect(query).toHaveBeenCalledWith(
    expect.stringContaining('closure_pi_bindings'),
    'actual-unresolved-request',
  );
  expect(capture).not.toHaveBeenCalled();
  expect(f.jobs.get(job.jobId)?.publicationIntent).toEqual(job.publicationIntent);
});

it('reconciles a frozen older recipe without demanding current config or relabeling the old job', async () => {
  const native = nativeInboxFixture();
  f.prepare.mockResolvedValueOnce({
    state: 'submission-unknown',
    reason: 'transport',
    remote: {
      mode: 'online',
      batchId: 'old-config-batch',
      dataId: 'old-config',
      fileName: 'a.pdf',
    },
  });
  await parseNativeInboxDocumentPdf(f.root, 'inbox/a.pdf', f.bytes, native);
  const old = inboxJobs()[0],
    original = structuredClone(old.original);
  f.fetch.mockResolvedValueOnce(await retainFixture(seedJob(), false));
  f.onlineModel = 'pipeline';
  f.configTag = 'changed-recipe';
  f.resume.mockResolvedValueOnce({
    state: 'execution-completed',
    remote: old.remote,
    zipUrl: 'https://synthetic.invalid/old',
    coverage: 'unknown',
    raw: {},
    files: [],
  });
  f.prepare.mockResolvedValueOnce({ state: 'submission-unknown', reason: 'transport' });
  await parseNativeInboxDocumentPdf(f.root, 'inbox/a.pdf', f.bytes, {
    ...native,
    original: { ...native.original, toolTaskId: 99 },
  });
  expect(f.resume).toHaveBeenCalledExactlyOnceWith(
    old.remote,
    expect.any(String),
    expect.any(Object),
  );
  expect(f.jobs.get(old.jobId)?.original).toEqual(original);
  expect(inboxJobs()).toHaveLength(2);
  expect(inboxJobs()[1].original).toMatchObject({
    config: { revision: 'changed-recipe', online: { modelVersion: 'pipeline' } },
    recipe: { modelRevision: 'pipeline' },
  });
  expect(f.prepare).toHaveBeenLastCalledWith(
    expect.objectContaining({ modelVersion: 'pipeline' }),
    expect.any(String),
    expect.any(Object),
  );
  expect(f.upload).not.toHaveBeenCalled();
  expect(f.fetch).toHaveBeenCalledOnce();
});
it('does not turn the same known-partial native occurrence into a paid retry when recipe changes', async () => {
  const native = nativeInboxFixture();
  await nativeProducerSuccess();
  f.fetch.mockResolvedValueOnce(await retainFixture(seedJob(), false, 'partial'));
  await parseNativeInboxDocumentPdf(f.root, 'inbox/a.pdf', f.bytes, native);
  f.onlineModel = 'pipeline';
  f.configTag = 'changed-recipe';
  await expect(
    parseNativeInboxDocumentPdf(f.root, 'inbox/a.pdf', f.bytes, native),
  ).resolves.toMatchObject({ ok: false, error: 'mineru-terminal-retry-unqualified' });
  expect(f.prepare).toHaveBeenCalledOnce();
  expect(f.jobs.size).toBe(1);
});

it('cancels only one preparing caller and creates under the remaining actual native original', async () => {
  const first = nativeInboxFixture(),
    cancel = new AbortController();
  await nativeProducerSuccess();
  let open!: () => void;
  f.metadataGate = new Promise<void>((resolve) => {
    open = resolve;
  });
  const a = parseNativeInboxDocumentPdf(f.root, 'inbox/a.pdf', f.bytes, first, cancel.signal);
  await vi.waitFor(() => expect(f.metadataStarted).toHaveBeenCalledOnce());
  const second = {
    ...first,
    original: { ...first.original, actor: 'remaining-author', toolTaskId: 99 },
    assertCurrent: vi.fn(),
  };
  const b = parseNativeInboxDocumentPdf(f.root, 'inbox/a.pdf', f.bytes, second);
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  cancel.abort();
  await expect(a).resolves.toMatchObject({ ok: false, error: 'waiting-stopped' });
  vi.mocked(first.assertCurrent).mockImplementation(() => {
    throw new Error('native-inbox-context-expired');
  });
  open();
  await expect(b).resolves.toMatchObject({ ok: true });
  await release.drain();
  expect(inboxJobs()).toHaveLength(1);
  expect(inboxJobs()[0].original.nativeOriginal).toEqual(second.original);
  expect(f.prepare).toHaveBeenCalledOnce();
  expect(f.metadataStarted).toHaveBeenCalledOnce();
});

it('keeps the actual qualifying native caller scope alive until an entered initial write settles after caller cancellation', async () => {
  const native = nativeInboxFixture(),
    cancel = new AbortController();
  let active = true,
    open!: () => void;
  vi.mocked(native.assertCurrent).mockImplementation(() => {
    if (!active) throw new Error('native-inbox-context-expired');
  });
  f.write.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        open = resolve;
      }),
  );
  let returned = false;
  const caller = parseNativeInboxDocumentPdf(
    f.root,
    'inbox/a.pdf',
    f.bytes,
    native,
    cancel.signal,
  ).finally(() => {
    active = false;
    returned = true;
  });
  await vi.waitFor(() => expect(f.write).toHaveBeenCalledOnce());
  cancel.abort();
  await Promise.resolve();
  expect(returned).toBe(false);
  expect(() => release()).toThrow('mineru-native-owner-drain-required');
  open();
  await expect(caller).resolves.toMatchObject({ ok: false, error: 'waiting-stopped' });
  await release.drain();
  expect(inboxJobs()[0]).toMatchObject({
    status: 'stopped',
    reason: 'waiting-stopped',
    stages: { execution: 'failed' },
  });
  expect(f.prepare).not.toHaveBeenCalled();
  expect(f.upload).not.toHaveBeenCalled();
});

it('retains a completed old local result before releasing its native quiescence obligation, without restarting the old worker', async () => {
  const native = nativeInboxFixture();
  await nativeProducerSuccess();
  await parseNativeInboxDocumentPdf(f.root, 'inbox/a.pdf', f.bytes, native);
  const prior = inboxJobs()[0];
  f.jobs.clear();
  f.mode = 'local';
  const runtime = {
    manifest: { parserVersion: '4.2.3', modelRevision: 'old-model' },
    assertCurrent: vi.fn(),
    withEndpoint: vi.fn(async () => {
      throw new Error('controlled new worker not supplied');
    }),
  } as unknown as MineruPrivateRuntimeOwner;
  const config = { ...prior.original.config, mode: 'local' as const },
    original = {
      ...structuredClone(prior.original),
      config,
      recipe: documentParseRecipe(config, runtime),
    };
  const old = newDocumentParseJob(prior.sourceId, original);
  old.effect = 'upload-unknown';
  old.uploadAttempted = true;
  old.status = 'unknown';
  old.stages.execution = 'unknown';
  old.remote = {
    mode: 'local',
    baseUrl: 'http://127.0.0.1:8000',
    taskId: 'owned-old-task',
    fileId: 'owned-old-file',
    fileName: 'a.pdf',
    resultUrl: 'http://127.0.0.1:8000/v1/tasks/owned-old-task',
  };
  f.jobs.set(old.jobId, old);
  vi.mocked(captureDocumentParserRuntime).mockReturnValue(runtime);
  const immutable = structuredClone(old.original),
    raw = await retainFixture(old, false);
  f.fetch.mockClear();
  f.upload.mockClear();
  f.prepare.mockClear();
  const nextBytes = Buffer.from('%PDF changed current native bytes');
  writeFileSync(path.join(f.root, 'inbox/a.pdf'), nextBytes);
  f.localResume.mockResolvedValueOnce({
    state: 'execution-completed',
    remote: old.remote,
    zipUrl: 'http://127.0.0.1:8000/v1/files/owned-old-file/content',
    coverage: 'unknown',
    raw: {},
    files: [],
  });
  f.localFetch.mockResolvedValueOnce(raw);
  await parseNativeInboxDocumentPdf(f.root, 'inbox/a.pdf', nextBytes, {
    ...native,
    original: { ...native.original, toolTaskId: 99 },
  });
  const saved = f.jobs.get(old.jobId)!;
  expect(saved.original).toEqual(immutable);
  expect(saved).toMatchObject({
    status: 'stale',
    stages: { execution: 'done', fetch: 'done', persist: 'done' },
    archiveHash: expect.any(String),
    manifestHash: expect.any(String),
    actualRecipeHash: expect.any(String),
  });
  expect(f.localResume).toHaveBeenCalledExactlyOnceWith(old.remote, expect.any(Object));
  expect(f.localFetch).toHaveBeenCalledExactlyOnceWith(
    old.remote,
    'http://127.0.0.1:8000/v1/files/owned-old-file/content',
    256 * 1024 * 1024,
    expect.any(Object),
  );
  expect(f.fetch).not.toHaveBeenCalled();
  expect(f.upload).not.toHaveBeenCalled();
  expect(f.prepare).not.toHaveBeenCalled();
  expect(runtime.withEndpoint).toHaveBeenCalledOnce();
  const next = inboxJobs().find((job) => job.jobId !== old.jobId)!;
  expect(next).toMatchObject({ status: 'failed' });
  expect(next).not.toHaveProperty('effect');
  const retire = vi.fn(async () => 'released');
  await expect(withDocumentParseLocalQuiescence('http://127.0.0.1:8000', retire)).resolves.toBe(
    'released',
  );
  expect(retire).toHaveBeenCalledOnce();
});
