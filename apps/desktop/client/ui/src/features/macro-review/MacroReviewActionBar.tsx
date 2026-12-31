import { Button, Field, FluentIcon, Select } from '../../shared/components/fluent';
import { InlineNotice, StatusIndicator } from '../../shared/components/feedback';
import type { MacroReviewListItemDto } from '../../shared/api/cocreationKernel';
import type { TranslateVars } from '../../shared/i18n/useI18n';

export type MacroReviewTranslate = (key: string, vars?: TranslateVars) => string;

export interface MacroReviewActionBarProps {
  items: readonly MacroReviewListItemDto[];
  selectedReviewId: string | null;
  phaseTitlesById?: Readonly<Record<string, string>>;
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

const BARE_VOL_ID_RE = /^vol(?:ume)?[-_](\d+)$/i;
const BARE_UNIT_ID_RE = /^unit-\d+-\d+$/i;

function formatRecordOption(
  item: MacroReviewListItemDto,
  t: MacroReviewTranslate,
  phaseTitlesById?: Readonly<Record<string, string>>,
): string {
  const scopeLabel = item.milestoneIncluded
    ? t('cocreation.macroReview.scope.milestone')
    : item.scopeLevel === 'volume'
      ? t('cocreation.macroReview.scope.volume')
      : t('cocreation.macroReview.scope.unit');
  const chapterRange = t('cocreation.macroReview.action.chapterRange', {
    start: item.startChapterOrder,
    end: item.endChapterOrder,
  });
  const mappedTitle = phaseTitlesById?.[item.targetId]?.trim();
  const volMatch = BARE_VOL_ID_RE.exec(item.targetId.trim());
  const targetLabel =
    mappedTitle && !BARE_VOL_ID_RE.test(mappedTitle)
      ? mappedTitle
      : volMatch?.[1]
        ? t('cocreation.macroReview.action.volumeNumber', { index: volMatch[1] })
        : item.milestoneIncluded ||
            item.targetId === 'milestone-full-book' ||
            BARE_UNIT_ID_RE.test(item.targetId.trim())
          ? ''
          : item.targetId;
  return [scopeLabel, targetLabel, chapterRange].filter(Boolean).join(' · ');
}

export function MacroReviewActionBar({
  items,
  selectedReviewId,
  phaseTitlesById,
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
                    {formatRecordOption(item, t, phaseTitlesById)}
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
