import { useMemo, useState, type ReactNode } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { DocumentRegular, FlagRegular, GlobeRegular, InfoRegular } from '@fluentui/react-icons';
import { useAppStore } from '../../shared/store/appStore';
import { useChapterReviewStore } from '../../shared/store/chapterReviewStore';
import { useToastStore } from '../../shared/store/toastStore';
import { getSessionProject } from '../../shared/store/agentEvents';
import { useI18n } from '../../shared/i18n/useI18n';
import { Button, FluentIcon } from '../../shared/components/fluent';
import { renderAgentErrorMessage } from '../../shared/utils/agentErrorDisplay';
import { lastRetryableUserMessage } from '../agent-panel/messageGrouping';
import type { ChainRunState } from '../../shared/store/chainStreamBuffer';
import type { ChainTimelineState } from '../../shared/store/chainTimeline';
import { openWriting } from '../editor/openWriting';
import {
  formatElapsed,
  nodeDisplayName,
  projectChapterCandidateEnvelopes,
  projectOutcomeErrorLines,
  projectOutcomeRows,
  projectTimelineFeedMeta,
} from './chainTimelineView';
import {
  buildOutcomeDiagnosticText,
  humanizeOutcomeErrorLine,
  isTerminalUnresumableErrorLine,
} from './chainOutcomeProjection';
import { FieldError } from '../../shared/components/feedback';

/** Writing chain terminal outcome zone (completed / error / aborted) + pending candidate slot. */

