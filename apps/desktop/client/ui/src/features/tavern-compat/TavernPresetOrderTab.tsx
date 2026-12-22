import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react';
import {
  resolveTavernSamplingOverridePolicy,
  resolveTavernTrackConfig,
  type EnhancedPolicyTrack,
  type TavernDetectedExtension,
  type TavernPresetAsset,
  type TavernPresetPromptEntry,
  type TavernSamplingOverridePolicy,
} from '@closure/shared-contracts';
import { tavernQueryPresetDetail } from '../../shared/api/tavernCompatApi';
import { FluentIcon } from '../../shared/components/fluent';
import { VirtualList } from '../../shared/components/VirtualList';
import { PanelLoading } from '../../shared/components/panel/PanelStates';
import { EmptyState } from '../../shared/components/shells';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { useTavernCompatStore } from '../../shared/store/tavernCompatStore';
import { useTavernListDragReorder } from './useTavernListDragReorder';
import { TavernPromptEditDrawer } from './TavernPromptEditDrawer';
import { TavernSamplingParamsSection } from './TavernSamplingParamsSection';
import { TavernOverlapWarningDialog } from './TavernOverlapWarningDialog';
import { TavernDisclaimerDialog } from './TavernDisclaimerDialog';
import { TavernPresetPromptRow, type ResolvedPromptRow } from './TavernPresetPromptRow';
import {
  TavernPresetToolbar,
  type PresetPromptViewMode,
  type PromptFilterMode,
} from './TavernPresetToolbar';
import { TavernExtensionInspectionBanner } from './TavernExtensionInspectionBanner';
import { TavernInlineCustomPromptCard } from './TavernInlineCustomPromptCard';
import { TavernMacroVarsSection } from './TavernMacroVarsSection';
import { TavernPresetGroupedList } from './TavernPresetGroupedList';
import { groupOrderedPromptRows, type PromptModuleGroup } from './tavernPresetGrouping';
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
  resolveOrderedPromptRows,
} from './tavernPresetOrderHelpers';

export interface TavernPresetOrderTabProps {
  scope?: 'global' | 'project';
  projectPath: string | null;
  track?: EnhancedPolicyTrack;
  isSandboxShowcase: boolean;
  activePresetId: string | null;
  onActivePresetChange: (presetId: string) => Promise<void> | void;
  onDirtyChange?: (dirty: boolean) => void;
}

