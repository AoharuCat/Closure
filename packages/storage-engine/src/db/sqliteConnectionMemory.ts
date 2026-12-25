import type Database from 'better-sqlite3';

/** Bounded SQLite native page-cache caps (KiB) applied via `PRAGMA cache_size = -KiB`. */
export const SQLITE_WRITABLE_CACHE_SIZE_KIB = 4096;
export const SQLITE_READONLY_CACHE_SIZE_KIB = 2048;
/** Cap retained WAL size after checkpoint (16 MiB) so idle DBs never hold bloated WAL files. */
export const SQLITE_WAL_JOURNAL_SIZE_LIMIT_BYTES = 16 * 1024 * 1024;

export interface BoundedSqliteMemoryOptions {
  readonly readonly?: boolean;
  readonly isMemoryOrBuffer?: boolean;
  readonly cacheSizeKiB?: number;
  readonly journalSizeLimitBytes?: number;
}

/**
 * Enforce bounded native memory pragmas on every managed SQLite connection:
 * - `cache_size = -4096` (4 MiB writable / 2 MiB readonly)
 * - `mmap_size = 0` (avoid OS mmap virtual/private mapping inflation)
 * - `temp_store = FILE` (keep large temp sorts/FTS passes out of main-process RAM)
 * - `journal_size_limit = 16 MiB` (cap WAL retention on writable file DBs)
 */
export function applyBoundedSqliteMemoryPragmas(
  conn: Database.Database,
  options: BoundedSqliteMemoryOptions = {},
): void {
  if (!conn.open) return;
  const readonly = options.readonly === true || conn.readonly;
  const cacheKiB = Math.max(
    256,
    Math.floor(
      options.cacheSizeKiB ??
        (readonly ? SQLITE_READONLY_CACHE_SIZE_KIB : SQLITE_WRITABLE_CACHE_SIZE_KIB),
    ),
  );
  const journalLimit = Math.max(
    1024 * 1024,
    Math.floor(options.journalSizeLimitBytes ?? SQLITE_WAL_JOURNAL_SIZE_LIMIT_BYTES),
  );
  const safePragma = (sql: string) => {
    try {
      conn.pragma(sql);
    } catch {
      // Best-effort pragma; read-only or restricted handles may ignore write pragmas.
    }
  };
  safePragma(`cache_size = -${cacheKiB}`);
  safePragma('mmap_size = 0');
  if (!options.isMemoryOrBuffer) {
    safePragma('temp_store = FILE');
  }
  if (!readonly && !options.isMemoryOrBuffer) {
    safePragma(`journal_size_limit = ${journalLimit}`);
  }
}

/**
 * Release unused native SQLite page-cache memory back to the OS allocator and optionally
 * perform a non-blocking PASSIVE WAL checkpoint + lightweight `PRAGMA optimize`.
 */
export function shrinkSqliteConnectionMemory(
  conn: Database.Database,
  options: { readonly checkpointPassive?: boolean; readonly runOptimize?: boolean } = {},
): boolean {
  if (!conn.open) return false;
  let ran = false;
  if (!conn.readonly) {
    if (options.checkpointPassive !== false) {
      try {
        conn.pragma('wal_checkpoint(PASSIVE)');
      } catch {
        // Non-blocking best-effort checkpoint.
      }
    }
    if (options.runOptimize !== false) {
      try {
        conn.pragma('analysis_limit = 400');
        conn.pragma('optimize');
      } catch {
        // Ignore on transient busy locks.
      }
    }
  }
  try {
    conn.pragma('shrink_memory');
    ran = true;
  } catch {
    // Ignore if handle closed concurrently.
  }
  return ran;
}

const sqliteMemoryShrinkers = new Set<() => number>();

export function registerSqliteMemoryShrinker(shrinker: () => number): () => void {
  sqliteMemoryShrinkers.add(shrinker);
  return () => {
    sqliteMemoryShrinkers.delete(shrinker);
  };
}

export function runRegisteredSqliteMemoryShrinkers(): number {
  let total = 0;
  for (const shrinker of sqliteMemoryShrinkers) {
    try {
      total += shrinker();
    } catch {
      // Best-effort trim across open SQLite registries.
    }
  }
  return total;
}
