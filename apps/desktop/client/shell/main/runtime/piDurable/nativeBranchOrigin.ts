import type { Json, PiRunBudgetBindingBlock } from '@closure/shared-contracts';
import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';
import type { BetterSqliteTransactionContext } from './sqliteAdapter';
import {
  isPlainObject,
  parseAttemptRunBudgetHold,
  readRunBudgetFromBindingJson,
} from './runBudget';
import { PREPARATION_ORIGIN_MEMO } from './nativePreparationWitness';

const refuse = (reason: string): never => {
  throw new Error(`native-session-${reason}`);
};
const positive = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const read = (
  tx: BetterSqliteTransactionContext,
  table: 'entries' | 'tasks' | 'conversations' | 'submissions',
  id: number,
) => {
  let value: unknown;
  try {
    value = JSON.parse(
      tx.getSync<{ record: string }>(`SELECT record FROM ${table} WHERE id=?`, id)?.record ?? '',
    );
  } catch {
    return refuse('budget-origin-record-unavailable');
  }
  if (!isPlainObject(value) || value.id !== id) return refuse('budget-origin-record-corrupt');
  return value;
};

/** Read the actual immutable parent cutoff. A conversation ID is not a budget choice. */
export function readNativeForkPoint(tx: BetterSqliteTransactionContext, conversationId: string) {
  const conversation = read(tx, 'conversations', Number(conversationId));
  if (conversation.parent === undefined) return undefined;
  if (
    !isPlainObject(conversation.parent) ||
    !positive(conversation.parent.conversationId) ||
    !positive(conversation.parent.at)
  )
    return refuse('ancestry-corrupt');
  return {
    conversationId: String(conversation.parent.conversationId),
    entryId: String(conversation.parent.at),
  };
}

/** Exact committed entry -> actual producer/input -> immutable original binding.
 * This only selects accounting facts. Current source/ancestor authority is checked by the host. */
