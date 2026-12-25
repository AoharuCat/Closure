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
import Database from 'better-sqlite3';
import type { IpcMainInvokeEvent } from 'electron';
import ts from 'typescript';
import {
  materialSchema,
  MATERIAL_DESCRIPTION_MAX_CHARS,
  MATERIAL_NAME_MAX_CHARS,
} from '@closure/shared-contracts';
import { afterEach, expect, it, vi } from 'vitest';
import { resolveClosureDataDir } from '../../main/bootstrap/closureUserDirs';

const state = vi.hoisted(() => ({
  home: process.env.HOME ?? '',
  failFlush: false,
  registrations: new Map<
    string,
    (event: import('electron').IpcMainInvokeEvent, input: unknown) => unknown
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
      if (state.failFlush) throw new Error('adoption-reservation-flush-failed');
      return actual.fsyncSync(fd);
    },
  };
});
vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => path.join(state.home, '.test-appdata') },
  ipcMain: {
    handle: (name: string, handler: (event: IpcMainInvokeEvent, input: unknown) => unknown) =>
      state.registrations.set(name, handler),
  },
  BrowserWindow: { getAllWindows: () => [] },
}));

import {
  captureGlobalMaterialStartup,
  initializeAndBindGlobalMaterialLibrary,
  openAndBindGlobalMaterialOwnerForAuthor,
} from '../../main/bootstrap/globalMaterialFirstRelease';
import * as globalMaterialLegacyReaders from '../../main/bootstrap/globalMaterialLegacyState';
import type { GlobalMaterialStartup } from '../../main/bootstrap/globalMaterialFirstRelease';
import * as native from '../../main/runtime/piDurable/globalMaterialOwner';
import * as factory from '../../main/runtime/piDurable/factory';
import { initializeSupportedPreBindingNativeJournal } from './supportedNativeExistingFixture';
import { closeDb, getDb } from '../../main/db';
import {
  backfillGlobalMaterials,
  bindGlobalMaterialOwner,
  currentGlobalMaterialOwnerBinding,
  registerMaterial,
} from '../../main/db/materialIndexer';
import {
  startGlobalMaterialWatcher,
  stopGlobalMaterialWatcher,
} from '../../main/db/materialWatcher';
import {
  createMaterialIpcHandlers,
  registerMaterialIpc,
  type MaterialIpcDeps,
} from '../../main/ipc/materialIpc';
import { allowPath, issueTransientFileGrant, revokePath } from '../../main/core/pathGuard';
import { withDocumentParseNativeOwnerOpening } from '../../main/research/documentParseService';

