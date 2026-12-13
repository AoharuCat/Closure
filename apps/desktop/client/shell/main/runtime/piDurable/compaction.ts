import { createHash } from 'node:crypto';
import type { BetterSqliteAdapter, BetterSqliteTransactionContext } from './sqliteAdapter';
import { currentCommitSeq, entriesAtCommitSeq, type CommitSeqEntryRow } from './hostFacts';
import type { ClosurePiAuthority } from './authority';
import {
  clearCompactionStagingAttemptTx,
  deleteCompactionStagingTx,
  evaluateCompactionPlacementTx,
  findProducingTaskId,
  parseHydratedStagingRow,
  safeParseJsonObject,
  stripSummaryEnvelope,
  updateCompactionStagingAttemptTx,
  upsertCompactionStagingTx,
  type CompactionPlacementEvaluation,
  type CompactionRecord,
  type CompactionStagingRow,
} from './compactionStagingStore';

export { stripSummaryEnvelope };

/** Typed reason for a fail-closed stale compaction placement rejection. */
export type PiStalePlacementReason =
  | 'no-staging'
  | 'head-drift'
  | 'anchor-missing'
  | 'qualification-drift'
  | 'source-entries-missing'
  | 'attempt-unbound'
  | 'summary-mismatch'
  | 'summary-ambiguous'
  | 'origin-staging-missing'
  | 'origin-unidentified';

/** Fail-closed rejection thrown inside `beforeCommit` to roll back both entry and provenance. */
export class PiStalePlacementError extends Error {
  constructor(
    readonly conversationId: string,
    readonly detail: {
      readonly reason: PiStalePlacementReason;
      readonly summaryEntryId: string;
      readonly head: string | null;
      readonly stagedHeads: readonly string[];
      readonly drift?: string;
    },
  ) {
    super(
      `stale compaction placement (${detail.reason}): conversation ${conversationId} summary entry ${detail.summaryEntryId} head ${detail.head ?? '<none>'} matches no staged coverage (${detail.stagedHeads.join(', ') || 'no staging'})${detail.drift ? `: ${detail.drift}` : ''}`,
    );
    this.name = 'PiStalePlacementError';
  }
}

/** Stage-time authority snapshot verified field-by-field against current authority at placement. */
export interface PiPlacementQualification {
  readonly actor: string;
  readonly projectPath: string | null;
  readonly ownerScope?: import('@closure/shared-contracts').PiNativeOwnerScope;
  readonly inputRevision: number;
  readonly cancelGeneration: number;
  readonly basisEpoch: number;
}

/** Staged coverage snapshot recorded when `beforeCompact` observes a compaction selection. */
export interface PiCompactionStaging {
  readonly conversationId: string;
  readonly taskId: string;
  readonly reason: string;
  readonly sourceEntryIds: readonly string[];
  readonly firstKept: string;
  readonly sourceTail: string | undefined;
  readonly stagedAtMs: number;
  readonly qualification?: PiPlacementQualification;
  readonly attemptId?: string;
}

interface MutableStaging extends PiCompactionStaging {
  attemptId?: string;
}

/** Matched staging ref consumed only in `afterCommit` so ROLLBACK retains staging. */
export interface PiCompactionMatchRef {
  readonly conversationId: string;
  readonly staging: PiCompactionStaging;
}

export interface PiCompactionStageInput {
  readonly conversationId: string;
  readonly taskId: string;
  readonly reason: string;
  readonly entryIds: readonly string[];
  readonly firstKept: string;
  readonly now: number;
}

/**
 * Tracks compaction selection staging (in memory + SQLite `closure_pi_compaction_staging`) and
 * correlates `pi.compaction` entries with their exact producing task and physical attempt inside
 * the placement commit transaction.
 */
export class PiCompactionTracker {
  private readonly staging = new Map<string, MutableStaging[]>();
  private static readonly MAX_PER_CONVERSATION = 3;

  constructor(
    private readonly options: {
      readonly authority?: ClosurePiAuthority;
      readonly actor?: string;
      readonly projectPath?: string;
      readonly ownerScope?: import('@closure/shared-contracts').PiNativeOwnerScope;
      readonly adapter?: BetterSqliteAdapter;
    } = {},
  ) {}

