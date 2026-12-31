import { useMemo, useState } from 'react';
import { useManagedTick } from '../../shared/hooks/useManagedTick';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { Badge, Button } from '../../shared/components/fluent';
import {
  resolveChainPreparingLabelKey,
  resolveObservedChainPostWriteMode,
  type ChainRunState,
} from '../../shared/store/chainStreamBuffer';
import type { ChainTimelineState, TimelineNodeEntry } from '../../shared/store/chainTimeline';
import { resolveChainElapsedEnd } from './chainOutcomeProjection';
import { formatElapsed, projectTimelineFeedMeta, type ModelChipView } from './chainTimelineView';

const EMPTY_TIMELINE_ENTRIES: TimelineNodeEntry[] = [];

type MetaBarProps = {
  run: ChainRunState | undefined;
  timeline: ChainTimelineState | undefined;
  chapterTitle: string | null;
  modelChip: ModelChipView | null;
  now?: number;
  enterReview?: { label: string; onClick: () => void } | null;
};

export function ChainRunMetaBar({
  run,
  timeline,
  chapterTitle,
  modelChip,
  now: nowProp,
  enterReview,
}: MetaBarProps) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const { t } = useI18n(resolvedLocale);
  const [tickNow, setTickNow] = useState(() => Date.now());
  const status = run?.status ?? (timeline?.runEnded ? 'completed' : 'running');
  const running = status === 'running' && !timeline?.runEnded;
  useManagedTick(1000, running, () => setTickNow(Date.now()));
  const now = nowProp ?? tickNow;
  const elapsedEnd = resolveChainElapsedEnd(status, run?.updatedAt, timeline, now);
  const meta = useMemo(() => projectTimelineFeedMeta(timeline?.entries ?? []), [timeline]);
  const syncMode = useMemo(() => {
    const ids: Array<string | null | undefined> = [];
    for (const e of timeline?.entries ?? EMPTY_TIMELINE_ENTRIES) ids.push(e.nodeId);
    if (run) {
      for (const id of run.completedNodes ?? []) ids.push(id);
      ids.push(run.currentNodeId, run.streamNodeId, run.errorNodeId, run.failedNodeId);
    }
    return resolveObservedChainPostWriteMode(ids, run?.totalNodeCount);
  }, [timeline, run]);
  const title = chapterTitle ?? t('writing.run.fallbackTitle');
  return (
    <div className="writing-runmeta" data-writing-runmeta data-run-status={status}>
      <span className="writing-runmeta-chapter">{title}</span>
      {meta.activeSegment !== null ? (
        <span className="writing-runmeta-phase">
          {t(`chain.segment.${meta.activeSegment}`)}
          {meta.activeSegment === 'loop' && meta.currentLap !== null ? (
            <em className="writing-runmeta-lap">
              · {t('chain.lap.label', { n: meta.currentLap })}
            </em>
          ) : null}
        </span>
      ) : null}
      {meta.completedLaps > 0 && meta.activeSegment !== 'loop' ? (
        <span className="writing-runmeta-laps" data-run-laps={meta.completedLaps}>
          {t('writing.run.lapsDone', { n: meta.completedLaps })}
        </span>
      ) : null}
      <span className={`writing-runmeta-status writing-runmeta-status--${status}`}>
        {t(`writing.run.status.${status}`)}
      </span>
      {status === 'running' && run?.preparingLabel ? (
        <Badge
          appearance="tint"
          color="informative"
          size="small"
          shape="rounded"
          className="writing-runmeta-preparing"
          data-runmeta-preparing={run.preparingLabel}
        >
          {t(resolveChainPreparingLabelKey(run.preparingLabel))}
        </Badge>
      ) : null}
      {syncMode !== null ? (
        <Badge
          appearance="tint"
          color={syncMode === 'compact' ? 'informative' : 'brand'}
          size="small"
          shape="rounded"
          className="writing-runmeta-sync-mode"
          data-chain-sync-mode={syncMode}
        >
          {t(syncMode === 'compact' ? 'writing.run.syncModeCompact' : 'writing.run.syncModeFull')}
        </Badge>
      ) : null}
      {meta.startedAt !== null ? (
        <span className="writing-runmeta-elapsed">
          ⏱ {formatElapsed(elapsedEnd - meta.startedAt)}
        </span>
      ) : null}
      {modelChip ? (
        <span className="writing-runmeta-model">
          {modelChip.name === null ? (
            t('writing.run.modelUnknown')
          ) : (
            <>
              {t('writing.run.requestedModel')} {modelChip.name}
            </>
          )}
          {modelChip.fallbackFrom ? (
            <span className="writing-runmeta-model-fb" title={modelChip.reason ?? undefined}>
              {t('writing.run.modelFallback', { from: modelChip.fallbackFrom })}
            </span>
          ) : null}
        </span>
      ) : null}
      {enterReview ? (
        <Button
          appearance="transparent"
          size="small"
          type="button"
          className="writing-runmeta-enter-review"
          data-run-enter-review
          onClick={enterReview.onClick}
        >
          {enterReview.label}
        </Button>
      ) : null}
    </div>
  );
}