export function TavernPresetOrderTab({
  scope,
  projectPath,
  track = 'all_ages',
  isSandboxShowcase,
  activePresetId,
  onActivePresetChange,
  onDirtyChange,
}: TavernPresetOrderTabProps) {
  const locale = useAppStore((s) => s.resolvedLocale ?? 'zh-CN');
  const { t } = useI18n(locale);
  const loadOverview = useTavernCompatStore((s) => s.loadOverview);
  const globalBinding = useTavernCompatStore((s) => s.globalBinding);
  const projectBinding = useTavernCompatStore((s) => s.projectBinding);
  const saveGlobalBinding = useTavernCompatStore((s) => s.saveGlobalBinding);
  const saveProjectBinding = useTavernCompatStore((s) => s.saveProjectBinding);
  const effectiveScope: 'global' | 'project' = projectPath ? (scope ?? 'project') : 'global';
  const activeBinding = effectiveScope === 'global' ? globalBinding : projectBinding;

  const [preset, setPreset] = useState<TavernPresetAsset | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [groupIdx, setGroupIdx] = useState(0);
  const [search, setSearch] = useState('');
  const [filterMode, setFilterMode] = useState<PromptFilterMode>('all');
  const [viewModeOverride, setViewModeOverride] = useState<PresetPromptViewMode | null>(null);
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
    setViewModeOverride(null);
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
    return () => {
      cancelled = true;
    };
  }, [activePresetId]);

  const effectiveGroups = useMemo(() => (preset ? buildEffectiveGroups(preset) : []), [preset]);
  const safeGroupIdx = Math.min(groupIdx, Math.max(0, effectiveGroups.length - 1));
  const activeGroup = effectiveGroups[safeGroupIdx] ?? null;

  const baseRows = useMemo<ResolvedPromptRow[]>(
    () => resolveOrderedPromptRows(preset, activeGroup),
    [activeGroup, preset],
  );

  const trackConfig = useMemo(
    () => resolveTavernTrackConfig(activeBinding, track),
    [activeBinding, track],
  );
  const overrideScopePath = effectiveScope === 'project' ? projectPath : null;
  const promptEnabledOverrides = trackConfig.promptEnabledOverrides;
  const allRows = useMemo<ResolvedPromptRow[]>(
    () => applyPromptEnabledOverrides(baseRows, overrideScopePath, promptEnabledOverrides),
    [baseRows, overrideScopePath, promptEnabledOverrides],
  );
  const overrideCount = useMemo(
    () => countActivePromptOverrides(baseRows, overrideScopePath, promptEnabledOverrides),
    [baseRows, overrideScopePath, promptEnabledOverrides],
  );

  const defaultViewMode: PresetPromptViewMode = allRows.length >= 20 ? 'grouped' : 'flat';
  const viewMode = viewModeOverride ?? defaultViewMode;
  const isFiltered = search.trim().length > 0 || filterMode !== 'all';
  const visibleRows = useMemo(
    () => filterPromptRows(allRows, search, filterMode),
    [allRows, filterMode, search],
  );
  const groupedAllRows = useMemo(
    () => groupOrderedPromptRows(allRows, t('tavernCompat.presets.defaultGroupTitle')),
    [allRows, t],
  );
  const groupedVisibleRows = useMemo(() => {
    if (!isFiltered) return groupedAllRows;
    const visibleIdSet = new Set(visibleRows.map((r) => r.identifier));
    return groupedAllRows
      .map((g) => {
        const matchedRows = g.rows.filter((r) => visibleIdSet.has(r.identifier));
        const headerMatches = Boolean(g.headerRow && visibleIdSet.has(g.headerRow.identifier));
        if (matchedRows.length === 0 && !headerMatches) return null;
        return { ...g, rows: matchedRows };
      })
      .filter((g): g is PromptModuleGroup => Boolean(g));
  }, [groupedAllRows, isFiltered, visibleRows]);

  const {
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
  } = useTavernPresetOrderActions({
    projectPath,
    track,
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
    onReorder: handleReorder,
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
      if (!file) return;
      void file.text().then((rawJson) => finalizePresetImport(rawJson, file.name, false));
    },
    [finalizePresetImport],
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
        viewMode={viewMode}
        overrideCount={overrideCount}
        canResetOverrides={Boolean(overrideScopePath) && !isSandboxShowcase}
        onImportClick={() => fileInputRef.current?.click()}
        onExportClick={() => void handleExportPreset()}
        onNewEntryClick={() => {
          setEditingEntry(createBlankCustomPrompt());
          setDrawerIsNew(true);
          setDrawerOpen(true);
        }}
        onDeletePresetClick={() => void handleDeletePreset()}
        onGroupIdxChange={setGroupIdx}
        onSearchChange={setSearch}
        onFilterModeChange={setFilterMode}
        onViewModeChange={setViewModeOverride}
        onResetOverridesClick={handleResetPromptOverrides}
      />

      <div className="tavern-tab-scroll">
        <TavernExtensionInspectionBanner
          extensions={activeExtensions}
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
              ) : viewMode === 'grouped' ? (
                <TavernPresetGroupedList
                  groups={groupedVisibleRows}
                  allGroups={groupedAllRows}
                  totalRows={allRows.length}
                  isFiltered={isFiltered}
                  isSandboxShowcase={isSandboxShowcase}
                  saving={saving}
                  drag={drag}
                  onToggleEnabled={handleToggleEnabled}
                  onToggleGroupEnabled={handleToggleGroupEnabled}
                  onEditEntry={handleEditEntry}
                  onDeleteEntry={handleDeleteEntry}
                />
              ) : (
                <div ref={listScrollRef} className="tavern-preset-vlist closure-scroll-y">
                  <VirtualList
                    items={visibleRows}
                    getItemKey={(row) => row.identifier}
                    estimateSize={48}
                    threshold={35}
                    overscan={8}
                    scrollElementRef={listScrollRef}
                    enableKeyboardNav
                    renderItem={(row) => (
                      <TavernPresetPromptRow
                        row={row}
                        totalRows={allRows.length}
                        isFiltered={isFiltered}
                        isSandboxShowcase={isSandboxShowcase}
                        saving={saving}
                        drag={drag}
                        onToggleEnabled={handleToggleEnabled}
                        onEditEntry={handleEditEntry}
                        onDeleteEntry={handleDeleteEntry}
                      />
                    )}
                  />
                </div>
              )}
            </div>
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
              onSave={handleSaveSampling}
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

      <TavernPromptEditDrawer
        open={drawerOpen}
        entry={editingEntry}
        isNew={drawerIsNew}
        existingIdentifiers={existingIdentifiers}
        disabled={isSandboxShowcase}
        onSave={handleSaveEntry}
        onClose={() => setDrawerOpen(false)}
        onDirtyChange={setDrawerDirty}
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
          if (item) void finalizePresetImport(item.rawJson, item.originalFilename, true);
        }}
      />
    </div>
  );
}
