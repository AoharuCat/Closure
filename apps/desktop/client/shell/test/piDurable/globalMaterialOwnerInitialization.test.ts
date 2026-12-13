import { existsSync, lstatSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';
import * as factory from '../../main/runtime/piDurable/factory';
import * as schema from '../../main/runtime/piDurable/hostSchema';
import { BetterSqliteAdapter } from '../../main/runtime/piDurable/sqliteAdapter';
import {
  adoptGlobalMaterialOwner,
  bootstrapGlobalMaterialOwner,
  captureGlobalMaterialBootstrapQualification,
  captureGlobalMaterialLegacyAdoptionQualification,
  globalMaterialOwnerDbPath,
  openGlobalMaterialOwner,
  readGlobalMaterialOwnerBinding,
  type GlobalMaterialOwnerOptions,
  type GlobalMaterialOwnerRuntime,
  type GlobalMaterialRoots,
} from '../../main/runtime/piDurable/globalMaterialOwner';
import { boot, fixture, mainFrame, mutateDb, readDb } from './globalMaterialOwnerFixture';

const owned: GlobalMaterialOwnerRuntime[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const owner of owned.splice(0)) await owner.closeForMaintenance();
});
function qualification(roots: GlobalMaterialRoots) {
  // fixture() allocated an exclusive private namespace. This evidence is never
  // used after the owner's reservation: it deliberately requires DB absence.
  return captureGlobalMaterialBootstrapQualification(
    {
      kind: 'first-native-owner-release',
      releaseId: 'owned-cr186-fixture',
      assertNoPriorNativeOwner() {
        if (existsSync(globalMaterialOwnerDbPath(roots)))
          throw new Error('fixture-journal-already-reserved');
      },
    },
    { roots },
  );
}
async function initializer(mode: 'bootstrap' | 'adoption', roots: GlobalMaterialRoots) {
  if (mode === 'bootstrap') {
    const capture = qualification(roots);
    return (options: GlobalMaterialOwnerOptions) => bootstrapGlobalMaterialOwner(capture, options);
  }
  const previous = await boot(roots);
  await previous.closeForMaintenance();
  mutateDb(previous.dbPath, (db) => db.exec('DELETE FROM closure_pi_native_owner_binding'));
  const capture = captureGlobalMaterialLegacyAdoptionQualification(mainFrame().event, { roots });
  return (options: GlobalMaterialOwnerOptions) => adoptGlobalMaterialOwner(capture, options);
}
function track(pending: Promise<GlobalMaterialOwnerRuntime>) {
  void pending.then(
    (owner) => {
      owned.push(owner);
    },
    () => undefined,
  );
  return pending;
}
function replace(roots: GlobalMaterialRoots, part: 'materials' | 'registry' | 'journal') {
  const target =
    part === 'materials'
      ? roots.materialsRoot
      : part === 'registry'
        ? roots.registryStateRoot
        : globalMaterialOwnerDbPath(roots);
  const retained = `${target}-retained`;
  renameSync(target, retained);
  if (part === 'journal') writeFileSync(target, '');
  else mkdirSync(target);
  return retained;
}
function bindingRows(file: string): unknown[] {
  return readDb(file, (db) =>
    db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='closure_pi_native_owner_binding'",
      )
      .get()
      ? db.prepare('SELECT * FROM closure_pi_native_owner_binding').all()
      : [],
  );
}
function deferNativeOpen() {
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const actual = factory.openClosurePiDurableRuntime;
  vi.spyOn(factory, 'openClosurePiDurableRuntime').mockImplementationOnce(async (options) => {
    entered();
    await gate;
    // Resume the actual factory/storage/transaction/native adapter. No fake DB,
    // binding, authority, runtime or receipt is returned by this fault seam.
    return actual(options);
  });
  return { started, release };
}
function observeOpenedAdapters() {
  const adapters: BetterSqliteAdapter[] = [],
    actual = BetterSqliteAdapter.open;
  vi.spyOn(BetterSqliteAdapter, 'open').mockImplementation((...args) => {
    const adapter = actual(...args);
    adapters.push(adapter);
    return adapter;
  });
  return adapters;
}
function expectClosed(adapters: readonly BetterSqliteAdapter[]) {
  expect(adapters.length).toBeGreaterThan(0);
  for (const adapter of adapters)
    expect(() => adapter.transactionSync((tx) => tx.getSync('SELECT 1'))).toThrow(
      'BetterSqliteAdapter is closed',
    );
}

