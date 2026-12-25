import type { LeaderMilestoneEventPayload } from '@closure/shared-contracts';
import { getSession } from '../../agent/session';
import { logger } from '../../logger';
import { renderBgCompletedAggregateEventMessage } from './eventsAndGuards';
import {
  attachWakeEntryMilestones,
  getWakeEntryMilestones,
  isDeepInquiryWakeEntry,
  renderDeepInquiryMilestoneAggregateMessage,
} from './bgWakeMilestoneRender';
import type { BgCompletedEventInfo } from './types/sessionInputTypes';
import type { BgWakeEntry } from './types/runtimeOptionsAndLeaderTypes';

export {
  attachWakeEntryMilestones,
  getWakeEntryMilestones,
  isDeepInquiryWakeEntry,
  renderDeepInquiryMilestoneAggregateMessage,
};

export const BG_WAKE_QUEUE_CAP = 5;

export function coalesceDeepInquiryWakeEntries(queue: readonly BgWakeEntry[]): {
  readonly queue: BgWakeEntry[];
  readonly coalescedCount: number;
  readonly mergedRunIds: string[];
  readonly eventKinds: string[];
} {
  const diIndices = queue.flatMap((entry, idx) => (isDeepInquiryWakeEntry(entry) ? [idx] : []));
  if (diIndices.length < 2) {
    return { queue: [...queue], coalescedCount: 0, mergedRunIds: [], eventKinds: [] };
  }
  const diEntries = diIndices.map((idx) => queue[idx]!);
  const mergedInfos = diEntries.flatMap((e) => e.infos);
  const mergedMilestones = diEntries.flatMap((e) => getWakeEntryMilestones(e));
  const mergedEntry = attachWakeEntryMilestones(
    { infos: mergedInfos, userContent: renderDeepInquiryMilestoneAggregateMessage(diEntries) },
    mergedMilestones,
  );
  const diSet = new Set(diIndices);
  const firstDiIdx = diIndices[0]!;
  const nextQueue = queue.flatMap((entry, idx) =>
    idx === firstDiIdx ? [mergedEntry] : diSet.has(idx) ? [] : [entry],
  );
  return {
    queue: nextQueue,
    coalescedCount: diEntries.length,
    mergedRunIds: [
      ...new Set([
        ...mergedMilestones.map((m) => m.runId),
        ...mergedInfos.map((i) => i.taskId).filter(Boolean),
      ]),
    ],
    eventKinds: [
      ...new Set(
        mergedMilestones.length > 0 ? mergedMilestones.map((m) => m.eventKind) : ['deep-inquiry'],
      ),
    ],
  };
}

export function coalesceBgWakeOverflow(queue: BgWakeEntry[]): BgWakeEntry[] {
  const diCoalesced = coalesceDeepInquiryWakeEntries(queue);
  if (diCoalesced.coalescedCount >= 2 && diCoalesced.queue.length < BG_WAKE_QUEUE_CAP) {
    return diCoalesced.queue;
  }
  const working = diCoalesced.coalescedCount >= 2 ? diCoalesced.queue : queue;
  const mergeCount = working.length - 1;
  if (mergeCount < 2) return working;
  const headSlice = working.slice(0, mergeCount);
  const diEntries = headSlice.filter(isDeepInquiryWakeEntry);
  const regularEntries = headSlice.filter((e) => !isDeepInquiryWakeEntry(e));
  if (diEntries.length === 0) {
    const mergedInfos = headSlice.flatMap((e) => e.infos);
    const userContent =
      mergedInfos.length > 0
        ? renderBgCompletedAggregateEventMessage(mergedInfos)
        : headSlice.map((e) => e.userContent).join('\n\n');
    return [{ infos: mergedInfos, userContent }, ...working.slice(mergeCount)];
  }
  if (regularEntries.length === 0) {
    const mergedInfos = diEntries.flatMap((e) => e.infos);
    const mergedMilestones = diEntries.flatMap((e) => getWakeEntryMilestones(e));
    return [
      attachWakeEntryMilestones(
        { infos: mergedInfos, userContent: renderDeepInquiryMilestoneAggregateMessage(diEntries) },
        mergedMilestones,
      ),
      ...working.slice(mergeCount),
    ];
  }
  const regularEntry: BgWakeEntry =
    regularEntries.length === 1
      ? regularEntries[0]!
      : {
          infos: regularEntries.flatMap((e) => e.infos),
          userContent: regularEntries.some((e) => e.infos.length > 0)
            ? renderBgCompletedAggregateEventMessage(regularEntries.flatMap((e) => e.infos))
            : regularEntries.map((e) => e.userContent).join('\n\n'),
        };
  const diEntry: BgWakeEntry =
    diEntries.length === 1
      ? diEntries[0]!
      : attachWakeEntryMilestones(
          {
            infos: diEntries.flatMap((e) => e.infos),
            userContent: renderDeepInquiryMilestoneAggregateMessage(diEntries),
          },
          diEntries.flatMap((e) => getWakeEntryMilestones(e)),
        );
  const orderedHead = isDeepInquiryWakeEntry(headSlice[0]!)
    ? [diEntry, regularEntry]
    : [regularEntry, diEntry];
  return [...orderedHead, ...working.slice(mergeCount)];
}

