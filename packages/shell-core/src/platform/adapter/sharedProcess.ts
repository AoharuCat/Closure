/**
 * Shared cross-platform process identity helpers — ZERO Electron imports.
 */

import path from 'node:path';
import {
  isDetachedProcessGroupSupported,
  terminateProcessTree,
  type TerminateProcessTreeOptions,
} from '@closure/shared-contracts';

export function isPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException | undefined)?.code === 'EPERM';
  }
}

export function sameNormalizedExecutablePath(
  left: string,
  right: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!left || !right) return false;
  if (platform === 'win32') {
    return path.win32.resolve(left).toLowerCase() === path.win32.resolve(right).toLowerCase();
  }
  if (platform === 'darwin') {
    return (
      path.posix.resolve(left).normalize('NFC').toLowerCase() ===
      path.posix.resolve(right).normalize('NFC').toLowerCase()
    );
  }
  return path.posix.resolve(left) === path.posix.resolve(right);
}

/** Parses field 22 (`starttime`) from Linux `/proc/<pid>/stat` (safe around spaces/parens in `comm`). */
export function parseLinuxProcStatStartTime(statContent: string): string | null {
  const closeIdx = statContent.lastIndexOf(')');
  if (closeIdx === -1) return null;
  const tail = statContent.slice(closeIdx + 1).trim();
  const fields = tail.split(/\s+/);
  const startTime = fields[19];
  return startTime && /^\d+$/.test(startTime) ? startTime : null;
}

/** Terminates a process tree by PID via `shared-contracts` `terminateProcessTree` (Windows taskkill / POSIX PGID). */
export async function terminateProcessByPid(
  pid: number,
  options: TerminateProcessTreeOptions & { readonly timeoutMs?: number } = {},
): Promise<boolean> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return true;
  const platform = options.platform ?? process.platform;
  try {
    await terminateProcessTree(pid, {
      platform,
      graceSignal: 'SIGTERM',
      graceMs: Math.max(500, Math.min(options.timeoutMs ?? 1500, 10_000)),
      forceKillWaitMs: 300,
      detachedGroup: isDetachedProcessGroupSupported(platform),
      unrefTimers: true,
      ...options,
    });
    return !options.killFn ? !isPidAlive(pid) : true;
  } catch {
    return !options.killFn ? !isPidAlive(pid) : false;
  }
}
