import { createHash } from 'node:crypto';
import { lstat, readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { normalizeUnicodePath, type VisualAssetRecord } from '@closure/shared-contracts';
import { assertWithinProject } from '@closure/shell-core/core/pathGuard';
import { registerProjectDbCloseHook } from '@closure/storage-engine/db/projectDatabase';
import { loadProjectVisualPathAuthorityMap } from '@closure/media-research/imageStudio/visualDiskScanAuthority';
import { registerProjectLifecycleTeardownHook } from './projectLifecycle';

const DISK_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp']);
const MAX_DISK_SCAN_FILES = 2000;
const MAX_DISK_IMAGE_BYTES = 32 * 1024 * 1024;
const MAX_HASH_CACHE_ENTRIES = 2048;
const SCAN_HASH_CONCURRENCY = 8;

interface CachedFileHash {
  readonly mtimeMs: number;
  readonly size: number;
  readonly sha256: string;
}

const sha256LruCache = new Map<string, CachedFileHash>();

function normalizePosixRelPath(raw: string): string {
  const trimmed = normalizeUnicodePath(raw.trim());
  const unix = trimmed.replace(/\\/g, '/');
  if (
    !trimmed ||
    unix.includes('\0') ||
    path.isAbsolute(trimmed) ||
    /^[a-zA-Z]:/.test(trimmed) ||
    unix.startsWith('/')
  ) {
    return '';
  }
  const rawSegs = unix.split('/');
  if (rawSegs.some((s) => s === '..')) return '';
  return rawSegs
    .filter((s) => s.length > 0 && s !== '.')
    .join('/')
    .toLowerCase();
}

function inferMimeFromExt(ext: string): VisualAssetRecord['mimeType'] {
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.webp') return 'image/webp';
  return 'image/png';
}

function foldPathPrefix(dir: string): string {
  const resolved = path.resolve(dir);
  const folded = process.platform !== 'linux' ? resolved.toLowerCase() : resolved;
  return folded.endsWith(path.sep) ? folded : `${folded}${path.sep}`;
}

function getCachedSha256(absPath: string, mtimeMs: number, size: number): string | undefined {
  const hit = sha256LruCache.get(absPath);
  if (!hit || hit.mtimeMs !== mtimeMs || hit.size !== size) return undefined;
  // Refresh LRU recency.
  sha256LruCache.delete(absPath);
  sha256LruCache.set(absPath, hit);
  return hit.sha256;
}

function setCachedSha256(absPath: string, mtimeMs: number, size: number, sha256: string): void {
  if (sha256LruCache.has(absPath)) {
    sha256LruCache.delete(absPath);
  } else if (sha256LruCache.size >= MAX_HASH_CACHE_ENTRIES) {
    const oldest = sha256LruCache.keys().next().value;
    if (oldest !== undefined) sha256LruCache.delete(oldest);
  }
  sha256LruCache.set(absPath, { mtimeMs, size, sha256 });
}

export function clearVisualDiskHashCacheForProject(projectPath?: string): void {
  if (!projectPath) {
    sha256LruCache.clear();
    return;
  }
  const prefix = foldPathPrefix(projectPath);
  for (const key of [...sha256LruCache.keys()]) {
    const folded = process.platform !== 'linux' ? key.toLowerCase() : key;
    if (folded.startsWith(prefix)) sha256LruCache.delete(key);
  }
}

export function getVisualDiskHashCacheSizeForTests(): number {
  return sha256LruCache.size;
}

/**
 * Tracks once-per-`(projectId, projectPath, session)` legacy visual asset migrations
 * so repeated `AssetsPanel` visits skip redundant SQLite + disk migration sweeps.
 */
export function createOncePerSessionVisualMigrationGate<T>() {
  const migrated = new Map<string, { projectId: string; projectPrefix: string; result: T }>();
  const keyOf = (projectId: string, projectPath: string): string => {
    const resolved = path.resolve(projectPath);
    const normPath = process.platform !== 'linux' ? resolved.toLowerCase() : resolved;
    return `${projectId}\0${normPath}`;
  };
  return {
    runOnce(projectId: string, projectPath: string, run: () => T): T | undefined {
      const key = keyOf(projectId, projectPath);
      if (migrated.has(key)) return undefined;
      const result = run();
      migrated.set(key, {
        projectId,
        projectPrefix: foldPathPrefix(projectPath),
        result,
      });
      return result;
    },
    hasMigrated(projectId: string, projectPath: string): boolean {
      return migrated.has(keyOf(projectId, projectPath));
    },
    clearForProject(projectId?: string, projectPath?: string): void {
      if (!projectId && !projectPath) {
        migrated.clear();
        return;
      }
      const prefix = projectPath ? foldPathPrefix(projectPath) : undefined;
      for (const [key, entry] of [...migrated.entries()]) {
        if (
          (projectId && entry.projectId === projectId) ||
          (prefix && entry.projectPrefix === prefix)
        ) {
          migrated.delete(key);
        }
      }
    },
    clearAll(): void {
      migrated.clear();
    },
  };
}

/**
 * Registers project delete/rename teardown and project DB close/restore hooks to
 * invalidate both the once-per-session legacy migration gate and the disk SHA-256 LRU.
 */
export function attachVisualSessionCacheHooks<T>(
  gate: ReturnType<typeof createOncePerSessionVisualMigrationGate<T>>,
  lookupProjectIdByDir: (projectPath: string) => string | undefined,
): () => void {
  const offTeardown = registerProjectLifecycleTeardownHook((projectPath) => {
    const projectId = lookupProjectIdByDir(projectPath);
    gate.clearForProject(projectId, projectPath);
    clearVisualDiskHashCacheForProject(projectPath);
  });
  const offDbClose = registerProjectDbCloseHook((projectDir) => {
    const projectId = lookupProjectIdByDir(projectDir);
    gate.clearForProject(projectId, projectDir);
    clearVisualDiskHashCacheForProject(projectDir);
  });
  return () => {
    offTeardown();
    offDbClose();
    gate.clearAll();
  };
}

export async function mergeUnregisteredDiskVisualsAsync(input: {
  includeUnregisteredDisk: boolean;
  scanDir: string | undefined;
  projectId: string;
  allowAdult: boolean;
  dbAssets: VisualAssetRecord[];
}): Promise<VisualAssetRecord[]> {
  if (!input.includeUnregisteredDisk || !input.scanDir) return input.dbAssets;
  const diskOnly = await scanAuthoritativeUnregisteredDiskVisualsAsync({
    projectId: input.projectId,
    projectPath: input.scanDir,
    allowAdult: input.allowAdult,
  });
  return diskOnly.length > 0 ? [...input.dbAssets, ...diskOnly] : input.dbAssets;
}

interface DiskImageCandidate {
  readonly abs: string;
  readonly relPosix: string;
  readonly ext: string;
}

/**
 * Non-blocking async replacement for `scanAuthoritativeUnregisteredDiskVisuals`.
 * Uses `fs.promises` (`stat`/`readdir`/`lstat`/`readFile`) + a bounded `(filePath, mtimeMs, size)`
 * SHA-256 LRU cache while preserving 100% of P0-5 SQLite authority filtering (never resurrects
 * soft-deleted rows and never downgrades `adult_only` rows).
 */
export async function scanAuthoritativeUnregisteredDiskVisualsAsync(input: {
  projectId: string;
  projectPath: string;
  allowAdult: boolean;
}): Promise<VisualAssetRecord[]> {
  const { byRelPath } = loadProjectVisualPathAuthorityMap(input.projectId);
  const imagesRoot = path.resolve(input.projectPath, 'assets', 'images');
  try {
    assertWithinProject(input.projectPath, imagesRoot);
  } catch {
    return [];
  }
  try {
    const rootStat = await stat(imagesRoot);
    if (!rootStat.isDirectory()) return [];
  } catch {
    return [];
  }

  const candidates: DiskImageCandidate[] = [];
  const stack: string[] = [imagesRoot];
  let visited = 0;

  while (stack.length > 0 && visited < MAX_DISK_SCAN_FILES) {
    const dir = stack.pop()!;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (visited >= MAX_DISK_SCAN_FILES) break;
      if (entry.name.startsWith('.')) continue;
      if (entry.isSymbolicLink()) continue;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(abs);
        continue;
      }
      if (!entry.isFile()) continue;
      const ext = path.extname(entry.name).toLowerCase();
      if (!DISK_IMAGE_EXTS.has(ext)) continue;
      visited += 1;

      const relPosix = path.relative(input.projectPath, abs).replace(/\\/g, '/');
      const normKey = normalizePosixRelPath(relPosix);
      if (!normKey || byRelPath.has(normKey)) continue;
      candidates.push({ abs, relPosix, ext });
    }
  }

  if (candidates.length === 0) return [];

  const results: VisualAssetRecord[] = [];
  let cursor = 0;
  const worker = async (): Promise<void> => {
    while (cursor < candidates.length) {
      const idx = cursor++;
      const candidate = candidates[idx]!;
      try {
        const st = await lstat(candidate.abs);
        if (st.isSymbolicLink() || !st.isFile() || st.size <= 0 || st.size > MAX_DISK_IMAGE_BYTES) {
          continue;
        }
        let sha256 = getCachedSha256(candidate.abs, st.mtimeMs, st.size);
        if (!sha256) {
          const bytes = await readFile(candidate.abs);
          sha256 = createHash('sha256').update(bytes).digest('hex');
          setCachedSha256(candidate.abs, st.mtimeMs, st.size, sha256);
        }
        const iso = st.mtime.toISOString();
        results.push({
          assetId: `disk-${sha256.slice(0, 16)}`,
          projectId: input.projectId,
          sha256,
          relativePath: candidate.relPosix,
          mimeType: inferMimeFromExt(candidate.ext),
          byteLength: st.size,
          width: 1,
          height: 1,
          originKind: 'imported',
          parentAssetId: null,
          derivationKind: 'root',
          recipeId: null,
          stylePackId: null,
          sourceHash: null,
          promptFingerprint: null,
          rail: 'general',
          blurOverride: 'auto',
          metadataSource: 'none',
          seed: null,
          deletedAt: null,
          createdAt: iso,
          updatedAt: iso,
        });
      } catch {
        // Ignore unreadable transient disk file
      }
    }
  };

  const workers = Array.from({ length: Math.min(SCAN_HASH_CONCURRENCY, candidates.length) }, () =>
    worker(),
  );
  await Promise.all(workers);
  return results;
}
