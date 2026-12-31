import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import {
  admitRegisteredProjectIdentity,
  assertProjectWorkspacePathAdmission,
} from '../main/bootstrap/identityMigrationStartup';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { closeDb, getDb } from '@closure/storage-engine/db';
import { resolveRegistryStateRoot } from '@closure/storage-engine/db/registryStateRoot';
import { createEmptyProjectDocument, loadProject, saveProject } from '../main/sync';
import { withProjectLock } from '@closure/storage-engine/fs/projectWriteLock';
import { duplicateProject } from '../main/ipc/projectLifecycle';

const fixtureHome = await vi.hoisted(async () => {
  const nodeFs = await import('node:fs');
  const nodeOs = await import('node:os');
  const nodePath = await import('node:path');
  return (
    process.env.HOME ||
    nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), 'closure-identity-migration-home-'))
  );
});

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const homedir = () => fixtureHome;
  return { ...actual, homedir, default: { ...actual, homedir } };
});

vi.mock('electron', () => ({
  app: {
    requestSingleInstanceLock: () => true,
    getPath: (key: string) => path.join(fixtureHome, key),
  },
}));
let root: string;
beforeAll(() => {
  root = fs.mkdtempSync(
    path.join(process.env.IDENTITY_MIGRATION_FIXTURES || require('node:os').tmpdir(), 'r-'),
  );
  allowPath(root);
});
afterAll(() => {
  closeDb();
  revokePath(root);
});
function registered(name: string) {
  const project = path.join(root, name);
  fs.mkdirSync(project);
  const document = createEmptyProjectDocument(name);
  const record = ensureProject({ name, type: 'novel', localFingerprint: project, path: project });
  document.meta.project_id = record.projectId;
  saveProject(project, document);
  return { project, record, document };
}

it('admits a real current-repository project and keeps identity through actual save/reopen', async () => {
  const { project, record, document } = registered('current');
  const admitted = await admitRegisteredProjectIdentity(project);
  expect(admitted).toEqual({ root: path.join(project, '.closure'), kind: 'fresh' });
  expect(getDb().name).toBe(path.join(resolveRegistryStateRoot(), 'projects.db'));
  await withProjectLock(project, () => {
    const next = loadProject(project)!;
    next.meta.logline = '实际仓库写入';
    saveProject(project, next);
  });
  const reopened = loadProject(project)!;
  expect(reopened.meta.id).toBe(document.meta.id);
  expect(reopened.meta.project_id).toBe(record.projectId);
  expect(reopened.meta.logline).toBe('实际仓库写入');
  expect(fs.existsSync(path.join(project, '.orison'))).toBe(false);
  expect((await admitRegisteredProjectIdentity(project)).kind).toBe('existing');
});

it('holds the actual project FIFO before reading identity or creating the new root', async () => {
  const { project } = registered('locked');
  let release!: () => void;
  const held = withProjectLock(
    project,
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
      }),
  );
  await vi.waitFor(() => expect(release).toBeTypeOf('function'));
  const pending = admitRegisteredProjectIdentity(project);
  expect(fs.existsSync(path.join(project, '.closure'))).toBe(false);
  release();
  await held;
  await pending;
  expect(fs.existsSync(path.join(project, '.closure'))).toBe(true);
});

it('refuses a real registry/document mismatch without identity backfill or quarantine', async () => {
  const { project, document } = registered('foreign');
  document.meta.project_id = '99999';
  saveProject(project, document);
  const original = fs.readFileSync(path.join(project, 'project.yaml'));
  await expect(admitRegisteredProjectIdentity(project)).rejects.toMatchObject({
    code: 'foreign-identity',
  });
  expect(fs.readFileSync(path.join(project, 'project.yaml'))).toEqual(original);
  expect(fs.readdirSync(project).sort()).toEqual(['canon', 'project.yaml']);
});

it('migrates old current-repository data through the real owner holds', async () => {
  const { project } = registered('old');
  const old = path.join(project, '.orison');
  fs.mkdirSync(old);
  const source = Buffer.from('原件 .orison 保留');
  fs.writeFileSync(path.join(old, 'manual.md'), source);
  await admitRegisteredProjectIdentity(project);
  expect(fs.readFileSync(path.join(project, '.closure', 'manual.md'))).toEqual(source);
  expect(fs.existsSync(old)).toBe(false);
});

it('refuses dual roots before registration or any identity creation', () => {
  const project = path.join(root, 'dual');
  fs.mkdirSync(project);
  fs.mkdirSync(path.join(project, '.orison'));
  fs.mkdirSync(path.join(project, '.closure'));
  expect(() => assertProjectWorkspacePathAdmission(project)).toThrow('Both workspace roots');
  expect(fs.readdirSync(project).sort()).toEqual(['.closure', '.orison']);
});

it('copies through the actual lifecycle with a new identity and excludes runtime, budget and migration backups', async () => {
  const { project, record, document } = registered('copy-source');
  await admitRegisteredProjectIdentity(project);
  for (const relative of [
    '.closure/runtime/lease.json',
    '.closure/run-budget-plans.json',
    '.closure-migration-old/backup/native.sqlite',
  ]) {
    const file = path.join(project, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'do not copy');
  }
  fs.writeFileSync(path.join(project, '.closure', 'config-note.txt'), 'retain owned configuration');
  const result = await duplicateProject(project, 'copy-target');
  expect(result.ok).toBe(true);
  if (!result.ok || !result.project) throw new Error('Actual project duplication failed');
  const target = result.project.path;
  const copied = loadProject(target)!;
  expect(copied.meta.id).not.toBe(document.meta.id);
  expect(copied.meta.project_id).not.toBe(record.projectId);
  expect(fs.existsSync(path.join(target, '.closure', 'runtime'))).toBe(false);
  expect(fs.existsSync(path.join(target, '.closure', 'run-budget-plans.json'))).toBe(false);
  expect(fs.existsSync(path.join(target, '.closure-migration-old'))).toBe(false);
  expect(fs.readFileSync(path.join(target, '.closure', 'config-note.txt'), 'utf8')).toBe(
    'retain owned configuration',
  );
  expect(loadProject(project)!.meta.id).toBe(document.meta.id);
});
