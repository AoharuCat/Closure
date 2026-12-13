import { describe, expect, it } from 'vitest';
import { compileCalendar, MAX_YEAR, MIN_YEAR } from '../../src/contracts/narrative-time/calendar';
import { gregorianCalendar } from '../../src/contracts/narrative-time/calendar-definition';
import {
  floorDiv,
  floorMod,
  integerSchema,
  isCanonicalInteger,
} from '../../src/contracts/narrative-time/value';
import { date, domain, fixtureCalendar, ok } from './fixtures';

describe('exact JSON boundary and signed arithmetic', () => {
  it.each(['0', '1', '-1', '9007199254740993', '9'.repeat(40), `-${'9'.repeat(40)}`])(
    'accepts canonical %s',
    (text) => {
      expect(integerSchema.safeParse(text).success).toBe(true);
      expect(JSON.parse(JSON.stringify({ tick: text })).tick).toBe(text);
    },
  );
  it.each([
    '-0',
    '+1',
    '01',
    '-01',
    '1.0',
    '1e5',
    ' 1',
    '1\n',
    '1\r',
    '1\r\n',
    '1\u2028',
    '1\u2029',
    '9'.repeat(41),
    9007199254740992,
  ])('rejects noncanonical %s', (input) => {
    expect(integerSchema.safeParse(input).success).toBe(false);
    expect(isCanonicalInteger(input)).toBe(false);
  });
  it('uses floor division and nonnegative residues for negative years', () => {
    expect(floorDiv(-1n, 400n)).toBe(-1n);
    expect(floorMod(-1n, 400n)).toBe(399n);
    expect(floorDiv(-400n, 400n)).toBe(-1n);
    expect(floorMod(-400n, 400n)).toBe(0n);
  });
});

describe('Closure review CR46 zero calendar offsets', () => {
  const calendar = ok(compileCalendar(fixtureCalendar()));
  it('treats zero month/year offsets on a valid external festival as identity', () => {
    const input = date('0', 'turn', 1, '999');
    const before = structuredClone(input);
    expect(calendar.addCalendar(input, '0', 'month')).toEqual({ ok: true, value: input });
    expect(calendar.addCalendar(input, '0', 'year')).toEqual({ ok: true, value: input });
    expect(input).toEqual(before);
  });
  it('validates the date and canonical offset before admitting zero as identity', () => {
    expect(calendar.addCalendar(date('0', 'turn', 2), '0', 'month')).toMatchObject({
      code: 'invalid-date',
    });
    expect(calendar.addCalendar(date('0', 'turn'), '-0', 'month')).toMatchObject({
      code: 'invalid-input',
    });
  });
});

describe('Gregorian without JS Date', () => {
  const calendar = ok(compileCalendar(gregorianCalendar(domain)));
  it.each([
    [date('0', '1'), '0'],
    [date('-1', '12', 31), '-86400'],
    [date('1', '1'), '31622400'],
    [date('1970', '1'), '62167219200'],
    [date('2000', '1'), '63113904000'],
    [date('2000', '2', 29), '63119001600'],
  ])('converts an independently known epoch fixture %j', (input, expected) => {
    expect(calendar.toTick(input)).toEqual({ ok: true, value: expected });
    expect(calendar.fromTick(expected)).toEqual({ ok: true, value: input });
  });
  it.each(['0', '-400', '1600', '2000', '2024'])('accepts leap year %s', (year) => {
    const leap = date(year, '2', 29, '86399');
    expect(ok(calendar.fromTick(ok(calendar.toTick(leap))))).toEqual(leap);
  });
  it.each(['-100', '1700', '1800', '1900', '2100', '2023'])('rejects nonleap year %s', (year) => {
    expect(calendar.toTick(date(year, '2', 29))).toMatchObject({ ok: false, code: 'invalid-date' });
  });
  it('crosses the year-zero and century boundaries by one tick', () => {
    expect(calendar.fromTick('-1')).toEqual({ ok: true, value: date('-1', '12', 31, '86399') });
    const last = ok(calendar.toTick(date('1899', '12', 31, '86399')));
    expect(ok(calendar.fromTick((BigInt(last) + 1n).toString()))).toEqual(date('1900', '1'));
    const feb = ok(calendar.toTick(date('1900', '2', 28)));
    expect(ok(calendar.fromTick((BigInt(feb) + 86400n).toString()))).toEqual(date('1900', '3'));
  });
  it('keeps known weekdays and has no clock normalization', () => {
    expect(ok(calendar.weekday(date('1970', '1')))).toBe(3);
    expect(ok(calendar.weekday(date('2000', '1')))).toBe(5);
    expect(calendar.toTick(date('2000', '1', 32))).toMatchObject({ ok: false });
    expect(calendar.toTick(date('2000', '1', 1, '86400'))).toMatchObject({ ok: false });
  });
  it('round trips both maximum supported years with bounded cycle lookup', () => {
    for (const year of [MIN_YEAR, MAX_YEAR]) {
      const input = date(year.toString(), '12', 31, '86399');
      expect(ok(calendar.fromTick(ok(calendar.toTick(input))))).toEqual(input);
    }
    expect(calendar.toTick(date((MAX_YEAR + 1n).toString(), '1'))).toMatchObject({ code: 'range' });
    expect(calendar.fromTick('9'.repeat(40))).toMatchObject({ code: 'range' });
  });
});

