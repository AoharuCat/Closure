import type {
  DeepInquiryDetailResult,
  DeepInquiryRunSummary,
  DeepReadingSessionSummary,
  ModelRetryStatusEvent,
} from '@closure/shared-contracts';
import type { AgentSessionMeta } from '../../shared/api/agent';
import type { UnreadSessionReply } from '../../shared/store/agentBackgroundUnread';
import type { SessionBadgeState } from '../../shared/store/agentEvents';
import { isPrimaryListableSession, sameProjectPath } from '../../shared/store/projectRunBusy';
import { filterVisibleInterruptedItems } from '../../shared/store/agentSession/sendMessageHelpers';
import { isInterruptedBannerDismissedForProject } from '../../shared/store/agentSession/interruptedRecoveryActions';
import type { InterruptedWorkItem } from '../../shared/api/agent';
import {
  formatModelRetryCompactLabel,
  type RetryTranslator,
} from '../../shared/utils/modelRetryDisplay';
import { deriveCapsuleDeepInquiryRunningState } from '../deep-creative/v2/inquiryStatusFormat';

/** Finished background tasks stay listed this long (matches the footer copy). */
export const RECENT_DONE_MS = 10 * 60_000;
export type TaskGroup = 'waiting' | 'interrupted' | 'running' | 'unread' | 'done';
export type TaskTone = 'run' | 'warn' | 'ok' | 'err';
export type CapsuleTask = {
  key: string;
  group: TaskGroup;
  tone: TaskTone;
  kind: string;
  name: string;
  phase: string;
  errorHint?: string;
  meta?: string;
  autoResumedBadge?: string;
  open?: { label: string; disabled?: boolean; keepPopoverOpen?: boolean; run: () => void };
  resume?: { label: string; disabled?: boolean; run: () => void };
  stop?: () => void;
  stopLabel?: string;
  stopDisabled?: boolean;
};
export const TONE_BY_BG_STATUS: Record<string, TaskTone> = {
  running: 'run',
  completed: 'ok',
  failed: 'err',
  interrupted: 'warn',
  aborted: 'ok',
};

export interface CapsuleRetryTaskRow {
  key: string;
  group: 'waiting' | 'interrupted' | 'running' | 'unread' | 'done';
  tone: 'run' | 'warn' | 'ok' | 'err';
  kind: string;
  name: string;
  phase: string;
  open?: { label: string; disabled?: boolean; keepPopoverOpen?: boolean; run: () => void };
}

export interface CapsuleGroupCounts {
  waiting: number;
  interrupted: number;
  running: number;
  unread: number;
  done: number;
}

export interface BuildInquiryAndSessionTasksInput {
  diRuns: readonly DeepInquiryRunSummary[];
  diCurrentRunId: string | null;
  diCurrentDetail: DeepInquiryDetailResult | null;
  diReadingSessions: readonly DeepReadingSessionSummary[];
  sessions: readonly AgentSessionMeta[];
  sessionBadges: readonly SessionBadgeState[];
  sessionId: string | null;
  projectPath: string | undefined;
  running: boolean;
  modelRetryBySession: Record<string, ModelRetryStatusEvent> | undefined;
  unreadReplyBySession?: Record<string, UnreadSessionReply>;
  diRequestOpenWorkbench: (opts?: {
    mode?: 'inquiry' | 'read' | 'legacy';
    runId?: string;
    readingSessionId?: string;
  }) => void;
  switchAgentSession: (sessionId: string) => Promise<void>;
  t: RetryTranslator;
}

export interface BuildInquiryAndSessionTasksResult {
  rows: CapsuleRetryTaskRow[];
  hasPartialError: boolean;
  hasRetrying: boolean;
  hasUnreadError: boolean;
  activeRetry: ModelRetryStatusEvent | null;
}

