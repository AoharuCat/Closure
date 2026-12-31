import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import type { IpcMainInvokeEvent } from 'electron';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveClosureDataDir } from '@closure/shell-core/bootstrap/closureUserDirs';

const state = vi.hoisted(() => ({
  home: process.env.HOME ?? '',
  registrations: new Map<
    string,
    (event: import('electron').IpcMainInvokeEvent, input?: unknown) => unknown
  >(),
}));

vi.mock('node:os', async (original) => ({
  ...(await original<typeof import('node:os')>()),
  homedir: () => state.home,
}));

vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => path.join(state.home, '.test-appdata') },
  ipcMain: {
    handle: (name: string, handler: (event: IpcMainInvokeEvent, input?: unknown) => unknown) =>
      state.registrations.set(name, handler),
  },
  BrowserWindow: { getAllWindows: () => [] },
}));

import {
  captureGlobalMaterialStartup,
  initializeAndBindGlobalMaterialLibrary,
  openAndBindGlobalMaterialOwner,
  openAndBindGlobalMaterialOwnerForAuthor,
  type GlobalMaterialStartup,
} from '../../main/bootstrap/globalMaterialFirstRelease';
import { SqliteStorage } from '@earendil-works/pi-durable/storage/sqlite';
import * as globalMaterialLegacyReaders from '../../main/bootstrap/globalMaterialLegacyState';
import * as native from '../../main/runtime/piDurable/globalMaterialOwner';
import { CLOSURE_PI_HOST_SCHEMA_VERSION } from '@closure/pi-runtime-host/runtime/piDurable/hostSchema';
import {
  captureNativeOperationForAuthor,
  closeDialogueHostsForProject,
  ensureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHostRegistry';
import {
  readRoutedNativeOperation,
  readRoutedNativeOperationFamilyUsage,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOneShotRouting';
import { closeDb, getDb } from '@closure/storage-engine/db';
import { setGlobalMaterialOwner } from '../../main/db/globalMaterialOwnerRef';
import { listProjects } from '@closure/storage-engine/db/projectRepository';
import {
  bindGlobalMaterialOwner,
  currentGlobalMaterialOwnerBinding,
  getGlobalMaterialsRoot,
  registerMaterial,
} from '../../main/db/materialIndexer';
import {
  createMaterialIpcHandlers,
  registerMaterialIpc,
  type MaterialIpcDeps,
} from '../../main/ipc/materialIpc';
import { createDeconIpcHandlers } from '../../main/ipc/deconIpc';
import {
  cancelDeconNativeOperation,
  prepareDeconNativeOperation,
  readDeconNativeCost,
} from '../../main/decon/deconNativeOperation';
import { installDeconLlmCoreProduction } from '@closure/creative-domains/decon/deconLlmCore';
import { installCraftDistillLlmCoreProduction } from '../../main/ipc/toolHandlers/craftDistillLlmCore';
import { prepareCraftDistillOperation } from '../../main/ipc/toolHandlers/craftDistillPipeline';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { prepareLegacyAuthorFixture } from './legacyAuthorFixture';
import { unknownOccurrence } from './globalMaterialOwnerFixture';
import { initializeSupportedPreBindingNativeJournal } from './supportedNativeExistingFixture';

const owners = new Set<native.GlobalMaterialOwnerRuntime>();
const openedHostPaths = new Set<string>();

function makeFrame(senderId = 81) {
  let destroyed = false;
  const main = { isDestroyed: () => destroyed };
  const sender = {
    id: senderId,
    mainFrame: main,
    isDestroyed: () => destroyed,
    once: () => undefined,
  };
  return {
    event: { sender, senderFrame: main } as unknown as IpcMainInvokeEvent,
    destroy: () => {
      destroyed = true;
    },
  };
}

function makeTempWorkspace(prefix = 'global-hub-a-') {
  const root = mkdtempSync(path.join(process.getBuiltinModule('node:os').tmpdir(), prefix));
  const home = path.join(root, 'profile', 'home');
  const userData = path.join(root, 'profile', 'userData');
  mkdirSync(home, { recursive: true });
  state.home = home;
  const namespace = resolveClosureDataDir({ homedir: home });
  const roots = {
    registryStateRoot: path.join(namespace, 'data'),
    materialsRoot: path.join(namespace, 'materials'),
  };
  return {
    root,
    home,
    userData,
    namespace,
    roots,
    dbPath: native.globalMaterialOwnerDbPath(roots),
    hintPath: path.join(userData, 'global-material-native-journal.expected'),
  };
}

function makeMaterialRoutes(startup: GlobalMaterialStartup) {
  const bind = (owner: native.GlobalMaterialOwnerRuntime) => {
    owners.add(owner);
    bindGlobalMaterialOwner(owner);
  };
  const deps: Pick<MaterialIpcDeps, 'getGlobalLibraryStatus' | 'initializeLegacyGlobalLibrary'> = {
    getGlobalLibraryStatus: (event) =>
      startup.getGlobalLibraryStatus!(event, native, globalMaterialLegacyReaders),
    initializeLegacyGlobalLibrary: (event, snapshotKey, mode) =>
      initializeAndBindGlobalMaterialLibrary(
        startup,
        event,
        snapshotKey,
        native,
        bind,
        () => undefined,
        globalMaterialLegacyReaders,
        mode,
      ),
  };
  registerMaterialIpc(deps);
  return {
    status: (event = makeFrame().event) =>
      createMaterialIpcHandlers({ ...deps, event }).getGlobalMaterialLibraryStatus(),
    initialize: (input: { snapshotKey?: unknown; mode?: unknown }, event = makeFrame().event) =>
      createMaterialIpcHandlers({ ...deps, event }).initializeGlobalMaterialLibrary(input),
  };
}

function mutateSqlite(file: string, fn: (db: Database.Database) => void): void {
  const db = new Database(file, { fileMustExist: true });
  try {
    fn(db);
  } finally {
    db.close();
  }
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const hostPath of openedHostPaths) {
    await closeDialogueHostsForProject(hostPath).catch(() => undefined);
  }
  openedHostPaths.clear();
  for (const owner of owners) {
    await owner.closeForMaintenance().catch(() => undefined);
  }
  owners.clear();
  setGlobalMaterialOwner(undefined);
  closeDb();
  if (state.home) revokePath(state.home);
  state.registrations.clear();
});

