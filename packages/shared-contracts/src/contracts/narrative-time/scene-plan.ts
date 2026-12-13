import { z } from 'zod';
import { sourceRefSchema } from '../source-lifecycle';
import { calendarDefinitionSchema } from './calendar-definition';
import type { CalendarDefinition } from './calendar-definition';
import { gregorianCalendar } from './calendar-definition';
import { compileCalendar } from './calendar';
import {
  domainSchema,
  durationSchema,
  expressionSchema,
  idSchema,
  relativeOffsetSchema,
  temporalAnchorSchema,
  temporalIntervalSchema,
  withinEnvelope,
} from './value';
import type { TemporalAnchor } from './value';
import { timeDocumentSchema, type TimeDocument } from './migration';
import { documentCollectionLimits, documentEnvelope, wholeWorkCapacity } from './limits';

/** Persist portable work identity. The unchanged pure engine's projectId is internal only. */
export const narrativeWorkDomainSchema = domainSchema
  .omit({ projectId: true })
  .extend({ workId: idSchema })
  .strict();
export const authorCalendarSchema = calendarDefinitionSchema.extend({
  domain: narrativeWorkDomainSchema,
});
export const authorAnchorSchema = temporalAnchorSchema.extend({
  domain: narrativeWorkDomainSchema,
});
export type AuthorCalendar = z.infer<typeof authorCalendarSchema>;
export type AuthorAnchor = z.infer<typeof authorAnchorSchema>;
export const authorAnchorRefSchema = z.object({ anchorId: idSchema, revision: idSchema }).strict();
/** Binds by stable planId only: a revised plan intentionally re-points every bound scene. Anchor refs pin
 * anchorId+revision because an anchor is a dated fact; a plan is the author's current statement about the scene. */
export const sceneTimePlanRefSchema = z.object({ planId: idSchema }).strict();
const authorPlanShape = {
  planId: idSchema,
  revision: idSchema,
  original: expressionSchema,
  provenance: z
    .object({
      kind: z.literal('author-plan'),
      derivedFromPlanId: idSchema.optional(),
      sourceRefs: z.array(sourceRefSchema).max(32).optional(),
    })
    .strict(),
};
export const authorTimePlanSchema = z.discriminatedUnion('kind', [
  z.object({ ...authorPlanShape, kind: z.literal('point'), at: authorAnchorRefSchema }).strict(),
  z
    .object({
      ...authorPlanShape,
      kind: z.literal('interval'),
      start: authorAnchorRefSchema,
      end: authorAnchorRefSchema,
      duration: durationSchema.optional(),
    })
    .strict(),
  z
    .object({ ...authorPlanShape, kind: z.literal('relative'), relative: relativeOffsetSchema })
    .strict(),
]);
export type AuthorTimePlan = z.infer<typeof authorTimePlanSchema>;

export function toEngineCalendar(value: AuthorCalendar): CalendarDefinition {
  const { workId, ...domain } = value.domain;
  return { ...structuredClone(value), domain: { ...domain, projectId: workId } };
}
export function fromEngineCalendar(value: CalendarDefinition): AuthorCalendar {
  const { projectId, ...domain } = value.domain;
  return { ...structuredClone(value), domain: { ...domain, workId: projectId } };
}
/** The existing Gregorian rules expressed in the portable author-work domain. */
export function createAuthorGregorianCalendar(
  domain: AuthorCalendar['domain'],
  revision = '1',
): AuthorCalendar {
  const { workId, ...identity } = domain;
  return fromEngineCalendar(gregorianCalendar({ ...identity, projectId: workId }, revision));
}
export function toEngineAnchor(value: AuthorAnchor): TemporalAnchor {
  const { workId, ...domain } = value.domain;
  return { ...structuredClone(value), domain: { ...domain, projectId: workId } };
}
export function fromEngineAnchor(value: TemporalAnchor): AuthorAnchor {
  const { projectId, ...domain } = value.domain;
  return { ...structuredClone(value), domain: { ...domain, workId: projectId } };
}

/** Array maxima (limits.ts whole-work capacity) are secondary guards; the binding limit is the
 * aggregate envelope in the preprocess below (limits.ts documentEnvelope: walked JSON nodes and
 * aggregate string characters), so a carrier within these counts can still refuse as 'range'. */
const carrierShape = z
  .object({
    workId: idSchema,
    revision: idSchema,
    calendars: z.array(authorCalendarSchema).max(wholeWorkCapacity.calendars),
    anchors: z.array(authorAnchorSchema).max(wholeWorkCapacity.anchors),
    plans: z.array(authorTimePlanSchema).max(wholeWorkCapacity.plans),
  })
  .strict();
export type SceneNarrativeTime = z.infer<typeof carrierShape>;

