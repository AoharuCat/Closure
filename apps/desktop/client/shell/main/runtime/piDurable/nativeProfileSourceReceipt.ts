import { createHash } from 'node:crypto';
import type {
  PiNativeAuthorProfileAutoOperand,
  PiNativeChapterSourceMutationReceipt,
} from '@closure/shared-contracts';
import { nativeChapterSourceMutationSchema } from '../nativeChapterSourceReceipt';
import { sanitizeProfileNoteLines } from '@closure/shell-core/core/authorProfilePure';
import { nativeSourceHash } from '@closure/shell-core/core/storeRuntimeCore';
import type { NativeToolProducer } from '@closure/pi-runtime-host/runtime/piDurable/nativeProducerConstants';
import { isPlainObject, parseAttemptRunBudgetHold, sameRunBudgetBindingBlock } from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import { parseNativeLiveToolOccurrence } from '@closure/pi-runtime-host/runtime/piDurable/nativeOriginalRequestWitness';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import { readWorkbenchInputOrigin } from '@closure/pi-runtime-host/runtime/piDurable/workbenchInputOrigin';

const refuse = (reason: string): never => {
  throw new Error(`native-profile-source-${reason}`);
};
const positive = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

/** Dedicated append evidence remains the authority for this source transition. */
export function qualifyNativeProfileAppendSource(
  operand: PiNativeAuthorProfileAutoOperand,
  value: unknown,
) {
  if (
    !isPlainObject(value) ||
    value.writer !== 'appendAuthorProfileNote' ||
    value.filePath !== operand.target.profilePath ||
    value.acceptedAtMs !== operand.atMs ||
    nativeSourceHash(value.target) !== nativeSourceHash(operand.target) ||
    value.noteHash !== createHash('sha256').update(operand.note).digest('hex') ||
    typeof value.postFileHash !== 'string' ||
    !/^[a-f0-9]{64}$/.test(value.postFileHash) ||
    (value.beforeFileHash !== null &&
      (typeof value.beforeFileHash !== 'string' || !/^[a-f0-9]{64}$/.test(value.beforeFileHash)))
  )
    return refuse('append-evidence-invalid');
  const mutation = nativeChapterSourceMutationSchema.parse(value.sourceMutation);
  const target: unknown = mutation.targets[0];
  if (
    mutation.targets.length !== 1 ||
    !isPlainObject(target) ||
    target.kind !== 'author-profile' ||
    target.targetSha256 !== nativeSourceHash(operand.target) ||
    !isPlainObject(target.before) ||
    !isPlainObject(target.after) ||
    target.before.sha256 !== value.beforeFileHash ||
    target.after.sha256 !== value.postFileHash
  )
    return refuse('append-transition-mismatch');
  return mutation;
}

