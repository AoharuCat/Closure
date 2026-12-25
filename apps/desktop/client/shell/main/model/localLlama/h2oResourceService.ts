import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, existsSync, lstatSync } from 'node:fs';
import { lstat, mkdir, open, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { BrowserWindow } from 'electron';
import {
  DEFAULT_DECISION_ROUTING_CONFIG,
  MANAGED_LOCAL_DECISION_KEY_ID,
  OPTIONAL_FALLBACK_DECISION_STAGES,
  RECOMMENDED_LOCAL_DECISION_DISPLAY_NAME,
  RECOMMENDED_LOCAL_DECISION_MODEL_ID,
  decisionRoutingConfigSchema,
  enhancedGenerationConfigSchema,
  foldPathForDenyOrKey,
  localLlamaActionResultSchema,
  localLlamaBindOptionsSchema,
  localLlamaDownloadProgressSchema,
  localLlamaResourceStatusSchema,
  type ApiKeyEntry,
  type DecisionRoutingConfig,
  type DiscoveredModel,
  type LocalLlamaActionResult,
  type LocalLlamaBindOptions,
  type LocalLlamaDownloadKind,
  type LocalLlamaDownloadProgress,
  type LocalLlamaResourceState,
  type LocalLlamaResourceStatus,
  type ModelConfig,
} from '@closure/shared-contracts';
import { getLogger } from '@closure/shell-core/logger';
import { resolveSystemFetch } from '@closure/shell-core/net/systemFetch';
import { assertPublicHttpUrl } from '@closure/shell-core/research/netGuard';
import type { LocalResources } from '@closure/shell-core/core/localResources';
import { LocalLlamaError } from '@closure/shell-core/model/localLlama/catalog';
import {
  CLOSURE_H2O_GGUF_URL_ENV,
  H2O_CATALOG_PRESET,
  resolveH2oCatalogPreset,
  resolveH2oDownloadUrls,
  resolveH2oExpectedSha256,
  type H2oCatalogPreset,
} from '@closure/shell-core/model/localLlama/h2oCatalogPreset';
import { expandLinuxCaseInsensitiveFilters } from '@closure/shell-core/ipc/linuxDialogFilters';
import {
  H2O_MAX_REDIRECT_HOPS,
  H2O_TRUSTED_DOWNLOAD_DOMAINS,
  MAX_H2O_GGUF_BYTES,
  downloadH2oToPartWithRangeResume,
  isGgufMagicHeader,
  shouldDeleteH2oPartOnError,
  writeFullBufferAt,
} from './h2oRangeDownload';
export { H2O_MAX_REDIRECT_HOPS, H2O_TRUSTED_DOWNLOAD_DOMAINS, MAX_H2O_GGUF_BYTES };
import {
  OFFICIAL_LLAMA_RUNTIME_WIN32_X64,
  downloadLlamaRuntime,
  type DownloadLlamaRuntimeOptions,
  type DownloadLlamaRuntimeResult,
} from './llamaRuntimeDownloader';
import type {
  LocalLlamaDecisionBinding,
  LocalLlamaDecisionRuntime,
  LocalLlamaOwner,
  LocalLlamaRegistration,
} from './owner';
import { createProductionLocalLlama, probeInstalledLocalLlamaRuntime } from './production';
import { IMPORTED_GGUF_METADATA_FILENAME } from './resources';

/** Default idle duration (10 minutes) before auto-unloading H2O-Lightning-4B to free RAM/VRAM. */
export const DEFAULT_H2O_IDLE_UNLOAD_MS = 10 * 60 * 1000;

export interface H2oColdStartReady {
  readonly runtime: LocalLlamaDecisionRuntime;
  readonly registration: LocalLlamaRegistration;
}

export type H2oColdStartDecisionRuntime = LocalLlamaDecisionRuntime & {
  getRegistration(): LocalLlamaRegistration | undefined;
  ensureLoadedForCall(signal?: AbortSignal): Promise<H2oColdStartReady | undefined>;
};

export interface H2oConfigPort {
  readModelConfig(): ModelConfig;
  writeModelConfig(next: ModelConfig): void | Promise<void>;
}

export type H2oOwnerHandle = Pick<
  LocalLlamaOwner,
  'open' | 'close' | 'assertSelection' | 'runDecision'
> & {
  isAlive?: () => boolean;
  onSettled?: (listener: () => void) => () => void;
};

export type H2oOwnerAcquisition =
  { supplied: true; owner: H2oOwnerHandle } | { supplied: false; reason: string };

export type AcquireLocalLlamaOwner = (
  signal?: AbortSignal,
) => Promise<H2oOwnerAcquisition> | H2oOwnerAcquisition;

export interface H2oResourceServiceOptions {
  readonly modelsDir: string;
  readonly runtimeBaseDir?: string;
  readonly configPort?: H2oConfigPort;
  readonly acquireOwner?: AcquireLocalLlamaOwner;
  readonly localResources?: LocalResources;
  readonly downloadUrl?: string;
  readonly expectedSha256?: string;
  readonly expectedBytes?: number;
  readonly maxDownloadBytes?: number;
  readonly defaultPort?: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly fetchImpl?: typeof fetch;
  readonly urlGuard?: typeof assertPublicHttpUrl;
  readonly progressThrottleMs?: number;
  readonly now?: () => number;
  readonly probeServerAvailable?: () => boolean | null | Promise<boolean | null>;
  readonly autoEnableWhenUnconfigured?: boolean;
  readonly pickGgufFile?: () => Promise<string | null> | string | null;
  readonly downloadRuntimeImpl?: (
    options: DownloadLlamaRuntimeOptions,
  ) => Promise<DownloadLlamaRuntimeResult>;
  /**
   * Idle auto-unload timeout in milliseconds (default: 600,000 ms / 10 minutes).
   * Pass `0` or `Infinity` to disable idle auto-unload.
   */
  readonly idleUnloadMs?: number;
  /**
   * Optional startup crash-recovery hook (e.g. `reclaimStaleLocalLlamaLease`)
   * awaited once before spawning a new managed `llama-server`.
   */
  readonly reclaimStaleLease?: () => Promise<unknown>;
}

interface ActiveDownloadState {
  readonly operationId: string;
  readonly kind: LocalLlamaDownloadKind;
  readonly controller: AbortController;
  receivedBytes: number;
  totalBytes: number | null;
  cancelled: boolean;
  readonly done: Promise<void>;
  readonly settle: () => void;
}

function parseEndpointPort(endpoint: string): number | null {
  if (!URL.canParse(endpoint)) return null;
  const parsed = new URL(endpoint);
  if (!parsed.port) return null;
  const numeric = Number(parsed.port);
  return Number.isSafeInteger(numeric) && numeric > 0 ? numeric : null;
}

function formatErrorMessage(error: unknown): string {
  if (error instanceof LocalLlamaError) {
    return error.message;
  }
  if (error instanceof Error && error.message.trim().length > 0) {
    const base = error.message.trim();
    const cause = (error as Error & { cause?: unknown }).cause;
    if (cause && typeof cause === 'object') {
      const code =
        'code' in cause && typeof (cause as { code?: unknown }).code === 'string'
          ? (cause as { code: string }).code.trim()
          : '';
      const causeMsg =
        cause instanceof Error && cause.message.trim().length > 0 ? cause.message.trim() : '';
      const detail = code || causeMsg;
      if (detail && !base.includes(detail)) {
        return `${base} (${detail})`;
      }
    }
    return base;
  }
  return 'local-llama-operation-failed';
}

function sameFilePath(a: string, b: string): boolean {
  return foldPathForDenyOrKey(path.resolve(a)) === foldPathForDenyOrKey(path.resolve(b));
}

async function waitWithAbortSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason ?? new LocalLlamaError('loading-cancelled'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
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

/**
 * Resource lifecycle, on-demand GGUF download, runtime supervision, and one-click
 * ModelConfig binding for `H2O-Lightning-4B (Q4_K_M)`.
 *
 * Strictly enforces ZERO automatic downloads and ZERO process launches during
 * construction and `getStatus()` inspection.
 */
export class H2oResourceService {
  private readonly modelsDir: string;
  private readonly runtimeBaseDir: string;
  private readonly preset: H2oCatalogPreset;
  private readonly env: NodeJS.ProcessEnv;
  private readonly fetchImpl: typeof fetch;
  private readonly hasCustomFetchImpl: boolean;
  private readonly maxDownloadBytes: number;
  private readonly progressThrottleMs: number;
  private readonly now: () => number;
  private readonly acquireOwner: AcquireLocalLlamaOwner;
  private readonly autoEnableWhenUnconfigured: boolean;
  private readonly idleUnloadMs: number;
  private readonly progressListeners = new Set<(progress: LocalLlamaDownloadProgress) => void>();

  private activeDownload?: ActiveDownloadState;
  private phase: 'idle' | 'loading' | 'unloading' = 'idle';
  private loadingController?: AbortController;
  private activeLifecycleOp?: Promise<void>;
  private activeOwner?: H2oOwnerHandle;
  private activeOwnerUnsubscribe?: () => void;
  private activeRegistration?: LocalLlamaRegistration;
  private observedServerAvailable: boolean | null = null;
  private lastError?: string;
  private closed = false;
  private closingPromise?: Promise<void>;
  private lastActivityAtMs: number | null = null;
  private inFlightDecisions = 0;
  private idleTimer?: ReturnType<typeof setTimeout>;
  private startupReclaimPromise?: Promise<void>;
  private coldStartFlight?: {
    readonly promise: Promise<
      { owner: H2oOwnerHandle; registration: LocalLlamaRegistration } | undefined
    >;
    waiters: number;
    ownedLoad: boolean;
  };
  private trackedRuntimeCache?: {
    readonly owner: H2oOwnerHandle;
    readonly runtime: LocalLlamaDecisionRuntime;
  };
  private coldStartRuntimeFacade?: H2oColdStartDecisionRuntime;

  constructor(private readonly options: H2oResourceServiceOptions) {
    if (!options.modelsDir || !options.modelsDir.trim()) {
      throw new LocalLlamaError('models-dir-required');
    }
    this.modelsDir = path.resolve(options.modelsDir);
    this.runtimeBaseDir = path.resolve(options.runtimeBaseDir ?? path.dirname(this.modelsDir));
    this.env = options.env ?? process.env;
    this.preset = resolveH2oCatalogPreset({
      downloadUrl: options.downloadUrl,
      expectedSha256: options.expectedSha256,
      expectedBytes: options.expectedBytes,
      defaultPort: options.defaultPort,
      env: this.env,
    });
    this.fetchImpl = resolveSystemFetch(options.fetchImpl);
    this.hasCustomFetchImpl = Boolean(options.fetchImpl);
    this.maxDownloadBytes =
      options.maxDownloadBytes !== undefined &&
      Number.isSafeInteger(options.maxDownloadBytes) &&
      options.maxDownloadBytes > 0
        ? options.maxDownloadBytes
        : MAX_H2O_GGUF_BYTES;
    this.progressThrottleMs = Math.max(0, options.progressThrottleMs ?? 100);
    this.now = options.now ?? (() => Date.now());
    this.autoEnableWhenUnconfigured = options.autoEnableWhenUnconfigured === true;
    if (options.idleUnloadMs === undefined) {
      this.idleUnloadMs = DEFAULT_H2O_IDLE_UNLOAD_MS;
    } else if (options.idleUnloadMs === 0 || options.idleUnloadMs === Infinity) {
      this.idleUnloadMs = 0;
    } else if (Number.isFinite(options.idleUnloadMs) && options.idleUnloadMs > 0) {
      this.idleUnloadMs = Math.max(1, Math.floor(options.idleUnloadMs));
    } else {
      this.idleUnloadMs = DEFAULT_H2O_IDLE_UNLOAD_MS;
    }
    this.acquireOwner =
      options.acquireOwner ??
      (options.localResources
        ? (signal) => createProductionLocalLlama(options.localResources!, signal)
        : () => ({ supplied: false, reason: 'llama-runtime-not-bundled' }));
    if (options.reclaimStaleLease) {
      this.startupReclaimPromise = Promise.resolve()
        .then(() => options.reclaimStaleLease!())
        .then(
          () => undefined,
          (error) => {
            getLogger().warn({ err: error }, 'local-llama startup stale lease reclaim failed');
          },
        );
    }
    if (this.autoEnableWhenUnconfigured) {
      void this.restoreAutoBindingsOnStartup();
    }
  }

  /** Returns true while a weights download, import, or runtime download is in progress. */
  isDownloadActive(): boolean {
    return Boolean(this.activeDownload);
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== undefined) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
  }

  private armIdleTimer(): void {
    this.clearIdleTimer();
    if (
      this.idleUnloadMs <= 0 ||
      this.closed ||
      !this.activeOwner ||
      this.phase !== 'idle' ||
      this.inFlightDecisions > 0
    ) {
      return;
    }
    const last = this.lastActivityAtMs ?? this.now();
    const elapsed = Math.max(0, this.now() - last);
    const delayMs = Math.max(1, this.idleUnloadMs - elapsed);
    const timer = setTimeout(() => {
      this.idleTimer = undefined;
      this.handleIdleTimeout();
    }, delayMs);
    (timer as { unref?: () => void }).unref?.();
    this.idleTimer = timer;
  }

  private handleIdleTimeout(): void {
    if (
      this.idleUnloadMs <= 0 ||
      this.closed ||
      !this.activeOwner ||
      this.phase !== 'idle' ||
      this.activeDownload
    ) {
      return;
    }
    // Never interrupt an active inference request; the last in-flight request re-arms on settle.
    if (this.inFlightDecisions > 0) {
      return;
    }
    const elapsed = this.now() - (this.lastActivityAtMs ?? 0);
    if (elapsed < this.idleUnloadMs) {
      this.armIdleTimer();
      return;
    }
    getLogger().info(
      { idleUnloadMs: this.idleUnloadMs },
      'H2O-Lightning-4B idle timeout elapsed; unloading to release memory/VRAM',
    );
    void this.unload().catch((error) => {
      getLogger().warn({ err: error }, 'H2O-Lightning-4B idle auto-unload failed');
    });
  }

  private recordActivity(): void {
    this.lastActivityAtMs = this.now();
    if (this.inFlightDecisions === 0) {
      this.armIdleTimer();
    }
  }

  private isOwnerAlive(owner: H2oOwnerHandle | undefined): boolean {
    return Boolean(owner && (!owner.isAlive || owner.isAlive()));
  }
  private clearActiveOwnerState(expected?: H2oOwnerHandle): void {
    if (expected && this.activeOwner !== expected) return;
    this.activeOwnerUnsubscribe?.();
    this.activeOwnerUnsubscribe = undefined;
    this.activeOwner = undefined;
    this.activeRegistration = undefined;
    this.trackedRuntimeCache = undefined;
    this.clearIdleTimer();
    this.lastActivityAtMs = null;
  }
  private reconcileOwnerLiveness(): void {
    if (this.activeOwner && !this.isOwnerAlive(this.activeOwner))
      this.clearActiveOwnerState(this.activeOwner);
  }

  private executeTrackedDecision<T>(
    owner: H2oOwnerHandle,
    binding: LocalLlamaDecisionBinding,
    signal: AbortSignal,
    physical: (
      ownedSignal: AbortSignal,
      privateHeaders: Readonly<Record<string, string>>,
      liveEndpoint?: string,
    ) => Promise<T>,
  ): Promise<T> {
    this.inFlightDecisions += 1;
    this.lastActivityAtMs = this.now();
    this.clearIdleTimer();
    return Promise.resolve()
      .then(() => owner.runDecision(binding, signal, physical))
      .finally(() => {
        this.inFlightDecisions = Math.max(0, this.inFlightDecisions - 1);
        this.reconcileOwnerLiveness();
        this.lastActivityAtMs = this.now();
        if (
          this.inFlightDecisions === 0 &&
          this.activeOwner === owner &&
          this.phase === 'idle' &&
          !this.closed
        ) {
          this.armIdleTimer();
        }
      });
  }

  private hasWeightsFileSync(): boolean {
    try {
      const stat = lstatSync(this.weightsFilePath);
      return stat.isFile() && !stat.isSymbolicLink() && stat.size > 0;
    } catch {
      return false;
    }
  }

  private canColdStartSync(): boolean {
    this.reconcileOwnerLiveness();
    if (this.closed || this.activeDownload) return false;
    if (this.activeOwner && this.activeRegistration && this.phase === 'idle') return true;
    if (this.observedServerAvailable === false) return false;
    if (!this.hasWeightsFileSync()) return false;
    if (this.options.localResources && !this.options.acquireOwner) {
      return probeInstalledLocalLlamaRuntime(this.runtimeBaseDir);
    }
    return Boolean(this.options.acquireOwner);
  }

  private assertStandbySelection(binding: LocalLlamaDecisionBinding): void {
    if (this.closed) {
      throw new LocalLlamaError('runtime-unavailable');
    }
    if (!this.canColdStartSync() && this.phase !== 'loading' && this.phase !== 'unloading') {
      throw new LocalLlamaError('runtime-unavailable');
    }
    const wanted = binding.llama;
    const compat = this.preset.llamaCompatibility;
    if (
      binding.endpoint !== this.preset.defaultEndpoint ||
      wanted.modelId !== this.preset.modelId ||
      wanted.serverRevision !== compat.serverRevision ||
      wanted.maxChoices > compat.maxChoices ||
      wanted.questionTypes.some((type) => !compat.questionTypes.includes(type)) ||
      (wanted.imageMimeTypes && wanted.imageMimeTypes.length > 0)
    ) {
      throw new LocalLlamaError('selection-binding');
    }
  }

  /**
   * Returns an activity-tracked wrapper around the currently loaded H2O owner so
   * every inference call keeps the 10-minute idle timer paused while in flight
   * and renews it upon completion.
   */
  getTrackedDecisionRuntime(): LocalLlamaDecisionRuntime | undefined {
    this.reconcileOwnerLiveness();
    if (this.closed || this.phase !== 'idle' || !this.activeOwner || !this.activeRegistration) {
      return undefined;
    }
    const owner = this.activeOwner;
    if (this.trackedRuntimeCache?.owner === owner) {
      return this.trackedRuntimeCache.runtime;
    }
    const runtime: LocalLlamaDecisionRuntime = {
      getRegistration: () => this.getActiveRegistration(),
      assertSelection: (binding) => owner.assertSelection(binding),
      runDecision: (binding, signal, physical) =>
        this.executeTrackedDecision(owner, binding, signal, physical),
    };
    this.trackedRuntimeCache = { owner, runtime };
    return runtime;
  }

  /**
   * Ensures H2O-Lightning-4B is loaded before serving a decision call.
   *
   * When H2O is in `ready` standby (after B1 boot, 10-minute idle auto-unload,
   * or manual VRAM unload), transparently cold-starts `llama-server` with
   * single-flight concurrency deduplication across simultaneous callers.
   */
  async ensureLoadedForCall(signal?: AbortSignal): Promise<H2oColdStartReady | undefined> {
    if (signal?.aborted) {
      throw signal.reason ?? new LocalLlamaError('loading-cancelled');
    }
    this.reconcileOwnerLiveness();
    if (this.closed || this.activeDownload) {
      return undefined;
    }
    if (this.phase === 'idle' && this.activeOwner && this.activeRegistration) {
      this.recordActivity();
      const runtime = this.getTrackedDecisionRuntime();
      if (!runtime) return undefined;
      return {
        runtime,
        registration: structuredClone(this.activeRegistration),
      };
    }
    let flight = this.coldStartFlight;
    if (!flight) {
      const nextFlightRef: { current?: NonNullable<H2oResourceService['coldStartFlight']> } = {};
      const promise = (async (): Promise<
        { owner: H2oOwnerHandle; registration: LocalLlamaRegistration } | undefined
      > => {
        try {
          while (this.activeLifecycleOp && !this.closed) {
            await this.activeLifecycleOp.catch(() => {});
            if (this.phase === 'idle' && this.activeOwner && this.activeRegistration) {
              this.recordActivity();
              return { owner: this.activeOwner, registration: this.activeRegistration };
            }
          }
          if (this.closed || this.activeDownload) return undefined;
          const weights = await this.inspectWeightsFile();
          if (!weights.present || this.closed || this.activeDownload) return undefined;
          if (nextFlightRef.current) nextFlightRef.current.ownedLoad = true;
          const loadResult = await this.load();
          if (!loadResult.ok || !this.activeOwner || !this.activeRegistration || this.closed) {
            return undefined;
          }
          return { owner: this.activeOwner, registration: this.activeRegistration };
        } finally {
          if (nextFlightRef.current) nextFlightRef.current.ownedLoad = false;
          if (this.coldStartFlight === nextFlightRef.current) {
            this.coldStartFlight = undefined;
          }
        }
      })();
      const nextFlight: NonNullable<H2oResourceService['coldStartFlight']> = {
        waiters: 0,
        ownedLoad: false,
        promise,
      };
      nextFlightRef.current = nextFlight;
      flight = nextFlight;
      this.coldStartFlight = nextFlight;
    }

    flight.waiters += 1;
    try {
      const settled = await waitWithAbortSignal(flight.promise, signal);
      if (!settled || this.closed || this.activeOwner !== settled.owner) {
        return undefined;
      }
      this.recordActivity();
      const runtime = this.getTrackedDecisionRuntime();
      if (!runtime) return undefined;
      return {
        runtime,
        registration: structuredClone(settled.registration),
      };
    } catch (error) {
      if (
        signal?.aborted &&
        flight.ownedLoad &&
        flight.waiters <= 1 &&
        this.phase === 'loading' &&
        this.loadingController
      ) {
        this.loadingController.abort(signal.reason ?? new LocalLlamaError('loading-cancelled'));
      }
      throw error;
    } finally {
      flight.waiters = Math.max(0, flight.waiters - 1);
    }
  }

  /**
   * Returns a cold-start-capable `LocalLlamaDecisionRuntime` facade whenever H2O
   * is loaded OR in `ready` standby (weights + engine present). Native content
   * rating classifiers and TVD evaluators invoke this through Main's resolver so
   * standby H2O boots on demand without blocking app startup.
   */
  getColdStartDecisionRuntime(): H2oColdStartDecisionRuntime | undefined {
    if (!this.canColdStartSync()) {
      return undefined;
    }
    if (!this.coldStartRuntimeFacade) {
      this.coldStartRuntimeFacade = {
        getRegistration: () => this.getActiveRegistration(),
        ensureLoadedForCall: (signal?: AbortSignal) => this.ensureLoadedForCall(signal),
        assertSelection: (binding: LocalLlamaDecisionBinding) => {
          this.reconcileOwnerLiveness();
          if (
            this.activeOwner &&
            this.activeRegistration &&
            this.phase === 'idle' &&
            !this.closed
          ) {
            this.activeOwner.assertSelection(binding);
            return;
          }
          this.assertStandbySelection(binding);
        },
        runDecision: async <T>(
          binding: LocalLlamaDecisionBinding,
          signal: AbortSignal,
          physical: (
            ownedSignal: AbortSignal,
            privateHeaders: Readonly<Record<string, string>>,
            liveEndpoint?: string,
          ) => Promise<T>,
        ): Promise<T> => {
          const ready = await this.ensureLoadedForCall(signal);
          if (!ready) {
            throw new LocalLlamaError('runtime-unavailable');
          }
          return ready.runtime.runDecision(binding, signal, physical);
        },
      };
    }
    return this.coldStartRuntimeFacade;
  }

  get importedMetadataPath(): string {
    return path.join(this.modelsDir, IMPORTED_GGUF_METADATA_FILENAME);
  }

  get weightsFilePath(): string {
    return path.join(this.modelsDir, this.preset.ggufFilename);
  }

  get partFilePath(): string {
    return `${this.weightsFilePath}.part`;
  }

  /**
   * Returns the active owned decision runtime when `H2O-Lightning-4B` is loaded,
   * suitable for `setNativeLocalDecisionRuntimeResolver`.
   */
  getDecisionRuntime(): LocalLlamaDecisionRuntime | undefined {
    this.reconcileOwnerLiveness();
    if (this.closed || this.phase !== 'idle' || !this.activeOwner || !this.activeRegistration) {
      return undefined;
    }
    return this.activeOwner;
  }

  /** Returns the active owner registration metadata when loaded. */
  getActiveRegistration(): LocalLlamaRegistration | undefined {
    this.reconcileOwnerLiveness();
    if (this.closed || this.phase !== 'idle' || !this.activeOwner || !this.activeRegistration) {
      return undefined;
    }
    return structuredClone(this.activeRegistration);
  }

  subscribeProgress(listener: (progress: LocalLlamaDownloadProgress) => void): () => void {
    this.progressListeners.add(listener);
    return () => {
      this.progressListeners.delete(listener);
    };
  }

  private emitProgress(raw: LocalLlamaDownloadProgress): void {
    const parsed = Object.freeze(localLlamaDownloadProgressSchema.parse(raw));
    for (const listener of this.progressListeners) {
      try {
        listener(parsed);
      } catch (error) {
        getLogger().warn({ err: error }, 'local-llama progress listener threw');
      }
    }
  }

  private async inspectWeightsFile(): Promise<{ present: boolean; sizeBytes: number | null }> {
    try {
      const stat = await lstat(this.weightsFilePath);
      if (stat.isFile() && !stat.isSymbolicLink() && stat.size > 0) {
        return { present: true, sizeBytes: stat.size };
      }
      return { present: false, sizeBytes: null };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { present: false, sizeBytes: null };
      }
      throw error;
    }
  }

  private inspectBindings(): {
    boundAsDefaultDecision: boolean;
    boundAsClassifier: boolean;
    boundAsEvaluator: boolean;
  } {
    if (!this.options.configPort) {
      return {
        boundAsDefaultDecision: false,
        boundAsClassifier: false,
        boundAsEvaluator: false,
      };
    }
    try {
      const config = this.options.configPort.readModelConfig();
      const key = config.keys.find((item) => item.id === this.preset.keyId);
      const hasEnabledModel = Boolean(
        key?.decision &&
          key.models.some(
            (model) =>
              model.id === this.preset.modelId && model.enabled && model.capability === 'decision',
          ),
      );
      const matchesManaged = (ref: { keyId: string; modelId: string } | undefined): boolean =>
        Boolean(
          hasEnabledModel &&
            ref &&
            ref.keyId === this.preset.keyId &&
            ref.modelId === this.preset.modelId,
        );
      return {
        boundAsDefaultDecision: matchesManaged(config.decisionRouting?.defaultModel),
        boundAsClassifier: matchesManaged(config.enhancedGeneration?.classifier),
        boundAsEvaluator: matchesManaged(config.enhancedGeneration?.evaluator),
      };
    } catch (error) {
      getLogger().warn({ err: error }, 'failed to read model config for local-llama status');
      return {
        boundAsDefaultDecision: false,
        boundAsClassifier: false,
        boundAsEvaluator: false,
      };
    }
  }

  private async restoreAutoBindingsOnStartup(): Promise<void> {
    try {
      if (this.closed) return;
      const weights = await this.inspectWeightsFile();
      if (!this.closed && weights.present) {
        await this.autoBindUnconfiguredSlots();
      }
    } catch (error) {
      getLogger().warn({ err: error }, 'failed to restore H2O auto-bindings on startup');
    }
  }

  private async autoBindUnconfiguredSlots(): Promise<void> {
    const configPort = this.options.configPort;
    if (!configPort || this.closed) return;
    try {
      const current = configPort.readModelConfig();
      const needDefault = !current.decisionRouting?.defaultModel;
      const needClassifier = !current.enhancedGeneration?.classifier;
      const needEvaluator = !current.enhancedGeneration?.evaluator;
      if (!needDefault && !needClassifier && !needEvaluator) {
        return;
      }
      await this.bindDefault({
        bindDefaultDecision: needDefault,
        enableOptionalStages: !current.decisionRouting,
        bindClassifier: needClassifier,
        bindEvaluator: needEvaluator,
      });
    } catch (error) {
      getLogger().warn({ err: error }, 'failed to auto-bind unconfigured H2O decision slots');
    }
  }

  private async writeProvisionedMetadata(
    bytes: number,
    sha256: string,
    source: 'download' | 'import',
  ): Promise<void> {
    const metaPath = this.importedMetadataPath;
    const metaPart = `${metaPath}.part`;
    await writeFile(
      metaPart,
      JSON.stringify(
        {
          filename: this.preset.ggufFilename,
          bytes,
          sha256: sha256.toLowerCase(),
          source,
        },
        null,
        2,
      ),
      'utf8',
    );
    await rename(metaPart, metaPath);
  }

  private async tryAutoLoadAfterProvision(context: string): Promise<void> {
    if (this.closed) return;
    if (this.startupReclaimPromise) {
      await this.startupReclaimPromise;
    }
    this.reconcileOwnerLiveness();
    if (this.closed || (this.activeOwner && this.activeRegistration)) return;
    const loadResult = await this.load().catch((error) => {
      getLogger().warn({ err: error }, `auto-load after ${context} threw`);
      return null;
    });
    if (loadResult && !loadResult.ok) {
      getLogger().info(
        { error: loadResult.error, serverAvailable: this.observedServerAvailable },
        `auto-load after ${context} deferred`,
      );
      if (this.observedServerAvailable === false) {
        this.lastError = undefined;
      }
    }
  }

  private async resolveRuntimeAvailability(): Promise<{
    serverAvailable: boolean | null;
    externalLoopbackListening: boolean;
  }> {
    this.reconcileOwnerLiveness();
    if (this.activeOwner && this.activeRegistration) {
      return { serverAvailable: true, externalLoopbackListening: false };
    }
    if (this.observedServerAvailable === false) {
      return { serverAvailable: false, externalLoopbackListening: false };
    }
    if (this.options.probeServerAvailable) {
      try {
        const available = await this.options.probeServerAvailable();
        return {
          serverAvailable: available,
          externalLoopbackListening: Boolean(this.autoEnableWhenUnconfigured && available === true),
        };
      } catch {
        return { serverAvailable: false, externalLoopbackListening: false };
      }
    }
    if (this.options.localResources && !this.options.acquireOwner) {
      return {
        serverAvailable: probeInstalledLocalLlamaRuntime(this.runtimeBaseDir),
        externalLoopbackListening: false,
      };
    }
    if (this.observedServerAvailable !== null) {
      return { serverAvailable: this.observedServerAvailable, externalLoopbackListening: false };
    }
    return { serverAvailable: null, externalLoopbackListening: false };
  }

  private async ensureProvisionedMetadataIfMissing(signal?: AbortSignal): Promise<void> {
    if (existsSync(this.importedMetadataPath) || !existsSync(this.weightsFilePath)) {
      return;
    }
    try {
      const stat = await lstat(this.weightsFilePath);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size < 64) {
        return;
      }
      const headerHandle = await open(this.weightsFilePath, 'r');
      let validMagic = false;
      try {
        const header = Buffer.alloc(4);
        const { bytesRead } = await headerHandle.read(header, 0, 4, 0);
        validMagic = bytesRead === 4 && isGgufMagicHeader(header);
      } finally {
        await headerHandle.close();
      }
      if (!validMagic) return;

      const hash = createHash('sha256');
      for await (const chunk of createReadStream(this.weightsFilePath, { signal })) {
        hash.update(chunk);
      }
      await this.writeProvisionedMetadata(stat.size, hash.digest('hex'), 'import');
    } catch (error) {
      if (signal?.aborted) throw error;
      getLogger().warn(
        { err: error },
        'failed to backfill imported-gguf.json for existing weights',
      );
    }
  }

  /**
   * Local-only inspection of GGUF presence, active runtime, and ModelConfig bindings.
   * Performs ZERO network calls and starts ZERO processes.
   */
  async getStatus(): Promise<LocalLlamaResourceStatus> {
    this.reconcileOwnerLiveness();
    const weights = await this.inspectWeightsFile();
    const bindings = this.inspectBindings();
    const { serverAvailable, externalLoopbackListening } = await this.resolveRuntimeAvailability();
    const downloading = this.activeDownload;
    const registration = this.activeRegistration;
    const externalRuntimeActive = !this.activeOwner && externalLoopbackListening && weights.present;

    let state: LocalLlamaResourceState;
    if (downloading) {
      state = 'downloading';
    } else if (this.phase === 'loading') {
      state = 'loading';
    } else if (this.phase === 'unloading') {
      state = 'unloading';
    } else if (this.lastError) {
      state = 'error';
    } else if ((this.activeOwner && registration && weights.present) || externalRuntimeActive) {
      state = 'loaded';
    } else if (weights.present) {
      state = 'ready';
    } else {
      state = 'missing';
    }

    const activeEndpoint =
      registration?.endpoint ?? (externalRuntimeActive ? this.preset.defaultEndpoint : null);

    const parsed = localLlamaResourceStatusSchema.parse({
      state,
      modelId: this.preset.modelId,
      displayName: this.preset.displayName,
      quantization: this.preset.quantization,
      keyId: this.preset.keyId,
      serverAvailable,
      serverRevision:
        registration?.llama.serverRevision ?? this.preset.llamaCompatibility.serverRevision,
      weightsPresent: weights.present,
      weightsPath: weights.present ? this.weightsFilePath : null,
      endpoint: activeEndpoint,
      port: activeEndpoint ? parseEndpointPort(activeEndpoint) : null,
      totalBytes: downloading ? downloading.totalBytes : weights.sizeBytes,
      receivedBytes: downloading
        ? downloading.receivedBytes
        : weights.present
          ? weights.sizeBytes
          : null,
      operationId: downloading?.operationId ?? null,
      ...(downloading ? { downloadKind: downloading.kind } : {}),
      boundAsDefaultDecision: bindings.boundAsDefaultDecision,
      boundAsClassifier: bindings.boundAsClassifier,
      boundAsEvaluator: bindings.boundAsEvaluator,
      ...(this.lastError ? { error: this.lastError } : {}),
    });

    return Object.freeze(parsed);
  }

  async download(): Promise<LocalLlamaActionResult> {
    this.reconcileOwnerLiveness();
    if (this.closed) {
      return localLlamaActionResultSchema.parse({
        ok: false,
        error: 'local-llama-service-closed',
        status: await this.getStatus(),
      });
    }
    if (this.activeDownload) {
      return localLlamaActionResultSchema.parse({
        ok: false,
        error: 'download-already-in-progress',
        status: await this.getStatus(),
      });
    }
    if (this.phase !== 'idle') {
      return localLlamaActionResultSchema.parse({
        ok: false,
        error: 'local-llama-busy',
        status: await this.getStatus(),
      });
    }
    if (this.activeOwner) {
      return localLlamaActionResultSchema.parse({
        ok: false,
        error: 'cannot-download-while-loaded',
        status: await this.getStatus(),
      });
    }

    let candidateUrls: string[];
    let expectedSha256: string | undefined;
    try {
      candidateUrls = resolveH2oDownloadUrls(this.options.downloadUrl, this.env);
      expectedSha256 = resolveH2oExpectedSha256(
        this.options.expectedSha256,
        this.env,
        this.options.downloadUrl,
      );
    } catch (error) {
      this.lastError = formatErrorMessage(error);
      return localLlamaActionResultSchema.parse({
        ok: false,
        error: this.lastError,
        status: await this.getStatus(),
      });
    }

    const operationId = randomUUID();
    const controller = new AbortController();
    let settle!: () => void;
    const done = new Promise<void>((resolve) => {
      settle = resolve;
    });
    const current: ActiveDownloadState = {
      operationId,
      kind: 'weights',
      controller,
      receivedBytes: 0,
      totalBytes: this.preset.expectedBytes ?? null,
      cancelled: false,
      done,
      settle,
    };

    this.lastError = undefined;
    this.activeDownload = current;

    const partPath = this.partFilePath;
    const finalPath = this.weightsFilePath;

    try {
      await mkdir(this.modelsDir, { recursive: true });

      const startedAtMs = this.now();
      const effectiveMaxBytes =
        this.preset.expectedBytes !== undefined
          ? Math.min(this.preset.expectedBytes, this.maxDownloadBytes)
          : this.maxDownloadBytes;
      const hasExplicitOverride = Boolean(
        this.options.downloadUrl?.trim() || this.env[CLOSURE_H2O_GGUF_URL_ENV]?.trim(),
      );
      let actualSha256 = '';

      for (let attemptIdx = 0; attemptIdx < candidateUrls.length; attemptIdx++) {
        const downloadUrl = candidateUrls[attemptIdx]!;
        let lastEmitAtMs = 0;

        try {
          const verified = await downloadH2oToPartWithRangeResume({
            downloadUrl,
            partPath,
            fetchImpl: this.fetchImpl,
            hasCustomFetch: this.hasCustomFetchImpl,
            allowTestInitial: hasExplicitOverride,
            urlGuard: this.options.urlGuard,
            signal: controller.signal,
            effectiveMaxBytes,
            expectedBytes: this.preset.expectedBytes,
            expectedSha256,
            onProgress: (receivedBytes, totalBytes, force) => {
              current.receivedBytes = receivedBytes;
              current.totalBytes = totalBytes;
              const nowMs = this.now();
              if (force || nowMs - lastEmitAtMs >= this.progressThrottleMs) {
                const elapsedSec = Math.max(0.001, (nowMs - startedAtMs) / 1000);
                const speedBytesPerSec =
                  force && receivedBytes === 0 ? 0 : receivedBytes / elapsedSec;
                const percent =
                  totalBytes && totalBytes > 0
                    ? Math.min(100, Math.max(0, (receivedBytes / totalBytes) * 100))
                    : null;
                this.emitProgress({
                  operationId,
                  modelId: this.preset.modelId,
                  state: 'downloading',
                  receivedBytes,
                  totalBytes,
                  percent,
                  speedBytesPerSec,
                });
                lastEmitAtMs = nowMs;
              }
            },
          });
          current.receivedBytes = verified.bytes;
          current.totalBytes = verified.bytes;
          actualSha256 = verified.sha256;
          break;
        } catch (attemptError) {
          const wasAborted = current.cancelled || controller.signal.aborted;
          if (!wasAborted && attemptIdx + 1 < candidateUrls.length) {
            getLogger().warn(
              { err: attemptError, failedUrl: downloadUrl, nextUrl: candidateUrls[attemptIdx + 1] },
              'H2O primary mirror download failed; falling back to backup endpoint',
            );
            continue;
          }
          throw attemptError;
        }
      }

      controller.signal.throwIfAborted();
      await rename(partPath, finalPath);
      await this.writeProvisionedMetadata(current.receivedBytes, actualSha256, 'download');

      const finishedAtMs = this.now();
      const totalElapsedSec = Math.max(0.001, (finishedAtMs - startedAtMs) / 1000);
      const finalSpeed = current.receivedBytes / totalElapsedSec;

      if (this.activeDownload === current) {
        this.activeDownload = undefined;
      }
      current.settle();

      this.emitProgress({
        operationId,
        modelId: this.preset.modelId,
        state: 'downloaded',
        receivedBytes: current.receivedBytes,
        totalBytes: current.receivedBytes,
        percent: 100,
        speedBytesPerSec: finalSpeed,
      });

      if (this.autoEnableWhenUnconfigured && !this.closed) {
        await this.autoBindUnconfiguredSlots();
        await this.tryAutoLoadAfterProvision('H2O download');
      }

      return localLlamaActionResultSchema.parse({
        ok: true,
        status: await this.getStatus(),
      });
    } catch (error) {
      if (shouldDeleteH2oPartOnError(error)) {
        await rm(partPath, { force: true }).catch(() => {});
      }

      const wasCancelled = current.cancelled || controller.signal.aborted;
      const errorMessage = wasCancelled ? 'download-cancelled' : formatErrorMessage(error);
      if (!wasCancelled) {
        this.lastError = errorMessage;
        getLogger().warn({ err: error, operationId }, 'local-llama H2O GGUF download failed');
      }

      if (this.activeDownload === current) {
        this.activeDownload = undefined;
      }
      current.settle();

      if (!wasCancelled) {
        this.emitProgress({
          operationId,
          modelId: this.preset.modelId,
          state: 'error',
          receivedBytes: current.receivedBytes,
          totalBytes: current.totalBytes,
          percent: null,
          speedBytesPerSec: 0,
          error: errorMessage,
        });
      }

      return localLlamaActionResultSchema.parse({
        ok: false,
        error: errorMessage,
        status: await this.getStatus(),
      });
    } finally {
      if (this.activeDownload === current) {
        this.activeDownload = undefined;
        current.settle();
      }
    }
  }

  async downloadRuntime(): Promise<LocalLlamaActionResult> {
    this.reconcileOwnerLiveness();
    if (this.closed) {
      return localLlamaActionResultSchema.parse({
        ok: false,
        error: 'local-llama-service-closed',
        status: await this.getStatus(),
      });
    }
    if (this.activeDownload) {
      return localLlamaActionResultSchema.parse({
        ok: false,
        error: 'download-already-in-progress',
        status: await this.getStatus(),
      });
    }
    if (this.phase !== 'idle') {
      return localLlamaActionResultSchema.parse({
        ok: false,
        error: 'local-llama-busy',
        status: await this.getStatus(),
      });
    }
    if (this.activeOwner) {
      return localLlamaActionResultSchema.parse({
        ok: false,
        error: 'cannot-download-while-loaded',
        status: await this.getStatus(),
      });
    }

    const operationId = randomUUID();
    const controller = new AbortController();
    let settle!: () => void;
    const done = new Promise<void>((resolve) => {
      settle = resolve;
    });
    const expectedArchiveBytes =
      process.platform === 'win32' && process.arch === 'x64'
        ? OFFICIAL_LLAMA_RUNTIME_WIN32_X64.expectedBytes
        : null;
    const current: ActiveDownloadState = {
      operationId,
      kind: 'runtime',
      controller,
      receivedBytes: 0,
      totalBytes: expectedArchiveBytes,
      cancelled: false,
      done,
      settle,
    };

    this.lastError = undefined;
    this.activeDownload = current;

    const startedAtMs = this.now();
    let lastEmitAtMs = 0;

    try {
      this.emitProgress({
        operationId,
        modelId: this.preset.modelId,
        downloadKind: 'runtime',
        state: 'downloading',
        receivedBytes: 0,
        totalBytes: expectedArchiveBytes,
        percent: expectedArchiveBytes ? 0 : null,
        speedBytesPerSec: 0,
      });
      lastEmitAtMs = this.now();

      await this.ensureProvisionedMetadataIfMissing(controller.signal);

      const runner = this.options.downloadRuntimeImpl ?? downloadLlamaRuntime;
      const result = await runner({
        baseDir: this.runtimeBaseDir,
        modelsDir: this.modelsDir,
        port: this.preset.defaultPort,
        signal: controller.signal,
        ...(this.options.fetchImpl ? { fetchFn: this.options.fetchImpl } : {}),
        onProgress: (receivedBytes, totalBytes) => {
          current.receivedBytes = receivedBytes;
          if (totalBytes !== null && totalBytes > 0) {
            current.totalBytes = totalBytes;
          }
          const nowMs = this.now();
          if (nowMs - lastEmitAtMs >= this.progressThrottleMs) {
            const elapsedSec = Math.max(0.001, (nowMs - startedAtMs) / 1000);
            const speedBytesPerSec = receivedBytes / elapsedSec;
            const effectiveTotal = current.totalBytes;
            const percent =
              effectiveTotal && effectiveTotal > 0
                ? Math.min(100, Math.max(0, (receivedBytes / effectiveTotal) * 100))
                : null;
            this.emitProgress({
              operationId,
              modelId: this.preset.modelId,
              downloadKind: 'runtime',
              state: 'downloading',
              receivedBytes,
              totalBytes: effectiveTotal,
              percent,
              speedBytesPerSec,
            });
            lastEmitAtMs = nowMs;
          }
        },
      });

      controller.signal.throwIfAborted();

      const weights = await this.inspectWeightsFile();
      const finishedAtMs = this.now();
      const totalElapsedSec = Math.max(0.001, (finishedAtMs - startedAtMs) / 1000);
      const finalBytes = Math.max(current.receivedBytes, result.archiveBytes);
      const finalSpeed = finalBytes / totalElapsedSec;

      this.observedServerAvailable = true;
      this.lastError = undefined;
      if (this.activeDownload === current) {
        this.activeDownload = undefined;
      }
      current.settle();

      this.emitProgress({
        operationId,
        modelId: this.preset.modelId,
        downloadKind: 'runtime',
        state: weights.present ? 'ready' : 'missing',
        receivedBytes: finalBytes,
        totalBytes: finalBytes,
        percent: 100,
        speedBytesPerSec: finalSpeed,
      });

      if (this.autoEnableWhenUnconfigured && !this.closed && weights.present) {
        await this.autoBindUnconfiguredSlots();
      }

      return localLlamaActionResultSchema.parse({
        ok: true,
        status: await this.getStatus(),
      });
    } catch (error) {
      const wasCancelled = current.cancelled || controller.signal.aborted;
      const errorMessage = wasCancelled ? 'download-cancelled' : formatErrorMessage(error);
      if (!wasCancelled) {
        this.lastError = errorMessage;
        getLogger().warn({ err: error, operationId }, 'local-llama runtime download failed');
      }

      if (this.activeDownload === current) {
        this.activeDownload = undefined;
      }
      current.settle();

      if (!wasCancelled) {
        this.emitProgress({
          operationId,
          modelId: this.preset.modelId,
          downloadKind: 'runtime',
          state: 'error',
          receivedBytes: current.receivedBytes,
          totalBytes: current.totalBytes,
          percent: null,
          speedBytesPerSec: 0,
          error: errorMessage,
        });
      }

      return localLlamaActionResultSchema.parse({
        ok: false,
        error: errorMessage,
        status: await this.getStatus(),
      });
    } finally {
      if (this.activeDownload === current) {
        this.activeDownload = undefined;
        current.settle();
      }
    }
  }

  async cancelDownload(input?: { operationId?: string }): Promise<LocalLlamaActionResult> {
    const active = this.activeDownload;
    if (!active) {
      return localLlamaActionResultSchema.parse({
        ok: false,
        error: 'download-not-active',
        status: await this.getStatus(),
      });
    }
    const requestedId = input?.operationId?.trim();
    if (requestedId && requestedId !== active.operationId) {
      return localLlamaActionResultSchema.parse({
        ok: false,
        error: 'download-operation-mismatch',
        status: await this.getStatus(),
      });
    }
    active.cancelled = true;
    active.controller.abort(new LocalLlamaError('download-cancelled'));
    await active.done;
    return localLlamaActionResultSchema.parse({
      ok: true,
      status: await this.getStatus(),
    });
  }

  async load(): Promise<LocalLlamaActionResult> {
    this.reconcileOwnerLiveness();
    if (this.closed) {
      return localLlamaActionResultSchema.parse({
        ok: false,
        error: 'local-llama-service-closed',
        status: await this.getStatus(),
      });
    }
    if (this.activeOwner && this.activeRegistration && this.phase === 'idle') {
      this.recordActivity();
      return localLlamaActionResultSchema.parse({
        ok: true,
        status: await this.getStatus(),
      });
    }
    if (this.activeDownload || this.phase !== 'idle') {
      return localLlamaActionResultSchema.parse({
        ok: false,
        error: 'local-llama-busy',
        status: await this.getStatus(),
      });
    }

    const controller = new AbortController();
    this.loadingController = controller;
    this.phase = 'loading';
    this.lastError = undefined;

    let settleOp!: () => void;
    this.activeLifecycleOp = new Promise<void>((resolve) => {
      settleOp = resolve;
    });

    let acquiredOwner: H2oOwnerHandle | undefined;
    try {
      if (this.startupReclaimPromise) {
        await waitWithAbortSignal(this.startupReclaimPromise, controller.signal);
        controller.signal.throwIfAborted();
      }
      const weights = await this.inspectWeightsFile();
      controller.signal.throwIfAborted();
      if (!weights.present) {
        this.phase = 'idle';
        return localLlamaActionResultSchema.parse({
          ok: false,
          error: 'weights-missing: download H2O-Lightning-4B (Q4_K_M) GGUF weights before loading',
          status: await this.getStatus(),
        });
      }
      const acquired = await this.acquireOwner(controller.signal);
      if (!acquired.supplied) {
        this.observedServerAvailable = false;
        const message = `llama-server runtime unavailable (${acquired.reason})`;
        this.lastError = message;
        this.phase = 'idle';
        return localLlamaActionResultSchema.parse({
          ok: false,
          error: message,
          status: await this.getStatus(),
        });
      }

      this.observedServerAvailable = true;
      acquiredOwner = acquired.owner;
      const registration = await acquiredOwner.open(controller.signal);
      if (this.closed || controller.signal.aborted) {
        await acquiredOwner.close().catch(() => {});
        acquiredOwner = undefined;
        throw new LocalLlamaError('loading-cancelled');
      }

      this.activeOwnerUnsubscribe?.();
      this.activeOwner = acquiredOwner;
      this.activeRegistration = registration;
      this.activeOwnerUnsubscribe = acquiredOwner.onSettled?.(() =>
        this.clearActiveOwnerState(acquiredOwner),
      );
      if (!this.isOwnerAlive(acquiredOwner)) {
        this.clearActiveOwnerState(acquiredOwner);
        throw new LocalLlamaError('runtime-unavailable');
      }
      this.trackedRuntimeCache = undefined;
      this.lastError = undefined;
      this.phase = 'idle';
      this.recordActivity();

      return localLlamaActionResultSchema.parse({
        ok: true,
        status: await this.getStatus(),
      });
    } catch (error) {
      if (acquiredOwner && this.activeOwner !== acquiredOwner) {
        await acquiredOwner.close().catch(() => {});
      }
      if (
        error instanceof LocalLlamaError &&
        (error.code === 'manifest-missing' ||
          error.code === 'runtime-missing' ||
          error.code === 'runtime-invalid' ||
          error.code === 'unsupported-target')
      ) {
        this.observedServerAvailable = false;
      }
      const cancelled = controller.signal.aborted;
      const message = cancelled ? 'loading-cancelled' : formatErrorMessage(error);
      if (!cancelled) {
        this.lastError = message;
        getLogger().warn({ err: error }, 'local-llama H2O load failed');
      }
      this.phase = 'idle';
      return localLlamaActionResultSchema.parse({
        ok: false,
        error: message,
        status: await this.getStatus(),
      });
    } finally {
      if (this.loadingController === controller) {
        this.loadingController = undefined;
      }
      settleOp();
      this.activeLifecycleOp = undefined;
    }
  }

  async unload(): Promise<LocalLlamaActionResult> {
    if (this.phase === 'loading' && this.loadingController) {
      this.loadingController.abort(new LocalLlamaError('unloaded-during-load'));
      await this.activeLifecycleOp;
    }
    if (this.phase !== 'idle') {
      return localLlamaActionResultSchema.parse({
        ok: false,
        error: 'local-llama-busy',
        status: await this.getStatus(),
      });
    }

    this.clearIdleTimer();
    this.lastActivityAtMs = null;

    const owner = this.activeOwner;
    if (!owner) {
      this.lastError = undefined;
      return localLlamaActionResultSchema.parse({
        ok: true,
        status: await this.getStatus(),
      });
    }

    this.phase = 'unloading';
    this.activeOwnerUnsubscribe?.();
    this.activeOwnerUnsubscribe = undefined;
    this.activeOwner = undefined;
    this.activeRegistration = undefined;
    this.trackedRuntimeCache = undefined;

    let settleOp!: () => void;
    this.activeLifecycleOp = new Promise<void>((resolve) => {
      settleOp = resolve;
    });

    try {
      await owner.close();
      this.lastError = undefined;
      this.phase = 'idle';
      return localLlamaActionResultSchema.parse({
        ok: true,
        status: await this.getStatus(),
      });
    } catch (error) {
      const message = formatErrorMessage(error);
      this.lastError = message;
      this.phase = 'idle';
      return localLlamaActionResultSchema.parse({
        ok: false,
        error: message,
        status: await this.getStatus(),
      });
    } finally {
      settleOp();
      this.activeLifecycleOp = undefined;
    }
  }

  async bindDefault(options?: Partial<LocalLlamaBindOptions>): Promise<LocalLlamaActionResult> {
    if (this.closed) {
      return localLlamaActionResultSchema.parse({
        ok: false,
        error: 'local-llama-service-closed',
        status: await this.getStatus(),
      });
    }
    const configPort = this.options.configPort;
    if (!configPort) {
      return localLlamaActionResultSchema.parse({
        ok: false,
        error: 'config-port-unavailable',
        status: await this.getStatus(),
      });
    }

    let parsedOptions: LocalLlamaBindOptions;
    try {
      parsedOptions = localLlamaBindOptionsSchema.strict().parse(options ?? {});
    } catch (error) {
      return localLlamaActionResultSchema.parse({
        ok: false,
        error: formatErrorMessage(error),
        status: await this.getStatus(),
      });
    }

    try {
      const current = configPort.readModelConfig();
      const activeEndpoint = this.preset.defaultEndpoint;

      const managedModel: DiscoveredModel = {
        id: RECOMMENDED_LOCAL_DECISION_MODEL_ID,
        alias: RECOMMENDED_LOCAL_DECISION_DISPLAY_NAME,
        capability: 'decision',
        enabled: true,
      };

      const existingKey = current.keys.find((entry) => entry.id === MANAGED_LOCAL_DECISION_KEY_ID);
      const preservedDecisionModels = (existingKey?.models ?? []).filter(
        (model) =>
          model.id !== RECOMMENDED_LOCAL_DECISION_MODEL_ID &&
          model.capability === 'decision' &&
          model.extraBody === undefined,
      );

      const managedEntry: ApiKeyEntry = {
        id: MANAGED_LOCAL_DECISION_KEY_ID,
        name: H2O_CATALOG_PRESET.managedKeyName,
        protocol: 'openai-compatible',
        providerTag: 'unmoderated',
        decision: {
          backend: 'llama-systemone',
          endpoint: activeEndpoint,
        },
        ...(existingKey?.timeoutSeconds !== undefined
          ? { timeoutSeconds: existingKey.timeoutSeconds }
          : {}),
        models: [managedModel, ...preservedDecisionModels],
      };

      const existingIndex = current.keys.findIndex(
        (entry) => entry.id === MANAGED_LOCAL_DECISION_KEY_ID,
      );
      const nextKeys =
        existingIndex >= 0
          ? current.keys.map((entry, idx) => (idx === existingIndex ? managedEntry : entry))
          : [...current.keys, managedEntry];

      const modelRef = {
        keyId: MANAGED_LOCAL_DECISION_KEY_ID,
        modelId: RECOMMENDED_LOCAL_DECISION_MODEL_ID,
      };

      const baseRouting: DecisionRoutingConfig = current.decisionRouting
        ? decisionRoutingConfigSchema.parse(current.decisionRouting)
        : structuredClone(DEFAULT_DECISION_ROUTING_CONFIG);

      const nextRouting: DecisionRoutingConfig = {
        ...baseRouting,
        ...(parsedOptions.bindDefaultDecision ? { defaultModel: { ...modelRef } } : {}),
      };

      for (const stage of OPTIONAL_FALLBACK_DECISION_STAGES) {
        const existingRule = baseRouting[stage];
        if (parsedOptions.enableOptionalStages) {
          nextRouting[stage] = { ...existingRule, enabled: true };
        } else if (!current.decisionRouting) {
          nextRouting[stage] = { ...existingRule, enabled: false };
        }
      }

      let nextEnhanced = current.enhancedGeneration;
      if (
        parsedOptions.bindClassifier ||
        parsedOptions.bindEvaluator ||
        current.enhancedGeneration
      ) {
        const baseEnhanced = enhancedGenerationConfigSchema.parse(current.enhancedGeneration ?? {});
        nextEnhanced = {
          ...baseEnhanced,
          ...(parsedOptions.bindClassifier ? { classifier: { ...modelRef } } : {}),
          ...(parsedOptions.bindEvaluator ? { evaluator: { ...modelRef } } : {}),
        };
      }

      const nextConfig: ModelConfig = {
        ...current,
        keys: nextKeys,
        decisionRouting: nextRouting,
        ...(nextEnhanced !== undefined ? { enhancedGeneration: nextEnhanced } : {}),
      };

      await configPort.writeModelConfig(nextConfig);
      return localLlamaActionResultSchema.parse({
        ok: true,
        status: await this.getStatus(),
      });
    } catch (error) {
      const message = formatErrorMessage(error);
      getLogger().warn({ err: error }, 'failed to bind default H2O local decision model');
      return localLlamaActionResultSchema.parse({
        ok: false,
        error: message,
        status: await this.getStatus(),
      });
    }
  }

  async importLocalGguf(parentWindow?: BrowserWindow | null): Promise<LocalLlamaActionResult> {
    if (this.closed) {
      return localLlamaActionResultSchema.parse({
        ok: false,
        error: 'local-llama-service-closed',
        status: await this.getStatus(),
      });
    }
    if (this.activeDownload || this.phase !== 'idle') {
      return localLlamaActionResultSchema.parse({
        ok: false,
        error: 'local-llama-busy',
        status: await this.getStatus(),
      });
    }

    let pickedPath: string | null = null;
    try {
      if (this.options.pickGgufFile) {
        pickedPath = await this.options.pickGgufFile();
      } else {
        const { dialog } = await import('electron');
        const dialogOpts = {
          properties: ['openFile', 'dontAddToRecent'] as ('openFile' | 'dontAddToRecent')[],
          filters: expandLinuxCaseInsensitiveFilters([
            { name: 'GGUF Model Weights (*.gguf)', extensions: ['gguf'] },
          ]),
        };
        const result =
          parentWindow && !parentWindow.isDestroyed()
            ? await dialog.showOpenDialog(parentWindow, dialogOpts)
            : await dialog.showOpenDialog(dialogOpts);
        pickedPath = result.canceled ? null : (result.filePaths[0] ?? null);
      }
    } catch (error) {
      const message = formatErrorMessage(error);
      this.lastError = message;
      return localLlamaActionResultSchema.parse({
        ok: false,
        error: message,
        status: await this.getStatus(),
      });
    }

    if (!pickedPath || !pickedPath.trim()) {
      return localLlamaActionResultSchema.parse({
        ok: false,
        error: 'cancelled',
        status: await this.getStatus(),
      });
    }

    if (this.activeOwner) {
      const unloaded = await this.unload();
      if (!unloaded.ok) return unloaded;
    }

    const resolvedSource = path.resolve(pickedPath.trim());
    const operationId = randomUUID();
    const controller = new AbortController();
    let settle!: () => void;
    const done = new Promise<void>((resolve) => {
      settle = resolve;
    });
    const current: ActiveDownloadState = {
      operationId,
      kind: 'weights',
      controller,
      receivedBytes: 0,
      totalBytes: null,
      cancelled: false,
      done,
      settle,
    };

    this.lastError = undefined;
    this.activeDownload = current;

    const partPath = this.partFilePath;
    const finalPath = path.resolve(this.weightsFilePath);
    let outHandle: Awaited<ReturnType<typeof open>> | undefined;

    try {
      if (path.extname(resolvedSource).toLowerCase() !== '.gguf') {
        throw new LocalLlamaError('invalid-gguf-extension');
      }
      const stat = await lstat(resolvedSource);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size < 64) {
        throw new LocalLlamaError('invalid-gguf-file');
      }
      const inHeaderHandle = await open(resolvedSource, 'r');
      try {
        const header = Buffer.alloc(4);
        const { bytesRead } = await inHeaderHandle.read(header, 0, 4, 0);
        if (
          bytesRead !== 4 ||
          header[0] !== 0x47 ||
          header[1] !== 0x47 ||
          header[2] !== 0x55 ||
          header[3] !== 0x46
        ) {
          throw new LocalLlamaError('invalid-gguf-magic');
        }
      } finally {
        await inHeaderHandle.close();
      }

      await mkdir(this.modelsDir, { recursive: true });
      current.totalBytes = stat.size;
      const startedAtMs = this.now();
      let lastEmitAtMs = 0;

      const hash = createHash('sha256');
      if (sameFilePath(resolvedSource, finalPath)) {
        for await (const chunk of createReadStream(resolvedSource, { signal: controller.signal })) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          hash.update(buf);
          current.receivedBytes += buf.byteLength;
        }
      } else {
        await rm(partPath, { force: true });
        outHandle = await open(partPath, 'w');
        this.emitProgress({
          operationId,
          modelId: this.preset.modelId,
          state: 'downloading',
          receivedBytes: 0,
          totalBytes: stat.size,
          percent: 0,
          speedBytesPerSec: 0,
        });
        lastEmitAtMs = this.now();

        for await (const chunk of createReadStream(resolvedSource, { signal: controller.signal })) {
          controller.signal.throwIfAborted();
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          hash.update(buf);
          await writeFullBufferAt(outHandle, buf);
          current.receivedBytes += buf.byteLength;

          const nowMs = this.now();
          if (nowMs - lastEmitAtMs >= this.progressThrottleMs) {
            const elapsedSec = Math.max(0.001, (nowMs - startedAtMs) / 1000);
            const speedBytesPerSec = current.receivedBytes / elapsedSec;
            const percent = Math.min(100, Math.max(0, (current.receivedBytes / stat.size) * 100));
            this.emitProgress({
              operationId,
              modelId: this.preset.modelId,
              state: 'downloading',
              receivedBytes: current.receivedBytes,
              totalBytes: stat.size,
              percent,
              speedBytesPerSec,
            });
            lastEmitAtMs = nowMs;
          }
        }

        if (current.receivedBytes !== stat.size) {
          throw new LocalLlamaError('import-size-mismatch');
        }
        await outHandle.close();
        outHandle = undefined;
        await rename(partPath, finalPath);
      }

      const actualSha256 = hash.digest('hex').toLowerCase();
      await this.writeProvisionedMetadata(current.receivedBytes, actualSha256, 'import');

      if (this.activeDownload === current) {
        this.activeDownload = undefined;
      }
      current.settle();

      const elapsedSec = Math.max(0.001, (this.now() - startedAtMs) / 1000);
      this.emitProgress({
        operationId,
        modelId: this.preset.modelId,
        state: 'downloaded',
        receivedBytes: current.receivedBytes,
        totalBytes: current.receivedBytes,
        percent: 100,
        speedBytesPerSec: current.receivedBytes / elapsedSec,
      });

      await this.autoBindUnconfiguredSlots();
      if (
        (this.autoEnableWhenUnconfigured || Boolean(this.options.localResources)) &&
        !this.closed
      ) {
        await this.tryAutoLoadAfterProvision('local GGUF import');
      }

      return localLlamaActionResultSchema.parse({
        ok: true,
        status: await this.getStatus(),
      });
    } catch (error) {
      if (outHandle) {
        await outHandle.close().catch(() => {});
        outHandle = undefined;
      }
      await rm(partPath, { force: true }).catch(() => {});
      const wasCancelled = current.cancelled || controller.signal.aborted;
      const message = wasCancelled ? 'download-cancelled' : formatErrorMessage(error);
      if (!wasCancelled) {
        this.lastError = message;
        getLogger().warn({ err: error }, 'local GGUF import failed');
      }
      if (this.activeDownload === current) {
        this.activeDownload = undefined;
      }
      current.settle();
      return localLlamaActionResultSchema.parse({
        ok: false,
        error: message,
        status: await this.getStatus(),
      });
    } finally {
      if (outHandle) {
        await outHandle.close().catch(() => {});
      }
      if (this.activeDownload === current) {
        this.activeDownload = undefined;
        current.settle();
      }
    }
  }

  close(): Promise<void> {
    if (this.closingPromise) return this.closingPromise;
    this.closed = true;
    this.clearIdleTimer();
    this.lastActivityAtMs = null;
    this.trackedRuntimeCache = undefined;
    this.closingPromise = (async () => {
      if (this.activeDownload) {
        this.activeDownload.cancelled = true;
        this.activeDownload.controller.abort(new LocalLlamaError('service-closed'));
        await this.activeDownload.done;
      }
      if (this.loadingController) {
        this.loadingController.abort(new LocalLlamaError('service-closed'));
      }
      if (this.activeLifecycleOp) {
        await this.activeLifecycleOp;
      }
      const owner = this.activeOwner;
      this.activeOwnerUnsubscribe?.();
      this.activeOwnerUnsubscribe = undefined;
      this.activeOwner = undefined;
      this.activeRegistration = undefined;
      if (owner) {
        await owner.close();
      }
      this.progressListeners.clear();
    })();
    return this.closingPromise;
  }
}

export function createH2oResourceService(options: H2oResourceServiceOptions): H2oResourceService {
  const autoEnable =
    options.autoEnableWhenUnconfigured ??
    Boolean(options.localResources && options.configPort && !options.acquireOwner);
  return new H2oResourceService({
    ...options,
    autoEnableWhenUnconfigured: autoEnable,
  });
}
