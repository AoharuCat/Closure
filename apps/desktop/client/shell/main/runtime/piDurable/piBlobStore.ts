import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { foldPathForDenyOrKey, type PiNativeToolSpec } from '@closure/shared-contracts';
import { compactExternalAuthoritySnapshot } from './externalAuthoritySnapshot';
import { isPlainObject } from '@closure/shell-core/core/piDurableLeafErrors';
import type { BetterSqliteAdapter, BetterSqliteTransactionContext } from './sqliteAdapter';

/**
 * Append-only immutable content-addressed blob table in `pi-durable.sqlite` (v19).
 * Deduplicates large repeated payloads (primarily `PiNativeToolSpec` JSON schemas across
 * 38 roles in `closure.operation` and `toolManifest` in `closure.turn-controls`) so per-turn
 * storage drops from ~4 MB/turn to ~15 KB/turn without mutating historical `binding_json`.
 */
export const CLOSURE_PI_BLOBS_DDL = `CREATE TABLE IF NOT EXISTS closure_pi_blobs (
  sha256 TEXT PRIMARY KEY,
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
  created_at INTEGER NOT NULL
) STRICT`;

let readonlyDbOpener: ((dbPath: string) => Database.Database) | undefined;

/** Registered lazily by `BetterSqliteAdapter.open` so `piBlobStore.ts` never statically imports `db/index.ts`. */
export function setPiBlobReadonlyDbOpener(opener: (dbPath: string) => Database.Database): void {
  readonlyDbOpener = opener;
}

const SHA256_RE = /^[a-f0-9]{64}$/;
const MAX_PAYLOAD_LRU_ENTRIES = 2048;
const MAX_TOOL_SPEC_LRU_ENTRIES = 2048;

export interface PiBlobEntry {
  readonly sha256: string;
  readonly payloadJson: string;
}

export interface PiBlobResolveOptions {
  readonly projectPath?: string;
  readonly resolveBlob?: (sha256: string) => string | undefined;
}

export interface CompactHistoricalAttemptsOptions {
  readonly maxRows?: number;
  readonly maxDurationMs?: number;
  readonly minOutcomeBytes?: number;
  readonly runIncrementalVacuumPages?: number;
}

export interface CompactHistoricalAttemptsResult {
  readonly scanned: number;
  readonly compacted: number;
  readonly bytesSaved: number;
  readonly hasMore: boolean;
}

const payloadLru = new Map<string, string>();
const toolSpecLru = new Map<string, PiNativeToolSpec>();

interface RegisteredAdapterEntry {
  readonly adapter: BetterSqliteAdapter;
  readonly projectKey?: string;
}

const activeAdapters = new Map<BetterSqliteAdapter, RegisteredAdapterEntry>();
const pendingBlobsByAdapter = new WeakMap<BetterSqliteAdapter, Map<string, string>>();

/**
 * Stages CAS blobs in memory for the given adapter (immediately populating the LRU cache)
 * so the very next `writeAuthorityRow` transaction flushes them atomically into `closure_pi_blobs`
 * without introducing an extra queued SQLite transaction.
 */
export function stagePendingPiBlobs(
  adapter: BetterSqliteAdapter,
  entries: readonly PiBlobEntry[],
): void {
  if (entries.length === 0) return;
  let pending = pendingBlobsByAdapter.get(adapter);
  if (pending === undefined) {
    pending = new Map<string, string>();
    pendingBlobsByAdapter.set(adapter, pending);
  }
  for (const entry of entries) {
    pending.set(entry.sha256, entry.payloadJson);
    lruSet(payloadLru, entry.sha256, entry.payloadJson, MAX_PAYLOAD_LRU_ENTRIES);
  }
}

/** Atomically writes any staged CAS blobs for `adapter` inside an active SQLite transaction. */
export function flushPendingPiBlobsInTx(
  tx: BetterSqliteTransactionContext,
  adapter: BetterSqliteAdapter,
  nowMs = Date.now(),
): readonly string[] {
  const pending = pendingBlobsByAdapter.get(adapter);
  if (pending === undefined || pending.size === 0) return [];
  const entries: PiBlobEntry[] = [];
  const flushedKeys: string[] = [];
  for (const [sha256, payloadJson] of pending.entries()) {
    entries.push({ sha256, payloadJson });
    flushedKeys.push(sha256);
  }
  putPiBlobsInTx(tx, entries, nowMs);
  return flushedKeys;
}

