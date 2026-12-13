import { useCallback, type Dispatch, type SetStateAction } from 'react';
import {
  patchTavernBindingForTrack,
  resolveTavernTrackConfig,
  type EnhancedPolicyTrack,
  type TavernDetectedExtension,
  type TavernOverlapAssessment,
  type TavernPresetAsset,
  type TavernPresetPromptEntry,
  type TavernProjectBinding,
  type TavernPromptOrderGroup,
  type TavernSamplingParams,
} from '@closure/shared-contracts';
import { tavernMutateAsset, tavernQueryPresetDetail } from '../../shared/api/tavernCompatApi';
import { requestConfirm, showAppToast } from '../../shared/components/shells';
import type { TranslateVars } from '../../shared/i18n/useI18n';
import { useTavernCompatStore } from '../../shared/store/tavernCompatStore';
import { TAVERN_DISCLAIMER_VERSION } from './tavernCompatConstants';
import { getTavernErrorMessage } from './tavernCompatI18n';
import { arrayMove } from './useTavernListDragReorder';
import type { ResolvedPromptRow } from './TavernPresetPromptRow';
import type { PromptModuleGroup } from './tavernPresetGrouping';
import {
  buildGroupPromptToggleOverrides,
  buildSinglePromptToggleOverrides,
  persistTavernProjectBindingPatch,
  type TavernSaveResult,
} from './tavernBindingOverrides';
import {
  buildDeletedPromptPatch,
  buildSavedPromptPatch,
  downloadJsonBlob,
  pickDefaultOrderGroupIndex,
} from './tavernPresetOrderHelpers';

export interface PendingPresetImport {
  rawJson: string;
  originalFilename: string;
  assessment: TavernOverlapAssessment | null;
  step: 'overlap' | 'disclaimer';
}

interface UseTavernPresetOrderActionsParams {
  projectPath: string | null;
  track?: EnhancedPolicyTrack;
  isSandboxShowcase: boolean;
  preset: TavernPresetAsset | null;
  effectiveGroups: TavernPromptOrderGroup[];
  safeGroupIdx: number;
  baseRows: ResolvedPromptRow[];
  groupedAllRows: PromptModuleGroup[];
  isFiltered: boolean;
  editingEntry: TavernPresetPromptEntry | null;
  setPreset: Dispatch<SetStateAction<TavernPresetAsset | null>>;
  setSaving: Dispatch<SetStateAction<boolean>>;
  setGroupIdx: Dispatch<SetStateAction<number>>;
  setImportExtensions: Dispatch<SetStateAction<TavernDetectedExtension[] | null>>;
  setExtensionsDismissed: Dispatch<SetStateAction<boolean>>;
  setPendingImport: Dispatch<SetStateAction<PendingPresetImport | null>>;
  loadOverview: (projectPath: string | null) => Promise<void>;
  saveProjectBinding: (
    projectPath: string,
    binding: TavernProjectBinding,
  ) => Promise<TavernSaveResult>;
  onActivePresetChange: (presetId: string) => Promise<void> | void;
  t: (key: string, vars?: TranslateVars) => string;
}

