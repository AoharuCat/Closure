import path from 'node:path';
import {
  awaitFlightWithAbort,
  isRunnableJsWorkerPath,
  resolveDefaultWorkerEntryPath,
  shutdownWorkerBackendGracefully,
  spawnUtilityProcessBackend,
  spawnWorkerThreadBackend,
  tryResolveElectronUtilityProcessFork,
  type ActiveWorkerBackend,
  type ComputeWorkerTransportMode,
  type UtilityProcessChildLike,
  type UtilityProcessForkFn,
} from './computeWorkerBootstrap';
import {
  DEFAULT_COMPUTE_WORKER_IDLE_UNLOAD_MS,
  createIdleUnloadController,
  resolveIdleUnloadMs,
  type IdleUnloadController,
} from '../runtime/memorySlimming';
import {
  executeComputeTask,
  type ComputeTaskInputMap,
  type ComputeTaskKind,
  type ComputeTaskResultMap,
  type ComputeWorkerResponseMessage,
  type DocChunkStatsInput,
  type DocChunkStatsResult,
  type FsBfsSearchInput,
  type FsBfsSearchResult,
  type StaticProseLintInput,
  type StaticProseLintResult,
} from './computeWorkerProtocol';

export {
  resolveDefaultWorkerEntryPath,
  type ComputeWorkerTransportMode,
  type UtilityProcessChildLike,
  type UtilityProcessForkFn,
};

export interface ClosureComputeWorkerClientOptions {
  readonly transport?: 'auto' | ComputeWorkerTransportMode;
  readonly workerEntryPath?: string;
  readonly utilityProcessFork?: UtilityProcessForkFn;
  readonly defaultTimeoutMs?: number;
  readonly maxRestarts?: number;
  readonly shutdownGraceMs?: number;
  readonly idleUnloadMs?: number;
  readonly now?: () => number;
}

export interface ComputeCallOptions {
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface ComputeWorkerClientStats {
  readonly mode: ComputeWorkerTransportMode | 'idle' | 'disposed';
  readonly restartCount: number;
  readonly activeTasks: number;
  readonly totalCompleted: number;
  readonly totalFailed: number;
  readonly totalCancelled: number;
  readonly disposed: boolean;
}

interface PendingRpc {
  readonly id: string;
  readonly resolve: (value: unknown) => void;
  readonly reject: (reason: Error) => void;
  readonly timer: ReturnType<typeof setTimeout> | null;
  readonly cleanupAbort: () => void;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_RESTARTS = 3;
const DEFAULT_SHUTDOWN_GRACE_MS = 1_500;

/**
 * Main-process RPC client for the dedicated `ClosureComputeWorker` (utilityProcess / worker_threads / in-process).
 */
export class ClosureComputeWorkerClient {
  private readonly transportPreference: 'auto' | ComputeWorkerTransportMode;
  private readonly workerEntryPath?: string;
  private readonly injectedUtilityFork?: UtilityProcessForkFn;
  private readonly defaultTimeoutMs: number;
  private readonly maxRestarts: number;
  private readonly shutdownGraceMs: number;

  private backend: ActiveWorkerBackend | null = null;
  private activeMode: ComputeWorkerTransportMode | 'idle' | 'disposed' = 'idle';
  private pending = new Map<string, PendingRpc>();
  private inProcessControllers = new Map<string, AbortController>();
  private nextSeq = 1;
  private restartCount = 0;
  private totalCompleted = 0;
  private totalFailed = 0;
  private totalCancelled = 0;
  private disposed = false;
  private readonly retiringBackends = new WeakSet<ActiveWorkerBackend>();
  private readonly shutdownAckResolvers = new WeakMap<ActiveWorkerBackend, () => void>();
  private idleUnloadPromise: Promise<void> | null = null;
  private disposePromise: Promise<void> | null = null;
  private readonly idleController: IdleUnloadController;

