export type PosixSignalDelivery = 'group' | 'single' | 'esrch';

export type ProcessKillFn = (pid: number, signal: NodeJS.Signals | number) => boolean | void;

export interface SendPosixSignalOptions {
  readonly killFn?: ProcessKillFn;
  readonly detachedGroup?: boolean;
}

export type TerminateProcessTreeMethod =
  'already-exited' | 'taskkill' | 'posix-group' | 'posix-single' | 'posix-esrch';

export interface TerminateProcessTreeOptions {
  readonly platform?: NodeJS.Platform;
  readonly graceSignal?: NodeJS.Signals;
  readonly graceMs?: number;
  readonly forceKillWaitMs?: number;
  readonly pollIntervalMs?: number;
  readonly detachedGroup?: boolean;
  readonly unrefTimers?: boolean;
  readonly isExited?: () => boolean;
  readonly killFn?: ProcessKillFn;
  readonly taskkillFn?: (pid: number) => void | Promise<void>;
  readonly sleepFn?: (ms: number) => Promise<void>;
}

export interface TerminateProcessTreeResult {
  readonly method: TerminateProcessTreeMethod;
  readonly escalatedToSigkill: boolean;
}

export interface ActiveChildGroupEntry {
  readonly pid: number;
  readonly label: string;
}

export interface ActiveChildGroupForceKillError {
  readonly pid: number;
  readonly label: string;
  readonly error: unknown;
}

export interface ActiveChildGroupForceKillSummary {
  readonly attempted: number;
  readonly terminated: number;
  readonly errors: readonly ActiveChildGroupForceKillError[];
}

export interface ActiveChildGroupTracker {
  track(pid: number | undefined | null, label: string, onExit?: () => void): () => void;
  forceKillAll(opts?: TerminateProcessTreeOptions): Promise<ActiveChildGroupForceKillSummary>;
  size(): number;
  list(): readonly ActiveChildGroupEntry[];
}

const DEFAULT_GRACE_MS = 1500;
const DEFAULT_FORCE_KILL_WAIT_MS = 500;
const DEFAULT_POLL_INTERVAL_MS = 50;
export const DEFAULT_WINDOWS_TASKKILL_TIMEOUT_MS = 3000;
export const WINDOWS_TASKKILL_NOT_FOUND_EXIT_CODE = 128;

export type ExecFileTaskkillFn = (
  file: string,
  args: readonly string[],
  options: { windowsHide: boolean; timeout: number },
  callback: (err: Error | null) => void,
) => void;

export interface RunDefaultTaskkillOptions {
  readonly timeoutMs?: number;
  readonly execFileFn?: ExecFileTaskkillFn;
}

function getRuntimePlatform(platform?: NodeJS.Platform): NodeJS.Platform {
  if (platform !== undefined) return platform;
  return typeof process !== 'undefined' ? process.platform : 'linux';
}

