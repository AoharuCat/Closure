import { randomUUID } from 'node:crypto';
import { constants, lstatSync, realpathSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { assertWithinProject } from '@closure/shell-core/core/pathGuard';
import { getLogger } from '@closure/shell-core/logger';
import {
  isMacosSystemRootSymlinkAlias,
  normalizeScopePathForCompare,
  type CaseSensitivityProbeDeps,
} from '@closure/shell-core/platform/macosPath';
import type { LocalResources } from '@closure/shell-core/core/localResources';
import {
  createOwnedWindowsProcess,
  type OwnedWindowsProcess,
} from '../runtime/ownedWindowsProcess';
import {
  createManagedDocumentParserRuntime,
  type MineruManagedLease,
  type MineruManagedRuntimePorts,
} from '@closure/media-research/research/documentParserManagedRuntime';
import {
  configureDocumentParserRuntime,
  type MineruBeforeIndex,
  type MineruPrivateResourceManifest,
  type MineruPrivateRuntimeOwner,
  type MineruRuntimeResourceRegistration,
} from '@closure/media-research/research/documentParserRuntime';
import { readDocumentParseArtifact } from '@closure/media-research/research/documentParseArtifacts';
import type { DocumentParseJob, DocumentParseJobOriginal } from '@closure/media-research/research/documentParseJob';
import type { DocumentParseNativeStore } from '@closure/media-research/research/documentParseNativeStore';
import { retainMineruMainRequestOrigin } from './researchSession';

type Tier = MineruPrivateResourceManifest['calibratedTiers'][number];
const tiers = ['flash', 'basic', 'standard', 'advanced'] as const;
export interface MineruLeaseProviderOptions {
  manifest: MineruPrivateResourceManifest;
  /** The exact finite pool from EmbeddingSettings.sharedLocalResources. */
  resources: LocalResources;
  /** Actual Main owner/fence/close qualification, never a path or hash check. */
  assertCurrent(): void;
  /** Task10's actual all-registered-owner/native-artifact barrier. This callback
   * executes retirement only after qualifying every relevant retained job. */
  quiesceForIndex<T>(endpoint: string, retire: () => Promise<T>): Promise<T>;
  port: number;
  writableRoot: string;
  /** Absolute application-bundled helper outside asar; no import.meta guessing. */
  ownedJobHelper: string;
  /** Main's preprovisioned, calibrated stack. No backend/device autodetection. */
  models: {
    relativePath: string;
    smallBackend: 'onnx' | 'torch';
    /** Explicit CPU-only release selection; absence preserves the installed stack policy. */
    onnxDevice?: 'cpu';
    vlmEngine: 'llama-cpp' | 'vllm' | 'lmdeploy' | 'mlx';
  };
  /** Only explicitly provisioned private DLL/tool directories; never global PATH. */
  runtimeSearchRelativePaths?: readonly string[];
  startupTimeoutMs?: number;
  closeTimeoutMs?: number;
  healthPollMs?: number;
  /** Idle TTL before retiring an unused local `mineru-api` worker (defaults to 5 minutes; `0` disables). */
  idleStopMs?: number;
  transport?: MineruManagedRuntimePorts['transport'];
}
export interface InstalledMineruRuntime {
  readonly owner: MineruPrivateRuntimeOwner;
  readonly ports: MineruManagedRuntimePorts;
  /** Same held handle; verifies resources before publishing local capability. */
  prepare(): Promise<void>;
  /** Synchronous intake seal. Accepted parser/native work must drain before close. */
  seal(): void;
  /** Single flight, retryable on unconfirmed cleanup. Resolves after empty proof,
   * helper exit, private-state removal and shared physical callback settlement. */
  close(): Promise<void>;
}
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
function waitFor<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  if (signal.aborted) {
    void work.catch(() => undefined);
    return Promise.reject(signal.reason);
  }
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    void work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}
function privatePath(root: string, relative: string): string {
  if (
    !relative ||
    path.isAbsolute(relative) ||
    relative.split(/[\\/]/).some((part) => !part || part === '.' || part === '..')
  ) {
    throw new Error('mineru-private-relative-path-invalid');
  }
  const file = path.join(root, relative);
  assertWithinProject(root, file);
  return file;
}

export interface MineruPrivatePathCheckDeps {
  readonly platform?: NodeJS.Platform;
  readonly lstatSyncFn?: (p: string) => { isSymbolicLink(): boolean };
  readonly realpathSyncFn?: (p: string) => string;
  readonly caseSensitivityDeps?: CaseSensitivityProbeDeps;
}

