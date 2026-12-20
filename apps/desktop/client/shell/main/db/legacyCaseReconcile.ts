import type Database from 'better-sqlite3';
import path from 'node:path';
import { normalizeUnicodePath } from '@closure/shared-contracts';
import { PROJECT_SCOPED_SQLITE_TABLES } from './projectScopedTables';

export const SHOWCASE_SANDBOX_PROJECT_ID = '00000';

const SELECT_COLS =
  'project_id, project_name, project_type, local_fingerprint, project_path, cover_image, last_opened_at, logline, genre, writing_style, deleted_at, identity_backfill_pending, created_at, updated_at';

export type ReconcileLegacyCaseDuplicatesResult = {
  mergedGroups: number;
  tombstonedProjectIds: string[];
  normalizedProjectIds: string[];
};

/**
 * Canonicalizes a project path for `projects.db` registry lookup/storage.
 * On Windows drive-prefixed paths, normalizes separators and uppercases the leading drive letter
 * so `c:\Workspace\...` and `C:\Workspace\...` map to a single registry identity without double-registering.
 */
export function normalizeProjectRegistryPath(targetPath: string): string {
  const trimmed = normalizeUnicodePath(targetPath.trim());
  if (/^[a-zA-Z]:[\\/]/.test(trimmed)) {
    const normalized = path.win32.normalize(trimmed);
    const withoutTrailing = normalized.length > 3 ? normalized.replace(/[\\]+$/, '') : normalized;
    return withoutTrailing[0]!.toUpperCase() + withoutTrailing.slice(1);
  }
  return trimmed;
}

export function isWindowsDrivePath(value: string): boolean {
  return /^[A-Z]:\\/.test(value);
}

function hasTable(db: Database.Database, tableName: string): boolean {
  const row = db
    .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ? LIMIT 1")
    .get(tableName);
  return Boolean(row);
}

function hasTableColumn(db: Database.Database, tableName: string, columnName: string): boolean {
  if (!hasTable(db, tableName)) return false;
  const cols = db.prepare(`PRAGMA table_info("${tableName.replace(/"/g, '""')}")`).all() as Array<{
    name?: string;
  }>;
  return cols.some((col) => col.name === columnName);
}

function countProjectDerivedRows(
  db: Database.Database,
  projectId: string,
  activeTables: readonly string[],
): number {
  let total = 0;
  for (const table of activeTables) {
    const row = db
      .prepare(`SELECT COUNT(*) AS cnt FROM "${table}" WHERE project_id = ?`)
      .get(projectId) as { cnt?: number } | undefined;
    total += Number(row?.cnt ?? 0);
  }
  return total;
}

/**
 * Idempotent startup merge of legacy Windows drive-letter case duplicate active rows in `projects.db`.
 * Never touches the `'00000'` showcase sandbox.
 */
