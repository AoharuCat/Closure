/**
 * macOS Gatekeeper `com.apple.quarantine` inspection, non-elevated user guidance,
 * and detached POSIX child-process helpers for managed research tools.
 *
 * Security invariants:
 * - Read-only inspection via `/usr/bin/xattr -p com.apple.quarantine <path>` (`shell: false`).
 * - Never silently strips quarantine attributes or invokes `sudo`; surfaces clear manual
 *   remediation instructions (`xattr -dr com.apple.quarantine '<path>'`).
 * - All managed tool verification/probe subprocesses use `detached: true` on POSIX +
 *   `activeChildGroups.track()` + `terminateProcessTree` cleanup on timeout.
 */

import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { isDetachedProcessGroupSupported, terminateProcessTree } from '@closure/shared-contracts';
import { activeChildGroups } from './activeChildGroups';

const execFileAsync = promisify(execFile);

export const MACOS_XATTR_EXECUTABLE = '/usr/bin/xattr';
export const MACOS_QUARANTINE_ATTR = 'com.apple.quarantine';
export const DEFAULT_MANAGED_TOOL_PROBE_TIMEOUT_MS = 2_500;
export const MACOS_YTDLP_PROBE_TIMEOUT_MS = 10_000;
export const DEFAULT_MANAGED_TOOL_VERIFY_TIMEOUT_MS = 20_000;

export interface MacosQuarantineCheckResult {
  readonly quarantined: boolean;
  readonly attrValue?: string;
  readonly command?: string;
  readonly guidance?: string;
}

export interface MacosQuarantineCheckDeps {
  readonly platform?: NodeJS.Platform;
  readonly timeoutMs?: number;
  readonly execFileAsyncFn?: (
    file: string,
    args: readonly string[],
    options: { timeout: number; encoding: 'utf8' },
  ) => Promise<{ stdout: string; stderr: string }>;
  readonly execFileSyncFn?: (
    file: string,
    args: readonly string[],
    options: { timeout: number; encoding: 'utf8'; stdio: ['ignore', 'pipe', 'pipe'] },
  ) => string;
}

export function shellQuotePosixSingle(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function formatMacosQuarantineGuidance(
  targetPath: string,
  toolLabel?: string,
): { command: string; guidance: string } {
  const quoted = shellQuotePosixSingle(targetPath);
  const command = `xattr -dr ${MACOS_QUARANTINE_ATTR} ${quoted}`;
  const subject = toolLabel ? `${toolLabel}（${targetPath}）` : targetPath;
  const guidance =
    `macOS Gatekeeper 已隔离 ${subject}（存在 ${MACOS_QUARANTINE_ATTR} 扩展属性），系统阻止了该可执行文件启动。` +
    `请在确认文件来源可信后，于「终端」运行以下命令解除隔离并重试：${command}`;
  return { command, guidance };
}

export async function inspectMacosQuarantineAsync(
  targetPath: string,
  deps: MacosQuarantineCheckDeps = {},
): Promise<MacosQuarantineCheckResult> {
  const platform = deps.platform ?? process.platform;
  if (platform !== 'darwin' || !targetPath.trim()) {
    return { quarantined: false };
  }
  const runExec =
    deps.execFileAsyncFn ?? ((file, args, opts) => execFileAsync(file, [...args], opts));
  try {
    const { stdout } = await runExec(
      MACOS_XATTR_EXECUTABLE,
      ['-p', MACOS_QUARANTINE_ATTR, targetPath],
      {
        timeout: deps.timeoutMs ?? 2_000,
        encoding: 'utf8',
      },
    );
    const attrValue = stdout.trim();
    if (!attrValue) return { quarantined: false };
    const { command, guidance } = formatMacosQuarantineGuidance(targetPath);
    return { quarantined: true, attrValue, command, guidance };
  } catch {
    return { quarantined: false };
  }
}

export function inspectMacosQuarantineSync(
  targetPath: string,
  deps: MacosQuarantineCheckDeps = {},
): MacosQuarantineCheckResult {
  const platform = deps.platform ?? process.platform;
  if (platform !== 'darwin' || !targetPath.trim()) {
    return { quarantined: false };
  }
  const runExecSync =
    deps.execFileSyncFn ?? ((file, args, opts) => execFileSync(file, [...args], opts));
  try {
    const stdout = runExecSync(MACOS_XATTR_EXECUTABLE, ['-p', MACOS_QUARANTINE_ATTR, targetPath], {
      timeout: deps.timeoutMs ?? 1_500,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const attrValue = stdout.trim();
    if (!attrValue) return { quarantined: false };
    const { command, guidance } = formatMacosQuarantineGuidance(targetPath);
    return { quarantined: true, attrValue, command, guidance };
  } catch {
    return { quarantined: false };
  }
}

export async function augmentMacosExecutionErrorWithQuarantine(
  targetPath: string,
  error: unknown,
  toolLabel?: string,
  deps: MacosQuarantineCheckDeps = {},
): Promise<Error> {
  const baseErr = error instanceof Error ? error : new Error(String(error));
  const check = await inspectMacosQuarantineAsync(targetPath, deps);
  if (!check.quarantined) return baseErr;
  const { guidance } = formatMacosQuarantineGuidance(targetPath, toolLabel);
  return new Error(`macos-quarantine-blocked: ${guidance}（原始错误：${baseErr.message}）`, {
    cause: baseErr,
  });
}

/**
 * Returns macOS Homebrew & user directories commonly holding `whisper.cpp` GGML models
 * (e.g. `brew install whisper-cpp` models under `/opt/homebrew/share/whisper-cpp`).
 */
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

/**
 * Resolves the version-probe timeout for a managed CLI binary.
 * On macOS, single-file PyInstaller `yt-dlp_macos` binaries require cold-start extraction
 * and need a 10s probe budget instead of the default 2.5s budget.
 */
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

/**
 * Runs a short-lived managed tool probe or verification command inside a detached POSIX
 * process group tracked by `activeChildGroups`, ensuring clean tree termination on timeout.
 */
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