export function enqueueBgWakeEntry(
  bgWakeQueues: Map<string, BgWakeEntry[]>,
  sessionId: string,
  info: BgCompletedEventInfo,
  userContent: string,
  milestone?: LeaderMilestoneEventPayload,
): void {
  let queue = bgWakeQueues.get(sessionId) ?? [];
  if (queue.length >= BG_WAKE_QUEUE_CAP) {
    const coalesced = coalesceBgWakeOverflow(queue);
    logger.warn(
      {
        sessionId,
        before: queue.length,
        after: coalesced.length,
        mergedInfos: coalesced[0]?.infos.length ?? 0,
        eventKind: milestone?.eventKind ?? info.role,
        dedupeKey: milestone?.dedupeKey ?? info.taskId,
        action: 'coalesced',
      },
      'bg wake queue overflow → coalesced oldest entries into one aggregate wake (CR 反哺 09-22 ①)',
    );
    queue = coalesced;
  }
  const entry = attachWakeEntryMilestones(
    { infos: [info], userContent },
    milestone ? [milestone] : [],
  );
  queue.push(entry);
  bgWakeQueues.set(sessionId, queue);
  logger.info(
    {
      sessionId,
      ...(milestone?.runId ? { runId: milestone.runId } : {}),
      eventKind: milestone?.eventKind ?? info.role,
      dedupeKey: milestone?.dedupeKey ?? info.taskId,
      queueLength: queue.length,
      action: 'queued',
    },
    'notifyLeaderEvent: leader running → bg event queued (flush at run terminal)',
  );
}

export async function drainBgWakeQueueEntries(deps: {
  readonly sessionId: string;
  readonly bgWakeQueues: Map<string, BgWakeEntry[]>;
  readonly isSessionRunning: (sessionId: string) => boolean;
  readonly runLeaderEventTurn: (
    sessionId: string,
    input: { kind: 'bg_completed_event'; userContent: string; logMeta?: Record<string, unknown> },
  ) => Promise<boolean>;
}): Promise<void> {
  const { sessionId, bgWakeQueues, isSessionRunning, runLeaderEventTurn } = deps;
  let failedAttempts = 0;
  for (;;) {
    let queue = bgWakeQueues.get(sessionId);
    if (!queue || queue.length === 0) {
      bgWakeQueues.delete(sessionId);
      return;
    }
    const session = getSession(sessionId);
    if (!session) {
      bgWakeQueues.delete(sessionId);
      logger.info(
        { sessionId, dropped: queue.length },
        'bg wake flush: session gone → drop pending queue',
      );
      return;
    }
    if (session.status === 'running' || isSessionRunning(sessionId)) return;
    const coalesced = coalesceDeepInquiryWakeEntries(queue);
    if (coalesced.coalescedCount >= 2) {
      queue = coalesced.queue;
      bgWakeQueues.set(sessionId, queue);
      logger.info(
        {
          sessionId,
          runIds: coalesced.mergedRunIds,
          eventKind: coalesced.eventKinds.join(','),
          dedupeKey: `coalesced:${coalesced.mergedRunIds.join(',')}`,
          coalescedCount: coalesced.coalescedCount,
          remainingQueueLength: queue.length,
          action: 'coalesced',
        },
        'bg wake queue overflow → coalesced oldest entries into one aggregate wake (CR 反哺 09-22 ①)',
      );
    }
    if (failedAttempts >= queue.length) {
      logger.warn(
        { sessionId, pending: queue.length },
        'bg wake flush: one full pass failed → stop (entries stay queued for next flush, CR-1 at-least-once)',
      );
      return;
    }
    const entry = queue[0]!;
    const milestones = getWakeEntryMilestones(entry);
    logger.info(
      {
        sessionId,
        taskIds: entry.infos.map((i) => i.taskId),
        eventKind: milestones[0]?.eventKind ?? entry.infos[0]?.role ?? 'bg_completed_event',
        dedupeKey: milestones[0]?.dedupeKey ?? entry.infos[0]?.taskId ?? 'unknown',
        action: 'wake',
      },
      'bg wake flush: triggering leader report turn for queued bg event',
    );
    const delivered = await runLeaderEventTurn(sessionId, {
      kind: 'bg_completed_event',
      userContent: entry.userContent,
      logMeta: { taskIds: entry.infos.map((i) => i.taskId), queued: true },
    });
    const fresh = bgWakeQueues.get(sessionId);
    if (delivered) {
      if (fresh) {
        const idx = fresh.indexOf(entry);
        if (idx >= 0) fresh.splice(idx, 1);
        if (fresh.length === 0) bgWakeQueues.delete(sessionId);
      }
      failedAttempts = 0;
    } else {
      if (fresh) {
        const idx = fresh.indexOf(entry);
        if (idx >= 0) {
          fresh.splice(idx, 1);
          fresh.push(entry);
        }
      }
      failedAttempts += 1;
    }
  }
}
