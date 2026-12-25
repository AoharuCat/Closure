import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { pathToFileURL } from 'node:url';
import { issueTransientFileGrant } from '../../main/core/pathGuard';
import Database from 'better-sqlite3';
import type { IpcMainInvokeEvent } from 'electron';
import { SqliteStorage } from '@earendil-works/pi-durable/storage/sqlite';
import ts from 'typescript';
import { afterEach, expect, it, vi } from 'vitest';
import { resolveClosureDataDir } from '../../main/bootstrap/closureUserDirs';

const state = vi.hoisted(() => ({
  home: process.env.HOME ?? '',
  failFlush: false,
  registrations: new Map<
    string,
    (event: import('electron').IpcMainInvokeEvent, input?: unknown) => unknown
  >(),
}));
vi.mock('node:os', async (original) => ({
  ...(await original<typeof import('node:os')>()),
  homedir: () => state.home,
}));
vi.mock('node:fs', async (original) => {
  const actual = await original<typeof import('node:fs')>();
  return {
    ...actual,
    fsyncSync: (fd: number) => {
      if (state.failFlush) throw new Error('legacy-reservation-flush-failed');
      return actual.fsyncSync(fd);
    },
  };
});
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
  openAndBindGlobalMaterialOwnerForAuthor,
  type GlobalMaterialStartup,
} from '../../main/bootstrap/globalMaterialFirstRelease';
import * as globalMaterialLegacyReaders from '../../main/bootstrap/globalMaterialLegacyState';
import * as native from '../../main/runtime/piDurable/globalMaterialOwner';
import * as factory from '../../main/runtime/piDurable/factory';
import { closeDb } from '../../main/db';
import {
  bindGlobalMaterialOwner,
  currentGlobalMaterialOwnerBinding,
} from '../../main/db/materialIndexer';
import {
  createMaterialIpcHandlers,
  registerMaterialIpc,
  type MaterialIpcDeps,
} from '../../main/ipc/materialIpc';
import { withDocumentParseNativeOwnerOpening } from '../../main/research/documentParseService';
import { allowPath, assertSafePath, revokePath } from '../../main/core/pathGuard';
import { prepareLegacyAuthorFixture, legacyAuthorPreimages } from './legacyAuthorFixture';
import { initializeSupportedPreBindingNativeJournal } from './supportedNativeExistingFixture';

