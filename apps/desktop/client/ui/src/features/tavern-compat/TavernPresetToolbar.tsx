import { useMemo } from 'react';
import type { TavernPromptOrderGroup } from '@closure/shared-contracts';
import {
  Badge,
  Button,
  DangerButton,
  FluentIcon,
  Input,
  Select,
} from '../../shared/components/fluent';
import { SegmentedControl } from '../../shared/components/SegmentedControl';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';

export type PromptFilterMode = 'all' | 'enabled' | 'marker' | 'in_chat';
export type PresetPromptViewMode = 'grouped' | 'flat';

export interface TavernPresetToolbarProps {
  hasPreset: boolean;
  isSandboxShowcase: boolean;
  effectiveGroups: readonly TavernPromptOrderGroup[];
  safeGroupIdx: number;
  search: string;
  filterMode: PromptFilterMode;
  viewMode: PresetPromptViewMode;
  overrideCount: number;
  canResetOverrides: boolean;
  onImportClick: () => void;
  onExportClick: () => void;
  onNewEntryClick: () => void;
  onDeletePresetClick: () => void;
  onGroupIdxChange: (idx: number) => void;
  onSearchChange: (value: string) => void;
  onFilterModeChange: (mode: PromptFilterMode) => void;
  onViewModeChange: (mode: PresetPromptViewMode) => void;
  onResetOverridesClick: () => void;
}

export function TavernPresetToolbar({
  hasPreset,
  isSandboxShowcase,
  effectiveGroups,
  safeGroupIdx,
  search,
  filterMode,
  viewMode,
  overrideCount,
  canResetOverrides,
  onImportClick,
  onExportClick,
  onNewEntryClick,
  onDeletePresetClick,
  onGroupIdxChange,
  onSearchChange,
  onFilterModeChange,
  onViewModeChange,
  onResetOverridesClick,
}: TavernPresetToolbarProps) {
  const locale = useAppStore((s) => s.resolvedLocale ?? 'zh-CN');
  const { t } = useI18n(locale);

  const filterOptions = useMemo(
    () => [
      { value: 'all' as const, label: t('tavernCompat.presets.filterAll') },
      { value: 'enabled' as const, label: t('tavernCompat.presets.filterEnabled') },
      { value: 'marker' as const, label: t('tavernCompat.presets.filterMarker') },
      { value: 'in_chat' as const, label: t('tavernCompat.presets.filterInChat') },
    ],
    [t],
  );

  const viewOptions = useMemo(
    () => [
      {
        value: 'grouped' as const,
        label: t('tavernCompat.presets.viewGrouped'),
        testId: 'tavern-preset-view-grouped',
      },
      {
        value: 'flat' as const,
        label: t('tavernCompat.presets.viewFlat'),
        testId: 'tavern-preset-view-flat',
      },
    ],
    [t],
  );

  return (
    <div className="tavern-toolbar">
      <div className="tavern-toolbar__group">
        <Button
          appearance="primary"
          size="small"
          icon={<FluentIcon name="upload" />}
          disabled={isSandboxShowcase}
          onClick={onImportClick}
          data-testid="tavern-import-preset-btn"
        >
          {t('tavernCompat.presets.importJson')}
        </Button>
        <Button
          appearance="secondary"
          size="small"
          icon={<FluentIcon name="download" />}
          disabled={!hasPreset}
          onClick={onExportClick}
        >
          {t('tavernCompat.presets.exportJson')}
        </Button>
        <Button
          appearance="subtle"
          size="small"
          icon={<FluentIcon name="add" />}
          disabled={!hasPreset || isSandboxShowcase}
          data-testid="tavern-new-prompt-btn"
          onClick={onNewEntryClick}
        >
          {t('tavernCompat.presets.newEntry')}
        </Button>
        {hasPreset ? (
          <DangerButton
            appearance="subtle"
            size="small"
            icon={<FluentIcon name="delete" />}
            disabled={isSandboxShowcase}
            onClick={onDeletePresetClick}
          >
            {t('tavernCompat.presets.deletePreset')}
          </DangerButton>
        ) : null}
        {hasPreset && overrideCount > 0 ? (
          <div className="closure-row--tight" data-testid="tavern-preset-overrides-summary">
            <Badge appearance="tint" color="brand" size="small">
              {t('tavernCompat.presets.overridesCount', { count: overrideCount })}
            </Badge>
            {canResetOverrides ? (
              <Button
                appearance="subtle"
                size="small"
                disabled={isSandboxShowcase}
                data-testid="tavern-preset-reset-overrides-btn"
                onClick={onResetOverridesClick}
              >
                {t('tavernCompat.presets.resetOverridesBtn')}
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>
      <div className="tavern-toolbar__group">
        {hasPreset ? (
          <SegmentedControl
            variant="compact"
            size="sm"
            aria-label={t('tavernCompat.presets.viewModeAria')}
            options={viewOptions}
            value={viewMode}
            onChange={onViewModeChange}
          />
        ) : null}
        {effectiveGroups.length > 1 ? (
          <Select
            size="small"
            aria-label={t('tavernCompat.presets.orderGroupLabel')}
            value={String(safeGroupIdx)}
            onChange={(_, data) => onGroupIdxChange(Number(data.value))}
          >
            {effectiveGroups.map((grp, idx) => (
              <option key={`${grp.character_id}-${idx}`} value={String(idx)}>
                {t('tavernCompat.presets.orderGroupItem', { name: String(grp.character_id) })}
              </option>
            ))}
          </Select>
        ) : null}
        <Input
          size="small"
          className="tavern-search-input"
          contentBefore={<FluentIcon name="search" />}
          placeholder={t('tavernCompat.presets.searchPlaceholder')}
          value={search}
          onChange={(_, data) => onSearchChange(data.value)}
          data-testid="tavern-preset-search-input"
        />
        <SegmentedControl
          variant="compact"
          size="sm"
          options={filterOptions}
          value={filterMode}
          onChange={onFilterModeChange}
        />
      </div>
    </div>
  );
}
