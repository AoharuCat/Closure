import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { readFile, readlink } from 'node:fs/promises';
import path from 'node:path';
import { foldPathForDenyOrKey, terminateProcessTree } from '@closure/shared-contracts';
import { getLogger } from '../../logger';

export interface LiveProcessIdentity {
  readonly pid: number;
  readonly executablePath: string;
  readonly createTime: string;
}

export interface WindowsJobGuardianAttachResult {
  readonly attached: boolean;
  readonly pid: number;
  readonly executablePath?: string;
  readonly createTime?: string;
  readonly reason?: string;
}

export interface WindowsJobGuardianHandle {
  readonly attached: Promise<WindowsJobGuardianAttachResult>;
  dispose(): Promise<void>;
}

export interface AttachWindowsJobGuardianOptions {
  readonly childPid: number;
  readonly parentPid?: number;
  readonly expectedExecutablePath?: string;
  readonly attachTimeoutMs?: number;
  readonly platform?: NodeJS.Platform;
  readonly spawnFn?: (
    command: string,
    args: readonly string[],
    options: {
      env: NodeJS.ProcessEnv;
      windowsHide: true;
      stdio: ['pipe', 'pipe', 'pipe'];
    },
  ) => ChildProcessWithoutNullStreams;
}

export type AttachWindowsJobGuardianFn = (
  options: AttachWindowsJobGuardianOptions,
) => WindowsJobGuardianHandle;

export interface InspectProcessIdentityOptions {
  readonly platform?: NodeJS.Platform;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly readFileFn?: (filePath: string, encoding: 'utf8') => Promise<string>;
  readonly readlinkFn?: (filePath: string) => Promise<string>;
  readonly execFileFn?: (
    file: string,
    args: readonly string[],
    options: {
      env?: NodeJS.ProcessEnv;
      timeout?: number;
      windowsHide?: boolean;
      maxBuffer?: number;
      signal?: AbortSignal;
    },
  ) => Promise<{ stdout: string; stderr: string }>;
}

export type InspectProcessIdentityFn = (
  pid: number,
  options?: InspectProcessIdentityOptions,
) => Promise<LiveProcessIdentity | null>;

const DEFAULT_ATTACH_TIMEOUT_MS = 10_000;
const DEFAULT_INSPECT_TIMEOUT_MS = 8_000;

/**
 * Hidden Win32 Job Object guardian script.
 *
 * All dynamic arguments are passed strictly through environment variables
 * (`CLOSURE_JOB_CHILD_PID`, `CLOSURE_JOB_PARENT_PID`, `CLOSURE_JOB_EXPECTED_EXE`)
 * — zero string interpolation into script source.
 *
 * Lifecycle:
 * 1. Opens target child process, verifies its full executable path matches
 *    `CLOSURE_JOB_EXPECTED_EXE` (case-insensitive) when provided, and reads its
 *    immutable kernel FILETIME creation timestamp (`GetProcessTimes`).
 * 2. Creates an unnamed Windows Job Object configured with
 *    `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE (0x2000)` and assigns the child.
 * 3. Emits one single-line JSON acknowledgement to stdout and flushes.
 * 4. Sleeps at 0% CPU in `WaitForMultipleObjects([parentHandle, childHandle])`:
 *    - If Electron Main crashes or is force-killed (`parentHandle` signaled),
 *      immediately calls `TerminateJobObject` + closes the Job handle so the
 *      kernel reaps the child and any descendants within milliseconds.
 *    - If the child exits normally (`childHandle` signaled), releases handles
 *      and exits cleanly with code 0.
 */