/** Clears staged CAS blobs after the enclosing SQLite transaction has durably committed. */
export function commitPendingPiBlobs(
  adapter: BetterSqliteAdapter,
  flushedKeys: readonly string[],
): void {
  if (flushedKeys.length === 0) return;
  const pending = pendingBlobsByAdapter.get(adapter);
  if (pending === undefined) return;
  for (const key of flushedKeys) pending.delete(key);
}

function lruGet<V>(cache: Map<string, V>, key: string): V | undefined {
  const value = cache.get(key);
  if (value === undefined) return undefined;
  cache.delete(key);
  cache.set(key, value);
  return value;
}

function lruSet<V>(cache: Map<string, V>, key: string, value: V, maxSize: number): void {
  if (cache.has(key)) cache.delete(key);
  else if (cache.size >= maxSize) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, value);
}

/** Clears process-local CAS LRU caches (used by cold-reopen tests to force SQLite reads). */
export function clearPiBlobMemoryCache(): void {
  payloadLru.clear();
  toolSpecLru.clear();
}

export function registerPiBlobAdapter(adapter: BetterSqliteAdapter, projectPath?: string): void {
  const projectKey = projectPath ? foldPathForDenyOrKey(path.resolve(projectPath)) : undefined;
  const existing = activeAdapters.get(adapter);
  if (existing !== undefined && existing.projectKey !== undefined && projectKey === undefined)
    return;
  activeAdapters.set(adapter, { adapter, ...(projectKey === undefined ? {} : { projectKey }) });
}

export function unregisterPiBlobAdapter(adapter: BetterSqliteAdapter): void {
  activeAdapters.delete(adapter);
}

export function isValidBlobSha256(value: unknown): value is string {
  return typeof value === 'string' && SHA256_RE.test(value);
}

/** Deterministic canonical JSON serialization (sorted keys, omits undefined object properties). */
export function canonicalJsonString(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? 'null' : canonicalJsonString(item))).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJsonString(entry)}`).join(',')}}`;
}

export function computeBlobSha256(payloadJson: string): string {
  return createHash('sha256').update(payloadJson, 'utf8').digest('hex');
}

/**
 * Encodes a `PiNativeToolSpec` as a deterministic CAS entry while preserving original
 * property insertion order so downstream `JSON.stringify(candidate) === JSON.stringify(spec)`
 * witness comparisons remain byte-for-byte identical after hydration.
 */
export function encodeToolSpecBlob(spec: PiNativeToolSpec): PiBlobEntry {
  const payloadJson = JSON.stringify(spec);
  return { sha256: computeBlobSha256(payloadJson), payloadJson };
}

/** Inserts content-addressed blobs idempotently inside an active SQLite transaction. */
export function putPiBlobsInTx(
  tx: BetterSqliteTransactionContext,
  entries: readonly PiBlobEntry[],
  nowMs = Date.now(),
): void {
  if (entries.length === 0) return;
  const seen = new Set<string>();
  for (const entry of entries) {
    if (seen.has(entry.sha256)) continue;
    seen.add(entry.sha256);
    tx.runSync(
      'INSERT OR IGNORE INTO closure_pi_blobs (sha256, payload_json, created_at) VALUES (?, ?, ?)',
      entry.sha256,
      entry.payloadJson,
      nowMs,
    );
    lruSet(payloadLru, entry.sha256, entry.payloadJson, MAX_PAYLOAD_LRU_ENTRIES);
  }
}

/** Inserts content-addressed blobs idempotently via a queued adapter transaction. */
export async function putPiBlobsQueued(
  adapter: BetterSqliteAdapter,
  entries: readonly PiBlobEntry[],
  nowMs = Date.now(),
): Promise<void> {
  if (entries.length === 0) return;
  await adapter.transactionSyncQueued((tx) => putPiBlobsInTx(tx, entries, nowMs));
}

function readBlobFromAdapter(adapter: BetterSqliteAdapter, sha256: string): string | undefined {
  const payload = adapter.getBlobPayloadSync(sha256);
  if (typeof payload !== 'string') return undefined;
  if (computeBlobSha256(payload) !== sha256) return undefined;
  return payload;
}

function readBlobFromProjectDiskReadonly(projectPath: string, sha256: string): string | undefined {
  if (readonlyDbOpener === undefined) return undefined;
  const dbPath = path.join(projectPath, '.closure', 'runtime', 'pi-durable.sqlite');
  if (!existsSync(dbPath)) return undefined;
  let db: Database.Database | undefined;
  try {
    db = readonlyDbOpener(dbPath);
    const row = db
      .prepare('SELECT payload_json FROM closure_pi_blobs WHERE sha256 = ?')
      .get(sha256) as { payload_json?: unknown } | undefined;
    if (typeof row?.payload_json !== 'string') return undefined;
    if (computeBlobSha256(row.payload_json) !== sha256) return undefined;
    return row.payload_json;
  } catch {
    return undefined;
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close failure on readonly fallback
    }
  }
}

