import { createHash } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import {
  nativeGlobalMaterialBindingSchema,
  sourceLifecycleRefSchema,
  canonicalSourceRefJson,
  sameSourceRevision,
  type SourceRef,
} from '@closure/shared-contracts';
const state = vi.hoisted(() => ({ home: process.env.HOME ?? '' }));
vi.mock('node:os', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:os')>()),
  homedir: () => state.home,
}));
import {
  bindGlobalMaterialOwner,
  captureGlobalMaterialAuthorizationForMainFrame,
  getGlobalMaterialsRoot,
  getMaterialRow,
  prepareMaterialAuthorGeneration,
  registerMaterial,
  currentGlobalMaterialOwnerBinding,
  assertGlobalMaterialOwnerBinding,
} from '../../main/db/materialIndexer';
import { deleteMaterialRows, withMaterialResourceAdmission } from '../../main/db/materialIndexer';
import { createMaterialIpcHandlers } from '../../main/ipc/materialIpc';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { closeDb, getDb } from '@closure/storage-engine/db';
import { resolveClosureDataDir } from '@closure/shell-core/bootstrap/closureUserDirs';
import { boot, fixture, mainFrame, readDb, mutateDb } from './globalMaterialOwnerFixture';
import type { GlobalMaterialOwnerRuntime } from '../../main/runtime/piDurable/globalMaterialOwner';
import { openGlobalMaterialOwner } from '../../main/runtime/piDurable/globalMaterialOwner';

let owner: GlobalMaterialOwnerRuntime;
beforeAll(async () => {
  const allocated = fixture();
  state.home = allocated.home;
  owner = await boot(allocated.roots);
  bindGlobalMaterialOwner(owner);
  allowPath(state.home);
});
afterAll(async () => {
  await owner.closeForMaintenance();
  closeDb();
  revokePath(state.home);
});
const proof = (text: string) => `sha256:${createHash('sha256').update(text).digest('hex')}`;

it('no-selected-project global capture uses the actual live main frame and refuses missing destroyed or foreign frames', () => {
  const frame = mainFrame();
  const capture = captureGlobalMaterialAuthorizationForMainFrame(frame.event);
  expect(capture.scope).toEqual(owner.binding.scope);
  expect('projectPath' in capture).toBe(false);
  expect(() => owner.captureAuthorizationForMainFrame(undefined)).toThrow('untrusted-frame');
  expect(() =>
    owner.captureAuthorizationForMainFrame({
      ...frame.event,
      senderFrame: {},
    } as typeof frame.event),
  ).toThrow('untrusted-frame');
  frame.destroy();
  expect(() => capture.assertCurrent()).toThrow('untrusted-frame');
});

it('a real no-model source original commits through the native writer with distinct normalized derived and raw witnesses', async () => {
  const capture = captureGlobalMaterialAuthorizationForMainFrame(mainFrame().event);
  const original = owner.captureParserOriginal({
    sourcePath: 'proof.pdf',
    registeredMaterialRevision: proof('normalized text'),
    derivedContentProof: proof('corrected derived text'),
    rawSourceWitness: proof('raw pdf bytes'),
  });
  let revalidated = 0;
  const receipt = await owner.parserSourceAdmission(capture, original, () => {
    revalidated++;
  });
  expect(revalidated).toBeGreaterThan(1);
  const entry = readDb(owner.dbPath, (db) =>
    JSON.parse(
      (
        db.prepare('SELECT record FROM entries WHERE id=?').get(Number(receipt.entryId)) as {
          record: string;
        }
      ).record,
    ),
  );
  expect(entry.kind).toBe('closure.global-material-parser-source');
  expect(entry.data.packet.budget).toBeNull();
  expect(entry.data.packet.original).toEqual(original);
  expect(entry.data.packet.original.rawSourceWitness).not.toBe(
    entry.data.packet.original.registeredMaterialRevision,
  );
  expect(
    readDb(owner.dbPath, (db) =>
      db.prepare('SELECT count(*) AS count FROM closure_pi_attempts').get(),
    ),
  ).toEqual({ count: 0 });
  expect(
    readDb(owner.dbPath, (db) =>
      db
        .prepare('SELECT project_path FROM closure_pi_authority WHERE scope_id=?')
        .get(receipt.conversationId),
    ),
  ).toEqual({ project_path: null });
  expect(await owner.parserSourceAdmission(capture, original, () => {})).toEqual(receipt);
});