const owners = new Set<native.GlobalMaterialOwnerRuntime>();
function frame() {
  let destroyed = false;
  const main = {},
    callbacks: (() => void)[] = [];
  const sender = {
    id: 71,
    mainFrame: main,
    isDestroyed: () => destroyed,
    once: (_: string, callback: () => void) => callbacks.push(callback),
  };
  const event = { sender, senderFrame: main } as unknown as IpcMainInvokeEvent;
  return {
    event,
    sender,
    destroy: () => {
      destroyed = true;
      for (const callback of callbacks) callback();
    },
  };
}
function inspect<T>(file: string, read: (db: Database.Database) => T): T {
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    return read(db);
  } finally {
    db.close();
  }
}
function alter(file: string, sql: string) {
  const db = new Database(file, { fileMustExist: true });
  try {
    db.exec(sql);
  } finally {
    db.close();
  }
}
function allocate() {
  const configured = process.env.NATIVE_OWNER_FOUNDATION_TEST_ROOT;
  const parent =
    configured && path.isAbsolute(configured)
      ? configured
      : process.getBuiltinModule('node:os').tmpdir();
  const root = mkdtempSync(path.join(parent, '旧资料库-'));
  const home = path.join(root, '作者主页'),
    userData = path.join(root, '应用资料');
  mkdirSync(home);
  state.home = home;
  allowPath(home);
  const namespace = resolveClosureDataDir({ homedir: home });
  const roots = {
    registryStateRoot: path.join(namespace, 'data'),
    materialsRoot: path.join(namespace, 'materials'),
  };
  return {
    root,
    home,
    namespace,
    userData,
    roots,
    file: native.globalMaterialOwnerDbPath(roots),
    hint: path.join(userData, 'global-material-native-journal.expected'),
  };
}
function legacy(olderColumns = false) {
  const f = allocate(),
    fixture = prepareLegacyAuthorFixture(f.roots, olderColumns);
  const startup = captureGlobalMaterialStartup(f.roots.registryStateRoot, f.userData);
  return { ...f, ...fixture, startup };
}
function mainDeps(
  startup: GlobalMaterialStartup,
  association: () => object | undefined = () => undefined,
  registration: () => object | undefined = () => undefined,
  bind = (owner: native.GlobalMaterialOwnerRuntime) => {
    owners.add(owner);
    bindGlobalMaterialOwner(owner);
  },
) {
  const source = readFileSync(
    path.join(
      process.env.ADOPTION_PROGRAM_ROOT || path.resolve('../../../..'),
      'apps/desktop/client/shell/main/index.ts',
    ),
    'utf8',
  );
  const ast = ts.createSourceFile('index.ts', source, ts.ScriptTarget.Latest, true),
    calls: ts.CallExpression[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && node.expression.getText(ast) === 'registerMaterialIpc')
      calls.push(node);
    ts.forEachChild(node, visit);
  };
  visit(ast);
  expect(calls).toHaveLength(1);
  expect(calls[0].arguments).toHaveLength(1);
  const body = ts.transpileModule(`(${calls[0].arguments[0].getText(ast)})`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  return vm.runInNewContext(body, {
    ordinaryGlobalMaterialStartup: startup,
    globalMaterialNative: native,
    globalMaterialLegacyReaders,
    openAndBindGlobalMaterialOwnerForAuthor,
    initializeAndBindGlobalMaterialLibrary,
    withDocumentParseNativeOwnerOpening,
    getSenderWatchedProjectAssociation: association,
    getSenderWatchedProjectRegistrationIdentity: registration,
    bindGlobalMaterialOwner: bind,
    bindMainGlobalMaterialOwner: bind,
  }) as MaterialIpcDeps;
}
function routes(
  startup: GlobalMaterialStartup,
  association?: () => object | undefined,
  registration?: () => object | undefined,
  bind?: (owner: native.GlobalMaterialOwnerRuntime) => void,
) {
  registerMaterialIpc(mainDeps(startup, association, registration, bind));
  const invoke = async (name: string, event: IpcMainInvokeEvent, input?: unknown) => {
    const handler = state.registrations.get(name);
    if (!handler) throw new Error(`missing actual registered IPC:${name}`);
    return handler(event, input);
  };
  return {
    status: (event = frame().event) =>
      invoke('materials:global-library-status', event) as ReturnType<
        ReturnType<typeof createMaterialIpcHandlers>['getGlobalMaterialLibraryStatus']
      >,
    initialize: (snapshotKey: unknown, event = frame().event) =>
      invoke('materials:initialize-global-library', event, { snapshotKey }) as ReturnType<
        ReturnType<typeof createMaterialIpcHandlers>['initializeGlobalMaterialLibrary']
      >,
    import: (file: string, event = frame().event) => {
      issueTransientFileGrant(file, {
        senderId: (event.sender as { id: number }).id,
        purpose: 'material-import',
      });
      return invoke('materials:import', event, {
        scope: 'global',
        absolutePaths: [file],
      }) as ReturnType<ReturnType<typeof createMaterialIpcHandlers>['importMaterials']>;
    },
  };
}
async function preview(r: ReturnType<typeof routes>) {
  const status = await r.status();
  expect(status.state).toBe('initializable');
  if (status.state !== 'initializable') throw new Error(JSON.stringify(status));
  expect(status.materialCount).toBe(3);
  return status.snapshotKey;
}
function gateNativeOpen(failBinding = false) {
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>((resolve) => {
      entered = resolve;
    }),
    gate = new Promise<void>((resolve) => {
      release = resolve;
    });
  const actual = factory.openClosurePiDurableRuntime;
  const spy = vi
    .spyOn(factory, 'openClosurePiDurableRuntime')
    .mockImplementationOnce(async (options) => {
      entered();
      await gate;
      return actual(
        failBinding
          ? {
              ...options,
              initializeOwnerBinding: (tx, now) => {
                options.initializeOwnerBinding?.(tx, now);
                throw new Error('legacy-binding-transaction-interrupted');
              },
            }
          : options,
      );
    });
  return { started, release, spy };
}
afterEach(async () => {
  state.failFlush = false;
  vi.restoreAllMocks();
  for (const owner of owners) await owner.closeForMaintenance();
  owners.clear();
  closeDb();
  revokePath(state.home);
  state.registrations.clear();
});

