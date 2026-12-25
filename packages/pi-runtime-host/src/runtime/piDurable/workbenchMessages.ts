import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';
import type { Json } from '@closure/shared-contracts';
import { workbenchMessageInputSchema } from '@closure/shared-contracts';
import type {
  WorkbenchMessageInput,
  WorkbenchMessageReceipt,
  WorkbenchMessageTarget,
} from '@closure/shared-contracts';
import type { BetterSqliteTransactionContext } from './sqliteAdapter';
import type { ClosurePiAuthority } from './authority';

export const WORKBENCH_INPUT_KIND = 'closure.workbench-input';
export const WORKBENCH_INPUT_MEMO = 'closure.workbench-inputs';
const CANCELLED_INPUTS_TABLE = 'closure_pi_workbench_cancelled_inputs';
export const workbenchMessageRequestId = (id: string): string => `workbench-input:${id}`;

export function ensureWorkbenchCancelledInputsTable(tx: BetterSqliteTransactionContext): void {
  tx.execSync(`CREATE TABLE IF NOT EXISTS ${CANCELLED_INPUTS_TABLE} (
    conversation_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    submission_id TEXT NOT NULL,
    cancelled_at_ms INTEGER NOT NULL,
    PRIMARY KEY (conversation_id, message_id)
  ) STRICT`);
}

function hasWorkbenchCancelledInputsTable(tx: BetterSqliteTransactionContext): boolean {
  return (
    tx.getSync(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?",
      CANCELLED_INPUTS_TABLE,
    ) !== undefined
  );
}

export function recordWorkbenchMessageCancelled(
  tx: BetterSqliteTransactionContext,
  conversationId: string,
  messageId: string,
  submissionId: string,
  cancelledAtMs: number,
): void {
  ensureWorkbenchCancelledInputsTable(tx);
  tx.runSync(
    `INSERT OR IGNORE INTO ${CANCELLED_INPUTS_TABLE} (conversation_id, message_id, submission_id, cancelled_at_ms) VALUES (?, ?, ?, ?)`,
    conversationId,
    messageId,
    submissionId,
    cancelledAtMs,
  );
}

export function isWorkbenchMessageCancelled(
  tx: BetterSqliteTransactionContext,
  conversationId: string,
  messageId: string,
): boolean {
  if (!hasWorkbenchCancelledInputsTable(tx)) return false;
  return (
    tx.getSync(
      `SELECT 1 FROM ${CANCELLED_INPUTS_TABLE} WHERE conversation_id=? AND message_id=? LIMIT 1`,
      conversationId,
      messageId,
    ) !== undefined
  );
}

/**
 * When a placed workbench input's original generation crashed (`status === 'unanswered'`)
 * but its transcript entry already entered the same conversation and was included in a
 * subsequent completed `pi.generation` (with no intervening `pi.reset`), return that
 * completed generation's durable evidence so the receipt converges to `responded`.
 */
