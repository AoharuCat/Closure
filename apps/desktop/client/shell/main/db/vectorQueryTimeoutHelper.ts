/** Bounded foreground query timeout for local embedding reads before degrading to FTS5. */
export const LOCAL_EMBEDDING_QUERY_TIMEOUT_MS = 10_000;

export async function raceWithBoundedQueryTimeout<T>(
  work: (signal: AbortSignal) => Promise<T>,
  options: { timeoutMs: number; callerSignal?: AbortSignal; reason: string },
): Promise<T> {
  options.callerSignal?.throwIfAborted();
  const timeoutMs = Math.max(1, Math.floor(options.timeoutMs));
  const timeoutController = new AbortController();
  const combinedSignal = options.callerSignal
    ? AbortSignal.any([options.callerSignal, timeoutController.signal])
    : timeoutController.signal;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  let onCallerAbort: (() => void) | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      const err = new Error(options.reason);
      timeoutController.abort(err);
      reject(err);
    }, timeoutMs);
    timer.unref?.();
    if (options.callerSignal) {
      onCallerAbort = () => {
        const err =
          options.callerSignal?.reason instanceof Error
            ? options.callerSignal.reason
            : new Error('vector-query-aborted');
        timeoutController.abort(err);
        reject(err);
      };
      options.callerSignal.addEventListener('abort', onCallerAbort, { once: true });
    }
  });
  const workPromise = Promise.resolve().then(() => work(combinedSignal));
  void workPromise.catch(() => undefined);
  try {
    return await Promise.race([workPromise, timeoutPromise]);
  } catch (err) {
    if (!timeoutController.signal.aborted) timeoutController.abort(err);
    if (options.callerSignal?.aborted) throw options.callerSignal.reason ?? err;
    if (timedOut) throw new Error(options.reason);
    throw err;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (onCallerAbort && options.callerSignal) {
      options.callerSignal.removeEventListener('abort', onCallerAbort);
    }
  }
}

export interface TrackedVectorHostLike {
  accepting: boolean;
  lastEmbedCompletedAtMs?: number;
  operations: Set<Promise<unknown>>;
  owner: { provider: { descriptor: { mode?: string } } };
}

export async function runTrackedBoundedVectorSearch<T>(input: {
  getCaptured: () => TrackedVectorHostLike | null | undefined;
  hasActiveQuery: boolean;
  timeoutMs?: number;
  remoteDefaultTimeoutMs: number;
  callerSignal?: AbortSignal;
  warmUp: (signal: AbortSignal) => Promise<unknown>;
  execute: (signal: AbortSignal) => Promise<T>;
}): Promise<T> {
  input.callerSignal?.throwIfAborted();
  const startedAt = Date.now();
  const initialHost = input.getCaptured();
  if (input.hasActiveQuery) {
    const warmUpBudgetMs =
      input.timeoutMs ??
      (initialHost?.owner.provider.descriptor.mode === 'remote'
        ? input.remoteDefaultTimeoutMs
        : LOCAL_EMBEDDING_QUERY_TIMEOUT_MS);
    await raceWithBoundedQueryTimeout(input.warmUp, {
      timeoutMs: warmUpBudgetMs,
      callerSignal: input.callerSignal,
      reason: 'vector-query-timeout:local-embedding-cold-start',
    });
  }
  const captured = input.getCaptured();
  const totalBudgetMs =
    input.timeoutMs ??
    (captured?.owner.provider.descriptor.mode === 'remote'
      ? input.remoteDefaultTimeoutMs
      : LOCAL_EMBEDDING_QUERY_TIMEOUT_MS);
  const remainingMs = Math.max(1, Math.floor(totalBudgetMs) - (Date.now() - startedAt));
  if (captured?.accepting) captured.lastEmbedCompletedAtMs = Date.now();
  const operation = raceWithBoundedQueryTimeout(input.execute, {
    timeoutMs: remainingMs,
    callerSignal: input.callerSignal,
    reason: 'vector-query-timeout:local-embedding-stalled',
  });
  captured?.operations.add(operation);
  try {
    return await operation;
  } finally {
    captured?.operations.delete(operation);
  }
}
