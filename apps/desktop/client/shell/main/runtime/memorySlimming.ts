import {
  SQLITE_READONLY_CACHE_SIZE_KIB,
  SQLITE_WAL_JOURNAL_SIZE_LIMIT_BYTES,
  SQLITE_WRITABLE_CACHE_SIZE_KIB,
  applyBoundedSqliteMemoryPragmas,
  runRegisteredSqliteMemoryShrinkers,
  shrinkSqliteConnectionMemory,
  type BoundedSqliteMemoryOptions,
} from '../db/sqliteConnectionMemory';

export {
  SQLITE_READONLY_CACHE_SIZE_KIB,
  SQLITE_WAL_JOURNAL_SIZE_LIMIT_BYTES,
  SQLITE_WRITABLE_CACHE_SIZE_KIB,
  applyBoundedSqliteMemoryPragmas,
  shrinkSqliteConnectionMemory,
  type BoundedSqliteMemoryOptions,
};

/** Default idle timeout before unloading local ONNX embedding/reranker utility process (5 minutes). */
export const DEFAULT_LOCAL_MODEL_IDLE_UNLOAD_MS = 5 * 60 * 1000;
/** Default idle timeout before recycling the idle compute utility worker (5 minutes). */
export const DEFAULT_COMPUTE_WORKER_IDLE_UNLOAD_MS = 5 * 60 * 1000;
/** Default periodic interval for trimming SQLite native page caches & registered RAM caches (5 minutes). */
export const DEFAULT_MAIN_MEMORY_TRIM_INTERVAL_MS = 5 * 60 * 1000;

/**
 * Chromium feature flags preventing Windows Electron from spawning an idle
 * `video_capture.mojom.VideoCaptureService` utility process (~65 MB private commit)
 * solely to watch Windows camera hotplug (`WM_DEVICECHANGE`) events.
 */
export const MEMORY_SLIMMING_DISABLED_CHROMIUM_FEATURES = Object.freeze([
  'WinCameraMonitoringInVideoCaptureService',
  'MediaFoundationVideoCapture',
  'HardwareMediaKeyHandling',
] as const);

export const MEMORY_SLIMMING_ENABLED_CHROMIUM_FEATURES = Object.freeze([
  'RunVideoCaptureServiceInBrowserProcess',
] as const);

export interface MemorySlimmingLogger {
  info?(objOrMsg: unknown, msg?: string): void;
  warn?(objOrMsg: unknown, msg?: string): void;
}

export interface ChromiumCommandLineLike {
  getSwitchValue?(switchName: string): string;
  appendSwitch(switchName: string, value?: string): void;
}

function mergeCsvFeatureSwitch(
  commandLine: ChromiumCommandLineLike,
  switchName: 'disable-features' | 'enable-features',
  additions: readonly string[],
): string[] {
  const existingRaw =
    typeof commandLine.getSwitchValue === 'function'
      ? (commandLine.getSwitchValue(switchName) ?? '')
      : '';
  const merged = new Set<string>(
    existingRaw
      .split(',')
      .map((item) => item.trim())
      .filter((item) => item.length > 0),
  );
  for (const feature of additions) {
    merged.add(feature);
  }
  const values = [...merged];
  commandLine.appendSwitch(switchName, values.join(','));
  return values;
}

/**
 * Apply Chromium switches before `app.whenReady()` so idle `VideoCaptureService`
 * utility processes never spawn on Windows while preserving any pre-existing feature flags.
 */
export function applyMemorySlimmingChromiumSwitches(commandLine: ChromiumCommandLineLike): {
  readonly disabledFeatures: readonly string[];
  readonly enabledFeatures: readonly string[];
} {
  const disabledFeatures = mergeCsvFeatureSwitch(
    commandLine,
    'disable-features',
    MEMORY_SLIMMING_DISABLED_CHROMIUM_FEATURES,
  );
  const enabledFeatures = mergeCsvFeatureSwitch(
    commandLine,
    'enable-features',
    MEMORY_SLIMMING_ENABLED_CHROMIUM_FEATURES,
  );
  return { disabledFeatures, enabledFeatures };
}

