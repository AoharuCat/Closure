import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { createModels } from '@earendil-works/pi-ai';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createEmptyProjectDocument, loadProject, saveProject } from '../main/sync';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { closeDb, getDb } from '@closure/storage-engine/db';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { openClosurePiDurableRuntime } from '@closure/pi-runtime-host/runtime/piDurable/factory';
import {
  admitOrdinaryIdentityStartup,
  admitRegisteredProjectIdentity,
} from '../main/bootstrap/identityMigrationStartup';
import {
  ensureDialogueHost,
  closeDialogueHostForIdentityMigration,
} from '../main/runtime/piDurable/dialogueHostRegistry';
import {
  withProjectIdentityMaintenance,
  withProjectLock,
} from '@closure/storage-engine/fs/projectWriteLock';
import { captureGlobalMaterialStartup } from '../main/bootstrap/globalMaterialFirstRelease';
import * as globalNative from '../main/runtime/piDurable/globalMaterialOwner';
import {
  completedWorkspaceMigration,
  userWorkspaceIdentity,
} from '@closure/storage-engine/fs/identityMigrationProof';
import { readNativeConsumedFile } from '@closure/storage-engine/fs/nativeConsumedFiles';
import { bindGlobalMaterialOwner } from '../main/db/materialIndexer';
import Database from 'better-sqlite3';

const state = vi.hoisted(() => ({ legacy: false, home: undefined as string | undefined }));
vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  const mocked = { ...actual, homedir: () => state.home ?? actual.homedir() };
  return { ...mocked, default: mocked };
});
// This fixture locator selects the previous release's ordinary root only while
// producing old data. Every format/creation/close probe and native owner is real.
vi.mock('@closure/storage-engine/db/registryStateRoot', () => ({
  resolveRegistryStateRoot: () =>
    path.join(state.home ?? os.homedir(), state.legacy ? '.orison' : '.closure', 'data'),
}));
vi.mock('electron', () => ({
  app: {
    requestSingleInstanceLock: () => true,
    getPath: (key: string) => path.join(process.env.HOME!, key),
  },
}));
type Cold = {
  projectPath: string;
  workId: string;
  registryId: string;
  originalConversation: string;
  mappedConversation: string;
  globalHome: string;
  globalBinding: globalNative.GlobalMaterialOwnerRuntime['binding'];
  resultPath: string;
};
const cold: Cold | undefined = process.env.IDENTITY_MIGRATION_COLD_INPUT
  ? JSON.parse(process.env.IDENTITY_MIGRATION_COLD_INPUT)
  : undefined;
let root: string, projectRecord: Omit<Cold, 'globalHome' | 'globalBinding' | 'resultPath'>;
beforeAll(() => {
  root = cold
    ? path.dirname(cold.projectPath)
    : fs.realpathSync.native(
        fs.mkdtempSync(
          path.join(process.env.IDENTITY_MIGRATION_FIXTURES || require('node:os').tmpdir(), 'n-'),
        ),
      );
  allowPath(root);
});
afterAll(() => {
  closeDb();
  revokePath(root);
  vi.unstubAllEnvs();
});
function registered(name: string) {
  const project = path.join(root, name);
  fs.mkdirSync(project);
  const document = createEmptyProjectDocument(name);
  const record = ensureProject({ name, type: 'novel', localFingerprint: project, path: project });
  document.meta.project_id = record.projectId;
  saveProject(project, document);
  return { project, workId: document.meta.id, registryId: record.projectId };
}
const models = () =>
  createModels({ authContext: { env: async () => undefined, fileExists: async () => false } });
async function seed(fixture: ReturnType<typeof registered>) {
  const file = path.join(fixture.project, '.orison', 'runtime', 'pi-durable.sqlite');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const runtime = await openClosurePiDurableRuntime({
    dbPath: file,
    projectPath: fixture.project,
    openMode: 'create',
    ownerId: 'owned-previous-release',
    actor: 'desktop-main',
    ownerScope: {
      kind: 'project',
      projectPath: fixture.project,
      workId: fixture.workId,
      registryId: fixture.registryId,
    },
    models: models(),
  });
  return { runtime, file };
}
async function closeNormal(project: string) {
  await withProjectIdentityMaintenance(project, () =>
    closeDialogueHostForIdentityMigration(project),
  );
}
function selectHome(home: string) {
  closeDb();
  state.home = home;
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
}

