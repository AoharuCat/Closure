import type { WorldEpistemicSummaryResult } from '@closure/shared-contracts';
import { Badge, Button, FluentIcon } from '../../../shared/components/fluent';
import { EmptyState } from '../../../shared/components/EmptyState';
import type { Translate } from '../worldLabels';
import { resolveEpistemicFactTitle, type EpistemicTranslateOr } from '../worldEpistemicModel';

export interface EpistemicAlertsRailProps {
  summary: WorldEpistemicSummaryResult | null;
  highlightedFactKey: string | null;
  resolveSubjectName: (subjectId: string) => string | undefined;
  onHighlightFact: (factKey: string, characterId: string) => void;
  onFocusGraph: (actorId?: string) => void;
  onJumpSubject: (subjectId: string) => void;
  t: Translate;
  tOr: EpistemicTranslateOr;
}

export function EpistemicAlertsRail({
  summary,
  highlightedFactKey,
  resolveSubjectName,
  onHighlightFact,
  onFocusGraph,
  onJumpSubject,
  t,
  tOr,
}: EpistemicAlertsRailProps) {
  const conflicts = summary?.conflictRumors ?? [];
  const outdated = summary?.outdatedNpcAwareness ?? [];
  const total = conflicts.length + outdated.length;

  if (total === 0) {
    return (
      <aside className="ws-scroll-pane" data-ws-epistemic-alerts="empty">
        <EmptyState
          decorated={false}
          title={tOr('worldSandbox.epistemic.alertsEmptyTitle', '情报一致')}
          description={tOr(
            'worldSandbox.epistemic.alertsEmptyDesc',
            '当前所有角色的情报与最新剧情保持一致。',
          )}
        />
      </aside>
    );
  }

  return (
    <aside className="ws-scroll-pane" data-world-epistemic-banner="true">
      {conflicts.length > 0 && (
        <>
          <div className="ws-section-head">
            <h3 className="ws-section-title">
              <FluentIcon name="warning" />
              {tOr('worldSandbox.epistemic.alertsFalseTitle', '听信假消息')}
            </h3>
            <span className="ws-section-count">{conflicts.length}</span>
          </div>
          {conflicts.map((r) => {
            const normKey = r.factPath.trim().replace(/^\/+/, '').toLowerCase();
            const isHighlighted = highlightedFactKey === normKey;
            return (
              <div
                key={r.rumorId}
                className={`ws-card${isHighlighted ? ' ws-card--danger ws-card--highlighted' : ' ws-card--warn'}`}
                data-world-epistemic-conflict={r.rumorId}
              >
                <div className="ws-card__top">
                  <Button
                    size="small"
                    appearance="transparent"
                    onClick={() => onJumpSubject(r.characterId)}
                  >
                    <strong>{r.characterName}</strong>
                  </Button>
                  <Badge shape="rounded" appearance="tint" color="danger" size="small">
                    {tOr('worldSandbox.epistemic.badgeFalse', '误信')}
                  </Badge>
                </div>
                <div className="ws-card__muted ws-fact-title">
                  {resolveEpistemicFactTitle(r.factPath, undefined, summary, tOr)}
                </div>
                <div className="ws-card__desc">
                  <strong>
                    {tOr('worldSandbox.epistemic.believedWrongPrefix', '她/他以为：')}
                  </strong>
                  {r.rumorClaimSummary}
                </div>
                <div className="ws-card__muted">
                  <strong>{tOr('worldSandbox.epistemic.truthPrefix', '真相：')}</strong>
                  {r.knownTruthSummary}
                </div>
                <div className="ws-card__actions">
                  <Button
                    size="small"
                    appearance="subtle"
                    icon={<FluentIcon name="search" />}
                    onClick={() => onHighlightFact(normKey, r.characterId)}
                  >
                    {tOr('worldSandbox.epistemic.highlightInMatrix', '在矩阵中定位')}
                  </Button>
                  <Button
                    size="small"
                    appearance="subtle"
                    icon={<FluentIcon name="people" />}
                    onClick={() => onFocusGraph(r.characterId)}
                  >
                    {tOr('worldSandbox.epistemic.compareOnGraph', '在关系图对比视角')}
                  </Button>
                </div>
              </div>
            );
          })}
        </>
      )}

      {outdated.length > 0 && (
        <>
          <div className="ws-section-head">
            <h3 className="ws-section-title">
              <FluentIcon name="history" />
              {tOr('worldSandbox.epistemic.alertsOutdatedTitle', '信息已过时')}
            </h3>
            <span className="ws-section-count">{outdated.length}</span>
          </div>
          {outdated.map((item) => {
            const matchedEntry = (summary?.entries ?? []).find(
              (e) =>
                e.characterId === item.characterId &&
                (e.factKey.trim().toLowerCase() === item.predicate.trim().toLowerCase() ||
                  e.factPath.trim().replace(/^\/+/, '').toLowerCase() ===
                    item.predicate.trim().replace(/^\/+/, '').toLowerCase()),
            );
            const normKey = (matchedEntry?.factPath || matchedEntry?.factKey || item.predicate)
              .trim()
              .replace(/^\/+/, '')
              .toLowerCase();
            const normPredicate = item.predicate.trim().replace(/^\/+/, '').toLowerCase();
            const isHighlighted =
              highlightedFactKey !== null &&
              (highlightedFactKey === normKey || highlightedFactKey === normPredicate);
            return (
              <div
                key={`${item.characterId}:${item.staleFactId}:${item.currentFactId}`}
                className={`ws-card ws-card--warn${isHighlighted ? ' ws-card--highlighted' : ''}`}
                data-world-epistemic-outdated={item.staleFactId}
                data-highlighted={isHighlighted ? 'true' : undefined}
              >
                <div className="ws-card__top">
                  <Button
                    size="small"
                    appearance="transparent"
                    onClick={() => onJumpSubject(item.characterId)}
                  >
                    <strong>{item.characterName}</strong>
                  </Button>
                  <Badge shape="rounded" appearance="tint" color="warning" size="small">
                    {tOr('worldSandbox.epistemic.badgeOutdated', '过时')}
                  </Badge>
                </div>
                <div className="ws-card__muted ws-fact-title">
                  {resolveEpistemicFactTitle(item.predicate, item.predicate, summary, tOr)}
                </div>
                <div className="ws-card__desc">
                  <strong>{tOr('worldSandbox.epistemic.stalePrefix', '旧知：')}</strong>
                  {item.staleBeliefValue}
                </div>
                <div className="ws-card__muted">
                  <strong>{tOr('worldSandbox.epistemic.latestPrefix', '最新：')}</strong>
                  {item.currentWorldValue}
                </div>
                <div className="ws-card__actions">
                  <Button
                    size="small"
                    appearance="subtle"
                    icon={<FluentIcon name="search" />}
                    onClick={() => onHighlightFact(normKey, item.characterId)}
                  >
                    {tOr('worldSandbox.epistemic.highlightInMatrix', '在矩阵中定位')}
                  </Button>
                  <Button
                    size="small"
                    appearance="subtle"
                    icon={<FluentIcon name="people" />}
                    onClick={() => onFocusGraph(item.characterId)}
                  >
                    {tOr('worldSandbox.epistemic.compareOnGraph', '在关系图对比视角')}
                  </Button>
                </div>
              </div>
            );
          })}
        </>
      )}
    </aside>
  );
}
