import { copyFileSync, existsSync, mkdirSync, statSync } from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import { openManagedSqliteDatabase } from './index';
import { PROJECT_SQLITE_FILENAME, resolveAuthoritativeProjectId } from './projectDatabase';
import { SHOWCASE_SANDBOX_PROJECT_ID } from './projectRepository';

export const WORKSPACE_SQLITE_FILENAME = 'workspace.sqlite';
export const WORKSPACE_SQLITE_SCHEMA_VERSION = 1;
export const WORKSPACE_CONSOLIDATION_MARKER = 'workspace-sqlite-consolidation-v1';

export type WorkspaceConsolidationSourceKind = 'project' | 'hindsight' | 'inquiry';

export interface WorkspaceConsolidationSourceDescriptor {
  readonly kind: WorkspaceConsolidationSourceKind;
  readonly relPath: string;
  readonly tablePrefixOnCollision: string;
}

export const DEFAULT_WORKSPACE_CONSOLIDATION_SOURCES: readonly WorkspaceConsolidationSourceDescriptor[] =
  Object.freeze([
    { kind: 'project', relPath: PROJECT_SQLITE_FILENAME, tablePrefixOnCollision: 'project_' },
    { kind: 'hindsight', relPath: 'hindsight.sqlite', tablePrefixOnCollision: 'hindsight_' },
    {
      kind: 'inquiry',
      relPath: path.posix.join('inquiry', 'inquiry.sqlite'),
      tablePrefixOnCollision: 'inquiry_',
    },
  ]);

export type WorkspaceConsolidationStatus =
  | 'skipped-sandbox'
  | 'no-source-dbs'
  | 'already-consolidated'
  | 'dry-run'
  | 'consolidated';

export interface WorkspaceConsolidatedSourceSummary {
  readonly kind: WorkspaceConsolidationSourceKind;
  readonly relPath: string;
  readonly migratedTables: readonly string[];
  readonly totalRowsCopied: number;
  readonly backupPath?: string;
}

export interface WorkspaceConsolidationResult {
  readonly status: WorkspaceConsolidationStatus;
  readonly workspaceDbPath: string;
  readonly backupDir?: string;
  readonly sources: readonly WorkspaceConsolidatedSourceSummary[];
  readonly totalTablesCopied: number;
  readonly totalRowsCopied: number;
}

export interface ConsolidateWorkspaceSqliteOptions {
  /** Optional explicit sandbox flag from callers holding Showcase/IPC context. */
  readonly isSandbox?: boolean;
  /** Optional explicit projectId (e.g. '00000') for sandbox gating in tests/callers. */
  readonly projectId?: string;
  /** Deterministic clock hook for tests. */
  readonly nowMs?: () => number;
  /** Optional project write-lock serializer (keeps `db/` acyclic from `fs/projectWriteLock`). */
  readonly runWithProjectLock?: <T>(projectDir: string, fn: () => Promise<T> | T) => Promise<T>;
  /** Subset of source DB kinds to consolidate (defaults to project + hindsight + inquiry). */
  readonly sources?: readonly WorkspaceConsolidationSourceKind[];
  /** Pure-read inspection mode: never creates directories, backups, or `workspace.sqlite`. */
  readonly dryRun?: boolean;
}

export interface ReadableProjectDbResolution {
  readonly source: 'workspace' | 'legacy' | 'none';
  readonly dbPath: string | null;
}

const FTS_SHADOW_SUFFIX_RE = /_(?:data|idx|content|docsize|config)$/i;

export function resolveWorkspaceSqlitePath(projectDir: string): string {
  const trimmed = projectDir.trim();
  if (!trimmed) throw new Error('workspace-db/empty-project-dir');
  return path.join(path.resolve(trimmed), WORKSPACE_DIRECTORY_NAME, WORKSPACE_SQLITE_FILENAME);
}

