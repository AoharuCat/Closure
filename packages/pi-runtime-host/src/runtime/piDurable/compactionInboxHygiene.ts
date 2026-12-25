import type { Context } from '@earendil-works/chord/context';
import type { ConversationId, Harness, InboxItem, SubmissionId } from '@earendil-works/pi-durable';
import { InboxDoc } from '@earendil-works/pi-durable';
import { getLogger } from '@closure/shell-core/logger';
import type { BetterSqliteAdapter, BetterSqliteTransactionContext } from './sqliteAdapter';
import type { PiCompactionStaging, PiStalePlacementReason } from './compaction';
import {
  deleteCompactionStagingTx,
  parseCompactionSubmissionTaskId,
  safeParseJsonObject,
  type CompactionPlacementEvaluation,
  type CompactionRecord,
} from './compactionStagingStore';

interface SubmissionRecordJson {
  readonly type?: unknown;
  readonly requestId?: unknown;
}

export interface WithdrawnQueuedCompaction {
  readonly submissionId: SubmissionId;
  readonly producingTaskId?: string;
  readonly reason: PiStalePlacementReason;
  readonly head: string | null;
  readonly drift: string;
}

export interface StaleCompactionWithdrawRuntime {
  readonly harness: Harness;
  readonly adapter: BetterSqliteAdapter;
  readonly compaction: {
    evaluateQueuedPlacementTx(
      tx: BetterSqliteTransactionContext,
      input: {
        readonly conversationId: string;
        readonly numericConversationId: number;
        readonly producingTaskId: string | undefined;
        readonly placedFirstKept: string | undefined;
        readonly placedModel: unknown;
      },
    ): CompactionPlacementEvaluation<PiCompactionStaging>;
    discardStaging(conversationId: string, taskId: string): void;
  };
}

/**
 * Pre-submit inbox hygiene: fast-path inspects `InboxDoc` (zero DB reads when empty) and
 * withdraws ONLY queued `pi.compaction` write submissions that are provably unable to pass
 * `correlate()`, using the public `harness.abortSubmission` API. Never touches user inputs,
 * non-compaction writes, or still-valid queued compactions.
 */
export async function withdrawStaleQueuedCompactions(
  runtime: StaleCompactionWithdrawRuntime,
  conversationId: ConversationId,
  context: Context,
  nowMs: number,
): Promise<WithdrawnQueuedCompaction[]> {
  const inbox = await runtime.harness.snapshot(InboxDoc, conversationId, context);
  const compactionWrites = inbox?.items.filter(
    (item): item is Extract<InboxItem, { mode: 'write' }> =>
      item.mode === 'write' &&
      typeof item.entry === 'object' &&
      item.entry !== null &&
      (item.entry as CompactionRecord).kind === 'pi.compaction',
  );
  if (!compactionWrites || compactionWrites.length === 0) return [];

  const conversationIdStr = String(conversationId);
  const staleCandidates = await runtime.adapter.transactionSyncQueued((tx) => {
    const stale: WithdrawnQueuedCompaction[] = [];
    for (const item of compactionWrites) {
      const subRow = tx.getSync<{ status: string; record: string }>(
        'SELECT status, record FROM submissions WHERE id = ? AND conversation_id = ?',
        item.id,
        conversationId,
      );
      if (subRow === undefined || subRow.status !== 'queued') continue;
      const subRec = safeParseJsonObject<SubmissionRecordJson>(subRow.record);
      const producingTaskId =
        subRec?.type === 'write' ? parseCompactionSubmissionTaskId(subRec.requestId) : undefined;
      const entry = item.entry as CompactionRecord;
      const placedFirstKept =
        entry.head === undefined || entry.head === null ? undefined : String(entry.head);
      const verdict = runtime.compaction.evaluateQueuedPlacementTx(tx, {
        conversationId: conversationIdStr,
        numericConversationId: conversationId,
        producingTaskId,
        placedFirstKept,
        placedModel: entry.model,
      });
      if (!verdict.ok) {
        stale.push({
          submissionId: item.id,
          ...(verdict.producingTaskId === undefined
            ? {}
            : { producingTaskId: verdict.producingTaskId }),
          reason: verdict.reason,
          head: placedFirstKept ?? null,
          drift: verdict.drift,
        });
      }
    }
    return stale;
  });
  if (staleCandidates.length === 0) return [];

  const withdrawn: WithdrawnQueuedCompaction[] = [];
  for (const stale of staleCandidates) {
    const outcome = await runtime.harness.abortSubmission(
      stale.submissionId,
      context,
      conversationId,
    );
    if (outcome !== 'aborted') continue;
    withdrawn.push(stale);
    try {
      getLogger().warn(
        {
          component: 'pi-durable',
          conversationId: conversationIdStr,
          submissionId: stale.submissionId,
          producingTaskId: stale.producingTaskId,
          reason: stale.reason,
          head: stale.head,
          drift: stale.drift,
        },
        'withdrew stale queued compaction write before submission',
      );
    } catch {
      // Logging must never prevent stale staging cleanup.
    }
  }
  if (withdrawn.length > 0) {
    await runtime.adapter.transactionSyncQueued((tx) => {
      for (const stale of withdrawn) {
        tx.runSync(
          `INSERT INTO closure_pi_boundary (conversation_id, kind, action, reason, detail_json, decided_at_ms)
           VALUES (?, 'compaction-placement', 'hold', ?, ?, ?)`,
          conversationIdStr,
          `stale-queued-withdrawn (${stale.reason}): ${stale.drift}`,
          JSON.stringify({
            submissionId: stale.submissionId,
            producingTaskId: stale.producingTaskId,
            reason: stale.reason,
            head: stale.head,
            drift: stale.drift,
          }),
          nowMs,
        );
        if (stale.producingTaskId !== undefined) {
          deleteCompactionStagingTx(tx, conversationIdStr, stale.producingTaskId);
        }
      }
    });
    for (const stale of withdrawn) {
      if (stale.producingTaskId !== undefined) {
        runtime.compaction.discardStaging(conversationIdStr, stale.producingTaskId);
      }
    }
  }
  return withdrawn;
}
