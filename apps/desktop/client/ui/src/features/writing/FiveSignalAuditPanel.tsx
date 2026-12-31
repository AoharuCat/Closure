import { useMemo } from 'react';
import { Collapsible } from '../../shared/components/Collapsible';
import { InlineNotice } from '../../shared/components/feedback';
import { Badge, Button, FluentIcon } from '../../shared/components/fluent';
import { PanelBody, PanelHeader, PanelShell } from '../../shared/components/panel';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import type {
  FiveSignalAuditSummary,
  FiveSignalKey,
  FiveSignalStatus,
} from '../../shared/store/chainTimeline';
import { getSceneCraftAnnotationId, resolveReviewDimensionLabel } from './inlineReviewAnnotations';
import './writingReviewCards.css';

const SIGNAL_ORDER: readonly FiveSignalKey[] = ['goal', 'polarity', 'infoGap', 'staging', 'voice'];

const CLASSIFICATION_KEY_MAP: Readonly<Record<string, string>> = {
  aligned: 'writingPage.directorReview.verdict.aligned',
  organic_elevation: 'writingPage.directorReview.verdict.organicElevation',
  execution_drift: 'writingPage.directorReview.verdict.executionDrift',
  mixed: 'writingPage.directorReview.verdict.mixed',
};

const ACTION_KEY_MAP: Readonly<Record<string, string>> = {
  accept: 'writingPage.directorReview.action.accept',
  accept_and_sync_plan: 'writingPage.directorReview.action.acceptAndSyncPlan',
  revise_draft: 'writingPage.directorReview.action.reviseDraft',
  escalate_author: 'writingPage.directorReview.action.escalateAuthor',
};

export interface FiveSignalAuditPanelProps {
  audit?: FiveSignalAuditSummary | null;
  onFocusAnnotation?: (annotationId: string) => void;
  className?: string;
}

function signalStatusColor(status: FiveSignalStatus): 'danger' | 'warning' | 'informative' {
  if (status === 'drifted') return 'danger';
  if (status === 'elevated') return 'warning';
  return 'informative';
}

