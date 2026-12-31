import {
  DEFAULT_TRANSIENT_RETRY_DELAYS_MS,
  isPolicyRetryableError,
  withPolicyRetry,
  type RetryAttemptContext,
  type RetrySleepFn,
} from '@closure/model-protocols';
import type {
  CliTurnCallbacks,
  CliTurnInput,
  CliTurnQualification,
} from '@closure/shared-contracts';
import type {
  L3AgyBridgeRegistry as AgyBridgeRegistry,
  L3BridgeSessionRecord as BridgeSessionRecord,
} from '@closure/shell-core/core/l3RuntimePorts';
import { notifyModelRetryEvent } from '@closure/shell-core/model/modelRetryContext';
import { attachRunPhaseCallback, emitCliRunPhase, getRunPhaseCallback } from './acpPriorityContext';
import { isRetryableAcpSilentError } from './antigravityAcpHangGuards';
import type { AntigravityAcpHostPool } from './antigravityAcpHostPool';
import type { PreparedAgyAcpLaunch } from './antigravityAcpLaunch';
import type { AgyAcpQuotaPolicySnapshot } from './antigravityAcpQuotaPolicy';
import { AntigravityAcpInputTransferError } from './antigravityAcpPromptBuilder';
import { isThoughtLevelDowngradeTrigger } from './antigravityAcpSilentPatterns';
import { AntigravityAcpStreamIdleTimeoutError } from './antigravityAcpTurnHelpers';
import {
  isUpstreamRiskControlError,
  type AcpAdaptiveConcurrencyGate,
  type AcpSlotLease,
  type AcpTurnClassification,
} from './antigravityAcpScheduler';

export function recordAcpAttemptRiskFailure(
  gate: AcpAdaptiveConcurrencyGate,
  error: unknown,
  isRetireOrPark: boolean,
): void {
  if (
    !isRetireOrPark &&
    !(error instanceof AntigravityAcpInputTransferError) &&
    isUpstreamRiskControlError(error)
  ) {
    gate.recordFailure(error);
  }
}

export function resolveAcpAttemptFailureOutcome(params: {
  readonly attemptError: unknown;
  readonly hasCommittedToolSideEffects: boolean;
  readonly pendingDraftToDiscard: boolean;
  readonly pendingReasoningToDiscard?: boolean;
  readonly outerSignalAborted: boolean;
  readonly isControlBoundary: boolean;
  readonly draftStreamRetriesUsed: number;
  readonly maxDraftRetries: number;
  readonly retryCtx: RetryAttemptContext;
  readonly discardDraft: () => void;
}): { readonly consumedDraftRetry: boolean; readonly errorToThrow: unknown } {
  const { attemptError } = params;
  if (params.hasCommittedToolSideEffects) {
    params.retryCtx.markChunkEmitted();
    if (attemptError instanceof AntigravityAcpStreamIdleTimeoutError && attemptError.retryable) {
      return {
        consumedDraftRetry: false,
        errorToThrow: new AntigravityAcpStreamIdleTimeoutError(
          attemptError.phase,
          attemptError.timeoutMs,
          attemptError.consecutiveMcpValidationFailures,
          attemptError.lastValidationFailureTool,
          true,
        ),
      };
    }
    return { consumedDraftRetry: false, errorToThrow: attemptError };
  }
  const canRetryError =
    !params.outerSignalAborted &&
    !params.isControlBoundary &&
    !isThoughtLevelDowngradeTrigger(attemptError) &&
    (isPolicyRetryableError(attemptError) || isRetryableAcpSilentError(attemptError));
  const hasAttemptsRemaining = params.retryCtx.attempt < params.retryCtx.maxAttempts;
  if (params.pendingDraftToDiscard) {
    if (
      canRetryError &&
      hasAttemptsRemaining &&
      params.draftStreamRetriesUsed < params.maxDraftRetries
    ) {
      params.discardDraft();
      return { consumedDraftRetry: true, errorToThrow: attemptError };
    }
    params.retryCtx.markChunkEmitted();
  } else if (params.pendingReasoningToDiscard && canRetryError && hasAttemptsRemaining) {
    params.discardDraft();
  }
  return { consumedDraftRetry: false, errorToThrow: attemptError };
}

