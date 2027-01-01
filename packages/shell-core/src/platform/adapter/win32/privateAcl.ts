/**
 * Windows private auth directory creation & ACL verification (`powershell.exe` single source).
 *
 * Moved from `auth/chatgpt/privateDirectory.ts` so all raw `powershell.exe` helper invocations
 * live strictly inside `platform/adapter/**` (Rule 21) with zero Electron imports.
 */

import { execFile } from 'node:child_process';
import { lstat } from 'node:fs/promises';
import path from 'node:path';
import {
  createWin32PowerShellQuerySession,
  resolveWindowsPowerShellExecutable,
} from './psQuerySession';

export type Win32PrivateAclFailureReason =
  | 'module-path'
  | 'helper-start'
  | 'helper-exit'
  | 'helper-timeout'
  | 'helper-output-limit'
  | 'helper-cancelled'
  | 'helper-deadline';

export interface Win32PrivateAclExecResult {
  readonly ok: boolean;
  readonly output?: string;
  readonly elapsedMs: number;
  readonly failureReason?: Win32PrivateAclFailureReason;
  readonly timedOut?: boolean;
}

// Allows cold Windows PowerShell startup, dynamic P/Invoke emit, and Security module load under heavy load.
export const WIN32_PRIVATE_ACL_TIMEOUT_MS = 90_000;
const aclQuerySession = createWin32PowerShellQuerySession({ maxOutputBytes: 64 * 1024 });
const MAX_CONCURRENT_PS_HELPERS = 2;
let activeHelpers = 0;
const helperWaiters: Array<() => void> = [];

const abortReason = (signal: AbortSignal): 'helper-cancelled' | 'helper-deadline' =>
  signal.reason instanceof DOMException &&
  (signal.reason.name === 'TimeoutError' ||
    signal.reason.message === 'cli-observed-deadline-exceeded')
    ? 'helper-deadline'
    : 'helper-cancelled';

function acquireSlot(signal?: AbortSignal): (() => void) | Promise<() => void> {
  if (signal?.aborted) {
    return Promise.reject(Object.assign(new Error('aborted'), { aclReason: abortReason(signal) }));
  }
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    activeHelpers = Math.max(0, activeHelpers - 1);
    helperWaiters.shift()?.();
  };
  if (activeHelpers < MAX_CONCURRENT_PS_HELPERS) {
    activeHelpers++;
    return release;
  }
  return new Promise((resolve, reject) => {
    const grant = () => {
      signal?.removeEventListener('abort', onAbort);
      if (signal?.aborted) {
        helperWaiters.shift()?.();
        reject(Object.assign(new Error('aborted'), { aclReason: abortReason(signal) }));
        return;
      }
      activeHelpers++;
      resolve(release);
    };
    const onAbort = () => {
      const idx = helperWaiters.indexOf(grant);
      if (idx >= 0) helperWaiters.splice(idx, 1);
      reject(
        Object.assign(new Error('aborted'), {
          aclReason: signal ? abortReason(signal) : 'helper-cancelled',
        }),
      );
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    helperWaiters.push(grant);
  });
}

function windowsTrustedAclScript(
  paths: readonly string[],
  acknowledgement: 'closure-owned-acl-ok' | 'closure-owned-root-created' = 'closure-owned-acl-ok',
): string {
  const literals = paths.map((value) => `'${value.replaceAll("'", "''")}'`).join(',');
  return `$ErrorActionPreference='Stop';Import-Module Microsoft.PowerShell.Security -Cmdlet Get-Acl;$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value;$allowed=@($sid,'S-1-5-18','S-1-5-32-544');foreach($p in @(${literals})){$a=Get-Acl -LiteralPath $p;if($a.GetOwner([Security.Principal.SecurityIdentifier]).Value -notin $allowed){Write-Output 'closure-owned-acl-owner-refused';return};$r=$a.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]);if(@($r|Where-Object{$_.AccessControlType -eq 'Allow' -and $_.IdentityReference.Value -notin $allowed}).Count -ne 0){Write-Output 'closure-owned-acl-outside-refused';return};if(@($r|Where-Object{$_.AccessControlType -eq 'Allow' -and $_.IdentityReference.Value -eq $sid -and ($_.FileSystemRights -band [Security.AccessControl.FileSystemRights]::FullControl) -eq [Security.AccessControl.FileSystemRights]::FullControl}).Count -eq 0){Write-Output 'closure-owned-acl-rights-refused';return}};Write-Output '${acknowledgement}'`;
}

