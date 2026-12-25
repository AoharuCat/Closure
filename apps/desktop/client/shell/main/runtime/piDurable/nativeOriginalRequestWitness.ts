import { PiAdmissionAuthorityError } from './authority';
import { createHash } from 'node:crypto';
import { readWorkbenchInputOrigin, type WorkbenchInputOrigin } from './workbenchInputOrigin';
import type { BetterSqliteTransactionContext } from './sqliteAdapter';
import {
  isRetiredExternalInvocation,
  isStrictHttpFallbackHold,
  isTerminatedExternalChapterAttempt,
} from './externalInvocationFacts';
import type {
  GenerateFallbackEntry,
  ModelRef,
  PiAuthorityBinding,
  PiNativeGenerationControls,
  PiNativeLiveToolOccurrence,
  PiNativeThinkingLevel,
  PiRunBudgetBindingBlock,
} from '@closure/shared-contracts';
import {
  cliObservedBudgetSchema,
  cliExecutionSourceSchema,
  textGenerationRequestSchema,
} from '@closure/shared-contracts';
import type { GatewayModelHardLimits } from './modelsGateway';
import { resolveAssignmentProviderId } from './modelsGateway';
import {
  isPlainObject,
  readRunBudgetFromBindingJson,
  parseAttemptRunBudgetHold,
} from './runBudget';
import { PREPARATION_ORIGIN_MEMO } from './nativePreparationWitness';
import { JSON_COMPLETION_ALLOWANCE_REVISION } from './nativeJsonCompletion';
import { piNativeJsonCompletionAllowanceSchema } from '@closure/shared-contracts';
import { piNativeMarkdownOutputAllocationSchema } from '@closure/shared-contracts';
import { MARKDOWN_OUTPUT_ALLOCATION_REVISION } from './nativeMarkdownOutputAllocation';
import { canonicalJsonHash } from '../../core/storeRuntimeCore';
import {
  matchesNativeChapterContinuationWitness,
  type NativeChapterContinuationWitness,
} from './nativeChapterAuthorContinuation';

export interface NativeOriginalRequestWitness {
  readonly block: PiRunBudgetBindingBlock;
  readonly authority: Omit<PiAuthorityBinding, 'scope' | 'scopeId' | 'basisEpoch'>;
  readonly controlsText: string;
  readonly sourceRevisions: Record<string, string>;
  readonly outputCapTokens?: number;
  readonly validatedBound?: GatewayModelHardLimits;
  readonly cliBudget?: import('@closure/shared-contracts').CliObservedBudget;
  readonly thinkingLevel: PiNativeThinkingLevel | undefined;
  readonly generation: PiNativeGenerationControls | undefined;
  readonly fallbacks: readonly GenerateFallbackEntry[];
}

const refuse = (reason: string): never => {
  throw new Error(`native-one-shot-original-${reason}`);
};
const positive = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const assignmentWithoutCapOrLane = (provider: string): string =>
  provider.replace(/::bg(?=::|$)/g, '').replace(/::cap[0-9a-f]{8}(?=::|$)/g, '');

export const LIVE_TOOL_ORIGIN_SCAN_LIMIT = 128;

export function parseNativeLiveToolOccurrence(value: unknown): PiNativeLiveToolOccurrence {
  if (
    !isPlainObject(value) ||
    value.kind !== 'live-tool' ||
    Object.keys(value).some(
      (key) => !['kind', 'sourceMessageId', 'callId', 'callIndex', 'toolName'].includes(key),
    ) ||
    typeof value.sourceMessageId !== 'string' ||
    !/^pi@[1-9][0-9]*$/.test(value.sourceMessageId) ||
    !positive(Number(value.sourceMessageId.slice(3))) ||
    typeof value.callId !== 'string' ||
    !value.callId ||
    value.callId.length > 4096 ||
    typeof value.toolName !== 'string' ||
    !value.toolName ||
    value.toolName.length > 4096 ||
    !Number.isSafeInteger(value.callIndex) ||
    (value.callIndex as number) < 0 ||
    (value.callIndex as number) >= LIVE_TOOL_ORIGIN_SCAN_LIMIT
  )
    return refuse('live-reference-invalid');
  return Object.freeze({
    kind: 'live-tool',
    sourceMessageId: value.sourceMessageId,
    callId: value.callId,
    callIndex: value.callIndex as number,
    toolName: value.toolName,
  });
}

export interface NativeLiveToolProducer {
  readonly taskId: number;
  readonly toolTaskId: number;
  readonly submissionId: number;
  readonly callCount: number;
  readonly paramsHash?: string;
  readonly callArgumentsHash?: string;
  /** Exact accepted native inputs, only for the narrowly validated workbench continuation. */
  readonly workbenchInputs?: readonly {
    submissionId: number;
    entryId: number;
    entryHash: string;
  }[];
}

/** The waiting generation and its running owned tool retain the committed intent.
 *  This is also the synchronous physical recheck; it never infers a final answer. */
export function qualifyNativeLiveToolProducer(input: {
  conversationId: string;
  originalRequestId: string;
  occurrence: PiNativeLiveToolOccurrence;
  submission: unknown;
  inputEntry: unknown;
  assistant: unknown;
  generation: unknown;
  tools: readonly unknown[];
}): NativeLiveToolProducer {
  return qualifyNativeToolProducer(input, 'closure.tool-error-origin');
}

/** Configured roles consume the actual host intake memo without implying a tool-error policy. */
export function qualifyNativeConfiguredRoleToolProducer(
  input: Parameters<typeof qualifyNativeLiveToolProducer>[0],
): NativeLiveToolProducer {
  return qualifyNativeToolProducer(input, PREPARATION_ORIGIN_MEMO);
}

export function qualifyNativeAuthorToolProducer(
  input: Parameters<typeof qualifyNativeLiveToolProducer>[0] & { acceptedParamsHash: string },
): NativeLiveToolProducer {
  return qualifyNativeToolProducer(input, PREPARATION_ORIGIN_MEMO, input.acceptedParamsHash);
}

/** Main-only actual accepted input/tool witness. This does not qualify generic/image preparation. */
export function qualifyNativeWorkbenchToolProducer(
  tx: BetterSqliteTransactionContext,
  input: Parameters<typeof qualifyNativeLiveToolProducer>[0],
  projectPath: string,
  acceptedParamsHash?: string,
): NativeLiveToolProducer {
  const origin = readNativeWorkbenchToolInputOrigin(tx, input, projectPath);
  const producer = qualifyNativeToolProducer(
    input,
    PREPARATION_ORIGIN_MEMO,
    acceptedParamsHash,
    origin,
  );
  return {
    ...producer,
    workbenchInputs: origin.inputs.map(({ submissionId, entryId, entryHash }) => ({
      submissionId,
      entryId,
      entryHash,
    })),
  };
}