it('forged capture or reconstructed parser DTO cannot borrow the main-owned source admission', async () => {
  const capture = captureGlobalMaterialAuthorizationForMainFrame(mainFrame().event);
  const original = owner.captureParserOriginal({
    sourcePath: 'forged.txt',
    registeredMaterialRevision: proof('normalized'),
    rawSourceWitness: proof('raw'),
  });
  await expect(owner.parserSourceAdmission({ ...capture }, original, () => {})).rejects.toThrow(
    'capture-unqualified',
  );
  await expect(
    owner.parserSourceAdmission(capture, structuredClone(original), () => {}),
  ).rejects.toThrow('capture-unqualified');
});

it('source drift before native original acceptance rejects without an author write', async () => {
  const capture = captureGlobalMaterialAuthorizationForMainFrame(mainFrame().event);
  const original = owner.captureParserOriginal({
    sourcePath: 'stale.txt',
    registeredMaterialRevision: proof('normalized'),
    rawSourceWitness: proof('raw'),
  });
  const before = readDb(owner.dbPath, (db) =>
    db.prepare('SELECT count(*) AS count FROM entries').get(),
  );
  await expect(
    Promise.resolve().then(() =>
      owner.parserSourceAdmission(capture, original, () => {
        throw new Error('actual-source-drift');
      }),
    ),
  ).rejects.toThrow('actual-source-drift');
  expect(
    readDb(owner.dbPath, (db) => db.prepare('SELECT count(*) AS count FROM entries').get()),
  ).toEqual(before);
});

it('a destroyed main frame at the actual author commit cannot leave a source original', async () => {
  const frame = mainFrame(),
    capture = owner.captureAuthorizationForMainFrame(frame.event);
  const original = owner.captureParserOriginal({
    sourcePath: 'destroyed-at-commit.txt',
    registeredMaterialRevision: proof('frame normalized'),
    rawSourceWitness: proof('frame raw'),
  });
  const before = readDb(owner.dbPath, (db) =>
    db.prepare('SELECT count(*) AS count FROM entries').get(),
  );
  const authorities = readDb(owner.dbPath, (db) =>
    db.prepare('SELECT count(*) AS count FROM closure_pi_authority').get(),
  ) as { count: number };
  await expect(
    owner.parserSourceAdmission(capture, original, () => {
      const issued = readDb(owner.dbPath, (db) =>
        db.prepare('SELECT count(*) AS count FROM closure_pi_authority').get(),
      ) as { count: number };
      if (issued.count > authorities.count) frame.destroy();
    }),
  ).rejects.toThrow('untrusted-frame');
  expect(
    readDb(owner.dbPath, (db) => db.prepare('SELECT count(*) AS count FROM entries').get()),
  ).toEqual(before);
});

it('a completed source original cannot bypass cancellation when the same request is admitted again', async () => {
  const capture = captureGlobalMaterialAuthorizationForMainFrame(mainFrame().event);
  const original = owner.captureParserOriginal({
    sourcePath: 'cancelled-original.txt',
    registeredMaterialRevision: proof('normalized cancellation source'),
    rawSourceWitness: proof('raw cancellation source'),
  });
  const committed = await owner.parserSourceAdmission(capture, original, () => {});
  mutateDb(owner.dbPath, (db) =>
    db
      .prepare(
        "UPDATE closure_pi_authority SET cancelled=1,cancel_generation=cancel_generation+1,input_revision=input_revision+1 WHERE scope='conversation' AND scope_id=?",
      )
      .run(committed.conversationId),
  );
  await expect(owner.parserSourceAdmission(capture, original, () => {})).rejects.toThrow(
    'original-authority-changed',
  );
  expect(
    readDb(owner.dbPath, (db) =>
      db.prepare('SELECT count(*) AS count FROM entries WHERE id=?').get(Number(committed.entryId)),
    ),
  ).toEqual({ count: 1 });
});

