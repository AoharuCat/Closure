import { z } from 'zod';
import {
  decisionConnectionSchema,
  enhancedGenerationConfigSchema,
  enhancedGenerationConfigIssues,
  enhancedModelAssignmentSchema,
  isEnhancedGenerationArmed,
  modelRefSchema,
  pricingSchema,
  resolveEnhancedGenerationForTrack,
  type EffectiveRatingTrack,
  type EnhancedGenerationConfig,
  type EnhancedModelAssignment,
  type EnhancedPolicyTrack,
  type ModelConfig,
  type ModelRef,
} from '@closure/shared-contracts';

const frozenGeneratorSchema = z.strictObject({
  assignment: enhancedModelAssignmentSchema,
  providerTag: z.enum(['low-moderation', 'unmoderated']).optional(),
});
const frozenDecisionSchema = z.strictObject({
  modelRef: modelRefSchema,
  connection: decisionConnectionSchema,
  pricing: pricingSchema.optional(),
});
export type FrozenDecisionSelection = z.infer<typeof frozenDecisionSchema>;
export const nativeEnhancedCaptureSchema = z
  .strictObject({
    version: z.literal(1),
    config: enhancedGenerationConfigSchema,
    generators: z.array(frozenGeneratorSchema),
    evaluator: frozenDecisionSchema.optional(),
    classifier: frozenDecisionSchema.optional(),
  })
  .superRefine((value, ctx) => {
    if (
      (value.config.executionMode ?? 'tvd') === 'tvd' &&
      value.evaluator === undefined &&
      selectNativeDirectAssignments(value.config).length === 0 &&
      isEnhancedGenerationArmed(value.config)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['evaluator'],
        message: 'evaluator: required while executionMode is tvd',
      });
    }
  });
export type NativeEnhancedCapture = z.infer<typeof nativeEnhancedCaptureSchema>;

export const sameEnhancedModel = (left: ModelRef, right: ModelRef): boolean =>
  left.keyId === right.keyId && left.modelId === right.modelId;

/** Ordered uncensored/direct text model assignments for tagged-direct mode. */
export function selectNativeDirectAssignments(
  config: EnhancedGenerationConfig,
): EnhancedModelAssignment[] {
  const candidates: EnhancedModelAssignment[] = [
    ...(config.directModel ? [config.directModel] : []),
    ...(config.taggedRetry.enabled ? config.taggedRetry.models : []),
    ...(config.tvdModel.mode === 'specific'
      ? [config.tvdModel.model]
      : config.tvdModel.mode === 'tagged'
        ? config.tvdModel.models
        : []),
  ];
  return candidates.filter(
    (assignment, index) =>
      candidates.findIndex(
        (other) =>
          sameEnhancedModel(other, assignment) &&
          other.thinking === assignment.thinking &&
          other.thinkingCustom === assignment.thinkingCustom,
      ) === index,
  );
}

export function isEnhancedGenerationCapturedOrArmed(
  modelConfig: Pick<ModelConfig, 'keys' | 'enhancedGeneration'>,
  options?: {
    readonly track?: EnhancedPolicyTrack | EffectiveRatingTrack;
    readonly allowChapterTrackOverride?: boolean;
  },
): boolean {
  const config = modelConfig.enhancedGeneration;
  if (!config) return false;
  if (options?.track !== undefined) {
    const resolved = resolveEnhancedGenerationForTrack(config, options.track);
    if (isEnhancedGenerationArmed(resolved)) return true;
    try {
      return captureNativeEnhancedGeneration(modelConfig, options) !== undefined;
    } catch {
      return false;
    }
  }
  if (isEnhancedGenerationArmed(config)) return true;
  if (config.tracks) {
    for (const track of ['all_ages', 'r18'] as const) {
      const resolved = resolveEnhancedGenerationForTrack(config, track);
      if (isEnhancedGenerationArmed(resolved)) return true;
      try {
        if (captureNativeEnhancedGeneration(modelConfig, { track }) !== undefined) return true;
      } catch {
        // continue checking the other track
      }
    }
    return false;
  }
  try {
    return captureNativeEnhancedGeneration(modelConfig) !== undefined;
  } catch {
    return false;
  }
}