/** Encapsulates preset order CRUD, project-level prompt overrides, and import/export handlers. */
export function useTavernPresetOrderActions({
  projectPath,
  track = 'all_ages',
  isSandboxShowcase,
  preset,
  effectiveGroups,
  safeGroupIdx,
  baseRows,
  groupedAllRows,
  isFiltered,
  editingEntry,
  setPreset,
  setSaving,
  setGroupIdx,
  setImportExtensions,
  setExtensionsDismissed,
  setPendingImport,
  loadOverview,
  saveProjectBinding,
  onActivePresetChange,
  t,
}: UseTavernPresetOrderActionsParams) {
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
    async (nextOrder: TavernPromptOrderGroup['order']) => {
      if (!preset || !activeGroupFor(effectiveGroups, safeGroupIdx)) return;
      const nextGroups = effectiveGroups.map((grp, idx) =>
        idx === safeGroupIdx ? { ...grp, order: nextOrder } : grp,
      );
      setPreset((prev) => (prev ? { ...prev, prompt_order: nextGroups } : prev));
      if (!(await persistPresetUpdate({ prompt_order: nextGroups }))) {
        const refreshed = await tavernQueryPresetDetail(preset.id);
        if (refreshed) setPreset(refreshed);
      }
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
    (fromIndex: number, toIndex: number) => {
      if (isFiltered || isSandboxShowcase) return;
      void commitOrderChange(
        arrayMove(
          baseRows.map((r) => ({ identifier: r.identifier, enabled: r.enabled })),
          fromIndex,
          toIndex,
        ),
      );
    },
    [baseRows, commitOrderChange, isFiltered, isSandboxShowcase],
  );

  const handleToggleEnabled = useCallback(
    (identifier: string, checked: boolean, explicitGroup?: PromptModuleGroup) => {
      if (isSandboxShowcase) return;
      const targetGroup =
        groupedAllRows.find((g) => g.rows.some((r) => r.identifier === identifier)) ??
        explicitGroup;

      if (projectPath) {
        const current =
          resolveTavernTrackConfig(useTavernCompatStore.getState().projectBinding, track)
            .promptEnabledOverrides ?? {};
        void persistPromptOverrides(
          buildSinglePromptToggleOverrides(current, identifier, checked, targetGroup),
        );
        return;
      }

      const exclusiveSiblingIds =
        checked && targetGroup?.isExclusive
          ? new Set(
              targetGroup.rows
                .filter((r) => r.identifier !== identifier && !r.entry.marker)
                .map((r) => r.identifier),
            )
          : null;
      void commitOrderChange(
        baseRows.map((row) => ({
          identifier: row.identifier,
          enabled:
            row.identifier === identifier
              ? checked
              : exclusiveSiblingIds?.has(row.identifier)
                ? false
                : row.enabled,
        })),
      );
    },
    [
      baseRows,
      commitOrderChange,
      groupedAllRows,
      isSandboxShowcase,
      persistPromptOverrides,
      projectPath,
      track,
    ],
  );

  const handleToggleGroupEnabled = useCallback(
    (group: PromptModuleGroup, checked: boolean) => {
      if (isSandboxShowcase) return;
      const fullGroup =
        groupedAllRows.find((g) => g.id === group.id) ??
        (group.headerRow
          ? groupedAllRows.find((g) => g.headerRow?.identifier === group.headerRow?.identifier)
          : undefined) ??
        group;

      if (projectPath) {
        const current =
          resolveTavernTrackConfig(useTavernCompatStore.getState().projectBinding, track)
            .promptEnabledOverrides ?? {};
        void persistPromptOverrides(buildGroupPromptToggleOverrides(current, fullGroup, checked));
        return;
      }

      const firstPick =
        checked && fullGroup.isExclusive
          ? (fullGroup.rows.find((r) => !r.entry.marker) ?? fullGroup.rows[0])
          : undefined;
      const groupRowSet = new Set(fullGroup.rows.map((r) => r.identifier));
      void commitOrderChange(
        baseRows.map((row) => {
          if (!groupRowSet.has(row.identifier)) {
            return { identifier: row.identifier, enabled: row.enabled };
          }
          return {
            identifier: row.identifier,
            enabled:
              checked && fullGroup.isExclusive ? row.identifier === firstPick?.identifier : checked,
          };
        }),
      );
    },
    [
      baseRows,
      commitOrderChange,
      groupedAllRows,
      isSandboxShowcase,
      persistPromptOverrides,
      projectPath,
      track,
    ],
  );

  const handleResetPromptOverrides = useCallback(() => {
    void persistPromptOverrides(undefined).then((ok) => {
      if (ok) {
        showAppToast({ level: 'info', message: t('tavernCompat.presets.overridesResetToast') });
      }
    });
  }, [persistPromptOverrides, t]);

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
    handleToggleGroupEnabled,
    handleResetPromptOverrides,
    handleSaveEntry,
    handleDeleteEntry,
    finalizePresetImport,
    handleExportPreset,
    handleDeletePreset,
    handleSaveSampling,
  };
}

function activeGroupFor(groups: TavernPromptOrderGroup[], idx: number) {
  return groups[idx] ?? null;
}
