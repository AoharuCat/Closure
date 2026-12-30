import './agent-chain-review.css';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { Badge, Button, FluentIcon, ProgressBar } from '../../shared/components/fluent';
import { AlertBanner, InlineNotice, StatusIndicator } from '../../shared/components/feedback';
import { SpringCollapse } from '../../shared/components/motion';
import { useAppStore } from '../../shared/store/appStore';
import { useChapterReviewStore } from '../../shared/store/chapterReviewStore';
import { useI18n } from '../../shared/i18n/useI18n';
import {
  resolveMonotonicCompletedCount,
  resolveObservedChainPostWriteMode,
  type ChainRunState,
} from '../../shared/store/chainStreamBuffer';
import { nodeDisplayName } from '../writing/chainTimelineView';
import { fallbackReasonLabel, modelRouteLabel } from '../../shared/model/modelDisplay';
import {
  buildOrderedChainNodes,
  resolveChainRunCardDisplayText,
  resolveChainStepDisplay,
  scrollActiveChainStepIntoView,
} from './chainRunCardDisplay';
import { extractChainDraftView } from './chainEnvelope';
import { renderAgentErrorMessage } from '../../shared/utils/agentErrorDisplay';
import { marked } from 'marked';
import DOMPurify from 'dompurify';
import { AgentFluentIcon } from './fluentAgentIcons';
import { humanizeChainNodeId } from './interruptedWorkFormat';
import {
  canContinueChainFromCheckpoint,
  isBrokenCurrentCheckpointErrorLine,
  isTerminalUnresumableErrorLine,
} from '../writing/chainOutcomeProjection';
import {
  BrokenCheckpointResetAction,
  getTimelineCheckpointErrorFlags,
} from './BrokenCheckpointResetAction';
import { resolveChainTerminalNode } from './chainRunTerminalNode';
import { isViewingWritingRunForSession, openWritingRunView } from '../writing/writingRunNavigation';

// Chapter-chain run card mounted at the tail of AgentMessages (stepper, streaming draft, error/resume actions).

type Props = {
  run: ChainRunState;
  sessionId?: string;
  onRetry?: () => void;
  onResume?: () => void;
  onContinueFromCheckpoint?: () => void;
  onAbortChain?: () => void;
};

function renderMarkdown(content: string): string {
  const html = marked.parse(content, { async: false }) as string;
  return DOMPurify.sanitize(html);
}

