import { randomUUID } from 'node:crypto';
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai';
import { SqliteStorage } from '@earendil-works/pi-durable/storage/sqlite';
import type { IpcMainInvokeEvent } from 'electron';
import { afterEach, expect, it, vi } from 'vitest';
import { resolveClosureDataDir } from '@closure/shell-core/bootstrap/closureUserDirs';

const state = vi.hoisted(() => ({
  home: process.env.HOME ?? '',
  beforeStat: undefined as ((file: string) => void) | undefined,
}));
vi.mock('node:os', async (original) => ({
  ...(await original<typeof import('node:os')>()),
  homedir: () => state.home,
}));
vi.mock('node:fs', async (original) => {
  const actual = await original<typeof import('node:fs')>();
  return {
    ...actual,
    lstatSync: (...args: Parameters<typeof actual.lstatSync>) => {
      state.beforeStat?.(String(args[0]));
      return actual.lstatSync(...args);
    },
  };
});
vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => path.join(state.home, '.test-appdata') },
  ipcMain: { handle() {} },
  BrowserWindow: { getAllWindows: () => [] },
}));

import {
  openClosurePiDurableRuntime,
  type ClosurePiDurableRuntime,
} from '@closure/pi-runtime-host/runtime/piDurable/factory';
import * as factory from '@closure/pi-runtime-host/runtime/piDurable/factory';
import { BetterSqliteAdapter } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import { FenceViolationError, OwnerFence } from '@closure/pi-runtime-host/runtime/piDurable/ownerFence';
import { captureGlobalMaterialStartup } from '../../main/bootstrap/globalMaterialFirstRelease';
import * as readers from '../../main/bootstrap/globalMaterialLegacyState';
import * as native from '../../main/runtime/piDurable/globalMaterialOwner';
import { closeDb } from '@closure/storage-engine/db';
import { bindGlobalMaterialOwner } from '../../main/db/materialIndexer';
import { createMaterialIpcHandlers } from '../../main/ipc/materialIpc';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { materialIdFor } from '../../main/ipc/toolHandlers/materialIngest';
import { prepareLegacyAuthorFixture, legacyAuthorPreimages } from './legacyAuthorFixture';
import { initializeSupportedPreBindingNativeJournal } from './supportedNativeExistingFixture';

const runtimes = new Set<ClosurePiDurableRuntime>();
const owners = new Set<native.GlobalMaterialOwnerRuntime>();
const connections = new Set<BetterSqliteAdapter>();
function directory() {
  const configured = process.env.NATIVE_OWNER_FOUNDATION_TEST_ROOT;
  const parent =
    configured && path.isAbsolute(configured)
      ? configured
      : process.getBuiltinModule('node:os').tmpdir();
  return mkdtempSync(path.join(parent, '正常关闭-'));
}
function gate() {
  let release!: () => void, entered!: () => void;
  return {
    started: new Promise<void>((resolve) => {
      entered = resolve;
    }),
    waiting: new Promise<void>((resolve) => {
      release = resolve;
    }),
    enter: () => entered(),
    release: () => release(),
  };
}
function read<T>(file: string, sql: string): T[] {
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    return db.prepare(sql).all() as T[];
  } finally {
    db.close();
  }
}
const ownerRow = (file: string) =>
  read<{ owner_id: string; owner_epoch: number; lease_expires_at_ms: number }>(
    file,
    'SELECT * FROM closure_pi_owner',
  )[0];
