import { createHash, randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import {
  closeSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  writeFileSync,
  type BigIntStats,
} from 'node:fs';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import path from 'node:path';
import type Database from 'better-sqlite3';
import {
  foldPathForDenyOrKey,
  sameSourceRevision,
  sourceLifecycleRefSchema,
  type SourceRef,
  type SourceQualification,
  type SourceWorkIdentity,
} from '@closure/shared-contracts';
import type {
  DecodedImageLease,
  EmbeddingDimension,
  EmbeddingInput,
  EmbeddingRequestContext,
  GlobalMaterialEmbeddingPort,
} from '../model/localEmbedding/types';
import {
  createRecipe,
  describeEmbeddingRecipe,
  EMBEDDING_POLICY,
  prepareInputs,
  MAX_RETAINED_RGB_BYTES,
  MAX_RGB_PIXELS,
} from '../model/localEmbedding/recipe';
import {
  normalizeRemoteEmbeddingDescriptor,
  REMOTE_EMBEDDING_REQUEST_TIMEOUT_MS,
  type RemoteEmbeddingDescriptor,
} from '../model/remoteEmbeddingProvider';
import { version as applicationVersion } from '../../package.json';
import type { RetrievalQuerySession } from './retrievalQuerySession';
import { SqliteVecVectorStore } from './sqliteVecVectorStore';
import {
  prepareVectorBatch,
  probeProjectionSpaceEquivalence,
  type VectorBatchResult,
} from './vectorMigration';
import {
  validateVector,
  vectorDigest,
  vectorPayloadKey,
  vectorBindingSchema,
  vectorPayloadSchema,
  type VectorBinding,
  type VectorCandidate,
  type VectorPayload,
  type VectorStore,
} from './vectorStore';
import { getDb, openManagedSqliteDatabase } from './index';
import { decodeMaterialChunkCraftId } from './materialIndexer';
import type {
  GlobalMaterialDerivedIndexAction,
  GlobalMaterialDerivedIndexInput,
} from '../runtime/piDurable/globalMaterialOwner';
import { getProjectById } from './projectRepository';
import { getLogger } from '../logger';
import { LOCAL_EXECUTE_PENDING_LIMIT, type LocalResources } from '../runtime/localResources';
import { registeredAssetEntryId } from './registeredAssetIdentity';
import {
  expectedVectorKinds,
  getNonBlockingVectorBackfillMode,
  hasStoredVectorProjectionMetadata,
  isSkipVectorEmbedMode,
  maybeRunVectorColdStartHook,
  VECTOR_POLICIES,
  type VectorPolicy,
} from './vectorColdStartGate';
import type { VectorGenerationAdmission, CapturedVectorGenerationInputs } from './vectorRebuild';
import {
  IMAGE_ASSET_PREPROCESSING,
  readImageAssetFile,
  type ImageAssetFileIdentity,
} from '../fs/imageAssetSource';
import type {
  DocumentParseIndexInventory,
  DocumentParseIndexProof,
  DocumentParseIndexRead,
  DocumentParseIndexObservation,
  createDocumentParseIndexConsumer,
} from './documentParseIndexConsumer';
export type { VectorGenerationAdmission } from './vectorRebuild';
export {
  runWithoutVectorColdStartWait,
  VECTOR_POLICIES,
  type VectorPolicy,
} from './vectorColdStartGate';

type Descriptor =
  | (ReturnType<typeof describeEmbeddingRecipe> & { readonly mode?: 'local' })
  | RemoteEmbeddingDescriptor;
/** Common publication receipt only. Local providers retain their richer frozen result. */
export interface VectorEmbeddingResult {
  projectId: string;
  requestId: string;
  indexGeneration: string;
  selectionRevision: string;
  recipe: { readonly id: string };
  vectors: number[][];
}
export interface VectorEmbeddingProvider {
  readonly descriptor: Descriptor;
  embed(
    context: EmbeddingRequestContext,
    inputs: readonly EmbeddingInput[],
    session?: RetrievalQuerySession,
  ): Promise<VectorEmbeddingResult>;
}
export interface VectorIntegrationOwner {
  directory: string;
  provider: VectorEmbeddingProvider;
  selectionRevision: string;
  assertCurrent(): void;
  unload(): Promise<void>;
  resources: LocalResources;
  decodeImage?(context: EmbeddingRequestContext, bytes: Uint8Array): Promise<DecodedImageLease>;
  documentParseIndexRead?: DocumentParseIndexRead;
  embedGlobalMaterial?: GlobalMaterialEmbeddingPort;
  indexDocumentParseArtifact?: ReturnType<typeof createDocumentParseIndexConsumer>['indexArtifact'];
  cancelProject?(projectId: string, reason?: unknown): void;
}
type Preparation = {
  bindingKey: string;
  keys: Set<string>;
  rgbReservation: number;
  dispose?: () => void;
};
type Host = {
  owner: VectorIntegrationOwner;
  selectionRevision: string;
  generationId?: string;
  accepting: boolean;
  cancellation: AbortController;
  retirement?: Promise<void>;
  retirementFailed?: boolean;
  unloaded?: boolean;
  stores: Map<string, Promise<VectorStore>>;
  operations: Set<Promise<unknown>>;
  preparations: Set<Preparation>;
  invalidStores: Set<string>;
  deletionFence: object;
  deleting: number;
};
let host: Host | undefined;
// The App still owns this shared pool when retirement leaves no provider (e.g. FTS-only).
let detachedResources: LocalResources | undefined;
let closing:
  | {
      beforeSharedSeal?: () => Promise<void>;
      operation: Promise<void>;
      retry?: boolean;
      nativeJoined?: boolean;
    }
  | undefined;
let localColdStartHook: ((signal?: AbortSignal) => Promise<boolean>) | undefined;
export function setVectorIntegrationColdStartHook(
  hook?: (signal?: AbortSignal) => Promise<boolean>,
): void {
  localColdStartHook = hook;
}
type Target = {
  host: Host;
  old?: Host;
  db?: Database.Database;
  inputs?: CapturedVectorGenerationInputs;
  business?: { materials: Set<string>; parserPrefixes: Set<string> };
  baseline?: string;
  state: VectorGenerationReceipt['state'];
  error?: string;
  cleanupError?: string;
  admission: VectorGenerationAdmission;
  expected: Map<string, Set<string>>;
  readbackDigests: Map<string, string>;
  guards: Set<() => boolean>;
  actionGuards: Set<() => void>;
  failures: string[];
  readback: number;
  build: Promise<VectorGenerationReceipt>;
  disposal?: Promise<void>;
  activation?: Promise<VectorGenerationReceipt>;
  detachSignal?: () => void;
  committed: boolean;
};
let target: Target | undefined;
const targetWriter = new AsyncLocalStorage<Target>();
const globalMaterialWriter = new AsyncLocalStorage<{
  action: GlobalMaterialDerivedIndexAction;
  modelOwner: GlobalMaterialDerivedIndexInput['modelOwner'];
}>();
export function bindGlobalMaterialDerivedIndexModelOwner(
  action: GlobalMaterialDerivedIndexAction,
  modelOwner: GlobalMaterialDerivedIndexInput['modelOwner'],
): GlobalMaterialDerivedIndexAction {
  return Object.freeze({
    ...action,
    execute<T>(work: () => Promise<T>): Promise<T> {
      return action.execute(() => globalMaterialWriter.run({ action, modelOwner }, work));
    },
  });
}
export function runGlobalMaterialDerivedIndex<T>(
  action: GlobalMaterialDerivedIndexAction,
  work: () => Promise<T>,
): Promise<T> {
  return action.execute(work);
}
export function vectorWriterDb(): Database.Database {
  return targetWriter.getStore()?.db ?? getDb();
}
export function isTargetVectorWriter(): boolean {
  return targetWriter.getStore() !== undefined;
}
export function readVectorOriginal<T>(read: () => T): T {
  return targetWriter.exit(read);
}
function writerHost(): Host | undefined {
  return targetWriter.getStore()?.host ?? host;
}
function newHost(owner: VectorIntegrationOwner, generationId?: string): Host {
  return {
    owner,
    selectionRevision: owner.selectionRevision,
    generationId,
    accepting: true,
    cancellation: new AbortController(),
    stores: new Map(),
    operations: new Set(),
    preparations: new Set(),
    invalidStores: new Set(),
    deletionFence: {},
    deleting: 0,
  };
}

const projectEmbedControllers = new Map<string, AbortController>();

function projectEmbedSignal(projectId: string): AbortSignal {
  let controller = projectEmbedControllers.get(projectId);
  if (!controller || controller.signal.aborted) {
    controller = new AbortController();
    projectEmbedControllers.set(projectId, controller);
  }
  return controller.signal;
}

export function cancelProjectVectorWork(projectId: string, reason?: unknown): void {
  if (!projectId) return;
  const controller = projectEmbedControllers.get(projectId);
  if (controller) {
    projectEmbedControllers.delete(projectId);
    controller.abort(reason ?? new Error('vector-integration/project-cancelled'));
  }
  try {
    host?.owner.cancelProject?.(projectId, reason);
  } catch {
    // Best-effort cancellation on project teardown/switch.
  }
}

export interface VectorGenerationReceipt {
  readonly targetGenerationId: string;
  readonly selectedTargetRevision: string;
  readonly activeGenerationId: string | null;
  readonly activeSelectionRevision: string | null;
  readonly state:
    | 'preparing'
    | 'qualified'
    | 'activating'
    | 'active'
    | 'closing'
    | 'failed'
    | 'cancelled'
    | 'disposed'
    | 'cleanup-failed';
  readonly activationCommitted: boolean;
  readonly originalUnits: number;
  readonly readbackPayloads: number;
  readonly admission: VectorGenerationAdmission;
  readonly excludedScopes: readonly string[];
  readonly error?: string;
  readonly cleanupError?: string;
}
export interface TargetVectorGeneration {
  readonly receipt: VectorGenerationReceipt;
  readonly ready: Promise<VectorGenerationReceipt>;
  /** Exactly one activation; callers must await OLD retirement/physical exit. */
  activate(): Promise<VectorGenerationReceipt>;
  /** Cancels and joins the owned target; never seals the App's shared pool. */
  dispose(): Promise<void>;
}
function targetReceipt(value: Target): VectorGenerationReceipt {
  return {
    targetGenerationId: value.host.generationId!,
    selectedTargetRevision: value.host.selectionRevision,
    activeGenerationId: host?.generationId ?? (host ? `installed:${host.selectionRevision}` : null),
    activeSelectionRevision: host?.selectionRevision ?? null,
    state: value.state,
    activationCommitted: value.committed,
    originalUnits: value.inputs?.originalUnits ?? 0,
    readbackPayloads: value.readback,
    admission: structuredClone(value.admission),
    excludedScopes: [
      'unlisted-projects-global-materials-and-craft-originals:not-admitted',
      ...(value.admission.globalMaterials ?? [])
        .filter((input) => !input.documentParse)
        .map(
          (input) => `global/material/${input.source.sourceId}/retained-parsed-jobs:not-admitted`,
        ),
    ],
    ...(value.error ? { error: value.error } : {}),
    ...(value.cleanupError ? { cleanupError: value.cleanupError } : {}),
  };
}
export function pendingVectorGeneration(): VectorGenerationReceipt | undefined {
  return target && targetReceipt(target);
}
/** Exact published object identity, including a committed owner awaiting OLD
 * exit or fail-closed cleanup. This is not a readiness/availability claim. Main
 * uses it to distinguish desired-config ABA from the actually published owner. */
export function publishedVectorIntegrationOwner(): VectorIntegrationOwner | undefined {
  return host?.owner;
}
function assertTarget(value: Target): void {
  if (target !== value || closing || value.old !== host || !value.host.accepting)
    throw new Error('vector-generation/admission-changed');
  assertHost(value.host, normalizeDescriptor(value.host.owner.provider.descriptor));
  for (const guard of value.actionGuards) guard();
  for (const guard of value.guards)
    if (!guard()) throw new Error('vector-generation/source-changed');
}
function globalMaterialMembership(
  admission: VectorGenerationAdmission,
  parsed: boolean,
): Set<string> {
  return new Set(
    (admission.globalMaterials ?? [])
      .filter((input) => !parsed || input.documentParse)
      .map((input) =>
        vectorDigest({
          sourceId: input.source.sourceId,
          scope: input.source.globalMaterialOwner?.scope ?? null,
          ...(parsed ? { jobId: input.documentParse!.jobId } : {}),
        }),
      ),
  );
}
function admittedGlobalMaterial(
  ref: SourceRef,
  members: ReadonlySet<string>,
  jobId?: string,
): boolean {
  return (
    ref.work.namespace === 'global' &&
    ref.domain === 'material' &&
    !!ref.globalMaterialOwner &&
    members.has(
      vectorDigest({
        sourceId: ref.sourceId,
        scope: ref.globalMaterialOwner.scope,
        ...(jobId === undefined ? {} : { jobId }),
      }),
    )
  );
}
function admittedGlobalProof(
  json: string | null,
  members: ReadonlySet<string>,
  parsed: boolean,
  exactJob = true,
): boolean {
  if (!json) return false;
  let source: Partial<SourceSnapshot>;
  try {
    source = JSON.parse(json);
  } catch {
    return false;
  }
  if (
    !source ||
    source.work?.namespace !== 'global' ||
    !Array.isArray(source.refs) ||
    source.refs.length !== 1
  )
    return false;
  const ref = sourceLifecycleRefSchema.safeParse(source.refs[0]);
  if (
    !ref.success ||
    !admittedGlobalMaterial(
      ref.data,
      members,
      parsed && exactJob ? (source.documentParse?.jobId ?? '') : undefined,
    )
  )
    return false;
  return (
    !parsed || documentParseRowOwned(json, ref.data.globalMaterialOwner!.scope, ref.data.sourceId)
  );
}
function cleanupMembership(value: Target): Set<string> {
  return new Set(
    (value.inputs?.globalMaterials ?? []).flatMap((input) =>
      input.lineage.namespaces.map((scope) =>
        vectorDigest({ sourceId: input.source.refs[0]!.sourceId, scope }),
      ),
    ),
  );
}
function globalBusinessAddress(id: string, parsed: boolean, value: Target): boolean {
  if (!parsed) {
    const decoded = decodeMaterialChunkCraftId(id);
    return !!decoded && !!value.business?.materials.has(decoded.materialId);
  }
  return !!value.business?.parserPrefixes.has(id.slice(0, id.lastIndexOf(':') + 1));
}
function previousGlobalEntries(
  db: Database.Database,
  value: Target,
): Array<Record<string, unknown>> {
  const members = cleanupMembership(value);
  const payloads = db
    .prepare(
      "SELECT entry_id,source_json,policy,owner_hash FROM closure_vector_payload WHERE lane='craft' AND owner_kind='craft' AND retired=0 AND owner_hash IS NOT NULL",
    )
    .all() as Array<{ entry_id: string; source_json: string; policy: string; owner_hash: string }>;
  const byEntry = new Map<string, typeof payloads>();
  for (const payload of payloads) {
    const group = byEntry.get(payload.entry_id) ?? [];
    group.push(payload);
    byEntry.set(payload.entry_id, group);
  }
  return (
    db
      .prepare(
        "SELECT * FROM closure_craft_entry WHERE source_kind IN ('material_chunk','document_parse')",
      )
      .all() as Array<Record<string, unknown>>
  ).filter((row) => {
    const id = String(row.craft_id),
      parsed = row.source_kind === 'document_parse';
    if (!globalBusinessAddress(id, parsed, value)) return false;
    if (typeof row.source_proof_json === 'string')
      return admittedGlobalProof(row.source_proof_json, members, parsed, false);
    if (row.source_proof_json !== null) return false;
    const lineage = byEntry.get(id) ?? [],
      policy = parsed ? VECTOR_POLICIES.documentParse : VECTOR_POLICIES.materials;
    // A namespace-bearing parser address is an actual writer business identity.
    // Material addresses lack that namespace: a matching current owner payload is required.
    const owned = lineage.filter(
      (payload) =>
        payload.policy === policy &&
        payload.owner_hash === row.content_hash &&
        admittedGlobalProof(payload.source_json, members, parsed, false),
    );
    if (
      lineage.some((payload) => !admittedGlobalProof(payload.source_json, members, parsed, false))
    )
      return false;
    return parsed || owned.length > 0;
  });
}
function scopedGlobalMaterials(
  db: Database.Database,
  value: Target,
): Array<Record<string, unknown>> {
  return db
    .prepare(
      "SELECT * FROM closure_material WHERE scope='global' AND project_id IS NULL AND material_id IN (SELECT value FROM json_each(?)) ORDER BY material_id",
    )
    .all(
      JSON.stringify((value.admission.globalMaterials ?? []).map((input) => input.source.sourceId)),
    ) as Array<Record<string, unknown>>;
}
function syncGlobalMaterialState(db: Database.Database, value: Target): void {
  for (const row of scopedGlobalMaterials(value.db!, value)) {
    const changed = db
      .prepare(`UPDATE closure_material SET chapters_json=?,chunk_spans_json=?,quality_json=?,status=?,updated_at=?
      WHERE material_id=? AND scope='global' AND project_id IS NULL`)
      .run(
        row.chapters_json,
        row.chunk_spans_json,
        row.quality_json,
        row.status,
        row.updated_at,
        row.material_id,
      );
    if (changed.changes !== 1)
      throw new Error('vector-generation/global-material-publication-changed');
  }
}
function scopedRows(
  db: Database.Database,
  value: Target,
  table: 'closure_entry' | 'closure_craft_entry' | 'closure_craft_card',
): Array<Record<string, unknown>> {
  if (table === 'closure_entry')
    return db
      .prepare(
        'SELECT * FROM closure_entry WHERE project_id IN (SELECT value FROM json_each(?)) ORDER BY entry_id',
      )
      .all(JSON.stringify(value.admission.projectIds)) as Array<Record<string, unknown>>;
  const ids =
    table === 'closure_craft_card'
      ? value.admission.craftCardIds
      : [
          ...value.admission.craftDocumentIds,
          ...value.admission.craftCardIds.map((id) => `card:${id}`),
        ];
  const selected = db
    .prepare(
      `SELECT * FROM ${table} WHERE ${table === 'closure_craft_card' ? 'card_id' : 'craft_id'} IN (SELECT value FROM json_each(?)) ORDER BY ${table === 'closure_craft_card' ? 'card_id' : 'craft_id'}`,
    )
    .all(JSON.stringify(ids)) as Array<Record<string, unknown>>;
  if (table === 'closure_craft_card' || !value.admission.globalMaterials?.length) return selected;
  const materialMembers = globalMaterialMembership(value.admission, false),
    parsedMembers = globalMaterialMembership(value.admission, true);
  const globals =
    db !== value.db
      ? previousGlobalEntries(db, value)
      : (
          db
            .prepare(
              "SELECT * FROM closure_craft_entry WHERE source_kind IN ('material_chunk','document_parse')",
            )
            .all() as Array<Record<string, unknown>>
        ).filter((row) =>
          admittedGlobalProof(
            typeof row.source_proof_json === 'string' ? row.source_proof_json : null,
            row.source_kind === 'document_parse' ? parsedMembers : materialMembers,
            row.source_kind === 'document_parse',
          ),
        );
  return [...new Map([...selected, ...globals].map((row) => [row.craft_id, row])).values()].sort(
    (left, right) => String(left.craft_id).localeCompare(String(right.craft_id)),
  );
}
function scopedPayloads(
  db: Database.Database,
  value: Target,
  previous = db !== value.db,
): Projection[] {
  const selected = db
    .prepare(`SELECT * FROM closure_vector_payload WHERE
    (owner_kind='entry' AND json_extract(binding_json,'$.work.registryId') IN (SELECT value FROM json_each(?)))
    OR (owner_kind='craft' AND entry_id IN (SELECT value FROM json_each(?)))
    OR (owner_kind='claim' AND entry_id IN (SELECT value FROM json_each(?))) ORDER BY payload_key`)
    .all(
      JSON.stringify(value.admission.projectIds),
      JSON.stringify(value.admission.craftDocumentIds),
      JSON.stringify(value.admission.craftCardIds.map((id) => `card:${id}`)),
    ) as Projection[];
  if (!value.admission.globalMaterials?.length) return selected;
  const materialMembers = globalMaterialMembership(value.admission, false),
    parsedMembers = globalMaterialMembership(value.admission, true);
  const previousMembers = previous ? cleanupMembership(value) : undefined;
  const globals = (
    db
      .prepare(`SELECT * FROM closure_vector_payload WHERE owner_kind='craft' AND lane='craft'
    AND json_extract(binding_json,'$.work.namespace')='global' AND policy IN (?,?)`)
      .all(VECTOR_POLICIES.materials, VECTOR_POLICIES.documentParse) as Projection[]
  ).filter(
    (row) =>
      globalBusinessAddress(row.entry_id, row.policy === VECTOR_POLICIES.documentParse, value) &&
      admittedGlobalProof(
        row.source_json,
        previousMembers ??
          (row.policy === VECTOR_POLICIES.documentParse ? parsedMembers : materialMembers),
        row.policy === VECTOR_POLICIES.documentParse,
        !previous,
      ),
  );
  return [...new Map([...selected, ...globals].map((row) => [row.payload_key, row])).values()].sort(
    (left, right) => left.payload_key.localeCompare(right.payload_key),
  );
}

function publicationBaseline(db: Database.Database, value: Target): string {
  return vectorDigest([
    scopedRows(db, value, 'closure_entry'),
    scopedRows(db, value, 'closure_craft_entry'),
    scopedRows(db, value, 'closure_craft_card'),
    scopedPayloads(db, value),
    scopedSettingLinks(db, value),
    scopedGlobalMaterials(db, value),
  ]);
}
function scopedSettingLinks(db: Database.Database, value: Target): Array<Record<string, unknown>> {
  return db
    .prepare(`SELECT * FROM closure_relation WHERE source='setting_link'
    AND project_id IN (SELECT value FROM json_each(?)) ORDER BY project_id,relation_id`)
    .all(JSON.stringify(value.admission.projectIds)) as Array<Record<string, unknown>>;
}
function syncWriterProjection(
  db: Database.Database,
  value: Target,
  table: 'closure_entry' | 'closure_craft_entry',
  key: string,
): void {
  const next = scopedRows(value.db!, value, table),
    retained = new Set(next.map((row) => row[key]));
  // The publication baseline is checked in this transaction. Only rows actually
  // removed by the admitted original writers disappear from the live projection.
  const previous = scopedRows(db, value, table),
    owned = new Set(previous.map((row) => row[key]));
  for (const row of previous)
    if (!retained.has(row[key])) db.prepare(`DELETE FROM ${table} WHERE ${key}=?`).run(row[key]);
  for (const row of next) {
    if (!owned.has(row[key]) && db.prepare(`SELECT 1 FROM ${table} WHERE ${key}=?`).get(row[key])) {
      throw new Error('vector-generation/foreign-projection-identity-collision');
    }
    upsertProjection(db, table, row, key);
  }
}
function retainRollbackGeneration(db: Database.Database, value: Target): void {
  const rows = scopedPayloads(db, value).filter((row) => !row.retired && row.owner_hash !== null);
  if (!rows.length) return;
  const size =
    Number(db.pragma('page_count', { simple: true })) *
    Number(db.pragma('page_size', { simple: true }));
  if (size > value.admission.maxSnapshotBytes)
    throw new Error('vector-generation/rollback-snapshot-budget');
  const bytes = db.serialize();
  if (bytes.length > value.admission.maxSnapshotBytes)
    throw new Error('vector-generation/rollback-snapshot-budget');
  bytes[18] = 1;
  bytes[19] = 1;
  // Main supplies one fixed storage root across unload/reload. With no resident
  // owner this is a capture location, not proof of a historical producer identity.
  const vectorDirectory = value.old?.owner.directory ?? value.host.owner.directory;
  const directory = path.join(vectorDirectory, 'rollback');
  mkdirSync(directory, { recursive: true });
  const file = path.join(directory, value.host.generationId! + '.sqlite');
  writeFileSync(file, bytes, { flag: 'wx' });
  const digest = vectorDigest(bytes);
  if (vectorDigest(readFileSync(file)) !== digest)
    throw new Error('vector-generation/rollback-snapshot-readback');
  const capture = {
    applicationVersion,
    vectorDirectory,
    directoryBasis: value.old
      ? 'resident-owner-root'
      : 'activation-owner-root-historical-location-unobserved',
    residentOwner: value.old
      ? {
          selectionRevision: value.old.selectionRevision,
          sessionGenerationId: value.old.generationId ?? null,
          descriptor: normalizeDescriptor(value.old.owner.provider.descriptor),
        }
      : null,
  };
  for (const row of rows) {
    // A residency/session label is not the stored generation. The exact original
    // binding is authoritative, even after cold restore or a normal unload.
    const context = JSON.stringify({
      capture,
      retainedBinding: JSON.parse(row.binding_json) as VectorBinding,
      producerIdentity: 'unobserved',
      databaseSnapshot: { file, bytes: bytes.length, digest },
    });
    db.prepare(
      'UPDATE closure_vector_payload SET retired=1,rollback_json=? WHERE payload_key=?',
    ).run(context, row.payload_key);
  }
}
async function readTarget(value: Target): Promise<Projection[]> {
  assertTarget(value);
  if (value.failures.length)
    throw new Error(`vector-generation/writer-failed:${value.failures.join(';')}`);
  if (value.host.preparations.size) throw new Error('vector-generation/preparations-not-disposed');
  const rows = scopedPayloads(value.db!, value).filter(
    (row) => !row.retired && row.owner_hash !== null,
  );
  const expected = new Set([...value.expected.values()].flatMap((keys) => [...keys]));
  if (
    rows.length !== expected.size ||
    rows.length > value.admission.maxPayloads ||
    rows.some((row) => !expected.has(row.payload_key))
  )
    throw new Error('vector-generation/incomplete-publication');
  for (const row of rows) {
    const binding = JSON.parse(row.binding_json) as VectorBinding,
      payload = JSON.parse(row.payload_json) as VectorPayload;
    const descriptor = value.host.owner.provider.descriptor;
    if (
      row.effect_error ||
      binding.spaceId !== space(descriptor, row.policy) ||
      binding.dimension !== descriptor.dimension ||
      vectorPayloadKey(binding, payload) !== row.payload_key ||
      !(await qualifiedProjection(row))
    )
      throw new Error('vector-generation/unqualified-projection');
    const record = (await (await storeFor(value.host, binding)).get([row.payload_key])).get(
      row.payload_key,
    );
    assertTarget(value);
    if (
      !record ||
      vectorDigest(record.payload) !== vectorDigest(payload) ||
      vectorDigest(record.vector) !== value.readbackDigests.get(row.payload_key)
    )
      throw new Error('vector-generation/readback-mismatch');
    validateVector(record.vector, binding.dimension);
  }
  if (
    JSON.stringify(
      scopedPayloads(value.db!, value).filter((row) => !row.retired && row.owner_hash !== null),
    ) !== JSON.stringify(rows)
  )
    throw new Error('vector-generation/readback-raced');
  value.readback = rows.length;
  return rows;
}
function upsertProjection(
  db: Database.Database,
  table: 'closure_entry' | 'closure_craft_entry' | 'closure_vector_payload' | 'closure_relation',
  row: Record<string, unknown>,
  key: string,
): void {
  // Column names are trusted existing SQLite schema, not renderer/config input.
  const columns = (db.pragma(`table_info(${table})`) as Array<{ name: string }>).map(
    (column) => column.name,
  );
  const names = columns.map((column) => `"${column}"`);
  db.prepare(
    `INSERT INTO ${table}(${names.join(',')}) VALUES(${columns.map(() => '?').join(',')}) ON CONFLICT(${key}) DO UPDATE SET ${columns
      .filter((column) => column !== key)
      .map((column) => `"${column}"=excluded."${column}"`)
      .join(',')}`,
  ).run(...columns.map((column) => row[column]));
}
async function disposeTarget(value: Target): Promise<void> {
  if (value.committed) {
    // SQL and the active pointer already committed. Retry only the unfinished
    // old-owner/private-snapshot cleanup; never replay publication or dispose LIVE.
    if (value.old) await retireHost(value.old);
    value.db?.close();
    value.db = undefined;
    value.detachSignal?.();
    value.cleanupError = undefined;
    value.state = 'active';
    if (target === value) target = undefined;
    return;
  }
  if (value.disposal) return value.disposal;
  value.disposal = Promise.resolve().then(async () => {
    let actionError: unknown;
    try {
      for (const guard of value.actionGuards) guard();
    } catch (error) {
      actionError = error;
    }
    try {
      // Stop/unload now, so a native owner can settle a running embed; waiting
      // for build first would deadlock shutdown on the very work it must cancel.
      const retirement = retireHost(value.host);
      const [, retired] = await Promise.allSettled([value.build, retirement]);
      if (retired.status === 'rejected') throw retired.reason;
      value.db?.close();
      value.db = undefined;
      value.detachSignal?.();
      if (value.state !== 'failed' && value.state !== 'cancelled') value.state = 'disposed';
      if (target === value) target = undefined;
    } catch (error) {
      value.cleanupError = String(error);
      value.state = 'cleanup-failed';
      throw error;
    }
    try {
      for (const guard of value.actionGuards) guard();
    } catch (error) {
      actionError ??= error;
    }
    if (actionError !== undefined) {
      // Revocation refuses execution, not cleanup. Keep the failed/cancelled
      // work receipt while reporting a successfully joined disposal as such.
      value.error = String(actionError);
      if (value.state !== 'cancelled') value.state = 'failed';
    }
    value.cleanupError = undefined;
  });
  const disposal = value.disposal;
  void disposal.catch(() => {
    if (value.disposal === disposal) value.disposal = undefined;
  });
  stopHost(value.host);
  return disposal;
}

/** Explicit bounded source admission, private SQL projection, immutable Lance
 * generation. Preparing this handle never retires or publishes over OLD. */
export function prepareTargetVectorGeneration(
  owner: VectorIntegrationOwner,
  admission: VectorGenerationAdmission,
  signal?: AbortSignal,
): TargetVectorGeneration {
  if (closing || target || host?.retirement || host?.retirementFailed)
    throw new Error('vector-generation/selection-busy');
  if (
    !path.isAbsolute(owner.directory) ||
    !owner.selectionRevision ||
    owner === host?.owner ||
    (host && owner.resources !== host.owner.resources) ||
    (detachedResources && owner.resources !== detachedResources)
  )
    throw new Error('vector-generation/explicit-distinct-owner-and-shared-pool-required');
  owner.assertCurrent();
  normalizeDescriptor(owner.provider.descriptor);
  if (
    !Number.isSafeInteger(admission.maxSnapshotBytes) ||
    admission.maxSnapshotBytes <= 0 ||
    !Number.isSafeInteger(admission.maxPayloads) ||
    admission.maxPayloads <= 0 ||
    (admission.globalMaterials === undefined &&
      [...admission.projectIds, ...admission.craftDocumentIds, ...admission.craftCardIds].length ===
        0) ||
    [admission.projectIds, admission.craftDocumentIds, admission.craftCardIds].some(
      (ids) => ids.some((id) => !id) || new Set(ids).size !== ids.length,
    )
  )
    throw new Error('vector-generation/bounded-admission-required');
  signal?.throwIfAborted();
  const value: Target = {
    host: newHost(owner, randomUUID()),
    old: host,
    state: 'preparing',
    admission: structuredClone(admission),
    expected: new Map(),
    readbackDigests: new Map(),
    guards: new Set(),
    actionGuards: new Set(),
    failures: [],
    readback: 0,
    build: undefined!,
    committed: false,
  };
  target = value;
  const cancel = () => {
    if (!value.committed) {
      value.state = 'cancelled';
      stopHost(value.host);
    }
  };
  signal?.addEventListener('abort', cancel, { once: true });
  value.build = Promise.resolve()
    .then(async () => {
      const rebuild = await import('./vectorRebuild');
      value.inputs = await rebuild.captureVectorGenerationInputs(value.admission);
      value.business = {
        materials: new Set(
          value.inputs.globalMaterials.map((input) => input.source.refs[0]!.sourceId),
        ),
        parserPrefixes: new Set(
          value.inputs.globalMaterials
            .filter((input) => input.documentParse)
            .flatMap((input) =>
              input.lineage.namespaces.map(
                (namespace) =>
                  'global:document-parse:' +
                  vectorDigest(namespace) +
                  ':' +
                  vectorDigest(input.source.refs[0]!.sourceId) +
                  ':',
              ),
            ),
        ),
      };
      assertTarget(value);
      const live = getDb();
      const size =
        Number(live.pragma('page_count', { simple: true })) *
        Number(live.pragma('page_size', { simple: true }));
      if (size > value.admission.maxSnapshotBytes)
        throw new Error('vector-generation/snapshot-budget');
      const bytes = live.serialize();
      if (bytes.length > value.admission.maxSnapshotBytes)
        throw new Error('vector-generation/snapshot-budget');
      // sqlite3_deserialize cannot use a WAL-mode image (SQLITE_CANTOPEN).
      // SQLite's documented remedy changes only this private serialized image:
      // https://www.sqlite.org/c3ref/deserialize.html . Never change live journal mode.
      bytes[18] = 1;
      bytes[19] = 1;
      value.db = openManagedSqliteDatabase(bytes, {
        enforceForeignKeys: Number(live.pragma('foreign_keys', { simple: true })) === 1,
        trackForShutdown: false,
      });
      value.db.pragma(
        `max_page_count=${Math.floor(value.admission.maxSnapshotBytes / Number(value.db.pragma('page_size', { simple: true })))}`,
      );
      value.baseline = publicationBaseline(live, value);
      // Target must prove every new vector. No accidental OLD-space reuse or
      // publication acknowledgement may make this generation look complete.
      for (const row of scopedPayloads(value.db, value, true))
        value.db
          .prepare('DELETE FROM closure_vector_payload WHERE payload_key=?')
          .run(row.payload_key);
      await targetWriter.run(value, async () => {
        await rebuild.rebuildTargetVectorSources(value.inputs!, {
          signal: value.host.cancellation.signal,
        });
        await value.inputs!.assertCurrent();
        await readTarget(value);
      });
      assertTarget(value);
      value.state = 'qualified';
      return targetReceipt(value);
    })
    .catch((error) => {
      value.error = String(error);
      if (value.state !== 'cancelled') value.state = 'failed';
      stopHost(value.host);
      throw error;
    });
  value.host.operations.add(value.build);
  void value.build.then(
    () => value.host.operations.delete(value.build),
    () => value.host.operations.delete(value.build),
  );
  // The cancellation listener remains until disposal or commit, including the
  // qualified-but-not-activated window.
  const detachSignal = () => signal?.removeEventListener('abort', cancel);
  value.detachSignal = detachSignal;
  const dispose = async () => {
    try {
      await disposeTarget(value);
    } finally {
      detachSignal();
    }
  };
  return {
    get receipt() {
      return targetReceipt(value);
    },
    ready: value.build,
    dispose,
    activate() {
      if (value.activation) return value.activation;
      value.activation = Promise.resolve()
        .then(async () => {
          await value.build;
          assertTarget(value);
          value.state = 'activating';
          const { withProjectLock } = await import('../fs/projectWriteLock');
          const lock = async (index: number): Promise<void> => {
            if (index < value.inputs!.projectPaths.length)
              return withProjectLock(value.inputs!.projectPaths[index]!, () => lock(index + 1));
            await targetWriter.run(value, async () => {
              await value.inputs!.assertCurrent();
              const rows = await readTarget(value);
              await value.inputs!.assertCurrent();
              assertTarget(value);
              const db = getDb();
              db.transaction(() => {
                assertTarget(value);
                value.inputs!.assertOriginalsCurrent();
                if (publicationBaseline(db, value) !== value.baseline)
                  throw new Error('vector-generation/publication-cas-changed');
                retainRollbackGeneration(db, value);
                syncWriterProjection(db, value, 'closure_entry', 'entry_id');
                syncWriterProjection(db, value, 'closure_craft_entry', 'craft_id');
                syncGlobalMaterialState(db, value);
                // Publish source rows before their basis-dependent setting links.
                // Mention and all other producers keep their own relation rows.
                db.prepare(`DELETE FROM closure_relation WHERE source='setting_link'
                AND project_id IN (SELECT value FROM json_each(?))`).run(
                  JSON.stringify(value.admission.projectIds),
                );
                for (const row of scopedSettingLinks(value.db!, value))
                  upsertProjection(db, 'closure_relation', row, 'relation_id');
                // Claims retain the original card/source/updated_at. Only their
                // derived vector bookkeeping is copied from the actual writer.
                for (const row of scopedRows(value.db!, value, 'closure_craft_card'))
                  db.prepare(
                    'UPDATE closure_craft_card SET claim_model=?,claim_dim=? WHERE card_id=?',
                  ).run(row.claim_model, row.claim_dim, row.card_id);
                for (const row of scopedPayloads(db, value))
                  db.prepare('UPDATE closure_vector_payload SET retired=1 WHERE payload_key=?').run(
                    row.payload_key,
                  );
                for (const row of rows)
                  upsertProjection(
                    db,
                    'closure_vector_payload',
                    row as unknown as Record<string, unknown>,
                    'payload_key',
                  );
                // A synchronous SQLite hook/config update is also inside the CAS
                // boundary. A changed desired epoch rolls back every projection.
                assertTarget(value);
                value.inputs!.assertOriginalsCurrent();
              })();
              // No await separates source/SQL CAS commit, OLD admission fence and
              // the active pointer switch. Late OLD publishes now fail assertHost.
              host = value.host;
              value.committed = true;
              // A later choice cancels a preparation, never the owner whose
              // publication already committed. Main observes exact identity via
              // publishedVectorIntegrationOwner(), even before this Promise replies.
              detachSignal();
              // Abort listeners may synchronously re-enter Main's settings path.
              // Publish the exact owner/commit fact BEFORE invoking any listener.
              if (value.old) stopHost(value.old);
            });
          };
          await lock(0);
          // OLD unload MUST include actual owner exit; failure is an activated,
          // cleanup-failed receipt, never a claim that OLD was retained.
          if (value.old) await retireHost(value.old);
          if (closing) throw new Error('vector-generation/terminal-close-started');
          value.db!.close();
          value.db = undefined;
          value.state = 'active';
          if (target === value) target = undefined;
          detachSignal();
          return targetReceipt(value);
        })
        .catch((error) => {
          value.error = String(error);
          if (value.committed) {
            value.state = closing ? 'closing' : 'cleanup-failed';
            if (!closing) value.cleanupError = String(error);
            stopHost(value.host);
          } else if (value.state !== 'cancelled') value.state = 'failed';
          throw error;
        });
      value.host.operations.add(value.activation);
      void value.activation.then(
        () => value.host.operations.delete(value.activation!),
        () => value.host.operations.delete(value.activation!),
      );
      return value.activation;
    },
  };
}

export function installVectorIntegration(owner: VectorIntegrationOwner): void {
  if (closing) throw new Error('vector-integration/terminal-close-started');
  if (target || host !== undefined) throw new Error('vector-integration/owner-already-installed');
  if (!path.isAbsolute(owner.directory) || !owner.selectionRevision)
    throw new Error('vector-integration/explicit-owner-required');
  owner.assertCurrent();
  host = newHost(owner);
  detachedResources = undefined;
}
export function vectorIntegrationDescriptor(): Descriptor | undefined {
  return writerHost()?.owner.provider.descriptor;
}
export function vectorIntegrationAvailable(): boolean {
  return writerHost()?.accepting === true;
}
/** Operation isolation only: neither this witness nor the descriptor certifies native/model readiness. */
export function captureVectorIntegrationWitness(): (() => void) | undefined {
  const captured = writerHost();
  if (!captured) return undefined;
  if (!captured.accepting) throw new Error('vector-integration/admission-closed');
  const descriptor = normalizeDescriptor(captured.owner.provider.descriptor);
  assertHost(captured, descriptor);
  return () => assertHost(captured, descriptor);
}
function stopHost(captured: Host): void {
  captured.accepting = false;
  captured.cancellation.abort(new Error('vector-integration/admission-closed'));
}
export function stopVectorIntegrationAdmission(): void {
  if (host) stopHost(host);
  if (target) stopHost(target.host);
}
/** One captured unload/physical-settlement/handle-close operation; failures remain held. */
function retireHost(captured: Host): Promise<void> {
  if (captured.retirement) return captured.retirement;
  captured.retirement = Promise.resolve().then(async () => {
    const errors: unknown[] = [];
    try {
      if (!captured.unloaded) {
        await captured.owner.unload();
        captured.unloaded = true;
      }
    } catch (error) {
      errors.push(error);
    }
    await Promise.allSettled([...captured.operations]);
    // An explicit retry rejoins the same retained preparations, including a
    // failed SQL retirement or delivered lease release. No new resource opens.
    if (captured.retirementFailed)
      for (const preparation of [...captured.preparations]) {
        try {
          preparation.dispose?.();
        } catch (error) {
          errors.push(error);
        }
      }
    const openings = [...captured.stores.entries()];
    const stores = await Promise.allSettled(openings.map(([, opening]) => opening));
    for (const [index, store] of stores.entries()) {
      if (store.status === 'rejected') {
        errors.push(store.reason);
        continue;
      }
      try {
        store.value.close();
        const [key, opening] = openings[index]!;
        if (captured.stores.get(key) === opening) captured.stores.delete(key);
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length) throw new AggregateError(errors, 'vector-integration/retirement-incomplete');
    if (captured.preparations.size) throw new Error('vector-integration/preparations-not-disposed');
    captured.retirementFailed = false;
  });
  const retirement = captured.retirement;
  void retirement.catch(() => {
    if (captured.retirement === retirement) {
      captured.retirement = undefined;
      captured.retirementFailed = true;
    }
  });
  stopHost(captured);
  return retirement;
}
/** Destructive retirement only, AFTER the selection owner has qualified its target
 * generation. Preparing a target must not call this or mutate the healthy current host.
 * This neither stages/activates a target nor seals/drains a shared resource pool. */
export function retireVectorIntegration(expectedOwner: VectorIntegrationOwner): Promise<void> {
  if (closing) return Promise.reject(new Error('vector-integration/terminal-close-started'));
  if (target) return Promise.reject(new Error('vector-generation/selection-busy'));
  const captured = host;
  if (!captured || captured.owner !== expectedOwner)
    return Promise.reject(new Error('vector-integration/retirement-owner-mismatch'));
  return retireHost(captured).then(() => {
    if (closing) throw new Error('vector-integration/terminal-close-started');
    if (host === captured) {
      detachedResources = captured.owner.resources;
      host = undefined;
    }
  });
}
/** Terminal App close joins any retirement, then the native barrier, then final seal/drain. */
export function closeVectorIntegration(beforeSharedSeal?: () => Promise<void>): Promise<void> {
  if (closing) {
    if (closing.beforeSharedSeal !== beforeSharedSeal)
      return Promise.reject(new Error('vector-integration/close-barrier-changed'));
    if (!closing.retry) return closing.operation;
  }
  const nativeJoined = closing?.nativeJoined ?? false;
  const captured = host;
  const pending = target;
  const resources = captured?.owner.resources ?? pending?.host.owner.resources ?? detachedResources;
  const operation = Promise.resolve().then(async () => {
    const errors: unknown[] = [];
    if (pending) {
      // Activation cannot commit after the synchronous closing latch. If it
      // committed earlier, join its OLD retirement as well as the new host.
      const disposal = pending.committed ? undefined : disposeTarget(pending);
      await pending.activation?.catch(() => undefined);
      if (!pending.committed) {
        try {
          await disposal;
        } catch (error) {
          errors.push(error);
        }
      } else {
        if (pending.old) {
          try {
            await retireHost(pending.old);
          } catch (error) {
            errors.push(error);
          }
        }
        try {
          pending.db?.close();
          pending.db = undefined;
        } catch (error) {
          errors.push(error);
        }
      }
    }
    if (captured) {
      try {
        await retireHost(captured);
      } catch (error) {
        errors.push(error);
      }
    }
    try {
      if (!close.nativeJoined) {
        await beforeSharedSeal?.();
        close.nativeJoined = true;
      }
    } catch (error) {
      errors.push(error);
    }
    // Every physical/owner and native barrier must resolve positively before sealing.
    if (errors.length) throw new AggregateError(errors, 'vector-integration/close-incomplete');
    if (resources) {
      resources.seal();
      await resources.drain();
    }
    if (host === captured) host = undefined;
    if (target === pending) target = undefined;
    if (pending?.committed) pending.state = 'disposed';
    pending?.detachSignal?.();
    if (detachedResources === resources) detachedResources = undefined;
    closing = undefined;
  });
  const close = { beforeSharedSeal, operation, retry: false, nativeJoined };
  closing = close;
  void operation.catch(() => {
    if (closing === close) close.retry = true;
  });
  if (captured) stopHost(captured);
  if (pending) stopHost(pending.host);
  return operation;
}

export { initVectorProjection } from './vectorProjectionSchema';

export type VectorOriginal =
  | {
      kind: 'file';
      root: string;
      relative: string;
      digest: string;
      craftId?: string;
      sourceKind?: 'user' | 'bundled';
    }
  | { kind: 'asset'; projectId: string; id: string; value: string }
  | {
      kind: 'image-asset';
      projectId: string;
      id: string;
      value: string;
      relativePath: string;
      file: ImageAssetFileIdentity;
    }
  | { kind: 'creative-card'; id: string; value: string }
  | {
      kind: 'claim';
      id: string;
      condensed: string;
      allowAbsent?: boolean;
      previousCondensed?: string;
    }
  | { kind: 'craft-entry'; id: string; value: string };
type DerivedSnapshot = {
  domain: 'chapter-summary' | 'world-generation';
  projectId: string;
  sourceId: string;
  value: string;
};
type SourceSnapshot = {
  work: SourceWorkIdentity;
  projectPath: string;
  refs: SourceRef[];
  original?: VectorOriginal;
  derived: DerivedSnapshot[];
  documentParse?: DocumentParseIndexProof;
  documentParseInventory?: DocumentParseIndexInventory;
};
export type VectorSource = SourceSnapshot & { current(): boolean };

/** Caller supplies the actual current native namespace; persisted JSON never grants cleanup authority. */
export function documentParseRowOwned(
  value: string | null,
  namespace: DocumentParseIndexProof['namespace'],
  sourceId: string,
): boolean {
  if (!value) return false;
  let decoded: unknown;
  try {
    decoded = JSON.parse(value);
  } catch {
    return false;
  }
  if (!decoded || typeof decoded !== 'object') return false;
  const candidate = decoded as Partial<SourceSnapshot>,
    proof = candidate.documentParse;
  if (!proof || !candidate.work || !proof.namespace || proof.sourceId !== sourceId) return false;
  const ref = sourceLifecycleRefSchema.safeParse(proof.originalSourceRef);
  const work: SourceWorkIdentity =
    namespace.kind === 'project'
      ? { namespace: 'project', workId: namespace.workId, registryId: namespace.registryId }
      : { namespace: 'global' };
  return (
    ref.success &&
    ref.data.domain === 'material' &&
    ref.data.sourceId === sourceId &&
    typeof ref.data.revision === 'string' &&
    vectorDigest(proof.namespace) === vectorDigest(namespace) &&
    vectorDigest(candidate.work) === vectorDigest(work) &&
    vectorDigest(ref.data.work) === vectorDigest(work) &&
    (namespace.kind === 'project' ||
      vectorDigest(ref.data.globalMaterialOwner?.scope ?? null) === vectorDigest(namespace))
  );
}

interface OwnerRowMeta {
  readonly source_kind: string;
  readonly source_proof_json: string | null;
  readonly content_hash: string | null;
}
interface SourceReaderPassMemo {
  readonly projectById: Map<string, ReturnType<typeof getProjectById>>;
  readonly workIdentity: Map<
    string,
    ReturnType<typeof import('../fs/sourceObserver').resolveProjectWorkIdentity>
  >;
  readonly liveObs: Map<
    string,
    ReturnType<typeof import('../fs/sourceObserver').observeSourceLive>
  >;
  readonly derived: Map<string, string>;
  readonly fileDigest: Map<string, string | null>;
  readonly projectCards: Map<string, ReadonlyMap<string, string> | null>;
  readonly assetRow: Map<string, string>;
  readonly ownerRows: Map<string, OwnerRowMeta | null>;
  readonly proofResult: Map<
    string,
    { reader: (memo?: SourceReaderPassMemo) => boolean; ok: boolean; source?: SourceSnapshot }
  >;
  readonly observerPassCache:
    | ReturnType<typeof import('../fs/sourceObserver').createObserveSourceLivePassCache>
    | undefined;
  craftFilesById?: Map<
    string,
    ReturnType<typeof import('./craftKbPaths').listCraftMdFiles>[number]
  >;
}
interface SourceReaderPassMemoBox {
  current: SourceReaderPassMemo;
}
function createSourceReaderPassMemo(): SourceReaderPassMemo {
  return {
    projectById: new Map(),
    workIdentity: new Map(),
    liveObs: new Map(),
    derived: new Map(),
    fileDigest: new Map(),
    projectCards: new Map(),
    assetRow: new Map(),
    ownerRows: new Map(),
    proofResult: new Map(),
    observerPassCache: cachedObserverMod?.createObserveSourceLivePassCache(),
  };
}
let cachedObserverMod: typeof import('../fs/sourceObserver') | undefined;
let cachedNativeReceiptMod: typeof import('../runtime/nativeChapterSourceReceipt') | undefined;
let cachedMaterialIndexerMod: typeof import('./materialIndexer') | undefined;
let cachedCraftKbPathsMod: typeof import('./craftKbPaths') | undefined;
let cachedDocumentParseMod: typeof import('./documentParseIndexConsumer') | undefined;

interface DirInodeIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
}
interface OriginalFileStatCacheEntry {
  readonly dirChain: readonly DirInodeIdentity[];
  readonly fileDev: bigint;
  readonly fileIno: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
  readonly digest: string;
}
const originalFileStatCache = new Map<string, OriginalFileStatCacheEntry>();
const ORIGINAL_FILE_STAT_CACHE_MAX = 512;
/**
 * Racy-Write guard window (100ms covers Windows NTFS ~15.6ms file clock ticks).
 * Enforced on CACHE WRITE: hot files modified within this window are NEVER cached.
 */
const ORIGINAL_FILE_RACY_WRITE_GUARD_MS = 100;

function sameOriginalFileStat(
  a: {
    readonly dev: bigint;
    readonly ino: bigint;
    readonly size: bigint;
    readonly mtimeNs: bigint;
    readonly ctimeNs: bigint;
  },
  b: {
    readonly dev: bigint;
    readonly ino: bigint;
    readonly size: bigint;
    readonly mtimeNs: bigint;
    readonly ctimeNs: bigint;
  },
): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs
  );
}

