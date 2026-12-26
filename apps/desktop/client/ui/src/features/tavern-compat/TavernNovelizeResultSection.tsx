import { useMemo } from 'react';
import type { TavernNovelizePromptPreviewResult } from '@closure/shared-contracts';
import { Badge, FluentIcon } from '../../shared/components/fluent';
import {
  AlertBanner,
  InlineNotice,
  type AlertBannerAction,
} from '../../shared/components/feedback';
import { Collapsible } from '../../shared/components/Collapsible';
import type { TavernTranslateFn } from './tavernCompatI18n';
import {
  formatTavernNovelizerFallbackReason,
  formatTavernNovelizerJudgeIssue,
  getTavernSegmentBucketLabel,
  type NovelizerBucketCounts,
} from './tavernNovelizerHelpers';

export interface TavernNovelizeResultSectionProps {
  t: TavernTranslateFn;
  result: TavernNovelizePromptPreviewResult;
  bucketStats: NovelizerBucketCounts;
  totalAttempts: number;
  running: boolean;
  isSandboxShowcase: boolean;
  dismissedDecisionBar: boolean;
  onRetryTwoMore: () => void;
  onAdoptLocalFallback: () => void;
  onLoadRejectedCandidate: () => void;
}

export function TavernNovelizeResultSection({
  t,
  result,
  bucketStats,
  totalAttempts,
  running,
  isSandboxShowcase,
  dismissedDecisionBar,
  onRetryTwoMore,
  onAdoptLocalFallback,
  onLoadRejectedCandidate,
}: TavernNovelizeResultSectionProps) {
  const showJudgeDecisionBar =
    result.judgeVerdict === 'rejected_fallback_local' &&
    result.canRequestMoreRetries &&
    !dismissedDecisionBar;

  const decisionBarActions = useMemo<AlertBannerAction[]>(() => {
    const list: AlertBannerAction[] = [
      {
        label: t('tavernCompat.novelizer.retryTwoMoreBtn'),
        appearance: 'primary',
        icon: <FluentIcon name="refresh" />,
        disabled: running || isSandboxShowcase,
        'data-testid': 'tavern-novelizer-retry-2-btn',
        onClick: onRetryTwoMore,
      },
      {
        label: t('tavernCompat.novelizer.adoptLocalBtn'),
        appearance: 'secondary',
        icon: <FluentIcon name="check" />,
        disabled: running,
        'data-testid': 'tavern-novelizer-adopt-local-btn',
        onClick: onAdoptLocalFallback,
      },
    ];
    if (result.lastRejectedCandidate) {
      list.push({
        label: t('tavernCompat.novelizer.loadRejectedCandidateBtn'),
        appearance: 'subtle',
        icon: <FluentIcon name="edit" />,
        disabled: running || isSandboxShowcase,
        'data-testid': 'tavern-novelizer-load-rejected-btn',
        onClick: onLoadRejectedCandidate,
      });
    }
    return list;
  }, [
    isSandboxShowcase,
    onAdoptLocalFallback,
    onLoadRejectedCandidate,
    onRetryTwoMore,
    result.lastRejectedCandidate,
    running,
    t,
  ]);

  const verdictBadgeColor =
    result.judgeVerdict === 'accepted'
      ? 'success'
      : result.judgeVerdict === 'rejected_fallback_local'
        ? 'warning'
        : 'subtle';

  const verdictBadgeText =
    result.judgeVerdict === 'accepted'
      ? t('tavernCompat.novelizer.verdictAccepted', { attempts: totalAttempts })
      : result.judgeVerdict === 'rejected_fallback_local'
        ? t('tavernCompat.novelizer.verdictRejected', { attempts: totalAttempts })
        : t('tavernCompat.novelizer.verdictLocalOnly');

  return (
    <>
      <div className="tavern-novelizer-telemetry" data-testid="tavern-novelizer-result-summary">
        <div className="tavern-novelizer-badge-row">
          <Badge
            appearance="tint"
            color="informative"
            size="small"
            data-testid="tavern-novelizer-stat-frozen"
          >
            {t('tavernCompat.novelizer.statFrozen', { count: bucketStats.frozen })}
          </Badge>
          <Badge
            appearance="tint"
            color="warning"
            size="small"
            data-testid="tavern-novelizer-stat-rp"
          >
            {t('tavernCompat.novelizer.statRpStripped', { count: bucketStats.rpStripped })}
          </Badge>
          <Badge
            appearance="tint"
            color="brand"
            size="small"
            data-testid="tavern-novelizer-stat-rewrite"
          >
            {t('tavernCompat.novelizer.statRewritten', { count: bucketStats.rewritten })}
          </Badge>
          <Badge
            appearance="tint"
            color="success"
            size="small"
            data-testid="tavern-novelizer-stat-kept"
          >
            {t('tavernCompat.novelizer.statKept', { count: bucketStats.kept })}
          </Badge>
        </div>

        <div className="tavern-novelizer-badge-row">
          <Badge
            appearance="tint"
            color="informative"
            size="small"
            className="tavern-badge-neutral"
            data-testid="tavern-novelizer-splitter-badge"
          >
            {result.splitterBackend === 'decision_model'
              ? t('tavernCompat.novelizer.splitterDecisionModel')
              : t('tavernCompat.novelizer.splitterHeuristic')}
          </Badge>
          <Badge
            appearance="tint"
            color={verdictBadgeColor}
            size="small"
            data-testid="tavern-novelizer-judge-badge"
          >
            {verdictBadgeText}
          </Badge>
        </div>

        {result.fellBackToLocal &&
        result.fallbackReason &&
        result.judgeVerdict !== 'rejected_fallback_local' ? (
          <InlineNotice intent="info" compact animated={false}>
            {formatTavernNovelizerFallbackReason(result.fallbackReason, t)}
          </InlineNotice>
        ) : null}

        <Collapsible
          defaultOpen={false}
          headerClassName="tavern-collapsible-header"
          bodyClassName="tavern-collapsible-body"
          header={
            <span>
              {t('tavernCompat.novelizer.segmentsToggleHeader', {
                segments: result.segments.length,
                rpCount: result.strippedRpLines.length,
              })}
            </span>
          }
        >
          <div className="tavern-novelizer-segments-body">
            <div className="tavern-novelizer-subblock">
              <div className="tavern-marker-preview__title">
                {t('tavernCompat.novelizer.strippedRpTitle')}
              </div>
              {result.strippedRpLines.length > 0 ? (
                <ul
                  className="tavern-novelizer-rp-list"
                  data-testid="tavern-novelizer-stripped-rp-list"
                >
                  {result.strippedRpLines.map((line, idx) => (
                    <li key={`${idx}-${line.slice(0, 24)}`} className="closure-mono">
                      {line}
                    </li>
                  ))}
                </ul>
              ) : (
                <span className="closure-muted">{t('tavernCompat.novelizer.strippedRpEmpty')}</span>
              )}
            </div>

            <div className="tavern-novelizer-subblock">
              <div className="tavern-marker-preview__title">
                {t('tavernCompat.novelizer.segmentsTitle')}
              </div>
              <div
                className="tavern-novelizer-segment-list"
                data-testid="tavern-novelizer-segments-list"
              >
                {result.segments.map((seg) => (
                  <div key={seg.index} className="tavern-novelizer-segment-row">
                    <Badge
                      appearance="tint"
                      color={
                        seg.bucket === 'explicit_safety_lift'
                          ? 'informative'
                          : seg.bucket === 'rp_only'
                            ? 'warning'
                            : seg.bucket === 'rewrite_novel'
                              ? 'brand'
                              : 'success'
                      }
                      size="small"
                    >
                      {getTavernSegmentBucketLabel(t, seg.bucket)}
                    </Badge>
                    {seg.frozenAnchorId ? (
                      <span className="closure-chip closure-mono">{seg.frozenAnchorId}</span>
                    ) : null}
                    {seg.stripped ? (
                      <Badge appearance="outline" color="warning" size="small">
                        {t('tavernCompat.novelizer.segmentStrippedTag')}
                      </Badge>
                    ) : null}
                    <span className="tavern-novelizer-segment-row__preview">{seg.preview}</span>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </Collapsible>
      </div>

      {showJudgeDecisionBar ? (
        <AlertBanner
          intent="warning"
          compact
          animated={false}
          title={t('tavernCompat.novelizer.decisionBarTitle')}
          actions={decisionBarActions}
          data-testid="tavern-novelizer-judge-decision-banner"
        >
          <span className="tavern-novelizer-issues-stack">
            <span>
              {t('tavernCompat.novelizer.decisionBarSubtitle', { attempts: totalAttempts })}
            </span>
            {result.judgeIssues.map((issue, idx) => (
              <span
                key={`${idx}-${issue.slice(0, 24)}`}
                className="tavern-novelizer-issue-item"
                data-testid={`tavern-novelizer-judge-issue-${idx}`}
              >
                • {formatTavernNovelizerJudgeIssue(issue, t)}
              </span>
            ))}
          </span>
        </AlertBanner>
      ) : null}
    </>
  );
}
