import { existsSync } from 'node:fs';
import path from 'node:path';
import type { SessionDeletePreviewResult, WorkbenchDraft } from '@closure/shared-contracts';
import {
  LEGACY_WORKSPACE_DIRECTORY_NAME,
  WORKSPACE_DIRECTORY_NAME,
} from '@closure/shared-contracts';
import { openManagedSqliteDatabase } from '@closure/storage-engine/db';
import { loadProject } from '../../sync';

function resolvePiDurableSqlitePath(projectPath: string): string | undefined {
  const root = path.resolve(projectPath);
  for (const dirName of [WORKSPACE_DIRECTORY_NAME, LEGACY_WORKSPACE_DIRECTORY_NAME]) {
    const candidate = path.join(root, dirName, 'runtime', 'pi-durable.sqlite');
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

function hasWorkbenchDraftsTable(hasTable: () => boolean): boolean {
  try {
    return hasTable();
  } catch {
    return false;
  }
}

function resolveDraftWorkId(
  projectPath: string,
  listDistinctWorkIds: () => string[],
  explicitWorkId?: string,
): string | undefined {
  if (typeof explicitWorkId === 'string' && explicitWorkId.trim().length > 0) {
    return explicitWorkId.trim();
  }
  const root = path.resolve(projectPath);
  try {
    const doc = loadProject(root);
    if (doc?.meta?.id && doc.meta.id.trim().length > 0) return doc.meta.id.trim();
  } catch {
    // Minimal fixtures without project.yaml fall through to single-work inspection below.
  }
  const distinct = listDistinctWorkIds();
  return distinct.length === 1 ? distinct[0] : undefined;
}

function normalizeUniqueSessionIds(sessionIds: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of sessionIds) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > 256 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function previewWorkbenchDraftsForSessions(
  projectPath: string,
  sessionIds: readonly string[],
  options?: { workId?: string },
): SessionDeletePreviewResult {
  const uniqueIds = normalizeUniqueSessionIds(sessionIds);
  if (typeof projectPath !== 'string' || !projectPath.trim() || uniqueIds.length === 0) {
    return { ok: true, draftCount: 0, draftTitles: [] };
  }
  const dbPath = resolvePiDurableSqlitePath(projectPath);
  if (!dbPath) return { ok: true, draftCount: 0, draftTitles: [] };
  const db = openManagedSqliteDatabase(dbPath, { readonly: true });
  try {
    const tablePresent = hasWorkbenchDraftsTable(() =>
      Boolean(
        db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type='table' AND name='closure_pi_workbench_drafts'",
          )
          .get(),
      ),
    );
    if (!tablePresent) return { ok: true, draftCount: 0, draftTitles: [] };
    const workId = resolveDraftWorkId(
      projectPath,
      () =>
        (
          db.prepare('SELECT DISTINCT work_id FROM closure_pi_workbench_drafts').all() as {
            work_id: string;
          }[]
        ).map((r) => r.work_id),
      options?.workId,
    );
    const placeholders = uniqueIds.map(() => '?').join(',');
    const workFilter = workId ? 'd.work_id=? AND ' : '';
    const subWorkFilter = workId ? 'WHERE work_id=? ' : '';
    const params: string[] = [
      ...(workId ? [workId] : []),
      ...(workId ? [workId] : []),
      ...uniqueIds,
    ];
    const rows = db
      .prepare(
        `SELECT d.record_json FROM closure_pi_workbench_drafts d
       JOIN (
         SELECT work_id, session_id, draft_id, MAX(version) AS version
         FROM closure_pi_workbench_drafts ${subWorkFilter}GROUP BY work_id, session_id, draft_id
       ) latest
         ON latest.work_id=d.work_id AND latest.session_id=d.session_id AND latest.draft_id=d.draft_id AND latest.version=d.version
       WHERE ${workFilter}d.session_id IN (${placeholders}) AND json_extract(d.record_json,'$.deleted')=0
       ORDER BY json_extract(d.record_json,'$.updatedAtMs') DESC, d.session_id, d.draft_id`,
      )
      .all(...params) as { record_json: string }[];
    const draftTitles: string[] = [];
    for (const row of rows) {
      try {
        const parsed = JSON.parse(row.record_json) as WorkbenchDraft;
        if (parsed.deleted === true) continue;
        const title =
          typeof parsed.title === 'string' && parsed.title.trim() ? parsed.title.trim() : parsed.id;
        if (title) draftTitles.push(title);
      } catch {
        // ignore malformed draft row
      }
    }
    return { ok: true, draftCount: draftTitles.length, draftTitles };
  } finally {
    db.close();
  }
}

export function cleanupWorkbenchDraftsForDeletedSessions(
  projectPath: string,
  sessionIds: readonly string[],
  options?: { deleteDrafts?: boolean; workId?: string; now?: () => number },
): { deletedRows: number; retainedDrafts: number } {
  const uniqueIds = normalizeUniqueSessionIds(sessionIds);
  if (typeof projectPath !== 'string' || !projectPath.trim() || uniqueIds.length === 0) {
    return { deletedRows: 0, retainedDrafts: 0 };
  }
  const dbPath = resolvePiDurableSqlitePath(projectPath);
  if (!dbPath) return { deletedRows: 0, retainedDrafts: 0 };
  const db = openManagedSqliteDatabase(dbPath);
  try {
    const tablePresent = hasWorkbenchDraftsTable(() =>
      Boolean(
        db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type='table' AND name='closure_pi_workbench_drafts'",
          )
          .get(),
      ),
    );
    if (!tablePresent) return { deletedRows: 0, retainedDrafts: 0 };
    const workId = resolveDraftWorkId(
      projectPath,
      () =>
        (
          db.prepare('SELECT DISTINCT work_id FROM closure_pi_workbench_drafts').all() as {
            work_id: string;
          }[]
        ).map((r) => r.work_id),
      options?.workId,
    );
    const placeholders = uniqueIds.map(() => '?').join(',');
    const deleteDrafts = options?.deleteDrafts !== false;
    if (deleteDrafts) {
      const workFilter = workId ? 'work_id=? AND ' : '';
      const params = [...(workId ? [workId] : []), ...uniqueIds];
      const res = db
        .prepare(
          `DELETE FROM closure_pi_workbench_drafts WHERE ${workFilter}session_id IN (${placeholders})`,
        )
        .run(...params);
      return { deletedRows: res.changes, retainedDrafts: 0 };
    }
    const nowMs = (options?.now ?? Date.now)();
    let retainedDrafts = 0;
    db.transaction(() => {
      const workFilter = workId ? 'd.work_id=? AND ' : '';
      const subWorkFilter = workId ? 'WHERE work_id=? ' : '';
      const params = [...(workId ? [workId] : []), ...(workId ? [workId] : []), ...uniqueIds];
      const activeKeys = db
        .prepare(
          `SELECT d.work_id, d.session_id, d.draft_id FROM closure_pi_workbench_drafts d
         JOIN (
           SELECT work_id, session_id, draft_id, MAX(version) AS version
           FROM closure_pi_workbench_drafts ${subWorkFilter}GROUP BY work_id, session_id, draft_id
         ) latest
           ON latest.work_id=d.work_id AND latest.session_id=d.session_id AND latest.draft_id=d.draft_id AND latest.version=d.version
         WHERE ${workFilter}d.session_id IN (${placeholders}) AND json_extract(d.record_json,'$.deleted')=0`,
        )
        .all(...params) as Array<{ work_id: string; session_id: string; draft_id: string }>;
      const selectVersions = db.prepare(
        'SELECT version, record_json FROM closure_pi_workbench_drafts WHERE work_id=? AND session_id=? AND draft_id=?',
      );
      const updateVersion = db.prepare(
        'UPDATE closure_pi_workbench_drafts SET record_json=? WHERE work_id=? AND session_id=? AND draft_id=? AND version=?',
      );
      for (const key of activeKeys) {
        const versions = selectVersions.all(key.work_id, key.session_id, key.draft_id) as Array<{
          version: number;
          record_json: string;
        }>;
        let updatedAny = false;
        for (const ver of versions) {
          try {
            const parsed = JSON.parse(ver.record_json) as Record<string, unknown>;
            if (!parsed || typeof parsed !== 'object') continue;
            const next = {
              ...parsed,
              retainedAfterSessionDelete: true,
              detachedAtMs: typeof parsed.detachedAtMs === 'number' ? parsed.detachedAtMs : nowMs,
            };
            updateVersion.run(
              JSON.stringify(next),
              key.work_id,
              key.session_id,
              key.draft_id,
              ver.version,
            );
            updatedAny = true;
          } catch {
            // ignore malformed version row
          }
        }
        if (updatedAny) retainedDrafts += 1;
      }
    })();
    return { deletedRows: 0, retainedDrafts };
  } finally {
    db.close();
  }
}
