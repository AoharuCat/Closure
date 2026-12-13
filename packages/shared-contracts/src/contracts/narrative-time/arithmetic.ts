import type { Calendar } from './calendar';
import { MAX_MONTH_STEPS } from './calendar';
import {
  durationSchema,
  fail,
  greatestCommonDivisor,
  sameCalendar,
  sameDomain,
  serialInteger,
  temporalAnchorSchema,
  withinEnvelope,
} from './value';
import type { AnchorValue, Duration, Result, TemporalAnchor } from './value';

/** A preview value: caller owns stable document revisions and any subsequent commit. */
export function shiftAnchor(
  calendar: Calendar,
  input: unknown,
  offsetInput: unknown,
): Result<TemporalAnchor> {
  if (!withinEnvelope(input) || !withinEnvelope(offsetInput))
    return fail('range', 'Anchor/duration exceeds input envelope');
  const parsed = temporalAnchorSchema.safeParse(input);
  const offset = durationSchema.safeParse(offsetInput);
  if (!parsed.success || !offset.success)
    return fail('invalid-input', 'Malformed anchor or duration');
  const anchor = parsed.data;
  const amount = BigInt(offset.data.amount);
  const calendarRelative = offset.data.unit === 'month' || offset.data.unit === 'year';
  const definition = calendar.definition;
  if (
    !sameDomain(anchor.domain, definition.domain) ||
    (anchor.calendar && !sameCalendar(anchor.calendar, definition))
  ) {
    return fail('incomparable', 'Anchor uses a different domain/calendar revision');
  }
  if (calendarRelative) {
    if (!anchor.calendar)
      return fail('unsupported', 'Calendar-relative offsets require an explicit calendar revision');
    if (
      offset.data.unit === 'month' &&
      (amount < -BigInt(MAX_MONTH_STEPS) || amount > BigInt(MAX_MONTH_STEPS))
    ) {
      return fail('range', 'Calendar month traversal exceeds 10000 steps');
    }
  } else {
    const unit = calendar.unitTicks(offset.data.unit);
    if (!unit.ok) return unit;
  }
  const knownTicks =
    anchor.value.kind === 'exact'
      ? [anchor.value.tick]
      : anchor.value.kind === 'approximate'
        ? [anchor.value.lower, anchor.value.upper].filter(
            (tick): tick is string => tick !== undefined,
          )
        : [];
  for (const tick of knownTicks) {
    const valid = calendar.fromTick(tick);
    if (!valid.ok) return valid;
  }
  if (amount === 0n) return { ok: true, value: anchor };
  if (anchor.value.kind === 'unknown') return { ok: true, value: anchor };
  if (
    calendarRelative &&
    anchor.value.kind === 'approximate' &&
    (anchor.value.lower === undefined ||
      anchor.value.upper === undefined ||
      anchor.value.lower !== anchor.value.upper)
  ) {
    return fail(
      'ambiguous',
      'Calendar offsets of uncertain ranges require a complete interior mapping proof',
    );
  }
  const move = (tick: string): Result<string> => {
    if (offset.data.unit === 'month' || offset.data.unit === 'year') {
      const date = calendar.fromTick(tick);
      if (!date.ok) return date;
      const next = calendar.addCalendar(date.value, offset.data.amount, offset.data.unit);
      return next.ok ? calendar.toTick(next.value) : next;
    }
    const ticks = durationTicks(calendar, offset.data);
    if (!ticks.ok) return ticks;
    const result = serialInteger(BigInt(tick) + BigInt(ticks.value));
    if (!result.ok) return result;
    // Calendar range validation is retained even for fixed-unit shifts.
    const date = calendar.fromTick(result.value);
    return date.ok ? result : date;
  };
  let value: AnchorValue;
  if (anchor.value.kind === 'exact') {
    const tick = move(anchor.value.tick);
    if (!tick.ok) return tick;
    value = { ...anchor.value, tick: tick.value };
  } else {
    const lower = anchor.value.lower === undefined ? undefined : move(anchor.value.lower);
    const upper = anchor.value.upper === undefined ? undefined : move(anchor.value.upper);
    if (lower && !lower.ok) return lower;
    if (upper && !upper.ok) return upper;
    value = {
      ...anchor.value,
      ...(lower?.ok ? { lower: lower.value } : {}),
      ...(upper?.ok ? { upper: upper.value } : {}),
    };
  }
  return { ok: true, value: { ...anchor, value } };
}

export function durationTicks(calendar: Calendar, input: unknown): Result<string> {
  if (!withinEnvelope(input)) return fail('range', 'Duration exceeds input envelope');
  const parsed = durationSchema.safeParse(input);
  if (!parsed.success) return fail('invalid-input', 'Malformed duration');
  const unit = calendar.unitTicks(parsed.data.unit);
  return unit.ok ? serialInteger(unit.value * BigInt(parsed.data.amount)) : unit;
}

export function elapsedTicks(startInput: unknown, endInput: unknown): Result<AnchorValue> {
  if (!withinEnvelope(startInput) || !withinEnvelope(endInput))
    return fail('range', 'Elapsed endpoints exceed input envelope');
  const start = temporalAnchorSchema.safeParse(startInput);
  const end = temporalAnchorSchema.safeParse(endInput);
  if (!start.success || !end.success)
    return fail('invalid-input', 'Malformed elapsed-time endpoints');
  if (!sameDomain(start.data.domain, end.data.domain))
    return fail('incomparable', 'Different versioned time domains');
  if (start.data.value.kind === 'unknown' || end.data.value.kind === 'unknown') {
    return { ok: true, value: { kind: 'unknown', reason: 'At least one endpoint is unknown' } };
  }
  const a = start.data.value;
  const b = end.data.value;
  const quantum = greatestCommonDivisor(BigInt(a.quantum), BigInt(b.quantum)).toString();
  const subtract = (x: string, y: string) => serialInteger(BigInt(x) - BigInt(y));
  if (a.kind === 'exact' && b.kind === 'exact') {
    const result = subtract(b.tick, a.tick);
    return result.ok ? { ok: true, value: { kind: 'exact', tick: result.value, quantum } } : result;
  }
  const aLower = a.kind === 'exact' ? a.tick : a.lower;
  const aUpper = a.kind === 'exact' ? a.tick : a.upper;
  const bLower = b.kind === 'exact' ? b.tick : b.lower;
  const bUpper = b.kind === 'exact' ? b.tick : b.upper;
  const lower = bLower !== undefined && aUpper !== undefined ? subtract(bLower, aUpper) : undefined;
  const upper = bUpper !== undefined && aLower !== undefined ? subtract(bUpper, aLower) : undefined;
  if (lower && !lower.ok) return lower;
  if (upper && !upper.ok) return upper;
  return {
    ok: true,
    value: {
      kind: 'approximate',
      quantum,
      ...(lower?.ok ? { lower: lower.value } : {}),
      ...(upper?.ok ? { upper: upper.value } : {}),
    },
  };
}

export function negateDuration(input: Duration): Result<Duration> {
  if (!withinEnvelope(input)) return fail('range', 'Duration exceeds input envelope');
  const parsed = durationSchema.safeParse(input);
  if (!parsed.success) return fail('invalid-input', 'Malformed duration');
  return { ok: true, value: { ...parsed.data, amount: (-BigInt(parsed.data.amount)).toString() } };
}
