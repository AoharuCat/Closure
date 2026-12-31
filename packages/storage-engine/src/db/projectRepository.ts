import type Database from 'better-sqlite3';
import path from 'node:path';
import { foldPathForDenyOrKey, normalizeUnicodePath } from '@closure/shared-contracts';
import { getDb, isDbOpen } from './index';
import { bindProjectExecutionPolicyPorts } from './projectExecutionPolicyPort';
import {
  KNOWN_GLOBAL_SQLITE_TABLES,
  PROJECT_SCOPED_SQLITE_TABLES,
  type ProjectScopedCleanupStrategy,
  type ProjectScopedSqliteTableSpec,
} from './projectScopedTables';
import {
  SHOWCASE_SANDBOX_PROJECT_ID,
  isWindowsDrivePath,
  normalizeProjectRegistryPath,
  reconcileLegacyCaseDuplicateProjectsOnDb,
  type ReconcileLegacyCaseDuplicatesResult,
} from './legacyCaseReconcile';

export {
  KNOWN_GLOBAL_SQLITE_TABLES,
  PROJECT_SCOPED_SQLITE_TABLES,
  SHOWCASE_SANDBOX_PROJECT_ID,
  normalizeProjectRegistryPath,
  type ProjectScopedCleanupStrategy,
  type ProjectScopedSqliteTableSpec,
  type ReconcileLegacyCaseDuplicatesResult,
};

export type ProjectRecord = {
  projectId: string;
  name: string;
  type: 'novel' | 'script';
  localFingerprint: string;
  path?: string;
  coverImage?: string;
  lastOpenedAt?: string;
  logline?: string;
  genre?: string;
  writingStyle?: string;
  deletedAt?: string;
  identityBackfillPending: boolean;
  createdAt: string;
  updatedAt: string;
};

let ephemeralShowcaseProject: ProjectRecord | undefined;

function sameProjectRegistryKey(a: string, b: string): boolean {
  const normA = normalizeProjectRegistryPath(a);
  const normB = normalizeProjectRegistryPath(b);
  if (normA === normB) return true;
  if (isWindowsDrivePath(normA) && isWindowsDrivePath(normB)) {
    return normA.toLowerCase() === normB.toLowerCase();
  }
  return false;
}

function findProjectRowByFingerprint(db: Database.Database, rawFingerprint: string): any {
  const canonical = normalizeProjectRegistryPath(rawFingerprint);
  const exact = db
    .prepare(`SELECT ${SELECT_COLS} FROM projects WHERE local_fingerprint = ?`)
    .get(canonical) as any;
  if (exact) return exact;
  if (rawFingerprint !== canonical) {
    const rawExact = db
      .prepare(`SELECT ${SELECT_COLS} FROM projects WHERE local_fingerprint = ?`)
      .get(rawFingerprint) as any;
    if (rawExact) return rawExact;
  }
  if (isWindowsDrivePath(canonical)) {
    const lowerDrive = canonical[0]!.toLowerCase() + canonical.slice(1);
    const lowerMatch = db
      .prepare(`SELECT ${SELECT_COLS} FROM projects WHERE local_fingerprint = ?`)
      .get(lowerDrive) as any;
    if (lowerMatch) return lowerMatch;
    const caseInsensitive = db
      .prepare(
        `SELECT ${SELECT_COLS} FROM projects WHERE lower(local_fingerprint) = lower(?) ORDER BY deleted_at IS NOT NULL ASC, COALESCE(last_opened_at, updated_at) DESC LIMIT 1`,
      )
      .get(canonical) as any;
    if (caseInsensitive) return caseInsensitive;
  }
  return undefined;
}

function matchesEphemeralShowcasePath(candidatePath: string | undefined): boolean {
  if (!ephemeralShowcaseProject || !candidatePath) return false;
  const key = (p: string) => foldPathForDenyOrKey(path.resolve(p));
  const candidateKey = key(candidatePath);
  return (
    candidateKey === key(ephemeralShowcaseProject.localFingerprint) ||
    Boolean(ephemeralShowcaseProject.path && candidateKey === key(ephemeralShowcaseProject.path))
  );
}

