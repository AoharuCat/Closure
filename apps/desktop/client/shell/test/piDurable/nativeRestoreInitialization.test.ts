import Database from 'better-sqlite3';
import { existsSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { afterEach, expect, it, vi } from 'vitest';
import { WORKSPACE_DIRECTORY_NAME } from '../../../../../../packages/shared-contracts/src/contracts/workspace-paths';
import {
  openClosurePiStorage,
  pendingClosurePiStorageOpen,
} from '@closure/pi-runtime-host/runtime/piDurable/storage';
import {
  assertNoPendingNativeRestore,
  invalidateNativeRestoreLatchCache,
  readNativeRestoreCheckpoint,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeRestoreReceipt';
import {
  sealProjectWritesForRestore,
  withProjectLock,
} from '@closure/storage-engine/fs/projectWriteLock';
import { createNativeRestoreWriteOwner } from '@closure/pi-runtime-host/runtime/piDurable/nativeRestoreAuthorWrite';
import { writeNativeRestoreOriginal } from '../../main/runtime/piDurable/nativeRestoreMaintenance';
import { rmBestEffort } from './piDurableFixture';

const createdProjects: string[] = [];
afterEach(() => {
  for (const dir of createdProjects.splice(0)) rmBestEffort(dir);
});

function fixture() {
  const temp = path.resolve(process.env.TEMP || os.tmpdir());
  const project = mkdtempSync(path.join(temp, 'native-bootstrap-'));
  createdProjects.push(project);
  const dbPath = path.join(project, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite');
  mkdirSync(path.dirname(dbPath), { recursive: true });
  return { project, dbPath };
}

// The pre-optimization guard's full cold-reader path is the equivalence oracle.
function referenceGuard(project: string): void {
  if (readNativeRestoreCheckpoint(project)) throw new Error('native-restore-pending');
  const file = path.join(project, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite');
  if (!existsSync(file)) return;
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    if (
      !db
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type='table' AND name='closure_pi_admission_latch'",
        )
        .get()
    )
      return;
    const row = db
      .prepare('SELECT latched,reason FROM closure_pi_admission_latch WHERE singleton=1')
      .get() as { latched: number; reason: string | null } | undefined;
    if (row?.latched === 1 && row.reason?.startsWith('git-restore:'))
      throw new Error('native-restore-pending');
  } finally {
    db.close();
  }
}
function refusal(call: () => void): string | undefined {
  try {
    call();
    return undefined;
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return error.message;
  }
}
function expectEquivalent(project: string, expected?: string): void {
  const previous = refusal(() => referenceGuard(project));
  if (expected) expect(previous).toContain(expected);
  else expect(previous).toBeUndefined();
  expect(refusal(() => assertNoPendingNativeRestore(project))).toBe(previous);
}

it.each(
  process.platform === 'win32'
    ? (['slashes', 'case', 'junction'] as const)
    : (['junction'] as const),
)('joins pending native bootstrap through the same database %s alias', async (kind) => {
  const { project, dbPath } = fixture();
  let alias = project;
  if (kind === 'slashes') alias = project.replace(/\\/g, '/');
  if (kind === 'case') alias = project.toUpperCase();
  if (kind === 'junction') {
    alias = `${project}-alias`;
    symlinkSync(project, alias, 'junction');
  }
  const opening = openClosurePiStorage({
    dbPath: kind === 'slashes' ? dbPath.replace(/\\/g, '/') : dbPath,
    openMode: 'create',
    ownerId: 'alias-bootstrap-test',
  });
  let admitted = false;
  try {
    expect(
      pendingClosurePiStorageOpen(
        path.join(alias, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite'),
      ),
    ).toBeDefined();
    await expect(
      Promise.resolve().then(() =>
        withProjectLock(alias, () => {
          const db = new Database(dbPath, { readonly: true, fileMustExist: true });
          try {
            expect(db.prepare('SELECT count(*) AS n FROM entries').get()).toEqual({ n: 0 });
          } finally {
            db.close();
          }
          admitted = true;
        }),
      ),
    ).resolves.toBeUndefined();
    expect(admitted).toBe(true);
  } finally {
    await (await opening).storage.close(BACKGROUND_CONTEXT);
  }
});

it('ordinary source lock waits for canonical native bootstrap before admitting its callback', async () => {
  const { project, dbPath } = fixture();
  const opening = openClosurePiStorage({ dbPath, openMode: 'create', ownerId: 'bootstrap-test' });
  let admitted = false;
  try {
    // Canonical bootstrap has committed host schema, but its native migration is
    // still awaiting completion. A cold reader must not certify this as absent.
    expect(() => readNativeRestoreCheckpoint(project)).toThrow();
    const admittedWrite = withProjectLock(project, () => {
      const db = new Database(dbPath, { readonly: true, fileMustExist: true });
      try {
        expect(db.prepare('SELECT count(*) AS n FROM entries').get()).toEqual({ n: 0 });
        expect(db.prepare('SELECT count(*) AS n FROM submissions').get()).toEqual({ n: 0 });
        admitted = true;
      } finally {
        db.close();
      }
    });
    expect(admitted).toBe(false);
    await admittedWrite;
    expect(admitted).toBe(true);
  } finally {
    await (await opening).storage.close(BACKGROUND_CONTEXT);
  }
});

it('failed initialization refuses a waiting source writer and removes its lifecycle promise', async () => {
  const { project, dbPath } = fixture();
  const opening = openClosurePiStorage({
    dbPath,
    openMode: 'create',
    ownerId: 'bootstrap-test',
    extraSchema: () => {
      throw new Error('actual-bootstrap-schema-failure');
    },
  });
  let admitted = false;
  const write = withProjectLock(project, () => {
    admitted = true;
  });
  await expect(opening).rejects.toThrow('actual-bootstrap-schema-failure');
  await expect(write).rejects.toThrow('actual-bootstrap-schema-failure');
  expect(admitted).toBe(false);
  expect(pendingClosurePiStorageOpen(dbPath)).toBeUndefined();
  expect(() => readNativeRestoreCheckpoint(project)).toThrow('native-restore-store-incomplete');
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all()).toEqual([]);
  } finally {
    db.close();
  }
});

it('an unrelated project can write while another project bootstrap fails', async () => {
  const failed = fixture(),
    other = fixture();
  const opening = openClosurePiStorage({
    dbPath: failed.dbPath,
    openMode: 'create',
    ownerId: 'bootstrap-test',
    extraSchema: () => {
      throw new Error('isolated-bootstrap-failure');
    },
  });
  await expect(withProjectLock(other.project, () => 17)).resolves.toBe(17);
  await expect(opening).rejects.toThrow('isolated-bootstrap-failure');
  expect(pendingClosurePiStorageOpen(failed.dbPath)).toBeUndefined();
});

it('a restore latch committed during initialization refuses the waiting callback after readiness', async () => {
  const { project, dbPath } = fixture();
  const opening = openClosurePiStorage({
    dbPath,
    openMode: 'create',
    ownerId: 'bootstrap-test',
    extraSchema: (tx) => {
      tx.runSync(
        "UPDATE closure_pi_admission_latch SET latched=1,reason='git-restore:bootstrap-pending' WHERE singleton=1",
      );
    },
  });
  let admitted = false;
  try {
    await expect(
      withProjectLock(project, () => {
        admitted = true;
      }),
    ).rejects.toThrow('native-restore-pending');
    expect(admitted).toBe(false);
    expect(pendingClosurePiStorageOpen(dbPath)).toBeUndefined();
  } finally {
    await (await opening).storage.close(BACKGROUND_CONTEXT);
  }
});

it('initialized canonical state proves absence of a pending restore', async () => {
  const { project, dbPath } = fixture();
  const opened = await openClosurePiStorage({
    dbPath,
    openMode: 'create',
    ownerId: 'bootstrap-test',
  });
  try {
    expect(readNativeRestoreCheckpoint(project)).toBeUndefined();
    const prepare = vi.spyOn(Database.prototype, 'prepare'),
      close = vi.spyOn(Database.prototype, 'close');
    try {
      referenceGuard(project);
      expect(prepare).toHaveBeenCalledTimes(5);
      expect(close).toHaveBeenCalledTimes(2);
      prepare.mockClear();
      close.mockClear();
      invalidateNativeRestoreLatchCache(project);
      assertNoPendingNativeRestore(project);
      invalidateNativeRestoreLatchCache(project);
      assertNoPendingNativeRestore(project);
      expect(prepare).toHaveBeenCalledTimes(4);
      expect(close).toHaveBeenCalledTimes(2);
    } finally {
      prepare.mockRestore();
      close.mockRestore();
    }
    await expect(withProjectLock(project, () => 42)).resolves.toBe(42);
  } finally {
    await opened.storage.close(BACKGROUND_CONTEXT);
  }
});

it('matches the full cold reader on absent, latched, missing-table and corrupt SQLite facts', async () => {
  const empty = fixture();
  expectEquivalent(empty.project);
  const opened = await openClosurePiStorage({
    dbPath: empty.dbPath,
    openMode: 'create',
    ownerId: 'probe-equivalence-test',
  });
  await opened.storage.close(BACKGROUND_CONTEXT);
  const canonical = new Database(empty.dbPath);
  let snapshot: Buffer;
  try {
    snapshot = canonical.serialize();
  } finally {
    canonical.close();
  }
  const cases = [
    { sql: '', error: undefined },
    {
      sql: "UPDATE closure_pi_admission_latch SET latched=1,reason='git-restore:pending'",
      error: 'native-restore-pending',
    },
    {
      sql: "UPDATE closure_pi_admission_latch SET latched=0,reason='git-restore:old'",
      error: undefined,
    },
    {
      sql: "UPDATE closure_pi_admission_latch SET latched=1,reason='other-maintenance'",
      error: undefined,
    },
    { sql: 'DROP TABLE closure_pi_admission_latch', error: undefined },
    {
      sql: 'DROP TABLE closure_pi_workbench_checkpoints',
      error: 'native-restore-store-incomplete',
    },
    ...['closure_pi_bindings'].map((table) => ({
      sql: `DROP TABLE ${table}`,
      error: `no such table: ${table}`,
    })),
    {
      sql: 'DROP TABLE closure_pi_workbench_checkpoints',
      error: 'native-restore-store-incomplete',
    },
    {
      sql: "INSERT INTO closure_pi_workbench_checkpoints VALUES('1','corrupt','{')",
      error: 'malformed JSON',
    },
    {
      sql: `INSERT INTO closure_pi_workbench_checkpoints VALUES('1','corrupt','{"kind":"git-restore","terminal":false,"version":2}')`,
      error: 'native-restore-checkpoint-corrupt',
    },
  ];
  for (const test of cases) {
    const target = fixture();
    writeFileSync(target.dbPath, snapshot);
    const db = new Database(target.dbPath);
    try {
      db.pragma('foreign_keys = OFF');
      if (test.sql) db.exec(test.sql);
    } finally {
      db.close();
    }
    expectEquivalent(target.project, test.error);
  }
  const corrupt = fixture();
  writeFileSync(corrupt.dbPath, 'not a SQLite database');
  expectEquivalent(corrupt.project, 'file is not a database');
});

it('rechecks a newly committed restore latch at the queued callback fence', async () => {
  const { project, dbPath } = fixture();
  const opened = await openClosurePiStorage({
    dbPath,
    openMode: 'create',
    ownerId: 'two-fence-test',
  });
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const first = withProjectLock(project, async () => {
    entered();
    await held;
  });
  let second: Promise<void> | undefined;
  try {
    await started;
    let admitted = false;
    second = withProjectLock(project, () => {
      admitted = true;
    });
    await opened.adapter.transactionSyncQueued((tx) =>
      tx.runSync(
        "UPDATE closure_pi_admission_latch SET latched=1,reason='git-restore:between-fences' WHERE singleton=1",
      ),
    );
    release();
    await first;
    await expect(second).rejects.toThrow('native-restore-pending');
    expect(admitted).toBe(false);
  } finally {
    release();
    await first;
    await second?.catch(() => {});
    await opened.storage.close(BACKGROUND_CONTEXT);
  }
});

it('a genuine persisted restore latch still refuses ordinary source callbacks', async () => {
  const { project, dbPath } = fixture();
  const opened = await openClosurePiStorage({
    dbPath,
    openMode: 'create',
    ownerId: 'bootstrap-test',
  });
  try {
    await opened.adapter.transactionSyncQueued((tx) =>
      tx.runSync(
        "UPDATE closure_pi_admission_latch SET latched=1,reason='git-restore:pending' WHERE singleton=1",
      ),
    );
    expect(() => assertNoPendingNativeRestore(project)).toThrow('native-restore-pending');
    let admitted = false;
    await expect(
      Promise.resolve().then(() =>
        withProjectLock(project, () => {
          admitted = true;
        }),
      ),
    ).rejects.toThrow('native-restore-pending');
    expect(admitted).toBe(false);
  } finally {
    await opened.storage.close(BACKGROUND_CONTEXT);
  }
});

it('a missing table after completed bootstrap remains corruption and refuses admission', async () => {
  const { project, dbPath } = fixture();
  const opened = await openClosurePiStorage({
    dbPath,
    openMode: 'create',
    ownerId: 'bootstrap-test',
  });
  await opened.storage.close(BACKGROUND_CONTEXT);
  const db = new Database(dbPath);
  try {
    db.exec('DROP TABLE closure_pi_bindings');
  } finally {
    db.close();
  }
  expect(() => readNativeRestoreCheckpoint(project)).toThrow('no such table: closure_pi_bindings');
  await expect(Promise.resolve().then(() => withProjectLock(project, () => 42))).rejects.toThrow(
    'no such table: closure_pi_bindings',
  );
});

it('canonical initialization inside a held source lock does not wait for that same lock', async () => {
  const { project, dbPath } = fixture();
  await withProjectLock(project, async () => {
    const opened = await openClosurePiStorage({
      dbPath,
      openMode: 'create',
      ownerId: 'bootstrap-test',
    });
    try {
      expect(readNativeRestoreCheckpoint(project)).toBeUndefined();
    } finally {
      await opened.storage.close(BACKGROUND_CONTEXT);
    }
  });
});

it('bootstrap waiting preserves the existing project writer FIFO', async () => {
  const { project, dbPath } = fixture();
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const order: string[] = [];
  const first = withProjectLock(project, async () => {
    order.push('first');
    entered();
    await held;
    order.push('released');
  });
  await started;
  const opening = openClosurePiStorage({ dbPath, openMode: 'create', ownerId: 'bootstrap-test' });
  const second = withProjectLock(project, () => {
    order.push('second');
  });
  const third = withProjectLock(project, () => {
    order.push('third');
  });
  const opened = await opening;
  try {
    expect(order).toEqual(['first']);
    release();
    await Promise.all([first, second, third]);
    expect(order).toEqual(['first', 'released', 'second', 'third']);
  } finally {
    release();
    await opened.storage.close(BACKGROUND_CONTEXT);
  }
});

it('a genuine native restore original and checkpoint remain pending after bootstrap settles', async () => {
  const { project, dbPath } = fixture();
  const owner = createNativeRestoreWriteOwner(
    { projectPath: project, targetOid: 'a'.repeat(40), actionId: 'bootstrap-pending' },
    { projectPath: project, assertCurrent() {} },
    { namespace: 'project', workId: 'work-bootstrap', registryId: '10001' },
  );
  sealProjectWritesForRestore(owner);
  for (const kind of [
    'agent',
    'native',
    'materials',
    'backup',
    'transcripts',
    'watchers',
  ] as const) {
    owner.attach(kind, { assertSealed() {}, async drain() {}, release() {} });
  }
  await owner.drain();
  try {
    const locator = await writeNativeRestoreOriginal(owner, {
      version: 1,
      state: 'protection-failed',
      phase: 'native-original',
      effect: 'none',
      projectPath: project,
      actionId: owner.request.actionId,
      selectedOid: owner.request.targetOid,
      work: owner.work,
      invalidation: { state: 'not-started' },
      reconcile: { state: 'not-started' },
    });
    expect(readNativeRestoreCheckpoint(project)?.locator).toEqual(locator);
    expect(readNativeRestoreCheckpoint(project, owner.request.actionId)?.locator).toEqual(locator);
    expect(() => assertNoPendingNativeRestore(project)).toThrow('native-restore-pending');
  } finally {
    await owner.release();
  }
  await expect(Promise.resolve().then(() => withProjectLock(project, () => 42))).rejects.toThrow(
    'native-restore-pending',
  );
  const db = new Database(dbPath);
  try {
    // Deliberately corrupt the genuine persisted facts; these are refusal cases.
    db.pragma('foreign_keys = OFF');
    db.exec('UPDATE closure_pi_admission_latch SET latched=0,reason=NULL');
    const row = db
      .prepare(
        'SELECT conversation_id,request_id,record_json FROM closure_pi_workbench_checkpoints',
      )
      .get() as { conversation_id: string; request_id: string; record_json: string };
    const record = JSON.parse(row.record_json);
    const update = db.prepare(
      'UPDATE closure_pi_workbench_checkpoints SET record_json=? WHERE conversation_id=? AND request_id=?',
    );
    expectEquivalent(project, 'native-restore-pending');
    update.run(JSON.stringify({ ...record, version: 2 }), row.conversation_id, row.request_id);
    expectEquivalent(project, 'native-restore-checkpoint-corrupt');
    update.run(
      JSON.stringify({ ...record, locator: { ...record.locator, bindingSha256: '0'.repeat(64) } }),
      row.conversation_id,
      row.request_id,
    );
    expectEquivalent(project, 'native-restore-original-conflict');
    update.run(row.record_json, row.conversation_id, row.request_id);
    db.prepare('INSERT INTO closure_pi_workbench_checkpoints VALUES(?,?,?)').run(
      row.conversation_id,
      `${row.request_id}:duplicate`,
      row.record_json,
    );
    expectEquivalent(project, 'native-restore-action-or-pending-ambiguous');
    db.prepare('DELETE FROM closure_pi_workbench_checkpoints WHERE request_id=?').run(
      `${row.request_id}:duplicate`,
    );
    update.run(JSON.stringify({ ...record, terminal: true }), row.conversation_id, row.request_id);
    expectEquivalent(project);
    db.exec('DELETE FROM closure_pi_workbench_checkpoints');
    expect(readNativeRestoreCheckpoint(project)?.result).toMatchObject({
      state: 'refused-before-checkout',
      effect: 'none',
      phase: 'native-original',
    });
    expectEquivalent(project, 'native-restore-pending');
    db.prepare('UPDATE closure_pi_bindings SET payload_hash=?').run('0'.repeat(64));
    expectEquivalent(project, 'native-restore-original-conflict');
    expect(db.prepare('SELECT COUNT(*) AS n FROM entries').get()).toEqual({ n: 1 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM closure_pi_attempts').get()).toEqual({ n: 0 });
  } finally {
    db.close();
  }
});