/** Read only already committed append facts. This never grants, appends or settles. */
export function readNativeProfileSourceReceiptInTx(
  tx: BetterSqliteTransactionContext,
  input: {
    producer: NativeToolProducer;
    operand: PiNativeAuthorProfileAutoOperand;
    binding: unknown;
    occurrence: {
      occurrence_key: string;
      status: string;
      evidence_json: string | null;
      result_json: string | null;
    };
  },
): PiNativeChapterSourceMutationReceipt {
  const { producer, operand, occurrence } = input;
  if (
    producer.role !== 'author-profile-auto' ||
    producer.toolId !== 'author_profile_update' ||
    !producer.toolOccurrence ||
    !isPlainObject(producer.profileAutoSource) ||
    producer.profileAutoSource.bindingHash !== nativeSourceHash(input.binding)
  )
    return refuse('original-binding-mismatch');
  const source = producer.profileAutoSource.witness;
  const live =
    isPlainObject(source) && isPlainObject(source.liveProducer) ? source.liveProducer : undefined;
  if (
    !isPlainObject(source) ||
    !live ||
    !positive(live.taskId) ||
    !positive(live.toolTaskId) ||
    !positive(live.submissionId) ||
    !isPlainObject(input.binding) ||
    !isPlainObject(input.binding.authority) ||
    !isPlainObject(source.authority) ||
    !isPlainObject(source.block) ||
    !isPlainObject(input.binding.runBudget) ||
    !sameRunBudgetBindingBlock(source.block as never, input.binding.runBudget as never) ||
    nativeSourceHash(source.authority) !== nativeSourceHash(input.binding.authority)
  )
    return refuse('original-witness-mismatch');
  const occurrenceRef = parseNativeLiveToolOccurrence(producer.toolOccurrence);
  const read = (table: 'submissions' | 'entries' | 'tasks', id: number): unknown =>
    JSON.parse(
      tx.getSync<{ record: string }>(`SELECT record FROM ${table} WHERE id=?`, id)?.record ??
        'null',
    );
  const submission = read('submissions', live.submissionId),
    assistant = read('entries', Number(occurrenceRef.sourceMessageId.slice(3)));
  const generation = read('tasks', live.taskId),
    tool = read('tasks', live.toolTaskId);
  const inputEntry =
    isPlainObject(submission) && positive(submission.entry)
      ? read('entries', submission.entry)
      : undefined;
  if (
    !isPlainObject(submission) ||
    submission.type !== 'input' ||
    String(submission.conversationId) !== producer.conversationId ||
    submission.requestId !== producer.operation.originalRequestId ||
    !['placed', 'done', 'unanswered'].includes(String(submission.status)) ||
    !isPlainObject(inputEntry) ||
    inputEntry.kind !== 'pi.user' ||
    inputEntry.id !== submission.entry ||
    String(inputEntry.conversationId) !== producer.conversationId ||
    !isPlainObject(assistant) ||
    assistant.kind !== 'pi.assistant' ||
    assistant.byTaskId !== live.taskId ||
    String(assistant.conversationId) !== producer.conversationId ||
    !Array.isArray(assistant.model) ||
    assistant.model.length !== 1 ||
    !isPlainObject(assistant.model[0]) ||
    assistant.model[0].role !== 'assistant' ||
    !Array.isArray(assistant.model[0].content) ||
    !isPlainObject(generation) ||
    generation.kind !== 'pi.generation' ||
    generation.id !== live.taskId ||
    String(generation.conversationId) !== producer.conversationId ||
    generation.abortRequested !== false ||
    !isPlainObject(tool) ||
    tool.kind !== 'pi.tool' ||
    tool.id !== live.toolTaskId ||
    tool.owner !== generation.id ||
    String(tool.conversationId) !== producer.conversationId ||
    !isPlainObject(tool.input) ||
    tool.input.assistant !== assistant.id ||
    tool.input.callId !== occurrenceRef.callId
  )
    return refuse('native-history-mismatch');
  // Task memos retire at completion. The gateway committed the qualified input
  // hashes and finite hold before physical I/O; re-read those facts, including
  // the committed CLI alias when its physical task differs from this assistant.
  const message = assistant.model[0];
  const aliases = Array.isArray(message.diagnostics)
    ? message.diagnostics.filter(
        (value) => isPlainObject(value) && value.type === 'closure.external-usage',
      )
    : [];
  if (aliases.length > 1) return refuse('native-input-alias-mismatch');
  const selected =
    isPlainObject(aliases[0]) && isPlainObject(aliases[0].details)
      ? aliases[0].details.invocationAttemptId
      : undefined;
  if (aliases.length && typeof selected !== 'string') return refuse('native-input-alias-mismatch');
  type Attempt = {
    conversation_id: string;
    task_id: string;
    actor: string;
    model_provider: string;
    model_id: string;
    outcome_json: string | null;
  };
  const rows =
    typeof selected === 'string'
      ? tx.allSync<Attempt>(
          "SELECT conversation_id,task_id,actor,model_provider,model_id,outcome_json FROM closure_pi_attempts WHERE attempt_id=? AND phase='generation' AND status IN ('settled','dispatching','unknown')",
          selected,
        )
      : tx.allSync<Attempt>(
          "SELECT conversation_id,task_id,actor,model_provider,model_id,outcome_json FROM closure_pi_attempts WHERE task_id=? AND phase='generation' AND status IN ('settled','dispatching','unknown') LIMIT 129",
          String(generation.id),
        );
  if (!rows.length || rows.length > 128) return refuse('native-input-window-unavailable');
  for (const row of rows) {
    const facts: unknown = JSON.parse(row.outcome_json ?? 'null');
    const hold = isPlainObject(facts) ? parseAttemptRunBudgetHold(facts.runBudget) : undefined;
    const model = source.authority.model;
    if (
      row.conversation_id !== producer.conversationId ||
      row.actor !== source.authority.actor ||
      !isPlainObject(model) ||
      row.model_provider !== model.provider ||
      row.model_id !== model.modelId ||
      !hold ||
      hold.budgetRef !== source.block.budgetRef ||
      hold.ceilingTokens !== source.block.ceilingTokens ||
      !isPlainObject(facts)
    )
      return refuse('native-input-attempt-mismatch');
    if (
      row.task_id !== String(generation.id) &&
      (!isPlainObject(facts.cliInvocation) ||
        facts.cliInvocation.version !== 1 ||
        facts.cliInvocation.taskId !== row.task_id ||
        facts.cliInvocation.originalRequestId !== producer.operation.originalRequestId)
    )
      return refuse('native-input-alias-mismatch');
    if (live.workbenchInputs !== undefined) {
      const origin = readWorkbenchInputOrigin(tx, {
        conversationId: producer.conversationId,
        taskId: row.task_id,
        originalRequestId: producer.operation.originalRequestId,
        candidate: facts.workbenchInputOrigin,
        projectPath: producer.operation.projectPath,
      });
      if (
        facts.nativeInputOrigin !== undefined ||
        !origin ||
        nativeSourceHash(
          origin.inputs.map(({ submissionId, entryId, entryHash }) => ({
            submissionId,
            entryId,
            entryHash,
          })),
        ) !== nativeSourceHash(live.workbenchInputs)
      )
        return refuse('native-input-origin-mismatch');
    } else {
      const origin = facts.nativeInputOrigin;
      if (
        facts.workbenchInputOrigin !== undefined ||
        !isPlainObject(origin) ||
        origin.version !== 1 ||
        origin.conversationId !== producer.conversationId ||
        origin.taskId !== row.task_id ||
        origin.requestId !== producer.operation.originalRequestId ||
        origin.submissionId !== submission.id ||
        origin.inputEntryId !== inputEntry.id ||
        origin.bindingHash !== nativeSourceHash(input.binding) ||
        origin.inputEntryHash !== nativeSourceHash(inputEntry)
      )
        return refuse('native-input-origin-mismatch');
    }
  }
  const calls = assistant.model[0].content.filter(
    (part) => isPlainObject(part) && part.type === 'toolCall',
  );
  const call = calls[occurrenceRef.callIndex];
  if (
    calls.length > 128 ||
    calls.length !== live.callCount ||
    !isPlainObject(call) ||
    call.id !== occurrenceRef.callId ||
    call.name !== 'author_profile_update' ||
    !isPlainObject(call.arguments) ||
    nativeSourceHash(call.arguments) !== live.callArgumentsHash ||
    live.paramsHash !== live.callArgumentsHash ||
    typeof call.arguments.note !== 'string' ||
    sanitizeProfileNoteLines(call.arguments.note.trim()) !== operand.note
  )
    return refuse('native-call-mismatch');
  if (occurrence.status !== 'confirmed') return refuse('occurrence-unsettled');
  const evidence = JSON.parse(occurrence.evidence_json ?? 'null'),
    result = JSON.parse(occurrence.result_json ?? 'null');
  if (
    !isPlainObject(evidence) ||
    evidence.kind !== 'native-author-profile-append' ||
    evidence.version !== 1 ||
    nativeSourceHash(evidence.operation) !== nativeSourceHash(producer.operation) ||
    evidence.occurrenceKey !== occurrence.occurrence_key ||
    evidence.toolId !== producer.toolId ||
    evidence.paramsHash !== producer.paramsHash ||
    evidence.manifestRevision !== producer.manifestRevision ||
    !isPlainObject(result) ||
    !isPlainObject(result.metadata) ||
    result.metadata.ok !== true ||
    result.metadata.applied !== true ||
    nativeSourceHash(result.metadata.profileReceipt) !== nativeSourceHash(evidence.append)
  )
    return refuse('dedicated-receipt-mismatch');
  const mutation = qualifyNativeProfileAppendSource(operand, evidence.append);
  return {
    kind: 'native-chapter-source-mutation',
    version: 1,
    operation: producer.operation,
    occurrenceKey: occurrence.occurrence_key,
    toolId: producer.toolId,
    paramsHash: producer.paramsHash,
    manifestRevision: producer.manifestRevision,
    mutation,
  };
}