export function FiveSignalAuditPanel({
  audit,
  onFocusAnnotation,
  className,
}: FiveSignalAuditPanelProps) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const { t, tOr } = useI18n(resolvedLocale);

  const grouped = useMemo(() => {
    const drifted: FiveSignalKey[] = [];
    const elevated: FiveSignalKey[] = [];
    const quiet: FiveSignalKey[] = [];
    if (!audit) return { drifted, elevated, quiet };
    for (const key of SIGNAL_ORDER) {
      const status = audit.fiveSignals[key];
      if (status === 'drifted') drifted.push(key);
      else if (status === 'elevated') elevated.push(key);
      else quiet.push(key);
    }
    return { drifted, elevated, quiet };
  }, [audit]);

  const shellClass = ['five-signal-panel', className].filter(Boolean).join(' ');

  if (!audit) {
    return (
      <PanelShell
        surface="layer"
        fill={false}
        className={shellClass}
        data-testid="five-signal-audit-panel"
      >
        <PanelHeader
          title={t('writingPage.directorReview.panelTitle')}
          icon={<FluentIcon name="eye" width={14} height={14} />}
        />
        <PanelBody className="five-signal-panel__body">
          <InlineNotice intent="neutral" compact>
            {t('writingPage.directorReview.emptyHint')}
          </InlineNotice>
        </PanelBody>
      </PanelShell>
    );
  }

  const verdictKey = audit.classification
    ? CLASSIFICATION_KEY_MAP[audit.classification]
    : undefined;
  const verdictLabel = audit.classification
    ? verdictKey
      ? t(verdictKey)
      : typeof tOr === 'function'
        ? tOr(`writingPage.directorReview.verdict.${audit.classification}`, audit.classification)
        : t(`writingPage.directorReview.verdict.${audit.classification}`)
    : null;
  const actionKey = audit.recommendedAction ? ACTION_KEY_MAP[audit.recommendedAction] : undefined;
  const actionLabel = audit.recommendedAction
    ? actionKey
      ? t(actionKey)
      : typeof tOr === 'function'
        ? tOr(
            `writingPage.directorReview.action.${audit.recommendedAction}`,
            audit.recommendedAction,
          )
        : t(`writingPage.directorReview.action.${audit.recommendedAction}`)
    : null;
  const hasAttentionSignals = grouped.drifted.length > 0 || grouped.elevated.length > 0;

  return (
    <PanelShell
      surface="layer"
      fill={false}
      className={shellClass}
      data-testid="five-signal-audit-panel"
    >
      <PanelHeader
        title={t('writingPage.directorReview.panelTitle')}
        icon={<FluentIcon name="eye" width={14} height={14} />}
      />
      <PanelBody className="five-signal-panel__body">
        {verdictLabel || actionLabel ? (
          <div className="five-signal-verdict" data-testid="five-signal-verdict">
            {verdictLabel ? (
              <div className="five-signal-verdict__head">
                <span className="five-signal-verdict__title">{verdictLabel}</span>
              </div>
            ) : null}
            {actionLabel ? <p className="five-signal-verdict__action">{actionLabel}</p> : null}
          </div>
        ) : null}

        {hasAttentionSignals ? (
          <div className="five-signal-group" data-testid="five-signal-attention-group">
            {[...grouped.drifted, ...grouped.elevated].map((key) => {
              const status = audit.fiveSignals[key];
              const isDrifted = status === 'drifted';
              return (
                <div
                  key={key}
                  className={`five-signal-row five-signal-row--${status}`}
                  data-signal-key={key}
                  data-signal-status={status}
                >
                  <span className="five-signal-row__name">
                    <FluentIcon name={isDrifted ? 'error' : 'warning'} width={13} height={13} />
                    {t(`writingPage.directorReview.signal.${key}`)}
                  </span>
                  <Badge
                    appearance="tint"
                    color={signalStatusColor(status)}
                    size="small"
                    shape="rounded"
                  >
                    {t(
                      isDrifted
                        ? 'writingPage.directorReview.severityBlock'
                        : 'writingPage.directorReview.statusElevated',
                    )}
                  </Badge>
                </div>
              );
            })}
          </div>
        ) : null}

        {grouped.quiet.length > 0 ? (
          <Collapsible
            defaultOpen={false}
            className="five-signal-pass-fold"
            headerClassName="five-signal-pass-fold__head"
            bodyClassName="five-signal-pass-fold__body"
            data-testid="five-signal-pass-fold"
            header={
              <span data-testid="five-signal-pass-summary">
                {t('writingPage.directorReview.quietSummary', { count: grouped.quiet.length })}
              </span>
            }
          >
            {grouped.quiet.map((key) => {
              const status = audit.fiveSignals[key];
              return (
                <div
                  key={key}
                  className={`five-signal-row five-signal-row--${status}`}
                  data-signal-key={key}
                  data-signal-status={status}
                >
                  <span className="five-signal-row__name">
                    {t(`writingPage.directorReview.signal.${key}`)}
                  </span>
                  <span>
                    {t(
                      status === 'pass'
                        ? 'writingPage.directorReview.statusPass'
                        : 'writingPage.directorReview.statusNa',
                    )}
                  </span>
                </div>
              );
            })}
          </Collapsible>
        ) : null}

        {audit.organicElevationHighlights.length > 0 ? (
          <div className="five-signal-elevation" data-testid="five-signal-elevation-box">
            <span className="five-signal-group__label">
              {t('writingPage.directorReview.elevationTitle')}
            </span>
            <ul className="five-signal-elevation__list">
              {audit.organicElevationHighlights.map((item, idx) => (
                <li key={`${idx}-${item.slice(0, 20)}`}>{item}</li>
              ))}
            </ul>
          </div>
        ) : null}

        {audit.executionDriftBlockers.length > 0 ? (
          <div className="five-signal-group" data-testid="five-signal-blockers">
            <span className="five-signal-group__label">
              {t('writingPage.directorReview.blockersTitle')}
            </span>
            <ul className="five-signal-blockers__list">
              {audit.executionDriftBlockers.map((item, idx) => (
                <li key={`${idx}-${item.slice(0, 20)}`}>{item}</li>
              ))}
            </ul>
          </div>
        ) : null}

        {audit.sceneCraftFindings.length > 0 ? (
          <div className="five-signal-group" data-testid="five-signal-findings">
            <span className="five-signal-group__label">
              {t('writingPage.directorReview.findingsTitle')}
            </span>
            {audit.sceneCraftFindings.map((finding, idx) => {
              const annotationId = getSceneCraftAnnotationId(finding, idx);
              const isBlock = finding.severity === 'block';
              const isInfo = finding.severity === 'info';
              const dimLabel = resolveReviewDimensionLabel(finding.dimension, t, tOr);
              return (
                <article
                  key={annotationId}
                  className={`five-signal-finding five-signal-finding--${finding.severity}`}
                  data-testid="five-signal-finding-card"
                  data-annotation-id={annotationId}
                  data-severity={finding.severity}
                >
                  <div className="five-signal-finding__head">
                    <span className="five-signal-finding__dim">{dimLabel}</span>
                    <Badge
                      appearance="tint"
                      color={isBlock ? 'danger' : isInfo ? 'informative' : 'warning'}
                      size="small"
                      shape="rounded"
                    >
                      {t(
                        isBlock
                          ? 'writingPage.directorReview.severityBlock'
                          : isInfo
                            ? 'writingPage.directorReview.statusElevated'
                            : 'writingPage.directorReview.severityWarn',
                      )}
                    </Badge>
                  </div>
                  <p className="five-signal-finding__summary">{finding.summary}</p>
                  {onFocusAnnotation && !isInfo ? (
                    <div className="five-signal-finding__actions">
                      <Button
                        appearance="subtle"
                        size="small"
                        type="button"
                        data-testid={`focus-annotation-${annotationId}`}
                        onClick={() => onFocusAnnotation(annotationId)}
                      >
                        {t('writingPage.directorReview.locateInProse')}
                      </Button>
                    </div>
                  ) : null}
                </article>
              );
            })}
          </div>
        ) : null}
      </PanelBody>
    </PanelShell>
  );
}