const WINDOWS_JOB_GUARDIAN_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
  '$OutputEncoding = [System.Text.Encoding]::UTF8',
  "Add-Type -TypeDefinition @'",
  'using System;',
  'using System.Globalization;',
  'using System.IO;',
  'using System.Runtime.InteropServices;',
  'using System.Text;',
  'public static class ClosureLlamaJobGuardian {',
  '  public const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000u;',
  '  public const int JobObjectExtendedLimitInformation = 9;',
  '  public const uint PROCESS_TERMINATE = 0x0001u;',
  '  public const uint PROCESS_SET_QUOTA = 0x0100u;',
  '  public const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000u;',
  '  public const uint SYNCHRONIZE = 0x00100000u;',
  '  public const uint INFINITE = 0xFFFFFFFFu;',
  '  [StructLayout(LayoutKind.Sequential)]',
  '  public struct JOBOBJECT_BASIC_LIMIT_INFORMATION {',
  '    public long PerProcessUserTimeLimit;',
  '    public long PerJobUserTimeLimit;',
  '    public uint LimitFlags;',
  '    public UIntPtr MinimumWorkingSetSize;',
  '    public UIntPtr MaximumWorkingSetSize;',
  '    public uint ActiveProcessLimit;',
  '    public UIntPtr Affinity;',
  '    public uint PriorityClass;',
  '    public uint SchedulingClass;',
  '  }',
  '  [StructLayout(LayoutKind.Sequential)]',
  '  public struct IO_COUNTERS {',
  '    public ulong ReadOperationCount;',
  '    public ulong WriteOperationCount;',
  '    public ulong OtherOperationCount;',
  '    public ulong ReadTransferCount;',
  '    public ulong WriteTransferCount;',
  '    public ulong OtherTransferCount;',
  '  }',
  '  [StructLayout(LayoutKind.Sequential)]',
  '  public struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {',
  '    public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;',
  '    public IO_COUNTERS IoInfo;',
  '    public UIntPtr ProcessMemoryLimit;',
  '    public UIntPtr JobMemoryLimit;',
  '    public UIntPtr PeakProcessMemoryUsed;',
  '    public UIntPtr PeakJobMemoryUsed;',
  '  }',
  '  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]',
  '  public static extern IntPtr CreateJobObjectW(IntPtr lpJobAttributes, string lpName);',
  '  [DllImport("kernel32.dll", SetLastError = true)]',
  '  public static extern bool SetInformationJobObject(IntPtr hJob, int infoClass, ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION info, uint length);',
  '  [DllImport("kernel32.dll", SetLastError = true)]',
  '  public static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);',
  '  [DllImport("kernel32.dll", SetLastError = true)]',
  '  public static extern bool TerminateJobObject(IntPtr hJob, uint uExitCode);',
  '  [DllImport("kernel32.dll", SetLastError = true)]',
  '  public static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, uint dwProcessId);',
  '  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]',
  '  public static extern bool QueryFullProcessImageNameW(IntPtr hProcess, uint dwFlags, StringBuilder lpExeName, ref uint lpdwSize);',
  '  [DllImport("kernel32.dll", SetLastError = true)]',
  '  public static extern bool GetProcessTimes(IntPtr hProcess, out long lpCreationTime, out long lpExitTime, out long lpKernelTime, out long lpUserTime);',
  '  [DllImport("kernel32.dll", SetLastError = true)]',
  '  public static extern uint WaitForMultipleObjects(uint nCount, IntPtr[] lpHandles, bool bWaitAll, uint dwMilliseconds);',
  '  [DllImport("kernel32.dll", SetLastError = true)]',
  '  public static extern bool CloseHandle(IntPtr hObject);',
  '  private static string JsonEscape(string s) {',
  '    if (s == null) return "";',
  '    return s.Replace("\\\\", "\\\\\\\\").Replace("\\"", "\\\\\\"").Replace("\\r", "").Replace("\\n", "");',
  '  }',
  '  public static int Run(uint childPid, uint parentPid, string expectedExe) {',
  '    IntPtr child = IntPtr.Zero;',
  '    IntPtr parent = IntPtr.Zero;',
  '    IntPtr job = IntPtr.Zero;',
  '    try {',
  '      child = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, false, childPid);',
  '      if (child == IntPtr.Zero) {',
  '        Console.Out.WriteLine("{\\"attached\\":false,\\"reason\\":\\"open-child-failed:" + Marshal.GetLastWin32Error() + "\\"}");',
  '        Console.Out.Flush();',
  '        return 2;',
  '      }',
  '      var sb = new StringBuilder(32768);',
  '      uint len = (uint)sb.Capacity;',
  '      if (!QueryFullProcessImageNameW(child, 0, sb, ref len)) {',
  '        Console.Out.WriteLine("{\\"attached\\":false,\\"reason\\":\\"query-image-failed:" + Marshal.GetLastWin32Error() + "\\"}");',
  '        Console.Out.Flush();',
  '        return 3;',
  '      }',
  '      string actualExe = sb.ToString();',
  '      if (!string.IsNullOrEmpty(expectedExe)) {',
  '        string normActual = Path.GetFullPath(actualExe);',
  '        string normExpected = Path.GetFullPath(expectedExe);',
  '        if (!string.Equals(normActual, normExpected, StringComparison.OrdinalIgnoreCase)) {',
  '          Console.Out.WriteLine("{\\"attached\\":false,\\"reason\\":\\"executable-mismatch\\"}");',
  '          Console.Out.Flush();',
  '          return 4;',
  '        }',
  '      }',
  '      long createFt, exitFt, kernelFt, userFt;',
  '      if (!GetProcessTimes(child, out createFt, out exitFt, out kernelFt, out userFt)) {',
  '        Console.Out.WriteLine("{\\"attached\\":false,\\"reason\\":\\"query-times-failed:" + Marshal.GetLastWin32Error() + "\\"}");',
  '        Console.Out.Flush();',
  '        return 5;',
  '      }',
  '      string createStr = createFt.ToString(CultureInfo.InvariantCulture);',
  '      parent = OpenProcess(SYNCHRONIZE, false, parentPid);',
  '      if (parent == IntPtr.Zero) {',
  '        Console.Out.WriteLine("{\\"attached\\":false,\\"executablePath\\":\\"" + JsonEscape(actualExe) + "\\",\\"createTime\\":\\"" + createStr + "\\",\\"reason\\":\\"open-parent-failed:" + Marshal.GetLastWin32Error() + "\\"}");',
  '        Console.Out.Flush();',
  '        return 6;',
  '      }',
  '      job = CreateJobObjectW(IntPtr.Zero, null);',
  '      if (job == IntPtr.Zero) {',
  '        Console.Out.WriteLine("{\\"attached\\":false,\\"executablePath\\":\\"" + JsonEscape(actualExe) + "\\",\\"createTime\\":\\"" + createStr + "\\",\\"reason\\":\\"create-job-failed:" + Marshal.GetLastWin32Error() + "\\"}");',
  '        Console.Out.Flush();',
  '        return 7;',
  '      }',
  '      var info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();',
  '      info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;',
  '      uint size = (uint)Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));',
  '      if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, ref info, size)) {',
  '        Console.Out.WriteLine("{\\"attached\\":false,\\"executablePath\\":\\"" + JsonEscape(actualExe) + "\\",\\"createTime\\":\\"" + createStr + "\\",\\"reason\\":\\"set-job-info-failed:" + Marshal.GetLastWin32Error() + "\\"}");',
  '        Console.Out.Flush();',
  '        return 8;',
  '      }',
  '      if (!AssignProcessToJobObject(job, child)) {',
  '        Console.Out.WriteLine("{\\"attached\\":false,\\"executablePath\\":\\"" + JsonEscape(actualExe) + "\\",\\"createTime\\":\\"" + createStr + "\\",\\"reason\\":\\"assign-job-failed:" + Marshal.GetLastWin32Error() + "\\"}");',
  '        Console.Out.Flush();',
  '        return 9;',
  '      }',
  '      Console.Out.WriteLine("{\\"attached\\":true,\\"pid\\":" + childPid + ",\\"executablePath\\":\\"" + JsonEscape(actualExe) + "\\",\\"createTime\\":\\"" + createStr + "\\"}");',
  '      Console.Out.Flush();',
  '      uint waitRes = WaitForMultipleObjects(2, new IntPtr[] { parent, child }, false, INFINITE);',
  '      if (waitRes == 0u) {',
  '        TerminateJobObject(job, 1u);',
  '      }',
  '      return 0;',
  '    } finally {',
  '      if (job != IntPtr.Zero) CloseHandle(job);',
  '      if (parent != IntPtr.Zero) CloseHandle(parent);',
  '      if (child != IntPtr.Zero) CloseHandle(child);',
  '    }',
  '  }',
  '}',
  "'@",
  '$childPid = [uint32]$env:CLOSURE_JOB_CHILD_PID',
  '$parentPid = [uint32]$env:CLOSURE_JOB_PARENT_PID',
  '$expectedExe = $env:CLOSURE_JOB_EXPECTED_EXE',
  '$code = [ClosureLlamaJobGuardian]::Run($childPid, $parentPid, $expectedExe)',
  'exit $code',
].join('\n');

