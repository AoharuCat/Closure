import { Badge, Button, Field, FluentIcon, Select } from '../../shared/components/fluent';
import { InlineNotice, StatusIndicator } from '../../shared/components/feedback';
import type {
  MacroReviewBackfillProgressDto,
  MacroReviewListItemDto,
} from '../../shared/api/cocreationKernel';
import type { TranslateVars } from '../../shared/i18n/useI18n';

export type MacroReviewTranslate = (key: string, vars?: TranslateVars) => string;

export interface MacroReviewActionBarProps {
  items: readonly MacroReviewListItemDto[];
  selectedReviewId: string | null;
  backfillProgress: MacroReviewBackfillProgressDto;
  activeStale: boolean;
  runningPulse: boolean;
  runningLayer2: boolean;
  cancelling: boolean;
  readOnly: boolean;
  onSelectReview: (reviewId: string) => void;
  onRunUnit: () => void;
  onRunVolume: () => void;
  onRunMilestone: () => void;
  onCancelLayer2: () => void;
  t: MacroReviewTranslate;
}

function formatRecordOption(item: MacroReviewListItemDto, t: MacroReviewTranslate): string {
  const scopeLabel = item.milestoneIncluded
    ? t('cocreation.macroReview.scope.milestone')
    : item.scopeLevel === 'volume'
      ? t('cocreation.macroReview.scope.volume')
      : t('cocreation.macroReview.scope.unit');
  return `${scopeLabel} · Ch.${item.startChapterOrder}–${item.endChapterOrder} · ${item.targetId}`;
}

export function MacroReviewActionBar({
  items,
  selectedReviewId,
  backfillProgress,
  activeStale,
  runningPulse,
  runningLayer2,
  cancelling,
  readOnly,
  onSelectReview,
  onRunUnit,
  onRunVolume,
  onRunMilestone,
  onCancelLayer2,
  t,
}: MacroReviewActionBarProps) {
  const showBackfill = backfillProgress.total > 0 && backfillProgress.done < backfillProgress.total;
  const busy = runningPulse || runningLayer2;

  return (
    <section className="mr-action-bar" data-testid="macro-action-bar">
      <div className="mr-row mr-row--wrap mr-row--between">
        <div className="mr-row mr-row--wrap">
          <Button
            size="small"
            appearance="primary"
            icon={<FluentIcon name="search" />}
            disabled={busy}
            data-testid="macro-run-unit-btn"
            onClick={onRunUnit}
          >
            {t('cocreation.macroReview.action.runUnit')}
          </Button>
          <Button
            size="small"
            appearance="secondary"
            icon={<FluentIcon name="book" />}
            disabled={busy}
            data-testid="macro-run-volume-btn"
            onClick={onRunVolume}
          >
            {t('cocreation.macroReview.action.runVolume')}
          </Button>
          <Button
            size="small"
            appearance="secondary"
            icon={<FluentIcon name="history" />}
            disabled={busy}
            data-testid="macro-run-milestone-btn"
            onClick={onRunMilestone}
          >
            {t('cocreation.macroReview.action.runMilestone')}
          </Button>
        </div>

        <div className="mr-row mr-row--wrap">
          {showBackfill && (
            <Badge
              size="small"
              appearance="tint"
              color="informative"
              data-testid="macro-backfill-badge"
            >
              {t('cocreation.macroReview.status.backfillProgress', {
                done: backfillProgress.done,
                total: backfillProgress.total,
              })}
            </Badge>
          )}
          {runningPulse && (
            <StatusIndicator
              status="running"
              label={t('cocreation.macroReview.status.runningPulse')}
            />
          )}
          {runningLayer2 && (
            <>
              <StatusIndicator
                status="running"
                label={t('cocreation.macroReview.status.runningLayer2')}
              />
              {!readOnly && (
                <Button
                  size="small"
                  appearance="secondary"
                  icon={<FluentIcon name="stop" />}
                  disabled={cancelling}
                  data-testid="macro-cancel-l2-btn"
                  onClick={onCancelLayer2}
                >
                  {t('cocreation.macroReview.action.cancelKeepChunks')}
                </Button>
              )}
            </>
          )}
        </div>
      </div>

      {items.length > 0 && (
        <div className="mr-row mr-row--wrap">
          <div className="mr-action-select">
            <Field label={t('cocreation.macroReview.action.historyLabel')}>
              <Select
                size="small"
                value={selectedReviewId ?? items[0]!.reviewId}
                data-testid="macro-history-select"
                onChange={(_, data) => onSelectReview(data.value)}
              >
                {items.map((item) => (
                  <option key={item.reviewId} value={item.reviewId}>
                    {formatRecordOption(item, t)}
                  </option>
                ))}
              </Select>
            </Field>
          </div>
        </div>
      )}

      {activeStale && (
        <InlineNotice intent="warning" compact data-testid="macro-stale-notice">
          {t('cocreation.macroReview.status.staleNotice')}
        </InlineNotice>
      )}
    </section>
  );
}
