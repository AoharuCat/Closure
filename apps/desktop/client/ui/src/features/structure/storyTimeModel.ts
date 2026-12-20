import {
  queryScenePlanTime,
  resolveSceneTimePlan,
  scenePlanChangeRequestSchema,
  sameSourceIdentity,
  sameSourceRevision,
  authorAnchorSchema,
  createAuthorGregorianCalendar,
  parseScenePlanTimeQuery,
  sceneNarrativeTimeSchema,
  type AuthorAnchor,
  type AuthorCalendar,
  type AuthorTimePlan,
  type EffectiveAuthorTimeEndpoint,
  type SceneGraph,
  type SceneNarrativeTime,
  type ScenePlanChangeInput,
  type SourceRef,
  type ScenePlanTimeQuestion,
} from '@closure/shared-contracts';
import { randomUUID } from '../../shared/util/id';

export type PlanChange = ScenePlanChangeInput['change'];
export type Precision = AuthorAnchor['original']['precision'];
export const precisions = authorAnchorSchema.shape.original.shape.precision.options;
export const calendarKey = (c: { calendarId: string; revision: string }) =>
  JSON.stringify([c.calendarId, c.revision]);
export const samePlanSource = (a: SourceRef, b: SourceRef) =>
  sameSourceIdentity(a, b) && sameSourceRevision(a, b);
export const newTimeId = randomUUID;
export function defaultAuthorCalendar(workId: string): AuthorCalendar {
  return createAuthorGregorianCalendar({ workId, domainId: 'story', revision: '1' });
}
export function emptyCarrier(workId: string): SceneNarrativeTime {
  return { workId, revision: newTimeId(), calendars: [], anchors: [], plans: [] };
}
type CalendarDate = Extract<ScenePlanTimeQuestion, { kind: 'calendar-date' }>['date'];
type CalendarResult<T> = { ok: true; value: T } | { ok: false; message: string };
/** UI adapter over the public author query. Calendar arithmetic stays in the existing engine.
 * Preview identities live only in this detached query; they are never saved or qualified as sources. */
