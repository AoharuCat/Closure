import { createHash } from 'node:crypto';
import { mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import JSZip from 'jszip';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { materialSchema } from '@closure/shared-contracts';
import type { DocumentParseJob, DocumentParseOriginal } from '@closure/media-research/research/documentParseJob';

const f = vi.hoisted(() => ({
  home: '',
  jobs: new Map<string, DocumentParseJob>(),
  onList: undefined as (() => void) | undefined,
  write: vi.fn(),
  revision: 'task4-retained-fixture',
}));
vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  return { ...actual, homedir: () => f.home, default: { ...actual, homedir: () => f.home } };
});
vi.mock('electron', () => ({
  app: { getPath: () => f.home, isPackaged: false },
  ipcMain: { handle: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => null,
}));
vi.mock('@closure/media-research/research/documentParseNativeStore', () => ({
  createDocumentParseNativeStore: () => ({
    list: async () => {
      f.onList?.();
      return [...f.jobs.values()].map((job) => structuredClone(job));
    },
    read: async (id: string) => structuredClone(f.jobs.get(id)),
    write: f.write,
  }),
}));
vi.mock('@closure/media-research/research/docParserConfigV2', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@closure/media-research/research/docParserConfigV2')>()),
  captureDocumentParserConfig: () => ({
    revision: f.revision,
    mode: 'online',
    local: { tier: 'advanced', ocrMode: 'auto' },
    online: {
      modelVersion: 'vlm',
      isOcr: true,
      enableFormula: true,
      enableTable: true,
      language: 'ch',
    },
  }),
  assertDocumentParserConfigCurrent: (config: { revision: string }) => {
    if (config.revision !== f.revision) throw new Error('fixture-parser-config-changed');
  },
}));

import { closeDb, getDb } from '@closure/storage-engine/db';
import { bindGlobalMaterialOwner, upsertMaterialRow } from '../main/db/materialIndexer';
import { materialIdFor } from '../main/ipc/toolHandlers/materialIngest';
import { observeSourceLive } from '../main/fs/sourceObserver';
import { readMaterialEvidence } from '../main/db/retrievalMaterialEvidence';
import { queryCraftHandler } from '../main/ipc/toolHandlers/closureCraftHandlers';
import { captureDocumentParserConfig } from '@closure/media-research/research/docParserConfigV2';
import { readDocumentParseSource } from '@closure/media-research/research/documentParseSource';
import { documentParseRecipe, newDocumentParseJob } from '@closure/media-research/research/documentParseJob';
import {
  decodeDocumentParseArchive,
  persistDocumentParseArchive,
  documentParseManifestHash,
} from '@closure/media-research/research/documentParseArtifacts';
import {
  registerDocumentParseNativeOwner,
  type DocumentParseNativeOwnerRegistration,
} from '../main/research/documentParseService';
import type { ToolHandlerContext } from '../main/ipc/toolHandlers/types';
import type { ClosurePiDurableRuntime } from '@closure/pi-runtime-host/runtime/piDurable/factory';
import type { GlobalMaterialOwnerRuntime } from '../main/runtime/piDurable/globalMaterialOwner';
import { boot, fixture } from './piDurable/globalMaterialOwnerFixture';

let owner: GlobalMaterialOwnerRuntime, registration: DocumentParseNativeOwnerRegistration;
let originalFile: string,
  derivedFile: string,
  materialId: string,
  craftId: string,
  job: DocumentParseJob;
const chunk = 'needle 作者校对后的桥边🔑。';
const body = `<!-- mat-chapter index=0 -->\n# 第一章\n\n${chunk}\n\n尾段。\n`;
const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');

