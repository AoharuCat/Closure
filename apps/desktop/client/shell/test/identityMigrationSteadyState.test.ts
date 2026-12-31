import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import { getLoadablePath } from '@photostructure/sqlite-vec';
import { createModels } from '@earendil-works/pi-ai';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createRegistry, defineExtension, defineTask } from '@earendil-works/pi-durable';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import type { IpcMainInvokeEvent } from 'electron';

const state = vi.hoisted(() => ({
  home: process.env.HOME ?? process.env.USERPROFILE ?? '',
  legacy: false,
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
}));
vi.mock('node:os', async (original) => ({
  ...(await original<typeof import('node:os')>()),
  homedir: () => state.home,
}));
vi.mock('@closure/storage-engine/db/registryStateRoot', () => ({
  resolveRegistryStateRoot: () =>
    path.join(state.home, state.legacy ? '.orison' : '.closure', 'data'),
}));
vi.mock('electron', () => ({
  app: {
    requestSingleInstanceLock: () => true,
    isPackaged: false,
    getPath: (key: string) => path.join(state.home, key),
    on() {},
  },
  ipcMain: {
    handle: (name: string, handler: (...args: unknown[]) => unknown) =>
      state.handlers.set(name, handler),
  },
  BrowserWindow: { getAllWindows: () => [] },
  dialog: {},
  shell: {},
}));

import { createEmptyProjectDocument, loadProject, saveProject } from '../main/sync';
import { createWorkflowRuntime } from '../../../agent/src/runtime/workflow';
import { closeDb as closeSessions, closeAllDbs } from '../../../agent/src/agent/persistence';
import {
  allowPath,
  revokePath,
  initProjectsRoot,
  getProjectsRoot,
} from '@closure/shell-core/core/pathGuard';
import { closeDb, getDb } from '@closure/storage-engine/db';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import * as projectRepository from '@closure/storage-engine/db/projectRepository';
import { isSqliteVecAvailable } from '@closure/storage-engine/db/sqliteVecLoader';
import { registerProjectIpc } from '../main/ipc/projectIpc';
import { registerAgentIpc } from '../main/ipc/agentIpc';
import { reconcileStaleProjectRuns } from '../main/ipc/agentIpc/bgRunReconciler';
import { duplicateProject } from '../main/ipc/projectLifecycle';
import { withProjectIdentityMaintenance } from '@closure/storage-engine/fs/projectWriteLock';
import {
  ensureDialogueHost,
  closeDialogueHostForIdentityMigration,
} from '../main/runtime/piDurable/dialogueHostRegistry';
import {
  openClosurePiDurableRuntime,
  type ClosurePiDurableRuntime,
} from '@closure/pi-runtime-host/runtime/piDurable/factory';
const syntheticPendingStepTask = defineTask<
  {
    executorVersion: string;
    projectPath: string;
    activityId: string;
    stepKey: string;
  },
  { phase: 'execute' },
  void
>({
  name: 'root-check.pendingStep',
  version: 1,
  initial: () => ({ phase: 'execute' }),
  phases: {
    execute: async (_task, runtime, taskContext) => {
      await runtime.commit(
        () => ({ status: 'terminal', outcome: { status: 'completed', result: undefined } }),
        taskContext,
      );
    },
  },
  abort: async (_task, runtime, taskContext) => {
    await runtime.commit(
      () => ({ status: 'terminal', outcome: { status: 'aborted', reason: 'aborted' } }),
      taskContext,
    );
  },
});
import {
  admitOrdinaryIdentityStartup,
  admitRegisteredProjectIdentity,
} from '../main/bootstrap/identityMigrationStartup';
import { completedWorkspaceMigration } from '@closure/storage-engine/fs/identityMigrationProof';
import { captureGlobalMaterialStartup } from '../main/bootstrap/globalMaterialFirstRelease';
import * as globalNative from '../main/runtime/piDurable/globalMaterialOwner';
import * as readers from '../main/bootstrap/globalMaterialLegacyState';

