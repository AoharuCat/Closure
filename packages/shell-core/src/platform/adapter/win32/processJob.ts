/**
 * Windows process management primitives — ZERO Electron imports.
 *
 * Encapsulates Win32 CIM process snapshots, kernel `QueryFullProcessImageNameW` +
 * `GetProcessTimes` identity inspection, and `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`
 * Job Object guardian attachment.
 */

import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import type {
  AttachProcessGuardianOptions,
  InspectProcessIdentityOptions,
  LiveProcessIdentity,
  ProcessGuardianAttachResult,
  ProcessGuardianHandle,
  ProcessIdentity,
} from '../types';
import {
  getWindowsInspectProcessEncodedCommand,
  getWindowsJobGuardianEncodedCommand,
} from './jobScripts';
import { resolveWindowsPowerShellExecutable, runWin32PowerShellQuery } from './psQuerySession';

export { resolveWindowsPowerShellExecutable };

const DEFAULT_ATTACH_TIMEOUT_MS = 10_000;
const DEFAULT_INSPECT_TIMEOUT_MS = 8_000;

export interface Win32ExecFileOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly timeout?: number;
  readonly windowsHide?: boolean;
  readonly maxBuffer?: number;
  readonly signal?: AbortSignal;
}

export type Win32ExecFileFn = (
  file: string,
  args: readonly string[],
  options: Win32ExecFileOptions,
) => Promise<{ stdout: string; stderr: string }>;

export interface Win32ProcessDeps {
  readonly execFileFn?: Win32ExecFileFn;
  readonly spawnFn?: (
    command: string,
    args: readonly string[],
    options: {
      env: NodeJS.ProcessEnv;
      windowsHide: true;
      stdio: ['pipe', 'pipe', 'pipe'];
    },
  ) => ChildProcessWithoutNullStreams;
  readonly env?: NodeJS.ProcessEnv;
}

const BASE_WIN_ENV_ALLOWLIST = new Set([
  'systemroot',
  'windir',
  'path',
  'temp',
  'tmp',
  'comspec',
  'pathext',
  'psmodulepath',
  'userprofile',
  'localappdata',
  'appdata',
]);

function baseWindowsEnv(
  baseEnv: NodeJS.ProcessEnv,
  extra: Record<string, string>,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value !== undefined && BASE_WIN_ENV_ALLOWLIST.has(key.toLowerCase())) {
      env[key] = value;
    }
  }
  return { ...env, ...extra };
}

function resolveCanonicalWindowsExecutable(exePath: string): string {
  const resolved = path.win32.resolve(exePath);
  try {
    // sync-fs-allow: canonical exe path check before spawning Win32 Job Object guardian
    return typeof realpathSync.native === 'function'
      ? realpathSync.native(resolved)
      : realpathSync(resolved); // sync-fs-allow: canonical exe path check
  } catch {
    return resolved;
  }
}

export function defaultWin32ExecFile(
  file: string,
  args: readonly string[],
  options: Win32ExecFileOptions,
): Promise<{ stdout: string; stderr: string }> {
  if (options.signal?.aborted) {
    return Promise.reject(
      options.signal.reason ??
        Object.assign(new Error('Process operation aborted'), { name: 'AbortError' }),
    );
  }
  return new Promise((resolve, reject) => {
    execFile(
      file,
      [...args],
      {
        encoding: 'utf8',
        env: options.env,
        timeout: options.timeout,
        windowsHide: options.windowsHide ?? true,
        maxBuffer: options.maxBuffer ?? 1024 * 1024,
        ...(options.signal ? { signal: options.signal } : {}),
      },
      (error, stdout, stderr) => {
        if (error) {
          reject(error);
          return;
        }
        resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
      },
    );
  });
}

function parseCimProcessRows(stdout: string): ProcessIdentity[] {
  const trimmed = stdout.trim();
  if (!trimmed) return [];
  const parsed = JSON.parse(trimmed) as unknown;
  const list = Array.isArray(parsed) ? parsed : [parsed];
  return list.flatMap((entry): ProcessIdentity[] => {
    const e = entry as {
      ProcessId?: unknown;
      ParentProcessId?: unknown;
      Name?: unknown;
      CommandLine?: unknown;
      CreationIso?: unknown;
    };
    if (typeof e.ProcessId !== 'number' || typeof e.ParentProcessId !== 'number') return [];
    return [
      {
        pid: e.ProcessId,
        parentPid: e.ParentProcessId,
        name: typeof e.Name === 'string' ? e.Name : '',
        commandLine: typeof e.CommandLine === 'string' ? e.CommandLine : null,
        creationIso: typeof e.CreationIso === 'string' ? e.CreationIso : '',
      },
    ];
  });
}

