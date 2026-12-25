import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { assertWithinProject } from '../../core/pathGuard';

export type PrivateAuthGuardStage =
  | 'root-parent'
  | 'root-create'
  | 'root-directory'
  | 'root-marker'
  | 'profile-root'
  | 'auth-initialize'
  | 'auth-retention';

export type PrivateAuthGuardReason =
  | 'ownership'
  | 'filesystem'
  | 'collision'
  | 'owner'
  | 'outside-whitelist'
  | 'current-rights'
  | 'unix-mode'
  | 'invalid-acknowledgement'
  | 'module-path'
  | 'helper-start'
  | 'helper-exit'
  | 'helper-timeout'
  | 'helper-output-limit'
  | 'helper-cancelled'
  | 'helper-deadline';

export interface PrivateAuthGuardDiagnostic {
  stage: PrivateAuthGuardStage;
  reason: PrivateAuthGuardReason;
  authCopied: boolean;
  elapsedMs?: number;
  timeoutMs?: number;
  timedOut?: boolean;
}

export function formatPrivateAuthGuardSuffix(
  diagnostic: Readonly<PrivateAuthGuardDiagnostic>,
): string {
  return (
    `|guardStage=${diagnostic.stage}|guardReason=${diagnostic.reason}|authCopied=${diagnostic.authCopied}` +
    (diagnostic.elapsedMs === undefined ? '' : `|helperElapsedMs=${diagnostic.elapsedMs}`) +
    (diagnostic.timeoutMs === undefined ? '' : `|helperTimeoutMs=${diagnostic.timeoutMs}`) +
    (diagnostic.timedOut === undefined ? '' : `|helperTimedOut=${diagnostic.timedOut}`)
  );
}

export function makePrivateAuthGuardDiagnostic(
  stage: PrivateAuthGuardStage,
  reason: PrivateAuthGuardReason,
  timing: Partial<Pick<PrivateAuthGuardDiagnostic, 'elapsedMs' | 'timeoutMs' | 'timedOut'>> = {},
): PrivateAuthGuardDiagnostic {
  return {
    stage,
    reason,
    authCopied: stage === 'auth-initialize' || stage === 'auth-retention',
    ...timing,
  };
}

export class PrivateAuthGuardError extends Error {
  override readonly name: string;
  constructor(
    readonly code: string,
    readonly guardDiagnostic: Readonly<PrivateAuthGuardDiagnostic>,
  ) {
    super(`${code}${formatPrivateAuthGuardSuffix(guardDiagnostic)}`);
    this.guardDiagnostic = Object.freeze({ ...guardDiagnostic });
    this.name =
      guardDiagnostic.reason === 'helper-cancelled'
        ? 'AbortError'
        : guardDiagnostic.reason === 'helper-deadline'
          ? 'TimeoutError'
          : 'PrivateAuthGuardError';
  }
}

export class PrivateAuthRootError extends PrivateAuthGuardError {
  constructor(
    code: string,
    readonly retainedEmptyRoot?: string,
    readonly rootPhase?: 'creation' | 'directory' | 'marker',
    readonly aclReason?: PrivateAuthGuardReason,
    diagnostic?: PrivateAuthGuardDiagnostic,
  ) {
    super(
      code,
      diagnostic ??
        makePrivateAuthGuardDiagnostic(
          rootPhase === 'directory'
            ? 'root-directory'
            : rootPhase === 'marker'
              ? 'root-marker'
              : 'root-create',
          aclReason ??
            (code === 'codex-authentication-directory-exists' ? 'collision' : 'filesystem'),
        ),
    );
  }
}

export const sameNormalizedPath = (a: string, b: string): boolean =>
  process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;

export async function isLinkFreeSamePath(target: string): Promise<boolean> {
  const real = await realpath(target);
  if (sameNormalizedPath(real, target)) return true;
  if (process.platform !== 'win32' && !/^[A-Za-z]:[\\/]/.test(target)) return false;
  const resolved = path.resolve(target);
  const [stTarget, stReal] = await Promise.all([
    lstat(resolved, { bigint: true }),
    lstat(real, { bigint: true }),
  ]);
  if (stTarget.isSymbolicLink() || stTarget.dev !== stReal.dev || stTarget.ino !== stReal.ino)
    return false;
  let cur = resolved;
  while (true) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    const st = await lstat(parent);
    if (st.isSymbolicLink()) return false;
    cur = parent;
  }
  return true;
}