let root: string;
const runtimes = new Set<ClosurePiDurableRuntime>();
const owners = new Set<globalNative.GlobalMaterialOwnerRuntime>();
const hosts = new Set<string>();
const homeBefore = state.home;
beforeAll(() => {
  const parent = fs.realpathSync.native(
    process.env.IDENTITY_MIGRATION_FIXTURES || require('node:os').tmpdir(),
  );
  root = fs.mkdtempSync(path.join(parent, 'steady-'));
  allowPath(root);
  initProjectsRoot(path.join(root, 'Documents'));
  fs.mkdirSync(getProjectsRoot(), { recursive: true });
  registerProjectIpc();
  registerAgentIpc(() => null);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await state.handlers.get('project:unwatch')!(event());
  for (const project of hosts)
    await withProjectIdentityMaintenance(project, () =>
      closeDialogueHostForIdentityMigration(project),
    );
  hosts.clear();
  for (const runtime of runtimes) await runtime.close();
  runtimes.clear();
  for (const owner of owners) await owner.closeForMaintenance();
  owners.clear();
  closeAllDbs();
  closeDb();
  state.home = homeBefore;
  state.legacy = false;
});
afterAll(() => revokePath(root));
function registered(name: string) {
  const project = path.join(getProjectsRoot(), name);
  fs.mkdirSync(project);
  const doc = createEmptyProjectDocument(name);
  const record = ensureProject({ name, type: 'novel', localFingerprint: project, path: project });
  doc.meta.project_id = record.projectId;
  saveProject(project, doc);
  return { project, workId: doc.meta.id, registryId: record.projectId };
}
async function native(f: ReturnType<typeof registered>, legacy: boolean, create: boolean) {
  const file = path.join(f.project, legacy ? '.orison' : '.closure', 'runtime/pi-durable.sqlite');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const registry = createRegistry();
  registry.install(
    defineExtension({ name: 'root-check-real-activity', tasks: [syntheticPendingStepTask] }),
  );
  const runtime = await openClosurePiDurableRuntime({
    dbPath: file,
    projectPath: f.project,
    openMode: create ? 'create' : 'existing-only',
    ownerId: 'root-check-owned',
    actor: 'desktop-main',
    registry,
    ownerScope: {
      kind: 'project',
      projectPath: f.project,
      workId: f.workId,
      registryId: f.registryId,
    },
    models: createModels({
      authContext: { env: async () => undefined, fileExists: async () => false },
    }),
  });
  runtimes.add(runtime);
  return { runtime, file };
}
async function close(runtime: ClosurePiDurableRuntime) {
  await runtime.close();
  runtimes.delete(runtime);
}
async function migrated(name: string) {
  const f = registered(name),
    { runtime } = await native(f, true, true);
  await close(runtime);
  await admitRegisteredProjectIdentity(f.project);
  return f;
}
function read<T>(file: string, inspect: (db: Database.Database) => T): T {
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    return inspect(db);
  } finally {
    db.close();
  }
}
function event(): IpcMainInvokeEvent {
  const mainFrame = {};
  return {
    sender: { id: 81, mainFrame, isDestroyed: () => false, once() {} },
    senderFrame: mainFrame,
  } as unknown as IpcMainInvokeEvent;
}
function userHome(name: string) {
  closeDb();
  const home = path.join(root, name);
  fs.mkdirSync(home);
  state.home = home;
  state.legacy = true;
  return home;
}
const hash = (file: string) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

it('completed project proof permits actual watch/re-registration/duplicate while the same normal host stays live', async () => {
  const f = await migrated('watched-live'),
    host = await ensureDialogueHost(f.project);
  hosts.add(f.project);
  const mapping = await host.ensureLocalSessionConversation({
    projectPath: f.project,
    sessionId: 'normal-session',
  });
  const caller = event();
  await state.handlers.get('project:watch')!(caller, f.project);
  await state.handlers.get('project:ensure-registration')!(caller, {
    name: 'watched-live',
    type: 'novel',
    path: f.project,
    localFingerprint: f.project,
  });
  await state.handlers.get('project:watch')!(caller, f.project);
  const duplicate = await duplicateProject(f.project, 'watched-copy');
  expect(duplicate).toMatchObject({ ok: true });
  expect(loadProject(path.join(getProjectsRoot(), 'watched-copy'))!.meta.id).not.toBe(f.workId);
  expect(await ensureDialogueHost(f.project)).toBe(host);
  expect(
    await host.ensureLocalSessionConversation({
      projectPath: f.project,
      sessionId: 'normal-session',
    }),
  ).toEqual(mapping);
  expect(completedWorkspaceMigration(f.project, 'project').record.phase).toBe('complete');
});

