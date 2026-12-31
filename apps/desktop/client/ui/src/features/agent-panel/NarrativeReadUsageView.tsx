import './agent-narrative-incidents.css';
import { useEffect, useId, useState, type ReactNode } from 'react';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { Button } from '../../shared/components/fluent';
import { InlineNotice } from '../../shared/components/feedback';
import { AnimatedMetric, SpringCollapse } from '../../shared/components/motion';
import {
  describeEstablishedCount,
  describeScopeH,
  describeScopePov,
  describeScopeT,
  describeSdkContribution,
  getNarrativeReadTone,
  isColdStartNoChaptersUsage,
  isScopePendingUsage,
  type ExtractedToolNarrativeReadUsage,
  type NarrativeReadUsage,
  type TurnNarrativeReadSummary,
} from './narrativeReadUsage';
import { toolLabel } from './toolMeta';

const METRIC_COUNT_TOKEN = '__CLOSURE_METRIC_COUNT__';

function renderAnimatedCountTemplate(template: string, value: number, locale: string): ReactNode {
  const parts = template.split(METRIC_COUNT_TOKEN);
  if (parts.length !== 2) return template;
  return (
    <>
      {parts[0]}
      <AnimatedMetric value={value} locales={locale} />
      {parts[1]}
    </>
  );
}

function openSdkNwmIndexSettings(): void {
  useAppStore.getState().openSettingsSection('kb-index', 'kb-index-sdk-nwm-section');
  if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
    window.requestAnimationFrame(() => {
      document
        .getElementById('kb-index-sdk-nwm-section')
        ?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  }
}

interface HeaderBadgesProps {
  extracted: ExtractedToolNarrativeReadUsage;
  isLegacyNarrativeTool?: boolean;
}

export function NarrativeReadHeaderBadges({
  extracted,
  isLegacyNarrativeTool = false,
}: HeaderBadgesProps) {
  const locale = useAppStore((s) => s.resolvedLocale);
  const { t } = useI18n(locale);

  if (extracted.kind === 'malformed') {
    return (
      <span className="agent-tool-card-narrative-badges" data-narrative-extract="malformed">
        <span className="agent-narrative-badge agent-narrative-badge--status-unavailable">
          {t('agent.narrativeRead.malformedReceipt')}
        </span>
      </span>
    );
  }

  if (extracted.kind === 'none') {
    if (!isLegacyNarrativeTool) return null;
    return (
      <span className="agent-tool-card-narrative-badges" data-narrative-extract="legacy">
        <span className="agent-narrative-badge agent-narrative-badge--legacy">
          {t('agent.narrativeRead.legacyToolBadge')}
        </span>
      </span>
    );
  }

  const usage = extracted.usage;
  if (!usage) return null;

  const tone = extracted.kind === 'error-with-usage' ? 'unavailable' : getNarrativeReadTone(usage);
  const isScopePending = extracted.kind === 'valid' && tone === 'scope-pending';
  const sdkSummary = describeSdkContribution(usage.sdk);

  let sdkLabel: ReactNode;
  if (sdkSummary.mode === 'not-recorded') {
    sdkLabel = t('agent.narrativeRead.sdkBadgeNotRecorded');
  } else if (sdkSummary.mode === 'disabled') {
    sdkLabel = t('agent.narrativeRead.sdkBadgeDisabled');
  } else if (sdkSummary.mode === 'ready-delivered') {
    sdkLabel = renderAnimatedCountTemplate(
      t('agent.narrativeRead.sdkBadgeReadyDelivered', {
        count: METRIC_COUNT_TOKEN,
      }),
      sdkSummary.deliveredHitCount,
      locale,
    );
  } else if (sdkSummary.mode === 'ready-zero') {
    sdkLabel = t('agent.narrativeRead.sdkBadgeReadyZero');
  } else if (sdkSummary.mode === 'index-required') {
    sdkLabel = t('agent.narrativeRead.sdkBadgeIndexRequired');
  } else {
    sdkLabel = t('agent.narrativeRead.sdkBadgeUnavailable');
  }

  return (
    <span
      className="agent-tool-card-narrative-badges"
      data-narrative-extract={extracted.kind}
      data-narrative-kind={usage.kind}
      data-narrative-status={usage.status}
      data-narrative-tone={tone}
      data-narrative-actual-time={usage.actualTime}
      data-narrative-sdk-mode={sdkSummary.mode}
    >
      {isScopePending ? (
        <span className="agent-narrative-badge agent-narrative-badge--status-scope-pending">
          {isColdStartNoChaptersUsage(usage)
            ? t('agent.narrativeRead.badge_coldStartNoChapters')
            : t('agent.narrativeRead.badge_scopePending')}
        </span>
      ) : (
        <>
          <span className={`agent-narrative-badge agent-narrative-badge--status-${tone}`}>
            {t(`agent.narrativeRead.kind_${usage.kind}`)} ·{' '}
            {t(`agent.narrativeRead.status_${usage.status}`)}
          </span>
          <span className={`agent-narrative-badge agent-narrative-badge--time-${usage.actualTime}`}>
            {t(`agent.narrativeRead.actualTime_${usage.actualTime}`)}
          </span>
        </>
      )}
      {(!isScopePending || sdkSummary.mode !== 'not-recorded') && (
        <span
          className={`agent-narrative-badge agent-narrative-badge--sdk-${sdkSummary.mode}`}
          data-narrative-sdk-badge={sdkSummary.mode}
        >
          {sdkLabel}
        </span>
      )}
      {sdkSummary.mode === 'index-required' && (
        <span
          role="button"
          tabIndex={0}
          className="narrative-read-usage__action-link"
          data-narrative-sdk-open-index-action=""
          onClick={(e) => {
            e.stopPropagation();
            openSdkNwmIndexSettings();
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              e.stopPropagation();
              openSdkNwmIndexSettings();
            }
          }}
        >
          {t('agent.sdkActionBuildNow')}
        </span>
      )}
    </span>
  );
}