export function buildInquiryAndSessionCapsuleTasks(
  input: BuildInquiryAndSessionTasksInput,
): BuildInquiryAndSessionTasksResult {
  const {
    diRuns,
    diCurrentRunId,
    diCurrentDetail,
    diReadingSessions,
    sessions,
    sessionBadges,
    sessionId,
    projectPath,
    running,
    modelRetryBySession,
    unreadReplyBySession,
    diRequestOpenWorkbench,
    switchAgentSession,
    t,
  } = input;

  const rows: CapsuleRetryTaskRow[] = [];
  let hasPartialError = false;
  let hasRetrying = false;
  let hasUnreadError = false;
  let activeRetry: ModelRetryStatusEvent | null = null;

  const recordRetry = (retry: ModelRetryStatusEvent | null) => {
    hasRetrying = true;
    if (!retry) return;
    if (!activeRetry || retry.attempt > activeRetry.attempt) {
      activeRetry = retry;
    }
  };

  for (const diRun of diRuns) {
    const openRun = () => diRequestOpenWorkbench({ mode: 'inquiry', runId: diRun.runId });
    if (diRun.status === 'awaiting-author') {
      rows.push({
        key: `di-wait:${diRun.runId}`,
        group: 'waiting',
        tone: 'warn',
        kind: t('workbench.tasks.kindDeepInquiry'),
        name: diRun.title,
        phase: t('deepCreative.v2.lampAwaitingAuthor', {
          count: Math.max(1, diRun.pendingAuthorDecisionCount),
        }),
        open: { label: t('workbench.tasks.answer'), run: openRun },
      });
    } else if (diRun.status === 'running' || diRun.status === 'pending') {
      const pres = deriveCapsuleDeepInquiryRunningState(diRun, diCurrentRunId, diCurrentDetail, t);
      if (pres.hasPartialError) hasPartialError = true;
      if (pres.hasRetrying) recordRetry(pres.retryingState);
      rows.push({
        key: `di-run:${diRun.runId}`,
        group: 'running',
        tone: pres.tone,
        kind: t('workbench.tasks.kindDeepInquiry'),
        name: diRun.title,
        phase: pres.phase,
        open: { label: t('workbench.tasks.view'), run: openRun },
      });
    }
  }

  for (const rdSession of diReadingSessions) {
    if (rdSession.status !== 'running') continue;
    rows.push({
      key: `di-read:${rdSession.sessionId}`,
      group: 'running',
      tone: 'run',
      kind: t('workbench.tasks.kindDeepRead'),
      name: rdSession.title,
      phase: t('agent.bgTaskRunning'),
      open: {
        label: t('workbench.tasks.view'),
        run: () => diRequestOpenWorkbench({ mode: 'read', readingSessionId: rdSession.sessionId }),
      },
    });
  }

  // Current conversation retrying (surface in top capsule so user sees retry status immediately)
  const currentRetry = sessionId && running ? modelRetryBySession?.[sessionId] : undefined;
  if (sessionId && currentRetry) {
    recordRetry(currentRetry);
    const currentMeta = sessions.find((sess) => sess.id === sessionId);
    rows.push({
      key: `session-retry:${sessionId}`,
      group: 'running',
      tone: 'warn',
      kind: t('workbench.tasks.kindCurrentSession'),
      name: currentMeta?.title || t('workbench.tasks.untitledSession'),
      phase: formatModelRetryCompactLabel(currentRetry, null, t),
    });
  }

  // Other conversations of this project that are running or waiting for an answer.
  const coveredSessionIds = new Set<string>();
  sessions.forEach((session, index) => {
    if (session.id === sessionId || !isPrimaryListableSession(session)) return;
    if (projectPath !== undefined && !sameProjectPath(session.projectPath, projectPath)) return;
    const badge = sessionBadges[index];
    if (badge !== 'running' && badge !== 'awaiting_answer') return;
    coveredSessionIds.add(session.id);
    const waiting = badge === 'awaiting_answer';
    const retry = !waiting ? modelRetryBySession?.[session.id] : undefined;
    if (retry) recordRetry(retry);
    rows.push({
      key: `session:${session.id}`,
      group: waiting ? 'waiting' : 'running',
      tone: waiting || retry ? 'warn' : 'run',
      kind: t('workbench.tasks.kindSession'),
      name: session.title || t('workbench.tasks.untitledSession'),
      phase: retry
        ? formatModelRetryCompactLabel(retry, null, t)
        : t(waiting ? 'workbench.tasks.sessionWaiting' : 'workbench.tasks.sessionRunning'),
      open: {
        label: t(waiting ? 'workbench.tasks.answer' : 'workbench.tasks.view'),
        run: () => {
          void switchAgentSession(session.id);
        },
      },
    });
  });

  // Unread terminal replies/errors from background primary sessions in the current project.
  const unreadEntries = Object.entries(unreadReplyBySession ?? {}).sort(
    ([, a], [, b]) => b.at - a.at,
  );
  for (const [sid, entry] of unreadEntries) {
    if (sid === sessionId || coveredSessionIds.has(sid)) continue;
    const meta = sessions.find((sess) => sess.id === sid);
    if (meta && !isPrimaryListableSession(meta)) continue;
    if (
      meta?.projectPath !== undefined &&
      projectPath !== undefined &&
      !sameProjectPath(meta.projectPath, projectPath)
    ) {
      continue;
    }
    const isError = entry.kind === 'error';
    if (isError) hasUnreadError = true;
    rows.push({
      key: `unread:${sid}`,
      group: 'unread',
      tone: isError ? 'err' : 'ok',
      kind: t('workbench.tasks.kindSession'),
      name:
        meta?.title?.trim() || entry.sessionTitle?.trim() || t('workbench.tasks.untitledSession'),
      phase: t(isError ? 'agent.capsuleUnreadError' : 'agent.capsuleUnreadReply'),
      open: {
        label: t('agent.bgSessionSwitchBack'),
        run: () => {
          void switchAgentSession(sid);
        },
      },
    });
  }

  return { rows, hasPartialError, hasRetrying, hasUnreadError, activeRetry };
}

