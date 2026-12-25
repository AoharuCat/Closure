import { createHash } from 'node:crypto';
import type { PiNativeOwnerScope } from '@closure/shared-contracts';
import type { BetterSqliteTransactionContext } from './sqliteAdapter';
import type {
  PiCompactionStaging,
  PiPlacementQualification,
  PiStalePlacementReason,
} from './compaction';

/**
 * Upstream placement envelope (`@earendil-works/pi-durable/dist/harness/compaction.js`):
 * placed text = `SUMMARY_PREFIX + inner + SUMMARY_SUFFIX`.
 */
const SUMMARY_PREFIX =
  'The conversation history before this point was compacted into the following summary:\n\n<summary>\n';
const SUMMARY_SUFFIX = '\n</summary>';

export interface CompactionStagingRow {
  readonly conversation_id: string;
  readonly task_id: string;
  readonly reason: string;
  readonly source_entry_ids_json: string;
  readonly first_kept: string;
  readonly source_tail: string | null;
  readonly staged_at_ms: number;
  readonly qualification_json: string | null;
  readonly attempt_id: string | null;
}

export const SELECT_COMPACTION_STAGING_SQL = `SELECT conversation_id, task_id, reason, source_entry_ids_json, first_kept, source_tail, staged_at_ms, qualification_json, attempt_id
  FROM closure_pi_compaction_staging
  ORDER BY staged_at_ms DESC, rowid DESC`;

export interface CompactionRecord {
  readonly kind?: unknown;
  readonly conversationId?: unknown;
  readonly head?: unknown;
  readonly model?: unknown;
}

interface AuthorityQualificationRow {
  actor: string;
  project_path: string | null;
  input_revision: number;
  cancel_generation: number;
  basis_epoch: number;
  owner_scope_json: string | null;
}

interface SubmissionRecordJson {
  readonly requestId?: unknown;
  readonly entry?: unknown;
}

interface TaskRecordJson {
  readonly state?: {
    readonly outcome?: {
      readonly result?: {
        readonly entryId?: unknown;
      };
    };
  };
}

export type CompactionPlacementEvaluation<TStaging extends PiCompactionStaging> =
  | {
      readonly ok: true;
      readonly staging: TStaging & { readonly attemptId: string };
      readonly summaryText: string;
    }
  | {
      readonly ok: false;
      readonly reason: PiStalePlacementReason;
      readonly drift: string;
      readonly stagedHeads: readonly string[];
      readonly producingTaskId?: string;
    };

