import { z } from 'zod';
import { engineCollectionLimits } from './limits';

/** JSON never contains bigint or a lossy numeric timestamp. */
export const integerSchema = z
  .string()
  .max(41)
  .regex(/^(0|-[1-9][0-9]{0,39}|[1-9][0-9]{0,39})$/);
export function isCanonicalInteger(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= 41 &&
    /^(0|-[1-9][0-9]{0,39}|[1-9][0-9]{0,39})$/.test(value)
  );
}
export const positiveIntegerSchema = integerSchema.refine(
  (value) => isCanonicalInteger(value) && BigInt(value) > 0n,
);
export const idSchema = z.string().min(1).max(200);
export const domainSchema = z
  .object({
    projectId: idSchema,
    domainId: idSchema,
    revision: idSchema,
  })
  .strict();
export type TimeDomain = z.infer<typeof domainSchema>;
export const calendarRefSchema = z.object({ calendarId: idSchema, revision: idSchema }).strict();
export type CalendarRef = z.infer<typeof calendarRefSchema>;

export const expressionSchema = z
  .object({
    text: z.string().max(16000),
    unit: idSchema,
    precision: z.enum([
      'tick',
      'subday',
      'day',
      'month',
      'year',
      'approximate',
      'unknown',
      'ordinal',
    ]),
  })
  .strict();
const exactValueSchema = z
  .object({ kind: z.literal('exact'), tick: integerSchema, quantum: positiveIntegerSchema })
  .strict();
const approximateValueSchema = z
  .object({
    kind: z.literal('approximate'),
    lower: integerSchema.optional(),
    upper: integerSchema.optional(),
    quantum: positiveIntegerSchema,
  })
  .strict();
export const anchorValueSchema = z
  .discriminatedUnion('kind', [
    exactValueSchema,
    approximateValueSchema,
    z.object({ kind: z.literal('unknown'), reason: z.string().min(1).max(1000) }).strict(),
  ])
  .superRefine((value, ctx) => {
    if (
      value.kind === 'approximate' &&
      value.lower !== undefined &&
      value.upper !== undefined &&
      isCanonicalInteger(value.lower) &&
      isCanonicalInteger(value.upper) &&
      BigInt(value.lower) > BigInt(value.upper)
    ) {
      ctx.addIssue({ code: 'custom', message: 'Reversed approximate range' });
    }
  });
export const temporalAnchorSchema = z
  .object({
    anchorId: idSchema,
    revision: idSchema,
    domain: domainSchema,
    calendar: calendarRefSchema.optional(),
    original: expressionSchema,
    value: anchorValueSchema,
  })
  .strict();
export type TemporalAnchor = z.infer<typeof temporalAnchorSchema>;
export type AnchorValue = z.infer<typeof anchorValueSchema>;
export const durationSchema = z.object({ amount: integerSchema, unit: idSchema }).strict();
export type Duration = z.infer<typeof durationSchema>;
export const relativeOffsetSchema = z
  .object({
    relativeTo: z.object({ anchorId: idSchema, revision: idSchema }).strict(),
    offset: durationSchema,
    original: expressionSchema,
  })
  .strict();
export const temporalIntervalSchema = z
  .object({
    intervalId: idSchema,
    revision: idSchema,
    start: temporalAnchorSchema,
    end: temporalAnchorSchema,
    duration: durationSchema.optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    const comparable = sameDomain(value.start.domain, value.end.domain);
    if (!comparable) {
      ctx.addIssue({ code: 'custom', message: 'Interval endpoints require one versioned domain' });
    }
    const bounds = (anchor: TemporalAnchor) =>
      anchor.value.kind === 'exact'
        ? { lower: anchor.value.tick, upper: anchor.value.tick }
        : anchor.value.kind === 'approximate'
          ? { lower: anchor.value.lower, upper: anchor.value.upper }
          : { lower: undefined, upper: undefined };
    const start = bounds(value.start);
    const end = bounds(value.end);
    if (
      comparable &&
      isCanonicalInteger(start.lower) &&
      isCanonicalInteger(end.upper) &&
      BigInt(start.lower) > BigInt(end.upper)
    ) {
      ctx.addIssue({ code: 'custom', message: 'Reversed interval' });
    }
    if (
      value.duration &&
      isCanonicalInteger(value.duration.amount) &&
      BigInt(value.duration.amount) < 0n
    ) {
      ctx.addIssue({ code: 'custom', message: 'An interval duration cannot be negative' });
    }
    if (
      comparable &&
      value.duration?.unit === 'tick' &&
      isCanonicalInteger(value.duration.amount)
    ) {
      const duration = BigInt(value.duration.amount);
      if (
        (isCanonicalInteger(end.lower) &&
          isCanonicalInteger(start.upper) &&
          duration < BigInt(end.lower) - BigInt(start.upper)) ||
        (isCanonicalInteger(end.upper) &&
          isCanonicalInteger(start.lower) &&
          duration > BigInt(end.upper) - BigInt(start.lower))
      ) {
        ctx.addIssue({ code: 'custom', message: 'Tick duration contradicts interval endpoints' });
      }
    }
  });

