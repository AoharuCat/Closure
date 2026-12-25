import type { Message, ToolCall } from '@earendil-works/pi-ai';
import type { Json, PiInvocationCarrier, PiNativeToolCall } from '@closure/shared-contracts';
import { canonicalJsonHash } from '../../../core/storeRuntimeCore';
import {
  EXTERNAL_USAGE,
  type NativeHttpBoundaryReceipt,
  type NativeToolResultReceipt,
  type NativeToolSourceExpectation,
  type NativeToolSourceFact,
} from '../../cliBridge/nativeExternalTurn';
import type { ClosurePiAuthority } from '../authority';
import {
  externalAuthorityMatches,
  externalAuthorityRowMatches,
} from '../externalAuthoritySnapshot';
import {
  externalTargetMatchesSelection,
  hasHttpInvocationHardLimits,
} from '../externalInvocationFacts';
import { LIVE_TOOL_ORIGIN_SCAN_LIMIT } from '../nativeOriginalRequestWitness';
import { PREPARATION_ORIGIN_MEMO } from '../nativePreparationWitness';
import { isPlainObject } from '../runBudget';
import type { BetterSqliteTransactionContext } from '../sqliteAdapter';
import { assertWorkbenchExecutionSuccessor } from '../workbenchExecutionSuccessor';
import {
  assertNativeToolLoadoutDelta,
  assertWorkbenchExternalSuccessor,
  readWorkbenchExternalSuccessorWindow,
} from '../workbenchExternalSuccessor';
import { captureWorkbenchInputOrigin, readWorkbenchInputOrigin } from '../workbenchInputOrigin';
import type { ProjectHostState } from './typesAndGuards';
export const TURN_CONTROLS_REVISION = 'closure.turn-controls';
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