export function ChainOutcome({
  sessionId,
  run,
  timeline,
  children,
}: {
  sessionId: string;
  run: ChainRunState;
  timeline: ChainTimelineState | undefined;
  /** W4 组件挂载槽（chapter_candidate 待落盘审阅——产物区顶部）。 */
  children?: ReactNode;
}) {
  const {
    pendingPatchBySession,
    novelChapters,
    projectPath,
    resolvedLocale,
    setActivePage,
    setAgentPanelOpen,
    agentSessionId,
    agentMessages,
    activeSessionRunning,
    sessionSwitching,
    agentViewReadonly,
    sendAgentMessage,
  } = useAppStore(
    useShallow((s) => ({
      pendingPatchBySession: s.pendingPatchBySession,
      novelChapters: s.novelChapters,
      projectPath: s.currentProject?.path,
      resolvedLocale: s.resolvedLocale,
      setActivePage: s.setActivePage,
      setAgentPanelOpen: s.setAgentPanelOpen,
      agentSessionId: s.agentSessionId,
      agentMessages: s.agentMessages,
      activeSessionRunning: s.activeSessionRunning,
      sessionSwitching: s.sessionSwitching,
      agentViewReadonly: s.agentViewReadonly,
      sendAgentMessage: s.sendAgentMessage,
    })),
  );
  const { pausedReviewBySession, reviewContinue, reviewAbort, resumeBusy, resumeError } =
    useChapterReviewStore(
      useShallow((s) => ({
        pausedReviewBySession: s.pausedReviewBySession,
        reviewContinue: s.reviewContinue,
        reviewAbort: s.reviewAbort,
        resumeBusy: Boolean(s.reviewResumingBySession?.[sessionId]),
        resumeError: s.reviewResumeErrorBySession?.[sessionId],
      })),
    );
  const { t } = useI18n(resolvedLocale);
  const [copied, setCopied] = useState(false);

  const entries = useMemo(() => timeline?.entries ?? [], [timeline]);
  const terminal =
    run.status === 'completed' ||
    run.status === 'error' ||
    run.status === 'aborted' ||
    run.status === 'interrupted';
  const completedStepCount = run.completedNodeCount ?? run.completedNodes?.length ?? 0;
  const sentinelErrorMessage = useMemo(() => {
    if (!terminal || run.status !== 'error') return undefined;
    const msg = run.errorMessage?.trim() || timeline?.errorMessage?.trim();
    return msg || undefined;
  }, [terminal, run.status, run.errorMessage, timeline?.errorMessage]);
  const rawErrorLines = useMemo(() => {
    if (!terminal || run.status === 'completed') return [];
    const lines = projectOutcomeErrorLines(entries);
    return lines.length === 0 && sentinelErrorMessage ? [sentinelErrorMessage] : lines;
  }, [terminal, run.status, entries, sentinelErrorMessage]);
  const authorityRevoked = useMemo(
    () => [...rawErrorLines, sentinelErrorMessage ?? ''].some(isTerminalUnresumableErrorLine),
    [rawErrorLines, sentinelErrorMessage],
  );
  const errorLines = useMemo(
    () => rawErrorLines.map((line) => humanizeOutcomeErrorLine(line, t)),
    [rawErrorLines, t],
  );
  const canContinueFromCheckpoint =
    !authorityRevoked &&
    (run.resumable === true ||
      (run.status !== 'error' &&
        run.resumable !== false &&
        (completedStepCount > 0 ||
          run.partialDraftSaved === true ||
          Boolean(run.draftText) ||
          Boolean(run.streamText))));
  const nextStepIndex = completedStepCount + 1;
  const retryableFirstStepMessage = useMemo(() => {
    if (
      canContinueFromCheckpoint ||
      authorityRevoked ||
      run.status !== 'error' ||
      !projectPath ||
      agentSessionId !== sessionId
    )
      return null;
    return lastRetryableUserMessage(agentMessages);
  }, [
    canContinueFromCheckpoint,
    authorityRevoked,
    run.status,
    projectPath,
    agentSessionId,
    sessionId,
    agentMessages,
  ]);
  const canRetryFirstStep = Boolean(
    !canContinueFromCheckpoint &&
      !authorityRevoked &&
      run.status === 'error' &&
      projectPath &&
      (retryableFirstStepMessage || (run.runId && run.resumable !== false)),
  );
  const firstStepRetryDisabled =
    resumeBusy || activeSessionRunning || sessionSwitching || agentViewReadonly;
  const handleRetryFirstStep = () => {
    if (!projectPath || firstStepRetryDisabled) return;
    if (retryableFirstStepMessage) {
      void sendAgentMessage(retryableFirstStepMessage.content, {
        projectPath,
        sessionId,
        messageId: retryableFirstStepMessage.id,
      });
      return;
    }
    if (run.runId && run.resumable !== false) {
      void reviewContinue(sessionId);
    }
  };

  const pendingChapterCandidateChapterId = useMemo(() => {
    const envelopes = projectChapterCandidateEnvelopes({
      pendingPatchBySession,
      sessionProjects: getSessionProject,
      projectPath,
      observedSessionId: sessionId,
    });
    return envelopes[0]?.chapterId ?? null;
  }, [pendingPatchBySession, projectPath, sessionId]);

  const rows = useMemo(
    () =>
      projectOutcomeRows({
        entries,
        pendingChapterCandidateChapterId,
        pausedChapterId: pausedReviewBySession[sessionId]?.chapterId,
        novelChapters,
      }),
    [entries, pendingChapterCandidateChapterId, pausedReviewBySession, sessionId, novelChapters],
  );

  if (!terminal) {
    return children !== undefined ? (
      <div className="writing-outcome writing-outcome--pending">{children}</div>
    ) : null;
  }

  const meta = projectTimelineFeedMeta(entries);
  const durationLabel =
    meta.startedAt !== null ? formatElapsed(Math.max(0, run.updatedAt - meta.startedAt)) : null;
  const proseChapter =
    rows.prose !== null ? novelChapters.find((ch) => ch.id === rows.prose!.chapterId) : undefined;

  const handleCopyDiagnostics = () => {
    const diagnostic = buildOutcomeDiagnosticText(sessionId, run, rawErrorLines);
    const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : undefined;
    if (clipboard?.writeText === undefined) {
      useToastStore.getState().showToast(t('writing.outcome.copyFailed'), 'error');
      return;
    }
    void clipboard
      .writeText(diagnostic)
      .then(() => {
        setCopied(true);
        useToastStore.getState().showToast(t('writing.outcome.copied'), 'success', 4000);
      })
      .catch(() => {
        useToastStore.getState().showToast(t('writing.outcome.copyFailed'), 'error');
      });
  };

  if (run.status === 'completed') {
    return (
      <section
        className="writing-outcome writing-outcome--completed closure-card"
        data-outcome-kind="completed"
        aria-label={t('writing.outcome.completedTitle')}
      >
        {children}
        <h4 className="writing-outcome-title">
          <FluentIcon name="check" className="writing-outcome-ic" />
          {t('writing.outcome.completedTitle')}
          {durationLabel ? (
            <span className="writing-outcome-dur">
              {t('writing.outcome.duration', { d: durationLabel })}
            </span>
          ) : null}
        </h4>
        <p className="writing-outcome-sub">{t('writing.outcome.completedSub')}</p>
        {rows.prose || rows.counts.length > 0 || rows.notes.length > 0 ? (
          <ul className="writing-disk-list">
            {rows.prose ? (
              <li className="writing-disk-item" data-disk-metric="prose">
                <span className="writing-disk-ic" aria-hidden="true">
                  <DocumentRegular />
                </span>
                <span className="writing-disk-name">{rows.prose.path}</span>
                <span className="writing-disk-grow" />
                {proseChapter ? (
                  <Button
                    appearance="transparent"
                    size="small"
                    type="button"
                    className="writing-disk-link"
                    onClick={() => void openWriting(proseChapter)}
                  >
                    {t('writing.outcome.openProse')}
                  </Button>
                ) : null}
              </li>
            ) : null}
            {rows.counts.map((row) => (
              <li className="writing-disk-item" key={row.metric} data-disk-metric={row.metric}>
                <span className="writing-disk-ic" aria-hidden="true">
                  {row.metric === 'worldEvents' ? <GlobeRegular /> : <FlagRegular />}
                </span>
                <span className="writing-disk-name">{t(`writing.outcome.${row.metric}`)}</span>
                <span className="writing-disk-grow" />
                <span className="writing-disk-cnt">
                  <b>{row.count}</b>{' '}
                  {t(
                    row.metric === 'worldEvents'
                      ? 'writing.outcome.unitEvents'
                      : 'writing.outcome.unitItems',
                  )}
                  {row.metric === 'worldEvents' ? (
                    <Button
                      appearance="transparent"
                      size="small"
                      type="button"
                      className="writing-disk-link"
                      onClick={() => setActivePage('world_sandbox')}
                    >
                      {t('writing.outcome.openWorld')}
                    </Button>
                  ) : null}
                </span>
              </li>
            ))}
            {rows.notes.map((row) => (
              <li
                className="writing-disk-item writing-disk-item--note"
                key={row.metric}
                data-disk-metric={row.metric}
              >
                <span className="writing-disk-ic" aria-hidden="true">
                  {row.metric === 'compactExtract' ? (
                    <FluentIcon name="globe" />
                  ) : row.metric === 'compactSettle' ? (
                    <FluentIcon name="merge" />
                  ) : (
                    <InfoRegular />
                  )}
                </span>
                {row.metric === 'compactExtract' || row.metric === 'compactSettle' ? (
                  <span className="writing-disk-name">
                    {t(
                      row.metric === 'compactExtract'
                        ? 'writing.outcome.compactExtract'
                        : 'writing.outcome.compactSettle',
                    )}
                  </span>
                ) : null}
                <span className="writing-disk-note-line" title={row.line}>
                  {row.line}
                </span>
                {row.metric === 'storySync' ? (
                  <Button
                    appearance="transparent"
                    size="small"
                    type="button"
                    className="writing-disk-link"
                    onClick={() => setAgentPanelOpen(true)}
                  >
                    {t('writing.outcome.openChat')}
                  </Button>
                ) : null}
              </li>
            ))}
          </ul>
        ) : (
          <p className="writing-outcome-norows">{t('writing.outcome.noRows')}</p>
        )}
      </section>
    );
  }

  if (run.status === 'error') {
    const errorNodeId = run.errorNodeId ?? run.currentNodeId;
    const errorNodeLabel = errorNodeId !== null ? nodeDisplayName(errorNodeId, t) : null;
    return (
      <section
        className="writing-outcome writing-outcome--error closure-card"
        data-outcome-kind="error"
        aria-label={t('writing.outcome.errorTitle')}
      >
        {children}
        <h4 className="writing-outcome-title">
          <FluentIcon name="error" className="writing-outcome-ic writing-outcome-ic--error" />
          {t('writing.outcome.errorTitle')}
        </h4>
        <p className="writing-outcome-sub">
          {errorNodeLabel !== null
            ? t('writing.outcome.errorAt', { node: errorNodeLabel })
            : sentinelErrorMessage
              ? t('writing.outcome.errorBeforeStart')
              : t('writing.outcome.errorAtUnknown')}
        </p>
        {errorLines.length > 0 ? (
          <ul className="writing-outcome-errors">
            {errorLines.map((line, i) => (
              <li className="writing-outcome-errline" key={`${i}-${line.slice(0, 24)}`}>
                {line}
              </li>
            ))}
          </ul>
        ) : (
          <p className="writing-outcome-norows">{t('writing.outcome.noErrorDetail')}</p>
        )}
        <p className="writing-outcome-hint">
          {canContinueFromCheckpoint
            ? t('writing.outcome.resumableHint')
            : t('writing.outcome.retryHint')}
        </p>
        {resumeError?.message ? (
          <FieldError className="writing-outcome-hint" role="alert">
            {renderAgentErrorMessage(resumeError.message, t)}
          </FieldError>
        ) : null}
        <div className="writing-outcome-actions">
          {canContinueFromCheckpoint && (
            <>
              <Button
                appearance="transparent"
                size="small"
                type="button"
                className="writing-final-btn writing-final-btn--primary"
                disabled={resumeBusy}
                aria-busy={resumeBusy || undefined}
                onClick={() => void reviewContinue(sessionId)}
              >
                {resumeBusy
                  ? t('agent.reviewResuming')
                  : completedStepCount > 0
                    ? t('writing.outcome.continueFromStep', { step: nextStepIndex })
                    : t('writing.outcome.continueChapter')}
              </Button>
              <Button
                appearance="transparent"
                size="small"
                type="button"
                className="writing-final-btn"
                disabled={resumeBusy}
                onClick={() => void reviewAbort(sessionId)}
              >
                {t('writing.outcome.abortChapter')}
              </Button>
            </>
          )}
          {canRetryFirstStep && (
            <Button
              type="button"
              size="small"
              appearance="primary"
              icon={<FluentIcon name="refresh" />}
              disabled={firstStepRetryDisabled}
              data-testid="writing-outcome-retry-btn"
              onClick={handleRetryFirstStep}
            >
              {t('agent.retry')}
            </Button>
          )}
          <Button
            appearance="transparent"
            size="small"
            type="button"
            className="writing-final-btn"
            onClick={handleCopyDiagnostics}
          >
            {copied ? t('writing.outcome.copied') : t('writing.outcome.copyDiagnostics')}
          </Button>
          <Button
            appearance="transparent"
            size="small"
            type="button"
            className={`writing-final-btn${!canContinueFromCheckpoint ? ' writing-final-btn--primary' : ''}`}
            onClick={() => {
              setAgentPanelOpen(true);
            }}
          >
            {t('writing.outcome.backToChat')}
          </Button>
        </div>
      </section>
    );
  }

  return (
    <section
      className="writing-outcome writing-outcome--aborted closure-card"
      data-outcome-kind="aborted"
      aria-label={t('writing.outcome.abortedTitle')}
    >
      {children}
      <h4 className="writing-outcome-title">
        <FluentIcon name="stop" className="writing-outcome-ic writing-outcome-ic--muted" />
        {t('writing.outcome.abortedTitle')}
        {durationLabel ? (
          <span className="writing-outcome-dur">
            {t('writing.outcome.duration', { d: durationLabel })}
          </span>
        ) : null}
      </h4>
      <p className="writing-outcome-sub">{t('writing.outcome.abortedBody')}</p>
      <p className="writing-outcome-hint">{t('writing.outcome.abortedKept')}</p>
      <p className="writing-outcome-hint">
        {canContinueFromCheckpoint
          ? t('writing.outcome.resumableHint')
          : t('writing.outcome.retryHint')}
      </p>
      {resumeError?.message ? (
        <FieldError className="writing-outcome-hint" role="alert">
          {resumeError.message}
        </FieldError>
      ) : null}
      <div className="writing-outcome-actions">
        {canContinueFromCheckpoint && (
          <>
            <Button
              appearance="transparent"
              size="small"
              type="button"
              className="writing-final-btn writing-final-btn--primary"
              disabled={resumeBusy}
              aria-busy={resumeBusy || undefined}
              onClick={() => {
                void reviewContinue(sessionId);
              }}
            >
              {resumeBusy
                ? t('agent.reviewResuming')
                : completedStepCount > 0
                  ? t('writing.outcome.continueFromStep', { step: nextStepIndex })
                  : t('writing.outcome.continueChapter')}
            </Button>
            <Button
              appearance="transparent"
              size="small"
              type="button"
              className="writing-final-btn"
              disabled={resumeBusy}
              onClick={() => {
                void reviewAbort(sessionId);
              }}
            >
              {t('writing.outcome.abortChapter')}
            </Button>
          </>
        )}
        <Button
          appearance="transparent"
          size="small"
          type="button"
          className={`writing-final-btn${!canContinueFromCheckpoint ? ' writing-final-btn--primary' : ''}`}
          onClick={() => {
            setAgentPanelOpen(true);
          }}
        >
          {t('writing.outcome.backToChat')}
        </Button>
      </div>
    </section>
  );
}
