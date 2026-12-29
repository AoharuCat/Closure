import { useEffect, useRef, useState } from 'react';
import { Button } from '../../shared/components/fluent';
import { Collapsible } from '../../shared/components/Collapsible';
import { PanelBody, PanelError, PanelHeader, PanelShell } from '../../shared/components/panel';
import { useAppStore } from '../../shared/store/appStore';
import { useChapterReviewStore } from '../../shared/store/chapterReviewStore';
import type { RevisionScopeChoice } from '../../shared/store/chapterReviewTypes';
import type { ChainRunState } from '../../shared/store/chainStreamBuffer';
import { useI18n } from '../../shared/i18n/useI18n';
import { openManuscriptInspection, type ManuscriptInspectionFailure } from './manuscriptInspection';
import { extractChainDraftView } from '../agent-panel/chainEnvelope';
import { BrokenCheckpointResetAction } from '../agent-panel/BrokenCheckpointResetAction';
import { TiptapEditor } from '../editor/TiptapEditor';
import { EscalateAdjudicationCard } from './EscalateAdjudicationCard';
import { WritingPausedIntentSection } from './WritingPausedIntentSection';
import { extractBriefSummaryText, readPausedRunCheckpoint as readCheckpoint } from './reviewPhase';
import {
  resolvePausedCheckpointFromSession,
  scrollPauseAnchorIntoView,
  type PausedCheckpointStatus,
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
  const [retainedResume, setRetainedResume] = useState<typeof meta>(undefined);
  const [redoInstruction, setRedoInstruction] = useState('');
  const [briefFeedback, setBriefFeedback] = useState('');
  const readInFlight = useRef(false);
  const alive = useRef(false);
  const pauseAnchorRef = useRef<HTMLDivElement | null>(null);
  const [checkpoint, setCheckpoint] = useState<{
    run: ChainRunState;
    status: PausedCheckpointStatus;
    episodeId?: string;
  } | null>(null);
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
    setCheckpoint({ run, status: 'loading' });
    void (async () => {
      try {
        const session = await readCheckpoint(project.path, sessionId, run);
        if (!current()) return;
        const resolved = resolvePausedCheckpointFromSession(
          session,
          project.path,
          sessionId,
          run.runId!,
        );
        if (resolved.status === 'escalate') {
          useAppStore.setState((state) => ({
            escalateFindingsBySession: {
              ...(state.escalateFindingsBySession ?? {}),
              [sessionId]: resolved.escalateEntry,
            },
          }));
          setCheckpoint({ run, status: 'escalate', episodeId: resolved.episodeId });
          return;
        }
        if (resolved.status === 'available') {
          useChapterReviewStore.getState().setPausedReview(sessionId, resolved.pausedReview);
          setCheckpoint({ run, status: 'available', episodeId: resolved.episodeId });
          return;
        }
        setCheckpoint({ run, status: resolved.status });
      } catch {
        if (current()) setCheckpoint({ run, status: 'unavailable' });
      }
    })();
    return () => {
      retired = true;
    };
  }, [project, sessionId, run, hasPendingQuestion]);
  const identified = !!run.runId && meta?.chainRunId === run.runId;
  const incomplete = identified ? meta?.incompleteOutput : undefined;
  const paused = run.status === 'paused';
  const isTerminalInterrupted =
    run.status === 'error' || run.status === 'aborted' || run.status === 'interrupted';
  const checkpointStatus = checkpoint?.run === run ? checkpoint.status : 'loading';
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
  if (paused && (hasPendingQuestion || checkpointStatus === 'in_flight')) return null;
  const available = paused && checkpointStatus === 'available';
  const sessionAborted = paused && checkpointStatus === 'aborted';
  const isResearchSuspension = paused && Boolean(identified && meta?.researchSuspension);
  const isBriefStage = available && !incomplete && meta?.stage === 'brief';
  const briefSummaryText = isBriefStage ? extractBriefSummaryText(meta?.briefContent) : null;
  const partialText = incomplete ? extractChainDraftView(incomplete.rawContent).text : undefined;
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
      .compileIntent(redoInstruction, sessionId, meta?.draftContent, reviewSelection);
  };
  return (
    <PanelShell surface="layer" className="writing-paused" data-writing-paused-run={run.runId}>
      <PanelHeader
        title={t(
          !paused
            ? 'workbench.continuation.interrupted'
            : sessionAborted
              ? 'workbench.continuation.sessionAbortedTitle'
              : isResearchSuspension
                ? 'workbench.continuation.researchSuspensionTitle'
                : incomplete
                  ? 'workbench.continuation.outputLimit'
                  : 'workbench.continuation.paused',
        )}
      />
      <PanelBody>
        <div ref={pauseAnchorRef} data-writing-paused-anchor={checkpointStatus}>
          <InlineNotice intent="neutral" compact animated={false} role="status">
            {t(
              paused && checkpointStatus !== 'available'
                ? checkpointStatus === 'loading'
                  ? 'workbench.continuation.loading'
                  : checkpointStatus === 'aborted'
                    ? 'workbench.continuation.sessionAborted'
                    : isResearchSuspension
                      ? 'workbench.continuation.researchSuspensionHint'
                      : 'workbench.continuation.unavailable'
                : isResearchSuspension
                  ? 'workbench.continuation.researchSuspensionHint'
                  : incomplete
                    ? 'workbench.continuation.partialSaved'
                    : isBriefStage
                      ? 'workbench.continuation.briefPaused'
                      : identified
                        ? 'workbench.legacyApprovalStopped'
                        : 'workbench.continuation.unavailable',
            )}
          </InlineNotice>
        </div>
        {isBriefStage && briefSummaryText && (
          <p className="writing-paused-brief-summary" data-testid="writing-paused-brief-summary">
            {briefSummaryText}
          </p>
        )}
        {isBriefStage && meta?.resumeOptions.includes('redo') && (
          <div
            className="writing-paused-intent-input-row"
            data-testid="writing-paused-brief-redo-row"
          >
            <input
              type="text"
              className="writing-paused-intent-input"
              data-testid="writing-paused-brief-feedback-input"
              value={briefFeedback}
              placeholder={t('workbench.continuation.briefRevisePlaceholder')}
              disabled={resuming || reading}
              onChange={(e) => setBriefFeedback(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  void redoBriefPlan();
                }
              }}
            />
            <Button
              appearance="subtle"
              size="small"
              data-testid="writing-paused-brief-redo-btn"
              disabled={resuming || reading}
              onClick={() => {
                void redoBriefPlan();
              }}
            >
              {t('workbench.continuation.revisePlan')}
            </Button>
          </div>
        )}
        {!incomplete && paused && available && !meta?.researchSuspension && meta?.draftContent && (
          <div
            className="writing-paused-text"
            role="region"
            aria-label={t('workbench.chapterResult.open')}
          >
            <TiptapEditor
              content={meta.draftContent}
              format="markdown"
              editable={false}
              flush={false}
              bubbleMenu={false}
              onSelectionChange={(sel) => {
                if (sel) {
                  useChapterReviewStore.getState().setReviewSelection(sessionId, sel);
                }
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
            {partialText?.trim() ? (
              <TiptapEditor
                content={partialText}
                format="markdown"
                editable={false}
                flush={false}
                bubbleMenu={false}
              />
            ) : (
              <p>{t('workbench.continuation.noProse')}</p>
            )}
          </div>
        )}
        {incomplete?.previousCompleteDraft && (
          <Collapsible
            className="closure-disclosure"
            headerClassName="closure-disclosure__trigger"
            bodyClassName="closure-disclosure__body"
            chevron="start"
            chevronIcons={{ closed: 'chevron_right', open: 'expand_more' }}
            header={t('workbench.continuation.previousComplete')}
          >
            <div className="writing-paused-text">
              <TiptapEditor
                content={incomplete.previousCompleteDraft.text}
                format="markdown"
                editable={false}
                flush={false}
                bubbleMenu={false}
              />
            </div>
          </Collapsible>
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
              onClick={() => {
                void useChapterReviewStore.getState().reviewAcceptFinal(undefined, sessionId);
              }}
            >
              {t('agent.reviewAcceptFinal')}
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
        {meta && retainedResume === meta && (
          <InlineNotice intent="neutral" compact animated={false} role="status">
            {t('workbench.continuation.notConfirmed')}
          </InlineNotice>
        )}
        {failure?.run === run && (
          <PanelError message={t(`workbench.manuscript.failure.${failure.reason}`)} />
        )}
      </PanelBody>
    </PanelShell>
  );
}