describe('Fix 1A: same-physical-identity parent directory relocation', () => {
  it('automatically opens and reports ready after moving parent directory (workspace-a -> workspace-b)', async () => {
    const base = mkdtempSync(path.join(process.getBuiltinModule('node:os').tmpdir(), 'reloc-'));
    const oldParent = path.join(base, 'workspace-a');
    const newParent = path.join(base, 'workspace-b');
    const oldHome = path.join(oldParent, 'profile', 'home');
    const oldUserData = path.join(oldParent, 'profile', 'userData');
    mkdirSync(oldHome, { recursive: true });
    state.home = oldHome;
    const oldNamespace = resolveClosureDataDir({ homedir: oldHome });
    const oldRoots = {
      registryStateRoot: path.join(oldNamespace, 'data'),
      materialsRoot: path.join(oldNamespace, 'materials'),
    };
    const initialStartup = captureGlobalMaterialStartup(oldRoots.registryStateRoot, oldUserData);
    const initialOwner = await openAndBindGlobalMaterialOwner(initialStartup, (o) => {
      owners.add(o);
      bindGlobalMaterialOwner(o);
    });
    const originalBinding = initialOwner.binding;
    writeFileSync(path.join(oldRoots.materialsRoot, 'sample.txt'), 'kept material');
    await initialOwner.closeForMaintenance();
    owners.delete(initialOwner);
    closeDb();

    // Move parent directory on the same volume (identical dev:ino:birthtimeNs, changed canonical path).
    renameSync(oldParent, newParent);
    const newHome = path.join(newParent, 'profile', 'home');
    const newUserData = path.join(newParent, 'profile', 'userData');
    state.home = newHome;
    const newNamespace = resolveClosureDataDir({ homedir: newHome });
    const newRoots = {
      registryStateRoot: path.join(newNamespace, 'data'),
      materialsRoot: path.join(newNamespace, 'materials'),
    };

    const movedStartup = captureGlobalMaterialStartup(newRoots.registryStateRoot, newUserData);
    const movedOwner = await openAndBindGlobalMaterialOwner(movedStartup, (o) => {
      owners.add(o);
      bindGlobalMaterialOwner(o);
    });
    expect(movedOwner.binding).toEqual(originalBinding);
    expect(movedOwner.resourceRoots.registryStateRoot).toBe(
      path.normalize(realpathSync.native(newRoots.registryStateRoot)),
    );
    expect(movedOwner.resourceRoots.materialsRoot).toBe(
      path.normalize(realpathSync.native(newRoots.materialsRoot)),
    );
    expect(await makeMaterialRoutes(movedStartup).status()).toEqual({ state: 'ready' });
  });

  it('rejects copied directories, replaced materials dir, non-isomorphic layout, and symlinks', async () => {
    const src = makeTempWorkspace('reloc-neg-src-');
    const startup = captureGlobalMaterialStartup(src.roots.registryStateRoot, src.userData);
    const owner = await startup.openOwner();
    await owner.closeForMaintenance();
    closeDb();

    // (1) Copied directory (new inodes/birthtimes) must fail relocation qualification.
    const copiedBase = mkdtempSync(
      path.join(process.getBuiltinModule('node:os').tmpdir(), 'reloc-neg-copy-'),
    );
    const copiedNamespace = path.join(copiedBase, '.closure');
    cpSync(src.namespace, copiedNamespace, { recursive: true });
    const copiedRoots = {
      registryStateRoot: path.join(copiedNamespace, 'data'),
      materialsRoot: path.join(copiedNamespace, 'materials'),
    };
    expect(() => native.readGlobalMaterialOwnerBinding(copiedRoots)).toThrow(
      'global-material-relocation-unqualified',
    );

    // (2) Symlink / junction pointing to the real relocated roots must be refused.
    const linkBase = mkdtempSync(
      path.join(process.getBuiltinModule('node:os').tmpdir(), 'reloc-neg-link-'),
    );
    const linkedNamespace = path.join(linkBase, '.closure');
    symlinkSync(src.namespace, linkedNamespace, process.platform === 'win32' ? 'junction' : 'dir');
    const linkedRoots = {
      registryStateRoot: path.join(linkedNamespace, 'data'),
      materialsRoot: path.join(linkedNamespace, 'materials'),
    };
    expect(() => native.readGlobalMaterialOwnerBinding(linkedRoots)).toThrow(
      'global-material-root-link-substitution',
    );

    // (3) Replaced materials directory under moved parent must fail.
    const movedBase = mkdtempSync(
      path.join(process.getBuiltinModule('node:os').tmpdir(), 'reloc-neg-move-'),
    );
    const movedProfile = path.join(movedBase, 'moved-profile');
    renameSync(path.join(src.root, 'profile'), movedProfile);
    const movedNamespace = resolveClosureDataDir({ homedir: path.join(movedProfile, 'home') });
    const movedRoots = {
      registryStateRoot: path.join(movedNamespace, 'data'),
      materialsRoot: path.join(movedNamespace, 'materials'),
    };
    renameSync(movedRoots.materialsRoot, `${movedRoots.materialsRoot}-orig`);
    mkdirSync(movedRoots.materialsRoot);
    expect(() => native.readGlobalMaterialOwnerBinding(movedRoots)).toThrow(
      'global-material-relocation-unqualified',
    );
  });
});

