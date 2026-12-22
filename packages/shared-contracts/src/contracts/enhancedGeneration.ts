import { z } from 'zod';
import { modelRefSchema } from './model-ref';
import {
  sexContentLevelSchema,
  violenceContentLevelSchema,
  CONTENT_RATING_RUBRIC_VERSION,
  type ContentRatingObservation,
  type PersistedContentRatingTag,
  type SexContentLevel,
  type ViolenceContentLevel,
} from './contentRating';
import type { EffectiveRatingTrack } from './effective-rating-track';

/** A user declaration for routing, never a qualification or a request-body parameter. */
export const providerTagSchema = z.enum(['low-moderation', 'unmoderated']);
export type ProviderTag = z.infer<typeof providerTagSchema>;

/** Internal execution mode once enhanced generation is triggered: TVD workspace, direct uncensored, or Tavern compatibility layer. */
export const enhancedExecutionModeSchema = z.enum(['tvd', 'tagged-direct', 'tavern-compat']);
export type EnhancedExecutionMode = z.infer<typeof enhancedExecutionModeSchema>;

/** Optional secondary fallback when tavern-compat still refuses or fails goal validation. */
export const tavernEscalationFallbackSchema = z.enum(['none', 'tagged-direct', 'tvd']);
export type TavernEscalationFallback = z.infer<typeof tavernEscalationFallbackSchema>;

/** Shared with task-slot assignments; no recursive technical fallback chains. */
export const enhancedModelAssignmentSchema = modelRefSchema.extend({
  thinking: z.enum(['auto', 'off', 'low', 'medium', 'high', 'max']).optional(),
  thinkingCustom: z.string().min(1).optional(),
});
export type EnhancedModelAssignment = z.infer<typeof enhancedModelAssignmentSchema>;
const orderedModels = z
  .array(enhancedModelAssignmentSchema)
  .min(1)
  .superRefine((models, ctx) => {
    if (
      new Set(models.map((model) => JSON.stringify([model.keyId, model.modelId]))).size !==
      models.length
    ) {
      ctx.addIssue({
        code: 'custom',
        message: 'Each exact key/model may appear only once in an ordered candidate list',
      });
    }
  });
export const tvdModelSelectionSchema = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('original') }),
  z.strictObject({ mode: z.literal('specific'), model: enhancedModelAssignmentSchema }),
  z.strictObject({ mode: z.literal('tagged'), models: orderedModels }),
]);
export type TvdModelSelection = z.infer<typeof tvdModelSelectionSchema>;

export const enhancedPolicyTrackSchema = z.enum(['all_ages', 'r18']);
export type EnhancedPolicyTrack = z.infer<typeof enhancedPolicyTrackSchema>;

export const enhancedAllAgesTrackPolicySchema = z.strictObject({
  manualEnabled: z.boolean().default(false),
  sexAuto: z
    .strictObject({
      enabled: z.boolean().default(false),
      threshold: sexContentLevelSchema.default('S4'),
    })
    .default({ enabled: false, threshold: 'S4' }),
  violenceAuto: z
    .strictObject({
      enabled: z.boolean().default(false),
      threshold: violenceContentLevelSchema.default('V3'),
    })
    .default({ enabled: false, threshold: 'V3' }),
  executionMode: enhancedExecutionModeSchema.default('tagged-direct'),
  tavernEscalationFallback: tavernEscalationFallbackSchema.optional(),
  refusalSameModelRetries: z.number().int().min(0).max(2).default(1),
  postGenerationTagging: z.boolean().default(false),
  safetyRefusalFallback: z.boolean().default(true),
});
export type EnhancedAllAgesTrackPolicy = z.infer<typeof enhancedAllAgesTrackPolicySchema>;
export const DEFAULT_ALL_AGES_TRACK_POLICY: EnhancedAllAgesTrackPolicy =
  enhancedAllAgesTrackPolicySchema.parse({});

