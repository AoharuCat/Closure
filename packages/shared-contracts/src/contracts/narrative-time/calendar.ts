import { calendarDateSchema, calendarDefinitionSchema } from './calendar-definition';
import type { CalendarDate, CalendarDefinition, Recurrence } from './calendar-definition';
import {
  cloneValue,
  fail,
  floorDiv,
  floorMod,
  integerSchema,
  serialInteger,
  withinEnvelope,
} from './value';
import type { Result } from './value';

export const MIN_YEAR = -999999999n;
export const MAX_YEAR = 999999999n;
export const MAX_MONTH_STEPS = 10000;
interface Segment {
  id: string;
  kind: 'month' | 'festival';
  days: bigint;
  outsideWeek: boolean;
}
interface Year {
  segments: Segment[];
  days: bigint;
  weekDays: bigint;
}
function occurs(rule: Recurrence | undefined, year: number): boolean {
  return rule === undefined || rule.residues.includes(year % rule.period);
}

/** Construct through compileCalendar; all tables are private and never mutate after construction. */
class CompiledCalendar {
  readonly #definition: CalendarDefinition;
  readonly #years: Year[];
  readonly #prefix: bigint[];
  readonly #weekPrefix: bigint[];

  constructor(
    definition: CalendarDefinition,
    years: Year[],
    prefix: bigint[],
    weekPrefix: bigint[],
  ) {
    this.#definition = cloneValue(definition);
    this.#years = cloneValue(years);
    this.#prefix = [...prefix];
    this.#weekPrefix = [...weekPrefix];
  }
  get definition(): CalendarDefinition {
    return cloneValue(this.#definition);
  }
  private yearInfo(year: bigint): Year {
    return this.#years[Number(floorMod(year, BigInt(this.#years.length)))];
  }
  private start(year: bigint, week = false): bigint {
    const prefixes = week ? this.#weekPrefix : this.#prefix;
    const cycle = BigInt(this.#years.length);
    return (
      floorDiv(year, cycle) * prefixes[prefixes.length - 1] +
      prefixes[Number(floorMod(year, cycle))]
    );
  }
  toTick(input: unknown): Result<string> {
    if (!withinEnvelope(input, 32)) return fail('range', 'Date exceeds input envelope');
    const parsed = calendarDateSchema.safeParse(input);
    if (!parsed.success) return fail('invalid-date', 'Malformed calendar date');
    const { year: text, segmentId, day, subday } = parsed.data;
    const year = BigInt(text);
    if (year < MIN_YEAR || year > MAX_YEAR) return fail('range', 'Year outside supported range');
    const units = BigInt(this.#definition.ticksPerDay);
    if (BigInt(subday) < 0n || BigInt(subday) >= units)
      return fail('invalid-date', 'Subday outside day');
    let days = this.start(year);
    for (const segment of this.yearInfo(year).segments) {
      if (segment.id === segmentId) {
        if (BigInt(day) > segment.days)
          return fail('invalid-date', 'Day does not exist in this segment/year');
        return serialInteger((days + BigInt(day - 1)) * units + BigInt(subday));
      }
      days += segment.days;
    }
    return fail('invalid-date', 'Segment does not exist in this year');
  }
  fromTick(input: unknown): Result<CalendarDate> {
    const parsed = integerSchema.safeParse(input);
    if (!parsed.success) return fail('invalid-input', 'Tick must be a canonical integer string');
    const tick = BigInt(parsed.data);
    const units = BigInt(this.#definition.ticksPerDay);
    const dayIndex = floorDiv(tick, units);
    const cycleDays = this.#prefix[this.#prefix.length - 1];
    const cycleNumber = floorDiv(dayIndex, cycleDays);
    let day = floorMod(dayIndex, cycleDays);
    let residue = 0;
    while (day >= this.#years[residue].days) day -= this.#years[residue++].days;
    const year = cycleNumber * BigInt(this.#years.length) + BigInt(residue);
    if (year < MIN_YEAR || year > MAX_YEAR)
      return fail('range', 'Tick outside supported calendar years');
    for (const segment of this.#years[residue].segments) {
      if (day < segment.days)
        return {
          ok: true,
          value: {
            year: year.toString(),
            segmentId: segment.id,
            day: Number(day) + 1,
            subday: floorMod(tick, units).toString(),
          },
        };
      day -= segment.days;
    }
    return fail('invalid-rules', 'Unreachable empty calendar year');
  }
  weekday(input: unknown): Result<number | null> {
    const tick = this.toTick(input);
    if (!tick.ok) return tick;
    const date = this.fromTick(tick.value);
    if (!date.ok) return date;
    const { year, segmentId, day } = date.value;
    let weekDays = this.start(BigInt(year), true);
    for (const segment of this.yearInfo(BigInt(year)).segments) {
      if (segment.id === segmentId)
        return {
          ok: true,
          value: segment.outsideWeek
            ? null
            : Number(
                floorMod(
                  weekDays + BigInt(day - 1 + this.#definition.week.dayZeroWeekday),
                  BigInt(this.#definition.week.length),
                ),
              ),
        };
      if (!segment.outsideWeek) weekDays += segment.days;
    }
    return fail('invalid-date', 'Missing segment');
  }
  unitTicks(unitId: string): Result<bigint> {
    if (unitId === 'tick') return { ok: true, value: 1n };
    if (unitId === 'day') return { ok: true, value: BigInt(this.#definition.ticksPerDay) };
    if (unitId === 'week')
      return {
        ok: true,
        value: BigInt(this.#definition.ticksPerDay) * BigInt(this.#definition.week.length),
      };
    const unit = this.#definition.units.find((item) => item.unitId === unitId);
    return unit
      ? { ok: true, value: BigInt(unit.ticks) }
      : fail('unsupported', 'Unknown fixed-duration unit');
  }
  addCalendar(input: unknown, amountInput: unknown, unit: 'month' | 'year'): Result<CalendarDate> {
    if (unit !== 'month' && unit !== 'year')
      return fail('unsupported', 'Only month/year calendar arithmetic is supported');
    const tick = this.toTick(input);
    if (!tick.ok) return tick;
    const parsedAmount = integerSchema.safeParse(amountInput);
    if (!parsedAmount.success) return fail('invalid-input', 'Offset must be a canonical integer');
    const date = this.fromTick(tick.value);
    if (!date.ok) return date;
    const amount = BigInt(parsedAmount.data);
    if (amount === 0n) return { ok: true, value: date.value };
    const next = { ...date.value };
    if (unit === 'year') {
      const year = BigInt(next.year) + amount;
      if (year < MIN_YEAR || year > MAX_YEAR)
        return fail('range', 'Year result outside supported years');
      next.year = year.toString();
    } else {
      if (amount < -BigInt(MAX_MONTH_STEPS) || amount > BigInt(MAX_MONTH_STEPS)) {
        return fail('range', 'Calendar month traversal exceeds 10000 steps');
      }
      let year = BigInt(next.year);
      let months = this.yearInfo(year).segments.filter((segment) => segment.kind === 'month');
      let index = months.findIndex((segment) => segment.id === next.segmentId);
      if (index < 0)
        return fail(
          'ambiguous',
          'Month arithmetic from an external festival needs an author choice',
        );
      const step = amount < 0n ? -1 : 1;
      for (let remaining = amount < 0n ? -amount : amount; remaining > 0n; remaining--) {
        index += step;
        if (index < 0 || index >= months.length) {
          year += BigInt(step);
          if (year < MIN_YEAR || year > MAX_YEAR)
            return fail('range', 'Month result outside supported years');
          months = this.yearInfo(year).segments.filter((segment) => segment.kind === 'month');
          index = step > 0 ? 0 : months.length - 1;
        }
      }
      next.year = year.toString();
      next.segmentId = months[index].id;
    }
    const valid = this.toTick(next);
    return valid.ok ? { ok: true, value: next } : valid;
  }
  eraLabel(yearInput: unknown): Result<{ eraId: string; label: string; yearLabel: string } | null> {
    const parsed = integerSchema.safeParse(yearInput);
    if (!parsed.success) return fail('invalid-input', 'Malformed era year');
    const year = BigInt(parsed.data);
    if (year < MIN_YEAR || year > MAX_YEAR)
      return fail('range', 'Era year outside supported range');
    const era = this.#definition.eras.find(
      (item) => BigInt(item.startYear) <= year && year <= BigInt(item.endYear),
    );
    if (!era) return { ok: true, value: null };
    const label =
      BigInt(era.firstLabel) +
      (year - BigInt(era.startYear)) * (era.direction === 'forward' ? 1n : -1n);
    const serial = serialInteger(label);
    return serial.ok
      ? { ok: true, value: { eraId: era.eraId, label: era.label, yearLabel: serial.value } }
      : serial;
  }
  yearFromEra(eraId: string, yearLabelInput: unknown): Result<string> {
    const label = integerSchema.safeParse(yearLabelInput);
    if (!label.success) return fail('invalid-input', 'Malformed era label');
    const era = this.#definition.eras.find((item) => item.eraId === eraId);
    if (!era) return fail('invalid-date', 'Unknown era');
    const year =
      BigInt(era.startYear) +
      (BigInt(label.data) - BigInt(era.firstLabel)) * (era.direction === 'forward' ? 1n : -1n);
    return year < BigInt(era.startYear) || year > BigInt(era.endYear)
      ? fail('invalid-date', 'Label outside era')
      : { ok: true, value: year.toString() };
  }
}

export type Calendar = CompiledCalendar;

export function compileCalendar(input: unknown): Result<Calendar> {
  if (!withinEnvelope(input, 50000))
    return fail('range', 'Calendar exceeds aggregate input envelope');
  const parsed = calendarDefinitionSchema.safeParse(input);
  if (!parsed.success) return fail('invalid-rules', 'Malformed calendar rules');
  const definition = parsed.data;
  const unique = (values: string[]) => new Set(values).size === values.length;
  if (
    !unique(definition.segments.map((segment) => segment.segmentId)) ||
    !unique(definition.units.map((unit) => unit.unitId)) ||
    !unique(definition.eras.map((era) => era.eraId)) ||
    definition.week.dayZeroWeekday >= definition.week.length
  )
    return fail('invalid-rules', 'Duplicate IDs or invalid weekday');
  const reserved = ['tick', 'day', 'week', 'month', 'year'];
  if (
    definition.units.some(
      (unit) =>
        reserved.includes(unit.unitId) ||
        BigInt(unit.ticks) > BigInt(definition.ticksPerDay) ||
        BigInt(definition.ticksPerDay) % BigInt(unit.ticks) !== 0n,
    )
  )
    return fail('invalid-rules', 'Units must divide a day and have distinct nonreserved IDs');
  const validRule = (rule: Recurrence) =>
    definition.cycleYears % rule.period === 0 &&
    rule.residues.every((residue) => residue < rule.period) &&
    unique(rule.residues.map(String));
  for (const segment of definition.segments) {
    if (segment.kind === 'month' && segment.outsideWeek)
      return fail('invalid-rules', 'Only external festivals may be outside the week');
    if (
      (segment.occurs && !validRule(segment.occurs)) ||
      segment.leapDays.some((rule) => !validRule(rule.occurs))
    ) {
      return fail(
        'invalid-rules',
        'Recurrence must have unique residues within a period dividing the cycle',
      );
    }
  }
  const eras = [...definition.eras].sort((a, b) =>
    BigInt(a.startYear) < BigInt(b.startYear) ? -1 : 1,
  );
  for (let index = 0; index < eras.length; index++) {
    const era = eras[index];
    if (
      BigInt(era.startYear) < MIN_YEAR ||
      BigInt(era.endYear) > MAX_YEAR ||
      BigInt(era.startYear) > BigInt(era.endYear) ||
      (index > 0 && BigInt(eras[index - 1].endYear) >= BigInt(era.startYear))
    )
      return fail('invalid-rules', 'Overlapping or out-of-range eras');
  }
  const years: Year[] = [];
  const prefix = [0n];
  const weekPrefix = [0n];
  for (let year = 0; year < definition.cycleYears; year++) {
    const segments = definition.segments
      .filter((segment) => occurs(segment.occurs, year))
      .map((segment) => ({
        id: segment.segmentId,
        kind: segment.kind,
        outsideWeek: segment.outsideWeek,
        days: BigInt(
          segment.days +
            segment.leapDays.reduce(
              (sum, rule) => sum + (occurs(rule.occurs, year) ? rule.days : 0),
              0,
            ),
        ),
      }));
    if (!segments.some((segment) => segment.kind === 'month'))
      return fail('invalid-rules', 'Every cycle year requires at least one month');
    const days = segments.reduce((sum, segment) => sum + segment.days, 0n);
    const weekDays = segments.reduce(
      (sum, segment) => sum + (segment.outsideWeek ? 0n : segment.days),
      0n,
    );
    years.push({ segments, days, weekDays });
    prefix.push(prefix[prefix.length - 1] + days);
    weekPrefix.push(weekPrefix[weekPrefix.length - 1] + weekDays);
  }
  return { ok: true, value: new CompiledCalendar(definition, years, prefix, weekPrefix) };
}
