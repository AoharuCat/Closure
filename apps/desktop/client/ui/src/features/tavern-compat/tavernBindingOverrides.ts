import {
  patchTavernBindingForTrack,
  resolveTavernTrackConfig,
  type EnhancedPolicyTrack,
  type TavernProjectBinding,
  type TavernRegexSetAsset,
  type TavernTrackConfig,
} from '@closure/shared-contracts';
import type { TranslateVars } from '../../shared/i18n/useI18n';
import { showAppToast } from '../../shared/components/shells';
import { resolveProjectDistributionProfile } from '../../shared/components/enhanced';
import { useAppStore } from '../../shared/store/appStore';
import { isSameCanonicalProjectPath } from '../../shared/store/canonicalProjectPath';
import { useTavernCompatStore } from '../../shared/store/tavernCompatStore';
import { createDefaultTavernBinding } from './tavernCompatConstants';
import { getTavernErrorMessage } from './tavernCompatI18n';
import type { PromptModuleGroup } from './tavernPresetGrouping';
import type { ResolvedPromptRow } from './TavernPresetPromptRow';
import type { CombinedRegexRow } from './tavernRegexHelpers';

export interface TavernSaveResult {
  ok: boolean;
  code?: string;
  error?: string;
}

export interface PersistBindingPatchOptions {
  projectPath: string | null;
  isSandboxShowcase: boolean;
  buildNext: (previous: TavernProjectBinding) => TavernProjectBinding;
  saveProjectBinding: (
    projectPath: string,
    binding: TavernProjectBinding,
  ) => Promise<TavernSaveResult>;
  setSaving?: (saving: boolean) => void;
  t: (key: string, vars?: TranslateVars) => string;
}

/** Returns whether `projectPath` permits enabling the R18 track based on current app metadata. */
export function doesProjectPermitR18(projectPath: string): boolean {
  const { currentProject, projectWritingRulesByPath } = useAppStore.getState();
  if (!currentProject || !isSameCanonicalProjectPath(currentProject.path, projectPath)) {
    return false;
  }
  const profile = resolveProjectDistributionProfile(
    currentProject as Parameters<typeof resolveProjectDistributionProfile>[0],
    projectWritingRulesByPath,
  );
  return profile === 'adult_native_r18' || profile === 'dual_track_hybrid';
}

/** Ensures project-scope saves never carry an inherited `r18.enabled = true` on all-ages projects. */
export function sanitizeProjectBindingForR18Policy(
  projectPath: string,
  binding: TavernProjectBinding,
): TavernProjectBinding {
  if (doesProjectPermitR18(projectPath)) return binding;
  const r18Cfg = resolveTavernTrackConfig(binding, 'r18');
  if (!r18Cfg.enabled && !binding.enabledTracks?.r18) return binding;
  return patchTavernBindingForTrack(binding, 'r18', { enabled: false });
}

/**
 * Optimistically applies a project-level Tavern binding update and rolls back if IPC fails
 * while the same project epoch remains open.
 */
export async function persistTavernProjectBindingPatch({
  projectPath,
  isSandboxShowcase,
  buildNext,
  saveProjectBinding,
  setSaving,
  t,
}: PersistBindingPatchOptions): Promise<boolean> {
  if (!projectPath || isSandboxShowcase) return false;
  const previous = useTavernCompatStore.getState().projectBinding ?? createDefaultTavernBinding();
  const next = sanitizeProjectBindingForR18Policy(projectPath, buildNext(previous));
  const capturedEpoch = useAppStore.getState().projectOpenEpoch;
  setSaving?.(true);
  useTavernCompatStore.getState().setProjectBindingLocal(projectPath, next);
  const rollbackIfSameEpoch = (errorMessage: string) => {
    const latestApp = useAppStore.getState();
    if (
      latestApp.projectOpenEpoch === capturedEpoch &&
      isSameCanonicalProjectPath(latestApp.currentProject?.path ?? null, projectPath)
    ) {
      useTavernCompatStore.getState().setProjectBindingLocal(projectPath, previous);
      showAppToast({ level: 'error', message: errorMessage });
    }
  };
  try {
    const res = await saveProjectBinding(projectPath, next);
    if (!res.ok) {
      rollbackIfSameEpoch(getTavernErrorMessage(t, res.code, res.error));
      return false;
    }
    return true;
  } catch (err) {
    rollbackIfSameEpoch(
      getTavernErrorMessage(t, null, err instanceof Error ? err.message : String(err)),
    );
    return false;
  } finally {
    setSaving?.(false);
  }
}

