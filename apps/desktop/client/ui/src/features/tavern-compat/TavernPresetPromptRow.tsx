import type {
  TavernDryRunEntry,
  TavernPresetPromptEntry,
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
import {
  getTavernFunctionalBadgeColor,
  getTavernFunctionalCategoryLabel,
} from './tavernCompatI18n';
import type { useTavernListDragReorder } from './useTavernListDragReorder';

export interface ResolvedPromptRow {
  identifier: string;
  enabled: boolean;
  orderIndex: number;
  entry: TavernPresetPromptEntry;
}

export interface TavernPresetPromptRowProps {
  row: ResolvedPromptRow;
  visibleIndex?: number;
  visibleCount?: number;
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

export function formatTokenCount(tokens: number | undefined, prefix = ''): string {
  if (!tokens || tokens <= 0) return '—';
  const formatted = tokens >= 1000 ? `${(tokens / 1000).toFixed(1)}K tok` : `${tokens} tok`;
  return prefix ? `${prefix}${formatted}` : formatted;
}

export function TavernPresetPromptRow({
  row,
  visibleIndex,
  visibleCount,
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

  const dragIdx = visibleIndex ?? row.orderIndex;
  const moveMax = visibleCount ?? totalRows;
  const isMarker = Boolean(row.entry.marker);
  const role = row.entry.role ?? 'system';
  // Keep default system role quiet; show light badge only for user, assistant, or markers.
  const showRoleBadge = isMarker || role === 'user' || role === 'assistant';
  const badgeColor = isMarker ? 'informative' : role === 'user' ? 'brand' : 'success';
  const badgeText = isMarker
    ? t('tavernCompat.presets.markerBadge')
    : role === 'user'
      ? t('tavernCompat.presets.roleUser')
      : t('tavernCompat.presets.roleAssistant');
  const posLabel =
    row.entry.injection_position === 1
      ? t('tavernCompat.presets.posInChat', {
          depth: row.entry.injection_depth ?? 4,
          order: row.entry.injection_order ?? 100,
        })
      : t('tavernCompat.presets.posRelative');
  const entryTitle = row.entry.name || row.identifier;
  const isPrunedShell = dryRunEntry?.status === 'pruned_xml_shell';
  const realTokens = dryRunEntry?.realTokens ?? 0;
  const estimatedTokens = dryRunEntry?.estimatedTokens ?? 0;
  const isEstimated = realTokens <= 0 && estimatedTokens > 0;
  const tokenLabel =
    realTokens > 0
      ? formatTokenCount(realTokens)
      : isEstimated
        ? formatTokenCount(estimatedTokens, '~')
        : '—';
  const markerMappedLabel =
    isMarker && dryRunEntry?.mappedSourceLabel
      ? dryRunEntry.status === 'active'
        ? t('tavernCompat.smartAdapt.markerMappedBadge', {
            source: dryRunEntry.mappedSourceLabel,
          })
        : t('tavernCompat.smartAdapt.markerEmptyBadge')
      : null;
  const isPending = annotation?.effectiveness === 'pending_analysis';
  const isStSystemSlot = annotation?.functionalCategory === 'st_system_slot';
  // Quiet 3A row rules: pending_analysis shows NO colored pills; disabled entries NEVER show
  // warning/alarm pills (only a quiet neutral badge when already evaluated by decision_model).
  const showCategoryBadge = Boolean(
    annotation &&
      !isPending &&
      (isStSystemSlot ||
        (row.enabled
          ? annotation.functionalCategory !== 'general_instruction'
          : annotation.source === 'decision_model' &&
            annotation.functionalCategory !== 'general_instruction')),
  );
  const categoryColor =
    !row.enabled || isStSystemSlot
      ? 'subtle'
      : getTavernFunctionalBadgeColor(annotation?.functionalCategory ?? 'general_instruction');
  const categoryIsNeutral = categoryColor === 'subtle' || !row.enabled || isStSystemSlot;
  const showNeedsNovelize =
    row.enabled &&
    !isPending &&
    annotation?.effectiveness === 'needs_novelize' &&
    annotation.functionalCategory !== 'rp_only';
  const showPrimaryBadge = isPrunedShell || Boolean(markerMappedLabel) || showCategoryBadge;
  const inlineSlotsUsed = (showRoleBadge ? 1 : 0) + (row.entry.injection_position === 1 ? 1 : 0);
  const canShowPrimaryBadge = showPrimaryBadge && inlineSlotsUsed < 2;
  const canShowNovelizeBadge =
    showNeedsNovelize && inlineSlotsUsed + (canShowPrimaryBadge ? 1 : 0) < 2;

  return (
    <div
      className="tavern-preset-row tavern-reorder-item"
      tabIndex={0}
      data-selected={selected ? 'true' : undefined}
      data-disabled-entry={row.enabled ? undefined : 'true'}
      data-testid={`tavern-preset-row-${row.identifier}`}
      {...drag.getRowProps(dragIdx)}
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
          {...drag.getHandleProps(dragIdx)}
          onClick={(e) => e.stopPropagation()}
        >
          <FluentIcon name="grid" />
        </span>
      </Tooltip>
      <span className="closure-mono tavern-preset-row__index">
        #{String(row.orderIndex + 1).padStart(2, '0')}
      </span>
      <div className="tavern-preset-row__main">
        <div className="tavern-preset-row__title-line">
          <span className="closure-truncate tavern-preset-row__name">{entryTitle}</span>
          {showRoleBadge ? (
            <Badge
              appearance="tint"
              color={badgeColor}
              size="small"
              className={`tavern-row-inline-badge${isMarker ? ' tavern-badge-neutral' : ''}`}
            >
              {badgeText}
            </Badge>
          ) : null}
          {row.entry.injection_position === 1 ? (
            <span
              className="closure-chip tavern-preset-row__pos tavern-row-inline-badge"
              title={`D${row.entry.injection_depth ?? 4} · O${row.entry.injection_order ?? 100}`}
            >
              {posLabel}
            </span>
          ) : null}
          {canShowPrimaryBadge ? (
            isPrunedShell ? (
              <Badge
                appearance="tint"
                color="informative"
                size="small"
                className="tavern-badge-neutral tavern-row-inline-badge"
                data-testid={`tavern-smart-badge-${row.identifier}-pruned`}
              >
                {t('tavernCompat.smartAdapt.prunedXmlBadge')}
              </Badge>
            ) : markerMappedLabel ? (
              <Badge
                appearance="tint"
                color="informative"
                size="small"
                className={`tavern-row-inline-badge${dryRunEntry?.status === 'active' ? '' : ' tavern-badge-neutral'}`}
                data-testid={`tavern-smart-badge-${row.identifier}-marker`}
              >
                {markerMappedLabel}
              </Badge>
            ) : showCategoryBadge && annotation ? (
              <Badge
                appearance="tint"
                color={categoryColor}
                size="small"
                className={`tavern-row-inline-badge${categoryIsNeutral ? ' tavern-badge-neutral' : ''}`}
                data-testid={`tavern-smart-badge-${row.identifier}`}
              >
                {getTavernFunctionalCategoryLabel(t, annotation.functionalCategory)}
              </Badge>
            ) : null
          ) : null}
          {canShowNovelizeBadge ? (
            <Badge
              appearance="tint"
              color="warning"
              size="small"
              className="tavern-row-inline-badge"
              data-testid={`tavern-smart-badge-${row.identifier}-novelize`}
            >
              {t('tavernCompat.smartAdapt.needsNovelizeBadge')}
            </Badge>
          ) : null}
        </div>
      </div>
      <span
        className={`closure-mono tavern-preset-row__chars${isEstimated ? ' tavern-preset-row__chars--estimated' : ''}`}
        data-testid={`tavern-preset-tokens-${row.identifier}`}
        title={
          isEstimated
            ? t('tavernCompat.smartAdapt.estimatedTokensTooltip')
            : t('tavernCompat.smartAdapt.realTokensTooltip')
        }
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
                disabled={isFiltered || isSandboxShowcase || dragIdx <= 0}
                onClick={() => drag.moveItem(dragIdx, dragIdx - 1)}
              >
                {t('tavernCompat.presets.actionMoveUp')}
              </MenuItem>
              <MenuItem
                disabled={isFiltered || isSandboxShowcase || dragIdx >= moveMax - 1}
                onClick={() => drag.moveItem(dragIdx, dragIdx + 1)}
              >
                {t('tavernCompat.presets.actionMoveDown')}
              </MenuItem>
              <MenuItem
                disabled={isFiltered || isSandboxShowcase || dragIdx <= 0}
                onClick={() => drag.moveItem(dragIdx, 0)}
              >
                {t('tavernCompat.presets.actionMoveTop')}
              </MenuItem>
              <MenuItem
                disabled={isFiltered || isSandboxShowcase || dragIdx >= moveMax - 1}
                onClick={() => drag.moveItem(dragIdx, moveMax - 1)}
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
