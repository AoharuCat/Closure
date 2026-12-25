import { ProtocolHttpError, ProtocolTimeoutError } from './errors';

export const DEFAULT_SSE_FIRST_BYTE_TIMEOUT_MS = 180_000;
export const DEFAULT_SSE_CHUNK_IDLE_TIMEOUT_MS = 180_000;

export async function assertSseResponseOk(response: Response): Promise<void> {
  if (response.ok) return;
  const errText = await response.text();
  let msg = `Provider request failed with ${response.status}`;
  try {
    const parsed = JSON.parse(errText) as { error?: { message?: string } | string };
    if (typeof parsed.error === 'string' && parsed.error) msg = parsed.error;
    else if (
      parsed.error &&
      typeof parsed.error === 'object' &&
      typeof parsed.error.message === 'string'
    )
      msg = parsed.error.message;
  } catch {}
  throw new ProtocolHttpError(msg, response.status, errText.slice(0, 500));
}

export interface SseIdleWatchdogOptions {
  readonly signal?: AbortSignal;
  readonly firstByteTimeoutMs?: number;
  readonly chunkIdleTimeoutMs?: number;
}

export interface SseIdleWatchdog {
  readonly signal: AbortSignal;
  fetch(
    fetchFn: typeof globalThis.fetch,
    url: string,
    init: Omit<RequestInit, 'signal'>,
  ): Promise<Response>;
  readChunk(
    reader: ReadableStreamDefaultReader<Uint8Array>,
  ): Promise<ReadableStreamReadResult<Uint8Array>>;
  dispose(): void;
}

function toExternalAbortError(signal: AbortSignal, fallback?: unknown): unknown {
  if (signal.reason !== undefined) {
    if (signal.reason instanceof Error && signal.reason.name === 'AbortError') return signal.reason;
    if (typeof DOMException !== 'undefined' && signal.reason instanceof DOMException)
      return signal.reason;
    return new DOMException(
      typeof signal.reason === 'string' && signal.reason.trim().length > 0
        ? signal.reason
        : 'SSE stream aborted',
      'AbortError',
    );
  }
  return fallback instanceof Error && fallback.name === 'AbortError'
    ? fallback
    : new DOMException('SSE stream aborted', 'AbortError');
}

function normalizeTimeoutMs(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value);
}

/**
 * Zero-leak `setTimeout` watchdog for built-in HTTP SSE streams:
 * - Guards initial `fetchFn` response headers/first-byte wait (default 180s).
 * - Guards inter-chunk `reader.read()` stalls (default 180s).
 * - Aborts an internal `AbortController` on timeout and throws a retryable `ProtocolTimeoutError`,
 *   while preserving external `AbortSignal` cancellation strictly as `AbortError`.
 */
export function createSseIdleWatchdog(options: SseIdleWatchdogOptions = {}): SseIdleWatchdog {
  const externalSignal = options.signal;
  const firstByteTimeoutMs = normalizeTimeoutMs(
    options.firstByteTimeoutMs,
    DEFAULT_SSE_FIRST_BYTE_TIMEOUT_MS,
  );
  const chunkIdleTimeoutMs = normalizeTimeoutMs(
    options.chunkIdleTimeoutMs,
    DEFAULT_SSE_CHUNK_IDLE_TIMEOUT_MS,
  );
  const internalController = new AbortController();
  let timedOutError: ProtocolTimeoutError | undefined;

  const onExternalAbort = () => {
    if (!internalController.signal.aborted) {
      internalController.abort(toExternalAbortError(externalSignal!));
    }
  };
  if (externalSignal) {
    if (externalSignal.aborted) {
      onExternalAbort();
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  const runBounded = async <T>(
    stage: 'first-byte' | 'chunk-idle',
    timeoutMs: number,
    op: () => Promise<T>,
    onTimeout?: (timeoutError: ProtocolTimeoutError) => void,
  ): Promise<T> => {
    if (externalSignal?.aborted) {
      throw toExternalAbortError(externalSignal);
    }
    if (timedOutError) {
      throw timedOutError;
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    let onCallAbort: (() => void) | undefined;

    const guard = new Promise<never>((_resolve, reject) => {
      if (externalSignal) {
        onCallAbort = () => reject(toExternalAbortError(externalSignal));
        if (externalSignal.aborted) {
          onCallAbort();
          return;
        }
        externalSignal.addEventListener('abort', onCallAbort, { once: true });
      }
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          timer = undefined;
          if (externalSignal?.aborted) {
            reject(toExternalAbortError(externalSignal));
            return;
          }
          const err = new ProtocolTimeoutError(
            stage === 'first-byte'
              ? `SSE first-byte timeout after ${timeoutMs}ms`
              : `SSE stream idle timeout after ${timeoutMs}ms`,
          );
          timedOutError = err;
          if (!internalController.signal.aborted) {
            internalController.abort(err);
          }
          try {
            onTimeout?.(err);
          } catch {
            // Best-effort reader/connection teardown.
          }
          reject(err);
        }, timeoutMs);
        timer.unref?.();
      }
    });

    // Prevent unhandled rejection if `op()` settles before or after `guard` rejects.
    const opPromise = Promise.resolve().then(op);
    opPromise.catch(() => {});

    try {
      return await Promise.race([opPromise, guard]);
    } catch (err) {
      if (externalSignal?.aborted) {
        throw toExternalAbortError(externalSignal, err);
      }
      if (timedOutError) {
        throw timedOutError;
      }
      throw err;
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (onCallAbort && externalSignal) {
        externalSignal.removeEventListener('abort', onCallAbort);
      }
    }
  };

  return {
    signal: internalController.signal,
    fetch(fetchFn, url, init) {
      return runBounded('first-byte', firstByteTimeoutMs, () =>
        fetchFn(url, { ...init, signal: internalController.signal }),
      );
    },
    readChunk(reader) {
      return runBounded(
        'chunk-idle',
        chunkIdleTimeoutMs,
        () => reader.read(),
        (err) => {
          void reader.cancel(err).catch(() => {});
        },
      );
    },
    dispose() {
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
    },
  };
}
