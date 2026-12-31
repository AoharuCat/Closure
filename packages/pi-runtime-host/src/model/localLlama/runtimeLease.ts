import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { getLogger } from '@closure/shell-core/logger';
import { getHostPlatformAdapter } from '@closure/shell-core/platform/adapter';
import {
  isPidAlive,
  sameNormalizedExecutablePath,
  terminateProcessByPid,
} from '@closure/shell-core/platform/adapter/sharedProcess';
import type {
  InspectProcessIdentityOptions,
  LiveProcessIdentity,
} from '@closure/shell-core/platform/adapter/types';

const inspectLiveProcessIdentity = (pid: number, opts?: InspectProcessIdentityOptions) =>
  getHostPlatformAdapter().process.inspectProcessIdentity(pid, opts);

type InspectProcessIdentityFn = (
  pid: number,
  options?: InspectProcessIdentityOptions,
) => Promise<LiveProcessIdentity | null>;

export const LOCAL_LLAMA_LEASE_FILENAME = 'runtime.lease.json' as const;

export const localLlamaRuntimeLeaseSchema = z.strictObject({
  version: z.literal(1),
  pid: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  executablePath: z.string().min(1),
  createTime: z.string().min(1),
  startedAt: z.string().min(1),
});

export type LocalLlamaRuntimeLease = z.infer<typeof localLlamaRuntimeLeaseSchema>;

export function resolveLocalLlamaLeasePath(localLlamaBaseDir: string): string {
  return path.join(path.resolve(localLlamaBaseDir), LOCAL_LLAMA_LEASE_FILENAME);
}

/**
 * Atomically writes `runtime.lease.json` so a crash or hard kill leaves a
 * verifiable 3-factor identity (`pid`, `executablePath`, `createTime`) for the
 * next startup to reclaim safely without ever harming unrelated processes.
 */
export async function writeLocalLlamaLease(
  leaseFilePath: string,
  lease: Omit<LocalLlamaRuntimeLease, 'version'>,
): Promise<void> {
  const validated = localLlamaRuntimeLeaseSchema.parse({
    version: 1,
    ...lease,
  });
  const resolved = path.resolve(leaseFilePath);
  const dir = path.dirname(resolved);
  await mkdir(dir, { recursive: true });
  const tempPath = path.join(dir, `.${LOCAL_LLAMA_LEASE_FILENAME}.${randomUUID()}.tmp`);
  try {
    await writeFile(tempPath, `${JSON.stringify(validated, null, 2)}\n`, 'utf8');
    await rename(tempPath, resolved);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => {});
    throw error;
  }
}

/**
 * Reads and validates `runtime.lease.json`. Returns `null` when absent, or
 * `{ corrupt: true }` when unreadable/malformed.
 */
export async function readLocalLlamaLease(
  leaseFilePath: string,
): Promise<{ lease: LocalLlamaRuntimeLease } | { corrupt: true } | null> {
  const resolved = path.resolve(leaseFilePath);
  if (!existsSync(resolved)) return null;
  try {
    const stat = await lstat(resolved);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 64 * 1024) {
      return { corrupt: true };
    }
    const raw = JSON.parse(await readFile(resolved, 'utf8')) as unknown;
    const parsed = localLlamaRuntimeLeaseSchema.safeParse(raw);
    if (!parsed.success) {
      return { corrupt: true };
    }
    return { lease: parsed.data };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    return { corrupt: true };
  }
}

/**
 * Removes `runtime.lease.json` only if it matches `expectedPid` (or is corrupt),
 * preventing a closing session from accidentally deleting a newer session's lease.
 */
export async function removeLocalLlamaLeaseIfMatches(
  leaseFilePath: string,
  expectedPid: number,
): Promise<boolean> {
  const resolved = path.resolve(leaseFilePath);
  const existing = await readLocalLlamaLease(resolved);
  if (existing === null) return false;
  if ('corrupt' in existing || existing.lease.pid === expectedPid) {
    await rm(resolved, { force: true }).catch(() => {});
    return true;
  }
  return false;
}

export type ReclaimLocalLlamaLeaseResult =
  | { readonly status: 'no-lease' }
  | { readonly status: 'aborted'; readonly pid?: number }
  | { readonly status: 'corrupt-lease-removed' }
  | { readonly status: 'process-already-exited'; readonly pid: number }
  | {
      readonly status: 'mismatch-preserved';
      readonly pid: number;
      readonly reason: 'same-as-current-pid' | 'executable-path-mismatch' | 'create-time-mismatch';
    }
  | { readonly status: 'reclaimed'; readonly pid: number };

export interface ReclaimLocalLlamaLeaseOptions {
  readonly platform?: NodeJS.Platform;
  readonly currentPid?: number;
  readonly signal?: AbortSignal;
  readonly isPidAliveFn?: (pid: number) => boolean;
  readonly inspectProcessFn?: InspectProcessIdentityFn;
  readonly terminatePidFn?: (pid: number, options?: { signal?: AbortSignal }) => Promise<void>;
}