export function registerEphemeralShowcaseProject(record: ProjectRecord): ProjectRecord {
  const canonicalPath = path.resolve(record.path ?? record.localFingerprint);
  ephemeralShowcaseProject = {
    ...record,
    projectId: SHOWCASE_SANDBOX_PROJECT_ID,
    localFingerprint: canonicalPath,
    path: canonicalPath,
    deletedAt: undefined,
    identityBackfillPending: false,
  };
  return { ...ephemeralShowcaseProject };
}

export function clearEphemeralShowcaseProject(): void {
  ephemeralShowcaseProject = undefined;
}

export function getEphemeralShowcaseProject(): ProjectRecord | undefined {
  return ephemeralShowcaseProject ? { ...ephemeralShowcaseProject } : undefined;
}

function nextProjectId(): string {
  const db = getDb();
  const row = db
    .prepare('SELECT project_id FROM projects ORDER BY project_id DESC LIMIT 1')
    .get() as { project_id: string } | undefined;
  const current = row ? Number(row.project_id) : 0;
  return String(current + 1).padStart(5, '0');
}

function rowToRecord(r: any): ProjectRecord {
  return {
    projectId: r.project_id,
    name: r.project_name,
    type: r.project_type,
    localFingerprint: r.local_fingerprint,
    path: r.project_path ?? r.local_fingerprint ?? undefined,
    coverImage: r.cover_image ?? undefined,
    lastOpenedAt: r.last_opened_at ?? undefined,
    logline: r.logline ?? undefined,
    genre: r.genre ?? undefined,
    writingStyle: r.writing_style ?? undefined,
    deletedAt: r.deleted_at ?? undefined,
    identityBackfillPending: r.identity_backfill_pending === 1,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

const SELECT_COLS =
  'project_id, project_name, project_type, local_fingerprint, project_path, cover_image, last_opened_at, logline, genre, writing_style, deleted_at, identity_backfill_pending, created_at, updated_at';

type EnsureProjectInput = {
  projectId?: string;
  name: string;
  type: 'novel' | 'script';
  localFingerprint: string;
  path?: string;
  coverImage?: string;
  logline?: string;
  genre?: string;
  writingStyle?: string;
};

export function reconcileLegacyCaseDuplicateProjects(
  conn?: Database.Database,
): ReconcileLegacyCaseDuplicatesResult {
  return reconcileLegacyCaseDuplicateProjectsOnDb(conn ?? getDb());
}

export function ensureProject(input: EnsureProjectInput): ProjectRecord {
  if (
    input.projectId === SHOWCASE_SANDBOX_PROJECT_ID ||
    matchesEphemeralShowcasePath(input.path ?? input.localFingerprint) ||
    matchesEphemeralShowcasePath(input.localFingerprint)
  ) {
    const now = new Date().toISOString();
    const canonicalPath = path.resolve(input.path ?? input.localFingerprint);
    return registerEphemeralShowcaseProject({
      projectId: SHOWCASE_SANDBOX_PROJECT_ID,
      name: input.name,
      type: input.type,
      localFingerprint: canonicalPath,
      path: canonicalPath,
      coverImage: input.coverImage ?? ephemeralShowcaseProject?.coverImage,
      lastOpenedAt: now,
      logline: input.logline ?? ephemeralShowcaseProject?.logline,
      genre: input.genre ?? ephemeralShowcaseProject?.genre,
      writingStyle: input.writingStyle ?? ephemeralShowcaseProject?.writingStyle,
      identityBackfillPending: false,
      createdAt: ephemeralShowcaseProject?.createdAt ?? now,
      updatedAt: now,
    });
  }

  const db = getDb();
  const canonicalFingerprint = normalizeProjectRegistryPath(input.localFingerprint);
  const canonicalPath = normalizeProjectRegistryPath(input.path ?? input.localFingerprint);

  const runEnsure = db.transaction((): ProjectRecord => {
    let existing: any;

    if (input.projectId) {
      const byId = db
        .prepare(`SELECT ${SELECT_COLS} FROM projects WHERE project_id = ?`)
        .get(input.projectId) as any;
      if (
        byId &&
        (byId.deleted_at != null ||
          sameProjectRegistryKey(byId.local_fingerprint, canonicalFingerprint))
      ) {
        existing = byId;
      }
    }

    if (!existing) {
      existing = findProjectRowByFingerprint(db, canonicalFingerprint);
      if (existing && input.projectId !== existing.project_id) {
        // 同一路径已被另一个项目占用时，为旧记录换成墓碑指纹，避免新项目继承旧身份。
        db.prepare(
          "UPDATE projects SET local_fingerprint = ?, deleted_at = COALESCE(deleted_at, datetime('now')), updated_at = datetime('now') WHERE project_id = ?",
        ).run(`__archived__:${existing.project_id}:${Date.now()}`, existing.project_id);
        existing = undefined;
      }
    }

    if (existing) {
      // 刷新可变元数据；若用户从回收站恢复项目，则同时恢复注册状态。
      // 若历史库中同一 Windows 目录存在盘符大小写重复行，或另一个非目标行仍占用目标指纹，迁移前先换墓碑指纹避免 UNIQUE 冲突。
      const conflicts = isWindowsDrivePath(canonicalFingerprint)
        ? (db
            .prepare(
              `SELECT project_id FROM projects WHERE lower(local_fingerprint) = lower(?) AND project_id != ?`,
            )
            .all(canonicalFingerprint, existing.project_id) as Array<{ project_id: string }>)
        : (db
            .prepare(
              `SELECT project_id FROM projects WHERE local_fingerprint = ? AND project_id != ?`,
            )
            .all(canonicalFingerprint, existing.project_id) as Array<{ project_id: string }>);
      for (const dup of conflicts) {
        db.prepare(
          "UPDATE projects SET local_fingerprint = ?, deleted_at = COALESCE(deleted_at, datetime('now')), updated_at = datetime('now') WHERE project_id = ?",
        ).run(`__archived__:${dup.project_id}:${Date.now()}`, dup.project_id);
      }
      const resolvedPath =
        input.path !== undefined
          ? canonicalPath
          : existing.project_path
            ? normalizeProjectRegistryPath(existing.project_path)
            : canonicalFingerprint;
      const coverImage = input.coverImage ?? existing.cover_image ?? null;
      db.prepare(
        "UPDATE projects SET project_name = ?, project_type = ?, local_fingerprint = ?, project_path = ?, cover_image = ?, deleted_at = NULL, updated_at = datetime('now') WHERE project_id = ?",
      ).run(
        input.name,
        input.type,
        canonicalFingerprint,
        resolvedPath,
        coverImage,
        existing.project_id,
      );
      return getProject(canonicalFingerprint)!;
    }

    // Tombstone any remaining Windows case-variant row before inserting canonical fingerprint.
    if (isWindowsDrivePath(canonicalFingerprint)) {
      const duplicates = db
        .prepare(`SELECT project_id FROM projects WHERE lower(local_fingerprint) = lower(?)`)
        .all(canonicalFingerprint) as Array<{ project_id: string }>;
      for (const dup of duplicates) {
        db.prepare(
          "UPDATE projects SET local_fingerprint = ?, deleted_at = COALESCE(deleted_at, datetime('now')), updated_at = datetime('now') WHERE project_id = ?",
        ).run(`__archived__:${dup.project_id}:${Date.now()}`, dup.project_id);
      }
    }

    const projectId = nextProjectId();
    const now = new Date().toISOString();
    db.prepare(
      'INSERT INTO projects (project_id, project_name, project_type, local_fingerprint, project_path, cover_image, last_opened_at, logline, genre, writing_style) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      projectId,
      input.name,
      input.type,
      canonicalFingerprint,
      canonicalPath,
      input.coverImage ?? null,
      now,
      input.logline ?? null,
      input.genre ?? null,
      input.writingStyle ?? null,
    );

    return {
      projectId,
      name: input.name,
      type: input.type,
      localFingerprint: canonicalFingerprint,
      path: canonicalPath,
      coverImage: input.coverImage,
      lastOpenedAt: now,
      logline: input.logline,
      genre: input.genre,
      writingStyle: input.writingStyle,
      identityBackfillPending: false,
      createdAt: now,
      updatedAt: now,
    };
  });

  return runEnsure.immediate();
}

/** Every registered project, most-recently-opened first. The durable source of
 *  truth for the "recent/registered projects" list (survives version changes). */
export function listProjects(): ProjectRecord[] {
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT ${SELECT_COLS} FROM projects WHERE deleted_at IS NULL ORDER BY COALESCE(last_opened_at, updated_at) DESC`,
    )
    .all() as any[];
  const records = rows.filter((r) => r.project_id !== SHOWCASE_SANDBOX_PROJECT_ID).map(rowToRecord);
  // Deduplicate legacy Windows drive-case duplicate rows (prefer canonical uppercase drive letter).
  const byKey = new Map<string, ProjectRecord>();
  const order: string[] = [];
  for (const record of records) {
    const norm = normalizeProjectRegistryPath(record.localFingerprint);
    const key = isWindowsDrivePath(norm) ? norm.toLowerCase() : norm;
    const prev = byKey.get(key);
    if (!prev) {
      byKey.set(key, record);
      order.push(key);
    } else if (prev.localFingerprint !== norm && record.localFingerprint === norm) {
      byKey.set(key, record);
    }
  }
  return order.map((key) => byKey.get(key)!);
}

/** 按基于路径的本地指纹查询单个项目。 */
export function getProject(localFingerprint: string): ProjectRecord | undefined {
  if (matchesEphemeralShowcasePath(localFingerprint)) {
    return ephemeralShowcaseProject ? { ...ephemeralShowcaseProject } : undefined;
  }
  const db = getDb();
  const row = findProjectRowByFingerprint(db, localFingerprint);
  return row ? rowToRecord(row) : undefined;
}

/** 按持久项目编号查询项目，包括软归档记录。 */
export function getProjectById(projectId: string): ProjectRecord | undefined {
  if (projectId === SHOWCASE_SANDBOX_PROJECT_ID) {
    return ephemeralShowcaseProject ? { ...ephemeralShowcaseProject } : undefined;
  }
  const db = getDb();
  const row = db
    .prepare(`SELECT ${SELECT_COLS} FROM projects WHERE project_id = ?`)
    .get(projectId) as any;
  return row ? rowToRecord(row) : undefined;
}

/** 只更新项目显示名称，不改变路径身份。 */
export function renameProject(localFingerprint: string, name: string): ProjectRecord | undefined {
  if (matchesEphemeralShowcasePath(localFingerprint) && ephemeralShowcaseProject) {
    ephemeralShowcaseProject = {
      ...ephemeralShowcaseProject,
      name,
      updatedAt: new Date().toISOString(),
    };
    return { ...ephemeralShowcaseProject };
  }
  const db = getDb();
  const existing = findProjectRowByFingerprint(db, localFingerprint);
  if (!existing) return undefined;
  db.prepare(
    "UPDATE projects SET project_name = ?, updated_at = datetime('now') WHERE project_id = ?",
  ).run(name, existing.project_id);
  return getProjectById(existing.project_id);
}

/** 软归档已删除项目，保留身份和运行历史，便于从回收站恢复。 */
export function archiveProject(localFingerprint: string): boolean {
  if (matchesEphemeralShowcasePath(localFingerprint)) {
    clearEphemeralShowcaseProject();
    return true;
  }
  const db = getDb();
  const canonical = normalizeProjectRegistryPath(localFingerprint);
  if (isWindowsDrivePath(canonical)) {
    const result = db
      .prepare(
        "UPDATE projects SET deleted_at = datetime('now'), updated_at = datetime('now') WHERE lower(local_fingerprint) = lower(?) AND deleted_at IS NULL",
      )
      .run(canonical);
    return result.changes > 0;
  }
  const result = db
    .prepare(
      "UPDATE projects SET deleted_at = datetime('now'), updated_at = datetime('now') WHERE local_fingerprint = ? AND deleted_at IS NULL",
    )
    .run(canonical);
  return result.changes > 0;
}

/** project.yaml 已成功补写持久项目编号后，关闭该记录的一次性兼容窗口。 */
export function completeProjectIdentityBackfill(
  localFingerprint: string,
  projectId: string,
): boolean {
  if (projectId === SHOWCASE_SANDBOX_PROJECT_ID || matchesEphemeralShowcasePath(localFingerprint)) {
    if (ephemeralShowcaseProject) {
      ephemeralShowcaseProject = {
        ...ephemeralShowcaseProject,
        identityBackfillPending: false,
      };
    }
    return false;
  }
  const db = getDb();
  const row = db
    .prepare(
      `SELECT local_fingerprint FROM projects WHERE project_id = ? AND identity_backfill_pending = 1`,
    )
    .get(projectId) as { local_fingerprint: string } | undefined;
  if (!row || !sameProjectRegistryKey(row.local_fingerprint, localFingerprint)) return false;
  const result = db
    .prepare(
      "UPDATE projects SET identity_backfill_pending = 0, updated_at = datetime('now') WHERE project_id = ? AND identity_backfill_pending = 1",
    )
    .run(projectId);
  return result.changes > 0;
}

export type PurgeProjectDerivedRowsResult = {
  totalDeletedRows: number;
  deletedByTable: Record<string, number>;
};

export interface PurgeProjectDerivedRowsOptions {
  /** 允许显式清理 `00000` 示范书沙盒派生行（供 showcaseSandboxIpc 退出/重置清理复用）。 */
  allowShowcase?: boolean;
  /** Alias for `allowShowcase`. */
  allowShowcaseSandbox?: boolean;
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

/**
 * Cleans all per-project derived/index/runtime rows in `projects.db` for `projectId`
 * without deleting the `projects` registration row itself.
 *
 * Supports both legacy `(projectId, opts?)` and explicit `(db, projectId, opts?)` calls.
 */
export function purgeProjectDerivedRows(
  projectId: string,
  opts?: PurgeProjectDerivedRowsOptions,
): PurgeProjectDerivedRowsResult;
export function purgeProjectDerivedRows(
  db: Database.Database,
  projectId: string,
  opts?: PurgeProjectDerivedRowsOptions,
): PurgeProjectDerivedRowsResult;
export function purgeProjectDerivedRows(
  dbOrProjectId: Database.Database | string,
  projectIdOrOpts?: string | PurgeProjectDerivedRowsOptions,
  maybeOpts?: PurgeProjectDerivedRowsOptions,
): PurgeProjectDerivedRowsResult {
  const db: Database.Database = typeof dbOrProjectId === 'string' ? getDb() : dbOrProjectId;
  const projectId =
    typeof dbOrProjectId === 'string'
      ? dbOrProjectId
      : typeof projectIdOrOpts === 'string'
        ? projectIdOrOpts
        : '';
  const opts: PurgeProjectDerivedRowsOptions =
    typeof dbOrProjectId === 'string'
      ? typeof projectIdOrOpts === 'object' && projectIdOrOpts !== null
        ? projectIdOrOpts
        : {}
      : (maybeOpts ?? {});

  const normalizedId = typeof projectId === 'string' ? projectId.trim() : '';
  const allowShowcase = opts.allowShowcase === true || opts.allowShowcaseSandbox === true;
  if (!normalizedId || (normalizedId === SHOWCASE_SANDBOX_PROJECT_ID && !allowShowcase)) {
    return { totalDeletedRows: 0, deletedByTable: {} };
  }

  const deletedByTable: Record<string, number> = {};
  let totalDeletedRows = 0;

  const recordDelete = (tableName: string, changes: number) => {
    if (changes > 0) {
      deletedByTable[tableName] = (deletedByTable[tableName] ?? 0) + changes;
      totalDeletedRows += changes;
    }
  };

  const deleteByProjectId = (tableName: string, pid: string) => {
    if (!hasTableColumn(db, tableName, 'project_id')) return;
    const res = db
      .prepare(`DELETE FROM "${tableName.replace(/"/g, '""')}" WHERE project_id = ?`)
      .run(pid);
    recordDelete(tableName, res.changes);
  };

  const runInTx = db.transaction((pid: string) => {
    const deconPattern = `project:${pid}:%`;

    for (const spec of PROJECT_SCOPED_SQLITE_TABLES) {
      const { table, strategy } = spec;
      switch (strategy) {
        case 'project_id':
        case 'optional_project_id':
          deleteByProjectId(table, pid);
          break;

        case 'task_asset_refs':
          if (hasTable(db, table)) {
            if (hasTable(db, 'tasks')) {
              const res = db
                .prepare(
                  'DELETE FROM task_asset_refs WHERE task_id IN (SELECT task_id FROM tasks WHERE project_id = ?)',
                )
                .run(pid);
              recordDelete(table, res.changes);
            }
            if (hasTable(db, 'project_assets')) {
              const res = db
                .prepare(
                  'DELETE FROM task_asset_refs WHERE asset_id IN (SELECT asset_id FROM project_assets WHERE project_id = ?)',
                )
                .run(pid);
              recordDelete(table, res.changes);
            }
          }
          break;

        case 'setting_link_document':
          if (hasTable(db, table)) {
            deleteByProjectId(table, pid);
            if (hasTable(db, 'closure_entry') && hasTableColumn(db, table, 'entry_id')) {
              const res = db
                .prepare(
                  'DELETE FROM closure_setting_link_document WHERE entry_id IN (SELECT entry_id FROM closure_entry WHERE project_id = ?)',
                )
                .run(pid);
              recordDelete(table, res.changes);
            }
          }
          break;

        case 'vector_payload':
          if (hasTable(db, table)) {
            if (hasTableColumn(db, table, 'project_id')) {
              deleteByProjectId(table, pid);
            } else {
              const hasEntryTable = hasTable(db, 'closure_entry');
              const res = hasEntryTable
                ? db
                    .prepare(
                      `DELETE FROM closure_vector_payload
                       WHERE (entry_id IS NOT NULL AND entry_id IN (SELECT entry_id FROM closure_entry WHERE project_id = ?))
                          OR (CASE WHEN json_valid(binding_json) THEN json_extract(binding_json, '$.work.registryId') END) = ?
                          OR (CASE WHEN json_valid(source_json) THEN json_extract(source_json, '$.work.registryId') END) = ?`,
                    )
                    .run(pid, pid, pid)
                : db
                    .prepare(
                      `DELETE FROM closure_vector_payload
                       WHERE (CASE WHEN json_valid(binding_json) THEN json_extract(binding_json, '$.work.registryId') END) = ?
                          OR (CASE WHEN json_valid(source_json) THEN json_extract(source_json, '$.work.registryId') END) = ?`,
                    )
                    .run(pid, pid);
              recordDelete(table, res.changes);
            }
          }
          break;

        case 'entry_vec':
          if (hasTable(db, table)) {
            try {
              const res = db.prepare('DELETE FROM entry_vec WHERE project_id = ?').run(pid);
              recordDelete(table, res.changes);
            } catch {
              // sqlite-vec virtual table may not be loaded in pure unit-test environments.
            }
          }
          break;

        case 'decon_job_child':
          if (
            hasTable(db, 'closure_decon_job') &&
            hasTableColumn(db, 'closure_decon_job', 'material_ref') &&
            hasTableColumn(db, table, 'job_id')
          ) {
            const res = db
              .prepare(
                `DELETE FROM "${table.replace(/"/g, '""')}" WHERE job_id IN (SELECT job_id FROM closure_decon_job WHERE material_ref LIKE ?)`,
              )
              .run(deconPattern);
            recordDelete(table, res.changes);
          }
          break;

        case 'decon_material_ref':
          if (hasTableColumn(db, table, 'material_ref')) {
            const res = db
              .prepare(`DELETE FROM "${table.replace(/"/g, '""')}" WHERE material_ref LIKE ?`)
              .run(deconPattern);
            recordDelete(table, res.changes);
          }
          break;

        case 'craft_distill_material':
          if (hasTableColumn(db, table, 'material_id') && hasTable(db, 'closure_material')) {
            const res = db
              .prepare(
                'DELETE FROM closure_craft_distill WHERE material_id IN (SELECT material_id FROM closure_material WHERE project_id = ?)',
              )
              .run(pid);
            recordDelete(table, res.changes);
          }
          break;

        case 'source_observation':
          if (hasTable(db, table)) {
            if (hasTableColumn(db, table, 'project_id')) {
              deleteByProjectId(table, pid);
            }
            if (hasTableColumn(db, table, 'registry_id')) {
              const obsRes = hasTableColumn(db, table, 'namespace')
                ? db
                    .prepare(
                      "DELETE FROM closure_source_observation WHERE namespace = 'project' AND registry_id = ?",
                    )
                    .run(pid)
                : db
                    .prepare('DELETE FROM closure_source_observation WHERE registry_id = ?')
                    .run(pid);
              recordDelete(table, obsRes.changes);
            }
          }
          break;

        case 'nwm_generation_child':
          if (
            hasTableColumn(db, table, 'generation_id') &&
            hasTable(db, 'closure_sdk_nwm_generation')
          ) {
            const res = db
              .prepare(
                `DELETE FROM "${table.replace(/"/g, '""')}" WHERE generation_id IN (SELECT id FROM closure_sdk_nwm_generation WHERE project_id = ?)`,
              )
              .run(pid);
            recordDelete(table, res.changes);
          }
          break;
      }
    }
  });

  runInTx(normalizedId);
  return { totalDeletedRows, deletedByTable };
}

