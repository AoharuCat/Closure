import { createHash } from 'node:crypto';
import path from 'node:path';
import {
  sameSourceIdentity,
  sameSourceRevision,
  sourceLifecycleRefSchema,
  nativeGlobalMaterialScopeSchema,
} from '@closure/shared-contracts';
import { z } from 'zod';
import type { ClosurePiDurableRuntime } from '@closure/pi-runtime-host/runtime/piDurable/factory';
import type { GlobalMaterialOwnerRuntime } from '../runtime/piDurable/globalMaterialOwner';
import { publicationRowIsAfterViaPort } from '@closure/shell-core/core/dbRuntimePorts';
import { readNativeConsumedFile } from '@closure/storage-engine/fs/nativeConsumedFiles';
import type { DocumentParseJob, DocumentParseOriginal } from '@closure/media-research/research/documentParseJob';
import type { DocumentParseNativeStore } from '@closure/media-research/research/documentParseNativeStore';
import { DOCUMENT_PARSE_KEY_SEPARATOR } from '@closure/media-research/research/documentParseNativeStore';
import { assertDocumentParserConfigCurrent } from '@closure/media-research/research/docParserConfigV2';
import { documentParseIndexInput } from '@closure/media-research/research/documentParseIndexInput';
import { readDocumentParseSource } from '@closure/media-research/research/documentParseSource';
import {
  documentParseManifestHash,
  readDocumentParseArtifact,
  type DocumentParseArtifact,
} from '@closure/media-research/research/documentParseArtifacts';
import { observeSourceLive } from '../fs/sourceObserver';
import {
  derivedRelPathForMaterial,
  getMaterialRow,
  materialFromRowSnapshot,
  relInMaterialsOfSourcePath,
  resolveMaterialLane,
} from './materialIndexer';
import {
  captureVectorSource,
  hasCurrentVectorProjection,
  hasCurrentGlobalDocumentParseVectors,
  initVectorProjection,
  prepareWriterVectors,
  qualifyWriterEntries,
  documentParseRowOwned,
  VECTOR_POLICIES,
  vectorWriterDb,
  readVectorOriginal,
  type VectorSource,
} from './vectorIntegration';
import { vectorDigest } from '@closure/storage-engine/db/vectorStore';

export interface DocumentParseIndexLocator {
  namespace: DocumentParseOriginal['namespace'];
  sourceId: string;
  jobId: string;
}
export interface DocumentParseIndexObservation {
  job: DocumentParseJob;
  artifact: DocumentParseArtifact;
  /** Qualified native publication selected by this GLOBAL read; never a grant. */
  readonly globalPublicationRequestId?: string;
  /** Actual owner/native-document/source/config/publication and retained-file witness. */
  assertCurrent(): void;
}
export type DocumentParseIndexRead = (
  locator: DocumentParseIndexLocator,
) => Promise<DocumentParseIndexObservation>;
export type DocumentParseIndexReadCurrent = (
  sourceId: string,
) => Promise<DocumentParseIndexObservation | undefined>;
export type DocumentParseIndexInventory = DocumentParseArtifact['pages'];
export interface DocumentParseIndexProof extends DocumentParseIndexLocator {
  originalSourceRef: DocumentParseOriginal['sourceRef'];
  sourceByteHash: string;
  requestedRecipeHash: string;
  recipeHash: string;
  archiveHash: string;
  manifestHash: string;
  jobBasis: string;
  publicationIntent: NonNullable<DocumentParseJob['publicationIntent']>;
  artifactMetadata: Pick<
    DocumentParseArtifact,
    'schema' | 'coverage' | 'parserVersion' | 'actualTier' | 'actualBackend' | 'format'
  >;
  /** Binds the full native inventory, including blank pages. It is persisted once on the inventory row. */
  inventory: { pages: number; blocks: number; digest: string };
}
/** Shared exact expected projection; an empty page inventory is not a numeric payload. */
export function documentParseIndexProjection(
  job: DocumentParseJob,
  artifact: DocumentParseArtifact,
) {
  const namespace = job.original.namespace;
  const projectId = namespace.kind === 'project' ? namespace.registryId : null;
  const prefix =
    (projectId ?? 'global') +
    ':document-parse:' +
    vectorDigest(namespace) +
    ':' +
    vectorDigest(job.sourceId) +
    ':';
  const blocks = documentParseIndexInput(job, artifact);
  const text = blocks.filter((block) => block.text !== undefined && block.text.trim().length > 0);
  const ids = text.map(
    (block) => prefix + vectorDigest({ page: block.originalPageIndex, block: block.blockId }),
  );
  return {
    prefix,
    blocks,
    text,
    ids,
    inventoryId: prefix + 'inventory',
    unsupported:
      artifact.pages.some((page) => page.previewAssetToken !== undefined) ||
      blocks.some(
        (block) =>
          block.image !== undefined ||
          !textKinds.has(block.kind) ||
          block.text === undefined ||
          !block.text.trim(),
      ),
  };
}
/** Exact retained SQL projection. The caller holds and checks the observation
 * before/after this synchronous check and any native readback await. */