if (cold)
  it('cold opens and writes through the normal native consumer and reopens the same global resource', async () => {
    const host = await ensureDialogueHost(cold.projectPath);
    try {
      expect(loadProject(cold.projectPath)!.meta.id).toBe(cold.workId);
      expect(loadProject(cold.projectPath)!.meta.project_id).toBe(cold.registryId);
      expect(
        (
          await host.ensureLocalSessionConversation({
            projectPath: cold.projectPath,
            sessionId: 'normal-session',
          })
        ).conversationId,
      ).toBe(cold.mappedConversation);
      expect(
        (
          await host.ensureLocalSessionConversation({
            projectPath: cold.projectPath,
            sessionId: 'cold-new-write',
          })
        ).conversationId,
      ).not.toBe(cold.mappedConversation);
    } finally {
      await closeNormal(cold.projectPath);
    }
    const retained = new Database(
      path.join(cold.projectPath, '.closure/runtime/pi-durable.sqlite'),
      { readonly: true, fileMustExist: true },
    );
    try {
      expect(
        retained
          .prepare('SELECT 1 FROM conversations WHERE id=?')
          .get(Number(cold.originalConversation)),
      ).toBeTruthy();
    } finally {
      retained.close();
    }
    selectHome(cold.globalHome);
    await admitOrdinaryIdentityStartup();
    const owner = await captureGlobalMaterialStartup(
      path.join(cold.globalHome, '.closure/data'),
      path.join(cold.globalHome, 'userData'),
    ).openOwner();
    try {
      bindGlobalMaterialOwner(owner);
      expect(owner.binding).toEqual(cold.globalBinding);
      expect(owner.resourceRoots.materialsRoot).toBe(
        path.join(cold.globalHome, '.closure/materials'),
      );
      owner.captureReadWitness().assertCurrent();
      fs.writeFileSync(
        cold.resultPath,
        JSON.stringify({
          project: cold.projectPath,
          nativeSession: cold.mappedConversation,
          globalBinding: owner.binding,
          roots: owner.resourceRoots,
        }),
      );
    } finally {
      await owner.closeForMaintenance();
    }
  });
