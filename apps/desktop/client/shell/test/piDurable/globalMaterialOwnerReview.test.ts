import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  rmdirSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({
  home: process.env.HOME ?? '',
  yields: 0,
  onYield: undefined as (() => void) | undefined,
  forbidSourceRead: '',
  blockedReads: 0,
}));
vi.mock('node:fs', async (original) => {
  const actual = await original<typeof import('node:fs')>();
  const refuse = (file: unknown) => {
    if (
      state.forbidSourceRead &&
      typeof file === 'string' &&
      path.resolve(file) === path.resolve(state.forbidSourceRead)
    ) {
      state.blockedReads++;
      throw new Error('oversized-source-must-not-be-read');
    }
  };
  const guarded = {
    openSync: (...args: Parameters<typeof actual.openSync>) => {
      refuse(args[0]);
      return actual.openSync(...args);
    },
    readFileSync: (...args: Parameters<typeof actual.readFileSync>) => {
      refuse(args[0]);
      return actual.readFileSync(...args);
    },
  };
  return { ...actual, ...guarded, default: { ...actual, ...guarded } };
});
vi.mock('node:os', async (original) => ({
  ...(await original<typeof import('node:os')>()),
  homedir: () => state.home,
}));
vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] },
  app: { isPackaged: false, getPath: () => path.join(state.home, '.test-appdata') },
}));
vi.mock('node:timers/promises', async (original) => {
  const actual = await original<typeof import('node:timers/promises')>();
  return {
    ...actual,
    setImmediate: async (...args: Parameters<typeof actual.setImmediate>) => {
      if (++state.yields === 2) state.onYield?.();
      return actual.setImmediate(...args);
    },
  };
});
import { ipcMain } from 'electron';
import { VECTOR_POLICIES } from '../../main/db/vectorIntegration';
import {
  backfillGlobalMaterials,
  bindGlobalMaterialOwner,
  currentGlobalMaterialOwnerBinding,
  getMaterialRow,
  registerMaterial,
  deleteMaterialRows,
  assertGlobalMaterialOwnerBinding,
} from '../../main/db/materialIndexer';
import { closeDb, getDb } from '../../main/db';
import { searchCraft } from '../../main/db/closureCraftRetrieval';
import { getCurrentCraftVecDim } from '../../main/db/closureCraftIndexer';
import { floatArrayToBuffer } from '../../main/db/closureIndexer';
import { isSqliteVecAvailable } from '../../main/db/sqliteVecLoader';
import { ensureLegacyVecTables } from '../helpers/syntheticRetrievalVectorMock';
import {
  allowPath,
  clearTransientFileGrants,
  issueTransientFileGrant,
  revokePath,
} from '../../main/ipc/pathGuard';
import { createMaterialIpcHandlers, registerMaterialIpc } from '../../main/ipc/materialIpc';
import * as craft from '../../main/ipc/toolHandlers/craftDistillPipeline';
import * as factory from '../../main/runtime/piDurable/factory';
import * as authorWrites from '../../main/runtime/piDurable/nativeAuthorActionWrite';
import { isPlainObject } from '../../main/runtime/piDurable/runBudget';
import { readGlobalMaterialPublication } from '../../main/runtime/piDurable/globalMaterialPublication';
import {
  adoptGlobalMaterialOwner,
  bootstrapGlobalMaterialOwner,
  captureGlobalMaterialBootstrapQualification,
  captureGlobalMaterialLegacyAdoptionQualification,
  globalMaterialOwnerDbPath,
  openGlobalMaterialOwner,
  readGlobalMaterialOwnerBinding,
  type GlobalMaterialOwnerRuntime,
} from '../../main/runtime/piDurable/globalMaterialOwner';
import { observeSourceLive, qualifySource } from '../../main/fs/sourceObserver';
import { sameSourceRevision } from '@closure/shared-contracts';
import * as atomic from '@closure/shared-contracts/fs/atomicWrite';
import { createEmptyProjectDocument, saveProject } from '../../main/sync';
import { ensureProject, getProject } from '../../main/db/projectRepository';
import * as parserConfig from '../../main/research/docParserConfigV2';
import * as parserAdapters from '../../main/research/docParserAdapters';
import {
  parseDocumentToMarkdown,
  type ParseDocumentHandlerDeps,
} from '../../main/ipc/toolHandlers/parseDocumentHandlers';
import * as materialNotify from '../../main/ipc/materialNotify';
import { materialIdFor, MATERIAL_MAX_FILE_BYTES } from '../../main/ipc/toolHandlers/materialIngest';
import * as modelGateway from '../../main/ipc/modelGatewayIpc';
import { registerShowcaseSenderProjectResolver } from '../../main/ipc/showcaseExecutionPolicy';
import { buildPdfFixture } from '../fixtures/documentFixtures';
import {
  boot,
  fixture,
  mainFrame,
  mutateDb,
  readDb,
  unknownOccurrence,
} from './globalMaterialOwnerFixture';

const owners: GlobalMaterialOwnerRuntime[] = [];
const grantImport = (filePath: string): string => {
  issueTransientFileGrant(filePath, { senderId: 71, purpose: 'material-import' });
  return filePath;
};
const hash = (text: string | Buffer) => `sha256:${createHash('sha256').update(text).digest('hex')}`;
const text = (suffix: string) => `第一章 来源\n${('真实材料内容。' + suffix).repeat(200)}`;
const gate = () => {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
};
async function library() {
  const allocated = fixture();
  state.home = allocated.home;
  allowPath(state.home);
  const owner = await boot(allocated.roots);
  owners.push(owner);
  bindGlobalMaterialOwner(owner);
  return { ...allocated, owner };
}
async function register(owner: GlobalMaterialOwnerRuntime, rel: string, content: string) {
  writeFileSync(path.join(owner.binding.canonicalMaterialsRoot, rel), content);
  return registerMaterial({ scope: 'global' }, rel, {
    globalCapture: owner.captureAuthorizationForMainFrame(mainFrame().event),
  });
}
afterEach(async () => {
  state.onYield = undefined;
  registerShowcaseSenderProjectResolver(null);
  state.forbidSourceRead = '';
  state.blockedReads = 0;
  vi.restoreAllMocks();
  while (owners.length) await owners.pop()!.closeForMaintenance();
  closeDb();
  clearTransientFileGrants();
  revokePath(state.home);
});

it('CR148 production IPC registers through the real local parser with null model budget and no attempt', async () => {
  const { owner, home } = await library();
  const source = path.join(home, 'local-source.txt');
  writeFileSync(source, text('ipc'));
  registerMaterialIpc();
  const handler = vi
    .mocked(ipcMain.handle)
    .mock.calls.find(([channel]) => channel === 'materials:import')?.[1];
  if (!handler) throw new Error('production material import handler missing');
  const result = await handler(mainFrame().event, {
    scope: 'global',
    absolutePaths: [grantImport(source)],
  });
  expect(result.imported).toHaveLength(1);
  expect(result.failed).toEqual([]);
  const entries = readDb(owner.dbPath, (db) =>
    db
      .prepare(
        "SELECT record FROM entries WHERE json_extract(record,'$.kind')='closure.global-material-parser-source'",
      )
      .all(),
  ) as { record: string }[];
  expect(entries).toHaveLength(1);
  expect(JSON.parse(entries[0].record).data.packet.budget).toBeNull();
  expect(
    readDb(owner.dbPath, (db) => db.prepare('SELECT count(*) AS n FROM closure_pi_attempts').get()),
  ).toEqual({ n: 0 });
});

it('CR149 expired captured frame during parsing cannot write derived bytes or a failed registry row without an optional callback', async () => {
  const { owner } = await library(),
    frame = mainFrame();
  const file = path.join(owner.binding.canonicalMaterialsRoot, 'expired.txt');
  writeFileSync(file, text('expired'));
  await expect(
    registerMaterial({ scope: 'global' }, 'expired.txt', {
      globalCapture: owner.captureAuthorizationForMainFrame(frame.event),
      parse: async () => {
        frame.destroy();
        return {
          ok: true,
          kind: 'text',
          via: 'direct-read',
          content: text('expired'),
          notes: [],
          sourceByteHash: hash(text('expired')),
        };
      },
    }),
  ).rejects.toThrow('untrusted-frame');
  expect(
    existsSync(path.join(owner.binding.canonicalMaterialsRoot, '.derived', 'expired.md')),
  ).toBe(false);
  expect(
    readDb(owner.dbPath, (db) => db.prepare('SELECT count(*) AS n FROM entries').get()),
  ).toEqual({ n: 0 });
  expect(
    getDb().prepare("SELECT count(*) AS n FROM closure_material WHERE scope='global'").get(),
  ).toEqual({ n: 0 });
});

it('CR150 native refusal preserves prior registry and derived bytes; retained admission alone can rebuild their projection', async () => {
  const { owner } = await library();
  const initial = await register(owner, 'staged.txt', text('before'));
  if (!initial.materialId) throw new Error('material fixture missing');
  const before = getMaterialRow(initial.materialId),
    derived = path.join(owner.binding.canonicalMaterialsRoot, '.derived', 'staged.md');
  const bytes = readFileSync(derived);
  unknownOccurrence(owner.dbPath);
  await expect(register(owner, 'staged.txt', text('after'))).rejects.toThrow(
    'reconciliation-required',
  );
  expect(getMaterialRow(initial.materialId)).toEqual(before);
  expect(readFileSync(derived)).toEqual(bytes);
  // Recovery of the accepted bytes reads existing native evidence; it creates no new original.
  writeFileSync(path.join(owner.binding.canonicalMaterialsRoot, 'staged.txt'), text('before'));
  deleteMaterialRows(initial.materialId);
  renameSync(derived, `${derived}-retained-before-rebuild`);
  const entriesBefore = readDb(owner.dbPath, (db) =>
    db.prepare('SELECT record FROM entries').all(),
  );
  const recovered = await registerMaterial({ scope: 'global' }, 'staged.txt');
  expect(recovered.outcome).toBe('registered');
  expect(getMaterialRow(initial.materialId)?.contentHash).toBe(before?.contentHash);
  expect(readDb(owner.dbPath, (db) => db.prepare('SELECT record FROM entries').all())).toEqual(
    entriesBefore,
  );
  writeFileSync(
    path.join(owner.binding.canonicalMaterialsRoot, 'unadmitted.txt'),
    text('unadmitted'),
  );
  expect(await registerMaterial({ scope: 'global' }, 'unadmitted.txt')).toMatchObject({
    outcome: 'rejected',
    reason: 'global-material-author-intake-required',
  });
});

it('CR150 committed native truth repairs an interrupted projection without another author original', async () => {
  const { owner } = await library(),
    content = text('publication');
  const publish = vi.spyOn(atomic, 'atomicWriteFileSync').mockImplementationOnce(() => {
    throw new Error('publication-interrupted');
  });
  await expect(register(owner, 'interrupted.txt', content)).rejects.toThrow(
    'publication-interrupted',
  );
  publish.mockRestore();
  const originals = readDb(owner.dbPath, (db) =>
    db
      .prepare(
        "SELECT record FROM entries WHERE json_extract(record,'$.kind')='closure.global-material-parser-source'",
      )
      .all(),
  );
  expect(originals).toHaveLength(1);
  expect(
    existsSync(path.join(owner.binding.canonicalMaterialsRoot, '.derived', 'interrupted.md')),
  ).toBe(false);
  const rebuilt = await registerMaterial({ scope: 'global' }, 'interrupted.txt');
  expect(rebuilt.outcome).toBe('registered');
  expect(getMaterialRow(rebuilt.materialId!)?.sourceByteHash).toBe(hash(content));
  expect(
    readDb(owner.dbPath, (db) =>
      db
        .prepare(
          "SELECT record FROM entries WHERE json_extract(record,'$.kind')='closure.global-material-parser-source'",
        )
        .all(),
    ),
  ).toEqual(originals);
});

it('CR150 a manual derived edit during parsing remains intact and cannot be blessed by later admission', async () => {
  const { owner } = await library(),
    initial = await register(owner, 'manual-race.txt', text('initial'));
  if (!initial.materialId) throw new Error('missing fixture');
  const before = getMaterialRow(initial.materialId),
    started = gate(),
    release = gate(),
    content = text('updated');
  const derived = path.join(owner.binding.canonicalMaterialsRoot, '.derived', 'manual-race.md');
  writeFileSync(path.join(owner.binding.canonicalMaterialsRoot, 'manual-race.txt'), content);
  const entries = readDb(owner.dbPath, (db) => db.prepare('SELECT record FROM entries').all());
  const work = registerMaterial({ scope: 'global' }, 'manual-race.txt', {
    globalCapture: owner.captureAuthorizationForMainFrame(mainFrame().event),
    parse: async () => {
      started.release();
      await release.promise;
      return {
        ok: true,
        content,
        kind: 'text',
        via: 'direct-read',
        notes: [],
        sourceByteHash: hash(content),
      };
    },
  });
  await started.promise;
  writeFileSync(derived, 'Retained manual correction');
  release.release();
  await expect(work).rejects.toThrow('global-material-derived-source-changed');
  expect(readFileSync(derived, 'utf8')).toBe('Retained manual correction');
  expect(getMaterialRow(initial.materialId)).toEqual(before);
  expect(readDb(owner.dbPath, (db) => db.prepare('SELECT record FROM entries').all())).toEqual(
    entries,
  );
});

it('CR151 seal joins an accepted parser and its native commit while refusing new intake and stale read witnesses', async () => {
  const { owner } = await library(),
    entered = gate(),
    release = gate();
  const content = text('drain');
  writeFileSync(path.join(owner.binding.canonicalMaterialsRoot, 'drain.txt'), content);
  const capture = owner.captureAuthorizationForMainFrame(mainFrame().event),
    witness = owner.captureReadWitness();
  const admitted = registerMaterial({ scope: 'global' }, 'drain.txt', {
    globalCapture: capture,
    parse: async () => {
      entered.release();
      await release.promise;
      return {
        ok: true,
        content,
        notes: [],
        kind: 'text',
        via: 'direct-read',
        sourceByteHash: hash(content),
      };
    },
  });
  await entered.promise;
  const close = owner.closeForMaintenance();
  try {
    expect(() => witness.assertCurrent()).toThrow('owner-sealed');
    await expect(
      Promise.resolve().then(() => owner.runParserIntake(capture, async () => undefined)),
    ).rejects.toThrow('owner-sealed');
  } finally {
    release.release();
  }
  expect((await admitted).outcome).toBe('registered');
  expect((await close).durableUnknownReceipts).toEqual({
    attempts: 0,
    occurrences: 0,
    unfinishedTasks: 0,
    parserJobs: 0,
    parserUpstreamJobs: 0,
  });
  expect(() => capture.assertCurrent()).toThrow('owner-sealed');
});

