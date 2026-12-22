/**
 * Pure zero-dependency per-track isolation helpers for `TavernProjectBinding`.
 * Safe for Electron renderer (`browser-index.ts` / `renderer.ts`) without pulling Zod runtime.
 */

import type { EnhancedPolicyTrack } from './enhancedGeneration';
import type {
  TavernDerivedLeaderExcerpt,
  TavernMatrixUserOverride,
  TavernModelPresetRule,
  TavernProjectBinding,
  TavernSceneKey,
  TavernSceneOverride,
  TavernTrackConfig,
} from './tavernCompatCore';
import type { TavernPromptContentOverride } from './tavernNovelizer';

function cloneSceneOverrides(
  overrides: Partial<Record<TavernSceneKey, TavernSceneOverride>> | undefined,
): Partial<Record<TavernSceneKey, TavernSceneOverride>> {
  const out: Partial<Record<TavernSceneKey, TavernSceneOverride>> = {};
  if (!overrides) return out;
  for (const key of Object.keys(overrides) as TavernSceneKey[]) {
    const val = overrides[key];
    if (val !== undefined) out[key] = { ...val };
  }
  return out;
}

function cloneMatrixUserOverrides(
  items: readonly TavernMatrixUserOverride[] | undefined,
): TavernMatrixUserOverride[] {
  if (!items) return [];
  return items.map((item) => ({
    ...item,
    ...(item.replacesSlots !== undefined ? { replacesSlots: [...item.replacesSlots] } : {}),
    ...(item.conditionTags !== undefined ? { conditionTags: [...item.conditionTags] } : {}),
  }));
}

function cloneDerivedLeaderExcerpts(
  items: readonly TavernDerivedLeaderExcerpt[] | undefined,
): TavernDerivedLeaderExcerpt[] {
  if (!items) return [];
  return items.map((item) => ({ ...item }));
}

function cloneModelOverrides(
  items: readonly TavernModelPresetRule[] | undefined,
): TavernModelPresetRule[] {
  if (!items) return [];
  return items.map((item) => ({ ...item }));
}

function clonePromptContentOverrides(
  overrides: Record<string, TavernPromptContentOverride> | undefined,
): Record<string, TavernPromptContentOverride> | undefined {
  if (overrides === undefined) return undefined;
  const out: Record<string, TavernPromptContentOverride> = {};
  for (const key of Object.keys(overrides)) {
    const entry = overrides[key];
    if (entry !== undefined) out[key] = { ...entry };
  }
  return out;
}

type TrackLikeSource = Omit<TavernTrackConfig, 'enabled'> & { enabled?: boolean };

function cloneTrackConfig(source: TrackLikeSource, enabledOverride?: boolean): TavernTrackConfig {
  return {
    enabled: enabledOverride ?? Boolean(source.enabled),
    activationPolicy: source.activationPolicy ?? 'on_refusal_escalation',
    styleSovereignty: source.styleSovereignty ?? 'tavern_auto_yield',
    routingMode: source.routingMode ?? 'native_per_role',
    activePresetId: source.activePresetId ?? null,
    enabledScriptIds: [...(source.enabledScriptIds ?? [])],
    isolatedScriptIds: [...(source.isolatedScriptIds ?? [])],
    enabledRegexIds: [...(source.enabledRegexIds ?? [])],
    sceneOverrides: cloneSceneOverrides(source.sceneOverrides),
    matrixUserOverrides: cloneMatrixUserOverrides(source.matrixUserOverrides),
    derivedLeaderExcerpts: cloneDerivedLeaderExcerpts(source.derivedLeaderExcerpts),
    modelOverrides: cloneModelOverrides(source.modelOverrides),
    ...(source.presetInheritance !== undefined
      ? { presetInheritance: source.presetInheritance }
      : {}),
    ...(source.inlineCustomPrompt !== undefined
      ? { inlineCustomPrompt: { ...source.inlineCustomPrompt } }
      : {}),
    ...(source.promptEnabledOverrides !== undefined
      ? { promptEnabledOverrides: { ...source.promptEnabledOverrides } }
      : {}),
    ...(source.promptContentOverrides !== undefined
      ? { promptContentOverrides: clonePromptContentOverrides(source.promptContentOverrides) }
      : {}),
    ...(source.autoStripRpInNovel !== undefined
      ? { autoStripRpInNovel: source.autoStripRpInNovel }
      : {}),
    ...(source.regexDisabledOverrides !== undefined
      ? { regexDisabledOverrides: { ...source.regexDisabledOverrides } }
      : {}),
    ...(source.macroVarOverrides !== undefined
      ? { macroVarOverrides: { ...source.macroVarOverrides } }
      : {}),
    ...(source.agySanitizeJailbreakMarkers !== undefined
      ? { agySanitizeJailbreakMarkers: source.agySanitizeJailbreakMarkers }
      : {}),
    ...(source.samplingOverridePolicy !== undefined
      ? { samplingOverridePolicy: source.samplingOverridePolicy }
      : {}),
  };
}