describe('Fix 1B: getGlobalLibraryStatus exposes real errors without masking', () => {
  it('surfaces witness-drift/relocation-unqualified, host-schema-newer, and missing-journal accurately', async () => {
    // (a) Copied DB with .expected present -> relocation-unqualified (NOT legacy-expected-journal-recovery-required)
    const src = makeTempWorkspace('status-src-');
    const srcOwner = await captureGlobalMaterialStartup(
      src.roots.registryStateRoot,
      src.userData,
    ).openOwner();
    await srcOwner.closeForMaintenance();
    closeDb();

    const copyRoot = mkdtempSync(
      path.join(process.getBuiltinModule('node:os').tmpdir(), 'status-copy-'),
    );
    cpSync(path.join(src.root, 'profile'), path.join(copyRoot, 'profile'), { recursive: true });
    const copyHome = path.join(copyRoot, 'profile', 'home');
    const copyUserData = path.join(copyRoot, 'profile', 'userData');
    state.home = copyHome;
    const copyNs = resolveClosureDataDir({ homedir: copyHome });
    const copyStartup = captureGlobalMaterialStartup(path.join(copyNs, 'data'), copyUserData);
    const copyStatus = await makeMaterialRoutes(copyStartup).status();
    expect(copyStatus.state).toBe('recovery-required');
    if (copyStatus.state === 'recovery-required') {
      expect(copyStatus.message).toContain('global-material-relocation-unqualified');
      expect(copyStatus.message).not.toBe(
        'global-material-legacy-expected-journal-recovery-required',
      );
    }

    // (b) Newer host schema version -> surfaces global-material-host-schema-newer
    const newer = makeTempWorkspace('status-newer-');
    const newerOwner = await captureGlobalMaterialStartup(
      newer.roots.registryStateRoot,
      newer.userData,
    ).openOwner();
    await newerOwner.closeForMaintenance();
    mutateSqlite(newer.dbPath, (db) => {
      db.prepare('UPDATE closure_pi_host_schema SET version=?').run(
        CLOSURE_PI_HOST_SCHEMA_VERSION + 1,
      );
    });
    const newerStartup = captureGlobalMaterialStartup(
      newer.roots.registryStateRoot,
      newer.userData,
    );
    const newerStatus = await makeMaterialRoutes(newerStartup).status();
    expect(newerStatus).toEqual({
      state: 'recovery-required',
      message: 'global-material-host-schema-newer',
    });

    // (c) Orphaned .expected with missing journal -> surfaces global-material-expected-journal-missing
    const orphan = makeTempWorkspace('status-orphan-');
    mkdirSync(orphan.roots.registryStateRoot, { recursive: true });
    mkdirSync(orphan.roots.materialsRoot, { recursive: true });
    mkdirSync(orphan.userData, { recursive: true });
    writeFileSync(orphan.hintPath, 'native journal expected; absence requires recovery\n');
    const orphanStartup = captureGlobalMaterialStartup(
      orphan.roots.registryStateRoot,
      orphan.userData,
    );
    const orphanStatus = await makeMaterialRoutes(orphanStartup).status();
    expect(orphanStatus).toEqual({
      state: 'recovery-required',
      message: 'global-material-expected-journal-missing',
    });
  });
});