const WINDOWS_INSPECT_PROCESS_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
  '$OutputEncoding = [System.Text.Encoding]::UTF8',
  "Add-Type -TypeDefinition @'",
  'using System;',
  'using System.Globalization;',
  'using System.Runtime.InteropServices;',
  'using System.Text;',
  'public static class ClosureProcInspect {',
  '  public const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000u;',
  '  [DllImport("kernel32.dll", SetLastError = true)]',
  '  public static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, uint dwProcessId);',
  '  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]',
  '  public static extern bool QueryFullProcessImageNameW(IntPtr hProcess, uint dwFlags, StringBuilder lpExeName, ref uint lpdwSize);',
  '  [DllImport("kernel32.dll", SetLastError = true)]',
  '  public static extern bool GetProcessTimes(IntPtr hProcess, out long lpCreationTime, out long lpExitTime, out long lpKernelTime, out long lpUserTime);',
  '  [DllImport("kernel32.dll", SetLastError = true)]',
  '  public static extern bool CloseHandle(IntPtr hObject);',
  '  private static string JsonEscape(string s) {',
  '    if (s == null) return "";',
  '    return s.Replace("\\\\", "\\\\\\\\").Replace("\\"", "\\\\\\"").Replace("\\r", "").Replace("\\n", "");',
  '  }',
  '  public static void Inspect(uint pid) {',
  '    IntPtr h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);',
  '    if (h == IntPtr.Zero) { Console.Out.WriteLine("null"); return; }',
  '    try {',
  '      var sb = new StringBuilder(32768);',
  '      uint len = (uint)sb.Capacity;',
  '      long createFt, exitFt, kernelFt, userFt;',
  '      if (!QueryFullProcessImageNameW(h, 0, sb, ref len) || !GetProcessTimes(h, out createFt, out exitFt, out kernelFt, out userFt)) {',
  '        Console.Out.WriteLine("null");',
  '        return;',
  '      }',
  '      Console.Out.WriteLine("{\\"pid\\":" + pid + ",\\"executablePath\\":\\"" + JsonEscape(sb.ToString()) + "\\",\\"createTime\\":\\"" + createFt.ToString(CultureInfo.InvariantCulture) + "\\"}");',
  '    } finally { CloseHandle(h); }',
  '  }',
  '}',
  "'@",
  '[ClosureProcInspect]::Inspect([uint32]$env:CLOSURE_INSPECT_PID)',
].join('\n');

