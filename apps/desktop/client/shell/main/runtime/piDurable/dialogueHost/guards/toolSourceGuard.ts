import type { Json, PiNativeToolCall } from '@closure/shared-contracts';
import type { ToolCall } from '@earendil-works/pi-ai';
import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';
import {
  EXTERNAL_USAGE,
  type NativeToolResultReceipt,
  type NativeToolSourceExpectation,
  type NativeToolSourceFact,
} from '@closure/pi-runtime-host/runtime/cliBridge/nativeExternalTurn';
import {
  externalAuthorityMatches,
  externalAuthorityRowMatches,
} from '@closure/pi-runtime-host/runtime/piDurable/externalAuthoritySnapshot';
import { externalTargetMatchesSelection } from '@closure/pi-runtime-host/runtime/piDurable/externalInvocationFacts';
import { LIVE_TOOL_ORIGIN_SCAN_LIMIT } from '@closure/pi-runtime-host/runtime/piDurable/nativeOriginalRequestWitness';
import { isPlainObject } from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import { type ProjectHostState, TURN_CONTROLS_REVISION } from '../types/internalHostState';

/** Re-read the executing claim, not merely an assistant with matching tool names. */
export function assertNativeToolSourceInTx(
  tx: BetterSqliteTransactionContext,
  host: ProjectHostState,
  input: {
    fact: NativeToolSourceFact;
    expected: NativeToolSourceExpectation;
    call: Pick<PiNativeToolCall, 'sourceMessageId' | 'callId' | 'callIndex' | 'toolName' | 'args'>;
    conversationId: string;
    actor: string;
    projectPath: string;
    finalized?: true;
  },
): NativeToolResultReceipt['message'] | undefined {
  const refuse = (reason: string): never => {
    throw new Error(`cli-native-tool-source-${reason}`);
  };
  const parse = (value: string | null | undefined): unknown => {
    try {
      return JSON.parse(value ?? 'null');
    } catch {
      return refuse('record-corrupt');
    }
  };
  const same = (a: unknown, b: unknown) =>
    a !== undefined &&
    b !== undefined &&
    canonicalJsonHash(a as Json) === canonicalJsonHash(b as Json);
  const { fact, expected, call, conversationId } = input;
  if (
    ![fact.toolTaskId, fact.assistantEntryId, fact.generationTaskId].every(
      (id) => /^[1-9][0-9]*$/.test(id) && Number.isSafeInteger(Number(id)),
    ) ||
    call.sourceMessageId !== `pi@${fact.assistantEntryId}` ||
    expected.carrier.phase !== 'generation' ||
    expected.carrier.conversationId !== conversationId ||
    fact.generationTaskId !== expected.carrier.task
  )
    return refuse('locator-mismatch');
  const current = host.runtime.authority.adjudicateInTx(tx, 'conversation', conversationId, {
    actor: input.actor,
    expectedProjectPath: input.projectPath,
    expectedModel: expected.carrier.model,
  });
  const original = host.externalOwnerAuthority.get(conversationId);
  const authorityRow = tx.getSync(
    'SELECT * FROM closure_pi_authority WHERE scope=? AND scope_id=?',
    'conversation',
    conversationId,
  );
  if (
    !current.ok ||
    !original ||
    !externalAuthorityRowMatches(original, authorityRow) ||
    !externalAuthorityMatches(original, current.binding)
  )
    return refuse('authority-drift');
  const tool = parse(
    tx.getSync<{ record: string }>('SELECT record FROM tasks WHERE id=?', Number(fact.toolTaskId))
      ?.record,
  );
  const generation = parse(
    tx.getSync<{ record: string }>(
      'SELECT record FROM tasks WHERE id=?',
      Number(fact.generationTaskId),
    )?.record,
  );
  const assistant = parse(
    tx.getSync<{ record: string }>(
      'SELECT record FROM entries WHERE id=?',
      Number(fact.assistantEntryId),
    )?.record,
  );
  if (
    !isPlainObject(tool) ||
    tool.kind !== 'pi.tool' ||
    String(tool.id) !== fact.toolTaskId ||
    String(tool.conversationId) !== conversationId ||
    tool.abortRequested !== false ||
    String(tool.owner) !== fact.generationTaskId ||
    !isPlainObject(tool.input) ||
    tool.input.assistant !== Number(fact.assistantEntryId) ||
    tool.input.callId !== call.callId ||
    !isPlainObject(tool.state)
  )
    return refuse('claim-mismatch');
  if (
    input.finalized
      ? tool.state.status !== 'terminal' ||
        !isPlainObject(tool.state.outcome) ||
        !['completed', 'failed'].includes(String(tool.state.outcome.status)) ||
        !isPlainObject(tool.state.outcome.result) ||
        !Number.isSafeInteger(tool.state.outcome.result.entryId)
      : tool.state.status !== 'running' ||
        !isPlainObject(tool.state.checkpoint) ||
        tool.state.checkpoint.phase !== 'execute' ||
        tool.state.checkpoint.replay !== 'unsafe' ||
        !same(tool.state.checkpoint.arguments, call.args)
  )
    return refuse('claim-mismatch');
  if (
    !isPlainObject(generation) ||
    generation.kind !== 'pi.generation' ||
    String(generation.id) !== fact.generationTaskId ||
    String(generation.conversationId) !== conversationId ||
    generation.abortRequested !== false ||
    !isPlainObject(generation.state)
  )
    return refuse('generation-mismatch');
  if (
    input.finalized
      ? generation.state.status !== 'terminal' ||
        !isPlainObject(generation.state.outcome) ||
        generation.state.outcome.status !== 'completed' ||
        !isPlainObject(generation.state.outcome.result) ||
        generation.state.outcome.result.entryId !== Number(fact.assistantEntryId)
      : generation.state.status !== 'waiting' ||
        !isPlainObject(generation.state.checkpoint) ||
        generation.state.checkpoint.phase !== 'tools' ||
        generation.state.checkpoint.assistant !== Number(fact.assistantEntryId) ||
        !Array.isArray(generation.state.checkpoint.tools) ||
        !generation.state.checkpoint.tools.includes(Number(fact.toolTaskId)) ||
        !Array.isArray(generation.state.on) ||
        !generation.state.on.includes(Number(fact.toolTaskId))
  )
    return refuse('generation-mismatch');
  if (
    !isPlainObject(assistant) ||
    assistant.kind !== 'pi.assistant' ||
    String(assistant.id) !== fact.assistantEntryId ||
    String(assistant.conversationId) !== conversationId ||
    String(assistant.byTaskId) !== fact.generationTaskId ||
    !Array.isArray(assistant.model) ||
    assistant.model.length !== 1 ||
    !same(assistant.model[0], expected.assistant)
  )
    return refuse('assistant-mismatch');
  const calls = expected.assistant.content.filter(
    (part): part is ToolCall => part.type === 'toolCall',
  );
  if (
    !calls.length ||
    calls.length > LIVE_TOOL_ORIGIN_SCAN_LIMIT ||
    new Set(calls.map((part) => part.id)).size !== calls.length ||
    !Number.isSafeInteger(call.callIndex) ||
    calls[call.callIndex!]?.id !== call.callId ||
    calls[call.callIndex!]?.name !== call.toolName
  )
    return refuse('batch-mismatch');
  const previous = expected.originalCarrier;
  const attempt = tx.getSync<{
    conversation_id: string;
    task_id: string;
    phase: string;
    carrier_attempt: number;
    actor: string;
    model_provider: string;
    model_id: string;
    status: string;
    cutoff: string | null;
    settled_at_ms: number | null;
    outcome_json: string | null;
  }>('SELECT * FROM closure_pi_attempts WHERE attempt_id=?', expected.attemptId);
  if (
    !attempt ||
    previous.phase !== 'generation' ||
    previous.conversationId !== conversationId ||
    attempt.conversation_id !== conversationId ||
    attempt.task_id !== previous.task ||
    attempt.phase !== previous.phase ||
    attempt.carrier_attempt !== previous.attempt ||
    attempt.actor !== input.actor ||
    attempt.model_provider !== previous.model.provider ||
    attempt.model_id !== previous.model.modelId ||
    (attempt.cutoff ?? undefined) !== previous.cutoff ||
    !same(previous.model, expected.carrier.model) ||
    (expected.kind === 'cli'
      ? attempt.status !== 'dispatching' &&
        !(input.finalized && attempt.status === 'unknown' && attempt.settled_at_ms !== null)
      : !['settled', 'unknown'].includes(attempt.status) || attempt.settled_at_ms === null)
  )
    return refuse('attempt-mismatch');
  const outcome = parse(attempt.outcome_json),
    controls = parse(current.binding.revisions[TURN_CONTROLS_REVISION]);
  if (
    !isPlainObject(outcome) ||
    !isPlainObject(outcome.cliInvocation) ||
    outcome.cliInvocation.taskId !== previous.task ||
    !isPlainObject(controls) ||
    outcome.cliInvocation.originalRequestId !== expected.originalRequestId ||
    controls.originRequestId !== expected.originalRequestId ||
    !same(outcome.cliInvocation.target, expected.target) ||
    !externalTargetMatchesSelection(expected.target, controls) ||
    !externalAuthorityMatches(outcome.externalAuthoritySnapshot, current.binding)
  )
    return refuse('original-mismatch');
  if (expected.kind === 'cli') {
    const diagnostics = expected.assistant.diagnostics?.filter(
      (item) => item.type === EXTERNAL_USAGE,
    );
    const details = diagnostics?.[0]?.details;
    if (
      diagnostics?.length !== 1 ||
      !isPlainObject(details) ||
      details.invocationAttemptId !== expected.attemptId ||
      details.assistantBatchId !== expected.batchId
    )
      return refuse('batch-mismatch');
  } else if (
    expected.batchId !== expected.attemptId ||
    previous.task !== expected.carrier.task ||
    previous.attempt !== expected.carrier.attempt ||
    previous.cutoff !== expected.carrier.cutoff
  )
    return refuse('attempt-mismatch');
  if (input.finalized) {
    const entryId = (tool.state.outcome as { result: { entryId: number } }).result.entryId;
    const entry = parse(
      tx.getSync<{ record: string }>('SELECT record FROM entries WHERE id=?', entryId)?.record,
    );
    const message =
      isPlainObject(entry) && Array.isArray(entry.model) && entry.model.length === 1
        ? entry.model[0]
        : undefined;
    if (
      !isPlainObject(entry) ||
      entry.id !== entryId ||
      entry.kind !== 'pi.tool-result' ||
      entry.byTaskId !== tool.id ||
      String(entry.conversationId) !== conversationId ||
      !isPlainObject(message) ||
      message.role !== 'toolResult' ||
      message.toolCallId !== call.callId ||
      message.toolName !== call.toolName ||
      !Array.isArray(message.content) ||
      typeof message.isError !== 'boolean' ||
      ((tool.state.outcome as { status: string }).status === 'failed' && message.isError !== true)
    )
      return refuse('result-mismatch');
    return message as unknown as NativeToolResultReceipt['message'];
  }
}
