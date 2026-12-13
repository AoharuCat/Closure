import { classifyModelRetryReasonCode, type ModelRetryReasonCode } from '@closure/shared-contracts';
import {
  isLocationUnsupportedProtocolError,
  ProtocolHttpError,
  ProtocolTimeoutError,
  StreamInterruptedError,
} from './errors';
import { SilentStreamDropError, StreamReasoningExhaustedError } from './streamErrorClassifier';

/**
 * Single source of truth for Closure's unified 7-step escalating backoff retry policy
 * (max 7 retries = 8 total attempts):
 *   0ms (immediate) -> 3s -> 5s -> 10s -> 30s -> 1m -> 5m.
 */
export const DEFAULT_TRANSIENT_RETRY_DELAYS_MS = [
  0, 3_000, 5_000, 10_000, 30_000, 60_000, 300_000,
] as const;

export const DEFAULT_TRANSIENT_MAX_RETRIES = DEFAULT_TRANSIENT_RETRY_DELAYS_MS.length;
export const DEFAULT_TRANSIENT_MAX_ATTEMPTS = DEFAULT_TRANSIENT_MAX_RETRIES + 1;

/**
 * Cloudflare origin/gateway transient error status codes (520–524).
 * Retryable strictly when idempotent AND zero chunks/tools have been emitted.
 */
export const CLOUDFLARE_RETRYABLE_STATUS_CODES: ReadonlySet<number> = new Set([
  520, 521, 522, 523, 524,
]);

/**
 * Standard transient HTTP status codes eligible for idempotent 0-chunk retry.
 */
export const POLICY_RETRYABLE_HTTP_STATUS_CODES: ReadonlySet<number> = new Set([
  408, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524,
]);

/**
 * Transient Node/undici transport error codes eligible for idempotent 0-chunk retry.
 */
export const POLICY_RETRYABLE_NETWORK_ERROR_CODES: ReadonlySet<string> = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'ETIMEDOUT',
  'EPIPE',
  'EAI_AGAIN',
  'ENOTFOUND',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
]);

const HARD_NON_RETRYABLE_CODES: ReadonlySet<string> = new Set([
  'ABORT_ERR',
  'reasoning-exhausted-max-tokens',
  'cli-acp-credits-exhausted',
  'cli-acp-quota-reached',
  'cli-acp-account-disabled',
  'cli-acp-verification-required',
  'chatgpt-plan-nonretryable',
  'insufficient_quota',
]);

const HARD_NON_RETRYABLE_MESSAGE_PATTERN =
  /reasoning-exhausted-max-tokens|cli-acp-credits-exhausted|cli-acp-quota-reached|cli-acp-account-disabled|cli-acp-verification-required|insufficient_quota|out of budget|quota exceeded|monthly usage limit|available balance|account disabled|account suspended|account banned|verification required|invalid api key|incorrect api key/i;

const RETRYABLE_NETWORK_MESSAGE_PATTERN =
  /fetch failed|socket hang up|premature close|ECONNRESET|ECONNREFUSED|ECONNABORTED|ETIMEDOUT|EPIPE|EAI_AGAIN|ENOTFOUND|UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT|ConnectTimeoutError|ProtocolTimeoutError|silent-stream-drop/i;

export interface RetryAttemptInfo {
  /** 1-based retry index (1 = first retry after initial attempt failed). */
  readonly attempt: number;
  readonly maxAttempts: number;
  readonly maxRetries: number;
  readonly delayMs: number;
  readonly nextRetryAt: number;
  readonly reasonCode: ModelRetryReasonCode;
  readonly error: unknown;
}

export interface RetryAttemptContext {
  /** 1-based attempt number. */
  readonly attempt: number;
  /** Maximum attempts permitted by policy (always 1 for non-idempotent policies). */
  readonly maxAttempts: number;
  /**
   * Call as soon as ANY streaming chunk / token / tool delta has been emitted.
   * Once called, retries are permanently disabled for this invocation
   * (0-chunk-only streaming retry invariant).
   */
  markChunkEmitted(): void;
  /** Returns true once at least one chunk has been emitted on this attempt. */
  hasEmittedChunk(): boolean;
}

