import { memo, useEffect, useRef, useState } from 'react';
import type { DeconReviewCheckpoint } from '@closure/shared-contracts';
import { Button, FluentIcon, Spinner } from '../../shared/components/fluent';
import { AnimatedMetric } from '../../shared/components/motion';
import type { useDeconStore } from '../../shared/store/deconStore';
import { renderAgentErrorMessage } from '../../shared/utils/agentErrorDisplay';
import {
  deconDimensionLabelKey,
  formatElapsedMs,
  type summarizeDeconPassStates,
} from './deconView';
import {
  renderDeconTruncatedHint,
  type DeconDetailData,
  type DeconTranslateFn,
} from './DeconCanonBrowserView';

export {
  DeconJobHeaderActions,
  type DeconHeaderJobData,
  type DeconJobHeaderActionsProps,
} from './DeconJobHeaderActions';
export type DeconJobData = DeconDetailData['job'];
export type DeconPendingReview = NonNullable<DeconDetailData['reviews']>[number];
export type DeconProgressEvent = ReturnType<typeof useDeconStore.getState>['deconProgress'][string];
export type DeconPassSummary = ReturnType<typeof summarizeDeconPassStates>[number];
export type DeconFindingLike = {
  insight: string;
  elaboration: string;
  evidence: Array<{ paraRange: { start: number; end: number }; quote: string }>;
  craftHint: { category?: string; termHint?: string; tags?: string[] } | null;
};
export type DeconCraftFindingGroup = { dim: string; findings: DeconFindingLike[] };

export interface DeconStatusBannerProps {
  banner: string;
  job: DeconJobData | null;
  liveEvent: DeconProgressEvent | undefined;
  pendingReview: DeconPendingReview | null;
  passText: (pass: string) => string;
  unitText: (unit: string) => string;
  onOpenReading: () => void;
  t: DeconTranslateFn;
}