beforeAll(async () => {
  const allocated = fixture();
  f.home = allocated.home;
  owner = await boot(allocated.roots);
  bindGlobalMaterialOwner(owner);
  const witness = owner.captureReadWitness();
  registration = registerDocumentParseNativeOwner({
    runtime: {} as ClosurePiDurableRuntime,
    namespace: owner.binding.scope,
    artifactRoot: path.join(f.home, 'retained-artifacts'),
    global: owner,
    assertCurrent: () => witness.assertCurrent(),
  });
});
afterAll(async () => {
  registration();
  closeDb();
  await owner.closeForMaintenance();
});
beforeEach(async () => {
  f.jobs.clear();
  f.onList = undefined;
  f.write.mockClear();
  f.revision = 'task4-retained-fixture';
  getDb().prepare('DELETE FROM closure_craft_entry').run();
  getDb().prepare('DELETE FROM closure_material').run();
  const relative = 'fixtures/source.pdf',
    root = owner.binding.canonicalMaterialsRoot;
  originalFile = path.join(root, relative);
  derivedFile = path.join(root, '.derived/fixtures/source.md');
  mkdirSync(path.dirname(originalFile), { recursive: true });
  mkdirSync(path.dirname(derivedFile), { recursive: true });
  writeFileSync(originalFile, Buffer.from('%PDF synthetic original\n\xff\0', 'binary'));
  writeFileSync(derivedFile, `\uFEFF${body.replace(/\n/g, '\r\n')}`);
  const original = readDocumentParseSource(originalFile, root);
  materialId = materialIdFor('global', relative, '');
  craftId = `mat:${materialId}.ch0#c0`;
  const charStart = body.indexOf(chunk),
    charEnd = charStart + chunk.length;
  const material = materialSchema.parse({
    materialId,
    scope: 'global',
    projectId: null,
    kind: 'prose',
    name: 'PDF fixture',
    format: 'pdf',
    contentHash: `sha256:${sha('initial parser text')}`,
    sourceByteHash: `sha256:${original.source.sha256}`,
    status: 'ready',
    provenance: {
      medium: 'other',
      tier: 'unspecified',
      sourcePath: relative,
      via: 'direct-read',
      extractor: 'builtin-text',
      ingestedAt: '2026-11-01T00:00:00.000Z',
      author: null,
      lang: null,
      originDate: null,
    },
    quality: {
      ok: true,
      scanned: false,
      nonUtf8: false,
      parseNotes: [],
      charCount: body.length,
      chapterDetection: { method: 'regex', confidence: 'low', matchedFormats: [] },
    },
    chapters: [],
    chunkSpans: [{ chapterIndex: 0, chunkIndex: 0, charStart, charEnd, paraStart: 1, paraEnd: 2 }],
  });
  upsertMaterialRow(material);
  const observed = observeSourceLive(root, {
    work: { namespace: 'global' },
    domain: 'material',
    sourceId: materialId,
  });
  if (!observed.ok || !observed.observation.ref.revision)
    throw new Error('fixture-source-observation-failed');
  const config = captureDocumentParserConfig();
  const originalJob: DocumentParseOriginal = {
    namespace: owner.binding.scope,
    sourceRef: { ...observed.observation.ref, revision: observed.observation.ref.revision },
    sourcePath: relative,
    sourceByteHash: material.sourceByteHash!,
    sourceInput: original.source,
    config,
    recipe: documentParseRecipe(config),
    capturedAt: 1,
    registeredMaterialHash: sha(JSON.stringify(material)),
    derivedBeforeHash: null,
  };
  job = newDocumentParseJob(materialId, originalJob);
  const zip = new JSZip();
  zip.file('markdown.md', 'initial parser text without manual corrections');
  zip.file(
    'middle_json.json',
    JSON.stringify({
      schema: 'docvortex.middle',
      schema_version: '2.0',
      is_full_document: true,
      pages: [{ page_idx: 0, blocks: [{ type: 'text', content: 'initial parser text' }] }],
      metadata: { producer: { version: '4.2.3' } },
    }),
  );
  const raw = await zip.generateAsync({ type: 'uint8array' });
  const decoded = await decodeDocumentParseArchive(raw, {
    jobId: job.jobId,
    sourceByteHash: originalJob.sourceByteHash,
    recipeHash: job.recipeHash,
  });
  persistDocumentParseArchive(path.join(f.home, 'retained-artifacts'), job.jobId, raw, decoded);
  job.status = 'completed';
  job.coverage = 'complete';
  job.archiveHash = decoded.artifact.archiveHash;
  job.manifestHash = documentParseManifestHash(decoded.artifact);
  job.stages = {
    execution: 'done',
    fetch: 'done',
    persist: 'done',
    import: 'done',
    index: 'done',
    notify: 'done',
  };
  f.jobs.set(job.jobId, job);
  getDb()
    .prepare(`INSERT INTO closure_craft_entry
    (craft_id,craft_type,source_kind,name,body_text,source_proof_json,content_hash) VALUES (?,'material','material_chunk','PDF fixture',?,?,?)`)
    .run(
      craftId,
      chunk,
      JSON.stringify({
        work: { namespace: 'global' },
        projectPath: root,
        refs: [observed.observation.ref],
        derived: [],
      }),
      sha(chunk),
    );
});

