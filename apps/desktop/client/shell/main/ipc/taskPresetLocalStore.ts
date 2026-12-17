import { existsSync, readFileSync } from 'node:fs';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import {
  parseFlatYaml,
  stringifyFlatYaml,
  validateTaskSlotsLocal,
  type ModelConfig,
  type TaskPresetLocalViolation,
  type TaskPresetMutationResult,
  type TaskPresetSummary,
} from '@closure/shared-contracts';
import { getLogger } from '../logger';

export type TaskPresetLocalSlots = ModelConfig['taskModels'];

/** Read the flat `presetLocal: true` mark; tolerant of missing/corrupt files and unknown keys. */
export function readTaskPresetLocal(filePath: string): boolean {
  try {
    if (!existsSync(filePath)) return false;
    const raw = parseFlatYaml(readFileSync(filePath, 'utf-8'));
    return raw.presetLocal === true || raw.presetLocal === 'true';
  } catch {
    return false;
  }
}

/** List projection: unmarked presets emit no new fields; invalid marks are reported separately. */
export function taskPresetLocalSummary(
  config: Pick<ModelConfig, 'keys'>,
  slots: TaskPresetLocalSlots,
  stored: boolean,
): Pick<TaskPresetSummary, 'local' | 'localInvalid'> {
  if (!stored || !slots) return {};
  return validateTaskSlotsLocal(config, slots).length === 0
    ? { local: true }
    : { localInvalid: true };
}

/** A `local: true` preset save re-validates every slot and fallback against current connections. */
export function validateTaskPresetLocal(
  config: Pick<ModelConfig, 'keys'>,
  slots: TaskPresetLocalSlots,
  local: boolean | undefined,
): { ok: false; error: 'local-invalid'; violations: TaskPresetLocalViolation[] } | null {
  if (local !== true) return null;
  const violations = validateTaskSlotsLocal(config, slots);
  return violations.length === 0 ? null : { ok: false, error: 'local-invalid', violations };
}

function writeTaskPresetLocalMarker(filePath: string, local: boolean): void {
  const raw = parseFlatYaml(readFileSync(filePath, 'utf-8'));
  if (local) raw.presetLocal = true;
  else if ('presetLocal' in raw) delete raw.presetLocal;
  else return;
  atomicWriteFileSync(filePath, stringifyFlatYaml(raw), 'utf-8');
}

export interface SetTaskPresetLocalPorts {
  readonly readSlots: (filePath: string) => TaskPresetLocalSlots;
  readonly readConfig: () => Pick<ModelConfig, 'keys'>;
}

/** Atomic marker update; a failed local re-validation leaves the preset file bytes untouched. */
export function setTaskPresetLocalAtPath(
  filePath: string,
  local: boolean,
  ports: SetTaskPresetLocalPorts,
): TaskPresetMutationResult {
  if (!existsSync(filePath)) return { ok: false, error: 'not-found' };
  if (local) {
    const slots = ports.readSlots(filePath);
    if (!slots || Object.keys(slots).length === 0) return { ok: false, error: 'not-found' };
    const invalid = validateTaskPresetLocal(ports.readConfig(), slots, true);
    if (invalid) return invalid;
  }
  try {
    writeTaskPresetLocalMarker(filePath, local);
    return { ok: true };
  } catch (err) {
    getLogger().warn(
      { err: err instanceof Error ? err.message : String(err), filePath },
      'task preset local mark update failed',
    );
    return { ok: false, error: 'operation-failed' };
  }
}
