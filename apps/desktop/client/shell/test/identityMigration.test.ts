import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import {
  IdentityMigrationRefusal,
  migrateWorkspaceIdentity,
  type IdentityMigrationOptions,
} from '@closure/storage-engine/fs/identityMigration';

const fixtureBase =
  process.env.IDENTITY_MIGRATION_FIXTURES ||
  fs.realpathSync.native(fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'closure-id-mig-')));
let root: string;
let sequence = 0;
const immutable = Buffer.from(
  '{"nativeEntryId":"original-entry","path":".orison/media/pixel.png","hold":"original-hold","cancel":7}\n',
);
const encrypted = Buffer.from([0, 11, 255, 7, 34, 90, 0, 129]);

beforeAll(() => {
  fs.mkdirSync(fixtureBase, { recursive: true });
  root = fs.mkdtempSync(path.join(fixtureBase, 'rn-a1-'));
});
afterEach(() => {
  vi.restoreAllMocks();
});
afterAll(() => {
  const relative = path.relative(fixtureBase, root);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative))
    throw new Error('Fixture cleanup outside ownership');
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});

function parent(): string {
  const dir = path.join(root, `case-${++sequence}`);
  fs.mkdirSync(dir);
  return dir;
}
function sqlite(root: string): string {
  const file = path.join(root, 'runtime', 'pi-durable.sqlite');
  return process.platform === 'win32' ? path.toNamespacedPath(file) : file;
}
function seed(dir: string, identity = 'same-work'): void {
  fs.mkdirSync(path.join(dir, 'runtime'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'media'));
  fs.mkdirSync(path.join(dir, 'empty-directory'));
  const db = new Database(sqlite(dir));
  try {
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = FULL');
    db.exec(
      'CREATE TABLE fixture_identity(id TEXT NOT NULL, format INTEGER NOT NULL); CREATE TABLE immutable_facts(id TEXT PRIMARY KEY, payload BLOB NOT NULL);',
    );
    db.prepare('INSERT INTO fixture_identity VALUES (?, 1)').run(identity);
    db.prepare('INSERT INTO immutable_facts VALUES (?, ?)').run('original-entry', immutable);
  } finally {
    db.close();
  }
  fs.writeFileSync(path.join(dir, 'media', 'pixel.png'), Buffer.from([137, 80, 78, 71, 0, 255]));
  fs.writeFileSync(path.join(dir, 'credential.enc'), encrypted);
  fs.writeFileSync(path.join(dir, 'source-receipt.json'), immutable);
  fs.writeFileSync(path.join(dir, 'manual.md'), '作者原文 .orison 不能替换\r\n');
}
async function inspectRoot(
  dir: string,
): Promise<{ supported: true; identity: string } | { supported: false; reason: string }> {
  if (!fs.existsSync(sqlite(dir)))
    return { supported: false, reason: 'No supported current store' };
  // Query-only inspection on a normal owned connection lets SQLite close its
  // own transient WAL companions. An OS-readonly connection can leave them
  // behind on Electron; the migration's byte/set comparison must still refuse it.
  const db = new Database(sqlite(dir), { fileMustExist: true });
  try {
    db.pragma('query_only = ON');
    expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
    const row = db.prepare('SELECT id, format FROM fixture_identity').get() as {
      id: string;
      format: number;
    };
    if (row.format !== 1) return { supported: false, reason: 'Unsupported fixture format' };
    expect(
      (
        db.prepare('SELECT payload FROM immutable_facts WHERE id = ?').get('original-entry') as {
          payload: Buffer;
        }
      ).payload,
    ).toEqual(immutable);
    return { supported: true, identity: row.id };
  } finally {
    db.close();
  }
}
function options(
  dir: string,
  overrides: Partial<IdentityMigrationOptions> = {},
): IdentityMigrationOptions {
  return {
    parent: dir,
    identity: 'same-work',
    domain: 'project',
    withQuiescedWriters: async (operation) => operation(),
    inspectRoot,
    ...overrides,
  };
}
function assertOpaqueBytes(dir: string): void {
  expect(fs.readFileSync(path.join(dir, 'source-receipt.json'))).toEqual(immutable);
  expect(fs.readFileSync(path.join(dir, 'credential.enc'))).toEqual(encrypted);
  expect(fs.readFileSync(path.join(dir, 'manual.md'), 'utf8')).toBe(
    '作者原文 .orison 不能替换\r\n',
  );
  expect(fs.readdirSync(path.join(dir, 'empty-directory'))).toEqual([]);
}

