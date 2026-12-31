import { useEffect, useRef, useState } from 'react';
import { Button } from '../../shared/components/fluent';
import { PanelBody, PanelHeader, PanelShell } from '../../shared/components/panel';
import { useAppStore } from '../../shared/store/appStore';
import { useChapterReviewStore } from '../../shared/store/chapterReviewStore';
import type { RevisionScopeChoice } from '../../shared/store/chapterReviewTypes';
import type { ChainRunState } from '../../shared/store/chainStreamBuffer';
import { useI18n } from '../../shared/i18n/useI18n';
import { openManuscriptInspection, type ManuscriptInspectionFailure } from './manuscriptInspection';
import { BrokenCheckpointResetAction } from '../agent-panel/BrokenCheckpointResetAction';
import { EscalateAdjudicationCard } from './EscalateAdjudicationCard';
import { WritingPausedIntentSection } from './WritingPausedIntentSection';
import { extractBriefSummaryText, readPausedRunCheckpoint as readCheckpoint } from './reviewPhase';
import {
  applyResolvedPausedCheckpoint,
  derivePausedPreviewTexts,
  PausedMarkdownPreview,
  resolveMatchingResumeError,
  resolvePausedCheckpointFromSession,
  resolvePausedHeaderTitleKey,
  resolvePausedNoticeKey,
  scrollPauseAnchorIntoView,
  usePausedHandoffRefresh,
  WritingPausedBriefRedoRow,
  WritingPausedFooterNotices,
  WritingPausedHandoffCard,
  WritingPausedPreviousDraft,
  type PausedCheckpointState,
} from './writingPausedRunHelpers';
import './writingWave4Sync.css';
import { InlineNotice } from '../../shared/components/feedback';

export { WritingPreparingBanner } from './writingPausedRunHelpers';

