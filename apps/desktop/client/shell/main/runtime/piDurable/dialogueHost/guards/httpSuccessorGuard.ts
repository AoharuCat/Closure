import type { Json, PiInvocationCarrier } from '@closure/shared-contracts';
import type { Message, ToolCall } from '@earendil-works/pi-ai';
import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';
import type { NativeHttpBoundaryReceipt } from '@closure/pi-runtime-host/runtime/cliBridge/nativeExternalTurn';
import {
  externalAuthorityMatches,
  externalAuthorityRowMatches,
} from '@closure/pi-runtime-host/runtime/piDurable/externalAuthoritySnapshot';
import {
  externalTargetMatchesSelection,
  hasHttpInvocationHardLimits,
} from '@closure/pi-runtime-host/runtime/piDurable/externalInvocationFacts';
import { LIVE_TOOL_ORIGIN_SCAN_LIMIT } from '@closure/pi-runtime-host/runtime/piDurable/nativeOriginalRequestWitness';
import { PREPARATION_ORIGIN_MEMO } from '@closure/pi-runtime-host/runtime/piDurable/nativePreparationWitness';
import { isPlainObject } from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import { assertWorkbenchExecutionSuccessor } from '@closure/pi-runtime-host/runtime/piDurable/workbenchExecutionSuccessor';
import {
  assertNativeToolLoadoutDelta,
  assertWorkbenchExternalSuccessor,
  readWorkbenchExternalSuccessorWindow,
} from '@closure/pi-runtime-host/runtime/piDurable/workbenchExternalSuccessor';
import { captureWorkbenchInputOrigin, readWorkbenchInputOrigin } from '@closure/pi-runtime-host/runtime/piDurable/workbenchInputOrigin';
import { type ProjectHostState, TURN_CONTROLS_REVISION } from '../types/internalHostState';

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
