import { existsSync, lstatSync, readdirSync, realpathSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { registerManagedDbCloser } from './index';

/** Strict filename pattern for physical SQLite vector shards (`v_<24hex>.sqlite`). */
export const VECTOR_SHARD_FILENAME_RE = /^v_[a-f0-9]{24}\.sqlite$/;
const VECTOR_SHARD_SIDECAR_RE = /^(v_[a-f0-9]{24}\.sqlite)-(?:wal|shm)$/;
const TRANSIENT_LOCK_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);
const MAX_PENDING_SHARD_DELETES = 2048;

export interface RemoveVectorShardResult {
  readonly deleted: boolean;
  readonly deferred: boolean;
  readonly skippedOpen: boolean;
  readonly error?: string;
}

export interface SweepOrphanShardsResult {
  readonly deleted: number;
  readonly deferred: number;
  readonly skippedOpen: number;
  readonly kept: number;
}

export interface VectorShardGcFsOptions {
  readonly unlinkFile?: (filePath: string) => void;
}

const openShardHandles = new Map<string, Set<() => void>>();
const pendingShardDeletes = new Map<
  string,
  { readonly directory: string; readonly shardPath: string }
>();
let managedCloserRegistered = false;

function foldPath(filePath: string): string {
  const resolved = path.resolve(filePath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function tryCanonicalDir(directory: string): string {
  const resolved = path.resolve(directory);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function canonicalShardKey(filePath: string): string {
  const resolved = path.resolve(filePath);
  return foldPath(path.join(tryCanonicalDir(path.dirname(resolved)), path.basename(resolved)));
}

function isTransientLockError(error: unknown): boolean {
  const code =
    error && typeof error === 'object' && 'code' in error
      ? String((error as { code?: unknown }).code)
      : '';
  return TRANSIENT_LOCK_CODES.has(code);
}

function isEnoentError(error: unknown): boolean {
  const code =
    error && typeof error === 'object' && 'code' in error
      ? String((error as { code?: unknown }).code)
      : '';
  return code === 'ENOENT';
}

function enqueuePendingDelete(directory: string, shardPath: string): void {
  const key = canonicalShardKey(shardPath);
  if (pendingShardDeletes.has(key)) return;
  if (pendingShardDeletes.size >= MAX_PENDING_SHARD_DELETES) {
    const oldest = pendingShardDeletes.keys().next().value;
    if (oldest !== undefined) pendingShardDeletes.delete(oldest);
  }
  pendingShardDeletes.set(key, { directory: tryCanonicalDir(directory), shardPath });
}

/**
 * Validates that `shardFilenameOrPath` is a direct child of `directory` whose basename
 * strictly matches `v_<24hex>.sqlite`, preventing path traversal or non-shard deletion.
 */
export function resolveSafeVectorShardPath(
  directory: string,
  shardFilenameOrPath: string,
): string | null {
  if (!directory || !path.isAbsolute(directory) || /^[\\/]{2}/.test(directory)) {
    return null;
  }
  const resolvedDir = path.resolve(directory);
  const canonicalDir = tryCanonicalDir(resolvedDir);
  const candidate = path.isAbsolute(shardFilenameOrPath)
    ? path.resolve(shardFilenameOrPath)
    : path.resolve(resolvedDir, shardFilenameOrPath);
  const baseName = path.basename(candidate);
  if (!VECTOR_SHARD_FILENAME_RE.test(baseName)) {
    return null;
  }
  const parentFolded = foldPath(path.dirname(candidate));
  if (parentFolded !== foldPath(resolvedDir) && parentFolded !== foldPath(canonicalDir)) {
    return null;
  }
  return path.join(canonicalDir, baseName);
}

function ensureManagedCloserRegistered(): void {
  if (managedCloserRegistered) return;
  managedCloserRegistered = true;
  registerManagedDbCloser(() => {
    closeAllOpenVectorShards();
    flushPendingVectorShardDeletes();
  });
}

/** Registers an open SQLite vector shard handle so GC never deletes an in-use file. */
export function registerOpenVectorShardHandle(dbPath: string, closeFn: () => void): () => void {
  ensureManagedCloserRegistered();
  const key = canonicalShardKey(dbPath);
  // Cancel any previously deferred delete for this binding now that it is actively reopened.
  pendingShardDeletes.delete(key);
  let handles = openShardHandles.get(key);
  if (!handles) {
    handles = new Set();
    openShardHandles.set(key, handles);
  }
  handles.add(closeFn);
  return () => unregisterOpenVectorShardHandle(dbPath, closeFn);
}

export function unregisterOpenVectorShardHandle(dbPath: string, closeFn: () => void): void {
  const key = canonicalShardKey(dbPath);
  const handles = openShardHandles.get(key);
  if (!handles) return;
  handles.delete(closeFn);
  if (handles.size === 0) {
    openShardHandles.delete(key);
  }
}

export function hasActiveVectorShardHandle(dbPath: string): boolean {
  const handles = openShardHandles.get(canonicalShardKey(dbPath));
  return handles !== undefined && handles.size > 0;
}

export function getOpenVectorShardCount(): number {
  let total = 0;
  for (const handles of openShardHandles.values()) {
    total += handles.size;
  }
  return total;
}

/** Safely closes all tracked handles pointing to a specific shard path. */
export function closeVectorShardHandlesForPath(dbPath: string): number {
  const key = canonicalShardKey(dbPath);
  const handles = openShardHandles.get(key);
  if (!handles || handles.size === 0) return 0;
  const snapshot = [...handles];
  let closed = 0;
  for (const closeFn of snapshot) {
    try {
      closeFn();
      closed += 1;
    } catch {
      // Best-effort close; keep closing remaining handles.
    }
  }
  return closed;
}

/** Closes every tracked open vector shard handle (invoked via `closeAllDbs()`). */
export function closeAllOpenVectorShards(): void {
  const closers: Array<() => void> = [];
  for (const handles of openShardHandles.values()) {
    for (const closeFn of handles) {
      closers.push(closeFn);
    }
  }
  for (const closeFn of closers) {
    try {
      closeFn();
    } catch {
      // Best-effort shutdown fan-out.
    }
  }
}

function unlinkRegularFileOnly(
  filePath: string,
  unlinkFile: (p: string) => void,
): { removed: boolean; deferred: boolean; error?: string } {
  try {
    const stat = lstatSync(filePath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      return { removed: false, deferred: false, error: 'not-regular-file' };
    }
  } catch (error) {
    if (isEnoentError(error)) {
      return { removed: false, deferred: false };
    }
    if (isTransientLockError(error)) {
      return { removed: false, deferred: true, error: String(error) };
    }
    return { removed: false, deferred: false, error: String(error) };
  }

  try {
    unlinkFile(filePath);
    return { removed: true, deferred: false };
  } catch (error) {
    if (isEnoentError(error)) {
      return { removed: false, deferred: false };
    }
    if (isTransientLockError(error)) {
      return { removed: false, deferred: true, error: String(error) };
    }
    return { removed: false, deferred: false, error: String(error) };
  }
}

/**
 * Safely deletes a single retired vector shard (`.sqlite`, `-wal`, `-shm`) inside `directory`.
 * Never uses recursive deletion; gracefully defers Windows `EBUSY`/`EPERM`/`EACCES` lock errors
 * into a bounded pending sweep queue so main execution is never blocked.
 */
export function removeVectorShardFiles(
  directory: string,
  shardFilenameOrPath: string,
  options: VectorShardGcFsOptions = {},
): RemoveVectorShardResult {
  const safePath = resolveSafeVectorShardPath(directory, shardFilenameOrPath);
  if (!safePath) {
    return { deleted: false, deferred: false, skippedOpen: false, error: 'unsafe-shard-path' };
  }
  if (hasActiveVectorShardHandle(safePath)) {
    enqueuePendingDelete(directory, safePath);
    return { deleted: false, deferred: true, skippedOpen: true };
  }

  const unlinkFile = options.unlinkFile ?? unlinkSync;
  let anyDeleted = false;
  let deferred = false;
  let lastError: string | undefined;

  for (const artifact of [safePath, `${safePath}-wal`, `${safePath}-shm`]) {
    const outcome = unlinkRegularFileOnly(artifact, unlinkFile);
    if (outcome.removed) anyDeleted = true;
    if (outcome.deferred) deferred = true;
    if (outcome.error && !lastError) lastError = outcome.error;
  }

  if (deferred) {
    enqueuePendingDelete(directory, safePath);
  } else {
    pendingShardDeletes.delete(canonicalShardKey(safePath));
  }

  return {
    deleted: anyDeleted,
    deferred,
    skippedOpen: false,
    ...(lastError ? { error: lastError } : {}),
  };
}

/** Retries any previously deferred shard deletions (e.g. after Windows releases file locks). */
export function flushPendingVectorShardDeletes(
  directory?: string,
  options: VectorShardGcFsOptions & { readonly retainedTableNames?: ReadonlySet<string> } = {},
): { readonly deleted: number; readonly remaining: number } {
  const targetDir = directory ? foldPath(tryCanonicalDir(directory)) : null;
  const retained = options.retainedTableNames;
  let deleted = 0;
  let remaining = 0;

  for (const [key, entry] of [...pendingShardDeletes.entries()]) {
    if (targetDir !== null && foldPath(tryCanonicalDir(entry.directory)) !== targetDir) {
      continue;
    }
    const baseName = path.basename(entry.shardPath);
    if (retained && VECTOR_SHARD_FILENAME_RE.test(baseName)) {
      const tableName = baseName.slice(0, -'.sqlite'.length);
      if (retained.has(tableName)) {
        pendingShardDeletes.delete(key);
        continue;
      }
    }
    const result = removeVectorShardFiles(entry.directory, entry.shardPath, options);
    if (result.deleted) deleted += 1;
    if (result.deferred) {
      remaining += 1;
    } else {
      pendingShardDeletes.delete(key);
    }
  }

  return { deleted, remaining };
}

export function getPendingVectorShardDeleteCount(directory?: string): number {
  if (!directory) return pendingShardDeletes.size;
  const targetDir = foldPath(tryCanonicalDir(directory));
  let count = 0;
  for (const entry of pendingShardDeletes.values()) {
    if (foldPath(tryCanonicalDir(entry.directory)) === targetDir) {
      count += 1;
    }
  }
  return count;
}

/**
 * Sweeps orphan `v_<24hex>.sqlite` shards (and stray `-wal`/`-shm` sidecars) inside `directory`
 * that are NOT in `retainedTableNames` and NOT currently held open by any live store handle.
 * Non-shard files, subdirectories (`rollback/`, legacy `.lance/`), and symlinks are untouched.
 */
export function sweepOrphanVectorShards(
  directory: string,
  retainedTableNames: ReadonlySet<string>,
  options: VectorShardGcFsOptions = {},
): SweepOrphanShardsResult {
  if (!directory || !path.isAbsolute(directory) || /^[\\/]{2}/.test(directory)) {
    return { deleted: 0, deferred: 0, skippedOpen: 0, kept: 0 };
  }
  const flushed = flushPendingVectorShardDeletes(directory, { ...options, retainedTableNames });
  const canonicalDir = tryCanonicalDir(directory);
  if (!existsSync(canonicalDir)) {
    return { deleted: flushed.deleted, deferred: 0, skippedOpen: 0, kept: 0 };
  }

  const unlinkFile = options.unlinkFile ?? unlinkSync;
  let deleted = flushed.deleted;
  let deferred = 0;
  let skippedOpen = 0;
  let kept = 0;

  let entries;
  try {
    entries = readdirSync(canonicalDir, { withFileTypes: true });
  } catch {
    return { deleted, deferred, skippedOpen, kept };
  }

  const presentBaseShards = new Set<string>();
  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isFile()) continue;
    if (!VECTOR_SHARD_FILENAME_RE.test(entry.name)) continue;
    presentBaseShards.add(entry.name);
    const tableName = entry.name.slice(0, -'.sqlite'.length);
    if (retainedTableNames.has(tableName)) {
      kept += 1;
      continue;
    }
    const fullPath = path.join(canonicalDir, entry.name);
    if (hasActiveVectorShardHandle(fullPath)) {
      skippedOpen += 1;
      continue;
    }
    const result = removeVectorShardFiles(canonicalDir, fullPath, options);
    if (result.deleted) deleted += 1;
    if (result.deferred) deferred += 1;
  }

  // Sweep stray -wal / -shm sidecars whose base shard no longer exists and is not retained.
  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isFile()) continue;
    const match = VECTOR_SHARD_SIDECAR_RE.exec(entry.name);
    if (!match) continue;
    const baseName = match[1]!;
    if (presentBaseShards.has(baseName)) continue;
    const tableName = baseName.slice(0, -'.sqlite'.length);
    if (retainedTableNames.has(tableName)) continue;
    const basePath = path.join(canonicalDir, baseName);
    if (hasActiveVectorShardHandle(basePath)) continue;
    const outcome = unlinkRegularFileOnly(path.join(canonicalDir, entry.name), unlinkFile);
    if (outcome.deferred) enqueuePendingDelete(canonicalDir, basePath);
  }

  return { deleted, deferred, skippedOpen, kept };
}

/** Creates a coalesced, `unref()`-safe debounced scheduler for background shard GC. */
export function scheduleCoalescedShardGc(
  currentTimer: ReturnType<typeof setTimeout> | undefined,
  debounceMs: number,
  onFire: () => void,
): ReturnType<typeof setTimeout> {
  if (currentTimer) clearTimeout(currentTimer);
  const timer = setTimeout(onFire, debounceMs);
  timer.unref?.();
  return timer;
}
