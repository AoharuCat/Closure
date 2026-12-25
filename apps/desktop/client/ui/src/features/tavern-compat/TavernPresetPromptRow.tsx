import type {
  TavernDryRunEntry,
  TavernPresetPromptEntry,
  TavernPromptFunctionalCategory,
  TavernPromptSmartAnnotation,
} from '@closure/shared-contracts';
import {
  Badge,
  Button,
  FluentIcon,
  Menu,
  MenuDivider,
  MenuItem,
  MenuList,
  MenuPopover,
  MenuTrigger,
  Switch,
  Tooltip,
} from '../../shared/components/fluent';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { getTavernFunctionalCategoryLabel } from './tavernCompatI18n';
import type { useTavernListDragReorder } from './useTavernListDragReorder';

export interface ResolvedPromptRow {
  identifier: string;
  enabled: boolean;
  orderIndex: number;
  entry: TavernPresetPromptEntry;
}

export interface TavernPresetPromptRowProps {
  row: ResolvedPromptRow;
  totalRows: number;
  selected?: boolean;
  isFiltered: boolean;
  isSandboxShowcase: boolean;
  saving: boolean;
  annotation?: TavernPromptSmartAnnotation;
  dryRunEntry?: TavernDryRunEntry;
  drag: ReturnType<typeof useTavernListDragReorder>;
  onSelect?: (identifier: string) => void;
  onToggleEnabled: (identifier: string, checked: boolean) => void;
  onEditEntry: (entry: TavernPresetPromptEntry) => void;
  onDeleteEntry: (row: ResolvedPromptRow) => Promise<void> | void;
}

export function formatTokenCount(tokens: number | undefined): string {
  if (!tokens || tokens <= 0) return '—';
  return tokens >= 1000 ? `${(tokens / 1000).toFixed(1)}K tok` : `${tokens} tok`;
}

function smartBadgeColor(
  cat: TavernPromptFunctionalCategory,
): 'brand' | 'success' | 'warning' | 'danger' | 'informative' | 'subtle' {
  switch (cat) {
    case 'jailbreak_collab':
      return 'brand';
    case 'prose_style':
    case 'craft_plot':
      return 'success';
    case 'pov_perspective':
    case 'output_widget':
    case 'rp_only':
      return 'warning';
    case 'broken_extension':
      return 'danger';
    case 'st_marker':
    case 'length_pacing':
      return 'informative';
    default:
      return 'subtle';
  }
}