/**
 * Resolve an idle-unload duration (ms) from an explicit option, an environment variable, or a default.
 * Returns `0` when explicitly disabled (`0`, `Infinity`, `'0'`, `'off'`, `'false'`, `'disabled'`).
 */
export function resolveIdleUnloadMs(
  explicitMs: number | undefined,
  envVarName: string,
  defaultMs: number,
  env: NodeJS.ProcessEnv = process.env,
): number {
  if (explicitMs !== undefined) {
    if (explicitMs === 0 || explicitMs === Infinity || explicitMs < 0) return 0;
    if (Number.isFinite(explicitMs) && explicitMs > 0) return Math.max(1, Math.floor(explicitMs));
    return defaultMs;
  }
  const raw = env[envVarName]?.trim();
  if (raw !== undefined && raw.length > 0) {
    if (/^(?:0|off|false|disabled|none)$/i.test(raw)) return 0;
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) return Math.max(1, Math.floor(parsed));
  }
  return defaultMs;
}

export interface IdleUnloadControllerOptions {
  readonly label: string;
  readonly idleMs: number;
  readonly now?: () => number;
  readonly isLoaded: () => boolean;
  readonly canUnload?: () => boolean;
  readonly onUnload: () => Promise<void>;
  readonly logger?: MemorySlimmingLogger;
}

export interface IdleUnloadControllerStats {
  readonly label: string;
  readonly idleMs: number;
  readonly activeCount: number;
  readonly timerArmed: boolean;
  readonly inFlightUnload: boolean;
  readonly idleUnloadCount: number;
  readonly lastActivityAtMs: number | null;
  readonly disposed: boolean;
}

export interface IdleUnloadController {
  /** Mark an active call in flight. Returned release function is idempotent and re-arms timer at 0. */
  beginActive(): () => void;
  /** Record activity / load completion and arm idle timer when no calls are active. */
  touch(): void;
  /** Cancel any armed timer without disposing the controller. */
  clear(): void;
  /** Permanently cancel timers on shutdown (idempotent). */
  dispose(): void;
  /** Inspect current state for diagnostics and deterministic unit tests. */
  getStats(): IdleUnloadControllerStats;
  /** Evaluate idle eligibility immediately (used by timer callback and tests). */
  triggerIfIdleNow(): Promise<boolean>;
}

/**
 * Reference-counted, single-flight idle-unload controller for local ML runtimes and utility workers.
 * - Never unloads while `activeCount > 0` or `canUnload()` returns false.
 * - Uses `.unref()` timers so it never keeps Node/Electron alive at exit.
 * - Cancels cleanly on `dispose()` during `MainShutdownCoordinator`.
 */
