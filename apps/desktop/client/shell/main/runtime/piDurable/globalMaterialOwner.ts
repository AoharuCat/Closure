import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  realpathSync,
  type BigIntStats,
} from 'node:fs';
import path from 'node:path';
import { isPromise } from 'node:util/types';
import type Database from 'better-sqlite3';
import { createModels } from '@earendil-works/pi-ai';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { IpcMainInvokeEvent } from 'electron';
import {
  materialSchema,
  nativeGlobalMaterialBindingSchema,
  type PiNativeGlobalMaterialBinding,
  type PiNativeGlobalMaterialParserOriginal,
  type PiRunBudgetBindingBlock,
} from '@closure/shared-contracts';
import { openClosurePiDurableRuntime, type ClosurePiDurableRuntime } from './factory';
import { openingStoreKey } from './storage';
import { CLOSURE_PI_HOST_SCHEMA_VERSION, applyClosurePiHostSchema } from './hostSchema';
import { BetterSqliteAdapter, type BetterSqliteTransactionContext } from './sqliteAdapter';
import { SqliteStorage } from '@earendil-works/pi-durable/storage/sqlite';
import type { NativeRestoreResourceHold } from './nativeRestoreAuthorWrite';
import { createNativeAuthorActionWriter } from './nativeAuthorActionWrite';
import { nativeSourceHash, nativeSourceJson } from './nativeOperationTool';
import { requireCurrentMainFrame } from '../../ipc/nativeMainFrame';
import { openManagedSqliteDatabase } from '../../db';
import { resolveRegistryStateRoot } from '../../db/registryStateRoot';
import {
  completedWorkspaceMigration,
  userWorkspaceIdentity,
} from '../../fs/identityMigrationProof';
import {
  WORKSPACE_DIRECTORY_NAME,
  LEGACY_WORKSPACE_DIRECTORY_NAME,
} from '@closure/shared-contracts';
import { nativeConsumedFileStateSchema } from '../nativeChapterSourceReceipt';
import { BYTE_LIMIT } from '../nativeConsumedFiles';
import { isPlainObject } from './runBudget';
import {
  assertLocalFailureProjection,
  localFailureProjection,
  validateCurrentLocalFailure,
  validateLocalFailure,
  validateLocalFailurePublication,
  type NativeGlobalMaterialLocalFailure,
  type NativeGlobalMaterialLocalReceipt,
} from './globalMaterialLocalOutcome';
import {
  assertPublicationObserved,
  validatePublicationObservation,
  type GlobalMaterialPublicationObservation,
} from './globalMaterialPublication';
import {
  validateCueArtifactIntent,
  cueArtifactProjection,
  assertCueArtifactProjection,
  assertCueArtifactSource,
  validateCueArtifactObservation,
  type CueArtifactObservation,
} from './globalMaterialPublication';
import type {
  NativeCueArtifactIntent,
  NativeCueArtifactReceipt,
} from '@closure/shared-contracts/contracts/native-cue-artifact';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import { materialIdFor, materialSourcePath } from '../../ipc/toolHandlers/materialIngest';
import type { DocumentParseNativeOwnerRegistration } from '../../research/documentParseService';
import type { DocumentParseIndexWrite } from '../../research/documentParseService';
import {
  readGlobalMaterialIndexInventoryFrame,
  captureGlobalMaterialDerivedIndexSources,
  GlobalMaterialDerivedIndexAdmissionError,
  type GlobalMaterialDerivedIndexInput,
  type GlobalMaterialDerivedIndexAction,
  type GlobalMaterialIndexInventory,
} from './globalMaterialDerivedIndex';
export type {
  GlobalMaterialDerivedIndexInput,
  GlobalMaterialDerivedIndexAction,
  GlobalMaterialDerivedIndexSource,
  GlobalMaterialDerivedIndexRequest,
  GlobalMaterialIndexInventory,
} from './globalMaterialDerivedIndex';
export { GlobalMaterialDerivedIndexAdmissionError } from './globalMaterialDerivedIndex';
import type { DocumentParseIndexRead } from '../../db/documentParseIndexConsumer';
import {
  GLOBAL_PARSER_DOCUMENTS_SQL,
  globalDocumentParserPending,
  type GlobalParserDocumentRow,
} from './globalDocumentParserPending';

export interface GlobalMaterialRoots {
  readonly registryStateRoot: string;
  readonly materialsRoot: string;
}
export interface GlobalMaterialOwnerOptions {
  readonly roots?: GlobalMaterialRoots;
  readonly now?: () => number;
  /** Synchronous validation-only veto inside initial binding's transaction.
   * Cannot grant enrollment or replace the owner's physical qualification. */
  readonly assertInitialBindingCurrent?: () => void;
}
export interface GlobalMaterialBootstrapQualification {
  readonly kind: 'trusted-initial-library-bootstrap';
  assertCurrent(): void;
}
export interface GlobalMaterialLegacyAdoptionQualification {
  readonly kind: 'qualified-legacy-adoption';
  assertCurrent(): void;
}
/** Positive first-deployment evidence is supplied by main's release owner, never IPC JSON. */
export interface GlobalMaterialInitialReleaseEvidence {
  readonly kind: 'first-native-owner-release';
  readonly releaseId: string;
  assertNoPriorNativeOwner(): void;
}
export interface CapturedGlobalMaterialAuthorization {
  readonly kind: 'native-global-material-capture';
  readonly scope: PiNativeGlobalMaterialBinding['scope'];
  readonly binding: PiNativeGlobalMaterialBinding;
  assertCurrent(): void;
}
export interface GlobalMaterialSourceReceipt {
  readonly kind: 'global-material-parser-source-admission';
  readonly scope: PiNativeGlobalMaterialBinding['scope'];
  readonly conversationId: string;
  readonly submissionId: string;
  readonly entryId: string;
}
export interface GlobalMaterialPublicationReceipt {
  readonly kind: 'global-material-publication-completion';
  readonly scope: PiNativeGlobalMaterialBinding['scope'];
  readonly conversationId: string;
  readonly submissionId: string;
  readonly entryId: string;
  readonly originalRequestId: string;
}
interface PublicationCompletion {
  readonly version: 1;
  readonly originalRequestId: string;
  readonly originalSha256: string;
  readonly admission: GlobalMaterialSourceReceipt;
  readonly intendedAfterSha256: string;
  readonly observed: GlobalMaterialPublicationObservation;
}
export interface GlobalMaterialResource {
  seal(): NativeRestoreResourceHold;
  closed?(): void;
}
export type GlobalMaterialPublicationFact =
  | {
      readonly kind: 'parser';
      readonly original: PiNativeGlobalMaterialParserOriginal;
      readonly admission: GlobalMaterialSourceReceipt;
      readonly completion?: GlobalMaterialPublicationReceipt;
      readonly observed?: GlobalMaterialPublicationObservation;
    }
  | {
      readonly kind: 'failure';
      readonly outcome: NativeGlobalMaterialLocalFailure;
      readonly admission: NativeGlobalMaterialLocalReceipt;
      readonly completion?: NativeGlobalMaterialLocalReceipt;
      readonly observed?: GlobalMaterialPublicationObservation;
    };
export interface GlobalMaterialPendingCounts {
  readonly attempts: number;
  readonly occurrences: number;
  readonly unfinishedTasks: number;
  readonly parserJobs: number;
  readonly parserUpstreamJobs: number;
}
export interface GlobalMaterialCloseReceipt {
  readonly dbPath: string;
  readonly ownerId: string;
  readonly durableUnknownReceipts: GlobalMaterialPendingCounts;
  readonly resourcesJoined: number;
}
export interface GlobalMaterialOwnerRuntime {
  publishCueArtifact(
    capture: CapturedGlobalMaterialAuthorization | undefined,
    input: { sourcePath: string; sourceByteHash: string; relativePath: string; content: string },
    assertSourceCurrent: () => void,
  ): Promise<NativeCueArtifactReceipt>;
  reconcileCueArtifacts(sourcePath: string, assertSourceCurrent: () => void): Promise<void>;
  /** Qualified physical locators; immutable binding remains the historical fact. */
  readonly resourceRoots: GlobalMaterialRoots;
  readonly dbPath: string;
  readonly ownerId: string;
  readonly binding: PiNativeGlobalMaterialBinding;
  /** Main calls after resolving/binding this admitted owner, before parser actions. */
  registerDocumentParser(): Promise<void>;
  /** Read only through this incarnation's already-installed parser handle. Never activates it. */
  readonly documentParseIndexRead: DocumentParseIndexRead;
  readonly indexDocumentParseArtifact: DocumentParseIndexWrite;
  readDerivedIndexInventory(): Promise<GlobalMaterialIndexInventory>;
  /** A real native author action. Per-provider-call request/generation metadata is bound later by action.run. */
  admitGlobalMaterialDerivedIndex(
    input: GlobalMaterialDerivedIndexInput,
  ): Promise<GlobalMaterialDerivedIndexAction>;
  captureAuthorizationForMainFrame(
    event: IpcMainInvokeEvent | undefined,
  ): CapturedGlobalMaterialAuthorization;
  captureParserOriginal(input: {
    readonly sourcePath: string;
    readonly registeredMaterialRevision: string;
    readonly derivedContentProof?: string;
    readonly rawSourceWitness: string;
    readonly publication?: PiNativeGlobalMaterialParserOriginal['publication'];
  }): PiNativeGlobalMaterialParserOriginal;
  /** Commits source evidence only; no permission to upload, remotely parse or call a model. */
  assertParserIntakeCurrent(): void;
  runParserIntake<T>(
    capture: CapturedGlobalMaterialAuthorization | undefined,
    work: () => Promise<T>,
  ): Promise<T>;
  readRetainedParserOriginals(sourcePath: string): readonly PiNativeGlobalMaterialParserOriginal[];
  findRetainedParserOriginal(
    sourcePath: string,
    rawSourceWitness: string,
    derivedContentProof?: string,
    acceptsPublication?: (original: PiNativeGlobalMaterialParserOriginal) => boolean,
  ): PiNativeGlobalMaterialParserOriginal | undefined;
  readParserPublicationCompletion(
    original: PiNativeGlobalMaterialParserOriginal,
  ): GlobalMaterialPublicationReceipt | undefined;
  completeParserPublication(
    original: PiNativeGlobalMaterialParserOriginal,
    observed: GlobalMaterialPublicationObservation,
    assertSourceCurrent: () => void,
  ): Promise<GlobalMaterialPublicationReceipt>;
  reconcileParserSource(
    original: PiNativeGlobalMaterialParserOriginal,
    assertSourceCurrent: () => void,
  ): Promise<GlobalMaterialSourceReceipt>;
  parserSourceAdmission(
    capture: CapturedGlobalMaterialAuthorization,
    original: PiNativeGlobalMaterialParserOriginal,
    assertSourceCurrent: () => void,
  ): Promise<GlobalMaterialSourceReceipt>;
  captureLocalFailure(
    input: Omit<NativeGlobalMaterialLocalFailure, 'version' | 'kind' | 'requestId' | 'budget'>,
  ): NativeGlobalMaterialLocalFailure;
  readLocalFailures(sourcePath: string): readonly NativeGlobalMaterialLocalFailure[];
  /** One fresh synchronous qualification of the complete source family. No cross-await proof cache. */
  readPublicationHistory(sourcePath: string): readonly GlobalMaterialPublicationFact[];
  readLocalFailureReceipt(
    outcome: NativeGlobalMaterialLocalFailure,
    stage: 'intent' | 'published',
  ): NativeGlobalMaterialLocalReceipt | undefined;
  writeLocalFailure(
    capture: CapturedGlobalMaterialAuthorization | undefined,
    outcome: NativeGlobalMaterialLocalFailure,
    stage: 'intent' | 'published',
    assertSourceCurrent: () => void,
  ): Promise<NativeGlobalMaterialLocalReceipt>;
  globalLLMSuffix(capture: CapturedGlobalMaterialAuthorization): {
    readonly status: 'refused';
    readonly reason: 'global-llm-plan-unqualified';
  };
  captureReadWitness(): { readonly binding: PiNativeGlobalMaterialBinding; assertCurrent(): void };
  attachResource(resource: GlobalMaterialResource): void;
  sealForMaintenance(): void;
  /** Existing physical library relocation only; replacement/reset generations remain refused. */
  rebindSameLibraryForMaintenance(
    event: IpcMainInvokeEvent,
    newMaterialsRoot: string,
  ): Promise<PiNativeGlobalMaterialBinding>;
  durableUnknownReceipts(): GlobalMaterialPendingCounts;
  closeForMaintenance(): Promise<GlobalMaterialCloseReceipt>;
}
type BindingRow = {
  owner_kind: string;
  store_id: string;
  library_id: string;
  library_generation: number;
  root_binding_revision: number;
  canonical_registry_state_root: string;
  canonical_materials_root: string;
  root_witness_json: string;
  registry_root_witness_json: string;
  journal_witness_json: string;
};
const bootstraps = new WeakMap<
  GlobalMaterialBootstrapQualification,
  { roots: GlobalMaterialRoots }
>();
const adoptions = new WeakMap<
  GlobalMaterialLegacyAdoptionQualification,
  { roots: GlobalMaterialRoots }
>();
const pendingOpens = new Map<string, Promise<GlobalMaterialOwnerRuntime>>();
const owners = new Map<string, GlobalMaterialOwnerRuntime>();
let shutdown: Promise<void> | undefined;
const PROCESS_OWNER_ID = `desktop-main:global-materials:${process.pid}:${randomUUID()}`;
const ACTOR = 'desktop-main:global-materials';