/** Read-only proof of a new native generation after one settled HTTP tool batch. */
export function assertNativeHttpSuccessorInTx(
  tx: BetterSqliteTransactionContext,
  host: ProjectHostState,
  input: {
    receipt: NativeHttpBoundaryReceipt;
    carrier: PiInvocationCarrier;
    messages: readonly Message[];
    conversationId: string;
    requestId: string;
    actor: string;
    projectPath: string;
  },
): void {
  const refuse = (reason: string): never => {
    throw new Error(`native-http-successor-${reason}`);
  };
  const parse = (text: string | null | undefined): unknown => {
    try {
      return JSON.parse(text ?? 'null');
    } catch {
      return refuse('record-corrupt');
    }
  };
  const same = (a: unknown, b: unknown) =>
    canonicalJsonHash(a as Json) === canonicalJsonHash(b as Json);
  const { receipt, carrier, conversationId } = input,
    previous = receipt.carrier;
  if (
    carrier.phase !== 'generation' ||
    previous.phase !== 'generation' ||
    carrier.task === previous.task ||
    carrier.conversationId !== conversationId ||
    previous.conversationId !== conversationId ||
    !same(carrier.model, previous.model) ||
    !Number.isSafeInteger(Number(carrier.cutoff)) ||
    Number(carrier.cutoff) < 1 ||
    !hasHttpInvocationHardLimits(receipt.target)
  )
    return refuse('carrier-mismatch');
  const original = host.externalOwnerAuthority.get(conversationId);
  const row = tx.getSync(
    'SELECT * FROM closure_pi_authority WHERE scope=? AND scope_id=?',
    'conversation',
    conversationId,
  );
  const current = host.runtime.authority.adjudicateInTx(tx, 'conversation', conversationId, {
    actor: input.actor,
    expectedProjectPath: input.projectPath,
    expectedModel: carrier.model,
  });
  if (!original || !externalAuthorityRowMatches(original, row) || !current.ok)
    return refuse('authority-drift');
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
    usage_json: string | null;
    outcome_json: string | null;
  }>('SELECT * FROM closure_pi_attempts WHERE attempt_id=?', receipt.attemptId);
  if (
    !attempt ||
    attempt.conversation_id !== conversationId ||
    attempt.task_id !== previous.task ||
    attempt.phase !== previous.phase ||
    attempt.carrier_attempt !== previous.attempt ||
    attempt.actor !== input.actor ||
    attempt.model_provider !== previous.model.provider ||
    attempt.model_id !== previous.model.modelId ||
    (attempt.cutoff ?? undefined) !== previous.cutoff ||
    attempt.settled_at_ms === null ||
    attempt.status !== (receipt.usageComplete ? 'settled' : 'unknown') ||
    !same(parse(attempt.usage_json), receipt.usage ?? null)
  )
    return refuse('settlement-unavailable');
  const outcome = parse(attempt.outcome_json),
    controls = parse(current.binding.revisions[TURN_CONTROLS_REVISION]);
  if (
    !isPlainObject(outcome) ||
    !isPlainObject(outcome.cliInvocation) ||
    outcome.cliInvocation.version !== 1 ||
    outcome.cliInvocation.taskId !== previous.task ||
    !isPlainObject(controls) ||
    outcome.cliInvocation.originalRequestId !== controls.originRequestId ||
    !same(outcome.cliInvocation.target, receipt.target) ||
    !externalTargetMatchesSelection(receipt.target, controls) ||
    !externalAuthorityMatches(outcome.externalAuthoritySnapshot, current.binding)
  )
    return refuse('original-attempt-mismatch');
  const bindingJson = tx.getSync<{ binding_json: string }>(
    'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
    conversationId,
    input.requestId,
  )?.binding_json;
  const oldTask = parse(
    tx.getSync<{ record: string }>('SELECT record FROM tasks WHERE id=?', Number(previous.task))
      ?.record,
  );
  const nextTask = parse(
    tx.getSync<{ record: string }>('SELECT record FROM tasks WHERE id=?', Number(carrier.task))
      ?.record,
  );
  if (
    !isPlainObject(oldTask) ||
    oldTask.kind !== 'pi.generation' ||
    String(oldTask.id) !== previous.task ||
    String(oldTask.conversationId) !== conversationId ||
    oldTask.abortRequested !== false ||
    !isPlainObject(oldTask.state) ||
    oldTask.state.status !== 'terminal' ||
    !isPlainObject(oldTask.state.outcome) ||
    oldTask.state.outcome.status !== 'completed' ||
    !isPlainObject(oldTask.state.outcome.result) ||
    !Number.isSafeInteger(oldTask.state.outcome.result.entryId)
  )
    return refuse('previous-task-unavailable');
  if (
    !isPlainObject(nextTask) ||
    nextTask.kind !== 'pi.generation' ||
    String(nextTask.id) !== carrier.task ||
    String(nextTask.conversationId) !== conversationId ||
    nextTask.abortRequested !== false ||
    !isPlainObject(nextTask.state) ||
    nextTask.state.status !== 'running' ||
    !isPlainObject(nextTask.state.checkpoint) ||
    nextTask.state.checkpoint.phase !== 'request' ||
    nextTask.state.checkpoint.attempt !== carrier.attempt ||
    nextTask.state.checkpoint.cutoff !== Number(carrier.cutoff)
  )
    return refuse('current-task-unavailable');
  const oldWorkbench =
    outcome.workbenchInputOrigin === undefined
      ? undefined
      : readWorkbenchInputOrigin(tx, {
          conversationId,
          taskId: previous.task,
          originalRequestId: input.requestId,
          candidate: outcome.workbenchInputOrigin,
          projectPath: input.projectPath,
        });
  if (outcome.workbenchInputOrigin !== undefined && !oldWorkbench)
    return refuse('original-workbench-input-unavailable');
  const rootSubmission = parse(
    tx.getSync<{ record: string }>(
      'SELECT record FROM submissions WHERE conversation_id=? AND request_id=?',
      Number(conversationId),
      input.requestId,
    )?.record,
  );
  const oldMemo = oldWorkbench
    ? {
        version: 1,
        conversationId,
        taskId: previous.task,
        requestId: input.requestId,
        submissionId: isPlainObject(rootSubmission) ? rootSubmission.id : undefined,
        inputEntryId: oldWorkbench.rootEntryId,
        bindingHash: oldWorkbench.bindingHash,
        inputEntryHash: oldWorkbench.rootEntryHash,
      }
    : outcome.nativeInputOrigin;
  const retainedMemo = isPlainObject(oldTask.memos)
    ? oldTask.memos[PREPARATION_ORIGIN_MEMO]
    : undefined;
  const nextMemo = isPlainObject(nextTask.memos)
    ? nextTask.memos[PREPARATION_ORIGIN_MEMO]
    : undefined;
  const nextWorkbench =
    isPlainObject(nextMemo) && nextMemo.kind === 'generic'
      ? captureWorkbenchInputOrigin(tx, {
          conversationId,
          taskId: carrier.task,
          originalRequestId: input.requestId,
          memo: nextMemo,
          cutoff: Number(carrier.cutoff),
          projectPath: input.projectPath,
        })
      : undefined;
  if (
    !isPlainObject(oldMemo) ||
    !isPlainObject(nextMemo) ||
    oldMemo.version !== 1 ||
    nextMemo.version !== 1 ||
    oldMemo.kind !== undefined ||
    (nextMemo.kind !== undefined && !nextWorkbench) ||
    oldMemo.conversationId !== conversationId ||
    String(nextMemo.conversationId) !== conversationId ||
    oldMemo.taskId !== previous.task ||
    String(nextMemo.taskId) !== carrier.task ||
    oldMemo.requestId !== input.requestId ||
    (!nextWorkbench && nextMemo.requestId !== input.requestId) ||
    !Number.isSafeInteger(oldMemo.submissionId) ||
    Number(oldMemo.submissionId) < 1 ||
    !Number.isSafeInteger(oldMemo.inputEntryId) ||
    Number(oldMemo.inputEntryId) < 1 ||
    (nextWorkbench
      ? nextWorkbench.rootEntryId !== oldMemo.inputEntryId ||
        nextWorkbench.rootEntryHash !== oldMemo.inputEntryHash ||
        nextWorkbench.bindingHash !== oldMemo.bindingHash
      : oldMemo.submissionId !== nextMemo.submissionId ||
        oldMemo.inputEntryId !== nextMemo.inputEntryId)
  )
    return refuse('original-input-mismatch');
  if (
    retainedMemo !== undefined &&
    (oldWorkbench
      ? !isPlainObject(retainedMemo) ||
        retainedMemo.kind !== 'generic' ||
        !same(
          retainedMemo.inputs,
          oldWorkbench.inputs.map((item) => item.submissionId),
        )
      : !same(retainedMemo, {
          version: 1,
          conversationId: Number(conversationId),
          taskId: Number(previous.task),
          requestId: oldMemo.requestId,
          submissionId: oldMemo.submissionId,
          inputEntryId: oldMemo.inputEntryId,
        }))
  )
    return refuse('original-input-mismatch');
  const submission = parse(
    tx.getSync<{ record: string }>(
      'SELECT record FROM submissions WHERE id=?',
      Number(oldMemo.submissionId),
    )?.record,
  );
  const user = parse(
    tx.getSync<{ record: string }>(
      'SELECT record FROM entries WHERE id=?',
      Number(oldMemo.inputEntryId),
    )?.record,
  );
  if (
    !isPlainObject(submission) ||
    submission.type !== 'input' ||
    (submission.status !== 'placed' &&
      (!(oldWorkbench || nextWorkbench) || submission.status !== 'done')) ||
    (submission.answer !== undefined && !(oldWorkbench || nextWorkbench)) ||
    String(submission.conversationId) !== conversationId ||
    submission.requestId !== input.requestId ||
    submission.entry !== oldMemo.inputEntryId ||
    !isPlainObject(user) ||
    user.id !== oldMemo.inputEntryId ||
    user.kind !== 'pi.user' ||
    String(user.conversationId) !== conversationId ||
    typeof oldMemo.bindingHash !== 'string' ||
    !/^[0-9a-f]{64}$/.test(oldMemo.bindingHash) ||
    canonicalJsonHash(parse(bindingJson) as Json) !== oldMemo.bindingHash ||
    typeof oldMemo.inputEntryHash !== 'string' ||
    !/^[0-9a-f]{64}$/.test(oldMemo.inputEntryHash) ||
    canonicalJsonHash(user as Json) !== oldMemo.inputEntryHash
  )
    return refuse('original-input-unavailable');
  const assistantId = Number(oldTask.state.outcome.result.entryId);
  const assistant = parse(
    tx.getSync<{ record: string }>('SELECT record FROM entries WHERE id=?', assistantId)?.record,
  );
  if (
    !isPlainObject(assistant) ||
    assistant.kind !== 'pi.assistant' ||
    String(assistant.byTaskId) !== previous.task ||
    String(assistant.conversationId) !== conversationId ||
    !Array.isArray(assistant.model) ||
    assistant.model.length !== 1 ||
    !same(assistant.model[0], receipt.assistant)
  )
    return refuse('assistant-mismatch');
  const calls = receipt.assistant.content.filter(
    (part): part is ToolCall => part.type === 'toolCall',
  );
  if (
    calls.length > LIVE_TOOL_ORIGIN_SCAN_LIMIT ||
    new Set(calls.map((call) => call.id)).size !== calls.length ||
    receipt.kind !== (calls.length ? 'tool-batch' : 'final')
  )
    return refuse('batch-invalid');
  const taskRows = tx.allSync<{ record: string }>(
    `SELECT record FROM tasks WHERE conversation_id=? AND json_extract(record,'$.owner')=? AND json_extract(record,'$.kind')='pi.tool' LIMIT ${LIVE_TOOL_ORIGIN_SCAN_LIMIT + 1}`,
    Number(conversationId),
    Number(previous.task),
  );
  const entryRows = readWorkbenchExternalSuccessorWindow(
    tx,
    conversationId,
    assistantId,
    Number(carrier.cutoff),
  );
  const hasSupplements = entryRows.some((row) => {
    const entry = parse(row.record);
    return isPlainObject(entry) && entry.kind === 'closure.workbench-input';
  });
  if (taskRows.length !== calls.length || (!hasSupplements && !calls.length))
    return refuse('batch-incomplete');
  if (hasSupplements) {
    if (!nextWorkbench) return refuse('supplement-provenance-unavailable');
    assertWorkbenchExternalSuccessor(tx, {
      boundary: { ...receipt, originalCarrier: previous, pendingTools: calls.length > 0 },
      carrier,
      messages: input.messages,
      expectedTools:
        host.toolVisibility.get(conversationId)?.preparedTask === carrier.task
          ? host.toolVisibility.get(conversationId)!.selection
          : undefined,
      live: {
        taskId: Number(carrier.task),
        inputs: nextWorkbench.inputs.map((item) => item.submissionId),
      },
      projectPath: input.projectPath,
      originalRequestId: input.requestId,
    });
    assertWorkbenchExecutionSuccessor(tx, {
      rows: entryRows.filter(
        (row) => (parse(row.record) as { kind?: string }).kind !== 'closure.workbench-input',
      ),
      calls,
      conversationId,
      originalRequestId: input.requestId,
      projectPath: input.projectPath,
      authority: host.runtime.authority.readWorkbenchInTx(tx, conversationId),
      supplement: {
        origin: nextWorkbench,
        taskId: carrier.task,
        afterEntryId: assistantId,
        cutoff: Number(carrier.cutoff),
      },
    });
    return;
  }
  const tools = taskRows.map((record) => parse(record.record)),
    entries = entryRows.map((record) => parse(record.record));
  if (
    entries.filter((entry) => isPlainObject(entry) && entry.kind === 'pi.tool-result').length !==
    calls.length
  )
    return refuse('batch-incomplete');
  for (const call of calls) {
    const matches = tools.filter(
      (tool) => isPlainObject(tool) && isPlainObject(tool.input) && tool.input.callId === call.id,
    );
    const results = entries.filter(
      (entry) =>
        isPlainObject(entry) &&
        Array.isArray(entry.model) &&
        entry.model.length === 1 &&
        isPlainObject(entry.model[0]) &&
        entry.model[0].toolCallId === call.id,
    );
    const tool = matches[0],
      entry = results[0];
    if (
      matches.length !== 1 ||
      results.length !== 1 ||
      !isPlainObject(tool) ||
      !isPlainObject(entry) ||
      tool.abortRequested !== false ||
      String(tool.owner) !== previous.task ||
      !isPlainObject(tool.input) ||
      tool.input.assistant !== assistantId ||
      !isPlainObject(tool.state) ||
      tool.state.status !== 'terminal' ||
      !isPlainObject(tool.state.outcome) ||
      !['completed', 'failed'].includes(String(tool.state.outcome.status)) ||
      !isPlainObject(tool.state.outcome.result) ||
      tool.state.outcome.result.entryId !== entry.id ||
      entry.kind !== 'pi.tool-result' ||
      entry.byTaskId !== tool.id ||
      !Array.isArray(entry.model) ||
      entry.model.length !== 1 ||
      !isPlainObject(entry.model[0]) ||
      entry.model[0].role !== 'toolResult' ||
      entry.model[0].toolName !== call.name ||
      typeof entry.model[0].isError !== 'boolean' ||
      (tool.state.outcome.status === 'failed' && entry.model[0].isError !== true)
    )
      return refuse('tool-result-mismatch');
  }
  assertWorkbenchExecutionSuccessor(tx, {
    rows: entryRows,
    calls,
    conversationId,
    originalRequestId: input.requestId,
    projectPath: input.projectPath,
    authority: host.runtime.authority.readWorkbenchInTx(tx, conversationId),
  });
  assertNativeToolLoadoutDelta({
    rows: entryRows,
    carrier,
    messages: input.messages,
    expectedTools:
      host.toolVisibility.get(conversationId)?.preparedTask === carrier.task
        ? host.toolVisibility.get(conversationId)!.selection
        : undefined,
  });
  const interveningInput = tx.getSync(
    "SELECT id FROM entries WHERE conversation_id=? AND id>? AND id<=? AND json_extract(record,'$.kind')='pi.user' LIMIT 1",
    Number(conversationId),
    Number(oldMemo.inputEntryId),
    Number(carrier.cutoff),
  );
  if (interveningInput) return refuse('intervening-input');
  let lastAssistant = input.messages.length - 1;
  while (lastAssistant >= 0 && input.messages[lastAssistant].role !== 'assistant') lastAssistant--;
  const suffix = [
    receipt.assistant,
    ...entries.flatMap((entry) => (entry as { model?: unknown[] }).model ?? []),
  ];
  if (!same(input.messages.slice(lastAssistant), suffix)) return refuse('context-batch-mismatch');
}

