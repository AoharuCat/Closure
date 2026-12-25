/**
 * POSIX owned process-group carrier skeleton for local MinerU runtime integration,
 * plus honest macOS capability reporting (`checksumCalibrated: false` Fail-Closed).
 *
 * Security & honesty invariants:
 * - Never fabricates uncalibrated SHA-256 digests for macOS MinerU bundles.
 * - Spawns child processes in a detached POSIX process group (`detached: true`)
 *   and tracks every PID in `activeChildGroups` so app shutdown reaps the entire tree.
 * - Terminates via `terminateProcessTree` (`SIGTERM` -> grace -> `SIGKILL`) and verifies
 *   zero surviving processes before allowing `close()`.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import {
  isDetachedProcessGroupSupported,
  terminateProcessTree,
  type ProcessKillFn,
} from '@closure/shared-contracts';
import { activeChildGroups } from '@closure/shell-core/platform/activeChildGroups';
import type { OwnedWindowsLaunch, OwnedWindowsProcess } from './ownedWindowsProcess';

export type OwnedPosixLaunch = OwnedWindowsLaunch;
export type OwnedPosixProcess = OwnedWindowsProcess;

export interface MineruPosixPlatformSupport {
  readonly supported: boolean;
  readonly platformUnsupported: boolean;
  readonly checksumCalibrated: boolean;
  readonly expectedSha256: null;
  readonly reason?: 'unsupported-target';
  readonly guidance?: string;
}

/**
 * Honest macOS / non-Windows MinerU production support probe.
 * macOS local MinerU binaries are not yet checksum-calibrated (`checksumCalibrated: false`),
 * so callers must remain Fail-Closed and guide users toward Online MinerU API or Apple Vision OCR.
 */
export function describeMineruPosixPlatformSupport(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): MineruPosixPlatformSupport {
  if (platform === 'win32' && arch === 'x64') {
    return {
      supported: true,
      platformUnsupported: false,
      checksumCalibrated: true,
      expectedSha256: null,
    };
  }
  if (platform === 'darwin') {
    return {
      supported: false,
      platformUnsupported: true,
      checksumCalibrated: false,
      expectedSha256: null,
      reason: 'unsupported-target',
      guidance:
        'macOS 暂未提供已校准的本地 MinerU 运行时（checksumCalibrated: false）。请在「设置 → 联网研究」配置在线 MinerU API；扫描版 PDF 与本地图片将自动使用 macOS Apple Vision 原生离线 OCR。',
    };
  }
  return {
    supported: false,
    platformUnsupported: true,
    checksumCalibrated: false,
    expectedSha256: null,
    reason: 'unsupported-target',
    guidance:
      '当前平台暂未提供已校准的本地 MinerU 运行时（checksumCalibrated: false），请在「设置 → 联网研究」配置在线 MinerU API。',
  };
}

export interface CreateOwnedPosixProcessInput {
  readonly cwd: string;
  readonly environment: Readonly<Record<string, string>>;
  readonly platform?: NodeJS.Platform;
  readonly spawnFn?: typeof spawn;
  readonly killFn?: ProcessKillFn;
  readonly terminateTreeFn?: (pid: number) => Promise<unknown>;
}