export async function snapshotWindowsProcesses(
  deps: Win32ProcessDeps = {},
): Promise<readonly ProcessIdentity[]> {
  const env = deps.env ?? process.env;
  const script = [
    'Get-CimInstance Win32_Process |',
    'Select-Object ProcessId, ParentProcessId, Name, CommandLine,',
    "@{n='CreationIso';e={if ($_.CreationDate) { $_.CreationDate.ToString('o') } else { '' }}} |",
    'ConvertTo-Json -Compress',
  ].join(' ');
  const stdout = deps.execFileFn
    ? (
        await deps.execFileFn(
          resolveWindowsPowerShellExecutable(env),
          ['-NoProfile', '-NonInteractive', '-Command', script],
          { maxBuffer: 32 * 1024 * 1024, timeout: 60_000, windowsHide: true },
        )
      ).stdout
    : await runWin32PowerShellQuery(script, { env, timeoutMs: 60_000 });
  return parseCimProcessRows(stdout);
}

/** Single-PID CIM identity query (avoids enumerating every OS process on Windows). */
export async function getWindowsProcessIdentity(
  pid: number,
  deps: Win32ProcessDeps = {},
): Promise<ProcessIdentity | undefined> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
  const env = deps.env ?? process.env;
  const script = [
    `Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" |`,
    'Select-Object ProcessId, ParentProcessId, Name, CommandLine,',
    "@{n='CreationIso';e={if ($_.CreationDate) { $_.CreationDate.ToString('o') } else { '' }}} |",
    'ConvertTo-Json -Compress',
  ].join(' ');
  const stdout = deps.execFileFn
    ? (
        await deps.execFileFn(
          resolveWindowsPowerShellExecutable(env),
          ['-NoProfile', '-NonInteractive', '-Command', script],
          { maxBuffer: 1024 * 1024, timeout: 30_000, windowsHide: true },
        )
      ).stdout
    : await runWin32PowerShellQuery(script, { env, timeoutMs: 30_000 });
  return parseCimProcessRows(stdout).find((row) => row.pid === pid);
}