export type RetrySleepFn = (ms: number, signal?: AbortSignal) => Promise<void>;

interface RetryPolicyBase {
  /** Explicit per-retry delay schedule in ms (preferred over exponential baseDelayMs). */
  readonly delaysMs?: readonly number[];
  readonly baseDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly jitterRatio?: number;
  readonly signal?: AbortSignal;
  /** Injectable sleep seam (defaults to `sleepWithAbort`) for deterministic fast unit tests. */
  readonly sleep?: RetrySleepFn;
  readonly shouldRetry?: (error: unknown, attempt: number) => boolean;
  readonly onRetry?: (info: RetryAttemptInfo) => void;
}

/**
 * Non-idempotent policy (e.g., paid image/video/audio generation or side-effectful calls):
 * Compile-time locked to `maxAttempts: 1` to structurally forbid silent double-billing retries.
 */
export interface NonIdempotentRetryPolicy extends RetryPolicyBase {
  readonly idempotent: false;
  readonly maxAttempts: 1;
}

/**
 * Idempotent policy (e.g., text generation / embedding / pure read queries):
 * Allows bounded retries strictly when 0 chunks have been emitted and the failure is retryable.
 */
export interface IdempotentRetryPolicy extends RetryPolicyBase {
  readonly idempotent: true;
  readonly maxAttempts?: number;
}

export type RetryPolicy = NonIdempotentRetryPolicy | IdempotentRetryPolicy;

export const NON_IDEMPOTENT_SINGLE_DISPATCH_POLICY: NonIdempotentRetryPolicy = Object.freeze({
  idempotent: false,
  maxAttempts: 1,
});

export const DEFAULT_TRANSIENT_IDEMPOTENT_RETRY_POLICY: IdempotentRetryPolicy = Object.freeze({
  idempotent: true,
  maxAttempts: DEFAULT_TRANSIENT_MAX_ATTEMPTS,
  delaysMs: DEFAULT_TRANSIENT_RETRY_DELAYS_MS,
});

function isAbortLikeError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const rec = err as { name?: unknown; code?: unknown };
  return rec.name === 'AbortError' || rec.name === 'CanceledError' || rec.code === 'ABORT_ERR';
}

function isPolicyRetryableErrorInner(err: unknown, visited: Set<unknown>): boolean {
  if (err === null || err === undefined) return false;
  if (typeof err === 'object') {
    if (visited.has(err)) return false;
    visited.add(err);
  }

  // Hard non-retryable guards first (never retry aborts, partial output, reasoning exhaustion, or billing/auth lockouts).
  if (isAbortLikeError(err)) return false;
  if (err instanceof StreamInterruptedError) return false;
  if (err instanceof StreamReasoningExhaustedError) return false;

  if (err && typeof err === 'object') {
    const tagged = err as {
      retryable?: unknown;
      code?: unknown;
      status?: unknown;
      statusCode?: unknown;
      name?: unknown;
      message?: unknown;
      cause?: unknown;
    };
    const codeStr = typeof tagged.code === 'string' ? tagged.code : '';
    const msgStr = typeof tagged.message === 'string' ? tagged.message : '';

    if (codeStr && HARD_NON_RETRYABLE_CODES.has(codeStr)) return false;
    if (msgStr && HARD_NON_RETRYABLE_MESSAGE_PATTERN.test(msgStr)) return false;

    // Explicit retryable boolean on error objects (e.g. MaskedHttp200StreamError, AntigravityAcpSilentError, SilentStreamDropError).
    if (typeof tagged.retryable === 'boolean') return tagged.retryable;

    if (isLocationUnsupportedProtocolError(err)) return true;

    if (err instanceof ProtocolHttpError) {
      return POLICY_RETRYABLE_HTTP_STATUS_CODES.has(err.status);
    }
    const rawStatus =
      typeof tagged.status === 'number'
        ? tagged.status
        : typeof tagged.statusCode === 'number'
          ? tagged.statusCode
          : undefined;
    if (rawStatus !== undefined) {
      return POLICY_RETRYABLE_HTTP_STATUS_CODES.has(rawStatus);
    }

    if (
      err instanceof ProtocolTimeoutError ||
      err instanceof SilentStreamDropError ||
      tagged.name === 'ProtocolTimeoutError' ||
      tagged.name === 'ConnectTimeoutError' ||
      codeStr === 'silent-stream-drop'
    ) {
      return true;
    }

    if (codeStr && POLICY_RETRYABLE_NETWORK_ERROR_CODES.has(codeStr)) {
      return true;
    }
  }

  if (err instanceof TypeError && /fetch|network|socket/i.test(err.message)) {
    return true;
  }

  if (err instanceof Error) {
    if (RETRYABLE_NETWORK_MESSAGE_PATTERN.test(err.message)) {
      return true;
    }
    const cause = (err as { cause?: unknown }).cause;
    if (cause !== undefined && cause !== err) {
      return isPolicyRetryableErrorInner(cause, visited);
    }
  }

  return false;
}

