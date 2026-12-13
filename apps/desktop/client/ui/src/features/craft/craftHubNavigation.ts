/**
 * Wave 10 Batch 10.2 / Wave 19C · 全局知识与预设中心轻量协调工具：
 * 1. 跨页直达 Tab 意图（如设置页「知识库索引」一键跳转至「官方指南与题材库」）；
 * 2. 双轨内容分级判定（Fail-Closed：未开项目或全龄项目恒为 false）；
 * 3. 当前书置顶官方指南列表（真实持久化至 creative_preferences.pinnedCraftGuideIds，含旧 localStorage 一次性迁移）。
 */
import type { CreativePreferences } from '@closure/shared-contracts';
import { storage } from '../../shared/store/storage';
import { canonicalProjectPath } from '../../shared/store/canonicalProjectPath';
import { useAppStore } from '../../shared/store/appStore';

type WritingRulesLike =
  | {
      bookDistributionProfile?: string | null;
    }
  | null
  | undefined;

export type CraftHubExtraTab = 'guides' | 'skills' | 'packs';

let pendingHubTab: CraftHubExtraTab | null = null;
const hubTabListeners = new Set<(tab: CraftHubExtraTab) => void>();

export function requestCraftHubTab(tab: CraftHubExtraTab): void {
  pendingHubTab = tab;
  for (const listener of hubTabListeners) {
    listener(tab);
  }
}

export function consumeCraftHubTab(): CraftHubExtraTab | null {
  const next = pendingHubTab;
  pendingHubTab = null;
  return next;
}

export function subscribeCraftHubTab(listener: (tab: CraftHubExtraTab) => void): () => void {
  hubTabListeners.add(listener);
  return () => {
    hubTabListeners.delete(listener);
  };
}

export function normalizeProjectKey(projectPath: string | null | undefined): string {
  return canonicalProjectPath(projectPath);
}

type ProjectLike =
  | {
      projectId?: string;
      path?: string;
      contentRating?: { r18?: boolean; mode?: string };
      projectContentRating?: string;
      contentMode?: string;
    }
  | null
  | undefined;

/**
 * 双轨隔离 Fail-Closed 判定：
 * - 未开项目 → false；
 * - 已加载项目 writingRules.bookDistributionProfile === 'public_serialized' → false；
 * - 'adult_native_r18' | 'dual_track_hybrid' → true；
 * - 未加载 writingRules 时参考 project 元数据 r18 标识，默认 false。
 */
export function resolveUiAllowAdult(
  currentProject: ProjectLike,
  projectWritingRulesByPath?: Record<string, WritingRulesLike>,
): boolean {
  if (!currentProject) return false;
  const rawPath = currentProject.path ?? '';
  const normKey = normalizeProjectKey(rawPath);
  const rules =
    (normKey ? projectWritingRulesByPath?.[normKey] : undefined) ??
    (rawPath ? projectWritingRulesByPath?.[rawPath] : undefined);
  if (rules?.bookDistributionProfile) {
    return (
      rules.bookDistributionProfile === 'adult_native_r18' ||
      rules.bookDistributionProfile === 'dual_track_hybrid'
    );
  }
  if (currentProject.contentRating?.r18 === true) return true;
  if (currentProject.projectContentRating === 'r18') return true;
  if (
    currentProject.contentMode === 'adult_native_r18' ||
    currentProject.contentMode === 'r18' ||
    currentProject.contentRating?.mode === 'adult_native_r18' ||
    currentProject.contentRating?.mode === 'dual_track_hybrid'
  ) {
    return true;
  }
  return false;
}

const PINNED_GUIDES_STORAGE_PREFIX = 'craftHub.pinnedGuides.';
export const MAX_PINNED_CRAFT_GUIDES = 12;

function pinnedGuidesKey(projectKey: string): string {
  return `${PINNED_GUIDES_STORAGE_PREFIX}${projectKey}`;
}

export function normalizePinnedCraftGuideIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    normalized.push(trimmed);
    if (normalized.length >= MAX_PINNED_CRAFT_GUIDES) break;
  }
  return normalized;
}

function readCreativePreferencesObject(
  creativeFields: Partial<Record<string, unknown>> | null | undefined,
): CreativePreferences {
  const raw = creativeFields?.creative_preferences;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as CreativePreferences;
  }
  return {};
}

export function extractPinnedCraftGuideIds(
  creativeFields: Partial<Record<string, unknown>> | null | undefined,
): string[] | undefined {
  const prefs = readCreativePreferencesObject(creativeFields);
  if (!Array.isArray(prefs.pinnedCraftGuideIds)) return undefined;
  return normalizePinnedCraftGuideIds(prefs.pinnedCraftGuideIds);
}

