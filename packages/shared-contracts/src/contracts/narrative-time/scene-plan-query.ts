import type { SceneGraph } from '../creativeFields/sceneGraph';
import type { SourceRef } from '../source-lifecycle';
import { durationTicks, elapsedTicks, shiftAnchor } from './arithmetic';
import { compileCalendar } from './calendar';
import type { CalendarDate } from './calendar-definition';
import { MAX_SOLVER_CONSTRAINTS, solveConstraints } from './constraints';
import type { ConstraintProblem, SolverResult } from './constraints';
import { integerCoordinate, mapCoordinate } from './mapping';
import type { DomainMapping, MappedCoordinate } from './mapping';
import { resolveSceneTimePlan, toEngineAnchor, toEngineCalendar } from './scene-plan';
import type {
  AuthorAnchor,
  AuthorCalendar,
  AuthorTimePlan,
  ResolvedSceneTimePlan,
} from './scene-plan';
import type {
  AuthorQueryMapping,
  ScenePlanTimeEndpoint,
  ScenePlanTimeQuery,
  ScenePlanTimeQuestion,
  ScenePlanTimeTarget,
} from './scene-plan-query-contract';
import { fail, sameDomain, serialInteger, withinEnvelope } from './value';
import type { AnchorValue, CalendarRef, FailureCode, Result } from './value';

type WorkDomain = AuthorAnchor['domain'];
type AnchorRef = { anchorId: string; revision: string };
type SceneBasis = {
  sceneId: string;
  storyTime: number;
  storyTimeLabel?: string;
  presentationOrder: SceneGraph['nodes'][number]['presentationOrder'];
};
type SeedSource = { constraintId?: string; variableId: string; anchor: AuthorAnchor };
type AuthorSolverResult =
  | Exclude<SolverResult, { status: 'feasible' | 'unknown' }>
  | (Omit<Extract<SolverResult, { status: 'feasible' | 'unknown' }>, 'domain'> & {
      domain: WorkDomain | null;
    });
type CoordinateKey = 'exact' | 'lower' | 'upper';
type AuthorMappedCoordinate = Omit<MappedCoordinate, 'domain'> & { domain: WorkDomain };
type MappingBasis = {
  interpretation: 'author-hypothesis';
  mappedEndpoint: 'from';
  targetDomain: WorkDomain;
  mapping: AuthorQueryMapping;
  coordinates: Partial<Record<CoordinateKey, AuthorMappedCoordinate>>;
};
type CorrelationBasis = {
  kind: 'same-effective-endpoint' | 'shared-anchor-fixed-offset';
  anchor: AnchorRef;
  domain: WorkDomain;
  fromOffsetTicks?: string;
  toOffsetTicks?: string;
};
/** Derived values intentionally have no new anchorId/revision. Only basis.anchor is a
 * stored anchor; its unchanged value and revision remain visible alongside the preview. */
export interface EffectiveAuthorTimeEndpoint {
  interpretation: 'author-intent';
  derived: boolean;
  status: AnchorValue['kind'] | FailureCode;
  domain?: WorkDomain;
  value?: AnchorValue;
  reason?: string;
  basis: {
    carrierRevision?: string;
    plan?: AuthorTimePlan;
    anchorReference?: AnchorRef;
    anchor?: AuthorAnchor;
    calendar?: AuthorCalendar;
    scene?: SceneBasis;
    selection?: ScenePlanTimeEndpoint;
  };
}
export type EffectiveAuthorPlanTiming =
  | { kind: 'point'; at: EffectiveAuthorTimeEndpoint }
  | { kind: 'interval'; start: EffectiveAuthorTimeEndpoint; end: EffectiveAuthorTimeEndpoint };
type CompactEndpoint = Pick<
  EffectiveAuthorTimeEndpoint,
  'interpretation' | 'derived' | 'status' | 'domain'
> & {
  value?: Exclude<AnchorValue, { kind: 'unknown' }> | { kind: 'unknown' };
  precisionBasis: {
    anchor?: AuthorAnchor['original']['precision'];
    plan?: AuthorTimePlan['original']['precision'];
    relative?: AuthorTimePlan['original']['precision'];
  };
  sourceRefs: {
    carrierRevision?: string;
    plan?: { planId: string; revision: string };
    anchor?: AnchorRef;
    calendar?: CalendarRef;
  };
};
type CompactTiming =
  | { kind: 'point'; at: CompactEndpoint }
  | { kind: 'interval'; start: CompactEndpoint; end: CompactEndpoint };
