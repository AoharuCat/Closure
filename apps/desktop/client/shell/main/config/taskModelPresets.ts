import { existsSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import {
  taskModelRecordSchema,
  taskPresetNameSchema,
  type TaskPresetMutationResult,
  type TaskPresetSummary,
} from '@closure/shared-contracts';
import {
  readTaskPresetLocal,
  setTaskPresetLocalAtPath,
  taskPresetLocalSummary,
  validateTaskPresetLocal,
} from '../ipc/taskPresetLocalStore';
import { getLogger } from '../logger';
import { invalidateModelConfigCache } from './configPathsAndSecrets';
import { readModelConfig } from './modelConfigReaders';
import {
  getTaskModelPresetsDir,
  getTaskModelsPath,
  readActiveTaskPreset,
  readTaskModelPools,
  readTaskModelSlots,
  taskPresetPath,
  writeTaskModels,
} from './taskModelSlots';

/** Parse + validate the preset name (zod loud reject -> mode A code). */
function parsePresetName(name: unknown): string | null {
  const parsed = taskPresetNameSchema.safeParse(name);
  return parsed.success ? parsed.data : null;
}

export function listTaskPresets(): TaskPresetSummary[] {
  const dir = getTaskModelPresetsDir();
  if (!existsSync(dir)) return [];
  const presets: TaskPresetSummary[] = [];
  for (const file of readdirSync(dir)
    .filter((f) => f.endsWith('.yaml'))
    .sort()) {
    const stem = file.replace(/\.yaml$/, '');
    if (!taskPresetNameSchema.safeParse(stem).success) {
      getLogger().warn(
        { file },
        'task preset file name is not a legal preset name — skipped in list',
      );
      continue;
    }
    try {
      const slots = readTaskModelSlots(path.join(dir, file));
      if (!slots) continue;
      const assignments = Object.values(slots);
      presets.push({
        name: stem,
        slotCount: assignments.length,
        hasFallbacks: assignments.some((a) => (a?.fallbacks?.length ?? 0) > 0),
        ...taskPresetLocalSummary(
          readModelConfig(),
          slots,
          readTaskPresetLocal(path.join(dir, file)),
        ),
      });
    } catch (err) {
      getLogger().warn(
        { err: err instanceof Error ? err.message : String(err), file },
        'task preset read failed — skipped in list',
      );
    }
  }
  return presets;
}

export function saveTaskPreset(input: { name: string; local?: boolean }): TaskPresetMutationResult {
  const name = parsePresetName(input?.name);
  if (!name) return { ok: false, error: 'invalid-name' };
  const slots = readTaskModelSlots();
  if (!slots || Object.keys(slots).length === 0) return { ok: false, error: 'no-slots' };
  const invalid = validateTaskPresetLocal(readModelConfig(), slots, input?.local);
  if (invalid) return invalid;
  const wantsLocal = input?.local === true;
  try {
    writeTaskModels(slots, { filePath: taskPresetPath(name), presetLocal: wantsLocal });
    return { ok: true };
  } catch (err) {
    getLogger().warn(
      { err: err instanceof Error ? err.message : String(err), name },
      'task preset save failed',
    );
    return { ok: false, error: 'operation-failed' };
  }
}

export function setTaskPresetLocal(input: {
  name: string;
  local: boolean;
}): TaskPresetMutationResult {
  const name = parsePresetName(input?.name);
  if (!name) return { ok: false, error: 'invalid-name' };
  return setTaskPresetLocalAtPath(taskPresetPath(name), input?.local === true, {
    readSlots: readTaskModelSlots,
    readConfig: readModelConfig,
  });
}

export function applyTaskPreset(input: { name: string }): TaskPresetMutationResult {
  const name = parsePresetName(input?.name);
  if (!name) return { ok: false, error: 'invalid-name' };
  const presetPath = taskPresetPath(name);
  if (!existsSync(presetPath)) return { ok: false, error: 'not-found' };
  const slots = readTaskModelSlots(presetPath);
  if (!slots || Object.keys(slots).length === 0) return { ok: false, error: 'not-found' };
  try {
    const validated = taskModelRecordSchema.parse(slots);
    writeTaskModels(validated, { activePreset: name, pools: readTaskModelPools() });
    invalidateModelConfigCache();
    return { ok: true };
  } catch (err) {
    getLogger().warn(
      { err: err instanceof Error ? err.message : String(err), name },
      'task preset apply failed — task-models sidecar left untouched',
    );
    return { ok: false, error: 'operation-failed' };
  }
}

export function deleteTaskPreset(input: { name: string }): TaskPresetMutationResult {
  const name = parsePresetName(input?.name);
  if (!name) return { ok: false, error: 'invalid-name' };
  const presetPath = taskPresetPath(name);
  if (!existsSync(presetPath)) return { ok: false, error: 'not-found' };
  const wasActive = readActiveTaskPreset() === name;
  try {
    rmSync(presetPath, { force: true });
    invalidateModelConfigCache();
    if (wasActive) {
      const slots = readTaskModelSlots();
      const pools = readTaskModelPools();
      if (slots) {
        writeTaskModels(slots, { pools });
      } else if (pools) {
        writeTaskModels(undefined, { pools });
      } else if (existsSync(getTaskModelsPath())) {
        getLogger().warn(
          { name },
          'task preset delete: sidecar read failed — activePreset marker left in place, assignments untouched',
        );
      }
    }
    return { ok: true };
  } catch (err) {
    getLogger().warn(
      { err: err instanceof Error ? err.message : String(err), name },
      'task preset delete failed',
    );
    return { ok: false, error: 'operation-failed' };
  }
}