it.each(['materials', 'registry', 'journal'] as const)(
  'CR186 async bootstrap refuses %s replacement before binding and restart',
  async (part) => {
    const { roots } = fixture(),
      capture = qualification(roots),
      gate = deferNativeOpen();
    const pending = track(bootstrapGlobalMaterialOwner(capture, { roots }));
    const refused = expect(pending).rejects.toThrow(
      part === 'materials'
        ? 'root-witness-drift'
        : part === 'registry'
          ? 'missing-store'
          : 'journal-witness-drift',
    );
    await gate.started;
    const originalFile = globalMaterialOwnerDbPath(roots),
      retained = replace(roots, part);
    const retainedFile =
      part === 'registry'
        ? originalFile.replace(roots.registryStateRoot, retained)
        : part === 'journal'
          ? retained
          : originalFile;
    gate.release();
    await refused;
    expect(bindingRows(retainedFile)).toEqual([]);
    if (part !== 'registry') expect(bindingRows(originalFile)).toEqual([]);
    expect(() => readGlobalMaterialOwnerBinding(roots)).toThrow();
    // Neither replacement nor interrupted reservation can turn into fresh boot.
    await expect(bootstrapGlobalMaterialOwner(capture, { roots })).rejects.toThrow();
  },
);

it.each(['bootstrap', 'adoption'] as const)(
  'CR186 %s rechecks inside the real transaction before calling the extra veto',
  async (mode) => {
    const { roots } = fixture();
    const initialize = await initializer(mode, roots);
    const adapters = observeOpenedAdapters(),
      veto = vi.fn(),
      actual = schema.applyClosurePiHostSchema;
    vi.spyOn(schema, 'applyClosurePiHostSchema').mockImplementationOnce((tx, now) => {
      actual(tx, now);
      replace(roots, 'materials');
    });
    const pending = track(initialize({ roots, assertInitialBindingCurrent: veto }));
    await expect(pending).rejects.toThrow('root-witness-drift');
    expect(veto).not.toHaveBeenCalled();
    expect(bindingRows(globalMaterialOwnerDbPath(roots))).toEqual([]);
    expectClosed(adapters);
  },
);

it('CR186 the extra veto cannot bless a replacement made by its own callback', async () => {
  const { roots } = fixture(),
    capture = qualification(roots),
    adapters = observeOpenedAdapters();
  const veto = vi.fn(() => {
    replace(roots, 'materials');
  });
  await expect(
    bootstrapGlobalMaterialOwner(capture, { roots, assertInitialBindingCurrent: veto }),
  ).rejects.toThrow('root-witness-drift');
  expect(veto).toHaveBeenCalledTimes(1);
  expect(bindingRows(globalMaterialOwnerDbPath(roots))).toEqual([]);
  expectClosed(adapters);
});

it.each(['bootstrap', 'adoption'] as const)(
  'CR186 %s veto failure closes real acquired resources and preserves the original error',
  async (mode) => {
    const { roots } = fixture();
    const initialize = await initializer(mode, roots);
    const adapters = observeOpenedAdapters(),
      original = new Error('creation-negative-witness-changed');
    const options = {
      roots,
      assertInitialBindingCurrent: () => {
        throw original;
      },
    };
    const pending = track(initialize(options));
    await expect(pending).rejects.toBe(original);
    expect(bindingRows(globalMaterialOwnerDbPath(roots))).toEqual([]);
    expectClosed(adapters);
  },
);

