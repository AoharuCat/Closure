import { mkdirSync, renameSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, expect, it, vi } from 'vitest';
import { createModels } from '@earendil-works/pi-ai';
import type { PiNativeGlobalMaterialScope } from '@closure/shared-contracts';
const state = vi.hoisted(() => ({ home: process.env.HOME! }));
vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  const homedir = () => state.home;
  return { ...actual, homedir, default: { ...actual, homedir } };
});
vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] },
  app: { isPackaged: false },
}));
import * as factory from '@closure/pi-runtime-host/runtime/piDurable/factory';
import * as service from '../../main/research/documentParseService';
import { createDocumentParseNativeStore } from '@closure/media-research/research/documentParseNativeStore';
import {
  newDocumentParseJob,
  type DocumentParseOriginal,
} from '@closure/media-research/research/documentParseJob';
import { captureDocumentParserConfig } from '@closure/media-research/research/docParserConfigV2';
import {
  openGlobalMaterialOwner,
  type GlobalMaterialOwnerRuntime,
} from '../../main/runtime/piDurable/globalMaterialOwner';
import { readNativeConsumedFile } from '@closure/storage-engine/fs/nativeConsumedFiles';
import {
  assertGlobalMaterialColdCancellation,
  bindGlobalMaterialOwner,
  registerMaterial,
  getMaterialRow,
} from '../../main/db/materialIndexer';
import { closeDb } from '@closure/storage-engine/db';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { materialIdFor } from '../../main/ipc/toolHandlers/materialIngest';
import { boot, fixture, mainFrame, mutateDb, readDb } from './globalMaterialOwnerFixture';

const opened: {
  owner: GlobalMaterialOwnerRuntime;
  runtime: factory.ClosurePiDurableRuntime;
  registration?: service.DocumentParseNativeOwnerRegistration;
  failed?: boolean;
}[] = [];
const actualOpen = factory.openClosurePiDurableRuntime;
const actualRegister = service.registerDocumentParseNativeOwner;
async function library(register = true) {
  const allocated = fixture();
  state.home = allocated.home;
  allowPath(state.home);
  let runtime!: factory.ClosurePiDurableRuntime;
  const opening = vi
    .spyOn(factory, 'openClosurePiDurableRuntime')
    .mockImplementation(async (options) => {
      runtime = await actualOpen(options);
      return runtime;
    });
  const owner = await boot(allocated.roots);
  opening.mockRestore();
  const item = {
    owner,
    runtime,
    registration: undefined as service.DocumentParseNativeOwnerRegistration | undefined,
    parserInput: undefined as Parameters<typeof actualRegister>[0] | undefined,
    failed: false,
  };
  opened.push(item);
  if (register) {
    const registration = vi
      .spyOn(service, 'registerDocumentParseNativeOwner')
      .mockImplementation((input) => {
        item.parserInput = input;
        item.registration = actualRegister(input);
        return item.registration;
      });
    await owner.registerDocumentParser();
    registration.mockRestore();
  }
  return { ...allocated, ...item, item };
}
afterEach(async () => {
  vi.restoreAllMocks();
  for (const item of opened.splice(0).reverse()) {
    if (!item.failed) await item.owner.closeForMaintenance();
    else {
      await item.runtime.close();
      item.registration?.();
    }
  }
  closeDb();
  revokePath(state.home);
});
function job(scope: DocumentParseOriginal['namespace'], sourceId = 'material-a') {
  // A controlled existing native job; no network, parser, model or credential is invoked.
  const root =
    process.env.NATIVE_OWNER_FOUNDATION_TEST_ROOT || process.getBuiltinModule('node:os').tmpdir();
  const file = path.join(root, 'controlled-source.pdf');
  writeFileSync(file, '%PDF controlled native job source');
  const source = readNativeConsumedFile(file, root);
  const original: DocumentParseOriginal = {
    namespace: scope,
    sourcePath: 'a.pdf',
    sourceByteHash: `sha256:${source.source.sha256}`,
    sourceInput: source.source,
    sourceRef: {
      work:
        scope.kind === 'project'
          ? { namespace: 'project', workId: scope.workId, registryId: scope.registryId }
          : { namespace: 'global' },
      domain: 'material',
      sourceId,
      clock: 'material-content-hash',
      revision: `sha256:${'a'.repeat(64)}`,
    },
    config: captureDocumentParserConfig(),
    recipe: {
      mode: 'online',
      parser: 'mineru',
      parserVersion: null,
      modelRevision: 'fixture-only',
      options: {},
      schema: 'fixture',
      pageScope: 'all',
    },
    registeredMaterialHash: 'a'.repeat(64),
    derivedBeforeHash: null,
    capturedAt: 1,
  };
  return newDocumentParseJob(sourceId, original);
}
function store(
  runtime: factory.ClosurePiDurableRuntime,
  scope: DocumentParseOriginal['namespace'],
  assertCurrent = () => {},
) {
  return createDocumentParseNativeStore(runtime, JSON.stringify(scope), assertCurrent);
}

