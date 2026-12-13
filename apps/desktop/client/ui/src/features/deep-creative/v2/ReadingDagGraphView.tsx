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

  if (!graph || graph.turns.length === 0) {
    return (
      <section className="di-reading-dag" data-testid="di-reading-dag-empty">
        <div className="di-reading-dag__head">
          <FluentIcon name="branch" />
          <h4 className="di-section-title">{t('deepInquiryPanorama.readingDag.title')}</h4>
        </div>
        <p className="di-muted-hint">{t('deepInquiryPanorama.readingDag.emptyGraph')}</p>
      </section>
    );
  }

  const turnIndexById = new Map<string, number>();
  graph.turns.forEach((turn, idx) => {
    turnIndexById.set(turn.turnId, idx + 1);
  });

  return (
    <section className="di-reading-dag" data-testid="di-reading-dag-graph">
      <header className="di-reading-dag__head">
        <div className="di-reading-dag__title-row">
          <FluentIcon name="branch" />
          <h4 className="di-section-title">{t('deepInquiryPanorama.readingDag.title')}</h4>
          <span className="di-muted-hint" data-testid="di-reading-dag-stats">
            {t('deepInquiryPanorama.readingDag.statsSummary', {
              turns: graph.turnCount,
              fork: graph.forkCount,
              compare: graph.compareCount,
              reread: graph.rereadCount,
              presuppose: graph.presupposeCount,
            })}
          </span>
        </div>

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
      </header>

      {graph.lenses.length > 0 && (
        <div className="di-reading-dag__lenses" data-testid="di-reading-dag-lenses">
          {graph.lenses.map((lens) => (
            <Badge key={lens} appearance="outline" size="small" shape="rounded">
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
                  onClick={() => onSelectTurn?.(turn.turnId)}
                >
                  <span className="di-reading-dag-node__index">{`#${idx + 1}`}</span>
                </Button>
                <Badge
                  appearance="tint"
                  color={derivesBadgeColor(turn.derivesKind)}
                  size="small"
                  shape="rounded"
                >
                  {t(`deepInquiryPanorama.readingDag.derives_${turn.derivesKind}`)}
                </Badge>
                {turn.lens && (
                  <Badge
                    appearance="outline"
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
                appearance={selectedForCompare ? 'primary' : 'subtle'}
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
    </section>
  );
}