it('creates only the new root inside the supplied domain without inventing identity data', async () => {
  const dir = parent();
  const inspect = vi.fn(inspectRoot);
  const result = await migrateWorkspaceIdentity(
    options(dir, { createIfMissing: true, inspectRoot: inspect }),
  );
  expect(result.kind).toBe('created');
  expect(fs.readdirSync(dir)).toEqual(['.closure']);
  expect(fs.readdirSync(result.root)).toEqual([]);
  expect(inspect).not.toHaveBeenCalled();
});

it('leaves missing existing-only workspaces absent', async () => {
  const dir = parent();
  await expect(migrateWorkspaceIdentity(options(dir))).rejects.toMatchObject({ code: 'missing' });
  expect(fs.readdirSync(dir)).toEqual([]);
});

it.each(['project', 'user'] as const)(
  'backs up, publishes and reopens the same closed %s identity and opaque bytes',
  async (domain) => {
    const dir = parent(),
      source = path.join(dir, '.orison');
    seed(source);
    const originalDb = fs.readFileSync(sqlite(source));
    const inspections: string[] = [];
    const result = await migrateWorkspaceIdentity(
      options(dir, {
        domain,
        inspectRoot: async (candidate) => {
          inspections.push(candidate);
          return inspectRoot(candidate);
        },
      }),
    );
    expect(result.kind).toBe('migrated');
    expect(fs.existsSync(source)).toBe(false);
    expect(result.backup).toMatch(/\.closure-migration-\d{4}-\d\d-\d\dT.*backup$/);
    expect(inspections).toContain(result.root);
    for (const candidate of [result.root, result.backup!]) {
      expect(await inspectRoot(candidate)).toEqual({ supported: true, identity: 'same-work' });
      expect(fs.readFileSync(sqlite(candidate))).toEqual(originalDb);
      assertOpaqueBytes(candidate);
    }
    const journal = JSON.parse(fs.readFileSync(result.journal!, 'utf8'));
    expect(journal.phase).toBe('complete');
    expect(fs.existsSync(path.join(path.dirname(result.backup!), 'stage'))).toBe(false);
  },
);

it('repeated admission retains later new-root writes and never rewinds from the backup', async () => {
  const dir = parent();
  seed(path.join(dir, '.orison'));
  const first = await migrateWorkspaceIdentity(options(dir));
  fs.writeFileSync(path.join(first.root, 'new-author-write.md'), 'after migration');
  const again = await migrateWorkspaceIdentity(options(dir));
  expect(again.kind).toBe('existing');
  expect(again.backup).toBe(first.backup);
  expect(fs.readFileSync(path.join(again.root, 'new-author-write.md'), 'utf8')).toBe(
    'after migration',
  );
  expect(fs.existsSync(path.join(first.backup!, 'new-author-write.md'))).toBe(false);
  expect(fs.readdirSync(dir).filter((name) => name.startsWith('.closure-migration-'))).toHaveLength(
    1,
  );
  seed(path.join(dir, '.orison'));
  await expect(migrateWorkspaceIdentity(options(dir))).rejects.toMatchObject({ code: 'conflict' });
  expect(fs.readFileSync(path.join(again.root, 'new-author-write.md'), 'utf8')).toBe(
    'after migration',
  );
  assertOpaqueBytes(path.join(dir, '.orison'));
});

it('opens an existing supported new root without creating a migration record', async () => {
  const dir = parent();
  seed(path.join(dir, '.closure'));
  expect((await migrateWorkspaceIdentity(options(dir))).kind).toBe('existing');
  expect(fs.readdirSync(dir)).toEqual(['.closure']);
});