/** Only scene_graph stores this carrier; engine TimeDocument is a transient projection. */
export const sceneNarrativeTimeSchema = z.preprocess(
  (input, ctx) => {
    if (
      !withinEnvelope(
        input,
        documentEnvelope.maxNodes,
        documentEnvelope.maxCharacters,
        documentCollectionLimits,
      )
    ) {
      ctx.addIssue({
        code: 'custom',
        message: 'Author time plans exceed the bounded input envelope',
      });
      return z.NEVER;
    }
    return input;
  },
  carrierShape.superRefine((value, ctx) => {
    const issue = (message: string) => ctx.addIssue({ code: 'custom', message });
    const calendarKey = (ref: { calendarId: string; revision: string }) =>
      JSON.stringify([ref.calendarId, ref.revision]);
    const calendars = new Map<string, ReturnType<typeof compileCalendar>>();
    for (const calendar of value.calendars) {
      if (calendar.domain.workId !== value.workId) issue('Calendar belongs to a different work');
      const key = calendarKey(calendar);
      if (calendars.has(key)) issue('Duplicate calendar revision');
      const compiled = compileCalendar(toEngineCalendar(calendar));
      calendars.set(key, compiled);
      if (!compiled.ok) issue(compiled.message);
    }
    const anchors = new Map<string, AuthorAnchor>();
    for (const anchor of value.anchors) {
      if (anchor.domain.workId !== value.workId) issue('Anchor belongs to a different work');
      if (anchors.has(anchor.anchorId)) issue('Duplicate anchor ID');
      anchors.set(anchor.anchorId, anchor);
      if (!anchor.calendar) continue;
      const calendar = value.calendars.find(
        (item) => calendarKey(item) === calendarKey(anchor.calendar!),
      );
      if (
        !calendar ||
        calendar.domain.workId !== anchor.domain.workId ||
        calendar.domain.domainId !== anchor.domain.domainId ||
        calendar.domain.revision !== anchor.domain.revision
      ) {
        issue('Anchor calendar revision/domain is missing');
        continue;
      }
      const compiled = calendars.get(calendarKey(calendar));
      if (!compiled?.ok) continue;
      const ticks =
        anchor.value.kind === 'exact'
          ? [anchor.value.tick]
          : anchor.value.kind === 'approximate'
            ? [anchor.value.lower, anchor.value.upper]
            : [];
      for (const tick of ticks)
        if (tick !== undefined && !compiled.value.fromTick(tick).ok)
          issue('Anchor tick is outside its calendar');
    }
    const resolve = (ref: z.infer<typeof authorAnchorRefSchema>) => {
      const anchor = anchors.get(ref.anchorId);
      if (!anchor || anchor.revision !== ref.revision) {
        issue('Plan anchor revision is missing');
        return undefined;
      }
      return anchor;
    };
    const plans = new Set<string>();
    for (const plan of value.plans) {
      if (plans.has(plan.planId)) issue('Duplicate plan ID');
      plans.add(plan.planId);
      for (const source of plan.provenance.sourceRefs ?? []) {
        if (source.work.namespace === 'project' && source.work.workId !== value.workId)
          issue('Plan provenance belongs to a different work');
      }
      if (plan.kind === 'point') resolve(plan.at);
      else if (plan.kind === 'relative') resolve(plan.relative.relativeTo);
      else {
        const start = resolve(plan.start),
          end = resolve(plan.end);
        if (
          start &&
          end &&
          !temporalIntervalSchema.safeParse({
            intervalId: plan.planId,
            revision: plan.revision,
            start: toEngineAnchor(start),
            end: toEngineAnchor(end),
            ...(plan.duration ? { duration: plan.duration } : {}),
          }).success
        ) {
          issue('Plan interval endpoints or duration contradict each other');
        }
      }
    }
    // Checked after the loop so a derivation may reference any plan, not only earlier ones.
    for (const plan of value.plans) {
      const derived = plan.provenance.derivedFromPlanId;
      if (derived !== undefined && !plans.has(derived)) issue('Plan derivation target is missing');
    }
  }),
);

export function sceneTimeReferenceIssues(graph: {
  narrativeTime?: SceneNarrativeTime;
  nodes: { timePlanRef?: { planId: string } }[];
}): string[] {
  const ids = new Set(graph.narrativeTime?.plans.map((plan) => plan.planId));
  const missing = [
    ...new Set(
      graph.nodes
        .filter((node) => node.timePlanRef && !ids.has(node.timePlanRef.planId))
        .map((node) => node.timePlanRef!.planId),
    ),
  ];
  return missing.length
    ? [
        `Scene time plan reference does not resolve in this graph: ${missing.slice(0, 5).join(', ')}` +
          `${missing.length > 5 ? ` (+${missing.length - 5} more)` : ''}`,
      ]
    : [];
}

export function sceneTimeEngineDocument(value: SceneNarrativeTime): TimeDocument {
  return timeDocumentSchema.parse({
    documentId: 'scene_graph',
    projectId: value.workId,
    revision: value.revision,
    calendars: value.calendars.map(toEngineCalendar),
    anchors: value.anchors.map(toEngineAnchor),
    legacy: [],
  });
}

/** A detached author-plan projection, never qualified actual-world chronology. */
export function resolveSceneTimePlan(
  graph: { narrativeTime?: SceneNarrativeTime },
  ref?: { planId: string },
) {
  const carrier = graph.narrativeTime;
  const plan = carrier?.plans.find((item) => item.planId === ref?.planId);
  if (!carrier || !plan) return undefined;
  const refs =
    plan.kind === 'point'
      ? [plan.at]
      : plan.kind === 'relative'
        ? [plan.relative.relativeTo]
        : [plan.start, plan.end];
  const anchors = carrier.anchors.filter((anchor) =>
    refs.some((item) => item.anchorId === anchor.anchorId && item.revision === anchor.revision),
  );
  const calendars = carrier.calendars.filter((calendar) =>
    anchors.some(
      (anchor) =>
        anchor.calendar?.calendarId === calendar.calendarId &&
        anchor.calendar.revision === calendar.revision,
    ),
  );
  return structuredClone({ plan, anchors, calendars });
}
export type ResolvedSceneTimePlan = NonNullable<ReturnType<typeof resolveSceneTimePlan>>;
