import type {
  CoverageDimensionAudit,
  CoverageMapAuditReport,
  PresuppositionSymptom,
} from '@closure/shared-contracts';
import { useAppStore } from '../../../shared/store/appStore';
import { useDeepInquiryStore } from '../../../shared/store/deepInquiryStore';
import { useI18n } from '../../../shared/i18n/useI18n';
import { Badge, Button, FluentIcon, ProgressBar } from '../../../shared/components/fluent';
import { EmptyState } from '../../../shared/components/shells/EmptyState';
import { AnimatedMetric } from '../../../shared/components/motion';
import { dispatchDeepCreativeHandoff, resolveRunHandoffTrackMeta } from './deepCreativeHandoff';

export interface SemanticCoverageAuditViewProps {
  runId?: string;
  audit: CoverageMapAuditReport | null;
  compact?: boolean;
}

const DIMENSION_LABEL_KEYS: Record<CoverageDimensionAudit['dimension'], string> = {
  rulesAndCost: 'deepCreative.v2.scenarios.radarRulesAndCost',
  factionsAndStakes: 'deepCreative.v2.scenarios.radarFactionsAndStakes',
  dailyTexture: 'deepCreative.v2.scenarios.radarDailyTexture',
  historyAndTaboos: 'deepCreative.v2.scenarios.radarHistoryAndTaboos',
  narrativeHooks: 'deepCreative.v2.scenarios.radarNarrativeHooks',
};

function severityBadgeColor(
  severity: PresuppositionSymptom['severity'],
): 'danger' | 'warning' | 'informative' {
  if (severity === 'high') return 'danger';
  if (severity === 'medium') return 'warning';
  return 'informative';
}

