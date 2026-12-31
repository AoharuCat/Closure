// Consolidated M4 (globalMaterialOwnerFoundation, globalMaterialOwnerInitialization,
// globalMaterialOwnerLifecycle): zero mocks.
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openClosurePiDurableRuntime } from '@closure/pi-runtime-host/runtime/piDurable/factory';
import * as factory from '@closure/pi-runtime-host/runtime/piDurable/factory';
import * as schema from '@closure/pi-runtime-host/runtime/piDurable/hostSchema';
import {
  CLOSURE_PI_HOST_SCHEMA_VERSION,
  applyClosurePiHostSchema,
} from '@closure/pi-runtime-host/runtime/piDurable/hostSchema';
import {
  adoptGlobalMaterialOwner,
  bootstrapGlobalMaterialOwner,
  captureGlobalMaterialBootstrapQualification,
  captureGlobalMaterialLegacyAdoptionQualification,
  closeAllGlobalMaterialOwners,
  globalMaterialOwnerDbPath,
  openGlobalMaterialOwner,
  readGlobalMaterialOwnerBinding,
  type GlobalMaterialOwnerOptions,
  type GlobalMaterialOwnerRuntime,
  type GlobalMaterialRoots,
} from '../../main/runtime/piDurable/globalMaterialOwner';
import { BetterSqliteAdapter } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import {
  OwnerFence,
  OwnerRejectedError,
  FenceViolationError,
} from '@closure/pi-runtime-host/runtime/piDurable/ownerFence';
import { ClosurePiAuthority } from '@closure/pi-runtime-host/runtime/piDurable/authority';
import { readNativeWorkbenchTaskOrigin } from '../../main/runtime/piDurable/nativeWorkbenchTaskOrigin';
import { openClosurePiStorage } from '@closure/pi-runtime-host/runtime/piDurable/storage';
import {
  sealProjectWritesForRestore,
  withProjectLock,
} from '@closure/storage-engine/fs/projectWriteLock';
import { createNativeRestoreWriteOwner } from '@closure/pi-runtime-host/runtime/piDurable/nativeRestoreAuthorWrite';
import {
  boot,
  fixture,
  mainFrame,
  mutateDb,
  readDb,
  unknownOccurrence,
} from './globalMaterialOwnerFixture';