type CompactResolution = {
  status: 'resolved-compact';
  projection: 'compact';
  outcome: 'resolved' | 'unknown';
  target: ScenePlanTimeTarget;
  carrierRevision?: string;
  plan?: { planId: string; revision: string; kind: AuthorTimePlan['kind'] };
  effective?: CompactTiming;
  scene?: Omit<SceneBasis, 'storyTimeLabel'>;
  omittedFields: string[];
};
type QueryGraph = Pick<SceneGraph, 'nodes' | 'narrativeTime'>;
type TimingCache = Map<string, EffectiveAuthorPlanTiming>;
export type ScenePlanTimeAnswer =
  | {
      status: 'resolved';
      carrierRevision: string;
      material: ResolvedSceneTimePlan;
      effective: EffectiveAuthorPlanTiming;
      scene?: SceneBasis;
    }
  | {
      status: 'difference';
      domain: WorkDomain;
      from: AuthorAnchor;
      to: AuthorAnchor;
      elapsed: AnchorValue;
      unit: 'tick';
      relation: 'before' | 'after' | 'simultaneous' | 'undetermined';
      mappingBasis?: MappingBasis;
      correlationBasis?: CorrelationBasis;
    }
  | {
      status: 'endpoint-difference';
      interpretation: 'author-intent';
      from: EffectiveAuthorTimeEndpoint;
      to: EffectiveAuthorTimeEndpoint;
      domain?: WorkDomain;
      elapsed: AnchorValue;
      unit: 'tick';
      relation: 'before' | 'after' | 'simultaneous' | 'undetermined';
      limitation?: FailureCode;
      mappingBasis?: MappingBasis;
      correlationBasis?: CorrelationBasis;
    }
  | CompactResolution
  | {
      status: 'solved';
      carrierRevision: string;
      domain: WorkDomain | null;
      solution: AuthorSolverResult;
      constraints: ConstraintProblem['constraints'];
      anchorSources: SeedSource[];
    }
  | {
      status: 'calendar';
      calendar: CalendarRef;
      domain: WorkDomain;
      date: CalendarDate;
      tick: string;
    }
  | {
      status: 'converted';
      anchor: AuthorAnchor;
      calendar: CalendarRef;
      domain: WorkDomain;
      precision: 'exact' | 'approximate';
      coordinates: Partial<Record<CoordinateKey, AuthorMappedCoordinate>>;
      date?: CalendarDate;
      dateUnavailable?: string;
    }
  | { status: 'unknown'; reason: string; scene?: SceneBasis }
  | {
      status: 'unavailable';
      reason: string;
      requiredInterface:
        | { tool: 'query_world_state'; params: { subjectId: string }; requires: string[] }
        | { tool: 'query_cognition'; params: { characterSubjectId: string }; requires: string[] };
    };
export type ScenePlanTimeQueryResult =
  | { ok: true; value: ScenePlanTimeAnswer }
  | { ok: false; code: FailureCode | 'cancelled' | 'wrong-work'; message: string };
type QueryFailure = Extract<ScenePlanTimeQueryResult, { ok: false }>;
const refused = (code: QueryFailure['code'], message: string): QueryFailure => ({
  ok: false,
  code,
  message,
});
const answered = (value: ScenePlanTimeAnswer): ScenePlanTimeQueryResult => ({
  ok: true,
  value: structuredClone(value),
});

/** Admit the complete model-facing JSON with the unchanged default limits. Document or
 * query-input admission does not prove this result fits; basis is never stripped or sliced. */
export function serializeScenePlanTimeQueryOutput(input: {
  sourceBasis: SourceRef;
  interpretation: 'author-intent';
  answer: ScenePlanTimeAnswer;
}): Result<string> {
  const payload = {
    sourceBasis: input.sourceBasis,
    interpretation: input.interpretation,
    answer: input.answer,
  };
  if (!withinEnvelope(payload))
    return fail('range', 'Author time query exceeds the existing complete-result envelope');
  const text = JSON.stringify(payload, null, 2);
  if (!withinEnvelope(text))
    return fail('range', 'Author time query exceeds the existing complete-text limit');
  return { ok: true, value: text };
}

/** Pure query over a validated, locked capture. The shell parses the request/document once;
 * this function never loads, saves, requalifies a source or derives facts from H/T/POV. */