/**
 * Walk every directory segment from `rawRoot` down to `rawFile` using `lstatSync`
 * to verify zero symlinks (root, intermediate directories, or leaf file) and
 * non-zero inodes on every component. Returns `null` if any segment is a symlink,
 * escapes `rawRoot`, has `nlink !== 1n`, or reports `ino === 0n` (FAT32/exFAT/SMB).
 */
function verifyContainedNoSymlinkChain(
  rawRoot: string,
  rawFile: string,
): { readonly dirChain: readonly DirInodeIdentity[]; readonly fileStat: BigIntStats } | null {
  const resolvedRoot = path.resolve(rawRoot);
  const resolvedFile = path.resolve(rawFile);
  const rel = path.relative(resolvedRoot, resolvedFile);
  if (!rel || rel === '.' || rel.startsWith('..') || path.isAbsolute(rel)) {
    return null;
  }
  const rootStat = lstatSync(resolvedRoot, { bigint: true });
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory() || rootStat.ino === 0n) {
    return null;
  }
  const dirChain: DirInodeIdentity[] = [{ dev: rootStat.dev, ino: rootStat.ino }];
  const segments = rel.split(path.sep);
  let cur = resolvedRoot;
  for (let i = 0; i < segments.length - 1; i += 1) {
    cur = path.join(cur, segments[i]!);
    const segStat = lstatSync(cur, { bigint: true });
    if (segStat.isSymbolicLink() || !segStat.isDirectory() || segStat.ino === 0n) {
      return null;
    }
    dirChain.push({ dev: segStat.dev, ino: segStat.ino });
  }
  const fileStat = lstatSync(resolvedFile, { bigint: true });
  if (
    fileStat.isSymbolicLink() ||
    !fileStat.isFile() ||
    fileStat.nlink !== 1n ||
    fileStat.ino === 0n
  ) {
    return null;
  }
  return { dirChain, fileStat };
}