/** The same committed input origin qualifies both a running tool and its accepted result. */
function readNativeWorkbenchToolInputOrigin(
  tx: BetterSqliteTransactionContext,
  input: Pick<
    Parameters<typeof qualifyNativeLiveToolProducer>[0],
    'generation' | 'assistant' | 'conversationId' | 'originalRequestId'
  >,
  projectPath: string,
): WorkbenchInputOrigin {
  const generation = input.generation,
    assistant = input.assistant;
  if (
    !isPlainObject(generation) ||
    !positive(generation.id) ||
    !isPlainObject(assistant) ||
    !Array.isArray(assistant.model) ||
    !isPlainObject(assistant.model[0])
  )
    return refuse('workbench-current-tool-unavailable');
  const message = assistant.model[0];
  const diagnostics = Array.isArray(message.diagnostics)
    ? message.diagnostics.filter(
        (value) => isPlainObject(value) && value.type === 'closure.external-usage',
      )
    : [];
  if (diagnostics.length > 1) return refuse('workbench-current-attempt-ambiguous');
  const selected =
    isPlainObject(diagnostics[0]) && isPlainObject(diagnostics[0].details)
      ? diagnostics[0].details.invocationAttemptId
      : undefined;
  const rows =
    typeof selected === 'string'
      ? tx.allSync<{
          attempt_id: string;
          conversation_id: string;
          task_id: string;
          outcome_json: string;
        }>(
          "SELECT attempt_id,conversation_id,task_id,outcome_json FROM closure_pi_attempts WHERE attempt_id=? AND phase='generation' AND status IN ('settled','dispatching','unknown')",
          selected,
        )
      : tx.allSync<{
          attempt_id: string;
          conversation_id: string;
          task_id: string;
          outcome_json: string;
        }>(
          "SELECT attempt_id,conversation_id,task_id,outcome_json FROM closure_pi_attempts WHERE task_id=? AND phase='generation' AND status='settled' LIMIT 129",
          String(generation.id),
        );
  if (rows.length > 128) return refuse('workbench-current-attempt-window');
  const origins: WorkbenchInputOrigin[] = [];
  for (const row of rows) {
    if (row.conversation_id !== input.conversationId) continue;
    const facts = JSON.parse(row.outcome_json ?? 'null');
    const origin = readWorkbenchInputOrigin(tx, {
      conversationId: input.conversationId,
      taskId: row.task_id,
      originalRequestId: input.originalRequestId,
      candidate: facts?.workbenchInputOrigin,
      projectPath,
    });
    if (!origin) continue;
    if (row.task_id !== String(generation.id)) {
      const inherited = isPlainObject(generation.memos)
        ? generation.memos['closure.external-invocation']
        : undefined;
      if (
        !isPlainObject(inherited) ||
        inherited.attemptId !== row.attempt_id ||
        inherited.taskId !== row.task_id ||
        inherited.originalRequestId !== input.originalRequestId
      )
        continue;
    }
    origins.push(origin);
  }
  if (origins.length !== 1) return refuse('workbench-current-input-unqualified');
  return origins[0];
}

