import { foldPathForDenyOrKey } from '@closure/shared-contracts';
import { getSession } from '../../agent/session';
import { logger } from '../../logger';
import { getBgTaskRegistry } from '../bgTasks';
import type { SessionState } from '../../types';
import {
  __clearAwaitingAuthorWakeGatesForTest,
  __getAwaitingAuthorWakeGateForTest,
  armAwaitingAuthorWakeGate,
  disarmAwaitingAuthorWakeGateIfMatching,
  getAwaitingAuthorWakeGate,
  isAwaitingAuthorGatedMilestone,
  isAwaitingAuthorWakeGateArmed,
  resetAwaitingAuthorWakeGate,
  type AwaitingAuthorWakeGateState,
} from './awaitingAuthorWakeGate';
import type { BgCompletedEventInfo } from './types/sessionInputTypes';

export {
  __clearAwaitingAuthorWakeGatesForTest,
  __getAwaitingAuthorWakeGateForTest,
  isAwaitingAuthorGatedMilestone,
  isAwaitingAuthorWakeGateArmed,
  resetAwaitingAuthorWakeGate,
  type AwaitingAuthorWakeGateState,
};

export const MAX_PENDING_LEADER_WAKEUPS_PER_PROJECT = 20;
export const PENDING_LEADER_WAKEUP_TTL_MS = 30 * 60 * 1000;

export interface LeaderWakeupEventInput {
  kind: 'chain_completed_event' | 'bg_completed_event';
  userContent: string;
  dedupeKey: string;
  projectPath?: string;
  bgInfo?: BgCompletedEventInfo;
  milestone?: import('@closure/shared-contracts').LeaderMilestoneEventPayload;
  notifyMode?: 'wake' | 'digest_queue';
  logMeta?: Record<string, unknown>;
}

export type LeaderWakeupDispatchOutcome =
  'delivered' | 'deferred_project_busy' | 'skipped_without_lease';

export interface PendingLeaderWakeupEntry {
  readonly targetSessionId: string;
  readonly projectPath: string;
  readonly dedupeKey: string;
  readonly event: LeaderWakeupEventInput;
  readonly enqueuedAt: number;
  readonly dispatch: (
    targetSessionId: string,
    event: LeaderWakeupEventInput,
  ) => Promise<LeaderWakeupDispatchOutcome | boolean>;
}

const pendingLeaderWakeupsByProject = new Map<string, PendingLeaderWakeupEntry[]>();
const drainSeqByProject = new Map<string, number>();

function normalizeWakeupProjectKey(projectPath: string): string {
  const trimmed = projectPath.trim();
  return trimmed ? foldPathForDenyOrKey(trimmed) : '';
}

export function extractWakeupProjectPath(
  sessionId: string,
  event: LeaderWakeupEventInput,
): string | undefined {
  if (typeof event.projectPath === 'string' && event.projectPath.trim()) {
    return event.projectPath.trim();
  }
  const metaPath = event.logMeta?.projectPath;
  if (typeof metaPath === 'string' && metaPath.trim()) {
    return metaPath.trim();
  }
  const milestonePath = (event.milestone as { projectPath?: unknown } | undefined)?.projectPath;
  if (typeof milestonePath === 'string' && milestonePath.trim()) {
    return milestonePath.trim();
  }
  if (event.bgInfo?.taskId) {
    const rec = getBgTaskRegistry().get(event.bgInfo.taskId);
    if (rec?.projectPath?.trim()) return rec.projectPath.trim();
  }
  const live = getSession(sessionId);
  return live?.projectPath?.trim() || undefined;
}

export function enqueuePendingLeaderWakeup(entry: PendingLeaderWakeupEntry): boolean {
  const key = normalizeWakeupProjectKey(entry.projectPath);
  if (!key) return false;
  const queue = pendingLeaderWakeupsByProject.get(key) ?? [];
  if (queue.some((item) => item.dedupeKey === entry.dedupeKey)) {
    return false;
  }
  while (queue.length >= MAX_PENDING_LEADER_WAKEUPS_PER_PROJECT) {
    const dropped = queue.shift();
    logger.warn(
      {
        projectPath: entry.projectPath,
        droppedDedupeKey: dropped?.dedupeKey,
        cap: MAX_PENDING_LEADER_WAKEUPS_PER_PROJECT,
      },
      'pendingLeaderWakeupsByProject: queue cap reached → dropped oldest deferred wakeup',
    );
  }
  queue.push(entry);
  pendingLeaderWakeupsByProject.set(key, queue);
  return true;
}

