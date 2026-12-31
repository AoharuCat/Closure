import { DEFAULT_TRANSIENT_MAX_RETRIES } from '@closure/model-protocols';
import {
  classifyModelRetryReasonCode,
  type ModelRetryStatusEvent,
  type PiNativeTurnEvent,
} from '@closure/shared-contracts';
import type { EntryRecord, LiveState } from '@earendil-works/pi-durable';
import { notifyModelRetryEvent } from '@closure/shell-core/model/modelRetryContext';

export interface LiveCompactionProjectionOptions {
  readonly conversationId: string;
  readonly now: () => number;
  readonly onEvent: (event: PiNativeTurnEvent) => void;
  readonly readCompactedEntryCount: (summaryEntryId: string) => Promise<number>;
}

/**
 * Projects PiDurable `pi.compaction` lifecycle transitions onto existing
 * `compaction` (0 = started, >=1 = committed count, -1 = cleared/aborted)
 * and `model_retry` stream events so overflow auto-compaction never appears frozen.
 */
export function createLiveCompactionProjection(options: LiveCompactionProjectionOptions) {
  let activeCompactionTaskId: string | undefined;
  let lastCompactionRetryKey: string | undefined;

  return {
    async handleCommittedEntry(entry: EntryRecord): Promise<boolean> {
      if (entry.kind !== 'pi.compaction') return false;
      activeCompactionTaskId = undefined;
      lastCompactionRetryKey = undefined;
      let compactedCount = 1;
      try {
        const count = await options.readCompactedEntryCount(String(entry.id));
        if (Number.isInteger(count) && count > 0) compactedCount = count;
      } catch {
        // Fallback to 1 when provenance table is unavailable in synthetic fixtures.
      }
      options.onEvent({ kind: 'compaction', compactedCount });
      return true;
    },

    observeLiveState(live: LiveState | undefined): void {
      const activeCompaction =
        live?.compactions?.find((c) => c.blocking || c.trigger === 'overflow') ??
        live?.compactions?.[0];
      if (activeCompaction !== undefined) {
        const taskId = String(activeCompaction.taskId);
        if (activeCompactionTaskId !== taskId) {
          activeCompactionTaskId = taskId;
          lastCompactionRetryKey = undefined;
          options.onEvent({ kind: 'compaction', compactedCount: 0 });
        }
        const compactionRetry = activeCompaction.retry;
        if (compactionRetry && typeof compactionRetry.at === 'number') {
          const retryAttempt = Math.max(1, activeCompaction.attempt ?? 1);
          const retryKey = `${taskId}:${retryAttempt}:${compactionRetry.at}`;
          if (retryKey !== lastCompactionRetryKey) {
            lastCompactionRetryKey = retryKey;
            const retryEvent: ModelRetryStatusEvent = {
              attempt: retryAttempt,
              maxRetries: DEFAULT_TRANSIENT_MAX_RETRIES,
              delayMs: Math.max(0, compactionRetry.at - options.now()),
              nextRetryAt: compactionRetry.at,
              reasonCode: classifyModelRetryReasonCode(compactionRetry.error ?? ''),
            };
            options.onEvent({ kind: 'model_retry', retry: retryEvent });
            notifyModelRetryEvent(retryEvent);
          }
        }
      } else if (activeCompactionTaskId !== undefined) {
        activeCompactionTaskId = undefined;
        lastCompactionRetryKey = undefined;
        options.onEvent({ kind: 'compaction', compactedCount: -1 });
      }
    },

    stop(): void {
      if (activeCompactionTaskId === undefined) return;
      activeCompactionTaskId = undefined;
      lastCompactionRetryKey = undefined;
      try {
        options.onEvent({ kind: 'compaction', compactedCount: -1 });
      } catch {
        // Downstream observer may already be torn down on abort/error.
      }
    },
  };
}