function qualifyNativeToolProducer(
  input: Parameters<typeof qualifyNativeLiveToolProducer>[0],
  originMemoKey: 'closure.tool-error-origin' | typeof PREPARATION_ORIGIN_MEMO,
  acceptedParamsHash?: string,
  workbench?: WorkbenchInputOrigin,
): NativeLiveToolProducer {
  const { occurrence, submission, inputEntry, assistant, generation } = input;
  if (
    !isPlainObject(submission) ||
    submission.type !== 'input' ||
    (workbench
      ? !['placed', 'done'].includes(String(submission.status))
      : submission.status !== 'placed') ||
    String(submission.conversationId) !== input.conversationId ||
    submission.requestId !== input.originalRequestId ||
    !positive(submission.id) ||
    !positive(submission.entry) ||
    (!workbench && submission.answer !== undefined)
  )
    return refuse('live-submission-unavailable');
  if (
    !isPlainObject(inputEntry) ||
    inputEntry.kind !== 'pi.user' ||
    inputEntry.id !== submission.entry ||
    String(inputEntry.conversationId) !== input.conversationId ||
    !Array.isArray(inputEntry.model) ||
    inputEntry.model.length !== 1 ||
    !isPlainObject(inputEntry.model[0]) ||
    inputEntry.model[0].role !== 'user'
  )
    return refuse('live-input-unavailable');
  if (
    !isPlainObject(assistant) ||
    assistant.kind !== 'pi.assistant' ||
    assistant.id !== Number(occurrence.sourceMessageId.slice(3)) ||
    !positive(assistant.byTaskId) ||
    String(assistant.conversationId) !== input.conversationId ||
    !Array.isArray(assistant.model) ||
    assistant.model.length !== 1 ||
    !isPlainObject(assistant.model[0]) ||
    assistant.model[0].role !== 'assistant' ||
    !Array.isArray(assistant.model[0].content) ||
    assistant.model[0].content.length > LIVE_TOOL_ORIGIN_SCAN_LIMIT * 2
  )
    return refuse('live-assistant-unavailable');
  const calls = assistant.model[0].content.filter(
    (part) => isPlainObject(part) && part.type === 'toolCall',
  );
  if (
    !calls.length ||
    calls.length > LIVE_TOOL_ORIGIN_SCAN_LIMIT ||
    calls.some(
      (call) =>
        !isPlainObject(call) ||
        typeof call.id !== 'string' ||
        !call.id ||
        typeof call.name !== 'string' ||
        !call.name,
    ) ||
    new Set(calls.map((call) => (call as Record<string, unknown>).id)).size !== calls.length
  )
    return refuse('live-calls-unsupported');
  const call = calls[occurrence.callIndex];
  if (!isPlainObject(call) || call.id !== occurrence.callId || call.name !== occurrence.toolName)
    return refuse('live-call-mismatch');
  if (
    !isPlainObject(generation) ||
    generation.id !== assistant.byTaskId ||
    generation.kind !== 'pi.generation' ||
    String(generation.conversationId) !== input.conversationId ||
    generation.abortRequested !== false ||
    !isPlainObject(generation.state) ||
    generation.state.status !== 'waiting' ||
    generation.state.policy !== 'allSettled' ||
    !isPlainObject(generation.state.checkpoint) ||
    generation.state.checkpoint.phase !== 'tools' ||
    generation.state.checkpoint.assistant !== assistant.id
  )
    return refuse('live-generation-unavailable');
  const checkpoint = generation.state.checkpoint;
  if (
    !Array.isArray(checkpoint.tools) ||
    !checkpoint.tools.length ||
    checkpoint.tools.length > LIVE_TOOL_ORIGIN_SCAN_LIMIT ||
    !checkpoint.tools.every(positive) ||
    new Set(checkpoint.tools).size !== checkpoint.tools.length ||
    !Array.isArray(generation.state.on) ||
    generation.state.on.length !== checkpoint.tools.length ||
    generation.state.on.some((id, index) => id !== (checkpoint.tools as unknown[])[index]) ||
    !Array.isArray(checkpoint.pending) ||
    checkpoint.pending.length > LIVE_TOOL_ORIGIN_SCAN_LIMIT ||
    checkpoint.pending.includes(occurrence.callId)
  )
    return refuse('live-dependencies-unsupported');
  const memo = isPlainObject(generation.memos) ? generation.memos[originMemoKey] : undefined;
  if (workbench) {
    if (
      !isPlainObject(memo) ||
      memo.kind !== 'generic' ||
      memo.version !== 1 ||
      String(memo.conversationId) !== input.conversationId ||
      memo.taskId !== generation.id ||
      canonicalJsonHash(memo.inputs as never) !==
        canonicalJsonHash(workbench.inputs.map((item) => item.submissionId))
    )
      return refuse('workbench-live-origin-memo-mismatch');
  } else if (
    !isPlainObject(memo) ||
    Object.keys(memo).length !== 6 ||
    memo.version !== 1 ||
    memo.conversationId !== Number(input.conversationId) ||
    memo.submissionId !== submission.id ||
    memo.requestId !== input.originalRequestId ||
    memo.inputEntryId !== submission.entry ||
    memo.taskId !== generation.id
  )
    return refuse('live-origin-memo-mismatch');
  if (
    input.tools.length !== checkpoint.tools.length ||
    input.tools.some(
      (tool, index) =>
        !isPlainObject(tool) ||
        tool.id !== (checkpoint.tools as unknown[])[index] ||
        tool.kind !== 'pi.tool' ||
        tool.owner !== generation.id ||
        String(tool.conversationId) !== input.conversationId ||
        !isPlainObject(tool.input) ||
        tool.input.assistant !== assistant.id ||
        typeof tool.input.callId !== 'string' ||
        !calls.some(
          (candidate) =>
            isPlainObject(candidate) &&
            candidate.id === (tool.input as Record<string, unknown>).callId,
        ),
    )
  )
    return refuse('live-tool-owner-mismatch');
  const selected = input.tools.filter(
    (tool) =>
      isPlainObject(tool) && isPlainObject(tool.input) && tool.input.callId === occurrence.callId,
  );
  const tool = selected[0];
  if (
    selected.length !== 1 ||
    !isPlainObject(tool) ||
    !positive(tool.id) ||
    tool.abortRequested !== false ||
    !isPlainObject(tool.state) ||
    tool.state.status !== 'running' ||
    !isPlainObject(tool.state.checkpoint) ||
    tool.state.checkpoint.phase !== 'execute' ||
    tool.state.checkpoint.replay !== 'unsafe' ||
    !isPlainObject(tool.state.checkpoint.arguments)
  )
    return refuse('live-tool-intent-unavailable');
  if (originMemoKey === PREPARATION_ORIGIN_MEMO) {
    if (!isPlainObject(call.arguments)) return refuse('live-call-arguments-mismatch');
    const callArgumentsHash = canonicalJsonHash(call.arguments as never);
    const paramsHash = canonicalJsonHash(tool.state.checkpoint.arguments as never);
    if ((acceptedParamsHash ?? callArgumentsHash) !== paramsHash)
      return refuse('live-call-arguments-mismatch');
    return {
      taskId: generation.id as number,
      toolTaskId: tool.id,
      submissionId: submission.id,
      callCount: calls.length,
      paramsHash,
      ...(acceptedParamsHash === undefined ? {} : { callArgumentsHash }),
    };
  }
  return {
    taskId: generation.id as number,
    toolTaskId: tool.id,
    submissionId: submission.id,
    callCount: calls.length,
  };
}

export function qualifyNativeLiveToolSnapshot(
  live: unknown,
  producer: NativeLiveToolProducer,
  occurrence: PiNativeLiveToolOccurrence,
): void {
  if (
    !isPlainObject(live) ||
    !isPlainObject(live.run) ||
    live.run.taskId !== producer.taskId ||
    !Array.isArray(live.run.inputs) ||
    canonicalJsonHash(live.run.inputs as never) !==
      canonicalJsonHash(
        producer.workbenchInputs?.map((item) => item.submissionId) ?? [producer.submissionId],
      ) ||
    !Array.isArray(live.tools) ||
    live.tools.length !== producer.callCount
  )
    return refuse('live-run-unavailable');
  const slot = live.tools[occurrence.callIndex];
  if (
    !isPlainObject(slot) ||
    slot.taskId !== producer.toolTaskId ||
    slot.callId !== occurrence.callId ||
    slot.name !== occurrence.toolName ||
    slot.status !== 'running' ||
    slot.entry !== undefined
  )
    return refuse('live-slot-mismatch');
}

export function qualifyNativeOriginalAnswer(input: {
  conversationId: string;
  originalRequestId: string;
  submission: unknown;
  answer: unknown;
  task: unknown;
}): { readonly answerId: number; readonly taskId: number } {
  const submission = input.submission;
  if (
    !isPlainObject(submission) ||
    submission.type !== 'input' ||
    submission.status !== 'done' ||
    String(submission.conversationId) !== input.conversationId ||
    submission.requestId !== input.originalRequestId ||
    !positive(submission.entry) ||
    !positive(submission.answer)
  )
    return refuse('submission-unavailable');
  const answer = input.answer;
  if (
    !isPlainObject(answer) ||
    answer.id !== submission.answer ||
    String(answer.conversationId) !== input.conversationId ||
    !positive(answer.byTaskId) ||
    !Array.isArray(answer.model) ||
    !answer.model.some((message) => isPlainObject(message) && message.role === 'assistant')
  )
    return refuse('answer-unavailable');
  const task = input.task;
  if (
    !isPlainObject(task) ||
    task.id !== answer.byTaskId ||
    String(task.conversationId) !== input.conversationId ||
    task.abortRequested !== false ||
    !isPlainObject(task.state) ||
    task.state.status !== 'terminal' ||
    !isPlainObject(task.state.outcome) ||
    task.state.outcome.status !== 'completed' ||
    !isPlainObject(task.state.outcome.result) ||
    task.state.outcome.result.entryId !== answer.id
  )
    return refuse('producer-unavailable');
  return { answerId: submission.answer, taskId: answer.byTaskId };
}

