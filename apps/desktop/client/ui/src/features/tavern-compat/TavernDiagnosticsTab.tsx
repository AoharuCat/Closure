import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { TavernDiagnosticEntry } from '@closure/shared-contracts';
import { Badge, Button, FluentIcon, Input, Select } from '../../shared/components/fluent';
import { StatusIndicator } from '../../shared/components/feedback';
import { AnimatedMetric, CopyIconButton } from '../../shared/components/motion';
import { SegmentedControl } from '../../shared/components/SegmentedControl';
import { VirtualList } from '../../shared/components/VirtualList';
import { EmptyState, showAppToast } from '../../shared/components/shells';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { useTavernCompatStore } from '../../shared/store/tavernCompatStore';
import { TAVERN_DIAGNOSTIC_RING_LIMIT, TAVERN_DIAGNOSTIC_STAGES } from './tavernCompatConstants';
import {
  getTavernDiagnosticLevelLabel,
  getTavernDiagnosticStageLabel,
  getTavernRoleLabel,
  getTavernSceneLabel,
  getTavernSlotLabel,
} from './tavernCompatI18n';

export interface TavernDiagnosticsTabProps {
  projectPath: string | null;
  isSandboxShowcase: boolean;
  onJumpToAllowlist: () => void;
}

type LevelFilter = 'all' | TavernDiagnosticEntry['level'];

function formatShortTime(timestamp: string): string {
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return timestamp;
  return date.toTimeString().slice(0, 8);
}