/**
 * Startup crash-recovery safeguard for managed `llama-server` processes.
 *
 * Strictly verifies ALL THREE identity factors before terminating a live PID:
 * 1. `pid` is alive (and != current process PID);
 * 2. Live process image path equals `lease.executablePath` (case-insensitive on Win32);
 * 3. Live process creation timestamp equals `lease.createTime`.
 *
 * If ANY factor mismatches (e.g. OS PID recycling or a user-launched external
 * `llama-server`), the process is left completely untouched and the stale lease
 * file is cleared.
 */
export async function reclaimStaleLocalLlamaLease(
  leaseFilePath: string,
  options: ReclaimLocalLlamaLeaseOptions = {},
): Promise<ReclaimLocalLlamaLeaseResult> {
  const signal = options.signal;
  if (signal?.aborted) {
    return { status: 'aborted' };
  }
  const resolved = path.resolve(leaseFilePath);
  const existing = await readLocalLlamaLease(resolved);
  if (signal?.aborted) {
    return { status: 'aborted' };
  }
  if (existing === null) {
    return { status: 'no-lease' };
  }
  if ('corrupt' in existing) {
    await rm(resolved, { force: true }).catch(() => {});
    return { status: 'corrupt-lease-removed' };
  }

  const { lease } = existing;
  const currentPid = options.currentPid ?? process.pid;
  if (lease.pid === currentPid) {
    await rm(resolved, { force: true }).catch(() => {});
    return { status: 'mismatch-preserved', pid: lease.pid, reason: 'same-as-current-pid' };
  }

  const checkAlive = options.isPidAliveFn ?? isPidAlive;
  if (!checkAlive(lease.pid)) {
    await rm(resolved, { force: true }).catch(() => {});
    return { status: 'process-already-exited', pid: lease.pid };
  }

  if (signal?.aborted) {
    return { status: 'aborted', pid: lease.pid };
  }

  const platform = options.platform ?? process.platform;
  const inspectFn = options.inspectProcessFn ?? inspectLiveProcessIdentity;
  let live: Awaited<ReturnType<InspectProcessIdentityFn>> = null;
  try {
    live = await inspectFn(lease.pid, { ...(signal ? { signal } : {}) });
  } catch {
    if (signal?.aborted) {
      return { status: 'aborted', pid: lease.pid };
    }
    live = null;
  }
  if (signal?.aborted) {
    return { status: 'aborted', pid: lease.pid };
  }
  if (!live) {
    await rm(resolved, { force: true }).catch(() => {});
    return { status: 'process-already-exited', pid: lease.pid };
  }

  if (!sameNormalizedExecutablePath(live.executablePath, lease.executablePath, platform)) {
    getLogger().warn(
      {
        pid: lease.pid,
        expectedExecutable: lease.executablePath,
        actualExecutable: live.executablePath,
      },
      'stale local-llama lease executable path mismatch; leaving process untouched',
    );
    await rm(resolved, { force: true }).catch(() => {});
    return { status: 'mismatch-preserved', pid: lease.pid, reason: 'executable-path-mismatch' };
  }

  if (live.createTime !== lease.createTime) {
    getLogger().warn(
      {
        pid: lease.pid,
        expectedCreateTime: lease.createTime,
        actualCreateTime: live.createTime,
      },
      'stale local-llama lease creation time mismatch; leaving process untouched',
    );
    await rm(resolved, { force: true }).catch(() => {});
    return { status: 'mismatch-preserved', pid: lease.pid, reason: 'create-time-mismatch' };
  }

  if (signal?.aborted) {
    return { status: 'aborted', pid: lease.pid };
  }

  const terminateFn =
    options.terminatePidFn ??
    ((pid: number, terminateOpts?: { signal?: AbortSignal }) =>
      terminateProcessByPid(pid, {
        platform,
        ...(terminateOpts?.signal ? { signal: terminateOpts.signal } : {}),
      }));
  try {
    await (signal ? terminateFn(lease.pid, { signal }) : terminateFn(lease.pid));
    if (signal?.aborted) {
      return { status: 'aborted', pid: lease.pid };
    }
    getLogger().info(
      { pid: lease.pid, executablePath: lease.executablePath },
      'reclaimed orphaned managed local-llama server from stale runtime lease',
    );
  } catch (error) {
    if (signal?.aborted) {
      return { status: 'aborted', pid: lease.pid };
    }
    getLogger().warn(
      { err: error, pid: lease.pid },
      'failed while terminating orphaned local-llama process',
    );
  }
  await rm(resolved, { force: true }).catch(() => {});
  return { status: 'reclaimed', pid: lease.pid };
}

export interface SweepLocalLlamaDebrisOptions {
  readonly baseDir: string;
  readonly modelsDir?: string;
  /** Must return `true` when any H2O weights or runtime download/import is in progress. */
  readonly isDownloadActive?: () => boolean;
  /** Only remove debris with `mtimeMs <= createdBeforeMs` (prevents racing a freshly started download). */
  readonly createdBeforeMs?: number;
  /** Optional minimum age threshold (ms) for debris removal. */
  readonly minAgeMs?: number;
  readonly now?: () => number;
}