/**
 * Validates that a MinerU private root/helper path is absolute, not a symlink itself,
 * and resolves canonically — permitting macOS OS root symlink aliases (`/var` <-> `/private/var`,
 * `/tmp` <-> `/private/tmp`) while rejecting any symlink inside user or workspace directories
 * (including case-differing symlinks such as `Dir -> dir` on case-sensitive APFS volumes).
 */
export function isAllowedMineruPrivatePath(
  file: string,
  deps: MineruPrivatePathCheckDeps = {},
): boolean {
  const platform = deps.platform ?? process.platform;
  const isPosixInput = platform !== 'win32' && file.startsWith('/');
  const pathMod = isPosixInput ? path.posix : path;
  if (!pathMod.isAbsolute(file)) return false;
  const lstatFn = deps.lstatSyncFn ?? ((p: string) => lstatSync(p));
  const realpathFn = deps.realpathSyncFn ?? ((p: string) => realpathSync(p));
  if (lstatFn(file).isSymbolicLink()) return false;
  const resolved = pathMod.resolve(file);
  const canonical = realpathFn(resolved);
  if (
    normalizeScopePathForCompare(canonical, platform, deps.caseSensitivityDeps) ===
    normalizeScopePathForCompare(resolved, platform, deps.caseSensitivityDeps)
  ) {
    return true;
  }
  return isMacosSystemRootSymlinkAlias(resolved, canonical, platform);
}

/** Installs only a supplied, preprovisioned manifest after Task10's real resource
 * verification. This creates no installer, model readiness or source authority.
 * Windows only: other targets need their own qualified physical tree primitive. */