export interface PersistTrackBindingPatchOptions {
  projectPath: string | null;
  isSandboxShowcase: boolean;
  track: EnhancedPolicyTrack;
  buildTrackPatch: (previousTrack: TavernTrackConfig) => Partial<TavernTrackConfig>;
  saveProjectBinding: (
    projectPath: string,
    binding: TavernProjectBinding,
  ) => Promise<TavernSaveResult>;
  setSaving?: (saving: boolean) => void;
  t: (key: string, vars?: TranslateVars) => string;
}

/**
 * Per-track isolated project binding update: reads ONLY `track` from store state and persists
 * exclusively through `patchTavernBindingForTrack`, guaranteeing zero cross-track mutation.
 */
export async function persistTavernTrackBindingPatch({
  projectPath,
  isSandboxShowcase,
  track,
  buildTrackPatch,
  saveProjectBinding,
  setSaving,
  t,
}: PersistTrackBindingPatchOptions): Promise<boolean> {
  return persistTavernProjectBindingPatch({
    projectPath,
    isSandboxShowcase,
    saveProjectBinding,
    setSaving,
    t,
    buildNext: (previous) =>
      patchTavernBindingForTrack(
        previous,
        track,
        buildTrackPatch(resolveTavernTrackConfig(previous, track)),
      ),
  });
}

export interface PersistScopedBindingPatchOptions {
  scope: 'global' | 'project';
  projectPath: string | null;
  isSandboxShowcase: boolean;
  track: EnhancedPolicyTrack;
  buildTrackPatch: (previousTrack: TavernTrackConfig) => Partial<TavernTrackConfig>;
  saveGlobalBinding: (binding: TavernProjectBinding) => Promise<TavernSaveResult>;
  saveProjectBinding: (
    projectPath: string,
    binding: TavernProjectBinding,
  ) => Promise<TavernSaveResult>;
  setSaving?: (saving: boolean) => void;
  t: (key: string, vars?: TranslateVars) => string;
}

/**
 * Optimistically persists a single-track update against either the global primary binding
 * or the active project's override file, rolling back cleanly on failure.
 */
export async function persistTavernScopedBindingPatch({
  scope,
  projectPath,
  isSandboxShowcase,
  track,
  buildTrackPatch,
  saveGlobalBinding,
  saveProjectBinding,
  setSaving,
  t,
}: PersistScopedBindingPatchOptions): Promise<boolean> {
  if (isSandboxShowcase) return false;
  if (scope === 'project' && projectPath) {
    return persistTavernTrackBindingPatch({
      projectPath,
      isSandboxShowcase,
      track,
      buildTrackPatch,
      saveProjectBinding,
      setSaving,
      t,
    });
  }
  const store = useTavernCompatStore.getState();
  const previous = store.globalBinding ?? createDefaultTavernBinding();
  const next = patchTavernBindingForTrack(
    previous,
    track,
    buildTrackPatch(resolveTavernTrackConfig(previous, track)),
  );
  setSaving?.(true);
  store.setGlobalBindingLocal(next);
  try {
    const res = await saveGlobalBinding(next);
    if (!res.ok) {
      useTavernCompatStore.getState().setGlobalBindingLocal(previous);
      showAppToast({ level: 'error', message: getTavernErrorMessage(t, res.code, res.error) });
      return false;
    }
    return true;
  } catch (err) {
    useTavernCompatStore.getState().setGlobalBindingLocal(previous);
    showAppToast({
      level: 'error',
      message: getTavernErrorMessage(t, null, err instanceof Error ? err.message : String(err)),
    });
    return false;
  } finally {
    setSaving?.(false);
  }
}

export function applyPromptEnabledOverrides(
  baseRows: readonly ResolvedPromptRow[],
  projectPath: string | null,
  overrides: Record<string, boolean> | undefined,
): ResolvedPromptRow[] {
  if (!projectPath || !overrides) return [...baseRows];
  return baseRows.map((row) =>
    Object.prototype.hasOwnProperty.call(overrides, row.identifier)
      ? { ...row, enabled: Boolean(overrides[row.identifier]) }
      : row,
  );
}

export function countActivePromptOverrides(
  baseRows: readonly ResolvedPromptRow[],
  projectPath: string | null,
  overrides: Record<string, boolean> | undefined,
): number {
  if (!projectPath || !overrides) return 0;
  const baseById = new Map(baseRows.map((r) => [r.identifier, r.enabled]));
  let count = 0;
  for (const [id, val] of Object.entries(overrides)) {
    if (baseById.has(id) && baseById.get(id) !== val) count += 1;
  }
  return count;
}