it('completed project proof admits persisted real work with Harness scheduling paused and normal native reopen/write', async () => {
  const f = await migrated('paused-recovery'),
    { runtime, file } = await native(f, false, false);
  const task = await runtime.harness.commit(async (tx) => {
    const conversation = await tx.createConversation({ ownership: { kind: 'ownerless' } });
    return tx.createTask(
      syntheticPendingStepTask,
      {
        executorVersion: 'root-check-v1',
        projectPath: f.project,
        activityId: 'retained-activity',
        stepKey: 'retained-step',
      },
      { ownership: { kind: 'conversation' }, conversationId: conversation.id, background: true },
    );
  }, BACKGROUND_CONTEXT);
  expect((await runtime.harness.inspect(BACKGROUND_CONTEXT)).scheduling).toBe('paused');
  expect((await runtime.harness.getTask(task, BACKGROUND_CONTEXT))?.state.status).toBe('pending');
  await close(runtime);
  const retained = read(file, (db) =>
    db.prepare('SELECT record FROM tasks WHERE id=?').get(Number(task)),
  );
  await admitRegisteredProjectIdentity(f.project);
  expect(
    read(file, (db) => db.prepare('SELECT record FROM tasks WHERE id=?').get(Number(task))),
  ).toEqual(retained);
  const host = await ensureDialogueHost(f.project);
  hosts.add(f.project);
  expect(
    (
      await host.ensureLocalSessionConversation({
        projectPath: f.project,
        sessionId: 'recovered-write',
      })
    ).conversationId,
  ).toBeTruthy();
  expect(loadProject(f.project)!.meta.id).toBe(f.workId);
});

it('user migration before global initialization permits real explicit initialization and the next ordinary startup with identical binding', async () => {
  const home = userHome('later-global');
  getDb();
  closeDb();
  fs.mkdirSync(path.join(home, '.orison/materials'));
  state.legacy = false;
  await admitOrdinaryIdentityStartup();
  const startup = captureGlobalMaterialStartup(
    path.join(home, '.closure/data'),
    path.join(home, 'userData'),
  );
  const caller = event(),
    status = startup.getGlobalLibraryStatus!(caller, globalNative, readers);
  expect(status.state).toBe('initializable');
  if (status.state !== 'initializable') throw new Error(JSON.stringify(status));
  const owner = await startup.initializeGlobalLibrary!(
    caller,
    status.snapshotKey,
    globalNative,
    () => {},
    readers,
  );
  owners.add(owner);
  const binding = structuredClone(owner.binding);
  expect(binding.canonicalRegistryStateRoot).toBe(path.join(home, '.closure/data'));
  // A live ordinary owner must not be inspected or closed by the legacy gate.
  await expect(admitOrdinaryIdentityStartup()).resolves.toMatchObject({ kind: 'existing' });
  owner.captureReadWitness().assertCurrent();
  await owner.closeForMaintenance();
  owners.delete(owner);
  closeDb();
  await expect(admitOrdinaryIdentityStartup()).resolves.toMatchObject({ kind: 'existing' });
  const reopened = await captureGlobalMaterialStartup(
    path.join(home, '.closure/data'),
    path.join(home, 'userData'),
  ).openOwner();
  owners.add(reopened);
  expect(reopened.binding).toEqual(binding);
  reopened.captureReadWitness().assertCurrent();
});

