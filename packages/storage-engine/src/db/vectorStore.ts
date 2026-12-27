import { createHash } from 'node:crypto';
import path from 'node:path';
import { z } from 'zod';
import { sourceLifecycleRefSchema, sourceWorkIdentitySchema } from '@closure/shared-contracts';
import {
  closeVectorShardHandlesForPath,
  flushPendingVectorShardDeletes,
  removeVectorShardFiles,
  sweepOrphanVectorShards,
  type RemoveVectorShardResult,
  type SweepOrphanShardsResult,
  type VectorShardGcFsOptions,
} from './vectorShardGc';

const hashSchema = z.string().regex(/^[a-f0-9]{64}$/);
const bindingTokenSchema = z
  .string()
  .min(1)
  .refine((value) => !value.includes('\0'), 'vector-store/nul-in-binding');

/** Internal storage address supplied by the existing writer. No active pointer or readiness lives here. */
export const vectorBindingSchema = z
  .strictObject({
    work: sourceWorkIdentitySchema,
    lane: z.enum(['entry', 'craft']),
    generation: bindingTokenSchema,
    spaceId: bindingTokenSchema,
    dimension: z.number().int().positive(),
  })
  .refine((value) =>
    value.lane === 'craft' ? value.work.namespace === 'global' : value.work.namespace === 'project',
  );
export type VectorBinding = z.infer<typeof vectorBindingSchema>;

/** sourceFingerprint includes location/qualification dependencies, separately from embedding input bytes. */
export const vectorPayloadSchema = z.strictObject({
  entryId: z.string().min(1),
  vectorId: z.string().min(1),
  vectorKind: z.string().min(1),
  originKey: hashSchema,
  occurrenceId: z.string().min(1),
  embeddingInputHash: hashSchema,
  sourceFingerprint: hashSchema,
  sourceRefs: z.array(sourceLifecycleRefSchema),
  provenance: z.record(
    z.string(),
    z.union([z.string(), z.number().finite(), z.boolean(), z.null()]),
  ),
});
export type VectorPayload = z.infer<typeof vectorPayloadSchema>;
export type VectorRecord = { payload: VectorPayload; vector: number[] };
export type VectorCandidate = {
  key: string;
  entryId: string;
  vectorId: string;
  vectorKind: string;
  distance: number;
};

/** Deterministic object-key order; arrays retain their meaningful order. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(object[key])}`)
      .join(',')}}`;
  }
  const encoded = JSON.stringify(value);
  if (encoded === undefined) throw new Error('vector-store/non-json-value');
  return encoded;
}

export const vectorDigest = (value: unknown): string =>
  createHash('sha256').update(canonical(value)).digest('hex');
export const vectorScopeKey = (binding: VectorBinding): string =>
  canonical({ work: binding.work, lane: binding.lane });
// Compact physical names keep transaction paths within Windows native path limits.
// Full binding identity is retained and checked in table schema metadata, including an empty table.
export const vectorTableName = (binding: VectorBinding): string =>
  `v_${vectorDigest(vectorBindingSchema.parse(binding)).slice(0, 24)}`;
export const vectorPayloadKey = (binding: VectorBinding, payload: VectorPayload): string =>
  vectorDigest({
    binding: vectorBindingSchema.parse(binding),
    payload: vectorPayloadSchema.parse(payload),
  });

export function validateVector(vector: readonly number[], dimension: number): number[] {
  // Array.from visits holes too; Math.fround alone would coerce strings/null into numbers.
  const copy = Array.from(vector, (value) =>
    typeof value === 'number' ? Math.fround(value) : NaN,
  );
  if (
    copy.length !== dimension ||
    !copy.every(Number.isFinite) ||
    !copy.some((value) => value !== 0)
  ) {
    throw new Error('vector-store/invalid-cosine-vector');
  }
  return copy;
}

/** A reused numeric payload must still be requalified against CURRENT sources before publication. */
export function canReuseVector(previous: VectorRecord, next: VectorPayload): boolean {
  return (
    previous.payload.originKey === next.originKey &&
    previous.payload.occurrenceId === next.occurrenceId &&
    previous.payload.vectorKind === next.vectorKind &&
    previous.payload.embeddingInputHash === next.embeddingInputHash
  );
}

export interface VectorStore {
  readonly binding: VectorBinding;
  put(records: readonly VectorRecord[]): Promise<{ inserted: number }>;
  get(keys: readonly string[]): Promise<Map<string, VectorRecord>>;
  remove(keys: readonly string[]): Promise<void>;
  search(
    vector: readonly number[],
    eligibleKeys: readonly string[],
    options: { limit: number; rowBudget: number; deduplicateEntries?: boolean },
  ): Promise<{
    candidates: VectorCandidate[];
    examined: number;
    budgetExhausted: boolean;
  }>;
  count(): Promise<number>;
  close(): void;
}

