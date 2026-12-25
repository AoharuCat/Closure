import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { writeStoredConflicts } from '@closure/creative-domains/cloudSync/cloudSyncMergeResolver';
import {
  CloudSyncScheduler,
  DEFAULT_CLOUD_SYNC_BUSY_RETRY_MS,
  DEFAULT_CLOUD_SYNC_DEBOUNCE_MS,
  DEFAULT_CLOUD_SYNC_MAX_WAIT_MS,
  DEFAULT_CLOUD_SYNC_SHUTDOWN_BUDGET_MS,
  type CloudSyncSchedulerEngineAdapter,
} from '@closure/creative-domains/cloudSync/cloudSyncScheduler';
import { writeLocalSyncState } from '@closure/creative-domains/cloudSync/portableSyncTree';
import { CLOUD_SYNC_SCHEMA_VERSION } from '@closure/creative-domains/cloudSync/types';
import { createMainShutdownCoordinator } from '../../main/lifecycle/mainShutdownCoordinator';

vi.mock('electron', () => ({
  app: { getPath: () => os.tmpdir(), isPackaged: false },
  BrowserWindow: { getAllWindows: () => [] },
  safeStorage: { isEncryptionAvailable: () => false },
}));

function seedSyncEnabledProject(dir: string) {
  mkdirSync(dir, { recursive: true });
  writeLocalSyncState(dir, {
    schemaVersion: CLOUD_SYNC_SCHEMA_VERSION,
    syncId: 'sync-sched-1',
    enabled: true,
    autoSync: true,
    includeHindsight: true,
    includeSwipes: true,
    publicCloudOverrideGranted: false,
  });
}