interface CapturedToolInput {
  conversationId: string;
  originalRequestId: string;
  occurrence: PiNativeLiveToolOccurrence;
  submissionId: number;
  inputEntryId: number;
  taskId: number;
  toolTaskId: number;
  paramsHash: string;
  callArgumentsHash: string;
  preparedOrigin: unknown;
  submission: unknown;
  inputEntry: unknown;
  assistant: unknown;
  generation: unknown;
  tool: unknown;
  result: unknown;
}

/** Immutable producer facts shared by read-only completion/cancellation proofs. */
function readCapturedTool(
  input: CapturedToolInput,
  cancellation = false,
  workbench?: WorkbenchInputOrigin,
) {
  const { submission, inputEntry, assistant, generation, occurrence } = input;
  if (
    !isPlainObject(submission) ||
    submission.type !== 'input' ||
    !(cancellation ? ['placed', 'done', 'unanswered'] : ['placed', 'done']).includes(
      submission.status as string,
    ) ||
    submission.id !== input.submissionId ||
    submission.entry !== input.inputEntryId ||
    String(submission.conversationId) !== input.conversationId ||
    submission.requestId !== input.originalRequestId
  )
    return refuse('accepted-tool-submission-unavailable');
  if (
    !isPlainObject(inputEntry) ||
    inputEntry.kind !== 'pi.user' ||
    inputEntry.id !== input.inputEntryId ||
    String(inputEntry.conversationId) !== input.conversationId
  )
    return refuse('accepted-tool-input-unavailable');
  if (
    !isPlainObject(assistant) ||
    assistant.id !== Number(occurrence.sourceMessageId.slice(3)) ||
    assistant.kind !== 'pi.assistant' ||
    assistant.byTaskId !== input.taskId ||
    String(assistant.conversationId) !== input.conversationId ||
    !Array.isArray(assistant.model) ||
    assistant.model.length !== 1 ||
    !isPlainObject(assistant.model[0]) ||
    assistant.model[0].role !== 'assistant' ||
    !Array.isArray(assistant.model[0].content) ||
    assistant.model[0].content.length > LIVE_TOOL_ORIGIN_SCAN_LIMIT * 2
  )
    return refuse('accepted-tool-assistant-unavailable');
  const calls = assistant.model[0].content.filter(
    (part) => isPlainObject(part) && part.type === 'toolCall',
  );
  const call = calls[occurrence.callIndex];
  if (
    !calls.length ||
    calls.length > LIVE_TOOL_ORIGIN_SCAN_LIMIT ||
    new Set(calls.map((part) => (isPlainObject(part) ? part.id : undefined))).size !==
      calls.length ||
    !isPlainObject(call) ||
    call.id !== occurrence.callId ||
    call.name !== occurrence.toolName ||
    !isPlainObject(call.arguments) ||
    canonicalJsonHash(call.arguments as never) !== input.callArgumentsHash
  )
    return refuse('accepted-tool-call-mismatch');
  if (
    !isPlainObject(generation) ||
    generation.id !== input.taskId ||
    generation.kind !== 'pi.generation' ||
    String(generation.conversationId) !== input.conversationId ||
    !isPlainObject(generation.state)
  )
    return refuse('accepted-tool-generation-unavailable');
  // Terminal native task records intentionally omit memos. The producer froze this
  // exact live memo in the host manifest, whose committed result publication is checked by the caller.
  const memo = input.preparedOrigin;
  if (workbench) {
    if (
      !isPlainObject(memo) ||
      memo.kind !== 'generic' ||
      memo.version !== 1 ||
      memo.conversationId !== Number(input.conversationId) ||
      memo.taskId !== input.taskId ||
      canonicalJsonHash(memo.inputs as never) !==
        canonicalJsonHash(workbench.inputs.map((item) => item.submissionId))
    )
      return refuse('accepted-tool-origin-memo-mismatch');
  } else if (
    !isPlainObject(memo) ||
    Object.keys(memo).length !== 6 ||
    memo.version !== 1 ||
    memo.conversationId !== Number(input.conversationId) ||
    memo.submissionId !== input.submissionId ||
    memo.requestId !== input.originalRequestId ||
    memo.inputEntryId !== input.inputEntryId ||
    memo.taskId !== input.taskId
  )
    return refuse('accepted-tool-origin-memo-mismatch');
  const liveMemo = isPlainObject(generation.memos)
    ? generation.memos[PREPARATION_ORIGIN_MEMO]
    : undefined;
  if (
    liveMemo !== undefined
      ? !isPlainObject(liveMemo) ||
        canonicalJsonHash(liveMemo as never) !== canonicalJsonHash(memo as never)
      : generation.state.status !== 'terminal'
  )
    return refuse('accepted-tool-live-origin-mismatch');
  return { assistant, generation, state: generation.state, calls };
}