// Cold Windows PowerShell startup/module load is included; caller signal can cancel earlier.
export const PRIVATE_AUTH_HELPER_TIMEOUT_MS = 45_000;
const MAX_CONCURRENT_POWERSHELL_HELPERS = 2;
let activePowerShellHelpers = 0;
const powerShellWaiters: Array<() => void> = [];

function acquirePowerShellHelperSlot(
  stage: PrivateAuthGuardStage,
  signal?: AbortSignal,
): (() => void) | Promise<() => void> {
  assertPrivateAuthActive(signal, stage);
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    activePowerShellHelpers = Math.max(0, activePowerShellHelpers - 1);
    powerShellWaiters.shift()?.();
  };
  if (activePowerShellHelpers < MAX_CONCURRENT_POWERSHELL_HELPERS) {
    activePowerShellHelpers++;
    return release;
  }
  return new Promise((resolve, reject) => {
    const grant = () => {
      signal?.removeEventListener('abort', onAbort);
      if (signal?.aborted) {
        powerShellWaiters.shift()?.();
        try {
          assertPrivateAuthActive(signal, stage);
        } catch (err) {
          reject(err);
          return;
        }
      }
      activePowerShellHelpers++;
      resolve(release);
    };
    const onAbort = () => {
      const idx = powerShellWaiters.indexOf(grant);
      if (idx >= 0) powerShellWaiters.splice(idx, 1);
      try {
        assertPrivateAuthActive(signal, stage);
      } catch (err) {
        reject(err);
      }
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    powerShellWaiters.push(grant);
  });
}

const abortReason = (signal: AbortSignal): 'helper-cancelled' | 'helper-deadline' =>
  signal.reason instanceof DOMException &&
  (signal.reason.name === 'TimeoutError' ||
    signal.reason.message === 'cli-observed-deadline-exceeded')
    ? 'helper-deadline'
    : 'helper-cancelled';

export function assertPrivateAuthActive(
  signal: AbortSignal | undefined,
  stage: PrivateAuthGuardStage,
): void {
  if (signal?.aborted) {
    throw new PrivateAuthGuardError(
      'codex-authentication-acl-unverified',
      makePrivateAuthGuardDiagnostic(stage, abortReason(signal)),
    );
  }
}

async function runHelperCommand(
  executable: string,
  args: string[],
  stage: PrivateAuthGuardStage,
  signal?: AbortSignal,
): Promise<{ output: string; elapsedMs: number }> {
  const startedAt = Date.now();
  const elapsed = () => Math.max(0, Date.now() - startedAt);
  const failure = (reason: PrivateAuthGuardReason, timedOut = false) =>
    new PrivateAuthGuardError(
      'codex-authentication-acl-unverified',
      makePrivateAuthGuardDiagnostic(stage, reason, {
        elapsedMs: elapsed(),
        timeoutMs: PRIVATE_AUTH_HELPER_TIMEOUT_MS,
        timedOut,
      }),
    );
  assertPrivateAuthActive(signal, stage);
  const env = { ...process.env };
  const isPowerShell = path.basename(executable).toLowerCase() === 'powershell.exe';
  if (isPowerShell) {
    const modules = path.join(
      process.env.SystemRoot ?? 'C:/Windows',
      'System32',
      'WindowsPowerShell',
      'v1.0',
      'Modules',
    );
    try {
      const stat = await lstat(modules);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw failure('module-path');
    } catch {
      throw failure('module-path');
    }
    // Windows env keys are case-insensitive, but the copied JS object is not.
    for (const key of Object.keys(env)) if (key.toLowerCase() === 'psmodulepath') delete env[key];
    env.PSModulePath = modules;
  }
  const slotOrPromise = isPowerShell ? acquirePowerShellHelperSlot(stage, signal) : undefined;
  const releaseSlot =
    typeof slotOrPromise === 'function'
      ? slotOrPromise
      : slotOrPromise
        ? await slotOrPromise
        : undefined;
  try {
    assertPrivateAuthActive(signal, stage);
  } catch (err) {
    releaseSlot?.();
    throw err;
  }
  return new Promise((resolve, reject) =>
    execFile(
      executable,
      args,
      {
        env,
        signal,
        windowsHide: true,
        timeout: PRIVATE_AUTH_HELPER_TIMEOUT_MS,
        maxBuffer: 64 * 1024,
      },
      (error, stdout) => {
        releaseSlot?.();
        if (signal?.aborted) {
          const reason = abortReason(signal);
          reject(failure(reason, reason === 'helper-deadline'));
          return;
        }
        if (!error) {
          resolve({ output: stdout, elapsedMs: elapsed() });
          return;
        }
        const outputLimit = error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
        const timedOut =
          !outputLimit && error.killed === true && elapsed() >= PRIVATE_AUTH_HELPER_TIMEOUT_MS;
        reject(
          failure(
            outputLimit
              ? 'helper-output-limit'
              : timedOut
                ? 'helper-timeout'
                : ['ENOENT', 'EACCES', 'ENOEXEC'].includes(String(error.code))
                  ? 'helper-start'
                  : 'helper-exit',
            timedOut,
          ),
        );
      },
    ),
  );
}

