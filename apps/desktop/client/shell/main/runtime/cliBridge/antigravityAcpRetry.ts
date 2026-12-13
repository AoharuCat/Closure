import {
  DEFAULT_TRANSIENT_RETRY_DELAYS_MS,
  withPolicyRetry,
  type RetryAttemptContext,
  type RetrySleepFn,
} from '@closure/model-protocols';
import type {
  CliTurnCallbacks,
  CliTurnInput,
  CliTurnQualification,
} from '@closure/shared-contracts';
import type { AgyBridgeRegistry, BridgeSessionRecord } from '../../ipc/agyBridge';
import { notifyModelRetryEvent } from '../../model/modelRetryContext';
import { attachRunPhaseCallback, emitCliRunPhase, getRunPhaseCallback } from './acpPriorityContext';
import type { AntigravityAcpHostPool } from './antigravityAcpHostPool';
import type { PreparedAgyAcpLaunch } from './antigravityAcpLaunch';
import type { AgyAcpQuotaPolicySnapshot } from './antigravityAcpQuotaPolicy';
import { AntigravityAcpInputTransferError } from './antigravityAcpPromptBuilder';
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
  prePromptRpcTimeoutMs?: number;
  terminalParkTimeoutMs?: number;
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