/** 永久清理从未暴露给用户的注册记录，仅用于回滚失败的复制。 */
export function purgeProject(localFingerprint: string): boolean {
  if (matchesEphemeralShowcasePath(localFingerprint)) {
    clearEphemeralShowcaseProject();
    return true;
  }
  const db = getDb();
  const project = getProject(localFingerprint);
  if (!project) return false;

  const remove = db.transaction((projectId: string) => {
    purgeProjectDerivedRows(db, projectId);
    db.prepare('DELETE FROM projects WHERE project_id = ?').run(projectId);
  });
  remove(project.projectId);
  return true;
}

/** Bump last-opened time (and optionally cover image) for ordering. No-op if unknown. */
export function touchProject(input: { localFingerprint: string; coverImage?: string }): void {
  if (matchesEphemeralShowcasePath(input.localFingerprint) && ephemeralShowcaseProject) {
    const now = new Date().toISOString();
    ephemeralShowcaseProject = {
      ...ephemeralShowcaseProject,
      lastOpenedAt: now,
      ...(input.coverImage !== undefined ? { coverImage: input.coverImage } : {}),
    };
    return;
  }
  const db = getDb();
  const existing = findProjectRowByFingerprint(db, input.localFingerprint);
  if (!existing) return;
  const now = new Date().toISOString();
  if (input.coverImage !== undefined) {
    db.prepare('UPDATE projects SET last_opened_at = ?, cover_image = ? WHERE project_id = ?').run(
      now,
      input.coverImage,
      existing.project_id,
    );
  } else {
    db.prepare('UPDATE projects SET last_opened_at = ? WHERE project_id = ?').run(
      now,
      existing.project_id,
    );
  }
}

bindProjectExecutionPolicyPorts({
  showcaseProjectId: SHOWCASE_SANDBOX_PROJECT_ID,
  isDbOpen,
  getEphemeralShowcasePath: () => getEphemeralShowcaseProject()?.path,
  getProject,
  listProjects,
});
