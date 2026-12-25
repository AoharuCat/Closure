import { existsSync } from 'node:fs';
import path from 'node:path';
import { openManagedSqliteDatabase } from '@closure/storage-engine/db';
import { loadProject } from '../../sync';
import { sanitizePersonaQuirksFromText } from '@closure/desktop-agent';
import type {
  WorkbenchDraft,
  WorkbenchDraftRef,
  WorkbenchDraftStatus,
  WorkbenchDraftType,
} from '@closure/shared-contracts';
import { workbenchDraftStatusSchema, workbenchDraftContentSchema } from '@closure/shared-contracts';
import {
  LEGACY_WORKSPACE_DIRECTORY_NAME,
  WORKSPACE_DIRECTORY_NAME,
} from '@closure/shared-contracts';
import {
  canManageAuthorDualTrackProject,
  isWorkbenchDraftBlockedForTrack,
  resolveWorkbenchDraftAllowAdult,
  resolveWorkbenchDraftWriteScope,
} from '../../ipc/dualTrackShellHelpers';
import { BetterSqliteAdapter, type BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';

const RETAINED_VERSIONS = 20;
const bounded = (value: string, max: number, name: string): string => {
  if (typeof value !== 'string' || !value.trim() || value.length > max)
    throw new Error(`workbench-draft-${name}-invalid`);
  return value;
};
export interface WorkbenchDraftWrite {
  readonly draft: Omit<
    WorkbenchDraft,
    'workId' | 'sessionId' | 'version' | 'updatedAtMs' | 'sourceQualifications'
  >;
  readonly expectedVersion: number;
}
export interface WorkbenchDraftRadarEntry {
  readonly draftId: string;
  readonly title: string;
  readonly targetKind: WorkbenchDraftType;
  readonly status: WorkbenchDraftStatus;
  readonly updatedAt: string;
  readonly sessionId: string;
  readonly version: number;
  readonly excluded: boolean;
}
export interface DeleteWorkbenchDraftResult {
  readonly ok: boolean;
  readonly deleted: boolean;
  readonly draftId: string;
  readonly workId?: string;
  readonly removedVersions: number;
  readonly removedTitle?: string;
  readonly targetKind?: WorkbenchDraftType;
  readonly status?: WorkbenchDraftStatus;
  readonly sessionIds: readonly string[];
  readonly reason?: 'missing-store' | 'not-found' | 'work-identity-unavailable' | 'invalid-input';
}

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
    if (doc?.meta?.id && doc.meta.id.trim().length > 0) {
      return doc.meta.id.trim();
    }
  } catch {
    // Minimal fixtures without project.yaml fall through to single-work inspection below.
  }
  const distinct = listDistinctWorkIds();
  return distinct.length === 1 ? distinct[0] : undefined;
}

function toDraftRadarEntry(draft: WorkbenchDraft): WorkbenchDraftRadarEntry {
  return {
    draftId: draft.id,
    title: draft.title,
    targetKind: draft.draftType ?? 'general',
    status: draft.status,
    updatedAt: new Date(draft.updatedAtMs).toISOString(),
    sessionId: draft.sessionId,
    version: draft.version,
    excluded: draft.excluded,
  };
}

function isSessionDeletedOnDisk(projectPath: string | undefined, sessionId: string): boolean {
  if (
    !projectPath ||
    typeof sessionId !== 'string' ||
    !sessionId.trim() ||
    sessionId.includes('\0') ||
    sessionId.includes('/') ||
    sessionId.includes('\\') ||
    sessionId === '.' ||
    sessionId === '..'
  ) {
    return false;
  }
  const root = path.resolve(projectPath);
  for (const dirName of [WORKSPACE_DIRECTORY_NAME, LEGACY_WORKSPACE_DIRECTORY_NAME]) {
    if (existsSync(path.join(root, dirName, 'sessions', `${sessionId}.jsonl.deleted`))) {
      return true;
    }
  }
  return false;
}

