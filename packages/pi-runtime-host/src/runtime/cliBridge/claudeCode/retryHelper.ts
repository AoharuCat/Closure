import type { CliTurnCallbacks, CliTurnCompletion, ModelProtocol } from '@closure/shared-contracts';
import {
  DEFAULT_TRANSIENT_RETRY_DELAYS_MS,
  withPolicyRetry,
  type RetryAttemptContext,
  type RetrySleepFn,
} from '@closure/model-protocols';
import { notifyModelRetryEvent } from '@closure/shell-core/model/modelRetryContext';
import { ClaudeCliTurnError } from './sdkSession';

export interface ClaudeTurnRetryOptions {
  readonly modelId: string;
  readonly protocol: ModelProtocol;
  readonly signal: AbortSignal;
  readonly callbacks: CliTurnCallbacks;
  readonly delaysMs?: readonly number[];
  readonly retrySleep?: RetrySleepFn;
}

/**
 * Wraps a Claude CLI turn execution with transient policy retry while preserving
 * `ClaudeCliTurnError` telemetry (`usage` / `usageComplete: false`) from any active
 * attempt (including mid-turn abort or source-drift) without masking `AbortError`
 * before attempt start or during backoff sleep (where `lastTurnError` is cleared).
 */
export async function runClaudeTurnWithPolicyRetry(
  options: ClaudeTurnRetryOptions,
  executeAttempt: (
    retryCtx: RetryAttemptContext,
    observedCallbacks: CliTurnCallbacks,
  ) => Promise<CliTurnCompletion>,
): Promise<CliTurnCompletion> {
  const delaysMs = options.delaysMs ?? DEFAULT_TRANSIENT_RETRY_DELAYS_MS;
  let lastTurnError: ClaudeCliTurnError | undefined;
  try {
    return await withPolicyRetry(
      async (retryCtx) => {
        lastTurnError = undefined;
        const observedCallbacks: CliTurnCallbacks = {
          ...options.callbacks,
          onDelta(field, text) {
            if (field === 'text' && text.length > 0) retryCtx.markChunkEmitted();
            options.callbacks.onDelta(field, text);
          },
          async onAssistant(batch) {
            if (batch.text.length > 0 || batch.toolCalls.length > 0) retryCtx.markChunkEmitted();
            return options.callbacks.onAssistant(batch);
          },
        };
        try {
          return await executeAttempt(retryCtx, observedCallbacks);
        } catch (err) {
          if (err instanceof ClaudeCliTurnError) lastTurnError = err;
          throw err;
        }
      },
      {
        idempotent: true,
        delaysMs,
        maxAttempts: delaysMs.length + 1,
        signal: options.signal,
        ...(options.retrySleep ? { sleep: options.retrySleep } : {}),
        onRetry(info) {
          lastTurnError = undefined;
          notifyModelRetryEvent(
            {
              attempt: info.attempt,
              maxRetries: info.maxRetries,
              delayMs: info.delayMs,
              nextRetryAt: info.nextRetryAt,
              reasonCode: info.reasonCode,
              modelId: options.modelId,
              protocol: options.protocol,
            },
            options.callbacks.onRetry,
          );
        },
      },
    );
  } catch (retryError) {
    throw lastTurnError ?? retryError;
  }
}