export function calendarEngine(calendar: AuthorCalendar) {
  const carrier: SceneNarrativeTime = {
    workId: calendar.domain.workId,
    revision: 'ui-preview',
    calendars: [calendar],
    anchors: [],
    plans: [],
  };
  const query = (question: ScenePlanTimeQuestion, preview = carrier) => {
    const request = parseScenePlanTimeQuery({ workId: preview.workId, query: question });
    if (!request.ok) return request;
    const parsed = sceneNarrativeTimeSchema.safeParse(preview);
    if (!parsed.success) return { ok: false as const, message: parsed.error.issues[0].message };
    return queryScenePlanTime({ nodes: [], narrativeTime: parsed.data }, request.value);
  };
  const ref = { calendarId: calendar.calendarId, revision: calendar.revision };
  const fromTick = (tick: string): CalendarResult<CalendarDate> => {
    const result = query({ kind: 'calendar-tick', calendar: ref, tick });
    return result.ok && result.value.status === 'calendar'
      ? { ok: true, value: result.value.date }
      : { ok: false, message: result.ok ? 'Calendar date unavailable' : result.message };
  };
  const toTick = (date: CalendarDate): CalendarResult<string> => {
    const result = query({ kind: 'calendar-date', calendar: ref, date });
    return result.ok && result.value.status === 'calendar'
      ? { ok: true, value: result.value.tick }
      : { ok: false, message: result.ok ? 'Calendar date unavailable' : result.message };
  };
  const shifted = (tick: string, amount: string, unit: string): CalendarResult<string> => {
    const anchor: AuthorAnchor = {
      anchorId: 'ui-preview',
      revision: '1',
      domain: calendar.domain,
      calendar: ref,
      original: { text: '', unit: 'tick', precision: 'tick' },
      value: { kind: 'exact', tick, quantum: '1' },
    };
    const plan: AuthorTimePlan = {
      planId: 'ui-preview',
      revision: '1',
      kind: 'relative',
      provenance: { kind: 'author-plan' },
      original: anchor.original,
      relative: {
        relativeTo: { anchorId: anchor.anchorId, revision: anchor.revision },
        offset: { amount, unit },
        original: anchor.original,
      },
    };
    const result = query(
      { kind: 'resolve', target: { kind: 'plan', planId: plan.planId } },
      { ...carrier, anchors: [anchor], plans: [plan] },
    );
    if (!result.ok) return { ok: false, message: result.message };
    const endpoint =
      result.value.status === 'resolved' && result.value.effective.kind === 'point'
        ? result.value.effective.at
        : undefined;
    return endpoint?.value?.kind === 'exact'
      ? { ok: true, value: endpoint.value.tick }
      : { ok: false, message: endpoint?.reason ?? 'Calendar offset unavailable' };
  };
  return {
    fromTick,
    toTick,
    unitTicks: (unit: string): CalendarResult<bigint> => {
      if (unit === 'month' || unit === 'year') {
        return { ok: false, message: 'Calendar-relative units vary with the starting date' };
      }
      const result = shifted('0', '1', unit);
      return result.ok ? { ok: true, value: BigInt(result.value) } : result;
    },
    addCalendar: (
      date: CalendarDate,
      amount: string,
      unit: 'month' | 'year',
    ): CalendarResult<CalendarDate> => {
      const tick = toTick(date);
      if (!tick.ok) return tick;
      const result = shifted(tick.value, amount, unit);
      return result.ok ? fromTick(result.value) : result;
    },
  };
}
export function calendarUnits(calendar: AuthorCalendar) {
  return ['day', 'week', ...calendar.units.map((unit) => unit.unitId), 'tick'];
}
export type DateDraft = {
  year: string;
  segmentId: string;
  day: string;
  subday: string;
  unit: string;
};
const pickSubdayUnit = (cal: AuthorCalendar, subday: string) =>
  [...cal.units]
    .sort((a, b) => (BigInt(a.ticks) > BigInt(b.ticks) ? -1 : 1))
    .find((u) => BigInt(subday) % BigInt(u.ticks) === 0n);
export function dateDraft(calendar: AuthorCalendar | undefined, tick?: string): DateDraft {
  if (!calendar) return { year: '', segmentId: '', day: '', subday: tick ?? '', unit: 'tick' };
  if (tick === undefined)
    return {
      year: '',
      segmentId: calendar.segments[0]?.segmentId ?? '',
      day: '',
      subday: '',
      unit: 'day',
    };
  const result = calendarEngine(calendar).fromTick(tick);
  const date = result.ok
    ? result.value
    : { year: '', segmentId: calendar.segments[0]?.segmentId ?? '', day: '', subday: '' };
  const unit = date.subday === '' ? undefined : pickSubdayUnit(calendar, date.subday);
  return {
    ...date,
    day: date.day === '' ? '' : String(date.day),
    subday: unit ? String(BigInt(date.subday) / BigInt(unit.ticks)) : date.subday,
    unit: unit?.unitId ?? 'tick',
  };
}
export function dateTick(calendar: AuthorCalendar, draft: DateDraft): string {
  const engine = calendarEngine(calendar);
  const unit = engine.unitTicks(draft.unit);
  if (!unit.ok) throw new Error(unit.message);
  const subday = authorAnchorSchema.shape.value.options[0].shape.tick.parse(draft.subday);
  const result = engine.toTick({
    year: draft.year,
    segmentId: draft.segmentId,
    day: Number(draft.day),
    subday: String(BigInt(subday) * unit.value),
  });
  if (!result.ok) throw new Error(result.message);
  return result.value;
}
export function dateLabel(
  calendar: AuthorCalendar | undefined,
  tick: string,
  fmtUnit?: (u: string) => string,
): string {
  if (!calendar) return tick;
  const result = calendarEngine(calendar).fromTick(tick);
  if (!result.ok) return tick;
  const d = result.value;
  const segment = calendar.segments.find((s) => s.segmentId === d.segmentId)!;
  const unit = pickSubdayUnit(calendar, d.subday);
  const unitId = unit?.unitId ?? 'tick';
  return `${d.year} / ${segment.label} / ${d.day} · ${unit ? String(BigInt(d.subday) / BigInt(unit.ticks)) : d.subday} ${fmtUnit ? fmtUnit(unitId) : unitId}`;
}