function isPosixPidAlive(pid: number, killFn: ProcessKillFn): boolean {
  try {
    killFn(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

/**
 * Creates a detached POSIX process-group carrier with the same strict ownership state
 * machine as `OwnedWindowsProcess`: `ready -> start -> stop -> join -> close`.
 */
export function createOwnedPosixProcess(input: CreateOwnedPosixProcessInput): OwnedPosixProcess {
  const platform = input.platform ?? process.platform;
  if (platform === 'win32') {
    throw new Error('mineru-owned-posix-platform-invalid');
  }
  if (!path.isAbsolute(input.cwd)) {
    throw new Error('mineru-owned-path-not-absolute');
  }

  const spawnFn = input.spawnFn ?? spawn;
  const killFn: ProcessKillFn = input.killFn ?? ((pid, sig) => process.kill(pid, sig));
  const detached = isDetachedProcessGroupSupported(platform);

  let child: ChildProcess | undefined;
  let trackedPid: number | undefined;
  let untrackGroup: (() => void) | undefined;
  let running = false;
  let sealed = false;
  let launchSent = false;
  let childExited = false;
  let empty = false;
  let starting: Promise<void> | undefined;
  let stopping: Promise<void> | undefined;
  let releasing: Promise<void> | undefined;
  let exitResolve: (() => void) | undefined;
  let exitedPromise: Promise<void> = Promise.resolve();

  const cleanupTracking = () => {
    untrackGroup?.();
    untrackGroup = undefined;
  };

  return {
    ready: Promise.resolve(),
    isRunning: () => running && !sealed && !childExited,
    start(launch: OwnedPosixLaunch): Promise<void> {
      if (sealed || starting) {
        return Promise.reject(new Error('mineru-owned-launch-sealed-or-entered'));
      }
      if (!path.isAbsolute(launch.executable) || !path.isAbsolute(launch.cwd)) {
        return Promise.reject(new Error('mineru-owned-path-not-absolute'));
      }
      launchSent = true;
      starting = new Promise<void>((resolve, reject) => {
        const mergedEnv: NodeJS.ProcessEnv = {
          ...input.environment,
          ...launch.environment,
        };
        if (!mergedEnv.TMPDIR && mergedEnv.TEMP) {
          mergedEnv.TMPDIR = mergedEnv.TEMP;
        }
        const proc = spawnFn(launch.executable, [...launch.args], {
          cwd: launch.cwd,
          env: mergedEnv,
          shell: false,
          detached,
          stdio: 'ignore',
        });
        child = proc;
        trackedPid = typeof proc.pid === 'number' && proc.pid > 0 ? proc.pid : undefined;
        if (trackedPid) {
          untrackGroup = activeChildGroups.track(trackedPid, 'mineru-owned-posix');
        }
        exitedPromise = new Promise<void>((res) => {
          exitResolve = res;
        });

        let settled = false;
        const finishStart = (err?: Error) => {
          if (settled) return;
          settled = true;
          if (err) {
            running = false;
            childExited = true;
            cleanupTracking();
            exitResolve?.();
            reject(err);
          } else {
            running = !sealed && !childExited;
            resolve();
          }
        };

        proc.once('error', (err) => {
          finishStart(err);
        });
        proc.once('exit', () => {
          running = false;
          childExited = true;
          cleanupTracking();
          exitResolve?.();
          if (!settled) {
            finishStart(new Error('mineru-owned-posix-exited-during-start'));
          }
        });

        if (trackedPid) {
          finishStart();
        } else {
          proc.once('spawn', () => {
            trackedPid = typeof proc.pid === 'number' && proc.pid > 0 ? proc.pid : undefined;
            if (trackedPid && !untrackGroup) {
              untrackGroup = activeChildGroups.track(trackedPid, 'mineru-owned-posix');
            }
            finishStart();
          });
        }
      });
      return starting;
    },
    stop(): Promise<void> {
      sealed = true;
      running = false;
      if (!launchSent || !trackedPid || childExited) {
        cleanupTracking();
        return Promise.resolve();
      }
      const pid = trackedPid;
      stopping ??= (async () => {
        if (input.terminateTreeFn) {
          await input.terminateTreeFn(pid);
        } else {
          await terminateProcessTree(pid, {
            platform,
            graceSignal: 'SIGTERM',
            graceMs: 1_500,
            forceKillWaitMs: 300,
            detachedGroup: detached,
            unrefTimers: true,
            isExited: () => childExited,
            killFn,
          });
        }
      })().catch((error: unknown) => {
        stopping = undefined;
        throw error;
      });
      return stopping;
    },
    async join(timeoutMs: number): Promise<{ empty: boolean }> {
      if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000) {
        throw new Error('mineru-owner-join-timeout-invalid');
      }
      if (!sealed) {
        throw new Error('mineru-owner-join-before-stop');
      }
      if (empty) return { empty: true };
      if (!launchSent || !trackedPid) {
        empty = true;
        return { empty: true };
      }
      if (stopping) {
        await stopping;
      }
      const pid = trackedPid;
      const deadline = Date.now() + timeoutMs;
      while (!childExited && isPosixPidAlive(pid, killFn) && Date.now() < deadline) {
        const waitMs = Math.min(50, Math.max(1, deadline - Date.now()));
        await Promise.race([
          exitedPromise,
          new Promise<void>((resolve) => {
            const t = setTimeout(resolve, waitMs);
            if (typeof (t as { unref?: () => void }).unref === 'function')
              (t as { unref: () => void }).unref();
          }),
        ]);
      }
      empty = childExited || !isPosixPidAlive(pid, killFn);
      if (empty) cleanupTracking();
      return { empty };
    },
    close(): Promise<void> {
      if (!empty || !sealed) {
        return Promise.reject(new Error('mineru-owner-close-before-empty'));
      }
      releasing ??= Promise.resolve().then(() => {
        cleanupTracking();
        child = undefined;
      });
      return releasing;
    },
  };
}
