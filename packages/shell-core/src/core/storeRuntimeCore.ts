import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import type {
  Json,
  RunEventRecord,
  StoreFailureReason,
  StoreResult,
} from '@closure/shared-contracts';

export type { StoreFailureReason, StoreResult };

export interface DurableStoreClock {
  now(): number;
}

export const defaultDurableStoreClock: DurableStoreClock = { now: () => Date.now() };

export interface DurableRunStoreHandle {
  readonly db: Database.Database;
  readonly projectId: string;
  readonly canonicalProjectRoot: string;
  readonly dbPath: string;
  readonly clock: DurableStoreClock;
  close(): void;
}

export function storeOk<T>(value: T): StoreResult<T> {
  return { ok: true, value };
}

export function storeFail<T>(reason: StoreFailureReason, detail?: string): StoreResult<T> {
  return { ok: false, reason, detail };
}

/** Deterministic canonical JSON (sorted object keys, no whitespace, array order preserved). */
export function canonicalJsonString(value: Json | undefined | null): string {
  return serializeCanonical(value ?? null);
}

function serializeCanonical(value: Json | undefined | null): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'boolean' || typeof value === 'number' || typeof value === 'string')
    return JSON.stringify(value);
  if (Array.isArray(value))
    return `[${value.map((item) => serializeCanonical(item as Json)).join(',')}]`;
  const entries = Object.entries(value as { [key: string]: Json })
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${serializeCanonical(v)}`).join(',')}}`;
}

/** SHA-256 hex digest of deterministic canonical JSON. */
export function canonicalJsonHash(value: Json | undefined | null): string {
  return createHash('sha256').update(canonicalJsonString(value)).digest('hex');
}

/** Absorbed from `runtime/piDurable/nativeOperationTool.ts` so `db/`/`core/` stay acyclic. */
export const nativeSourceJson = (value: unknown): Json => JSON.parse(JSON.stringify(value)) as Json;
export const nativeSourceHash = (value: unknown): string =>
  canonicalJsonHash(nativeSourceJson(value));

export function openStoreBase(
  _options: Record<string, unknown>,
):
  | { ok: true; handle: DurableRunStoreHandle }
  | { ok: false; reason: StoreFailureReason; detail: string } {
  return { ok: false, reason: 'unavailable', detail: 'legacy-runs-sqlite-retired:use-pi-durable' };
}

export function listRunEvents(
  handle: DurableRunStoreHandle,
  runId: string,
): readonly RunEventRecord[] {
  if (!handle.db.open) return [];
  const rows = handle.db
    .prepare(
      'SELECT event_id, run_id, kind, detail_json, created_at_ms FROM closure_pi_gateway_events WHERE run_id = ? ORDER BY event_id ASC',
    )
    .all(runId) as Array<{
    event_id: number;
    run_id: string | null;
    kind: string;
    detail_json: string | null;
    created_at_ms: number;
  }>;
  return rows.map((row) => ({
    sequence: row.event_id,
    runId: row.run_id ?? runId,
    kind: row.kind,
    detail: row.detail_json ? (JSON.parse(row.detail_json) as Json) : null,
    createdAt: row.created_at_ms,
  }));
}