export type EndpointDraft = {
  basis?: Pick<AuthorAnchor, 'domain' | 'calendar'>;
  kind: AuthorAnchor['value']['kind'];
  original: string;
  precision: Precision;
  unit: string;
  quantum: string;
  resolutionUnit: string;
  exact: DateDraft;
  lower: DateDraft;
  upper: DateDraft;
  hasLower: boolean;
  hasUpper: boolean;
  reason: string;
};
function endpointDraft(calendar: AuthorCalendar | undefined, anchor?: AuthorAnchor): EndpointDraft {
  const value = anchor?.value;
  const quantum =
    value && value.kind !== 'unknown' ? value.quantum : (calendar?.ticksPerDay ?? '1');
  const resolutionUnit =
    quantum === calendar?.ticksPerDay
      ? 'day'
      : quantum === '1'
        ? 'tick'
        : (calendar?.units.find((u) => u.ticks === quantum)?.unitId ?? 'stored');
  return {
    ...(anchor
      ? {
          basis: {
            domain: anchor.domain,
            ...(anchor.calendar ? { calendar: anchor.calendar } : {}),
          },
        }
      : {}),
    kind: value?.kind ?? 'exact',
    original: anchor?.original.text ?? '',
    precision: anchor?.original.precision ?? 'day',
    unit: anchor?.original.unit ?? 'day',
    quantum,
    resolutionUnit,
    exact: dateDraft(calendar, value?.kind === 'exact' ? value.tick : undefined),
    lower: dateDraft(calendar, value?.kind === 'approximate' ? value.lower : undefined),
    upper: dateDraft(calendar, value?.kind === 'approximate' ? value.upper : undefined),
    hasLower: value?.kind === 'approximate' && value.lower !== undefined,
    hasUpper: value?.kind === 'approximate' && value.upper !== undefined,
    reason: value?.kind === 'unknown' ? value.reason : '',
  };
}
export type PlanDraft = {
  planId: string;
  kind: AuthorTimePlan['kind'];
  calendar: string;
  original: string;
  precision: Precision;
  unit: string;
  start: EndpointDraft;
  end: EndpointDraft;
  relativeAnchor: string;
  amount: string;
  offsetUnit: string;
  hasDuration: boolean;
  durationAmount: string;
  durationUnit: string;
};
export function planDraft(graph: SceneGraph, sceneId: string, calendar: AuthorCalendar): PlanDraft {
  const node = graph.nodes.find((n) => n.id === sceneId);
  const resolved = resolveSceneTimePlan(graph, node?.timePlanRef);
  const plan = resolved?.plan;
  const find = (id?: string) => resolved?.anchors.find((a) => a.anchorId === id);
  const endpoint = (id?: string) => {
    const anchor = find(id);
    const ownCalendar = anchor
      ? resolved?.calendars.find(
          (c) => anchor.calendar && calendarKey(c) === calendarKey(anchor.calendar),
        )
      : calendar;
    return endpointDraft(ownCalendar, anchor);
  };
  const carriedCalendar =
    graph.narrativeTime?.calendars.some((item) => calendarKey(item) === calendarKey(calendar)) ===
    true;
  const sharedCalendar =
    carriedCalendar &&
    (!plan ||
      resolved?.anchors.every(
        (a) => a.calendar && calendarKey(a.calendar) === calendarKey(calendar),
      ));
  return {
    planId: plan?.planId ?? newTimeId(),
    kind: plan?.kind ?? 'point',
    calendar: sharedCalendar ? calendarKey(calendar) : '',
    original: plan?.original.text ?? '',
    precision: plan?.original.precision ?? 'day',
    unit: plan?.original.unit ?? 'day',
    start: endpoint(
      plan?.kind === 'point'
        ? plan.at.anchorId
        : plan?.kind === 'interval'
          ? plan.start.anchorId
          : undefined,
    ),
    end: endpoint(plan?.kind === 'interval' ? plan.end.anchorId : undefined),
    relativeAnchor: plan?.kind === 'relative' ? plan.relative.relativeTo.anchorId : '',
    amount: plan?.kind === 'relative' ? plan.relative.offset.amount : '1',
    offsetUnit: plan?.kind === 'relative' ? plan.relative.offset.unit : 'day',
    hasDuration: plan?.kind === 'interval' && !!plan.duration,
    durationAmount: plan?.kind === 'interval' ? (plan.duration?.amount ?? '') : '',
    durationUnit: plan?.kind === 'interval' ? (plan.duration?.unit ?? 'day') : 'day',
  };
}
export function planCalendar(graph: SceneGraph, sceneId: string): AuthorCalendar | undefined {
  const resolved = resolveSceneTimePlan(
    graph,
    graph.nodes.find((n) => n.id === sceneId)?.timePlanRef,
  );
  return resolved?.calendars[0] ?? graph.narrativeTime?.calendars[0];
}
function durationContradiction(
  carrier: SceneNarrativeTime,
  plan: Extract<AuthorTimePlan, { kind: 'interval' }>,
) {
  if (!plan.duration || plan.duration.unit === 'tick') return undefined;
  const start = carrier.anchors.find(
    (anchor) => anchor.anchorId === plan.start.anchorId && anchor.revision === plan.start.revision,
  );
  const end = carrier.anchors.find(
    (anchor) => anchor.anchorId === plan.end.anchorId && anchor.revision === plan.end.revision,
  );
  if (start?.value.kind !== 'exact' || end?.value.kind !== 'exact') return undefined;
  const compared = queryScenePlanTime(
    { nodes: [], narrativeTime: carrier },
    {
      workId: carrier.workId,
      query: {
        kind: 'difference',
        from: { anchorId: start.anchorId, revision: start.revision },
        to: { anchorId: end.anchorId, revision: end.revision },
      },
    },
  );
  if (
    !compared.ok ||
    compared.value.status !== 'difference' ||
    compared.value.elapsed.kind !== 'exact'
  )
    return undefined;
  const calendar = start.calendar
    ? carrier.calendars.find((item) => calendarKey(item) === calendarKey(start.calendar!))
    : undefined;
  if (!calendar) return undefined;
  const engine = calendarEngine(calendar);
  let expected: bigint | undefined;
  if (plan.duration.unit === 'month' || plan.duration.unit === 'year') {
    const startDate = engine.fromTick(start.value.tick);
    if (!startDate.ok) return undefined;
    const shifted = engine.addCalendar(startDate.value, plan.duration.amount, plan.duration.unit);
    if (!shifted.ok) return undefined;
    const shiftedTick = engine.toTick(shifted.value);
    if (!shiftedTick.ok) return undefined;
    expected = BigInt(shiftedTick.value) - BigInt(start.value.tick);
  } else {
    const unit = engine.unitTicks(plan.duration.unit);
    if (!unit.ok) return undefined;
    expected = unit.value * BigInt(plan.duration.amount);
  }
  const actual = BigInt(compared.value.elapsed.tick);
  return expected !== undefined && expected !== actual
    ? `Duration ${plan.duration.amount} ${plan.duration.unit} contradicts the exact interval endpoints`
    : undefined;
}
export function buildPlanChange(
  graph: SceneGraph,
  source: SourceRef,
  carrier: SceneNarrativeTime,
  sceneId: string,
  draft: PlanDraft,
): PlanChange {
  const next = structuredClone(carrier);
  const calendar = next.calendars.find((c) => calendarKey(c) === draft.calendar);
  const original = { text: draft.original, unit: draft.unit, precision: draft.precision };
  const anchor = (input: EndpointDraft) => {
    if (!input.basis && !calendar) throw new Error('Select a calendar before dating a plan');
    const ownCalendar = input.basis
      ? next.calendars.find(
          (c) => input.basis!.calendar && calendarKey(c) === calendarKey(input.basis!.calendar),
        )
      : calendar;
    const tick = (date: DateDraft) =>
      ownCalendar
        ? dateTick(ownCalendar, date)
        : authorAnchorSchema.shape.value.options[0].shape.tick.parse(date.subday);
    const value: AuthorAnchor['value'] =
      input.kind === 'unknown'
        ? { kind: 'unknown', reason: input.reason }
        : input.kind === 'exact'
          ? { kind: 'exact', tick: tick(input.exact), quantum: input.quantum }
          : {
              kind: 'approximate',
              quantum: input.quantum,
              ...(input.hasLower ? { lower: tick(input.lower) } : {}),
              ...(input.hasUpper ? { upper: tick(input.upper) } : {}),
            };
    const basis = input.basis ?? {
      domain: calendar!.domain,
      calendar: { calendarId: calendar!.calendarId, revision: calendar!.revision },
    };
    const a: AuthorAnchor = {
      anchorId: newTimeId(),
      revision: newTimeId(),
      ...basis,
      original: { text: input.original, precision: input.precision, unit: input.unit },
      value,
    };
    next.anchors.push(a);
    return { anchorId: a.anchorId, revision: a.revision };
  };
  const before = next.plans.find((p) => p.planId === draft.planId);
  const common = {
    planId: draft.planId,
    revision: newTimeId(),
    original,
    provenance: before?.provenance ?? { kind: 'author-plan' as const },
  };
  let plan: AuthorTimePlan;
  if (draft.kind === 'relative') {
    const target = next.anchors.find((a) => a.anchorId === draft.relativeAnchor);
    if (!target) throw new Error('Choose a reference time');
    const existingCombination =
      before?.kind === 'relative' &&
      before.relative.relativeTo.anchorId === target.anchorId &&
      before.relative.offset.unit === draft.offsetUnit;
    if (!existingCombination) {
      const targetCalendar = target.calendar
        ? next.calendars.find((calendar) => calendarKey(calendar) === calendarKey(target.calendar!))
        : undefined;
      if (!targetCalendar)
        throw new Error(
          'Relative offsets require the reference time to retain a calendar revision',
        );
      if (draft.offsetUnit !== 'month' && draft.offsetUnit !== 'year') {
        const unit = calendarEngine(targetCalendar).unitTicks(draft.offsetUnit);
        if (!unit.ok) throw new Error(unit.message);
      }
    }
    // The inner relative expression has its own precision and unit. Without separate
    // controls, outer edits must never promote or replace that uncertainty.
    const relativeOriginal = before?.kind === 'relative' ? before.relative.original : original;
    plan = {
      ...common,
      kind: 'relative',
      relative: {
        relativeTo: { anchorId: target.anchorId, revision: target.revision },
        offset: { amount: draft.amount, unit: draft.offsetUnit },
        original: relativeOriginal,
      },
    };
  } else if (draft.kind === 'point') plan = { ...common, kind: 'point', at: anchor(draft.start) };
  else
    plan = {
      ...common,
      kind: 'interval',
      start: anchor(draft.start),
      end: anchor(draft.end),
      ...(draft.hasDuration
        ? { duration: { amount: draft.durationAmount, unit: draft.durationUnit } }
        : {}),
    };
  next.plans = next.plans.filter((p) => p.planId !== plan.planId).concat(plan);
  next.revision = newTimeId();
  sceneNarrativeTimeSchema.parse(next);
  if (plan.kind === 'interval') {
    const contradiction = durationContradiction(next, plan);
    if (contradiction) throw new Error(contradiction);
  }
  return scenePlanChangeRequestSchema.parse({
    expectedSource: source,
    operation: { kind: 'replace', next, bindings: [{ sceneId, planId: plan.planId }] },
  });
}