async function open(file: string, create = false, onReport?: (error: unknown) => void) {
  const runtime = await openClosurePiDurableRuntime({
    dbPath: file,
    ownerId: randomUUID(),
    actor: 'author',
    models: createModels(),
    openMode: create ? 'create' : 'existing-only',
    onReport,
  });
  runtimes.add(runtime);
  return runtime;
}
async function close(runtime: ClosurePiDurableRuntime) {
  try {
    await runtime.close();
  } finally {
    runtimes.delete(runtime);
  }
}
async function entry(runtime: ClosurePiDurableRuntime, body: string) {
  return runtime.harness.commit(async (tx) => {
    const conversation = await tx.createConversation({ ownership: { kind: 'ownerless' } });
    return tx.appendEntry(conversation.id, { kind: 'clean-close-test', data: { body } });
  }, BACKGROUND_CONTEXT);
}
function caller() {
  const mainFrame = {};
  return {
    sender: { id: 91, mainFrame, isDestroyed: () => false, once() {} },
    senderFrame: mainFrame,
  } as unknown as IpcMainInvokeEvent;
}
function legacy() {
  const root = directory(),
    home = path.join(root, '作者主页');
  mkdirSync(home);
  state.home = home;
  allowPath(home);
  const namespace = resolveClosureDataDir({ homedir: home }),
    userData = path.join(root, '应用资料');
  const roots = {
    registryStateRoot: path.join(namespace, 'data'),
    materialsRoot: path.join(namespace, 'materials'),
  };
  const fixture = prepareLegacyAuthorFixture(roots),
    startup = captureGlobalMaterialStartup(roots.registryStateRoot, userData),
    event = caller();
  const status = startup.getGlobalLibraryStatus!(event, native, readers);
  if (status.state !== 'initializable') throw new Error(JSON.stringify(status));
  return {
    root,
    home,
    namespace,
    userData,
    roots,
    fixture,
    startup,
    event,
    key: status.snapshotKey,
    file: native.globalMaterialOwnerDbPath(roots),
  };
}
async function initialize(f: ReturnType<typeof legacy>) {
  const owner = await f.startup.initializeGlobalLibrary!(f.event, f.key, native, () => {}, readers);
  owners.add(owner);
  return owner;
}
function messages(error: unknown): string {
  return error instanceof AggregateError
    ? `${error.message} ${error.errors.map(messages).join(' ')}`
    : error instanceof Error
      ? error.message
      : String(error);
}
async function competitor(file: string) {
  const db = BetterSqliteAdapter.open(file);
  try {
    OwnerFence.acquire(db, { ownerId: randomUUID(), leaseDurationMs: 60_000, now: Date.now });
  } finally {
    await db.close();
  }
}
afterEach(async () => {
  state.beforeStat = undefined;
  vi.restoreAllMocks();
  for (const runtime of runtimes) await runtime.close().catch(() => undefined);
  runtimes.clear();
  for (const owner of owners) await owner.closeForMaintenance().catch(() => undefined);
  owners.clear();
  for (const connection of connections) await connection.close();
  connections.clear();
  closeDb();
  revokePath(state.home);
});

it('clean normal close permits immediate distinct owner with unchanged real time and native data', async () => {
  const file = path.join(directory(), 'native.sqlite'),
    first = await open(file, true);
  await entry(first, 'final durable body');
  const before = ownerRow(file),
    records = read(file, 'SELECT * FROM entries ORDER BY id');
  expect(before.lease_expires_at_ms).toBeGreaterThan(Date.now());
  await close(first);
  // No clock replacement, wait, lease SQL, owner reuse or retry. Old source fails here.
  const second = await open(file);
  expect(Date.now()).toBeLessThan(before.lease_expires_at_ms);
  expect(second.owner.lease.ownerId).not.toBe(first.owner.lease.ownerId);
  expect(second.owner.lease.epoch).toBeGreaterThan(first.owner.lease.epoch);
  expect(read(file, 'SELECT * FROM entries ORDER BY id')).toEqual(records);
  await close(second);
});

it('pending admitted native commit seals admission and retains lease until final writes settle', async () => {
  const file = path.join(directory(), 'pending.sqlite'),
    first = await open(file, true),
    barrier = gate();
  const pending = first.harness.commit(async (tx) => {
    const conversation = await tx.createConversation({ ownership: { kind: 'ownerless' } });
    barrier.enter();
    await barrier.waiting;
    await tx.appendEntry(conversation.id, { kind: 'final-write', data: { retained: true } });
  }, BACKGROUND_CONTEXT);
  await barrier.started;
  const before = ownerRow(file),
    closing = first.close();
  let settled = false;
  void closing.then(() => {
    settled = true;
  });
  await expect(entry(first, 'too late')).rejects.toThrow();
  expect(settled).toBe(false);
  expect(ownerRow(file)).toEqual(before);
  await expect(open(file)).rejects.toMatchObject({ reason: 'owner-conflict' });
  barrier.release();
  await pending;
  await closing;
  runtimes.delete(first);
  expect(read(file, "SELECT * FROM entries WHERE record LIKE '%final-write%'")).toHaveLength(1);
  await close(await open(file));
});