describe('declarative fictional calendar', () => {
  const definition = fixtureCalendar();
  const calendar = ok(compileCalendar(definition));
  it.each([
    [date('0', 'dawn'), '0'],
    [date('0', 'leap'), '2000'],
    [date('0', 'dusk', 4), '6000'],
    [date('0', 'turn'), '7000'],
    [date('1', 'dawn'), '8000'],
    [date('1', 'dawn', 1, '999'), '8999'],
    [date('1', 'turn'), '13000'],
    [date('2', 'dawn'), '14000'],
    [date('3', 'dawn'), '21000'],
    [date('4', 'dawn'), '27000'],
    [date('-1', 'dawn'), '-6000'],
    [date('-1', 'turn'), '-1000'],
  ])('round trips hand-enumerated months/festivals/subdays %j', (input, tick) => {
    expect(calendar.toTick(input)).toEqual({ ok: true, value: tick });
    expect(calendar.fromTick(tick)).toEqual({ ok: true, value: input });
  });
  it('distinguishes absent leap months and leap days', () => {
    expect(calendar.toTick(date('1', 'leap'))).toMatchObject({ code: 'invalid-date' });
    expect(calendar.toTick(date('1', 'dusk', 4))).toMatchObject({ code: 'invalid-date' });
    expect(calendar.toTick(date('2', 'dusk', 4))).toMatchObject({ ok: true });
  });
  it('excludes external festivals from the custom week, but counts elapsed days', () => {
    expect(ok(calendar.weekday(date('0', 'turn')))).toBe(null);
    expect(ok(calendar.weekday(date('1', 'dawn')))).toBe(2);
    expect(ok(calendar.unitTicks('week'))).toBe(5000n);
  });
  it('converts bounded era labels in both directions', () => {
    expect(ok(calendar.eraLabel('2'))).toEqual({ eraId: 'new', label: 'New', yearLabel: '3' });
    expect(ok(calendar.eraLabel('-1'))).toEqual({ eraId: 'old', label: 'Old', yearLabel: '1' });
    expect(ok(calendar.yearFromEra('old', '3'))).toBe('-3');
    expect(ok(calendar.yearFromEra('new', '3'))).toBe('2');
    expect(ok(calendar.eraLabel('3'))).toBeNull();
    expect(calendar.yearFromEra('old', '0')).toMatchObject({ code: 'invalid-date' });
  });
  it('adds actual calendar months/years and rejects an invalid day rather than clamping', () => {
    expect(ok(calendar.addCalendar(date('0', 'dawn'), '1', 'month'))).toEqual(date('0', 'leap'));
    expect(ok(calendar.addCalendar(date('1', 'dawn'), '1', 'month'))).toEqual(date('1', 'dusk'));
    expect(ok(calendar.addCalendar(date('1', 'dawn'), '-1', 'month'))).toEqual(date('0', 'dusk'));
    expect(calendar.addCalendar(date('0', 'dusk', 4), '1', 'year')).toMatchObject({
      code: 'invalid-date',
    });
    expect(calendar.addCalendar(date('0', 'leap'), '1', 'year')).toMatchObject({
      code: 'invalid-date',
    });
    expect(calendar.addCalendar(date('0', 'turn'), '1', 'month')).toMatchObject({
      code: 'ambiguous',
    });
    expect(calendar.addCalendar(date('0', 'dawn'), '10001', 'month')).toMatchObject({
      code: 'range',
    });
    expect(calendar.addCalendar(date('0', 'dawn'), '9'.repeat(40), 'year')).toMatchObject({
      code: 'range',
    });
  });
  it('does not expose mutable internal definitions', () => {
    definition.segments[0].days = 999;
    const returned = calendar.definition;
    returned.segments[0].days = 888;
    expect(ok(calendar.toTick(date('0', 'leap')))).toBe('2000');
  });
  it.each([
    (d: ReturnType<typeof fixtureCalendar>) => {
      d.cycleYears = 0;
    },
    (d: ReturnType<typeof fixtureCalendar>) => {
      d.segments[0].days = 0;
    },
    (d: ReturnType<typeof fixtureCalendar>) => {
      d.segments[1].occurs = { period: 3, residues: [0] };
    },
    (d: ReturnType<typeof fixtureCalendar>) => {
      d.segments[1].occurs = { period: 4, residues: [4] };
    },
    (d: ReturnType<typeof fixtureCalendar>) => {
      d.segments[1].occurs = { period: 4, residues: [0, 0] };
    },
    (d: ReturnType<typeof fixtureCalendar>) => {
      d.segments[1].segmentId = 'dawn';
    },
    (d: ReturnType<typeof fixtureCalendar>) => {
      d.segments[0].outsideWeek = true;
    },
    (d: ReturnType<typeof fixtureCalendar>) => {
      d.units[0].ticks = '3';
    },
    (d: ReturnType<typeof fixtureCalendar>) => {
      d.units[0].unitId = 'day';
    },
    (d: ReturnType<typeof fixtureCalendar>) => {
      d.eras[1].startYear = '-1';
    },
    (d: ReturnType<typeof fixtureCalendar>) => {
      d.week.dayZeroWeekday = 5;
    },
  ])('rejects invalid rules explicitly %#', (mutate) => {
    const input = fixtureCalendar();
    mutate(input);
    expect(compileCalendar(input)).toMatchObject({ ok: false, code: 'invalid-rules' });
  });
  it('supports a recurring external festival independently of leap months', () => {
    const input = fixtureCalendar();
    input.segments[3].occurs = { period: 2, residues: [0] };
    const engine = ok(compileCalendar(input));
    expect(engine.toTick(date('1', 'turn'))).toMatchObject({ code: 'invalid-date' });
    expect(ok(engine.toTick(date('2', 'dawn')))).toBe('13000');
  });
});