function useLiveTickDeltaMs(active: boolean, resetKey: string): number {
  const anchorRef = useRef({ key: resetKey, at: Date.now() });
  const [deltaMs, setDeltaMs] = useState(0);
  if (anchorRef.current.key !== resetKey) anchorRef.current = { key: resetKey, at: Date.now() };
  useEffect(() => {
    setDeltaMs(0);
    if (!active) return;
    const anchor = anchorRef.current;
    // interval-guard-allow: 1s live elapsed and ETA countdown while decon job is running
    const timer = window.setInterval(() => {
      setDeltaMs(Math.max(0, Date.now() - anchor.at));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [active, resetKey]);
  return active ? deltaMs : 0;
}

export const DeconStatusBanner = memo(function DeconStatusBanner({
  banner,
  job,
  liveEvent,
  pendingReview,
  passText,
  unitText,
  onOpenReading,
  t,
}: DeconStatusBannerProps) {
  const isRunningWithPass =
    banner === 'running' && liveEvent !== undefined && liveEvent.pass !== null;
  const elapsedDeltaMs = useLiveTickDeltaMs(
    isRunningWithPass,
    `${liveEvent?.jobId ?? ''}:${liveEvent?.pass ?? ''}:${liveEvent?.unit ?? ''}:${liveEvent?.elapsedMs ?? 0}`,
  );
  const liveElapsedMs = Math.max(0, liveEvent?.elapsedMs ?? 0) + elapsedDeltaMs;
  return (
    <div className={`decon-banner decon-banner--${banner}`} data-decon-banner={banner}>
      <div className="decon-banner-main">
        <span className="decon-banner-text">
          {banner === 'pending' && t('decon.banner.pending')}
          {isRunningWithPass && (
            <>
              {t('decon.banner.running', {
                phase: `${passText(liveEvent.pass!)}${liveEvent.unit != null && liveEvent.unit !== '' ? `·${unitText(liveEvent.unit)}` : ''}`,
                elapsed: formatElapsedMs(liveElapsedMs),
              })}
            </>
          )}
          {banner === 'running' &&
            (liveEvent === undefined || liveEvent.pass === null) &&
            t('decon.status.running')}
          {banner === 'gate-paused' &&
            pendingReview !== null &&
            t('decon.banner.gate-paused', {
              checkpoint: t(`decon.review.${pendingReview.checkpoint}`),
            })}
          {banner === 'paused' && t('decon.banner.paused')}
          {banner === 'capped' && t('decon.banner.capped')}
          {banner === 'stale' && t('decon.banner.stale')}
          {banner === 'failed' &&
            t('decon.banner.failed', {
              message: job?.error ? renderAgentErrorMessage(job.error, t) : '',
            })}
          {banner === 'done' && t('decon.banner.done')}
          {banner === 'cancelled' && t('decon.banner.cancelled')}
        </span>
        {banner === 'done' && (
          <Button
            type="button"
            size="small"
            appearance="secondary"
            className="decon-banner-open"
            onClick={onOpenReading}
            data-decon-action="open-reading"
          >
            {t('decon.banner.openReading')}
          </Button>
        )}
      </div>
      {liveEvent?.note != null && liveEvent.note !== '' && (
        <div className="decon-banner-note" data-decon-banner-note="true">
          {liveEvent.note}
        </div>
      )}
    </div>
  );
});

export interface DeconReviewGateCardProps {
  checkpoint: DeconReviewCheckpoint;
  activeDetail: DeconDetailData;
  craftFindings: DeconCraftFindingGroup[];
  actionBusy: boolean;
  onApprove: (checkpoint: DeconReviewCheckpoint) => void;
  onOpenEntityDrawer?: () => void;
  t: DeconTranslateFn;
}

export const DeconReviewGateCard = memo(function DeconReviewGateCard({
  checkpoint,
  activeDetail,
  craftFindings,
  actionBusy,
  onApprove,
  onOpenEntityDrawer,
  t,
}: DeconReviewGateCardProps) {
  const renderGateBody = () => {
    if (checkpoint === 'dictionary') {
      const dictionary = activeDetail.dictionary ?? null;
      const entities = activeDetail.entities ?? [];
      return (
        <>
          <div
            className="decon-gate-section"
            data-decon-gate-dictionary={dictionary?.entries.length ?? 0}
          >
            <div className="craft-grouphead">
              <span className="craft-grouphead-name">
                {t('decon.review.dictionaryEntries', { count: dictionary?.entries.length ?? 0 })}
              </span>
            </div>
            <div className="materials-cell">
              {(dictionary?.entries ?? []).slice(0, 50).map((entry, idx) => (
                <span key={`${entry.name}-${idx}`} className="materials-chip">
                  {t('decon.review.dictionaryRow', {
                    name: entry.name,
                    type: t(`decon.entityType.${entry.type}`),
                  })}
                </span>
              ))}
              {renderDeconTruncatedHint(dictionary?.entries.length ?? 0, 50, t)}
            </div>
          </div>
          <div className="decon-gate-section" data-decon-gate-entities={entities.length}>
            <div className="craft-grouphead">
              <span className="craft-grouphead-name">
                {t('decon.review.entities', { count: entities.length })}
              </span>
            </div>
            <div className="materials-cell">
              {entities.slice(0, 50).map((entity) => (
                <span key={entity.canonicalName} className="materials-chip">
                  {t('decon.review.entityRow', {
                    name: entity.canonicalName,
                    type: t(`decon.entityType.${entity.type}`),
                    count: entity.mentionsTotal,
                  })}
                </span>
              ))}
              {renderDeconTruncatedHint(entities.length, 50, t)}
            </div>
          </div>
        </>
      );
    }
    if (checkpoint === 'canon') {
      const canon = activeDetail.canon ?? [];
      const domains = new Map<string, typeof canon>();
      for (const entry of canon) {
        const bucket = domains.get(entry.domain) ?? [];
        bucket.push(entry);
        domains.set(entry.domain, bucket);
      }
      return (
        <div className="decon-gate-section" data-decon-gate-canon={canon.length}>
          {[...domains.entries()].map(([domain, entries]) => (
            <div key={domain} className="decon-gate-domain">
              <div className="craft-grouphead">
                <span className="craft-grouphead-name">
                  {t('decon.review.canonEntries', {
                    domain: t(`decon.canonDomain.${domain}`),
                    count: entries.length,
                  })}
                </span>
              </div>
              <div className="materials-cell">
                {entries.slice(0, 20).map((entry) => (
                  <span key={entry.name} className="materials-chip" title={entry.name}>
                    {entry.name}
                  </span>
                ))}
                {renderDeconTruncatedHint(entries.length, 20, t)}
              </div>
            </div>
          ))}
          {canon.length === 0 && (
            <div className="materials-form-loading">{t('decon.output.canonEmpty')}</div>
          )}
        </div>
      );
    }
    return (
      <div className="decon-gate-section" data-decon-gate-craft={craftFindings.length}>
        {craftFindings.map((group) => (
          <div key={group.dim} className="decon-gate-domain">
            <div className="craft-grouphead">
              <span className="craft-grouphead-name">
                {t('decon.review.findingsFor', {
                  dim: t(deconDimensionLabelKey(group.dim)),
                  count: group.findings.length,
                })}
              </span>
            </div>
            {group.findings.map((finding, idx) => (
              <div key={idx} className="decon-finding" data-decon-finding={`${group.dim}:${idx}`}>
                <div className="decon-finding-insight">{finding.insight}</div>
                <div className="decon-finding-elaboration">{finding.elaboration}</div>
                {finding.evidence.map((ev, evIdx) => (
                  <blockquote key={evIdx} className="craft-compare-quote">
                    {ev.quote}
                    <span className="decon-finding-para">
                      {t('decon.review.evidencePara', {
                        start: ev.paraRange.start,
                        end: ev.paraRange.end,
                      })}
                    </span>
                  </blockquote>
                ))}
                {finding.craftHint !== null && finding.craftHint.category !== undefined && (
                  <span className="materials-chip materials-chip--tier">
                    {t('decon.review.craftHintChip', {
                      category: t(`craft.category.${finding.craftHint.category}`),
                    })}
                  </span>
                )}
              </div>
            ))}
          </div>
        ))}
        {craftFindings.length === 0 && (
          <div className="materials-form-loading">{t('decon.review.noFindings')}</div>
        )}
      </div>
    );
  };

  return (
    <div className="decon-gate materials-form materials-form--card" data-decon-gate={checkpoint}>
      <div className="materials-toolbar">
        <span className="materials-subtitle">
          {t('decon.review.gateTitle', { checkpoint: t(`decon.review.${checkpoint}`) })}
        </span>
        <span className="materials-toolbar-spacer" />
        {checkpoint === 'dictionary' && onOpenEntityDrawer && (
          <Button
            size="small"
            appearance="secondary"
            icon={<FluentIcon name="people" />}
            onClick={onOpenEntityDrawer}
            data-decon-action="open-entity-drawer"
          >
            {t('decon.entityDrawer.gateButton')}
          </Button>
        )}
        <Button
          size="small"
          appearance="primary"
          icon={<FluentIcon name="check" />}
          disabled={actionBusy}
          onClick={() => onApprove(checkpoint)}
          data-decon-action="approve-review"
        >
          {t('decon.review.approve')}
        </Button>
      </div>
      {renderGateBody()}
    </div>
  );
});

export interface DeconProgressCardProps {
  job: DeconJobData | null;
  passSummaries: DeconPassSummary[];
  passesCompleted: number;
  currentPassSummary: DeconPassSummary | null;
  currentPassEtaMs: number | null;
  liveEvent: DeconProgressEvent | undefined;
  donePassesExpanded: boolean;
  onToggleDonePassesExpanded: () => void;
  passText: (pass: string) => string;
  unitText: (unit: string) => string;
  t: DeconTranslateFn;
}

export const DeconProgressCard = memo(function DeconProgressCard({
  job,
  passSummaries,
  passesCompleted,
  currentPassSummary,
  currentPassEtaMs,
  liveEvent,
  donePassesExpanded,
  onToggleDonePassesExpanded,
  passText,
  unitText,
  t,
}: DeconProgressCardProps) {
  const isDoneCompact = job?.status === 'done' && !donePassesExpanded;
  const isLiveEta =
    job?.status === 'running' && currentPassSummary !== null && currentPassEtaMs !== null;
  const etaDeltaMs = useLiveTickDeltaMs(
    isLiveEta,
    `${currentPassSummary?.pass ?? ''}:${currentPassSummary?.done ?? 0}:${currentPassEtaMs ?? 0}`,
  );
  const liveEtaMs =
    currentPassEtaMs === null
      ? null
      : isLiveEta
        ? Math.max(1000, currentPassEtaMs - etaDeltaMs)
        : currentPassEtaMs;
  const rem = currentPassSummary
    ? Math.max(0, currentPassSummary.total - currentPassSummary.done)
    : 0;
  const avgUnitMs =
    rem > 0 && currentPassEtaMs && currentPassEtaMs > 0 ? currentPassEtaMs / rem : null;
  const intra = isLiveEta && avgUnitMs ? Math.min(0.9, etaDeltaMs / avgUnitMs) : 0;
  const barPct =
    !currentPassSummary || currentPassSummary.total === 0
      ? 0
      : Math.min(
          100,
          Math.round(((currentPassSummary.done + intra) / currentPassSummary.total) * 1000) / 10,
        );

  return (
    <div
      className={`decon-progress closure-card${isDoneCompact ? ' decon-progress--compact' : ''}`}
      data-decon-progress={passSummaries.length}
    >
      {currentPassSummary !== null && (
        <div className="decon-progress-total" data-decon-progress-total={currentPassSummary.pass}>
          <div className="decon-progress-total-bar" style={{ width: `${barPct}%` }} />
          <span className="decon-progress-total-text">
            {t('decon.progress.total', {
              done: currentPassSummary.done,
              total: currentPassSummary.total,
            })}
            {liveEtaMs !== null
              ? `·${t('decon.progress.eta', { eta: formatElapsedMs(liveEtaMs) })}`
              : ''}
          </span>
        </div>
      )}
      {liveEvent !== undefined &&
        liveEvent.status === 'running' &&
        liveEvent.pass !== null &&
        (() => {
          const phaseLabel =
            liveEvent.unit != null && liveEvent.unit !== ''
              ? `${passText(liveEvent.pass)}·${
                  currentPassSummary !== null && /^[0-9]+$/.test(liveEvent.unit)
                    ? t('decon.progress.unitOfTotal', {
                        unit: unitText(liveEvent.unit),
                        total: currentPassSummary.total,
                      })
                    : unitText(liveEvent.unit)
                }`
              : passText(liveEvent.pass);
          const passDone = liveEvent.passDone;
          const passTotal = liveEvent.passTotal;
          const hasCount =
            typeof passDone === 'number' && typeof passTotal === 'number' && passTotal > 0;
          return (
            <div className="decon-progress-current" data-decon-progress-current={liveEvent.pass}>
              <Spinner size="extra-tiny" />
              {hasCount
                ? t('decon.progress.runningStepWithCount', {
                    phase: phaseLabel,
                    done: passDone,
                    total: passTotal,
                  })
                : t('decon.progress.runningStep', { phase: phaseLabel })}
            </div>
          );
        })()}
      {passSummaries.length > 0 && (
        <div className="decon-progress-head">
          <div
            className="decon-progress-coverage"
            data-decon-progress-passes={`${passesCompleted}/${passSummaries.length}`}
          >
            {t('decon.progress.passCoverage', {
              done: passesCompleted,
              total: passSummaries.length,
            })}
          </div>
          {job?.status === 'done' && (
            <Button
              size="small"
              appearance="subtle"
              icon={<FluentIcon name={donePassesExpanded ? 'chevronUp' : 'chevronDown'} />}
              onClick={onToggleDonePassesExpanded}
            >
              {t(
                donePassesExpanded
                  ? 'decon.progress.collapsePasses'
                  : 'decon.progress.expandPasses',
              )}
            </Button>
          )}
        </div>
      )}
      <div className={`decon-progress-grid${isDoneCompact ? ' is-collapsed' : ''}`}>
        {passSummaries.map((summary) => (
          <div key={summary.pass} className="decon-progress-row" data-decon-pass={summary.pass}>
            <span
              className={`decon-progress-dot decon-progress-dot--${
                summary.failed > 0
                  ? 'failed'
                  : summary.capped > 0 || summary.skipped_error > 0
                    ? 'capped'
                    : summary.running > 0
                      ? 'running'
                      : summary.done === summary.total
                        ? 'done'
                        : 'pending'
              }`}
            />
            <span className="decon-progress-name" title={passText(summary.pass)}>
              {passText(summary.pass)}
            </span>
            <span className="decon-progress-count">
              <AnimatedMetric value={summary.done} format={{ useGrouping: false }} />/
              <AnimatedMetric value={summary.total} format={{ useGrouping: false }} />
            </span>
          </div>
        ))}
      </div>
      {passSummaries.length === 0 && (
        <div className="materials-form-loading">{t('decon.list.loading')}</div>
      )}
    </div>
  );
});
