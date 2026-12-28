/**
 * Runs an async qualification step with a child AbortController linked to
 * `liveSignal`, detaching the listener as soon as the promise settles.
 * Retained post-child archive guards therefore honor mid-flight cancellation
 * without throwing AbortError after an ephemeral child turn closes normally.
 */
export async function withSettledAbortScope<T>(
  liveSignal: AbortSignal,
  fn: (scopedSignal: AbortSignal) => Promise<T>,
): Promise<T> {
  liveSignal.throwIfAborted();
  const scoped = new AbortController();
  const forward = () => scoped.abort(liveSignal.reason);
  liveSignal.addEventListener('abort', forward, { once: true });
  try {
    const result = await fn(scoped.signal);
    liveSignal.throwIfAborted();
    return result;
  } finally {
    liveSignal.removeEventListener('abort', forward);
  }
}

const ENTRY_HOUSEKEEPING_KEYS = new Set(['updated_at', 'model', 'dim', 'source_proof_json']);

export function snapshotClosureEntry(row: unknown): string {
  return !row || typeof row !== 'object'
    ? JSON.stringify(row)
    : JSON.stringify(
        Object.fromEntries(Object.entries(row).filter(([k]) => !ENTRY_HOUSEKEEPING_KEYS.has(k))),
      );
}

export type QualifiedWriterEntryRead = {
  id: string;
  proof: string;
  assertCurrent: (signal?: AbortSignal) => void;
};

export function withOptionalSettledAbortScope<T>(
  liveSignal: AbortSignal | undefined,
  fn: (scopedSignal?: AbortSignal) => Promise<T>,
): Promise<T> {
  return liveSignal ? withSettledAbortScope(liveSignal, fn) : fn(undefined);
}

export function createArchiveAbortScopeView<
  T extends { host: { abort: AbortSignal }; assertArchiveSourcesCurrent(s?: AbortSignal): void },
>(scope: T, scopedSignal: AbortSignal): T {
  const scopedHost = { ...scope.host, abort: scopedSignal };
  return new Proxy(scope, {
    get(target, prop, receiver) {
      if (prop === 'host') return scopedHost;
      if (prop === 'assertSourcesCurrent')
        return () => target.assertArchiveSourcesCurrent(scopedSignal);
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}
