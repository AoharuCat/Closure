import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { assertWithinProject } from '@closure/shell-core/core/pathGuard';
import {
  WIN32_PRIVATE_ACL_TIMEOUT_MS,
  runWin32PrivateRootCreate,
  runWin32TrustedAclCheck,
  type Win32PrivateAclExecResult,
} from '@closure/shell-core/platform/adapter/win32/privateAcl';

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
export const PRIVATE_AUTH_HELPER_TIMEOUT_MS = WIN32_PRIVATE_ACL_TIMEOUT_MS;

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

function throwAclExecFailure(stage: PrivateAuthGuardStage, exec: Win32PrivateAclExecResult): never {
  throw new PrivateAuthGuardError(
    'codex-authentication-acl-unverified',
    makePrivateAuthGuardDiagnostic(stage, exec.failureReason ?? 'helper-exit', {
      elapsedMs: exec.elapsedMs,
      timeoutMs: PRIVATE_AUTH_HELPER_TIMEOUT_MS,
      timedOut: exec.timedOut ?? false,
    }),
  );
}

const windowsAclRefusalReasons: Record<string, PrivateAuthGuardReason> = {
  'closure-owned-acl-owner-refused': 'owner',
  'closure-owned-acl-outside-refused': 'outside-whitelist',
  'closure-owned-acl-rights-refused': 'current-rights',
};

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
  try {
    const execution = await runWin32TrustedAclCheck(paths, signal);
    if (!execution.ok) throwAclExecFailure(stage, execution);
    const result = (execution.output ?? '').trim();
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
      const execution = await runWin32PrivateRootCreate(root, signal);
      if (!execution.ok) throwAclExecFailure('root-create', execution);
      result = (execution.output ?? '').trim();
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