const owners = new Set<native.GlobalMaterialOwnerRuntime>();
const frame = () => {
  let destroyed = false;
  const main = {};
  const destroyedCallbacks: (() => void)[] = [];
  const sender = {
    id: 71,
    mainFrame: main,
    isDestroyed: () => destroyed,
    once: (_event: string, callback: () => void) => {
      destroyedCallbacks.push(callback);
    },
  };
  const event = { sender, senderFrame: main } as unknown as IpcMainInvokeEvent;
  return {
    event,
    sender,
    destroy: () => {
      destroyed = true;
      for (const callback of destroyedCallbacks) callback();
    },
  };
};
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
function rows(file: string) {
  return inspect(file, (db) => db.prepare('SELECT * FROM closure_pi_native_owner_binding').all());
}
function entries(file: string) {
  return inspect(file, (db) => db.prepare('SELECT record FROM entries ORDER BY rowid').all());
}
function hash(file: string) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}
function allocate() {
  const configured = process.env.NATIVE_OWNER_FOUNDATION_TEST_ROOT;
  const parent =
    configured && path.isAbsolute(configured)
      ? configured
      : process.getBuiltinModule('node:os').tmpdir();
  const root = mkdtempSync(path.join(parent, 'supported-adoption-'));
  const home = path.join(root, 'home'),
    userData = path.join(root, 'user-data');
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
async function existing(
  preexistingUserData = false,
  parentedUserData = false,
  skipOrdinaryRegistry = false,
) {
  const f = allocate();
  if (parentedUserData) {
    f.userData = path.join(f.root, 'profile-parent', 'user-data');
    f.hint = path.join(f.userData, 'global-material-native-journal.expected');
  }
  if (preexistingUserData) mkdirSync(f.userData, { recursive: true });
  // Genuine pre-binding native journal: actual host and upstream schema initializers,
  // with no owner bootstrap, binding deletion, invented authority or prior receipt.
  await initializeSupportedPreBindingNativeJournal(f.roots);
  expect(rows(f.file)).toEqual([]);
  expect(inspect(f.file, (db) => db.prepare('SELECT * FROM closure_pi_owner').all())).toEqual([]);
  expect(entries(f.file)).toEqual([]);
  writeFileSync(path.join(f.roots.materialsRoot, 'retained.txt'), '保留人工素材与策展来源');
  const input = path.join(f.home, 'author.txt');
  writeFileSync(input, '真正作者导入的本地材料。'.repeat(200));
  const startup = captureGlobalMaterialStartup(f.roots.registryStateRoot, f.userData);
  if (!skipOrdinaryRegistry) getDb();
  await expect(startup.openOwner()).rejects.toThrow('binding-missing');
  return { ...f, startup, input };
}
function initializer(startup: GlobalMaterialStartup, assertScope = () => {}) {
  return (event: IpcMainInvokeEvent) =>
    openAndBindGlobalMaterialOwnerForAuthor(
      startup,
      event,
      native,
      (owner) => {
        owners.add(owner);
        bindGlobalMaterialOwner(owner);
      },
      assertScope,
    );
}
function mainInitializer(
  startup: GlobalMaterialStartup,
  association: () => object | undefined = () => undefined,
  registration: () => object | undefined = () => undefined,
): NonNullable<MaterialIpcDeps['initializeGlobalOwner']> {
  const program = process.env.ADOPTION_PROGRAM_ROOT || path.resolve('../../../..');
  const source = readFileSync(
    path.join(program, 'apps/desktop/client/shell/main/index.ts'),
    'utf8',
  );
  const ast = ts.createSourceFile('index.ts', source, ts.ScriptTarget.Latest, true);
  const calls: ts.CallExpression[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && node.expression.getText(ast) === 'registerMaterialIpc')
      calls.push(node);
    ts.forEachChild(node, visit);
  };
  visit(ast);
  expect(calls).toHaveLength(1);
  expect(calls[0].arguments).toHaveLength(1);
  const text = `(${calls[0].arguments[0].getText(ast)})`;
  const compiled = ts.transpileModule(text, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText;
  const bindOwner = (owner: native.GlobalMaterialOwnerRuntime) => {
    owners.add(owner);
    bindGlobalMaterialOwner(owner);
  };
  const deps = vm.runInNewContext(compiled, {
    ordinaryGlobalMaterialStartup: startup,
    globalMaterialNative: native,
    globalMaterialLegacyReaders,
    openAndBindGlobalMaterialOwnerForAuthor,
    initializeAndBindGlobalMaterialLibrary,
    getSenderWatchedProjectAssociation: association,
    getSenderWatchedProjectRegistrationIdentity: registration,
    withDocumentParseNativeOwnerOpening,
    bindGlobalMaterialOwner: bindOwner,
    bindMainGlobalMaterialOwner: bindOwner,
  }) as Pick<MaterialIpcDeps, 'initializeGlobalOwner'>;
  expect(typeof deps.initializeGlobalOwner).toBe('function');
  return deps.initializeGlobalOwner!;
}
function register(
  startup: GlobalMaterialStartup,
  association?: () => object | undefined,
  registration?: () => object | undefined,
) {
  registerMaterialIpc({
    initializeGlobalOwner: mainInitializer(startup, association, registration),
  });
  return (event: IpcMainInvokeEvent, input: unknown) =>
    state.registrations.get('materials:import')!(event, input) as ReturnType<
      ReturnType<typeof createMaterialIpcHandlers>['importMaterials']
    >;
}
function gateNativeOpen() {
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const actual = factory.openClosurePiDurableRuntime;
  const spy = vi
    .spyOn(factory, 'openClosurePiDurableRuntime')
    .mockImplementationOnce(async (options) => {
      entered();
      await gate;
      return actual(options);
    });
  return { started, release, spy };
}
async function settleOwner(startup: GlobalMaterialStartup) {
  const owner = await startup.openOwnerForAuthor!(frame().event, native, () => {});
  owners.add(owner);
  return owner;
}
afterEach(async () => {
  state.failFlush = false;
  stopGlobalMaterialWatcher();
  vi.restoreAllMocks();
  for (const owner of owners) await owner.closeForMaintenance();
  owners.clear();
  closeDb();
  revokePath(state.home);
  state.registrations.clear();
});

it('genuine registered main-frame global import adopts a pre-binding journal and cold restart keeps identity and native data', async () => {
  const f = await existing(),
    invoke = register(f.startup),
    event = frame().event;
  expect(existsSync(f.hint)).toBe(false);
  issueTransientFileGrant(f.input, { senderId: event.sender.id, purpose: 'material-import' });
  const result = await invoke(event, { scope: 'global', absolutePaths: [f.input] });
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(result.message);
  expect(result.imported).toHaveLength(1);
  expect(result.failed).toEqual([]);
  const binding = currentGlobalMaterialOwnerBinding();
  expect(binding).toBeDefined();
  expect(
    inspect(f.file, (db) =>
      db.prepare('SELECT adoption_kind FROM closure_pi_native_owner_binding').get(),
    ),
  ).toEqual({ adoption_kind: 'qualified-legacy-adoption' });
  expect(readFileSync(path.join(f.roots.materialsRoot, 'retained.txt'), 'utf8')).toBe(
    '保留人工素材与策展来源',
  );
  const retained = entries(f.file);
  expect(retained.length).toBeGreaterThan(0);
  expect(
    inspect(f.file, (db) => db.prepare('SELECT count(*) AS n FROM closure_pi_attempts').get()),
  ).toEqual({ n: 0 });
  // Later valid author calls join the adopted owner, not the cached startup refusal.
  await initializer(f.startup)(frame().event);
  for (const owner of owners) await owner.closeForMaintenance();
  owners.clear();
  closeDb();
  // Reopen through the immutable C4 startup as well as its unchanged native owner.
  const c4 = (await import(
    /* @vite-ignore */ pathToFileURL(
      path.join(
        process.env.ADOPTION_C4_ROOT || path.resolve('../../../..'),
        'apps/desktop/client/shell/main/bootstrap/globalMaterialFirstRelease.ts',
      ),
    ).href
  )) as typeof import('../../main/bootstrap/globalMaterialFirstRelease');
  const restart = c4.captureGlobalMaterialStartup(f.roots.registryStateRoot, f.userData);
  const reopened = await restart.openOwner();
  owners.add(reopened);
  bindGlobalMaterialOwner(reopened);
  expect(reopened.binding).toEqual(binding);
  expect(entries(f.file)).toEqual(retained);
  expect(existsSync(f.hint)).toBe(true);
  expect(readFileSync(path.join(f.roots.materialsRoot, result.imported[0].relPath), 'utf8')).toBe(
    readFileSync(f.input, 'utf8'),
  );
});

it('main wiring retains privateProfile first, injects author-only initialization and leaves ordinary startup and drain intact', () => {
  const source = readFileSync(
    path.join(
      process.env.ADOPTION_PROGRAM_ROOT || path.resolve('../../../..'),
      'apps/desktop/client/shell/main/index.ts',
    ),
    'utf8',
  );
  const ast = ts.createSourceFile('index.ts', source, ts.ScriptTarget.Latest, true);
  const imports = ast.statements.filter(ts.isImportDeclaration);
  expect((imports[0].moduleSpecifier as ts.StringLiteral).text).toBe('./bootstrap/privateProfile');
  expect(source).toMatch(/registerMaterialIpc\(\s*\{\s*initializeGlobalOwner:/);
  expect(source).toContain(
    'openAndBindGlobalMaterialOwner(ordinaryGlobalMaterialStartup, bindMainGlobalMaterialOwner)',
  );
  expect(source).toContain('closeAllGlobalMaterialOwners');
  expect(source).toContain("import { fetchStudioResource } from './studioProtocol'");
  expect(source).toContain('registerImageStudioIpc');
});

it('read, startup, unbound backfill and watcher never adopt or write identity', async () => {
  const f = await existing(),
    before = hash(f.file);
  const handlers = createMaterialIpcHandlers({
    event: frame().event,
    initializeGlobalOwner: initializer(f.startup),
  });
  await handlers.listMaterials({ scope: 'global' }).catch(() => undefined);
  await handlers.getMaterial({ materialId: 'absent' });
  await backfillGlobalMaterials().catch(() => undefined);
  expect(currentGlobalMaterialOwnerBinding()).toBeUndefined();
  expect(() => startGlobalMaterialWatcher()).toThrow(
    /global-material-(owner-unavailable|maintenance-in-progress)/,
  );
  await expect(registerMaterial({ scope: 'global' }, 'retained.txt')).rejects.toThrow(
    'owner-unavailable',
  );
  expect(hash(f.file)).toBe(before);
  expect(rows(f.file)).toEqual([]);
  expect(existsSync(f.hint)).toBe(false);
});

it('project lane does not call the global initializer', async () => {
  const f = await existing(),
    init = vi.fn(initializer(f.startup));
  const handlers = createMaterialIpcHandlers({ event: frame().event, initializeGlobalOwner: init });
  expect(
    await handlers.importMaterials({
      scope: 'project',
      projectId: 'unregistered',
      absolutePaths: [f.input],
    }),
  ).toMatchObject({ ok: false, error: 'unregistered' });
  expect(init).not.toHaveBeenCalled();
  expect(rows(f.file)).toEqual([]);
});

it('all six existing global mutation routes enter the initializer before native authorization', async () => {
  const f = await existing(),
    event = frame().event;
  const handlers = createMaterialIpcHandlers({
    event,
    initializeGlobalOwner: initializer(f.startup),
  });
  issueTransientFileGrant(f.input, { senderId: event.sender.id, purpose: 'material-import' });
  const imported = await handlers.importMaterials({ scope: 'global', absolutePaths: [f.input] });
  if (!imported.ok) throw new Error(imported.message);
  const materialId = imported.imported[0].materialId;
  const stop = vi.fn(() => {
    throw new Error('author-initializer-stopped');
  });
  const routes = createMaterialIpcHandlers({ event, initializeGlobalOwner: stop });
  for (const run of [
    () => routes.importMaterials({ scope: 'global', absolutePaths: [f.input] }),
    () =>
      routes.importOnlineMaterial({
        scope: 'global',
        url: 'https://example.invalid/no-network',
        category: 'other',
      }),
    () => routes.reingestMaterial({ materialId }),
    () => routes.deleteMaterial({ materialId }),
    () => routes.updateName({ materialId, name: 'new' }),
    () => routes.updateProvenance({ materialId, patch: { author: 'new' } }),
  ])
    expect(run).toThrow('author-initializer-stopped');
  expect(stop).toHaveBeenCalledTimes(6);
});

it.each(['missing', 'corrupt', 'expected', 'noninert', 'newer'] as const)(
  'unsupported %s journal state is preserved without adoption',
  async (kind) => {
    const f = await existing();
    if (kind === 'missing') renameSync(f.file, `${f.file}-retained`);
    if (kind === 'corrupt') {
      renameSync(f.file, `${f.file}-retained`);
      writeFileSync(f.file, 'corrupt');
    }
    if (kind === 'expected') {
      mkdirSync(f.userData, { recursive: true });
      writeFileSync(f.hint, 'negative expected marker');
    }
    if (kind === 'noninert')
      alter(
        f.file,
        "INSERT INTO closure_pi_attempts(attempt_id,conversation_id,phase,model_provider,model_id,status,admitted_at_ms) VALUES('unknown','1','generation','fixture','fixture','unknown',1)",
      );
    if (kind === 'newer') alter(f.file, 'UPDATE closure_pi_host_schema SET version=999');
    const before = existsSync(f.file) ? hash(f.file) : undefined;
    const invoke = register(f.startup);
    await expect(
      Promise.resolve().then(() =>
        invoke(frame().event, { scope: 'global', absolutePaths: [f.input] }),
      ),
    ).rejects.toThrow();
    if (before) expect(hash(f.file)).toBe(before);
    else expect(existsSync(f.file)).toBe(false);
    if (kind !== 'expected') expect(existsSync(f.hint)).toBe(false);
  },
);

it('invalid main frame capture fails synchronously before the first await or hint write', async () => {
  const f = await existing(),
    before = hash(f.file),
    f1 = frame();
  f1.destroy();
  const invoke = register(f.startup);
  expect(() => invoke(f1.event, { scope: 'global', absolutePaths: [f.input] })).toThrow(
    'untrusted-frame',
  );
  expect(hash(f.file)).toBe(before);
  expect(existsSync(f.hint)).toBe(false);
});

it('concurrent authors share one native open and each late caller is still validated', async () => {
  const f = await existing(),
    invoke = register(f.startup),
    first = frame(),
    later = frame(),
    gate = gateNativeOpen();
  const one = invoke(first.event, { scope: 'global', absolutePaths: [f.input] });
  await gate.started;
  const laterInput = path.join(f.home, 'later.txt');
  writeFileSync(laterInput, 'late author');
  const two = invoke(later.event, { scope: 'global', absolutePaths: [laterInput] });
  const refused = expect(two).rejects.toThrow('untrusted-frame');
  later.destroy();
  const invalid = frame();
  invalid.destroy();
  expect(() => invoke(invalid.event, { scope: 'global', absolutePaths: [laterInput] })).toThrow(
    'untrusted-frame',
  );
  gate.release();
  expect((await one).ok).toBe(true);
  await refused;
  expect(gate.spy).toHaveBeenCalledTimes(1);
  expect(rows(f.file)).toHaveLength(1);
  expect(existsSync(path.join(f.roots.materialsRoot, 'later.txt'))).toBe(false);
});

it.each(['sender', 'project-ABA'] as const)(
  'late initiating %s veto rolls back initial binding and retains negative uncertainty',
  async (kind) => {
    const f = await existing(),
      first = frame(),
      gate = gateNativeOpen();
    const original = {};
    let association: object = original;
    const invoke = register(f.startup, () => association);
    const pending = invoke(first.event, { scope: 'global', absolutePaths: [f.input] });
    const refused = expect(pending).rejects.toThrow();
    await gate.started;
    if (kind === 'sender') first.destroy();
    else {
      association = {};
      association = { sameProjectAs: original };
    }
    gate.release();
    await refused;
    expect(rows(f.file)).toEqual([]);
    expect(entries(f.file)).toEqual([]);
    expect(existsSync(f.hint)).toBe(true);
    expect(existsSync(path.join(f.roots.materialsRoot, 'author.txt'))).toBe(false);
    await expect(
      Promise.resolve().then(() =>
        invoke(frame().event, { scope: 'global', absolutePaths: [f.input] }),
      ),
    ).rejects.toThrow();
    expect(gate.spy).toHaveBeenCalledTimes(1);
    expect(rows(f.file)).toEqual([]);
  },
);

it.each(['namespace', 'registry', 'materials', 'journal', 'hint', 'userData'] as const)(
  'pending native open refuses captured %s replacement before initial binding',
  async (kind) => {
    // Native opening is the boundary under test. Do not open an unrelated
    // ordinary registry connection in a directory this case physically moves.
    const f = await existing(false, false, true),
      invoke = register(f.startup),
      gate = gateNativeOpen();
    const pending = invoke(frame().event, { scope: 'global', absolutePaths: [f.input] });
    const refused = expect(pending).rejects.toThrow();
    await gate.started;
    // The ordinary registry is a real open SQLite database. Close that fixture
    // handle before physically replacing its parent on Windows.
    closeDb();
    const target =
      kind === 'namespace'
        ? f.namespace
        : kind === 'registry'
          ? f.roots.registryStateRoot
          : kind === 'materials'
            ? f.roots.materialsRoot
            : kind === 'journal'
              ? f.file
              : kind === 'hint'
                ? f.hint
                : f.userData;
    renameSync(target, `${target}-retained`);
    if (kind === 'journal' || kind === 'hint') writeFileSync(target, 'replacement');
    else mkdirSync(target);
    const retainedFile =
      kind === 'namespace'
        ? f.file.replace(f.namespace, `${target}-retained`)
        : kind === 'registry'
          ? f.file.replace(f.roots.registryStateRoot, `${target}-retained`)
          : kind === 'journal'
            ? `${target}-retained`
            : f.file;
    gate.release();
    await refused;
    expect(rows(retainedFile)).toEqual([]);
    expect(entries(retainedFile)).toEqual([]);
    expect(
      readFileSync(
        path.join(
          kind === 'materials'
            ? `${target}-retained`
            : kind === 'namespace'
              ? path.join(`${target}-retained`, 'materials')
              : f.roots.materialsRoot,
          'retained.txt',
        ),
        'utf8',
      ),
    ).toBe('保留人工素材与策展来源');
  },
);

it('reservation flush failure retains the hint and never reaches native adoption or retries it', async () => {
  const f = await existing(),
    invoke = register(f.startup),
    spy = vi.spyOn(factory, 'openClosurePiDurableRuntime');
  state.failFlush = true;
  await expect(
    invoke(frame().event, { scope: 'global', absolutePaths: [f.input] }),
  ).rejects.toThrow('reservation-flush-failed');
  state.failFlush = false;
  await expect(
    Promise.resolve().then(() =>
      invoke(frame().event, { scope: 'global', absolutePaths: [f.input] }),
    ),
  ).rejects.toThrow();
  expect(spy).not.toHaveBeenCalled();
  expect(rows(f.file)).toEqual([]);
  expect(existsSync(f.hint)).toBe(true);
});

it('an enrolled binding deleted later is recovery refusal and cannot reenroll', async () => {
  const f = await existing();
  await initializer(f.startup)(frame().event);
  const binding = currentGlobalMaterialOwnerBinding();
  expect(binding).toBeDefined();
  for (const owner of owners) await owner.closeForMaintenance();
  owners.clear();
  closeDb();
  alter(f.file, 'DELETE FROM closure_pi_native_owner_binding');
  const startup = captureGlobalMaterialStartup(f.roots.registryStateRoot, f.userData);
  const invoke = register(startup),
    before = hash(f.file);
  await expect(
    Promise.resolve().then(() =>
      invoke(frame().event, { scope: 'global', absolutePaths: [f.input] }),
    ),
  ).rejects.toThrow('adoption-unavailable');
  expect(hash(f.file)).toBe(before);
  expect(rows(f.file)).toEqual([]);
});

it('cached genuine fresh enrollment failure never enters existing adoption', async () => {
  const f = allocate(),
    startup = captureGlobalMaterialStartup(f.roots.registryStateRoot, f.userData);
  mkdirSync(path.dirname(f.file), { recursive: true });
  writeFileSync(f.file, 'interrupted first enrollment');
  await expect(startup.openOwner()).rejects.toThrow('owner-already-exists');
  const before = hash(f.file),
    invoke = register(startup);
  const input = path.join(f.home, 'fresh-author.txt');
  writeFileSync(input, 'valid current author input');
  await expect(
    Promise.resolve().then(() =>
      invoke(frame().event, { scope: 'global', absolutePaths: [input] }),
    ),
  ).rejects.toThrow();
  expect(hash(f.file)).toBe(before);
  expect(existsSync(f.hint)).toBe(true);
});

it('a valid adoption alone grants no background author intake and no replay', async () => {
  const f = await existing();
  await initializer(f.startup)(frame().event);
  const owner = await settleOwner(f.startup);
  bindGlobalMaterialOwner(owner);
  expect(await registerMaterial({ scope: 'global' }, 'retained.txt')).toMatchObject({
    outcome: 'rejected',
    reason: 'global-material-author-intake-required',
  });
  expect(entries(f.file)).toEqual([]);
  expect(owner.globalLLMSuffix(owner.captureAuthorizationForMainFrame(frame().event))).toEqual({
    status: 'refused',
    reason: 'global-llm-plan-unqualified',
  });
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
    reindexAssetCards: async () => ({ reindexed: 0 }),
    reindexAllSettingMd: async () => {},
    backfillProjectMaterials: async () => {},
    reconcileProjectSources: () => ({ failures: [] }),
    getProject: () => undefined,
    cancelBgTasksForProject: () => 0,
    closeDialogueHostsForProject: async () => {},
    clearSenderProjectBootstrapGrants: () => {},
    watchedSenderDestroyBound: new Map(),
    hasActiveDeepWork: () => false,
    flushAllPendingForClose: async () => {},
    setTimeout: () => 0,
    PROJECT_CLOSE_FLUSH_BUDGET_MS: 2000,
    projectUnwatchEpoch: 0,
    projectWatchGenerations: new Map(),
    deferredUnwatchHostCloses: new Set(),
    pendingUnwatchHostCloses: new Map(),
    projectWriteKey: (dir: string) => path.resolve(dir).toLowerCase(),
    awaitBoundedNoThrow: async (p: Promise<unknown>) => p,
    admitRegisteredProjectIdentity: async () => {},
    isProjectCurrentlyWatched: () => false,
    unwatchProjectRunChecker: undefined,
    waitForBgTasksSettled: async () => {},
    SHOWCASE_SANDBOX_PROJECT_ID: '00000',
    isShowcaseSandboxTarget: () => false,
  };
  for (const name of [
    'requireCurrentMainFrame',
    'assertSafePath',
    'observeOperation',
    'cancelAllProjectOpenSessions',
    'triggerUnwatchHostClose',
    'ensureProjectWatchSession',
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

function seedLegacyGlobalRow() {
  const materialId = `mat-${createHash('sha256').update('global\0retained.txt').digest('hex').slice(0, 12)}`;
  const material = materialSchema.parse({
    materialId,
    scope: 'global',
    projectId: null,
    kind: 'prose',
    name: '真实旧登记',
    format: 'txt',
    provenance: {
      medium: 'book',
      tier: 'original',
      sourcePath: 'retained.txt',
      via: 'text-direct',
      extractor: 'legacy-local',
      ingestedAt: '2026-01-01',
      author: '作者策展',
      lang: null,
      originDate: null,
    },
    quality: {
      ok: true,
      scanned: false,
      nonUtf8: false,
      parseNotes: [],
      charCount: 10,
      chapterDetection: { method: 'none', confidence: 'low', matchedFormats: [] },
    },
    chapters: [],
    chunkSpans: [],
    contentHash: `sha256:${'1'.repeat(64)}`,
    status: 'ready',
  });
  getDb()
    .prepare(`INSERT INTO closure_material(material_id,scope,project_id,kind,name,source_path,format,provenance_json,quality_json,chapters_json,chunk_spans_json,content_hash,char_count,status)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(
      materialId,
      'global',
      null,
      material.kind,
      material.name,
      'retained.txt',
      material.format,
      JSON.stringify(material.provenance),
      JSON.stringify(material.quality),
      '[]',
      '[]',
      material.contentHash,
      10,
      'ready',
    );
  return materialId;
}

it.each(['unassociated', 'inactive', 'bound'] as const)(
  'CR230 real registration rejects %s watch-unwatch ABA during author admission',
  async (mode) => {
    const f = await existing(),
      caller = frame(),
      projects = projectRegistrations();
    if (mode === 'inactive') {
      await projects.watch(caller.event, f.home);
      await projects.unwatch();
    }
    let startup = f.startup;
    let started: Promise<void>, release: () => void;
    if (mode === 'bound') {
      await initializer(startup)(caller.event);
      let entered!: () => void, resume!: () => void;
      started = new Promise((resolve) => {
        entered = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        resume = resolve;
      });
      release = resume;
      const original = startup;
      startup = {
        ...original,
        openOwnerForAuthor: (...args) =>
          original.openOwnerForAuthor!(...args).then(async (owner) => {
            entered();
            await gate;
            return owner;
          }),
      };
    } else {
      const gate = gateNativeOpen();
      started = gate.started;
      release = gate.release;
    }
    const prior = rows(f.file),
      before = entries(f.file);
    const invoke = register(
      startup,
      () => projects.live(caller.sender.id),
      () => projects.raw(caller.sender.id),
    );
    const pending = invoke(caller.event, { scope: 'global', absolutePaths: [f.input] });
    const refused = expect(pending).rejects.toThrow('project-association-changed');
    await started;
    await projects.watch(caller.event, f.home);
    await projects.unwatch();
    expect(projects.live(caller.sender.id)).toBeUndefined();
    release();
    await refused;
    expect(rows(f.file)).toEqual(prior);
    expect(entries(f.file)).toEqual(before);
    expect(existsSync(path.join(f.roots.materialsRoot, 'author.txt'))).toBe(false);
  },
);

it.each([
  'empty-import',
  'nonstring-import',
  'missing-url',
  'bad-category',
  'empty-name',
  'nonstring-name',
  'long-name',
  'null-patch',
  'bad-medium',
  'bad-tier',
  'bad-author',
  'long-description',
] as const)('CR231 invalid %s keeps typed refusal before initialization', async (kind) => {
  const f = await existing(),
    materialId = seedLegacyGlobalRow();
  const init = vi.fn(initializer(f.startup));
  const handlers = createMaterialIpcHandlers({ event: frame().event, initializeGlobalOwner: init });
  const before = hash(f.file),
    registry = getDb().prepare('SELECT * FROM closure_material').all();
  let result: { ok: boolean; error?: string };
  if (kind === 'empty-import' || kind === 'nonstring-import')
    result = await handlers.importMaterials({
      scope: 'global',
      absolutePaths: kind === 'empty-import' ? [] : [null, 1, {}],
    });
  else if (kind === 'missing-url' || kind === 'bad-category')
    result = await handlers.importOnlineMaterial({
      scope: 'global',
      url: kind === 'missing-url' ? '' : 'https://example.invalid/',
      category: kind === 'bad-category' ? 'unknown-category' : 'article',
    });
  else if (kind.endsWith('name'))
    result = await handlers.updateName({
      materialId,
      name:
        kind === 'empty-name'
          ? '  '
          : kind === 'nonstring-name'
            ? 1
            : 'n'.repeat(MATERIAL_NAME_MAX_CHARS + 1),
    });
  else
    result = await handlers.updateProvenance({
      materialId,
      patch:
        kind === 'null-patch'
          ? null
          : kind === 'bad-medium'
            ? { medium: ' ' }
            : kind === 'bad-tier'
              ? { tier: 'bad' }
              : kind === 'bad-author'
                ? { author: 1 }
                : { description: 'd'.repeat(MATERIAL_DESCRIPTION_MAX_CHARS + 1) },
    });
  expect(result).toMatchObject({
    ok: false,
    error: ['bad-medium', 'bad-tier', 'bad-author'].includes(kind)
      ? 'invalid-patch'
      : 'invalid-input',
  });
  expect(init).not.toHaveBeenCalled();
  expect(existsSync(f.hint)).toBe(false);
  expect(rows(f.file)).toEqual([]);
  expect(hash(f.file)).toBe(before);
  expect(getDb().prepare('SELECT * FROM closure_material').all()).toEqual(registry);
});

it.each(['directory', 'ancestor'] as const)(
  'CR232 original user-data %s swap before reservation refuses',
  async (kind) => {
    const f = await existing(true, kind === 'ancestor'),
      invoke = register(f.startup);
    const before = hash(f.file),
      pending = invoke(frame().event, { scope: 'global', absolutePaths: [f.input] });
    const refused = expect(pending).rejects.toThrow('physical-drift');
    if (kind === 'directory') {
      renameSync(f.userData, `${f.userData}-retained`);
      mkdirSync(f.userData);
    } else {
      const parent = path.dirname(f.userData);
      renameSync(parent, `${parent}-retained`);
      mkdirSync(parent);
      renameSync(path.join(`${parent}-retained`, 'user-data'), f.userData);
    }
    await refused;
    expect(existsSync(f.hint)).toBe(false);
    expect(rows(f.file)).toEqual([]);
    expect(hash(f.file)).toBe(before);
  },
);

it('CR233 successful adoption publishes the same validated owner to ordinary open', async () => {
  const f = await existing();
  await initializer(f.startup)(frame().event);
  const authorOwner = await settleOwner(f.startup);
  expect(await f.startup.openOwner()).toBe(authorOwner);
  expect(await f.startup.openOwner()).toBe(authorOwner);
  const binding = authorOwner.binding;
  await authorOwner.closeForMaintenance();
  owners.delete(authorOwner);
  await expect(f.startup.openOwner()).rejects.toThrow();
  expect(rows(f.file)).toHaveLength(1);
  expect(binding.scope.libraryGeneration).toBe(1);
});

it('ordinary creation of initially missing user data preserves valid adoption', async () => {
  const f = await existing();
  expect(existsSync(f.userData)).toBe(true);
  expect(existsSync(f.hint)).toBe(false);
  const invoke = register(f.startup);
  expect((await invoke(frame().event, { scope: 'global', absolutePaths: [f.input] })).ok).toBe(
    true,
  );
  expect((await f.startup.openOwner()).binding).toEqual(currentGlobalMaterialOwnerBinding());
});

it('shared syntax parsers retain valid partial batches and later business rejection boundaries', async () => {
  const f = await existing(),
    materialId = seedLegacyGlobalRow();
  const init = vi.fn(() => {
    throw new Error('valid-author-intake');
  });
  const handlers = createMaterialIpcHandlers({ event: frame().event, initializeGlobalOwner: init });
  for (const run of [
    () => handlers.importMaterials({ scope: 'global', absolutePaths: [f.input, 1, null] }),
    () => handlers.importOnlineMaterial({ scope: 'global', url: 'not a URL', category: 'other' }),
    () => handlers.updateProvenance({ materialId, patch: { ignoredUnknownField: 1 } }),
    () => handlers.updateProvenance({ materialId, patch: [] }),
    () => handlers.updateName({ materialId, name: '  kept valid name  ' }),
  ])
    expect(run).toThrow('valid-author-intake');
  expect(init).toHaveBeenCalledTimes(5);
  expect(existsSync(f.hint)).toBe(false);
  expect(rows(f.file)).toEqual([]);
});

it.each(['delete', 'reingest'] as const)(
  'shared material ID parser preserves invalid %s response without initialization',
  async (operation) => {
    const f = await existing(),
      init = vi.fn(initializer(f.startup));
    const handlers = createMaterialIpcHandlers({
      event: frame().event,
      initializeGlobalOwner: init,
    });
    const result = await (operation === 'delete'
      ? handlers.deleteMaterial({ materialId: ' ' })
      : handlers.reingestMaterial({ materialId: ' ' }));
    expect(result).toEqual({ ok: false, error: 'invalid-input', message: '需要 materialId' });
    expect(init).not.toHaveBeenCalled();
    expect(existsSync(f.hint)).toBe(false);
    expect(rows(f.file)).toEqual([]);
  },
);

it('retained registration identity is inactive after unwatch and removed by actual sender cleanup', async () => {
  const f = await existing(),
    caller = frame(),
    projects = projectRegistrations();
  await projects.watch(caller.event, f.home);
  const identity = projects.raw(caller.sender.id);
  expect(identity).toBeDefined();
  expect(projects.live(caller.sender.id)).toBe(identity);
  await projects.unwatch();
  expect(projects.live(caller.sender.id)).toBeUndefined();
  expect(projects.raw(caller.sender.id)).toBe(identity);
  caller.destroy();
  expect(projects.raw(caller.sender.id)).toBeUndefined();
});

it('CR230 inactive registration cannot regain live association when another sender watches the same path', async () => {
  const f = allocate(),
    caller = frame(),
    other = frame(),
    projects = projectRegistrations();
  other.sender.id = caller.sender.id + 1;
  await projects.watch(caller.event, f.home);
  const retained = projects.raw(caller.sender.id);
  expect(retained).toBeDefined();
  await projects.unwatch();
  await projects.watch(other.event, f.home);
  expect(projects.raw(caller.sender.id)).toBe(retained);
  expect(projects.live(caller.sender.id)).toBeUndefined();
  expect(projects.live(other.sender.id)).toBe(projects.raw(other.sender.id));
});