it('registered explicit initialization preserves all legacy preimages then separate ordinary intake and C4 reopen after native lease expiry retain the same identity', async () => {
  const f = legacy(),
    r = routes(f.startup),
    key = await preview(r),
    caller = frame();
  await expect(f.startup.openOwner()).rejects.toThrow('journal-missing');
  const before = legacyAuthorPreimages(f.roots);
  expect(await r.initialize(key, caller.event)).toEqual({ ok: true });
  expect(legacyAuthorPreimages(f.roots)).toEqual(before);
  expect(before).toEqual(f.before);
  const owner = await f.startup.openOwner(),
    binding = owner.binding;
  expect(binding).toEqual(currentGlobalMaterialOwnerBinding());
  expect(await r.status()).toEqual({ state: 'ready' });
  expect(inspect(f.file, (db) => db.prepare('SELECT * FROM entries').all())).toEqual([]);
  expect(inspect(f.file, (db) => db.prepare('SELECT * FROM closure_pi_authority').all())).toEqual(
    [],
  );
  caller.destroy();
  expect(await f.startup.openOwner()).toBe(owner);
  const input = path.join(f.home, 'new-current-author.txt');
  writeFileSync(input, '新的一次普通作者摄取。'.repeat(250));
  expect((await r.import(input)).ok).toBe(true);
  expect((await f.startup.openOwner()).binding).toEqual(binding);
  const after = legacyAuthorPreimages(f.roots);
  expect(after.files).toEqual(before.files);
  expect(after.rows).toHaveLength(4);
  for (const row of before.rows) expect(after.rows).toContainEqual(row);
  const entries = inspect(f.file, (db) =>
    db.prepare('SELECT record FROM entries ORDER BY rowid').all(),
  );
  expect(entries.length).toBeGreaterThan(0);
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
  // Unchanged close retains its owner lease. A distinct C4 module/process owner
  // acquires only at the real persisted expiry; do not bypass or rewrite it.
  const expiry = inspect(
    f.file,
    (db) =>
      (
        db
          .prepare('SELECT lease_expires_at_ms AS expiry FROM closure_pi_owner WHERE singleton=1')
          .get() as { expiry: number }
      ).expiry,
  );
  vi.spyOn(Date, 'now').mockReturnValue(expiry + 1);
  const reopened = await c4
    .captureGlobalMaterialStartup(f.roots.registryStateRoot, f.userData)
    .openOwner();
  owners.add(reopened);
  expect(reopened.binding).toEqual(binding);
  expect(
    inspect(f.file, (db) => db.prepare('SELECT record FROM entries ORDER BY rowid').all()),
  ).toEqual(entries);
  expect(legacyAuthorPreimages(f.roots).files).toEqual(before.files);
});

it('status startup reads and normal import never initialize the no-journal cohort', async () => {
  const f = legacy(),
    r = routes(f.startup),
    before = legacyAuthorPreimages(f.roots);
  await preview(r);
  await expect(f.startup.openOwner()).rejects.toThrow('journal-missing');
  const handlers = createMaterialIpcHandlers({ event: frame().event, ...mainDeps(f.startup) });
  expect(await handlers.listMaterials({ scope: 'global' })).toHaveLength(3);
  await expect(
    Promise.resolve().then(() => r.import(path.join(f.roots.materialsRoot, 'retained.txt'))),
  ).rejects.toThrow();
  expect(existsSync(f.file)).toBe(false);
  expect(existsSync(f.hint)).toBe(false);
  expect(legacyAuthorPreimages(f.roots)).toEqual(before);
});