export function isPolicyRetryableError(err: unknown): boolean {
  return isPolicyRetryableErrorInner(err, new Set());
}

function createAbortError(signal: AbortSignal): unknown {
  if (signal.reason !== undefined) return signal.reason;
  return new DOMException('The operation was aborted.', 'AbortError');
}

function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (isAbortLikeError(err)) return true;
  return signal !== undefined && err === signal.reason;
}

/**
 * Abort-aware sleep that:
 * - Calls `timer.unref?.()` so backoff timers never pin process shutdown.
 * - Immediately clears timeout, unregisters its abort listener, and REJECTS on abort.
 * - Always unregisters its abort listener on normal completion (zero listener leak).
 */
export function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError(signal));
  }
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      reject(createAbortError(signal!));
    };
    const onDone = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve();
    };
    const timer = setTimeout(onDone, ms);
    if (typeof (timer as { unref?: () => void }).unref === 'function') {
      (timer as { unref: () => void }).unref();
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function computeBackoffDelayMs(attempt: number, policy: RetryPolicy): number {
  if (policy.delaysMs && policy.delaysMs.length > 0) {
    const idx = Math.min(Math.max(0, attempt - 1), policy.delaysMs.length - 1);
    return Math.max(0, Math.round(policy.delaysMs[idx] ?? 0));
  }
  const base = Math.max(0, policy.baseDelayMs ?? 800);
  const raw = base * Math.pow(2, Math.max(0, attempt - 1));
  const capped =
    policy.maxDelayMs !== undefined ? Math.min(raw, Math.max(0, policy.maxDelayMs)) : raw;
  const jitterRatio = policy.jitterRatio ?? 0;
  if (jitterRatio <= 0 || capped <= 0) return Math.round(capped);
  const span = capped * Math.min(1, jitterRatio);
  return Math.max(0, Math.round(capped - span * 0.5 + Math.random() * span));
}

function resolveEffectiveMaxAttempts(policy: RetryPolicy): number {
  if (policy.idempotent === false) {
    // Defense-in-depth against unsafe type casts bypassing the discriminated union.
    return 1;
  }
  if (policy.maxAttempts !== undefined) {
    const n = Math.floor(policy.maxAttempts);
    return Number.isFinite(n) && n >= 1 ? n : 1;
  }
  if (policy.delaysMs && policy.delaysMs.length > 0) {
    return policy.delaysMs.length + 1;
  }
  return DEFAULT_TRANSIENT_MAX_ATTEMPTS;
}

/**
 * Single authoritative retry executor for Closure 0.5.0:
 * 1. Compile-time + runtime lock: `idempotent: false` strictly enforces `maxAttempts: 1`.
 * 2. Strict 0-chunk-only retry invariant: once `ctx.markChunkEmitted()` is called, retries stop immediately.
 * 3. Cancel-safe backoff: checks `signal?.aborted` before every attempt, after failure, and after every
 *    backoff sleep, always unregistering abort listeners and unref'ing timers.
 */
export async function withPolicyRetry<T>(
  fn: (ctx: RetryAttemptContext) => Promise<T>,
  policy: RetryPolicy,
): Promise<T> {
  const maxAttempts = resolveEffectiveMaxAttempts(policy);
  const maxRetries = Math.max(0, maxAttempts - 1);
  const signal = policy.signal;
  const shouldRetry = policy.shouldRetry ?? isPolicyRetryableError;
  const sleep = policy.sleep ?? sleepWithAbort;

  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (signal?.aborted) {
      throw createAbortError(signal);
    }

    let emittedChunk = false;
    const ctx: RetryAttemptContext = {
      attempt,
      maxAttempts,
      markChunkEmitted() {
        emittedChunk = true;
      },
      hasEmittedChunk() {
        return emittedChunk;
      },
    };

    try {
      return await fn(ctx);
    } catch (err) {
      lastError = err;
      if (signal?.aborted) {
        throw createAbortError(signal);
      }
      if (isAbortError(err, signal)) {
        throw err;
      }
      // Hard invariant: NEVER retry once any chunk/tool has been emitted, or on non-idempotent operations.
      if (policy.idempotent === false || emittedChunk || attempt >= maxAttempts) {
        throw err;
      }
      if (!shouldRetry(err, attempt)) {
        throw err;
      }

      const delayMs = computeBackoffDelayMs(attempt, policy);
      const nextRetryAt = Date.now() + delayMs;
      const reasonCode = isLocationUnsupportedProtocolError(err)
        ? 'acp-network'
        : classifyModelRetryReasonCode(err);
      policy.onRetry?.({
        attempt,
        maxAttempts,
        maxRetries,
        delayMs,
        nextRetryAt,
        reasonCode,
        error: err,
      });
      await sleep(delayMs, signal);
      if (signal?.aborted) {
        throw createAbortError(signal);
      }
    }
  }

  throw lastError;
}