export function assertDocumentParseIndexSqlReadback(observed: DocumentParseIndexObservation): void {
  const { job, artifact } = observed,
    expected = documentParseIndexProjection(job, artifact),
    proof = proofFor(job, artifact);
  const project = job.original.namespace.kind === 'project';
  const table = project ? 'closure_entry' : 'closure_craft_entry',
    column = project ? 'entry_id' : 'craft_id';
  const ids = [expected.inventoryId, ...expected.ids],
    bodies = ['', ...expected.text.map((block) => block.text!)];
  if (expected.unsupported) fail('region-or-block-resource-unavailable');
  for (const [index, id] of ids.entries()) {
    const row = vectorWriterDb()
      .prepare(`SELECT source_kind,source_proof_json,body_text FROM ${table} WHERE ${column}=?`)
      .get(id) as
      | { source_kind: string; source_proof_json: string | null; body_text: string }
      | undefined;
    if (
      !row ||
      row.source_kind !== 'document_parse' ||
      !row.source_proof_json ||
      row.body_text !== bodies[index]
    )
      fail('sql-readback-mismatch');
    const snapshot = JSON.parse(row.source_proof_json) as {
      documentParse?: unknown;
      documentParseInventory?: unknown;
    };
    if (
      !hasDocumentParseIndexProof(snapshot.documentParse) ||
      vectorDigest(snapshot.documentParse) !== vectorDigest(proof) ||
      (index === 0 &&
        vectorDigest(snapshot.documentParseInventory ?? null) !== vectorDigest(artifact.pages))
    )
      fail('sql-readback-mismatch');
  }
}
/** Verify actual expected SQL/native payloads after a retained index-only rebuild. */
export async function assertDocumentParseIndexReadback(
  observed: DocumentParseIndexObservation,
): Promise<void> {
  observed.assertCurrent();
  assertDocumentParseIndexSqlReadback(observed);
  const expected = documentParseIndexProjection(observed.job, observed.artifact);
  if (observed.job.original.namespace.kind === 'project') {
    const ids = [expected.inventoryId, ...expected.ids];
    if ((await qualifyWriterEntries('entry', ids)).length !== ids.length)
      fail('source-readback-unavailable');
    observed.assertCurrent();
    for (const id of expected.ids) {
      if (!(await hasCurrentVectorProjection('entry', id, VECTOR_POLICIES.documentParse)))
        fail('numeric-readback-unavailable');
      observed.assertCurrent();
    }
  } else if (!(await hasCurrentGlobalDocumentParseVectors(expected.inventoryId, expected.ids)))
    fail('numeric-readback-unavailable');
  assertDocumentParseIndexSqlReadback(observed);
  observed.assertCurrent();
}
export interface DocumentParseIndexConsumerPorts {
  namespace: DocumentParseOriginal['namespace'];
  runtime: ClosurePiDurableRuntime;
  store: DocumentParseNativeStore;
  artifactRoot: string;
  assertOwnerCurrent(): void;
  assertSourceCurrent(original: DocumentParseOriginal): void;
  globalOwner?: GlobalMaterialOwnerRuntime;
}

