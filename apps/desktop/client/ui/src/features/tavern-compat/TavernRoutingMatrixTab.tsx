import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  patchTavernBindingForTrack,
  resolveTavernBindingForTrack,
  type EnhancedPolicyTrack,
  type TavernBlockAction,
  type TavernConflictLevel,
  type TavernMatrixUserOverride,
  type TavernPresetAsset,
  type TavernProjectBinding,
  type TavernPromptContentOverride,
  type TavernRoleArchetype,
  type TavernRoutingMode,
  type TavernStyleSovereignty,
  type TavernTrackConfig,
} from '@closure/shared-contracts';
import { tavernQueryPresetDetail } from '../../shared/api/tavernCompatApi';
import { Button, FluentIcon, Input, Select, Switch } from '../../shared/components/fluent';
import { InlineNotice } from '../../shared/components/feedback';
import { SegmentedControl } from '../../shared/components/SegmentedControl';
import { PanelLoading } from '../../shared/components/panel/PanelStates';
import { EmptyState, showAppToast } from '../../shared/components/shells';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { useTavernCompatStore } from '../../shared/store/tavernCompatStore';
import {
  createDefaultTavernBinding,
  TAVERN_BLOCK_ACTIONS,
  TAVERN_CONFLICT_LEVELS,
  TAVERN_ROUTING_MODES,
  TAVERN_STYLE_SOVEREIGNTIES,
} from './tavernCompatConstants';
import {
  getTavernBlockActionLabel,
  getTavernConflictLevelLabel,
  getTavernErrorMessage,
  getTavernRoutingModeLabel,
  getTavernStyleSovereigntyLabel,
} from './tavernCompatI18n';
import {
  buildDerivedLeaderExcerpt,
  buildMatrixOverrideMap,
  buildTavernMatrixRows,
  filterTavernMatrixRows,
  resolvePromptEntryById,
  TavernMatrixStatusNotices,
  TavernMatrixTable,
} from './TavernMatrixTable';
import { TavernNovelizePromptDrawer } from './TavernNovelizePromptDrawer';
import { sanitizeProjectBindingForR18Policy } from './tavernBindingOverrides';
import { removePromptContentOverride, upsertPromptContentOverride } from './tavernNovelizerHelpers';

export interface TavernRoutingMatrixTabProps {
  scope?: 'global' | 'project';
  projectPath: string | null;
  track?: EnhancedPolicyTrack;
  isSandboxShowcase: boolean;
  activePresetId: string | null;
  onJumpToLocalModel: () => void;
}

