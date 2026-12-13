import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import pino from 'pino';
import ts from 'typescript';
import { afterEach, expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({
  home: process.env.HOME ?? '',
  userData: process.env.APPDATA ?? '',
  failFlush: false,
  flushes: 0,
  afterOpen: undefined as
    | ((
        owner: import('../../main/runtime/piDurable/globalMaterialOwner').GlobalMaterialOwnerRuntime,
      ) => void)
    | undefined,
  beforeBinding: undefined as (() => void) | undefined,
  afterMkdir: undefined as ((value: string) => void) | undefined,
  mkdirModes: [] as { path: string; mode: unknown }[],
  lock: true,
  lockCalls: 0,
}));
vi.mock('node:os', async (original) => ({
  ...(await original<typeof import('node:os')>()),
  homedir: () => state.home,
}));
vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getPath: () => state.userData,
    requestSingleInstanceLock: () => {
      state.lockCalls++;
      return state.lock;
    },
  },
  ipcMain: { handle: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('node:fs', async (original) => {
  const actual = await original<typeof import('node:fs')>();
  return {
    ...actual,
    fsyncSync: (fd: number) => {
      state.flushes++;
      if (state.failFlush) throw new Error('reservation-flush-failed');
      return actual.fsyncSync(fd);
    },
    mkdirSync: (...args: Parameters<typeof actual.mkdirSync>) => {
      const result = actual.mkdirSync(...args);
      state.mkdirModes.push({
        path: String(args[0]),
        mode: typeof args[1] === 'object' ? args[1]?.mode : args[1],
      });
      state.afterMkdir?.(String(args[0]));
      return result;
    },
  };
});
// These seams delegate actual native initialization and transaction ownership.
// They inject only validation/close faults around actual opened owners.
vi.mock('../../main/runtime/piDurable/globalMaterialOwner', async (original) => {
  const actual =
    await original<typeof import('../../main/runtime/piDurable/globalMaterialOwner')>();
  return {
    ...actual,
    bootstrapGlobalMaterialOwner: async (
      ...args: Parameters<typeof actual.bootstrapGlobalMaterialOwner>
    ) => {
      const owner = await actual.bootstrapGlobalMaterialOwner(...args);
      state.afterOpen?.(owner);
      return owner;
    },
    openGlobalMaterialOwner: async (...args: Parameters<typeof actual.openGlobalMaterialOwner>) => {
      const owner = await actual.openGlobalMaterialOwner(...args);
      state.afterOpen?.(owner);
      return owner;
    },
  };
});
vi.mock('../../main/runtime/piDurable/factory', async (original) => {
  const actual = await original<typeof import('../../main/runtime/piDurable/factory')>();
  return {
    ...actual,
    openClosurePiDurableRuntime: (
      options: Parameters<typeof actual.openClosurePiDurableRuntime>[0],
    ) => {
      const initialize = options.initializeOwnerBinding;
      return actual.openClosurePiDurableRuntime({
        ...options,
        initializeOwnerBinding:
          initialize === undefined
            ? undefined
            : (tx, now) => {
                state.beforeBinding?.();
                return initialize(tx, now);
              },
      });
    },
  };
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
import { readDb } from './globalMaterialOwnerFixture';
import { assertFirstReleaseImportOrder } from './firstReleaseImportOrder';

const owners = new Set<GlobalMaterialOwnerRuntime>();
function allocate() {
  const configured = process.env.NATIVE_OWNER_FOUNDATION_TEST_ROOT;
  const parent =
    configured && path.isAbsolute(configured)
      ? configured
      : process.getBuiltinModule('node:os').tmpdir();
  const root = mkdtempSync(path.join(parent, 'first-release-review-'));
  const home = path.join(root, 'home'),
    userData = path.join(root, 'app-user-data');
  mkdirSync(home);
  state.home = home;
  state.userData = userData;
  const namespace = path.join(home, '.closure');
  const roots = {
    registryStateRoot: path.join(namespace, 'data'),
    materialsRoot: path.join(namespace, 'materials'),
  };
  return {
    root,
    home,
    namespace,
    roots,
    userData,
    hint: path.join(userData, 'global-material-native-journal.expected'),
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
  state.afterOpen = undefined;
  state.beforeBinding = undefined;
  state.afterMkdir = undefined;
  state.failFlush = false;
  state.flushes = 0;
  state.mkdirModes = [];
  vi.restoreAllMocks();
  for (const owner of owners) await owner.closeForMaintenance();
  owners.clear();
  closeDb();
});

it('CR178 an existing failed marker must retry a qualified flush on every startup before exposure', async () => {
  const { owner, roots, userData, hint } = await enrolled(),
    original = owner.binding;
  await close(owner);
  renameSync(hint, `${hint}-retained`);
  state.failFlush = true;
  await expect(
    captureGlobalMaterialStartup(roots.registryStateRoot, userData).openOwner(),
  ).rejects.toThrow('reservation-flush-failed');
  expect(existsSync(hint)).toBe(true);
  const attempts = state.flushes;
  await expect(
    captureGlobalMaterialStartup(roots.registryStateRoot, userData).openOwner(),
  ).rejects.toThrow('reservation-flush-failed');
  expect(state.flushes).toBe(attempts + 1);
  state.failFlush = false;
  const reopened = await captureGlobalMaterialStartup(
    roots.registryStateRoot,
    userData,
  ).openOwner();
  owners.add(reopened);
  expect(reopened.binding).toEqual(original);
  expect(state.flushes).toBe(attempts + 2);
});

it('CR179 extended Windows aliases cannot put userData below a missing application namespace', () => {
  const { roots, namespace } = allocate();
  const alias = path.toNamespacedPath(path.join(namespace, 'nested-app-data'));
  expect(() => captureGlobalMaterialStartup(roots.registryStateRoot, alias)).toThrow(
    'expectation-not-separate',
  );
  expect(existsSync(namespace)).toBe(false);
});

it('CR179 nearest existing ancestor resolves a real short-name alias before separation', () => {
  const { root, home, roots, namespace } = allocate();
  let alias = home;
  if (process.platform === 'win32') {
    const result = spawnSync(
      path.join(process.env.SYSTEMROOT!, 'System32', 'cmd.exe'),
      ['/d', '/c', `for %I in ("${home}") do @echo %~sI`],
      { encoding: 'utf8', windowsHide: true, windowsVerbatimArguments: true },
    );
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(result.signal).toBeNull();
    alias = result.stdout.trim();
  }
  expect(path.isAbsolute(alias)).toBe(true);
  writeFileSync(
    path.join(root, 'short-name-observation.json'),
    JSON.stringify({ original: home, alias, distinct: alias.toLowerCase() !== home.toLowerCase() }),
  );
  expect(() =>
    captureGlobalMaterialStartup(
      roots.registryStateRoot,
      path.join(alias, '.closure', 'nested-app-data'),
    ),
  ).toThrow('expectation-not-separate');
  expect(existsSync(namespace)).toBe(false);
});

it('CR179 separation is rechecked after real directory creation before reserving a marker', () => {
  const { roots, namespace, userData } = allocate();
  state.afterMkdir = (value) => {
    if (path.resolve(value) !== userData) return;
    state.afterMkdir = undefined;
    renameSync(userData, `${userData}-retained`);
    symlinkSync(namespace, userData, 'junction');
  };
  expect(() => captureGlobalMaterialStartup(roots.registryStateRoot, userData)).toThrow(
    'expectation-not-separate',
  );
  expect(existsSync(path.join(namespace, 'global-material-native-journal.expected'))).toBe(false);
});

it('CR180 fresh capture refuses a different ordinary registry before creating its namespace', () => {
  const { roots, home, namespace, userData } = allocate();
  state.home = path.join(home, 'other-profile');
  expect(() => captureGlobalMaterialStartup(roots.registryStateRoot, userData)).toThrow(
    'registry-root-mismatch',
  );
  expect(existsSync(namespace)).toBe(false);
});

it.each(['resolver', 'hint'] as const)(
  'CR180 and CR186 fresh %s drift inside real initial binding rolls back native enrollment',
  async (drift) => {
    const { roots, userData, home, hint } = allocate();
    const startup = captureGlobalMaterialStartup(roots.registryStateRoot, userData);
    getDb();
    state.beforeBinding = () => {
      state.beforeBinding = undefined;
      if (drift === 'resolver') state.home = path.join(home, 'other-profile');
      else {
        renameSync(hint, `${hint}-retained`);
        writeFileSync(hint, 'replacement marker');
      }
    };
    await expect(startup.openOwner()).rejects.toThrow(
      drift === 'resolver' ? 'registry-root-mismatch' : 'physical-drift',
    );
    state.home = home;
    expect(
      readDb(globalMaterialOwnerDbPath(roots), (db) =>
        db
          .prepare(
            "SELECT count(*) AS n FROM sqlite_master WHERE name='closure_pi_native_owner_binding'",
          )
          .get(),
      ),
    ).toEqual({ n: 0 });
    expect(existsSync(hint)).toBe(true);
    await expect(
      captureGlobalMaterialStartup(roots.registryStateRoot, userData).openOwner(),
    ).rejects.toThrow();
  },
);

it('CR181 new private directories request owner-only modes and existing userData modes remain unchanged', async () => {
  const { roots, namespace, userData } = allocate();
  mkdirSync(userData, { mode: 0o750 });
  const before = statSync(userData).mode;
  const startup = captureGlobalMaterialStartup(roots.registryStateRoot, userData);
  const opened = await startup.openOwner();
  owners.add(opened);
  for (const target of [namespace, roots.registryStateRoot, roots.materialsRoot, userData]) {
    expect(state.mkdirModes.some((call) => call.path === target && call.mode === 0o700)).toBe(true);
    if (process.platform !== 'win32' && target !== userData)
      expect(statSync(target).mode & 0o077).toBe(0);
  }
  expect(statSync(userData).mode).toBe(before);
});

it.each(['fresh', 'existing'] as const)(
  'CR180 %s owner is closed if the ordinary resolver changes after actual async open',
  async (mode) => {
    const allocated: ReturnType<typeof allocate> & { owner?: GlobalMaterialOwnerRuntime } =
      mode === 'existing' ? await enrolled() : allocate();
    if (allocated.owner) await close(allocated.owner);
    const startup = captureGlobalMaterialStartup(
      allocated.roots.registryStateRoot,
      allocated.userData,
    );
    let actualOwner: GlobalMaterialOwnerRuntime | undefined;
    let closes = 0;
    state.afterOpen = (owner) => {
      state.afterOpen = undefined;
      actualOwner = owner;
      owners.add(owner);
      const actualClose = owner.closeForMaintenance.bind(owner);
      vi.spyOn(owner, 'closeForMaintenance').mockImplementation(async () => {
        closes++;
        return actualClose();
      });
      state.home = path.join(allocated.home, 'other-profile');
    };
    await expect(startup.openOwner()).rejects.toThrow('registry-root-mismatch');
    expect(closes).toBe(1);
    state.home = allocated.home;
    vi.restoreAllMocks();
    owners.delete(actualOwner!);
    const reopened = await openGlobalMaterialOwner(readGlobalMaterialOwnerBinding());
    owners.add(reopened);
    expect(reopened.binding).toEqual(actualOwner!.binding);
  },
);

it.each(['fresh', 'existing'] as const)(
  'CR184 %s opened owner closes on post-open marker drift and retains close failure details',
  async (mode) => {
    const allocated: ReturnType<typeof allocate> & { owner?: GlobalMaterialOwnerRuntime } =
      mode === 'existing' ? await enrolled() : allocate();
    if (allocated.owner) await close(allocated.owner);
    const startup = captureGlobalMaterialStartup(
      allocated.roots.registryStateRoot,
      allocated.userData,
    );
    let actualOwner: GlobalMaterialOwnerRuntime | undefined;
    let closes = 0;
    state.afterOpen = (owner) => {
      state.afterOpen = undefined;
      actualOwner = owner;
      owners.add(owner);
      const actualClose = owner.closeForMaintenance.bind(owner);
      vi.spyOn(owner, 'closeForMaintenance').mockImplementation(async () => {
        closes++;
        await actualClose();
        throw new Error('retained-close-failure');
      });
      renameSync(allocated.hint, `${allocated.hint}-retained`);
      writeFileSync(allocated.hint, 'post-open replacement');
    };
    let failure: unknown;
    try {
      await startup.openOwner();
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(AggregateError);
    expect((failure as AggregateError).errors.map((error) => error.message)).toEqual([
      'global-material-startup-physical-drift',
      'retained-close-failure',
    ]);
    expect(closes).toBe(1);
    vi.restoreAllMocks();
    expect(actualOwner).toBeDefined();
    owners.delete(actualOwner!);
    const reopened = await openGlobalMaterialOwner(readGlobalMaterialOwnerBinding());
    owners.add(reopened);
    expect(reopened.binding).toEqual(actualOwner!.binding);
  },
);

it.each([false, true])(
  'CR184 actual owner acquired before binding failure closes and preserves double failure %s',
  async (closeFails) => {
    const allocated = allocate(),
      startup = captureGlobalMaterialStartup(allocated.roots.registryStateRoot, allocated.userData);
    let actualOwner: GlobalMaterialOwnerRuntime | undefined;
    let closes = 0;
    state.afterOpen = (owner) => {
      state.afterOpen = undefined;
      actualOwner = owner;
      owners.add(owner);
      const actualClose = owner.closeForMaintenance.bind(owner);
      vi.spyOn(owner, 'closeForMaintenance').mockImplementation(async () => {
        closes++;
        const receipt = await actualClose();
        if (closeFails) throw new Error('binding-close-failure');
        return receipt;
      });
    };
    let failure: unknown;
    try {
      await openAndBindGlobalMaterialOwner(startup, () => {
        throw new Error('real-binding-failure');
      });
    } catch (error) {
      failure = error;
    }
    if (closeFails)
      expect((failure as AggregateError).errors.map((error) => error.message)).toEqual([
        'real-binding-failure',
        'binding-close-failure',
      ]);
    else expect((failure as Error).message).toBe('real-binding-failure');
    expect(closes).toBe(1);
    vi.restoreAllMocks();
    owners.delete(actualOwner!);
    const reopened = await openGlobalMaterialOwner(readGlobalMaterialOwnerBinding());
    owners.add(reopened);
    expect(reopened.binding).toEqual(actualOwner!.binding);
  },
);

it('CR182 actual structured logger preserves aggregate constituents and main passes the error object', () => {
  let output = '';
  const logger = pino(
    { timestamp: false },
    {
      write: (value) => {
        output += value;
      },
    },
  );
  const err = new AggregateError(
    [new Error('validation-detail'), new Error('close-detail')],
    'both failed',
  );
  logger.warn({ err }, 'global material native owner unavailable; qualified recovery required');
  const record = JSON.parse(output);
  expect(record.err.aggregateErrors.map((item: { message: string }) => item.message)).toEqual([
    'validation-detail',
    'close-detail',
  ]);
  const parsed = ts.createSourceFile(
    'main.ts',
    readFileSync(path.resolve('main/index.ts'), 'utf8'),
    ts.ScriptTarget.Latest,
    true,
  );
  const matches: ts.CallExpression[] = [];
  const visit = (node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      node.arguments.some(
        (arg) =>
          ts.isStringLiteral(arg) &&
          arg.text === 'global material native owner unavailable; qualified recovery required',
      )
    )
      matches.push(node);
    ts.forEachChild(node, visit);
  };
  visit(parsed);
  expect(matches).toHaveLength(1);
  const fields = matches[0].arguments[0];
  expect(
    ts.isObjectLiteralExpression(fields) &&
      fields.properties.some(
        (field) => ts.isShorthandPropertyAssignment(field) && field.name.text === 'err',
      ),
  ).toBe(true);
});

it('CR185 ordering parser handles side effects multiline imports and comments while rejecting earlier effects', () => {
  const good = `/* first */ import './bootstrap/privateProfile';\n// next\nimport {\n ordinaryGlobalMaterialStartup\n} from './bootstrap/ordinaryGlobalMaterialStartup';\nimport './business';\nvoid ordinaryGlobalMaterialStartup;`;
  expect(() => assertFirstReleaseImportOrder(good)).not.toThrow();
  for (const bad of [
    `import './preceding-effect';\n${good}`,
    `startWriter();\n${good}`,
    good.replace(
      "import './bootstrap/privateProfile';",
      "import type { Profile } from './bootstrap/privateProfile';",
    ),
    good
      .replace('import {\n ordinaryGlobalMaterialStartup\n}', 'import { x }')
      .replace("'./bootstrap/ordinaryGlobalMaterialStartup'", "'./business'"),
  ]) {
    expect(() => assertFirstReleaseImportOrder(bad)).toThrow('first-release-import-order');
  }
});

it('CR183 ordinary bootstrap acquires the App single-instance lock before any namespace capture', async () => {
  const { namespace, roots } = allocate();
  state.lock = false;
  const {
    ordinaryAppInstanceAcquired,
    ordinaryGlobalMaterialStartup,
    captureOrdinaryGlobalMaterialStartup,
  } = await import('../../main/bootstrap/ordinaryGlobalMaterialStartup');
  expect(ordinaryAppInstanceAcquired).toBe(false);
  expect(state.lockCalls).toBe(1);
  expect(existsSync(namespace)).toBe(false);
  expect(existsSync(roots.registryStateRoot)).toBe(false);
  await expect(ordinaryGlobalMaterialStartup.openOwner()).rejects.toThrow(
    'global-material-startup-not-admitted',
  );
  expect(() => captureOrdinaryGlobalMaterialStartup()).toThrow('secondary-instance');
  const entry = ts.createSourceFile(
    'bootstrapEntry.ts',
    readFileSync(path.resolve('main/bootstrapEntry.ts'), 'utf8'),
    ts.ScriptTarget.Latest,
    true,
  );
  expect(
    ts.isImportDeclaration(entry.statements[0]) &&
      (entry.statements[0].moduleSpecifier as ts.StringLiteral).text,
  ).toBe('./bootstrap/privateProfile');
  const branch = entry.statements.find(ts.isIfStatement);
  expect(branch?.expression.getText(entry)).toBe('ordinaryAppInstanceAcquired');
  expect(branch?.thenStatement.getText(entry)).toContain("import('./index')");
  expect(branch?.elseStatement?.getText(entry)).toBe('app.exit(0);');
});
