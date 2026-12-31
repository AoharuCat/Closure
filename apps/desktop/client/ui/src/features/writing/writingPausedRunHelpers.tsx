import { useEffect, useRef, useState } from 'react';
import {
  currentChapterReviewSchema,
  currentChapterReviewUnavailableSchema,
} from '@closure/shared-contracts';
import type { ChainRunState } from '../../shared/store/chainStreamBuffer';
import { resolveChainPreparingLabelKey } from '../../shared/store/chainStreamBuffer';
import { resolveObservedChainSession } from './chainTimelineView';
import { formatObservedChainChapterTitle, resolveChainChapterInfo } from './writingDirectorTypes';
import { Button } from '../../shared/components/fluent';
import { Collapsible } from '../../shared/components/Collapsible';
import { InlineNotice } from '../../shared/components/feedback';
import { PanelBody, PanelError, PanelShell } from '../../shared/components/panel';
import type { ReviewResumeError } from '../../shared/store/chapterReviewTypes';
import type { ManuscriptInspectionFailure } from './manuscriptInspection';
import { sameProjectPath } from '../../shared/store/projectRunBusy';
import {
  extractPlanEscalateFromSummary,
  projectEscalateFindingItems,
  type EscalateFindingsEntry,
} from '../../shared/store/chainTimeline';
import { metadataFromPausedSummary } from '../../shared/store/chapterReviewStore';
import type { ChapterReviewMetadata } from '@closure/shared-contracts';
import { stripFrontmatter } from '../../shared/utils/frontmatter';
import { extractChainDraftView } from '../agent-panel/chainEnvelope';
import { TiptapEditor, type SelectionInfo } from '../editor/TiptapEditor';

export type PausedCheckpointStatus =
  'loading' | 'available' | 'escalate' | 'in_flight' | 'aborted' | 'unavailable';

export type PausedCheckpointState = {
  run: ChainRunState;
  status: PausedCheckpointStatus;
  episodeId?: string;
};

export function scrollPauseAnchorIntoView(el: HTMLElement | null): void {
  if (!el || typeof el.scrollIntoView !== 'function') return;
  try {
    el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  } catch {
    el.scrollIntoView();
  }
}

const HANDOFF_RETRY_DELAYS_MS = [300, 800, 1500] as const;

/** Tracks `isLeaderRunning` true->false transitions and bounded idle retries to re-read paused checkpoints. */
export function usePausedHandoffRefresh(
  isLeaderRunning: boolean,
  runStatus: string | undefined,
  checkpointStatus: PausedCheckpointStatus,
): number {
  const [tick, setTick] = useState(0);
  const prevRunningRef = useRef(isLeaderRunning);
  const retryCountRef = useRef(0);
  useEffect(() => {
    if (runStatus !== 'paused' || checkpointStatus !== 'in_flight') {
      retryCountRef.current = 0;
    }
  }, [runStatus, checkpointStatus]);
  useEffect(() => {
    const wasRunning = prevRunningRef.current;
    prevRunningRef.current = isLeaderRunning;
    if (
      wasRunning &&
      !isLeaderRunning &&
      runStatus === 'paused' &&
      (checkpointStatus === 'in_flight' || checkpointStatus === 'loading')
    ) {
      retryCountRef.current = 0;
      setTick((n) => n + 1);
    }
  }, [isLeaderRunning, runStatus, checkpointStatus]);
  useEffect(() => {
    if (runStatus !== 'paused' || checkpointStatus !== 'in_flight' || isLeaderRunning) return;
    const delay = HANDOFF_RETRY_DELAYS_MS[retryCountRef.current];
    if (delay === undefined) return;
    const timer = setTimeout(() => {
      retryCountRef.current += 1;
      setTick((n) => n + 1);
    }, delay);
    return () => clearTimeout(timer);
  }, [isLeaderRunning, runStatus, checkpointStatus, tick]);
  return tick;
}

/** Resolves the WritingPage chain session without showing an unrelated terminal failure on a fresh chat. */
export function resolveWritingObservedChainSession(
  state: {
    selectedChainSessionId: string | null;
    agentSessionId: string | null;
    draftSession?: boolean;
    agentChainFallbackHidden?: boolean;
    chainRunBySession: Record<string, ChainRunState | undefined>;
    chainRunAnchorByProject: Record<string, string> | undefined;
  },
  projectPath: string,
): string | null {
  const resolved = resolveObservedChainSession({
    selectedChainSessionId: state.selectedChainSessionId,
    chainRunBySession: state.chainRunBySession,
    chainRunAnchorByProject: state.chainRunAnchorByProject,
    projectPath,
  });
  if (resolved === null) return null;
  if (state.selectedChainSessionId !== null && resolved === state.selectedChainSessionId) {
    return resolved;
  }
  const status = state.chainRunBySession[resolved]?.status;
  const isTerminal =
    status === 'completed' ||
    status === 'aborted' ||
    status === 'error' ||
    status === 'interrupted';
  const isFreshSession =
    (state.agentSessionId === null &&
      Boolean(state.draftSession || state.agentChainFallbackHidden)) ||
    (state.agentSessionId !== null && !(state.agentSessionId in state.chainRunBySession));
  if (isFreshSession && resolved !== state.agentSessionId && isTerminal) return null;
  return resolved;
}