it.each(['before-commit', 'after-commit'] as const)(
  'failed native %s drain retains protection and the original close failure',
  async (phase) => {
    const file = path.join(directory(), 'uncertain.sqlite'),
      first = await open(file, true);
    const before = ownerRow(file);
    if (phase === 'before-commit')
      first.adapter.setCommitPhaseFaultInjector(() => new Error('uncertain native commit'));
    else first.adapter.setCommitFaultInjector(() => new Error('uncertain native commit'));
    await expect(entry(first, 'uncertain retained outcome')).rejects.toThrow();
    await expect(first.close()).rejects.toThrow('native-runtime-close-failed');
    await expect(first.close()).rejects.toThrow('native-runtime-close-failed');
    runtimes.delete(first);
    expect(ownerRow(file)).toEqual(before);
    await expect(open(file)).rejects.toMatchObject({ reason: 'owner-conflict' });
    const count = read(file, 'SELECT * FROM entries').length;
    expect(count).toBe(phase === 'after-commit' ? 1 : 0);
  },
);

it('simultaneous close callers await the same actual native drain', async () => {
  const file = path.join(directory(), 'coalesce.sqlite'),
    first = await open(file, true),
    barrier = gate();
  const pending = first.harness.commit(async () => {
    barrier.enter();
    await barrier.waiting;
  }, BACKGROUND_CONTEXT);
  await barrier.started;
  const one = first.close(),
    two = first.close();
  let secondDone = false;
  void two.then(() => {
    secondDone = true;
  });
  await Promise.resolve();
  expect(secondDone).toBe(false);
  expect(two).toBe(one);
  barrier.release();
  await pending;
  await Promise.all([one, two]);
  runtimes.delete(first);
  await close(await open(file));
});

it('retired epoch fences old late writes before any successor and stale relinquishment cannot revoke a successor', async () => {
  const file = path.join(directory(), 'stale.sqlite'),
    first = await open(file, true),
    oldFence = first.owner;
  const stale = BetterSqliteAdapter.open(file);
  connections.add(stale);
  stale.setTransactionHooks({ fenceGuard: (tx) => oldFence.guard(tx) });
  await close(first);
  expect(() =>
    stale.transactionSync((tx) =>
      tx.runSync(
        "INSERT INTO closure_pi_boundary(conversation_id,kind,action,decided_at_ms) VALUES('late','late','hold',0)",
      ),
    ),
  ).toThrow(FenceViolationError);
  expect(read(file, "SELECT * FROM closure_pi_boundary WHERE conversation_id='late'")).toEqual([]);
  const second = await open(file),
    before = ownerRow(file);
  // Production exact-lease CAS through a real connection; no controller lease edits.
  stale.setTransactionHooks({});
  expect(stale.transactionSync((tx) => oldFence.relinquish(tx))).toBe(false);
  await first.close();
  expect(ownerRow(file)).toEqual(before);
  await entry(second, 'successor still owns');
  await close(second);
});

it('a transaction queued behind adapter close cannot write through its retained physical connection', async () => {
  const file = path.join(directory(), 'queue.sqlite'),
    first = await open(file, true),
    barrier = gate();
  const pending = first.adapter.transaction(async (tx) => {
    barrier.enter();
    await barrier.waiting;
    await tx.run('SELECT 1');
  });
  await barrier.started;
  const logicalClose = first.adapter.close();
  const late = first.adapter.transactionSyncQueued((tx) =>
    tx.runSync(
      "INSERT INTO closure_pi_boundary(conversation_id,kind,action,decided_at_ms) VALUES('late','late','hold',0)",
    ),
  );
  const assertion = expect(late).rejects.toThrow('closed');
  barrier.release();
  await pending;
  await logicalClose;
  await assertion;
  await close(first);
  expect(read(file, "SELECT * FROM closure_pi_boundary WHERE conversation_id='late'")).toEqual([]);
});

