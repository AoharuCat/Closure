/**
 * MainShutdownCoordinator — 桌面端主进程可单测四阶段退出状态机（Wave A2 / B1 · 根治 M-P1-09 & M-P3-03）。
 *
 * 阶段管线：
 * - Phase 1 (Stop Admission & Sync Teardown)：
 *   * 停观测、清冷启扫描定时器、立即 `abort()` 后台向量重建与本地模型启动信号；
 *   * 同步调用 `closeAllDialogueHosts()` 关闭原生对话宿主接纳面，杜绝退出期并发新开宿主；
 *   * 隔离 `try/catch` 停各文件 watcher、销毁 AGY 桥运行时、停 durable 接纳、关 DeepInquiry 库。
 * - Phase 2 (Settled Native & Local Drain → Global Material & Vector Close)：
 *   * `parserAndLocalDrain` 全子步骤严格隔离 `try/catch`，单个子系统（如 MinerU/SDK-NWM）抛错
 *     绝不跳过 `h2oResourceService`、`rerankerResources`、`embeddingSettings.prepareQuit()`、
 *     `browserResearchHost`、`closeAllDialogueHosts`、`disposeAntigravityAcpHostPool` 的真实关停；
 *   * 仅在 `nativeHostQuitBarrier` 全量清零后，才进入 `closeVectorIntegration` + 全局材料所有者关停；
 *   * 任何原生阶段失败或超时即走 `failNativeQuit`：保留 native receipts、不毁坏 durable/SQLite、
 *     递归提取叶子错误消息落日志并同步 `app.exit(1)`。
 * - Phase 3 (Single-Budget Backup Flush & AGY Grace)：
 *   * 进入第二次 `will-quit` 时第一时间取消 Phase 1 的 `quitDeadlineTimer`，由单一定时器统筹
 *     `backupQuitFlush` 与 `wasAgyBridgeUsed()` 宽限窗，彻底消除同毫秒竞态抢杀备份刷盘。
 * - Phase 4 (Idempotent Ordered Store Finalization & Log Flush Exit)：
 *   * 按确定性顺序一次性落停：`disposeAllSessionTranscriptSinks()` → `closeDurableGatewayOnQuit()` →
 *     `@closure/desktop-agent` `closeAllDbs()`（每项目会话库 `wal_checkpoint(TRUNCATE)` + 释句柄）→
 *     仅在 `isRegistryDbOpen() === true` 时清理示范书全局表（严禁退出期懒开 SQLite 跑 `initSchema`）→
 *     清内存态示范书注册 → `closeDb()` → 有界日志刷盘 `closeDesktopLogs()` → `app.exit(0)`。
 */

export type ShutdownPhase =
  | 'idle'
  | 'draining-native'
  | 'draining-global'
  | 'flushing-backup'
  | 'finalizing-stores'
  | 'exiting'
  | 'failed';

export type NativeQuitFailPhase = 'drain' | 'deadline' | 'event-unavailable';

export interface ShutdownWillQuitEvent {
  preventDefault(): void;
}

export interface ShutdownLogger {
  info(objOrMsg: unknown, msg?: string): void;
  warn(objOrMsg: unknown, msg?: string): void;
  error(objOrMsg: unknown, msg?: string): void;
}

export interface MainShutdownCoordinatorDeps {
  readonly graceBudgetMs?: number;
  readonly subStageBudgetMs?: number;
  readonly backupFlushBudgetMs?: number;
  readonly forceKillBudgetMs?: number;
  readonly logFlushCapMs?: number;
  readonly minLogFlushBudgetMs?: number;
  readonly now?: () => number;
  readonly logger: ShutdownLogger;
  readonly writeStderr?: (text: string) => void;
  /** Best-effort force kill of any surviving external child process trees on failed/timed-out quit. */
  readonly forceKillRemainingProcesses?: () => void | Promise<void>;

  // Phase 1: synchronous admission stop & cancellation
  readonly stopObservability: () => void;
  readonly onBeginQuitDrain: () => void;
  readonly sealMineruInstallation: () => void;
  readonly startNativeParseDrain: () => Promise<void>;
  readonly awaitMineruStartup?: () => Promise<void> | undefined;
  readonly startSdkNwmDrain: () => Promise<void> | undefined;
  readonly retireMineruInstallation: (nativeDrain: Promise<void>) => Promise<void>;
  readonly getMineruMaintenanceFailure: () => unknown;
  readonly startLlamaDrain: () => Promise<void>;

