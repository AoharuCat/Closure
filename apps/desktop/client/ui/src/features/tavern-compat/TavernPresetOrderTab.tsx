import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react';
import {
  resolveTavernBindingForTrack,
  resolveTavernTrackConfig,
  type EnhancedPolicyTrack,
  type TavernDetectedExtension,
  type TavernPresetAsset,
  type TavernPresetPromptEntry,
  type TavernPromptOrderGroup,
} from '@closure/shared-contracts';
import { tavernQueryPresetDetail } from '../../shared/api/tavernCompatApi';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { useTavernCompatStore } from '../../shared/store/tavernCompatStore';
import { useTavernListDragReorder } from './useTavernListDragReorder';
import { useTavernPresetSmartState } from './useTavernPresetSmartState';
import { TavernPresetEntriesPane } from './TavernPresetEntriesPane';
import { TavernPresetOrderOverlays } from './TavernPresetOrderOverlays';
import { TavernPresetParamsPane } from './TavernPresetParamsPane';
import { type ResolvedPromptRow } from './TavernPresetPromptRow';
import {
  TavernPresetToolbar,
  type PresetSubViewMode,
  type PromptFilterMode,
} from './TavernPresetToolbar';
import { TavernSmartAdaptSidebar } from './TavernSmartAdaptSidebar';
import { applyPromptEnabledOverrides, countActivePromptOverrides } from './tavernBindingOverrides';
import {
  useTavernPresetOrderActions,
  type PendingPresetImport,
} from './useTavernPresetOrderActions';
import {
  buildEffectiveGroups,
  createBlankCustomPrompt,
  filterPromptRows,
  isPromptNoiseOrHidden,
  pickDefaultOrderGroupIndex,
  resolveDetachedPromptEntries,
  resolveOrderedPromptRows,
} from './tavernPresetOrderHelpers';

export interface TavernPresetMenuBridge {
  hasPreset: boolean;
  groups: readonly TavernPromptOrderGroup[];
  safeGroupIdx: number;
  onGroupIdxChange: (idx: number) => void;
  onExport: () => void;
  onDelete: () => void;
}

export interface TavernPresetOrderTabProps {
  scope?: 'global' | 'project';
  projectPath: string | null;
  track?: EnhancedPolicyTrack;
  isSandboxShowcase: boolean;
  activePresetId: string | null;
  hidePresetManageMenu?: boolean;
  onPresetMenuChange?: (bridge: TavernPresetMenuBridge | null) => void;
  onActivePresetChange: (presetId: string) => Promise<void> | void;
  onJumpToLocalModel?: () => void;
  onDirtyChange?: (dirty: boolean) => void;
}