it('failed actual checkpoint closes the connection without retiring the owner lease', async () => {
  const file = path.join(directory(), 'checkpoint.sqlite'),
    first = await open(file, true);
  await entry(first, 'retained before checkpoint failure');
  const before = ownerRow(file),
    actual = Database.prototype.pragma;
  vi.spyOn(Database.prototype, 'pragma').mockImplementation(function (
    this: Database.Database,
    source,
    options,
  ) {
    if (source === 'wal_checkpoint(TRUNCATE)') throw new Error('checkpoint-close-cause');
    return actual.call(this, source, options);
  });
  let error: unknown;
  try {
    await close(first);
  } catch (caught) {
    error = caught;
  }
  vi.restoreAllMocks();
  expect(messages(error)).toContain('checkpoint-close-cause');
  expect(ownerRow(file)).toEqual(before);
  await expect(first.adapter.all('SELECT 1')).rejects.toThrow('closed');
  await expect(open(file)).rejects.toMatchObject({ reason: 'owner-conflict' });
  expect(read(file, 'SELECT * FROM entries')).toHaveLength(1);
});

it('actual owner close after explicit identity initialization and ordinary intake immediately reopens in unchanged C4 with same binding and author data', async () => {
  const root = directory(),
    home = path.join(root, '作者主页');
  mkdirSync(home);
  state.home = home;
  allowPath(home);
  const namespace = resolveClosureDataDir({ homedir: home }),
    userData = path.join(root, '应用资料');
  const roots = {
    registryStateRoot: path.join(namespace, 'data'),
    materialsRoot: path.join(namespace, 'materials'),
  };
  const fixture = prepareLegacyAuthorFixture(roots),
    startup = captureGlobalMaterialStartup(roots.registryStateRoot, userData),
    event = caller();
  const status = startup.getGlobalLibraryStatus!(event, native, readers);
  if (status.state !== 'initializable') throw new Error(JSON.stringify(status));
  const owner = await startup.initializeGlobalLibrary!(
    event,
    status.snapshotKey,
    native,
    () => {},
    readers,
  );
  owners.add(owner);
  bindGlobalMaterialOwner(owner);
  expect(legacyAuthorPreimages(roots)).toEqual(fixture.before);
  const input = path.join(home, 'separate.txt');
  writeFileSync(input, '单独普通作者摄取。'.repeat(250));
  const handlers = createMaterialIpcHandlers({ event });
  expect((await handlers.importMaterials({ scope: 'global', absolutePaths: [input] })).ok).toBe(
    true,
  );
  const file = native.globalMaterialOwnerDbPath(roots),
    binding = owner.binding,
    entries = read(file, 'SELECT * FROM entries ORDER BY id');
  const preclose = ownerRow(file);
  await owner.closeForMaintenance();
  owners.delete(owner);
  closeDb();
  const c4 = (await import(
    /* @vite-ignore */ pathToFileURL(
      path.join(
        process.env.ADOPTION_C4_ROOT || path.resolve('../../../..'),
        'apps/desktop/client/shell/main/bootstrap/globalMaterialFirstRelease.ts',
      ),
    ).href
  )) as typeof import('../../main/bootstrap/globalMaterialFirstRelease');
  const reopened = await c4
    .captureGlobalMaterialStartup(roots.registryStateRoot, userData)
    .openOwner();
  owners.add(reopened);
  if (process.env.ADOPTION_C4_ROOT) expect(ownerRow(file).owner_id).not.toBe(preclose.owner_id);
  else expect(ownerRow(file).owner_id).toBe(preclose.owner_id);
  expect(Date.now()).toBeLessThan(preclose.lease_expires_at_ms);
  expect(ownerRow(file).owner_epoch).toBeGreaterThan(preclose.owner_epoch);
  expect(reopened.binding).toEqual(binding);
  expect(read(file, 'SELECT * FROM entries ORDER BY id')).toEqual(entries);
  expect(legacyAuthorPreimages(roots).files).toEqual(fixture.before.files);
});

