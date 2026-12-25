import { useEffect, useRef, useState } from 'react';
import { Button } from '../../shared/components/fluent';
import { Collapsible } from '../../shared/components/Collapsible';
import { PanelBody, PanelError, PanelHeader, PanelShell } from '../../shared/components/panel';
import { useAppStore } from '../../shared/store/appStore';
import {
  metadataFromPausedSummary,
  useChapterReviewStore,
} from '../../shared/store/chapterReviewStore';
import type { ChainRunState } from '../../shared/store/chainStreamBuffer';
import { useI18n } from '../../shared/i18n/useI18n';
import { openManuscriptInspection, type ManuscriptInspectionFailure } from './manuscriptInspection';
import { extractChainDraftView } from '../agent-panel/chainEnvelope';
import { TiptapEditor } from '../editor/TiptapEditor';
import {
  currentChapterReviewSchema,
  currentChapterReviewUnavailableSchema,
} from '@closure/shared-contracts';
import { fetchAgentSession } from '../../shared/api/agent';
import {
  extractPlanEscalateFromSummary,
  projectEscalateFindingItems,
} from '../../shared/store/chainTimeline';
import { sameProjectPath } from '../../shared/store/projectRunBusy';
import { EscalateAdjudicationCard } from './EscalateAdjudicationCard';
import './writingWave4Sync.css';
import { InlineNotice } from '../../shared/components/feedback';