export function queryScenePlanTime(
  graph: QueryGraph,
  request: ScenePlanTimeQuery,
  options: { signal?: AbortSignal } = {},
): ScenePlanTimeQueryResult {
  if (options.signal?.aborted) return refused('cancelled', 'Time query was cancelled');
  const carrier = graph.narrativeTime;
  if (carrier && carrier.workId !== request.workId)
    return refused('wrong-work', 'Author plans belong to another work');
  const question = request.query;
  const queryMappings = 'mappings' in question ? (question.mappings ?? []) : [];
  const mappingIds = new Set<string>();
  for (const mapping of queryMappings) {
    if (mapping.from.workId !== request.workId || mapping.to.workId !== request.workId)
      return refused('wrong-work', 'Mapping belongs to another work');
    if (mappingIds.has(mapping.mappingId)) return refused('invalid-input', 'Duplicate mapping ID');
    mappingIds.add(mapping.mappingId);
  }
  // Explicit upstream interfaces, with no invented mapping from plan ticks to legacy storyTime.
  if (question.kind === 'actual-world' || question.kind === 'character-knowledge') {
    return answered({
      status: 'unavailable',
      reason: 'Author intent does not establish actual events or character knowledge',
      requiredInterface:
        question.kind === 'actual-world'
          ? {
              tool: 'query_world_state',
              params: { subjectId: question.subjectId },
              requires: [
                'host-qualified H/T/POV and current source evidence',
                'explicit upstream storyTime; no plan-tick conversion is established',
              ],
            }
          : {
              tool: 'query_cognition',
              params: { characterSubjectId: question.characterSubjectId },
              requires: [
                'host-qualified H/T/POV and current cognition evidence',
                'explicit upstream storyTime; no plan-tick conversion is established',
              ],
            },
    });
  }
  const timingCache: TimingCache = new Map();
  if (question.kind === 'resolve') {
    const result = resolveAuthorTarget(graph, question.target, timingCache);
    if (options.signal?.aborted) return refused('cancelled', 'Time query was cancelled');
    return result.ok && question.projection === 'compact'
      ? answered(compactResolution(result.value, question.target))
      : result;
  }
  if (question.kind === 'endpoint-difference') {
    const from = selectAuthorEndpoint(graph, question.from, timingCache);
    if (!from.ok) return from;
    if (options.signal?.aborted) return refused('cancelled', 'Time query was cancelled');
    const to = selectAuthorEndpoint(graph, question.to, timingCache);
    if (!to.ok) return to;
    if (options.signal?.aborted) return refused('cancelled', 'Time query was cancelled');
    const a = from.value,
      b = to.value;
    const unavailable = [a, b].find(
      (endpoint) =>
        endpoint.status !== 'exact' &&
        endpoint.status !== 'approximate' &&
        endpoint.status !== 'unknown',
    );
    const unknown: AnchorValue = {
      kind: 'unknown',
      reason: unavailable?.reason ?? 'At least one effective endpoint is unknown or missing',
    };
    if (
      unavailable ||
      !a.value ||
      !b.value ||
      !a.basis.anchor ||
      !b.basis.anchor ||
      !a.domain ||
      !b.domain
    ) {
      return answered({
        status: 'endpoint-difference',
        interpretation: 'author-intent',
        from: a,
        to: b,
        elapsed: unknown,
        unit: 'tick',
        relation: 'undetermined',
        ...(unavailable ? { limitation: unavailable.status as FailureCode } : {}),
      });
    }
    const correlation = correlatedElapsed(a, b);
    if (correlation && !correlation.ok) return correlation;
    const comparison = compareAuthorValues(
      a.basis.anchor,
      a.value,
      b.basis.anchor,
      b.value,
      queryMappings,
      options.signal,
      correlation?.ok ? correlation.value : undefined,
    );
    if (!comparison.ok) return comparison;
    return answered({
      status: 'endpoint-difference',
      interpretation: 'author-intent',
      from: a,
      to: b,
      ...comparison.value,
      unit: 'tick',
      relation: elapsedRelation(comparison.value.elapsed),
    });
  }
  if (!carrier) return answered({ status: 'unknown', reason: 'Work has no author time plans' });
  const anchors = new Map(carrier.anchors.map((anchor) => [anchor.anchorId, anchor]));
  const anchorAt = (ref: AnchorRef) => {
    const anchor = anchors.get(ref.anchorId);
    return anchor?.revision === ref.revision ? anchor : undefined;
  };
  if (question.kind === 'difference') {
    const from = anchorAt(question.from),
      to = anchorAt(question.to);
    if (!from || !to)
      return answered({
        status: 'unknown',
        reason: 'Anchor or requested anchor revision is missing',
      });
    const correlation = correlatedElapsed(
      previewAuthorEndpoint(question.from, [from], []),
      previewAuthorEndpoint(question.to, [to], []),
    );
    if (correlation && !correlation.ok) return correlation;
    const comparison = compareAuthorValues(
      from,
      from.value,
      to,
      to.value,
      queryMappings,
      options.signal,
      correlation?.ok ? correlation.value : undefined,
    );
    if (!comparison.ok) return comparison;
    return answered({
      status: 'difference',
      from,
      to,
      ...comparison.value,
      unit: 'tick',
      relation: elapsedRelation(comparison.value.elapsed),
    });
  }
  if (question.kind === 'solve')
    return solveAuthorQuery(question, carrier.revision, anchorAt, options.signal);
  const calendarRef = question.kind === 'convert' ? question.target : question.calendar;
  const calendar = carrier.calendars.find(
    (item) => item.calendarId === calendarRef.calendarId && item.revision === calendarRef.revision,
  );
  if (!calendar) return answered({ status: 'unknown', reason: 'Calendar revision is missing' });
  const engineCalendar = toEngineCalendar(calendar);
  const compiled = compileCalendar(engineCalendar);
  if (!compiled.ok) return compiled;
  if (options.signal?.aborted) return refused('cancelled', 'Time query was cancelled');
  if (question.kind === 'calendar-date') {
    const tick = compiled.value.toTick(question.date);
    return tick.ok
      ? answered({
          status: 'calendar',
          calendar: calendarRef,
          domain: calendar.domain,
          date: question.date,
          tick: tick.value,
        })
      : tick;
  }
  if (question.kind === 'calendar-tick') {
    const date = compiled.value.fromTick(question.tick);
    return date.ok
      ? answered({
          status: 'calendar',
          calendar: calendarRef,
          domain: calendar.domain,
          date: date.value,
          tick: question.tick,
        })
      : date;
  }
  const anchor = anchorAt(question.anchor);
  if (!anchor)
    return answered({
      status: 'unknown',
      reason: 'Anchor or requested anchor revision is missing',
    });
  if (anchor.original.precision === 'ordinal' || anchor.value.kind === 'unknown') {
    return answered({
      status: 'unknown',
      reason:
        anchor.value.kind === 'unknown'
          ? anchor.value.reason
          : 'Ordinal positions cannot be converted to dates',
    });
  }
  const mappings = toEngineMappings(question.mappings);
  const target = engineCalendar.domain;
  const engineAnchor = toEngineAnchor(anchor);
  const coordinates: Partial<Record<CoordinateKey, MappedCoordinate>> = {};
  const values: Partial<Record<CoordinateKey, string>> =
    anchor.value.kind === 'exact'
      ? { exact: anchor.value.tick }
      : { lower: anchor.value.lower, upper: anchor.value.upper };
  if (Object.values(values).every((tick) => tick === undefined)) {
    // An unbounded range still needs domain comparability. This probe is never returned
    // as a coordinate; known values each prove comparability in their single mapping call.
    const proof = mapCoordinate(
      { domain: engineAnchor.domain, tick: '0', quantum: anchor.value.quantum },
      target,
      mappings,
    );
    if (!proof.ok) return proof;
  }
  for (const key of ['exact', 'lower', 'upper'] as const) {
    const tick = values[key];
    if (tick === undefined) continue;
    if (options.signal?.aborted) return refused('cancelled', 'Time query was cancelled');
    const mapped = mapCoordinate(
      { domain: engineAnchor.domain, tick, quantum: anchor.value.quantum },
      target,
      mappings,
    );
    if (!mapped.ok) return mapped;
    coordinates[key] = mapped.value;
  }
  let date: CalendarDate | undefined;
  let dateUnavailable: string | undefined;
  if (coordinates.exact) {
    const integer = integerCoordinate(coordinates.exact);
    if (integer.ok) {
      const converted = compiled.value.fromTick(integer.value.tick);
      if (!converted.ok) return converted;
      date = converted.value;
    } else dateUnavailable = integer.code;
  } else {
    // Validate known bounds against the target calendar without claiming a point date.
    for (const coordinate of [coordinates.lower, coordinates.upper]) {
      if (!coordinate) continue;
      const integer = integerCoordinate(coordinate);
      if (integer.ok) {
        const valid = compiled.value.fromTick(integer.value.tick);
        if (!valid.ok) return valid;
      }
    }
  }
  const portableCoordinates: Partial<Record<CoordinateKey, AuthorMappedCoordinate>> = {};
  for (const key of ['exact', 'lower', 'upper'] as const) {
    const coordinate = coordinates[key];
    if (coordinate) portableCoordinates[key] = { ...coordinate, domain: calendar.domain };
  }
  return answered({
    status: 'converted',
    anchor,
    calendar: calendarRef,
    domain: calendar.domain,
    precision: anchor.value.kind,
    coordinates: portableCoordinates,
    ...(date ? { date } : {}),
    ...(dateUnavailable ? { dateUnavailable } : {}),
  });
}