it('completed proof rejects dual roots without removing either original', async () => {
  const f = await migrated('dual-after-complete');
  fs.mkdirSync(path.join(f.project, '.orison'));
  await expect(admitRegisteredProjectIdentity(f.project)).rejects.toMatchObject({
    code: 'conflict',
  });
  expect(fs.existsSync(path.join(f.project, '.orison'))).toBe(true);
  expect(fs.existsSync(path.join(f.project, '.closure/runtime/pi-durable.sqlite'))).toBe(true);
});
it.each(['corrupt', 'foreign'] as const)(
  'completed %s proof refuses before live native teardown',
  async (kind) => {
    const f = await migrated('proof-' + kind),
      host = await ensureDialogueHost(f.project);
    hosts.add(f.project);
    const file = path.join(f.project, '.closure-identity-migration.json'),
      original = fs.readFileSync(file);
    const altered = JSON.parse(original.toString());
    altered.identity = 'foreign-original';
    fs.writeFileSync(file, kind === 'corrupt' ? '{' : JSON.stringify(altered));
    await expect(admitRegisteredProjectIdentity(f.project)).rejects.toMatchObject({
      code: kind === 'corrupt' ? 'unsupported-format' : 'foreign-identity',
    });
    fs.writeFileSync(file, original);
    expect(await ensureDialogueHost(f.project)).toBe(host);
  },
);

it('incomplete staged migration still restores and recovers the same native bytes', async () => {
  const f = registered('incomplete-restart'),
    { runtime, file } = await native(f, true, true);
  await close(runtime);
  const original = fs.readFileSync(file),
    rename = fs.renameSync;
  let failed = false;
  const fault = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    if (
      !failed &&
      String(from).endsWith(path.sep + 'stage') &&
      String(to).endsWith(path.sep + '.closure')
    ) {
      failed = true;
      throw new Error('root-check-once-publish');
    }
    rename(from, to);
  });
  await expect(admitRegisteredProjectIdentity(f.project)).rejects.toThrow(
    'root-check-once-publish',
  );
  fault.mockRestore();
  await admitRegisteredProjectIdentity(f.project);
  expect(fs.readFileSync(path.join(f.project, '.closure/runtime/pi-durable.sqlite'))).toEqual(
    original,
  );
});