  // Phase 2: local resources, hosts, accounts
  readonly disposeRerankerResourcesIpc: () => void;
  readonly disposeLocalLlamaResourcesIpc: () => void;
  readonly closeH2oResourceService: () => Promise<void>;
  readonly closeRerankerResources: () => Promise<void>;
  readonly prepareEmbeddingQuit: () => Promise<void>;
  readonly closeBrowserResearchHosts: () => Promise<void>;
  readonly closeAllDialogueHosts: () => Promise<void>;
  readonly disposeAntigravityAcpHostPool: () => Promise<void>;
  readonly closeChatGPTAuth: () => Promise<void>;
  readonly disposeOpenRouterIpc: () => void;
  readonly cancelOpenRouterSignIn: () => Promise<void>;

  // Phase 1 sync watcher / bridge / runtime cleanups (isolated best-effort)
  readonly stopSyncWatchersAndRuntimes: () => void;

  // Phase 2b: global material & vector teardown (only after native barrier succeeds)
  readonly closeVectorIntegration: (onBeforeClose: () => Promise<void>) => Promise<void>;
  readonly stopGlobalMaterialWatcher: () => void;
  readonly sealGlobalMaterialResources: () => void;
  readonly closeAllGlobalMaterialOwners: () => Promise<void>;
  readonly finishEmbeddingQuit: () => Promise<void>;
  /** Gracefully cancel & await any active DerivedIndexBus work without lazy-opening SQLite. */
  readonly disposeDerivedIndexBus?: () => Promise<void>;
  /** Gracefully shut down the dedicated ClosureComputeWorker BEFORE SQLite closes. */
  readonly disposeComputeWorker?: () => Promise<void>;
  /** Abort & boundedly drain active VisualPipelineService jobs before SQLite closes. */
  readonly disposeVisualPipeline?: () => Promise<void>;

  // Phase 3: backup flush & AGY bridge grace
  readonly hasBackupPendingWork: () => boolean;
  readonly flushBackupsWithBudget: (budgetMs: number) => Promise<void>;
  readonly wasAgyBridgeUsed: () => boolean;

  // Phase 4: ordered store finalization
  readonly disposeAllSessionTranscriptSinks: () => void;
  readonly closeDurableGatewayOnQuit: () => void;
  readonly closeAllAgentSessionDbs: () => void;
  readonly isRegistryDbOpen: () => boolean;
  readonly purgeShowcaseGlobalSqliteData: () => void;
  readonly clearEphemeralShowcaseProject: () => void;
  readonly closeRegistryDb: () => void;

  // Exit & log flush
  readonly closeDesktopLogs: () => Promise<{ healthy: boolean } | undefined>;
  readonly requestAppQuit: () => void;
  readonly exitApp: (code: number) => void;
}

export interface MainShutdownCoordinator {
  readonly isQuitStarted: () => boolean;
  readonly getPhase: () => ShutdownPhase;
  readonly handleWillQuit: (event: ShutdownWillQuitEvent | undefined) => void;
  readonly handleQuitEvent: () => void;
}

const DEFAULT_GRACE_BUDGET_MS = 6_000;
const DEFAULT_BACKUP_FLUSH_BUDGET_MS = 2_000;
export const DEFAULT_FORCE_KILL_BUDGET_MS = 800;
const DEFAULT_LOG_FLUSH_CAP_MS = 1_000;
export const DEFAULT_MIN_LOG_FLUSH_BUDGET_MS = 250;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Recursively flatten nested AggregateErrors to leaf error messages so shutdown logs
 * surface actual root causes instead of intermediate wrapper names.
 */
export function collectLeafErrorMessages(error: unknown): string[] {
  if (error instanceof AggregateError) {
    const leaves: string[] = [];
    for (const child of error.errors) {
      leaves.push(...collectLeafErrorMessages(child));
    }
    return leaves.length > 0 ? leaves : [error.message];
  }
  return [errorMessage(error)];
}

function formatNativeErrorsForLog(err: unknown): Array<string | string[]> | undefined {
  if (!(err instanceof AggregateError)) return undefined;
  return err.errors.map((error) =>
    error instanceof AggregateError ? collectLeafErrorMessages(error) : errorMessage(error),
  );
}

