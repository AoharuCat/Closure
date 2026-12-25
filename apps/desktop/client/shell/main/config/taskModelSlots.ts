import { existsSync, readFileSync, statSync, type Stats } from 'node:fs';
import path from 'node:path';
import {
  THINKING_PROFILES,
  parseFlatYaml,
  resolveModelInfo,
  slotAssignmentSchema,
  taskModelPoolNameSchema,
  taskModelSlotSchema,
  type ModelConfig,
  type ModelRef,
  type SlotAssignment,
  type SlotFallbackEntry,
  type TaskModelSlot,
} from '@closure/shared-contracts';
import { type TaskModelsWriteOptions, writeTaskModelsAtPath } from '../ipc/taskModelsSidecar';
import { getLogger } from '../logger';
import {
  getModelDir,
  invalidateModelConfigCache,
  registerModelConfigDirChangeListener,
} from './configPathsAndSecrets';

export function getTaskModelsPath(): string {
  return path.join(getModelDir(), 'task-models.yaml');
}

/** Task-model preset dir (one preset per `<name>.yaml` file). */
export function getTaskModelPresetsDir(): string {
  return path.join(getModelDir(), 'task-model-presets');
}

export function taskPresetPath(name: string): string {
  return path.join(getTaskModelPresetsDir(), `${name}.yaml`);
}

/**
 * Legal `slot.thinking` values, derived from the contract single source
 * (`slotAssignmentSchema`'s enum — no `custom` member; non-empty `thinkingCustom`
 * denotes custom).
 */
const SLOT_THINKING_LEVELS: ReadonlySet<string> = new Set(
  slotAssignmentSchema.shape.thinking.unwrap().options,
);

/**
 * Shared two-layer thinking-policy legality judgement (shape enum -> per-model
 * registry kind -> THINKING_PROFILES) for both main slot assignments and
 * fallback-chain entries.
 */
function readSlotPolicyFields(
  raw: ReturnType<typeof parseFlatYaml>,
  prefix: string,
  modelId: string,
  warnCtx: Record<string, unknown>,
  label: string,
): Pick<SlotAssignment, 'thinking' | 'thinkingCustom'> {
  const fields: Pick<SlotAssignment, 'thinking' | 'thinkingCustom'> = {};
  const policyProfile = (() => {
    const kind = resolveModelInfo(modelId).thinking;
    return kind ? THINKING_PROFILES[kind] : undefined;
  })();
  const thinking = raw[`${prefix}.thinking`];
  if (thinking !== undefined) {
    const trimmed = typeof thinking === 'string' ? thinking.trim() : '';
    const level = trimmed as NonNullable<SlotAssignment['thinking']>;
    const shapeIllegal = !SLOT_THINKING_LEVELS.has(trimmed);
    const modelIllegal =
      !shapeIllegal &&
      policyProfile !== undefined &&
      level !== 'auto' &&
      !(policyProfile.levels.includes(level) && (level !== 'off' || policyProfile.offLegal));
    if (shapeIllegal) {
      getLogger().warn(
        { ...warnCtx, value: String(thinking) },
        `task-models sidecar: illegal ${label} value — thinking policy ignored for this slot`,
      );
    } else if (modelIllegal) {
      getLogger().warn(
        { ...warnCtx, modelId, value: trimmed },
        `task-models sidecar: ${label} value not legal for this model — thinking policy ignored for this slot`,
      );
    } else {
      fields.thinking = level;
    }
  }
  const thinkingCustom = raw[`${prefix}.thinkingCustom`];
  if (thinkingCustom !== undefined) {
    const asString =
      typeof thinkingCustom === 'number' && Number.isFinite(thinkingCustom)
        ? String(thinkingCustom)
        : typeof thinkingCustom === 'string'
          ? thinkingCustom.trim()
          : '';
    if (!asString || asString.includes(' #') || asString.startsWith('#')) {
      getLogger().warn(
        warnCtx,
        `task-models sidecar: illegal ${label}Custom value — custom policy ignored for this slot`,
      );
    } else if (policyProfile !== undefined && policyProfile.customHint === 'none') {
      getLogger().warn(
        { ...warnCtx, modelId },
        `task-models sidecar: ${label}Custom not supported by this model — custom policy ignored for this slot`,
      );
    } else {
      fields.thinkingCustom = asString;
    }
  }
  return fields;
}

let taskModelsCache:
  | { mtimeMs: number; size: number; slots: ModelConfig['taskModels'] }
  | undefined;

registerModelConfigDirChangeListener(() => {
  taskModelsCache = undefined;
});

/**
 * Hand-edit tolerant reader for task-routing slot designations with an
 * mtime+size-gated cache for the primary sidecar file.
 */
