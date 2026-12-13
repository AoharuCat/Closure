import path from 'node:path';
import { foldPathForDenyOrKey } from '@closure/shared-contracts';

// ── B8: Canonical Windows/POSIX project & run keys ──

export function canonicalInquiryProjectKey(projectPath: string): string {
  return foldPathForDenyOrKey(path.resolve(projectPath));
}

export function canonicalInquiryRunKey(projectPath: string, runId: string): string {
  return `${canonicalInquiryProjectKey(projectPath)}::${runId}`;
}

// ── B1: Collision-resistant artifact directory ID segment ──

/**
 * Strips common fixed prefixes (`inq-`, `read-`) before slicing so the full 12-hex
 * random suffix survives in workspace artifact directory names (eliminates 1/16 and 1/256
 * same-day slug collisions caused by prefix-truncating to 6 chars).
 */
export function extractCollisionFreeArtifactIdSegment(
  rawId: string,
  sanitize: (raw: string, fallback: string, maxLen?: number) => string,
): string {
  const trimmed = rawId.trim();
  const withoutPrefix = trimmed.replace(/^(?:inq|read|run|sess)[-_]+/i, '');
  const candidate = withoutPrefix.length >= 6 ? withoutPrefix : trimmed;
  return sanitize(candidate, 'run', 16);
}

// ── B6: Per-run active sister card Set tracker (eliminates parallel node count clobber) ──

const activeSisterCardsByRun = new Map<string, Set<string>>();

export function markSisterCardActive(projectPath: string, runId: string, cardId: string): number {
  const key = canonicalInquiryRunKey(projectPath, runId);
  let set = activeSisterCardsByRun.get(key);
  if (!set) {
    set = new Set<string>();
    activeSisterCardsByRun.set(key, set);
  }
  set.add(cardId);
  return set.size;
}

export function unmarkSisterCardActive(projectPath: string, runId: string, cardId: string): number {
  const key = canonicalInquiryRunKey(projectPath, runId);
  const set = activeSisterCardsByRun.get(key);
  if (!set) return 0;
  set.delete(cardId);
  if (set.size === 0) {
    activeSisterCardsByRun.delete(key);
    return 0;
  }
  return set.size;
}

export function clearActiveSisterCardsForRun(projectPath: string, runId: string): void {
  activeSisterCardsByRun.delete(canonicalInquiryRunKey(projectPath, runId));
}

export function getActiveSisterCardCount(projectPath: string, runId: string): number {
  return activeSisterCardsByRun.get(canonicalInquiryRunKey(projectPath, runId))?.size ?? 0;
}

export function resetActiveSisterCardsForTest(): void {
  activeSisterCardsByRun.clear();
}

// ── B5: Per-session Deep Reading async FIFO serialization queue ──

const readingSessionTailByKey = new Map<string, Promise<void>>();
const readingSessionDepthByKey = new Map<string, number>();

export async function withDeepReadingSessionLock<T>(
  projectPath: string,
  sessionId: string,
  fn: () => Promise<T>,
): Promise<T> {
  const key = canonicalInquiryRunKey(projectPath, sessionId);
  const prev = readingSessionTailByKey.get(key) ?? Promise.resolve();
  readingSessionDepthByKey.set(key, (readingSessionDepthByKey.get(key) ?? 0) + 1);
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prev.then(
    () => current,
    () => current,
  );
  readingSessionTailByKey.set(key, chained);
  try {
    await prev.catch(() => undefined);
    return await fn();
  } finally {
    release();
    const nextDepth = (readingSessionDepthByKey.get(key) ?? 1) - 1;
    if (nextDepth <= 0) {
      readingSessionDepthByKey.delete(key);
      if (readingSessionTailByKey.get(key) === chained) {
        readingSessionTailByKey.delete(key);
      }
    } else {
      readingSessionDepthByKey.set(key, nextDepth);
    }
  }
}

export function getDeepReadingSessionQueueDepth(projectPath: string, sessionId: string): number {
  return readingSessionDepthByKey.get(canonicalInquiryRunKey(projectPath, sessionId)) ?? 0;
}

// ── B7: Cross-run Non-ACP LLM concurrency semaphore ──

export const DEFAULT_MAX_CONCURRENT_NON_ACP_LLM = 8;

interface SemaphoreWaiter {
  readonly grant: () => void;
  readonly cancel: (err: Error) => void;
  readonly signal?: AbortSignal;
  readonly onAbort?: () => void;
}

let nonAcpLlmMaxConcurrent = DEFAULT_MAX_CONCURRENT_NON_ACP_LLM;
let nonAcpLlmInFlight = 0;
const nonAcpLlmWaiters: SemaphoreWaiter[] = [];

function createAbortError(): Error {
  const err = new Error(
    'DeepInquiry non-ACP LLM request aborted while waiting for concurrency slot',
  );
  err.name = 'AbortError';
  return err;
}

function drainNonAcpLlmWaiters(): void {
  while (nonAcpLlmInFlight < nonAcpLlmMaxConcurrent && nonAcpLlmWaiters.length > 0) {
    const waiter = nonAcpLlmWaiters.shift()!;
    if (waiter.signal && waiter.onAbort) {
      waiter.signal.removeEventListener('abort', waiter.onAbort);
    }
    if (waiter.signal?.aborted) {
      waiter.cancel(createAbortError());
      continue;
    }
    nonAcpLlmInFlight += 1;
    waiter.grant();
  }
}

