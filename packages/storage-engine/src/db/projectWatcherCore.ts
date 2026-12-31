import path from 'node:path';
import { foldPathForDenyOrKey } from '@closure/shared-contracts';
import { projectWriteKey } from './projectWriteKey';
import { watchDir, type DirWatcher } from '../fs/watchFactory';
import { assertSafePath } from '@closure/shell-core/core/pathGuard';
import { getLogger } from '@closure/shell-core/logger';
import type { NativeRestoreResourceHoldLike as NativeRestoreResourceHold } from '@closure/shell-core/core/writeLockHooks';

/** Coalesce rapid editor/autosave bursts into one debounced reindex flush. */
export const PROJECT_WATCHER_DEBOUNCE_MS = 500;

function normalizeLexicalKey(targetPath: string): string {
  return foldPathForDenyOrKey(path.resolve(targetPath));
}

export function isSameOrInsidePath(candidate: string, targetRoot: string): boolean {
  for (const [cand, root] of [
    [projectWriteKey(candidate), projectWriteKey(targetRoot)],
    [normalizeLexicalKey(candidate), normalizeLexicalKey(targetRoot)],
  ] as const) {
    if (cand === root) return true;
    const prefix = root.endsWith('/') ? root : `${root}/`;
    if (cand.startsWith(prefix)) return true;
  }
  return false;
}

export async function awaitTrackedWorkForPath(
  workMap: ReadonlyMap<string, ReadonlySet<Promise<unknown>>>,
  projectPath: string,
): Promise<void> {
  const pending: Promise<unknown>[] = [];
  for (const [workKey, tasks] of workMap) {
    if (isSameOrInsidePath(workKey, projectPath)) {
      pending.push(...tasks);
    }
  }
  if (pending.length > 0) {
    await Promise.allSettled(pending);
  }
}

/**
 * Seal the live watcher callback for `projectDir`, admit any pending debounce via
 * `admitPendingDebounce`, and return a restore hold that drains accepted tails.
 */
export function createRestoreHoldFromSealedMap(
  sealedProjects: Map<string, object>,
  workMap: ReadonlyMap<string, ReadonlySet<Promise<unknown>>>,
  projectDir: string,
  admitPendingDebounce: (key: string) => void,
): NativeRestoreResourceHold {
  const key = projectWriteKey(projectDir);
  const token = {};
  if (sealedProjects.has(key)) throw new Error('project-restore-busy');
  admitPendingDebounce(key);
  sealedProjects.set(key, token);
  const accepted = [...(workMap.get(key) ?? [])];
  const assertSealed = () => {
    if (sealedProjects.get(key) !== token) throw new Error('restore-watcher-owner-changed');
  };
  return {
    assertSealed,
    async drain() {
      assertSealed();
      const settled = await Promise.allSettled(accepted);
      const failed = settled.filter(
        (result): result is PromiseRejectedResult => result.status === 'rejected',
      );
      if (failed.length) {
        throw new AggregateError(
          failed.map((result) => result.reason),
          'restore-watcher-drain-failed',
        );
      }
      assertSealed();
    },
    release() {
      assertSealed();
      sealedProjects.delete(key);
    },
  };
}

export interface ProjectReindexWatcherConfig {
  shouldReact: (filename: string | null) => boolean;
  reindex: (projectDir: string) => Promise<unknown>;
  debounceMs?: number;
  logs: {
    started: string;
    error: string;
    unavailable: string;
    reindexFailed?: string;
  };
}

export interface ProjectReindexWatcher {
  start: (projectDir: string) => void;
  stop: () => void;
  stopForPath: (projectPath: string) => Promise<void>;
  sealForRestore: (projectDir: string) => NativeRestoreResourceHold;
}

/**
 * Shared single-active-project recursive directory watcher with debounce coalescing,
 * in-flight work tracking, path-scoped close/drain, and restore sealing.
 */
export function createProjectReindexWatcher(
  config: ProjectReindexWatcherConfig,
): ProjectReindexWatcher {
  let activeWatcher: DirWatcher | null = null;
  let activeProjectDir: string | null = null;
  let debounceTimer: NodeJS.Timeout | null = null;
  const sealedProjects = new Map<string, object>();
  const activeWork = new Map<string, Set<Promise<unknown>>>();
  const debounceMs = config.debounceMs ?? 500;
  const reindexFailedMsg = config.logs.reindexFailed ?? 'watcher reindex failed';

  function trackWork(projectDir: string): void {
    const key = projectWriteKey(projectDir);
    const work = config.reindex(projectDir);
    const pending = activeWork.get(key) ?? new Set<Promise<unknown>>();
    pending.add(work);
    activeWork.set(key, pending);
    const clear = () => {
      pending.delete(work);
      if (!pending.size) activeWork.delete(key);
    };
    work.then(clear, clear);
    void work.catch((err) => getLogger().warn({ projectDir, err: String(err) }, reindexFailedMsg));
  }

  function scheduleReindex(): void {
    if (!activeProjectDir || sealedProjects.has(projectWriteKey(activeProjectDir))) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      if (activeProjectDir) trackWork(activeProjectDir);
    }, debounceMs);
  }

  function stop(): void {
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (activeWatcher) {
      try {
        activeWatcher.close();
      } catch {
        // ignore close errors
      }
      activeWatcher = null;
    }
    activeProjectDir = null;
  }

  function start(projectDir: string): void {
    assertSafePath(projectDir);
    const resolved = path.resolve(projectDir);
    if (sealedProjects.has(projectWriteKey(resolved)))
      throw new Error('project-restore-in-progress');
    if (activeProjectDir === resolved && activeWatcher) return;

    stop();

    try {
      activeWatcher = watchDir(resolved, (_event, filename) => {
        const name = typeof filename === 'string' ? filename : null;
        if (!config.shouldReact(name)) return;
        scheduleReindex();
      });
      activeProjectDir = resolved;
      activeWatcher.on('error', (err) => {
        getLogger().warn(
          { projectDir: resolved, err: err instanceof Error ? err.message : String(err) },
          config.logs.error,
        );
        stop();
      });
      getLogger().info({ projectDir: resolved }, config.logs.started);
    } catch (err) {
      getLogger().warn(
        { projectDir: resolved, err: err instanceof Error ? err.message : String(err) },
        config.logs.unavailable,
      );
      activeWatcher = null;
      activeProjectDir = null;
    }
  }

  async function stopForPath(projectPath: string): Promise<void> {
    if (activeProjectDir !== null && isSameOrInsidePath(activeProjectDir, projectPath)) {
      stop();
    }
    await awaitTrackedWorkForPath(activeWork, projectPath);
  }

  function sealForRestore(projectDir: string): NativeRestoreResourceHold {
    return createRestoreHoldFromSealedMap(sealedProjects, activeWork, projectDir, (key) => {
      if (activeProjectDir && projectWriteKey(activeProjectDir) === key && debounceTimer) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
        trackWork(activeProjectDir);
      }
    });
  }

  return { start, stop, stopForPath, sealForRestore };
}
