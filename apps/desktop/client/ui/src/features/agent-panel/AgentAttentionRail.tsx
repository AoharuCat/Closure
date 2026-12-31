import './agent-narrative-incidents.css';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  classifyModelTerminalErrorCode,
  type RuntimeIncidentCardPayload,
} from '@closure/shared-contracts';
import { useShallow } from 'zustand/react/shallow';
import { Button, FluentIcon } from '../../shared/components/fluent';
import { AlertBanner, InlineNotice } from '../../shared/components/feedback';
import { SpringCollapse } from '../../shared/components/motion';
import {
  deriveEnhancedGoalState,
  dismissEnhancedGoalId,
  EnhancedGoalStatusStrip,
  EnhancedRuntimeErrorBanner,
  getEnhancedGoalIdentity,
  selectInlineEnhancedGoals,
  useDismissedEnhancedGoalIds,
  type EnhancedGoalStripEntry,
} from '../../shared/components/enhanced';
import { useAppStore } from '../../shared/store/appStore';
import { useChapterReviewStore } from '../../shared/store/chapterReviewStore';
import { BACKEND_ERROR_I18N, renderAgentErrorMessage } from '../../shared/utils/agentErrorDisplay';
import {
  canContinueChainFromCheckpoint,
  isBrokenCurrentCheckpointErrorLine,
  isTerminalUnresumableErrorLine,
} from '../writing/chainOutcomeProjection';
import {
  isDuplicateChainTailError,
  partitionAttentionIncidents,
  type InlineChainRunSnapshot,
} from './agentAttentionChainDedup';
import { BrokenCheckpointResetAction } from './BrokenCheckpointResetAction';
import { AgentFluentIcon } from './fluentAgentIcons';
import { RuntimeIncidentCard } from './RuntimeIncidentCard';

const EMPTY_INCIDENTS: RuntimeIncidentCardPayload[] = [];
const MODEL_SETTINGS_ERROR_KEYS = new Set([
  'agent.errorModelRefUnknown',
  'agent.errorModelAdmissionDenied',
  'agent.errorClaudeCliAuth',
  'agent.errorClaudeCliBilling',
  'agent.errorAcpModelUnavailable',
  'agent.errorAcpAuthOrIsolation',
  'agent.errorChatgptReauthRequired',
  'agent.errorChatgptPlanNotAuthorized',
]);
const NETWORK_SETTINGS_ERROR_KEYS = new Set(['agent.errorAcpLocationUnsupported']);
const MODEL_TERMINAL_SETTINGS_CODES = new Set([
  'auth-error',
  'quota-exhausted',
  'credits-exhausted',
  'account-disabled',
  'verification-required',
  'http-429',
  'http-5xx',
  'acp-overloaded',
  'acp-terminated',
]);
const NETWORK_TERMINAL_SETTINGS_CODES = new Set([
  'location-unsupported',
  'network-error',
  'network-timeout',
  'acp-network',
]);

function resolveErrorSettingsAction(error: string | null): 'model' | 'network' | null {
  if (!error) return null;
  const matched = BACKEND_ERROR_I18N.find((m) => m.match.test(error));
  if (matched) {
    if (NETWORK_SETTINGS_ERROR_KEYS.has(matched.key)) return 'network';
    if (MODEL_SETTINGS_ERROR_KEYS.has(matched.key)) return 'model';
    return null;
  }
  const code = classifyModelTerminalErrorCode(error);
  if (NETWORK_TERMINAL_SETTINGS_CODES.has(code)) return 'network';
  if (MODEL_TERMINAL_SETTINGS_CODES.has(code)) return 'model';
  return null;
}

export interface AgentAttentionRailProps {
  resolvedLocale: string;
  projectPath?: string;
  sessionId?: string | null;
  inlineChainRun?: InlineChainRunSnapshot | null;
  enhancedStatus: string;
  enhancedGoals: readonly EnhancedGoalStripEntry[];
  onRetryEnhanced: () => void;
  hasLiveChatEnhancedGoal: boolean;
  isDialoguePendingError: boolean;
  showNativeResponseUnavailable: boolean;
  showTurnStoppedLine: boolean;
  hasSessionTailError: boolean;
  error: string | null;
  tailNativeOutcomeError?: string | null;
  generating: boolean;
  retryScope: {
    sessionId: string | null;
    projectPath: string | null | undefined;
    disabled: boolean;
  };
  retryMessage: { id: string; content: string } | null;
  hasTurnCheckpoint: boolean;
  onRetryMessage: () => void;
  onResumeContinue: () => void;
  onResumeRerun: () => void;
  onClearAgentError: () => void;
  onResumeChapterChain?: () => void;
  onRetryIncidentManual?: (card: RuntimeIncidentCardPayload) => void;
  t: (key: string, params?: Record<string, string | number>) => string;
}