it('missing global model plan refuses only the requested suffix and never invokes a project operation or reruns parsing', async () => {
  const capture = captureGlobalMaterialAuthorizationForMainFrame(mainFrame().event);
  const generation = prepareMaterialAuthorGeneration(
    { scope: 'global' },
    'suffix-only',
    {},
    () => {},
    capture,
  );
  const before = readDb(owner.dbPath, (db) =>
    db.prepare('SELECT count(*) AS count FROM closure_pi_attempts').get(),
  );
  await expect(
    Promise.resolve().then(() => generation({ system: 'suffix', user: 'source', maxTokens: 32 })),
  ).rejects.toThrow('global-llm-plan-unqualified');
  expect(owner.globalLLMSuffix(capture)).toEqual({
    status: 'refused',
    reason: 'global-llm-plan-unqualified',
  });
  expect(
    readDb(owner.dbPath, (db) =>
      db.prepare('SELECT count(*) AS count FROM closure_pi_attempts').get(),
    ),
  ).toEqual(before);
  await generation.cancel();
  expect(() => generation.assertCurrent()).toThrow('action-cancelled');
});

it('actual material registration carries its registered clock and consumed raw witness while watcher admission cannot mint an original', async () => {
  const relative = 'registered-source.txt',
    raw = '第一章 开端\r\n' + '明确的来源正文。'.repeat(200);
  writeFileSync(path.join(owner.binding.canonicalMaterialsRoot, relative), raw);
  let parses = 0;
  const capture = captureGlobalMaterialAuthorizationForMainFrame(mainFrame().event);
  const resolveModel = vi.fn(() => {
    throw new Error('unqualified-global-model-must-not-resolve');
  });
  const result = await registerMaterial({ scope: 'global' }, relative, {
    globalCapture: capture,
    resolveModel,
    parse: async (root, rel) => {
      parses++;
      const bytes = readFileSync(path.join(root, rel));
      return {
        ok: true,
        via: 'direct-read',
        kind: 'text',
        notes: [],
        content: bytes.toString('utf8'),
        sourceByteHash: proof(bytes.toString('utf8')),
      };
    },
  });
  expect(result.outcome).toBe('registered');
  expect(parses).toBe(1);
  expect(resolveModel).not.toHaveBeenCalled();
  const material = getMaterialRow(result.materialId!);
  expect(material?.sourceByteHash).toBe(proof(raw));
  const records = readDb(owner.dbPath, (db) =>
    db
      .prepare(
        "SELECT record FROM entries WHERE json_extract(record,'$.kind')='closure.global-material-parser-source'",
      )
      .all(),
  ) as { record: string }[];
  const original = records
    .map((row) => JSON.parse(row.record).data.packet.original)
    .find((value) => value.sourcePath === relative);
  expect(original.registeredMaterialRevision).toBe(material?.contentHash);
  expect(original.rawSourceWitness).toBe(proof(raw));
  const entriesBefore = readDb(owner.dbPath, (db) =>
    db.prepare('SELECT count(*) AS count FROM entries').get(),
  );
  const reconciled = await registerMaterial({ scope: 'global' }, relative);
  expect(reconciled.outcome).toBe('reused');
  expect(
    readDb(owner.dbPath, (db) => db.prepare('SELECT count(*) AS count FROM entries').get()),
  ).toEqual(entriesBefore);
  const unadmitted = 'unadmitted-watcher.txt';
  writeFileSync(path.join(owner.binding.canonicalMaterialsRoot, unadmitted), raw);
  const watcher = await registerMaterial({ scope: 'global' }, unadmitted, {
    parse: async () => {
      throw new Error('watcher-parser-must-not-run');
    },
  });
  expect(watcher).toMatchObject({
    outcome: 'rejected',
    reason: 'global-material-author-intake-required',
  });
  const ipc = createMaterialIpcHandlers({ event: mainFrame().event, notify() {} });
  const reingest = await ipc.reingestMaterial({ materialId: material!.materialId });
  expect(reingest).toMatchObject({ ok: true });
  expect(parses).toBe(1); // Reconciliation reused the real local parser, with no model or endpoint grant.
});

