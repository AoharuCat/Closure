/**
 * MIT License — Copyright (c) 2026 yuanbw2025 (storyforge)
 * Adapted from StoryForge v4.0.9 `src/lib/authoring/pending-edit-coordinator.ts`
 * for Closure 0.5.0+ pending-edit barrier coordination.
 *
 * UI drafts register a synchronous or async flusher while editable. Store writes
 * register their promise under a stable key. Window close, project switch, and
 * formal generation invoke `flushAllPendingEdits()` so they cannot race ahead of
 * blur/debounce persistence.
 */

import { registerProjectReset } from './resetRegistry';

export interface PendingEditFlushReceipt {
  readonly version: 1;
  readonly draftFlushersInvoked: number;
  readonly writesAwaited: number;
  readonly failedKeys: readonly string[];
  readonly errors: readonly string[];
}

export interface PendingEditFailureToken {
  readonly key: string;
  readonly writeId: number;
}

export interface PendingEditRegistrationOptions {
  /** Optional stable identifier for diagnostics and close-guard labels. */
  readonly id?: string;
  /** Optional i18n label key surfaced by close guard if this flusher fails. */
  readonly labelKey?: string;
  /** Optional synchronous dirty predicate queried by `hasPendingEdits()`. */
  readonly isDirty?: () => boolean;
}

interface RegisteredFlusher {
  readonly id?: string;
  readonly labelKey?: string;
  readonly flusher: () => void | Promise<void>;
  readonly isDirty?: () => boolean;
}

interface PendingWrite {
  readonly id: number;
  readonly key: string;
  readonly promise: Promise<unknown>;
}

const draftFlushers = new Map<symbol, RegisteredFlusher>();
const pendingWrites = new Map<number, PendingWrite>();
const writeTails = new Map<string, Promise<void>>();
const unresolvedFailures = new Map<string, { writeId: number; error: unknown }>();
const idleWaiters = new Set<() => void>();
let nextWriteId = 1;
let projectScopeEpoch = 0;

registerProjectReset(() => {
  projectScopeEpoch += 1;
  unresolvedFailures.clear();
});

function formatError(error: unknown): string {
  return error instanceof Error && error.message.trim() ? error.message : String(error);
}

function notifyIdleIfQuiescent(): void {
  if (pendingWrites.size > 0) return;
  for (const resolve of [...idleWaiters]) {
    idleWaiters.delete(resolve);
    resolve();
  }
}

/**
 * Register a pending draft flusher while an editable surface is mounted.
 * Returns an idempotent unregister function.
 */
export function registerPendingEdit(
  flusher: () => void | Promise<void>,
  options?: PendingEditRegistrationOptions,
): () => void {
  const token = Symbol(options?.id ?? 'pending-author-edit');
  draftFlushers.set(token, {
    id: options?.id,
    labelKey: options?.labelKey,
    flusher,
    isDirty: options?.isDirty,
  });
  return () => {
    draftFlushers.delete(token);
  };
}

/** Alias preserving StoryForge naming for direct callers. */
export const registerPendingDraftFlusher = registerPendingEdit;

/**
 * Serialize writes that target the same authoring record key. A later successful
 * write clears an earlier failure for that key; until then, formal flushes keep
 * reporting the unresolved failure (fail-closed).
 */
export function coordinatePendingEdit<T>(input: {
  key: string;
  persist: () => Promise<T>;
}): Promise<T> {
  const key = input.key.trim();
  if (!key) {
    throw new Error('Pending edit key cannot be empty');
  }
  const scopeEpoch = projectScopeEpoch;
  const previous = writeTails.get(key) ?? Promise.resolve();
  const operation = previous.catch(() => undefined).then(input.persist);
  const id = nextWriteId++;
  pendingWrites.set(id, { id, key, promise: operation });

  const tail = operation.then(
    () => {
      if (scopeEpoch === projectScopeEpoch) {
        unresolvedFailures.delete(key);
      }
    },
    (error) => {
      if (scopeEpoch === projectScopeEpoch) {
        unresolvedFailures.set(key, { writeId: id, error });
      }
    },
  );
  writeTails.set(key, tail);

  const cleanup = () => {
    pendingWrites.delete(id);
    if (writeTails.get(key) === tail) {
      writeTails.delete(key);
    }
    notifyIdleIfQuiescent();
  };
  operation.then(cleanup, cleanup);

  // Store callers often fire-and-forget on blur. Attach a passive rejection
  // observer so Node/Chromium never flags an unhandled rejection while still
  // allowing direct callers to observe rejection on the returned promise.
  void operation.catch(() => undefined);
  return operation;
}

/**
 * Returns true if any coordinated write is in-flight, any prior write failed
 * without recovery, or any registered draft flusher reports dirty state.
 */
export function hasPendingEdits(): boolean {
  if (pendingWrites.size > 0 || unresolvedFailures.size > 0) return true;
  for (const entry of draftFlushers.values()) {
    if (typeof entry.isDirty === 'function') {
      try {
        if (entry.isDirty()) return true;
      } catch {
        // Fail closed when a dirty check throws.
        return true;
      }
    }
  }
  return false;
}

/**
 * Wait until all currently in-flight coordinated writes have settled (without
 * invoking draft flushers). Returns `true` when idle, or `false` if `timeoutMs`
 * elapses before quiescence.
 */
