import { existsSync } from 'node:fs';
import os, { homedir as namedHomedir } from 'node:os';
import path from 'node:path';
import { WORKSPACE_DIRECTORY_NAME, type ClosureUserDirs } from '@closure/shared-contracts';
import { resolveClosureUserDirsPure } from '@closure/shared-contracts/server';

export function resolveDefaultHomedir(): string {
  // Support both `vi.spyOn(os, 'homedir')` (patches the default `os` export) and
  // `vi.mock('node:os', ...)` factories that override only the named `homedir` export.
  if (typeof (os.homedir as { mock?: unknown }).mock === 'object') {
    return os.homedir();
  }
  return namedHomedir();
}

/**
 * Single-source per-user directory resolver for the Electron desktop shell.
 *
 * Delegates path rules to pure `resolveClosureUserDirsPure` while adding
 * `fs.existsSync` legacy-root probing on Linux so existing Linux users with
 * `~/.closure` and no explicit `XDG_*` override retain seamless access to
 * their data without migrating unexpectedly.
 *
 * Zero Electron imports — safe for early bootstrap (`logger.ts`,
 * `registryStateRoot.ts`, etc.) and unit tests.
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
  const home = options.homedir ?? resolveDefaultHomedir();
  const env = options.env ?? process.env;

  if (platform !== 'linux') {
    // When unit tests running on a POSIX host (path.sep === '/') stub `process.platform = 'win32'`
    // while `os.homedir()` remains a POSIX path (`/home/...`), keep POSIX path joining so host fs
    // operations never create literal backslash-prefixed relative directories in cwd.
    if (
      platform === 'win32' &&
      path.sep === '/' &&
      home.startsWith('/') &&
      !home.startsWith('//')
    ) {
      const legacyRoot = path.join(home, WORKSPACE_DIRECTORY_NAME);
      return {
        mode: 'legacy-home',
        configDir: legacyRoot,
        dataDir: legacyRoot,
        stateDir: legacyRoot,
        cacheDir: legacyRoot,
        logsDir: path.join(legacyRoot, 'logs'),
      };
    }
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
