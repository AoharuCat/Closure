import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import Database from 'better-sqlite3';
import { afterAll, describe, expect, it } from 'vitest';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import {
  CURRENT_SQLITE_SCHEMA_VERSION,
  SQLITE_MIGRATIONS,
} from '@earendil-works/pi-durable/storage/sqlite';
import {
  applyClosurePiHostSchema,
  CLOSURE_PI_HOST_SCHEMA_VERSION,
} from '@closure/pi-runtime-host/runtime/piDurable/hostSchema';
import { openClosurePiStorage } from '@closure/pi-runtime-host/runtime/piDurable/storage';
import { openClosurePiDurableRuntime } from '@closure/pi-runtime-host/runtime/piDurable/factory';
import { createDocumentParseNativeStore } from '@closure/media-research/research/documentParseNativeStore';
import { inspectProjectWorkspace } from '../../main/fs/identityMigrationOwner';
import { IdentityMigrationRefusal } from '@closure/storage-engine/fs/identityMigration';
import { makeFauxModels, makeTempDir, rmBestEffort } from './piDurableFixture';

const tempDirs: string[] = [];
function newTempDir(label: string): string {
  const dir = makeTempDir(`pi-v2-to-v3-${label}-`);
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs) rmBestEffort(dir);
});

const PROJECT_NAMESPACE = {
  kind: 'project' as const,
  projectPath: 'C:/synthetic/v2-project',
  workId: 'work-v2',
  registryId: 'reg-v2',
};

