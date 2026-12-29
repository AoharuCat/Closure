import {
  currentChapterReviewSchema,
  currentChapterReviewUnavailableSchema,
} from '@closure/shared-contracts';
import type { ChainRunState } from '../../shared/store/chainStreamBuffer';
import { resolveChainPreparingLabelKey } from '../../shared/store/chainStreamBuffer';
import { InlineNotice } from '../../shared/components/feedback';
import { sameProjectPath } from '../../shared/store/projectRunBusy';
import {
  extractPlanEscalateFromSummary,
  projectEscalateFindingItems,
  type EscalateFindingsEntry,
} from '../../shared/store/chainTimeline';
import { metadataFromPausedSummary } from '../../shared/store/chapterReviewStore';
import type { ChapterReviewMetadata } from '@closure/shared-contracts';

export type PausedCheckpointStatus =
  'loading' | 'available' | 'escalate' | 'in_flight' | 'aborted' | 'unavailable';

export function scrollPauseAnchorIntoView(el: HTMLElement | null): void {
  if (!el || typeof el.scrollIntoView !== 'function') return;
  try {
    el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  } catch {
    el.scrollIntoView();
  }
}

export function WritingPreparingBanner({
  run,
  t,
}: {
  run: ChainRunState;
  t: (key: string) => string;
}) {
  if (run.status !== 'running' || !run.preparingLabel) return null;
  return (
    <InlineNotice
      intent="info"
      compact
      className="writing-preparing-notice"
      iconName="sparkle"
      data-testid="writing-chain-preparing-banner"
    >
      {t(resolveChainPreparingLabelKey(run.preparingLabel))}
    </InlineNotice>
  );
}

export type ResolvedPausedCheckpoint =
  | { status: 'aborted' | 'in_flight' | 'unavailable' }
  | { status: 'escalate'; episodeId?: string; escalateEntry: EscalateFindingsEntry }
  | { status: 'available'; episodeId?: string; pausedReview: ChapterReviewMetadata };

export function resolvePausedCheckpointFromSession(
  session: {
    status?: string;
    pendingQuestions?: readonly unknown[];
    currentChapterReview?: unknown;
    currentChapterReviewUnavailable?: unknown;
  } | null,
  projectPath: string,
  sessionId: string,
  runId: string,
): ResolvedPausedCheckpoint {
  const parsedUnavailable =
    session?.currentChapterReviewUnavailable != null
      ? currentChapterReviewUnavailableSchema.safeParse(session.currentChapterReviewUnavailable)
      : null;
  if (
    parsedUnavailable?.success &&
    sameProjectPath(parsedUnavailable.data.projectPath, projectPath) &&
    parsedUnavailable.data.sessionId === sessionId &&
    parsedUnavailable.data.runId === runId &&
    parsedUnavailable.data.unavailableReason === 'session-aborted'
  ) {
    return { status: 'aborted' };
  }
  if (
    session?.currentChapterReview == null &&
    session?.currentChapterReviewUnavailable == null &&
    (session?.status === 'running' || (session?.pendingQuestions?.length ?? 0) > 0)
  ) {
    return { status: 'in_flight' };
  }
  const parsed =
    session?.currentChapterReviewUnavailable == null
      ? currentChapterReviewSchema.safeParse(session?.currentChapterReview)
      : null;
  if (
    !parsed?.success ||
    !sameProjectPath(parsed.data.projectPath, projectPath) ||
    parsed.data.sessionId !== sessionId ||
    parsed.data.runId !== runId
  ) {
    return { status: 'unavailable' };
  }
  const normalizedChapterId = parsed.data.chapterId.trim() || undefined;
  const summary = parsed.data.summary;
  if ('escalatePause' in summary && summary.escalatePause === true) {
    const planEntry = extractPlanEscalateFromSummary(summary, normalizedChapterId);
    if (planEntry?.items.length) {
      return { status: 'escalate', episodeId: parsed.data.episodeId, escalateEntry: planEntry };
    }
    const readerItems =
      'escalateFindings' in summary ? projectEscalateFindingItems(summary.escalateFindings) : [];
    if (readerItems.length) {
      const route =
        'routeDecision' in summary && summary.routeDecision
          ? summary.routeDecision.decision
          : undefined;
      return {
        status: 'escalate',
        episodeId: parsed.data.episodeId,
        escalateEntry: {
          source: 'reader-audit' as const,
          ...(route ? { route } : {}),
          ...(normalizedChapterId ? { chapterId: normalizedChapterId } : {}),
          runId: parsed.data.runId,
          items: readerItems,
          at: parsed.data.at,
        },
      };
    }
    return { status: 'unavailable' };
  }
  if (!('pausedStage' in summary)) return { status: 'unavailable' };
  const pausedReview: ChapterReviewMetadata = {
    ...metadataFromPausedSummary(summary),
    ...(normalizedChapterId ? { chapterId: normalizedChapterId } : {}),
  };
  return { status: 'available', episodeId: parsed.data.episodeId, pausedReview };
}
