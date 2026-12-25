import { ProtocolCapabilityError } from '@closure/model-protocols';
import type {
  CliCapabilities,
  CliGenerationMessage,
  CliTurnInput,
  GenerationUsage,
  PiNativeGenerationControls,
  ThinkingControl,
} from '@closure/shared-contracts';
import type { Usage } from '@earendil-works/pi-ai';
import { getLogger } from '@closure/shell-core/logger';
import {
  ACP_BOUNDARY_ENDED_CANCEL_REASON,
  ACP_SUPPLEMENT_RETIRE_REASON,
  AntigravityAcpBoundaryRetireError,
  isAcpBoundaryRetireError,
  providerFailureText,
} from './antigravityAcpAdapterHelpers';
import { isAcpTerminalParkError } from './antigravityAcpTurnHelpers';
import type { NativeReleasePhase } from './nativeReleaseGuard';

export const ACP_TERMINAL_COMMITTED_CANCEL_REASON = 'native-terminal-committed';

export type NativeReleaseDenyBranch = 'attemptMismatch' | 'nativeCompleted' | 'closed' | 'aborted';

export function resolveNativeReleaseDenyBranch(state: {
  readonly attemptMismatch: boolean;
  readonly nativeCompleted: boolean;
  readonly closed: boolean;
  readonly inputAborted: boolean;
  readonly controllerAborted: boolean;
  readonly controllerAbortReason?: unknown;
}): NativeReleaseDenyBranch | undefined {
  if (state.attemptMismatch) return 'attemptMismatch';
  if (state.inputAborted) return 'aborted';
  if (
    state.nativeCompleted &&
    (!state.controllerAborted || isAcpBoundaryRetireError(state.controllerAbortReason))
  ) {
    return 'nativeCompleted';
  }
  if (state.controllerAborted) return 'aborted';
  if (state.closed) return 'closed';
  return undefined;
}

/**
 * Enforces fail-closed release admission while:
 * 1. Recording the exact deny branch (`attemptMismatch`/`nativeCompleted`/`closed`/`aborted`) in diagnostics;
 * 2. Preserving `cli-native-input-media-not-admitted` for genuine input-media access and non-completion denials;
 * 3. Converging late non-media composed releases after `nativeCompleted` as a boundary retire so they never
 *    poison `firstFailure` or destroy the shared `preparedAnchor` used by concurrent background compaction.
 */
export function assertOrRetireNativeRelease(state: {
  readonly attemptMismatch: boolean;
  readonly nativeCompleted: boolean;
  readonly closed: boolean;
  readonly inputAborted: boolean;
  readonly controllerAborted: boolean;
  readonly controllerAbortReason?: unknown;
  readonly hasFailure: boolean;
  readonly mediaAccess: boolean;
  readonly releasePhase: NativeReleasePhase;
}): void {
  const branch = resolveNativeReleaseDenyBranch(state);
  if (branch === undefined) return;
  getLogger().warn(
    {
      component: 'native-external-turn',
      phase: state.mediaAccess ? 'input-media-release-denied' : 'composed-release-denied',
      branch,
      releasePhase: state.releasePhase,
      mediaAccess: state.mediaAccess,
      closed: state.closed,
      nativeCompleted: state.nativeCompleted,
    },
    'Native external turn release denied',
  );
  if (!state.mediaAccess && branch === 'nativeCompleted' && !state.hasFailure) {
    throw new AntigravityAcpBoundaryRetireError(ACP_TERMINAL_COMMITTED_CANCEL_REASON);
  }
  throw new Error('cli-native-input-media-not-admitted');
}

export function buildNormalCloseAbortReason(
  nativeBoundaryStop: string | undefined,
  nativeCompleted: boolean,
): Error {
  if (nativeBoundaryStop === ACP_SUPPLEMENT_RETIRE_REASON) {
    return new AntigravityAcpBoundaryRetireError(nativeBoundaryStop);
  }
  if (nativeCompleted) {
    return new AntigravityAcpBoundaryRetireError(ACP_TERMINAL_COMMITTED_CANCEL_REASON);
  }
  return new DOMException(
    nativeBoundaryStop ?? 'native run completed; no provider continuation',
    'AbortError',
  );
}

export function createTerminalRetireAbortProxy(controller: AbortController): AbortController {
  return {
    get signal() {
      return controller.signal;
    },
    abort() {
      if (!controller.signal.aborted) {
        controller.abort(
          new AntigravityAcpBoundaryRetireError(ACP_TERMINAL_COMMITTED_CANCEL_REASON),
        );
      }
    },
  } as AbortController;
}