/** Metadata cancellation only: this result cannot authorize execution or a claim. */
export function readNativeCancelledChapterOwner(
  input: CapturedToolInput,
  forward = false,
): { readonly kind: 'cancelled-chapter-owner' } {
  const { assistant, generation, state } = readCapturedTool(input, true);
  const { tool, occurrence } = input;
  const checkpoint = state.checkpoint;
  const waiting =
    forward &&
    state.status === 'waiting' &&
    isPlainObject(checkpoint) &&
    checkpoint.phase === 'tools' &&
    checkpoint.assistant === assistant.id &&
    Array.isArray(checkpoint.tools) &&
    checkpoint.tools.length <= LIVE_TOOL_ORIGIN_SCAN_LIMIT &&
    checkpoint.tools.every(positive) &&
    new Set(checkpoint.tools).size === checkpoint.tools.length &&
    checkpoint.tools.includes(input.toolTaskId);
  const ended =
    state.status === 'terminal' &&
    isPlainObject(state.outcome) &&
    state.outcome.status === 'aborted';
  if (
    occurrence.toolName !== 'write_chapter' ||
    input.paramsHash !== input.callArgumentsHash ||
    generation.abortRequested !== true ||
    !(ended || waiting) ||
    !isPlainObject(tool) ||
    tool.id !== input.toolTaskId ||
    tool.kind !== 'pi.tool' ||
    tool.owner !== input.taskId ||
    String(tool.conversationId) !== input.conversationId ||
    tool.abortRequested !== true ||
    !isPlainObject(tool.input) ||
    tool.input.assistant !== assistant.id ||
    tool.input.callId !== occurrence.callId ||
    !isPlainObject(tool.state) ||
    (forward
      ? tool.state.status !== 'running'
      : tool.state.status !== 'terminal' ||
        !isPlainObject(tool.state.outcome) ||
        tool.state.outcome.status !== 'aborted')
  )
    return refuse('cancelled-chapter-owner-unavailable');
  return Object.freeze({ kind: 'cancelled-chapter-owner' });
}

/** Read proof for an uncancelled chapter-chain parent tool whose turn crashed or errored before normal completion. */
export function qualifyNativeUncancelledChapterToolProducer(
  input: CapturedToolInput,
  context?: { tx: BetterSqliteTransactionContext; projectPath: string },
): NativeLiveToolProducer {
  const workbench =
    isPlainObject(input.preparedOrigin) && input.preparedOrigin.kind === 'generic' && context
      ? readNativeWorkbenchToolInputOrigin(context.tx, input, context.projectPath)
      : undefined;
  const { assistant, generation, state, calls } = readCapturedTool(input, true, workbench);
  const { tool, occurrence } = input;
  if (
    occurrence.toolName !== 'write_chapter' ||
    input.paramsHash !== input.callArgumentsHash ||
    generation.abortRequested !== false ||
    state.status !== 'terminal' ||
    !isPlainObject(tool) ||
    tool.id !== input.toolTaskId ||
    tool.kind !== 'pi.tool' ||
    tool.owner !== input.taskId ||
    String(tool.conversationId) !== input.conversationId ||
    tool.abortRequested !== false ||
    !isPlainObject(tool.input) ||
    tool.input.assistant !== assistant.id ||
    tool.input.callId !== occurrence.callId ||
    !isPlainObject(tool.state) ||
    tool.state.status !== 'terminal'
  ) {
    return refuse('uncancelled-chapter-tool-unavailable');
  }
  return {
    taskId: input.taskId,
    toolTaskId: input.toolTaskId,
    submissionId: input.submissionId,
    callCount: calls.length,
    paramsHash: input.paramsHash,
    callArgumentsHash: input.callArgumentsHash,
    ...(workbench
      ? {
          workbenchInputs: workbench.inputs.map(({ submissionId, entryId, entryHash }) => ({
            submissionId,
            entryId,
            entryHash,
          })),
        }
      : {}),
  };
}

/** A separate read proof for an accepted tool. Live execution predicates stay live-only. */
export function qualifyNativeAcceptedToolProducer(
  input: CapturedToolInput,
  context?: { tx: BetterSqliteTransactionContext; projectPath: string },
): NativeLiveToolProducer {
  const workbench =
    isPlainObject(input.preparedOrigin) && input.preparedOrigin.kind === 'generic' && context
      ? readNativeWorkbenchToolInputOrigin(context.tx, input, context.projectPath)
      : undefined;
  const { assistant, generation, state, calls } = readCapturedTool(input, false, workbench);
  const { tool, result, occurrence } = input;
  if (generation.abortRequested !== false) return refuse('accepted-tool-generation-unavailable');
  if (state.status === 'terminal') {
    const outcome = state.outcome;
    if (
      !isPlainObject(outcome) ||
      outcome.status !== 'completed' ||
      !isPlainObject(outcome.result) ||
      outcome.result.entryId !== assistant.id
    )
      return refuse('accepted-tool-generation-outcome-mismatch');
  } else {
    const checkpoint = state.checkpoint;
    if (
      state.status !== 'waiting' ||
      !isPlainObject(checkpoint) ||
      checkpoint.phase !== 'tools' ||
      checkpoint.assistant !== assistant.id ||
      !Array.isArray(checkpoint.tools) ||
      !checkpoint.tools.includes(input.toolTaskId) ||
      checkpoint.tools.length > LIVE_TOOL_ORIGIN_SCAN_LIMIT
    )
      return refuse('accepted-tool-generation-not-settled');
  }
  if (
    !isPlainObject(tool) ||
    tool.id !== input.toolTaskId ||
    tool.kind !== 'pi.tool' ||
    tool.owner !== input.taskId ||
    String(tool.conversationId) !== input.conversationId ||
    tool.abortRequested !== false ||
    !isPlainObject(tool.input) ||
    tool.input.assistant !== assistant.id ||
    tool.input.callId !== occurrence.callId ||
    !isPlainObject(tool.state) ||
    tool.state.status !== 'terminal' ||
    !isPlainObject(tool.state.outcome) ||
    tool.state.outcome.status !== 'completed' ||
    !isPlainObject(tool.state.outcome.result)
  )
    return refuse('accepted-tool-task-unavailable');
  if (
    !isPlainObject(result) ||
    !positive(result.id) ||
    result.id !== tool.state.outcome.result.entryId ||
    result.kind !== 'pi.tool-result' ||
    result.byTaskId !== input.toolTaskId ||
    String(result.conversationId) !== input.conversationId ||
    !Array.isArray(result.model) ||
    result.model.length !== 1 ||
    !isPlainObject(result.model[0]) ||
    result.model[0].role !== 'toolResult' ||
    result.model[0].toolCallId !== occurrence.callId ||
    result.model[0].toolName !== occurrence.toolName ||
    result.model[0].isError !== false
  )
    return refuse('accepted-tool-result-unavailable');
  return {
    taskId: input.taskId,
    toolTaskId: input.toolTaskId,
    submissionId: input.submissionId,
    callCount: calls.length,
    paramsHash: input.paramsHash,
    callArgumentsHash: input.callArgumentsHash,
    ...(workbench
      ? {
          workbenchInputs: workbench.inputs.map(({ submissionId, entryId, entryHash }) => ({
            submissionId,
            entryId,
            entryHash,
          })),
        }
      : {}),
  };
}