it.each(['pending', 'failed'] as const)(
  'actual global resource %s drain never releases its lease early',
  async (kind) => {
    const f = legacy(),
      owner = await initialize(f),
      barrier = gate(),
      before = ownerRow(f.file);
    let resourceClosed = false;
    owner.attachResource({
      closed: () => {
        resourceClosed = true;
      },
      seal: () => ({
        assertSealed() {},
        release() {},
        async drain() {
          barrier.enter();
          await barrier.waiting;
          if (kind === 'failed') throw new Error('resource-drain-failed');
        },
      }),
    });
    const closing = owner.closeForMaintenance(),
      observed = closing.then(
        () => undefined,
        (error) => error,
      );
    await barrier.started;
    expect(ownerRow(f.file)).toEqual(before);
    await expect(competitor(f.file)).rejects.toMatchObject({ reason: 'owner-conflict' });
    barrier.release();
    const error = await observed;
    owners.delete(owner);
    if (kind === 'failed') {
      expect(resourceClosed).toBe(false);
      expect(messages(error)).toContain('resource-drain-failed');
      expect(ownerRow(f.file)).toEqual(before);
      await expect(competitor(f.file)).rejects.toMatchObject({ reason: 'owner-conflict' });
    } else {
      expect(resourceClosed).toBe(true);
      expect(error).toBeUndefined();
      expect(ownerRow(f.file).owner_epoch).toBeGreaterThan(before.owner_epoch);
    }
  },
);

it('CR234 rejects Windows drive-relative escape while retaining namespace colon data without reading author files', () => {
  const f = legacy(),
    db = new Database(f.fixture.registryFile);
  try {
    const row = db
      .prepare("SELECT provenance_json FROM closure_material WHERE source_path='retained.txt'")
      .get() as { provenance_json: string };
    const update = (source: string) =>
      db
        .prepare(
          "UPDATE closure_material SET source_path=?,material_id=?,provenance_json=? WHERE status='ready'",
        )
        .run(
          source,
          materialIdFor('global', source),
          JSON.stringify({ ...JSON.parse(row.provenance_json), sourcePath: source }),
        );
    update('D:outside.txt');
    expect(() => readers.readGlobalMaterialLegacySnapshot(f.roots)).toThrow(
      'material path escapes root',
    );
    update('chapter:notes.txt');
    expect(readers.readGlobalMaterialLegacySnapshot(f.roots).materialCount).toBe(3);
  } finally {
    db.close();
  }
});

it.each(['author', 'witness', 'cleanup'] as const)(
  'CR236 final shared %s veto awaits real unpublished owner close and CR239 does not call the binding ready',
  async (kind) => {
    const f = legacy();
    let returned: native.GlobalMaterialOwnerRuntime | undefined,
      live = true,
      closeDone = false;
    const seam = {
      ...native,
      async initializeGlobalMaterialOwnerForAuthor(
        ...args: Parameters<typeof native.initializeGlobalMaterialOwnerForAuthor>
      ) {
        const owner = await native.initializeGlobalMaterialOwnerForAuthor(...args);
        returned = owner;
        owners.add(owner);
        const closeActual = owner.closeForMaintenance.bind(owner);
        const result = {
          ...owner,
          closeForMaintenance: async () => {
            const receipt = await closeActual();
            closeDone = true;
            if (kind === 'cleanup') throw new Error('cleanup-cause');
            return receipt;
          },
          captureReadWitness: () => {
            if (kind === 'witness') throw new Error('read-witness-cause');
            return owner.captureReadWitness();
          },
        };
        if (kind !== 'witness') live = false;
        return result;
      },
    };
    let error: unknown;
    try {
      await f.startup.initializeGlobalLibrary!(
        f.event,
        f.key,
        seam,
        () => {
          if (!live) throw new Error('late-author-cause');
        },
        readers,
      );
    } catch (caught) {
      error = caught;
    }
    expect(messages(error)).toContain(
      kind === 'witness' ? 'read-witness-cause' : 'late-author-cause',
    );
    if (kind === 'cleanup') expect(messages(error)).toContain('cleanup-cause');
    expect(closeDone).toBe(true);
    expect(() => returned!.captureReadWitness()).toThrow('sealed');
    expect(native.readGlobalMaterialOwnerBinding(f.roots)).toBeDefined();
    expect(f.startup.getGlobalLibraryStatus!(f.event, native, readers).state).toBe(
      'recovery-required',
    );
    expect(legacyAuthorPreimages(f.roots)).toEqual(f.fixture.before);
  },
);