/** Resolves outline count, active chain chapter id, and formatted chapter title for WritingPage. */
export function readChainHeader(
  chain: {
    id: string | null;
    run: ChainRunState | undefined;
    timeline: Parameters<typeof resolveChainChapterInfo>[0]['timeline'];
    pausedChapterId?: string;
    escalateChapterId?: string;
  },
  doc: {
    novelChapters: Parameters<typeof resolveChainChapterInfo>[0]['novelChapters'];
    creativeFields: unknown;
    resolvedTitlesById: Readonly<Record<string, string>>;
  },
  t: (key: string, vars?: Record<string, string | number>) => string,
) {
  const cf = doc.creativeFields as {
    outline?: { phases?: unknown };
    episode_outlines?: Parameters<typeof resolveChainChapterInfo>[0]['episodeOutlines'];
  };
  const info = resolveChainChapterInfo({
    run: chain.run,
    timeline: chain.timeline,
    pausedChapterId: chain.pausedChapterId,
    escalateChapterId: chain.escalateChapterId,
    novelChapters: doc.novelChapters,
    episodeOutlines: cf?.episode_outlines,
    resolvedTitlesById: doc.resolvedTitlesById,
  });
  return {
    outlineVolumeCount: Array.isArray(cf?.outline?.phases) ? cf.outline.phases.length : 0,
    chapterId: info.chapterId,
    chapterTitle: formatObservedChainChapterTitle({
      observedChainId: chain.id,
      chapterNumber: info.chapterNumber,
      chapterTitle: info.chapterTitle,
      t,
    }),
  };
}

export function resolvePausedHeaderTitleKey(flags: {
  paused: boolean;
  sessionAborted: boolean;
  isResearchSuspension: boolean;
  hasIncomplete: boolean;
}): string {
  if (!flags.paused) return 'workbench.continuation.interrupted';
  if (flags.sessionAborted) return 'workbench.continuation.sessionAbortedTitle';
  if (flags.isResearchSuspension) return 'workbench.continuation.researchSuspensionTitle';
  return flags.hasIncomplete
    ? 'workbench.continuation.outputLimit'
    : 'workbench.continuation.paused';
}

export function resolvePausedNoticeKey(flags: {
  paused: boolean;
  checkpointStatus: PausedCheckpointStatus;
  isResearchSuspension: boolean;
  hasIncomplete: boolean;
  isBriefStage: boolean;
  identified: boolean;
  stage?: string;
  resumeOptions?: readonly string[];
}): string {
  if (flags.paused && flags.checkpointStatus !== 'available') {
    if (flags.checkpointStatus === 'loading') return 'workbench.continuation.loading';
    if (flags.checkpointStatus === 'aborted') return 'workbench.continuation.sessionAborted';
    if (flags.isResearchSuspension) return 'workbench.continuation.researchSuspensionHint';
    return 'workbench.continuation.unavailable';
  }
  if (flags.isResearchSuspension) return 'workbench.continuation.researchSuspensionHint';
  if (flags.hasIncomplete) return 'workbench.continuation.partialSaved';
  if (flags.isBriefStage) return 'workbench.continuation.briefPaused';
  if (!flags.identified) return 'workbench.continuation.unavailable';
  const options = flags.resumeOptions ?? [];
  if (flags.stage === 'final' && options.includes('accept')) {
    return 'workbench.continuation.finalReviewPaused';
  }
  if (options.length > 0) {
    return 'workbench.continuation.reviewPaused';
  }
  return 'workbench.legacyApprovalStopped';
}

export function derivePausedPreviewTexts(
  draftContent: string | undefined,
  incomplete: { rawContent: string; previousCompleteDraft?: { text: string } } | undefined,
) {
  const partialText = incomplete ? extractChainDraftView(incomplete.rawContent).text : undefined;
  return {
    draftPreviewText: draftContent ? stripFrontmatter(draftContent) : undefined,
    partialPreviewText: partialText ? stripFrontmatter(partialText) : undefined,
    previousCompletePreviewText: incomplete?.previousCompleteDraft
      ? stripFrontmatter(incomplete.previousCompleteDraft.text)
      : undefined,
  };
}