else {
  it('migrates an actual current native store, preserves originals, writes through normal host and repeats safely', async () => {
    const fixture = registered('old-native'),
      { runtime, file } = await seed(fixture);
    const originalConversation = String(
      (
        await runtime.harness.createConversation(
          { ownership: { kind: 'ownerless' } },
          BACKGROUND_CONTEXT,
        )
      ).id,
    );
    await runtime.close();
    await expect(ensureDialogueHost(fixture.project)).rejects.toThrow(
      'project-identity-migration-required',
    );
    const original = fs.readFileSync(file),
      operand = path.join(fixture.project, '.orison', 'original.txt');
    fs.writeFileSync(operand, 'immutable original .orison');
    const consumed = readNativeConsumedFile(operand, fixture.project);
    await admitRegisteredProjectIdentity(fixture.project);
    const proof = completedWorkspaceMigration(
      fixture.project,
      'project',
      `${fixture.workId}:${fixture.registryId}`,
    );
    expect(fs.readFileSync(path.join(proof.backup, 'runtime/pi-durable.sqlite'))).toEqual(original);
    expect(fs.readFileSync(path.join(proof.root, 'runtime/pi-durable.sqlite'))).toEqual(original);
    expect(readNativeConsumedFile(operand, fixture.project).bytes).toEqual(consumed.bytes);
    expect(readNativeConsumedFile(operand, fixture.project).source).toEqual(consumed.source);
    const host = await ensureDialogueHost(fixture.project);
    const mapped = await host.ensureLocalSessionConversation({
      projectPath: fixture.project,
      sessionId: 'normal-session',
    });
    await closeNormal(fixture.project);
    await withProjectLock(fixture.project, () => {
      const document = loadProject(fixture.project)!;
      document.meta.logline = 'normal write after migration';
      saveProject(fixture.project, document);
    });
    await admitRegisteredProjectIdentity(fixture.project);
    expect(loadProject(fixture.project)!.meta.logline).toBe('normal write after migration');
    expect(fs.existsSync(path.join(fixture.project, '.orison'))).toBe(false);
    projectRecord = {
      projectPath: fixture.project,
      workId: fixture.workId,
      registryId: fixture.registryId,
      originalConversation,
      mappedConversation: mapped.conversationId,
    };
  });

  it('refuses an actual still-open native owner before any backup or move', async () => {
    const fixture = registered('live-native'),
      { runtime, file } = await seed(fixture);
    try {
      await expect(admitRegisteredProjectIdentity(fixture.project)).rejects.toMatchObject({
        code: 'busy',
      });
      expect(fs.existsSync(file)).toBe(true);
      expect(fs.existsSync(path.join(fixture.project, '.closure'))).toBe(false);
      expect(
        fs.readdirSync(fixture.project).some((name) => name.startsWith('.closure-migration-')),
      ).toBe(false);
    } finally {
      await runtime.close();
    }
  });

  it('restores and republishes the original after one stage/publish failure', async () => {
    const fixture = registered('restart-native'),
      { runtime, file } = await seed(fixture);
    await runtime.close();
    const original = fs.readFileSync(file),
      rename = fs.renameSync;
    const fail = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (String(from).endsWith(`${path.sep}stage`) && String(to).endsWith(`${path.sep}.closure`))
        throw new Error('once-before-publish');
      rename(from, to);
    });
    try {
      await expect(admitRegisteredProjectIdentity(fixture.project)).rejects.toThrow(
        'once-before-publish',
      );
    } finally {
      fail.mockRestore();
    }
    await admitRegisteredProjectIdentity(fixture.project);
    expect(
      fs.readFileSync(path.join(fixture.project, '.closure/runtime/pi-durable.sqlite')),
    ).toEqual(original);
    expect(completedWorkspaceMigration(fixture.project, 'project').record.phase).toBe('complete');
  });

  it('migrates a real previous-release user namespace and reopens the identical global binding without enrollment', async () => {
    const previousHome = os.homedir(),
      home = path.join(root, 'global-home');
    fs.mkdirSync(home);
    selectHome(home);
    state.legacy = true;
    const oldRoots = {
      registryStateRoot: path.join(home, '.orison/data'),
      materialsRoot: path.join(home, '.orison/materials'),
    };
    const startup = captureGlobalMaterialStartup(
      oldRoots.registryStateRoot,
      path.join(home, 'userData'),
    );
    getDb(); // Actual registry schema/owner, after the original first-creation witness.
    const initialOwner = await startup.openOwner(),
      binding = structuredClone(initialOwner.binding);
    await initialOwner.closeForMaintenance();
    closeDb();
    const foreign = registered('foreign-global-store'),
      foreignFile = path.join(foreign.project, '.orison/runtime/pi-durable.sqlite');
    fs.mkdirSync(path.dirname(foreignFile), { recursive: true });
    fs.copyFileSync(initialOwner.dbPath, foreignFile);
    const foreignBytes = fs.readFileSync(foreignFile);
    await expect(admitRegisteredProjectIdentity(foreign.project)).rejects.toMatchObject({
      code: 'foreign-identity',
      message: 'identity-migration-global-store-in-project',
    });
    expect(fs.readFileSync(foreignFile)).toEqual(foreignBytes);
    expect(fs.existsSync(path.join(foreign.project, '.closure'))).toBe(false);
    closeDb();
    const credentials = Buffer.from([0, 255, 18, 46, 111, 114, 105, 115, 111, 110]);
    fs.mkdirSync(path.join(home, '.orison/model/keys'), { recursive: true });
    fs.writeFileSync(path.join(home, '.orison/model/keys/opaque.enc'), credentials);
    state.legacy = false;
    await admitOrdinaryIdentityStartup();
    const proof = completedWorkspaceMigration(home, 'user', userWorkspaceIdentity(home));
    expect(fs.readFileSync(path.join(proof.backup, 'model/keys/opaque.enc'))).toEqual(credentials);
    expect(fs.readFileSync(path.join(proof.root, 'model/keys/opaque.enc'))).toEqual(credentials);
    const current = captureGlobalMaterialStartup(
      path.join(home, '.closure/data'),
      path.join(home, 'userData'),
    );
    const owner = await current.openOwner();
    try {
      bindGlobalMaterialOwner(owner);
      expect(owner.binding).toEqual(binding);
      owner.captureReadWitness().assertCurrent();
      expect(owner.resourceRoots).toEqual({
        registryStateRoot: path.join(home, '.closure/data'),
        materialsRoot: path.join(home, '.closure/materials'),
      });
      expect(await owner.readDerivedIndexInventory()).toMatchObject({ materials: [] });
    } finally {
      await owner.closeForMaintenance();
      closeDb();
    }
    if (process.env.IDENTITY_MIGRATION_COLD_RECORD)
      fs.writeFileSync(
        process.env.IDENTITY_MIGRATION_COLD_RECORD,
        JSON.stringify({ ...projectRecord, globalHome: home, globalBinding: binding }),
      );
    selectHome(previousHome);
  });
}
