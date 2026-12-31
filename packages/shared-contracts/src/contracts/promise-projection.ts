/** Domain computation over ONE native-owned capture. This module never reads sources, allocates identity,
 * accepts permissions, stages publications or decides literary meaning. Package B must produce these facts
 * by reopening actual sources/receipts; caller-supplied objects are never native authorization. */
import { z } from 'zod';
import { applyPromiseActions, promiseActionSchema } from './creativeFields/promiseActions';
import {
  promiseEntrySchema,
  promiseRegistrySchema,
  promiseArrangementSchema,
  promiseOccurrenceSchema,
} from './creativeFields/promiseRegistry';
import { publishedSourceSpanSchema } from './grounded-beat';
import type {
  PromiseEntry,
  PromiseRegistry,
  PromiseArrangement,
  PromiseOccurrence,
  PromiseBeatKind,
} from './creativeFields/promiseRegistry';
import type { SceneGraph } from './creativeFields/sceneGraph';
import type { EpisodeOutline } from './creativeFields/outlineV2SchemaAndHelpers';
import { isSceneInEpisode } from './scene-graph-analytics';
import { chapterReadEligibility, sameReadOrdinalDomain } from './read-context';
import type { NativeReadContext, NativeReadContextResolution } from './read-context';
import {
  canonicalSourceRefJson,
  sameSourceIdentity,
  sameSourceRevision,
  sourceQualificationSchema,
  derivedQualificationSchema,
} from './source-lifecycle';
import type { SourceRef, SourceQualification, DerivedQualification } from './source-lifecycle';

export type PromiseReadonly<T> = T extends readonly (infer U)[]
  ? readonly PromiseReadonly<U>[]
  : T extends object
    ? { readonly [K in keyof T]: PromiseReadonly<T[K]> }
    : T;
interface CaptureFact {
  captureId: string;
  contextSha256: string;
}
interface CapturedSource {
  ref: SourceRef;
  qualification: SourceQualification;
}
export type PromiseCoverage = CaptureFact & {
  publicationSetId: string;
  operationId: string;
  recipeRevision: string;
  qualification: DerivedQualification;
  /** Native producer certifies this exact scope, selection and finite source range, including zero. */
  completeness: 'complete' | 'partial';
  promiseIds: string[];
  memberIds: string[];
  ranges: { sourceRef: SourceRef; episodeId: string; bodyStart: number; bodyEnd: number }[];
};
export type PromiseOccurrenceFact = CaptureFact & {
  occurrenceId: string;
  /** Native publication payload, kept separate from the exact project source.
   * Parsing this row cannot supply any of the independent qualifications below. */
  publishedOccurrence?: PromiseOccurrence;
  source: SourceQualification;
  publication: DerivedQualification;
  locator: 'exact' | 'missing' | 'ambiguous';
  disclosure: 'included' | 'excluded' | 'unknown';
  /** Qualified actual-world T result; authored time or textual presence cannot produce included. */
  eventTime: {
    status: 'included' | 'excluded' | 'unknown' | 'not-requested';
    qualification?: DerivedQualification;
    /** Exact actual bound used by the native consumer's comparison, not a legacy ordinal. */
    bound?: Extract<NativeReadContext['t'], { kind: 'actual-ordinal-bound' }>;
    source?: z.infer<typeof publishedSourceSpanSchema>;
  };
  /** Exact accepted role/claim, rather than a schema-valid persisted claim qualifying itself. */
  accepted: {
    kind: PromiseBeatKind;
    semanticClaim: PromiseOccurrence['semanticClaim'];
    qualification: DerivedQualification;
  };
};
export type PromiseSemanticFact = CaptureFact & {
  promiseId: string;
  qualification: DerivedQualification;
  conclusion: PromiseOccurrence['semanticClaim']['conclusion'];
  completeness: 'complete' | 'partial';
  supportOccurrenceIds: string[];
  unresolvedContradictionIds: string[];
};
export interface PromiseProjectionInput extends CaptureFact {
  scope: NativeReadContextResolution;
  temporalMode: 'textual' | 'as-of-t';
  registry:
    | { status: 'available'; value: PromiseRegistry; source: CapturedSource }
    | { status: 'absent' | 'unavailable' | 'corrupt' };
  structure: { graph: SceneGraph; episodes: EpisodeOutline[]; source: CapturedSource };
  /** Native-qualified Promise visibility/relevance; filter before omissions/limits. */
  selection: CaptureFact & {
    promiseIds: string[];
    qualification: DerivedQualification;
    unresolved: {
      promiseId: string;
      reason:
        | 'explicit-registration'
        | 'related-person'
        | 'related-location'
        | 'related-plot'
        | 'qualified-cue';
    }[];
    omittedEligible: number;
  };
  occurrences: PromiseOccurrenceFact[];
  semantics: PromiseSemanticFact[];
  coverage: PromiseCoverage[];
  latestAttempt: {
    status: 'missing' | 'unrun' | 'failed' | 'partial' | 'cancelled' | 'complete';
    operationId?: string;
  };
}
export type PromiseWorkDisposition =
  | 'active'
  | 'paused'
  | 'manual-closed'
  | 'abandoned'
  | 'legacy-closure-unverified'
  | 'automatic-fulfilled';
