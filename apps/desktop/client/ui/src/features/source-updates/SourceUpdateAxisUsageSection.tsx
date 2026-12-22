import type { SourceUpdateReadView } from '@closure/shared-contracts';
import type { Translate } from '../world-state/worldLabels';

type SourceUpdateAxisUsage = NonNullable<SourceUpdateReadView['axisUsage']>;

export interface SourceUpdateAxisUsageSectionProps {
  readonly axisUsage: SourceUpdateAxisUsage;
  readonly t: Translate;
}

export function SourceUpdateAxisUsageSection({ axisUsage, t }: SourceUpdateAxisUsageSectionProps) {
  return (
    <>
      <p className="source-updates-identity">
        {t('sourceUpdates.axisUsage.chapterScope', { id: axisUsage.chapterId })}
      </p>
      <p className="source-updates-note">
        {t(`sourceUpdates.axisUsage.coverage.${axisUsage.coverage}`)}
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
                ? axis.gaps.map((gap) => t(`sourceUpdates.axisUsage.gapLabels.${gap}`)).join(' · ')
                : t('sourceUpdates.axisUsage.noGaps')}
            </p>
          </li>
        ))}
      </ul>
      {axisUsage.gaps.length > 0 && (
        <p className="source-updates-note">
          {t('sourceUpdates.axisUsage.gaps')}
          {axisUsage.gaps.map((gap) => t(`sourceUpdates.axisUsage.gapLabels.${gap}`)).join(' · ')}
        </p>
      )}
    </>
  );
}
