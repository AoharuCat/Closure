import type { Context } from '@earendil-works/chord/context';
import type { JsonValue } from '@earendil-works/chord/json';
import { LiveDoc } from '@earendil-works/pi-durable';
import type {
  EntryRecord,
  EntryId,
  GenerationCheckpoint,
  Harness,
  HookApi,
  Storage,
  TaskRecord,
} from '@earendil-works/pi-durable';
import type { WorkbenchInputOrigin } from './workbenchInputOrigin';
import {
  classifyNativeToolErrorSuffix,
  TOOL_ERROR_ROUND_SCAN_LIMIT,
  type NativeToolRoundScope,
  type ToolErrorRoundVerdict,
} from './toolErrorRounds';

export interface NativeToolRoundObservation {
  readonly scope: NativeToolRoundScope;
  readonly verdict: ToolErrorRoundVerdict;
}

export const TOOL_ERROR_ORIGIN_MEMO = 'closure.tool-error-origin';

/** Host-owned reader revalidates the existing native Workbench origin, not labels. */
export type NativeToolInputQualifier = (
  inputs: readonly number[],
  candidate?: unknown,
) => Promise<WorkbenchInputOrigin | undefined>;
export interface QualifiedNativeToolInputScope {
  readonly live: {
    readonly run?: {
      readonly taskId: unknown;
      readonly inputs: readonly number[];
    } | null;
    readonly tools?: readonly {
      readonly status: string;
      readonly entry?: EntryId;
    }[];
    readonly [key: string]: unknown;
  };
  readonly liveInputs: number[];
  readonly submission: {
    readonly id: unknown;
    readonly type: string;
    readonly status: string;
    readonly entry?: EntryId;
    readonly conversationId: unknown;
    readonly requestId?: string;
  };
  readonly inputEntryId: EntryId;
  readonly inputOrigin: WorkbenchInputOrigin | undefined;
  readonly candidate: {
    readonly version: number;
    readonly conversationId: number;
    readonly submissionId: number;
    readonly requestId: string;
    readonly inputEntryId: number;
    readonly taskId: number;
    readonly boundaryEntryId?: number;
    readonly inputOrigin?: WorkbenchInputOrigin;
  };
  readonly existing: unknown;
}

export async function qualifyNativeToolInputScope(input: {
  readonly storage: Storage;
  readonly api: HookApi;
  readonly context: Context;
  readonly requestId: string;
  readonly qualifyInputs?: NativeToolInputQualifier;
}): Promise<QualifiedNativeToolInputScope> {
  const { storage, api, context } = input;
  const live = await api.snapshot(LiveDoc, api.conversationId, context);
  if (
    live?.run?.taskId !== api.taskId ||
    !live.run.inputs.length ||
    live.run.inputs.length > 101 ||
    new Set(live.run.inputs).size !== live.run.inputs.length
  )
    throw new Error('tool-error-rounds:run-input-scope-unsupported');
  const first = await storage.submission(live.run.inputs[0], context);
  const submission =
    first?.requestId === input.requestId
      ? first
      : await storage.submissionByRequest(api.conversationId, input.requestId, context);
  if (
    submission?.type !== 'input' ||
    !['placed', 'done'].includes(submission.status) ||
    submission.entry === undefined ||
    submission.conversationId !== api.conversationId ||
    submission.requestId !== input.requestId
  )
    throw new Error('tool-error-rounds:submission-scope-mismatch');
  const existing = await api.memo(TOOL_ERROR_ORIGIN_MEMO, context);
  const prior =
    existing !== null && typeof existing === 'object' && !Array.isArray(existing)
      ? existing.inputOrigin
      : undefined;
  let inputOrigin: WorkbenchInputOrigin | undefined;
  let inputEntryId = submission.entry;
  if (live.run.inputs.length !== 1 || live.run.inputs[0] !== submission.id) {
    inputOrigin = await input.qualifyInputs?.(live.run.inputs.map(Number), prior);
    if (
      !inputOrigin ||
      inputOrigin.conversationId !== String(api.conversationId) ||
      inputOrigin.taskId !== String(api.taskId) ||
      inputOrigin.originalRequestId !== input.requestId ||
      inputOrigin.rootEntryId !== Number(submission.entry) ||
      JSON.stringify(inputOrigin.inputs.map((item) => item.submissionId)) !==
        JSON.stringify(live.run.inputs.map(Number)) ||
      inputOrigin.inputs.some(
        (item, index) => index > 0 && item.entryId <= inputOrigin!.inputs[index - 1].entryId,
      )
    )
      throw new Error('tool-error-rounds:workbench-input-origin-unsupported');
    inputEntryId = inputOrigin.inputs.at(-1)!.entryId as EntryId;
  } else if (submission.status !== 'placed')
    throw new Error('tool-error-rounds:submission-scope-mismatch');
  const candidate = {
    version: 1,
    conversationId: Number(api.conversationId),
    submissionId: Number(submission.id),
    requestId: input.requestId,
    inputEntryId: Number(submission.entry),
    taskId: Number(api.taskId),
    ...(inputOrigin ? { boundaryEntryId: Number(inputEntryId), inputOrigin } : {}),
  };
  if (existing !== undefined && JSON.stringify(existing) !== JSON.stringify(candidate))
    throw new Error('tool-error-rounds:task-origin-memo-mismatch');
  const current = await api.snapshot(LiveDoc, api.conversationId, context);
  if (
    current?.run?.taskId !== api.taskId ||
    JSON.stringify(current.run.inputs) !== JSON.stringify(live.run.inputs)
  )
    throw new Error('tool-error-rounds:run-changed-during-observation');
  return {
    live,
    liveInputs: [...live.run.inputs],
    submission,
    inputEntryId,
    inputOrigin,
    candidate,
    existing,
  };
}

