import { lstatSync, realpathSync } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export interface CanonicalRootGuardOptions {
  readonly platform?: NodeJS.Platform;
  readonly homedir?: string;
  readonly tmpdir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly resourcesPath?: string;
  readonly canonicalRoots?: readonly string[];
}

function samePathForPlatform(left: string, right: string, platform: NodeJS.Platform): boolean {
  return platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function isSameOrChildPath(target: string, ancestor: string, platform: NodeJS.Platform): boolean {
  const normTarget = platform === 'win32' ? target.toLowerCase() : target;
  const normAncestor = platform === 'win32' ? ancestor.toLowerCase() : ancestor;
  if (normTarget === normAncestor) return true;
  const sep = normAncestor.endsWith(path.sep) ? '' : path.sep;
  return normTarget.startsWith(`${normAncestor}${sep}`);
}

/**
 * System-level Linux ancestor roots that may legitimately sit behind OS-level symlinks
 * (e.g. Fedora Atomic `/home -> /var/home`, `/opt -> /var/opt`, AppImage `/tmp/.mount_*`).
 * Any symlink strictly BELOW the matched canonical root is still rejected.
 */
export function getDefaultLinuxCanonicalRoots(options?: CanonicalRootGuardOptions): string[] {
  const env = options?.env ?? process.env;
  const candidates: Array<string | undefined> = [
    options?.homedir ?? os.homedir(),
    options?.tmpdir ?? os.tmpdir(),
    env.APPDIR,
    options?.resourcesPath ??
      (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath,
    env.XDG_DATA_HOME,
    env.XDG_CONFIG_HOME,
    env.XDG_CACHE_HOME,
    '/home',
    '/opt',
    '/usr/local',
  ];
  const roots: string[] = [];
  const seen = new Set<string>();
  for (const raw of candidates) {
    if (!raw || !path.isAbsolute(raw)) continue;
    const resolved = path.resolve(raw);
    if (!seen.has(resolved)) {
      seen.add(resolved);
      roots.push(resolved);
    }
  }
  return roots;
}

function resolveLinuxStopRoot(
  resolvedTarget: string,
  canonicalRoots?: readonly string[],
  options?: CanonicalRootGuardOptions,
): string {
  const roots = canonicalRoots
    ? canonicalRoots.filter((r) => Boolean(r) && path.isAbsolute(r)).map((r) => path.resolve(r))
    : getDefaultLinuxCanonicalRoots(options);
  let best = path.parse(resolvedTarget).root;
  for (const candidate of roots) {
    if (isSameOrChildPath(resolvedTarget, candidate, 'linux') && candidate.length > best.length) {
      best = candidate;
    }
  }
  return best;
}

/**
 * Verifies that `targetDir` is an ordinary, symlink-free directory under its trusted canonical root.
 * On Linux, tolerates OS-level ancestor symlinks at/above `canonicalRoots` (default: `$HOME`,
 * `$TMPDIR`, `$APPDIR`, `process.resourcesPath`, XDG dirs, `/home`, `/opt`, `/usr/local`),
 * while strictly rejecting any symlink inside the managed subtree or on `targetDir` itself.
 */
export async function isLinkFreeDirectoryUnderCanonicalRoot(
  targetDir: string,
  canonicalRoots?: readonly string[],
  options?: CanonicalRootGuardOptions,
): Promise<boolean> {
  const platform = options?.platform ?? process.platform;
  const resolved = path.resolve(targetDir);
  const canonical = await realpath(resolved);
  if (samePathForPlatform(canonical, resolved, platform)) {
    const st = await lstat(resolved);
    return !st.isSymbolicLink();
  }
  const isWinPath = platform === 'win32' || /^[A-Za-z]:[\\/]/.test(resolved);
  if (!isWinPath && platform !== 'linux') return false;

  const stopAt =
    platform === 'linux'
      ? resolveLinuxStopRoot(resolved, canonicalRoots ?? options?.canonicalRoots, options)
      : path.parse(resolved).root;

  let cursor = resolved;
  while (cursor.length > stopAt.length) {
    const st = await lstat(cursor);
    if (st.isSymbolicLink()) return false;
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  const [a, b] = await Promise.all([
    lstat(resolved, { bigint: true }),
    lstat(canonical, { bigint: true }),
  ]);
  return !a.isSymbolicLink() && !b.isSymbolicLink() && a.dev === b.dev && a.ino === b.ino;
}

/**
 * Synchronous path-chain symlink guard for managed runtime/model roots and files.
 * - Rejects if `targetPath` itself is a symlink (lets `ENOENT` propagate unchanged).
 * - When `baseDir` is provided, verifies `targetPath` lies within `baseDir` and no component
 *   strictly below `baseDir` is a symlink.
 * - When `baseDir` is omitted, walks up to the deepest trusted Linux canonical root (on Linux)
 *   or filesystem root (on Win32/macOS), rejecting any symlink along the checked suffix.
 */
export function assertPathChainLinkFreeUnderBase(
  targetPath: string,
  baseDir?: string,
  options?: CanonicalRootGuardOptions,
): void {
  const platform = options?.platform ?? process.platform;
  const resolved = path.resolve(targetPath);

  let stopAt: string;
  if (baseDir !== undefined) {
    const resolvedBase = path.resolve(baseDir);
    if (!isSameOrChildPath(resolved, resolvedBase, platform)) {
      throw new Error('path-outside-base');
    }
    stopAt = resolvedBase;
  } else if (platform === 'linux') {
    stopAt = resolveLinuxStopRoot(resolved, options?.canonicalRoots, options);
  } else {
    stopAt = path.parse(resolved).root;
  }

  const targetStat = lstatSync(resolved, { bigint: true });
  if (targetStat.isSymbolicLink()) {
    throw new Error('path-traverses-symlink');
  }

  let cursor = resolved;
  while (cursor.length > stopAt.length) {
    if (lstatSync(cursor).isSymbolicLink()) {
      throw new Error('path-traverses-symlink');
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }

  if (baseDir === undefined && platform === 'linux') {
    const canonical =
      typeof realpathSync.native === 'function'
        ? realpathSync.native(resolved)
        : realpathSync(resolved);
    const canonicalStat = lstatSync(canonical, { bigint: true });
    if (
      canonicalStat.isSymbolicLink() ||
      canonicalStat.dev !== targetStat.dev ||
      canonicalStat.ino !== targetStat.ino
    ) {
      throw new Error('path-traverses-symlink');
    }
  }
}