function toEngineMappings(mappings: AuthorQueryMapping[]): DomainMapping[] {
  return mappings.map(({ from, to, ...mapping }) => ({
    ...mapping,
    from: { projectId: from.workId, domainId: from.domainId, revision: from.revision },
    to: { projectId: to.workId, domainId: to.domainId, revision: to.revision },
  }));
}

/** Map only the from endpoint into the to endpoint's existing domain. Fractions remain
 * supported by convert, but the unchanged elapsed engine requires integral ticks AND quantum. */
function mapElapsedValue(
  anchor: AuthorAnchor,
  value: AnchorValue,
  target: WorkDomain,
  mappings: AuthorQueryMapping[],
  signal?: AbortSignal,
): { ok: true; value: AnchorValue; basis: MappingBasis } | QueryFailure {
  const targetDomain = {
    projectId: target.workId,
    domainId: target.domainId,
    revision: target.revision,
  };
  const engineMappings = toEngineMappings(mappings);
  const known: Partial<Record<CoordinateKey, string>> =
    value.kind === 'exact'
      ? { exact: value.tick }
      : value.kind === 'approximate'
        ? { lower: value.lower, upper: value.upper }
        : {};
  const coordinates: MappingBasis['coordinates'] = {};
  const integers: Partial<Record<CoordinateKey, string>> = {};
  let quantum: string | undefined;
  let definition: AuthorQueryMapping | undefined;
  const keys = (['exact', 'lower', 'upper'] as const).filter((key) => known[key] !== undefined);
  // A proof probe for unknown/unbounded values is never returned as an observed coordinate.
  const probes: (CoordinateKey | undefined)[] = keys.length ? keys : [undefined];
  for (const key of probes) {
    if (signal?.aborted) return refused('cancelled', 'Time query was cancelled');
    const mapped = mapCoordinate(
      {
        domain: toEngineAnchor(anchor).domain,
        tick: key ? known[key] : '0',
        quantum: value.kind === 'unknown' ? '1' : value.quantum,
      },
      targetDomain,
      engineMappings,
    );
    if (!mapped.ok) return mapped;
    const mappingRef = mapped.value.mapping;
    definition = mappingRef
      ? mappings.find(
          (item) =>
            item.mappingId === mappingRef.mappingId && item.revision === mappingRef.revision,
        )
      : undefined;
    if (!definition)
      return refused(
        'incomparable',
        'Supply exactly one explicit mapping between these endpoint domain revisions',
      );
    if (value.kind === 'unknown') continue;
    const integer = integerCoordinate(mapped.value);
    if (!integer.ok)
      return refused(
        integer.code,
        integer.code === 'fractional'
          ? 'Elapsed comparison requires integral mapped ticks and quantum; choose a supported integral mapping. Use convert to inspect fractions; no rounding is applied.'
          : integer.message,
      );
    quantum = integer.value.quantum;
    if (key) {
      integers[key] = integer.value.tick;
      coordinates[key] = { ...mapped.value, domain: target };
    }
  }
  if (!definition) return refused('incomparable', 'An explicit endpoint mapping is required');
  const basis: MappingBasis = {
    interpretation: 'author-hypothesis',
    mappedEndpoint: 'from',
    targetDomain: target,
    mapping: definition,
    coordinates,
  };
  if (value.kind === 'unknown') return { ok: true, value, basis };
  if (!quantum) return refused('invalid-input', 'Mapped precision is missing');
  if (value.kind === 'exact') {
    if (integers.exact === undefined)
      return refused('invalid-input', 'Mapped exact coordinate is missing');
    return { ok: true, value: { kind: 'exact', tick: integers.exact, quantum }, basis };
  }
  return {
    ok: true,
    value: {
      kind: 'approximate',
      quantum,
      ...(integers.lower !== undefined ? { lower: integers.lower } : {}),
      ...(integers.upper !== undefined ? { upper: integers.upper } : {}),
    },
    basis,
  };
}