let cachedGuardianEncoded: string | undefined;
let cachedInspectEncoded: string | undefined;

function encodePowerShellScript(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64');
}

function resolveCanonicalWindowsExecutable(exePath: string): string {
  const resolved = path.win32.resolve(exePath);
  try {
    return typeof realpathSync.native === 'function'
      ? realpathSync.native(resolved)
      : realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function getGuardianEncodedCommand(): string {
  return (cachedGuardianEncoded ??= encodePowerShellScript(WINDOWS_JOB_GUARDIAN_SCRIPT));
}

function getInspectEncodedCommand(): string {
  return (cachedInspectEncoded ??= encodePowerShellScript(WINDOWS_INSPECT_PROCESS_SCRIPT));
}

function baseWindowsEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ['SystemRoot', 'WINDIR', 'PATH', 'TEMP', 'TMP', 'COMSPEC', 'PATHEXT']) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return { ...env, ...extra };
}

function defaultExecFileAsync(
  file: string,
  args: readonly string[],
  options: {
    env?: NodeJS.ProcessEnv;
    timeout?: number;
    windowsHide?: boolean;
    maxBuffer?: number;
    signal?: AbortSignal;
  },
): Promise<{ stdout: string; stderr: string }> {
  if (options.signal?.aborted) {
    return Promise.reject(
      options.signal.reason ??
        Object.assign(new Error('Process inspection aborted'), { name: 'AbortError' }),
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

export function isPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'EPERM';
  }
}

export function sameNormalizedExecutablePath(
  a: string,
  b: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!a.trim() || !b.trim()) return false;
  if (platform === 'win32') {
    const normA = foldPathForDenyOrKey(path.win32.resolve(a.trim()), 'win32');
    const normB = foldPathForDenyOrKey(path.win32.resolve(b.trim()), 'win32');
    return normA === normB;
  }
  return (
    foldPathForDenyOrKey(path.posix.resolve(a.trim()), platform) ===
    foldPathForDenyOrKey(path.posix.resolve(b.trim()), platform)
  );
}