describe('Fix 1C: explicit author-confirmed non-destructive recovery (mode: recover)', () => {
  it('recovers orphaned .expected and inert 0-byte journal by backing up then cleanly initializing', async () => {
    const f = makeTempWorkspace('recover-orphan-');
    mkdirSync(path.dirname(f.dbPath), { recursive: true });
    mkdirSync(f.roots.materialsRoot, { recursive: true });
    mkdirSync(f.userData, { recursive: true });
    writeFileSync(f.hintPath, 'native journal expected; absence requires recovery\n');
    writeFileSync(f.dbPath, ''); // 0-byte interrupted reservation

    const startup = captureGlobalMaterialStartup(f.roots.registryStateRoot, f.userData);
    const routes = makeMaterialRoutes(startup);

    // Ordinary initialize mode must refuse and preserve .expected.
    expect((await routes.initialize({ snapshotKey: 'anything', mode: 'initialize' })).ok).toBe(
      false,
    );
    expect(existsSync(f.hintPath)).toBe(true);

    // Explicit mode: 'recover' backs up and cleanly binds in the same session.
    const recovered = await routes.initialize({
      snapshotKey: 'explicit-recovery',
      mode: 'recover',
    });
    expect(recovered).toEqual({ ok: true });
    expect(await routes.status()).toEqual({ state: 'ready' });
    expect(currentGlobalMaterialOwnerBinding()).toBeDefined();

    const nativeParent = path.join(f.roots.registryStateRoot, 'native');
    const backups = readdirSync(nativeParent).filter((name) =>
      name.startsWith('global-materials-recovery-backup-'),
    );
    expect(backups).toHaveLength(1);
    const backupDir = path.join(nativeParent, backups[0]!);
    expect(existsSync(path.join(backupDir, path.basename(f.hintPath)))).toBe(true);
    expect(existsSync(path.join(backupDir, 'global-materials', 'pi-durable.sqlite'))).toBe(true);
  });

  it('rebinds a valid cross-disk copied bound DB after backing up pi-durable.sqlite', async () => {
    const src = makeTempWorkspace('recover-rebind-src-');
    const srcOwner = await captureGlobalMaterialStartup(
      src.roots.registryStateRoot,
      src.userData,
    ).openOwner();
    const originalStoreId = srcOwner.binding.scope.storeId;
    const originalLibraryId = srcOwner.binding.scope.libraryId;
    await srcOwner.closeForMaintenance();
    closeDb();

    const dstRoot = mkdtempSync(
      path.join(process.getBuiltinModule('node:os').tmpdir(), 'recover-rebind-dst-'),
    );
    cpSync(path.join(src.root, 'profile'), path.join(dstRoot, 'profile'), { recursive: true });
    const dstHome = path.join(dstRoot, 'profile', 'home');
    const dstUserData = path.join(dstRoot, 'profile', 'userData');
    state.home = dstHome;
    const dstNs = resolveClosureDataDir({ homedir: dstHome });
    const dstRoots = {
      registryStateRoot: path.join(dstNs, 'data'),
      materialsRoot: path.join(dstNs, 'materials'),
    };
    const startup = captureGlobalMaterialStartup(dstRoots.registryStateRoot, dstUserData);
    const routes = makeMaterialRoutes(startup);

    expect((await routes.status()).state).toBe('recovery-required');
    expect(await routes.initialize({ snapshotKey: 'explicit-recovery', mode: 'recover' })).toEqual({
      ok: true,
    });
    expect(await routes.status()).toEqual({ state: 'ready' });

    const rebound = currentGlobalMaterialOwnerBinding();
    expect(rebound?.scope.storeId).toBe(originalStoreId);
    expect(rebound?.scope.libraryId).toBe(originalLibraryId);
    expect(rebound?.canonicalRegistryStateRoot).toBe(
      path.normalize(realpathSync.native(dstRoots.registryStateRoot)),
    );
    expect(rebound?.canonicalMaterialsRoot).toBe(
      path.normalize(realpathSync.native(dstRoots.materialsRoot)),
    );

    const nativeParent = path.join(dstRoots.registryStateRoot, 'native');
    const backups = readdirSync(nativeParent).filter((name) =>
      name.startsWith('global-materials-recovery-backup-'),
    );
    expect(backups).toHaveLength(1);
    expect(existsSync(path.join(nativeParent, backups[0]!, 'pi-durable.sqlite'))).toBe(true);
  });

  it('fails closed on pending native receipts, unfinished publication refs, corrupt DB, or untrusted frame', async () => {
    // (1) Pending occurrence in copied bound DB -> refused
    const src = makeTempWorkspace('recover-fc-src-');
    const srcOwner = await captureGlobalMaterialStartup(
      src.roots.registryStateRoot,
      src.userData,
    ).openOwner();
    await srcOwner.closeForMaintenance();
    unknownOccurrence(src.dbPath);
    const startupPending = captureGlobalMaterialStartup(src.roots.registryStateRoot, src.userData);
    const pendingRes = await makeMaterialRoutes(startupPending).initialize({
      snapshotKey: 'explicit-recovery',
      mode: 'recover',
    });
    expect(pendingRes).toMatchObject({
      ok: false,
      message: expect.stringContaining('global-material-recovery-pending-receipts'),
    });

    // (2) Unfinished native_publication_request_id in projects.db -> refused
    const pub = makeTempWorkspace('recover-fc-pub-');
    prepareLegacyAuthorFixture(pub.roots);
    mkdirSync(pub.userData, { recursive: true });
    writeFileSync(pub.hintPath, 'native journal expected\n');
    mutateSqlite(path.join(pub.roots.registryStateRoot, 'projects.db'), (db) => {
      db.exec(
        "UPDATE closure_material SET native_publication_request_id='req-in-flight' WHERE scope='global'",
      );
    });
    const pubStartup = captureGlobalMaterialStartup(pub.roots.registryStateRoot, pub.userData);
    const pubRes = await makeMaterialRoutes(pubStartup).initialize({
      snapshotKey: 'explicit-recovery',
      mode: 'recover',
    });
    expect(pubRes).toMatchObject({
      ok: false,
      message: expect.stringContaining('global-material-recovery-unfinished-publication-receipt'),
    });

    // (3) Corrupt non-SQLite pi-durable.sqlite -> refused
    const corrupt = makeTempWorkspace('recover-fc-corrupt-');
    mkdirSync(path.dirname(corrupt.dbPath), { recursive: true });
    mkdirSync(corrupt.roots.materialsRoot, { recursive: true });
    mkdirSync(corrupt.userData, { recursive: true });
    writeFileSync(corrupt.hintPath, 'native journal expected\n');
    writeFileSync(corrupt.dbPath, 'not-a-valid-sqlite-header');
    const corruptStartup = captureGlobalMaterialStartup(
      corrupt.roots.registryStateRoot,
      corrupt.userData,
    );
    const corruptRes = await makeMaterialRoutes(corruptStartup).initialize({
      snapshotKey: 'explicit-recovery',
      mode: 'recover',
    });
    expect(corruptRes).toMatchObject({
      ok: false,
      message: expect.stringContaining('global-material-recovery-journal-corrupt'),
    });

    // (4) Destroyed main frame -> refused before backup
    const dead = makeFrame();
    dead.destroy();
    const deadRes = await makeMaterialRoutes(corruptStartup).initialize(
      { snapshotKey: 'explicit-recovery', mode: 'recover' },
      dead.event,
    );
    expect(deadRes).toMatchObject({
      ok: false,
      message: expect.stringContaining('untrusted-frame'),
    });

    // (5) Rebindable-bound with missing materialsRoot -> fails closed WITHOUT creating an empty backup directory
    const missingMat = makeTempWorkspace('recover-fc-nomat-');
    const missingMatOwner = await captureGlobalMaterialStartup(
      missingMat.roots.registryStateRoot,
      missingMat.userData,
    ).openOwner();
    await missingMatOwner.closeForMaintenance();
    closeDb();
    renameSync(missingMat.roots.materialsRoot, `${missingMat.roots.materialsRoot}-gone`);
    const missingMatStartup = captureGlobalMaterialStartup(
      missingMat.roots.registryStateRoot,
      missingMat.userData,
    );
    const missingMatRes = await makeMaterialRoutes(missingMatStartup).initialize({
      snapshotKey: 'explicit-recovery',
      mode: 'recover',
    });
    expect(missingMatRes).toMatchObject({
      ok: false,
      message: expect.stringContaining('global-material-recovery-materials-missing'),
    });
    const nativeEntries = readdirSync(path.join(missingMat.roots.registryStateRoot, 'native'));
    expect(
      nativeEntries.filter((name) => name.startsWith('global-materials-recovery-backup-')),
    ).toEqual([]);
  });

  it('refuses mode: recover when library is already ready, initializable, or healthy unbound candidate', async () => {
    // (a) Already open & ready
    const readyWs = makeTempWorkspace('recover-gate-ready-');
    const readyStartup = captureGlobalMaterialStartup(
      readyWs.roots.registryStateRoot,
      readyWs.userData,
    );
    await openAndBindGlobalMaterialOwner(readyStartup, (o) => {
      owners.add(o);
      bindGlobalMaterialOwner(o);
    });
    const readyRoutes = makeMaterialRoutes(readyStartup);
    expect(await readyRoutes.status()).toEqual({ state: 'ready' });
    expect(
      await readyRoutes.initialize({ snapshotKey: 'explicit-recovery', mode: 'recover' }),
    ).toMatchObject({
      ok: false,
      message: expect.stringContaining('global-material-recovery-not-required'),
    });

    // (b) Healthy initializable legacy library (must NOT bypass snapshotKey via mode: recover)
    const legacyWs = makeTempWorkspace('recover-gate-legacy-');
    prepareLegacyAuthorFixture(legacyWs.roots);
    const legacyStartup = captureGlobalMaterialStartup(
      legacyWs.roots.registryStateRoot,
      legacyWs.userData,
    );
    const legacyRoutes = makeMaterialRoutes(legacyStartup);
    expect((await legacyRoutes.status()).state).toBe('initializable');
    expect(await legacyRoutes.initialize({ snapshotKey: '', mode: 'recover' })).toMatchObject({
      ok: false,
      message: expect.stringContaining('global-material-recovery-not-required'),
    });
    expect(existsSync(legacyWs.dbPath)).toBe(false);
    expect(existsSync(legacyWs.hintPath)).toBe(false);

    // (c) Healthy unbound pre-binding candidate (status === 'ready')
    const inertWs = makeTempWorkspace('recover-gate-inert-');
    await initializeSupportedPreBindingNativeJournal(inertWs.roots);
    const inertStartup = captureGlobalMaterialStartup(
      inertWs.roots.registryStateRoot,
      inertWs.userData,
    );
    const inertRoutes = makeMaterialRoutes(inertStartup);
    expect(await inertRoutes.status()).toEqual({ state: 'ready' });
    expect(
      await inertRoutes.initialize({ snapshotKey: 'explicit-recovery', mode: 'recover' }),
    ).toMatchObject({
      ok: false,
      message: expect.stringContaining('global-material-recovery-not-required'),
    });
  });

  it('clears failed adoption state after explicit recovery so same-process openOwnerForAuthor succeeds, and serializes concurrent recover calls', async () => {
    const f = makeTempWorkspace('recover-after-fail-');
    prepareLegacyAuthorFixture(f.roots);
    const startup = captureGlobalMaterialStartup(f.roots.registryStateRoot, f.userData);
    const routes = makeMaterialRoutes(startup);
    const status = await routes.status();
    expect(status.state).toBe('initializable');
    if (status.state !== 'initializable') throw new Error('expected initializable');

    // Trigger a genuine failed initializeGlobalLibrary (leaving a rejected `adoption` promise + `.expected`).
    vi.spyOn(SqliteStorage, 'open').mockRejectedValueOnce(new Error('interrupted-schema-open'));
    expect((await routes.initialize({ snapshotKey: status.snapshotKey })).ok).toBe(false);
    expect((await routes.status()).state).toBe('recovery-required');

    // Two concurrent mode: 'recover' calls share one single-flight transition.
    const [r1, r2] = await Promise.all([
      routes.initialize({ snapshotKey: 'explicit-recovery', mode: 'recover' }),
      routes.initialize({ snapshotKey: 'explicit-recovery', mode: 'recover' }),
    ]);
    expect(r1).toEqual({ ok: true });
    expect(r2).toEqual({ ok: true });
    expect(await routes.status()).toEqual({ state: 'ready' });

    const nativeParent = path.join(f.roots.registryStateRoot, 'native');
    const backups = readdirSync(nativeParent).filter((name) =>
      name.startsWith('global-materials-recovery-backup-'),
    );
    expect(backups).toHaveLength(1);

    // Same-process subsequent author write via openOwnerForAuthor must NOT see the stale rejected `adoption`.
    const authorFrame = makeFrame(88);
    const assertBound = await openAndBindGlobalMaterialOwnerForAuthor(
      startup,
      authorFrame.event,
      native,
      (o) => {
        owners.add(o);
        bindGlobalMaterialOwner(o);
      },
      () => undefined,
    );
    expect(() => assertBound()).not.toThrow();
  });
});

