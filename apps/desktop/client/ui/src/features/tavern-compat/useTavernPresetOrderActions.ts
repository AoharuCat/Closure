import { useCallback, useRef, type Dispatch, type SetStateAction } from 'react';
import {
  patchTavernBindingForTrack,
  resolveTavernTrackConfig,
  type EnhancedPolicyTrack,
  type TavernDetectedExtension,
  type TavernPresetAsset,
  type TavernPresetPromptEntry,
  type TavernProjectBinding,
  type TavernPromptOrderGroup,
  type TavernPromptSmartAnnotation,
  type TavernSamplingParams,
  type TavernSmartRecommendationItem,
} from '@closure/shared-contracts';
import {
  tavernCancelSmartCompile,
  tavernMutateAsset,
  tavernQueryPresetDetail,
} from '../../shared/api/tavernCompatApi';
import { requestConfirm, showAppToast } from '../../shared/components/shells';
import type { TranslateVars } from '../../shared/i18n/useI18n';
import { useTavernCompatStore } from '../../shared/store/tavernCompatStore';
import { TAVERN_DISCLAIMER_VERSION } from './tavernCompatConstants';
import { getTavernErrorMessage } from './tavernCompatI18n';
import { arrayMove } from './useTavernListDragReorder';
import type { ResolvedPromptRow } from './TavernPresetPromptRow';
import {
  buildSinglePromptToggleOverrides,
  persistTavernProjectBindingPatch,
  type TavernSaveResult,
} from './tavernBindingOverrides';
import {
  applyTavernSmartRecommendationsFlow,
  buildAttachDetachedPromptPatch,
  buildDeletedPromptPatch,
  buildSavedPromptPatch,
  downloadJsonBlob,
  pickDefaultOrderGroupIndex,
  resolveSmartCompileToastKey,
  shouldAutoEvaluateOnEnable,
  type PendingPresetImport,
} from './tavernPresetOrderHelpers';

export type { PendingPresetImport };

interface UseTavernPresetOrderActionsParams {
  scope: 'global' | 'project';
  projectPath: string | null;
  track?: EnhancedPolicyTrack;
  isSandboxShowcase: boolean;
  preset: TavernPresetAsset | null;
  effectiveGroups: TavernPromptOrderGroup[];
  safeGroupIdx: number;
  baseRows: ResolvedPromptRow[];
  visibleRows: readonly ResolvedPromptRow[];
  dragDisabled: boolean;
  editingEntry: TavernPresetPromptEntry | null;
  annotationById?: ReadonlyMap<string, TavernPromptSmartAnnotation>;
  setPreset: Dispatch<SetStateAction<TavernPresetAsset | null>>;
  setSaving: Dispatch<SetStateAction<boolean>>;
  setGroupIdx: Dispatch<SetStateAction<number>>;
  setImportExtensions: Dispatch<SetStateAction<TavernDetectedExtension[] | null>>;
  setExtensionsDismissed: Dispatch<SetStateAction<boolean>>;
  setPendingImport: Dispatch<SetStateAction<PendingPresetImport | null>>;
  loadOverview: (projectPath: string | null) => Promise<void>;
  saveGlobalBinding: (binding: TavernProjectBinding) => Promise<TavernSaveResult>;
  saveProjectBinding: (
    projectPath: string,
    binding: TavernProjectBinding,
  ) => Promise<TavernSaveResult>;
  onActivePresetChange: (presetId: string) => Promise<void> | void;
  t: (key: string, vars?: TranslateVars) => string;
}

