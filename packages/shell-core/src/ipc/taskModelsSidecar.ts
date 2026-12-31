import { existsSync, mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import {
  stringifyFlatYaml,
  type ModelConfig,
  type SlotAssignment,
  type TaskModelSlot,
} from '@closure/shared-contracts';
import { getLogger } from '../logger';

export interface TaskModelsWriteOptions {
  filePath?: string;
  activePreset?: string;
  pools?: ModelConfig['pools'];
  presetLocal?: boolean;
}

/** Task-models sidecar writer (slots + pools + optional activePreset / presetLocal markers). */
export function writeTaskModelsAtPath(
  p: string,
  slots: ModelConfig['taskModels'],
  opts?: Omit<TaskModelsWriteOptions, 'filePath'>,
): void {
  const pools = opts?.pools;
  const hasSlots = !!slots && Object.keys(slots).length > 0;
  const hasPools = !!pools && Object.keys(pools).length > 0;
  if (!hasSlots && !hasPools) {
    if (existsSync(p)) {
      try {
        rmSync(p, { force: true, recursive: true });
      } catch (err) {
        getLogger().warn(
          { err: err instanceof Error ? err.message : String(err) },
          'task-models sidecar removal failed — stale slot designations may survive this save',
        );
      }
    }
    return;
  }
  const dir = path.dirname(p);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const flat: Record<string, string | number | boolean | null> = {};
  if (opts?.activePreset) flat.activePreset = opts.activePreset;
  if (opts?.presetLocal === true) flat.presetLocal = true;
  for (const [slot, assignment] of Object.entries(slots ?? {}) as Array<
    [TaskModelSlot, SlotAssignment | undefined]
  >) {
    if (!assignment) continue;
    flat[`${slot}.keyId`] = assignment.keyId;
    flat[`${slot}.modelId`] = assignment.modelId;
    // Thinking policy (08-25): written only when set, so an existing sidecar
    // without the keys round-trips unchanged (zero migration). Values arrive
    // schema-validated here — writeTaskModels only runs after
    // modelConfigSaveSchema.parse on the save path.
    if (assignment.thinking) flat[`${slot}.thinking`] = assignment.thinking;
    if (assignment.thinkingCustom) flat[`${slot}.thinkingCustom`] = assignment.thinkingCustom;
    // 09-12 子2 fallback chain (design §2): flat keys `${slot}.fallbacks.N.*`,
    // written only when the assignment carries a chain — an existing sidecar
    // without the keys round-trips unchanged (zero migration, the two-state
    // write-side discipline: zero entries = keys stay absent). Entries arrive
    // schema-validated here — writeTaskModels only runs after
    // modelConfigSaveSchema.parse on the save path.
    if (assignment.fallbacks?.length) {
      assignment.fallbacks.forEach((entry, i) => {
        flat[`${slot}.fallbacks.${i}.keyId`] = entry.keyId;
        flat[`${slot}.fallbacks.${i}.modelId`] = entry.modelId;
        if (entry.thinking) flat[`${slot}.fallbacks.${i}.thinking`] = entry.thinking;
        if (entry.thinkingCustom)
          flat[`${slot}.fallbacks.${i}.thinkingCustom`] = entry.thinkingCustom;
      });
    }
  }
  // 9.8 W1（design §1.2）：模型池投影——flat 键 `pools.<名>.N.*`，schema 校验过的
  // 名/成员才进（save 面 taskModelPoolRecordSchema.parse；预设文件的 preserve 路径
  // 值源自本 reader 的合法输出）。空池不落键（二态写侧纪律）。
  for (const [name, members] of Object.entries(pools ?? {})) {
    if (!members?.length) continue;
    members.forEach((member, i) => {
      flat[`pools.${name}.${i}.keyId`] = member.keyId;
      flat[`pools.${name}.${i}.modelId`] = member.modelId;
    });
  }
  atomicWriteFileSync(p, stringifyFlatYaml(flat), 'utf-8');
}
