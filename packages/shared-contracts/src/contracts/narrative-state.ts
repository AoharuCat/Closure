import type { SourceBoundAnnotation, PublishedSourceSpan } from './source-bound-annotations';
import type { WorldPatch, WorldSubject } from './world-state';
import type { ReadContextT } from './read-context';
import { applyPatches } from './world-state-reduce';
import type { AssetCard } from './creativeFields/assetCardUnionSchema';
import type { RelationshipGraph } from './creativeFields/relationshipGraph';
import { projectCardRelationships } from './narrative-domain';

export interface NarrativeAssertion {
  id: string;
  subjectId: string;
  /** A name selected from the same qualified evidence, never the author card. */
  label?: string;
  subjectType: string;
  domain: NonNullable<SourceBoundAnnotation['worldPatch']>['domain'];
  patch: WorldPatch;
  evidence: PublishedSourceSpan;
  time?: NonNullable<SourceBoundAnnotation['worldPatch']>['time'];
  predicate?: string;
  participants: readonly string[];
  direction: 'directed' | 'symmetric' | 'unknown';
  perspectiveSubjectId?: string;
  changeEventId?: string;
  contradicts: readonly string[];
  generation: number;
  recipeId: string;
}

/** Projection only. The publisher/reader must have qualified the generation,
 * source bytes, patch binding and H/POV before calling this helper. */
export function narrativeAssertionFromPublication(input: {
  subject: WorldSubject;
  patch: WorldPatch;
  annotation: SourceBoundAnnotation;
  generation: number;
  recipeId: string;
}): NarrativeAssertion | undefined {
  const { annotation, patch } = input;
  const claim = annotation.worldPatch;
  const target = claim?.target ?? annotation.worldPatchTime?.target;
  if (!target || target.sliceId !== patch.sliceId || input.subject.id !== patch.subjectId)
    return undefined;
  return {
    id: `${patch.id}:${annotation.id}`,
    subjectId: patch.subjectId,
    subjectType: input.subject.type,
    patch,
    domain: claim?.domain ?? 'unknown',
    evidence: annotation.source,
    time: claim?.time ?? annotation.worldPatchTime?.time,
    ...(claim?.predicate ? { predicate: claim.predicate } : {}),
    participants: claim?.participants ?? [],
    direction: claim?.direction ?? 'unknown',
    ...(claim?.perspectiveSubjectId ? { perspectiveSubjectId: claim.perspectiveSubjectId } : {}),
    ...(claim?.changeEventId ? { changeEventId: claim.changeEventId } : {}),
    contradicts: claim?.contradicts ?? [],
    generation: input.generation,
    recipeId: input.recipeId,
  };
}

export function narrativeAssertionPoint(
  assertion: NarrativeAssertion,
  bound: ReadContextT,
): bigint | undefined {
  if (bound.kind === 'unknown') return undefined;
  if (bound.kind === 'ordinal-bound')
    return assertion.patch.storyTime <= bound.ceiling
      ? BigInt(assertion.patch.storyTime)
      : undefined;
  const time = assertion.time;
  if (
    !time ||
    time.calendar ||
    time.original.precision !== 'ordinal' ||
    time.value.kind !== 'exact' ||
    time.value.quantum !== '1' ||
    time.domain.workId !== bound.ordinalDomainRef.workId ||
    time.domain.domainId !== bound.ordinalDomainRef.domainId ||
    time.domain.revision !== bound.ordinalDomainRef.revision
  )
    return undefined;
  const point = BigInt(time.value.tick);
  return point <= BigInt(bound.point) ? point : undefined;
}

export function narrativeAssertionOutsideTime(
  assertion: NarrativeAssertion,
  bound: ReadContextT,
): boolean {
  if (bound.kind === 'ordinal-bound') return assertion.patch.storyTime > bound.ceiling;
  if (bound.kind !== 'actual-ordinal-bound') return false;
  const time = assertion.time;
  return (
    time !== undefined &&
    !time.calendar &&
    time.original.precision === 'ordinal' &&
    time.value.kind === 'exact' &&
    time.value.quantum === '1' &&
    time.domain.workId === bound.ordinalDomainRef.workId &&
    time.domain.domainId === bound.ordinalDomainRef.domainId &&
    time.domain.revision === bound.ordinalDomainRef.revision &&
    BigInt(time.value.tick) > BigInt(bound.point)
  );
}

