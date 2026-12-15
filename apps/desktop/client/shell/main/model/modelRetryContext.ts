import { AsyncLocalStorage } from 'node:async_hooks';
import {
  DEFAULT_TRANSIENT_RETRY_DELAYS_MS,
  isLocationUnsupportedProtocolError,
  withPolicyRetry,
  type RetryAttemptContext,
  type RetrySleepFn,
} from '@closure/model-protocols';
import type { ModelRetryScope, ModelRetryStatusEvent } from '@closure/shared-contracts';

export interface ModelRetryObserverContext {
  readonly scope?: ModelRetryScope;
  readonly targetId?: string;
  readonly onRetry: (event: ModelRetryStatusEvent) => void;
}

const retryObserverStorage = new AsyncLocalStorage<ModelRetryObserverContext>();

/**
 * Runs `fn` with an ambient per-call retry observer (inherited across async boundaries).
 * Used by `agentIpc.ts`, `closureChainIpc.ts`, and Deep Inquiry `modelDriver.ts` so every
 * underlying HTTP / local / ACP / Claude Code / pi-durable retry surfaces real-time
 * `ModelRetryStatusEvent` updates without duplicating retry loops.
 */
export function runWithModelRetryObserver<T>(observer: ModelRetryObserverContext, fn: () => T): T {
  return retryObserverStorage.run(observer, fn);
}

export function currentModelRetryObserver(): ModelRetryObserverContext | undefined {
  return retryObserverStorage.getStore();
}

export function notifyModelRetryEvent(
  event: ModelRetryStatusEvent,
  explicitCallback?: (event: ModelRetryStatusEvent) => void,
): void {
  const ambient = retryObserverStorage.getStore();
  const enriched: ModelRetryStatusEvent = ambient
    ? {
        ...event,
        ...(event.scope === undefined && ambient.scope !== undefined
          ? { scope: ambient.scope }
          : {}),
        ...(event.targetId === undefined && ambient.targetId !== undefined
          ? { targetId: ambient.targetId }
          : {}),
      }
    : event;

  if (explicitCallback) {
    try {
      explicitCallback(enriched);
    } catch {
      // Observer errors must never abort retry backoff.
    }
  }
  if (ambient && ambient.onRetry !== explicitCallback) {
    try {
      ambient.onRetry(enriched);
    } catch {
      // Observer errors must never abort retry backoff.
    }
  }
}

let gatewayRetryOverrideForTest: { delaysMs?: readonly number[]; sleep?: RetrySleepFn } | null =
  null;

/** Test-only seam to inject fast deterministic retry delays / sleep into direct HTTP gateway & native location-retry calls. */
export function _setGatewayRetryPolicyForTest(
  override: { delaysMs?: readonly number[]; sleep?: RetrySleepFn } | null,
): void {
  gatewayRetryOverrideForTest = override;
}

export function getGatewayRetryPolicyForTest(): {
  readonly delaysMs?: readonly number[];
  readonly sleep?: RetrySleepFn;
} | null {
  return gatewayRetryOverrideForTest;
}

const NOOP_RETRY_CONTEXT: RetryAttemptContext = {
  attempt: 1,
  maxAttempts: 1,
  markChunkEmitted() {},
  hasEmittedChunk() {
    return false;
  },
};

/**
 * Single-layer unified 7-step transient retry wrapper for direct (non-native) HTTP/local gateway calls.
 * Native pi-durable turns (`hasNativeContext === true`) ALWAYS bypass this wrapper so a single
 * admitted `native.preparation` / `attemptId` / `physicalAccounting` / Arc witness is NEVER reused
 * across multiple physical requests; native HTTP retries live exclusively at the `pi-durable` /
 * `wrapModelsForAdmission` admission layer with a fresh `attemptId` per physical request.
 */
export function runDirectGatewayRetry<T>(
  meta: { readonly modelId: string; readonly protocol: string },
  signal: AbortSignal | undefined,
  hasNativeContext: boolean,
  fn: (ctx: RetryAttemptContext) => Promise<T>,
  options?: { readonly onlyLocationUnsupported?: boolean },
): Promise<T> {
  if (hasNativeContext) {
    return fn(NOOP_RETRY_CONTEXT);
  }
  const delaysMs = gatewayRetryOverrideForTest?.delaysMs ?? DEFAULT_TRANSIENT_RETRY_DELAYS_MS;
  const sleep = gatewayRetryOverrideForTest?.sleep;
  return withPolicyRetry(fn, {
    idempotent: true,
    delaysMs,
    maxAttempts: delaysMs.length + 1,
    signal,
    ...(sleep ? { sleep } : {}),
    ...(options?.onlyLocationUnsupported === true
      ? { shouldRetry: (err: unknown) => isLocationUnsupportedProtocolError(err) }
      : {}),
    onRetry(info) {
      notifyModelRetryEvent({
        attempt: info.attempt,
        maxRetries: info.maxRetries,
        delayMs: info.delayMs,
        nextRetryAt: info.nextRetryAt,
        reasonCode: info.reasonCode,
        modelId: meta.modelId,
        protocol: meta.protocol,
      });
    },
  });
}

export function resolveDefaultPiRetryPolicy(defaultMaxRetries: number): {
  enabled: boolean;
  maxRetries: number;
  baseDelayMs: number;
  maxDelayMs: number;
} {
  const testDelays = gatewayRetryOverrideForTest?.delaysMs;
  if (!testDelays) {
    return {
      enabled: true,
      maxRetries: defaultMaxRetries,
      baseDelayMs: 2_000,
      maxDelayMs: 300_000,
    };
  }
  return {
    enabled: testDelays.length > 0,
    maxRetries: testDelays.length,
    baseDelayMs: testDelays[0] ?? 10,
    maxDelayMs: Math.max(...testDelays, 10),
  };
}