it('supported older missing nullable columns and missing-source/delete-pending curation remain byte and row exact', async () => {
  const f = legacy(true),
    r = routes(f.startup),
    key = await preview(r);
  expect(await r.initialize(key)).toEqual({ ok: true });
  expect(legacyAuthorPreimages(f.roots)).toEqual(f.before);
});

it('qualified inert-native status is ready without hint or binding and later ordinary import alone adopts', async () => {
  const f = allocate();
  await initializeSupportedPreBindingNativeJournal(f.roots);
  const startup = captureGlobalMaterialStartup(f.roots.registryStateRoot, f.userData),
    r = routes(startup);
  const before = createHash('sha256').update(readFileSync(f.file)).digest('hex');
  expect(await r.status()).toEqual({ state: 'ready' });
  expect(existsSync(f.hint)).toBe(false);
  expect(
    inspect(f.file, (db) => db.prepare('SELECT * FROM closure_pi_native_owner_binding').all()),
  ).toEqual([]);
  expect(createHash('sha256').update(readFileSync(f.file)).digest('hex')).toBe(before);
  expect((await r.initialize('not-a-permission')).ok).toBe(false);
  expect(existsSync(f.hint)).toBe(false);
  const input = path.join(f.home, 'inert-current.txt');
  writeFileSync(input, '真正作者的后续普通导入。'.repeat(200));
  expect((await r.import(input)).ok).toBe(true);
  expect(await r.status()).toEqual({ state: 'ready' });
});

it.each([
  'hint',
  'journal',
  'directory',
  'sidecar',
  'publication-reference',
  'binding-reference',
  'malformed-row',
  'unreadable-registry',
] as const)('hard refusal preserves current %s state with no new identity', async (kind) => {
  const f = legacy(),
    r = routes(f.startup),
    key = await preview(r);
  if (kind === 'hint') writeFileSync(f.hint, 'native expected');
  else if (['journal', 'directory', 'sidecar'].includes(kind)) {
    mkdirSync(path.dirname(f.file), { recursive: true });
    if (kind === 'directory') mkdirSync(f.file);
    else
      writeFileSync(kind === 'sidecar' ? `${f.file}-wal` : f.file, 'corrupt/incomplete retained');
  } else if (kind === 'publication-reference')
    alter(
      f.registryFile,
      "UPDATE closure_material SET native_publication_request_id='retained-native-reference' WHERE scope='global'",
    );
  else if (kind === 'binding-reference')
    alter(
      f.registryFile,
      "CREATE TABLE closure_pi_native_owner_binding(retained TEXT); INSERT INTO closure_pi_native_owner_binding VALUES('known native reference')",
    );
  else if (kind === 'malformed-row')
    alter(
      f.registryFile,
      "UPDATE closure_material SET provenance_json='{malformed' WHERE scope='global'",
    );
  else {
    renameSync(f.registryFile, `${f.registryFile}-retained`);
    writeFileSync(f.registryFile, 'not SQLite');
  }
  const raw = readFileSync(f.registryFile);
  expect((await r.status()).state).toBe('recovery-required');
  expect((await r.initialize(key)).ok).toBe(false);
  expect(readFileSync(f.registryFile)).toEqual(raw);
  if (kind !== 'hint') expect(existsSync(f.hint)).toBe(false);
  if (!['journal', 'directory'].includes(kind)) expect(existsSync(f.file)).toBe(false);
});

it('a stale registry/curation preview is comparison only and cannot authorize initialization', async () => {
  const f = legacy(),
    r = routes(f.startup),
    key = await preview(r);
  alter(
    f.registryFile,
    "UPDATE closure_material SET name='后来策展' WHERE source_path='retained.txt'",
  );
  const before = legacyAuthorPreimages(f.roots);
  expect(await r.initialize(key)).toMatchObject({ ok: false, error: 'stale-preview' });
  expect(legacyAuthorPreimages(f.roots)).toEqual(before);
  expect(existsSync(f.hint)).toBe(false);
  expect(existsSync(f.file)).toBe(false);
});

