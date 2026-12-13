import { describe, expect, it } from 'vitest';
import {
  durationTicks,
  elapsedTicks,
  shiftAnchor,
} from '../../src/contracts/narrative-time/arithmetic';
import { compileCalendar } from '../../src/contracts/narrative-time/calendar';
import { gregorianCalendar } from '../../src/contracts/narrative-time/calendar-definition';
import { integerCoordinate, mapCoordinate } from '../../src/contracts/narrative-time/mapping';
import {
  temporalAnchorSchema,
  temporalIntervalSchema,
} from '../../src/contracts/narrative-time/value';
import type { DomainMapping } from '../../src/contracts/narrative-time/mapping';
import { anchor, date, domain, fixtureCalendar, ok } from './fixtures';

describe('structured relative arithmetic', () => {
  const calendar = ok(compileCalendar(fixtureCalendar()));
  it('adds three days and preserves raw author expression and input', () => {
    const input = anchor();
    const frozen = structuredClone(input);
    const result = ok(shiftAnchor(calendar, input, { amount: '3', unit: 'day' }));
    expect(result.value).toEqual({ kind: 'exact', tick: '3000', quantum: '1' });
    expect(result.original.text).toBe('第三天夜晚');
    expect(input).toEqual(frozen);
  });
  it('computes two hours using the declared subday units', () => {
    expect(ok(durationTicks(calendar, { amount: '2', unit: 'hour' }))).toBe('200');
    expect(ok(shiftAnchor(calendar, anchor('8999'), { amount: '2', unit: 'hour' })).value).toEqual({
      kind: 'exact',
      tick: '9199',
      quantum: '1',
    });
    const real = ok(compileCalendar(gregorianCalendar(domain)));
    expect(ok(durationTicks(real, { amount: '2', unit: 'hour' }))).toBe('7200');
  });
  it('keeps approximate and partial ranges approximate', () => {
    const input = anchor();
    input.value = { kind: 'approximate', lower: '2000', upper: '2999', quantum: '10' };
    expect(ok(shiftAnchor(calendar, input, { amount: '3', unit: 'day' })).value).toEqual({
      kind: 'approximate',
      lower: '5000',
      upper: '5999',
      quantum: '10',
    });
    input.value = { kind: 'approximate', upper: '0', quantum: '1' };
    expect(ok(shiftAnchor(calendar, input, { amount: '-1', unit: 'day' })).value).toEqual({
      kind: 'approximate',
      upper: '-1000',
      quantum: '1',
    });
  });
  it('never invents a date for unknown or wholly unbounded input', () => {
    const input = anchor();
    input.value = { kind: 'unknown', reason: 'Night without a day reference' };
    expect(ok(shiftAnchor(calendar, input, { amount: '3', unit: 'day' }))).toEqual(input);
    expect(ok(elapsedTicks(input, anchor())).kind).toBe('unknown');
    input.value = { kind: 'approximate', quantum: '1' };
    expect(ok(shiftAnchor(calendar, input, { amount: '3', unit: 'day' })).value).toEqual({
      kind: 'approximate',
      quantum: '1',
    });
  });
  it('uses calendar months rather than fixed 30-day intervals', () => {
    expect(ok(shiftAnchor(calendar, anchor(), { amount: '1', unit: 'month' })).value).toMatchObject(
      { tick: '2000' },
    );
    const input = anchor('8000');
    expect(ok(shiftAnchor(calendar, input, { amount: '1', unit: 'month' })).value).toMatchObject({
      tick: '10000',
    });
    expect(durationTicks(calendar, { amount: '1', unit: 'month' })).toMatchObject({
      code: 'unsupported',
    });
  });
  it('rejects unknown units, mismatched revisions, reversed bounds and overflowing shifts', () => {
    expect(shiftAnchor(calendar, anchor(), { amount: '1', unit: 'fortnight' })).toMatchObject({
      code: 'unsupported',
    });
    const input = anchor();
    input.calendar!.revision = '2';
    expect(shiftAnchor(calendar, input, { amount: '1', unit: 'day' })).toMatchObject({
      code: 'incomparable',
    });
    input.value = { kind: 'approximate', lower: '2', upper: '1', quantum: '1' };
    expect(temporalAnchorSchema.safeParse(input).success).toBe(false);
    expect(shiftAnchor(calendar, anchor(), { amount: '9'.repeat(40), unit: 'day' })).toMatchObject({
      code: 'range',
    });
  });
  it('computes elapsed ranges without inventing precision and handles intervals', () => {
    const a = anchor('10');
    a.value = { kind: 'approximate', lower: '10', upper: '20', quantum: '6' };
    const b = anchor('40');
    b.value = { kind: 'approximate', lower: '40', upper: '50', quantum: '4' };
    expect(ok(elapsedTicks(a, b))).toEqual({
      kind: 'approximate',
      lower: '20',
      upper: '40',
      quantum: '2',
    });
    expect(
      temporalIntervalSchema.safeParse({
        intervalId: 'night',
        revision: '1',
        start: anchor('10'),
        end: anchor('5'),
      }).success,
    ).toBe(false);
    expect(
      temporalIntervalSchema.safeParse({
        intervalId: 'night',
        revision: '1',
        start: anchor('0'),
        end: anchor('200'),
        duration: { amount: '-2', unit: 'hour' },
      }).success,
    ).toBe(false);
    b.domain.revision = '2';
    expect(elapsedTicks(a, b)).toMatchObject({ code: 'incomparable' });
  });
  it('round trips supported calendar offsets without changing a scene identity', () => {
    const input = anchor(ok(calendar.toTick(date('1', 'dawn'))));
    const next = ok(shiftAnchor(calendar, input, { amount: '1', unit: 'month' }));
    expect(ok(shiftAnchor(calendar, next, { amount: '-1', unit: 'month' }))).toEqual(input);
  });
});

