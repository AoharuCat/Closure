import type {
  MacroIssueCode,
  MacroIssueFinding,
  MacroReviewReport,
} from '@closure/shared-contracts';
import { Badge, Button, FluentIcon } from '../../shared/components/fluent';
import { InlineNotice } from '../../shared/components/feedback';
import { Collapsible } from '../../shared/components/Collapsible';
import { LoadingState } from '../../shared/components/shells';
import type {
  MacroReviewChunkDto,
  MacroReviewCostEstimateDto,
  ReadMacroReviewTelemetryIpcResult,
} from '../../shared/api/cocreationKernel';
import type { TranslateVars } from '../../shared/i18n/useI18n';

export type MacroPulseTranslate = (key: string, vars?: TranslateVars) => string;

export const MACRO_ISSUE_I18N_KEY_MAP: Readonly<Record<MacroIssueCode, string>> = {
  homogenized_plot_solution: 'cocreation.macroReview.issue.homogenizedPlotSolution',
  power_cost_inflation: 'cocreation.macroReview.issue.powerCostInflation',
  resource_scarcity_evaporation: 'cocreation.macroReview.issue.resourceScarcityEvaporation',
  character_growth_stagnation: 'cocreation.macroReview.issue.characterGrowthStagnation',
  character_toolization: 'cocreation.macroReview.issue.characterToolization',
  character_voice_drift: 'cocreation.macroReview.issue.characterVoiceDrift',
  world_amnesia_zero_aftermath: 'cocreation.macroReview.issue.worldAmnesiaZeroAftermath',
  zombie_setting_asset: 'cocreation.macroReview.issue.zombieSettingAsset',
  suspense_shelf_life_expired: 'cocreation.macroReview.issue.suspenseShelfLifeExpired',
  epistemic_gap_stall: 'cocreation.macroReview.issue.epistemicGapStall',
  timeline_density_distortion: 'cocreation.macroReview.issue.timelineDensityDistortion',
  prose_style_drift: 'cocreation.macroReview.issue.proseStyleDrift',
  cross_chapter_ai_cliche_ngram: 'cocreation.macroReview.issue.crossChapterAiClicheNgram',
  depiction_repetition_fatigue: 'cocreation.macroReview.issue.depictionRepetitionFatigue',
  depiction_long_forget_gap: 'cocreation.macroReview.issue.depictionLongForgetGap',
  volume_settlement_weak: 'cocreation.macroReview.issue.volumeSettlementWeak',
  post_volume_sag_risk: 'cocreation.macroReview.issue.postVolumeSagRisk',
  author_flow_cold_streak: 'cocreation.macroReview.issue.authorFlowColdStreak',
  ink_allocation_inverted: 'cocreation.macroReview.issue.inkAllocationInverted',
};

export function formatMacroIssueText(
  finding: Pick<MacroIssueFinding, 'issueCode' | 'params'>,
  t: MacroPulseTranslate,
): string {
  const key = MACRO_ISSUE_I18N_KEY_MAP[finding.issueCode];
  return t(key, finding.params as TranslateVars);
}

export interface MacroReviewPulseCardProps {
  report: MacroReviewReport;
  costEstimate: MacroReviewCostEstimateDto | null;
  chunks?: readonly MacroReviewChunkDto[];
  fromCache?: boolean;
  sandboxReadonly?: boolean;
  readOnly?: boolean;
  runningLayer2: boolean;
  onStartLayer2: () => void;
  t: MacroPulseTranslate;
}

function severityColor(
  severity: MacroIssueFinding['severity'],
): 'danger' | 'warning' | 'informative' {
  if (severity === 'blocker') return 'danger';
  if (severity === 'warning') return 'warning';
  return 'informative';
}