/** Exact binding and producing-task holds. The host supplies current adjudication,
 *  submission/answer ownership and ancestor checks from the same native store. */
interface NativeOriginalRequestInput {
  conversationId: string;
  originalRequestId: string;
  bindingJson: string | null | undefined;
  current: PiAuthorityBinding;
  actor: string;
  projectPath: string;
  modelRef: ModelRef;
  fallbacks: readonly GenerateFallbackEntry[] | undefined;
  thinkingLevel?: PiNativeThinkingLevel;
  generation?: PiNativeGenerationControls;
  maxOutputTokens: number | undefined;
  planId: string | undefined;
  holds: readonly {
    outcome_json: string | null;
    status: string;
    nativeCompletionQualified?: boolean;
  }[];
  /** Only the separate exact accepted-tool reader may consume an earlier original request. */
  acceptedToolRead?: true;
  /** Process-local proof from the exact native chapter/author double qualification. */
  chapterContinuation?: NativeChapterContinuationWitness;
  cliInFlight?: true;
  /** Unanswered root operation paused at enhanced preflight or safety-refusal fallback before normal completion. */
  enhancedPreflight?: true;
  /** Terminated unanswered chapter-chain local root (director / plan-review) cryptographically bound to a write_chapter parent. */
  unansweredChapterLocalRoot?: true;
  /** Terminated unanswered parent turn whose write_chapter occurrence was verified under allowCrashedWriteChapterParent. */
  crashedWriteChapterParent?: true;
}

type NativeOriginalIdentityInput = Omit<
  NativeOriginalRequestInput,
  | 'holds'
  | 'cliInFlight'
  | 'enhancedPreflight'
  | 'unansweredChapterLocalRoot'
  | 'crashedWriteChapterParent'
>;
export type NativeReadContextIdentity = Pick<
  NativeOriginalRequestWitness,
  'block' | 'authority' | 'controlsText' | 'sourceRevisions'
>;

function readOriginalIdentityEnvelope(input: NativeOriginalIdentityInput) {
  let binding: unknown;
  try {
    binding = JSON.parse(input.bindingJson ?? '');
  } catch {
    return refuse('binding-corrupt');
  }
  const authority = isPlainObject(binding) ? binding.authority : undefined;
  if (
    !isPlainObject(binding) ||
    String(binding.conversationId) !== input.conversationId ||
    binding.requestId !== input.originalRequestId
  )
    return refuse('binding-identity-mismatch');
  const budget = readRunBudgetFromBindingJson(input.bindingJson);
  if (budget.kind === 'corrupt') return refuse('budget-corrupt');
  if (budget.kind !== 'block') return refuse('budget-unsupported');
  if (
    !isPlainObject(authority) ||
    authority.actor !== input.actor ||
    authority.projectPath !== input.projectPath ||
    !positive(authority.inputRevision) ||
    !Number.isSafeInteger(authority.cancelGeneration) ||
    (authority.cancelGeneration as number) < 0 ||
    !Array.isArray(authority.permissions) ||
    !authority.permissions.every((permission) => typeof permission === 'string') ||
    !isPlainObject(authority.revisions) ||
    !isPlainObject(authority.model) ||
    typeof authority.model.provider !== 'string' ||
    typeof authority.model.modelId !== 'string' ||
    typeof authority.revisions['closure.assignment'] !== 'string'
  )
    return refuse('authority-unsupported');
  const frozen = authority as unknown as NativeOriginalRequestWitness['authority'];
  const controlsText = frozen.revisions['closure.turn-controls'];
  let controls: Record<string, unknown>;
  try {
    const value: unknown = JSON.parse(controlsText);
    if (!isPlainObject(value)) return refuse('controls-unsupported');
    controls = value;
  } catch {
    return refuse('controls-unsupported');
  }
  if (controls.jsonCompletionAllowance !== undefined) {
    const proof = piNativeJsonCompletionAllowanceSchema.safeParse(controls.jsonCompletionAllowance);
    if (
      !proof.success ||
      frozen.revisions[JSON_COMPLETION_ALLOWANCE_REVISION] !== JSON.stringify(proof.data)
    )
      return refuse('json-completion-proof-corrupt');
  } else if (frozen.revisions[JSON_COMPLETION_ALLOWANCE_REVISION] !== undefined)
    return refuse('json-completion-proof-missing');
  if (controls.markdownOutputAllocation !== undefined) {
    const proof = piNativeMarkdownOutputAllocationSchema.safeParse(
      controls.markdownOutputAllocation,
    );
    if (
      !proof.success ||
      controls.jsonCompletionAllowance !== undefined ||
      frozen.revisions[MARKDOWN_OUTPUT_ALLOCATION_REVISION] !== JSON.stringify(proof.data)
    )
      return refuse('markdown-output-allocation-proof-corrupt');
  } else if (frozen.revisions[MARKDOWN_OUTPUT_ALLOCATION_REVISION] !== undefined)
    return refuse('markdown-output-allocation-proof-missing');
  const cliParsed = cliObservedBudgetSchema.safeParse(controls.cliBudget);
  const cliBudget = cliParsed.success ? cliParsed.data : undefined;
  if (controls.cliBudget !== undefined && !cliBudget) return refuse('cli-budget-unsupported');
  if (
    controls.cliExecutionSource !== undefined &&
    !cliExecutionSourceSchema.safeParse(controls.cliExecutionSource).success
  )
    return refuse('cli-execution-source-corrupt');
  const bound = controls.validatedBound;
  if (
    controls.version !== 1 ||
    controls.originRequestId !== input.originalRequestId ||
    controls.budgetRef !== budget.block.budgetRef ||
    (controls.maxRounds !== null && !positive(controls.maxRounds)) ||
    (controls.outputCapTokens !== undefined && !positive(controls.outputCapTokens)) ||
    !isPlainObject(controls.modelRef) ||
    controls.modelRef.keyId !== input.modelRef.keyId ||
    controls.modelRef.modelId !== input.modelRef.modelId ||
    !Array.isArray(controls.fallbacks) ||
    (input.fallbacks !== undefined &&
      JSON.stringify(controls.fallbacks) !== JSON.stringify(input.fallbacks))
  )
    return refuse('controls-mismatch');
  if (!Object.hasOwn(controls, 'thinkingLevel') || !Object.hasOwn(controls, 'generation'))
    return refuse('control-snapshot-unavailable');
  if (!['off', 'low', 'medium', 'high', 'max'].includes(controls.thinkingLevel as string))
    return refuse('thinking-unsupported');
  const thinkingLevel = cliBudget
    ? controls.suppliedThinkingLevel === null
      ? undefined
      : (controls.suppliedThinkingLevel as PiNativeThinkingLevel)
    : (controls.thinkingLevel as PiNativeThinkingLevel);
  if (input.thinkingLevel !== undefined && input.thinkingLevel !== thinkingLevel)
    return refuse('thinking-mismatch');
  const generation =
    controls.generation === null ? undefined : (controls.generation as PiNativeGenerationControls);
  if (controls.markdownOutputAllocation !== undefined && generation?.outputSchema !== undefined)
    return refuse('markdown-output-allocation-proof-corrupt');
  if (generation !== undefined) {
    if (
      !isPlainObject(generation) ||
      Object.keys(generation).some(
        (key) =>
          !['responseMode', 'thinking', 'temperature', 'cacheControl', 'outputSchema'].includes(
            key,
          ),
      ) ||
      (generation.outputSchema !== undefined &&
        (!cliBudget || !isPlainObject(generation.outputSchema))) ||
      !textGenerationRequestSchema.safeParse({
        ...generation,
        model: input.modelRef.modelId,
        messages: [{ role: 'user', content: '' }],
      }).success ||
      (generation.responseMode !== undefined &&
        generation.responseMode !== 'json' &&
        generation.responseMode !== 'stream')
    )
      return refuse('generation-unsupported');
  }
  if (
    input.generation !== undefined &&
    JSON.stringify(input.generation) !== JSON.stringify(generation)
  )
    return refuse('generation-mismatch');
  const fallbacks = controls.fallbacks as GenerateFallbackEntry[];
  const outputCap =
    typeof controls.outputCapTokens === 'number' ? controls.outputCapTokens : undefined;
  const assignmentProvider = resolveAssignmentProviderId(
    input.modelRef.keyId,
    false,
    fallbacks,
    outputCap,
    generation,
  );
  if (
    input.maxOutputTokens !== undefined &&
    (!positive(input.maxOutputTokens) ||
      (outputCap !== undefined && input.maxOutputTokens > outputCap))
  )
    return refuse('output-cap-exceeded');
  if (
    input.planId !== undefined &&
    (budget.block.source !== 'ordinary-run-plan' || input.planId !== budget.block.sourceRef)
  )
    return refuse('plan-conflict');
  if (
    assignmentWithoutCapOrLane(assignmentProvider) !==
      assignmentWithoutCapOrLane(frozen.model!.provider as string) ||
    input.modelRef.modelId !== frozen.model!.modelId
  )
    return refuse('assignment-mismatch');
  return {
    budget: budget.block,
    frozen,
    controls,
    controlsText,
    bound,
    cliBudget,
    thinkingLevel,
    generation,
    fallbacks,
    outputCapTokens: controls.outputCapTokens as number | undefined,
  };
}

