import type { BetterSqliteTransactionContext } from './sqliteAdapter';
import { readWorkbenchInputOrigin } from './workbenchInputOrigin';
import { isPlainObject } from './runBudget';

/** Native completion and provider usage are independent facts. No reservation is released here. */
export function readExternalNativeCompletion(
  tx: Pick<BetterSqliteTransactionContext, 'getSync'>,
  input: {
    attemptId: string;
    conversationId: string;
    originalRequestId: string;
    outcome: unknown;
  },
) {
  const outcome = input.outcome;
  if (
    !isPlainObject(outcome) ||
    !isPlainObject(outcome.cliInvocation) ||
    outcome.cliInvocation.version !== 1 ||
    outcome.cliInvocation.originalRequestId !== input.originalRequestId
  )
    return undefined;
  const read = (table: 'entries' | 'tasks', id: number): unknown => {
    const row = tx.getSync<{ record: string }>(`SELECT record FROM ${table} WHERE id = ?`, id);
    try {
      const value = row ? JSON.parse(row.record) : undefined;
      return isPlainObject(value) && value.id === id ? value : undefined;
    } catch {
      return undefined;
    }
  };
  const supplement =
    outcome.workbenchInputOrigin === undefined
      ? undefined
      : readWorkbenchInputOrigin(tx, {
          conversationId: input.conversationId,
          taskId: String(outcome.cliInvocation.taskId),
          originalRequestId: input.originalRequestId,
          candidate: outcome.workbenchInputOrigin,
        });
  if (outcome.workbenchInputOrigin !== undefined && !supplement) return undefined;
  const actualInputs = supplement?.inputs.filter((item) => item.supplement);
  const requestId = actualInputs?.[0]?.requestId ?? input.originalRequestId;
  const row = tx.getSync<{ id: number; record: string }>(
    "SELECT id, record FROM submissions WHERE conversation_id = ? AND request_id = ? AND status = 'done'",
    Number(input.conversationId),
    requestId,
  );
  let submission: unknown;
  try {
    submission = row ? JSON.parse(row.record) : undefined;
  } catch {
    return undefined;
  }
  if (
    !isPlainObject(submission) ||
    submission.id !== row?.id ||
    submission.type !== 'input' ||
    submission.status !== 'done' ||
    String(submission.conversationId) !== input.conversationId ||
    submission.requestId !== requestId ||
    !Number.isSafeInteger(submission.id) ||
    !Number.isSafeInteger(submission.answer) ||
    (submission.answer as number) < 1
  )
    return undefined;
  if (
    actualInputs?.some((item) => {
      const source = tx.getSync<{ record: string }>(
        'SELECT record FROM submissions WHERE id=?',
        item.submissionId,
      );
      const placed: unknown = source ? JSON.parse(source.record) : undefined;
      return (
        !isPlainObject(placed) || placed.status !== 'done' || placed.answer !== submission.answer
      );
    })
  )
    return undefined;
  const answer = read('entries', submission.answer as number);
  if (
    !isPlainObject(answer) ||
    answer.kind !== 'pi.assistant' ||
    String(answer.conversationId) !== input.conversationId ||
    !Number.isSafeInteger(answer.byTaskId) ||
    !Array.isArray(answer.model) ||
    answer.model.length !== 1 ||
    !isPlainObject(answer.model[0]) ||
    answer.model[0].role !== 'assistant' ||
    !['stop', 'length', 'toolUse'].includes(String(answer.model[0].stopReason))
  )
    return undefined;
  const diagnostics = answer.model[0].diagnostics;
  const invocation = Array.isArray(diagnostics)
    ? diagnostics.filter((value) => isPlainObject(value) && value.type === 'closure.external-usage')
    : [];
  if (
    invocation.length !== 1 ||
    !isPlainObject(invocation[0]) ||
    !isPlainObject(invocation[0].details) ||
    invocation[0].details.invocationAttemptId !== input.attemptId
  )
    return undefined;
  const generation = read('tasks', answer.byTaskId as number);
  if (
    !isPlainObject(generation) ||
    generation.kind !== 'pi.generation' ||
    String(generation.conversationId) !== input.conversationId ||
    generation.abortRequested !== false ||
    !isPlainObject(generation.state) ||
    generation.state.status !== 'terminal' ||
    !isPlainObject(generation.state.outcome) ||
    generation.state.outcome.status !== 'completed' ||
    !isPlainObject(generation.state.outcome.result) ||
    generation.state.outcome.result.entryId !== answer.id
  )
    return undefined;
  const fact = {
    version: 1,
    originalRequestId: input.originalRequestId,
    conversationId: input.conversationId,
    submissionId: String(submission.id),
    answerEntryId: String(answer.id),
    producingTaskId: String(answer.byTaskId),
  };
  if (
    outcome.cliNativeCompletion !== undefined &&
    JSON.stringify(outcome.cliNativeCompletion) !== JSON.stringify(fact)
  )
    return undefined;
  return fact;
}
