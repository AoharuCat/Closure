import { getLogger } from '@closure/shell-core/logger';
import type { PiTextCarrierContext } from '@closure/pi-runtime-host/runtime/piDurable/piTextCarrier';
import {
  acquireAttemptFor,
  BREAKER_COOLDOWN_MS,
  BREAKER_THRESHOLD,
  BREAKER_WINDOW_MS,
  clearBreakerTaskFor,
  recordFailureOnceForTask,
  recordSuccessFor,
  releaseProbe,
  type BreakerAttemptAcquisition,
  type BreakerFailureTransition,
} from '@closure/shell-core/ipc/circuitBreaker';

export function nativeBreakerTaskKey(native?: PiTextCarrierContext): string | undefined {
  const prep = native?.preparation;
  if (!prep || prep.kind === 'compaction-summary') return undefined;
  const witness = prep.witness;
  return witness
    ? `gen:${witness.projectPath}:${witness.conversationId}:${witness.taskId}`
    : undefined;
}

export function acquireBreakerAttemptSafe(
  keyId: string,
  modelId: string,
): BreakerAttemptAcquisition {
  try {
    return acquireAttemptFor(keyId, modelId);
  } catch (err) {
    getLogger().warn(
      { err: err instanceof Error ? err.message : String(err), keyId, modelId },
      'circuit breaker acquire threw — treating as closed (call proceeds)',
    );
    return {
      admitted: true,
      key: `${keyId}::${modelId}`,
      verdict: { kind: 'closed' },
      isProbe: false,
    };
  }
}

export function releaseProbeSafe(
  key: string,
  epoch: number,
  succeeded: boolean | 'abort',
): BreakerFailureTransition | undefined {
  try {
    return releaseProbe(key, epoch, succeeded).transition;
  } catch (err) {
    getLogger().warn(
      { err: err instanceof Error ? err.message : String(err), key, epoch, succeeded },
      'circuit breaker probe release threw — state unchanged',
    );
    return undefined;
  }
}

export function recordFailureSafeForTask(
  keyId: string,
  modelId: string,
  taskKey?: string,
): BreakerFailureTransition {
  try {
    return recordFailureOnceForTask(keyId, modelId, taskKey).transition;
  } catch (err) {
    getLogger().warn(
      { keyId, modelId, err: err instanceof Error ? err.message : String(err) },
      'model-gateway: breaker recordFailure failed; continuing degraded',
    );
    return 'counted';
  }
}

export function recordSuccessSafe(keyId: string, modelId: string): void {
  try {
    recordSuccessFor(keyId, modelId);
  } catch (err) {
    getLogger().warn(
      { err: err instanceof Error ? err.message : String(err), keyId, modelId },
      'circuit breaker success record threw — state unchanged',
    );
  }
}

export function clearBreakerTaskSafe(keyId: string, modelId: string, taskKey?: string): void {
  clearBreakerTaskFor(keyId, modelId, taskKey);
}

export function logBreakerTransition(
  keyId: string,
  modelId: string,
  transition: BreakerFailureTransition,
): void {
  if (transition === 'opened') {
    getLogger().warn(
      {
        keyId,
        modelId,
        windowMs: BREAKER_WINDOW_MS,
        threshold: BREAKER_THRESHOLD,
        cooldownMs: BREAKER_COOLDOWN_MS,
      },
      'circuit breaker OPEN — rolling-window eligible failures reached threshold',
    );
  } else if (transition === 'reopened') {
    getLogger().warn(
      { keyId, modelId, cooldownMs: BREAKER_COOLDOWN_MS },
      'circuit breaker half-open probe failed — REOPENED for another cooldown',
    );
  }
}