export function installMineruDocumentParserRuntime(
  options: MineruLeaseProviderOptions,
): InstalledMineruRuntime {
  if (process.platform !== 'win32') throw new Error('mineru-owned-tree-platform-unqualified');
  const assertOwnerCurrent = options.assertCurrent.bind(options),
    resources = options.resources;
  assertOwnerCurrent();
  if (typeof options.quiesceForIndex !== 'function')
    throw new Error('mineru-native-quiescence-binding-required');
  const quiesceForIndex = options.quiesceForIndex.bind(options);
  const manifest: MineruPrivateResourceManifest = Object.freeze({
    ...options.manifest,
    calibratedTiers: Object.freeze([...options.manifest.calibratedTiers]),
    resources: Object.freeze(options.manifest.resources.map((row) => Object.freeze({ ...row }))),
  });
  if (
    !manifest.calibratedTiers.length ||
    manifest.calibratedTiers.some((tier) => !tiers.includes(tier))
  ) {
    throw new Error('mineru-runtime-calibration-required');
  }
  const ceiling = [...manifest.calibratedTiers].sort(
    (a, b) => tiers.indexOf(b) - tiers.indexOf(a),
  )[0];
  if (!Number.isSafeInteger(options.port) || options.port < 1 || options.port > 65535)
    throw new Error('mineru-fixed-port-invalid');
  const port = options.port,
    endpoint = `http://127.0.0.1:${port}`;
  const python = privatePath(manifest.privateRoot, manifest.pythonRelativePath);
  const executable = privatePath(manifest.privateRoot, manifest.workerRelativePath);
  const modelRoot = privatePath(manifest.privateRoot, options.models.relativePath);
  if (
    !manifest.resources.some((row) =>
      row.relativePath
        .replaceAll('\\', '/')
        .startsWith(options.models.relativePath.replaceAll('\\', '/') + '/'),
    )
  ) {
    throw new Error('mineru-preprovisioned-models-required');
  }
  if (
    !['onnx', 'torch'].includes(options.models.smallBackend) ||
    !['llama-cpp', 'vllm', 'lmdeploy', 'mlx'].includes(options.models.vlmEngine)
  ) {
    throw new Error('mineru-calibrated-stack-required');
  }
  const smallBackend = options.models.smallBackend,
    vlmEngine = options.models.vlmEngine;
  const onnxDevice = options.models.onnxDevice;
  if (onnxDevice !== undefined && onnxDevice !== 'cpu')
    throw new Error('mineru-cpu-release-selection-invalid');
  // JSON is a YAML subset. A fresh minimal config excludes remote VLM and LLM
  // postprocessing inherited from a user's profile, while retaining actual stack.
  const config = (baseDir: string) =>
    JSON.stringify({
      model: {
        source: 'local',
        base_dir: baseDir,
        small_backend: smallBackend,
        ...(onnxDevice ? { onnx_device: onnxDevice } : {}),
        vlm: { engine: vlmEngine },
      },
      llm_aided: { features: { title_leveling: false, cross_page_table_cell_merge: false } },
    });
  const searchPaths = [
    ...new Set([
      path.dirname(python),
      path.dirname(executable),
      ...(options.runtimeSearchRelativePaths ?? []).map((relative) =>
        privatePath(manifest.privateRoot, relative),
      ),
    ]),
  ];
  for (const file of [options.writableRoot, options.ownedJobHelper]) {
    if (!isAllowedMineruPrivatePath(file)) {
      throw new Error('mineru-main-private-path-invalid');
    }
  }
  if (!lstatSync(options.writableRoot).isDirectory() || !lstatSync(options.ownedJobHelper).isFile())
    throw new Error('mineru-main-private-path-invalid');
  const stateParent = options.writableRoot,
    helper = options.ownedJobHelper;
  const closingMs = options.closeTimeoutMs ?? 15000;
  const idleStopMs = options.idleStopMs ?? 5 * 60 * 1_000;
  let sealed = false,
    physicallyClosed = false,
    indexHandoff = false,
    indexing = 0;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  const preparationAbort = new AbortController();
  let preparation: Promise<void> | undefined,
    registration: MineruRuntimeResourceRegistration | undefined;
  let entry: Reservation | undefined;
  interface Reservation {
    abort: AbortController;
    entered: boolean;
    delivered: boolean;
    stopped: boolean;
    empty: boolean;
    released: boolean;
    stateRoot?: string;
    process?: OwnedWindowsProcess;
    lease?: MineruManagedLease;
    revokeAdmission?: () => void;
    starting?: Promise<void>;
    startSettled?: boolean;
    flight?: Promise<void>;
    closing?: Promise<void>;
    releasing?: Promise<void>;
    cleanupFailure?: unknown;
    setup: ReturnType<typeof deferred<void>>;
    done: ReturnType<typeof deferred<void>>;
    hold: ReturnType<typeof deferred<void>>;
  }
  function ownerCurrent(): void {
    assertOwnerCurrent();
    if (sealed) throw new Error('mineru-provider-sealed');
  }
  function current(): void {
    ownerCurrent();
    if (indexHandoff) throw new Error('mineru-parser-phase-handoff');
  }
  async function validateResources(signal: AbortSignal): Promise<void> {
    current();
    signal.throwIfAborted();
    if (!registration) throw new Error('mineru-runtime-not-prepared');
    await registration.validateResources(signal);
    current();
    signal.throwIfAborted();
  }
  function observeClosing<T>(physical: Promise<T>): Promise<T> {
    const deadline = new AbortController();
    const timer = setTimeout(
      () =>
        deadline.abort(
          Object.assign(new Error('mineru-worker-cleanup-timeout'), { retryable: true }),
        ),
      closingMs,
    );
    // Observation may time out. The retained physical flight, handle and load
    // callback continue until positive settlement or explicit recovery.
    return waitFor(physical, deadline.signal).finally(() => clearTimeout(timer));
  }
  async function release(reservation: Reservation): Promise<void> {
    if (reservation.released) return;
    if (!reservation.stopped || !reservation.empty)
      throw new Error('mineru-release-before-tree-empty');
    reservation.revokeAdmission?.();
    reservation.releasing ??= (async () => {
      if (reservation.starting) await Promise.allSettled([reservation.starting]);
      await reservation.process?.close(); // also joins the actual helper handle
      if (reservation.stateRoot) {
        assertWithinProject(stateParent, reservation.stateRoot);
        await rm(reservation.stateRoot, { recursive: true, force: true });
      }
      reservation.released = true;
      reservation.hold.resolve();
    })().catch((error: unknown) => {
      reservation.releasing = undefined;
      throw error;
    });
    await reservation.releasing;
  }
  async function retire(reservation: Reservation): Promise<void> {
    reservation.stopped = true; // synchronously prevents any pending target launch
    reservation.revokeAdmission?.();
    reservation.abort.abort(new Error('mineru-lease-stopped'));
    reservation.closing ??= (async () => {
      await reservation.process?.stop();
      if (reservation.starting) await Promise.allSettled([reservation.starting]);
      const result = reservation.process
        ? await reservation.process.join(closingMs)
        : { empty: true };
      if (!result.empty) throw new Error('mineru-worker-tree-not-empty');
      reservation.empty = true;
      await release(reservation);
    })().catch((error: unknown) => {
      reservation.closing = undefined;
      throw error;
    });
    return reservation.closing;
  }
  const ports: MineruManagedRuntimePorts = {
    manifest,
    assertCurrent: current,
    transport: options.transport,
    startupTimeoutMs: options.startupTimeoutMs,
    closeTimeoutMs: options.closeTimeoutMs,
    healthPollMs: options.healthPollMs,
    async acquire(tier, signal) {
      current();
      signal.throwIfAborted();
      const startedAt = Date.now();
      let phase = 'prepare';
      const logStartup = (p: string, state: 'begin' | 'complete') =>
        getLogger().info(
          { phase: p, state, elapsedMs: Date.now() - startedAt, aborted: signal.aborted },
          'mineru-provider-startup',
        );
      logStartup(phase, 'begin');
      await waitFor(prepare(), signal);
      current();
      signal.throwIfAborted();
      logStartup(phase, 'complete');
      if (indexing)
        throw Object.assign(new Error('mineru-parser-index-in-progress'), { retryable: true });
      if (tier !== ceiling) throw new Error('mineru-acquire-requires-calibrated-ceiling');
      if (entry) throw new Error('mineru-physical-reservation-retained');
      const reservation: Reservation = {
        abort: new AbortController(),
        entered: false,
        delivered: false,
        stopped: false,
        empty: false,
        released: false,
        hold: deferred<void>(),
        setup: deferred<void>(),
        done: deferred<void>(),
      };
      const ready = deferred<MineruManagedLease>();
      void ready.promise.catch(() => undefined);
      entry = reservation;
      const abort = () => {
        reservation.stopped = true;
        reservation.revokeAdmission?.();
        reservation.abort.abort(signal.reason);
        // Allocation may still be in mkdir/creation. Its callback cleans itself
        // after that await; cleanup here would otherwise race unfinished setup.
        if (reservation.delivered)
          void retire(reservation).catch((error: unknown) => {
            reservation.cleanupFailure = error;
          });
      };
      signal.addEventListener('abort', abort, { once: true });
      const allocate = async () => {
        reservation.entered = true;
        try {
          current();
          reservation.abort.signal.throwIfAborted();
          const logAlloc = (p: string, state: 'begin' | 'complete') =>
            getLogger().info(
              {
                phase: p,
                state,
                elapsedMs: Date.now() - startedAt,
                aborted: reservation.abort.signal.aborted,
              },
              'mineru-provider-startup',
            );
          phase = 'state-setup';
          logAlloc(phase, 'begin');
          const root = await mkdtemp(path.join(stateParent, 'mineru-'));
          reservation.stateRoot = root;
          assertWithinProject(stateParent, root);
          const environment: Record<string, string> = {};
          for (const key of ['SystemRoot', 'WINDIR'])
            if (process.env[key]) environment[key] = process.env[key]!;
          const redirects = {
            HOME: 'home',
            USERPROFILE: 'home',
            APPDATA: 'appdata',
            LOCALAPPDATA: 'localappdata',
            TEMP: 'temp',
            TMP: 'temp',
            XDG_CACHE_HOME: 'cache',
            XDG_CONFIG_HOME: 'config',
            XDG_DATA_HOME: 'data',
            HF_HOME: 'cache/hf',
            HUGGINGFACE_HUB_CACHE: 'cache/hf/hub',
            HF_DATASETS_CACHE: 'cache/hf/datasets',
            TRANSFORMERS_CACHE: 'cache/transformers',
            TORCH_HOME: 'cache/torch',
            MODELSCOPE_CACHE: 'cache/modelscope',
            PYTHONPYCACHEPREFIX: 'cache/pycache',
            MINERU_HOME: 'mineru',
          };
          for (const [key, relative] of Object.entries(redirects)) {
            environment[key] = path.join(root, relative);
            await mkdir(environment[key], { recursive: true });
          }
          // Upstream 4.2.3 writes derived OCR graphs/locks under model.base_dir.
          // Keep inventoried application assets immutable; copy only admitted
          // model rows into this existing lease's writable, retired state.
          const writableModels = path.join(root, 'models');
          const modelPrefix = options.models.relativePath.replaceAll('\\', '/') + '/';
          phase = 'model-copy';
          logAlloc(phase, 'begin');
          for (const row of manifest.resources) {
            const name = row.relativePath.replaceAll('\\', '/');
            if (!name.startsWith(modelPrefix)) continue;
            reservation.abort.signal.throwIfAborted();
            const relative = name.slice(modelPrefix.length);
            const source = privatePath(modelRoot, relative),
              target = privatePath(writableModels, relative);
            await mkdir(path.dirname(target), { recursive: true });
            await copyFile(source, target, constants.COPYFILE_EXCL);
          }
          current();
          reservation.abort.signal.throwIfAborted();
          logAlloc(phase, 'complete');
          phase = 'configuration';
          logAlloc(phase, 'begin');
          const configuration = path.join(root, 'config.yaml');
          await writeFile(configuration, config(writableModels), { flag: 'wx' });
          Object.assign(environment, {
            PATH: searchPaths.join(path.delimiter),
            MINERU_CONFIG: configuration,
            MINERU_MODEL_SOURCE: 'local',
            MINERU_MODEL_SMALL_BACKEND: smallBackend,
            MINERU_MODEL_VLM_ENGINE: vlmEngine,
            MINERU_TELEMETRY_DISABLED: '1',
            MINERU_UPDATE_CHECK_DISABLED: '1',
            HF_HUB_OFFLINE: '1',
            TRANSFORMERS_OFFLINE: '1',
            HF_DATASETS_OFFLINE: '1',
            HF_HUB_DISABLE_TELEMETRY: '1',
            DO_NOT_TRACK: '1',
            ANONYMIZED_TELEMETRY: 'False',
            PYTHONNOUSERSITE: '1',
            PYTHONDONTWRITEBYTECODE: '1',
            PIP_NO_INDEX: '1',
            PIP_DISABLE_PIP_VERSION_CHECK: '1',
            NO_PROXY: '127.0.0.1,localhost',
          });
          current();
          reservation.abort.signal.throwIfAborted();
          phase = 'metadata-acquire';
          logAlloc(phase, 'begin');
          await validateResources(reservation.abort.signal);
          logAlloc(phase, 'complete');
          phase = 'helper-ready';
          logAlloc(phase, 'begin');
          const owned = createOwnedWindowsProcess({ python, helper, cwd: root, environment });
          reservation.process = owned;
          await waitFor(owned.ready, reservation.abort.signal);
          current();
          reservation.abort.signal.throwIfAborted();
          logAlloc(phase, 'complete');
          const lease: MineruManagedLease = {
            endpoint,
            privateStateRoot: root,
            environment: Object.freeze(environment),
            assertCurrent() {
              current();
              if (entry !== reservation || reservation.stopped || reservation.released)
                throw new Error('mineru-lease-not-current');
              reservation.abort.signal.throwIfAborted();
            },
            isRunning: () => !reservation.stopped && !reservation.released && owned.isRunning(),
            async start(input) {
              lease.assertCurrent();
              input.signal.throwIfAborted();
              if (reservation.starting) throw new Error('mineru-lease-already-started');
              const expectedArgs = [
                '--host',
                '127.0.0.1',
                '--port',
                String(port),
                '--tier',
                ceiling,
                '--upload-dir',
                path.join(root, 'uploads'),
              ];
              if (
                input.executable !== executable ||
                input.cwd !== manifest.privateRoot ||
                JSON.stringify(input.args) !== JSON.stringify(expectedArgs) ||
                input.windowsHide !== true ||
                input.shell !== false ||
                input.stdio !== 'ignore' ||
                input.offline !== true ||
                Object.keys(input.environment).length !== Object.keys(environment).length ||
                Object.entries(environment).some(([key, value]) => input.environment[key] !== value)
              )
                throw new Error('mineru-pinned-launch-mismatch');
              const signal = AbortSignal.any([input.signal, reservation.abort.signal]);
              reservation.starting = (async () => {
                phase = 'metadata-launch';
                getLogger().info(
                  {
                    phase,
                    state: 'begin',
                    elapsedMs: Date.now() - startedAt,
                    aborted: signal.aborted,
                  },
                  'mineru-provider-startup',
                );
                await validateResources(signal);
                lease.assertCurrent();
                signal.throwIfAborted();
                getLogger().info(
                  {
                    phase,
                    state: 'complete',
                    elapsedMs: Date.now() - startedAt,
                    aborted: signal.aborted,
                  },
                  'mineru-provider-startup',
                );
                const stop = () => {
                  reservation.stopped = true;
                  reservation.revokeAdmission?.();
                  void owned.stop().catch(() => undefined);
                };
                signal.addEventListener('abort', stop, { once: true });
                try {
                  phase = 'owned-start';
                  getLogger().info(
                    {
                      phase,
                      state: 'begin',
                      elapsedMs: Date.now() - startedAt,
                      aborted: signal.aborted,
                    },
                    'mineru-provider-startup',
                  );
                  await owned.start({
                    executable,
                    args: expectedArgs,
                    cwd: input.cwd,
                    environment,
                  });
                  signal.throwIfAborted();
                  lease.assertCurrent();
                  getLogger().info(
                    {
                      phase,
                      state: 'complete',
                      elapsedMs: Date.now() - startedAt,
                      aborted: signal.aborted,
                    },
                    'mineru-provider-startup',
                  );
                } finally {
                  signal.removeEventListener('abort', stop);
                }
              })()
                .catch((error: unknown) => {
                  getLogger().warn(
                    {
                      phase,
                      elapsedMs: Date.now() - startedAt,
                      aborted: signal.aborted,
                      err: error,
                    },
                    'mineru-provider-startup-failed',
                  );
                  throw error;
                })
                .finally(() => {
                  reservation.startSettled = true;
                });
              await reservation.starting;
            },
            async stop() {
              reservation.stopped = true;
              reservation.revokeAdmission?.();
              reservation.abort.abort(new Error('mineru-lease-stopped'));
              if (!reservation.released) await owned.stop();
              if (reservation.starting) await Promise.allSettled([reservation.starting]);
            },
            async join(timeoutMs) {
              if (reservation.released) return { empty: true };
              const result = await owned.join(timeoutMs);
              reservation.empty = result.empty;
              return result;
            },
            async release() {
              await release(reservation);
              await reservation.done.promise;
            },
          };
          reservation.lease = lease;
          reservation.revokeAdmission = retainMineruMainRequestOrigin(
            endpoint,
            lease.assertCurrent,
          );
          reservation.delivered = true;
          ready.resolve(lease);
          reservation.setup.resolve();
        } catch (error) {
          getLogger().warn(
            {
              phase,
              elapsedMs: Date.now() - startedAt,
              aborted: reservation.abort.signal.aborted,
              err: error,
            },
            'mineru-provider-startup-failed',
          );
          ready.reject(error);
          reservation.setup.resolve();
          // Cleanup failure retains this callback/slot for explicit close retry.
          try {
            await retire(reservation);
          } catch (failure) {
            reservation.cleanupFailure = failure;
          }
        }
        await reservation.hold.promise;
      };
      phase = 'resource-queue';
      getLogger().info(
        {
          phase,
          state: 'begin',
          elapsedMs: Date.now() - startedAt,
          aborted: reservation.abort.signal.aborted,
        },
        'mineru-provider-startup',
      );
      const flight = resources.runPhysical(
        {
          requestId: 'mineru-ceiling:' + randomUUID(),
          resource: 'load',
          priority: 'foreground',
          signal: reservation.abort.signal,
        },
        () => {
          const physical = allocate();
          void physical.then(() => queueMicrotask(() => reservation.done.resolve()));
          return physical;
        },
      );
      // runPhysical rejects its caller on abort before physical settlement. Only
      // the callback's hold may free capacity; never treat this rejection as exit.
      reservation.flight = flight.catch((error: unknown) => {
        ready.reject(error);
        if (!reservation.entered) {
          getLogger().warn(
            {
              phase,
              elapsedMs: Date.now() - startedAt,
              aborted: reservation.abort.signal.aborted,
              err: error,
            },
            'mineru-provider-resource-flight-failed',
          );
          reservation.released = true;
          reservation.hold.resolve();
          reservation.done.resolve();
        }
      });
      void reservation.done.promise.then(() => {
        signal.removeEventListener('abort', abort);
        if (entry === reservation) entry = undefined;
      });
      return waitFor(ready.promise, signal);
    },
  };
  let managed = createManagedDocumentParserRuntime(ports);
  const participants = new Set<{ retained: boolean }>();
  let handoffFlight: Promise<void> | undefined;
  function clearIdleTimer(): void {
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
  }
  function scheduleIdleStop(): void {
    clearIdleTimer();
    if (
      !(Number.isFinite(idleStopMs) && idleStopMs > 0) ||
      sealed ||
      physicallyClosed ||
      indexHandoff ||
      participants.size > 0 ||
      indexing > 0 ||
      !entry
    )
      return;
    idleTimer = setTimeout(() => {
      idleTimer = undefined;
      if (
        sealed ||
        physicallyClosed ||
        indexHandoff ||
        participants.size > 0 ||
        indexing > 0 ||
        !entry ||
        handoffFlight
      )
        return;
      void settleForIndex().catch(() => {
        if (!sealed && !physicallyClosed && participants.size === 0 && indexing === 0 && entry)
          scheduleIdleStop();
      });
    }, idleStopMs);
    idleTimer.unref?.();
  }
  function settleForIndex(participant?: { retained: boolean }): Promise<void> {
    assertOwnerCurrent();
    if (sealed) return Promise.reject(new Error('mineru-provider-sealed'));
    if (participant) participant.retained = true;
    if (handoffFlight) return handoffFlight;
    // This hook is INSIDE its accepted callback. Never await an owner/action
    // drain (or another callback) that could need this callback to finish first.
    if ([...participants].some((part) => !part.retained)) {
      return Promise.reject(
        Object.assign(new Error('mineru-index-retry-parser-busy'), { retryable: true }),
      );
    }
    // There is no physical lease to retain after positive release. Unresolved
    // native facts stay native; they cannot manufacture another physical hold.
    if (!entry) return Promise.resolve();
    indexHandoff = true; // no new physical parser admissions across the proof/retirement await
    let retirementEntered = false;
    handoffFlight = (async () => {
      await quiesceForIndex(endpoint, async () => {
        retirementEntered = true;
        const retained = entry;
        if (retained?.entered) {
          await retained.setup.promise;
          await retire(retained);
          await retained.done.promise;
        } else if (retained) await retained.flight;
      });
      // The old managed closure may still contain accepted index callbacks.
      // Its lease is positively released; never use/reset that old worker latch.
      // A later parse receives a new managed generation on the same finite pool.
      managed = createManagedDocumentParserRuntime(ports);
      indexHandoff = false;
    })()
      .catch((error: unknown) => {
        // A failed native proof preserves the ready server and Tasks. Uncertain
        // entered retirement keeps intake closed until explicit close recovery.
        if (!retirementEntered) {
          indexHandoff = false;
          throw Object.assign(new Error('mineru-index-retry-native-unsettled', { cause: error }), {
            retryable: true,
          });
        }
        throw error;
      })
      .finally(() => {
        handoffFlight = undefined;
      });
    return handoffFlight;
  }
  function beforeIndex<T>(
    participant: { retained: boolean } | undefined,
    work: () => Promise<T>,
  ): Promise<T> {
    clearIdleTimer();
    if (physicallyClosed) return work(); // positive release, not a sealed/live-owner fallback
    // Acquire this intake fence synchronously, including cached-artifact jobs
    // outside withEndpoint. A new parser cannot reacquire load between tree
    // retirement and the index consumer's actual load request/settlement.
    const settled = settleForIndex(participant);
    indexing++;
    return (async () => {
      await observeClosing(settled);
      return await work();
    })().finally(() => {
      indexing--;
      if (participants.size === 0 && indexing === 0) scheduleIdleStop();
    });
  }
  // Frozen Task10 binds its first caller to shared startup. Invoke it with only
  // the service tier; cancel each outer wait independently and skip a cancelled
  // caller's callback. The service's own timeout/seal still aborts acquisition.
  const owner: MineruPrivateRuntimeOwner = {
    manifest,
    assertCurrent() {
      // State/resource reads keep the same owner while its physical parser is
      // retiring. Outside that phase retain the managed/lease failure guards.
      if (indexHandoff) ownerCurrent();
      else managed.assertCurrent();
    },
    beforeIndex: (work) => beforeIndex(undefined, work),
    withEndpoint<T>(
      request: { tier: Tier; signal?: AbortSignal },
      work: (endpoint: string, beforeIndex?: MineruBeforeIndex) => Promise<T>,
    ) {
      request.signal?.throwIfAborted();
      current();
      if (indexing)
        throw Object.assign(new Error('mineru-parser-index-in-progress'), { retryable: true });
      clearIdleTimer();
      const participant = { retained: false };
      participants.add(participant);
      const generation = managed;
      const physical = generation
        .withEndpoint({ tier: request.tier }, async (target) => {
          request.signal?.throwIfAborted();
          return work(target, (indexWork) => beforeIndex(participant, indexWork));
        })
        .finally(() => {
          participants.delete(participant);
          if (participants.size === 0 && indexing === 0) scheduleIdleStop();
        });
      return waitFor(physical, request.signal);
    },
  };
  function prepare(): Promise<void> {
    try {
      current();
    } catch (error) {
      return Promise.reject(error);
    }
    preparation ??= configureDocumentParserRuntime(owner, preparationAbort.signal).then(
      (captured) => {
        registration = captured;
        current();
        preparationAbort.signal.throwIfAborted();
      },
    );
    return preparation;
  }
  let closeFlight: Promise<void> | undefined, closeObservation: Promise<void> | undefined;
  function seal(): void {
    clearIdleTimer();
    sealed = true;
    managed.seal();
    preparationAbort.abort(new Error('mineru-provider-sealed'));
    // Own queued allocation and unsettled start validation. A ready accepted
    // worker remains held for the caller's native drain before physical close.
    if (entry && !entry.startSettled) entry.abort.abort(new Error('mineru-provider-sealed'));
  }
  return {
    owner,
    ports,
    prepare,
    seal,
    close() {
      seal();
      closeFlight ??= (async () => {
        // Seal stops observation/admission, not the entered filesystem work.
        // Join the actual shared preparation before any teardown/detach.
        if (preparation) await Promise.allSettled([preparation]);
        if (handoffFlight) await handoffFlight;
        if (participants.size || indexing) throw new Error('mineru-worker-active-intake');
        await managed.close(); // refuses active callbacks; caller drains them
        const retained = entry;
        if (retained?.entered) {
          await retained.setup.promise;
          await retire(retained);
          await retained.done.promise;
        } else if (retained) await retained.flight;
        physicallyClosed = true;
        registration?.(); // identity guarded; cannot detach a newer installed factory
      })().catch((error: unknown) => {
        closeFlight = undefined;
        throw error;
      });
      closeObservation ??= observeClosing(closeFlight).catch((error: unknown) => {
        closeObservation = undefined;
        throw error;
      });
      return closeObservation;
    },
  };
}