it('CR150 admitted projection recovery follows the real committed relocation instead of minting an original', async () => {
  const { owner, roots, home } = await library(),
    result = await register(owner, 'relocated.txt', text('relocated'));
  if (!result.materialId) throw new Error('missing material');
  const moved = path.join(home, 'relocated-library');
  renameSync(roots.materialsRoot, moved);
  const next = await owner.rebindSameLibraryForMaintenance(mainFrame().event, moved);
  const reopened = await openGlobalMaterialOwner(next, {
    roots: { ...roots, materialsRoot: moved },
  });
  owners.push(reopened);
  bindGlobalMaterialOwner(reopened);
  deleteMaterialRows(result.materialId);
  const derived = path.join(moved, '.derived', 'relocated.md');
  renameSync(derived, `${derived}-retained`);
  const before = readDb(reopened.dbPath, (db) => db.prepare('SELECT record FROM entries').all());
  expect((await registerMaterial({ scope: 'global' }, 'relocated.txt')).outcome).toBe('registered');
  expect(readDb(reopened.dbPath, (db) => db.prepare('SELECT record FROM entries').all())).toEqual(
    before,
  );
});

it('CR154 complete binding comparison ignores insertion order and rejects every changed continuity field', async () => {
  const { owner } = await library();
  const binding = currentGlobalMaterialOwnerBinding();
  if (!binding) throw new Error('missing bound owner');
  const reorder = <T extends object>(value: T): T =>
    Object.fromEntries(
      Object.entries(value)
        .reverse()
        .map(([k, v]) => [k, v && typeof v === 'object' ? reorder(v) : v]),
    ) as T;
  expect(() => assertGlobalMaterialOwnerBinding(reorder(binding))).not.toThrow();
  const ref = {
    work: { namespace: 'global' as const },
    domain: 'material' as const,
    sourceId: 'exact',
    clock: 'material-content-hash' as const,
    revision: hash('clock'),
    globalMaterialOwner: binding,
  };
  expect(sameSourceRevision(ref, { ...ref, globalMaterialOwner: reorder(binding) })).toBe(true);
  for (const changed of [
    { ...binding, canonicalMaterialsRoot: binding.canonicalMaterialsRoot + '-other' },
    { ...binding, registryRootWitness: { ...binding.registryRootWitness, inode: '999999999' } },
    { ...binding, journalWitness: { ...binding.journalWitness, birthtimeNs: '999999999' } },
    {
      ...binding,
      scope: { ...binding.scope, rootBindingRevision: binding.scope.rootBindingRevision + 1 },
    },
  ]) {
    expect(sameSourceRevision(ref, { ...ref, globalMaterialOwner: changed })).toBe(false);
    expect(() => assertGlobalMaterialOwnerBinding(changed)).toThrow('owner-changed');
  }
  expect(owner.binding).toEqual(binding);
});