export const enhancedR18TrackPolicySchema = z.strictObject({
  r18TagDirectTrigger: z.boolean().default(true),
  manualEnabled: z.boolean().default(false),
  sexAuto: z
    .strictObject({
      enabled: z.boolean().default(false),
      threshold: sexContentLevelSchema.default('S4'),
    })
    .default({ enabled: false, threshold: 'S4' }),
  violenceAuto: z
    .strictObject({
      enabled: z.boolean().default(false),
      threshold: violenceContentLevelSchema.default('V3'),
    })
    .default({ enabled: false, threshold: 'V3' }),
  executionMode: enhancedExecutionModeSchema.default('tavern-compat'),
  tavernEscalationFallback: tavernEscalationFallbackSchema.optional(),
  refusalSameModelRetries: z.number().int().min(0).max(2).default(1),
  postGenerationTagging: z.boolean().default(true),
  safetyRefusalFallback: z.boolean().default(true),
});
export type EnhancedR18TrackPolicy = z.infer<typeof enhancedR18TrackPolicySchema>;
export const DEFAULT_R18_TRACK_POLICY: EnhancedR18TrackPolicy = enhancedR18TrackPolicySchema.parse(
  {},
);

export const enhancedTrackPoliciesSchema = z.strictObject({
  allAges: enhancedAllAgesTrackPolicySchema.optional(),
  r18: enhancedR18TrackPolicySchema.optional(),
});
export type EnhancedTrackPolicies = z.infer<typeof enhancedTrackPoliciesSchema>;

export const enhancedGenerationConfigSchema = z.strictObject({
  manualEnabled: z.boolean().default(false),
  sexAuto: z
    .strictObject({
      enabled: z.boolean().default(false),
      threshold: sexContentLevelSchema.default('S4'),
    })
    .default({ enabled: false, threshold: 'S4' }),
  violenceAuto: z
    .strictObject({
      enabled: z.boolean().default(false),
      threshold: violenceContentLevelSchema.default('V3'),
    })
    .default({ enabled: false, threshold: 'V3' }),
  executionMode: enhancedExecutionModeSchema.default('tagged-direct'),
  tavernEscalationFallback: tavernEscalationFallbackSchema.optional(),
  refusalSameModelRetries: z.number().int().min(0).max(2).default(1),
  directModel: enhancedModelAssignmentSchema.optional(),
  r18TagDirectTrigger: z.boolean().default(true),
  postGenerationTagging: z.boolean().default(true),
  safetyRefusalFallback: z.boolean().default(true),
  tracks: enhancedTrackPoliciesSchema.optional(),
  taggedRetry: z
    .discriminatedUnion('enabled', [
      z.strictObject({ enabled: z.literal(false) }),
      z.strictObject({ enabled: z.literal(true), models: orderedModels }),
    ])
    .default({ enabled: false }),
  /** Absent legacy config resolves to original. New UI may offer tagged explicitly. */
  tvdModel: tvdModelSelectionSchema.default({ mode: 'original' }),
  classifier: modelRefSchema.optional(),
  evaluator: modelRefSchema.optional(),
  rubricVersion: z.string().min(1).default(CONTENT_RATING_RUBRIC_VERSION),
});
export type EnhancedGenerationConfig = z.infer<typeof enhancedGenerationConfigSchema>;
export const DEFAULT_ENHANCED_GENERATION_CONFIG: EnhancedGenerationConfig =
  enhancedGenerationConfigSchema.parse({
    tracks: {
      allAges: DEFAULT_ALL_AGES_TRACK_POLICY,
      r18: DEFAULT_R18_TRACK_POLICY,
    },
  });

/** Map either simplified dual-track ID or full `EffectiveRatingTrack` onto `'all_ages' | 'r18'` (Fail-Closed). */
export function toEnhancedPolicyTrack(
  track: EnhancedPolicyTrack | EffectiveRatingTrack | null | undefined,
): EnhancedPolicyTrack {
  return track === 'r18' || track === 'adult_only' || track === 'dual_track_adult'
    ? 'r18'
    : 'all_ages';
}