/** Bound only to Task10's existing registered native-owner map. The transient
 * barrier fences that registry and its actual action admission; it is not a
 * scheduler, a synthesized readiness token, or a count of just the current job. */
export function createMineruNativeQuiescence(
  owners: ReadonlyMap<
    string,
    {
      store: Pick<DocumentParseNativeStore<DocumentParseJobOriginal>, 'listAll' | 'read'>;
      artifactRoot: string;
      assertCurrent(): void;
    }
  >,
) {
  let held = false;
  const assertOpen = () => {
    if (held) throw new Error('mineru-parser-native-handoff');
  };
  const facts = (job: DocumentParseJob<DocumentParseJobOriginal>) =>
    JSON.stringify({
      original: job.original,
      remote: job.remote,
      effect: job.effect,
      terminal: job.upstreamTerminal,
      execution: job.stages.execution,
      fetch: job.stages.fetch,
      persist: job.stages.persist,
      archiveHash: job.archiveHash,
      manifestHash: job.manifestHash,
      recipeHash: job.recipeHash,
      actualRecipeHash: job.actualRecipeHash,
    });
  return {
    assertOpen,
    async withQuiescence<T>(_endpoint: string, retire: () => Promise<T>): Promise<T> {
      assertOpen();
      held = true;
      const captured = [...owners];
      const current = () => {
        if (
          owners.size !== captured.length ||
          captured.some(([key, owner]) => owners.get(key) !== owner)
        )
          throw new Error('mineru-parser-owner-set-changed');
        for (const [, owner] of captured) owner.assertCurrent();
      };
      const qualify = (
        owner: (typeof captured)[number][1],
        job: DocumentParseJob<DocumentParseJobOriginal>,
      ) => {
        if (job.original.config.mode !== 'local') return;
        if (job.effect || job.stages.execution === 'unknown')
          throw new Error('mineru-local-tasks-unsettled');
        if (job.upstreamTerminal) return; // positive native failed/canceled receipt
        if (
          !job.remote &&
          !job.uploadAttempted &&
          job.stages.execution !== 'done' &&
          ['pending', 'failed', 'stopped', 'stale'].includes(job.status)
        )
          return;
        if (
          job.stages.execution !== 'done' ||
          job.stages.fetch !== 'done' ||
          job.stages.persist !== 'done' ||
          !job.archiveHash ||
          !job.manifestHash ||
          !job.actualRecipeHash
        )
          throw new Error('mineru-local-tasks-unsettled');
        readDocumentParseArtifact(owner.artifactRoot, job.jobId, {
          sourceByteHash: job.original.sourceByteHash,
          recipeHash: job.actualRecipeHash,
          archiveHash: job.archiveHash,
          manifestHash: job.manifestHash,
        });
      };
      try {
        current();
        const snapshots = [];
        for (const [, owner] of captured) {
          const jobs = await owner.store.listAll();
          current();
          for (const job of jobs) qualify(owner, job);
          snapshots.push({ owner, jobs });
        }
        // No hidden/truncated source-list page or changed upstream fact qualifies.
        for (const { owner, jobs } of snapshots) {
          const again = await owner.store.listAll();
          current();
          if (
            again.length !== jobs.length ||
            again.some(
              (job, index) => job.jobId !== jobs[index].jobId || facts(job) !== facts(jobs[index]),
            )
          ) {
            throw new Error('mineru-parser-native-facts-changed');
          }
          for (const job of again) qualify(owner, job);
        }
        current();
        const result = await retire();
        current();
        return result;
      } finally {
        held = false;
      }
    },
  };
}