function isOrphanDeletedSessionDraft(
  projectPath: string | undefined,
  sessionId: string,
  record: { retainedAfterSessionDelete?: unknown } | Record<string, unknown>,
): boolean {
  if ((record as { retainedAfterSessionDelete?: unknown })?.retainedAfterSessionDelete === true) {
    return false;
  }
  return isSessionDeletedOnDisk(projectPath, sessionId);
}

function buildOrphanSessionFilterClause(deletedSessionCount: number): string {
  if (deletedSessionCount <= 0) return '';
  const placeholders = Array.from({ length: deletedSessionCount }, () => '?').join(',');
  return ` AND (d.session_id NOT IN (${placeholders}) OR json_extract(d.record_json,'$.retainedAfterSessionDelete')=1)`;
}

export class WorkbenchDraftStore {
  constructor(
    private readonly workId: string,
    private readonly now: () => number = Date.now,
    private readonly projectPath?: string,
  ) {}
  read(
    tx: BetterSqliteTransactionContext,
    ref: WorkbenchDraftRef,
    opts?: { allowAdult?: boolean },
  ): WorkbenchDraft | undefined {
    const row = tx.getSync<{ record_json: string }>(
      'SELECT record_json FROM closure_pi_workbench_drafts WHERE work_id=? AND session_id=? AND draft_id=? AND version=?',
      this.workId,
      ref.sessionId,
      ref.draftId,
      ref.version,
    );
    if (!row) return undefined;
    const parsed = JSON.parse(row.record_json) as WorkbenchDraft & {
      retainedAfterSessionDelete?: boolean;
      ratingScope?: 'general' | 'adult_only';
    };
    if (isOrphanDeletedSessionDraft(this.projectPath, ref.sessionId, parsed)) return undefined;
    const allowAdult = resolveWorkbenchDraftAllowAdult(
      this.projectPath,
      undefined,
      opts?.allowAdult,
    );
    if (isWorkbenchDraftBlockedForTrack(parsed, allowAdult)) return undefined;
    return parsed;
  }
  private collectDeletedSessionIds(tx: BetterSqliteTransactionContext): string[] {
    if (!this.projectPath) return [];
    const rows = tx.allSync<{ session_id: string }>(
      'SELECT DISTINCT session_id FROM closure_pi_workbench_drafts WHERE work_id=?',
      this.workId,
    );
    return rows
      .map((r) => r.session_id)
      .filter((sid) => isSessionDeletedOnDisk(this.projectPath, sid));
  }
  write(
    tx: BetterSqliteTransactionContext,
    ownSessionId: string,
    input: WorkbenchDraftWrite,
    opts?: { allowAdult?: boolean },
  ): WorkbenchDraft {
    const { expectedVersion } = input;
    const rawDraft = workbenchDraftContentSchema.parse(input.draft);
    const cleanedTitle = sanitizePersonaQuirksFromText(rawDraft.title).text.trim();
    const cleanedBody = sanitizePersonaQuirksFromText(rawDraft.body).text;
    const draft = {
      ...rawDraft,
      title: cleanedTitle.length > 0 ? cleanedTitle : rawDraft.title,
      body: cleanedBody.length > 0 || rawDraft.body.length === 0 ? cleanedBody : rawDraft.body,
    };
    bounded(ownSessionId, 256, 'session');
    bounded(draft.id, 256, 'id');
    bounded(draft.title, 500, 'title');
    if (
      typeof draft.body !== 'string' ||
      draft.body.length > 1_000_000 ||
      !Number.isSafeInteger(expectedVersion) ||
      expectedVersion < 0 ||
      draft.discussionRefs.length > 200
    )
      throw new Error('workbench-draft-invalid');
    workbenchDraftStatusSchema.parse(draft.status);
    if (
      draft.sourceRefs?.some(
        (ref) => ref.work.namespace === 'project' && ref.work.workId !== this.workId,
      )
    )
      throw new Error('workbench-draft-foreign-source');
    const allowAdult = resolveWorkbenchDraftAllowAdult(
      this.projectPath,
      ownSessionId,
      opts?.allowAdult,
    );
    const ratingScope = resolveWorkbenchDraftWriteScope({
      allowAdult,
      title: draft.title,
      body: draft.body,
    });
    const row = tx.getSync<{ version: number }>(
      'SELECT MAX(version) AS version FROM closure_pi_workbench_drafts WHERE work_id=? AND session_id=? AND draft_id=?',
      this.workId,
      ownSessionId,
      draft.id,
    );
    if ((row?.version ?? 0) !== expectedVersion) throw new Error('workbench-draft-conflict');
    if (draft.derivedFrom && !this.read(tx, draft.derivedFrom, { allowAdult }))
      throw new Error('workbench-draft-source-unavailable');
    const record = {
      ...structuredClone(draft),
      workId: this.workId,
      sessionId: ownSessionId,
      version: expectedVersion + 1,
      updatedAtMs: this.now(),
      ratingScope,
    } as WorkbenchDraft;
    tx.runSync(
      'INSERT INTO closure_pi_workbench_drafts(work_id,session_id,draft_id,version,record_json) VALUES(?,?,?,?,?)',
      this.workId,
      ownSessionId,
      record.id,
      record.version,
      JSON.stringify(record),
    );
    tx.runSync(
      'DELETE FROM closure_pi_workbench_drafts WHERE work_id=? AND session_id=? AND draft_id=? AND version<=?',
      this.workId,
      ownSessionId,
      record.id,
      record.version - RETAINED_VERSIONS,
    );
    return record;
  }
  /** Restore keeps every old body/version; the new CAS version cannot enter recall. */
  invalidateForRestore(tx: BetterSqliteTransactionContext): number {
    const latest = tx.allSync<{
      session_id: string;
      draft_id: string;
      version: number;
      record_json: string;
    }>(
      `SELECT d.* FROM closure_pi_workbench_drafts d
      JOIN (SELECT session_id,draft_id,MAX(version) version FROM closure_pi_workbench_drafts WHERE work_id=? GROUP BY session_id,draft_id) latest
        ON d.session_id=latest.session_id AND d.draft_id=latest.draft_id AND d.version=latest.version WHERE d.work_id=?`,
      this.workId,
      this.workId,
    );
    let changed = 0;
    for (const row of latest) {
      const draft = JSON.parse(row.record_json) as WorkbenchDraft;
      if (draft.deleted || (draft.status === 'unverified' && draft.excluded)) continue;
      const current = tx.getSync<{ version: number }>(
        'SELECT MAX(version) version FROM closure_pi_workbench_drafts WHERE work_id=? AND session_id=? AND draft_id=?',
        this.workId,
        row.session_id,
        row.draft_id,
      );
      if (
        current?.version !== row.version ||
        draft.version !== row.version ||
        draft.workId !== this.workId ||
        draft.sessionId !== row.session_id
      )
        throw new Error('workbench-restore-draft-CAS-conflict');
      const invalidated: WorkbenchDraft = {
        ...draft,
        status: 'unverified',
        excluded: true,
        version: row.version + 1,
        updatedAtMs: this.now(),
      };
      tx.runSync(
        'INSERT INTO closure_pi_workbench_drafts(work_id,session_id,draft_id,version,record_json) VALUES(?,?,?,?,?)',
        this.workId,
        row.session_id,
        row.draft_id,
        invalidated.version,
        JSON.stringify(invalidated),
      );
      changed++;
    }
    return changed;
  }
  discover(
    tx: BetterSqliteTransactionContext,
    query: string,
    offset = 0,
    limit = 20,
    opts?: { allowAdult?: boolean },
  ): { drafts: Omit<WorkbenchDraft, 'body'>[]; nextOffset?: number } {
    const allowAdult = resolveWorkbenchDraftAllowAdult(
      this.projectPath,
      undefined,
      opts?.allowAdult,
    );
    const primary = this.query(tx, query, offset, limit, true, allowAdult);
    if (primary.drafts.length === 0 && query.trim().length > 0 && !offset) {
      return this.query(tx, '', offset, limit, true, allowAdult);
    }
    return primary;
  }
  browseAuthor(
    tx: BetterSqliteTransactionContext,
    query: string,
    offset = 0,
    limit = 20,
    opts?: { allowAdult?: boolean },
  ): { drafts: Omit<WorkbenchDraft, 'body'>[]; nextOffset?: number } {
    const allowAdult =
      opts?.allowAdult !== undefined
        ? opts.allowAdult
        : this.projectPath
          ? canManageAuthorDualTrackProject(
              this.projectPath,
              resolveWorkbenchDraftAllowAdult(this.projectPath),
            )
          : true;
    return this.query(tx, query, offset, limit, false, allowAdult);
  }
  /** Permanently deletes all stored versions of a draft (metadata + body) for this work. */
  deleteByDraftId(
    tx: BetterSqliteTransactionContext,
    draftId: string,
    sessionId?: string,
  ): { removedVersions: number; sessionIds: readonly string[]; latest?: WorkbenchDraft } {
    bounded(draftId, 256, 'id');
    const params: string[] = [this.workId, draftId];
    const sessionClause = sessionId !== undefined ? ' AND session_id=?' : '';
    if (sessionId !== undefined) {
      bounded(sessionId, 256, 'session');
      params.push(sessionId);
    }
    const existing = tx.allSync<{ session_id: string; version: number; record_json: string }>(
      `SELECT session_id, version, record_json FROM closure_pi_workbench_drafts
       WHERE work_id=? AND draft_id=?${sessionClause}
       ORDER BY version DESC`,
      ...params,
    );
    if (existing.length === 0) {
      return { removedVersions: 0, sessionIds: [] };
    }
    const latest = JSON.parse(existing[0].record_json) as WorkbenchDraft;
    const sessionIds = [...new Set(existing.map((row) => row.session_id))];
    const del = tx.runSync(
      `DELETE FROM closure_pi_workbench_drafts WHERE work_id=? AND draft_id=?${sessionClause}`,
      ...params,
    );
    return { removedVersions: del.changes, sessionIds, latest };
  }
  summarizeForRadar(
    tx: BetterSqliteTransactionContext,
    limit = 12,
    includeExcluded = false,
    opts?: { allowAdult?: boolean },
  ): WorkbenchDraftRadarEntry[] {
    const safeLimit = clampDraftRadarLimit(limit);
    const allowAdult = resolveWorkbenchDraftAllowAdult(
      this.projectPath,
      undefined,
      opts?.allowAdult,
    );
    const deletedSessionIds = this.collectDeletedSessionIds(tx);
    const rows = tx.allSync<{ record_json: string }>(
      buildDraftRadarQuerySql(includeExcluded, deletedSessionIds.length, allowAdult),
      this.workId,
      this.workId,
      ...deletedSessionIds,
      allowAdult ? safeLimit : safeLimit * 3,
    );
    return rows
      .map((row) => JSON.parse(row.record_json) as WorkbenchDraft)
      .filter((d) => !isWorkbenchDraftBlockedForTrack(d, allowAdult))
      .slice(0, safeLimit)
      .map(toDraftRadarEntry);
  }
  private query(
    tx: BetterSqliteTransactionContext,
    query: string,
    offset: number,
    limit: number,
    recallOnly: boolean,
    allowAdult = false,
  ): { drafts: Omit<WorkbenchDraft, 'body'>[]; nextOffset?: number } {
    if (
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 100 ||
      query.length > 500
    )
      throw new Error('workbench-draft-query-invalid');
    const escaped = query.replace(/[\\%_]/g, (value) => `\\${value}`);
    const like = `%${escaped}%`;
    const deletedSessionIds = this.collectDeletedSessionIds(tx);
    const orphanClause = buildOrphanSessionFilterClause(deletedSessionIds.length);
    const ratingClause = allowAdult
      ? ''
      : " AND COALESCE(json_extract(d.record_json,'$.ratingScope'),'general')='general'";
    const rows = tx.allSync<{ record_json: string }>(
      `SELECT d.record_json FROM closure_pi_workbench_drafts d
      JOIN (SELECT session_id,draft_id,MAX(version) version FROM closure_pi_workbench_drafts WHERE work_id=? GROUP BY session_id,draft_id) latest
        ON latest.session_id=d.session_id AND latest.draft_id=d.draft_id AND latest.version=d.version
      WHERE d.work_id=? AND json_extract(d.record_json,'$.deleted')=0 ${recallOnly ? "AND json_extract(d.record_json,'$.excluded')=0" : ''}${ratingClause}${orphanClause}
        AND (json_extract(d.record_json,'$.title') LIKE ? ESCAPE '\\' OR json_extract(d.record_json,'$.body') LIKE ? ESCAPE '\\')
      ORDER BY json_extract(d.record_json,'$.updatedAtMs') DESC,d.session_id,d.draft_id${allowAdult ? ' LIMIT ? OFFSET ?' : ''}`,
      this.workId,
      this.workId,
      ...deletedSessionIds,
      like,
      like,
      ...(allowAdult ? [limit + 1, offset] : []),
    );
    const parsedAll = allowAdult
      ? rows.map((row) => JSON.parse(row.record_json) as WorkbenchDraft)
      : rows
          .map((row) => JSON.parse(row.record_json) as WorkbenchDraft)
          .filter((d) => !isWorkbenchDraftBlockedForTrack(d, false));
    const pageSource = allowAdult ? parsedAll : parsedAll.slice(offset, offset + limit + 1);
    const drafts = pageSource.slice(0, limit).map(({ body: _body, ...metadata }) => metadata);
    return { drafts, ...(pageSource.length > limit ? { nextOffset: offset + limit } : {}) };
  }
}