  private buildStaging(input: PiCompactionStageInput): MutableStaging {
    let qualification: PiPlacementQualification | undefined;
    if (this.options.authority !== undefined && this.options.actor !== undefined) {
      const verdict = this.options.authority.adjudicateMirror(
        'conversation',
        input.conversationId,
        this.options.authority.checkForAdmission({
          actor: this.options.actor,
          ...(this.options.projectPath !== undefined
            ? { expectedProjectPath: this.options.projectPath }
            : {}),
          ...(this.options.ownerScope !== undefined
            ? { expectedOwnerScope: this.options.ownerScope }
            : {}),
        }),
      );
      if (verdict.ok) {
        qualification = {
          actor: verdict.binding.actor,
          projectPath: verdict.binding.projectPath,
          ownerScope: verdict.binding.ownerScope,
          inputRevision: verdict.binding.inputRevision,
          cancelGeneration: verdict.binding.cancelGeneration,
          basisEpoch: verdict.binding.basisEpoch,
        };
      }
    }
    return {
      conversationId: input.conversationId,
      taskId: input.taskId,
      reason: input.reason,
      sourceEntryIds: input.entryIds,
      firstKept: input.firstKept,
      sourceTail: input.entryIds.at(-1),
      stagedAtMs: input.now,
      ...(qualification !== undefined ? { qualification } : {}),
    };
  }

  private recordStagedInMemory(staged: MutableStaging): void {
    const list = this.staging.get(staged.conversationId) ?? [];
    const existingIndex = list.findIndex((item) => item.taskId === staged.taskId);
    if (existingIndex !== -1) list.splice(existingIndex, 1);
    list.unshift(staged);
    if (list.length > PiCompactionTracker.MAX_PER_CONVERSATION) {
      list.length = PiCompactionTracker.MAX_PER_CONVERSATION;
    }
    this.staging.set(staged.conversationId, list);
  }

  /** Hydrate retained staging rows from SQLite on runtime open (`staged_at_ms DESC, rowid DESC`). */
  hydrate(rows: readonly CompactionStagingRow[]): void {
    this.staging.clear();
    for (const row of rows) {
      const parsed = parseHydratedStagingRow(row);
      if (parsed === undefined) continue;
      const list = this.staging.get(parsed.conversationId) ?? [];
      if (list.length >= PiCompactionTracker.MAX_PER_CONVERSATION) continue;
      if (list.some((item) => item.taskId === parsed.taskId)) continue;
      list.push({ ...parsed });
      this.staging.set(parsed.conversationId, list);
    }
  }

  /** Synchronous in-memory staging (retains existing direct test and observer contract). */
  stage(input: PiCompactionStageInput): void {
    this.recordStagedInMemory(this.buildStaging(input));
  }

  /** Async staging used by `beforeCompact`: persists via FIFO queued tx before updating memory. */
  async stageQueued(input: PiCompactionStageInput): Promise<void> {
    const staged = this.buildStaging(input);
    if (this.options.adapter !== undefined) {
      await this.options.adapter.transactionSyncQueued((tx) =>
        upsertCompactionStagingTx(tx, staged, PiCompactionTracker.MAX_PER_CONVERSATION),
      );
    }
    this.recordStagedInMemory(staged);
  }

  /** Bind the physical compaction-summary attempt to its task-scoped in-memory staging. */
  noteSummaryAttempt(
    conversationId: string,
    taskId: string,
    firstKept: string,
    attemptId: string,
  ): void {
    const list = this.staging.get(conversationId);
    if (list === undefined) return;
    const target = list.find((s) => s.taskId === taskId && s.firstKept === firstKept);
    if (target === undefined) return;
    target.attemptId = attemptId;
  }

  /** Queued persistence variant of `noteSummaryAttempt` for async callers outside attempt admission tx. */
  async noteSummaryAttemptQueued(
    conversationId: string,
    taskId: string,
    firstKept: string,
    attemptId: string,
  ): Promise<void> {
    this.noteSummaryAttempt(conversationId, taskId, firstKept, attemptId);
    if (this.options.adapter !== undefined) {
      await this.options.adapter.transactionSyncQueued((tx) =>
        updateCompactionStagingAttemptTx(tx, conversationId, taskId, firstKept, attemptId),
      );
    }
  }

  /** Unbind an unsuccessful attempt so a stock retry can rebind the same task staging. */
  releaseAttempt(conversationId: string, attemptId: string): void {
    const list = this.staging.get(conversationId);
    if (list === undefined) return;
    for (const staging of list) {
      if (staging.attemptId === attemptId) staging.attemptId = undefined;
    }
  }

  /** Queued persistence variant of `releaseAttempt` for async callers outside settlement tx. */
  async releaseAttemptQueued(conversationId: string, attemptId: string): Promise<void> {
    this.releaseAttempt(conversationId, attemptId);
    if (this.options.adapter !== undefined) {
      await this.options.adapter.transactionSyncQueued((tx) =>
        clearCompactionStagingAttemptTx(tx, conversationId, attemptId),
      );
    }
  }

