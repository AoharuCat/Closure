import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { afterEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  home: process.env.HOME ?? '',
  spellings: new Map<string, string>(),
}));
vi.mock('node:os', async (original) => ({
  ...(await original<typeof import('node:os')>()),
  homedir: () => state.home,
}));
vi.mock('electron', () => ({
  app: { isPackaged: false },
  ipcMain: { handle: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('node:fs', async (original) => {
  const actual = await original<typeof import('node:fs')>();
  const native = ((...args: Parameters<typeof actual.realpathSync.native>) => {
    const result = actual.realpathSync.native(...args);
    return state.spellings.get(path.resolve(String(args[0]))) ?? result;
  }) as typeof actual.realpathSync.native;
  return { ...actual, realpathSync: Object.assign(actual.realpathSync.bind(actual), { native }) };
});

import {
  captureGlobalMaterialStartup,
  openAndBindGlobalMaterialOwner,
} from '../../main/bootstrap/globalMaterialFirstRelease';
import { closeDb, getDb } from '../../main/db';
import {
  globalMaterialOwnerDbPath,
  openGlobalMaterialOwner,
  readGlobalMaterialOwnerBinding,
  type GlobalMaterialOwnerRuntime,
} from '../../main/runtime/piDurable/globalMaterialOwner';
import { assertFirstReleaseImportOrder } from './firstReleaseImportOrder';

const owners = new Set<GlobalMaterialOwnerRuntime>();
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function allocate() {
  const configured = process.env.NATIVE_OWNER_FOUNDATION_TEST_ROOT;
  const parent =
    configured && path.isAbsolute(configured)
      ? configured
      : process.getBuiltinModule('node:os').tmpdir();
  const root = mkdtempSync(path.join(parent, 'first-release-followup03-'));
  const home = path.join(root, 'home'),
    userData = path.join(root, 'app-user-data');
  mkdirSync(home);
  state.home = home;
  const namespace = path.join(home, '.closure');
  return {
    root,
    home,
    userData,
    namespace,
    roots: {
      registryStateRoot: path.join(namespace, 'data'),
      materialsRoot: path.join(namespace, 'materials'),
    },
  };
}
async function enrolled() {
  const allocated = allocate(),
    startup = captureGlobalMaterialStartup(allocated.roots.registryStateRoot, allocated.userData);
  getDb();
  const owner = await startup.openOwner();
  owners.add(owner);
  return { ...allocated, owner };
}
async function close(owner: GlobalMaterialOwnerRuntime) {
  await owner.closeForMaintenance();
  owners.delete(owner);
}
afterEach(async () => {
  state.spellings.clear();
  vi.restoreAllMocks();
  for (const owner of owners) await owner.closeForMaintenance();
  owners.clear();
  closeDb();
});

it.each(['case-distinct', 'same-spelling'] as const)(
  'CR191 distinct actual registry roots refuse canonical spelling seam %s',
  async (mode) => {
    const { root, home, roots, userData, owner } = await enrolled(),
      original = owner.binding;
    await close(owner);
    const otherHome = path.join(root, 'other-physical-home'),
      otherRegistry = path.join(otherHome, '.closure', 'data');
    mkdirSync(otherRegistry, { recursive: true });
    expect(statSync(roots.registryStateRoot, { bigint: true }).ino).not.toBe(
      statSync(otherRegistry, { bigint: true }).ino,
    );
    const journal = globalMaterialOwnerDbPath(roots),
      digest = () => createHash('sha256').update(readFileSync(journal)).digest('hex');
    const before = digest();
    // Negative spelling seams only. Both actual directories, lstat witnesses,
    // and the already qualified journal are genuine; no case-sensitive FS claim.
    const spelling = path.join(root, 'canonical-registry');
    state.spellings.set(roots.registryStateRoot, spelling);
    state.spellings.set(
      otherRegistry,
      mode === 'case-distinct' ? spelling.toUpperCase() : spelling,
    );
    state.home = otherHome;
    expect(() => captureGlobalMaterialStartup(roots.registryStateRoot, userData)).toThrow(
      'registry-root-mismatch',
    );
    expect(digest()).toBe(before);
    state.spellings.clear();
    state.home = home;
    const reopened = await openGlobalMaterialOwner(readGlobalMaterialOwnerBinding());
    owners.add(reopened);
    expect(reopened.binding).toEqual(original);
  },
);

it('CR191 actual ordinary Windows case aliases retain the same physical native binding', async () => {
  const { roots, userData, owner } = await enrolled(),
    original = owner.binding;
  await close(owner);
  const alias =
    process.platform === 'win32'
      ? roots.registryStateRoot.toUpperCase()
      : path.join(roots.registryStateRoot, '.');
  expect(statSync(alias, { bigint: true }).ino).toBe(
    statSync(roots.registryStateRoot, { bigint: true }).ino,
  );
  const reopened = await captureGlobalMaterialStartup(alias, userData).openOwner();
  owners.add(reopened);
  expect(reopened.binding).toEqual(original);
});

it.each(['namespace-inside-userData', 'userData-inside-namespace'] as const)(
  'CR191 missing path separation refuses %s',
  (direction) => {
    const { home, namespace, roots } = allocate();
    const userData =
      direction === 'namespace-inside-userData' ? home : path.join(namespace, 'missing-user-data');
    expect(() => captureGlobalMaterialStartup(roots.registryStateRoot, userData)).toThrow(
      'expectation-not-separate',
    );
    expect(() => statSync(namespace)).toThrow();
  },
);

it('CR195 inline type-only named bootstrap imports are rejected while value and side-effect imports remain', () => {
  const modules = ['./bootstrap/privateProfile', './bootstrap/ordinaryGlobalMaterialStartup'];
  for (const erased of [0, 1]) {
    const source = modules
      .map((specifier, index) =>
        index === erased
          ? `import { type Bootstrap } from '${specifier}';`
          : `import '${specifier}';`,
      )
      .join('\n');
    const output = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.ESNext },
    }).outputText;
    expect(output).not.toContain(modules[erased]);
    expect(() => assertFirstReleaseImportOrder(source)).toThrow('first-release-import-order');
  }
  for (const [valueImport, use] of [
    ['import { type Bootstrap, ordinaryGlobalMaterialStartup }', 'ordinaryGlobalMaterialStartup'],
    ['import startup, { type Bootstrap }', 'startup'],
    ['import * as startup', 'startup'],
  ]) {
    expect(() =>
      assertFirstReleaseImportOrder(
        `/* first */ import './bootstrap/privateProfile';\n${valueImport}\nfrom './bootstrap/ordinaryGlobalMaterialStartup';\nvoid ${use};`,
      ),
    ).not.toThrow();
  }
});

it('CR196 asynchronous successful binding completes before returning the actual acquired owner', async () => {
  const { roots, userData } = allocate(),
    startup = captureGlobalMaterialStartup(roots.registryStateRoot, userData);
  const entered = deferred(),
    release = deferred();
  let acquired: GlobalMaterialOwnerRuntime | undefined,
    settled = false;
  const completion = openAndBindGlobalMaterialOwner(startup, async (owner) => {
    acquired = owner;
    owners.add(owner);
    entered.resolve();
    await release.promise;
  });
  void completion.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  try {
    await entered.promise;
    await Promise.resolve();
    expect(settled).toBe(false);
  } finally {
    release.resolve();
  }
  expect(await completion).toBe(acquired);
  expect(settled).toBe(true);
});

it('CR196 synchronous binding returns the actual acquired owner', async () => {
  const { roots, userData } = allocate(),
    startup = captureGlobalMaterialStartup(roots.registryStateRoot, userData);
  let acquired: GlobalMaterialOwnerRuntime | undefined;
  const result = await openAndBindGlobalMaterialOwner(startup, (owner) => {
    acquired = owner;
    owners.add(owner);
  });
  expect(result).toBe(acquired);
});

it.each([false, true])(
  'CR196 asynchronous bind rejection closes the actual owner and retains close failure %s',
  async (closeFails) => {
    const { roots, userData } = allocate(),
      startup = captureGlobalMaterialStartup(roots.registryStateRoot, userData);
    let acquired: GlobalMaterialOwnerRuntime | undefined,
      closes = 0;
    let failure: unknown;
    try {
      await openAndBindGlobalMaterialOwner(startup, async (owner) => {
        acquired = owner;
        owners.add(owner);
        const actualClose = owner.closeForMaintenance.bind(owner);
        vi.spyOn(owner, 'closeForMaintenance').mockImplementation(async () => {
          closes++;
          const receipt = await actualClose();
          if (closeFails) throw new Error('async-bind-close-failure');
          return receipt;
        });
        await Promise.resolve();
        throw new Error('async-bind-rejection');
      });
    } catch (error) {
      failure = error;
    }
    if (closeFails) {
      expect(failure).toBeInstanceOf(AggregateError);
      expect((failure as AggregateError).errors.map((error) => error.message)).toEqual([
        'async-bind-rejection',
        'async-bind-close-failure',
      ]);
    } else expect((failure as Error).message).toBe('async-bind-rejection');
    expect(closes).toBe(1);
    expect(acquired).toBeDefined();
    vi.restoreAllMocks();
    owners.delete(acquired!);
    const reopened = await openGlobalMaterialOwner(readGlobalMaterialOwnerBinding());
    owners.add(reopened);
    expect(reopened.binding).toEqual(acquired!.binding);
  },
);
