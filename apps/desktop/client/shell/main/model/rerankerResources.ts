import { randomUUID } from 'node:crypto';
import { getLogger } from '@closure/shell-core/logger';
import { ArtifactStore, RERANK_ARTIFACT_ID } from '@closure/pi-runtime-host/model/localEmbedding/artifactStore';
import { embeddingRuntimeCatalog } from '@closure/pi-runtime-host/model/localEmbedding/owner/admission';
import { GTE_MODEL, GTE_REVISION } from '@closure/pi-runtime-host/model/localReranker/catalog';
import { LocalRerankerProvider } from '@closure/pi-runtime-host/model/localReranker/provider';
import {
  createStandbyRerankerFacade,
  extractRerankerErrorCode as errorCode,
  hasRerankerFilesOnDiskSync,
  type CallableRerankerFacadeEntry,
  type RerankerAutoEnablePort,
  type RerankerResourcesOptions,
} from './localReranker/rerankerFacadeHelper';
import { waitForRerank } from '@closure/shell-core/model/localReranker/types';
import type { EmbeddingSettings } from './embeddingSettings';
import type {
  RerankerResourceSnapshot as Snapshot,
  RerankerResourceCommand as Command,
  RerankerResourceResult as Result,
} from '@closure/shared-contracts';
import type { RerankerResourcesIpcService } from '../ipc/rerankerResourcesIpc';

export type { RerankerAutoEnablePort, RerankerResourcesOptions };
/** Main owns GTE data and exactly one provider; assignment/resolution remains Task11-owned. */
export class RerankerResources implements RerankerResourcesIpcService {
  private readonly artifacts: ArtifactStore;
  private readonly resources: EmbeddingSettings['sharedLocalResources'];
  private readonly listeners = new Set<(snapshot: Snapshot) => void>();
  private readonly physical = new Set<Promise<unknown>>();
  private files: Snapshot['files'] = 'unknown';
  private runtimeAvailable: boolean | null = null;
  private runtimeReason?: string;
  private phase: 'idle' | 'loading' | 'unloading' = 'idle';
  private failure?: string;
  private lastAction?: 'inspect' | 'download' | 'load' | 'unload';
  private provider?: LocalRerankerProvider;
  private binding?: Awaited<ReturnType<EmbeddingSettings['acquireLocalRerankBackend']>>;
  private loaded = false;
  private sequence = 0;
  private active?: {
    id: string;
    action: 'inspect' | 'download' | 'load' | 'unload';
    controller: AbortController;
    done: Promise<void>;
    error?: string;
    superseded?: boolean;
    finish(): void;
  };
  private releasing?: Promise<void>;
  private releaseFailed = false;
  private manuallyUnloaded = false;
  private closing = false;
  private closed?: Promise<void>;
  private activeCalls = 0;
  private coldStarting?: Promise<LocalRerankerProvider>;
  private callableFacade?: CallableRerankerFacadeEntry;
  private coldFacadeEpoch = 0;
  private readonly unsubscribe: () => void;

