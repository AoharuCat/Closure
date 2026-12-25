import { foldPathForDenyOrKey, normalizeUnicodePath } from '@closure/shared-contracts';
import { isMacPlatform } from '../platform/macosShortcuts';
import { getDesktopNamespace } from '../api/callDesktop';

/**
 * Single-source canonical project path normalization for renderer caches,
 * stores, and cross-project isolation guards.
 *
 * Mirrors shell `normalizeProjectKey` (`foldPathForDenyOrKey`):
 * - Normalizes Unicode text to NFC (so macOS APFS NFD Hangul/Japanese/accented
 *   paths match NFC strings reliably);
 * - Unifies separator style (`\` vs `/`), collapses redundant separators, and
 *   strips trailing slashes while preserving `/` and `c:/`;
 * - Folds case to lowercase for Windows drive/UNC paths on all hosts, and for
 *   POSIX paths when running on macOS (`darwin` APFS default case-insensitivity),
 *   preserving POSIX case on Linux / non-darwin hosts.
 */

function isWindowsStylePath(rawPath: string | null | undefined): boolean {
  if (typeof rawPath !== 'string') return false;
  const trimmed = rawPath.trim();
  return (
    /^[a-z]:(?:[\\/]|$)/i.test(trimmed) || trimmed.startsWith('\\\\') || trimmed.startsWith('//')
  );
}

function isPosixAbsolutePath(rawPath: string | null | undefined): boolean {
  if (typeof rawPath !== 'string') return false;
  const trimmed = rawPath.trim();
  return trimmed.startsWith('/') && !trimmed.startsWith('//');
}

function normalizePathSlashes(rawPath: string): { normalized: string; isUnc: boolean } {
  const trimmed = normalizeUnicodePath(rawPath.trim());
  if (!trimmed) return { normalized: '', isUnc: false };

  const isUnc = trimmed.startsWith('\\\\') || trimmed.startsWith('//');
  let normalized = trimmed.replace(/\\/g, '/');

  if (isUnc) {
    const rest = normalized.replace(/^\/+/, '').replace(/\/{2,}/g, '/');
    normalized = `//${rest}`;
  } else {
    normalized = normalized.replace(/\/{2,}/g, '/');
  }

  // Strip trailing slashes while preserving POSIX root `/` or Windows drive root `c:/`
  if (/^[a-z]:\/+$/i.test(normalized)) {
    normalized = `${normalized.slice(0, 2)}/`;
  } else if (normalized.length > 1) {
    normalized = normalized.replace(/\/+$/, '');
    if (normalized === '') normalized = '/';
  }

  return { normalized, isUnc };
}

function resolveCanonicalPosixPlatform(platformOverride?: NodeJS.Platform): NodeJS.Platform {
  if (platformOverride !== undefined) return platformOverride;
  if (typeof window !== 'undefined') {
    const bridgePlatform = getDesktopNamespace('system')?.platform;
    if (typeof bridgePlatform === 'string' && bridgePlatform.length > 0) {
      const lower = bridgePlatform.toLowerCase();
      if (lower === 'darwin' || lower === 'win32' || lower === 'linux') {
        return lower;
      }
    }
  }
  return isMacPlatform() ? 'darwin' : 'linux';
}

/**
 * Detect whether the current desktop platform treats relative filesystem paths
 * as case-insensitive (`win32` -> `true`, `linux` / `darwin` -> `false`).
 * Safely defaults to `false` when the Electron preload bridge is absent.
 */
export function isCaseInsensitivePathPlatform(platformOverride?: string): boolean {
  const platform =
    typeof platformOverride === 'string' && platformOverride.length > 0
      ? platformOverride
      : typeof window !== 'undefined'
        ? getDesktopNamespace('system')?.platform
        : undefined;
  return platform === 'win32';
}

function shouldFoldCaseForContext(options?: {
  platform?: string;
  basePath?: string | null;
  caseInsensitive?: boolean;
}): boolean {
  if (typeof options?.caseInsensitive === 'boolean') return options.caseInsensitive;
  if (isWindowsStylePath(options?.basePath)) return true;
  if (isPosixAbsolutePath(options?.basePath)) return false;
  return isCaseInsensitivePathPlatform(options?.platform);
}

/**
 * Normalize a raw project or absolute file path into its canonical comparison string.
 * Returns `''` for null, undefined, or whitespace-only inputs.
 * Windows drive/UNC paths are case-folded on all hosts; POSIX paths are NFC-normalized
 * and case-folded on `darwin` (APFS default) while strictly preserving case on Linux.
 */
