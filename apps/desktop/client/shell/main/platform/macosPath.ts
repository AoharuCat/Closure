import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  readdirSync,
  realpathSync,
  type Stats,
} from 'node:fs';
import path from 'node:path';
import {
  isMacosSystemSymlinkPrefix,
  normalizePathForAllowCompare,
  normalizeUnicodePath,
  stripMacosPrivatePrefix,
} from '@closure/shared-contracts';

export interface CaseSensitivityProbeDeps {
  readonly platform?: NodeJS.Platform;
  readonly lstatSync?: (p: string) => Pick<Stats, 'dev' | 'ino' | 'isDirectory' | 'isSymbolicLink'>;
  readonly readdirSync?: (p: string) => readonly string[];
}

export interface EnsurePosixExecutableModeDeps {
  readonly existsSync?: (p: string) => boolean;
  readonly chmodSync?: (p: string, mode: number) => void;
}

const ASCII_LETTER_RE = /[a-zA-Z]/;
const WINDOWS_DRIVE_PREFIX_RE = /^[a-zA-Z]:[\\/]/;
const MACOS_PRIVATE_SYSTEM_PREFIX_RE = /^\/private\/(?:tmp|var|etc)(?:\/|$)/;
const MAX_DIR_ENTRIES_TO_SCAN = 64;

/**
 * Per-volume (`st.dev`) cache of read-only case-sensitivity probe results on `darwin`.
 * Keyed by `String(st.dev)` so case-insensitive APFS and mounted case-sensitive APFS
 * volumes coexist safely in one process.
 */
const volumeCaseSensitivityCache = new Map<string, boolean>();

function selectPathModule(
  targetPath: string,
  platform: NodeJS.Platform,
): typeof path.posix | typeof path.win32 {
  if (platform === 'win32' || WINDOWS_DRIVE_PREFIX_RE.test(targetPath)) {
    return path.win32;
  }
  return path.posix;
}

function flipAsciiCase(value: string): string {
  return value.replace(/[a-zA-Z]/g, (ch) =>
    ch >= 'a' && ch <= 'z' ? ch.toUpperCase() : ch.toLowerCase(),
  );
}

function isErrnoCode(err: unknown, code: string): boolean {
  return Boolean(
    err && typeof err === 'object' && 'code' in err && (err as { code?: unknown }).code === code,
  );
}

function probeFlippedNameOnSameVolume(
  parentDir: string,
  entryName: string,
  expectedDev: number | bigint,
  origStat: Pick<Stats, 'dev' | 'ino'>,
  pathMod: typeof path.posix | typeof path.win32,
  lstatFn: NonNullable<CaseSensitivityProbeDeps['lstatSync']>,
): boolean | null {
  if (!ASCII_LETTER_RE.test(entryName)) return null;
  const flipped = flipAsciiCase(entryName);
  if (flipped === entryName) return null;
  if (origStat.dev !== expectedDev) return null;
  // Never probe across a mountpoint boundary (e.g. case-sensitive volume mounted
  // under case-insensitive `/Volumes` on macOS): lookup semantics belong to `parentDir`.
  try {
    const parentStat = lstatFn(parentDir);
    if (parentStat.dev !== expectedDev) return null;
  } catch {
    return null;
  }

  const flippedPath = pathMod.join(parentDir, flipped);
  try {
    const flippedStat = lstatFn(flippedPath);
    return flippedStat.dev === origStat.dev && flippedStat.ino === origStat.ino;
  } catch (err) {
    if (isErrnoCode(err, 'ENOENT') || isErrnoCode(err, 'ENOTDIR')) {
      return false;
    }
    return null;
  }
}

/**
 * Zero-disk-write, read-only volume case-sensitivity probe:
 * - `win32`: always `true`
 * - `linux` (and other non-darwin POSIX): always `false`
 * - `darwin`: locates the nearest existing directory, caches by `st.dev`, and tests
 *   whether case-flipping an existing ASCII-named entry or same-volume ancestor resolves
 *   to the identical `(dev, ino)` inode. Returns `false` (Fail-Closed) when indeterminate.
 */