export function reconcileLegacyCaseDuplicateProjectsOnDb(
  db: Database.Database,
): ReconcileLegacyCaseDuplicatesResult {
  if (!hasTable(db, 'projects')) {
    return { mergedGroups: 0, tombstonedProjectIds: [], normalizedProjectIds: [] };
  }

  const runReconcile = db.transaction((): ReconcileLegacyCaseDuplicatesResult => {
    const activeRows = db
      .prepare(
        `SELECT ${SELECT_COLS} FROM projects WHERE deleted_at IS NULL AND project_id != ? ORDER BY project_id ASC`,
      )
      .all(SHOWCASE_SANDBOX_PROJECT_ID) as any[];

    const groups = new Map<string, any[]>();
    for (const row of activeRows) {
      if (typeof row.local_fingerprint !== 'string') continue;
      const normalized = normalizeProjectRegistryPath(row.local_fingerprint);
      if (!isWindowsDrivePath(normalized)) continue;
      const key = normalized.toLowerCase();
      let bucket = groups.get(key);
      if (!bucket) {
        bucket = [];
        groups.set(key, bucket);
      }
      bucket.push(row);
    }

    const activeRichnessTables = PROJECT_SCOPED_SQLITE_TABLES.filter(
      (spec) => spec.strategy === 'project_id',
    )
      .map((spec) => spec.table)
      .filter((table) => hasTableColumn(db, table, 'project_id'));
    const stamp = Date.now();
    let tombstoneSeq = 0;
    let mergedGroups = 0;
    const tombstonedProjectIds: string[] = [];
    const normalizedProjectIds: string[] = [];

    const tombstoneRow = (projectId: string) => {
      if (projectId === SHOWCASE_SANDBOX_PROJECT_ID) return;
      tombstoneSeq += 1;
      db.prepare(
        "UPDATE projects SET local_fingerprint = ?, deleted_at = COALESCE(deleted_at, datetime('now')), updated_at = datetime('now') WHERE project_id = ?",
      ).run(`__archived__:${projectId}:case_merged:${stamp}:${tombstoneSeq}`, projectId);
    };

    const isOccupiedByShowcaseSandbox = (targetPath: string): boolean => {
      const occupied = db
        .prepare(
          'SELECT 1 FROM projects WHERE lower(local_fingerprint) = lower(?) AND project_id = ? LIMIT 1',
        )
        .get(targetPath, SHOWCASE_SANDBOX_PROJECT_ID);
      return Boolean(occupied);
    };

    const clearExactFingerprintConflict = (
      targetCanonical: string,
      keepProjectId: string,
    ): boolean => {
      if (isOccupiedByShowcaseSandbox(targetCanonical)) {
        return false;
      }
      const conflicts = db
        .prepare(
          'SELECT project_id FROM projects WHERE lower(local_fingerprint) = lower(?) AND project_id != ? AND project_id != ?',
        )
        .all(targetCanonical, keepProjectId, SHOWCASE_SANDBOX_PROJECT_ID) as Array<{
        project_id: string;
      }>;
      for (const conflict of conflicts) {
        tombstoneRow(conflict.project_id);
      }
      return true;
    };

    for (const rows of groups.values()) {
      if (rows.length === 1) {
        const only = rows[0];
        const targetCanonical = normalizeProjectRegistryPath(only.local_fingerprint);
        if (
          only.local_fingerprint === targetCanonical &&
          (only.project_path ?? targetCanonical) === targetCanonical
        ) {
          continue;
        }
        if (!clearExactFingerprintConflict(targetCanonical, only.project_id)) {
          continue;
        }
        db.prepare(
          "UPDATE projects SET local_fingerprint = ?, project_path = ?, updated_at = datetime('now') WHERE project_id = ?",
        ).run(targetCanonical, targetCanonical, only.project_id);
        normalizedProjectIds.push(only.project_id);
        continue;
      }

      const ranked = rows
        .map((row) => {
          const rowCanonical = normalizeProjectRegistryPath(row.local_fingerprint);
          return {
            row,
            rowCanonical,
            derivedCount: countProjectDerivedRows(db, row.project_id, activeRichnessTables),
            activityTs: String(row.last_opened_at ?? row.updated_at ?? row.created_at ?? ''),
            isCanonical: row.local_fingerprint === rowCanonical ? 1 : 0,
          };
        })
        .sort((a, b) => {
          if (b.derivedCount !== a.derivedCount) return b.derivedCount - a.derivedCount;
          if (b.activityTs !== a.activityTs) return b.activityTs.localeCompare(a.activityTs);
          if (b.isCanonical !== a.isCanonical) return b.isCanonical - a.isCanonical;
          return String(a.row.project_id).localeCompare(String(b.row.project_id));
        });

      const winnerEntry = ranked[0]!;
      const winner = winnerEntry.row;
      const targetCanonical = winnerEntry.rowCanonical;
      if (isOccupiedByShowcaseSandbox(targetCanonical)) {
        continue;
      }
      const losers = ranked.slice(1).map((item) => item.row);

      let coverImage = winner.cover_image ?? null;
      let logline = winner.logline ?? null;
      let genre = winner.genre ?? null;
      let writingStyle = winner.writing_style ?? null;
      let lastOpenedAt = winner.last_opened_at ?? null;
      for (const loser of losers) {
        if (!coverImage && loser.cover_image) coverImage = loser.cover_image;
        if (!logline && loser.logline) logline = loser.logline;
        if (!genre && loser.genre) genre = loser.genre;
        if (!writingStyle && loser.writing_style) writingStyle = loser.writing_style;
        if (
          loser.last_opened_at &&
          (!lastOpenedAt || String(loser.last_opened_at) > String(lastOpenedAt))
        ) {
          lastOpenedAt = loser.last_opened_at;
        }
      }

      for (const loser of losers) {
        tombstoneRow(loser.project_id);
        tombstonedProjectIds.push(loser.project_id);
      }
      clearExactFingerprintConflict(targetCanonical, winner.project_id);

      db.prepare(
        "UPDATE projects SET local_fingerprint = ?, project_path = ?, cover_image = ?, logline = ?, genre = ?, writing_style = ?, last_opened_at = ?, updated_at = datetime('now') WHERE project_id = ?",
      ).run(
        targetCanonical,
        targetCanonical,
        coverImage,
        logline,
        genre,
        writingStyle,
        lastOpenedAt,
        winner.project_id,
      );

      normalizedProjectIds.push(winner.project_id);
      mergedGroups += 1;
    }

    return { mergedGroups, tombstonedProjectIds, normalizedProjectIds };
  });

  return runReconcile.immediate();
}