export function canonicalProjectPath(
  projectPath: string | null | undefined,
  platformOverride?: NodeJS.Platform,
): string {
  if (typeof projectPath !== 'string') return '';
  const trimmed = normalizeUnicodePath(projectPath.trim());
  if (!trimmed) return '';

  if (isWindowsStylePath(trimmed)) {
    return foldPathForDenyOrKey(trimmed, 'win32');
  }

  const posixPlatform = resolveCanonicalPosixPlatform(platformOverride);
  // Only fold POSIX path case on macOS (APFS default case-insensitive); keep exact case on Linux/non-darwin.
  return foldPathForDenyOrKey(trimmed, posixPlatform === 'darwin' ? 'darwin' : 'linux');
}

/**
 * Normalize a relative path for comparison: normalizes Unicode to NFC and separators
 * to `/`, strips leading `./`, leading `/`, redundant `//`, and trailing `/`.
 * Folds case only on case-insensitive platforms (`win32`) or when `basePath`
 * is a Windows drive/UNC path; preserves case strictly on POSIX/Linux.
 */
export function normalizeRelativePathForCompare(
  rel: string | null | undefined,
  options?: { platform?: string; basePath?: string | null; caseInsensitive?: boolean },
): string {
  if (typeof rel !== 'string') return '';
  const trimmed = normalizeUnicodePath(rel.trim());
  if (!trimmed) return '';
  const cleaned = trimmed
    .replace(/\\/g, '/')
    .replace(/\/{2,}/g, '/')
    .replace(/^(?:\.\/)+/, '')
    .replace(/^\/+/, '')
    .replace(/\/+$/, '');
  if (!cleaned) return '';
  return shouldFoldCaseForContext(options) ? cleaned.toLowerCase() : cleaned;
}

/**
 * Strip `root` prefix from `full` on a path-segment boundary, returning the
 * remaining relative path with its original casing preserved (`''` when equal),
 * or `null` when `full` is not inside `root`.
 *
 * Case-folding rules:
 * - Windows drive-letter or UNC paths -> case-insensitive prefix comparison.
 * - POSIX absolute paths (`/foo/Bar`) -> strictly case-sensitive comparison.
 * - Relative `root` & `full` -> platform-aware via `isCaseInsensitivePathPlatform()`.
 */
export function stripPathPrefix(
  full: string | null | undefined,
  root: string | null | undefined,
  options?: { platform?: string; caseInsensitive?: boolean },
): string | null {
  if (typeof full !== 'string' || typeof root !== 'string') return null;
  const fullInfo = normalizePathSlashes(full);
  const rootInfo = normalizePathSlashes(root);
  if (!fullInfo.normalized || !rootInfo.normalized) return null;

  const normFull = fullInfo.normalized;
  const normRoot = rootInfo.normalized;

  const caseInsensitive =
    typeof options?.caseInsensitive === 'boolean'
      ? options.caseInsensitive
      : isWindowsStylePath(normRoot) || isWindowsStylePath(normFull)
        ? true
        : isPosixAbsolutePath(normRoot) || isPosixAbsolutePath(normFull)
          ? false
          : isCaseInsensitivePathPlatform(options?.platform);

  if (normRoot === '/') {
    if (normFull === '/') return '';
    if (normFull.startsWith('/') && !normFull.startsWith('//')) {
      return normFull.slice(1);
    }
    return null;
  }

  const rootForSplit = /^[a-z]:\/$/i.test(normRoot) ? normRoot.slice(0, 2) : normRoot;
  const fullForSplit = /^[a-z]:\/$/i.test(normFull) ? normFull.slice(0, 2) : normFull;
  const rootSegs = rootForSplit.split('/');
  const fullSegs = fullForSplit.split('/');

  if (fullSegs.length < rootSegs.length) return null;
  for (let i = 0; i < rootSegs.length; i++) {
    const a = fullSegs[i];
    const b = rootSegs[i];
    const match = caseInsensitive ? a.toLowerCase() === b.toLowerCase() : a === b;
    if (!match) return null;
  }

  return fullSegs.slice(rootSegs.length).join('/');
}

/**
 * Nullable variant of `canonicalProjectPath`: returns `null` when empty.
 */
export function canonicalProjectKey(
  projectPath: string | null | undefined,
  platformOverride?: NodeJS.Platform,
): string | null {
  const norm = canonicalProjectPath(projectPath, platformOverride);
  return norm.length > 0 ? norm : null;
}

/**
 * Compare two project paths by canonical identity.
 * Preserves legacy nullish semantics: both empty -> `a === b`, single empty -> `false`.
 */
export function isSameCanonicalProjectPath(
  a: string | null | undefined,
  b: string | null | undefined,
  platformOverride?: NodeJS.Platform,
): boolean {
  if (!a || !b) return a === b;
  return canonicalProjectPath(a, platformOverride) === canonicalProjectPath(b, platformOverride);
}
