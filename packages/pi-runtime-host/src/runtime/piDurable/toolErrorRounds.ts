import type { WorkbenchInputOrigin } from './workbenchInputOrigin';
import type { AssistantMessage, ToolCall, ToolResultMessage } from '@earendil-works/pi-ai';
import type { EntryRecord, GenerationCheckpoint, TaskRecord } from '@earendil-works/pi-durable';
import type { JsonValue } from '@earendil-works/chord/json';
export const THREE_TOOL_ERROR_ROUNDS = 'three-consecutive-all-error-rounds' as const;
export const TOOL_ERROR_ROUNDS_WAIT_REASON = 'writer-tool-errors:three-consecutive-rounds';
export const TOOL_ERROR_ROUND_SCAN_LIMIT = 512;

type NativeTask = TaskRecord<JsonValue, JsonValue, JsonValue>;
export interface NativeToolRoundScope {
  readonly conversationId: number;
  readonly submissionId: number;
  readonly requestId: string;
  readonly inputEntryId: number;
  /** Source-qualified latest author input; the original root tuple remains unchanged. */
  readonly boundaryEntryId?: number;
  readonly inputOrigin?: WorkbenchInputOrigin;
  readonly taskId: number;
  readonly assistantId: number;
  readonly resultEntryIds: readonly number[];
}

export type ToolErrorRoundVerdict =
  | { readonly kind: 'continue'; readonly consecutive: number }
  | { readonly kind: 'stop'; readonly consecutive: 3 }
  | { readonly kind: 'unsupported'; readonly reason: string };

function unsupported(reason: string): ToolErrorRoundVerdict {
  return { kind: 'unsupported', reason: `tool-error-rounds:${reason}` };
}

function callsOf(entry: EntryRecord): { message: AssistantMessage; calls: ToolCall[] } | undefined {
  if (
    entry.kind !== 'pi.assistant' ||
    entry.model?.length !== 1 ||
    entry.model[0].role !== 'assistant'
  )
    return undefined;
  const message = entry.model[0];
  return {
    message,
    calls: message.content.filter((content): content is ToolCall => content.type === 'toolCall'),
  };
}

const ACP_TOOL_CALL_MARKER = ':acp:tool:';

function acpEpochKeyOf(calls: readonly ToolCall[], requestId: string): string | undefined {
  if (calls.length === 0) return undefined;
  let key: string | undefined;
  const epochPrefix = `${requestId}:epoch:`;
  for (const call of calls) {
    const markerIdx = call.id.indexOf(ACP_TOOL_CALL_MARKER);
    if (markerIdx <= 0 || markerIdx + ACP_TOOL_CALL_MARKER.length >= call.id.length)
      return undefined;
    const prefix = call.id.slice(0, markerIdx);
    const valid =
      prefix === requestId ||
      (prefix.startsWith(epochPrefix) && /^\d+$/.test(prefix.slice(epochPrefix.length)));
    if (!valid) return undefined;
    if (key === undefined) key = prefix;
    else if (key !== prefix) return undefined;
  }
  return key;
}

function resultOf(entry: EntryRecord): ToolResultMessage | undefined {
  return entry.kind === 'pi.tool-result' &&
    entry.model?.length === 1 &&
    entry.model[0].role === 'toolResult'
    ? entry.model[0]
    : undefined;
}