function compareAuthorValues(
  from: AuthorAnchor,
  fromValue: AnchorValue,
  to: AuthorAnchor,
  toValue: AnchorValue,
  mappings: AuthorQueryMapping[],
  signal?: AbortSignal,
  correlation?: { elapsed: AnchorValue; correlationBasis: CorrelationBasis },
):
  | {
      ok: true;
      value: {
        domain: WorkDomain;
        elapsed: AnchorValue;
        mappingBasis?: MappingBasis;
        correlationBasis?: CorrelationBasis;
      };
    }
  | QueryFailure {
  const a = toEngineAnchor(from),
    b = toEngineAnchor(to);
  const ordinal = from.original.precision === 'ordinal' || to.original.precision === 'ordinal';
  const unknown: AnchorValue = {
    kind: 'unknown',
    reason: 'Ordinal positions are not elapsed time',
  };
  let value = ordinal ? unknown : fromValue;
  let mappingBasis: MappingBasis | undefined;
  if (!sameDomain(a.domain, b.domain)) {
    const mapped = mapElapsedValue(from, value, to.domain, mappings, signal);
    if (!mapped.ok) return mapped;
    value = mapped.value;
    mappingBasis = mapped.basis;
  }
  // Temporary adapters are never serialized as new/revised anchors or saved to the graph.
  const elapsed =
    correlation && !mappingBasis && !ordinal
      ? { ok: true as const, value: correlation.elapsed }
      : elapsedTicks(
          { ...a, domain: b.domain, value },
          { ...b, value: ordinal ? unknown : toValue },
        );
  if (!elapsed.ok) return elapsed;
  return {
    ok: true,
    value: {
      domain: to.domain,
      elapsed: elapsed.value,
      ...(mappingBasis ? { mappingBasis } : {}),
      ...(correlation && !mappingBasis && !ordinal
        ? { correlationBasis: correlation.correlationBasis }
        : {}),
    },
  };
}

/** Correlation is proved by a single stored anchor identity, never by equal range bounds.
 * Exact fixed offsets share that uncertainty; prose qualifiers and calendar ambiguity do not. */
