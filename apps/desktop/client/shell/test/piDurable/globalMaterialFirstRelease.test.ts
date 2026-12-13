import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  home: process.env.HOME ?? '',
  userData: process.env.APPDATA ?? '',
  failFlush: false,
}));
// Fault injection changes only the reservation's disk flush; authority and the
// native factory remain real, including every refusal and close below.
vi.mock('node:fs', async (original) => {
  const actual = await original<typeof import('node:fs')>();
  return {
    ...actual,
    fsyncSync: (descriptor: number) => {
      if (state.failFlush) throw new Error('reservation-flush-failed');
      return actual.fsyncSync(descriptor);
    },
  };
});
vi.mock('node:os', async (original) => ({
  ...(await original<typeof import('node:os')>()),
  homedir: () => state.home,
}));
vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getPath: (name: string) => {
      if (name !== 'userData') throw new Error('unexpected application path');
      return state.userData;
    },
    requestSingleInstanceLock: () => true,
  },
  ipcMain: { handle: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] },
}));

import { captureGlobalMaterialStartup } from '../../main/bootstrap/globalMaterialFirstRelease';
import { closeDb, getDb } from '../../main/db';
import { bindGlobalMaterialOwner, registerMaterial } from '../../main/db/materialIndexer';
import { allowPath, revokePath } from '../../main/ipc/pathGuard';
import {
  globalMaterialOwnerDbPath,
  type GlobalMaterialOwnerRuntime,
} from '../../main/runtime/piDurable/globalMaterialOwner';
import { mainFrame, readDb } from './globalMaterialOwnerFixture';
import { assertFirstReleaseImportOrder } from './firstReleaseImportOrder';

const owners: GlobalMaterialOwnerRuntime[] = [];
function allocation() {
  const configured = process.env.NATIVE_OWNER_FOUNDATION_TEST_ROOT;
  const parent =
    configured && path.isAbsolute(configured)
      ? configured
      : process.getBuiltinModule('node:os').tmpdir();
  const root = mkdtempSync(path.join(parent, 'first-release-'));
  const home = path.join(root, 'home'),
    userData = path.join(root, 'app-user-data');
  mkdirSync(home);
  state.home = home;
  state.userData = userData;
  allowPath(home);
  const namespace = path.join(home, '.closure');
  const roots = {
    registryStateRoot: path.join(namespace, 'data'),
    materialsRoot: path.join(namespace, 'materials'),
  };
  return {
    home,
    userData,
    namespace,
    roots,
    hint: path.join(userData, 'global-material-native-journal.expected'),
  };
}
async function enrolled() {
  const allocated = allocation();
  const startup = captureGlobalMaterialStartup(
    allocated.roots.registryStateRoot,
    allocated.userData,
  );
  getDb();
  const owner = await startup.openOwner();
  owners.push(owner);
  return { ...allocated, owner };
}
async function close(owner: GlobalMaterialOwnerRuntime) {
  await owner.closeForMaintenance();
  owners.splice(owners.indexOf(owner), 1);
}
afterEach(async () => {
  state.failFlush = false;
  vi.restoreAllMocks();
  while (owners.length) await owners.pop()!.closeForMaintenance();
  closeDb();
  revokePath(state.home);
});

it('CR176 ordinary production provider captures before registry initialization and admits the real first local import', async () => {
  const allocated = allocation();
  const startupMod = await import('../../main/bootstrap/ordinaryGlobalMaterialStartup');
  startupMod.captureOrdinaryGlobalMaterialStartup();
  const { ordinaryGlobalMaterialStartup } = startupMod;
  expect(existsSync(allocated.roots.registryStateRoot)).toBe(true);
  expect(existsSync(path.join(allocated.roots.registryStateRoot, 'projects.db'))).toBe(false);
  expect(existsSync(globalMaterialOwnerDbPath(allocated.roots))).toBe(false);
  expect(existsSync(allocated.hint)).toBe(true);
  getDb();
  const owner = await ordinaryGlobalMaterialStartup.openOwner();
  owners.push(owner);
  bindGlobalMaterialOwner(owner);
  writeFileSync(
    path.join(allocated.roots.materialsRoot, 'first.txt'),
    '真实首次本地材料。'.repeat(200),
  );
  const result = await registerMaterial({ scope: 'global' }, 'first.txt', {
    globalCapture: owner.captureAuthorizationForMainFrame(mainFrame().event),
  });
  expect(result.outcome).toBe('registered');
  expect(
    readDb(owner.dbPath, (db) =>
      db
        .prepare(
          "SELECT count(*) AS n FROM entries WHERE json_extract(record,'$.kind')='closure.global-material-parser-source'",
        )
        .get(),
    ),
  ).toEqual({ n: 1 });
  expect(
    readDb(owner.dbPath, (db) => db.prepare('SELECT count(*) AS n FROM closure_pi_attempts').get()),
  ).toEqual({ n: 0 });
});