describe('No-project global material decon flow (watchedDir = null)', () => {
  it('allows getGlobalMaterialsRoot in dialogueHostRegistry guard and supports create/start/list/get without an open project', async () => {
    const f = makeTempWorkspace('decon-no-proj-');
    const startup = captureGlobalMaterialStartup(f.roots.registryStateRoot, f.userData);
    const owner = await openAndBindGlobalMaterialOwner(startup, (o) => {
      owners.add(o);
      bindGlobalMaterialOwner(o);
    });
    // Explicitly do NOT call allowPath(f.home) — verify getGlobalMaterialsRoot() works with no watched project!
    const globalRoot = getGlobalMaterialsRoot();
    const sampleRel = 'global-decon-story.txt';
    const sampleText = '第一章 初遇\n' + '夜色渐浓，灯火微明，故事悄然展开。'.repeat(120);
    writeFileSync(path.join(globalRoot, sampleRel), sampleText, 'utf8');

    const frame = makeFrame(99);
    const capture = owner.captureAuthorizationForMainFrame(frame.event);
    const reg = await registerMaterial({ scope: 'global' }, sampleRel, {
      globalCapture: capture,
      parse: async () => ({
        ok: true,
        via: 'direct-read',
        kind: 'text',
        notes: [],
        content: sampleText,
        sourceByteHash: `sha256:${createHash('sha256').update(sampleText, 'utf8').digest('hex')}`,
      }),
    });
    expect(reg.outcome).toBe('registered');
    const materialId = reg.materialId!;

    // Verify dialogueHostRegistry guardProjectPath rejects outside paths AND symlinks to globalRoot.
    const outsideDir = mkdtempSync(
      path.join(process.getBuiltinModule('node:os').tmpdir(), 'outside-disallowed-'),
    );
    const symlinkToGlobal = path.join(outsideDir, 'linked-materials');
    symlinkSync(globalRoot, symlinkToGlobal, process.platform === 'win32' ? 'junction' : 'dir');
    for (const badPath of [outsideDir, symlinkToGlobal]) {
      expect(() =>
        captureNativeOperationForAuthor({
          projectPath: badPath,
          roles: {
            extraction: { slot: 'extraction', permissionMode: 'readonly', toolCandidates: [] },
          },
          authorIntake: true,
        }),
      ).toThrow('Path outside allowed scope');
    }

    const pipelineStarted = vi.fn(async () => ({ status: 'done' as const }));
    const decon = createDeconIpcHandlers({ event: frame.event, runPipeline: pipelineStarted });

    const created = await decon.createDecon({
      materialId,
      tier: 'coarse',
      dimensions: ['style'],
      reviewCheckpoints: false,
    });
    expect(created.ok).toBe(true);
    if (!created.ok) throw new Error(created.message);

    const listed = await decon.listDecon({});
    expect(listed.map((j) => j.jobId)).toContain(created.job.jobId);

    const detail = await decon.getDecon({ jobId: created.job.jobId });
    expect(detail?.job.jobId).toBe(created.job.jobId);

    const started = await decon.startDecon({ jobId: created.job.jobId });
    expect(started.ok).toBe(true);
    expect(pipelineStarted).toHaveBeenCalledWith(created.job.jobId);

    // Verify prepareDeconNativeOperation does not fail with "Path outside allowed scope" on getGlobalMaterialsRoot().
    installDeconLlmCoreProduction();
    const op = prepareDeconNativeOperation(started.ok ? started.job : created.job, true);
    expect(typeof op.generateText).toBe('function');
    expect(() =>
      captureNativeOperationForAuthor({
        projectPath: globalRoot,
        roles: {
          extraction: { slot: 'extraction', permissionMode: 'readonly', toolCandidates: [] },
        },
        authorIntake: true,
      }),
    ).not.toThrow('Path outside allowed scope');
    // Confirm DB still has the created global decon job cleanly.
    expect(
      getDb().prepare('SELECT job_id FROM closure_decon_job WHERE job_id=?').get(created.job.jobId),
    ).toEqual({ job_id: created.job.jobId });
  });

  it('routes real non-mock global dialogue host, native usage reads, decon and craft-distill with zero registered projects while keeping ordinary unregistered directories rejected', async () => {
    const f = makeTempWorkspace('decon-real-host-');
    const startup = captureGlobalMaterialStartup(f.roots.registryStateRoot, f.userData);
    mkdirSync(f.roots.materialsRoot, { recursive: true });
    const unboundGlobalRoot = path.normalize(realpathSync.native(f.roots.materialsRoot));

    // Before globalMaterialOwner is bound, opening global host fails closed without poisoning retry.
    setGlobalMaterialOwner(undefined);
    await expect(ensureDialogueHost(unboundGlobalRoot)).rejects.toThrow(
      'work-identity-global-material-owner-unavailable',
    );

    const owner = await openAndBindGlobalMaterialOwner(startup, (o) => {
      owners.add(o);
      bindGlobalMaterialOwner(o);
    });
    const globalRoot = getGlobalMaterialsRoot();
    openedHostPaths.add(globalRoot);

    // Verify ZERO projects are registered in projects.db.
    expect(listProjects()).toEqual([]);

    // Register a real global material with derived text.
    const sampleRel = 'long-novel-global.txt';
    const sampleText = '第一章 启程\n' + '长篇正文内容用于全局拆书与技法提炼测试。'.repeat(120);
    writeFileSync(path.join(globalRoot, sampleRel), sampleText, 'utf8');
    const frame = makeFrame(107);
    const capture = owner.captureAuthorizationForMainFrame(frame.event);
    const reg = await registerMaterial({ scope: 'global' }, sampleRel, {
      globalCapture: capture,
      parse: async () => ({
        ok: true,
        via: 'direct-read',
        kind: 'text',
        notes: [],
        content: sampleText,
        sourceByteHash: `sha256:${createHash('sha256').update(sampleText, 'utf8').digest('hex')}`,
      }),
    });
    expect(reg.outcome).toBe('registered');
    const materialId = reg.materialId!;

    // Real non-mock ensureDialogueHost succeeds on globalRoot with zero registered projects.
    const host = await ensureDialogueHost(globalRoot);
    expect(host).toBeDefined();

    // Create a global decon job and run REAL decon:get (no mocked runPipeline -> invokes real readDeconNativeCost).
    const decon = createDeconIpcHandlers({ event: frame.event });
    const created = await decon.createDecon({
      materialId,
      tier: 'coarse',
      dimensions: ['style'],
      reviewCheckpoints: false,
    });
    expect(created.ok).toBe(true);
    if (!created.ok) throw new Error(created.message);

    // Direct real native usage + operation lookup + readDeconNativeCost all succeed without work-identity-work-unregistered.
    const deconUsage = await readRoutedNativeOperationFamilyUsage({
      projectPath: globalRoot,
      source: 'decon',
      invocationKeyPrefix: `decon:${created.job.jobId}:`,
    });
    expect(deconUsage.operations).toEqual([]);
    await expect(readDeconNativeCost(created.job)).resolves.toBeUndefined();
    await expect(
      readRoutedNativeOperation({
        projectPath: globalRoot,
        source: 'decon',
        invocationKey: `decon:${created.job.jobId}:${created.job.materialContentHash}:${created.job.derivedHash}`,
        attempt: 1,
      }),
    ).resolves.toBeUndefined();

    // Real decon:get executes readDeconNativeCost cleanly without appending any accounting error.
    const detail = await decon.getDecon({ jobId: created.job.jobId });
    expect(detail?.job.jobId).toBe(created.job.jobId);
    expect(detail?.job.error).toBeNull();

    // Real prepareDeconNativeOperation + cold cancelDeconNativeOperation succeed cleanly.
    installDeconLlmCoreProduction();
    const deconOp = prepareDeconNativeOperation(created.job, true);
    expect(typeof deconOp.generateText).toBe('function');
    await expect(
      cancelDeconNativeOperation(created.job, 'test-cold-cancel', capture),
    ).resolves.toBeUndefined();

    // Real prepareCraftDistillOperation + craft-distill operation read succeed on global material.
    installCraftDistillLlmCoreProduction();
    const craftOp = prepareCraftDistillOperation(materialId, true);
    expect(typeof craftOp.generateText).toBe('function');
    await expect(
      readRoutedNativeOperation({
        projectPath: globalRoot,
        source: 'craft-distill',
        invocationKey: `craft:${materialId}:probe`,
        attempt: 1,
      }),
    ).resolves.toBeUndefined();

    // Negative guard: ordinary unregistered non-global directory MUST STILL throw work-identity-work-unregistered.
    const unregisteredDir = mkdtempSync(
      path.join(process.getBuiltinModule('node:os').tmpdir(), 'ordinary-unregistered-'),
    );
    allowPath(unregisteredDir);
    try {
      await expect(ensureDialogueHost(unregisteredDir)).rejects.toThrow(
        'work-identity-work-unregistered',
      );
    } finally {
      revokePath(unregisteredDir);
    }
  });
});