/** Closes any tracked open handles for `binding` and removes its `.sqlite`/`-wal`/`-shm` files. */
export function retireVectorBinding(
  directory: string,
  binding: VectorBinding,
  options: VectorShardGcFsOptions = {},
): RemoveVectorShardResult {
  const parsed = vectorBindingSchema.parse(binding);
  const dbPath = path.join(directory, `${vectorTableName(parsed)}.sqlite`);
  closeVectorShardHandlesForPath(dbPath);
  return removeVectorShardFiles(directory, dbPath, options);
}

/** Sweeps orphan shards in `directory` not referenced by `retainedBindings` or active handles. */
export function sweepRetiredVectorShards(
  directory: string,
  retainedBindings: Iterable<VectorBinding>,
  options: VectorShardGcFsOptions = {},
): SweepOrphanShardsResult {
  const retainedTableNames = new Set<string>();
  for (const binding of retainedBindings) {
    retainedTableNames.add(vectorTableName(binding));
  }
  return sweepOrphanVectorShards(directory, retainedTableNames, options);
}

/** Parses `closure_vector_payload.binding_json` rows into retained digest + table-name sets. */
export function collectRetainedVectorBindings(
  rows: ReadonlyArray<{ readonly binding_json: string }>,
): { readonly digests: Set<string>; readonly tableNames: Set<string> } {
  const digests = new Set<string>();
  const tableNames = new Set<string>();
  for (const row of rows) {
    try {
      const parsed = vectorBindingSchema.parse(JSON.parse(row.binding_json));
      digests.add(vectorDigest(parsed));
      tableNames.add(vectorTableName(parsed));
    } catch {
      // Ignore malformed legacy binding rows during best-effort retention scan.
    }
  }
  return { digests, tableNames };
}

/**
 * Closes idle store handles not in `retainedBindingRows` or `preparedKeys`, deletes their
 * retired physical shards, and optionally sweeps unreferenced orphan shards in `directory`.
 */
export function pruneIdleVectorStoreHandles(input: {
  readonly directory: string;
  readonly stores: Map<string, Promise<VectorStore>>;
  readonly invalidStores: Set<string>;
  readonly openings: ReadonlyArray<readonly [string, Promise<VectorStore>]>;
  readonly opened: ReadonlyArray<PromiseSettledResult<VectorStore>>;
  readonly retainedBindingRows: ReadonlyArray<{ readonly binding_json: string }>;
  readonly preparedKeys: ReadonlySet<string>;
  readonly sweepOrphans: boolean;
  readonly onCloseError?: (key: string, error: unknown) => void;
}): void {
  const { digests: retained, tableNames: retainedTableNames } = collectRetainedVectorBindings(
    input.retainedBindingRows,
  );
  for (const [index, result] of input.opened.entries()) {
    const [key, opening] = input.openings[index]!;
    if (result.status !== 'fulfilled' || input.stores.get(key) !== opening) continue;
    if (input.preparedKeys.has(key) || (!input.invalidStores.has(key) && retained.has(key))) {
      retainedTableNames.add(vectorTableName(result.value.binding));
      continue;
    }
    try {
      result.value.close();
      input.stores.delete(key);
      input.invalidStores.delete(key);
      if (!retained.has(key) && !input.preparedKeys.has(key)) {
        removeVectorShardFiles(
          input.directory,
          path.join(input.directory, `${vectorTableName(result.value.binding)}.sqlite`),
        );
      }
    } catch (error) {
      retainedTableNames.add(vectorTableName(result.value.binding));
      input.onCloseError?.(key, error);
    }
  }
  if (input.sweepOrphans) {
    sweepOrphanVectorShards(input.directory, retainedTableNames);
  } else {
    flushPendingVectorShardDeletes(input.directory);
  }
}

export {
  VECTOR_SHARD_FILENAME_RE,
  closeAllOpenVectorShards,
  closeVectorShardHandlesForPath,
  flushPendingVectorShardDeletes,
  getOpenVectorShardCount,
  getPendingVectorShardDeleteCount,
  hasActiveVectorShardHandle,
  removeVectorShardFiles,
  resolveSafeVectorShardPath,
  scheduleCoalescedShardGc,
  sweepOrphanVectorShards,
  type RemoveVectorShardResult,
  type SweepOrphanShardsResult,
  type VectorShardGcFsOptions,
} from './vectorShardGc';