// The actual producer preserves mineru-* messages as native job.reason.
function fail(reason: string): never {
  throw new Error('mineru-index-' + reason);
}
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const textKinds = new Set([
  'text',
  'title',
  'doc_title',
  'paragraph',
  'list',
  'caption',
  'footnote',
  'header',
  'footer',
  'equation',
  'table',
]);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const proofSchema = z
  .strictObject({
    namespace: z.union([
      z.strictObject({
        kind: z.literal('project'),
        projectPath: z.string().min(1),
        workId: z.string().min(1),
        registryId: z.string().min(1),
      }),
      nativeGlobalMaterialScopeSchema,
    ]),
    sourceId: z.string().min(1),
    jobId: z.string().min(1),
    originalSourceRef: sourceLifecycleRefSchema.refine((ref) => typeof ref.revision === 'string'),
    sourceByteHash: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    requestedRecipeHash: digest,
    recipeHash: digest,
    archiveHash: digest,
    manifestHash: digest,
    jobBasis: digest,
    publicationIntent: z.strictObject({
      derivedSha256: digest,
      contentHash: z.string().min(1),
      globalPublicationRequestId: z.string().min(1).optional(),
    }),
    artifactMetadata: z.strictObject({
      schema: z.literal('closure.mineru-artifacts.v1'),
      coverage: z.literal('complete'),
      parserVersion: z.string().optional(),
      actualTier: z.string().optional(),
      actualBackend: z.enum(['pipeline', 'vlm']).optional(),
      format: z.enum(['docvortex-middle', 'mineru-legacy-middle']).optional(),
    }),
    inventory: z.strictObject({
      pages: z.number().int().positive(),
      blocks: z.number().int().nonnegative(),
      digest,
    }),
  })
  .refine(
    (proof) =>
      proof.publicationIntent.globalPublicationRequestId === undefined ||
      proof.namespace.kind === 'global-materials',
  );
/** Persisted parsed-policy/lexical boundary; native equality/currentness is still checked by the real reader. */
export function hasDocumentParseIndexProof(value: unknown): value is DocumentParseIndexProof {
  return proofSchema.safeParse(value).success;
}

function proofFor(job: DocumentParseJob, artifact: DocumentParseArtifact): DocumentParseIndexProof {
  documentParseIndexInput(job, artifact);
  if (
    job.coverage !== 'complete' ||
    job.status === 'stale' ||
    job.status === 'partial' ||
    job.status === 'unknown' ||
    job.effect ||
    job.upstreamPartial ||
    job.upstreamTerminal ||
    !job.publicationIntent ||
    ['execution', 'fetch', 'persist', 'import'].some(
      (stage) => job.stages[stage as keyof typeof job.stages] !== 'done',
    ) ||
    !job.manifestHash ||
    documentParseManifestHash(artifact) !== job.manifestHash
  )
    fail('retained-publication-incomplete');
  if (
    !artifact.parserVersion ||
    (artifact.format === 'mineru-legacy-middle' &&
      artifact.actualBackend !== job.original.config.online.modelVersion) ||
    (job.original.config.mode === 'online' &&
      artifact.actualBackend !== job.original.config.online.modelVersion) ||
    (job.original.config.mode === 'local' &&
      (artifact.actualTier !== job.original.config.local.tier ||
        artifact.parserVersion !== job.original.recipe.parserVersion))
  )
    fail('actual-parser-recipe-unqualified');
  const pageIds = artifact.pages.map((page) => page.pageIndex);
  if (
    new Set(pageIds).size !== pageIds.length ||
    job.original.expectedPages === undefined ||
    job.original.expectedPages <= 0 ||
    pageIds.length !== job.original.expectedPages ||
    pageIds.some((index) => index < 0 || index >= job.original.expectedPages!)
  )
    fail('page-inventory-incomplete');
  const blocks = artifact.pages.flatMap((page) =>
    page.blocks.map((block) => `${page.pageIndex}\0${block.id}`),
  );
  if (new Set(blocks).size !== blocks.length) fail('duplicate-block-identity');
  return {
    namespace: structuredClone(job.original.namespace),
    sourceId: job.sourceId,
    jobId: job.jobId,
    originalSourceRef: structuredClone(job.original.sourceRef),
    sourceByteHash: job.original.sourceByteHash,
    requestedRecipeHash: job.recipeHash,
    recipeHash: artifact.recipeHash,
    archiveHash: artifact.archiveHash,
    manifestHash: job.manifestHash,
    publicationIntent: structuredClone(job.publicationIntent),
    artifactMetadata: {
      schema: artifact.schema,
      coverage: artifact.coverage,
      ...(artifact.parserVersion === undefined ? {} : { parserVersion: artifact.parserVersion }),
      ...(artifact.actualTier === undefined ? {} : { actualTier: artifact.actualTier }),
      ...(artifact.actualBackend === undefined ? {} : { actualBackend: artifact.actualBackend }),
      ...(artifact.format === undefined ? {} : { format: artifact.format }),
    },
    jobBasis: vectorDigest({
      original: job.original,
      sourceId: job.sourceId,
      jobId: job.jobId,
      recipeHash: job.recipeHash,
      actualRecipeHash: job.actualRecipeHash ?? null,
      archiveHash: job.archiveHash,
      manifestHash: job.manifestHash,
      publicationIntent: job.publicationIntent,
    }),
    inventory: {
      pages: artifact.pages.length,
      blocks: blocks.length,
      digest: vectorDigest(artifact.pages),
    },
  };
}

