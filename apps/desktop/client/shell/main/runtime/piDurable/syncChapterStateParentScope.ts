import { AsyncLocalStorage } from 'node:async_hooks';
import type { PiNativeOperationRef } from '@closure/shared-contracts';

export interface ActiveSyncChapterStateParent {
  readonly operation: PiNativeOperationRef;
  readonly occurrenceKey: string;
}

const activeSyncChapterStateParent = new AsyncLocalStorage<ActiveSyncChapterStateParent>();

/**
 * Scope the currently dispatching outer `sync_chapter_state` occurrence across
 * `runOutsideNativeOccurrence` so nested child reads skip ONLY that exact
 * active parent row without relaxing checks on any other unsettled occurrence.
 */
export function runWithActiveSyncChapterStateParent<T>(
  parent: ActiveSyncChapterStateParent,
  fn: () => T,
): T {
  return activeSyncChapterStateParent.run(parent, fn);
}

export function currentActiveSyncChapterStateParent(): ActiveSyncChapterStateParent | undefined {
  return activeSyncChapterStateParent.getStore();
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
