import { AsyncLocalStorage } from 'node:async_hooks';
import type { PiNativeOperationRef } from '@closure/shared-contracts';
import { nativeSourceHash } from '@closure/shell-core/core/storeRuntimeCore';
import { projectWriteKey } from '@closure/storage-engine/fs/projectWriteLock';

export interface ActiveSyncChapterStateParent {
  readonly operation: PiNativeOperationRef;
  readonly occurrenceKey: string;
}

const activeSyncChapterStateParent = new AsyncLocalStorage<ActiveSyncChapterStateParent>();

interface ActiveSyncChapterStateParentEntry {
  readonly operation: PiNativeOperationRef;
  readonly occurrenceKey: string;
  readonly canonicalProjectPath: string;
  refCount: number;
}

const activeSyncChapterStateParentRegistry = new Map<string, ActiveSyncChapterStateParentEntry>();

const activeSyncParentRegistryKey = (
  projectPath: string,
  occurrenceKey: string,
  operationHash: string,
) => `${projectWriteKey(projectPath)}\0${occurrenceKey}\0${operationHash}`;

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

function registerActiveSyncChapterStateParent(parent: ActiveSyncChapterStateParent): () => void {
  const canonicalProjectPath = projectWriteKey(parent.operation.projectPath);
  const key = activeSyncParentRegistryKey(
    parent.operation.projectPath,
    parent.occurrenceKey,
    nativeSourceHash(parent.operation),
  );
  const existing = activeSyncChapterStateParentRegistry.get(key);
  if (existing) {
    existing.refCount += 1;
  } else {
    activeSyncChapterStateParentRegistry.set(key, {
      operation: parent.operation,
      occurrenceKey: parent.occurrenceKey,
      canonicalProjectPath,
      refCount: 1,
    });
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const entry = activeSyncChapterStateParentRegistry.get(key);
    if (!entry) return;
    entry.refCount -= 1;
    if (entry.refCount <= 0) {
      activeSyncChapterStateParentRegistry.delete(key);
    }
  };
}

/**
 * Scope the currently dispatching outer `sync_chapter_state` occurrence across
 * `runOutsideNativeOccurrence` AND queued persistence/SQLite/abort callbacks
 * where AsyncLocalStorage may be lost, so nested child reads skip ONLY that
 * exact active parent row without relaxing checks on any other occurrence.
 */
export function runWithActiveSyncChapterStateParent<T>(
  parent: ActiveSyncChapterStateParent,
  fn: () => T,
): T {
  const release = registerActiveSyncChapterStateParent(parent);
  let handedOffToPromise = false;
  try {
    const result = activeSyncChapterStateParent.run(parent, fn);
    if (isPromiseLike(result)) {
      handedOffToPromise = true;
      return Promise.resolve(result).finally(release) as unknown as T;
    }
    return result;
  } finally {
    if (!handedOffToPromise) release();
  }
}

export function currentActiveSyncChapterStateParent(): ActiveSyncChapterStateParent | undefined {
  return activeSyncChapterStateParent.getStore();
}

/**
 * Strictly bounded in-process lookup for an actively dispatching outer
 * `sync_chapter_state` parent occurrence when AsyncLocalStorage context is lost
 * across queued persistence/SQLite callbacks. Requires exact canonical project
 * path, exact occurrenceKey, and exact operation hash.
 */
export function isActiveSyncChapterStateParentOccurrence(args: {
  readonly projectPath: string;
  readonly occurrenceKey: string;
  readonly operation: PiNativeOperationRef;
  readonly hashFn?: (value: unknown) => string;
}): boolean {
  const canonicalProjectPath = projectWriteKey(args.projectPath);
  if (projectWriteKey(args.operation.projectPath) !== canonicalProjectPath) return false;
  const key = activeSyncParentRegistryKey(
    args.projectPath,
    args.occurrenceKey,
    nativeSourceHash(args.operation),
  );
  const entry = activeSyncChapterStateParentRegistry.get(key);
  if (!entry || entry.refCount <= 0) return false;
  if (entry.occurrenceKey !== args.occurrenceKey) return false;
  if (entry.canonicalProjectPath !== canonicalProjectPath) return false;
  if (args.hashFn && args.hashFn(entry.operation) !== args.hashFn(args.operation)) return false;
  return true;
}

export interface ActiveSourceUpdateExtendedScope {
  readonly projectPath: string;
  readonly operationId: string;
  readonly source: 'source-update-extended';
}

const activeSourceUpdateExtendedScope = new AsyncLocalStorage<ActiveSourceUpdateExtendedScope>();

/**
 * Scope an authorized `source-update` extended `reExtractChapter` execution to
 * its exact canonical project path so internal derived-write tools pass while
 * outside callers stay fail-closed.
 */
export function runWithActiveSourceUpdateExtendedScope<T>(
  scope: ActiveSourceUpdateExtendedScope,
  fn: () => T,
): T {
  return activeSourceUpdateExtendedScope.run(scope, fn);
}

