import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import { openManagedSqliteDatabase } from './index';
import { getProject } from './projectRepository';

export const WORKSPACE_SQLITE_FILENAME = 'workspace.sqlite';
export const LEGACY_PROJECT_SQLITE_FILENAME = 'project.sqlite';
export const WORKSPACE_SQLITE_SCHEMA_VERSION = 1;
export const WORKSPACE_CONSOLIDATION_MARKER = 'workspace-sqlite-consolidation-v1';
const INQUIRY_CONSOLIDATED_USER_VERSION = 22;
const SHOWCASE_SANDBOX_PROJECT_ID = '00000';

export type WorkspaceConsolidationSourceKind = 'project' | 'hindsight' | 'inquiry';

export interface WorkspaceConsolidationSourceDescriptor {
  readonly kind: WorkspaceConsolidationSourceKind;
  readonly relPath: string;
  readonly tablePrefixOnCollision: string;
}

export const DEFAULT_WORKSPACE_CONSOLIDATION_SOURCES: readonly WorkspaceConsolidationSourceDescriptor[] =
  Object.freeze([
    {
      kind: 'project',
      relPath: LEGACY_PROJECT_SQLITE_FILENAME,
      tablePrefixOnCollision: 'project_',
    },
    { kind: 'hindsight', relPath: 'hindsight.sqlite', tablePrefixOnCollision: 'hindsight_' },
    {
      kind: 'inquiry',
      relPath: path.posix.join('inquiry', 'inquiry.sqlite'),
      tablePrefixOnCollision: 'inquiry_',
    },
  ]);

export type WorkspaceConsolidationStatus =
  'skipped-sandbox' | 'no-source-dbs' | 'already-consolidated' | 'dry-run' | 'consolidated';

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
  readonly retiredLegacyFiles?: readonly string[];
}

export interface ConsolidateWorkspaceSqliteOptions {
  readonly isSandbox?: boolean;
  readonly projectId?: string;
  readonly nowMs?: () => number;
  readonly runWithProjectLock?: <T>(projectDir: string, fn: () => Promise<T> | T) => Promise<T>;
  readonly sources?: readonly WorkspaceConsolidationSourceKind[];
  readonly dryRun?: boolean;
  readonly retireLegacyAfterVerify?: boolean;
  readonly beforeConsolidate?: (projectDir: string) => void;
}

const FTS_SHADOW_SUFFIX_RE = /_(?:data|idx|content|docsize|config)$/i;
const consolidationPreCloseHooks = new Set<(projectDir: string) => void>();

export function registerConsolidationPreCloseHook(hook: (projectDir: string) => void): () => void {
  consolidationPreCloseHooks.add(hook);
  return () => {
    consolidationPreCloseHooks.delete(hook);
  };
}

function invokeConsolidationPreCloseHooks(projectDir: string): void {
  for (const hook of [...consolidationPreCloseHooks]) {
    try {
      hook(projectDir);
    } catch {
      /* best-effort pre-close */
    }
  }
}

function resolveConsolidationProjectId(projectDir: string, explicitId?: string): string {
  const trimmed = explicitId?.trim();
  if (trimmed) return trimmed;
  const resolved = path.resolve(projectDir.trim());
  try {
    const regId = getProject(resolved)?.projectId?.trim();
    if (regId) return regId;
  } catch {
    /* isolated unit test */
  }
  return path.basename(resolved) || 'default';
}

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
  if (options?.isSandbox === true || options?.projectId?.trim() === SHOWCASE_SANDBOX_PROJECT_ID)
    return true;
  const resolved = path.resolve(projectDir);
  if (path.basename(resolved) === SHOWCASE_SANDBOX_PROJECT_ID) return true;
  try {
    return (
      resolveConsolidationProjectId(resolved, options?.projectId) === SHOWCASE_SANDBOX_PROJECT_ID
    );
  } catch {
    return false;
  }
}

const quoteIdent = (name: string): string => `"${name.replace(/"/g, '""')}"`;
const quoteSqlString = (value: string): string => `'${value.replace(/'/g, "''")}'`;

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

function sha256FileSync(filePath: string): string {
  // sync-fs-allow: sqlite-consolidation-backup-verify
  const bytes = readFileSync(filePath);
  return createHash('sha256').update(bytes).digest('hex');
}

