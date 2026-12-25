import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { rmBestEffort } from './rmBestEffort';

const TEST_HOME = vi.hoisted(
  () =>
    process.cwd() + (process.platform === 'win32' ? '\\' : '/') + 'test-tmp-projects-db-fk-purge',
);

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const withHome = { ...actual, homedir: () => TEST_HOME };
  return { ...withHome, default: withHome };
});
vi.mock('electron', () => ({
  app: { getPath: (_: string) => TEST_HOME },
}));

import {
  closeDb,
  getDb,
  isDbOpen,
  openManagedSqliteDatabase,
  PRE_FK_ORPHAN_CLEANUP_MIGRATION_ID,
  runPreFkOrphanCleanupMigration,
} from '@closure/storage-engine/db';
import {
  ensureProject,
  KNOWN_GLOBAL_SQLITE_TABLES,
  PROJECT_SCOPED_SQLITE_TABLES,
  purgeProjectDerivedRows,
  SHOWCASE_SANDBOX_PROJECT_ID,
} from '@closure/storage-engine/db/projectRepository';

let sqliteUsable = true;
try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const Database = require('better-sqlite3');
  new Database(':memory:').close();
} catch {
  sqliteUsable = false;
}

function cleanAll() {
  closeDb();
  rmBestEffort(TEST_HOME);
}

/** FTS5 & sqlite-vec internal shadow tables created automatically by virtual tables. */
function isVirtualShadowTable(name: string): boolean {
  return /^(entry_fts|closure_craft_fts|entry_vec|closure_craft_vec)_/.test(name);
}

