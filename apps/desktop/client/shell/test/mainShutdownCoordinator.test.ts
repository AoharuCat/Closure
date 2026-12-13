import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  attachWindowCloseGuard,
  collectLeafErrorMessages,
  createMainShutdownCoordinator,
  type CloseGuardIpcLike,
  type CloseGuardWindowLike,
  type MainShutdownCoordinatorDeps,
} from '../main/lifecycle/mainShutdownCoordinator';

type Deferred = { promise: Promise<void>; resolve(): void; reject(err: Error): void };

function deferred(): Deferred {
  let resolve!: () => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  void promise.catch(() => {});
  return { promise, resolve, reject };
}

function createFixture(overrides: Partial<MainShutdownCoordinatorDeps> = {}) {
  const events: string[] = [];
  const errors: Array<{ obj: unknown; msg?: string }> = [];
  const warnings: Array<{ obj: unknown; msg?: string }> = [];
  const infos: Array<{ obj: unknown; msg?: string }> = [];
  const coordinatorRef: { current?: ReturnType<typeof createMainShutdownCoordinator> } = {};

  const mocks = {
    stopObservability: vi.fn(() => {
      events.push('stop-observability');
    }),
    onBeginQuitDrain: vi.fn(() => {
      events.push('begin-quit-drain');
    }),
    sealMineruInstallation: vi.fn(() => {
      events.push('seal-mineru');
    }),
    startNativeParseDrain: vi.fn(async () => {
      events.push('native-parse-drain');
    }),
    awaitMineruStartup: vi.fn(() => undefined as Promise<void> | undefined),
    startSdkNwmDrain: vi.fn(async () => {
      events.push('sdk-nwm-drain');
    }),
    retireMineruInstallation: vi.fn(async (nativeDrain: Promise<void>) => {
      await nativeDrain;
      events.push('retire-mineru');
    }),
    getMineruMaintenanceFailure: vi.fn(() => undefined as unknown),
    startLlamaDrain: vi.fn(async () => {
      events.push('llama-drain');
    }),
    disposeRerankerResourcesIpc: vi.fn(() => {
      events.push('reranker-ipc-off');
    }),
    disposeLocalLlamaResourcesIpc: vi.fn(() => {
      events.push('local-llama-ipc-off');
    }),
    closeH2oResourceService: vi.fn(async () => {
      events.push('h2o-closed');
    }),
    closeRerankerResources: vi.fn(async () => {
      events.push('reranker-closed');
    }),
    prepareEmbeddingQuit: vi.fn(async () => {
      events.push('embedding-prepare-quit');
    }),
    closeBrowserResearchHosts: vi.fn(async () => {
      events.push('browser-hosts-closed');
    }),
    closeAllDialogueHosts: vi.fn(async () => {
      events.push('dialogue-hosts-closed');
    }),
    disposeAntigravityAcpHostPool: vi.fn(async () => {
      events.push('acp-pool-disposed');
    }),
    closeChatGPTAuth: vi.fn(async () => {
      events.push('chatgpt-auth-closed');
    }),
    disposeOpenRouterIpc: vi.fn(() => {
      events.push('openrouter-ipc-off');
    }),
    cancelOpenRouterSignIn: vi.fn(async () => {
      events.push('openrouter-canceled');
    }),
    stopSyncWatchersAndRuntimes: vi.fn(() => {
      events.push('sync-watchers-stopped');
    }),
    closeVectorIntegration: vi.fn(async (onBeforeClose: () => Promise<void>) => {
      events.push('vector-close-start');
      await onBeforeClose();
      events.push('vector-close-done');
    }),
    stopGlobalMaterialWatcher: vi.fn(() => {
      events.push('global-watcher-stopped');
    }),
    sealGlobalMaterialResources: vi.fn(() => {
      events.push('global-resources-sealed');
    }),
    closeAllGlobalMaterialOwners: vi.fn(async () => {
      events.push('global-owners-closed');
    }),
    finishEmbeddingQuit: vi.fn(async () => {
      events.push('embedding-finish-quit');
    }),
    hasBackupPendingWork: vi.fn(() => false),
    flushBackupsWithBudget: vi.fn(async () => {
      events.push('backup-flushed');
    }),
    wasAgyBridgeUsed: vi.fn(() => false),
    disposeAllSessionTranscriptSinks: vi.fn(() => {
      events.push('transcripts-closed');
    }),
    closeDurableGatewayOnQuit: vi.fn(() => {
      events.push('durable-gateway-closed');
    }),
    closeAllAgentSessionDbs: vi.fn(() => {
      events.push('agent-session-dbs-closed');
    }),
    isRegistryDbOpen: vi.fn(() => false),
    purgeShowcaseGlobalSqliteData: vi.fn(() => {
      events.push('showcase-sqlite-purged');
    }),
    clearEphemeralShowcaseProject: vi.fn(() => {
      events.push('ephemeral-showcase-cleared');
    }),
    closeRegistryDb: vi.fn(() => {
      events.push('registry-db-closed');
    }),
    closeDesktopLogs: vi.fn(async () => {
      events.push('logs-closed');
      return { healthy: true };
    }),
    requestAppQuit: vi.fn(() => {
      events.push('app-quit-reentered');
      const secondEvent = { preventDefault: vi.fn() };
      coordinatorRef.current!.handleWillQuit(secondEvent);
    }),
    exitApp: vi.fn((code: number) => {
      events.push(`app-exit-${code}`);
    }),
  };

  const deps: MainShutdownCoordinatorDeps = {
    logger: {
      info: (obj, msg) => infos.push({ obj, msg }),
      warn: (obj, msg) => warnings.push({ obj, msg }),
      error: (obj, msg) => errors.push({ obj, msg }),
    },
    ...mocks,
    ...overrides,
  };

  const coordinator = createMainShutdownCoordinator(deps);
  coordinatorRef.current = coordinator;
  return { coordinator, mocks, events, errors, warnings, infos };
}