function originalCurrent(
  snapshot: SourceSnapshot,
  allowCreate: boolean,
  selectedCraft?: { filePath: string; sourceKind: 'bundled' | 'user' },
  signal?: AbortSignal,
  memo?: SourceReaderPassMemo,
): boolean {
  const original = snapshot.original;
  signal?.throwIfAborted();
  if (!original) return snapshot.refs.length > 0;
  try {
    if (original.kind === 'file') {
      // A bundled install prefix is provenance; qualify only the current selected bundled original.
      const bundled = original.sourceKind === 'bundled' ? selectedCraft : undefined;
      if (original.sourceKind === 'bundled' && bundled?.sourceKind !== 'bundled') return false;
      signal?.throwIfAborted();
      const rawRoot = bundled ? path.dirname(bundled.filePath) : original.root;
      const rawFile = bundled?.filePath ?? path.resolve(rawRoot, original.relative);
      const resolvedRoot = path.resolve(rawRoot);
      const resolvedFile = path.resolve(rawFile);
      const cacheKey = `${foldPathForDenyOrKey(resolvedRoot)}\0${foldPathForDenyOrKey(resolvedFile)}`;
      if (memo && memo.fileDigest.has(cacheKey)) {
        const cached = memo.fileDigest.get(cacheKey);
        return cached !== null && cached === original.digest;
      }
      const statCached = originalFileStatCache.get(cacheKey);
      if (statCached !== undefined) {
        try {
          const verified = verifyContainedNoSymlinkChain(rawRoot, rawFile);
          if (
            verified !== null &&
            statCached.fileIno !== 0n &&
            verified.dirChain.length === statCached.dirChain.length &&
            verified.dirChain.every(
              (d, idx) =>
                d.dev === statCached.dirChain[idx]!.dev && d.ino === statCached.dirChain[idx]!.ino,
            ) &&
            sameOriginalFileStat(verified.fileStat, {
              dev: statCached.fileDev,
              ino: statCached.fileIno,
              size: statCached.size,
              mtimeNs: statCached.mtimeNs,
              ctimeNs: statCached.ctimeNs,
            }) &&
            Date.now() - Number(verified.fileStat.mtimeNs / 1_000_000n) >
              ORIGINAL_FILE_RACY_WRITE_GUARD_MS
          ) {
            originalFileStatCache.delete(cacheKey);
            originalFileStatCache.set(cacheKey, statCached);
            memo?.fileDigest.set(cacheKey, statCached.digest);
            return statCached.digest === original.digest;
          }
          originalFileStatCache.delete(cacheKey);
        } catch {
          originalFileStatCache.delete(cacheKey);
        }
      }
      const root = realpathSync(rawRoot);
      signal?.throwIfAborted();
      const file = realpathSync(bundled?.filePath ?? path.resolve(root, original.relative));
      signal?.throwIfAborted();
      const relative = path.relative(root, file);
      if (relative.startsWith('..') || path.isAbsolute(relative)) {
        originalFileStatCache.delete(cacheKey);
        memo?.fileDigest.set(cacheKey, null);
        return false;
      }
      signal?.throwIfAborted();
      const fd = openSync(file, 'r');
      let fdBefore: BigIntStats;
      let fdAfter: BigIntStats;
      let rawBytes: Buffer;
      try {
        fdBefore = fstatSync(fd, { bigint: true });
        signal?.throwIfAborted();
        rawBytes = readFileSync(fd);
        signal?.throwIfAborted();
        fdAfter = fstatSync(fd, { bigint: true });
      } finally {
        closeSync(fd);
      }
      signal?.throwIfAborted();
      const content = rawBytes.toString('utf8');
      const digest = vectorDigest(content);
      if (
        fdBefore.isFile() &&
        fdAfter.isFile() &&
        fdAfter.ino !== 0n &&
        BigInt(rawBytes.byteLength) === fdAfter.size &&
        sameOriginalFileStat(fdBefore, fdAfter) &&
        Date.now() - Number(fdAfter.mtimeNs / 1_000_000n) > ORIGINAL_FILE_RACY_WRITE_GUARD_MS
      ) {
        try {
          const verifiedAfter = verifyContainedNoSymlinkChain(rawRoot, rawFile);
          if (verifiedAfter !== null && sameOriginalFileStat(verifiedAfter.fileStat, fdAfter)) {
            originalFileStatCache.delete(cacheKey);
            if (originalFileStatCache.size >= ORIGINAL_FILE_STAT_CACHE_MAX) {
              const oldest = originalFileStatCache.keys().next().value;
              if (oldest !== undefined) originalFileStatCache.delete(oldest);
            }
            originalFileStatCache.set(cacheKey, {
              dirChain: verifiedAfter.dirChain,
              fileDev: fdAfter.dev,
              fileIno: fdAfter.ino,
              size: fdAfter.size,
              mtimeNs: fdAfter.mtimeNs,
              ctimeNs: fdAfter.ctimeNs,
              digest,
            });
          }
        } catch {
          // Best-effort post-read cache population; never affect verification result.
        }
      }
      memo?.fileDigest.set(cacheKey, digest);
      return digest === original.digest;
    }
    if (original.kind === 'asset') {
      signal?.throwIfAborted();
      const memoKey = memo ? `${original.projectId}\0${original.id}` : '';
      if (memo && memo.assetRow.has(memoKey)) {
        return memo.assetRow.get(memoKey) === original.value;
      }
      const row = getDb()
        .prepare(
          'SELECT asset_name, summary, asset_type FROM project_assets WHERE project_id=? AND asset_id=?',
        )
        .get(original.projectId, original.id);
      signal?.throwIfAborted();
      const serialized = JSON.stringify(row);
      memo?.assetRow.set(memoKey, serialized);
      return serialized === original.value;
    }
    if (original.kind === 'image-asset') {
      signal?.throwIfAborted();
      if (snapshot.work.namespace !== 'project' || snapshot.work.registryId !== original.projectId)
        return false;
      const row = getDb()
        .prepare(
          'SELECT asset_name, summary, asset_type, relative_path, version, asset_status, updated_at FROM project_assets WHERE project_id=? AND asset_id=?',
        )
        .get(original.projectId, original.id) as
        | { relative_path: string; asset_type: string }
        | undefined;
      signal?.throwIfAborted();
      if (
        !row ||
        row.asset_type !== 'image' ||
        row.relative_path !== original.relativePath ||
        JSON.stringify(row) !== original.value
      )
        return false;
      signal?.throwIfAborted();
      const identity = readImageAssetFile(snapshot.projectPath, original.relativePath).identity;
      signal?.throwIfAborted();
      return vectorDigest(identity) === vectorDigest(original.file);
    }
    if (original.kind === 'claim') {
      signal?.throwIfAborted();
      const row = getDb()
        .prepare('SELECT claim_json FROM closure_craft_card WHERE card_id=?')
        .get(original.id) as { claim_json: string } | undefined;
      signal?.throwIfAborted();
      const condensed = row
        ? (JSON.parse(row.claim_json) as { condensed?: string }).condensed
        : undefined;
      return row
        ? condensed === original.condensed ||
            (allowCreate && condensed === original.previousCondensed)
        : allowCreate && original.allowAbsent === true;
    }
    if (original.kind === 'craft-entry') {
      signal?.throwIfAborted();
      const current = craftEntryOriginal(original.id);
      signal?.throwIfAborted();
      return current === original.value;
    }
    return true; // Native creative-card equality is checked in sourceReader below.
  } catch {
    signal?.throwIfAborted();
    return false;
  }
}