/**
 * AsyncIterable wrapper enforcing the exact same `withPolicyRetry` invariants for streaming calls.
 * Automatically latches `markChunkEmitted()` on the first emitted chunk (as determined by
 * `countsAsChunk`, defaulting to every yielded item) so mid-stream failures NEVER retry.
 */
export async function* withPolicyStreamRetry<T>(
  factory: (ctx: RetryAttemptContext) => AsyncIterable<T>,
  policy: RetryPolicy,
  options?: {
    /** Optional predicate to exclude pure metadata/start events from latching the 0-chunk gate. */
    countsAsChunk?: (event: T) => boolean;
  },
): AsyncIterable<T> {
  const maxAttempts = resolveEffectiveMaxAttempts(policy);
  const maxRetries = Math.max(0, maxAttempts - 1);
  const signal = policy.signal;
  const shouldRetry = policy.shouldRetry ?? isPolicyRetryableError;
  const countsAsChunk = options?.countsAsChunk ?? (() => true);
  const sleep = policy.sleep ?? sleepWithAbort;

  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (signal?.aborted) {
      throw createAbortError(signal);
    }

    let emittedChunk = false;
    const ctx: RetryAttemptContext = {
      attempt,
      maxAttempts,
      markChunkEmitted() {
        emittedChunk = true;
      },
      hasEmittedChunk() {
        return emittedChunk;
      },
    };

    try {
      for await (const item of factory(ctx)) {
        if (countsAsChunk(item)) {
          emittedChunk = true;
        }
        yield item;
      }
      return;
    } catch (err) {
      lastError = err;
      if (signal?.aborted) {
        throw createAbortError(signal);
      }
      if (isAbortError(err, signal)) {
        throw err;
      }
      if (policy.idempotent === false || emittedChunk || attempt >= maxAttempts) {
        throw err;
      }
      if (!shouldRetry(err, attempt)) {
        throw err;
      }

      const delayMs = computeBackoffDelayMs(attempt, policy);
      const nextRetryAt = Date.now() + delayMs;
      const reasonCode = isLocationUnsupportedProtocolError(err)
        ? 'acp-network'
        : classifyModelRetryReasonCode(err);
      policy.onRetry?.({
        attempt,
        maxAttempts,
        maxRetries,
        delayMs,
        nextRetryAt,
        reasonCode,
        error: err,
      });
      await sleep(delayMs, signal);
      if (signal?.aborted) {
        throw createAbortError(signal);
      }
    }
  }

  throw lastError;
}