/** Encapsulates ST 1:1 prompt_order CRUD, project overrides, smart-adapt actions, and import/export. */
export function useTavernPresetOrderActions({
  scope,
  projectPath,
  track = 'all_ages',
  isSandboxShowcase,
  preset,
  effectiveGroups,
  safeGroupIdx,
  baseRows,
  visibleRows,
  dragDisabled,
  editingEntry,
  annotationById,
  setPreset,
  setSaving,
  setGroupIdx,
  setImportExtensions,
  setExtensionsDismissed,
  setPendingImport,
  loadOverview,
  saveGlobalBinding,
  saveProjectBinding,
  onActivePresetChange,
  t,
}: UseTavernPresetOrderActionsParams) {
  const compileRoutingMatrix = useTavernCompatStore((s) => s.compileRoutingMatrix);
  const evaluateSingleEntry = useTavernCompatStore((s) => s.evaluateSingleEntry);
  const compileLockRef = useRef(false);
  const lastCompileToastRef = useRef<{ key: string; at: number } | null>(null);

  const persistPresetUpdate = useCallback(
    async (patch: {
      prompts?: TavernPresetPromptEntry[];
      prompt_order?: TavernPromptOrderGroup[];
      sampling?: TavernSamplingParams;
    }) => {
      if (!preset || isSandboxShowcase) return false;
      setSaving(true);
      try {
        const res = await tavernMutateAsset({
          action: 'update_preset',
          presetId: preset.id,
          ...patch,
        });
        if (!res.ok) {
          showAppToast({ level: 'error', message: getTavernErrorMessage(t, res.code, res.error) });
          return false;
        }
        if (res.preset) setPreset(res.preset);
        return true;
      } finally {
        setSaving(false);
      }
    },
    [isSandboxShowcase, preset, setPreset, setSaving, t],
  );

  const commitOrderChange = useCallback(
    async (nextOrder: TavernPromptOrderGroup['order']): Promise<boolean> => {
      if (!preset || !effectiveGroups[safeGroupIdx]) return false;
      const nextGroups = effectiveGroups.map((grp, idx) =>
        idx === safeGroupIdx ? { ...grp, order: nextOrder } : grp,
      );
      setPreset((prev) => (prev ? { ...prev, prompt_order: nextGroups } : prev));
      const ok = await persistPresetUpdate({ prompt_order: nextGroups });
      if (!ok) {
        const refreshed = await tavernQueryPresetDetail(preset.id);
        if (refreshed) setPreset(refreshed);
      }
      return ok;
    },
    [effectiveGroups, persistPresetUpdate, preset, safeGroupIdx, setPreset],
  );

  const persistPromptOverrides = useCallback(
    (nextOverrides: Record<string, boolean> | undefined) =>
      persistTavernProjectBindingPatch({
        projectPath,
        isSandboxShowcase,
        saveProjectBinding,
        setSaving,
        t,
        buildNext: (previous) =>
          patchTavernBindingForTrack(previous, track, {
            promptEnabledOverrides:
              nextOverrides && Object.keys(nextOverrides).length > 0 ? nextOverrides : undefined,
          }),
      }),
    [isSandboxShowcase, projectPath, saveProjectBinding, setSaving, t, track],
  );

  const handleReorder = useCallback(
    (fromVisibleIndex: number, toVisibleIndex: number) => {
      if (dragDisabled || isSandboxShowcase) return;
      const fromRow = visibleRows[fromVisibleIndex];
      const toRow = visibleRows[toVisibleIndex];
      if (!fromRow || !toRow || fromRow.orderIndex === toRow.orderIndex) return;
      void commitOrderChange(
        arrayMove(
          baseRows.map((r) => ({ identifier: r.identifier, enabled: r.enabled })),
          fromRow.orderIndex,
          toRow.orderIndex,
        ),
      );
    },
    [baseRows, commitOrderChange, dragDisabled, isSandboxShowcase, visibleRows],
  );

  const handleEvaluateSingleEntry = useCallback(
    (identifier: string) => {
      if (!preset || isSandboxShowcase) return;
      if (useTavernCompatStore.getState().decisionModelAvailable !== true) return;
      void evaluateSingleEntry(
        preset.id,
        identifier,
        scope === 'project' && projectPath ? projectPath : undefined,
      );
    },
    [evaluateSingleEntry, isSandboxShowcase, preset, projectPath, scope],
  );

  const handleToggleEnabled = useCallback(
    (identifier: string, checked: boolean) => {
      if (isSandboxShowcase) return;
      const runToggle = async () => {
        const ok =
          scope === 'project' && projectPath
            ? await persistPromptOverrides(
                buildSinglePromptToggleOverrides(
                  resolveTavernTrackConfig(useTavernCompatStore.getState().projectBinding, track)
                    .promptEnabledOverrides ?? {},
                  identifier,
                  checked,
                ),
              )
            : await commitOrderChange(
                baseRows.map((row) => ({
                  identifier: row.identifier,
                  enabled: row.identifier === identifier ? checked : row.enabled,
                })),
              );
        // Wait for global update_preset (sha256) or project override save before auto-evaluating.
        if (!ok || !checked || !preset) return;
        const store = useTavernCompatStore.getState();
        if (store.decisionModelAvailable !== true) return;
        const ann =
          annotationById?.get(identifier) ?? store.activeMatrix?.smartAnnotations?.[identifier];
        if (shouldAutoEvaluateOnEnable(preset, identifier, ann)) {
          void evaluateSingleEntry(
            preset.id,
            identifier,
            scope === 'project' && projectPath ? projectPath : undefined,
          );
        }
      };
      void runToggle();
    },
    [
      annotationById,
      baseRows,
      commitOrderChange,
      evaluateSingleEntry,
      isSandboxShowcase,
      persistPromptOverrides,
      preset,
      projectPath,
      scope,
      track,
    ],
  );

  const handleAttachDetachedPrompt = useCallback(
    async (identifier: string) => {
      if (!preset || isSandboxShowcase) return;
      const nextGroups = buildAttachDetachedPromptPatch(effectiveGroups, safeGroupIdx, identifier);
      if (await persistPresetUpdate({ prompt_order: nextGroups })) {
        showAppToast({
          level: 'success',
          message: t('tavernCompat.presets.detachedAttachedToast', { id: identifier }),
        });
      }
    },
    [effectiveGroups, isSandboxShowcase, persistPresetUpdate, preset, safeGroupIdx, t],
  );

  const handleResetPromptOverrides = useCallback(() => {
    void persistPromptOverrides(undefined).then((ok) => {
      if (ok) {
        showAppToast({ level: 'info', message: t('tavernCompat.presets.overridesResetToast') });
      }
    });
  }, [persistPromptOverrides, t]);

  const handleApplySmartRecommendations = useCallback(
    async (items: readonly TavernSmartRecommendationItem[]): Promise<boolean> => {
      if (!preset || isSandboxShowcase || items.length === 0) return false;
      setSaving(true);
      try {
        return await applyTavernSmartRecommendationsFlow({
          scope,
          projectPath,
          presetId: preset.id,
          track,
          isSandboxShowcase,
          items,
          saveGlobalBinding,
          saveProjectBinding,
          t,
        });
      } finally {
        setSaving(false);
      }
    },
    [
      isSandboxShowcase,
      preset,
      projectPath,
      saveGlobalBinding,
      saveProjectBinding,
      scope,
      setSaving,
      t,
      track,
    ],
  );

  const handleRunSmartCompile = useCallback(async () => {
    if (!preset || isSandboxShowcase || compileLockRef.current) return false;
    compileLockRef.current = true;
    try {
      const res = await compileRoutingMatrix({
        ...(scope === 'project' && projectPath ? { projectPath } : {}),
        presetId: preset.id,
        forceRecompile: true,
        preferHeuristicOnly: false,
      });
      if (!res.ok) {
        if (res.stale || res.cancelled) return false;
        showAppToast({ level: 'error', message: getTavernErrorMessage(t, res.code, res.error) });
        return false;
      }
      const { compileStatus, compilerBackend, fallbackEntryCount = 0 } = res.matrix;
      const toastKey = resolveSmartCompileToastKey(
        compileStatus,
        compilerBackend,
        fallbackEntryCount,
      );
      const now = Date.now();
      const signature = `${preset.id}:${toastKey}:${fallbackEntryCount}`;
      if (
        !lastCompileToastRef.current ||
        lastCompileToastRef.current.key !== signature ||
        now - lastCompileToastRef.current.at > 1500
      ) {
        lastCompileToastRef.current = { key: signature, at: now };
        showAppToast({
          level: compileStatus === 'decision_partial' ? 'warning' : 'success',
          message:
            toastKey === 'tavernCompat.smartAdapt.compileDonePartialToast'
              ? t(toastKey, { count: fallbackEntryCount })
              : t(toastKey),
        });
      }
      return true;
    } finally {
      compileLockRef.current = false;
    }
  }, [compileRoutingMatrix, isSandboxShowcase, preset, projectPath, scope, t]);

  const handleCancelSmartCompile = useCallback(async () => {
    if (!preset) return;
    await tavernCancelSmartCompile({ presetId: preset.id, presetSha256: preset.sha256 });
  }, [preset]);

  const handleSaveEntry = useCallback(
    async (nextEntry: TavernPresetPromptEntry, isNew: boolean) => {
      if (!preset) return;
      const originalId = editingEntry?.identifier ?? nextEntry.identifier;
      await persistPresetUpdate(
        buildSavedPromptPatch(preset, effectiveGroups, safeGroupIdx, nextEntry, isNew, originalId),
      );
    },
    [editingEntry?.identifier, effectiveGroups, persistPresetUpdate, preset, safeGroupIdx],
  );

  const handleDeleteEntry = useCallback(
    async (row: ResolvedPromptRow) => {
      if (!preset || isSandboxShowcase) return;
      const confirmed = await requestConfirm({
        title: t('tavernCompat.presets.deleteEntryConfirmTitle'),
        message: t('tavernCompat.presets.deleteEntryConfirmDesc', {
          name: row.entry.name || row.identifier,
        }),
        confirmLabel: t('tavernCompat.presets.actionDelete'),
        cancelLabel: t('tavernCompat.presets.cancel'),
        variant: 'danger',
      });
      if (!confirmed) return;
      await persistPresetUpdate(buildDeletedPromptPatch(preset, effectiveGroups, row.identifier));
    },
    [effectiveGroups, isSandboxShowcase, persistPresetUpdate, preset, t],
  );

  const finalizePresetImport = useCallback(
    async (rawJson: string, originalFilename: string, scriptDisclaimerAccepted: boolean) => {
      const res = await tavernMutateAsset({
        action: 'import_preset',
        rawJson,
        originalFilename,
        ...(scriptDisclaimerAccepted
          ? { scriptDisclaimerAccepted: true, disclaimerVersion: TAVERN_DISCLAIMER_VERSION }
          : {}),
      });
      if (!res.ok) {
        if (res.code === 'DISCLAIMER_REQUIRED' && !scriptDisclaimerAccepted) {
          const assessment = res.overlapAssessment ?? null;
          setPendingImport({
            rawJson,
            originalFilename,
            assessment,
            step: assessment?.recommendDiscourage ? 'overlap' : 'disclaimer',
          });
          return;
        }
        if (res.detectedExtensions?.length) {
          setImportExtensions(res.detectedExtensions);
          setExtensionsDismissed(false);
        }
        showAppToast({ level: 'error', message: getTavernErrorMessage(t, res.code, res.error) });
        return;
      }
      await loadOverview(projectPath);
      if (res.preset) {
        setPreset(res.preset);
        setImportExtensions(res.detectedExtensions ?? res.preset.detectedExtensions ?? null);
        setExtensionsDismissed(false);
        setGroupIdx(pickDefaultOrderGroupIndex(res.preset.prompt_order));
        await onActivePresetChange(res.preset.id);
        showAppToast({
          level: 'success',
          message: t('tavernCompat.presets.importSuccessToast', {
            name: res.preset.name,
            count: res.preset.prompts.length,
          }),
        });
      }
    },
    [
      loadOverview,
      onActivePresetChange,
      projectPath,
      setExtensionsDismissed,
      setGroupIdx,
      setImportExtensions,
      setPendingImport,
      setPreset,
      t,
    ],
  );

  const handleExportPreset = useCallback(async () => {
    if (!preset) return;
    const res = await tavernMutateAsset({ action: 'export_preset', presetId: preset.id });
    if (!res.ok || !res.exportedJson) {
      showAppToast({
        level: 'error',
        message: res.ok ? getTavernErrorMessage(t) : getTavernErrorMessage(t, res.code, res.error),
      });
      return;
    }
    downloadJsonBlob(res.exportedJson, preset.originalFilename || `${preset.name}.json`);
    showAppToast({
      level: 'success',
      message: t('tavernCompat.presets.exportSuccessToast', { name: preset.name }),
    });
  }, [preset, t]);

  const handleDeletePreset = useCallback(async () => {
    if (!preset || isSandboxShowcase) return;
    const confirmed = await requestConfirm({
      title: t('tavernCompat.presets.deletePresetConfirmTitle'),
      message: t('tavernCompat.presets.deletePresetConfirmDesc', { name: preset.name }),
      confirmLabel: t('tavernCompat.presets.deletePreset'),
      cancelLabel: t('tavernCompat.presets.cancel'),
      variant: 'danger',
    });
    if (!confirmed) return;
    const res = await tavernMutateAsset({ action: 'delete_preset', presetId: preset.id });
    if (!res.ok) {
      showAppToast({ level: 'error', message: getTavernErrorMessage(t, res.code, res.error) });
      return;
    }
    setPreset(null);
    await loadOverview(projectPath);
    await onActivePresetChange('__none__');
  }, [isSandboxShowcase, loadOverview, onActivePresetChange, preset, projectPath, setPreset, t]);

  const handleSaveSampling = useCallback(
    async (nextSampling: TavernSamplingParams) => {
      if (await persistPresetUpdate({ sampling: nextSampling })) {
        showAppToast({ level: 'success', message: t('tavernCompat.sampling.savedToast') });
      }
    },
    [persistPresetUpdate, t],
  );

  return {
    handleReorder,
    handleToggleEnabled,
    handleEvaluateSingleEntry,
    handleAttachDetachedPrompt,
    handleResetPromptOverrides,
    handleApplySmartRecommendations,
    handleRunSmartCompile,
    handleCancelSmartCompile,
    handleSaveEntry,
    handleDeleteEntry,
    finalizePresetImport,
    handleExportPreset,
    handleDeletePreset,
    handleSaveSampling,
  };
}