export function isCaseInsensitiveVolumeSync(
  targetPath: string,
  deps?: CaseSensitivityProbeDeps,
): boolean {
  const platform = deps?.platform ?? process.platform;
  if (platform === 'win32') return true;
  if (platform !== 'darwin') return false;
  if (typeof targetPath !== 'string' || !targetPath.trim()) return false;

  const pathMod = selectPathModule(targetPath, platform);
  const lstatFn = deps?.lstatSync ?? ((p: string) => lstatSync(p));
  const readdirFn = deps?.readdirSync ?? ((p: string) => readdirSync(p));

  const resolved = pathMod.resolve(normalizeUnicodePath(targetPath));

  // Walk upward to find the nearest existing path & directory on disk.
  let probePath = resolved;
  let existingPath: string | null = null;
  let existingStat: Pick<Stats, 'dev' | 'ino' | 'isDirectory' | 'isSymbolicLink'> | null = null;
  for (;;) {
    try {
      existingStat = lstatFn(probePath);
      existingPath = probePath;
      break;
    } catch {
      const parent = pathMod.dirname(probePath);
      if (parent === probePath) return false;
      probePath = parent;
    }
  }

  let dirPath = existingPath;
  let dirStat = existingStat;
  if (!dirStat.isDirectory()) {
    const parent = pathMod.dirname(existingPath);
    if (parent !== existingPath) {
      try {
        const parentStat = lstatFn(parent);
        if (parentStat.isDirectory()) {
          dirPath = parent;
          dirStat = parentStat;
        }
      } catch {
        // Keep existingStat if parent cannot be stated
      }
    }
  }

  const devKey = String(dirStat.dev);
  const cached = volumeCaseSensitivityCache.get(devKey);
  if (cached !== undefined) {
    return cached;
  }

  // 1. Fast path: test the nearest existing path's own basename if it contains ASCII letters.
  if (existingPath !== pathMod.dirname(existingPath)) {
    const fastVerdict = probeFlippedNameOnSameVolume(
      pathMod.dirname(existingPath),
      pathMod.basename(existingPath),
      dirStat.dev,
      existingStat,
      pathMod,
      lstatFn,
    );
    if (fastVerdict !== null) {
      volumeCaseSensitivityCache.set(devKey, fastVerdict);
      return fastVerdict;
    }
  }

  // 2. Scan up to MAX_DIR_ENTRIES_TO_SCAN real entries inside the nearest existing directory.
  try {
    const entries = readdirFn(dirPath);
    let checked = 0;
    for (const name of entries) {
      if (checked >= MAX_DIR_ENTRIES_TO_SCAN) break;
      if (!ASCII_LETTER_RE.test(name)) continue;
      checked += 1;
      const entryPath = pathMod.join(dirPath, name);
      try {
        const entryStat = lstatFn(entryPath);
        const verdict = probeFlippedNameOnSameVolume(
          dirPath,
          name,
          dirStat.dev,
          entryStat,
          pathMod,
          lstatFn,
        );
        if (verdict !== null) {
          volumeCaseSensitivityCache.set(devKey, verdict);
          return verdict;
        }
      } catch {
        // Skip transient/unreadable entry
      }
    }
  } catch {
    // Directory unreadable: fall through to ancestor chain
  }

  // 3. Walk ancestor directories staying strictly on the same `st.dev` volume.
  let cursor = dirPath;
  for (;;) {
    const parent = pathMod.dirname(cursor);
    if (parent === cursor) break;
    const base = pathMod.basename(cursor);
    try {
      const parentStat = lstatFn(parent);
      if (parentStat.dev !== dirStat.dev) break;
      const curStat = lstatFn(cursor);
      if (curStat.dev !== dirStat.dev) break;
      const verdict = probeFlippedNameOnSameVolume(
        parent,
        base,
        dirStat.dev,
        curStat,
        pathMod,
        lstatFn,
      );
      if (verdict !== null) {
        volumeCaseSensitivityCache.set(devKey, verdict);
        return verdict;
      }
    } catch {
      break;
    }
    cursor = parent;
  }

  // Indeterminate (e.g. empty root volume with no ASCII entries): Fail-Closed without poisoning cache.
  return false;
}

export function clearVolumeCaseSensitivityCacheForTest(): void {
  volumeCaseSensitivityCache.clear();
}

/**
 * Scope/allowlist path comparison normalization:
 * - Normalizes Unicode to NFC and separators to `/`.
 * - Folds case on `win32`, and on `darwin` ONLY when the volume is proven case-insensitive.
 * - Preserves case on case-sensitive APFS volumes and `linux` (Fail-Closed).
 */
