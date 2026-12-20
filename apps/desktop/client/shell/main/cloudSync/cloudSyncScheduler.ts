import { AsyncLocalStorage } from 'node:async_hooks';
import path from 'node:path';
import type { CloudSyncDirection } from '@closure/shared-contracts';
import { readStoredConflicts } from './cloudSyncMergeResolver';
import { isShowcaseProjectPath } from './cloudSyncPolicyGuard';
import { readLocalSyncState } from './portableSyncTree';

export const DEFAULT_CLOUD_SYNC_DEBOUNCE_MS = 60_000;
export const DEFAULT_CLOUD_SYNC_MAX_WAIT_MS = 5 * 60_000;
export const DEFAULT_CLOUD_SYNC_BUSY_RETRY_MS = 15_000;
export const DEFAULT_CLOUD_SYNC_SHUTDOWN_BUDGET_MS = 8_000;

export interface CloudSyncSchedulerEngineAdapter {
  getSettings(): { enabled: boolean; autoSync: boolean; dailyAutoSnapshot: boolean };
  syncProject(
    projectPath: string,
    options?: {
      mode?: CloudSyncDirection;
      triggerDailySnapshot?: boolean;
      signal?: AbortSignal;
    },
  ): Promise<{ changed: boolean }>;
}

export interface CloudSyncSchedulerOptions {
  readonly engine: CloudSyncSchedulerEngineAdapter;
  readonly isProjectBusy?: (projectPath: string) => boolean;
  readonly debounceMs?: number;
  readonly maxWaitMs?: number;
  readonly busyRetryMs?: number;
  readonly now?: () => number;
  readonly onError?: (projectPath: string, error: unknown) => void;
}

interface ScheduledProjectEntry {
  readonly projectPath: string;
  timer: ReturnType<typeof setTimeout> | null;
  firstDirtyAt: number | null;
  pendingMode: CloudSyncDirection | null;
  pendingDailySnapshot: boolean;
  inFlight: Promise<void> | null;
  pendingAfterInFlight: boolean;
}

/**
 * Event-driven cloud sync scheduler using AsyncLocalStorage-detached chained `setTimeout`
 * (zero `setInterval`), 60s/5min change debounce, 15s busy backoff, conflict pause,
 * daily auto-snapshot trigger, and bounded 8s best-effort shutdown flush.
 */
export class CloudSyncScheduler {
  private readonly engine: CloudSyncSchedulerEngineAdapter;
  private readonly isProjectBusyFn: (projectPath: string) => boolean;
  private readonly debounceMs: number;
  private readonly maxWaitMs: number;
  private readonly busyRetryMs: number;
  private readonly nowFn: () => number;
  private readonly onErrorFn?: (projectPath: string, error: unknown) => void;
  private readonly entries = new Map<string, ScheduledProjectEntry>();
  private disposed = false;

  constructor(options: CloudSyncSchedulerOptions) {
    this.engine = options.engine;
    this.isProjectBusyFn = options.isProjectBusy ?? (() => false);
    this.debounceMs = options.debounceMs ?? DEFAULT_CLOUD_SYNC_DEBOUNCE_MS;
    this.maxWaitMs = options.maxWaitMs ?? DEFAULT_CLOUD_SYNC_MAX_WAIT_MS;
    this.busyRetryMs = options.busyRetryMs ?? DEFAULT_CLOUD_SYNC_BUSY_RETRY_MS;
    this.nowFn = options.now ?? (() => Date.now());
    this.onErrorFn = options.onError;
  }

  private normalizeKey(projectPath: string): string {
    const resolved = path.resolve(projectPath);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  }

  private getOrCreateEntry(projectPath: string): ScheduledProjectEntry {
    const resolved = path.resolve(projectPath);
    const key = this.normalizeKey(resolved);
    let entry = this.entries.get(key);
    if (!entry) {
      entry = {
        projectPath: resolved,
        timer: null,
        firstDirtyAt: null,
        pendingMode: null,
        pendingDailySnapshot: false,
        inFlight: null,
        pendingAfterInFlight: false,
      };
      this.entries.set(key, entry);
    }
    return entry;
  }

  private clearTimer(entry: ScheduledProjectEntry): void {
    if (entry.timer !== null) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
  }

  private scheduleTimer(entry: ScheduledProjectEntry, delayMs: number): void {
    this.clearTimer(entry);
    if (this.disposed) return;
    const detachedCallback = AsyncLocalStorage.snapshot();
    const timer = setTimeout(
      () => {
        entry.timer = null;
        detachedCallback(() => {
          void this.executeEntry(entry);
        });
      },
      Math.max(0, delayMs),
    );
    timer.unref?.();
    entry.timer = timer;
  }

  private isProjectEligibleForAutoSync(projectPath: string): boolean {
    if (this.disposed || isShowcaseProjectPath(projectPath)) return false;
    const settings = this.engine.getSettings();
    if (!settings.enabled || !settings.autoSync) return false;
    const state = readLocalSyncState(projectPath);
    if (!state || !state.enabled || !state.autoSync) return false;
    return true;
  }

  private hasUnresolvedConflicts(projectPath: string): boolean {
    const stored = readStoredConflicts(projectPath);
    return Boolean(stored && stored.conflicts.length > 0);
  }

