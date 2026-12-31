import path from 'node:path';
import { mkdirSync } from 'node:fs';
import { rmBestEffort } from './rmBestEffort';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// Point the SQLite registry at a throwaway home so the real ~/.orison db is
// never touched. The db module derives its path from os.homedir() (node:os mock below).
const TEST_HOME = vi.hoisted(
  () => process.cwd() + (process.platform === 'win32' ? '\\' : '/') + 'test-tmp-project-repo',
);

// home 单源 = os.homedir()：与 electron getPath mock 同一 TEST_HOME——真 ~/.orison 零触碰。
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const withHome = { ...actual, homedir: () => TEST_HOME };
  return { ...withHome, default: withHome };
});
vi.mock('electron', () => ({
  app: { getPath: (_: string) => TEST_HOME },
}));

import {
  archiveProject,
  completeProjectIdentityBackfill,
  ensureProject,
  getProject,
  getProjectById,
  listProjects,
  normalizeProjectRegistryPath,
  purgeProject,
  renameProject,
  touchProject,
} from '@closure/storage-engine/db/projectRepository';
import { closeDb, getDb } from '@closure/storage-engine/db';

// better-sqlite3 is a native addon rebuilt against Electron's ABI for the app;
// under plain-Node vitest its ABI may not match. Probe once and skip the SQL
// integration suite when it can't load, instead of failing the whole run.
let sqliteUsable = true;
try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const Database = require('better-sqlite3');
  new Database(':memory:').close();
} catch {
  sqliteUsable = false;
}

function clean() {
  // 先关闭 SQLite 句柄再删目录：Windows 不允许删除被进程锁定的打开文件。
  closeDb();
  rmBestEffort(TEST_HOME);
}

