import path from 'node:path';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { rename as renameFs } from 'node:fs/promises';
import { rmBestEffort } from './rmBestEffort';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  applyAtlasCommand,
  buildBootstrapAtlasCommand,
  buildEmptyAtlasWorkspace,
  readAtlasDocument,
  serializeAtlasDocument,
} from '@closure/shared-contracts/atlas';
import { createEmptyProjectDocument, loadProject, saveProject } from '../main/sync';
import { closeProjectSessionDb, createWorkflowRuntime } from '@closure/desktop-agent';

const repository = vi.hoisted(() => ({
  archiveProject: vi.fn(),
  completeProjectIdentityBackfill: vi.fn(),
  ensureProject: vi.fn(),
  getProject: vi.fn(),
  purgeProject: vi.fn(),
  purgeProjectDerivedRows: vi.fn(),
  renameProject: vi.fn(),
}));

vi.mock('@closure/storage-engine/db/projectRepository', () => ({
  archiveProject: repository.archiveProject,
  completeProjectIdentityBackfill: repository.completeProjectIdentityBackfill,
  ensureProject: repository.ensureProject,
  getProject: repository.getProject,
  purgeProject: repository.purgeProject,
  purgeProjectDerivedRows: repository.purgeProjectDerivedRows,
  renameProject: repository.renameProject,
}));

import { allowPath } from '@closure/shell-core/core/pathGuard';
import { unwatchProject, watchProject } from '../main/fs/projectWatcher';
import { startAssetCardsWatcher, stopAssetCardsWatcher } from '../main/db/assetCardsWatcher';
import { startSettingMdWatcher, stopSettingMdWatcher } from '../main/db/settingMdWatcher';
import { startChapterChunkWatcher, stopChapterChunkWatcher } from '../main/db/chapterChunkWatcher';
import {
  startProjectMaterialWatcher,
  stopProjectMaterialWatcher,
} from '../main/db/materialWatcher';
import {
  closeAllDeepInquiryStores,
  getDeepInquiryStore,
  isDeepInquiryStoreOpen,
} from '../main/runtime/deepInquiry';
import { openClosurePiStorage } from '@closure/pi-runtime-host/runtime/piDurable/storage';
import { deleteProject, duplicateProject, renameProject } from '../main/ipc/projectLifecycle';

const TEST_ROOT = path.join(process.cwd(), 'test-tmp-project-lifecycle');
const SOURCE_PATH = path.join(TEST_ROOT, 'Source');

function projectRecord(overrides: Record<string, unknown> = {}) {
  return {
    projectId: '00001',
    name: 'Source',
    type: 'novel' as const,
    localFingerprint: SOURCE_PATH,
    path: SOURCE_PATH,
    createdAt: '2026-07-17T00:00:00.000Z',
    updatedAt: '2026-07-17T00:00:00.000Z',
    identityBackfillPending: false,
    ...overrides,
  };
}