function resolveConsumedBySubsequentGeneration(
  tx: BetterSqliteTransactionContext,
  conversationId: string,
  entryId: number,
): { taskId: string; attemptId: string; answerEntryId: string } | undefined {
  const numericConversationId = Number(conversationId);
  const candidates = tx.allSync<{ id: number; record: string }>(
    `SELECT id, record FROM tasks
     WHERE conversation_id = ?
       AND json_extract(record, '$.kind') = 'pi.generation'
       AND json_extract(record, '$.state.status') = 'terminal'
       AND json_extract(record, '$.state.outcome.status') = 'completed'
       AND CAST(json_extract(record, '$.state.outcome.result.entryId') AS INTEGER) > ?
     ORDER BY id ASC
     LIMIT 32`,
    numericConversationId,
    entryId,
  );
  for (const candidate of candidates) {
    const generation = JSON.parse(candidate.record);
    const answerEntryId = generation?.state?.outcome?.result?.entryId;
    if (
      typeof answerEntryId !== 'number' ||
      !Number.isSafeInteger(answerEntryId) ||
      answerEntryId <= entryId
    ) {
      continue;
    }
    const resetBetween = tx.getSync(
      `SELECT 1 FROM entries
       WHERE conversation_id = ? AND id > ? AND id < ?
         AND (json_extract(record, '$.kind') = 'pi.reset' OR json_extract(record, '$.head') = 'self')
       LIMIT 1`,
      numericConversationId,
      entryId,
      answerEntryId,
    );
    if (resetBetween !== undefined) return undefined;
    const answerRow = tx.getSync<{ record: string }>(
      'SELECT record FROM entries WHERE conversation_id=? AND id=?',
      numericConversationId,
      answerEntryId,
    );
    const answer = answerRow ? JSON.parse(answerRow.record) : undefined;
    if (
      answer?.kind !== 'pi.assistant' ||
      answer.byTaskId !== candidate.id ||
      !Array.isArray(answer.model) ||
      answer.model.length !== 1 ||
      answer.model[0]?.role !== 'assistant' ||
      !['stop', 'length'].includes(answer.model[0].stopReason)
    ) {
      continue;
    }
    const taskAttempts = tx.allSync<{ attempt_id: string; cutoff: string | null }>(
      `SELECT attempt_id, cutoff FROM closure_pi_attempts
       WHERE conversation_id = ? AND task_id = ? AND phase = 'generation'
         AND status IN ('settled', 'dispatching', 'unknown')
       ORDER BY admitted_at_ms DESC, attempt_id DESC
       LIMIT 32`,
      conversationId,
      String(candidate.id),
    );
    let attemptId: string | undefined;
    if (taskAttempts.length > 0) {
      const covering = taskAttempts.find(
        (attempt) => attempt.cutoff === null || Number(attempt.cutoff) >= entryId,
      );
      if (!covering) continue;
      attemptId = covering.attempt_id;
    } else {
      const inheritedAttemptId = generation?.memos?.['closure.external-invocation']?.attemptId;
      if (typeof inheritedAttemptId === 'string' && inheritedAttemptId.length > 0) {
        attemptId = inheritedAttemptId;
      } else {
        const checkpointCutoff = generation?.state?.checkpoint?.cutoff;
        if (typeof checkpointCutoff === 'number' && checkpointCutoff < entryId) continue;
        attemptId = `subsequent-task:${candidate.id}`;
      }
    }
    return {
      taskId: String(candidate.id),
      attemptId,
      answerEntryId: String(answerEntryId),
    };
  }
  return undefined;
}
export function validateWorkbenchMessage(input: WorkbenchMessageInput): void {
  if (
    !input.id ||
    input.id.length > 256 ||
    !input.text.trim() ||
    input.text.length > 100_000 ||
    !Number.isSafeInteger(input.target.inputRevision) ||
    input.target.inputRevision < 1 ||
    ![input.target.conversationId, input.target.taskId].every((value) =>
      /^[1-9][0-9]*$/.test(value),
    ) ||
    !input.target.attemptId ||
    !input.target.operation.sessionId ||
    !input.target.operation.originalRequestId
  )
    throw new Error('workbench-message-invalid');
}
/** Every address component is native identity, never a role/model/depth display label. */
export function qualifyWorkbenchMessageTarget(
  tx: BetterSqliteTransactionContext,
  authority: ClosurePiAuthority,
  actor: string,
  projectPath: string,
  target: WorkbenchMessageTarget,
  requireLive: boolean,
): void {
  if (target.operation.projectPath !== projectPath)
    throw new Error('workbench-message-wrong-project');
  const mappings = tx.allSync<{ conversation_id: string; parent_business_id: string | null }>(
    "SELECT conversation_id,parent_business_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind IN ('session','child')",
    projectPath,
    target.operation.sessionId,
  );
  if (
    mappings.length !== 1 ||
    mappings[0].conversation_id !== target.conversationId ||
    (mappings[0].parent_business_id ?? undefined) !== target.parentSessionId
  )
    throw new Error('workbench-message-target-mismatch');
  if (!requireLive) return;
  const verdict = authority.adjudicateInTx(tx, 'conversation', target.conversationId, {
    actor,
    expectedProjectPath: projectPath,
    expectedInputRevision: target.inputRevision,
  });
  if (!verdict.ok) throw new Error(`workbench-message-${verdict.code}`);
  const controls = JSON.parse(verdict.binding.revisions['closure.turn-controls'] ?? 'null');
  if (controls?.originRequestId !== target.operation.originalRequestId)
    throw new Error('workbench-message-stale-operation');
  const attempt = tx.getSync<{ conversation_id: string; task_id: string; status: string }>(
    'SELECT conversation_id,task_id,status FROM closure_pi_attempts WHERE attempt_id=?',
    target.attemptId,
  );
  const row = tx.getSync<{ record: string }>(
    'SELECT record FROM tasks WHERE id=?',
    Number(target.taskId),
  );
  const task = row ? JSON.parse(row.record) : undefined;
  const inherited = task?.memos?.['closure.external-invocation'];
  const sameAttempt =
    attempt?.task_id === target.taskId ||
    (inherited?.attemptId === target.attemptId &&
      inherited?.taskId === attempt?.task_id &&
      inherited?.originalRequestId === target.operation.originalRequestId);
  if (
    !attempt ||
    attempt.conversation_id !== target.conversationId ||
    !sameAttempt ||
    !['dispatching', 'settled'].includes(attempt.status) ||
    !task ||
    task.conversationId !== Number(target.conversationId) ||
    task.state?.status === 'terminal'
  )
    throw new Error('workbench-message-stale-instance');
}
/** Readonly current native generation address. Never guesses from role/depth/clock labels. */
export function readWorkbenchMessageTarget(
  tx: BetterSqliteTransactionContext,
  authority: ClosurePiAuthority,
  actor: string,
  projectPath: string,
  sessionId: string,
  liveTaskId: string | undefined,
): WorkbenchMessageTarget | undefined {
  const rows = tx.allSync<{ conversation_id: string; parent_business_id: string | null }>(
    "SELECT conversation_id,parent_business_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind IN ('session','child')",
    projectPath,
    sessionId,
  );
  if (rows.length !== 1) return undefined;
  const row = rows[0];
  const verdict = authority.adjudicateInTx(tx, 'conversation', row.conversation_id, {
    actor,
    expectedProjectPath: projectPath,
  });
  if (!verdict.ok) return undefined;
  const controls = JSON.parse(verdict.binding.revisions['closure.turn-controls'] ?? 'null');
  if (typeof controls?.originRequestId !== 'string') return undefined;
  if (!liveTaskId || !/^[1-9][0-9]*$/.test(liveTaskId)) return undefined;
  const task = tx.getSync<{ record: string }>(
    'SELECT record FROM tasks WHERE id=?',
    Number(liveTaskId),
  );
  const inherited = task
    ? JSON.parse(task.record).memos?.['closure.external-invocation']
    : undefined;
  const attempt =
    tx.getSync<{ attempt_id: string; task_id: string }>(
      "SELECT attempt_id,task_id FROM closure_pi_attempts WHERE conversation_id=? AND task_id=? AND phase='generation' AND status IN ('dispatching','settled') ORDER BY carrier_attempt DESC,admitted_at_ms DESC LIMIT 1",
      row.conversation_id,
      liveTaskId,
    ) ??
    (inherited?.originalRequestId === controls.originRequestId
      ? tx.getSync<{ attempt_id: string; task_id: string }>(
          'SELECT attempt_id,task_id FROM closure_pi_attempts WHERE attempt_id=? AND conversation_id=?',
          inherited.attemptId,
          row.conversation_id,
        )
      : undefined);
  if (!attempt) return undefined;
  const target: WorkbenchMessageTarget = {
    operation: { projectPath, sessionId, originalRequestId: controls.originRequestId },
    conversationId: row.conversation_id,
    taskId: liveTaskId,
    attemptId: attempt.attempt_id,
    inputRevision: verdict.binding.inputRevision,
    ...(row.parent_business_id === null ? {} : { parentSessionId: row.parent_business_id }),
  };
  try {
    qualifyWorkbenchMessageTarget(tx, authority, actor, projectPath, target, true);
    return target;
  } catch {
    return undefined;
  }
}
/** Delivery is projected from the one native submission and the actual dispatched generation, not from UI ACK. */
export function readWorkbenchMessageReceipt(
  tx: BetterSqliteTransactionContext,
  input: WorkbenchMessageInput,
): WorkbenchMessageReceipt {
  const row = tx.getSync<{ id: number; record: string }>(
    'SELECT id,record FROM submissions WHERE conversation_id=? AND request_id=?',
    Number(input.target.conversationId),
    workbenchMessageRequestId(input.id),
  );
  if (!row) throw new Error('workbench-message-not-found');
  const record = JSON.parse(row.record);
  if (
    record.type !== 'input' ||
    (record.entryDraft?.data !== undefined &&
      JSON.stringify(record.entryDraft.data) !== JSON.stringify(input))
  )
    throw new Error('workbench-message-payload-conflict');
  const acceptance = tx.getSync<{ id: number; record: string }>(
    "SELECT id,record FROM entries WHERE conversation_id=? AND json_extract(record,'$.kind')='closure.workbench-input-accepted' AND json_extract(record,'$.data.id')=? ORDER BY id LIMIT 1",
    Number(input.target.conversationId),
    input.id,
  );
  const accepted = acceptance ? JSON.parse(acceptance.record).data : undefined;
  if (
    accepted !== undefined &&
    (accepted.inputHash !== canonicalJsonHash(input as unknown as Json) ||
      canonicalJsonHash(accepted.input as Json) !== accepted.inputHash)
  )
    throw new Error('workbench-message-payload-conflict');
  if (accepted === undefined && (record.status === 'queued' || record.status === 'unanswered'))
    throw new Error('workbench-message-payload-evidence-missing');
  const receipt: WorkbenchMessageReceipt = {
    id: input.id,
    target: input.target,
    submissionId: String(row.id),
    ...(acceptance ? { intakeEntryId: String(acceptance.id) } : {}),
    state: 'queued',
    parentNotification: input.target.parentSessionId ? 'recovery' : 'not-required',
  };
  if (record.status === 'unanswered') {
    if (isWorkbenchMessageCancelled(tx, input.target.conversationId, input.id)) {
      return { ...receipt, state: 'recovery', reason: 'cancelled' };
    }
    if (
      typeof record.entry === 'number' &&
      Number.isSafeInteger(record.entry) &&
      record.entry > 0
    ) {
      const placedRow = tx.getSync<{ record: string }>(
        'SELECT record FROM entries WHERE id=? AND conversation_id=?',
        Number(record.entry),
        Number(input.target.conversationId),
      );
      const placedEntry = placedRow ? JSON.parse(placedRow.record) : undefined;
      if (
        placedEntry?.kind !== WORKBENCH_INPUT_KIND ||
        placedEntry.data?.id !== input.id ||
        placedEntry.data.text !== input.text ||
        JSON.stringify(placedEntry.data.target) !== JSON.stringify(input.target)
      )
        throw new Error('workbench-message-payload-conflict');
      const consumed = resolveConsumedBySubsequentGeneration(
        tx,
        input.target.conversationId,
        Number(record.entry),
      );
      if (consumed) {
        return {
          ...receipt,
          state: 'responded',
          entryId: String(record.entry),
          admittedTaskId: consumed.taskId,
          admittedAttemptId: consumed.attemptId,
          answerEntryId: consumed.answerEntryId,
        };
      }
    }
    return { ...receipt, state: 'recovery', reason: String(record.reason ?? 'unanswered') };
  }
  if (record.entry === undefined) return receipt;
  const entryRow = tx.getSync<{ record: string }>(
    'SELECT record FROM entries WHERE id=? AND conversation_id=?',
    Number(record.entry),
    Number(input.target.conversationId),
  );
  const entry = entryRow ? JSON.parse(entryRow.record) : undefined;
  if (
    entry?.kind !== WORKBENCH_INPUT_KIND ||
    entry.data?.id !== input.id ||
    entry.data.text !== input.text ||
    JSON.stringify(entry.data.target) !== JSON.stringify(input.target)
  )
    throw new Error('workbench-message-payload-conflict');
  const result = { ...receipt, entryId: String(record.entry) };
  // Each generation's preparation memo is written by the host from that run's real inputs.
  const attempts = tx.allSync<{ attempt_id: string; task_id: string; cutoff: string | null }>(
    "SELECT attempt_id,task_id,cutoff FROM closure_pi_attempts WHERE conversation_id=? AND phase='generation' AND status IN ('dispatching','settled','unknown') AND CAST(cutoff AS INTEGER)>=? ORDER BY admitted_at_ms,attempt_id LIMIT 129",
    input.target.conversationId,
    Number(record.entry),
  );
  if (attempts.length > 128) throw new Error('workbench-message-admission-scan-exhausted');
  const admitted = attempts.find((attempt) => {
    const marker = tx.getSync<{ record: string }>(
      `SELECT record FROM entries WHERE conversation_id=?
      AND json_extract(record,'$.kind')='closure.workbench-admission' AND json_extract(record,'$.data.taskId')=? LIMIT 1`,
      Number(input.target.conversationId),
      Number(attempt.task_id),
    );
    const memo = marker ? JSON.parse(marker.record).data : undefined;
    return Array.isArray(memo?.entries) && memo.entries.includes(Number(record.entry));
  });
  if (!admitted)
    return record.status === 'done'
      ? { ...result, state: 'recovery', reason: 'admission-evidence-missing' }
      : result;
  if (record.status === 'done') {
    const answer =
      record.answer === undefined
        ? undefined
        : tx.getSync<{ record: string }>(
            'SELECT record FROM entries WHERE conversation_id=? AND id=?',
            Number(input.target.conversationId),
            Number(record.answer),
          );
    const value = answer ? JSON.parse(answer.record) : undefined;
    const generationRow =
      value?.byTaskId === undefined
        ? undefined
        : tx.getSync<{ record: string }>(
            'SELECT record FROM tasks WHERE conversation_id=? AND id=?',
            Number(input.target.conversationId),
            Number(value.byTaskId),
          );
    const generation = generationRow ? JSON.parse(generationRow.record) : undefined;
    if (
      value?.kind !== 'pi.assistant' ||
      !Array.isArray(value.model) ||
      value.model.length !== 1 ||
      value.model[0].role !== 'assistant' ||
      !['stop', 'length', 'toolUse'].includes(value.model[0].stopReason) ||
      generation?.kind !== 'pi.generation' ||
      generation.state?.status !== 'terminal' ||
      generation.state.outcome?.status !== 'completed' ||
      generation.state.outcome.result?.entryId !== Number(record.answer)
    )
      return { ...result, state: 'recovery', reason: 'answer-evidence-missing' };
  }
  return {
    ...result,
    state: record.status === 'done' ? 'responded' : 'admitted',
    admittedTaskId: admitted.task_id,
    admittedAttemptId: admitted.attempt_id,
    ...(record.status === 'done' && record.answer !== undefined
      ? { answerEntryId: String(record.answer) }
      : {}),
  };
}