it('global material source refs preserve continuity through JSON and keep it separate from registered source clocks', () => {
  const binding = currentGlobalMaterialOwnerBinding();
  if (!binding) throw new Error('global-material-owner-binding-required');
  const ref: SourceRef = sourceLifecycleRefSchema.parse({
    work: { namespace: 'global' },
    domain: 'material',
    sourceId: 'fixture-material',
    clock: 'material-content-hash',
    revision: proof('normalized'),
    globalMaterialOwner: binding,
  });
  expect(sourceLifecycleRefSchema.parse(JSON.parse(canonicalSourceRefJson(ref)))).toEqual(ref);
  assertGlobalMaterialOwnerBinding(ref.globalMaterialOwner);
  expect(
    sameSourceRevision(ref, {
      ...ref,
      globalMaterialOwner: { ...binding, scope: { ...binding.scope, libraryGeneration: 2 } },
    }),
  ).toBe(false);
  expect(() => assertGlobalMaterialOwnerBinding(undefined)).toThrow('owner-unqualified');
  expect(nativeGlobalMaterialBindingSchema.parse(binding)).toEqual(binding);
});

it('production material row deletion and registry schema rebuild preserve the committed native original', () => {
  const records = readDb(owner.dbPath, (db) =>
    db
      .prepare(
        "SELECT record FROM entries WHERE json_extract(record,'$.kind')='closure.global-material-parser-source'",
      )
      .all(),
  );
  const ids = getDb()
    .prepare("SELECT material_id FROM closure_material WHERE scope='global'")
    .all() as { material_id: string }[];
  expect(ids.length).toBeGreaterThan(0);
  for (const row of ids) deleteMaterialRows(row.material_id);
  expect(
    getDb().prepare("SELECT count(*) AS count FROM closure_material WHERE scope='global'").get(),
  ).toEqual({ count: 0 });
  closeDb();
  const projection = path.join(
    resolveClosureDataDir({ homedir: state.home }),
    'data',
    'projects.db',
  );
  renameSync(projection, `${projection}-retained-pre-rebuild`);
  expect(
    getDb().prepare("SELECT count(*) AS count FROM closure_material WHERE scope='global'").get(),
  ).toEqual({ count: 0 });
  expect(
    readDb(owner.dbPath, (db) =>
      db
        .prepare(
          "SELECT record FROM entries WHERE json_extract(record,'$.kind')='closure.global-material-parser-source'",
        )
        .all(),
    ),
  ).toEqual(records);
});

it('a committed library relocation rebinds the material lane and keeps the old capture invalid', async () => {
  const capture = owner.captureAuthorizationForMainFrame(mainFrame().event);
  const moved = path.join(state.home, 'relocated-material-lane');
  renameSync(owner.binding.canonicalMaterialsRoot, moved);
  const next = await owner.rebindSameLibraryForMaintenance(mainFrame().event, moved);
  expect(currentGlobalMaterialOwnerBinding()).toBeUndefined();
  owner = await openGlobalMaterialOwner(next, {
    roots: { registryStateRoot: next.canonicalRegistryStateRoot, materialsRoot: moved },
  });
  bindGlobalMaterialOwner(owner);
  expect(getGlobalMaterialsRoot()).toBe(moved);
  expect(currentGlobalMaterialOwnerBinding()).toEqual(next);
  expect(() => capture.assertCurrent()).toThrow('owner-sealed');
  await expect(
    withMaterialResourceAdmission({ scope: 'global' }, async () => 'new incarnation admitted'),
  ).resolves.toBe('new incarnation admitted');
});

it('the existing global resource lane joins an admitted physical promise while refusing new work after seal', async () => {
  let release!: () => void, entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const physical = new Promise<void>((resolve) => {
    release = resolve;
  });
  let settled = false;
  const work = withMaterialResourceAdmission({ scope: 'global' }, async () => {
    entered();
    await physical;
    settled = true;
  });
  await started;
  const close = owner.closeForMaintenance();
  await expect(
    withMaterialResourceAdmission({ scope: 'global' }, async () => {
      throw new Error('must not enter');
    }),
  ).rejects.toThrow('maintenance-in-progress');
  expect(settled).toBe(false);
  release();
  await work;
  expect((await close).resourcesJoined).toBe(1);
  expect(settled).toBe(true);
});