function applyTrackPatch(
  prev: TavernTrackConfig,
  patch: Partial<TavernTrackConfig>,
): TavernTrackConfig {
  const merged: TrackLikeSource = { ...prev };
  for (const key of Object.keys(patch) as Array<keyof TavernTrackConfig>) {
    const val = patch[key];
    if (val === undefined) {
      delete (merged as Record<string, unknown>)[key];
    } else {
      (merged as Record<string, unknown>)[key] = val;
    }
  }
  return cloneTrackConfig(merged);
}

/** Returns a fresh, non-aliased, disabled default `TavernTrackConfig`. */
export function createDefaultTavernTrackConfig(): TavernTrackConfig {
  return {
    enabled: false,
    activationPolicy: 'on_refusal_escalation',
    styleSovereignty: 'tavern_auto_yield',
    routingMode: 'native_per_role',
    activePresetId: null,
    enabledScriptIds: [],
    isolatedScriptIds: [],
    enabledRegexIds: [],
    sceneOverrides: {},
    matrixUserOverrides: [],
    derivedLeaderExcerpts: [],
    modelOverrides: [],
  };
}

/**
 * Resolves the isolated `TavernTrackConfig` for `'all_ages'` or `'r18'`.
 *
 * - Split-mode bindings (`binding.tracks !== undefined`) read ONLY the requested track slot
 *   and return `createDefaultTavernTrackConfig()` when absent (never cross-track or top-level fallback).
 * - Legacy pre-split v1 bindings (`binding.tracks === undefined`) enforce zero cross-track leakage:
 *   an R18-only legacy binding never leaks into `'all_ages'`, and an all-ages-only legacy binding
 *   never leaks into `'r18'`.
 */
export function resolveTavernTrackConfig(
  binding: TavernProjectBinding | null | undefined,
  track: EnhancedPolicyTrack,
): TavernTrackConfig {
  if (!binding) return createDefaultTavernTrackConfig();
  if (binding.tracks !== undefined) {
    const slot = track === 'r18' ? binding.tracks.r18 : binding.tracks.allAges;
    return slot ? cloneTrackConfig(slot) : createDefaultTavernTrackConfig();
  }
  const legacyAllAges = Boolean(binding.enabledTracks?.allAges);
  const legacyR18 = Boolean(binding.enabledTracks?.r18);
  if (track === 'all_ages') {
    if (legacyR18 && !legacyAllAges) return createDefaultTavernTrackConfig();
    return cloneTrackConfig(binding, legacyAllAges);
  }
  if (legacyAllAges && !legacyR18) return createDefaultTavernTrackConfig();
  return cloneTrackConfig(binding, legacyR18);
}

/**
 * Projects `resolveTavernTrackConfig(binding, track)` onto the flat `TavernProjectBinding` shape
 * so downstream carrier/compiler/workbench consumers inspect ONLY that track's isolated config.
 */
export function resolveTavernBindingForTrack(
  binding: TavernProjectBinding | null | undefined,
  track: EnhancedPolicyTrack,
): TavernProjectBinding {
  const cfg = resolveTavernTrackConfig(binding, track);
  const { enabled, ...rest } = cfg;
  return {
    version: 1,
    enabledTracks: {
      allAges: track === 'all_ages' ? enabled : false,
      r18: track === 'r18' ? enabled : false,
    },
    ...rest,
    ...(binding?.updatedAt !== undefined ? { updatedAt: binding.updatedAt } : {}),
  };
}

/**
 * Materializes both tracks into `binding.tracks`, applies `patch` ONLY to `track`,
 * keeps top-level `enabledTracks` synchronized, and clears legacy top-level mutable mirrors
 * so persisted JSON carries zero ambiguous shadow copies.
 */
export function patchTavernBindingForTrack(
  binding: TavernProjectBinding | null | undefined,
  track: EnhancedPolicyTrack,
  patch: Partial<TavernTrackConfig>,
): TavernProjectBinding {
  const prevAllAges = resolveTavernTrackConfig(binding, 'all_ages');
  const prevR18 = resolveTavernTrackConfig(binding, 'r18');
  const nextAllAges = track === 'all_ages' ? applyTrackPatch(prevAllAges, patch) : prevAllAges;
  const nextR18 = track === 'r18' ? applyTrackPatch(prevR18, patch) : prevR18;
  return {
    version: 1,
    enabledTracks: {
      allAges: nextAllAges.enabled,
      r18: nextR18.enabled,
    },
    activationPolicy: 'on_refusal_escalation',
    styleSovereignty: 'tavern_auto_yield',
    routingMode: 'native_per_role',
    activePresetId: null,
    enabledScriptIds: [],
    isolatedScriptIds: [],
    enabledRegexIds: [],
    sceneOverrides: {},
    matrixUserOverrides: [],
    derivedLeaderExcerpts: [],
    modelOverrides: [],
    tracks: {
      allAges: nextAllAges,
      r18: nextR18,
    },
    ...(binding?.updatedAt !== undefined ? { updatedAt: binding.updatedAt } : {}),
  };
}

/** Returns `true` when either `'all_ages'` or `'r18'` track is enabled on `binding`. */
export function isAnyTavernTrackEnabled(binding: TavernProjectBinding | null | undefined): boolean {
  return (
    resolveTavernTrackConfig(binding, 'all_ages').enabled ||
    resolveTavernTrackConfig(binding, 'r18').enabled
  );
}
