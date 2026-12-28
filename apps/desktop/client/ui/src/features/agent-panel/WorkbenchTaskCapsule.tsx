import { useCallback, useEffect, useId, useMemo, useRef, useState, type RefObject } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type {
  BrowserResearchControlRequest,
  BrowserResearchUiSession,
} from '@closure/shared-contracts/contracts/browser-research-ui';
import { useAppStore } from '../../shared/store/appStore';
import { useManagedTick } from '../../shared/hooks/useManagedTick';
import { useDeepInquiryStore } from '../../shared/store/deepInquiryStore';
import { useI18n } from '../../shared/i18n/useI18n';
import {
  Badge,
  Button,
  FluentIcon,
  Link,
  Popover,
  PopoverSurface,
  PopoverTrigger,
} from '../../shared/components/fluent';
import { AlertBanner, StatusIndicator } from '../../shared/components/feedback';
import { AnimatedMetric } from '../../shared/components/motion';
import { ShinyText } from '../../shared/components/react-bits/ShinyText';
import { stopSessionOptimistic } from '../../shared/store/agentSession/sendMessageHelpers';
import { deriveSessionBadge } from '../../shared/store/agentEvents';
import { resolveChainRunTotalSteps } from '../../shared/store/chainStreamBuffer';
import { nodeDisplayName } from '../writing/chainTimelineView';
import { normalizeProjectPathForCompare, sameProjectPath } from '../../shared/store/projectRunBusy';
import {
  buildInquiryAndSessionCapsuleTasks,
  deriveCapsuleTriggerSummary,
} from './workbenchTaskRetryHelper';
import {
  BG_TASK_RENDER_CAP,
  bgTaskEntriesForProject,
  bgTaskStatusPresentation,
  formatElapsed,
} from './BgTaskBar';
import {
  controlBrowserResearchSession,
  listBrowserResearchSessions,
  subscribeBrowserResearchUpdates,
} from './browserResearchClient';
import { deriveChildActivity } from './messageGrouping';
import { activeBrowserUrl, compactUrl } from './multimodalEvidence';
import { roleLabel } from './toolMeta';
import { formatInterruptedWorkDetail } from './interruptedWorkFormat';
import { renderAgentErrorMessage } from '../../shared/utils/agentErrorDisplay';
import { useEnhancedGenerationRuntime } from '../../shared/hooks/useEnhancedGenerationRuntime';
import {
  enhancedRuntimeRefKey,
  enhancedRuntimeScopeKey,
  useEnhancedGenerationRuntimeStore,
} from '../../shared/store/enhancedGenerationRuntimeStore';
import {
  OPEN_WORKBENCH_TASK_CAPSULE_EVENT,
  selectRecentFailedEnhancedGoals,
  useDismissedEnhancedGoalIds,
} from '../../shared/components/enhanced';
import {
  buildEnhancedCapsuleTasks,
  WorkbenchEnhancedFailuresSection,
} from './WorkbenchEnhancedFailuresSection';