export function SemanticCoverageAuditView({
  runId,
  audit,
  compact = false,
}: SemanticCoverageAuditViewProps) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const { t } = useI18n(resolvedLocale);

  if (!audit) {
    return (
      <section className="di-coverage-audit" data-testid="di-coverage-audit-empty">
        <EmptyState
          decorated={false}
          iconName="dataUsage"
          title={t('deepInquiryPanorama.coverage.emptyAuditTitle')}
          description={t('deepInquiryPanorama.coverage.emptyAuditDesc')}
        />
      </section>
    );
  }

  const clampedRate = Math.max(0, Math.min(100, Math.round(audit.overallClosureRate)));

  const getRunTrackMeta = () => {
    if (!runId) return {};
    const di = useDeepInquiryStore.getState();
    const matchedRun =
      di.diCurrentDetail?.run?.runId === runId
        ? di.diCurrentDetail.run
        : di.diRuns.find((r) => r.runId === runId);
    return resolveRunHandoffTrackMeta(matchedRun);
  };

  const handlePullBlindSpot = (dimensionTitle: string, blindSpot: string) => {
    dispatchDeepCreativeHandoff({
      target: 'leader_chat',
      ...(runId ? { runId } : {}),
      ...getRunTrackMeta(),
      sourceLabel: dimensionTitle,
      prompt: t('deepInquiryPanorama.coverage.pullBlindSpotPrompt', {
        dimension: dimensionTitle,
        blindSpot,
      }),
    });
  };

  const handlePullSymptom = (symptom: PresuppositionSymptom) => {
    dispatchDeepCreativeHandoff({
      target: 'leader_chat',
      ...(runId ? { runId } : {}),
      ...getRunTrackMeta(),
      sourceLabel: symptom.premise,
      prompt: t('deepInquiryPanorama.coverage.pullSymptomPrompt', {
        premise: symptom.premise,
        risk: symptom.unexaminedRisk,
        probe: symptom.suggestedProbe,
      }),
    });
  };

  return (
    <section
      className={`di-coverage-audit${compact ? ' di-coverage-audit--compact' : ''}`}
      data-testid="di-semantic-coverage-audit"
    >
      <header className="di-coverage-audit__summary">
        <div className="di-coverage-audit__headline">
          <div className="di-coverage-audit__title-row">
            <FluentIcon name="dataUsage" />
            <h3 className="di-section-title">{t('deepInquiryPanorama.coverage.title')}</h3>
          </div>
          <div className="di-coverage-audit__rate" data-testid="di-coverage-overall-rate">
            <span className="di-coverage-audit__rate-label">
              {t('deepInquiryPanorama.coverage.overallClosureLabel')}
            </span>
            <strong className="di-coverage-audit__rate-value">
              <AnimatedMetric value={clampedRate} format={{ useGrouping: false }} />%
            </strong>
          </div>
        </div>

        <ProgressBar value={clampedRate / 100} thickness="large" />

        <div className="di-coverage-audit__pills">
          <Badge appearance="tint" size="small" shape="rounded">
            {t('deepInquiryPanorama.coverage.nodesMetric', {
              done: audit.completedNodes,
              total: audit.totalNodes,
            })}
          </Badge>
          <Badge appearance="outline" size="small" shape="rounded">
            {t('deepInquiryPanorama.coverage.cardsMetric', {
              verified: audit.verifiedCards,
              total: audit.totalCards,
            })}
          </Badge>
          {audit.openGapsCount > 0 && (
            <Badge appearance="tint" color="warning" size="small" shape="rounded">
              {t('deepInquiryPanorama.coverage.openGapsMetric', {
                count: audit.openGapsCount,
              })}
            </Badge>
          )}
          {audit.unresolvedContradictionsCount > 0 && (
            <Badge appearance="tint" color="danger" size="small" shape="rounded">
              {t('deepInquiryPanorama.coverage.contradictionsMetric', {
                count: audit.unresolvedContradictionsCount,
              })}
            </Badge>
          )}
        </div>
      </header>

      <div className="di-coverage-audit__dimensions">
        <h4 className="di-section-title">{t('deepInquiryPanorama.coverage.dimensionsTitle')}</h4>
        <div className="di-coverage-dim-grid">
          {audit.dimensions.map((dim) => {
            const dimTitle = t(DIMENSION_LABEL_KEYS[dim.dimension]);
            const score = Math.max(0, Math.min(100, Math.round(dim.closureScore)));
            return (
              <article
                key={dim.dimension}
                className="di-coverage-dim-card"
                data-coverage-dimension={dim.dimension}
              >
                <div className="di-coverage-dim-card__head">
                  <strong className="di-coverage-dim-card__title">{dimTitle}</strong>
                  <span className="di-coverage-dim-card__score">{score}%</span>
                </div>
                <ProgressBar value={score / 100} />
                <div className="di-coverage-dim-card__stats">
                  <span className="di-muted-hint">
                    {t('deepInquiryPanorama.coverage.evidenceCount', {
                      count: dim.verifiedEvidenceCount,
                    })}
                  </span>
                  <span className="di-muted-hint">
                    {t('deepInquiryPanorama.coverage.openGapCount', { count: dim.openGapCount })}
                  </span>
                  <span className="di-muted-hint">
                    {t('deepInquiryPanorama.coverage.presupposeCount', {
                      count: dim.presuppositionCount,
                    })}
                  </span>
                </div>

                {!compact && dim.blindSpots.length > 0 && (
                  <div className="di-coverage-dim-card__blindspots">
                    <span className="di-field-label">
                      {t('deepInquiryPanorama.coverage.blindSpotsLabel')}
                    </span>
                    {dim.blindSpots.map((spot, idx) => (
                      <div key={`${dim.dimension}-bs-${idx}`} className="di-coverage-blindspot-row">
                        <span className="di-coverage-blindspot-row__text">{spot}</span>
                        <Button
                          size="small"
                          appearance="subtle"
                          className="di-coverage-blindspot-row__action"
                          icon={<FluentIcon name="chat" />}
                          data-testid={`di-blindspot-pull-chat-${dim.dimension}-${idx}`}
                          onClick={() => handlePullBlindSpot(dimTitle, spot)}
                        >
                          {t('deepInquiryPanorama.header.pullToChatBtn')}
                        </Button>
                      </div>
                    ))}
                  </div>
                )}
              </article>
            );
          })}
        </div>
      </div>

      {!compact && (
        <div className="di-coverage-audit__symptoms" data-testid="di-presuppose-symptoms">
          <h4 className="di-section-title">{t('deepInquiryPanorama.coverage.symptomsTitle')}</h4>
          {audit.presuppositionSymptoms.length === 0 ? (
            <p className="di-muted-hint">{t('deepInquiryPanorama.coverage.symptomsEmpty')}</p>
          ) : (
            <div className="di-symptom-list">
              {audit.presuppositionSymptoms.map((sym) => (
                <article
                  key={sym.symptomId}
                  className="di-symptom-card"
                  data-symptom-id={sym.symptomId}
                  data-symptom-severity={sym.severity}
                >
                  <div className="di-symptom-card__head">
                    <Badge
                      appearance="tint"
                      color={severityBadgeColor(sym.severity)}
                      size="small"
                      shape="rounded"
                    >
                      {t(`deepInquiryPanorama.coverage.severity_${sym.severity}`)}
                    </Badge>
                    <Badge appearance="outline" size="small" shape="rounded">
                      {t(DIMENSION_LABEL_KEYS[sym.dimension])}
                    </Badge>
                    <Button
                      size="small"
                      appearance="subtle"
                      icon={<FluentIcon name="chat" />}
                      data-testid={`di-symptom-pull-chat-${sym.symptomId}`}
                      onClick={() => handlePullSymptom(sym)}
                    >
                      {t('deepInquiryPanorama.header.pullToChatBtn')}
                    </Button>
                  </div>
                  <div className="di-symptom-card__line">
                    <strong>{t('deepInquiryPanorama.coverage.premiseLabel')}:</strong>{' '}
                    <span>{sym.premise}</span>
                  </div>
                  <div className="di-symptom-card__line">
                    <strong>{t('deepInquiryPanorama.coverage.riskLabel')}:</strong>{' '}
                    <span>{sym.unexaminedRisk}</span>
                  </div>
                  <div className="di-symptom-card__line">
                    <strong>{t('deepInquiryPanorama.coverage.probeLabel')}:</strong>{' '}
                    <span>{sym.suggestedProbe}</span>
                  </div>
                </article>
              ))}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