it('DP01 lazy concurrent registration uses the exact existing runtime scope owner and journal sibling', async () => {
  const { owner, runtime, roots, item } = await library(false);
  expect(item.registration).toBeUndefined();
  const register = vi
    .spyOn(service, 'registerDocumentParseNativeOwner')
    .mockImplementation((input) => {
      item.registration = actualRegister(input);
      return item.registration;
    });
  const first = owner.registerDocumentParser(),
    second = owner.registerDocumentParser();
  expect(second).toBe(first);
  await first;
  await owner.registerDocumentParser();
  expect(register).toHaveBeenCalledTimes(1);
  expect(register.mock.calls[0][0]).toMatchObject({
    runtime,
    namespace: owner.binding.scope,
    global: owner,
    artifactRoot: path.join(path.dirname(owner.dbPath), 'parser-artifacts'),
  });
  expect(register.mock.calls[0][0].artifactRoot.startsWith(roots.registryStateRoot)).toBe(true);
  register.mockRestore();
});

it.each(['create-dispatching', 'create-unknown', 'upload-dispatching', 'upload-unknown'] as const)(
  'DP02 %s native document refuses maintenance with zero model attempts and occurrences',
  async (effect) => {
    const { owner, runtime, roots, home } = await library();
    const saved = job(owner.binding.scope);
    saved.effect = effect;
    saved.status = 'unknown';
    saved.stages.execution = 'unknown';
    await store(runtime, owner.binding.scope).write(saved, undefined, () => {});
    expect(owner.durableUnknownReceipts()).toEqual({
      attempts: 0,
      occurrences: 0,
      unfinishedTasks: 0,
      parserJobs: 1,
      parserUpstreamJobs: 1,
    });
    bindGlobalMaterialOwner(owner);
    await expect(
      assertGlobalMaterialColdCancellation(
        owner.captureAuthorizationForMainFrame(mainFrame().event),
      ),
    ).rejects.toThrow('reconciliation-required');
    const moved = path.join(home, 'moved');
    renameSync(roots.materialsRoot, moved);
    await expect(owner.rebindSameLibraryForMaintenance(mainFrame().event, moved)).rejects.toThrow(
      'reconciliation-required',
    );
    expect(
      readDb(owner.dbPath, (db) =>
        db.prepare('SELECT root_binding_revision FROM closure_pi_native_owner_binding').get(),
      ),
    ).toEqual({ root_binding_revision: 1 });
    expect((await owner.closeForMaintenance()).durableUnknownReceipts.parserJobs).toBe(1);
  },
);

