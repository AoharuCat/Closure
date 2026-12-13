import type {
  CalendarDefinition,
  CalendarDate,
} from '../../src/contracts/narrative-time/calendar-definition';
import type { Result, TemporalAnchor, TimeDomain } from '../../src/contracts/narrative-time/value';

export const domain: TimeDomain = { projectId: 'novel-a', domainId: 'story', revision: '1' };
export function fixtureCalendar(): CalendarDefinition {
  return {
    calendarId: 'four-suns',
    revision: '1',
    domain: { ...domain },
    cycleYears: 4,
    segments: [
      {
        segmentId: 'dawn',
        label: 'Dawn',
        kind: 'month',
        days: 2,
        outsideWeek: false,
        leapDays: [],
      },
      {
        segmentId: 'leap',
        label: 'Leap',
        kind: 'month',
        days: 1,
        outsideWeek: false,
        occurs: { period: 4, residues: [0] },
        leapDays: [],
      },
      {
        segmentId: 'dusk',
        label: 'Dusk',
        kind: 'month',
        days: 3,
        outsideWeek: false,
        leapDays: [{ days: 1, occurs: { period: 2, residues: [0] } }],
      },
      {
        segmentId: 'turn',
        label: 'Turning',
        kind: 'festival',
        days: 1,
        outsideWeek: true,
        leapDays: [],
      },
    ],
    week: { length: 5, dayZeroWeekday: 0 },
    ticksPerDay: '1000',
    units: [
      { unitId: 'hour', ticks: '100' },
      { unitId: 'minute', ticks: '10' },
    ],
    eras: [
      {
        eraId: 'old',
        label: 'Old',
        startYear: '-3',
        endYear: '-1',
        firstLabel: '3',
        direction: 'backward',
      },
      {
        eraId: 'new',
        label: 'New',
        startYear: '0',
        endYear: '2',
        firstLabel: '1',
        direction: 'forward',
      },
    ],
  };
}
export function date(year: string, segmentId: string, day = 1, subday = '0'): CalendarDate {
  return { year, segmentId, day, subday };
}
export function ok<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(`${result.code}: ${result.message}`);
  return result.value;
}
export function anchor(tick = '0'): TemporalAnchor {
  return {
    anchorId: 'scene-a:time',
    revision: '1',
    domain: { ...domain },
    calendar: { calendarId: 'four-suns', revision: '1' },
    original: { text: '第三天夜晚', unit: 'day', precision: 'approximate' },
    value: { kind: 'exact', tick, quantum: '1' },
  };
}
