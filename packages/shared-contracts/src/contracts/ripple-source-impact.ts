import { z } from 'zod';
import { sourceRefSchema, sameSourceIdentity } from './source-lifecycle';
import { changedRippleCardIds, rippleDocumentWitness } from './workflow-sync';
import { compareWorldPatchOrder } from './world-state-reduce';
import type { WorldPatch, WorldSlice, WorldSubject } from './world-state';
import type { SourceRef } from './source-lifecycle';

/** A selector for an existing publication, never a caller-supplied source transition. */
export const rippleSourceSelectorSchema = sourceRefSchema.refine(
  (ref) =>
    ref.work.namespace === 'project' &&
    ref.domain === 'world-generation' &&
    ref.clock === 'source-generation' &&
    /^\d+:published$/.test(ref.revision ?? ''),
  'Select an existing published world-generation SourceRef',
);

/** Output-only extension of the existing generation basis. No story-truth/read grant. */
export const rippleSourceImpactSchema = z
  .object({
    version: z.literal(1),
    before: rippleSourceSelectorSchema.nullable(),
    after: rippleSourceSelectorSchema,
    changedCardIds: z.array(z.string().min(1)).max(128),
    changedSceneIds: z.array(z.string().min(1)).max(128),
    coverage: z.enum(['explicit', 'coarse']),
    reason: z.string().min(1),
    scannedSubjects: z.number().int().nonnegative(),
    scannedSlices: z.number().int().nonnegative(),
    scannedPatches: z.number().int().nonnegative(),
    omittedRows: z.number().int().nonnegative(),
  })
  .strict()
  .refine((value) => !value.before || sameSourceIdentity(value.before, value.after));
export type RippleSourceImpact = z.infer<typeof rippleSourceImpactSchema>;
export const rippleSourceReadSchema = z
  .object({
    source: rippleSourceSelectorSchema,
    impact: rippleSourceImpactSchema.nullable(),
    reason: z.string().min(1),
  })
  .strict();

type Projection = {
  readonly subjects: readonly WorldSubject[];
  readonly slices: readonly WorldSlice[];
  readonly patches: readonly WorldPatch[];
};
type Publication = { generation: number; basis: { sourceRefs?: SourceRef[] } | null };

// The projection retains actual row order. Reuse the reducer's stable time/source
// order across all slices of a subject; equal-key ties retain that captured order.
// Keep slice identity and duplicate operations, excluding only regenerated row IDs.
const patchKey = (patch: Pick<WorldPatch, 'subjectId'>) => patch.subjectId;
function changedPatchKeys(
  before: readonly WorldPatch[],
  after: readonly WorldPatch[],
): Set<string> | undefined {
  const group = (rows: readonly WorldPatch[]) => {
    const histories = new Map<string, Omit<WorldPatch, 'id'>[]>();
    for (const { id: _id, ...patch } of [...rows].sort(compareWorldPatchOrder)) {
      const key = patchKey(patch);
      const history = histories.get(key) ?? [];
      history.push(patch);
      histories.set(key, history);
    }
    return histories;
  };
  const old = group(before),
    current = group(after);
  const changed = new Set(
    [...new Set([...old.keys(), ...current.keys()])].filter(
      (key) =>
        rippleDocumentWitness(old.get(key) ?? []) !== rippleDocumentWitness(current.get(key) ?? []),
    ),
  );
  return changed.size <= 128 ? changed : undefined;
}