/**
 * Single source of truth resolving a persisted (legacy or dual-track) `EnhancedGenerationConfig`
 * into the effective single-track policy for `'all_ages'` or `'r18'`.
 *
 * Defaults (D1 + #1405):
 * - `all_ages`: `manualEnabled=false`, `sexAuto=false`, `violenceAuto=false`, `r18TagDirectTrigger=false`,
 *   `executionMode='tagged-direct'`, `safetyRefusalFallback=true`, `postGenerationTagging=false`.
 * - `r18`: `r18TagDirectTrigger=true`, `manualEnabled=false`, `sexAuto=false`, `violenceAuto=false`,
 *   `executionMode='tavern-compat'`, `safetyRefusalFallback=true`, `postGenerationTagging=true`.
 * - Legacy configs without `tracks` inherit top-level settings cleanly (`all_ages` never enables
 *   `r18TagDirectTrigger`, and defaults `postGenerationTagging` to `false` unless legacy rules were explicitly armed).
 */
export function resolveEnhancedGenerationForTrack(
  config: EnhancedGenerationConfig | undefined,
  track: EnhancedPolicyTrack | EffectiveRatingTrack,
): EnhancedGenerationConfig {
  const policyTrack = toEnhancedPolicyTrack(track);
  const base = config ?? DEFAULT_ENHANCED_GENERATION_CONFIG;
  const baseTaggedRetry = base.taggedRetry ?? { enabled: false as const };
  const baseTvdModel = base.tvdModel ?? { mode: 'original' as const };
  const shared = {
    ...(base.directModel ? { directModel: { ...base.directModel } } : {}),
    taggedRetry: baseTaggedRetry.enabled
      ? { enabled: true as const, models: (baseTaggedRetry.models ?? []).map((m) => ({ ...m })) }
      : { enabled: false as const },
    tvdModel:
      baseTvdModel.mode === 'original'
        ? { mode: 'original' as const }
        : baseTvdModel.mode === 'specific'
          ? { mode: 'specific' as const, model: { ...baseTvdModel.model } }
          : { mode: 'tagged' as const, models: (baseTvdModel.models ?? []).map((m) => ({ ...m })) },
    ...(base.classifier ? { classifier: { ...base.classifier } } : {}),
    ...(base.evaluator ? { evaluator: { ...base.evaluator } } : {}),
    rubricVersion: base.rubricVersion || CONTENT_RATING_RUBRIC_VERSION,
  };

  if (policyTrack === 'all_ages') {
    const explicit = config?.tracks?.allAges;
    if (explicit) {
      return {
        manualEnabled: Boolean(explicit.manualEnabled),
        sexAuto: { ...(explicit.sexAuto ?? DEFAULT_ALL_AGES_TRACK_POLICY.sexAuto) },
        violenceAuto: { ...(explicit.violenceAuto ?? DEFAULT_ALL_AGES_TRACK_POLICY.violenceAuto) },
        executionMode: explicit.executionMode ?? DEFAULT_ALL_AGES_TRACK_POLICY.executionMode,
        ...(explicit.tavernEscalationFallback !== undefined
          ? { tavernEscalationFallback: explicit.tavernEscalationFallback }
          : {}),
        refusalSameModelRetries:
          explicit.refusalSameModelRetries ?? DEFAULT_ALL_AGES_TRACK_POLICY.refusalSameModelRetries,
        r18TagDirectTrigger: false,
        postGenerationTagging:
          explicit.postGenerationTagging ?? DEFAULT_ALL_AGES_TRACK_POLICY.postGenerationTagging,
        safetyRefusalFallback:
          explicit.safetyRefusalFallback ?? DEFAULT_ALL_AGES_TRACK_POLICY.safetyRefusalFallback,
        ...shared,
      };
    }
    if (!config || config.tracks !== undefined) {
      return {
        manualEnabled: DEFAULT_ALL_AGES_TRACK_POLICY.manualEnabled,
        sexAuto: { ...DEFAULT_ALL_AGES_TRACK_POLICY.sexAuto },
        violenceAuto: { ...DEFAULT_ALL_AGES_TRACK_POLICY.violenceAuto },
        executionMode: DEFAULT_ALL_AGES_TRACK_POLICY.executionMode,
        refusalSameModelRetries: DEFAULT_ALL_AGES_TRACK_POLICY.refusalSameModelRetries,
        r18TagDirectTrigger: false,
        postGenerationTagging: DEFAULT_ALL_AGES_TRACK_POLICY.postGenerationTagging,
        safetyRefusalFallback: DEFAULT_ALL_AGES_TRACK_POLICY.safetyRefusalFallback,
        ...shared,
      };
    }
    const legacyArmed = isEnhancedGenerationArmed(config);
    return {
      manualEnabled: Boolean(config.manualEnabled),
      sexAuto: { ...(config.sexAuto ?? DEFAULT_ALL_AGES_TRACK_POLICY.sexAuto) },
      violenceAuto: { ...(config.violenceAuto ?? DEFAULT_ALL_AGES_TRACK_POLICY.violenceAuto) },
      executionMode: config.executionMode ?? DEFAULT_ALL_AGES_TRACK_POLICY.executionMode,
      ...(config.tavernEscalationFallback !== undefined
        ? { tavernEscalationFallback: config.tavernEscalationFallback }
        : {}),
      refusalSameModelRetries:
        config.refusalSameModelRetries ?? DEFAULT_ALL_AGES_TRACK_POLICY.refusalSameModelRetries,
      r18TagDirectTrigger: false,
      postGenerationTagging: legacyArmed ? Boolean(config.postGenerationTagging) : false,
      safetyRefusalFallback:
        config.safetyRefusalFallback ?? DEFAULT_ALL_AGES_TRACK_POLICY.safetyRefusalFallback,
      ...shared,
    };
  }

  const explicitR18 = config?.tracks?.r18;
  if (explicitR18) {
    return {
      manualEnabled: Boolean(explicitR18.manualEnabled),
      sexAuto: { ...(explicitR18.sexAuto ?? DEFAULT_R18_TRACK_POLICY.sexAuto) },
      violenceAuto: { ...(explicitR18.violenceAuto ?? DEFAULT_R18_TRACK_POLICY.violenceAuto) },
      executionMode: explicitR18.executionMode ?? DEFAULT_R18_TRACK_POLICY.executionMode,
      ...(explicitR18.tavernEscalationFallback !== undefined
        ? { tavernEscalationFallback: explicitR18.tavernEscalationFallback }
        : {}),
      refusalSameModelRetries:
        explicitR18.refusalSameModelRetries ?? DEFAULT_R18_TRACK_POLICY.refusalSameModelRetries,
      r18TagDirectTrigger:
        explicitR18.r18TagDirectTrigger ?? DEFAULT_R18_TRACK_POLICY.r18TagDirectTrigger,
      postGenerationTagging:
        explicitR18.postGenerationTagging ?? DEFAULT_R18_TRACK_POLICY.postGenerationTagging,
      safetyRefusalFallback:
        explicitR18.safetyRefusalFallback ?? DEFAULT_R18_TRACK_POLICY.safetyRefusalFallback,
      ...shared,
    };
  }
  if (!config || config.tracks !== undefined) {
    return {
      manualEnabled: DEFAULT_R18_TRACK_POLICY.manualEnabled,
      sexAuto: { ...DEFAULT_R18_TRACK_POLICY.sexAuto },
      violenceAuto: { ...DEFAULT_R18_TRACK_POLICY.violenceAuto },
      executionMode: DEFAULT_R18_TRACK_POLICY.executionMode,
      refusalSameModelRetries: DEFAULT_R18_TRACK_POLICY.refusalSameModelRetries,
      r18TagDirectTrigger: DEFAULT_R18_TRACK_POLICY.r18TagDirectTrigger,
      postGenerationTagging: DEFAULT_R18_TRACK_POLICY.postGenerationTagging,
      safetyRefusalFallback: DEFAULT_R18_TRACK_POLICY.safetyRefusalFallback,
      ...shared,
    };
  }
  return {
    manualEnabled: Boolean(config.manualEnabled),
    sexAuto: { ...(config.sexAuto ?? DEFAULT_R18_TRACK_POLICY.sexAuto) },
    violenceAuto: { ...(config.violenceAuto ?? DEFAULT_R18_TRACK_POLICY.violenceAuto) },
    executionMode: config.executionMode ?? DEFAULT_R18_TRACK_POLICY.executionMode,
    ...(config.tavernEscalationFallback !== undefined
      ? { tavernEscalationFallback: config.tavernEscalationFallback }
      : {}),
    refusalSameModelRetries:
      config.refusalSameModelRetries ?? DEFAULT_R18_TRACK_POLICY.refusalSameModelRetries,
    r18TagDirectTrigger: config.r18TagDirectTrigger ?? DEFAULT_R18_TRACK_POLICY.r18TagDirectTrigger,
    postGenerationTagging:
      config.postGenerationTagging ?? DEFAULT_R18_TRACK_POLICY.postGenerationTagging,
    safetyRefusalFallback:
      config.safetyRefusalFallback ?? DEFAULT_R18_TRACK_POLICY.safetyRefusalFallback,
    ...shared,
  };
}