/**
 * Cleanly removes all stored versions (metadata and content) of a workbench draft
 * for SafeDeleteCoordinator / UI deletion without creating absent runtime stores.
 */
export async function deleteWorkbenchDraft(
  projectPath: string,
  draftId: string,
  options?: { sessionId?: string; workId?: string },
): Promise<DeleteWorkbenchDraftResult> {
  if (
    typeof projectPath !== 'string' ||
    !projectPath.trim() ||
    typeof draftId !== 'string' ||
    !draftId.trim() ||
    draftId.length > 256
  ) {
    return {
      ok: false,
      deleted: false,
      draftId: String(draftId ?? ''),
      removedVersions: 0,
      sessionIds: [],
      reason: 'invalid-input',
    };
  }
  const dbPath = resolvePiDurableSqlitePath(projectPath);
  if (!dbPath) {
    return {
      ok: true,
      deleted: false,
      draftId,
      removedVersions: 0,
      sessionIds: [],
      reason: 'missing-store',
    };
  }
  const adapter = BetterSqliteAdapter.open(dbPath, { busyTimeoutMs: 5_000 });
  try {
    return adapter.transactionSync((tx): DeleteWorkbenchDraftResult => {
      const tablePresent = hasWorkbenchDraftsTable(() =>
        Boolean(
          tx.getSync<{ name: string }>(
            "SELECT name FROM sqlite_master WHERE type='table' AND name='closure_pi_workbench_drafts'",
          ),
        ),
      );
      if (!tablePresent) {
        return {
          ok: true,
          deleted: false,
          draftId,
          removedVersions: 0,
          sessionIds: [],
          reason: 'missing-store',
        };
      }
      const workId = resolveDraftWorkId(
        projectPath,
        () =>
          tx
            .allSync<{ work_id: string }>(
              'SELECT DISTINCT work_id FROM closure_pi_workbench_drafts',
            )
            .map((r) => r.work_id),
        options?.workId,
      );
      if (!workId) {
        return {
          ok: false,
          deleted: false,
          draftId,
          removedVersions: 0,
          sessionIds: [],
          reason: 'work-identity-unavailable',
        };
      }
      const removed = new WorkbenchDraftStore(workId).deleteByDraftId(
        tx,
        draftId,
        options?.sessionId,
      );
      if (removed.removedVersions === 0) {
        return {
          ok: true,
          deleted: false,
          draftId,
          workId,
          removedVersions: 0,
          sessionIds: [],
          reason: 'not-found',
        };
      }
      return {
        ok: true,
        deleted: true,
        draftId,
        workId,
        removedVersions: removed.removedVersions,
        ...(removed.latest
          ? {
              removedTitle: removed.latest.title,
              targetKind: removed.latest.draftType ?? 'general',
              status: removed.latest.status,
            }
          : {}),
        sessionIds: removed.sessionIds,
      };
    });
  } finally {
    await adapter.close();
  }
}