function getErrnoCode(err: unknown): string | undefined {
  if (err && typeof err === 'object' && 'code' in err) {
    const code = (err as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

function isValidPid(pid: number): boolean {
  return Number.isInteger(pid) && pid > 0;
}

function createDefaultSleep(unrefTimers: boolean): (ms: number) => Promise<void> {
  return (ms: number) =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      if (unrefTimers && timer && typeof (timer as { unref?: () => void }).unref === 'function') {
        (timer as { unref: () => void }).unref();
      }
    });
}

/**
 * Windows `taskkill` exits with code 128 (`ERROR_WAIT_NO_CHILDREN` / "process not found")
 * when the target PID has already exited — treat as idempotent success.
 */
export function isWindowsTaskkillNotFoundError(err: unknown): boolean {
  if (!err || typeof err !== 'object' || !('code' in err)) {
    return false;
  }
  const code = (err as { code?: unknown }).code;
  return (
    code === WINDOWS_TASKKILL_NOT_FOUND_EXIT_CODE ||
    code === String(WINDOWS_TASKKILL_NOT_FOUND_EXIT_CODE)
  );
}

/**
 * Resolves the absolute Windows `taskkill.exe` path under `%SystemRoot%\System32`
 * (defaulting to `C:\Windows`) to avoid `PATH` hijacking and work even when `PATH` is empty.
 */
export function resolveWindowsTaskkillExecutable(
  env: NodeJS.ProcessEnv | undefined = typeof process !== 'undefined' ? process.env : undefined,
): string {
  const systemRoot = env?.SystemRoot?.trim() || 'C:\\Windows';
  return `${systemRoot.replace(/[\\/]+$/, '')}\\System32\\taskkill.exe`;
}

export async function runDefaultTaskkill(
  pid: number,
  opts?: RunDefaultTaskkillOptions,
): Promise<void> {
  const timeout = Math.max(1, opts?.timeoutMs ?? DEFAULT_WINDOWS_TASKKILL_TIMEOUT_MS);
  const taskkillExecutable = resolveWindowsTaskkillExecutable();
  let execFileFn: ExecFileTaskkillFn;
  if (opts?.execFileFn) {
    execFileFn = opts.execFileFn;
  } else {
    // Dynamically load node:child_process via runtime specifier so renderer bundlers
    // importing @closure/shared-contracts barrel never pull Node built-ins statically.
    const childProcessSpecifier = `${'node:'}child_process`;
    const cp = (await import(
      /* @vite-ignore */ childProcessSpecifier
    )) as typeof import('node:child_process');
    execFileFn = (file, args, options, callback) => {
      cp.execFile(file, args, options, callback);
    };
  }
  await new Promise<void>((resolve, reject) => {
    execFileFn(
      taskkillExecutable,
      ['/pid', String(pid), '/T', '/F'],
      { windowsHide: true, timeout },
      (err) => {
        if (!err || isWindowsTaskkillNotFoundError(err)) {
          resolve();
          return;
        }
        reject(err);
      },
    );
  });
}

/**
 * Returns true on POSIX platforms (`darwin`, `linux`, etc.) where spawning with
 * `detached: true` creates a dedicated process group addressable via `-pid`.
 */
export function isDetachedProcessGroupSupported(platform?: NodeJS.Platform): boolean {
  return getRuntimePlatform(platform) !== 'win32';
}

/**
 * Sends a POSIX signal to process group `-pid` first, falling back to single-process
 * `pid` on non-group-leader errors (`EPERM`, `EINVAL`, etc.).
 *
 * - Returns `'group'` if `killFn(-pid, signal)` succeeds.
 * - Returns `'esrch'` if `killFn(-pid, signal)` fails with `ESRCH`, or if fallback
 *   `killFn(pid, signal)` fails with `ESRCH`.
 * - Returns `'single'` if fallback `killFn(pid, signal)` succeeds.
 * - Rethrows any non-`ESRCH` error from fallback `killFn(pid, signal)` without swallowing.
 */
export function sendPosixSignalWithFallback(
  pid: number,
  signal: NodeJS.Signals | number,
  opts?: SendPosixSignalOptions,
): PosixSignalDelivery {
  if (!isValidPid(pid)) {
    return 'esrch';
  }
  const killFn: ProcessKillFn = opts?.killFn ?? ((targetPid, sig) => process.kill(targetPid, sig));
  const detachedGroup = opts?.detachedGroup ?? true;

  if (detachedGroup) {
    try {
      killFn(-pid, signal);
      return 'group';
    } catch (err) {
      if (getErrnoCode(err) === 'ESRCH') {
        return 'esrch';
      }
    }
  }

  try {
    killFn(pid, signal);
    return 'single';
  } catch (err) {
    if (getErrnoCode(err) === 'ESRCH') {
      return 'esrch';
    }
    throw err;
  }
}

function probePosixAlive(pid: number, killFn: ProcessKillFn, isExited?: () => boolean): boolean {
  if (isExited?.()) {
    return false;
  }
  try {
    killFn(pid, 0);
    return true;
  } catch (err) {
    return getErrnoCode(err) === 'EPERM';
  }
}

async function waitUntilExited(
  pid: number,
  timeoutMs: number,
  pollIntervalMs: number,
  killFn: ProcessKillFn,
  sleepFn: (ms: number) => Promise<void>,
  isExited?: () => boolean,
): Promise<boolean> {
  if (!probePosixAlive(pid, killFn, isExited)) {
    return true;
  }
  let waited = 0;
  while (waited < timeoutMs) {
    const step = Math.min(pollIntervalMs, timeoutMs - waited);
    await sleepFn(step);
    waited += step;
    if (!probePosixAlive(pid, killFn, isExited)) {
      return true;
    }
  }
  return !probePosixAlive(pid, killFn, isExited);
}

/**
 * Cross-platform process-tree termination primitive.
 *
 * - On `win32`: delegates to injected `taskkillFn` or `taskkill /pid <pid> /T /F`.
 * - On POSIX (`darwin`/`linux`): sends `graceSignal` (default `'SIGTERM'`) to `-pid`
 *   (with `EPERM`/`EINVAL` fallback to `pid`), polls during `graceMs` for exit, and
 *   escalates to `'SIGKILL'` only if the process remains alive.
 */
export async function terminateProcessTree(
  pid: number,
  opts?: TerminateProcessTreeOptions,
): Promise<TerminateProcessTreeResult> {
  if (!isValidPid(pid) || opts?.isExited?.()) {
    return { method: 'already-exited', escalatedToSigkill: false };
  }

  const platform = getRuntimePlatform(opts?.platform);
  if (platform === 'win32') {
    if (opts?.taskkillFn) {
      await opts.taskkillFn(pid);
    } else {
      await runDefaultTaskkill(pid);
    }
    return { method: 'taskkill', escalatedToSigkill: false };
  }

  const graceSignal = opts?.graceSignal ?? 'SIGTERM';
  const graceMs = Math.max(0, opts?.graceMs ?? DEFAULT_GRACE_MS);
  const forceKillWaitMs = Math.max(0, opts?.forceKillWaitMs ?? DEFAULT_FORCE_KILL_WAIT_MS);
  const pollIntervalMs = Math.max(1, opts?.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
  const detachedGroup = opts?.detachedGroup ?? isDetachedProcessGroupSupported(platform);
  const killFn: ProcessKillFn = opts?.killFn ?? ((targetPid, sig) => process.kill(targetPid, sig));
  const sleepFn = opts?.sleepFn ?? createDefaultSleep(opts?.unrefTimers === true);

  const initial = sendPosixSignalWithFallback(pid, graceSignal, { killFn, detachedGroup });
  if (initial === 'esrch') {
    return { method: 'posix-esrch', escalatedToSigkill: false };
  }

  const initialMethod: TerminateProcessTreeMethod =
    initial === 'group' ? 'posix-group' : 'posix-single';

  if (graceSignal === 'SIGKILL') {
    if (forceKillWaitMs > 0) {
      await waitUntilExited(pid, forceKillWaitMs, pollIntervalMs, killFn, sleepFn, opts?.isExited);
    }
    return { method: initialMethod, escalatedToSigkill: false };
  }

  const exitedGracefully = await waitUntilExited(
    pid,
    graceMs,
    pollIntervalMs,
    killFn,
    sleepFn,
    opts?.isExited,
  );
  if (exitedGracefully) {
    return { method: initialMethod, escalatedToSigkill: false };
  }

  const forced = sendPosixSignalWithFallback(pid, 'SIGKILL', { killFn, detachedGroup });
  if (forced !== 'esrch' && forceKillWaitMs > 0) {
    await waitUntilExited(pid, forceKillWaitMs, pollIntervalMs, killFn, sleepFn, opts?.isExited);
  }

  const finalMethod: TerminateProcessTreeMethod =
    forced === 'group' ? 'posix-group' : forced === 'single' ? 'posix-single' : initialMethod;
  return { method: finalMethod, escalatedToSigkill: true };
}

/**
 * Tracks active detached child process groups so shutdown coordinators can
 * deterministically reap all remaining trees without single-entry failures
 * blocking cleanup of sibling processes.
 */
export function createActiveChildGroupTracker(): ActiveChildGroupTracker {
  interface InternalEntry {
    readonly pid: number;
    readonly label: string;
    readonly onExit?: () => void;
    readonly token: symbol;
  }

  const entries = new Map<number, InternalEntry>();

  return {
    track(pid: number | undefined | null, label: string, onExit?: () => void): () => void {
      if (pid === undefined || pid === null || !isValidPid(pid)) {
        return () => {};
      }
      const token = Symbol(label);
      entries.set(pid, { pid, label, onExit, token });
      let untracked = false;
      return () => {
        if (untracked) return;
        untracked = true;
        const current = entries.get(pid);
        if (current && current.token === token) {
          entries.delete(pid);
        }
      };
    },

    async forceKillAll(
      opts?: TerminateProcessTreeOptions,
    ): Promise<ActiveChildGroupForceKillSummary> {
      const snapshot = Array.from(entries.values());
      entries.clear();

      let terminated = 0;
      const errors: ActiveChildGroupForceKillError[] = [];

      await Promise.all(
        snapshot.map(async (entry) => {
          try {
            await terminateProcessTree(entry.pid, opts);
            terminated += 1;
          } catch (error) {
            errors.push({ pid: entry.pid, label: entry.label, error });
          } finally {
            if (entry.onExit) {
              try {
                entry.onExit();
              } catch {
                // Never allow a single onExit callback to disrupt cleanup of remaining groups.
              }
            }
          }
        }),
      );

      return {
        attempted: snapshot.length,
        terminated,
        errors,
      };
    },

    size(): number {
      return entries.size;
    },

    list(): readonly ActiveChildGroupEntry[] {
      return Array.from(entries.values(), ({ pid, label }) => ({ pid, label }));
    },
  };
}