export function readLegacyPinnedCraftGuides(projectPath: string | null | undefined): string[] {
  const key = normalizeProjectKey(projectPath);
  if (!key) return [];
  try {
    return normalizePinnedCraftGuideIds(storage.get<unknown>(pinnedGuidesKey(key), []));
  } catch {
    return [];
  }
}

export function clearLegacyPinnedCraftGuides(projectPath: string | null | undefined): void {
  const key = normalizeProjectKey(projectPath);
  if (!key) return;
  try {
    storage.remove(pinnedGuidesKey(key));
  } catch {
    // Ignore storage access errors cleanly
  }
}

export function readPinnedCraftGuides(projectPath: string | null | undefined): string[] {
  const key = normalizeProjectKey(projectPath);
  if (!key) return [];
  try {
    const state = useAppStore.getState();
    if (normalizeProjectKey(state.currentProject?.path) === key) {
      const persisted = extractPinnedCraftGuideIds(state.creativeFields);
      if (persisted !== undefined) return persisted;
    }
  } catch {
    // Fall back to legacy storage when store is unavailable
  }
  return readLegacyPinnedCraftGuides(projectPath);
}

export interface PersistPinnedGuidesOptions {
  creativeFields?: Partial<Record<string, unknown>>;
  updateField?: (field: 'creative_preferences', data: unknown) => void;
}

export function migrateLegacyPinnedCraftGuides(
  projectPath: string | null | undefined,
  options?: PersistPinnedGuidesOptions,
): string[] | null {
  const key = normalizeProjectKey(projectPath);
  if (!key) return null;
  const legacyIds = readLegacyPinnedCraftGuides(projectPath);
  if (legacyIds.length === 0) return null;

  const state = useAppStore.getState();
  const isCurrentProject = normalizeProjectKey(state.currentProject?.path) === key;
  const fields = options?.creativeFields ?? (isCurrentProject ? state.creativeFields : undefined);
  const updateFieldFn = options?.updateField ?? (isCurrentProject ? state.updateField : undefined);
  if (typeof updateFieldFn !== 'function') return null;

  const existingPrefs = readCreativePreferencesObject(fields);
  const persisted = extractPinnedCraftGuideIds(fields);
  const merged = normalizePinnedCraftGuideIds([...(persisted ?? []), ...legacyIds]);
  const changed =
    persisted === undefined ||
    persisted.length !== merged.length ||
    persisted.some((id, idx) => id !== merged[idx]);

  if (changed) {
    updateFieldFn('creative_preferences', {
      ...existingPrefs,
      pinnedCraftGuideIds: merged,
    });
  }
  clearLegacyPinnedCraftGuides(projectPath);
  return merged;
}

export function togglePinnedCraftGuide(
  projectPath: string | null | undefined,
  docId: string,
  options?: PersistPinnedGuidesOptions,
): { pinned: boolean; ids: string[]; limitReached?: boolean } {
  const key = normalizeProjectKey(projectPath);
  const trimmedDocId = docId.trim();
  if (!key || !trimmedDocId) return { pinned: false, ids: [], limitReached: false };

  const state = useAppStore.getState();
  const isCurrentProject = normalizeProjectKey(state.currentProject?.path) === key;
  const fields = options?.creativeFields ?? (isCurrentProject ? state.creativeFields : undefined);
  const updateFieldFn = options?.updateField ?? (isCurrentProject ? state.updateField : undefined);

  const persisted = extractPinnedCraftGuideIds(fields);
  const current = persisted ?? readLegacyPinnedCraftGuides(projectPath);
  const exists = current.includes(trimmedDocId);
  if (!exists && current.length >= MAX_PINNED_CRAFT_GUIDES) {
    return { pinned: false, ids: current, limitReached: true };
  }
  const next = exists
    ? current.filter((id) => id !== trimmedDocId)
    : [trimmedDocId, ...current].slice(0, MAX_PINNED_CRAFT_GUIDES);

  if (typeof updateFieldFn === 'function') {
    const existingPrefs = readCreativePreferencesObject(fields);
    updateFieldFn('creative_preferences', {
      ...existingPrefs,
      pinnedCraftGuideIds: next,
    });
    clearLegacyPinnedCraftGuides(projectPath);
  } else {
    try {
      storage.set(pinnedGuidesKey(key), next);
    } catch {
      // Ignore storage quota errors cleanly
    }
  }
  return { pinned: !exists, ids: next, limitReached: false };
}