export type PromiseBinding = 'chapter-only' | 'bound' | 'unresolved';
export interface PromiseProjectedEntry {
  subject: PromiseEntry;
  disposition: PromiseWorkDisposition;
  arrangements: { arrangement: PromiseArrangement; binding: PromiseBinding }[];
  occurrences: PromiseOccurrence[];
  /** Historical references only; unresolved IDs never select an effective arrangement. */
  arrangementLinks: {
    occurrenceId: string;
    arrangementId: string;
    status: 'present' | 'unresolved';
  }[];
  progress: {
    stage: 'unknown' | 'unplanted' | 'planted' | 'echoed' | 'paid_off';
    fulfillment: PromiseOccurrence['semanticClaim']['conclusion'] | 'unknown';
    supportOccurrenceIds: string[];
    extent: 'complete' | 'lower-bound' | 'unknown';
    coverage: 'complete' | 'incomplete' | 'unknown';
  };
  unresolvedCandidate?: {
    reason: PromiseProjectionInput['selection']['unresolved'][number]['reason'];
  };
}
export interface PromiseProjection {
  captureId: string;
  scope?: NativeReadContext;
  availability: 'available' | 'absent' | 'unavailable' | 'corrupt';
  basisRefs: SourceRef[];
  entries: PromiseProjectedEntry[];
  coverage: PromiseCoverage[];
  latestAttempt: PromiseProjectionInput['latestAttempt'];
  omittedEligible: number;
  gaps: (
    | 'capture-unavailable'
    | 'registry-unavailable'
    | 'structure-unavailable'
    | 'selection-unavailable'
    | 'actual-coverage-incomplete'
    | 'occurrence-ineligible'
    | 'semantic-unverified'
  )[];
}

/** Stable-id plan operation; expected values are domain CAS only, never native source authorization. */
export function changePromiseArrangement(
  registry: PromiseRegistry,
  id: string,
  expected: PromiseArrangement | undefined,
  next: PromiseArrangement | undefined,
): PromiseRegistry {
  const current = registry.arrangements?.find((row) => row.id === id);
  if (!equal(current, expected)) throw new Error('promise-arrangement/conflict');
  if (next && (next.id !== id || !registry.promises.some((row) => row.id === next.promiseId)))
    throw new Error('promise-arrangement/identity');
  if (current && next && current.promiseId !== next.promiseId)
    throw new Error('promise-arrangement/owner-immutable');
  const rows = [...(registry.arrangements ?? [])];
  const index = rows.findIndex((row) => row.id === id);
  if (next) {
    const parsed = promiseArrangementSchema.parse(next);
    if (index < 0) rows.push(parsed);
    else rows[index] = parsed;
  } else if (index >= 0) rows.splice(index, 1);
  return promiseRegistrySchema.parse({ ...registry, arrangements: rows });
}

export type PromiseAuthorControl = Pick<
  ReturnType<typeof promiseEntrySchema.parse>,
  'status' | 'statusOrigin' | 'paused'
>;
export function promiseAuthorControl(subject: PromiseEntry): PromiseAuthorControl {
  const parsed = promiseEntrySchema.parse(subject);
  return { status: parsed.status, statusOrigin: parsed.statusOrigin, paused: parsed.paused };
}
/** Invoke only at the actual author/currentness boundary in Package B. This pure operation grants nothing. */
export function changePromiseAuthorControl(
  registry: PromiseRegistry,
  id: string,
  expected: PromiseAuthorControl,
  operation: 'pause' | 'resume' | 'close' | 'abandon' | 'reopen',
): { registry: PromiseRegistry; inverse: PromiseAuthorControl } {
  if (registry.promises.filter((row) => row.id === id).length > 1)
    throw new Error('promise-control/ambiguous');
  const subject = registry.promises.find((row) => row.id === id);
  if (!subject) throw new Error('promise-control/missing');
  const inverse = promiseAuthorControl(subject);
  if (!equal(inverse, expected)) throw new Error('promise-control/conflict');
  if (operation === 'resume' && inverse.status === 'open' && !inverse.paused)
    throw new Error('promise-control/not-paused');
  if ((operation === 'pause' || operation === 'resume') && inverse.status !== 'open')
    throw new Error('promise-control/reopen-required');
  const control: PromiseAuthorControl = {
    statusOrigin: 'author',
    paused: operation === 'pause',
    status: operation === 'close' ? 'fulfilled' : operation === 'abandon' ? 'abandoned' : 'open',
  };
  return { registry: restorePromiseAuthorControl(registry, id, expected, control), inverse };
}
/** Recorded inverse restores exact old values, subject to a fresh expected control/native boundary. */
export function restorePromiseAuthorControl(
  registry: PromiseRegistry,
  id: string,
  expected: PromiseAuthorControl,
  previous: PromiseAuthorControl,
): PromiseRegistry {
  if (registry.promises.filter((row) => row.id === id).length > 1)
    throw new Error('promise-control/ambiguous');
  const subject = registry.promises.find((row) => row.id === id);
  if (!subject || !equal(promiseAuthorControl(subject), expected))
    throw new Error('promise-control/conflict');
  const replacement = promiseEntrySchema.parse({ ...subject, ...previous });
  return promiseRegistrySchema.parse({
    ...registry,
    promises: registry.promises.map((row) => (row.id === id ? replacement : row)),
  });
}