describe('Closure review CR41 CR46 conservative calendar range arithmetic', () => {
  const calendar = ok(compileCalendar(fixtureCalendar()));
  it.each(['year', 'month'])(
    'refuses endpoint-only certification for an uncertain %s offset',
    (unit) => {
      const input = anchor();
      input.value = { kind: 'approximate', lower: '0', upper: '3000', quantum: '1' };
      const before = structuredClone(input);
      expect(shiftAnchor(calendar, input, { amount: '1', unit })).toMatchObject({
        ok: false,
        code: 'ambiguous',
      });
      expect(input).toEqual(before);
    },
  );
  it('preserves valid single-point approximate offsets and unknowns without inventing precision', () => {
    const input = anchor();
    input.value = { kind: 'approximate', lower: '3000', upper: '3000', quantum: '10' };
    expect(ok(shiftAnchor(calendar, input, { amount: '1', unit: 'year' })).value).toEqual({
      kind: 'approximate',
      lower: '10000',
      upper: '10000',
      quantum: '10',
    });
    input.value = { kind: 'unknown', reason: 'No date stated' };
    expect(ok(shiftAnchor(calendar, input, { amount: '1', unit: 'year' }))).toEqual(input);
    expect(shiftAnchor(calendar, input, { amount: '10001', unit: 'month' })).toMatchObject({
      code: 'range',
    });
  });
  it('refuses unbounded nonzero calendar ranges but keeps validated zero shifts as identity', () => {
    const input = anchor();
    input.value = { kind: 'approximate', lower: '0', quantum: '1' };
    expect(shiftAnchor(calendar, input, { amount: '1', unit: 'year' })).toMatchObject({
      code: 'ambiguous',
    });
    input.value = { kind: 'approximate', quantum: '1' };
    expect(shiftAnchor(calendar, input, { amount: '1', unit: 'month' })).toMatchObject({
      code: 'ambiguous',
    });
    expect(ok(shiftAnchor(calendar, input, { amount: '0', unit: 'month' }))).toEqual(input);
    input.value = { kind: 'approximate', lower: '7000', upper: '7999', quantum: '1' };
    expect(ok(shiftAnchor(calendar, input, { amount: '0', unit: 'month' }))).toEqual(input);
    expect(ok(shiftAnchor(calendar, anchor('7000'), { amount: '0', unit: 'month' }))).toEqual(
      anchor('7000'),
    );
  });
  it('does not bypass original date/domain/calendar validation for zero shifts', () => {
    const input = anchor('9'.repeat(40));
    expect(shiftAnchor(calendar, input, { amount: '0', unit: 'month' })).toMatchObject({
      code: 'range',
    });
    input.value = { kind: 'approximate', lower: '9'.repeat(40), quantum: '1' };
    expect(shiftAnchor(calendar, input, { amount: '0', unit: 'year' })).toMatchObject({
      code: 'range',
    });
    input.value = { kind: 'unknown', reason: 'No date' };
    input.domain.revision = '2';
    expect(shiftAnchor(calendar, input, { amount: '0', unit: 'month' })).toMatchObject({
      code: 'incomparable',
    });
  });
});