it('CR176 restart opens the same native identity and projects.db rebuild creates no new owner', async () => {
  const { owner, roots, userData } = await enrolled(),
    original = owner.binding;
  await close(owner);
  closeDb();
  renameSync(
    path.join(roots.registryStateRoot, 'projects.db'),
    path.join(roots.registryStateRoot, 'projects-retained.db'),
  );
  const startup = captureGlobalMaterialStartup(roots.registryStateRoot, userData);
  getDb();
  const reopened = await startup.openOwner();
  owners.push(reopened);
  expect(reopened.binding).toEqual(original);
  expect(await startup.openOwner()).toBe(reopened);
});

it.each(['missing', 'corrupt'] as const)(
  'CR176 enrolled %s journal refuses without replacement enrollment',
  async (kind) => {
    const { owner, roots, userData, hint } = await enrolled(),
      file = owner.dbPath;
    await close(owner);
    renameSync(file, `${file}-retained`);
    if (kind === 'corrupt') writeFileSync(file, 'invalid sqlite bytes');
    const before = kind === 'corrupt' ? readFileSync(file) : undefined;
    const startup = captureGlobalMaterialStartup(roots.registryStateRoot, userData);
    await expect(startup.openOwner()).rejects.toThrow();
    expect(existsSync(hint)).toBe(true);
    if (kind === 'corrupt') expect(readFileSync(file)).toEqual(before);
    else expect(existsSync(file)).toBe(false);
  },
);

it.each(['namespace', 'registry', 'materials'] as const)(
  'CR176 enrolled %s physical replacement refuses',
  async (kind) => {
    const { owner, roots, userData, namespace } = await enrolled();
    await close(owner);
    closeDb();
    const target =
      kind === 'namespace'
        ? namespace
        : kind === 'registry'
          ? roots.registryStateRoot
          : roots.materialsRoot;
    renameSync(target, `${target}-retained`);
    mkdirSync(target);
    // For root replacement, retain the actual journal bytes rather than silently
    // testing only missing-file refusal. Its old physical binding must still fail.
    if (kind === 'registry') {
      const retained = path.join(`${target}-retained`, 'native');
      renameSync(retained, path.join(target, 'native'));
    }
    const startup = captureGlobalMaterialStartup(roots.registryStateRoot, userData);
    await expect(startup.openOwner()).rejects.toThrow();
    expect(existsSync(path.join(userData, 'global-material-native-journal.expected'))).toBe(true);
  },
);

it('CR176 interrupted reservation survives restart and full namespace loss without granting a new capability', async () => {
  const { roots, userData, namespace, hint } = allocation();
  captureGlobalMaterialStartup(roots.registryStateRoot, userData);
  expect(existsSync(hint)).toBe(true);
  const restart = captureGlobalMaterialStartup(roots.registryStateRoot, userData);
  await expect(restart.openOwner()).rejects.toThrow('expected-journal-missing');
  renameSync(namespace, `${namespace}-retained`);
  const afterLoss = captureGlobalMaterialStartup(roots.registryStateRoot, userData);
  getDb();
  await expect(afterLoss.openOwner()).rejects.toThrow('expected-journal-missing');
  expect(existsSync(globalMaterialOwnerDbPath(roots))).toBe(false);
});

it('CR176 an existing unqualified legacy namespace cannot bootstrap, even without projects.db or a hint', async () => {
  const { namespace, roots, userData, hint } = allocation();
  mkdirSync(namespace);
  writeFileSync(path.join(namespace, 'retained.txt'), 'legacy content');
  const startup = captureGlobalMaterialStartup(roots.registryStateRoot, userData);
  getDb();
  await expect(startup.openOwner()).rejects.toThrow('expected-journal-missing');
  expect(readFileSync(path.join(namespace, 'retained.txt'), 'utf8')).toBe('legacy content');
  expect(existsSync(globalMaterialOwnerDbPath(roots))).toBe(false);
  expect(existsSync(hint)).toBe(false);
});

it('CR176 another process observing an owned fresh namespace has no creation capability', async () => {
  const { roots, userData } = allocation();
  const creator = captureGlobalMaterialStartup(roots.registryStateRoot, userData);
  const observer = captureGlobalMaterialStartup(roots.registryStateRoot, userData);
  getDb();
  await expect(observer.openOwner()).rejects.toThrow('expected-journal-missing');
  const owner = await creator.openOwner();
  owners.push(owner);
  expect(owner.binding.scope.kind).toBe('global-materials');
});

