import { createHash, randomUUID } from 'node:crypto';
import type {
  EmbeddingSettingsCommand,
  EmbeddingSettingsResult,
  EmbeddingSettingsStatus,
} from '@closure/shared-contracts';
import { generateEmbeddings } from '@closure/model-protocols';
import {
  stopVectorIntegrationAdmission,
  vectorIntegrationAvailable,
  type VectorIntegrationOwner,
} from '../db/vectorIntegration';
import { validateVector } from '@closure/storage-engine/db/vectorStore';
import { resolveModel } from '../ipc/modelGatewayIpc';
import {
  activeEmbeddingAllowed,
  assertEmbeddingLoadAllowed,
} from '@closure/pi-runtime-host/model/embeddingLocalOnlyGuard';
import { getLogger } from '@closure/shell-core/logger';
import type { LocalResources } from '@closure/shell-core/core/localResources';
import {
  createRemoteEmbeddingProvider,
  REMOTE_EMBEDDING_REQUEST_TIMEOUT_MS,
} from '@closure/pi-runtime-host/model/remoteEmbeddingProvider';
import { ARTIFACT_ID } from '@closure/storage-engine/model/localEmbedding/catalog';
import { ArtifactStore } from '@closure/pi-runtime-host/model/localEmbedding/artifactStore';
import {
  createTrustedEmbeddingOwner,
  type EmbeddingResidency,
} from '@closure/pi-runtime-host/model/localEmbedding/owner/factory';
import { createDocumentParseRegionEmbeddingPort } from '@closure/pi-runtime-host/model/localEmbedding/documentParseRegion';
import {
  awaitPromiseWithAbort,
  buildEmbeddingSettingsSnapshot,
  computeEmbeddingSelection,
  extractEmbeddingErrorCode as code,
  hasLocalEmbeddingArtifactsOnDisk,
  type EmbeddingActivationPurpose,
  type EmbeddingGlobalIndexCapture,
  type EmbeddingNativeCleanup,
  type EmbeddingSelection as Selection,
  type EmbeddingSettingsOptions as BaseEmbeddingSettingsOptions,
  type LocalCandidate,
  type NativeCleanupTransition,
  type PreparedEmbeddingVector,
  type TargetTransition,
} from './localEmbedding/embeddingSettingsHelpers';
import type { DocumentParseRegionEmbeddingPort } from '@closure/pi-runtime-host/model/localEmbedding/documentParseRegion';
import type { GlobalMaterialEmbeddingPort } from '@closure/pi-runtime-host/model/localEmbedding/types';
import {
  wrapDecodeImageWithIdleActivity,
  wrapDocumentParseRegionPortWithIdleActivity,
  wrapEmbeddingProviderWithIdleActivity,
  wrapRerankBackendWithIdleActivity,
  type RerankerIdleCoordinationHook,
} from '@closure/pi-runtime-host/model/localEmbedding/idleResidencyTracker';
import {
  DEFAULT_LOCAL_MODEL_IDLE_UNLOAD_MS,
  createIdleUnloadController,
  resolveIdleUnloadMs,
  type IdleUnloadController,
  type IdleUnloadControllerStats,
} from '@closure/pi-runtime-host/runtime/memorySlimming';
import {
  admitEmbeddingRuntime,
  admitEmbeddingRuntimeFromRoots,
} from '@closure/pi-runtime-host/model/localEmbedding/owner/admission';
import type { ResidencyOwner } from '@closure/pi-runtime-host/model/localEmbedding/owner/lifecycle';
import type { InjectedWorkerResources } from '@closure/pi-runtime-host/model/localEmbedding/owner/transports';
import type { LocalRerankBackend } from '@closure/shell-core/model/localReranker/types';
export interface EmbeddingSettingsOptions extends BaseEmbeddingSettingsOptions {
  userDataRoot?: string;
}
export type {
  EmbeddingActivationPurpose,
  EmbeddingGlobalIndexCapture,
  EmbeddingNativeCleanup,
  PreparedEmbeddingVector,
};
const clearWhenSettled = (p: Promise<unknown>, c: () => void) => void p.then(c, c);
const UNAVAILABLE_COOLDOWN_MS = 60_000;
const codedError = (message: string, errorCode: string) =>
  Object.assign(new Error(message), { code: errorCode });