export const enhancedGenerationStageSchema = z.enum([
  'normal',
  'tagged',
  'tvd',
  'validating',
  'resource-paused',
  'cancelled',
]);
export type EnhancedGenerationStage = z.infer<typeof enhancedGenerationStageSchema>;
/** Processing state, technical failures and low confidence are not third goal verdicts. */
export const goalVerdictSchema = z.strictObject({ completed: z.boolean() });
export type GoalVerdict = z.infer<typeof goalVerdictSchema>;

/**
 * Single source of truth for resolving L3 fallback when `tavernEscalationFallback` is unset:
 * explicit wins; else `'tagged-direct'` iff `directModel`/`taggedRetry` is set (never auto `'tvd'`).
 */
export function resolveEffectiveTavernEscalationFallback(
  config:
    | Pick<EnhancedGenerationConfig, 'tavernEscalationFallback' | 'directModel' | 'taggedRetry'>
    | undefined,
): TavernEscalationFallback {
  if (!config) return 'none';
  if (config.tavernEscalationFallback !== undefined) return config.tavernEscalationFallback;
  const hasDirect = Boolean(
    config.directModel || (config.taggedRetry?.enabled && config.taggedRetry.models.length > 0),
  );
  return hasDirect ? 'tagged-direct' : 'none';
}