function craftEntryOriginal(id: string): string {
  return JSON.stringify(
    getDb()
      .prepare(`SELECT card.category,card.term_id,card.title,card.claim_json,card.tags_json,card.teachings_json,
    card.dispute,card.status,card.reject_reason,card.confidence,card.created_at,card.updated_at,term.name AS term_name
    FROM closure_craft_card card LEFT JOIN closure_craft_term term ON term.term_id=card.term_id WHERE card.card_id=?`)
      .get(id),
  );
}
export function publishCraftEntrySourceProof(cardId: string, craftId: string): void {
  const source: SourceSnapshot = {
    work: { namespace: 'global' },
    projectPath: '',
    refs: [],
    derived: [],
    original: { kind: 'craft-entry', id: cardId, value: craftEntryOriginal(cardId) },
  };
  vectorWriterDb()
    .prepare('UPDATE closure_craft_entry SET source_proof_json=? WHERE craft_id=?')
    .run(JSON.stringify(source), craftId);
}

/** Explicit document role for distill/probe callers; this numeric result alone cannot publish an index. */
export async function embedVectorDocument(
  text: string,
  options: { projectId: string; generation: string; signal?: AbortSignal },
): Promise<number[] | null> {
  let captured = isSkipVectorEmbedMode() ? undefined : writerHost();
  if (
    await maybeRunVectorColdStartHook({
      shouldRun: !captured?.accepting && !closing && !target && !targetWriter.getStore(),
      hook: localColdStartHook,
      signal: options.signal,
      rethrowOnAbort: true,
    })
  )
    captured = writerHost();
  if (!captured?.accepting) return null;
  const descriptor = captured.owner.provider.descriptor,
    requestId = randomUUID();
  const deadline = AbortSignal.timeout(30_000);
  const signal = AbortSignal.any([
    captured.cancellation.signal,
    deadline,
    ...(options.signal ? [options.signal] : []),
  ]);
  const operation = captured.owner.provider.embed(
    {
      projectId: options.projectId,
      requestId,
      logicalQueryId: requestId,
      indexGeneration: options.generation,
      selectionRevision: captured.selectionRevision,
      priority: 'background',
      signal,
    },
    [{ kind: 'document', title: '', text }],
  );
  captured.operations.add(operation);
  let result: VectorEmbeddingResult;
  try {
    result = await operation;
  } finally {
    captured.operations.delete(operation);
  }
  assertHost(captured, descriptor);
  signal.throwIfAborted();
  if (
    result.recipe.id !== descriptor.recipeId ||
    result.requestId !== requestId ||
    result.projectId !== options.projectId ||
    result.indexGeneration !== options.generation ||
    result.selectionRevision !== captured.selectionRevision ||
    result.vectors.length !== 1
  )
    throw new Error('vector-integration/document-scope-mismatch');
  return validateVector(result.vectors[0]!, descriptor.dimension);
}

function buildSourceReaderWithDeps(
  snapshot: SourceSnapshot,
  allowCreate: boolean,
  signal: AbortSignal | undefined,
  deps: {
    observer: typeof import('../fs/sourceObserver');
    native?: typeof import('../runtime/nativeChapterSourceReceipt');
    material?: typeof import('./materialIndexer');
    craft?: typeof import('./craftKbPaths');
    parserOwner?: Host;
    parserRead?: DocumentParseIndexRead;
    parserDescriptor?: Descriptor;
    parserWitness?: () => void;
  },
): (memo?: SourceReaderPassMemo) => boolean {
  const {
    observer,
    native,
    material,
    craft,
    parserOwner,
    parserRead,
    parserDescriptor,
    parserWitness,
  } = deps;
  const ownerWitnesses = snapshot.refs
    .filter((ref) => ref.work.namespace === 'global' && ref.domain === 'material')
    .map((ref) => material!.captureGlobalMaterialOwnerReadWitness(ref.globalMaterialOwner));
  return (memo?: SourceReaderPassMemo) =>
    targetWriter.exit(() => {
      try {
        signal?.throwIfAborted();
        // Reuse a single-call synchronous passCache when caller has no batch memo so
        // `resolveProjectWorkIdentity` and `snapshot.refs` share one live project.yaml
        // stat check per synchronous invocation without ever persisting across awaits.
        const callPassCache =
          memo?.observerPassCache ?? observer.createObserveSourceLivePassCache();
        if (parserWitness) {
          if (
            !parserOwner ||
            !parserDescriptor ||
            parserOwner.owner.documentParseIndexRead !== parserRead
          )
            return false;
          assertHost(parserOwner, parserDescriptor);
          if (
            snapshot.documentParseInventory &&
            vectorDigest(snapshot.documentParseInventory) !==
              snapshot.documentParse?.inventory.digest
          )
            return false;
          parserWitness();
          signal?.throwIfAborted();
        }
        if (snapshot.work.namespace === 'project') {
          signal?.throwIfAborted();
          let registration: ReturnType<typeof getProjectById>;
          if (memo && memo.projectById.has(snapshot.work.registryId)) {
            registration = memo.projectById.get(snapshot.work.registryId);
          } else {
            registration = getProjectById(snapshot.work.registryId);
            memo?.projectById.set(snapshot.work.registryId, registration);
          }
          signal?.throwIfAborted();
          if (
            !registration?.path ||
            path.resolve(registration.path) !== path.resolve(snapshot.projectPath)
          )
            return false;
          let liveWork: ReturnType<typeof observer.resolveProjectWorkIdentity>;
          if (memo && memo.workIdentity.has(snapshot.projectPath)) {
            liveWork = memo.workIdentity.get(snapshot.projectPath)!;
          } else {
            liveWork = observer.resolveProjectWorkIdentity(snapshot.projectPath, callPassCache);
            memo?.workIdentity.set(snapshot.projectPath, liveWork);
          }
          signal?.throwIfAborted();
          if (
            !liveWork.ok ||
            liveWork.identity.namespace !== 'project' ||
            liveWork.identity.workId !== snapshot.work.workId
          )
            return false;
        }
        for (const witness of ownerWitnesses) {
          signal?.throwIfAborted();
          witness.assertCurrent();
          signal?.throwIfAborted();
        }
        const original = snapshot.original;
        signal?.throwIfAborted();
        let selectedCraft:
          | ReturnType<typeof import('./craftKbPaths').listCraftMdFiles>[number]
          | undefined;
        if (original?.kind === 'file' && original.craftId) {
          if (memo) {
            let byId = memo.craftFilesById;
            if (!byId) {
              byId = new Map(craft!.listCraftMdFiles().map((file) => [file.craftId, file]));
              memo.craftFilesById = byId;
            }
            selectedCraft = byId.get(original.craftId);
          } else {
            selectedCraft = craft!
              .listCraftMdFiles()
              .find((file) => file.craftId === original.craftId);
          }
        }
        signal?.throwIfAborted();
        if (!originalCurrent(snapshot, allowCreate, selectedCraft, signal, memo)) return false;
        signal?.throwIfAborted();
        if (snapshot.original?.kind === 'file' && snapshot.original.craftId) {
          const original = snapshot.original;
          if (
            !selectedCraft ||
            selectedCraft.sourceKind !== original.sourceKind ||
            (original.sourceKind !== 'bundled' &&
              path.resolve(selectedCraft.filePath) !==
                path.resolve(original.root, original.relative))
          )
            return false;
        }
        for (const value of snapshot.derived) {
          signal?.throwIfAborted();
          const derivedKey = memo ? `${value.domain}\0${value.projectId}\0${value.sourceId}` : '';
          let current: string;
          if (memo && memo.derived.has(derivedKey)) {
            current = memo.derived.get(derivedKey)!;
          } else {
            current = readDerivedSnapshot(value);
            memo?.derived.set(derivedKey, current);
          }
          signal?.throwIfAborted();
          if (current !== value.value) return false;
        }
        if (snapshot.original?.kind === 'creative-card') {
          const original = snapshot.original;
          signal?.throwIfAborted();
          if (memo) {
            let cardMap = memo.projectCards.get(snapshot.projectPath);
            if (cardMap === undefined) {
              const cards = observer.readObserverProjectAssetCards(
                snapshot.projectPath,
                memo.observerPassCache,
              );
              if (Array.isArray(cards)) {
                const built = new Map<string, string>();
                for (const card of cards as Array<{ id?: string }>) {
                  if (typeof card?.id === 'string' && !built.has(card.id))
                    built.set(card.id, JSON.stringify(card));
                }
                cardMap = built;
              } else {
                cardMap = null;
              }
              memo.projectCards.set(snapshot.projectPath, cardMap);
            }
            signal?.throwIfAborted();
            if (!cardMap || cardMap.get(original.id) !== original.value) return false;
          } else {
            const cards = native!.readNativeChapterProjectDocumentWithSha(snapshot.projectPath).doc
              .asset_cards;
            signal?.throwIfAborted();
            if (
              !Array.isArray(cards) ||
              JSON.stringify(cards.find((card: { id?: string }) => card.id === original.id)) !==
                original.value
            )
              return false;
          }
        }
        for (const ref of snapshot.refs) {
          signal?.throwIfAborted();
          const obsKey = memo
            ? `${snapshot.projectPath}\0${ref.work.namespace}\0${ref.work.namespace === 'project' ? `${ref.work.workId}\0${ref.work.registryId}` : ''}\0${ref.domain}\0${ref.sourceId}`
            : '';
          let live: ReturnType<typeof observer.observeSourceLive>;
          if (memo && memo.liveObs.has(obsKey)) {
            live = memo.liveObs.get(obsKey)!;
          } else {
            live = observer.observeSourceLive(snapshot.projectPath, ref, signal, callPassCache);
            memo?.liveObs.set(obsKey, live);
          }
          signal?.throwIfAborted();
          if (!live.ok || !sameSourceRevision(ref, live.observation.ref)) return false;
        }
        return true;
      } catch {
        signal?.throwIfAborted();
        return false;
      }
    });
}

function tryBuildSourceReaderSync(
  snapshot: SourceSnapshot,
  allowCreate = false,
  signal?: AbortSignal,
): ((memo?: SourceReaderPassMemo) => boolean) | null {
  signal?.throwIfAborted();
  if (snapshot.documentParse) return null;
  const observer = cachedObserverMod;
  if (!observer) return null;
  const needsNative = snapshot.original?.kind === 'creative-card';
  if (needsNative && !cachedNativeReceiptMod) return null;
  const needsMaterial = snapshot.refs.some(
    (ref) => ref.work.namespace === 'global' && ref.domain === 'material',
  );
  if (needsMaterial && !cachedMaterialIndexerMod) return null;
  const needsCraft = snapshot.original?.kind === 'file' && Boolean(snapshot.original.craftId);
  if (needsCraft && !cachedCraftKbPathsMod) return null;
  return buildSourceReaderWithDeps(snapshot, allowCreate, signal, {
    observer,
    native: needsNative ? cachedNativeReceiptMod : undefined,
    material: needsMaterial ? cachedMaterialIndexerMod : undefined,
    craft: needsCraft ? cachedCraftKbPathsMod : undefined,
  });
}

async function sourceReader(
  snapshot: SourceSnapshot,
  allowCreate = false,
  signal?: AbortSignal,
): Promise<(memo?: SourceReaderPassMemo) => boolean> {
  const sync = tryBuildSourceReaderSync(snapshot, allowCreate, signal);
  if (sync) return sync;
  signal?.throwIfAborted();
  const observer = cachedObserverMod ?? (cachedObserverMod = await import('../fs/sourceObserver'));
  signal?.throwIfAborted();
  const native =
    snapshot.original?.kind === 'creative-card'
      ? (cachedNativeReceiptMod ??
        (cachedNativeReceiptMod = await import('../runtime/nativeChapterSourceReceipt')))
      : undefined;
  signal?.throwIfAborted();
  const material = snapshot.refs.some(
    (ref) => ref.work.namespace === 'global' && ref.domain === 'material',
  )
    ? (cachedMaterialIndexerMod ?? (cachedMaterialIndexerMod = await import('./materialIndexer')))
    : undefined;
  signal?.throwIfAborted();
  const craft =
    snapshot.original?.kind === 'file' && snapshot.original.craftId
      ? (cachedCraftKbPathsMod ?? (cachedCraftKbPathsMod = await import('./craftKbPaths')))
      : undefined;
  signal?.throwIfAborted();
  const parserOwner = snapshot.documentParse ? writerHost() : undefined;
  const parserRead = parserOwner?.owner.documentParseIndexRead;
  const parserDescriptor = parserOwner?.owner.provider.descriptor;
  const parserWitness = snapshot.documentParse
    ? await (async () => {
        if (!parserRead) throw new Error('vector-integration/document-parse-owner-unavailable');
        signal?.throwIfAborted();
        const parser =
          cachedDocumentParseMod ??
          (cachedDocumentParseMod = await import('./documentParseIndexConsumer'));
        signal?.throwIfAborted();
        return parser.qualifyDocumentParseIndexProof(snapshot.documentParse!, parserRead);
      })()
    : undefined;
  signal?.throwIfAborted();
  return buildSourceReaderWithDeps(snapshot, allowCreate, signal, {
    observer,
    native,
    material,
    craft,
    parserOwner,
    parserRead,
    parserDescriptor,
    parserWitness,
  });
}

function readDerivedSnapshot(value: Omit<DerivedSnapshot, 'value'>): string {
  return JSON.stringify(
    getDb()
      .prepare(
        value.domain === 'chapter-summary'
          ? 'SELECT * FROM closure_chapter_summary WHERE project_id=? AND episode_id=?'
          : 'SELECT generation,status,basis_json FROM closure_world_generation WHERE project_id=? AND episode_id=? ORDER BY generation DESC LIMIT 1',
      )
      .get(value.projectId, value.sourceId),
  );
}

export async function captureVectorSource(
  projectId: string | null,
  identities: Array<{ domain: SourceRef['domain']; sourceId: string }> = [],
  original?: VectorOriginal,
  options?: { includeProjectDocument?: boolean },
): Promise<VectorSource> {
  return targetWriter.exit(() => captureLiveVectorSource(projectId, identities, original, options));
}
async function captureLiveVectorSource(
  projectId: string | null,
  identities: Array<{ domain: SourceRef['domain']; sourceId: string }>,
  original?: VectorOriginal,
  options?: { includeProjectDocument?: boolean },
): Promise<VectorSource> {
  const observer = await import('../fs/sourceObserver');
  const projectPath = projectId === null ? '' : getProjectById(projectId)?.path;
  if (projectPath === undefined) throw new Error('vector-integration/work-unregistered');
  const resolved =
    projectId === null
      ? { ok: true as const, identity: { namespace: 'global' as const } }
      : observer.resolveProjectWorkIdentity(projectPath);
  if (!resolved.ok) throw new Error('vector-integration/work-unqualified');
  const work = resolved.identity;
  const refs: SourceRef[] = [];
  const memo = new Map<string, SourceQualification>();
  const includeProjectDoc = options?.includeProjectDocument ?? true;
  const effectiveIdentities =
    projectId === null || !includeProjectDoc
      ? identities
      : [{ domain: 'project-document' as const, sourceId: 'project.yaml' }, ...identities];
  for (const identity of effectiveIdentities) {
    const live = observer.observeSourceLive(projectPath, { work, ...identity });
    if (!live.ok) throw new Error(`vector-integration/source-unavailable:${live.errorKind}`);
    const ref = live.observation.ref;
    const qualification =
      identity.domain === 'chapter-summary' || identity.domain === 'world-generation'
        ? await observer.qualifyDerived({ projectPath, product: ref, memo })
        : await observer.qualifySource({ projectPath, ref });
    if (qualification.status !== 'current')
      throw new Error(`vector-integration/source-${qualification.status}`);
    refs.push(ref);
  }
  for (const qualification of memo.values()) {
    if (qualification.status !== 'current' || qualification.expected === undefined)
      throw new Error('vector-integration/derived-closure-unqualified');
    if (!refs.some((ref) => vectorDigest(ref) === vectorDigest(qualification.expected)))
      refs.push(qualification.expected);
  }
  const derived: DerivedSnapshot[] = refs.flatMap((ref) =>
    ref.work.namespace === 'project' &&
    (ref.domain === 'chapter-summary' || ref.domain === 'world-generation')
      ? [
          {
            domain: ref.domain,
            projectId: ref.work.registryId,
            sourceId: ref.sourceId,
            value: readDerivedSnapshot({
              domain: ref.domain,
              projectId: ref.work.registryId,
              sourceId: ref.sourceId,
            }),
          },
        ]
      : [],
  );
  if (!refs.length && !original) throw new Error('vector-integration/original-witness-required');
  const snapshot = { work, projectPath, refs, derived, ...(original ? { original } : {}) };
  const current = await sourceReader(snapshot, true);
  if (!current()) throw new Error('vector-integration/source-changed');
  return { ...snapshot, current };
}

/** Rebuild only an explicitly captured retained job through Main's same-owner factory. */
export async function rebuildDocumentParseIndex(
  observed: DocumentParseIndexObservation,
): Promise<void> {
  const captured = writerHost(),
    write = captured?.owner.indexDocumentParseArtifact;
  if (!captured || !write)
    throw new Error('vector-generation/registered-document-index-writer-unavailable');
  const descriptor = normalizeDescriptor(captured.owner.provider.descriptor);
  assertHost(captured, descriptor);
  observed.assertCurrent();
  const material = await import('./materialIndexer');
  const namespace = observed.job.original.namespace;
  // This existing lane/parser lifetime admission is not the separate model action.
  await material.withMaterialResourceAdmission(
    namespace.kind === 'global-materials'
      ? { scope: 'global' }
      : { scope: 'project', projectDir: namespace.projectPath },
    async () => {
      assertHost(captured, descriptor);
      observed.assertCurrent();
      await write(observed.job, observed.artifact);
      assertHost(captured, descriptor);
      observed.assertCurrent();
    },
  );
}

