import { useEffect, useState } from 'react';
import type { TavernPresetPromptEntry } from '@closure/shared-contracts';
import { Badge, Button, FluentIcon, Switch, Tooltip } from '../../shared/components/fluent';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { TavernPresetPromptRow, type ResolvedPromptRow } from './TavernPresetPromptRow';
import type { PromptModuleGroup } from './tavernPresetGrouping';
import type { useTavernListDragReorder } from './useTavernListDragReorder';

export interface TavernPresetGroupedListProps {
  groups: readonly PromptModuleGroup[];
  allGroups?: readonly PromptModuleGroup[];
  totalRows: number;
  isFiltered: boolean;
  isSandboxShowcase: boolean;
  saving: boolean;
  drag: ReturnType<typeof useTavernListDragReorder>;
  onToggleEnabled: (identifier: string, checked: boolean, group: PromptModuleGroup) => void;
  onToggleGroupEnabled: (group: PromptModuleGroup, checked: boolean) => void;
  onEditEntry: (entry: TavernPresetPromptEntry) => void;
  onDeleteEntry: (row: ResolvedPromptRow) => Promise<void> | void;
}

export function TavernPresetGroupedList({
  groups,
  allGroups,
  totalRows,
  isFiltered,
  isSandboxShowcase,
  saving,
  drag,
  onToggleEnabled,
  onToggleGroupEnabled,
  onEditEntry,
  onDeleteEntry,
}: TavernPresetGroupedListProps) {
  const locale = useAppStore((s) => s.resolvedLocale ?? 'zh-CN');
  const { t } = useI18n(locale);
  const [expandedMap, setExpandedMap] = useState<Record<string, boolean>>({});

  useEffect(() => {
    setExpandedMap({});
  }, [groups.length]);

  const singleFlatGroup = groups.length <= 1;

  return (
    <div
      className="tavern-preset-grouped-list closure-scroll-y"
      data-testid="tavern-preset-grouped-list"
    >
      {groups.map((group) => {
        const fullGroup = allGroups?.find((g) => g.id === group.id) ?? group;
        const isOpen = isFiltered || singleFlatGroup || Boolean(expandedMap[group.id]);
        const groupActive = fullGroup.enabledCount > 0;
        const headerEntry = fullGroup.headerRow;

        return (
          <section
            key={group.id}
            className="tavern-group-block"
            data-testid={`tavern-preset-group-${group.id}`}
          >
            <div className="tavern-group-header">
              <Button
                appearance="transparent"
                size="small"
                className="tavern-group-header__toggle"
                aria-expanded={isOpen}
                data-testid={`tavern-preset-group-toggle-${group.id}`}
                onClick={() =>
                  setExpandedMap((prev) => ({
                    ...prev,
                    [group.id]: !(prev[group.id] ?? false),
                  }))
                }
              >
                <FluentIcon name={isOpen ? 'chevronDown' : 'chevronRight'} />
                <span className="closure-truncate tavern-group-header__title">{group.title}</span>
                <Badge appearance="tint" color={groupActive ? 'brand' : 'subtle'} size="small">
                  {t('tavernCompat.presets.groupEnabledCount', {
                    enabled: fullGroup.enabledCount,
                    total: fullGroup.totalCount,
                  })}
                </Badge>
                {fullGroup.isExclusive ? (
                  <Badge appearance="outline" color="warning" size="small">
                    {t('tavernCompat.presets.groupExclusiveBadge')}
                  </Badge>
                ) : null}
              </Button>

              <div className="tavern-group-header__actions">
                {headerEntry ? (
                  <Tooltip label={t('tavernCompat.presets.actionEdit')}>
                    <Button
                      appearance="subtle"
                      size="small"
                      icon={<FluentIcon name="edit" />}
                      aria-label={`${group.title} · ${t('tavernCompat.presets.actionEdit')}`}
                      onClick={() => onEditEntry(headerEntry.entry)}
                    />
                  </Tooltip>
                ) : null}
                {fullGroup.rows.length > 0 ? (
                  <Switch
                    checked={groupActive}
                    disabled={isSandboxShowcase || saving}
                    aria-label={`${group.title} · ${t('tavernCompat.presets.groupBatchToggleLabel')}`}
                    data-testid={`tavern-preset-group-switch-${group.id}`}
                    onChange={(_, data) => onToggleGroupEnabled(fullGroup, data.checked)}
                  />
                ) : null}
              </div>
            </div>

            {isOpen ? (
              <div className="tavern-group-rows">
                {group.rows.map((row) => (
                  <TavernPresetPromptRow
                    key={row.identifier}
                    row={row}
                    totalRows={totalRows}
                    isFiltered={isFiltered}
                    isSandboxShowcase={isSandboxShowcase}
                    saving={saving}
                    drag={drag}
                    onToggleEnabled={(identifier, checked) =>
                      onToggleEnabled(identifier, checked, fullGroup)
                    }
                    onEditEntry={onEditEntry}
                    onDeleteEntry={onDeleteEntry}
                  />
                ))}
              </div>
            ) : null}
          </section>
        );
      })}
    </div>
  );
}