function correlatedElapsed(
  a: EffectiveAuthorTimeEndpoint,
  b: EffectiveAuthorTimeEndpoint,
): Result<{ elapsed: AnchorValue; correlationBasis: CorrelationBasis }> | undefined {
  const anchor = a.basis.anchor,
    other = b.basis.anchor;
  if (
    !anchor ||
    !other ||
    !a.value ||
    !b.value ||
    a.value.kind === 'unknown' ||
    b.value.kind === 'unknown' ||
    anchor.original.precision === 'ordinal' ||
    other.original.precision === 'ordinal' ||
    anchor.anchorId !== other.anchorId ||
    anchor.revision !== other.revision ||
    !sameDomain(toEngineAnchor(anchor).domain, toEngineAnchor(other).domain)
  )
    return undefined;
  const planA = a.basis.plan,
    planB = b.basis.plan;
  const samePlan =
    planA && planB && planA.planId === planB.planId && planA.revision === planB.revision;
  const offset = (endpoint: EffectiveAuthorTimeEndpoint): string | undefined => {
    const plan = endpoint.basis.plan;
    if (plan?.kind !== 'relative') return '0';
    if (
      plan.relative.offset.unit === 'month' ||
      plan.relative.offset.unit === 'year' ||
      !endpoint.basis.calendar
    )
      return undefined;
    const calendar = compileCalendar(toEngineCalendar(endpoint.basis.calendar));
    if (!calendar.ok) return undefined;
    const ticks = durationTicks(calendar.value, plan.relative.offset);
    return ticks.ok ? ticks.value : undefined;
  };
  const fromOffset = samePlan ? undefined : offset(a),
    toOffset = samePlan ? undefined : offset(b);
  let differenceTicks = 0n;
  if (!samePlan) {
    if (fromOffset === undefined || toOffset === undefined) return undefined;
    differenceTicks = BigInt(toOffset) - BigInt(fromOffset);
  }
  const tick = serialInteger(differenceTicks);
  if (!tick.ok) return tick;
  return {
    ok: true,
    value: {
      elapsed: { kind: 'exact', tick: tick.value, quantum: a.value.quantum },
      correlationBasis: {
        kind: samePlan ? 'same-effective-endpoint' : 'shared-anchor-fixed-offset',
        anchor: { anchorId: anchor.anchorId, revision: anchor.revision },
        domain: anchor.domain,
        ...(fromOffset !== undefined && toOffset !== undefined
          ? { fromOffsetTicks: fromOffset, toOffsetTicks: toOffset }
          : {}),
      },
    },
  };
}

function compactEndpoint(endpoint: EffectiveAuthorTimeEndpoint): CompactEndpoint {
  const { anchor, plan, calendar, anchorReference, carrierRevision } = endpoint.basis;
  return {
    interpretation: endpoint.interpretation,
    derived: endpoint.derived,
    status: endpoint.status,
    ...(endpoint.domain ? { domain: endpoint.domain } : {}),
    ...(endpoint.value
      ? { value: endpoint.value.kind === 'unknown' ? { kind: 'unknown' as const } : endpoint.value }
      : {}),
    precisionBasis: {
      ...(anchor ? { anchor: anchor.original.precision } : {}),
      ...(plan ? { plan: plan.original.precision } : {}),
      ...(plan?.kind === 'relative' ? { relative: plan.relative.original.precision } : {}),
    },
    sourceRefs: {
      ...(carrierRevision ? { carrierRevision } : {}),
      ...(plan ? { plan: { planId: plan.planId, revision: plan.revision } } : {}),
      ...(anchorReference ? { anchor: anchorReference } : {}),
      ...(calendar
        ? { calendar: { calendarId: calendar.calendarId, revision: calendar.revision } }
        : anchor?.calendar
          ? { calendar: anchor.calendar }
          : {}),
    },
  };
}

/** Explicit caller-selected projection. Full remains the default and is never silently reduced. */
function compactResolution(
  answer: ScenePlanTimeAnswer,
  target: ScenePlanTimeTarget,
): CompactResolution {
  const scene =
    answer.status === 'resolved' || answer.status === 'unknown' ? answer.scene : undefined;
  const common = {
    status: 'resolved-compact' as const,
    projection: 'compact' as const,
    target,
    omittedFields: ['originals', 'calendarDefinitions', 'provenance', 'reasons', 'sceneLabels'],
    ...(scene
      ? {
          scene: {
            sceneId: scene.sceneId,
            storyTime: scene.storyTime,
            presentationOrder: scene.presentationOrder,
          },
        }
      : {}),
  };
  if (answer.status !== 'resolved') return { ...common, outcome: 'unknown' };
  const plan = answer.material.plan,
    timing = answer.effective;
  return {
    ...common,
    outcome: 'resolved',
    carrierRevision: answer.carrierRevision,
    plan: { planId: plan.planId, revision: plan.revision, kind: plan.kind },
    effective:
      timing.kind === 'point'
        ? { kind: 'point', at: compactEndpoint(timing.at) }
        : {
            kind: 'interval',
            start: compactEndpoint(timing.start),
            end: compactEndpoint(timing.end),
          },
  };
}

function elapsedRelation(value: AnchorValue): 'before' | 'after' | 'simultaneous' | 'undetermined' {
  const lower =
    value.kind === 'exact' ? value.tick : value.kind === 'approximate' ? value.lower : undefined;
  const upper =
    value.kind === 'exact' ? value.tick : value.kind === 'approximate' ? value.upper : undefined;
  return lower !== undefined && BigInt(lower) > 0n
    ? 'before'
    : upper !== undefined && BigInt(upper) < 0n
      ? 'after'
      : lower === '0' && upper === '0'
        ? 'simultaneous'
        : 'undetermined';
}