it.each(['namespace', 'registry', 'materials', 'user-data'] as const)(
  'original %s physical replacement refuses before reservation',
  async (kind) => {
    const f = legacy(),
      r = routes(f.startup),
      key = await preview(r);
    const target =
      kind === 'namespace'
        ? f.namespace
        : kind === 'registry'
          ? f.roots.registryStateRoot
          : kind === 'materials'
            ? f.roots.materialsRoot
            : f.userData;
    renameSync(target, `${target}-retained`);
    mkdirSync(target);
    expect((await r.initialize(key)).ok).toBe(false);
    expect(existsSync(f.hint)).toBe(false);
    expect(existsSync(f.file)).toBe(false);
  },
);

it('invalid current main frame is refused before reservation even with the displayed fingerprint', async () => {
  const f = legacy(),
    r = routes(f.startup),
    key = await preview(r),
    invalid = frame();
  invalid.destroy();
  await expect(r.initialize(key, invalid.event)).rejects.toThrow('untrusted-frame');
  expect(existsSync(f.hint)).toBe(false);
  expect(existsSync(f.file)).toBe(false);
});

it('concurrent explicit callers share one native transition and later invalid caller gets no inherited authority', async () => {
  const f = legacy(),
    r = routes(f.startup),
    key = await preview(r),
    gate = gateNativeOpen();
  const first = r.initialize(key);
  await gate.started;
  const second = r.initialize(key),
    invalid = frame();
  invalid.destroy();
  await expect(r.initialize(key, invalid.event)).rejects.toThrow('untrusted-frame');
  gate.release();
  expect(await first).toEqual({ ok: true });
  expect(await second).toEqual({ ok: true });
  expect(gate.spy).toHaveBeenCalledTimes(1);
  expect(legacyAuthorPreimages(f.roots)).toEqual(f.before);
});

it.each([
  'sender',
  'registration',
  'registry-row',
  'user-data',
  'hint',
  'binding-transaction',
] as const)(
  'pending native creation %s veto preserves uncertainty without binding or retry',
  async (kind) => {
    const f = legacy(),
      caller = frame();
    let registration: object | undefined;
    const r = routes(
        f.startup,
        () => undefined,
        () => registration,
      ),
      key = await preview(r),
      gate = gateNativeOpen(kind === 'binding-transaction');
    const pending = r.initialize(key, caller.event);
    await gate.started;
    if (kind === 'sender') caller.destroy();
    if (kind === 'registration') registration = {};
    if (kind === 'registry-row')
      alter(
        f.registryFile,
        "UPDATE closure_material SET name='late author curation' WHERE source_path='retained.txt'",
      );
    if (kind === 'user-data') {
      renameSync(f.userData, `${f.userData}-retained`);
      mkdirSync(f.userData);
    }
    if (kind === 'hint') {
      renameSync(f.hint, `${f.hint}-retained`);
      writeFileSync(f.hint, 'replacement negative hint');
    }
    gate.release();
    expect((await pending).ok).toBe(false);
    expect(
      inspect(f.file, (db) => db.prepare('SELECT * FROM closure_pi_native_owner_binding').all()),
    ).toEqual([]);
    expect((await r.initialize(key)).ok).toBe(false);
    expect(gate.spy).toHaveBeenCalledTimes(1);
    expect(
      existsSync(
        kind === 'user-data' ? path.join(`${f.userData}-retained`, path.basename(f.hint)) : f.hint,
      ),
    ).toBe(true);
  },
);

