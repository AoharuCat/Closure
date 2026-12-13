/** Calendar rules use the existing engine and explicit migration, never a rewritten date algorithm. */
import { describe, expect, it } from 'vitest';
import {
  createAuthorGregorianCalendar,
  previewAuthorCalendarMigration,
  queryScenePlanTime,
  type AuthorCalendar,
  type SceneNarrativeTime,
  type ScenePlanChangeRequest,
} from '@closure/shared-contracts';
import {
  affectedCalendarAnchors,
  buildCalendarRulesChange,
  calendarRulesCandidate,
  calendarRulesDraft,
} from '../src/features/structure/calendarRulesModel';

const domain = { workId: 'work-A', domainId: 'story', revision: '1' };
const calendar = () => createAuthorGregorianCalendar(domain);
const source: ScenePlanChangeRequest['expectedSource'] = {
  work: { namespace: 'project', workId: 'work-A', registryId: '12345' },
  domain: 'project-document',
  sourceId: 'project.yaml',
  clock: 'project-document-version',
  revision: '1',
  contentHash: 'a'.repeat(64),
};
const carrier = (): SceneNarrativeTime => ({
  workId: 'work-A',
  revision: '1',
  calendars: [calendar()],
  anchors: [
    {
      anchorId: 'a1',
      revision: '1',
      domain,
      calendar: { calendarId: 'gregorian', revision: '1' },
      original: { text: 'Beginning', unit: 'day', precision: 'day' },
      value: { kind: 'exact', tick: '0', quantum: '86400' },
    },
  ],
  plans: [
    {
      planId: 'p1',
      revision: '1',
      kind: 'point',
      at: { anchorId: 'a1', revision: '1' },
      original: { text: 'Beginning', unit: 'day', precision: 'day' },
      provenance: { kind: 'author-plan' },
    },
  ],
});

describe('calendar rules author surface', () => {
  it('expresses the existing Gregorian leap rules in a portable author work without inventing a new engine', () => {
    const value = calendar();
    expect(value.domain).toEqual(domain);
    expect(value.domain).not.toHaveProperty('projectId');
    const request = (year: string) =>
      queryScenePlanTime(
        { nodes: [], narrativeTime: { ...carrier(), calendars: [value] } },
        {
          workId: 'work-A',
          query: {
            kind: 'calendar-date',
            calendar: { calendarId: value.calendarId, revision: '1' },
            date: { year, segmentId: '2', day: 29, subday: '0' },
          },
        },
      );
    expect(request('2000')).toMatchObject({ ok: true, value: { status: 'calendar' } });
    expect(request('1900')).toMatchObject({ ok: false, code: 'invalid-date' });
  });
  it('round-trips month/week/leap/unit/era fields and preserves incomplete numeric typing on rejection', () => {
    const old = calendar();
    old.eras = [
      {
        eraId: 'north',
        label: 'North',
        startYear: '1',
        endYear: '100',
        firstLabel: '1',
        direction: 'forward',
      },
    ];
    const draft = calendarRulesDraft(old);
    expect(calendarRulesCandidate(draft, domain, 'next')).toEqual({ ...old, revision: 'next' });
    draft.segments[0].days = '';
    expect(() => calendarRulesCandidate(draft, domain, 'next')).toThrow();
    expect(draft.segments[0].days).toBe('');
  });
  it('creates a first calendar through the real replace contract with no fabricated scene bindings', () => {
    const change = buildCalendarRulesChange({
      source,
      calendar: calendar(),
      choices: {},
      nextId: () => 'new',
    });
    expect(change).toMatchObject({
      expectedSource: source,
      operation: {
        kind: 'replace',
        bindings: [],
        next: { workId: 'work-A', revision: 'new', calendars: [calendar()] },
      },
    });
  });
  it('requires an explicit choice for every referenced anchor and keeps previous versions immutable', () => {
    const before = carrier(),
      retained = structuredClone(before),
      next = { ...calendar(), revision: '2' };
    expect(affectedCalendarAnchors(before, calendar())).toHaveLength(1);
    expect(() =>
      buildCalendarRulesChange({
        source,
        carrier: before,
        previous: calendar(),
        calendar: next,
        choices: {},
        nextId: () => 'new',
      }),
    ).toThrow();
    const change = buildCalendarRulesChange({
      source,
      carrier: before,
      previous: calendar(),
      calendar: next,
      choices: { a1: 'preserve-coordinate' },
      nextId: () => 'new',
    });
    expect(change.operation.kind).toBe('migrate-calendar');
    if (change.operation.kind !== 'migrate-calendar') throw new Error('expected migration');
    const migrated = previewAuthorCalendarMigration(before, change.operation.migration);
    expect(migrated).toMatchObject({ ok: true });
    if (!migrated.ok) throw new Error(migrated.message);
    expect(migrated.value.after.calendars).toHaveLength(2);
    expect(migrated.value.after.anchors[0]).toMatchObject({
      revision: 'new',
      calendar: { revision: '2' },
      value: { tick: '0' },
    });
    expect(before).toEqual(retained);
  });
  it('keep-old leaves old anchor and plan references unchanged, including large expressions', () => {
    const before = carrier();
    before.anchors[0].original.text = '原'.repeat(6000);
    const change = buildCalendarRulesChange({
      source,
      carrier: before,
      previous: calendar(),
      calendar: { ...calendar(), revision: '2' },
      choices: { a1: 'keep-old' },
      nextId: () => 'new',
    });
    if (change.operation.kind !== 'migrate-calendar') throw new Error('expected migration');
    expect(change.operation.migration.choices[0]).toEqual({
      anchorId: 'a1',
      nextRevision: '1',
      mode: 'keep-old',
    });
    const result = previewAuthorCalendarMigration(before, change.operation.migration);
    expect(result).toMatchObject({ ok: true });
    if (!result.ok) throw new Error(result.message);
    expect(result.value.after.anchors).toEqual(before.anchors);
    expect(result.value.after.plans).toEqual(before.plans);
  });
  it('rejects invalid rules before a first-calendar writer is built', () => {
    const invalid: AuthorCalendar = { ...calendar(), week: { length: 7, dayZeroWeekday: 8 } };
    expect(() =>
      buildCalendarRulesChange({ source, calendar: invalid, choices: {}, nextId: () => 'new' }),
    ).toThrow();
  });
});
