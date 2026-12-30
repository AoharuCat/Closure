import { lstatSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { isPackagedRuntime } from '@closure/shell-core/bootstrap/runtimePackaging';
import { resolveHostPathsPort } from '@closure/shell-core/core/hostPathsPort';

export function realpathNativeSync(target: string): string {
  return typeof realpathSync.native === 'function'
    ? realpathSync.native(target)
    : realpathSync(target);
}

/**
 * Returns true if any ancestor directory strictly above `resolvedPath` is a symlink/junction.
 * Never checks `resolvedPath` itself, and avoids gratuitously rewriting non-symlink Windows 8.3 short paths.
 */
function hasAncestorSymlink(resolvedPath: string): boolean {
  let cursor = path.dirname(resolvedPath);
  const root = path.parse(resolvedPath).root;
  while (cursor.length > root.length) {
    if (lstatSync(cursor).isSymbolicLink()) return true;
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return false;
}

/**
 * In unpackaged dev/test launches only, normalizes an ordinary base directory whose ancestor
 * traverses a dev workspace symlink/junction (e.g. `.trellis` -> twin private repo).
 * Never resolves packaged builds, never resolves when the base directory itself is a symlink,
 * and never rewrites non-symlink Windows 8.3 short paths.
 */
export function canonicalizeDevAncestorBaseDir(rawBaseDir: string): string {
  if (!rawBaseDir || !path.isAbsolute(rawBaseDir)) return rawBaseDir;
  const hostPaths = resolveHostPathsPort();
  if (isPackagedRuntime({ isPackaged: hostPaths.isPackaged() })) return rawBaseDir;
  const resolved = path.resolve(rawBaseDir);
  try {
    const st = lstatSync(resolved);
    if (!st.isDirectory() || st.isSymbolicLink()) return resolved;
    return hasAncestorSymlink(resolved) ? realpathNativeSync(resolved) : resolved;
  } catch {
    return resolved;
  }
}

/**
 * Resolves the bundled runtime resources root for local model/OCR runtimes
 * (`local-llama`, `local-embedding`, `reranker`, `mineru`).
 *
 * - Packaged builds ALWAYS return the host resourcesPath unconditionally.
 * - Unpackaged dev launches (`!isPackagedRuntime(...)`) honor an explicit absolute
 *   `CLOSURE_DEV_RESOURCES_ROOT` directory when it exists on disk (used by
 *   dev launch scripts to reuse pre-staged dev runtime `app/resources` without
 *   staging ~1GB runtimes into the git working tree), canonicalizing dev-only
 *   ancestor symlinks/junctions via `realpathSync.native` while rejecting
 *   self-symlink roots and keeping downstream zero-symlink + SHA-256 checks inside
 *   the runtime subtree; otherwise fall back to `path.join(hostPaths.getAppPath(), 'resources')`.
 */
export function resolveRuntimeResourcesRoot(appRoot?: string): string {
  const hostPaths = resolveHostPathsPort();
  if (isPackagedRuntime({ isPackaged: hostPaths.isPackaged() })) {
    return hostPaths.getResourcesPath();
  }
  const override = process.env.CLOSURE_DEV_RESOURCES_ROOT?.trim();
  if (override && path.isAbsolute(override)) {
    const resolved = path.resolve(override);
    try {
      if (statSync(resolved).isDirectory()) {
        return canonicalizeDevAncestorBaseDir(resolved);
      }
    } catch {
      // Ignore missing/unreadable dev override and fall back to workspace resources.
    }
  }
  const baseAppRoot = appRoot !== undefined ? appRoot : hostPaths.getAppPath();
  if (!baseAppRoot) return '';
  const fallback = path.join(baseAppRoot, 'resources');
  try {
    if (statSync(fallback).isDirectory()) {
      return canonicalizeDevAncestorBaseDir(fallback);
    }
  } catch {
    // Fallback path may not exist yet (e.g. unit test mocks); return logical path as-is.
  }
  return fallback;
}