it.each(['reservation', 'schema', 'binder'] as const)(
  'interrupted %s retains uncertainty and cannot silently reenroll',
  async (kind) => {
    const f = legacy();
    const binder =
      kind === 'binder'
        ? (owner: native.GlobalMaterialOwnerRuntime) => {
            owners.add(owner);
            throw new Error('legacy-memory-bind-interrupted');
          }
        : undefined;
    const r = routes(f.startup, undefined, undefined, binder),
      key = await preview(r);
    if (kind === 'reservation') state.failFlush = true;
    if (kind === 'schema')
      vi.spyOn(SqliteStorage, 'open').mockRejectedValueOnce(new Error('legacy-schema-interrupted'));
    expect((await r.initialize(key)).ok).toBe(false);
    state.failFlush = false;
    expect(existsSync(f.hint)).toBe(true);
    expect((await r.initialize(key)).ok).toBe(false);
    await expect(f.startup.openOwner()).rejects.toThrow();
    expect(legacyAuthorPreimages(f.roots)).toEqual(f.before);
  },
);

it.each(['missing', 'empty', 'wrong-type'] as const)(
  'invalid %s snapshot input never reaches author initialization',
  async (kind) => {
    const f = legacy(),
      r = routes(f.startup);
    await preview(r);
    expect(
      await r.initialize(kind === 'missing' ? undefined : kind === 'empty' ? '' : 1),
    ).toMatchObject({ ok: false, error: 'not-initializable' });
    expect(existsSync(f.hint)).toBe(false);
    expect(existsSync(f.file)).toBe(false);
  },
);

it('a fabricated native qualification cannot initialize even with genuine legacy files', async () => {
  const f = legacy();
  await expect(
    native.initializeGlobalMaterialOwnerForAuthor(
      { kind: 'explicit-global-material-identity-initialization', assertCurrent() {} },
      { roots: f.roots },
    ),
  ).rejects.toThrow('unqualified');
  expect(existsSync(f.file)).toBe(false);
  expect(existsSync(f.hint)).toBe(false);
});

/** Actual watch/unwatch callback bodies and the SAME source Map/getters. Only
 * unrelated watcher/index/backup I/O is stubbed; no hand-written generation. */
