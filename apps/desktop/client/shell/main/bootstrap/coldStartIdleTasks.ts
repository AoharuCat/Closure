import type { BrowserWindow } from 'electron';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { clampUsageRetentionDays } from '@closure/shared-contracts';
import type { MainFeatureRegistry } from './lazyFeatureRegistry';

const COLD_START_IDLE_DELAY_MS = 3_000;
const IDLE_WARMUP_STEP_MS = 150;
const IDLE_WARMUP_FEATURE_IDS = [
  'character-graph',
  'world-and-sim',
  'visual-studio',
  'workspace-aux',
  'chapter-chain-and-lint',
  'materials-and-inbox',
] as const;

export interface ColdStartIdleLogger {
  info(objOrMsg: unknown, msg?: string): void;
  warn(objOrMsg: unknown, msg?: string): void;
}

export interface ColdStartIdleControllerDeps {
  readonly getLogger: () => ColdStartIdleLogger;
  readonly getUserDataPath: () => string;
  readonly readUsageRetentionDays: () => number | undefined;
  readonly getMainWindow: () => BrowserWindow | null;
  readonly isQuitting: () => boolean;
  readonly isAborted: () => boolean;
  readonly ensureMineruStartup: () => void;
  readonly featureRegistry: MainFeatureRegistry;
}

export interface ColdStartIdleController {
  readonly scrubLegacyStudioPrefsOnce: () => Promise<void>;
  readonly reconcileDeconJobsOnce: () => Promise<void>;
  readonly reconcileCraftDistillsOnce: () => Promise<void>;
  readonly reconcileDeepInquiryOnce: () => Promise<void>;
  readonly scheduleIdleAfterWindowTasks: () => void;
  readonly cancel: () => void;
}

/**
 * Manages Partition C `idle-after-window` background tasks and idempotent one-time
 * startup reconcilers shared with lazy Partition B feature modules.
 */