function seedSchemaV2Database(dbPath: string): {
  legacyJobKey: string;
  legacySourceKey: string;
  migratedJobKey: string;
  migratedSourceKey: string;
  jobPayload: Record<string, unknown>;
} {
  mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  const nsKey = JSON.stringify(PROJECT_NAMESPACE);
  const jobId = 'docparse-v2-legacy-job';
  const sourceId = 'mat-v2-legacy-source';
  const legacyJobKey = `${nsKey}\0${jobId}`;
  const legacySourceKey = `${nsKey}\0${sourceId}`;
  const migratedJobKey = `${nsKey}\n${jobId}`;
  const migratedSourceKey = `${nsKey}\n${sourceId}`;
  const jobPayload = {
    jobId,
    sourceId,
    version: 1,
    recipeHash: 'sha256:' + 'a'.repeat(64),
    status: 'completed',
    coverage: 'complete',
    stages: {
      execution: 'done',
      fetch: 'done',
      persist: 'done',
      import: 'done',
      index: 'done',
      notify: 'done',
    },
    original: {
      sourceKind: 'material',
      sourcePath: 'materials/legacy.pdf',
      sourceByteHash: 'sha256:' + 'b'.repeat(64),
      namespace: PROJECT_NAMESPACE,
      config: { mode: 'local', localBaseUrl: 'http://127.0.0.1:8000' },
      sourceRef: {
        work: { namespace: 'project', workId: 'work-v2', registryId: 'reg-v2' },
        domain: 'material',
        sourceId,
        revision: 'rev-1',
      },
    },
  };

  try {
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = FULL');
    // Apply ONLY upstream v1 + v2 migrations to reproduce an authentic Pi 1.6.0 Schema v2 database.
    const migrations = SQLITE_MIGRATIONS.filter((m) => m.version <= 2);
    db.exec(`CREATE TABLE durable_schema (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      version INTEGER NOT NULL
    ) STRICT`);
    for (const migration of migrations) {
      for (const stmt of migration.statements) {
        db.exec(stmt);
      }
    }
    db.prepare('INSERT INTO durable_schema (singleton, version) VALUES (1, 2)').run();

    // Seed Closure host schema (current v19) with cleanly closed owner lease (lease_expires_at_ms = 0).
    applyClosurePiHostSchema(
      {
        execSync: (sql: string) => db.exec(sql),
        runSync: (sql: string, ...params: unknown[]) => {
          const info = db.prepare(sql).run(...params);
          return { changes: info.changes, lastInsertRowid: Number(info.lastInsertRowid) };
        },
        getSync: <T extends object>(sql: string, ...params: unknown[]) =>
          db.prepare(sql).get(...params) as T | undefined,
        allSync: <T extends object>(sql: string, ...params: unknown[]) =>
          db.prepare(sql).all(...params) as T[],
      } as unknown as Parameters<typeof applyClosurePiHostSchema>[0],
      1_700_000_000_000,
    );
    db.prepare(
      'INSERT INTO closure_pi_owner (singleton, owner_id, owner_epoch, acquired_at_ms, lease_expires_at_ms) VALUES (1, ?, 1, ?, 0)',
    ).run('prior-v2-owner', 1_700_000_000_000);

    // Seed v2 JSON-encoded indexed strings across tasks, submissions, and documents (including NUL docParse keys!).
    db.prepare(
      'INSERT INTO record_ids (id, record_type) VALUES (1, ?), (2, ?), (3, ?), (4, ?), (5, ?)',
    ).run('conversation', 'task', 'submission', 'document', 'document');
    db.prepare('INSERT INTO conversations (id, record) VALUES (1, ?)').run(
      JSON.stringify({ id: 1 }),
    );
    db.prepare(
      'INSERT INTO tasks (id, conversation_id, kind, status, abort_requested, background, record) VALUES (?, ?, ?, ?, 0, 0, ?)',
    ).run(
      2,
      1,
      JSON.stringify('pi.compaction'),
      'terminal',
      JSON.stringify({
        id: 2,
        conversationId: 1,
        kind: 'pi.compaction',
        state: { status: 'terminal' },
      }),
    );
    db.prepare(
      'INSERT INTO submissions (id, conversation_id, request_id, status, record) VALUES (?, ?, ?, ?, ?)',
    ).run(
      3,
      1,
      JSON.stringify('req-v2-alpha'),
      'done',
      JSON.stringify({
        id: 3,
        conversationId: 1,
        requestId: 'req-v2-alpha',
        type: 'input',
        status: 'done',
      }),
    );
    db.prepare(
      `INSERT INTO documents (id, kind, family, key_value, scope_kind, owner_id, created_at, retired_at, record)
       VALUES (?, ?, 1, ?, 'session', 0, 1, NULL, ?)`,
    ).run(
      4,
      JSON.stringify('closure.documentParseJob'),
      JSON.stringify(legacyJobKey),
      JSON.stringify({
        id: 4,
        kind: 'closure.documentParseJob',
        family: true,
        key: legacyJobKey,
        scope: { kind: 'session' },
        history: 'latest',
        fork: 'initial',
        createdAt: 1,
      }),
    );
    db.prepare(
      `INSERT INTO document_revisions (document_id, seq, kind, version, content) VALUES (4, 1, 'base', 1, ?)`,
    ).run(JSON.stringify(jobPayload));

    db.prepare(
      `INSERT INTO documents (id, kind, family, key_value, scope_kind, owner_id, created_at, retired_at, record)
       VALUES (?, ?, 1, ?, 'session', 0, 1, NULL, ?)`,
    ).run(
      5,
      JSON.stringify('closure.documentParseSources'),
      JSON.stringify(legacySourceKey),
      JSON.stringify({
        id: 5,
        kind: 'closure.documentParseSources',
        family: true,
        key: legacySourceKey,
        scope: { kind: 'session' },
        history: 'latest',
        fork: 'initial',
        createdAt: 1,
      }),
    );
    db.prepare(
      `INSERT INTO document_revisions (document_id, seq, kind, version, content) VALUES (5, 1, 'base', 1, ?)`,
    ).run(JSON.stringify({ jobs: [jobId] }));

    db.prepare(
      "UPDATE durable_metadata SET next_id = '10', next_seq = 5 WHERE singleton = 1",
    ).run();
    db.pragma('wal_checkpoint(TRUNCATE)');
  } finally {
    db.close();
  }

  // Ensure physically closed store without lingering WAL/SHM bytes.
  rmSync(`${dbPath}-wal`, { force: true });
  rmSync(`${dbPath}-shm`, { force: true });

  return { legacyJobKey, legacySourceKey, migratedJobKey, migratedSourceKey, jobPayload };
}