export function TavernPresetOrderTab({
  scope,
  projectPath,
  track = 'all_ages',
  isSandboxShowcase,
  activePresetId,
  hidePresetManageMenu = false,
  onPresetMenuChange,
  onActivePresetChange,
  onJumpToLocalModel,
  onDirtyChange,
}: TavernPresetOrderTabProps) {
  const locale = useAppStore((s) => s.resolvedLocale ?? 'zh-CN');
  const { t } = useI18n(locale);
  const loadOverview = useTavernCompatStore((s) => s.loadOverview);
  const globalBinding = useTavernCompatStore((s) => s.globalBinding);
  const projectBinding = useTavernCompatStore((s) => s.projectBinding);
  const activeMatrix = useTavernCompatStore((s) => s.activeMatrix);
  const matrixLoading = useTavernCompatStore((s) => s.matrixLoading);
  const evaluatingPromptIds = useTavernCompatStore((s) => s.evaluatingPromptIds);
  const decisionModelAvailable = useTavernCompatStore((s) => s.decisionModelAvailable);
  const compileProgress = useTavernCompatStore((s) =>
    activePresetId ? (s.compileProgressByPresetId[activePresetId] ?? null) : null,
  );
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
  const [subView, setSubView] = useState<PresetSubViewMode>('entries');
  const [search, setSearch] = useState('');
  const [filterMode, setFilterMode] = useState<PromptFilterMode>('effective');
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
  const lastLoadedRevisionRef = useRef(smartCompileRevision);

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

  // Refresh activeMatrix when background smart compilation finishes so the sidebar never stays stale.
  useEffect(() => {
    if (smartCompileRevision === lastLoadedRevisionRef.current) return;
    lastLoadedRevisionRef.current = smartCompileRevision;
    if (!activePresetId || isSandboxShowcase) return;
    void loadRoutingMatrix(effectiveScope === 'global' ? undefined : projectPath, activePresetId);
  }, [
    activePresetId,
    effectiveScope,
    isSandboxShowcase,
    loadRoutingMatrix,
    projectPath,
    smartCompileRevision,
  ]);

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
  const overrideCount = countActivePromptOverrides(
    baseRows,
    overrideScopePath,
    trackConfig.promptEnabledOverrides,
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

  const hiddenNoiseCount = useMemo(() => {
    let count = 0;
    for (const row of allRows) {
      if (
        isPromptNoiseOrHidden(
          row,
          smart.annotationById.get(row.identifier),
          smart.dryRunById.get(row.identifier),
        )
      ) {
        count += 1;
      }
    }
    return count;
  }, [allRows, smart.annotationById, smart.dryRunById]);

  const hasSearchQuery = search.trim().length > 0;
  const visibleRows = useMemo(
    () => filterPromptRows(allRows, search, filterMode, smart.annotationById, smart.dryRunById),
    [allRows, filterMode, search, smart.annotationById, smart.dryRunById],
  );
  const selectedRow = selectedPromptId
    ? (allRows.find((r) => r.identifier === selectedPromptId) ?? null)
    : (visibleRows[0] ?? allRows[0] ?? null);

  const actions = useTavernPresetOrderActions({
    scope: effectiveScope,
    projectPath,
    track,
    isSandboxShowcase,
    preset,
    effectiveGroups,
    safeGroupIdx,
    baseRows,
    visibleRows,
    dragDisabled: hasSearchQuery || isSandboxShowcase || saving,
    editingEntry,
    annotationById: smart.annotationById,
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

  useEffect(() => {
    if (!onPresetMenuChange) return;
    onPresetMenuChange({
      hasPreset: Boolean(preset),
      groups: effectiveGroups,
      safeGroupIdx,
      onGroupIdxChange: setGroupIdx,
      onExport: () => void actions.handleExportPreset(),
      onDelete: () => void actions.handleDeletePreset(),
    });
    return () => onPresetMenuChange(null);
  }, [
    actions.handleDeletePreset,
    actions.handleExportPreset,
    effectiveGroups,
    onPresetMenuChange,
    preset,
    safeGroupIdx,
  ]);

  const handleAnnounce = useCallback(
    (fromVisibleIndex: number, toVisibleIndex: number) => {
      const moved = visibleRows[fromVisibleIndex];
      if (!moved) return;
      setAnnouncement(
        t('tavernCompat.presets.reorderAnnouncement', {
          name: moved.entry.name || moved.identifier,
          from: fromVisibleIndex + 1,
          to: toVisibleIndex + 1,
        }),
      );
    },
    [t, visibleRows],
  );

  const drag = useTavernListDragReorder({
    itemCount: visibleRows.length,
    disabled: hasSearchQuery || isSandboxShowcase || saving,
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

  const handleSelectFilterFromKpi = useCallback((mode: PromptFilterMode) => {
    setSubView('entries');
    setFilterMode(mode);
  }, []);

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
        subView={subView}
        onSubViewChange={setSubView}
        hasPreset={Boolean(preset)}
        isSandboxShowcase={isSandboxShowcase}
        effectiveGroups={effectiveGroups}
        safeGroupIdx={safeGroupIdx}
        search={search}
        filterMode={filterMode}
        overrideCount={overrideCount}
        canResetOverrides={Boolean(overrideScopePath) && !isSandboxShowcase}
        hidePresetManageMenu={hidePresetManageMenu}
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
        {subView === 'params' ? (
          <TavernPresetParamsPane
            scope={effectiveScope}
            projectPath={projectPath}
            track={track}
            isSandboxShowcase={isSandboxShowcase}
            preset={preset}
            activeBinding={activeBinding}
            saving={saving}
            setSaving={setSaving}
            saveGlobalBinding={saveGlobalBinding}
            saveProjectBinding={saveProjectBinding}
            onSaveSampling={actions.handleSaveSampling}
            onDirtyChange={setSamplingDirty}
            t={t}
          />
        ) : (
          <TavernPresetEntriesPane
            loading={loading}
            preset={preset}
            allRows={allRows}
            visibleRows={visibleRows}
            detachedEntries={detachedEntries}
            selectedRowId={selectedRow?.identifier ?? null}
            filterMode={filterMode}
            hiddenNoiseCount={hiddenNoiseCount}
            hasSearchQuery={hasSearchQuery}
            isSandboxShowcase={isSandboxShowcase}
            saving={saving}
            activeExtensions={activeExtensions}
            affectedExtEntryCount={smart.affectedExtEntryCount}
            annotationById={smart.annotationById}
            dryRunById={smart.dryRunById}
            drag={drag}
            listScrollRef={listScrollRef}
            onDismissExtensions={() => setExtensionsDismissed(true)}
            onImportClick={() => fileInputRef.current?.click()}
            onSelectRow={setSelectedPromptId}
            onToggleEnabled={actions.handleToggleEnabled}
            onEditEntry={handleEditEntry}
            onDeleteEntry={actions.handleDeleteEntry}
            onAttachDetached={(id) => void actions.handleAttachDetachedPrompt(id)}
            onFilterModeChange={setFilterMode}
            t={t}
          />
        )}

        <TavernSmartAdaptSidebar
          preset={preset}
          activeRows={allRows}
          dryRun={smart.dryRun}
          dryRunLoading={smart.dryRunLoading}
          activeMatrix={activeMatrix}
          matrixLoading={matrixLoading}
          annotationById={smart.annotationById}
          decisionModelAvailable={decisionModelAvailable}
          evaluatingPromptIds={evaluatingPromptIds}
          compileProgress={compileProgress}
          isSandboxShowcase={isSandboxShowcase}
          saving={saving}
          hideDetailCard={subView === 'params'}
          selectedRow={selectedRow}
          selectedAnnotation={
            selectedRow ? smart.annotationById.get(selectedRow.identifier) : undefined
          }
          selectedDryRunEntry={
            selectedRow ? smart.dryRunById.get(selectedRow.identifier) : undefined
          }
          activeFilterMode={subView === 'params' ? undefined : filterMode}
          onSelectFilterMode={handleSelectFilterFromKpi}
          onRunSmartCompile={actions.handleRunSmartCompile}
          onCancelSmartCompile={actions.handleCancelSmartCompile}
          onApplyRecommendations={actions.handleApplySmartRecommendations}
          onOpenDryRunDrawer={() => setDryRunOpen(true)}
          onOpenNovelizer={(id) => setNovelizerPromptId(id)}
          onEditEntry={handleEditEntry}
          onToggleSingleEnabled={actions.handleToggleEnabled}
          onEvaluateSingleEntry={actions.handleEvaluateSingleEntry}
          onJumpToLocalModel={onJumpToLocalModel}
        />
      </div>

      <TavernPresetOrderOverlays
        preset={preset}
        projectPath={projectPath}
        activePresetId={activePresetId}
        isSandboxShowcase={isSandboxShowcase}
        decisionModelAvailable={decisionModelAvailable}
        styleSovereignty={effectiveBinding.styleSovereignty}
        promptContentOverrides={effectiveBinding.promptContentOverrides}
        smart={smart}
        dryRunOpen={dryRunOpen}
        onCloseDryRun={() => setDryRunOpen(false)}
        drawerOpen={drawerOpen}
        drawerIsNew={drawerIsNew}
        editingEntry={editingEntry}
        onSaveEntry={actions.handleSaveEntry}
        onCloseDrawer={() => setDrawerOpen(false)}
        onDrawerDirtyChange={setDrawerDirty}
        novelizerPromptId={novelizerPromptId}
        onCloseNovelizer={() => setNovelizerPromptId(null)}
        onJumpToLocalModel={onJumpToLocalModel}
        pendingImport={pendingImport}
        onAbandonImport={() => setPendingImport(null)}
        onProceedImport={() =>
          setPendingImport((prev) => (prev ? { ...prev, step: 'disclaimer' } : null))
        }
        onAcceptDisclaimer={(item) =>
          void actions.finalizePresetImport(item.rawJson, item.originalFilename, true)
        }
      />
    </div>
  );
}
