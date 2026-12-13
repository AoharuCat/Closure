/**
 * Owned POSIX/macOS Chromium process-group lifecycle, Keychain popup suppression,
 * `DevToolsActivePort` reader, POSIX `ps` liveness probe, and Arc/Vivaldi discovery helpers.
 *
 * Security & lifecycle invariants:
 * - Always launches macOS Chromium with `--use-mock-keychain` and `--password-store=basic`
 *   so background/takeover sessions never trigger macOS Keychain authorization popups.
 * - Uses `detached: true` + `activeChildGroups.track()` so `MainShutdownCoordinator`
 *   deterministically reaps all browser process groups on app quit.
 * - Never invokes Windows `tasklist`/`wmic`; uses POSIX `kill(pid, 0)` + `/bin/ps`.
 */

import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  isDetachedProcessGroupSupported,
  sendPosixSignalWithFallback,
  type ProcessKillFn,
} from '@closure/shared-contracts';
import { activeChildGroups } from '../../platform/activeChildGroups';
import { BrowserTerminationError } from './windowsProcess';

const execFileAsync = promisify(execFile);

export const MACOS_KEYCHAIN_SUPPRESSION_FLAGS: readonly string[] = Object.freeze([
  '--use-mock-keychain',
  '--password-store=basic',
]);

export interface MacosBrowserAppSpec {
  readonly backend: 'chrome' | 'edge' | 'brave';
  readonly bundle: string;
  readonly executableName: string;
  readonly label: string;
}

export const MACOS_BROWSER_APP_SPECS: readonly MacosBrowserAppSpec[] = Object.freeze([
  {
    backend: 'chrome',
    bundle: 'Google Chrome.app',
    executableName: 'Google Chrome',
    label: 'Google Chrome',
  },
  { backend: 'chrome', bundle: 'Chromium.app', executableName: 'Chromium', label: 'Chromium' },
  {
    backend: 'edge',
    bundle: 'Microsoft Edge.app',
    executableName: 'Microsoft Edge',
    label: 'Microsoft Edge',
  },
  {
    backend: 'brave',
    bundle: 'Brave Browser.app',
    executableName: 'Brave Browser',
    label: 'Brave Browser',
  },
  { backend: 'chrome', bundle: 'Arc.app', executableName: 'Arc', label: 'Arc' },
  { backend: 'chrome', bundle: 'Vivaldi.app', executableName: 'Vivaldi', label: 'Vivaldi' },
]);

export interface MacosChromiumLaunchArgsOptions {
  readonly profileDir: string;
  readonly width: number;
  readonly height: number;
  readonly platform?: NodeJS.Platform;
  /** Default: false on `darwin` (headed offscreen takeover supported), true on other POSIX (Linux). */
  readonly headless?: boolean;
}

export function buildPosixChromiumLaunchArgs(options: MacosChromiumLaunchArgsOptions): string[] {
  const platform = options.platform ?? process.platform;
  const isDarwin = platform === 'darwin';
  const headless = options.headless ?? !isDarwin;

  return [
    ...(headless ? ['--headless=new'] : ['--window-position=-32000,-32000']),
    `--user-data-dir=${options.profileDir}`,
    '--remote-debugging-port=0',
    '--remote-debugging-address=127.0.0.1',
    '--no-first-run',
    '--no-default-browser-check',
    '--no-startup-window',
    `--window-size=${options.width},${options.height}`,
    ...(isDarwin ? MACOS_KEYCHAIN_SUPPRESSION_FLAGS : []),
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    '--disable-background-networking',
    '--disable-extensions',
    '--disable-sync',
    '--disable-component-update',
    '--disable-breakpad',
    '--proxy-server=http://127.0.0.1:9',
    '--proxy-bypass-list=<-loopback>',
    '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
  ];
}

export interface DevToolsActivePortInfo {
  readonly port: number;
  readonly wsPath?: string;
  readonly endpointUrl: string;
}

/**
 * Reads Chromium's `<profileDir>/DevToolsActivePort` file.
 * Line 1 is the loopback port; optional line 2 is the browser WebSocket path (`/devtools/browser/...`).
 */