export function formatCapsuleRunningLabel(
  runningCount: number,
  state: {
    hasPartialError: boolean;
    hasRetrying: boolean;
    activeRetry: ModelRetryStatusEvent | null;
  },
  t: RetryTranslator,
): string {
  if (state.hasPartialError) {
    return t('workbench.tasks.capsuleRunningWithAlert', { count: runningCount });
  }
  if (state.activeRetry) {
    return t('workbench.tasks.capsuleRunningRetrying', {
      count: runningCount,
      attempt: state.activeRetry.attempt,
      max: state.activeRetry.maxRetries,
    });
  }
  if (state.hasRetrying) {
    return t('workbench.tasks.capsuleRunningRetryingGeneric', { count: runningCount });
  }
  return t('workbench.tasks.capsuleRunning', { count: runningCount });
}

export function deriveCapsuleTriggerSummary(opts: {
  counts: CapsuleGroupCounts;
  retrySummary: {
    hasPartialError: boolean;
    hasRetrying: boolean;
    hasUnreadError: boolean;
    activeRetry: ModelRetryStatusEvent | null;
  };
  browserError: string | null;
  enhancedReadError: boolean;
  recentFailedCount?: number;
  minimized: boolean;
  t: RetryTranslator;
}): {
  total: number;
  label: string;
  ariaLabel: string;
  capsuleStatus: 'running' | 'warning' | 'error' | 'success';
  showWarningDot: boolean;
  hasAlertTone: boolean;
  warningDotCount: number;
} {
  const {
    counts,
    retrySummary,
    browserError,
    enhancedReadError,
    recentFailedCount = 0,
    minimized,
    t,
  } = opts;
  const active = counts.running + counts.waiting + counts.interrupted;
  const total =
    active ||
    counts.unread ||
    counts.done ||
    recentFailedCount ||
    (browserError || enhancedReadError ? 1 : 0);
  const label =
    counts.running > 0
      ? formatCapsuleRunningLabel(counts.running, retrySummary, t)
      : counts.waiting > 0
        ? t('workbench.tasks.capsuleWaiting', { count: counts.waiting })
        : counts.interrupted > 0
          ? t('workbench.tasks.capsuleInterrupted', { count: counts.interrupted })
          : counts.unread > 0
            ? t('agent.capsuleUnreadCount', { count: counts.unread })
            : counts.done > 0
              ? t('workbench.tasks.capsuleDone', { count: counts.done })
              : recentFailedCount > 0
                ? t('workbench.tasks.capsuleRecentFailures', { count: recentFailedCount })
                : enhancedReadError
                  ? t('enhancedRuntime.errors.read-failed')
                  : t('workbench.tasks.browserErrorCapsule');
  const hasRetryOrAlert = retrySummary.hasPartialError || retrySummary.hasRetrying;
  const baseAria = t('workbench.tasks.capsuleAria', {
    running: counts.running,
    waiting: counts.waiting + counts.interrupted,
    done: counts.done + counts.unread,
  });
  const ariaLabel = minimized
    ? t('workbench.tasks.restore', { count: total })
    : recentFailedCount > 0
      ? t('sourceUpdates.capsuleAriaWithRecentFailures', {
          base: baseAria,
          count: recentFailedCount,
        })
      : baseAria;
  const hasActiveAlert =
    counts.interrupted > 0 ||
    retrySummary.hasPartialError ||
    retrySummary.hasUnreadError ||
    Boolean(browserError);
  const capsuleStatus: 'running' | 'warning' | 'error' | 'success' =
    counts.running > 0
      ? 'running'
      : counts.waiting > 0 || counts.interrupted > 0 || hasRetryOrAlert || Boolean(browserError)
        ? 'warning'
        : retrySummary.hasUnreadError
          ? 'error'
          : 'success';
  const showWarningDot =
    counts.waiting > 0 ||
    counts.interrupted > 0 ||
    hasRetryOrAlert ||
    Boolean(browserError) ||
    retrySummary.hasUnreadError;
  const hasAlertTone = hasActiveAlert;
  const warningDotCount =
    counts.waiting +
    counts.interrupted +
    (browserError || hasRetryOrAlert || retrySummary.hasUnreadError ? 1 : 0);
  return { total, label, ariaLabel, capsuleStatus, showWarningDot, hasAlertTone, warningDotCount };
}

/** Filters interrupted items for WorkbenchTaskCapsule, honoring per-project dismissal. */
export function selectVisibleCapsuleInterruptedItems<
  T extends Pick<InterruptedWorkItem, 'id' | 'kind' | 'projectPath' | 'sessionId' | 'chapterId'>,
>(s: {
  projectPath?: string;
  interruptedBannerDismissed?: boolean;
  interruptedBannerDismissedByProject?: Record<string, boolean>;
  interruptedWorkItems?: readonly T[];
  runOutcomeBySession?: Record<string, string | undefined>;
  chainRuns?: Record<string, { status: string } | undefined>;
  novelChapters?: ReadonlyArray<{ id: string; status?: string }>;
}): T[] {
  if (!s.projectPath || isInterruptedBannerDismissedForProject(s, s.projectPath)) return [];
  return filterVisibleInterruptedItems(
    s.interruptedWorkItems ?? [],
    s.projectPath,
    s.runOutcomeBySession,
    s.chainRuns,
    s.novelChapters ?? [],
  );
}
