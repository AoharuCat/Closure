import type { TaskPresetMutationResult, TaskPresetSummary } from '@closure/shared-contracts';
import { callDesktopFallback } from './callDesktop';

export const listTaskPresets = (): Promise<TaskPresetSummary[] | null> =>
  callDesktopFallback('settings', 'listTaskPresets', null);
export const saveTaskPreset = (
  name: string,
  local?: boolean,
): Promise<TaskPresetMutationResult | null> =>
  callDesktopFallback('settings', 'saveTaskPreset', null, {
    name,
    ...(local === true ? { local: true } : {}),
  });
export const setTaskPresetLocal = (
  name: string,
  local: boolean,
): Promise<TaskPresetMutationResult | null> =>
  callDesktopFallback('settings', 'setTaskPresetLocal', null, { name, local });
export const applyTaskPreset = (name: string): Promise<TaskPresetMutationResult | null> =>
  callDesktopFallback('settings', 'applyTaskPreset', null, { name });
export const deleteTaskPreset = (name: string): Promise<TaskPresetMutationResult | null> =>
  callDesktopFallback('settings', 'deleteTaskPreset', null, { name });