interface AttentionSlotItem {
  id: string;
  node: ReactNode;
}

/**
 * Single-slot bottom attention rail for AgentMessages:
 * - Filters enhanced goals through `selectInlineEnhancedGoals` (zero terminal failed cards).
 * - Renders at most 1 primary blocking/alert card at a time; additional items collapse behind `+N`.
 * - Guarantees every author-facing failure card carries an explicit dismiss action.
 */
export function AgentAttentionRail({
  resolvedLocale,
  projectPath,
  sessionId,
  inlineChainRun,
  enhancedStatus,
  enhancedGoals,
  onRetryEnhanced,
  hasLiveChatEnhancedGoal,
  isDialoguePendingError,
  showNativeResponseUnavailable,
  showTurnStoppedLine,
  hasSessionTailError,
  error,
  tailNativeOutcomeError,
  generating,
  retryScope,
  retryMessage,
  onRetryMessage,
  onResumeContinue,
  onResumeRerun,
  onClearAgentError,
  onResumeChapterChain,
  onRetryIncidentManual,
  t,
}: AgentAttentionRailProps) {
  const [expanded, setExpanded] = useState(false);
  const [dismissedReadError, setDismissedReadError] = useState(false);
  const [dismissedUnavailable, setDismissedUnavailable] = useState(false);
  const dismissedGoalIds = useDismissedEnhancedGoalIds(projectPath);

  const runtimeIncidentCards = useAppStore(
    useShallow((s) => s.runtimeIncidentCards ?? EMPTY_INCIDENTS),
  );
  const storeChainRun = useAppStore((s) =>
    inlineChainRun === undefined && sessionId ? s.chainRunBySession?.[sessionId] : undefined,
  );
  const effectiveInlineChainRun = inlineChainRun !== undefined ? inlineChainRun : storeChainRun;
  const resumeErrorMessage = useChapterReviewStore((s) => {
    const ownerSid = effectiveInlineChainRun?.sessionId ?? sessionId ?? null;
    return ownerSid ? (s.reviewResumeErrorBySession?.[ownerSid]?.message ?? null) : null;
  });

  useEffect(() => {
    setExpanded(false);
    setDismissedReadError(false);
    setDismissedUnavailable(false);
  }, [projectPath, sessionId]);

  useEffect(() => {
    if (enhancedStatus !== 'error') setDismissedReadError(false);
  }, [enhancedStatus]);
  useEffect(() => {
    if (!showNativeResponseUnavailable) setDismissedUnavailable(false);
  }, [showNativeResponseUnavailable]);

  const inlineEnhancedGoals = useMemo(
    () => selectInlineEnhancedGoals(enhancedGoals, dismissedGoalIds),
    [enhancedGoals, dismissedGoalIds],
  );

  const { visibleIncidents, excludedIncidentIds } = useMemo(
    () =>
      partitionAttentionIncidents({
        runtimeIncidentCards,
        sessionId,
        projectPath,
        generating,
        hasSessionTailError,
        chainRun: effectiveInlineChainRun,
        resumeErrorMessage,
      }),
    [
      runtimeIncidentCards,
      sessionId,
      projectPath,
      generating,
      hasSessionTailError,
      effectiveInlineChainRun,
      resumeErrorMessage,
    ],
  );
  const visibleIncidentCount = visibleIncidents.length;
  const errorSettingsAction = useMemo(() => resolveErrorSettingsAction(error), [error]);
  const tailErrorText = error ?? tailNativeOutcomeError ?? '';
  const isBrokenCheckpointError = isBrokenCurrentCheckpointErrorLine(tailErrorText);
  const failedChainStatus =
    effectiveInlineChainRun?.status === 'error' ||
    effectiveInlineChainRun?.status === 'aborted' ||
    effectiveInlineChainRun?.status === 'interrupted'
      ? effectiveInlineChainRun.status
      : null;
  const inlineChainFailed = failedChainStatus !== null;
  const tailTerminalUnresumable =
    isTerminalUnresumableErrorLine(tailErrorText) ||
    (inlineChainFailed &&
      (isTerminalUnresumableErrorLine(effectiveInlineChainRun?.errorMessage ?? '') ||
        isTerminalUnresumableErrorLine(resumeErrorMessage ?? '')));
  const canContinueTail =
    !tailTerminalUnresumable &&
    (!failedChainStatus ||
      canContinueChainFromCheckpoint({
        run: {
          status: failedChainStatus,
          resumable: effectiveInlineChainRun?.resumable,
          completedNodeCount: effectiveInlineChainRun?.completedNodeCount,
          completedNodes: effectiveInlineChainRun?.completedNodes
            ? [...effectiveInlineChainRun.completedNodes]
            : [],
          partialDraftSaved: effectiveInlineChainRun?.partialDraftSaved,
          draftText: effectiveInlineChainRun?.draftText ?? '',
          streamText: effectiveInlineChainRun?.streamText ?? '',
        },
        terminalUnresumable: false,
      }));
  const suppressTailDuplicate = isDuplicateChainTailError({
    error,
    isBrokenCheckpointError,
    chainRun: effectiveInlineChainRun,
    resumeErrorMessage,
  });

  const items: AttentionSlotItem[] = [];

  if (hasSessionTailError && !suppressTailDuplicate) {
    items.push({
      id: 'session-tail-error',
      node: (
        <AlertBanner
          intent={error ? 'error' : 'warning'}
          politeness="polite"
          role="status"
          className={`agent-message-error${!error ? ' agent-message-error--warning' : ''}`}
          extraActions={
            <>
              {isBrokenCheckpointError ? (
                <BrokenCheckpointResetAction
                  sessionId={sessionId ?? retryScope.sessionId ?? undefined}
                  testId="agent-attention-reset-checkpoint-btn"
                  onSuccess={onClearAgentError}
                />
              ) : retryScope.sessionId && retryScope.projectPath ? (
                <>
                  {canContinueTail ? (
                    <Button
                      appearance="primary"
                      size="small"
                      className="agent-message-error-continue"
                      aria-label={t('agent.turnResume.continueFromCheckpoint')}
                      icon={<AgentFluentIcon name="play_arrow" />}
                      disabled={generating || retryScope.disabled}
                      onClick={onResumeContinue}
                    >
                      {t('agent.turnResume.continueFromCheckpoint')}
                    </Button>
                  ) : null}
                  {!error && retryMessage ? (
                    <Button
                      appearance={canContinueTail ? 'secondary' : 'primary'}
                      size="small"
                      className="agent-message-error-rerun"
                      disabled={generating || retryScope.disabled}
                      onClick={onResumeRerun}
                    >
                      {t('agent.turnResume.rerunTurn')}
                    </Button>
                  ) : null}
                  {error && retryMessage ? (
                    <Button
                      appearance={canContinueTail ? 'secondary' : 'primary'}
                      size="small"
                      className="agent-message-error-retry"
                      disabled={generating || retryScope.disabled}
                      onClick={onRetryMessage}
                    >
                      {t('agent.retry')}
                    </Button>
                  ) : null}
                </>
              ) : null}
              {!isBrokenCheckpointError && errorSettingsAction ? (
                <Button
                  appearance="secondary"
                  size="small"
                  className="agent-message-error-settings"
                  data-testid="agent-message-error-open-settings"
                  icon={
                    <FluentIcon name={errorSettingsAction === 'network' ? 'globe' : 'settings'} />
                  }
                  onClick={() =>
                    useAppStore
                      .getState()
                      .openSettingsSection?.(
                        errorSettingsAction === 'network' ? 'research' : 'model',
                      )
                  }
                >
                  {t(
                    errorSettingsAction === 'network'
                      ? 'agent.runtimeIncident.actions.openNetworkSettings'
                      : 'agent.runtimeIncident.actions.openModelSettings',
                  )}
                </Button>
              ) : null}
              <Button
                appearance="subtle"
                size="small"
                className="agent-message-error-dismiss"
                onClick={onClearAgentError}
              >
                {t('agent.turnResume.dismissNotice')}
              </Button>
            </>
          }
        >
          <span className="agent-message-error-text">
            {error ? renderAgentErrorMessage(error, t) : t('agent.turnResume.interruptedNotice')}
          </span>
        </AlertBanner>
      ),
    });
  }

  if (enhancedStatus === 'error' && !dismissedReadError) {
    items.push({
      id: 'enhanced-read-error',
      node: (
        <EnhancedRuntimeErrorBanner
          onRetry={onRetryEnhanced}
          onDismiss={() => setDismissedReadError(true)}
          locale={resolvedLocale}
        />
      ),
    });
  }

  for (const entry of inlineEnhancedGoals) {
    const state = deriveEnhancedGoalState(entry.goal, entry.busy);
    const identity = getEnhancedGoalIdentity(entry.goal);
    items.push({
      id: `enhanced:${identity}`,
      node: (
        <EnhancedGoalStatusStrip
          entry={entry}
          locale={resolvedLocale}
          onDismiss={
            !state.isRunning ? () => dismissEnhancedGoalId(projectPath, identity) : undefined
          }
        />
      ),
    });
  }

  if (visibleIncidentCount > 0) {
    items.push({
      id: 'runtime-incidents',
      node: (
        <RuntimeIncidentCard
          maxVisible={expanded ? undefined : 1}
          excludeIncidentIds={excludedIncidentIds.size > 0 ? excludedIncidentIds : undefined}
          retryDisabled={generating || retryScope.disabled}
          onResumeChapterChain={onResumeChapterChain}
          onRetryManual={onRetryIncidentManual}
        />
      ),
    });
  }

  if (isDialoguePendingError && !hasLiveChatEnhancedGoal) {
    items.push({
      id: 'dialogue-pending',
      node: (
        <InlineNotice
          intent="info"
          compact
          role="status"
          className="enhanced-dialogue-pending-notice"
          data-testid="enhanced-dialogue-pending-notice"
          action={{
            label: t('enhancedRuntime.actions.retryRead'),
            onClick: onRetryEnhanced,
          }}
          onDismiss={onClearAgentError}
          dismissLabel={t('agent.turnResume.dismissNotice')}
        >
          <span className="enhanced-dialogue-pending-notice__text">
            {t('enhancedRuntime.backendErrors.dialogueGoalPending')}
          </span>
        </InlineNotice>
      ),
    });
  }

  if (showNativeResponseUnavailable && !dismissedUnavailable) {
    items.push({
      id: 'native-unavailable',
      node: (
        <AlertBanner
          intent="warning"
          politeness="polite"
          role="status"
          className="agent-message-error agent-message-error--warning"
          onDismiss={() => setDismissedUnavailable(true)}
          extraActions={
            retryMessage && retryScope.sessionId && retryScope.projectPath ? (
              <Button
                appearance="secondary"
                size="small"
                className="agent-message-error-retry"
                disabled={generating || retryScope.disabled}
                onClick={onRetryMessage}
              >
                {t('agent.retry')}
              </Button>
            ) : undefined
          }
        >
          <span className="agent-message-error-text">{t('agent.nativeResponseUnavailable')}</span>
        </AlertBanner>
      ),
    });
  }

  if (items.length === 0 && !showTurnStoppedLine) return null;

  const primaryItem = items[0] ?? null;
  const overflowItems = items.slice(1);
  const extraIncidentCount = visibleIncidentCount > 1 ? visibleIncidentCount - 1 : 0;
  const overflowCount = overflowItems.length + extraIncidentCount;

  return (
    <div className="agent-attention-rail" data-testid="agent-attention-rail">
      {primaryItem && <div className="agent-attention-rail__primary">{primaryItem.node}</div>}
      {overflowCount > 0 && (
        <div className="agent-attention-rail__overflow">
          <Button
            appearance="subtle"
            size="small"
            className="agent-attention-rail__overflow-btn"
            data-testid="agent-attention-rail-overflow"
            aria-expanded={expanded}
            icon={<FluentIcon name={expanded ? 'chevronUp' : 'chevronDown'} />}
            onClick={() => setExpanded((prev) => !prev)}
          >
            {expanded
              ? t('agent.attentionRail.collapseItems')
              : t('agent.attentionRail.moreItems', { count: overflowCount })}
          </Button>
          {overflowItems.length > 0 && (
            <SpringCollapse open={expanded}>
              <div className="agent-attention-rail__overflow-list">
                {overflowItems.map((item) => (
                  <div key={item.id}>{item.node}</div>
                ))}
              </div>
            </SpringCollapse>
          )}
        </div>
      )}
      {showTurnStoppedLine && (
        <div className="agent-turn-stopped-line" role="note" data-testid="agent-turn-stopped-line">
          <FluentIcon name="info" className="agent-turn-stopped-line__icon" />
          <span className="agent-turn-stopped-line__label">
            {t('agent.turnResume.stoppedLabel')}
          </span>
        </div>
      )}
    </div>
  );
}
