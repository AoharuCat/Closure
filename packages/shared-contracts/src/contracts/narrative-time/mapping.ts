import { z } from 'zod';
import {
  domainSchema,
  fail,
  greatestCommonDivisor,
  idSchema,
  integerSchema,
  isCanonicalInteger,
  positiveIntegerSchema,
  sameDomain,
  serialInteger,
  withinEnvelope,
} from './value';
import type { Result, TimeDomain } from './value';

export const rationalSchema = z
  .object({ numerator: integerSchema, denominator: positiveIntegerSchema })
  .strict();
export type Rational = z.infer<typeof rationalSchema>;
export const coordinateSchema = z
  .object({ domain: domainSchema, tick: integerSchema, quantum: positiveIntegerSchema })
  .strict();
export type Coordinate = z.infer<typeof coordinateSchema>;
export const rationalCoordinateSchema = z
  .object({
    domain: domainSchema,
    tick: rationalSchema,
    quantum: rationalSchema.refine(
      (value) => isCanonicalInteger(value.numerator) && BigInt(value.numerator) > 0n,
    ),
  })
  .strict();
export const domainMappingSchema = z
  .object({
    mappingId: idSchema,
    revision: idSchema,
    from: domainSchema,
    to: domainSchema,
    scale: rationalSchema.refine(
      (value) => isCanonicalInteger(value.numerator) && BigInt(value.numerator) > 0n,
    ),
    offset: rationalSchema,
  })
  .strict();
export type DomainMapping = z.infer<typeof domainMappingSchema>;
export interface MappedCoordinate {
  domain: TimeDomain;
  tick: Rational;
  quantum: Rational;
  mapping: { mappingId: string; revision: string } | null;
}

function rational(numerator: bigint, denominator: bigint): Result<Rational> {
  const divisor = greatestCommonDivisor(numerator, denominator);
  const n = serialInteger(numerator / divisor);
  const d = serialInteger(denominator / divisor);
  if (!n.ok) return n;
  if (!d.ok) return d;
  return { ok: true, value: { numerator: n.value, denominator: d.value } };
}

/** Exactly one direct mapping is required. It may be traversed in either direction. */
export function mapCoordinate(
  input: unknown,
  targetInput: unknown,
  mappingsInput: unknown,
): Result<MappedCoordinate> {
  if (Array.isArray(mappingsInput) && mappingsInput.length > 256)
    return fail('range', 'Mapping collection exceeds 256 entries');
  if (
    !withinEnvelope(input) ||
    !withinEnvelope(targetInput) ||
    !withinEnvelope(mappingsInput, 12000)
  )
    return fail('range', 'Mapping exceeds aggregate input envelope');
  const coordinate = z
    .union([
      rationalCoordinateSchema,
      coordinateSchema.transform((value) => ({
        domain: value.domain,
        tick: { numerator: value.tick, denominator: '1' },
        quantum: { numerator: value.quantum, denominator: '1' },
      })),
    ])
    .safeParse(input);
  const target = domainSchema.safeParse(targetInput);
  const mappings = z.array(domainMappingSchema).max(256).safeParse(mappingsInput);
  if (!coordinate.success || !target.success || !mappings.success)
    return fail('invalid-input', 'Malformed coordinate/mapping');
  if (sameDomain(coordinate.data.domain, target.data))
    return {
      ok: true,
      value: {
        domain: target.data,
        tick: coordinate.data.tick,
        quantum: coordinate.data.quantum,
        mapping: null,
      },
    };
  const matches = mappings.data.filter(
    (mapping) =>
      (sameDomain(mapping.from, coordinate.data.domain) && sameDomain(mapping.to, target.data)) ||
      (sameDomain(mapping.to, coordinate.data.domain) && sameDomain(mapping.from, target.data)),
  );
  if (matches.length !== 1)
    return fail(
      'incomparable',
      matches.length
        ? 'Ambiguous direct mappings'
        : 'No explicit mapping for these domain revisions',
    );
  const mapping = matches[0];
  const n = BigInt(mapping.scale.numerator);
  const d = BigInt(mapping.scale.denominator);
  const on = BigInt(mapping.offset.numerator);
  const od = BigInt(mapping.offset.denominator);
  const x = BigInt(coordinate.data.tick.numerator);
  const xd = BigInt(coordinate.data.tick.denominator);
  const q = BigInt(coordinate.data.quantum.numerator);
  const qd = BigInt(coordinate.data.quantum.denominator);
  const forward = sameDomain(mapping.from, coordinate.data.domain);
  const tick = forward
    ? rational(x * n * od + on * d * xd, xd * d * od)
    : rational((x * od - on * xd) * d, xd * od * n);
  const quantum = forward ? rational(q * n, qd * d) : rational(q * d, qd * n);
  if (!tick.ok) return tick;
  if (!quantum.ok) return quantum;
  return {
    ok: true,
    value: {
      domain: target.data,
      tick: tick.value,
      quantum: quantum.value,
      mapping: { mappingId: mapping.mappingId, revision: mapping.revision },
    },
  };
}

/** Integer-only consumers must explicitly reject nonintegral coordinates or resolution. */
export function integerCoordinate(mapped: MappedCoordinate): Result<Coordinate> {
  if (!withinEnvelope(mapped)) return fail('range', 'Mapped coordinate exceeds input envelope');
  if (typeof mapped !== 'object' || mapped === null)
    return fail('invalid-input', 'Malformed rational coordinate');
  const domain = domainSchema.safeParse(mapped.domain);
  const tick = rationalSchema.safeParse(mapped.tick);
  const quantum = rationalSchema.safeParse(mapped.quantum);
  if (
    !domain.success ||
    !tick.success ||
    !quantum.success ||
    BigInt(quantum.data.numerator) <= 0n
  ) {
    return fail('invalid-input', 'Malformed rational coordinate');
  }
  if (
    BigInt(tick.data.numerator) % BigInt(tick.data.denominator) !== 0n ||
    BigInt(quantum.data.numerator) % BigInt(quantum.data.denominator) !== 0n
  )
    return fail('fractional', 'Target tick or precision is fractional; no rounding applied');
  return {
    ok: true,
    value: {
      domain: domain.data,
      tick: (BigInt(tick.data.numerator) / BigInt(tick.data.denominator)).toString(),
      quantum: (BigInt(quantum.data.numerator) / BigInt(quantum.data.denominator)).toString(),
    },
  };
}