  constructor(options: ClosureComputeWorkerClientOptions = {}) {
    this.transportPreference = options.transport ?? 'auto';
    this.workerEntryPath = options.workerEntryPath ?? resolveDefaultWorkerEntryPath();
    this.injectedUtilityFork = options.utilityProcessFork;
    this.defaultTimeoutMs = Math.max(
      50,
      Math.floor(options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS),
    );
    this.maxRestarts = Math.max(0, Math.floor(options.maxRestarts ?? DEFAULT_MAX_RESTARTS));
    this.shutdownGraceMs = Math.max(
      50,
      Math.floor(options.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS),
    );
    this.idleController = createIdleUnloadController({
      label: 'closure-compute-worker',
      idleMs: resolveIdleUnloadMs(
        options.idleUnloadMs,
        'CLOSURE_COMPUTE_WORKER_IDLE_UNLOAD_MS',
        DEFAULT_COMPUTE_WORKER_IDLE_UNLOAD_MS,
      ),
      now: options.now,
      isLoaded: () => this.backend !== null,
      canUnload: () =>
        !this.disposed &&
        this.idleUnloadPromise === null &&
        this.pending.size === 0 &&
        this.inProcessControllers.size === 0,
      onUnload: () => this.unloadIdleBackend(),
    });
  }

  getStats(): ComputeWorkerClientStats {
    return {
      mode: this.disposed ? 'disposed' : this.activeMode,
      restartCount: this.restartCount,
      activeTasks: this.pending.size + this.inProcessControllers.size,
      totalCompleted: this.totalCompleted,
      totalFailed: this.totalFailed,
      totalCancelled: this.totalCancelled,
      disposed: this.disposed,
    };
  }

  isDisposed(): boolean {
    return this.disposed;
  }

  fsBfsSearch(input: FsBfsSearchInput, options?: ComputeCallOptions): Promise<FsBfsSearchResult> {
    return this.runTask('fs-bfs-search', input, options);
  }

  docChunkStats(
    input: DocChunkStatsInput,
    options?: ComputeCallOptions,
  ): Promise<DocChunkStatsResult> {
    return this.runTask('doc-chunk-stats', input, options);
  }

  staticProseLint(
    input: StaticProseLintInput,
    options?: ComputeCallOptions,
  ): Promise<StaticProseLintResult> {
    return this.runTask('static-prose-lint', input, options);
  }

  private async waitForIdleUnload(signal?: AbortSignal): Promise<void> {
    while (this.idleUnloadPromise) {
      await awaitFlightWithAbort(this.idleUnloadPromise, signal);
    }
  }

