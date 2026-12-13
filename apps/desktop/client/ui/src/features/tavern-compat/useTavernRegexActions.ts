import {
  useCallback,
  type ChangeEvent,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from 'react';
import {
  patchTavernBindingForTrack,
  resolveTavernBindingForTrack,
  resolveTavernTrackConfig,
  type EnhancedPolicyTrack,
  type TavernProjectBinding,
  type TavernRegexScript,
  type TavernRegexSetAsset,
} from '@closure/shared-contracts';
import { tavernMutateAsset } from '../../shared/api/tavernCompatApi';
import { requestConfirm, showAppToast } from '../../shared/components/shells';
import type { TranslateVars } from '../../shared/i18n/useI18n';
import { useTavernCompatStore } from '../../shared/store/tavernCompatStore';
import { getTavernErrorMessage } from './tavernCompatI18n';
import { arrayMove } from './useTavernListDragReorder';
import {
  buildNextRegexBinding,
  collectRegexGroupToggleOverrides,
  persistTavernProjectBindingPatch,
  type TavernSaveResult,
} from './tavernBindingOverrides';
import {
  detectUnsafeRegex,
  normalizeRegexDraft,
  parseStRegex,
  type CombinedRegexRow,
  type RegexEditTarget,
  type RegexScriptGroup,
} from './tavernRegexHelpers';

interface UseTavernRegexActionsParams {
  projectPath: string | null;
  track?: EnhancedPolicyTrack;
  isSandboxShowcase: boolean;
  loadedSetsRef: MutableRefObject<TavernRegexSetAsset[]>;
  standaloneSets: TavernRegexSetAsset[];
  standaloneRows: CombinedRegexRow[];
  draft: TavernRegexScript | null;
  editTarget: RegexEditTarget | null;
  trimText: string;
  setLoadedSets: Dispatch<SetStateAction<TavernRegexSetAsset[]>>;
  setSaving: Dispatch<SetStateAction<boolean>>;
  setFormError: Dispatch<SetStateAction<string | null>>;
  closeEditor: () => void;
  loadOverview: (projectPath: string | null) => Promise<void>;
  saveProjectBinding: (
    projectPath: string,
    binding: TavernProjectBinding,
  ) => Promise<TavernSaveResult>;
  t: (key: string, vars?: TranslateVars) => string;
}

/** Encapsulates regex mutations, project-level overrides, drawer save, and import/delete handlers. */
export function useTavernRegexActions({
  projectPath,
  track = 'all_ages',
  isSandboxShowcase,
  loadedSetsRef,
  standaloneSets,
  standaloneRows,
  draft,
  editTarget,
  trimText,
  setLoadedSets,
  setSaving,
  setFormError,
  closeEditor,
  loadOverview,
  saveProjectBinding,
  t,
}: UseTavernRegexActionsParams) {
  const syncStandaloneBinding = useCallback(
    async (regexSetId: string, enableInProject: boolean) => {
      if (!projectPath || isSandboxShowcase) return;
      await persistTavernProjectBindingPatch({
        projectPath,
        isSandboxShowcase,
        saveProjectBinding,
        t,
        buildNext: (base) => {
          const trackCfg = resolveTavernTrackConfig(base, track);
          if (enableInProject === trackCfg.enabledRegexIds.includes(regexSetId)) return base;
          const nextIds = enableInProject
            ? [...trackCfg.enabledRegexIds, regexSetId]
            : trackCfg.enabledRegexIds.filter((id) => id !== regexSetId);
          return patchTavernBindingForTrack(base, track, { enabledRegexIds: nextIds });
        },
      });
    },
    [isSandboxShowcase, projectPath, saveProjectBinding, t, track],
  );

  const persistSetScripts = useCallback(
    async (regexSetId: string, nextScripts: TavernRegexScript[]) => {
      const res = await tavernMutateAsset({
        action: 'update_regex',
        regexSetId,
        scripts: nextScripts,
      });
      if (!res.ok) {
        showAppToast({ level: 'error', message: getTavernErrorMessage(t, res.code, res.error) });
        return false;
      }
      if (res.regexSet) {
        setLoadedSets((prev) =>
          prev.map((item) => (item.id === regexSetId ? res.regexSet! : item)),
        );
      }
      return true;
    },
    [setLoadedSets, t],
  );

  const commitProjectRegexOverrides = useCallback(
    (
      nextOverrides: Record<string, boolean> | undefined,
      touchStandaloneSetIds?: ReadonlySet<string>,
      newlyActivatedScriptIds?: ReadonlySet<string>,
    ) =>
      persistTavernProjectBindingPatch({
        projectPath,
        isSandboxShowcase,
        saveProjectBinding,
        t,
        buildNext: (previous) => {
          const projected = resolveTavernBindingForTrack(previous, track);
          const nextProjected = buildNextRegexBinding(
            projected,
            loadedSetsRef.current,
            nextOverrides,
            touchStandaloneSetIds,
            newlyActivatedScriptIds,
          );
          return patchTavernBindingForTrack(previous, track, {
            enabledRegexIds: nextProjected.enabledRegexIds,
            regexDisabledOverrides: nextProjected.regexDisabledOverrides,
          });
        },
      }),
    [isSandboxShowcase, loadedSetsRef, projectPath, saveProjectBinding, t, track],
  );

  const handleToggleRow = useCallback(
    async (row: CombinedRegexRow, enabled: boolean) => {
      if (isSandboxShowcase) return;
      if (projectPath) {
        const latest =
          resolveTavernTrackConfig(useTavernCompatStore.getState().projectBinding, track)
            .regexDisabledOverrides ?? {};
        const touched =
          enabled && row.source === 'standalone' && row.regexSetId
            ? new Set([row.regexSetId])
            : undefined;
        const activated = touched ? new Set([row.script.id]) : undefined;
        await commitProjectRegexOverrides(
          { ...latest, [row.script.id]: !enabled },
          touched,
          activated,
        );
        return;
      }
      if (!row.regexSetId) return;
      const prevSets = loadedSetsRef.current;
      const targetSet = prevSets.find((s) => s.id === row.regexSetId);
      if (!targetSet) return;
      const nextScripts = targetSet.scripts.map((s) =>
        s.id === row.script.id ? { ...s, disabled: !enabled } : s,
      );
      const optimistic = prevSets.map((s) =>
        s.id === targetSet.id ? { ...s, scripts: nextScripts } : s,
      );
      loadedSetsRef.current = optimistic;
      setLoadedSets(optimistic);
      if (!(await persistSetScripts(targetSet.id, nextScripts))) {
        loadedSetsRef.current = prevSets;
        setLoadedSets(prevSets);
      }
    },
    [
      commitProjectRegexOverrides,
      isSandboxShowcase,
      loadedSetsRef,
      persistSetScripts,
      projectPath,
      setLoadedSets,
      track,
    ],
  );

  const handleToggleGroup = useCallback(
    async (group: RegexScriptGroup, enabled: boolean) => {
      if (isSandboxShowcase || group.rows.length === 0) return;
      if (projectPath) {
        const latest =
          resolveTavernTrackConfig(useTavernCompatStore.getState().projectBinding, track)
            .regexDisabledOverrides ?? {};
        const { nextOverrides, touchedStandaloneIds, activatedScriptIds } =
          collectRegexGroupToggleOverrides(latest, group.rows, enabled);
        await commitProjectRegexOverrides(
          nextOverrides,
          touchedStandaloneIds.size > 0 ? touchedStandaloneIds : undefined,
          activatedScriptIds.size > 0 ? activatedScriptIds : undefined,
        );
        return;
      }
      const bySet = new Map<string, Set<string>>();
      for (const r of group.rows) {
        if (!r.regexSetId) continue;
        const set = bySet.get(r.regexSetId) ?? new Set<string>();
        set.add(r.script.id);
        bySet.set(r.regexSetId, set);
      }
      for (const [setId, scriptIds] of bySet.entries()) {
        const target = loadedSetsRef.current.find((s) => s.id === setId);
        if (!target) continue;
        await persistSetScripts(
          setId,
          target.scripts.map((s) => (scriptIds.has(s.id) ? { ...s, disabled: !enabled } : s)),
        );
      }
    },
    [
      commitProjectRegexOverrides,
      isSandboxShowcase,
      loadedSetsRef,
      persistSetScripts,
      projectPath,
      track,
    ],
  );

  const handleResetRegexOverrides = useCallback(async () => {
    if (await commitProjectRegexOverrides(undefined)) {
      showAppToast({ level: 'info', message: t('tavernCompat.regex.overridesResetToast') });
    }
  }, [commitProjectRegexOverrides, t]);

  const handleReorderStandalone = useCallback(
    (fromIndex: number, toIndex: number) => {
      const fromRow = standaloneRows[fromIndex];
      const toRow = standaloneRows[toIndex];
      if (!fromRow?.regexSetId || fromRow.regexSetId !== toRow?.regexSetId) return;
      const targetSet = standaloneSets.find((s) => s.id === fromRow.regexSetId);
      if (!targetSet) return;
      const srcIdx = targetSet.scripts.findIndex((s) => s.id === fromRow.script.id);
      const dstIdx = targetSet.scripts.findIndex((s) => s.id === toRow.script.id);
      if (srcIdx >= 0 && dstIdx >= 0) {
        void persistSetScripts(targetSet.id, arrayMove(targetSet.scripts, srcIdx, dstIdx));
      }
    },
    [persistSetScripts, standaloneRows, standaloneSets],
  );

  const handleImportRegex = useCallback(
    (event: ChangeEvent<HTMLInputElement>) => {
      const file = event.target.files?.[0];
      event.target.value = '';
      if (!file) return;
      void file.text().then(async (rawJson) => {
        const res = await tavernMutateAsset({
          action: 'import_regex',
          rawJson,
          originalFilename: file.name,
        });
        if (!res.ok) {
          showAppToast({ level: 'error', message: getTavernErrorMessage(t, res.code, res.error) });
          return;
        }
        if (res.regexSet && res.regexSet.scripts.some((s) => !s.disabled)) {
          await syncStandaloneBinding(res.regexSet.id, true);
        }
        await loadOverview(projectPath);
        showAppToast({
          level: 'success',
          message: t('tavernCompat.regex.importSuccessToast', {
            count: res.regexSet?.scripts.length ?? 1,
          }),
        });
      });
    },
    [loadOverview, projectPath, syncStandaloneBinding, t],
  );

  const handleSaveDrawer = useCallback(async () => {
    if (!draft || !editTarget || editTarget.readOnly || isSandboxShowcase) return;
    if (!draft.findRegex.trim()) {
      setFormError(t('tavernCompat.presets.fieldRequiredError'));
      return;
    }
    const unsafeReason = detectUnsafeRegex(draft.findRegex);
    if (unsafeReason) {
      setFormError(t('tavernCompat.regex.testerSyntaxError', { error: unsafeReason }));
      return;
    }
    try {
      parseStRegex(draft.findRegex);
    } catch (err) {
      setFormError(
        t('tavernCompat.regex.testerSyntaxError', {
          error: err instanceof Error ? err.message : String(err),
        }),
      );
      return;
    }
    setSaving(true);
    try {
      const normalized = normalizeRegexDraft(draft, trimText);
      if (editTarget.regexSetId) {
        const set = standaloneSets.find((s) => s.id === editTarget.regexSetId);
        if (set) {
          const nextScripts = editTarget.isNew
            ? [...set.scripts, normalized]
            : set.scripts.map((s) => (s.id === normalized.id ? normalized : s));
          if (await persistSetScripts(set.id, nextScripts)) {
            if (!normalized.disabled) await syncStandaloneBinding(set.id, true);
            closeEditor();
          }
        }
      } else {
        const res = await tavernMutateAsset({
          action: 'import_regex',
          rawJson: JSON.stringify([normalized]),
          originalFilename: `${normalized.scriptName}.json`,
          name: normalized.scriptName,
        });
        if (!res.ok) {
          setFormError(getTavernErrorMessage(t, res.code, res.error));
          return;
        }
        if (res.regexSet && !normalized.disabled) {
          await syncStandaloneBinding(res.regexSet.id, true);
        }
        await loadOverview(projectPath);
        closeEditor();
      }
    } finally {
      setSaving(false);
    }
  }, [
    closeEditor,
    draft,
    editTarget,
    isSandboxShowcase,
    loadOverview,
    persistSetScripts,
    projectPath,
    setFormError,
    setSaving,
    standaloneSets,
    syncStandaloneBinding,
    t,
    trimText,
  ]);

  const handleDeleteRow = useCallback(
    async (row: CombinedRegexRow) => {
      if (row.source !== 'standalone' || !row.regexSetId || isSandboxShowcase) return;
      const confirmed = await requestConfirm({
        title: t('tavernCompat.regex.deleteRegexConfirmTitle'),
        message: t('tavernCompat.regex.deleteRegexConfirmDesc'),
        confirmLabel: t('tavernCompat.regex.deleteRegex'),
        cancelLabel: t('tavernCompat.presets.cancel'),
        variant: 'danger',
      });
      if (!confirmed) return;
      const set = standaloneSets.find((s) => s.id === row.regexSetId);
      if (!set) return;
      const remaining = set.scripts.filter((s) => s.id !== row.script.id);
      if (remaining.length === 0) {
        const res = await tavernMutateAsset({ action: 'delete_regex', regexSetId: set.id });
        if (!res.ok) {
          showAppToast({ level: 'error', message: getTavernErrorMessage(t, res.code, res.error) });
          return;
        }
        await syncStandaloneBinding(set.id, false);
        await loadOverview(projectPath);
      } else if (
        (await persistSetScripts(set.id, remaining)) &&
        remaining.every((s) => s.disabled)
      ) {
        await syncStandaloneBinding(set.id, false);
      }
    },
    [
      isSandboxShowcase,
      loadOverview,
      persistSetScripts,
      projectPath,
      standaloneSets,
      syncStandaloneBinding,
      t,
    ],
  );

  return {
    handleToggleRow,
    handleToggleGroup,
    handleResetRegexOverrides,
    handleReorderStandalone,
    handleImportRegex,
    handleSaveDrawer,
    handleDeleteRow,
  };
}