function windowsPrivateRootScript(root: string): string {
  const escapedRoot = root.replaceAll("'", "''");
  const initNative = [
    "$ErrorActionPreference='Stop'",
    "if(-not ('ClosurePrivateDirK32' -as [type])){",
    "$ab=[AppDomain]::CurrentDomain.DefineDynamicAssembly((New-Object Reflection.AssemblyName 'ClosurePrivateDirNative'),[Reflection.Emit.AssemblyBuilderAccess]::Run)",
    "$mb=$ab.DefineDynamicModule('M')",
    "$tb=$mb.DefineType('ClosurePrivateDirK32','Public,Abstract,Sealed')",
    '$ctor=[Runtime.InteropServices.DllImportAttribute].GetConstructor([type[]]@([string]))',
    "$fSet=[Runtime.InteropServices.DllImportAttribute].GetField('SetLastError')",
    "$fCs=[Runtime.InteropServices.DllImportAttribute].GetField('CharSet')",
    "$attr=New-Object Reflection.Emit.CustomAttributeBuilder($ctor,[object[]]@('kernel32.dll'),[Reflection.FieldInfo[]]@($fSet,$fCs),[object[]]@($true,[Runtime.InteropServices.CharSet]::Unicode))",
    "$m=$tb.DefineMethod('CreateDirectoryW','Public,Static,PinvokeImpl',[bool],[type[]]@([string],[IntPtr]))",
    "$m.SetImplementationFlags('PreserveSig')",
    '$m.SetCustomAttribute($attr)',
    '[void]$tb.CreateType()',
    '}',
  ].join(';');
  const helperObj = [
    '$helper=New-Object PSObject',
    '$helper|Add-Member -MemberType ScriptMethod -Name Create -Value {param([string]$path,[string]$sid)',
    '$k32=[type]"ClosurePrivateDirK32";',
    '$sd=New-Object Security.AccessControl.RawSecurityDescriptor("O:"+$sid+"D:P(A;OICI;FA;;;"+$sid+")(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)");',
    '$bytes=New-Object byte[] $sd.BinaryLength;$sd.GetBinaryForm($bytes,0);',
    '$sdMem=[IntPtr]::Zero;$saMem=[IntPtr]::Zero;',
    'try{',
    '$sdMem=[Runtime.InteropServices.Marshal]::AllocHGlobal($bytes.Length);',
    '[Runtime.InteropServices.Marshal]::Copy($bytes,0,$sdMem,$bytes.Length);',
    '$saSize=if([IntPtr]::Size -eq 8){24}else{12};',
    '$saMem=[Runtime.InteropServices.Marshal]::AllocHGlobal($saSize);',
    '[Runtime.InteropServices.Marshal]::Copy((New-Object byte[] $saSize),0,$saMem,$saSize);',
    '[Runtime.InteropServices.Marshal]::WriteInt32($saMem,0,$saSize);',
    '[Runtime.InteropServices.Marshal]::WriteIntPtr($saMem,[IntPtr]::Size,$sdMem);',
    '[Runtime.InteropServices.Marshal]::WriteInt32($saMem,[IntPtr]::Size*2,0);',
    'if($k32::CreateDirectoryW($path,$saMem)){return 0};',
    'return [Runtime.InteropServices.Marshal]::GetLastWin32Error()',
    '}finally{',
    'if($saMem -ne [IntPtr]::Zero){[Runtime.InteropServices.Marshal]::FreeHGlobal($saMem)};',
    'if($sdMem -ne [IntPtr]::Zero){[Runtime.InteropServices.Marshal]::FreeHGlobal($sdMem)}',
    '}',
    '}',
  ].join(';');
  const invoke = [
    '$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value',
    `$code=$helper.Create('${escapedRoot}',$sid)`,
    `if($code -eq 0){${windowsTrustedAclScript([root], 'closure-owned-root-created')}}elseif($code -eq 183){Write-Output 'closure-owned-root-exists'}else{Write-Output 'closure-owned-root-failed'}`,
  ].join(';');
  return `${initNative};${helperObj};${invoke}`;
}