/** JSON operands describe intent, not authorization. The native writer must
 * acquire its actual effect permission and current source before applying CAS. */
export const promiseLifecycleActionSchema = z.discriminatedUnion('type', [
  ...promiseActionSchema.options,
  z
    .object({
      type: z.literal('set_arrangement'),
      arrangementId: z.string().min(1),
      expected: promiseArrangementSchema.nullable(),
      next: promiseArrangementSchema.nullable(),
    })
    .strict(),
  z
    .object({
      type: z.literal('author_control'),
      promiseId: z.string().min(1),
      expected: z
        .object({
          status: z.enum(['open', 'fulfilled', 'abandoned']),
          statusOrigin: z.enum(['initial', 'author', 'legacy-unknown']),
          paused: z.boolean(),
        })
        .strict(),
      operation: z.enum(['pause', 'resume', 'close', 'abandon', 'reopen']),
    })
    .strict(),
]);
export type PromiseLifecycleAction = z.infer<typeof promiseLifecycleActionSchema>;

export function applyPromiseLifecycleActions(
  registry: PromiseRegistry,
  actions: readonly PromiseLifecycleAction[],
  structure: { graph: SceneGraph; episodes: readonly EpisodeOutline[] },
): PromiseRegistry {
  let current = registry;
  for (const action of actions) {
    if (action.type === 'set_arrangement') {
      if (action.next && binding(action.next, structure.graph, structure.episodes) === 'unresolved')
        throw new Error('promise-arrangement/unresolved-target');
      current = changePromiseArrangement(
        current,
        action.arrangementId,
        action.expected ?? undefined,
        action.next ?? undefined,
      );
    } else if (action.type === 'author_control') {
      current = changePromiseAuthorControl(
        current,
        action.promiseId,
        action.expected,
        action.operation,
      ).registry;
    } else current = applyPromiseActions(current, [action]);
  }
  return current;
}

function equal(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) && Array.isArray(b))
    return a.length === b.length && a.every((row, index) => equal(row, b[index]));
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  return (
    Object.keys(left).length === Object.keys(right).length &&
    Object.keys(left).every((key) => Object.hasOwn(right, key) && equal(left[key], right[key]))
  );
}
function currentSource(qualification: SourceQualification, ref: SourceRef): boolean {
  const parsed = sourceQualificationSchema.safeParse(qualification);
  return (
    parsed.success &&
    qualification.status === 'current' &&
    qualification.expected !== undefined &&
    sameSourceIdentity(qualification.expected, ref) &&
    sameSourceRevision(qualification.expected, ref)
  );
}
function currentDerived(qualification: DerivedQualification, work: SourceRef['work']): boolean {
  return (
    derivedQualificationSchema.safeParse(qualification).success &&
    qualification.status === 'current' &&
    qualification.expected !== undefined &&
    sameSourceRevision(qualification.expected, qualification.product) &&
    qualification.product.work.namespace === 'project' &&
    equal(qualification.product.work, work) &&
    qualification.dependencies.every(
      (row) =>
        (row.ref.work.namespace === 'global' || equal(row.ref.work, work)) &&
        currentSource(row.qualification, row.ref),
    )
  );
}
function dependsOn(qualification: DerivedQualification, ref: SourceRef): boolean {
  return qualification.dependencies.some(
    (row) => sameSourceIdentity(row.ref, ref) && sameSourceRevision(row.ref, ref),
  );
}
function currentEventTime(
  fact: PromiseOccurrenceFact,
  scope: NativeReadContext,
  work: SourceRef['work'],
): boolean {
  const time = fact.eventTime,
    qualification = time.qualification;
  if (!qualification || !currentDerived(qualification, work)) return false;
  if (scope.t.kind === 'ordinal-bound') return true;
  if (
    scope.t.kind !== 'actual-ordinal-bound' ||
    time.bound?.kind !== 'actual-ordinal-bound' ||
    !time.source
  )
    return false;
  return (
    time.bound.point === scope.t.point &&
    sameReadOrdinalDomain(time.bound.ordinalDomainRef, scope.t.ordinalDomainRef) &&
    publishedSourceSpanSchema.safeParse(time.source).success &&
    sameSourceIdentity(qualification.product, fact.publication.product) &&
    sameSourceRevision(qualification.product, fact.publication.product) &&
    dependsOn(qualification, scope.t.ordinalDomainRef.registrationSource) &&
    dependsOn(qualification, time.source.sourceRef)
  );
}
function binding(
  plan: PromiseArrangement,
  graph: SceneGraph,
  episodes: readonly EpisodeOutline[],
): PromiseBinding {
  if (!episodes.some((row) => row.id === plan.episodeId)) return 'unresolved';
  if (!plan.sceneRef) return 'chapter-only';
  const scene = graph.nodes.find((row) => row.id === plan.sceneRef);
  return scene && isSceneInEpisode(scene, plan.episodeId) ? 'bound' : 'unresolved';
}