function copyAndVerifyBackupFile(
  srcAbsPath: string,
  destAbsPath: string,
  requireNonEmpty: boolean,
): void {
  copyFileSync(srcAbsPath, destAbsPath); // sync-fs-allow: sqlite-consolidation-backup-verify
  const srcStat = statSync(srcAbsPath); // sync-fs-allow: sqlite-consolidation-backup-verify
  const destStat = statSync(destAbsPath); // sync-fs-allow: sqlite-consolidation-backup-verify
  if (
    !destStat.isFile() ||
    (requireNonEmpty && destStat.size <= 0) ||
    destStat.size !== srcStat.size
  ) {
    throw new Error(`workspace-consolidation/backup-size-mismatch:${destAbsPath}`);
  }
  if (sha256FileSync(srcAbsPath) !== sha256FileSync(destAbsPath)) {
    throw new Error(`workspace-consolidation/backup-sha256-mismatch:${destAbsPath}`);
  }
}

function backupLegacySourceFile(backupDir: string, srcAbsPath: string, relPath: string): string {
  const destAbsPath = path.join(backupDir, ...relPath.split('/'));
  mkdirSync(path.dirname(destAbsPath), { recursive: true });
  copyAndVerifyBackupFile(srcAbsPath, destAbsPath, true);
  for (const suffix of ['-wal', '-shm']) {
    const sidecar = `${srcAbsPath}${suffix}`;
    if (existsSync(sidecar)) {
      copyAndVerifyBackupFile(sidecar, `${destAbsPath}${suffix}`, false);
    }
  }
  return destAbsPath;
}

function retireVerifiedLegacyFiles(sources: ReadonlyArray<{ absPath: string }>): string[] {
  const retired: string[] = [];
  for (const item of sources) {
    for (const candidate of [item.absPath, `${item.absPath}-wal`, `${item.absPath}-shm`]) {
      // sync-fs-allow: sqlite-consolidation-retire-verified-legacy
      if (!existsSync(candidate)) continue;
      // sync-fs-allow: sqlite-consolidation-retire-verified-legacy
      rmSync(candidate, { force: true });
      retired.push(candidate);
    }
  }
  return retired;
}

function makeCreateTableIfNotExists(sql: string, targetName: string): string {
  return sql.replace(
    /^CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:"[^"]+"|`[^`]+`|\[[^\]]+\]|[^\s(]+)/i,
    `CREATE TABLE IF NOT EXISTS ${quoteIdent(targetName)}`,
  );
}
const makeCreateVirtualTableIfNotExists = (sql: string): string =>
  sql.replace(
    /^CREATE\s+VIRTUAL\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?/i,
    'CREATE VIRTUAL TABLE IF NOT EXISTS ',
  );
const makeCreateIndexIfNotExists = (sql: string): string =>
  sql.replace(
    /^CREATE\s+(UNIQUE\s+)?INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?/i,
    (_m, u?: string) => `CREATE ${u ?? ''}INDEX IF NOT EXISTS `,
  );
const makeCreateTriggerIfNotExists = (sql: string): string =>
  sql.replace(/^CREATE\s+TRIGGER\s+(?:IF\s+NOT\s+EXISTS\s+)?/i, 'CREATE TRIGGER IF NOT EXISTS ');

const openReadonlyProbe = (dbPath: string): Database.Database =>
  openManagedSqliteDatabase(dbPath, {
    readonly: true,
    fileMustExist: true,
    queryOnly: true,
    enforceForeignKeys: false,
    trackForShutdown: false,
  });

function readConsolidatedManifestSummaries(
  db: Database.Database,
): WorkspaceConsolidatedSourceSummary[] {
  const recorded = db
    .prepare(
      'SELECT source_kind, source_rel_path, migrated_tables_json, rows_copied, backup_path FROM workspace_source_manifest',
    )
    .all() as Array<{
    source_kind: WorkspaceConsolidationSourceKind;
    source_rel_path: string;
    migrated_tables_json: string;
    rows_copied: number;
    backup_path: string;
  }>;
  return recorded.map((r) => ({
    kind: r.source_kind,
    relPath: r.source_rel_path,
    migratedTables: JSON.parse(r.migrated_tables_json) as string[],
    totalRowsCopied: r.rows_copied,
    backupPath: r.backup_path || undefined,
  }));
}

