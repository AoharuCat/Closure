import { z } from 'zod';
import type { Json, PiAuthorityBinding } from '@closure/shared-contracts';
import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';

/**
 * Compact v2 threshold for `externalAuthoritySnapshot.revisions`.
 * Bindings whose serialized `revisions` exceed this byte budget (e.g. real turns carrying
 * `closure.operation` / `closure.turn-controls`) are persisted in compact v2 form with a
 * 64-byte `revisionsSha256` instead of repeating multi-MB `revisions` payloads per attempt.
 * Tiny/empty revisions stay v1 so legacy snapshot shape expectations and v1-version fault
 * tests remain 100% compatible.
 */
export const EXTERNAL_AUTHORITY_COMPACT_THRESHOLD_BYTES = 2048;

// The external carrier is project-only; retain the exact native project owner.
const projectOwnerScopeSchema = z
  .object({
    kind: z.literal('project'),
    projectPath: z.string().min(1),
    workId: z.string().min(1),
    registryId: z.string().min(1),
  })
  .strict();

const externalAuthorityBaseShape = {
  scope: z.literal('conversation'),
  scopeId: z.string().min(1),
  actor: z.string().min(1),
  projectPath: z.string().min(1),
  inputRevision: z.number().int().positive(),
  cancelGeneration: z.number().int().nonnegative(),
  basisEpoch: z.number().int().positive(),
  permissions: z.array(z.string()),
  policyCeiling: z.string().optional(),
  role: z.string().optional(),
  model: z.record(z.string(), z.unknown()).optional(),
  media: z.record(z.string(), z.unknown()).optional(),
  ownerScope: projectOwnerScopeSchema.optional(),
};

const ownerProjectMatch = (value: { projectPath: string; ownerScope?: { projectPath: string } }) =>
  value.ownerScope === undefined || value.ownerScope.projectPath === value.projectPath;
const ownerProjectMatchError = {
  message: 'External authority owner project mismatch',
  path: ['ownerScope'],
};

const externalAuthoritySnapshotV1Object = z
  .object({
    version: z.literal(1),
    ...externalAuthorityBaseShape,
    revisions: z.record(z.string(), z.string()),
  })
  .strict();

