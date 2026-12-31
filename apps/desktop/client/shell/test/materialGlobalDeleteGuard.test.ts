import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { IpcMainInvokeEvent } from 'electron';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const HOME = vi.hoisted(() => {
  const root =
    process.env.NATIVE_OWNER_FOUNDATION_TEST_ROOT ||
    require('node:fs').mkdtempSync(
      require('node:path').join(require('node:os').tmpdir(), 'closure-global-del-'),
    );
  return root + '/global-delete';
});
const channels = vi.hoisted(
  () => new Map<string, (event: IpcMainInvokeEvent, input: unknown) => unknown>(),
);
const sent = vi.hoisted(() => vi.fn());
vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  const value = { ...actual, homedir: () => HOME };
  return { ...value, default: value };
});
vi.mock('electron', () => ({
  app: {
    getPath: (name?: string) => (name === 'userData' ? `${HOME}/user-data` : HOME),
    isPackaged: false,
  },
  BrowserWindow: { getAllWindows: () => [{ webContents: { send: sent } }] },
  ipcMain: {
    handle: (channel: string, handler: (event: IpcMainInvokeEvent, input: unknown) => unknown) =>
      channels.set(channel, handler),
  },
}));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => null,
  resolveSummaryModel: () => null,
  resolveModel: () => {
    throw new Error('no model grant in global delete');
  },
}));

import { createMaterialIpcHandlers, registerMaterialIpc } from '../main/ipc/materialIpc';
import * as materialIndexer from '../main/db/materialIndexer';
import { closeDb, getDb } from '@closure/storage-engine/db';
import { ensureProject, getProject } from '@closure/storage-engine/db/projectRepository';
import {
  allowPath,
  assertSafePath,
  issueTransientFileGrant,
  revokePath,
} from '@closure/shell-core/core/pathGuard';
import { registerShowcaseSenderProjectResolver } from '@closure/shell-core/core/showcaseExecutionPolicy';
import { installCraftDistillLlmCoreProduction } from '../main/ipc/toolHandlers/craftDistillLlmCore';
import { __clearCraftDistillLlmCoreForTest } from '../main/ipc/toolHandlers/craftDistillPipeline';
import {
  installDeconLlmCoreProduction,
  __clearDeconLlmCoreForTest,
} from '@closure/creative-domains/decon/deconLlmCore';
import { createDeconJob } from '../main/decon/deconJob';
import { getDeconJob } from '@closure/storage-engine/db/closure-decon';
import { closeDialogueHostsForProject } from '../main/runtime/piDurable/dialogueHostRegistry';
import {
  openGlobalMaterialOwner,
  readGlobalMaterialOwnerBinding,
} from '../main/runtime/piDurable/globalMaterialOwner';
import { boot, mainFrame, readDb, unknownOccurrence } from './piDurable/globalMaterialOwnerFixture';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import { qualifyWriterEntries } from '../main/db/vectorIntegration';
import { searchCraft } from '../main/db/closureCraftRetrieval';
import { searchGlobalMaterialsForRecall } from '../main/db/closureRetrieval';

const roots = {
  registryStateRoot: path.join(HOME, '.closure', 'data'),
  materialsRoot: path.join(HOME, '.closure', 'materials'),
};
const PROJECT = path.join(HOME, 'authored-project');
const TEXT = Array.from(
  { length: 3 },
  (_, i) => `第${['一', '二', '三'][i]}章 风起\n\n${'真实删除样文。'.repeat(120)}`,
).join('\n\n');
let owner: Awaited<ReturnType<typeof boot>> | undefined;
let frame: ReturnType<typeof mainFrame>;