export function countActiveRegexOverrides(
  rows: readonly CombinedRegexRow[],
  projectPath: string | null,
  overrides: Readonly<Record<string, boolean>> | undefined,
): number {
  if (!projectPath || !overrides) return 0;
  const baseById = new Map(rows.map((r) => [r.script.id, Boolean(r.script.disabled)]));
  let count = 0;
  for (const [id, val] of Object.entries(overrides)) {
    if (baseById.has(id) && baseById.get(id) !== val) count += 1;
  }
  return count;
}

export function buildSinglePromptToggleOverrides(
  current: Record<string, boolean>,
  identifier: string,
  checked: boolean,
  targetGroup: PromptModuleGroup | undefined,
): Record<string, boolean> {
  const next: Record<string, boolean> = { ...current, [identifier]: checked };
  if (checked && targetGroup?.isExclusive) {
    for (const row of targetGroup.rows) {
      if (row.identifier !== identifier && !row.entry.marker) {
        next[row.identifier] = false;
      }
    }
  }
  return next;
}

export function buildGroupPromptToggleOverrides(
  current: Record<string, boolean>,
  group: PromptModuleGroup,
  checked: boolean,
): Record<string, boolean> {
  const next: Record<string, boolean> = { ...current };
  const firstPick =
    checked && group.isExclusive
      ? (group.rows.find((r) => !r.entry.marker) ?? group.rows[0])
      : undefined;
  for (const row of group.rows) {
    next[row.identifier] =
      checked && group.isExclusive ? row.identifier === firstPick?.identifier : checked;
  }
  return next;
}

export function buildNextRegexBinding(
  previous: TavernProjectBinding,
  loadedSets: readonly TavernRegexSetAsset[],
  nextOverrides: Record<string, boolean> | undefined,
  touchStandaloneSetIds?: ReadonlySet<string>,
  newlyActivatedScriptIds?: ReadonlySet<string>,
): TavernProjectBinding {
  const prevEnabledSetIds = new Set(previous.enabledRegexIds);
  const nextEnabledSetIds = new Set(previous.enabledRegexIds);
  let resolvedOverrides = nextOverrides ? { ...nextOverrides } : undefined;

  for (const set of loadedSets) {
    if (set.sourceKind !== 'standalone') continue;
    const wasBound = prevEnabledSetIds.has(set.id);
    const isTouched = touchStandaloneSetIds?.has(set.id) ?? false;
    if (!wasBound && !isTouched) continue;

    // When binding a previously unbound standalone set because specific script(s) were turned ON,
    // explicitly disable untouched default-enabled siblings so only the clicked script(s) activate.
    if (!wasBound && isTouched && newlyActivatedScriptIds && newlyActivatedScriptIds.size > 0) {
      resolvedOverrides ??= {};
      for (const script of set.scripts) {
        if (newlyActivatedScriptIds.has(script.id)) continue;
        const curOverride = Object.prototype.hasOwnProperty.call(resolvedOverrides, script.id)
          ? resolvedOverrides[script.id]
          : undefined;
        const effectiveDisabled =
          curOverride !== undefined ? curOverride : Boolean(script.disabled);
        if (!effectiveDisabled) {
          resolvedOverrides[script.id] = true;
        }
      }
    }

    const anyEnabled = set.scripts.some((script) => {
      const override =
        resolvedOverrides && Object.prototype.hasOwnProperty.call(resolvedOverrides, script.id)
          ? resolvedOverrides[script.id]
          : undefined;
      const disabled = override !== undefined ? override : Boolean(script.disabled);
      return !disabled;
    });
    if (anyEnabled) nextEnabledSetIds.add(set.id);
    else nextEnabledSetIds.delete(set.id);
  }
  const next: TavernProjectBinding = {
    ...previous,
    enabledRegexIds: [...nextEnabledSetIds],
  };
  if (resolvedOverrides && Object.keys(resolvedOverrides).length > 0) {
    next.regexDisabledOverrides = resolvedOverrides;
  } else {
    delete next.regexDisabledOverrides;
  }
  return next;
}

export function collectRegexGroupToggleOverrides(
  current: Record<string, boolean>,
  groupRows: readonly CombinedRegexRow[],
  enabled: boolean,
): {
  nextOverrides: Record<string, boolean>;
  touchedStandaloneIds: Set<string>;
  activatedScriptIds: Set<string>;
} {
  const nextOverrides = { ...current };
  const touchedStandaloneIds = new Set<string>();
  const activatedScriptIds = new Set<string>();
  for (const row of groupRows) {
    nextOverrides[row.script.id] = !enabled;
    if (enabled && row.source === 'standalone' && row.regexSetId) {
      touchedStandaloneIds.add(row.regexSetId);
      activatedScriptIds.add(row.script.id);
    }
  }
  return { nextOverrides, touchedStandaloneIds, activatedScriptIds };
}