export type VectorItem = {
  entryId: string;
  vectorId: string;
  kind: string;
  text: string;
  title: string;
  occurrence: string;
  provenance?: VectorPayload['provenance'];
  image?: true;
};
type Projection = {
  payload_key: string;
  binding_json: string;
  payload_json: string;
  source_json: string;
  owner_kind: string;
  owner_hash: string | null;
  retired: number;
  policy: string;
  entry_id: string;
  vector_id: string;
  effect_error: string | null;
  rollback_json: string | null;
};

const descriptorSpaceCache = new Map<string, string>();
const DESCRIPTOR_SPACE_CACHE_MAX = 128;

const parsedBindingCache = new Map<
  string,
  { readonly binding: VectorBinding; readonly digest: string } | null
>();
const PARSED_BINDING_CACHE_MAX = 2048;

function parseVectorBindingCached(
  bindingJson: string,
): { readonly binding: VectorBinding; readonly digest: string } | null {
  if (parsedBindingCache.has(bindingJson)) {
    return parsedBindingCache.get(bindingJson)!;
  }
  let value: { readonly binding: VectorBinding; readonly digest: string } | null = null;
  try {
    const decoded = vectorBindingSchema.safeParse(JSON.parse(bindingJson));
    if (decoded.success) {
      const binding = Object.freeze({
        ...decoded.data,
        work: Object.freeze({ ...decoded.data.work }),
      });
      value = { binding, digest: vectorDigest(binding) };
    }
  } catch {
    value = null;
  }
  if (parsedBindingCache.size >= PARSED_BINDING_CACHE_MAX) {
    const oldest = parsedBindingCache.keys().next().value;
    if (oldest !== undefined) parsedBindingCache.delete(oldest);
  }
  parsedBindingCache.set(bindingJson, value);
  return value;
}

function space(descriptor: Descriptor, policy: string): string {
  let cacheKey: string | undefined;
  try {
    cacheKey = `${JSON.stringify(descriptor)}\0${policy}`;
    const hit = descriptorSpaceCache.get(cacheKey);
    if (hit !== undefined) return hit;
  } catch {
    cacheKey = undefined;
  }
  if (
    descriptor.mode !== 'remote' &&
    (descriptor.roles.query.semanticFamily !== descriptor.roles.document.semanticFamily ||
      descriptor.roles.query.semanticFamily !== EMBEDDING_POLICY.semanticFamily)
  )
    throw new Error('vector-integration/role-incompatible');
  const semantic = normalizeDescriptor(descriptor);
  const digest = vectorDigest({ descriptor: semantic, chunking: policy });
  if (cacheKey !== undefined) {
    if (descriptorSpaceCache.size >= DESCRIPTOR_SPACE_CACHE_MAX) {
      const oldest = descriptorSpaceCache.keys().next().value;
      if (oldest !== undefined) descriptorSpaceCache.delete(oldest);
    }
    descriptorSpaceCache.set(cacheKey, digest);
  }
  return digest;
}
function checkedDimension(value: number): EmbeddingDimension {
  switch (value) {
    case 128:
      return 128;
    case 256:
      return 256;
    case 512:
      return 512;
    case 768:
      return 768;
    default:
      throw new Error('vector-integration/unsupported-explicit-dimension');
  }
}
function normalizeDescriptor(descriptor: Descriptor): Descriptor {
  if (descriptor.mode === 'remote') return normalizeRemoteEmbeddingDescriptor(descriptor);
  const recipe = createRecipe({
    mode: 'local',
    selectionRevision: 'descriptor-validation',
    dimension: checkedDimension(descriptor.dimension),
    build: descriptor.build,
  });
  if (recipe.id !== descriptor.recipeId)
    throw new Error('vector-integration/recipe-descriptor-mismatch');
  const official = describeEmbeddingRecipe(recipe);
  const supplied = descriptor as unknown as Record<string, unknown>;
  if (
    vectorDigest(Object.fromEntries(Object.keys(official).map((key) => [key, supplied[key]]))) !==
    vectorDigest(official)
  ) {
    throw new Error('vector-integration/incomplete-provider-descriptor');
  }
  return official;
}
function assertHost(captured: Host, descriptor: Descriptor): void {
  if ((host !== captured && target?.host !== captured) || !captured.accepting || closing)
    throw new Error('vector-integration/admission-closed');
  captured.owner.assertCurrent();
  if (captured.owner.selectionRevision !== captured.selectionRevision) {
    throw new Error('vector-integration/descriptor-changed');
  }
  // observedRuntime is deliberately excluded; it neither defines semantic space nor proves native execution.
  const current = captured.owner.provider.descriptor;
  if (current.recipeId !== descriptor.recipeId || space(current, '') !== space(descriptor, ''))
    throw new Error('vector-integration/selection-changed');
}
function storeFor(
  captured: Host,
  binding: VectorBinding,
  precomputedKey?: string,
): Promise<VectorStore> {
  const key = precomputedKey ?? vectorDigest(binding);
  if (captured.invalidStores.has(key))
    throw new Error('vector-integration/store-awaiting-idle-close');
  let opening = captured.stores.get(key);
  if (!opening) {
    // A crash may occur after store creation but before the first address projection. The
    // non-overwriting open-or-create path reopens it; all exact schema/binding checks still run.
    opening = SqliteVecVectorStore.open(captured.owner.directory, binding, 'open-or-create');
    captured.stores.set(key, opening);
    void opening.catch(() => {
      if (captured.stores.get(key) === opening) captured.stores.delete(key);
    });
  }
  return opening;
}

/** Close idle handles only; historical tables remain on disk. No SDK operation or
 * caller-held preparation may lose its handle while it can still read or publish. */
async function pruneIdleStores(captured: Host): Promise<void> {
  if (captured.operations.size || captured.deleting || !captured.accepting) return;
  const openings = [...captured.stores.entries()];
  const opened = await Promise.allSettled(openings.map(([, opening]) => opening));
  if (captured.operations.size || captured.deleting || !captured.accepting) return;
  const retained = new Set(
    (
      vectorWriterDb()
        .prepare('SELECT DISTINCT binding_json FROM closure_vector_payload')
        .all() as Array<{ binding_json: string }>
    ).map((row) => vectorDigest(JSON.parse(row.binding_json))),
  );
  const prepared = new Set([...captured.preparations].map((value) => value.bindingKey));
  // No await between the complete ownership/operation snapshot and these synchronous closes.
  for (const [index, result] of opened.entries()) {
    const [key, opening] = openings[index]!;
    if (result.status !== 'fulfilled' || captured.stores.get(key) !== opening || prepared.has(key))
      continue;
    if (!captured.invalidStores.has(key) && retained.has(key)) continue;
    try {
      result.value.close();
      captured.stores.delete(key);
      captured.invalidStores.delete(key);
    } catch (error) {
      getLogger().warn(
        { err: String(error), bindingKey: key },
        'vector idle close unconfirmed; handle retained',
      );
    }
  }
}

export interface PreparedVectors {
  readonly vectors: number[][] | null;
  readonly modelId: string | null;
  readonly reason?: string;
  assertCurrent(): void;
  /** Called synchronously INSIDE the original publication transaction, after its source/owner CAS and entry write. */
  publish(ownerHash: string): void;
  /** Call after the original transaction settles, including refusal/rollback/unused fallback. */
  dispose(): void;
}
export function pendingWriterVectors(assertCurrent: () => void, reason: string): PreparedVectors {
  targetWriter.getStore()?.failures.push(reason);
  return {
    vectors: null,
    modelId: null,
    reason,
    assertCurrent,
    publish: () => {},
    dispose: () => {},
  };
}
export function prepareGlobalMaterialLexicalVectors(
  source: VectorSource,
  entryIds: readonly string[],
  assertOriginal: () => void,
): PreparedVectors {
  const db = vectorWriterDb(),
    { current, ...snapshot } = source;
  const assertSource = () => {
    if (!current()) throw new Error('vector-integration/source-changed');
  };
  return {
    ...pendingWriterVectors(() => {
      assertSource();
      assertOriginal();
    }, 'global-material-qualified-native-embedding-plan-unreleased'),
    publish: () => {
      assertSource();
      for (const id of entryIds)
        db.prepare('UPDATE closure_craft_entry SET source_proof_json=? WHERE craft_id=?').run(
          JSON.stringify(snapshot),
          id,
        );
    },
    dispose: () => {},
  };
}
/** Model configuration/runtime qualification is distinct from source authority.
 * This permits only lexical pending; strict numeric checks still use assertHost. */