function currentOwner() {
  if (!owner) throw new Error('real global owner absent');
  return owner;
}
async function closeOwner() {
  const current = owner;
  if (current) {
    await current.closeForMaintenance();
    owner = undefined;
  }
}
function history() {
  return readDb(currentOwner().dbPath, (db) =>
    db.prepare('SELECT * FROM entries ORDER BY id').all(),
  );
}
async function importGlobal() {
  const source = path.join(HOME, 'inputs', 'lecture.txt');
  mkdirSync(path.dirname(source), { recursive: true });
  writeFileSync(source, TEXT);
  issueTransientFileGrant(source, {
    senderId: frame.event.sender.id,
    purpose: 'material-import',
    maxUses: 1,
  });
  const result = await createMaterialIpcHandlers({ event: frame.event }).importMaterials({
    scope: 'global',
    absolutePaths: [source],
  });
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(result.error);
  expect(result.rejected).toEqual([]);
  expect(result.imported).toHaveLength(1);
  expect(result.failed).toEqual([]);
  const id = result.imported[0]?.materialId;
  if (!id) throw new Error('actual author import did not return material ID');
  return id;
}
async function restart() {
  const binding = readGlobalMaterialOwnerBinding(roots);
  await closeOwner();
  closeDb();
  owner = await openGlobalMaterialOwner(binding, { roots });
  materialIndexer.bindGlobalMaterialOwner(owner);
  frame = mainFrame();
  // The installed production cores survive the fixture's cold owner restart;
  // no operation has been registered in either live cancellation map.
}
function deleteThroughIpc(materialId: string, event = frame.event, projectId?: string) {
  const handler = channels.get('materials:delete');
  if (!handler) throw new Error('actual delete IPC was not registered');
  return handler(event, { materialId, ...(projectId ? { projectId } : {}) });
}
function assertPresent(id: string) {
  expect(materialIndexer.getMaterialRow(id)).not.toBeNull();
  expect(readFileSync(path.join(roots.materialsRoot, 'lecture.txt'), 'utf8')).toBe(TEXT);
  expect(existsSync(path.join(roots.materialsRoot, '.derived', 'lecture.md'))).toBe(true);
}