it('DP03 stopped execution remains pending while actual upstream terminal and completed suffix are nonblocking', async () => {
  const { owner, runtime } = await library(),
    scope = owner.binding.scope,
    writer = store(runtime, scope);
  const stopped = job(scope);
  stopped.status = 'stopped';
  stopped.remote = {
    mode: 'online',
    batchId: 'retained-batch',
    dataId: stopped.jobId,
    fileName: 'a.pdf',
  };
  await writer.write(stopped, undefined, () => {});
  bindGlobalMaterialOwner(owner);
  const capture = owner.captureAuthorizationForMainFrame(mainFrame().event);
  await expect(assertGlobalMaterialColdCancellation(capture)).rejects.toThrow(
    'reconciliation-required',
  );
  stopped.version++;
  stopped.status = 'failed';
  stopped.upstreamTerminal = 'failed';
  stopped.stages.execution = 'failed';
  await writer.write(stopped, stopped.version - 1, () => {});
  await expect(assertGlobalMaterialColdCancellation(capture)).resolves.toBeUndefined();
  const completed = job(scope, 'material-b');
  completed.status = 'completed';
  completed.coverage = 'complete';
  for (const stage of Object.keys(completed.stages) as (keyof typeof completed.stages)[])
    completed.stages[stage] = 'done';
  await writer.write(completed, undefined, () => {});
  const noEffect = job(scope, 'material-c');
  noEffect.status = 'failed';
  noEffect.stages.execution = 'failed';
  await writer.write(noEffect, undefined, () => {});
  expect(owner.durableUnknownReceipts().parserJobs).toBe(0);
});

it('DP04 cold reopen preserves the exact unknown native documents and revisions without replay', async () => {
  const { owner, runtime, roots } = await library(),
    scope = owner.binding.scope;
  const saved = job(scope);
  saved.status = 'unknown';
  saved.effect = 'upload-unknown';
  await store(runtime, scope).write(saved, undefined, () => {});
  const snapshot = () =>
    readDb(owner.dbPath, (db) => ({
      docs: db.prepare('SELECT * FROM documents').all(),
      revisions: db.prepare('SELECT * FROM document_revisions').all(),
      attempts: db.prepare('SELECT * FROM closure_pi_attempts').all(),
    }));
  const before = snapshot();
  await owner.closeForMaintenance();
  const reopened = await openGlobalMaterialOwner(owner.binding, { roots });
  try {
    expect(reopened.durableUnknownReceipts()).toEqual({
      attempts: 0,
      occurrences: 0,
      unfinishedTasks: 0,
      parserJobs: 1,
      parserUpstreamJobs: 1,
    });
    bindGlobalMaterialOwner(reopened);
    await expect(
      assertGlobalMaterialColdCancellation(
        reopened.captureAuthorizationForMainFrame(mainFrame().event),
      ),
    ).rejects.toThrow('reconciliation-required');
    expect(snapshot()).toEqual(before);
  } finally {
    await reopened.closeForMaintenance();
  }
});

it('DP05 native project and foreign global namespaces do not contaminate this owner qualification', async () => {
  const { owner, runtime, home } = await library();
  const project = {
    kind: 'project' as const,
    projectPath: path.join(home, 'project'),
    workId: 'fixture-project',
    registryId: '10001',
  };
  mkdirSync(project.projectPath);
  const foreign: PiNativeGlobalMaterialScope = {
    ...owner.binding.scope,
    libraryId: 'foreign-library',
  };
  await store(runtime, project).write(job(project), undefined, () => {});
  await store(runtime, foreign).write(job(foreign), undefined, () => {});
  expect(owner.durableUnknownReceipts().parserJobs).toBe(0);
  bindGlobalMaterialOwner(owner);
  await expect(
    assertGlobalMaterialColdCancellation(owner.captureAuthorizationForMainFrame(mainFrame().event)),
  ).resolves.toBeUndefined();
});

it('DP06 malformed committed native parser revision refuses qualification rather than reporting zero', async () => {
  const { owner, runtime } = await library();
  const saved = job(owner.binding.scope);
  await store(runtime, owner.binding.scope).write(saved, undefined, () => {});
  const before = readDb(owner.dbPath, (db) =>
    db
      .prepare('SELECT content FROM document_revisions WHERE content LIKE ?')
      .get('%' + saved.jobId + '%'),
  ) as { content: string };
  mutateDb(owner.dbPath, (db) =>
    db.prepare('UPDATE document_revisions SET content=? WHERE content=?').run('{}', before.content),
  );
  try {
    expect(() => owner.durableUnknownReceipts()).toThrow('parser-document-invalid');
  } finally {
    mutateDb(owner.dbPath, (db) =>
      db
        .prepare('UPDATE document_revisions SET content=? WHERE content=?')
        .run(before.content, '{}'),
    );
  }
});