/** Main-owned settings assembly. It does not treat files or an admission witness as index readiness. */
export class EmbeddingSettings {
  private readonly artifacts: ArtifactStore;
  private selected?: Selection;
  private operationEpoch = 0;
  private runtime: EmbeddingSettingsStatus['runtime'] = { phase: 'unloaded', errorCode: null };
  private readonly listeners = new Set<(status: EmbeddingSettingsStatus) => void>();
  private local?: ResidencyOwner<EmbeddingResidency>;
  private rerankRuntime?: ResidencyOwner<EmbeddingResidency>;
  private rerankOpening?: Promise<EmbeddingResidency>;
  private rerankClosing?: Promise<void>;
  private activeOwner?: VectorIntegrationOwner;
  private candidate?: LocalCandidate;
  private candidateVector?: VectorIntegrationOwner;
  private target?: TargetTransition;
  private nativeCleanup?: NativeCleanupTransition;
  private readonly initialInstallations = new WeakMap<VectorIntegrationOwner, number>();
  private activation: EmbeddingSettingsStatus['activation'] = { phase: 'idle', errorCode: null };
  private preparing?: Promise<void>;
  private retiring?: Promise<void>;
  private coldStarting?: Promise<boolean>;
  private loadAbort?: AbortController;
  private readonly fileOperations = new Set<AbortController>();
  private readonly fileSettlements = new Set<Promise<void>>();
  private readonly afterStartupCallbacks = new Set<() => void | Promise<void>>();
  private readonly watchedBrokers = new WeakSet<object>();
  private unavailableCooldownUntil = 0;
  private downloadStarted = false;
  private stopped = false;
  private readonly idleController: IdleUnloadController;
  private rerankerIdleHook?: RerankerIdleCoordinationHook;
  constructor(private readonly options: EmbeddingSettingsOptions) {
    this.artifacts = new ArtifactStore({
      packageRoot: options.packageRoot,
      writableRoot: options.writableRoot,
    });
    this.artifacts.subscribe(() => this.publish());
    this.idleController = createIdleUnloadController({
      label: 'local-embedding-runtime',
      idleMs: resolveIdleUnloadMs(
        options.idleUnloadMs,
        'CLOSURE_LOCAL_MODEL_IDLE_UNLOAD_MS',
        DEFAULT_LOCAL_MODEL_IDLE_UNLOAD_MS,
      ),
      now: options.now,
      isLoaded: () =>
        Boolean(
          (this.local && !this.local.residency?.broker.settled) ||
            (this.rerankRuntime && !this.rerankRuntime.residency?.broker.settled),
        ),
      canUnload: () =>
        !this.stopped &&
        !this.preparing &&
        !this.retiring &&
        !this.coldStarting &&
        !this.nativeCleanup &&
        !this.isDownloadActive() &&
        !this.rerankOpening &&
        !this.rerankClosing &&
        (this.local?.residency?.broker.evidence.inflight ?? 0) === 0 &&
        (this.rerankRuntime?.residency?.broker.evidence.inflight ?? 0) === 0 &&
        !(this.rerankerIdleHook?.isBusy() ?? false),
      onUnload: () => this.unloadForIdle(),
      logger: getLogger(),
    });
  }
  attachRerankerIdleHook(hook: RerankerIdleCoordinationHook | undefined): void {
    this.rerankerIdleHook = hook;
  }
  getIdleUnloadStats(): IdleUnloadControllerStats {
    return this.idleController.getStats();
  }
  private async unloadForIdle(): Promise<void> {
    if (this.rerankerIdleHook) await this.rerankerIdleHook.unloadForIdle();
    if (
      this.stopped ||
      this.idleController.getStats().activeCount > 0 ||
      this.rerankerIdleHook?.isBusy()
    ) {
      return;
    }
    if (this.activeOwner && this.local && !this.local.residency?.broker.settled) {
      await this.runCommand(
        { action: 'unload', catalogId: ARTIFACT_ID, selectionRevision: this.revision },
        'selection',
      );
      return;
    }
    if (this.rerankRuntime && !this.rerankRuntime.residency?.broker.settled)
      await this.closeRerankRuntime();
  }
  onAfterStartup(callback: () => void | Promise<void>): void {
    this.afterStartupCallbacks.add(callback);
  }
  isDownloadActive(): boolean {
    return this.artifacts.snapshot.phase === 'downloading' || this.fileOperations.size > 0;
  }
  async sweepStaleArtifactDebris(options?: {
    readonly createdBeforeMs?: number;
    readonly minAgeMs?: number;
    readonly now?: () => number;
  }): Promise<{ readonly removed: string[]; readonly skipped: string[] }> {
    if (this.stopped || this.isDownloadActive()) return { removed: [], skipped: [] };
    if (typeof this.artifacts.sweepStaleStagingDirectories !== 'function')
      return { removed: [], skipped: [] };
    return this.artifacts.sweepStaleStagingDirectories(options);
  }
  private optionalWorkerRoots(): Partial<InjectedWorkerResources> {
    return {
      ...(this.options.userDataRoot ? { userDataRoot: this.options.userDataRoot } : {}),
      ...(this.options.rerankerWritableRoot
        ? { rerankerWritableRoot: this.options.rerankerWritableRoot }
        : {}),
    };
  }
  private now(): number {
    return (this.options.now ?? Date.now)();
  }
  private setRuntime(phase: EmbeddingSettingsStatus['runtime']['phase'], errorCode: string | null) {
    this.runtime = { phase, errorCode };
    this.publish();
  }
  private trackRetiring(pending: Promise<void>): void {
    this.retiring = pending;
    clearWhenSettled(pending, () => {
      if (this.retiring === pending) this.retiring = undefined;
    });
  }
  private watchActiveLocalBroker(
    owner: VectorIntegrationOwner,
    local: ResidencyOwner<EmbeddingResidency> | undefined,
  ): void {
    const broker = local?.residency?.broker;
    if (!broker || this.watchedBrokers.has(broker)) return;
    this.watchedBrokers.add(broker);
    void broker.whenInvalidated.then(() => {
      if (
        this.stopped ||
        this.retiring ||
        this.preparing ||
        broker.evidence.state !== 'failed' ||
        this.local !== local ||
        this.activeOwner !== owner
      )
        return;
      getLogger().warn(
        { failure: broker.evidence.failure },
        'local embedding broker failed; retiring active owner',
      );
      const epoch = ++this.operationEpoch;
      const stale = () => this.stopped || epoch !== this.operationEpoch;
      stopVectorIntegrationAdmission();
      this.setRuntime('unloading', null);
      this.trackRetiring(
        (async () => {
          try {
            await broker.retireFailed();
            if (this.stopped || this.local !== local || this.activeOwner !== owner) return;
            await this.retireCurrent();
            if (stale()) return;
            this.activation = { phase: 'idle', errorCode: null };
            this.setRuntime('unloaded', null);
          } catch (err) {
            getLogger().warn({ err }, 'failed to retire poisoned local embedding owner');
            if (!stale()) this.setRuntime('failed', code(err));
          }
        })(),
      );
    });
  }
  private isOwnerActive(): boolean {
    const broker = this.local?.residency?.broker;
    if (broker && (broker.settled || broker.evidence.state === 'failed')) return false;
    return (
      this.runtime.phase === 'ready' &&
      this.snapshot.runtime.phase === 'ready' &&
      (this.activation.phase === 'active' || this.activation.phase === 'provider-active') &&
      Boolean(this.activeOwner) &&
      this.options.publishedVectorOwner() === this.activeOwner
    );
  }