/**
 * Resolves an immutable CAS blob by sha256:
 * 1. Explicit resolver (if provided),
 * 2. Process-wide in-memory LRU cache,
 * 3. Active registered `BetterSqliteAdapter` instances (matching project first),
 * 4. Readonly on-disk fallback for `<projectPath>/.closure/runtime/pi-durable.sqlite`.
 * Every loaded payload is verified against its sha256 digest before caching/returning.
 */
export function resolvePiBlobPayload(
  sha256: string,
  options?: PiBlobResolveOptions,
): string | undefined {
  if (!isValidBlobSha256(sha256)) return undefined;
  if (options?.resolveBlob !== undefined) {
    const provided = options.resolveBlob(sha256);
    if (typeof provided === 'string' && computeBlobSha256(provided) === sha256) {
      lruSet(payloadLru, sha256, provided, MAX_PAYLOAD_LRU_ENTRIES);
      return provided;
    }
  }
  const cached = lruGet(payloadLru, sha256);
  if (cached !== undefined) return cached;

  const preferredKey = options?.projectPath
    ? foldPathForDenyOrKey(path.resolve(options.projectPath))
    : undefined;
  if (preferredKey !== undefined) {
    for (const entry of activeAdapters.values()) {
      if (entry.projectKey !== preferredKey) continue;
      const found = readBlobFromAdapter(entry.adapter, sha256);
      if (found !== undefined) {
        lruSet(payloadLru, sha256, found, MAX_PAYLOAD_LRU_ENTRIES);
        return found;
      }
    }
  }
  for (const entry of activeAdapters.values()) {
    if (preferredKey !== undefined && entry.projectKey === preferredKey) continue;
    const found = readBlobFromAdapter(entry.adapter, sha256);
    if (found !== undefined) {
      lruSet(payloadLru, sha256, found, MAX_PAYLOAD_LRU_ENTRIES);
      return found;
    }
  }
  if (options?.projectPath) {
    const fromDisk = readBlobFromProjectDiskReadonly(options.projectPath, sha256);
    if (fromDisk !== undefined) {
      lruSet(payloadLru, sha256, fromDisk, MAX_PAYLOAD_LRU_ENTRIES);
      return fromDisk;
    }
  }
  return undefined;
}

function isToolSpecShape(value: unknown): value is PiNativeToolSpec {
  return (
    isPlainObject(value) &&
    typeof value.id === 'string' &&
    value.id.length > 0 &&
    typeof value.description === 'string' &&
    isPlainObject(value.parametersJson)
  );
}

/** Resolves and validates a `PiNativeToolSpec` blob by sha256 (LRU cached). */
export function resolvePiToolSpecBlob(
  sha256: string,
  options?: PiBlobResolveOptions,
): PiNativeToolSpec | undefined {
  if (!isValidBlobSha256(sha256)) return undefined;
  if (options?.resolveBlob === undefined) {
    const cached = lruGet(toolSpecLru, sha256);
    if (cached !== undefined) return cached;
  }
  const payload = resolvePiBlobPayload(sha256, options);
  if (payload === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return undefined;
  }
  if (!isToolSpecShape(parsed)) return undefined;
  const frozen = Object.freeze(structuredClone(parsed));
  lruSet(toolSpecLru, sha256, frozen, MAX_TOOL_SPEC_LRU_ENTRIES);
  return frozen;
}

/**
 * Compacts `closure.turn-controls` JSON by replacing non-empty `toolManifest: PiNativeToolSpec[]`
 * with `toolManifestRefs: sha256[]` backed by `closure_pi_blobs`.
 * Empty/absent `toolManifest` or already-compacted payloads are returned unchanged.
 */
export function compactTurnControlsPayload(raw: string): {
  readonly compactedJson: string;
  readonly blobs: PiBlobEntry[];
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { compactedJson: raw, blobs: [] };
  }
  if (
    !isPlainObject(parsed) ||
    !Array.isArray(parsed.toolManifest) ||
    parsed.toolManifest.length === 0
  ) {
    return { compactedJson: raw, blobs: [] };
  }
  const blobs: PiBlobEntry[] = [];
  const seen = new Set<string>();
  const refs: string[] = [];
  for (const item of parsed.toolManifest) {
    if (!isToolSpecShape(item)) return { compactedJson: raw, blobs: [] };
    const entry = encodeToolSpecBlob(item);
    refs.push(entry.sha256);
    if (!seen.has(entry.sha256)) {
      seen.add(entry.sha256);
      blobs.push(entry);
    }
  }
  const { toolManifest: _omitted, ...rest } = parsed;
  const compacted = { ...rest, toolManifestRefs: refs };
  return { compactedJson: JSON.stringify(compacted), blobs };
}