it('DP07 seal joins accepted native final saves before physical resource and runtime closure', async () => {
  const { owner, runtime, item } = await library();
  const input = vi.spyOn(runtime, 'close');
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>((resolve) => {
      entered = resolve;
    }),
    physical = new Promise<void>((resolve) => {
      release = resolve;
    });
  const saved = job(owner.binding.scope),
    order: string[] = [];
  const registration = item.registration!;
  const seal = vi.spyOn(registration, 'sealIntake'),
    stop = vi.spyOn(registration, 'stopWaiting'),
    drain = vi.spyOn(registration, 'drain');
  const writer = store(runtime, owner.binding.scope, item.parserInput!.assertCurrent);
  const capture = owner.captureAuthorizationForMainFrame(mainFrame().event);
  owner.attachResource({
    seal: () => ({
      assertSealed() {},
      async drain() {
        order.push('resource');
      },
      release() {},
    }),
  });
  const accepted = owner.runParserIntake(capture, async () => {
    entered();
    await physical;
    saved.effect = 'create-unknown';
    saved.status = 'unknown';
    await writer.write(saved, undefined, () => capture.assertCurrent());
    order.push('saved');
  });
  await started;
  const closing = owner.closeForMaintenance();
  expect(seal).toHaveBeenCalledTimes(1);
  expect(stop).toHaveBeenCalledTimes(1);
  expect(() => capture.assertCurrent()).toThrow('owner-sealed');
  expect(input).not.toHaveBeenCalled();
  release();
  await accepted;
  const receipt = await closing;
  expect(drain).toHaveBeenCalledTimes(1);
  expect(order).toEqual(['saved', 'resource']);
  expect(input).toHaveBeenCalledTimes(1);
  expect(receipt.durableUnknownReceipts.parserJobs).toBe(1);
});

it.each(['resource', 'runtime', 'observer', 'resource-finalizer'] as const)(
  'DP08 failed %s close retains the real parser registration',
  async (failure) => {
    const { owner, runtime, item } = await library();
    item.failed = true;
    if (failure === 'resource')
      owner.attachResource({
        seal: () => ({
          assertSealed() {},
          async drain() {
            throw new Error('owned-resource-failure');
          },
          release() {},
        }),
      });
    if (failure === 'resource-finalizer')
      owner.attachResource({
        seal: () => ({ assertSealed() {}, async drain() {}, release() {} }),
        closed() {
          throw new Error('owned-resource-finalizer-failure');
        },
      });
    let observer: Database.Database | undefined;
    let observerCloseSpy: ReturnType<typeof vi.spyOn> | undefined;
    const actualDbClose = Database.prototype.close;
    if (failure === 'observer') {
      owner.captureReadWitness().assertCurrent();
      const closeSpy = vi.spyOn(Database.prototype, 'close');
      observerCloseSpy = closeSpy;
      closeSpy.mockImplementation(function (this: Database.Database) {
        const receiver = closeSpy.mock.contexts.at(-1);
        if (
          !observer &&
          receiver instanceof Database &&
          receiver.readonly &&
          path.resolve(receiver.name) === path.resolve(owner.dbPath)
        ) {
          observer = receiver;
        }
        if (this === observer) {
          throw new Error('owned-observer-failure');
        }
        return actualDbClose.call(this);
      });
    }
    const close = vi.spyOn(runtime, 'close');
    if (failure === 'runtime') close.mockRejectedValueOnce(new Error('owned-runtime-failure'));
    try {
      const first = owner.closeForMaintenance();
      expect(owner.closeForMaintenance()).toBe(first);
      await expect(first).rejects.toThrow(failure === 'resource' ? 'drain-failed' : 'close-failed');
      expect(() =>
        actualRegister({
          runtime,
          namespace: owner.binding.scope,
          global: owner,
          artifactRoot: path.join(path.dirname(owner.dbPath), 'parser-artifacts'),
          assertCurrent() {},
        }),
      ).toThrow('already-registered');
      if (failure === 'resource') expect(close).not.toHaveBeenCalled();
    } finally {
      close.mockRestore();
      observerCloseSpy?.mockRestore();
      if (observer?.open) actualDbClose.call(observer);
    }
  },
);