describe.skipIf(!sqliteUsable)(
  'projects.db managed factory, pre-FK backup/orphan migration & PROJECT_SCOPED_SQLITE_TABLES (M-P0-07)',
  () => {
    afterEach(cleanAll);
    afterAll(cleanAll);

    it('openManagedSqliteDatabase enforces WAL, busy_timeout >= 5000, and asserts PRAGMA foreign_keys = ON', () => {
      const dir = path.join(TEST_HOME, 'managed-factory');
      mkdirSync(dir, { recursive: true });
      const file = path.join(dir, 'sample.db');

      const conn = openManagedSqliteDatabase(file);
      try {
        expect(String(conn.pragma('journal_mode', { simple: true })).toLowerCase()).toBe('wal');
        expect(Number(conn.pragma('busy_timeout', { simple: true }))).toBeGreaterThanOrEqual(5000);
        expect(Number(conn.pragma('foreign_keys', { simple: true }))).toBe(1);
      } finally {
        conn.close();
      }
    });

    it('creates automatic .bak backup and performs idempotent orphan cleanup before enabling PRAGMA foreign_keys = ON on legacy DB', () => {
      const dataDir = path.join(TEST_HOME, '.closure', 'data');
      const dbPath = path.join(dataDir, 'projects.db');
      mkdirSync(dataDir, { recursive: true });

      // Seed a legacy DB (PRAGMA foreign_keys = OFF) containing BOTH a valid old project AND orphan FK child rows
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const Database = require('better-sqlite3');
      const legacy = new Database(dbPath);
      legacy.pragma('foreign_keys = OFF');
      legacy.exec(`
      CREATE TABLE projects (
        project_id TEXT PRIMARY KEY,
        project_name TEXT NOT NULL,
        project_type TEXT NOT NULL,
        local_fingerprint TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE TABLE tasks (
        task_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(project_id),
        target_id TEXT,
        task_type TEXT NOT NULL,
        name TEXT NOT NULL,
        description TEXT NOT NULL,
        input_text TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE TABLE task_asset_refs (
        task_id TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE CASCADE,
        asset_id TEXT NOT NULL,
        PRIMARY KEY (task_id, asset_id)
      );
      CREATE TABLE project_assets (
        asset_id TEXT NOT NULL,
        project_id TEXT NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,
        asset_type TEXT NOT NULL,
        asset_name TEXT NOT NULL,
        asset_status TEXT NOT NULL,
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (project_id, asset_id)
      );

      INSERT INTO projects (project_id, project_name, project_type, local_fingerprint)
      VALUES ('00001', '废土黎明', 'novel', '/legacy/wasteland');

      -- Valid rows for existing project 00001 (MUST be preserved!)
      INSERT INTO tasks (task_id, project_id, task_type, name, description, input_text, status)
      VALUES ('task_valid', '00001', 'write', 't', 'd', 'in', 'completed');
      INSERT INTO task_asset_refs (task_id, asset_id) VALUES ('task_valid', 'asset_valid');
      INSERT INTO project_assets (asset_id, project_id, asset_type, asset_name, asset_status)
      VALUES ('asset_valid', '00001', 'character', '林深', 'ready');

      -- Orphan rows pointing to non-existent project 99999 / missing task (MUST be cleaned!)
      INSERT INTO tasks (task_id, project_id, task_type, name, description, input_text, status)
      VALUES ('task_orphan', '99999', 'write', 'orphan', 'd', 'in', 'completed');
      INSERT INTO task_asset_refs (task_id, asset_id) VALUES ('task_orphan', 'asset_orphan');
      INSERT INTO task_asset_refs (task_id, asset_id) VALUES ('task_missing', 'asset_x');
      INSERT INTO project_assets (asset_id, project_id, asset_type, asset_name, asset_status)
      VALUES ('asset_orphan', '99999', 'character', 'ghost', 'ready');
    `);
      legacy.close();

      // First open via getDb(): auto-creates .bak backup, cleans orphans, enables PRAGMA foreign_keys = ON
      const db = getDb();
      expect(isDbOpen()).toBe(true);
      expect(Number(db.pragma('foreign_keys', { simple: true }))).toBe(1);
      expect(Number(db.pragma('busy_timeout', { simple: true }))).toBeGreaterThanOrEqual(5000);

      // Verify .bak backup exists in same directory
      const bakFiles = readdirSync(dataDir).filter(
        (f) => f.startsWith('projects.db.pre-fk-') && f.endsWith('.bak'),
      );
      expect(bakFiles).toHaveLength(1);
      expect(existsSync(path.join(dataDir, bakFiles[0]))).toBe(true);

      // Verify valid legacy project rows are 100% preserved
      expect(
        db.prepare('SELECT project_name FROM projects WHERE project_id = ?').get('00001'),
      ).toEqual({
        project_name: '废土黎明',
      });
      expect(
        db.prepare('SELECT COUNT(*) AS n FROM tasks WHERE project_id = ?').get('00001'),
      ).toEqual({ n: 1 });
      expect(
        db.prepare('SELECT COUNT(*) AS n FROM task_asset_refs WHERE task_id = ?').get('task_valid'),
      ).toEqual({ n: 1 });
      expect(
        db.prepare('SELECT COUNT(*) AS n FROM project_assets WHERE project_id = ?').get('00001'),
      ).toEqual({ n: 1 });

      // Verify orphan rows were removed & PRAGMA foreign_key_check is 100% clean
      expect(
        db.prepare('SELECT COUNT(*) AS n FROM tasks WHERE project_id = ?').get('99999'),
      ).toEqual({ n: 0 });
      expect(
        db
          .prepare('SELECT COUNT(*) AS n FROM task_asset_refs WHERE task_id != ?')
          .get('task_valid'),
      ).toEqual({ n: 0 });
      expect(
        db.prepare('SELECT COUNT(*) AS n FROM project_assets WHERE project_id = ?').get('99999'),
      ).toEqual({ n: 0 });
      expect(db.pragma('foreign_key_check')).toEqual([]);

      // Verify migration ledger recorded & second run is 100% idempotent (no second .bak)
      const ledgerRow = db
        .prepare('SELECT migration_id FROM closure_db_migrations WHERE migration_id = ?')
        .get(PRE_FK_ORPHAN_CLEANUP_MIGRATION_ID);
      expect(ledgerRow).toBeTruthy();

      const secondPass = runPreFkOrphanCleanupMigration(db, {
        dbFilePath: dbPath,
        existedBeforeOpen: true,
      });
      expect(secondPass.alreadyApplied).toBe(true);
      expect(secondPass.totalRemoved).toBe(0);

      closeDb();
      expect(isDbOpen()).toBe(false);

      // Re-open does not create a second .bak file
      getDb();
      const bakFilesAfterReopen = readdirSync(dataDir).filter(
        (f) => f.startsWith('projects.db.pre-fk-') && f.endsWith('.bak'),
      );
      expect(bakFilesAfterReopen).toHaveLength(1);
    });

    it('sqlite_master zero-omission guard: EVERY table in projects.db is accounted for in PROJECT_SCOPED_SQLITE_TABLES or KNOWN_GLOBAL_SQLITE_TABLES', () => {
      const db = getDb();
      const allTables = (
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
          name: string;
        }>
      )
        .map((row) => row.name)
        .filter((name) => !isVirtualShadowTable(name));

      const projectScopedSet = new Set(PROJECT_SCOPED_SQLITE_TABLES.map((spec) => spec.table));
      const globalSet = new Set(KNOWN_GLOBAL_SQLITE_TABLES);

      // 1. Every table in sqlite_master must be explicitly classified (no silent unregistered table!)
      const unclassified = allTables.filter(
        (name) => !projectScopedSet.has(name) && !globalSet.has(name),
      );
      expect(unclassified).toEqual([]);

      // 2. Every table with a `project_id` column (except `projects` itself) MUST be in PROJECT_SCOPED_SQLITE_TABLES
      const projectIdTablesMissing: string[] = [];
      for (const table of allTables) {
        if (table === 'projects') continue;
        const cols = db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>;
        if (cols.some((c) => c.name === 'project_id') && !projectScopedSet.has(table)) {
          projectIdTablesMissing.push(table);
        }
      }
      expect(projectIdTablesMissing).toEqual([]);

      // 3. Previously omitted tables are explicitly registered
      for (const mustHave of [
        'closure_decon_facts',
        'closure_decon_entity',
        'closure_decon_dictionary',
        'tasks',
        'closure_entry',
        'closure_world_patch',
        'closure_world_slice',
        'closure_llm_log',
        'closure_sdk_nwm_lease',
        'closure_sdk_nwm_dependency',
        'closure_sdk_nwm_generation',
        'closure_sdk_nwm_scope',
      ]) {
        expect(
          projectScopedSet.has(mustHave),
          `missing ${mustHave} in PROJECT_SCOPED_SQLITE_TABLES`,
        ).toBe(true);
      }
    });

    it('purgeProjectDerivedRows purges decon_facts/entity/dictionary, NWM RESTRICT leases, and respects allowShowcase gate', () => {
      const db = getDb();
      const p1 = ensureProject({
        name: 'Target Book',
        type: 'novel',
        localFingerprint: '/p/target-book',
      });
      const p2 = ensureProject({
        name: 'Survivor Book',
        type: 'novel',
        localFingerprint: '/p/survivor-book',
      });
      const now = Date.now();

      for (const pid of [p1.projectId, p2.projectId, SHOWCASE_SANDBOX_PROJECT_ID]) {
        const matRef = `project:${pid}:mat-abc123456789`;
        db.prepare(
          `INSERT INTO closure_decon_facts (material_ref, derived_hash, chapter_index, facts_json)
         VALUES (?, 'dh1', 1, '{}')`,
        ).run(matRef);
        db.prepare(
          `INSERT INTO closure_decon_entity (material_ref, derived_hash, canonical_name, type)
         VALUES (?, 'dh1', '主角', 'person')`,
        ).run(matRef);
        db.prepare(
          `INSERT INTO closure_decon_dictionary (material_ref, derived_hash, entries_json)
         VALUES (?, 'dh1', '[]')`,
        ).run(matRef);

        // Seed NWM generation + RESTRICT lease + CASCADE dependency (tests FK ON DELETE RESTRICT safety!)
        const genId = `gen_${pid}`;
        db.prepare(
          `INSERT INTO closure_sdk_nwm_scope (project_id, work_id, branch_id, scope_key, epoch)
         VALUES (?, 'w1', 'main', 'sk1', 1)`,
        ).run(pid);
        db.prepare(
          `INSERT INTO closure_sdk_nwm_generation (id, project_id, work_id, branch_id, scope_key, view_key, operation_id, epoch, state, effect, payload_json, created_at, updated_at)
         VALUES (?, ?, 'w1', 'main', 'sk1', 'vk1', 'op1', 1, 'active', 'built', '{}', ?, ?)`,
        ).run(genId, pid, now, now);
        db.prepare(
          `INSERT INTO closure_sdk_nwm_dependency (generation_id, ordinal, source_identity, source_json)
         VALUES (?, 0, 'src1', '{}')`,
        ).run(genId);
        db.prepare(
          `INSERT INTO closure_sdk_nwm_lease (lease_id, generation_id, owner_id, acquired_at)
         VALUES (?, ?, 'owner1', ?)`,
        ).run(`lease_${pid}`, genId, now);
      }

      // 1. Purge p1 via explicit (db, projectId) overload — must NOT fail on NWM RESTRICT FK!
      const res1 = purgeProjectDerivedRows(db, p1.projectId);
      expect(res1.deletedByTable.closure_decon_facts).toBe(1);
      expect(res1.deletedByTable.closure_decon_entity).toBe(1);
      expect(res1.deletedByTable.closure_decon_dictionary).toBe(1);
      expect(res1.deletedByTable.closure_sdk_nwm_lease).toBe(1);
      expect(res1.deletedByTable.closure_sdk_nwm_dependency).toBe(1);
      expect(res1.deletedByTable.closure_sdk_nwm_generation).toBe(1);
      expect(res1.deletedByTable.closure_sdk_nwm_scope).toBe(1);

      // Survivor p2 is 100% untouched
      expect(
        db
          .prepare('SELECT COUNT(*) AS n FROM closure_decon_facts WHERE material_ref LIKE ?')
          .get(`project:${p2.projectId}:%`),
      ).toEqual({ n: 1 });
      expect(
        db
          .prepare('SELECT COUNT(*) AS n FROM closure_sdk_nwm_lease WHERE lease_id = ?')
          .get(`lease_${p2.projectId}`),
      ).toEqual({ n: 1 });

      // 2. Showcase '00000' is skipped by default, and cleaned completely when allowShowcase: true
      const skippedShowcase = purgeProjectDerivedRows(db, SHOWCASE_SANDBOX_PROJECT_ID);
      expect(skippedShowcase.totalDeletedRows).toBe(0);

      const purgedShowcase = purgeProjectDerivedRows(db, SHOWCASE_SANDBOX_PROJECT_ID, {
        allowShowcase: true,
      });
      expect(purgedShowcase.deletedByTable.closure_decon_facts).toBe(1);
      expect(purgedShowcase.deletedByTable.closure_sdk_nwm_lease).toBe(1);
      expect(purgedShowcase.deletedByTable.closure_sdk_nwm_generation).toBe(1);
    });
  },
);