/** Parse Linux `/proc/<pid>/stat` field 22 (`starttime` jiffies), handling spaces/parens inside `(comm)`. */
export function parseLinuxProcStatStartTime(statContent: string): string | null {
  const closeParen = statContent.lastIndexOf(')');
  if (closeParen === -1) return null;
  const startTime = statContent
    .slice(closeParen + 1)
    .trim()
    .split(/\s+/)[19];
  return startTime && /^\d+$/.test(startTime) ? startTime : null;
}

/**
 * Inspects a live OS process's exact full executable path and immutable creation
 * timestamp for strict three-factor orphan verification.
 */
export async function inspectLiveProcessIdentity(
  pid: number,
  options: InspectProcessIdentityOptions = {},
): Promise<LiveProcessIdentity | null> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  if (options.signal?.aborted) return null;
  const platform = options.platform ?? process.platform;
  const timeout = Math.max(500, options.timeoutMs ?? DEFAULT_INSPECT_TIMEOUT_MS);
  const execFn = options.execFileFn ?? defaultExecFileAsync;

  try {
    if (platform === 'win32') {
      const { stdout } = await execFn(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-WindowStyle',
          'Hidden',
          '-EncodedCommand',
          getInspectEncodedCommand(),
        ],
        {
          env: baseWindowsEnv({ CLOSURE_INSPECT_PID: String(pid) }),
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
    }

    if (platform === 'linux') {
      const readFileProc = options.readFileFn ?? ((p: string, enc: 'utf8') => readFile(p, enc));
      const readlinkProc = options.readlinkFn ?? ((p: string) => readlink(p));
      try {
        const [statText, exePath] = await Promise.all([
          readFileProc(`/proc/${pid}/stat`, 'utf8'),
          readlinkProc(`/proc/${pid}/exe`),
        ]);
        const startTime = parseLinuxProcStatStartTime(statText);
        const trimmedExe = exePath.trim();
        if (startTime && trimmedExe)
          return { pid, executablePath: trimmedExe, createTime: startTime };
      } catch {
        // Fall back to `ps` when /proc is unavailable or restricted.
      }
    }

    // POSIX fallback (macOS / non-/proc Linux): on macOS use `comm=` so paths with spaces are preserved intact.
    const psColumns = platform === 'darwin' ? 'lstart=,comm=' : 'lstart=,args=';
    const { stdout } = await execFn('ps', ['-p', String(pid), '-o', psColumns], {
      env: { ...process.env, LC_ALL: 'C', LANG: 'C' },
      timeout,
      maxBuffer: 256 * 1024,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    const line = stdout.trim();
    if (!line) return null;
    const match = /^([A-Za-z]{3}\s+[A-Za-z]{3}\s+\d+\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.*)$/.exec(
      line,
    );
    if (!match) return null;
    const createTime = match[1]!.trim().replace(/\s+/g, ' ');
    let executablePath =
      platform === 'darwin' ? match[2]!.trim() : (match[2]!.trim().split(/\s+/)[0] ?? '').trim();
    if (platform === 'linux') {
      try {
        executablePath = await (options.readlinkFn ?? readlink)(`/proc/${pid}/exe`);
      } catch {
        /* Fall back to argv[0]. */
      }
    }
    if (!executablePath || !createTime) return null;
    return { pid, executablePath, createTime };
  } catch {
    return null;
  }
}

export async function terminateProcessByPid(
  pid: number,
  options: {
    platform?: NodeJS.Platform;
    signal?: AbortSignal;
    execFileFn?: InspectProcessIdentityOptions['execFileFn'];
    killFn?: (pid: number, signal?: NodeJS.Signals | number) => void;
    graceMs?: number;
    sleepFn?: (ms: number) => Promise<void>;
  } = {},
): Promise<void> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return;
  if (options.signal?.aborted) return;
  const platform = options.platform ?? process.platform;
  const execFn = options.execFileFn ?? defaultExecFileAsync;
  const killFn =
    options.killFn ??
    ((targetPid: number, sig?: NodeJS.Signals | number) => {
      process.kill(targetPid, sig);
    });

  if (platform === 'win32') {
    try {
      await execFn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        timeout: 5_000,
        windowsHide: true,
        ...(options.signal ? { signal: options.signal } : {}),
      });
      return;
    } catch {
      if (options.signal?.aborted) return;
      // Fall back to direct SIGKILL if taskkill reported already exited or failed.
    }
    if (options.signal?.aborted) return;
    try {
      killFn(pid, 'SIGKILL');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
        throw error;
      }
    }
    return;
  }

  await terminateProcessTree(pid, {
    platform,
    graceSignal: 'SIGTERM',
    graceMs: options.graceMs ?? 1500,
    forceKillWaitMs: options.sleepFn ? 10 : 300,
    detachedGroup: true,
    unrefTimers: true,
    killFn: (targetPid, sig) => {
      killFn(targetPid, sig);
    },
    ...(options.sleepFn ? { sleepFn: options.sleepFn } : {}),
  });
}

