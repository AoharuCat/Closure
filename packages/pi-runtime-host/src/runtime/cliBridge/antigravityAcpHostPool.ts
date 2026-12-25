import fs from 'node:fs/promises';
import path from 'node:path';
import { foldPathForDenyOrKey } from '@closure/shared-contracts';
import {
  AntigravityAcpConnectionRouter,
  type AntigravityAcpRouterOptions,
} from './antigravityAcpClient';
import { logAcpFailureDiagnostic } from './antigravityAcpDiagnostics';
import {
  defaultAcpEphemeralRoot,
  disposeAllAcpEphemeralWorkspaces,
  hashEphemeralAgentOverlay,
} from './antigravityAcpEphemeralIsolation';
import {
  prepareAgyAcpLaunch,
  type AgyAcpProcess,
  type PreparedAgyAcpLaunch,
} from './antigravityAcpLaunch';
import {
  createAntigravityAcpSessionPool,
  type AntigravityAcpSessionPool,
  type AntigravityAcpSessionPoolOptions,
} from './antigravityAcpSessionPool';

export const DEFAULT_ACP_WARM_HOST_IDLE_TTL_MS = 12 * 60_000;
const WARM_HOST_EXECUTION_HORIZON_MS = 24 * 60 * 60_000;
const WARM_HOST_INIT_TIMEOUT_MS = 60_000;

function normalizePathKey(value: string): string {
  return foldPathForDenyOrKey(path.resolve(value));
}

const unsupportedImageCapabilityBinaries = new Set<string>();

/** Stable per-binary identity (`canonicalExecutable + sourceDigest`) for capability caching. */
export function computeAcpBinaryKey(canonicalExecutable: string, sourceDigest: string): string {
  return `${normalizePathKey(canonicalExecutable)}\0${sourceDigest}`;
}

/** Process-wide negative cache for binaries proven at runtime to lack `promptCapabilities.image`. */
export function isImageCapabilityKnownUnsupported(binaryKey: string): boolean {
  return unsupportedImageCapabilityBinaries.has(binaryKey);
}

/** Records that a specific ACP binary does not advertise `promptCapabilities.image === true`. */
export function markImageCapabilityUnsupported(binaryKey: string): void {
  unsupportedImageCapabilityBinaries.add(binaryKey);
}

/**
 * Determines whether an ACP-qualified binary is eligible for warm-host multiplexing.
 * No `1.5.x` version gate: any non-empty version (except explicit `synthetic-test-only`
 * test doubles) is eligible; actual HTTP MCP support is determined dynamically from
 * ACP `initialize` capabilities.
 */
export function isWarmMultiplexCandidateVersion(executableVersion: string | undefined): boolean {
  if (!executableVersion || executableVersion === 'synthetic-test-only') return false;
  return executableVersion.trim().length > 0;
}

function raceWithSignal<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  if (signal.aborted) {
    void work.catch(() => {});
    return Promise.reject(
      signal.reason ?? new DOMException('ACP warm host acquire aborted', 'AbortError'),
    );
  }
  let onAbort!: () => void;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () =>
      reject(signal.reason ?? new DOMException('ACP warm host acquire aborted', 'AbortError'));
    signal.addEventListener('abort', onAbort, { once: true });
  });
  return Promise.race([work, aborted]).finally(() => {
    signal.removeEventListener('abort', onAbort);
  });
}

const RECOVERABLE_WARM_HOST_STALE_CODES = new Set([
  'cli-acp-process-exited',
  'cli-acp-launch-closed',
  'cli-native-prepared-turn-closed',
]);

function isRecoverableWarmHostStaleness(error: unknown): boolean {
  return error instanceof Error && RECOVERABLE_WARM_HOST_STALE_CODES.has(error.message);
}