export function readNativeBranchOrigin(
  tx: BetterSqliteTransactionContext,
  input: {
    projectPath: string;
    actor: string;
    conversationId: string;
    entryId: string;
  },
): { block?: PiRunBudgetBindingBlock; parentConversationId?: string } {
  if (!/^[1-9][0-9]*$/.test(input.entryId) || !positive(Number(input.entryId)))
    return refuse('invalid-native-id');
  const entry = read(tx, 'entries', Number(input.entryId));
  let owner = input.conversationId;
  let cutoff = Number.MAX_SAFE_INTEGER;
  const seen = new Set<string>();
  for (;;) {
    if (seen.has(owner) || seen.size >= 64) return refuse('ancestry-unsupported');
    seen.add(owner);
    if (String(entry.conversationId) === owner && (entry.id as number) <= cutoff) break;
    const parent = readNativeForkPoint(tx, owner);
    if (!parent) return refuse('fork-entry-invalid');
    cutoff = Math.min(cutoff, Number(parent.entryId));
    owner = parent.conversationId;
  }
  let requestId: string | undefined;
  let costTask: number | undefined;
  let externalAttempt: string | undefined;
  const aliasOf = (source: Record<string, unknown>) => {
    const messages = Array.isArray(source.model) ? source.model : [];
    const diagnostics = messages
      .flatMap((message) =>
        isPlainObject(message) && Array.isArray(message.diagnostics) ? message.diagnostics : [],
      )
      .filter((value) => isPlainObject(value) && value.type === 'closure.external-usage');
    if (diagnostics.length) {
      if (
        diagnostics.length !== 1 ||
        !isPlainObject(diagnostics[0]) ||
        !isPlainObject(diagnostics[0].details) ||
        typeof diagnostics[0].details.invocationAttemptId !== 'string'
      )
        return refuse('budget-origin-cli-alias-invalid');
      const id = diagnostics[0].details.invocationAttemptId;
      const attempt = tx.getSync<{
        conversation_id: string;
        task_id: string;
        outcome_json: string;
      }>(
        'SELECT conversation_id,task_id,outcome_json FROM closure_pi_attempts WHERE attempt_id=?',
        id,
      );
      let outcome: unknown;
      try {
        outcome = JSON.parse(attempt?.outcome_json ?? '');
      } catch {
        return refuse('budget-origin-cli-alias-corrupt');
      }
      if (
        !attempt ||
        attempt.conversation_id !== owner ||
        !positive(Number(attempt.task_id)) ||
        !isPlainObject(outcome) ||
        !isPlainObject(outcome.cliInvocation) ||
        outcome.cliInvocation.version !== 1 ||
        outcome.cliInvocation.taskId !== attempt.task_id ||
        typeof outcome.cliInvocation.originalRequestId !== 'string'
      )
        return refuse('budget-origin-cli-alias-unavailable');
      return {
        requestId: outcome.cliInvocation.originalRequestId,
        taskId: Number(attempt.task_id),
        attemptId: id,
      };
    }
  };
  const alias = aliasOf(entry);
  if (alias) {
    requestId = alias.requestId;
    costTask = alias.taskId;
    externalAttempt = alias.attemptId;
  }
  if (positive(entry.byTaskId)) {
    let taskId = entry.byTaskId;
    const visited = new Set<number>();
    for (;;) {
      if (visited.has(taskId) || visited.size >= 128)
        return refuse('budget-origin-task-scan-unsupported');
      visited.add(taskId);
      const task = read(tx, 'tasks', taskId);
      if (
        String(task.conversationId) !== owner ||
        task.abortRequested !== false ||
        !isPlainObject(task.state) ||
        task.state.status !== 'terminal' ||
        !isPlainObject(task.state.outcome) ||
        task.state.outcome.status !== 'completed'
      )
        return refuse('budget-origin-producer-unqualified');
      const physical = tx.allSync<{ outcome_json: string | null }>(
        "SELECT outcome_json FROM closure_pi_attempts WHERE conversation_id=? AND task_id=? AND status!='denied' LIMIT 129",
        owner,
        String(taskId),
      );
      if (physical.length > 128) return refuse('budget-origin-attempt-window-exhausted');
      const physicalOrigins = physical.map((row) => {
        let facts: unknown;
        try {
          facts = JSON.parse(row.outcome_json ?? 'null');
        } catch {
          return refuse('budget-origin-hold-corrupt');
        }
        return isPlainObject(facts) ? facts.nativeInputOrigin : undefined;
      });
      if (physicalOrigins.some((origin) => origin !== undefined)) {
        const origin = physicalOrigins[0];
        if (
          task.kind !== 'pi.generation' ||
          !isPlainObject(origin) ||
          origin.version !== 1 ||
          origin.conversationId !== owner ||
          origin.taskId !== String(taskId) ||
          typeof origin.requestId !== 'string' ||
          !origin.requestId ||
          !positive(origin.submissionId) ||
          !positive(origin.inputEntryId) ||
          typeof origin.bindingHash !== 'string' ||
          !/^[0-9a-f]{64}$/.test(origin.bindingHash) ||
          typeof origin.inputEntryHash !== 'string' ||
          !/^[0-9a-f]{64}$/.test(origin.inputEntryHash) ||
          physicalOrigins.some(
            (other) =>
              !isPlainObject(other) ||
              canonicalJsonHash(other as Json) !== canonicalJsonHash(origin as Json),
          )
        )
          return refuse('budget-origin-physical-source-corrupt');
        const submission = read(tx, 'submissions', origin.submissionId);
        const user = read(tx, 'entries', origin.inputEntryId);
        const frozen = tx.getSync<{ binding_json: string }>(
          'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
          owner,
          origin.requestId,
        );
        let binding: unknown;
        try {
          binding = JSON.parse(frozen?.binding_json ?? '');
        } catch {
          return refuse('budget-origin-binding-mismatch');
        }
        if (
          submission.type !== 'input' ||
          submission.status !== 'done' ||
          String(submission.conversationId) !== owner ||
          submission.entry !== user.id ||
          submission.requestId !== origin.requestId ||
          String(user.conversationId) !== owner ||
          user.kind !== 'pi.user' ||
          (user.id as number) >= (entry.id as number) ||
          canonicalJsonHash(user as Json) !== origin.inputEntryHash ||
          !isPlainObject(binding) ||
          canonicalJsonHash(binding as Json) !== origin.bindingHash ||
          (requestId !== undefined && requestId !== origin.requestId)
        )
          return refuse('budget-origin-physical-source-mismatch');
        requestId = origin.requestId;
        costTask = taskId;
        break;
      }
      if (requestId !== undefined) {
        if (costTask !== undefined && costTask !== taskId) {
          taskId = costTask;
          continue;
        }
        break;
      }
      const memo = isPlainObject(task.memos) ? task.memos[PREPARATION_ORIGIN_MEMO] : undefined;
      if (memo !== undefined) {
        if (
          !isPlainObject(memo) ||
          memo.version !== 1 ||
          String(memo.conversationId) !== owner ||
          memo.taskId !== taskId ||
          typeof memo.requestId !== 'string' ||
          !positive(memo.submissionId) ||
          !positive(memo.inputEntryId)
        )
          return refuse('budget-origin-memo-corrupt');
        const submission = read(tx, 'submissions', memo.submissionId);
        if (
          submission.type !== 'input' ||
          submission.status !== 'done' ||
          String(submission.conversationId) !== owner ||
          submission.requestId !== memo.requestId ||
          submission.entry !== memo.inputEntryId
        )
          return refuse('budget-origin-input-unavailable');
        requestId = memo.requestId;
        costTask = taskId;
        break;
      }
      const result = task.state.outcome.result;
      if (isPlainObject(result) && positive(result.entryId)) {
        const produced = read(tx, 'entries', result.entryId);
        if (produced.byTaskId !== taskId || String(produced.conversationId) !== owner)
          return refuse('budget-origin-answer-mismatch');
        const resultAlias = aliasOf(produced);
        if (resultAlias) {
          requestId = resultAlias.requestId;
          costTask = resultAlias.taskId;
          externalAttempt = resultAlias.attemptId;
          if (costTask === taskId) break;
          taskId = costTask;
          continue;
        }
        const rows = tx.allSync<{ record: string }>(
          "SELECT record FROM submissions WHERE conversation_id=? AND status='done' AND json_extract(record,'$.type')='input' AND json_extract(record,'$.answer')=? LIMIT 2",
          Number(owner),
          result.entryId,
        );
        if (rows.length > 1) return refuse('budget-origin-input-ambiguous');
        if (rows.length === 1) {
          const submission: unknown = JSON.parse(rows[0].record);
          if (
            !isPlainObject(submission) ||
            typeof submission.requestId !== 'string' ||
            !positive(submission.entry) ||
            String(submission.conversationId) !== owner ||
            submission.answer !== result.entryId
          )
            return refuse('budget-origin-input-corrupt');
          const answer = read(tx, 'entries', result.entryId);
          if (answer.byTaskId !== taskId || String(answer.conversationId) !== owner)
            return refuse('budget-origin-answer-mismatch');
          requestId = submission.requestId;
          costTask = taskId;
          break;
        }
      }
      if (!positive(task.owner)) return refuse('budget-origin-task-unmappable');
      taskId = task.owner;
    }
  } else if (requestId === undefined) {
    const rows = tx.allSync<{ record: string }>(
      "SELECT record FROM submissions WHERE conversation_id=? AND status='done' AND json_extract(record,'$.type')='input' AND json_extract(record,'$.entry')=? LIMIT 2",
      Number(owner),
      Number(entry.id),
    );
    if (rows.length > 1) return refuse('budget-origin-input-ambiguous');
    if (rows.length === 1) {
      const submission: unknown = JSON.parse(rows[0].record);
      if (!isPlainObject(submission) || typeof submission.requestId !== 'string')
        return refuse('budget-origin-input-corrupt');
      requestId = submission.requestId;
    }
  }
  if (requestId === undefined) {
    // Pure committed history without any admitted originating input has no budget to inherit.
    if (
      tx.getSync('SELECT 1 FROM closure_pi_bindings WHERE conversation_id=? LIMIT 1', owner) ||
      tx.getSync(
        "SELECT 1 FROM submissions WHERE conversation_id=? AND json_extract(record,'$.type')='input' LIMIT 1",
        Number(owner),
      )
    )
      return refuse('budget-origin-unavailable');
    return {};
  }
  const row = tx.getSync<{ binding_json: string }>(
    'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
    owner,
    requestId,
  );
  const budget = readRunBudgetFromBindingJson(row?.binding_json);
  if (budget.kind !== 'block')
    return refuse(budget.kind === 'corrupt' ? 'budget-binding-corrupt' : 'budget-binding-missing');
  let binding: unknown;
  try {
    binding = JSON.parse(row!.binding_json);
  } catch {
    return refuse('budget-binding-corrupt');
  }
  if (
    !isPlainObject(binding) ||
    String(binding.conversationId) !== owner ||
    binding.requestId !== requestId ||
    !isPlainObject(binding.authority) ||
    binding.authority.actor !== input.actor ||
    binding.authority.projectPath !== input.projectPath ||
    !isPlainObject(binding.authority.revisions)
  )
    return refuse('budget-origin-binding-mismatch');
  const controlText = binding.authority.revisions['closure.turn-controls'];
  let controls: unknown;
  try {
    controls = JSON.parse(typeof controlText === 'string' ? controlText : '');
  } catch {
    return refuse('budget-origin-controls-corrupt');
  }
  if (
    !isPlainObject(controls) ||
    controls.version !== 1 ||
    controls.originRequestId !== requestId ||
    controls.budgetRef !== budget.block.budgetRef
  )
    return refuse('budget-origin-controls-mismatch');
  if (costTask !== undefined) {
    const rows = tx.allSync<{ attempt_id: string; outcome_json: string }>(
      "SELECT attempt_id,outcome_json FROM closure_pi_attempts WHERE conversation_id=? AND task_id=? AND status!='denied' LIMIT 129",
      owner,
      String(costTask),
    );
    if (
      !rows.length ||
      rows.length > 128 ||
      (externalAttempt !== undefined && !rows.some((row) => row.attempt_id === externalAttempt))
    )
      return refuse('budget-origin-hold-unavailable');
    for (const row of rows) {
      let outcome: unknown;
      try {
        outcome = JSON.parse(row.outcome_json);
      } catch {
        return refuse('budget-origin-hold-corrupt');
      }
      const hold = parseAttemptRunBudgetHold(
        isPlainObject(outcome) ? outcome.runBudget : undefined,
      );
      if (
        !hold ||
        hold.budgetRef !== budget.block.budgetRef ||
        hold.ceilingTokens !== budget.block.ceilingTokens
      )
        return refuse('budget-origin-hold-mismatch');
    }
  }
  // Preserve the exact stored operand and every unknown/late/violation/hold row unchanged.
  return { block: binding.runBudget as PiRunBudgetBindingBlock, parentConversationId: owner };
}