function assertLexicalAdmission(
  captured: Host | undefined,
  descriptor: Descriptor | undefined,
  staging: Target | undefined,
  resolutionError?: typeof import('../ipc/modelGatewayIpc').ModelResolutionError,
): void {
  if (!captured) {
    if (writerHost()?.accepting && !isSkipVectorEmbedMode())
      throw new Error('vector-integration/provider-selection-changed');
    return;
  }
  if (
    writerHost() !== captured ||
    !captured.accepting ||
    closing ||
    captured.owner.selectionRevision !== captured.selectionRevision
  )
    throw new Error('vector-integration/admission-closed');
  if (space(captured.owner.provider.descriptor, '') !== space(descriptor!, ''))
    throw new Error('vector-integration/selection-changed');
  try {
    captured.owner.assertCurrent();
  } catch (error) {
    const code = (error as { code?: unknown })?.code;
    const modelUnavailable =
      descriptor!.mode === 'remote'
        ? code === 'selection-changed' ||
          (resolutionError !== undefined && error instanceof resolutionError)
        : ['unavailable', 'runtime-failed', 'fresh-process-required', 'disposal-failed'].includes(
            String(code),
          );
    if (staging || !modelUnavailable) throw error;
  }
}
function imageSourceRevision(snapshot: SourceSnapshot): string {
  return vectorDigest({ work: snapshot.work, original: snapshot.original });
}
function writerInputIdentity(item: VectorItem, snapshot: SourceSnapshot): string {
  if (!item.image) return vectorDigest({ kind: 'document', title: item.title, text: item.text });
  if (snapshot.original?.kind !== 'image-asset')
    throw new Error('vector-integration/image-original-required');
  return vectorDigest({
    kind: 'image',
    sourceRevision: imageSourceRevision(snapshot),
    preprocessing: IMAGE_ASSET_PREPROCESSING,
  });
}
function imageEmbeddingHash(
  sourceRevision: string,
  width: number,
  height: number,
  rgbSha256: string,
): string {
  return vectorDigest({
    kind: 'image',
    sourceRevision,
    preprocessing: IMAGE_ASSET_PREPROCESSING,
    width,
    height,
    rgbSha256,
  });
}
export async function prepareWriterVectors(
  source: VectorSource,
  policy: VectorPolicy,
  assemblyHash: string,
  items: readonly VectorItem[],
  ownerKind: 'entry' | 'craft' | 'claim' = source.work.namespace === 'project' ? 'entry' : 'craft',
): Promise<PreparedVectors> {
  const staging = targetWriter.getStore();
  let captured = isSkipVectorEmbedMode() ? undefined : writerHost();
  const globalMaterial =
    source.work.namespace === 'global' && source.refs.some((ref) => ref.domain === 'material');
  const globalDocumentParse =
    globalMaterial && policy === VECTOR_POLICIES.documentParse && !!source.documentParse;
  const globalAdmission = globalMaterial ? globalMaterialWriter.getStore() : undefined;
  const globalAction = globalAdmission?.action;
  if (
    await maybeRunVectorColdStartHook({
      shouldRun:
        !captured?.accepting &&
        !staging &&
        !closing &&
        !target &&
        !globalAdmission &&
        items.length > 0,
      hook: localColdStartHook,
    })
  )
    captured = writerHost();
  if (globalAdmission && captured?.owner !== globalAdmission.modelOwner)
    throw new Error('vector-integration/global-material-model-owner-mismatch');
  const db = vectorWriterDb();
  const descriptor = captured ? normalizeDescriptor(captured.owner.provider.descriptor) : undefined;
  // Load the existing pure configuration error type without adding a startup
  // module cycle or classifying arbitrary internal errors by their message/name.
  const resolutionError =
    descriptor?.mode === 'remote'
      ? (await import('../ipc/modelGatewayIpc')).ModelResolutionError
      : undefined;
  if (staging) {
    staging.guards.add(source.current);
    if (globalAction) staging.actionGuards.add(globalAction.assertCurrent);
    const admitted =
      source.work.namespace === 'project'
        ? staging.admission.projectIds.includes(source.work.registryId)
        : globalMaterial
          ? source.refs.every((ref) =>
              admittedGlobalMaterial(
                ref,
                globalMaterialMembership(
                  staging.admission,
                  policy === VECTOR_POLICIES.documentParse,
                ),
                policy === VECTOR_POLICIES.documentParse
                  ? (source.documentParse?.jobId ?? '')
                  : undefined,
              ),
            )
          : ownerKind === 'claim'
            ? items.every((item) =>
                staging.admission.craftCardIds.some((id) => item.entryId === 'card:' + id),
              )
            : items.every((item) => staging.admission.craftDocumentIds.includes(item.entryId));
    const replacing = new Set(items.map((item) => ownerKind + ':' + item.entryId));
    const retained = [...staging.expected]
      .filter(([key]) => !replacing.has(key))
      .reduce((count, [, keys]) => count + keys.size, 0);
    if (!admitted || retained + items.length > staging.admission.maxPayloads)
      throw new Error('vector-generation/writer-outside-admission-or-budget');
  }
  const { current, ...snapshot } = source;
  const imageOriginal = source.original?.kind === 'image-asset' ? source.original : undefined;
  if (
    items.some((item) => item.image) &&
    (policy !== VECTOR_POLICIES.images ||
      !imageOriginal ||
      source.work.namespace !== 'project' ||
      items.some(
        (item) =>
          !item.image ||
          item.entryId !== registeredAssetEntryId(imageOriginal.projectId, imageOriginal.id),
      ))
  ) {
    throw new Error('vector-integration/image-source-scope-mismatch');
  }
  const pendingInputs = new Map<string, Map<string, number>>();
  for (const item of items) {
    let group = pendingInputs.get(item.entryId);
    if (!group) {
      group = new Map();
      pendingInputs.set(item.entryId, group);
    }
    const key = vectorDigest({
      vectorId: item.vectorId,
      vectorKind: item.kind,
      occurrenceId: item.occurrence,
      embeddingInputHash: writerInputIdentity(item, snapshot),
    });
    group.set(key, (group.get(key) ?? 0) + 1);
  }
  const publishSource = () => {
    if (ownerKind === 'claim') return;
    const table = ownerKind === 'entry' ? 'closure_entry' : 'closure_craft_entry',
      column = ownerKind === 'entry' ? 'entry_id' : 'craft_id';
    for (const id of pendingInputs.keys()) {
      db.prepare(`UPDATE ${table} SET source_proof_json=? WHERE ${column}=?`).run(
        JSON.stringify(snapshot),
        id,
      );
    }
  };
  const publishPending = () => {
    if (ownerKind !== 'claim') {
      const table = ownerKind === 'entry' ? 'closure_entry' : 'closure_craft_entry';
      const column = ownerKind === 'entry' ? 'entry_id' : 'craft_id';
      for (const [id, expected] of pendingInputs) {
        const current = db.prepare(`SELECT content_hash FROM ${table} WHERE ${column}=?`).get(id) as
          | { content_hash: string | null }
          | undefined;
        if (!current?.content_hash) continue;
        const previous = db
          .prepare(`SELECT payload_json FROM closure_vector_payload
          WHERE lane=? AND entry_id=? AND retired=0 AND owner_kind=? AND owner_hash=?`)
          .all(ownerKind, id, ownerKind, current.content_hash) as Array<{ payload_json: string }>;
        const observed = new Map<string, number>();
        for (const row of previous) {
          const payload = JSON.parse(row.payload_json) as VectorPayload;
          const key = vectorDigest({
            vectorId: payload.vectorId,
            vectorKind: payload.vectorKind,
            occurrenceId: payload.occurrenceId,
            embeddingInputHash:
              payload.provenance.modality === 'image'
                ? (payload.provenance.imageInputIdentity ?? '')
                : payload.embeddingInputHash,
          });
          observed.set(key, (observed.get(key) ?? 0) + 1);
        }
        if (
          observed.size !== expected.size ||
          [...expected].some(([key, count]) => observed.get(key) !== count)
        ) {
          // Raw document hashes omit generated summaries. A changed rendered identity
          // without a new exact pair acknowledgement is pending, even for the same file
          // and recipe. Keep the historical payload bytes/proofs; revoke only this SQL ack.
          db.prepare(
            `UPDATE ${table} SET content_hash=NULL,model=NULL,dim=NULL WHERE ${column}=? AND content_hash=?`,
          ).run(id, current.content_hash);
        }
      }
    }
    publishSource();
  };
  const pending = (reason: string): PreparedVectors => {
    staging?.failures.push(reason);
    return {
      vectors: null,
      modelId: null,
      reason,
      assertCurrent: () => {
        if (!source.current()) throw new Error('vector-integration/source-changed');
        globalAction?.assertCurrent();
        assertLexicalAdmission(captured, descriptor, staging, resolutionError);
      },
      publish: publishPending,
      dispose: () => {},
    };
  };
  if (!items.length)
    return {
      vectors: [],
      modelId: null,
      reason: 'no-numeric-inputs',
      assertCurrent() {
        if (!source.current()) throw new Error('vector-integration/source-changed');
        globalAction?.assertCurrent();
        assertLexicalAdmission(captured, descriptor, staging, resolutionError);
      },
      publish: publishSource,
      dispose() {},
    };
  if (!captured?.accepting) return pending('explicit-provider-owner-unavailable');
  if (globalMaterial && !globalAction)
    return pending('global-material-qualified-native-embedding-plan-unreleased');
  if (globalMaterial && (!captured.owner.embedGlobalMaterial || descriptor?.mode === 'remote'))
    return pending('numeric-resource-unavailable');
  try {
    assertHost(captured, descriptor!);
  } catch (error) {
    assertLexicalAdmission(captured, descriptor, staging, resolutionError);
    return pending(String(error));
  }
  if (
    items.some((item) => item.image) &&
    (descriptor!.mode === 'remote' || !captured.owner.decodeImage)
  ) {
    return pending(
      descriptor!.mode === 'remote'
        ? 'image-asset/local-image-provider-required'
        : 'image-asset/production-decoder-unavailable',
    );
  }
  const sourceFingerprint = vectorDigest({ snapshot, assemblyHash });
  const binding: VectorBinding = {
    work: source.work,
    lane: source.work.namespace === 'project' ? 'entry' : 'craft',
    generation: captured.generationId
      ? vectorDigest({ generationId: captured.generationId, sourceFingerprint })
      : sourceFingerprint,
    spaceId: space(descriptor!, policy),
    dimension: descriptor!.dimension,
  };

  const deletionFence = captured.deletionFence;
  const rgbReservation = items.filter((item) => item.image).length * MAX_RGB_PIXELS * 3;
  if (
    rgbReservation &&
    (captured.preparations.size >= LOCAL_EXECUTE_PENDING_LIMIT ||
      [...captured.preparations].reduce((sum, p) => sum + p.rgbReservation, 0) + rgbReservation >
        MAX_RETAINED_RGB_BYTES)
  ) {
    return pending('image-asset/preparation-budget-full');
  }
  const preparation: Preparation = {
    bindingKey: vectorDigest(binding),
    keys: new Set(),
    rgbReservation,
  };
  captured.preparations.add(preparation);
  const decodedImages: DecodedImageLease[] = [];
  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    db.transaction(() => {
      for (const key of preparation.keys) {
        if (
          [...captured.preparations].some((other) => other !== preparation && other.keys.has(key))
        )
          continue;
        db.prepare(
          'UPDATE closure_vector_payload SET retired=1 WHERE payload_key=? AND owner_hash IS NULL',
        ).run(key);
      }
    })();
    while (decodedImages.length) {
      decodedImages[0]!.release();
      decodedImages.shift();
    }
    disposed = true;
    captured.preparations.delete(preparation);
  };
  preparation.dispose = dispose;
  let reused = 0,
    embedded = 0,
    stage = 'source-check';
  let effects:
    | (Pick<VectorBatchResult, 'stored' | 'unknownWrites' | 'failed' | 'cancelled'> & {
        outcomes: Array<Pick<VectorBatchResult['outcomes'][number], 'status' | 'reason'>>;
      })
    | undefined;
  const diagnostic = () => ({
    work: binding.work,
    policy,
    spaceId: binding.spaceId,
    generation: binding.generation,
    sourceFingerprint,
    recipeId: descriptor!.recipeId,
    requested: items.length,
    reused,
    embedded,
    stored: effects?.stored ?? 0,
    unknownWrites: effects?.unknownWrites ?? (stage === 'vector-write' ? null : 0),
    failed: effects?.failed ?? 0,
    cancelled: effects?.cancelled ?? 0,
  });
  const check = () => {
    if (disposed) throw new Error('vector-integration/preparation-disposed');
    assertHost(captured, descriptor!);
    globalAction?.assertCurrent();
    if (captured.deleting || captured.deletionFence !== deletionFence)
      throw new Error('vector-integration/delete-overlapped-prepare');
    for (const image of decodedImages) image.assertCurrent();
    if (!current()) throw new Error('vector-integration/source-changed');
  };
  const operation = (async (): Promise<PreparedVectors> => {
    check();
    const embeddingInputs: EmbeddingInput[] = [];
    for (const item of items) {
      if (!item.image) {
        embeddingInputs.push({ kind: 'document', title: item.title, text: item.text });
        continue;
      }
      const original = source.original;
      if (original?.kind !== 'image-asset')
        throw new Error('vector-integration/image-original-required');
      const encoded = readImageAssetFile(source.projectPath, original.relativePath);
      check();
      const signal =
        !staging && source.work.namespace === 'project'
          ? AbortSignal.any([
              captured.cancellation.signal,
              projectEmbedSignal(source.work.registryId),
            ])
          : captured.cancellation.signal;
      const requestId = randomUUID();
      const decoded = await captured.owner.decodeImage!(
        {
          projectId: original.projectId,
          requestId,
          logicalQueryId: requestId,
          indexGeneration: binding.generation,
          selectionRevision: captured.selectionRevision,
          priority: 'background',
          signal,
        },
        encoded.bytes,
      );
      decodedImages.push(decoded);
      signal.throwIfAborted();
      check();
      // Decoder output crosses the worker boundary; validate before hashing/forwarding it.
      const input = {
        kind: 'image' as const,
        source: {
          projectId: original.projectId,
          assetId: original.id,
          sourceRevision: imageSourceRevision(snapshot),
        },
        width: decoded.width,
        height: decoded.height,
        rgb: decoded.rgb,
      };
      embeddingInputs.push(prepareInputs([input], original.projectId).inputs[0]!);
    }
    const store = await storeFor(captured, binding);
    check();
    const payloads = items.map((item) => ({
      entryId: item.entryId,
      vectorId: item.vectorId,
      vectorKind: item.kind,
      originKey: vectorDigest({
        work: source.work,
        policy,
        identity: source.refs.map((ref) => ({ domain: ref.domain, sourceId: ref.sourceId })),
        original:
          source.original?.kind === 'file'
            ? source.original.relative
            : source.original?.kind === 'image-asset' ||
                source.original?.kind === 'asset' ||
                source.original?.kind === 'creative-card' ||
                source.original?.kind === 'claim'
              ? source.original.id
              : null,
      }),
      occurrenceId: item.occurrence,
      embeddingInputHash: writerInputIdentity(item, snapshot),
      sourceFingerprint,
      sourceRefs: source.refs,
      provenance: { ...item.provenance, assemblyHash },
    }));
    for (const [index, input] of embeddingInputs.entries()) {
      if (input.kind !== 'image') continue;
      const payload = payloads[index]!;
      const rgbSha256 = createHash('sha256').update(input.rgb).digest('hex');
      Object.assign(payload.provenance, {
        modality: 'image',
        imageInputIdentity: payload.embeddingInputHash,
        imageSourceRevision: input.source.sourceRevision,
        imageOriginalSha256: (source.original as Extract<VectorOriginal, { kind: 'image-asset' }>)
          .file.sha256,
        imageRelativePath: (source.original as Extract<VectorOriginal, { kind: 'image-asset' }>)
          .relativePath,
        imagePreprocessing: IMAGE_ASSET_PREPROCESSING,
        imageWidth: input.width,
        imageHeight: input.height,
        imageRgbSha256: rgbSha256,
      });
      payload.embeddingInputHash = imageEmbeddingHash(
        input.source.sourceRevision,
        input.width,
        input.height,
        rgbSha256,
      );
    }
    const inputs: Array<{ payload: (typeof payloads)[number]; vector: number[] }> = [];
    const missingGlobal: Array<{ payload: (typeof payloads)[number]; index: number }> = [];
    const missingLocal: Array<{ payload: (typeof payloads)[number]; index: number }> = [];
    const resolvedVectors: Array<number[] | undefined> = new Array(payloads.length);
    const stagePayload = (payload: (typeof payloads)[number], vector: number[]) => {
      const key = vectorPayloadKey(binding, payload);
      preparation.keys.add(key);
      db.prepare(`INSERT INTO closure_vector_payload(payload_key,lane,owner_kind,entry_id,vector_id,binding_json,payload_json,source_json,policy)
        VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(payload_key) DO NOTHING`).run(
        key,
        binding.lane,
        ownerKind,
        payload.entryId,
        payload.vectorId,
        JSON.stringify(binding),
        JSON.stringify(payload),
        JSON.stringify(snapshot),
        policy,
      );
      inputs.push({ payload, vector });
    };
    const projectAbortSignal =
      !staging && source.work.namespace === 'project'
        ? projectEmbedSignal(source.work.registryId)
        : undefined;
    const targetProjectId = source.work.namespace === 'project' ? source.work.registryId : 'global';
    const localEmbedTimeoutMs =
      descriptor!.mode === 'remote' ? REMOTE_EMBEDDING_REQUEST_TIMEOUT_MS : 120_000;
    const spaceEquivMemo = new Map<string, boolean>();
    const probeOpts = {
      db,
      ownerKind,
      projectId: targetProjectId,
      projectDir: source.work.namespace === 'project' ? source.projectPath : undefined,
      targetBinding: binding,
      items,
      payloads,
      memo: spaceEquivMemo,
      allowProbe: !globalAction,
      openStore: (b: VectorBinding) => storeFor(captured, b),
      signal: projectAbortSignal ?? captured.cancellation.signal,
      embedTexts: async (texts: readonly string[], sig?: AbortSignal) => {
        const reqId = randomUUID();
        const ctx = {
          projectId: targetProjectId,
          requestId: reqId,
          logicalQueryId: reqId,
          indexGeneration: binding.generation,
          selectionRevision: captured.selectionRevision,
          priority: 'background' as const,
          signal: sig ?? captured.cancellation.signal,
        };
        return (
          await captured.owner.provider.embed(
            ctx,
            texts.map((text) => ({ kind: 'document' as const, title: '', text })),
          )
        ).vectors;
      },
    };
    for (const [index, payload] of payloads.entries()) {
      projectAbortSignal?.throwIfAborted();
      const item = items[index]!;
      const previousRows = db
        .prepare(
          'SELECT * FROM closure_vector_payload WHERE owner_kind=? AND entry_id=? AND retired=0 AND owner_hash IS NOT NULL',
        )
        .all(ownerKind, item.entryId) as Projection[];
      let previous: Projection | undefined;
      for (const row of previousRows) {
        const decodedBinding = vectorBindingSchema.safeParse(JSON.parse(row.binding_json));
        const decodedPayload = vectorPayloadSchema.safeParse(JSON.parse(row.payload_json));
        if (!decodedBinding.success || !decodedPayload.success) continue;
        const old = decodedBinding.data,
          record = decodedPayload.data;
        if (
          old.dimension === binding.dimension &&
          record.originKey === payload.originKey &&
          record.occurrenceId === payload.occurrenceId &&
          record.embeddingInputHash === payload.embeddingInputHash &&
          record.vectorKind === payload.vectorKind &&
          (await probeProjectionSpaceEquivalence({ ...probeOpts, oldBinding: old }))
        ) {
          check();
          previous = row;
          break;
        }
      }
      let vector: number[] | undefined;
      if (previous) {
        const previousStore = await storeFor(
          captured,
          JSON.parse(previous.binding_json) as VectorBinding,
        );
        check();
        vector = (await previousStore.get([previous.payload_key])).get(
          previous.payload_key,
        )?.vector;
        check();
        if (vector) reused++;
      }
      if (!vector) {
        if (globalAction) missingGlobal.push({ payload, index });
        else missingLocal.push({ payload, index });
        continue;
      }
      if (globalAction) stagePayload(payload, vector);
      else resolvedVectors[index] = vector;
    }
    for (let offset = 0; offset < missingLocal.length; offset += EMBEDDING_POLICY.maxBatch) {
      const batch = missingLocal.slice(offset, offset + EMBEDDING_POLICY.maxBatch);
      const requestId = randomUUID();
      const signals: AbortSignal[] = [
        captured.cancellation.signal,
        AbortSignal.timeout(localEmbedTimeoutMs),
      ];
      if (projectAbortSignal) signals.push(projectAbortSignal);
      const signal = AbortSignal.any(signals);
      signal.throwIfAborted();
      check();
      const result = await captured.owner.provider.embed(
        {
          projectId: targetProjectId,
          requestId,
          logicalQueryId: requestId,
          indexGeneration: binding.generation,
          selectionRevision: captured.selectionRevision,
          priority: 'background',
          signal,
        },
        batch.map((item) => embeddingInputs[item.index]!),
      );
      signal.throwIfAborted();
      check();
      if (
        result.projectId !== targetProjectId ||
        result.requestId !== requestId ||
        result.indexGeneration !== binding.generation ||
        result.selectionRevision !== captured.selectionRevision ||
        result.recipe.id !== descriptor!.recipeId ||
        result.vectors.length !== batch.length
      ) {
        throw new Error('vector-integration/provider-scope-mismatch');
      }
      for (const [batchIndex, item] of batch.entries()) {
        resolvedVectors[item.index] = validateVector(
          result.vectors[batchIndex]!,
          binding.dimension,
        );
      }
      embedded += batch.length;
    }
    if (!globalAction) {
      for (const [index, payload] of payloads.entries()) {
        stagePayload(payload, resolvedVectors[index]!);
      }
    }
    for (let offset = 0; offset < missingGlobal.length; offset += EMBEDDING_POLICY.maxBatch) {
      const batch = missingGlobal.slice(offset, offset + EMBEDDING_POLICY.maxBatch);
      const signal = AbortSignal.any([captured.cancellation.signal, AbortSignal.timeout(30_000)]);
      const requestId = randomUUID();
      signal.throwIfAborted();
      // The store/reuse or preceding model await already ran the complete check.
      // Only synchronous payload bookkeeping intervenes; run itself checks the
      // actual HELD action again before dispatch. Keep the full post-await gate.
      if (!globalDocumentParse) check();
      const result = await globalAction!.run(
        source.refs[0]!,
        {
          requestId,
          logicalQueryId: requestId,
          indexGeneration: binding.generation,
          selectionRevision: captured.selectionRevision,
          priority: 'background',
          signal,
        },
        async (context) => {
          // The actual issuer checks this callback before/after; Core checks physical dispatch/delivery.
          if (
            context.indexGeneration !== binding.generation ||
            context.requestId !== requestId ||
            context.selectionRevision !== captured.selectionRevision ||
            source.refs.some(
              (ref) =>
                ref.work.namespace !== 'global' ||
                ref.domain !== 'material' ||
                vectorDigest(ref.globalMaterialOwner?.scope ?? null) !==
                  vectorDigest(context.namespace),
            )
          ) {
            throw new Error('vector-integration/global-material-action-scope-mismatch');
          }
          const result = await captured.owner.embedGlobalMaterial!(
            context,
            batch.map((item) => embeddingInputs[item.index]!),
          );
          if (vectorDigest(result.namespace) !== vectorDigest(context.namespace))
            throw new Error('vector-integration/global-material-provider-scope-mismatch');
          return result;
        },
      );
      signal.throwIfAborted();
      check();
      if (
        result.projectId !== undefined ||
        result.requestId !== requestId ||
        result.indexGeneration !== binding.generation ||
        result.selectionRevision !== captured.selectionRevision ||
        result.recipe.id !== descriptor!.recipeId ||
        result.vectors.length !== batch.length
      )
        throw new Error('vector-integration/global-material-provider-scope-mismatch');
      const vectors = result.vectors.map((vector) => validateVector(vector, binding.dimension));
      for (const [index, item] of batch.entries()) stagePayload(item.payload, vectors[index]!);
      embedded += vectors.length;
    }
    stage = 'vector-write';
    const keys = payloads.map((payload) => vectorPayloadKey(binding, payload));
    if (globalAction) {
      if (new Set(keys).size !== keys.length) throw new Error('vector-migration/duplicate-input');
      effects = { stored: 0, unknownWrites: 0, failed: 0, cancelled: 0, outcomes: [] };
      for (let offset = 0; offset < inputs.length; offset += EMBEDDING_POLICY.maxBatch) {
        const batch = inputs.slice(offset, offset + EMBEDDING_POLICY.maxBatch);
        if (!globalDocumentParse) check();
        let writing = true;
        try {
          const acknowledgement = await store.put(batch);
          writing = false;
          effects.stored += acknowledgement.inserted;
          check();
          effects.outcomes.push(
            ...batch.map(() => ({ status: 'stored-current-at-check' as const })),
          );
        } catch (error) {
          if (writing) effects.unknownWrites += batch.length;
          if (captured.cancellation.signal.aborted) effects.cancelled += batch.length;
          else effects.failed += batch.length;
          effects.outcomes.push(
            ...batch.map(() => ({ status: 'failed' as const, reason: String(error) })),
          );
          throw error;
        }
      }
    } else
      effects = await prepareVectorBatch(store, inputs, {
        aliasDb: db,
        qualify: async () => {
          check();
          return 'current';
        },
      });
    const accounting = effects;
    stage = 'exact-readback';
    if (!globalDocumentParse) check();
    const stored = await store.get(keys);
    check();
    if (
      accounting.outcomes.length !== items.length ||
      accounting.outcomes.some((outcome) => outcome.status !== 'stored-current-at-check') ||
      keys.some(
        (key, index) =>
          !stored.has(key) ||
          vectorDigest(stored.get(key)!.payload) !== vectorDigest(payloads[index]),
      )
    ) {
      throw new Error('vector-integration/incomplete-payload-acknowledgement');
    }
    getLogger().info(
      { ...diagnostic(), stage: 'prepared' },
      'vector writer exact payloads staged; original writer CAS still required',
    );
    return {
      vectors: keys.map((key) => stored.get(key)!.vector),
      modelId: descriptor!.model,
      assertCurrent: check,
      dispose,
      publish: (ownerHash) => {
        check();
        publishSource();
        if (staging) {
          for (const id of new Set(items.map((item) => item.entryId)))
            staging.expected.set(
              ownerKind + ':' + id,
              new Set(keys.filter((_, index) => items[index]!.entryId === id)),
            );
          for (const key of keys)
            staging.readbackDigests.set(key, vectorDigest(stored.get(key)!.vector));
        }
        for (const [index, key] of keys.entries()) {
          const entryId = items[index]!.entryId;
          db.prepare(
            'UPDATE closure_vector_payload SET retired=1 WHERE owner_kind=? AND entry_id=? AND payload_key NOT IN (SELECT value FROM json_each(?))',
          ).run(ownerKind, entryId, JSON.stringify(keys));
          db.prepare(
            'UPDATE closure_vector_payload SET binding_json=?,payload_json=?,source_json=?,owner_hash=?,retired=0,effect_error=NULL WHERE payload_key=?',
          ).run(
            JSON.stringify(binding),
            JSON.stringify(payloads[index]),
            JSON.stringify(snapshot),
            ownerHash,
            key,
          );
        }
        getLogger().info(
          { ...diagnostic(), stage: 'writer-projection', ownerHash },
          'vector writer projection updated inside original source CAS transaction',
        );
      },
    };
  })();
  captured.operations.add(operation);
  try {
    return await operation;
  } catch (error) {
    for (const key of preparation.keys)
      db.prepare(
        'UPDATE closure_vector_payload SET effect_error=? WHERE payload_key=? AND owner_hash IS NULL',
      ).run(String(error), key);
    dispose();
    globalAction?.assertCurrent();
    getLogger().warn(
      {
        ...diagnostic(),
        stage,
        err: String(error),
        outcomeErrors: effects?.outcomes.filter((outcome) => outcome.reason !== undefined),
      },
      'vector stage pending; previous payloads retained for reconcile',
    );
    return pending(String(error));
  } finally {
    captured.operations.delete(operation);
  }
}

/** Require every global material block/chunk to have been published by this actual target writer.
 * readTarget subsequently verifies every acknowledged payload against the native store. */
export function assertGlobalMaterialTargetEntries(entryIds: readonly string[]): void {
  const value = targetWriter.getStore();
  if (!value) throw new Error('vector-generation/target-writer-required');
  assertTarget(value);
  for (const id of entryIds) {
    const keys = value.expected.get(`craft:${id}`);
    if (!keys?.size || [...keys].some((key) => !value.readbackDigests.has(key))) {
      throw new Error('vector-generation/global-material-target-incomplete');
    }
  }
}

/** Read every parsed payload under the inventory's actual qualified source witness.
 * All block rows must carry that same complete source proof; only the inventory
 * row has the additional full-page inventory. No witness survives this operation. */
