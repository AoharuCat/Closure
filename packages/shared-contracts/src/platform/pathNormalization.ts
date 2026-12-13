/**
 * Pure platform path normalization & macOS safety primitives (zero `fs` / Electron deps).
 *
 * Designed for Fail-Closed path comparisons across Windows (NTFS), macOS (APFS
 * case-insensitive default + optional case-sensitive volumes + NFD filenames), and Linux.
 */

export interface NormalizeRelativePosixPathOptions {
  readonly foldCase?: boolean;
}

export interface NormalizePathForAllowCompareOptions {
  readonly platform?: NodeJS.Platform;
  readonly caseInsensitiveVolume?: boolean;
}

/**
 * macOS executable bundle directory extensions.
 * On macOS these are directories that Finder/LaunchServices treat as executable bundles.
 */
export const MACOS_EXECUTABLE_BUNDLE_EXTENSIONS: ReadonlySet<string> = new Set([
  '.app',
  '.workflow',
  '.scptd',
  '.action',
  '.prefpane',
  '.qlgenerator',
  '.bundle',
  '.osax',
  '.framework',
  '.plugin',
]);

/**
 * Canonical macOS root-level system symlink aliases.
 * Only these three system root symlinks are recognized; arbitrary user-directory
 * symlinks are NEVER relaxed.
 */
export const MACOS_SYSTEM_SYMLINK_ALIASES: ReadonlyArray<
  readonly [alias: string, canonical: string]
> = Object.freeze([
  Object.freeze(['/tmp', '/private/tmp'] as const),
  Object.freeze(['/var', '/private/var'] as const),
  Object.freeze(['/etc', '/private/etc'] as const),
]);

const MACOS_PRIVATE_SYSTEM_PREFIX_RE = /^\/private(\/(?:tmp|var|etc)(?:\/.*)?)$/i;
const MACOS_SYSTEM_SYMLINK_PREFIX_RE = /^\/(?:(?:private\/)?(?:tmp|var|etc))(?:\/|$)/i;
const WINDOWS_DRIVE_ROOT_RE = /^[a-zA-Z]:\/$/;

function getRuntimePlatform(platform?: NodeJS.Platform): NodeJS.Platform {
  if (platform !== undefined) return platform;
  return typeof process !== 'undefined' ? process.platform : 'linux';
}

function canonicalizeSeparatorsAndTrailingSlash(value: string): string {
  const nfc = normalizeUnicodePath(value);
  let out = nfc.replace(/\\/g, '/');

  if (out.startsWith('//')) {
    out = `//${out.slice(2).replace(/\/{2,}/g, '/')}`;
  } else {
    out = out.replace(/\/{2,}/g, '/');
  }

  while (out.length > 1 && out.endsWith('/')) {
    if (WINDOWS_DRIVE_ROOT_RE.test(out) || out === '//') {
      break;
    }
    out = out.slice(0, -1);
  }

  return out;
}

/**
 * Normalizes Unicode path text to NFC so macOS NFD filenames (e.g. Hangul,
 * Japanese dakuten/handakuten, accented Latin) match NFC strings reliably.
 */
export function normalizeUnicodePath(value: string): string {
  return value.normalize('NFC');
}

/**
 * Normalizes a relative path to POSIX forward slashes with NFC Unicode normalization,
 * stripping redundant leading `./` segments and optional case folding.
 */
export function normalizeRelativePosixPath(
  relPath: string,
  opts?: NormalizeRelativePosixPathOptions,
): string {
  let out = normalizeUnicodePath(relPath)
    .replace(/\\/g, '/')
    .replace(/\/{2,}/g, '/');
  out = out.replace(/^(?:\.\/)+/, '');
  out = out.replace(/\/\.(?=\/)/g, '');
  if (out.length > 1 && out.endsWith('/')) {
    out = out.replace(/\/+$/, '');
    if (out.length === 0) out = '/';
  }
  if (opts?.foldCase === true) {
    out = out.toLowerCase();
  }
  return out;
}

/**
 * Fail-Closed path folding for deny lists, blacklists, lock keys, self-write
 * suppression, and cross-project isolation.
 *
 * - Normalizes Unicode to NFC.
 * - Unifies slashes to `/` and removes trailing slashes (preserving `/` and `C:/`).
 * - Folds case to lowercase on both `win32` and `darwin` (Fail-Closed on APFS default
 *   case-insensitive volumes), preserving case on `linux`.
 */
export function foldPathForDenyOrKey(targetPath: string, platform?: NodeJS.Platform): string {
  const canonical = canonicalizeSeparatorsAndTrailingSlash(targetPath);
  const resolvedPlatform = getRuntimePlatform(platform);
  if (resolvedPlatform === 'win32' || resolvedPlatform === 'darwin') {
    return canonical.toLowerCase();
  }
  return canonical;
}

/**
 * Fail-Closed path normalization for allowlist / whitelist comparisons.
 *
 * - Normalizes Unicode to NFC and canonicalizes separators.
 * - `win32`: folds case to lowercase.
 * - `darwin`: folds case ONLY when `caseInsensitiveVolume === true`; otherwise
 *   preserves original case (Fail-Closed for case-sensitive APFS volumes).
 * - `linux` (and other POSIX): preserves original case.
 */
export function normalizePathForAllowCompare(
  targetPath: string,
  opts?: NormalizePathForAllowCompareOptions,
): string {
  const canonical = canonicalizeSeparatorsAndTrailingSlash(targetPath);
  const resolvedPlatform = getRuntimePlatform(opts?.platform);
  if (resolvedPlatform === 'win32') {
    return canonical.toLowerCase();
  }
  if (resolvedPlatform === 'darwin' && opts?.caseInsensitiveVolume === true) {
    return canonical.toLowerCase();
  }
  return canonical;
}

/**
 * Inspects every path segment for dangerous macOS executable bundle extensions
 * (case-insensitive, NFC-normalized, resistant to trailing dot/whitespace bypasses).
 */
export function hasDangerousMacosBundleSegment(filePath: string): boolean {
  if (!filePath) return false;
  const nfc = normalizeUnicodePath(filePath);
  const segments = nfc.split(/[\\/]+/);
  for (const rawSegment of segments) {
    if (!rawSegment) continue;
    const cleaned = rawSegment.replace(/[\s.]+$/, '').toLowerCase();
    if (!cleaned) continue;
    for (const ext of MACOS_EXECUTABLE_BUNDLE_EXTENSIONS) {
      if (cleaned.endsWith(ext)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Strips the macOS `/private` prefix ONLY for the three canonical system symlink
 * roots (`/private/tmp`, `/private/var`, `/private/etc`). Never alters arbitrary
 * `/private/...` or user paths.
 */
export function stripMacosPrivatePrefix(p: string): string {
  if (!p) return p;
  const nfc = normalizeUnicodePath(p);
  const match = MACOS_PRIVATE_SYSTEM_PREFIX_RE.exec(nfc);
  return match ? match[1]! : nfc;
}

/**
 * Returns true if `p` starts with one of the three macOS system symlink roots
 * (`/tmp`, `/var`, `/etc`) or their `/private/*` canonical targets on a segment boundary.
 * Never returns true for user directories or arbitrary paths.
 */
export function isMacosSystemSymlinkPrefix(p: string): boolean {
  if (!p) return false;
  const nfc = normalizeUnicodePath(p);
  return MACOS_SYSTEM_SYMLINK_PREFIX_RE.test(nfc);
}