function findMigrationBackupFiles(workspaceRoot: string): string[] {
  const backupRoot = path.join(workspaceRoot, 'migration-backup');
  if (!existsSync(backupRoot)) return [];
  const results: string[] = [];
  for (const entry of readdirSync(backupRoot)) {
    const candidate = path.join(backupRoot, entry, 'pi-durable.sqlite.gz');
    if (existsSync(candidate)) results.push(candidate);
  }
  return results.sort();
}

describe('Pi 1.8.0 SQLite Schema v2 -> v3 migration, NUL key rewrite, and backup/restore', () => {
  it('upgrades a real v2 database losslessly, creates a verified gzip backup, passes identity inspection, and supports byte-clean restore', async () => {
    expect(CURRENT_SQLITE_SCHEMA_VERSION).toBe(3);

    const projectDir = newTempDir('upgrade');
    const wsRoot = path.join(projectDir, '.closure');
    const dbPath = path.join(wsRoot, 'runtime', 'pi-durable.sqlite');
    const seeded = seedSchemaV2Database(dbPath);

    // 1. Pre-upgrade: identityMigrationOwner refuses unmigrated v2 database.
    expect(() =>
      inspectProjectWorkspace(
        wsRoot,
        PROJECT_NAMESPACE.projectPath,
        PROJECT_NAMESPACE.workId,
        PROJECT_NAMESPACE.registryId,
      ),
    ).toThrow(IdentityMigrationRefusal);
    try {
      inspectProjectWorkspace(
        wsRoot,
        PROJECT_NAMESPACE.projectPath,
        PROJECT_NAMESPACE.workId,
        PROJECT_NAMESPACE.registryId,
      );
    } catch (error) {
      expect((error as IdentityMigrationRefusal).code).toBe('unsupported-format');
      expect((error as Error).message).toContain('identity-migration-upstream-format-not-current');
    }

    // 2. Open via openClosurePiStorage -> verified gzip backup + NUL separator rewrite + upstream v2->v3 migration.
    const fixedNow = 1_765_000_000_000;
    const handle = await openClosurePiStorage({
      dbPath,
      openMode: 'existing-only',
      ownerId: 'owner-v3-upgrade-1',
      now: () => fixedNow,
    });
    const backups = findMigrationBackupFiles(wsRoot);
    expect(backups).toHaveLength(1);
    expect(backups[0]).toContain(`pi-durable-v2-to-v3-${fixedNow}`);

    // Verify backup is gzipped (not raw SQLite header, safe against restoreProtection sqlite owner check).
    const gzBytes = readFileSync(backups[0]);
    expect(gzBytes[0]).toBe(0x1f);
    expect(gzBytes[1]).toBe(0x8b);

    // Verify Schema v3 plain-text indexed strings and NUL -> LF documentParse keys.
    const schemaVersion = await handle.adapter.get<{ version: number }>(
      'SELECT version FROM durable_schema WHERE singleton = 1',
    );
    expect(schemaVersion?.version).toBe(3);

    const taskRow = await handle.adapter.get<{ kind: string }>(
      'SELECT kind FROM tasks WHERE id = 2',
    );
    expect(taskRow?.kind).toBe('pi.compaction');

    const subRow = await handle.adapter.get<{ request_id: string }>(
      'SELECT request_id FROM submissions WHERE id = 3',
    );
    expect(subRow?.request_id).toBe('req-v2-alpha');

    const jobDoc = await handle.adapter.get<{ kind: string; key_value: string; record: string }>(
      'SELECT kind, key_value, record FROM documents WHERE id = 4',
    );
    expect(jobDoc?.kind).toBe('closure.documentParseJob');
    expect(jobDoc?.key_value).toBe(seeded.migratedJobKey);
    expect(jobDoc?.key_value.includes('\0')).toBe(false);
    expect((JSON.parse(jobDoc!.record) as { key: string }).key).toBe(seeded.migratedJobKey);

    const srcDoc = await handle.adapter.get<{ kind: string; key_value: string; record: string }>(
      'SELECT kind, key_value, record FROM documents WHERE id = 5',
    );
    expect(srcDoc?.kind).toBe('closure.documentParseSources');
    expect(srcDoc?.key_value).toBe(seeded.migratedSourceKey);
    expect((JSON.parse(srcDoc!.record) as { key: string }).key).toBe(seeded.migratedSourceKey);

    await handle.storage.close(BACKGROUND_CONTEXT);
    // Relinquish owner lease cleanly to simulate normal app exit.
    const closeDb = new Database(dbPath);
    try {
      closeDb
        .prepare('UPDATE closure_pi_owner SET lease_expires_at_ms = 0 WHERE singleton = 1')
        .run();
      closeDb.pragma('wal_checkpoint(TRUNCATE)');
    } finally {
      closeDb.close();
    }
    rmSync(`${dbPath}-wal`, { force: true });
    rmSync(`${dbPath}-shm`, { force: true });

    // 3. Post-upgrade: identityMigrationOwner accepts the cleanly closed v3 database.
    expect(() =>
      inspectProjectWorkspace(
        wsRoot,
        PROJECT_NAMESPACE.projectPath,
        PROJECT_NAMESPACE.workId,
        PROJECT_NAMESPACE.registryId,
      ),
    ).not.toThrow();

    // 4. Re-opening via full ClosurePiDurableRuntime reads the migrated documentParse job via Harness & creates ZERO duplicate backups.
    const faux = makeFauxModels();
    const rt = await openClosurePiDurableRuntime({
      dbPath,
      openMode: 'existing-only',
      ownerId: 'owner-v3-reopen',
      actor: 'test-v3-actor',
      models: faux.models,
      now: () => fixedNow + 5_000,
    });
    try {
      expect(findMigrationBackupFiles(wsRoot)).toHaveLength(1);
      const store = createDocumentParseNativeStore(rt, JSON.stringify(PROJECT_NAMESPACE), () => {});
      const jobs = await store.listAll();
      expect(jobs).toHaveLength(1);
      expect(jobs[0].jobId).toBe(seeded.jobPayload.jobId);
      expect(jobs[0].sourceId).toBe(seeded.jobPayload.sourceId);
      const bySource = await store.list(String(seeded.jobPayload.sourceId));
      expect(bySource).toHaveLength(1);
      expect(bySource[0].jobId).toBe(seeded.jobPayload.jobId);
    } finally {
      await rt.close();
    }

    // 5. Restore from gzip backup recovers authentic intact v2 database and can re-upgrade cleanly.
    const restoredBytes = gunzipSync(gzBytes);
    rmSync(`${dbPath}-wal`, { force: true });
    rmSync(`${dbPath}-shm`, { force: true });
    writeFileSync(dbPath, restoredBytes);

    const checkRestored = new Database(dbPath, { readonly: true });
    try {
      expect(checkRestored.pragma('quick_check', { simple: true })).toBe('ok');
      expect(
        (
          checkRestored.prepare('SELECT version FROM durable_schema WHERE singleton = 1').get() as {
            version: number;
          }
        ).version,
      ).toBe(2);
      expect(
        (
          checkRestored
            .prepare('SELECT version FROM closure_pi_host_schema WHERE singleton = 1')
            .get() as {
            version: number;
          }
        ).version,
      ).toBe(CLOSURE_PI_HOST_SCHEMA_VERSION);
      const v2JobRow = checkRestored
        .prepare('SELECT kind, key_value FROM documents WHERE id = 4')
        .get() as { kind: string; key_value: string };
      expect(v2JobRow.kind).toBe(JSON.stringify('closure.documentParseJob'));
      expect(JSON.parse(v2JobRow.key_value)).toBe(seeded.legacyJobKey);
    } finally {
      checkRestored.close();
    }

    // Re-opening restored v2 database upgrades to v3 again losslessly.
    const reUpgraded = await openClosurePiStorage({
      dbPath,
      openMode: 'existing-only',
      ownerId: 'owner-v3-upgrade-1',
      now: () => fixedNow + 10_000,
    });
    try {
      const v = await reUpgraded.adapter.get<{ version: number }>(
        'SELECT version FROM durable_schema WHERE singleton = 1',
      );
      expect(v?.version).toBe(3);
      const doc = await reUpgraded.adapter.get<{ key_value: string }>(
        'SELECT key_value FROM documents WHERE id = 4',
      );
      expect(doc?.key_value).toBe(seeded.migratedJobKey);
    } finally {
      await reUpgraded.storage.close(BACKGROUND_CONTEXT);
    }
  });
});
