import type { TavernPresetPromptEntry } from '@closure/shared-contracts';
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
  isFiltered: boolean;
  isSandboxShowcase: boolean;
  saving: boolean;
  drag: ReturnType<typeof useTavernListDragReorder>;
  onToggleEnabled: (identifier: string, checked: boolean) => void;
  onEditEntry: (entry: TavernPresetPromptEntry) => void;
  onDeleteEntry: (row: ResolvedPromptRow) => Promise<void> | void;
}

function formatCharCount(length: number): string {
  return length >= 1000 ? `${(length / 1000).toFixed(1)}K` : String(length);
}

export function TavernPresetPromptRow({
  row,
  totalRows,
  isFiltered,
  isSandboxShowcase,
  saving,
  drag,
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
  const preview = (row.entry.content ?? '').replace(/\s+/g, ' ').trim();
  const entryTitle = row.entry.name || row.identifier;

  return (
    <div
      className="tavern-preset-row tavern-reorder-item"
      tabIndex={0}
      data-disabled-entry={row.enabled ? undefined : 'true'}
      data-testid={`tavern-preset-row-${row.identifier}`}
      {...drag.getRowProps(row.orderIndex)}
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
        <span className="closure-truncate tavern-preset-row__name">{entryTitle}</span>
        {preview ? (
          <span className="closure-truncate tavern-preset-row__preview">{preview}</span>
        ) : null}
      </div>
      <span className="closure-chip tavern-preset-row__pos">{posLabel}</span>
      <span className="closure-mono tavern-preset-row__chars">
        {formatCharCount((row.entry.content ?? '').length)}
      </span>
      <Switch
        checked={row.enabled}
        disabled={isSandboxShowcase || saving}
        aria-label={entryTitle}
        onChange={(_, data) => onToggleEnabled(row.identifier, data.checked)}
      />
      <div className="tavern-preset-row__actions">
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
