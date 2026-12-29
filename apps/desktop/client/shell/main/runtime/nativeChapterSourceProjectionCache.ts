import { createHash } from 'node:crypto';
import { isUtf8 } from 'node:buffer';
import path from 'node:path';
import type { PiNativeConsumedFileState } from '@closure/shared-contracts';
import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';
import { getDb } from '@closure/storage-engine/db';
import { readNativeConsumedFileMetadataCached } from '@closure/storage-engine/fs/nativeConsumedFileCache';

export interface ProjectedSourceCacheValue<T extends { readonly fields: unknown }> {
  readonly projected: T;
  readonly fieldsCanonicalHash: string;
}

const projectedSourceByFrozenDoc = new WeakMap<
  Record<string, unknown>,
  ProjectedSourceCacheValue<{ readonly fields: unknown }>
>();

function deepFreezeValue<T>(value: T, seen = new WeakSet<object>()): T {
  if (value === null || typeof value !== 'object') return value;
  if (ArrayBuffer.isView(value)) return value;
  const obj = value as unknown as object;
  if (seen.has(obj) || Object.isFrozen(obj)) return value;
  seen.add(obj);
  if (Array.isArray(value)) {
    for (const item of value) deepFreezeValue(item, seen);
  } else if (!(value instanceof Set) && !(value instanceof Map)) {
    for (const key of Object.keys(obj)) {
      deepFreezeValue((obj as Record<string, unknown>)[key], seen);
    }
  }
  return Object.freeze(value);
}

/**
 * Memoizes `projectSource(doc)` and its canonical `fields` hash on the deep-frozen
 * `doc` object returned by `readNativeChapterProjectDocumentWithShaReadonly`.
 * Because `readNativeProjectDocumentCached` produces a fresh object reference whenever
 * any stat/ino/size/mtime/shard changes, this WeakMap automatically invalidates with
 * zero stale reads and zero retained memory after eviction.
 */
export function getCachedProjectedSource<T extends { readonly fields: unknown }>(
  doc: Record<string, unknown>,
  compute: (d: Record<string, unknown>) => T,
): ProjectedSourceCacheValue<T> {
  if (Object.isFrozen(doc)) {
    const existing = projectedSourceByFrozenDoc.get(doc);
    if (existing !== undefined) return existing as ProjectedSourceCacheValue<T>;
  }
  const projected = deepFreezeValue(compute(doc));
  const fieldsCanonicalHash = canonicalJsonHash(JSON.parse(JSON.stringify(projected.fields)));
  const entry: ProjectedSourceCacheValue<T> = Object.freeze({ projected, fieldsCanonicalHash });
  if (Object.isFrozen(doc)) {
    projectedSourceByFrozenDoc.set(doc, entry);
  }
  return entry;
}

const SOURCE_PROJECTION_PARSE_CACHE_MAX = 32;
const parsedSourceProjectionCache = new Map<
  string,
  { readonly data: unknown; readonly hash: string }
>();

export function parseAndVerifyCachedSourceProjection<T>(
  encoded: string,
  expectedHash: unknown,
  parse: (
    encoded: string,
  ) => { readonly success: true; readonly data: T } | { readonly success: false },
): T | null {
  if (typeof expectedHash !== 'string') return null;
  const key = `${encoded.length}:${createHash('sha256').update(encoded, 'utf8').digest('hex')}`;
  const cached = parsedSourceProjectionCache.get(key);
  if (cached !== undefined) {
    parsedSourceProjectionCache.delete(key);
    parsedSourceProjectionCache.set(key, cached);
    return cached.hash === expectedHash ? (cached.data as T) : null;
  }
  const parsed = parse(encoded);
  if (!parsed.success) return null;
  const frozenData = deepFreezeValue(parsed.data);
  const hash = canonicalJsonHash(frozenData as never);
  if (parsedSourceProjectionCache.size >= SOURCE_PROJECTION_PARSE_CACHE_MAX) {
    const oldest = parsedSourceProjectionCache.keys().next().value;
    if (oldest !== undefined) parsedSourceProjectionCache.delete(oldest);
  }
  parsedSourceProjectionCache.set(key, { data: frozenData, hash });
  return hash === expectedHash ? frozenData : null;
}

export function readStyleSourceCached(
  projectPath: string,
  readSourceFile: (projectPath: string, relativePath: string) => Buffer,
  bytesHash: (bytes: Buffer) => string,
): { readonly state: 'absent' } | { readonly state: 'present'; readonly sha256: string } {
  const stylePath = path.resolve(projectPath, 'settings/style.md');
  try {
    const cached = readNativeConsumedFileMetadataCached(stylePath, projectPath);
    if (cached.absent || cached.source.sha256 === null) return { state: 'absent' };
    return { state: 'present', sha256: cached.source.sha256 };
  } catch (error) {
    if (error instanceof Error && error.message === 'native-consumed-file-kind-unsupported') {
      try {
        const styleBytes = readSourceFile(projectPath, 'settings/style.md');
        if (!isUtf8(styleBytes)) throw new Error('style document is not UTF-8');
        return { state: 'present', sha256: bytesHash(styleBytes) };
      } catch (readErr) {
        if ((readErr as NodeJS.ErrnoException).code === 'ENOENT') return { state: 'absent' };
        throw readErr;
      }
    }
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { state: 'absent' };
    throw error;
  }
}