const windowsAclRefusalReasons: Record<string, PrivateAuthGuardReason> = {
  'closure-owned-acl-owner-refused': 'owner',
  'closure-owned-acl-outside-refused': 'outside-whitelist',
  'closure-owned-acl-rights-refused': 'current-rights',
};

function windowsTrustedAclScript(
  paths: readonly string[],
  acknowledgement: 'closure-owned-acl-ok' | 'closure-owned-root-created' = 'closure-owned-acl-ok',
): string {
  const literals = paths.map((value) => `'${value.replaceAll("'", "''")}'`).join(',');
  return `$ErrorActionPreference='Stop';Import-Module Microsoft.PowerShell.Security -Cmdlet Get-Acl;$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value;$allowed=@($sid,'S-1-5-18','S-1-5-32-544');foreach($p in @(${literals})){$a=Get-Acl -LiteralPath $p;if($a.GetOwner([Security.Principal.SecurityIdentifier]).Value -notin $allowed){Write-Output 'closure-owned-acl-owner-refused';exit};$r=$a.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]);if(@($r|Where-Object{$_.AccessControlType -eq 'Allow' -and $_.IdentityReference.Value -notin $allowed}).Count -ne 0){Write-Output 'closure-owned-acl-outside-refused';exit};if(@($r|Where-Object{$_.AccessControlType -eq 'Allow' -and $_.IdentityReference.Value -eq $sid -and ($_.FileSystemRights -band [Security.AccessControl.FileSystemRights]::FullControl) -eq [Security.AccessControl.FileSystemRights]::FullControl}).Count -eq 0){Write-Output 'closure-owned-acl-rights-refused';exit}};Write-Output '${acknowledgement}'`;
}

function windowsPrivateRootScript(root: string): string {
  return `$ErrorActionPreference='Stop';Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
public static class ClosurePrivateDirectory {
  [StructLayout(LayoutKind.Sequential)] struct SecurityAttributes {
    public int Length;
    public IntPtr Descriptor;
    [MarshalAs(UnmanagedType.Bool)] public bool InheritHandle;
  }
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  static extern bool CreateDirectoryW(string path, ref SecurityAttributes attributes);
  public static int Create(string path, string sid) {
    var descriptor = new RawSecurityDescriptor("O:" + sid + "D:P(A;OICI;FA;;;" + sid + ")(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)");
    var bytes = new byte[descriptor.BinaryLength]; descriptor.GetBinaryForm(bytes, 0);
    var memory = Marshal.AllocHGlobal(bytes.Length);
    try {
      Marshal.Copy(bytes, 0, memory, bytes.Length);
      var attributes = new SecurityAttributes { Length=Marshal.SizeOf(typeof(SecurityAttributes)), Descriptor=memory, InheritHandle=false };
      return CreateDirectoryW(path, ref attributes) ? 0 : Marshal.GetLastWin32Error();
    } finally { Marshal.FreeHGlobal(memory); }
  }
}
'@;$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value;$code=[ClosurePrivateDirectory]::Create('${root.replaceAll("'", "''")}',$sid);if($code -eq 0){${windowsTrustedAclScript([root], 'closure-owned-root-created')}}elseif($code -eq 183){Write-Output 'closure-owned-root-exists'}else{Write-Output 'closure-owned-root-failed'}`;
}