it('DP09 successful close unregisters and a fresh incarnation can register the same global namespace', async () => {
  const { owner, roots } = await library();
  await owner.closeForMaintenance();
  const reopened = await openGlobalMaterialOwner(owner.binding, { roots });
  try {
    await expect(reopened.registerDocumentParser()).resolves.toBeUndefined();
  } finally {
    await reopened.closeForMaintenance();
  }
});

it('DP10 closing during the real dynamic registration await refuses installation and closes the uninstalled runtime', async () => {
  const { owner, runtime, item } = await library(false);
  item.failed = true;
  const close = vi.spyOn(runtime, 'close'),
    register = vi.spyOn(service, 'registerDocumentParseNativeOwner');
  const pending = owner.registerDocumentParser();
  const closed = owner.closeForMaintenance();
  await expect(pending).rejects.toThrow('owner-sealed');
  await expect(closed).resolves.toMatchObject({ dbPath: owner.dbPath });
  expect(close).toHaveBeenCalledTimes(1);
  expect(register).not.toHaveBeenCalled();
  item.failed = false;
});

it('DP11 an unrelated native project runtime remains writable during global owner sealing', async () => {
  const { owner, home } = await library();
  const project = await actualOpen({
    dbPath: path.join(home, 'project.sqlite'),
    openMode: 'create',
    ownerId: 'owned-project',
    actor: 'owned-project',
    models: createModels(),
  });
  try {
    owner.sealForMaintenance();
    const namespace = {
      kind: 'project' as const,
      projectPath: path.join(home, 'project'),
      workId: 'project',
      registryId: '10001',
    };
    const saved = job(namespace);
    await store(project, namespace).write(saved, undefined, () => {});
    expect(await store(project, namespace).read(saved.jobId)).toEqual(saved);
  } finally {
    await project.close();
  }
});

it('DP12 the actual registered guard refuses escaped callbacks after their accepted token ends', async () => {
  const { owner, item } = await library();
  let late!: () => void;
  const capture = owner.captureAuthorizationForMainFrame(mainFrame().event);
  await owner.runParserIntake(capture, async () => {
    item.parserInput!.assertCurrent();
    late = item.parserInput!.assertCurrent;
  });
  owner.sealForMaintenance();
  expect(() => late()).toThrow('owner-sealed');
  expect(() => owner.runParserIntake(capture, async () => {})).toThrow('owner-sealed');
});

it('DP13 accepted parser capability still refuses physical root replacement before its native final save', async () => {
  const { owner, roots, item } = await library();
  const capture = owner.captureAuthorizationForMainFrame(mainFrame().event);
  await owner.runParserIntake(capture, async () => {
    const previous = roots.materialsRoot + '.retained';
    renameSync(roots.materialsRoot, previous);
    try {
      mkdirSync(roots.materialsRoot);
      expect(() => item.parserInput!.assertCurrent()).toThrow('root-witness-drift');
    } finally {
      // Keep the replacement as owned evidence and restore the original physical root.
      renameSync(roots.materialsRoot, roots.materialsRoot + '.replacement');
      renameSync(previous, roots.materialsRoot);
    }
    item.parserInput!.assertCurrent();
  });
});

it('DP14 actual cold deletion qualification sees parser unknown while native model categories remain zero', async () => {
  const { owner, runtime } = await library();
  bindGlobalMaterialOwner(owner);
  const saved = job(owner.binding.scope);
  saved.effect = 'upload-unknown';
  saved.status = 'unknown';
  await store(runtime, owner.binding.scope).write(saved, undefined, () => {});
  const capture = owner.captureAuthorizationForMainFrame(mainFrame().event);
  await expect(assertGlobalMaterialColdCancellation(capture)).rejects.toThrow(
    'reconciliation-required',
  );
  expect(owner.durableUnknownReceipts()).toEqual({
    attempts: 0,
    occurrences: 0,
    unfinishedTasks: 0,
    parserJobs: 1,
    parserUpstreamJobs: 1,
  });
  expect(await store(runtime, owner.binding.scope).read(saved.jobId)).toEqual(saved);
});