function readPriorChapterSourceCached(
  projectPath: string,
  relativePath: string,
  hasFileSource: boolean,
  readSourceFile: (projectPath: string, relativePath: string) => Buffer,
  bytesHash: (bytes: Buffer) => string,
): {
  readonly byteLength: number;
  readonly sha256: string;
  readonly fileSource?: PiNativeConsumedFileState;
} | null {
  const absolute = path.resolve(projectPath, relativePath);
  if (hasFileSource) {
    const cached = readNativeConsumedFileMetadataCached(absolute, projectPath);
    if (cached.absent || cached.source.sha256 === null) return null;
    return {
      byteLength: cached.byteLength,
      sha256: cached.source.sha256,
      fileSource: cached.source,
    };
  }
  try {
    const cached = readNativeConsumedFileMetadataCached(absolute, projectPath);
    if (cached.absent || cached.source.sha256 === null) return null;
    return { byteLength: cached.byteLength, sha256: cached.source.sha256 };
  } catch (error) {
    if (
      error instanceof Error &&
      (error.message === 'native-consumed-file-kind-unsupported' ||
        error.message === 'native-consumed-file-not-utf8')
    ) {
      const bytes = readSourceFile(projectPath, relativePath);
      return { byteLength: bytes.length, sha256: bytesHash(bytes) };
    }
    throw error;
  }
}

export function assertPriorChaptersCurrent(
  projectPath: string,
  expectedFiles: ReadonlyMap<
    string,
    {
      readonly chapterId: string;
      readonly sha256: string;
      readonly fileSource?: PiNativeConsumedFileState;
    }
  >,
  readSourceFile: (projectPath: string, relativePath: string) => Buffer,
  bytesHash: (bytes: Buffer) => string,
  hashSourceFact: (value: unknown) => string,
  fail: (code: string) => never,
): void {
  let totalChapterBytes = 0;
  for (const [relativePath, chapter] of expectedFiles) {
    let observed: ReturnType<typeof readPriorChapterSourceCached>;
    try {
      observed = readPriorChapterSourceCached(
        projectPath,
        relativePath,
        chapter.fileSource !== undefined,
        readSourceFile,
        bytesHash,
      );
    } catch {
      fail('native-chapter-source-prior-chapter-unreadable');
    }
    if (observed === null) fail('native-chapter-source-prior-chapter-unreadable');
    totalChapterBytes += observed.byteLength;
    if (totalChapterBytes > 64 * 1024 * 1024)
      fail('native-chapter-source-prior-chapter-window-exhausted');
    if (observed.sha256 !== chapter.sha256) fail('native-chapter-source-prior-chapter-drift');
    if (
      chapter.fileSource &&
      (observed.fileSource === undefined ||
        hashSourceFact(observed.fileSource) !== hashSourceFact(chapter.fileSource))
    )
      fail('native-chapter-source-prior-file-identity-drift');
  }
}

const worldSourceCacheByDb = new WeakMap<
  object,
  Map<string, { readonly stamp: string; readonly value: { readonly valueSha256: string } }>
>();

/**
 * Fail-Closed SQLite mutation-stamp cache for `readNativeChapterWorldSource(projectId)`.
 * Uses `total_changes()` + `pragma_data_version` + `pragma_schema_version` on the live `getDb()`
 * connection so ANY same-connection, cross-connection, or reopened-DB write invalidates immediately.
 */
export function readCachedWorldSourceHash(
  projectId: string,
  compute: (id: string) => { valueSha256: string },
): { valueSha256: string } {
  let db: ReturnType<typeof getDb> | undefined;
  let stamp: string | null = null;
  try {
    db = getDb();
    // SQLite ROLLBACK does not decrement total_changes(); never read or populate
    // the cross-call stamp cache while a transaction is active on this connection.
    if (!db.inTransaction) {
      const row = db
        .prepare(
          'SELECT total_changes() AS tc, (SELECT data_version FROM pragma_data_version) AS dv, (SELECT schema_version FROM pragma_schema_version) AS sv',
        )
        .get() as { tc?: unknown; dv?: unknown; sv?: unknown } | undefined;
      if (
        row &&
        typeof row.tc === 'number' &&
        typeof row.dv === 'number' &&
        typeof row.sv === 'number'
      ) {
        stamp = `${row.tc}:${row.dv}:${row.sv}`;
      }
    }
  } catch {
    stamp = null;
  }
  if (db && stamp !== null && !db.inTransaction) {
    let byProject = worldSourceCacheByDb.get(db);
    const cached = byProject?.get(projectId);
    if (cached && cached.stamp === stamp) {
      return { valueSha256: cached.value.valueSha256 };
    }
    const fresh = compute(projectId);
    if (!db.inTransaction) {
      if (!byProject) {
        byProject = new Map();
        worldSourceCacheByDb.set(db, byProject);
      }
      if (byProject.size >= 32) {
        const oldest = byProject.keys().next().value;
        if (oldest !== undefined) byProject.delete(oldest);
      }
      byProject.set(projectId, {
        stamp,
        value: Object.freeze({ valueSha256: fresh.valueSha256 }),
      });
    }
    return fresh;
  }
  return compute(projectId);
}
