import {
  isCliProtocol,
  resolveModelInfoWithDefaults,
  type PiNativeEnhancedAttempt,
  type PiNativeEnhancedGoalRef,
  type EnhancedModelAssignment,
  type ModelConfig,
} from '@closure/shared-contracts';
import type { NativeConfiguredRole } from './nativeOperation';
import type { NativeEnhancedCapture } from './nativeEnhancedCapture';
import {
  selectNativeDirectAssignments,
  selectNativeTvdAssignment,
  nativeEnhancedGeneratorAvailable,
} from './nativeEnhancedCapture';
import { nativeDecisionIdentity } from './nativeDecisionIdentity';
import { assignmentThinkingControl } from '@closure/desktop-agent';

export interface NativeEnhancedAttemptBinding {
  readonly version: 1;
  readonly ref: PiNativeEnhancedGoalRef;
  readonly role: string;
  readonly phase: 'normal' | 'requirements' | 'direct' | 'tagged' | 'tvd';
  readonly directIndex?: number;
  readonly taggedIndex?: number;
  readonly lastCompleteTaggedIndex?: number;
}
const issued = new WeakMap<PiNativeEnhancedAttempt, NativeEnhancedAttemptBinding>();
export function issueNativeEnhancedAttempt(
  binding: NativeEnhancedAttemptBinding,
): PiNativeEnhancedAttempt {
  const token: PiNativeEnhancedAttempt = Object.freeze({ kind: 'native-enhanced-attempt' });
  issued.set(token, structuredClone(binding));
  return token;
}
export function consumeNativeEnhancedAttempt(
  token: PiNativeEnhancedAttempt,
  ref: PiNativeEnhancedGoalRef['operation'],
  role: string,
): NativeEnhancedAttemptBinding {
  const binding = issued.get(token);
  if (
    !binding ||
    binding.role !== role ||
    nativeDecisionIdentity(binding.ref.operation) !== nativeDecisionIdentity(ref)
  )
    throw new Error('native-enhanced-attempt-untrusted');
  return structuredClone(binding);
}
/** A persisted opaque selection names a position in the original frozen pool.
 * Neither model output nor a caller-provided arbitrary ModelRef selects a key. */