describe('globalMaterialOwnerFoundation', () => {
  it('bootstrap commits only native schema and qualified metadata before exposing a runtime', async () => {
    const { roots } = fixture(),
      owner = await boot(roots);
    try {
      expect(owner.dbPath.startsWith(roots.materialsRoot)).toBe(false);
      expect(
        readDb(owner.dbPath, (db) =>
          [
            'entries',
            'submissions',
            'conversations',
            'closure_pi_authority',
            'closure_pi_attempts',
            'closure_pi_occurrences',
          ].map((table) => db.prepare(`SELECT count(*) AS count FROM ${table}`).get()),
        ),
      ).toEqual(Array.from({ length: 6 }, () => ({ count: 0 })));
      expect(readGlobalMaterialOwnerBinding(roots)).toEqual(owner.binding);
      const foreignLocator = { ...roots, materialsRoot: path.dirname(roots.materialsRoot) };
      await expect(
        openGlobalMaterialOwner(owner.binding, { roots: foreignLocator }),
      ).rejects.toThrow();
      expect(() => readGlobalMaterialOwnerBinding(foreignLocator)).toThrow();
      expect(owner.binding.scope).toMatchObject({
        kind: 'global-materials',
        libraryGeneration: 1,
        rootBindingRevision: 1,
      });
    } finally {
      await owner.closeForMaintenance();
    }
  });

  it('missing expected journal refuses without creating a directory and a JSON bootstrap flag cannot initialize it', async () => {
    const first = fixture(),
      owner = await boot(first.roots),
      expected = owner.binding;
    await owner.closeForMaintenance();
    const missing = fixture();
    await expect(openGlobalMaterialOwner(expected, { roots: missing.roots })).rejects.toThrow(
      'expected-journal-missing',
    );
    await expect(
      bootstrapGlobalMaterialOwner(
        { kind: 'trusted-initial-library-bootstrap', assertCurrent() {} },
        { roots: missing.roots },
      ),
    ).rejects.toThrow('bootstrap-unqualified');
    expect(existsSync(path.dirname(globalMaterialOwnerDbPath(missing.roots)))).toBe(false);
  });

  it('scope store library generation revision and root mismatches refuse before migration or native effects', async () => {
    const { roots } = fixture(),
      owner = await boot(roots),
      expected = owner.binding;
    try {
      const mismatches = [
        { ...expected, scope: { ...expected.scope, kind: 'project' } },
        ...['storeId', 'libraryId'].map((key) => ({
          ...expected,
          scope: { ...expected.scope, [key]: 'foreign' },
        })),
        ...['libraryGeneration', 'rootBindingRevision'].map((key) => ({
          ...expected,
          scope: { ...expected.scope, [key]: 2 },
        })),
        { ...expected, canonicalMaterialsRoot: `${expected.canonicalMaterialsRoot}-foreign` },
      ];
      const before = readDb(owner.dbPath, (db) =>
        db.prepare('SELECT * FROM closure_pi_host_schema').all(),
      );
      for (const value of mismatches)
        await expect(
          openGlobalMaterialOwner(value as typeof expected, { roots }),
        ).rejects.toThrow();
      expect(
        readDb(owner.dbPath, (db) => db.prepare('SELECT * FROM closure_pi_host_schema').all()),
      ).toEqual(before);
      expect(
        readDb(owner.dbPath, (db) => db.prepare('SELECT count(*) AS count FROM entries').get()),
      ).toEqual({ count: 0 });
    } finally {
      await owner.closeForMaintenance();
    }
  });

  it('higher host schema refuses without downgrade or replay', async () => {
    const { roots } = fixture(),
      owner = await boot(roots),
      expected = owner.binding;
    mutateDb(owner.dbPath, (db) =>
      db
        .prepare('UPDATE closure_pi_host_schema SET version=?')
        .run(CLOSURE_PI_HOST_SCHEMA_VERSION + 1),
    );
    await expect(openGlobalMaterialOwner(expected, { roots })).rejects.toThrow('host-schema-newer');
    expect(
      readDb(owner.dbPath, (db) => db.prepare('SELECT version FROM closure_pi_host_schema').get()),
    ).toEqual({ version: CLOSURE_PI_HOST_SCHEMA_VERSION + 1 });
    await owner.closeForMaintenance();
  });

  it('ordinary recovery cannot adopt an unbound store while captured inert legacy adoption can', async () => {
    const { roots } = fixture(),
      owner = await boot(roots),
      expected = owner.binding;
    await owner.closeForMaintenance();
    mutateDb(owner.dbPath, (db) => db.exec('DELETE FROM closure_pi_native_owner_binding'));
    await expect(openGlobalMaterialOwner(expected, { roots })).rejects.toThrow('binding-missing');
    expect(
      readDb(owner.dbPath, (db) =>
        db
          .prepare('SELECT singleton,latched,reason,latched_at_ms FROM closure_pi_admission_latch')
          .all(),
      ),
    ).toEqual([{ singleton: 1, latched: 0, reason: null, latched_at_ms: null }]);
    const qualification = captureGlobalMaterialLegacyAdoptionQualification(mainFrame().event, {
      roots,
    });
    const adopted = await adoptGlobalMaterialOwner(qualification, { roots });
    expect(adopted.binding.scope.storeId).not.toBe(expected.scope.storeId);
    await adopted.closeForMaintenance();
  });

  it('legacy adoption rejects an existing conversation or unknown effect instead of inferring no prior effects', async () => {
    const { roots } = fixture(),
      owner = await boot(roots);
    await owner.closeForMaintenance();
    mutateDb(owner.dbPath, (db) => {
      db.exec('DELETE FROM closure_pi_native_owner_binding');
      db.prepare(`INSERT INTO closure_pi_attempts
      (attempt_id,conversation_id,phase,model_provider,model_id,status,admitted_at_ms) VALUES('unknown','1','generation','fixture','fixture','unknown',1)`).run();
    });
    expect(() =>
      captureGlobalMaterialLegacyAdoptionQualification(mainFrame().event, { roots }),
    ).toThrow('adoption-not-inert');
    for (const latch of [
      { latched: 1, reason: 'retained-save-failure', latched_at_ms: 1 },
      { latched: 0, reason: 'retained-save-failure', latched_at_ms: null },
      { latched: 0, reason: null, latched_at_ms: 1 },
    ]) {
      const legacy = fixture(),
        legacyOwner = await boot(legacy.roots);
      await legacyOwner.closeForMaintenance();
      mutateDb(legacyOwner.dbPath, (db) => {
        db.exec('DELETE FROM closure_pi_native_owner_binding');
        db.prepare(
          'UPDATE closure_pi_admission_latch SET latched=?,reason=?,latched_at_ms=? WHERE singleton=1',
        ).run(latch.latched, latch.reason, latch.latched_at_ms);
      });
      expect(() =>
        captureGlobalMaterialLegacyAdoptionQualification(mainFrame().event, {
          roots: legacy.roots,
        }),
      ).toThrow('adoption-not-inert');
      expect(
        readDb(legacyOwner.dbPath, (db) =>
          db.prepare('SELECT latched,reason,latched_at_ms FROM closure_pi_admission_latch').get(),
        ),
      ).toEqual(latch);
    }
  });

  it('replacement content root and byte-identical replacement journal cannot inherit continuity', async () => {
    const { roots } = fixture(),
      owner = await boot(roots),
      expected = owner.binding;
    const capture = owner.captureAuthorizationForMainFrame(mainFrame().event);
    writeFileSync(path.join(roots.materialsRoot, 'same.txt'), 'equal bytes');
    capture.assertCurrent();
    renameSync(roots.materialsRoot, `${roots.materialsRoot}-old`);
    mkdirSync(roots.materialsRoot);
    writeFileSync(path.join(roots.materialsRoot, 'same.txt'), 'equal bytes');
    expect(() => capture.assertCurrent()).toThrow('root-witness-drift');
    await owner.closeForMaintenance();
    renameSync(owner.dbPath, `${owner.dbPath}-old`);
    copyFileSync(`${owner.dbPath}-old`, owner.dbPath);
    await expect(openGlobalMaterialOwner(expected, { roots })).rejects.toThrow(
      'journal-witness-drift',
    );
  });

  it('two windows share the same singleton and a distinct incarnation must use the actual fence conflict and takeover', async () => {
    const { roots } = fixture(),
      owner = await boot(roots),
      expected = owner.binding;
    expect(await openGlobalMaterialOwner(expected, { roots })).toBe(owner);
    expect(owner.captureAuthorizationForMainFrame(mainFrame().event).scope).toEqual(
      owner.captureAuthorizationForMainFrame(mainFrame().event).scope,
    );
    const other = BetterSqliteAdapter.open(owner.dbPath);
    try {
      expect(() =>
        OwnerFence.acquire(other, {
          ownerId: `${owner.ownerId}:another-incarnation`,
          leaseDurationMs: 60_000,
          now: Date.now,
        }),
      ).toThrow(OwnerRejectedError);
    } finally {
      await other.close();
      await owner.closeForMaintenance();
    }
    const stale = BetterSqliteAdapter.open(owner.dbPath),
      next = BetterSqliteAdapter.open(owner.dbPath);
    try {
      const first = OwnerFence.acquire(stale, {
        ownerId: `${owner.ownerId}:first`,
        leaseDurationMs: 10,
        now: () => Date.now() + 100_000,
      });
      const second = OwnerFence.acquire(next, {
        ownerId: `${owner.ownerId}:second`,
        leaseDurationMs: 10,
        now: () => Date.now() + 200_000,
      });
      expect(second.lease.epoch).toBeGreaterThan(first.lease.epoch);
      stale.setTransactionHooks({ fenceGuard: (tx) => first.guard(tx) });
      expect(() =>
        stale.transactionSync((tx) => tx.runSync('UPDATE closure_pi_owner SET owner_epoch=999')),
      ).toThrow(FenceViolationError);
    } finally {
      await stale.close();
      await next.close();
    }
  });

  it('global native authority uses null project identity and refuses project and foreign-store queries', async () => {
    const { roots } = fixture(),
      owner = await boot(roots),
      adapter = BetterSqliteAdapter.open(owner.dbPath);
    try {
      const authority = new ClosurePiAuthority(adapter, {
        defaultActor: 'fixture',
        defaultOwnerScope: owner.binding.scope,
      });
      authority.setAuthority({
        scope: 'session',
        scopeId: 'fixture-source',
        actor: 'fixture',
        projectPath: null,
        permissions: ['readonly'],
      });
      expect(
        authority.adjudicateMirror('session', 'fixture-source', {
          actor: 'fixture',
          expectedOwnerScope: owner.binding.scope,
        }),
      ).toMatchObject({ ok: true, binding: { projectPath: null } });
      const globalVerdict = authority.adjudicateMirror('session', 'fixture-source', {
        actor: 'fixture',
        expectedOwnerScope: owner.binding.scope,
      });
      if (!globalVerdict.ok) throw new Error('fixture-global-authority-required');
      expect(() =>
        adapter.transactionSync((tx) =>
          readNativeWorkbenchTaskOrigin(tx, 'fixture-source', globalVerdict.binding),
        ),
      ).toThrow('native-workbench-project-authority-required');
      expect(globalVerdict.binding.projectPath).toBeNull();
      const scope = owner.binding.scope;
      expect(
        authority.adjudicateMirror('session', 'fixture-source', {
          actor: 'fixture',
          expectedOwnerScope: {
            rootBindingRevision: scope.rootBindingRevision,
            libraryGeneration: scope.libraryGeneration,
            libraryId: scope.libraryId,
            storeId: scope.storeId,
            kind: 'global-materials',
          },
        }),
      ).toMatchObject({ ok: true });
      expect(
        authority.adjudicateMirror('session', 'fixture-source', {
          actor: 'fixture',
          expectedOwnerScope: {
            ...scope,
            projectPath: roots.materialsRoot,
          } as typeof scope,
        }),
      ).toMatchObject({ ok: false, code: 'wrong-owner-scope' });
      expect(
        authority.adjudicateMirror('session', 'fixture-source', {
          actor: 'fixture',
          expectedProjectPath: roots.materialsRoot,
        }),
      ).toMatchObject({ ok: false });
      expect(
        authority.adjudicateMirror('session', 'fixture-source', {
          actor: 'fixture',
          expectedOwnerScope: { ...owner.binding.scope, storeId: 'foreign' },
        }),
      ).toMatchObject({ ok: false, code: 'wrong-owner-scope' });
    } finally {
      await adapter.close();
      await owner.closeForMaintenance();
    }
  });

  it('the project runtime refuses a bound global journal before migrating or acquiring its owner', async () => {
    const { roots } = fixture(),
      owner = await boot(roots);
    const before = readDb(owner.dbPath, (db) => ({
      schema: db.prepare('SELECT * FROM closure_pi_host_schema').all(),
      fence: db.prepare('SELECT * FROM closure_pi_owner').all(),
    }));
    try {
      await expect(
        openClosurePiDurableRuntime({
          dbPath: owner.dbPath,
          openMode: 'existing-only',
          ownerId: owner.ownerId,
          actor: 'project-fixture',
          projectPath: roots.materialsRoot,
          models: createModels(),
        }),
      ).rejects.toThrow('project-runtime-global-store-forbidden');
      expect(
        readDb(owner.dbPath, (db) => ({
          schema: db.prepare('SELECT * FROM closure_pi_host_schema').all(),
          fence: db.prepare('SELECT * FROM closure_pi_owner').all(),
        })),
      ).toEqual(before);
    } finally {
      await owner.closeForMaintenance();
    }
  });

  it('legacy adoption retains and refuses execution facts outside the original core table list', async () => {
    const { roots } = fixture(),
      owner = await boot(roots);
    await owner.closeForMaintenance();
    mutateDb(owner.dbPath, (db) => {
      db.exec('DELETE FROM closure_pi_native_owner_binding');
      db.prepare(
        `INSERT INTO closure_pi_session_map(project_path,map_kind,business_id,conversation_id,created_at_ms)
        VALUES(?,'session','retained-unknown','1',1)`,
      ).run(roots.materialsRoot);
    });
    expect(() =>
      captureGlobalMaterialLegacyAdoptionQualification(mainFrame().event, { roots }),
    ).toThrow('adoption-not-inert');
    expect(
      readDb(owner.dbPath, (db) =>
        db.prepare('SELECT business_id,conversation_id FROM closure_pi_session_map').all(),
      ),
    ).toEqual([{ business_id: 'retained-unknown', conversation_id: '1' }]);
  });

  it('the real project adapter preserves a legacy project authority without regranting it or accepting a foreign work scope', async () => {
    const { home } = fixture(),
      projectPath = path.join(home, 'legacy-project');
    const adapter = BetterSqliteAdapter.open(path.join(home, 'legacy-project-native.sqlite'));
    try {
      adapter.transactionSync((tx) => applyClosurePiHostSchema(tx, 1));
      const legacy = new ClosurePiAuthority(adapter, {
        defaultActor: 'project-fixture',
        defaultProjectPath: projectPath,
      });
      const ownerScope = {
        kind: 'project' as const,
        projectPath,
        workId: 'owned-project-work',
        registryId: '10001',
      };
      legacy.setAuthority({
        scope: 'conversation',
        scopeId: '1',
        actor: 'project-fixture',
        projectPath,
        permissions: ['readonly'],
        ownerScope,
      });
      const issued = legacy.adjudicateMirror('conversation', '1', {
        actor: 'project-fixture',
        expectedProjectPath: projectPath,
        expectedOwnerScope: ownerScope,
      });
      if (!issued.ok) throw new Error('actual legacy issuer fixture refused');
      adapter.transactionSync((tx) => {
        tx.runSync(
          'INSERT INTO closure_pi_bindings(conversation_id,request_id,payload_hash,binding_json,created_at_ms) VALUES(?,?,?,?,?)',
          '1',
          'retained-native-request',
          'retained-issuer-fixture',
          JSON.stringify({ authority: issued.binding }),
          1,
        );
        tx.runSync('UPDATE closure_pi_authority SET owner_scope_json=NULL');
      });
      const before = adapter.transactionSync((tx) =>
        tx.getSync('SELECT * FROM closure_pi_authority'),
      );
      const current = new ClosurePiAuthority(adapter, {
        defaultActor: 'project-fixture',
        defaultProjectPath: projectPath,
        defaultOwnerScope: ownerScope,
      });
      expect(
        current.adjudicateMirror('conversation', '1', {
          actor: 'project-fixture',
          expectedProjectPath: projectPath,
          expectedOwnerScope: ownerScope,
        }),
      ).toMatchObject({ ok: true, binding: { permissions: ['readonly'] } });
      const projectVerdict = current.adjudicateMirror('conversation', '1', {
        actor: 'project-fixture',
        expectedProjectPath: projectPath,
        expectedOwnerScope: ownerScope,
      });
      if (!projectVerdict.ok) throw new Error('fixture-project-authority-required');
      expect(
        adapter.transactionSync((tx) =>
          readNativeWorkbenchTaskOrigin(tx, '1', projectVerdict.binding),
        ),
      ).toBeUndefined();
      expect(
        current.adjudicateMirror('conversation', '1', {
          actor: 'project-fixture',
          expectedProjectPath: projectPath,
          expectedOwnerScope: { ...ownerScope, workId: 'foreign' },
        }),
      ).toMatchObject({ ok: false, code: 'wrong-owner-scope' });
      const replaced = new ClosurePiAuthority(adapter, {
        defaultActor: 'project-fixture',
        defaultProjectPath: projectPath,
        defaultOwnerScope: {
          ...ownerScope,
          workId: 'replacement-work',
          registryId: 'replacement-registry',
        },
      });
      expect(
        replaced.adjudicateMirror('conversation', '1', {
          actor: 'project-fixture',
          expectedProjectPath: projectPath,
          expectedOwnerScope: {
            ...ownerScope,
            workId: 'replacement-work',
            registryId: 'replacement-registry',
          },
        }),
      ).toMatchObject({ ok: false, code: 'wrong-owner-scope' });
      expect(
        replaced.adjudicateMirror('conversation', '1', {
          actor: 'project-fixture',
          expectedProjectPath: projectPath,
        }),
      ).toMatchObject({ ok: false, code: 'wrong-owner-scope' });
      expect(
        adapter.transactionSync((tx) => tx.getSync('SELECT * FROM closure_pi_authority')),
      ).toEqual(before);
      adapter.transactionSync((tx) => tx.runSync('DELETE FROM closure_pi_bindings'));
      const unproved = new ClosurePiAuthority(adapter, {
        defaultActor: 'project-fixture',
        defaultProjectPath: projectPath,
        defaultOwnerScope: ownerScope,
      });
      expect(
        unproved.adjudicateMirror('conversation', '1', {
          actor: 'project-fixture',
          expectedProjectPath: projectPath,
          expectedOwnerScope: ownerScope,
        }),
      ).toMatchObject({ ok: false, code: 'wrong-owner-scope' });
    } finally {
      await adapter.close();
    }
  });
});