  /** Transparently cold-starts local EmbeddingGemma 2 on demand (single-flight). */
  async ensureLoadedForCall(signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) {
      throw signal.reason ?? codedError('Embedding cold start aborted', 'selection-changed');
    }
    if (this.stopped || this.nativeCleanup) return false;
    try {
      this.configurationChanged();
    } catch {
      return false;
    }
    if (this.isOwnerActive()) return true;
    if (
      this.now() < this.unavailableCooldownUntil ||
      this.selection.backend !== 'local' ||
      !this.snapshot.catalog.supported ||
      this.artifacts.snapshot.phase === 'downloading' ||
      !this.hasLocalArtifactsOnDisk()
    )
      return false;
    let flight = this.coldStarting;
    if (!flight) {
      const nextRef: { current?: Promise<boolean> } = {};
      const next = (async (): Promise<boolean> => {
        try {
          if (this.retiring) await this.retiring.catch(() => undefined);
          if (this.stopped || this.nativeCleanup) return false;
          if (this.preparing) {
            await this.preparing.catch(() => undefined);
            if (this.isOwnerActive()) return true;
          }
          try {
            this.configurationChanged();
          } catch {
            return false;
          }
          if (
            this.stopped ||
            this.nativeCleanup ||
            this.now() < this.unavailableCooldownUntil ||
            this.selection.backend !== 'local' ||
            !this.snapshot.catalog.supported ||
            this.artifacts.snapshot.phase === 'downloading'
          )
            return false;
          const revision = this.revision;
          if (this.artifacts.snapshot.phase !== 'downloaded') {
            const inspected = await this.runCommand(
              { action: 'inspect', catalogId: ARTIFACT_ID, selectionRevision: revision },
              'selection',
            );
            const phaseAfterInspect: string = this.artifacts.snapshot.phase;
            if (!inspected.ok || phaseAfterInspect !== 'downloaded') {
              if (!inspected.ok && inspected.error === 'unavailable')
                this.unavailableCooldownUntil = this.now() + UNAVAILABLE_COOLDOWN_MS;
              return false;
            }
          }
          if (this.stopped || this.selection.backend !== 'local' || revision !== this.revision) {
            return false;
          }
          if (this.isOwnerActive()) return true;
          const loaded = await this.runCommand(
            { action: 'load', catalogId: ARTIFACT_ID, selectionRevision: revision },
            'startup',
          );
          if (loaded.ok && this.isOwnerActive()) {
            this.unavailableCooldownUntil = 0;
            return true;
          }
          if (!loaded.ok && loaded.error === 'unavailable')
            this.unavailableCooldownUntil = this.now() + UNAVAILABLE_COOLDOWN_MS;
          return false;
        } catch (error) {
          if (code(error) === 'unavailable')
            this.unavailableCooldownUntil = this.now() + UNAVAILABLE_COOLDOWN_MS;
          getLogger().warn({ err: error }, 'local embedding on-demand cold start failed');
          return false;
        } finally {
          if (this.coldStarting === nextRef.current) this.coldStarting = undefined;
        }
      })();
      nextRef.current = next;
      flight = next;
      this.coldStarting = next;
    }
    if (!signal) return flight;
    signal.throwIfAborted();
    return new Promise<boolean>((resolve, reject) => {
      const onAbort = () =>
        reject(signal.reason ?? codedError('Embedding cold start aborted', 'selection-changed'));
      signal.addEventListener('abort', onAbort, { once: true });
      flight!.then(
        (value) => {
          signal.removeEventListener('abort', onAbort);
          resolve(value);
        },
        (error) => {
          signal.removeEventListener('abort', onAbort);
          reject(error);
        },
      );
    });
  }
  private hasLocalArtifactsOnDisk(): boolean {
    return hasLocalEmbeddingArtifactsOnDisk(
      this.artifacts.snapshot.phase,
      this.options.packageRoot,
      this.options.writableRoot,
    );
  }
  private get selection(): Selection {
    return (this.selected ??= this.readSelection());
  }
  private get revision(): string {
    return this.selection.fingerprint;
  }
  private readSelection(): Selection {
    const config = this.options.readConfig();
    const autoLocal =
      config.embeddingBackend === undefined &&
      !config.embeddingModel &&
      this.options.defaultLocalWhenUnconfigured === true &&
      this.hasLocalArtifactsOnDisk();
    if (autoLocal) {
      try {
        this.options.persistDefaultLocalBackend?.();
      } catch (error) {
        getLogger().warn({ err: error }, 'failed to persist auto-enabled local embedding backend');
      }
    }
    return computeEmbeddingSelection(config, autoLocal);
  }
  get snapshot(): EmbeddingSettingsStatus {
    if (this.target) this.observePublication(this.target);
    const published = this.options.publishedVectorOwner();
    if (published !== this.activeOwner) {
      this.activeOwner = published;
      this.local = undefined;
      if (!this.target && !this.candidate && this.runtime.phase === 'ready')
        this.runtime = { phase: 'unloaded', errorCode: null };
      if (!this.target && this.activation.phase === 'active')
        this.activation = { phase: 'pending', errorCode: null };
    }
    const runtime =
      this.candidate?.owner.residency?.runtime ??
      this.target?.local?.owner.residency?.runtime ??
      (this.activeOwner?.selectionRevision === this.revision
        ? this.local?.residency?.runtime
        : undefined);
    const failed =
      this.runtime.phase === 'ready' &&
      this.selection.backend === 'local' &&
      runtime?.state !== 'ready';
    return buildEmbeddingSettingsSnapshot({
      backend: this.selection.backend,
      selectionRevision: this.revision,
      activeOwner: this.activeOwner,
      nativeCleanup: Boolean(this.nativeCleanup),
      activation: this.activation,
      artifacts: this.artifacts.snapshot,
      runtime: this.runtime,
      failed,
      stopped: this.stopped,
      vectorIntegrationAvailable: vectorIntegrationAvailable(),
    });
  }
  subscribe(listener: (status: EmbeddingSettingsStatus) => void): () => void {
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
        getLogger().warn({ err: error }, 'embedding settings subscriber failed');
      }
    }
  }
  private assertCurrent(revision: string): void {
    if (
      this.stopped ||
      revision !== this.revision ||
      this.readSelection().fingerprint !== this.selection.fingerprint
    )
      throw codedError('Embedding selection changed', 'selection-changed');
  }
  /** Trusted Main only. Acquire before Task11 enters its load/execute callback.
   * Main owns this carrier until embedding replacement or shutdown. Session disposal
   * releases GTE only; a retired carrier invalidates every embedding/rerank facade.
   */
  get sharedLocalResources(): LocalResources {
    return this.options.resources;
  }
  /** File/catalog qualification for the resource Load action; no module import/model load. */
  async inspectLocalRerankRuntime(
    signal: AbortSignal,
  ): Promise<Readonly<{ available: boolean; reason?: string }>> {
    signal.throwIfAborted();
    let physical: Promise<unknown> | undefined;
    try {
      if (this.stopped) throw codedError('Application shutdown', 'unavailable');
      await this.options.resources.runPhysical(
        {
          requestId: 'reranker-runtime-inspect:' + randomUUID(),
          resource: 'load',
          priority: 'foreground',
          signal,
        },
        (ownedSignal) =>
          (physical = this.options.userDataRoot
            ? admitEmbeddingRuntimeFromRoots({
                bundledRoot: this.options.runtimeDirectory,
                userDataRoot: this.options.userDataRoot,
                signal: ownedSignal,
              }).then((r) => r.admission)
            : admitEmbeddingRuntime(this.options.runtimeDirectory, ownedSignal)),
      );
      signal.throwIfAborted();
      return { available: true };
    } catch (error) {
      // Keep this file-only physical callback reachable even if the lane's caller rejects early.
      if (physical) await Promise.allSettled([physical]);
      signal.throwIfAborted();
      return {
        available: false,
        reason: error instanceof Error ? error.message : 'Runtime qualification failed',
      };
    }
  }
  async acquireLocalRerankBackend(signal?: AbortSignal): Promise<
    Readonly<{
      backend: LocalRerankBackend;
      resources: LocalResources;
      isCurrent(): boolean;
      invalidated: Promise<void>;
      retire(): Promise<void>;
    }>
  > {
    const fail = (
      msg: string,
      code: 'unavailable' | 'selection-changed' = 'unavailable',
      transientCarrierContention = false,
    ) =>
      Object.assign(
        new Error(msg),
        transientCarrierContention ? { code, transientCarrierContention: true } : { code },
      );
    const checkActive = () => {
      signal?.throwIfAborted();
      if (this.stopped) throw fail('Application shutdown', 'selection-changed');
    };
    checkActive();
    while (this.retiring || this.coldStarting) {
      await awaitPromiseWithAbort(
        this.retiring ??
          this.coldStarting!.then(
            () => undefined,
            () => undefined,
          ),
        signal,
      );
      checkActive();
    }
    let existing = this.candidate?.owner ?? this.target?.local?.owner ?? this.local;
    if (existing?.residency?.broker.settled) existing = undefined;
    let residency: EmbeddingResidency;
    if (existing) {
      const cur = existing.residency;
      if (
        !cur ||
        cur.broker.evidence.state !== 'active' ||
        !cur.broker.evidence.accepting ||
        cur.runtime.state === 'retiring'
      )
        throw fail('Embedding carrier is opening or retiring', 'unavailable', true);
      residency = cur;
    } else {
      while (this.rerankClosing) {
        await awaitPromiseWithAbort(this.rerankClosing, signal);
        checkActive();
      }
      if (this.preparing)
        throw fail('Embedding activation owns carrier creation', 'unavailable', true);
      if (!this.rerankOpening && this.rerankRuntime?.residency?.broker.settled !== false)
        this.rerankRuntime = undefined;
      if (!this.rerankRuntime) {
        const owner = createTrustedEmbeddingOwner({
          workerEntry: this.options.workerEntry,
          runtimeDirectory: this.options.runtimeDirectory,
          modelDirectory: this.options.packageRoot,
          resources: this.options.resources,
          utility: this.options.utility,
          ...this.optionalWorkerRoots(),
          dimension: 768,
          selectionRevision: this.revision,
        });
        this.rerankRuntime = owner;
        // Only the admitted runtime is initialized; no embedding artifact lookup/load.
        this.rerankOpening = owner.open();
        clearWhenSettled(this.rerankOpening, () => {
          this.rerankOpening = undefined;
        });
      }
      const owner = this.rerankRuntime,
        opening = this.rerankOpening;
      let retirement: Promise<void> | undefined;
      const abort = () => {
        if (opening) void (retirement ??= owner.retireFailed()).catch(() => undefined);
      };
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) abort();
      try {
        residency = await (opening ?? Promise.resolve(owner.residency!));
      } catch (error) {
        if (retirement) await retirement;
        else if (owner.residency && !owner.residency.broker.settled) await owner.retireFailed();
        throw error;
      } finally {
        signal?.removeEventListener('abort', abort);
        if (retirement) await retirement;
      }
      if (!residency) throw codedError('Runtime initialization was refused', 'unavailable');
    }
    signal?.throwIfAborted();
    if (
      this.stopped ||
      residency.broker.evidence.state !== 'active' ||
      !residency.broker.evidence.accepting
    )
      throw fail('Shared runtime carrier changed', 'unavailable', true);
    this.idleController.touch();
    return Object.freeze({
      backend: wrapRerankBackendWithIdleActivity(residency.rerankBackend, this.idleController),
      resources: this.options.resources,
      isCurrent: () =>
        !this.stopped &&
        residency.broker.evidence.state === 'active' &&
        residency.broker.evidence.accepting &&
        residency.runtime.state !== 'retiring',
      invalidated: residency.broker.whenInvalidated,
      retire: () => residency.broker.retireFailed().then(() => undefined),
    });
  }
  private closeRerankRuntime(): Promise<void> {
    if (this.rerankClosing) return this.rerankClosing;
    const owner = this.rerankRuntime;
    if (!owner) return Promise.resolve();
    const closing = Promise.resolve().then(async () => {
      if (this.rerankOpening || owner.residency?.broker.evidence.state === 'failed')
        await owner.retireFailed();
      else if (owner.residency && !owner.residency.broker.settled) await owner.shutdown();
      if (this.rerankRuntime === owner) this.rerankRuntime = undefined;
    });
    this.rerankClosing = closing;
    clearWhenSettled(closing, () => {
      if (this.rerankClosing === closing) this.rerankClosing = undefined;
    });
    return closing;
  }
  configurationChanged(): void {
    const next = this.readSelection();
    if (!this.selected) {
      this.selected = next;
      return;
    }
    if (next.fingerprint === this.selected.fingerprint) return;
    this.selected = next;
    this.unavailableCooldownUntil = 0;
    this.operationEpoch++;
    this.loadAbort?.abort(codedError('Embedding selection changed', 'selection-changed'));
    this.runtime = { phase: 'unloaded', errorCode: null };
    this.activation = { phase: 'pending', errorCode: null };
    this.publish();
  }
  private async retireCurrent(): Promise<void> {
    await this.candidate?.interruptOpening();
    if (this.target) {
      this.observePublication(this.target);
      if (!this.target.committed) await this.disposeTransition(this.target);
    }
    if (this.preparing) {
      const [prepared] = await Promise.allSettled([this.preparing]);
      // A normally cleaned cancellation leaves neither candidate nor uncommitted
      // target. A retained one means that preparation's own cleanup failed.
      if (
        prepared.status === 'rejected' &&
        (this.nativeCleanup || this.candidate || (this.target && !this.target.committed))
      )
        throw prepared.reason;
    }
    if (this.target) {
      this.observePublication(this.target);
      await this.finishCommittedCleanup(this.target);
    }
    if (this.activeOwner) await this.options.retireVector(this.activeOwner);
    this.activeOwner = undefined;
    this.local = undefined;
    if (this.target?.committed) this.target = undefined;
    await this.closeCandidate();
  }
  private async closeCandidate(): Promise<void> {
    if (this.nativeCleanup) throw this.nativeCleanup.failure ?? this.nativeCleanup.cleanup.error;
    const target = this.target;
    if (target) {
      this.observePublication(target);
      if (target.committed) {
        await this.finishCommittedCleanup(target);
      } else await this.disposeTransition(target);
      if (this.target === target) this.target = undefined;
      if (this.candidateVector === target.owner) this.candidateVector = undefined;
    }
    const candidate = this.candidate;
    if (!candidate) return;
    await candidate.unload();
    if (this.candidate === candidate) this.candidate = undefined;
  }
  private assertOwnerCurrent(
    owner: VectorIntegrationOwner,
    selected: Selection,
    signal: AbortSignal,
    epoch: number,
    local: LocalCandidate | undefined,
  ): void {
    if (this.stopped) throw codedError('Application shutdown', 'selection-changed');
    const original = selected.model;
    if (original) {
      const resolved = resolveModel(
        { keyId: original.keyId, modelId: original.modelId },
        this.options.readConfig(),
      );
      const fingerprint = createHash('sha256')
        .update(JSON.stringify({ backend: 'remote', model: resolved }))
        .digest('hex');
      if (fingerprint !== selected.fingerprint)
        throw codedError('Original remote authority changed', 'selection-changed');
    } else {
      const runtime = local?.owner.residency?.runtime;
      if (!runtime || runtime.state !== 'ready' || !runtime.descriptor.observedRuntime)
        throw codedError('Published runtime lost qualification', 'fresh-process-required');
    }
    if (this.options.publishedVectorOwner() === owner) return;
    if (this.candidateVector !== owner)
      throw codedError('Embedding owner changed', 'selection-changed');
    signal.throwIfAborted();
    if (epoch !== this.operationEpoch)
      throw codedError('Embedding action superseded', 'selection-changed');
    this.assertCurrent(owner.selectionRevision);
  }
  private observePublication(target: TargetTransition): void {
    const receipt = target.handle.receipt;
    target.committed ||= receipt.activationCommitted;
    if (!target.committed) return;
    const published = this.options.publishedVectorOwner();
    if (published === target.owner) {
      this.activeOwner = published;
      this.local = target.local?.owner;
      this.watchActiveLocalBroker(published, this.local);
      if (
        !this.stopped &&
        this.runtime.phase !== 'unloading' &&
        !target.signal.aborted &&
        this.selection.fingerprint === target.selection.fingerprint
      ) {
        this.runtime = { phase: 'ready', errorCode: null };
        this.activation = {
          phase: receipt.state === 'active' ? 'active' : 'retiring',
          errorCode: null,
        };
      }
    } else if (published !== this.activeOwner) {
      // A later pointer cannot revoke an earlier commit's cleanup ownership.
      this.activeOwner = published;
      this.local = undefined;
      if (!this.stopped) this.runtime = { phase: 'unloaded', errorCode: null };
    }
    if (receipt.cleanupError || receipt.state === 'cleanup-failed') {
      this.activation = { phase: 'cleanup-failed', errorCode: 'embedding-retirement-failed' };
    }
  }
  private async finishCommittedCleanup(target: TargetTransition): Promise<void> {
    if (target.handle.receipt.cleanupError && target.closeNativeAction) {
      const published = this.options.publishedVectorOwner();
      await target.closeNativeAction();
      this.observePublication(target);
      if (this.options.publishedVectorOwner() !== published)
        throw codedError('Embedding owner changed during native cleanup', 'selection-changed');
    }
    if (target.handle.receipt.cleanupError)
      throw codedError('Backend retirement remains unresolved', 'fresh-process-required');
  }
  private reconcileNativeCleanup(): Promise<void> {
    const retained = this.nativeCleanup;
    if (!retained) return Promise.resolve();
    if (retained.flight) return retained.flight;
    const flight = (async () => {
      try {
        // Revocation must work after author expiry/stop; none of the execution
        // guards or captured author input can grant or block this cleanup.
        if (!retained.revoked) {
          await retained.cleanup.reconcile();
          retained.revoked = true;
        }
        await retained.owner.unload();
      } catch (error) {
        const failure = new AggregateError(
          [retained.cleanup.error, error],
          'Embedding native cleanup remains unresolved',
          { cause: error },
        );
        retained.failure = failure;
        this.publish();
        throw failure;
      }
      if (this.nativeCleanup === retained) this.nativeCleanup = undefined;
      if (this.candidateVector === retained.owner) this.candidateVector = undefined;
      this.runtime = { phase: 'unloaded', errorCode: null };
      this.activation = { phase: 'pending', errorCode: null };
      this.publish();
      if (this.options.publishedVectorOwner() !== retained.publishedOwner)
        throw codedError('Embedding owner changed during native cleanup', 'selection-changed');
    })();
    retained.flight = flight;
    clearWhenSettled(flight, () => {
      if (retained.flight === flight) retained.flight = undefined;
    });
    return flight;
  }
  private disposeTransition(target: TargetTransition): Promise<void> {
    this.observePublication(target);
    if (target.committed) return Promise.reject(new Error('vector-generation/already-active'));
    if (!target.disposal) {
      const disposal = target.handle.dispose();
      target.disposal = disposal;
      // A rejected attempt retains this exact transition; only an explicit next
      // cleanup can retry it. Never cache rejection as successful retirement.
      void disposal.catch(() => {
        if (target.disposal === disposal) target.disposal = undefined;
      });
    }
    return target.disposal;
  }
  async read(): Promise<EmbeddingSettingsStatus> {
    this.configurationChanged();
    if (this.artifacts.snapshot.phase === 'unknown') await this.artifacts.inspect();
    return this.snapshot;
  }
  /** Called once before startup producers; Root retains the existing incremental reconcile. */
  async restoreStartup(): Promise<void> {
    try {
      this.configurationChanged();
      const epoch = this.operationEpoch,
        revision = this.revision;
      const status = await this.read();
      if (
        epoch !== this.operationEpoch ||
        revision !== this.revision ||
        this.preparing ||
        this.retiring ||
        this.stopped ||
        this.options.publishedVectorOwner()
      )
        return;
      if (this.selection.backend === 'remote' && !this.selection.model) {
        this.activation = { phase: 'pending', errorCode: 'no-embedding-model' };
        this.publish();
        return;
      }
      if (this.selection.backend === 'local' && !this.downloadStarted) {
        if (!status.catalog.supported) {
          this.activation = { phase: 'pending', errorCode: 'unavailable' };
          this.setRuntime('unavailable', 'unavailable');
          return;
        }
        const inspected = await this.command({
          action: 'inspect',
          catalogId: ARTIFACT_ID,
          selectionRevision: revision,
        });
        if (!inspected.ok)
          throw codedError('Saved local model verification failed', inspected.error);
        if (
          this.downloadStarted ||
          epoch !== this.operationEpoch ||
          revision !== this.revision ||
          this.stopped
        )
          return;
        if (this.artifacts.snapshot.phase !== 'downloaded') {
          this.activation = { phase: 'pending', errorCode: 'artifact-missing' };
          this.publish();
          return;
        }
      }
      if (this.selection.backend === 'local' && this.downloadStarted) return;
      const loaded = await this.runCommand(
        { action: 'load', catalogId: ARTIFACT_ID, selectionRevision: revision },
        'startup',
      );
      if (!loaded.ok && loaded.error === 'embedding-source-scope-empty') {
        this.activation = { phase: 'pending', errorCode: loaded.error };
        this.publish();
        return;
      }
      if (!loaded.ok) throw codedError('Saved embedding backend did not activate', loaded.error);
    } finally {
      for (const callback of this.afterStartupCallbacks) {
        void Promise.resolve()
          .then(callback)
          .catch((error) => {
            getLogger().warn({ err: error }, 'after-startup embedding callback failed');
          });
      }
    }
  }
  async command(
    input: EmbeddingSettingsCommand,
    capture?: EmbeddingGlobalIndexCapture,
    scope?: string,
  ): Promise<EmbeddingSettingsResult> {
    this.unavailableCooldownUntil = 0;
    return this.runCommand(input, 'selection', capture, scope);
  }
  private async runCommand(
    input: EmbeddingSettingsCommand,
    purpose: EmbeddingActivationPurpose,
    capture?: EmbeddingGlobalIndexCapture,
    scope?: string,
  ): Promise<EmbeddingSettingsResult> {
    const cleanupOnly =
      this.nativeCleanup && (input.action === 'load' || input.action === 'unload');
    if (!cleanupOnly) this.configurationChanged();
    let loadEpoch: number | undefined;
    try {
      if (cleanupOnly) {
        if (input.catalogId !== ARTIFACT_ID)
          throw codedError('Unknown model catalog', 'artifact-catalog-invalid');
        await this.reconcileNativeCleanup();
        return { ok: true, status: this.snapshot };
      }
      this.assertCurrent(input.selectionRevision);
      if (input.catalogId !== ARTIFACT_ID)
        throw codedError('Unknown model catalog', 'artifact-catalog-invalid');
      switch (input.action) {
        case 'inspect':
          if (this.preparing && this.artifacts.snapshot.phase === 'downloaded') break;
          await this.fileOperation(async (signal) => {
            await this.artifacts.inspect();
            if (this.artifacts.snapshot.phase === 'verification-required')
              await this.artifacts.verify(signal);
          });
          break;
        case 'download':
          this.downloadStarted = true;
          await this.fileOperation((signal) => this.artifacts.download(ARTIFACT_ID, signal));
          if (
            this.options.defaultLocalWhenUnconfigured &&
            this.artifacts.snapshot.phase === 'downloaded'
          ) {
            const freshConfig = this.options.readConfig();
            const unconfigured =
              freshConfig.embeddingBackend === undefined && !freshConfig.embeddingModel;
            const alreadyLocal = freshConfig.embeddingBackend === 'local';
            if (unconfigured || alreadyLocal) {
              if (unconfigured) {
                try {
                  this.options.persistDefaultLocalBackend?.();
                } catch (error) {
                  getLogger().warn(
                    { err: error },
                    'failed to persist auto-enabled local embedding backend after download',
                  );
                }
                this.selected = this.readSelection();
                this.operationEpoch++;
                this.activation = { phase: 'pending', errorCode: null };
              }
              if (
                this.selection.backend === 'local' &&
                this.snapshot.catalog.supported &&
                !this.preparing &&
                !this.retiring &&
                !this.options.publishedVectorOwner()
              ) {
                const autoLoaded = await this.runCommand(
                  { action: 'load', catalogId: ARTIFACT_ID, selectionRevision: this.revision },
                  'startup',
                );
                if (autoLoaded.ok) return autoLoaded;
              }
              this.publish();
              return { ok: true, status: this.snapshot };
            }
          }
          break;
        case 'cancel-download':
          if (!input.operationId)
            throw codedError('Operation identity required', 'artifact-operation-not-current');
          await this.artifacts.cancel(input.operationId);
          break;
        case 'load': {
          if (this.retiring) await this.retiring;
          this.assertCurrent(input.selectionRevision);
          if (this.preparing) throw codedError('Model load in progress', 'embedding-busy');
          if (this.isOwnerActive() && activeEmbeddingAllowed(this.activeOwner, scope)) break;
          loadEpoch = ++this.operationEpoch;
          this.loadAbort = new AbortController();
          const controller = this.loadAbort;
          if (this.activation.phase !== 'building' && this.activation.phase !== 'retiring')
            this.activation = { phase: 'pending', errorCode: null };
          this.setRuntime('loading', null);
          const preparing = (async () => {
            await this.closeCandidate();
            this.assertCurrent(input.selectionRevision);
            controller.signal.throwIfAborted();
            if (this.isOwnerActive() && activeEmbeddingAllowed(this.activeOwner, scope)) return;
            await this.prepare(input.selectionRevision, controller.signal, purpose, capture, scope);
          })();
          this.preparing = preparing;
          try {
            await preparing;
          } finally {
            if (this.preparing === preparing) this.preparing = undefined;
            if (this.loadAbort === controller) this.loadAbort = undefined;
          }
          break;
        }
        case 'unload':
          this.idleController.clear();
          this.operationEpoch++;
          this.loadAbort?.abort(codedError('Model unload requested', 'selection-changed'));
          stopVectorIntegrationAdmission();
          this.setRuntime('unloading', null);
          if (!this.retiring) this.trackRetiring(this.retireCurrent());
          await this.retiring;
          this.activation = { phase: 'idle', errorCode: null };
          this.runtime = { phase: 'unloaded', errorCode: null };
          break;
      }
      if (loadEpoch !== undefined && loadEpoch !== this.operationEpoch)
        throw codedError('Embedding action superseded', 'selection-changed');
      this.assertCurrent(input.selectionRevision);
      this.publish();
      return { ok: true, status: this.snapshot };
    } catch (error) {
      const errorCode = code(error);
      const initialCommitted =
        this.activeOwner &&
        this.options.publishedVectorOwner() === this.activeOwner &&
        this.initialInstallations.get(this.activeOwner) === loadEpoch;
      if (
        loadEpoch !== undefined &&
        loadEpoch === this.operationEpoch &&
        input.selectionRevision === this.revision &&
        !this.stopped &&
        !this.nativeCleanup &&
        !this.target?.committed &&
        !initialCommitted
      ) {
        this.runtime =
          this.activation.phase === 'building' &&
          !this.candidate &&
          !this.target?.handle.receipt.cleanupError
            ? { phase: 'unloaded', errorCode: null }
            : { phase: 'failed', errorCode };
        this.activation = {
          phase: errorCode === 'embedding-source-scope-empty' ? 'pending' : 'failed',
          errorCode,
        };
        this.publish();
      }
      if (input.action === 'unload') this.setRuntime('failed', errorCode);
      getLogger().warn({ err: error, action: input.action }, 'embedding settings operation failed');
      return { ok: false, error: errorCode, status: this.snapshot };
    }
  }
  private async fileOperation(job: (signal: AbortSignal) => Promise<void>): Promise<void> {
    const controller = new AbortController();
    this.fileOperations.add(controller);
    const pending = this.options.resources.runPhysical(
      {
        requestId: randomUUID(),
        resource: 'download',
        priority: 'foreground',
        signal: controller.signal,
      },
      job,
    );
    this.fileSettlements.add(pending);
    try {
      await pending;
    } finally {
      this.fileOperations.delete(controller);
      this.fileSettlements.delete(pending);
    }
  }
  private async prepare(
    revision: string,
    signal: AbortSignal,
    purpose: EmbeddingActivationPurpose,
    capture?: EmbeddingGlobalIndexCapture,
    scope?: string,
  ): Promise<void> {
    let prepared: typeof this.candidate;
    let transition: TargetTransition | undefined;
    let next: VectorIntegrationOwner | undefined;
    const epoch = this.operationEpoch;
    const publishedOwner = this.options.publishedVectorOwner();
    try {
      this.assertCurrent(revision);
      signal.throwIfAborted();
      capture?.assertCurrent();
      const selected = this.selection;
      let provider;
      let decodeImage: VectorIntegrationOwner['decodeImage'];
      let embedDocumentParseRegion: DocumentParseRegionEmbeddingPort | undefined;
      let embedGlobalMaterial: GlobalMaterialEmbeddingPort | undefined;
      if (selected.backend === 'local') {
        await this.closeRerankRuntime();
        if (!this.snapshot.catalog.supported)
          throw codedError('Unqualified platform', 'unavailable');
        const modelDirectory = await this.artifacts.getVerifiedDirectory();
        this.assertCurrent(revision);
        signal.throwIfAborted();
        const owner = createTrustedEmbeddingOwner({
          workerEntry: this.options.workerEntry,
          runtimeDirectory: this.options.runtimeDirectory,
          modelDirectory,
          ...this.optionalWorkerRoots(),
          resources: this.options.resources,
          utility: this.options.utility,
          dimension: 768,
          selectionRevision: revision,
        });
        let closing: Promise<void> | undefined;
        let opening = true;
        prepared = {
          owner,
          async interruptOpening() {
            if (opening) await (closing ??= owner.retireFailed());
          },
          async unload() {
            if (closing) {
              await closing;
              return;
            }
            if (!owner.residency || owner.residency.broker.settled) return;
            await (closing ??= owner.shutdown());
          },
        };
        this.candidate = prepared;
        let residency: EmbeddingResidency;
        try {
          residency = await owner.open();
        } finally {
          opening = false;
        }
        this.assertCurrent(revision);
        signal.throwIfAborted();
        const requestId = randomUUID();
        await residency.load({
          projectId: 'settings',
          requestId,
          logicalQueryId: requestId,
          indexGeneration: 'settings-load',
          selectionRevision: revision,
          priority: 'foreground',
          signal,
        });
        this.assertCurrent(revision);
        signal.throwIfAborted();
        if (residency.runtime.state !== 'ready' || !residency.runtime.descriptor.observedRuntime)
          throw codedError('Runtime did not qualify', 'fresh-process-required');
        provider = wrapEmbeddingProviderWithIdleActivity(residency.provider, this.idleController);
        decodeImage = wrapDecodeImageWithIdleActivity(
          residency.decodeImage.bind(residency),
          this.idleController,
        );
        embedDocumentParseRegion = wrapDocumentParseRegionPortWithIdleActivity(
          createDocumentParseRegionEmbeddingPort(residency),
          this.idleController,
        );
        embedGlobalMaterial = provider.embed.bind(provider);
      } else {
        assertEmbeddingLoadAllowed(selected.model, scope);
        // Explicit Load/connect observes the actual endpoint dimension; no Gemma or stored-index default.
        const probeSignal = AbortSignal.any([
          signal,
          AbortSignal.timeout(REMOTE_EMBEDDING_REQUEST_TIMEOUT_MS),
        ]);
        const response = await generateEmbeddings(
          selected.model,
          { input: ['Closure embedding dimension check'] },
          { signal: probeSignal, callId: randomUUID(), taskType: 'kb-index-embed' },
        );
        this.assertCurrent(revision);
        probeSignal.throwIfAborted();
        if (response.embeddings.length !== 1 || !response.embeddings[0]?.length)
          throw codedError('Invalid dimension response', 'invalid-vector');
        const dimension = response.embeddings[0].length;
        validateVector(response.embeddings[0], dimension);
        provider = createRemoteEmbeddingProvider({
          model: selected.model,
          selectionRevision: revision,
          dimension,
          assertCurrent: () => {
            if (next) this.assertOwnerCurrent(next, selected, signal, epoch, prepared);
            else {
              signal.throwIfAborted();
              this.assertCurrent(revision);
            }
          },
        });
      }
      this.assertCurrent(revision);
      signal.throwIfAborted();
      const candidate = prepared;
      const owner: VectorIntegrationOwner = {
        directory: this.options.vectorDirectory,
        provider,
        selectionRevision: revision,
        documentParseIndexRead: this.options.documentParseIndexRead,
        indexDocumentParseArtifact: this.options.indexDocumentParseArtifact,
        assertCurrent: () => {
          this.assertOwnerCurrent(owner, selected, signal, epoch, prepared);
        },
        unload: candidate ? () => candidate.unload() : async () => {},
        resources: this.options.resources,
        ...(decodeImage ? { decodeImage } : {}),
        ...(embedDocumentParseRegion ? { embedDocumentParseRegion } : {}),
        ...(embedGlobalMaterial ? { embedGlobalMaterial } : {}),
      };
      next = owner;
      this.candidateVector = owner;
      this.activation = { phase: 'building', errorCode: null };
      this.setRuntime('ready', null);
      const assertPreparationCurrent = () => {
        this.assertCurrent(revision);
        signal.throwIfAborted();
        if (epoch !== this.operationEpoch)
          throw codedError('Embedding action superseded', 'selection-changed');
        capture?.assertCurrent();
        owner.assertCurrent();
      };
      assertPreparationCurrent();
      // A refusal keeps the candidate with Main. Even a late returned handle
      // transfers its exact old owner before cancellation/currentness is checked.
      const result = await this.options.prepareVector(owner, signal, purpose, capture);
      if (result.kind === 'native-cleanup') {
        // A failed admission/early action may still hold real native resources.
        // Transfer that exact obligation before checking late cancellation.
        this.nativeCleanup = {
          owner,
          epoch,
          publishedOwner,
          cleanup: result.cleanup,
          revoked: false,
        };
        if (this.candidate === candidate) this.candidate = undefined;
        this.publish();
        throw result.cleanup.error;
      }
      if (result.kind === 'initial-provider') {
        // The production wrapper returned only after the real synchronous first
        // install. This is provider publication, never a fabricated generation receipt.
        this.initialInstallations.set(result.owner, epoch);
        this.activeOwner = this.options.publishedVectorOwner();
        this.local = this.activeOwner === owner ? candidate?.owner : undefined;
        if (this.activeOwner) this.watchActiveLocalBroker(this.activeOwner, this.local);
        if (this.candidate === candidate) this.candidate = undefined;
        if (this.candidateVector === owner) this.candidateVector = undefined;
        if (
          this.activeOwner === owner &&
          !signal.aborted &&
          this.selection.fingerprint === selected.fingerprint
        ) {
          this.runtime = { phase: 'ready', errorCode: null };
          this.activation = { phase: 'provider-active', errorCode: null };
        }
        assertPreparationCurrent();
        if (selected.backend === 'local') this.idleController.touch();
        this.publish();
        return;
      }
      const handle = result.handle;
      // Keep a late cancelled handle's ready rejection observed while disposing it.
      // The original promise is still awaited below for current preparation.
      void handle.ready.catch(() => {});
      transition = {
        owner,
        handle,
        selection: selected,
        local: candidate,
        signal,
        committed: false,
        closeNativeAction: result.closeNativeAction,
      };
      this.target = transition;
      if (this.candidate === candidate) this.candidate = undefined;
      assertPreparationCurrent();
      await handle.ready;
      assertPreparationCurrent();
      await handle.activate();
      this.observePublication(transition);
      assertPreparationCurrent();
      if (!transition.committed) throw new Error('vector-generation/activation-not-committed');
      if (this.candidateVector === owner) this.candidateVector = undefined;
      if (selected.backend === 'local') this.idleController.touch();
      this.publish();
    } catch (error) {
      if (next && this.nativeCleanup?.owner === next && this.nativeCleanup.epoch === epoch) {
        this.publish();
        throw error;
      }
      if (next && this.initialInstallations.has(next)) {
        // Keep the actual initial install fact even if a later owner is current.
        this.activeOwner = this.options.publishedVectorOwner();
        this.publish();
        throw error;
      }
      if (transition) {
        this.observePublication(transition);
        if (transition.committed) {
          // Historical commit wins over rejection, late desired change and a later
          // different current pointer. Main no longer has disposal authority.
          if (this.candidateVector === transition.owner) this.candidateVector = undefined;
          this.publish();
          throw error;
        }
      }
      try {
        if (transition) await this.disposeTransition(transition);
        else await prepared?.unload();
      } catch (physicalError) {
        throw new AggregateError([error, physicalError], 'Embedding candidate cleanup failed', {
          cause: physicalError,
        });
      }
      if (transition && this.target === transition) this.target = undefined;
      if (this.candidate === prepared) this.candidate = undefined;
      if (this.candidateVector === next) this.candidateVector = undefined;
      throw error;
    }
  }
  stopAdmission(): void {
    this.stopped = true;
    this.idleController.dispose();
    this.loadAbort?.abort(codedError('Application shutdown', 'selection-changed'));
    for (const operation of this.fileOperations) operation.abort(new Error('Application shutdown'));
    stopVectorIntegrationAdmission();
  }
  async prepareQuit(): Promise<void> {
    this.idleController.dispose();
    const retained = this.nativeCleanup;
    this.stopAdmission();
    if (retained) await this.reconcileNativeCleanup();
    await this.candidate?.interruptOpening();
    await this.closeRerankRuntime();
    const operation = this.artifacts.snapshot.operationId;
    if (operation) await this.artifacts.cancel(operation);
    await Promise.allSettled([...this.fileSettlements]);
    // Transferred targets (and any committed OLD-exit await) are joined by
    // closeVectorIntegration. Waiting for them here can deadlock that owner.
    if (!this.target) {
      if (this.preparing) await Promise.allSettled([this.preparing]);
      if (this.nativeCleanup) throw this.nativeCleanup.failure ?? this.nativeCleanup.cleanup.error;
      await this.closeCandidate();
    }
  }
  async finishQuit(): Promise<void> {
    await this.closeRerankRuntime();
    if (this.preparing) await Promise.allSettled([this.preparing]);
    if (this.retiring) await Promise.allSettled([this.retiring]);
    if (this.nativeCleanup) throw this.nativeCleanup.failure ?? this.nativeCleanup.cleanup.error;
    this.options.resources.seal();
    await this.options.resources.drain();
  }
}
