import { projectWriteKey } from '@closure/storage-engine/fs/projectWriteLock';

export type ProjectMetaLeaderRunChecker = (projectPath: string) => boolean;

type DeferredFlushHandler = (projectDir: string) => Promise<void>;

let leaderRunChecker: ProjectMetaLeaderRunChecker | null = null;
const deferredFlushHandlers = new Map<
  string,
  { projectDir: string; flush: DeferredFlushHandler }
>();

/**
 * Registers the active leader-run predicate (production = `agentIpc.isProjectLeaderRunActive`).
 * Isolated in a leaf module so tests that mock `projectMetaIpc` without extra exports never fail.
 */
export function setProjectMetaLeaderRunChecker(
  fn: ProjectMetaLeaderRunChecker | null | undefined,
): void {
  leaderRunChecker = fn ?? null;
}

export function isProjectMetaLeaderRunActive(projectDir: string): boolean {
  return leaderRunChecker?.(projectDir) === true;
}

export function scheduleDeferredChaptersMetaSync(
  projectDir: string,
  flush: DeferredFlushHandler,
  options?: { onlyIfEmpty?: boolean },
): void {
  const key = projectWriteKey(projectDir);
  if (options?.onlyIfEmpty && deferredFlushHandlers.has(key)) return;
  deferredFlushHandlers.set(key, { projectDir, flush });
}

export function clearDeferredChaptersMetaSync(projectDir: string): void {
  deferredFlushHandlers.delete(projectWriteKey(projectDir));
}

export async function flushDeferredChaptersMetaSync(projectDir: string): Promise<void> {
  const key = projectWriteKey(projectDir);
  const pending = deferredFlushHandlers.get(key);
  if (!pending) return;
  if (isProjectMetaLeaderRunActive(projectDir)) return;
  deferredFlushHandlers.delete(key);
  await pending.flush(pending.projectDir);
}
