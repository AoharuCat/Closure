import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react';
import {
  resolveTavernBindingForTrack,
  resolveTavernSamplingOverridePolicy,
  resolveTavernTrackConfig,
  type EnhancedPolicyTrack,
  type TavernDetectedExtension,
  type TavernPresetAsset,
  type TavernPresetPromptEntry,
  type TavernSamplingOverridePolicy,
} from '@closure/shared-contracts';
import { tavernQueryPresetDetail } from '../../shared/api/tavernCompatApi';
import { Badge, Button, FluentIcon } from '../../shared/components/fluent';
import { VirtualList } from '../../shared/components/VirtualList';
import { PanelLoading } from '../../shared/components/panel/PanelStates';
import { SettingsExpander } from '../../shared/components/settings/SettingsCard';
import { EmptyState } from '../../shared/components/shells';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { useTavernCompatStore } from '../../shared/store/tavernCompatStore';
import { useTavernListDragReorder } from './useTavernListDragReorder';
import { useTavernPresetSmartState } from './useTavernPresetSmartState';
import { TavernPromptEditDrawer } from './TavernPromptEditDrawer';
import { TavernSamplingParamsSection } from './TavernSamplingParamsSection';
import { TavernOverlapWarningDialog } from './TavernOverlapWarningDialog';
import { TavernDisclaimerDialog } from './TavernDisclaimerDialog';
import { TavernDryRunPreviewDrawer } from './TavernDryRunPreviewDrawer';
import { TavernNovelizePromptDrawer } from './TavernNovelizePromptDrawer';
import { TavernPresetPromptRow, type ResolvedPromptRow } from './TavernPresetPromptRow';
import { TavernPresetToolbar, type PromptFilterMode } from './TavernPresetToolbar';
import { TavernExtensionInspectionBanner } from './TavernExtensionInspectionBanner';
import { TavernInlineCustomPromptCard } from './TavernInlineCustomPromptCard';
import { TavernMacroVarsSection } from './TavernMacroVarsSection';
import { TavernSmartAdaptSidebar } from './TavernSmartAdaptSidebar';
import {
  applyPromptEnabledOverrides,
  countActivePromptOverrides,
  persistTavernScopedBindingPatch,
} from './tavernBindingOverrides';
import {
  useTavernPresetOrderActions,
  type PendingPresetImport,
} from './useTavernPresetOrderActions';
import {
  buildEffectiveGroups,
  createBlankCustomPrompt,
  filterPromptRows,
  pickDefaultOrderGroupIndex,
  resolveDetachedPromptEntries,
  resolveOrderedPromptRows,
} from './tavernPresetOrderHelpers';

export interface TavernPresetOrderTabProps {
  scope?: 'global' | 'project';
  projectPath: string | null;
  track?: EnhancedPolicyTrack;
  isSandboxShowcase: boolean;
  activePresetId: string | null;
  onActivePresetChange: (presetId: string) => Promise<void> | void;
  onJumpToLocalModel?: () => void;
  onDirtyChange?: (dirty: boolean) => void;
}

