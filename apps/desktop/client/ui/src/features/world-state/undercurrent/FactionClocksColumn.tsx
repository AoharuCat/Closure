import { useMemo, useState } from 'react';
import type {
  CausalRipple,
  CustomWorldTablesRadarSummary,
  FactionWorldClock,
  WorldSimAtlasOverlay,
  WorldSimV2OverrideAction,
  WorldSimV2OverrideItemKind,
} from '@closure/shared-contracts';
import { Badge, Button, FluentIcon, ProgressBar } from '../../../shared/components/fluent';
import { SegmentedControl } from '../../../shared/components/SegmentedControl';
import { EmptyState } from '../../../shared/components/EmptyState';
import type { Translate } from '../worldLabels';

type FeedFilter = 'all' | 'in_transit' | 'arrived';

export interface FactionClocksColumnProps {
  clocks: readonly FactionWorldClock[];
  ripples: readonly CausalRipple[];
  atlasOverlays: readonly WorldSimAtlasOverlay[];
  customTablesRadar: CustomWorldTablesRadarSummary | null;
  mutating: boolean;
  resolveEpisodeLabel: (episodeId?: string) => string | null;
  resolveSubjectName: (subjectId: string) => string | undefined;
  onOverrideItem: (input: {
    itemKind: WorldSimV2OverrideItemKind;
    itemId: string;
    action: WorldSimV2OverrideAction;
  }) => void;
  onOpenAtlasNode: (nodeId?: string) => void;
  onOpenSystemTable: (tableId: string) => void;
  t: Translate;
}

function clampPct(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value)));
}