it('DP15 known-complete execution publishes its same material through the actual global native source and completion path', async () => {
  const { owner, runtime, roots } = await library();
  bindGlobalMaterialOwner(owner);
  const sourceId = materialIdFor('global', 'a.pdf'),
    saved = job(owner.binding.scope, sourceId);
  const file = path.join(roots.materialsRoot, 'a.pdf');
  writeFileSync(file, '%PDF controlled native job source');
  const read = readNativeConsumedFile(file, roots.materialsRoot);
  saved.original.sourceInput = read.source;
  saved.stages.execution = 'done';
  saved.stages.fetch = 'done';
  saved.stages.persist = 'done';
  saved.stages.import = 'running';
  saved.status = 'running';
  saved.remote = {
    mode: 'online',
    batchId: 'retained-batch',
    dataId: saved.jobId,
    fileName: 'a.pdf',
  };
  await store(runtime, owner.binding.scope).write(saved, undefined, () => {});
  expect(owner.durableUnknownReceipts()).toMatchObject({ parserJobs: 1, parserUpstreamJobs: 0 });
  const capture = owner.captureAuthorizationForMainFrame(mainFrame().event);
  const result = await registerMaterial({ scope: 'global' }, 'a.pdf', {
    globalCapture: capture,
    parse: async () => ({
      ok: true,
      kind: 'pdf',
      via: 'endpoint-mineru',
      content: '第一章\n\n受控原生解析正文。'.repeat(60),
      notes: [],
      sourceByteHash: saved.original.sourceByteHash,
    }),
  });
  expect(result).toMatchObject({ materialId: sourceId, outcome: 'registered' });
  expect(getMaterialRow(sourceId)?.sourceByteHash).toBe(saved.original.sourceByteHash);
  const history = owner.readPublicationHistory('a.pdf');
  expect(history).toHaveLength(1);
  expect(history[0]).toMatchObject({
    kind: 'parser',
    completion: { kind: 'global-material-publication-completion' },
  });
  expect(owner.durableUnknownReceipts()).toMatchObject({ parserJobs: 1, parserUpstreamJobs: 0 });
  await expect(assertGlobalMaterialColdCancellation(capture)).rejects.toThrow(
    'reconciliation-required',
  );
  saved.version++;
  saved.status = 'completed';
  for (const stage of Object.keys(saved.stages) as (keyof typeof saved.stages)[])
    saved.stages[stage] = 'done';
  await store(runtime, owner.binding.scope).write(saved, saved.version - 1, () => {});
  expect(owner.durableUnknownReceipts()).toEqual({
    attempts: 0,
    occurrences: 0,
    unfinishedTasks: 0,
    parserJobs: 0,
    parserUpstreamJobs: 0,
  });
  await expect(assertGlobalMaterialColdCancellation(capture)).resolves.toBeUndefined();
});

it.each(['import', 'index', 'notify', 'persist', 'fetch'] as const)(
  'DP16 cold retained %s running refuses actual deletion and rebind without upstream uncertainty',
  async (stage) => {
    const { owner, runtime, roots, home } = await library();
    const saved = job(owner.binding.scope);
    saved.status = 'running';
    for (const name of Object.keys(saved.stages) as (keyof typeof saved.stages)[])
      saved.stages[name] = 'done';
    saved.stages[stage] = 'running';
    if (stage === 'import')
      saved.publicationIntent = {
        derivedSha256: 'd'.repeat(64),
        contentHash: `sha256:${'e'.repeat(64)}`,
      };
    await store(runtime, owner.binding.scope).write(saved, undefined, () => {});
    await owner.closeForMaintenance();
    const reopened = await openGlobalMaterialOwner(owner.binding, { roots });
    try {
      bindGlobalMaterialOwner(reopened);
      expect(reopened.durableUnknownReceipts()).toEqual({
        attempts: 0,
        occurrences: 0,
        unfinishedTasks: 0,
        parserJobs: 1,
        parserUpstreamJobs: 0,
      });
      await expect(
        assertGlobalMaterialColdCancellation(
          reopened.captureAuthorizationForMainFrame(mainFrame().event),
        ),
      ).rejects.toThrow('reconciliation-required');
      const moved = path.join(home, 'cold-running-moved');
      renameSync(roots.materialsRoot, moved);
      await expect(
        reopened.rebindSameLibraryForMaintenance(mainFrame().event, moved),
      ).rejects.toThrow('reconciliation-required');
      expect(
        readDb(owner.dbPath, (db) =>
          db.prepare('SELECT root_binding_revision FROM closure_pi_native_owner_binding').get(),
        ),
      ).toEqual({ root_binding_revision: 1 });
    } finally {
      await reopened.closeForMaintenance();
    }
  },
);