export function currentActiveSourceUpdateExtendedScope():
  | ActiveSourceUpdateExtendedScope
  | undefined {
  return activeSourceUpdateExtendedScope.getStore();
}

export interface ActiveReExtractChapterScope {
  readonly projectPath: string;
  readonly sessionId: string;
  readonly source: 're-extract-chapter';
}

const activeReExtractChapterScope = new AsyncLocalStorage<ActiveReExtractChapterScope>();

/**
 * Scope an authorized `reExtractChapter` execution (IPC or standalone sync_chapter_state)
 * to its canonical project path so internal derived-write tools (including
 * `materialize_chapter_summary`) succeed while outside callers stay fail-closed.
 */
export function runWithActiveReExtractChapterScope<T>(
  scope: ActiveReExtractChapterScope,
  fn: () => T,
): T {
  return activeReExtractChapterScope.run(scope, fn);
}

const REEXTRACT_INTERNAL_WRITE_TOOLS = new Set([
  'relationship_graph_apply',
  'promise_ledger_update',
  'arc_ledger_update',
  'materialize_chapter_summary',
]);

/**
 * Allow ONLY the 4 internal `reExtractChapter` derived-write tools when invoked
 * inside an active verified `sync_chapter_state` parent scope, `source-update`
 * extended scope, or `reExtractChapter` scope whose canonical project path matches.
 */
export function isAuthorizedInternalReExtractWrite(toolId: string, projectPath: string): boolean {
  if (!REEXTRACT_INTERNAL_WRITE_TOOLS.has(toolId)) return false;
  const targetKey = projectWriteKey(projectPath);
  const syncParent = activeSyncChapterStateParent.getStore();
  if (syncParent && projectWriteKey(syncParent.operation.projectPath) === targetKey) {
    return true;
  }
  const sourceUpdate = activeSourceUpdateExtendedScope.getStore();
  if (
    sourceUpdate &&
    sourceUpdate.source === 'source-update-extended' &&
    sourceUpdate.operationId.length > 0 &&
    projectWriteKey(sourceUpdate.projectPath) === targetKey
  ) {
    return true;
  }
  const reExtract = activeReExtractChapterScope.getStore();
  if (
    reExtract &&
    reExtract.source === 're-extract-chapter' &&
    reExtract.sessionId.length > 0 &&
    projectWriteKey(reExtract.projectPath) === targetKey
  ) {
    return true;
  }
  return false;
}

const liveDispatchingConversationScope = new AsyncLocalStorage<string>();

/**
 * Scope an in-flight external ingress callback to its exact conversation so
 * source validation skips ONLY that conversation's live dispatching rows that
 * have not recorded any evidence yet (never 'unknown' or foreign rows).
 */
export function runWithLiveDispatchingConversationScope<T>(conversationId: string, fn: () => T): T {
  return liveDispatchingConversationScope.run(conversationId, fn);
}

export function currentLiveDispatchingConversationId(): string | undefined {
  return liveDispatchingConversationScope.getStore();
}

const activeSyncChapterStateMutations = new Map<string, Set<symbol>>();
const activeSyncMutationKey = (conversationId: string, projectPath: string) =>
  `${projectWriteKey(projectPath)}\0${conversationId}`;

/**
 * Live in-process registry of actively executing `sync_chapter_state` mutations,
 * strictly keyed by canonical project path + conversationId. Never reads SQLite.
 */
export async function runWithActiveSyncChapterStateMutationScope<T>(
  scope: { readonly conversationId: string; readonly projectPath: string },
  fn: () => Promise<T>,
): Promise<T> {
  const key = activeSyncMutationKey(scope.conversationId, scope.projectPath);
  const token = Symbol(key);
  let bucket = activeSyncChapterStateMutations.get(key);
  if (!bucket) {
    bucket = new Set();
    activeSyncChapterStateMutations.set(key, bucket);
  }
  bucket.add(token);
  try {
    return await fn();
  } finally {
    bucket.delete(token);
    if (bucket.size === 0) activeSyncChapterStateMutations.delete(key);
  }
}

export function isActiveSyncChapterStateForConversation(
  conversationId: string,
  projectPath: string,
): boolean {
  if (!conversationId) return false;
  const bucket = activeSyncChapterStateMutations.get(
    activeSyncMutationKey(conversationId, projectPath),
  );
  return bucket !== undefined && bucket.size > 0;
}

/**
 * True ONLY during ACP `ingress-in-flight` source validation when the exact same
 * conversation + canonical project has a live `sync_chapter_state` execution
 * modifying world/setting/project files before its `finally` mutation receipt settles.
 */
export function shouldDeferLiveSyncProjectionDrift(projectPath: string): boolean {
  const liveConvId = liveDispatchingConversationScope.getStore();
  return (
    liveConvId !== undefined && isActiveSyncChapterStateForConversation(liveConvId, projectPath)
  );
}