/** Capture routing once at admission. Credentials stay in the existing key store. */
export function captureNativeEnhancedGeneration(
  modelConfig: Pick<ModelConfig, 'keys' | 'enhancedGeneration'>,
  options?: {
    readonly track?: EnhancedPolicyTrack | EffectiveRatingTrack;
    readonly allowChapterTrackOverride?: boolean;
  },
): NativeEnhancedCapture | undefined {
  const config = modelConfig.enhancedGeneration;
  if (!config) return undefined;
  const parsed = enhancedGenerationConfigSchema.parse(config);
  const preserveTracksForChapterOverride =
    options?.allowChapterTrackOverride === true ||
    options?.track === 'dual_track_public' ||
    options?.track === 'dual_track_adult';
  const resolved =
    options?.track !== undefined
      ? resolveEnhancedGenerationForTrack(parsed, options.track)
      : parsed.tracks
        ? resolveEnhancedGenerationForTrack(parsed, 'all_ages')
        : parsed;
  const r18ForDual = preserveTracksForChapterOverride
    ? resolveEnhancedGenerationForTrack(parsed, 'r18')
    : undefined;
  const armed =
    isEnhancedGenerationArmed(resolved) ||
    (r18ForDual !== undefined && isEnhancedGenerationArmed(r18ForDual));
  if (!armed) {
    const passiveFor = (cfg: EnhancedGenerationConfig) =>
      (cfg.r18TagDirectTrigger || cfg.safetyRefusalFallback) &&
      (Boolean(cfg.evaluator) ||
        selectNativeDirectAssignments(cfg).length > 0 ||
        cfg.executionMode === 'tavern-compat');
    const hasPassiveTarget =
      passiveFor(resolved) || (r18ForDual !== undefined && passiveFor(r18ForDual));
    if (!hasPassiveTarget) return undefined;
  }
  const active: EnhancedGenerationConfig = preserveTracksForChapterOverride
    ? (() => {
        const allAgesResolved = resolveEnhancedGenerationForTrack(parsed, 'all_ages');
        const r18Resolved = r18ForDual!;
        return {
          ...resolved,
          tracks: {
            allAges: {
              manualEnabled: allAgesResolved.manualEnabled,
              sexAuto: { ...allAgesResolved.sexAuto },
              violenceAuto: { ...allAgesResolved.violenceAuto },
              executionMode: allAgesResolved.executionMode,
              ...(allAgesResolved.tavernEscalationFallback !== undefined
                ? { tavernEscalationFallback: allAgesResolved.tavernEscalationFallback }
                : {}),
              refusalSameModelRetries: allAgesResolved.refusalSameModelRetries,
              postGenerationTagging: allAgesResolved.postGenerationTagging,
              safetyRefusalFallback: allAgesResolved.safetyRefusalFallback,
            },
            r18: {
              r18TagDirectTrigger: r18Resolved.r18TagDirectTrigger,
              manualEnabled: r18Resolved.manualEnabled,
              sexAuto: { ...r18Resolved.sexAuto },
              violenceAuto: { ...r18Resolved.violenceAuto },
              executionMode: r18Resolved.executionMode,
              ...(r18Resolved.tavernEscalationFallback !== undefined
                ? { tavernEscalationFallback: r18Resolved.tavernEscalationFallback }
                : {}),
              refusalSameModelRetries: r18Resolved.refusalSameModelRetries,
              postGenerationTagging: r18Resolved.postGenerationTagging,
              safetyRefusalFallback: r18Resolved.safetyRefusalFallback,
            },
          },
        };
      })()
    : resolved;
  const issues = enhancedGenerationConfigIssues(active, modelConfig.keys, {
    allowRuntimeDeterministicFallback: true,
  });
  if (issues.length) throw new Error(`enhanced-generation/configuration: ${issues.join('; ')}`);
  const decision = (ref: ModelRef) => {
    const key = modelConfig.keys.find((item) => item.id === ref.keyId)!;
    const model = key.models.find((item) => item.id === ref.modelId && item.enabled)!;
    return {
      modelRef: { keyId: key.id, modelId: model.id },
      connection: key.decision!,
      ...(model.pricing === undefined ? {} : { pricing: model.pricing }),
    };
  };
  const assignments: EnhancedModelAssignment[] = [
    ...(active.directModel ? [active.directModel] : []),
    ...(active.taggedRetry.enabled ? active.taggedRetry.models : []),
    ...(active.tvdModel.mode === 'specific'
      ? [active.tvdModel.model]
      : active.tvdModel.mode === 'tagged'
        ? active.tvdModel.models
        : []),
  ];
  // Keep differently configured thinking assignments distinct even for one model.
  const unique = assignments.filter(
    (assignment, index) =>
      assignments.findIndex(
        (other) =>
          sameEnhancedModel(other, assignment) &&
          other.thinking === assignment.thinking &&
          other.thinkingCustom === assignment.thinkingCustom,
      ) === index,
  );
  return nativeEnhancedCaptureSchema.parse({
    version: 1,
    config: active,
    generators: unique.map((assignment) => {
      const key = modelConfig.keys.find((item) => item.id === assignment.keyId)!;
      return {
        assignment,
        ...(key.providerTag === undefined ? {} : { providerTag: key.providerTag }),
      };
    }),
    ...(active.evaluator === undefined ? {} : { evaluator: decision(active.evaluator) }),
    ...(active.classifier === undefined ? {} : { classifier: decision(active.classifier) }),
  });
}