describe('MainShutdownCoordinator (M-P1-09 & M-P3-03 root fix)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('never lazily opens projects.db for showcase cleanup when isRegistryDbOpen() is false, and always calls closeAllAgentSessionDbs()', async () => {
    const { coordinator, mocks, events } = createFixture({
      isRegistryDbOpen: vi.fn(() => false),
    });

    const preventDefault = vi.fn();
    coordinator.handleWillQuit({ preventDefault });
    expect(preventDefault).toHaveBeenCalledOnce();

    await vi.waitFor(() => expect(mocks.exitApp).toHaveBeenCalledExactlyOnceWith(0));

    expect(mocks.purgeShowcaseGlobalSqliteData).not.toHaveBeenCalled();
    expect(mocks.clearEphemeralShowcaseProject).toHaveBeenCalledOnce();
    expect(mocks.closeAllAgentSessionDbs).toHaveBeenCalledOnce();
    expect(mocks.closeRegistryDb).toHaveBeenCalledOnce();

    const ordered = [
      'transcripts-closed',
      'durable-gateway-closed',
      'agent-session-dbs-closed',
      'ephemeral-showcase-cleared',
      'registry-db-closed',
      'logs-closed',
      'app-exit-0',
    ];
    for (let i = 1; i < ordered.length; i += 1) {
      expect(events.indexOf(ordered[i - 1]!)).toBeLessThan(events.indexOf(ordered[i]!));
    }
  });

  it('purges showcase global sqlite tables when isRegistryDbOpen() is true before closing projects.db', async () => {
    const { coordinator, mocks, events } = createFixture({
      isRegistryDbOpen: vi.fn(() => true),
    });

    coordinator.handleWillQuit({ preventDefault: vi.fn() });
    await vi.waitFor(() => expect(mocks.exitApp).toHaveBeenCalledExactlyOnceWith(0));

    expect(mocks.purgeShowcaseGlobalSqliteData).toHaveBeenCalledOnce();
    expect(events.indexOf('agent-session-dbs-closed')).toBeLessThan(
      events.indexOf('showcase-sqlite-purged'),
    );
    expect(events.indexOf('showcase-sqlite-purged')).toBeLessThan(
      events.indexOf('registry-db-closed'),
    );
  });

  it('isolates parser/SDK-NWM failures so local models, browser hosts, dialogue hosts, and ACP pool still close before failing quit', async () => {
    const parserBoom = new Error('mineru-retire-crash');
    const sdkNwmBoom = new Error('sdk-nwm-close-crash');
    const { coordinator, mocks, errors } = createFixture({
      startSdkNwmDrain: vi.fn(async () => {
        throw sdkNwmBoom;
      }),
      retireMineruInstallation: vi.fn(async () => {
        throw parserBoom;
      }),
    });

    coordinator.handleWillQuit({ preventDefault: vi.fn() });
    await vi.waitFor(() => expect(mocks.exitApp).toHaveBeenCalledExactlyOnceWith(1));

    // All downstream local/host cleanups MUST still have been executed despite parser failures!
    expect(mocks.disposeRerankerResourcesIpc).toHaveBeenCalledOnce();
    expect(mocks.disposeLocalLlamaResourcesIpc).toHaveBeenCalledOnce();
    expect(mocks.closeH2oResourceService).toHaveBeenCalledOnce();
    expect(mocks.closeRerankerResources).toHaveBeenCalledOnce();
    expect(mocks.prepareEmbeddingQuit).toHaveBeenCalledOnce();
    expect(mocks.closeBrowserResearchHosts).toHaveBeenCalledOnce();
    expect(mocks.closeAllDialogueHosts).toHaveBeenCalledOnce();
    expect(mocks.disposeAntigravityAcpHostPool).toHaveBeenCalledOnce();
    expect(mocks.closeChatGPTAuth).toHaveBeenCalledOnce();
    expect(mocks.cancelOpenRouterSignIn).toHaveBeenCalledOnce();

    // Native quit failure skips vector close while native unjoined, but MUST still best-effort finalize stores before exitApp(1) (P1R1-#2)
    expect(mocks.closeVectorIntegration).not.toHaveBeenCalled();
    expect(mocks.closeAllAgentSessionDbs).toHaveBeenCalledOnce();
    expect(mocks.closeRegistryDb).toHaveBeenCalledOnce();
    expect(coordinator.getPhase()).toBe('failed');

    // Nested AggregateError leaf messages are preserved in error log
    expect(errors).toContainEqual(
      expect.objectContaining({
        msg: 'native shutdown failed; native receipts retained',
        obj: expect.objectContaining({
          phase: 'drain',
          nativeErrors: [[sdkNwmBoom.message, parserBoom.message]],
        }),
      }),
    );
  });

  it('cancels Phase 1 quitDeadlineTimer on Phase 3 entry so wasAgyBridgeUsed never preempts backupQuitFlush', async () => {
    vi.useFakeTimers();
    const backupGate = deferred();
    const { coordinator, mocks, events } = createFixture({
      graceBudgetMs: 6_000,
      backupFlushBudgetMs: 2_000,
      hasBackupPendingWork: vi.fn(() => true),
      flushBackupsWithBudget: vi.fn(async () => {
        events.push('backup-flush-start');
        await backupGate.promise;
        events.push('backup-flush-done');
      }),
      wasAgyBridgeUsed: vi.fn(() => true),
    });

    coordinator.handleWillQuit({ preventDefault: vi.fn() });
    // Flush microtasks so native + global drain settle and re-enter Phase 3.
    await vi.advanceTimersByTimeAsync(0);
    expect(events).toContain('backup-flush-start');
    expect(mocks.closeRegistryDb).not.toHaveBeenCalled();
    expect(mocks.exitApp).not.toHaveBeenCalled();

    // Advance exactly to the 6000ms grace mark — previously the stale Phase 1 quitDeadlineTimer
    // fired at this exact millisecond and closed SQLite BEFORE backupQuitFlush finished!
    await vi.advanceTimersByTimeAsync(6_000);
    expect(mocks.closeRegistryDb).not.toHaveBeenCalled();
    expect(mocks.exitApp).not.toHaveBeenCalled();

    // Now backupQuitFlush completes inside its bounded window -> stores finalize cleanly AFTER flush!
    backupGate.resolve();
    await vi.advanceTimersByTimeAsync(0);

    expect(mocks.closeAllAgentSessionDbs).toHaveBeenCalledOnce();
    expect(mocks.closeRegistryDb).toHaveBeenCalledOnce();
    expect(mocks.exitApp).toHaveBeenCalledExactlyOnceWith(0);
    expect(events.indexOf('backup-flush-done')).toBeLessThan(events.indexOf('registry-db-closed'));
  });

  it('invokes closeAllDialogueHosts synchronously in handleWillQuit before any await', () => {
    const syncOrder: string[] = [];
    const { coordinator } = createFixture({
      onBeginQuitDrain: vi.fn(() => {
        syncOrder.push('begin-drain');
      }),
      closeAllDialogueHosts: vi.fn(() => {
        syncOrder.push('dialogue-admission-stopped-sync');
        return new Promise<void>(() => {});
      }),
    });

    coordinator.handleWillQuit({ preventDefault: vi.fn() });
    expect(syncOrder).toEqual(['begin-drain', 'dialogue-admission-stopped-sync']);
  });

  it('fails immediately with zero timers and skips global barrier when will-quit event is absent', () => {
    vi.useFakeTimers();
    const { coordinator, mocks } = createFixture();

    coordinator.handleWillQuit(undefined);

    expect(mocks.exitApp).toHaveBeenCalledExactlyOnceWith(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(mocks.closeVectorIntegration).not.toHaveBeenCalled();
    expect(mocks.closeAllAgentSessionDbs).toHaveBeenCalledOnce();
    expect(mocks.closeRegistryDb).toHaveBeenCalledOnce();
    expect(coordinator.getPhase()).toBe('failed');
  });

  it('collectLeafErrorMessages recursively unwraps arbitrary AggregateError nesting', () => {
    const deeplyNested = new AggregateError(
      [
        new AggregateError([new Error('root-a'), new Error('root-b')], 'inner'),
        new Error('root-c'),
      ],
      'outer',
    );
    expect(collectLeafErrorMessages(deeplyNested)).toEqual(['root-a', 'root-b', 'root-c']);
  });

  it('guards Phase 3 against re-entrant will-quit so in-flight backup flush is never aborted or double-started (CR-wave-b-5)', async () => {
    vi.useFakeTimers();
    const backupGate = deferred();
    let pending = true;
    const flushBackupsWithBudget = vi.fn(async () => {
      pending = false; // simulates queue drained onto disk write while still in flight
      events.push('backup-flush-start');
      await backupGate.promise;
      events.push('backup-flush-done');
    });
    const { coordinator, mocks, events } = createFixture({
      graceBudgetMs: 6_000,
      backupFlushBudgetMs: 2_000,
      hasBackupPendingWork: vi.fn(() => pending),
      flushBackupsWithBudget,
      wasAgyBridgeUsed: vi.fn(() => false),
    });

    coordinator.handleWillQuit({ preventDefault: vi.fn() });
    await vi.advanceTimersByTimeAsync(0);
    expect(flushBackupsWithBudget).toHaveBeenCalledTimes(1);
    expect(mocks.closeRegistryDb).not.toHaveBeenCalled();

    // Re-entrant will-quit while backup flush is still running (even though hasBackupPendingWork() is now false)
    const reentrantPrevent = vi.fn();
    coordinator.handleWillQuit({ preventDefault: reentrantPrevent });
    expect(reentrantPrevent).toHaveBeenCalledOnce();
    expect(flushBackupsWithBudget).toHaveBeenCalledTimes(1);
    expect(mocks.closeRegistryDb).not.toHaveBeenCalled();
    expect(mocks.exitApp).not.toHaveBeenCalled();

    // Complete backup flush -> now stores finalize cleanly and exit once
    backupGate.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.closeRegistryDb).toHaveBeenCalledOnce();
    expect(mocks.exitApp).toHaveBeenCalledExactlyOnceWith(0);
    expect(events.indexOf('backup-flush-done')).toBeLessThan(events.indexOf('registry-db-closed'));
  });

  it('bounds backupQuitFlush wait in wasAgyBridgeUsed branch so a hung backup never stalls app exit (CR-wave-b-5)', async () => {
    vi.useFakeTimers();
    const { coordinator, mocks, infos } = createFixture({
      graceBudgetMs: 6_000,
      backupFlushBudgetMs: 2_000,
      hasBackupPendingWork: vi.fn(() => true),
      flushBackupsWithBudget: vi.fn(() => new Promise<void>(() => {})),
      wasAgyBridgeUsed: vi.fn(() => true),
    });

    coordinator.handleWillQuit({ preventDefault: vi.fn() });
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.closeRegistryDb).not.toHaveBeenCalled();

    // Grace window elapses at 6000ms; backup belt allows up to backupFlushBudgetMs + 1000ms (3000ms)
    await vi.advanceTimersByTimeAsync(6_000);
    expect(mocks.closeRegistryDb).not.toHaveBeenCalled();
    expect(mocks.exitApp).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(3_000);
    expect(mocks.closeRegistryDb).toHaveBeenCalledOnce();
    expect(mocks.exitApp).toHaveBeenCalledExactlyOnceWith(0);
    expect(infos.some((entry) => String(entry.obj).includes('agy quit flush belt elapsed'))).toBe(
      true,
    );
  });

  it('reports llamaDrain failure only once in shutdown AggregateError (CR-wave-b-9)', async () => {
    const llamaBoom = new Error('llama-stop-boom');
    const { coordinator, mocks, errors } = createFixture({
      startLlamaDrain: vi.fn(async () => {
        throw llamaBoom;
      }),
    });

    coordinator.handleWillQuit({ preventDefault: vi.fn() });
    await vi.waitFor(() => expect(mocks.exitApp).toHaveBeenCalledExactlyOnceWith(1));

    const nativeFailLog = errors.find(
      (entry) => entry.msg === 'native shutdown failed; native receipts retained',
    );
    expect(nativeFailLog).toBeDefined();
    const logged = (nativeFailLog?.obj as { nativeErrors?: unknown })?.nativeErrors;
    const flattened = JSON.stringify(logged).match(/llama-stop-boom/g) ?? [];
    expect(flattened).toHaveLength(1);
  });

  it('disposes DerivedIndexBus before closing SQLite databases and isolates DerivedIndexBus errors (W2B)', async () => {
    const { coordinator, mocks, events } = createFixture({
      disposeDerivedIndexBus: vi.fn(async () => {
        events.push('derived-index-bus-disposed');
      }),
    });

    coordinator.handleWillQuit({ preventDefault: vi.fn() });
    await vi.waitFor(() => expect(mocks.exitApp).toHaveBeenCalledExactlyOnceWith(0));

    expect(events).toContain('derived-index-bus-disposed');
    expect(events.indexOf('derived-index-bus-disposed')).toBeLessThan(
      events.indexOf('registry-db-closed'),
    );
    expect(mocks.purgeShowcaseGlobalSqliteData).not.toHaveBeenCalled();
  });

  it('runs independent external process buckets in parallel and finalizes stores + force-kills on deadline timeout (P1R1-#2)', async () => {
    vi.useFakeTimers();
    const forceKill = vi.fn();
    const started: string[] = [];
    const h2oClose = vi.fn(async () => {
      started.push('h2o');
    });
    const browserClose = vi.fn(async () => {
      started.push('browser');
    });
    const { coordinator, mocks } = createFixture({
      graceBudgetMs: 6_000,
      subStageBudgetMs: 2_500,
      forceKillRemainingProcesses: forceKill,
      retireMineruInstallation: vi.fn(async () => {
        started.push('mineru');
        await new Promise<void>(() => {}); // hangs forever
      }),
      closeH2oResourceService: h2oClose,
      closeBrowserResearchHosts: browserClose,
    });

    coordinator.handleWillQuit({ preventDefault: vi.fn() });
    await vi.advanceTimersByTimeAsync(0);

    // Parallel buckets: h2o & browser started immediately without waiting on hung mineru!
    expect(started).toEqual(expect.arrayContaining(['mineru', 'h2o', 'browser']));
    expect(h2oClose).toHaveBeenCalledOnce();
    expect(browserClose).toHaveBeenCalledOnce();

    // Advance past sub-stage timeout (2500ms) -> fails native quit, force-kills & finalizes stores before exitApp(1)!
    await vi.advanceTimersByTimeAsync(2_600);
    expect(forceKill).toHaveBeenCalledOnce();
    expect(mocks.disposeAllSessionTranscriptSinks).toHaveBeenCalledOnce();
    expect(mocks.closeDurableGatewayOnQuit).toHaveBeenCalledOnce();
    expect(mocks.closeAllAgentSessionDbs).toHaveBeenCalledOnce();
    expect(mocks.closeRegistryDb).toHaveBeenCalledOnce();
    expect(mocks.exitApp).toHaveBeenCalledExactlyOnceWith(1);
    expect(coordinator.getPhase()).toBe('failed');
  });

  it('flushes pending backups best-effort and still calls finalizeStoresOnce on overall deadline timeout (P1R1-#2)', async () => {
    vi.useFakeTimers();
    const forceKill = vi.fn();
    const { coordinator, mocks, events } = createFixture({
      graceBudgetMs: 1_500,
      subStageBudgetMs: 5_000,
      backupFlushBudgetMs: 2_000,
      hasBackupPendingWork: vi.fn(() => true),
      flushBackupsWithBudget: vi.fn(async () => {
        events.push('fail-backup-flushed');
      }),
      forceKillRemainingProcesses: forceKill,
      closeChatGPTAuth: vi.fn(() => new Promise<void>(() => {})),
    });

    coordinator.handleWillQuit({ preventDefault: vi.fn() });
    await vi.advanceTimersByTimeAsync(1_600);

    expect(forceKill).toHaveBeenCalledOnce();
    expect(events).toContain('fail-backup-flushed');
    expect(mocks.closeRegistryDb).toHaveBeenCalledOnce();
    expect(mocks.exitApp).toHaveBeenCalledExactlyOnceWith(1);
    expect(events.indexOf('fail-backup-flushed')).toBeLessThan(
      events.indexOf('registry-db-closed'),
    );
  });

  it('suppresses late rejection after sub-stage timeout without emitting unhandledRejection (P1R1-R1-#6)', async () => {
    vi.useFakeTimers();
    const lateReject = deferred();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const { coordinator, mocks } = createFixture({
        graceBudgetMs: 6_000,
        subStageBudgetMs: 1_000,
        closeH2oResourceService: vi.fn(() => lateReject.promise),
      });

      coordinator.handleWillQuit({ preventDefault: vi.fn() });
      await vi.advanceTimersByTimeAsync(1_100);
      expect(mocks.exitApp).toHaveBeenCalledExactlyOnceWith(1);

      // Underlying promise rejects AFTER the sub-stage timeout already fired
      lateReject.reject(new Error('late-h2o-shutdown-error'));
      await vi.advanceTimersByTimeAsync(10);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('awaits async forceKillRemainingProcesses within budget before finalizeStoresOnce and exitApp(1) (P1M3-#5)', async () => {
    vi.useFakeTimers();
    const killGate = deferred();
    const { coordinator, mocks, events } = createFixture({
      forceKillBudgetMs: 800,
      startLlamaDrain: vi.fn(async () => {
        throw new Error('llama-fail');
      }),
      forceKillRemainingProcesses: vi.fn(async () => {
        events.push('force-kill-start');
        await killGate.promise;
        events.push('force-kill-done');
      }),
    });

    coordinator.handleWillQuit({ preventDefault: vi.fn() });
    await vi.advanceTimersByTimeAsync(0);

    expect(events).toContain('force-kill-start');
    expect(mocks.closeRegistryDb).not.toHaveBeenCalled();
    expect(mocks.exitApp).not.toHaveBeenCalled();

    killGate.resolve();
    await vi.advanceTimersByTimeAsync(0);

    expect(events.indexOf('force-kill-done')).toBeLessThan(events.indexOf('registry-db-closed'));
    expect(mocks.closeRegistryDb).toHaveBeenCalledOnce();
    expect(mocks.exitApp).toHaveBeenCalledExactlyOnceWith(1);
    expect(coordinator.getPhase()).toBe('failed');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('caps a hung async forceKillRemainingProcesses at forceKillBudgetMs (800ms) and still calls exitApp(1) cleanly (P1M3-#5)', async () => {
    vi.useFakeTimers();
    const hungKill = deferred();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const { coordinator, mocks } = createFixture({
        forceKillBudgetMs: 800,
        startLlamaDrain: vi.fn(async () => {
          throw new Error('llama-fail');
        }),
        forceKillRemainingProcesses: vi.fn(() => hungKill.promise),
      });

      coordinator.handleWillQuit({ preventDefault: vi.fn() });
      await vi.advanceTimersByTimeAsync(799);
      expect(mocks.exitApp).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      expect(mocks.closeRegistryDb).toHaveBeenCalledOnce();
      expect(mocks.exitApp).toHaveBeenCalledExactlyOnceWith(1);
      expect(coordinator.getPhase()).toBe('failed');

      // Late rejection after budget expired must never trigger unhandledRejection
      hungKill.reject(new Error('late-kill-error'));
      await vi.advanceTimersByTimeAsync(10);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

describe('attachWindowCloseGuard (P1R1-#3)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function createMockWindow(opts: { crashed?: boolean } = {}) {
    let destroyed = false;
    let crashed = opts.crashed ?? false;
    const winListeners: Record<string, Array<(...args: any[]) => void>> = {};
    const wcListeners: Record<string, Array<(...args: any[]) => void>> = {};
    const ipcListeners: Record<string, Array<(...args: any[]) => void>> = {};
    const sentChannels: string[] = [];
    const mainFrame = { id: 'main-frame', isDestroyed: () => frameDestroyed };
    let frameDestroyed = false;
    let closeCalls = 0;

    const webContents = {
      mainFrame,
      isDestroyed: () => destroyed,
      isCrashed: () => crashed,
      send: (ch: string) => {
        sentChannels.push(ch);
      },
      on: (ev: string, fn: (...args: any[]) => void) => {
        (wcListeners[ev] ??= []).push(fn);
      },
    };

    const win: CloseGuardWindowLike = {
      webContents,
      isDestroyed: () => destroyed,
      close: () => {
        closeCalls += 1;
        let prevented = false;
        const e = {
          preventDefault: () => {
            prevented = true;
          },
        };
        for (const fn of winListeners['close'] ?? []) fn(e);
        if (!prevented) {
          destroyed = true;
          for (const fn of winListeners['closed'] ?? []) fn();
        }
      },
      on: (ev: string, fn: (...args: any[]) => void) => {
        (winListeners[ev] ??= []).push(fn);
      },
    };

    const ipc: CloseGuardIpcLike = {
      on: (ch, fn) => {
        (ipcListeners[ch] ??= []).push(fn);
      },
      removeListener: (ch, fn) => {
        const list = ipcListeners[ch];
        if (!list) return;
        const idx = list.indexOf(fn);
        if (idx >= 0) list.splice(idx, 1);
      },
    };

    return {
      win,
      ipc,
      webContents,
      sentChannels,
      getCloseCalls: () => closeCalls,
      setCrashed: (v: boolean) => {
        crashed = v;
      },
      setMainFrameDestroyed: (v: boolean) => {
        frameDestroyed = v;
      },
      emitRenderProcessGone: () => {
        for (const fn of wcListeners['render-process-gone'] ?? []) fn();
      },
      emitCloseConfirmed: (...args: [] | [unknown]) => {
        const senderFrame = args.length === 0 ? mainFrame : args[0];
        for (const fn of ipcListeners['app:close-confirmed'] ?? [])
          fn({ sender: webContents, senderFrame });
      },
      emitCloseGuardAck: (...args: [] | [unknown]) => {
        const senderFrame = args.length === 0 ? mainFrame : args[0];
        for (const fn of ipcListeners['app:close-guard-ack'] ?? [])
          fn({ sender: webContents, senderFrame });
      },
      emitCloseCancelled: (...args: [] | [unknown]) => {
        const senderFrame = args.length === 0 ? mainFrame : args[0];
        for (const fn of ipcListeners['app:close-cancelled'] ?? [])
          fn({ sender: webContents, senderFrame });
      },
      hasCloseConfirmedListener: () => (ipcListeners['app:close-confirmed']?.length ?? 0) > 0,
      hasAnyCloseIpcListeners: () =>
        (ipcListeners['app:close-confirmed']?.length ?? 0) +
          (ipcListeners['app:close-guard-ack']?.length ?? 0) +
          (ipcListeners['app:close-cancelled']?.length ?? 0) >
        0,
    };
  }

  it('allows close immediately when webContents.isCrashed() is true', () => {
    const mock = createMockWindow({ crashed: true });
    const onClosed = vi.fn();
    attachWindowCloseGuard(mock.win, mock.ipc, { onClosed });

    mock.win.close();
    expect(mock.sentChannels).toEqual([]);
    expect(mock.win.isDestroyed()).toBe(true);
    expect(onClosed).toHaveBeenCalledOnce();
  });

  it('closes immediately when render-process-gone fires while awaiting confirmation', () => {
    vi.useFakeTimers();
    const mock = createMockWindow();
    const onClosed = vi.fn();
    attachWindowCloseGuard(mock.win, mock.ipc, { onClosed });

    mock.win.close();
    expect(mock.sentChannels).toEqual(['app:before-close']);
    expect(mock.win.isDestroyed()).toBe(false);

    mock.emitRenderProcessGone();
    expect(mock.win.isDestroyed()).toBe(true);
    expect(onClosed).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    expect(mock.hasCloseConfirmedListener()).toBe(false);
  });

  it('auto-closes after 4s timeout if renderer never sends app:close-confirmed and cleans up timer', async () => {
    vi.useFakeTimers();
    const mock = createMockWindow();
    const onTimeout = vi.fn();
    const onClosed = vi.fn();
    attachWindowCloseGuard(mock.win, mock.ipc, { onTimeout, onClosed });

    mock.win.close();
    expect(mock.win.isDestroyed()).toBe(false);
    await vi.advanceTimersByTimeAsync(3_999);
    expect(mock.win.isDestroyed()).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    expect(onTimeout).toHaveBeenCalledOnce();
    expect(mock.win.isDestroyed()).toBe(true);
    expect(onClosed).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    expect(mock.hasCloseConfirmedListener()).toBe(false);
  });

  it('clears timeout timer cleanly when renderer confirms within 4s', () => {
    vi.useFakeTimers();
    const mock = createMockWindow();
    const onTimeout = vi.fn();
    attachWindowCloseGuard(mock.win, mock.ipc, { onTimeout });

    mock.win.close();
    expect(vi.getTimerCount()).toBe(1);
    mock.emitCloseConfirmed();
    expect(mock.win.isDestroyed()).toBe(true);
    expect(onTimeout).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expect(mock.hasAnyCloseIpcListeners()).toBe(false);
  });

  it('clears 4s timeout on main-frame app:close-guard-ack and re-arms on app:close-cancelled (P1R1-R1-BLOCKER#1)', async () => {
    vi.useFakeTimers();
    const mock = createMockWindow();
    const onTimeout = vi.fn();
    attachWindowCloseGuard(mock.win, mock.ipc, { onTimeout });

    mock.win.close();
    expect(mock.sentChannels).toEqual(['app:before-close']);
    expect(vi.getTimerCount()).toBe(1);

    // Subframe spoofed ack is ignored
    mock.emitCloseGuardAck({ id: 'sub-frame' });
    expect(vi.getTimerCount()).toBe(1);

    // Main-frame ack proves renderer is alive -> cancels 4s timeout so save/confirm dialog is never killed!
    mock.emitCloseGuardAck();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(mock.win.isDestroyed()).toBe(false);
    expect(onTimeout).not.toHaveBeenCalled();

    // User cancels close dialog -> awaitingConfirm resets so next close click works again!
    mock.emitCloseCancelled();
    mock.win.close();
    expect(mock.sentChannels).toEqual(['app:before-close', 'app:before-close']);
    expect(vi.getTimerCount()).toBe(1);

    mock.emitCloseConfirmed();
    expect(mock.win.isDestroyed()).toBe(true);
    expect(mock.hasAnyCloseIpcListeners()).toBe(false);
  });

  it('rejects missing, null, or destroyed senderFrame fail-closed across all close-guard channels (P1M3-#7b)', () => {
    vi.useFakeTimers();
    const mock = createMockWindow();
    const onTimeout = vi.fn();
    attachWindowCloseGuard(mock.win, mock.ipc, { onTimeout });

    mock.win.close();
    expect(vi.getTimerCount()).toBe(1);

    // Missing / undefined / null senderFrame MUST be rejected fail-closed
    mock.emitCloseGuardAck(undefined);
    mock.emitCloseGuardAck(null);
    expect(vi.getTimerCount()).toBe(1);

    mock.emitCloseCancelled(undefined);
    mock.emitCloseCancelled(null);
    expect(vi.getTimerCount()).toBe(1);

    mock.emitCloseConfirmed(undefined);
    mock.emitCloseConfirmed(null);
    expect(mock.win.isDestroyed()).toBe(false);
    expect(vi.getTimerCount()).toBe(1);

    // Destroyed mainFrame MUST also be rejected fail-closed
    mock.setMainFrameDestroyed(true);
    mock.emitCloseGuardAck();
    mock.emitCloseCancelled();
    mock.emitCloseConfirmed();
    expect(mock.win.isDestroyed()).toBe(false);
    expect(vi.getTimerCount()).toBe(1);

    // Live mainFrame still succeeds
    mock.setMainFrameDestroyed(false);
    mock.emitCloseConfirmed();
    expect(mock.win.isDestroyed()).toBe(true);
    expect(onTimeout).not.toHaveBeenCalled();
  });
});