/** Finished background tasks stay listed this long (matches the footer copy). */
const RECENT_DONE_MS = 10 * 60_000;
type TaskGroup = 'waiting' | 'interrupted' | 'running' | 'unread' | 'done';
type TaskTone = 'run' | 'warn' | 'ok' | 'err';
type CapsuleTask = {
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
const TONE_BY_BG_STATUS: Record<string, TaskTone> = {
  running: 'run',
  completed: 'ok',
  failed: 'err',
  interrupted: 'warn',
  aborted: 'ok',
};
export interface WorkbenchTaskCapsuleProps {
  locale: string;
  triggerRef?: RefObject<HTMLButtonElement | null>;
  onInspectChild: (childSessionId: string | null) => void;
  onOpenDeepCreative?: (activityId: string) => void;
  onShowAll: () => void;
}

/** Workbench v2 header capsule aggregating active, interrupted, and recent background tasks. */
export function WorkbenchTaskCapsule({
  locale,
  triggerRef,
  onInspectChild,
  onShowAll,
}: WorkbenchTaskCapsuleProps) {
  const { t } = useI18n(locale);
  const appS = useAppStore(
    useShallow((state) => ({
      bgTasks: state.bgTasksByChildSession,
      resumingBgTaskIds: state.resumingBgTaskIds,
      interruptedWorkItems: state.interruptedWorkItems,
      recoveringAll: state.recoveringInterruptedWork,
      recoveringItemIds: state.recoveringItemIds,
      projectPath: state.currentProject?.path,
      sessionId: state.agentSessionId,
      draftSession: state.draftSession,
      sessionSwitching: state.sessionSwitching,
      messages: state.agentMessages,
      running: state.activeSessionRunning,
      sessions: state.agentSessions,
      chainRuns: state.chainRunBySession,
      chainAnchors: state.chainRunAnchorByProject,
      modelRetryBySession: state.modelRetryBySession,
      switchAgentSession: state.switchAgentSession,
      resumeAgentBgTask: state.resumeAgentBgTask,
      recoverInterruptedWork: state.recoverInterruptedWork,
      agentRunStates: state.agentRunStates,
      pendingQuestionsBySession: state.pendingQuestionsBySession,
      unreadReplyBySession: state.unreadReplyBySession,
    })),
  );
  const diS = useDeepInquiryStore(
    useShallow((state) => ({
      diRuns: state.diRuns,
      diCurrentRunId: state.diCurrentRunId,
      diCurrentDetail: state.diCurrentDetail,
      diReadingSessions: state.diReadingSessions,
      diRequestOpenWorkbench: state.diRequestOpenWorkbench,
    })),
  );
  const s = { ...appS, ...diS };
  const sessionBadges = useMemo(
    () => s.sessions.map((session) => deriveSessionBadge(s, session.id)),
    [s.sessions, s.agentRunStates, s.pendingQuestionsBySession],
  );
  const enhancedCapsuleScope =
    !s.draftSession && !s.sessionSwitching && s.projectPath
      ? { kind: 'session' as const, projectPath: s.projectPath, sessionId: s.sessionId || '*' }
      : null;
  const enhancedRuntime = useEnhancedGenerationRuntime(enhancedCapsuleScope);
  const projectWideSnapshot = useEnhancedGenerationRuntimeStore((st) =>
    s.projectPath
      ? st.snapshots[
          enhancedRuntimeScopeKey({ kind: 'session', projectPath: s.projectPath, sessionId: '*' })
        ]
      : undefined,
  );
  const enhancedEntries = useEnhancedGenerationRuntimeStore((st) => st.entries);
  const enhancedControl = useEnhancedGenerationRuntimeStore((st) => st.control);
  const mergedEnhancedGoals = useMemo(() => {
    const byKey = new Map(
      enhancedRuntime.goals.map((item) => [enhancedRuntimeRefKey(item.goal.ref), item]),
    );
    if (projectWideSnapshot && !s.draftSession && !s.sessionSwitching) {
      for (const refKey of projectWideSnapshot.refs) {
        if (byKey.has(refKey)) continue;
        const entry = enhancedEntries[refKey];
        if (!entry) continue;
        byKey.set(refKey, {
          ...entry,
          onContinue: (additionalBudget) =>
            enhancedControl(entry.goal.ref, 'continue', additionalBudget),
          onCancel: () => enhancedControl(entry.goal.ref, 'cancel'),
        });
      }
    }
    return Array.from(byKey.values());
  }, [
    enhancedRuntime.goals,
    projectWideSnapshot,
    enhancedEntries,
    enhancedControl,
    s.draftSession,
    s.sessionSwitching,
  ]);
  const [open, setOpen] = useState(false);
  const popoverId = useId();
  const [minimized, setMinimized] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const dismissedEnhancedIds = useDismissedEnhancedGoalIds(s.projectPath);
  const [browserSessions, setBrowserSessions] = useState<BrowserResearchUiSession[]>([]);
  const [browserBusyKey, setBrowserBusyKey] = useState<string | null>(null);
  const [browserError, setBrowserError] = useState<string | null>(null);

  useEffect(() => {
    const handleOpenCapsule = () => {
      setMinimized(false);
      setOpen(true);
    };
    window.addEventListener(OPEN_WORKBENCH_TASK_CAPSULE_EVENT, handleOpenCapsule);
    return () => window.removeEventListener(OPEN_WORKBENCH_TASK_CAPSULE_EVENT, handleOpenCapsule);
  }, []);

  const browserProjectEpoch = useRef(0);
  const browserProjectKey =
    s.projectPath === undefined ? undefined : normalizeProjectPathForCompare(s.projectPath);
  useEffect(() => {
    browserProjectEpoch.current += 1;
    setBrowserSessions([]);
    setBrowserBusyKey(null);
    setBrowserError(null);
    return () => {
      browserProjectEpoch.current += 1;
    };
  }, [browserProjectKey]);

  const refreshBrowserSessions = useCallback(async () => {
    if (!s.projectPath) {
      setBrowserSessions([]);
      setBrowserError(null);
      return;
    }
    const epoch = browserProjectEpoch.current;
    const current = () =>
      epoch === browserProjectEpoch.current &&
      sameProjectPath(s.projectPath, useAppStore.getState().currentProject?.path);
    try {
      const res = await listBrowserResearchSessions(s.projectPath);
      if (!current() || res === null) return;
      setBrowserSessions(res.sessions.filter((entry) => entry.session.state !== 'closed'));
      setBrowserError(null);
    } catch (err) {
      if (!current()) return;
      setBrowserError(err instanceof Error ? err.message : String(err));
    }
  }, [s.projectPath]);

  useEffect(() => {
    void refreshBrowserSessions();
  }, [refreshBrowserSessions, s.messages.length, s.running, open]);

  useEffect(() => {
    return subscribeBrowserResearchUpdates((detail) => {
      if (!s.projectPath || !sameProjectPath(detail.projectPath, s.projectPath)) return;
      setBrowserError(null);
      setBrowserSessions((prev) => {
        const exists = prev.some((item) => item.session.sessionId === detail.sessionId);
        if (detail.result.session.state === 'closed') {
          return prev.filter((item) => item.session.sessionId !== detail.sessionId);
        }
        if (exists) {
          return prev.map((item) =>
            item.session.sessionId === detail.sessionId
              ? {
                  session: detail.result.session,
                  snapshot: detail.result.snapshot ?? item.snapshot,
                }
              : item,
          );
        }
        return [...prev, { session: detail.result.session, snapshot: detail.result.snapshot }];
      });
    });
  }, [s.projectPath]);

  const hasActiveBrowserSession = browserSessions.some((entry) => entry.session.state !== 'closed');
  useEffect(() => {
    if (!s.projectPath || (!open && !hasActiveBrowserSession)) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const stop = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    };
    const schedule = () => {
      stop();
      if (disposed || (typeof document !== 'undefined' && document.hidden)) return;
      timer = setTimeout(() => {
        void Promise.resolve(refreshBrowserSessions()).finally(() => {
          schedule();
        });
      }, 10_000);
    };
    const handleVisibility = () => {
      if (typeof document === 'undefined') return;
      if (document.hidden) stop();
      else {
        void refreshBrowserSessions();
        schedule();
      }
    };
    schedule();
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibility);
    }
    return () => {
      disposed = true;
      stop();
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibility);
      }
    };
  }, [s.projectPath, open, hasActiveBrowserSession, refreshBrowserSessions]);

  const runBrowserCommand = useCallback(
    async (sessionId: string, command: BrowserResearchControlRequest['command']) => {
      if (!s.projectPath) return;
      const epoch = browserProjectEpoch.current;
      const current = () =>
        epoch === browserProjectEpoch.current &&
        sameProjectPath(s.projectPath, useAppStore.getState().currentProject?.path);
      setBrowserBusyKey(`${sessionId}:${command}`);
      setBrowserError(null);
      try {
        const updated = await controlBrowserResearchSession({
          projectPath: s.projectPath,
          sessionId,
          command,
        });
        if (!current()) return;
        setBrowserSessions((prev) =>
          prev
            .map((item) =>
              item.session.sessionId === sessionId
                ? { session: updated.session, snapshot: updated.snapshot ?? item.snapshot }
                : item,
            )
            .filter((item) => item.session.state !== 'closed'),
        );
      } catch (err) {
        if (!current()) return;
        setBrowserError(err instanceof Error ? err.message : String(err));
      } finally {
        if (current()) setBrowserBusyKey(null);
      }
    },
    [s.projectPath],
  );

  const { tasks, overflow, retrySummary } = useMemo(() => {
    const list: CapsuleTask[] = [];
    const openChain = (sid: string, review: boolean) => () => {
      const store = useAppStore.getState();
      store.setActivePage('writing');
      store.setSelectedChainSessionId(sid);
      if (review) store.setWritingPhase('review');
    };
    const isActiveChain = (sid: string | null | undefined): sid is string =>
      sid != null && ['running', 'paused', 'interrupted'].includes(s.chainRuns[sid]?.status ?? '');
    const anchorSid =
      s.projectPath !== undefined
        ? s.chainAnchors[normalizeProjectPathForCompare(s.projectPath)]
        : undefined;
    const chainSid = isActiveChain(s.sessionId)
      ? s.sessionId
      : isActiveChain(anchorSid)
        ? anchorSid
        : undefined;
    const chain = chainSid !== undefined ? s.chainRuns[chainSid] : undefined;
    if (chainSid !== undefined && chain) {
      const paused = chain.status === 'paused';
      const isChainInterrupted = chain.status === 'interrupted';
      const node = chain.streamNodeId ?? chain.currentNodeId;
      list.push({
        key: `chain:${chainSid}`,
        group: isChainInterrupted ? 'interrupted' : paused ? 'waiting' : 'running',
        tone: isChainInterrupted || paused ? 'warn' : 'run',
        kind: t('workbench.tasks.kindChain'),
        name: node ? nodeDisplayName(node, t) : t('workbench.tasks.kindChain'),
        phase: isChainInterrupted
          ? t('agent.bgTaskInterrupted')
          : paused
            ? t('workbench.tasks.chainPaused')
            : t('agent.bgTaskRunning'),
        meta: t('workbench.tasks.chainStep', {
          current: chain.completedNodes.length,
          total: resolveChainRunTotalSteps(chain),
        }),
        open: {
          label: t(paused ? 'workbench.tasks.answer' : 'workbench.tasks.view'),
          run: openChain(chainSid, paused),
        },
      });
    }
    for (const role of deriveChildActivity(s.messages, s.running)?.roles ?? []) {
      list.push({
        key: `child:${role.source}:${role.role}`,
        group: 'running',
        tone: 'run',
        kind: t('workbench.tasks.kindChild'),
        name: roleLabel(role.role, t),
        phase: t('agent.bgTaskRunning'),
        open: { label: t('workbench.tasks.view'), run: () => onInspectChild(null) },
      });
    }
    const bgEntries = bgTaskEntriesForProject(s.bgTasks, s.projectPath).filter(
      (entry) =>
        entry.status === 'running' ||
        entry.status === 'interrupted' ||
        entry.status === 'failed' ||
        now - entry.updatedAt < RECENT_DONE_MS,
    );
    for (const entry of bgEntries.slice(0, BG_TASK_RENDER_CAP)) {
      const isRunning = entry.status === 'running';
      const canResumeBg = entry.status === 'interrupted' || entry.status === 'failed';
      const entryTaskId = entry.taskId;
      const recoveringIds = s.recoveringItemIds ?? [];
      const isResuming = Boolean(
        s.recoveringAll ||
          (entryTaskId &&
            ((s.resumingBgTaskIds ?? []).includes(entryTaskId) ||
              recoveringIds.includes(`bg:${entryTaskId}`) ||
              recoveringIds.includes(`bg-task:${entryTaskId}`) ||
              recoveringIds.includes(`bg_task:${entryTaskId}`))),
      );
      const ownChild = entry.parentSessionId === s.sessionId;
      const autoResumedByLeader = entry.resumedBy === 'leader' || (entry.autoResumeCount ?? 0) > 0;
      const localizedBgError = entry.error ? renderAgentErrorMessage(entry.error, t) : undefined;
      list.push({
        key: `bg:${entry.childSessionId}`,
        group: isRunning ? 'running' : canResumeBg ? 'interrupted' : 'done',
        tone: TONE_BY_BG_STATUS[entry.status] ?? 'ok',
        kind: t('workbench.tasks.kindChild'),
        name: roleLabel(entry.role, t),
        phase: entry.digest
          ? `${t(bgTaskStatusPresentation(entry.status).key)} · ${entry.digest}`
          : t(bgTaskStatusPresentation(entry.status).key),
        errorHint: localizedBgError,
        meta: formatElapsed((isRunning ? now : entry.updatedAt) - entry.startedAt, t),
        autoResumedBadge: autoResumedByLeader
          ? t('workbench.tasks.autoResumedByLeader')
          : undefined,
        open:
          entry.childSessionId === s.sessionId
            ? undefined
            : {
                label: t('workbench.tasks.view'),
                run: () => {
                  if (ownChild) onInspectChild(entry.childSessionId);
                  else void s.switchAgentSession(entry.childSessionId);
                },
              },
        resume:
          canResumeBg && entryTaskId
            ? {
                label: t(isResuming ? 'workbench.tasks.resuming' : 'workbench.tasks.resume'),
                disabled: isResuming,
                run: () => {
                  void s.resumeAgentBgTask({ taskId: entryTaskId, initiatedBy: 'author' });
                },
              }
            : undefined,
        stop: isRunning
          ? () =>
              stopSessionOptimistic(
                useAppStore.getState,
                useAppStore.setState,
                entry.childSessionId,
                entry.taskId ?? undefined,
              )
          : undefined,
      });
    }

    // Interrupted work items (dialogue-turn / chapter-chain / decon / craft-distill) not already covered by bgEntries or chainRuns
    for (const item of s.interruptedWorkItems ?? []) {
      const kindStr = item.kind as string;
      if (kindStr === 'bg-task' || kindStr === 'bg_task') continue;
      if (
        (kindStr === 'chapter-chain' || kindStr === 'chapter_chain') &&
        chainSid !== undefined &&
        item.sessionId === chainSid
      )
        continue;
      const itemBusy = Boolean(s.recoveringAll || (s.recoveringItemIds ?? []).includes(item.id));
      const isTurn = kindStr === 'dialogue-turn' || kindStr === 'session_turn';
      const isDeepInq = kindStr === 'deep-inquiry' || kindStr === 'deep_inquiry';
      const isDeepRd = kindStr === 'deep-read' || kindStr === 'deep_read';
      const itemKindLabel = isTurn
        ? item.sessionId && item.sessionId === s.sessionId
          ? t('agent.interruptedBanner.kindTurn')
          : t('workbench.tasks.kindSession')
        : kindStr === 'decon'
          ? t('workbench.tasks.kindDecon')
          : kindStr === 'craft-distill' || kindStr === 'craft_distill'
            ? t('workbench.tasks.kindCraft')
            : isDeepInq
              ? t('workbench.tasks.kindDeepInquiry')
              : isDeepRd
                ? t('workbench.tasks.kindDeepRead')
                : t('workbench.tasks.kindChain');
      const strippedDiId = item.id.replace(
        /^(?:deep-inquiry|deep_inquiry|deep-read|deep_read):/,
        '',
      );
      list.push({
        key: `interrupted:${item.id}`,
        group: 'interrupted',
        tone: 'warn',
        kind: itemKindLabel,
        name: item.title,
        phase: formatInterruptedWorkDetail(item, t) ?? t('agent.bgTaskInterrupted'),
        open: isDeepInq
          ? {
              label: t('workbench.tasks.view'),
              run: () =>
                s.diRequestOpenWorkbench({
                  mode: 'inquiry',
                  runId: strippedDiId !== item.id ? strippedDiId : undefined,
                }),
            }
          : isDeepRd
            ? {
                label: t('workbench.tasks.view'),
                run: () =>
                  s.diRequestOpenWorkbench({
                    mode: 'read',
                    readingSessionId: strippedDiId !== item.id ? strippedDiId : undefined,
                  }),
              }
            : item.sessionId && item.sessionId !== s.sessionId
              ? {
                  label: t('workbench.tasks.view'),
                  run: () => {
                    void s.switchAgentSession(item.sessionId!);
                  },
                }
              : undefined,
        resume:
          item.resumable !== false
            ? {
                label: t(itemBusy ? 'workbench.tasks.resuming' : 'workbench.tasks.resume'),
                disabled: itemBusy,
                run: () => {
                  void s.recoverInterruptedWork({ itemIds: [item.id], action: 'resume' });
                },
              }
            : undefined,
      });
    }

    // Stage 2 Deep Inquiry, /read sessions, and retrying/active chat sessions.
    const inquiryAndSession = buildInquiryAndSessionCapsuleTasks({
      diRuns: s.diRuns,
      diCurrentRunId: s.diCurrentRunId,
      diCurrentDetail: s.diCurrentDetail,
      diReadingSessions: s.diReadingSessions,
      sessions: s.sessions,
      sessionBadges,
      sessionId: s.sessionId,
      projectPath: s.projectPath,
      running: s.running,
      modelRetryBySession: s.modelRetryBySession,
      unreadReplyBySession: s.unreadReplyBySession,
      diRequestOpenWorkbench: s.diRequestOpenWorkbench,
      switchAgentSession: s.switchAgentSession,
      t,
    });
    list.push(...inquiryAndSession.rows);

    // Controlled research browser sessions owned by the current project.
    for (const entry of browserSessions) {
      const { session, snapshot } = entry;
      if (session.state === 'closed') continue;
      const busy = browserBusyKey?.startsWith(`${session.sessionId}:`) ?? false;
      const displayUrl = compactUrl(activeBrowserUrl(session, snapshot));
      const sessionName = displayUrl || session.backend.toUpperCase();
      const backendMeta = session.backend.toUpperCase();
      if (session.state === 'waiting_user') {
        list.push({
          key: `browser:${session.sessionId}`,
          group: 'waiting',
          tone: 'warn',
          kind: t('workbench.tasks.kindBrowser'),
          name: sessionName,
          meta: backendMeta,
          phase: session.handoffReason
            ? `${t('workbench.tasks.browserWaiting')} · ${session.handoffReason}`
            : t('workbench.tasks.browserWaiting'),
          resume: {
            label: t('workbench.tasks.browserTakeover'),
            disabled: busy,
            run: () => {
              void runBrowserCommand(session.sessionId, 'takeover');
            },
          },
          open: {
            label: t('workbench.tasks.browserResume'),
            disabled: busy,
            keepPopoverOpen: true,
            run: () => {
              void runBrowserCommand(session.sessionId, 'resume');
            },
          },
          stop: () => {
            void runBrowserCommand(session.sessionId, 'close');
          },
          stopLabel: t('workbench.tasks.browserClose'),
          stopDisabled: busy,
        });
      } else if (session.state === 'running') {
        list.push({
          key: `browser:${session.sessionId}`,
          group: 'running',
          tone: 'run',
          kind: t('workbench.tasks.kindBrowser'),
          name: sessionName,
          meta: backendMeta,
          phase: t('workbench.tasks.browserRunning'),
          open: {
            label: t('workbench.tasks.browserTakeover'),
            disabled: busy,
            keepPopoverOpen: true,
            run: () => {
              void runBrowserCommand(session.sessionId, 'takeover');
            },
          },
          stop: () => {
            void runBrowserCommand(session.sessionId, 'close');
          },
          stopLabel: t('workbench.tasks.browserClose'),
          stopDisabled: busy,
        });
      } else {
        const isFailed = session.state === 'failed';
        list.push({
          key: `browser:${session.sessionId}`,
          group: 'interrupted',
          tone: isFailed ? 'err' : 'warn',
          kind: t('workbench.tasks.kindBrowser'),
          name: sessionName,
          meta: backendMeta,
          phase: isFailed ? t('workbench.tasks.browserFailed') : t('workbench.tasks.browserPaused'),
          resume: {
            label: t(
              isFailed ? 'workbench.tasks.browserTakeover' : 'workbench.tasks.browserResume',
            ),
            disabled: busy,
            run: () => {
              void runBrowserCommand(session.sessionId, isFailed ? 'takeover' : 'resume');
            },
          },
          open: !isFailed
            ? {
                label: t('workbench.tasks.browserTakeover'),
                disabled: busy,
                keepPopoverOpen: true,
                run: () => {
                  void runBrowserCommand(session.sessionId, 'takeover');
                },
              }
            : undefined,
          stop: () => {
            void runBrowserCommand(session.sessionId, 'close');
          },
          stopLabel: t('workbench.tasks.browserClose'),
          stopDisabled: busy,
        });
      }
    }

    for (const enhancedRow of buildEnhancedCapsuleTasks(
      mergedEnhancedGoals,
      dismissedEnhancedIds,
      t,
    )) {
      list.push(enhancedRow);
    }
    return {
      tasks: list,
      overflow: Math.max(0, bgEntries.length - BG_TASK_RENDER_CAP),
      retrySummary: {
        hasPartialError: inquiryAndSession.hasPartialError,
        hasRetrying: inquiryAndSession.hasRetrying,
        hasUnreadError: inquiryAndSession.hasUnreadError,
        activeRetry: inquiryAndSession.activeRetry,
      },
    };
  }, [
    s,
    sessionBadges,
    browserSessions,
    browserBusyKey,
    runBrowserCommand,
    mergedEnhancedGoals,
    dismissedEnhancedIds,
    now,
    t,
    onInspectChild,
  ]);

  const recentFailedEnhancedGoals = useMemo(
    () => selectRecentFailedEnhancedGoals(mergedEnhancedGoals, dismissedEnhancedIds),
    [mergedEnhancedGoals, dismissedEnhancedIds],
  );

  const counts = { waiting: 0, interrupted: 0, running: 0, unread: 0, done: 0 };
  for (const task of tasks) counts[task.group] += 1;
  const enhancedReadError = enhancedRuntime.status === 'error';
  const visible =
    tasks.length > 0 ||
    recentFailedEnhancedGoals.length > 0 ||
    Boolean(browserError) ||
    enhancedReadError;

  // Elapsed times and the recent-finish window are minute-grained; refresh while anything is listed.
  useManagedTick(30_000, visible, () => setNow(Date.now()));

  if (!visible) return null;

  const { total, label, ariaLabel, capsuleStatus, showWarningDot, hasAlertTone, warningDotCount } =
    deriveCapsuleTriggerSummary({
      counts,
      retrySummary,
      browserError,
      enhancedReadError,
      recentFailedCount: recentFailedEnhancedGoals.length,
      minimized,
      t,
    });

  const groups: { group: TaskGroup; title: string }[] = [
    { group: 'waiting', title: t('workbench.tasks.groupWaiting') },
    { group: 'interrupted', title: t('workbench.tasks.groupInterrupted') },
    { group: 'running', title: t('workbench.tasks.groupRunning') },
    { group: 'unread', title: t('agent.capsuleGroupUnread') },
    { group: 'done', title: t('workbench.tasks.groupDone') },
  ];

  return (
    <Popover
      open={open}
      positioning="below-end"
      onOpenChange={(_, data) => {
        if (data.open && minimized) {
          setMinimized(false);
          return;
        }
        setOpen(data.open);
      }}
    >
      <PopoverTrigger disableButtonEnhancement>
        <Button
          ref={triggerRef}
          shape="circular"
          size="small"
          className={`wb-task-capsule${minimized ? ' is-minimized' : ''}${hasAlertTone ? ' has-interrupted' : ''}`}
          aria-expanded={open}
          aria-controls={open ? popoverId : undefined}
          aria-label={ariaLabel}
          title={recentFailedEnhancedGoals.length > 0 ? ariaLabel : t('workbench.tasks.title')}
        >
          <StatusIndicator
            status={capsuleStatus}
            static={counts.running === 0}
            className="wb-task-capsule-indicator"
          />
          <ShinyText
            className="wb-task-capsule-label"
            text={label}
            disabled={counts.running === 0}
          />
          {showWarningDot && (
            <StatusIndicator
              status="warning"
              static
              className="wb-task-capsule-wait"
              title={t('workbench.tasks.waitingDot', { count: warningDotCount })}
            />
          )}
          <FluentIcon
            name="chevronDown"
            className={`wb-task-capsule-chevron${open ? ' is-open' : ''}`}
            aria-hidden
          />
          <AnimatedMetric
            value={total}
            locales="en-US"
            format={{ useGrouping: false, maximumFractionDigits: 0 }}
            className="wb-task-capsule-count"
            aria-hidden="true"
          />
        </Button>
      </PopoverTrigger>
      <PopoverSurface
        id={popoverId}
        className="wb-task-pop closure-glass"
        aria-label={t('workbench.tasks.title')}
      >
        <div className="wb-task-pop-head">
          <span className="wb-task-pop-title">{t('workbench.tasks.title')}</span>
          {counts.running > 0 && (
            <Badge appearance="tint" size="small" shape="rounded">
              {t('workbench.tasks.runningBadge', { count: counts.running })}
            </Badge>
          )}
          <span className="wb-task-pop-grow" />
          <Button
            appearance="subtle"
            size="small"
            title={t('workbench.tasks.minimizeTitle')}
            onClick={() => {
              setOpen(false);
              setMinimized(true);
            }}
          >
            {t('workbench.tasks.minimize')}
          </Button>
        </div>
        <div className="wb-task-pop-body">
          <WorkbenchEnhancedFailuresSection
            projectPath={s.projectPath}
            recentFailedGoals={recentFailedEnhancedGoals}
            enhancedReadError={enhancedReadError}
            defaultOpen={tasks.length === 0}
            onRetryEnhancedRead={() => {
              void enhancedRuntime.refresh();
            }}
            t={t}
          />
          {browserError && (
            <AlertBanner
              intent="error"
              compact
              className="wb-task-browser-error"
              data-testid="wb-task-browser-error"
            >
              {t('workbench.tasks.browserControlFailed', { message: browserError })}
            </AlertBanner>
          )}
          {groups.map(({ group, title }) => {
            const rows = tasks.filter((task) => task.group === group);
            if (rows.length === 0) return null;
            return (
              <section key={group} className="wb-task-group" aria-label={title}>
                <h3 className="wb-task-group-title">{title}</h3>
                {rows.map((task) => (
                  <div
                    key={task.key}
                    className={`wb-task-row${group === 'done' ? ' is-done' : ''}${group === 'interrupted' ? ' is-interrupted' : ''}`}
                  >
                    <StatusIndicator
                      status={
                        task.tone === 'run'
                          ? 'running'
                          : task.tone === 'err'
                            ? 'error'
                            : task.tone === 'warn'
                              ? 'warning'
                              : 'success'
                      }
                      static
                      className={`wb-task-dot wb-task-dot--${task.tone}`}
                    />
                    <span className="wb-task-name">
                      <em>{task.kind}</em>
                      <span className="wb-task-name-text" title={task.name}>
                        {task.name}
                      </span>
                      {task.autoResumedBadge && (
                        <span
                          className="wb-task-auto-resumed-badge"
                          data-testid="wb-task-auto-resumed-badge"
                        >
                          {task.autoResumedBadge}
                        </span>
                      )}
                    </span>
                    <span className="wb-task-meta">{task.meta}</span>
                    <span className="wb-task-phase">{task.phase}</span>
                    {task.errorHint && (
                      <span
                        className="wb-task-phase"
                        data-testid="wb-task-error-hint"
                        title={task.errorHint}
                      >
                        {task.errorHint}
                      </span>
                    )}
                    <span className="wb-task-actions">
                      {task.resume && (
                        <Button
                          appearance="primary"
                          size="small"
                          disabled={task.resume.disabled}
                          onClick={task.resume.run}
                        >
                          {task.resume.label}
                        </Button>
                      )}
                      {task.open && (
                        <Button
                          appearance="subtle"
                          size="small"
                          disabled={task.open.disabled}
                          onClick={() => {
                            if (!task.open?.keepPopoverOpen) setOpen(false);
                            task.open?.run();
                          }}
                        >
                          {task.open.label}
                        </Button>
                      )}
                      {task.stop && (
                        <Button
                          appearance="subtle"
                          size="small"
                          disabled={task.stopDisabled}
                          onClick={task.stop}
                        >
                          {task.stopLabel ?? t('workbench.tasks.stop')}
                        </Button>
                      )}
                    </span>
                  </div>
                ))}
              </section>
            );
          })}
        </div>
        <div className="wb-task-pop-foot">
          <span>
            {overflow > 0
              ? t('agent.bgTaskOverflow', { count: overflow })
              : t('workbench.tasks.doneHint')}
          </span>
          <Link
            as="button"
            onClick={() => {
              setOpen(false);
              onShowAll();
            }}
          >
            {t('workbench.tasks.showAll')}
          </Link>
        </div>
      </PopoverSurface>
    </Popover>
  );
}