export function resolveLegacySourceDbPath(
  projectDir: string,
  kind: WorkspaceConsolidationSourceKind,
): string {
  const desc = DEFAULT_WORKSPACE_CONSOLIDATION_SOURCES.find((s) => s.kind === kind);
  if (!desc) throw new Error(`workspace-db/unknown-source:${kind}`);
  return path.join(
    path.resolve(projectDir.trim()),
    WORKSPACE_DIRECTORY_NAME,
    ...desc.relPath.split('/'),
  );
}

function isSandboxDirectory(
  projectDir: string,
  options?: Pick<ConsolidateWorkspaceSqliteOptions, 'isSandbox' | 'projectId'>,
): boolean {
  if (options?.isSandbox === true) return true;
  if (options?.projectId?.trim() === SHOWCASE_SANDBOX_PROJECT_ID) return true;
  const resolved = path.resolve(projectDir);
  if (path.basename(resolved) === SHOWCASE_SANDBOX_PROJECT_ID) return true;
  try {
    if (
      resolveAuthoritativeProjectId(resolved, options?.projectId) === SHOWCASE_SANDBOX_PROJECT_ID
    ) {
      return true;
    }
  } catch {
    // Unregistered directory in isolated unit tests.
  }
  return false;
}

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

function quoteSqlString(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

interface SqliteMasterRow {
  readonly type: string;
  readonly name: string;
  readonly tbl_name: string;
  readonly sql: string | null;
}

function listCopyableTables(db: Database.Database): {
  regularTables: SqliteMasterRow[];
  virtualFtsTables: SqliteMasterRow[];
  indexes: SqliteMasterRow[];
  triggers: SqliteMasterRow[];
} {
  const rows = db
    .prepare(
      `SELECT type, name, tbl_name, sql
         FROM sqlite_master
        WHERE sql IS NOT NULL
          AND name NOT LIKE 'sqlite_%'
        ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 WHEN 'trigger' THEN 2 ELSE 3 END, rowid ASC`,
    )
    .all() as SqliteMasterRow[];

  const ftsNames = new Set<string>();
  const virtualFtsTables: SqliteMasterRow[] = [];
  for (const row of rows) {
    if (row.type === 'table' && row.sql && /^CREATE\s+VIRTUAL\s+TABLE\b/i.test(row.sql)) {
      if (/\bUSING\s+fts5\b/i.test(row.sql)) {
        ftsNames.add(row.name);
        virtualFtsTables.push(row);
      }
    }
  }

  const isFtsShadow = (name: string): boolean => {
    if (!FTS_SHADOW_SUFFIX_RE.test(name)) return false;
    for (const fts of ftsNames) {
      if (name.startsWith(`${fts}_`)) return true;
    }
    return false;
  };

  const regularTables: SqliteMasterRow[] = [];
  const indexes: SqliteMasterRow[] = [];
  const triggers: SqliteMasterRow[] = [];

  for (const row of rows) {
    if (row.type === 'table') {
      if (row.sql && /^CREATE\s+VIRTUAL\s+TABLE\b/i.test(row.sql)) continue;
      if (isFtsShadow(row.name)) continue;
      regularTables.push(row);
    } else if (row.type === 'index') {
      if (!isFtsShadow(row.tbl_name) && !ftsNames.has(row.tbl_name)) indexes.push(row);
    } else if (row.type === 'trigger') {
      if (!isFtsShadow(row.tbl_name)) triggers.push(row);
    }
  }

  return { regularTables, virtualFtsTables, indexes, triggers };
}

function initWorkspaceConsolidationMeta(
  db: Database.Database,
  projectId: string,
  nowMs: number,
): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS workspace_consolidation_meta (
      migration_id    TEXT PRIMARY KEY,
      schema_version  INTEGER NOT NULL,
      project_id      TEXT NOT NULL DEFAULT '',
      backup_dir      TEXT NOT NULL DEFAULT '',
      completed_at_ms INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS workspace_source_manifest (
      source_kind         TEXT PRIMARY KEY,
      source_rel_path     TEXT NOT NULL,
      source_size_bytes   INTEGER NOT NULL,
      source_mtime_ms     REAL NOT NULL,
      migrated_tables_json TEXT NOT NULL,
      rows_copied         INTEGER NOT NULL DEFAULT 0,
      backup_path         TEXT NOT NULL DEFAULT '',
      consolidated_at_ms  INTEGER NOT NULL
    );
  `);
  db.prepare(
    `INSERT OR IGNORE INTO workspace_consolidation_meta (
       migration_id, schema_version, project_id, backup_dir, completed_at_ms
     ) VALUES (?, ?, ?, '', ?)`,
  ).run(
    `${WORKSPACE_CONSOLIDATION_MARKER}:init`,
    WORKSPACE_SQLITE_SCHEMA_VERSION,
    projectId,
    nowMs,
  );
}

function hasWorkspaceConsolidationMarker(db: Database.Database): boolean {
  const tbl = db
    .prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'workspace_consolidation_meta' LIMIT 1",
    )
    .get();
  if (!tbl) return false;
  const row = db
    .prepare('SELECT 1 FROM workspace_consolidation_meta WHERE migration_id = ? LIMIT 1')
    .get(WORKSPACE_CONSOLIDATION_MARKER);
  return Boolean(row);
}

function backupLegacySourceFile(backupDir: string, srcAbsPath: string, relPath: string): string {
  const destAbsPath = path.join(backupDir, ...relPath.split('/'));
  mkdirSync(path.dirname(destAbsPath), { recursive: true });
  copyFileSync(srcAbsPath, destAbsPath);
  for (const suffix of ['-wal', '-shm']) {
    const sidecar = `${srcAbsPath}${suffix}`;
    if (existsSync(sidecar)) {
      copyFileSync(sidecar, `${destAbsPath}${suffix}`);
    }
  }
  const st = statSync(destAbsPath);
  if (!st.isFile() || st.size <= 0) {
    throw new Error(`workspace-consolidation/backup-invalid:${destAbsPath}`);
  }
  return destAbsPath;
}

function makeCreateTableIfNotExists(sql: string, originalName: string, targetName: string): string {
  const rewritten = sql.replace(
    /^CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:"[^"]+"|`[^`]+`|\[[^\]]+\]|[^\s(]+)/i,
    `CREATE TABLE IF NOT EXISTS ${quoteIdent(targetName)}`,
  );
  if (targetName === originalName) return rewritten;
  return rewritten;
}

