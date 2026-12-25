import { isCliProtocol } from '@closure/shared-contracts';
import { canonicalJsonHash } from '../../core/storeRuntimeCore';
import { cliCompletionTextHash, cliProviderCompletionSchema } from './cliProviderCompletion';
import { externalTargetMatchesSelection } from './externalInvocationFacts';
import { readExternalNativeCompletion } from './nativeCompletionFacts';
import { stripSummaryEnvelope } from './compaction';
import { isPlainObject } from './runBudget';
import type { BetterSqliteTransactionContext } from './sqliteAdapter';
import type { ResearchSummaryAttempt } from './nativeResearchSummaryOrigin';

const hash = (value: unknown) => canonicalJsonHash(value as never);
const object = (value: unknown): Record<string, unknown> => {
  if (!isPlainObject(value)) throw new Error('cli-telemetry-invalid-object');
  return value;
};
const parse = (value: string | undefined | null) => object(JSON.parse(value ?? 'null'));
export type CliTelemetryReader = Pick<BetterSqliteTransactionContext, 'getSync' | 'allSync'>;

/** Read-only classification, never authority, reconciliation, or a reservation release. */
export function isAcceptedCliTelemetryCompletion(
  reader: CliTelemetryReader,
  row: ResearchSummaryAttempt & { summary_text_sha256?: string | null; usage_json?: string | null },
  expected: { actor: string; projectPath: string; originalRequestId: string },
): boolean {
  try {
    const outcome = parse(row.outcome_json),
      invocation = object(outcome.cliInvocation);
    if (
      row.status !== 'unknown' ||
      outcome.cliUsageComplete !== false ||
      invocation.version !== 1 ||
      invocation.originalRequestId !== expected.originalRequestId ||
      invocation.taskId !== row.task_id
    )
      return false;
    const fact = cliProviderCompletionSchema.parse(outcome.cliProviderCompletion);
    if (
      fact.attemptId !== row.attempt_id ||
      fact.conversationId !== row.conversation_id ||
      fact.taskId !== row.task_id ||
      fact.phase !== row.phase ||
      fact.ordinal !== row.carrier_attempt ||
      fact.actor !== row.actor ||
      fact.actor !== expected.actor ||
      fact.originalRequestId !== expected.originalRequestId ||
      fact.model.provider !== row.model_provider ||
      fact.model.modelId !== row.model_id
    )
      return false;
    const binding = parse(
      reader.getSync<{ binding_json: string }>(
        'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
        row.conversation_id,
        fact.originalRequestId,
      )?.binding_json,
    );
    const authority = object(binding.authority),
      revisions = object(authority.revisions);
    const controls = JSON.parse(String(revisions['closure.turn-controls'] ?? 'null')) as unknown;
    const target = invocation.target;
    if (
      binding.conversationId !== row.conversation_id ||
      binding.requestId !== fact.originalRequestId ||
      authority.actor !== expected.actor ||
      authority.projectPath !== expected.projectPath ||
      hash(authority.model) !== hash(fact.model) ||
      hash(binding) !== fact.bindingHash ||
      !externalTargetMatchesSelection(target, controls) ||
      !isCliProtocol(target.protocol) ||
      target.executionSource === undefined ||
      hash(target) !== fact.targetHash
    )
      return false;
    // Completion is proved by the exact native operation below. Old deadlines,
    // invalid reservations and unknown costs remain telemetry, not authority.
    if (fact.completedAtMs < row.admitted_at_ms) return false;
    const task = parse(
      reader.getSync<{ record: string }>('SELECT record FROM tasks WHERE id=?', Number(row.task_id))
        ?.record,
    );
    if (
      String(task.id) !== row.task_id ||
      String(task.conversationId) !== row.conversation_id ||
      task.abortRequested !== false ||
      task.kind !== (row.phase === 'generation' ? 'pi.generation' : 'pi.compaction')
    )
      return false;
    if (fact.phase === 'generation') {
      const accepted = readExternalNativeCompletion(reader, {
        attemptId: row.attempt_id,
        conversationId: row.conversation_id,
        originalRequestId: fact.originalRequestId,
        outcome,
      });
      if (!accepted) return false;
      const answer = parse(
        reader.getSync<{ record: string }>(
          'SELECT record FROM entries WHERE id=?',
          Number(accepted.answerEntryId),
        )?.record,
      );
      const message = object((answer.model as unknown[])[0]);
      if (
        !Array.isArray(message.content) ||
        !['stop', 'length'].includes(String(message.stopReason)) ||
        message.content.some(
          (part) => !isPlainObject(part) || !['text', 'thinking'].includes(String(part.type)),
        )
      )
        return false;
      const text = message.content
        .filter((part) => isPlainObject(part) && part.type === 'text')
        .map((part) => object(part).text);
      if (
        !text.every((part) => typeof part === 'string') ||
        cliCompletionTextHash(text.join('')) !== fact.textSha256
      )
        return false;
      if (fact.reasoningSha256 !== undefined) {
        const reasoning = message.content
          .filter((part) => isPlainObject(part) && part.type === 'thinking')
          .map((part) => object(part).thinking);
        if (
          !reasoning.every((part) => typeof part === 'string') ||
          cliCompletionTextHash(reasoning.join('')) !== fact.reasoningSha256
        )
          return false;
      }
      return true;
    }
    if (fact.phase !== 'compaction-summary') return false;
    const state = object(task.state),
      terminal = object(state.outcome),
      result = object(terminal.result);
    if (state.status !== 'terminal' || terminal.status !== 'completed') return false;
    const entryId =
      result.entryId ??
      (typeof result.submissionId === 'number'
        ? parse(
            reader.getSync<{ record: string }>(
              'SELECT record FROM submissions WHERE id=?',
              result.submissionId,
            )?.record,
          ).entry
        : undefined);
    if (!Number.isSafeInteger(entryId)) return false;
    const placements = reader.allSync<{
      attempt_id: string;
      first_kept: string;
      source_entry_ids_json: string;
      summary_sha256: string;
    }>(
      'SELECT * FROM closure_pi_compaction WHERE conversation_id=? AND summary_entry_id=?',
      row.conversation_id,
      String(entryId),
    );
    if (
      placements.length !== 1 ||
      placements[0].attempt_id !== row.attempt_id ||
      placements[0].first_kept !== row.first_kept ||
      row.summary_text_sha256 !== fact.summaryTextSha256
    )
      return false;
    const origin = object(outcome.nativeResearchSummaryOrigin),
      coverage = object(origin.coverage);
    if (hash(JSON.parse(placements[0].source_entry_ids_json)) !== hash(coverage.entryIds))
      return false;
    const entry = parse(
      reader.getSync<{ record: string }>(
        'SELECT record FROM entries WHERE id=? AND conversation_id=?',
        Number(entryId),
        Number(row.conversation_id),
      )?.record,
    );
    if (
      entry.id !== entryId ||
      entry.kind !== 'pi.compaction' ||
      entry.head !== Number(row.first_kept) ||
      !Array.isArray(entry.model) ||
      entry.model.length !== 1
    )
      return false;
    const message = object(entry.model[0]);
    if (message.role !== 'user' || !Array.isArray(message.content) || message.content.length !== 1)
      return false;
    const part = object(message.content[0]);
    if (
      part.type !== 'text' ||
      typeof part.text !== 'string' ||
      cliCompletionTextHash(part.text) !== placements[0].summary_sha256
    )
      return false;
    const inner = stripSummaryEnvelope(part.text);
    return (
      inner !== undefined &&
      inner.trim().length > 0 &&
      cliCompletionTextHash(inner) === fact.summaryTextSha256
    );
  } catch {
    return false;
  }
}
