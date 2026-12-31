import { useEffect, useId, useState, type ReactNode } from 'react';
import { FluentIcon } from '../../shared/components/fluent';
import { CollapseMotion } from '../../shared/components/motion';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { sanitizeEscalateTextForAuthor } from '../agent-panel/questionDisplayFormat';
import { localizeFindingVerdict } from './ChainArtifactCard';
import { ChainNodeIcon } from './chainNodeIcons';
import { nodeDisplayName, type TimelineLap } from './chainTimelineView';
import { nodeCatalogEntry, type ChainNodeSegment } from './nodeCatalog';

export function Fold({
  defaultOpen,
  summary,
  children,
}: {
  defaultOpen: boolean;
  summary: ReactNode;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const [userTouched, setUserTouched] = useState(false);
  const bodyId = useId();
  useEffect(() => {
    if (!userTouched) setOpen(defaultOpen);
  }, [defaultOpen, userTouched]);
  return (
    <div className="writing-fold" data-fold-open={open ? 'true' : 'false'}>
      <button
        type="button"
        className="writing-fold-summary"
        aria-expanded={open}
        aria-controls={open ? bodyId : undefined}
        onClick={() => {
          setUserTouched(true);
          setOpen((prev) => !prev);
        }}
      >
        <FluentIcon
          name="chevronRight"
          className={`writing-fold-tw writing-chevron--right${open ? ' is-open' : ''}`}
        />
        <span className="writing-fold-summary-text">{summary}</span>
      </button>
      <CollapseMotion visible={open}>
        <div id={bodyId} className="writing-collapse-host">
          <div className="writing-fold-body">{children}</div>
        </div>
      </CollapseMotion>
    </div>
  );
}

export function PendingNodeRow({
  nodeId,
  status = 'pending',
}: {
  nodeId: string;
  status?: 'pending' | 'done' | 'paused';
}) {
  const { t } = useI18n(useAppStore((s) => s.resolvedLocale));
  const catalog = nodeCatalogEntry(nodeId);
  return (
    <div
      className={`writing-node writing-node--${status}`}
      data-node-id={nodeId}
      data-node-status={status}
    >
      <span className="writing-node-pip closure-writing-pip" aria-hidden="true" />
      <div className="writing-node-row">
        {catalog ? <ChainNodeIcon name={catalog.icon} className="writing-node-icon" /> : null}
        <span className="writing-node-name">{nodeDisplayName(nodeId, t)}</span>
      </div>
    </div>
  );
}

export function SegmentHead({ segment }: { segment: ChainNodeSegment }) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const { t } = useI18n(resolvedLocale);
  return (
    <div className="writing-seg-head" data-timeline-segment={segment}>
      <span className="writing-seg-name">{t(`chain.segment.${segment}`)}</span>
      <span className="writing-seg-line" aria-hidden="true" />
      <span className="writing-seg-info">{t(`chain.segment.${segment}Info`)}</span>
    </div>
  );
}

export function LapBlock({ lap, children }: { lap: TimelineLap; children: ReactNode }) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const { t } = useI18n(resolvedLocale);
  const lapLabel = t('chain.lap.label', { n: lap.index });
  if (!lap.closed) {
    return (
      <div className="writing-lap" data-timeline-lap={lap.index} data-lap-state="active">
        <div className="writing-lap-head">
          <span className="writing-lap-tag writing-lap-tag--cur">{lapLabel}</span>
          <span className="writing-lap-line" aria-hidden="true" />
        </div>
        {children}
      </div>
    );
  }
  const rd = lap.routeDecision;
  const localizedDecision = rd ? localizeFindingVerdict(rd.decision, t) : '—';
  const summary = rd
    ? rd.reason
      ? t('chain.lap.summaryWithReason', {
          count: lap.entries.length,
          decision: localizedDecision,
          reason: sanitizeEscalateTextForAuthor(rd.reason),
        })
      : t('chain.lap.summary', { count: lap.entries.length, decision: localizedDecision })
    : t('chain.lap.summary', { count: lap.entries.length, decision: '—' });
  return (
    <div
      className="writing-lap writing-lap--history"
      data-timeline-lap={lap.index}
      data-lap-state="historical"
    >
      <Fold
        defaultOpen={false}
        summary={
          <span className="writing-fold-parts">
            <span className="writing-lap-tag">{lapLabel}</span>
            <span className="writing-lap-history-summary">{summary}</span>
          </span>
        }
      >
        {children}
      </Fold>
    </div>
  );
}