export function createMainShutdownCoordinator(
  deps: MainShutdownCoordinatorDeps,
): MainShutdownCoordinator {
  const graceBudgetMs = deps.graceBudgetMs ?? DEFAULT_GRACE_BUDGET_MS;
  const subStageBudgetMs =
    deps.subStageBudgetMs ?? Math.min(3_000, Math.max(1_000, Math.floor(graceBudgetMs * 0.6)));
  const backupFlushBudgetMs = deps.backupFlushBudgetMs ?? DEFAULT_BACKUP_FLUSH_BUDGET_MS;
  const forceKillBudgetMs = deps.forceKillBudgetMs ?? DEFAULT_FORCE_KILL_BUDGET_MS;
  const logFlushCapMs = deps.logFlushCapMs ?? DEFAULT_LOG_FLUSH_CAP_MS;
  const minLogFlushBudgetMs = Math.max(
    0,
    deps.minLogFlushBudgetMs ?? DEFAULT_MIN_LOG_FLUSH_BUDGET_MS,
  );
  const reservedLogFlushBudgetMs = Math.min(
    logFlushCapMs,
    Math.min(minLogFlushBudgetMs, Math.floor(graceBudgetMs / 2)),
  );
  const now = deps.now ?? (() => Date.now());
  const writeStderr =
    deps.writeStderr ??
    ((text: string) => {
      process.stderr.write(text);
    });

  let phase: ShutdownPhase = 'idle';
  let physicalQuitStarted = false;
  let nativeHostQuitBarrier: Promise<void> | undefined;
  let globalMaterialQuitBarrier: Promise<void> | undefined;
  let globalMaterialQuitJoined = false;
  let nativeQuitFailed = false;
  let nativeQuitFailure: unknown;

  let quitDeadlineMs: number | undefined;
  let activeTimer: ReturnType<typeof setTimeout> | number | undefined;
  const subStageTimers = new Set<ReturnType<typeof setTimeout>>();
  let phase3Started = false;
  let storesFinalized = false;
  let logExitStarted = false;

  const remainingQuitBudget = (): number => Math.max(0, (quitDeadlineMs ?? now()) - now());

  const clearActiveTimer = (): void => {
    if (activeTimer !== undefined) {
      clearTimeout(activeTimer);
      activeTimer = undefined;
    }
    for (const t of subStageTimers) clearTimeout(t);
    subStageTimers.clear();
  };

  const withSubStageTimeout = <T>(label: string, promise: Promise<T>): Promise<T> => {
    void promise.catch(() => {});
    if (subStageBudgetMs <= 0) return promise;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        if (timer !== undefined) subStageTimers.delete(timer);
        reject(new Error(`${label}-timeout`));
      }, subStageBudgetMs);
      subStageTimers.add(timer);
    });
    return Promise.race([promise, timeoutPromise]).finally(() => {
      if (timer !== undefined) {
        clearTimeout(timer);
        subStageTimers.delete(timer);
        timer = undefined;
      }
    });
  };

  const failNativeQuit = (err: unknown, failPhase: NativeQuitFailPhase = 'drain'): void => {
    deps.logger.error(
      { err, phase: failPhase, nativeErrors: formatNativeErrorsForLog(err) },
      'native shutdown failed; native receipts retained',
    );
    if (nativeQuitFailed) return;
    nativeQuitFailed = true;
    nativeQuitFailure = err;
    clearActiveTimer();
    try {
      void deps.disposeDerivedIndexBus?.()?.catch(() => {});
    } catch {
      /* best-effort */
    }
    const startBestEffort = (
      label: string,
      fn?: () => void | Promise<void>,
    ): Promise<void> | undefined => {
      try {
        const res = fn?.();
        return res !== undefined && typeof (res as PromiseLike<void>).then === 'function'
          ? Promise.resolve(res).catch((e) => {
              deps.logger.warn({ err: errorMessage(e) }, `${label} on quit failed`);
            })
          : undefined;
      } catch (e) {
        deps.logger.warn({ err: errorMessage(e) }, `${label} on quit failed`);
        return undefined;
      }
    };
    const computeWorkerDrain = startBestEffort('disposeComputeWorker', deps.disposeComputeWorker);
    const visualPipelineDrain = startBestEffort(
      'disposeVisualPipeline',
      deps.disposeVisualPipeline,
    );
    const forceKillPromise = startBestEffort(
      'forceKillRemainingProcesses',
      deps.forceKillRemainingProcesses,
    );
    const finishFailedQuit = (): void => {
      finalizeStoresOnce();
      phase = 'failed';
      deps.exitApp(1);
    };
    if (failPhase === 'event-unavailable') {
      finishFailedQuit();
      return;
    }
    let hasPendingBackups = false;
    try {
      hasPendingBackups = deps.hasBackupPendingWork();
    } catch {
      hasPendingBackups = false;
    }
    if (!forceKillPromise && !visualPipelineDrain && !computeWorkerDrain && !hasPendingBackups) {
      finishFailedQuit();
      return;
    }
    const boundedStep = (work: Promise<unknown>, budgetMs: number): Promise<void> => {
      void work.catch(() => {});
      if (budgetMs <= 0) return Promise.resolve();
      let timer: ReturnType<typeof setTimeout> | undefined;
      return new Promise<void>((resolveStep) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          if (timer !== undefined) {
            clearTimeout(timer);
            subStageTimers.delete(timer);
            timer = undefined;
          }
          resolveStep();
        };
        timer = setTimeout(done, budgetMs);
        subStageTimers.add(timer);
        void work.then(done, done);
      });
    };
    const pendingTasks: Array<Promise<void>> = [];
    if (computeWorkerDrain) pendingTasks.push(boundedStep(computeWorkerDrain, forceKillBudgetMs));
    if (visualPipelineDrain) pendingTasks.push(boundedStep(visualPipelineDrain, forceKillBudgetMs));
    if (forceKillPromise) pendingTasks.push(boundedStep(forceKillPromise, forceKillBudgetMs));
    if (hasPendingBackups) {
      const capMs = Math.min(1_000, backupFlushBudgetMs);
      try {
        pendingTasks.push(boundedStep(deps.flushBackupsWithBudget(capMs), capMs));
      } catch {
        /* best-effort */
      }
    }
    if (pendingTasks.length === 0) {
      finishFailedQuit();
      return;
    }
    void Promise.all(pendingTasks).then(finishFailedQuit, finishFailedQuit);
  };

  const beginQuitResourceDrain = (useSubTimeouts = true): void => {
    if (physicalQuitStarted) return;
    physicalQuitStarted = true;
    phase = 'draining-native';

    deps.onBeginQuitDrain();

    const llamaDrain = deps.startLlamaDrain();
    void llamaDrain.catch(() => {});

    const sdkNwmDrain = deps.startSdkNwmDrain();
    void sdkNwmDrain?.catch(() => {});

    const parserFailures: unknown[] = [];
    try {
      deps.sealMineruInstallation();
    } catch (error) {
      parserFailures.push(error);
    }

    const nativeParseDrain = deps.startNativeParseDrain();
    void nativeParseDrain.catch(() => {});

    // CRITICAL: Stop dialogue-host admission synchronously BEFORE any await so concurrent
    // callers immediately observe 'pi-dialogue-host-shutdown' after will-quit starts.
    let dialogueDrain: Promise<void>;
    try {
      dialogueDrain = deps.closeAllDialogueHosts();
    } catch (error) {
      dialogueDrain = Promise.reject(error);
    }
    void dialogueDrain.catch(() => {});

    const bound = <T>(label: string, p: Promise<T>): Promise<T> =>
      useSubTimeouts ? withSubStageTimeout(label, p) : p;

    const parserAndLocalDrain = (async () => {
      // Run independent external-process buckets (Stage A parser/SDK-NWM, Stage B local models,
      // Stage C hosts) in parallel with per-task sub-timeouts so one hung subprocess cannot
      // starve the global 6s budget.
      const localFailures: unknown[] = [];
      try {
        deps.disposeRerankerResourcesIpc();
      } catch (error) {
        localFailures.push(error);
      }
      try {
        deps.disposeLocalLlamaResourcesIpc();
      } catch (error) {
        localFailures.push(error);
      }

      const stageAPromise = (async () => {
        const sdkNwmTask = (async () => {
          if (sdkNwmDrain) await bound('sdk-nwm-drain', sdkNwmDrain);
        })();
        const mineruTask = (async () => {
          const mineruErrs: unknown[] = [];
          try {
            const startup = deps.awaitMineruStartup?.();
            if (startup) await bound('mineru-startup', startup);
          } catch (error) {
            mineruErrs.push(error);
          }
          try {
            await bound('mineru-retire', deps.retireMineruInstallation(nativeParseDrain));
          } catch (error) {
            mineruErrs.push(error);
          }
          try {
            const maintenanceFailure = deps.getMineruMaintenanceFailure();
            if (maintenanceFailure !== undefined) mineruErrs.push(maintenanceFailure);
          } catch (error) {
            mineruErrs.push(error);
          }
          return mineruErrs;
        })();
        const [sdkRes, mineruRes] = await Promise.allSettled([sdkNwmTask, mineruTask]);
        if (sdkRes.status === 'rejected') parserFailures.push(sdkRes.reason);
        if (mineruRes.status === 'fulfilled') parserFailures.push(...mineruRes.value);
        else parserFailures.push(mineruRes.reason);
      })();

      const stageBPromise = (async () => {
        const results = await Promise.allSettled([
          bound(
            'h2o-close',
            Promise.resolve().then(() => deps.closeH2oResourceService()),
          ),
          bound(
            'reranker-close',
            Promise.resolve().then(() => deps.closeRerankerResources()),
          ),
          bound('llama-drain', llamaDrain),
          bound(
            'embedding-prepare-quit',
            Promise.resolve().then(() => deps.prepareEmbeddingQuit()),
          ),
        ]);
        for (const r of results) {
          if (r.status === 'rejected') localFailures.push(r.reason);
        }
      })();

      const hostFailures: unknown[] = [];
      const stageCPromise = (async () => {
        const results = await Promise.allSettled([
          bound(
            'browser-research-close',
            Promise.resolve().then(() => deps.closeBrowserResearchHosts()),
          ),
          bound('dialogue-hosts-close', dialogueDrain),
          bound(
            'acp-pool-dispose',
            Promise.resolve().then(() => deps.disposeAntigravityAcpHostPool()),
          ),
        ]);
        for (const r of results) {
          if (r.status === 'rejected') hostFailures.push(r.reason);
        }
      })();

      await Promise.all([stageAPromise, stageBPromise, stageCPromise]);

      const combinedFailures: unknown[] = [];
      if (parserFailures.length > 0) {
        combinedFailures.push(
          new AggregateError(parserFailures, 'mineru-main-retirement-incomplete'),
        );
      }
      if (localFailures.length > 0) {
        combinedFailures.push(
          new AggregateError(localFailures, 'local-model-resource-shutdown-failed'),
        );
      }
      combinedFailures.push(...hostFailures);

      if (combinedFailures.length > 0) {
        throw new AggregateError(combinedFailures, 'native-and-local-model-shutdown-failed');
      }
    })();

    const accountDrain = (async () => {
      await bound(
        'chatgpt-auth-close',
        Promise.resolve().then(() => deps.closeChatGPTAuth()),
      );
    })();

    const openRouterDrain = (async () => {
      const failures: unknown[] = [];
      try {
        deps.disposeOpenRouterIpc();
      } catch (error) {
        failures.push(error);
      }
      try {
        await bound(
          'openrouter-cancel',
          Promise.resolve().then(() => deps.cancelOpenRouterSignIn()),
        );
      } catch (error) {
        failures.push(error);
      }
      if (failures.length > 0) {
        throw new AggregateError(failures, 'openrouter-account-shutdown-failed');
      }
    })();
    void openRouterDrain.catch(() => {});

    // llamaDrain is already awaited and aggregated inside parserAndLocalDrain Stage B;
    // do not list it a second time here or failures duplicate in the shutdown AggregateError.
    nativeHostQuitBarrier = Promise.allSettled([parserAndLocalDrain, accountDrain]).then(
      async (results) => {
        const [openRouterResult] = await Promise.allSettled([openRouterDrain]);
        const errors = [...results, openRouterResult].flatMap((result) =>
          result.status === 'rejected' ? [result.reason] : [],
        );
        if (errors.length > 0) {
          throw new AggregateError(errors, 'native-and-account-shutdown-failed');
        }
      },
    );
    // Always attach an observer so an early failNativeQuit (e.g. missing event) never triggers unhandledRejection.
    void nativeHostQuitBarrier.catch(() => {});

    deps.stopSyncWatchersAndRuntimes();
  };

  const finalizeStoresOnce = (): void => {
    if (storesFinalized) return;
    storesFinalized = true;
    phase = 'finalizing-stores';

    // 1. Transcript sinks
    try {
      deps.disposeAllSessionTranscriptSinks();
    } catch (err) {
      deps.logger.warn(
        { err: errorMessage(err) },
        'disposeAllSessionTranscriptSinks on quit failed',
      );
    }

    // 2. Durable gateway stores
    try {
      deps.closeDurableGatewayOnQuit();
    } catch (err) {
      deps.logger.warn({ err: errorMessage(err) }, 'closeDurableGatewayOnQuit on quit failed');
    }

    // 3. Per-project Agent session SQLite indexes (wal_checkpoint(TRUNCATE) + close handles)
    try {
      deps.closeAllAgentSessionDbs();
    } catch (err) {
      deps.logger.warn({ err: errorMessage(err) }, 'closeAllAgentSessionDbs on quit failed');
    }

    // 4. Showcase sandbox SQLite purge — ONLY when registry DB is already open!
    // Never lazily open projects.db and run initSchema during app shutdown.
    let dbIsOpen = false;
    try {
      dbIsOpen = deps.isRegistryDbOpen();
    } catch (err) {
      deps.logger.warn({ err: errorMessage(err) }, 'isRegistryDbOpen check on quit failed');
    }
    if (dbIsOpen) {
      try {
        deps.purgeShowcaseGlobalSqliteData();
      } catch (err) {
        deps.logger.warn(
          { err: errorMessage(err) },
          'purgeShowcaseGlobalSqliteData on quit failed',
        );
      }
    }

    // 5. Clear in-memory ephemeral showcase registration (no DB I/O)
    try {
      deps.clearEphemeralShowcaseProject();
    } catch (err) {
      deps.logger.warn({ err: errorMessage(err) }, 'clearEphemeralShowcaseProject on quit failed');
    }

    // 6. Close registry SQLite DB (projects.db)
    try {
      deps.closeRegistryDb();
    } catch (err) {
      deps.logger.warn({ err: errorMessage(err) }, 'closeDb on quit failed');
    }
  };

  const exitAfterLogFlush = (code: number): void => {
    if (logExitStarted) return;
    logExitStarted = true;
    phase = 'exiting';
    clearActiveTimer();

    let logDeadline: ReturnType<typeof setTimeout> | number | undefined;
    const logFlushBudgetMs = Math.min(
      logFlushCapMs,
      Math.max(minLogFlushBudgetMs, remainingQuitBudget()),
    );
    const timeout = new Promise<undefined>((resolve) => {
      logDeadline = setTimeout(resolve, logFlushBudgetMs);
    });
    void Promise.race([deps.closeDesktopLogs(), timeout]).then(
      (status) => {
        if (logDeadline !== undefined) clearTimeout(logDeadline);
        if (status && !status.healthy) {
          writeStderr('Closure: local log storage reported a write failure.\n');
        }
        deps.exitApp(code);
      },
      () => {
        if (logDeadline !== undefined) clearTimeout(logDeadline);
        writeStderr('Closure: local log flush unavailable.\n');
        deps.exitApp(code);
      },
    );
  };

  const handleWillQuit = (event: ShutdownWillQuitEvent | undefined): void => {
    deps.stopObservability();

    if (event !== undefined && quitDeadlineMs === undefined) {
      quitDeadlineMs = now() + graceBudgetMs;
      activeTimer = setTimeout(() => {
        activeTimer = undefined;
        if (!globalMaterialQuitJoined) {
          failNativeQuit(
            new Error(
              'overall quit deadline elapsed; native work may remain unknown and retained for recovery',
            ),
            'deadline',
          );
          return;
        }
        // Phase 3 cancels activeTimer on entry, so this branch is only a defensive fallback.
        finalizeStoresOnce();
        deps.logger.info(
          'overall quit deadline elapsed after native drain; abandoning any unfinished backup',
        );
        exitAfterLogFlush(0);
      }, remainingQuitBudget());
    }

    beginQuitResourceDrain(event !== undefined);

    if (!globalMaterialQuitJoined) {
      if (event === undefined) {
        // Without a quit event Electron cannot be prevented from exiting; fail honestly
        // and return immediately without constructing the global material barrier.
        failNativeQuit(new Error('native-quit-event-unavailable'), 'event-unavailable');
        return;
      }

      event.preventDefault();

      if (globalMaterialQuitBarrier === undefined) {
        globalMaterialQuitBarrier = Promise.resolve().then(async () => {
          const errors: unknown[] = [];
          try {
            // Do not enter shared/vector teardown while parser/native ownership is held.
            await nativeHostQuitBarrier;
            if (nativeQuitFailed) throw nativeQuitFailure;
            phase = 'draining-global';
            await deps.closeVectorIntegration(async () => {
              try {
                deps.stopGlobalMaterialWatcher();
              } catch (error) {
                errors.push(error);
              }
              try {
                deps.sealGlobalMaterialResources();
              } catch (error) {
                errors.push(error);
              }
              try {
                await nativeHostQuitBarrier;
              } catch (error) {
                errors.push(error);
                throw new AggregateError(errors, 'native-dialogue-shutdown-failed', {
                  cause: error,
                });
              }
              if (nativeQuitFailed) throw nativeQuitFailure;
              try {
                await deps.closeAllGlobalMaterialOwners();
              } catch (error) {
                errors.push(error);
              }
              if (nativeQuitFailed) throw nativeQuitFailure;
              if (errors.length > 0) {
                throw new AggregateError(errors, 'native-owners-not-closed-before-shared-seal');
              }
            });
            await deps.finishEmbeddingQuit();
            if (deps.disposeDerivedIndexBus) {
              try {
                await deps.disposeDerivedIndexBus();
              } catch (error) {
                deps.logger.warn(
                  { err: errorMessage(error) },
                  'disposeDerivedIndexBus on quit failed',
                );
              }
            }
            if (deps.disposeComputeWorker) {
              try {
                await deps.disposeComputeWorker();
              } catch (error) {
                deps.logger.warn(
                  { err: errorMessage(error) },
                  'disposeComputeWorker on quit failed',
                );
              }
            }
            if (deps.disposeVisualPipeline) {
              try {
                await deps.disposeVisualPipeline();
              } catch (error) {
                deps.logger.warn(
                  { err: errorMessage(error) },
                  'disposeVisualPipeline on quit failed',
                );
              }
            }
          } catch (error) {
            errors.push(error);
          }
          if (errors.length > 0) {
            throw new AggregateError(errors, 'global-material-shutdown-failed');
          }
        });

        void globalMaterialQuitBarrier.then(
          () => {
            if (nativeQuitFailed) return;
            globalMaterialQuitJoined = true;
            deps.requestAppQuit();
          },
          (err) => failNativeQuit(err, 'drain'),
        );
      }
      return;
    }

    // Phase 3: Native & global drains succeeded. Re-entry latch prevents a second will-quit
    // while backup flush or AGY grace is in flight from cancelling activeTimer, double-flushing
    // backups, or closing SQLite stores before backup writes settle.
    if (phase3Started) {
      event?.preventDefault();
      return;
    }
    phase3Started = true;

    // Cancel Phase 1's quitDeadlineTimer so a single coordinator-owned timer manages
    // backup flush and/or AGY grace without same-ms preemption.
    clearActiveTimer();
    phase = 'flushing-backup';

    const quitEvent = event ?? undefined;
    const backupQuitFlush = deps.hasBackupPendingWork()
      ? deps.flushBackupsWithBudget(backupFlushBudgetMs)
      : undefined;
    const backupQuitFlushStartedAt = now();
    const agyUsed = deps.wasAgyBridgeUsed();

    if (agyUsed && quitEvent !== undefined) {
      quitEvent.preventDefault();
      // Wait for the AGY bridge grace window, then await any in-flight backupQuitFlush
      // under a strict bounded belt timer so a hung flush can never prevent app exit.
      activeTimer = setTimeout(
        () => {
          activeTimer = undefined;
          void (async () => {
            if (backupQuitFlush !== undefined) {
              let backupBeltTimer: ReturnType<typeof setTimeout> | number | undefined;
              const backupBeltTimeout = new Promise<'belt-elapsed'>((resolve) => {
                backupBeltTimer = setTimeout(() => {
                  backupBeltTimer = undefined;
                  resolve('belt-elapsed');
                }, backupFlushBudgetMs + 1_000);
              });
              activeTimer = backupBeltTimer;
              const outcome = await Promise.race([
                backupQuitFlush.then(
                  () => 'flushed' as const,
                  () => 'flushed' as const,
                ),
                backupBeltTimeout,
              ]);
              if (backupBeltTimer !== undefined) {
                clearTimeout(backupBeltTimer);
                if (activeTimer === backupBeltTimer) activeTimer = undefined;
                backupBeltTimer = undefined;
              }
              if (outcome === 'belt-elapsed') {
                deps.logger.info(
                  'backup scheduler: agy quit flush belt elapsed — abandoning in-flight backup',
                );
              }
            }
            finalizeStoresOnce();
            deps.logger.info('antigravity-cli quit grace elapsed — forcing app exit');
            exitAfterLogFlush(0);
          })();
        },
        Math.max(0, remainingQuitBudget() - reservedLogFlushBudgetMs),
      );
      return;
    }

    if (backupQuitFlush !== undefined && quitEvent !== undefined) {
      quitEvent.preventDefault();
      const finishQuit = () => {
        clearActiveTimer();
        if (storesFinalized) return;
        finalizeStoresOnce();
        if (now() - backupQuitFlushStartedAt >= backupFlushBudgetMs) {
          deps.logger.info(
            'backup scheduler: quit flush budget elapsed — abandoning in-flight backup',
          );
        } else {
          deps.logger.info('backup scheduler: quit flush done — forcing app exit');
        }
        exitAfterLogFlush(0);
      };
      void backupQuitFlush.then(finishQuit, finishQuit);

      // Single bounded belt timer (intentionally not unref'd after preventDefault).
      activeTimer = setTimeout(
        () => {
          activeTimer = undefined;
          if (storesFinalized) return;
          finalizeStoresOnce();
          deps.logger.info('backup scheduler: quit flush belt elapsed — forcing app exit');
          exitAfterLogFlush(0);
        },
        Math.min(backupFlushBudgetMs + 1_000, Math.max(backupFlushBudgetMs, remainingQuitBudget())),
      );
      return;
    }

    finalizeStoresOnce();
    if (quitEvent !== undefined) {
      quitEvent.preventDefault();
      exitAfterLogFlush(0);
    }
  };

  const handleQuitEvent = (): void => {
    clearActiveTimer();
  };

  return {
    isQuitStarted: () => physicalQuitStarted,
    getPhase: () => phase,
    handleWillQuit,
    handleQuitEvent,
  };
}