it.each(['namespace', 'registry', 'materials', 'hint'] as const)(
  'CR176 own creation capability refuses %s replacement before enrollment',
  async (kind) => {
    const { namespace, roots, userData, hint } = allocation();
    const startup = captureGlobalMaterialStartup(roots.registryStateRoot, userData);
    const target =
      kind === 'namespace'
        ? namespace
        : kind === 'registry'
          ? roots.registryStateRoot
          : kind === 'materials'
            ? roots.materialsRoot
            : hint;
    renameSync(target, `${target}-retained`);
    if (kind === 'hint') writeFileSync(target, 'replacement');
    else mkdirSync(target);
    await expect(startup.openOwner()).rejects.toThrow('physical-drift');
    expect(existsSync(globalMaterialOwnerDbPath(roots))).toBe(false);
  },
);

it('CR176 preexisting linked ancestor refuses before any application directory creation', () => {
  const { home, roots, userData } = allocation();
  const target = path.join(home, 'actual-parent');
  mkdirSync(target);
  const link = path.join(home, 'linked-parent');
  symlinkSync(target, link, 'junction');
  expect(() =>
    captureGlobalMaterialStartup(path.join(link, 'new-namespace', 'data'), userData),
  ).toThrow('link-substitution');
  expect(existsSync(path.join(target, 'new-namespace'))).toBe(false);
  expect(existsSync(roots.registryStateRoot)).toBe(false);
});

it('CR176 reservation persistence failure leaves a new namespace unavailable on restart', async () => {
  const { namespace, roots, userData, hint } = allocation();
  state.failFlush = true;
  expect(() => captureGlobalMaterialStartup(roots.registryStateRoot, userData)).toThrow(
    'reservation-flush-failed',
  );
  state.failFlush = false;
  expect(existsSync(namespace)).toBe(true);
  expect(existsSync(hint)).toBe(true);
  const restart = captureGlobalMaterialStartup(roots.registryStateRoot, userData);
  getDb();
  await expect(restart.openOwner()).rejects.toThrow('expected-journal-missing');
  expect(existsSync(globalMaterialOwnerDbPath(roots))).toBe(false);
});

it('CR176 a qualified existing journal records a negative expectation before returning the owner', async () => {
  const { owner, roots, userData, hint } = await enrolled(),
    original = owner.binding;
  await close(owner);
  renameSync(hint, `${hint}-retained`);
  const restart = captureGlobalMaterialStartup(roots.registryStateRoot, userData);
  const reopened = await restart.openOwner();
  owners.push(reopened);
  expect(existsSync(hint)).toBe(true);
  expect(reopened.binding).toEqual(original);
});

it('CR176 failure to persist an existing qualified journal expectation exposes no owner', async () => {
  const { owner, roots, userData, hint } = await enrolled(),
    original = owner.binding;
  await close(owner);
  renameSync(hint, `${hint}-retained`);
  const startup = captureGlobalMaterialStartup(roots.registryStateRoot, userData);
  state.failFlush = true;
  await expect(startup.openOwner()).rejects.toThrow('reservation-flush-failed');
  state.failFlush = false;
  const reopened = await captureGlobalMaterialStartup(
    roots.registryStateRoot,
    userData,
  ).openOwner();
  owners.push(reopened);
  expect(reopened.binding).toEqual(original);
  expect(
    readDb(reopened.dbPath, (db) => db.prepare('SELECT count(*) AS n FROM entries').get()),
  ).toEqual({ n: 0 });
});

it('CR176 an incomplete journal is retained after refused enrollment and cannot be freshened on restart', async () => {
  const { roots, userData, hint } = allocation();
  const startup = captureGlobalMaterialStartup(roots.registryStateRoot, userData);
  const journal = globalMaterialOwnerDbPath(roots);
  mkdirSync(path.dirname(journal), { recursive: true });
  writeFileSync(journal, 'interrupted journal');
  const before = readFileSync(journal);
  await expect(startup.openOwner()).rejects.toThrow('owner-already-exists');
  await expect(
    captureGlobalMaterialStartup(roots.registryStateRoot, userData).openOwner(),
  ).rejects.toThrow();
  expect(readFileSync(journal)).toEqual(before);
  expect(existsSync(hint)).toBe(true);
});

it('CR176 deliberate loss of both namespaces creates a different store identity and never resolves old receipts', async () => {
  const { owner, namespace, roots, userData } = await enrolled(),
    original = owner.binding;
  await close(owner);
  closeDb();
  renameSync(namespace, `${namespace}-retained`);
  renameSync(userData, `${userData}-retained`);
  const startup = captureGlobalMaterialStartup(roots.registryStateRoot, userData);
  getDb();
  const replacement = await startup.openOwner();
  owners.push(replacement);
  expect(replacement.binding.scope.storeId).not.toBe(original.scope.storeId);
  expect(replacement.binding.scope.libraryId).not.toBe(original.scope.libraryId);
  expect(
    readDb(replacement.dbPath, (db) => db.prepare('SELECT count(*) AS n FROM entries').get()),
  ).toEqual({ n: 0 });
});