  /** Silent check when opening a project: fast-forwards/merges remote changes when idle. */
  notifyProjectOpened(projectPath: string): void {
    if (!this.isProjectEligibleForAutoSync(projectPath)) return;
    if (this.hasUnresolvedConflicts(projectPath)) return;
    const entry = this.getOrCreateEntry(projectPath);
    entry.pendingMode = entry.pendingMode ?? 'auto';
    if (entry.inFlight) {
      entry.pendingAfterInFlight = true;
      return;
    }
    this.scheduleTimer(entry, 0);
  }

  /** Debounces local project edits (60s quiet window, 5min maxWait) and arms daily auto-snapshot. */
  notifyProjectChanged(projectPath: string): void {
    if (!this.isProjectEligibleForAutoSync(projectPath)) return;
    if (this.hasUnresolvedConflicts(projectPath)) return;
    const entry = this.getOrCreateEntry(projectPath);
    const now = this.nowFn();
    if (entry.firstDirtyAt === null) {
      entry.firstDirtyAt = now;
    }
    entry.pendingMode = 'auto';
    entry.pendingDailySnapshot = true;

    if (entry.inFlight) {
      entry.pendingAfterInFlight = true;
      return;
    }

    const elapsed = now - entry.firstDirtyAt;
    const remainingMaxWait = Math.max(0, this.maxWaitMs - elapsed);
    const delay = Math.min(this.debounceMs, remainingMaxWait);
    this.scheduleTimer(entry, delay);
  }

  /** Triggers a best-effort flush when a project is closed or switched away. */
  notifyProjectClosed(projectPath: string): void {
    const key = this.normalizeKey(projectPath);
    const entry = this.entries.get(key);
    if (!entry) return;
    this.clearTimer(entry);
    if (entry.firstDirtyAt !== null && !this.hasUnresolvedConflicts(entry.projectPath)) {
      void this.executeEntry(entry);
    }
  }

  hasPendingWork(): boolean {
    for (const entry of this.entries.values()) {
      if (entry.inFlight !== null) return true;
      if (entry.firstDirtyAt !== null || entry.pendingMode !== null) return true;
      if (entry.timer !== null) return true;
    }
    return false;
  }

  private async executeEntry(entry: ScheduledProjectEntry, signal?: AbortSignal): Promise<void> {
    if (this.disposed) return;
    if (entry.inFlight) {
      entry.pendingAfterInFlight = true;
      return;
    }
    if (!this.isProjectEligibleForAutoSync(entry.projectPath)) {
      entry.firstDirtyAt = null;
      entry.pendingMode = null;
      entry.pendingDailySnapshot = false;
      this.clearTimer(entry);
      return;
    }
    if (this.hasUnresolvedConflicts(entry.projectPath)) {
      entry.firstDirtyAt = null;
      entry.pendingMode = null;
      entry.pendingDailySnapshot = false;
      this.clearTimer(entry);
      return;
    }
    if (this.isProjectBusyFn(entry.projectPath)) {
      this.scheduleTimer(entry, this.busyRetryMs);
      return;
    }

    const mode = entry.pendingMode ?? 'auto';
    const triggerDailySnapshot = entry.pendingDailySnapshot;
    entry.firstDirtyAt = null;
    entry.pendingMode = null;
    entry.pendingDailySnapshot = false;
    this.clearTimer(entry);

    const runPromise = (async () => {
      try {
        await this.engine.syncProject(entry.projectPath, {
          mode,
          triggerDailySnapshot,
          signal,
        });
      } catch (err) {
        this.onErrorFn?.(entry.projectPath, err);
      } finally {
        entry.inFlight = null;
        if (entry.pendingAfterInFlight && !this.disposed) {
          entry.pendingAfterInFlight = false;
          entry.pendingMode = entry.pendingMode ?? 'auto';
          if (entry.firstDirtyAt === null) entry.firstDirtyAt = this.nowFn();
          this.scheduleTimer(entry, this.debounceMs);
        }
      }
    })();

    entry.inFlight = runPromise;
    await runPromise;
  }

  /**
   * Bounded best-effort shutdown flush (default 8s budget) that never blocks app exit.
   */
  async flushWithBudget(budgetMs: number = DEFAULT_CLOUD_SYNC_SHUTDOWN_BUDGET_MS): Promise<void> {
    if (!this.hasPendingWork()) return;
    const ac = new AbortController();
    const tasks: Promise<void>[] = [];

    for (const entry of this.entries.values()) {
      this.clearTimer(entry);
      if (entry.inFlight) {
        tasks.push(entry.inFlight);
      } else if (
        (entry.firstDirtyAt !== null || entry.pendingMode !== null) &&
        !this.hasUnresolvedConflicts(entry.projectPath) &&
        !this.isProjectBusyFn(entry.projectPath)
      ) {
        tasks.push(this.executeEntry(entry, ac.signal));
      } else {
        entry.firstDirtyAt = null;
        entry.pendingMode = null;
      }
    }

    if (tasks.length === 0) return;

    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<void>((resolve) => {
      timer = setTimeout(
        () => {
          ac.abort();
          resolve();
        },
        Math.max(0, budgetMs),
      );
      timer.unref?.();
    });

    try {
      await Promise.race([Promise.allSettled(tasks).then(() => undefined), deadline]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  dispose(): void {
    this.disposed = true;
    for (const entry of this.entries.values()) {
      this.clearTimer(entry);
      entry.firstDirtyAt = null;
      entry.pendingMode = null;
      entry.pendingAfterInFlight = false;
    }
    this.entries.clear();
  }
}