export async function hasCurrentGlobalDocumentParseVectors(
  inventoryId: string,
  entryIds: readonly string[],
): Promise<boolean> {
  const captured = writerHost();
  if (!captured?.accepting) return false;
  const signal = captured.cancellation.signal,
    descriptor = captured.owner.provider.descriptor;
  const assertCapturedCurrent = () => {
    signal.throwIfAborted();
    assertHost(captured, descriptor);
  };
  let assertReadCurrent = assertCapturedCurrent;
  const operation = (async () => {
    signal.throwIfAborted();
    let inventory: { id: string; proof: string; assertCurrent: () => void } | undefined;
    if (
      (
        await qualifyWriterEntries('craft', [inventoryId], signal, (read) => {
          inventory = read;
        })
      ).length !== 1 ||
      !inventory
    )
      return false;
    const qualified = inventory;
    assertReadCurrent = () => {
      assertCapturedCurrent();
      qualified.assertCurrent();
    };
    const { documentParseInventory, ...source } = JSON.parse(qualified.proof) as SourceSnapshot;
    if (!documentParseInventory || !source.documentParse || source.work.namespace !== 'global')
      return false;
    const sourceProof = vectorDigest(source),
      ids = new Set(entryIds),
      db = vectorWriterDb();
    if (ids.size !== entryIds.length) return false;
    const readEntries = () =>
      db
        .prepare(
          `SELECT * FROM closure_craft_entry WHERE craft_id IN (SELECT value FROM json_each(?)) ORDER BY craft_id`,
        )
        .all(JSON.stringify([inventoryId, ...entryIds])) as Array<{
        craft_id: string;
        source_kind: string;
        source_proof_json: string | null;
        content_hash: string | null;
        model: string | null;
        dim: number | null;
      }>;
    const readRows = () =>
      db
        .prepare(`SELECT * FROM closure_vector_payload WHERE lane='craft' AND owner_kind='craft' AND policy=?
      AND retired=0 AND owner_hash IS NOT NULL AND entry_id IN (SELECT value FROM json_each(?)) ORDER BY entry_id,payload_key`)
        .all(VECTOR_POLICIES.documentParse, JSON.stringify(entryIds)) as Projection[];
    const entries = readEntries(),
      rows = readRows(),
      entryById = new Map(entries.map((row) => [row.craft_id, row]));
    if (
      entries.length !== ids.size + 1 ||
      rows.length !== ids.size ||
      new Set(rows.map((row) => row.entry_id)).size !== ids.size
    )
      return false;
    const index = entryById.get(inventoryId);
    if (index?.source_kind !== 'document_parse' || index.source_proof_json !== qualified.proof)
      return false;
    const groups = new Map<string, Array<{ row: Projection; payload: VectorPayload }>>();
    for (const row of rows) {
      const owner = entryById.get(row.entry_id);
      const binding = vectorBindingSchema.parse(JSON.parse(row.binding_json)),
        payload = vectorPayloadSchema.parse(JSON.parse(row.payload_json));
      if (
        row.effect_error !== null ||
        !ids.has(row.entry_id) ||
        owner?.source_kind !== 'document_parse' ||
        !owner.source_proof_json ||
        vectorDigest(JSON.parse(owner.source_proof_json)) !== sourceProof ||
        vectorDigest(JSON.parse(row.source_json)) !== sourceProof ||
        owner.content_hash !== row.owner_hash ||
        owner.model !== descriptor.model ||
        owner.dim !== descriptor.dimension ||
        binding.work.namespace !== 'global' ||
        binding.spaceId !== space(descriptor, VECTOR_POLICIES.documentParse) ||
        binding.dimension !== descriptor.dimension ||
        payload.entryId !== row.entry_id ||
        payload.vectorId !== row.vector_id ||
        payload.vectorKind !== 'body' ||
        vectorPayloadKey(binding, payload) !== row.payload_key ||
        vectorDigest(payload.sourceRefs) !== vectorDigest(source.refs) ||
        typeof payload.provenance.assemblyHash !== 'string' ||
        payload.sourceFingerprint !==
          vectorDigest({ snapshot: source, assemblyHash: payload.provenance.assemblyHash })
      )
        return false;
      const group = groups.get(row.binding_json) ?? [];
      group.push({ row, payload });
      groups.set(row.binding_json, group);
    }
    const current = () => {
      assertCapturedCurrent();
      qualified.assertCurrent();
      if (
        JSON.stringify(readEntries()) !== JSON.stringify(entries) ||
        JSON.stringify(readRows()) !== JSON.stringify(rows)
      ) {
        throw new Error('vector-integration/document-parse-readback-raced');
      }
    };
    assertReadCurrent = current;
    current();
    for (const [json, group] of groups) {
      const binding = vectorBindingSchema.parse(JSON.parse(json));
      const store = await storeFor(captured, binding);
      current();
      let read: { records: Awaited<ReturnType<VectorStore['get']>> } | { error: unknown };
      try {
        read = { records: await store.get(group.map((item) => item.row.payload_key)) };
      } catch (error) {
        read = { error };
      }
      // Source/model/SQL refusal is independent of native storage corruption.
      current();
      if ('error' in read) {
        if (captured.stores.has(vectorDigest(binding)))
          captured.invalidStores.add(vectorDigest(binding));
        getLogger().warn(
          { inventoryId, err: String(read.error) },
          'parsed vector payload readback unavailable',
        );
        return false;
      }
      for (const { row, payload } of group) {
        const record = read.records.get(row.payload_key);
        if (!record || vectorDigest(record.payload) !== vectorDigest(payload)) return false;
        validateVector(record.vector, binding.dimension);
      }
    }
    current();
    return true;
  })();
  captured.operations.add(operation);
  const outcome = await operation.then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
  captured.operations.delete(operation);
  if (captured.invalidStores.size) {
    try {
      await pruneIdleStores(captured);
    } catch (cleanup) {
      if ('error' in outcome)
        throw new AggregateError(
          [outcome.error, cleanup],
          'vector-integration/document-parse-readback-cleanup-failed',
          { cause: cleanup },
        );
      throw cleanup;
    }
    // Only this cleanup introduced an await after the operation's final guard.
    if (!('error' in outcome)) assertReadCurrent();
  }
  if ('error' in outcome) throw outcome.error;
  return outcome.value;
}

/** No result cache: qualify the complete current SQL set before either candidate window. */
export async function qualifyWriterEntries(
  lane: 'entry' | 'craft',
  ids: readonly string[],
  signal?: AbortSignal,
  onQualified?: (read: { id: string; proof: string; assertCurrent: () => void }) => void,
): Promise<string[]> {
  signal?.throwIfAborted();
  if (ids.length === 0) return [];
  const table = lane === 'entry' ? 'closure_entry' : 'closure_craft_entry',
    column = lane === 'entry' ? 'entry_id' : 'craft_id';
  const qualified: Array<{
    id: string;
    current: (memo?: SourceReaderPassMemo) => boolean;
    proof: string;
  }> = [];
  const db = vectorWriterDb();
  const rowMap = new Map<
    string,
    { source_kind: string; source_proof_json: string; project_id?: string }
  >();
  const batchSelect = db.prepare(
    `SELECT ${column} AS id, source_kind, source_proof_json${lane === 'entry' ? ', project_id' : ''} FROM ${table} WHERE ${column} IN (SELECT value FROM json_each(?)) AND source_proof_json IS NOT NULL`,
  );
  for (let offset = 0; offset < ids.length; offset += 500) {
    signal?.throwIfAborted();
    const slice = ids.slice(offset, offset + 500);
    const fetched = batchSelect.all(JSON.stringify(slice)) as Array<{
      id: string;
      source_kind: string;
      source_proof_json: string;
      project_id?: string;
    }>;
    for (const r of fetched) rowMap.set(r.id, r);
  }
  if (rowMap.size === 0) return [];
  // Pre-warm lazy modules once before the scan so pass1Memo never crosses an async boundary.
  if (!cachedObserverMod) cachedObserverMod = await import('../fs/sourceObserver');
  if (!cachedNativeReceiptMod)
    cachedNativeReceiptMod = await import('../runtime/nativeChapterSourceReceipt');
  let pass1Memo = createSourceReaderPassMemo();
  const QUALIFY_YIELD_CHUNK = 8;
  for (let idx = 0; idx < ids.length; idx += 1) {
    const id = ids[idx]!;
    if (idx > 0 && idx % QUALIFY_YIELD_CHUNK === 0) {
      await yieldToEventLoop(undefined, signal ? { signal } : undefined);
      signal?.throwIfAborted();
      // Never reuse synchronous pass memo across an async yield boundary.
      pass1Memo = createSourceReaderPassMemo();
    }
    signal?.throwIfAborted();
    const row = rowMap.get(id);
    if (!row?.source_proof_json) continue;
    try {
      const proofKey = `${row.source_kind}\0${lane === 'entry' ? (row.project_id ?? '') : ''}\0${row.source_proof_json}`;
      if (row.source_kind !== 'document_parse') {
        const cached = pass1Memo.proofResult.get(proofKey);
        if (cached !== undefined) {
          if (cached.ok)
            qualified.push({ id, current: cached.reader, proof: row.source_proof_json });
          continue;
        }
      }
      const snapshot = JSON.parse(row.source_proof_json) as SourceSnapshot;
      if (row.source_kind === 'document_parse') {
        let parser = cachedDocumentParseMod;
        if (!parser) {
          parser = await import('./documentParseIndexConsumer');
          cachedDocumentParseMod = parser;
          // Invalidate pass1Memo immediately after crossing an async import boundary
          // — including before the `continue` early exit below.
          pass1Memo = createSourceReaderPassMemo();
        }
        signal?.throwIfAborted();
        if (!parser.hasDocumentParseIndexProof(snapshot.documentParse)) continue;
      }
      if (
        lane === 'entry'
          ? snapshot.work.namespace !== 'project' || snapshot.work.registryId !== row.project_id
          : snapshot.work.namespace !== 'global'
      )
        continue;
      const syncReader = tryBuildSourceReaderSync(snapshot, false, signal);
      let current: (memo?: SourceReaderPassMemo) => boolean;
      if (syncReader) {
        current = syncReader;
      } else {
        current = await sourceReader(snapshot, false, signal);
        signal?.throwIfAborted();
        pass1Memo = createSourceReaderPassMemo();
      }
      const ok = current(pass1Memo);
      signal?.throwIfAborted();
      if (row.source_kind !== 'document_parse' && !snapshot.documentParse) {
        pass1Memo.proofResult.set(proofKey, { reader: current, ok });
      }
      if (ok) qualified.push({ id, current, proof: row.source_proof_json });
      signal?.throwIfAborted();
    } catch (error) {
      signal?.throwIfAborted();
      getLogger().warn({ entryId: id, err: String(error) }, 'retrieval source proof unavailable');
    }
  }
  if (qualified.length === 0) return [];
  // All source-reader checks have settled. Recheck the original callbacks and
  // exact published proofs at the return boundary with a brand-new pass2Memo
  // (zero reuse from pass1Memo), plus batch-read current proofs from SQLite.
  const proofMap = new Map<string, string | null>();
  const batchProofStmt = db.prepare(
    `SELECT ${column} AS id, source_proof_json FROM ${table} WHERE ${column} IN (SELECT value FROM json_each(?))`,
  );
  const singleProofStmt = db.prepare(`SELECT source_proof_json FROM ${table} WHERE ${column}=?`);
  for (let offset = 0; offset < qualified.length; offset += 500) {
    signal?.throwIfAborted();
    const slice = qualified.slice(offset, offset + 500).map((v) => v.id);
    for (const r of batchProofStmt.all(JSON.stringify(slice)) as Array<{
      id: string;
      source_proof_json: string | null;
    }>) {
      proofMap.set(r.id, r.source_proof_json);
    }
  }
  const pass2Memo = createSourceReaderPassMemo();
  const pass2Checked = new Map<(memo?: SourceReaderPassMemo) => boolean, boolean>();
  const result: string[] = [];
  for (const value of qualified) {
    signal?.throwIfAborted();
    let current = pass2Checked.get(value.current);
    if (current === undefined) {
      current = value.current(pass2Memo);
      pass2Checked.set(value.current, current);
    }
    signal?.throwIfAborted();
    if (!current) continue;
    const proof = proofMap.get(value.id);
    signal?.throwIfAborted();
    if (proof === value.proof) {
      onQualified?.({
        id: value.id,
        proof: value.proof,
        assertCurrent: () => {
          signal?.throwIfAborted();
          if (
            !value.current() ||
            (singleProofStmt.get(value.id) as { source_proof_json: string } | undefined)
              ?.source_proof_json !== value.proof
          )
            throw new Error('archive-entry-source-changed');
          signal?.throwIfAborted();
        },
      });
      result.push(value.id);
    }
  }
  signal?.throwIfAborted();
  return result;
}

function imageProjectionMatches(row: Projection, source: SourceSnapshot): boolean {
  const original = source.original;
  if (original?.kind !== 'image-asset') {
    // Pre-pixel asset proofs cannot qualify a name/summary document as an image vector.
    return (
      original?.kind !== 'asset' ||
      (JSON.parse(original.value) as { asset_type?: string }).asset_type !== 'image'
    );
  }
  const decodedBinding = vectorBindingSchema.safeParse(JSON.parse(row.binding_json));
  const decodedPayload = vectorPayloadSchema.safeParse(JSON.parse(row.payload_json));
  if (!decodedBinding.success || !decodedPayload.success) return false;
  const binding = decodedBinding.data,
    payload = decodedPayload.data;
  const p = payload.provenance,
    revision = imageSourceRevision(source);
  const width = p.imageWidth,
    height = p.imageHeight;
  if (
    row.policy !== VECTOR_POLICIES.images ||
    vectorDigest(binding.work) !== vectorDigest(source.work) ||
    row.entry_id !== registeredAssetEntryId(original.projectId, original.id) ||
    payload.entryId !== row.entry_id ||
    payload.vectorId !== row.vector_id ||
    payload.occurrenceId !== original.id ||
    vectorPayloadKey(binding, payload) !== row.payload_key ||
    p.modality !== 'image' ||
    p.imagePreprocessing !== IMAGE_ASSET_PREPROCESSING ||
    p.imageSourceRevision !== revision ||
    p.imageOriginalSha256 !== original.file.sha256 ||
    p.imageRelativePath !== original.relativePath ||
    p.imageInputIdentity !==
      vectorDigest({
        kind: 'image',
        sourceRevision: revision,
        preprocessing: IMAGE_ASSET_PREPROCESSING,
      }) ||
    typeof width !== 'number' ||
    typeof height !== 'number' ||
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    width <= 0 ||
    height <= 0 ||
    width * height > EMBEDDING_POLICY.maxRgbPixels ||
    typeof p.imageRgbSha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(p.imageRgbSha256) ||
    payload.embeddingInputHash !== imageEmbeddingHash(revision, width, height, p.imageRgbSha256) ||
    typeof p.assemblyHash !== 'string' ||
    payload.sourceFingerprint !==
      vectorDigest({ snapshot: source, assemblyHash: p.assemblyHash }) ||
    vectorDigest(payload.sourceRefs) !== vectorDigest(source.refs)
  )
    return false;
  const owner = vectorWriterDb()
    .prepare(
      'SELECT source_proof_json,content_hash FROM closure_entry WHERE project_id=? AND entry_id=?',
    )
    .get(original.projectId, row.entry_id) as
    | { source_proof_json: string | null; content_hash: string | null }
    | undefined;
  return (
    owner?.content_hash === row.owner_hash &&
    !!owner?.source_proof_json &&
    vectorDigest(JSON.parse(owner.source_proof_json)) === vectorDigest(source)
  );
}
async function qualifiedProjection(
  row: Projection,
  finalGuards?: Array<() => boolean>,
  signal?: AbortSignal,
  archiveRead = false,
  memoBox?: SourceReaderPassMemoBox,
): Promise<boolean> {
  signal?.throwIfAborted();
  if (row.retired || row.owner_hash === null) return false;
  let crossedAwait = false;
  let ownerMeta: OwnerRowMeta | null | undefined;
  if (row.owner_kind !== 'claim') {
    const ownerKey = `${row.owner_kind}\0${row.entry_id}`;
    const initialMemo = memoBox?.current;
    if (initialMemo && initialMemo.ownerRows.has(ownerKey)) {
      ownerMeta = initialMemo.ownerRows.get(ownerKey);
    } else {
      const table = row.owner_kind === 'entry' ? 'closure_entry' : 'closure_craft_entry';
      const column = row.owner_kind === 'entry' ? 'entry_id' : 'craft_id';
      const fetched = vectorWriterDb()
        .prepare(
          `SELECT source_kind,source_proof_json,content_hash FROM ${table} WHERE ${column}=?`,
        )
        .get(row.entry_id) as OwnerRowMeta | undefined;
      ownerMeta = fetched ?? null;
      initialMemo?.ownerRows.set(ownerKey, ownerMeta);
    }
    signal?.throwIfAborted();
    if (
      !ownerMeta ||
      ownerMeta.content_hash === null ||
      ownerMeta.content_hash !== row.owner_hash
    ) {
      if (
        row.policy !== VECTOR_POLICIES.documentParse &&
        ownerMeta?.source_kind !== 'document_parse'
      ) {
        return false;
      }
    }
  }
  const isDocParseRow =
    row.owner_kind !== 'claim' &&
    (row.policy === VECTOR_POLICIES.documentParse || ownerMeta?.source_kind === 'document_parse');
  const preCachedProof = !isDocParseRow
    ? memoBox?.current.proofResult.get(row.source_json)
    : undefined;
  let source: SourceSnapshot;
  let read: (memo?: SourceReaderPassMemo) => boolean;
  let sourceOk: boolean;
  if (preCachedProof && preCachedProof.source !== undefined) {
    source = preCachedProof.source;
    read = preCachedProof.reader;
    sourceOk = preCachedProof.ok;
  } else {
    try {
      source = JSON.parse(row.source_json) as SourceSnapshot;
    } catch (error) {
      if (error instanceof SyntaxError) return false;
      throw error;
    }
    if (!source || typeof source !== 'object' || Array.isArray(source)) return false;
    if (isDocParseRow) {
      if (
        row.policy !== VECTOR_POLICIES.documentParse ||
        ownerMeta?.source_kind !== 'document_parse' ||
        !ownerMeta.source_proof_json
      )
        return false;
      let ownerSource: SourceSnapshot;
      try {
        ownerSource = JSON.parse(ownerMeta.source_proof_json) as SourceSnapshot;
      } catch (error) {
        if (error instanceof SyntaxError) return false;
        throw error;
      }
      if (!ownerSource || typeof ownerSource !== 'object' || Array.isArray(ownerSource))
        return false;
      let parser = cachedDocumentParseMod;
      if (!parser) {
        parser = await import('./documentParseIndexConsumer');
        cachedDocumentParseMod = parser;
        crossedAwait = true;
        if (memoBox) memoBox.current = createSourceReaderPassMemo();
      }
      signal?.throwIfAborted();
      if (
        !parser.hasDocumentParseIndexProof(source.documentParse) ||
        !parser.hasDocumentParseIndexProof(ownerSource.documentParse) ||
        vectorDigest(ownerSource.documentParse) !== vectorDigest(source.documentParse)
      )
        return false;
    }
    const activeMemo = memoBox?.current;
    const canMemoProof = activeMemo !== undefined && !source.documentParse;
    if (canMemoProof && activeMemo.proofResult.has(row.source_json)) {
      const cached = activeMemo.proofResult.get(row.source_json)!;
      read = cached.reader;
      sourceOk = cached.ok;
    } else {
      const syncReader = tryBuildSourceReaderSync(source, false, signal);
      if (syncReader) {
        read = syncReader;
      } else {
        read = await sourceReader(source, false, signal);
        crossedAwait = true;
        if (memoBox) memoBox.current = createSourceReaderPassMemo();
      }
      signal?.throwIfAborted();
      const postMemo = source.documentParse ? undefined : memoBox?.current;
      sourceOk = read(postMemo);
      if (postMemo)
        postMemo.proofResult.set(row.source_json, { reader: read, ok: sourceOk, source });
    }
  }
  signal?.throwIfAborted();
  if (!sourceOk) return false;
  signal?.throwIfAborted();
  if (!imageProjectionMatches(row, source)) return false;
  signal?.throwIfAborted();
  if (
    (source.original?.kind === 'image-asset' || source.documentParse || archiveRead) &&
    finalGuards
  ) {
    finalGuards.push(() => {
      signal?.throwIfAborted();
      const sourceCurrent = read();
      signal?.throwIfAborted();
      if (!sourceCurrent) return false;
      const current = vectorWriterDb()
        .prepare('SELECT * FROM closure_vector_payload WHERE payload_key=?')
        .get(row.payload_key);
      signal?.throwIfAborted();
      const matches =
        vectorDigest(current ?? null) === vectorDigest(row) && imageProjectionMatches(row, source);
      signal?.throwIfAborted();
      return matches;
    });
  }
  if (row.owner_kind === 'claim') {
    signal?.throwIfAborted();
    const matches =
      source.original?.kind === 'claim' &&
      row.owner_hash === vectorDigest(source.original.condensed);
    signal?.throwIfAborted();
    return matches;
  }
  signal?.throwIfAborted();
  // Only reuse pre-fetched ownerMeta when zero async yields occurred inside this call.
  if (memoBox && !crossedAwait) {
    return (
      ownerMeta !== null &&
      ownerMeta !== undefined &&
      ownerMeta.content_hash !== null &&
      ownerMeta.content_hash === row.owner_hash
    );
  }
  const current = vectorWriterDb()
    .prepare(
      row.owner_kind === 'entry'
        ? 'SELECT content_hash FROM closure_entry WHERE entry_id=?'
        : 'SELECT content_hash FROM closure_craft_entry WHERE craft_id=?',
    )
    .get(row.entry_id) as { content_hash: string | null } | undefined;
  signal?.throwIfAborted();
  return current?.content_hash !== null && current?.content_hash === row.owner_hash;
}