it('DP17 contradictory completed status with running execution never qualifies actual deletion', async () => {
  const { owner, runtime } = await library();
  bindGlobalMaterialOwner(owner);
  const saved = job(owner.binding.scope);
  saved.status = 'completed';
  saved.stages.execution = 'running';
  await store(runtime, owner.binding.scope).write(saved, undefined, () => {});
  await expect(
    assertGlobalMaterialColdCancellation(owner.captureAuthorizationForMainFrame(mainFrame().event)),
  ).rejects.toThrow('reconciliation-required');
});

it('DP18 a detached inherited intake context expires while ordinary outside-intake reads remain current', async () => {
  const { owner, item } = await library();
  let release!: () => void, inherited!: Promise<void>;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await owner.runParserIntake(
    owner.captureAuthorizationForMainFrame(mainFrame().event),
    async () => {
      inherited = (async () => {
        await gate;
        item.parserInput!.assertCurrent();
      })();
    },
  );
  // This invocation is outside intake; it remains a normal readonly current-owner check.
  item.parserInput!.assertCurrent();
  const result = expect(inherited).rejects.toThrow('intake-not-accepted');
  release();
  await result;
  item.parserInput!.assertCurrent();
  owner.captureReadWitness().assertCurrent();
});

it('DP19 an explicit corrected startup request retries an uninstalled deterministic failure once', async () => {
  const { owner, runtime, home, item } = await library(false);
  item.failed = true;
  const artifactRoot = path.join(path.dirname(owner.dbPath), 'parser-artifacts');
  const target = path.join(home, 'owned-artifact-link-target');
  mkdirSync(target);
  symlinkSync(target, artifactRoot, 'junction');
  const register = vi
    .spyOn(service, 'registerDocumentParseNativeOwner')
    .mockImplementation((input) => {
      item.parserInput = input;
      item.registration = actualRegister(input);
      return item.registration;
    });
  const first = owner.registerDocumentParser();
  expect(owner.registerDocumentParser()).toBe(first);
  await expect(first).rejects.toThrow('root-link-substitution');
  expect(register).not.toHaveBeenCalled();
  if (process.platform === 'win32') rmdirSync(artifactRoot);
  else unlinkSync(artifactRoot); // Remove only this fixture's junction/symlink, preserving its target.
  await owner.registerDocumentParser();
  await owner.registerDocumentParser();
  expect(register).toHaveBeenCalledTimes(1);
  expect(register.mock.calls[0][0].runtime).toBe(runtime);
  item.failed = false;
});

it('DP20 a known execution-complete running import permits actual local failure publication', async () => {
  const { owner, runtime, roots } = await library();
  bindGlobalMaterialOwner(owner);
  const sourceId = materialIdFor('global', 'a.pdf'),
    saved = job(owner.binding.scope, sourceId);
  writeFileSync(path.join(roots.materialsRoot, 'a.pdf'), '%PDF controlled native job source');
  saved.status = 'running';
  saved.stages.execution = 'done';
  saved.stages.import = 'running';
  await store(runtime, owner.binding.scope).write(saved, undefined, () => {});
  const result = await registerMaterial({ scope: 'global' }, 'a.pdf', {
    globalCapture: owner.captureAuthorizationForMainFrame(mainFrame().event),
    parse: async () => ({
      ok: false,
      reason: 'parse-failed',
      error: 'controlled-known-parser-failure',
      sourceByteHash: saved.original.sourceByteHash,
    }),
  });
  expect(result).toMatchObject({ outcome: 'rejected', materialId: sourceId });
  const history = owner.readPublicationHistory('a.pdf');
  expect(history).toHaveLength(1);
  expect(history[0]).toMatchObject({ kind: 'failure', completion: { stage: 'published' } });
});
