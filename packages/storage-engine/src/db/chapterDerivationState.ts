import { existsSync } from 'node:fs';
import type Database from 'better-sqlite3';
import {
  isProjectSqliteDatabaseOpen,
  migrateLegacyProjectIdInProjectDb,
  openProjectSqliteDatabase,
  resolveAuthoritativeProjectId,
  resolveProjectSqlitePath,
} from './projectDatabase';
import { isShowcaseSandboxTarget } from '@closure/shell-core/core/showcaseExecutionPolicy';

export interface ChapterDerivationStateEntry {
  readonly chapterId: string;
  readonly projectId: string;
  readonly stale: boolean;
  readonly reason: string;
  readonly updatedAtMs: number;
}

function isMissingTableError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /no such table/i.test(msg);
}

function readRowsFromDb(db: Database.Database): Map<string, ChapterDerivationStateEntry> {
  const map = new Map<string, ChapterDerivationStateEntry>();
  try {
    const rows = db
      .prepare(
        'SELECT chapter_id, project_id, stale, reason, updated_at_ms FROM chapter_derivation_state',
      )
      .all() as Array<{
      chapter_id: string;
      project_id: string;
      stale: number;
      reason: string;
      updated_at_ms: number;
    }>;
    for (const row of rows) {
      if (!row?.chapter_id) continue;
      map.set(row.chapter_id, {
        chapterId: row.chapter_id,
        projectId: row.project_id ?? '',
        stale: Number(row.stale) === 1,
        reason: typeof row.reason === 'string' ? row.reason : '',
        updatedAtMs: typeof row.updated_at_ms === 'number' ? row.updated_at_ms : 0,
      });
    }
  } catch (err) {
    if (!isMissingTableError(err)) throw err;
  }
  return map;
}

/**
 * Pure-read loader for `project.sqlite:chapter_derivation_state`.
 * Never lazily creates `project.sqlite` when absent on disk, and safely returns an empty map
 * on legacy databases that do not yet have the table.
 */
export function readChapterDerivationStateMapReadOnly(
  projectDir: string,
): Map<string, ChapterDerivationStateEntry> {
  if (!projectDir || !projectDir.trim()) return new Map();
  if (isProjectSqliteDatabaseOpen(projectDir)) {
    return readRowsFromDb(openProjectSqliteDatabase(projectDir));
  }
  const dbPath = resolveProjectSqlitePath(projectDir);
  if (!existsSync(dbPath)) return new Map();
  const roDb = openProjectSqliteDatabase(projectDir, { readonly: true });
  try {
    return readRowsFromDb(roDb);
  } finally {
    try {
      roDb.close();
    } catch {
      // Ignore secondary close error on readonly handle.
    }
  }
}

/**
 * Resolves effective derivation-stale status for a chapter by merging
 * `project.sqlite:chapter_derivation_state` (authoritative, including explicit clears)
 * with backward-compatible fallback to legacy `project.yaml:novel.chapters[].derivationStale`.
 */
export function isChapterDerivationStale(
  projectDir: string,
  chapterId: string,
  legacyYamlFlag?: boolean,
): boolean {
  const entry = readChapterDerivationStateMapReadOnly(projectDir).get(chapterId);
  if (entry !== undefined) return entry.stale;
  return legacyYamlFlag === true;
}

/**
 * Persists a single chapter's `derivationStale = true` marker into `project.sqlite`
 * without touching or dirtying Git-tracked `project.yaml`.
 */
export function markChapterDerivationStale(
  projectDir: string,
  chapterId: string,
  options?: { readonly reason?: string; readonly nowMs?: number },
): boolean {
  const cleanId = chapterId?.trim();
  if (!projectDir?.trim() || !cleanId || isShowcaseSandboxTarget(projectDir)) return false;
  const nowMs = options?.nowMs ?? Date.now();
  const reason = options?.reason?.trim() || 'manual-edit';
  const projectId = resolveAuthoritativeProjectId(projectDir);
  const db = openProjectSqliteDatabase(projectDir);
  migrateLegacyProjectIdInProjectDb(db, projectDir, projectId);
  db.prepare(
    `INSERT INTO chapter_derivation_state (chapter_id, project_id, stale, reason, updated_at_ms)
     VALUES (?, ?, 1, ?, ?)
     ON CONFLICT(chapter_id) DO UPDATE SET
       project_id = excluded.project_id,
       stale = 1,
       reason = excluded.reason,
       updated_at_ms = excluded.updated_at_ms`,
  ).run(cleanId, projectId, reason, nowMs);
  return true;
}