export function createIdleUnloadController(
  options: IdleUnloadControllerOptions,
): IdleUnloadController {
  const now = options.now ?? (() => Date.now());
  const idleMs =
    Number.isFinite(options.idleMs) && options.idleMs > 0
      ? Math.max(1, Math.floor(options.idleMs))
      : 0;

  let activeCount = 0;
  let lastActivityAtMs: number | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let unloadFlight: Promise<boolean> | undefined;
  let idleUnloadCount = 0;
  let disposed = false;

  const clearTimer = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const armTimer = () => {
    clearTimer();
    if (disposed || idleMs <= 0 || activeCount > 0 || unloadFlight || !options.isLoaded()) {
      return;
    }
    const anchor = lastActivityAtMs ?? now();
    const elapsed = Math.max(0, now() - anchor);
    const delayMs = Math.max(1, idleMs - elapsed);
    const handle = setTimeout(() => {
      if (timer === handle) timer = undefined;
      void triggerIfIdleNow();
    }, delayMs);
    (handle as { unref?: () => void }).unref?.();
    timer = handle;
  };

  const triggerIfIdleNow = async (): Promise<boolean> => {
    if (disposed || idleMs <= 0 || activeCount > 0 || unloadFlight || !options.isLoaded()) {
      return false;
    }
    if (options.canUnload && !options.canUnload()) {
      armTimer();
      return false;
    }
    const elapsed = now() - (lastActivityAtMs ?? 0);
    if (elapsed < idleMs) {
      armTimer();
      return false;
    }
    clearTimer();
    const flightRef: { current?: Promise<boolean> } = {};
    const flight: Promise<boolean> = (async (): Promise<boolean> => {
      try {
        options.logger?.info?.(
          { label: options.label, idleMs },
          `idle timeout elapsed for ${options.label}; unloading to release memory`,
        );
        await options.onUnload();
        idleUnloadCount += 1;
        lastActivityAtMs = null;
        return true;
      } catch (error) {
        options.logger?.warn?.(
          { label: options.label, err: error },
          `idle auto-unload failed for ${options.label}`,
        );
        return false;
      } finally {
        if (unloadFlight === flightRef.current) {
          unloadFlight = undefined;
        }
        if (!disposed && options.isLoaded() && activeCount === 0) {
          lastActivityAtMs = now();
          armTimer();
        }
      }
    })();
    flightRef.current = flight;
    unloadFlight = flight;
    return flight;
  };

  return {
    beginActive(): () => void {
      activeCount += 1;
      lastActivityAtMs = now();
      clearTimer();
      let released = false;
      return () => {
        if (released) return;
        released = true;
        activeCount = Math.max(0, activeCount - 1);
        lastActivityAtMs = now();
        if (activeCount === 0) {
          armTimer();
        }
      };
    },
    touch(): void {
      if (disposed) return;
      lastActivityAtMs = now();
      if (activeCount === 0) {
        armTimer();
      }
    },
    clear(): void {
      clearTimer();
      lastActivityAtMs = null;
    },
    dispose(): void {
      disposed = true;
      clearTimer();
      lastActivityAtMs = null;
    },
    getStats(): IdleUnloadControllerStats {
      return {
        label: options.label,
        idleMs,
        activeCount,
        timerArmed: timer !== undefined,
        inFlightUnload: unloadFlight !== undefined,
        idleUnloadCount,
        lastActivityAtMs,
        disposed,
      };
    },
    triggerIfIdleNow,
  };
}

const mainMemoryTrimHooks = new Map<string, () => void>([
  [
    'managed-sqlite-connections',
    () => {
      runRegisteredSqliteMemoryShrinkers();
    },
  ],
]);
let maintenanceTimer: ReturnType<typeof setTimeout> | undefined;
let maintenanceActive = false;

export function registerMainMemoryTrimHook(name: string, hook: () => void): () => void {
  mainMemoryTrimHooks.set(name, hook);
  return () => {
    if (mainMemoryTrimHooks.get(name) === hook) {
      mainMemoryTrimHooks.delete(name);
    }
  };
}

export function runRegisteredMainMemoryTrims(): { readonly ran: number; readonly failed: number } {
  let ran = 0;
  let failed = 0;
  for (const hook of mainMemoryTrimHooks.values()) {
    try {
      hook();
      ran += 1;
    } catch {
      failed += 1;
    }
  }
  return { ran, failed };
}

/**
 * Start a lightweight `.unref()`'d periodic main-process memory trim timer (default 5 min).
 * Uses self-rescheduling `setTimeout` (no overlap, compliant with `setInterval` AST ratchet).
 * Safe to invoke once during app startup; call `stopMainMemoryTrimMaintenance()` on quit.
 */
export function startMainMemoryTrimMaintenance(
  intervalMs = resolveIdleUnloadMs(
    undefined,
    'CLOSURE_MAIN_MEMORY_TRIM_INTERVAL_MS',
    DEFAULT_MAIN_MEMORY_TRIM_INTERVAL_MS,
  ),
): () => void {
  stopMainMemoryTrimMaintenance();
  if (intervalMs <= 0) return () => {};
  maintenanceActive = true;
  const scheduleNext = () => {
    if (!maintenanceActive) return;
    const handle = setTimeout(() => {
      if (maintenanceTimer === handle) maintenanceTimer = undefined;
      if (!maintenanceActive) return;
      runRegisteredMainMemoryTrims();
      scheduleNext();
    }, intervalMs);
    (handle as { unref?: () => void }).unref?.();
    maintenanceTimer = handle;
  };
  scheduleNext();
  return stopMainMemoryTrimMaintenance;
}

export function stopMainMemoryTrimMaintenance(): void {
  maintenanceActive = false;
  if (maintenanceTimer !== undefined) {
    clearTimeout(maintenanceTimer);
    maintenanceTimer = undefined;
  }
}