/** Used by the existing vector source reader. The port observes native facts; it grants no admission. */
export async function qualifyDocumentParseIndexProof(
  proof: DocumentParseIndexProof,
  read: DocumentParseIndexRead,
): Promise<() => void> {
  const observation = await read(proof);
  if (vectorDigest(proofFor(observation.job, observation.artifact)) !== vectorDigest(proof))
    fail('retained-proof-changed');
  observation.assertCurrent();
  return observation.assertCurrent;
}

/** Main creates this with the SAME registered parser owner/runtime/store, under its existing admit. */
export function createDocumentParseIndexConsumer(ports: DocumentParseIndexConsumerPorts): {
  read: DocumentParseIndexRead;
  readCurrent: DocumentParseIndexReadCurrent;
  indexArtifact(job: DocumentParseJob, artifact: DocumentParseArtifact): Promise<void>;
} {
  const namespace = structuredClone(ports.namespace);
  const nativeStamp = (
    locator: Pick<DocumentParseIndexLocator, 'sourceId'> &
      Partial<Pick<DocumentParseIndexLocator, 'jobId'>>,
    allowMissingSource = false,
  ) => {
    ports.assertOwnerCurrent();
    const prefix = JSON.stringify(namespace) + DOCUMENT_PARSE_KEY_SEPARATOR;
    const rows = ports.runtime.adapter.transactionSync((tx) =>
      tx.allSync<{ id: number; record: string; seq: number | null }>(
        `SELECT d.id,d.record,(SELECT MAX(r.seq) FROM document_revisions r WHERE r.document_id=d.id) AS seq
       FROM documents d WHERE d.retired_at IS NULL AND ((d.kind=? AND d.key_value=?) OR (d.kind=? AND d.key_value=?)) ORDER BY d.id`,
        'closure.documentParseJob',
        locator.jobId === undefined ? null : prefix + locator.jobId,
        'closure.documentParseSources',
        prefix + locator.sourceId,
      ),
    );
    if (
      rows.length !== (locator.jobId === undefined ? 1 : 2) &&
      !(allowMissingSource && rows.length === 0)
    )
      fail('native-documents-unavailable');
    return vectorDigest(rows);
  };
  const read: DocumentParseIndexRead = async (locator) => {
    ports.assertOwnerCurrent();
    if (vectorDigest(locator.namespace) !== vectorDigest(namespace)) fail('namespace-mismatch');
    const before = nativeStamp(locator);
    const job = await ports.store.read(locator.jobId);
    ports.assertOwnerCurrent();
    const history = await ports.store.list(locator.sourceId);
    ports.assertOwnerCurrent();
    if (
      !job ||
      job.sourceId !== locator.sourceId ||
      history.at(-1)?.jobId !== locator.jobId ||
      vectorDigest(job.original.namespace) !== vectorDigest(namespace) ||
      nativeStamp(locator) !== before
    )
      fail('native-job-changed');
    const artifact = readDocumentParseArtifact(ports.artifactRoot, job.jobId, {
      sourceByteHash: job.original.sourceByteHash,
      recipeHash: job.actualRecipeHash ?? job.recipeHash,
      archiveHash: job.archiveHash ?? '',
      manifestHash: job.manifestHash ?? '',
    });
    proofFor(job, artifact);
    const row = readVectorOriginal(() => getMaterialRow(job.sourceId));
    const lane = resolveMaterialLane(
      namespace.kind === 'project'
        ? { scope: 'project', projectDir: namespace.projectPath }
        : { scope: 'global' },
    );
    if (
      !row ||
      !lane ||
      row.scope !== lane.scope ||
      row.projectId !== lane.projectId ||
      row.status === 'delete-pending' ||
      relInMaterialsOfSourcePath(row) !== job.original.sourcePath ||
      row.format !== 'pdf' ||
      row.sourceByteHash !== job.original.sourceByteHash ||
      row.contentHash !== job.publicationIntent!.contentHash
    )
      fail('material-publication-mismatch');
    const derived = derivedRelPathForMaterial(row);
    if (!derived) fail('derived-path-unavailable');
    const sourcePath = path.join(lane.materialsRoot, job.original.sourcePath);
    const derivedPath = path.join(lane.materialsRoot, derived);
    const root = namespace.kind === 'project' ? namespace.projectPath : lane.materialsRoot;
    const observe = () => observeSourceLive(root, job.original.sourceRef);
    const observed = observe();
    if (
      !observed.ok ||
      !sameSourceIdentity(job.original.sourceRef, observed.observation.ref) ||
      observed.observation.ref.clock !== job.original.sourceRef.clock ||
      observed.observation.ref.revision !== row.contentHash
    )
      fail('material-source-unqualified');
    // Native publication excludes indexer-owned chunk spans/SQL bookkeeping.
    // Keep every published field exact, using the existing owner's after matcher.
    const materialBasisOf = (value: ReturnType<typeof getMaterialRow>) =>
      vectorDigest(value ? { ...value, chunkSpans: [] } : value);
    const materialBasis = materialBasisOf(row);
    const manifestHash = job.manifestHash!;
    let globalPublicationRequestId: string | undefined;
    const assertCurrent = () =>
      readVectorOriginal(() => {
        ports.assertOwnerCurrent();
        ports.assertSourceCurrent(job.original);
        assertDocumentParserConfigCurrent(job.original.config);
        if (
          nativeStamp(locator) !== before ||
          materialBasisOf(getMaterialRow(job.sourceId)) !== materialBasis
        )
          fail('native-publication-changed');
        const source = readDocumentParseSource(sourcePath, lane.materialsRoot);
        if (
          !source.bytes ||
          'sha256:' + sha(source.bytes) !== job.original.sourceByteHash ||
          vectorDigest(source.source) !== vectorDigest(job.original.sourceInput)
        )
          fail('original-source-changed');
        const text = readNativeConsumedFile(derivedPath, lane.materialsRoot);
        if (!text.bytes || sha(text.bytes) !== job.publicationIntent!.derivedSha256)
          fail('derived-publication-changed');
        const current = observe();
        if (!current.ok || !sameSourceRevision(observed.observation.ref, current.observation.ref))
          fail('observed-material-changed');
        const retained = readDocumentParseArtifact(ports.artifactRoot, job.jobId, {
          sourceByteHash: job.original.sourceByteHash,
          recipeHash: artifact.recipeHash,
          archiveHash: artifact.archiveHash,
          manifestHash,
        });
        if (documentParseManifestHash(retained) !== manifestHash) fail('artifact-changed');
        if (namespace.kind === 'global-materials') {
          const owner = ports.globalOwner;
          if (!owner || vectorDigest(owner.binding.scope) !== vectorDigest(namespace))
            fail('global-publication-owner-required');
          owner.captureReadWitness().assertCurrent();
          const requestId = job.publicationIntent!.globalPublicationRequestId;
          const publicationRow = vectorWriterDb()
            .prepare(
              "SELECT * FROM closure_material WHERE material_id=? AND scope='global' AND project_id IS NULL",
            )
            .get(job.sourceId);
          const publicationRowJson = publicationRow ? JSON.stringify(publicationRow) : null;
          const originals = owner
            .readRetainedParserOriginals(job.original.sourcePath)
            .filter((original) => {
              const publication = original.publication;
              if (
                (requestId !== undefined && original.locator.requestId !== requestId) ||
                !publication?.before.registryRowJson ||
                original.sourcePath !== job.original.sourcePath ||
                vectorDigest(original.locator.scope) !== vectorDigest(namespace) ||
                original.rawSourceWitness !== job.original.sourceByteHash ||
                !publicationRowIsAfterViaPort(original, publicationRowJson) ||
                sha(Buffer.from(publication.after.derivedText, 'utf8')) !==
                  job.publicationIntent!.derivedSha256 ||
                publication.before.derived.source.sha256 !== job.original.derivedBeforeHash
              )
                return false;
              const registered = materialFromRowSnapshot(publication.before.registryRowJson);
              return (
                registered !== null &&
                registered.materialId === job.sourceId &&
                registered.scope === 'global' &&
                registered.contentHash === job.original.sourceRef.revision &&
                sha(Buffer.from(JSON.stringify(registered), 'utf8')) ===
                  job.original.registeredMaterialHash
              );
            });
          if (originals.length > 1) fail('global-publication-identity-ambiguous');
          if (originals.length !== 1)
            fail(
              requestId === undefined
                ? 'global-publication-incomplete'
                : 'global-publication-request-mismatch',
            );
          const selectedRequestId = originals[0]!.locator.requestId;
          const completion = owner.readParserPublicationCompletion(originals[0]!);
          if (!completion) fail('global-publication-incomplete');
          if (
            completion.originalRequestId !== selectedRequestId ||
            (requestId !== undefined && completion.originalRequestId !== requestId) ||
            (globalPublicationRequestId !== undefined &&
              globalPublicationRequestId !== selectedRequestId)
          )
            fail('global-publication-request-mismatch');
          globalPublicationRequestId ??= selectedRequestId;
        }
      });
    assertCurrent();
    return {
      job,
      artifact,
      ...(globalPublicationRequestId === undefined ? {} : { globalPublicationRequestId }),
      assertCurrent,
    };
  };
  const readCurrent: DocumentParseIndexReadCurrent = async (sourceId) => {
    const before = nativeStamp({ sourceId }, true);
    const current = (await ports.store.list(sourceId)).at(-1);
    ports.assertOwnerCurrent();
    if (nativeStamp({ sourceId }, true) !== before) fail('native-job-changed');
    if (!current) return undefined;
    if (current.status === 'pending') fail('retained-publication-incomplete');
    const observed = await read({ namespace, sourceId, jobId: current.jobId });
    ports.assertOwnerCurrent();
    if (nativeStamp({ sourceId }, true) !== before) fail('native-job-changed');
    observed.assertCurrent();
    return observed;
  };
  return {
    read,
    readCurrent,
    async indexArtifact(inputJob, inputArtifact) {
      if (namespace.kind === 'global-materials') ports.globalOwner?.assertParserIntakeCurrent();
      // Freeze caller-owned inputs before the first await. The native store/artifact remain authoritative.
      const job = structuredClone(inputJob),
        artifact = structuredClone(inputArtifact);
      const proof = proofFor(job, artifact);
      const retained = await read(proof);
      if (vectorDigest(proofFor(retained.job, retained.artifact)) !== vectorDigest(proof))
        fail('callback-input-mismatch');
      const originalSource = await captureVectorSource(
        namespace.kind === 'project' ? namespace.registryId : null,
        [{ domain: 'material', sourceId: job.sourceId }],
      );
      // GLOBAL prepare checks this same retained witness before its first await;
      // PROJECT keeps its existing independent observation boundary.
      if (namespace.kind === 'project') retained.assertCurrent();
      const source: VectorSource = {
        ...originalSource,
        documentParse: proof,
        current: () => {
          retained.assertCurrent();
          return originalSource.current();
        },
      };
      const { current: _current, ...snapshot } = source;
      const db = vectorWriterDb();
      initVectorProjection(db);
      const projectId = namespace.kind === 'project' ? namespace.registryId : null;
      const lane = projectId === null ? 'craft' : 'entry';
      const table = lane === 'entry' ? 'closure_entry' : 'closure_craft_entry';
      const column = lane === 'entry' ? 'entry_id' : 'craft_id';
      const projection = documentParseIndexProjection(job, artifact),
        { prefix, inventoryId, text } = projection;
      const items = text.map((block) => {
        const entryId =
          prefix + vectorDigest({ page: block.originalPageIndex, block: block.blockId });
        return {
          entryId,
          vectorId: entryId,
          kind: 'body',
          text: block.text!,
          title: '',
          occurrence: `${block.originalPageIndex}:${block.blockId}`,
          provenance: {
            materialId: job.sourceId,
            jobId: job.jobId,
            sourceByteHash: proof.sourceByteHash,
            recipeHash: proof.recipeHash,
            archiveHash: proof.archiveHash,
            manifestHash: proof.manifestHash,
            originalPageIndex: block.originalPageIndex,
            blockId: block.blockId,
            blockKind: block.kind,
            ...(block.bbox === undefined ? {} : { bboxJson: JSON.stringify(block.bbox) }),
            ...(block.coordinateSpace === undefined
              ? {}
              : { coordinateSpace: block.coordinateSpace }),
            ...(block.sourceBlockIndex === undefined
              ? {}
              : { sourceBlockIndex: block.sourceBlockIndex }),
            ...(block.confidence === undefined ? {} : { confidence: block.confidence }),
            ...(block.image === undefined
              ? {}
              : { assetToken: block.image.assetToken, imageKind: block.image.kind }),
          },
        };
      });
      const ids = [inventoryId, ...items.map((item) => item.entryId)];
      const idSet = new Set(ids);
      const expectedBodies = new Map([
        [inventoryId, ''],
        ...items.map((item) => [item.entryId, item.text] as const),
      ]);
      const assemblyHash = vectorDigest(proof);
      const foreignPayloadAddresses = new Set(
        (
          db
            .prepare(`SELECT entry_id,source_json FROM closure_vector_payload
      WHERE lane=? AND owner_kind=? AND retired=0 AND owner_hash IS NOT NULL AND substr(entry_id,1,?)=?`)
            .all(lane, lane, prefix.length, prefix) as Array<{
            entry_id: string;
            source_json: string;
          }>
        )
          .filter((row) => !documentParseRowOwned(row.source_json, namespace, job.sourceId))
          .map((row) => row.entry_id),
      );
      const ownsRow = (value: string | null, id: string) =>
        documentParseRowOwned(value, namespace, job.sourceId) ||
        (value === null && id.startsWith(prefix) && !foreignPayloadAddresses.has(id));
      const inventorySnapshot = {
        ...snapshot,
        documentParseInventory: structuredClone(artifact.pages),
      };
      const prepared = await prepareWriterVectors(
        source,
        VECTOR_POLICIES.documentParse,
        assemblyHash,
        items,
      );
      try {
        // GLOBAL numeric publish checks this exact retained observation and the
        // HELD action inside this synchronous transaction before it can commit.
        // Entry writes/triggers below are SQL-only and roll back on that refusal.
        // Empty/pending publication has no numeric publish gate, so check it here.
        if (lane === 'entry') retained.assertCurrent();
        db.transaction(() => {
          if (lane === 'entry' || !items.length || !prepared.vectors) prepared.assertCurrent();
          if (lane === 'entry') retained.assertCurrent();
          const previous = (
            lane === 'entry'
              ? db
                  .prepare(`SELECT ${column} AS id,source_proof_json FROM ${table}
          WHERE source_kind='document_parse' AND project_id=?
          AND (CASE WHEN json_valid(source_proof_json) THEN json_extract(source_proof_json,'$.documentParse.sourceId') END=?
          OR substr(${column},1,?)=?)`)
                  .all(projectId, job.sourceId, prefix.length, prefix)
              : db
                  .prepare(`SELECT ${column} AS id,source_proof_json FROM ${table} WHERE source_kind='document_parse'
          AND (CASE WHEN json_valid(source_proof_json) THEN json_extract(source_proof_json,'$.documentParse.sourceId') END=?
          OR substr(${column},1,?)=?)`)
                  .all(job.sourceId, prefix.length, prefix)
          ) as Array<{ id: string; source_proof_json: string | null }>;
          for (const row of previous)
            if (ownsRow(row.source_proof_json, row.id) && !idSet.has(row.id)) {
              db.prepare(`DELETE FROM ${table} WHERE ${column}=?`).run(row.id);
            }
          for (const [index, id] of ids.entries()) {
            const existing = db
              .prepare(
                `SELECT source_kind,source_proof_json${lane === 'entry' ? ',project_id' : ''} FROM ${table} WHERE ${column}=?`,
              )
              .get(id) as
              | { source_kind: string; source_proof_json: string | null; project_id?: string }
              | undefined;
            if (
              existing &&
              (existing.source_kind !== 'document_parse' ||
                !ownsRow(existing.source_proof_json, id) ||
                (lane === 'entry' && existing.project_id !== projectId))
            )
              fail('entry-identity-collision');
            const body = index === 0 ? '' : items[index - 1]!.text;
            const numeric = index > 0 && prepared.vectors !== null;
            const values = [
              id,
              getMaterialRow(job.sourceId)!.name,
              body,
              numeric ? assemblyHash : null,
              numeric ? prepared.modelId : null,
              numeric ? prepared.vectors![index - 1]!.length : null,
              JSON.stringify(index === 0 ? inventorySnapshot : snapshot),
            ];
            if (lane === 'entry')
              db.prepare(`INSERT INTO closure_entry(entry_id,name,body_text,content_hash,model,dim,source_proof_json,
            project_id,entry_type,source_kind,visibility,index_text) VALUES(?,?,?,?,?,?,?,?,'material','document_parse','known',?)
            ON CONFLICT(entry_id) DO UPDATE SET name=excluded.name,body_text=excluded.body_text,content_hash=excluded.content_hash,
            model=excluded.model,dim=excluded.dim,source_proof_json=excluded.source_proof_json,index_text=excluded.index_text`).run(
                ...values,
                projectId,
                body,
              );
            else
              db.prepare(`INSERT INTO closure_craft_entry(craft_id,name,body_text,content_hash,model,dim,source_proof_json,
            craft_type,source_kind,rating_scope) VALUES(?,?,?,?,?,?,?,'material','document_parse','general') ON CONFLICT(craft_id) DO UPDATE SET
            name=excluded.name,body_text=excluded.body_text,content_hash=excluded.content_hash,model=excluded.model,dim=excluded.dim,
            source_proof_json=excluded.source_proof_json,rating_scope=excluded.rating_scope`).run(
                ...values,
              );
          }
          prepared.publish(assemblyHash);
        })();
        // Exact SQL and native readback, through the same current-proof reader used by retrieval.
        if (lane === 'craft' && (!items.length || prepared.vectors)) {
          if (
            !(await hasCurrentGlobalDocumentParseVectors(
              inventoryId,
              items.map((item) => item.entryId),
            ))
          )
            fail('numeric-readback-unavailable');
        } else if ((await qualifyWriterEntries(lane, ids)).length !== ids.length)
          fail('source-readback-unavailable');
        // GLOBAL's final prepared check includes this retained witness after the
        // native await and the synchronous exact SQL/body/proof checks below.
        if (lane === 'entry') retained.assertCurrent();
        for (const id of ids) {
          const row = db
            .prepare(`SELECT source_proof_json,body_text FROM ${table} WHERE ${column}=?`)
            .get(id) as { source_proof_json: string; body_text: string } | undefined;
          const expected = expectedBodies.get(id)!;
          if (
            !row ||
            row.body_text !== expected ||
            vectorDigest(JSON.parse(row.source_proof_json)) !==
              vectorDigest(id === inventoryId ? inventorySnapshot : snapshot)
          )
            fail('sql-readback-mismatch');
        }
        if (items.length && !prepared.vectors)
          fail('not-ready:' + (prepared.reason ?? 'numeric-resource-unavailable'));
        for (const item of lane === 'entry' ? items : []) {
          if (
            !(await hasCurrentVectorProjection(lane, item.entryId, VECTOR_POLICIES.documentParse))
          )
            fail('numeric-readback-unavailable');
          retained.assertCurrent();
        }
        if (projection.unsupported) fail('region-or-block-resource-unavailable');
        prepared.assertCurrent();
        if (lane === 'entry') retained.assertCurrent();
      } finally {
        prepared.dispose();
      }
    },
  };
}
