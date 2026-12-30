import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { IpcMainInvokeEvent } from 'electron';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { rmBestEffort } from './rmBestEffort';

const state = vi.hoisted(() => ({
  home: '',
  handlers: new Map<string, (...args: unknown[]) => Promise<unknown>>(),
}));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const homedir = () => state.home;
  return { ...actual, homedir, default: { ...actual, homedir } };
});

vi.mock('@closure/storage-engine/db/registryStateRoot', () => ({
  resolveRegistryStateRoot: () => path.join(state.home, '.closure', 'data'),
}));

vi.mock('electron', () => ({
  app: {
    requestSingleInstanceLock: () => true,
    isPackaged: false,
    getPath: (key: string) => path.join(state.home, key),
    on() {},
  },
  ipcMain: {
    handle: (name: string, handler: (...args: unknown[]) => Promise<unknown>) =>
      state.handlers.set(name, handler),
  },
  BrowserWindow: { getAllWindows: () => [] },
  dialog: {},
  shell: {},
}));

import { closeDb, getDb } from '@closure/storage-engine/db';
import * as projectRepository from '@closure/storage-engine/db/projectRepository';
import { allowPath, initProjectsRoot, revokePath } from '@closure/shell-core/core/pathGuard';
import { registerProjectIpc } from '../main/ipc/projectIpc';
import { createEmptyProjectDocument, loadProject, saveProject } from '../main/sync';

let root = '';
let projectsRoot = '';

function makeCaller(): IpcMainInvokeEvent {
  const mainFrame = { isDestroyed: () => false };
  return {
    sender: { id: 40, mainFrame, isDestroyed: () => false, once() {} },
    senderFrame: mainFrame,
  } as unknown as IpcMainInvokeEvent;
}

function invoke<T = unknown>(channel: string, ...args: unknown[]): Promise<T> {
  const handler = state.handlers.get(channel);
  if (!handler) throw new Error(`Missing IPC handler: ${channel}`);
  return handler(makeCaller(), ...args) as Promise<T>;
}

