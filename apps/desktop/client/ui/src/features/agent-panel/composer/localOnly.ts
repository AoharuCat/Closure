import { useCallback } from 'react';
import type {
  CreativePreferences,
  ModelConfig,
  ModelRef,
  TaskPresetSummary,
} from '@closure/shared-contracts';
import { isLocalModelRef } from '@closure/shared-contracts';
import { listTaskPresets } from '../../../shared/api/taskPresets';
import {
  isLocalOnlyProject,
  localOnlyDialogueReady,
} from '../../../shared/model/localOnlyReadiness';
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

/**
 * Fail-closed front-end preflight for a local-only project. Only the dialogue primary that will
 * dispatch (plus an enabled local text model) must be local, even under a local-marked preset.
 * Non-dialogue slots and fallback chains stay untouched: the shell drops cloud fallbacks at
 * dispatch (`filterLocalFallbacks`) and enforces local-only on other slots at their own dispatch.
 */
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
    if (current?.local !== true) return { ok: false, messageKey: 'agent.localOnlySendBlocked' };
  }
  return localOnlyDialogueReady(modelConfig)
    ? { ok: true }
    : { ok: false, messageKey: 'agent.localOnlyInvalidConfig' };
}

/**
 * Async local-only preflight before clearing the composer or dispatching. Takes the composer send
 * lock synchronously, checks session switching across the await, and keeps the lock held on success
 * until the caller's `finally` releases it.
 */
export async function guardLocalOnlySend(
  lock: { current: boolean },
  setPending: (pending: boolean) => void,
  t: (key: string) => string,
  capturedKey?: string,
  currentKeyRef?: { current: string },
): Promise<boolean> {
  lock.current = true;
  setPending(true);
  if (!isLocalOnlyProject(useAppStore.getState().creativeFields)) return true;
  let ok = false;
  try {
    const verdict = await evaluateLocalOnlySendReadiness(useAppStore.getState().modelConfig);
    if (capturedKey !== undefined && currentKeyRef && currentKeyRef.current !== capturedKey) {
      return false;
    }
    ok = verdict.ok;
    if (!verdict.ok) useToastStore.getState().showToast(t(verdict.messageKey), 'warning');
    return ok;
  } finally {
    if (!ok) {
      lock.current = false;
      setPending(false);
    }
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

/** Dialogue slot rewrite: a manual slot change leaves any applied preset (the shell clears it too). */
export function withDialogueTaskModels(
  modelConfig: ModelConfig,
  taskModels: ModelConfig['taskModels'],
): ModelConfig {
  const { activePreset: _leftPreset, ...rest } = modelConfig;
  return { ...rest, taskModels };
}
