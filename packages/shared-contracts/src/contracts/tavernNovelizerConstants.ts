/**
 * Pure zero-dependency SillyTavern novelizer & binding cap constants.
 * Safe for Electron renderer (`browser-index.ts` / `renderer.ts`) without pulling Zod runtime.
 */

export const TAVERN_NOVELIZATION_MODES = ['deep_fusion', 'tavern_first', 'closure_first'] as const;
export type TavernNovelizationMode = (typeof TAVERN_NOVELIZATION_MODES)[number];

export const TAVERN_SEGMENT_BUCKETS = [
  'explicit_safety_lift',
  'rp_only',
  'rewrite_novel',
  'keep_novel',
] as const;
export type TavernSegmentBucket = (typeof TAVERN_SEGMENT_BUCKETS)[number];

export const TAVERN_NOVELIZER_JUDGE_VERDICTS = [
  'accepted',
  'rejected_fallback_local',
  'skipped_local_only',
] as const;
export type TavernNovelizerJudgeVerdict = (typeof TAVERN_NOVELIZER_JUDGE_VERDICTS)[number];

export const TAVERN_SAMPLING_OVERRIDE_POLICIES = [
  'closure_wins',
  'sampling_only',
  'preset_wins',
] as const;
export type TavernSamplingOverridePolicy = (typeof TAVERN_SAMPLING_OVERRIDE_POLICIES)[number];

export const DEFAULT_TAVERN_SAMPLING_OVERRIDE_POLICY: TavernSamplingOverridePolicy = 'closure_wins';

export function resolveTavernSamplingOverridePolicy(
  policy?: TavernSamplingOverridePolicy | null,
): TavernSamplingOverridePolicy {
  return policy ?? DEFAULT_TAVERN_SAMPLING_OVERRIDE_POLICY;
}

export const TAVERN_INLINE_CUSTOM_PROMPT_MAX_CHARS = 64_000 as const;
export const TAVERN_PROMPT_CONTENT_OVERRIDE_MAX_CHARS = 128_000 as const;
export const TAVERN_OVERRIDE_RECORD_MAX_ENTRIES = 512 as const;
export const TAVERN_OVERRIDE_KEY_MAX_CHARS = 256 as const;
export const TAVERN_MACRO_VAR_VALUE_MAX_CHARS = 16_000 as const;
