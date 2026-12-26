import { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  EnhancedPolicyTrack,
  TavernDryRunEntry,
  TavernDryRunPresetResult,
  TavernPresetAsset,
  TavernProjectBinding,
  TavernPromptContentOverride,
  TavernPromptOrderGroup,
  TavernPromptSmartAnnotation,
  TavernRoleRoutingMatrix,
  TavernStyleSovereignty,
} from '@closure/shared-contracts';
import { tavernQueryDryRunPreset } from '../../shared/api/tavernCompatApi';
import { showAppToast } from '../../shared/components/shells';
import type { TranslateVars } from '../../shared/i18n/useI18n';
import { useTavernCompatStore } from '../../shared/store/tavernCompatStore';
import type { ResolvedPromptRow } from './TavernPresetPromptRow';
import { persistTavernScopedBindingPatch, type TavernSaveResult } from './tavernBindingOverrides';
import { removePromptContentOverride, upsertPromptContentOverride } from './tavernNovelizerHelpers';

interface UseTavernPresetSmartStateParams {
  effectiveScope: 'global' | 'project';
  projectPath: string | null;
  track: EnhancedPolicyTrack;
  isSandboxShowcase: boolean;
  preset: TavernPresetAsset | null;
  activeGroup: TavernPromptOrderGroup | null;
  activeBinding: TavernProjectBinding | null;
  activeMatrix: TavernRoleRoutingMatrix | null;
  allRows: readonly ResolvedPromptRow[];
  smartCompileRevision: number;
  saveGlobalBinding: (binding: TavernProjectBinding) => Promise<TavernSaveResult>;
  saveProjectBinding: (
    projectPath: string,
    binding: TavernProjectBinding,
  ) => Promise<TavernSaveResult>;
  setSaving: (saving: boolean) => void;
  t: (key: string, vars?: TranslateVars) => string;
}

/** Manages Dry-Run polling, merged smart annotations, and single-entry novelizer overrides for Tab 1. */
export function useTavernPresetSmartState(params: UseTavernPresetSmartStateParams) {
  const {
    effectiveScope,
    projectPath,
    track,
    isSandboxShowcase,
    preset,
    activeGroup,
    activeBinding,
    activeMatrix,
    allRows,
    smartCompileRevision,
    saveGlobalBinding,
    saveProjectBinding,
    setSaving,
    t,
  } = params;

  const [dryRun, setDryRun] = useState<TavernDryRunPresetResult | null>(null);
  const [dryRunLoading, setDryRunLoading] = useState(false);

  const refreshDryRun = useCallback(() => {
    if (!preset) {
      setDryRun(null);
      return;
    }
    let cancelled = false;
    setDryRunLoading(true);
    void tavernQueryDryRunPreset({
      presetId: preset.id,
      projectPath: projectPath ?? undefined,
      track,
      characterId: activeGroup?.character_id,
    }).then((result) => {
      if (cancelled) return;
      setDryRun(result);
      setDryRunLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [activeGroup?.character_id, preset, projectPath, track]);

  useEffect(() => {
    return refreshDryRun();
  }, [refreshDryRun, smartCompileRevision, activeBinding?.updatedAt]);

  const dryRunById = useMemo(() => {
    const map = new Map<string, TavernDryRunEntry>();
    for (const item of dryRun?.entries ?? []) map.set(item.identifier, item);
    return map;
  }, [dryRun?.entries]);

  const liveAnnotations = useTavernCompatStore((s) =>
    preset ? s.liveAnnotationsByPresetId[preset.id] : undefined,
  );
  const annotationById = useMemo(() => {
    const map = new Map<string, TavernPromptSmartAnnotation>();
    // Layer order: stale/base dryRun -> persisted/active matrix -> live streamed annotations.
    for (const item of dryRun?.entries ?? []) {
      if (item.annotation) map.set(item.identifier, item.annotation);
    }
    const matrixAnns =
      activeMatrix && activeMatrix.presetId === preset?.id
        ? activeMatrix.smartAnnotations
        : undefined;
    if (matrixAnns) {
      for (const [id, ann] of Object.entries(matrixAnns)) map.set(id, ann);
    }
    if (liveAnnotations) {
      for (const [id, ann] of Object.entries(liveAnnotations)) map.set(id, ann);
    }
    return map;
  }, [activeMatrix, dryRun?.entries, liveAnnotations, preset?.id]);

  const affectedExtEntryCount = useMemo(() => {
    let count = 0;
    for (const row of allRows) {
      const ann = annotationById.get(row.identifier);
      if (
        ann?.functionalCategory === 'broken_extension' ||
        ann?.effectiveness === 'inert_extension'
      ) {
        count += 1;
      }
    }
    return count;
  }, [allRows, annotationById]);

  const handleApplyPromptOverride = useCallback(
    async (
      promptId: string,
      override: TavernPromptContentOverride,
      nextStyleSovereignty?: TavernStyleSovereignty,
    ) => {
      const ok = await persistTavernScopedBindingPatch({
        scope: effectiveScope,
        projectPath,
        isSandboxShowcase,
        track,
        buildTrackPatch: (latest) => ({
          promptContentOverrides: upsertPromptContentOverride(
            latest.promptContentOverrides,
            promptId,
            override,
          ),
          ...(nextStyleSovereignty ? { styleSovereignty: nextStyleSovereignty } : {}),
        }),
        saveGlobalBinding,
        saveProjectBinding,
        setSaving,
        t,
      });
      if (ok) {
        const name = preset?.prompts.find((p) => p.identifier === promptId)?.name || promptId;
        showAppToast({
          level: 'success',
          message: t('tavernCompat.novelizer.appliedToast', { name }),
        });
        refreshDryRun();
      }
      return ok;
    },
    [
      effectiveScope,
      isSandboxShowcase,
      preset?.prompts,
      projectPath,
      refreshDryRun,
      saveGlobalBinding,
      saveProjectBinding,
      setSaving,
      t,
      track,
    ],
  );

  const handleRevertPromptOverride = useCallback(
    async (promptId: string) => {
      const ok = await persistTavernScopedBindingPatch({
        scope: effectiveScope,
        projectPath,
        isSandboxShowcase,
        track,
        buildTrackPatch: (latest) => ({
          promptContentOverrides: removePromptContentOverride(
            latest.promptContentOverrides,
            promptId,
          ),
        }),
        saveGlobalBinding,
        saveProjectBinding,
        setSaving,
        t,
      });
      if (ok) {
        const name = preset?.prompts.find((p) => p.identifier === promptId)?.name || promptId;
        showAppToast({
          level: 'success',
          message: t('tavernCompat.novelizer.revertedToast', { name }),
        });
        refreshDryRun();
      }
      return ok;
    },
    [
      effectiveScope,
      isSandboxShowcase,
      preset?.prompts,
      projectPath,
      refreshDryRun,
      saveGlobalBinding,
      saveProjectBinding,
      setSaving,
      t,
      track,
    ],
  );

  return {
    dryRun,
    setDryRun,
    dryRunLoading,
    refreshDryRun,
    dryRunById,
    annotationById,
    affectedExtEntryCount,
    handleApplyPromptOverride,
    handleRevertPromptOverride,
  };
}
