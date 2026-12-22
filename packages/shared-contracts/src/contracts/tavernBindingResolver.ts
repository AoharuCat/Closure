/**
 * Pure zero-dependency 5-tier single-source resolver for effective Tavern track configuration.
 * Safe for Electron renderer (`browser-index.ts` / `renderer.ts`) without pulling Zod or Node APIs.
 */

import type { EnhancedPolicyTrack } from './enhancedGeneration';
import type {
  TavernModelPresetRule,
  TavernProjectBinding,
  TavernSceneKey,
  TavernTrackConfig,
} from './tavernCompatCore';
import { resolveTavernTrackConfig } from './tavernTrackBindingHelpers';

export interface TavernTargetModelRef {
  readonly keyId?: string | null;
  readonly modelId?: string | null;
}

export type TavernModelOverrideMatchTier = 'key_model' | 'model' | 'key';

export interface TavernModelOverrideMatch {
  readonly tier: TavernModelOverrideMatchTier;
  readonly rule: TavernModelPresetRule;
  readonly presetId: string | null;
}

export type TavernMatchedPresetSource =
  | 'project_scene_override'
  | 'project_model_override_key_model'
  | 'project_model_override_model'
  | 'project_model_override_key'
  | 'global_model_override_key_model'
  | 'global_model_override_model'
  | 'global_model_override_key'
  | 'project_track_default'
  | 'project_inherit_none'
  | 'global_scene_override'
  | 'global_track_default'
  | 'none';

export interface ResolveEffectiveTavernTrackInput {
  readonly globalBinding: TavernProjectBinding | null | undefined;
  readonly projectBinding: TavernProjectBinding | null | undefined;
  readonly policyTrack: EnhancedPolicyTrack;
  readonly scene: TavernSceneKey;
  readonly targetModel?: TavernTargetModelRef | null;
}

export interface EffectiveTavernTrackResolution {
  readonly enabled: boolean;
  readonly effectiveBinding: TavernProjectBinding;
  readonly effectiveTrack: TavernTrackConfig;
  readonly activePresetId: string | null;
  readonly matchedSource: TavernMatchedPresetSource;
  readonly hasProjectOverride: boolean;
  readonly sceneDisabled: boolean;
}