export interface WarmAcpHostAcquireInput {
  readonly executable: string;
  readonly sourceDigest: string;
  readonly executableVersion?: string;
  readonly configRef?: string;
  readonly homeRoot?: string;
  readonly quotaSaver?: boolean;
  readonly ephemeralAgentSystemOverlay?: string;
  readonly signal?: AbortSignal;
}

export interface WarmAcpHostLease {
  readonly key: string;
  readonly binaryKey: string;
  readonly warmHome: string;
  readonly router: AntigravityAcpConnectionRouter;
  readonly sessionPool: AntigravityAcpSessionPool;
  assertCurrent(signal?: AbortSignal): Promise<void>;
  evict(reason?: unknown): Promise<void>;
  release(): void;
}

export interface AntigravityAcpHostPoolDependencies {
  readonly idleTtlMs?: number;
  readonly initTimeoutMs?: number;
  readonly routerOptions?: Pick<
    AntigravityAcpRouterOptions,
    'softCancelDrainMs' | 'sessionCloseTimeoutMs'
  >;
  readonly sessionPoolOptions?: AntigravityAcpSessionPoolOptions;
  readonly prepareLaunch?: (
    executable: string,
    signal?: AbortSignal,
  ) => Promise<PreparedAgyAcpLaunch>;
}

interface WarmHostEntry {
  readonly key: string;
  readonly binaryKey: string;
  readonly warmHome: string;
  readonly warmLogDir: string;
  readonly lifetimeController: AbortController;
  readonly hostLaunch: PreparedAgyAcpLaunch;
  readonly agyProcess: AgyAcpProcess;
  readonly router: AntigravityAcpConnectionRouter;
  readonly sessionPool: AntigravityAcpSessionPool;
  activeLeases: number;
  evicted: boolean;
  evictionReason?: unknown;
  idleTimer?: ReturnType<typeof setTimeout>;
  retiring?: Promise<void>;
}

export interface AntigravityAcpHostPool {
  acquire(input: WarmAcpHostAcquireInput): Promise<WarmAcpHostLease | null>;
  disposeAll(): Promise<void>;
  readonly size: number;
}