function readOriginalCurrentIdentity(
  input: NativeOriginalIdentityInput,
  envelope: ReturnType<typeof readOriginalIdentityEnvelope>,
): NativeOriginalRequestWitness {
  const {
    budget,
    frozen,
    controls,
    controlsText,
    bound,
    cliBudget,
    thinkingLevel,
    generation,
    fallbacks,
  } = envelope;
  const current = input.current;
  const chapterContinuation = matchesNativeChapterContinuationWitness(input.chapterContinuation, {
    conversationId: input.conversationId,
    requestId: input.originalRequestId,
    frozen,
    current,
  });
  if (
    current.scopeId !== input.conversationId ||
    current.actor !== input.actor ||
    current.projectPath !== input.projectPath ||
    current.cancelGeneration !== frozen.cancelGeneration
  )
    return refuse('cancel-generation-mismatch');
  if (
    current.role !== frozen.role ||
    current.model?.modelId !== frozen.model!.modelId ||
    typeof current.model?.provider !== 'string' ||
    assignmentWithoutCapOrLane(current.model.provider) !==
      assignmentWithoutCapOrLane(frozen.model!.provider as string)
  )
    return refuse('current-assignment-mismatch');
  let currentControls: { originRequestId?: unknown; thinkingLevel?: unknown; generation?: unknown };
  try {
    currentControls = JSON.parse(current.revisions['closure.turn-controls']);
  } catch {
    return refuse('current-controls-unsupported');
  }
  if (
    input.acceptedToolRead !== true &&
    !chapterContinuation &&
    currentControls?.originRequestId !== input.originalRequestId
  )
    return refuse('stale');
  if (
    input.acceptedToolRead !== true &&
    (currentControls.thinkingLevel !== controls.thinkingLevel ||
      JSON.stringify(currentControls.generation) !== JSON.stringify(controls.generation))
  )
    return refuse('current-control-snapshot-mismatch');
  const sourceRevisions: Record<string, string> = {};
  for (const [key, revision] of Object.entries(frozen.revisions)) {
    if (key === 'closure.assignment' || key === 'closure.turn-controls') continue;
    if (
      chapterContinuation &&
      (key === 'closure.operation' || key === 'closure.operation-call-key')
    ) {
      sourceRevisions[key] = revision;
      continue;
    }
    if (typeof revision !== 'string' || current.revisions[key] !== revision)
      return refuse('revision-mismatch');
    sourceRevisions[key] = revision;
  }
  return {
    block: budget,
    authority: frozen,
    controlsText,
    sourceRevisions,
    outputCapTokens: input.maxOutputTokens ?? envelope.outputCapTokens,
    ...(cliBudget
      ? { cliBudget }
      : bound === undefined
        ? {}
        : { validatedBound: bound as unknown as GatewayModelHardLimits }),
    thinkingLevel,
    generation,
    fallbacks,
  };
}