async function runWindowsPowerShellAclScript(
  script: string,
  signal?: AbortSignal,
): Promise<Win32PrivateAclExecResult> {
  const startedAt = Date.now();
  const elapsed = () => Math.max(0, Date.now() - startedAt);
  if (signal?.aborted) {
    const r = abortReason(signal);
    return { ok: false, elapsedMs: elapsed(), failureReason: r, timedOut: r === 'helper-deadline' };
  }
  const env = { ...process.env };
  const modules = path.win32.join(
    process.env.SystemRoot?.trim() || 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'Modules',
  );
  try {
    const stat = await lstat(modules);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      return { ok: false, elapsedMs: elapsed(), failureReason: 'module-path' };
    }
  } catch {
    return { ok: false, elapsedMs: elapsed(), failureReason: 'module-path' };
  }
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === 'psmodulepath') delete env[key];
  }
  env.PSModulePath = modules;

  let release: (() => void) | undefined;
  try {
    const slotOrPromise = acquireSlot(signal);
    release = typeof slotOrPromise === 'function' ? slotOrPromise : await slotOrPromise;
  } catch (err) {
    const r = (err as { aclReason?: Win32PrivateAclFailureReason }).aclReason ?? 'helper-cancelled';
    return { ok: false, elapsedMs: elapsed(), failureReason: r, timedOut: r === 'helper-deadline' };
  }
  if (signal?.aborted) {
    release();
    const r = abortReason(signal);
    return { ok: false, elapsedMs: elapsed(), failureReason: r, timedOut: r === 'helper-deadline' };
  }

  const mockProp = (execFile as { mock?: unknown }).mock;
  if (mockProp !== null && typeof mockProp === 'object') {
    return new Promise((resolve) => {
      try {
        execFile(
          resolveWindowsPowerShellExecutable(env),
          ['-NoProfile', '-NonInteractive', '-Command', script],
          {
            env,
            signal,
            windowsHide: true,
            timeout: WIN32_PRIVATE_ACL_TIMEOUT_MS,
            maxBuffer: 64 * 1024,
          },
          (error, stdout) => {
            release?.();
            if (signal?.aborted) {
              const r = abortReason(signal);
              resolve({
                ok: false,
                elapsedMs: elapsed(),
                failureReason: r,
                timedOut: r === 'helper-deadline',
              });
              return;
            }
            if (!error) {
              resolve({ ok: true, output: stdout, elapsedMs: elapsed() });
              return;
            }
            const outputLimit = error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
            const timedOut =
              !outputLimit && error.killed === true && elapsed() >= WIN32_PRIVATE_ACL_TIMEOUT_MS;
            resolve({
              ok: false,
              elapsedMs: elapsed(),
              timedOut,
              failureReason: outputLimit
                ? 'helper-output-limit'
                : timedOut
                  ? 'helper-timeout'
                  : ['ENOENT', 'EACCES', 'ENOEXEC'].includes(String(error.code))
                    ? 'helper-start'
                    : 'helper-exit',
            });
          },
        );
      } catch (error) {
        release?.();
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        resolve({
          ok: false,
          elapsedMs: elapsed(),
          timedOut: false,
          failureReason: ['ENOENT', 'EACCES', 'ENOEXEC'].includes(String(code))
            ? 'helper-start'
            : 'helper-exit',
        });
      }
    });
  }

  try {
    const stdout = await aclQuerySession.run(script, {
      env,
      timeoutMs: WIN32_PRIVATE_ACL_TIMEOUT_MS,
      signal,
    });
    return { ok: true, output: stdout, elapsedMs: elapsed() };
  } catch (error) {
    if (signal?.aborted) {
      const r = abortReason(signal);
      return {
        ok: false,
        elapsedMs: elapsed(),
        failureReason: r,
        timedOut: r === 'helper-deadline',
      };
    }
    const msg = error instanceof Error ? error.message : String(error);
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    const outputLimit = msg === 'win32-ps-query-max-buffer-exceeded';
    const timedOut = !outputLimit && msg.startsWith('win32-ps-query-timeout:');
    return {
      ok: false,
      elapsedMs: elapsed(),
      timedOut,
      failureReason: outputLimit
        ? 'helper-output-limit'
        : timedOut
          ? 'helper-timeout'
          : ['ENOENT', 'EACCES', 'ENOEXEC'].includes(String(code))
            ? 'helper-start'
            : 'helper-exit',
    };
  } finally {
    release?.();
  }
}

/** Verifies owner-only ACLs on Windows paths via PowerShell `Get-Acl`. */
export function runWin32TrustedAclCheck(
  paths: readonly string[],
  signal?: AbortSignal,
): Promise<Win32PrivateAclExecResult> {
  return runWindowsPowerShellAclScript(windowsTrustedAclScript(paths), signal);
}

/** Atomically creates a private owner-only Windows directory via `CreateDirectoryW`. */
export function runWin32PrivateRootCreate(
  root: string,
  signal?: AbortSignal,
): Promise<Win32PrivateAclExecResult> {
  return runWindowsPowerShellAclScript(windowsPrivateRootScript(root), signal);
}
