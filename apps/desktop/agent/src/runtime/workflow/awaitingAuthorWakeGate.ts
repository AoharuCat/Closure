import type { LeaderMilestoneEventPayload } from '@closure/shared-contracts';
import { logger } from '../../logger';

export interface AwaitingAuthorWakeGateState {
  readonly runId: string;
  readonly firstEventKind: string;
  readonly firstDedupeKey: string;
  readonly armedAtMs: number;
  suppressedCount: number;
}

const AWAITING_AUTHOR_GATE_EVENT_KINDS = new Set<string>([
  'awaiting_author_focus',
  'contradiction_critical',
]);

const awaitingAuthorWakeGateBySession = new Map<string, Map<string, AwaitingAuthorWakeGateState>>();

export function isAwaitingAuthorGatedMilestone(
  milestone?: LeaderMilestoneEventPayload,
): milestone is LeaderMilestoneEventPayload {
  return Boolean(milestone && AWAITING_AUTHOR_GATE_EVENT_KINDS.has(milestone.eventKind));
}

export function getAwaitingAuthorWakeGate(
  sessionId: string,
  runId: string,
): AwaitingAuthorWakeGateState | undefined {
  return awaitingAuthorWakeGateBySession.get(sessionId)?.get(runId);
}

export function isAwaitingAuthorWakeGateArmed(sessionId: string, runId: string): boolean {
  return getAwaitingAuthorWakeGate(sessionId, runId) !== undefined;
}

export function armAwaitingAuthorWakeGate(
  sessionId: string,
  runId: string,
  info: { readonly eventKind: string; readonly dedupeKey: string },
): void {
  let byRun = awaitingAuthorWakeGateBySession.get(sessionId);
  if (!byRun) {
    byRun = new Map();
    awaitingAuthorWakeGateBySession.set(sessionId, byRun);
  }
  byRun.set(runId, {
    runId,
    firstEventKind: info.eventKind,
    firstDedupeKey: info.dedupeKey,
    armedAtMs: Date.now(),
    suppressedCount: 0,
  });
}

export function disarmAwaitingAuthorWakeGateIfMatching(
  sessionId: string,
  runId: string,
  dedupeKey: string,
): void {
  const byRun = awaitingAuthorWakeGateBySession.get(sessionId);
  const current = byRun?.get(runId);
  if (!byRun || !current || current.firstDedupeKey !== dedupeKey) return;
  byRun.delete(runId);
  if (byRun.size === 0) awaitingAuthorWakeGateBySession.delete(sessionId);
}

/**
 * Resets awaiting-author wake suppression gate(s) after an ordinary author message,
 * `deep_inquiry_decide` ruling, or terminal `run_completed` milestone.
 */
export function resetAwaitingAuthorWakeGate(input: {
  readonly sessionId?: string;
  readonly runId?: string;
  readonly reason?: string;
}): number {
  const sid = input.sessionId?.trim();
  const rid = input.runId?.trim();
  let cleared = 0;
  if (sid && rid) {
    const byRun = awaitingAuthorWakeGateBySession.get(sid);
    if (byRun?.delete(rid)) {
      cleared = 1;
      if (byRun.size === 0) awaitingAuthorWakeGateBySession.delete(sid);
    }
  } else if (sid) {
    const byRun = awaitingAuthorWakeGateBySession.get(sid);
    if (byRun) {
      cleared = byRun.size;
      awaitingAuthorWakeGateBySession.delete(sid);
    }
  } else if (rid) {
    for (const [keySid, byRun] of awaitingAuthorWakeGateBySession) {
      if (byRun.delete(rid)) {
        cleared += 1;
        if (byRun.size === 0) awaitingAuthorWakeGateBySession.delete(keySid);
      }
    }
  }
  if (cleared > 0) {
    logger.info(
      {
        ...(sid ? { sessionId: sid } : {}),
        ...(rid ? { runId: rid } : {}),
        cleared,
        reason: input.reason ?? 'manual',
        action: 'gate_reset',
      },
      'notifyLeaderEvent: bg dedupeKey already notified → no-op',
    );
  }
  return cleared;
}

export function __clearAwaitingAuthorWakeGatesForTest(): void {
  awaitingAuthorWakeGateBySession.clear();
}

export function __getAwaitingAuthorWakeGateForTest(
  sessionId: string,
  runId: string,
): AwaitingAuthorWakeGateState | undefined {
  return getAwaitingAuthorWakeGate(sessionId, runId);
}