/** Complete SQL eligibility is supplied before ANN; every returned physical key is requalified afterwards. */
export async function searchWriterVectors(
  query: string,
  lane: 'entry' | 'craft',
  eligibleIds: readonly string[],
  limit: number,
  options: {
    projectId?: string;
    signal?: AbortSignal;
    session?: RetrievalQuerySession;
    claims?: boolean;
    onArchiveSelection?: (basis: unknown, assertCurrent: () => void) => void;
  } = {},
): Promise<Array<{ entryId: string; vectorKind: string; distance: number }>> {
  options.signal?.throwIfAborted();
  if (
    !host?.accepting &&
    !closing &&
    !target &&
    query.trim() &&
    eligibleIds.length > 0 &&
    localColdStartHook
  ) {
    try {
      await localColdStartHook(options.signal);
    } catch (error) {
      if (options.signal?.aborted) throw error;
    }
    options.signal?.throwIfAborted();
  }
  const captured = host;
  const operation = searchWriterVectorsImpl(query, lane, eligibleIds, limit, options);
  captured?.operations.add(operation);
  try {
    return await operation;
  } finally {
    captured?.operations.delete(operation);
  }
}
async function searchWriterVectorsImpl(
  query: string,
  lane: 'entry' | 'craft',
  eligibleIds: readonly string[],
  limit: number,
  options: {
    projectId?: string;
    signal?: AbortSignal;
    session?: RetrievalQuerySession;
    claims?: boolean;
    onArchiveSelection?: (basis: unknown, assertCurrent: () => void) => void;
  } = {},
): Promise<Array<{ entryId: string; vectorKind: string; distance: number }>> {
  const captured = host;
  options.signal?.throwIfAborted();
  if (!captured?.accepting || !query.trim() || !eligibleIds.length) {
    const accepting = captured?.accepting;
    options.onArchiveSelection?.(
      {
        recipe: 'writer-vector-query:v1',
        requiresEligibleInventory: !!captured?.accepting && !!query.trim(),
        state: !captured?.accepting ? 'unavailable' : 'empty-query-or-selection',
      },
      () => {
        options.signal?.throwIfAborted();
        if (host !== captured || captured?.accepting !== accepting)
          throw new Error('archive-vector-selection-changed');
      },
    );
    return [];
  }
  const descriptor = captured.owner.provider.descriptor;
  const signal = AbortSignal.any([
    captured.cancellation.signal,
    ...(options.signal ? [options.signal] : []),
    ...(descriptor.mode === 'remote'
      ? [AbortSignal.timeout(REMOTE_EMBEDDING_REQUEST_TIMEOUT_MS)]
      : []),
  ]);
  signal.throwIfAborted();
  const readRows = () =>
    getDb()
      .prepare(
        'SELECT * FROM closure_vector_payload WHERE lane=? AND retired=0 AND owner_hash IS NOT NULL AND entry_id IN (SELECT value FROM json_each(?)) AND owner_kind IN (SELECT value FROM json_each(?))',
      )
      .all(
        lane,
        JSON.stringify(eligibleIds),
        JSON.stringify(
          options.claims ? ['claim'] : lane === 'entry' ? ['entry'] : ['craft', 'claim'],
        ),
      ) as Projection[];
  signal.throwIfAborted();
  const rows = readRows(),
    sourceGuards: Array<() => boolean> = [];
  if (!cachedObserverMod) cachedObserverMod = await import('../fs/sourceObserver');
  if (!cachedNativeReceiptMod)
    cachedNativeReceiptMod = await import('../runtime/nativeChapterSourceReceipt');
  const passMemoBox: SourceReaderPassMemoBox = { current: createSourceReaderPassMemo() };
  const seedOwnerRows = (memo: SourceReaderPassMemo, targetRows: readonly Projection[]) => {
    const db = vectorWriterDb();
    for (const kind of ['entry', 'craft'] as const) {
      const missing: string[] = [];
      for (const r of targetRows) {
        if (r.owner_kind === kind && !memo.ownerRows.has(`${kind}\0${r.entry_id}`)) {
          missing.push(r.entry_id);
        }
      }
      if (missing.length === 0) continue;
      const unique = [...new Set(missing)];
      const table = kind === 'entry' ? 'closure_entry' : 'closure_craft_entry';
      const col = kind === 'entry' ? 'entry_id' : 'craft_id';
      const stmt = db.prepare(
        `SELECT ${col} AS id, source_kind, source_proof_json, content_hash FROM ${table} WHERE ${col} IN (SELECT value FROM json_each(?))`,
      );
      for (let offset = 0; offset < unique.length; offset += 500) {
        const slice = unique.slice(offset, offset + 500);
        for (const id of slice) memo.ownerRows.set(`${kind}\0${id}`, null);
        for (const fetched of stmt.all(JSON.stringify(slice)) as Array<
          { id: string } & OwnerRowMeta
        >) {
          memo.ownerRows.set(`${kind}\0${fetched.id}`, {
            source_kind: fetched.source_kind,
            source_proof_json: fetched.source_proof_json,
            content_hash: fetched.content_hash,
          });
        }
      }
    }
  };
  seedOwnerRows(passMemoBox.current, rows);
  const spaceByPolicy = new Map<string, string>();
  const eligible: Projection[] = [];
  for (const row of rows) {
    signal.throwIfAborted();
    const parsedBinding = parseVectorBindingCached(row.binding_json);
    if (!parsedBinding) continue;
    const binding = parsedBinding.binding;
    let expectedSpace = spaceByPolicy.get(row.policy);
    if (expectedSpace === undefined) {
      expectedSpace = space(descriptor, row.policy);
      spaceByPolicy.set(row.policy, expectedSpace);
    }
    if (
      binding.spaceId === expectedSpace &&
      binding.dimension === descriptor.dimension &&
      (lane !== 'entry' ||
        (binding.work.namespace === 'project' && binding.work.registryId === options.projectId))
    ) {
      const isDocParse = row.policy === VECTOR_POLICIES.documentParse;
      if (
        await qualifiedProjection(
          row,
          options.onArchiveSelection ? sourceGuards : undefined,
          signal,
          !!options.onArchiveSelection,
          isDocParse ? undefined : passMemoBox,
        )
      ) {
        eligible.push(row);
      }
      if (isDocParse) {
        passMemoBox.current = createSourceReaderPassMemo();
      }
    }
    signal.throwIfAborted();
  }
  const archiveGuard = () => {
    options.signal?.throwIfAborted();
    assertHost(captured, descriptor);
    if (
      JSON.stringify(readRows()) !== JSON.stringify(rows) ||
      !sourceGuards.every((guard) => guard())
    )
      throw new Error('archive-vector-selection-changed');
  };
  const archiveBasis = {
    recipe: 'writer-vector-query:v1',
    requiresEligibleInventory: true,
    descriptor,
    selectionRevision: captured.selectionRevision,
    rows,
    eligible,
  };
  if (!eligible.length) {
    archiveGuard();
    options.onArchiveSelection?.(archiveBasis, archiveGuard);
    return [];
  }
  assertHost(captured, descriptor);
  signal.throwIfAborted();
  const requestId = randomUUID();
  const result = await captured.owner.provider.embed(
    {
      projectId: options.projectId ?? 'global',
      requestId,
      logicalQueryId: `query:${vectorDigest(query)}`,
      indexGeneration: descriptor.recipeId,
      selectionRevision: captured.selectionRevision,
      priority: 'foreground',
      signal,
    },
    [
      options.claims
        ? { kind: 'document', title: '', text: query }
        : { kind: 'query', text: query },
    ],
    options.session,
  );
  assertHost(captured, descriptor);
  signal.throwIfAborted();
  if (
    result.recipe.id !== descriptor.recipeId ||
    result.requestId !== requestId ||
    result.projectId !== (options.projectId ?? 'global') ||
    result.indexGeneration !== descriptor.recipeId ||
    result.selectionRevision !== captured.selectionRevision ||
    result.vectors.length !== 1
  )
    throw new Error('vector-integration/query-scope-mismatch');
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new Error('vector-retrieval/invalid-query-budget');
  }
  const imageGuards = new Map<string, Array<() => boolean>>();
  const eligibleIdSet = new Set(eligibleIds);
  const groups = new Map<string, Projection[]>();
  for (const row of eligible) {
    const list = groups.get(row.binding_json);
    if (list) list.push(row);
    else groups.set(row.binding_json, [row]);
  }
  const rawCandidates: VectorCandidate[] = [];
  for (const [bindingJson, group] of groups) {
    const parsedBinding = parseVectorBindingCached(bindingJson);
    if (!parsedBinding) continue;
    const { binding, digest: bindingDigest } = parsedBinding;
    signal.throwIfAborted();
    const store = await storeFor(captured, binding, bindingDigest);
    signal.throwIfAborted();
    const storeBindingDigest =
      store instanceof SqliteVecVectorStore ? store.bindingDigest : vectorDigest(store.binding);
    if (bindingDigest !== storeBindingDigest) {
      throw new Error('vector-retrieval/binding-changed');
    }
    const rowBudget = Math.max(limit, group.length);
    const searchResult = await store.search(
      result.vectors[0]!,
      group.map((row) => row.payload_key),
      { limit: rowBudget, rowBudget, deduplicateEntries: false },
    );
    signal.throwIfAborted();
    assertHost(captured, descriptor);
    signal.throwIfAborted();
    for (const candidate of searchResult.candidates) {
      rawCandidates.push(candidate);
    }
  }
  rawCandidates.sort((a, b) => a.distance - b.distance);
  // Brand-new Pass 2 memo constructed strictly AFTER every `await storeFor` / `await store.search`
  // completes (zero reuse from Pass 1, zero cross-await persistence). Hydrating in global distance
  // order stops once `limit` live-qualified distinct entries are confirmed.
  const payloadByKeyStmt = getDb().prepare(
    'SELECT * FROM closure_vector_payload WHERE payload_key=?',
  );
  const hydrateMemoBox: SourceReaderPassMemoBox = { current: createSourceReaderPassMemo() };
  const best = new Map<string, { entryId: string; vectorKind: string; distance: number }>();
  for (const candidate of rawCandidates) {
    signal.throwIfAborted();
    if (best.size >= limit) break;
    if (best.has(candidate.entryId)) continue;
    const row = payloadByKeyStmt.get(candidate.key) as Projection | undefined;
    signal.throwIfAborted();
    if (!row || !eligibleIdSet.has(row.entry_id) || row.entry_id !== candidate.entryId) continue;
    const guards: Array<() => boolean> = [];
    const isDocParse = row.policy === VECTOR_POLICIES.documentParse;
    if (
      await qualifiedProjection(row, guards, signal, false, isDocParse ? undefined : hydrateMemoBox)
    ) {
      signal.throwIfAborted();
      if (guards.length && !guards.every((guard) => guard())) {
        if (isDocParse) hydrateMemoBox.current = createSourceReaderPassMemo();
        continue;
      }
      best.set(row.entry_id, {
        entryId: candidate.entryId,
        vectorKind: candidate.vectorKind,
        distance: candidate.distance,
      });
      if (guards.length) imageGuards.set(row.entry_id, guards);
    }
    if (isDocParse) hydrateMemoBox.current = createSourceReaderPassMemo();
    signal.throwIfAborted();
  }
  assertHost(captured, descriptor);
  signal.throwIfAborted();
  const selected: Array<{ entryId: string; vectorKind: string; distance: number }> = [];
  for (const hit of best.values()) {
    signal.throwIfAborted();
    if (imageGuards.has(hit.entryId) && !imageGuards.get(hit.entryId)!.every((guard) => guard()))
      continue;
    signal.throwIfAborted();
    selected.push(hit);
  }
  signal.throwIfAborted();
  if (options.onArchiveSelection) {
    archiveGuard();
    options.onArchiveSelection({ ...archiveBasis, selected }, archiveGuard);
  }
  return selected;
}

/** Synchronous repository deletes only retire exact known addresses; the existing sweep performs I/O later. */
export async function reconcileVectorPayloads(
  options: { projectId?: string } = {},
): Promise<{ removed: number; unknown: number; unpublished: number }> {
  const captured = host;
  if (!captured?.accepting) return { removed: 0, unknown: 0, unpublished: 0 };
  const operation = reconcileVectorPayloadsImpl(captured, options);
  captured.operations.add(operation);
  try {
    return await operation;
  } finally {
    captured.operations.delete(operation);
    await pruneIdleStores(captured);
  }
}
async function reconcileVectorPayloadsImpl(
  captured: Host,
  options: { projectId?: string },
): Promise<{ removed: number; unknown: number; unpublished: number }> {
  const rows = (
    options.projectId === undefined
      ? getDb().prepare('SELECT * FROM closure_vector_payload').all()
      : getDb()
          .prepare(`SELECT * FROM closure_vector_payload WHERE lane='entry' AND json_extract(binding_json,'$.work.namespace')='project'
      AND json_extract(binding_json,'$.work.registryId')=?`)
          .all(options.projectId)
  ) as Projection[];
  let removed = 0,
    unknown = 0;
  let processed = 0;
  for (const row of rows.filter((value) => value.retired === 1 && value.rollback_json === null)) {
    if (processed > 0 && processed % 4 === 0) {
      await yieldToEventLoop();
    }
    processed += 1;
    // Fence preparations that began before this destructive effect, and refuse new preparation
    // while it is physically unsettled. No queue or persistent generation authority is introduced.
    if (
      !getDb()
        .prepare(
          'SELECT 1 FROM closure_vector_payload WHERE payload_key=? AND retired=1 AND rollback_json IS NULL',
        )
        .get(row.payload_key)
    )
      continue;
    captured.deletionFence = {};
    captured.deleting++;
    try {
      const store = await storeFor(captured, JSON.parse(row.binding_json) as VectorBinding);
      await store.remove([row.payload_key]);
      if ((await store.get([row.payload_key])).has(row.payload_key))
        throw new Error('vector-integration/delete-unacknowledged');
      removed += getDb()
        .prepare(
          'DELETE FROM closure_vector_payload WHERE payload_key=? AND retired=1 AND rollback_json IS NULL',
        )
        .run(row.payload_key).changes;
    } catch (error) {
      unknown++;
      getDb()
        .prepare('UPDATE closure_vector_payload SET effect_error=? WHERE payload_key=?')
        .run(String(error), row.payload_key);
    } finally {
      captured.deleting--;
    }
  }
  return {
    removed,
    unknown,
    unpublished: rows.filter((row) => !row.retired && row.owner_hash === null).length,
  };
}

export async function hasCurrentVectorProjection(
  lane: 'entry' | 'craft',
  entryId: string,
  policy: VectorPolicy,
): Promise<boolean> {
  const backfillMode = getNonBlockingVectorBackfillMode();
  if (backfillMode === 'skip-vector-embed')
    return hasStoredVectorProjectionMetadata(vectorWriterDb(), lane, entryId, policy);
  const captured = writerHost();
  if (!captured?.accepting)
    return backfillMode === 'defer-cold-start'
      ? hasStoredVectorProjectionMetadata(vectorWriterDb(), lane, entryId, policy)
      : false;
  const operation = hasCurrentVectorProjectionImpl(captured, lane, entryId, policy);
  captured.operations.add(operation);
  try {
    return await operation;
  } finally {
    captured.operations.delete(operation);
    if (captured.invalidStores.size) await pruneIdleStores(captured);
  }
}
async function hasCurrentVectorProjectionImpl(
  captured: Host,
  lane: 'entry' | 'craft',
  entryId: string,
  policy: VectorPolicy,
): Promise<boolean> {
  const descriptor = captured.owner.provider.descriptor;
  const ownerKind = policy === VECTOR_POLICIES.claims ? 'claim' : lane;
  const read = () =>
    vectorWriterDb()
      .prepare(
        `SELECT * FROM closure_vector_payload WHERE lane=? AND entry_id=? AND owner_kind=? AND owner_hash IS NOT NULL AND retired=0 AND policy=? ORDER BY payload_key`,
      )
      .all(lane, entryId, ownerKind, policy) as Projection[];
  const rows = read(),
    baseline = JSON.stringify(rows),
    expectedKinds = expectedVectorKinds(policy);
  if (rows.length !== expectedKinds.length) return false;
  const kinds = new Set<string>(),
    finalGuards: Array<() => boolean> = [];
  for (const row of rows) {
    const decodedBinding = vectorBindingSchema.safeParse(JSON.parse(row.binding_json));
    const decodedPayload = vectorPayloadSchema.safeParse(JSON.parse(row.payload_json));
    if (!decodedBinding.success || !decodedPayload.success) return false;
    const binding = decodedBinding.data,
      payload = decodedPayload.data;
    if (
      binding.spaceId !== space(descriptor, policy) ||
      binding.dimension !== descriptor.dimension ||
      kinds.has(payload.vectorKind) ||
      !expectedKinds.includes(payload.vectorKind) ||
      vectorPayloadKey(binding, payload) !== row.payload_key ||
      !(await qualifiedProjection(row))
    )
      return false;
    kinds.add(payload.vectorKind);
    let store: VectorStore | undefined;
    try {
      store = await storeFor(captured, binding);
      const record = (await store.get([row.payload_key])).get(row.payload_key);
      assertHost(captured, descriptor);
      if (!record || vectorDigest(record.payload) !== vectorDigest(payload)) return false;
      validateVector(record.vector, binding.dimension);
      if (!(await qualifiedProjection(row, finalGuards))) return false;
    } catch (error) {
      const key = vectorDigest(binding);
      if (captured.stores.get(key)) captured.invalidStores.add(key);
      getLogger().warn(
        { entryId, policy, err: String(error) },
        'vector payload readback unavailable; writer repair required',
      );
      return false;
    }
  }
  return (
    finalGuards.every((guard) => guard()) &&
    JSON.stringify(read()) === baseline &&
    rows.every((row) => {
      const current = vectorWriterDb()
        .prepare('SELECT retired,owner_hash FROM closure_vector_payload WHERE payload_key=?')
        .get(row.payload_key) as { retired: number; owner_hash: string | null } | undefined;
      return current?.retired === 0 && current.owner_hash === row.owner_hash;
    })
  );
}