export function createColdStartIdleController(
  deps: ColdStartIdleControllerDeps,
): ColdStartIdleController {
  let studioPrefsScrubPromise: Promise<void> | undefined;
  let deconJobsReconcilePromise: Promise<void> | undefined;
  let craftDistillsReconcilePromise: Promise<void> | undefined;
  let deepInquiryReconcilePromise: Promise<void> | undefined;
  let idleAfterWindowTimer: ReturnType<typeof setTimeout> | null = null;
  let microIdleTimer: ReturnType<typeof setTimeout> | null = null;
  let warmupTimer: ReturnType<typeof setTimeout> | null = null;
  let detachLoadListener: (() => void) | null = null;
  let cancelled = false;

  const isStopped = (): boolean => cancelled || deps.isQuitting() || deps.isAborted();

  const clearWarmupTimer = (): void => {
    if (warmupTimer !== null) {
      clearTimeout(warmupTimer);
      warmupTimer = null;
    }
  };

  const scheduleInteractiveModuleWarmup = (index = 0): void => {
    if (isStopped()) return;
    if (index >= IDLE_WARMUP_FEATURE_IDS.length) return;
    const moduleId = IDLE_WARMUP_FEATURE_IDS[index]!;
    const timer = setTimeout(() => {
      warmupTimer = null;
      if (isStopped()) return;
      void deps.featureRegistry
        .activate(moduleId)
        .catch((err) => {
          if (isStopped()) return;
          deps
            .getLogger()
            .warn(
              { moduleId, err: err instanceof Error ? err.message : String(err) },
              'cold start idle feature warmup failed (non-fatal)',
            );
        })
        .finally(() => {
          if (!isStopped()) {
            scheduleInteractiveModuleWarmup(index + 1);
          }
        });
    }, IDLE_WARMUP_STEP_MS);
    (timer as { unref?: () => void }).unref?.();
    warmupTimer = timer;
  };

  const scrubLegacyStudioPrefsOnce = (): Promise<void> => {
    if (!studioPrefsScrubPromise) {
      studioPrefsScrubPromise = (async () => {
        try {
          const { scrubLegacyStudioPreferencesOnStartup } = await import(
            '@closure/media-research/imageStudio/studioPreferencesStore'
          );
          const scrubResult = scrubLegacyStudioPreferencesOnStartup();
          if (scrubResult.scrubbedFiles.length > 0) {
            deps.getLogger().info(
              {
                scrubbedFileCount: scrubResult.scrubbedFiles.length,
                migratedFields: scrubResult.migratedFields,
              },
              'studio preferences: legacy plaintext credentials scrubbed on startup',
            );
          }
        } catch (err) {
          deps
            .getLogger()
            .warn(
              { err: err instanceof Error ? err.message : String(err) },
              'studio preferences: startup legacy plaintext scrub failed (non-fatal)',
            );
        }
      })();
    }
    return studioPrefsScrubPromise;
  };

  const reconcileDeconJobsOnce = (): Promise<void> => {
    if (!deconJobsReconcilePromise) {
      deconJobsReconcilePromise = (async () => {
        try {
          const { reconcileStaleDeconJobsOnStartup } = await import('../decon/deconJob');
          const flipped = reconcileStaleDeconJobsOnStartup();
          if (flipped > 0) {
            deps
              .getLogger()
              .info({ flipped }, 'decon: stale running jobs reconciled to paused on startup');
          }
        } catch (err) {
          deps
            .getLogger()
            .warn(
              { err: err instanceof Error ? err.message : String(err) },
              'decon: stale-job startup reconciliation failed (non-fatal)',
            );
        }
      })();
    }
    return deconJobsReconcilePromise;
  };

  const reconcileCraftDistillsOnce = (): Promise<void> => {
    if (!craftDistillsReconcilePromise) {
      craftDistillsReconcilePromise = (async () => {
        try {
          const { closeStaleRunningDistills } = await import(
            '@closure/storage-engine/db/closureCraftDistillRepository'
          );
          const closed = closeStaleRunningDistills();
          if (closed > 0) {
            deps
              .getLogger()
              .info(
                { closed },
                'craft distill: stale non-terminal ledgers reconciled to failed on startup',
              );
          }
        } catch (err) {
          deps
            .getLogger()
            .warn(
              { err: err instanceof Error ? err.message : String(err) },
              'craft distill: startup ledger reconciliation failed (non-fatal)',
            );
        }
      })();
    }
    return craftDistillsReconcilePromise;
  };

  const reconcileDeepInquiryOnce = (): Promise<void> => {
    if (!deepInquiryReconcilePromise) {
      deepInquiryReconcilePromise = (async () => {
        try {
          const { reconcileAllStaleDeepInquiryWorkOnStartup } = await import(
            '../runtime/deepInquiry/resumabilityBridge'
          );
          const reconciled = reconcileAllStaleDeepInquiryWorkOnStartup();
          if (reconciled.reconciledRuns > 0 || reconciled.reconciledReadingSessions > 0) {
            deps
              .getLogger()
              .info(
                reconciled,
                'deep inquiry: stale running work reconciled to interrupted on startup',
              );
          }
        } catch (err) {
          deps
            .getLogger()
            .warn(
              { err: err instanceof Error ? err.message : String(err) },
              'deep inquiry: startup reconciliation failed (non-fatal)',
            );
        }
      })();
    }
    return deepInquiryReconcilePromise;
  };

  const scheduleIdleAfterWindowTasks = (): void => {
    if (isStopped()) return;

    const micro = setTimeout(() => {
      microIdleTimer = null;
      if (isStopped()) return;
      void import('@closure/storage-engine/db/llmUsageLedgerRepository')
        .then(({ pruneExpiredLedger }) => {
          if (isStopped()) return;
          const pruned = pruneExpiredLedger(clampUsageRetentionDays(deps.readUsageRetentionDays()));
          if (pruned > 0) {
            deps
              .getLogger()
              .info({ pruned }, 'usage ledger: startup retention prune removed expired rows');
          }
        })
        .catch((err) => {
          if (isStopped()) return;
          deps
            .getLogger()
            .warn(
              { err: err instanceof Error ? err.message : String(err) },
              'usage ledger: startup retention prune failed (non-fatal)',
            );
        });

      const cloudSyncConfigPath = path.join(deps.getUserDataPath(), 'cloud-sync', 'config.json');
      // sync-fs-allow: idle-cloud-sync-config-probe
      if (existsSync(cloudSyncConfigPath)) {
        void deps.featureRegistry.activate('cloud-sync').catch((err) => {
          if (isStopped()) return;
          deps
            .getLogger()
            .warn(
              { err: err instanceof Error ? err.message : String(err) },
              'cloud sync idle activation failed (non-fatal)',
            );
        });
      }
    }, 0);
    (micro as { unref?: () => void }).unref?.();
    microIdleTimer = micro;

    const armIdleTasks = () => {
      if (isStopped()) return;
      if (idleAfterWindowTimer !== null) {
        clearTimeout(idleAfterWindowTimer);
        idleAfterWindowTimer = null;
      }
      clearWarmupTimer();
      const timer = setTimeout(() => {
        idleAfterWindowTimer = null;
        if (isStopped()) return;
        void import('../db/craftKbWatcher')
          .then(({ startCraftKbWatcher }) => {
            if (!isStopped()) return startCraftKbWatcher();
          })
          .catch((err) => {
            if (isStopped()) return;
            deps
              .getLogger()
              .warn(
                { err: err instanceof Error ? err.message : String(err) },
                'craft-kb watcher start failed (non-fatal)',
              );
          });
        deps.ensureMineruStartup();
        void scrubLegacyStudioPrefsOnce();
        void reconcileDeconJobsOnce();
        void reconcileCraftDistillsOnce();
        void reconcileDeepInquiryOnce();
        scheduleInteractiveModuleWarmup(0);
      }, COLD_START_IDLE_DELAY_MS);
      (timer as { unref?: () => void }).unref?.();
      idleAfterWindowTimer = timer;
    };

    const win = deps.getMainWindow();
    if (
      win &&
      (typeof win.isDestroyed !== 'function' || !win.isDestroyed()) &&
      win.webContents &&
      (typeof win.webContents.isDestroyed !== 'function' || !win.webContents.isDestroyed()) &&
      typeof win.webContents.isLoading === 'function' &&
      win.webContents.isLoading()
    ) {
      const wc = win.webContents;
      detachLoadListener?.();
      const onDidFinishLoad = () => {
        detachLoadListener = null;
        armIdleTasks();
      };
      wc.once('did-finish-load', onDidFinishLoad);
      detachLoadListener = () => {
        wc.removeListener?.('did-finish-load', onDidFinishLoad);
      };
    } else {
      armIdleTasks();
    }
  };

  const cancel = (): void => {
    cancelled = true;
    detachLoadListener?.();
    detachLoadListener = null;
    if (microIdleTimer !== null) {
      clearTimeout(microIdleTimer);
      microIdleTimer = null;
    }
    if (idleAfterWindowTimer !== null) {
      clearTimeout(idleAfterWindowTimer);
      idleAfterWindowTimer = null;
    }
    clearWarmupTimer();
  };

  return {
    scrubLegacyStudioPrefsOnce,
    reconcileDeconJobsOnce,
    reconcileCraftDistillsOnce,
    reconcileDeepInquiryOnce,
    scheduleIdleAfterWindowTasks,
    cancel,
  };
}