describe('packaged cold global delete boundary', () => {
  beforeAll(() => {
    registerMaterialIpc();
  });
  beforeEach(async () => {
    const root = process.env.NATIVE_OWNER_FOUNDATION_TEST_ROOT;
    if (
      root &&
      (!path.isAbsolute(HOME) || !path.resolve(HOME).startsWith(path.resolve(root) + path.sep))
    )
      throw new Error('fixture escaped owned root');
    mkdirSync(roots.registryStateRoot, { recursive: true });
    mkdirSync(PROJECT, { recursive: true });
    ensureProject({
      name: 'Real project',
      type: 'novel',
      localFingerprint: path.resolve(PROJECT),
      path: path.resolve(PROJECT),
    });
    allowPath(PROJECT);
    owner = await boot(roots);
    materialIndexer.bindGlobalMaterialOwner(owner);
    frame = mainFrame();
    registerShowcaseSenderProjectResolver((sid) =>
      sid === frame.event.sender.id ? PROJECT : undefined,
    );
    installCraftDistillLlmCoreProduction();
    installDeconLlmCoreProduction();
    sent.mockClear();
  });
  afterEach(async () => {
    registerShowcaseSenderProjectResolver(null);
    await closeDialogueHostsForProject(PROJECT);
    await closeOwner();
    closeDb();
    revokePath(PROJECT);
    __clearCraftDistillLlmCoreForTest();
    __clearDeconLlmCoreForTest();
    // Only this test's previously closed, exclusively allocated subtree.
    rmSync(HOME, { recursive: true, force: true });
  });

  it('backend-review genuine native global material indexes into closure_global_material_chunk without polluting craft retrieval', async () => {
    const id = await importGlobal();
    await materialIndexer.reindexMaterial(id);
    const rows = getDb()
      .prepare(
        'SELECT chunk_id, content_hash, model FROM closure_global_material_chunk WHERE material_id = ?',
      )
      .all(id) as Array<{
      chunk_id: string;
      content_hash: string | null;
      model: string | null;
    }>;
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((row) => row.content_hash === null && row.model === null)).toBe(true);
    expect(
      getDb()
        .prepare("SELECT count(*) n FROM closure_craft_entry WHERE source_kind='material_chunk'")
        .get(),
    ).toEqual({ n: 0 });
    expect(
      (await searchCraft('真实删除样文')).filter((hit) => hit.sourceKind === 'material_chunk'),
    ).toEqual([]);
    expect(
      searchGlobalMaterialsForRecall({ query: '真实删除样文', allowAdult: false }).map(
        (hit) => hit.materialId,
      ),
    ).toContain(id);
    expect(
      getDb().prepare("SELECT count(*) n FROM closure_vector_payload WHERE lane='craft'").get(),
    ).toEqual({ n: 0 });
  }, 10_000);

  it('cold restart deletes a genuine global import with production cores without authorizing its root as a project', async () => {
    const id = await importGlobal();
    await restart();
    const before = history();
    expect(() => assertSafePath(roots.materialsRoot)).toThrow('Path outside allowed scope');
    expect(await deleteThroughIpc(id)).toEqual({
      ok: true,
      removedSourceFile: true,
      removedDerivedFile: true,
    });
    expect(materialIndexer.getMaterialRow(id)).toBeNull();
    expect(existsSync(path.join(roots.materialsRoot, 'lecture.txt'))).toBe(false);
    expect(existsSync(path.join(roots.materialsRoot, '.derived', 'lecture.md'))).toBe(false);
    expect(
      getDb()
        .prepare('SELECT count(*) AS n FROM closure_global_material_chunk WHERE material_id = ?')
        .get(id),
    ).toEqual({ n: 0 });
    expect(sent).toHaveBeenCalledWith(
      'material:changed',
      expect.objectContaining({ scope: 'global', materialId: id, reason: 'deleted' }),
    );
    expect(history()).toEqual(before);
    expect(() => assertSafePath(roots.materialsRoot)).toThrow('Path outside allowed scope');
  });

  it('cold global decon job cleanup uses the same native global boundary, not a project lookup', async () => {
    const id = await importGlobal();
    const job = createDeconJob({ materialId: id, tier: 'coarse' });
    expect(job.ok).toBe(true);
    if (!job.ok) throw new Error(job.message);
    await restart();
    const before = history();
    expect(await deleteThroughIpc(id)).toEqual({
      ok: true,
      removedSourceFile: true,
      removedDerivedFile: true,
    });
    expect(getDeconJob(job.job.jobId)).toBeNull();
    expect(history()).toEqual(before);
  });

  it('unresolved native effects refuse cold global deletion and preserve the exact receipt, files and row', async () => {
    const id = await importGlobal();
    await restart();
    unknownOccurrence(currentOwner().dbPath);
    const receipt = () =>
      readDb(currentOwner().dbPath, (db) =>
        db.prepare('SELECT * FROM closure_pi_occurrences ORDER BY occurrence_key').all(),
      );
    const beforeReceipt = receipt();
    const before = history();
    sent.mockClear();
    expect(await deleteThroughIpc(id)).toEqual({
      ok: false,
      error: 'operation-failed',
      message: 'global-material-reconciliation-required',
    });
    assertPresent(id);
    expect(history()).toEqual(before);
    expect(sent).not.toHaveBeenCalled();
    expect(receipt()).toEqual(beforeReceipt);
    expect(currentOwner().durableUnknownReceipts()).toMatchObject({
      attempts: 0,
      occurrences: 1,
      unfinishedTasks: 0,
    });
  });

  it('wrong-frame and destroyed main-frame requests cannot delete global materials', async () => {
    const id = await importGlobal();
    await restart();
    const before = history();
    const wrongFrame = { ...frame.event, senderFrame: mainFrame().event.senderFrame };
    await expect(Promise.resolve().then(() => deleteThroughIpc(id, wrongFrame))).rejects.toThrow(
      'untrusted-frame',
    );
    frame.destroy();
    await expect(Promise.resolve().then(() => deleteThroughIpc(id))).rejects.toThrow(
      'untrusted-frame',
    );
    assertPresent(id);
    expect(history()).toEqual(before);
  });

  it('a copied capture with a fake global root is not a native cancellation capability', async () => {
    const id = await importGlobal();
    const before = history();
    const capture = currentOwner().captureAuthorizationForMainFrame(frame.event);
    const forged = {
      ...capture,
      binding: { ...capture.binding, canonicalMaterialsRoot: path.join(HOME, 'fake-global') },
    };
    await expect(materialIndexer.assertGlobalMaterialColdCancellation(forged)).rejects.toThrow(
      'source-capture-unqualified',
    );
    assertPresent(id);
    expect(history()).toEqual(before);
  });

  it('physical global root replacement refuses before unlink, without authorizing the replacement', async () => {
    const id = await importGlobal();
    await restart();
    const before = history();
    const retired = roots.materialsRoot + '.retired';
    renameSync(roots.materialsRoot, retired);
    mkdirSync(roots.materialsRoot);
    const replacement = path.join(roots.materialsRoot, 'lecture.txt');
    writeFileSync(replacement, 'protected replacement');
    try {
      await expect(Promise.resolve().then(() => deleteThroughIpc(id))).rejects.toThrow();
      expect(readFileSync(replacement, 'utf8')).toBe('protected replacement');
      expect(() => assertSafePath(roots.materialsRoot)).toThrow('Path outside allowed scope');
    } finally {
      rmSync(roots.materialsRoot, { recursive: true });
      renameSync(retired, roots.materialsRoot);
    }
    assertPresent(id);
    expect(history()).toEqual(before);
  });

  it('ordinary allowed project deletion retains its production native lookup and four-way cleanup', async () => {
    saveProject(PROJECT, createEmptyProjectDocument('Real project'));
    const source = path.join(PROJECT, 'materials', 'novel.txt');
    mkdirSync(path.dirname(source), { recursive: true });
    writeFileSync(source, TEXT);
    const registered = await materialIndexer.registerMaterial(
      { scope: 'project', projectDir: PROJECT },
      'novel.txt',
    );
    expect(registered.outcome).toBe('registered');
    if (!registered.materialId) throw new Error('project material missing');
    expect(
      await deleteThroughIpc(
        registered.materialId,
        frame.event,
        getProject(path.resolve(PROJECT))!.projectId,
      ),
    ).toEqual({ ok: true, removedSourceFile: true, removedDerivedFile: true });
    expect(materialIndexer.getMaterialRow(registered.materialId)).toBeNull();
    expect(existsSync(source)).toBe(false);
    expect(getProject(path.resolve(PROJECT))?.projectId).toBeTruthy();
    expect(() => assertSafePath(roots.materialsRoot)).toThrow('Path outside allowed scope');
  });

  it('a registered but unauthorized project path does not gain global or project deletion authority', async () => {
    const outside = path.join(HOME, 'unopened-project');
    mkdirSync(path.join(outside, 'materials'), { recursive: true });
    saveProject(outside, createEmptyProjectDocument('Unopened'));
    ensureProject({
      name: 'Unopened',
      type: 'novel',
      localFingerprint: path.resolve(outside),
      path: path.resolve(outside),
    });
    const source = path.join(outside, 'materials', 'protected.txt');
    writeFileSync(source, TEXT);
    const registered = await materialIndexer.registerMaterial(
      { scope: 'project', projectDir: outside },
      'protected.txt',
    );
    if (!registered.materialId) throw new Error('project fixture missing');
    expect(() => assertSafePath(outside)).toThrow('Path outside allowed scope');
    await expect(deleteThroughIpc(registered.materialId)).rejects.toThrow(
      /cross-project access denied/,
    );
    expect(readFileSync(source, 'utf8')).toBe(TEXT);
    expect(materialIndexer.getMaterialRow(registered.materialId)).not.toBeNull();
  });
});