export async function qualifyNativeToolErrorRequest(input: {
  readonly storage: Storage;
  readonly harness: Harness;
  readonly api: HookApi;
  readonly context: Context;
  readonly requestId: string;
  readonly previousRound?: NativeToolRoundScope;
  readonly qualifyInputs?: NativeToolInputQualifier;
}): Promise<void> {
  const { api, context, storage, harness } = input;
  const { submission, inputEntryId, candidate, existing } =
    await qualifyNativeToolInputScope(input);
  const task = await harness.getTask(api.taskId, context);
  if (
    submission?.type !== 'input' ||
    !['placed', 'done'].includes(submission.status) ||
    submission.conversationId !== api.conversationId ||
    submission.requestId !== input.requestId ||
    task?.kind !== 'pi.generation' ||
    task.conversationId !== api.conversationId ||
    task.abortRequested ||
    !('checkpoint' in task.state) ||
    task.state.checkpoint === undefined ||
    (task.state.checkpoint as unknown as GenerationCheckpoint).phase !== 'request'
  )
    throw new Error('tool-error-rounds:prepared-request-scope-unsupported');
  const checkpoint = task.state.checkpoint as unknown as Extract<
    GenerationCheckpoint,
    { phase: 'request' }
  >;
  const page = await storage.scanEntries(
    { conversationId: api.conversationId, minEntryId: inputEntryId, maxEntryId: checkpoint.cutoff },
    TOOL_ERROR_ROUND_SCAN_LIMIT,
    undefined,
    context,
  );
  if (page.items.some((entry) => entry.kind === 'pi.user' && entry.id !== inputEntryId))
    throw new Error('tool-error-rounds:intervening-input');
  const retryProven =
    existing !== undefined && (checkpoint.attempt > 1 || checkpoint.compacted !== undefined);
  const predecessor = page.items.find((entry) => {
    if (entry.kind !== 'pi.assistant') return false;
    const message =
      entry.model?.length === 1 && entry.model[0].role === 'assistant' ? entry.model[0] : undefined;
    const sameTaskRequestFailure =
      retryProven &&
      entry.byTaskId === api.taskId &&
      message?.stopReason === 'error' &&
      !message.content.some((content) => content.type === 'toolCall');
    return !sameTaskRequestFailure;
  });
  if (predecessor !== undefined) {
    const prior = input.previousRound;
    if (
      prior === undefined ||
      prior.conversationId !== Number(api.conversationId) ||
      prior.submissionId !== Number(submission.id) ||
      prior.requestId !== input.requestId ||
      prior.inputEntryId !== Number(submission.entry) ||
      (prior.boundaryEntryId ?? prior.inputEntryId) !== Number(inputEntryId) ||
      prior.assistantId !== Number(predecessor.id) ||
      prior.taskId !== Number(predecessor.byTaskId)
    ) {
      throw new Error('tool-error-rounds:prepared-predecessor-witness-unsupported');
    }
  } else if (
    page.next !== undefined ||
    !page.items.some(
      (entry) =>
        entry.id === inputEntryId &&
        (entry.kind === 'pi.user' || entry.kind === 'closure.workbench-input'),
    )
  ) {
    throw new Error('tool-error-rounds:prepared-history-unsupported');
  }
  const final = await qualifyNativeToolInputScope(input);
  if (JSON.stringify(final.candidate) !== JSON.stringify(candidate))
    throw new Error('tool-error-rounds:run-changed-during-observation');
  const witness = await api.memo(TOOL_ERROR_ORIGIN_MEMO, candidate, context);
  if (JSON.stringify(witness) !== JSON.stringify(candidate))
    throw new Error('tool-error-rounds:task-origin-memo-mismatch');
}