export function createAntigravityAcpHostPool(
  deps: AntigravityAcpHostPoolDependencies = {},
): AntigravityAcpHostPool {
  const idleTtlMs = deps.idleTtlMs ?? DEFAULT_ACP_WARM_HOST_IDLE_TTL_MS;
  const initTimeoutMs = deps.initTimeoutMs ?? WARM_HOST_INIT_TIMEOUT_MS;
  const prepareLaunchFn = deps.prepareLaunch ?? prepareAgyAcpLaunch;

  const entries = new Map<string, WarmHostEntry>();
  const pendingBoots = new Map<string, Promise<WarmHostEntry | null>>();
  const unsupportedHttpMcpBinaries = new Set<string>();
  let disposed = false;

  const clearIdleTimer = (entry: WarmHostEntry): void => {
    if (entry.idleTimer === undefined) return;
    clearTimeout(entry.idleTimer);
    entry.idleTimer = undefined;
  };

  const isHostIdle = (entry: WarmHostEntry): boolean =>
    entry.activeLeases === 0 && entry.router.activeSessionCount <= entry.sessionPool.size;

  const syncIdleTimer = (entry: WarmHostEntry): void => {
    if (entry.evicted || disposed || !isHostIdle(entry)) {
      clearIdleTimer(entry);
      return;
    }
    if (entry.idleTimer !== undefined) return;
    const timer = setTimeout(
      () => {
        entry.idleTimer = undefined;
        if (!entry.evicted && !disposed && isHostIdle(entry)) {
          void retireEntry(entry, new DOMException('ACP warm host idle timeout', 'AbortError'));
        }
      },
      Math.max(1, idleTtlMs),
    );
    timer.unref?.();
    entry.idleTimer = timer;
  };

  const retireEntry = (entry: WarmHostEntry, reason?: unknown): Promise<void> => {
    if (entry.retiring) return entry.retiring;
    entry.evicted = true;
    entry.evictionReason ??= reason;
    clearIdleTimer(entry);
    if (entries.get(entry.key) === entry) entries.delete(entry.key);
    entry.retiring = (async () => {
      const abortReason = reason ?? new DOMException('ACP warm host retired', 'AbortError');
      await entry.sessionPool.disposeAll(abortReason).catch(() => {});
      try {
        entry.router.close(abortReason);
      } catch {}
      if (!entry.lifetimeController.signal.aborted) entry.lifetimeController.abort(abortReason);
      if (reason !== undefined) {
        await logAcpFailureDiagnostic({
          homeDir: entry.warmLogDir,
          error: reason,
          stage: 'warm-retire',
          mode: 'warm-host',
        }).catch(() => {});
      }
      await entry.agyProcess.close().catch(() => {});
      await entry.hostLaunch.close().catch(() => {});
    })();
    return entry.retiring;
  };

  const bootEntry = async (
    key: string,
    binaryKey: string,
    canonicalExecutable: string,
    rawHomeRoot: string,
    quotaSaver: boolean,
    ephemeralAgentSystemOverlay?: string,
  ): Promise<WarmHostEntry | null> => {
    const lifetimeController = new AbortController();
    const hostLaunch = await prepareLaunchFn(canonicalExecutable, lifetimeController.signal);
    let agyProcess: AgyAcpProcess | undefined;
    let router: AntigravityAcpConnectionRouter | undefined;
    let warmLogDir: string | undefined;

    try {
      hostLaunch.configure(
        lifetimeController.signal,
        Date.now() + WARM_HOST_EXECUTION_HORIZON_MS,
        async () => {
          await hostLaunch.assertCurrent(lifetimeController.signal);
        },
      );

      agyProcess = await hostLaunch.start({
        rootDir: rawHomeRoot,
        purpose: 'warm-host',
        quotaSaver,
        ...(ephemeralAgentSystemOverlay ? { ephemeralAgentSystemOverlay } : {}),
      });
      const warmHome = agyProcess.workspace?.cwdDir ?? rawHomeRoot;
      warmLogDir = agyProcess.workspace?.runDir ?? warmHome;

      const entryRef: { current?: WarmHostEntry } = {};
      router = new AntigravityAcpConnectionRouter(agyProcess.streams, {
        ...deps.routerOptions,
        onSlotOpened: () => {
          if (entryRef.current) clearIdleTimer(entryRef.current);
        },
        onSlotSettled: () => {
          if (entryRef.current) syncIdleTimer(entryRef.current);
        },
      });

      const initController = new AbortController();
      const initTimer = setTimeout(
        () => initController.abort(new Error('cli-acp-initialize-timeout')),
        Math.max(1, initTimeoutMs),
      );
      initTimer.unref?.();
      let initResponse;
      try {
        initResponse = await router.initialize(
          AbortSignal.any([lifetimeController.signal, initController.signal]),
        );
      } finally {
        clearTimeout(initTimer);
      }

      // `agy 1.5.14+` omits `agentCapabilities.mcpCapabilities` even though it natively
      // supports per-session HTTP `mcpServers`. Only downgrade when explicitly `false`.
      if (initResponse.agentCapabilities?.mcpCapabilities?.http === false) {
        unsupportedHttpMcpBinaries.add(binaryKey);
        router.close(new DOMException('ACP HTTP MCP capability unavailable', 'AbortError'));
        lifetimeController.abort();
        await agyProcess.close().catch(() => {});
        await hostLaunch.close().catch(() => {});
        return null;
      }

      const entry: WarmHostEntry = {
        key,
        binaryKey,
        warmHome,
        warmLogDir,
        lifetimeController,
        hostLaunch,
        agyProcess,
        router,
        sessionPool: createAntigravityAcpSessionPool(deps.sessionPoolOptions),
        activeLeases: 0,
        evicted: false,
      };
      entryRef.current = entry;

      hostLaunch.configure(
        lifetimeController.signal,
        Date.now() + WARM_HOST_EXECUTION_HORIZON_MS,
        async () => {
          if (entry.evicted) {
            throw entry.evictionReason ?? new Error('cli-acp-launch-closed');
          }
          await entry.hostLaunch.assertCurrent(lifetimeController.signal);
        },
      );

      void router.closed.then(
        () => {
          if (!entry.evicted)
            void retireEntry(entry, router?.signal.reason ?? new Error('cli-acp-process-exited'));
        },
        (error) => {
          if (!entry.evicted) void retireEntry(entry, error);
        },
      );

      if (disposed) {
        await retireEntry(entry, new DOMException('ACP host pool disposed', 'AbortError'));
        throw new Error('cli-acp-launch-closed');
      }

      entries.set(key, entry);
      syncIdleTimer(entry);
      return entry;
    } catch (error) {
      try {
        router?.close(error);
      } catch {}
      if (!lifetimeController.signal.aborted) lifetimeController.abort(error);
      await logAcpFailureDiagnostic({
        homeDir: warmLogDir,
        error,
        stage: 'warm-boot',
        mode: 'warm-host',
      }).catch(() => {});
      await agyProcess?.close().catch(() => {});
      await hostLaunch.close().catch(() => {});
      throw error;
    }
  };

  const makeLease = (entry: WarmHostEntry): WarmAcpHostLease => {
    entry.activeLeases++;
    clearIdleTimer(entry);
    entry.hostLaunch.configure(
      entry.lifetimeController.signal,
      Date.now() + WARM_HOST_EXECUTION_HORIZON_MS,
      async () => {
        if (entry.evicted) {
          throw entry.evictionReason ?? new Error('cli-acp-launch-closed');
        }
        await entry.hostLaunch.assertCurrent(entry.lifetimeController.signal);
      },
    );

    let released = false;
    return {
      key: entry.key,
      binaryKey: entry.binaryKey,
      warmHome: entry.warmHome,
      router: entry.router,
      sessionPool: entry.sessionPool,
      async assertCurrent(signal?: AbortSignal) {
        signal?.throwIfAborted();
        if (entry.evicted || entry.router.signal.aborted) {
          throw (
            entry.evictionReason ??
            entry.router.signal.reason ??
            new Error('cli-acp-process-exited')
          );
        }
        const sharedCheck = (async () => {
          try {
            await entry.hostLaunch.assertCurrent(entry.lifetimeController.signal);
          } catch (error) {
            if (
              !entry.lifetimeController.signal.aborted &&
              !(error instanceof DOMException && error.name === 'AbortError')
            ) {
              await retireEntry(entry, error);
            }
            throw error;
          }
        })();
        void sharedCheck.catch(() => {});
        await raceWithSignal(sharedCheck, signal);
        signal?.throwIfAborted();
      },
      async evict(reason?: unknown) {
        await retireEntry(entry, reason);
      },
      release() {
        if (released) return;
        released = true;
        entry.activeLeases = Math.max(0, entry.activeLeases - 1);
        syncIdleTimer(entry);
      },
    };
  };

  const poolInstance: AntigravityAcpHostPool = {
    get size() {
      return entries.size;
    },
    async acquire(input: WarmAcpHostAcquireInput): Promise<WarmAcpHostLease | null> {
      input.signal?.throwIfAborted();
      if (disposed) return null;
      if (!isWarmMultiplexCandidateVersion(input.executableVersion)) return null;

      const canonicalExecutable = await fs
        .realpath(input.executable)
        .catch(() => path.resolve(input.executable));
      const binaryKey = computeAcpBinaryKey(canonicalExecutable, input.sourceDigest);
      if (unsupportedHttpMcpBinaries.has(binaryKey)) return null;

      const configScope = input.configRef ? normalizePathKey(input.configRef) : 'os-keyring';
      const quotaSaver = input.quotaSaver === true;
      const overlayDigest = quotaSaver
        ? undefined
        : hashEphemeralAgentOverlay(input.ephemeralAgentSystemOverlay);
      const overlayPart = overlayDigest ? `::ov=${overlayDigest}` : '';
      const key = `${binaryKey}\0${configScope}${overlayPart}::qs=${quotaSaver ? '1' : '0'}`;

      const existing = entries.get(key);
      if (existing) {
        if (existing.evicted || existing.router.signal.aborted) {
          const staleReason =
            existing.evictionReason ??
            existing.router.signal.reason ??
            new Error('cli-acp-process-exited');
          await retireEntry(existing, staleReason);
          if (!isRecoverableWarmHostStaleness(staleReason)) throw staleReason;
        } else {
          entries.delete(key);
          entries.set(key, existing);
          const lease = makeLease(existing);
          try {
            await lease.assertCurrent(input.signal);
            return lease;
          } catch (error) {
            lease.release();
            if (
              input.signal?.aborted ||
              (error instanceof DOMException && error.name === 'AbortError')
            )
              throw error;
            await retireEntry(existing, error);
            if (!isRecoverableWarmHostStaleness(error)) throw error;
          }
        }
      }

      if (overlayDigest) {
        const overlayKeys = [...entries.entries()].filter(([k]) => k.includes('::ov='));
        if (overlayKeys.length >= 8) {
          const idle = overlayKeys.find(([, e]) => e.activeLeases === 0);
          if (!idle) return null;
          await retireEntry(idle[1], new Error('cli-acp-overlay-host-lru-evicted'));
        }
      }

      let pending = pendingBoots.get(key);
      if (!pending) {
        const rawHomeRoot = input.homeRoot ?? defaultAcpEphemeralRoot();
        pending = bootEntry(
          key,
          binaryKey,
          canonicalExecutable,
          rawHomeRoot,
          quotaSaver,
          overlayDigest ? input.ephemeralAgentSystemOverlay : undefined,
        ).finally(() => {
          if (pendingBoots.get(key) === pending) pendingBoots.delete(key);
        });
        pendingBoots.set(key, pending);
      }

      const booted = await raceWithSignal(pending, input.signal);
      if (!booted) return null;
      if (booted.evicted || booted.router.signal.aborted) {
        const exitError =
          booted.evictionReason ??
          booted.router.signal.reason ??
          new Error('cli-acp-process-exited');
        await retireEntry(booted, exitError);
        throw exitError;
      }
      const lease = makeLease(booted);
      try {
        await lease.assertCurrent(input.signal);
      } catch (error) {
        lease.release();
        const isAbort =
          input.signal?.aborted || (error instanceof DOMException && error.name === 'AbortError');
        if (!isAbort) await retireEntry(booted, error);
        throw error;
      }
      return lease;
    },
    async disposeAll(): Promise<void> {
      disposed = true;
      await Promise.allSettled([...pendingBoots.values()]);
      const snapshot = [...entries.values()];
      entries.clear();
      activePools.delete(poolInstance);
      const reason = new DOMException('ACP host pool disposed', 'AbortError');
      await Promise.allSettled(snapshot.map((entry) => retireEntry(entry, reason)));
    },
  };
  activePools.add(poolInstance);
  return poolInstance;
}

const activePools = new Set<AntigravityAcpHostPool>();
let defaultProductionPool: AntigravityAcpHostPool | undefined;

export function getSharedAntigravityAcpHostPool(): AntigravityAcpHostPool {
  defaultProductionPool ??= createAntigravityAcpHostPool();
  return defaultProductionPool;
}

export async function disposeAntigravityAcpHostPool(): Promise<void> {
  defaultProductionPool = undefined;
  unsupportedImageCapabilityBinaries.clear();
  const pools = [...activePools];
  activePools.clear();
  await Promise.allSettled(pools.map((pool) => pool.disposeAll()));
  await disposeAllAcpEphemeralWorkspaces();
}