export interface AdmittedTurnFacts {
  inputRevision: number;
  providerId: string;
  modelId: string;
  role: string | undefined;
  media: readonly string[] | undefined;
  revisions: Record<string, string> | undefined;
  parentConversationId: string | undefined;
  originalCancelGeneration?: number;
  nativeParentGenerations?: readonly { conversationId: string; cancelGeneration: number }[];
}

export function evaluateAdmittedTurnFacts(input: {
  conversationId: string;
  facts: AdmittedTurnFacts;
  authority: Pick<ClosurePiAuthority, 'adjudicateMirror'>;
  actor: string;
  projectPath: string;
}): { ok: true } | { ok: false; reason: string } {
  const verdict = input.authority.adjudicateMirror('conversation', input.conversationId, {
    actor: input.actor,
    expectedProjectPath: input.projectPath,
    expectedInputRevision: input.facts.inputRevision,
    expectedModel: { provider: input.facts.providerId, modelId: input.facts.modelId },
    ...(input.facts.role !== undefined ? { expectedRole: input.facts.role } : {}),
    ...(input.facts.media !== undefined ? { requestedMedia: input.facts.media } : {}),
    ...(input.facts.revisions !== undefined ? { expectedRevisions: input.facts.revisions } : {}),
  });
  if (!verdict.ok) {
    return {
      ok: false,
      reason: `turn-${verdict.code}${verdict.detail ? `: ${verdict.detail}` : ''}`,
    };
  }
  if (
    input.facts.originalCancelGeneration !== undefined &&
    verdict.binding.cancelGeneration !== input.facts.originalCancelGeneration
  ) {
    return { ok: false, reason: 'turn-original-cancel-generation-mismatch' };
  }
  for (const original of input.facts.nativeParentGenerations ?? []) {
    const parent = input.authority.adjudicateMirror('conversation', original.conversationId, {
      actor: input.actor,
      expectedProjectPath: input.projectPath,
    });
    if (!parent.ok || parent.binding.cancelGeneration !== original.cancelGeneration) {
      return { ok: false, reason: 'turn-parent-cancel-generation-mismatch' };
    }
  }
  if (input.facts.parentConversationId !== undefined) {
    const parent = input.authority.adjudicateMirror(
      'conversation',
      input.facts.parentConversationId,
      {
        actor: input.actor,
        expectedProjectPath: input.projectPath,
      },
    );
    if (!parent.ok && parent.code === 'conversation-cancelled') {
      return {
        ok: false,
        reason: `turn-parent-cancelled: parent ${input.facts.parentConversationId} cancelled`,
      };
    }
  }
  return { ok: true };
}
