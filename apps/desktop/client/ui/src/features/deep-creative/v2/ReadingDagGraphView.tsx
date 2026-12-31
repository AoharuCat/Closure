import { useEffect, useRef, useState } from 'react';
import type { ReadingDagDerivesKind, ReadingDagGraphSnapshot } from '@closure/shared-contracts';
import { useAppStore } from '../../../shared/store/appStore';
import { useI18n } from '../../../shared/i18n/useI18n';
import { Badge, Button, FluentIcon, ToggleButton } from '../../../shared/components/fluent';

export interface ReadingDagGraphViewProps {
  graph: ReadingDagGraphSnapshot | null;
  compareSelectedTurnIds: readonly string[];
  busy: boolean;
  onToggleCompareTurn: (turnId: string) => void;
  onRunCompare: () => void;
  onSelectTurn?: (turnId: string) => void;
}

function derivesBadgeColor(
  kind: ReadingDagDerivesKind,
): 'informative' | 'warning' | 'success' | 'subtle' {
  switch (kind) {
    case 'fork':
      return 'informative';
    case 'compare':
      return 'success';
    case 'reread':
    case 'presuppose':
      return 'warning';
    case 'linear':
    default:
      return 'subtle';
  }
}

export function ReadingDagGraphView({
  graph,
  compareSelectedTurnIds,
  busy,
  onToggleCompareTurn,
  onRunCompare,
  onSelectTurn,
}: ReadingDagGraphViewProps) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const { t } = useI18n(resolvedLocale);
  const sessionId = graph?.sessionId ?? null;
  const compareCount = compareSelectedTurnIds.length;
  const [expanded, setExpanded] = useState(() => compareCount > 0);
  const prevSessionIdRef = useRef(sessionId);
  const prevCompareCountRef = useRef(compareCount);

  useEffect(() => {
    if (prevSessionIdRef.current !== sessionId) {
      prevSessionIdRef.current = sessionId;
      setExpanded(false);
      prevCompareCountRef.current = 0;
    }
  }, [sessionId]);

  useEffect(() => {
    if (prevCompareCountRef.current === 0 && compareCount > 0) {
      setExpanded(true);
    }
    prevCompareCountRef.current = compareCount;
  }, [compareCount]);

  if (!graph || graph.turns.length === 0) {
    return (
      <section className="di-reading-dag di-reading-dag--empty" data-testid="di-reading-dag-empty">
        <div className="di-reading-dag__head">
          <div className="di-reading-dag__title-row">
            <FluentIcon name="branch" width={13} height={13} />
            <h4 className="di-section-title">{t('deepInquiryPanorama.readingDag.title')}</h4>
          </div>
        </div>
        <p className="di-muted-hint">{t('deepInquiryPanorama.readingDag.emptyGraph')}</p>
      </section>
    );
  }

  const isExpanded = expanded;
  const turnIndexById = new Map<string, number>();
  graph.turns.forEach((turn, idx) => {
    turnIndexById.set(turn.turnId, idx + 1);
  });

  const statParts: string[] = [
    t('deepInquiryPanorama.readingDag.statTurns', { count: graph.turnCount }),
  ];
  if (graph.forkCount > 0) {
    statParts.push(t('deepInquiryPanorama.readingDag.statFork', { count: graph.forkCount }));
  }
  if (graph.compareCount > 0) {
    statParts.push(t('deepInquiryPanorama.readingDag.statCompare', { count: graph.compareCount }));
  }
  if (graph.rereadCount > 0) {
    statParts.push(t('deepInquiryPanorama.readingDag.statReread', { count: graph.rereadCount }));
  }
  if (graph.presupposeCount > 0) {
    statParts.push(
      t('deepInquiryPanorama.readingDag.statPresuppose', { count: graph.presupposeCount }),
    );
  }
  const summaryText = statParts.join(' · ');

  return (
    <section
      className={`di-reading-dag${isExpanded ? ' is-expanded' : ' is-collapsed'}`}
      data-testid="di-reading-dag-graph"
    >
      <Button
        size="small"
        appearance="transparent"
        className="di-reading-dag__toggle"
        aria-expanded={isExpanded}
        data-testid="di-reading-dag-toggle"
        onClick={() => setExpanded((v) => !v)}
      >
        <span className="di-reading-dag__toggle-main">
          <FluentIcon name="branch" width={13} height={13} className="di-reading-dag__icon" />
          <span className="di-reading-dag__title">{t('deepInquiryPanorama.readingDag.title')}</span>
          <span className="di-reading-dag__sep" aria-hidden="true">
            ·
          </span>
          <span className="di-reading-dag__stats" data-testid="di-reading-dag-stats">
            {summaryText}
          </span>
        </span>
        <FluentIcon
          name={isExpanded ? 'chevronUp' : 'chevronDown'}
          width={12}
          height={12}
          className="di-reading-dag__chevron"
        />
      </Button>

      {isExpanded && (
        <div className="di-reading-dag__body">
          {compareSelectedTurnIds.length > 0 && (
            <div className="di-reading-dag__compare-bar" data-testid="di-reading-dag-compare-bar">
              {compareSelectedTurnIds.length < 2 ? (
                <span className="di-muted-hint">
                  {t('deepInquiryPanorama.readingDag.compareSelectHint', {
                    count: compareSelectedTurnIds.length,
                  })}
                </span>
              ) : (
                <Button
                  size="small"
                  appearance="primary"
                  icon={<FluentIcon name="splitHorizontal" />}
                  disabled={busy}
                  data-testid="di-reading-dag-compare-run-btn"
                  onClick={onRunCompare}
                >
                  {t('deepInquiryPanorama.readingDag.compareRunBtn', {
                    count: compareSelectedTurnIds.length,
                  })}
                </Button>
              )}
            </div>
          )}

          {graph.lenses.length > 0 && (
            <div className="di-reading-dag__lenses" data-testid="di-reading-dag-lenses">
              {graph.lenses.map((lens) => (
                <Badge key={lens} appearance="tint" color="subtle" size="small" shape="rounded">
                  {t('deepInquiryPanorama.readingDag.lensBadge', { lens })}
                </Badge>
              ))}
            </div>
          )}

          <div className="di-reading-dag__nodes">
            {graph.turns.map((turn, idx) => {
              const selectedForCompare = compareSelectedTurnIds.includes(turn.turnId);
              const parentCount = turn.parentTurnIds.length;
              const parentSummary = turn.parentTurnIds
                .map((pid) => {
                  const pIdx = turnIndexById.get(pid);
                  return pIdx ? `#${pIdx}` : pid;
                })
                .join(' + ');
              return (
                <div
                  key={turn.turnId}
                  className={`di-reading-dag-node${selectedForCompare ? ' is-compare-selected' : ''}${parentCount > 1 ? ' is-multi-parent' : ''}`}
                  data-reading-dag-turn-id={turn.turnId}
                  data-derives-kind={turn.derivesKind}
                  data-parent-count={parentCount}
                >
                  <div className="di-reading-dag-node__meta">
                    <Button
                      size="small"
                      appearance="transparent"
                      className="di-reading-dag-node__index-btn"
                      onClick={() => onSelectTurn?.(turn.turnId)}
                    >
                      <span className="di-reading-dag-node__index">{`#${idx + 1}`}</span>
                    </Button>
                    <Badge
                      appearance="tint"
                      color={derivesBadgeColor(turn.derivesKind)}
                      size="small"
                      shape="rounded"
                      className="di-reading-dag-node__badge"
                    >
                      {t(`deepInquiryPanorama.readingDag.derives_${turn.derivesKind}`)}
                    </Badge>
                    {turn.lens && (
                      <Badge
                        appearance="tint"
                        color="subtle"
                        size="small"
                        shape="rounded"
                        data-testid={`di-dag-lens-${turn.turnId}`}
                      >
                        {t('deepInquiryPanorama.readingDag.lensBadge', { lens: turn.lens })}
                      </Badge>
                    )}
                    {parentCount > 0 && (
                      <span
                        className="di-muted-hint di-reading-dag-node__parents"
                        data-testid={`di-dag-parents-${turn.turnId}`}
                      >
                        {`${t('deepInquiryPanorama.readingDag.parentsLabel', { count: parentCount })} (${parentSummary})`}
                      </span>
                    )}
                  </div>

                  <ToggleButton
                    size="small"
                    appearance={selectedForCompare ? 'primary' : 'secondary'}
                    className="di-reading-dag-node__compare-btn"
                    checked={selectedForCompare}
                    disabled={busy}
                    data-testid={`di-dag-compare-toggle-${turn.turnId}`}
                    onClick={() => onToggleCompareTurn(turn.turnId)}
                  >
                    {selectedForCompare
                      ? t('deepInquiryPanorama.readingDag.compareSelectedBadge')
                      : t('deepInquiryPanorama.readingDag.compareSelectToggle')}
                  </ToggleButton>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </section>
  );
}