export function safeParseJsonObject<T>(text: string): T | undefined {
  try {
    const parsed = JSON.parse(text) as T;
    return parsed !== null && typeof parsed === 'object' ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export function parseCompactionSubmissionTaskId(requestId: unknown): string | undefined {
  if (typeof requestId !== 'string') return undefined;
  const match = /^compaction:(.+)$/.exec(requestId);
  return match?.[1];
}

export function readSummaryText(model: unknown): string {
  const first = Array.isArray(model) ? (model[0] as { content?: unknown } | undefined) : undefined;
  const content = first?.content;
  if (typeof content === 'string') return content;
  const part = Array.isArray(content) ? (content[0] as { text?: unknown } | undefined) : undefined;
  return typeof part?.text === 'string' ? part.text : '';
}

export function stripSummaryEnvelope(full: string): string | undefined {
  if (full.length < SUMMARY_PREFIX.length + SUMMARY_SUFFIX.length) return undefined;
  if (!full.startsWith(SUMMARY_PREFIX) || !full.endsWith(SUMMARY_SUFFIX)) return undefined;
  return full.slice(SUMMARY_PREFIX.length, full.length - SUMMARY_SUFFIX.length);
}

/**
 * Derive the producing `pi.compaction` task ID in the placement commit transaction via:
 * - Link S: conversation-owned write submission (`record.entry == entryId` & `requestId == compaction:<taskId>`)
 * - Link T: task-owned direct append (`tasks.kind = 'pi.compaction'` terminal `outcome.result.entryId == entryId`)
 */
export function findProducingTaskId(
  tx: BetterSqliteTransactionContext,
  conversationId: number,
  entryId: string,
): string | undefined {
  const submissionProducers: string[] = [];
  for (const sub of tx.allSync<{ id: number; record: string }>(
    'SELECT id, record FROM submissions WHERE conversation_id = ?',
    conversationId,
  )) {
    const rec = safeParseJsonObject<SubmissionRecordJson>(sub.record);
    if (rec === undefined || rec.entry === undefined || String(rec.entry) !== entryId) continue;
    const taskId = parseCompactionSubmissionTaskId(rec.requestId);
    if (taskId !== undefined) submissionProducers.push(taskId);
  }
  if (submissionProducers.length === 1) return submissionProducers[0];
  if (submissionProducers.length > 1) return undefined;
  const taskProducers: string[] = [];
  for (const task of tx.allSync<{ id: number; record: string }>(
    'SELECT id, record FROM tasks WHERE conversation_id = ? AND kind = ?',
    conversationId,
    'pi.compaction',
  )) {
    const rec = safeParseJsonObject<TaskRecordJson>(task.record);
    const outcomeEntry = rec?.state?.outcome?.result?.entryId;
    if (outcomeEntry !== undefined && String(outcomeEntry) === entryId) {
      taskProducers.push(String(task.id));
    }
  }
  return taskProducers.length === 1 ? taskProducers[0] : undefined;
}

export function upsertCompactionStagingTx(
  tx: BetterSqliteTransactionContext,
  staging: PiCompactionStaging,
  maxPerConversation: number,
): void {
  tx.runSync(
    `INSERT OR REPLACE INTO closure_pi_compaction_staging
     (conversation_id, task_id, reason, source_entry_ids_json, first_kept, source_tail,
      staged_at_ms, qualification_json, attempt_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    staging.conversationId,
    staging.taskId,
    staging.reason,
    JSON.stringify(staging.sourceEntryIds),
    staging.firstKept,
    staging.sourceTail ?? null,
    staging.stagedAtMs,
    staging.qualification === undefined ? null : JSON.stringify(staging.qualification),
    staging.attemptId ?? null,
  );
  const retained = tx.allSync<{ task_id: string }>(
    `SELECT task_id FROM closure_pi_compaction_staging
     WHERE conversation_id = ?
     ORDER BY staged_at_ms DESC, rowid DESC`,
    staging.conversationId,
  );
  for (const overflow of retained.slice(maxPerConversation)) {
    tx.runSync(
      'DELETE FROM closure_pi_compaction_staging WHERE conversation_id = ? AND task_id = ?',
      staging.conversationId,
      overflow.task_id,
    );
  }
}

export function updateCompactionStagingAttemptTx(
  tx: BetterSqliteTransactionContext,
  conversationId: string,
  taskId: string,
  firstKept: string,
  attemptId: string,
): void {
  tx.runSync(
    `UPDATE closure_pi_compaction_staging
     SET attempt_id = ?
     WHERE conversation_id = ? AND task_id = ? AND first_kept = ?`,
    attemptId,
    conversationId,
    taskId,
    firstKept,
  );
}

export function clearCompactionStagingAttemptTx(
  tx: BetterSqliteTransactionContext,
  conversationId: string,
  attemptId: string,
): void {
  tx.runSync(
    `UPDATE closure_pi_compaction_staging
     SET attempt_id = NULL
     WHERE conversation_id = ? AND attempt_id = ?`,
    conversationId,
    attemptId,
  );
}

export function deleteCompactionStagingTx(
  tx: BetterSqliteTransactionContext,
  conversationId: string,
  taskId: string,
): void {
  tx.runSync(
    'DELETE FROM closure_pi_compaction_staging WHERE conversation_id = ? AND task_id = ?',
    conversationId,
    taskId,
  );
}

export function parseHydratedStagingRow(
  row: CompactionStagingRow,
): PiCompactionStaging | undefined {
  let sourceEntryIds: unknown;
  try {
    sourceEntryIds = JSON.parse(row.source_entry_ids_json);
  } catch {
    return undefined;
  }
  if (!Array.isArray(sourceEntryIds) || !sourceEntryIds.every((id) => typeof id === 'string')) {
    return undefined;
  }
  let qualification: PiPlacementQualification | undefined;
  if (row.qualification_json !== null) {
    const parsed = safeParseJsonObject<Record<string, unknown>>(row.qualification_json);
    if (
      parsed !== undefined &&
      typeof parsed.actor === 'string' &&
      (typeof parsed.projectPath === 'string' || parsed.projectPath === null) &&
      typeof parsed.inputRevision === 'number' &&
      typeof parsed.cancelGeneration === 'number' &&
      typeof parsed.basisEpoch === 'number'
    ) {
      qualification = {
        actor: parsed.actor,
        projectPath: parsed.projectPath,
        ...(parsed.ownerScope === undefined
          ? {}
          : { ownerScope: parsed.ownerScope as PiNativeOwnerScope }),
        inputRevision: parsed.inputRevision,
        cancelGeneration: parsed.cancelGeneration,
        basisEpoch: parsed.basisEpoch,
      };
    }
  }
  return {
    conversationId: row.conversation_id,
    taskId: row.task_id,
    reason: row.reason,
    sourceEntryIds,
    firstKept: row.first_kept,
    sourceTail: row.source_tail ?? undefined,
    stagedAtMs: Number(row.staged_at_ms),
    ...(qualification !== undefined ? { qualification } : {}),
    ...(row.attempt_id !== null ? { attemptId: row.attempt_id } : {}),
  };
}

/**
 * Single authoritative placement validator shared by `PiCompactionTracker.correlate()` and
 * pre-submit stale queued compaction inspection. Performs zero writes and never relaxes any check.
 */
export function evaluateCompactionPlacementTx<TStaging extends PiCompactionStaging>(
  tx: BetterSqliteTransactionContext,
  input: {
    readonly conversationId: string;
    readonly numericConversationId: number;
    readonly producingTaskId: string | undefined;
    readonly placedFirstKept: string | undefined;
    readonly placedModel: unknown;
    readonly candidates: readonly TStaging[];
    readonly checkQualification: boolean;
  },
): CompactionPlacementEvaluation<TStaging> {
  const {
    conversationId,
    numericConversationId,
    producingTaskId,
    placedFirstKept,
    placedModel,
    candidates,
    checkQualification,
  } = input;
  const stagedHeads = candidates.map((s) => s.firstKept);
  if (producingTaskId === undefined) {
    return {
      ok: false,
      reason: 'origin-unidentified',
      stagedHeads,
      drift:
        'no write submission records this entry and no pi.compaction task outcome carries its entryId',
    };
  }
  const producerStaging = candidates.find((s) => s.taskId === producingTaskId);
  if (producerStaging === undefined) {
    return {
      ok: false,
      reason: candidates.length === 0 ? 'no-staging' : 'origin-staging-missing',
      stagedHeads,
      producingTaskId,
      drift: `producing task ${producingTaskId} has no retained staging (${candidates.length} staging(s) retained for other tasks)`,
    };
  }
  if (placedFirstKept === undefined || producerStaging.firstKept !== placedFirstKept) {
    return {
      ok: false,
      reason: 'head-drift',
      stagedHeads,
      producingTaskId,
      drift: `producer task ${producingTaskId} staging firstKept ${producerStaging.firstKept} != placed head ${placedFirstKept ?? '<none>'}`,
    };
  }
  for (const sourceId of [producerStaging.firstKept, ...producerStaging.sourceEntryIds]) {
    const found = tx.getSync<{ id: number }>(
      'SELECT id FROM entries WHERE conversation_id = ? AND id = ?',
      numericConversationId,
      Number(sourceId),
    );
    if (found === undefined) {
      return {
        ok: false,
        reason:
          sourceId === producerStaging.firstKept ? 'anchor-missing' : 'source-entries-missing',
        stagedHeads,
        producingTaskId,
        drift: `source entry ${sourceId} no longer exists`,
      };
    }
  }
  if (checkQualification) {
    const current = tx.getSync<AuthorityQualificationRow>(
      `SELECT actor, project_path, input_revision, cancel_generation, basis_epoch, owner_scope_json
       FROM closure_pi_authority WHERE scope = 'conversation' AND scope_id = ?`,
      conversationId,
    );
    const snapshot = producerStaging.qualification;
    const drift =
      snapshot === undefined
        ? 'stage-time qualification missing (authority adjudication refused)'
        : current === undefined
          ? 'authority row missing at placement'
          : current.actor !== snapshot.actor
            ? `actor ${current.actor} != ${snapshot.actor}`
            : current.project_path !== snapshot.projectPath
              ? `project ${current.project_path} != ${snapshot.projectPath}`
              : current.owner_scope_json !==
                  (snapshot.ownerScope === undefined ? null : JSON.stringify(snapshot.ownerScope))
                ? 'owner scope changed'
                : Number(current.input_revision) !== snapshot.inputRevision
                  ? `inputRevision ${Number(current.input_revision)} != ${snapshot.inputRevision}`
                  : Number(current.cancel_generation) !== snapshot.cancelGeneration
                    ? `cancelGeneration ${Number(current.cancel_generation)} != ${snapshot.cancelGeneration}`
                    : Number(current.basis_epoch) !== snapshot.basisEpoch
                      ? `basisEpoch ${Number(current.basis_epoch)} != ${snapshot.basisEpoch}`
                      : undefined;
    if (drift !== undefined) {
      return {
        ok: false,
        reason: 'qualification-drift',
        stagedHeads,
        producingTaskId,
        drift,
      };
    }
  }
  const boundAttemptId = producerStaging.attemptId;
  if (boundAttemptId === undefined) {
    return {
      ok: false,
      reason: 'attempt-unbound',
      stagedHeads,
      producingTaskId,
      drift: `no D-PORT-01 compaction-summary attempt bound to producing task ${producingTaskId} staging ${placedFirstKept}`,
    };
  }
  const summaryText = readSummaryText(placedModel);
  const inner = stripSummaryEnvelope(summaryText);
  if (inner === undefined) {
    return {
      ok: false,
      reason: 'summary-mismatch',
      stagedHeads,
      producingTaskId,
      drift: `placed text does not carry the summary envelope (producing task ${producingTaskId}, bound attempt ${boundAttemptId})`,
    };
  }
  const expectedSha = createHash('sha256').update(inner).digest('hex');
  const sameTaskHashAttempts = tx.allSync<{ attempt_id: string }>(
    'SELECT attempt_id FROM closure_pi_attempts WHERE conversation_id = ? AND task_id = ? AND summary_text_sha256 = ?',
    conversationId,
    producingTaskId,
    expectedSha,
  );
  if (sameTaskHashAttempts.length > 1) {
    return {
      ok: false,
      reason: 'summary-ambiguous',
      stagedHeads,
      producingTaskId,
      drift: `${sameTaskHashAttempts.length} physical attempts of producing task ${producingTaskId} record this summary text hash; exact producing attempt not provable`,
    };
  }
  if (sameTaskHashAttempts.length !== 1 || sameTaskHashAttempts[0]!.attempt_id !== boundAttemptId) {
    return {
      ok: false,
      reason: 'summary-mismatch',
      stagedHeads,
      producingTaskId,
      drift:
        sameTaskHashAttempts.length === 1
          ? `summary text hash recorded by attempt ${sameTaskHashAttempts[0]!.attempt_id}, not bound attempt ${boundAttemptId}`
          : `bound attempt ${boundAttemptId} of producing task ${producingTaskId} did not produce this summary text`,
    };
  }
  return {
    ok: true,
    staging: producerStaging as TStaging & { readonly attemptId: string },
    summaryText,
  };
}