export function TavernPresetPromptRow({
  row,
  totalRows,
  selected = false,
  isFiltered,
  isSandboxShowcase,
  saving,
  annotation,
  dryRunEntry,
  drag,
  onSelect,
  onToggleEnabled,
  onEditEntry,
  onDeleteEntry,
}: TavernPresetPromptRowProps) {
  const locale = useAppStore((s) => s.resolvedLocale ?? 'zh-CN');
  const { t } = useI18n(locale);

  const isMarker = Boolean(row.entry.marker);
  const role = row.entry.role ?? 'system';
  const badgeColor = isMarker
    ? 'subtle'
    : role === 'user'
      ? 'brand'
      : role === 'assistant'
        ? 'success'
        : 'informative';
  const badgeText = isMarker
    ? t('tavernCompat.presets.markerBadge')
    : role === 'user'
      ? t('tavernCompat.presets.roleUser')
      : role === 'assistant'
        ? t('tavernCompat.presets.roleAssistant')
        : t('tavernCompat.presets.roleSystem');
  const posLabel =
    row.entry.injection_position === 1
      ? t('tavernCompat.presets.posInChat', {
          depth: row.entry.injection_depth ?? 4,
          order: row.entry.injection_order ?? 100,
        })
      : t('tavernCompat.presets.posRelative');
  const entryTitle = row.entry.name || row.identifier;
  const isPrunedShell = dryRunEntry?.status === 'pruned_xml_shell';
  const tokenLabel = formatTokenCount(dryRunEntry ? dryRunEntry.realTokens : undefined);
  const markerMappedLabel =
    isMarker && dryRunEntry?.mappedSourceLabel
      ? dryRunEntry.status === 'active'
        ? t('tavernCompat.smartAdapt.markerMappedBadge', {
            source: dryRunEntry.mappedSourceLabel,
          })
        : t('tavernCompat.smartAdapt.markerEmptyBadge')
      : null;

  return (
    <div
      className="tavern-preset-row tavern-reorder-item"
      tabIndex={0}
      data-selected={selected ? 'true' : undefined}
      data-disabled-entry={row.enabled ? undefined : 'true'}
      data-testid={`tavern-preset-row-${row.identifier}`}
      {...drag.getRowProps(row.orderIndex)}
      onClick={() => onSelect?.(row.identifier)}
      onFocus={() => onSelect?.(row.identifier)}
    >
      <Tooltip
        label={
          isFiltered
            ? t('tavernCompat.presets.dragDisabledSearchHint')
            : t('tavernCompat.presets.dragHandleTooltip')
        }
      >
        <span
          className="tavern-drag-handle"
          data-testid={`tavern-drag-handle-${row.identifier}`}
          {...drag.getHandleProps(row.orderIndex)}
          onClick={(e) => e.stopPropagation()}
        >
          <FluentIcon name="grid" />
        </span>
      </Tooltip>
      <span className="closure-mono tavern-preset-row__index">
        #{String(row.orderIndex + 1).padStart(2, '0')}
      </span>
      <Badge appearance="tint" color={badgeColor} size="small">
        {badgeText}
      </Badge>
      <div className="tavern-preset-row__main">
        <div className="tavern-preset-row__title-line">
          <span className="closure-truncate tavern-preset-row__name">{entryTitle}</span>
          {row.entry.injection_position === 1 ? (
            <span className="closure-chip tavern-preset-row__pos">{posLabel}</span>
          ) : null}
        </div>
        <div className="tavern-preset-row__badges">
          {isPrunedShell ? (
            <Badge
              appearance="tint"
              color="subtle"
              size="small"
              data-testid={`tavern-smart-badge-${row.identifier}-pruned`}
            >
              {t('tavernCompat.smartAdapt.prunedXmlBadge')}
            </Badge>
          ) : markerMappedLabel ? (
            <Badge
              appearance="tint"
              color={dryRunEntry?.status === 'active' ? 'informative' : 'subtle'}
              size="small"
              data-testid={`tavern-smart-badge-${row.identifier}-marker`}
            >
              {markerMappedLabel}
            </Badge>
          ) : annotation ? (
            <Badge
              appearance="tint"
              color={smartBadgeColor(annotation.functionalCategory)}
              size="small"
              data-testid={`tavern-smart-badge-${row.identifier}`}
            >
              {getTavernFunctionalCategoryLabel(t, annotation.functionalCategory)}
            </Badge>
          ) : null}
          {annotation?.effectiveness === 'needs_novelize' ? (
            <Badge appearance="outline" color="warning" size="small">
              {t('tavernCompat.smartAdapt.needsNovelizeBadge')}
            </Badge>
          ) : null}
        </div>
      </div>
      <span
        className="closure-mono tavern-preset-row__chars"
        data-testid={`tavern-preset-tokens-${row.identifier}`}
        title={t('tavernCompat.smartAdapt.realTokensTooltip')}
      >
        {tokenLabel}
      </span>
      <span onClick={(e) => e.stopPropagation()}>
        <Switch
          checked={row.enabled}
          disabled={isSandboxShowcase || saving}
          aria-label={entryTitle}
          onChange={(_, data) => onToggleEnabled(row.identifier, data.checked)}
        />
      </span>
      <div className="tavern-preset-row__actions" onClick={(e) => e.stopPropagation()}>
        <Tooltip label={t('tavernCompat.presets.actionEdit')}>
          <Button
            appearance="subtle"
            size="small"
            icon={<FluentIcon name="edit" />}
            aria-label={t('tavernCompat.presets.actionEdit')}
            data-testid={`tavern-edit-prompt-${row.identifier}`}
            onClick={() => onEditEntry(row.entry)}
          />
        </Tooltip>
        <Menu positioning="below-end">
          <MenuTrigger disableButtonEnhancement>
            <Button
              appearance="subtle"
              size="small"
              icon={<FluentIcon name="more" />}
              aria-label={`${entryTitle} · ${t('tavernCompat.presets.orderGroupLabel')}`}
            />
          </MenuTrigger>
          <MenuPopover>
            <MenuList>
              <MenuItem
                disabled={isFiltered || isSandboxShowcase || row.orderIndex <= 0}
                onClick={() => drag.moveItem(row.orderIndex, row.orderIndex - 1)}
              >
                {t('tavernCompat.presets.actionMoveUp')}
              </MenuItem>
              <MenuItem
                disabled={isFiltered || isSandboxShowcase || row.orderIndex >= totalRows - 1}
                onClick={() => drag.moveItem(row.orderIndex, row.orderIndex + 1)}
              >
                {t('tavernCompat.presets.actionMoveDown')}
              </MenuItem>
              <MenuItem
                disabled={isFiltered || isSandboxShowcase || row.orderIndex <= 0}
                onClick={() => drag.moveItem(row.orderIndex, 0)}
              >
                {t('tavernCompat.presets.actionMoveTop')}
              </MenuItem>
              <MenuItem
                disabled={isFiltered || isSandboxShowcase || row.orderIndex >= totalRows - 1}
                onClick={() => drag.moveItem(row.orderIndex, totalRows - 1)}
              >
                {t('tavernCompat.presets.actionMoveBottom')}
              </MenuItem>
              <MenuDivider />
              <MenuItem icon={<FluentIcon name="edit" />} onClick={() => onEditEntry(row.entry)}>
                {t('tavernCompat.presets.actionEdit')}
              </MenuItem>
              <MenuItem
                icon={<FluentIcon name="delete" />}
                disabled={isSandboxShowcase}
                onClick={() => void onDeleteEntry(row)}
              >
                {t('tavernCompat.presets.actionDelete')}
              </MenuItem>
            </MenuList>
          </MenuPopover>
        </Menu>
      </div>
    </div>
  );
}
