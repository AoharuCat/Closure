import type { EscalateFindingsEntry, TimelineNodeEntry } from '../../shared/store/chainTimeline';
import type { DirectorWorkbenchTab, WritingPageView } from '../../shared/store/writingPageSlice';
import { projectTimelineFeedMeta } from './chainTimelineView';

export type WritingStageId = 'contract' | 'drafting' | 'review' | 'postwrite';

export type WritingStageState = 'idle' | 'active' | 'waiting' | 'done' | 'error';

export type WritingStageDescriptor = {
  id: WritingStageId;
  state: WritingStageState;
  detail?: string;
  targetTab?: DirectorWorkbenchTab;
  targetView?: WritingPageView;
};

const REVIEW_SEGMENT_NODE_IDS = new Set([
  'multi-review-agent',
  'quality-review',
  'route-agent',
  'route-decide',
  'completeness-verify-node',
]);

export function hasReviewNodeAfterLatestDraft(
  entries: readonly TimelineNodeEntry[] | undefined,
): boolean | undefined {
  if (!entries || entries.length === 0) return undefined;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const id = entries[i]?.nodeId;
    if (!id) continue;
    if (REVIEW_SEGMENT_NODE_IDS.has(id)) return true;
    if (id === 'draft-writer-agent' || id === 'draft-write') return false;
  }
  return undefined;
}

export function isPausedInPlanningStage(params: {
  observedRunStatus?: string;
  escalateSource?: EscalateFindingsEntry['source'];
  pausedStage?: string;
  activeSegment?: string | null;
  hasReviewAfterDraft?: boolean;
}): boolean {
  if (params.observedRunStatus !== 'paused') return false;
  if (
    params.escalateSource === 'plan-review' ||
    params.pausedStage === 'brief' ||
    params.pausedStage === 'draft' ||
    params.activeSegment === 'plan'
  ) {
    return true;
  }
  if (
    params.escalateSource === 'reader-audit' ||
    params.pausedStage === 'final' ||
    params.pausedStage === 'verdict'
  ) {
    return false;
  }
  if (params.activeSegment === 'draft') {
    return params.hasReviewAfterDraft !== true;
  }
  return params.activeSegment === 'loop' && params.hasReviewAfterDraft === false;
}

export function resolvePausedInPlanningFromTimeline(
  observedRunStatus: string | undefined,
  escalateSource: EscalateFindingsEntry['source'] | undefined,
  pausedStage: string | undefined,
  timelineEntries: TimelineNodeEntry[] | undefined,
): boolean {
  if (observedRunStatus !== 'paused') return false;
  const activeSegment = projectTimelineFeedMeta(timelineEntries ?? []).activeSegment;
  const hasReviewAfterDraft = hasReviewNodeAfterLatestDraft(timelineEntries);
  return isPausedInPlanningStage({
    observedRunStatus,
    escalateSource,
    pausedStage,
    activeSegment,
    hasReviewAfterDraft,
  });
}

export type DeriveWritingStagesInput = {
  hasOpenChapter: boolean;
  observedRunStatus?: string;
  isStaleHistoricalIssue: boolean;
  pausedInPlanning?: boolean;
  observedRunProgress: string | null;
  hasPausedChapterEnhancedGoal: boolean;
  openChapterReExtracting: boolean;
  postWritePendingCount: number;
  directorTab: DirectorWorkbenchTab;
};

export function deriveWritingStages(input: DeriveWritingStagesInput): {
  stages: WritingStageDescriptor[];
  activeStageId: WritingStageId;
} {
  const {
    hasOpenChapter,
    observedRunStatus,
    isStaleHistoricalIssue,
    pausedInPlanning = false,
    observedRunProgress,
    hasPausedChapterEnhancedGoal,
    openChapterReExtracting,
    postWritePendingCount,
    directorTab,
  } = input;
  const isPlanningPause = observedRunStatus === 'paused' && pausedInPlanning;
  const isProseReviewPause =
    (observedRunStatus === 'paused' && !isPlanningPause) || hasPausedChapterEnhancedGoal;
  const stages: WritingStageDescriptor[] = [
    { id: 'contract', state: hasOpenChapter ? 'done' : 'idle', targetTab: 'reference' },
    {
      id: 'drafting',
      state:
        observedRunStatus === 'running'
          ? 'active'
          : observedRunStatus === 'error' && !isStaleHistoricalIssue
            ? 'error'
            : isPlanningPause
              ? 'waiting'
              : observedRunStatus === 'completed' || observedRunStatus === 'paused'
                ? 'done'
                : 'idle',
      detail: observedRunProgress ?? undefined,
      targetTab: 'live',
    },
    {
      id: 'review',
      state: isProseReviewPause ? 'waiting' : observedRunStatus === 'completed' ? 'done' : 'idle',
      targetTab: 'live',
    },
    {
      id: 'postwrite',
      state: openChapterReExtracting
        ? 'active'
        : postWritePendingCount > 0
          ? 'waiting'
          : observedRunStatus === 'completed'
            ? 'done'
            : 'idle',
      targetTab: 'postwrite',
    },
  ];
  const activeStageId: WritingStageId =
    directorTab === 'postwrite'
      ? 'postwrite'
      : directorTab === 'live'
        ? isProseReviewPause
          ? 'review'
          : 'drafting'
        : 'contract';
  return { stages, activeStageId };
}

export function resolveWritingStageBarState(
  input: Omit<DeriveWritingStagesInput, 'pausedInPlanning'> & {
    escalateSource?: EscalateFindingsEntry['source'];
    pausedStage?: string;
    timelineEntries?: TimelineNodeEntry[];
  },
) {
  const { escalateSource, pausedStage, timelineEntries, ...rest } = input;
  return deriveWritingStages({
    ...rest,
    pausedInPlanning: resolvePausedInPlanningFromTimeline(
      rest.observedRunStatus,
      escalateSource,
      pausedStage,
      timelineEntries,
    ),
  });
}