export function normalizeScopePathForCompare(
  targetPath: string,
  platform?: NodeJS.Platform,
  deps?: CaseSensitivityProbeDeps,
): string {
  const effectivePlatform = platform ?? deps?.platform ?? process.platform;
  return normalizePathForAllowCompare(targetPath, {
    platform: effectivePlatform,
    caseInsensitiveVolume: isCaseInsensitiveVolumeSync(targetPath, {
      ...deps,
      platform: effectivePlatform,
    }),
  });
}

/**
 * Ensures an extracted/downloaded binary has POSIX executable mode (`0o755`) on non-Windows hosts.
 * No-op on `win32` or when the file does not exist.
 */
export function ensurePosixExecutableMode(
  filePath: string,
  platform: NodeJS.Platform = process.platform,
  deps?: EnsurePosixExecutableModeDeps,
): void {
  if (platform === 'win32') return;
  if (typeof filePath !== 'string' || !filePath.trim()) return;
  const existsFn = deps?.existsSync ?? existsSync;
  const chmodFn = deps?.chmodSync ?? chmodSync;
  if (!existsFn(filePath)) return;
  chmodFn(filePath, 0o755);
}

/**
 * Returns `true` ONLY on `darwin` when the sole symlink difference between `inputPath`
 * and `realPath` is one of the three canonical macOS root-level system aliases:
 *   `/tmp` <-> `/private/tmp`
 *   `/var` <-> `/private/var`
 *   `/etc` <-> `/private/etc`
 *
 * Strictly rejects any symlink inside user directories, workspace roots, or arbitrary
 * subdirectories under `/tmp` or `/var`.
 */
export function isMacosSystemRootSymlinkAlias(
  inputPath: string,
  realPath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform !== 'darwin') return false;
  if (!inputPath || !realPath) return false;

  const normInput = normalizePathForAllowCompare(inputPath, {
    platform: 'darwin',
    caseInsensitiveVolume: false,
  });
  const normReal = normalizePathForAllowCompare(realPath, {
    platform: 'darwin',
    caseInsensitiveVolume: false,
  });
  if (normInput === normReal) return false;
  if (!isMacosSystemSymlinkPrefix(normInput) || !isMacosSystemSymlinkPrefix(normReal)) {
    return false;
  }

  const inputHasPrivate = MACOS_PRIVATE_SYSTEM_PREFIX_RE.test(normInput);
  const realHasPrivate = MACOS_PRIVATE_SYSTEM_PREFIX_RE.test(normReal);
  if (inputHasPrivate === realHasPrivate) {
    return false;
  }

  return stripMacosPrivatePrefix(normInput) === stripMacosPrivatePrefix(normReal);
}

const MACOS_SYSTEM_ROOT_SYMLINKS = new Set(['/var', '/tmp', '/etc']);

/**
 * Returns `true` ONLY on `darwin` when `candidate` is one of the three canonical
 * macOS system root symlinks (`/var`, `/tmp`, `/etc`) resolving to a real non-symlink
 * directory under `/private/*`. Always returns `false` (Fail-Closed) on other platforms
 * or for any user/project symlink.
 */
export function isMacosSystemRootSymlinkAncestor(
  candidate: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform !== 'darwin') return false;
  const normCandidate = normalizePathForAllowCompare(candidate, {
    platform: 'darwin',
    caseInsensitiveVolume: false,
  });
  if (!MACOS_SYSTEM_ROOT_SYMLINKS.has(normCandidate)) return false;
  try {
    const canonical = realpathSync(candidate);
    if (!isMacosSystemRootSymlinkAlias(candidate, canonical, platform)) return false;
    const realStat = lstatSync(canonical);
    return !realStat.isSymbolicLink() && realStat.isDirectory();
  } catch {
    return false;
  }
}

/**
 * Resolves the POSIX file mode to apply when extracting a ZIP entry on non-Windows hosts.
 * Strips setuid/setgid/sticky bits (`0o7000`) and returns `0o755` iff any execute bit (`0o111`) is set.
 */
export function resolveExtractedPosixFileMode(
  unixPermissions: number | string | null | undefined,
  platform: NodeJS.Platform = process.platform,
): number | undefined {
  if (platform === 'win32') return undefined;
  if (typeof unixPermissions !== 'number' || !Number.isFinite(unixPermissions)) return undefined;
  const sanitized = unixPermissions & ~0o7000;
  return (sanitized & 0o111) !== 0 ? 0o755 : undefined;
}