it('uses the actual retained reader and keeps parser provenance separate from corrected UTF-16 material anchors', async () => {
  const ctx: ToolHandlerContext = {
    projectDir: f.home,
    sessionId: 'retained-material',
    params: { query: 'needle' },
    abort: new AbortController().signal,
  };
  const result = await queryCraftHandler(ctx);
  expect(result.metadata?.count).toBe(1);
  expect(result.output).toContain(chunk);
  expect(result.output).not.toContain('initial parser text without manual corrections');
  expect(result.metadata?.sourceEvidence).toMatchObject({
    materialChunk: {
      status: 'current',
      hits: {
        [craftId]: {
          span: { charStart: body.indexOf(chunk), charEnd: body.indexOf(chunk) + chunk.length },
          extraction: {
            state: 'retained',
            provenance: {
              sourceId: materialId,
              sourceByteHash: job.original.sourceByteHash,
              coverage: 'complete',
              artifact: {
                jobId: job.jobId,
                manifestHash: job.manifestHash,
                archiveHash: job.archiveHash,
              },
            },
          },
        },
      },
    },
  });
  const evidence = result.metadata?.sourceEvidence as {
    materialChunk: { hits: Record<string, { extraction: { provenance: unknown } }> };
  };
  expect(evidence.materialChunk.hits[craftId].extraction.provenance).not.toHaveProperty(
    'requestedRecipe',
  );
  expect(result.output).not.toContain('reliableText');
  expect(f.write).not.toHaveBeenCalled();
  expect(() => ctx.assertSourceOccurrenceDelivery!()).not.toThrow();
  writeFileSync(originalFile, '%PDF replacement original');
  expect(() => ctx.assertSourceOccurrenceDelivery!()).toThrow('mineru-source-input-changed');
});

it.each(['partial', 'unknown', 'unextracted', 'mismatched', 'stale'] as const)(
  'preserves actual %s producer state without promoting current material evidence',
  async (state) => {
    if (state === 'unextracted') f.jobs.clear();
    else if (state === 'stale') {
      job.status = 'stale';
      job.reason = 'producer-stale';
    } else if (state === 'mismatched') job.original.config.revision = 'prior-configuration';
    else {
      job.coverage = state;
      job.reason = `producer-${state}`;
    }
    const read = await readMaterialEvidence(materialId, f.home, null, new AbortController().signal);
    expect(read.status).not.toBe('current');
    expect(read.extraction?.state).toBe(state);
    expect(read.body).toBeUndefined();
    expect(read.assertCurrent).toBeUndefined();
    expect(f.write).not.toHaveBeenCalled();
  },
);

it('preserves a retained artifact whose later publication suffix failed', async () => {
  job.status = 'failed';
  job.reason = 'notify-failed';
  job.stages.notify = 'failed';
  const read = await readMaterialEvidence(materialId, f.home, null, new AbortController().signal);
  expect(read).toMatchObject({
    status: 'current',
    extraction: {
      state: 'retained',
      provenance: { status: 'failed', reason: 'notify-failed', stages: { notify: 'failed' } },
    },
  });
});

it('rethrows exact cancellation after the real retained reader await and at final synchronous replay', async () => {
  const controller = new AbortController(),
    reason = new Error('exact-retained-read-cancel');
  f.onList = () => controller.abort(reason);
  await expect(readMaterialEvidence(materialId, f.home, null, controller.signal)).rejects.toBe(
    reason,
  );
  f.onList = undefined;
  const second = new AbortController(),
    read = await readMaterialEvidence(materialId, f.home, null, second.signal);
  expect(read.status).toBe('current');
  second.abort(reason);
  expect(() => read.assertCurrent!()).toThrow(reason);
  expect(f.write).not.toHaveBeenCalled();
});

it('reports an unreadable retained artifact through the actual producer unavailable state', async () => {
  writeFileSync(
    path.join(f.home, 'retained-artifacts', job.jobId, 'original.zip'),
    'corrupt archive',
  );
  const read = await readMaterialEvidence(materialId, f.home, null, new AbortController().signal);
  expect(read).toMatchObject({
    status: 'unavailable',
    reason: 'mineru-artifact-corrupt',
    extraction: { state: 'unavailable', reason: 'mineru-artifact-corrupt' },
  });
  expect(read.assertCurrent).toBeUndefined();
  expect(f.write).not.toHaveBeenCalled();
});

it('keeps a missing binary original distinct from an empty successful extraction', async () => {
  unlinkSync(originalFile);
  const read = await readMaterialEvidence(materialId, f.home, null, new AbortController().signal);
  expect(read).toMatchObject({
    status: 'unavailable',
    reason: 'material-original-read-unavailable',
    extraction: { state: 'unavailable' },
  });
  expect(read.body).toBeUndefined();
  expect(read.extraction?.reason).toContain('ENOENT');
  expect(f.write).not.toHaveBeenCalled();
});