describe.skipIf(!sqliteUsable)('projectRepository registry', () => {
  beforeAll(clean);
  afterAll(clean);

  it('migrates the legacy schema and marks existing projects for one-time identity backfill', () => {
    const dataDir = path.join(TEST_HOME, '.closure', 'data');
    const dbPath = path.join(dataDir, 'projects.db');
    mkdirSync(dataDir, { recursive: true });
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const Database = require('better-sqlite3');
    const legacyDb = new Database(dbPath);
    legacyDb.exec(`
      CREATE TABLE projects (
        project_id TEXT PRIMARY KEY,
        project_name TEXT NOT NULL,
        project_type TEXT NOT NULL,
        local_fingerprint TEXT NOT NULL UNIQUE,
        logline TEXT,
        genre TEXT,
        writing_style TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        project_path TEXT,
        cover_image TEXT,
        last_opened_at TEXT
      );
      INSERT INTO projects (
        project_id, project_name, project_type, local_fingerprint,
        created_at, updated_at, project_path
      ) VALUES (
        '00001', 'Legacy', 'novel', '/p/legacy',
        '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '/p/legacy'
      );
    `);
    legacyDb.close();

    const columns = getDb().pragma('table_info(projects)') as Array<{ name: string }>;
    expect(columns.map((column) => column.name)).toEqual(
      expect.arrayContaining(['deleted_at', 'identity_backfill_pending']),
    );

    const legacy = getProject('/p/legacy');
    expect(legacy?.projectId).toBe('00001');
    expect(legacy?.identityBackfillPending).toBe(true);
    expect(completeProjectIdentityBackfill('/p/legacy', '00001')).toBe(true);
    expect(getProject('/p/legacy')?.identityBackfillPending).toBe(false);

    clean();
  });

  it('registers a project and lists it back', () => {
    const rec = ensureProject({
      name: 'Alpha',
      type: 'novel',
      localFingerprint: '/p/alpha',
      coverImage: 'cover.png',
    });
    expect(rec.projectId).toMatch(/^\d{5}$/);
    expect(rec.path).toBe('/p/alpha');

    const list = listProjects();
    const found = list.find((r) => r.localFingerprint === '/p/alpha');
    expect(found).toBeTruthy();
    expect(found?.name).toBe('Alpha');
    expect(found?.coverImage).toBe('cover.png');
  });

  it('is idempotent on re-registration and refreshes cover/path', () => {
    const first = ensureProject({ name: 'Beta', type: 'script', localFingerprint: '/p/beta' });
    const second = ensureProject({
      projectId: first.projectId,
      name: 'Beta',
      type: 'script',
      localFingerprint: '/p/beta',
      coverImage: 'b.png',
    });
    expect(second.projectId).toBe(first.projectId);
    expect(second.coverImage).toBe('b.png');

    const count = listProjects().filter((r) => r.localFingerprint === '/p/beta').length;
    expect(count).toBe(1);
  });

  it('orders most-recently-touched first', async () => {
    ensureProject({ name: 'One', type: 'novel', localFingerprint: '/p/one' });
    ensureProject({ name: 'Two', type: 'novel', localFingerprint: '/p/two' });
    // Touch /p/one so it sorts ahead of /p/two.
    await new Promise((r) => setTimeout(r, 10));
    touchProject({ localFingerprint: '/p/one' });

    const fingerprints = listProjects().map((r) => r.localFingerprint);
    expect(fingerprints.indexOf('/p/one')).toBeLessThan(fingerprints.indexOf('/p/two'));
  });

  it('touchProject is a no-op for an unknown fingerprint', () => {
    expect(() => touchProject({ localFingerprint: '/p/does-not-exist' })).not.toThrow();
  });

  it('renames project metadata without changing its path identity', () => {
    const original = ensureProject({
      name: 'Before',
      type: 'novel',
      localFingerprint: '/p/rename',
    });
    const renamed = renameProject('/p/rename', 'After');

    expect(renamed?.projectId).toBe(original.projectId);
    expect(renamed?.name).toBe('After');
    expect(renamed?.localFingerprint).toBe('/p/rename');
  });

  it('archives deleted projects and only revives them when the persistent id matches', () => {
    const archived = ensureProject({
      name: 'Archived',
      type: 'script',
      localFingerprint: '/p/archived',
    });
    expect(archiveProject('/p/archived')).toBe(true);
    expect(listProjects().some((project) => project.projectId === archived.projectId)).toBe(false);
    expect(getProject('/p/archived')?.deletedAt).toBeTruthy();

    const revived = ensureProject({
      projectId: archived.projectId,
      name: 'Restored',
      type: 'script',
      localFingerprint: '/p/archived',
    });
    expect(revived.projectId).toBe(archived.projectId);
    expect(revived.name).toBe('Restored');
    expect(revived.deletedAt).toBeUndefined();
  });

  it('assigns a fresh id when a new project is created at an archived path', () => {
    const archived = ensureProject({
      name: 'Old',
      type: 'novel',
      localFingerprint: '/p/reused-path',
    });
    expect(archiveProject('/p/reused-path')).toBe(true);

    const created = ensureProject({
      name: 'New',
      type: 'novel',
      localFingerprint: '/p/reused-path',
    });
    expect(created.projectId).not.toBe(archived.projectId);
    expect(getProjectById(archived.projectId)?.deletedAt).toBeTruthy();
    expect(getProject('/p/reused-path')?.projectId).toBe(created.projectId);
  });

  it('archives an active identity when the same path is occupied by a different project', () => {
    const original = ensureProject({
      name: 'Original',
      type: 'novel',
      localFingerprint: '/p/active-reused',
    });

    const replacement = ensureProject({
      name: 'Replacement',
      type: 'script',
      localFingerprint: '/p/active-reused',
    });
    expect(replacement.projectId).not.toBe(original.projectId);
    expect(getProjectById(original.projectId)?.deletedAt).toBeTruthy();
    expect(getProject('/p/active-reused')?.projectId).toBe(replacement.projectId);
  });

  it('purges a failed-copy registration without referencing a missing table', () => {
    ensureProject({ name: 'Temporary Copy', type: 'novel', localFingerprint: '/p/temporary-copy' });

    expect(() => purgeProject('/p/temporary-copy')).not.toThrow();
    expect(getProject('/p/temporary-copy')).toBeUndefined();
  });

  it('normalizes Windows drive-letter casing in projects.db and deduplicates legacy rows', () => {
    expect(normalizeProjectRegistryPath('c:\\Workspace\\Demo\\demo\\')).toBe(
      'C:\\Workspace\\Demo\\demo',
    );
    expect(normalizeProjectRegistryPath('c:/Workspace/Demo/demo')).toBe(
      'C:\\Workspace\\Demo\\demo',
    );
    expect(normalizeProjectRegistryPath('C:\\')).toBe('C:\\');
    expect(normalizeProjectRegistryPath('/p/alpha')).toBe('/p/alpha');

    const first = ensureProject({
      name: 'DriveCaseBook',
      type: 'novel',
      localFingerprint: 'c:\\Workspace\\Demo\\tmp-profiles\\demo-book',
      path: 'c:\\Workspace\\Demo\\tmp-profiles\\demo-book',
    });
    expect(first.localFingerprint).toBe('C:\\Workspace\\Demo\\tmp-profiles\\demo-book');
    expect(first.path).toBe('C:\\Workspace\\Demo\\tmp-profiles\\demo-book');
    expect(getProject('c:\\Workspace\\Demo\\tmp-profiles\\demo-book')?.projectId).toBe(
      first.projectId,
    );
    expect(getProject('C:\\Workspace\\Demo\\tmp-profiles\\demo-book')?.projectId).toBe(
      first.projectId,
    );
    const second = ensureProject({
      projectId: first.projectId,
      name: 'DriveCaseBook',
      type: 'novel',
      localFingerprint: 'C:\\Workspace\\Demo\\tmp-profiles\\demo-book',
      path: 'C:\\Workspace\\Demo\\tmp-profiles\\demo-book',
    });
    expect(second.projectId).toBe(first.projectId);

    const db = getDb();
    expect(
      db
        .prepare(
          'SELECT project_id, local_fingerprint FROM projects WHERE deleted_at IS NULL AND lower(local_fingerprint) = lower(?)',
        )
        .all('C:\\Workspace\\Demo\\tmp-profiles\\demo-book'),
    ).toEqual([
      {
        project_id: first.projectId,
        local_fingerprint: 'C:\\Workspace\\Demo\\tmp-profiles\\demo-book',
      },
    ]);

    db.prepare(
      `INSERT INTO projects (project_id, project_name, project_type, local_fingerprint, project_path, created_at, updated_at)
       VALUES ('00098', 'DupBook', 'novel', 'c:\\Workspace\\Dup\\Book', 'c:\\Workspace\\Dup\\Book', '2026-11-22T01:00:00Z', '2026-11-22T01:00:00Z'),
              ('00099', 'DupBook', 'novel', 'C:\\Workspace\\Dup\\Book', 'C:\\Workspace\\Dup\\Book', '2026-11-22T02:00:00Z', '2026-11-22T02:00:00Z')`,
    ).run();
    const listedDup = listProjects().filter((r) => r.name === 'DupBook');
    expect(listedDup).toHaveLength(1);
    expect(listedDup[0]?.projectId).toBe('00099');
    expect(listedDup[0]?.localFingerprint).toBe('C:\\Workspace\\Dup\\Book');
    const reconciled = ensureProject({
      projectId: '00099',
      name: 'DupBook',
      type: 'novel',
      localFingerprint: 'c:\\Workspace\\Dup\\Book',
      path: 'c:\\Workspace\\Dup\\Book',
    });
    expect(reconciled.projectId).toBe('00099');
    expect(
      db
        .prepare(
          "SELECT project_id FROM projects WHERE deleted_at IS NULL AND lower(local_fingerprint) = lower('C:\\Workspace\\Dup\\Book')",
        )
        .all(),
    ).toHaveLength(1);

    db.prepare(
      `INSERT INTO projects (project_id, project_name, project_type, local_fingerprint, project_path, created_at, updated_at)
       VALUES ('00096', 'OriginalLower', 'novel', 'c:\\Workspace\\Dup2\\Book', 'c:\\Workspace\\Dup2\\Book', '2026-11-22T01:00:00Z', '2026-11-22T01:00:00Z'),
              ('00097', 'OriginalLower', 'novel', 'C:\\Workspace\\Dup2\\Book', 'C:\\Workspace\\Dup2\\Book', '2026-11-22T02:00:00Z', '2026-11-22T02:00:00Z')`,
    ).run();
    const preserved = ensureProject({
      projectId: '00096',
      name: 'OriginalLower',
      type: 'novel',
      localFingerprint: 'c:\\Workspace\\Dup2\\Book',
      path: 'c:\\Workspace\\Dup2\\Book',
    });
    expect(preserved.projectId).toBe('00096');
    expect(preserved.localFingerprint).toBe('C:\\Workspace\\Dup2\\Book');
    expect(
      db
        .prepare(
          "SELECT project_id, local_fingerprint FROM projects WHERE deleted_at IS NULL AND lower(local_fingerprint) = lower('C:\\Workspace\\Dup2\\Book')",
        )
        .all(),
    ).toEqual([{ project_id: '00096', local_fingerprint: 'C:\\Workspace\\Dup2\\Book' }]);
    const tombstoned = db
      .prepare("SELECT deleted_at, local_fingerprint FROM projects WHERE project_id = '00097'")
      .get() as { deleted_at: string | null; local_fingerprint: string };
    expect(tombstoned.deleted_at).toBeTruthy();
    expect(tombstoned.local_fingerprint).toMatch(/^__archived__:00097:/);
  });
});