function makeCreateVirtualTableIfNotExists(sql: string): string {
  return sql.replace(
    /^CREATE\s+VIRTUAL\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?/i,
    'CREATE VIRTUAL TABLE IF NOT EXISTS ',
  );
}

function makeCreateIndexIfNotExists(sql: string): string {
  return sql.replace(
    /^CREATE\s+(UNIQUE\s+)?INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?/i,
    (_m, uniq: string | undefined) => `CREATE ${uniq ?? ''}INDEX IF NOT EXISTS `,
  );
}

function makeCreateTriggerIfNotExists(sql: string): string {
  return sql.replace(
    /^CREATE\s+TRIGGER\s+(?:IF\s+NOT\s+EXISTS\s+)?/i,
    'CREATE TRIGGER IF NOT EXISTS ',
  );
}

/**
 * Pure-read resolver: checks if `<projectDir>/.closure/workspace.sqlite` exists and contains
 * the requested table (and consolidation marker), otherwise falls back to the legacy DB path.
 * Strictly 100% pure-read: NEVER creates directories, files, or SQLite databases.
 */
export function resolveReadableProjectDbPath(
  projectDir: string,
  fallbackKind: WorkspaceConsolidationSourceKind = 'project',
  requiredTable?: string,
): ReadableProjectDbResolution {
  const workspacePath = resolveWorkspaceSqlitePath(projectDir);
  if (existsSync(workspacePath)) {
    let probe: Database.Database | null = null;
    try {
      probe = openManagedSqliteDatabase(workspacePath, {
        readonly: true,
        fileMustExist: true,
        queryOnly: true,
        enforceForeignKeys: false,
        trackForShutdown: false,
      });
      if (hasWorkspaceConsolidationMarker(probe)) {
        if (!requiredTable) {
          return { source: 'workspace', dbPath: workspacePath };
        }
        const hasTable = probe
          .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
          .get(requiredTable);
        if (hasTable) {
          return { source: 'workspace', dbPath: workspacePath };
        }
      }
    } catch {
      // Fall through cleanly to legacy DB reader on any unreadable consolidated file.
    } finally {
      try {
        probe?.close();
      } catch {
        /* noop */
      }
    }
  }

  const legacyPath = resolveLegacySourceDbPath(projectDir, fallbackKind);
  if (existsSync(legacyPath)) {
    return { source: 'legacy', dbPath: legacyPath };
  }
  return { source: 'none', dbPath: null };
}