it('CR237 schema and actual adapter close failures retain both diagnostics and uncertainty', async () => {
  const f = legacy(),
    original = BetterSqliteAdapter.prototype.close;
  vi.spyOn(SqliteStorage, 'open').mockRejectedValueOnce(new Error('schema-primary-cause'));
  vi.spyOn(BetterSqliteAdapter.prototype, 'close').mockImplementationOnce(async function (
    this: BetterSqliteAdapter,
  ) {
    await original.call(this);
    throw new Error('close-secondary-cause');
  });
  let error: unknown;
  try {
    await initialize(f);
  } catch (caught) {
    error = caught;
  }
  expect(messages(error)).toContain('schema-primary-cause');
  expect(messages(error)).toContain('close-secondary-cause');
  expect(existsSync(f.file)).toBe(true);
  expect(existsSync(path.join(f.userData, 'global-material-native-journal.expected'))).toBe(true);
  expect(legacyAuthorPreimages(f.roots)).toEqual(f.fixture.before);
});

it.each(['legacy', 'inert', 'bound'] as const)(
  'CR238 invalid current main frame cannot read %s status metadata',
  async (kind) => {
    const f = legacy();
    if (kind === 'inert') {
      // The retained helper requires new roots. Preserve this legacy directory,
      // then give it a new ordinary materials directory without seeding authority.
      renameSync(f.roots.materialsRoot, f.roots.materialsRoot + '.legacy-retained');
      await initializeSupportedPreBindingNativeJournal(f.roots);
    }
    if (kind === 'bound') await initialize(f);
    const startup =
      kind === 'inert'
        ? captureGlobalMaterialStartup(f.roots.registryStateRoot, f.userData)
        : f.startup;
    if (kind !== 'legacy')
      expect(startup.getGlobalLibraryStatus!(f.event, native, readers)).toEqual({ state: 'ready' });
    if (kind === 'inert') {
      expect(existsSync(path.join(f.userData, 'global-material-native-journal.expected'))).toBe(
        false,
      );
      expect(
        read(
          native.globalMaterialOwnerDbPath(f.roots),
          'SELECT * FROM closure_pi_native_owner_binding',
        ),
      ).toEqual([]);
    }
    const readBinding = vi.spyOn(native, 'readGlobalMaterialOwnerBinding'),
      readSnapshot = vi.spyOn(readers, 'readGlobalMaterialLegacySnapshot'),
      qualify = vi.spyOn(native, 'captureGlobalMaterialLegacyAdoptionQualification');
    const invalid = { ...f.event, senderFrame: {} } as IpcMainInvokeEvent;
    expect(() => startup.getGlobalLibraryStatus!(invalid, native, readers)).toThrow(
      'untrusted-frame',
    );
    expect(readBinding).not.toHaveBeenCalled();
    expect(readSnapshot).not.toHaveBeenCalled();
    expect(qualify).not.toHaveBeenCalled();
  },
);