/**
 * Batch-persists `derivationStale = true` for multiple chapters in a single SQLite transaction
 * (used after Git restore / branch switch without dirtying `project.yaml`).
 */
export function markChaptersDerivationStaleBatch(
  projectDir: string,
  chapterIds: Iterable<string>,
  options?: { readonly reason?: string; readonly nowMs?: number },
): number {
  if (!projectDir?.trim() || isShowcaseSandboxTarget(projectDir)) return 0;
  const uniqueIds = [...new Set([...chapterIds].map((id) => id.trim()).filter(Boolean))];
  if (uniqueIds.length === 0) return 0;
  const nowMs = options?.nowMs ?? Date.now();
  const reason = options?.reason?.trim() || 'git-transition';
  const projectId = resolveAuthoritativeProjectId(projectDir);
  const db = openProjectSqliteDatabase(projectDir);
  migrateLegacyProjectIdInProjectDb(db, projectDir, projectId);
  const stmt = db.prepare(
    `INSERT INTO chapter_derivation_state (chapter_id, project_id, stale, reason, updated_at_ms)
     VALUES (?, ?, 1, ?, ?)
     ON CONFLICT(chapter_id) DO UPDATE SET
       project_id = excluded.project_id,
       stale = 1,
       reason = excluded.reason,
       updated_at_ms = excluded.updated_at_ms`,
  );
  const tx = db.transaction(() => {
    for (const id of uniqueIds) {
      stmt.run(id, projectId, reason, nowMs);
    }
  });
  tx();
  return uniqueIds.length;
}

/**
 * Clears a chapter's `derivationStale` state in `project.sqlite` (`stale = 0`) so both
 * SQLite markers and any legacy `project.yaml:derivationStale` flag are cleanly superseded
 * without ever rewriting `project.yaml`.
 */
export function clearChapterDerivationStale(
  projectDir: string,
  chapterId: string,
  options?: { readonly forceRecordClear?: boolean; readonly nowMs?: number },
): boolean {
  const cleanId = chapterId?.trim();
  if (!projectDir?.trim() || !cleanId || isShowcaseSandboxTarget(projectDir)) return false;
  const dbExists =
    isProjectSqliteDatabaseOpen(projectDir) || existsSync(resolveProjectSqlitePath(projectDir));
  if (!dbExists && options?.forceRecordClear !== true) return false;
  const nowMs = options?.nowMs ?? Date.now();
  const projectId = resolveAuthoritativeProjectId(projectDir);
  const db = openProjectSqliteDatabase(projectDir);
  migrateLegacyProjectIdInProjectDb(db, projectDir, projectId);
  db.prepare(
    `INSERT INTO chapter_derivation_state (chapter_id, project_id, stale, reason, updated_at_ms)
     VALUES (?, ?, 0, 'cleared', ?)
     ON CONFLICT(chapter_id) DO UPDATE SET
       project_id = excluded.project_id,
       stale = 0,
       reason = 'cleared',
       updated_at_ms = excluded.updated_at_ms`,
  ).run(cleanId, projectId, nowMs);
  return true;
}

/**
 * Clears all `chapter_derivation_state` rows in `project.sqlite` without lazily creating the DB.
 */
export function clearAllChapterDerivationStale(projectDir: string): number {
  if (!projectDir?.trim() || isShowcaseSandboxTarget(projectDir)) return 0;
  const dbExists =
    isProjectSqliteDatabaseOpen(projectDir) || existsSync(resolveProjectSqlitePath(projectDir));
  if (!dbExists) return 0;
  const db = openProjectSqliteDatabase(projectDir);
  try {
    return db.prepare('DELETE FROM chapter_derivation_state').run().changes;
  } catch (err) {
    if (isMissingTableError(err)) return 0;
    throw err;
  }
}
