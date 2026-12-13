import { createHash } from 'node:crypto';
import { z } from 'zod';
import { sourceLifecycleRefSchema, sourceWorkIdentitySchema } from '@closure/shared-contracts';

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
