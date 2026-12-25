/**
 * Dual-root (`bundled-or-userData`) resolver for the local-embedding & sharp runtime.
 *
 * Resolution priority:
 * 1. `bundledRoot` (Full package resource directory, e.g. `${resourcesPath}/local-embedding/runtime`)
 * 2. Managed `userData` directory (`${userDataRoot}/local-embedding/runtime/<platform>-<arch>`)
 *
 * Enforces zero-symlink invariants within the managed runtime subtree via
 * `isLinkFreeDirectoryUnderCanonicalRoot` / `assertPathChainLinkFreeUnderBase` (Linux/Win)
 * and `isMacosSystemRootSymlinkAlias` (macOS `/tmp`, `/var`, `/etc`), while tolerating
 * OS-level canonical ancestor roots. Never substitutes a foreign platform/arch runtime.
 */
import { existsSync, lstatSync, readdirSync, realpathSync } from 'node:fs';
import { lstat, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { foldPathForDenyOrKey } from '@closure/shared-contracts';
import { isMacosSystemRootSymlinkAlias } from '@closure/shell-core/platform/macosPath';
import {
  assertPathChainLinkFreeUnderBase,
  isLinkFreeDirectoryUnderCanonicalRoot,
} from '../../linuxCanonicalRootGuard';
import {
  EMBEDDING_RUNTIME_ENTRY,
  ORT_COMPONENT_ENTRY,
  formatRuntimeTargetKey,
  getEmbeddingRuntimeCatalog,
  type EmbeddingRuntimeCatalog,
  type OrtComponentCatalog,
  type RuntimeTargetKey,
} from './runtimeCatalog';

export type EmbeddingRuntimeRootSource = 'bundled' | 'userData';

export type EmbeddingRuntimeRootCandidateStatus =
  | 'selected'
  | 'missing'
  | 'symlink-rejected'
  | 'target-mismatch'
  | 'entry-missing'
  | 'invalid-path';

export interface EmbeddingRuntimeRootCandidateDiagnostic {
  readonly source: EmbeddingRuntimeRootSource;
  readonly directory: string;
  readonly status: EmbeddingRuntimeRootCandidateStatus;
  readonly detail?: string;
}

export interface ResolveEmbeddingRuntimeRootOptions {
  readonly bundledRoot?: string;
  readonly userDataRoot?: string;
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
  readonly mode?: 'embedding' | 'ort-component';
  readonly catalog?: EmbeddingRuntimeCatalog | OrtComponentCatalog;
  readonly isLinkFreeDirectory?: (directory: string, platform: NodeJS.Platform) => Promise<boolean>;
}

export interface ResolvedEmbeddingRuntimeRoot {
  readonly source: EmbeddingRuntimeRootSource;
  readonly directory: string;
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  readonly targetKey: RuntimeTargetKey | null;
  readonly diagnostics: readonly EmbeddingRuntimeRootCandidateDiagnostic[];
}

export interface SharpRuntimeCandidate {
  readonly source: EmbeddingRuntimeRootSource;
  readonly runtimeDir: string;
  readonly sharpDir: string;
  readonly anchorPackageJson: string;
}

const NATIVE_PAYLOAD_RE = /(?:\.node|\.dll|\.so(?:\.\d+)*|\.dylib)$/i;
const WINDOWS_DRIVE_PATH_RE = /^[A-Za-z]:[\\/]/;

function realpathNativeSync(target: string): string {
  return typeof realpathSync.native === 'function'
    ? realpathSync.native(target)
    : realpathSync(target);
}

function sameFoldedPath(left: string, right: string): boolean {
  return foldPathForDenyOrKey(left) === foldPathForDenyOrKey(right);
}

export function getBundledEmbeddingRuntimeRoot(resourcesPath: string): string {
  return path.join(path.resolve(resourcesPath), 'local-embedding', 'runtime');
}

export function getManagedUserDataEmbeddingRuntimeRoot(
  userDataRoot: string,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string {
  return path.join(path.resolve(userDataRoot), 'local-embedding', 'runtime', `${platform}-${arch}`);
}

/**
 * Verifies asynchronously that `directory` is an ordinary, symlink-free directory under its
 * canonical root. Reuses `isMacosSystemRootSymlinkAlias` on macOS and
 * `isLinkFreeDirectoryUnderCanonicalRoot` on Linux/Windows.
 */
export async function isLinkFreeRuntimeDirectory(
  directory: string,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  const resolved = path.resolve(directory);
  let st;
  try {
    st = await lstat(resolved);
  } catch {
    return false;
  }
  if (!st.isDirectory() || st.isSymbolicLink()) return false;

  if (platform === 'darwin' && !WINDOWS_DRIVE_PATH_RE.test(resolved)) {
    try {
      const canonical = await realpath(resolved);
      if (
        sameFoldedPath(canonical, resolved) ||
        isMacosSystemRootSymlinkAlias(resolved, canonical, 'darwin')
      ) {
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  try {
    return await isLinkFreeDirectoryUnderCanonicalRoot(resolved, undefined, { platform });
  } catch {
    return false;
  }
}

/**
 * Synchronous symlink-free directory guard used by synchronous `sharp` probing.
 * Rejects symlinks on the directory itself or inside the managed subtree while tolerating
 * macOS `/tmp`/`/var`/`/etc` system root aliases and Linux canonical ancestor roots.
 */
export function isLinkFreeRuntimeDirectorySync(
  directory: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const resolved = path.resolve(directory);
  let st;
  try {
    st = lstatSync(resolved, { bigint: true });
  } catch {
    return false;
  }
  if (!st.isDirectory() || st.isSymbolicLink()) return false;

  if (platform === 'darwin' && !WINDOWS_DRIVE_PATH_RE.test(resolved)) {
    try {
      const canonical = realpathNativeSync(resolved);
      return (
        sameFoldedPath(canonical, resolved) ||
        isMacosSystemRootSymlinkAlias(resolved, canonical, 'darwin')
      );
    } catch {
      return false;
    }
  }

  try {
    assertPathChainLinkFreeUnderBase(resolved, undefined, { platform });
    const canonical = realpathNativeSync(resolved);
    const canonicalStat = lstatSync(canonical, { bigint: true });
    return (
      !canonicalStat.isSymbolicLink() &&
      canonicalStat.dev === st.dev &&
      canonicalStat.ino === st.ino
    );
  } catch {
    return false;
  }
}

/**
 * Verifies synchronously that `targetPath` lies strictly inside `rootDir` with zero symlinks
 * along the relative suffix from `rootDir` down to `targetPath`.
 */
export function isLinkFreeSubpathUnderRootSync(
  targetPath: string,
  rootDir: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  try {
    assertPathChainLinkFreeUnderBase(targetPath, rootDir, { platform });
    return true;
  } catch {
    return false;
  }
}

async function isOrdinaryFileNoSymlink(
  root: string,
  relativePosixPath: string,
): Promise<'ok' | 'missing' | 'symlink'> {
  const segments = relativePosixPath.split('/').filter(Boolean);
  let cursor = root;
  for (let i = 0; i < segments.length; i += 1) {
    cursor = path.join(cursor, segments[i]!);
    let st;
    try {
      st = await lstat(cursor);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
      return 'missing';
    }
    if (st.isSymbolicLink()) return 'symlink';
    const isLast = i === segments.length - 1;
    if (isLast ? !st.isFile() : !st.isDirectory()) return 'missing';
  }
  return 'ok';
}

async function hasForeignOrtBinDir(root: string, platform: string, arch: string): Promise<boolean> {
  const napiRoot = path.join(root, 'node_modules', 'onnxruntime-node', 'bin', 'napi-v6');
  let platformEntries;
  try {
    platformEntries = await readdir(napiRoot, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const pEntry of platformEntries) {
    if (!pEntry.isDirectory() || pEntry.isSymbolicLink()) continue;
    if (pEntry.name !== platform) return true;
    try {
      const archEntries = await readdir(path.join(napiRoot, pEntry.name), { withFileTypes: true });
      for (const aEntry of archEntries) {
        if (!aEntry.isDirectory() || aEntry.isSymbolicLink()) continue;
        if (aEntry.name !== arch) return true;
      }
    } catch {
      // ignore
    }
  }
  return false;
}

function matchesSharpPlatformPackageName(pkgName: string, platform: string, arch: string): boolean {
  if (pkgName === `sharp-${platform}-${arch}` || pkgName === `sharp-libvips-${platform}-${arch}`) {
    return true;
  }
  if (platform === 'linux') {
    return pkgName === `sharp-linuxmusl-${arch}` || pkgName === `sharp-libvips-linuxmusl-${arch}`;
  }
  return false;
}

function isForeignSharpOnlyLayoutSync(root: string, platform: string, arch: string): boolean {
  const imgDir = path.join(root, 'node_modules', '@img');
  if (!existsSync(imgDir)) return false;
  let entries;
  try {
    entries = readdirSync(imgDir, { withFileTypes: true });
  } catch {
    return false;
  }
  let sawPlatformSharp = false;
  let sawMatchingSharp = false;
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    if (!entry.name.startsWith('sharp-')) continue;
    sawPlatformSharp = true;
    if (matchesSharpPlatformPackageName(entry.name, platform, arch)) {
      sawMatchingSharp = true;
    }
  }
  return sawPlatformSharp && !sawMatchingSharp;
}

async function inspectCandidate(
  source: EmbeddingRuntimeRootSource,
  rawDir: string,
  platform: NodeJS.Platform,
  arch: string,
  mode: 'embedding' | 'ort-component',
  catalog: EmbeddingRuntimeCatalog | OrtComponentCatalog | undefined,
  linkFreeCheck: (directory: string, platform: NodeJS.Platform) => Promise<boolean>,
): Promise<EmbeddingRuntimeRootCandidateDiagnostic> {
  if (!rawDir || !path.isAbsolute(rawDir)) {
    return Object.freeze({
      source,
      directory: rawDir,
      status: 'invalid-path',
      detail: 'Runtime root must be an absolute path',
    });
  }
  const resolved = path.resolve(rawDir);
  let rootStat;
  try {
    rootStat = await lstat(resolved);
  } catch {
    return Object.freeze({ source, directory: resolved, status: 'missing' });
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return Object.freeze({
      source,
      directory: resolved,
      status: rootStat.isSymbolicLink() ? 'symlink-rejected' : 'missing',
    });
  }
  if (!(await linkFreeCheck(resolved, platform))) {
    return Object.freeze({
      source,
      directory: resolved,
      status: 'symlink-rejected',
      detail: 'Runtime root traverses a forbidden symlink',
    });
  }

  const expectedEntry =
    mode === 'ort-component' ? ORT_COMPONENT_ENTRY : (catalog?.entry ?? EMBEDDING_RUNTIME_ENTRY);
  const entryCheck = await isOrdinaryFileNoSymlink(resolved, expectedEntry);
  if (entryCheck === 'symlink') {
    return Object.freeze({
      source,
      directory: resolved,
      status: 'symlink-rejected',
      detail: `Entry traverses a symlink: ${expectedEntry}`,
    });
  }

  const hasCalibratedFiles = Boolean(
    catalog &&
      catalog.platform === platform &&
      catalog.arch === arch &&
      catalog.checksumCalibrated !== false &&
      catalog.files.length > 0 &&
      catalog.missingArtifacts.length === 0,
  );

  if (hasCalibratedFiles && catalog) {
    const nativeFiles = catalog.files.filter((file) => NATIVE_PAYLOAD_RE.test(file.path));
    for (const nativeFile of nativeFiles) {
      const check = await isOrdinaryFileNoSymlink(resolved, nativeFile.path);
      if (check === 'symlink') {
        return Object.freeze({
          source,
          directory: resolved,
          status: 'symlink-rejected',
          detail: `Native artifact traverses a symlink: ${nativeFile.path}`,
        });
      }
      if (check === 'missing') {
        const hasForeign = await hasForeignOrtBinDir(resolved, platform, arch);
        return Object.freeze({
          source,
          directory: resolved,
          status: entryCheck === 'ok' || hasForeign ? 'target-mismatch' : 'entry-missing',
          detail: `Missing target native artifact for ${platform}/${arch}: ${nativeFile.path}`,
        });
      }
    }
    if (entryCheck !== 'ok') {
      return Object.freeze({
        source,
        directory: resolved,
        status: 'entry-missing',
        detail: `Missing runtime entry: ${expectedEntry}`,
      });
    }
    return Object.freeze({ source, directory: resolved, status: 'selected' });
  }

  // Fallback structural check when target catalog is not calibrated (e.g. probing layout only).
  if (entryCheck !== 'ok') {
    const hasForeign = await hasForeignOrtBinDir(resolved, platform, arch);
    return Object.freeze({
      source,
      directory: resolved,
      status: hasForeign ? 'target-mismatch' : 'entry-missing',
      detail: `Missing runtime entry: ${expectedEntry}`,
    });
  }
  const targetOrtDir = path.join(
    resolved,
    'node_modules',
    'onnxruntime-node',
    'bin',
    'napi-v6',
    platform,
    arch,
  );
  const napiRoot = path.join(resolved, 'node_modules', 'onnxruntime-node', 'bin', 'napi-v6');
  if (existsSync(napiRoot)) {
    try {
      const ortStat = await lstat(targetOrtDir);
      if (ortStat.isSymbolicLink()) {
        return Object.freeze({ source, directory: resolved, status: 'symlink-rejected' });
      }
      if (!ortStat.isDirectory()) {
        return Object.freeze({
          source,
          directory: resolved,
          status: 'target-mismatch',
          detail: `Missing ONNX Runtime native directory for ${platform}/${arch}`,
        });
      }
    } catch {
      return Object.freeze({
        source,
        directory: resolved,
        status: 'target-mismatch',
        detail: `Missing ONNX Runtime native directory for ${platform}/${arch}`,
      });
    }
  }
  if (mode === 'embedding' && isForeignSharpOnlyLayoutSync(resolved, platform, arch)) {
    return Object.freeze({
      source,
      directory: resolved,
      status: 'target-mismatch',
      detail: `Sharp native package does not match ${platform}/${arch}`,
    });
  }
  return Object.freeze({ source, directory: resolved, status: 'selected' });
}

/**
 * Resolves the active local-embedding runtime root with strict `bundled` -> `userData`
 * priority, zero-symlink enforcement, and platform/arch mismatch fallback.
 *
 * Returns `null` when neither candidate provides a usable runtime root for `(platform, arch)`.
 * Downstream admission (`admitEmbeddingRuntime` / `admitOrtComponent`) still performs full
 * per-file SHA-256 verification and directory inventory bookends on the returned directory.
 */
export async function resolveEmbeddingRuntimeRoot(
  options: ResolveEmbeddingRuntimeRootOptions,
): Promise<ResolvedEmbeddingRuntimeRoot | null> {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const mode = options.mode ?? 'embedding';
  const targetKey = formatRuntimeTargetKey(platform, arch);
  const catalog =
    options.catalog ??
    (mode === 'embedding' ? getEmbeddingRuntimeCatalog(platform, arch) : undefined);
  const linkFreeCheck = options.isLinkFreeDirectory ?? isLinkFreeRuntimeDirectory;

  const candidates: Array<{ source: EmbeddingRuntimeRootSource; dir: string }> = [];
  if (options.bundledRoot !== undefined && options.bundledRoot.length > 0) {
    candidates.push({ source: 'bundled', dir: options.bundledRoot });
  }
  if (options.userDataRoot !== undefined && options.userDataRoot.length > 0) {
    const managedDir = path.isAbsolute(options.userDataRoot)
      ? getManagedUserDataEmbeddingRuntimeRoot(options.userDataRoot, platform, arch)
      : options.userDataRoot;
    candidates.push({ source: 'userData', dir: managedDir });
  }

  const diagnostics: EmbeddingRuntimeRootCandidateDiagnostic[] = [];
  for (const candidate of candidates) {
    const diagnostic = await inspectCandidate(
      candidate.source,
      candidate.dir,
      platform,
      arch,
      mode,
      catalog,
      linkFreeCheck,
    );
    diagnostics.push(diagnostic);
    if (diagnostic.status === 'selected') {
      return Object.freeze({
        source: candidate.source,
        directory: diagnostic.directory,
        platform,
        arch,
        targetKey,
        diagnostics: Object.freeze(diagnostics),
      });
    }
  }
  return null;
}

/**
 * Synchronously resolves link-free, platform-matching `sharp` runtime directories in exact
 * dual-root priority order (`bundled` -> `userData/local-embedding/runtime/<platform>-<arch>`)
 * for `visualPixelCodec.ts:tryLoadOptionalSharp`.
 */
export function resolveSharpRuntimeCandidatesSync(options: {
  readonly resourcesPath?: string;
  readonly userDataRoot?: string;
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
}): SharpRuntimeCandidate[] {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const roots: Array<{ source: EmbeddingRuntimeRootSource; runtimeDir: string }> = [];

  if (options.resourcesPath && path.isAbsolute(options.resourcesPath)) {
    roots.push({
      source: 'bundled',
      runtimeDir: getBundledEmbeddingRuntimeRoot(options.resourcesPath),
    });
  }
  if (options.userDataRoot && path.isAbsolute(options.userDataRoot)) {
    roots.push({
      source: 'userData',
      runtimeDir: getManagedUserDataEmbeddingRuntimeRoot(options.userDataRoot, platform, arch),
    });
  }

  const resolved: SharpRuntimeCandidate[] = [];
  for (const item of roots) {
    if (!existsSync(item.runtimeDir)) continue;
    if (!isLinkFreeRuntimeDirectorySync(item.runtimeDir, platform)) continue;
    if (isForeignSharpOnlyLayoutSync(item.runtimeDir, platform, arch)) continue;
    const sharpDir = path.join(item.runtimeDir, 'node_modules', 'sharp');
    if (!existsSync(sharpDir)) continue;
    if (!isLinkFreeSubpathUnderRootSync(sharpDir, item.runtimeDir, platform)) continue;

    const runtimePkg = path.join(item.runtimeDir, 'package.json');
    const sharpPkg = path.join(sharpDir, 'package.json');
    let anchorPackageJson: string | null = null;
    if (
      existsSync(runtimePkg) &&
      isLinkFreeSubpathUnderRootSync(runtimePkg, item.runtimeDir, platform)
    ) {
      anchorPackageJson = runtimePkg;
    } else if (
      existsSync(sharpPkg) &&
      isLinkFreeSubpathUnderRootSync(sharpPkg, item.runtimeDir, platform)
    ) {
      anchorPackageJson = sharpPkg;
    }
    if (!anchorPackageJson) continue;

    resolved.push(
      Object.freeze({
        source: item.source,
        runtimeDir: item.runtimeDir,
        sharpDir,
        anchorPackageJson,
      }),
    );
  }
  return resolved;
}
