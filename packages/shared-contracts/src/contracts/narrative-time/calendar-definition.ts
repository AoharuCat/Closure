import { z } from 'zod';
import {
  calendarRefSchema,
  domainSchema,
  idSchema,
  integerSchema,
  isCanonicalInteger,
  positiveIntegerSchema,
} from './value';

const recurrenceSchema = z
  .object({
    period: z.number().int().min(1).max(400),
    residues: z.array(z.number().int().min(0).max(399)).min(1).max(400),
  })
  .strict();
const segmentSchema = z
  .object({
    segmentId: idSchema,
    label: z.string().min(1).max(200),
    kind: z.enum(['month', 'festival']),
    days: z.number().int().min(1).max(10000),
    outsideWeek: z.boolean(),
    occurs: recurrenceSchema.optional(),
    leapDays: z
      .array(
        z.object({ days: z.number().int().min(1).max(10000), occurs: recurrenceSchema }).strict(),
      )
      .max(8),
  })
  .strict();
export const calendarDefinitionSchema = calendarRefSchema
  .extend({
    domain: domainSchema,
    cycleYears: z.number().int().min(1).max(400),
    segments: z.array(segmentSchema).min(1).max(32),
    week: z
      .object({
        length: z.number().int().min(1).max(100),
        dayZeroWeekday: z.number().int().min(0).max(99),
      })
      .strict(),
    ticksPerDay: positiveIntegerSchema.refine(
      (value) => isCanonicalInteger(value) && BigInt(value) <= 1000000000000000000n,
    ),
    units: z.array(z.object({ unitId: idSchema, ticks: positiveIntegerSchema }).strict()).max(32),
    eras: z
      .array(
        z
          .object({
            eraId: idSchema,
            label: z.string().min(1).max(200),
            startYear: integerSchema,
            endYear: integerSchema,
            firstLabel: integerSchema,
            direction: z.enum(['forward', 'backward']),
          })
          .strict(),
      )
      .max(32),
  })
  .strict();
export type CalendarDefinition = z.infer<typeof calendarDefinitionSchema>;
export type CalendarSegment = CalendarDefinition['segments'][number];
export type Recurrence = z.infer<typeof recurrenceSchema>;

export const calendarDateSchema = z
  .object({
    year: integerSchema,
    segmentId: idSchema,
    day: z.number().int().min(1).max(90000),
    subday: integerSchema,
  })
  .strict();
export type CalendarDate = z.infer<typeof calendarDateSchema>;

/** Proleptic Gregorian, astronomical years; day 0 = 0000-01-01. */
export function gregorianCalendar(
  domain: CalendarDefinition['domain'],
  revision = '1',
): CalendarDefinition {
  const leapResidues = Array.from({ length: 100 }, (_, index) => index * 4).filter(
    (year) => year % 100 !== 0 || year % 400 === 0,
  );
  return {
    calendarId: 'gregorian',
    revision,
    domain,
    cycleYears: 400,
    segments: [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31].map((days, index) => ({
      segmentId: String(index + 1),
      label: String(index + 1),
      kind: 'month' as const,
      days,
      outsideWeek: false,
      leapDays: index === 1 ? [{ days: 1, occurs: { period: 400, residues: leapResidues } }] : [],
    })),
    week: { length: 7, dayZeroWeekday: 5 }, // Monday = 0; 0000-01-01 is Saturday.
    ticksPerDay: '86400',
    units: [
      { unitId: 'second', ticks: '1' },
      { unitId: 'minute', ticks: '60' },
      { unitId: 'hour', ticks: '3600' },
    ],
    eras: [],
  };
}
