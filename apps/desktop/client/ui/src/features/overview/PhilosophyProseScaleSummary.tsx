import type { CreativePhilosophy, ProseScaleCalibration } from '@closure/shared-contracts';
import { Badge, Button, FluentIcon } from '../../shared/components/fluent';

export interface PhilosophyProseScaleSummaryProps {
  calibration?: ProseScaleCalibration;
  legacyExpressionLight?: string;
  legacyRubrics?: readonly string[];
  onOpenWritingRules: () => void;
  t: (key: string, vars?: Record<string, string | number>) => string;
}

/** Read-only Overview summary linked to the single editable source in WritingRulesPage. */
export function PhilosophyProseScaleSummary({
  calibration,
  legacyExpressionLight,
  legacyRubrics = [],
  onOpenWritingRules,
  t,
}: PhilosophyProseScaleSummaryProps) {
  const calibratedLight = calibration?.expressionLight;
  const calibratedLightNote = calibration?.customLightNote?.trim() || '';
  const calibratedRulers = calibration?.primaryRulers ?? [];
  const calibratedGuardrail = calibration?.guardrailRuler;
  const fallbackLight = legacyExpressionLight?.trim() || '';

  return (
    <div className="overview-philosophy__subcard" data-testid="philosophy-prose-scale-card">
      <div className="overview-philosophy__subcard-head">
        <div className="overview-philosophy__subcard-title-wrap">
          <span className="overview-contract-label">
            {t('overview.philosophy.proseScaleSummaryTitle')}
          </span>
        </div>
        <Button
          size="small"
          appearance="secondary"
          icon={<FluentIcon name="openInNew" />}
          data-testid="philosophy-open-writing-rules-btn"
          onClick={onOpenWritingRules}
        >
          {t('overview.philosophy.proseScaleOpenBtn')}
        </Button>
      </div>
      <p className="overview-philosophy__hint">{t('overview.philosophy.proseScaleSummaryHint')}</p>
      <div className="overview-philosophy__sync-rows">
        <div className="overview-philosophy__sync-row" data-testid="philosophy-prose-scale-light">
          <span className="overview-philosophy__sync-label">
            {t('overview.philosophy.expressionLightSourceLabel')}
          </span>
          <div className="overview-philosophy__sync-values">
            {calibratedLight ? (
              <>
                <Badge
                  size="small"
                  appearance="tint"
                  color="brand"
                  data-testid="philosophy-prose-light-badge"
                >
                  {t(`writingRulesStudio.proseScale.light_${calibratedLight}`)}
                </Badge>
                {calibratedLightNote && (
                  <span className="overview-philosophy__hint">{calibratedLightNote}</span>
                )}
              </>
            ) : fallbackLight ? (
              <>
                <Badge
                  size="small"
                  appearance="outline"
                  color="subtle"
                  data-testid="philosophy-prose-light-legacy"
                >
                  {fallbackLight}
                </Badge>
                <Badge size="small" appearance="tint" color="informative">
                  {t('overview.philosophy.proseScaleLegacyBadge')}
                </Badge>
              </>
            ) : (
              <span className="overview-philosophy__hint">
                {t('overview.philosophy.proseScaleUnset')}
              </span>
            )}
          </div>
        </div>

        <div className="overview-philosophy__sync-row" data-testid="philosophy-prose-scale-rulers">
          <span className="overview-philosophy__sync-label">
            {t('overview.philosophy.coreProseRubricsLabel')}
          </span>
          <div className="overview-philosophy__sync-values">
            {calibratedRulers.length > 0 ? (
              <>
                {calibratedRulers.map((axis) => (
                  <Badge
                    key={axis}
                    size="small"
                    appearance="tint"
                    color="brand"
                    data-testid={`philosophy-prose-ruler-${axis}`}
                  >
                    {t(`writingRulesStudio.proseScale.ruler_${axis}`)}
                  </Badge>
                ))}
                {calibratedGuardrail && (
                  <Badge
                    size="small"
                    appearance="outline"
                    color="informative"
                    data-testid="philosophy-prose-guardrail-badge"
                  >
                    {t('overview.philosophy.proseScaleGuardrailPrefix', {
                      ruler: t(`writingRulesStudio.proseScale.ruler_${calibratedGuardrail}`),
                    })}
                  </Badge>
                )}
              </>
            ) : legacyRubrics.length > 0 ? (
              <>
                {legacyRubrics.map((item) => (
                  <Badge
                    key={item}
                    size="small"
                    appearance="outline"
                    color="subtle"
                    data-testid="philosophy-prose-rubric-legacy"
                  >
                    {item}
                  </Badge>
                ))}
                <Badge size="small" appearance="tint" color="informative">
                  {t('overview.philosophy.proseScaleLegacyBadge')}
                </Badge>
              </>
            ) : (
              <span className="overview-philosophy__hint">
                {t('overview.philosophy.proseScaleUnset')}
              </span>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

export type LegacyPhilosophyFallbackFields = Pick<
  CreativePhilosophy,
  'expressionLightSource' | 'coreProseRubrics'
>;