export type FailureCode =
  | 'invalid-input'
  | 'invalid-rules'
  | 'invalid-date'
  | 'range'
  | 'unsupported'
  | 'ambiguous'
  | 'incomparable'
  | 'fractional'
  | 'conflict';
export type Result<T> = { ok: true; value: T } | { ok: false; code: FailureCode; message: string };
export function fail(
  code: FailureCode,
  message: string,
): { ok: false; code: FailureCode; message: string } {
  return { ok: false, code, message };
}
export function sameDomain(a: TimeDomain, b: TimeDomain): boolean {
  return a.projectId === b.projectId && a.domainId === b.domainId && a.revision === b.revision;
}
export function sameCalendar(a: CalendarRef, b: CalendarRef): boolean {
  return a.calendarId === b.calendarId && a.revision === b.revision;
}
export function floorDiv(a: bigint, positiveDivisor: bigint): bigint {
  const quotient = a / positiveDivisor;
  return a % positiveDivisor < 0n ? quotient - 1n : quotient;
}
export function floorMod(a: bigint, positiveDivisor: bigint): bigint {
  return a - floorDiv(a, positiveDivisor) * positiveDivisor;
}
export function greatestCommonDivisor(a: bigint, b: bigint): bigint {
  a = a < 0n ? -a : a;
  while (b !== 0n) [a, b] = [b, a % b];
  return a;
}
export function serialInteger(value: bigint): Result<string> {
  const text = value.toString();
  return integerSchema.safeParse(text).success
    ? { ok: true, value: text }
    : fail('range', 'Integer exceeds the 40-digit serialized boundary');
}
export function cloneValue<T>(value: T): T {
  return structuredClone(value);
}

/** Preflight BEFORE Zod traverses arrays. Counts aggregate nodes, queued items and text.
 * Envelope failure is a typed range/limit at operation boundaries, never partial input.
 */
/** maxNodes/maxCharacters cap aggregate JSON values and string characters; collections optionally
 * takes a per-field table (see limits.ts) so document-scale callers can raise only the whole-work
 * fields while every other domain keeps the engine defaults.
 */
export function withinEnvelope(
  input: unknown,
  maxNodes = 4000,
  maxCharacters = 262144,
  collectionLimits: Readonly<Record<string, number>> = engineCollectionLimits,
): boolean {
  const pending: { value: unknown; depth: number; field: string }[] = [
    { value: input, depth: 0, field: '' },
  ];
  let visited = 0;
  let characters = 0;
  while (pending.length > 0) {
    if (++visited > maxNodes) return false;
    const { value, depth, field } = pending.pop()!;
    if (depth > 16) return false;
    if (typeof value === 'string') {
      characters += value.length;
      if (value.length > 16000 || characters > maxCharacters) return false;
    } else if (Array.isArray(value)) {
      if (
        value.length > (collectionLimits[field] ?? 400) ||
        visited + pending.length + value.length > maxNodes
      )
        return false;
      for (const item of value) pending.push({ value: item, depth: depth + 1, field: '' });
    } else if (typeof value === 'object' && value !== null) {
      let keys = 0;
      for (const key in value) {
        if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
        if (++keys > 32 || key.length > 200 || visited + pending.length + 1 > maxNodes)
          return false;
        pending.push({
          value: (value as Record<string, unknown>)[key],
          depth: depth + 1,
          field: key,
        });
      }
    }
  }
  return true;
}