export async function readDevToolsActivePort(
  profileDir: string,
  readFileFn: (filePath: string, encoding: 'utf8') => Promise<string> = (p, enc) =>
    readFile(p, enc),
): Promise<DevToolsActivePortInfo | null> {
  const portFile = path.join(profileDir, 'DevToolsActivePort');
  try {
    const content = await readFileFn(portFile, 'utf8');
    const lines = content
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    const port = Number(lines[0]);
    if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
    const rawWsPath = lines[1];
    const wsPath = rawWsPath && rawWsPath.startsWith('/') ? rawWsPath : undefined;
    const endpointUrl = wsPath ? `ws://127.0.0.1:${port}${wsPath}` : `http://127.0.0.1:${port}`;
    return { port, ...(wsPath ? { wsPath } : {}), endpointUrl };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'EBUSY' || code === 'EACCES' || code === 'EPERM') {
      return null;
    }
    throw error;
  }
}

export interface PosixPsProbeDeps {
  readonly execFileAsyncFn?: (
    file: string,
    args: readonly string[],
    options: { timeout: number; encoding: 'utf8' },
  ) => Promise<{ stdout: string; stderr: string }>;
  readonly killFn?: ProcessKillFn;
}

export interface PosixPsProcessEntry {
  readonly pid: number;
  readonly stat: string;
  readonly comm: string;
}

export function parsePosixPsOutput(stdout: string): PosixPsProcessEntry[] {
  const entries: PosixPsProcessEntry[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^(\d+)\s+(\S+)\s+(.+)$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    if (!Number.isSafeInteger(pid) || pid <= 0) continue;
    entries.push({ pid, stat: match[2]!, comm: match[3]!.trim() });
  }
  return entries;
}

