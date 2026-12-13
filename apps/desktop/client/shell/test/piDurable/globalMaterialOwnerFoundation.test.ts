import { copyFileSync, existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import { createModels } from '@earendil-works/pi-ai';
import { openClosurePiDurableRuntime } from '../../main/runtime/piDurable/factory';
import {
  bootstrapGlobalMaterialOwner,
  captureGlobalMaterialLegacyAdoptionQualification,
  adoptGlobalMaterialOwner,
  openGlobalMaterialOwner,
  globalMaterialOwnerDbPath,
  readGlobalMaterialOwnerBinding,
} from '../../main/runtime/piDurable/globalMaterialOwner';
import { BetterSqliteAdapter } from '../../main/runtime/piDurable/sqliteAdapter';
import {
  OwnerFence,
  OwnerRejectedError,
  FenceViolationError,
} from '../../main/runtime/piDurable/ownerFence';
import { ClosurePiAuthority } from '../../main/runtime/piDurable/authority';
import { readNativeWorkbenchTaskOrigin } from '../../main/runtime/piDurable/nativeWorkbenchTaskOrigin';
import {
  CLOSURE_PI_HOST_SCHEMA_VERSION,
  applyClosurePiHostSchema,
} from '../../main/runtime/piDurable/hostSchema';
import { boot, fixture, mainFrame, mutateDb, readDb } from './globalMaterialOwnerFixture';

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
      await expect(openGlobalMaterialOwner(value as typeof expected, { roots })).rejects.toThrow();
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
  // An active or partly cleared admission latch is retained evidence, not inert metadata.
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
      captureGlobalMaterialLegacyAdoptionQualification(mainFrame().event, { roots: legacy.roots }),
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
  capture.assertCurrent(); // ordinary directory mtime changes are not replacement.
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
    db.prepare(`INSERT INTO closure_research_runs(research_run_id,project_path,status,cancel_generation,owner_epoch,budgets_json,budget_lineage_json,created_at_ms,updated_at_ms)
      VALUES('retained-unknown',?,'waiting-reconciliation',0,1,'{}','{}',1,1)`).run(
      roots.materialsRoot,
    );
  });
  expect(() =>
    captureGlobalMaterialLegacyAdoptionQualification(mainFrame().event, { roots }),
  ).toThrow('adoption-not-inert');
  expect(
    readDb(owner.dbPath, (db) =>
      db.prepare('SELECT research_run_id,status FROM closure_research_runs').all(),
    ),
  ).toEqual([{ research_run_id: 'retained-unknown', status: 'waiting-reconciliation' }]);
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
