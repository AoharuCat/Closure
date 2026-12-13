import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WORKSPACE_DIRECTORY_NAME, type ClosureUserDirs } from '@closure/shared-contracts';
import { resolveClosureUserDirsPure } from '@closure/shared-contracts/server';

/**
 * Single-source per-user directory resolver for the desktop agent runtime.
 *
 * Delegates path rules to pure `resolveClosureUserDirsPure` and probes
 * filesystem presence on Linux so legacy `~/.closure` users without explicit
 * `XDG_*` overrides keep seamless access while fresh/XDG Linux sessions use
 * XDG Base Directories.
 */

export interface ResolveClosureUserDirsOptions {
  readonly platform?: NodeJS.Platform;
  readonly homedir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly existsSync?: (targetPath: string) => boolean;
}

export function resolveClosureUserDirs(
  options: ResolveClosureUserDirsOptions = {},
): ClosureUserDirs {
  const platform = options.platform ?? process.platform;
  const home = options.homedir ?? os.homedir();
  const env = options.env ?? process.env;

  if (platform !== 'linux') {
    return resolveClosureUserDirsPure({ platform, homedir: home, env });
  }

  const checkExists = options.existsSync ?? existsSync;
  const xdgCandidate = resolveClosureUserDirsPure({
    platform: 'linux',
    homedir: home,
    env,
    hasLegacyDotClosure: false,
  });

  const legacyRoot = path.join(home, WORKSPACE_DIRECTORY_NAME);
  let hasLegacyDotClosure = false;
  let hasExistingXdgDirs = false;
  try {
    hasLegacyDotClosure = checkExists(legacyRoot);
    hasExistingXdgDirs =
      checkExists(xdgCandidate.configDir) ||
      checkExists(xdgCandidate.dataDir) ||
      checkExists(xdgCandidate.stateDir);
  } catch {
    // Best-effort probe; fall back to pure XDG/legacy defaults.
  }

  return resolveClosureUserDirsPure({
    platform: 'linux',
    homedir: home,
    env,
    hasLegacyDotClosure,
    hasExistingXdgDirs,
  });
}

/** Per-user configuration root (`~/.closure` on Win/Mac, `$XDG_CONFIG_HOME/closure` on Linux). */
export function resolveClosureConfigDir(options?: ResolveClosureUserDirsOptions): string {
  return resolveClosureUserDirs(options).configDir;
}

/** Per-user durable data root (`~/.closure` on Win/Mac, `$XDG_DATA_HOME/closure` on Linux). */
export function resolveClosureDataDir(options?: ResolveClosureUserDirsOptions): string {
  return resolveClosureUserDirs(options).dataDir;
}

/** Per-user state root (`~/.closure` on Win/Mac, `$XDG_STATE_HOME/closure` on Linux). */
export function resolveClosureStateDir(options?: ResolveClosureUserDirsOptions): string {
  return resolveClosureUserDirs(options).stateDir;
}

/** Per-user cache root (`~/.closure` on Win/Mac, `$XDG_CACHE_HOME/closure` on Linux). */
export function resolveClosureCacheDir(options?: ResolveClosureUserDirsOptions): string {
  return resolveClosureUserDirs(options).cacheDir;
}

/** Per-user logs directory (`~/.closure/logs` on Win/Mac, `$XDG_STATE_HOME/closure/logs` on Linux). */
export function resolveClosureLogsDir(options?: ResolveClosureUserDirsOptions): string {
  return resolveClosureUserDirs(options).logsDir;
}

export type { ClosureUserDirs };