function summarizeResults(
  status: WorkspaceConsolidationStatus,
  workspaceDbPath: string,
  sources: readonly WorkspaceConsolidatedSourceSummary[],
  extra?: { backupDir?: string; retiredLegacyFiles?: readonly string[] },
): WorkspaceConsolidationResult {
  return {
    status,
    workspaceDbPath,
    sources,
    totalTablesCopied: sources.reduce((acc, s) => acc + s.migratedTables.length, 0),
    totalRowsCopied: sources.reduce((acc, s) => acc + s.totalRowsCopied, 0),
    ...extra,
  };
}

function runDryRunInspection(
  workspaceDbPath: string,
  presentSources: Array<{ desc: WorkspaceConsolidationSourceDescriptor; absPath: string }>,
): WorkspaceConsolidationResult {
  const summaries: WorkspaceConsolidatedSourceSummary[] = [];
  for (const item of presentSources) {
    let ro: Database.Database | null = null;
    try {
      ro = openReadonlyProbe(item.absPath);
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
    } finally {
      try {
        ro?.close();
      } catch {
        /* noop */
      }
    }
  }
  return summarizeResults('dry-run', workspaceDbPath, summaries);
}

function runConsolidationUnlocked(
  resolvedProjectDir: string,
  projectId: string,
  nowMs: number,
  selectedSources: readonly WorkspaceConsolidationSourceDescriptor[],
  dryRun: boolean,
  retireLegacyAfterVerify: boolean,
  beforeConsolidate?: (projectDir: string) => void,
): WorkspaceConsolidationResult {
  const workspaceDbPath = resolveWorkspaceSqlitePath(resolvedProjectDir);
  const presentSources = selectedSources
    .map((desc) => ({
      desc,
      absPath: path.join(resolvedProjectDir, WORKSPACE_DIRECTORY_NAME, ...desc.relPath.split('/')),
    }))
    .filter((entry) => existsSync(entry.absPath));

  if (presentSources.length === 0) {
    // sync-fs-allow: sqlite-consolidation-idempotency-probe
    if (existsSync(workspaceDbPath)) {
      let probe: Database.Database | null = null;
      try {
        probe = openReadonlyProbe(workspaceDbPath);
        if (hasWorkspaceConsolidationMarker(probe)) {
          return summarizeResults(
            'already-consolidated',
            workspaceDbPath,
            readConsolidatedManifestSummaries(probe),
          );
        }
      } catch {
        /* fall through */
      } finally {
        try {
          probe?.close();
        } catch {
          /* noop */
        }
      }
    }
    return summarizeResults('no-source-dbs', workspaceDbPath, []);
  }

  if (dryRun) return runDryRunInspection(workspaceDbPath, presentSources);

  // Close all in-flight handles for this project BEFORE inspecting/backing up/attaching legacy DBs.
  invokeConsolidationPreCloseHooks(resolvedProjectDir);
  beforeConsolidate?.(resolvedProjectDir);

  if (existsSync(workspaceDbPath)) {
    let existingProbe: Database.Database | null = null;
    try {
      existingProbe = openReadonlyProbe(workspaceDbPath);
      if (hasWorkspaceConsolidationMarker(existingProbe)) {
        const summaries = readConsolidatedManifestSummaries(existingProbe);
        const recordedKinds = new Set(summaries.map((r) => r.kind));
        if (presentSources.every((s) => recordedKinds.has(s.desc.kind))) {
          const integrity = String(
            existingProbe.pragma('integrity_check', { simple: true }) ?? '',
          ).toLowerCase();
          existingProbe.close();
          existingProbe = null;
          const retiredLegacyFiles =
            retireLegacyAfterVerify &&
            integrity === 'ok' &&
            summaries.every((s) => s.backupPath && existsSync(s.backupPath)) // sync-fs-allow: sqlite-consolidation-backup-verify
              ? retireVerifiedLegacyFiles(presentSources)
              : undefined;
          return summarizeResults('already-consolidated', workspaceDbPath, summaries, {
            ...(retiredLegacyFiles ? { retiredLegacyFiles } : {}),
          });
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

  // Backup-before-migrate: copy every present source DB + WAL/SHM sidecars and verify size + SHA-256.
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
  const summaries: WorkspaceConsolidatedSourceSummary[] = [];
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

    for (const item of presentSources) {
      const srcStat = statSync(item.absPath);
      if (
        targetDb
          .prepare('SELECT 1 FROM workspace_source_manifest WHERE source_kind = ? LIMIT 1')
          .get(item.desc.kind)
      ) {
        continue;
      }

      let roSource: Database.Database | null = null;
      let catalog: ReturnType<typeof listCopyableTables>;
      let srcUserVersion = 0;
      try {
        roSource = openReadonlyProbe(item.absPath);
        catalog = listCopyableTables(roSource);
        srcUserVersion = Number(roSource.pragma('user_version', { simple: true }) ?? 0);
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
        const copiedPairs: Array<{ sourceName: string; targetName: string }> = [];
        let sourceRows = 0;
        const renamedMap = new Map<string, string>();

        targetDb.pragma('foreign_keys = OFF');
        try {
          targetDb.transaction(() => {
            for (const tbl of catalog.regularTables) {
              if (!tbl.sql) continue;
              const targetTableName = existingTargetTables.has(tbl.name)
                ? `${item.desc.tablePrefixOnCollision}${tbl.name}`
                : tbl.name;
              targetDb!.exec(makeCreateTableIfNotExists(tbl.sql, targetTableName));
              existingTargetTables.add(targetTableName);
              renamedMap.set(tbl.name, targetTableName);

              const cols = (
                targetDb!.pragma(
                  `${quoteIdent(alias)}.table_info(${quoteIdent(tbl.name)})`,
                ) as Array<{ name: string }>
              ).map((c) => quoteIdent(c.name));
              if (cols.length > 0) {
                const colList = cols.join(', ');
                sourceRows += targetDb!
                  .prepare(
                    `INSERT OR IGNORE INTO main.${quoteIdent(targetTableName)} (${colList})
                     SELECT ${colList} FROM ${quoteIdent(alias)}.${quoteIdent(tbl.name)}`,
                  )
                  .run().changes;
              }
              migratedTables.push(targetTableName);
              copiedPairs.push({ sourceName: tbl.name, targetName: targetTableName });
            }

            for (const fts of catalog.virtualFtsTables) {
              if (!fts.sql || existingTargetTables.has(fts.name)) continue;
              targetDb!.exec(makeCreateVirtualTableIfNotExists(fts.sql));
              existingTargetTables.add(fts.name);
              try {
                targetDb!.exec(
                  `INSERT INTO ${quoteIdent(fts.name)}(${quoteIdent(fts.name)}) VALUES('rebuild')`,
                );
              } catch {
                /* best-effort FTS5 rebuild */
              }
            }
            for (const idx of catalog.indexes) {
              if (!idx.sql || renamedMap.get(idx.tbl_name) !== idx.tbl_name) continue;
              try {
                targetDb!.exec(makeCreateIndexIfNotExists(idx.sql));
              } catch {
                /* skip collision */
              }
            }
            for (const trg of catalog.triggers) {
              if (!trg.sql || renamedMap.get(trg.tbl_name) !== trg.tbl_name) continue;
              try {
                targetDb!.exec(makeCreateTriggerIfNotExists(trg.sql));
              } catch {
                /* skip collision */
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
          })();
        } finally {
          targetDb.pragma('foreign_keys = ON');
        }

        for (const pair of copiedPairs) {
          const srcCnt = Number(
            (
              targetDb
                .prepare(
                  `SELECT COUNT(*) AS cnt FROM ${quoteIdent(alias)}.${quoteIdent(pair.sourceName)}`,
                )
                .get() as { cnt: number }
            )?.cnt ?? 0,
          );
          const tgtCnt = Number(
            (
              targetDb
                .prepare(`SELECT COUNT(*) AS cnt FROM main.${quoteIdent(pair.targetName)}`)
                .get() as { cnt: number }
            )?.cnt ?? 0,
          );
          if (tgtCnt < srcCnt) {
            throw new Error(
              `workspace-consolidation/row-count-mismatch:${item.desc.kind}:${pair.sourceName}:${tgtCnt}<${srcCnt}`,
            );
          }
        }

        if (item.desc.kind === 'inquiry') {
          const curUv = Number(targetDb.pragma('user_version', { simple: true }) ?? 0);
          targetDb.pragma(
            `user_version = ${Math.max(curUv, srcUserVersion, INQUIRY_CONSOLIDATED_USER_VERSION)}`,
          );
        }

        summaries.push({
          kind: item.desc.kind,
          relPath: item.desc.relPath,
          migratedTables,
          totalRowsCopied: sourceRows,
          backupPath: backupsByKind.get(item.desc.kind),
        });
      } finally {
        try {
          targetDb.exec(`DETACH DATABASE ${quoteIdent(alias)}`);
        } catch {
          /* cleanup */
        }
      }
    }

    const integrity = String(
      targetDb.pragma('integrity_check', { simple: true }) ?? '',
    ).toLowerCase();
    if (integrity !== 'ok') {
      throw new Error(`workspace-consolidation/integrity-check-failed:${integrity}`);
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
      /* best-effort WAL fold */
    }
  } finally {
    try {
      targetDb?.close();
    } catch {
      /* noop */
    }
  }

  const retiredLegacyFiles = retireLegacyAfterVerify
    ? retireVerifiedLegacyFiles(presentSources)
    : [];
  return summarizeResults('consolidated', workspaceDbPath, summaries, {
    backupDir,
    retiredLegacyFiles,
  });
}

/** Synchronous anti-race consolidation triggered on first writable open when legacy DBs exist without `workspace.sqlite`. */
export function consolidateProjectDerivedDbsSyncIfNeeded(
  projectDir: string,
  options: Pick<
    ConsolidateWorkspaceSqliteOptions,
    'isSandbox' | 'projectId' | 'nowMs' | 'retireLegacyAfterVerify'
  > = {},
): WorkspaceConsolidationResult | null {
  const resolvedProjectDir = path.resolve(projectDir.trim());
  if (isSandboxDirectory(resolvedProjectDir, options)) return null;
  // sync-fs-allow: sqlite-consolidation-sync-guard
  if (existsSync(resolveWorkspaceSqlitePath(resolvedProjectDir))) return null;
  const hasAnyLegacy = DEFAULT_WORKSPACE_CONSOLIDATION_SOURCES.some((desc) =>
    // sync-fs-allow: sqlite-consolidation-sync-guard
    existsSync(path.join(resolvedProjectDir, WORKSPACE_DIRECTORY_NAME, ...desc.relPath.split('/'))),
  );
  if (!hasAnyLegacy) return null;
  return runConsolidationUnlocked(
    resolvedProjectDir,
    resolveConsolidationProjectId(resolvedProjectDir, options.projectId),
    options.nowMs ? options.nowMs() : Date.now(),
    DEFAULT_WORKSPACE_CONSOLIDATION_SOURCES,
    false,
    options.retireLegacyAfterVerify !== false,
  );
}

/**
 * Backup-safe, idempotent consolidation of per-project legacy SQLite DBs into `.closure/workspace.sqlite`,
 * with SHA-256 backup verification, per-table row-count + `PRAGMA integrity_check = 'ok'`, and legacy retirement.
 */
export async function consolidateProjectDerivedDbsToWorkspaceSqlite(
  projectDir: string,
  options: ConsolidateWorkspaceSqliteOptions = {},
): Promise<WorkspaceConsolidationResult> {
  const resolvedProjectDir = path.resolve(projectDir.trim());
  const workspaceDbPath = resolveWorkspaceSqlitePath(resolvedProjectDir);
  if (isSandboxDirectory(resolvedProjectDir, options)) {
    return summarizeResults('skipped-sandbox', workspaceDbPath, []);
  }
  const requestedKinds = options.sources ? new Set(options.sources) : null;
  const selectedSources = requestedKinds
    ? DEFAULT_WORKSPACE_CONSOLIDATION_SOURCES.filter((s) => requestedKinds.has(s.kind))
    : DEFAULT_WORKSPACE_CONSOLIDATION_SOURCES;
  const nowMs = options.nowMs ? options.nowMs() : Date.now();
  const projectId = resolveConsolidationProjectId(resolvedProjectDir, options.projectId);
  const dryRun = options.dryRun === true;
  const exec = () =>
    runConsolidationUnlocked(
      resolvedProjectDir,
      projectId,
      nowMs,
      selectedSources,
      dryRun,
      options.retireLegacyAfterVerify !== false,
      options.beforeConsolidate,
    );
  return !dryRun && typeof options.runWithProjectLock === 'function'
    ? options.runWithProjectLock(resolvedProjectDir, exec)
    : exec();
}