export function PausedMarkdownPreview({
  content,
  onSelectionChange,
}: {
  content: string;
  onSelectionChange?: (selection: SelectionInfo | null) => void;
}) {
  return (
    <TiptapEditor
      content={content}
      format="markdown"
      editable={false}
      flush={false}
      bubbleMenu={false}
      onSelectionChange={onSelectionChange}
    />
  );
}

export function WritingPausedBriefRedoRow({
  briefFeedback,
  setBriefFeedback,
  disabled,
  onRedo,
  t,
}: {
  briefFeedback: string;
  setBriefFeedback: (value: string) => void;
  disabled: boolean;
  onRedo: () => void;
  t: (key: string) => string;
}) {
  return (
    <div className="writing-paused-intent-input-row" data-testid="writing-paused-brief-redo-row">
      <input
        type="text"
        className="writing-paused-intent-input"
        data-testid="writing-paused-brief-feedback-input"
        value={briefFeedback}
        placeholder={t('workbench.continuation.briefRevisePlaceholder')}
        disabled={disabled}
        onChange={(e) => setBriefFeedback(e.target.value)}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            onRedo();
          }
        }}
      />
      <Button
        appearance="subtle"
        size="small"
        data-testid="writing-paused-brief-redo-btn"
        disabled={disabled}
        onClick={onRedo}
      >
        {t('workbench.continuation.revisePlan')}
      </Button>
    </div>
  );
}

export function WritingPausedPreviousDraft({
  content,
  t,
}: {
  content: string;
  t: (key: string) => string;
}) {
  return (
    <Collapsible
      className="closure-disclosure"
      headerClassName="closure-disclosure__trigger"
      bodyClassName="closure-disclosure__body"
      chevron="start"
      chevronIcons={{ closed: 'chevron_right', open: 'expand_more' }}
      header={t('workbench.continuation.previousComplete')}
    >
      <div className="writing-paused-text">
        <PausedMarkdownPreview content={content} />
      </div>
    </Collapsible>
  );
}

export function WritingPausedHandoffCard({
  runId,
  t,
}: {
  runId?: string;
  t: (key: string) => string;
}) {
  return (
    <PanelShell
      surface="layer"
      fill={false}
      className="writing-paused writing-paused--handoff"
      data-writing-paused-run={runId}
    >
      <PanelBody>
        <InlineNotice intent="neutral" compact animated={false} role="status">
          {t('workbench.continuation.handoffPending')}
        </InlineNotice>
      </PanelBody>
    </PanelShell>
  );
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

export function resolveMatchingResumeError(
  rawError: ReviewResumeError | undefined,
  currentRunId: string | undefined,
): ReviewResumeError | undefined {
  if (!rawError) return undefined;
  if (rawError.runId && currentRunId && rawError.runId !== currentRunId) return undefined;
  return rawError;
}

export function WritingPausedFooterNotices({
  retained,
  resumeError,
  inspectionFailure,
  t,
}: {
  retained: boolean;
  resumeError: ReviewResumeError | undefined;
  inspectionFailure: ManuscriptInspectionFailure | null;
  t: (key: string) => string;
}) {
  return (
    <>
      {retained && (
        <InlineNotice intent="neutral" compact animated={false} role="status">
          {t('workbench.continuation.notConfirmed')}
        </InlineNotice>
      )}
      {resumeError && (
        <PanelError message={resumeError.message} data-testid="writing-paused-resume-error" />
      )}
      {inspectionFailure && (
        <PanelError message={t(`workbench.manuscript.failure.${inspectionFailure}`)} />
      )}
    </>
  );
}

export function applyResolvedPausedCheckpoint(
  resolved: ResolvedPausedCheckpoint,
  run: ChainRunState,
  onEscalate: (entry: EscalateFindingsEntry) => void,
  onAvailable: (review: ChapterReviewMetadata) => void,
  setCheckpoint: (next: {
    run: ChainRunState;
    status: PausedCheckpointStatus;
    episodeId?: string;
  }) => void,
): void {
  if (resolved.status === 'escalate') {
    onEscalate(resolved.escalateEntry);
    setCheckpoint({ run, status: 'escalate', episodeId: resolved.episodeId });
    return;
  }
  if (resolved.status === 'available') {
    onAvailable(resolved.pausedReview);
    setCheckpoint({ run, status: 'available', episodeId: resolved.episodeId });
    return;
  }
  setCheckpoint({ run, status: resolved.status });
}