export function TavernPresetOrderTab(props: TavernPresetOrderTabProps) {
  const {
    scope,
    projectPath,
    track = 'all_ages',
    isSandboxShowcase,
    activePresetId,
    onActivePresetChange,
    onJumpToLocalModel,
    onDirtyChange,
  } = props;
  const locale = useAppStore((s) => s.resolvedLocale ?? 'zh-CN');
  const { t } = useI18n(locale);
  const loadOverview = useTavernCompatStore((s) => s.loadOverview);
  const globalBinding = useTavernCompatStore((s) => s.globalBinding);
  const projectBinding = useTavernCompatStore((s) => s.projectBinding);
  const activeMatrix = useTavernCompatStore((s) => s.activeMatrix);
  const decisionModelAvailable = useTavernCompatStore((s) => s.decisionModelAvailable);
  const compileProgress = useTavernCompatStore((s) => s.compileProgress);
  const smartCompileRevision = useTavernCompatStore((s) => s.smartCompileRevision);
  const loadRoutingMatrix = useTavernCompatStore((s) => s.loadRoutingMatrix);
  const saveGlobalBinding = useTavernCompatStore((s) => s.saveGlobalBinding);
  const saveProjectBinding = useTavernCompatStore((s) => s.saveProjectBinding);
  const effectiveScope: 'global' | 'project' = projectPath ? (scope ?? 'project') : 'global';
  const activeBinding = effectiveScope === 'global' ? globalBinding : projectBinding;

  const [preset, setPreset] = useState<TavernPresetAsset | null>(null);
  const [dryRunOpen, setDryRunOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [groupIdx, setGroupIdx] = useState(0);
  const [search, setSearch] = useState('');
  const [filterMode, setFilterMode] = useState<PromptFilterMode>('all');
  const [selectedPromptId, setSelectedPromptId] = useState<string | null>(null);
  const [novelizerPromptId, setNovelizerPromptId] = useState<string | null>(null);
  const [importExtensions, setImportExtensions] = useState<TavernDetectedExtension[] | null>(null);
  const [extensionsDismissed, setExtensionsDismissed] = useState(false);
  const [announcement, setAnnouncement] = useState('');
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [drawerIsNew, setDrawerIsNew] = useState(false);
  const [editingEntry, setEditingEntry] = useState<TavernPresetPromptEntry | null>(null);
  const [drawerDirty, setDrawerDirty] = useState(false);
  const [samplingDirty, setSamplingDirty] = useState(false);
  const [pendingImport, setPendingImport] = useState<PendingPresetImport | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const listScrollRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    onDirtyChange?.(drawerDirty || samplingDirty);
    return () => onDirtyChange?.(false);
  }, [drawerDirty, onDirtyChange, samplingDirty]);

  useEffect(() => {
    setDrawerOpen(false);
    setEditingEntry(null);
    setDrawerDirty(false);
    setSelectedPromptId(null);
    setNovelizerPromptId(null);
    setImportExtensions(null);
    setExtensionsDismissed(false);
    if (!activePresetId) {
      setPreset(null);
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    void tavernQueryPresetDetail(activePresetId).then((detail) => {
      if (cancelled) return;
      setPreset(detail);
      setGroupIdx(detail ? pickDefaultOrderGroupIndex(detail.prompt_order) : 0);
      setLoading(false);
    });
    if (!isSandboxShowcase) {
      void loadRoutingMatrix(effectiveScope === 'global' ? undefined : projectPath, activePresetId);
    }
    return () => {
      cancelled = true;
    };
  }, [activePresetId, effectiveScope, isSandboxShowcase, loadRoutingMatrix, projectPath]);

  const effectiveGroups = useMemo(() => (preset ? buildEffectiveGroups(preset) : []), [preset]);
  const safeGroupIdx = Math.min(groupIdx, Math.max(0, effectiveGroups.length - 1));
  const activeGroup = effectiveGroups[safeGroupIdx] ?? null;
  const baseRows = useMemo<ResolvedPromptRow[]>(
    () => resolveOrderedPromptRows(preset, activeGroup),
    [activeGroup, preset],
  );
  const detachedEntries = useMemo(
    () => resolveDetachedPromptEntries(preset, activeGroup),
    [activeGroup, preset],
  );
  const trackConfig = useMemo(
    () => resolveTavernTrackConfig(activeBinding, track),
    [activeBinding, track],
  );
  const effectiveBinding = useMemo(
    () => resolveTavernBindingForTrack(activeBinding, track),
    [activeBinding, track],
  );
  const overrideScopePath = effectiveScope === 'project' ? projectPath : null;
  const allRows = useMemo(
    () =>
      applyPromptEnabledOverrides(baseRows, overrideScopePath, trackConfig.promptEnabledOverrides),
    [baseRows, overrideScopePath, trackConfig.promptEnabledOverrides],
  );
  const overrideCount = useMemo(
    () =>
      countActivePromptOverrides(baseRows, overrideScopePath, trackConfig.promptEnabledOverrides),
    [baseRows, overrideScopePath, trackConfig.promptEnabledOverrides],
  );

  const smart = useTavernPresetSmartState({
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
  });

  const isFiltered = search.trim().length > 0 || filterMode !== 'all';
  const visibleRows = useMemo(
    () => filterPromptRows(allRows, search, filterMode, smart.annotationById, smart.dryRunById),
    [allRows, filterMode, search, smart.annotationById, smart.dryRunById],
  );
  const selectedRow = useMemo(
    () =>
      selectedPromptId
        ? (allRows.find((r) => r.identifier === selectedPromptId) ?? null)
        : (visibleRows[0] ?? null),
    [allRows, selectedPromptId, visibleRows],
  );

  const actions = useTavernPresetOrderActions({
    scope: effectiveScope,
    projectPath,
    track,
    isSandboxShowcase,
    preset,
    effectiveGroups,
    safeGroupIdx,
    baseRows,
    isFiltered,
    editingEntry,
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
  });

  const samplingPolicy = resolveTavernSamplingOverridePolicy(trackConfig.samplingOverridePolicy);
  const handleSamplingPolicyChange = useCallback(
    async (next: TavernSamplingOverridePolicy) => {
      await persistTavernScopedBindingPatch({
        scope: effectiveScope,
        projectPath,
        isSandboxShowcase,
        track,
        buildTrackPatch: () => ({ samplingOverridePolicy: next }),
        saveGlobalBinding,
        saveProjectBinding,
        setSaving,
        t,
      });
    },
    [
      effectiveScope,
      isSandboxShowcase,
      projectPath,
      saveGlobalBinding,
      saveProjectBinding,
      t,
      track,
    ],
  );

  const handleAnnounce = useCallback(
    (fromIndex: number, toIndex: number) => {
      const moved = allRows[fromIndex];
      if (!moved) return;
      setAnnouncement(
        t('tavernCompat.presets.reorderAnnouncement', {
          name: moved.entry.name || moved.identifier,
          from: fromIndex + 1,
          to: toIndex + 1,
        }),
      );
    },
    [allRows, t],
  );

  const drag = useTavernListDragReorder({
    itemCount: allRows.length,
    disabled: isFiltered || isSandboxShowcase || saving,
    scrollContainerRef: listScrollRef,
    onReorder: actions.handleReorder,
    onAnnounce: handleAnnounce,
  });

  const handleEditEntry = useCallback((entry: TavernPresetPromptEntry) => {
    setEditingEntry(entry);
    setDrawerIsNew(false);
    setDrawerOpen(true);
  }, []);

  const handleFileChange = useCallback(
    (event: ChangeEvent<HTMLInputElement>) => {
      const file = event.target.files?.[0];
      event.target.value = '';
      if (file)
        void file.text().then((rawJson) => actions.finalizePresetImport(rawJson, file.name, false));
    },
    [actions],
  );

  const novelizerPrompt = useMemo(
    () =>
      novelizerPromptId
        ? (preset?.prompts.find((p) => p.identifier === novelizerPromptId) ?? null)
        : null,
    [novelizerPromptId, preset?.prompts],
  );
  const existingIdentifiers = useMemo(
    () => preset?.prompts.map((p) => p.identifier) ?? [],
    [preset],
  );
  const activeExtensions = !extensionsDismissed
    ? (importExtensions ?? preset?.detectedExtensions)
    : undefined;

  return (
    <div className="tavern-tab-pane" data-testid="tavern-preset-order-tab">
      <input
        ref={fileInputRef}
        type="file"
        accept=".json"
        className="tavern-hidden-file-input"
        onChange={handleFileChange}
      />
      <span className="tavern-sr-only" aria-live="polite">
        {announcement}
      </span>

      <TavernPresetToolbar
        hasPreset={Boolean(preset)}
        isSandboxShowcase={isSandboxShowcase}
        effectiveGroups={effectiveGroups}
        safeGroupIdx={safeGroupIdx}
        search={search}
        filterMode={filterMode}
        overrideCount={overrideCount}
        canResetOverrides={Boolean(overrideScopePath) && !isSandboxShowcase}
        onImportClick={() => fileInputRef.current?.click()}
        onExportClick={() => void actions.handleExportPreset()}
        onNewEntryClick={() => {
          setEditingEntry(createBlankCustomPrompt());
          setDrawerIsNew(true);
          setDrawerOpen(true);
        }}
        onDeletePresetClick={() => void actions.handleDeletePreset()}
        onGroupIdxChange={setGroupIdx}
        onSearchChange={setSearch}
        onFilterModeChange={setFilterMode}
        onResetOverridesClick={actions.handleResetPromptOverrides}
      />

      <div className="tavern-workbench-split" data-testid="tavern-workbench-split">
        <div className="tavern-workbench-main tavern-tab-scroll">
          <TavernExtensionInspectionBanner
            extensions={activeExtensions}
            affectedEntryCount={smart.affectedExtEntryCount}
            onDismiss={() => setExtensionsDismissed(true)}
          />

          {loading ? (
            <PanelLoading rows={6} />
          ) : !preset ? (
            <EmptyState
              decorated={false}
              iconName="documentText"
              title={t('tavernCompat.presets.emptyTitle')}
              description={t('tavernCompat.presets.emptyDesc')}
              primaryAction={{
                label: t('tavernCompat.presets.importJson'),
                icon: <FluentIcon name="upload" />,
                disabled: isSandboxShowcase,
                onClick: () => fileInputRef.current?.click(),
              }}
            />
          ) : (
            <>
              <div className="tavern-preset-list-shell">
                {visibleRows.length === 0 ? (
                  <div className="closure-empty-inline">
                    {t('tavernCompat.presets.emptyFiltered')}
                  </div>
                ) : (
                  <div
                    ref={listScrollRef}
                    className="tavern-preset-vlist closure-scroll-y"
                    data-testid="tavern-preset-order-list"
                  >
                    <VirtualList
                      items={visibleRows}
                      getItemKey={(row) => row.identifier}
                      estimateSize={54}
                      threshold={35}
                      overscan={8}
                      scrollElementRef={listScrollRef}
                      enableKeyboardNav
                      renderItem={(row) => (
                        <TavernPresetPromptRow
                          row={row}
                          totalRows={allRows.length}
                          selected={selectedRow?.identifier === row.identifier}
                          isFiltered={isFiltered}
                          isSandboxShowcase={isSandboxShowcase}
                          saving={saving}
                          annotation={smart.annotationById.get(row.identifier)}
                          dryRunEntry={smart.dryRunById.get(row.identifier)}
                          drag={drag}
                          onSelect={setSelectedPromptId}
                          onToggleEnabled={actions.handleToggleEnabled}
                          onEditEntry={handleEditEntry}
                          onDeleteEntry={actions.handleDeleteEntry}
                        />
                      )}
                    />
                  </div>
                )}
              </div>

              {detachedEntries.length > 0 ? (
                <SettingsExpander
                  defaultExpanded={false}
                  icon={<FluentIcon name="attach" />}
                  header={t('tavernCompat.presets.detachedPoolTitle', {
                    count: detachedEntries.length,
                  })}
                  description={t('tavernCompat.presets.detachedPoolDesc')}
                  className="tavern-sampling-section"
                  data-testid="tavern-detached-pool"
                >
                  <div className="tavern-detached-list">
                    {detachedEntries.map((entry) => (
                      <div
                        key={entry.identifier}
                        className="tavern-detached-row"
                        data-testid={`tavern-detached-row-${entry.identifier}`}
                      >
                        <div className="tavern-preset-row__main">
                          <span className="closure-truncate tavern-preset-row__name">
                            {entry.name || entry.identifier}
                          </span>
                          <span className="closure-mono closure-muted">{entry.identifier}</span>
                        </div>
                        <Badge appearance="outline" color="subtle" size="small">
                          {t('tavernCompat.dryRun.statuses.detached')}
                        </Badge>
                        <Button
                          appearance="secondary"
                          size="small"
                          disabled={isSandboxShowcase || saving}
                          data-testid={`tavern-attach-detached-${entry.identifier}`}
                          onClick={() => void actions.handleAttachDetachedPrompt(entry.identifier)}
                        >
                          {t('tavernCompat.presets.attachDetachedBtn')}
                        </Button>
                      </div>
                    ))}
                  </div>
                </SettingsExpander>
              ) : null}

              <TavernMacroVarsSection
                preset={preset}
                projectPath={projectPath}
                track={track}
                isSandboxShowcase={isSandboxShowcase}
              />
              <TavernSamplingParamsSection
                sampling={preset.sampling}
                samplingPolicy={samplingPolicy}
                policyDisabled={isSandboxShowcase || saving}
                disabled={isSandboxShowcase}
                saving={saving}
                onSave={actions.handleSaveSampling}
                onSamplingPolicyChange={handleSamplingPolicyChange}
                onDirtyChange={setSamplingDirty}
              />
            </>
          )}

          <TavernInlineCustomPromptCard
            scope={effectiveScope}
            projectPath={projectPath}
            track={track}
            isSandboxShowcase={isSandboxShowcase}
          />
        </div>

        <TavernSmartAdaptSidebar
          preset={preset}
          activeRows={allRows}
          dryRun={smart.dryRun}
          dryRunLoading={smart.dryRunLoading}
          activeMatrix={activeMatrix}
          annotationById={smart.annotationById}
          decisionModelAvailable={decisionModelAvailable}
          compileProgress={compileProgress}
          isSandboxShowcase={isSandboxShowcase}
          saving={saving}
          selectedRow={selectedRow}
          selectedAnnotation={
            selectedRow ? smart.annotationById.get(selectedRow.identifier) : undefined
          }
          selectedDryRunEntry={
            selectedRow ? smart.dryRunById.get(selectedRow.identifier) : undefined
          }
          onRunSmartCompile={actions.handleRunSmartCompile}
          onCancelSmartCompile={actions.handleCancelSmartCompile}
          onApplyRecommendations={actions.handleApplySmartRecommendations}
          onOpenDryRunDrawer={() => setDryRunOpen(true)}
          onOpenNovelizer={(id) => setNovelizerPromptId(id)}
          onEditEntry={handleEditEntry}
          onToggleSingleEnabled={actions.handleToggleEnabled}
          onJumpToLocalModel={onJumpToLocalModel}
        />
      </div>

      <TavernDryRunPreviewDrawer
        open={dryRunOpen}
        dryRun={smart.dryRun}
        loading={smart.dryRunLoading}
        onRefresh={() => {
          smart.refreshDryRun();
        }}
        onClose={() => setDryRunOpen(false)}
      />
      <TavernPromptEditDrawer
        open={drawerOpen}
        entry={editingEntry}
        isNew={drawerIsNew}
        existingIdentifiers={existingIdentifiers}
        disabled={isSandboxShowcase}
        onSave={actions.handleSaveEntry}
        onClose={() => setDrawerOpen(false)}
        onDirtyChange={setDrawerDirty}
      />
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
        onJumpToLocalModel={onJumpToLocalModel ?? (() => undefined)}
        onApplyOverride={smart.handleApplyPromptOverride}
        onRevertOverride={smart.handleRevertPromptOverride}
        onClose={() => setNovelizerPromptId(null)}
      />
      <TavernOverlapWarningDialog
        open={pendingImport?.step === 'overlap'}
        scriptName={pendingImport?.originalFilename ?? ''}
        assessment={pendingImport?.assessment ?? null}
        onAbandon={() => setPendingImport(null)}
        onProceedAnyway={() =>
          setPendingImport((prev) => (prev ? { ...prev, step: 'disclaimer' } : null))
        }
      />
      <TavernDisclaimerDialog
        open={pendingImport?.step === 'disclaimer'}
        scope="script_import"
        filename={pendingImport?.originalFilename}
        overlapAssessment={pendingImport?.assessment}
        persistReceipt={false}
        onCancel={() => setPendingImport(null)}
        onAccepted={() => {
          const item = pendingImport;
          setPendingImport(null);
          if (item) void actions.finalizePresetImport(item.rawJson, item.originalFilename, true);
        }}
      />
    </div>
  );
}