export async function inspectWindowsProcessIdentity(
  pid: number,
  options: InspectProcessIdentityOptions = {},
  deps: Win32ProcessDeps = {},
): Promise<LiveProcessIdentity | null> {
  if (!Number.isSafeInteger(pid) || pid <= 0 || options.signal?.aborted) return null;
  const execFn = deps.execFileFn ?? defaultWin32ExecFile;
  const env = deps.env ?? process.env;
  const timeout = Math.max(500, options.timeoutMs ?? DEFAULT_INSPECT_TIMEOUT_MS);
  try {
    const { stdout } = await execFn(
      resolveWindowsPowerShellExecutable(env),
      [
        '-NoProfile',
        '-NonInteractive',
        '-WindowStyle',
        'Hidden',
        '-EncodedCommand',
        getWindowsInspectProcessEncodedCommand(),
      ],
      {
        env: baseWindowsEnv(env, { CLOSURE_INSPECT_PID: String(pid) }),
        timeout,
        windowsHide: true,
        maxBuffer: 256 * 1024,
        ...(options.signal ? { signal: options.signal } : {}),
      },
    );
    const trimmed = stdout.trim();
    if (!trimmed || trimmed === 'null') return null;
    const parsed = JSON.parse(trimmed) as {
      pid?: unknown;
      executablePath?: unknown;
      createTime?: unknown;
    };
    if (
      typeof parsed.pid === 'number' &&
      parsed.pid === pid &&
      typeof parsed.executablePath === 'string' &&
      parsed.executablePath.trim().length > 0 &&
      typeof parsed.createTime === 'string' &&
      parsed.createTime.trim().length > 0
    ) {
      return {
        pid: parsed.pid,
        executablePath: parsed.executablePath.trim(),
        createTime: parsed.createTime.trim(),
      };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Queries whether a Windows process has a hidden main window (`MainWindowHandle === 0`).
 * Returns `undefined` when unavailable or exited.
 */
export async function isWindowsProcessWindowHidden(
  pid: number,
  deps: Win32ProcessDeps = {},
): Promise<boolean | undefined> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
  const env = deps.env ?? process.env;
  const script = `(Get-Process -Id ${pid} -ErrorAction SilentlyContinue).MainWindowHandle | ConvertTo-Json -Compress`;
  try {
    const stdout = deps.execFileFn
      ? (
          await deps.execFileFn(
            resolveWindowsPowerShellExecutable(env),
            ['-NoProfile', '-NonInteractive', '-Command', script],
            { timeout: 30_000, windowsHide: true },
          )
        ).stdout
      : await runWin32PowerShellQuery(script, { env, timeoutMs: 30_000 });
    const parsed = JSON.parse(stdout.trim() || 'null') as unknown;
    if (parsed === null || parsed === undefined) return undefined;
    const handle = typeof parsed === 'number' ? parsed : Number.parseInt(String(parsed), 10);
    if (!Number.isFinite(handle)) return undefined;
    return handle === 0;
  } catch {
    return undefined;
  }
}

export function attachWindowsProcessGuardian(
  options: AttachProcessGuardianOptions,
  deps: Win32ProcessDeps = {},
): ProcessGuardianHandle {
  const childPid = options.childPid;
  const parentPid = options.parentPid ?? process.pid;
  const env = deps.env ?? process.env;

  if (!Number.isSafeInteger(childPid) || childPid <= 0) {
    return {
      attached: Promise.resolve({ attached: false, pid: childPid, reason: 'invalid-pid' }),
      dispose: async () => {},
    };
  }

  const spawnFn =
    deps.spawnFn ??
    ((command, args, opts) =>
      spawn(command, [...args], {
        env: opts.env,
        windowsHide: opts.windowsHide,
        shell: false,
        stdio: opts.stdio,
      }));

  let guardian: ChildProcessWithoutNullStreams | undefined;
  let exited = false;
  let exitResolve!: () => void;
  const exitPromise = new Promise<void>((resolve) => {
    exitResolve = resolve;
  });

  let settled = false;
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  let resolveAttached!: (result: ProcessGuardianAttachResult) => void;
  const finish = (result: ProcessGuardianAttachResult) => {
    if (settled) return;
    settled = true;
    if (timeoutHandle) {
      clearTimeout(timeoutHandle);
      timeoutHandle = undefined;
    }
    resolveAttached(result);
  };

  const attached = new Promise<ProcessGuardianAttachResult>((resolve) => {
    resolveAttached = resolve;
    const timeoutMs = Math.max(1_000, options.attachTimeoutMs ?? DEFAULT_ATTACH_TIMEOUT_MS);
    timeoutHandle = setTimeout(() => {
      finish({ attached: false, pid: childPid, reason: 'attach-timeout' });
    }, timeoutMs);
    (timeoutHandle as { unref?: () => void }).unref?.();

    try {
      guardian = spawnFn(
        resolveWindowsPowerShellExecutable(env),
        [
          '-NoProfile',
          '-NonInteractive',
          '-WindowStyle',
          'Hidden',
          '-EncodedCommand',
          getWindowsJobGuardianEncodedCommand(),
        ],
        {
          env: baseWindowsEnv(env, {
            CLOSURE_JOB_CHILD_PID: String(childPid),
            CLOSURE_JOB_PARENT_PID: String(parentPid),
            ...(options.expectedExecutablePath
              ? {
                  CLOSURE_JOB_EXPECTED_EXE: resolveCanonicalWindowsExecutable(
                    options.expectedExecutablePath,
                  ),
                }
              : {}),
          }),
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
        },
      );
      guardian.stdin.end();
    } catch (error) {
      exited = true;
      exitResolve();
      finish({
        attached: false,
        pid: childPid,
        reason: error instanceof Error ? error.message : 'spawn-failed',
      });
      return;
    }

    let stdoutBuffer = '';
    let stderrBuffer = '';
    guardian.stdout.setEncoding('utf8');
    guardian.stdout.on('data', (chunk: string) => {
      if (settled) return;
      stdoutBuffer += chunk;
      const newlineIdx = stdoutBuffer.indexOf('\n');
      if (newlineIdx === -1) return;
      try {
        const parsed = JSON.parse(stdoutBuffer.slice(0, newlineIdx).trim()) as {
          attached?: unknown;
          executablePath?: unknown;
          createTime?: unknown;
          reason?: unknown;
        };
        finish({
          attached: parsed.attached === true,
          pid: childPid,
          ...(typeof parsed.executablePath === 'string' && parsed.executablePath.trim()
            ? { executablePath: parsed.executablePath.trim() }
            : {}),
          ...(typeof parsed.createTime === 'string' && parsed.createTime.trim()
            ? { createTime: parsed.createTime.trim() }
            : {}),
          ...(typeof parsed.reason === 'string' && parsed.reason.trim()
            ? { reason: parsed.reason.trim() }
            : {}),
        });
      } catch {
        finish({ attached: false, pid: childPid, reason: 'invalid-guardian-json' });
      }
    });
    guardian.stderr.setEncoding('utf8');
    guardian.stderr.on('data', (chunk: string) => {
      if (stderrBuffer.length < 1024) stderrBuffer += chunk.slice(0, 1024 - stderrBuffer.length);
    });
    guardian.once('error', (error) => {
      exited = true;
      exitResolve();
      finish({
        attached: false,
        pid: childPid,
        reason: error instanceof Error ? error.message : 'guardian-error',
      });
    });
    guardian.once('close', (code) => {
      exited = true;
      exitResolve();
      if (!settled) {
        const detail = stderrBuffer.trim().replace(/\s+/g, ' ').slice(0, 300);
        finish({
          attached: false,
          pid: childPid,
          reason: detail
            ? `guardian-exited:${String(code)}:${detail}`
            : `guardian-exited:${String(code)}`,
        });
      }
    });
  });

  return {
    attached,
    async dispose(): Promise<void> {
      if (!guardian || exited) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        exitPromise,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 300);
          (timer as { unref?: () => void }).unref?.();
        }),
      ]);
      if (timer) clearTimeout(timer);
      if (!exited) {
        try {
          guardian.kill('SIGKILL');
        } catch {
          // Best-effort cleanup
        }
        await Promise.race([
          exitPromise,
          new Promise<void>((resolve) => {
            const fallback = setTimeout(resolve, 500);
            (fallback as { unref?: () => void }).unref?.();
          }),
        ]);
      }
      finish({ attached: false, pid: childPid, reason: 'guardian-disposed' });
    },
  };
}
