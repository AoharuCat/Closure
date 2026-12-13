import type { SourceUpdateReadView } from '@closure/shared-contracts';
import { Collapsible } from '../../shared/components/Collapsible';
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
            <Collapsible
              className="closure-disclosure"
              headerClassName="closure-disclosure__trigger"
              bodyClassName="closure-disclosure__body"
              chevron="start"
              chevronIcons={{ closed: 'chevron_right', open: 'expand_more' }}
              header={t('sourceUpdates.axisUsage.callsDetail', {
                n: axis.nativeCalls.length,
              })}
            >
              <p className="source-updates-identity">
                {t('sourceUpdates.axisUsage.step', { id: axis.stepId })}
              </p>
              {axis.nativeCalls.length === 0 && <p>{t('sourceUpdates.axisUsage.unavailable')}</p>}
              {axis.nativeCalls.map((call) => (
                <div key={call.callKey}>
                  <p className="source-updates-identity">
                    {t('sourceUpdates.axisUsage.callKey', { id: call.callKey })}
                  </p>
                  <p>
                    {t('sourceUpdates.axisUsage.callUsage', {
                      tokens: call.totalTokens,
                      calls: call.calls,
                      held: call.heldTokens,
                      unknown: t(
                        `sourceUpdates.axisUsage.unknown.${call.hasUnknown ? 'yes' : 'no'}`,
                      ),
                    })}
                  </p>
                  {call.hasViolation && <p>{t('sourceUpdates.axisUsage.violation')}</p>}
                  {call.attempts.map((attempt) => (
                    <div key={attempt.attemptId}>
                      <p className="source-updates-identity">
                        {t('sourceUpdates.axisUsage.attempt', {
                          id: attempt.attemptId,
                          conversation: attempt.conversationId,
                          task: attempt.taskId,
                          status: attempt.status,
                        })}
                      </p>
                      <p>
                        {t('sourceUpdates.axisUsage.attemptUsage', {
                          tokens: attempt.tokens ?? t('sourceUpdates.axisUsage.pending'),
                          held: attempt.heldTokens,
                        })}
                      </p>
                    </div>
                  ))}
                </div>
              ))}
            </Collapsible>
          </li>
        ))}
      </ul>
      {axisUsage.gaps.length > 0 && (
        <p className="source-updates-note">
          {t('sourceUpdates.axisUsage.gaps')}
          {axisUsage.gaps.map((gap) => t(`sourceUpdates.axisUsage.gapLabels.${gap}`)).join(' · ')}
        </p>
      )}
      <section aria-label={t('sourceUpdates.axisUsage.operationTotal')}>
        <h4 className="source-updates-subtitle">{t('sourceUpdates.axisUsage.operationTotal')}</h4>
        <p className="source-updates-note">{t('sourceUpdates.axisUsage.operationScope')}</p>
        {axisUsage.nativeUsage ? (
          <>
            <dl className="source-updates-stages">
              <div>
                <dt>{t('sourceUpdates.axisUsage.tokens')}</dt>
                <dd>{axisUsage.nativeUsage.totalTokens}</dd>
              </div>
              <div>
                <dt>{t('sourceUpdates.axisUsage.calls')}</dt>
                <dd>{axisUsage.nativeUsage.calls}</dd>
              </div>
              <div>
                <dt>{t('sourceUpdates.axisUsage.held')}</dt>
                <dd>{axisUsage.nativeUsage.heldTokens}</dd>
              </div>
              <div>
                <dt>{t('sourceUpdates.axisUsage.hasUnknown')}</dt>
                <dd>
                  {t(
                    `sourceUpdates.axisUsage.unknown.${axisUsage.nativeUsage.hasUnknown ? 'yes' : 'no'}`,
                  )}
                </dd>
              </div>
            </dl>
            <p className="source-updates-note">
              {t(
                axisUsage.nativeUsage.estimated
                  ? 'sourceUpdates.axisUsage.estimated'
                  : 'sourceUpdates.axisUsage.reported',
              )}
            </p>
            {axisUsage.nativeUsage.hasViolation && <p>{t('sourceUpdates.axisUsage.violation')}</p>}
          </>
        ) : (
          <p className="source-updates-note">{t('sourceUpdates.axisUsage.unavailable')}</p>
        )}
        {axisUsage.unattributedCallKeys.length > 0 && (
          <Collapsible
            className="closure-disclosure"
            headerClassName="closure-disclosure__trigger"
            bodyClassName="closure-disclosure__body"
            chevron="start"
            chevronIcons={{ closed: 'chevron_right', open: 'expand_more' }}
            header={t('sourceUpdates.axisUsage.unattributed')}
          >
            <ul>
              {axisUsage.unattributedCallKeys.map((key) => (
                <li className="source-updates-identity" key={key}>
                  {key}
                </li>
              ))}
            </ul>
          </Collapsible>
        )}
      </section>
    </>
  );
}