export function isTerminalCompletionRetireFailure(input: {
  readonly nativeCompleted: boolean;
  readonly inputAborted: boolean;
  readonly hasFirstFailure: boolean;
  readonly error: unknown;
}): boolean {
  return (
    input.nativeCompleted &&
    !input.inputAborted &&
    !input.hasFirstFailure &&
    (isAcpBoundaryRetireError(input.error) || isAcpTerminalParkError(input.error))
  );
}

export function isAcpCancelBoundaryRetireReason(cancelReason: string | undefined): boolean {
  return (
    cancelReason === ACP_BOUNDARY_ENDED_CANCEL_REASON ||
    cancelReason === ACP_TERMINAL_COMMITTED_CANCEL_REASON
  );
}

export function assertCliInvocationCapabilities(
  capabilities: CliCapabilities,
  input: {
    mode: CliTurnInput['mode'];
    generation?: PiNativeGenerationControls;
    maxOutputTokens?: number;
    thinking?: ThinkingControl;
  },
): void {
  const reject = (reason: string): never => {
    throw new ProtocolCapabilityError(reason);
  };
  if (
    !capabilities.text ||
    capabilities.toolIsolation !== 'verified' ||
    (input.mode === 'closure-tools' && !capabilities.closureTools)
  )
    reject('cli-native-capability-unavailable');
  if (input.generation?.outputSchema !== undefined && !capabilities.structuredOutput)
    reject('cli-native-json-unsupported');
  if (input.maxOutputTokens !== undefined && !capabilities.outputTokenLimit)
    reject('cli-native-output-cap-unsupported');
  if (input.generation?.temperature !== undefined) reject('cli-native-temperature-unsupported');
  if (input.generation?.cacheControl !== undefined) reject('cli-native-cache-control-unsupported');
  if (
    input.thinking &&
    input.thinking.level !== 'auto' &&
    !capabilities.thinkingLevels?.includes(input.thinking.level)
  )
    reject('cli-native-thinking-unsupported');
}

export async function closeAndAttachCleanupFailure(
  fn: (() => Promise<void>) | undefined,
  key: string,
  currentFailure: unknown,
): Promise<unknown> {
  try {
    await fn?.();
  } catch (cleanup) {
    if (currentFailure instanceof Error) Object.assign(currentFailure, { [key]: cleanup });
    else return currentFailure ?? cleanup;
  }
  return currentFailure;
}

export function shouldPreserveAcpPreparedAnchor(
  closed: boolean,
  controllerAborted: boolean,
  outerSignalAborted: boolean,
  boundaryRetired: boolean,
  valueSignal: AbortSignal,
  error: unknown,
): boolean {
  return (
    !closed &&
    !controllerAborted &&
    !outerSignalAborted &&
    (isAcpBoundaryRetireError(error) ||
      isAcpTerminalParkError(error) ||
      (boundaryRetired && valueSignal.aborted && isAcpBoundaryRetireError(valueSignal.reason)))
  );
}

export function mapGenerationUsageToPiUsage(usage: GenerationUsage | undefined): Usage | undefined {
  if (usage === undefined) return undefined;
  return {
    ...(usage.promptTokens === undefined ? {} : { input: usage.promptTokens }),
    ...(usage.completionTokens === undefined ? {} : { output: usage.completionTokens }),
    ...(usage.totalTokens === undefined ? {} : { totalTokens: usage.totalTokens }),
    ...(usage.thinkingTokens === undefined ? {} : { reasoning: usage.thinkingTokens }),
    ...(usage.cacheReadTokens === undefined ? {} : { cacheRead: usage.cacheReadTokens }),
    ...(usage.cacheWriteTokens === undefined ? {} : { cacheWrite: usage.cacheWriteTokens }),
  } as Usage;
}

export function mergeMonotonicGenerationUsage(
  current: GenerationUsage | undefined,
  incoming: GenerationUsage,
): GenerationUsage | undefined {
  const next = { ...current };
  for (const [key, value] of Object.entries(incoming)) {
    const field = key as keyof GenerationUsage;
    if (value !== undefined && next[field] !== undefined && value < next[field]!) return undefined;
    if (value !== undefined) next[field] = value;
  }
  return next;
}

export function sumGenerationUsages(
  snapshots: Iterable<GenerationUsage | undefined>,
): GenerationUsage | undefined {
  const total: GenerationUsage = {};
  for (const usage of snapshots) {
    if (!usage) continue;
    for (const [key, value] of Object.entries(usage)) {
      const field = key as keyof GenerationUsage;
      if (value !== undefined) total[field] = (total[field] ?? 0) + value;
    }
  }
  return Object.keys(total).length ? total : undefined;
}