/** Both writing entry surfaces consume the same paused run and the existing resume action. */
export function WritingPausedRun({
  sessionId,
  run,
  hideTerminalContinue = false,
  suppressedByEnhancedGoal = false,
}: {
  sessionId: string;
  run: ChainRunState;
  hideTerminalContinue?: boolean;
  suppressedByEnhancedGoal?: boolean;
}) {
  const project = useAppStore((state) => state.currentProject);
  const meta = useChapterReviewStore((state) => state.pausedReviewBySession[sessionId]);
  const escalateEntry = useAppStore((state) => state.escalateFindingsBySession?.[sessionId]);
  const isLeaderRunning = useAppStore(
    (state) => state.agentRunStates?.[sessionId]?.phase === 'running',
  );
  const hasPendingQuestion = useAppStore(
    (state) => (state.pendingQuestionsBySession?.[sessionId]?.length ?? 0) > 0,
  );
  const resuming = useChapterReviewStore(
    (state) => state.reviewResumingBySession[sessionId] === true,
  );
  const rawResumeError = useChapterReviewStore(
    (state) => state.reviewResumeErrorBySession[sessionId],
  );
  const reviewSelection = useChapterReviewStore(
    (state) => state.reviewSelectionBySession?.[sessionId] ?? null,
  );
  const compiledIntent = useChapterReviewStore(
    (state) => state.compiledIntentBySession?.[sessionId],
  );
  const intentCompiling = useChapterReviewStore(
    (state) => state.intentCompilingBySession?.[sessionId] === true,
  );
  const intentCompileError = useChapterReviewStore(
    (state) => state.intentCompileErrorBySession?.[sessionId],
  );
  const revisionScope: RevisionScopeChoice = useChapterReviewStore(
    (state) => state.revisionScopeBySession?.[sessionId] ?? 'local_patch',
  );
  const setRevisionScope = useChapterReviewStore((state) => state.setRevisionScope);
  const locale = useAppStore((state) => state.resolvedLocale);
  const { t, tOr } = useI18n(locale);
  const [failure, setFailure] = useState<{
    run: ChainRunState;
    reason: ManuscriptInspectionFailure;
  } | null>(null);
  const [reading, setReading] = useState(false);
  const acceptingRef = useRef<{ sessionId: string; runId?: string } | null>(null);
  const [acceptingTarget, setAcceptingTarget] = useState<{
    sessionId: string;
    runId?: string;
  } | null>(null);
  const [retainedResume, setRetainedResume] = useState<typeof meta>(undefined);
  const [redoInstruction, setRedoInstruction] = useState('');
  const [briefFeedback, setBriefFeedback] = useState('');
  const readInFlight = useRef(false);
  const alive = useRef(false);
  const pauseAnchorRef = useRef<HTMLDivElement | null>(null);
  const [checkpoint, setCheckpoint] = useState<PausedCheckpointState | null>(null);
  const checkpointStatus = checkpoint?.run === run ? checkpoint.status : 'loading';
  const handoffRefreshTick = usePausedHandoffRefresh(isLeaderRunning, run.status, checkpointStatus);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  useEffect(() => {
    setRedoInstruction('');
    setBriefFeedback('');
  }, [meta?.chainRunId, meta?.draftContent]);
  useEffect(() => {
    if (run.status !== 'paused' || !run.runId || !project) return;
    let retired = false;
    const current = () =>
      !retired &&
      useAppStore.getState().currentProject === project &&
      useAppStore.getState().chainRunBySession[sessionId] === run;
    setCheckpoint((prev) =>
      prev?.run === run && prev.status === 'in_flight' ? prev : { run, status: 'loading' },
    );
    void (async () => {
      try {
        const session = await readCheckpoint(project.path, sessionId, run, handoffRefreshTick > 0);
        if (!current()) return;
        const resolved = resolvePausedCheckpointFromSession(
          session,
          project.path,
          sessionId,
          run.runId!,
        );
        applyResolvedPausedCheckpoint(
          resolved,
          run,
          (entry) =>
            useAppStore.setState((state) => ({
              escalateFindingsBySession: {
                ...(state.escalateFindingsBySession ?? {}),
                [sessionId]: entry,
              },
            })),
          (review) => useChapterReviewStore.getState().setPausedReview(sessionId, review),
          setCheckpoint,
        );
      } catch {
        if (current()) setCheckpoint({ run, status: 'unavailable' });
      }
    })();
    return () => {
      retired = true;
    };
  }, [project, sessionId, run, hasPendingQuestion, handoffRefreshTick]);
  const identified = !!run.runId && meta?.chainRunId === run.runId;
  const incomplete = identified ? meta?.incompleteOutput : undefined;
  const paused = run.status === 'paused';
  const isTerminalInterrupted =
    run.status === 'error' || run.status === 'aborted' || run.status === 'interrupted';
  const showUnavailable = paused && checkpointStatus === 'unavailable';
  const showEscalate =
    paused &&
    !isLeaderRunning &&
    !(suppressedByEnhancedGoal && !incomplete) &&
    Boolean(escalateEntry?.items?.length) &&
    (!escalateEntry?.runId || !run.runId || escalateEntry.runId === run.runId);
  useEffect(() => {
    if (showUnavailable || showEscalate) {
      scrollPauseAnchorIntoView(pauseAnchorRef.current);
    }
  }, [showUnavailable, showEscalate]);
  if (!paused && !(Boolean(incomplete) && isTerminalInterrupted)) return null;
  if (suppressedByEnhancedGoal && paused && !incomplete) return null;
  if (showEscalate) {
    return (
      <div ref={pauseAnchorRef} data-writing-paused-anchor="escalate">
        <EscalateAdjudicationCard sessionId={sessionId} />
      </div>
    );
  }
  if (paused && hasPendingQuestion) return null;
  if (paused && checkpointStatus === 'in_flight') {
    return <WritingPausedHandoffCard runId={run.runId} t={t} />;
  }
  const available = paused && checkpointStatus === 'available';
  const sessionAborted = paused && checkpointStatus === 'aborted';
  const isResearchSuspension = paused && Boolean(identified && meta?.researchSuspension);
  const isBriefStage = available && !incomplete && meta?.stage === 'brief';
  const briefSummaryText = isBriefStage ? extractBriefSummaryText(meta?.briefContent) : null;
  const { draftPreviewText, partialPreviewText, previousCompletePreviewText } =
    derivePausedPreviewTexts(meta?.draftContent, incomplete);
  const current = () => {
    const state = useAppStore.getState();
    return (
      alive.current &&
      state.currentProject === project &&
      state.chainRunBySession[sessionId] === run &&
      useChapterReviewStore.getState().pausedReviewBySession[sessionId] === meta
    );
  };
  const inspect = async () => {
    if (
      !current() ||
      !identified ||
      !meta?.chapterId ||
      !project?.projectId ||
      readInFlight.current
    )
      return;
    readInFlight.current = true;
    setReading(true);
    setFailure(null);
    try {
      const result = await openManuscriptInspection(
        {
          kind: 'paused',
          projectId: project.projectId,
          projectPath: project.path,
          sessionId,
          runId: run.runId!,
          chapterId: meta.chapterId,
        },
        current,
      );
      if (current() && result.status === 'unavailable' && result.reason !== 'superseded')
        setFailure({ run, reason: result.reason });
    } finally {
      readInFlight.current = false;
      if (alive.current) setReading(false);
    }
  };
  const resume = async () => {
    if (!current() || !available) return;
    setRetainedResume(undefined);
    await useChapterReviewStore.getState().reviewContinue(sessionId);
    // The existing action returns no receipt. An unchanged pause cannot be shown as a successful continuation.
    if (current()) setRetainedResume(meta);
  };
  const redoBriefPlan = async () => {
    if (!current() || !isBriefStage) return;
    setRetainedResume(undefined);
    await useChapterReviewStore
      .getState()
      .reviewRedo(briefFeedback.trim() || undefined, sessionId, undefined, revisionScope);
    if (current()) setRetainedResume(meta);
  };
  const canSelectCompileIntent = Boolean(
    paused &&
      available &&
      !incomplete &&
      !meta?.researchSuspension &&
      meta?.draftContent &&
      meta.resumeOptions.includes('redo'),
  );
  const triggerCompileIntent = () => {
    if (
      !current() ||
      !canSelectCompileIntent ||
      !reviewSelection?.text?.trim() ||
      !redoInstruction.trim()
    )
      return;
    void useChapterReviewStore
      .getState()
      .compileIntent(
        redoInstruction,
        sessionId,
        draftPreviewText ?? meta?.draftContent,
        reviewSelection,
      );
  };
  const currentRunId = meta?.chainRunId ?? run.runId;
  const resumeError = resolveMatchingResumeError(rawResumeError, currentRunId);
  const isAccepting =
    resuming &&
    acceptingTarget !== null &&
    acceptingTarget.sessionId === sessionId &&
    acceptingTarget.runId === currentRunId;
  const acceptFinal = () => {
    if (!current()) return;
    const target = { sessionId, runId: currentRunId };
    acceptingRef.current = target;
    setRetainedResume(undefined);
    setAcceptingTarget(target);
    void useChapterReviewStore
      .getState()
      .reviewAcceptFinal(undefined, sessionId)
      .finally(() => {
        if (acceptingRef.current === target) {
          acceptingRef.current = null;
          if (alive.current) setAcceptingTarget(null);
        }
      });
  };
  return (
    <PanelShell
      surface="layer"
      fill={false}
      className="writing-paused"
      data-writing-paused-run={run.runId}
    >
      <PanelHeader
        title={t(
          resolvePausedHeaderTitleKey({
            paused,
            sessionAborted,
            isResearchSuspension,
            hasIncomplete: Boolean(incomplete),
          }),
        )}
      />
      <PanelBody>
        <div ref={pauseAnchorRef} data-writing-paused-anchor={checkpointStatus}>
          <InlineNotice intent="neutral" compact animated={false} role="status">
            {t(
              resolvePausedNoticeKey({
                paused,
                checkpointStatus,
                isResearchSuspension,
                hasIncomplete: Boolean(incomplete),
                isBriefStage,
                identified,
                stage: available ? meta?.stage : undefined,
                resumeOptions: available ? meta?.resumeOptions : undefined,
              }),
            )}
          </InlineNotice>
        </div>
        {isBriefStage && briefSummaryText && (
          <p className="writing-paused-brief-summary" data-testid="writing-paused-brief-summary">
            {briefSummaryText}
          </p>
        )}
        {isBriefStage && meta?.resumeOptions.includes('redo') && (
          <WritingPausedBriefRedoRow
            briefFeedback={briefFeedback}
            setBriefFeedback={setBriefFeedback}
            disabled={resuming || reading}
            onRedo={() => void redoBriefPlan()}
            t={t}
          />
        )}
        {!incomplete &&
          paused &&
          available &&
          !meta?.researchSuspension &&
          meta?.draftContent &&
          draftPreviewText !== undefined && (
            <div
              className="writing-paused-text"
              role="region"
              aria-label={t('workbench.chapterResult.open')}
            >
              <PausedMarkdownPreview
                content={draftPreviewText}
                onSelectionChange={(sel) => {
                  if (sel) useChapterReviewStore.getState().setReviewSelection(sessionId, sel);
                }}
              />
            </div>
          )}
        {canSelectCompileIntent && (
          <WritingPausedIntentSection
            sessionId={sessionId}
            reviewSelectionText={reviewSelection?.text}
            revisionScope={revisionScope}
            setRevisionScope={setRevisionScope}
            redoInstruction={redoInstruction}
            setRedoInstruction={setRedoInstruction}
            intentCompiling={intentCompiling}
            intentCompileError={intentCompileError}
            compiledIntent={compiledIntent}
            resuming={resuming}
            onTriggerCompileIntent={triggerCompileIntent}
            t={t}
            tOr={tOr}
          />
        )}
        {incomplete && (
          <div
            className="writing-paused-text"
            role="region"
            aria-label={t('workbench.continuation.partialDraft')}
          >
            {partialPreviewText?.trim() ? (
              <PausedMarkdownPreview content={partialPreviewText} />
            ) : (
              <p>{t('workbench.continuation.noProse')}</p>
            )}
          </div>
        )}
        {incomplete?.previousCompleteDraft && previousCompletePreviewText !== undefined && (
          <WritingPausedPreviousDraft content={previousCompletePreviewText} t={t} />
        )}
        <div className="writing-inspection-actions">
          {isResearchSuspension && (
            <Button
              appearance="primary"
              size="small"
              data-testid="writing-paused-open-dialogue-btn"
              onClick={() => {
                const store = useAppStore.getState();
                store.setAgentPanelOpen?.(true);
                if (store.agentSessionId !== sessionId) {
                  void store.switchAgentSession?.(sessionId);
                }
              }}
            >
              {t('workbench.continuation.openDialogue')}
            </Button>
          )}
          {showUnavailable && (
            <BrokenCheckpointResetAction
              sessionId={sessionId}
              testId="writing-paused-reset-checkpoint-btn"
            />
          )}
          {identified && meta?.chapterId && !isResearchSuspension && (
            <Button
              appearance="subtle"
              size="small"
              disabled={reading || resuming || !available}
              onClick={() => {
                void inspect();
              }}
            >
              {t(reading ? 'workbench.manuscript.reading' : 'workbench.chapterResult.open')}
            </Button>
          )}
          {paused && !incomplete && available && meta?.resumeOptions.includes('accept') && (
            <Button
              appearance="primary"
              size="small"
              disabled={resuming || reading}
              aria-busy={isAccepting ? true : undefined}
              onClick={acceptFinal}
            >
              {t(isAccepting ? 'agent.reviewAcceptingFinal' : 'agent.reviewAcceptFinal')}
            </Button>
          )}
          {paused && !incomplete && available && meta?.resumeOptions.includes('continue') && (
            <Button
              appearance="subtle"
              size="small"
              disabled={resuming || reading}
              onClick={() => {
                void resume();
              }}
            >
              {t('agent.reviewContinue')}
            </Button>
          )}
          {paused && !incomplete && available && meta?.resumeOptions.includes('abort') && (
            <Button
              appearance="subtle"
              size="small"
              disabled={resuming || reading}
              onClick={() => {
                void useChapterReviewStore.getState().reviewAbort(sessionId);
              }}
            >
              {t('agent.reviewAbort')}
            </Button>
          )}
          {paused && incomplete && meta?.resumeOptions.includes('continue') && (
            <Button
              appearance="primary"
              size="small"
              disabled={resuming || reading || !available}
              onClick={() => {
                void resume();
              }}
            >
              {t(resuming ? 'workbench.continuation.resuming' : 'workbench.continuation.resume')}
            </Button>
          )}
          {!paused && !hideTerminalContinue && incomplete && run.resumable === true && (
            <Button
              appearance="primary"
              size="small"
              disabled={resuming || reading}
              onClick={() => {
                void useChapterReviewStore.getState().reviewContinue(sessionId);
              }}
            >
              {t(resuming ? 'workbench.continuation.resuming' : 'workbench.continuation.resume')}
            </Button>
          )}
        </div>
        <WritingPausedFooterNotices
          retained={Boolean(meta && retainedResume === meta && !resumeError)}
          resumeError={resumeError}
          inspectionFailure={failure?.run === run ? failure.reason : null}
          t={t}
        />
      </PanelBody>
    </PanelShell>
  );
}