export interface CloseGuardWebContentsLike {
  readonly mainFrame?: unknown;
  isDestroyed(): boolean;
  isCrashed?: () => boolean;
  send(channel: string, ...args: unknown[]): void;
  on(event: 'render-process-gone', listener: (...args: unknown[]) => void): void;
}

export interface CloseGuardWindowLike {
  readonly webContents: CloseGuardWebContentsLike;
  isDestroyed(): boolean;
  close(): void;
  on(event: 'close', listener: (e: { preventDefault(): void }) => void): void;
  on(event: 'closed', listener: () => void): void;
}

export type CloseGuardIpcChannel =
  | 'app:close-confirmed'
  | 'app:close-guard-ack'
  | 'app:close-cancelled';

export interface CloseGuardIpcLike {
  on(
    channel: CloseGuardIpcChannel,
    listener: (event: { sender: unknown; senderFrame?: unknown }) => void,
  ): void;
  removeListener(
    channel: CloseGuardIpcChannel,
    listener: (event: { sender: unknown; senderFrame?: unknown }) => void,
  ): void;
}

export const DEFAULT_WINDOW_CLOSE_CONFIRM_TIMEOUT_MS = 4_000;

/**
 * Guard main-window close with unsaved-work renderer confirmation while separating
 * crashed/unresponsive renderers from live confirmation / user-cancelled close flows.
 */
