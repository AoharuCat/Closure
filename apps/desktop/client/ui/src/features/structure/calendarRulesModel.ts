import {
  authorCalendarSchema,
  sceneNarrativeTimeSchema,
  scenePlanChangeRequestSchema,
  type AuthorCalendar,
  type AuthorCalendarMigration,
  type SceneNarrativeTime,
  type ScenePlanChangeRequest,
} from '@closure/shared-contracts';

type RecurrenceDraft = { period: string; residues: string };
type SegmentDraft = {
  segmentId: string;
  label: string;
  kind: 'month' | 'festival';
  days: string;
  outsideWeek: boolean;
  occurrence: RecurrenceDraft;
  leapDays: Array<RecurrenceDraft & { days: string }>;
};
export type CalendarRulesDraft = {
  calendarId: string;
  domainId: string;
  cycleYears: string;
  ticksPerDay: string;
  weekLength: string;
  dayZeroWeekday: string;
  segments: SegmentDraft[];
  units: Array<{ unitId: string; ticks: string }>;
  eras: Array<{
    eraId: string;
    label: string;
    startYear: string;
    endYear: string;
    firstLabel: string;
    direction: 'forward' | 'backward';
  }>;
};
export type CalendarMigrationMode = AuthorCalendarMigration['choices'][number]['mode'];

export function calendarRulesDraft(calendar: AuthorCalendar): CalendarRulesDraft {
  const recurrence = (value?: { period: number; residues: number[] }): RecurrenceDraft => ({
    period: value ? String(value.period) : '',
    residues: value?.residues.join(', ') ?? '',
  });
  return {
    calendarId: calendar.calendarId,
    domainId: calendar.domain.domainId,
    cycleYears: String(calendar.cycleYears),
    ticksPerDay: calendar.ticksPerDay,
    weekLength: String(calendar.week.length),
    dayZeroWeekday: String(calendar.week.dayZeroWeekday),
    segments: calendar.segments.map((segment) => ({
      segmentId: segment.segmentId,
      label: segment.label,
      kind: segment.kind,
      days: String(segment.days),
      outsideWeek: segment.outsideWeek,
      occurrence: recurrence(segment.occurs),
      leapDays: segment.leapDays.map((leap) => ({
        ...recurrence(leap.occurs),
        days: String(leap.days),
      })),
    })),
    units: structuredClone(calendar.units),
    eras: structuredClone(calendar.eras),
  };
}

function integer(text: string): number {
  if (!/^[0-9]+$/.test(text) || !Number.isSafeInteger(Number(text)))
    throw new Error('calendar-rules-invalid-integer');
  return Number(text);
}
function recurrence(value: RecurrenceDraft) {
  return {
    period: integer(value.period),
    residues:
      value.residues.trim() === ''
        ? []
        : value.residues.split(',').map((part) => integer(part.trim())),
  };
}

/** Form strings stay strings until explicit preview: incomplete typing is never normalized or saved. */
export function calendarRulesCandidate(
  draft: CalendarRulesDraft,
  domain: AuthorCalendar['domain'],
  revision: string,
): AuthorCalendar {
  return authorCalendarSchema.parse({
    calendarId: draft.calendarId.trim(),
    revision,
    domain: { ...domain, domainId: draft.domainId.trim() },
    cycleYears: integer(draft.cycleYears),
    ticksPerDay: draft.ticksPerDay,
    week: { length: integer(draft.weekLength), dayZeroWeekday: integer(draft.dayZeroWeekday) },
    segments: draft.segments.map((segment) => ({
      segmentId: segment.segmentId,
      label: segment.label,
      kind: segment.kind,
      days: integer(segment.days),
      outsideWeek: segment.outsideWeek,
      ...(segment.occurrence.period !== '' || segment.occurrence.residues !== ''
        ? { occurs: recurrence(segment.occurrence) }
        : {}),
      leapDays: segment.leapDays.map((leap) => ({
        days: integer(leap.days),
        occurs: recurrence(leap),
      })),
    })),
    units: draft.units,
    eras: draft.eras,
  });
}

export function affectedCalendarAnchors(
  carrier: SceneNarrativeTime | undefined,
  calendar: AuthorCalendar | undefined,
) {
  return !calendar
    ? []
    : (carrier?.anchors ?? []).filter(
        (anchor) =>
          anchor.calendar?.calendarId === calendar.calendarId &&
          anchor.calendar.revision === calendar.revision,
      );
}

/** Existing calendars are immutable. Editing creates a distinct version and explicit per-anchor choices. */
export function buildCalendarRulesChange(input: {
  source: ScenePlanChangeRequest['expectedSource'];
  carrier?: SceneNarrativeTime;
  calendar: AuthorCalendar;
  previous?: AuthorCalendar;
  choices: Record<string, CalendarMigrationMode>;
  nextId: () => string;
}): ScenePlanChangeRequest {
  const { source, carrier, calendar, previous, choices, nextId } = input;
  if (previous) {
    const affected = affectedCalendarAnchors(carrier, previous);
    return scenePlanChangeRequestSchema.parse({
      expectedSource: source,
      operation: {
        kind: 'migrate-calendar',
        migration: {
          migrationId: nextId(),
          baseRevision: carrier?.revision,
          nextRevision: nextId(),
          from: { calendarId: previous.calendarId, revision: previous.revision },
          to: calendar,
          choices: affected.map((anchor) => ({
            anchorId: anchor.anchorId,
            mode: choices[anchor.anchorId],
            nextRevision: choices[anchor.anchorId] === 'keep-old' ? anchor.revision : nextId(),
          })),
        },
      },
    });
  }
  const next = sceneNarrativeTimeSchema.parse({
    ...(carrier ?? { workId: calendar.domain.workId, calendars: [], anchors: [], plans: [] }),
    revision: nextId(),
    calendars: [...(carrier?.calendars ?? []), calendar],
  });
  return scenePlanChangeRequestSchema.parse({
    expectedSource: source,
    operation: { kind: 'replace', next, bindings: [] },
  });
}