it.each(['same-work', 'foreign-work'])(
  'preserves both roots when the new identity is %s',
  async (identity) => {
    const dir = parent();
    seed(path.join(dir, '.orison'));
    seed(path.join(dir, '.closure'), identity);
    await expect(migrateWorkspaceIdentity(options(dir))).rejects.toMatchObject({
      code: 'conflict',
    });
    expect(fs.readdirSync(dir).sort()).toEqual(['.closure', '.orison']);
    assertOpaqueBytes(path.join(dir, '.orison'));
    assertOpaqueBytes(path.join(dir, '.closure'));
  },
);

it('refuses foreign identity before creating any backup or new root', async () => {
  const dir = parent();
  seed(path.join(dir, '.orison'), 'foreign-work');
  await expect(migrateWorkspaceIdentity(options(dir))).rejects.toMatchObject({
    code: 'foreign-identity',
  });
  expect(fs.readdirSync(dir)).toEqual(['.orison']);
  assertOpaqueBytes(path.join(dir, '.orison'));
});

it('preserves unsupported historical files without invoking a native importer', async () => {
  const dir = parent(),
    source = path.join(dir, '.orison');
  fs.mkdirSync(source);
  fs.writeFileSync(path.join(source, 'legacy-session.jsonl'), immutable);
  await expect(migrateWorkspaceIdentity(options(dir))).rejects.toMatchObject({
    code: 'unsupported-format',
  });
  expect(fs.readdirSync(dir)).toEqual(['.orison']);
  expect(fs.readFileSync(path.join(source, 'legacy-session.jsonl'))).toEqual(immutable);
});

it('refuses an active writer at the existing lifecycle port before any filesystem effects', async () => {
  const dir = parent(),
    source = path.join(dir, '.orison');
  seed(source);
  const db = new Database(sqlite(source));
  try {
    const inspect = vi.fn(inspectRoot);
    await expect(
      migrateWorkspaceIdentity(
        options(dir, {
          inspectRoot: inspect,
          withQuiescedWriters: async () => {
            throw new IdentityMigrationRefusal('busy', 'Fixture writer is active');
          },
        }),
      ),
    ).rejects.toMatchObject({ code: 'busy' });
    expect(db.open).toBe(true);
    expect(inspect).not.toHaveBeenCalled();
    expect(fs.readdirSync(dir)).toEqual(['.orison']);
  } finally {
    db.close();
  }
});

it('refuses a linked old root without touching its outside target', async () => {
  const dir = parent(),
    outside = parent();
  seed(path.join(outside, 'untouched'));
  fs.symlinkSync(path.join(outside, 'untouched'), path.join(dir, '.orison'), 'junction');
  await expect(migrateWorkspaceIdentity(options(dir))).rejects.toMatchObject({
    code: 'unsafe-path',
  });
  assertOpaqueBytes(path.join(outside, 'untouched'));
  expect(fs.readdirSync(dir)).toEqual(['.orison']);
});

it('refuses nested path escape before backup and preserves the original tree', async () => {
  const dir = parent(),
    outside = parent(),
    source = path.join(dir, '.orison');
  seed(source);
  seed(path.join(outside, 'outside-store'));
  fs.writeFileSync(path.join(outside, 'sentinel'), 'owned outside fixture');
  fs.renameSync(path.join(source, 'runtime'), path.join(source, 'retained-runtime'));
  fs.symlinkSync(
    path.join(outside, 'outside-store', 'runtime'),
    path.join(source, 'runtime'),
    'junction',
  );
  const inspect = vi.fn(inspectRoot);
  await expect(
    migrateWorkspaceIdentity(options(dir, { inspectRoot: inspect })),
  ).rejects.toMatchObject({ code: 'unsafe-path' });
  expect(inspect).not.toHaveBeenCalled();
  expect(fs.readFileSync(path.join(outside, 'sentinel'), 'utf8')).toBe('owned outside fixture');
  expect(fs.readdirSync(dir)).toEqual(['.orison']);
  assertOpaqueBytes(source);
});