/** Bounded accepted observations disclose only the published Promise identity,
 * never its author definition, controls or plans. The native capture qualifies
 * H/POV and publication; this projection grants no coverage or semantic verdict. */
export function projectAcceptedPromiseOccurrences(raw: {
  captureId: string;
  contextSha256: string;
  scope: NativeReadContext;
  documentSource: CapturedSource;
  occurrences: PromiseOccurrenceFact[];
}) {
  const input = structuredClone(raw);
  const { scope, documentSource } = input;
  const basisRefs: SourceRef[] = [];
  const entries: {
    subject: { id: string };
    occurrences: PromiseOccurrence[];
    progress: PromiseProjectedEntry['progress'];
  }[] = [];
  const gaps = new Set([
    'promise-author-definitions-unavailable',
    'actual-coverage-incomplete',
    'semantic-unverified',
  ]);
  const addBasis = (ref: SourceRef) => {
    if (!basisRefs.some((row) => sameSourceIdentity(row, ref) && sameSourceRevision(row, ref)))
      basisRefs.push(ref);
  };
  if (
    scope.contextSha256 !== input.contextSha256 ||
    scope.t.kind !== 'actual-ordinal-bound' ||
    scope.h.kind !== 'chapter-bounded' ||
    scope.pov.kind !== 'author' ||
    documentSource.ref.work.namespace !== 'project' ||
    documentSource.ref.work.workId !== scope.workId ||
    !currentSource(documentSource.qualification, documentSource.ref)
  ) {
    return {
      availability: 'unavailable' as const,
      entries,
      basisRefs,
      gaps: ['capture-unavailable'],
    };
  }
  for (const fact of input.occurrences) {
    const parsed = promiseOccurrenceSchema.safeParse(fact.publishedOccurrence);
    if (!parsed.success) {
      gaps.add('occurrence-ineligible');
      continue;
    }
    const row = parsed.data,
      ordinal = scope.presentationOrder.orderedEpisodeIds.indexOf(row.episodeId);
    const h = chapterReadEligibility(scope.h, ordinal);
    if (
      fact.captureId !== input.captureId ||
      fact.contextSha256 !== input.contextSha256 ||
      row.id !== fact.occurrenceId ||
      ordinal < 0 ||
      !h.eligible ||
      h.targetPreEdit ||
      fact.locator !== 'exact' ||
      fact.disclosure !== 'included' ||
      !publishedSourceSpanSchema.safeParse(row.groundingRef).success ||
      row.groundingRef.episodeId !== row.episodeId ||
      !equal(row.groundingRef.sourceRef.work, documentSource.ref.work) ||
      !currentSource(fact.source, row.groundingRef.sourceRef) ||
      !currentDerived(fact.publication, documentSource.ref.work) ||
      !currentDerived(fact.accepted.qualification, documentSource.ref.work) ||
      !sameSourceIdentity(fact.publication.product, fact.accepted.qualification.product) ||
      !sameSourceRevision(fact.publication.product, fact.accepted.qualification.product) ||
      !dependsOn(fact.publication, documentSource.ref) ||
      !dependsOn(fact.publication, row.groundingRef.sourceRef) ||
      !dependsOn(fact.accepted.qualification, row.groundingRef.sourceRef) ||
      fact.accepted.kind !== row.kind ||
      !equal(fact.accepted.semanticClaim, row.semanticClaim) ||
      !row.semanticClaim.basisRefs.every((ref) => dependsOn(fact.accepted.qualification, ref))
    ) {
      gaps.add('occurrence-ineligible');
      continue;
    }
    if (fact.eventTime.status === 'excluded') continue;
    if (
      fact.eventTime.status !== 'included' ||
      !currentEventTime(fact, scope, documentSource.ref.work)
    ) {
      gaps.add('actual-event-time-unqualified');
      continue;
    }
    let entry = entries.find((entry) => entry.subject.id === row.promiseId);
    if (!entry) {
      entry = {
        subject: { id: row.promiseId },
        occurrences: [],
        progress: {
          stage: 'unknown',
          fulfillment: 'unknown',
          supportOccurrenceIds: [],
          coverage: 'unknown',
          extent: 'lower-bound',
        },
      };
      entries.push(entry);
    }
    entry.occurrences.push(row);
    addBasis(row.groundingRef.sourceRef);
    for (const qualification of [
      fact.publication,
      fact.accepted.qualification,
      fact.eventTime.qualification!,
    ]) {
      addBasis(qualification.product);
      for (const dependency of qualification.dependencies) addBasis(dependency.ref);
    }
  }
  for (const entry of entries) {
    entry.occurrences.sort(
      (a, b) =>
        scope.presentationOrder.orderedEpisodeIds.indexOf(a.episodeId) -
          scope.presentationOrder.orderedEpisodeIds.indexOf(b.episodeId) ||
        a.groundingRef.span.bodyStart - b.groundingRef.span.bodyStart ||
        a.id.localeCompare(b.id),
    );
    entry.progress.stage = promiseProgressStage(entry.occurrences, 'unknown', false);
  }
  return { availability: 'available' as const, entries, basisRefs, gaps: [...gaps] };
}

