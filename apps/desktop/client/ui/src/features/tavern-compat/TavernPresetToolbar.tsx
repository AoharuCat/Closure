import { useMemo } from 'react';
import type { TavernPromptOrderGroup } from '@closure/shared-contracts';
import {
  Badge,
  Button,
  FluentIcon,
  Input,
  Menu,
  MenuDivider,
  MenuItem,
  MenuList,
  MenuPopover,
  MenuTrigger,
} from '../../shared/components/fluent';
import { SegmentedControl } from '../../shared/components/SegmentedControl';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';

export type PromptFilterMode =
  'effective' | 'attention' | 'all' | 'novelize' | 'disable' | 'enabled' | 'marker' | 'isolated';

export type PresetSubViewMode = 'entries' | 'params';

export interface TavernPresetToolbarProps {
  subView: PresetSubViewMode;
  onSubViewChange: (mode: PresetSubViewMode) => void;
  hasPreset: boolean;
  isSandboxShowcase: boolean;
  effectiveGroups: readonly TavernPromptOrderGroup[];
  safeGroupIdx: number;
  search: string;
  filterMode: PromptFilterMode;
  overrideCount: number;
  canResetOverrides: boolean;
  hidePresetManageMenu?: boolean;
  onImportClick: () => void;
  onExportClick: () => void;
  onNewEntryClick: () => void;
  onDeletePresetClick: () => void;
  onGroupIdxChange: (idx: number) => void;
  onSearchChange: (value: string) => void;
  onFilterModeChange: (mode: PromptFilterMode) => void;
  onResetOverridesClick: () => void;
}

export function TavernPresetToolbar({
  subView,
  onSubViewChange,
  hasPreset,
  isSandboxShowcase,
  effectiveGroups,
  safeGroupIdx,
  search,
  filterMode,
  overrideCount,
  canResetOverrides,
  hidePresetManageMenu = false,
  onImportClick,
  onExportClick,
  onNewEntryClick,
  onDeletePresetClick,
  onGroupIdxChange,
  onSearchChange,
  onFilterModeChange,
  onResetOverridesClick,
}: TavernPresetToolbarProps) {
  const locale = useAppStore((s) => s.resolvedLocale ?? 'zh-CN');
  const { t } = useI18n(locale);

  const subViewOptions = useMemo(
    () => [
      {
        value: 'entries' as const,
        label: t('tavernCompat.presets.subViewEntries'),
        testId: 'tavern-subview-entries',
      },
      {
        value: 'params' as const,
        label: t('tavernCompat.presets.subViewParams'),
        testId: 'tavern-subview-params',
      },
    ],
    [t],
  );

  const filterOptions = useMemo(
    () => [
      {
        value: 'effective' as const,
        label: t('tavernCompat.presets.filterEffective'),
        testId: 'tavern-filter-effective',
      },
      {
        value: 'attention' as const,
        label: t('tavernCompat.presets.filterAttention'),
        testId: 'tavern-filter-attention',
      },
      {
        value: 'all' as const,
        label: t('tavernCompat.presets.filterAll'),
        testId: 'tavern-filter-all',
      },
    ],
    [t],
  );

  const segmentedFilterValue: PromptFilterMode =
    filterMode === 'effective' || filterMode === 'attention' || filterMode === 'all'
      ? filterMode
      : 'all';

  return (
    <div className="tavern-toolbar tavern-toolbar--slim">
      <div className="tavern-toolbar__group">
        <SegmentedControl
          variant="compact"
          size="sm"
          aria-label={t('tavernCompat.presets.subViewLabel')}
          options={subViewOptions}
          value={subView}
          onChange={onSubViewChange}
        />
        {subView === 'entries' ? (
          <>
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
              aria-label={t('tavernCompat.presets.filterLabel')}
              options={filterOptions}
              value={segmentedFilterValue}
              onChange={onFilterModeChange}
            />
          </>
        ) : null}
        {hasPreset && overrideCount > 0 ? (
          <div className="closure-row--tight" data-testid="tavern-preset-overrides-summary">
            <Badge
              appearance="tint"
              color="informative"
              size="small"
              className="tavern-badge-neutral"
            >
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
        {subView === 'entries' ? (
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
        ) : null}
        <Button
          appearance={hasPreset ? 'secondary' : 'primary'}
          size="small"
          icon={<FluentIcon name="upload" />}
          disabled={isSandboxShowcase}
          onClick={onImportClick}
          data-testid="tavern-import-preset-btn"
        >
          {t('tavernCompat.presets.importJson')}
        </Button>
        {!hidePresetManageMenu && hasPreset ? (
          <Menu positioning="below-end">
            <MenuTrigger disableButtonEnhancement>
              <Button
                appearance="subtle"
                size="small"
                icon={<FluentIcon name="more" />}
                aria-label={t('tavernCompat.presets.manageMenuLabel')}
                data-testid="tavern-preset-manage-menu-btn"
              />
            </MenuTrigger>
            <MenuPopover>
              <MenuList>
                {effectiveGroups.length > 1
                  ? effectiveGroups.map((grp, idx) => (
                      <MenuItem
                        key={`${grp.character_id}-${idx}`}
                        icon={idx === safeGroupIdx ? <FluentIcon name="check" /> : undefined}
                        onClick={() => onGroupIdxChange(idx)}
                      >
                        {t('tavernCompat.presets.orderGroupItem', {
                          name: String(grp.character_id),
                        })}
                      </MenuItem>
                    ))
                  : null}
                {effectiveGroups.length > 1 ? <MenuDivider /> : null}
                <MenuItem icon={<FluentIcon name="download" />} onClick={onExportClick}>
                  {t('tavernCompat.presets.exportJson')}
                </MenuItem>
                <MenuItem
                  icon={<FluentIcon name="delete" />}
                  disabled={isSandboxShowcase}
                  onClick={onDeletePresetClick}
                >
                  {t('tavernCompat.presets.deletePreset')}
                </MenuItem>
              </MenuList>
            </MenuPopover>
          </Menu>
        ) : null}
      </div>
    </div>
  );
}