export function resolveGlobalMaterialRoots(
  override?: Partial<GlobalMaterialRoots>,
): GlobalMaterialRoots {
  const registryStateRoot = override?.registryStateRoot ?? resolveRegistryStateRoot();
  return {
    registryStateRoot,
    materialsRoot:
      override?.materialsRoot ?? path.join(path.dirname(registryStateRoot), 'materials'),
  };
}
export function globalMaterialOwnerDbPath(roots: GlobalMaterialRoots): string {
  return path.join(roots.registryStateRoot, 'native', 'global-materials', 'pi-durable.sqlite');
}
function noLinks(value: string, checked = new Set<string>()): BigIntStats | undefined {
  let current = path.resolve(value);
  const pending: string[] = [];
  for (;;) {
    if (checked.has(current)) break;
    pending.push(current);
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  let leaf: BigIntStats | undefined;
  // Ancestors first, leaf last: the final lstat is both no-link and physical
  // evidence. No second lstat of that same endpoint is needed immediately after.
  for (const candidate of pending.reverse()) {
    try {
      const info = lstatSync(candidate, { bigint: true });
      if (info.isSymbolicLink()) throw new Error('global-material-root-link-substitution');
      if (candidate === path.resolve(value)) leaf = info;
    } catch (error) {
      // A missing descendant still requires checking every existing ancestor before mkdir.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    checked.add(candidate);
  }
  return leaf;
}
function physicalWitness(
  value: string,
  directory: boolean,
  checked?: Set<string>,
): PiNativeGlobalMaterialBinding['rootWitness'] {
  if (!path.isAbsolute(value)) throw new Error('global-material-root-not-absolute');
  const info = noLinks(value, checked) ?? lstatSync(value, { bigint: true });
  if (directory ? !info.isDirectory() : !info.isFile())
    throw new Error('global-material-physical-kind-mismatch');
  if (info.ino <= 0n || info.birthtimeNs <= 0n)
    throw new Error('global-material-physical-identity-unavailable');
  return {
    device: String(info.dev),
    inode: String(info.ino),
    birthtimeNs: String(info.birthtimeNs),
  };
}
function canonicalDirectory(value: string, checked?: Set<string>): string {
  physicalWitness(value, true, checked);
  return path.normalize(realpathSync.native(value));
}
function same(left: unknown, right: unknown): boolean {
  return nativeSourceHash(left) === nativeSourceHash(right);
}
function rowBinding(row: BindingRow): PiNativeGlobalMaterialBinding {
  if (row.owner_kind !== 'global-materials') throw new Error('global-material-owner-kind-mismatch');
  return nativeGlobalMaterialBindingSchema.parse({
    version: 1,
    scope: {
      kind: 'global-materials',
      storeId: row.store_id,
      libraryId: row.library_id,
      libraryGeneration: row.library_generation,
      rootBindingRevision: row.root_binding_revision,
    },
    canonicalRegistryStateRoot: row.canonical_registry_state_root,
    canonicalMaterialsRoot: row.canonical_materials_root,
    rootWitness: JSON.parse(row.root_witness_json),
    registryRootWitness: JSON.parse(row.registry_root_witness_json),
    journalWitness: JSON.parse(row.journal_witness_json),
  });
}
function physicalBinding(
  binding: PiNativeGlobalMaterialBinding,
  roots: GlobalMaterialRoots,
  checked = new Set<string>(),
): void {
  journalBinding(binding, roots, checked);
  if (
    path.normalize(realpathSync.native(roots.materialsRoot)) !==
      qualifiedGlobalMaterialRoots(binding, roots).materialsRoot ||
    !same(physicalWitness(roots.materialsRoot, true, checked), binding.rootWitness)
  )
    throw new Error('global-material-root-witness-drift');
}
/** Journal truth must remain qualified even when the mutable content root is gone. */
function journalBinding(
  binding: PiNativeGlobalMaterialBinding,
  roots: GlobalMaterialRoots,
  checked = new Set<string>(),
): void {
  if (
    path.normalize(realpathSync.native(roots.registryStateRoot)) !==
      qualifiedGlobalMaterialRoots(binding, roots).registryStateRoot ||
    !same(physicalWitness(roots.registryStateRoot, true, checked), binding.registryRootWitness) ||
    !same(physicalWitness(globalMaterialOwnerDbPath(roots), false, checked), binding.journalWitness)
  )
    throw new Error('global-material-journal-witness-drift');
}
/** Same physical resources after A1's completed namespace rename. Historical
 * binding/scope/hash remain immutable; physicalBinding still checks ALL three
 * original witnesses. This cannot adopt, enroll or relocate a different library.
 */
export function qualifiedGlobalMaterialRoots(
  binding: PiNativeGlobalMaterialBinding,
  proposed = resolveGlobalMaterialRoots(),
): GlobalMaterialRoots {
  const currentRegistry = path.normalize(realpathSync.native(proposed.registryStateRoot));
  if (currentRegistry === binding.canonicalRegistryStateRoot)
    return { registryStateRoot: currentRegistry, materialsRoot: binding.canonicalMaterialsRoot };
  const namespace = path.dirname(currentRegistry),
    parent = path.dirname(namespace);
  if (
    path.basename(namespace) !== WORKSPACE_DIRECTORY_NAME ||
    path.basename(currentRegistry) !== 'data' ||
    binding.canonicalRegistryStateRoot !==
      path.join(parent, LEGACY_WORKSPACE_DIRECTORY_NAME, 'data')
  )
    throw new Error('global-material-relocation-unqualified');
  const proof = completedWorkspaceMigration(parent, 'user', userWorkspaceIdentity(parent));
  proof.assertOriginalFile('data/native/global-materials/pi-durable.sqlite');
  const oldMaterials = path.join(proof.oldRoot, 'materials');
  const materialsRoot =
    binding.canonicalMaterialsRoot === oldMaterials
      ? path.join(proof.root, 'materials')
      : binding.canonicalMaterialsRoot;
  return { registryStateRoot: currentRegistry, materialsRoot };
}
function table(db: Database.Database, name: string): boolean {
  return (
    db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name) !== undefined
  );
}
function count(db: Database.Database, sql: string): number {
  return Number((db.prepare(sql).get() as { count: number }).count);
}
function pendingCounts(db: Database.Database): GlobalMaterialPendingCounts {
  for (const name of ['closure_pi_attempts', 'closure_pi_occurrences', 'tasks'])
    if (!table(db, name)) throw new Error(`global-material-store-incomplete:${name}`);
  const row = db.prepare('SELECT * FROM closure_pi_native_owner_binding WHERE singleton=1').get() as
    | BindingRow
    | undefined;
  if (!row) throw new Error('global-material-binding-missing');
  const parser = globalDocumentParserPending(
    db
      .prepare(GLOBAL_PARSER_DOCUMENTS_SQL)
      .all('closure.documentParseJob') as GlobalParserDocumentRow[],
    rowBinding(row).scope,
  );
  return {
    attempts: count(
      db,
      "SELECT count(*) AS count FROM closure_pi_attempts WHERE status IN ('admitted','dispatching','unknown')",
    ),
    occurrences: count(
      db,
      "SELECT count(*) AS count FROM closure_pi_occurrences WHERE status IN ('prepared','dispatching','unknown')",
    ),
    unfinishedTasks: count(
      db,
      "SELECT count(*) AS count FROM tasks WHERE json_extract(record,'$.state.status') IS NOT 'terminal'",
    ),
    parserJobs:
      parser.parserJobs +
      count(
        db,
        `SELECT count(*) AS count FROM entries i
      WHERE json_extract(i.record,'$.kind')='closure.global-material-cue-artifact-intent'
      AND NOT EXISTS (SELECT 1 FROM entries c JOIN closure_pi_bindings b
        ON b.request_id=json_extract(c.record,'$.data.packet.cueArtifact.requestId') || ':complete'
        WHERE json_extract(c.record,'$.kind')='closure.global-material-cue-artifact-complete'
        AND json_extract(c.record,'$.data.packet.cueArtifact.requestId')=json_extract(i.record,'$.data.packet.cueArtifact.requestId'))`,
      ),
    parserUpstreamJobs: parser.upstreamJobs,
  };
}
const inertTables = [
  'conversations',
  'tasks',
  'submissions',
  'entries',
  'closure_pi_bindings',
  'closure_pi_attempts',
  'closure_pi_occurrences',
  'closure_pi_authority',
] as const;
const inertFamilySql = `SELECT name FROM sqlite_master WHERE type='table'
  AND (name GLOB 'closure_*' OR name IN ('conversations','tasks','submissions','entries'))
  AND name NOT IN ('closure_pi_host_schema','closure_pi_owner','closure_pi_native_owner_binding','closure_pi_admission_latch')`;
type AdmissionLatchRow = {
  singleton: number;
  latched: number;
  reason: string | null;
  latched_at_ms: number | null;
};
const admissionLatchRead =
  'SELECT singleton,latched,reason,latched_at_ms FROM closure_pi_admission_latch';
function isInertAdmissionLatch(rows: readonly AdmissionLatchRow[]): boolean {
  const row = rows[0];
  return (
    rows.length === 1 &&
    row !== undefined &&
    row.singleton === 1 &&
    row.latched === 0 &&
    row.reason === null &&
    row.latched_at_ms === null
  );
}
function inert(db: Database.Database): void {
  // Host schema always seeds this metadata row; only its pristine state is inert.
  if (
    !table(db, 'closure_pi_admission_latch') ||
    !isInertAdmissionLatch(db.prepare(admissionLatchRead).all() as AdmissionLatchRow[])
  )
    throw new Error('global-material-legacy-adoption-not-inert');
  for (const name of inertTables)
    if (!table(db, name) || count(db, `SELECT count(*) AS count FROM ${name}`) !== 0)
      throw new Error('global-material-legacy-adoption-not-inert');
  for (const { name } of db.prepare(inertFamilySql).all() as { name: string }[]) {
    if (count(db, `SELECT count(*) AS count FROM "${name.replace(/"/g, '""')}"`) !== 0)
      throw new Error('global-material-legacy-adoption-not-inert');
  }
}
function readRaw<T>(
  roots: GlobalMaterialRoots,
  read: (db: Database.Database) => T,
  checked?: Set<string>,
): T {
  const file = globalMaterialOwnerDbPath(roots);
  if (!existsSync(file)) throw new Error('global-material-expected-journal-missing');
  physicalWitness(file, false, checked);
  const db = openManagedSqliteDatabase(file, { readonly: true });
  try {
    return read(db);
  } finally {
    db.close();
  }
}
function preflight(
  roots: GlobalMaterialRoots,
  expected?: PiNativeGlobalMaterialBinding,
): PiNativeGlobalMaterialBinding | undefined {
  return readRaw(roots, (db) => {
    if (!table(db, 'closure_pi_host_schema')) throw new Error('global-material-store-incomplete');
    const version = (
      db.prepare('SELECT version FROM closure_pi_host_schema WHERE singleton=1').get() as
        | { version: number }
        | undefined
    )?.version;
    if (!Number.isSafeInteger(version) || Number(version) < 1)
      throw new Error('global-material-store-incomplete');
    if (Number(version) > CLOSURE_PI_HOST_SCHEMA_VERSION)
      throw new Error('global-material-host-schema-newer');
    const row = table(db, 'closure_pi_native_owner_binding')
      ? (db.prepare('SELECT * FROM closure_pi_native_owner_binding WHERE singleton=1').get() as
          | BindingRow
          | undefined)
      : undefined;
    if (expected === undefined) {
      if (row !== undefined) throw new Error('global-material-owner-already-bound');
      inert(db);
      return undefined;
    }
    if (row === undefined) throw new Error('global-material-binding-missing');
    const actual = rowBinding(row);
    if (!same(actual, nativeGlobalMaterialBindingSchema.parse(expected)))
      throw new Error('global-material-binding-mismatch');
    physicalBinding(actual, roots);
    // Task10 definitions are unreleased: refuse before Harness can replay a task
    // with missing definitions. Unknown attempt/occurrence receipts stay readable.
    if (pendingCounts(db).unfinishedTasks > 0)
      throw new Error('global-material-task-definitions-unreleased');
    return actual;
  });
}
/** Cold metadata resolution creates/migrates nothing. Startup only resolves existing journals. */
export function readGlobalMaterialOwnerBinding(
  roots?: GlobalMaterialRoots,
): PiNativeGlobalMaterialBinding {
  const resolved = roots ?? resolveGlobalMaterialRoots();
  const binding = readRaw(resolved, (db) => {
    if (!table(db, 'closure_pi_native_owner_binding'))
      throw new Error('global-material-binding-missing');
    const row = db
      .prepare('SELECT * FROM closure_pi_native_owner_binding WHERE singleton=1')
      .get() as BindingRow | undefined;
    if (row === undefined) throw new Error('global-material-binding-missing');
    return rowBinding(row);
  });
  // The registry-state owner stays fixed. A committed relocation supplies only
  // the content locator, which must still pass its original physical witness.
  preflight(roots ?? qualifiedGlobalMaterialRoots(binding, resolved), binding);
  return binding;
}
export function captureGlobalMaterialBootstrapQualification(
  release: GlobalMaterialInitialReleaseEvidence,
  options: GlobalMaterialOwnerOptions = {},
): GlobalMaterialBootstrapQualification {
  if (release.kind !== 'first-native-owner-release' || !release.releaseId)
    throw new Error('global-material-bootstrap-unqualified');
  release.assertNoPriorNativeOwner();
  const roots = { ...resolveGlobalMaterialRoots(options.roots) };
  const registryWitness = physicalWitness(roots.registryStateRoot, true);
  if (existsSync(globalMaterialOwnerDbPath(roots)))
    throw new Error('global-material-owner-already-exists');
  const materialWitness = existsSync(roots.materialsRoot)
    ? physicalWitness(roots.materialsRoot, true)
    : undefined;
  const qualification: GlobalMaterialBootstrapQualification = Object.freeze({
    kind: 'trusted-initial-library-bootstrap',
    assertCurrent() {
      release.assertNoPriorNativeOwner();
      if (!same(registryWitness, physicalWitness(roots.registryStateRoot, true)))
        throw new Error('global-material-root-witness-drift');
      if (
        materialWitness !== undefined &&
        !same(materialWitness, physicalWitness(roots.materialsRoot, true))
      )
        throw new Error('global-material-root-witness-drift');
      if (materialWitness === undefined && existsSync(roots.materialsRoot))
        throw new Error('global-material-bootstrap-root-appeared');
      if (existsSync(globalMaterialOwnerDbPath(roots)))
        throw new Error('global-material-owner-already-exists');
    },
  });
  bootstraps.set(qualification, { roots });
  return qualification;
}
export function captureGlobalMaterialLegacyAdoptionQualification(
  event: IpcMainInvokeEvent,
  options: GlobalMaterialOwnerOptions = {},
): GlobalMaterialLegacyAdoptionQualification {
  requireCurrentMainFrame(event);
  const roots = { ...resolveGlobalMaterialRoots(options.roots) };
  preflight(roots);
  const registryWitness = physicalWitness(roots.registryStateRoot, true);
  const journalWitness = physicalWitness(globalMaterialOwnerDbPath(roots), false),
    materialWitness = physicalWitness(roots.materialsRoot, true);
  const sender = event.sender,
    frame = event.senderFrame;
  const qualification: GlobalMaterialLegacyAdoptionQualification = Object.freeze({
    kind: 'qualified-legacy-adoption',
    assertCurrent() {
      requireCurrentMainFrame(event);
      if (sender !== event.sender || frame !== event.senderFrame)
        throw new Error('native IPC: untrusted-frame');
      if (!same(registryWitness, physicalWitness(roots.registryStateRoot, true)))
        throw new Error('global-material-adoption-drift');
      if (
        !same(journalWitness, physicalWitness(globalMaterialOwnerDbPath(roots), false)) ||
        !same(materialWitness, physicalWitness(roots.materialsRoot, true))
      )
        throw new Error('global-material-adoption-drift');
      preflight(roots);
    },
  });
  adoptions.set(qualification, { roots });
  return qualification;
}

/** New identity from explicit present author intent. No assertion about earlier native history. */
export interface GlobalMaterialAuthorInitializationQualification {
  readonly kind: 'explicit-global-material-identity-initialization';
  assertCurrent(): void;
}
const authorInitializations = new WeakMap<
  GlobalMaterialAuthorInitializationQualification,
  {
    roots: GlobalMaterialRoots;
    event: IpcMainInvokeEvent;
    assertContextCurrent(): void;
  }
>();
function assertAuthorInitializationJournalAbsent(roots: GlobalMaterialRoots): void {
  const directory = path.dirname(globalMaterialOwnerDbPath(roots));
  const info = noLinks(directory);
  if (info !== undefined && (!info.isDirectory() || readdirSync(directory).length !== 0))
    throw new Error('global-material-author-initialization-journal-present');
}
export function captureGlobalMaterialAuthorInitializationQualification(
  event: IpcMainInvokeEvent,
  options: GlobalMaterialOwnerOptions = {},
): GlobalMaterialAuthorInitializationQualification {
  requireCurrentMainFrame(event);
  const roots = { ...resolveGlobalMaterialRoots(options.roots) },
    sender = event.sender,
    frame = event.senderFrame;
  const registry = physicalWitness(roots.registryStateRoot, true),
    materials = physicalWitness(roots.materialsRoot, true);
  const assertContextCurrent = () => {
    requireCurrentMainFrame(event);
    if (event.sender !== sender || event.senderFrame !== frame)
      throw new Error('native IPC: untrusted-frame');
    if (
      !same(registry, physicalWitness(roots.registryStateRoot, true)) ||
      !same(materials, physicalWitness(roots.materialsRoot, true))
    )
      throw new Error('global-material-author-initialization-root-drift');
    options.assertInitialBindingCurrent?.();
  };
  const qualification: GlobalMaterialAuthorInitializationQualification = Object.freeze({
    kind: 'explicit-global-material-identity-initialization',
    assertCurrent() {
      assertContextCurrent();
      assertAuthorInitializationJournalAbsent(roots);
    },
  });
  qualification.assertCurrent();
  authorInitializations.set(qualification, { roots, event, assertContextCurrent });
  return qualification;
}
export function initializeGlobalMaterialOwnerForAuthor(
  qualification: GlobalMaterialAuthorInitializationQualification,
  options: GlobalMaterialOwnerOptions = {},
): Promise<GlobalMaterialOwnerRuntime> {
  const captured = authorInitializations.get(qualification);
  if (captured === undefined)
    return Promise.reject(new Error('global-material-author-initialization-unqualified'));
  // Consume this process-owned request even if reservation/schema/adoption fails.
  authorInitializations.delete(qualification);
  const roots = resolveGlobalMaterialRoots(options.roots ?? captured.roots);
  if (!same(roots, captured.roots))
    return Promise.reject(new Error('global-material-author-initialization-roots-mismatch'));
  return remember(roots, async () => {
    qualification.assertCurrent();
    const file = globalMaterialOwnerDbPath(roots),
      directory = path.dirname(file);
    noLinks(directory);
    mkdirSync(directory, { recursive: true });
    qualification.assertCurrent();
    closeSync(openSync(file, 'wx'));
    const journal = physicalWitness(file, false),
      parent = physicalWitness(directory, true),
      native = physicalWitness(path.dirname(directory), true);
    const assertCurrent = () => {
      captured.assertContextCurrent();
      options.assertInitialBindingCurrent?.();
      if (
        !same(journal, physicalWitness(file, false)) ||
        !same(parent, physicalWitness(directory, true)) ||
        !same(native, physicalWitness(path.dirname(directory), true))
      )
        throw new Error('global-material-author-initialization-journal-drift');
    };
    assertCurrent();
    const adapter = BetterSqliteAdapter.open(file);
    try {
      adapter.transactionSync((tx) => {
        assertCurrent();
        applyClosurePiHostSchema(tx, options.now?.() ?? Date.now());
      });
      await SqliteStorage.open(adapter);
    } catch (error) {
      try {
        await adapter.close();
      } catch (cleanup) {
        throw new AggregateError(
          [error, cleanup],
          'global material schema initialization and close failed',
          { cause: cleanup },
        );
      }
      throw error;
    }
    await adapter.close();
    assertCurrent();
    const adoption = captureGlobalMaterialLegacyAdoptionQualification(captured.event, { roots });
    // Already registered in the same pending-open barrier; nesting remember here
    // would join this operation to itself. Reuse the exact qualified open body.
    return openQualifiedAdoption(adoption, roots, {
      ...options,
      roots,
      assertInitialBindingCurrent: assertCurrent,
    });
  });
}

function initializeBinding(
  tx: BetterSqliteTransactionContext,
  binding: PiNativeGlobalMaterialBinding,
  kind: 'trusted-initial-bootstrap' | 'qualified-legacy-adoption',
  now: number,
): void {
  tx.runSync(
    `INSERT INTO closure_pi_native_owner_binding(singleton,owner_kind,store_id,library_id,library_generation,root_binding_revision,
    canonical_registry_state_root,canonical_materials_root,root_witness_json,registry_root_witness_json,journal_witness_json,adoption_kind,created_at_ms,updated_at_ms)
    VALUES(1,'global-materials',?,?,1,1,?,?,?,?,?,?,?,?)`,
    binding.scope.storeId,
    binding.scope.libraryId,
    binding.canonicalRegistryStateRoot,
    binding.canonicalMaterialsRoot,
    JSON.stringify(binding.rootWitness),
    JSON.stringify(binding.registryRootWitness),
    JSON.stringify(binding.journalWitness),
    kind,
    now,
    now,
  );
}
function remember(
  roots: GlobalMaterialRoots,
  open: () => Promise<GlobalMaterialOwnerRuntime>,
): Promise<GlobalMaterialOwnerRuntime> {
  if (shutdown !== undefined)
    return Promise.reject(new Error('global-material-shutdown-in-progress'));
  const key = openingStoreKey(globalMaterialOwnerDbPath(roots)),
    pending = pendingOpens.get(key);
  if (pending !== undefined) return pending;
  // Register before initialization/upstream opening becomes visible.
  const promise = Promise.resolve().then(open);
  pendingOpens.set(key, promise);
  const clear = () => {
    if (pendingOpens.get(key) === promise) pendingOpens.delete(key);
  };
  void promise.then(clear, clear);
  return promise;
}
export function bootstrapGlobalMaterialOwner(
  qualification: GlobalMaterialBootstrapQualification,
  options: GlobalMaterialOwnerOptions = {},
): Promise<GlobalMaterialOwnerRuntime> {
  const captured = bootstraps.get(qualification);
  if (captured === undefined)
    return Promise.reject(new Error('global-material-bootstrap-unqualified'));
  const roots = resolveGlobalMaterialRoots(options.roots ?? captured.roots);
  if (!same(roots, captured.roots))
    return Promise.reject(new Error('global-material-bootstrap-roots-mismatch'));
  return remember(roots, async () => {
    qualification.assertCurrent();
    const file = globalMaterialOwnerDbPath(roots);
    noLinks(path.dirname(file));
    noLinks(roots.materialsRoot);
    mkdirSync(path.dirname(file), { recursive: true });
    noLinks(path.dirname(file));
    // Atomic absence reservation; failed initialization retains the incomplete
    // journal. Ordinary recovery must never reinterpret that as a fresh install.
    closeSync(openSync(file, 'wx'));
    if (!existsSync(roots.materialsRoot)) mkdirSync(roots.materialsRoot);
    return openInitialized(
      roots,
      'trusted-initial-bootstrap',
      options,
      physicalWitness(file, false),
    );
  });
}
export function adoptGlobalMaterialOwner(
  qualification: GlobalMaterialLegacyAdoptionQualification,
  options: GlobalMaterialOwnerOptions = {},
): Promise<GlobalMaterialOwnerRuntime> {
  const captured = adoptions.get(qualification);
  if (captured === undefined)
    return Promise.reject(new Error('global-material-legacy-adoption-unqualified'));
  const roots = resolveGlobalMaterialRoots(options.roots ?? captured.roots);
  if (!same(roots, captured.roots))
    return Promise.reject(new Error('global-material-adoption-roots-mismatch'));
  return remember(roots, () => openQualifiedAdoption(qualification, roots, options));
}
async function openQualifiedAdoption(
  qualification: GlobalMaterialLegacyAdoptionQualification,
  roots: GlobalMaterialRoots,
  options: GlobalMaterialOwnerOptions,
): Promise<GlobalMaterialOwnerRuntime> {
  qualification.assertCurrent();
  return openInitialized(
    roots,
    'qualified-legacy-adoption',
    options,
    physicalWitness(globalMaterialOwnerDbPath(roots), false),
  );
}
async function openInitialized(
  roots: GlobalMaterialRoots,
  kind: 'trusted-initial-bootstrap' | 'qualified-legacy-adoption',
  options: GlobalMaterialOwnerOptions,
  expectedJournal: PiNativeGlobalMaterialBinding['journalWitness'],
): Promise<GlobalMaterialOwnerRuntime> {
  // Capture after our own exclusive reservation (bootstrap) or inert adoption
  // preflight, before entering asynchronous native initialization. The earlier
  // bootstrap qualification requires absence and cannot be reused after wx.
  const binding = deepFreeze(
    nativeGlobalMaterialBindingSchema.parse({
      version: 1,
      scope: {
        kind: 'global-materials',
        storeId: randomUUID(),
        libraryId: randomUUID(),
        libraryGeneration: 1,
        rootBindingRevision: 1,
      },
      canonicalRegistryStateRoot: canonicalDirectory(roots.registryStateRoot),
      canonicalMaterialsRoot: canonicalDirectory(roots.materialsRoot),
      rootWitness: physicalWitness(roots.materialsRoot, true),
      registryRootWitness: physicalWitness(roots.registryStateRoot, true),
      journalWitness: expectedJournal,
    }),
  );
  physicalBinding(binding, roots);
  const assertInitialBindingCurrent = options.assertInitialBindingCurrent;
  const runtime = await openClosurePiDurableRuntime({
    dbPath: globalMaterialOwnerDbPath(roots),
    openMode: 'existing-only',
    ownerId: PROCESS_OWNER_ID,
    actor: ACTOR,
    ownerScope: binding.scope,
    models: createModels(),
    now: options.now,
    modelAdmissionGuard: () => ({ ok: false, reason: 'global-llm-plan-unqualified' }),
    beforeHostSchema: (tx) => {
      physicalBinding(binding, roots);
      if (
        kind === 'trusted-initial-bootstrap' &&
        tx.getSync("SELECT 1 FROM sqlite_master WHERE type='table' LIMIT 1") !== undefined
      )
        throw new Error('global-material-bootstrap-not-empty');
      if (kind === 'qualified-legacy-adoption') {
        if (!isInertAdmissionLatch(tx.allSync<AdmissionLatchRow>(admissionLatchRead)))
          throw new Error('global-material-legacy-adoption-not-inert');
        for (const name of inertTables) {
          if (
            Number(
              tx.getSync<{ count: number }>(`SELECT count(*) AS count FROM ${name}`)?.count,
            ) !== 0
          )
            throw new Error('global-material-legacy-adoption-not-inert');
        }
        for (const { name } of tx.allSync<{ name: string }>(inertFamilySql)) {
          if (
            Number(
              tx.getSync<{ count: number }>(
                `SELECT count(*) AS count FROM "${name.replace(/"/g, '""')}"`,
              )?.count,
            ) !== 0
          )
            throw new Error('global-material-legacy-adoption-not-inert');
        }
      }
    },
    initializeOwnerBinding: (tx, now) => {
      physicalBinding(binding, roots);
      if (assertInitialBindingCurrent !== undefined) {
        if (
          typeof assertInitialBindingCurrent !== 'function' ||
          ['[object AsyncFunction]', '[object AsyncGeneratorFunction]'].includes(
            Object.prototype.toString.call(assertInitialBindingCurrent),
          )
        ) {
          throw new Error('global-material-initial-binding-veto-must-be-synchronous');
        }
        const result: unknown = assertInitialBindingCurrent();
        if (isPromise(result)) {
          // Invalid synchronous vetoes still own native Promise rejection. Use
          // the intrinsic method, never invoke a foreign thenable as permission.
          void Promise.prototype.then.call(result, undefined, () => undefined);
          throw new Error('global-material-initial-binding-veto-must-be-synchronous');
        }
        if (
          result !== null &&
          (typeof result === 'object' || typeof result === 'function') &&
          'then' in result &&
          typeof result.then === 'function'
        ) {
          throw new Error('global-material-initial-binding-veto-must-be-synchronous');
        }
      }
      // The callback only vetoes. Qualify again after its code/then accessor,
      // then persist the captured witnesses without resampling authority.
      physicalBinding(binding, roots);
      initializeBinding(tx, binding, kind, now);
    },
  });
  return finishOwnerOpen(runtime, roots);
}
export function openGlobalMaterialOwner(
  expected: PiNativeGlobalMaterialBinding,
  options: GlobalMaterialOwnerOptions = {},
): Promise<GlobalMaterialOwnerRuntime> {
  if (shutdown !== undefined)
    return Promise.reject(new Error('global-material-shutdown-in-progress'));
  try {
    expected = deepFreeze(nativeGlobalMaterialBindingSchema.parse(expected));
  } catch (error) {
    return Promise.reject(error);
  }
  let roots: GlobalMaterialRoots;
  try {
    const proposed = resolveGlobalMaterialRoots(options.roots);
    if (!existsSync(globalMaterialOwnerDbPath(proposed)))
      throw new Error('global-material-expected-journal-missing');
    const qualified = qualifiedGlobalMaterialRoots(expected, proposed);
    roots = options.roots ? { ...qualified, materialsRoot: proposed.materialsRoot } : qualified;
    preflight(roots, expected);
  } catch (error) {
    return Promise.reject(error);
  }
  const key = openingStoreKey(globalMaterialOwnerDbPath(roots)),
    existing = owners.get(key);
  if (existing !== undefined) {
    if (!same(existing.binding, expected))
      return Promise.reject(new Error('global-material-binding-mismatch'));
    existing.captureReadWitness().assertCurrent();
    return Promise.resolve(existing);
  }
  return remember(roots, async () => {
    preflight(roots, expected);
    const runtime = await openClosurePiDurableRuntime({
      dbPath: globalMaterialOwnerDbPath(roots),
      openMode: 'existing-only',
      ownerId: PROCESS_OWNER_ID,
      actor: ACTOR,
      ownerScope: expected.scope,
      models: createModels(),
      now: options.now,
      modelAdmissionGuard: () => ({ ok: false, reason: 'global-llm-plan-unqualified' }),
      beforeHostSchema: (tx) => {
        const row = tx.getSync<BindingRow>(
          'SELECT * FROM closure_pi_native_owner_binding WHERE singleton=1',
        );
        if (row === undefined || !same(rowBinding(row), expected))
          throw new Error('global-material-binding-mismatch');
        physicalBinding(expected, roots);
        if (
          Number(
            tx.getSync<{ count: number }>(
              "SELECT count(*) AS count FROM tasks WHERE json_extract(record,'$.state.status') IS NOT 'terminal'",
            )?.count,
          ) !== 0
        )
          throw new Error('global-material-task-definitions-unreleased');
      },
    });
    return finishOwnerOpen(runtime, roots);
  }).then((owner) => {
    if (!same(owner.binding, expected)) throw new Error('global-material-binding-mismatch');
    return owner;
  });
}

async function finishOwnerOpen(
  runtime: ClosurePiDurableRuntime,
  roots: GlobalMaterialRoots,
): Promise<GlobalMaterialOwnerRuntime> {
  try {
    return makeOwner(runtime, roots);
  } catch (error) {
    try {
      await runtime.close();
    } catch (cleanup) {
      throw new AggregateError(
        [error, cleanup],
        'global-material-owner-construction-and-close-failed',
        { cause: cleanup },
      );
    }
    throw error;
  }
}

function makeOwner(
  runtime: ClosurePiDurableRuntime,
  roots: GlobalMaterialRoots,
): GlobalMaterialOwnerRuntime {
  const file = globalMaterialOwnerDbPath(roots),
    key = openingStoreKey(file);
  const row = runtime.adapter.transactionSync((tx) =>
    tx.getSync<BindingRow>('SELECT * FROM closure_pi_native_owner_binding WHERE singleton=1'),
  );
  if (row === undefined) throw new Error('global-material-binding-missing');
  const binding = deepFreeze(rowBinding(row));
  let sealed = false,
    closing: Promise<GlobalMaterialCloseReceipt> | undefined;
  let parserRegistration: DocumentParseNativeOwnerRegistration | undefined;
  let parserOpening: Promise<void> | undefined;
  const artifactRoot = path.join(path.dirname(file), 'parser-artifacts');
  let rebinding: Promise<PiNativeGlobalMaterialBinding> | undefined;
  let draining: Promise<unknown[]> | undefined;
  const sealErrors: unknown[] = [];
  const resources = new Set<GlobalMaterialResource>(),
    holds: NativeRestoreResourceHold[] = [];
  const accepted = new Set<Promise<unknown>>();
  const derivedIndexShutdown = new AbortController();
  const intake = new AsyncLocalStorage<{
    capture: CapturedGlobalMaterialAuthorization | undefined;
    active: boolean;
  }>();
  let invalidated = false;
  const captures = new WeakSet<object>(),
    originals = new WeakSet<object>();
  const captureEvents = new WeakMap<object, IpcMainInvokeEvent>();
  const originalWrites = new Map<
    string,
    | { kind: 'source'; work: Promise<GlobalMaterialSourceReceipt> }
    | { kind: 'completion'; work: Promise<GlobalMaterialPublicationReceipt> }
    | { kind: 'local'; work: Promise<NativeGlobalMaterialLocalReceipt> }
  >();
  const cueWrites = new Map<string, Promise<NativeCueArtifactReceipt>>();
  // Same journal, same owner, readonly autocommit observation. Reusing this
  // connection avoids reopening SQLite at every nested guard. Each get resets
  // its statement and sees committed truth independently of the writer's active
  // transaction; neither a binding row nor a successful check is cached.
  let bindingReader: { db: Database.Database; statement: Database.Statement } | undefined;
  function currentBindingRow(): BindingRow | undefined {
    if (!bindingReader) {
      const db = openManagedSqliteDatabase(file, { readonly: true });
      try {
        bindingReader = {
          db,
          statement: db.prepare('SELECT * FROM closure_pi_native_owner_binding WHERE singleton=1'),
        };
      } catch (error) {
        db.close();
        throw error;
      }
    }
    return bindingReader.statement.get() as BindingRow | undefined;
  }
  function closeBindingReader(): void {
    if (!bindingReader) return;
    // Preserve the only cleanup reference until the actual native close returns.
    bindingReader.db.close();
    bindingReader = undefined;
  }
  function readParserDocumentsFresh(): GlobalParserDocumentRow[] {
    if (!bindingReader) throw new Error('global-material-binding-reader-unavailable');
    // The same readonly journal observer is safe inside the native writer's
    // before-commit hook. Never begin a nested native transaction here.
    return bindingReader.db
      .prepare(GLOBAL_PARSER_DOCUMENTS_SQL)
      .all('closure.documentParseJob') as GlobalParserDocumentRow[];
  }
  function readParserSourceIndexesFresh(): GlobalParserDocumentRow[] {
    if (!bindingReader) throw new Error('global-material-binding-reader-unavailable');
    return bindingReader.db
      .prepare(GLOBAL_PARSER_DOCUMENTS_SQL)
      .all('closure.documentParseSources') as GlobalParserDocumentRow[];
  }
  function drainForMaintenance(): Promise<unknown[]> {
    if (draining !== undefined) return draining;
    draining = (async () => {
      const errors: unknown[] = [...sealErrors];
      if (parserOpening) {
        try {
          await parserOpening;
        } catch (error) {
          // The initiating activation retains this rejection. Without an
          // installed handle, setup admitted no service work to drain. Actual
          // registered/accepted work and its failures are joined below.
          if (parserRegistration) errors.push(error);
        }
      }
      if (parserRegistration) {
        try {
          await parserRegistration.drain();
        } catch (error) {
          errors.push(error);
        }
      }
      while (accepted.size)
        for (const result of await Promise.allSettled([...accepted]))
          if (result.status === 'rejected') errors.push(result.reason);
      for (const hold of holds) {
        try {
          hold.assertSealed();
          await hold.drain();
          await hold.finishDrain?.();
        } catch (error) {
          errors.push(error);
        }
      }
      invalidated = true;
      return errors;
    })();
    return draining;
  }
  function assertCurrent(acceptedIntake = false): void {
    if (
      invalidated ||
      (!acceptedIntake && (sealed || shutdown !== undefined)) ||
      owners.get(key) !== owner
    )
      throw new Error('global-material-owner-sealed');
    // This one synchronous guard walks each shared ancestor once. Endpoint
    // stats, canonical roots and the actual journal row remain freshly read;
    // no successful witness survives this call or any await.
    const checked = new Set<string>();
    physicalBinding(binding, roots, checked);
    const actual = currentBindingRow();
    if (actual === undefined || !same(rowBinding(actual), binding))
      throw new Error('global-material-binding-mismatch');
  }
  function assertAcceptedCallerCurrent(): void {
    const token = intake.getStore();
    if (!token?.active) throw new Error('global-material-intake-not-accepted');
    if (token.capture) token.capture.assertCurrent();
    else assertCurrent(true);
  }
  function assertReadCallerCurrent(): void {
    if (intake.getStore() !== undefined) assertAcceptedCallerCurrent();
    else assertCurrent();
  }
  type RetainedAction = {
    packet: {
      purpose: string;
      ownerBinding: unknown;
      original?: unknown;
      completion?: PublicationCompletion;
      localOutcome?: unknown;
      localOutcomeStage?: unknown;
      localOutcomeAdmission?: unknown;
      localOutcomeObserved?: unknown;
      nextBinding?: unknown;
      cueArtifact?: unknown;
      cueArtifactAdmission?: unknown;
      cueArtifactObserved?: unknown;
      budget: unknown;
    };
  };
  function readRetainedAction(
    tx: BetterSqliteTransactionContext,
    requestId: string,
    purpose:
      | 'global-material-parser-source'
      | 'global-material-root-rebind'
      | 'global-material-publication-complete'
      | 'global-material-local-outcome'
      | 'global-material-cue-artifact-intent'
      | 'global-material-cue-artifact-complete',
    prior: { conversation_id: string; binding_json: string },
  ) {
    const saved = JSON.parse(prior.binding_json) as {
      authority: {
        revisions: Record<string, string>;
        inputRevision: number;
        cancelGeneration: number;
        permissions: readonly string[];
      };
    };
    const submission = JSON.parse(
      tx.getSync<{ record: string }>(
        'SELECT record FROM submissions WHERE conversation_id=? AND request_id=?',
        Number(prior.conversation_id),
        requestId,
      )?.record ?? 'null',
    );
    if (submission?.status !== 'done' || typeof submission.entry !== 'number')
      throw new Error('global-material-source-original-uncommitted');
    const entry = JSON.parse(
      tx.getSync<{ record: string }>('SELECT record FROM entries WHERE id=?', submission.entry)
        ?.record ?? 'null',
    );
    if (
      String(submission.conversationId) !== prior.conversation_id ||
      entry?.id !== submission.entry ||
      String(entry?.conversationId) !== prior.conversation_id ||
      entry?.kind !== `closure.${purpose}`
    )
      throw new Error('global-material-source-original-conflict');
    const artifact = entry.data as RetainedAction;
    if (artifact?.packet?.purpose !== purpose || artifact.packet.budget !== null)
      throw new Error('global-material-source-original-conflict');
    const ownerBinding = nativeGlobalMaterialBindingSchema.parse(artifact.packet.ownerBinding);
    const current = runtime.authority.adjudicateInTx(tx, 'conversation', prior.conversation_id, {
      actor: ACTOR,
      expectedOwnerScope: ownerBinding.scope,
      expectedRole: purpose,
      expectedInputRevision: saved.authority.inputRevision,
      expectedRevisions: saved.authority.revisions,
    });
    if (
      !current.ok ||
      current.binding.cancelGeneration !== saved.authority.cancelGeneration ||
      !same(current.binding.permissions, saved.authority.permissions)
    )
      throw new Error('global-material-source-original-authority-changed');
    if (saved.authority.revisions[`closure.${purpose}`] !== nativeSourceHash(artifact))
      throw new Error('global-material-source-original-conflict');
    return {
      artifact,
      ownerBinding,
      receipt: {
        kind: 'global-material-parser-source-admission' as const,
        scope: ownerBinding.scope,
        conversationId: prior.conversation_id,
        submissionId: String(submission.id),
        entryId: String(submission.entry),
      },
    };
  }
  function validatePublication(
    original: Pick<
      PiNativeGlobalMaterialParserOriginal,
      | 'sourcePath'
      | 'registeredMaterialRevision'
      | 'rawSourceWitness'
      | 'derivedContentProof'
      | 'publication'
    >,
  ): void {
    const publication = original.publication;
    if (publication === undefined) return; // Historical originals retain their existing, narrower recovery path.
    const material = materialSchema.parse(publication.after.material);
    const before = publication.before.derived;
    const state = nativeConsumedFileStateSchema.parse(before.source);
    const digest = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
    if (
      publication.version !== 1 ||
      material.scope !== 'global' ||
      material.projectId !== null ||
      material.provenance.sourcePath !== original.sourcePath ||
      material.contentHash !== original.registeredMaterialRevision ||
      material.sourceByteHash !== original.rawSourceWitness ||
      typeof publication.after.derivedText !== 'string' ||
      Buffer.byteLength(publication.after.derivedText, 'utf8') > BYTE_LIMIT ||
      original.derivedContentProof !==
        `sha256:${digest(publication.after.derivedText.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n'))}` ||
      (before.text === null
        ? state.sha256 !== null
        : typeof before.text !== 'string' ||
          Buffer.byteLength(before.text, 'utf8') > BYTE_LIMIT ||
          state.sha256 !== digest(before.text)) ||
      (publication.before.registryRowJson !== null &&
        typeof publication.before.registryRowJson !== 'string')
    )
      throw new Error('global-material-publication-evidence-invalid');
    if (publication.before.registryRowJson !== null) {
      const row = JSON.parse(publication.before.registryRowJson) as {
        material_id?: unknown;
        scope?: unknown;
        project_id?: unknown;
        source_path?: unknown;
      };
      if (
        !row ||
        row.material_id !== material.materialId ||
        row.scope !== 'global' ||
        row.project_id !== null ||
        row.source_path !== original.sourcePath
      )
        throw new Error('global-material-publication-evidence-invalid');
    }
  }
  function retainedReceipt(
    tx: BetterSqliteTransactionContext,
    original: PiNativeGlobalMaterialParserOriginal,
    prior: { conversation_id: string; binding_json: string },
  ): GlobalMaterialSourceReceipt {
    validatePublication(original);
    const retained = readRetainedAction(
      tx,
      original.locator.requestId,
      'global-material-parser-source',
      prior,
    );
    if (
      !same(retained.artifact.packet.original, original) ||
      !same(original.locator.scope, retained.ownerBinding.scope)
    )
      throw new Error('global-material-source-original-conflict');
    assertRetainedBinding(tx, retained.ownerBinding);
    return retained.receipt;
  }
  function assertRetainedBinding(
    tx: BetterSqliteTransactionContext,
    previous: PiNativeGlobalMaterialBinding,
  ): void {
    const distance = binding.scope.rootBindingRevision - previous.scope.rootBindingRevision;
    if (distance < 0 || distance > 4096)
      throw new Error('global-material-rebind-proof-window-exhausted');
    for (let step = 0; step < distance; step++) {
      const rows = tx.allSync<{ record: string }>(
        `SELECT record FROM entries WHERE json_extract(record,'$.kind')='closure.global-material-root-rebind'
        AND json_extract(record,'$.data.packet.ownerBinding.scope.storeId')=?
        AND json_extract(record,'$.data.packet.ownerBinding.scope.rootBindingRevision')=? LIMIT 2`,
        previous.scope.storeId,
        previous.scope.rootBindingRevision,
      );
      if (rows.length !== 1) throw new Error('global-material-rebind-proof-unavailable');
      const artifact = JSON.parse(rows[0].record).data as RetainedAction;
      const requestId = `global-root-rebind:${nativeSourceHash(artifact)}`;
      const originals = tx.allSync<{ conversation_id: string; binding_json: string }>(
        'SELECT conversation_id,binding_json FROM closure_pi_bindings WHERE request_id=?',
        requestId,
      );
      if (originals.length !== 1) throw new Error('global-material-rebind-proof-unavailable');
      const rebind = readRetainedAction(tx, requestId, 'global-material-root-rebind', originals[0]);
      const next = nativeGlobalMaterialBindingSchema.parse(rebind.artifact.packet.nextBinding);
      if (
        !same(rebind.ownerBinding, previous) ||
        !same(next.scope, {
          ...previous.scope,
          rootBindingRevision: previous.scope.rootBindingRevision + 1,
        }) ||
        !same(next.rootWitness, previous.rootWitness) ||
        !same(next.registryRootWitness, previous.registryRootWitness) ||
        !same(next.journalWitness, previous.journalWitness) ||
        next.canonicalRegistryStateRoot !== previous.canonicalRegistryStateRoot
      )
        throw new Error('global-material-rebind-proof-conflict');
      previous = next;
    }
    if (!same(previous, binding)) throw new Error('global-material-binding-mismatch');
  }
  const completionRequest = (original: PiNativeGlobalMaterialParserOriginal) =>
    `global-parser-publication:${nativeSourceHash(original)}`;
  function admittedOriginal(
    tx: BetterSqliteTransactionContext,
    original: PiNativeGlobalMaterialParserOriginal,
  ): GlobalMaterialSourceReceipt {
    const prior = tx.allSync<{ conversation_id: string; binding_json: string }>(
      'SELECT conversation_id,binding_json FROM closure_pi_bindings WHERE request_id=?',
      original.locator.requestId,
    );
    if (prior.length !== 1) throw new Error('global-material-source-original-uncommitted');
    return retainedReceipt(tx, original, prior[0]);
  }
  function qualifiedCompletion(
    tx: BetterSqliteTransactionContext,
    original: PiNativeGlobalMaterialParserOriginal,
    admission = admittedOriginal(tx, original),
  ) {
    const requestId = completionRequest(original);
    const prior = tx.allSync<{ conversation_id: string; binding_json: string }>(
      'SELECT conversation_id,binding_json FROM closure_pi_bindings WHERE request_id=?',
      requestId,
    );
    const entries = tx.allSync<{ record: string }>(
      `SELECT record FROM entries
      WHERE json_extract(record,'$.kind')='closure.global-material-publication-complete'
      AND json_extract(record,'$.data.packet.completion.originalRequestId')=? LIMIT 2`,
      original.locator.requestId,
    );
    if (!prior.length && !entries.length) return undefined;
    if (prior.length !== 1 || entries.length !== 1)
      throw new Error('global-material-publication-completion-ambiguous');
    const retained = readRetainedAction(
      tx,
      requestId,
      'global-material-publication-complete',
      prior[0],
    );
    const fact = retained.artifact.packet.completion;
    if (
      !fact ||
      fact.version !== 1 ||
      fact.originalRequestId !== original.locator.requestId ||
      fact.originalSha256 !== nativeSourceHash(original) ||
      !same(fact.admission, admission) ||
      !original.publication ||
      fact.intendedAfterSha256 !== nativeSourceHash(original.publication.after) ||
      String(JSON.parse(entries[0].record).id) !== retained.receipt.entryId
    )
      throw new Error('global-material-publication-completion-unqualified');
    validatePublicationObservation(original, fact.observed);
    assertRetainedBinding(tx, retained.ownerBinding);
    return {
      receipt: {
        ...retained.receipt,
        kind: 'global-material-publication-completion' as const,
        originalRequestId: original.locator.requestId,
      },
      observed: fact.observed,
    };
  }
  function retainedCompletion(
    tx: BetterSqliteTransactionContext,
    original: PiNativeGlobalMaterialParserOriginal,
  ): GlobalMaterialPublicationReceipt | undefined {
    return qualifiedCompletion(tx, original)?.receipt;
  }
  const localRequest = (
    outcome: NativeGlobalMaterialLocalFailure,
    stage: 'intent' | 'published',
  ) => (stage === 'intent' ? outcome.requestId : `${outcome.requestId}:published`);
  type QualifiedLocal = {
    receipt: NativeGlobalMaterialLocalReceipt;
    observed?: GlobalMaterialPublicationObservation;
  };
  function qualifiedLocal(
    tx: BetterSqliteTransactionContext,
    outcome: NativeGlobalMaterialLocalFailure,
    stage: 'intent' | 'published',
    memo = new Map<string, QualifiedLocal | undefined>(),
  ): QualifiedLocal | undefined {
    validateLocalFailure(outcome);
    const memoKey = `${stage}:${nativeSourceHash(outcome)}`;
    if (memo.has(memoKey)) return memo.get(memoKey);
    const prior = tx.allSync<{ conversation_id: string; binding_json: string }>(
      'SELECT conversation_id,binding_json FROM closure_pi_bindings WHERE request_id=?',
      localRequest(outcome, stage),
    );
    const entries = tx.allSync<{ record: string }>(
      `SELECT record FROM entries WHERE json_extract(record,'$.kind')='closure.global-material-local-outcome'
      AND json_extract(record,'$.data.packet.localOutcome.requestId')=? AND json_extract(record,'$.data.packet.localOutcomeStage')=? LIMIT 2`,
      outcome.requestId,
      stage,
    );
    if (!prior.length && !entries.length) {
      memo.set(memoKey, undefined);
      return undefined;
    }
    if (prior.length !== 1 || entries.length !== 1)
      throw new Error('global-material-local-outcome-unqualified');
    const retained = readRetainedAction(
        tx,
        localRequest(outcome, stage),
        'global-material-local-outcome',
        prior[0],
      ),
      packet = retained.artifact.packet;
    if (
      packet.localOutcomeStage !== stage ||
      !same(packet.localOutcome, outcome) ||
      String(JSON.parse(entries[0].record).id) !== retained.receipt.entryId
    )
      throw new Error('global-material-local-outcome-unqualified');
    assertRetainedBinding(tx, retained.ownerBinding);
    let observed: GlobalMaterialPublicationObservation | undefined;
    if (stage === 'published') {
      const admission = qualifiedLocal(tx, outcome, 'intent', memo);
      if (!admission || !same(packet.localOutcomeAdmission, admission.receipt))
        throw new Error('global-material-local-outcome-unqualified');
      const proof = packet.localOutcomeObserved;
      validateLocalFailurePublication(outcome, proof);
      observed = proof;
    }
    const result: QualifiedLocal = {
      receipt: {
        kind: 'global-material-local-outcome',
        stage,
        conversationId: retained.receipt.conversationId,
        submissionId: retained.receipt.submissionId,
        entryId: retained.receipt.entryId,
      },
      ...(observed ? { observed } : {}),
    };
    memo.set(memoKey, result);
    return result;
  }
  function localReceipt(
    tx: BetterSqliteTransactionContext,
    outcome: NativeGlobalMaterialLocalFailure,
    stage: 'intent' | 'published',
  ): NativeGlobalMaterialLocalReceipt | undefined {
    return qualifiedLocal(tx, outcome, stage)?.receipt;
  }
  function cueReceipt(
    tx: BetterSqliteTransactionContext,
    intent: NativeCueArtifactIntent,
    stage: 'intent' | 'complete',
  ): { receipt: NativeCueArtifactReceipt; observed?: CueArtifactObservation } | undefined {
    validateCueArtifactIntent(intent);
    const requestId = stage === 'intent' ? intent.requestId : intent.requestId + ':complete';
    const purpose =
      stage === 'intent'
        ? 'global-material-cue-artifact-intent'
        : 'global-material-cue-artifact-complete';
    const prior = tx.allSync<{ conversation_id: string; binding_json: string }>(
      'SELECT conversation_id,binding_json FROM closure_pi_bindings WHERE request_id=?',
      requestId,
    );
    const entries = tx.allSync<{ id: number; record: string }>(
      `SELECT id,record FROM entries WHERE json_extract(record,'$.kind')=?
      AND json_extract(record,'$.data.packet.cueArtifact.requestId')=? LIMIT 2`,
      'closure.' + purpose,
      intent.requestId,
    );
    if (!prior.length && !entries.length) return undefined;
    if (prior.length !== 1 || entries.length !== 1)
      throw new Error('global-material-cue-artifact-unqualified');
    const retained = readRetainedAction(tx, requestId, purpose, prior[0]);
    if (
      !same(retained.artifact.packet.cueArtifact, intent) ||
      retained.receipt.entryId !== String(entries[0].id)
    )
      throw new Error('global-material-cue-artifact-unqualified');
    assertRetainedBinding(tx, retained.ownerBinding);
    let observed: CueArtifactObservation | undefined;
    if (stage === 'intent') {
      if (!same(intent.scope, retained.ownerBinding.scope))
        throw new Error('global-material-cue-artifact-scope-mismatch');
    } else {
      const admission = cueReceipt(tx, intent, 'intent');
      if (!admission || !same(admission.receipt, retained.artifact.packet.cueArtifactAdmission))
        throw new Error('global-material-cue-artifact-unqualified');
      const value = retained.artifact.packet.cueArtifactObserved;
      validateCueArtifactObservation(intent, value);
      observed = value;
    }
    return {
      receipt: {
        kind: purpose,
        requestId,
        conversationId: retained.receipt.conversationId,
        submissionId: retained.receipt.submissionId,
        entryId: retained.receipt.entryId,
      },
      ...(observed ? { observed } : {}),
    };
  }
  function cueFacts(tx: BetterSqliteTransactionContext, sourcePath: string) {
    const facts: {
      intent: NativeCueArtifactIntent;
      complete?: NativeCueArtifactReceipt;
      observed?: CueArtifactObservation;
    }[] = [];
    let cursor = 0;
    for (;;) {
      const rows = tx.allSync<{ id: number; record: string }>(
        `SELECT id,record FROM entries WHERE id>?
        AND json_extract(record,'$.kind')='closure.global-material-cue-artifact-intent'
        AND json_extract(record,'$.data.packet.cueArtifact.sourcePath')=? ORDER BY id LIMIT 64`,
        cursor,
        sourcePath,
      );
      for (const row of rows) {
        const intent = validateCueArtifactIntent(JSON.parse(row.record).data.packet.cueArtifact);
        const admission = cueReceipt(tx, intent, 'intent');
        if (!admission || admission.receipt.entryId !== String(row.id))
          throw new Error('global-material-cue-artifact-unqualified');
        const complete = cueReceipt(tx, intent, 'complete');
        facts.push({
          intent,
          ...(complete ? { complete: complete.receipt, observed: complete.observed } : {}),
        });
      }
      if (rows.length < 64) break;
      cursor = rows[rows.length - 1].id;
    }
    return facts;
  }
  async function writeCueRecord(
    intent: NativeCueArtifactIntent,
    stage: 'intent' | 'complete',
    assertSourceCurrent: () => void,
  ): Promise<NativeCueArtifactReceipt> {
    const purpose =
      stage === 'intent'
        ? 'global-material-cue-artifact-intent'
        : 'global-material-cue-artifact-complete';
    const requestId = stage === 'intent' ? intent.requestId : intent.requestId + ':complete';
    const observed =
      stage === 'complete'
        ? deepFreeze(cueArtifactProjection(roots.materialsRoot, intent))
        : undefined;
    const qualify = () => {
      assertAcceptedCallerCurrent();
      assertSourceCurrent();
      noLinks(path.join(roots.materialsRoot, intent.sourcePath));
      noLinks(path.join(roots.materialsRoot, intent.relativePath));
      assertCueArtifactProjection(roots.materialsRoot, intent, stage, observed);
      assertNoUnknownEffectsFresh();
    };
    qualify();
    const existing = await runtime.adapter.transactionSyncQueued((tx) => {
      qualify();
      const receipt = cueReceipt(tx, intent, stage);
      if (!receipt && tx.getSync('SELECT 1 FROM submissions WHERE request_id=? LIMIT 1', requestId))
        throw new Error('global-material-cue-artifact-unresolved');
      return receipt;
    });
    qualify();
    if (existing) return existing.receipt;
    const admission =
      stage === 'complete'
        ? runtime.adapter.transactionSync((tx) => cueReceipt(tx, intent, 'intent')?.receipt)
        : undefined;
    if (stage === 'complete' && !admission)
      throw new Error('global-material-cue-artifact-intent-required');
    const artifact = {
      packet: {
        purpose,
        ownerBinding: binding,
        budget: null,
        cueArtifact: intent,
        ...(admission ? { cueArtifactAdmission: admission } : {}),
        ...(observed ? { cueArtifactObserved: observed } : {}),
      },
    };
    const conversation = await runtime.harness.createConversation(
      { ownership: { kind: 'ownerless' } },
      BACKGROUND_CONTEXT,
    );
    qualify();
    const expectedAuthority = await runtime.authority.issueTurnAuthorityQueued(
      {
        scope: 'conversation',
        scopeId: String(conversation.id),
        actor: ACTOR,
        projectPath: null,
        ownerScope: binding.scope,
        permissions: ['readonly'],
        role: purpose,
        revisions: { ['closure.' + purpose]: nativeSourceHash(artifact) },
      },
      qualify,
    );
    if (!expectedAuthority) throw new Error('global-material-cue-artifact-authority-unavailable');
    const release = writer.qualifyGlobalAction(requestId, qualify);
    try {
      await writer.write(
        {
          purpose,
          conversation,
          requestId,
          artifact: nativeSourceJson(artifact),
          expectedAuthority,
        },
        BACKGROUND_CONTEXT,
      );
      return await runtime.adapter.transactionSyncQueued((tx) => {
        qualify();
        const receipt = cueReceipt(tx, intent, stage)?.receipt;
        if (!receipt) throw new Error('global-material-cue-artifact-uncommitted');
        return receipt;
      });
    } finally {
      release();
    }
  }
  function assertNoUnknownEffects(tx: BetterSqliteTransactionContext): void {
    for (const sql of [
      "SELECT 1 FROM closure_pi_attempts WHERE status IN ('admitted','dispatching','unknown') LIMIT 1",
      "SELECT 1 FROM closure_pi_occurrences WHERE status IN ('prepared','dispatching','unknown') LIMIT 1",
      "SELECT 1 FROM tasks WHERE json_extract(record,'$.state.status') IS NOT 'terminal' LIMIT 1",
    ])
      if (tx.getSync(sql)) throw new Error('global-material-reconciliation-required');
    const parser = globalDocumentParserPending(
      tx.allSync<GlobalParserDocumentRow>(GLOBAL_PARSER_DOCUMENTS_SQL, 'closure.documentParseJob'),
      binding.scope,
    );
    if (parser.upstreamJobs) throw new Error('global-material-reconciliation-required');
  }
  function assertNoUnknownEffectsFresh(): void {
    assertAcceptedCallerCurrent();
    const reader = bindingReader;
    if (!reader) throw new Error('global-material-binding-reader-unavailable');
    // Autocommit on the existing readonly observer, never BEGIN inside the
    // native writer transaction. The before-commit hook also checks its tx.
    const facts = pendingCounts(reader.db);
    if (facts.attempts || facts.occurrences || facts.unfinishedTasks || facts.parserUpstreamJobs)
      throw new Error('global-material-reconciliation-required');
  }
  function sourceFamily(
    tx: BetterSqliteTransactionContext,
    sourcePath: string,
  ): GlobalMaterialPublicationFact[] {
    const facts: GlobalMaterialPublicationFact[] = [],
      memo = new Map<string, QualifiedLocal | undefined>();
    // Page size bounds each fetch, not the admitted lifetime. Keep every pending
    // and completed record; entry order here is traversal, never head election.
    for (const kind of ['parser-source', 'local-outcome'] as const) {
      let cursor = 0;
      for (;;) {
        const field = kind === 'parser-source' ? 'original' : 'localOutcome';
        const rows = tx.allSync<{ id: number; record: string }>(
          `SELECT id,record FROM entries WHERE id>?
          AND json_extract(record,'$.kind')='closure.global-material-${kind}' AND json_extract(record,'$.data.packet.${field}.sourcePath')=?
          ${kind === 'local-outcome' ? "AND json_extract(record,'$.data.packet.localOutcomeStage')='intent'" : ''}
          ORDER BY id LIMIT 64`,
          cursor,
          sourcePath,
        );
        for (const row of rows) {
          const value = JSON.parse(row.record).data.packet[field];
          if (kind === 'parser-source') {
            const original: PiNativeGlobalMaterialParserOriginal = value;
            const admission = admittedOriginal(tx, original),
              terminal = qualifiedCompletion(tx, original, admission);
            if (String(row.id) !== admission.entryId)
              throw new Error('global-material-source-original-conflict');
            facts.push({
              kind: 'parser',
              original,
              admission,
              ...(terminal ? { completion: terminal.receipt, observed: terminal.observed } : {}),
            });
          } else {
            validateLocalFailure(value);
            const admission = qualifiedLocal(tx, value, 'intent', memo),
              terminal = qualifiedLocal(tx, value, 'published', memo);
            if (!admission || String(row.id) !== admission.receipt.entryId)
              throw new Error('global-material-local-outcome-unqualified');
            facts.push({
              kind: 'failure',
              outcome: deepFreeze(value),
              admission: admission.receipt,
              ...(terminal ? { completion: terminal.receipt, observed: terminal.observed } : {}),
            });
          }
        }
        if (rows.length < 64) break;
        cursor = rows[rows.length - 1].id;
      }
    }
    return facts;
  }
  const writer = createNativeAuthorActionWriter({
    adapter: runtime.adapter,
    authority: runtime.authority,
    gate: runtime.gate,
    services: runtime.services,
    actor: ACTOR,
    projectPath: null,
    ownerScope: binding.scope,
    qualifyGlobal: (tx, artifact) => {
      if (!isPlainObject(artifact) || !isPlainObject(artifact.packet))
        throw new Error('global-material-source-original-conflict');
      const packet = artifact.packet;
      if (!same(packet.ownerBinding, binding)) throw new Error('global-material-binding-mismatch');
      if (
        packet.purpose === 'global-material-cue-artifact-intent' ||
        packet.purpose === 'global-material-cue-artifact-complete'
      ) {
        assertNoUnknownEffects(tx);
        const intent = validateCueArtifactIntent(packet.cueArtifact);
        assertCueArtifactSource(roots.materialsRoot, intent);
        if (packet.purpose === 'global-material-cue-artifact-intent') {
          if (!same(intent.scope, binding.scope))
            throw new Error('global-material-cue-artifact-scope-mismatch');
          assertCueArtifactProjection(roots.materialsRoot, intent, 'intent');
        } else {
          const admission = cueReceipt(tx, intent, 'intent');
          if (!admission || !same(admission.receipt, packet.cueArtifactAdmission))
            throw new Error('global-material-cue-artifact-unqualified');
          assertCueArtifactProjection(
            roots.materialsRoot,
            intent,
            'complete',
            packet.cueArtifactObserved,
          );
        }
      }
      if (packet.purpose === 'global-material-derived-index') {
        assertNoUnknownEffects(tx);
        if (
          !isPlainObject(packet.original) ||
          packet.original.kind !== 'native-global-material-derived-index-original' ||
          !same(packet.original.scope, binding.scope) ||
          !isPlainObject(packet.budget) ||
          !isPlainObject(packet.original.modelPlan) ||
          !Array.isArray(packet.original.sources) ||
          packet.original.sources.length === 0
        )
          throw new Error('global-material-derived-index-original-unqualified');
      }
      if (packet.purpose === 'global-material-local-outcome') {
        assertNoUnknownEffects(tx);
        validateLocalFailure(packet.localOutcome);
        const outcome = packet.localOutcome,
          stage = packet.localOutcomeStage;
        if (stage !== 'intent' && stage !== 'published')
          throw new Error('global-material-local-outcome-unqualified');
        if (stage === 'published') {
          const admission = localReceipt(tx, outcome, 'intent');
          if (!admission || !same(admission, packet.localOutcomeAdmission))
            throw new Error('global-material-local-outcome-unqualified');
        }
        assertLocalFailureProjection(
          roots.materialsRoot,
          outcome,
          stage,
          packet.localOutcomeObserved,
        );
      }
      if (packet.purpose === 'global-material-publication-complete') {
        const fact = packet.completion;
        if (
          !isPlainObject(fact) ||
          !isPlainObject(fact.admission) ||
          typeof fact.admission.entryId !== 'string'
        )
          throw new Error('global-material-publication-completion-unqualified');
        const entry = tx.getSync<{ record: string }>(
          'SELECT record FROM entries WHERE id=?',
          Number(fact.admission.entryId),
        );
        const original =
          entry &&
          (JSON.parse(entry.record).data?.packet?.original as
            | PiNativeGlobalMaterialParserOriginal
            | undefined);
        if (
          !original ||
          fact.version !== 1 ||
          fact.originalRequestId !== original.locator.requestId ||
          fact.originalSha256 !== nativeSourceHash(original) ||
          !same(fact.admission, admittedOriginal(tx, original)) ||
          !original.publication ||
          fact.intendedAfterSha256 !== nativeSourceHash(original.publication.after)
        )
          throw new Error('global-material-publication-completion-unqualified');
        assertPublicationObserved(original, fact.observed, roots.materialsRoot);
      }
      if (packet.purpose !== 'global-material-root-rebind') {
        physicalBinding(binding, roots);
        return;
      }
      const next = nativeGlobalMaterialBindingSchema.parse(packet.nextBinding);
      if (
        !sealed ||
        next.scope.storeId !== binding.scope.storeId ||
        next.scope.libraryId !== binding.scope.libraryId ||
        next.scope.libraryGeneration !== binding.scope.libraryGeneration ||
        next.scope.rootBindingRevision !== binding.scope.rootBindingRevision + 1 ||
        !same(next.rootWitness, binding.rootWitness)
      )
        throw new Error('global-material-relocation-unqualified');
      physicalBinding(next, { ...roots, materialsRoot: next.canonicalMaterialsRoot });
      const actual = tx.getSync<BindingRow>(
        'SELECT * FROM closure_pi_native_owner_binding WHERE singleton=1',
      );
      if (actual === undefined || !same(rowBinding(actual), binding))
        throw new Error('global-material-binding-mismatch');
      tx.runSync(
        'UPDATE closure_pi_native_owner_binding SET root_binding_revision=?,canonical_materials_root=?,updated_at_ms=? WHERE singleton=1',
        next.scope.rootBindingRevision,
        next.canonicalMaterialsRoot,
        Date.now(),
      );
    },
  });
  const owner: GlobalMaterialOwnerRuntime = {
    publishCueArtifact(capture, input, assertSourceCurrent) {
      if (!(intake.getStore()?.active && intake.getStore()?.capture === capture)) {
        return owner.runParserIntake(capture, () =>
          owner.publishCueArtifact(capture, input, assertSourceCurrent),
        );
      }
      owner.assertParserIntakeCurrent();
      capture?.assertCurrent();
      if (capture && !captures.has(capture))
        return Promise.reject(new Error('global-material-source-capture-unqualified'));
      const contentHash =
        'sha256:' + createHash('sha256').update(input.content, 'utf8').digest('hex');
      const candidate = validateCueArtifactIntent({
        version: 1,
        kind: 'native-global-cue-artifact',
        requestId: 'global-cue-artifact:' + randomUUID(),
        scope: binding.scope,
        sourcePath: input.sourcePath,
        sourceByteHash: input.sourceByteHash,
        materialId: materialIdFor('global', materialSourcePath('global', input.sourcePath), ''),
        relativePath: input.relativePath,
        content: input.content,
        contentHash,
        beforeHash: null,
        budget: null,
      });
      const key = nativeSourceHash([
        input.sourcePath,
        input.sourceByteHash,
        input.relativePath,
        contentHash,
      ]);
      const pending = cueWrites.get(key);
      if (pending)
        return pending.then((receipt) => {
          owner.assertParserIntakeCurrent();
          capture?.assertCurrent();
          assertSourceCurrent();
          assertCueArtifactSource(roots.materialsRoot, candidate);
          return receipt;
        });
      const work = Promise.resolve().then(async () => {
        const qualify = () => {
          owner.assertParserIntakeCurrent();
          capture?.assertCurrent();
          assertSourceCurrent();
          noLinks(path.join(roots.materialsRoot, input.sourcePath));
          noLinks(path.join(roots.materialsRoot, input.relativePath));
          assertCueArtifactSource(roots.materialsRoot, candidate);
        };
        qualify();
        const facts = runtime.adapter.transactionSync((tx) => cueFacts(tx, input.sourcePath));
        const matching = facts.filter(
          (fact) =>
            fact.intent.sourceByteHash === input.sourceByteHash &&
            fact.intent.relativePath === input.relativePath &&
            fact.intent.contentHash === contentHash,
        );
        const unfinished = matching.filter((fact) => !fact.complete);
        if (unfinished.length > 1) throw new Error('global-material-cue-artifact-ambiguous');
        let intent = unfinished[0]?.intent;
        if (!intent) {
          const terminal = matching.find((fact) => fact.complete);
          if (
            terminal &&
            same(cueArtifactProjection(roots.materialsRoot, terminal.intent), terminal.observed)
          )
            return terminal.complete!;
          if (!capture) throw new Error('global-material-cue-artifact-author-intake-required');
          intent = candidate;
          intent.beforeHash = cueArtifactProjection(roots.materialsRoot, intent).contentHash;
          validateCueArtifactIntent(intent);
          intent = deepFreeze(intent);
          await writeCueRecord(intent, 'intent', qualify);
        }
        qualify();
        const projection = cueArtifactProjection(roots.materialsRoot, intent);
        if (projection.contentHash !== contentHash) {
          if (projection.contentHash !== intent.beforeHash)
            throw new Error('global-material-cue-artifact-projection-changed');
          const file = path.join(roots.materialsRoot, intent.relativePath);
          qualify();
          mkdirSync(path.dirname(file), { recursive: true });
          qualify();
          atomicWriteFileSync(file, intent.content, 'utf8');
        }
        return writeCueRecord(intent, 'complete', qualify);
      });
      cueWrites.set(key, work);
      accepted.add(work);
      const clear = () => {
        cueWrites.delete(key);
        accepted.delete(work);
      };
      void work.then(clear, clear);
      return work;
    },
    async reconcileCueArtifacts(sourcePath, assertSourceCurrent) {
      owner.assertParserIntakeCurrent();
      assertSourceCurrent();
      const facts = runtime.adapter.transactionSync((tx) => cueFacts(tx, sourcePath));
      for (const fact of facts.filter((value) => !value.complete)) {
        await owner.publishCueArtifact(undefined, fact.intent, assertSourceCurrent);
      }
    },
    get resourceRoots() {
      physicalBinding(binding, roots);
      return { ...roots };
    },
    dbPath: file,
    ownerId: runtime.owner.lease.ownerId,
    binding,
    async readDerivedIndexInventory() {
      const registration = parserRegistration,
        readCurrent = registration?.documentParseIndexReadCurrent;
      const current = assertReadCallerCurrent;
      const currentReader = () => {
        current();
        if (
          !registration ||
          !readCurrent ||
          parserRegistration !== registration ||
          registration.documentParseIndexReadCurrent !== readCurrent
        )
          throw new Error('mineru-index-owner-unavailable');
      };
      current();
      const frame = await readGlobalMaterialIndexInventoryFrame(
        owner,
        runtime.adapter,
        current,
        readParserDocumentsFresh,
        readParserSourceIndexesFresh,
      );
      const locators: GlobalMaterialIndexInventory['currentDocumentParseLocators'][number][] = [];
      const witnesses: Array<() => void> = [];
      let usedCurrentReader = false;
      for (const { material } of frame.materials) {
        if (!frame.documentParseSourceIds.includes(material.materialId)) continue;
        usedCurrentReader = true;
        currentReader();
        if (!readCurrent) throw new Error('mineru-index-owner-unavailable');
        const observation = await readCurrent(material.materialId);
        currentReader();
        frame.assertCurrent();
        if (!observation) continue;
        if (
          !same(observation.job.original.namespace, binding.scope) ||
          observation.job.sourceId !== material.materialId
        ) {
          throw new Error('mineru-index-namespace-mismatch');
        }
        observation.assertCurrent();
        witnesses.push(observation.assertCurrent);
        locators.push({
          namespace: structuredClone(observation.job.original.namespace),
          sourceId: observation.job.sourceId,
          jobId: observation.job.jobId,
        });
      }
      const assertInventoryCurrent = () => {
        frame.assertCurrent();
        if (usedCurrentReader) currentReader();
        for (const witness of witnesses) witness();
      };
      assertInventoryCurrent();
      return {
        materials: frame.materials,
        retainedJobs: frame.retainedJobs,
        currentDocumentParseLocators: locators,
        assertCurrent: assertInventoryCurrent,
      };
    },
    async indexDocumentParseArtifact(job, artifact) {
      const registration = parserRegistration,
        write = registration?.indexDocumentParseArtifact;
      const namespace = nativeSourceHash(job.original.namespace);
      const current = () => {
        assertAcceptedCallerCurrent();
        if (
          !registration ||
          !write ||
          parserRegistration !== registration ||
          registration.indexDocumentParseArtifact !== write
        )
          throw new Error('mineru-index-owner-unavailable');
        if (namespace !== nativeSourceHash(binding.scope))
          throw new Error('mineru-index-namespace-mismatch');
      };
      current();
      if (!write) throw new Error('mineru-index-owner-unavailable');
      await write(job, artifact);
      current();
    },
    async admitGlobalMaterialDerivedIndex(input) {
      const capture = input.capture,
        plans = input.plans,
        selectedSources = structuredClone(input.sources);
      if (!captures.has(capture)) throw new Error('global-material-source-capture-unqualified');
      assertCurrent();
      capture.assertCurrent();
      if (!input.runPlan?.planId || typeof plans?.resolve !== 'function')
        throw new Error('global-material-derived-index-model-plan-required');
      const planId = input.runPlan.planId,
        plan = plans.resolve(planId);
      if (!plan || !Number.isSafeInteger(plan.ceilingTokens) || plan.ceilingTokens <= 0)
        throw new Error('global-material-derived-index-plan-unresolvable');
      const modelOwner = input.modelOwner;
      const physicalResources = modelOwner.resources;
      modelOwner.assertCurrent();
      if (!modelOwner.selectionRevision || modelOwner.provider.descriptor.mode === 'remote')
        throw new Error('global-material-derived-index-local-model-plan-required');
      const modelPlan = deepFreeze({
        selectionRevision: modelOwner.selectionRevision,
        descriptor: structuredClone(modelOwner.provider.descriptor),
      });
      const abort = new AbortController();
      const signal = AbortSignal.any([
        derivedIndexShutdown.signal,
        abort.signal,
        ...(input.signal ? [input.signal] : []),
      ]);
      signal.throwIfAborted();
      const token = { capture, active: true };
      let finish!: () => void;
      const lifetime = new Promise<void>((resolve) => {
        finish = resolve;
      });
      accepted.add(lifetime);
      void lifetime.then(() => accepted.delete(lifetime));
      const enter = <T>(work: () => T): T => intake.run(token, work);
      const currentBase = () =>
        enter(() => {
          signal.throwIfAborted();
          if (!token.active) throw new Error('global-material-derived-index-action-released');
          assertAcceptedCallerCurrent();
          modelOwner.assertCurrent();
          if (
            modelOwner.resources !== physicalResources ||
            modelOwner.selectionRevision !== modelPlan.selectionRevision ||
            !same(modelOwner.provider.descriptor, modelPlan.descriptor) ||
            plans.resolve(planId)?.ceilingTokens !== plan.ceilingTokens
          )
            throw new Error('global-material-derived-index-model-plan-changed');
          assertNoUnknownEffectsFresh();
        });
      let conversationId: string | undefined;
      let detachAbort: (() => void) | undefined;
      try {
        const inventory = await enter(() =>
          readGlobalMaterialIndexInventoryFrame(
            owner,
            runtime.adapter,
            currentBase,
            readParserDocumentsFresh,
            readParserSourceIndexesFresh,
          ),
        );
        const sources = await enter(() =>
          captureGlobalMaterialDerivedIndexSources(owner, selectedSources, inventory, artifactRoot),
        );
        const requestId = 'global-derived-index:' + randomUUID();
        const original = deepFreeze({
          kind: 'native-global-material-derived-index-original',
          version: 1,
          requestId,
          scope: binding.scope,
          sources: sources.originals,
          modelPlan,
          runPlan: { planId, ceilingTokens: plan.ceilingTokens },
        });
        const artifact = {
          packet: {
            purpose: 'global-material-derived-index',
            ownerBinding: binding,
            original,
            budget: { planId, ceilingTokens: plan.ceilingTokens },
          },
        };
        const qualify = () => {
          currentBase();
          inventory.assertCurrent();
          sources.assertCurrent();
        };
        const qualifyInTx = (tx: BetterSqliteTransactionContext) => {
          currentBase();
          inventory.assertCurrent();
          sources.assertSourceFilesCurrent();
          assertNoUnknownEffects(tx);
          for (const source of sources.originals)
            if (source.parsed) {
              if (
                !same(
                  qualifiedCompletion(tx, source.parsed.original)?.receipt,
                  source.parsed.completion,
                )
              ) {
                throw new Error('global-material-derived-index-parsed-publication-changed');
              }
            }
        };
        qualify();
        const conversation = await runtime.harness.createConversation(
          { ownership: { kind: 'ownerless' } },
          BACKGROUND_CONTEXT,
        );
        conversationId = String(conversation.id);
        const expectedAuthority = await runtime.authority.issueTurnAuthorityQueued(
          {
            scope: 'conversation',
            scopeId: conversationId,
            actor: ACTOR,
            projectPath: null,
            ownerScope: binding.scope,
            permissions: ['discussion'],
            role: 'global-material-derived-index',
            model: modelPlan,
            revisions: { 'closure.global-material-derived-index': nativeSourceHash(artifact) },
          },
          qualifyInTx,
        );
        if (!expectedAuthority)
          throw new Error('global-material-derived-index-authority-unavailable');
        const runBudget: PiRunBudgetBindingBlock = {
          version: 1,
          budgetRef: requestId,
          unit: 'total-tokens',
          ceilingTokens: plan.ceilingTokens,
          source: 'ordinary-run-plan',
          sourceRef: planId,
          boundPolicy: { source: 'validated-hard-model-limits', version: 1 },
        };
        const releaseQualification = writer.qualifyGlobalAction(requestId, qualifyInTx);
        let receipt;
        try {
          receipt = await writer.write(
            {
              purpose: 'global-material-derived-index',
              conversation,
              requestId,
              artifact: nativeSourceJson(artifact),
              expectedAuthority,
              runBudget,
            },
            BACKGROUND_CONTEXT,
          );
        } finally {
          releaseQualification();
        }
        const assertAction = () => {
          qualify();
          runtime.adapter.transactionSync((tx) => {
            const verdict = runtime.authority.adjudicateInTx(
              tx,
              'conversation',
              String(conversation.id),
              {
                actor: ACTOR,
                expectedOwnerScope: binding.scope,
                expectedRole: 'global-material-derived-index',
                expectedInputRevision: expectedAuthority.inputRevision,
                expectedRevisions: expectedAuthority.revisions,
              },
            );
            const entry = tx.getSync<{ record: string }>(
              'SELECT record FROM entries WHERE id=?',
              Number(receipt.entryId),
            );
            if (
              !verdict.ok ||
              !same(verdict.binding, expectedAuthority) ||
              !entry ||
              JSON.parse(entry.record).kind !== 'closure.global-material-derived-index' ||
              !same(JSON.parse(entry.record).data, artifact)
            )
              throw new Error('global-material-derived-index-native-action-changed');
          });
        };
        const flights = new Set<Promise<unknown>>();
        let closingAction: Promise<void> | undefined;
        let retryClose = false;
        let closeFailure: unknown;
        let target: import('../../db/vectorIntegration').TargetVectorGeneration | undefined;
        let targetSettled = false;
        let targetOperation:
          | Promise<import('../../db/vectorIntegration').VectorGenerationReceipt>
          | undefined;
        let targetReadiness:
          | Promise<import('../../db/vectorIntegration').VectorGenerationReceipt>
          | undefined;
        let targetDisposal: Promise<void> | undefined;
        const disposeTarget = () => {
          if (!targetDisposal)
            targetDisposal = enter(async () => {
              const activation = targetOperation
                ? (await Promise.allSettled([targetOperation]))[0]
                : undefined;
              try {
                if (target && !targetSettled) {
                  // The captured target's committed disposal rejoins only its OLD
                  // cleanup. Activation failure must not make that join unreachable.
                  try {
                    await target.dispose();
                    targetSettled = true;
                  } catch (cleanup) {
                    if (activation?.status === 'rejected')
                      throw new AggregateError(
                        [activation.reason, cleanup],
                        'global-material-derived-index-target-cleanup-failed',
                        { cause: cleanup },
                      );
                    throw cleanup;
                  }
                }
              } finally {
                if (targetReadiness) await Promise.allSettled([targetReadiness]);
              }
            });
          return targetDisposal;
        };
        const track = async <T>(work: () => Promise<T>): Promise<T> => {
          const running = enter(async () => work());
          flights.add(running);
          try {
            return await running;
          } finally {
            flights.delete(running);
          }
        };
        const action: GlobalMaterialDerivedIndexAction = {
          requestId,
          conversationId: String(conversation.id),
          assertCurrent() {
            if (closingAction) throw new Error('global-material-derived-index-action-released');
            assertAction();
          },
          execute(work) {
            action.assertCurrent();
            return track(async () => {
              const value = await work();
              action.assertCurrent();
              return value;
            });
          },
          async run(source, request, execute) {
            action.assertCurrent();
            if (!original.sources.some((item) => same(item.source, source)))
              throw new Error('global-material-derived-index-source-not-admitted');
            if (
              !request.requestId ||
              !request.logicalQueryId ||
              !request.indexGeneration ||
              request.selectionRevision !== modelPlan.selectionRevision ||
              !['foreground', 'background'].includes(request.priority)
            )
              throw new Error('global-material-derived-index-request-mismatch');
            const metadata = Object.freeze({
              requestId: request.requestId,
              logicalQueryId: request.logicalQueryId,
              indexGeneration: request.indexGeneration,
              selectionRevision: request.selectionRevision,
              priority: request.priority,
            });
            const requestSignal = AbortSignal.any([
              signal,
              ...(request.signal ? [request.signal] : []),
            ]);
            requestSignal.throwIfAborted();
            let requestActive = true;
            const context = Object.freeze({
              ...metadata,
              namespace: binding.scope,
              signal: requestSignal,
              assertCurrent() {
                if (!requestActive)
                  throw new Error('global-material-derived-index-request-released');
                requestSignal.throwIfAborted();
                action.assertCurrent();
              },
            });
            try {
              return await track(async () => {
                const value = await execute(context);
                context.assertCurrent();
                return value;
              });
            } finally {
              requestActive = false;
            }
          },
          bindTarget(value) {
            action.assertCurrent();
            const admitted = value.receipt.admission.globalMaterials;
            if (
              target ||
              value.receipt.activationCommitted ||
              value.receipt.selectedTargetRevision !== modelPlan.selectionRevision ||
              !admitted ||
              !same(
                [...admitted].sort((a, b) => a.source.sourceId.localeCompare(b.source.sourceId)),
                [...selectedSources].sort((a, b) =>
                  a.source.sourceId.localeCompare(b.source.sourceId),
                ),
              )
            )
              throw new Error('global-material-derived-index-target-mismatch');
            target = value;
            const ready = (targetReadiness = enter(async () => {
              action.assertCurrent();
              const result = await value.ready;
              action.assertCurrent();
              return result;
            }));
            // Observe immediately even if the caller has not awaited ready yet.
            // Return the same rejecting promise; cleanup also joins it above.
            void ready.then(undefined, () => undefined);
            return {
              get receipt() {
                return value.receipt;
              },
              ready,
              activate() {
                if (targetOperation || targetDisposal)
                  throw new Error('global-material-derived-index-target-settling');
                targetOperation = enter(async () => {
                  action.assertCurrent();
                  const result = await value.activate();
                  targetSettled = true;
                  action.assertCurrent();
                  return result;
                });
                return targetOperation;
              },
              dispose: disposeTarget,
            };
          },
          close() {
            if (closingAction && !retryClose) return closingAction;
            // A rejected cleanup remains held. Only a new explicit close call
            // retries that actual target; no timer, loop or replacement resource.
            if (retryClose) {
              targetDisposal = undefined;
              retryClose = false;
            }
            closingAction = Promise.resolve().then(async () => {
              abort.abort(new Error('global-material-derived-index-action-released'));
              const joining = [...flights];
              let revokeError: unknown;
              try {
                await runtime.authority.cancelAuthorityQueued(
                  'conversation',
                  String(conversation.id),
                );
              } catch (error) {
                revokeError = error;
              }
              const cleanup = await Promise.allSettled([disposeTarget()]);
              const settled = await Promise.allSettled(joining);
              const physical = await Promise.allSettled([physicalResources.drain()]);
              const cleanupFailure = cleanup.find(
                (value): value is PromiseRejectedResult => value.status === 'rejected',
              );
              const physicalFailure = physical.find(
                (value): value is PromiseRejectedResult => value.status === 'rejected',
              );
              if (revokeError !== undefined || cleanupFailure || physicalFailure) {
                retryClose = true;
                const errors = [
                  revokeError,
                  cleanupFailure?.reason,
                  physicalFailure?.reason,
                ].filter((error) => error !== undefined);
                if (errors.length > 1)
                  throw new AggregateError(errors, 'global-material-derived-index-close-failed');
                throw errors[0];
              }
              token.active = false;
              finish();
              if (closeFailure !== undefined) {
                const index = sealErrors.indexOf(closeFailure);
                if (index >= 0) sealErrors.splice(index, 1);
                closeFailure = undefined;
              }
              const failure = settled.find(
                (value): value is PromiseRejectedResult => value.status === 'rejected',
              );
              if (failure) throw failure.reason;
            });
            return closingAction;
          },
        };
        const onAbort = () => {
          void action.close().catch((error) => {
            // A rejected callback is delivered to its caller after successful join.
            // Only an unresolved native cancellation/resource failure holds close.
            if (token.active) {
              closeFailure = error;
              sealErrors.push(error);
            }
          });
        };
        signal.addEventListener('abort', onAbort, { once: true });
        detachAbort = () => signal.removeEventListener('abort', onAbort);
        assertAction();
        return action;
      } catch (error) {
        token.active = false;
        detachAbort?.();
        if (conversationId !== undefined) {
          const failedConversation = conversationId;
          let revocation: Promise<void> | undefined;
          const reconcile = (): Promise<void> => {
            if (revocation) return revocation;
            const pending: Promise<void> = Promise.resolve()
              .then(async () => {
                if (owners.get(key) !== owner)
                  throw new Error('global-material-derived-index-reconciliation-owner-changed');
                journalBinding(binding, roots);
                await runtime.authority.cancelAuthorityQueued('conversation', failedConversation);
                finish();
              })
              .catch((revokeError) => {
                if (revocation === pending) revocation = undefined;
                throw new GlobalMaterialDerivedIndexAdmissionError(
                  failedConversation,
                  error,
                  revokeError,
                  reconcile,
                );
              });
            revocation = pending;
            return pending;
          };
          await reconcile();
        } else finish();
        throw error;
      }
    },
    async documentParseIndexRead(locator) {
      const registration = parserRegistration,
        read = registration?.documentParseIndexRead;
      const assertReaderCurrent = () => {
        assertReadCallerCurrent();
        if (
          !registration ||
          !read ||
          parserRegistration !== registration ||
          registration.documentParseIndexRead !== read
        ) {
          throw new Error('mineru-index-owner-unavailable');
        }
        if (!same(locator.namespace, binding.scope))
          throw new Error('mineru-index-namespace-mismatch');
      };
      assertReaderCurrent();
      if (!read) throw new Error('mineru-index-owner-unavailable');
      const observation = await read(locator);
      assertReaderCurrent();
      observation.assertCurrent();
      assertReaderCurrent();
      return observation;
    },
    registerDocumentParser() {
      assertCurrent();
      if (parserOpening) return parserOpening;
      // Publish the single flight before importing the service. Importing alone
      // cannot create a library, runtime, parser process or artifact directory.
      const opening = Promise.resolve().then(async () => {
        const { registerDocumentParseNativeOwner } = await import(
          '../../research/documentParseService'
        );
        assertCurrent();
        noLinks(artifactRoot);
        const assertParserCurrent = () => {
          assertReadCallerCurrent();
          noLinks(artifactRoot);
        };
        parserRegistration = registerDocumentParseNativeOwner({
          runtime,
          namespace: binding.scope,
          artifactRoot,
          assertCurrent: assertParserCurrent,
          global: owner,
        });
      });
      parserOpening = opening;
      void opening.then(undefined, () => {
        if (parserRegistration === undefined && parserOpening === opening)
          parserOpening = undefined;
      });
      return opening;
    },
    captureAuthorizationForMainFrame(event) {
      const accepted = intake.getStore();
      if (accepted?.active && accepted.capture && captureEvents.get(accepted.capture) === event) {
        accepted.capture.assertCurrent();
        return accepted.capture;
      }
      assertCurrent();
      requireCurrentMainFrame(event);
      const sender = event.sender,
        frame = event.senderFrame;
      const capture = Object.freeze({
        kind: 'native-global-material-capture' as const,
        scope: binding.scope,
        binding,
        assertCurrent() {
          requireCurrentMainFrame(event);
          if (event.sender !== sender || event.senderFrame !== frame)
            throw new Error('native IPC: untrusted-frame');
          const token = intake.getStore();
          assertCurrent(token?.active === true && token.capture === capture);
        },
      });
      captures.add(capture);
      captureEvents.set(capture, event);
      return capture;
    },
    captureReadWitness() {
      assertReadCallerCurrent();
      return Object.freeze({ binding, assertCurrent: assertReadCallerCurrent });
    },
    captureParserOriginal(input) {
      assertCurrent(intake.getStore()?.active === true);
      if (
        !input.sourcePath ||
        input.sourcePath.includes('\0') ||
        path.isAbsolute(input.sourcePath) ||
        input.sourcePath.split(/[\\/]/).some((part) => part === '..' || part === '' || part === '.')
      )
        throw new Error('global-material-parser-source-invalid');
      for (const proof of [input.registeredMaterialRevision, input.rawSourceWitness]) {
        if (typeof proof !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(proof))
          throw new Error('global-material-parser-proof-invalid');
      }
      if (
        input.derivedContentProof !== undefined &&
        !/^sha256:[a-f0-9]{64}$/.test(input.derivedContentProof)
      )
        throw new Error('global-material-parser-proof-invalid');
      validatePublication(input);
      const frozen = {
        sourcePath: input.sourcePath,
        registeredMaterialRevision: input.registeredMaterialRevision,
        rawSourceWitness: input.rawSourceWitness,
        ...(input.publication === undefined ? {} : { publication: input.publication }),
        ...(input.derivedContentProof === undefined
          ? {}
          : { derivedContentProof: input.derivedContentProof }),
      };
      const original: PiNativeGlobalMaterialParserOriginal = deepFreeze({
        kind: 'native-global-material-parser-original',
        version: 1,
        locator: {
          kind: 'global-materials',
          scope: binding.scope,
          requestId: `global-parser-source:${nativeSourceHash({ binding, intakeId: randomUUID(), input: frozen })}`,
        },
        ...frozen,
        budget: null,
      });
      originals.add(original);
      return original;
    },
    assertParserIntakeCurrent() {
      if (!intake.getStore()?.active) throw new Error('global-material-intake-not-accepted');
      assertCurrent(true);
    },
    runParserIntake(capture, work) {
      if (capture !== undefined && !captures.has(capture))
        return Promise.reject(new Error('global-material-source-capture-unqualified'));
      const current = intake.getStore();
      if (current?.active && current.capture === capture) return work();
      assertCurrent();
      capture?.assertCurrent();
      const token = { capture, active: true };
      const result = intake.run(token, async () => {
        try {
          return await work();
        } finally {
          token.active = false;
        }
      });
      accepted.add(result);
      const clear = () => {
        accepted.delete(result);
      };
      void result.then(clear, clear);
      return result;
    },
    readRetainedParserOriginals(sourcePath) {
      return Object.freeze(
        owner
          .readPublicationHistory(sourcePath)
          .flatMap((fact) => (fact.kind === 'parser' ? [fact.original] : [])),
      );
    },
    findRetainedParserOriginal(
      sourcePath,
      rawSourceWitness,
      derivedContentProof,
      acceptsPublication,
    ) {
      const rows = owner
        .readRetainedParserOriginals(sourcePath)
        .filter((original) => original.rawSourceWitness === rawSourceWitness);
      const compatible = rows.filter((original) =>
        original.publication !== undefined
          ? acceptsPublication?.(original) === true
          : derivedContentProof === undefined ||
            original.derivedContentProof === derivedContentProof,
      );
      if (compatible.length > 1) throw new Error('global-material-source-original-ambiguous');
      if (rows.length && !compatible.length)
        throw new Error('global-material-publication-projection-changed');
      return compatible[0] === undefined ? undefined : deepFreeze(compatible[0]);
    },
    readParserPublicationCompletion(original) {
      assertCurrent(intake.getStore()?.active === true);
      return runtime.adapter.transactionSync((tx) => retainedCompletion(tx, original));
    },
    completeParserPublication(original, observed, assertSourceCurrent) {
      owner.assertParserIntakeCurrent();
      const prior = runtime.adapter.transactionSync((tx) => retainedCompletion(tx, original));
      if (prior) return Promise.resolve(prior);
      const publication = original.publication;
      if (!publication)
        return Promise.reject(new Error('global-material-publication-evidence-required'));
      // Freeze main-observed evidence before the first yield; revalidate actual
      // row/file/raw state at every native qualification, including commit.
      const captured = deepFreeze(
        JSON.parse(JSON.stringify(observed)) as GlobalMaterialPublicationObservation,
      );
      const qualifyPublication = () => {
        assertAcceptedCallerCurrent();
        assertSourceCurrent();
        assertPublicationObserved(original, captured, roots.materialsRoot);
        assertAcceptedCallerCurrent();
      };
      assertAcceptedCallerCurrent();
      const requestId = completionRequest(original),
        pending = originalWrites.get(requestId);
      if (pending !== undefined) {
        if (pending.kind !== 'completion')
          throw new Error('global-material-action-purpose-conflict');
        return pending.work;
      }
      const work = (async (): Promise<GlobalMaterialPublicationReceipt> => {
        const existing = await runtime.adapter.transactionSyncQueued((tx) => {
          assertAcceptedCallerCurrent();
          const receipt = retainedCompletion(tx, original);
          if (
            !receipt &&
            tx.getSync(`SELECT 1 FROM submissions WHERE request_id=? LIMIT 1`, requestId)
          ) {
            throw new Error('global-material-publication-completion-unresolved');
          }
          return receipt;
        });
        // Lookup is observational. Recheck the whole source batch AFTER its
        // await, before returning a receipt or starting any native publication.
        qualifyPublication();
        if (existing) return existing;
        const admission = runtime.adapter.transactionSync((tx) => admittedOriginal(tx, original));
        const artifact = {
          packet: {
            purpose: 'global-material-publication-complete',
            ownerBinding: binding,
            budget: null,
            completion: {
              version: 1,
              originalRequestId: original.locator.requestId,
              originalSha256: nativeSourceHash(original),
              admission,
              intendedAfterSha256: nativeSourceHash(publication.after),
              observed: captured,
            },
          },
        };
        const conversation = await runtime.harness.createConversation(
          { ownership: { kind: 'ownerless' } },
          BACKGROUND_CONTEXT,
        );
        assertAcceptedCallerCurrent();
        const expectedAuthority = await runtime.authority.issueTurnAuthorityQueued(
          {
            scope: 'conversation',
            scopeId: String(conversation.id),
            actor: ACTOR,
            projectPath: null,
            ownerScope: binding.scope,
            permissions: ['readonly'],
            role: 'global-material-publication-complete',
            revisions: {
              'closure.global-material-publication-complete': nativeSourceHash(artifact),
            },
          },
          qualifyPublication,
        );
        if (!expectedAuthority)
          throw new Error('global-material-publication-authority-unavailable');
        const release = writer.qualifyGlobalAction(requestId, qualifyPublication);
        try {
          await writer.write(
            {
              purpose: 'global-material-publication-complete',
              conversation,
              requestId,
              artifact: nativeSourceJson(artifact),
              expectedAuthority,
            },
            BACKGROUND_CONTEXT,
          );
          return runtime.adapter.transactionSyncQueued((tx) => {
            qualifyPublication();
            const receipt = retainedCompletion(tx, original);
            if (!receipt) throw new Error('global-material-publication-completion-uncommitted');
            return receipt;
          });
        } finally {
          release();
        }
      })();
      originalWrites.set(requestId, { kind: 'completion', work });
      accepted.add(work);
      const clear = () => {
        originalWrites.delete(requestId);
        accepted.delete(work);
      };
      void work.then(clear, clear);
      return work;
    },
    reconcileParserSource(original, assertSourceCurrent) {
      assertCurrent(intake.getStore()?.active === true);
      assertSourceCurrent();
      return runtime.adapter.transactionSyncQueued((tx) => {
        assertCurrent(intake.getStore()?.active === true);
        assertSourceCurrent();
        const prior = tx.allSync<{ conversation_id: string; binding_json: string }>(
          'SELECT conversation_id,binding_json FROM closure_pi_bindings WHERE request_id=?',
          original.locator.requestId,
        );
        if (prior.length !== 1) throw new Error('global-material-source-original-uncommitted');
        return retainedReceipt(tx, original, prior[0]);
      });
    },
    parserSourceAdmission(capture, original, assertSourceCurrent) {
      if (!(intake.getStore()?.active && intake.getStore()?.capture === capture)) {
        return owner.runParserIntake(capture, async () =>
          owner.parserSourceAdmission(capture, original, assertSourceCurrent),
        );
      }
      if (!captures.has(capture) || !originals.has(original))
        return Promise.reject(new Error('global-material-source-capture-unqualified'));
      const qualifySource = () => {
        capture.assertCurrent();
        assertSourceCurrent();
        capture.assertCurrent();
      };
      capture.assertCurrent();
      if (!same(original.locator.scope, binding.scope))
        return Promise.reject(new Error('global-material-source-scope-mismatch'));
      const requestId = original.locator.requestId,
        pending = originalWrites.get(requestId);
      if (pending !== undefined) {
        if (pending.kind !== 'source') throw new Error('global-material-action-purpose-conflict');
        return pending.work;
      }
      const artifact = {
        packet: {
          purpose: 'global-material-parser-source',
          ownerBinding: binding,
          original,
          budget: null,
        },
      };
      const work = (async (): Promise<GlobalMaterialSourceReceipt> => {
        // The existing native bindings/submissions remain recovery and dedupe truth.
        const prior = await runtime.adapter.transactionSyncQueued((tx) =>
          tx.allSync<{ conversation_id: string; binding_json: string }>(
            'SELECT conversation_id,binding_json FROM closure_pi_bindings WHERE request_id=?',
            requestId,
          ),
        );
        capture.assertCurrent();
        if (prior.length > 1) throw new Error('global-material-source-original-ambiguous');
        if (prior.length === 1) {
          return runtime.adapter.transactionSyncQueued((tx) => {
            qualifySource();
            return retainedReceipt(tx, original, prior[0]);
          });
        }
        const facts = readRaw(roots, pendingCounts);
        if (
          facts.attempts ||
          facts.occurrences ||
          facts.unfinishedTasks ||
          facts.parserUpstreamJobs
        )
          throw new Error('global-material-reconciliation-required');
        // Fresh whole-batch check at the actual first native write, after the
        // observational lookup await. Authority/entry commits still recheck.
        qualifySource();
        const conversation = await runtime.harness.createConversation(
          { ownership: { kind: 'ownerless' } },
          BACKGROUND_CONTEXT,
        );
        capture.assertCurrent();
        const expectedAuthority = await runtime.authority.issueTurnAuthorityQueued(
          {
            scope: 'conversation',
            scopeId: String(conversation.id),
            actor: ACTOR,
            projectPath: null,
            ownerScope: binding.scope,
            permissions: ['readonly'],
            role: 'global-material-parser-source',
            revisions: { 'closure.global-material-parser-source': nativeSourceHash(artifact) },
          },
          qualifySource,
        );
        if (expectedAuthority === undefined)
          throw new Error('global-material-source-authority-unavailable');
        const release = writer.qualifyGlobalAction(requestId, qualifySource);
        try {
          const receipt = await writer.write(
            {
              purpose: 'global-material-parser-source',
              conversation,
              requestId,
              artifact: nativeSourceJson(artifact),
              expectedAuthority,
            },
            BACKGROUND_CONTEXT,
          );
          return {
            kind: 'global-material-parser-source-admission',
            scope: binding.scope,
            conversationId: receipt.conversationId,
            submissionId: receipt.submissionId,
            entryId: receipt.entryId,
          };
        } finally {
          release();
        }
      })();
      originalWrites.set(requestId, { kind: 'source', work });
      accepted.add(work);
      const clear = () => {
        originalWrites.delete(requestId);
        accepted.delete(work);
      };
      void work.then(clear, clear);
      return work;
    },
    captureLocalFailure(input) {
      owner.assertParserIntakeCurrent();
      const outcome = deepFreeze({
        ...input,
        version: 1 as const,
        kind: 'known-local-parser-failure' as const,
        requestId: `global-local-failure:${randomUUID()}`,
        budget: null,
      });
      validateCurrentLocalFailure(outcome);
      originals.add(outcome);
      return outcome;
    },
    readLocalFailures(sourcePath) {
      return Object.freeze(
        owner
          .readPublicationHistory(sourcePath)
          .flatMap((fact) => (fact.kind === 'failure' ? [fact.outcome] : [])),
      );
    },
    readPublicationHistory(sourcePath) {
      assertCurrent(intake.getStore()?.active === true);
      return deepFreeze(runtime.adapter.transactionSync((tx) => sourceFamily(tx, sourcePath)));
    },
    readLocalFailureReceipt(outcome, stage) {
      assertCurrent(intake.getStore()?.active === true);
      return runtime.adapter.transactionSync((tx) => localReceipt(tx, outcome, stage));
    },
    writeLocalFailure(capture, outcome, stage, assertSourceCurrent) {
      owner.assertParserIntakeCurrent();
      capture?.assertCurrent();
      assertSourceCurrent();
      assertNoUnknownEffectsFresh();
      const old = runtime.adapter.transactionSync((tx) => localReceipt(tx, outcome, stage));
      if (old) return Promise.resolve(old);
      if (stage === 'intent' && (!capture || !captures.has(capture) || !originals.has(outcome)))
        return Promise.reject(new Error('global-material-source-capture-unqualified'));
      const observed =
        stage === 'published'
          ? deepFreeze(localFailureProjection(roots.materialsRoot, outcome))
          : undefined;
      const qualify = () => {
        owner.assertParserIntakeCurrent();
        capture?.assertCurrent();
        assertSourceCurrent();
        assertLocalFailureProjection(roots.materialsRoot, outcome, stage, observed);
        assertNoUnknownEffectsFresh();
      };
      qualify();
      const requestId = localRequest(outcome, stage),
        pending = originalWrites.get(requestId);
      if (pending) {
        if (pending.kind !== 'local') throw new Error('global-material-action-purpose-conflict');
        return pending.work;
      }
      const work = (async (): Promise<NativeGlobalMaterialLocalReceipt> => {
        const admission = await runtime.adapter.transactionSyncQueued((tx) => {
          qualify();
          if (tx.getSync('SELECT 1 FROM submissions WHERE request_id=? LIMIT 1', requestId))
            throw new Error('global-material-local-outcome-unresolved');
          if (stage === 'published') {
            const receipt = localReceipt(tx, outcome, 'intent');
            if (!receipt) throw new Error('global-material-local-outcome-unqualified');
            return receipt;
          }
          assertNoUnknownEffects(tx);
          return undefined;
        });
        const artifact = {
          packet: {
            purpose: 'global-material-local-outcome',
            ownerBinding: binding,
            budget: null,
            localOutcome: outcome,
            localOutcomeStage: stage,
            ...(admission ? { localOutcomeAdmission: admission } : {}),
            ...(observed ? { localOutcomeObserved: observed } : {}),
          },
        };
        qualify();
        const conversation = await runtime.harness.createConversation(
          { ownership: { kind: 'ownerless' } },
          BACKGROUND_CONTEXT,
        );
        qualify();
        const expectedAuthority = await runtime.authority.issueTurnAuthorityQueued(
          {
            scope: 'conversation',
            scopeId: String(conversation.id),
            actor: ACTOR,
            projectPath: null,
            ownerScope: binding.scope,
            permissions: ['readonly'],
            role: 'global-material-local-outcome',
            revisions: { 'closure.global-material-local-outcome': nativeSourceHash(artifact) },
          },
          qualify,
        );
        if (!expectedAuthority)
          throw new Error('global-material-local-outcome-authority-unavailable');
        const release = writer.qualifyGlobalAction(requestId, qualify);
        try {
          await writer.write(
            {
              purpose: 'global-material-local-outcome',
              conversation,
              requestId,
              artifact: nativeSourceJson(artifact),
              expectedAuthority,
            },
            BACKGROUND_CONTEXT,
          );
          return runtime.adapter.transactionSyncQueued((tx) => {
            qualify();
            const receipt = localReceipt(tx, outcome, stage);
            if (!receipt) throw new Error('global-material-local-outcome-uncommitted');
            return receipt;
          });
        } finally {
          release();
        }
      })();
      originalWrites.set(requestId, { kind: 'local', work });
      accepted.add(work);
      const clear = () => {
        originalWrites.delete(requestId);
        accepted.delete(work);
      };
      void work.then(clear, clear);
      return work;
    },
    globalLLMSuffix(capture) {
      if (!captures.has(capture)) throw new Error('global-material-source-capture-unqualified');
      capture.assertCurrent();
      return { status: 'refused', reason: 'global-llm-plan-unqualified' };
    },
    attachResource(resource) {
      assertCurrent();
      resources.add(resource);
    },
    sealForMaintenance() {
      if (sealed) return;
      sealed = true; // Refuse new intake/read captures; admitted parser tokens remain valid until joined.
      derivedIndexShutdown.abort(new Error('global-material-owner-sealed'));
      if (parserRegistration) {
        try {
          parserRegistration.sealIntake();
          parserRegistration.stopWaiting();
        } catch (error) {
          sealErrors.push(error);
        }
      }
      for (const resource of resources) {
        try {
          holds.push(resource.seal());
        } catch (error) {
          sealErrors.push(error);
        }
      }
    },
    rebindSameLibraryForMaintenance(event, newMaterialsRoot) {
      if (sealed || closing !== undefined || rebinding !== undefined || owners.get(key) !== owner)
        return Promise.reject(new Error('global-material-maintenance-in-progress'));
      const work = (async () => {
        requireCurrentMainFrame(event);
        const sender = event.sender,
          frame = event.senderFrame;
        const next = deepFreeze(
          nativeGlobalMaterialBindingSchema.parse({
            ...binding,
            canonicalMaterialsRoot: canonicalDirectory(newMaterialsRoot),
            scope: { ...binding.scope, rootBindingRevision: binding.scope.rootBindingRevision + 1 },
          }),
        );
        if (!same(physicalWitness(newMaterialsRoot, true), binding.rootWitness))
          throw new Error('global-material-replacement-root-refused');
        owner.sealForMaintenance();
        const errors = await drainForMaintenance();
        if (errors.length)
          throw new AggregateError(errors, 'global-material-maintenance-drain-failed');
        const qualify = () => {
          requireCurrentMainFrame(event);
          if (event.sender !== sender || event.senderFrame !== frame)
            throw new Error('native IPC: untrusted-frame');
          physicalBinding(next, { ...roots, materialsRoot: next.canonicalMaterialsRoot });
          const pending = readRaw(roots, pendingCounts);
          if (
            pending.attempts ||
            pending.occurrences ||
            pending.unfinishedTasks ||
            pending.parserJobs
          )
            throw new Error('global-material-reconciliation-required');
        };
        qualify();
        const purpose = 'global-material-root-rebind' as const;
        const artifact = {
          packet: { purpose, ownerBinding: binding, nextBinding: next, budget: null },
        };
        const requestId = `global-root-rebind:${nativeSourceHash(artifact)}`;
        const conversation = await runtime.harness.createConversation(
          { ownership: { kind: 'ownerless' } },
          BACKGROUND_CONTEXT,
        );
        qualify();
        const expectedAuthority = await runtime.authority.issueTurnAuthorityQueued(
          {
            scope: 'conversation',
            scopeId: String(conversation.id),
            actor: ACTOR,
            projectPath: null,
            ownerScope: binding.scope,
            role: purpose,
            permissions: ['readonly'],
            revisions: { 'closure.global-material-root-rebind': nativeSourceHash(artifact) },
          },
          qualify,
        );
        if (expectedAuthority === undefined)
          throw new Error('global-material-rebind-authority-unavailable');
        const release = writer.qualifyGlobalAction(requestId, qualify);
        try {
          await writer.write(
            {
              purpose,
              conversation,
              requestId,
              artifact: nativeSourceJson(artifact),
              expectedAuthority,
            },
            BACKGROUND_CONTEXT,
          );
        } finally {
          release();
        }
        return next;
      })();
      rebinding = work;
      // Close may be requested concurrently. It joins this commit promise; the
      // relocation promise itself never waits for close, avoiding a join cycle.
      return work.then(
        async (next) => {
          await owner.closeForMaintenance();
          return next;
        },
        (error) => {
          // A pre-seal refusal admitted no maintenance. Release only this request's
          // busy slot; after seal, failed/unknown work stays closed for recovery.
          if (!sealed && closing === undefined && rebinding === work) rebinding = undefined;
          throw error;
        },
      );
    },
    durableUnknownReceipts() {
      journalBinding(binding, roots);
      return readRaw(roots, pendingCounts);
    },
    closeForMaintenance() {
      if (closing !== undefined) return closing;
      owner.sealForMaintenance();
      closing = (async () => {
        const errors: unknown[] = [];
        let receipt: GlobalMaterialCloseReceipt | undefined;
        let runtimeClosed = false;
        let observerClosed = false;
        try {
          // The rebind caller owns its refusal. Closing joins it and preserves
          // its durable outcome even when that request could not be admitted.
          if (rebinding !== undefined) await Promise.allSettled([rebinding]);
          errors.push(...(await drainForMaintenance()));
          // A failed parser/resource join may still own physical work or final
          // native saves. Keep the runtime, observer and registration together.
          if (errors.length)
            throw new AggregateError(errors, 'global-material-maintenance-drain-failed');
          // Close joins native commits; a missing journal is never zero receipts.
          let retained:
            | { attempts: { attempt_id: string }[]; occurrences: { occurrence_key: string }[] }
            | undefined;
          try {
            retained = await runtime.adapter.transactionSyncQueued((tx) => ({
              attempts: tx.allSync<{ attempt_id: string }>(
                "SELECT attempt_id FROM closure_pi_attempts WHERE status IN ('admitted','dispatching','unknown')",
              ),
              occurrences: tx.allSync<{ occurrence_key: string }>(
                "SELECT occurrence_key FROM closure_pi_occurrences WHERE status IN ('prepared','dispatching','unknown')",
              ),
            }));
          } catch (error) {
            errors.push(error);
          }
          // Accepted work and retained receipts have drained. Release the owner's
          // readonly observer before native close/checkpoint and post-close physical
          // verification; no accepted caller may reopen it after invalidation.
          try {
            closeBindingReader();
            observerClosed = true;
          } catch (error) {
            errors.push(error);
          }
          try {
            await runtime.close(errors);
            runtimeClosed = true;
          } catch (error) {
            errors.push(error);
          }
          try {
            journalBinding(binding, roots);
            readRaw(roots, (db) => {
              for (const item of retained?.attempts ?? [])
                if (
                  !db
                    .prepare('SELECT 1 FROM closure_pi_attempts WHERE attempt_id=?')
                    .get(item.attempt_id)
                )
                  throw new Error('global-material-durable-receipts-lost');
              for (const item of retained?.occurrences ?? [])
                if (
                  !db
                    .prepare('SELECT 1 FROM closure_pi_occurrences WHERE occurrence_key=?')
                    .get(item.occurrence_key)
                )
                  throw new Error('global-material-durable-receipts-lost');
            });
            receipt = {
              dbPath: file,
              ownerId: owner.ownerId,
              durableUnknownReceipts: readRaw(roots, pendingCounts),
              resourcesJoined: holds.length,
            };
          } catch (error) {
            errors.push(error);
          }
        } finally {
          // No cache/resource release while either native owner or observer may
          // still be open. Cleanup errors remain in the final refusal aggregate.
          if (runtimeClosed && observerClosed && bindingReader === undefined) {
            const beforeReleaseErrors = errors.length;
            for (const resource of resources) {
              try {
                resource.closed?.();
              } catch (error) {
                errors.push(error);
              }
            }
            if (errors.length === beforeReleaseErrors) {
              try {
                parserRegistration?.();
              } catch (error) {
                errors.push(error);
              }
              if (errors.length === beforeReleaseErrors && owners.get(key) === owner)
                owners.delete(key);
            }
          }
        }
        if (errors.length || receipt === undefined)
          throw new AggregateError(errors, 'global-material-close-failed-receipts-retained');
        return receipt;
      })();
      return closing;
    },
  };
  // Derived lookup indexes only, after the opened native runtime and exact
  // physical/binding preflight. No table, history rewrite or admission truth.
  physicalBinding(binding, roots);
  runtime.adapter.transactionSync((tx) => {
    const actual = tx.getSync<BindingRow>(
      'SELECT * FROM closure_pi_native_owner_binding WHERE singleton=1',
    );
    if (!actual || !same(rowBinding(actual), binding))
      throw new Error('global-material-binding-mismatch');
    tx.runSync(`CREATE INDEX IF NOT EXISTS closure_pi_global_parser_family ON entries
      (json_extract(record,'$.kind'),json_extract(record,'$.data.packet.original.sourcePath'),id)
      WHERE json_extract(record,'$.kind')='closure.global-material-parser-source'`);
    tx.runSync(`CREATE INDEX IF NOT EXISTS closure_pi_global_local_family ON entries
      (json_extract(record,'$.kind'),json_extract(record,'$.data.packet.localOutcome.sourcePath'),json_extract(record,'$.data.packet.localOutcomeStage'),id)
      WHERE json_extract(record,'$.kind')='closure.global-material-local-outcome'`);
    tx.runSync(`CREATE INDEX IF NOT EXISTS closure_pi_global_local_receipt ON entries
      (json_extract(record,'$.kind'),json_extract(record,'$.data.packet.localOutcome.requestId'),json_extract(record,'$.data.packet.localOutcomeStage'))
      WHERE json_extract(record,'$.kind')='closure.global-material-local-outcome'`);
    tx.runSync(`CREATE INDEX IF NOT EXISTS closure_pi_global_parser_completion ON entries
      (json_extract(record,'$.kind'),json_extract(record,'$.data.packet.completion.originalRequestId'))
      WHERE json_extract(record,'$.kind')='closure.global-material-publication-complete'`);
  });
  owners.set(key, owner);
  return owner;
}
function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}
/** App shutdown joins only opens already started; it never opens or creates a store. */
export function closeAllGlobalMaterialOwners(): Promise<void> {
  if (shutdown !== undefined) return shutdown;
  for (const owner of owners.values()) owner.sealForMaintenance();
  // Publish the shutdown latch before awaiting already-started opens. No new
  // namespace open can appear behind the close snapshot.
  shutdown = Promise.resolve().then(async () => {
    const errors: unknown[] = [];
    for (const result of await Promise.allSettled([...pendingOpens.values()]))
      if (result.status === 'rejected') errors.push(result.reason);
    for (const owner of owners.values()) owner.sealForMaintenance();
    for (const result of await Promise.allSettled(
      [...owners.values()].map((owner) => owner.closeForMaintenance()),
    ))
      if (result.status === 'rejected') errors.push(result.reason);
    if (errors.length) throw new AggregateError(errors, 'global-material-shutdown-failed');
  });
  return shutdown;
}