function clampDraftRadarLimit(limit?: number): number {
  return Math.max(1, Math.min(50, Math.floor(limit ?? 12)));
}

function buildDraftRadarQuerySql(
  includeExcluded: boolean,
  deletedSessionCount = 0,
  allowAdult = false,
): string {
  const orphanClause = buildOrphanSessionFilterClause(deletedSessionCount);
  const ratingClause = allowAdult
    ? ''
    : " AND COALESCE(json_extract(d.record_json,'$.ratingScope'),'general')='general'";
  return `SELECT d.record_json FROM closure_pi_workbench_drafts d
       JOIN (SELECT session_id,draft_id,MAX(version) version FROM closure_pi_workbench_drafts WHERE work_id=? GROUP BY session_id,draft_id) latest
         ON latest.session_id=d.session_id AND latest.draft_id=d.draft_id AND latest.version=d.version
       WHERE d.work_id=? AND json_extract(d.record_json,'$.deleted')=0 ${includeExcluded ? '' : "AND json_extract(d.record_json,'$.excluded')=0"}${ratingClause}${orphanClause}
       ORDER BY json_extract(d.record_json,'$.updatedAtMs') DESC, d.session_id, d.draft_id LIMIT ?`;
}

export function summarizeWorkbenchDraftsForRadar(
  projectPath: string,
  options?: {
    limit?: number;
    includeExcluded?: boolean;
    workId?: string;
    allowAdult?: boolean;
    sessionId?: string;
  },
): WorkbenchDraftRadarEntry[] {
  if (typeof projectPath !== 'string' || !projectPath.trim()) return [];
  const dbPath = resolvePiDurableSqlitePath(projectPath);
  if (!dbPath) return [];
  const safeLimit = clampDraftRadarLimit(options?.limit);
  const allowAdult = resolveWorkbenchDraftAllowAdult(
    projectPath,
    options?.sessionId,
    options?.allowAdult,
  );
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
    if (!tablePresent) return [];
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
    if (!workId) return [];
    const distinctSessions = (
      db
        .prepare('SELECT DISTINCT session_id FROM closure_pi_workbench_drafts WHERE work_id=?')
        .all(workId) as { session_id: string }[]
    ).map((r) => r.session_id);
    const deletedSessionIds = distinctSessions.filter((sid) =>
      isSessionDeletedOnDisk(projectPath, sid),
    );
    const rows = db
      .prepare(
        buildDraftRadarQuerySql(
          Boolean(options?.includeExcluded),
          deletedSessionIds.length,
          allowAdult,
        ),
      )
      .all(workId, workId, ...deletedSessionIds, allowAdult ? safeLimit : safeLimit * 3) as {
      record_json: string;
    }[];
    return rows
      .map((row) => JSON.parse(row.record_json) as WorkbenchDraft)
      .filter((d) => !isWorkbenchDraftBlockedForTrack(d, allowAdult))
      .slice(0, safeLimit)
      .map(toDraftRadarEntry);
  } finally {
    db.close();
  }
}

export {
  cleanupWorkbenchDraftsForDeletedSessions,
  previewWorkbenchDraftsForSessions,
} from './workbenchDraftSessionLifecycle';