export async function acquireNonAcpLlmPermit(signal?: AbortSignal): Promise<() => void> {
  if (signal?.aborted) throw createAbortError();
  let acquired = false;
  if (nonAcpLlmInFlight < nonAcpLlmMaxConcurrent) {
    nonAcpLlmInFlight += 1;
    acquired = true;
  } else {
    await new Promise<void>((resolve, reject) => {
      const waiter: SemaphoreWaiter = {
        grant: () => {
          acquired = true;
          resolve();
        },
        cancel: (err) => reject(err),
        signal,
      };
      if (signal) {
        const onAbort = () => {
          const idx = nonAcpLlmWaiters.indexOf(waiter);
          if (idx >= 0) {
            nonAcpLlmWaiters.splice(idx, 1);
            signal.removeEventListener('abort', onAbort);
            reject(createAbortError());
          }
        };
        (waiter as { onAbort?: () => void }).onAbort = onAbort;
        signal.addEventListener('abort', onAbort, { once: true });
      }
      nonAcpLlmWaiters.push(waiter);
    });
  }

  let released = false;
  return () => {
    if (released || !acquired) return;
    released = true;
    nonAcpLlmInFlight = Math.max(0, nonAcpLlmInFlight - 1);
    drainNonAcpLlmWaiters();
  };
}

export async function withNonAcpLlmConcurrencyLimit<T>(
  fn: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const release = await acquireNonAcpLlmPermit(signal);
  try {
    return await fn();
  } finally {
    release();
  }
}

export function getNonAcpLlmConcurrencyStats(): {
  readonly inFlight: number;
  readonly queued: number;
  readonly maxConcurrent: number;
} {
  return {
    inFlight: nonAcpLlmInFlight,
    queued: nonAcpLlmWaiters.length,
    maxConcurrent: nonAcpLlmMaxConcurrent,
  };
}

export function __setNonAcpLlmConcurrencyCapForTest(cap: number | undefined): void {
  nonAcpLlmMaxConcurrent =
    cap !== undefined && Number.isFinite(cap) && cap >= 1
      ? Math.trunc(cap)
      : DEFAULT_MAX_CONCURRENT_NON_ACP_LLM;
  drainNonAcpLlmWaiters();
}

// ── B2 & B9: Zero-dependency synchronous active Deep Inquiry / Deep Reading work tracker ──

export type ActiveDeepWorkKind = 'inquiry' | 'reading';
const activeDeepWorkByProject = new Map<string, Set<string>>();
const projectDeepWorkDrainedListeners = new Set<(projectPath: string) => void>();

export function onProjectDeepWorkDrained(listener: (projectPath: string) => void): () => void {
  projectDeepWorkDrainedListeners.add(listener);
  return () => {
    projectDeepWorkDrainedListeners.delete(listener);
  };
}

function isSameOrInsideCanonicalProject(candidateKey: string, targetRootKey: string): boolean {
  if (candidateKey === targetRootKey) return true;
  const prefix = targetRootKey.endsWith('/') ? targetRootKey : `${targetRootKey}/`;
  return candidateKey.startsWith(prefix);
}

export function registerActiveDeepWork(
  kind: ActiveDeepWorkKind,
  projectPath: string,
  workId: string,
): void {
  const pKey = canonicalInquiryProjectKey(projectPath);
  let set = activeDeepWorkByProject.get(pKey);
  if (!set) {
    set = new Set<string>();
    activeDeepWorkByProject.set(pKey, set);
  }
  set.add(`${kind}:${workId}`);
}

export function unregisterActiveDeepWork(
  kind: ActiveDeepWorkKind,
  projectPath: string,
  workId: string,
): void {
  const pKey = canonicalInquiryProjectKey(projectPath);
  const set = activeDeepWorkByProject.get(pKey);
  if (!set) return;
  const removed = set.delete(`${kind}:${workId}`);
  if (!removed) return;
  if (set.size === 0) {
    activeDeepWorkByProject.delete(pKey);
    if (!hasActiveDeepWork(projectPath)) {
      for (const listener of [...projectDeepWorkDrainedListeners]) {
        try {
          listener(projectPath);
        } catch {
          // Listener errors must never disrupt work teardown.
        }
      }
    }
  }
}

export function hasActiveDeepWork(projectPath?: string): boolean {
  if (!projectPath || !projectPath.trim()) return activeDeepWorkByProject.size > 0;
  const targetKey = canonicalInquiryProjectKey(projectPath);
  for (const [pKey, set] of activeDeepWorkByProject.entries()) {
    if (set.size > 0 && isSameOrInsideCanonicalProject(pKey, targetKey)) return true;
  }
  return false;
}

export function getActiveDeepWorkCounts(projectPath?: string): {
  readonly inquiry: number;
  readonly reading: number;
  readonly total: number;
} {
  let inquiry = 0;
  let reading = 0;
  const targetKey = projectPath?.trim() ? canonicalInquiryProjectKey(projectPath) : null;
  for (const [pKey, set] of activeDeepWorkByProject.entries()) {
    if (targetKey && !isSameOrInsideCanonicalProject(pKey, targetKey)) continue;
    for (const token of set) {
      if (token.startsWith('inquiry:')) inquiry += 1;
      else if (token.startsWith('reading:')) reading += 1;
    }
  }
  return { inquiry, reading, total: inquiry + reading };
}

export function resetActiveDeepWorkForTest(): void {
  activeDeepWorkByProject.clear();
}
