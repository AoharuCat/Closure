import type { SourceUpdateReadView } from '@closure/shared-contracts';
import { Collapsible } from '../../shared/components/Collapsible';
import { InlineNotice } from '../../shared/components/feedback';
import type { Translate } from '../world-state/worldLabels';

type SourceUpdateAxisUsage = NonNullable<SourceUpdateReadView['axisUsage']>;

export interface SourceUpdateAxisUsageSectionProps {
  readonly axisUsage: SourceUpdateAxisUsage;
  readonly inProgress?: boolean;
  readonly t: Translate;
}

export function SourceUpdateAxisUsageSection({
  axisUsage,
  inProgress = false,
  t,
}: SourceUpdateAxisUsageSectionProps) {
  if (inProgress && axisUsage.coverage !== 'qualified') {
    return (
      <InlineNotice
        intent="neutral"
        compact
        animated={false}
        role="status"
        className="source-updates-note"
      >
        {t('sourceUpdates.awaitingReceipt')}
      </InlineNotice>
    );
  }
  const gapSummary =
    axisUsage.gaps.length > 0
      ? axisUsage.gaps.map((gap) => t(`sourceUpdates.axisUsage.gapLabels.${gap}`)).join(' · ')
      : null;

  return (
    <>
      <p className="source-updates-note">
        {t(`sourceUpdates.axisUsage.coverage.${axisUsage.coverage}`)}
      </p>
      {gapSummary && (
        <p className="source-updates-note">
          {t('sourceUpdates.axisUsage.gaps')}
          {gapSummary}
        </p>
      )}
      <Collapsible
        className="closure-disclosure source-updates-tech-disclosure"
        headerClassName="closure-disclosure__trigger"
        bodyClassName="closure-disclosure__body"
        chevron="start"
        chevronIcons={{ closed: 'chevron_right', open: 'expand_more' }}
        header={t('sourceUpdates.axisUsage.detailsToggle')}
      >
        <p className="source-updates-identity">
          {t('sourceUpdates.axisUsage.chapterScope', { id: axisUsage.chapterId })}
        </p>
        <ul className="source-updates-results" aria-label={t('sourceUpdates.axisUsage.rows')}>
          {axisUsage.rows.map((axis) => (
            <li key={axis.stepId} aria-label={t(`worldState.axisLabels.${axis.axis}`)}>
              <strong>{t(`worldState.axisLabels.${axis.axis}`)}</strong>
              <dl className="source-updates-stages">
                <div>
                  <dt>{t('sourceUpdates.axisUsage.qualification')}</dt>
                  <dd>{t(`sourceUpdates.axisUsage.qualifications.${axis.qualification}`)}</dd>
                </div>
                <div>
                  <dt>{t('sourceUpdates.axisUsage.accounting')}</dt>
                  <dd>{t(`sourceUpdates.axisUsage.accountings.${axis.accounting}`)}</dd>
                </div>
              </dl>
              <p className="source-updates-note">
                {t('sourceUpdates.axisUsage.gaps')}
                {axis.gaps.length
                  ? axis.gaps
                      .map((gap) => t(`sourceUpdates.axisUsage.gapLabels.${gap}`))
                      .join(' · ')
                  : t('sourceUpdates.axisUsage.noGaps')}
              </p>
            </li>
          ))}
        </ul>
      </Collapsible>
    </>
  );
}