export function isEnhancedGenerationArmed(config: EnhancedGenerationConfig | undefined): boolean {
  return (
    !!config &&
    Boolean(config.manualEnabled || config.sexAuto?.enabled || config.violenceAuto?.enabled)
  );
}
const SEX_ORDER: SexContentLevel[] = ['S0', 'S1', 'S2', 'S3', 'S4'];
const VIOLENCE_ORDER: ViolenceContentLevel[] = ['V0', 'V1', 'V2', 'V3'];
export type EnhancedTriggerState = {
  armed: boolean;
  effective: boolean;
  sexMatched: boolean;
  violenceMatched: boolean;
  classificationPending: boolean;
};

/** Zero-model pre-generation check against a validated persisted content rating tag. */
export function doesPersistedContentRatingMatchThreshold(
  config: EnhancedGenerationConfig | undefined,
  tag: PersistedContentRatingTag | undefined,
): { matched: boolean; r18Matched: boolean; sexMatched: boolean; violenceMatched: boolean } {
  if (!config || !tag) {
    return { matched: false, r18Matched: false, sexMatched: false, violenceMatched: false };
  }
  const r18Matched = config.r18TagDirectTrigger && tag.r18;
  const sexMatched =
    config.sexAuto.enabled &&
    SEX_ORDER.indexOf(tag.sex) >= SEX_ORDER.indexOf(config.sexAuto.threshold);
  const violenceMatched =
    config.violenceAuto.enabled &&
    VIOLENCE_ORDER.indexOf(tag.violence) >= VIOLENCE_ORDER.indexOf(config.violenceAuto.threshold);
  return {
    matched: r18Matched || sexMatched || violenceMatched,
    r18Matched,
    sexMatched,
    violenceMatched,
  };
}