export function splitProjectedSystemAndHistory(
  wireMessages: readonly CliGenerationMessage[],
  fallbackSystem: string,
): { system: string; history: CliGenerationMessage[] } {
  const systemMessage = wireMessages.find(
    (message): message is Extract<CliGenerationMessage, { role: 'system' }> =>
      message.role === 'system',
  );
  const system =
    systemMessage && typeof systemMessage.content === 'string' && systemMessage.content.length > 0
      ? systemMessage.content
      : fallbackSystem;
  return { system, history: wireMessages.filter((message) => message.role !== 'system') };
}

export interface SyncSqlReader {
  getSync<R extends object = Record<string, unknown>>(
    sql: string,
    ...params: unknown[]
  ): R | undefined;
  allSync<R extends object = Record<string, unknown>>(sql: string, ...params: unknown[]): R[];
}

export function verifySummaryOriginInTx(
  tx: SyncSqlReader,
  input: {
    readonly conversationId: string;
    readonly nativeConversationId: number;
    readonly actor: string;
    readonly attemptId: string;
    readonly taskId: string;
    readonly nativeTaskId: number;
    readonly carrierAttempt: number | undefined;
    readonly modelProvider: string;
    readonly modelId: string;
    readonly originalRequestId: string;
  },
): { readonly background: boolean } {
  const row = tx.getSync<{
    conversation_id: string;
    task_id: string;
    phase: string;
    carrier_attempt: number;
    actor: string;
    model_provider: string;
    model_id: string;
    outcome_json: string;
  }>('SELECT * FROM closure_pi_attempts WHERE attempt_id=?', input.attemptId);
  const task = tx.getSync<{ record: string }>(
    'SELECT record FROM tasks WHERE id=?',
    input.nativeTaskId,
  );
  const native = task ? JSON.parse(task.record) : undefined;
  const invocation = row ? JSON.parse(row.outcome_json).cliInvocation : undefined;
  if (
    !row ||
    row.conversation_id !== input.conversationId ||
    row.task_id !== input.taskId ||
    row.phase !== 'compaction-summary' ||
    row.carrier_attempt !== input.carrierAttempt ||
    row.actor !== input.actor ||
    row.model_provider !== input.modelProvider ||
    row.model_id !== input.modelId ||
    invocation?.originalRequestId !== input.originalRequestId ||
    invocation?.taskId !== input.taskId ||
    native?.id !== input.nativeTaskId ||
    native.kind !== 'pi.compaction' ||
    native.conversationId !== input.nativeConversationId
  ) {
    throw new Error('cli-native-summary-join-origin-mismatch');
  }
  return { background: native.background === true };
}

export function verifySummaryPlacementInTx(
  tx: SyncSqlReader,
  input: {
    readonly conversationId: string;
    readonly nativeConversationId: number;
    readonly attemptId: string;
    readonly taskId: string;
    readonly firstKept: string | undefined;
    readonly result: unknown;
  },
): void {
  const result =
    input.result !== null && typeof input.result === 'object' && !Array.isArray(input.result)
      ? (input.result as { entryId?: unknown; submissionId?: unknown })
      : undefined;
  if (!result) throw new Error('cli-native-summary-join-result-unavailable');
  let entryId = result.entryId;
  if (result.submissionId !== undefined) {
    const placed = tx.getSync<{ record: string }>(
      'SELECT record FROM submissions WHERE id=?',
      Number(result.submissionId),
    );
    const submission = placed ? JSON.parse(placed.record) : undefined;
    if (
      submission?.type !== 'write' ||
      submission.status !== 'done' ||
      submission.conversationId !== input.nativeConversationId ||
      submission.requestId !== `compaction:${input.taskId}`
    ) {
      throw new Error('cli-native-summary-join-submission-mismatch');
    }
    entryId = submission.entry;
  }
  const placement = tx.allSync<{ summary_entry_id: string; first_kept: string }>(
    'SELECT summary_entry_id,first_kept FROM closure_pi_compaction WHERE conversation_id=? AND attempt_id=? LIMIT 2',
    input.conversationId,
    input.attemptId,
  );
  if (
    placement.length !== 1 ||
    placement[0].summary_entry_id !== String(entryId) ||
    placement[0].first_kept !== input.firstKept
  ) {
    throw new Error('cli-native-summary-join-placement-mismatch');
  }
}

