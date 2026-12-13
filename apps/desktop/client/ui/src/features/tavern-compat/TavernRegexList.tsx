import { useState } from 'react';
import {
  Badge,
  Button,
  DangerButton,
  FluentIcon,
  Switch,
  Tooltip,
} from '../../shared/components/fluent';
import { EmptyState } from '../../shared/components/shells';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { getTavernRegexPlacementLabel } from './tavernCompatI18n';
import type { useTavernListDragReorder } from './useTavernListDragReorder';
import {
  isRegexRowEnabled,
  type CombinedRegexRow,
  type RegexEditTarget,
  type RegexScriptGroup,
} from './tavernRegexHelpers';

export interface TavernRegexListProps {
  rows: readonly CombinedRegexRow[];
  regexGroups: readonly RegexScriptGroup[];
  standaloneRows: readonly CombinedRegexRow[];
  projectPath: string | null;
  enabledRegexSetIds: ReadonlySet<string>;
  regexDisabledOverrides?: Readonly<Record<string, boolean>>;
  isSandboxShowcase: boolean;
  saving: boolean;
  drag: ReturnType<typeof useTavernListDragReorder>;
  onToggleRow: (row: CombinedRegexRow, enabled: boolean) => Promise<void> | void;
  onToggleGroup: (group: RegexScriptGroup, enabled: boolean) => Promise<void> | void;
  onEditRow: (target: RegexEditTarget) => void;
  onDeleteRow: (row: CombinedRegexRow) => Promise<void> | void;
}