export async function waitForIdle(timeoutMs?: number): Promise<boolean> {
  if (pendingWrites.size === 0) return true;

  let cancelled = false;
  let activeWaiter: (() => void) | null = null;

  const waitLoop = async (): Promise<boolean> => {
    while (!cancelled && pendingWrites.size > 0) {
      await new Promise<void>((resolve) => {
        const onWake = () => {
          if (activeWaiter === onWake) activeWaiter = null;
          resolve();
        };
        activeWaiter = onWake;
        idleWaiters.add(onWake);
      });
      if (cancelled) return false;
      await Promise.resolve();
    }
    return !cancelled;
  };

  if (timeoutMs === undefined || !Number.isFinite(timeoutMs) || timeoutMs < 0) {
    return waitLoop();
  }

  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race<boolean>([
      waitLoop(),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => {
          cancelled = true;
          if (activeWaiter) {
            const waiter = activeWaiter;
            activeWaiter = null;
            idleWaiters.delete(waiter);
            waiter();
          }
          resolve(false);
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
    cancelled = true;
    if (activeWaiter) {
      idleWaiters.delete(activeWaiter);
      activeWaiter = null;
    }
  }
}

/**
 * Flush all registered draft flushers and drain all coordinated writes until
 * quiescent. By default throws when any flusher or write fails; pass
 * `{ throwOnError: false }` to inspect the structured receipt instead.
 */
export async function flushAllPendingEdits(options?: {
  throwOnError?: boolean;
}): Promise<PendingEditFlushReceipt> {
  const entries = [...draftFlushers.values()];
  const draftResults = await Promise.allSettled(
    entries.map((entry) => {
      try {
        return Promise.resolve(entry.flusher());
      } catch (error) {
        return Promise.reject(error);
      }
    }),
  );
  const draftFailures: Array<{ key: string; error: unknown }> = [];

  for (let i = 0; i < draftResults.length; i += 1) {
    const result = draftResults[i]!;
    if (result.status === 'rejected') {
      const entry = entries[i]!;
      draftFailures.push({
        key: entry.labelKey ?? entry.id ?? `draft-flusher-${i + 1}`,
        error: result.reason,
      });
    }
  }

  // A draft flusher may synchronously enqueue a coordinated write, and a
  // completed write may enqueue another write. Continue until quiescent.
  const awaitedIds = new Set<number>();
  while (pendingWrites.size > 0) {
    const batch = [...pendingWrites.values()];
    for (const item of batch) awaitedIds.add(item.id);
    await Promise.allSettled(batch.map((item) => item.promise));
    await Promise.resolve();
  }

  const failedKeySet = new Set<string>();
  const errorMessages: string[] = [];
  for (const df of draftFailures) {
    failedKeySet.add(df.key);
    errorMessages.push(formatError(df.error));
  }
  for (const [key, failure] of unresolvedFailures) {
    failedKeySet.add(key);
    errorMessages.push(formatError(failure.error));
  }

  const receipt: PendingEditFlushReceipt = {
    version: 1,
    draftFlushersInvoked: entries.length,
    writesAwaited: awaitedIds.size,
    failedKeys: [...failedKeySet].sort(),
    errors: errorMessages,
  };

  if (options?.throwOnError !== false && errorMessages.length > 0) {
    throw new Error(`Pending edits failed to flush: ${errorMessages.join('; ')}`);
  }

  return receipt;
}

/** Capture an acknowledgement token for an exact rejected coordinated write. */
export function capturePendingEditFailure(
  error: unknown,
  key?: string,
): PendingEditFailureToken | undefined {
  const normalizedKey = typeof key === 'string' ? key.trim() : '';
  if (normalizedKey) {
    const failure = unresolvedFailures.get(normalizedKey);
    if (!failure || failure.error !== error) return undefined;
    return { key: normalizedKey, writeId: failure.writeId };
  }
  const matches = [...unresolvedFailures].filter(([, failure]) => failure.error === error);
  if (matches.length !== 1) return undefined;
  return { key: matches[0]![0], writeId: matches[0]![1].writeId };
}

/** Explicitly acknowledge a captured write failure so subsequent flushes can proceed. */
export function acknowledgePendingEditFailure(input: {
  token: PendingEditFailureToken;
  decision: 'retry-command' | 'abandon-command';
}): void {
  const { token, decision } = input;
  if (
    !token ||
    typeof token.key !== 'string' ||
    !token.key.trim() ||
    !Number.isSafeInteger(token.writeId) ||
    token.writeId < 1 ||
    (decision !== 'retry-command' && decision !== 'abandon-command')
  ) {
    throw new Error('Invalid pending edit failure acknowledgement token.');
  }
  if ([...pendingWrites.values()].some((write) => write.key === token.key)) {
    throw new Error(
      'Cannot acknowledge a pending edit failure while a write for that key is still running.',
    );
  }
  const current = unresolvedFailures.get(token.key);
  if (!current) return;
  if (current.writeId !== token.writeId) {
    throw new Error('Pending edit failure token is stale; cannot dismiss a newer save error.');
  }
  unresolvedFailures.delete(token.key);
}

/**
 * Only called by the window close guard after the user explicitly confirms
 * discarding unsaved edits.
 */
export function discardUnresolvedPendingEditFailures(): void {
  unresolvedFailures.clear();
}

export function getPendingEditDiagnostics(): {
  readonly draftCount: number;
  readonly writeCount: number;
  readonly failedKeys: readonly string[];
  readonly idleWaiterCount: number;
} {
  return {
    draftCount: draftFlushers.size,
    writeCount: pendingWrites.size,
    failedKeys: [...unresolvedFailures.keys()].sort(),
    idleWaiterCount: idleWaiters.size,
  };
}

/** Test-only reset helper; production flows resolve failures via a later successful write. */
export function resetPendingEditCoordinatorForTests(): void {
  draftFlushers.clear();
  pendingWrites.clear();
  writeTails.clear();
  unresolvedFailures.clear();
  for (const resolve of [...idleWaiters]) {
    idleWaiters.delete(resolve);
    resolve();
  }
  nextWriteId = 1;
  projectScopeEpoch += 1;
}
