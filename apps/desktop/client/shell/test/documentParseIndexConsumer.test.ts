import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import { createModels } from '@earendil-works/pi-ai';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import type { DocumentParsePage, Material } from '@closure/shared-contracts';
import { closeDb, getDb } from '@closure/storage-engine/db';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import {
  assertDocumentParseIndexReadback,
  createDocumentParseIndexConsumer,
  hasDocumentParseIndexProof,
} from '../main/db/documentParseIndexConsumer';
import * as vectors from '../main/db/vectorIntegration';
import { type VectorBinding, type VectorPayload } from '@closure/storage-engine/db/vectorStore';
import { SqliteVecVectorStore } from '@closure/storage-engine/db/sqliteVecVectorStore';
import { createLocalResources } from '@closure/shell-core/core/localResources';
import { createRecipe, describeEmbeddingRecipe } from '@closure/pi-runtime-host/model/localEmbedding/recipe';
import {
  openClosurePiDurableRuntime,
  type ClosurePiDurableRuntime,
} from '@closure/pi-runtime-host/runtime/piDurable/factory';
import { createDocumentParseNativeStore } from '@closure/media-research/research/documentParseNativeStore';
import {
  captureDocumentParserConfig,
  prepareDocParserConfigWrite,
} from '@closure/media-research/research/docParserConfigV2';
import {
  executeDocumentParseJob,
  newDocumentParseJob,
  type DocumentParseExecutionContext,
  type DocumentParseOriginal,
} from '@closure/media-research/research/documentParseJob';
import {
  documentParseManifestHash,
  persistDocumentParseArchive,
  type DocumentParseArtifact,
} from '@closure/media-research/research/documentParseArtifacts';
import { readDocumentParseSource } from '@closure/media-research/research/documentParseSource';
import { observeSourceLive, resolveProjectWorkIdentity } from '../main/fs/sourceObserver';
import {
  bindGlobalMaterialOwner,
  deleteMaterialRows,
  getMaterialRow,
  reindexMaterial,
  resolveMaterialLane,
  upsertMaterialRow,
  withMaterialResourceAdmission,
} from '../main/db/materialIndexer';
import { derivedRelPathFor, ingestMaterial } from '../main/ipc/toolHandlers/materialIngest';
import { readGlobalMaterialPublication } from '../main/runtime/piDurable/globalMaterialPublication';
import { boot, mainFrame } from './piDurable/globalMaterialOwnerFixture';
import { resolveRegistryStateRoot } from '@closure/storage-engine/db/registryStateRoot';
import type { GlobalMaterialOwnerRuntime } from '../main/runtime/piDurable/globalMaterialOwner';
import { rmBestEffort } from './rmBestEffort';

const fixture = vi.hoisted(() => ({ home: '' }));
vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  return {
    ...actual,
    homedir: () => fixture.home,
    default: { ...actual, homedir: () => fixture.home },
  };
});
vi.mock('electron', () => import('./vectorIntegration.electron'));

