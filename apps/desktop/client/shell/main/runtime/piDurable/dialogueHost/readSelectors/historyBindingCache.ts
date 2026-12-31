import { createHash } from 'node:crypto';
import type { PiNativeOperationRef } from '@closure/shared-contracts';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import {
  NATIVE_TOOL_PRODUCER_REVISION,
  parseNativeToolProducer,
  type NativeToolProducer,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeProducerConstants';
import { OPERATION_REVISION } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { nativeSourceHash } from '../../nativeOperationTool';
import type { ExactOperationBinding } from './operationBindingSelectors';

const sha256Text = (text: string): string =>
  createHash('sha256').update(text, 'utf8').digest('hex');

function deepFreezeValue<T>(value: T, seen = new WeakSet<object>()): T {
  if (value === null || typeof value !== 'object') return value;
  if (ArrayBuffer.isView(value)) return value;
  const obj = value as unknown as object;
  if (seen.has(obj) || Object.isFrozen(obj)) return value;
  seen.add(obj);
  if (Array.isArray(value)) {
    for (const item of value) deepFreezeValue(item, seen);
  } else if (!(value instanceof Set) && !(value instanceof Map)) {
    for (const key of Object.keys(obj)) {
      deepFreezeValue((obj as Record<string, unknown>)[key], seen);
    }
  }
  return Object.freeze(value);
}

interface HistoryNodeWitness {
  readonly sessionId: string;
  readonly originalRequestId: string;
  readonly conversationId: string;
  readonly mapKind: string;
  readonly bindingLen: number;
  readonly bindingSha256: string;
  readonly authorityActor: string;
  readonly authorityProjectPath: string;
  readonly authorityRevisionsLen: number;
  readonly authorityRevisionsSha256: string;
  readonly authorityPermissionsJson: string;
  readonly submissionStatus: string | null;
  readonly submissionLen: number;
  readonly submissionSha256: string;
  readonly sourceUpdateEntryId?: number;
  readonly sourceUpdateEntryLen?: number;
  readonly sourceUpdateEntrySha256?: string;
}

interface HistoryBindingCacheEntry {
  readonly projectPath: string;
  readonly actor: string;
  readonly witnesses: readonly HistoryNodeWitness[];
  readonly binding: ExactOperationBinding;
  readonly lineageHash: string;
  readonly lineageRefHashes: ReadonlySet<string>;
}

const HISTORY_BINDING_CACHE_MAX = 256;
const historyBindingCache = new Map<string, HistoryBindingCacheEntry>();
const verifiedAtStampByDb = new WeakMap<
  object,
  { stamp: string; verifiedEntries: Map<string, HistoryBindingCacheEntry> }
>();
const committedStampByDb = new WeakMap<object, string>();
const pendingCommittedStampProbe = new WeakSet<object>();

interface ReadonlySqliteStamp {
  readonly db: object;
  readonly stamp: string;
}

const STAMP_QUERY_SQL =
  'SELECT total_changes() AS tc, (SELECT data_version FROM pragma_data_version) AS dv, (SELECT schema_version FROM pragma_schema_version) AS sv, (SELECT query_only FROM pragma_query_only) AS qo';

interface RawSqliteHandle {
  inTransaction?: unknown;
  readonly?: unknown;
  open?: unknown;
  prepare?: (sql: string) => { get: () => unknown };
}

function scheduleCommittedStampObservation(rawDb: RawSqliteHandle): void {
  if (typeof rawDb.prepare !== 'function' || pendingCommittedStampProbe.has(rawDb)) return;
  pendingCommittedStampProbe.add(rawDb);
  queueMicrotask(() => {
    pendingCommittedStampProbe.delete(rawDb);
    if (rawDb.open !== true || rawDb.inTransaction === true) return;
    try {
      const row = rawDb.prepare!(STAMP_QUERY_SQL).get() as
        | { tc?: unknown; dv?: unknown; sv?: unknown }
        | undefined;
      if (
        row &&
        typeof row.tc === 'number' &&
        typeof row.dv === 'number' &&
        typeof row.sv === 'number'
      ) {
        committedStampByDb.set(rawDb, `${row.tc}:${row.dv}:${row.sv}`);
      }
    } catch (err) {
      void err;
    }
  });
}

export function readSqliteMutationStamp(
  tx: BetterSqliteTransactionContext,
): ReadonlySqliteStamp | null {
  try {
    // Combine per-connection total_changes() (catches every local INSERT/UPDATE/DELETE),
    // pragma_data_version (catches external/other-connection commits), and pragma_schema_version
    // (catches DDL) keyed by the concrete rawDb handle. For writable connections inside an open
    // transaction, only emit a stamp when it still matches the last observed committed stamp
    // (proving zero writes in the current tx so a later ROLLBACK can never poison the cache).
    const rawDb = (tx as { db?: unknown }).db;
    if (rawDb === null || typeof rawDb !== 'object') return null;
    const dbMeta = rawDb as RawSqliteHandle;
    const isReadonlyDb = dbMeta.readonly === true;
    const row = tx.getSync<{ tc?: unknown; dv?: unknown; sv?: unknown; qo?: unknown }>(
      STAMP_QUERY_SQL,
    );
    if (
      !row ||
      typeof row.tc !== 'number' ||
      typeof row.dv !== 'number' ||
      typeof row.sv !== 'number'
    ) {
      return null;
    }
    const stamp = `${row.tc}:${row.dv}:${row.sv}`;
    if (row.qo === 1 || isReadonlyDb) {
      return { db: rawDb, stamp };
    }
    if (dbMeta.inTransaction !== true) {
      committedStampByDb.set(rawDb, stamp);
      return { db: rawDb, stamp };
    }
    if (committedStampByDb.get(rawDb) === stamp) {
      return { db: rawDb, stamp };
    }
    scheduleCommittedStampObservation(dbMeta);
  } catch (err) {
    void err;
  }
  return null;
}

function getVerifiedEntriesForStamp(
  dbStamp: ReadonlySqliteStamp,
): Map<string, HistoryBindingCacheEntry> {
  const existing = verifiedAtStampByDb.get(dbStamp.db);
  if (existing && existing.stamp === dbStamp.stamp) return existing.verifiedEntries;
  const fresh = new Map<string, HistoryBindingCacheEntry>();
  verifiedAtStampByDb.set(dbStamp.db, { stamp: dbStamp.stamp, verifiedEntries: fresh });
  return fresh;
}

function captureNodeWitnessInTx(
  tx: BetterSqliteTransactionContext,
  projectPath: string,
  ref: PiNativeOperationRef,
  fallbackIsSourceUpdate: boolean,
): HistoryNodeWitness | null {
  const mappings = tx.allSync<{ conversation_id: string; map_kind: string }>(
    "SELECT conversation_id,map_kind FROM closure_pi_session_map WHERE project_path = ? AND map_kind IN ('session','child','oneshot','card') AND business_id = ?",
    projectPath,
    ref.sessionId,
  );
  if (mappings.length !== 1) return null;
  const { conversation_id: conversationId, map_kind: mapKind } = mappings[0];
  const bRow = tx.getSync<{ binding_json: string }>(
    'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id = ? AND request_id = ?',
    conversationId,
    ref.originalRequestId,
  );
  if (typeof bRow?.binding_json !== 'string') return null;
  // Inspect this lineage node's own binding snapshot rootKind (all indices i=0..n-1):
  // refuse to cache any lineage containing manual-chapter / research-card, and
  // capture source-update submissions+entries witness at ANY ancestor depth.
  let nodeRootKind: unknown;
  try {
    const parsedBinding = JSON.parse(bRow.binding_json) as {
      authority?: { revisions?: Record<string, unknown> };
    };
    const rawOperation = parsedBinding?.authority?.revisions?.[OPERATION_REVISION];
    if (typeof rawOperation !== 'string') return null;
    const parsedOperation = JSON.parse(rawOperation) as { rootKind?: unknown };
    nodeRootKind = parsedOperation?.rootKind;
  } catch {
    return null;
  }
  if (nodeRootKind === 'manual-chapter' || nodeRootKind === 'research-card') return null;
  const isSourceUpdate = nodeRootKind === 'source-update' || fallbackIsSourceUpdate;
  const aRow = tx.getSync<{
    actor: string;
    project_path: string;
    revisions_json: string;
    permissions_json: string;
  }>(
    "SELECT actor,project_path,revisions_json,permissions_json FROM closure_pi_authority WHERE scope = 'conversation' AND scope_id = ?",
    conversationId,
  );
  const subRow = tx.getSync<{ record: string; status: string }>(
    'SELECT record, status FROM submissions WHERE conversation_id = ? AND request_id = ?',
    Number(conversationId),
    ref.originalRequestId,
  );
  if (typeof subRow?.record !== 'string') return null;
  let sourceUpdateEntryId: number | undefined;
  let sourceUpdateEntryLen: number | undefined;
  let sourceUpdateEntrySha256: string | undefined;
  if (isSourceUpdate) {
    try {
      const sub = JSON.parse(subRow.record) as { entry?: unknown };
      if (typeof sub?.entry !== 'number' || !Number.isSafeInteger(sub.entry) || sub.entry < 1) {
        return null;
      }
      const eRow = tx.getSync<{ record: string }>(
        'SELECT record FROM entries WHERE id = ?',
        sub.entry,
      );
      if (typeof eRow?.record !== 'string') return null;
      sourceUpdateEntryId = sub.entry;
      sourceUpdateEntryLen = eRow.record.length;
      sourceUpdateEntrySha256 = sha256Text(eRow.record);
    } catch {
      return null;
    }
  } else if (!aRow) {
    return null;
  }
  return {
    sessionId: ref.sessionId,
    originalRequestId: ref.originalRequestId,
    conversationId,
    mapKind,
    bindingLen: bRow.binding_json.length,
    bindingSha256: sha256Text(bRow.binding_json),
    authorityActor: aRow?.actor ?? '',
    authorityProjectPath: aRow?.project_path ?? '',
    authorityRevisionsLen: aRow ? aRow.revisions_json.length : -1,
    authorityRevisionsSha256: aRow ? sha256Text(aRow.revisions_json) : '',
    authorityPermissionsJson: aRow?.permissions_json ?? '',
    submissionStatus: subRow.status ?? null,
    submissionLen: subRow.record.length,
    submissionSha256: sha256Text(subRow.record),
    ...(sourceUpdateEntryId !== undefined
      ? { sourceUpdateEntryId, sourceUpdateEntryLen, sourceUpdateEntrySha256 }
      : {}),
  };
}

function verifyNodeWitnessInTx(
  tx: BetterSqliteTransactionContext,
  projectPath: string,
  w: HistoryNodeWitness,
): boolean {
  const mappings = tx.allSync<{ conversation_id: string; map_kind: string }>(
    "SELECT conversation_id,map_kind FROM closure_pi_session_map WHERE project_path = ? AND map_kind IN ('session','child','oneshot','card') AND business_id = ?",
    projectPath,
    w.sessionId,
  );
  if (
    mappings.length !== 1 ||
    mappings[0].conversation_id !== w.conversationId ||
    mappings[0].map_kind !== w.mapKind
  ) {
    return false;
  }
  const bRow = tx.getSync<{ binding_json: string }>(
    'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id = ? AND request_id = ?',
    w.conversationId,
    w.originalRequestId,
  );
  if (
    typeof bRow?.binding_json !== 'string' ||
    bRow.binding_json.length !== w.bindingLen ||
    sha256Text(bRow.binding_json) !== w.bindingSha256
  ) {
    return false;
  }
  if (w.sourceUpdateEntryId !== undefined) {
    const subRow = tx.getSync<{ record: string; status: string }>(
      'SELECT record, status FROM submissions WHERE conversation_id = ? AND request_id = ?',
      Number(w.conversationId),
      w.originalRequestId,
    );
    if (
      typeof subRow?.record !== 'string' ||
      subRow.status !== w.submissionStatus ||
      subRow.record.length !== w.submissionLen ||
      sha256Text(subRow.record) !== w.submissionSha256
    ) {
      return false;
    }
    const eRow = tx.getSync<{ record: string }>(
      'SELECT record FROM entries WHERE id = ?',
      w.sourceUpdateEntryId,
    );
    if (
      typeof eRow?.record !== 'string' ||
      eRow.record.length !== w.sourceUpdateEntryLen ||
      sha256Text(eRow.record) !== w.sourceUpdateEntrySha256
    ) {
      return false;
    }
    return true;
  }
  const aRow = tx.getSync<{
    actor: string;
    project_path: string;
    revisions_json: string;
    permissions_json: string;
  }>(
    "SELECT actor,project_path,revisions_json,permissions_json FROM closure_pi_authority WHERE scope = 'conversation' AND scope_id = ?",
    w.conversationId,
  );
  if (
    !aRow ||
    aRow.actor !== w.authorityActor ||
    aRow.project_path !== w.authorityProjectPath ||
    aRow.permissions_json !== w.authorityPermissionsJson ||
    aRow.revisions_json.length !== w.authorityRevisionsLen ||
    sha256Text(aRow.revisions_json) !== w.authorityRevisionsSha256
  ) {
    return false;
  }
  const subRow = tx.getSync<{ record: string; status: string }>(
    'SELECT record, status FROM submissions WHERE conversation_id = ? AND request_id = ?',
    Number(w.conversationId),
    w.originalRequestId,
  );
  return (
    typeof subRow?.record === 'string' &&
    subRow.status === w.submissionStatus &&
    subRow.record.length === w.submissionLen &&
    sha256Text(subRow.record) === w.submissionSha256
  );
}

export interface VerifiedHistoryOperationBinding {
  readonly binding: ExactOperationBinding;
  readonly lineageHash: string;
  readonly lineageRefHashes: ReadonlySet<string>;
}

/**
 * Live-SQLite-hash-verified Fail-Closed cache for `exactOperationBindingInTx(..., 'history')`.
 * Re-queries and hash-checks every constituent SQLite row across the entire lineage on every hit.
 */
export function readCachedHistoryOperationBinding(
  tx: BetterSqliteTransactionContext,
  projectPath: string,
  actor: string,
  ref: PiNativeOperationRef,
  compute: () => ExactOperationBinding,
  dbStamp?: ReadonlySqliteStamp | null,
): VerifiedHistoryOperationBinding {
  // Never serve or populate cache for mismatched/forged projectPath or empty ref fields.
  if (ref.projectPath !== projectPath || !ref.sessionId || !ref.originalRequestId) {
    const binding = compute();
    const lineageHash = nativeSourceHash(binding.lineage);
    const lineageRefHashes = new Set(binding.lineage.map((item) => nativeSourceHash(item)));
    return { binding, lineageHash, lineageRefHashes };
  }
  const key = `${projectPath}\0${actor}\0${ref.projectPath}\0${ref.sessionId}\0${ref.originalRequestId}`;
  const cached = historyBindingCache.get(key);
  const stampEntries = dbStamp ? getVerifiedEntriesForStamp(dbStamp) : undefined;
  if (cached !== undefined && cached.projectPath === projectPath && cached.actor === actor) {
    if (stampEntries?.get(key) === cached) {
      historyBindingCache.delete(key);
      historyBindingCache.set(key, cached);
      return {
        binding: cached.binding,
        lineageHash: cached.lineageHash,
        lineageRefHashes: cached.lineageRefHashes,
      };
    }
    if (cached.witnesses.every((w) => verifyNodeWitnessInTx(tx, projectPath, w))) {
      stampEntries?.set(key, cached);
      historyBindingCache.delete(key);
      historyBindingCache.set(key, cached);
      return {
        binding: cached.binding,
        lineageHash: cached.lineageHash,
        lineageRefHashes: cached.lineageRefHashes,
      };
    }
  }
  if (cached !== undefined) {
    historyBindingCache.delete(key);
    stampEntries?.delete(key);
  }

  const rawDb = (tx as { db?: { inTransaction?: boolean; readonly?: boolean } }).db;
  const isUncommittedWritableTx =
    rawDb?.inTransaction === true && rawDb.readonly !== true && !dbStamp;

  const binding = deepFreezeValue(compute());
  const lineageHash = nativeSourceHash(binding.lineage);
  const lineageRefHashes = new Set(binding.lineage.map((item) => nativeSourceHash(item)));
  if (!isUncommittedWritableTx && binding.snapshot.rootKind !== 'manual-chapter') {
    const witnesses: HistoryNodeWitness[] = [];
    let allCaptured = binding.lineage.length > 0;
    for (let i = 0; i < binding.lineage.length; i += 1) {
      const nodeRef = binding.lineage[i]!;
      const fallbackIsSourceUpdate = i === 0 && binding.snapshot.rootKind === 'source-update';
      const w = captureNodeWitnessInTx(tx, projectPath, nodeRef, fallbackIsSourceUpdate);
      if (w === null) {
        allCaptured = false;
        break;
      }
      witnesses.push(w);
    }
    if (allCaptured) {
      if (historyBindingCache.size >= HISTORY_BINDING_CACHE_MAX) {
        const oldest = historyBindingCache.keys().next().value;
        if (oldest !== undefined) historyBindingCache.delete(oldest);
      }
      const entry: HistoryBindingCacheEntry = {
        projectPath,
        actor,
        witnesses,
        binding,
        lineageHash,
        lineageRefHashes,
      };
      historyBindingCache.set(key, entry);
      stampEntries?.set(key, entry);
    }
  }
  return { binding, lineageHash, lineageRefHashes };
}

interface ParsedOccurrenceProducerEntry {
  readonly authority: {
    readonly actor?: string;
    readonly projectPath?: string;
    readonly revisions?: Record<string, string>;
  };
  readonly producer: NativeToolProducer;
  readonly producerOperationHash: string;
  readonly producerLineageHash: string;
  readonly producerLineageRefHashes: ReadonlySet<string>;
}

const OCCURRENCE_PRODUCER_CACHE_MAX = 512;
const occurrenceProducerCache = new Map<string, ParsedOccurrenceProducerEntry>();

export function parseCachedOccurrenceProducer(
  authorityJson: string | null,
): ParsedOccurrenceProducerEntry {
  const raw = authorityJson ?? '';
  const key = `${raw.length}:${sha256Text(raw)}`;
  const cached = occurrenceProducerCache.get(key);
  if (cached !== undefined) {
    occurrenceProducerCache.delete(key);
    occurrenceProducerCache.set(key, cached);
    return cached;
  }
  const authority = JSON.parse(raw) as {
    actor?: string;
    projectPath?: string;
    revisions?: Record<string, string>;
  };
  const producer = parseNativeToolProducer(authority.revisions?.[NATIVE_TOOL_PRODUCER_REVISION]);
  const entry: ParsedOccurrenceProducerEntry = deepFreezeValue({
    authority,
    producer,
    producerOperationHash: nativeSourceHash(producer.operation),
    producerLineageHash: nativeSourceHash(producer.lineage),
    producerLineageRefHashes: new Set(producer.lineage.map((ref) => nativeSourceHash(ref))),
  });
  if (occurrenceProducerCache.size >= OCCURRENCE_PRODUCER_CACHE_MAX) {
    const oldest = occurrenceProducerCache.keys().next().value;
    if (oldest !== undefined) occurrenceProducerCache.delete(oldest);
  }
  occurrenceProducerCache.set(key, entry);
  return entry;
}