export async function assertSummaryAnchorOrDegrade(input: {
  readonly taskId: string;
  readonly inputAborted: boolean;
  readonly controllerAborted: boolean;
  readonly check: () => Promise<void>;
}): Promise<void> {
  try {
    await input.check();
  } catch (error) {
    if (input.inputAborted || input.controllerAborted) throw error;
    getLogger().warn(
      {
        component: 'native-external-turn',
        phase: 'bg-compaction-completion-degraded',
        taskId: input.taskId,
        error: providerFailureText(error),
      },
      'Background compaction completion verification degraded after committed generation',
    );
  }
}

export interface SummaryAdmissionCandidate<
  TCarrier extends { readonly phase: string; readonly task: string },
> {
  readonly carrier: TCarrier;
  readonly intermediateRollingChunk?: boolean;
  readonly invocation: {
    originalAdmission(): { readonly attemptId: string; readonly taskId: string } | undefined;
  };
}

export interface SealedSummaryAdmission<TCarrier> {
  readonly attemptId: string;
  readonly taskId: string;
  readonly carrier: TCarrier;
  readonly originalRequestId: string;
}

export function collectSealedSummaryAdmissions<
  TCarrier extends { readonly phase: string; readonly task: string },
>(
  records: Iterable<SummaryAdmissionCandidate<TCarrier>>,
  originalRequestId: string,
): SealedSummaryAdmission<TCarrier>[] {
  const byTask = new Map<
    string,
    SealedSummaryAdmission<TCarrier> & { readonly intermediate: boolean }
  >();
  for (const r of records) {
    const admission = r.invocation.originalAdmission();
    if (r.carrier.phase !== 'compaction-summary' || !admission) continue;
    const intermediate = r.intermediateRollingChunk === true;
    const prev = byTask.get(r.carrier.task);
    if (!prev || prev.intermediate || !intermediate) {
      byTask.set(r.carrier.task, {
        ...admission,
        carrier: r.carrier,
        originalRequestId,
        intermediate,
      });
    }
  }
  return [...byTask.values()].map(({ intermediate: _intermediate, ...entry }) => entry);
}

export function findLatestFinalSummaryAdmission<
  TCarrier extends { readonly phase: string; readonly task: string },
>(
  records: Iterable<SummaryAdmissionCandidate<TCarrier>>,
  taskId: string,
  originalRequestId: string,
): SealedSummaryAdmission<TCarrier> | undefined {
  let latest: SealedSummaryAdmission<TCarrier> | undefined;
  for (const r of records) {
    if (
      r.carrier.phase !== 'compaction-summary' ||
      r.carrier.task !== taskId ||
      r.intermediateRollingChunk
    )
      continue;
    const admission = r.invocation.originalAdmission();
    if (admission) latest = { ...admission, carrier: r.carrier, originalRequestId };
  }
  return latest;
}

export async function runPostDoneSummaryMaintenance<T extends { readonly taskId: string }>(input: {
  readonly seal: () => Promise<readonly T[]>;
  readonly inspectOrigin: (record: T) => Promise<{ readonly background: boolean }>;
  readonly waitAndVerify: (record: T) => Promise<{ readonly outcomeStatus: string }>;
  readonly validateFinal: () => Promise<void>;
  readonly abortTask: (taskId: string) => Promise<unknown>;
  readonly isOuterAborted: () => boolean;
  readonly log: (message: string) => void;
}): Promise<void> {
  const owned = await input.seal();
  const abortAll = () => Promise.allSettled(owned.map((record) => input.abortTask(record.taskId)));
  for (const record of owned) {
    let isBgSummary = false;
    try {
      const origin = await input.inspectOrigin(record);
      isBgSummary = origin.background;
      const { outcomeStatus } = await input.waitAndVerify(record);
      if (isBgSummary && outcomeStatus !== 'completed') {
        input.log(
          `pi dialogue host: background compaction maintenance degraded after committed answer (task=${record.taskId}, status=${outcomeStatus})`,
        );
      }
    } catch (error) {
      if (isBgSummary && !input.isOuterAborted()) {
        await input.abortTask(record.taskId).catch(() => {});
        input.log(
          `pi dialogue host: background compaction maintenance degraded after committed answer (task=${record.taskId}): ${providerFailureText(error)}`,
        );
        continue;
      }
      await abortAll();
      throw error;
    }
  }
  try {
    await input.validateFinal();
  } catch (error) {
    await abortAll();
    throw error;
  }
}