function isPendingWakeupStaleOrCancelled(entry: PendingLeaderWakeupEntry, now: number): boolean {
  if (now - entry.enqueuedAt > PENDING_LEADER_WAKEUP_TTL_MS) {
    return true;
  }
  const bgTaskId = entry.event.bgInfo?.taskId;
  if (bgTaskId) {
    const rec = getBgTaskRegistry().get(bgTaskId);
    if (rec && rec.status === 'aborted') {
      return true;
    }
  }
  return false;
}

/**
 * Drains at most one pending leader wakeup for `projectPath` asynchronously via `setImmediate`.
 * Called by shell after releasing the project-level single-active run lease so deferred wakeups
 * that collided with `project_run_active` are replayed serially without storming concurrency.
 */
export function drainPendingLeaderWakeupsForProject(projectPath: string): void {
  const key = normalizeWakeupProjectKey(projectPath);
  if (!key) return;
  const queue = pendingLeaderWakeupsByProject.get(key);
  if (!queue || queue.length === 0) return;

  const now = Date.now();
  let next: PendingLeaderWakeupEntry | undefined;
  while (queue.length > 0) {
    const candidate = queue.shift()!;
    if (isPendingWakeupStaleOrCancelled(candidate, now)) {
      logger.info(
        {
          projectPath,
          targetSessionId: candidate.targetSessionId,
          dedupeKey: candidate.dedupeKey,
        },
        'drainPendingLeaderWakeupsForProject: skipped expired or cancelled deferred wakeup',
      );
      continue;
    }
    next = candidate;
    break;
  }

  if (queue.length === 0) {
    pendingLeaderWakeupsByProject.delete(key);
  }
  if (!next) return;

  const drainSeq = (drainSeqByProject.get(key) ?? 0) + 1;
  drainSeqByProject.set(key, drainSeq);

  const selected = next;
  setImmediate(() => {
    void selected
      .dispatch(selected.targetSessionId, selected.event)
      .then((rawOutcome) => {
        const outcome: LeaderWakeupDispatchOutcome =
          typeof rawOutcome === 'boolean'
            ? rawOutcome
              ? 'delivered'
              : 'skipped_without_lease'
            : rawOutcome;
        if (
          outcome === 'skipped_without_lease' &&
          drainSeqByProject.get(key) === drainSeq &&
          (pendingLeaderWakeupsByProject.get(key)?.length ?? 0) > 0
        ) {
          drainPendingLeaderWakeupsForProject(projectPath);
        }
      })
      .catch((err: unknown) => {
        logger.warn(
          {
            projectPath,
            targetSessionId: selected.targetSessionId,
            dedupeKey: selected.dedupeKey,
            err: err instanceof Error ? err.message : String(err),
          },
          'drainPendingLeaderWakeupsForProject: deferred wakeup dispatch failed',
        );
        if (
          drainSeqByProject.get(key) === drainSeq &&
          (pendingLeaderWakeupsByProject.get(key)?.length ?? 0) > 0
        ) {
          drainPendingLeaderWakeupsForProject(projectPath);
        }
      });
  });
}

export async function resolveWakeupTargetSession(input: {
  targetSessionId: string;
  event: LeaderWakeupEventInput;
  resolveOrLoadSessionForWakeup?: (
    targetSessionId: string,
    projectPath: string,
  ) => Promise<string | null>;
}): Promise<{ sessionId: string; session: SessionState | undefined; projectPath?: string }> {
  let effectiveSessionId = input.targetSessionId;
  let session = getSession(effectiveSessionId);
  const wakeupProjectPath =
    session?.projectPath || extractWakeupProjectPath(input.targetSessionId, input.event);
  if (!session && wakeupProjectPath && input.resolveOrLoadSessionForWakeup) {
    try {
      const resolvedId = await input.resolveOrLoadSessionForWakeup(
        input.targetSessionId,
        wakeupProjectPath,
      );
      if (resolvedId) {
        effectiveSessionId = resolvedId;
        session = getSession(resolvedId);
      }
    } catch (err) {
      logger.warn(
        {
          sessionId: input.targetSessionId,
          projectPath: wakeupProjectPath,
          err: err instanceof Error ? err.message : String(err),
        },
        'notifyLeaderEvent: resolveOrLoadSessionForWakeup failed → no-op',
      );
    }
  }
  return {
    sessionId: effectiveSessionId,
    session,
    projectPath: session?.projectPath || wakeupProjectPath,
  };
}