/** Revalidates raw native history and its first-writer origin memo, never a compacted context. */
export async function observeNativeToolErrorRound(input: {
  readonly storage: Storage;
  readonly harness: Harness;
  readonly api: HookApi;
  readonly context: Context;
  readonly requestId: string;
  readonly assistant: EntryId;
  readonly results: readonly EntryId[];
  readonly previousRounds: readonly NativeToolRoundScope[];
  readonly qualifyInputs?: NativeToolInputQualifier;
  readonly qualifyNaturalAnswer?: (
    entry: EntryRecord,
    task: TaskRecord<JsonValue, JsonValue, JsonValue>,
  ) => Promise<boolean>;
}): Promise<NativeToolRoundObservation> {
  const { api, context, storage, harness } = input;
  const { live, liveInputs, submission, inputEntryId, inputOrigin, candidate, existing } =
    await qualifyNativeToolInputScope(input);
  if (existing === undefined)
    throw new Error('tool-error-rounds:qualified-request-witness-missing');
  if (
    live.tools?.length !== input.results.length ||
    live.tools.some((slot, index) => slot.status !== 'done' || slot.entry !== input.results[index])
  ) {
    throw new Error('tool-error-rounds:live-results-mismatch');
  }
  const generation = await harness.getTask(api.taskId, context);
  if (
    generation?.kind !== 'pi.generation' ||
    !('checkpoint' in generation.state) ||
    generation.state.checkpoint === undefined
  ) {
    throw new Error('tool-error-rounds:generation-checkpoint-missing');
  }
  const checkpoint = generation.state.checkpoint as unknown as GenerationCheckpoint;
  if (checkpoint.phase !== 'tools' || checkpoint.assistant !== input.assistant)
    throw new Error('tool-error-rounds:generation-checkpoint-mismatch');
  const scope: NativeToolRoundScope = {
    conversationId: Number(api.conversationId),
    submissionId: Number(submission.id),
    requestId: input.requestId,
    inputEntryId: Number(submission.entry),
    ...(inputOrigin ? { boundaryEntryId: Number(inputEntryId), inputOrigin } : {}),
    taskId: Number(api.taskId),
    assistantId: Number(input.assistant),
    resultEntryIds: input.results.map(Number),
  };
  const witness = await api.memo(TOOL_ERROR_ORIGIN_MEMO, context);
  if (JSON.stringify(witness) !== JSON.stringify(candidate))
    throw new Error('tool-error-rounds:round-origin-memo-mismatch');
  const page = await storage.scanEntries(
    {
      conversationId: api.conversationId,
      minEntryId: submission.entry,
      maxEntryId: Math.max(Number(input.assistant), ...scope.resultEntryIds) as EntryId,
    },
    TOOL_ERROR_ROUND_SCAN_LIMIT,
    undefined,
    context,
  );
  const ids = new Set(
    page.items.flatMap((entry) => (entry.byTaskId === undefined ? [] : [entry.byTaskId])),
  );
  const tasks = new Map<number, TaskRecord<JsonValue, JsonValue, JsonValue>>();
  for (const id of ids) {
    const task = await storage.task(id, context);
    if (task !== undefined) tasks.set(Number(id), task);
  }
  const naturalAnswerIds = new Set<number>();
  for (const entry of page.items) {
    const message =
      entry.model?.length === 1 && entry.model[0].role === 'assistant' ? entry.model[0] : undefined;
    const producer = entry.byTaskId === undefined ? undefined : tasks.get(Number(entry.byTaskId));
    if (
      !producer ||
      message?.stopReason !== 'stop' ||
      message.content.some((part) => part.type === 'toolCall')
    )
      continue;
    if (await input.qualifyNaturalAnswer?.(entry, producer)) naturalAnswerIds.add(Number(entry.id));
  }
  await qualifyNativeToolInputScope(input);
  // No awaited origin/history validation may follow this exact live-slot read.
  const stillLive = await api.snapshot(LiveDoc, api.conversationId, context);
  if (
    stillLive?.run?.taskId !== api.taskId ||
    JSON.stringify(stillLive.run.inputs) !== JSON.stringify(liveInputs) ||
    stillLive.tools?.length !== input.results.length ||
    stillLive.tools.some(
      (slot, index) => slot.status !== 'done' || slot.entry !== input.results[index],
    )
  ) {
    throw new Error('tool-error-rounds:run-changed-during-observation');
  }
  const witnessedRounds = new Map(
    [...input.previousRounds, scope].map((round) => [round.taskId, round]),
  );
  return {
    scope,
    verdict: classifyNativeToolErrorSuffix({
      scope,
      entries: page.items,
      tasks,
      witnessedRounds,
      completeToInput: page.next === undefined,
      naturalAnswerIds,
    }),
  };
}