it('restores an interrupted stage on restart and publishes once using the same readable backup', async () => {
  const dir = parent(),
    source = path.join(dir, '.orison');
  seed(source);
  const rename = fs.renameSync;
  vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    if (path.basename(String(from)) === 'stage' && path.basename(String(to)) === '.closure') {
      throw Object.assign(new Error('Injected publish permission failure'), { code: 'EACCES' });
    }
    rename(from, to);
  });
  await expect(migrateWorkspaceIdentity(options(dir))).rejects.toThrow(
    'Injected publish permission failure',
  );
  const journalPath = path.join(dir, '.closure-identity-migration.json');
  const before = JSON.parse(fs.readFileSync(journalPath, 'utf8'));
  expect(before.phase).toBe('staged');
  const container = fs.readdirSync(dir).find((name) => name.startsWith('.closure-migration-'))!;
  const backup = path.join(dir, container, 'backup');
  expect(await inspectRoot(backup)).toEqual({ supported: true, identity: 'same-work' });
  assertOpaqueBytes(backup);
  assertOpaqueBytes(path.join(dir, container, 'stage'));
  vi.restoreAllMocks();
  const node = process.env.IDENTITY_MIGRATION_NODE || process.execPath;
  const module = pathToFileURL(
    path.resolve('../../../../packages/storage-engine/src/fs/identityMigration.ts'),
  ).href;
  const loader = pathToFileURL(path.resolve('../../agent/node_modules/tsx/dist/loader.mjs')).href;
  const code = `
    import { createRequire } from 'node:module';
    import path from 'node:path';
    const require = createRequire(process.cwd() + '/package.json');
    const Database = require('better-sqlite3');
    const { migrateWorkspaceIdentity } = await import(${JSON.stringify(module)});
    const result = await migrateWorkspaceIdentity({
      parent: process.argv[1], domain: 'project', identity: 'same-work',
      withQuiescedWriters: async operation => operation(),
      inspectRoot: async root => {
        const file = path.join(root, 'runtime', 'pi-durable.sqlite');
        const db = new Database(process.platform === 'win32' ? path.toNamespacedPath(file) : file, { fileMustExist: true });
        try {
          db.pragma('query_only = ON');
          if (db.pragma('integrity_check', { simple: true }) !== 'ok') throw new Error('Cold DB integrity failure');
          return { supported: true, identity: db.prepare('SELECT id FROM fixture_identity').get().id };
        } finally { db.close(); }
      }
    });
    process.stdout.write(JSON.stringify(result));
  `;
  const result = JSON.parse(
    execFileSync(
      node,
      ['--no-global-search-paths', '--import', loader, '--input-type=module', '-e', code, dir],
      { encoding: 'utf8', windowsHide: true },
    ),
  );
  expect(result.kind).toBe('migrated');
  expect(result.backup).toBe(backup);
  expect(JSON.parse(fs.readFileSync(journalPath, 'utf8')).operationId).toBe(before.operationId);
  assertOpaqueBytes(result.root);
  assertOpaqueBytes(backup);
  expect(fs.existsSync(source)).toBe(false);
});

it('retains published data and refuses to replace new writes after a reopen failure', async () => {
  const dir = parent();
  seed(path.join(dir, '.orison'));
  const target = path.join(dir, '.closure');
  await expect(
    migrateWorkspaceIdentity(
      options(dir, {
        inspectRoot: async (candidate) => {
          if (candidate === target) throw new Error('Injected reopen failure');
          return inspectRoot(candidate);
        },
      }),
    ),
  ).rejects.toThrow('Injected reopen failure');
  fs.writeFileSync(path.join(target, 'later.md'), 'keep this');
  await expect(migrateWorkspaceIdentity(options(dir))).rejects.toMatchObject({
    code: 'content-changed',
  });
  expect(fs.readFileSync(path.join(target, 'later.md'), 'utf8')).toBe('keep this');
  assertOpaqueBytes(target);
});

it('rejects a tampered migration record instead of following its recovery paths', async () => {
  const dir = parent();
  seed(path.join(dir, '.orison'));
  fs.writeFileSync(
    path.join(dir, '.closure-identity-migration.json'),
    JSON.stringify({ version: 1, parent: '../outside' }),
  );
  await expect(migrateWorkspaceIdentity(options(dir))).rejects.toMatchObject({
    code: 'incomplete',
  });
  expect(fs.readdirSync(dir).sort()).toEqual(['.closure-identity-migration.json', '.orison']);
});