async function legacySessions(name: string) {
  const f = registered(name),
    { runtime } = await native(f, true, true);
  await close(runtime);
  const workflow = createWorkflowRuntime();
  workflow.createSession({ agentName: 'writer', projectPath: f.project, mode: 'discussion' });
  closeSessions(f.project);
  const current = path.join(f.project, '.closure');
  fs.renameSync(path.join(current, 'sessions'), path.join(f.project, '.orison/sessions'));
  fs.rmdirSync(current);
  return { ...f, file: path.join(f.project, '.orison/sessions/index.db') };
}
it('startup reconciliation migrates the old project before session discovery and normal project watch', async () => {
  const f = await legacySessions('startup-before-sessions');
  const sessionBytes = fs.readFileSync(f.file);
  const nativeBytes = fs.readFileSync(path.join(f.project, '.orison/runtime/pi-durable.sqlite'));
  const documentBytes = fs.readFileSync(path.join(f.project, 'project.yaml'));
  expect(fs.existsSync(path.join(f.project, '.closure'))).toBe(false);

  vi.spyOn(projectRepository, 'listProjects').mockReturnValue([
    projectRepository.getProject(f.project)!,
  ]);
  await reconcileStaleProjectRuns();

  const proof = completedWorkspaceMigration(f.project, 'project', `${f.workId}:${f.registryId}`);
  expect(fs.readFileSync(path.join(proof.backup, 'sessions/index.db'))).toEqual(sessionBytes);
  expect(fs.readFileSync(path.join(proof.backup, 'runtime/pi-durable.sqlite'))).toEqual(
    nativeBytes,
  );
  expect(fs.readFileSync(path.join(proof.root, 'runtime/pi-durable.sqlite'))).toEqual(nativeBytes);
  expect(fs.readFileSync(path.join(f.project, 'project.yaml'))).toEqual(documentBytes);
  expect(fs.existsSync(path.join(f.project, '.orison'))).toBe(false);
  await state.handlers.get('project:watch')!(event(), f.project);
  expect(loadProject(f.project)!.meta).toMatchObject({ id: f.workId, project_id: f.registryId });
});
it('session listing before project watch migrates the old project before opening its session index', async () => {
  const f = await legacySessions('list-before-watch');
  const sessionBytes = fs.readFileSync(f.file);
  const originalIds = read(f.file, (db) => db.prepare('SELECT id FROM sessions ORDER BY id').all());
  expect(originalIds.length).toBeGreaterThan(0);

  const listed = (await state.handlers.get('agent:list-sessions')!(event(), f.project)) as {
    sessions: { id: string }[];
  };

  const proof = completedWorkspaceMigration(f.project, 'project', `${f.workId}:${f.registryId}`);
  expect(fs.readFileSync(path.join(proof.backup, 'sessions/index.db'))).toEqual(sessionBytes);
  expect(listed.sessions.map((session) => session.id).sort()).toEqual(
    originalIds.map((row) => (row as { id: string }).id),
  );
  expect(fs.existsSync(path.join(f.project, '.orison'))).toBe(false);
  await state.handlers.get('project:watch')!(event(), f.project);
  expect(loadProject(f.project)!.meta).toMatchObject({ id: f.workId, project_id: f.registryId });
});
it('startup session discovery and project open preserve and refuse genuinely preexisting workspace roots', async () => {
  const f = registered('preexisting-dual');
  const legacy = path.join(f.project, '.orison'),
    current = path.join(f.project, '.closure');
  fs.mkdirSync(legacy);
  fs.mkdirSync(current);
  fs.writeFileSync(path.join(legacy, 'manual.txt'), 'original old root');
  fs.writeFileSync(path.join(current, 'manual.txt'), 'independent current root');
  const originalNames = fs.readdirSync(f.project).sort();
  const documentBytes = fs.readFileSync(path.join(f.project, 'project.yaml'));

  vi.spyOn(projectRepository, 'listProjects').mockReturnValue([
    projectRepository.getProject(f.project)!,
  ]);
  await reconcileStaleProjectRuns(); // Existing startup catch logs refusal; no discovery follows.
  await expect(
    state.handlers.get('agent:list-sessions')!(event(), f.project),
  ).rejects.toMatchObject({ code: 'conflict' });
  await expect(state.handlers.get('project:watch')!(event(), f.project)).rejects.toMatchObject({
    code: 'conflict',
  });

  expect(fs.readdirSync(f.project).sort()).toEqual(originalNames);
  expect(fs.readdirSync(legacy)).toEqual(['manual.txt']);
  expect(fs.readdirSync(current)).toEqual(['manual.txt']);
  expect(fs.readFileSync(path.join(legacy, 'manual.txt'), 'utf8')).toBe('original old root');
  expect(fs.readFileSync(path.join(current, 'manual.txt'), 'utf8')).toBe(
    'independent current root',
  );
  expect(fs.readFileSync(path.join(f.project, 'project.yaml'))).toEqual(documentBytes);
});
it.each(['WAL', 'DELETE'] as const)(
  'refuses an actual legacy session index with an active %s writer before raw copy',
  async (mode) => {
    const f = await legacySessions('sessions-' + mode),
      db = new Database(f.file);
    try {
      db.pragma('journal_mode=' + mode);
      db.exec('BEGIN IMMEDIATE');
      db.prepare('UPDATE sessions SET title=?').run('uncommitted owned writer');
      if (mode === 'WAL') db.exec('COMMIT'); // Retained committed frames, connection still open.
      const suffix = mode === 'WAL' ? '-wal' : '-journal';
      expect(fs.statSync(f.file + suffix).size).toBeGreaterThan(0);
      await expect(admitRegisteredProjectIdentity(f.project)).rejects.toMatchObject({
        code: 'busy',
        message: 'identity-migration-database-not-closed',
      });
      expect(fs.existsSync(path.join(f.project, '.closure'))).toBe(false);
      expect(fs.readdirSync(f.project).some((n) => n.startsWith('.closure-migration-'))).toBe(
        false,
      );
    } finally {
      if (db.inTransaction) db.exec('ROLLBACK');
      db.close();
    }
  },
);
it('migrates an actual closed production session index with original bytes intact', async () => {
  const f = await legacySessions('sessions-closed'),
    original = fs.readFileSync(f.file);
  await admitRegisteredProjectIdentity(f.project);
  expect(fs.readFileSync(path.join(f.project, '.closure/sessions/index.db'))).toEqual(original);
  const proof = completedWorkspaceMigration(f.project, 'project');
  expect(fs.readFileSync(path.join(proof.backup, 'sessions/index.db'))).toEqual(original);
});
it('refuses a corrupt legacy session index with its original SQLite cause and leaves the project untouched', async () => {
  const f = await legacySessions('sessions-corrupt');
  fs.copyFileSync(f.file, f.file + '.preserved');
  fs.writeFileSync(f.file, 'owned corrupt sqlite');
  await expect(admitRegisteredProjectIdentity(f.project)).rejects.toMatchObject({
    code: 'unsupported-format',
    cause: { code: 'SQLITE_NOTADB' },
  });
  expect(fs.readFileSync(f.file, 'utf8')).toBe('owned corrupt sqlite');
  expect(fs.existsSync(path.join(f.project, '.closure'))).toBe(false);
});
it.each(['missing', 'corrupt'] as const)(
  'user %s registry yields typed refusal retaining the actual filesystem/SQLite cause',
  async (kind) => {
    const home = userHome('registry-' + kind);
    fs.mkdirSync(path.join(home, '.orison/data'), { recursive: true });
    if (kind === 'corrupt')
      fs.writeFileSync(path.join(home, '.orison/data/projects.db'), 'owned invalid header');
    await expect(admitOrdinaryIdentityStartup()).rejects.toMatchObject({
      name: 'IdentityMigrationRefusal',
      code: 'unsupported-format',
      cause: { code: kind === 'missing' ? 'ENOENT' : 'SQLITE_NOTADB' },
    });
    expect(fs.existsSync(path.join(home, '.closure'))).toBe(false);
  },
);
it('native schema errors remain typed refusals with the original SQLite error', async () => {
  const f = registered('schema-invalid'),
    { runtime, file } = await native(f, true, true);
  await close(runtime);
  fs.copyFileSync(file, file + '.preserved');
  const db = new Database(file);
  db.exec('DROP TABLE closure_pi_attempts');
  db.close();
  await expect(admitRegisteredProjectIdentity(f.project)).rejects.toMatchObject({
    code: 'unsupported-format',
    cause: { code: 'SQLITE_ERROR' },
  });
  expect(fs.existsSync(path.join(f.project, '.closure'))).toBe(false);
});
it('qualifies real legacy vec0 projects.db on the inspection connection without changing bytes, tables or shared availability', async () => {
  const home = userHome('legacy-vec'),
    db = getDb();
  db.loadExtension(getLoadablePath());
  db.exec('CREATE VIRTUAL TABLE entry_vec USING vec0(embedding float[4])');
  db.prepare('INSERT INTO entry_vec(rowid,embedding) VALUES(1,?)').run(
    Buffer.from(new Float32Array([1, 2, 3, 4]).buffer),
  );
  closeDb();
  expect(isSqliteVecAvailable()).toBe(false);
  const original = path.join(home, '.orison/data/projects.db'),
    digest = hash(original);
  state.legacy = false;
  await admitOrdinaryIdentityStartup();
  const moved = path.join(home, '.closure/data/projects.db');
  expect(hash(moved)).toBe(digest);
  expect(isSqliteVecAvailable()).toBe(false);
  read(moved, (inspected) => {
    inspected.loadExtension(getLoadablePath());
    expect(inspected.prepare('SELECT count(*) AS n FROM entry_vec').get()).toEqual({ n: 1 });
  });
  const proof = completedWorkspaceMigration(home, 'user');
  expect(hash(path.join(proof.backup, 'data/projects.db'))).toBe(digest);
});
