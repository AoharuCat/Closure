import { z } from 'zod';
import {
  TAVERN_NOVELIZATION_MODES,
  TAVERN_NOVELIZER_JUDGE_VERDICTS,
  TAVERN_OVERRIDE_KEY_MAX_CHARS,
  TAVERN_OVERRIDE_RECORD_MAX_ENTRIES,
  TAVERN_PROMPT_CONTENT_OVERRIDE_MAX_CHARS,
  TAVERN_SAMPLING_OVERRIDE_POLICIES,
  TAVERN_SEGMENT_BUCKETS,
  type TavernNovelizationMode,
  type TavernNovelizerJudgeVerdict,
  type TavernSamplingOverridePolicy,
  type TavernSegmentBucket,
} from './tavernNovelizerConstants';

export * from './tavernNovelizerConstants';

/**
 * SillyTavern preset prompt novelization & 4-bucket segmentation contracts.
 * Kept in a dedicated acyclic module so `tavernCompatCore.ts` stays <= 500L.
 */
const nonEmptyIdSchema = z.string().trim().min(1);
const boundedOverrideKeySchema = z.string().trim().min(1).max(TAVERN_OVERRIDE_KEY_MAX_CHARS);
const isoTimestampSchema = z.string().min(1);

/** Lenient community JSON helper: normalizes `null` to `undefined`. */
export function nullToUndefined<T extends z.ZodTypeAny>(schema: T) {
  return z.preprocess((val) => (val === null ? undefined : val), schema.optional());
}

/** Lenient positive int helper: treats `null` or `<= 0` as `undefined` (community ST presets often ship `0` or `null`). */
export const lenientPositiveIntSchema = z.preprocess(
  (val) => (val === null || (typeof val === 'number' && val <= 0) ? undefined : val),
  z.number().int().positive().optional(),
);
export const lenientNonNegativeIntSchema = z.preprocess(
  (val) => (val === null ? undefined : val),
  z.number().int().min(0).optional(),
);
export const lenientIntSchema = z.preprocess(
  (val) => (val === null ? undefined : val),
  z.number().int().optional(),
);
export const lenientFiniteNumberSchema = z.preprocess(
  (val) => (val === null ? undefined : val),
  z.number().finite().optional(),
);
export const lenientBoolSchema = z.preprocess(
  (val) => (val === null ? undefined : val),
  z.boolean().optional(),
);
export const lenientStringSchema = z.preprocess(
  (val) => (val === null ? undefined : val),
  z.string().optional(),
);

export function boundedTavernOverrideRecord<T extends z.ZodTypeAny>(
  valueSchema: T,
  maxEntries: number = TAVERN_OVERRIDE_RECORD_MAX_ENTRIES,
) {
  return z.record(boundedOverrideKeySchema, valueSchema).refine(
    (rec) => {
      const keys = Object.keys(rec);
      return (
        keys.length <= maxEntries &&
        keys.every((k) => k.trim().length > 0 && k.length <= TAVERN_OVERRIDE_KEY_MAX_CHARS)
      );
    },
    {
      message: `Override record must have non-empty keys (<= ${TAVERN_OVERRIDE_KEY_MAX_CHARS} chars) and <= ${maxEntries} entries`,
    },
  );
}

export const tavernNovelizationModeSchema = z.enum(TAVERN_NOVELIZATION_MODES);
export type { TavernNovelizationMode };

export const tavernSegmentBucketSchema = z.enum(TAVERN_SEGMENT_BUCKETS);
export type { TavernSegmentBucket };

export const tavernNovelizerJudgeVerdictSchema = z.enum(TAVERN_NOVELIZER_JUDGE_VERDICTS);
export type { TavernNovelizerJudgeVerdict };

export const tavernSamplingOverridePolicySchema = z.enum(TAVERN_SAMPLING_OVERRIDE_POLICIES);
export type { TavernSamplingOverridePolicy };

export const tavernNovelizerJudgeBackendSchema = z.enum(['decision_model', 'heuristic', 'none']);
export type TavernNovelizerJudgeBackend = z.infer<typeof tavernNovelizerJudgeBackendSchema>;

/** Project-local prompt content override (never mutates global read-only preset JSON). */
export const tavernPromptContentOverrideSchema = z.strictObject({
  content: z.string().max(TAVERN_PROMPT_CONTENT_OVERRIDE_MAX_CHARS),
  mode: tavernNovelizationModeSchema,
  source: z.enum(['local_rp_strip', 'ai_novelized', 'manual']),
  frozenAnchorCount: z.number().int().nonnegative().default(0),
  strippedRpCount: z.number().int().nonnegative().default(0),
  updatedAt: isoTimestampSchema,
});
export type TavernPromptContentOverride = z.infer<typeof tavernPromptContentOverrideSchema>;

export const tavernNovelizationSegmentPreviewSchema = z.strictObject({
  index: z.number().int().nonnegative(),
  bucket: tavernSegmentBucketSchema,
  preview: z.string(),
  frozenAnchorId: nonEmptyIdSchema.optional(),
  stripped: z.boolean().optional(),
});
export type TavernNovelizationSegmentPreview = z.infer<
  typeof tavernNovelizationSegmentPreviewSchema
>;

export const tavernNovelizePromptPreviewResultSchema = z.strictObject({
  presetId: nonEmptyIdSchema,
  promptId: nonEmptyIdSchema,
  promptName: z.string(),
  mode: tavernNovelizationModeSchema,
  originalContent: z.string(),
  novelizedContent: z.string(),
  localFallbackContent: z.string(),
  lastRejectedCandidate: z.string().optional(),
  source: z.enum(['local_rp_strip', 'ai_novelized']),
  segments: z.array(tavernNovelizationSegmentPreviewSchema),
  frozenAnchorCount: z.number().int().nonnegative(),
  strippedRpLines: z.array(z.string()),
  splitterBackend: z.enum(['decision_model', 'heuristic']),
  decisionModelAvailable: z.boolean(),
  rewriterBackend: nonEmptyIdSchema.optional(),
  fellBackToLocal: z.boolean(),
  fallbackReason: z.string().optional(),
  judgeVerdict: tavernNovelizerJudgeVerdictSchema,
  judgeAttempts: z.number().int().nonnegative(),
  judgeBackend: tavernNovelizerJudgeBackendSchema,
  judgeIssues: z.array(z.string()).default([]),
  canRequestMoreRetries: z.boolean(),
  recommendedStyleSovereignty: z.enum(['tavern_auto_yield', 'closure_sovereign', 'full_stack']),
});
export type TavernNovelizePromptPreviewResult = z.infer<
  typeof tavernNovelizePromptPreviewResultSchema
>;