  constructor(private readonly options: RerankerResourcesOptions) {
    this.resources = options.core.sharedLocalResources;
    this.artifacts = new ArtifactStore({
      family: 'reranker',
      packageRoot: options.packageRoot,
      writableRoot: options.writableRoot,
      ...(options.request ? { request: options.request } : {}),
    });
    const target = embeddingRuntimeCatalog();
    if (!target || !target.files.length || target.missingArtifacts.length) {
      this.runtimeAvailable = false;
      this.runtimeReason = `Unqualified CPU runtime ${process.platform}/${process.arch}`;
    }
    this.unsubscribe = this.artifacts.subscribe((snapshot) => {
      if (snapshot.phase === 'missing') this.files = 'missing';
      if (
        snapshot.phase === 'downloaded' ||
        snapshot.phase === 'verification-required' ||
        (snapshot.verifiedFiles ?? 0) > 0 ||
        (snapshot.receivedBytes ?? 0) > 0
      )
        this.files = 'retained';
      this.publish();
    });
  }
  get currentProvider(): LocalRerankerProvider | undefined {
    return !this.closing && !this.failure && this.loaded && this.binding?.isCurrent()
      ? this.provider
      : undefined;
  }
  isIdleUnloadBlocked(): boolean {
    return Boolean(
      this.closing ||
        this.active ||
        this.coldStarting ||
        this.releasing ||
        this.phase !== 'idle' ||
        this.activeCalls > 0,
    );
  }
  async unloadForIdle(): Promise<void> {
    if (this.isIdleUnloadBlocked() || !this.loaded || !this.provider) return;
    this.phase = 'unloading';
    this.publish();
    try {
      await this.releaseProvider();
    } finally {
      if (this.phase === 'unloading') {
        this.phase = 'idle';
        this.publish();
      }
    }
  }
  isDownloadActive(): boolean {
    return (
      this.active?.action === 'download' ||
      (typeof this.artifacts.isOperationActive === 'function' && this.artifacts.isOperationActive())
    );
  }
  async sweepStaleArtifactDebris(options?: {
    readonly createdBeforeMs?: number;
    readonly minAgeMs?: number;
    readonly now?: () => number;
  }): Promise<{ readonly removed: string[]; readonly skipped: string[] }> {
    if (
      this.closing ||
      this.isDownloadActive() ||
      typeof this.artifacts.sweepStaleStagingDirectories !== 'function'
    ) {
      return { removed: [], skipped: [] };
    }
    return this.artifacts.sweepStaleStagingDirectories(options);
  }
  private invalidateCallableFacade(): void {
    if (this.callableFacade) {
      this.callableFacade.invalidated = true;
      this.callableFacade = undefined;
    }
  }
  private isRetiredSharedBinding(): boolean {
    return Boolean(this.binding && !this.binding.isCurrent());
  }
  private hasFilesOnDiskSync(): boolean {
    return hasRerankerFilesOnDiskSync(this.options.packageRoot, this.options.writableRoot);
  }
  /** Transparently cold-starts local GTE reranker on demand (single-flight). */
  async ensureLoadedForCall(signal?: AbortSignal): Promise<LocalRerankerProvider> {
    signal?.throwIfAborted();
    if (this.closing) {
      throw Object.assign(new Error('Reranker resources closed'), {
        code: 'reranker-resources-closed',
      });
    }
    if (!this.releasing && this.loaded && this.provider && this.binding?.isCurrent()) {
      return this.provider;
    }
    if (this.active?.action === 'download') {
      throw Object.assign(new Error('GTE reranker download in progress'), {
        code: 'reranker-resource-busy',
      });
    }
    if (this.releaseFailed) {
      throw Object.assign(new Error('Previous reranker release failed'), {
        code: 'disposal-failed',
      });
    }
    if (this.runtimeAvailable === false && !this.isRetiredSharedBinding()) {
      throw Object.assign(new Error(this.runtimeReason ?? 'Local reranker runtime unavailable'), {
        code: 'unavailable',
      });
    }

    let flight = this.coldStarting;
    if (!flight) {
      flight = (async (): Promise<LocalRerankerProvider> => {
        while ((this.active || this.releasing) && !this.closing) {
          if (this.releasing) {
            await this.releasing;
            continue;
          }
          const current = this.active!;
          if (current.action === 'download') {
            throw Object.assign(new Error('GTE reranker download in progress'), {
              code: 'reranker-resource-busy',
            });
          }
          await current.done;
        }
        if (this.closing) {
          throw Object.assign(new Error('Reranker resources closed'), {
            code: 'reranker-resources-closed',
          });
        }
        if (this.loaded && this.provider && this.binding?.isCurrent()) {
          return this.provider;
        }
        const result = await this.command({ action: 'load' });
        if (!result.ok || !this.loaded || !this.provider || !this.binding?.isCurrent()) {
          const failureCode = !result.ok ? result.error : 'reranker-resource-failed';
          throw Object.assign(new Error(failureCode ?? 'Failed to cold-start local reranker'), {
            code: failureCode ?? 'reranker-resource-failed',
          });
        }
        return this.provider;
      })();
      this.coldStarting = flight;
      const clearFlight = () => {
        if (this.coldStarting === flight) this.coldStarting = undefined;
      };
      void flight.then(clearFlight, clearFlight);
    }

    const provider = signal ? await waitForRerank(flight, signal) : await flight;
    signal?.throwIfAborted();
    return provider;
  }
  /** Returns a call-tracked facade bound to the loaded provider or a standby cold-start facade. */
  private buildTrackedFacade(
    selectionRevision: string,
    boundProvider?: LocalRerankerProvider,
  ): CallableRerankerFacadeEntry {
    const entry = createStandbyRerankerFacade({
      selectionRevision,
      getLoadedProvider: () =>
        !this.releasing && this.loaded && this.binding?.isCurrent() ? this.provider : undefined,
      ensureLoadedForCall: (signal) => this.ensureLoadedForCall(signal),
      getCurrentProviderRef: () => this.provider,
      onTrackCall: <T>(work: () => Promise<T>): Promise<T> => {
        this.activeCalls += 1;
        return work().finally(() => {
          this.activeCalls = Math.max(0, this.activeCalls - 1);
        });
      },
      onFacadeUnloaded: (target) => {
        if (this.callableFacade === target) this.callableFacade = undefined;
      },
    });
    if (boundProvider) entry.provider = boundProvider;
    this.callableFacade = entry;
    return entry;
  }
  getCallableProvider(): LocalRerankerProvider | undefined {
    if (this.closing || this.releaseFailed || this.failure || this.active?.action === 'download') {
      return undefined;
    }
    if (!this.releasing && this.loaded && this.provider && this.binding?.isCurrent()) {
      if (
        this.callableFacade &&
        !this.callableFacade.invalidated &&
        this.callableFacade.provider === this.provider
      ) {
        return this.callableFacade.proxy;
      }
      return this.buildTrackedFacade(this.provider.selectionRevision, this.provider).proxy;
    }
    if (
      (this.runtimeAvailable === false && !this.isRetiredSharedBinding()) ||
      this.files === 'missing'
    ) {
      return undefined;
    }
    const canColdStart =
      this.artifacts.snapshot.phase === 'downloaded' ||
      this.files === 'retained' ||
      this.hasFilesOnDiskSync();
    if (!canColdStart) return undefined;

    if (this.callableFacade && !this.callableFacade.invalidated) {
      return this.callableFacade.proxy;
    }

    return this.buildTrackedFacade(`${RERANK_ARTIFACT_ID}:cold:${++this.coldFacadeEpoch}`).proxy;
  }
  get snapshot(): Snapshot {
    const artifacts = this.artifacts.snapshot;
    const current = !this.binding || this.binding.isCurrent();
    const activeAction = this.active?.action;
    const error =
      this.failure ??
      (!activeAction && artifacts.phase === 'failed'
        ? (artifacts.errorCode ?? 'artifact-operation-failed')
        : undefined) ??
      (!current ? 'shared-runtime-retired' : undefined);
    const state: Snapshot['state'] = error
      ? 'error'
      : this.phase === 'loading'
        ? 'loading'
        : this.phase === 'unloading'
          ? 'checking'
          : artifacts.phase === 'downloading'
            ? 'downloading'
            : artifacts.phase === 'verifying'
              ? 'checking'
              : activeAction === 'download'
                ? artifacts.phase === 'downloaded'
                  ? 'checking'
                  : 'downloading'
                : artifacts.phase === 'unknown' || artifacts.phase === 'verification-required'
                  ? 'checking'
                  : activeAction === 'inspect'
                    ? 'checking'
                    : activeAction === 'load'
                      ? 'loading'
                      : this.loaded && current
                        ? 'loaded'
                        : artifacts.phase === 'downloaded'
                          ? 'ready'
                          : this.files === 'missing'
                            ? 'missing'
                            : 'checking';
    return Object.freeze({
      state,
      model: GTE_MODEL,
      revision: GTE_REVISION,
      runtimeAvailable: current ? this.runtimeAvailable : false,
      ...(this.runtimeReason ? { runtimeReason: this.runtimeReason } : {}),
      files: this.files,
      offline: this.options.offline,
      totalBytes: artifacts.totalBytes,
      fileCount: artifacts.totalFiles,
      verifiedFiles: artifacts.verifiedFiles,
      operationId:
        activeAction === 'download' && state === 'downloading'
          ? (artifacts.operationId ?? this.active!.id)
          : null,
      receivedBytes: artifacts.receivedBytes,
      speedBytesPerSec: state === 'downloading' ? (artifacts.speedBytesPerSec ?? null) : null,
      ...(error ? { error } : {}),
    });
  }
  subscribe(listener: (snapshot: Snapshot) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  private publish(): void {
    for (const listener of this.listeners) {
      try {
        listener(this.snapshot);
      } catch (error) {
        getLogger().warn({ err: error }, 'reranker resources subscriber failed');
      }
    }
  }
  private fileWork(
    job: (signal: AbortSignal) => Promise<void>,
    signal: AbortSignal,
  ): Promise<void> {
    return this.resources.runPhysical(
      {
        requestId: 'reranker-files:' + randomUUID(),
        resource: 'download',
        priority: 'foreground',
        signal,
      },
      (ownedSignal) => {
        const actual = job(ownedSignal);
        this.physical.add(actual);
        void actual.then(
          () => this.physical.delete(actual),
          () => this.physical.delete(actual),
        );
        return actual;
      },
    );
  }
  private async inspect(signal: AbortSignal): Promise<void> {
    await this.fileWork(async (ownedSignal) => {
      await this.artifacts.inspect();
      if (this.artifacts.snapshot.phase === 'verification-required')
        await this.artifacts.verify(ownedSignal);
    }, signal);
    await this.inspectRuntime(signal);
  }
  private async inspectRuntime(signal: AbortSignal): Promise<void> {
    const observed = await this.options.core.inspectLocalRerankRuntime(signal);
    this.runtimeAvailable = observed.available;
    this.runtimeReason = observed.reason;
    this.publish();
  }
  private releaseProvider(options?: { preservePendingFacade?: boolean }): Promise<void> {
    if (this.releasing) return this.releasing;
    const provider = this.provider;
    if (!provider) return Promise.resolve();
    const binding = this.binding;
    this.loaded = false;
    if (!options?.preservePendingFacade || this.callableFacade?.provider !== undefined) {
      this.invalidateCallableFacade();
    }
    const attempt = provider.unload().then(() => {
      if (this.provider === provider) {
        this.provider = undefined;
        if (this.binding === binding) {
          this.binding = undefined;
          this.runtimeAvailable = null;
          this.runtimeReason = undefined;
        }
      }
    });
    this.releasing = attempt;
    void attempt.then(
      () => {
        if (this.releasing === attempt) this.releasing = undefined;
      },
      () => {
        this.releaseFailed = true;
      },
    );
    return attempt;
  }
  private async recoverRelease(): Promise<void> {
    if (!this.releaseFailed) return;
    // Never reissue dispose on an uncertain native handle. Stop its exact shared
    // carrier and positively join exit before forgetting the failed provider.
    this.invalidateCallableFacade();
    await this.binding!.retire();
    this.provider = undefined;
    this.releasing = undefined;
    this.releaseFailed = false;
    this.loaded = false;
    this.binding = undefined;
    this.runtimeAvailable = null;
    this.runtimeReason = undefined;
  }
  private async load(signal: AbortSignal): Promise<void> {
    if (this.loaded && this.binding?.isCurrent()) return;
    await this.releaseProvider({ preservePendingFacade: true });
    if (this.artifacts.snapshot.phase !== 'downloaded') await this.inspect(signal);
    if (this.artifacts.snapshot.phase !== 'downloaded')
      throw Object.assign(new Error('GTE model files are missing'), { code: 'artifact-missing' });
    await this.artifacts.getVerifiedDirectory();
    signal.throwIfAborted();
    this.phase = 'loading';
    this.publish();
    let binding: NonNullable<RerankerResources['binding']>;
    try {
      binding = await this.options.core.acquireLocalRerankBackend(signal);
    } catch (error) {
      this.runtimeAvailable = false;
      this.runtimeReason = errorCode(error);
      throw error;
    }
    this.binding = binding;
    this.runtimeAvailable = true;
    this.runtimeReason = undefined;
    // This promise is a logical invalidation notification, never physical exit evidence.
    void binding.invalidated.then(() => {
      if (this.binding === binding && !this.closing) {
        this.runtimeAvailable = false;
        this.runtimeReason = 'Shared carrier stopped admission';
        this.invalidateCallableFacade();
        this.publish();
      }
    });
    if (this.sequence === Number.MAX_SAFE_INTEGER)
      throw Object.assign(new Error('Resource epochs exhausted'), { code: 'unavailable' });
    const provider = new LocalRerankerProvider(
      binding.backend,
      binding.resources,
      `${RERANK_ARTIFACT_ID}:${++this.sequence}`,
    );
    this.provider = provider;
    const requestId = randomUUID();
    try {
      await provider.prepare({
        projectId: 'settings',
        requestId,
        logicalQueryId: requestId,
        priority: 'foreground',
        selectionRevision: provider.selectionRevision,
        signal,
      });
      signal.throwIfAborted();
      if (!binding.isCurrent())
        throw Object.assign(new Error('Shared carrier changed'), {
          code: 'fresh-process-required',
        });
      this.loaded = true;
      if (
        this.callableFacade &&
        !this.callableFacade.invalidated &&
        !this.callableFacade.provider
      ) {
        this.callableFacade.provider = provider;
      }
    } catch (error) {
      await this.releaseProvider();
      throw error;
    }
  }
  async restoreStartup(): Promise<void> {
    if (this.closing || this.manuallyUnloaded || !this.options.autoEnablePort) return;
    const snap = await this.read();
    if (
      this.closing ||
      this.manuallyUnloaded ||
      snap.state !== 'ready' ||
      snap.runtimeAvailable !== true
    )
      return;
    const shouldBind = this.options.autoEnablePort.shouldAutoEnable();
    const alreadyLocal = this.options.autoEnablePort.isBoundLocal();
    if (!shouldBind && !alreadyLocal) return;
    const result = await this.command({ action: 'load' });
    if (result.ok && shouldBind && !this.manuallyUnloaded) {
      try {
        this.options.autoEnablePort.bindAutoLocal();
      } catch (error) {
        getLogger().warn({ err: error }, 'failed to persist auto-enabled local reranker');
      }
    }
  }
  async read(): Promise<Snapshot> {
    if (this.artifacts.snapshot.phase === 'unknown' && !this.active && !this.closing)
      await this.command({ action: 'inspect' });
    return this.snapshot;
  }
  async command(input: Command): Promise<Result> {
    if (this.closing)
      return { ok: false, error: 'reranker-resources-closed', status: this.snapshot };
    if (input.action === 'cancel-download') {
      try {
        const downloading = this.active;
        const artifactOpId = this.artifacts.snapshot.operationId;
        const matchesActive =
          downloading?.action === 'download' &&
          (artifactOpId === input.operationId || downloading.id === input.operationId);
        if (!matchesActive) {
          throw Object.assign(new Error('Download is not current'), {
            code: 'artifact-operation-not-current',
          });
        }
        if (artifactOpId) {
          await this.artifacts.cancel(artifactOpId);
        } else {
          downloading.controller.abort(
            Object.assign(new Error('Download cancelled'), { code: 'artifact-cancelled' }),
          );
        }
        await downloading.done;
        return { ok: true, status: this.snapshot };
      } catch (error) {
        return { ok: false, error: errorCode(error), status: this.snapshot };
      }
    }
    if (input.action === 'unload' && this.active?.action === 'load') {
      const loading = this.active;
      loading.controller.abort(
        Object.assign(new Error('Resource unloaded'), { code: 'selection-changed' }),
      );
      await loading.done; // Includes release of the actual provider/native load, not its caller race.
    }
    if (
      (input.action === 'download' || input.action === 'load' || input.action === 'unload') &&
      this.active?.action === 'inspect'
    ) {
      const inspecting = this.active;
      inspecting.superseded = true;
      inspecting.controller.abort(
        Object.assign(new Error('Inspection superseded'), { code: 'selection-changed' }),
      );
      await inspecting.done;
    }
    if (this.closing)
      return { ok: false, error: 'reranker-resources-closed', status: this.snapshot };
    if (this.active) {
      const current = this.active;
      if (
        (input.action === 'download' && current.action === 'download') ||
        (input.action === 'inspect' && current.action === 'inspect')
      ) {
        this.publish();
        await current.done;
        return current.error
          ? { ok: false, error: current.error, status: this.snapshot }
          : { ok: true, status: this.snapshot };
      }
      return { ok: false, error: 'reranker-resource-busy', status: this.snapshot };
    }
    const action = input.action === 'retry' ? this.lastAction : input.action;
    if (!action) return { ok: false, error: 'reranker-retry-unavailable', status: this.snapshot };
    let finish!: () => void;
    const active: NonNullable<RerankerResources['active']> = {
      id: randomUUID(),
      action,
      controller: new AbortController(),
      done: new Promise<void>((resolve) => {
        finish = resolve;
      }),
      finish: () => finish(),
    };
    this.active = active;
    this.lastAction = action;
    this.failure = undefined;
    let failed: string | undefined;
    try {
      if (input.action === 'retry') await this.recoverRelease();
      if (action === 'download') {
        if (this.options.offline)
          throw Object.assign(new Error('Network downloads disabled by Main policy'), {
            code: 'offline-download-disabled',
          });
        this.publish();
        await this.fileWork(
          (signal) => this.artifacts.download(RERANK_ARTIFACT_ID, signal),
          active.controller.signal,
        );
        await this.inspectRuntime(active.controller.signal);
        if (
          !this.manuallyUnloaded &&
          (this.options.autoEnablePort?.shouldAutoEnable() ||
            this.options.autoEnablePort?.isBoundLocal()) &&
          this.artifacts.snapshot.phase === 'downloaded' &&
          this.runtimeAvailable === true
        ) {
          await this.load(active.controller.signal);
          if (this.options.autoEnablePort.shouldAutoEnable()) {
            try {
              this.options.autoEnablePort.bindAutoLocal();
            } catch (error) {
              getLogger().warn(
                { err: error },
                'failed to persist auto-enabled local reranker after download',
              );
            }
          }
        }
      } else if (action === 'inspect') {
        this.publish();
        await this.inspect(active.controller.signal);
      } else if (action === 'load') {
        this.manuallyUnloaded = false;
        await this.load(active.controller.signal);
        if (this.options.autoEnablePort?.shouldAutoEnable()) {
          try {
            this.options.autoEnablePort.bindAutoLocal();
          } catch (error) {
            getLogger().warn(
              { err: error },
              'failed to persist auto-enabled local reranker after load',
            );
          }
        }
      } else {
        this.manuallyUnloaded = true;
        this.invalidateCallableFacade();
        this.phase = 'unloading';
        this.publish();
        await this.releaseProvider();
        if (!this.binding) await this.inspectRuntime(active.controller.signal);
      }
    } catch (error) {
      failed = errorCode(error);
      active.error = failed;
      if (!active.superseded) {
        this.failure = failed;
        getLogger().warn({ err: error, action }, 'reranker resource operation failed');
      }
    } finally {
      this.phase = 'idle';
      if (this.active === active) this.active = undefined;
      active.finish();
      if (!active.superseded) this.publish();
    }
    return failed
      ? { ok: false, error: failed, status: this.snapshot }
      : { ok: true, status: this.snapshot };
  }
  /** Close before core.prepareQuit/vector close, then core.finishQuit seals the shared physical lanes. */
  close(): Promise<void> {
    if (this.closed) return this.closed;
    this.closing = true;
    this.invalidateCallableFacade();
    const active = this.active;
    active?.controller.abort(
      Object.assign(new Error('Application shutdown'), { code: 'selection-changed' }),
    );
    this.closed = (async () => {
      if (active?.action === 'download') {
        const id = this.artifacts.snapshot.operationId;
        if (id) await this.artifacts.cancel(id);
      }
      while (this.physical.size) await Promise.allSettled([...this.physical]);
      await active?.done;
      try {
        await this.releaseProvider();
      } catch (error) {
        await this.recoverRelease();
        throw error;
      } finally {
        this.unsubscribe();
        this.listeners.clear();
      }
    })();
    return this.closed;
  }
}