function projectRegistrations() {
  const source = readFileSync(
    path.join(
      process.env.ADOPTION_PROGRAM_ROOT || path.resolve('../../../..'),
      'apps/desktop/client/shell/main/ipc/projectIpc.ts',
    ),
    'utf8',
  );
  const ast = ts.createSourceFile('projectIpc.ts', source, ts.ScriptTarget.Latest, true);
  const declarations: string[] = [];
  for (const statement of ast.statements) {
    if (
      ts.isVariableStatement(statement) &&
      statement.declarationList.declarations.some((d) =>
        ['watchedProjectDirs', 'watchedProjectSenders'].includes(d.name.getText(ast)),
      )
    )
      declarations.push(statement.getText(ast));
    if (
      ts.isFunctionDeclaration(statement) &&
      statement.name &&
      [
        'getSenderWatchedProjectAssociation',
        'getSenderWatchedProjectRegistrationIdentity',
        'registerWatchedProjectSender',
      ].includes(statement.name.text)
    )
      declarations.push(statement.getText(ast).replace(/^export /, ''));
  }
  const handlers = new Map<string, string>();
  const visit = (node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      node.arguments[0] &&
      ts.isStringLiteral(node.arguments[0]) &&
      ['project:watch', 'project:unwatch'].includes(node.arguments[0].text)
    ) {
      const callee = node.expression.getText(ast);
      if (callee === 'ipcMain.handle' && node.arguments[1]) {
        handlers.set(node.arguments[0].text, node.arguments[1].getText(ast));
      } else if (
        callee === 'registerGuardedIpc' &&
        node.arguments[1] &&
        ts.isObjectLiteralExpression(node.arguments[1])
      ) {
        const prop = node.arguments[1].properties.find(
          (p): p is ts.PropertyAssignment =>
            ts.isPropertyAssignment(p) && p.name.getText(ast) === 'handler',
        );
        if (prop) handlers.set(node.arguments[0].text, prop.initializer.getText(ast));
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(ast);
  expect(handlers.size).toBe(2);
  const body =
    declarations.join('\n') +
    `\n({watch:${handlers.get('project:watch')},unwatch:${handlers.get('project:unwatch')},live:getSenderWatchedProjectAssociation,raw:typeof getSenderWatchedProjectRegistrationIdentity==='function'?getSenderWatchedProjectRegistrationIdentity:()=>undefined})`;
  const context: Record<string, unknown> = {
    path,
    logger: { info() {}, warn() {} },
    getLogger: () => ({ warn() {} }),
    requireCurrentMainFrame: () => {},
    assertSafePath,
    projectWriteKey: (dir: string) => path.resolve(dir),
    projectUnwatchEpoch: 0,
    projectWatchGenerations: new Map<string, number>(),
    deferredUnwatchHostCloses: new Set<string>(),
    pendingUnwatchHostCloses: new Map<string, Promise<void>>(),
    awaitBoundedNoThrow: async (promise: Promise<unknown>) => {
      try {
        await promise;
      } catch {
        /* ignore */
      }
    },
    admitRegisteredProjectIdentity: async () => {},
    observeOperation: () => {},
    SHOWCASE_SANDBOX_PROJECT_ID: '00000',
    isShowcaseSandboxTarget: () => false,
    ensureProjectWatchSession: () => {},
    cancelAllProjectOpenSessions: () => {},
    unwatchProjectRunChecker: undefined,
    waitForBgTasksSettled: async () => {},
    isProjectCurrentlyWatched: () => false,
    triggerUnwatchHostClose: () => {},
    clearSenderProjectBootstrapGrants: () => {},
    watchedSenderDestroyBound: new Map(),
    hasActiveDeepWork: () => false,
    reindexAssetCards: async () => ({ reindexed: 0 }),
    reindexAllSettingMd: async () => {},
    backfillProjectMaterials: async () => {},
    reconcileProjectSources: () => ({ failures: [] }),
    getProject: () => undefined,
    cancelBgTasksForProject: () => 0,
    closeDialogueHostsForProject: async () => {},
    flushAllPendingForClose: async () => {},
    setTimeout: () => 0,
    PROJECT_CLOSE_FLUSH_BUDGET_MS: 2000,
  };
  for (const name of [
    'watchProject',
    'unwatchProject',
    'noteProjectOpened',
    'startAssetCardsWatcher',
    'stopAssetCardsWatcher',
    'startSettingMdWatcher',
    'stopSettingMdWatcher',
    'startChapterChunkWatcher',
    'stopChapterChunkWatcher',
    'startProjectMaterialWatcher',
    'stopProjectMaterialWatcher',
    'notifyUI',
  ])
    context[name] = () => {};
  return vm.runInNewContext(
    ts.transpileModule(body, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText,
    context,
  ) as {
    watch(event: IpcMainInvokeEvent, directory: string): Promise<void>;
    unwatch(): Promise<void>;
    live(id: number): object | undefined;
    raw(id: number): object | undefined;
  };
}

it.each(['unassociated', 'inactive'] as const)(
  'explicit initialization rejects actual %s watch-unwatch ABA without binding',
  async (mode) => {
    const f = legacy(),
      caller = frame(),
      projects = projectRegistrations();
    if (mode === 'inactive') {
      await projects.watch(caller.event, f.home);
      await projects.unwatch();
    }
    const r = routes(
      f.startup,
      () => projects.live(caller.sender.id),
      () => projects.raw(caller.sender.id),
    );
    const key = await preview(r),
      gate = gateNativeOpen(),
      pending = r.initialize(key, caller.event);
    await gate.started;
    await projects.watch(caller.event, f.home);
    await projects.unwatch();
    expect(projects.live(caller.sender.id)).toBeUndefined();
    gate.release();
    expect(await pending).toMatchObject({
      ok: false,
      message: expect.stringContaining('project-association-changed'),
    });
    expect(
      inspect(f.file, (db) => db.prepare('SELECT * FROM closure_pi_native_owner_binding').all()),
    ).toEqual([]);
    expect(legacyAuthorPreimages(f.roots)).toEqual(f.before);
    expect(existsSync(f.hint)).toBe(true);
  },
);