export async function inspectTrustedPrivateAcl(
  paths: readonly string[],
  stage: PrivateAuthGuardStage,
  signal?: AbortSignal,
): Promise<{ verified: boolean; diagnostic?: PrivateAuthGuardDiagnostic }> {
  assertPrivateAuthActive(signal, stage);
  if (process.platform !== 'win32') {
    const verified = (
      await Promise.all(
        paths.map(async (value) => {
          const stat = await lstat(value);
          return stat.uid === process.getuid?.() && (stat.mode & 0o077) === 0;
        }),
      )
    ).every(Boolean);
    return {
      verified,
      ...(verified ? {} : { diagnostic: makePrivateAuthGuardDiagnostic(stage, 'unix-mode') }),
    };
  }
  const script = windowsTrustedAclScript(paths);
  try {
    const execution = await runHelperCommand(
      path.join(
        process.env.SystemRoot ?? 'C:/Windows',
        'System32',
        'WindowsPowerShell',
        'v1.0',
        'powershell.exe',
      ),
      ['-NoProfile', '-NonInteractive', '-Command', script],
      stage,
      signal,
    );
    const result = execution.output.trim();
    if (result === 'closure-owned-acl-ok') return { verified: true };
    return {
      verified: false,
      diagnostic: makePrivateAuthGuardDiagnostic(
        stage,
        windowsAclRefusalReasons[result] ?? 'invalid-acknowledgement',
        {
          elapsedMs: execution.elapsedMs,
          timeoutMs: PRIVATE_AUTH_HELPER_TIMEOUT_MS,
          timedOut: false,
        },
      ),
    };
  } catch (error) {
    return {
      verified: false,
      diagnostic:
        error instanceof PrivateAuthGuardError
          ? error.guardDiagnostic
          : makePrivateAuthGuardDiagnostic(stage, 'helper-exit'),
    };
  }
}

async function assertPrivateDirectory(
  root: string,
  stage: PrivateAuthGuardStage,
  signal?: AbortSignal,
): Promise<void> {
  assertPrivateAuthActive(signal, stage);
  try {
    const stat = await lstat(root);
    if (!stat.isDirectory() || stat.isSymbolicLink() || !(await isLinkFreeSamePath(root))) {
      throw new PrivateAuthGuardError(
        'codex-authentication-ownership-unverified',
        makePrivateAuthGuardDiagnostic(stage, 'ownership'),
      );
    }
  } catch (error) {
    if (error instanceof PrivateAuthGuardError) throw error;
    throw new PrivateAuthGuardError(
      'codex-authentication-ownership-unverified',
      makePrivateAuthGuardDiagnostic(stage, 'filesystem'),
    );
  }
  assertPrivateAuthActive(signal, stage);
}

export async function securePrivateAuthDirectoryRoot(
  root: string,
  stage: PrivateAuthGuardStage = 'root-directory',
  signal?: AbortSignal,
): Promise<void> {
  await assertPrivateDirectory(root, stage, signal);
  const acl = await inspectTrustedPrivateAcl([root], stage, signal);
  if (!acl.verified)
    throw new PrivateAuthGuardError('codex-authentication-acl-unverified', acl.diagnostic!);
}