/**
 * Hydrates `toolManifestRefs` on an already-parsed `closure.turn-controls` object back into
 * `toolManifest: PiNativeToolSpec[]`. Legacy inline `toolManifest` passes through unchanged.
 */
export function hydrateTurnControlsObject<T>(value: T, options?: PiBlobResolveOptions): T {
  if (!isPlainObject(value)) return value;
  if (value.toolManifest !== undefined || value.toolManifestRefs === undefined) return value;
  if (!Array.isArray(value.toolManifestRefs))
    throw new Error('native-turn-controls-blob-refs-corrupt');
  const toolManifest: PiNativeToolSpec[] = [];
  for (const ref of value.toolManifestRefs) {
    if (!isValidBlobSha256(ref)) throw new Error('native-turn-controls-blob-ref-invalid');
    const spec = resolvePiToolSpecBlob(ref, options);
    if (spec === undefined) throw new Error(`native-turn-controls-blob-missing:${ref}`);
    toolManifest.push(spec);
  }
  const { toolManifestRefs: _refs, ...rest } = value;
  return { ...rest, toolManifest } as T;
}

/**
 * Parses and transparently hydrates `closure.turn-controls` (both legacy inline `toolManifest`
 * and CAS-backed `toolManifestRefs`). Returns `null` when input is absent/nullish.
 */
export function readTurnControls<T = Record<string, unknown>>(
  raw: unknown,
  options?: PiBlobResolveOptions,
): T | null {
  if (raw === undefined || raw === null) return null;
  const parsed: unknown = typeof raw === 'string' ? JSON.parse(raw) : raw;
  if (parsed === null) return null;
  return hydrateTurnControlsObject(parsed as T, options);
}

/** Resolves `toolManifest` from a `NativeTurnControls`-like object (inline or `toolManifestRefs`). */
export function resolveTurnControlsToolManifest(
  controls: unknown,
  options?: PiBlobResolveOptions,
): readonly PiNativeToolSpec[] {
  if (!isPlainObject(controls)) return [];
  if (Array.isArray(controls.toolManifest))
    return controls.toolManifest as readonly PiNativeToolSpec[];
  if (Array.isArray(controls.toolManifestRefs)) {
    const hydrated = hydrateTurnControlsObject(controls, options) as {
      toolManifest?: readonly PiNativeToolSpec[];
    };
    return hydrated.toolManifest ?? [];
  }
  return [];
}

function isRawBetterSqliteDb(
  target: Database.Database | BetterSqliteAdapter,
): target is Database.Database {
  return typeof (target as Database.Database).prepare === 'function';
}

function compactSingleOutcomeJson(
  raw: string,
): { readonly nextJson: string; readonly bytesSaved: number } | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!isPlainObject(parsed) || !isPlainObject(parsed.externalAuthoritySnapshot)) return undefined;
  if (parsed.externalAuthoritySnapshot.version !== 1) return undefined;
  const compactedSnapshot = compactExternalAuthoritySnapshot(parsed.externalAuthoritySnapshot);
  if (compactedSnapshot === undefined) return undefined;
  const nextJson = JSON.stringify({ ...parsed, externalAuthoritySnapshot: compactedSnapshot });
  const bytesSaved = Buffer.byteLength(raw, 'utf8') - Buffer.byteLength(nextJson, 'utf8');
  if (bytesSaved <= 0) return undefined;
  return { nextJson, bytesSaved };
}

/**
 * Safely and idempotently compacts historical terminal `closure_pi_attempts.outcome_json` rows
 * whose `externalAuthoritySnapshot` is still v1 (carrying multi-MB inline `revisions`) into
 * compact v2 (`revisionsSha256`).
 *
 * Hard safety boundaries:
 * - ONLY touches `closure_pi_attempts` rows with `status IN ('settled', 'aborted', 'unknown')`
 *   and `length(outcome_json) > minOutcomeBytes` (default 65,536 B).
 * - NEVER modifies `admitted`/`dispatching` active rows.
 * - NEVER modifies `closure_pi_bindings.binding_json` (preserves all historical `bindingHash` proofs).
 * - Bounded by `maxRows` and `maxDurationMs` so startup/open is never blocked.
 */