export function MacroReviewPulseCard({
  report,
  costEstimate,
  chunks = [],
  fromCache = false,
  sandboxReadonly = false,
  readOnly = false,
  runningLayer2,
  onStartLayer2,
  t,
}: MacroReviewPulseCardProps) {
  const { layer1 } = report;
  const completedChunks = chunks.filter((c) => c.status === 'completed').length;
  const hasResumableChunks =
    completedChunks > 0 && (report.status === 'cancelled' || report.status === 'failed');
  const blockedLayer2 = sandboxReadonly || readOnly;
  const usdLabel = costEstimate
    ? `$${costEstimate.estimatedUsdLow.toFixed(3)}–$${costEstimate.estimatedUsdHigh.toFixed(3)}`
    : null;

  return (
    <section className="mr-card mr-card--surface mr-card--highlight" data-testid="macro-pulse-card">
      <div className="mr-row mr-row--wrap mr-row--between">
        <h3 className="mr-col__title">
          <FluentIcon name="flash" />
          {t('cocreation.macroReview.pulse.title')}
        </h3>
        <div className="mr-chips">
          <Badge size="small" appearance="tint" color="informative">
            {t('cocreation.macroReview.pulse.freeBadge')}
          </Badge>
          {fromCache && (
            <Badge size="small" appearance="outline" color="subtle">
              {t('cocreation.macroReview.pulse.cachedBadge')}
            </Badge>
          )}
        </div>
      </div>

      <p className="mr-muted">{t('cocreation.macroReview.pulse.subtitle')}</p>

      <div className="mr-kpi-row">
        <div className="mr-kpi">
          <span className="mr-kpi__label">{t('cocreation.macroReview.pulse.kpiChapters')}</span>
          <span className="mr-kpi__value">{layer1.chapterCount}</span>
        </div>
        <div className="mr-kpi">
          <span className="mr-kpi__label">{t('cocreation.macroReview.pulse.kpiFindings')}</span>
          <span className="mr-kpi__value">{layer1.findings.length}</span>
        </div>
        <div className="mr-kpi">
          <span className="mr-kpi__label">{t('cocreation.macroReview.pulse.kpiMainRatio')}</span>
          <span className="mr-kpi__value">{Math.round(layer1.craftRatio * 100)}%</span>
        </div>
        <div className="mr-kpi">
          <span className="mr-kpi__label">
            {t('cocreation.macroReview.pulse.kpiBreathingRatio')}
          </span>
          <span className="mr-kpi__value">{Math.round(layer1.indulgentRatio * 100)}%</span>
        </div>
      </div>

      {layer1.coldCraftStreak >= 6 && (
        <InlineNotice intent="info" compact>
          {t('cocreation.macroReview.pulse.coldStreakNotice', { count: layer1.coldCraftStreak })}
        </InlineNotice>
      )}

      {layer1.findings.length > 0 && (
        <div className="mr-stack mr-stack--tight">
          {layer1.findings.slice(0, 6).map((finding) => (
            <div key={finding.id} className="mr-row mr-row--wrap mr-row--between">
              <span className="mr-text">{formatMacroIssueText(finding, t)}</span>
              <Badge size="small" appearance="tint" color={severityColor(finding.severity)}>
                {t(`cocreation.macroReview.severity.${finding.severity}`)}
              </Badge>
            </div>
          ))}
        </div>
      )}

      {sandboxReadonly && (
        <InlineNotice intent="info" compact data-testid="macro-sandbox-notice">
          {t('cocreation.macroReview.pulse.sandboxReadonlyNotice')}
        </InlineNotice>
      )}

      <div className="mr-row mr-row--wrap mr-row--between">
        <div className="mr-chips">
          {costEstimate && (
            <Badge
              size="small"
              appearance="outline"
              color="subtle"
              data-testid="macro-cost-estimate-badge"
            >
              {t('cocreation.macroReview.pulse.costEstimate', {
                chunks: costEstimate.estimatedChunks,
                tokens: costEstimate.estimatedTotalTokens,
                usd: usdLabel ?? '-',
              })}
            </Badge>
          )}
          {hasResumableChunks && (
            <Badge size="small" appearance="tint" color="informative">
              {t('cocreation.macroReview.pulse.resumableChunks', { count: completedChunks })}
            </Badge>
          )}
        </div>

        <Button
          size="small"
          appearance="primary"
          icon={<FluentIcon name="sparkle" />}
          disabled={blockedLayer2 || runningLayer2}
          data-testid="macro-start-l2-btn"
          onClick={onStartLayer2}
        >
          {hasResumableChunks
            ? t('cocreation.macroReview.pulse.resumeLayer2Btn')
            : t('cocreation.macroReview.pulse.startLayer2Btn')}
        </Button>
      </div>
    </section>
  );
}

export interface MacroReviewTelemetrySectionProps {
  open: boolean;
  loading: boolean;
  telemetry: ReadMacroReviewTelemetryIpcResult | null;
  onToggle: (nextOpen: boolean) => void;
  t: MacroPulseTranslate;
}

export function MacroReviewTelemetrySection({
  open,
  loading,
  telemetry,
  onToggle,
  t,
}: MacroReviewTelemetrySectionProps) {
  return (
    <Collapsible
      open={open}
      onToggle={onToggle}
      className="mr-telemetry-card"
      headerClassName="mr-telemetry-header"
      bodyClassName="mr-telemetry-body"
      header={
        <span data-testid="macro-telemetry-toggle">
          {t('cocreation.macroReview.telemetry.title')}
        </span>
      }
    >
      {loading ? (
        <LoadingState variant="skeleton" rows={2} label={t('cocreation.common.loading')} />
      ) : !telemetry || telemetry.entries.length === 0 ? (
        <p className="mr-muted">{t('cocreation.macroReview.telemetry.empty')}</p>
      ) : (
        <>
          <span className="mr-mono">{telemetry.filePath}</span>
          {telemetry.entries.map((rec) => (
            <div key={`${rec.runId}-${rec.timestampIso}`} className="mr-item">
              <div className="mr-row mr-row--wrap mr-row--between">
                <span className="mr-mono">{rec.runId}</span>
                <span className="mr-muted">{rec.timestampIso}</span>
              </div>
              {rec.entries.map((e, idx) => (
                <div key={`${rec.runId}-${idx}`} className="mr-row mr-row--wrap mr-row--between">
                  <span className="mr-mono">
                    {e.upstreamModule} · {e.issueCode}
                  </span>
                  <Badge size="small" appearance="outline" color="subtle">
                    {e.severity}
                  </Badge>
                </div>
              ))}
            </div>
          ))}
        </>
      )}
    </Collapsible>
  );
}
