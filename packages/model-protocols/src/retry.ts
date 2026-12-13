import {
  DEFAULT_TRANSIENT_MAX_ATTEMPTS,
  DEFAULT_TRANSIENT_RETRY_DELAYS_MS,
  isPolicyRetryableError,
  withPolicyRetry,
  type RetryAttemptInfo,
  type RetrySleepFn,
} from './withPolicyRetry';

export type RetryOptions = {
  maxAttempts?: number;
  baseDelayMs?: number;
  delaysMs?: readonly number[];
  signal?: AbortSignal;
  sleep?: RetrySleepFn;
  onRetry?: (info: RetryAttemptInfo) => void;
};

/**
 * Shared retryability predicate (unified 7-step transient retry + Cloudflare 520–524):
 * delegates to `isPolicyRetryableError` so all retry paths share one single source.
 */
export function isRetryableProtocolError(err: unknown): boolean {
  return isPolicyRetryableError(err);
}

export async function withRetry<T>(fn: () => Promise<T>, opts: RetryOptions = {}): Promise<T> {
  // Unified 7-step transient backoff by default (unless caller explicitly overrides delays/attempts).
  // Non-idempotent paid media operations (image/video/audio generation) are
  // permanently locked at compile time via `withPolicyRetry({ idempotent: false, maxAttempts: 1 })`.
  const useDefaultSchedule =
    opts.delaysMs === undefined && opts.baseDelayMs === undefined && opts.maxAttempts === undefined;
  return withPolicyRetry(() => fn(), {
    idempotent: true,
    ...(useDefaultSchedule
      ? {
          delaysMs: DEFAULT_TRANSIENT_RETRY_DELAYS_MS,
          maxAttempts: DEFAULT_TRANSIENT_MAX_ATTEMPTS,
        }
      : {
          ...(opts.delaysMs !== undefined ? { delaysMs: opts.delaysMs } : {}),
          maxAttempts:
            opts.maxAttempts ??
            (opts.delaysMs !== undefined
              ? opts.delaysMs.length + 1
              : DEFAULT_TRANSIENT_MAX_ATTEMPTS),
          ...(opts.baseDelayMs !== undefined ? { baseDelayMs: opts.baseDelayMs } : {}),
        }),
    signal: opts.signal,
    ...(opts.sleep !== undefined ? { sleep: opts.sleep } : {}),
    ...(opts.onRetry !== undefined ? { onRetry: opts.onRetry } : {}),
    shouldRetry: isRetryableProtocolError,
  });
}
