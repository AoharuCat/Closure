import { WORKSPACE_DIRECTORY_NAME } from '../contracts/workspace-paths';

/**
 * Pure, browser-safe Closure user directory contract (Linux XDG Base Directory Specification).
 *
 * Zero Node.js built-in imports (`node:fs`, `node:os`, `node:path`) so this module
 * can safely be re-exported from `@closure/shared-contracts` without tainting
 * renderer or preload bundles.
 *
 * Platform rules:
 * - Non-Linux (`win32`, `darwin`, etc.): 100% unchanged — all 4 XDG roots map to
 *   `<homedir>/.closure`, and `logsDir` maps to `<homedir>/.closure/logs`.
 * - Linux (`linux`):
 *   - Respects valid absolute `XDG_CONFIG_HOME` (default `~/.config`),
 *     `XDG_DATA_HOME` (default `~/.local/share`),
 *     `XDG_STATE_HOME` (default `~/.local/state`), and
 *     `XDG_CACHE_HOME` (default `~/.cache`) with a `closure` subdirectory;
 *     `logsDir` maps to `<stateDir>/logs`.
 *   - Legacy compatibility guard: when NO valid `XDG_*` env var is explicitly set,
 *     neither `CLOSURE_PRIVATE_PROFILE` nor `ORISON_PRIVATE_PROFILE` is active,
 *     `hasLegacyDotClosure === true`, and `hasExistingXdgDirs !== true`, gracefully
 *     falls back to `<homedir>/.closure` so existing Linux users do not lose data.
 *   - Whenever any valid `XDG_*` env var is set, `CLOSURE_PRIVATE_PROFILE` is active,
 *     or on a fresh Linux environment (`!hasLegacyDotClosure`), strictly uses XDG.
 */

export const CLOSURE_XDG_SUBDIR_NAME = 'closure' as const;

export type ClosureUserDirMode = 'legacy-home' | 'xdg';

export interface ClosureUserDirsInput {
  readonly platform: string;
  readonly homedir: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** True when `<homedir>/.closure` already exists on disk (probed by Node callers). */
  readonly hasLegacyDotClosure?: boolean;
  /** True when any target XDG closure directory already exists on disk. */
  readonly hasExistingXdgDirs?: boolean;
}

export interface ClosureUserDirs {
  readonly mode: ClosureUserDirMode;
  readonly configDir: string;
  readonly dataDir: string;
  readonly stateDir: string;
  readonly cacheDir: string;
  readonly logsDir: string;
}

function trimTrailingWinSeparators(input: string): string {
  // Preserve drive roots such as `C:\` or `C:/` and UNC roots.
  if (/^[A-Za-z]:[\\/]+$/.test(input)) {
    return `${input.slice(0, 2)}\\`;
  }
  return input.replace(/[\\/]+$/, '');
}

function trimTrailingPosixSeparators(input: string): string {
  if (/^\/+$/.test(input)) return '/';
  return input.replace(/\/+$/, '');
}

function joinPlatformPath(platform: string, base: string, ...segments: readonly string[]): string {
  const cleanSegments = segments.map((s) => s.replace(/^[\\/]+|[\\/]+$/g, '')).filter(Boolean);
  if (platform === 'win32') {
    const normalizedBase = trimTrailingWinSeparators(base.replace(/\//g, '\\'));
    if (cleanSegments.length === 0) return normalizedBase;
    const prefix = normalizedBase.endsWith('\\') ? normalizedBase : `${normalizedBase}\\`;
    return `${prefix}${cleanSegments.join('\\')}`;
  }
  const normalizedBase = trimTrailingPosixSeparators(base);
  if (cleanSegments.length === 0) return normalizedBase;
  const prefix = normalizedBase === '/' ? '/' : `${normalizedBase}/`;
  return `${prefix}${cleanSegments.join('/')}`;
}

/**
 * XDG Base Directory Specification requires env values to be absolute paths;
 * relative, empty, or NUL-containing values MUST be ignored.
 */
function parseValidPosixXdgBase(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || !trimmed.startsWith('/') || trimmed.includes('\0')) {
    return undefined;
  }
  return trimTrailingPosixSeparators(trimmed);
}

function isPrivateProfileActive(
  env: Readonly<Record<string, string | undefined>> | undefined,
): boolean {
  if (!env) return false;
  return Boolean(env.CLOSURE_PRIVATE_PROFILE?.trim() || env.ORISON_PRIVATE_PROFILE?.trim());
}

/**
 * Pure resolver for Closure's per-user directories across platforms.
 */
export function resolveClosureUserDirsPure(input: ClosureUserDirsInput): ClosureUserDirs {
  const { platform, homedir, env, hasLegacyDotClosure, hasExistingXdgDirs } = input;
  const legacyRoot = joinPlatformPath(platform, homedir, WORKSPACE_DIRECTORY_NAME);

  if (platform !== 'linux') {
    return {
      mode: 'legacy-home',
      configDir: legacyRoot,
      dataDir: legacyRoot,
      stateDir: legacyRoot,
      cacheDir: legacyRoot,
      logsDir: joinPlatformPath(platform, legacyRoot, 'logs'),
    };
  }

  const xdgConfigBase = parseValidPosixXdgBase(env?.XDG_CONFIG_HOME);
  const xdgDataBase = parseValidPosixXdgBase(env?.XDG_DATA_HOME);
  const xdgStateBase = parseValidPosixXdgBase(env?.XDG_STATE_HOME);
  const xdgCacheBase = parseValidPosixXdgBase(env?.XDG_CACHE_HOME);
  const hasExplicitXdg = Boolean(xdgConfigBase || xdgDataBase || xdgStateBase || xdgCacheBase);

  if (
    !hasExplicitXdg &&
    !isPrivateProfileActive(env) &&
    hasLegacyDotClosure === true &&
    hasExistingXdgDirs !== true
  ) {
    return {
      mode: 'legacy-home',
      configDir: legacyRoot,
      dataDir: legacyRoot,
      stateDir: legacyRoot,
      cacheDir: legacyRoot,
      logsDir: joinPlatformPath('linux', legacyRoot, 'logs'),
    };
  }

  const configBase = xdgConfigBase ?? joinPlatformPath('linux', homedir, '.config');
  const dataBase = xdgDataBase ?? joinPlatformPath('linux', homedir, '.local', 'share');
  const stateBase = xdgStateBase ?? joinPlatformPath('linux', homedir, '.local', 'state');
  const cacheBase = xdgCacheBase ?? joinPlatformPath('linux', homedir, '.cache');

  const configDir = joinPlatformPath('linux', configBase, CLOSURE_XDG_SUBDIR_NAME);
  const dataDir = joinPlatformPath('linux', dataBase, CLOSURE_XDG_SUBDIR_NAME);
  const stateDir = joinPlatformPath('linux', stateBase, CLOSURE_XDG_SUBDIR_NAME);
  const cacheDir = joinPlatformPath('linux', cacheBase, CLOSURE_XDG_SUBDIR_NAME);

  return {
    mode: 'xdg',
    configDir,
    dataDir,
    stateDir,
    cacheDir,
    logsDir: joinPlatformPath('linux', stateDir, 'logs'),
  };
}