function isKillZeroAlive(pid: number, killFn: ProcessKillFn): boolean {
  try {
    killFn(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

/**
 * Probes a set of POSIX PIDs via `/bin/ps -p <pids> -o pid=,stat=,comm=` (macOS BSD `ps`
 * and Linux GNU `ps` compatible), filtering out exited and zombie (`Z*`) processes.
 * Falls back to `kill(pid, 0)` if `ps` is unavailable.
 */
export async function probePosixProcessIds(
  pids: readonly number[],
  deps: PosixPsProbeDeps = {},
): Promise<number[]> {
  const validPids = [...new Set(pids.filter((pid) => Number.isSafeInteger(pid) && pid > 0))];
  if (validPids.length === 0) return [];

  const killFn: ProcessKillFn = deps.killFn ?? ((p, sig) => process.kill(p, sig));
  const runExec =
    deps.execFileAsyncFn ?? ((file, args, opts) => execFileAsync(file, [...args], opts));

  try {
    const { stdout } = await runExec(
      '/bin/ps',
      ['-p', validPids.join(','), '-o', 'pid=', '-o', 'stat=', '-o', 'comm='],
      {
        timeout: 1_500,
        encoding: 'utf8',
      },
    );
    const parsed = parsePosixPsOutput(stdout);
    const live = new Set(
      parsed.filter((entry) => !entry.stat.toUpperCase().startsWith('Z')).map((entry) => entry.pid),
    );
    return validPids.filter((pid) => live.has(pid));
  } catch {
    return validPids.filter((pid) => isKillZeroAlive(pid, killFn));
  }
}

export async function probePosixProcessAlive(
  pid: number,
  deps: PosixPsProbeDeps = {},
): Promise<boolean> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  const live = await probePosixProcessIds([pid], deps);
  return live.includes(pid);
}

export interface OwnedPosixBrowserDeps extends PosixPsProbeDeps {
  readonly platform?: NodeJS.Platform;
  readonly spawn?: typeof spawn;
  readonly killGraceMs?: number;
  readonly forceKillMs?: number;
  /** Bounded grace window (ms) to keep polling `DevToolsActivePort` after a clean `code === 0` darwin relaunch exit (default 4000ms). */
  readonly cleanExitGraceMs?: number;
  readonly readFileFn?: (filePath: string, encoding: 'utf8') => Promise<string>;
}

export interface OwnedPosixBrowserProcess {
  readonly pid: number | undefined;
  readonly exitCode: number | null;
  readonly exited: Promise<void>;
  readonly wsReady: Promise<string>;
  readonly attachedPids: readonly number[];
  attach(rootPid: number, pids: readonly number[]): Promise<readonly number[]>;
  waitForCdpEndpoint(profileDir: string, deadlineMs: number, signal: AbortSignal): Promise<string>;
  close(): Promise<void>;
}

export function spawnOwnedMacosBrowser(
  executable: string,
  args: readonly string[],
  deps: OwnedPosixBrowserDeps = {},
): OwnedPosixBrowserProcess {
  const platform = deps.platform ?? process.platform;
  const spawnFn = deps.spawn ?? spawn;
  const killFn: ProcessKillFn = deps.killFn ?? ((pid, sig) => process.kill(pid, sig));
  const killGraceMs = deps.killGraceMs ?? 3_000;
  const forceKillMs = deps.forceKillMs ?? 3_000;
  const cleanExitGraceMs = deps.cleanExitGraceMs ?? 4_000;
  const detached = isDetachedProcessGroupSupported(platform);

  const child: ChildProcess = spawnFn(executable, [...args], {
    detached,
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let launcherUntrack: (() => void) | undefined;
  const adoptedUntracks: Array<() => void> = [];
  if (typeof child.pid === 'number' && child.pid > 0) {
    launcherUntrack = activeChildGroups.track(
      child.pid,
      platform === 'darwin' ? 'research-browser-macos' : 'research-browser-posix',
    );
  }

  let exitedFlag = child.exitCode !== null || child.signalCode !== null;
  let cleanLauncherExitedAt: number | undefined;
  let spawnErr: Error | undefined;
  let streamOutput = '';
  let stderrTail = '';
  let adoptedRootPid: number | undefined;
  const adoptedPidSet = new Set<number>();

  let resolveWs!: (wsUrl: string) => void;
  let rejectWs!: (error: Error) => void;
  const wsReady = new Promise<string>((resolve, reject) => {
    resolveWs = resolve;
    rejectWs = reject;
  });
  void wsReady.catch(() => undefined);

  const untrackLauncher = () => {
    launcherUntrack?.();
    launcherUntrack = undefined;
  };

  const untrackAll = () => {
    untrackLauncher();
    while (adoptedUntracks.length > 0) {
      adoptedUntracks.pop()?.();
    }
  };

  const exited = new Promise<void>((resolve) => {
    if (exitedFlag) {
      untrackLauncher();
      resolve();
      return;
    }
    const markDone = () => {
      exitedFlag = true;
      untrackLauncher();
      resolve();
    };
    child.once('exit', (code, sig) => {
      markDone();
      // On macOS, Chromium/Arc launchers may hand off to a relaunched browser process
      // and exit cleanly with code 0 before `DevToolsActivePort` appears. Only reject
      // `wsReady` immediately on non-zero exit, signal, or non-darwin platforms.
      if (platform === 'darwin' && code === 0 && !sig) {
        cleanLauncherExitedAt = Date.now();
        return;
      }
      rejectWs(
        new Error(`Owned POSIX browser exited before CDP (${code ?? sig}): ${stderrTail.trim()}`),
      );
    });
    child.once('error', (err) => {
      spawnErr = err;
      markDone();
      rejectWs(err);
    });
  });

  const onChunk = (chunk: Buffer | string, isStderr: boolean) => {
    const text = chunk.toString();
    if (isStderr) stderrTail = (stderrTail + text).slice(-16_384);
    streamOutput = (streamOutput + text).slice(-16_384);
    const match = /DevTools listening on (ws:\/\/[^\r\n\s]+)/.exec(streamOutput);
    if (match?.[1]) {
      resolveWs(match[1]);
    }
  };
  child.stderr?.on('data', (chunk) => onChunk(chunk, true));
  child.stdout?.on('data', (chunk) => onChunk(chunk, false));

  const collectTargetPids = (): number[] => {
    const set = new Set<number>();
    if (typeof child.pid === 'number' && child.pid > 0) set.add(child.pid);
    if (adoptedRootPid && adoptedRootPid > 0) set.add(adoptedRootPid);
    for (const pid of adoptedPidSet) set.add(pid);
    return [...set];
  };

  const anyTargetAlive = (): boolean => {
    if (!exitedFlag && typeof child.pid === 'number' && child.pid > 0) return true;
    for (const pid of collectTargetPids()) {
      if (pid === child.pid && exitedFlag) continue;
      if (isKillZeroAlive(pid, killFn)) return true;
    }
    return false;
  };

  const waitUntilAllGone = async (timeoutMs: number): Promise<boolean> => {
    if (!anyTargetAlive()) return true;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const remaining = Math.min(50, Math.max(1, deadline - Date.now()));
      await Promise.race([
        !exitedFlag ? exited : new Promise<void>(() => {}),
        new Promise<void>((resolve) => {
          const t = setTimeout(resolve, remaining);
          if (typeof (t as { unref?: () => void }).unref === 'function')
            (t as { unref: () => void }).unref();
        }),
      ]);
      if (!anyTargetAlive()) return true;
    }
    return !anyTargetAlive();
  };

  const signalAll = (signal: NodeJS.Signals) => {
    const targets = collectTargetPids();
    for (const pid of targets) {
      const useGroup = detached && (pid === child.pid || pid === adoptedRootPid);
      sendPosixSignalWithFallback(pid, signal, { killFn, detachedGroup: useGroup });
    }
  };

  let closing: Promise<void> | undefined;

  return {
    get pid() {
      return adoptedRootPid ?? child.pid;
    },
    get exitCode() {
      return child.exitCode;
    },
    exited,
    wsReady,
    get attachedPids() {
      return [...adoptedPidSet];
    },
    async attach(rootPid: number, pids: readonly number[]): Promise<readonly number[]> {
      if (!Number.isSafeInteger(rootPid) || rootPid <= 0) {
        throw new Error('Owned POSIX browser root PID invalid');
      }
      const normalized = [
        ...new Set([rootPid, ...pids].filter((pid) => Number.isSafeInteger(pid) && pid > 0)),
      ];
      adoptedRootPid = rootPid;
      for (const pid of normalized) {
        adoptedPidSet.add(pid);
      }
      if (rootPid !== child.pid) {
        adoptedUntracks.push(activeChildGroups.track(rootPid, 'research-browser-macos-root'));
      }
      return probePosixProcessIds(normalized, deps);
    },
    async waitForCdpEndpoint(
      profileDir: string,
      deadlineMs: number,
      signal: AbortSignal,
    ): Promise<string> {
      signal.throwIfAborted();
      if (spawnErr) throw spawnErr;

      let settled = false;
      const pollPortFile = (async (): Promise<string> => {
        const deadline = Date.now() + deadlineMs;
        while (!settled && Date.now() < deadline) {
          signal.throwIfAborted();
          const info = await readDevToolsActivePort(profileDir, deps.readFileFn);
          if (info) return info.endpointUrl;
          if (exitedFlag && !adoptedRootPid) {
            if (cleanLauncherExitedAt !== undefined) {
              if (Date.now() >= Math.min(deadline, cleanLauncherExitedAt + cleanExitGraceMs)) {
                throw new Error(
                  `Owned POSIX browser launcher exited cleanly (0) without publishing DevToolsActivePort: ${stderrTail.trim()}`,
                );
              }
            } else {
              throw new Error(
                `Owned POSIX browser exited before CDP (${child.exitCode ?? child.signalCode}): ${stderrTail.trim()}`,
              );
            }
          }
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, 50);
            if (typeof (t as { unref?: () => void }).unref === 'function')
              (t as { unref: () => void }).unref();
          });
        }
        throw new Error('Owned POSIX browser did not publish loopback CDP before launch deadline');
      })();
      void pollPortFile.catch(() => undefined);

      let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          wsReady,
          pollPortFile,
          new Promise<never>((_, reject) => {
            deadlineTimer = setTimeout(
              () =>
                reject(
                  new Error(
                    'Owned POSIX browser did not publish loopback CDP before launch deadline',
                  ),
                ),
              deadlineMs,
            );
          }),
        ]);
      } finally {
        settled = true;
        clearTimeout(deadlineTimer);
      }
    },
    close(): Promise<void> {
      closing ??= (async () => {
        try {
          if (anyTargetAlive()) {
            signalAll('SIGTERM');
            const exitedGracefully = await waitUntilAllGone(killGraceMs);
            if (!exitedGracefully) {
              signalAll('SIGKILL');
              const exitedForcefully = await waitUntilAllGone(forceKillMs);
              if (!exitedForcefully) {
                throw new BrowserTerminationError(
                  'Owned POSIX browser process group did not finish before shutdown deadline',
                );
              }
            }
          }
        } finally {
          untrackAll();
          child.stdout?.destroy();
          child.stderr?.destroy();
        }
      })();
      return closing;
    },
  };
}
