import { useCallback } from 'react';
import type {
  CreativePreferences,
  ModelConfig,
  ModelRef,
  SlotAssignment,
  TaskPresetSummary,
} from '@closure/shared-contracts';
import {
  hasEnabledLocalTextModel,
  isLocalModelRef,
  validateTaskSlotsLocal,
} from '@closure/shared-contracts';
import { listTaskPresets } from '../../../shared/api/taskPresets';
import { useAppStore } from '../../../shared/store/appStore';
import { useToastStore } from '../../../shared/store/toastStore';

export type LocalOnlySendVerdict = { ok: true } | { ok: false; messageKey: string };
export type LocalDialogueOption = { value: string; label: string };
export type OrderedDialogueOption = {
  option: LocalDialogueOption;
  local: boolean;
  disabled: boolean;
};
export type OrderedPresetChoice = {
  preset: TaskPresetSummary;
  local: boolean;
  disabled: boolean;
};

/** Fail-closed front-end preflight for a local-only project. */
export async function evaluateLocalOnlySendReadiness(
  modelConfig: ModelConfig,
  listPresets: () => Promise<TaskPresetSummary[] | null> = listTaskPresets,
): Promise<LocalOnlySendVerdict> {
  const activePreset = modelConfig.activePreset?.trim();
  if (activePreset) {
    let presets: TaskPresetSummary[] | null;
    try {
      presets = await listPresets();
    } catch {
      presets = null;
    }
    const current = Array.isArray(presets)
      ? presets.find((preset) => preset.name === activePreset)
      : undefined;
    return current?.local === true
      ? { ok: true }
      : { ok: false, messageKey: 'agent.localOnlySendBlocked' };
  }
  const violations = validateTaskSlotsLocal(modelConfig, modelConfig.taskModels ?? {});
  if (violations.length > 0) return { ok: false, messageKey: 'agent.localOnlyInvalidConfig' };
  if (!hasEnabledLocalTextModel(modelConfig)) {
    return { ok: false, messageKey: 'agent.localOnlyInvalidConfig' };
  }
  return { ok: true };
}

/**
 * Async local-only check used before clearing the composer or dispatching.
 * Holds the composer send lock while the active preset is re-validated.
 */
export async function guardLocalOnlySend(
  lock: { current: boolean },
  setPending: (pending: boolean) => void,
  t: (key: string) => string,
): Promise<boolean> {
  const state = useAppStore.getState();
  const preferences = state.creativeFields.creative_preferences as CreativePreferences | undefined;
  if (preferences?.localModelOnly !== true) return true;
  lock.current = true;
  setPending(true);
  try {
    const verdict = await evaluateLocalOnlySendReadiness(state.modelConfig);
    if (verdict.ok) return true;
    useToastStore.getState().showToast(t(verdict.messageKey), 'warning');
    return false;
  } finally {
    lock.current = false;
    setPending(false);
  }
}

export function updateProjectLocalOnly(
  updateField: (field: 'creative_preferences', data: unknown) => void,
  current: CreativePreferences | undefined,
  next: boolean,
): void {
  updateField('creative_preferences', { ...(current ?? {}), localModelOnly: next });
}

export function useProjectLocalOnly() {
  const creativePreferences = useAppStore((state) => state.creativeFields.creative_preferences) as
    | CreativePreferences
    | undefined;
  const updateField = useAppStore((state) => state.updateField);
  const setProjectLocalOnly = useCallback(
    (next: boolean) => updateProjectLocalOnly(updateField, creativePreferences, next),
    [creativePreferences, updateField],
  );
  return { projectLocalOnly: creativePreferences?.localModelOnly === true, setProjectLocalOnly };
}

function parseOptionRef(value: string): ModelRef | null {
  const index = value.indexOf('::');
  if (index <= 0 || index >= value.length - 2) return null;
  return { keyId: value.slice(0, index), modelId: value.slice(index + 2) };
}

export function orderDialogueOptions(
  options: readonly LocalDialogueOption[],
  modelConfig: ModelConfig,
  projectLocalOnly: boolean,
): OrderedDialogueOption[] {
  const entries = options.map((option) => ({
    option,
    local: isLocalModelRef(modelConfig, parseOptionRef(option.value)),
  }));
  if (!projectLocalOnly) return entries.map((entry) => ({ ...entry, disabled: false }));
  return [
    ...entries.filter((entry) => entry.local).map((entry) => ({ ...entry, disabled: false })),
    ...entries.filter((entry) => !entry.local).map((entry) => ({ ...entry, disabled: true })),
  ];
}

export function orderPresetChoices(
  presets: readonly TaskPresetSummary[],
  projectLocalOnly: boolean,
): OrderedPresetChoice[] {
  const entries = presets.map((preset) => ({ preset, local: preset.local === true }));
  if (!projectLocalOnly) return entries.map((entry) => ({ ...entry, disabled: false }));
  return [
    ...entries.filter((entry) => entry.local).map((entry) => ({ ...entry, disabled: false })),
    ...entries.filter((entry) => !entry.local).map((entry) => ({ ...entry, disabled: true })),
  ];
}

export function isLocalOnlyBlocked(
  modelConfig: ModelConfig,
  ref: ModelRef | undefined,
  projectLocalOnly: boolean,
): boolean {
  return projectLocalOnly && ref !== undefined && !isLocalModelRef(modelConfig, ref);
}

export function keepLocalFallbacks(
  fallbacks: SlotAssignment['fallbacks'] | undefined,
  modelConfig: ModelConfig,
  projectLocalOnly: boolean,
): { fallbacks: SlotAssignment['fallbacks'] } | Record<string, never> {
  const kept = projectLocalOnly
    ? fallbacks?.filter((fallback) => isLocalModelRef(modelConfig, fallback))
    : fallbacks;
  return kept && kept.length > 0 ? { fallbacks: kept } : {};
}