function previewAuthorEndpoint(
  ref: AnchorRef,
  anchors: AuthorAnchor[],
  calendars: AuthorCalendar[],
  carrierRevision?: string,
  plan?: AuthorTimePlan,
): EffectiveAuthorTimeEndpoint {
  const anchor = anchors.find(
    (item) => item.anchorId === ref.anchorId && item.revision === ref.revision,
  );
  const calendarRef = anchor?.calendar;
  const calendar = calendarRef
    ? calendars.find(
        (item) =>
          item.calendarId === calendarRef.calendarId && item.revision === calendarRef.revision,
      )
    : undefined;
  const common = {
    interpretation: 'author-intent' as const,
    derived: plan?.kind === 'relative',
    ...(anchor ? { domain: anchor.domain } : {}),
    basis: {
      ...(carrierRevision ? { carrierRevision } : {}),
      ...(plan ? { plan } : {}),
      anchorReference: ref,
      ...(anchor ? { anchor } : {}),
      ...(calendar ? { calendar } : {}),
    },
  };
  if (!anchor)
    return {
      ...common,
      status: 'unknown',
      reason: 'Anchor or requested anchor revision is missing',
    };
  if (anchor.original.precision === 'ordinal') {
    return {
      ...common,
      status: 'unknown',
      value: { kind: 'unknown', reason: 'Ordinal positions are not elapsed time' },
    };
  }
  let value = anchor.value;
  if (plan?.kind === 'relative') {
    if (!anchor.calendar)
      return {
        ...common,
        status: 'unsupported',
        reason:
          'Relative offsets require an explicitly stored anchor calendar revision and unit definition',
      };
    if (!calendar)
      return { ...common, status: 'unknown', reason: 'The anchor calendar revision is missing' };
    const compiled = compileCalendar(toEngineCalendar(calendar));
    if (!compiled.ok) return { ...common, status: compiled.code, reason: compiled.message };
    // The engine alone interprets fixed versus calendar-relative units and uncertainty.
    // Its temporary shifted anchor is discarded: no new identity/revision is advertised.
    const shifted = shiftAnchor(compiled.value, toEngineAnchor(anchor), plan.relative.offset);
    if (!shifted.ok) return { ...common, status: shifted.code, reason: shifted.message };
    value = shifted.value.value;
    const precisions = [plan.original.precision, plan.relative.original.precision];
    if (
      precisions.some(
        (precision) =>
          precision === 'approximate' || precision === 'unknown' || precision === 'ordinal',
      )
    ) {
      value = {
        kind: 'unknown',
        reason:
          'Relative expression is approximate, unknown or ordinal; the nominal offset has no quantified uncertainty',
      };
    }
  }
  return {
    ...common,
    status: value.kind,
    value,
    ...(value.kind === 'unknown' ? { reason: value.reason } : {}),
  };
}

function resolveAuthorTarget(
  graph: QueryGraph,
  target: ScenePlanTimeTarget,
  cache: TimingCache,
): ScenePlanTimeQueryResult {
  let planId: string;
  let scene: SceneBasis | undefined;
  if (target.kind === 'scene') {
    const nodes = graph.nodes.filter((node) => node.id === target.sceneId);
    if (nodes.length > 1) return refused('invalid-input', 'Scene ID is duplicated');
    if (nodes.length === 0) return answered({ status: 'unknown', reason: 'Scene is missing' });
    const node = nodes[0];
    scene = {
      sceneId: node.id,
      storyTime: node.storyTime,
      presentationOrder: node.presentationOrder,
      ...(node.storyTimeLabel !== undefined ? { storyTimeLabel: node.storyTimeLabel } : {}),
    };
    if (!node.timePlanRef)
      return answered({
        status: 'unknown',
        reason: 'Scene has no author time plan; storyTime is ordinal only',
        scene,
      });
    planId = node.timePlanRef.planId;
  } else planId = target.planId;
  const carrier = graph.narrativeTime;
  const material = resolveSceneTimePlan(graph, { planId });
  if (!carrier || !material)
    return answered({
      status: 'unknown',
      reason: 'Author plan is missing',
      ...(scene ? { scene } : {}),
    });
  const key = JSON.stringify([material.plan.planId, material.plan.revision]);
  let effective = cache.get(key);
  if (!effective) {
    const plan = material.plan;
    const endpoint = (ref: AnchorRef) =>
      previewAuthorEndpoint(ref, material.anchors, material.calendars, carrier.revision, plan);
    effective =
      plan.kind === 'interval'
        ? { kind: 'interval', start: endpoint(plan.start), end: endpoint(plan.end) }
        : {
            kind: 'point',
            at: endpoint(plan.kind === 'point' ? plan.at : plan.relative.relativeTo),
          };
    cache.set(key, effective);
  }
  return answered({
    status: 'resolved',
    carrierRevision: carrier.revision,
    material,
    effective,
    ...(scene ? { scene } : {}),
  });
}

