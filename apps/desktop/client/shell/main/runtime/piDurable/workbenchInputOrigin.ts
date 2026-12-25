import { z } from 'zod';
import type { Json } from '@closure/shared-contracts';
import { workbenchMessageInputSchema } from '@closure/shared-contracts';
import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';
import type { BetterSqliteTransactionContext } from './sqliteAdapter';
import { isPlainObject } from './runBudget';

const positive = z.number().int().positive().safe();
const hash = z.string().regex(/^[a-f0-9]{64}$/);
/** Main-model input lineage only. This is never a single-input/paid-image preparation witness. */
export const workbenchInputOriginSchema = z
  .object({
    version: z.literal(1),
    kind: z.literal('workbench-input'),
    conversationId: z.string().regex(/^[1-9][0-9]*$/),
    taskId: z.string().regex(/^[1-9][0-9]*$/),
    originalRequestId: z.string().min(1),
    bindingHash: hash,
    rootEntryId: positive,
    rootEntryHash: hash,
    inputs: z
      .array(
        z
          .object({
            submissionId: positive,
            requestId: z.string().min(1),
            entryId: positive,
            entryHash: hash,
            supplement: z.boolean(),
            acceptanceEntryId: positive.optional(),
            acceptanceEntryHash: hash.optional(),
          })
          .strict(),
      )
      .min(1)
      .max(101),
  })
  .strict();
