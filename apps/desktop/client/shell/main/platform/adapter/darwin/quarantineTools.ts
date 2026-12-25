/**
 * Managed research tool helpers for macOS Gatekeeper quarantine guidance, Whisper model
 * search directories, cold-start probe timeouts, and detached POSIX child execution.
 *
 * ZERO Electron imports; delegates `xattr` inspection to `shellAndProxy.inspectDarwinQuarantine`.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { isDetachedProcessGroupSupported, terminateProcessTree } from '@closure/shared-contracts';
import { activeChildGroups } from '../../activeChildGroups';
import { inspectDarwinQuarantine, type DarwinShellAndProxyDeps } from './shellAndProxy';

export const DEFAULT_MANAGED_TOOL_PROBE_TIMEOUT_MS = 2_500;
export const MACOS_YTDLP_PROBE_TIMEOUT_MS = 10_000;
export const DEFAULT_MANAGED_TOOL_VERIFY_TIMEOUT_MS = 20_000;

export async function augmentMacosExecutionErrorWithQuarantine(
  targetPath: string,
  error: unknown,
  toolLabel?: string,
  deps: DarwinShellAndProxyDeps & { readonly platform?: NodeJS.Platform } = {},
): Promise<Error> {
  const baseErr = error instanceof Error ? error : new Error(String(error));
  const platform = deps.platform ?? process.platform;
  if (platform !== 'darwin' || !targetPath.trim()) return baseErr;
  const check = await inspectDarwinQuarantine(targetPath, deps);
  if (!check.quarantined) return baseErr;
  const subject = toolLabel ? `${toolLabel}（${targetPath}）` : targetPath;
  return new Error(
    `macos-quarantine-blocked: ${check.guidance ?? subject}（原始错误：${baseErr.message}）`,
    { cause: baseErr },
  );
}

export function getMacosWhisperModelDirs(
  homedir: string,
  platform: NodeJS.Platform = process.platform,
): string[] {
  if (platform !== 'darwin') return [];
  const normHome = homedir.replace(/\\/g, '/').replace(/\/+$/, '');
  return [
    '/opt/homebrew/share/whisper-cpp',
    '/opt/homebrew/share/whisper-cpp/models',
    '/usr/local/share/whisper-cpp',
    '/usr/local/share/whisper-cpp/models',
    path.posix.join(normHome, '.cache', 'whisper'),
    path.posix.join(normHome, 'Library', 'Application Support', 'whisper-cpp'),
  ];
}

export function resolveManagedToolProbeTimeoutMs(
  executablePath: string,
  platform: NodeJS.Platform = process.platform,
): number {
  const base = path.basename(executablePath).toLowerCase();
  if (platform === 'darwin' && (base === 'yt-dlp' || base === 'yt-dlp_macos')) {
    return MACOS_YTDLP_PROBE_TIMEOUT_MS;
  }
  return DEFAULT_MANAGED_TOOL_PROBE_TIMEOUT_MS;
}

export interface RunManagedChildExecOptions {
  readonly cwd?: string;
  readonly timeoutMs: number;
  readonly platform?: NodeJS.Platform;
  readonly label: string;
  readonly spawnFn?: typeof spawn;
}

export async function runManagedChildExecAsync(
  executable: string,
  args: readonly string[],
  options: RunManagedChildExecOptions,
): Promise<string> {
  const platform = options.platform ?? process.platform;
  const detached = isDetachedProcessGroupSupported(platform);
  const spawnFn = options.spawnFn ?? spawn;
  const child: ChildProcess = spawnFn(executable, [...args], {
    cwd: options.cwd ?? path.dirname(executable),
    windowsHide: true,
    shell: false,
    detached,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const untrack = activeChildGroups.track(child.pid, options.label);
  let childClosed = child.exitCode !== null || child.signalCode !== null;
  let stdout = '';
  let stderr = '';
  let timedOut = false;

  const timer = setTimeout(() => {
    timedOut = true;
    if (typeof child.pid === 'number' && child.pid > 0 && !childClosed) {
      void terminateProcessTree(child.pid, {
        platform,
        graceSignal: 'SIGTERM',
        graceMs: 800,
        forceKillWaitMs: 250,
        detachedGroup: detached,
        unrefTimers: true,
        isExited: () => childClosed,
      }).catch(() => undefined);
    }
  }, options.timeoutMs);
  if (typeof (timer as { unref?: () => void }).unref === 'function') {
    (timer as { unref: () => void }).unref();
  }

  child.stdout?.on('data', (chunk: Buffer | string) => {
    if (stdout.length < 512 * 1024) stdout += chunk.toString();
  });
  child.stderr?.on('data', (chunk: Buffer | string) => {
    if (stderr.length < 512 * 1024) stderr += chunk.toString();
  });

  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      if (childClosed) {
        resolve(child.exitCode);
        return;
      }
      child.once('error', (err) => {
        childClosed = true;
        untrack();
        reject(err);
      });
      child.once('close', (exitCode) => {
        childClosed = true;
        untrack();
        resolve(exitCode);
      });
    });
    if (timedOut) {
      throw new Error(
        `managed-tool-probe-timeout (${options.timeoutMs}ms): ${path.basename(executable)}`,
      );
    }
    if (code !== 0) {
      throw new Error(`managed-tool-exit-${code ?? 'null'}: ${stderr.trim().slice(0, 240)}`);
    }
    return `${stdout}\n${stderr}`.trim();
  } finally {
    clearTimeout(timer);
    untrack();
  }
}