export function TavernRoutingMatrixTab({
  scope,
  projectPath,
  track = 'all_ages',
  isSandboxShowcase,
  activePresetId,
  onJumpToLocalModel,
}: TavernRoutingMatrixTabProps) {
  const locale = useAppStore((s) => s.resolvedLocale ?? 'zh-CN');
  const { t } = useI18n(locale);
  const globalBinding = useTavernCompatStore((s) => s.globalBinding);
  const projectBinding = useTavernCompatStore((s) => s.projectBinding);
  const decisionModelAvailable = useTavernCompatStore((s) => s.decisionModelAvailable);
  const activeMatrix = useTavernCompatStore((s) => s.activeMatrix);
  const matrixLoading = useTavernCompatStore((s) => s.matrixLoading);
  const smartCompileRevision = useTavernCompatStore((s) => s.smartCompileRevision);
  const compileProgress = useTavernCompatStore((s) =>
    activePresetId ? (s.compileProgressByPresetId[activePresetId] ?? null) : null,
  );
  const loadRoutingMatrix = useTavernCompatStore((s) => s.loadRoutingMatrix);
  const compileRoutingMatrix = useTavernCompatStore((s) => s.compileRoutingMatrix);
  const saveGlobalBinding = useTavernCompatStore((s) => s.saveGlobalBinding);
  const saveProjectBinding = useTavernCompatStore((s) => s.saveProjectBinding);
  const [preset, setPreset] = useState<TavernPresetAsset | null>(null);
  const [search, setSearch] = useState('');
  const [actionFilter, setActionFilter] = useState('all');
  const [conflictFilter, setConflictFilter] = useState('all');
  const [novelizerPromptId, setNovelizerPromptId] = useState<string | null>(null);
  const effectiveScope: 'global' | 'project' = projectPath ? (scope ?? 'project') : 'global';
  const activeRawBinding = effectiveScope === 'global' ? globalBinding : projectBinding;
  const effectiveBinding = useMemo(
    () => resolveTavernBindingForTrack(activeRawBinding, track),
    [activeRawBinding, track],
  );
  const isReadOnly = isSandboxShowcase;

  useEffect(() => {
    setNovelizerPromptId(null);
    if (!activePresetId) {
      setPreset(null);
      return;
    }
    let cancelled = false;
    void tavernQueryPresetDetail(activePresetId).then((detail) => {
      if (!cancelled) setPreset(detail);
    });
    return () => {
      cancelled = true;
    };
  }, [activePresetId]);
  useEffect(() => {
    if (!isReadOnly && activePresetId) {
      void loadRoutingMatrix(effectiveScope === 'global' ? undefined : projectPath, activePresetId);
    }
  }, [
    activePresetId,
    effectiveScope,
    isReadOnly,
    loadRoutingMatrix,
    projectPath,
    smartCompileRevision,
  ]);

  const updateBinding = useCallback(
    async (
      patchOrUpdater:
        | Partial<TavernTrackConfig>
        | ((latest: TavernProjectBinding) => Partial<TavernTrackConfig>),
    ) => {
      if (isReadOnly) return false;
      const store = useTavernCompatStore.getState();
      const latestRaw =
        (effectiveScope === 'global' ? store.globalBinding : store.projectBinding) ??
        createDefaultTavernBinding();
      const latestTrackBinding = resolveTavernBindingForTrack(latestRaw, track);
      const patch =
        typeof patchOrUpdater === 'function' ? patchOrUpdater(latestTrackBinding) : patchOrUpdater;
      const nextBinding = patchTavernBindingForTrack(latestRaw, track, patch);
      try {
        const res =
          effectiveScope === 'global' || !projectPath
            ? await saveGlobalBinding(nextBinding)
            : await saveProjectBinding(
                projectPath,
                sanitizeProjectBindingForR18Policy(projectPath, nextBinding),
              );
        if (!res.ok) {
          showAppToast({ level: 'error', message: getTavernErrorMessage(t, res.code, res.error) });
          return false;
        }
        return true;
      } catch (err) {
        showAppToast({
          level: 'error',
          message: getTavernErrorMessage(t, null, err instanceof Error ? err.message : String(err)),
        });
        return false;
      }
    },
    [effectiveScope, isReadOnly, projectPath, saveGlobalBinding, saveProjectBinding, t, track],
  );
  const handleCompile = useCallback(
    async (preferHeuristicOnly: boolean) => {
      if (isReadOnly || !activePresetId) return;
      const res = await compileRoutingMatrix({
        ...(effectiveScope === 'project' && projectPath ? { projectPath } : {}),
        presetId: activePresetId,
        forceRecompile: true,
        preferHeuristicOnly,
      });
      if (!res.ok) {
        if (res.stale || res.cancelled) return;
        showAppToast({ level: 'error', message: getTavernErrorMessage(t, res.code, res.error) });
      }
    },
    [activePresetId, compileRoutingMatrix, effectiveScope, isReadOnly, projectPath, t],
  );

  const handleSaveOverride = useCallback(
    async (override: TavernMatrixUserOverride) => {
      await updateBinding((latest) => ({
        matrixUserOverrides: [
          ...latest.matrixUserOverrides.filter(
            (i) => !(i.role === override.role && i.promptId === override.promptId),
          ),
          override,
        ],
      }));
    },
    [updateBinding],
  );
  const handleResetDefault = useCallback(
    async (role: TavernRoleArchetype, promptId: string) => {
      await updateBinding((latest) => ({
        matrixUserOverrides: latest.matrixUserOverrides.filter(
          (i) => !(i.role === role && i.promptId === promptId),
        ),
      }));
    },
    [updateBinding],
  );
  const promptNameOf = useCallback(
    (promptId: string) => preset?.prompts.find((p) => p.identifier === promptId)?.name || promptId,
    [preset?.prompts],
  );
  const handleDeriveExcerpt = useCallback(
    async (promptId: string) => {
      if (isReadOnly || !activePresetId) return;
      const prompt = preset?.prompts.find((p) => p.identifier === promptId);
      const promptName = prompt?.name || promptId;
      const nextExcerpt = buildDerivedLeaderExcerpt(
        activePresetId,
        promptId,
        prompt,
        t('tavernCompat.matrix.derivedExcerptTitle', { prompt: promptName }),
      );
      const ok = await updateBinding((latest) => ({
        derivedLeaderExcerpts: [...latest.derivedLeaderExcerpts, nextExcerpt],
      }));
      if (ok) {
        showAppToast({
          level: 'success',
          message: t('tavernCompat.matrix.derivedExcerptAddedToast', { prompt: promptName }),
        });
      }
    },
    [activePresetId, isReadOnly, preset?.prompts, t, updateBinding],
  );
  const handleApplyPromptOverride = useCallback(
    async (
      promptId: string,
      override: TavernPromptContentOverride,
      nextStyleSovereignty?: TavernStyleSovereignty,
    ) => {
      const ok = await updateBinding((latest) => ({
        promptContentOverrides: upsertPromptContentOverride(
          latest.promptContentOverrides,
          promptId,
          override,
        ),
        ...(nextStyleSovereignty ? { styleSovereignty: nextStyleSovereignty } : {}),
      }));
      if (ok) {
        showAppToast({
          level: 'success',
          message: t('tavernCompat.novelizer.appliedToast', { name: promptNameOf(promptId) }),
        });
      }
      return ok;
    },
    [promptNameOf, t, updateBinding],
  );
  const handleRevertPromptOverride = useCallback(
    async (promptId: string) => {
      const ok = await updateBinding((latest) => ({
        promptContentOverrides: removePromptContentOverride(
          latest.promptContentOverrides,
          promptId,
        ),
      }));
      if (ok) {
        showAppToast({
          level: 'success',
          message: t('tavernCompat.novelizer.revertedToast', { name: promptNameOf(promptId) }),
        });
      }
      return ok;
    },
    [promptNameOf, t, updateBinding],
  );

  const novelizerPrompt = useMemo(
    () => resolvePromptEntryById(preset?.prompts, novelizerPromptId),
    [novelizerPromptId, preset?.prompts],
  );
  const overrideMap = useMemo(
    () => buildMatrixOverrideMap(effectiveBinding.matrixUserOverrides),
    [effectiveBinding.matrixUserOverrides],
  );
  const rows = useMemo(
    () => buildTavernMatrixRows(activeMatrix, activePresetId, preset?.prompts, overrideMap),
    [activeMatrix, activePresetId, overrideMap, preset?.prompts],
  );
  const filteredRows = useMemo(
    () => filterTavernMatrixRows(rows, search, actionFilter, conflictFilter),
    [actionFilter, conflictFilter, rows, search],
  );
  const sovereigntyOptions = useMemo(
    () =>
      TAVERN_STYLE_SOVEREIGNTIES.map((mode) => ({
        value: mode,
        label: getTavernStyleSovereigntyLabel(t, mode),
        title: t(`tavernCompat.matrix.sovereigntyDescs.${mode}`),
      })),
    [t],
  );
  const routingModeOptions = useMemo(
    () =>
      TAVERN_ROUTING_MODES.map((mode) => ({
        value: mode,
        label: getTavernRoutingModeLabel(t, mode),
      })),
    [t],
  );

  const hasValidMatrix = Boolean(activeMatrix && activeMatrix.presetId === activePresetId);
  return (
    <div className="tavern-tab-pane" data-testid="tavern-routing-matrix-tab">
      <div className="tavern-matrix-controls">
        {decisionModelAvailable === false ? (
          <InlineNotice
            intent="info"
            compact
            animated={false}
            data-testid="tavern-decision-model-missing-notice"
            action={{
              label: t('tavernCompat.matrix.configureDecisionModelAction'),
              onClick: onJumpToLocalModel,
              'data-testid': 'tavern-decision-model-jump-btn',
            }}
          >
            {t('tavernCompat.matrix.decisionModelMissingNotice')}
          </InlineNotice>
        ) : null}

        <div className="tavern-toolbar">
          <div className="tavern-toolbar__group">
            <SegmentedControl
              variant="pill"
              size="md"
              aria-label={t('tavernCompat.matrix.sovereigntyLabel')}
              options={sovereigntyOptions}
              value={effectiveBinding.styleSovereignty}
              disabled={isSandboxShowcase}
              onChange={(mode: TavernStyleSovereignty) =>
                void updateBinding({ styleSovereignty: mode })
              }
            />
            <SegmentedControl
              variant="compact"
              size="sm"
              aria-label={t('tavernCompat.matrix.routingModeLabel')}
              options={routingModeOptions}
              value={effectiveBinding.routingMode}
              disabled={isSandboxShowcase}
              onChange={(mode: TavernRoutingMode) => void updateBinding({ routingMode: mode })}
            />
          </div>
          <div className="tavern-toolbar__group">
            <Button
              appearance="primary"
              size="small"
              icon={<FluentIcon name="refresh" />}
              disabled={!activePresetId || isSandboxShowcase || matrixLoading}
              onClick={() => void handleCompile(false)}
              data-testid="tavern-matrix-recompile-btn"
            >
              {t('tavernCompat.matrix.recompileBtn')}
            </Button>
            <Button
              appearance="secondary"
              size="small"
              icon={<FluentIcon name="flash" />}
              disabled={!activePresetId || isSandboxShowcase || matrixLoading}
              onClick={() => void handleCompile(true)}
              data-testid="tavern-matrix-heuristic-btn"
            >
              {t('tavernCompat.matrix.heuristicCheckBtn')}
            </Button>
          </div>
        </div>

        <TavernMatrixStatusNotices
          t={t}
          compileProgress={compileProgress}
          decisionModelAvailable={decisionModelAvailable}
          hasValidMatrix={hasValidMatrix}
          activeMatrix={activeMatrix}
          styleSovereignty={effectiveBinding.styleSovereignty}
          onJumpToLocalModel={onJumpToLocalModel}
          onRecompileWithDecisionModel={() => void handleCompile(false)}
        />

        <div className="tavern-toolbar">
          <div className="tavern-toolbar__group">
            <Input
              size="small"
              className="tavern-search-input"
              contentBefore={<FluentIcon name="search" />}
              placeholder={t('tavernCompat.matrix.filterSearchPlaceholder')}
              value={search}
              onChange={(_, data) => setSearch(data.value)}
            />
            <Select
              size="small"
              aria-label={t('tavernCompat.matrix.filterActionAll')}
              value={actionFilter}
              onChange={(_, data) => setActionFilter(data.value)}
            >
              <option value="all">{t('tavernCompat.matrix.filterActionAll')}</option>
              {TAVERN_BLOCK_ACTIONS.map((action: TavernBlockAction) => (
                <option key={action} value={action}>
                  {getTavernBlockActionLabel(t, action)}
                </option>
              ))}
            </Select>
            <Select
              size="small"
              aria-label={t('tavernCompat.matrix.filterConflictAll')}
              value={conflictFilter}
              onChange={(_, data) => setConflictFilter(data.value)}
            >
              <option value="all">{t('tavernCompat.matrix.filterConflictAll')}</option>
              {TAVERN_CONFLICT_LEVELS.map((level: TavernConflictLevel) => (
                <option key={level} value={level}>
                  {getTavernConflictLevelLabel(t, level)}
                </option>
              ))}
            </Select>
          </div>
          <div className="tavern-toolbar__group">
            <Switch
              checked={effectiveBinding.autoStripRpInNovel !== false}
              disabled={isSandboxShowcase}
              label={t('tavernCompat.matrix.autoStripRpLabel')}
              onChange={(_, data) => void updateBinding({ autoStripRpInNovel: data.checked })}
              data-testid="tavern-auto-strip-rp-switch"
            />
          </div>
        </div>
      </div>

      {matrixLoading && !hasValidMatrix ? (
        <PanelLoading rows={6} />
      ) : !hasValidMatrix ? (
        <EmptyState
          decorated={false}
          iconName="table"
          title={t('tavernCompat.matrix.noMatrixTitle')}
          description={
            isSandboxShowcase
              ? t('tavernCompat.matrix.showcaseLockedHint')
              : t('tavernCompat.matrix.noMatrixDesc')
          }
          primaryAction={
            activePresetId && !isSandboxShowcase
              ? {
                  label: t('tavernCompat.matrix.recompileBtn'),
                  icon: <FluentIcon name="refresh" />,
                  onClick: () => void handleCompile(false),
                }
              : undefined
          }
        />
      ) : (
        <TavernMatrixTable
          rows={filteredRows}
          overrideMap={overrideMap}
          promptOverrides={effectiveBinding.promptContentOverrides}
          disabled={isSandboxShowcase}
          onDeriveExcerpt={handleDeriveExcerpt}
          onSaveOverride={handleSaveOverride}
          onResetDefault={handleResetDefault}
          onOpenNovelizer={(promptId) => setNovelizerPromptId(promptId)}
          onRevertPromptOverride={handleRevertPromptOverride}
        />
      )}

      <TavernNovelizePromptDrawer
        open={Boolean(novelizerPrompt)}
        projectPath={projectPath}
        presetId={activePresetId}
        prompt={novelizerPrompt}
        existingOverride={
          novelizerPromptId
            ? (effectiveBinding.promptContentOverrides?.[novelizerPromptId] ?? null)
            : null
        }
        currentStyleSovereignty={effectiveBinding.styleSovereignty}
        decisionModelAvailable={decisionModelAvailable}
        isSandboxShowcase={isSandboxShowcase}
        onJumpToLocalModel={onJumpToLocalModel}
        onApplyOverride={handleApplyPromptOverride}
        onRevertOverride={handleRevertPromptOverride}
        onClose={() => setNovelizerPromptId(null)}
      />
    </div>
  );
}