describe('Closure review CR42 CR43 interval consistency', () => {
  function approximate(lower?: string, upper?: string) {
    const result = anchor();
    result.value = {
      kind: 'approximate',
      quantum: '1',
      ...(lower !== undefined ? { lower } : {}),
      ...(upper !== undefined ? { upper } : {}),
    };
    return result;
  }
  const interval = (start: ReturnType<typeof anchor>, end: ReturnType<typeof anchor>) => ({
    intervalId: 'review-interval',
    revision: '1',
    start,
    end,
  });
  it.each([anchor('5'), approximate('0', '5')])(
    'rejects provably reversed uncertain endpoints %#',
    (end) => {
      expect(temporalIntervalSchema.safeParse(interval(approximate('10', '20'), end)).success).toBe(
        false,
      );
    },
  );
  it('keeps overlapping, touching and unknown ranges possible and immutable', () => {
    const input = interval(approximate('10', '20'), approximate('15', '25'));
    const before = structuredClone(input);
    expect(temporalIntervalSchema.safeParse(input).success).toBe(true);
    expect(
      temporalIntervalSchema.safeParse(interval(approximate('10', '20'), anchor('10'))).success,
    ).toBe(true);
    const unknown = anchor();
    unknown.value = { kind: 'unknown', reason: 'No endpoint given' };
    expect(temporalIntervalSchema.safeParse(interval(unknown, anchor('5'))).success).toBe(true);
    expect(
      temporalIntervalSchema.safeParse(interval(approximate(undefined, '20'), approximate('0')))
        .success,
    ).toBe(true);
    expect(input).toEqual(before);
  });
  it('rejects contradictory tick durations and admits a consistent duration', () => {
    const input = interval(anchor('0'), anchor('10'));
    expect(
      temporalIntervalSchema.safeParse({ ...input, duration: { amount: '20', unit: 'tick' } })
        .success,
    ).toBe(false);
    expect(
      temporalIntervalSchema.safeParse({ ...input, duration: { amount: '10', unit: 'tick' } })
        .success,
    ).toBe(true);
    const uncertain = interval(approximate('0', '1'), approximate('5', '10'));
    expect(
      temporalIntervalSchema.safeParse({ ...uncertain, duration: { amount: '20', unit: 'tick' } })
        .success,
    ).toBe(false);
    expect(
      temporalIntervalSchema.safeParse({ ...uncertain, duration: { amount: '10', unit: 'tick' } })
        .success,
    ).toBe(true);
  });
  it('leaves calendar-unit durations and unknown tick endpoints uninterpreted', () => {
    expect(
      temporalIntervalSchema.safeParse({
        ...interval(anchor('0'), anchor('10')),
        duration: { amount: '20', unit: 'month' },
      }).success,
    ).toBe(true);
    const unknown = anchor();
    unknown.value = { kind: 'unknown', reason: 'No date' };
    expect(
      temporalIntervalSchema.safeParse({
        ...interval(unknown, anchor('10')),
        duration: { amount: '20', unit: 'tick' },
      }).success,
    ).toBe(true);
  });
});

describe('explicit versioned domain mapping', () => {
  const target = { ...domain, domainId: 'other' };
  const mapping: DomainMapping = {
    mappingId: 'epoch-bridge',
    revision: '1',
    from: domain,
    to: target,
    scale: { numerator: '3', denominator: '2' },
    offset: { numerator: '10', denominator: '1' },
  };
  it('maps units/epoch exactly and round trips using the same explicit mapping', () => {
    const mapped = ok(mapCoordinate({ domain, tick: '4', quantum: '2' }, target, [mapping]));
    expect(mapped.tick).toEqual({ numerator: '16', denominator: '1' });
    expect(mapped.quantum).toEqual({ numerator: '3', denominator: '1' });
    const integer = ok(integerCoordinate(mapped));
    expect(ok(integerCoordinate(ok(mapCoordinate(integer, domain, [mapping]))))).toEqual({
      domain,
      tick: '4',
      quantum: '2',
    });
  });
  it('retains fractional coordinates and quantum, including an exact inverse', () => {
    const mapped = ok(mapCoordinate({ domain, tick: '1', quantum: '1' }, target, [mapping]));
    expect(mapped.tick).toEqual({ numerator: '23', denominator: '2' });
    expect(mapped.quantum).toEqual({ numerator: '3', denominator: '2' });
    expect(integerCoordinate(mapped)).toMatchObject({ code: 'fractional' });
    const back = ok(
      mapCoordinate({ domain: mapped.domain, tick: mapped.tick, quantum: mapped.quantum }, domain, [
        mapping,
      ]),
    );
    expect(ok(integerCoordinate(back))).toEqual({ domain, tick: '1', quantum: '1' });
  });
  it('does not use implicit mapping, paths, or revision/project equivalence', () => {
    const input = { domain, tick: '0', quantum: '1' };
    expect(mapCoordinate(input, target, [])).toMatchObject({ code: 'incomparable' });
    expect(mapCoordinate(input, { ...target, revision: '2' }, [mapping])).toMatchObject({
      code: 'incomparable',
    });
    expect(mapCoordinate(input, { ...target, projectId: 'novel-b' }, [mapping])).toMatchObject({
      code: 'incomparable',
    });
    expect(
      mapCoordinate(input, target, [mapping, { ...mapping, mappingId: 'duplicate' }]),
    ).toMatchObject({ code: 'incomparable' });
  });
  it('preserves values beyond safe JS integer range', () => {
    const same = ok(mapCoordinate({ domain, tick: '9007199254740993', quantum: '1' }, domain, []));
    expect(ok(integerCoordinate(same)).tick).toBe('9007199254740993');
  });
  it('rejects zero scale and malformed decimals explicitly', () => {
    expect(
      mapCoordinate({ domain, tick: '0', quantum: '1' }, target, [
        { ...mapping, scale: { numerator: '0', denominator: '1' } },
      ]),
    ).toMatchObject({ code: 'invalid-input' });
    expect(mapCoordinate({ domain, tick: 1, quantum: '1' }, target, [mapping])).toMatchObject({
      code: 'invalid-input',
    });
  });
});