export function readTaskModelSlots(
  filePath: string = getTaskModelsPath(),
): ModelConfig['taskModels'] {
  const cacheable = filePath === getTaskModelsPath();
  let stat: Stats | undefined;
  try {
    const p = filePath;
    try {
      stat = statSync(p);
    } catch {
      if (cacheable) taskModelsCache = undefined;
      return undefined;
    }
    if (
      cacheable &&
      taskModelsCache &&
      taskModelsCache.mtimeMs === stat.mtimeMs &&
      taskModelsCache.size === stat.size
    ) {
      return taskModelsCache.slots;
    }
    const raw = parseFlatYaml(readFileSync(p, 'utf-8'));
    const slots: Partial<Record<TaskModelSlot, SlotAssignment>> = {};
    for (const slot of taskModelSlotSchema.options) {
      const keyId = raw[`${slot}.keyId`];
      const modelId = raw[`${slot}.modelId`];
      if (typeof keyId !== 'string' || !keyId.trim()) continue;
      if (typeof modelId !== 'string' || !modelId.trim()) continue;
      if (keyId.includes(' #') || modelId.includes(' #')) {
        getLogger().warn(
          { slot },
          'task-models sidecar: entry value contains a trailing comment (" #") — slot skipped; write "key: value" lines without trailing comments',
        );
        continue;
      }
      const assignment: SlotAssignment = { keyId: keyId.trim(), modelId: modelId.trim() };
      const policy = readSlotPolicyFields(raw, slot, assignment.modelId, { slot }, 'slot.thinking');
      if (policy.thinking !== undefined) assignment.thinking = policy.thinking;
      if (policy.thinkingCustom !== undefined) assignment.thinkingCustom = policy.thinkingCustom;
      const chain: NonNullable<SlotAssignment['fallbacks']> = [];
      const seenRefs = new Set([JSON.stringify([assignment.keyId, assignment.modelId])]);
      for (let i = 0; ; i++) {
        const entryPrefix = `${slot}.fallbacks.${i}`;
        const fbKeyId = raw[`${entryPrefix}.keyId`];
        const fbModelId = raw[`${entryPrefix}.modelId`];
        if (typeof fbKeyId !== 'string' || !fbKeyId.trim()) break;
        if (typeof fbModelId !== 'string' || !fbModelId.trim()) break;
        if (fbKeyId.includes(' #') || fbModelId.includes(' #')) {
          getLogger().warn(
            { slot, entry: i },
            'task-models sidecar: fallback entry value contains a trailing comment (" #") — chain stops at this entry',
          );
          break;
        }
        const entryKey = fbKeyId.trim();
        const entryModel = fbModelId.trim();
        const refKey = JSON.stringify([entryKey, entryModel]);
        if (seenRefs.has(refKey)) {
          getLogger().warn(
            { slot, entry: i, keyId: entryKey, modelId: entryModel },
            'task-models sidecar: duplicate fallback entry (matches the main assignment or an earlier entry) — entry dropped',
          );
          continue;
        }
        seenRefs.add(refKey);
        const entry: SlotFallbackEntry = { keyId: entryKey, modelId: entryModel };
        const entryPolicy = readSlotPolicyFields(
          raw,
          entryPrefix,
          entryModel,
          { slot, entry: i },
          `slot.fallbacks.${i}.thinking`,
        );
        if (entryPolicy.thinking !== undefined) entry.thinking = entryPolicy.thinking;
        if (entryPolicy.thinkingCustom !== undefined)
          entry.thinkingCustom = entryPolicy.thinkingCustom;
        chain.push(entry);
      }
      if (chain.length > 0) assignment.fallbacks = chain;
      slots[slot] = assignment;
    }
    const result = Object.keys(slots).length > 0 ? slots : undefined;
    if (cacheable) taskModelsCache = { mtimeMs: stat.mtimeMs, size: stat.size, slots: result };
    return result;
  } catch (err) {
    getLogger().warn(
      { err: err instanceof Error ? err.message : String(err) },
      'task-models sidecar read failed — every slot falls back to auto-pick',
    );
    if (!cacheable) return undefined;
    if (stat) taskModelsCache = { mtimeMs: stat.mtimeMs, size: stat.size, slots: undefined };
    else taskModelsCache = undefined;
    return undefined;
  }
}