export function FactionClocksColumn({
  clocks,
  ripples,
  atlasOverlays,
  customTablesRadar,
  mutating,
  resolveEpisodeLabel,
  resolveSubjectName,
  onOverrideItem,
  onOpenAtlasNode,
  onOpenSystemTable,
  t,
}: FactionClocksColumnProps) {
  const [feedFilter, setFeedFilter] = useState<FeedFilter>('all');

  const filteredRipples = useMemo(() => {
    const visible = ripples.filter((r) => r.status !== 'rolled_back');
    if (feedFilter === 'all') return visible;
    if (feedFilter === 'in_transit') return visible.filter((r) => r.status === 'in_transit');
    return visible.filter((r) => r.status === 'arrived' || r.status === 'manifested_in_prose');
  }, [ripples, feedFilter]);

  const tableAlerts = customTablesRadar?.alerts ?? [];

  return (
    <section className="ws-scroll-pane" data-ws-col="macro">
      <div className="ws-section-head">
        <h3 className="ws-section-title">
          <FluentIcon name="history" />
          {t('worldState.sim.sectionMacroTitle')}
        </h3>
        <span className="ws-section-count">{clocks.length}</span>
      </div>

      {clocks.length === 0 ? (
        <EmptyState
          decorated={false}
          title={t('worldState.sim.sectionMacroTitle')}
          description={t('worldState.sim.macroEmpty')}
        />
      ) : (
        clocks.map((clock) => {
          const total = Math.max(1, clock.segmentsTotal);
          const pct = clampPct((clock.segmentsFilled / total) * 100);
          const remaining = Math.max(0, total - clock.segmentsFilled);
          const isTriggered = clock.status === 'triggered' || clock.segmentsFilled >= total;
          const isMuted =
            clock.authorOverride === 'deferred' ||
            clock.authorOverride === 'ignored' ||
            clock.authorOverride === 'paused';
          const linkedTable = clock.customTableBindings?.[0]?.tableId;
          const linkedNode = clock.affectedAtlasNodeIds?.[0];
          const impactEp = resolveEpisodeLabel(clock.estimatedImpactEpisodeId);
          return (
            <div
              key={clock.clockId}
              className={`ws-card${isTriggered ? ' ws-card--danger' : pct >= 70 ? ' ws-card--warn' : ''}`}
              data-world-sim-clock={clock.clockId}
            >
              <div className="ws-card__top">
                <div className="ws-card__title">{clock.title}</div>
                <Badge
                  shape="rounded"
                  appearance="tint"
                  color={isTriggered ? 'danger' : pct >= 70 ? 'warning' : 'informative'}
                  size="small"
                >
                  {isTriggered
                    ? t('worldState.sim.clockTriggered')
                    : `${clock.segmentsFilled} / ${total}${impactEp ? ` · ${impactEp}` : ''}`}
                </Badge>
              </div>
              <ProgressBar
                value={pct / 100}
                color={isTriggered ? 'error' : pct >= 70 ? 'warning' : 'brand'}
              />
              <div className="ws-card__meta">
                <span>{pct}%</span>
                {!isTriggered && <span>{t('worldState.sim.clockRemaining', { remaining })}</span>}
                <span>{clock.stageLabel}</span>
              </div>
              {clock.nextStageEffectSummary && (
                <div className="ws-card__desc">{clock.nextStageEffectSummary}</div>
              )}
              <div className="ws-card__actions">
                {linkedNode && (
                  <Button
                    size="small"
                    appearance="subtle"
                    icon={<FluentIcon name="pin" />}
                    onClick={() => onOpenAtlasNode(linkedNode)}
                  >
                    {t('worldState.sim.openAtlas')}
                  </Button>
                )}
                {linkedTable && (
                  <Button
                    size="small"
                    appearance="subtle"
                    icon={<FluentIcon name="table" />}
                    onClick={() => onOpenSystemTable(linkedTable)}
                  >
                    {t('worldState.sim.openSystemTable')}
                  </Button>
                )}
                {isMuted ? (
                  <Button
                    size="small"
                    appearance="subtle"
                    disabled={mutating}
                    onClick={() =>
                      onOverrideItem({
                        itemKind: 'faction_clock',
                        itemId: clock.clockId,
                        action: 'restore',
                      })
                    }
                  >
                    {t('worldState.sim.restoreItem')}
                  </Button>
                ) : (
                  <Button
                    size="small"
                    appearance="subtle"
                    disabled={mutating}
                    onClick={() =>
                      onOverrideItem({
                        itemKind: 'faction_clock',
                        itemId: clock.clockId,
                        action: 'defer',
                      })
                    }
                  >
                    {t('worldState.sim.deferNextUnit')}
                  </Button>
                )}
              </div>
            </div>
          );
        })
      )}

      {tableAlerts.length > 0 && (
        <div className="ws-card ws-card--warn">
          <div className="ws-card__top">
            <div className="ws-card__title">{t('worldState.sim.macroTableAlertTitle')}</div>
            <Badge shape="rounded" appearance="tint" color="warning" size="small">
              {tableAlerts.length}
            </Badge>
          </div>
          {tableAlerts.slice(0, 2).map((alert) => (
            <div key={`${alert.tableId}:${alert.message}`} className="ws-card__muted">
              {alert.tableName}：{alert.message}
            </div>
          ))}
          <div className="ws-card__actions">
            <Button
              size="small"
              appearance="subtle"
              icon={<FluentIcon name="table" />}
              onClick={() => onOpenSystemTable(tableAlerts[0]!.tableId)}
            >
              {t('worldState.sim.openSystemTable')}
            </Button>
          </div>
        </div>
      )}

      {atlasOverlays.length > 0 && (
        <div className="ws-card">
          <div className="ws-card__top">
            <div className="ws-card__title">{t('worldState.sim.macroAtlasPressureTitle')}</div>
            <Badge shape="rounded" appearance="tint" color="informative" size="small">
              {atlasOverlays.length}
            </Badge>
          </div>
          <div className="ws-card__meta">
            {atlasOverlays.slice(0, 3).map((ov) => (
              <Button
                key={ov.overlayId}
                size="small"
                appearance="subtle"
                icon={<FluentIcon name="pin" />}
                onClick={() => onOpenAtlasNode(ov.atlasNodeId)}
              >
                {ov.label ?? ov.atlasNodeId ?? ov.overlayId}
              </Button>
            ))}
          </div>
        </div>
      )}

      <div className="ws-section-head" style={{ paddingTop: 'var(--space-xs)' }}>
        <h3 className="ws-section-title">
          <FluentIcon name="history" />
          {t('worldState.sim.sectionFeedTitle')}
        </h3>
        <SegmentedControl
          size="sm"
          variant="compact"
          value={feedFilter}
          onChange={(v) => setFeedFilter(v as FeedFilter)}
          options={[
            { value: 'all', label: t('worldSandbox.feedFilterAll') },
            { value: 'in_transit', label: t('worldSandbox.feedFilterInFlight') },
            { value: 'arrived', label: t('worldSandbox.feedFilterArrived') },
          ]}
        />
      </div>

      {filteredRipples.length === 0 ? (
        <EmptyState
          decorated={false}
          title={t('worldState.sim.sectionFeedTitle')}
          description={t('worldState.sim.feedEmpty')}
        />
      ) : (
        filteredRipples.map((ripple) => {
          const etaLabel = resolveEpisodeLabel(ripple.estimatedArrivalEpisodeId);
          const isArrived = ripple.status === 'arrived' || ripple.status === 'manifested_in_prose';
          const affectedNames = (ripple.targetActorIds ?? [])
            .map((id) => resolveSubjectName(id) ?? id)
            .slice(0, 4);
          return (
            <div key={ripple.rippleId} className="ws-card" data-world-sim-ripple={ripple.rippleId}>
              <div className="ws-card__top">
                <div className="ws-card__title">{ripple.originEventSummary}</div>
                <Badge
                  shape="rounded"
                  appearance="tint"
                  color={isArrived ? 'success' : 'brand'}
                  size="small"
                >
                  {ripple.status === 'manifested_in_prose'
                    ? t('worldState.sim.rippleManifested')
                    : isArrived
                      ? t('worldState.sim.rippleArrived')
                      : etaLabel
                        ? t('worldState.sim.rippleEtaEpisode', { episode: etaLabel })
                        : t('worldSandbox.feedFilterInFlight')}
                </Badge>
              </div>
              {ripple.consequenceSummary && (
                <div className="ws-card__desc">{ripple.consequenceSummary}</div>
              )}
              <div className="ws-card__meta">
                <span>
                  {t('worldState.sim.rippleChannelLabel', {
                    channel: t(`worldState.sim.rippleChannels.${ripple.channelKind}`),
                  })}
                </span>
                {affectedNames.length > 0 && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span>{affectedNames.join('、')}</span>
                  </>
                )}
              </div>
              {ripple.status !== 'ignored_by_author' && (
                <div className="ws-card__actions">
                  <Button
                    size="small"
                    appearance="subtle"
                    disabled={mutating}
                    onClick={() =>
                      onOverrideItem({
                        itemKind: 'causal_ripple',
                        itemId: ripple.rippleId,
                        action: 'ignore',
                      })
                    }
                  >
                    {t('worldState.sim.ignoreItem')}
                  </Button>
                </div>
              )}
            </div>
          );
        })
      )}
    </section>
  );
}