export function ChainRunCard({
  run,
  sessionId,
  onRetry,
  onResume,
  onContinueFromCheckpoint,
  onAbortChain,
}: Props) {
  const {
    resolvedLocale,
    modelConfigForCard,
    activeSessionId,
    timelineTerminalUnresumable,
    timelineBrokenCheckpoint,
    viewingTargetRun,
  } = useAppStore(
    useShallow((s) => {
      const targetSid = sessionId ?? s.agentSessionId ?? run.sessionId ?? undefined;
      const flags = getTimelineCheckpointErrorFlags(
        targetSid ? s.chainTimelineBySession?.[targetSid] : undefined,
      );
      return {
        resolvedLocale: s.resolvedLocale,
        modelConfigForCard: s.modelConfig as
          | import('@closure/shared-contracts').ModelConfig
          | undefined,
        activeSessionId: s.agentSessionId ?? undefined,
        timelineTerminalUnresumable: flags.terminalUnresumable,
        timelineBrokenCheckpoint: flags.brokenCheckpoint,
        viewingTargetRun: isViewingWritingRunForSession(s, targetSid),
      };
    }),
  );
  const { reviewContinue, reviewAbort, resumeBusy, rawResumeError } = useChapterReviewStore(
    useShallow((s) => {
      const targetSid = sessionId ?? activeSessionId ?? run.sessionId ?? undefined;
      return {
        reviewContinue: s.reviewContinue,
        reviewAbort: s.reviewAbort,
        resumeBusy: Boolean(targetSid && s.reviewResumingBySession?.[targetSid]),
        rawResumeError: targetSid ? s.reviewResumeErrorBySession?.[targetSid] : undefined,
      };
    }),
  );
  const resumeErrorRunId = (
    rawResumeError as (typeof rawResumeError & { runId?: string }) | undefined
  )?.runId;
  const resumeError =
    rawResumeError && (!resumeErrorRunId || resumeErrorRunId === run.runId)
      ? rawResumeError
      : undefined;
  const { t } = useI18n(resolvedLocale);
  const targetSessionId = sessionId ?? activeSessionId ?? run.sessionId;
  const switchReasonLabel = run.modelSwitch ? fallbackReasonLabel(run.modelSwitch.reason, t) : '';

  const [open, setOpen] = useState(false);
  const stepsId = useId();
  const stepsListRef = useRef<HTMLDivElement | null>(null);
  const compact = run.status === 'paused';
  const interrupted = run.status === 'aborted' || run.status === 'interrupted';
  const failed = run.status === 'error';
  const completedStepCount = run.completedNodeCount ?? run.completedNodes?.length ?? 0;
  const terminalUnresumable =
    timelineTerminalUnresumable ||
    isTerminalUnresumableErrorLine(run.errorMessage ?? '') ||
    isTerminalUnresumableErrorLine(resumeError?.message ?? '');
  const canResetBrokenCheckpoint =
    timelineBrokenCheckpoint ||
    isBrokenCurrentCheckpointErrorLine(run.errorMessage ?? '') ||
    isBrokenCurrentCheckpointErrorLine(resumeError?.message ?? '');
  const canContinueFromCheckpoint = canContinueChainFromCheckpoint({ run, terminalUnresumable });
  const nextStepIndex = completedStepCount + 1;
  const continueLabel = resumeBusy
    ? t('agent.reviewResuming')
    : completedStepCount > 0
      ? t('agent.chainCard.continueFromStep', { step: nextStepIndex })
      : t('agent.chainCard.continueChapter');

  const completedNodesList = run.completedNodes ?? [];
  const effectiveCurrentNodeId = run.currentNodeId ?? null;
  const effectiveErrorNodeId = run.errorNodeId ?? run.failedNodeId ?? null;
  const orderedNodes = useMemo(
    () =>
      buildOrderedChainNodes({
        completedNodes: completedNodesList,
        currentNodeId: effectiveCurrentNodeId,
        errorNodeId: effectiveErrorNodeId,
        streamNodeId: run.streamNodeId,
        totalNodeCount: run.totalNodeCount,
      }),
    [
      completedNodesList,
      effectiveCurrentNodeId,
      effectiveErrorNodeId,
      run.streamNodeId,
      run.totalNodeCount,
    ],
  );
  const syncMode = useMemo(
    () =>
      resolveObservedChainPostWriteMode(
        [...completedNodesList, effectiveCurrentNodeId, effectiveErrorNodeId, run.streamNodeId],
        run.totalNodeCount,
      ),
    [
      completedNodesList,
      effectiveCurrentNodeId,
      effectiveErrorNodeId,
      run.streamNodeId,
      run.totalNodeCount,
    ],
  );

  const doneCount = resolveMonotonicCompletedCount(run);
  const totalCount = Math.max(orderedNodes.length, run.totalNodeCount ?? 0);
  const progressRatio = totalCount > 0 ? Math.min(1, doneCount / totalCount) : 0;

  const rawChainDraft = run.streamText || run.draftText || '';
  const draftText = useMemo(
    () => (rawChainDraft ? extractChainDraftView(rawChainDraft).text : ''),
    [rawChainDraft],
  );
  const bodyHtml = useMemo(() => (draftText ? renderMarkdown(draftText) : null), [draftText]);
  const streamLabel = run.streamNodeId ? nodeDisplayName(run.streamNodeId, t) : null;

  // 中断/失败归因优先取真实报错/在流未完成节点；规划审核刚完成即中断时锚定 brief-reviewer-node，
  // 且顺延待跑节点时跳过从未进入的条件分支（revision-optimizer-node / revision-guard-agent）。
  const terminalNode = useMemo(
    () =>
      resolveChainTerminalNode({
        orderedNodes,
        completedNodes: completedNodesList,
        currentNodeId: effectiveCurrentNodeId,
        errorNodeId: effectiveErrorNodeId,
        streamNodeId: run.streamNodeId ?? null,
        terminal: interrupted || failed,
      }),
    [
      completedNodesList,
      effectiveCurrentNodeId,
      effectiveErrorNodeId,
      failed,
      interrupted,
      orderedNodes,
      run.streamNodeId,
    ],
  );
  const { headerStepLabel, placeholderText, activeStepNodeId } = resolveChainRunCardDisplayText({
    status: run.status,
    preparingLabel: run.preparingLabel,
    currentNodeId: effectiveCurrentNodeId,
    errorNodeId: effectiveErrorNodeId,
    terminalNode,
    compact,
    interrupted,
    failed,
    t,
  });
  useEffect(() => {
    if (open) scrollActiveChainStepIntoView(stepsListRef.current, activeStepNodeId);
  }, [open, activeStepNodeId]);

  return (
    <div
      className={[
        'chain-run-card',
        open ? 'is-open' : '',
        compact ? 'chain-run-card--compact' : '',
        interrupted ? 'chain-run-card--interrupted' : '',
        failed ? 'chain-run-card--failed' : '',
      ]
        .filter(Boolean)
        .join(' ')}
      data-status={run.status}
    >
      <div className="chain-run-card-header">
        <div className="chain-run-card-header-row">
          <button
            type="button"
            className="chain-run-card-toggle"
            aria-expanded={open}
            aria-controls={stepsId}
            onClick={() => setOpen((v) => !v)}
          >
            <FluentIcon name="chevronRight" className="chain-run-card-chevron" />
            <AgentFluentIcon name="account_tree" className="chain-run-card-icon" />
            <span className="chain-run-card-title">{t('agent.chainRunTitle')}</span>
            {syncMode !== null && (
              <Badge
                appearance="tint"
                color={syncMode === 'compact' ? 'informative' : 'brand'}
                size="small"
                shape="rounded"
                className="chain-run-card-mode-badge"
                data-chain-sync-mode={syncMode}
              >
                {t(
                  syncMode === 'compact'
                    ? 'writing.run.syncModeCompact'
                    : 'writing.run.syncModeFull',
                )}
              </Badge>
            )}
            <span className="chain-run-card-summary">
              {headerStepLabel}
              {doneCount}/{totalCount}
            </span>
            {interrupted && (
              <span className="chain-run-card-tag chain-run-card-tag--warning">
                {t('agent.chainInterrupted')}
              </span>
            )}
            {failed && (
              <span className="chain-run-card-tag chain-run-card-tag--error">
                {t('agent.chainFailed')}
              </span>
            )}
            {run.status === 'running' && (
              <StatusIndicator
                status="running"
                className="chain-run-card-running"
                aria-label={t('agent.generating')}
              />
            )}
          </button>
          {targetSessionId && !viewingTargetRun && (
            <Button
              appearance="subtle"
              size="small"
              className="chain-run-card-open-run-btn"
              data-testid="chain-run-card-open-run-btn"
              icon={<FluentIcon name="openInNew" width={12} height={12} />}
              title={t('writing.run.openRunViewTooltip')}
              onClick={() => openWritingRunView(targetSessionId)}
            >
              {t('writing.run.openRunView')}
            </Button>
          )}
        </div>
        {run.status === 'running' && (
          <ProgressBar
            className="chain-run-card-progress"
            thickness="medium"
            value={progressRatio}
            max={1}
          />
        )}
      </div>
      <SpringCollapse open={open} keepMounted id={stepsId} className="agent-collapse-host">
        <div className="chain-run-card-steps" role="list" ref={stepsListRef}>
          {orderedNodes.map((nodeId) => {
            const done = completedNodesList.includes(nodeId);
            const current = !done && nodeId === effectiveCurrentNodeId;
            const errored = !compact && nodeId === effectiveErrorNodeId;
            const { stepModels, stepRoutes, indicatorStatus, statusClassName } =
              resolveChainStepDisplay({
                nodeId,
                modelSelections: run.modelSelections,
                modelConfig: modelConfigForCard,
                errored,
                done,
                current,
                compact,
              });
            return (
              <span
                key={nodeId}
                className="chain-run-card-step"
                role="listitem"
                data-chain-step-node={nodeId}
              >
                <StatusIndicator status={indicatorStatus} static className={statusClassName} />
                <span
                  className={[
                    'chain-run-card-step-label',
                    current || errored ? 'chain-run-card-step-label--current' : '',
                  ]
                    .filter(Boolean)
                    .join(' ')}
                >
                  {nodeDisplayName(nodeId, t)}
                </span>
                {stepModels.length > 0 && (
                  <span
                    className="chain-run-card-step-model"
                    data-chain-step-model={nodeId}
                    title={stepRoutes.join(' · ')}
                  >
                    {t('agent.chainStepModel', { model: stepModels.join(' · ') })}
                  </span>
                )}
              </span>
            );
          })}
        </div>
      </SpringCollapse>
      {run.modelSwitch ? (
        <InlineNotice
          intent="info"
          compact
          className="chain-run-card-model-switch"
          iconName="refresh"
        >
          {t('agent.chainModelSwitch', {
            node: run.modelSwitch.nodeId
              ? humanizeChainNodeId(run.modelSwitch.nodeId, t)
              : run.modelSwitch.nodeLabel,
            from: modelRouteLabel(modelConfigForCard, run.modelSwitch.from),
            to: modelRouteLabel(modelConfigForCard, run.modelSwitch.to),
          })}
          {switchReasonLabel &&
            ` · ${t('agent.chainModelSwitchReason', { reason: switchReasonLabel })}`}
        </InlineNotice>
      ) : null}
      {!compact && (
        <div className="chain-run-card-body">
          {bodyHtml && (run.streaming || interrupted || failed) ? (
            <div
              className={`agent-msg-md${run.streaming ? ' agent-msg-md--streaming' : ''}`}
              dangerouslySetInnerHTML={{ __html: bodyHtml }}
            />
          ) : (
            <div className="chain-run-card-placeholder">
              {run.status === 'running' && (
                <StatusIndicator status="running" static className="chain-run-card-running" />
              )}
              <span className="chain-run-card-placeholder-label">{placeholderText}</span>
            </div>
          )}
          {streamLabel && bodyHtml && run.streaming && (
            <div className="chain-run-card-stream-meta">
              {t('agent.chainStreaming', { node: streamLabel })}
            </div>
          )}
          {(interrupted || failed) &&
            (canContinueFromCheckpoint || canResetBrokenCheckpoint || onRetry) && (
              <div className="chain-run-card-actions">
                {canResetBrokenCheckpoint && !canContinueFromCheckpoint && (
                  <BrokenCheckpointResetAction
                    sessionId={targetSessionId}
                    testId="chain-run-card-reset-checkpoint-btn"
                  />
                )}
                {canContinueFromCheckpoint && (
                  <>
                    <Button
                      appearance="primary"
                      size="small"
                      className="chain-run-card__continue-btn"
                      icon={<AgentFluentIcon name="play_arrow" />}
                      disabled={resumeBusy}
                      aria-busy={resumeBusy || undefined}
                      aria-label={continueLabel}
                      onClick={() => {
                        if (targetSessionId) openWritingRunView(targetSessionId);
                        if (onContinueFromCheckpoint) {
                          onContinueFromCheckpoint();
                        } else {
                          void reviewContinue(targetSessionId);
                        }
                      }}
                    >
                      {continueLabel}
                    </Button>
                    <Button
                      appearance="subtle"
                      size="small"
                      className="chain-run-card__abort-btn"
                      disabled={resumeBusy}
                      onClick={() => {
                        if (onAbortChain) {
                          onAbortChain();
                        } else {
                          void reviewAbort(targetSessionId);
                        }
                      }}
                    >
                      {t('agent.chainCard.abortChapter')}
                    </Button>
                  </>
                )}
                {onRetry && !canResetBrokenCheckpoint && (
                  <Button
                    appearance="secondary"
                    size="small"
                    className="agent-message-error-retry"
                    onClick={onRetry}
                  >
                    {t('agent.retry')}
                  </Button>
                )}
              </div>
            )}
          {(interrupted || failed) && (resumeError?.message || (failed && run.errorMessage)) && (
            <AlertBanner intent="error" compact className="chain-run-card-feedback">
              {renderAgentErrorMessage(resumeError?.message ?? run.errorMessage ?? '', t)}
            </AlertBanner>
          )}
        </div>
      )}
      {compact && onResume && (
        <div className="chain-run-card-actions">
          <Button
            appearance="primary"
            size="small"
            className="agent-message-error-retry"
            onClick={onResume}
          >
            {t('agent.chainResume')}
          </Button>
        </div>
      )}
    </div>
  );
}