/** Lenient reader for `pools.<name>.N.{keyId,modelId}` flat keys in `task-models.yaml`. */
export function readTaskModelPools(filePath: string = getTaskModelsPath()): ModelConfig['pools'] {
  try {
    if (!existsSync(filePath)) return undefined;
    const raw = parseFlatYaml(readFileSync(filePath, 'utf-8'));
    const poolNames = new Set<string>();
    for (const key of Object.keys(raw)) {
      if (!key.startsWith('pools.')) continue;
      const rest = key.slice('pools.'.length);
      const nextDot = rest.indexOf('.');
      if (nextDot > 0) poolNames.add(rest.slice(0, nextDot));
    }
    const pools: NonNullable<ModelConfig['pools']> = {};
    for (const name of poolNames) {
      if (!taskModelPoolNameSchema.safeParse(name).success) {
        getLogger().warn(
          { pool: name },
          'task-models sidecar: pool name is not schema-legal — pool dropped',
        );
        continue;
      }
      const seen = new Set<string>();
      const members: ModelRef[] = [];
      let stoppedAt = -1;
      for (let i = 0; ; i++) {
        const prefix = `pools.${name}.${i}`;
        const keyId = raw[`${prefix}.keyId`];
        const modelId = raw[`${prefix}.modelId`];
        if (typeof keyId !== 'string' || !keyId.trim()) {
          stoppedAt = i;
          break;
        }
        if (typeof modelId !== 'string' || !modelId.trim()) {
          stoppedAt = i;
          break;
        }
        if (keyId.includes(' #') || modelId.includes(' #')) {
          getLogger().warn(
            { pool: name, entry: i },
            'task-models sidecar: pool entry value contains a trailing comment (" #") — member chain stops at this entry',
          );
          stoppedAt = i;
          break;
        }
        const entryKeyId = keyId.trim();
        const entryModelId = modelId.trim();
        const refKey = `${entryKeyId}::${entryModelId}`;
        if (seen.has(refKey)) {
          getLogger().warn(
            { pool: name, keyId: entryKeyId, modelId: entryModelId },
            'task-models sidecar: duplicate pool entry — entry dropped',
          );
          continue;
        }
        seen.add(refKey);
        members.push({ keyId: entryKeyId, modelId: entryModelId });
      }
      if (stoppedAt >= 0) {
        const memberKeyRoot = `pools.${name}.`;
        const hasLaterEntries = Object.keys(raw).some((key) => {
          if (!key.startsWith(memberKeyRoot)) return false;
          const rest = key.slice(memberKeyRoot.length);
          const dot = rest.indexOf('.');
          if (dot <= 0) return false;
          const idx = Number(rest.slice(0, dot));
          return Number.isInteger(idx) && idx > stoppedAt;
        });
        if (hasLaterEntries) {
          getLogger().warn(
            { pool: name, stoppedAtEntry: stoppedAt },
            `task-models sidecar: pool "${name}" member chain stopped early at index ${stoppedAt} — later member keys exist but were skipped (a hand edit may have deleted middle rows)`,
          );
        }
      }
      if (members.length > 0) pools[name] = members;
    }
    return Object.keys(pools).length > 0 ? pools : undefined;
  } catch (err) {
    getLogger().warn(
      { err: err instanceof Error ? err.message : String(err) },
      'task-models sidecar pool read failed — pools degrade to undefined (slot routing unaffected)',
    );
    return undefined;
  }
}

/** Task-models sidecar writer (slots + pools + optional activePreset marker). */
export function writeTaskModels(
  slots: ModelConfig['taskModels'],
  opts?: TaskModelsWriteOptions,
): void {
  writeTaskModelsAtPath(opts?.filePath ?? getTaskModelsPath(), slots, opts);
  if (!opts?.filePath) invalidateModelConfigCache();
}

/**
 * Independent `activePreset` marker reader with dangling-marker reconcile.
 */
export function readActiveTaskPreset(): string | undefined {
  try {
    const p = getTaskModelsPath();
    if (!existsSync(p)) return undefined;
    const raw = parseFlatYaml(readFileSync(p, 'utf-8'));
    const value = raw.activePreset;
    if (typeof value !== 'string' || !value.trim()) return undefined;
    const marker = value.trim();
    if (!existsSync(taskPresetPath(marker))) {
      getLogger().warn(
        { marker },
        'activePreset marker points at a missing preset file — reporting unset (dangling marker)',
      );
      return undefined;
    }
    return marker;
  } catch (err) {
    getLogger().warn(
      { err: err instanceof Error ? err.message : String(err) },
      'task-models sidecar read failed — activePreset marker unreadable',
    );
    return undefined;
  }
}

/** Strip empty `fallbacks: []` arrays before `modelConfigSaveSchema.parse`. */
export function normalizeTaskModelsForParse(config: ModelConfig): ModelConfig {
  const taskModels = config?.taskModels;
  if (!taskModels) return config;
  let changed = false;
  const normalized: NonNullable<ModelConfig['taskModels']> = {};
  for (const [slot, assignment] of Object.entries(taskModels) as Array<
    [TaskModelSlot, SlotAssignment | undefined]
  >) {
    if (assignment && Array.isArray(assignment.fallbacks) && assignment.fallbacks.length === 0) {
      const { fallbacks: _empty, ...rest } = assignment;
      normalized[slot] = rest;
      changed = true;
    } else {
      normalized[slot] = assignment;
    }
  }
  return changed ? { ...config, taskModels: normalized } : config;
}