it('CR155 bootstrap rejects a linked native ancestor before creating descendants outside its registry', async () => {
  const { roots, home } = fixture(),
    outside = path.join(home, 'outside');
  mkdirSync(outside);
  symlinkSync(
    outside,
    path.join(roots.registryStateRoot, 'native'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  const qualification = captureGlobalMaterialBootstrapQualification(
    {
      kind: 'first-native-owner-release',
      releaseId: 'exclusive-empty-fixture',
      assertNoPriorNativeOwner() {},
    },
    { roots },
  );
  await expect(bootstrapGlobalMaterialOwner(qualification, { roots })).rejects.toThrow(
    'root-link-substitution',
  );
  expect(readdirSync(outside)).toEqual([]);
  expect(existsSync(roots.materialsRoot)).toBe(false);
});

it('CR156 post-close verification failure still releases the cached owner and attached resource', async () => {
  const allocated = fixture(),
    realOpen = factory.openClosurePiDurableRuntime;
  let runtime: Awaited<ReturnType<typeof realOpen>> | undefined;
  vi.spyOn(factory, 'openClosurePiDurableRuntime').mockImplementationOnce(async (options) => {
    runtime = await realOpen(options);
    return runtime;
  });
  const owner = await boot(allocated.roots);
  state.home = allocated.home;
  allowPath(state.home);
  bindGlobalMaterialOwner(owner);
  let released = 0;
  owner.attachResource({
    seal: () => ({ assertSealed() {}, drain: async () => {}, release() {} }),
    closed: () => {
      released++;
    },
  });
  if (!runtime) throw new Error('real runtime not observed');
  const close = runtime.close.bind(runtime),
    retained = `${owner.dbPath}-verification-retained`;
  vi.spyOn(runtime, 'close').mockImplementationOnce(async () => {
    await close();
    renameSync(owner.dbPath, retained);
  });
  await expect(owner.closeForMaintenance()).rejects.toThrow('close-failed-receipts-retained');
  expect(released).toBe(1);
  expect(currentGlobalMaterialOwnerBinding()).toBeUndefined();
  renameSync(retained, owner.dbPath);
  const reopened = await openGlobalMaterialOwner(owner.binding, { roots: allocated.roots });
  expect(reopened).not.toBe(owner);
  await reopened.closeForMaintenance();
});

it('CR157 delete retains the initiating frame through an awaited cancellation', async () => {
  const { owner } = await library(),
    result = await register(owner, 'delete.txt', text('delete'));
  if (!result.materialId) throw new Error('missing material');
  const before = getMaterialRow(result.materialId),
    frame = mainFrame(),
    entered = gate(),
    release = gate();
  vi.spyOn(craft, 'cancelCraftDistillNativeOperation').mockImplementationOnce(async () => {
    entered.release();
    await release.promise;
  });
  const deleting = createMaterialIpcHandlers({ event: frame.event, notify() {} }).deleteMaterial({
    materialId: result.materialId,
  });
  await entered.promise;
  frame.destroy();
  release.release();
  await expect(deleting).rejects.toThrow('untrusted-frame');
  expect(getMaterialRow(result.materialId)).toEqual(before);
  expect(existsSync(path.join(owner.binding.canonicalMaterialsRoot, 'delete.txt'))).toBe(true);
});

it('CR159 construction failure closes the real opened runtime before another open can recover', async () => {
  const { roots } = fixture(),
    realOpen = factory.openClosurePiDurableRuntime;
  let closed = 0;
  vi.spyOn(factory, 'openClosurePiDurableRuntime').mockImplementationOnce(async (options) => {
    const runtime = await realOpen(options),
      close = runtime.close.bind(runtime);
    vi.spyOn(runtime, 'close').mockImplementationOnce(async () => {
      await close();
      closed++;
    });
    vi.spyOn(runtime.adapter, 'transactionSync').mockImplementationOnce(() => {
      throw new Error('observed-construction-failure');
    });
    return runtime;
  });
  await expect(boot(roots)).rejects.toThrow('observed-construction-failure');
  expect(closed).toBe(1);
  const reopened = await openGlobalMaterialOwner(readGlobalMaterialOwnerBinding(roots), { roots });
  await reopened.closeForMaintenance();
});

it('CR160 recovery rejects foreign submission conversation and mismatched entry identity or conversation', async () => {
  const { owner } = await library(),
    capture = owner.captureAuthorizationForMainFrame(mainFrame().event);
  const original = owner.captureParserOriginal({
    sourcePath: 'original.txt',
    registeredMaterialRevision: hash('normalized'),
    rawSourceWitness: hash('raw'),
  });
  const receipt = await owner.parserSourceAdmission(capture, original, () => {});
  for (const corruption of ['submission-conversation', 'entry-id', 'entry-conversation']) {
    const table = corruption.startsWith('submission') ? 'submissions' : 'entries';
    const id = Number(table === 'submissions' ? receipt.submissionId : receipt.entryId);
    const record = readDb(
      owner.dbPath,
      (db) =>
        (db.prepare(`SELECT record FROM ${table} WHERE id=?`).get(id) as { record: string }).record,
    );
    const changed = JSON.parse(record);
    changed[corruption === 'entry-id' ? 'id' : 'conversationId'] = 99999999;
    mutateDb(owner.dbPath, (db) =>
      db.prepare(`UPDATE ${table} SET record=? WHERE id=?`).run(JSON.stringify(changed), id),
    );
    await expect(owner.parserSourceAdmission(capture, original, () => {})).rejects.toThrow(
      'source-original-conflict',
    );
    mutateDb(owner.dbPath, (db) =>
      db.prepare(`UPDATE ${table} SET record=? WHERE id=?`).run(record, id),
    );
  }
});

it('CR161 global qualification rechecks ownership after its final caller yield', async () => {
  const { owner } = await library(),
    result = await register(owner, 'observe.txt', text('observe'));
  if (!result.materialId) throw new Error('missing material');
  const live = observeSourceLive('', {
    work: { namespace: 'global' },
    domain: 'material',
    sourceId: result.materialId,
  });
  if (!live.ok) throw new Error(live.message);
  state.yields = 0;
  state.onYield = () => owner.sealForMaintenance();
  const qualified = await qualifySource({
    projectPath: '',
    ref: live.observation.ref,
    signal: new AbortController().signal,
  });
  expect(state.yields).toBe(2);
  expect(qualified).toMatchObject({ status: 'unverified', reason: 'no-qualified-observation' });
});

it('CR162 legacy adoption refuses a replaced registry even when the exact journal and material directory survive', async () => {
  const { roots, home } = fixture();
  state.home = home;
  allowPath(home);
  const owner = await boot(roots);
  await owner.closeForMaintenance();
  mutateDb(owner.dbPath, (db) => db.exec('DELETE FROM closure_pi_native_owner_binding'));
  const qualification = captureGlobalMaterialLegacyAdoptionQualification(mainFrame().event, {
    roots,
  });
  closeDb(); // Release the fixture's legacy registry connection before its controlled physical replacement.
  const old = `${roots.registryStateRoot}-retained`;
  renameSync(roots.registryStateRoot, old);
  mkdirSync(roots.registryStateRoot);
  renameSync(path.join(old, 'native'), path.join(roots.registryStateRoot, 'native'));
  expect(existsSync(globalMaterialOwnerDbPath(roots))).toBe(true);
  await expect(adoptGlobalMaterialOwner(qualification, { roots })).rejects.toThrow(
    'adoption-drift',
  );
  expect(
    readDb(owner.dbPath, (db) =>
      db.prepare('SELECT count(*) AS n FROM closure_pi_native_owner_binding').get(),
    ),
  ).toEqual({ n: 0 });
});

it('H-C1 production project PDF import consumes an explicit MinerU parser while unadmitted global PDF import records its closed-policy failure without endpoint or model', async () => {
  const { owner, home } = await library(),
    project = path.join(home, 'configured-project');
  mkdirSync(project);
  saveProject(project, createEmptyProjectDocument('Explicit parser'));
  ensureProject({
    name: 'Explicit parser',
    type: 'novel',
    localFingerprint: path.resolve(project),
    path: path.resolve(project),
  });
  const projectId = getProject(path.resolve(project))?.projectId;
  if (!projectId) throw new Error('project registration missing');
  registerShowcaseSenderProjectResolver(() => path.resolve(project));
  const config = vi.spyOn(parserConfig, 'readDocParserConfig');
  const probe = vi
    .spyOn(parserConfig, 'probeDocParser')
    .mockRejectedValue(new Error('legacy endpoint probe forbidden'));
  const endpoint = vi
    .spyOn(parserAdapters, 'parseViaEndpoint')
    .mockRejectedValue(new Error('implicit endpoint parse forbidden'));
  vi.spyOn(modelGateway, 'resolveEmbeddingModel').mockReturnValue(null);
  const model = vi
    .spyOn(modelGateway, 'handleGenerateText')
    .mockRejectedValue(new Error('unadmitted model forbidden'));
  const projectPdf = path.join(home, 'project-scan.pdf'),
    globalPdf = path.join(home, 'global-scan.pdf');
  const pdf = buildPdfFixture(['']);
  writeFileSync(projectPdf, pdf);
  writeFileSync(globalPdf, pdf);
  // Only physical extraction is controlled. The real parser reads the copied
  // PDF bytes and supplies their hash to the production material import writer.
  const mineru = vi.fn<NonNullable<ParseDocumentHandlerDeps['parseMineruPdf']>>(
    async (root, file, bytes) => {
      expect(root).toBe(path.join(project, 'materials'));
      expect(file).toBe('project-scan.pdf');
      expect(bytes).toEqual(pdf);
      return {
        ok: true,
        kind: 'pdf',
        via: 'endpoint-mineru',
        content: text('explicit-mineru'),
        pages: 1,
        notes: [],
      };
    },
  );
  const projectHandlers = createMaterialIpcHandlers({
    event: mainFrame().event,
    parse: (root, file, _deps, options) =>
      parseDocumentToMarkdown(root, file, { parseMineruPdf: mineru }, options),
  });
  const result = await projectHandlers.importMaterials({
    scope: 'project',
    projectId,
    absolutePaths: [grantImport(projectPdf)],
  });
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(result.message);
  expect(result.imported).toHaveLength(1);
  expect(result.failed).toEqual([]);
  expect(mineru).toHaveBeenCalledOnce();
  expect(readFileSync(path.join(project, 'materials/.derived/project-scan.md'), 'utf8')).toContain(
    'explicit-mineru',
  );
  const projectMaterialId = result.imported[0].materialId;
  if (!projectMaterialId) throw new Error('project material registration missing');
  expect(getMaterialRow(projectMaterialId)).toMatchObject({
    scope: 'project',
    projectId,
    sourceByteHash: hash(pdf),
  });
  expect(config).not.toHaveBeenCalled();
  expect(probe).not.toHaveBeenCalled();
  expect(endpoint).not.toHaveBeenCalled();
  expect(model).not.toHaveBeenCalled();
  // The default production IPC has no explicit parser injection or native
  // parser permit. It must preserve the actual known failure, never dispatch.
  registerMaterialIpc();
  const handler = vi
    .mocked(ipcMain.handle)
    .mock.calls.find(([channel]) => channel === 'materials:import')?.[1];
  if (!handler) throw new Error('production material import handler missing');
  const global = await handler(mainFrame().event, {
    scope: 'global',
    absolutePaths: [grantImport(globalPdf)],
  });
  expect(global.imported).toEqual([]);
  expect(global.failed).toHaveLength(1);
  expect(global.failed[0].reason).toBe('摄取失败：scanned');
  expect(mineru).toHaveBeenCalledOnce();
  expect(config).not.toHaveBeenCalled();
  expect(probe).not.toHaveBeenCalled();
  expect(endpoint).not.toHaveBeenCalled();
  expect(model).not.toHaveBeenCalled();
  const outcomes = owner.readLocalFailures('global-scan.pdf');
  expect(outcomes).toHaveLength(1);
  expect(outcomes[0].reason).toBe('scanned');
  expect(outcomes[0].budget).toBeNull();
  expect(getMaterialRow(outcomes[0].after.materialId)?.status).toBe('failed');
  expect(
    existsSync(path.join(owner.binding.canonicalMaterialsRoot, '.derived/global-scan.md')),
  ).toBe(false);
  expect(owner.readLocalFailureReceipt(outcomes[0], 'intent')).toBeDefined();
  expect(owner.readLocalFailureReceipt(outcomes[0], 'published')).toBeDefined();
  expect(allEntries(owner).map((row) => JSON.parse(row.record).kind)).toEqual([
    'closure.global-material-local-outcome',
    'closure.global-material-local-outcome',
  ]);
  expect(
    readDb(owner.dbPath, (db) => db.prepare('SELECT count(*) AS n FROM closure_pi_attempts').get()),
  ).toEqual({ n: 0 });
});

it('H-C2 actual global backfill restores only a committed original through the owner intake lifetime without author capture', async () => {
  const { owner } = await library(),
    initial = await register(owner, 'backfill-admitted.txt', text('admitted'));
  if (!initial.materialId) throw new Error('missing admitted material');
  const before = getMaterialRow(initial.materialId),
    derived = path.join(owner.binding.canonicalMaterialsRoot, '.derived/backfill-admitted.md');
  deleteMaterialRows(initial.materialId);
  renameSync(derived, `${derived}-retained`);
  writeFileSync(
    path.join(owner.binding.canonicalMaterialsRoot, 'backfill-unadmitted.txt'),
    text('unadmitted'),
  );
  const originals = readDb(owner.dbPath, (db) => db.prepare('SELECT record FROM entries').all());
  const parse = vi.fn(async () => {
    throw new Error('committed publication must not rerun its parser');
  });
  const report = await backfillGlobalMaterials({ parse });
  expect(report.registered).toBe(1);
  expect(parse).not.toHaveBeenCalled();
  expect(getMaterialRow(initial.materialId)?.sourceByteHash).toBe(before?.sourceByteHash);
  expect(readFileSync(derived, 'utf8')).toContain('admitted');
  expect(
    getDb().prepare("SELECT source_path FROM closure_material WHERE scope='global'").all(),
  ).toEqual([{ source_path: 'backfill-admitted.txt' }]);
  expect(
    existsSync(path.join(owner.binding.canonicalMaterialsRoot, '.derived/backfill-unadmitted.md')),
  ).toBe(false);
  expect(readDb(owner.dbPath, (db) => db.prepare('SELECT record FROM entries').all())).toEqual(
    originals,
  );
  expect(
    readDb(owner.dbPath, (db) => db.prepare('SELECT count(*) AS n FROM closure_pi_attempts').get()),
  ).toEqual({ n: 0 });
});

it('H-C3 committed replacement recovers the exact retained old derived file and row without parsing or another native admission', async () => {
  const { owner } = await library(),
    initial = await register(owner, 'replacement.txt', text('before'));
  if (!initial.materialId) throw new Error('missing initial material');
  const derived = path.join(owner.binding.canonicalMaterialsRoot, '.derived/replacement.md');
  const oldBytes = readFileSync(derived),
    oldRow = getMaterialRow(initial.materialId);
  const publish = vi.spyOn(atomic, 'atomicWriteFileSync').mockImplementationOnce(() => {
    throw new Error('replacement-publication-interrupted');
  });
  await expect(register(owner, 'replacement.txt', text('after'))).rejects.toThrow(
    'replacement-publication-interrupted',
  );
  publish.mockRestore();
  expect(readFileSync(derived)).toEqual(oldBytes);
  expect(getMaterialRow(initial.materialId)).toEqual(oldRow);
  const originals = readDb(owner.dbPath, (db) =>
    db
      .prepare(
        "SELECT record FROM entries WHERE json_extract(record,'$.kind')='closure.global-material-parser-source'",
      )
      .all(),
  );
  expect(originals).toHaveLength(2);
  const beforeRecovery = allEntries(owner),
    pending = owner
      .readRetainedParserOriginals('replacement.txt')
      .find((original) => !owner.readParserPublicationCompletion(original));
  if (!pending) throw new Error('missing replacement original');
  const parse = vi.fn(async () => {
    throw new Error('retained bytes are the recovery input');
  });
  expect((await backfillGlobalMaterials({ parse })).registered).toBe(1);
  expect(parse).not.toHaveBeenCalled();
  expect(readFileSync(derived, 'utf8')).toContain('after');
  expect(readFileSync(derived)).not.toEqual(oldBytes);
  expect(getMaterialRow(initial.materialId)?.sourceByteHash).toBe(hash(text('after')));
  expect(
    readDb(owner.dbPath, (db) =>
      db
        .prepare(
          "SELECT record FROM entries WHERE json_extract(record,'$.kind')='closure.global-material-parser-source'",
        )
        .all(),
    ),
  ).toEqual(originals);
  expectOneCompletionAdded(owner, beforeRecovery, pending.locator.requestId);
  const recovered = allEntries(owner);
  await backfillGlobalMaterials({ parse });
  expect(allEntries(owner)).toEqual(recovered);
  expect(parse).not.toHaveBeenCalled();
});

it('H-C3 recovery completes a committed replacement after derived publication but before registry update without rewriting derived bytes', async () => {
  const { owner } = await library(),
    initial = await register(owner, 'row-interrupted.txt', text('before-row'));
  if (!initial.materialId) throw new Error('missing initial material');
  const oldRow = getMaterialRow(initial.materialId),
    derived = path.join(owner.binding.canonicalMaterialsRoot, '.derived/row-interrupted.md');
  // A real registry failure occurs after native commit and atomic file replacement.
  getDb().exec(`CREATE TEMP TRIGGER fail_replacement_registry BEFORE UPDATE OF content_hash ON closure_material
    WHEN OLD.material_id='${initial.materialId}' BEGIN SELECT RAISE(ABORT,'registry-publication-interrupted'); END`);
  try {
    await expect(register(owner, 'row-interrupted.txt', text('after-row'))).rejects.toThrow(
      'registry-publication-interrupted',
    );
  } finally {
    getDb().exec('DROP TRIGGER fail_replacement_registry');
  }
  expect(getMaterialRow(initial.materialId)).toEqual(oldRow);
  expect(readFileSync(derived, 'utf8')).toContain('after-row');
  const originals = allEntries(owner),
    pending = owner
      .readRetainedParserOriginals('row-interrupted.txt')
      .find((original) => !owner.readParserPublicationCompletion(original));
  if (!pending) throw new Error('missing pending replacement');
  const publish = vi.spyOn(atomic, 'atomicWriteFileSync'),
    parse = vi.fn(async () => {
      throw new Error('no parser replay');
    });
  expect((await backfillGlobalMaterials({ parse })).registered).toBe(1);
  expect(publish).not.toHaveBeenCalled();
  expect(parse).not.toHaveBeenCalled();
  expect(getMaterialRow(initial.materialId)?.sourceByteHash).toBe(hash(text('after-row')));
  expectOneCompletionAdded(owner, originals, pending.locator.requestId);
  const recoveredEntries = allEntries(owner);
  await backfillGlobalMaterials({ parse });
  expect(allEntries(owner)).toEqual(recoveredEntries);
  expect(parse).not.toHaveBeenCalled();
});

it('H-C3 pending replacement refuses manual derived edits and same-byte physical replacement rather than overwriting unknowns', async () => {
  const { owner } = await library(),
    initial = await register(owner, 'manual-pending.txt', text('before-manual'));
  if (!initial.materialId) throw new Error('missing initial material');
  const oldRow = getMaterialRow(initial.materialId),
    derived = path.join(owner.binding.canonicalMaterialsRoot, '.derived/manual-pending.md'),
    oldBytes = readFileSync(derived);
  const publish = vi.spyOn(atomic, 'atomicWriteFileSync').mockImplementationOnce(() => {
    throw new Error('publication-interrupted');
  });
  await expect(register(owner, 'manual-pending.txt', text('accepted-after'))).rejects.toThrow(
    'publication-interrupted',
  );
  publish.mockRestore();
  const originals = readDb(owner.dbPath, (db) => db.prepare('SELECT record FROM entries').all());
  writeFileSync(derived, 'Unexpected manual correction retained');
  const parse = vi.fn(async () => {
    throw new Error('no parser after ambiguous projection');
  });
  expect((await backfillGlobalMaterials({ parse })).registered).toBe(0);
  expect(readFileSync(derived, 'utf8')).toBe('Unexpected manual correction retained');
  expect(getMaterialRow(initial.materialId)).toEqual(oldRow);
  renameSync(derived, `${derived}-manual-retained`);
  writeFileSync(derived, oldBytes);
  expect((await backfillGlobalMaterials({ parse })).registered).toBe(0);
  expect(readFileSync(derived)).toEqual(oldBytes);
  expect(getMaterialRow(initial.materialId)).toEqual(oldRow);
  expect(parse).not.toHaveBeenCalled();
  expect(readDb(owner.dbPath, (db) => db.prepare('SELECT record FROM entries').all())).toEqual(
    originals,
  );
});

function productionMaterialHandlers() {
  registerMaterialIpc();
  const calls = vi.mocked(ipcMain.handle).mock.calls;
  const importFiles = calls.find(([channel]) => channel === 'materials:import')?.[1];
  const reingest = calls.find(([channel]) => channel === 'materials:reingest')?.[1];
  const remove = calls.find(([channel]) => channel === 'materials:delete')?.[1];
  if (!importFiles || !reingest || !remove)
    throw new Error('production material IPC handlers missing');
  return { importFiles, reingest, remove };
}
function parserOriginals(owner: GlobalMaterialOwnerRuntime) {
  return readDb(owner.dbPath, (db) =>
    db
      .prepare(
        "SELECT record FROM entries WHERE json_extract(record,'$.kind')='closure.global-material-parser-source'",
      )
      .all(),
  ) as { record: string }[];
}
function completedRequests(owner: GlobalMaterialOwnerRuntime): string[] {
  return parserOriginals(owner)
    .map(({ record }) => JSON.parse(record).data.packet.original)
    .filter((original) => owner.readParserPublicationCompletion(original) !== undefined)
    .map((original) => original.locator.requestId);
}
type NativeEntryRow = { record: string };
function allEntries(owner: GlobalMaterialOwnerRuntime): NativeEntryRow[] {
  return readDb(owner.dbPath, (db) =>
    db.prepare('SELECT record FROM entries ORDER BY id').all(),
  ) as NativeEntryRow[];
}
function expectOneCompletionAdded(
  owner: GlobalMaterialOwnerRuntime,
  before: NativeEntryRow[],
  requestId: string,
) {
  const after = allEntries(owner),
    old = new Map(before.map((row) => [JSON.parse(row.record).id, row.record]));
  // Every prior native entry (not merely its count/hash family) is byte-identical.
  expect(
    after.filter((row) => old.has(JSON.parse(row.record).id)).map((row) => row.record),
  ).toEqual(before.map((row) => row.record));
  const added = after.filter((row) => !old.has(JSON.parse(row.record).id));
  expect(added).toHaveLength(1);
  const entry = JSON.parse(added[0].record);
  expect(entry.kind).toBe('closure.global-material-publication-complete');
  expect(entry.data.packet.budget).toBeNull();
  expect(entry.data.packet.completion.originalRequestId).toBe(requestId);
  const original = parserOriginals(owner)
    .map((row) => JSON.parse(row.record).data.packet.original)
    .find((value) => value.locator.requestId === requestId);
  expect(original).toBeDefined();
  expect(owner.readParserPublicationCompletion(original)).toMatchObject({
    entryId: String(entry.id),
    originalRequestId: requestId,
  });
  expect(
    readDb(owner.dbPath, (db) => db.prepare('SELECT count(*) AS n FROM closure_pi_attempts').get()),
  ).toEqual({ n: 0 });
}

it('H-C3 returning to historical raw bytes requires fresh author intake from a fully published different revision', async () => {
  const { owner, home } = await library(),
    ipc = productionMaterialHandlers();
  const importedFile = path.join(home, 'history-return.txt');
  writeFileSync(importedFile, text('revision-A'));
  const imported = await ipc.importFiles(mainFrame().event, {
    scope: 'global',
    absolutePaths: [grantImport(importedFile)],
  });
  expect(imported.failed).toEqual([]);
  expect(imported.imported).toHaveLength(1);
  const materialId = imported.imported[0]?.materialId;
  if (typeof materialId !== 'string') throw new Error('missing initial material');
  const source = path.join(owner.binding.canonicalMaterialsRoot, 'history-return.txt'),
    derived = path.join(owner.binding.canonicalMaterialsRoot, '.derived/history-return.md');
  writeFileSync(source, text('revision-B'));
  expect(await ipc.reingest(mainFrame().event, { materialId })).toMatchObject({ ok: true });
  writeFileSync(source, text('revision-A'));
  expect((await backfillGlobalMaterials()).registered).toBe(0);
  expect(readFileSync(derived, 'utf8')).toContain('revision-B');
  expect(parserOriginals(owner)).toHaveLength(2);
  expect(await ipc.reingest(mainFrame().event, { materialId })).toMatchObject({ ok: true });
  expect(readFileSync(derived, 'utf8')).toContain('revision-A');
  expect(getMaterialRow(materialId)?.sourceByteHash).toBe(hash(text('revision-A')));
  expect(parserOriginals(owner)).toHaveLength(3);
  // Extra same-A intake cannot elect one of the equivalent historical A originals.
  expect(await ipc.reingest(mainFrame().event, { materialId })).toMatchObject({ ok: true });
  expect(parserOriginals(owner)).toHaveLength(4);
  // Repeat the return cycle, then an ordinary same-content reingest once more.
  for (const revision of ['revision-B', 'revision-A', 'revision-A']) {
    writeFileSync(source, text(revision));
    expect(await ipc.reingest(mainFrame().event, { materialId })).toMatchObject({ ok: true });
    expect(readFileSync(derived, 'utf8')).toContain(revision);
    expect(getMaterialRow(materialId)?.sourceByteHash).toBe(hash(text(revision)));
  }
  const originals = parserOriginals(owner),
    completions = completedRequests(owner);
  expect(originals).toHaveLength(7);
  expect(completions).toHaveLength(7);
  expect(new Set(completions)).toEqual(
    new Set(
      originals.map(({ record }) => JSON.parse(record).data.packet.original.locator.requestId),
    ),
  );
  writeFileSync(
    path.join(owner.binding.canonicalMaterialsRoot, 'still-unadmitted.txt'),
    text('control'),
  );
  const admittedCount = originals.length;
  await backfillGlobalMaterials();
  expect(parserOriginals(owner)).toHaveLength(admittedCount);
  expect(
    existsSync(path.join(owner.binding.canonicalMaterialsRoot, '.derived/still-unadmitted.md')),
  ).toBe(false);
});

it('H-R1-1 completed production import preserves manual derived bytes through authorized IPC reingest with coherent native evidence and indexing', async () => {
  const { owner, home } = await library(),
    ipc = productionMaterialHandlers(),
    raw = text('manual-completed-raw');
  const external = path.join(home, 'completed-manual.txt');
  writeFileSync(external, raw);
  const imported = await ipc.importFiles(mainFrame().event, {
    scope: 'global',
    absolutePaths: [grantImport(external)],
  });
  expect(imported.failed).toEqual([]);
  expect(imported.imported).toHaveLength(1);
  const materialId = imported.imported[0]?.materialId;
  if (typeof materialId !== 'string') throw new Error('missing imported material');
  const before = getMaterialRow(materialId),
    firstRequest = completedRequests(owner)[0];
  if (!before || !firstRequest) throw new Error('first publication not complete');
  const derived = path.join(owner.binding.canonicalMaterialsRoot, '.derived/completed-manual.md');
  const manual = readFileSync(derived, 'utf8').replaceAll(
    'manual-completed-raw',
    'manual-preserved-edit',
  );
  writeFileSync(derived, manual);
  const bytes = readFileSync(derived);
  expect(await ipc.reingest(mainFrame().event, { materialId })).toMatchObject({ ok: true });
  expect(readFileSync(derived)).toEqual(bytes);
  const after = getMaterialRow(materialId);
  if (!after) throw new Error('reingest lost material');
  expect(after.contentHash).toBe(before.contentHash);
  expect(after.sourceByteHash).toBe(hash(raw));
  const chunks = getDb()
    .prepare('SELECT body_text FROM closure_craft_entry WHERE craft_id LIKE ? ORDER BY craft_id')
    .all(`mat:${materialId}.ch%`) as { body_text: string }[];
  expect(chunks.length).toBeGreaterThan(0);
  expect(chunks.map((row) => row.body_text).join('\n')).toContain('manual-preserved-edit');
  const completions = completedRequests(owner),
    originals = parserOriginals(owner);
  expect(completions).toHaveLength(2);
  const request = completions.find((value) => value !== firstRequest);
  expect(typeof request).toBe('string');
  expect(originals).toHaveLength(2);
  const recorded = originals
    .map(({ record }) => JSON.parse(record).data.packet)
    .filter((packet) => packet.original.locator.requestId === request);
  expect(recorded).toHaveLength(1);
  expect(recorded[0].budget).toBeNull();
  expect(recorded[0].original.derivedContentProof).toBe(hash(manual));
  expect(recorded[0].original.rawSourceWitness).toBe(hash(raw));
  expect(JSON.parse(recorded[0].original.publication.before.registryRowJson)).toMatchObject({
    material_id: materialId,
    content_hash: before.contentHash,
    source_byte_hash: before.sourceByteHash,
  });
  expect(completedRequests(owner)).toContain(firstRequest);
  expect(recorded[0].original.publication.after.derivedText).toBe(manual);
  expect(
    readDb(owner.dbPath, (db) => db.prepare('SELECT count(*) AS n FROM closure_pi_attempts').get()),
  ).toEqual({ n: 0 });
});

it('H-R1-1 pending same-raw manual reingest refuses later unknown edits in both IPC and actual backfill despite a completed predecessor', async () => {
  const { owner, home } = await library(),
    ipc = productionMaterialHandlers(),
    external = path.join(home, 'same-raw-pending.txt');
  writeFileSync(external, text('same-raw-base'));
  const imported = await ipc.importFiles(mainFrame().event, {
    scope: 'global',
    absolutePaths: [grantImport(external)],
  });
  const materialId = imported.imported[0]?.materialId;
  if (typeof materialId !== 'string') throw new Error('missing imported material');
  const derived = path.join(owner.binding.canonicalMaterialsRoot, '.derived/same-raw-pending.md');
  const firstRequest = completedRequests(owner)[0],
    oldRow = getMaterialRow(materialId);
  const acceptedManual = readFileSync(derived, 'utf8').replaceAll(
    'same-raw-base',
    'accepted-manual',
  );
  writeFileSync(derived, acceptedManual);
  getDb().exec(`CREATE TEMP TRIGGER fail_same_raw_registry BEFORE UPDATE OF content_hash ON closure_material
    WHEN OLD.material_id='${materialId}' BEGIN SELECT RAISE(ABORT,'same-raw-registry-interrupted'); END`);
  try {
    expect(await ipc.reingest(mainFrame().event, { materialId })).toMatchObject({
      ok: false,
      error: 'operation-failed',
    });
  } finally {
    getDb().exec('DROP TRIGGER fail_same_raw_registry');
  }
  expect(parserOriginals(owner)).toHaveLength(2);
  expect(completedRequests(owner)).toEqual([firstRequest]);
  expect(getMaterialRow(materialId)).toEqual(oldRow);
  const unknown = acceptedManual.replaceAll('accepted-manual', 'unknown-later-edit');
  writeFileSync(derived, unknown);
  const originals = parserOriginals(owner),
    chunks = getDb()
      .prepare('SELECT * FROM closure_craft_entry WHERE craft_id LIKE ? ORDER BY craft_id')
      .all(`mat:${materialId}.ch%`);
  expect(await ipc.reingest(mainFrame().event, { materialId })).toMatchObject({
    ok: false,
    error: 'operation-failed',
  });
  const parse = vi.fn(async () => {
    throw new Error('pending refusal must precede parser');
  });
  expect((await backfillGlobalMaterials({ parse })).registered).toBe(0);
  expect(parse).not.toHaveBeenCalled();
  expect(readFileSync(derived, 'utf8')).toBe(unknown);
  expect(getMaterialRow(materialId)).toEqual(oldRow);
  expect(completedRequests(owner)).toEqual([firstRequest]);
  expect(
    getDb()
      .prepare('SELECT * FROM closure_craft_entry WHERE craft_id LIKE ? ORDER BY craft_id')
      .all(`mat:${materialId}.ch%`),
  ).toEqual(chunks);
  expect(parserOriginals(owner)).toEqual(originals);
  // Restoring the exact committed after bytes finishes its existing publication,
  // with no parser/native admission or overwrite of those already-present bytes.
  const beforeRecovery = allEntries(owner),
    pending = owner
      .readRetainedParserOriginals('same-raw-pending.txt')
      .find((original) => !owner.readParserPublicationCompletion(original));
  if (!pending) throw new Error('missing same-raw original');
  writeFileSync(derived, acceptedManual);
  expect((await backfillGlobalMaterials({ parse })).registered).toBe(1);
  expect(parse).not.toHaveBeenCalled();
  expect(readFileSync(derived, 'utf8')).toBe(acceptedManual);
  expect(completedRequests(owner)).toHaveLength(2);
  expect(completedRequests(owner)).toContain(firstRequest);
  expect(parserOriginals(owner)).toEqual(originals);
  expectOneCompletionAdded(owner, beforeRecovery, pending.locator.requestId);
  const recovered = allEntries(owner);
  await backfillGlobalMaterials({ parse });
  expect(allEntries(owner)).toEqual(recovered);
  expect(parse).not.toHaveBeenCalled();
});

it('H-R1-1 registry upgrade adds only an unproved nullable completion link and qualified reconciliation restores it without new native history', async () => {
  const { owner } = await library(),
    registered = await register(owner, 'completion-upgrade.txt', text('upgrade'));
  if (!registered.materialId) throw new Error('missing upgrade material');
  const requests = completedRequests(owner),
    before = getMaterialRow(registered.materialId),
    originals = allEntries(owner);
  getDb().exec('ALTER TABLE closure_material DROP COLUMN native_publication_request_id');
  closeDb();
  expect(getMaterialRow(registered.materialId)).toEqual(before);
  expect(
    (
      getDb()
        .prepare(
          'SELECT native_publication_request_id AS marker FROM closure_material WHERE material_id=?',
        )
        .get(registered.materialId) as { marker: null }
    ).marker,
  ).toBeNull();
  expect(completedRequests(owner)).toEqual(requests);
  const parse = vi.fn(async () => {
    throw new Error('completed after image does not need parsing');
  });
  await backfillGlobalMaterials({ parse });
  expect(completedRequests(owner)).toEqual(requests);
  expect(parse).not.toHaveBeenCalled();
  expect(allEntries(owner)).toEqual(originals);
});

it('H-R3-1 real pending admission cannot be completed by pending nonexistent foreign or mismatched projected pointers', async () => {
  const { owner, home } = await library(),
    ipc = productionMaterialHandlers(),
    external = path.join(home, 'pointer-pending.txt');
  writeFileSync(external, text('same-raw-pointer'));
  const imported = await ipc.importFiles(mainFrame().event, {
    scope: 'global',
    absolutePaths: [grantImport(external)],
  });
  const materialId = imported.imported[0]?.materialId;
  if (typeof materialId !== 'string') throw new Error('missing imported material');
  const first = completedRequests(owner)[0];
  const foreign = await register(owner, 'foreign-pointer.txt', text('foreign'));
  if (!foreign.materialId) throw new Error('missing foreign material');
  const foreignRequest =
    owner.readRetainedParserOriginals('foreign-pointer.txt')[0].locator.requestId;
  const derived = path.join(owner.binding.canonicalMaterialsRoot, '.derived/pointer-pending.md');
  const accepted = readFileSync(derived, 'utf8').replaceAll(
    'same-raw-pointer',
    'accepted-pointer-manual',
  );
  writeFileSync(derived, accepted);
  getDb().exec(`CREATE TEMP TRIGGER fail_pointer_pending BEFORE UPDATE OF content_hash ON closure_material
    WHEN OLD.material_id='${materialId}' BEGIN SELECT RAISE(ABORT,'pending-pointer-interruption'); END`);
  try {
    expect(await ipc.reingest(mainFrame().event, { materialId })).toMatchObject({
      ok: false,
      error: 'operation-failed',
    });
  } finally {
    getDb().exec('DROP TRIGGER fail_pointer_pending');
  }
  const pending = owner
    .readRetainedParserOriginals('pointer-pending.txt')
    .find((original) => !owner.readParserPublicationCompletion(original));
  if (!pending) throw new Error('missing actual pending native original');
  const nativeBefore = allEntries(owner),
    admissions = parserOriginals(owner);
  const unknown = accepted.replaceAll('accepted-pointer-manual', 'unknown-pointer-edit');
  writeFileSync(derived, unknown);
  const chunks = getDb()
    .prepare('SELECT * FROM closure_craft_entry WHERE craft_id LIKE ? ORDER BY craft_id')
    .all(`mat:${materialId}.ch%`);
  const parse = vi.fn(async () => {
    throw new Error('pending refusal must precede parsing');
  });
  for (const pointer of [
    pending.locator.requestId,
    'nonexistent-native-request',
    foreignRequest,
    first,
  ]) {
    getDb()
      .prepare('UPDATE closure_material SET native_publication_request_id=? WHERE material_id=?')
      .run(pointer, materialId);
    const rowBefore = getDb()
      .prepare('SELECT * FROM closure_material WHERE material_id=?')
      .get(materialId);
    expect(await ipc.reingest(mainFrame().event, { materialId })).toMatchObject({
      ok: false,
      error: 'operation-failed',
    });
    expect((await backfillGlobalMaterials({ parse })).registered).toBe(0);
    expect(readFileSync(derived, 'utf8')).toBe(unknown);
    expect(
      getDb().prepare('SELECT * FROM closure_material WHERE material_id=?').get(materialId),
    ).toEqual(rowBefore);
    expect(
      getDb()
        .prepare('SELECT * FROM closure_craft_entry WHERE craft_id LIKE ? ORDER BY craft_id')
        .all(`mat:${materialId}.ch%`),
    ).toEqual(chunks);
    expect(allEntries(owner)).toEqual(nativeBefore);
    expect(parserOriginals(owner)).toEqual(admissions);
    expect(owner.readParserPublicationCompletion(pending)).toBeUndefined();
  }
  expect(parse).not.toHaveBeenCalled();
});

it('H-R3-2 actual IPC import delete and different-byte same-basename import retains native terminal truth', async () => {
  const { owner, home } = await library(),
    ipc = productionMaterialHandlers(),
    external = path.join(home, 'delete-return.txt');
  writeFileSync(external, text('deleted-A'));
  const first = await ipc.importFiles(mainFrame().event, {
    scope: 'global',
    absolutePaths: [grantImport(external)],
  });
  const materialId = first.imported[0]?.materialId;
  if (typeof materialId !== 'string') throw new Error('missing first material');
  const original = owner.readRetainedParserOriginals('delete-return.txt')[0],
    terminal = owner.readParserPublicationCompletion(original),
    before = allEntries(owner);
  expect(terminal).toBeDefined();
  expect(await ipc.remove(mainFrame().event, { materialId })).toMatchObject({
    ok: true,
    removedSourceFile: true,
    removedDerivedFile: true,
  });
  expect(getMaterialRow(materialId)).toBeNull();
  expect(existsSync(path.join(owner.binding.canonicalMaterialsRoot, 'delete-return.txt'))).toBe(
    false,
  );
  expect(
    existsSync(path.join(owner.binding.canonicalMaterialsRoot, '.derived/delete-return.md')),
  ).toBe(false);
  expect(owner.readParserPublicationCompletion(original)).toEqual(terminal);
  expect(allEntries(owner)).toEqual(before);
  writeFileSync(external, text('imported-B'));
  const second = await ipc.importFiles(mainFrame().event, {
    scope: 'global',
    absolutePaths: [grantImport(external)],
  });
  expect(second.failed).toEqual([]);
  expect(second.imported).toHaveLength(1);
  expect(second.imported[0]?.materialId).toBe(materialId);
  expect(getMaterialRow(materialId)?.provenance.sourcePath).toBe('delete-return.txt');
  expect(getMaterialRow(materialId)?.sourceByteHash).toBe(hash(text('imported-B')));
  expect(
    readFileSync(
      path.join(owner.binding.canonicalMaterialsRoot, '.derived/delete-return.md'),
      'utf8',
    ),
  ).toContain('imported-B');
  expect(parserOriginals(owner)).toHaveLength(2);
  expect(completedRequests(owner)).toHaveLength(2);
  expect(allEntries(owner).slice(0, before.length)).toEqual(before);
  const chunks = getDb()
    .prepare('SELECT body_text FROM closure_craft_entry WHERE craft_id LIKE ?')
    .all(`mat:${materialId}.ch%`) as { body_text: string }[];
  expect(chunks.map((row) => row.body_text).join(' ')).toContain('imported-B');
});

it('H-R3-2 completed delete-pending compensation preserves native completion for same-path new intake', async () => {
  const { owner, home } = await library(),
    ipc = productionMaterialHandlers(),
    external = path.join(home, 'compensated-return.txt');
  writeFileSync(external, text('compensated-A'));
  const imported = await ipc.importFiles(mainFrame().event, {
    scope: 'global',
    absolutePaths: [grantImport(external)],
  });
  const materialId = imported.imported[0]?.materialId;
  if (typeof materialId !== 'string') throw new Error('missing compensation material');
  const original = owner.readRetainedParserOriginals('compensated-return.txt')[0],
    terminal = owner.readParserPublicationCompletion(original);
  const sourceFile = path.join(owner.binding.canonicalMaterialsRoot, 'compensated-return.txt');
  rmSync(sourceFile);
  mkdirSync(sourceFile); // Real unqualified obstruction, not an unlink mock.
  expect(await ipc.remove(mainFrame().event, { materialId })).toMatchObject({
    ok: true,
    removedSourceFile: false,
  });
  expect(getMaterialRow(materialId)?.status).toBe('delete-pending');
  expect(owner.readParserPublicationCompletion(original)).toEqual(terminal);
  rmdirSync(sourceFile);
  const parse = vi.fn(async () => {
    throw new Error('compensation cannot parse');
  });
  await backfillGlobalMaterials({ parse });
  expect(getMaterialRow(materialId)).toBeNull();
  expect(parse).not.toHaveBeenCalled();
  writeFileSync(external, text('compensated-B'));
  const second = await ipc.importFiles(mainFrame().event, {
    scope: 'global',
    absolutePaths: [grantImport(external)],
  });
  expect(second.failed).toEqual([]);
  expect(second.imported[0]?.materialId).toBe(materialId);
  expect(getMaterialRow(materialId)?.sourceByteHash).toBe(hash(text('compensated-B')));
  expect(owner.readParserPublicationCompletion(original)).toEqual(terminal);
  expect(completedRequests(owner)).toHaveLength(2);
});

it('H-R3-2 deletion of a projection cannot erase a genuinely pending native replacement', async () => {
  const { owner, home } = await library(),
    ipc = productionMaterialHandlers(),
    external = path.join(home, 'pending-delete.txt');
  writeFileSync(external, text('pending-delete-A'));
  const imported = await ipc.importFiles(mainFrame().event, {
    scope: 'global',
    absolutePaths: [grantImport(external)],
  });
  const materialId = imported.imported[0]?.materialId;
  if (typeof materialId !== 'string') throw new Error('missing pending-delete material');
  writeFileSync(
    path.join(owner.binding.canonicalMaterialsRoot, 'pending-delete.txt'),
    text('pending-delete-B'),
  );
  const publish = vi.spyOn(atomic, 'atomicWriteFileSync').mockImplementationOnce(() => {
    throw new Error('before-derived-stop');
  });
  expect(await ipc.reingest(mainFrame().event, { materialId })).toMatchObject({
    ok: false,
    error: 'operation-failed',
  });
  publish.mockRestore();
  const pending = owner
    .readRetainedParserOriginals('pending-delete.txt')
    .find((original) => !owner.readParserPublicationCompletion(original));
  if (!pending) throw new Error('missing pending replacement');
  expect(await ipc.remove(mainFrame().event, { materialId })).toMatchObject({
    ok: true,
    removedSourceFile: true,
    removedDerivedFile: true,
  });
  expect(getMaterialRow(materialId)).toBeNull();
  const before = allEntries(owner);
  writeFileSync(external, text('unknown-delete-C'));
  const next = await ipc.importFiles(mainFrame().event, {
    scope: 'global',
    absolutePaths: [grantImport(external)],
  });
  expect(next.imported).toEqual([]);
  expect(next.failed).toHaveLength(1);
  expect(owner.readParserPublicationCompletion(pending)).toBeUndefined();
  expect(allEntries(owner)).toEqual(before);
  expect(getMaterialRow(materialId)).toBeNull();
  expect(
    existsSync(path.join(owner.binding.canonicalMaterialsRoot, '.derived/pending-delete.md')),
  ).toBe(false);
});

it.each(['before-native-write', 'after-native-commit'] as const)(
  'H-R3 completion %s interruption restarts without parser replay and retains exactly one terminal fact',
  async (boundary) => {
    const actualWriter = authorWrites.createNativeAuthorActionWriter;
    let interrupted = false;
    const hook = vi
      .spyOn(authorWrites, 'createNativeAuthorActionWriter')
      .mockImplementation((options) => {
        const writer = actualWriter(options);
        return {
          ...writer,
          write: async (input, context) => {
            if (input.purpose !== 'global-material-publication-complete' || interrupted)
              return writer.write(input, context);
            interrupted = true;
            if (boundary === 'before-native-write') throw new Error('completion-boundary-stop');
            await writer.write(input, context);
            throw new Error('completion-boundary-stop');
          },
        };
      });
    const { owner, home, roots } = await library(),
      ipc = productionMaterialHandlers(),
      external = path.join(home, 'completion-restart.txt');
    writeFileSync(external, text('restart-publication'));
    const imported = await ipc.importFiles(mainFrame().event, {
      scope: 'global',
      absolutePaths: [grantImport(external)],
    });
    expect(imported.imported).toEqual([]);
    expect(imported.failed).toHaveLength(1);
    const originals = parserOriginals(owner);
    expect(originals).toHaveLength(1);
    const original = JSON.parse(originals[0].record).data.packet.original;
    expect(getMaterialRow(original.publication.after.material.materialId)?.sourceByteHash).toBe(
      hash(text('restart-publication')),
    );
    const before = allEntries(owner),
      terminal = owner.readParserPublicationCompletion(original);
    expect(terminal === undefined).toBe(boundary === 'before-native-write');
    await owner.closeForMaintenance();
    hook.mockRestore();
    const reopened = await openGlobalMaterialOwner(owner.binding, { roots });
    owners.push(reopened);
    bindGlobalMaterialOwner(reopened);
    const parse = vi.fn(async () => {
      throw new Error('native pending completion cannot rerun parsing');
    });
    await backfillGlobalMaterials({ parse });
    expect(parse).not.toHaveBeenCalled();
    expect(parserOriginals(reopened)).toEqual(originals);
    if (boundary === 'before-native-write')
      expectOneCompletionAdded(reopened, before, original.locator.requestId);
    else expect(allEntries(reopened)).toEqual(before);
    expect(reopened.readParserPublicationCompletion(original)).toBeDefined();
    const after = allEntries(reopened);
    await backfillGlobalMaterials({ parse });
    expect(allEntries(reopened)).toEqual(after);
    expect(parserOriginals(reopened)).toEqual(originals);
    expect(parse).not.toHaveBeenCalled();
  },
);

it('H-R4-V1 raw-qualified completed B rebuilds lost projections after A then B without parser or native history changes', async () => {
  const { owner, home } = await library(),
    ipc = productionMaterialHandlers(),
    external = path.join(home, 'raw-qualified-rebuild.txt');
  writeFileSync(external, text('rebuild-A'));
  const imported = await ipc.importFiles(mainFrame().event, {
    scope: 'global',
    absolutePaths: [grantImport(external)],
  });
  expect(imported.failed).toEqual([]);
  expect(imported.imported).toHaveLength(1);
  const materialId = imported.imported[0]?.materialId;
  if (typeof materialId !== 'string') throw new Error('missing rebuild material');
  const sourceFile = path.join(owner.binding.canonicalMaterialsRoot, 'raw-qualified-rebuild.txt');
  const derived = path.join(
    owner.binding.canonicalMaterialsRoot,
    '.derived/raw-qualified-rebuild.md',
  );
  writeFileSync(sourceFile, text('rebuild-B'));
  expect(await ipc.reingest(mainFrame().event, { materialId })).toMatchObject({ ok: true });
  const originals = owner.readRetainedParserOriginals('raw-qualified-rebuild.txt');
  expect(originals).toHaveLength(2);
  expect(originals.map((original) => owner.readParserPublicationCompletion(original))).toEqual([
    expect.objectContaining({ kind: 'global-material-publication-completion' }),
    expect.objectContaining({ kind: 'global-material-publication-completion' }),
  ]);
  const raw = readFileSync(sourceFile),
    derivedB = readFileSync(derived),
    materialB = getMaterialRow(materialId),
    native = allEntries(owner);
  const chunksB = getDb()
    .prepare(
      'SELECT craft_id,body_text FROM closure_craft_entry WHERE craft_id LIKE ? ORDER BY craft_id',
    )
    .all(`mat:${materialId}.ch%`);
  expect(chunksB.length).toBeGreaterThan(0);
  deleteMaterialRows(materialId);
  rmSync(derived);
  expect(getMaterialRow(materialId)).toBeNull();
  expect(existsSync(derived)).toBe(false);
  expect(readFileSync(sourceFile)).toEqual(raw);
  const parse = vi.fn(async () => {
    throw new Error('completed recovery cannot parse');
  });
  const generateText = vi.fn(async () => {
    throw new Error('completed recovery cannot use model work');
  });
  expect((await backfillGlobalMaterials({ parse, generateText })).registered).toBe(1);
  expect(readFileSync(sourceFile)).toEqual(raw);
  expect(readFileSync(derived)).toEqual(derivedB);
  expect(getMaterialRow(materialId)).toEqual(materialB);
  expect(
    getDb()
      .prepare(
        'SELECT craft_id,body_text FROM closure_craft_entry WHERE craft_id LIKE ? ORDER BY craft_id',
      )
      .all(`mat:${materialId}.ch%`),
  ).toEqual(chunksB);
  expect(allEntries(owner)).toEqual(native);
  expect(parse).not.toHaveBeenCalled();
  expect(generateText).not.toHaveBeenCalled();
  const restored = readGlobalMaterialPublication(
    materialId,
    derived,
    owner.binding.canonicalMaterialsRoot,
  );
  await backfillGlobalMaterials({ parse, generateText });
  expect(
    readGlobalMaterialPublication(materialId, derived, owner.binding.canonicalMaterialsRoot),
  ).toEqual(restored);
  expect(allEntries(owner)).toEqual(native);
  expect(parse).not.toHaveBeenCalled();
  expect(generateText).not.toHaveBeenCalled();
  expect(
    readDb(owner.dbPath, (db) => db.prepare('SELECT count(*) AS n FROM closure_pi_attempts').get()),
  ).toEqual({ n: 0 });
});

it('H-R4-V1 multiple completed B originals remain ambiguous after raw filtering excludes A', async () => {
  const { owner, home } = await library(),
    ipc = productionMaterialHandlers(),
    external = path.join(home, 'ambiguous-raw-rebuild.txt');
  writeFileSync(external, text('ambiguous-A'));
  const imported = await ipc.importFiles(mainFrame().event, {
    scope: 'global',
    absolutePaths: [grantImport(external)],
  });
  const materialId = imported.imported[0]?.materialId;
  if (typeof materialId !== 'string') throw new Error('missing ambiguous material');
  const sourceFile = path.join(owner.binding.canonicalMaterialsRoot, 'ambiguous-raw-rebuild.txt');
  const derived = path.join(
    owner.binding.canonicalMaterialsRoot,
    '.derived/ambiguous-raw-rebuild.md',
  );
  writeFileSync(sourceFile, text('ambiguous-B'));
  expect(await ipc.reingest(mainFrame().event, { materialId })).toMatchObject({ ok: true });
  expect(await ipc.reingest(mainFrame().event, { materialId })).toMatchObject({ ok: true });
  const originals = owner.readRetainedParserOriginals('ambiguous-raw-rebuild.txt');
  expect(originals).toHaveLength(3);
  expect(
    originals.filter((original) => original.rawSourceWitness === hash(text('ambiguous-B'))),
  ).toHaveLength(2);
  for (const original of originals)
    expect(owner.readParserPublicationCompletion(original)).toBeDefined();
  const raw = readFileSync(sourceFile),
    native = allEntries(owner);
  deleteMaterialRows(materialId);
  rmSync(derived);
  const parse = vi.fn(async () => {
    throw new Error('ambiguous recovery cannot parse');
  });
  const generateText = vi.fn(async () => {
    throw new Error('ambiguous recovery cannot use model work');
  });
  expect((await backfillGlobalMaterials({ parse, generateText })).registered).toBe(0);
  await expect(
    registerMaterial({ scope: 'global' }, 'ambiguous-raw-rebuild.txt', { parse, generateText }),
  ).rejects.toThrow('global-material-source-original-ambiguous');
  expect(getMaterialRow(materialId)).toBeNull();
  expect(existsSync(derived)).toBe(false);
  expect(readFileSync(sourceFile)).toEqual(raw);
  expect(
    getDb()
      .prepare('SELECT * FROM closure_craft_entry WHERE craft_id LIKE ?')
      .all(`mat:${materialId}.ch%`),
  ).toEqual([]);
  expect(allEntries(owner)).toEqual(native);
  expect(parse).not.toHaveBeenCalled();
  expect(generateText).not.toHaveBeenCalled();
});

it.each(['missing', 'matching'] as const)(
  'H-R4-V2 genuine native legacy original with %s projections refuses background and explicit recovery before effects',
  async (projection) => {
    const { owner } = await library(),
      rel = 'legacy-publication-evidence.txt';
    const registered = await register(owner, rel, text('legacy-retained'));
    if (!registered.materialId) throw new Error('missing retained fixture');
    const materialId = registered.materialId,
      material = getMaterialRow(materialId);
    if (!material) throw new Error('missing retained material');
    const sourceFile = path.join(owner.binding.canonicalMaterialsRoot, rel);
    const derived = path.join(
      owner.binding.canonicalMaterialsRoot,
      '.derived/legacy-publication-evidence.md',
    );
    const raw = readFileSync(sourceFile),
      derivedText = readFileSync(derived, 'utf8');
    // A real historical-compatible admission, through the existing owner/authority/
    // writer, deliberately has no intended publication payload. No forged receipt.
    const capture = owner.captureAuthorizationForMainFrame(mainFrame().event);
    const original = owner.captureParserOriginal({
      sourcePath: rel,
      registeredMaterialRevision: material.contentHash,
      rawSourceWitness: hash(raw),
      derivedContentProof: hash(derivedText.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')),
    });
    const admission = await owner.parserSourceAdmission(capture, original, () => {
      expect(readFileSync(sourceFile)).toEqual(raw);
    });
    expect(original.publication).toBeUndefined();
    expect(admission.kind).toBe('global-material-parser-source-admission');
    expect(owner.readRetainedParserOriginals(rel)).toContainEqual(original);
    expect(owner.readParserPublicationCompletion(original)).toBeUndefined();
    if (projection === 'missing') {
      deleteMaterialRows(materialId);
      rmSync(derived);
    }
    const snapshot = () => ({
      raw: readFileSync(sourceFile),
      projection: readGlobalMaterialPublication(
        materialId,
        derived,
        owner.binding.canonicalMaterialsRoot,
      ),
      index: getDb()
        .prepare('SELECT * FROM closure_craft_entry WHERE craft_id LIKE ? ORDER BY craft_id')
        .all(`mat:${materialId}.ch%`),
      native: allEntries(owner),
    });
    const before = snapshot();
    const parse = vi.fn(async () => {
      throw new Error('legacy evidence refusal must precede parsing');
    });
    const generateText = vi.fn(async () => {
      throw new Error('legacy evidence refusal must precede model work');
    });
    const write = vi.spyOn(atomic, 'atomicWriteFileSync'),
      complete = vi.spyOn(owner, 'completeParserPublication');
    const reconcile = vi.spyOn(owner, 'reconcileParserSource'),
      admit = vi.spyOn(owner, 'parserSourceAdmission');
    expect((await backfillGlobalMaterials({ parse, generateText })).registered).toBe(0);
    expect(snapshot()).toEqual(before);
    await expect(
      registerMaterial({ scope: 'global' }, rel, {
        parse,
        generateText,
        globalCapture: owner.captureAuthorizationForMainFrame(mainFrame().event),
      }),
    ).rejects.toThrow('global-material-publication-evidence-required');
    expect(snapshot()).toEqual(before);
    expect(owner.readParserPublicationCompletion(original)).toBeUndefined();
    expect(parse).not.toHaveBeenCalled();
    expect(generateText).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
    expect(reconcile).not.toHaveBeenCalled();
    expect(admit).not.toHaveBeenCalled();
    expect(
      readDb(owner.dbPath, (db) =>
        db.prepare('SELECT count(*) AS n FROM closure_pi_attempts').get(),
      ),
    ).toEqual({ n: 0 });
  },
);

const malformedSubtitle = 'not a subtitle: no cue or timestamp';
function validRetrySubtitle(): string {
  return ['一', '二', '三']
    .map(
      (n, i) => `${i + 1}\n00:0${i}:00,000 --> 00:0${i}:10,000\n第${n}章 重摄取${i}与真实字幕线索`,
    )
    .join('\n\n');
}
function localEntries(owner: GlobalMaterialOwnerRuntime) {
  return allEntries(owner).filter(
    (row) => JSON.parse(row.record).kind === 'closure.global-material-local-outcome',
  );
}
function expectLocalTerminalOnly(
  owner: GlobalMaterialOwnerRuntime,
  before: NativeEntryRow[],
  requestId: string,
) {
  const after = allEntries(owner),
    old = new Set(before.map((row) => JSON.parse(row.record).id));
  expect(after.filter((row) => old.has(JSON.parse(row.record).id))).toEqual(before);
  const added = after.filter((row) => !old.has(JSON.parse(row.record).id));
  expect(added).toHaveLength(1);
  const entry = JSON.parse(added[0].record);
  expect(entry.kind).toBe('closure.global-material-local-outcome');
  expect(entry.data.packet).toMatchObject({
    budget: null,
    localOutcomeStage: 'published',
    localOutcome: { requestId },
  });
  expect(
    readDb(owner.dbPath, (db) => db.prepare('SELECT count(*) AS n FROM closure_pi_attempts').get()),
  ).toEqual({ n: 0 });
}

it('R6 background discovery of a malformed source has no first author grant and no failure publication', async () => {
  const { owner } = await library(),
    rel = 'unadmitted-bad.srt';
  writeFileSync(path.join(owner.binding.canonicalMaterialsRoot, rel), malformedSubtitle);
  const parse = vi.fn(async () => {
    throw new Error('background first intake cannot parse');
  });
  expect((await backfillGlobalMaterials({ parse })).registered).toBe(0);
  expect(parse).not.toHaveBeenCalled();
  expect(getMaterialRow(materialIdFor('global', rel))).toBeNull();
  expect(allEntries(owner)).toEqual([]);
  expect(owner.readLocalFailures(rel)).toEqual([]);
});

it('R6 real author IPC imports malformed SRT visibly, refresh retains known failure, and reingest repairs the same material ID', async () => {
  const { owner, home } = await library(),
    ipc = productionMaterialHandlers(),
    external = path.join(home, 'RootMaterialRetry.srt');
  const notify = vi.spyOn(materialNotify, 'sendMaterialChanged');
  writeFileSync(external, malformedSubtitle);
  const result = await ipc.importFiles(mainFrame().event, {
    scope: 'global',
    absolutePaths: [grantImport(external)],
  });
  expect(result.imported).toEqual([]);
  expect(result.failed).toHaveLength(1);
  const outcomes = owner.readLocalFailures('RootMaterialRetry.srt');
  expect(outcomes).toHaveLength(1);
  const failure = outcomes[0],
    id = failure.after.materialId;
  expect(failure).toMatchObject({
    kind: 'known-local-parser-failure',
    reason: 'parse-failed',
    budget: null,
    consumedSourceByteHash: hash(malformedSubtitle),
  });
  expect(failure).not.toHaveProperty('registeredMaterialRevision');
  expect(failure).not.toHaveProperty('rawSourceWitness');
  expect(getMaterialRow(id)).toMatchObject({
    status: 'failed',
    sourceByteHash: hash(malformedSubtitle),
  });
  expect(notify).toHaveBeenCalledWith(
    expect.objectContaining({ materialId: id, reason: 'imported' }),
  );
  expect(owner.readLocalFailureReceipt(failure, 'intent')).toBeDefined();
  expect(owner.readLocalFailureReceipt(failure, 'published')).toBeDefined();
  const native = allEntries(owner),
    row = getMaterialRow(id),
    parse = vi.fn(async () => {
      throw new Error('unchanged failure must not parse');
    });
  const report = await backfillGlobalMaterials({ parse });
  expect(report.skipped).toBe(1);
  expect(parse).not.toHaveBeenCalled();
  expect(getMaterialRow(id)).toEqual(row);
  expect(allEntries(owner)).toEqual(native);
  expect(parserOriginals(owner)).toEqual([]);
  deleteMaterialRows(id);
  expect(getMaterialRow(id)).toBeNull();
  await backfillGlobalMaterials({ parse });
  expect(getMaterialRow(id)).toEqual(row);
  expect(allEntries(owner)).toEqual(native);
  expect(parse).not.toHaveBeenCalled();
  const copied = path.join(owner.binding.canonicalMaterialsRoot, 'RootMaterialRetry.srt');
  writeFileSync(copied, validRetrySubtitle());
  expect(await ipc.reingest(mainFrame().event, { materialId: id })).toMatchObject({
    ok: true,
    materialId: id,
  });
  const ready = getMaterialRow(id);
  expect(ready?.status).toBe('ready');
  expect(ready?.chapters).toHaveLength(3);
  expect(
    getDb().prepare("SELECT material_id FROM closure_material WHERE scope='global'").all(),
  ).toEqual([{ material_id: id }]);
  expect(localEntries(owner)).toEqual(
    native.filter((row) => JSON.parse(row.record).kind === 'closure.global-material-local-outcome'),
  );
  expect(parserOriginals(owner)).toHaveLength(1);
  expect(completedRequests(owner)).toHaveLength(1);
  expect(notify).toHaveBeenCalledWith(
    expect.objectContaining({ materialId: id, reason: 'reingested' }),
  );
  expect(
    readDb(owner.dbPath, (db) => db.prepare('SELECT count(*) AS n FROM closure_pi_attempts').get()),
  ).toEqual({ n: 0 });
});

it('R6 pre-read oversized author intake and real IPC retry persist stat-only failure without opening raw bytes', async () => {
  const { owner } = await library(),
    rel = 'oversized.txt',
    file = path.join(owner.binding.canonicalMaterialsRoot, rel);
  writeFileSync(file, 'sparse');
  truncateSync(file, MATERIAL_MAX_FILE_BYTES + 1);
  state.forbidSourceRead = file;
  state.blockedReads = 0;
  const parse = vi.fn(async () => {
    throw new Error('pre-read too-large cannot parse');
  });
  const result = await registerMaterial({ scope: 'global' }, rel, {
    globalCapture: owner.captureAuthorizationForMainFrame(mainFrame().event),
    parse,
  });
  expect(result).toMatchObject({
    outcome: 'rejected',
    reason: 'too-large',
    materialId: materialIdFor('global', rel),
  });
  const failure = owner.readLocalFailures(rel)[0];
  expect(failure.source.sizeBytes).toBe(MATERIAL_MAX_FILE_BYTES + 1);
  expect(failure.consumedSourceByteHash).toBeUndefined();
  expect(failure.after.sourceByteHash).toBeUndefined();
  expect(failure.after.quality.failureBackoff).toMatchObject({
    reason: 'too-large',
    sourceSizeBytes: MATERIAL_MAX_FILE_BYTES + 1,
    limitBytes: MATERIAL_MAX_FILE_BYTES,
  });
  expect(failure).not.toHaveProperty('registeredMaterialRevision');
  expect(failure).not.toHaveProperty('rawSourceWitness');
  const ipc = productionMaterialHandlers();
  expect(
    await ipc.reingest(mainFrame().event, { materialId: failure.after.materialId }),
  ).toMatchObject({ ok: false, error: 'operation-failed' });
  const native = allEntries(owner);
  expect((await backfillGlobalMaterials({ parse })).skipped).toBe(1);
  expect(allEntries(owner)).toEqual(native);
  expect(state.blockedReads).toBe(0);
  expect(parse).not.toHaveBeenCalled();
  expect(parserOriginals(owner)).toEqual([]);
});

it.each(['before-row', 'before-terminal'] as const)(
  'R6 actual failure publication interruption %s restarts through backfill without new intake or parser',
  async (boundary) => {
    const actualWriter = authorWrites.createNativeAuthorActionWriter;
    const hook = vi
      .spyOn(authorWrites, 'createNativeAuthorActionWriter')
      .mockImplementation((options) => {
        const writer = actualWriter(options);
        return {
          ...writer,
          write: async (input, context) => {
            if (
              boundary === 'before-terminal' &&
              input.purpose === 'global-material-local-outcome' &&
              isPlainObject(input.artifact) &&
              isPlainObject(input.artifact.packet) &&
              input.artifact.packet.localOutcomeStage === 'published'
            )
              throw new Error('known-failure-terminal-interruption');
            return writer.write(input, context);
          },
        };
      });
    const { owner, home, roots } = await library(),
      rel = 'failure-restart.srt',
      external = path.join(home, rel),
      id = materialIdFor('global', rel),
      ipc = productionMaterialHandlers();
    writeFileSync(external, malformedSubtitle);
    if (boundary === 'before-row')
      getDb().exec(
        `CREATE TEMP TRIGGER fail_local_projection BEFORE INSERT ON closure_material WHEN NEW.material_id='${id}' BEGIN SELECT RAISE(ABORT,'known-failure-row-interruption'); END`,
      );
    const imported = await ipc.importFiles(mainFrame().event, {
      scope: 'global',
      absolutePaths: [grantImport(external)],
    });
    expect(imported.failed).toHaveLength(1);
    if (boundary === 'before-row') getDb().exec('DROP TRIGGER fail_local_projection');
    const failure = owner.readLocalFailures(rel)[0];
    expect(failure).toBeDefined();
    expect(owner.readLocalFailureReceipt(failure, 'intent')).toBeDefined();
    expect(owner.readLocalFailureReceipt(failure, 'published')).toBeUndefined();
    expect(getMaterialRow(id) === null).toBe(boundary === 'before-row');
    const native = allEntries(owner);
    await owner.closeForMaintenance();
    hook.mockRestore();
    const reopened = await openGlobalMaterialOwner(owner.binding, { roots });
    owners.push(reopened);
    bindGlobalMaterialOwner(reopened);
    const parse = vi.fn(async () => {
      throw new Error('accepted local failure must not parse');
    });
    await backfillGlobalMaterials({ parse });
    expect(getMaterialRow(id)?.status).toBe('failed');
    expect(parse).not.toHaveBeenCalled();
    expectLocalTerminalOnly(reopened, native, failure.requestId);
    expect(reopened.readLocalFailureReceipt(failure, 'published')).toBeDefined();
    const completed = allEntries(reopened);
    await backfillGlobalMaterials({ parse });
    expect(allEntries(reopened)).toEqual(completed);
    expect(parse).not.toHaveBeenCalled();
  },
);

it('R6 a pending known failure refuses physical replacement and preserves its native intent and unknown state', async () => {
  const { owner } = await library(),
    rel = 'pending-failure.srt',
    file = path.join(owner.binding.canonicalMaterialsRoot, rel),
    id = materialIdFor('global', rel);
  writeFileSync(file, malformedSubtitle);
  getDb().exec(
    `CREATE TEMP TRIGGER fail_local_pending BEFORE INSERT ON closure_material WHEN NEW.material_id='${id}' BEGIN SELECT RAISE(ABORT,'pending-failure-row'); END`,
  );
  await expect(
    registerMaterial({ scope: 'global' }, rel, {
      globalCapture: owner.captureAuthorizationForMainFrame(mainFrame().event),
    }),
  ).rejects.toThrow('pending-failure-row');
  getDb().exec('DROP TRIGGER fail_local_pending');
  const failure = owner.readLocalFailures(rel)[0];
  renameSync(file, `${file}-retained`);
  writeFileSync(file, malformedSubtitle);
  unknownOccurrence(owner.dbPath);
  const before = allEntries(owner),
    unknown = owner.durableUnknownReceipts(),
    parse = vi.fn(async () => {
      throw new Error('pending replacement cannot parse');
    });
  await backfillGlobalMaterials({ parse });
  await expect(
    registerMaterial({ scope: 'global' }, rel, {
      parse,
      globalCapture: owner.captureAuthorizationForMainFrame(mainFrame().event),
    }),
  ).rejects.toThrow('global-material-local-outcome-source-changed');
  expect(getMaterialRow(id)).toBeNull();
  expect(allEntries(owner)).toEqual(before);
  expect(owner.durableUnknownReceipts()).toEqual(unknown);
  expect(owner.readLocalFailureReceipt(failure, 'published')).toBeUndefined();
  expect(parse).not.toHaveBeenCalled();
});

it('R6 known failure cannot publish from an expired author frame or over an existing unknown occurrence', async () => {
  const { owner } = await library(),
    frame = mainFrame(),
    rel = 'expired-failure.txt',
    file = path.join(owner.binding.canonicalMaterialsRoot, rel);
  writeFileSync(file, 'consumed failure bytes');
  await expect(
    registerMaterial({ scope: 'global' }, rel, {
      globalCapture: owner.captureAuthorizationForMainFrame(frame.event),
      parse: async () => {
        const consumed = readFileSync(file);
        frame.destroy();
        return {
          ok: false,
          reason: 'parse-failed',
          error: 'local parser failure',
          sourceByteHash: hash(consumed),
        };
      },
    }),
  ).rejects.toThrow('untrusted-frame');
  expect(getMaterialRow(materialIdFor('global', rel))).toBeNull();
  expect(allEntries(owner)).toEqual([]);
  const bad = 'unknown-failure.srt';
  writeFileSync(path.join(owner.binding.canonicalMaterialsRoot, bad), malformedSubtitle);
  unknownOccurrence(owner.dbPath);
  const before = allEntries(owner),
    unknown = owner.durableUnknownReceipts();
  await expect(
    registerMaterial({ scope: 'global' }, bad, {
      globalCapture: owner.captureAuthorizationForMainFrame(mainFrame().event),
    }),
  ).rejects.toThrow('reconciliation-required');
  expect(getMaterialRow(materialIdFor('global', bad))).toBeNull();
  expect(allEntries(owner)).toEqual(before);
  expect(owner.durableUnknownReceipts()).toEqual(unknown);
});

it('R6 qualified absence removes only a completed failed projection and retains native history while pending absence refuses', async () => {
  const { owner } = await library(),
    rel = 'orphan-failure.srt',
    file = path.join(owner.binding.canonicalMaterialsRoot, rel);
  writeFileSync(file, malformedSubtitle);
  const result = await registerMaterial({ scope: 'global' }, rel, {
    globalCapture: owner.captureAuthorizationForMainFrame(mainFrame().event),
  });
  const id = result.materialId!;
  const native = allEntries(owner);
  rmSync(file);
  expect((await backfillGlobalMaterials()).orphaned).toBe(1);
  expect(getMaterialRow(id)).toBeNull();
  expect(allEntries(owner)).toEqual(native);
  const pendingRel = 'orphan-pending.srt',
    pendingFile = path.join(owner.binding.canonicalMaterialsRoot, pendingRel),
    pendingId = materialIdFor('global', pendingRel);
  writeFileSync(pendingFile, malformedSubtitle);
  getDb().exec(
    `CREATE TEMP TRIGGER fail_orphan_pending BEFORE INSERT ON closure_material WHEN NEW.material_id='${pendingId}' BEGIN SELECT RAISE(ABORT,'pending-orphan-stop'); END`,
  );
  await expect(
    registerMaterial({ scope: 'global' }, pendingRel, {
      globalCapture: owner.captureAuthorizationForMainFrame(mainFrame().event),
    }),
  ).rejects.toThrow('pending-orphan-stop');
  getDb().exec('DROP TRIGGER fail_orphan_pending');
  const pending = owner.readLocalFailures(pendingRel)[0],
    before = allEntries(owner);
  rmSync(pendingFile);
  await expect(registerMaterial({ scope: 'global' }, pendingRel)).rejects.toThrow(
    'reconciliation-required',
  );
  expect(allEntries(owner)).toEqual(before);
  expect(owner.readLocalFailureReceipt(pending, 'published')).toBeUndefined();
  expect(getMaterialRow(pendingId)).toBeNull();
});

it('R10 unknown introduced after retained intent reuse refuses before the failed row effect', async () => {
  const { owner } = await library(),
    rel = 'mid-recovery-unknown.srt',
    id = materialIdFor('global', rel);
  writeFileSync(path.join(owner.binding.canonicalMaterialsRoot, rel), malformedSubtitle);
  getDb().exec(
    `CREATE TEMP TRIGGER r10_mid_row BEFORE INSERT ON closure_material WHEN NEW.material_id='${id}' BEGIN SELECT RAISE(ABORT,'R10 admitted row interruption'); END`,
  );
  await expect(
    registerMaterial({ scope: 'global' }, rel, {
      globalCapture: owner.captureAuthorizationForMainFrame(mainFrame().event),
    }),
  ).rejects.toThrow('admitted row interruption');
  getDb().exec('DROP TRIGGER r10_mid_row');
  const failure = owner.readLocalFailures(rel)[0],
    native = allEntries(owner),
    write = owner.writeLocalFailure.bind(owner);
  let injected = false;
  vi.spyOn(owner, 'writeLocalFailure').mockImplementation(async (...args) => {
    const receipt = await write(...args);
    if (args[2] === 'intent' && !injected) {
      injected = true;
      unknownOccurrence(owner.dbPath);
    }
    return receipt;
  });
  const parse = vi.fn(async () => {
    throw new Error('retained recovery cannot parse');
  });
  await expect(registerMaterial({ scope: 'global' }, rel, { parse })).rejects.toThrow(
    'reconciliation-required',
  );
  expect(injected).toBe(true);
  expect(getMaterialRow(id)).toBeNull();
  expect(allEntries(owner)).toEqual(native);
  expect(owner.durableUnknownReceipts().occurrences).toBe(1);
  expect(owner.readLocalFailureReceipt(failure, 'published')).toBeUndefined();
  expect(parse).not.toHaveBeenCalled();
});

it('R10 unknown introduced after the guarded row publication refuses the native terminal without losing the intent', async () => {
  const { owner } = await library(),
    rel = 'pre-terminal-unknown.srt',
    id = materialIdFor('global', rel);
  writeFileSync(path.join(owner.binding.canonicalMaterialsRoot, rel), malformedSubtitle);
  const write = owner.writeLocalFailure.bind(owner);
  let before: NativeEntryRow[] | undefined;
  let row: ReturnType<typeof getMaterialRow> | undefined;
  vi.spyOn(owner, 'writeLocalFailure').mockImplementation(async (...args) => {
    if (args[2] === 'published') {
      before = allEntries(owner);
      row = getMaterialRow(id);
      unknownOccurrence(owner.dbPath);
    }
    return write(...args);
  });
  await expect(
    registerMaterial({ scope: 'global' }, rel, {
      globalCapture: owner.captureAuthorizationForMainFrame(mainFrame().event),
    }),
  ).rejects.toThrow('reconciliation-required');
  expect(
    before?.filter(
      (row) => JSON.parse(row.record).kind === 'closure.global-material-local-outcome',
    ),
  ).toHaveLength(1);
  expect(row?.status).toBe('failed');
  expect(getMaterialRow(id)).toEqual(row);
  expect(allEntries(owner)).toEqual(before);
  const failure = owner.readLocalFailures(rel)[0];
  expect(owner.readLocalFailureReceipt(failure, 'intent')).toBeDefined();
  expect(owner.readLocalFailureReceipt(failure, 'published')).toBeUndefined();
  expect(owner.durableUnknownReceipts().occurrences).toBe(1);
});

it('R10 repeated completed failures rebuild through native before/after causality with a fixed clock', async () => {
  const { owner } = await library(),
    rel = 'repeat-failure.srt',
    file = path.join(owner.binding.canonicalMaterialsRoot, rel);
  writeFileSync(file, malformedSubtitle);
  const fixed = () => new Date('2026-10-26T00:00:00.000Z');
  for (let i = 0; i < 3; i++)
    expect(
      await registerMaterial({ scope: 'global' }, rel, {
        globalCapture: owner.captureAuthorizationForMainFrame(mainFrame().event),
        now: fixed,
      }),
    ).toMatchObject({ outcome: 'rejected', reason: 'parse-failed' });
  const outcomes = owner.readLocalFailures(rel);
  expect(outcomes).toHaveLength(3);
  for (const outcome of outcomes)
    expect(owner.readLocalFailureReceipt(outcome, 'published')).toBeDefined();
  const id = outcomes[0].after.materialId,
    row = getMaterialRow(id),
    native = allEntries(owner);
  deleteMaterialRows(id);
  const parse = vi.fn(async () => {
    throw new Error('completed failure recovery must not parse');
  });
  await backfillGlobalMaterials({ parse });
  expect(getMaterialRow(id)).toEqual(row);
  expect(allEntries(owner)).toEqual(native);
  await backfillGlobalMaterials({ parse });
  expect(getMaterialRow(id)).toEqual(row);
  expect(allEntries(owner)).toEqual(native);
  expect(parse).not.toHaveBeenCalled();
});

it('R10 competing completed failure branches still refuse instead of electing an equivalent newest entry', async () => {
  const { owner } = await library(),
    rel = 'competing-failure.srt',
    file = path.join(owner.binding.canonicalMaterialsRoot, rel),
    id = materialIdFor('global', rel);
  writeFileSync(file, malformedSubtitle);
  const fixed = () => new Date('2026-10-26T00:00:00.000Z');
  await registerMaterial({ scope: 'global' }, rel, {
    globalCapture: owner.captureAuthorizationForMainFrame(mainFrame().event),
    now: fixed,
  });
  deleteMaterialRows(id); // A later explicit intake observes absence, not the first terminal's after image.
  await registerMaterial({ scope: 'global' }, rel, {
    globalCapture: owner.captureAuthorizationForMainFrame(mainFrame().event),
    now: fixed,
  });
  expect(owner.readLocalFailures(rel)).toHaveLength(2);
  deleteMaterialRows(id);
  const native = allEntries(owner),
    parse = vi.fn(async () => {
      throw new Error('competing history cannot parse');
    });
  await expect(registerMaterial({ scope: 'global' }, rel, { parse })).rejects.toThrow(
    'global-material-local-outcome-ambiguous',
  );
  expect(getMaterialRow(id)).toBeNull();
  expect(allEntries(owner)).toEqual(native);
  expect(parse).not.toHaveBeenCalled();
});

it('R10 a causally later unchanged-raw success supersedes completed failure during background reconstruction', async () => {
  const { owner } = await library(),
    rel = 'same-raw-repair.txt',
    file = path.join(owner.binding.canonicalMaterialsRoot, rel),
    content = text('same-raw-repair');
  writeFileSync(file, content);
  const capture = () => owner.captureAuthorizationForMainFrame(mainFrame().event);
  const failed = await registerMaterial({ scope: 'global' }, rel, {
    globalCapture: capture(),
    parse: async () => {
      const consumed = readFileSync(file);
      return {
        ok: false,
        reason: 'parse-failed',
        error: 'local parser could not decode this attempt',
        sourceByteHash: hash(consumed),
      };
    },
  });
  expect(failed.reason).toBe('parse-failed');
  const failure = owner.readLocalFailures(rel)[0];
  expect(failure.consumedSourceByteHash).toBe(hash(content));
  const ready = await registerMaterial({ scope: 'global' }, rel, { globalCapture: capture() });
  expect(ready.outcome).toBe('registered');
  const id = ready.materialId!;
  expect(getMaterialRow(id)?.status).toBe('ready');
  expect(readFileSync(file, 'utf8')).toBe(content);
  const derived = path.join(owner.binding.canonicalMaterialsRoot, '.derived/same-raw-repair.md'),
    bytes = readFileSync(derived),
    native = allEntries(owner);
  deleteMaterialRows(id);
  rmSync(derived);
  const parse = vi.fn(async () => {
    throw new Error('native accepted success recovery must not parse');
  });
  await backfillGlobalMaterials({ parse });
  expect(getMaterialRow(id)?.status).toBe('ready');
  expect(readFileSync(derived)).toEqual(bytes);
  expect(allEntries(owner)).toEqual(native);
  await backfillGlobalMaterials({ parse });
  expect(allEntries(owner)).toEqual(native);
  expect(parse).not.toHaveBeenCalled();
});

it.each(['before-row', 'before-terminal'] as const)(
  'R10 interrupted local failure %s cannot recover across a newly retained unknown effect',
  async (boundary) => {
    const realWriter = authorWrites.createNativeAuthorActionWriter;
    const hook = vi
      .spyOn(authorWrites, 'createNativeAuthorActionWriter')
      .mockImplementation((options) => {
        const writer = realWriter(options);
        return {
          ...writer,
          write: async (input, context) => {
            if (
              boundary === 'before-terminal' &&
              input.purpose === 'global-material-local-outcome' &&
              isPlainObject(input.artifact) &&
              isPlainObject(input.artifact.packet) &&
              input.artifact.packet.localOutcomeStage === 'published'
            )
              throw new Error('R10 terminal interrupted');
            return writer.write(input, context);
          },
        };
      });
    const { owner } = await library(),
      rel = 'unknown-recovery.srt',
      id = materialIdFor('global', rel);
    writeFileSync(path.join(owner.binding.canonicalMaterialsRoot, rel), malformedSubtitle);
    if (boundary === 'before-row')
      getDb().exec(
        `CREATE TEMP TRIGGER r10_fail_row BEFORE INSERT ON closure_material WHEN NEW.material_id='${id}' BEGIN SELECT RAISE(ABORT,'R10 row interrupted'); END`,
      );
    await expect(
      registerMaterial({ scope: 'global' }, rel, {
        globalCapture: owner.captureAuthorizationForMainFrame(mainFrame().event),
      }),
    ).rejects.toThrow('interrupted');
    if (boundary === 'before-row') getDb().exec('DROP TRIGGER r10_fail_row');
    hook.mockRestore();
    const failure = owner.readLocalFailures(rel)[0];
    expect(owner.readLocalFailureReceipt(failure, 'published')).toBeUndefined();
    unknownOccurrence(owner.dbPath);
    const row = getMaterialRow(id),
      native = allEntries(owner),
      unknown = owner.durableUnknownReceipts();
    const parse = vi.fn(async () => {
      throw new Error('retained failure reconciliation must not parse');
    });
    await expect(registerMaterial({ scope: 'global' }, rel, { parse })).rejects.toThrow(
      'reconciliation-required',
    );
    await backfillGlobalMaterials({ parse });
    expect(getMaterialRow(id)).toEqual(row);
    expect(allEntries(owner)).toEqual(native);
    expect(owner.durableUnknownReceipts()).toEqual(unknown);
    expect(owner.readLocalFailureReceipt(failure, 'published')).toBeUndefined();
    expect(parse).not.toHaveBeenCalled();
  },
);

it('R10 retained history beyond 128 failures still admits retries and reconstructs the completed projection', async () => {
  const { owner } = await library(),
    rel = 'lifetime-failure.srt',
    file = path.join(owner.binding.canonicalMaterialsRoot, rel);
  writeFileSync(file, malformedSubtitle);
  const fixed = () => new Date('2026-10-26T00:00:00.000Z');
  for (let i = 0; i < 130; i++)
    expect(
      await registerMaterial({ scope: 'global' }, rel, {
        globalCapture: owner.captureAuthorizationForMainFrame(mainFrame().event),
        now: fixed,
      }),
    ).toMatchObject({ outcome: 'rejected', reason: 'parse-failed' });
  const history = owner.readPublicationHistory(rel);
  expect(history).toHaveLength(130);
  expect(history.every((fact) => fact.completion !== undefined)).toBe(true);
  const id = materialIdFor('global', rel),
    row = getMaterialRow(id),
    native = allEntries(owner);
  expect(localEntries(owner)).toHaveLength(260);
  deleteMaterialRows(id);
  const parse = vi.fn(async () => {
    throw new Error('lifetime projection repair must not parse');
  });
  await backfillGlobalMaterials({ parse });
  expect(getMaterialRow(id)).toEqual(row);
  expect(allEntries(owner)).toEqual(native);
  expect(parse).not.toHaveBeenCalled();
  const repaired = await registerMaterial({ scope: 'global' }, rel, {
    globalCapture: owner.captureAuthorizationForMainFrame(mainFrame().event),
    now: fixed,
  });
  expect(repaired.reason).toBe('parse-failed');
  expect(owner.readLocalFailures(rel)).toHaveLength(131);
}, 300_000);

it.each(['empty', 'scanned'] as const)(
  'R10 post-read %s without consumed evidence refuses before local intent or failed row',
  async (reason) => {
    const { owner } = await library(),
      rel = 'missing-witness.txt',
      file = path.join(owner.binding.canonicalMaterialsRoot, rel);
    writeFileSync(file, 'actual source bytes');
    const parse = vi.fn(async () =>
      reason === 'empty'
        ? {
            ok: true as const,
            kind: 'text' as const,
            content: '',
            via: 'direct-read' as const,
            notes: [],
          }
        : {
            ok: false as const,
            reason: 'scanned' as const,
            error: 'post-read scanned diagnosis',
            pages: 1,
            scannedPages: [1],
            avgCharsPerPage: 0,
            notes: [],
          },
    );
    await expect(
      registerMaterial({ scope: 'global' }, rel, {
        globalCapture: owner.captureAuthorizationForMainFrame(mainFrame().event),
        parse,
      }),
    ).rejects.toThrow('consumed-raw-witness-required');
    expect(parse).toHaveBeenCalledTimes(1);
    expect(allEntries(owner)).toEqual([]);
    expect(getMaterialRow(materialIdFor('global', rel))).toBeNull();
  },
);

it('R10 actual consumed whitespace and an honest pre-read parser failure retain distinct known outcomes', async () => {
  const { owner } = await library(),
    empty = 'consumed-empty.txt',
    beforeRead = 'pre-read-failed.txt';
  const raw = ' \n\t ';
  writeFileSync(path.join(owner.binding.canonicalMaterialsRoot, empty), raw);
  expect(
    await registerMaterial({ scope: 'global' }, empty, {
      globalCapture: owner.captureAuthorizationForMainFrame(mainFrame().event),
    }),
  ).toMatchObject({ reason: 'empty' });
  const consumed = owner.readLocalFailures(empty)[0];
  expect(consumed.consumedSourceByteHash).toBe(hash(raw));
  expect(owner.readLocalFailureReceipt(consumed, 'published')).toBeDefined();
  writeFileSync(
    path.join(owner.binding.canonicalMaterialsRoot, beforeRead),
    'parser did not consume this',
  );
  expect(
    await registerMaterial({ scope: 'global' }, beforeRead, {
      globalCapture: owner.captureAuthorizationForMainFrame(mainFrame().event),
      parse: async () => ({
        ok: false,
        reason: 'parse-failed',
        error: 'parser initialization failed before consumption',
      }),
    }),
  ).toMatchObject({ reason: 'parse-failed' });
  const failed = owner.readLocalFailures(beforeRead)[0];
  expect(failed.consumedSourceByteHash).toBeUndefined();
  expect(failed.after.sourceByteHash).toBeUndefined();
  expect(owner.readLocalFailureReceipt(failed, 'published')).toBeDefined();
});

it('R10 unsupported input is refused before preflight source read or parser and produces no native outcome', async () => {
  const { owner } = await library(),
    rel = 'unsupported.bin',
    file = path.join(owner.binding.canonicalMaterialsRoot, rel);
  writeFileSync(file, 'unsupported data');
  state.forbidSourceRead = file;
  state.blockedReads = 0;
  const parse = vi.fn(async () => {
    throw new Error('unsupported cannot parse');
  });
  expect(
    await registerMaterial({ scope: 'global' }, rel, {
      globalCapture: owner.captureAuthorizationForMainFrame(mainFrame().event),
      parse,
    }),
  ).toMatchObject({ outcome: 'rejected', reason: 'unsupported-format' });
  expect(state.blockedReads).toBe(0);
  expect(parse).not.toHaveBeenCalled();
  expect(allEntries(owner)).toEqual([]);
  expect(getMaterialRow(materialIdFor('global', rel))).toBeNull();
});

it('R10 name and provenance curation cannot strand qualified failed orphan maintenance', async () => {
  const { owner } = await library(),
    rel = 'curated-orphan.srt',
    file = path.join(owner.binding.canonicalMaterialsRoot, rel);
  writeFileSync(file, malformedSubtitle);
  const failed = await registerMaterial({ scope: 'global' }, rel, {
      globalCapture: owner.captureAuthorizationForMainFrame(mainFrame().event),
    }),
    id = failed.materialId!;
  const ipc = createMaterialIpcHandlers({ event: mainFrame().event });
  expect(await ipc.updateName({ materialId: id, name: 'A retained curated title' })).toMatchObject({
    ok: true,
  });
  expect(
    await ipc.updateProvenance({
      materialId: id,
      patch: { author: 'Curator', description: 'Retained note' },
    }),
  ).toMatchObject({ ok: true });
  expect(getMaterialRow(id)?.name).toBe('A retained curated title');
  expect(getMaterialRow(id)?.provenance.author).toBe('Curator');
  const native = allEntries(owner),
    quality = getDb()
      .prepare('SELECT quality_json FROM closure_material WHERE material_id=?')
      .get(id) as { quality_json: string };
  rmSync(file);
  getDb()
    .prepare('UPDATE closure_material SET quality_json=? WHERE material_id=?')
    .run(
      JSON.stringify({
        ...JSON.parse(quality.quality_json),
        parseNotes: ['unqualified manual quality replacement'],
      }),
      id,
    );
  const changed = getMaterialRow(id);
  await expect(registerMaterial({ scope: 'global' }, rel)).rejects.toThrow(
    'orphan-projection-unqualified',
  );
  expect(getMaterialRow(id)).toEqual(changed);
  expect(allEntries(owner)).toEqual(native);
  getDb()
    .prepare('UPDATE closure_material SET quality_json=? WHERE material_id=?')
    .run(quality.quality_json, id);
  expect(await registerMaterial({ scope: 'global' }, rel)).toMatchObject({
    outcome: 'orphaned',
    materialId: id,
  });
  expect(getMaterialRow(id)).toBeNull();
  expect(allEntries(owner)).toEqual(native);
});

it('R10 genuine ready-to-failed transition excludes retained chunks from current retrieval without rewriting historical native evidence', async () => {
  const { owner } = await library(),
    rel = 'retrieval-transition.txt',
    content = text('UniqueRetainedNeedle'),
    file = path.join(owner.binding.canonicalMaterialsRoot, rel);
  const ready = await register(owner, rel, content),
    id = ready.materialId!;
  const lookup = () =>
    searchCraft('UniqueRetainedNeedle', undefined, {
      resolveModel: () => null,
      resolveRerankModel: () => null,
    });
  expect((await lookup()).some((hit) => hit.craftId.startsWith(`mat:${id}.ch`))).toBe(true);
  const chunks = getDb()
    .prepare('SELECT * FROM closure_craft_entry WHERE craft_id LIKE ? ORDER BY craft_id')
    .all(`mat:${id}.ch%`);
  expect(chunks.length).toBeGreaterThan(0);
  const native = allEntries(owner),
    derived = readFileSync(
      path.join(owner.binding.canonicalMaterialsRoot, '.derived/retrieval-transition.md'),
    );
  expect(
    await registerMaterial({ scope: 'global' }, rel, {
      globalCapture: owner.captureAuthorizationForMainFrame(mainFrame().event),
      parse: async () => ({
        ok: false,
        reason: 'parse-failed',
        error: 'local decoding failure',
        sourceByteHash: hash(readFileSync(file)),
      }),
    }),
  ).toMatchObject({ outcome: 'rejected', reason: 'parse-failed', materialId: id });
  expect(getMaterialRow(id)?.status).toBe('failed');
  expect(await lookup()).toEqual([]);
  expect(
    getDb()
      .prepare('SELECT * FROM closure_craft_entry WHERE craft_id LIKE ? ORDER BY craft_id')
      .all(`mat:${id}.ch%`),
  ).toEqual(chunks);
  expect(
    readFileSync(
      path.join(owner.binding.canonicalMaterialsRoot, '.derived/retrieval-transition.md'),
    ),
  ).toEqual(derived);
  expect(allEntries(owner).slice(0, native.length)).toEqual(native);
  expect(owner.readLocalFailures(rel)).toHaveLength(1);
});

it('R10 native-qualified absent raw and row clean residual actual chunks and vectors; unqualified identity is preserved', async () => {
  const { owner } = await library(),
    rel = 'absent-residual.txt',
    ready = await register(owner, rel, text('residual')),
    id = ready.materialId!,
    db = getDb();
  const chunks = db
    .prepare('SELECT craft_id FROM closure_craft_entry WHERE craft_id LIKE ?')
    .all(`mat:${id}.ch%`) as { craft_id: string }[];
  expect(chunks.length).toBeGreaterThan(0);
  db.prepare(
    'INSERT INTO closure_vector_payload(payload_key,lane,owner_kind,entry_id,vector_id,binding_json,payload_json,source_json,policy,retired) VALUES(?,?,?,?,?,?,?,?,?,0)',
  ).run(
    `craft:${chunks[0].craft_id}`,
    'craft',
    'craft',
    chunks[0].craft_id,
    chunks[0].craft_id,
    '{"work":{"namespace":"global"}}',
    '{}',
    JSON.stringify({ refs: [{ domain: 'material', sourceId: id }] }),
    VECTOR_POLICIES.materials,
  );
  const unknownId = materialIdFor('global', 'unqualified-absent.txt'),
    unknownChunk = `mat:${unknownId}.ch0#c0`;
  db.prepare(
    'INSERT INTO closure_vector_payload(payload_key,lane,owner_kind,entry_id,vector_id,binding_json,payload_json,source_json,policy,retired) VALUES(?,?,?,?,?,?,?,?,?,0)',
  ).run(
    `craft:${unknownChunk}`,
    'craft',
    'craft',
    unknownChunk,
    unknownChunk,
    '{"work":{"namespace":"global"}}',
    '{}',
    JSON.stringify({ refs: [{ domain: 'material', sourceId: unknownId }] }),
    VECTOR_POLICIES.materials,
  );
  // Simulate interrupted cleanup: remove only row/raw, leaving the real index.
  db.prepare('DELETE FROM closure_material WHERE material_id=?').run(id);
  rmSync(path.join(owner.binding.canonicalMaterialsRoot, rel));
  const native = allEntries(owner);
  expect(await registerMaterial({ scope: 'global' }, rel)).toMatchObject({
    outcome: 'orphaned',
    materialId: id,
  });
  expect(
    db
      .prepare('SELECT craft_id FROM closure_craft_entry WHERE craft_id LIKE ?')
      .all(`mat:${id}.ch%`),
  ).toEqual([]);
  expect(
    db
      .prepare('SELECT vector_id FROM closure_vector_payload WHERE retired=0 AND vector_id LIKE ?')
      .all(`mat:${id}.ch%`),
  ).toEqual([]);
  expect(allEntries(owner)).toEqual(native);
  await expect(registerMaterial({ scope: 'global' }, 'unqualified-absent.txt')).rejects.toThrow(
    'orphan-projection-unqualified',
  );
  expect(
    db
      .prepare('SELECT vector_id FROM closure_vector_payload WHERE retired=0 AND vector_id=?')
      .get(unknownChunk),
  ).toEqual({ vector_id: unknownChunk });
  expect(allEntries(owner)).toEqual(native);
});

it.each(['unsupported-format', 'read-failed'] as const)(
  'R6 transient %s is not a durable known parser outcome',
  async (reason) => {
    const { owner } = await library(),
      rel = reason === 'unsupported-format' ? 'transient.bin' : 'transient.txt';
    writeFileSync(path.join(owner.binding.canonicalMaterialsRoot, rel), 'transient bytes');
    const parse = vi.fn(async () => ({
      ok: false as const,
      reason: 'read-failed' as const,
      error: 'local read failed before consumption',
    }));
    expect(
      await registerMaterial({ scope: 'global' }, rel, {
        globalCapture: owner.captureAuthorizationForMainFrame(mainFrame().event),
        parse,
      }),
    ).toMatchObject({ outcome: 'rejected', reason });
    expect(owner.readLocalFailures(rel)).toEqual([]);
    expect(getMaterialRow(materialIdFor('global', rel))).toBeNull();
    expect(allEntries(owner)).toEqual([]);
  },
);

it.each(['completed', 'pending'] as const)(
  'R13 CR190 independent equivalent terminal branches cannot join through a later matching %s intent',
  async (phase) => {
    const { owner } = await library(),
      rel = 'fork-join.srt',
      file = path.join(owner.binding.canonicalMaterialsRoot, rel),
      id = materialIdFor('global', rel);
    writeFileSync(file, malformedSubtitle);
    const fixed = () => new Date('2026-10-26T00:00:00.000Z');
    const intake = () =>
      registerMaterial({ scope: 'global' }, rel, {
        globalCapture: owner.captureAuthorizationForMainFrame(mainFrame().event),
        now: fixed,
      });
    await intake();
    deleteMaterialRows(id);
    await intake();
    const branches = owner.readLocalFailures(rel);
    expect(branches).toHaveLength(2);
    expect(branches[0].before.registryRowJson).toBeNull();
    expect(branches[1].before.registryRowJson).toBeNull();
    expect(branches[0].after).toEqual(branches[1].after);
    for (const branch of branches)
      expect(owner.readLocalFailureReceipt(branch, 'published')).toBeDefined();
    if (phase === 'pending') {
      const write = owner.writeLocalFailure.bind(owner);
      vi.spyOn(owner, 'writeLocalFailure').mockImplementation(async (...args) => {
        if (args[2] === 'published') throw new Error('R13 retained third terminal interruption');
        return write(...args);
      });
      await expect(intake()).rejects.toThrow('retained third terminal interruption');
      vi.restoreAllMocks();
    } else await intake();
    const family = owner.readLocalFailures(rel);
    expect(family).toHaveLength(3);
    const joined = family.find((item) => item.before.registryRowJson !== null);
    if (!joined) throw new Error('later actual before-image intent absent');
    expect(owner.readLocalFailureReceipt(joined, 'intent')).toBeDefined();
    expect(Boolean(owner.readLocalFailureReceipt(joined, 'published'))).toBe(phase === 'completed');
    deleteMaterialRows(id);
    const native = allEntries(owner),
      parse = vi.fn(async () => {
        throw new Error('competing native branches cannot parse');
      });
    await expect(registerMaterial({ scope: 'global' }, rel, { parse })).rejects.toThrow(
      'global-material-publication-history-ambiguous',
    );
    await backfillGlobalMaterials({ parse });
    expect(getMaterialRow(id)).toBeNull();
    expect(allEntries(owner)).toEqual(native);
    expect(parse).not.toHaveBeenCalled();
    expect(Boolean(owner.readLocalFailureReceipt(joined, 'published'))).toBe(phase === 'completed');
  },
);

it.each(['transient', 'persistent'] as const)(
  'CR193 %s observer-close failure retains cleanup and refuses without optimistic release',
  async (mode) => {
    const allocated = fixture();
    state.home = allocated.home;
    allowPath(state.home);
    const owner = await boot(allocated.roots);
    owner.captureReadWitness().assertCurrent(); // Ensure the actual readonly observer exists.
    const actualClose = Database.prototype.close,
      first = new Error('owned-first-observer-close-fault'),
      second = new Error('owned-final-observer-close-fault');
    let observer: Database.Database | undefined,
      attempts = 0,
      released = 0;
    const events: string[] = [];
    const close = vi.spyOn(Database.prototype, 'close');
    close.mockImplementation(function (this: Database.Database) {
      const receiver = close.mock.contexts.at(-1);
      if (!(receiver instanceof Database))
        throw new Error('actual native observer-close receiver absent');
      if (
        !observer &&
        receiver.readonly &&
        path.resolve(receiver.name) === path.resolve(owner.dbPath)
      )
        observer = receiver;
      if (this === observer) {
        attempts++;
        if (attempts === 1) {
          events.push('first-refusal');
          throw first;
        }
        if (mode === 'persistent' && attempts === 2) {
          events.push('final-refusal');
          throw second;
        }
        const result = actualClose.call(this);
        events.push('observer-closed');
        return result;
      }
      return actualClose.call(this);
    });
    owner.attachResource({
      seal: () => ({ assertSealed() {}, drain: async () => {}, release() {} }),
      closed() {
        expect(observer?.open).toBe(false);
        events.push('resource-released');
        released++;
      },
    });
    try {
      const closing = owner.closeForMaintenance();
      await expect(closing).rejects.toThrow('global-material-close-failed-receipts-retained');
      const failure: unknown = await closing.catch((error) => error);
      expect(failure).toBeInstanceOf(AggregateError);
      if (!(failure instanceof AggregateError))
        throw new Error('close did not retain its failure aggregate');
      expect(failure.errors).toEqual(mode === 'transient' ? [first] : [first, second]);
      expect(attempts).toBe(2);
      if (mode === 'transient') {
        expect(observer?.open).toBe(false);
        expect(released).toBe(1);
        expect(events).toEqual(['first-refusal', 'observer-closed', 'resource-released']);
        const reopened = await openGlobalMaterialOwner(owner.binding, { roots: allocated.roots });
        expect(reopened).not.toBe(owner);
        await reopened.closeForMaintenance();
      } else {
        expect(observer?.open).toBe(true);
        expect(released).toBe(0);
        expect(events).toEqual(['first-refusal', 'final-refusal']);
        await expect(
          Promise.resolve().then(() =>
            openGlobalMaterialOwner(owner.binding, { roots: allocated.roots }),
          ),
        ).rejects.toThrow('global-material-owner-sealed');
      }
    } finally {
      close.mockRestore();
      // Persistent negative cleanup delegates the actual native close AFTER the
      // refusal assertions. It never resets/reopens the failed product owner.
      if (observer?.open) actualClose.call(observer);
    }
  },
);
