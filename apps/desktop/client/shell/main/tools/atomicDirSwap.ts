import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { lstat, mkdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';

/**
 * Single-source Windows-safe 4-step atomic directory swap (`target -> backup`,
 * `stage -> target`, rollback `backup -> target` on failure, cleanup `backup`)
 * with transient `EPERM`/`EBUSY`/`EACCES` retry backoff.
 *
 * Pure leaf module (zero internal shell imports).
 */

export const WIN_RENAME_TRANSIENT_CODES: ReadonlySet<string> = new Set([
  'EPERM',
  'EBUSY',
  'EACCES',
]);
export const WIN_RENAME_RETRY_DELAYS_MS = [15, 45, 120, 250] as const;

const sleepSync = (ms: number): void => {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      /* spin */
    }
  }
};

const sleepAsync = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

export function renameArtifactSyncWithRetry(
  from: string,
  to: string,
  renameFn: typeof renameSync = renameSync,
  sleepFn: (ms: number) => void = sleepSync,
): void {
  for (let i = 0; ; i += 1) {
    try {
      renameFn(from, to);
      return;
    } catch (err) {
      if (
        i >= WIN_RENAME_RETRY_DELAYS_MS.length ||
        !WIN_RENAME_TRANSIENT_CODES.has((err as NodeJS.ErrnoException)?.code ?? '')
      ) {
        throw err;
      }
      sleepFn(WIN_RENAME_RETRY_DELAYS_MS[i]!);
    }
  }
}

export async function renameArtifactAsyncWithRetry(
  from: string,
  to: string,
  renameFn: (src: string, dst: string) => Promise<void> = rename,
  sleepFn: (ms: number) => Promise<void> = sleepAsync,
): Promise<void> {
  for (let i = 0; ; i += 1) {
    try {
      await renameFn(from, to);
      return;
    } catch (err) {
      if (
        i >= WIN_RENAME_RETRY_DELAYS_MS.length ||
        !WIN_RENAME_TRANSIENT_CODES.has((err as NodeJS.ErrnoException)?.code ?? '')
      ) {
        throw err;
      }
      await sleepFn(WIN_RENAME_RETRY_DELAYS_MS[i]!);
    }
  }
}

export type AtomicDirSwapErrorCode = 'swap-failed' | 'swap-restore-failed';

export class AtomicDirSwapError extends Error {
  readonly code: AtomicDirSwapErrorCode;
  readonly restoreCause?: unknown;

  constructor(code: AtomicDirSwapErrorCode, cause?: unknown, restoreCause?: unknown) {
    super(code, cause !== undefined ? { cause } : undefined);
    this.name = 'AtomicDirSwapError';
    this.code = code;
    this.restoreCause = restoreCause;
  }
}

export interface AtomicSwapDirectoryOptions {
  /** Optional explicit backup path (must reside on the same filesystem as `targetDir`). */
  readonly backupDir?: string;
  /** Optional async pre-swap check run on existing `targetDir` before moving it aside. */
  readonly preCheckTarget?: (targetDir: string) => Promise<void>;
  /** Optional async commit step run after `stageDir -> targetDir` succeeds (failures trigger rollback). */
  readonly afterSwap?: () => Promise<void>;
  /** When `true`, leaves `backupDir` intact on success for caller-managed cleanup. Defaults to `false`. */
  readonly keepBackupOnSuccess?: boolean;
  /** Retry transient Windows `EPERM`/`EBUSY`/`EACCES` rename errors. Defaults to `true`. */
  readonly retryTransient?: boolean;
}

export interface AtomicSwapDirectoryResult {
  readonly movedPrevious: boolean;
  readonly backupDir: string | null;
}

async function pathExistsAsync(target: string): Promise<boolean> {
  try {
    await lstat(target);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
}

/**
 * Async Windows-safe 4-step atomic directory swap:
 * 1. Ensure parent dir; if `targetDir` exists, validate via `preCheckTarget` and move `targetDir -> backupDir`.
 * 2. Move `stageDir -> targetDir` (and invoke optional `afterSwap`).
 * 3. On failure, roll back `backupDir -> targetDir` (throwing `AtomicDirSwapError('swap-restore-failed')` if restore fails).
 * 4. Remove `backupDir` (unless `keepBackupOnSuccess: true`).
 */
export async function atomicSwapDirectory(
  stageDir: string,
  targetDir: string,
  options: AtomicSwapDirectoryOptions = {},
): Promise<AtomicSwapDirectoryResult> {
  const retry = options.retryTransient !== false;
  const doRename = (from: string, to: string) =>
    retry ? renameArtifactAsyncWithRetry(from, to) : rename(from, to);

  await mkdir(path.dirname(targetDir), { recursive: true });
  const backupDir = options.backupDir ?? `${targetDir}.bak-${randomUUID().slice(0, 8)}`;
  const targetExists = await pathExistsAsync(targetDir);
  let movedPrevious = false;
  let movedStage = false;

  if (targetExists) {
    if (options.preCheckTarget) {
      await options.preCheckTarget(targetDir);
    }
    await doRename(targetDir, backupDir);
    movedPrevious = true;
  }

  try {
    await doRename(stageDir, targetDir);
    movedStage = true;
    if (options.afterSwap) {
      await options.afterSwap();
    }
  } catch (error) {
    if (movedPrevious) {
      try {
        if (movedStage && (await pathExistsAsync(targetDir))) {
          await rm(targetDir, { recursive: true, force: true });
        }
        if (await pathExistsAsync(backupDir)) {
          await doRename(backupDir, targetDir);
        }
      } catch (restoreError) {
        throw new AtomicDirSwapError('swap-restore-failed', error, restoreError);
      }
    }
    throw new AtomicDirSwapError('swap-failed', error);
  }

  if (movedPrevious && !options.keepBackupOnSuccess) {
    await rm(backupDir, { recursive: true, force: true }).catch(() => {});
  }

  return {
    movedPrevious,
    backupDir: movedPrevious && options.keepBackupOnSuccess ? backupDir : null,
  };
}

export interface AtomicSwapDirectorySyncOptions {
  readonly backupDir?: string;
}

/**
 * Synchronous Windows-safe 4-step atomic directory swap using `renameArtifactSyncWithRetry`.
 */
export function atomicSwapDirectorySync(
  stageDir: string,
  targetDir: string,
  options: AtomicSwapDirectorySyncOptions = {},
): { readonly movedPrevious: boolean } {
  mkdirSync(path.dirname(targetDir), { recursive: true });
  const backupDir = options.backupDir ?? `${targetDir}.bak-${randomUUID().slice(0, 8)}`;
  let movedExisting = false;
  try {
    if (existsSync(targetDir)) {
      renameArtifactSyncWithRetry(targetDir, backupDir);
      movedExisting = true;
    }
    renameArtifactSyncWithRetry(stageDir, targetDir);
    if (movedExisting) {
      try {
        rmSync(backupDir, { recursive: true, force: true });
      } catch {
        // best-effort backup cleanup after targetDir is already atomically swapped
      }
    }
    return { movedPrevious: movedExisting };
  } catch (err) {
    if (movedExisting && !existsSync(targetDir) && existsSync(backupDir)) {
      try {
        renameArtifactSyncWithRetry(backupDir, targetDir);
      } catch {
        // best-effort rollback
      }
    }
    throw err;
  }
}