/** Paid original proof: all existing attempt-cost requirements remain mandatory. */
export function readNativeOriginalRequestWitness(
  input: NativeOriginalRequestInput,
): NativeOriginalRequestWitness {
  const envelope = readOriginalIdentityEnvelope(input);
  const { controls, cliBudget } = envelope;
  if (
    input.holds.length === 0 &&
    input.enhancedPreflight !== true &&
    input.unansweredChapterLocalRoot !== true
  )
    return refuse('attempt-unavailable');
  for (const row of input.holds) {
    let outcome: unknown;
    try {
      outcome = row.outcome_json === null ? undefined : JSON.parse(row.outcome_json);
    } catch {
      return refuse('attempt-hold-corrupt');
    }
    const hold = isPlainObject(outcome) ? parseAttemptRunBudgetHold(outcome.runBudget) : undefined;
    if (
      !hold ||
      hold.budgetRef !== envelope.budget.budgetRef ||
      hold.ceilingTokens !== envelope.budget.ceilingTokens
    )
      return refuse('attempt-hold-mismatch');
    if (
      hold.bound.source === 'validated-hard-model-limits' &&
      !isStrictHttpFallbackHold(outcome, hold, controls)
    ) {
      const frozen = envelope.bound;
      if (
        !isPlainObject(frozen) ||
        hold.bound.provenance !== frozen.provenance ||
        hold.bound.contextWindow !== frozen.contextWindow ||
        hold.bound.maxOutputTokens !== frozen.maxOutputTokens ||
        canonicalJsonHash((hold.bound.plan ?? null) as never) !==
          canonicalJsonHash((frozen.plan ?? null) as never)
      )
        return refuse('attempt-bound-mismatch');
    }
    // An observational ceiling does not impose a spending cap. It still needs
    // the original task's genuine terminal receipt before issuing paid children.
    if (
      !cliBudget &&
      !hold.multiUnit &&
      row.status === 'settled' &&
      hold.settledTokens === undefined
    )
      return refuse('attempt-unsettled');
    if (cliBudget) {
      if (
        row.status === 'dispatching'
          ? input.cliInFlight !== true
          : row.status !== 'settled' &&
            row.status !== 'aborted' &&
            !(
              row.status === 'unknown' &&
              (row.nativeCompletionQualified === true ||
                isRetiredExternalInvocation(outcome, input.originalRequestId, controls) ||
                ((input.unansweredChapterLocalRoot === true ||
                  input.crashedWriteChapterParent === true) &&
                  isTerminatedExternalChapterAttempt(outcome, input.originalRequestId, controls)))
            )
      )
        return refuse('attempt-unsettled');
    } else if (!['settled', 'aborted'].includes(row.status)) return refuse('attempt-unsettled');
  }
  return readOriginalCurrentIdentity(input, envelope);
}

/** Current local read identity only; this result is not a paid original witness. */
export function readNativeReadContextIdentity(
  input: Omit<NativeOriginalIdentityInput, 'acceptedToolRead'>,
): NativeReadContextIdentity {
  const identity = readOriginalCurrentIdentity(input, readOriginalIdentityEnvelope(input));
  return {
    block: identity.block,
    authority: identity.authority,
    controlsText: identity.controlsText,
    sourceRevisions: identity.sourceRevisions,
  };
}

/** Axis's accepted persisted SYSTEM/cutoff body; child tool operands are explicit,
 * while the original tool-free source-update mode retains its two operands. */
export function qualifyNativeOriginalConsumedSystem(
  tx: BetterSqliteTransactionContext,
  input: {
    conversationId: string;
    submission: { entry: number };
    answer: { id: number; byTaskId?: number };
    systemSha256: string;
    toolContext: boolean;
    attempts: readonly { phase: string; task_id: string; cutoff: string | null }[];
  },
): void {
  const { conversationId, submission, answer, systemSha256, toolContext, attempts } = input;
  const deny = (reason: string): never => {
    throw new PiAdmissionAuthorityError('policy-denied', reason);
  };
  for (const attempt of attempts) {
    const cutoff = Number(attempt.cutoff);
    if (
      attempt.phase !== 'generation' ||
      (!toolContext && attempt.task_id !== String(answer.byTaskId)) ||
      attempt.cutoff === null ||
      !Number.isSafeInteger(cutoff) ||
      cutoff < submission.entry ||
      typeof answer.id !== 'number' ||
      cutoff >= answer.id
    )
      return deny('native-source-update-step-system-origin-mismatch');
    const records = tx
      .allSync<{ id: number; record: string }>(
        'SELECT id,record FROM entries WHERE conversation_id=? AND id<=? ORDER BY id LIMIT 129',
        Number(conversationId),
        cutoff,
      )
      .map((row) => ({ id: row.id, entry: JSON.parse(row.record) as unknown }));
    if (
      records.length > 128 ||
      records.some(
        ({ id, entry }) =>
          !isPlainObject(entry) ||
          entry.id !== id ||
          String(entry.conversationId) !== conversationId ||
          entry.head !== undefined ||
          (entry.edits !== undefined && (!Array.isArray(entry.edits) || entry.edits.length !== 0)),
      )
    )
      return deny('native-source-update-step-system-context-unsupported');
    const entries = records.map((row) => row.entry);
    const operands = entries.filter((entry) => isPlainObject(entry) && entry.model !== undefined);
    const system = operands.find((entry) => isPlainObject(entry) && entry.kind === 'pi.system');
    const systems = operands.filter((entry) => isPlainObject(entry) && entry.kind === 'pi.system');
    const systemModel =
      isPlainObject(system) && Array.isArray(system.model) && system.model.length === 1
        ? system.model[0]
        : undefined;
    const sections = isPlainObject(systemModel) ? systemModel.sections : undefined;
    const instructions = isPlainObject(sections) ? sections.instructions : undefined;
    const prefix = '<instructions>\n',
      suffix = '\n</instructions>';
    if (
      (toolContext
        ? operands.some(
            (entry) =>
              !isPlainObject(entry) ||
              !['pi.system', 'pi.user', 'pi.assistant', 'pi.tool-result'].includes(
                String(entry.kind),
              ),
          )
        : operands.length !== 2) ||
      systems.length !== 1 ||
      !operands.some(
        (entry) =>
          isPlainObject(entry) && entry.id === submission.entry && entry.kind === 'pi.user',
      ) ||
      !isPlainObject(system) ||
      String(system.conversationId) !== conversationId ||
      !isPlainObject(systemModel) ||
      systemModel.role !== 'system' ||
      systemModel.content !== '' ||
      !isPlainObject(sections) ||
      Object.keys(sections).length !== 1 ||
      typeof instructions !== 'string' ||
      !instructions.startsWith(prefix) ||
      !instructions.endsWith(suffix) ||
      (systemModel.toolsAdded !== undefined &&
        (!Array.isArray(systemModel.toolsAdded) ||
          (!toolContext && systemModel.toolsAdded.length !== 0))) ||
      createHash('sha256')
        .update(instructions.slice(prefix.length, -suffix.length))
        .digest('hex') !== systemSha256
    )
      return deny('native-source-update-step-system-mismatch');
  }
}