interface DetailProps {
  usage: NarrativeReadUsage;
  toolName?: string;
  compact?: boolean;
}

export function NarrativeReadUsageDetail({ usage, toolName, compact = false }: DetailProps) {
  const locale = useAppStore((s) => s.resolvedLocale);
  const { t } = useI18n(locale);

  const tone = getNarrativeReadTone(usage);
  const isScopePending = tone === 'scope-pending';
  const sdkSummary = describeSdkContribution(usage.sdk);
  const sourceCount = describeEstablishedCount(usage.sourceCount);
  const assertionCount = describeEstablishedCount(usage.assertionCount);

  let sdkDetailText: string;
  if (sdkSummary.mode === 'not-recorded') {
    sdkDetailText = t('agent.narrativeRead.sdkDetailNotRecorded');
  } else if (sdkSummary.mode === 'disabled') {
    sdkDetailText = t('agent.narrativeRead.sdkDetailDisabled');
  } else if (sdkSummary.mode === 'ready-delivered') {
    sdkDetailText = t('agent.narrativeRead.sdkDetailReadyDelivered', {
      delivered: sdkSummary.deliveredHitCount,
      multipath: sdkSummary.candidates.multipath,
      neighbors: sdkSummary.candidates.neighbors,
    });
  } else if (sdkSummary.mode === 'ready-zero') {
    sdkDetailText = t('agent.narrativeRead.sdkDetailReadyZero', {
      multipath: sdkSummary.candidates.multipath,
      neighbors: sdkSummary.candidates.neighbors,
    });
  } else if (sdkSummary.mode === 'index-required') {
    sdkDetailText = t('agent.narrativeRead.sdkDetailIndexRequired', {
      reason: sdkSummary.reason,
    });
  } else {
    sdkDetailText = t('agent.narrativeRead.sdkDetailUnavailable', {
      reason: sdkSummary.reason,
    });
  }

  const scopeH = usage.scope ? describeScopeH(usage.scope.h) : undefined;
  const scopeT = usage.scope ? describeScopeT(usage.scope.t) : undefined;
  const scopePov = usage.scope ? describeScopePov(usage.scope.pov) : undefined;

  let scopeHText = '';
  if (scopeH) {
    if (scopeH.kind === 'chapter-bounded') {
      const flags: string[] = [];
      if (scopeH.includeTargetPreEdit) flags.push(t('agent.narrativeRead.scopeHFlagPreEdit'));
      if (scopeH.includeTargetPublished) flags.push(t('agent.narrativeRead.scopeHFlagPublished'));
      const base = t('agent.narrativeRead.scopeHChapterBounded', {
        ordinal: scopeH.targetOrdinal,
      });
      scopeHText = flags.length > 0 ? `${base} (${flags.join(', ')})` : base;
    } else if (scopeH.kind === 'whole-book-author-plan') {
      scopeHText = t('agent.narrativeRead.scopeHWholeBook');
    } else {
      scopeHText = t('agent.narrativeRead.scopeHUnavailable', { reason: scopeH.reason });
    }
  }

  let scopeTText = '';
  if (scopeT) {
    if (scopeT.kind === 'actual-ordinal-bound') {
      scopeTText = t('agent.narrativeRead.scopeTActualOrdinal', {
        domainId: scopeT.domainId,
        revision: scopeT.revision,
        point: scopeT.point,
      });
    } else if (scopeT.kind === 'ordinal-bound') {
      scopeTText = t('agent.narrativeRead.scopeTLegacyOrdinal', {
        ceiling: scopeT.ceiling,
      });
    } else {
      scopeTText = t('agent.narrativeRead.scopeTUnknown', {
        reason: scopeT.reason,
      });
    }
  }

  let scopePovText = '';
  if (scopePov) {
    if (scopePov.kind === 'author') {
      scopePovText = t('agent.narrativeRead.scopePovAuthor');
    } else if (scopePov.kind === 'reader') {
      scopePovText = t('agent.narrativeRead.scopePovReader');
    } else if (scopePov.kind === 'character') {
      scopePovText =
        scopePov.cardId && scopePov.cardId !== scopePov.subjectId
          ? t('agent.narrativeRead.scopePovCharacterWithCard', {
              subjectId: scopePov.subjectId,
              cardId: scopePov.cardId,
            })
          : t('agent.narrativeRead.scopePovCharacter', {
              subjectId: scopePov.subjectId,
            });
    } else {
      scopePovText = t('agent.narrativeRead.scopePovUnavailable', {
        reason: scopePov.reason,
      });
    }
  }

  const showStoryUnverifiedNote =
    usage.kind === 'story' &&
    usage.actualTime === 'unverified' &&
    scopeT?.kind === 'actual-ordinal-bound';

  return (
    <div
      className={`agent-narrative-usage-detail agent-narrative-usage-detail--${tone}${compact ? ' agent-narrative-usage-detail--compact' : ''}`}
      data-testid="narrative-read-usage-detail"
      data-narrative-kind={usage.kind}
      data-narrative-status={usage.status}
      data-narrative-tone={tone}
      data-narrative-actual-time={usage.actualTime}
      data-narrative-sdk-mode={sdkSummary.mode}
    >
      <div className="agent-narrative-usage-head">
        {toolName && <span className="agent-narrative-usage-tool">{toolLabel(toolName, t)}</span>}
        {isScopePending ? (
          <span className="agent-narrative-badge agent-narrative-badge--status-scope-pending">
            {isColdStartNoChaptersUsage(usage)
              ? t('agent.narrativeRead.badge_coldStartNoChapters')
              : t('agent.narrativeRead.badge_scopePending')}
          </span>
        ) : (
          <>
            <span className={`agent-narrative-badge agent-narrative-badge--status-${tone}`}>
              {t(`agent.narrativeRead.kind_${usage.kind}`)} ·{' '}
              {t(`agent.narrativeRead.status_${usage.status}`)}
            </span>
            <span
              className={`agent-narrative-badge agent-narrative-badge--time-${usage.actualTime}`}
            >
              {t(`agent.narrativeRead.actualTime_${usage.actualTime}`)}
            </span>
          </>
        )}
      </div>

      {isScopePending && (
        <div
          className="agent-narrative-usage-prep-note"
          data-testid="narrative-read-scope-pending-note"
        >
          {isColdStartNoChaptersUsage(usage)
            ? t('agent.narrativeRead.prepDetail_coldStartNoChapters')
            : t('agent.narrativeRead.prepDetail_scopePending')}
        </div>
      )}

      {!isScopePending && showStoryUnverifiedNote && (
        <div className="agent-narrative-usage-story-time-note">
          {t('agent.narrativeRead.actualTimeUnverifiedStoryNote')}
        </div>
      )}

      {(!isScopePending || sdkSummary.mode !== 'not-recorded') && (
        <div
          className="agent-narrative-usage-row agent-narrative-usage-row--sdk"
          data-sdk-mode={sdkSummary.mode}
        >
          <span>{sdkDetailText}</span>
          {sdkSummary.mode === 'index-required' && (
            <Button
              appearance="transparent"
              size="small"
              type="button"
              className="narrative-read-usage__action-link"
              data-narrative-sdk-open-index-action=""
              onClick={(e) => {
                e.stopPropagation();
                openSdkNwmIndexSettings();
              }}
            >
              {t('agent.sdkActionBuildNow')}
            </Button>
          )}
        </div>
      )}

      {usage.scope ? (
        <div className="agent-narrative-usage-scope">
          <div className="agent-narrative-usage-scope-item">
            <span className="agent-narrative-usage-label">
              {t('agent.narrativeRead.scopeLabelH')}:
            </span>{' '}
            <span>{scopeHText}</span>
          </div>
          <div className="agent-narrative-usage-scope-item">
            <span className="agent-narrative-usage-label">
              {t('agent.narrativeRead.scopeLabelT')}:
            </span>{' '}
            <span>{scopeTText}</span>
            {scopeT?.kind === 'actual-ordinal-bound' && (
              <code
                className="agent-narrative-scope-coord"
                data-scope-t-domain={scopeT.domainId}
                data-scope-t-revision={String(scopeT.revision)}
                data-scope-t-point={scopeT.point}
              >
                {scopeT.coordinateText}
              </code>
            )}
          </div>
          <div className="agent-narrative-usage-scope-item">
            <span className="agent-narrative-usage-label">
              {t('agent.narrativeRead.scopeLabelPov')}:
            </span>{' '}
            <span>{scopePovText}</span>
          </div>
          <div className="agent-narrative-usage-scope-item">
            <span className="agent-narrative-usage-label">
              {t('agent.narrativeRead.scopeLabelWork')}:
            </span>{' '}
            <code
              className="agent-narrative-scope-coord"
              title={usage.scope.contextSha256}
              data-context-sha256={usage.scope.contextSha256}
            >
              {usage.scope.workId} · {usage.scope.contextSha256.slice(0, 12)}
            </code>
          </div>
        </div>
      ) : !isScopePending ? (
        <div className="agent-narrative-usage-scope-empty">
          {t('agent.narrativeRead.scopeNotReported')}
        </div>
      ) : null}

      {(!isScopePending || sourceCount.established || assertionCount.established) && (
        <div className="agent-narrative-usage-counts">
          <span className="agent-narrative-usage-label">
            {t('agent.narrativeRead.countsLabel')}:
          </span>
          <span
            className="agent-narrative-usage-count-chip"
            data-count-established={sourceCount.established ? 'true' : 'false'}
          >
            {sourceCount.established
              ? renderAnimatedCountTemplate(
                  t('agent.narrativeRead.sourceCountValue', { count: METRIC_COUNT_TOKEN }),
                  sourceCount.count,
                  locale,
                )
              : t('agent.narrativeRead.sourceCountUnknown')}
          </span>
          <span
            className="agent-narrative-usage-count-chip"
            data-count-established={assertionCount.established ? 'true' : 'false'}
          >
            {assertionCount.established
              ? renderAnimatedCountTemplate(
                  t('agent.narrativeRead.assertionCountValue', { count: METRIC_COUNT_TOKEN }),
                  assertionCount.count,
                  locale,
                )
              : t('agent.narrativeRead.assertionCountUnknown')}
          </span>
        </div>
      )}

      {!isScopePending && usage.gaps.length > 0 && (
        <div className="agent-narrative-usage-gaps">
          <div className="agent-narrative-usage-gaps-title">
            {renderAnimatedCountTemplate(
              t('agent.narrativeRead.gapsLabel', { count: METRIC_COUNT_TOKEN }),
              usage.gaps.length,
              locale,
            )}
          </div>
          <ul className="agent-narrative-usage-gap-list">
            {usage.gaps.map((gap, idx) => (
              <li key={`${idx}-${gap}`} className="agent-narrative-usage-gap-item">
                {gap}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

interface TurnSummaryProps {
  summary: TurnNarrativeReadSummary;
  recallEntryId?: string;
  onOpenRecall?: (entryId: string, trigger?: HTMLButtonElement | null) => void;
}

export function NarrativeTurnReadSummaryView({
  summary,
  recallEntryId,
  onOpenRecall,
}: TurnSummaryProps) {
  const locale = useAppStore((s) => s.resolvedLocale);
  const { t } = useI18n(locale);
  const [expanded, setExpanded] = useState(false);
  const detailsId = useId();

  useEffect(() => {
    setExpanded(false);
  }, [summary.turnId, summary.targetMessageId]);

  const isScopePendingOnly =
    summary.state === 'unavailable' &&
    summary.reads.length > 0 &&
    summary.canceledToolNames.length === 0 &&
    summary.failedReads.length === 0 &&
    summary.pendingToolNames.length === 0 &&
    summary.reads.every((r) => isScopePendingUsage(r.usage));

  const isSdkDegraded = summary.sdkOverview.mode === 'degraded';
  const isSdkIndexRequired =
    summary.sdkOverview.mode === 'degraded' && summary.sdkOverview.state === 'index-required';

  const hasUnavailableGap =
    summary.state === 'unavailable' &&
    (summary.reads.length > 0 ||
      summary.failedReads.length > 0 ||
      summary.canceledToolNames.length > 0);

  // Wave 15 declutter (Branch A): hide normal "used", "not-read", and prep/scope-pending cards
  // from the default chat stream; surface a single human-readable InlineNotice ONLY when a genuine
  // degraded / unavailable / index-required gap occurred.
  const hasRealGap =
    !isScopePendingOnly &&
    (summary.state === 'partial' ||
      hasUnavailableGap ||
      summary.failedReads.length > 0 ||
      isSdkDegraded);

  if (!hasRealGap) {
    return null;
  }

  const baseMessage =
    summary.state === 'unavailable'
      ? t('agent.narrativeRead.turnState_unavailable')
      : summary.state === 'partial'
        ? t('agent.narrativeRead.turnState_partial')
        : isSdkIndexRequired
          ? t('agent.narrativeRead.sdkBadgeIndexRequired')
          : t('agent.narrativeRead.sdkBadgeUnavailable');

  const noticeMessageParts: string[] = [baseMessage];
  if (isSdkIndexRequired && baseMessage !== t('agent.narrativeRead.sdkBadgeIndexRequired')) {
    noticeMessageParts.push(t('agent.narrativeRead.sdkBadgeIndexRequired'));
  } else if (
    isSdkDegraded &&
    !isSdkIndexRequired &&
    baseMessage !== t('agent.narrativeRead.sdkBadgeUnavailable')
  ) {
    noticeMessageParts.push(t('agent.narrativeRead.sdkBadgeUnavailable'));
  }
  if (summary.canceledToolNames.length > 0) {
    noticeMessageParts.push(
      t('agent.narrativeRead.turnCanceledTools', {
        tools: summary.canceledToolNames.map((n) => toolLabel(n, t)).join(', '),
      }),
    );
  }
  const noticeMessage = noticeMessageParts.join(' · ');

  return (
    <div
      className={`agent-narrative-turn-summary agent-narrative-turn-summary--${summary.state}`}
      data-testid="agent-narrative-turn-summary"
      data-turn-id={summary.turnId}
      data-turn-read-state={summary.state}
      data-turn-evidence-delivery={summary.evidenceDelivery}
      data-turn-sdk-mode={summary.sdkOverview.mode}
    >
      <InlineNotice
        intent="warning"
        compact
        animated={false}
        className="agent-narrative-turn-notice"
        action={
          summary.hasExpandableDetails
            ? {
                label: expanded
                  ? t('agent.narrativeRead.turnCollapseDetails')
                  : t('agent.narrativeRead.turnExpandDetails'),
                onClick: () => setExpanded((v) => !v),
                appearance: 'subtle',
              }
            : undefined
        }
      >
        <span className="agent-narrative-turn-notice__row">
          <span>{noticeMessage}</span>
          {isSdkIndexRequired && (
            <Button
              type="button"
              appearance="subtle"
              size="small"
              className="narrative-read-usage__action-link"
              data-narrative-turn-sdk-open-index-action=""
              onClick={(e) => {
                e.stopPropagation();
                openSdkNwmIndexSettings();
              }}
            >
              {t('agent.sdkActionBuildNow')}
            </Button>
          )}
        </span>
      </InlineNotice>

      {summary.hasExpandableDetails && (
        <SpringCollapse open={expanded} id={detailsId}>
          <div className="agent-narrative-turn-body">
            {summary.reads.map((entry, idx) => (
              <NarrativeReadUsageDetail
                key={`${entry.messageId}-${entry.toolCallId ?? idx}`}
                usage={entry.usage}
                toolName={entry.toolName}
                compact
              />
            ))}

            {summary.failedReads.map((failed, idx) => (
              <div
                key={`failed-${failed.messageId}-${failed.toolCallId ?? idx}`}
                className="agent-narrative-turn-failed-item"
              >
                <span className="agent-narrative-usage-tool">
                  {toolLabel(failed.toolName ?? '', t)}
                </span>
                <span>
                  {failed.reason === 'malformed-metadata'
                    ? t('agent.narrativeRead.malformedReceipt')
                    : t('agent.narrativeRead.status_unavailable')}
                </span>
              </div>
            ))}

            {summary.legacyReads.map((legacy, idx) => (
              <div
                key={`legacy-${legacy.messageId}-${legacy.toolCallId ?? idx}`}
                className="agent-narrative-turn-legacy-item"
              >
                <span className="agent-narrative-usage-tool">
                  {toolLabel(legacy.toolName ?? '', t)}
                </span>
                <span>{t('agent.narrativeRead.legacyToolBadge')}</span>
              </div>
            ))}

            <div className="agent-narrative-turn-locator">
              {recallEntryId && onOpenRecall ? (
                <Button
                  appearance="transparent"
                  size="small"
                  type="button"
                  className="agent-narrative-turn-recall-btn"
                  onClick={(event) => onOpenRecall(recallEntryId, event.currentTarget)}
                >
                  {t('agent.narrativeRead.openRecallEvidence', { entryId: recallEntryId })}
                </Button>
              ) : (
                <span className="agent-narrative-turn-no-locator">
                  {t('agent.narrativeRead.noRecallLocator')}
                </span>
              )}
            </div>
          </div>
        </SpringCollapse>
      )}
    </div>
  );
}