  async ping(timeoutMs = 2_000): Promise<number> {
    if (this.disposed) throw new Error('compute-worker/disposed');
    const releaseIdle = this.idleController.beginActive();
    let backend: ActiveWorkerBackend | null;
    try {
      await this.waitForIdleUnload();
      if (this.disposed) throw new Error('compute-worker/disposed');
      backend = this.ensureBackend();
    } catch (error) {
      releaseIdle();
      throw error;
    }
    if (!backend) {
      releaseIdle();
      return Date.now();
    }
    const id = `ping-${this.nextSeq++}`;
    return new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        releaseIdle();
        reject(new Error('compute-worker/ping-timeout'));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, {
        id,
        resolve: (ts) => {
          releaseIdle();
          resolve(ts as number);
        },
        reject: (err) => {
          releaseIdle();
          reject(err);
        },
        timer,
        cleanupAbort: () => {},
      });
      backend.postMessage({ type: 'ping', id });
    });
  }

  async runTask<K extends ComputeTaskKind>(
    kind: K,
    payload: ComputeTaskInputMap[K],
    options: ComputeCallOptions = {},
  ): Promise<ComputeTaskResultMap[K]> {
    if (this.disposed) throw new Error('compute-worker/disposed');
    if (options.signal?.aborted) {
      this.totalCancelled += 1;
      throw new Error('compute-worker/aborted');
    }

    const timeoutMs = Math.max(10, Math.floor(options.timeoutMs ?? this.defaultTimeoutMs));
    const releaseIdle = this.idleController.beginActive();
    let backend: ActiveWorkerBackend | null;
    try {
      await this.waitForIdleUnload(options.signal);
      if (this.disposed) throw new Error('compute-worker/disposed');
      backend = this.ensureBackend();
    } catch (error) {
      releaseIdle();
      if (options.signal?.aborted) this.totalCancelled += 1;
      throw error;
    }
    if (!backend) {
      try {
        return await this.runTaskInProcess(kind, payload, timeoutMs, options.signal);
      } finally {
        releaseIdle();
      }
    }

    const id = `task-${this.nextSeq++}`;
    return new Promise<ComputeTaskResultMap[K]>((resolve, reject) => {
      let settled = false;
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        const entry = this.pending.get(id);
        if (entry) {
          if (entry.timer) clearTimeout(entry.timer);
          entry.cleanupAbort();
          this.pending.delete(id);
        }
        releaseIdle();
        fn();
      };

      const onAbort = () => {
        this.totalCancelled += 1;
        try {
          this.backend?.postMessage({ type: 'cancel', id });
        } catch {
          /* noop */
        }
        finish(() => reject(new Error('compute-worker/aborted')));
      };

      if (options.signal) {
        options.signal.addEventListener('abort', onAbort, { once: true });
      }

      const timer = setTimeout(() => {
        this.totalFailed += 1;
        try {
          this.backend?.postMessage({ type: 'cancel', id });
        } catch {
          /* noop */
        }
        finish(() => reject(new Error(`compute-worker/timeout:${kind}:${timeoutMs}ms`)));
      }, timeoutMs);
      timer.unref?.();

      this.pending.set(id, {
        id,
        resolve: (value) =>
          finish(() => {
            this.totalCompleted += 1;
            resolve(value as ComputeTaskResultMap[K]);
          }),
        reject: (error) =>
          finish(() => {
            this.totalFailed += 1;
            reject(error);
          }),
        timer,
        cleanupAbort: () => {
          options.signal?.removeEventListener('abort', onAbort);
        },
      });

      try {
        backend.postMessage({ type: 'task', id, kind, payload });
      } catch (err) {
        finish(() => {
          this.totalFailed += 1;
          reject(err instanceof Error ? err : new Error(String(err)));
        });
      }
    });
  }

  private shutdownBackendGracefully(backend: ActiveWorkerBackend, graceMs: number): Promise<void> {
    return shutdownWorkerBackendGracefully(
      backend,
      graceMs,
      this.retiringBackends,
      this.shutdownAckResolvers,
    );
  }

  private async unloadIdleBackend(): Promise<void> {
    if (
      this.disposed ||
      this.idleUnloadPromise !== null ||
      !this.backend ||
      this.pending.size > 0 ||
      this.idleController.getStats().activeCount > 0
    ) {
      return;
    }
    const backend = this.backend;
    this.retiringBackends.add(backend);
    this.backend = null;
    this.activeMode = 'idle';
    const flight = this.shutdownBackendGracefully(backend, this.shutdownGraceMs).finally(() => {
      if (this.idleUnloadPromise === flight) this.idleUnloadPromise = null;
    });
    this.idleUnloadPromise = flight;
    await flight;
  }

  async dispose(graceMs = this.shutdownGraceMs): Promise<void> {
    if (this.disposePromise) return this.disposePromise;
    this.disposed = true;
    this.idleController.dispose();
    for (const controller of this.inProcessControllers.values()) {
      controller.abort(new Error('compute-worker/disposed'));
    }
    this.inProcessControllers.clear();
    this.rejectAllPending(new Error('compute-worker/disposed'));
    const backend = this.backend;
    this.backend = null;
    this.activeMode = 'disposed';
    const pendingIdle = this.idleUnloadPromise;
    this.disposePromise = Promise.all([
      pendingIdle ?? Promise.resolve(),
      backend ? this.shutdownBackendGracefully(backend, graceMs) : Promise.resolve(),
    ]).then(() => undefined);
    await this.disposePromise;
  }

  private ensureBackend(): ActiveWorkerBackend | null {
    if (this.backend) return this.backend;

    if (this.transportPreference === 'in-process') {
      this.activeMode = 'in-process';
      return null;
    }

    if (this.restartCount > this.maxRestarts) {
      throw new Error(`compute-worker/restart-limit-exceeded:${this.maxRestarts}`);
    }

    // 1. Electron utilityProcess.fork()
    const utilityFork = this.injectedUtilityFork ?? tryResolveElectronUtilityProcessFork();
    if (
      utilityFork &&
      (this.transportPreference === 'auto' || this.transportPreference === 'utility-process') &&
      (this.injectedUtilityFork !== undefined || isRunnableJsWorkerPath(this.workerEntryPath))
    ) {
      const entry = this.workerEntryPath ?? path.resolve(__dirname, 'closureComputeWorker.cjs');
      this.backend = spawnUtilityProcessBackend(
        utilityFork,
        entry,
        (b, msg) => this.handleWorkerMessage(b, msg),
        (b, code) => this.handleWorkerExit(b, code),
      );
      this.activeMode = 'utility-process';
      return this.backend;
    }

    if (this.transportPreference === 'utility-process') {
      throw new Error('compute-worker/utility-process-unavailable');
    }

    // 2. Node worker_threads (when a runnable JS/MJS/CJS worker script exists)
    if (
      (this.transportPreference === 'auto' || this.transportPreference === 'worker-thread') &&
      isRunnableJsWorkerPath(this.workerEntryPath)
    ) {
      this.backend = spawnWorkerThreadBackend(
        this.workerEntryPath,
        (b, msg) => this.handleWorkerMessage(b, msg),
        (b, code) => this.handleWorkerExit(b, code),
      );
      this.activeMode = 'worker-thread';
      return this.backend;
    }

    if (this.transportPreference === 'worker-thread') {
      throw new Error('compute-worker/worker-thread-entry-missing');
    }

    // 3. Seamless in-process async fallback (Vitest/TypeScript tests)
    this.activeMode = 'in-process';
    return null;
  }

  private handleWorkerMessage(
    sourceBackend: ActiveWorkerBackend,
    msg: ComputeWorkerResponseMessage,
  ): void {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'shutdown-ack') {
      this.shutdownAckResolvers.get(sourceBackend)?.();
      return;
    }
    if (this.backend !== sourceBackend) return;
    if (msg.type === 'pong') {
      const entry = this.pending.get(msg.id);
      if (entry) {
        if (entry.timer) clearTimeout(entry.timer);
        this.pending.delete(msg.id);
        entry.resolve(msg.ts);
      }
      return;
    }
    if (msg.type === 'result') {
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      if (msg.ok) {
        entry.resolve(msg.result);
      } else {
        entry.reject(new Error(msg.error || 'compute-worker/task-failed'));
      }
    }
  }

  private handleWorkerExit(exitedBackend: ActiveWorkerBackend, code: number): void {
    this.shutdownAckResolvers.get(exitedBackend)?.();
    const isCurrent = this.backend === exitedBackend;
    if (isCurrent) {
      this.backend = null;
    }
    if (this.retiringBackends.has(exitedBackend) || this.disposed || !isCurrent) {
      return;
    }
    this.restartCount += 1;
    this.activeMode = 'idle';
    this.rejectAllPending(new Error(`compute-worker/crashed:exit-code-${code}`));
  }

  private rejectAllPending(error: Error): void {
    const entries = [...this.pending.values()];
    this.pending.clear();
    for (const entry of entries) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.cleanupAbort();
      entry.reject(error);
    }
  }

  private async runTaskInProcess<K extends ComputeTaskKind>(
    kind: K,
    payload: ComputeTaskInputMap[K],
    timeoutMs: number,
    callerSignal?: AbortSignal,
  ): Promise<ComputeTaskResultMap[K]> {
    this.activeMode = 'in-process';
    const id = `inproc-${this.nextSeq++}`;
    const controller = new AbortController();
    this.inProcessControllers.set(id, controller);

    const onCallerAbort = () => controller.abort(new Error('compute-worker/aborted'));
    callerSignal?.addEventListener('abort', onCallerAbort, { once: true });

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error(`compute-worker/timeout:${kind}:${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();

    try {
      const result = await executeComputeTask(kind, payload, controller.signal);
      this.totalCompleted += 1;
      return result;
    } catch (error) {
      if (callerSignal?.aborted) {
        this.totalCancelled += 1;
        throw new Error('compute-worker/aborted');
      }
      this.totalFailed += 1;
      if (timedOut) {
        throw new Error(`compute-worker/timeout:${kind}:${timeoutMs}ms`);
      }
      throw error;
    } finally {
      clearTimeout(timer);
      callerSignal?.removeEventListener('abort', onCallerAbort);
      this.inProcessControllers.delete(id);
    }
  }
}

let sharedComputeWorker: ClosureComputeWorkerClient | undefined;

export function getClosureComputeWorker(): ClosureComputeWorkerClient {
  if (!sharedComputeWorker || sharedComputeWorker.isDisposed()) {
    sharedComputeWorker = new ClosureComputeWorkerClient();
  }
  return sharedComputeWorker;
}

export function hasActiveClosureComputeWorker(): boolean {
  return Boolean(sharedComputeWorker && !sharedComputeWorker.isDisposed());
}

/** Gracefully dispose the process-wide `ClosureComputeWorker` singleton without lazy-spawning. */
export async function disposeClosureComputeWorker(graceMs?: number): Promise<void> {
  if (!sharedComputeWorker) return;
  const worker = sharedComputeWorker;
  sharedComputeWorker = undefined;
  await worker.dispose(graceMs);
}

export const disposeSharedClosureComputeWorker = disposeClosureComputeWorker;