describe('project:ensure-registration lifecycle & fail-closed guards', () => {
  beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'closure-ensure-reg-'));
    state.home = path.join(root, 'home');
    projectsRoot = path.join(root, 'projects');
    fs.mkdirSync(state.home, { recursive: true });
    fs.mkdirSync(projectsRoot, { recursive: true });
    initProjectsRoot(projectsRoot);
    allowPath(projectsRoot);
    registerProjectIpc();
  });

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(() => {
    closeDb();
    revokePath(projectsRoot);
    rmBestEffort(root);
  });

  it('retires stale active orphan row for recreated empty dir, mints fresh projectId, saves meta, and opens shell', async () => {
    const projectDir = path.join(projectsRoot, 'recreated-book');
    const oldRecord = projectRepository.ensureProject({
      name: 'Deleted Old Book',
      type: 'novel',
      localFingerprint: projectDir,
      path: projectDir,
    });
    fs.mkdirSync(projectDir, { recursive: true });

    const registered = await invoke<{ projectId: string; name: string; type: string }>(
      'project:ensure-registration',
      {
        projectId: oldRecord.projectId,
        name: 'Brand New Book',
        type: 'novel',
        localFingerprint: projectDir,
        path: projectDir,
      },
    );

    expect(registered.projectId).toBeTruthy();
    expect(registered.projectId).not.toBe(oldRecord.projectId);
    expect(registered.name).toBe('Brand New Book');

    const retiredOld = projectRepository.getProjectById(oldRecord.projectId);
    expect(retiredOld?.deletedAt).toBeTruthy();
    expect(retiredOld?.localFingerprint).toContain(`__archived__:${oldRecord.projectId}:`);

    const activeRow = getDb()
      .prepare('SELECT project_id, deleted_at FROM projects WHERE local_fingerprint = ?')
      .get(projectRepository.normalizeProjectRegistryPath(projectDir)) as {
      project_id: string;
      deleted_at: string | null;
    };
    expect(activeRow.project_id).toBe(registered.projectId);
    expect(activeRow.deleted_at).toBeNull();

    const saveRes = await invoke<{ ok: boolean; error?: string }>('project:save-meta', projectDir, {
      name: 'Brand New Book',
      type: 'novel',
      projectId: registered.projectId,
    });
    expect(saveRes).toEqual({ ok: true });
    expect(loadProject(projectDir)?.meta.project_id).toBe(registered.projectId);

    const shellRes = await invoke<{ projectId: string; meta: { name?: string } }>(
      'project:open-shell',
      projectDir,
    );
    expect(shellRes.projectId).toBe(registered.projectId);
    expect(shellRes.meta.name).toBe('Brand New Book');
  });

  it('refuses missing manifest when .closure or .orison exists without retiring active registration', async () => {
    for (const wsName of ['.closure', '.orison'] as const) {
      const projectDir = path.join(projectsRoot, `partial-${wsName.slice(1)}`);
      fs.mkdirSync(path.join(projectDir, wsName), { recursive: true });
      const record = projectRepository.ensureProject({
        name: `Partial ${wsName}`,
        type: 'novel',
        localFingerprint: projectDir,
        path: projectDir,
      });

      await expect(
        invoke('project:ensure-registration', {
          name: `Partial ${wsName}`,
          type: 'novel',
          localFingerprint: projectDir,
          path: projectDir,
        }),
      ).rejects.toMatchObject({
        code: 'missing',
        message: 'project-registration-manifest-missing',
      });

      expect(projectRepository.getProjectById(record.projectId)?.deletedAt).toBeUndefined();
    }
  });

  it('refuses missing manifest when migration journal exists without retiring active registration', async () => {
    const projectDir = path.join(projectsRoot, 'partial-journal');
    fs.mkdirSync(projectDir, { recursive: true });
    fs.writeFileSync(path.join(projectDir, '.closure-identity-migration.json'), '{}');
    const record = projectRepository.ensureProject({
      name: 'Partial Journal',
      type: 'novel',
      localFingerprint: projectDir,
      path: projectDir,
    });

    await expect(
      invoke('project:ensure-registration', {
        name: 'Partial Journal',
        type: 'novel',
        localFingerprint: projectDir,
        path: projectDir,
      }),
    ).rejects.toMatchObject({
      code: 'missing',
      message: 'project-registration-manifest-missing',
    });

    expect(projectRepository.getProjectById(record.projectId)?.deletedAt).toBeUndefined();
  });

  it('keeps fail-closed refusal for mismatched or project_id-less project.yaml', async () => {
    const mismatchedDir = path.join(projectsRoot, 'mismatched-manifest');
    fs.mkdirSync(mismatchedDir, { recursive: true });
    const mismatchedRecord = projectRepository.ensureProject({
      name: 'Mismatched',
      type: 'novel',
      localFingerprint: mismatchedDir,
      path: mismatchedDir,
    });
    const mismatchedDoc = createEmptyProjectDocument('Mismatched');
    mismatchedDoc.meta.project_id = '99999';
    saveProject(mismatchedDir, mismatchedDoc);

    await expect(
      invoke('project:ensure-registration', {
        name: 'Mismatched',
        type: 'novel',
        localFingerprint: mismatchedDir,
        path: mismatchedDir,
      }),
    ).rejects.toMatchObject({ code: 'foreign-identity' });
    expect(projectRepository.getProjectById(mismatchedRecord.projectId)?.deletedAt).toBeUndefined();

    const missingIdDir = path.join(projectsRoot, 'missing-id-manifest');
    fs.mkdirSync(missingIdDir, { recursive: true });
    const missingIdRecord = projectRepository.ensureProject({
      name: 'MissingId',
      type: 'novel',
      localFingerprint: missingIdDir,
      path: missingIdDir,
    });
    const missingIdDoc = createEmptyProjectDocument('MissingId');
    delete missingIdDoc.meta.project_id;
    saveProject(missingIdDir, missingIdDoc);

    await expect(
      invoke('project:ensure-registration', {
        name: 'MissingId',
        type: 'novel',
        localFingerprint: missingIdDir,
        path: missingIdDir,
      }),
    ).rejects.toMatchObject({ code: 'foreign-identity' });
    expect(projectRepository.getProjectById(missingIdRecord.projectId)?.deletedAt).toBeUndefined();
  });

  it('throws cleanly when retiring an orphan row fails instead of falling through', async () => {
    const projectDir = path.join(projectsRoot, 'retire-fail');
    fs.mkdirSync(projectDir, { recursive: true });
    projectRepository.ensureProject({
      name: 'Retire Fail',
      type: 'novel',
      localFingerprint: projectDir,
      path: projectDir,
    });
    vi.spyOn(projectRepository, 'archiveProject').mockReturnValueOnce(false);

    await expect(
      invoke('project:ensure-registration', {
        name: 'Retire Fail',
        type: 'novel',
        localFingerprint: projectDir,
        path: projectDir,
      }),
    ).rejects.toThrow('project-registration-orphan-retire-failed');
  });

  it('refuses non-existent and symlink/junction directories without archiving active row', async () => {
    const missingDir = path.join(projectsRoot, 'unmounted-or-missing-dir');
    const missingRecord = projectRepository.ensureProject({
      name: 'Missing Dir Book',
      type: 'novel',
      localFingerprint: missingDir,
      path: missingDir,
    });

    await expect(
      invoke('project:ensure-registration', {
        name: 'Missing Dir Book',
        type: 'novel',
        localFingerprint: missingDir,
        path: missingDir,
      }),
    ).rejects.toMatchObject({
      code: 'missing',
      message: 'project-registration-directory-missing',
    });
    expect(projectRepository.getProjectById(missingRecord.projectId)?.deletedAt).toBeUndefined();

    const realTarget = path.join(projectsRoot, 'symlink-real-target');
    const linkDir = path.join(projectsRoot, 'symlink-project-dir');
    fs.mkdirSync(realTarget, { recursive: true });
    fs.symlinkSync(realTarget, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
    const linkRecord = projectRepository.ensureProject({
      name: 'Symlink Book',
      type: 'novel',
      localFingerprint: linkDir,
      path: linkDir,
    });

    await expect(
      invoke('project:ensure-registration', {
        name: 'Symlink Book',
        type: 'novel',
        localFingerprint: linkDir,
        path: linkDir,
      }),
    ).rejects.toThrow();
    expect(projectRepository.getProjectById(linkRecord.projectId)?.deletedAt).toBeUndefined();
  });

  it('refuses directory missing project.yaml and .closure when user data chapters/ exists', async () => {
    const projectDir = path.join(projectsRoot, 'data-without-manifest');
    fs.mkdirSync(path.join(projectDir, 'chapters'), { recursive: true });
    fs.writeFileSync(path.join(projectDir, 'chapters', 'ch-0001.md'), '# Chapter 1\n');
    const record = projectRepository.ensureProject({
      name: 'Existing Chapters Book',
      type: 'novel',
      localFingerprint: projectDir,
      path: projectDir,
    });

    await expect(
      invoke('project:ensure-registration', {
        name: 'Existing Chapters Book',
        type: 'novel',
        localFingerprint: projectDir,
        path: projectDir,
      }),
    ).rejects.toMatchObject({
      code: 'missing',
      message: 'project-registration-manifest-missing',
    });
    expect(projectRepository.getProjectById(record.projectId)?.deletedAt).toBeUndefined();
  });

  it('retires orphan row when fresh directory only contains .git, .gitignore, and cover.png', async () => {
    const projectDir = path.join(projectsRoot, 'fresh-allowed-entries');
    const oldRecord = projectRepository.ensureProject({
      name: 'Old Book At Fresh Allowed',
      type: 'novel',
      localFingerprint: projectDir,
      path: projectDir,
    });
    fs.mkdirSync(path.join(projectDir, '.git'), { recursive: true });
    fs.writeFileSync(path.join(projectDir, '.gitignore'), '*.tmp\n');
    fs.writeFileSync(path.join(projectDir, 'cover.png'), 'png');

    const registered = await invoke<{ projectId: string; name: string; type: string }>(
      'project:ensure-registration',
      {
        name: 'Fresh Book',
        type: 'novel',
        localFingerprint: projectDir,
        path: projectDir,
      },
    );

    expect(registered.projectId).toBeTruthy();
    expect(registered.projectId).not.toBe(oldRecord.projectId);
    expect(projectRepository.getProjectById(oldRecord.projectId)?.deletedAt).toBeTruthy();
    expect(projectRepository.getProjectById(registered.projectId)?.deletedAt).toBeUndefined();
  });

  it('serializes concurrent ensure-registration calls and never archives the newly minted id', async () => {
    const projectDir = path.join(projectsRoot, 'concurrent-fresh-book');
    const oldRecord = projectRepository.ensureProject({
      name: 'Old Concurrent Book',
      type: 'novel',
      localFingerprint: projectDir,
      path: projectDir,
    });
    fs.mkdirSync(projectDir, { recursive: true });
    const archiveSpy = vi.spyOn(projectRepository, 'archiveProject');

    const [first, second] = await Promise.all([
      invoke<{ projectId: string; name: string; type: string }>('project:ensure-registration', {
        name: 'Concurrent New Book',
        type: 'novel',
        localFingerprint: projectDir,
        path: projectDir,
      }),
      invoke<{ projectId: string; name: string; type: string }>('project:ensure-registration', {
        name: 'Concurrent New Book',
        type: 'novel',
        localFingerprint: projectDir,
        path: projectDir,
      }),
    ]);

    expect(first.projectId).toBeTruthy();
    expect(first.projectId).not.toBe(oldRecord.projectId);
    expect(second.projectId).toBe(first.projectId);
    expect(archiveSpy).toHaveBeenCalledTimes(1);
    expect(projectRepository.getProjectById(oldRecord.projectId)?.deletedAt).toBeTruthy();
    expect(projectRepository.getProjectById(first.projectId)?.deletedAt).toBeUndefined();
  });
});
