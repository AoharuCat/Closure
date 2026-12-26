import type { RefObject } from 'react';
import type {
  TavernDetectedExtension,
  TavernDryRunEntry,
  TavernPresetAsset,
  TavernPresetPromptEntry,
  TavernPromptSmartAnnotation,
} from '@closure/shared-contracts';
import { Button, FluentIcon } from '../../shared/components/fluent';
import { PanelLoading } from '../../shared/components/panel/PanelStates';
import { EmptyState } from '../../shared/components/shells';
import { VirtualList } from '../../shared/components/VirtualList';
import type { TranslateVars } from '../../shared/i18n/useI18n';
import { TavernDetachedPoolSection } from './TavernDetachedPoolSection';
import { TavernExtensionInspectionBanner } from './TavernExtensionInspectionBanner';
import { TavernPresetPromptRow, type ResolvedPromptRow } from './TavernPresetPromptRow';
import type { PromptFilterMode } from './TavernPresetToolbar';
import type { useTavernListDragReorder } from './useTavernListDragReorder';

export interface TavernPresetEntriesPaneProps {
  loading: boolean;
  preset: TavernPresetAsset | null;
  allRows: readonly ResolvedPromptRow[];
  visibleRows: readonly ResolvedPromptRow[];
  detachedEntries: TavernPresetPromptEntry[];
  selectedRowId: string | null;
  filterMode: PromptFilterMode;
  hiddenNoiseCount: number;
  hasSearchQuery: boolean;
  isSandboxShowcase: boolean;
  saving: boolean;
  activeExtensions?: readonly TavernDetectedExtension[];
  affectedExtEntryCount: number;
  annotationById: ReadonlyMap<string, TavernPromptSmartAnnotation>;
  dryRunById: ReadonlyMap<string, TavernDryRunEntry>;
  drag: ReturnType<typeof useTavernListDragReorder>;
  listScrollRef: RefObject<HTMLDivElement | null>;
  onDismissExtensions: () => void;
  onImportClick: () => void;
  onSelectRow: (id: string) => void;
  onToggleEnabled: (id: string, checked: boolean) => void;
  onEditEntry: (entry: TavernPresetPromptEntry) => void;
  onDeleteEntry: (row: ResolvedPromptRow) => Promise<void> | void;
  onAttachDetached: (id: string) => void;
  onFilterModeChange: (mode: PromptFilterMode) => void;
  t: (key: string, vars?: TranslateVars) => string;
}

/** Full-height virtualized entries list with quiet noise-collapse footer and on-demand detached pool. */
export function TavernPresetEntriesPane({
  loading,
  preset,
  allRows,
  visibleRows,
  detachedEntries,
  selectedRowId,
  filterMode,
  hiddenNoiseCount,
  hasSearchQuery,
  isSandboxShowcase,
  saving,
  activeExtensions,
  affectedExtEntryCount,
  annotationById,
  dryRunById,
  drag,
  listScrollRef,
  onDismissExtensions,
  onImportClick,
  onSelectRow,
  onToggleEnabled,
  onEditEntry,
  onDeleteEntry,
  onAttachDetached,
  onFilterModeChange,
  t,
}: TavernPresetEntriesPaneProps) {
  return (
    <div className="tavern-workbench-main tavern-workbench-main--list">
      <TavernExtensionInspectionBanner
        extensions={activeExtensions}
        affectedEntryCount={affectedExtEntryCount}
        onDismiss={onDismissExtensions}
      />

      {loading ? (
        <PanelLoading rows={8} />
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
            onClick: onImportClick,
          }}
        />
      ) : (
        <div className="tavern-preset-list-shell">
          {visibleRows.length === 0 ? (
            <div className="closure-empty-inline">{t('tavernCompat.presets.emptyFiltered')}</div>
          ) : (
            <div
              ref={listScrollRef}
              className="tavern-preset-vlist closure-scroll-y"
              data-testid="tavern-preset-order-list"
            >
              <VirtualList
                items={visibleRows}
                getItemKey={(row) => row.identifier}
                estimateSize={42}
                threshold={35}
                overscan={10}
                scrollElementRef={listScrollRef}
                enableKeyboardNav
                renderItem={(row, index) => (
                  <TavernPresetPromptRow
                    row={row}
                    visibleIndex={index}
                    visibleCount={visibleRows.length}
                    totalRows={allRows.length}
                    selected={selectedRowId === row.identifier}
                    isFiltered={hasSearchQuery}
                    isSandboxShowcase={isSandboxShowcase}
                    saving={saving}
                    annotation={annotationById.get(row.identifier)}
                    dryRunEntry={dryRunById.get(row.identifier)}
                    drag={drag}
                    onSelect={onSelectRow}
                    onToggleEnabled={onToggleEnabled}
                    onEditEntry={onEditEntry}
                    onDeleteEntry={onDeleteEntry}
                  />
                )}
              />
              {filterMode === 'all' && detachedEntries.length > 0 ? (
                <div className="tavern-preset-detached-footer">
                  <TavernDetachedPoolSection
                    entries={detachedEntries}
                    disabled={isSandboxShowcase || saving}
                    onAttach={onAttachDetached}
                    t={t}
                  />
                </div>
              ) : null}
            </div>
          )}
          {filterMode === 'effective' && (hiddenNoiseCount > 0 || detachedEntries.length > 0) ? (
            <div className="tavern-hidden-noise-bar" data-testid="tavern-hidden-noise-bar">
              <span className="closure-muted">
                {t('tavernCompat.presets.hiddenNoiseSummary', { count: hiddenNoiseCount })}
              </span>
              <Button
                appearance="subtle"
                size="small"
                onClick={() => onFilterModeChange('all')}
                data-testid="tavern-expand-all-noise-btn"
              >
                {t('tavernCompat.presets.expandAllNoiseBtn')}
              </Button>
            </div>
          ) : filterMode === 'all' && hiddenNoiseCount > 0 ? (
            <div className="tavern-hidden-noise-bar" data-testid="tavern-collapse-noise-bar">
              <span className="closure-muted">
                {t('tavernCompat.presets.showingAllSummary', { count: allRows.length })}
              </span>
              <Button
                appearance="subtle"
                size="small"
                onClick={() => onFilterModeChange('effective')}
                data-testid="tavern-return-effective-btn"
              >
                {t('tavernCompat.presets.returnEffectiveBtn')}
              </Button>
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}