const UNIX_SENSITIVE_SYSTEM_PREFIXES = [
  '/etc',
  '/private/etc',
  '/usr',
  '/bin',
  '/sbin',
  '/root',
  '/proc',
  '/sys',
  '/dev',
  '/system',
  '/library',
] as const;

/** Checks whether a lowercased forward-slash POSIX path resides in a sensitive OS system directory. */
export function isUnixSensitiveSystemDirPath(lowerForwardPath: string): boolean {
  for (const prefix of UNIX_SENSITIVE_SYSTEM_PREFIXES) {
    if (lowerForwardPath === prefix || lowerForwardPath.startsWith(`${prefix}/`)) {
      return true;
    }
  }
  return false;
}

export const DARWIN_HOMEBREW_TRUSTED_ROOTS = ['/opt/homebrew', '/usr/local'] as const;

export interface ValidateManagedToolPathDeps {
  readonly lstatSync?: (p: string) => { isSymbolicLink(): boolean; isFile(): boolean };
  readonly realpathSync?: (p: string) => string;
  readonly trustedHomebrewRoots?: readonly string[];
}

function isInsideTrustedHomebrewRoot(targetPath: string, trustedRoots: readonly string[]): boolean {
  const normTarget = targetPath.replace(/\\/g, '/').replace(/\/+$/, '');
  for (const root of trustedRoots) {
    const normRoot = root.replace(/\\/g, '/').replace(/\/+$/, '');
    if (normTarget.startsWith(`${normRoot}/`)) return true;
  }
  return false;
}

/**
 * Validates a symlink candidate for a managed CLI tool:
 * only permits `darwin` Homebrew symlinks under `/opt/homebrew/` or `/usr/local/`
 * whose `realpath` stays inside trusted Homebrew roots and targets an ordinary file.
 */
export function validateDarwinHomebrewSymlinkTarget(
  candidate: string,
  platform: NodeJS.Platform,
  assertNotInternalMetadata: (target: string) => void,
  deps?: ValidateManagedToolPathDeps,
): string {
  const trustedRoots = deps?.trustedHomebrewRoots ?? DARWIN_HOMEBREW_TRUSTED_ROOTS;
  if (platform !== 'darwin' || !isInsideTrustedHomebrewRoot(candidate, trustedRoots)) {
    throw new Error(`managed-tool-symlink-forbidden: 所选工具路径不能为符号链接：${candidate}`);
  }
  const lstatFn = deps?.lstatSync ?? ((p: string) => lstatSync(p));
  const realpathFn = deps?.realpathSync ?? ((p: string) => realpathSync(p));
  let realTarget: string;
  try {
    realTarget = realpathFn(candidate);
  } catch {
    throw new Error(`managed-tool-symlink-forbidden: 无法解析 Homebrew 符号链接目标：${candidate}`);
  }
  if (!isInsideTrustedHomebrewRoot(realTarget, trustedRoots)) {
    throw new Error(
      `managed-tool-symlink-forbidden: Homebrew 符号链接目标越出可信根目录：${candidate}`,
    );
  }
  assertNotInternalMetadata(realTarget);
  let realStat;
  try {
    realStat = lstatFn(realTarget);
  } catch {
    throw new Error(`所选文件不存在或不可用：${realTarget}`);
  }
  if (realStat.isSymbolicLink() || !realStat.isFile()) {
    throw new Error(
      `managed-tool-symlink-forbidden: Homebrew 符号链接目标不是常规可执行文件：${realTarget}`,
    );
  }
  return realTarget;
}

/** Copies staged native shared libraries (`.dll`/`.dylib`/`.so`) and ensures POSIX `0o755` on `.dylib`/`.so`. */
export function copyStagedSharedLibrariesWithMode(
  libFiles: readonly string[],
  stageDir: string,
  platform: NodeJS.Platform,
): void {
  for (const libFile of libFiles) {
    const stagedLib = path.join(stageDir, path.basename(libFile));
    copyFileSync(libFile, stagedLib);
    if (/\.(dylib|so)$/i.test(libFile)) {
      ensurePosixExecutableMode(stagedLib, platform);
    }
  }
}