export interface DispatchLeaderWakeupDeps {
  readonly resolveOrLoadSessionForWakeup?: (
    targetSessionId: string,
    projectPath: string,
  ) => Promise<string | null>;
  readonly notifiedChainRunIds: Map<string, string>;
  readonly notifiedBgTaskIds: Set<string>;
  readonly isSessionRunning: (sessionId: string, session: SessionState) => boolean;
  readonly emitMilestone: (
    sessionId: string,
    milestone: NonNullable<LeaderWakeupEventInput['milestone']>,
  ) => void;
  readonly enqueueBgWake: (
    sessionId: string,
    bgInfo: BgCompletedEventInfo,
    userContent: string,
    milestone?: NonNullable<LeaderWakeupEventInput['milestone']>,
  ) => void;
  readonly scheduleBgWakeFlush: (sessionId: string) => void;
  readonly runLeaderEventTurnDetailed: (
    sessionId: string,
    event: LeaderWakeupEventInput,
  ) => Promise<{ delivered: boolean; leaderBusy: boolean; projectRunActive: boolean }>;
  readonly buildMilestoneDedupeKey: (
    milestone: NonNullable<LeaderWakeupEventInput['milestone']>,
  ) => string;
}

export async function dispatchLeaderWakeupEvent(
  targetSessionId: string,
  input: LeaderWakeupEventInput,
  deps: DispatchLeaderWakeupDeps,
): Promise<boolean> {
  const dispatchOnce = async (
    sid: string,
    ev: LeaderWakeupEventInput,
    deferredRetry = false,
  ): Promise<{ delivered: boolean; outcome: LeaderWakeupDispatchOutcome }> => {
    const {
      sessionId: effectiveSessionId,
      session,
      projectPath: resolvedProjectPath,
    } = await resolveWakeupTargetSession({
      targetSessionId: sid,
      event: ev,
      resolveOrLoadSessionForWakeup: deps.resolveOrLoadSessionForWakeup,
    });
    if (!session || session.sessionRole === 'child') {
      return { delivered: false, outcome: 'skipped_without_lease' };
    }
    const deferToProjectQueue = (dedupeKey: string): boolean => {
      if (!resolvedProjectPath) return false;
      enqueuePendingLeaderWakeup({
        targetSessionId: effectiveSessionId,
        projectPath: resolvedProjectPath,
        dedupeKey,
        event: { ...ev, projectPath: resolvedProjectPath },
        enqueuedAt: Date.now(),
        dispatch: async (nextSid, nextEv) => (await dispatchOnce(nextSid, nextEv, true)).outcome,
      });
      return true;
    };
    if (ev.kind === 'chain_completed_event') {
      if (deps.notifiedChainRunIds.get(effectiveSessionId) === ev.dedupeKey) {
        return { delivered: false, outcome: 'skipped_without_lease' };
      }
      if (deps.isSessionRunning(effectiveSessionId, session)) {
        return {
          delivered: false,
          outcome: deferToProjectQueue(ev.dedupeKey)
            ? 'deferred_project_busy'
            : 'skipped_without_lease',
        };
      }
      deps.notifiedChainRunIds.set(effectiveSessionId, ev.dedupeKey);
      const chainRes = await deps.runLeaderEventTurnDetailed(effectiveSessionId, ev);
      if (chainRes.delivered) return { delivered: true, outcome: 'delivered' };
      if (chainRes.projectRunActive && resolvedProjectPath) {
        if (deps.notifiedChainRunIds.get(effectiveSessionId) === ev.dedupeKey) {
          deps.notifiedChainRunIds.delete(effectiveSessionId);
        }
        deferToProjectQueue(ev.dedupeKey);
        return { delivered: false, outcome: 'deferred_project_busy' };
      }
      return { delivered: false, outcome: 'skipped_without_lease' };
    }
    const effectiveDedupeKey = ev.milestone
      ? ev.dedupeKey.trim() || deps.buildMilestoneDedupeKey(ev.milestone)
      : ev.dedupeKey;
    if (!deferredRetry) {
      if (deps.notifiedBgTaskIds.has(effectiveDedupeKey)) {
        return { delivered: false, outcome: 'skipped_without_lease' };
      }
      deps.notifiedBgTaskIds.add(effectiveDedupeKey);
      if (ev.milestone) {
        deps.emitMilestone(effectiveSessionId, ev.milestone);
      }
    }
    const effectiveNotifyMode =
      ev.notifyMode ??
      (ev.milestone?.eventKind === 'node_completed_digest' ? 'digest_queue' : 'wake');
    if (ev.milestone?.eventKind === 'run_completed') {
      resetAwaitingAuthorWakeGate({
        sessionId: effectiveSessionId,
        runId: ev.milestone.runId,
        reason: 'run_completed',
      });
    }
    if (effectiveNotifyMode === 'digest_queue') {
      return { delivered: true, outcome: 'skipped_without_lease' };
    }
    const gatedMilestone = isAwaitingAuthorGatedMilestone(ev.milestone) ? ev.milestone : undefined;
    let armedGateThisCall = false;
    if (gatedMilestone) {
      const existingGate = getAwaitingAuthorWakeGate(effectiveSessionId, gatedMilestone.runId);
      const isSelfRetry = deferredRetry && existingGate?.firstDedupeKey === effectiveDedupeKey;
      if (existingGate && !isSelfRetry) {
        existingGate.suppressedCount += 1;
        logger.info(
          {
            sessionId: effectiveSessionId,
            runId: gatedMilestone.runId,
            eventKind: gatedMilestone.eventKind,
            dedupeKey: effectiveDedupeKey,
            armedByDedupeKey: existingGate.firstDedupeKey,
            suppressedCount: existingGate.suppressedCount,
            action: 'suppressed_awaiting_user',
          },
          'notifyLeaderEvent: bg dedupeKey already notified → no-op',
        );
        return { delivered: true, outcome: 'skipped_without_lease' };
      }
      if (!existingGate) {
        armAwaitingAuthorWakeGate(effectiveSessionId, gatedMilestone.runId, {
          eventKind: gatedMilestone.eventKind,
          dedupeKey: effectiveDedupeKey,
        });
        armedGateThisCall = true;
      }
    }
    const rollbackGateIfArmed = (): void => {
      if (armedGateThisCall && gatedMilestone) {
        disarmAwaitingAuthorWakeGateIfMatching(
          effectiveSessionId,
          gatedMilestone.runId,
          effectiveDedupeKey,
        );
      }
    };
    const eventKindForLog = ev.milestone?.eventKind ?? ev.bgInfo?.role ?? ev.kind;
    if (deps.isSessionRunning(effectiveSessionId, session)) {
      if (ev.bgInfo) {
        deps.enqueueBgWake(effectiveSessionId, ev.bgInfo, ev.userContent, ev.milestone);
        return { delivered: true, outcome: 'deferred_project_busy' };
      }
      const deferred = deferToProjectQueue(effectiveDedupeKey);
      if (deferred) {
        logger.info(
          {
            sessionId: effectiveSessionId,
            ...(ev.milestone?.runId ? { runId: ev.milestone.runId } : {}),
            eventKind: eventKindForLog,
            dedupeKey: effectiveDedupeKey,
            action: 'queued',
          },
          'notifyLeaderEvent: leader running → bg event queued (flush at run terminal)',
        );
        return { delivered: false, outcome: 'deferred_project_busy' };
      }
      rollbackGateIfArmed();
      return { delivered: false, outcome: 'skipped_without_lease' };
    }
    logger.info(
      {
        sessionId: effectiveSessionId,
        ...(ev.milestone?.runId ? { runId: ev.milestone.runId } : {}),
        eventKind: eventKindForLog,
        dedupeKey: effectiveDedupeKey,
        action: 'wake',
      },
      'notifyLeaderEvent: appending bg_completed_event + triggering leader report turn (idle immediate)',
    );
    const result = await deps.runLeaderEventTurnDetailed(effectiveSessionId, ev);
    if (result.delivered) return { delivered: true, outcome: 'delivered' };
    if (result.projectRunActive && resolvedProjectPath) {
      deferToProjectQueue(effectiveDedupeKey);
      logger.info(
        {
          sessionId: effectiveSessionId,
          ...(ev.milestone?.runId ? { runId: ev.milestone.runId } : {}),
          eventKind: eventKindForLog,
          dedupeKey: effectiveDedupeKey,
          action: 'queued',
        },
        'notifyLeaderEvent: leader running → bg event queued (flush at run terminal)',
      );
      return { delivered: false, outcome: 'deferred_project_busy' };
    }
    if (result.leaderBusy && ev.bgInfo) {
      deps.enqueueBgWake(effectiveSessionId, ev.bgInfo, ev.userContent, ev.milestone);
      deps.scheduleBgWakeFlush(effectiveSessionId);
      return { delivered: false, outcome: 'deferred_project_busy' };
    }
    rollbackGateIfArmed();
    return { delivered: false, outcome: 'skipped_without_lease' };
  };
  return (await dispatchOnce(targetSessionId, input)).delivered;
}

export function __clearPendingLeaderWakeupsForTest(): void {
  pendingLeaderWakeupsByProject.clear();
  drainSeqByProject.clear();
  __clearAwaitingAuthorWakeGatesForTest();
}

export function __listPendingLeaderWakeupsForTest(
  projectPath: string,
): readonly PendingLeaderWakeupEntry[] {
  const key = normalizeWakeupProjectKey(projectPath);
  return key ? [...(pendingLeaderWakeupsByProject.get(key) ?? [])] : [];
}