export function attachWindowCloseGuard(
  win: CloseGuardWindowLike,
  ipc: CloseGuardIpcLike,
  options?: {
    timeoutMs?: number;
    onClosed?: () => void;
    onTimeout?: () => void;
    onCloseCancelled?: () => void;
  },
): void {
  const timeoutMs = options?.timeoutMs ?? DEFAULT_WINDOW_CLOSE_CONFIRM_TIMEOUT_MS;
  let forceClose = false;
  let awaitingConfirm = false;
  let confirmTimer: ReturnType<typeof setTimeout> | null = null;

  const clearConfirmTimer = () => {
    if (confirmTimer !== null) {
      clearTimeout(confirmTimer);
      confirmTimer = null;
    }
  };
  const triggerForceClose = () => {
    clearConfirmTimer();
    awaitingConfirm = false;
    forceClose = true;
    if (!win.isDestroyed()) win.close();
  };
  const isMainFrameEvent = (event: { sender: unknown; senderFrame?: unknown }): boolean => {
    const wc = win.webContents;
    const frame = event.senderFrame as { isDestroyed?: () => boolean } | null | undefined;
    return (
      event.sender === wc &&
      !wc.isDestroyed() &&
      Boolean(frame) &&
      frame === wc.mainFrame &&
      !(typeof frame?.isDestroyed === 'function' && frame.isDestroyed())
    );
  };

  win.webContents.on('render-process-gone', () => {
    forceClose = true;
    if (awaitingConfirm) triggerForceClose();
  });

  win.on('close', (e) => {
    const wc = win.webContents;
    if (forceClose || wc.isDestroyed() || (typeof wc.isCrashed === 'function' && wc.isCrashed())) {
      clearConfirmTimer();
      awaitingConfirm = false;
      return;
    }
    e.preventDefault();
    if (awaitingConfirm) return;
    awaitingConfirm = true;
    confirmTimer = setTimeout(() => {
      confirmTimer = null;
      options?.onTimeout?.();
      triggerForceClose();
    }, timeoutMs);
    try {
      wc.send('app:before-close');
    } catch {
      triggerForceClose();
    }
  });

  const onCloseGuardAck = (event: { sender: unknown; senderFrame?: unknown }) => {
    if (isMainFrameEvent(event)) clearConfirmTimer();
  };
  const onCloseCancelled = (event: { sender: unknown; senderFrame?: unknown }) => {
    if (!isMainFrameEvent(event)) return;
    clearConfirmTimer();
    awaitingConfirm = false;
    options?.onCloseCancelled?.();
  };
  const onCloseConfirmed = (event: { sender: unknown; senderFrame?: unknown }) => {
    if (isMainFrameEvent(event)) triggerForceClose();
  };

  ipc.on('app:close-guard-ack', onCloseGuardAck);
  ipc.on('app:close-cancelled', onCloseCancelled);
  ipc.on('app:close-confirmed', onCloseConfirmed);
  win.on('closed', () => {
    clearConfirmTimer();
    awaitingConfirm = false;
    ipc.removeListener('app:close-guard-ack', onCloseGuardAck);
    ipc.removeListener('app:close-cancelled', onCloseCancelled);
    ipc.removeListener('app:close-confirmed', onCloseConfirmed);
    options?.onClosed?.();
  });
}