export function TavernRegexList({
  rows,
  regexGroups,
  standaloneRows,
  projectPath,
  enabledRegexSetIds,
  regexDisabledOverrides,
  isSandboxShowcase,
  saving,
  drag,
  onToggleRow,
  onToggleGroup,
  onEditRow,
  onDeleteRow,
}: TavernRegexListProps) {
  const locale = useAppStore((s) => s.resolvedLocale ?? 'zh-CN');
  const { t } = useI18n(locale);
  const [expandedMap, setExpandedMap] = useState<Record<string, boolean>>({});

  if (rows.length === 0) {
    return (
      <EmptyState
        decorated={false}
        size="compact"
        iconName="code"
        title={t('tavernCompat.regex.emptyTitle')}
        description={t('tavernCompat.regex.emptyDesc')}
      />
    );
  }

  const showGroupChrome = regexGroups.length > 1 || regexGroups.some((g) => !g.isDefault);

  const renderRegexRow = (row: CombinedRegexRow) => {
    const standaloneIdx =
      row.source === 'standalone' ? standaloneRows.findIndex((r) => r.key === row.key) : -1;
    const active = isRegexRowEnabled(row, projectPath, enabledRegexSetIds, regexDisabledOverrides);
    const hasOverride =
      Boolean(projectPath) &&
      Boolean(regexDisabledOverrides) &&
      Object.prototype.hasOwnProperty.call(regexDisabledOverrides, row.script.id);

    return (
      <div
        key={row.key}
        className="tavern-regex-row tavern-reorder-item"
        tabIndex={standaloneIdx >= 0 ? 0 : undefined}
        {...(standaloneIdx >= 0 ? drag.getRowProps(standaloneIdx) : {})}
      >
        <span
          className="tavern-drag-handle"
          {...(standaloneIdx >= 0
            ? drag.getHandleProps(standaloneIdx)
            : { 'aria-disabled': true as const })}
        >
          <FluentIcon name="grid" />
        </span>
        <div className="tavern-preset-row__main">
          <div className="closure-row--tight">
            <span className="closure-truncate tavern-preset-row__name">
              {row.script.scriptName || row.script.id}
            </span>
            <Badge
              appearance="tint"
              color={row.source === 'preset-embedded' ? 'informative' : 'subtle'}
              size="small"
            >
              {row.source === 'preset-embedded'
                ? t('tavernCompat.regex.sourceEmbedded')
                : t('tavernCompat.regex.sourceStandalone')}
            </Badge>
            {hasOverride ? (
              <Badge appearance="outline" color="brand" size="small">
                {t('tavernCompat.presets.overrideBadge')}
              </Badge>
            ) : null}
          </div>
          <span className="closure-mono closure-muted closure-truncate">
            {row.script.findRegex}
          </span>
        </div>
        <div className="closure-row--wrap">
          {row.script.placement.map((p) => (
            <span key={p} className="closure-chip">
              {getTavernRegexPlacementLabel(t, p)}
            </span>
          ))}
          {row.script.markdownOnly ? (
            <span className="closure-chip">{t('tavernCompat.regex.markdownOnlyBadge')}</span>
          ) : null}
          {row.script.promptOnly ? (
            <span className="closure-chip">{t('tavernCompat.regex.promptOnlyBadge')}</span>
          ) : null}
        </div>
        <Switch
          checked={active}
          disabled={isSandboxShowcase || saving || (!projectPath && !row.regexSetId)}
          aria-label={row.script.scriptName || row.script.id}
          data-testid={`tavern-regex-toggle-${row.script.id}`}
          onChange={(_, data) => void onToggleRow(row, data.checked)}
        />
        <div className="tavern-preset-row__actions">
          <Tooltip label={t('tavernCompat.regex.drawerEditTitle')}>
            <Button
              appearance="subtle"
              size="small"
              icon={<FluentIcon name="edit" />}
              aria-label={t('tavernCompat.regex.drawerEditTitle')}
              data-testid={`tavern-regex-edit-${row.script.id}`}
              onClick={() =>
                onEditRow({
                  regexSetId: row.regexSetId ?? null,
                  script: row.script,
                  isNew: false,
                  readOnly: row.source === 'preset-embedded',
                })
              }
            />
          </Tooltip>
          {row.source === 'standalone' ? (
            <DangerButton
              appearance="subtle"
              size="small"
              icon={<FluentIcon name="delete" />}
              aria-label={t('tavernCompat.regex.deleteRegex')}
              disabled={isSandboxShowcase}
              onClick={() => void onDeleteRow(row)}
            />
          ) : null}
        </div>
      </div>
    );
  };

  if (!showGroupChrome) {
    return <div className="closure-surface">{rows.map(renderRegexRow)}</div>;
  }

  return (
    <div className="closure-surface" data-testid="tavern-regex-grouped-list">
      {regexGroups.map((group) => {
        const defaultExpanded = regexGroups.length === 1 || group.isDefault;
        const isOpen = expandedMap[group.id] ?? defaultExpanded;
        const enabledCount = group.rows.filter((r) =>
          isRegexRowEnabled(r, projectPath, enabledRegexSetIds, regexDisabledOverrides),
        ).length;
        const groupActive = enabledCount > 0;

        return (
          <div
            key={group.id}
            className="tavern-group-block"
            data-testid={`tavern-regex-group-${group.id}`}
          >
            <div className="tavern-group-header">
              <Button
                appearance="transparent"
                size="small"
                className="tavern-group-header__toggle"
                aria-expanded={isOpen}
                data-testid={`tavern-regex-group-toggle-${group.id}`}
                onClick={() =>
                  setExpandedMap((prev) => ({
                    ...prev,
                    [group.id]: !(prev[group.id] ?? defaultExpanded),
                  }))
                }
              >
                <FluentIcon name={isOpen ? 'chevronDown' : 'chevronRight'} />
                <span className="closure-truncate tavern-group-header__title">{group.title}</span>
                <Badge appearance="tint" color={groupActive ? 'brand' : 'subtle'} size="small">
                  {t('tavernCompat.presets.groupEnabledCount', {
                    enabled: enabledCount,
                    total: group.rows.length,
                  })}
                </Badge>
              </Button>
              <div className="tavern-group-header__actions">
                <Switch
                  checked={groupActive}
                  disabled={isSandboxShowcase || saving}
                  aria-label={`${group.title} · ${t('tavernCompat.presets.groupBatchToggleLabel')}`}
                  data-testid={`tavern-regex-group-switch-${group.id}`}
                  onChange={(_, data) => void onToggleGroup(group, data.checked)}
                />
              </div>
            </div>
            {isOpen ? (
              <div className="tavern-group-rows">{group.rows.map(renderRegexRow)}</div>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}