let runtime: ClosurePiDurableRuntime;
let globalOwner: GlobalMaterialOwnerRuntime | undefined;
let alive: boolean;
let calls: number;
let duringEmbed: (() => Promise<void> | void) | undefined;
let failAt: number | undefined;
let readPort: ReturnType<typeof createDocumentParseIndexConsumer>['read'] | undefined;
const sha = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');
const suppliedPages = (): DocumentParsePage[] => [
  {
    pageIndex: 0,
    displayPage: 1,
    widthPt: 600,
    heightPt: 800,
    blocks: [
      {
        id: 'original-α',
        kind: 'text',
        pageIndex: 0,
        text: '繁體中文 OCR 原文与独立段落',
        bbox: [0.1, 0.2, 0.8, 0.5],
        coordinateSpace: 'normalized',
        sourceBlockIndex: 37,
        confidence: 0.91,
      },
      { id: 'optional-absent', kind: 'text', text: '另一段真实文本' },
    ],
  },
  { pageIndex: 1, displayPage: 2, blocks: [] },
];
function owner(): vectors.VectorIntegrationOwner {
  const recipe = createRecipe({
    mode: 'local',
    selectionRevision: 'controlled-p4',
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
  return {
    directory: path.join(fixture.home, 'lance'),
    selectionRevision: 'controlled-p4',
    resources: createLocalResources(),
    assertCurrent() {
      if (!alive) throw new Error('fixture-owner-retired');
    },
    async unload() {},
    documentParseIndexRead: (locator) => {
      if (!readPort) throw new Error('fixture-read-port-unbound');
      return readPort(locator);
    },
    provider: {
      descriptor: describeEmbeddingRecipe(recipe),
      async embed(context, inputs) {
        calls++;
        await duringEmbed?.();
        if (calls === failAt) throw new Error('controlled-provider-partial-failure');
        return {
          projectId: context.projectId,
          requestId: context.requestId,
          indexGeneration: context.indexGeneration,
          selectionRevision: context.selectionRevision,
          recipe,
          vectors: inputs.map((input) => {
            if (input.kind !== 'document' && input.kind !== 'query')
              throw new Error('controlled-text-only');
            const bytes = createHash('sha256').update(input.text).digest();
            return Array.from({ length: 128 }, (_, i) => (bytes[i % 32]! + 1) / 256);
          }),
        };
      },
    },
  };
}
beforeEach(async () => {
  fixture.home = mkdtempSync(
    path.join(process.env.DOCUMENT_PARSE_INDEX_EVIDENCE ?? tmpdir(), 'parse-index-'),
  );
  alive = true;
  calls = 0;
  duringEmbed = undefined;
  failAt = undefined;
  readPort = undefined;
  runtime = await openClosurePiDurableRuntime({
    dbPath: path.join(fixture.home, 'native.sqlite'),
    openMode: 'create',
    ownerId: 'controlled-document-parse-index',
    actor: 'controlled-document-parse-index',
    models: createModels(),
  });
  getDb();
  vectors.initVectorProjection(getDb());
});
afterEach(async () => {
  alive = true;
  duringEmbed = undefined;
  await vectors.closeVectorIntegration();
  await runtime.close();
  if (globalOwner) {
    await globalOwner.closeForMaintenance();
    globalOwner = undefined;
  }
  closeDb();
  rmBestEffort(fixture.home);
});

async function seed(
  pages = suppliedPages(),
  global = false,
  completePublication = true,
  metadata: Partial<Pick<DocumentParseArtifact, 'format' | 'actualBackend'>> = {},
) {
  const projectPath = path.join(fixture.home, 'project');
  mkdirSync(projectPath, { recursive: true });
  saveProject(projectPath, createEmptyProjectDocument('P4 controlled parser source'));
  const registered = ensureProject({
    name: 'P4 source',
    type: 'novel',
    path: projectPath,
    localFingerprint: projectPath,
  });
  const identity = resolveProjectWorkIdentity(projectPath);
  if (!identity.ok) throw new Error('fixture-project-identity');
  const materialsRoot = global
    ? resolveMaterialLane({ scope: 'global' })!.materialsRoot
    : path.join(projectPath, 'materials');
  mkdirSync(materialsRoot, { recursive: true });
  if (global) {
    globalOwner = await boot({
      registryStateRoot: resolveRegistryStateRoot(),
      materialsRoot,
    });
    bindGlobalMaterialOwner(globalOwner);
  }
  const namespace: DocumentParseOriginal['namespace'] = global
    ? globalOwner!.binding.scope
    : {
        kind: 'project',
        projectPath,
        workId: identity.identity.workId,
        registryId: registered.projectId,
      };
  const raw = Buffer.from([37, 80, 68, 70, 45, 255, 0, 128, 10]);
  const sourcePath = path.join(materialsRoot, 'source.pdf');
  writeFileSync(sourcePath, raw);
  const sourceByteHash = 'sha256:' + sha(raw);
  let before:
    | {
        material: Material;
        publication: ReturnType<typeof readGlobalMaterialPublication>;
        ref: DocumentParseOriginal['sourceRef'];
      }
    | undefined;
  if (globalOwner) {
    const initial = await ingestMaterial(
      { scope: 'global', projectId: null, materialsRoot },
      'source.pdf',
      {
        parse: async () => ({
          ok: true,
          kind: 'pdf',
          via: 'endpoint-mineru',
          content: '实际登记的前一次解析正文。',
          sourceByteHash,
          notes: [],
        }),
      },
    );
    if (!initial.ok) throw new Error('fixture-before-import');
    upsertMaterialRow(initial.material);
    const observed = observeSourceLive(materialsRoot, {
      work: { namespace: 'global' },
      domain: 'material',
      sourceId: initial.material.materialId,
    });
    if (!observed.ok || typeof observed.observation.ref.revision !== 'string')
      throw new Error('fixture-before-source');
    before = {
      material: getMaterialRow(initial.material.materialId)!,
      publication: readGlobalMaterialPublication(
        initial.material.materialId,
        path.join(materialsRoot, derivedRelPathFor('source.pdf')),
        materialsRoot,
      ),
      ref: { ...observed.observation.ref, revision: observed.observation.ref.revision },
    };
  }
  let staged: { file: string; text: string } | undefined;
  const result = await ingestMaterial(
    {
      scope: global ? 'global' : 'project',
      projectId: global ? null : registered.projectId,
      materialsRoot,
    },
    'source.pdf',
    {
      parse: async () => ({
        ok: true,
        kind: 'pdf',
        via: 'endpoint-mineru',
        content: '派生 Markdown 基面与 OCR 块不共享 UTF16 位置。',
        sourceByteHash,
        notes: [],
      }),
      ...(before
        ? {
            getRegisteredContentHash: () => before!.material.contentHash,
            previousParserExtraction: { sourceByteHash, contentHash: before.material.contentHash },
            stageDerivedWrite: (file: string, text: string) => {
              staged = { file, text };
            },
          }
        : {}),
    },
  );
  if (!result.ok) throw new Error('fixture-material-import');
  const material = result.material;
  const derivedPath = path.join(materialsRoot, derivedRelPathFor('source.pdf'));
  const derivedText = staged?.text ?? readFileSync(derivedPath, 'utf8');
  const guard = () => {
    if (!alive) throw new Error('fixture-owner-retired');
  };
  const capture = globalOwner?.captureAuthorizationForMainFrame(mainFrame().event);
  if (globalOwner) {
    const owner = globalOwner;
    const original = owner.captureParserOriginal({
      sourcePath: 'source.pdf',
      registeredMaterialRevision: material.contentHash,
      rawSourceWitness: sourceByteHash,
      derivedContentProof: 'sha256:' + sha(derivedText),
      publication: { version: 1, before: before!.publication, after: { material, derivedText } },
    });
    await owner.runParserIntake(capture, async () => {
      await owner.parserSourceAdmission(capture!, original, guard);
      if (staged) writeFileSync(staged.file, staged.text);
      upsertMaterialRow(material);
      if (completePublication)
        await owner.completeParserPublication(
          original,
          readGlobalMaterialPublication(material.materialId, derivedPath, materialsRoot),
          guard,
        );
    });
  } else upsertMaterialRow(material);
  const observation = observeSourceLive(global ? materialsRoot : projectPath, {
    work: global ? { namespace: 'global' } : identity.identity,
    domain: 'material',
    sourceId: material.materialId,
  });
  if (!observation.ok || typeof observation.observation.ref.revision !== 'string')
    throw new Error('fixture-material-observation');
  // Actual pre-import revision differs from the post-import material observation.
  const sourceRef = before?.ref ?? {
    ...observation.observation.ref,
    revision: 'sha256:' + 'b'.repeat(64),
  };
  const config = captureDocumentParserConfig();
  const job = newDocumentParseJob<DocumentParseOriginal>(material.materialId, {
    namespace,
    sourceRef,
    sourcePath: 'source.pdf',
    sourceByteHash,
    config,
    recipe: {
      mode: config.mode,
      parser: 'mineru',
      parserVersion: '4.2.3',
      modelRevision: 'controlled-existing-artifact',
      options: config.local,
      schema: 'closure.mineru-artifacts.v1',
      pageScope: 'all',
    },
    capturedAt: Date.now(),
    sourceInput: readDocumentParseSource(sourcePath, materialsRoot).source,
    derivedBeforeHash: before?.publication.derived.source.sha256 ?? null,
    registeredMaterialHash: sha(JSON.stringify(before?.material ?? material)),
    expectedPages: pages.length,
  });
  const zip = new JSZip();
  zip.file('markdown.md', derivedText);
  const archive = await zip.generateAsync({ type: 'uint8array' });
  const artifact: DocumentParseArtifact = {
    schema: 'closure.mineru-artifacts.v1',
    jobId: job.jobId,
    sourceByteHash,
    recipeHash: job.recipeHash,
    archiveHash: sha(archive),
    markdown: derivedText,
    parserVersion: '4.2.3',
    actualTier: config.local.tier,
    coverage: 'complete',
    pages,
    files: [],
    ...metadata,
  };
  Object.assign(job, {
    status: 'running',
    stages: {
      execution: 'done',
      fetch: 'done',
      persist: 'done',
      import: 'done',
      index: 'running',
      notify: 'pending',
    },
    coverage: 'complete',
    archiveHash: artifact.archiveHash,
    manifestHash: documentParseManifestHash(artifact),
    publicationIntent: { derivedSha256: sha(derivedText), contentHash: material.contentHash },
  });
  const artifactRoot = path.join(fixture.home, 'artifacts');
  persistDocumentParseArchive(artifactRoot, job.jobId, archive, { artifact, members: new Map() });
  const store = createDocumentParseNativeStore(runtime, JSON.stringify(namespace), guard);
  await store.write(job, undefined, guard);
  const consumer = createDocumentParseIndexConsumer({
    namespace,
    runtime,
    store,
    artifactRoot,
    assertOwnerCurrent: guard,
    assertSourceCurrent: guard,
    ...(globalOwner ? { globalOwner } : {}),
  });
  readPort = consumer.read;
  const run = () =>
    globalOwner
      ? globalOwner.runParserIntake(capture, () => consumer.indexArtifact(job, artifact))
      : consumer.indexArtifact(job, artifact);
  return {
    job,
    artifact,
    consumer,
    run,
    store,
    projectPath,
    material,
    sourcePath,
    derivedPath,
    namespace,
    artifactRoot,
    archive,
    guard,
    capture,
    derivedText,
    before,
  };
}
function entries(lane: 'entry' | 'craft' = 'entry') {
  return getDb()
    .prepare(`SELECT *,${lane === 'entry' ? 'entry_id' : 'craft_id'} AS id FROM closure_${lane === 'entry' ? 'entry' : 'craft_entry'}
    WHERE source_kind='document_parse' ORDER BY body_text`)
    .all() as Array<{
    id: string;
    body_text: string;
    source_proof_json: string;
    content_hash: string | null;
    char_start?: number | null;
    char_end?: number | null;
    chapter_index?: number | null;
  }>;
}
function payloads() {
  return getDb()
    .prepare(
      'SELECT * FROM closure_vector_payload WHERE retired=0 AND owner_hash IS NOT NULL ORDER BY entry_id',
    )
    .all() as Array<{
    payload_key: string;
    binding_json: string;
    payload_json: string;
    source_json: string;
  }>;
}

async function successor(
  f: Awaited<ReturnType<typeof seed>>,
  pages: DocumentParsePage[],
  namespace = f.namespace,
) {
  f.job.version++;
  f.job.status = 'completed';
  f.job.stages.index = 'done';
  f.job.stages.notify = 'done';
  await f.store.write(f.job, f.job.version - 1, f.guard);
  const material = getMaterialRow(f.material.materialId)!;
  const root =
    namespace.kind === 'project'
      ? namespace.projectPath
      : resolveMaterialLane({ scope: 'global' })!.materialsRoot;
  const work =
    namespace.kind === 'project'
      ? {
          namespace: 'project' as const,
          workId: namespace.workId,
          registryId: namespace.registryId,
        }
      : { namespace: 'global' as const };
  const observed = observeSourceLive(root, {
    work,
    domain: 'material',
    sourceId: material.materialId,
  });
  if (!observed.ok || typeof observed.observation.ref.revision !== 'string')
    throw new Error('fixture-successor-source');
  const publicationBefore = readGlobalMaterialPublication(
    material.materialId,
    f.derivedPath,
    path.dirname(f.sourcePath),
  );
  if (globalOwner) {
    const original = globalOwner.captureParserOriginal({
      sourcePath: f.job.original.sourcePath,
      registeredMaterialRevision: material.contentHash,
      rawSourceWitness: f.job.original.sourceByteHash,
      derivedContentProof: 'sha256:' + sha(f.derivedText),
      publication: {
        version: 1,
        before: publicationBefore,
        after: { material, derivedText: f.derivedText },
      },
    });
    const owner = globalOwner;
    await owner.runParserIntake(f.capture, async () => {
      await owner.parserSourceAdmission(f.capture!, original, f.guard);
      await owner.completeParserPublication(
        original,
        readGlobalMaterialPublication(material.materialId, f.derivedPath, root),
        f.guard,
      );
    });
  }
  const job = newDocumentParseJob<DocumentParseOriginal>(material.materialId, {
    ...f.job.original,
    namespace,
    sourceRef: { ...observed.observation.ref, revision: observed.observation.ref.revision },
    registeredMaterialHash: sha(JSON.stringify(material)),
    derivedBeforeHash: publicationBefore.derived.source.sha256,
    recipe: { ...f.job.original.recipe, modelRevision: 'controlled-successor-recipe' },
    expectedPages: pages.length,
  });
  const artifact: DocumentParseArtifact = {
    ...f.artifact,
    jobId: job.jobId,
    recipeHash: job.recipeHash,
    pages,
  };
  Object.assign(job, {
    status: 'running',
    coverage: 'complete',
    stages: {
      execution: 'done',
      fetch: 'done',
      persist: 'done',
      import: 'done',
      index: 'running',
      notify: 'pending',
    },
    archiveHash: artifact.archiveHash,
    manifestHash: documentParseManifestHash(artifact),
    publicationIntent: { derivedSha256: sha(f.derivedText), contentHash: material.contentHash },
  });
  persistDocumentParseArchive(f.artifactRoot, job.jobId, f.archive, {
    artifact,
    members: new Map(),
  });
  const store = createDocumentParseNativeStore(runtime, JSON.stringify(namespace), f.guard);
  await store.write(job, undefined, f.guard);
  const consumer = createDocumentParseIndexConsumer({
    namespace,
    runtime,
    store,
    artifactRoot: f.artifactRoot,
    assertOwnerCurrent: f.guard,
    assertSourceCurrent: f.guard,
    ...(globalOwner ? { globalOwner } : {}),
  });
  readPort = consumer.read;
  const run = () =>
    globalOwner
      ? globalOwner.runParserIntake(f.capture, () => consumer.indexArtifact(job, artifact))
      : consumer.indexArtifact(job, artifact);
  return { ...f, material, namespace, job, artifact, store, consumer, run, publicationBefore };
}

async function linkGlobalPublication(f: Awaited<ReturnType<typeof seed>>, requestId: string) {
  if (!f.job.publicationIntent) throw new Error('fixture-publication-intent');
  f.job.publicationIntent = { ...f.job.publicationIntent, globalPublicationRequestId: requestId };
  f.job.version++;
  await f.store.write(f.job, f.job.version - 1, f.guard);
}

async function repeatGlobalPublication(f: Awaited<ReturnType<typeof seed>>) {
  const parserOwner = globalOwner!,
    material = getMaterialRow(f.material.materialId)!;
  const root = resolveMaterialLane({ scope: 'global' })!.materialsRoot;
  const original = parserOwner.captureParserOriginal({
    sourcePath: f.job.original.sourcePath,
    registeredMaterialRevision: material.contentHash,
    rawSourceWitness: f.job.original.sourceByteHash,
    derivedContentProof: 'sha256:' + sha(f.derivedText),
    publication: {
      version: 1,
      before: readGlobalMaterialPublication(material.materialId, f.derivedPath, root),
      after: { material, derivedText: f.derivedText },
    },
  });
  await parserOwner.runParserIntake(f.capture, async () => {
    await parserOwner.parserSourceAdmission(f.capture!, original, f.guard);
    await parserOwner.completeParserPublication(
      original,
      readGlobalMaterialPublication(material.materialId, f.derivedPath, root),
      f.guard,
    );
  });
  return original;
}

it('provided actual publication request ID selects the exact original and completion among identical preimages and persists a qualified proof', async () => {
  const f = await seed(suppliedPages(), true);
  vectors.installVectorIntegration(owner());
  const next = await successor(f, suppliedPages());
  const original = await repeatGlobalPublication(next),
    requestId = original.locator.requestId;
  const originals = globalOwner!.readRetainedParserOriginals(next.job.original.sourcePath);
  expect(
    originals.filter(
      (row) =>
        row.publication!.before.registryRowJson === original.publication!.before.registryRowJson &&
        row.publication!.before.derived.source.sha256 ===
          original.publication!.before.derived.source.sha256,
    ),
  ).toHaveLength(2);
  expect(globalOwner!.readParserPublicationCompletion(original)?.originalRequestId).toBe(requestId);
  await linkGlobalPublication(next, requestId);
  expect(
    (await next.store.read(next.job.jobId))?.publicationIntent?.globalPublicationRequestId,
  ).toBe(requestId);
  const locator = { namespace: next.namespace, sourceId: next.job.sourceId, jobId: next.job.jobId };
  (await next.consumer.read(locator)).assertCurrent();
  // Exercise the real persisted lexical proof decoder without claiming numeric
  // admission or running the separately owned physical resource integration.
  await expect(next.run()).rejects.toThrow('qualified-native-embedding-plan-unreleased');
  const rows = entries('craft');
  expect(rows).toHaveLength(3);
  for (const row of rows) {
    const proof = JSON.parse(row.source_proof_json).documentParse;
    expect(proof.publicationIntent.globalPublicationRequestId).toBe(requestId);
    expect(hasDocumentParseIndexProof(proof)).toBe(true);
    const legacy = structuredClone(proof);
    delete legacy.publicationIntent.globalPublicationRequestId;
    expect(hasDocumentParseIndexProof(legacy)).toBe(true);
    for (const invalid of ['', null, 17])
      expect(
        hasDocumentParseIndexProof({
          ...proof,
          publicationIntent: { ...proof.publicationIntent, globalPublicationRequestId: invalid },
        }),
      ).toBe(false);
    const project = resolveProjectWorkIdentity(f.projectPath);
    if (!project.ok) throw new Error('fixture-project-identity');
    expect(
      hasDocumentParseIndexProof({
        ...proof,
        namespace: {
          kind: 'project',
          projectPath: f.projectPath,
          workId: project.identity.workId,
          registryId: project.identity.registryId,
        },
      }),
    ).toBe(false);
  }
  expect(
    await vectors.qualifyWriterEntries(
      'craft',
      rows.map((row) => row.id),
    ),
  ).toHaveLength(3);
  expect(calls).toBe(0);
});

it('provided wrong or unknown publication request ID never falls back to another complete matching publication', async () => {
  const f = await seed(suppliedPages(), true),
    parserOwner = globalOwner!;
  const previous = parserOwner.readRetainedParserOriginals(f.job.original.sourcePath)[0]!;
  const next = await successor(f, suppliedPages());
  const current = parserOwner
    .readRetainedParserOriginals(f.job.original.sourcePath)
    .find((row) => row.locator.requestId !== previous.locator.requestId)!;
  const locator = { namespace: next.namespace, sourceId: next.job.sourceId, jobId: next.job.jobId };
  (await next.consumer.read(locator)).assertCurrent();
  expect(parserOwner.readParserPublicationCompletion(previous)).toBeDefined();
  expect(parserOwner.readParserPublicationCompletion(current)).toBeDefined();
  for (const wrong of [previous.locator.requestId, 'not-a-retained-publication-request']) {
    await linkGlobalPublication(next, wrong);
    await expect(next.consumer.read(locator)).rejects.toThrow(
      'mineru-index-global-publication-request-mismatch',
    );
  }
  await linkGlobalPublication(next, current.locator.requestId);
  (await next.consumer.read(locator)).assertCurrent();
  expect(entries('craft')).toEqual([]);
});

it('provided publication request ID refuses another actual originals completion or missing completion without fallback', async () => {
  const f = await seed(suppliedPages(), true),
    parserOwner = globalOwner!;
  const previous = parserOwner.readRetainedParserOriginals(f.job.original.sourcePath)[0]!;
  const previousCompletion = parserOwner.readParserPublicationCompletion(previous);
  if (!previousCompletion) throw new Error('fixture-completion');
  const next = await successor(f, suppliedPages());
  const current = parserOwner
    .readRetainedParserOriginals(f.job.original.sourcePath)
    .find((row) => row.locator.requestId !== previous.locator.requestId)!;
  await linkGlobalPublication(next, current.locator.requestId);
  const locator = { namespace: next.namespace, sourceId: next.job.sourceId, jobId: next.job.jobId };
  (await next.consumer.read(locator)).assertCurrent();
  // Inject another real retained receipt at the owner result boundary. No
  // receipt/source authority is created and no Task2 document is edited.
  const completion = vi
    .spyOn(parserOwner, 'readParserPublicationCompletion')
    .mockReturnValue(previousCompletion);
  try {
    await expect(next.consumer.read(locator)).rejects.toThrow(
      'mineru-index-global-publication-request-mismatch',
    );
    completion.mockReturnValue(undefined);
    await expect(next.consumer.read(locator)).rejects.toThrow(
      'mineru-index-global-publication-incomplete',
    );
  } finally {
    completion.mockRestore();
  }
  (await next.consumer.read(locator)).assertCurrent();
  expect(entries('craft')).toEqual([]);
});

it('a real project namespace successor indexes independently while preserving the old namespace rows', async () => {
  const f = await seed();
  vectors.installVectorIntegration(owner());
  await f.run();
  const previous = entries().map((row) => row.id);
  const document = createEmptyProjectDocument('Actual successor work');
  saveProject(f.projectPath, document);
  if (f.namespace.kind !== 'project') throw new Error('fixture-project');
  const work = resolveProjectWorkIdentity(f.projectPath);
  if (!work.ok) throw new Error('fixture-successor-work');
  const next = await successor(f, suppliedPages(), {
    ...f.namespace,
    workId: work.identity.workId,
  });
  await next.run();
  expect(entries()).toHaveLength(6);
  expect(previous.every((id) => entries().some((row) => row.id === id))).toBe(true);
  const current = await vectors.qualifyWriterEntries(
    'entry',
    entries().map((row) => row.id),
  );
  expect(current).toHaveLength(3);
  expect(current.every((id) => !previous.includes(id))).toBe(true);
});

it('a retained successor replaces changed removed and new blocks with current SQL FTS and retired native payloads', async () => {
  const f = await seed();
  vectors.installVectorIntegration(owner());
  await f.run();
  const previous = payloads();
  const surviving = previous.find(
    (row) => JSON.parse(row.payload_json).provenance.blockId === 'original-α',
  )!;
  const pages = suppliedPages();
  pages[0]!.blocks = [
    { ...pages[0]!.blocks[0]!, text: '新任务修改后的原始块', confidence: 0.73 },
    { id: 'new-original', kind: 'text', text: '新增原始块文本' },
  ];
  const next = await successor(f, pages);
  await next.run();
  expect(entries()).toHaveLength(3);
  expect(payloads()).toHaveLength(2);
  expect(
    payloads().some(
      (row) => JSON.parse(row.payload_json).entryId === JSON.parse(surviving.payload_json).entryId,
    ),
  ).toBe(true);
  expect(
    payloads().every((row) => JSON.parse(row.payload_json).provenance.jobId === next.job.jobId),
  ).toBe(true);
  expect(
    getDb()
      .prepare("SELECT count(*) AS n FROM entry_fts WHERE entry_fts MATCH '另一段真实文本'")
      .get(),
  ).toEqual({ n: 0 });
  expect(
    getDb()
      .prepare("SELECT count(*) AS n FROM entry_fts WHERE entry_fts MATCH '新任务修改后的原始块'")
      .get(),
  ).toEqual({ n: 1 });
  for (const row of previous)
    expect(
      getDb()
        .prepare('SELECT retired FROM closure_vector_payload WHERE payload_key=?')
        .get(row.payload_key),
    ).toEqual({ retired: 1 });
  await vectors.reconcileVectorPayloads();
  for (const row of previous) {
    const store = await SqliteVecVectorStore.open(
      path.join(fixture.home, 'lance'),
      JSON.parse(row.binding_json) as VectorBinding,
      'open',
    );
    try {
      expect((await store.get([row.payload_key])).size).toBe(0);
    } finally {
      store.close();
    }
  }
  expect(
    await vectors.qualifyWriterEntries(
      'entry',
      entries().map((row) => row.id),
    ),
  ).toHaveLength(3);
});

it('repeated actual same-output global publications bind to the job registered and derived preimages', async () => {
  const f = await seed(suppliedPages(), true);
  vectors.installVectorIntegration(owner());
  await expect(f.run()).rejects.toThrow('qualified-native-embedding-plan-unreleased');
  const next = await successor(f, suppliedPages());
  const originals = globalOwner!.readRetainedParserOriginals(f.job.original.sourcePath);
  expect(originals).toHaveLength(2);
  expect(originals[0]!.publication!.after.derivedText).toBe(
    originals[1]!.publication!.after.derivedText,
  );
  expect(originals[0]!.publication!.before.registryRowJson).not.toBe(
    originals[1]!.publication!.before.registryRowJson,
  );
  const read = await next.consumer.read({
    namespace: next.namespace,
    sourceId: next.job.sourceId,
    jobId: next.job.jobId,
  });
  read.assertCurrent();
  await expect(next.run()).rejects.toThrow('qualified-native-embedding-plan-unreleased');
  expect(entries('craft')).toHaveLength(3);
  expect(
    entries('craft').every(
      (row) => JSON.parse(row.source_proof_json).documentParse.jobId === next.job.jobId,
    ),
  ).toBe(true);
});

it('parsed numeric and lexical proofs cannot fall back to ordinary current material references and numeric retry repairs corruption', async () => {
  const f = await seed();
  vectors.installVectorIntegration(owner());
  await f.run();
  const row = payloads()[0]!;
  const id = (JSON.parse(row.payload_json) as VectorPayload).entryId;
  const original = JSON.parse(row.source_json);
  const stripped = { ...original };
  delete stripped.documentParse;
  for (const damaged of [
    stripped,
    { ...original, documentParse: {} },
    { ...original, documentParse: null },
    null,
  ]) {
    getDb()
      .prepare('UPDATE closure_vector_payload SET source_json=? WHERE payload_key=?')
      .run(JSON.stringify(damaged), row.payload_key);
    expect(
      await vectors.hasCurrentVectorProjection('entry', id, vectors.VECTOR_POLICIES.documentParse),
    ).toBe(false);
    expect(
      await vectors.searchWriterVectors('中文', 'entry', [id], 2, {
        projectId: f.material.projectId!,
      }),
    ).toEqual([]);
  }
  await f.run();
  expect(
    await vectors.hasCurrentVectorProjection('entry', id, vectors.VECTOR_POLICIES.documentParse),
  ).toBe(true);
  const saved = getDb()
    .prepare('SELECT source_proof_json FROM closure_entry WHERE entry_id=?')
    .get(id) as { source_proof_json: string };
  for (const damaged of [
    stripped,
    { ...original, documentParse: {} },
    { ...original, documentParse: null },
    null,
  ]) {
    getDb()
      .prepare('UPDATE closure_entry SET source_proof_json=? WHERE entry_id=?')
      .run(JSON.stringify(damaged), id);
    expect(await vectors.qualifyWriterEntries('entry', [id])).toEqual([]);
    expect(
      await vectors.hasCurrentVectorProjection('entry', id, vectors.VECTOR_POLICIES.documentParse),
    ).toBe(false);
    expect(
      await vectors.searchWriterVectors('中文', 'entry', [id], 2, {
        projectId: f.material.projectId!,
      }),
    ).toEqual([]);
  }
  getDb()
    .prepare('UPDATE closure_entry SET source_proof_json=? WHERE entry_id=?')
    .run(saved.source_proof_json, id);
  expect(await vectors.qualifyWriterEntries('entry', [id])).toEqual([id]);
  const abort = new AbortController(),
    reason = new Error('exact-parsed-abort');
  abort.abort(reason);
  await expect(vectors.qualifyWriterEntries('entry', [id], abort.signal)).rejects.toBe(reason);
  await expect(
    vectors.searchWriterVectors('中文', 'entry', [id], 2, {
      projectId: f.material.projectId!,
      signal: abort.signal,
    }),
  ).rejects.toBe(reason);
});

it('indistinguishable actual global publication preimages stay ambiguous instead of selecting any completed receipt', async () => {
  const f = await seed(suppliedPages(), true);
  vectors.installVectorIntegration(owner());
  const next = await successor(f, suppliedPages());
  const parserOwner = globalOwner!,
    material = getMaterialRow(f.material.materialId)!;
  const root = resolveMaterialLane({ scope: 'global' })!.materialsRoot;
  const original = parserOwner.captureParserOriginal({
    sourcePath: f.job.original.sourcePath,
    registeredMaterialRevision: material.contentHash,
    rawSourceWitness: f.job.original.sourceByteHash,
    derivedContentProof: 'sha256:' + sha(f.derivedText),
    publication: {
      version: 1,
      before: readGlobalMaterialPublication(material.materialId, f.derivedPath, root),
      after: { material, derivedText: f.derivedText },
    },
  });
  await parserOwner.runParserIntake(f.capture, async () => {
    await parserOwner.parserSourceAdmission(f.capture!, original, f.guard);
    await parserOwner.completeParserPublication(
      original,
      readGlobalMaterialPublication(material.materialId, f.derivedPath, root),
      f.guard,
    );
  });
  await expect(
    next.consumer.read({
      namespace: next.namespace,
      sourceId: next.job.sourceId,
      jobId: next.job.jobId,
    }),
  ).rejects.toThrow('mineru-index-global-publication-identity-ambiguous');
  expect(entries('craft')).toEqual([]);
});

it('global lexical qualification requires the native document proof even when material references remain current', async () => {
  const f = await seed(suppliedPages(), true);
  vectors.installVectorIntegration(owner());
  await expect(f.run()).rejects.toThrow('qualified-native-embedding-plan-unreleased');
  const rows = entries('craft');
  for (const row of rows) {
    const source = JSON.parse(row.source_proof_json);
    delete source.documentParse;
    getDb()
      .prepare('UPDATE closure_craft_entry SET source_proof_json=? WHERE craft_id=?')
      .run(JSON.stringify(source), row.id);
  }
  expect(
    await vectors.qualifyWriterEntries(
      'craft',
      rows.map((row) => row.id),
    ),
  ).toEqual([]);
  for (const row of rows)
    getDb()
      .prepare('UPDATE closure_craft_entry SET source_proof_json=? WHERE craft_id=?')
      .run(row.source_proof_json, row.id);
  expect(
    await vectors.qualifyWriterEntries(
      'craft',
      rows.map((row) => row.id),
    ),
  ).toHaveLength(3);
});

it('complete nonlegacy online artifacts require the actual backend and preserve parse completion on index-only failure', async () => {
  const config = captureDocumentParserConfig();
  const pending = prepareDocParserConfigWrite({
    v2: {
      version: 2,
      expectedRevision: config.revision,
      mode: 'online',
      local: config.local,
      online: config.online,
    },
  });
  try {
    pending.commit();
  } finally {
    pending.release();
  }
  vectors.installVectorIntegration(owner());
  for (const backend of [undefined, 'pipeline', 'vlm'] as const) {
    const f = await seed(suppliedPages(), false, true, {
      format: 'docvortex-middle',
      ...(backend ? { actualBackend: backend } : {}),
    });
    const unavailable = vi.fn(() => {
      throw new Error('unexpected-online-parse-upload');
    });
    const context: DocumentParseExecutionContext = {
      store: f.store,
      artifactRoot: f.artifactRoot,
      assertOwnerCurrent: f.guard,
      assertSourceCurrent: f.guard,
      readSource: unavailable,
      importArtifact: unavailable,
      indexArtifact: f.consumer.indexArtifact,
      notify: async () => {},
      reconcile: async () => 'not-done',
      admit: (work) =>
        withMaterialResourceAdmission({ scope: 'project', projectDir: f.projectPath }, work),
      protocol: { transport: unavailable },
    };
    const result = await executeDocumentParseJob(f.job, context);
    expect(result.coverage).toBe('complete');
    expect(result.stages).toMatchObject({
      execution: 'done',
      fetch: 'done',
      persist: 'done',
      import: 'done',
    });
    expect(unavailable).not.toHaveBeenCalled();
    if (backend === 'vlm') expect(result.stages.index).toBe('done');
    else {
      expect(result.stages.index).toBe('failed');
      expect(result.reason).toBe('mineru-index-actual-parser-recipe-unqualified');
    }
  }
  expect(calls).toBe(1);
});

it('material upsert preserves structured projections when an omitted byte hash is retained and invalidates an explicit clear', async () => {
  const f = await seed();
  vectors.installVectorIntegration(owner());
  await f.run();
  const ids = entries().map((row) => row.id),
    keys = payloads().map((row) => row.payload_key);
  const { sourceByteHash: _omitted, ...withoutByteHash } = f.material;
  upsertMaterialRow(withoutByteHash);
  expect(getMaterialRow(f.material.materialId)?.sourceByteHash).toBe(f.material.sourceByteHash);
  expect(entries().map((row) => row.id)).toEqual(ids);
  expect(payloads().map((row) => row.payload_key)).toEqual(keys);
  expect(await vectors.qualifyWriterEntries('entry', ids)).toHaveLength(ids.length);
  expect(calls).toBe(1);
  upsertMaterialRow(withoutByteHash, { clearSourceByteHash: true });
  expect(getMaterialRow(f.material.materialId)?.sourceByteHash).toBeUndefined();
  expect(entries()).toEqual([]);
  expect(payloads()).toEqual([]);
});

it('writes actual structured SQL FTS and Lance with original and postimport provenance and blank-page inventory', async () => {
  const f = await seed();
  vectors.installVectorIntegration(owner());
  await f.run();
  expect(calls).toBe(1);
  expect(entries()).toHaveLength(3);
  const proof = JSON.parse(entries()[0]!.source_proof_json);
  expect(proof.documentParse.originalSourceRef).toEqual(f.job.original.sourceRef);
  expect(proof.refs.find((ref: { domain: string }) => ref.domain === 'material').revision).toBe(
    f.material.contentHash,
  );
  expect(proof.documentParseInventory).toEqual(f.artifact.pages);
  expect(proof.documentParse.artifactMetadata.parserVersion).toBe('4.2.3');
  expect(proof.documentParse.artifactMetadata).not.toHaveProperty('actualBackend');
  expect(proof.documentParseInventory[0].blocks[1]).not.toHaveProperty('confidence');
  expect(
    entries().every(
      (row) => row.char_start === null && row.char_end === null && row.chapter_index === null,
    ),
  ).toBe(true);
  expect(
    getDb().prepare("SELECT count(*) AS n FROM entry_fts WHERE entry_fts MATCH '繁體中文'").get(),
  ).toEqual({ n: 1 });
  expect(
    await vectors.qualifyWriterEntries(
      'entry',
      entries().map((row) => row.id),
    ),
  ).toHaveLength(3);
  for (const row of payloads()) {
    const binding = JSON.parse(row.binding_json) as VectorBinding,
      payload = JSON.parse(row.payload_json) as VectorPayload;
    const store = await SqliteVecVectorStore.open(
      path.join(fixture.home, 'lance'),
      binding,
      'open',
    );
    try {
      expect((await store.get([row.payload_key])).get(row.payload_key)?.payload).toEqual(payload);
    } finally {
      store.close();
    }
    if (payload.provenance.blockId === 'original-α')
      expect(payload.provenance).toMatchObject({
        originalPageIndex: 0,
        sourceBlockIndex: 37,
        confidence: 0.91,
        coordinateSpace: 'normalized',
        bboxJson: '[0.1,0.2,0.8,0.5]',
      });
    else expect(payload.provenance).not.toHaveProperty('confidence');
    expect(payload.provenance).not.toHaveProperty('charStart');
    expect(payload.provenance).not.toHaveProperty('fullPage');
  }
});

it('supplied doc_title and text blocks index with preserved provenance and qualified readback', async () => {
  const pages = suppliedPages();
  pages[0]!.blocks[0]!.kind = 'doc_title';
  const f = await seed(pages);
  vectors.installVectorIntegration(owner());
  await f.run();
  const observed = await f.consumer.read({
    namespace: f.namespace,
    sourceId: f.job.sourceId,
    jobId: f.job.jobId,
  });
  await assertDocumentParseIndexReadback(observed);
  expect(observed.artifact.pages).toEqual(pages);
  expect(
    entries()
      .map((row) => row.body_text)
      .sort(),
  ).toEqual(['', ...pages[0]!.blocks.map((block) => block.text!)].sort());
  const stored = payloads().map((row) => JSON.parse(row.payload_json) as VectorPayload);
  expect(stored).toHaveLength(2);
  expect(
    stored.find((payload) => payload.provenance.blockId === 'original-α')?.provenance,
  ).toMatchObject({
    blockId: 'original-α',
    blockKind: 'doc_title',
    originalPageIndex: 0,
    sourceBlockIndex: 37,
    sourceByteHash: f.job.original.sourceByteHash,
    confidence: 0.91,
    coordinateSpace: 'normalized',
    bboxJson: '[0.1,0.2,0.8,0.5]',
  });
});

it('idempotent retry reuses numeric payloads and qualifies after native index running becomes done and cold reopen', async () => {
  const f = await seed();
  vectors.installVectorIntegration(owner());
  await f.run();
  const keys = payloads().map((row) => row.payload_key);
  await f.run();
  expect(calls).toBe(1);
  expect(payloads().map((row) => row.payload_key)).toEqual(keys);
  f.job.version++;
  f.job.status = 'completed';
  f.job.stages.index = 'done';
  f.job.stages.notify = 'done';
  await f.store.write(f.job, f.job.version - 1, () => {});
  await vectors.closeVectorIntegration();
  closeDb();
  await runtime.close();
  runtime = await openClosurePiDurableRuntime({
    dbPath: path.join(fixture.home, 'native.sqlite'),
    openMode: 'existing-only',
    ownerId: 'controlled-document-parse-index',
    actor: 'controlled-document-parse-index',
    models: createModels(),
  });
  const store = createDocumentParseNativeStore(runtime, JSON.stringify(f.namespace), () => {});
  readPort = createDocumentParseIndexConsumer({
    namespace: f.namespace,
    runtime,
    store,
    artifactRoot: path.join(fixture.home, 'artifacts'),
    assertOwnerCurrent() {},
    assertSourceCurrent() {},
  }).read;
  vectors.installVectorIntegration(owner());
  expect(
    await vectors.qualifyWriterEntries(
      'entry',
      entries().map((row) => row.id),
    ),
  ).toHaveLength(3);
  for (const row of entries().filter((row) => row.body_text))
    expect(
      await vectors.hasCurrentVectorProjection(
        'entry',
        row.id,
        vectors.VECTOR_POLICIES.documentParse,
      ),
    ).toBe(true);
  expect(calls).toBe(1);
});

it('actual dense retrieval uses current structured payloads and refuses a different project namespace', async () => {
  const f = await seed();
  vectors.installVectorIntegration(owner());
  await f.run();
  const ids = entries().map((row) => row.id);
  const hits = await vectors.searchWriterVectors('繁體中文 OCR', 'entry', ids, 5, {
    projectId: f.material.projectId!,
  });
  expect(hits).toHaveLength(2);
  expect(hits.every((hit) => ids.includes(hit.entryId))).toBe(true);
  expect(
    await vectors.searchWriterVectors('繁體中文 OCR', 'entry', ids, 5, { projectId: '99999' }),
  ).toEqual([]);
  writeFileSync(f.derivedPath, '人工修改后的材料');
  await expect(
    vectors.searchWriterVectors('繁體中文 OCR', 'entry', ids, 5, {
      projectId: f.material.projectId!,
    }),
  ).rejects.toThrow('derived-publication-changed');
});

it('unavailable numeric resource writes lexical projection but rejects native completion and repairs on retry', async () => {
  const f = await seed();
  await expect(f.run()).rejects.toThrow('source-readback-unavailable');
  expect(entries()).toHaveLength(3);
  expect(entries().every((row) => row.content_hash === null)).toBe(true);
  vectors.installVectorIntegration(owner());
  await f.run();
  expect(payloads()).toHaveLength(2);
});

it('extracted regions and unsupported blocks retain supplied provenance without fake full pages or spans and remain incomplete', async () => {
  const pages = suppliedPages();
  pages[0]!.blocks[0]!.assetToken = 'supplied-extracted-region';
  pages[0]!.blocks[0]!.kind = 'figure';
  pages[0]!.blocks.push({
    id: 'unknown-kind',
    kind: 'producer-unknown',
    text: '不能声称完成的原始块',
  });
  const f = await seed(pages);
  vectors.installVectorIntegration(owner());
  await expect(f.run()).rejects.toThrow('region-or-block-resource-unavailable');
  const proof = JSON.parse(entries()[0]!.source_proof_json).documentParseInventory;
  expect(proof).toEqual(pages);
  expect(proof[0].blocks[0].assetToken).toBe('supplied-extracted-region');
  expect(
    payloads()
      .map((row) => JSON.parse(row.payload_json).provenance)
      .some((value) => value.imageKind === 'extracted-region'),
  ).toBe(true);
  expect(getDb().prepare('SELECT count(*) AS n FROM project_assets').get()).toEqual({ n: 0 });
});

it('unknown partial and mismatched page inventories never write or complete', async () => {
  const f = await seed();
  vectors.installVectorIntegration(owner());
  for (const coverage of ['unknown', 'partial'] as const)
    await expect(
      f.consumer.indexArtifact({ ...f.job, coverage }, { ...f.artifact, coverage }),
    ).rejects.toThrow();
  await expect(
    f.consumer.indexArtifact(
      { ...f.job, original: { ...f.job.original, expectedPages: 3 } },
      f.artifact,
    ),
  ).rejects.toThrow('page-inventory-incomplete');
  expect(entries()).toEqual([]);
  expect(calls).toBe(0);
});

it('blank complete documents retain inventory and require no fabricated text or embeddings', async () => {
  const f = await seed([{ pageIndex: 0, displayPage: 1, blocks: [] }]);
  vectors.installVectorIntegration(owner());
  await f.run();
  expect(entries()).toHaveLength(1);
  expect(entries()[0]!.body_text).toBe('');
  expect(calls).toBe(0);
  expect(payloads()).toEqual([]);
});

it('full artifact beyond jobView page budget is consumed without losing the final original block', async () => {
  const pages = Array.from({ length: 201 }, (_, pageIndex) => ({
    pageIndex,
    displayPage: pageIndex + 1,
    blocks:
      pageIndex === 200 ? [{ id: 'beyond-view', kind: 'text', text: '完整实际输入末页' }] : [],
  }));
  const f = await seed(pages);
  vectors.installVectorIntegration(owner());
  await f.run();
  expect(JSON.parse(entries()[0]!.source_proof_json).documentParseInventory).toHaveLength(201);
  expect(entries().some((row) => row.body_text === '完整实际输入末页')).toBe(true);
});

it('callback job recipe archive and original ref changes are rejected against actual retained documents', async () => {
  const f = await seed();
  vectors.installVectorIntegration(owner());
  for (const patch of [
    { jobId: randomUUID() },
    { actualRecipeHash: 'c'.repeat(64) },
    { archiveHash: 'c'.repeat(64) },
  ]) {
    await expect(f.consumer.indexArtifact({ ...f.job, ...patch }, f.artifact)).rejects.toThrow();
  }
  await expect(
    f.consumer.indexArtifact(
      {
        ...f.job,
        original: {
          ...f.job.original,
          sourceRef: { ...f.job.original.sourceRef, revision: 'foreign-revision' },
        },
      },
      f.artifact,
    ),
  ).rejects.toThrow('callback-input-mismatch');
  expect(entries()).toEqual([]);
});

it('both native namespace fences reject project and global locators before effects', async () => {
  const f = await seed();
  vectors.installVectorIntegration(owner());
  await expect(
    f.consumer.read({
      sourceId: f.job.sourceId,
      jobId: f.job.jobId,
      namespace: { ...f.namespace, registryId: '99999' } as DocumentParseOriginal['namespace'],
    }),
  ).rejects.toThrow('namespace-mismatch');
  await expect(
    f.consumer.read({
      sourceId: f.job.sourceId,
      jobId: f.job.jobId,
      namespace: {
        kind: 'global-materials',
        storeId: 'foreign',
        libraryId: 'foreign',
        libraryGeneration: 1,
        rootBindingRevision: 1,
      },
    }),
  ).rejects.toThrow('namespace-mismatch');
  expect(entries()).toEqual([]);
});

it('raw source replacement and manual derived edits invalidate current proof without rewriting them', async () => {
  const f = await seed();
  vectors.installVectorIntegration(owner());
  await f.run();
  const ids = entries().map((row) => row.id);
  writeFileSync(f.sourcePath, Buffer.from('%PDF different source'));
  expect(await vectors.qualifyWriterEntries('entry', ids)).toEqual([]);
  await expect(f.run()).rejects.toThrow();
  writeFileSync(f.derivedPath, '人工编辑保留');
  await expect(f.run()).rejects.toThrow();
  expect(readFileSync(f.derivedPath, 'utf8')).toBe('人工编辑保留');
});

it('project chunk backfill preserves parser publication and numeric readback', async () => {
  const f = await seed();
  vectors.installVectorIntegration(owner());
  const locator = { namespace: f.namespace, sourceId: f.job.sourceId, jobId: f.job.jobId };
  const retained = await f.consumer.read(locator);
  const beforeMaterial = getMaterialRow(f.material.materialId)!;
  const nativeRows = () =>
    runtime.adapter.transactionSync((tx) =>
      tx.allSync(
        'SELECT d.id,d.record,(SELECT MAX(r.seq) FROM document_revisions r WHERE r.document_id=d.id) AS seq FROM documents d WHERE d.kind IN (?,?) ORDER BY d.id',
        'closure.documentParseJob',
        'closure.documentParseSources',
      ),
    );
  const beforeNative = nativeRows();
  expect(beforeMaterial.chunkSpans).toEqual([]);
  let backfilled = false;
  duringEmbed = async () => {
    duringEmbed = undefined;
    const result = await reindexMaterial(f.material.materialId);
    expect(result.outcome).toBe('written');
    const indexed = getMaterialRow(f.material.materialId)!;
    expect(indexed.chunkSpans.length).toBeGreaterThan(0);
    expect({ ...indexed, chunkSpans: [] }).toEqual(beforeMaterial);
    expect(nativeRows()).toEqual(beforeNative);
    retained.assertCurrent();
    backfilled = true;
  };
  await f.run();
  expect(backfilled).toBe(true);
  expect(calls).toBe(2); // One ordinary material chunk and one batched call for the two supplied OCR blocks.
  expect(entries()).toHaveLength(3);
  await assertDocumentParseIndexReadback(await f.consumer.read(locator));
  retained.assertCurrent();
  writeFileSync(f.sourcePath, Buffer.from('%PDF changed original'));
  expect(() => retained.assertCurrent()).toThrow('original-source-changed');
});

it('a native job change during embedding is rejected by the actual document stamp before SQL publication', async () => {
  const f = await seed();
  vectors.installVectorIntegration(owner());
  duringEmbed = async () => {
    duringEmbed = undefined;
    f.job.version++;
    f.job.actualRecipeHash = 'd'.repeat(64);
    await f.store.write(f.job, f.job.version - 1, () => {});
  };
  await expect(f.run()).rejects.toThrow('native-publication-changed');
  expect(entries()).toEqual([]);
});

it('owner retirement across embedding prevents late SQL publication', async () => {
  const f = await seed();
  vectors.installVectorIntegration(owner());
  duringEmbed = () => {
    alive = false;
  };
  await expect(f.run()).rejects.toThrow('fixture-owner-retired');
  expect(entries()).toEqual([]);
});

it('partial numeric preparation is not published and an idempotent retry writes and reads the complete projection', async () => {
  const f = await seed();
  vectors.installVectorIntegration(owner());
  failAt = 1;
  await expect(f.run()).rejects.toThrow('controlled-provider-partial-failure');
  expect(entries()).toHaveLength(3);
  expect(entries().every((row) => row.content_hash === null)).toBe(true);
  expect(payloads()).toEqual([]);
  failAt = undefined;
  await f.run();
  expect(payloads()).toHaveLength(2);
  expect(entries()).toHaveLength(3);
});

it('missing native vector readback is detected and ordinary callback retry repairs it', async () => {
  const f = await seed();
  vectors.installVectorIntegration(owner());
  await f.run();
  const row = payloads()[0]!;
  const store = await SqliteVecVectorStore.open(
    path.join(fixture.home, 'lance'),
    JSON.parse(row.binding_json) as VectorBinding,
    'open',
  );
  try {
    await store.remove([row.payload_key]);
  } finally {
    store.close();
  }
  const id = (JSON.parse(row.payload_json) as VectorPayload).entryId;
  expect(
    await vectors.hasCurrentVectorProjection('entry', id, vectors.VECTOR_POLICIES.documentParse),
  ).toBe(false);
  await f.run();
  expect(
    await vectors.hasCurrentVectorProjection('entry', id, vectors.VECTOR_POLICIES.documentParse),
  ).toBe(true);
});

it('cleanup and material invalidation preserve overlapping foreign project global malformed and stale namespace rows', async () => {
  const f = await seed();
  vectors.installVectorIntegration(owner());
  await f.run();
  const proof = JSON.parse(entries()[0]!.source_proof_json);
  const foreign = structuredClone(proof);
  foreign.work.registryId = '99999';
  foreign.documentParse.namespace.registryId = '99999';
  foreign.documentParse.originalSourceRef.work.registryId = '99999';
  const stale = structuredClone(proof);
  stale.work.workId = 'different-work';
  stale.documentParse.namespace.workId = 'different-work';
  stale.documentParse.originalSourceRef.work.workId = 'different-work';
  const insert = getDb().prepare(
    "INSERT INTO closure_entry(entry_id,project_id,entry_type,source_kind,name,body_text,source_proof_json) VALUES(?,?,'material','document_parse','foreign','foreign',?)",
  );
  insert.run('foreign-project', '99999', JSON.stringify(foreign));
  insert.run('stale-registration', f.material.projectId, JSON.stringify(stale));
  insert.run('malformed', f.material.projectId, '{broken');
  getDb()
    .prepare(
      "INSERT INTO closure_craft_entry(craft_id,craft_type,source_kind,name,body_text,source_proof_json) VALUES('foreign-global','material','document_parse','foreign','foreign',?)",
    )
    .run(JSON.stringify(proof));
  await f.run();
  expect(
    entries().filter((row) =>
      ['foreign-project', 'stale-registration', 'malformed'].includes(row.id),
    ),
  ).toHaveLength(3);
  deleteMaterialRows(f.material.materialId);
  expect(
    entries()
      .map((row) => row.id)
      .sort(),
  ).toEqual(['foreign-project', 'malformed', 'stale-registration']);
  expect(entries('craft').map((row) => row.id)).toEqual(['foreign-global']);
  expect(payloads()).toEqual([]);
});

it('a new actual native job invalidates the older projection even with unchanged raw and material bytes', async () => {
  const f = await seed();
  vectors.installVectorIntegration(owner());
  await f.run();
  const ids = entries().map((row) => row.id);
  f.job.version++;
  f.job.status = 'completed';
  f.job.stages.index = 'done';
  f.job.stages.notify = 'done';
  await f.store.write(f.job, f.job.version - 1, () => {});
  const next = newDocumentParseJob(f.job.sourceId, f.job.original);
  await f.store.write(next, undefined, () => {});
  expect(await vectors.qualifyWriterEntries('entry', ids)).toEqual([]);
  await expect(f.run()).rejects.toThrow('native-job-changed');
});

it('material content and delete-pending mutations invalidate only the actual current owning namespace', async () => {
  const f = await seed();
  vectors.installVectorIntegration(owner());
  await f.run();
  const proof = JSON.parse(entries()[0]!.source_proof_json),
    stale = structuredClone(proof);
  stale.documentParse.namespace.workId = 'stale-work';
  stale.work.workId = 'stale-work';
  stale.documentParse.originalSourceRef.work.workId = 'stale-work';
  getDb()
    .prepare(
      "INSERT INTO closure_entry(entry_id,project_id,entry_type,source_kind,name,body_text,source_proof_json) VALUES('stale-work-row',?,'material','document_parse','stale','stale',?)",
    )
    .run(f.material.projectId, JSON.stringify(stale));
  upsertMaterialRow({ ...f.material, contentHash: 'sha256:' + 'c'.repeat(64) });
  expect(entries().map((row) => row.id)).toEqual(['stale-work-row']);
  expect(payloads()).toEqual([]);
  upsertMaterialRow({ ...f.material, status: 'delete-pending' });
  expect(entries().map((row) => row.id)).toEqual(['stale-work-row']);
});

it('global deletion preserves foreign library generation and overlapping project projections', async () => {
  const f = await seed(suppliedPages(), true);
  vectors.installVectorIntegration(owner());
  await expect(f.run()).rejects.toThrow('mineru-index-not-ready');
  const proof = JSON.parse(entries('craft')[0]!.source_proof_json),
    foreign = structuredClone(proof);
  foreign.documentParse.namespace.libraryGeneration++;
  foreign.documentParse.originalSourceRef.globalMaterialOwner.scope.libraryGeneration++;
  getDb()
    .prepare(
      "INSERT INTO closure_craft_entry(craft_id,craft_type,source_kind,name,body_text,source_proof_json) VALUES('old-library','material','document_parse','old','old',?)",
    )
    .run(JSON.stringify(foreign));
  getDb()
    .prepare(
      "INSERT INTO closure_entry(entry_id,project_id,entry_type,source_kind,name,body_text,source_proof_json) VALUES('other-project','99999','material','document_parse','other','other',?)",
    )
    .run(JSON.stringify(proof));
  deleteMaterialRows(f.material.materialId);
  expect(entries('craft').map((row) => row.id)).toEqual(['old-library']);
  expect(entries().map((row) => row.id)).toEqual(['other-project']);
});

it('same-address foreign proof cannot authorize overwriting a prior namespace projection', async () => {
  const f = await seed();
  vectors.installVectorIntegration(owner());
  await f.run();
  const row = entries()[0]!;
  const proof = JSON.parse(row.source_proof_json);
  proof.documentParse.namespace.workId = 'foreign-work';
  getDb()
    .prepare('UPDATE closure_entry SET source_proof_json=? WHERE entry_id=?')
    .run(JSON.stringify(proof), row.id);
  await expect(f.run()).rejects.toThrow('entry-identity-collision');
  expect(
    JSON.parse(entries().find((value) => value.id === row.id)!.source_proof_json).documentParse
      .namespace.workId,
  ).toBe('foreign-work');
});

it('global retained publication writes real lexical craft projection and truthfully refuses unavailable numeric admission', async () => {
  const f = await seed(suppliedPages(), true);
  vectors.installVectorIntegration(owner());
  await expect(f.run()).rejects.toThrow(
    'global-material-qualified-native-embedding-plan-unreleased',
  );
  expect(entries('craft')).toHaveLength(3);
  expect(entries('craft').every((row) => row.content_hash === null)).toBe(true);
  expect(payloads()).toEqual([]);
  expect(calls).toBe(0);
  expect(
    getDb()
      .prepare(
        "SELECT count(*) AS n FROM closure_craft_fts WHERE closure_craft_fts MATCH '繁體中文'",
      )
      .get(),
  ).toEqual({ n: 1 });
});

it('global missing retained publication completion is not an embedding or source authority', async () => {
  const f = await seed(suppliedPages(), true, false);
  vectors.installVectorIntegration(owner());
  await expect(f.run()).rejects.toThrow('global-publication-incomplete');
  expect(entries('craft')).toEqual([]);
  expect(calls).toBe(0);
});

it('actual native executor retains index not-ready reason and complete parse facts then retries only index without parse upload runtime or import', async () => {
  const f = await seed();
  const unavailable = vi.fn(() => {
    throw new Error('unexpected-parse-upload-runtime-import');
  });
  const notify = vi.fn(async () => {});
  const context: DocumentParseExecutionContext = {
    store: f.store,
    artifactRoot: path.join(fixture.home, 'artifacts'),
    assertOwnerCurrent() {},
    assertSourceCurrent() {},
    readSource: unavailable,
    importArtifact: unavailable,
    indexArtifact: f.consumer.indexArtifact,
    notify,
    reconcile: async (stage) => {
      if (stage !== 'index') throw new Error('unexpected-import-reconcile');
      return 'not-done';
    },
    admit: (work) =>
      withMaterialResourceAdmission({ scope: 'project', projectDir: f.projectPath }, work),
    protocol: { transport: unavailable },
    localRuntime: {
      withEndpoint: unavailable,
      beforeIndex: async (perform: () => Promise<boolean>) => await perform(),
    } as unknown as NonNullable<DocumentParseExecutionContext['localRuntime']>,
  };
  const failed = await executeDocumentParseJob(f.job, context);
  expect(failed.status).toBe('failed');
  expect(failed.stages.index).toBe('failed');
  expect(failed.reason).toBe('mineru-index-source-readback-unavailable');
  expect(failed.coverage).toBe('complete');
  expect(failed.stages).toMatchObject({
    execution: 'done',
    fetch: 'done',
    persist: 'done',
    import: 'done',
    notify: 'pending',
  });
  expect(unavailable).not.toHaveBeenCalled();
  expect(notify).not.toHaveBeenCalled();
  expect(calls).toBe(0);
  vectors.installVectorIntegration(owner());
  const complete = await executeDocumentParseJob(failed, context);
  expect(complete.status).toBe('completed');
  expect(complete.stages.index).toBe('done');
  expect(complete.coverage).toBe('complete');
  expect(complete.stages).toMatchObject({
    execution: 'done',
    fetch: 'done',
    persist: 'done',
    import: 'done',
    notify: 'done',
  });
  expect(unavailable).not.toHaveBeenCalled();
  expect(notify).toHaveBeenCalledTimes(1);
  // Two controlled in-process numeric documents in one batch, zero physical model/runtime/HTTP operations.
  expect(calls).toBe(1);
  expect((await f.store.read(f.job.jobId))?.stages.index).toBe('done');
});
