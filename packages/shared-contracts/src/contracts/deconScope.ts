import { z } from 'zod';
import { modelRefSchema } from './model-ref';

export const DECON_SCOPE_MODES = ['full', 'range', 'head', 'sample'] as const;
export type DeconScopeMode = (typeof DECON_SCOPE_MODES)[number];

export const DECON_SAMPLE_STRATEGIES = ['uniform_arc', 'opening_mid_climax'] as const;
export type DeconSampleStrategy = (typeof DECON_SAMPLE_STRATEGIES)[number];

export const DECON_GRANULARITIES = ['auto', 'chapter', 'batched'] as const;
export type DeconGranularity = (typeof DECON_GRANULARITIES)[number];
export const deconGranularitySchema = z.enum(DECON_GRANULARITIES);

export const DECON_HEAD_MAX_CHAPTERS = 500;
export const DECON_MIN_CONCURRENCY = 1;
export const DECON_MAX_CONCURRENCY = 6;
export const DECON_DEFAULT_CONCURRENCY = 3;

const deconScopeUnionSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('full'), granularity: deconGranularitySchema.optional() }),
  z.object({
    mode: z.literal('range'),
    fromChapter: z.number().int().nonnegative(),
    toChapter: z.number().int().nonnegative(),
    granularity: deconGranularitySchema.optional(),
  }),
  z.object({
    mode: z.literal('head'),
    count: z.number().int().min(1).max(DECON_HEAD_MAX_CHAPTERS),
    granularity: deconGranularitySchema.optional(),
  }),
  z.object({
    mode: z.literal('sample'),
    targetChapters: z.number().int().min(1).max(DECON_HEAD_MAX_CHAPTERS),
    strategy: z.enum(DECON_SAMPLE_STRATEGIES),
    selectedChapterIndexes: z.array(z.number().int().nonnegative()).default([]),
    granularity: deconGranularitySchema.optional(),
  }),
]);

export const deconScopeSchema = deconScopeUnionSchema.superRefine((val, ctx) => {
  if (val.mode === 'range' && val.toChapter < val.fromChapter) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['toChapter'],
      message: 'toChapter must be greater than or equal to fromChapter',
    });
  }
});

export type DeconScopeConfig = z.infer<typeof deconScopeSchema>;
export type DeconScopeInput = z.input<typeof deconScopeSchema>;

export const DEFAULT_DECON_SCOPE: DeconScopeConfig = { mode: 'full' };

export const deconConcurrencySchema = z
  .number()
  .int()
  .min(DECON_MIN_CONCURRENCY)
  .max(DECON_MAX_CONCURRENCY);

export const deconModelOverridesSchema = z.object({
  extraction: modelRefSchema.optional(),
});

export type DeconModelOverrides = z.infer<typeof deconModelOverridesSchema>;

export const DECON_UNIT_ERROR_KINDS = [
  'network_transient',
  'rate_limit',
  'content_filter',
  'parse_or_schema',
  'fatal_config',
] as const;

export type DeconUnitErrorKind = (typeof DECON_UNIT_ERROR_KINDS)[number];
export const deconUnitErrorKindSchema = z.enum(DECON_UNIT_ERROR_KINDS);