export type StoryItem = {
  node: SceneGraph['nodes'][number];
  plan?: AuthorTimePlan;
  endpoints: EffectiveAuthorTimeEndpoint[];
  group?: string;
  lower?: bigint;
  upper?: bigint;
  editable: boolean;
};
const precise = (p: Precision) => p === 'tick' || p === 'subday' || p === 'day';
export function storyItems(graph: SceneGraph): StoryItem[] {
  return graph.nodes.map((node) => {
    const result = queryScenePlanTime(graph, {
      workId: graph.narrativeTime?.workId ?? 'unlocated',
      query: { kind: 'resolve', target: { kind: 'scene', sceneId: node.id } },
    });
    if (!result.ok || result.value.status !== 'resolved')
      return { node, endpoints: [], editable: false };
    const { effective, material } = result.value;
    const endpoints =
      effective.kind === 'point' ? [effective.at] : [effective.start, effective.end];
    const keys = endpoints.map((e) =>
      e.domain
        ? JSON.stringify([
            e.domain.workId,
            e.domain.domainId,
            e.domain.revision,
            e.basis.anchor?.calendar?.calendarId,
            e.basis.anchor?.calendar?.revision,
          ])
        : undefined,
    );
    const bounds = endpoints.flatMap((e) =>
      e.value?.kind === 'exact'
        ? [BigInt(e.value.tick)]
        : e.value?.kind === 'approximate' &&
            e.value.lower !== undefined &&
            e.value.upper !== undefined
          ? [BigInt(e.value.lower), BigInt(e.value.upper)]
          : [],
    );
    const bounded = endpoints.every(
      (e) =>
        e.value?.kind === 'exact' ||
        (e.value?.kind === 'approximate' &&
          e.value.lower !== undefined &&
          e.value.upper !== undefined),
    );
    const quantified =
      !['unknown', 'ordinal'].includes(material.plan.original.precision) &&
      !(
        material.plan.original.precision === 'approximate' &&
        endpoints.every((e) => e.value?.kind === 'exact')
      ) &&
      endpoints.every(
        (e) => !['unknown', 'ordinal'].includes(e.basis.anchor?.original.precision ?? 'unknown'),
      ) &&
      endpoints.every(
        (e) => !(e.basis.anchor?.original.precision === 'approximate' && e.value?.kind === 'exact'),
      );
    const group =
      bounded && quantified && keys[0] && keys.every((k) => k === keys[0]) ? keys[0] : undefined;
    const editable =
      !!group &&
      precise(material.plan.original.precision) &&
      endpoints.every(
        (e) =>
          e.value?.kind === 'exact' && e.basis.anchor && precise(e.basis.anchor.original.precision),
      ) &&
      !(
        material.plan.kind === 'relative' &&
        (material.plan.relative.offset.unit === 'month' ||
          material.plan.relative.offset.unit === 'year')
      );
    return {
      node,
      plan: material.plan,
      endpoints,
      group,
      ...(bounds.length
        ? {
            lower: bounds.reduce((a, b) => (a < b ? a : b)),
            upper: bounds.reduce((a, b) => (a > b ? a : b)),
          }
        : {}),
      editable,
    };
  });
}
/** Subtract bigint origin first; the only number conversion is a bounded display fraction. */
export function timePercent(tick: bigint, start: bigint, end: bigint): number {
  const span = end - start;
  if (span <= 0n) return 0;
  const offset = tick < start ? 0n : tick > end ? span : tick - start;
  return Number((offset * 1000000n) / span) / 10000;
}
export function tickAtFraction(start: bigint, end: bigint, fraction: number): bigint {
  const bounded = Math.max(0, Math.min(1, fraction));
  const offset = ((end - start) * BigInt(Math.round(bounded * 1000000))) / 1000000n;
  return start + offset;
}
export function geometryChange(
  graph: SceneGraph,
  source: SourceRef,
  item: StoryItem,
  edge: 'move' | 'start' | 'end',
  target: bigint,
): PlanChange | null {
  if (!item.editable || !item.plan || !graph.narrativeTime || item.lower === undefined)
    throw new Error('Time plan is not precise');
  if (
    item.plan.kind === 'relative' &&
    (item.plan.relative.offset.unit === 'month' || item.plan.relative.offset.unit === 'year')
  ) {
    throw new Error(
      'Calendar-relative month and year moves are only editable in the time plan details',
    );
  }
  const next = structuredClone(graph.narrativeTime);
  const plan = next.plans.find((p) => p.planId === item.plan!.planId)!;
  let step = 1n;
  const include = (quantum: bigint) => {
    let a = step,
      b = quantum;
    while (b) [a, b] = [b, a % b];
    step = (step / a) * quantum;
  };
  const endpoints =
    edge === 'move'
      ? item.endpoints
      : [item.endpoints[edge === 'end' ? item.endpoints.length - 1 : 0]];
  for (const endpoint of endpoints) {
    if (endpoint.value?.kind !== 'exact') throw new Error('Time is not exact');
    include(BigInt(endpoint.value.quantum));
    const calendar = endpoint.basis.calendar;
    const precision = endpoint.basis.anchor!.original.precision;
    if (calendar && (precision === 'day' || item.plan.original.precision === 'day'))
      include(BigInt(calendar.ticksPerDay));
  }
  if (plan.kind === 'relative') {
    const calendar = item.endpoints[0].basis.calendar;
    if (!calendar) throw new Error('Relative time has no calendar');
    const unit = calendarEngine(calendar).unitTicks(plan.relative.offset.unit);
    if (!unit.ok) throw new Error(unit.message);
    include(unit.value);
  }
  const rawDelta = target - (edge === 'end' ? item.upper! : item.lower);
  const magnitude = rawDelta < 0n ? -rawDelta : rawDelta;
  const delta = ((magnitude + step / 2n) / step) * step * (rawDelta < 0n ? -1n : 1n);
  if (delta === 0n) return null;
  plan.revision = newTimeId();
  if (plan.kind === 'relative') {
    const calendar = item.endpoints[0].basis.calendar;
    if (!calendar || edge !== 'move') throw new Error('Relative resize is unavailable');
    const ticks = calendarEngine(calendar).unitTicks(plan.relative.offset.unit);
    if (!ticks.ok || delta % ticks.value !== 0n)
      throw new Error('Move must preserve the relative unit');
    plan.relative.offset.amount = String(BigInt(plan.relative.offset.amount) + delta / ticks.value);
  } else {
    const shift = (ref: { anchorId: string; revision: string }) => {
      const existing = next.anchors.find(
        (a) => a.anchorId === ref.anchorId && a.revision === ref.revision,
      )!;
      if (existing.value.kind !== 'exact') throw new Error('Time is not exact');
      const copy = {
        ...structuredClone(existing),
        anchorId: newTimeId(),
        revision: newTimeId(),
        value: { ...existing.value, tick: String(BigInt(existing.value.tick) + delta) },
      };
      next.anchors.push(copy);
      return { anchorId: copy.anchorId, revision: copy.revision };
    };
    if (plan.kind === 'point') plan.at = shift(plan.at);
    else {
      if (edge !== 'end') plan.start = shift(plan.start);
      if (edge !== 'start') plan.end = shift(plan.end);
      // Resizing explicitly changes duration; moving preserves it.
      if (edge !== 'move') delete plan.duration;
    }
  }
  next.revision = newTimeId();
  return scenePlanChangeRequestSchema.parse({
    expectedSource: source,
    operation: { kind: 'replace', next, bindings: [] },
  });
}