describe('globalMaterialOwnerInitialization', () => {
  const owned: GlobalMaterialOwnerRuntime[] = [];
  afterEach(async () => {
    vi.restoreAllMocks();
    for (const owner of owned.splice(0)) await owner.closeForMaintenance();
  });
  function qualification(roots: GlobalMaterialRoots) {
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
      return (options: GlobalMaterialOwnerOptions) =>
        bootstrapGlobalMaterialOwner(capture, options);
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
        bootstrapGlobalMaterialOwner(capture, {
          roots,
          assertInitialBindingCurrent: () => returned,
        }),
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
});

describe('globalMaterialOwnerLifecycle', () => {
  it('maintenance seals captures and project global witnesses before joining physical work and accepted commits', async () => {
    const { roots } = fixture(),
      owner = await boot(roots);
    const capture = owner.captureAuthorizationForMainFrame(mainFrame().event),
      witness = owner.captureReadWitness();
    let release!: () => void, draining!: () => void;
    const physical = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      draining = resolve;
    });
    let joined = false;
    owner.attachResource({
      seal: () => ({
        assertSealed() {},
        async drain() {
          draining();
          await physical;
          joined = true;
        },
        release() {
          throw new Error('no optimistic hold release');
        },
      }),
    });
    const close = owner.closeForMaintenance();
    await started;
    expect(() => capture.assertCurrent()).toThrow('owner-sealed');
    expect(() => witness.assertCurrent()).toThrow('owner-sealed');
    expect(joined).toBe(false);
    release();
    const receipt = await close;
    expect(receipt.resourcesJoined).toBe(1);
    expect(joined).toBe(true);
  });

  it('unknown claim survives source deletion registry rebuild and native close reopen without replay', async () => {
    const { roots } = fixture(),
      owner = await boot(roots),
      expected = owner.binding;
    writeFileSync(path.join(roots.materialsRoot, 'deleted.pdf'), 'source fixture');
    unknownOccurrence(owner.dbPath);
    const before = readDb(owner.dbPath, (db) =>
      db.prepare('SELECT * FROM closure_pi_occurrences').all(),
    );
    rmSync(path.join(roots.materialsRoot, 'deleted.pdf'));
    writeFileSync(
      path.join(roots.registryStateRoot, 'projects.db'),
      'rebuildable projection removed',
    );
    rmSync(path.join(roots.registryStateRoot, 'projects.db'));
    writeFileSync(path.join(roots.registryStateRoot, 'projects.db'), 'rebuilt projection');
    expect(owner.durableUnknownReceipts().occurrences).toBe(1);
    await owner.closeForMaintenance();
    const reopened = await openGlobalMaterialOwner(expected, { roots });
    try {
      expect(reopened.durableUnknownReceipts().occurrences).toBe(1);
      expect(
        readDb(owner.dbPath, (db) => db.prepare('SELECT * FROM closure_pi_occurrences').all()),
      ).toEqual(before);
      const capture = reopened.captureAuthorizationForMainFrame(mainFrame().event);
      const original = reopened.captureParserOriginal({
        sourcePath: 'new-key.pdf',
        registeredMaterialRevision: `sha256:${'a'.repeat(64)}`,
        rawSourceWitness: `sha256:${'b'.repeat(64)}`,
      });
      await expect(reopened.parserSourceAdmission(capture, original, () => {})).rejects.toThrow(
        'reconciliation-required',
      );
    } finally {
      await reopened.closeForMaintenance();
    }
  });

  it('whole library deletion preserves native unknown truth and refuses captures while close still joins', async () => {
    const { roots } = fixture(),
      owner = await boot(roots);
    unknownOccurrence(owner.dbPath);
    const capture = owner.captureAuthorizationForMainFrame(mainFrame().event);
    renameSync(roots.materialsRoot, `${roots.materialsRoot}-retained`);
    expect(() => capture.assertCurrent()).toThrow();
    const receipt = await owner.closeForMaintenance();
    expect(receipt.durableUnknownReceipts.occurrences).toBe(1);
    expect(() => readGlobalMaterialOwnerBinding(roots)).toThrow();
  });

  it('project native close and project source FIFO remain isolated from global maintenance', async () => {
    const allocated = fixture(),
      owner = await boot(allocated.roots);
    const project = path.join(allocated.home, 'actual-project');
    mkdirSync(path.join(project, '.closure', 'runtime'), { recursive: true });
    const opened = await openClosurePiStorage({
      dbPath: path.join(project, '.closure', 'runtime', 'pi-durable.sqlite'),
      openMode: 'create',
      ownerId: 'fixture-project-incarnation',
    });
    const capture = owner.captureAuthorizationForMainFrame(mainFrame().event);
    await opened.storage.close(BACKGROUND_CONTEXT);
    capture.assertCurrent();
    owner.sealForMaintenance();
    await expect(
      withProjectLock(project, () => 'independent project write admitted'),
    ).resolves.toBe('independent project write admitted');
    expect(() => capture.assertCurrent()).toThrow('owner-sealed');
    await owner.closeForMaintenance();
  });

  it('a real project restore resource seal blocks its project FIFO without sealing the global owner', async () => {
    const allocated = fixture(),
      global = await boot(allocated.roots);
    const project = path.join(allocated.home, 'restore-project');
    mkdirSync(project);
    const restore = createNativeRestoreWriteOwner(
      { projectPath: project, targetOid: 'a'.repeat(40), actionId: 'global-isolation' },
      { projectPath: project, assertCurrent() {} },
      { namespace: 'project', workId: 'owned-project-fixture', registryId: '10001' },
    );
    sealProjectWritesForRestore(restore);
    for (const kind of [
      'agent',
      'native',
      'materials',
      'backup',
      'transcripts',
      'watchers',
    ] as const) {
      restore.attach(kind, { assertSealed() {}, async drain() {}, release() {} });
    }
    try {
      global.captureAuthorizationForMainFrame(mainFrame().event).assertCurrent();
      await expect(withProjectLock(project, () => 'forbidden project effect')).rejects.toThrow(
        'restore',
      );
      await restore.drain();
    } finally {
      await restore.release();
      await global.closeForMaintenance();
    }
  });

  it('same physical directory relocation commits a native author original and root revision in the same journal', async () => {
    const { roots, home } = fixture(),
      owner = await boot(roots),
      prior = owner.binding;
    const relocated = path.join(home, 'relocated-library');
    renameSync(roots.materialsRoot, relocated);
    const next = await owner.rebindSameLibraryForMaintenance(mainFrame().event, relocated);
    expect(next.scope).toEqual({
      ...prior.scope,
      rootBindingRevision: prior.scope.rootBindingRevision + 1,
    });
    expect(next.rootWitness).toEqual(prior.rootWitness);
    const actual = readGlobalMaterialOwnerBinding({ ...roots, materialsRoot: relocated });
    expect(actual).toEqual(next);
    expect(
      readDb(owner.dbPath, (db) =>
        db
          .prepare(
            "SELECT count(*) AS count FROM entries WHERE json_extract(record,'$.kind')='closure.global-material-root-rebind'",
          )
          .get(),
      ),
    ).toEqual({ count: 1 });
  });

  it('a replacement directory or an unknown physical occurrence blocks relocation without rewriting binding', async () => {
    const { roots, home } = fixture(),
      owner = await boot(roots),
      prior = owner.binding;
    const capture = owner.captureAuthorizationForMainFrame(mainFrame().event);
    const replacement = path.join(home, 'replacement');
    mkdirSync(replacement);
    await expect(
      owner.rebindSameLibraryForMaintenance(mainFrame().event, replacement),
    ).rejects.toThrow('replacement-root-refused');
    expect(() => capture.assertCurrent()).not.toThrow();
    const relocated = path.join(home, 'moved');
    renameSync(roots.materialsRoot, relocated);
    unknownOccurrence(owner.dbPath);
    await expect(
      owner.rebindSameLibraryForMaintenance(mainFrame().event, relocated),
    ).rejects.toThrow('reconciliation-required');
    expect(() => capture.assertCurrent()).toThrow('owner-sealed');
    await expect(
      owner.rebindSameLibraryForMaintenance(mainFrame().event, relocated),
    ).rejects.toThrow('maintenance-in-progress');
    expect(
      readDb(owner.dbPath, (db) =>
        db.prepare('SELECT root_binding_revision FROM closure_pi_native_owner_binding').get(),
      ),
    ).toEqual({ root_binding_revision: prior.scope.rootBindingRevision });
    const receipt = await owner.closeForMaintenance();
    expect(receipt.durableUnknownReceipts.occurrences).toBe(1);
  });

  it('concurrent close joins one admitted root rebind and drains each resource once', async () => {
    const { roots, home } = fixture(),
      owner = await boot(roots);
    let enter!: () => void,
      release!: () => void,
      drains = 0;
    const started = new Promise<void>((resolve) => {
      enter = resolve;
    });
    const physical = new Promise<void>((resolve) => {
      release = resolve;
    });
    owner.attachResource({
      seal: () => ({
        assertSealed() {},
        async drain() {
          drains++;
          enter();
          await physical;
        },
        release() {},
      }),
    });
    const moved = path.join(home, 'joined-relocation');
    renameSync(roots.materialsRoot, moved);
    const relocation = owner.rebindSameLibraryForMaintenance(mainFrame().event, moved);
    await started;
    await expect(owner.rebindSameLibraryForMaintenance(mainFrame().event, moved)).rejects.toThrow(
      'maintenance-in-progress',
    );
    let closed = false;
    const close = owner.closeForMaintenance().then((receipt) => {
      closed = true;
      return receipt;
    });
    expect(closed).toBe(false);
    release();
    const [next, receipt] = await Promise.all([relocation, close]);
    expect(drains).toBe(1);
    expect(receipt.resourcesJoined).toBe(1);
    expect(readGlobalMaterialOwnerBinding({ ...roots, materialsRoot: moved })).toEqual(next);
    expect(
      readDb(owner.dbPath, (db) =>
        db
          .prepare(
            "SELECT count(*) AS count FROM entries WHERE json_extract(record,'$.kind')='closure.global-material-root-rebind'",
          )
          .get(),
      ),
    ).toEqual({ count: 1 });
  });

  it.each(['committed-row', 'physical-root'] as const)(
    'R9 warmed binding reader rechecks %s after a yield',
    async (variant) => {
      const { roots } = fixture(),
        owner = await boot(roots);
      const capture = owner.captureAuthorizationForMainFrame(mainFrame().event);
      capture.assertCurrent();
      await Promise.resolve();
      try {
        if (variant === 'committed-row') {
          mutateDb(owner.dbPath, (db) =>
            db
              .prepare(
                'UPDATE closure_pi_native_owner_binding SET library_generation=library_generation+1',
              )
              .run(),
          );
          try {
            expect(() => capture.assertCurrent()).toThrow('binding-mismatch');
          } finally {
            mutateDb(owner.dbPath, (db) =>
              db
                .prepare('UPDATE closure_pi_native_owner_binding SET library_generation=?')
                .run(owner.binding.scope.libraryGeneration),
            );
          }
        } else {
          const retained = roots.materialsRoot + '.retained';
          renameSync(roots.materialsRoot, retained);
          try {
            mkdirSync(roots.materialsRoot);
            expect(() => capture.assertCurrent()).toThrow('root-witness-drift');
          } finally {
            rmSync(roots.materialsRoot, { recursive: true });
            renameSync(retained, roots.materialsRoot);
          }
        }
        capture.assertCurrent();
      } finally {
        await owner.closeForMaintenance();
      }
    },
  );

  it('application shutdown seals existing captures and joins a pending open while refusing later opens', async () => {
    const current = fixture(),
      owner = await boot(current.roots);
    const capture = owner.captureAuthorizationForMainFrame(mainFrame().event);
    const admitted = fixture(),
      pending = boot(admitted.roots);
    const shutdown = closeAllGlobalMaterialOwners();
    expect(() => capture.assertCurrent()).toThrow('owner-sealed');
    const later = fixture();
    await expect(boot(later.roots)).rejects.toThrow('shutdown-in-progress');
    const opened = await pending;
    await shutdown;
    expect(() => opened.captureReadWitness()).toThrow('owner-sealed');
    expect(readGlobalMaterialOwnerBinding(admitted.roots)).toEqual(opened.binding);
    await expect(openGlobalMaterialOwner(owner.binding, { roots: current.roots })).rejects.toThrow(
      'shutdown-in-progress',
    );
  });
});