/**
 * Attaches a managed Windows child process to a dedicated hidden Win32 Job Object
 * (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`) that automatically terminates the child
 * if the parent Electron process crashes or is force-killed.
 *
 * Non-blocking: starts immediately alongside the spawned child and resolves
 * `attached` with the kernel-verified `{ executablePath, createTime }` so the
 * caller can write `runtime.lease.json` without spawning a second helper.
 */
export function attachWindowsJobGuardian(
  options: AttachWindowsJobGuardianOptions,
): WindowsJobGuardianHandle {
  const platform = options.platform ?? process.platform;
  const childPid = options.childPid;
  const parentPid = options.parentPid ?? process.pid;

  if (platform !== 'win32' || !Number.isSafeInteger(childPid) || childPid <= 0) {
    return {
      attached: Promise.resolve({
        attached: false,
        pid: childPid,
        reason: platform !== 'win32' ? 'non-windows' : 'invalid-pid',
      }),
      dispose: async () => {},
    };
  }

  const spawnFn =
    options.spawnFn ??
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
  let resolveAttached!: (result: WindowsJobGuardianAttachResult) => void;
  const finish = (result: WindowsJobGuardianAttachResult) => {
    if (settled) return;
    settled = true;
    if (timeoutHandle) {
      clearTimeout(timeoutHandle);
      timeoutHandle = undefined;
    }
    resolveAttached(result);
  };

  const attached = new Promise<WindowsJobGuardianAttachResult>((resolve) => {
    resolveAttached = resolve;
    const timeoutMs = Math.max(1_000, options.attachTimeoutMs ?? DEFAULT_ATTACH_TIMEOUT_MS);
    timeoutHandle = setTimeout(() => {
      finish({ attached: false, pid: childPid, reason: 'attach-timeout' });
    }, timeoutMs);
    (timeoutHandle as { unref?: () => void }).unref?.();

    try {
      guardian = spawnFn(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-WindowStyle',
          'Hidden',
          '-EncodedCommand',
          getGuardianEncodedCommand(),
        ],
        {
          env: baseWindowsEnv({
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
    guardian.stdout.setEncoding('utf8');
    guardian.stdout.on('data', (chunk: string) => {
      if (settled) return;
      stdoutBuffer += chunk;
      const newlineIdx = stdoutBuffer.indexOf('\n');
      if (newlineIdx === -1) return;
      const line = stdoutBuffer.slice(0, newlineIdx).trim();
      try {
        const parsed = JSON.parse(line) as {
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
    let stderrBuffer = '';
    guardian.stderr.setEncoding('utf8');
    guardian.stderr.on('data', (chunk: string) => {
      if (stderrBuffer.length < 1024) {
        stderrBuffer += chunk.slice(0, 1024 - stderrBuffer.length);
      }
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
      // Called ONLY after the managed child process has exited; give the guardian
      // a short window to notice childHandle signaling and exit cleanly on its own.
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
        } catch (error) {
          getLogger().warn({ err: error }, 'failed to stop local-llama windows job guardian');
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