export interface SweepLocalLlamaDebrisResult {
  readonly removed: string[];
  readonly skipped: string[];
}

function isEligibleByTimestamp(
  mtimeMs: number,
  options: Pick<SweepLocalLlamaDebrisOptions, 'createdBeforeMs' | 'minAgeMs' | 'now'>,
): boolean {
  if (options.createdBeforeMs !== undefined && mtimeMs > options.createdBeforeMs) {
    return false;
  }
  if (options.minAgeMs !== undefined && options.minAgeMs > 0) {
    const nowMs = (options.now ?? Date.now)();
    if (nowMs - mtimeMs < options.minAgeMs) {
      return false;
    }
  }
  return true;
}

/**
 * Safely sweeps crash/kill leftover download artifacts under `userData/local-llama`
 * and `userData/local-llama/models` at startup.
 *
 * Strictly preserves:
 * - Verified weights (`*.gguf`), `imported-gguf.json`
 * - Installed runtime (`runtime/`), `catalog.json`, `manifest.json`
 * - Active `runtime.lease.json`
 * - Any symlinks/junctions or any files created while a download is active.
 */
export async function sweepLocalLlamaDebris(
  options: SweepLocalLlamaDebrisOptions,
): Promise<SweepLocalLlamaDebrisResult> {
  const removed: string[] = [];
  const skipped: string[] = [];
  if (options.isDownloadActive?.()) {
    return { removed, skipped };
  }

  const baseDir = path.resolve(options.baseDir);
  const modelsDir = path.resolve(options.modelsDir ?? path.join(baseDir, 'models'));

  if (existsSync(baseDir)) {
    let hasHealthyRuntimeDir = false;
    try {
      const rtStat = await lstat(path.join(baseDir, 'runtime'));
      hasHealthyRuntimeDir = rtStat.isDirectory() && !rtStat.isSymbolicLink();
    } catch {
      hasHealthyRuntimeDir = false;
    }

    try {
      const entries = await readdir(baseDir, { withFileTypes: true });
      for (const entry of entries) {
        if (options.isDownloadActive?.()) break;
        const name = entry.name;
        const fullPath = path.join(baseDir, name);

        const isStagingDir = name.startsWith('.runtime-staging-');
        const isBackupDir = name.startsWith('.runtime-backup-');
        const isCatalogPart =
          (name.startsWith('.catalog-') && name.endsWith('.json.part')) ||
          (name.startsWith(`.${LOCAL_LLAMA_LEASE_FILENAME}.`) && name.endsWith('.tmp'));

        if (!isStagingDir && !isBackupDir && !isCatalogPart) continue;
        if (isBackupDir && !hasHealthyRuntimeDir) {
          skipped.push(fullPath);
          continue;
        }

        try {
          const stat = await lstat(fullPath);
          if (stat.isSymbolicLink()) {
            skipped.push(fullPath);
            continue;
          }
          if ((isStagingDir || isBackupDir) && !stat.isDirectory()) {
            skipped.push(fullPath);
            continue;
          }
          if (isCatalogPart && !stat.isFile()) {
            skipped.push(fullPath);
            continue;
          }
          if (!isEligibleByTimestamp(stat.mtimeMs, options)) {
            skipped.push(fullPath);
            continue;
          }
          if (options.isDownloadActive?.()) {
            skipped.push(fullPath);
            continue;
          }
          await rm(fullPath, { recursive: isStagingDir || isBackupDir, force: true });
          removed.push(fullPath);
        } catch {
          skipped.push(fullPath);
        }
      }
    } catch {
      // Best-effort startup debris scan.
    }
  }

  if (existsSync(modelsDir) && !options.isDownloadActive?.()) {
    try {
      const entries = await readdir(modelsDir, { withFileTypes: true });
      for (const entry of entries) {
        if (options.isDownloadActive?.()) break;
        const name = entry.name;
        const fullPath = path.join(modelsDir, name);
        const lower = name.toLowerCase();
        const isModelDebris =
          lower.endsWith('.gguf.part') ||
          lower.endsWith('.partial') ||
          lower === 'imported-gguf.json.part';

        if (!isModelDebris) continue;

        try {
          const stat = await lstat(fullPath);
          if (stat.isSymbolicLink() || !stat.isFile()) {
            skipped.push(fullPath);
            continue;
          }
          if (!isEligibleByTimestamp(stat.mtimeMs, options)) {
            skipped.push(fullPath);
            continue;
          }
          if (options.isDownloadActive?.()) {
            skipped.push(fullPath);
            continue;
          }
          await rm(fullPath, { force: true });
          removed.push(fullPath);
        } catch {
          skipped.push(fullPath);
        }
      }
    } catch {
      // Best-effort startup debris scan.
    }
  }

  return { removed, skipped };
}