it('CR176 native bootstrap grants neither watcher author intake nor model permission', async () => {
  const { owner, roots } = await enrolled();
  bindGlobalMaterialOwner(owner);
  writeFileSync(path.join(roots.materialsRoot, 'watcher.txt'), '未授权的新材料。'.repeat(200));
  expect(await registerMaterial({ scope: 'global' }, 'watcher.txt')).toMatchObject({
    outcome: 'rejected',
    reason: 'global-material-author-intake-required',
  });
  expect(
    readDb(owner.dbPath, (db) => db.prepare('SELECT count(*) AS n FROM entries').get()),
  ).toEqual({ n: 0 });
  expect(owner.globalLLMSuffix(owner.captureAuthorizationForMainFrame(mainFrame().event))).toEqual({
    status: 'refused',
    reason: 'global-llm-plan-unqualified',
  });
  expect(
    readDb(owner.dbPath, (db) => db.prepare('SELECT count(*) AS n FROM closure_pi_attempts').get()),
  ).toEqual({ n: 0 });
});

it('CR176 normal entry retains privateProfile first and captures before business imports', () => {
  const source = readFileSync(path.resolve('main/index.ts'), 'utf8');
  expect(() => assertFirstReleaseImportOrder(source)).not.toThrow();
  const registry = source.indexOf('if (!initProjectRegistryOrExit()) return;');
  expect(registry).toBeGreaterThan(0);
  expect(registry).toBeLessThan(source.indexOf('openAndBindGlobalMaterialOwner('));
});

it.each(['missing', 'linked'] as const)(
  'CR176 committed relocation restarts from its native locator with unused default root %s',
  async (oldRoot) => {
    const { owner, home, roots, userData, hint } = await enrolled(),
      original = owner.binding;
    const moved = path.join(home, 'committed-relocated-materials');
    renameSync(roots.materialsRoot, moved);
    const committed = await owner.rebindSameLibraryForMaintenance(mainFrame().event, moved);
    await close(owner);
    closeDb();
    const before = readDb(globalMaterialOwnerDbPath(roots), (db) =>
      db.prepare('SELECT record FROM entries ORDER BY rowid').all(),
    );
    expect(before.length).toBeGreaterThan(0);
    let unusedTarget: string | undefined;
    if (oldRoot === 'linked') {
      unusedTarget = path.join(home, 'unused-old-default-target');
      mkdirSync(unusedTarget);
      writeFileSync(path.join(unusedTarget, 'sentinel.txt'), 'unused target remains untouched');
      symlinkSync(unusedTarget, roots.materialsRoot, 'junction');
    }
    const restart = captureGlobalMaterialStartup(roots.registryStateRoot, userData);
    getDb();
    const reopened = await restart.openOwner();
    owners.push(reopened);
    expect(reopened.binding).toEqual(committed);
    expect(reopened.binding.scope.storeId).toBe(original.scope.storeId);
    expect(reopened.binding.scope.libraryId).toBe(original.scope.libraryId);
    expect(reopened.binding.scope.rootBindingRevision).toBe(original.scope.rootBindingRevision + 1);
    expect(reopened.binding.canonicalMaterialsRoot).not.toBe(original.canonicalMaterialsRoot);
    expect(reopened.binding.rootWitness).toEqual(original.rootWitness);
    expect(existsSync(hint)).toBe(true);
    expect(
      readDb(reopened.dbPath, (db) =>
        db.prepare('SELECT record FROM entries ORDER BY rowid').all(),
      ),
    ).toEqual(before);
    if (unusedTarget)
      expect(readFileSync(path.join(unusedTarget, 'sentinel.txt'), 'utf8')).toBe(
        'unused target remains untouched',
      );
    else expect(existsSync(roots.materialsRoot)).toBe(false);
  },
);

it('CR176 a changed default registry resolver refuses before reading a different native journal', async () => {
  const { owner, home, roots, userData } = await enrolled();
  await close(owner);
  closeDb();
  const startup = captureGlobalMaterialStartup(roots.registryStateRoot, userData);
  const differentHome = path.join(home, 'different-profile');
  const foreignRoots = {
    registryStateRoot: path.join(differentHome, '.closure', 'data'),
    materialsRoot: path.join(differentHome, '.closure', 'materials'),
  };
  const foreignJournal = globalMaterialOwnerDbPath(foreignRoots);
  mkdirSync(path.dirname(foreignJournal), { recursive: true });
  writeFileSync(foreignJournal, 'must not be opened as a native journal');
  state.home = differentHome;
  try {
    await expect(startup.openOwner()).rejects.toThrow(
      'global-material-startup-registry-root-mismatch',
    );
    expect(readFileSync(foreignJournal, 'utf8')).toBe('must not be opened as a native journal');
  } finally {
    state.home = home;
  }
});