/** Called only inside the actual source publication transaction, using its captured projections. */
export function captureWorldRippleImpact(
  projectId: string,
  episodeId: string,
  generation: number,
  previous: Publication | undefined,
  sourceRefs: readonly SourceRef[] | undefined,
  before: Projection,
  after: Projection,
): RippleSourceImpact | undefined {
  const work = sourceRefs?.find(
    (ref) => ref.work.namespace === 'project' && ref.work.registryId === projectId,
  )?.work;
  if (
    !work ||
    work.namespace !== 'project' ||
    sourceRefs?.some(
      (ref) =>
        ref.work.namespace === 'project' &&
        (ref.work.workId !== work.workId || ref.work.registryId !== projectId),
    )
  )
    return;
  const ref = (value: number): SourceRef => ({
    work,
    domain: 'world-generation',
    sourceId: episodeId,
    clock: 'source-generation',
    revision: `${value}:published`,
  });
  const previousWork = previous?.basis?.sourceRefs?.find(
    (item) => item.work.namespace === 'project' && item.work.registryId === projectId,
  )?.work;
  const sameWork = previousWork?.namespace === 'project' && previousWork.workId === work.workId;
  const result: RippleSourceImpact = {
    version: 1,
    before: previous && sameWork ? ref(previous.generation) : null,
    after: ref(generation),
    changedCardIds: [],
    changedSceneIds: [],
    coverage: 'coarse',
    reason: 'source-delta-unavailable',
    scannedSubjects: 0,
    scannedSlices: 0,
    scannedPatches: 0,
    omittedRows: 0,
  };
  const total =
    before.subjects.length +
    after.subjects.length +
    before.slices.length +
    after.slices.length +
    before.patches.length +
    after.patches.length;
  if (total > 8192) return { ...result, reason: 'source-delta-work-budget', omittedRows: total };
  Object.assign(result, {
    scannedSubjects: before.subjects.length + after.subjects.length,
    scannedSlices: before.slices.length + after.slices.length,
    scannedPatches: before.patches.length + after.patches.length,
  });
  if (previous && !sameWork) return { ...result, reason: 'previous-source-work-unavailable' };
  if (!previous && before.slices.some((slice) => slice.episodeId === episodeId))
    return { ...result, reason: 'legacy-source-generation-unavailable' };
  const subjectIds = changedRippleCardIds(before.subjects, after.subjects);
  const sliceIds = changedRippleCardIds(before.slices, after.slices);
  const patchKeys = changedPatchKeys(before.patches, after.patches);
  if (!subjectIds || !sliceIds || !patchKeys)
    return { ...result, reason: 'source-delta-id-budget-or-identity' };
  const cards = new Set<string>(),
    scenes = new Set<string>();
  let missing = false;
  for (const projection of [before, after]) {
    const subjects = new Map(projection.subjects.map((subject) => [subject.id, subject]));
    const evidenceSubjects = new Set(
      projection.patches.filter((patch) => patch.evidenceSceneId).map((patch) => patch.subjectId),
    );
    const populatedSlices = new Set(projection.patches.map((patch) => patch.sliceId));
    const slices = new Set(projection.slices.map((slice) => slice.id));
    const changedSubjects = new Set(subjectIds),
      changedSlices = new Set(sliceIds);
    for (const id of subjectIds) {
      const subject = subjects.get(id);
      if (!subject) continue;
      if (subject.sourceCardId) cards.add(subject.sourceCardId);
      else if (!evidenceSubjects.has(id)) missing = true;
    }
    for (const patch of projection.patches)
      if (
        patchKeys.has(patchKey(patch)) ||
        changedSlices.has(patch.sliceId) ||
        changedSubjects.has(patch.subjectId)
      ) {
        const card = subjects.get(patch.subjectId)?.sourceCardId;
        if (card) cards.add(card);
        if (patch.evidenceSceneId) scenes.add(patch.evidenceSceneId);
        if (!card && !patch.evidenceSceneId) missing = true;
      }
    for (const id of sliceIds) if (slices.has(id) && !populatedSlices.has(id)) missing = true;
  }
  if (cards.size + scenes.size > 128) return { ...result, reason: 'source-delta-id-budget' };
  if (missing) return { ...result, reason: 'source-explicit-dependency-unavailable' };
  return {
    ...result,
    coverage: 'explicit',
    reason: 'captured-world-generation-transition',
    changedCardIds: [...cards].sort(),
    changedSceneIds: [...scenes].sort(),
  };
}