function normalizeToken(value: string | null | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Matches channel/model preset override rules by strict specificity:
 * `(keyId + modelId)` > `(modelId only)` > `(keyId only)`.
 * Disabled rules (`enabled === false`) are skipped; explicit `presetId: null` is preserved.
 */
export function matchTavernModelOverrideRule(
  rules: readonly TavernModelPresetRule[] | undefined,
  targetModel?: TavernTargetModelRef | null,
): TavernModelOverrideMatch | null {
  if (!rules || rules.length === 0 || !targetModel) return null;
  const targetKeyId = normalizeToken(targetModel.keyId);
  const targetModelId = normalizeToken(targetModel.modelId);
  if (!targetKeyId && !targetModelId) return null;

  let modelOnlyMatch: TavernModelPresetRule | null = null;
  let keyOnlyMatch: TavernModelPresetRule | null = null;

  for (const rule of rules) {
    if (rule.enabled === false) continue;
    const ruleKeyId = normalizeToken(rule.keyId);
    const ruleModelId = normalizeToken(rule.modelId);
    if (!ruleKeyId && !ruleModelId) continue;

    if (ruleKeyId && ruleModelId) {
      if (
        targetKeyId &&
        targetModelId &&
        ruleKeyId === targetKeyId &&
        ruleModelId === targetModelId
      ) {
        return { tier: 'key_model', rule, presetId: rule.presetId ?? null };
      }
      continue;
    }
    if (!ruleKeyId && ruleModelId) {
      if (!modelOnlyMatch && targetModelId && ruleModelId === targetModelId) {
        modelOnlyMatch = rule;
      }
      continue;
    }
    if (ruleKeyId && !ruleModelId) {
      if (!keyOnlyMatch && targetKeyId && ruleKeyId === targetKeyId) {
        keyOnlyMatch = rule;
      }
    }
  }

  if (modelOnlyMatch) {
    return { tier: 'model', rule: modelOnlyMatch, presetId: modelOnlyMatch.presetId ?? null };
  }
  if (keyOnlyMatch) {
    return { tier: 'key', rule: keyOnlyMatch, presetId: keyOnlyMatch.presetId ?? null };
  }
  return null;
}

/**
 * Single source of truth for resolving effective Tavern configuration across
 * global primary binding + optional project override on a strictly isolated `policyTrack`.
 *
 * Preset precedence (highest -> lowest):
 * 1. Project scene override (`projectTrack.sceneOverrides[scene].presetId`, including `null`)
 * 2. Project `modelOverrides` (`keyId+modelId` > `modelId` > `keyId`, including `null`)
 * 3. Global `modelOverrides` (`keyId+modelId` > `modelId` > `keyId`, including `null`)
 * 4. Project track default (`projectTrack.activePresetId`; `presetInheritance === 'none'` stops here)
 * 5. Global default (when no project override, checks `globalTrack.sceneOverrides[scene].presetId` then `globalTrack.activePresetId`)
 */
export function resolveEffectiveTavernTrackConfig(
  input: ResolveEffectiveTavernTrackInput,
): EffectiveTavernTrackResolution {
  const { globalBinding, projectBinding, policyTrack, scene, targetModel } = input;
  const hasProjectOverride = projectBinding !== null && projectBinding !== undefined;

  const globalTrack = resolveTavernTrackConfig(globalBinding, policyTrack);
  const projectTrack = hasProjectOverride
    ? resolveTavernTrackConfig(projectBinding, policyTrack)
    : null;

  const baseTrack = projectTrack ?? globalTrack;
  const enabled = projectTrack !== null ? projectTrack.enabled : globalTrack.enabled;
  const sceneDisabled = baseTrack.sceneOverrides?.[scene]?.enabled === false;

  let activePresetId: string | null = null;
  let matchedSource: TavernMatchedPresetSource = 'none';

  const projectSceneOverride = projectTrack?.sceneOverrides?.[scene];
  if (projectTrack !== null && projectSceneOverride?.presetId !== undefined) {
    activePresetId = projectSceneOverride.presetId ?? null;
    matchedSource = 'project_scene_override';
  } else {
    const projectModelMatch = projectTrack
      ? matchTavernModelOverrideRule(projectTrack.modelOverrides, targetModel)
      : null;
    if (projectModelMatch) {
      activePresetId = projectModelMatch.presetId;
      matchedSource = `project_model_override_${projectModelMatch.tier}`;
    } else {
      const globalModelMatch = matchTavernModelOverrideRule(
        globalTrack.modelOverrides,
        targetModel,
      );
      if (globalModelMatch) {
        activePresetId = globalModelMatch.presetId;
        matchedSource = `global_model_override_${globalModelMatch.tier}`;
      } else if (projectTrack !== null && projectTrack.activePresetId !== null) {
        activePresetId = projectTrack.activePresetId;
        matchedSource = 'project_track_default';
      } else if (projectTrack !== null && projectTrack.presetInheritance === 'none') {
        activePresetId = null;
        matchedSource = 'project_inherit_none';
      } else if (
        !hasProjectOverride &&
        globalTrack.sceneOverrides?.[scene]?.presetId !== undefined
      ) {
        activePresetId = globalTrack.sceneOverrides[scene]!.presetId ?? null;
        matchedSource = 'global_scene_override';
      } else if (globalTrack.activePresetId !== null) {
        activePresetId = globalTrack.activePresetId;
        matchedSource = 'global_track_default';
      }
    }
  }

  const nextSceneOverrides = { ...baseTrack.sceneOverrides };
  if (
    nextSceneOverrides[scene]?.presetId !== undefined &&
    matchedSource !== 'project_scene_override' &&
    matchedSource !== 'global_scene_override'
  ) {
    nextSceneOverrides[scene] = { ...nextSceneOverrides[scene], presetId: activePresetId };
  }

  const effectiveTrack: TavernTrackConfig = {
    ...baseTrack,
    enabled,
    activePresetId,
    sceneOverrides: nextSceneOverrides,
  };

  const { enabled: effectiveEnabled, ...restTrack } = effectiveTrack;
  const updatedAt = projectBinding?.updatedAt ?? globalBinding?.updatedAt;
  const effectiveBinding: TavernProjectBinding = {
    version: 1,
    enabledTracks: {
      allAges: policyTrack === 'all_ages' ? effectiveEnabled : false,
      r18: policyTrack === 'r18' ? effectiveEnabled : false,
    },
    ...restTrack,
    ...(updatedAt !== undefined ? { updatedAt } : {}),
  };

  return {
    enabled: effectiveEnabled,
    effectiveBinding,
    effectiveTrack,
    activePresetId,
    matchedSource,
    hasProjectOverride,
    sceneDisabled,
  };
}