// Both mounted entry surfaces share only the in-flight readonly checkpoint read.
const checkpointReads = new WeakMap<ChainRunState, ReturnType<typeof fetchAgentSession>>();
function readCheckpoint(projectPath: string, sessionId: string, run: ChainRunState) {
  let read = checkpointReads.get(run);
  if (!read) {
    read = fetchAgentSession(sessionId, projectPath).finally(() => checkpointReads.delete(run));
    checkpointReads.set(run, read);
  }
  return read;
}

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
  const locale = useAppStore((state) => state.resolvedLocale);
  const { t } = useI18n(locale);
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
  const [checkpoint, setCheckpoint] = useState<{
    run: ChainRunState;
    status: 'loading' | 'available' | 'escalate' | 'in_flight' | 'aborted' | 'unavailable';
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
        const parsedUnavailable =
          session?.currentChapterReviewUnavailable != null
            ? currentChapterReviewUnavailableSchema.safeParse(
                session.currentChapterReviewUnavailable,
              )
            : null;
        if (
          parsedUnavailable?.success &&
          sameProjectPath(parsedUnavailable.data.projectPath, project.path) &&
          parsedUnavailable.data.sessionId === sessionId &&
          parsedUnavailable.data.runId === run.runId &&
          parsedUnavailable.data.unavailableReason === 'session-aborted'
        ) {
          setCheckpoint({ run, status: 'aborted' });
          return;
        }
        if (
          session?.currentChapterReview == null &&
          session?.currentChapterReviewUnavailable == null &&
          (session?.status === 'running' || (session?.pendingQuestions?.length ?? 0) > 0)
        ) {
          setCheckpoint({ run, status: 'in_flight' });
          return;
        }
        const parsed =
          session?.currentChapterReviewUnavailable == null
            ? currentChapterReviewSchema.safeParse(session?.currentChapterReview)
            : null;
        if (
          !parsed?.success ||
          !sameProjectPath(parsed.data.projectPath, project.path) ||
          parsed.data.sessionId !== sessionId ||
          parsed.data.runId !== run.runId
        ) {
          setCheckpoint({ run, status: 'unavailable' });
          return;
        }
        const normalizedChapterId = parsed.data.chapterId.trim() || undefined;
        if ('escalatePause' in parsed.data.summary && parsed.data.summary.escalatePause === true) {
          const summary = parsed.data.summary;
          const planEntry = extractPlanEscalateFromSummary(summary, normalizedChapterId);
          const readerItems =
            'escalateFindings' in summary
              ? projectEscalateFindingItems(summary.escalateFindings)
              : [];
          if (planEntry?.items.length) {
            useAppStore.setState((state) => ({
              escalateFindingsBySession: {
                ...(state.escalateFindingsBySession ?? {}),
                [sessionId]: planEntry,
              },
            }));
            setCheckpoint({ run, status: 'escalate', episodeId: parsed.data.episodeId });
            return;
          }
          if (readerItems.length) {
            const route =
              'routeDecision' in summary && summary.routeDecision
                ? summary.routeDecision.decision
                : undefined;
            useAppStore.setState((state) => ({
              escalateFindingsBySession: {
                ...(state.escalateFindingsBySession ?? {}),
                [sessionId]: {
                  source: 'reader-audit' as const,
                  ...(route ? { route } : {}),
                  ...(normalizedChapterId ? { chapterId: normalizedChapterId } : {}),
                  runId: parsed.data.runId,
                  items: readerItems,
                  at: parsed.data.at,
                },
              },
            }));
            setCheckpoint({ run, status: 'escalate', episodeId: parsed.data.episodeId });
            return;
          }
          setCheckpoint({ run, status: 'unavailable' });
          return;
        }
        if (!('pausedStage' in parsed.data.summary)) {
          setCheckpoint({ run, status: 'unavailable' });
          return;
        }
        useChapterReviewStore.getState().setPausedReview(sessionId, {
          ...metadataFromPausedSummary(parsed.data.summary),
          ...(normalizedChapterId ? { chapterId: normalizedChapterId } : {}),
        });
        setCheckpoint({ run, status: 'available', episodeId: parsed.data.episodeId });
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
  if (!paused && !(Boolean(incomplete) && isTerminalInterrupted)) return null;
  if (suppressedByEnhancedGoal && paused && !incomplete) return null;
  const checkpointStatus = checkpoint?.run === run ? checkpoint.status : 'loading';
  if (
    paused &&
    Boolean(escalateEntry?.items?.length) &&
    (!escalateEntry?.runId || !run.runId || escalateEntry.runId === run.runId)
  ) {
    return <EscalateAdjudicationCard sessionId={sessionId} />;
  }
  if (paused && (hasPendingQuestion || checkpointStatus === 'in_flight')) return null;
  const available = paused && checkpointStatus === 'available';
  const sessionAborted = paused && checkpointStatus === 'aborted';
  const isBriefStage = available && !incomplete && meta?.stage === 'brief';
  const briefSummaryText = (() => {
    if (
      !isBriefStage ||
      !meta?.briefContent ||
      typeof meta.briefContent !== 'object' ||
      Array.isArray(meta.briefContent)
    ) {
      return null;
    }
    const brief = meta.briefContent as Record<string, unknown>;
    const parts: string[] = [];
    if (typeof brief.chapterTitle === 'string' && brief.chapterTitle.trim())
      parts.push(brief.chapterTitle.trim());
    if (typeof brief.goal === 'string' && brief.goal.trim()) parts.push(brief.goal.trim());
    else if (typeof brief.summary === 'string' && brief.summary.trim())
      parts.push(brief.summary.trim());
    return parts.length > 0 ? parts.join(' — ') : null;
  })();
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
    await useChapterReviewStore.getState().reviewRedo(briefFeedback.trim() || undefined, sessionId);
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
              : incomplete
                ? 'workbench.continuation.outputLimit'
                : 'workbench.continuation.paused',
        )}
      />
      <PanelBody>
        <InlineNotice intent="neutral" compact animated={false} role="status">
          {t(
            paused && checkpointStatus !== 'available'
              ? checkpointStatus === 'loading'
                ? 'workbench.continuation.loading'
                : checkpointStatus === 'aborted'
                  ? 'workbench.continuation.sessionAborted'
                  : 'workbench.continuation.unavailable'
              : incomplete
                ? 'workbench.continuation.partialSaved'
                : isBriefStage
                  ? 'workbench.continuation.briefPaused'
                  : identified
                    ? 'workbench.legacyApprovalStopped'
                    : 'workbench.continuation.unavailable',
          )}
        </InlineNotice>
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
        {canSelectCompileIntent && reviewSelection?.text?.trim() && (
          <div className="writing-paused-selection-box" data-testid="writing-paused-selection-box">
            <div className="writing-paused-selection-head">
              <span>{t('agent.selectionHint')}</span>
              <Button
                appearance="subtle"
                size="small"
                disabled={intentCompiling || resuming}
                onClick={() => {
                  useChapterReviewStore.getState().setReviewSelection(sessionId, null);
                }}
              >
                {t('agent.clearSelection')}
              </Button>
            </div>
            <blockquote className="writing-paused-selection-quote">
              {reviewSelection.text}
            </blockquote>
            <div className="writing-paused-intent-input-row">
              <input
                type="text"
                className="writing-paused-intent-input"
                data-testid="writing-paused-intent-input"
                value={redoInstruction}
                placeholder={t('agent.instructionInputPlaceholder')}
                disabled={intentCompiling || resuming}
                onChange={(e) => setRedoInstruction(e.target.value)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault();
                    triggerCompileIntent();
                  }
                }}
              />
              <Button
                appearance="primary"
                size="small"
                data-testid="writing-paused-compile-intent-btn"
                disabled={intentCompiling || resuming || !redoInstruction.trim()}
                onClick={triggerCompileIntent}
              >
                {t(intentCompiling ? 'agent.intentCompiling' : 'agent.compileIntent')}
              </Button>
            </div>
            {intentCompileError && <PanelError message={intentCompileError} />}
          </div>
        )}
        {canSelectCompileIntent && compiledIntent && (
          <div className="writing-paused-intent-card" data-testid="writing-paused-intent-card">
            <p className="writing-paused-intent-title">{t('agent.intentCardTitle')}</p>
            <div className="writing-paused-intent-meta">
              <span>
                {t('agent.intentChangeLabel')}: {compiledIntent.change.summary}
              </span>
              {compiledIntent.scope?.anchor?.quote && (
                <blockquote className="writing-paused-selection-quote">
                  {compiledIntent.scope.anchor.quote}
                </blockquote>
              )}
              <span>
                {t('agent.intentLockedLabel')}:{' '}
                {compiledIntent.lockedItems.length > 0
                  ? compiledIntent.lockedItems
                      .map(
                        (item) =>
                          `${item.field} (${t(item.authority === 'hard' ? 'agent.intentHardLock' : 'agent.intentSoftLock')})`,
                      )
                      .join(' / ')
                  : t('agent.intentNoLocked')}
              </span>
              <span>{t('agent.guardAnchorNote')}</span>
            </div>
            <div className="writing-paused-intent-actions">
              <Button
                appearance="primary"
                size="small"
                data-testid="writing-paused-confirm-redo-btn"
                disabled={resuming}
                onClick={() => {
                  void useChapterReviewStore.getState().confirmRedoWithIntent(sessionId);
                }}
              >
                {t('agent.intentConfirmRedo')}
              </Button>
              <Button
                appearance="subtle"
                size="small"
                disabled={resuming}
                onClick={() => {
                  useChapterReviewStore.getState().clearCompiledIntent(sessionId);
                }}
              >
                {t('agent.cancel')}
              </Button>
            </div>
          </div>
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
          {identified && meta?.chapterId && (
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