export function nativeEnhancedRole(
  base: NativeConfiguredRole,
  capture: NativeEnhancedCapture,
  binding: NativeEnhancedAttemptBinding,
  current?: Pick<ModelConfig, 'keys'>,
): NativeConfiguredRole {
  if (binding.version !== 1 || !binding.ref.goalKey || !binding.role)
    throw new Error('native-enhanced-selection-corrupt');
  if (binding.phase === 'normal') return { ...base };
  const tagged = capture.config.taggedRetry.enabled ? capture.config.taggedRetry.models : [];
  const index = (value: number | undefined) =>
    value !== undefined && Number.isSafeInteger(value) && value >= 0 && value < tagged.length;
  let assignment: EnhancedModelAssignment | undefined;
  if (binding.phase === 'direct') {
    const direct = selectNativeDirectAssignments(capture.config);
    const directIndex = binding.directIndex ?? 0;
    if (!Number.isSafeInteger(directIndex) || directIndex < 0 || directIndex >= direct.length)
      throw new Error('native-enhanced-direct-selection-unavailable');
    assignment = direct[directIndex];
  } else if (binding.phase === 'tagged') {
    if (!index(binding.taggedIndex))
      throw new Error('native-enhanced-tagged-selection-unavailable');
    assignment = tagged[binding.taggedIndex!];
  } else if (binding.phase === 'tvd') {
    if (binding.lastCompleteTaggedIndex !== undefined && !index(binding.lastCompleteTaggedIndex))
      throw new Error('native-enhanced-last-tagged-unavailable');
    const last =
      binding.lastCompleteTaggedIndex === undefined
        ? undefined
        : tagged[binding.lastCompleteTaggedIndex];
    const config =
      current && capture.config.tvdModel.mode === 'tagged' && !last
        ? {
            ...capture.config,
            tvdModel: {
              ...capture.config.tvdModel,
              models: capture.config.tvdModel.models.filter((model) =>
                nativeEnhancedGeneratorAvailable(capture, model, current),
              ),
            },
          }
        : capture.config;
    assignment = selectNativeTvdAssignment(config, base.modelRef, last);
    if (capture.config.tvdModel.mode === 'original') {
      const baseKey = current?.keys.find((item) => item.id === base.modelRef.keyId);
      const isApiTarget =
        !baseKey || (!isCliProtocol(baseKey.protocol) && baseKey.protocol !== 'openai-chatgpt');
      const generation = { ...base.generation };
      // P1 Prompt Caching: allow TVD solver multi-round loops on cache-capable APIs to enable cacheControl.
      if (isApiTarget && generation.cacheControl === undefined) generation.cacheControl = true;
      return { ...base, fallbacks: [], generation };
    }
  } else if (binding.phase !== 'requirements') throw new Error('native-enhanced-selection-phase');
  if (!assignment) return { ...base, fallbacks: [] };
  if (current && !nativeEnhancedGeneratorAvailable(capture, assignment, current))
    throw new Error('enhanced-generation/selected-generator-registration-changed');

  // P0 B-10: Cross-protocol & cross-model capability adaptation.
  const targetKey = current?.keys.find((item) => item.id === assignment.keyId);
  const targetModel = targetKey?.models.find(
    (item) => item.id === assignment.modelId && item.enabled,
  );
  const targetProtocol = targetKey?.protocol;
  const targetIsCli = targetProtocol !== undefined && isCliProtocol(targetProtocol);
  const targetIsChatGptPlan = targetProtocol === 'openai-chatgpt';

  const explicitThinking = assignmentThinkingControl(assignment);
  const generation = { ...base.generation };
  if (explicitThinking !== undefined) {
    generation.thinking = explicitThinking;
  } else if (targetIsCli && generation.thinking === undefined) {
    generation.thinking = { level: 'auto' };
  }

  let maxOutputTokens = base.maxOutputTokens;
  let apiDefaultMaxOutputTokens = base.apiDefaultMaxOutputTokens;
  let apiOnlyGenerationKeys = base.apiOnlyGenerationKeys;

  if (targetIsCli || targetIsChatGptPlan) {
    // CLI Bridge and ChatGPT Plan reject HTTP-API-only controls and mismatched small caps.
    delete generation.temperature;
    delete generation.cacheControl;
    apiDefaultMaxOutputTokens = undefined;
    apiOnlyGenerationKeys = undefined;
    const configuredCap = targetModel?.defaults?.maxOutputTokens;
    maxOutputTokens =
      configuredCap !== undefined && Number.isSafeInteger(configuredCap) && configuredCap > 0
        ? configuredCap
        : undefined;
  } else {
    // HTTP API target: clamp output token caps to target model capability if known.
    const modelInfo = targetKey
      ? resolveModelInfoWithDefaults(assignment.modelId, targetModel?.defaults)
      : undefined;
    const targetCap = targetModel?.defaults?.maxOutputTokens ?? modelInfo?.limits?.maxOutputTokens;
    if (targetCap !== undefined && Number.isSafeInteger(targetCap) && targetCap > 0) {
      if (maxOutputTokens !== undefined && maxOutputTokens > targetCap) maxOutputTokens = targetCap;
      if (apiDefaultMaxOutputTokens !== undefined && apiDefaultMaxOutputTokens > targetCap)
        apiDefaultMaxOutputTokens = targetCap;
    }
    // P1 Prompt Caching: enable prompt caching for TVD solver multi-round loop on API protocols.
    if (binding.phase === 'tvd' && generation.cacheControl === undefined) {
      generation.cacheControl = true;
    }
  }

  const effectiveThinking = generation.thinking;
  const thinkingLevel: NativeConfiguredRole['thinkingLevel'] =
    effectiveThinking === undefined
      ? explicitThinking === undefined
        ? base.thinkingLevel
        : 'off'
      : effectiveThinking.level === 'auto' || effectiveThinking.level === 'custom'
        ? 'off'
        : effectiveThinking.level;

  const {
    maxOutputTokens: _oldMaxOutputTokens,
    apiDefaultMaxOutputTokens: _oldApiDefaultMaxOutputTokens,
    apiOnlyGenerationKeys: _oldApiOnlyGenerationKeys,
    ...restBase
  } = base;
  return {
    ...restBase,
    modelRef: { keyId: assignment.keyId, modelId: assignment.modelId },
    fallbacks: [],
    generation,
    thinkingLevel,
    ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
    ...(apiDefaultMaxOutputTokens === undefined ? {} : { apiDefaultMaxOutputTokens }),
    ...(apiOnlyGenerationKeys === undefined ? {} : { apiOnlyGenerationKeys }),
  };
}
