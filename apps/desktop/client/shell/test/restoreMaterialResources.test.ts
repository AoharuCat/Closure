import { afterAll, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
const fixtureHome = await vi.hoisted(async () => {
  const fsMod = await import('node:fs');
  const osMod = await import('node:os');
  const pathMod = await import('node:path');
  return fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), 'restore-mat-res-'));
});
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const mock = { ...actual, homedir: () => fixtureHome };
  return { ...mock, default: mock };
});
vi.mock('electron', () => ({
  app: { getPath: () => fixtureHome, isPackaged: false },
  ipcMain: { handle() {} },
}));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => null,
  resolveSummaryModel: () => null,
}));
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { getDb, closeDb } from '@closure/storage-engine/db';
import {
  createNativeRestoreWriteOwner,
  type NativeRestoreWriteOwner,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeRestoreAuthorWrite';
import {
  registerMaterial,
  getMaterialRow,
  withMaterialResourceAdmission,
  sealMaterialResourcesForRestore,
  getGlobalMaterialsRoot,
} from '../main/db/materialIndexer';
import { createMaterialIpcHandlers } from '../main/ipc/materialIpc';
import {
  bindTestGlobalMaterialOwner,
  type BoundTestGlobalMaterialOwner,
} from './helpers/bindTestGlobalMaterialOwner';

function deferred() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}
function project() {
  const dir = fs.mkdtempSync(path.join(fixtureHome, 'materials-'));
  fs.mkdirSync(path.join(dir, 'materials'));
  const doc = createEmptyProjectDocument('retained fixture');
  saveProject(dir, doc);
  const row = ensureProject({
    name: 'retained fixture',
    type: 'novel',
    localFingerprint: dir,
    path: dir,
  });
  doc.meta.project_id = row.projectId;
  saveProject(dir, doc);
  return { dir, row, lane: { scope: 'project' as const, projectDir: dir } };
}
function ownerFor(dir: string): NativeRestoreWriteOwner {
  return createNativeRestoreWriteOwner(
    { projectPath: dir, actionId: 'restore-resources', targetOid: 'a'.repeat(40) },
    { projectPath: dir, assertCurrent() {} },
    { namespace: 'project', workId: 'work-fixture', registryId: '10001' },
  );
}
function attachOther(owner: NativeRestoreWriteOwner) {
  for (const kind of ['project', 'agent', 'native', 'backup', 'watchers', 'transcripts'] as const)
    owner.attach(kind, { assertSealed() {}, async drain() {}, release() {} });
}
let globalOwner: BoundTestGlobalMaterialOwner | undefined;
afterAll(async () => {
  await globalOwner?.close();
  closeDb();
});
describe('actual per-project material restore admission and settlement', () => {
  it('joins both actually queued register operations and covers a physical alias', async () => {
    const a = project(),
      pause = deferred(),
      started = deferred();
    for (const name of ['first.txt', 'second.txt'])
      fs.writeFileSync(
        path.join(a.dir, 'materials', name),
        '第1章 源资料\n\n排队正文。'.repeat(12),
      );
    const first = registerMaterial(a.lane, 'first.txt', {
      resolveModel: () => null,
      parse: async () => {
        started.release();
        await pause.promise;
        return {
          ok: true,
          via: 'direct-read',
          kind: 'text',
          notes: [],
          content: '第1章 一\n\n已受理第一件资料。'.repeat(12),
        };
      },
    });
    await started.promise;
    const second = registerMaterial(a.lane, 'second.txt', { resolveModel: () => null });
    const owner = ownerFor(a.dir);
    sealMaterialResourcesForRestore(owner);
    attachOther(owner);
    const alias = `${a.dir}-alias`;
    fs.symlinkSync(a.dir, alias, 'junction');
    ensureProject({ name: 'physical alias', type: 'novel', localFingerprint: alias, path: alias });
    await expect(
      registerMaterial({ scope: 'project', projectDir: alias }, 'late.txt'),
    ).rejects.toThrow('project-restore-in-progress');
    const drain = owner.drain();
    pause.release();
    expect((await first).outcome).toBe('registered');
    expect((await second).outcome).toBe('registered');
    await drain;
    expect(
      getDb()
        .prepare('SELECT COUNT(*) n FROM closure_material WHERE project_id=?')
        .get(a.row.projectId),
    ).toEqual({ n: 2 });
    await owner.release();
  });
  it('drains a complete accepted operation including register after await; other project and global writes continue', async () => {
    const a = project(),
      b = project(),
      pause = deferred(),
      started = deferred();
    const accepted = withMaterialResourceAdmission(a.lane, async () => {
      started.release();
      await pause.promise;
      fs.writeFileSync(
        path.join(a.dir, 'materials', 'accepted.txt'),
        '第1章 风\n\n真实排队资料正文。'.repeat(12),
      );
      return registerMaterial(a.lane, 'accepted.txt', { resolveModel: () => null });
    });
    await started.promise;
    const owner = ownerFor(a.dir);
    sealMaterialResourcesForRestore(owner);
    attachOther(owner);
    let drained = false;
    const drain = owner.drain().then(() => {
      drained = true;
    });
    await expect(registerMaterial(a.lane, 'late.txt')).rejects.toThrow(
      'project-restore-in-progress',
    );
    await Promise.resolve();
    expect(drained).toBe(false);
    fs.writeFileSync(
      path.join(b.dir, 'materials', 'other.txt'),
      '第1章 雨\n\n另一作品资料。'.repeat(12),
    );
    const other = await registerMaterial(b.lane, 'other.txt', { resolveModel: () => null });
    expect(other.outcome).toBe('registered');
    globalOwner ??= await bindTestGlobalMaterialOwner(fixtureHome);
    const globalRoot = getGlobalMaterialsRoot();
    fs.mkdirSync(globalRoot, { recursive: true });
    fs.writeFileSync(path.join(globalRoot, 'global.txt'), '第1章 云\n\n全局资料正文。'.repeat(12));
    expect(
      (
        await registerMaterial({ scope: 'global' }, 'global.txt', {
          resolveModel: () => null,
          globalCapture: globalOwner.captureAuthorization(),
        })
      ).outcome,
    ).toBe('registered');
    pause.release();
    const result = await accepted;
    await drain;
    expect(result.outcome).toBe('registered');
    expect(getMaterialRow(result.materialId!)?.scope).toBe('project');
    expect(
      getDb()
        .prepare('SELECT COUNT(*) n FROM closure_material WHERE project_id=?')
        .get(a.row.projectId),
    ).toEqual({ n: 1 });
    await owner.release();
    expect(
      (await registerMaterial(a.lane, 'accepted.txt', { resolveModel: () => null })).outcome,
    ).toBe('reused');
  });
  it('preserves a rejected accepted predecessor even when another operation succeeds', async () => {
    const a = project(),
      pause = deferred();
    const bad = withMaterialResourceAdmission(a.lane, async () => {
      await pause.promise;
      throw new Error('actual-accepted-failure');
    });
    void bad.catch(() => undefined);
    const good = withMaterialResourceAdmission(a.lane, async () => {
      await pause.promise;
      return 1;
    });
    const owner = ownerFor(a.dir);
    sealMaterialResourcesForRestore(owner);
    attachOther(owner);
    const drain = owner.drain();
    pause.release();
    await expect(drain).rejects.toThrow('restore-drain-failed');
    await expect(bad).rejects.toThrow('actual-accepted-failure');
    expect(await good).toBe(1);
    await expect(registerMaterial(a.lane, 'late.txt')).rejects.toThrow(
      'project-restore-in-progress',
    );
  });
  it('refuses six IPC mutation routes before copy/delete/author intake and keeps read routes available', async () => {
    const a = project();
    fs.writeFileSync(
      path.join(a.dir, 'materials', 'existing.txt'),
      '第1章 资料\n\n保留原件。'.repeat(12),
    );
    const registered = await registerMaterial(a.lane, 'existing.txt', { resolveModel: () => null });
    const owner = ownerFor(a.dir);
    sealMaterialResourcesForRestore(owner);
    attachOther(owner);
    const handlers = createMaterialIpcHandlers({ notify: () => undefined });
    const src = path.join(fixtureHome, 'outside.txt');
    fs.writeFileSync(src, '外部导入源不动');
    const before = fs.readdirSync(path.join(a.dir, 'materials'));
    await expect(
      handlers.importMaterials({
        scope: 'project',
        projectId: a.row.projectId,
        absolutePaths: [src],
      }),
    ).rejects.toThrow('project-restore-in-progress');
    await expect(
      handlers.importOnlineMaterial({
        scope: 'project',
        projectId: a.row.projectId,
        url: 'https://example.test/no-network',
        category: 'other',
      }),
    ).rejects.toThrow('project-restore-in-progress');
    for (const run of [
      () => handlers.deleteMaterial({ materialId: registered.materialId }),
      () => handlers.reingestMaterial({ materialId: registered.materialId }),
      () => handlers.updateName({ materialId: registered.materialId, name: 'late' }),
      () =>
        handlers.updateProvenance({ materialId: registered.materialId, patch: { author: 'late' } }),
    ])
      await expect(run()).rejects.toThrow('project-restore-in-progress');
    expect(fs.readdirSync(path.join(a.dir, 'materials'))).toEqual(before);
    expect(fs.readFileSync(src, 'utf8')).toBe('外部导入源不动');
    expect(
      await handlers.getMaterial({ materialId: registered.materialId, projectId: a.row.projectId }),
    ).not.toBeNull();
    expect(
      await handlers.listMaterials({ scope: 'project', projectId: a.row.projectId }),
    ).toHaveLength(1);
    await owner.drain();
    await owner.release();
  });
});