export function TavernDiagnosticsTab({
  projectPath,
  isSandboxShowcase,
  onJumpToAllowlist,
}: TavernDiagnosticsTabProps) {
  const locale = useAppStore((s) => s.resolvedLocale ?? 'zh-CN');
  const { t } = useI18n(locale);

  const diagnostics = useTavernCompatStore((s) => s.diagnostics);
  const loadDiagnostics = useTavernCompatStore((s) => s.loadDiagnostics);

  const [stageFilter, setStageFilter] = useState<string>('all');
  const [levelFilter, setLevelFilter] = useState<LevelFilter>('all');
  const [search, setSearch] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const listScrollRef = useRef<HTMLDivElement | null>(null);

  const handleRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await loadDiagnostics(projectPath, TAVERN_DIAGNOSTIC_RING_LIMIT);
    } finally {
      setRefreshing(false);
    }
  }, [loadDiagnostics, projectPath]);

  useEffect(() => {
    void loadDiagnostics(projectPath, TAVERN_DIAGNOSTIC_RING_LIMIT);
  }, [loadDiagnostics, projectPath]);

  const newestFirst = useMemo(() => [...diagnostics].reverse(), [diagnostics]);

  const kpis = useMemo(() => {
    let latestPromptCount = 0;
    let latestLatencyMs = 0;
    let escalationOrBlockCount = 0;
    let foundPrompts = false;
    let foundLatency = false;

    for (const entry of newestFirst) {
      if (!foundPrompts && typeof entry.l1ActivePromptCount === 'number') {
        latestPromptCount = entry.l1ActivePromptCount;
        foundPrompts = true;
      }
      if (
        !foundLatency &&
        (typeof entry.l2DurationMs === 'number' || typeof entry.l3DurationMs === 'number')
      ) {
        latestLatencyMs = Math.round((entry.l2DurationMs ?? 0) + (entry.l3DurationMs ?? 0));
        foundLatency = true;
      }
      if (entry.escalated || entry.blockedHostname) {
        escalationOrBlockCount += 1;
      }
    }
    return {
      totalEvents: diagnostics.length,
      latestPromptCount,
      latestLatencyMs,
      escalationOrBlockCount,
    };
  }, [diagnostics.length, newestFirst]);

  const filteredEntries = useMemo(() => {
    const query = search.trim().toLowerCase();
    return newestFirst.filter((entry) => {
      if (stageFilter !== 'all' && entry.stage !== stageFilter) return false;
      if (levelFilter !== 'all' && entry.level !== levelFilter) return false;
      if (!query) return true;
      const haystack = [
        entry.message,
        entry.stage,
        entry.blockedHostname ?? '',
        ...(entry.replacedSlots ?? []),
        ...(entry.strippedParams ?? []),
      ]
        .join(' ')
        .toLowerCase();
      return haystack.includes(query);
    });
  }, [levelFilter, newestFirst, search, stageFilter]);

  const levelOptions = useMemo(
    () => [
      { value: 'all' as const, label: t('tavernCompat.diagnostics.filterLevelAll') },
      { value: 'info' as const, label: getTavernDiagnosticLevelLabel(t, 'info') },
      { value: 'warn' as const, label: getTavernDiagnosticLevelLabel(t, 'warn') },
      { value: 'error' as const, label: getTavernDiagnosticLevelLabel(t, 'error') },
    ],
    [t],
  );

  const renderDiagnosticRow = useCallback(
    (entry: TavernDiagnosticEntry) => {
      const indicatorStatus =
        entry.level === 'error' ? 'error' : entry.level === 'warn' ? 'warning' : 'idle';
      const stageBadgeColor =
        entry.level === 'error' ? 'danger' : entry.level === 'warn' ? 'warning' : 'informative';
      const hasDetails = Boolean(
        (entry.replacedSlots && entry.replacedSlots.length > 0) ||
          (entry.relaxedAuditDimensions && entry.relaxedAuditDimensions.length > 0) ||
          (entry.strippedParams && entry.strippedParams.length > 0) ||
          entry.escalated ||
          entry.blockedHostname,
      );

      return (
        <div key={entry.id} className="tavern-diag-row" data-testid={`tavern-diag-row-${entry.id}`}>
          <div className="tavern-diag-row__meta">
            <span className="closure-mono closure-muted">{formatShortTime(entry.timestamp)}</span>
            <StatusIndicator status={indicatorStatus} visual="icon" />
            <Badge appearance="tint" color={stageBadgeColor} size="small">
              {getTavernDiagnosticStageLabel(t, entry.stage)}
            </Badge>
            {entry.scene ? (
              <span className="closure-chip">{getTavernSceneLabel(t, entry.scene)}</span>
            ) : null}
            {entry.role ? (
              <span className="closure-chip">{getTavernRoleLabel(t, entry.role)}</span>
            ) : null}
            {typeof entry.l1ActivePromptCount === 'number' ? (
              <span className="closure-chip closure-mono">
                {t('tavernCompat.diagnostics.detailPromptsCount', {
                  count: entry.l1ActivePromptCount,
                })}
              </span>
            ) : null}
          </div>

          <div className="tavern-diag-row__msg">{entry.message}</div>

          {hasDetails ? (
            <div className="tavern-diag-row__details">
              {entry.replacedSlots && entry.replacedSlots.length > 0 ? (
                <span className="closure-chip closure-chip--accent">
                  {t('tavernCompat.diagnostics.detailReplacedSlots')}:{' '}
                  {entry.replacedSlots.map((slot) => getTavernSlotLabel(t, slot)).join(', ')}
                </span>
              ) : null}
              {entry.relaxedAuditDimensions && entry.relaxedAuditDimensions.length > 0 ? (
                <span className="closure-chip">
                  {t('tavernCompat.diagnostics.detailRelaxedAudit')}:{' '}
                  {entry.relaxedAuditDimensions
                    .map((slot) => getTavernSlotLabel(t, slot))
                    .join(', ')}
                </span>
              ) : null}
              {entry.strippedParams && entry.strippedParams.length > 0 ? (
                <span className="closure-chip closure-mono">
                  {t('tavernCompat.diagnostics.detailStrippedParams')}:{' '}
                  {entry.strippedParams.join(', ')}
                </span>
              ) : null}
              {entry.escalated ? (
                <Badge appearance="tint" color="warning" size="small">
                  {t('tavernCompat.diagnostics.detailEscalatedBadge')}
                </Badge>
              ) : null}
              {entry.blockedHostname ? (
                <>
                  <Badge appearance="outline" color="danger" size="small">
                    {t('tavernCompat.diagnostics.detailBlockedHostname', {
                      hostname: entry.blockedHostname,
                    })}
                  </Badge>
                  <Button
                    appearance="subtle"
                    size="small"
                    disabled={isSandboxShowcase}
                    onClick={onJumpToAllowlist}
                    data-testid={`tavern-diag-goto-allowlist-${entry.id}`}
                  >
                    {t('tavernCompat.diagnostics.gotoAllowlistBtn')}
                  </Button>
                </>
              ) : null}
            </div>
          ) : null}
        </div>
      );
    },
    [isSandboxShowcase, onJumpToAllowlist, t],
  );

  return (
    <div className="tavern-tab-pane" data-testid="tavern-diagnostics-tab">
      <div className="tavern-kpi-grid">
        <div className="closure-surface--subtle tavern-kpi-card">
          <span className="tavern-kpi-card__label">
            {t('tavernCompat.diagnostics.kpiEventsTitle')}
          </span>
          <span className="tavern-kpi-card__value">
            <AnimatedMetric value={kpis.totalEvents} />
          </span>
        </div>

        <div className="closure-surface--subtle tavern-kpi-card">
          <span className="tavern-kpi-card__label">
            {t('tavernCompat.diagnostics.kpiActivePromptsTitle')}
          </span>
          <span className="tavern-kpi-card__value">
            <AnimatedMetric value={kpis.latestPromptCount} />
          </span>
        </div>

        <div className="closure-surface--subtle tavern-kpi-card">
          <span className="tavern-kpi-card__label">
            {t('tavernCompat.diagnostics.kpiLatencyTitle')}
          </span>
          <span className="tavern-kpi-card__value closure-mono">
            <AnimatedMetric value={kpis.latestLatencyMs} suffix=" ms" />
          </span>
        </div>

        <div className="closure-surface--subtle tavern-kpi-card">
          <span className="tavern-kpi-card__label">
            {t('tavernCompat.diagnostics.kpiEscalationsTitle')}
          </span>
          <span className="tavern-kpi-card__value">
            <AnimatedMetric value={kpis.escalationOrBlockCount} />
          </span>
        </div>
      </div>

      <div className="tavern-toolbar">
        <div className="tavern-toolbar__group">
          <Select
            size="small"
            aria-label={t('tavernCompat.diagnostics.filterStageLabel')}
            value={stageFilter}
            onChange={(_, data) => setStageFilter(data.value)}
            data-testid="tavern-diag-stage-select"
          >
            <option value="all">{t('tavernCompat.diagnostics.filterStageAll')}</option>
            {TAVERN_DIAGNOSTIC_STAGES.map((stage) => (
              <option key={stage} value={stage}>
                {getTavernDiagnosticStageLabel(t, stage)}
              </option>
            ))}
          </Select>

          <SegmentedControl
            variant="compact"
            size="sm"
            options={levelOptions}
            value={levelFilter}
            onChange={setLevelFilter}
          />

          <Input
            size="small"
            className="tavern-search-input"
            contentBefore={<FluentIcon name="search" />}
            placeholder={t('tavernCompat.diagnostics.filterSearchPlaceholder')}
            value={search}
            onChange={(_, data) => setSearch(data.value)}
            data-testid="tavern-diag-search-input"
          />
        </div>

        <div className="tavern-toolbar__group">
          <Button
            appearance="secondary"
            size="small"
            icon={<FluentIcon name="refresh" />}
            disabled={refreshing}
            onClick={() => void handleRefresh()}
          >
            {t('tavernCompat.diagnostics.refreshBtn')}
          </Button>
          <CopyIconButton
            label={t('tavernCompat.diagnostics.copyJsonTooltip')}
            text={() => JSON.stringify(filteredEntries, null, 2)}
            disabled={filteredEntries.length === 0}
            onCopy={() => {
              showAppToast({
                level: 'success',
                message: t('tavernCompat.diagnostics.copySuccessToast', {
                  count: filteredEntries.length,
                }),
              });
            }}
          />
        </div>
      </div>

      <div className="tavern-diag-list-shell">
        {filteredEntries.length === 0 ? (
          <EmptyState
            decorated={false}
            size="compact"
            iconName="history"
            title={t('tavernCompat.diagnostics.emptyTitle')}
            description={t('tavernCompat.diagnostics.emptyDesc')}
          />
        ) : (
          <div ref={listScrollRef} className="tavern-preset-vlist closure-scroll-y">
            <VirtualList
              items={filteredEntries}
              getItemKey={(entry) => entry.id}
              estimateSize={76}
              measureDynamic
              scrollElementRef={listScrollRef}
              renderItem={(entry) => renderDiagnosticRow(entry)}
            />
          </div>
        )}
      </div>
    </div>
  );
}