it('CR239 cached failed ordinary opening cannot be reported ready or retried by status', async () => {
  const f = legacy(),
    owner = await initialize(f);
  await owner.closeForMaintenance();
  owners.delete(owner);
  const startup = captureGlobalMaterialStartup(f.roots.registryStateRoot, f.userData);
  const opening = vi
    .spyOn(factory, 'openClosurePiDurableRuntime')
    .mockRejectedValueOnce(new Error('ordinary-open-cached-failure'));
  await expect(startup.openOwner()).rejects.toThrow('ordinary-open-cached-failure');
  expect(startup.getGlobalLibraryStatus!(f.event, native, readers)).toMatchObject({
    state: 'recovery-required',
    message: 'ordinary-open-cached-failure',
  });
  expect(startup.getGlobalLibraryStatus!(f.event, native, readers).state).toBe('recovery-required');
  expect(opening).toHaveBeenCalledTimes(1);
  await expect(startup.openOwner()).rejects.toThrow('ordinary-open-cached-failure');
  expect(opening).toHaveBeenCalledTimes(1);
});

it.each(['-wal', '-shm', '-journal'] as const)(
  'CR240 redirected registry %s sidecar is refused before SQLite opens it',
  (suffix) => {
    const f = legacy(),
      outside = path.join(f.root, 'retained-outside'),
      sidecar = f.fixture.registryFile + suffix;
    if (existsSync(sidecar)) renameSync(sidecar, sidecar + '.fixture-retained');
    const before = readFileSync(f.fixture.registryFile);
    writeFileSync(outside, 'unchanged external bytes');
    linkSync(outside, sidecar);
    expect(() => readers.readGlobalMaterialLegacySnapshot(f.roots)).toThrow('registry-identity');
    expect(readFileSync(outside, 'utf8')).toBe('unchanged external bytes');
    expect(readFileSync(f.fixture.registryFile)).toEqual(before);
  },
);

it('CR240 observable ordinary registry sidecar replacement during the snapshot is refused', () => {
  const f = legacy(),
    sidecar = f.fixture.registryFile + '-journal';
  writeFileSync(sidecar, '');
  let count = 0;
  state.beforeStat = (file) => {
    if (file !== sidecar) return;
    if (++count === 4) {
      renameSync(sidecar, sidecar + '.retained');
      writeFileSync(sidecar, '');
    }
  };
  expect(() => readers.readGlobalMaterialLegacySnapshot(f.roots)).toThrow('sidecar-replaced');
  state.beforeStat = undefined;
  expect(existsSync(sidecar + '.retained')).toBe(true);
});

it('CR235 entire initialization joins the existing shutdown barrier and shutdown refuses a new native initialization before effects', async () => {
  const f = legacy(),
    barrier = gate(),
    actual = SqliteStorage.open;
  vi.spyOn(SqliteStorage, 'open').mockImplementationOnce(async (adapter) => {
    barrier.enter();
    await barrier.waiting;
    return actual(adapter);
  });
  const pending = initialize(f),
    observed = pending.then(
      (owner) => owner,
      (error) => error,
    );
  await barrier.started;
  let done = false;
  const shutdown = native.closeAllGlobalMaterialOwners(),
    terminal = shutdown.then(
      () => {
        done = true;
      },
      (error) => {
        done = true;
        return error;
      },
    );
  for (let i = 0; i < 10; i++) await Promise.resolve();
  expect(done).toBe(false);
  barrier.release();
  await observed;
  await terminal;
  owners.clear();
  const next = legacy();
  await expect(initialize(next)).rejects.toThrow('shutdown-in-progress');
  expect(existsSync(next.file)).toBe(false);
});