  /** Remove an already-withdrawn stale staging from in-memory tracking. */
  discardStaging(conversationId: string, taskId: string): void {
    const list = this.staging.get(conversationId);
    if (list === undefined) return;
    const index = list.findIndex((item) => item.taskId === taskId);
    if (index !== -1) list.splice(index, 1);
    if (list.length === 0) this.staging.delete(conversationId);
  }

  pending(conversationId: string): readonly PiCompactionStaging[] {
    return this.staging.get(conversationId) ?? [];
  }

  /** Rollback leaves in-memory staging intact; SQLite staging DELETE rolls back automatically. */
  noteRollback(): void {
    // Consumption is deferred to afterCommit so ROLLBACK preserves staging.
  }

  /** Splice matched stagings from memory after COMMIT succeeds. */
  consumeMatched(refs: readonly PiCompactionMatchRef[]): void {
    for (const ref of refs) {
      const list = this.staging.get(ref.conversationId);
      if (list === undefined) continue;
      const index = list.indexOf(ref.staging as MutableStaging);
      if (index !== -1) list.splice(index, 1);
    }
  }

  /** Read-only evaluation sharing the exact `correlate()` rules for queued inbox inspection. */
  evaluateQueuedPlacementTx(
    tx: BetterSqliteTransactionContext,
    input: {
      readonly conversationId: string;
      readonly numericConversationId: number;
      readonly producingTaskId: string | undefined;
      readonly placedFirstKept: string | undefined;
      readonly placedModel: unknown;
    },
  ): CompactionPlacementEvaluation<PiCompactionStaging> {
    return evaluateCompactionPlacementTx(tx, {
      ...input,
      candidates: this.staging.get(input.conversationId) ?? [],
      checkQualification: this.options.authority !== undefined && this.options.actor !== undefined,
    });
  }

  /**
   * Runs inside `beforeCommit` in the placement transaction. Validates origin, staging, head,
   * anchor/sources, qualification snapshot, bound attempt, and summary hash fail-closed; on match
   * writes `closure_pi_compaction` and deletes the consumed `closure_pi_compaction_staging` row
   * in the same transaction so COMMIT consumes and ROLLBACK preserves it.
   */
  correlate(tx: BetterSqliteTransactionContext, now: number): PiCompactionMatchRef[] {
    const seq = currentCommitSeq(tx);
    if (seq === undefined) return [];
    const placed = entriesAtCommitSeq(tx, seq);
    if (placed.length === 0) return [];
    const compactions = placed
      .map((row) => ({ row, record: safeParseJsonObject<CompactionRecord>(row.record) }))
      .filter(
        (item): item is { row: CommitSeqEntryRow; record: CompactionRecord } =>
          item.record !== undefined && item.record.kind === 'pi.compaction',
      );
    if (compactions.length === 0) return [];

    const matchedRefs: PiCompactionMatchRef[] = [];
    const checkQualification =
      this.options.authority !== undefined && this.options.actor !== undefined;
    for (const { row, record } of compactions) {
      const alreadyCorrelated = tx.getSync<{ summary_entry_id: string }>(
        'SELECT summary_entry_id FROM closure_pi_compaction WHERE summary_entry_id = ?',
        String(row.id),
      );
      if (alreadyCorrelated !== undefined) continue;
      const conversationId = String(row.conversation_id);
      const placedFirstKept =
        record.head === undefined || record.head === null ? undefined : String(record.head);
      const producingTaskId = findProducingTaskId(tx, row.conversation_id, String(row.id));
      const evaluation = evaluateCompactionPlacementTx(tx, {
        conversationId,
        numericConversationId: row.conversation_id,
        producingTaskId,
        placedFirstKept,
        placedModel: record.model,
        candidates: this.staging.get(conversationId) ?? [],
        checkQualification,
      });
      if (!evaluation.ok) {
        throw new PiStalePlacementError(conversationId, {
          reason: evaluation.reason,
          summaryEntryId: String(row.id),
          head: placedFirstKept ?? null,
          stagedHeads: evaluation.stagedHeads,
          drift: evaluation.drift,
        });
      }
      const { staging: selected, summaryText } = evaluation;
      tx.runSync(
        `INSERT OR REPLACE INTO closure_pi_compaction
         (summary_entry_id, conversation_id, first_kept, reason, source_entry_ids_json, source_head,
          summary_sha256, attempt_id, committed_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        String(row.id),
        conversationId,
        selected.firstKept,
        selected.reason,
        JSON.stringify(selected.sourceEntryIds),
        selected.sourceTail ?? null,
        createHash('sha256').update(summaryText).digest('hex'),
        selected.attemptId,
        now,
      );
      deleteCompactionStagingTx(tx, conversationId, selected.taskId);
      matchedRefs.push({ conversationId, staging: selected });
    }
    return matchedRefs;
  }
}