export interface AntigravityAcpDependencies {
  registry(): AgyBridgeRegistry | undefined;
  homeRoot?: string;
  qualify?: (
    executable: string,
    signal?: AbortSignal,
  ) => Promise<Pick<CliTurnQualification, 'toolIsolation' | 'executableVersion'>>;
  prepareLaunch?: (executable: string, signal?: AbortSignal) => Promise<PreparedAgyAcpLaunch>;
  observeBridge?: (record: BridgeSessionRecord) => void;
  hostPool?: AntigravityAcpHostPool;
  concurrencyGate?:
    | AcpAdaptiveConcurrencyGate
    | ((accountKey: string) => AcpAdaptiveConcurrencyGate);
  retryDelaysMs?: readonly number[];
  retrySleep?: RetrySleepFn;
  readQuotaPolicy?: () => AgyAcpQuotaPolicySnapshot;
  requestTimeoutPolicy?: import('@closure/shared-contracts').RequestTimeoutPolicy;
  readRequestTimeoutPolicy?: () =>
    | import('@closure/shared-contracts').RequestTimeoutPolicy
    | undefined;
  preTextIdleTimeoutMs?: number;
  postTextIdleTimeoutMs?: number;
  prePromptRpcTimeoutMs?: number;
  terminalParkTimeoutMs?: number;
  coldMcpToolsListWaitMs?: number;
}

export function pickAcpTurnTimeouts(deps: AntigravityAcpDependencies) {
  const policy = deps.requestTimeoutPolicy ?? deps.readRequestTimeoutPolicy?.();
  return {
    preTextIdleTimeoutMs: deps.preTextIdleTimeoutMs,
    postTextIdleTimeoutMs: deps.postTextIdleTimeoutMs,
    prePromptRpcTimeoutMs: deps.prePromptRpcTimeoutMs,
    terminalParkTimeoutMs: deps.terminalParkTimeoutMs,
    ...(deps.coldMcpToolsListWaitMs !== undefined
      ? { coldMcpToolsListWaitMs: deps.coldMcpToolsListWaitMs }
      : {}),
    ...(policy ? { requestTimeoutPolicy: policy } : {}),
  };
}

export function forwardRunPhaseCallback(target: CliTurnCallbacks, source: CliTurnCallbacks): void {
  attachRunPhaseCallback(target, getRunPhaseCallback(source));
}

export function acquireAcpSlotWithPhase(
  gate: AcpAdaptiveConcurrencyGate,
  classification: AcpTurnClassification,
  signal: AbortSignal,
  callbacks: CliTurnCallbacks,
): Promise<AcpSlotLease> {
  return gate.acquireSlot({
    priority: classification.priority,
    depth: classification.depth,
    signal,
    onQueued(info) {
      emitCliRunPhase(callbacks, {
        phase: 'queued_slot',
        detailKey: 'acp_queue',
        startedAtMs: Date.now(),
        queuePosition: info.queuePosition,
        activeHolders: info.activeHolders,
        slotLimit: info.slotLimit,
      });
    },
  });
}

export function runAcpTurnWithPolicyRetry<T>(
  input: Pick<CliTurnInput, 'modelId' | 'protocol'>,
  callbacks: Pick<CliTurnCallbacks, 'onRetry'>,
  options: {
    readonly signal: AbortSignal;
    readonly delaysMs?: readonly number[];
    readonly sleep?: RetrySleepFn;
  },
  fn: (retryCtx: RetryAttemptContext) => Promise<T>,
): Promise<T> {
  const delaysMs = options.delaysMs ?? DEFAULT_TRANSIENT_RETRY_DELAYS_MS;
  return withPolicyRetry(fn, {
    idempotent: true,
    delaysMs,
    maxAttempts: delaysMs.length + 1,
    signal: options.signal,
    ...(options.sleep ? { sleep: options.sleep } : {}),
    onRetry(info) {
      emitCliRunPhase(callbacks as CliTurnCallbacks, {
        phase: 'retrying',
        startedAtMs: Date.now(),
      });
      const retryEvent = {
        attempt: info.attempt,
        maxRetries: info.maxRetries,
        delayMs: info.delayMs,
        nextRetryAt: info.nextRetryAt,
        reasonCode: info.reasonCode,
        modelId: input.modelId,
        protocol: input.protocol,
      };
      if (callbacks.onRetry) {
        try {
          callbacks.onRetry(retryEvent);
        } catch {}
        return;
      }
      notifyModelRetryEvent(retryEvent);
    },
  });
}