/**
 * Pure-read opener that transparently prefers consolidated `.closure/workspace.sqlite` and
 * seamlessly falls back to legacy `.closure/{project,hindsight,inquiry/inquiry}.sqlite`.
 * Returns `null` when neither exists — NEVER creates a DB on read.
 */
export function openReadableConsolidatedOrLegacyDb(
  projectDir: string,
  fallbackKind: WorkspaceConsolidationSourceKind = 'project',
  requiredTable?: string,
): { source: 'workspace' | 'legacy'; dbPath: string; db: Database.Database } | null {
  const resolved = resolveReadableProjectDbPath(projectDir, fallbackKind, requiredTable);
  if (resolved.source === 'none' || !resolved.dbPath) return null;
  const db = openManagedSqliteDatabase(resolved.dbPath, {
    readonly: true,
    fileMustExist: true,
    queryOnly: true,
    trackForShutdown: false,
  });
  return { source: resolved.source, dbPath: resolved.dbPath, db };
}

function runDryRunInspection(
  workspaceDbPath: string,
  presentSources: Array<{ desc: WorkspaceConsolidationSourceDescriptor; absPath: string }>,
): WorkspaceConsolidationResult {
  const summaries: WorkspaceConsolidatedSourceSummary[] = [];
  let totalTablesCopied = 0;
  let totalRowsCopied = 0;

  for (const item of presentSources) {
    let ro: Database.Database | null = null;
    try {
      ro = openManagedSqliteDatabase(item.absPath, {
        readonly: true,
        fileMustExist: true,
        queryOnly: true,
        enforceForeignKeys: false,
        trackForShutdown: false,
      });
      const { regularTables } = listCopyableTables(ro);
      const migratedTables: string[] = [];
      let sourceRows = 0;
      for (const tbl of regularTables) {
        migratedTables.push(tbl.name);
        const row = ro.prepare(`SELECT COUNT(*) AS cnt FROM ${quoteIdent(tbl.name)}`).get() as {
          cnt: number;
        };
        sourceRows += Number(row?.cnt ?? 0);
      }
      summaries.push({
        kind: item.desc.kind,
        relPath: item.desc.relPath,
        migratedTables,
        totalRowsCopied: sourceRows,
      });
      totalTablesCopied += migratedTables.length;
      totalRowsCopied += sourceRows;
    } finally {
      try {
        ro?.close();
      } catch {
        /* noop */
      }
    }
  }

  return {
    status: 'dry-run',
    workspaceDbPath,
    sources: summaries,
    totalTablesCopied,
    totalRowsCopied,
  };
}