/** Stable keyset page over immutable native intake evidence; no role/time/run inference or new index. */
export function readWorkbenchStoredMessages(
  tx: BetterSqliteTransactionContext,
  owner: { projectPath: string; sessionId: string; conversationId: string },
  beforeEntryId?: string,
  limit = 20,
) {
  const hasCancelled = hasWorkbenchCancelledInputsTable(tx);
  const rows = hasCancelled
    ? tx.allSync<{ id: number; record: string }>(
        `SELECT id,record FROM entries
       WHERE conversation_id=?
         AND json_extract(record,'$.kind')='closure.workbench-input-accepted'
         AND (? IS NULL OR id<?)
         AND NOT EXISTS (
           SELECT 1 FROM ${CANCELLED_INPUTS_TABLE} c
           WHERE c.conversation_id=? AND c.message_id=json_extract(entries.record,'$.data.id')
         )
       ORDER BY id DESC LIMIT ?`,
        Number(owner.conversationId),
        beforeEntryId ?? null,
        beforeEntryId === undefined ? null : Number(beforeEntryId),
        owner.conversationId,
        limit + 1,
      )
    : tx.allSync<{ id: number; record: string }>(
        "SELECT id,record FROM entries WHERE conversation_id=? AND json_extract(record,'$.kind')='closure.workbench-input-accepted' AND (? IS NULL OR id<?) ORDER BY id DESC LIMIT ?",
        Number(owner.conversationId),
        beforeEntryId ?? null,
        beforeEntryId === undefined ? null : Number(beforeEntryId),
        limit + 1,
      );
  const messages = rows.slice(0, limit).map((row) => {
    const entry = JSON.parse(row.record);
    const input = workbenchMessageInputSchema.parse(entry.data?.input);
    if (
      input.target.operation.projectPath !== owner.projectPath ||
      input.target.operation.sessionId !== owner.sessionId ||
      input.target.conversationId !== owner.conversationId ||
      entry.data.inputHash !== canonicalJsonHash(input as unknown as Json)
    )
      throw new Error('workbench-message-intake-owner-mismatch');
    return { input, intakeEntryId: String(row.id) };
  });
  return {
    messages,
    ...(rows.length > limit ? { nextBeforeEntryId: String(rows[limit - 1].id) } : {}),
  };
}