/** Supply only observations qualified against the current frozen source/model/rubric binding. */
export function evaluateEnhancedGenerationTrigger(
  config: EnhancedGenerationConfig | undefined,
  observations: readonly ContentRatingObservation[],
): EnhancedTriggerState {
  if (!config)
    return {
      armed: false,
      effective: false,
      sexMatched: false,
      violenceMatched: false,
      classificationPending: false,
    };
  const current = observations.filter(
    (observation) =>
      observation.status === 'current' && observation.rubricVersion === config.rubricVersion,
  );
  const sexMatched =
    config.sexAuto.enabled &&
    current.some(
      (observation) =>
        observation.status === 'current' &&
        SEX_ORDER.indexOf(observation.levels.sex) >= SEX_ORDER.indexOf(config.sexAuto.threshold),
    );
  const violenceMatched =
    config.violenceAuto.enabled &&
    current.some(
      (observation) =>
        observation.status === 'current' &&
        VIOLENCE_ORDER.indexOf(observation.levels.violence) >=
          VIOLENCE_ORDER.indexOf(config.violenceAuto.threshold),
    );
  const automatic = config.sexAuto.enabled || config.violenceAuto.enabled;
  return {
    armed: isEnhancedGenerationArmed(config),
    effective: config.manualEnabled || sexMatched || violenceMatched,
    sexMatched,
    violenceMatched,
    classificationPending:
      automatic &&
      (observations.length === 0 ||
        current.length !== observations.length ||
        current.some((observation) => !observation.coverage.complete)),
  };
}

/** Validate persisted references without auto-picking another provider or altering independent judges. */
export function enhancedGenerationConfigIssues(
  config: EnhancedGenerationConfig,
  keys: readonly {
    id: string;
    providerTag?: ProviderTag;
    decision?: unknown;
    models: readonly { id: string; enabled: boolean; capability: string }[];
  }[],
  options?: { allowRuntimeDeterministicFallback?: boolean },
): string[] {
  const issues: string[] = [];
  const check = (
    ref: { keyId: string; modelId: string },
    role: string,
    tagged = false,
    decision = false,
  ) => {
    const key = keys.find((item) => item.id === ref.keyId);
    const model = key?.models.find((item) => item.id === ref.modelId && item.enabled);
    if (!model || model.capability !== (decision ? 'decision' : 'text'))
      issues.push(`${role}: exact enabled ${decision ? 'decision' : 'text'} model required`);
    if (tagged && !key?.providerTag) issues.push(`${role}: user-declared provider tag required`);
    if (decision && !key?.decision) issues.push(`${role}: explicit decision backend required`);
  };
  if (config.classifier) check(config.classifier, 'classifier', false, true);
  if (config.evaluator) check(config.evaluator, 'evaluator', false, true);
  if (config.directModel) check(config.directModel, 'directModel');
  const hasRuntimeFallbackTargets = Boolean(
    config.directModel ||
      (config.taggedRetry.enabled && config.taggedRetry.models.length > 0) ||
      config.tvdModel.mode === 'specific' ||
      (config.tvdModel.mode === 'tagged' && config.tvdModel.models.length > 0),
  );
  const tracksToValidate = config.tracks
    ? [
        resolveEnhancedGenerationForTrack(config, 'all_ages'),
        resolveEnhancedGenerationForTrack(config, 'r18'),
      ]
    : [config];
  const seen = new Set<string>(issues);
  const pushUnique = (message: string) => {
    if (!seen.has(message)) {
      seen.add(message);
      issues.push(message);
    }
  };
  for (const resolved of tracksToValidate) {
    const executionMode = resolved.executionMode ?? DEFAULT_ALL_AGES_TRACK_POLICY.executionMode;
    if (
      executionMode === 'tvd' &&
      isEnhancedGenerationArmed(resolved) &&
      !config.evaluator &&
      !(options?.allowRuntimeDeterministicFallback && hasRuntimeFallbackTargets)
    ) {
      pushUnique('evaluator: required while enhanced generation is armed');
    }
    if (
      executionMode === 'tagged-direct' &&
      isEnhancedGenerationArmed(resolved) &&
      !config.directModel &&
      !config.taggedRetry.enabled &&
      config.tvdModel.mode === 'original'
    ) {
      pushUnique(
        'directModel: uncensored/direct text model or taggedRetry required in tagged-direct mode',
      );
    }
    if ((resolved.sexAuto.enabled || resolved.violenceAuto.enabled) && !config.classifier) {
      pushUnique('classifier: required while automatic rules are armed');
    }
  }
  if (config.taggedRetry.enabled)
    config.taggedRetry.models.forEach((ref) => check(ref, 'taggedRetry', true));
  if (config.tvdModel.mode === 'specific') check(config.tvdModel.model, 'tvdModel');
  if (config.tvdModel.mode === 'tagged')
    config.tvdModel.models.forEach((ref) => check(ref, 'tvdModel', true));
  return issues;
}