it.each(['outer', 'report'] as const)(
  'CR243 actual synchronous close report reentry joins the published promise and retains the %s drain veto',
  async (source) => {
    const file = path.join(directory(), 'report-reentry.sqlite'),
      report = new Error('actual-close-listener-report'),
      drain = new Error('observed-resource-drain-error');
    const reports: unknown[] = [];
    let reentrant: Promise<void> | undefined;
    const first: ClosurePiDurableRuntime = await open(file, true, (error) => {
      reports.push(error);
      reentrant = first.close(source === 'report' ? [drain] : []);
    });
    await entry(first, 'retained despite close report');
    const before = ownerRow(file),
      entries = read(file, 'SELECT * FROM entries ORDER BY id');
    // Actual Session close notifies this public listener synchronously; its real
    // containment path reports the throw through Harness onReport and reenters.
    first.harness.subscribeClose(() => {
      throw report;
    });
    const closing = first.close(source === 'outer' ? [drain] : []);
    expect(reports).toEqual([{ kind: 'listener_error', error: report }]);
    expect(reentrant).toBeDefined();
    const results = await Promise.allSettled([closing, reentrant!]);
    runtimes.delete(first);
    expect(results.map((result) => result.status)).toEqual(['fulfilled', 'fulfilled']);
    expect(reentrant).toBe(closing);
    expect(first.close()).toBe(closing);
    expect(ownerRow(file)).toEqual(before);
    expect(Date.now()).toBeLessThan(before.lease_expires_at_ms);
    expect(read(file, 'SELECT * FROM entries ORDER BY id')).toEqual(entries);
    await expect(first.adapter.all('SELECT 1')).rejects.toThrow('closed');
    await expect(open(file)).rejects.toMatchObject({ reason: 'owner-conflict' });
  },
);

it('CR243 later nonempty drain errors monotonically veto release while an actual admitted commit drains', async () => {
  const file = path.join(directory(), 'late-drain-veto.sqlite'),
    first = await open(file, true),
    barrier = gate();
  const pending = first.harness.commit(async (tx) => {
    const conversation = await tx.createConversation({ ownership: { kind: 'ownerless' } });
    barrier.enter();
    await barrier.waiting;
    await tx.appendEntry(conversation.id, { kind: 'final-before-veto', data: { retained: true } });
  }, BACKGROUND_CONTEXT);
  await barrier.started;
  const before = ownerRow(file),
    closing = first.close();
  const late = first.close([new Error('late-observed-drain-error')]),
    duplicate = first.close();
  expect(late).toBe(closing);
  expect(duplicate).toBe(closing);
  expect(ownerRow(file)).toEqual(before);
  barrier.release();
  await pending;
  await Promise.all([closing, late, duplicate]);
  runtimes.delete(first);
  expect(ownerRow(file)).toEqual(before);
  expect(Date.now()).toBeLessThan(before.lease_expires_at_ms);
  expect(read(file, "SELECT * FROM entries WHERE record LIKE '%final-before-veto%'")).toHaveLength(
    1,
  );
  await expect(first.adapter.all('SELECT 1')).rejects.toThrow('closed');
  await expect(open(file)).rejects.toMatchObject({ reason: 'owner-conflict' });
});

it('CR243 a late drain veto observed during the actual checkpoint is rechecked inside the terminal CAS callback', async () => {
  const file = path.join(directory(), 'checkpoint-veto.sqlite'),
    first = await open(file, true);
  await entry(first, 'final data remains committed');
  const before = ownerRow(file),
    entries = read(file, 'SELECT * FROM entries ORDER BY id'),
    actual = Database.prototype.pragma;
  let checkpoints = 0,
    late: Promise<void> | undefined;
  vi.spyOn(Database.prototype, 'pragma').mockImplementation(function (
    this: Database.Database,
    source,
    options,
  ) {
    const result = actual.call(this, source, options);
    if (source === 'wal_checkpoint(TRUNCATE)' && this.name === file) {
      checkpoints++;
      late = first.close([new Error('checkpoint-observed-drain-error')]);
    }
    return result;
  });
  const closing = first.close();
  await closing;
  await late;
  runtimes.delete(first);
  vi.restoreAllMocks();
  expect(checkpoints).toBe(1);
  expect(late).toBe(closing);
  expect(ownerRow(file)).toEqual(before);
  expect(Date.now()).toBeLessThan(before.lease_expires_at_ms);
  expect(read(file, 'SELECT * FROM entries ORDER BY id')).toEqual(entries);
  await expect(first.adapter.all('SELECT 1')).rejects.toThrow('closed');
  await expect(open(file)).rejects.toMatchObject({ reason: 'owner-conflict' });
});
