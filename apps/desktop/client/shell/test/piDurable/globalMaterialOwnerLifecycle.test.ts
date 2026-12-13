import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { expect, it } from 'vitest';
import {
  closeAllGlobalMaterialOwners,
  openGlobalMaterialOwner,
  readGlobalMaterialOwnerBinding,
} from '../../main/runtime/piDurable/globalMaterialOwner';
import { openClosurePiStorage } from '../../main/runtime/piDurable/storage';
import { withProjectLock } from '../../main/fs/projectWriteLock';
import { sealProjectWritesForRestore } from '../../main/fs/projectWriteLock';
import { createNativeRestoreWriteOwner } from '../../main/runtime/piDurable/nativeRestoreAuthorWrite';
import {
  boot,
  fixture,
  mainFrame,
  readDb,
  mutateDb,
  unknownOccurrence,
} from './globalMaterialOwnerFixture';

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
  // The registry projection is deliberately a separate file and cannot cascade native facts.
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
  await expect(withProjectLock(project, () => 'independent project write admitted')).resolves.toBe(
    'independent project write admitted',
  );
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
  // Only the project resource is under test. The other resource holds are local
  // no-effect controls, not evidence of a completed Git restore or App flow.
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
  expect(() => capture.assertCurrent()).not.toThrow(); // Pre-seal refusal admitted no maintenance.
  const relocated = path.join(home, 'moved');
  renameSync(roots.materialsRoot, relocated);
  unknownOccurrence(owner.dbPath);
  await expect(owner.rebindSameLibraryForMaintenance(mainFrame().event, relocated)).rejects.toThrow(
    'reconciliation-required',
  );
  expect(() => capture.assertCurrent()).toThrow('owner-sealed');
  await expect(owner.rebindSameLibraryForMaintenance(mainFrame().event, relocated)).rejects.toThrow(
    'maintenance-in-progress',
  );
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
    capture.assertCurrent(); // Warm the readonly connection and its prepared get.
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
      capture.assertCurrent(); // Restored committed/physical truth is freshly visible.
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