describe('CloudSyncScheduler debounce, busy backoff, conflict pause, daily snapshot & 8s shutdown flush', () => {
  let tmpRoot: string;
  let projDir: string;

  beforeEach(() => {
    vi.useFakeTimers();
    tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'closure-cs-sched-'));
    projDir = path.join(tmpRoot, 'novel-a');
    seedSyncEnabledProject(projDir);
  });

  afterEach(() => {
    vi.useRealTimers();
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('debounces rapid edits for 60s and triggers daily auto-snapshot on first change', async () => {
    const syncProject = vi.fn(async () => ({ changed: true }));
    const engine: CloudSyncSchedulerEngineAdapter = {
      getSettings: () => ({ enabled: true, autoSync: true, dailyAutoSnapshot: true }),
      syncProject,
    };
    const scheduler = new CloudSyncScheduler({ engine, now: () => Date.now() });

    scheduler.notifyProjectChanged(projDir);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(syncProject).not.toHaveBeenCalled();

    // Another change resets the 60s quiet window
    scheduler.notifyProjectChanged(projDir);
    await vi.advanceTimersByTimeAsync(59_000);
    expect(syncProject).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1_000);
    expect(syncProject).toHaveBeenCalledTimes(1);
    expect(syncProject).toHaveBeenCalledWith(
      path.resolve(projDir),
      expect.objectContaining({ mode: 'auto', triggerDailySnapshot: true }),
    );
    scheduler.dispose();
  });

  it('enforces 5-minute maxWait under continuous edits every 30s', async () => {
    const syncProject = vi.fn(async () => ({ changed: true }));
    const engine: CloudSyncSchedulerEngineAdapter = {
      getSettings: () => ({ enabled: true, autoSync: true, dailyAutoSnapshot: true }),
      syncProject,
    };
    const scheduler = new CloudSyncScheduler({ engine, now: () => Date.now() });

    for (let elapsed = 0; elapsed < DEFAULT_CLOUD_SYNC_MAX_WAIT_MS; elapsed += 30_000) {
      scheduler.notifyProjectChanged(projDir);
      await vi.advanceTimersByTimeAsync(30_000);
    }

    expect(syncProject).toHaveBeenCalledTimes(1);
    expect(DEFAULT_CLOUD_SYNC_DEBOUNCE_MS).toBe(60_000);
    expect(DEFAULT_CLOUD_SYNC_MAX_WAIT_MS).toBe(300_000);
    scheduler.dispose();
  });

  it('backs off by 15s while isProjectBusy returns true and runs once idle', async () => {
    let busy = true;
    const syncProject = vi.fn(async () => ({ changed: true }));
    const engine: CloudSyncSchedulerEngineAdapter = {
      getSettings: () => ({ enabled: true, autoSync: true, dailyAutoSnapshot: true }),
      syncProject,
    };
    const scheduler = new CloudSyncScheduler({
      engine,
      isProjectBusy: () => busy,
      now: () => Date.now(),
    });

    scheduler.notifyProjectOpened(projDir);
    await vi.advanceTimersByTimeAsync(100);
    expect(syncProject).not.toHaveBeenCalled();
    expect(scheduler.hasPendingWork()).toBe(true);

    // Still busy after 15s -> defers another 15s
    await vi.advanceTimersByTimeAsync(DEFAULT_CLOUD_SYNC_BUSY_RETRY_MS);
    expect(syncProject).not.toHaveBeenCalled();

    // Becomes idle -> runs on next 15s tick
    busy = false;
    await vi.advanceTimersByTimeAsync(DEFAULT_CLOUD_SYNC_BUSY_RETRY_MS);
    expect(syncProject).toHaveBeenCalledTimes(1);
    scheduler.dispose();
  });

  it('pauses automatic push when unresolved conflicts exist in .closure/sync-conflicts.json', async () => {
    writeStoredConflicts(projDir, [{ conflictId: 'cf-1', path: 'chapters/ch1.md', kind: 'text' }]);
    const syncProject = vi.fn(async () => ({ changed: true }));
    const engine: CloudSyncSchedulerEngineAdapter = {
      getSettings: () => ({ enabled: true, autoSync: true, dailyAutoSnapshot: true }),
      syncProject,
    };
    const scheduler = new CloudSyncScheduler({ engine, now: () => Date.now() });

    scheduler.notifyProjectOpened(projDir);
    scheduler.notifyProjectChanged(projDir);
    await vi.advanceTimersByTimeAsync(DEFAULT_CLOUD_SYNC_MAX_WAIT_MS + 10_000);
    expect(syncProject).not.toHaveBeenCalled();
    scheduler.dispose();
  });

  it('bounds shutdown flushWithBudget to 8s even if remote sync hangs indefinitely', async () => {
    let aborted = false;
    const syncProject = vi.fn(
      (_p: string, opts?: { signal?: AbortSignal }) =>
        new Promise<{ changed: boolean }>((_resolve) => {
          opts?.signal?.addEventListener('abort', () => {
            aborted = true;
          });
        }),
    );
    const engine: CloudSyncSchedulerEngineAdapter = {
      getSettings: () => ({ enabled: true, autoSync: true, dailyAutoSnapshot: true }),
      syncProject,
    };
    const scheduler = new CloudSyncScheduler({ engine, now: () => Date.now() });
    scheduler.notifyProjectChanged(projDir);
    expect(scheduler.hasPendingWork()).toBe(true);

    let flushFinished = false;
    const flushPromise = scheduler
      .flushWithBudget(DEFAULT_CLOUD_SYNC_SHUTDOWN_BUDGET_MS)
      .then(() => {
        flushFinished = true;
      });

    await vi.advanceTimersByTimeAsync(7_999);
    expect(flushFinished).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    await flushPromise;
    expect(flushFinished).toBe(true);
    expect(aborted).toBe(true);
    scheduler.dispose();
  });

  it('integrates with MainShutdownCoordinator Phase 3 using the 8s cloud sync flush budget', async () => {
    let cloudSyncBudgetReceived = 0;
    let exitedCode: number | null = null;
    const coordinator = createMainShutdownCoordinator({
      now: () => Date.now(),
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      stopObservability: () => {},
      onBeginQuitDrain: () => {},
      sealMineruInstallation: () => {},
      startNativeParseDrain: async () => {},
      startSdkNwmDrain: async () => {},
      retireMineruInstallation: async () => {},
      getMineruMaintenanceFailure: () => undefined,
      startLlamaDrain: async () => {},
      disposeRerankerResourcesIpc: () => {},
      disposeLocalLlamaResourcesIpc: () => {},
      closeH2oResourceService: async () => {},
      closeRerankerResources: async () => {},
      prepareEmbeddingQuit: async () => {},
      closeBrowserResearchHosts: async () => {},
      closeAllDialogueHosts: async () => {},
      disposeAntigravityAcpHostPool: async () => {},
      closeChatGPTAuth: async () => {},
      disposeOpenRouterIpc: () => {},
      cancelOpenRouterSignIn: async () => {},
      stopSyncWatchersAndRuntimes: () => {},
      closeVectorIntegration: async (fn) => fn(),
      stopGlobalMaterialWatcher: () => {},
      sealGlobalMaterialResources: () => {},
      closeAllGlobalMaterialOwners: async () => {},
      finishEmbeddingQuit: async () => {},
      hasBackupPendingWork: () => false,
      flushBackupsWithBudget: async () => {},
      hasCloudSyncPendingWork: () => true,
      flushCloudSyncWithBudget: async (budgetMs) => {
        cloudSyncBudgetReceived = budgetMs;
      },
      wasAgyBridgeUsed: () => false,
      disposeAllSessionTranscriptSinks: () => {},
      closeDurableGatewayOnQuit: () => {},
      closeAllAgentSessionDbs: () => {},
      isRegistryDbOpen: () => false,
      purgeShowcaseGlobalSqliteData: () => {},
      clearEphemeralShowcaseProject: () => {},
      closeRegistryDb: () => {},
      closeDesktopLogs: async () => ({ healthy: true }),
      requestAppQuit: () => {
        coordinator.handleWillQuit({ preventDefault: () => {} });
      },
      exitApp: (code) => {
        exitedCode = code;
      },
    });

    coordinator.handleWillQuit({ preventDefault: () => {} });
    await vi.runAllTimersAsync();

    expect(cloudSyncBudgetReceived).toBe(8_000);
    expect(exitedCode).toBe(0);
  });
});