export interface NarrativeFieldState {
  subjectId: string;
  domain: NarrativeAssertion['domain'];
  perspectiveSubjectId?: string;
  path: string;
  state: Record<string, unknown>;
  history: NarrativeAssertion[];
  conflicts: NarrativeAssertion[];
  issueCount: number;
}
/** Preserve old valid fields until explicit change. Incomparable actual times
 * stay in evidenceOnly; no fallback to chapter ordinals or latest state. */
export function projectNarrativeState(
  assertions: readonly NarrativeAssertion[],
  bound: ReadContextT,
): {
  fields: NarrativeFieldState[];
  evidenceOnly: NarrativeAssertion[];
} {
  const groups = new Map<string, Array<{ row: NarrativeAssertion; point: bigint }>>();
  const evidenceOnly: NarrativeAssertion[] = [];
  for (const row of assertions) {
    if (narrativeAssertionOutsideTime(row, bound)) continue;
    const point = narrativeAssertionPoint(row, bound);
    if (point === undefined) {
      evidenceOnly.push(row);
      continue;
    }
    const key = JSON.stringify([
      row.subjectId,
      row.domain,
      row.perspectiveSubjectId,
      row.patch.path,
    ]);
    const bucket = groups.get(key) ?? [];
    bucket.push({ row, point });
    groups.set(key, bucket);
  }
  const fields = [...groups.values()].map((bucket) => {
    bucket.sort((a, b) => (a.point < b.point ? -1 : a.point > b.point ? 1 : 0));
    const history = bucket.map((v) => v.row),
      latest = bucket[bucket.length - 1]!;
    let conflicts: NarrativeAssertion[] = [];
    // Apply individually in the actual-time order. The legacy reducer's batch
    // sort uses storyTime and cannot be used to order actual ordinal assertions.
    let reduced: ReturnType<typeof applyPatches> = { state: {}, issues: [] };
    for (let index = 0; index < bucket.length; ) {
      const point = bucket[index]!.point;
      const parallel: NarrativeAssertion[] = [];
      while (index < bucket.length && bucket[index]!.point === point)
        parallel.push(bucket[index++]!.row);
      if (
        new Set(parallel.map((row) => JSON.stringify([row.patch.op, row.patch.value]))).size > 1
      ) {
        conflicts = parallel;
        reduced.state = {};
        continue;
      }
      const row = parallel[0]!;
      if (conflicts.length && row.patch.op !== 'replace' && row.patch.op !== 'remove') continue;
      conflicts = [];
      // Identical evidence at the same time supports one event, not repeated increments.
      const next = applyPatches(reduced.state, [row.patch]);
      reduced = { state: next.state, issues: [...reduced.issues, ...next.issues] };
    }
    return {
      subjectId: latest.row.subjectId,
      domain: latest.row.domain,
      path: latest.row.patch.path,
      ...(latest.row.perspectiveSubjectId
        ? { perspectiveSubjectId: latest.row.perspectiveSubjectId }
        : {}),
      state: reduced.state,
      history,
      conflicts,
      issueCount: reduced.issues.length,
    };
  });
  return { fields, evidenceOnly };
}

/** Author-facing card read model only. S5 must retain its existing author/edit
 * permission; reader/character retrieval uses qualified assertions instead. */
export function projectNarrativeCard(input: {
  card: AssetCard;
  graph: RelationshipGraph;
  subjectId?: string;
  assertions: readonly NarrativeAssertion[];
  time: ReadContextT;
}) {
  const rows =
    input.subjectId === undefined
      ? []
      : input.assertions.filter((row) => row.subjectId === input.subjectId);
  return {
    identity: { cardId: input.card.id, subjectId: input.subjectId },
    authorProfile: input.card,
    authorRelations: projectCardRelationships(input.card.id, input.graph),
    ...projectNarrativeState(rows, input.time),
  };
}