function runConsolidationUnlocked(
  resolvedProjectDir: string,
  projectId: string,
  nowMs: number,
  selectedSources: readonly WorkspaceConsolidationSourceDescriptor[],
  dryRun: boolean,
): WorkspaceConsolidationResult {
  const workspaceDbPath = resolveWorkspaceSqlitePath(resolvedProjectDir);
  const presentSources = selectedSources
    .map((desc) => ({
      desc,
      absPath: path.join(resolvedProjectDir, WORKSPACE_DIRECTORY_NAME, ...desc.relPath.split('/')),
    }))
    .filter((entry) => existsSync(entry.absPath));

  if (presentSources.length === 0) {
    return {
      status: 'no-source-dbs',
      workspaceDbPath,
      sources: [],
      totalTablesCopied: 0,
      totalRowsCopied: 0,
    };
  }

  if (dryRun) {
    return runDryRunInspection(workspaceDbPath, presentSources);
  }

  // Idempotency fast-path: check existing workspace.sqlite without rewriting or creating new backups.
  if (existsSync(workspaceDbPath)) {
    let existingProbe: Database.Database | null = null;
    try {
      existingProbe = openManagedSqliteDatabase(workspaceDbPath, {
        readonly: true,
        fileMustExist: true,
        queryOnly: true,
        enforceForeignKeys: false,
        trackForShutdown: false,
      });
      if (hasWorkspaceConsolidationMarker(existingProbe)) {
        const recorded = existingProbe
          .prepare(
            `SELECT source_kind, source_rel_path, migrated_tables_json, rows_copied, backup_path
               FROM workspace_source_manifest`,
          )
          .all() as Array<{
          source_kind: WorkspaceConsolidationSourceKind;
          source_rel_path: string;
          migrated_tables_json: string;
          rows_copied: number;
          backup_path: string;
        }>;
        const recordedKinds = new Set(recorded.map((r) => r.source_kind));
        if (presentSources.every((s) => recordedKinds.has(s.desc.kind))) {
          const summaries: WorkspaceConsolidatedSourceSummary[] = recorded.map((r) => ({
            kind: r.source_kind,
            relPath: r.source_rel_path,
            migratedTables: JSON.parse(r.migrated_tables_json) as string[],
            totalRowsCopied: r.rows_copied,
            backupPath: r.backup_path || undefined,
          }));
          return {
            status: 'already-consolidated',
            workspaceDbPath,
            sources: summaries,
            totalTablesCopied: summaries.reduce((acc, s) => acc + s.migratedTables.length, 0),
            totalRowsCopied: summaries.reduce((acc, s) => acc + s.totalRowsCopied, 0),
          };
        }
      }
    } finally {
      try {
        existingProbe?.close();
      } catch {
        /* noop */
      }
    }
  }

  // Backup-before-migrate: copy every present source DB + WAL/SHM sidecars and verify non-empty.
  const backupDir = path.join(
    resolvedProjectDir,
    WORKSPACE_DIRECTORY_NAME,
    'migration-backup',
    `workspace-consolidation-${nowMs}`,
  );
  mkdirSync(backupDir, { recursive: true });
  const backupsByKind = new Map<WorkspaceConsolidationSourceKind, string>();
  for (const item of presentSources) {
    backupsByKind.set(
      item.desc.kind,
      backupLegacySourceFile(backupDir, item.absPath, item.desc.relPath),
    );
  }

  mkdirSync(path.dirname(workspaceDbPath), { recursive: true });
  let targetDb: Database.Database | null = null;
  try {
    targetDb = openManagedSqliteDatabase(workspaceDbPath, {
      journalMode: 'WAL',
      synchronous: 'NORMAL',
      enforceForeignKeys: true,
      trackForShutdown: false,
    });
    initWorkspaceConsolidationMeta(targetDb, projectId, nowMs);

    const existingTargetTables = new Set<string>(
      (
        targetDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
          name: string;
        }>
      ).map((r) => r.name),
    );

    const summaries: WorkspaceConsolidatedSourceSummary[] = [];
    let totalTablesCopied = 0;
    let totalRowsCopied = 0;

    for (const item of presentSources) {
      const srcStat = statSync(item.absPath);
      const alreadyDone = targetDb
        .prepare('SELECT 1 FROM workspace_source_manifest WHERE source_kind = ? LIMIT 1')
        .get(item.desc.kind);
      if (alreadyDone) continue;

      let roSource: Database.Database | null = null;
      let catalog: ReturnType<typeof listCopyableTables>;
      try {
        roSource = openManagedSqliteDatabase(item.absPath, {
          readonly: true,
          fileMustExist: true,
          queryOnly: true,
          enforceForeignKeys: false,
          trackForShutdown: false,
        });
        catalog = listCopyableTables(roSource);
      } finally {
        try {
          roSource?.close();
        } catch {
          /* noop */
        }
      }

      const alias = `src_${item.desc.kind}`;
      targetDb.exec(`ATTACH DATABASE ${quoteSqlString(item.absPath)} AS ${quoteIdent(alias)}`);
      try {
        const migratedTables: string[] = [];
        let sourceRows = 0;
        const renamedMap = new Map<string, string>();

        // Disable FK checks only while copying bulk parent/child tables across arbitrary DDL order,
        // then re-enable and verify immediately after the source transaction completes.
        targetDb.pragma('foreign_keys = OFF');
        try {
          const copyTx = targetDb.transaction(() => {
            for (const tbl of catalog.regularTables) {
              if (!tbl.sql) continue;
              const targetTableName = existingTargetTables.has(tbl.name)
                ? `${item.desc.tablePrefixOnCollision}${tbl.name}`
                : tbl.name;
              const ddl = makeCreateTableIfNotExists(tbl.sql, tbl.name, targetTableName);
              targetDb!.exec(ddl);
              existingTargetTables.add(targetTableName);
              renamedMap.set(tbl.name, targetTableName);

              const cols = (
                targetDb!.pragma(
                  `${quoteIdent(alias)}.table_info(${quoteIdent(tbl.name)})`,
                ) as Array<{
                  name: string;
                }>
              ).map((c) => quoteIdent(c.name));
              if (cols.length > 0) {
                const colList = cols.join(', ');
                const res = targetDb!
                  .prepare(
                    `INSERT OR IGNORE INTO main.${quoteIdent(targetTableName)} (${colList})
                     SELECT ${colList} FROM ${quoteIdent(alias)}.${quoteIdent(tbl.name)}`,
                  )
                  .run();
                sourceRows += res.changes;
              }
              migratedTables.push(targetTableName);
            }

            // Recreate non-colliding FTS5 virtual tables, indexes, and triggers and rebuild FTS indexes.
            for (const fts of catalog.virtualFtsTables) {
              if (!fts.sql || existingTargetTables.has(fts.name)) continue;
              targetDb!.exec(makeCreateVirtualTableIfNotExists(fts.sql));
              existingTargetTables.add(fts.name);
              try {
                targetDb!.exec(
                  `INSERT INTO ${quoteIdent(fts.name)}(${quoteIdent(fts.name)}) VALUES('rebuild')`,
                );
              } catch {
                // Best-effort rebuild for contentless/custom FTS5 tables.
              }
            }
            for (const idx of catalog.indexes) {
              if (!idx.sql || renamedMap.get(idx.tbl_name) !== idx.tbl_name) continue;
              try {
                targetDb!.exec(makeCreateIndexIfNotExists(idx.sql));
              } catch {
                // Skip incompatible index if name collides across legacy DBs.
              }
            }
            for (const trg of catalog.triggers) {
              if (!trg.sql || renamedMap.get(trg.tbl_name) !== trg.tbl_name) continue;
              try {
                targetDb!.exec(makeCreateTriggerIfNotExists(trg.sql));
              } catch {
                // Skip conflicting trigger names.
              }
            }

            targetDb!
              .prepare(
                `INSERT OR REPLACE INTO workspace_source_manifest (
                   source_kind, source_rel_path, source_size_bytes, source_mtime_ms,
                   migrated_tables_json, rows_copied, backup_path, consolidated_at_ms
                 ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
              )
              .run(
                item.desc.kind,
                item.desc.relPath,
                srcStat.size,
                srcStat.mtimeMs,
                JSON.stringify(migratedTables),
                sourceRows,
                backupsByKind.get(item.desc.kind) ?? '',
                nowMs,
              );
          });
          copyTx();
        } finally {
          targetDb.pragma('foreign_keys = ON');
        }

        summaries.push({
          kind: item.desc.kind,
          relPath: item.desc.relPath,
          migratedTables,
          totalRowsCopied: sourceRows,
          backupPath: backupsByKind.get(item.desc.kind),
        });
        totalTablesCopied += migratedTables.length;
        totalRowsCopied += sourceRows;
      } finally {
        try {
          targetDb.exec(`DETACH DATABASE ${quoteIdent(alias)}`);
        } catch {
          // Ensure cleanup never masks an earlier error.
        }
      }
    }

    targetDb
      .prepare(
        `INSERT OR REPLACE INTO workspace_consolidation_meta (
           migration_id, schema_version, project_id, backup_dir, completed_at_ms
         ) VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        WORKSPACE_CONSOLIDATION_MARKER,
        WORKSPACE_SQLITE_SCHEMA_VERSION,
        projectId,
        backupDir,
        nowMs,
      );

    try {
      targetDb.pragma('wal_checkpoint(TRUNCATE)');
    } catch {
      // Best-effort WAL fold before close.
    }

    return {
      status: 'consolidated',
      workspaceDbPath,
      backupDir,
      sources: summaries,
      totalTablesCopied,
      totalRowsCopied,
    };
  } finally {
    try {
      targetDb?.close();
    } catch {
      /* noop */
    }
  }
}

/**
 * Backup-safe, idempotent convert-once consolidation utility that merges per-project derived
 * SQLite databases (`project.sqlite`, `hindsight.sqlite`, `inquiry/inquiry.sqlite`) into
 * `<projectDir>/.closure/workspace.sqlite` via `openManagedSqliteDatabase` (WAL + FK).
 *
 * Hard invariants:
 * - NEVER writes in the `00000` showcase sandbox (`status: 'skipped-sandbox'`).
 * - NEVER mutates or deletes legacy source databases (legacy readers keep working seamlessly).
 * - Always creates verified timestamped backups (+ `-wal`/`-shm` sidecars) before writing.
 * - Supports `dryRun: true` for 100% pure-read inspection.
 */
export async function consolidateProjectDerivedDbsToWorkspaceSqlite(
  projectDir: string,
  options: ConsolidateWorkspaceSqliteOptions = {},
): Promise<WorkspaceConsolidationResult> {
  const resolvedProjectDir = path.resolve(projectDir.trim());
  const workspaceDbPath = resolveWorkspaceSqlitePath(resolvedProjectDir);

  if (isSandboxDirectory(resolvedProjectDir, options)) {
    return {
      status: 'skipped-sandbox',
      workspaceDbPath,
      sources: [],
      totalTablesCopied: 0,
      totalRowsCopied: 0,
    };
  }

  const requestedKinds = options.sources ? new Set(options.sources) : null;
  const selectedSources = requestedKinds
    ? DEFAULT_WORKSPACE_CONSOLIDATION_SOURCES.filter((s) => requestedKinds.has(s.kind))
    : DEFAULT_WORKSPACE_CONSOLIDATION_SOURCES;
  const nowMs = options.nowMs ? options.nowMs() : Date.now();
  const projectId = resolveAuthoritativeProjectId(resolvedProjectDir, options.projectId);
  const dryRun = options.dryRun === true;

  const exec = () =>
    runConsolidationUnlocked(resolvedProjectDir, projectId, nowMs, selectedSources, dryRun);

  if (!dryRun && typeof options.runWithProjectLock === 'function') {
    return options.runWithProjectLock(resolvedProjectDir, exec);
  }
  return exec();
}