function selectAuthorEndpoint(
  graph: QueryGraph,
  selection: ScenePlanTimeEndpoint,
  cache: TimingCache,
): { ok: true; value: EffectiveAuthorTimeEndpoint } | QueryFailure {
  if (selection.kind === 'anchor') {
    const carrier = graph.narrativeTime;
    const endpoint = previewAuthorEndpoint(
      selection.anchor,
      carrier?.anchors ?? [],
      carrier?.calendars ?? [],
      carrier?.revision,
    );
    return { ok: true, value: { ...endpoint, basis: { ...endpoint.basis, selection } } };
  }
  const target: ScenePlanTimeTarget =
    selection.kind === 'scene'
      ? { kind: 'scene', sceneId: selection.sceneId }
      : { kind: 'plan', planId: selection.planId };
  const result = resolveAuthorTarget(graph, target, cache);
  if (!result.ok) return result;
  if (result.value.status !== 'resolved') {
    return {
      ok: true,
      value: {
        interpretation: 'author-intent',
        derived: false,
        status: 'unknown',
        reason:
          result.value.status === 'unknown'
            ? result.value.reason
            : 'Author endpoint is unavailable',
        basis: {
          selection,
          ...(result.value.status === 'unknown' && result.value.scene
            ? { scene: result.value.scene }
            : {}),
        },
      },
    };
  }
  const timing = result.value.effective;
  let endpoint: EffectiveAuthorTimeEndpoint;
  if (timing.kind === 'interval') {
    if (selection.endpoint !== 'start' && selection.endpoint !== 'end') {
      return refused('ambiguous', 'An interval requires an explicit start or end endpoint');
    }
    endpoint = timing[selection.endpoint];
  } else {
    if (selection.endpoint !== undefined && selection.endpoint !== 'at') {
      return refused('invalid-input', 'A point plan only supports the at endpoint');
    }
    endpoint = timing.at;
  }
  return {
    ok: true,
    value: {
      ...endpoint,
      basis: {
        ...endpoint.basis,
        selection,
        ...(result.value.scene ? { scene: result.value.scene } : {}),
      },
    },
  };
}

function solveAuthorQuery(
  question: Extract<ScenePlanTimeQuestion, { kind: 'solve' }>,
  carrierRevision: string,
  anchorAt: (ref: AnchorRef) => AuthorAnchor | undefined,
  signal?: AbortSignal,
): ScenePlanTimeQueryResult {
  const variables: ConstraintProblem['variables'] = [];
  const constraints = structuredClone(question.constraints);
  const ids = new Set<string>();
  for (const constraint of constraints) {
    if (ids.has(constraint.constraintId))
      return refused('invalid-input', 'Duplicate constraint ID');
    ids.add(constraint.constraintId);
  }
  const anchorSources: SeedSource[] = [];
  const variableIds = new Set<string>();
  const anchorRefs = new Set<string>();
  let domain: WorkDomain | undefined;
  let comparable = true;
  for (const variable of question.variables) {
    if (signal?.aborted) return refused('cancelled', 'Time query was cancelled');
    if (variableIds.has(variable.variableId))
      return refused('invalid-input', 'Duplicate variable ID');
    variableIds.add(variable.variableId);
    const anchor = anchorAt(variable.anchor);
    if (!anchor)
      return answered({
        status: 'unknown',
        reason: 'Anchor or requested anchor revision is missing',
      });
    const anchorKey = JSON.stringify([anchor.anchorId, anchor.revision]);
    if (anchorRefs.has(anchorKey))
      return refused('invalid-input', 'Use one solver variable per anchor revision');
    anchorRefs.add(anchorKey);
    domain ??= anchor.domain;
    const engineAnchor = toEngineAnchor(anchor);
    if (
      domain.workId !== anchor.domain.workId ||
      domain.domainId !== anchor.domain.domainId ||
      domain.revision !== anchor.domain.revision
    )
      comparable = false;
    variables.push({ variableId: variable.variableId, domain: engineAnchor.domain });
    const source: SeedSource = { variableId: variable.variableId, anchor };
    anchorSources.push(source);
    const value = anchor.value;
    if (anchor.original.precision === 'ordinal' || value.kind === 'unknown') continue;
    const min = value.kind === 'exact' ? value.tick : value.lower;
    const max = value.kind === 'exact' ? value.tick : value.upper;
    if (min === undefined && max === undefined) continue;
    let seed = anchorSources.length - 1;
    while (ids.has(`anchor:${seed}`)) seed++;
    const constraintId = `anchor:${seed}`;
    ids.add(constraintId);
    constraints.push({
      constraintId,
      from: null,
      to: variable.variableId,
      ...(min !== undefined ? { min } : {}),
      ...(max !== undefined ? { max } : {}),
    });
    source.constraintId = constraintId;
  }
  if (constraints.length > MAX_SOLVER_CONSTRAINTS)
    return refused(
      'range',
      'Query constraints plus anchor bounds exceed the existing solver limit',
    );
  if (!domain) return refused('invalid-input', 'A solver query needs an anchor variable');
  const solution = solveConstraints(
    { variables, constraints },
    { signal, ...(question.maxWork !== undefined ? { maxWork: question.maxWork } : {}) },
  );
  const resultDomain = comparable ? domain : null;
  // Coordinate results share one feasible/unknown union member; domain distinguishes
  // that member from every non-coordinate result without relying on status exclusion.
  const portableSolution: AuthorSolverResult =
    'domain' in solution ? { ...solution, domain: resultDomain } : solution;
  return answered({
    status: 'solved',
    carrierRevision,
    domain: resultDomain,
    solution: portableSolution,
    constraints,
    anchorSources,
  });
}