/** Reconstructs only the committed suffix of the exact live native submission, never a visible context prefix. */
export function classifyNativeToolErrorSuffix(input: {
  readonly scope: NativeToolRoundScope;
  readonly entries: readonly EntryRecord[];
  readonly tasks: ReadonlyMap<number, NativeTask>;
  readonly witnessedRounds: ReadonlyMap<number, NativeToolRoundScope>;
  readonly completeToInput: boolean;
  readonly naturalAnswerIds?: ReadonlySet<number>;
}): ToolErrorRoundVerdict {
  const { scope, tasks } = input;
  const boundary = scope.boundaryEntryId ?? scope.inputEntryId;
  if (
    ![
      scope.conversationId,
      scope.submissionId,
      scope.inputEntryId,
      boundary,
      scope.taskId,
      scope.assistantId,
    ].every((id) => Number.isSafeInteger(id) && id > 0) ||
    !scope.requestId ||
    boundary < scope.inputEntryId ||
    scope.assistantId <= boundary
  )
    return unsupported('scope-invalid');
  const entries = [...input.entries].sort((a, b) => b.id - a.id);
  const byId = new Map(entries.map((entry) => [Number(entry.id), entry]));
  if (byId.size !== entries.length) return unsupported('duplicate-entry');
  if (
    entries.some(
      (entry) =>
        Number(entry.conversationId) !== scope.conversationId || entry.id < scope.inputEntryId,
    )
  )
    return unsupported('foreign-entry');
  if (entries.some((entry) => entry.kind === 'pi.user' && entry.id !== scope.inputEntryId))
    return unsupported('intervening-input');
  const current = byId.get(scope.assistantId);
  if (current === undefined || Number(current.byTaskId) !== scope.taskId)
    return unsupported('current-assistant-missing');
  if (new Set(scope.resultEntryIds).size !== scope.resultEntryIds.length)
    return unsupported('duplicate-result');
  let consecutive = 0;
  let seenCurrent = false;
  let newerAssistantId = Number.POSITIVE_INFINITY;
  let activeAcpEpoch: string | undefined;
  const validatedTasks = new Set<number>();
  const flushActiveAcpEpoch = (): ToolErrorRoundVerdict | undefined => {
    if (activeAcpEpoch === undefined) return undefined;
    activeAcpEpoch = undefined;
    consecutive++;
    return consecutive === 3 ? { kind: 'stop', consecutive: 3 } : undefined;
  };
  for (const entry of entries) {
    if (entry.id === scope.inputEntryId) break;
    const round = callsOf(entry);
    if (round === undefined) {
      if (entry.model?.some((message) => message.role === 'assistant'))
        return unsupported('assistant-shape');
      if (entry.kind === 'closure.workbench-input') {
        const stop = flushActiveAcpEpoch();
        if (stop) return stop;
      }
      continue;
    }
    if (entry.id > scope.assistantId) return unsupported('old-round');
    const generation = tasks.get(Number(entry.byTaskId));
    if (
      generation === undefined ||
      generation.kind !== 'pi.generation' ||
      Number(generation.conversationId) !== scope.conversationId ||
      generation.abortRequested
    )
      return unsupported('generation-ownership');
    if (
      round.message.stopReason === 'error' &&
      round.calls.length === 0 &&
      validatedTasks.has(Number(generation.id))
    )
      continue;
    if (
      round.message.stopReason === 'aborted' ||
      round.message.stopReason === 'error' ||
      round.message.stopReason === 'deferred'
    )
      return unsupported('assistant-aborted');
    // A source-qualified author continuation can follow a natural answer. It
    // bounds the error suffix there; author inputs alone never reset its count.
    if (
      round.calls.length === 0 &&
      seenCurrent &&
      scope.inputOrigin !== undefined &&
      entry.id < boundary &&
      input.naturalAnswerIds?.has(Number(entry.id)) === true &&
      round.message.stopReason === 'stop' &&
      generation.state.status === 'terminal' &&
      generation.state.outcome.status === 'completed' &&
      (generation.state.outcome.result as { entryId?: unknown } | null)?.entryId === entry.id
    ) {
      const stop = flushActiveAcpEpoch();
      return stop ?? { kind: 'continue', consecutive };
    }
    if (
      round.calls.length === 0 ||
      new Set(round.calls.map((call) => call.id)).size !== round.calls.length
    )
      return unsupported('empty-or-duplicate-call');
    const isCurrent = entry.id === scope.assistantId;
    const witness = input.witnessedRounds.get(Number(generation.id));
    if (
      witness === undefined ||
      witness.conversationId !== scope.conversationId ||
      witness.submissionId !== scope.submissionId ||
      witness.requestId !== scope.requestId ||
      witness.inputEntryId !== scope.inputEntryId ||
      witness.taskId !== Number(generation.id) ||
      witness.assistantId !== Number(entry.id)
    )
      return unsupported('round-origin-witness-missing');
    let currentTools: readonly number[] | undefined;
    if (isCurrent) {
      seenCurrent = true;
      if (!('checkpoint' in generation.state) || generation.state.checkpoint === undefined)
        return unsupported('current-checkpoint-missing');
      const checkpoint = generation.state.checkpoint as unknown as GenerationCheckpoint;
      if (
        checkpoint.phase !== 'tools' ||
        checkpoint.assistant !== entry.id ||
        checkpoint.pending.length !== 0
      )
        return unsupported('current-checkpoint-mismatch');
      currentTools = checkpoint.tools;
    } else {
      if (
        generation.state.status !== 'terminal' ||
        generation.state.outcome.status !== 'completed' ||
        (generation.state.outcome.result as { entryId?: unknown } | null)?.entryId !== entry.id
      )
        return unsupported('prior-generation-outcome');
    }
    const results = entries.filter(
      (candidate) =>
        candidate.id > entry.id &&
        candidate.id < newerAssistantId &&
        resultOf(candidate) !== undefined,
    );
    if (results.length !== round.calls.length) return unsupported('result-pairing-incomplete');
    const ordered = round.calls.map((call) =>
      results.filter((candidate) => resultOf(candidate)!.toolCallId === call.id),
    );
    if (ordered.some((matches) => matches.length !== 1))
      return unsupported('result-pairing-ambiguous');
    if (
      isCurrent &&
      (scope.resultEntryIds.length !== ordered.length ||
        ordered.some((matches, index) => matches[0].id !== scope.resultEntryIds[index]))
    )
      return unsupported('current-result-ids-mismatch');
    if (
      witness.resultEntryIds.length !== ordered.length ||
      ordered.some((matches, index) => matches[0].id !== witness.resultEntryIds[index])
    )
      return unsupported('round-origin-result-mismatch');
    const resultTasks = new Set<number>();
    let allError = true;
    for (let index = 0; index < ordered.length; index++) {
      const resultEntry = ordered[index][0];
      const result = resultOf(resultEntry)!;
      const task = tasks.get(Number(resultEntry.byTaskId));
      if (
        task === undefined ||
        task.kind !== 'pi.tool' ||
        Number(task.conversationId) !== scope.conversationId ||
        Number(task.owner) !== Number(generation.id) ||
        task.abortRequested ||
        task.state.status !== 'terminal'
      )
        return unsupported('tool-ownership');
      if (resultTasks.has(Number(task.id))) return unsupported('duplicate-tool-task');
      resultTasks.add(Number(task.id));
      const call = round.calls[index];
      if (
        (task.input as { assistant?: unknown } | null)?.assistant !== entry.id ||
        (task.input as { callId?: unknown } | null)?.callId !== call.id ||
        result.toolName !== call.name
      )
        return unsupported('tool-call-mismatch');
      const outcome = task.state.outcome;
      if (outcome.status !== 'completed' && outcome.status !== 'failed')
        return unsupported(`tool-${outcome.status}`);
      if ((outcome.result as { entryId?: unknown } | undefined)?.entryId !== resultEntry.id)
        return unsupported('tool-result-outcome');
      if (typeof result.isError !== 'boolean') return unsupported('tool-error-unknown');
      if (outcome.status === 'failed' && !result.isError)
        return unsupported('failed-tool-with-success-result');
      allError &&= result.isError;
    }
    if (currentTools !== undefined) {
      if (
        currentTools.length !== resultTasks.size ||
        currentTools.some((id) => !resultTasks.has(id))
      )
        return unsupported('tool-task-set-mismatch');
    }
    validatedTasks.add(Number(generation.id));
    const epochKey = acpEpochKeyOf(round.calls, scope.requestId);
    if (!allError) {
      if (epochKey === undefined || epochKey !== activeAcpEpoch) {
        const stop = flushActiveAcpEpoch();
        if (stop) return stop;
      } else {
        activeAcpEpoch = undefined;
      }
      return { kind: 'continue', consecutive };
    }
    newerAssistantId = Number(entry.id);
    if (epochKey !== undefined) {
      if (activeAcpEpoch !== epochKey) {
        const stop = flushActiveAcpEpoch();
        if (stop) return stop;
        activeAcpEpoch = epochKey;
      }
    } else {
      const stop = flushActiveAcpEpoch();
      if (stop) return stop;
      consecutive++;
      if (consecutive === 3) return { kind: 'stop', consecutive: 3 };
    }
  }
  if (!seenCurrent) return unsupported('current-round-missing');
  if (!input.completeToInput || !byId.has(scope.inputEntryId)) return unsupported('scan-exhausted');
  const admittedInput = byId.get(scope.inputEntryId)!;
  if (
    admittedInput.kind !== 'pi.user' ||
    admittedInput.model?.length !== 1 ||
    admittedInput.model[0].role !== 'user'
  )
    return unsupported('input-entry-mismatch');
  const stop = flushActiveAcpEpoch();
  return stop ?? { kind: 'continue', consecutive };
}