/** A stored capture is a frozen selection, never permission to use a disabled key. */
export function assertNativeEnhancedModelsCurrent(
  capture: NativeEnhancedCapture,
  current: Pick<ModelConfig, 'keys'>,
): void {
  for (const generator of capture.generators) {
    if (!nativeEnhancedGeneratorAvailable(capture, generator.assignment, current)) {
      throw new Error('enhanced-generation/generator-registration-changed');
    }
  }
  assertNativeEnhancedDecisionModelsCurrent(capture, current);
}

export function nativeEnhancedGeneratorAvailable(
  capture: NativeEnhancedCapture,
  assignment: ModelRef,
  current: Pick<ModelConfig, 'keys'>,
): boolean {
  const frozen = capture.generators.find((item) => sameEnhancedModel(item.assignment, assignment));
  if (!frozen) return false;
  const key = current.keys.find((item) => item.id === assignment.keyId);
  const model = key?.models.find((item) => item.id === assignment.modelId && item.enabled);
  return (
    !!model &&
    model.capability === 'text' &&
    !key?.decision &&
    key?.providerTag === frozen.providerTag
  );
}

/** An unused candidate losing eligibility must not invalidate an otherwise
 * current judge or the currently selected native generation. */
export function assertNativeEnhancedDecisionModelsCurrent(
  capture: NativeEnhancedCapture,
  current: Pick<ModelConfig, 'keys'>,
): void {
  for (const selection of [capture.evaluator, capture.classifier]) {
    if (!selection) continue;
    const key = current.keys.find((item) => item.id === selection.modelRef.keyId);
    const model = key?.models.find(
      (item) => item.id === selection.modelRef.modelId && item.enabled,
    );
    if (
      !model ||
      model.capability !== 'decision' ||
      JSON.stringify(key?.decision) !== JSON.stringify(selection.connection) ||
      JSON.stringify(model.pricing) !== JSON.stringify(selection.pricing)
    ) {
      throw new Error('enhanced-generation/decision-registration-changed');
    }
  }
}

/** The last complete tagged candidate chooses TVD; an empty/truncated return does not. */
export function selectNativeTvdAssignment(
  config: EnhancedGenerationConfig,
  original: EnhancedModelAssignment,
  lastCompleteTagged?: ModelRef,
): EnhancedModelAssignment {
  if (config.tvdModel.mode === 'original') return original;
  if (config.tvdModel.mode === 'specific') return config.tvdModel.model;
  if (lastCompleteTagged) {
    const selected = config.taggedRetry.enabled
      ? config.taggedRetry.models.find((model) => sameEnhancedModel(model, lastCompleteTagged))
      : undefined;
    if (!selected) throw new Error('enhanced-generation/last-complete-tagged-model-unavailable');
    return selected;
  }
  const assignment = config.tvdModel.models[0];
  if (!assignment) throw new Error('enhanced-generation/tvd-tagged-model-unavailable');
  return assignment;
}