it('CR186 no-drift bootstrap persists the captured physical identity and existing-open never invokes an enrollment veto', async () => {
  const { roots } = fixture(),
    capture = qualification(roots),
    veto = vi.fn(() => {
      // Post-reservation semantics: this is not the absence-requiring capture.
      expect(existsSync(globalMaterialOwnerDbPath(roots))).toBe(true);
    });
  const owner = await bootstrapGlobalMaterialOwner(capture, {
    roots,
    assertInitialBindingCurrent: veto,
  });
  owned.push(owner);
  expect(veto).toHaveBeenCalledTimes(1);
  const stat = lstatSync(roots.materialsRoot, { bigint: true });
  expect(owner.binding.rootWitness).toEqual({
    device: String(stat.dev),
    inode: String(stat.ino),
    birthtimeNs: String(stat.birthtimeNs),
  });
  const expected = owner.binding;
  await owner.closeForMaintenance();
  const reopened = await openGlobalMaterialOwner(expected, {
    roots,
    assertInitialBindingCurrent() {
      throw new Error('not-an-enrollment');
    },
  });
  owned.push(reopened);
  expect(reopened.binding).toEqual(expected);
});

it('CR186 no-drift legacy adoption still requires its captured inert qualification and permits a synchronous extra veto', async () => {
  const { roots } = fixture(),
    previous = await boot(roots);
  await previous.closeForMaintenance();
  mutateDb(previous.dbPath, (db) => db.exec('DELETE FROM closure_pi_native_owner_binding'));
  const capture = captureGlobalMaterialLegacyAdoptionQualification(mainFrame().event, { roots }),
    veto = vi.fn();
  const owner = await adoptGlobalMaterialOwner(capture, {
    roots,
    assertInitialBindingCurrent: veto,
  });
  owned.push(owner);
  expect(veto).toHaveBeenCalledTimes(1);
  expect(owner.binding.rootWitness).toEqual(previous.binding.rootWitness);
  expect(owner.binding.scope.storeId).not.toBe(previous.binding.scope.storeId);
});

it('CR186 refuses async veto before invoking it', async () => {
  const { roots } = fixture(),
    capture = qualification(roots),
    adapters = observeOpenedAdapters();
  let invoked = false;
  await expect(
    bootstrapGlobalMaterialOwner(capture, {
      roots,
      assertInitialBindingCurrent: async () => {
        invoked = true;
      },
    }),
  ).rejects.toThrow('initial-binding-veto-must-be-synchronous');
  expect(invoked).toBe(false);
  expect(bindingRows(globalMaterialOwnerDbPath(roots))).toEqual([]);
  expectClosed(adapters);
});

it.each(['object', 'callable'] as const)(
  'CR186 refuses a returned %s thenable without committing authority',
  async (kind) => {
    const { roots } = fixture(),
      capture = qualification(roots),
      adapters = observeOpenedAdapters();
    const then = vi.fn();
    const returned = kind === 'object' ? { then } : Object.assign(() => undefined, { then });
    await expect(
      bootstrapGlobalMaterialOwner(capture, { roots, assertInitialBindingCurrent: () => returned }),
    ).rejects.toThrow('initial-binding-veto-must-be-synchronous');
    expect(then).not.toHaveBeenCalled();
    expect(bindingRows(globalMaterialOwnerDbPath(roots))).toEqual([]);
    expectClosed(adapters);
  },
);

it('CR192 an already-rejected native Promise from a normal veto is owned but still refuses and rolls back', async () => {
  const { roots } = fixture(),
    capture = qualification(roots),
    adapters = observeOpenedAdapters();
  const unhandled: unknown[] = [],
    original = new Error('invalid-native-promise-veto');
  const observe = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', observe);
  try {
    await expect(
      bootstrapGlobalMaterialOwner(capture, {
        roots,
        assertInitialBindingCurrent() {
          return Promise.reject(original);
        },
      }),
    ).rejects.toThrow('initial-binding-veto-must-be-synchronous');
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    expect(unhandled).toEqual([]);
    expect(bindingRows(globalMaterialOwnerDbPath(roots))).toEqual([]);
    expectClosed(adapters);
  } finally {
    process.removeListener('unhandledRejection', observe);
  }
});