export type WorkbenchInputOrigin = z.infer<typeof workbenchInputOriginSchema>;
type Reader = Pick<BetterSqliteTransactionContext, 'getSync'>;
const digest = (value: unknown) => canonicalJsonHash(value as Json);
function record(
  tx: Reader,
  table: 'entries' | 'tasks' | 'submissions',
  id: number,
): Record<string, unknown> | undefined {
  const row = tx.getSync<{ record: string }>(`SELECT record FROM ${table} WHERE id=?`, id);
  const value: unknown = row ? JSON.parse(row.record) : undefined;
  return isPlainObject(value) && value.id === id ? value : undefined;
}
/** Re-read immutable entries/submission identities and the frozen root binding at every consumer. */
type OriginReadInput = {
  conversationId: string;
  taskId: string;
  originalRequestId: string;
  candidate: unknown;
  projectPath?: string;
};
export function readWorkbenchInputOrigin(
  tx: Reader,
  input: OriginReadInput,
): WorkbenchInputOrigin | undefined {
  return readOrigin(tx, input, { seen: new Set(), verified: new Map() });
}
function readOrigin(
  tx: Reader,
  input: OriginReadInput,
  context: { seen: Set<string>; verified: Map<string, WorkbenchInputOrigin> },
): WorkbenchInputOrigin | undefined {
  const parsed = workbenchInputOriginSchema.safeParse(input.candidate);
  if (!parsed.success) return undefined;
  const origin = parsed.data;
  const key = digest({
    projectPath: input.projectPath ?? null,
    conversationId: input.conversationId,
    taskId: input.taskId,
    originalRequestId: input.originalRequestId,
    candidate: origin,
  });
  const cached = context.verified.get(key);
  if (cached) return cached;
  if (context.seen.has(key) || context.seen.size >= 256) return undefined;
  context.seen.add(key);
  if (
    origin.conversationId !== input.conversationId ||
    origin.taskId !== input.taskId ||
    origin.originalRequestId !== input.originalRequestId ||
    new Set(origin.inputs.map((item) => item.submissionId)).size !== origin.inputs.length ||
    new Set(origin.inputs.map((item) => item.entryId)).size !== origin.inputs.length ||
    !origin.inputs.some((item) => item.supplement)
  )
    return undefined;
  const bindingRow = tx.getSync<{ binding_json: string }>(
    'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
    input.conversationId,
    input.originalRequestId,
  );
  const binding: unknown = bindingRow ? JSON.parse(bindingRow.binding_json) : undefined;
  if (
    !isPlainObject(binding) ||
    binding.conversationId !== input.conversationId ||
    binding.requestId !== input.originalRequestId ||
    digest(binding) !== origin.bindingHash ||
    !isPlainObject(binding.authority) ||
    typeof binding.authority.projectPath !== 'string' ||
    (input.projectPath !== undefined && binding.authority.projectPath !== input.projectPath)
  )
    return undefined;
  const root = record(tx, 'entries', origin.rootEntryId);
  const rootRow = tx.getSync<{ record: string }>(
    'SELECT record FROM submissions WHERE conversation_id=? AND request_id=?',
    Number(input.conversationId),
    input.originalRequestId,
  );
  const rootSubmission: unknown = rootRow ? JSON.parse(rootRow.record) : undefined;
  if (
    !root ||
    root.kind !== 'pi.user' ||
    String(root.conversationId) !== input.conversationId ||
    digest(root) !== origin.rootEntryHash ||
    !isPlainObject(rootSubmission) ||
    rootSubmission.type !== 'input' ||
    rootSubmission.entry !== origin.rootEntryId ||
    rootSubmission.requestId !== input.originalRequestId ||
    String(rootSubmission.conversationId) !== input.conversationId
  )
    return undefined;
  const task = record(tx, 'tasks', Number(input.taskId));
  if (
    !task ||
    task.kind !== 'pi.generation' ||
    String(task.conversationId) !== input.conversationId ||
    task.abortRequested !== false ||
    !isPlainObject(task.state) ||
    !['running', 'waiting', 'terminal'].includes(String(task.state.status))
  )
    return undefined;
  if (task.state.status === 'running' || task.state.status === 'waiting') {
    if (
      task.state.status === 'waiting' &&
      (!isPlainObject(task.state.checkpoint) || task.state.checkpoint.phase !== 'tools')
    )
      return undefined;
    const memo = isPlainObject(task.memos) ? task.memos['closure.preparation-origin'] : undefined;
    if (
      !isPlainObject(memo) ||
      memo.kind !== 'generic' ||
      digest(memo.inputs) !== digest(origin.inputs.map((item) => item.submissionId))
    )
      return undefined;
  }
  for (const item of origin.inputs) {
    const submission = record(tx, 'submissions', item.submissionId),
      entry = record(tx, 'entries', item.entryId);
    if (
      !submission ||
      submission.type !== 'input' ||
      !['placed', 'done'].includes(String(submission.status)) ||
      String(submission.conversationId) !== input.conversationId ||
      submission.requestId !== item.requestId ||
      submission.entry !== item.entryId ||
      !entry ||
      String(entry.conversationId) !== input.conversationId ||
      digest(entry) !== item.entryHash
    )
      return undefined;
    if (!item.supplement) {
      if (
        item.requestId !== input.originalRequestId ||
        item.entryId !== origin.rootEntryId ||
        entry.kind !== 'pi.user'
      )
        return undefined;
      continue;
    }
    const supplement = workbenchMessageInputSchema.safeParse(entry.data);
    if (
      entry.kind !== 'closure.workbench-input' ||
      !supplement.success ||
      item.requestId !== `workbench-input:${supplement.data.id}` ||
      supplement.data.target.operation.originalRequestId !== input.originalRequestId ||
      supplement.data.target.conversationId !== input.conversationId ||
      supplement.data.target.operation.projectPath !== binding.authority.projectPath ||
      !Array.isArray(entry.model) ||
      entry.model.length !== 1 ||
      !isPlainObject(entry.model[0]) ||
      entry.model[0].role !== 'user' ||
      entry.model[0].content !== supplement.data.text
    )
      return undefined;
    const acceptance =
      item.acceptanceEntryId === undefined
        ? undefined
        : record(tx, 'entries', item.acceptanceEntryId);
    if (
      !acceptance ||
      acceptance.kind !== 'closure.workbench-input-accepted' ||
      String(acceptance.conversationId) !== input.conversationId ||
      digest(acceptance) !== item.acceptanceEntryHash ||
      !isPlainObject(acceptance.data) ||
      acceptance.data.id !== supplement.data.id ||
      acceptance.data.inputHash !== digest(supplement.data) ||
      digest(acceptance.data.input) !== acceptance.data.inputHash
    )
      return undefined;
    const mapping = tx.getSync<{
      count: number;
      conversation_id: string;
      parent_business_id: string | null;
    }>(
      "SELECT COUNT(*) AS count,MIN(conversation_id) AS conversation_id,MIN(parent_business_id) AS parent_business_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind IN ('session','child')",
      binding.authority.projectPath,
      supplement.data.target.operation.sessionId,
    );
    const targetAttempt = tx.getSync<{
      conversation_id: string;
      task_id: string;
      outcome_json: string;
    }>(
      'SELECT conversation_id,task_id,outcome_json FROM closure_pi_attempts WHERE attempt_id=?',
      supplement.data.target.attemptId,
    );
    const facts: unknown = targetAttempt ? JSON.parse(targetAttempt.outcome_json) : undefined;
    const targetTask = record(tx, 'tasks', Number(supplement.data.target.taskId));
    const inherited = isPlainObject(targetTask?.memos)
      ? targetTask.memos['closure.external-invocation']
      : undefined;
    const outcome =
      isPlainObject(targetTask?.state) && isPlainObject(targetTask.state.outcome)
        ? targetTask.state.outcome
        : undefined;
    const answerId = isPlainObject(outcome?.result) ? outcome.result.entryId : undefined;
    const answer = typeof answerId === 'number' ? record(tx, 'entries', answerId) : undefined;
    const model =
      Array.isArray(answer?.model) && answer.model.length === 1 && isPlainObject(answer.model[0])
        ? answer.model[0]
        : undefined;
    const inheritedTerminal =
      String(answer?.conversationId) === input.conversationId &&
      String(answer?.byTaskId) === supplement.data.target.taskId &&
      answer?.kind === 'pi.assistant' &&
      model?.role === 'assistant' &&
      Array.isArray(model.diagnostics) &&
      model.diagnostics.some(
        (value) =>
          isPlainObject(value) &&
          value.type === 'closure.external-usage' &&
          isPlainObject(value.details) &&
          value.details.invocationAttemptId === supplement.data.target.attemptId,
      );
    const sameAttempt =
      targetAttempt?.task_id === supplement.data.target.taskId ||
      (isPlainObject(inherited) &&
        inherited.attemptId === supplement.data.target.attemptId &&
        inherited.taskId === targetAttempt?.task_id &&
        inherited.originalRequestId === input.originalRequestId) ||
      inheritedTerminal;
    if (
      !sameAttempt ||
      mapping?.count !== 1 ||
      mapping.conversation_id !== input.conversationId ||
      (mapping.parent_business_id ?? undefined) !== supplement.data.target.parentSessionId ||
      !targetTask ||
      targetTask.kind !== 'pi.generation' ||
      String(targetTask.conversationId) !== input.conversationId ||
      targetAttempt?.conversation_id !== input.conversationId ||
      !isPlainObject(facts) ||
      supplement.data.target.inputRevision !== binding.authority.inputRevision
    )
      return undefined;
    const native = isPlainObject(facts.nativeInputOrigin) ? facts.nativeInputOrigin : undefined;
    const sameOperation =
      (isPlainObject(facts.cliInvocation) &&
        facts.cliInvocation.originalRequestId === input.originalRequestId) ||
      (native?.version === 1 &&
        native.conversationId === input.conversationId &&
        native.taskId === targetAttempt.task_id &&
        native.requestId === input.originalRequestId &&
        native.bindingHash === origin.bindingHash &&
        native.inputEntryId === origin.rootEntryId &&
        native.inputEntryHash === origin.rootEntryHash) ||
      (facts.workbenchInputOrigin !== undefined &&
        readOrigin(
          tx,
          {
            conversationId: input.conversationId,
            taskId: targetAttempt.task_id,
            originalRequestId: input.originalRequestId,
            candidate: facts.workbenchInputOrigin,
            projectPath: input.projectPath,
          },
          context,
        ) !== undefined);
    if (!sameOperation) return undefined;
  }
  context.verified.set(key, origin);
  return origin;
}
/** Called at native dispatch while beforeRequest's exact generic input list is still live. */
export function captureWorkbenchInputOrigin(
  tx: Reader,
  input: {
    conversationId: string;
    taskId: string;
    originalRequestId: string;
    memo: Record<string, unknown>;
    cutoff: number;
    projectPath: string;
  },
): WorkbenchInputOrigin | undefined {
  const memo = input.memo;
  if (
    memo.kind !== 'generic' ||
    memo.version !== 1 ||
    String(memo.conversationId) !== input.conversationId ||
    String(memo.taskId) !== input.taskId ||
    !Array.isArray(memo.inputs) ||
    memo.inputs.length === 0 ||
    memo.inputs.length > 101 ||
    !memo.inputs.every((id) => positive.safeParse(id).success)
  )
    return undefined;
  const rootRow = tx.getSync<{ record: string }>(
    'SELECT record FROM submissions WHERE conversation_id=? AND request_id=?',
    Number(input.conversationId),
    input.originalRequestId,
  );
  const root: unknown = rootRow ? JSON.parse(rootRow.record) : undefined;
  if (!isPlainObject(root) || typeof root.entry !== 'number') return undefined;
  const rootEntry = record(tx, 'entries', root.entry);
  const bindingRow = tx.getSync<{ binding_json: string }>(
    'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
    input.conversationId,
    input.originalRequestId,
  );
  if (!rootEntry || !bindingRow) return undefined;
  const task = record(tx, 'tasks', Number(input.taskId));
  if (
    !task ||
    !isPlainObject(task.state) ||
    !isPlainObject(task.state.checkpoint) ||
    task.state.status !== 'running' ||
    task.state.checkpoint.phase !== 'request' ||
    task.state.checkpoint.cutoff !== input.cutoff
  )
    return undefined;
  const inputs = [];
  for (const id of memo.inputs as number[]) {
    const submission = record(tx, 'submissions', id);
    if (
      !submission ||
      submission.status !== 'placed' ||
      typeof submission.entry !== 'number' ||
      submission.entry > input.cutoff
    )
      return undefined;
    const entry = record(tx, 'entries', submission.entry);
    if (!entry || typeof submission.requestId !== 'string') return undefined;
    const supplement = entry.kind === 'closure.workbench-input';
    const inputData = supplement ? workbenchMessageInputSchema.safeParse(entry.data) : undefined;
    const acceptanceRow = inputData?.success
      ? tx.getSync<{ record: string }>(
          "SELECT record FROM entries WHERE conversation_id=? AND json_extract(record,'$.kind')='closure.workbench-input-accepted' AND json_extract(record,'$.data.id')=? ORDER BY id LIMIT 1",
          Number(input.conversationId),
          inputData.data.id,
        )
      : undefined;
    const acceptance: unknown = acceptanceRow ? JSON.parse(acceptanceRow.record) : undefined;
    inputs.push({
      submissionId: id,
      requestId: submission.requestId,
      entryId: submission.entry,
      entryHash: digest(entry),
      supplement,
      ...(isPlainObject(acceptance)
        ? { acceptanceEntryId: acceptance.id, acceptanceEntryHash: digest(acceptance) }
        : {}),
    });
  }
  const candidate = {
    version: 1,
    kind: 'workbench-input',
    conversationId: input.conversationId,
    taskId: input.taskId,
    originalRequestId: input.originalRequestId,
    bindingHash: digest(JSON.parse(bindingRow.binding_json)),
    rootEntryId: root.entry,
    rootEntryHash: digest(rootEntry),
    inputs,
  };
  return readWorkbenchInputOrigin(tx, { ...input, candidate });
}
