/**
 * Positive/Negative Reusable Prompt Blocks & Full Prompt Presets Store (Wave 1B).
 *
 * Persists reusable prompt snippets (both positive & negative polarity, matching
 * NovelAIPromptStudio v2.0.9) and complete Full Prompt Presets (positive, negative,
 * multi-character slots, dimensions, params, and V5 precise-reference metadata)
 * with strict project/global scoping and dual-rail `general` vs `adult_only` isolation.
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  fullPromptPresetRecordSchema,
  promptBlockRecordSchema,
  type FullPromptPresetRecord,
  type PromptBlockRecord,
} from '@closure/shared-contracts';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import { registerSelfWriteViaPort as registerSelfWrite } from '@closure/shell-core/core/l4MediaPorts';
import {
  assertSafePath,
  assertWithinProject,
  assertWritableSafePath,
} from '@closure/shell-core/core/pathGuard';

export interface PromptPresetsStoreData {
  readonly version: 1;
  readonly blocks: PromptBlockRecord[];
  readonly presets: FullPromptPresetRecord[];
}

const STORE_FILENAME = 'visual-prompt-presets.json';

function resolveStorePath(
  profileDir: string,
  projectDir?: string,
  mode: 'read' | 'write' = 'read',
): string {
  if (projectDir && projectDir.trim()) {
    const safeProjectDir = path.resolve(projectDir);
    if (mode === 'write') assertWritableSafePath(safeProjectDir);
    else assertSafePath(safeProjectDir);
    const target = path.join(safeProjectDir, 'assets', 'images', STORE_FILENAME);
    assertWithinProject(safeProjectDir, target);
    if (mode === 'write') assertWritableSafePath(target);
    return target;
  }
  return path.join(path.resolve(profileDir), STORE_FILENAME);
}

function readStoreFile(filePath: string): PromptPresetsStoreData {
  if (!fs.existsSync(filePath)) return { version: 1, blocks: [], presets: [] };
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as {
      blocks?: unknown[];
      presets?: unknown[];
    };
    const blocks: PromptBlockRecord[] = [];
    for (const item of Array.isArray(raw?.blocks) ? raw.blocks : []) {
      const parsed = promptBlockRecordSchema.safeParse(item);
      if (parsed.success) blocks.push(parsed.data);
    }
    const presets: FullPromptPresetRecord[] = [];
    for (const item of Array.isArray(raw?.presets) ? raw.presets : []) {
      const parsed = fullPromptPresetRecordSchema.safeParse(item);
      if (parsed.success) presets.push(parsed.data);
    }
    return { version: 1, blocks, presets };
  } catch {
    return { version: 1, blocks: [], presets: [] };
  }
}

function writeStoreFile(filePath: string, data: PromptPresetsStoreData, projectDir?: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  if (projectDir) registerSelfWrite(filePath);
  atomicWriteFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
}

export function listPromptBlocksAndPresets(options: {
  profileDir: string;
  projectDir?: string;
  allowAdult: boolean;
}): {
  blocks: PromptBlockRecord[];
  presets: FullPromptPresetRecord[];
  projectBlocks: PromptBlockRecord[];
  globalBlocks: PromptBlockRecord[];
  projectPresets: FullPromptPresetRecord[];
  globalPresets: FullPromptPresetRecord[];
} {
  const globalData = readStoreFile(resolveStorePath(options.profileDir, undefined, 'read'));
  const projectData = options.projectDir
    ? readStoreFile(resolveStorePath(options.profileDir, options.projectDir, 'read'))
    : { version: 1 as const, blocks: [], presets: [] };

  const filterBlocks = (list: PromptBlockRecord[]) =>
    options.allowAdult ? list : list.filter((b) => b.ratingScope !== 'adult_only');
  const filterPresets = (list: FullPromptPresetRecord[]) =>
    options.allowAdult ? list : list.filter((p) => p.ratingScope !== 'adult_only');

  const projectBlocks = filterBlocks(projectData.blocks);
  const globalBlocks = filterBlocks(globalData.blocks);
  const projectPresets = filterPresets(projectData.presets);
  const globalPresets = filterPresets(globalData.presets);

  return {
    blocks: [...projectBlocks, ...globalBlocks],
    presets: [...projectPresets, ...globalPresets],
    projectBlocks,
    globalBlocks,
    projectPresets,
    globalPresets,
  };
}

export function savePromptBlock(options: {
  profileDir: string;
  projectDir?: string;
  projectId?: string;
  allowAdult: boolean;
  block: Omit<PromptBlockRecord, 'blockId' | 'updatedAt'> & {
    blockId?: string;
    updatedAt?: string;
  };
}): PromptBlockRecord {
  const scope = options.block.scope ?? 'global';
  if (scope === 'project' && !options.projectDir) {
    throw new Error(
      'VISUAL_PROMPT_PRESET_PROJECT_REQUIRED: 保存项目级提示词块需要绑定有效的项目目录。',
    );
  }
  const incomingAdult = options.block.ratingScope === 'adult_only';
  if (incomingAdult && !options.allowAdult) {
    throw new Error(
      'VISUAL_PROMPT_PRESET_ADULT_RAIL_FORBIDDEN: 全龄轨道下禁止保存 adult_only 提示词块。',
    );
  }

  const filePath = resolveStorePath(
    options.profileDir,
    scope === 'project' ? options.projectDir : undefined,
    'write',
  );
  const current = readStoreFile(filePath);
  const blockId = options.block.blockId?.trim() || `pblk-${randomUUID()}`;
  const existing = current.blocks.find((b) => b.blockId === blockId);
  if (existing?.ratingScope === 'adult_only' && !options.allowAdult) {
    throw new Error(
      'VISUAL_PROMPT_PRESET_ADULT_RAIL_FORBIDDEN: 全龄轨道下禁止覆写既有 adult_only 提示词块。',
    );
  }

  const record = promptBlockRecordSchema.parse({
    ...options.block,
    blockId,
    scope,
    ratingScope: incomingAdult ? 'adult_only' : 'general',
    projectId: scope === 'project' ? (options.projectId ?? options.block.projectId ?? null) : null,
    updatedAt: new Date().toISOString(),
  });
  const nextBlocks = [record, ...current.blocks.filter((b) => b.blockId !== blockId)];
  writeStoreFile(
    filePath,
    { ...current, blocks: nextBlocks },
    scope === 'project' ? options.projectDir : undefined,
  );
  return record;
}

export function deletePromptBlock(options: {
  profileDir: string;
  projectDir?: string;
  allowAdult: boolean;
  blockId: string;
  scope: 'project' | 'global';
}): { deleted: boolean; blockId: string } {
  if (options.scope === 'project' && !options.projectDir) {
    return { deleted: false, blockId: options.blockId };
  }
  const filePath = resolveStorePath(
    options.profileDir,
    options.scope === 'project' ? options.projectDir : undefined,
    'write',
  );
  const current = readStoreFile(filePath);
  const target = current.blocks.find((b) => b.blockId === options.blockId);
  if (!target || (target.ratingScope === 'adult_only' && !options.allowAdult)) {
    return { deleted: false, blockId: options.blockId };
  }
  const nextBlocks = current.blocks.filter((b) => b.blockId !== options.blockId);
  writeStoreFile(
    filePath,
    { ...current, blocks: nextBlocks },
    options.scope === 'project' ? options.projectDir : undefined,
  );
  return { deleted: true, blockId: options.blockId };
}

export function saveFullPromptPreset(options: {
  profileDir: string;
  projectDir?: string;
  projectId?: string;
  allowAdult: boolean;
  preset: Omit<FullPromptPresetRecord, 'presetId' | 'updatedAt'> & {
    presetId?: string;
    updatedAt?: string;
  };
}): FullPromptPresetRecord {
  const scope = options.preset.scope ?? 'global';
  if (scope === 'project' && !options.projectDir) {
    throw new Error(
      'VISUAL_PROMPT_PRESET_PROJECT_REQUIRED: 保存项目级整套提示词模板需要绑定有效的项目目录。',
    );
  }
  const incomingAdult = options.preset.ratingScope === 'adult_only';
  if (incomingAdult && !options.allowAdult) {
    throw new Error(
      'VISUAL_PROMPT_PRESET_ADULT_RAIL_FORBIDDEN: 全龄轨道下禁止保存 adult_only 提示词模板。',
    );
  }

  const filePath = resolveStorePath(
    options.profileDir,
    scope === 'project' ? options.projectDir : undefined,
    'write',
  );
  const current = readStoreFile(filePath);
  const presetId = options.preset.presetId?.trim() || `ppreset-${randomUUID()}`;
  const existing = current.presets.find((p) => p.presetId === presetId);
  if (existing?.ratingScope === 'adult_only' && !options.allowAdult) {
    throw new Error(
      'VISUAL_PROMPT_PRESET_ADULT_RAIL_FORBIDDEN: 全龄轨道下禁止覆写既有 adult_only 提示词模板。',
    );
  }

  const record = fullPromptPresetRecordSchema.parse({
    ...options.preset,
    presetId,
    scope,
    ratingScope: incomingAdult ? 'adult_only' : 'general',
    projectId: scope === 'project' ? (options.projectId ?? options.preset.projectId ?? null) : null,
    updatedAt: new Date().toISOString(),
  });
  const nextPresets = [record, ...current.presets.filter((p) => p.presetId !== presetId)];
  writeStoreFile(
    filePath,
    { ...current, presets: nextPresets },
    scope === 'project' ? options.projectDir : undefined,
  );
  return record;
}

export function deleteFullPromptPreset(options: {
  profileDir: string;
  projectDir?: string;
  allowAdult: boolean;
  presetId: string;
  scope: 'project' | 'global';
}): { deleted: boolean; presetId: string } {
  if (options.scope === 'project' && !options.projectDir) {
    return { deleted: false, presetId: options.presetId };
  }
  const filePath = resolveStorePath(
    options.profileDir,
    options.scope === 'project' ? options.projectDir : undefined,
    'write',
  );
  const current = readStoreFile(filePath);
  const target = current.presets.find((p) => p.presetId === options.presetId);
  if (!target || (target.ratingScope === 'adult_only' && !options.allowAdult)) {
    return { deleted: false, presetId: options.presetId };
  }
  const nextPresets = current.presets.filter((p) => p.presetId !== options.presetId);
  writeStoreFile(
    filePath,
    { ...current, presets: nextPresets },
    options.scope === 'project' ? options.projectDir : undefined,
  );
  return { deleted: true, presetId: options.presetId };
}