/** Creates a new private directory with initial owner-only permissions; never rewrites existing ACLs. */
export async function createPrivateAuthDirectoryRoot(
  parent: string,
  signal?: AbortSignal,
  fixedName?: 'codex-managed-auth' | 'codex-dedicated-auth' | 'chatgpt-auth',
): Promise<string> {
  assertPrivateAuthActive(signal, 'root-parent');
  let canonicalParent: string;
  try {
    canonicalParent = await realpath(parent);
    const parentStat = await lstat(canonicalParent);
    if (!parentStat.isDirectory() || parentStat.isSymbolicLink()) {
      throw new PrivateAuthGuardError(
        'codex-authentication-ownership-unverified',
        makePrivateAuthGuardDiagnostic('root-parent', 'ownership'),
      );
    }
  } catch (error) {
    if (error instanceof PrivateAuthGuardError) throw error;
    throw new PrivateAuthGuardError(
      'codex-authentication-ownership-unverified',
      makePrivateAuthGuardDiagnostic('root-parent', 'filesystem'),
    );
  }
  const root = path.join(canonicalParent, fixedName ?? `closure-codex-${randomUUID()}`);
  assertWithinProject(canonicalParent, root);
  if (process.platform === 'win32') {
    let result: string;
    try {
      result = (
        await runHelperCommand(
          path.join(
            process.env.SystemRoot ?? 'C:/Windows',
            'System32',
            'WindowsPowerShell',
            'v1.0',
            'powershell.exe',
          ),
          ['-NoProfile', '-NonInteractive', '-Command', windowsPrivateRootScript(root)],
          'root-create',
          signal,
        )
      ).output.trim();
    } catch (error) {
      throw new PrivateAuthRootError(
        'codex-authentication-directory-create-failed',
        root,
        'creation',
        undefined,
        error instanceof PrivateAuthGuardError ? error.guardDiagnostic : undefined,
      );
    }
    if (result === 'closure-owned-root-exists') {
      throw new PrivateAuthRootError('codex-authentication-directory-exists');
    }
    if (windowsAclRefusalReasons[result]) {
      throw new PrivateAuthRootError(
        'codex-authentication-acl-unverified',
        root,
        'directory',
        windowsAclRefusalReasons[result],
      );
    }
    if (result !== 'closure-owned-root-created') {
      throw new PrivateAuthRootError(
        'codex-authentication-directory-create-failed',
        root,
        'creation',
        result === 'closure-owned-root-failed' ? 'filesystem' : 'invalid-acknowledgement',
      );
    }
  } else {
    assertPrivateAuthActive(signal, 'root-create');
    try {
      await mkdir(root, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        throw new PrivateAuthRootError('codex-authentication-directory-exists');
      }
      throw new PrivateAuthRootError('codex-authentication-directory-create-failed');
    }
  }
  let phase: 'directory' | 'marker' = 'directory';
  try {
    if (process.platform === 'win32') await assertPrivateDirectory(root, 'root-directory', signal);
    else await securePrivateAuthDirectoryRoot(root, 'root-directory', signal);
    phase = 'marker';
    const marker = path.join(root, '.closure-auth-root-owner');
    const nonce = Buffer.from(`Closure authentication root ${randomUUID()}`);
    assertPrivateAuthActive(signal, 'root-marker');
    await writeFile(marker, nonce, { flag: 'wx', mode: 0o600 });
    const stat = await lstat(marker);
    if (
      !stat.isFile() ||
      stat.isSymbolicLink() ||
      !(await isLinkFreeSamePath(marker)) ||
      !(await readFile(marker)).equals(nonce)
    ) {
      throw new PrivateAuthGuardError(
        'codex-authentication-ownership-unverified',
        makePrivateAuthGuardDiagnostic('root-marker', 'ownership'),
      );
    }
    const acl = await inspectTrustedPrivateAcl([root, marker], 'root-marker', signal);
    if (!acl.verified)
      throw new PrivateAuthGuardError('codex-authentication-acl-unverified', acl.diagnostic!);
    return root;
  } catch (error) {
    throw new PrivateAuthRootError(
      error instanceof PrivateAuthGuardError
        ? error.code
        : 'codex-authentication-ownership-unverified',
      root,
      phase,
      error instanceof PrivateAuthGuardError ? error.guardDiagnostic.reason : undefined,
      error instanceof PrivateAuthGuardError ? error.guardDiagnostic : undefined,
    );
  }
}