describe('project lifecycle', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    rmBestEffort(TEST_ROOT);
    mkdirSync(TEST_ROOT, { recursive: true });
    allowPath(TEST_ROOT);
  });

  afterEach(() => {
    unwatchProject();
    stopAssetCardsWatcher();
    stopSettingMdWatcher();
    stopChapterChunkWatcher();
    stopProjectMaterialWatcher();
    closeAllDeepInquiryStores();
    closeProjectSessionDb(SOURCE_PATH);
    rmBestEffort(TEST_ROOT);
  });

  it('duplicates project files, excludes runtime history, and writes a fresh identity', async () => {
    const coverPath = path.join(SOURCE_PATH, 'assets', 'cover.png');
    const sourceDocument = createEmptyProjectDocument('Source', 'novel') as any;
    sourceDocument.meta.id = 'source-document-id';
    sourceDocument.meta.project_id = '00001';
    sourceDocument.meta.version = 8;
    sourceDocument.meta.cover_image = coverPath;
    saveProject(SOURCE_PATH, sourceDocument);
    mkdirSync(path.dirname(coverPath), { recursive: true });
    writeFileSync(coverPath, 'cover', 'utf8');
    mkdirSync(path.join(SOURCE_PATH, 'chapters'), { recursive: true });
    writeFileSync(path.join(SOURCE_PATH, 'chapters', 'one.md'), '# One', 'utf8');
    for (const excluded of [
      '.git',
      '.closure/sessions',
      '.closure/artifacts',
      '.closure/history',
      '.closure/runtime',
    ]) {
      const excludedDir = path.join(SOURCE_PATH, excluded);
      mkdirSync(excludedDir, { recursive: true });
      writeFileSync(path.join(excludedDir, 'ignored.txt'), 'ignore', 'utf8');
    }
    const piHandle = await openClosurePiStorage({
      dbPath: path.join(SOURCE_PATH, '.closure', 'runtime', 'pi-durable.sqlite'),
      openMode: 'create',
      ownerId: 'test-duplicate-owner',
    });
    await piHandle.adapter.close();
    writeFileSync(path.join(SOURCE_PATH, '.closure', 'runtime', 'runs.sqlite'), 'runs-db', 'utf8');
    writeFileSync(path.join(SOURCE_PATH, '.closure', 'runtime', 'runtime.lock'), 'locked', 'utf8');

    repository.getProject.mockImplementation((projectPath: string) =>
      projectPath === SOURCE_PATH ? projectRecord({ coverImage: coverPath }) : undefined,
    );
    repository.ensureProject.mockImplementation((input: any) =>
      projectRecord({
        projectId: '00002',
        name: input.name,
        localFingerprint: input.localFingerprint,
        path: input.path,
        coverImage: input.coverImage,
      }),
    );

    const result = await duplicateProject(SOURCE_PATH, 'Source Copy');
    const targetPath = path.join(TEST_ROOT, 'Source Copy');

    expect(result).toMatchObject({
      ok: true,
      project: {
        projectId: '00002',
        name: 'Source Copy',
        path: targetPath,
      },
    });
    expect(existsSync(path.join(targetPath, 'chapters', 'one.md'))).toBe(true);
    expect(existsSync(path.join(targetPath, '.git'))).toBe(false);
    expect(existsSync(path.join(targetPath, '.closure', 'sessions'))).toBe(false);
    expect(existsSync(path.join(targetPath, '.closure', 'artifacts'))).toBe(false);
    expect(existsSync(path.join(targetPath, '.closure', 'history'))).toBe(false);
    expect(existsSync(path.join(targetPath, '.closure', 'runtime'))).toBe(false);

    const copiedDocument = loadProject(targetPath)!;
    expect(copiedDocument.meta.id).not.toBe('source-document-id');
    expect(copiedDocument.meta.project_id).toBe('00002');
    expect(copiedDocument.meta.name).toBe('Source Copy');
    expect(copiedDocument.meta.version).toBe(0);
    expect(copiedDocument.meta.cover_image).toBe(path.join(targetPath, 'assets', 'cover.png'));
    expect(repository.ensureProject).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'Source Copy',
        localFingerprint: targetPath,
        path: targetPath,
        coverImage: path.join(targetPath, 'assets', 'cover.png'),
      }),
    );
  });

  it('backfills a legacy project id once before duplicating', async () => {
    const sourceDocument = createEmptyProjectDocument('Legacy Source', 'novel') as any;
    sourceDocument.meta.version = 2;
    saveProject(SOURCE_PATH, sourceDocument);
    repository.getProject.mockImplementation((projectPath: string) =>
      projectPath === SOURCE_PATH
        ? projectRecord({ name: 'Legacy Source', identityBackfillPending: true })
        : undefined,
    );
    repository.ensureProject.mockImplementation((input: any) =>
      projectRecord({
        projectId: '00002',
        name: input.name,
        localFingerprint: input.localFingerprint,
        path: input.path,
      }),
    );
    repository.completeProjectIdentityBackfill.mockReturnValue(true);

    await expect(duplicateProject(SOURCE_PATH, 'Legacy Copy')).resolves.toMatchObject({
      ok: true,
      project: { projectId: '00002', name: 'Legacy Copy' },
    });

    expect(loadProject(SOURCE_PATH)?.meta).toMatchObject({
      project_id: '00001',
      version: 4,
    });
    expect(repository.completeProjectIdentityBackfill).toHaveBeenCalledWith(SOURCE_PATH, '00001');
    expect(loadProject(path.join(TEST_ROOT, 'Legacy Copy'))?.meta.project_id).toBe('00002');
  });

  it('does not backfill an unmarked project whose disk identity is missing', async () => {
    saveProject(SOURCE_PATH, createEmptyProjectDocument('Replacement', 'novel'));
    repository.getProject.mockImplementation((projectPath: string) =>
      projectPath === SOURCE_PATH ? projectRecord() : undefined,
    );

    await expect(duplicateProject(SOURCE_PATH, 'Unsafe Copy')).resolves.toEqual({
      ok: false,
      error: 'not-found',
    });
    expect(repository.completeProjectIdentityBackfill).not.toHaveBeenCalled();
    expect(existsSync(path.join(TEST_ROOT, 'Unsafe Copy'))).toBe(false);
  });

  it('rejects invalid or existing duplicate names before copying', async () => {
    mkdirSync(SOURCE_PATH, { recursive: true });
    repository.getProject.mockImplementation((projectPath: string) =>
      projectPath === SOURCE_PATH ? projectRecord() : undefined,
    );

    await expect(duplicateProject(SOURCE_PATH, 'CON')).resolves.toEqual({
      ok: false,
      error: 'invalid-name',
    });

    mkdirSync(path.join(TEST_ROOT, 'Existing'), { recursive: true });
    await expect(duplicateProject(SOURCE_PATH, 'Existing')).resolves.toEqual({
      ok: false,
      error: 'name-exists',
    });
    expect(repository.ensureProject).not.toHaveBeenCalled();
  });

  it('renames both project.yaml metadata and the registry without moving the directory', async () => {
    const sourceDocument = createEmptyProjectDocument('Source', 'script') as any;
    sourceDocument.meta.project_id = '00001';
    sourceDocument.meta.version = 3;
    saveProject(SOURCE_PATH, sourceDocument);
    repository.getProject.mockReturnValue(projectRecord({ type: 'script' }));
    repository.renameProject.mockReturnValue(projectRecord({ name: 'Renamed', type: 'script' }));

    const result = await renameProject(SOURCE_PATH, 'Renamed');

    expect(result).toMatchObject({
      ok: true,
      project: { projectId: '00001', name: 'Renamed', path: SOURCE_PATH },
    });
    expect(repository.renameProject).toHaveBeenCalledWith(SOURCE_PATH, 'Renamed');
    expect(existsSync(SOURCE_PATH)).toBe(true);
    expect(loadProject(SOURCE_PATH)?.meta).toMatchObject({
      name: 'Renamed',
      project_id: '00001',
      version: 5,
    });
  });

  it('trashes the project before archiving its registry entry', async () => {
    const document = createEmptyProjectDocument('Source', 'novel') as any;
    document.meta.project_id = '00001';
    saveProject(SOURCE_PATH, document);
    repository.getProject.mockReturnValue(projectRecord());
    repository.archiveProject.mockReturnValue(true);
    const trashItem = vi.fn(async () => undefined);

    await expect(deleteProject(SOURCE_PATH, trashItem)).resolves.toEqual({ ok: true });

    expect(trashItem).toHaveBeenCalledWith(SOURCE_PATH);
    expect(repository.archiveProject).toHaveBeenCalledWith(SOURCE_PATH);
    expect(trashItem.mock.invocationCallOrder[0]).toBeLessThan(
      repository.archiveProject.mock.invocationCallOrder[0],
    );
  });

  it('does not archive the registry when moving the project to trash fails', async () => {
    const document = createEmptyProjectDocument('Source', 'novel') as any;
    document.meta.project_id = '00001';
    saveProject(SOURCE_PATH, document);
    repository.getProject.mockReturnValue(projectRecord());
    const trashItem = vi.fn(async () => {
      throw new Error('trash failed');
    });

    await expect(deleteProject(SOURCE_PATH, trashItem)).resolves.toEqual({
      ok: false,
      error: 'operation-failed',
    });
    expect(repository.archiveProject).not.toHaveBeenCalled();
  });

  it('rejects lifecycle actions when the disk identity no longer matches the registry', async () => {
    const replacementDocument = createEmptyProjectDocument('Replacement', 'novel') as any;
    replacementDocument.meta.project_id = '00999';
    saveProject(SOURCE_PATH, replacementDocument);
    repository.getProject.mockImplementation((projectPath: string) =>
      projectPath === SOURCE_PATH ? projectRecord({ identityBackfillPending: true }) : undefined,
    );
    const trashItem = vi.fn(async () => undefined);

    await expect(duplicateProject(SOURCE_PATH, 'Unsafe Copy')).resolves.toEqual({
      ok: false,
      error: 'not-found',
    });
    await expect(renameProject(SOURCE_PATH, 'Unsafe Rename')).resolves.toEqual({
      ok: false,
      error: 'not-found',
    });
    await expect(deleteProject(SOURCE_PATH, trashItem)).resolves.toEqual({
      ok: false,
      error: 'not-found',
    });

    expect(existsSync(path.join(TEST_ROOT, 'Unsafe Copy'))).toBe(false);
    expect(repository.renameProject).not.toHaveBeenCalled();
    expect(repository.archiveProject).not.toHaveBeenCalled();
    expect(repository.completeProjectIdentityBackfill).not.toHaveBeenCalled();
    expect(trashItem).not.toHaveBeenCalled();
    expect(loadProject(SOURCE_PATH)?.meta.project_id).toBe('00999');
  });

  it('closes all 5 open directory watchers and per-project SQLite handles so Windows deleteProject succeeds on the first action', async () => {
    const document = createEmptyProjectDocument('Source', 'novel') as any;
    document.meta.project_id = '00001';
    saveProject(SOURCE_PATH, document);
    mkdirSync(path.join(SOURCE_PATH, 'chapters'), { recursive: true });
    mkdirSync(path.join(SOURCE_PATH, 'settings'), { recursive: true });
    mkdirSync(path.join(SOURCE_PATH, 'materials'), { recursive: true });
    writeFileSync(path.join(SOURCE_PATH, 'chapters', 'ch1.md'), '# Chapter 1', 'utf8');
    writeFileSync(path.join(SOURCE_PATH, 'settings', 'world.md'), '# World', 'utf8');

    repository.getProject.mockReturnValue(projectRecord());
    repository.archiveProject.mockReturnValue(true);

    // 1. Open all 5 recursive OS directory watchers on SOURCE_PATH.
    watchProject(SOURCE_PATH);
    startAssetCardsWatcher(SOURCE_PATH);
    startSettingMdWatcher(SOURCE_PATH);
    startChapterChunkWatcher(SOURCE_PATH);
    startProjectMaterialWatcher(SOURCE_PATH);

    // 2. Open per-project SQLite databases in WAL mode (inquiry.sqlite + sessions/index.db).
    const inquiryStore = getDeepInquiryStore(SOURCE_PATH, { reconcileOrphansOnOpen: false });
    expect(isDeepInquiryStoreOpen(SOURCE_PATH)).toBe(true);
    expect(existsSync(inquiryStore.dbPath)).toBe(true);

    const runtime = createWorkflowRuntime();
    runtime.createSession({ projectPath: SOURCE_PATH, agentName: 'leader' });
    expect(existsSync(path.join(SOURCE_PATH, '.closure', 'sessions', 'index.db'))).toBe(true);

    // 3. Use a real directory rename into a sibling trash directory (the exact OS
    //    operation Windows SHFileOperation / trashItem fails on with EBUSY/EPERM
    //    when any watcher or SQLite handle remains open).
    const trashRoot = path.join(TEST_ROOT, '.trash-bin');
    mkdirSync(trashRoot, { recursive: true });
    const realTrashItem = vi.fn(async (targetPath: string) => {
      await renameFs(targetPath, path.join(trashRoot, path.basename(targetPath)));
    });

    const variantInput =
      process.platform === 'win32' ? SOURCE_PATH.replace(/\\/g, '/').toLowerCase() : SOURCE_PATH;
    repository.getProject.mockImplementation((queriedPath: string) =>
      queriedPath.toLowerCase() === SOURCE_PATH.toLowerCase() ? projectRecord() : undefined,
    );

    await expect(deleteProject(variantInput, realTrashItem)).resolves.toEqual({ ok: true });

    expect(isDeepInquiryStoreOpen(SOURCE_PATH)).toBe(false);
    expect(existsSync(SOURCE_PATH)).toBe(false);
    expect(existsSync(path.join(trashRoot, 'Source'))).toBe(true);
    expect(repository.archiveProject).toHaveBeenCalledTimes(1);
  });

  it('retries transient Windows EBUSY / "Failed to move item to trash" errors while re-running handle teardown', async () => {
    const document = createEmptyProjectDocument('Source', 'novel') as any;
    document.meta.project_id = '00001';
    saveProject(SOURCE_PATH, document);
    repository.getProject.mockReturnValue(projectRecord());
    repository.archiveProject.mockReturnValue(true);

    const trashRoot = path.join(TEST_ROOT, '.trash-retry');
    mkdirSync(trashRoot, { recursive: true });

    let attempts = 0;
    const flakyTrashItem = vi.fn(async (targetPath: string) => {
      attempts += 1;
      if (attempts === 1) {
        // Simulate a late callback reopening a watcher + SQLite store during kernel lock drain.
        watchProject(SOURCE_PATH);
        getDeepInquiryStore(SOURCE_PATH, { reconcileOrphansOnOpen: false });
        throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
      }
      if (attempts === 2) {
        throw Object.assign(new Error('ENOTEMPTY: directory not empty'), { code: 'ENOTEMPTY' });
      }
      if (attempts === 3) {
        throw new Error('Failed to move item to trash');
      }
      await renameFs(targetPath, path.join(trashRoot, path.basename(targetPath)));
    });

    await expect(deleteProject(SOURCE_PATH, flakyTrashItem)).resolves.toEqual({ ok: true });

    expect(flakyTrashItem).toHaveBeenCalledTimes(4);
    expect(isDeepInquiryStoreOpen(SOURCE_PATH)).toBe(false);
    expect(existsSync(SOURCE_PATH)).toBe(false);
    expect(existsSync(path.join(trashRoot, 'Source'))).toBe(true);
    expect(repository.archiveProject).toHaveBeenCalledTimes(1);
  });

  it('closes open watchers and deep inquiry store before renaming a project', async () => {
    const sourceDocument = createEmptyProjectDocument('Source', 'novel') as any;
    sourceDocument.meta.project_id = '00001';
    sourceDocument.meta.version = 3;
    saveProject(SOURCE_PATH, sourceDocument);
    repository.getProject.mockReturnValue(projectRecord());
    repository.renameProject.mockReturnValue(projectRecord({ name: 'Renamed Open Project' }));

    watchProject(SOURCE_PATH);
    startAssetCardsWatcher(SOURCE_PATH);
    startSettingMdWatcher(SOURCE_PATH);
    startChapterChunkWatcher(SOURCE_PATH);
    startProjectMaterialWatcher(SOURCE_PATH);
    getDeepInquiryStore(SOURCE_PATH, { reconcileOrphansOnOpen: false });
    expect(isDeepInquiryStoreOpen(SOURCE_PATH)).toBe(true);

    const result = await renameProject(SOURCE_PATH, 'Renamed Open Project');

    expect(result).toMatchObject({
      ok: true,
      project: { projectId: '00001', name: 'Renamed Open Project', path: SOURCE_PATH },
    });
    expect(isDeepInquiryStoreOpen(SOURCE_PATH)).toBe(false);
  });

  it('excludes .closure/project.sqlite* WAL files and .closure/inquiry from duplicateProject (P1R1-#5)', async () => {
    const sourceDocument = createEmptyProjectDocument('Source', 'novel') as any;
    sourceDocument.meta.id = 'src-doc-id';
    sourceDocument.meta.project_id = '00001';
    saveProject(SOURCE_PATH, sourceDocument);
    mkdirSync(path.join(SOURCE_PATH, '.closure', 'inquiry'), { recursive: true });
    writeFileSync(path.join(SOURCE_PATH, '.closure', 'project.sqlite'), 'db', 'utf8');
    writeFileSync(path.join(SOURCE_PATH, '.closure', 'project.sqlite-wal'), 'wal', 'utf8');
    writeFileSync(path.join(SOURCE_PATH, '.closure', 'project.sqlite-shm'), 'shm', 'utf8');
    writeFileSync(path.join(SOURCE_PATH, '.closure', 'project.sqlite-journal'), 'journal', 'utf8');
    writeFileSync(path.join(SOURCE_PATH, '.closure', 'inquiry', 'inquiry.sqlite'), 'inq', 'utf8');
    writeFileSync(
      path.join(SOURCE_PATH, '.closure', 'inquiry', 'inquiry.sqlite-wal'),
      'inq-wal',
      'utf8',
    );

    repository.getProject.mockImplementation((p: string) =>
      p === SOURCE_PATH ? projectRecord() : undefined,
    );
    repository.ensureProject.mockImplementation((input: any) =>
      projectRecord({
        projectId: '00002',
        name: input.name,
        localFingerprint: input.localFingerprint,
        path: input.path,
      }),
    );

    const result = await duplicateProject(SOURCE_PATH, 'Clean Copy');
    const targetPath = path.join(TEST_ROOT, 'Clean Copy');

    expect(result).toMatchObject({ ok: true, project: { projectId: '00002' } });
    expect(existsSync(path.join(targetPath, '.closure', 'project.sqlite'))).toBe(false);
    expect(existsSync(path.join(targetPath, '.closure', 'project.sqlite-wal'))).toBe(false);
    expect(existsSync(path.join(targetPath, '.closure', 'project.sqlite-shm'))).toBe(false);
    expect(existsSync(path.join(targetPath, '.closure', 'project.sqlite-journal'))).toBe(false);
    expect(existsSync(path.join(targetPath, '.closure', 'inquiry'))).toBe(false);
  });

  it('rewrites maps/atlas.json workspace & receipt projectId to the new projectId on duplicateProject', async () => {
    const sourceDocument = createEmptyProjectDocument('Atlas Source', 'novel') as any;
    sourceDocument.meta.id = 'src-atlas-doc-id';
    sourceDocument.meta.project_id = '00001';
    saveProject(SOURCE_PATH, sourceDocument);

    const bootstrapCmd = buildBootstrapAtlasCommand('00001', 'author', '源世界图册');
    const applied = applyAtlasCommand(buildEmptyAtlasWorkspace('00001'), bootstrapCmd, {
      check: () => [],
    });
    expect(applied.receipt.status).toBe('applied');
    mkdirSync(path.join(SOURCE_PATH, 'maps'), { recursive: true });
    writeFileSync(
      path.join(SOURCE_PATH, 'maps', 'atlas.json'),
      serializeAtlasDocument(applied.workspace),
      'utf8',
    );

    repository.getProject.mockImplementation((p: string) =>
      p === SOURCE_PATH ? projectRecord() : undefined,
    );
    repository.ensureProject.mockImplementation((input: any) =>
      projectRecord({
        projectId: '00002',
        name: input.name,
        localFingerprint: input.localFingerprint,
        path: input.path,
      }),
    );

    const result = await duplicateProject(SOURCE_PATH, 'Atlas Copy');
    const targetPath = path.join(TEST_ROOT, 'Atlas Copy');
    expect(result).toMatchObject({ ok: true, project: { projectId: '00002' } });

    const copiedRaw = readFileSync(path.join(targetPath, 'maps', 'atlas.json'), 'utf8');
    const readAsNew = readAtlasDocument(copiedRaw, '00002');
    expect(readAsNew.status).toBe('ok');
    if (readAsNew.status === 'ok') {
      expect(readAsNew.workspace.projectId).toBe('00002');
      for (const stored of Object.values(readAsNew.workspace.receipts)) {
        expect(stored.receipt.projectId).toBe('00002');
      }
    }
    expect(readAtlasDocument(copiedRaw, '00001').status).toBe('project-mismatch');
  });

  it('does not block duplicateProject when maps/atlas.json is corrupt non-JSON', async () => {
    const sourceDocument = createEmptyProjectDocument('Corrupt Atlas Source', 'novel') as any;
    sourceDocument.meta.id = 'src-corrupt-atlas-doc';
    sourceDocument.meta.project_id = '00001';
    saveProject(SOURCE_PATH, sourceDocument);
    mkdirSync(path.join(SOURCE_PATH, 'maps'), { recursive: true });
    writeFileSync(path.join(SOURCE_PATH, 'maps', 'atlas.json'), '{not-valid-json', 'utf8');

    repository.getProject.mockImplementation((p: string) =>
      p === SOURCE_PATH ? projectRecord() : undefined,
    );
    repository.ensureProject.mockImplementation((input: any) =>
      projectRecord({
        projectId: '00002',
        name: input.name,
        localFingerprint: input.localFingerprint,
        path: input.path,
      }),
    );

    const result = await duplicateProject(SOURCE_PATH, 'Corrupt Atlas Copy');
    expect(result).toMatchObject({ ok: true, project: { projectId: '00002' } });
  });
});