export function compactHistoricalAttemptSnapshots(
  target: Database.Database | BetterSqliteAdapter,
  options: CompactHistoricalAttemptsOptions = {},
): CompactHistoricalAttemptsResult {
  const maxRows = Math.max(1, options.maxRows ?? 64);
  const maxDurationMs = Math.max(1, options.maxDurationMs ?? 100);
  const minOutcomeBytes = Math.max(0, options.minOutcomeBytes ?? 65_536);
  const incrementalVacuumPages = Math.max(0, options.runIncrementalVacuumPages ?? 256);
  const startedAt = Date.now();

  const selectSql = `SELECT attempt_id, outcome_json
    FROM closure_pi_attempts
    WHERE status IN ('settled', 'aborted', 'unknown')
      AND outcome_json IS NOT NULL
      AND length(outcome_json) > ?
      AND json_valid(outcome_json)
      AND json_extract(outcome_json, '$.externalAuthoritySnapshot.version') = 1
    ORDER BY rowid ASC
    LIMIT ?`;
  const updateSql = `UPDATE closure_pi_attempts
    SET outcome_json = ?
    WHERE attempt_id = ? AND status IN ('settled', 'aborted', 'unknown')`;

  if (isRawBetterSqliteDb(target)) {
    const candidates = target.prepare(selectSql).all(minOutcomeBytes, maxRows + 1) as Array<{
      attempt_id: string;
      outcome_json: string;
    }>;
    if (candidates.length === 0) {
      return { scanned: 0, compacted: 0, bytesSaved: 0, hasMore: false };
    }
    const batch = candidates.slice(0, maxRows);
    let scanned = 0;
    let compacted = 0;
    let bytesSaved = 0;
    let hitTimeBudget = false;
    const updates: Array<{ attemptId: string; nextJson: string; saved: number }> = [];
    for (const row of batch) {
      if (scanned > 0 && Date.now() - startedAt >= maxDurationMs) {
        hitTimeBudget = true;
        break;
      }
      scanned++;
      const converted = compactSingleOutcomeJson(row.outcome_json);
      if (converted !== undefined) {
        updates.push({
          attemptId: row.attempt_id,
          nextJson: converted.nextJson,
          saved: converted.bytesSaved,
        });
      }
    }
    if (updates.length > 0) {
      const updateStmt = target.prepare(updateSql);
      const apply = target.transaction((items: typeof updates) => {
        for (const item of items) {
          const info = updateStmt.run(item.nextJson, item.attemptId);
          if (info.changes > 0) {
            compacted++;
            bytesSaved += item.saved;
          }
        }
      });
      apply(updates);
      if (compacted > 0 && incrementalVacuumPages > 0) {
        try {
          const mode = target.pragma('auto_vacuum', { simple: true });
          if (Number(mode) === 2) {
            target.pragma(`incremental_vacuum(${incrementalVacuumPages})`);
          }
        } catch {
          // best-effort incremental vacuum
        }
      }
    }
    return {
      scanned,
      compacted,
      bytesSaved,
      hasMore: hitTimeBudget || candidates.length > maxRows,
    };
  }

  // BetterSqliteAdapter path: check cheaply first without opening a write transaction if empty.
  const candidates = target.querySync<{ attempt_id: string; outcome_json: string }>(
    selectSql,
    minOutcomeBytes,
    maxRows + 1,
  );
  if (candidates.length === 0) {
    return { scanned: 0, compacted: 0, bytesSaved: 0, hasMore: false };
  }
  const batch = candidates.slice(0, maxRows);
  let scanned = 0;
  let hitTimeBudget = false;
  const updates: Array<{ attemptId: string; nextJson: string; saved: number }> = [];
  for (const row of batch) {
    if (scanned > 0 && Date.now() - startedAt >= maxDurationMs) {
      hitTimeBudget = true;
      break;
    }
    scanned++;
    const converted = compactSingleOutcomeJson(row.outcome_json);
    if (converted !== undefined) {
      updates.push({
        attemptId: row.attempt_id,
        nextJson: converted.nextJson,
        saved: converted.bytesSaved,
      });
    }
  }
  let compacted = 0;
  let bytesSaved = 0;
  if (updates.length > 0) {
    target.transactionSync((tx) => {
      for (const item of updates) {
        const info = tx.runSync(updateSql, item.nextJson, item.attemptId);
        if (info.changes > 0) {
          compacted++;
          bytesSaved += item.saved;
        }
      }
    });
    if (compacted > 0 && incrementalVacuumPages > 0) {
      target.runIncrementalVacuumBestEffort(incrementalVacuumPages);
    }
  }
  return {
    scanned,
    compacted,
    bytesSaved,
    hasMore: hitTimeBudget || candidates.length > maxRows,
  };
}