const externalAuthoritySnapshotV2Object = z
  .object({
    version: z.literal(2),
    ...externalAuthorityBaseShape,
    revisionsSha256: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();

export const externalAuthoritySnapshotV1Schema = externalAuthoritySnapshotV1Object.refine(
  ownerProjectMatch,
  ownerProjectMatchError,
);
export const externalAuthoritySnapshotV2Schema = externalAuthoritySnapshotV2Object.refine(
  ownerProjectMatch,
  ownerProjectMatchError,
);

/** Validation of an already issued external owner (v1 inline revisions or compact v2 revisionsSha256); never an authority grant. */
export const externalAuthoritySnapshotSchema = z
  .discriminatedUnion('version', [
    externalAuthoritySnapshotV1Object,
    externalAuthoritySnapshotV2Object,
  ])
  .refine(ownerProjectMatch, ownerProjectMatchError);

export type ExternalAuthoritySnapshotV1 = z.infer<typeof externalAuthoritySnapshotV1Schema>;
export type ExternalAuthoritySnapshotV2 = z.infer<typeof externalAuthoritySnapshotV2Schema>;
export type ExternalAuthoritySnapshot = z.infer<typeof externalAuthoritySnapshotSchema>;

const revisionsRecordSchema = z.record(z.string(), z.string());

function canonicalComparableAuthority(
  snapshot: ExternalAuthoritySnapshot,
): Record<string, unknown> {
  if (snapshot.version === 2) {
    const { version: _version, ...rest } = snapshot;
    return rest;
  }
  const { version: _version, revisions, ...rest } = snapshot;
  return { ...rest, revisionsSha256: canonicalJsonHash(revisions as Json) };
}

/** Always emits the compact v2 snapshot (64-byte `revisionsSha256` instead of raw `revisions`). */
export function captureCompactExternalAuthoritySnapshot(
  binding: PiAuthorityBinding,
): ExternalAuthoritySnapshotV2 {
  const revisions = revisionsRecordSchema.parse(binding.revisions);
  const { revisions: _revisions, ...rest } = binding;
  return externalAuthoritySnapshotV2Schema.parse({
    ...rest,
    version: 2,
    revisionsSha256: canonicalJsonHash(revisions as Json),
  });
}

/** Converts any valid v1 snapshot into compact v2; preserves valid v2 snapshots unchanged. */
export function compactExternalAuthoritySnapshot(
  snapshot: unknown,
): ExternalAuthoritySnapshotV2 | undefined {
  const parsed = externalAuthoritySnapshotSchema.safeParse(snapshot);
  if (!parsed.success) return undefined;
  if (parsed.data.version === 2) return parsed.data;
  const { version: _version, revisions, ...rest } = parsed.data;
  return externalAuthoritySnapshotV2Schema.parse({
    ...rest,
    version: 2,
    revisionsSha256: canonicalJsonHash(revisions as Json),
  });
}

export function captureExternalAuthoritySnapshot(
  binding: PiAuthorityBinding,
): ExternalAuthoritySnapshot {
  const revisions = revisionsRecordSchema.parse(binding.revisions);
  const serializedLength = JSON.stringify(revisions).length;
  if (serializedLength > EXTERNAL_AUTHORITY_COMPACT_THRESHOLD_BYTES) {
    return captureCompactExternalAuthoritySnapshot(binding);
  }
  return externalAuthoritySnapshotV1Schema.parse({ ...binding, version: 1 });
}

export function externalAuthorityMatches(snapshot: unknown, binding: PiAuthorityBinding): boolean {
  const prior = externalAuthoritySnapshotSchema.safeParse(snapshot);
  if (!prior.success) return false;
  let current: ExternalAuthoritySnapshotV2;
  try {
    current = captureCompactExternalAuthoritySnapshot(binding);
  } catch {
    return false;
  }
  return (
    canonicalJsonHash(canonicalComparableAuthority(prior.data) as Json) ===
    canonicalJsonHash(canonicalComparableAuthority(current) as Json)
  );
}

/** Strict projection of the current persistent authority row, not its mirror. */
export function externalAuthorityRowMatches(snapshot: unknown, row: unknown): boolean {
  const prior = externalAuthoritySnapshotSchema.safeParse(snapshot);
  if (!prior.success) return false;
  const parsed = z
    .object({
      scope: z.literal('conversation'),
      scope_id: z.string().min(1),
      actor: z.string().min(1),
      project_path: z.string().min(1),
      input_revision: z.number().int().positive(),
      cancel_generation: z.number().int().nonnegative(),
      basis_epoch: z.number().int().positive(),
      cancelled: z.literal(0),
      permissions_json: z.string(),
      policy_ceiling: z.string().nullable(),
      role: z.string().nullable(),
      model_json: z.string().nullable(),
      media_json: z.string().nullable(),
      revisions_json: z.string(),
      owner_scope_json: z.string().nullable().optional(),
    })
    .safeParse(row);
  if (!parsed.success) return false;
  const value = parsed.data;
  try {
    const revisions = revisionsRecordSchema.parse(JSON.parse(value.revisions_json));
    const current = externalAuthoritySnapshotV2Schema.parse({
      version: 2,
      scope: value.scope,
      scopeId: value.scope_id,
      actor: value.actor,
      projectPath: value.project_path,
      inputRevision: value.input_revision,
      cancelGeneration: value.cancel_generation,
      basisEpoch: value.basis_epoch,
      permissions: JSON.parse(value.permissions_json),
      revisionsSha256: canonicalJsonHash(revisions as Json),
      ...(value.policy_ceiling === null ? {} : { policyCeiling: value.policy_ceiling }),
      ...(value.role === null ? {} : { role: value.role }),
      ...(value.model_json === null ? {} : { model: JSON.parse(value.model_json) }),
      ...(value.media_json === null ? {} : { media: JSON.parse(value.media_json) }),
      ...(value.owner_scope_json == null ? {} : { ownerScope: JSON.parse(value.owner_scope_json) }),
    });
    return (
      canonicalJsonHash(canonicalComparableAuthority(prior.data) as Json) ===
      canonicalJsonHash(canonicalComparableAuthority(current) as Json)
    );
  } catch {
    return false;
  }
}