function promiseProgressStage(
  actual: PromiseOccurrence[],
  fulfillment: PromiseProjectedEntry['progress']['fulfillment'],
  complete: boolean,
): PromiseProjectedEntry['progress']['stage'] {
  if (fulfillment === 'fulfills') return 'paid_off';
  if (actual.some((row) => row.kind === 'advance' || row.kind === 'setback')) return 'echoed';
  if (actual.some((row) => row.kind === 'plant')) return 'planted';
  return complete && actual.length === 0 ? 'unplanted' : 'unknown';
}

export function projectPromises(
  raw: PromiseReadonly<PromiseProjectionInput>,
): PromiseReadonly<PromiseProjection> {
  // Detached output and working values: changing the result can never change a captured input.
  const input = structuredClone(raw) as PromiseProjectionInput;
  const output: PromiseProjection = {
    captureId: input.captureId,
    availability: 'unavailable',
    basisRefs: [],
    entries: [],
    coverage: [],
    latestAttempt: input.latestAttempt,
    omittedEligible: 0,
    gaps: [],
  };
  if (
    input.scope.status !== 'qualified' ||
    input.scope.context.contextSha256 !== input.contextSha256
  ) {
    output.gaps.push('capture-unavailable');
    return output;
  }
  const scope = input.scope.context;
  output.scope = scope;
  const stamp = (fact: CaptureFact) =>
    fact.captureId === input.captureId && fact.contextSha256 === input.contextSha256;
  const ownSource = (value: CapturedSource) =>
    value.ref.work.namespace === 'project' &&
    value.ref.work.workId === scope.workId &&
    currentSource(value.qualification, value.ref);
  if (input.registry.status !== 'available') {
    output.availability = input.registry.status;
    output.gaps.push('registry-unavailable');
    return output;
  }
  const registrySource = input.registry.source;
  if (!ownSource(input.registry.source)) {
    output.gaps.push('registry-unavailable');
    return output;
  }
  const parsed = promiseRegistrySchema.safeParse(input.registry.value);
  if (!parsed.success) {
    output.availability = 'corrupt';
    output.gaps.push('registry-unavailable');
    return output;
  }
  if (
    !ownSource(input.structure.source) ||
    !sameSourceIdentity(input.structure.source.ref, input.registry.source.ref) ||
    !sameSourceRevision(input.structure.source.ref, input.registry.source.ref) ||
    !equal(
      scope.presentationOrder.orderedEpisodeIds,
      [...input.structure.episodes].sort((a, b) => a.index - b.index).map((row) => row.id),
    )
  ) {
    output.gaps.push('structure-unavailable');
    return output;
  }
  if (
    !stamp(input.selection) ||
    !currentDerived(input.selection.qualification, registrySource.ref.work)
  ) {
    output.gaps.push('selection-unavailable');
    return output;
  }
  output.availability = 'available';
  const basisKeys = new Set<string>();
  const addBasis = (ref: SourceRef) => {
    const key = canonicalSourceRefJson(ref);
    if (!basisKeys.has(key)) {
      basisKeys.add(key);
      output.basisRefs.push(ref);
    }
  };
  const addDerivedBasis = (qualification: DerivedQualification) => {
    addBasis(qualification.product);
    for (const dependency of qualification.dependencies) addBasis(dependency.ref);
  };
  addBasis(input.registry.source.ref);
  addBasis(input.structure.source.ref);
  addDerivedBasis(input.selection.qualification);
  output.omittedEligible = input.selection.omittedEligible;
  const registry = parsed.data;
  const occurrenceRows = [...registry.occurrences];
  const occurrenceIds = new Set(occurrenceRows.map((row) => row.id));
  for (const fact of input.occurrences) {
    if (fact.publishedOccurrence === undefined) continue;
    const row = promiseOccurrenceSchema.safeParse(fact.publishedOccurrence);
    if (
      !stamp(fact) ||
      !row.success ||
      row.data.id !== fact.occurrenceId ||
      occurrenceIds.has(fact.occurrenceId) ||
      !publishedSourceSpanSchema.safeParse(row.data.groundingRef).success ||
      !registry.promises.some((subject) => subject.id === row.data.promiseId) ||
      !currentSource(fact.source, row.data.groundingRef.sourceRef) ||
      !currentDerived(fact.publication, registrySource.ref.work) ||
      !currentDerived(fact.accepted.qualification, registrySource.ref.work) ||
      !sameSourceIdentity(fact.publication.product, fact.accepted.qualification.product) ||
      !sameSourceRevision(fact.publication.product, fact.accepted.qualification.product) ||
      !dependsOn(fact.publication, registrySource.ref) ||
      !dependsOn(fact.publication, row.data.groundingRef.sourceRef) ||
      fact.accepted.kind !== row.data.kind ||
      !equal(fact.accepted.semanticClaim, row.data.semanticClaim)
    ) {
      output.availability = 'unavailable';
      output.gaps.push('occurrence-ineligible');
      return output;
    }
    occurrenceIds.add(row.data.id);
    occurrenceRows.push(row.data);
  }
  const plansAllowed = scope.h.kind === 'whole-book-author-plan' && scope.pov.kind === 'author';
  // Coverage facts describe the exact native scope/selection; partial/failed attempts never overwrite them here.
  const sets = input.coverage.filter(
    (row) =>
      stamp(row) &&
      currentDerived(row.qualification, registrySource.ref.work) &&
      (input.temporalMode !== 'as-of-t' ||
        scope.t.kind === 'ordinal-bound' ||
        (scope.t.kind === 'actual-ordinal-bound' &&
          dependsOn(row.qualification, scope.t.ordinalDomainRef.registrationSource))) &&
      row.promiseIds.every((id) => input.selection.promiseIds.includes(id)) &&
      row.ranges.length > 0 &&
      row.ranges.every((range) => {
        const h = chapterReadEligibility(
          scope.h,
          scope.presentationOrder.orderedEpisodeIds.indexOf(range.episodeId),
        );
        return (
          scope.presentationOrder.orderedEpisodeIds.includes(range.episodeId) &&
          h.eligible &&
          !h.targetPreEdit &&
          Number.isSafeInteger(range.bodyStart) &&
          Number.isSafeInteger(range.bodyEnd) &&
          range.bodyStart >= 0 &&
          range.bodyEnd >= range.bodyStart &&
          equal(range.sourceRef.work, registrySource.ref.work) &&
          dependsOn(row.qualification, range.sourceRef)
        );
      }) &&
      row.memberIds.every((id) =>
        occurrenceRows.some(
          (occurrence) =>
            occurrence.id === id &&
            occurrence.publicationSetId === row.publicationSetId &&
            row.promiseIds.includes(occurrence.promiseId) &&
            input.selection.promiseIds.includes(occurrence.promiseId) &&
            input.occurrences
              .filter((fact) => fact.occurrenceId === id && fact.publishedOccurrence !== undefined)
              .every(
                (fact) =>
                  sameSourceIdentity(row.qualification.product, fact.publication.product) &&
                  sameSourceRevision(row.qualification.product, fact.publication.product),
              ),
        ),
      ),
  );
  output.coverage = sets;
  for (const set of sets) {
    addDerivedBasis(set.qualification);
    for (const range of set.ranges) addBasis(range.sourceRef);
  }
  for (const subject of registry.promises.filter((row) =>
    input.selection.promiseIds.includes(row.id),
  )) {
    const ownSets = sets.filter((row) => row.promiseIds.includes(subject.id));
    const candidates = occurrenceRows
      .filter((row) => row.promiseId === subject.id)
      .filter((row) => {
        const ordinal = scope.presentationOrder.orderedEpisodeIds.indexOf(row.episodeId);
        const h = chapterReadEligibility(scope.h, ordinal);
        return ordinal >= 0 && h.eligible && !h.targetPreEdit;
      });
    const publicationProducts = new Map<string, SourceRef>();
    const actual = candidates.filter((row) => {
      const facts = input.occurrences.filter((fact) => fact.occurrenceId === row.id && stamp(fact));
      if (facts.length !== 1) return false;
      const fact = facts[0];
      const ordinal = scope.presentationOrder.orderedEpisodeIds.indexOf(row.episodeId);
      const h = chapterReadEligibility(scope.h, ordinal);
      if (ordinal < 0 || !h.eligible || h.targetPreEdit) return false;
      const published = ownSets.some(
        (set) =>
          sameSourceIdentity(set.qualification.product, fact.publication.product) &&
          sameSourceRevision(set.qualification.product, fact.publication.product) &&
          set.publicationSetId === row.publicationSetId &&
          set.memberIds.includes(row.id) &&
          set.ranges.some(
            (range) =>
              sameSourceIdentity(range.sourceRef, row.groundingRef.sourceRef) &&
              sameSourceRevision(range.sourceRef, row.groundingRef.sourceRef) &&
              range.episodeId === row.episodeId &&
              range.bodyStart <= row.groundingRef.span.bodyStart &&
              range.bodyEnd >= row.groundingRef.span.bodyEnd,
          ),
      );
      if (
        !published ||
        fact.locator !== 'exact' ||
        fact.disclosure !== 'included' ||
        !currentSource(fact.source, row.groundingRef.sourceRef) ||
        !currentDerived(fact.publication, registrySource.ref.work) ||
        !currentDerived(fact.accepted.qualification, registrySource.ref.work) ||
        fact.accepted.kind !== row.kind ||
        !dependsOn(fact.accepted.qualification, row.groundingRef.sourceRef) ||
        !equal(fact.accepted.semanticClaim, row.semanticClaim) ||
        !equal(row.groundingRef.sourceRef.work, registrySource.ref.work) ||
        !row.semanticClaim.basisRefs.every((ref) =>
          fact.accepted.qualification.dependencies.some(
            (dep) => sameSourceIdentity(dep.ref, ref) && sameSourceRevision(dep.ref, ref),
          ),
        )
      )
        return false;
      if (
        row.sceneRef &&
        binding({ ...row, id: row.id }, input.structure.graph, input.structure.episodes) !== 'bound'
      )
        return false;
      if (
        input.temporalMode === 'as-of-t' &&
        (fact.eventTime.status !== 'included' ||
          !currentEventTime(fact, scope, registrySource.ref.work))
      )
        return false;
      addBasis(row.groundingRef.sourceRef);
      addDerivedBasis(fact.publication);
      addDerivedBasis(fact.accepted.qualification);
      if (input.temporalMode === 'as-of-t' && fact.eventTime.qualification) {
        addDerivedBasis(fact.eventTime.qualification);
        if (fact.eventTime.source) addBasis(fact.eventTime.source.sourceRef);
      }
      publicationProducts.set(row.id, fact.publication.product);
      return true;
    });
    actual.sort(
      (a, b) =>
        scope.presentationOrder.orderedEpisodeIds.indexOf(a.episodeId) -
          scope.presentationOrder.orderedEpisodeIds.indexOf(b.episodeId) ||
        a.groundingRef.span.bodyStart - b.groundingRef.span.bodyStart ||
        a.id.localeCompare(b.id),
    );
    const ids = new Set(actual.map((row) => row.id));
    const completeSets = ownSets.filter(
      (set) =>
        set.completeness === 'complete' &&
        set.memberIds.every((id) => {
          const row = occurrenceRows.find((row) => row.id === id);
          return row?.promiseId !== subject.id || ids.has(id);
        }),
    );
    // A complete empty publication cannot certify observations from a different partial publication.
    const completelySupported = actual.every((row) =>
      completeSets.some(
        (set) =>
          publicationProducts.has(row.id) &&
          sameSourceIdentity(set.qualification.product, publicationProducts.get(row.id)!) &&
          sameSourceRevision(set.qualification.product, publicationProducts.get(row.id)!) &&
          set.publicationSetId === row.publicationSetId &&
          set.memberIds.includes(row.id) &&
          set.ranges.some(
            (range) =>
              sameSourceIdentity(range.sourceRef, row.groundingRef.sourceRef) &&
              sameSourceRevision(range.sourceRef, row.groundingRef.sourceRef) &&
              range.episodeId === row.episodeId &&
              range.bodyStart <= row.groundingRef.span.bodyStart &&
              range.bodyEnd >= row.groundingRef.span.bodyEnd,
          ),
      ),
    );
    const publishedCandidatesAdmitted = candidates.every((row) =>
      input.occurrences.some(
        (fact) => fact.occurrenceId === row.id && fact.publishedOccurrence !== undefined,
      )
        ? ids.has(row.id)
        : !ownSets.some((set) => set.memberIds.includes(row.id)) || ids.has(row.id),
    );
    const coverage =
      completeSets.length > 0 && completelySupported && publishedCandidatesAdmitted
        ? 'complete'
        : ownSets.length
          ? 'incomplete'
          : 'unknown';
    const semantics = input.semantics.filter(
      (row) =>
        row.promiseId === subject.id &&
        stamp(row) &&
        currentDerived(row.qualification, registrySource.ref.work),
    );
    const semantic = semantics.length === 1 ? semantics[0] : undefined;
    const supported =
      semantic &&
      dependsOn(semantic.qualification, registrySource.ref) &&
      (semantic.conclusion !== 'partial' || semantic.supportOccurrenceIds.length > 0) &&
      semantic.supportOccurrenceIds.every((id) => ids.has(id)) &&
      semantic.supportOccurrenceIds.every((id) => {
        const row = actual.find((row) => row.id === id);
        return (
          row &&
          semantic.qualification.dependencies.some(
            (dep) =>
              sameSourceIdentity(dep.ref, row.groundingRef.sourceRef) &&
              sameSourceRevision(dep.ref, row.groundingRef.sourceRef),
          )
        );
      });
    let fulfillment: PromiseProjectedEntry['progress']['fulfillment'] = 'unknown';
    if (supported) {
      addDerivedBasis(semantic.qualification);
      if (semantic.unresolvedContradictionIds.length || semantic.conclusion === 'conflicted')
        fulfillment = 'conflicted';
      else if (semantic.conclusion === 'partial' || semantic.conclusion === 'undetermined')
        fulfillment = semantic.conclusion;
      else if (
        semantic.completeness === 'complete' &&
        coverage === 'complete' &&
        (semantic.conclusion !== 'fulfills' || semantic.supportOccurrenceIds.length > 0)
      )
        fulfillment = semantic.conclusion;
    }
    const stage = promiseProgressStage(actual, fulfillment, coverage === 'complete');
    let disposition: PromiseWorkDisposition =
      subject.status === 'abandoned'
        ? 'abandoned'
        : subject.status === 'fulfilled'
          ? subject.statusOrigin === 'author'
            ? 'manual-closed'
            : 'legacy-closure-unverified'
          : subject.paused
            ? 'paused'
            : 'active';
    if (disposition === 'active' && subject.autoFulfill && fulfillment === 'fulfills')
      disposition = 'automatic-fulfilled';
    const arrangements = plansAllowed
      ? registry.arrangements
          .filter((row) => row.promiseId === subject.id)
          .map((arrangement) => ({
            arrangement,
            binding: binding(arrangement, input.structure.graph, input.structure.episodes),
          }))
      : [];
    const candidate = input.selection.unresolved.find((row) => row.promiseId === subject.id);
    const arrangementLinks = actual.flatMap((row) =>
      row.arrangementId === undefined
        ? []
        : [
            {
              occurrenceId: row.id,
              arrangementId: row.arrangementId,
              status: registry.arrangements.some((plan) => plan.id === row.arrangementId)
                ? ('present' as const)
                : ('unresolved' as const),
            },
          ],
    );
    const visibleSubject = { ...subject };
    if (!plansAllowed) {
      delete visibleSubject.payoffExpectation;
      delete visibleSubject.notes;
    }
    output.entries.push({
      subject: visibleSubject,
      disposition,
      arrangements,
      occurrences: actual,
      arrangementLinks,
      progress: {
        stage,
        fulfillment,
        supportOccurrenceIds: supported ? semantic.supportOccurrenceIds : [],
        coverage,
        extent: coverage === 'complete' ? 'complete' : actual.length ? 'lower-bound' : 'unknown',
      },
      ...(candidate &&
      disposition === 'active' &&
      fulfillment !== 'fulfills' &&
      !arrangements.some((row) => row.arrangement.episodeId === scope.target.episodeId)
        ? { unresolvedCandidate: { reason: candidate.reason } }
        : {}),
    });
    if (coverage !== 'complete') output.gaps.push('actual-coverage-incomplete');
    if (actual.length !== candidates.length) output.gaps.push('occurrence-ineligible');
    if (!supported || fulfillment === 'unknown') output.gaps.push('semantic-unverified');
  }
  output.gaps = [...new Set(output.gaps)];
  return output;
}
