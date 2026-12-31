// Implementation integration checks: actual watch association, authorizer, lock and Git IPC.
// External effects are mocked; fixture directories remain in the owned runner's private TEMP.
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { IpcMainInvokeEvent } from 'electron';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => Promise<unknown>>(),
  findRoot: vi.fn(),
  checkout: vi.fn(),
  matrix: vi.fn(),
  resolve: vi.fn(),
  commit: vi.fn(),
}));
vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => Promise<unknown>) =>
      fixture.handlers.set(channel, handler),
  },
  dialog: {},
  shell: {},
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('isomorphic-git', () => ({
  default: {
    findRoot: fixture.findRoot,
    checkout: fixture.checkout,
    statusMatrix: fixture.matrix,
    resolveRef: fixture.resolve,
    commit: fixture.commit,
  },
}));
vi.mock('@closure/shell-core/logger', () => ({
  getLogger: () => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn() }),
}));
vi.mock('@closure/storage-engine/db', () => ({ closeDb: () => undefined }));
// Reuse the established projectIpc fixture boundaries, keeping the production association Map real.
vi.mock('../main/fs/projectWatcher', () => ({ watchProject: vi.fn(), unwatchProject: vi.fn() }));
vi.mock('../main/db/assetCardsWatcher', () => ({
  startAssetCardsWatcher: vi.fn(),
  stopAssetCardsWatcher: vi.fn(),
}));
vi.mock('../main/db/settingMdWatcher', () => ({
  startSettingMdWatcher: vi.fn(),
  stopSettingMdWatcher: vi.fn(),
}));
vi.mock('../main/db/chapterChunkWatcher', () => ({
  startChapterChunkWatcher: vi.fn(),
  stopChapterChunkWatcher: vi.fn(),
}));
vi.mock('../main/db/materialWatcher', () => ({
  startProjectMaterialWatcher: vi.fn(),
  stopProjectMaterialWatcher: vi.fn(),
}));
vi.mock('../main/db/materialIndexer', () => ({ backfillProjectMaterials: vi.fn(async () => []) }));
vi.mock('../main/db/assetCardsIndexer', () => ({
  reindexAssetCards: vi.fn(async () => ({ reindexed: 0 })),
}));
vi.mock('../main/db/settingMdIndexer', () => ({ reindexAllSettingMd: vi.fn(async () => ({})) }));
vi.mock('../main/db/chapterChunkIndexer', () => ({
  rebuildChapterChunks: vi.fn(async () => ({})),
}));
vi.mock('@closure/storage-engine/db/projectRepository', () => ({
  SHOWCASE_SANDBOX_PROJECT_ID: '00000',
  ensureProject: vi.fn(),
  getProject: vi.fn(),
  listProjects: vi.fn(() => []),
  touchProject: vi.fn(),
}));
vi.mock('@closure/shell-core/core/toolNotify', () => ({
  notifyUI: vi.fn(),
  notifyProjectQuarantined: vi.fn(),
  registerShadowWorkspaceNotifyChecker: vi.fn(() => () => {}),
}));
vi.mock('../main/ipc/projectFileIpc', () => ({ registerProjectFileIpc: vi.fn() }));
vi.mock('../main/ipc/projectMetaIpc', () => ({ registerProjectMetaIpc: vi.fn() }));
vi.mock('../main/ipc/projectLifecycle', () => ({
  registerProjectLifecycleTeardownHook: vi.fn(() => () => {}),
  deleteProject: vi.fn(),
  duplicateProject: vi.fn(),
  renameProject: vi.fn(),
}));
vi.mock('../main/ipc/projectIdentity', () => ({ loadVerifiedProjectDocument: vi.fn() }));
vi.mock('../main/bootstrap/identityMigrationStartup', () => ({
  admitRegisteredProjectIdentity: vi.fn(async () => ({ status: 'ready' })),
  assertProjectWorkspacePathAdmission: vi.fn(),
}));
vi.mock('../main/ipc/backupScheduler', () => ({
  noteProjectOpened: vi.fn(),
  flushAllPendingForClose: vi.fn(async () => {}),
}));
vi.mock('@closure/desktop-agent', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@closure/desktop-agent')>()),
  cancelBgTasksForProject: () => 0,
  getBgTaskRegistry: () => ({ listByProject: () => [] }),
}));
vi.mock('../main/runtime/piDurable/dialogueHostRegistry', () => ({
  closeDialogueHostsForProject: vi.fn(),
  captureNativeOperationForAuthor: vi.fn(),
}));

import { allowPath } from '@closure/shell-core/core/pathGuard';
import {
  getSenderWatchedProjectAssociation,
  getSenderWatchedProjectDir,
  registerProjectIpc,
} from '../main/ipc/projectIpc';
import { captureAuthorizedNativeProject } from '../main/core/nativeProjectAuthority';
import {
  registerGitIpc,
  setRestoreProjectRunChecker,
  setRestoreSourceReconciler,
  RESTORE_RUN_ACTIVE_MESSAGE,
} from '../main/ipc/gitIpc';
import { isProjectLockHeld, withProjectLock } from '@closure/storage-engine/fs/projectWriteLock';
import type { ExecuteGitRestore } from '../main/ipc/gitRestoreCoordinator';

const root = mkdtempSync(path.join(tmpdir(), 'restore-request-authorization-'));
const projectA = path.join(root, 'a');
const projectB = path.join(root, 'b');
mkdirSync(projectA);
mkdirSync(projectB);
allowPath(root);
registerProjectIpc();

class Sender extends EventEmitter {
  mainFrame: object = {};
  destroyed = false;
  constructor(readonly id: number) {
    super();
  }
  isDestroyed(): boolean {
    return this.destroyed;
  }
}
function eventFor(sender: Sender, main = true): IpcMainInvokeEvent {
  return { sender, senderFrame: main ? sender.mainFrame : {} } as unknown as IpcMainInvokeEvent;
}
function invoke(channel: string, ...args: unknown[]): Promise<unknown> {
  const handler = fixture.handlers.get(channel);
  if (!handler) throw new Error(`Missing handler: ${channel}`);
  return handler(...args);
}
function watch(sender: Sender, project = projectA): Promise<unknown> {
  return invoke('project:watch', eventFor(sender), project);
}
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function restore(event: IpcMainInvokeEvent, project = projectA): Promise<unknown> {
  return invoke('git:restore-version', event, {
    projectPath: project,
    targetOid: 'a'.repeat(40),
    actionId: 'authorization-only',
    message: 'author restore',
  });
}

// This injected fixture tests the actual sender/lock/Git utility boundaries only.
// It truthfully returns an unprotected partial fixture effect; real durable protection is tested in workbenchGitRestore.
const authorizationFixtureExecutor: ExecuteGitRestore = async (request, authorization, actions) =>
  withProjectLock(request.projectPath, async () => {
    const assertCurrent = () => {
      authorization.assertCurrent();
      actions.assertNoActiveRun(request.projectPath);
    };
    assertCurrent();
    const restored = await actions.restore(
      request.projectPath,
      request.targetOid,
      request.message ?? '',
      async () => assertCurrent(),
      () => undefined,
      () => undefined,
    );
    const reconcile = await actions.reconcile(request.projectPath);
    return {
      version: 1,
      state: 'partial-or-unknown',
      phase: 'checkout',
      effect: 'confirmed',
      projectPath: request.projectPath,
      actionId: request.actionId,
      selectedOid: request.targetOid,
      work: null,
      resultOid: restored.oid,
      invalidation: { state: 'not-started' },
      reconcile,
      error: { code: 'unexpected', detail: 'Authorization-only fixture; no protection claim' },
    };
  });

beforeEach(async () => {
  await invoke('project:unwatch', eventFor(new Sender(0)));
  fixture.findRoot
    .mockReset()
    .mockImplementation(async ({ filepath }: { filepath: string }) => filepath);
  fixture.checkout.mockReset().mockResolvedValue(undefined);
  fixture.matrix.mockReset().mockResolvedValue([]);
  fixture.resolve.mockReset().mockResolvedValue('actual-restored-head');
  fixture.commit.mockReset().mockResolvedValue('restoration-node');
  setRestoreProjectRunChecker(() => false);
  setRestoreSourceReconciler(async () => ({ state: 'completed' }));
  registerGitIpc(captureAuthorizedNativeProject, authorizationFixtureExecutor);
});
afterEach(() => {
  setRestoreProjectRunChecker(null);
  setRestoreSourceReconciler(undefined);
});

describe('live sender watch association', () => {
  it('returns one frozen live object, replaces it for same-project watch and detects A→B→A', async () => {
    const sender = new Sender(101);
    await watch(sender);
    const original = getSenderWatchedProjectAssociation(sender.id)!;
    expect(Object.isFrozen(original)).toBe(true);
    expect(original.sender).toBe(sender);
    expect(getSenderWatchedProjectAssociation(sender.id)).toBe(original);
    expect(getSenderWatchedProjectDir(sender.id)).toBe(projectA);
    const first = captureAuthorizedNativeProject(eventFor(sender), projectA);
    await watch(sender);
    expect(getSenderWatchedProjectAssociation(sender.id)).not.toBe(original);
    expect(() => first.assertCurrent()).toThrow('project-association-changed');
    const second = captureAuthorizedNativeProject(eventFor(sender), projectA);
    await watch(sender, projectB);
    await watch(sender);
    expect(getSenderWatchedProjectDir(sender.id)).toBe(projectA);
    expect(() => second.assertCurrent()).toThrow('project-association-changed');
  });

  it('an old destroyed registration cannot clear a newer association for the same sender id', async () => {
    const oldSender = new Sender(102);
    const newSender = new Sender(102);
    await watch(oldSender);
    await watch(newSender);
    const current = getSenderWatchedProjectAssociation(102);
    oldSender.emit('destroyed');
    expect(getSenderWatchedProjectAssociation(102)).toBe(current);
    expect(() => captureAuthorizedNativeProject(eventFor(oldSender), projectA)).toThrow(
      'project-unassociated',
    );
    newSender.emit('destroyed');
    expect(getSenderWatchedProjectDir(102)).toBeUndefined();
  });

  it('subframe, absent-frame and destroyed watch events cannot register an association', async () => {
    const sender = new Sender(103);
    await expect(invoke('project:watch', eventFor(sender, false), projectA)).rejects.toThrow(
      'native IPC: untrusted-frame',
    );
    expect(getSenderWatchedProjectAssociation(103)).toBeUndefined();
    await expect(invoke('project:watch', { sender }, projectA)).rejects.toThrow(
      'native IPC: untrusted-frame',
    );
    expect(getSenderWatchedProjectAssociation(103)).toBeUndefined();
    sender.destroyed = true;
    await expect(watch(sender)).rejects.toThrow('native IPC: untrusted-frame');
    expect(getSenderWatchedProjectAssociation(103)).toBeUndefined();
  });

  it('unwatch consumes all live associations and rewatch cannot revive a captured request', async () => {
    const a = new Sender(104);
    const b = new Sender(105);
    await watch(a);
    await watch(b, projectB);
    const captured = captureAuthorizedNativeProject(eventFor(a), projectA);
    await invoke('project:unwatch', eventFor(a));
    expect(getSenderWatchedProjectDir(104)).toBeUndefined();
    expect(getSenderWatchedProjectDir(105)).toBeUndefined();
    await watch(a);
    expect(() => captured.assertCurrent()).toThrow('project-association-changed');
  });
});

describe('actual captured native project authorization', () => {
  it('requires the current live main frame, a registered sender and the exact canonical project', async () => {
    const sender = new Sender(106);
    await watch(sender);
    expect(() => captureAuthorizedNativeProject(undefined, projectA)).toThrow('untrusted-frame');
    expect(() => captureAuthorizedNativeProject(eventFor(sender, false), projectA)).toThrow(
      'untrusted-frame',
    );
    expect(() => captureAuthorizedNativeProject(eventFor(new Sender(107)), projectA)).toThrow(
      'project-unassociated',
    );
    expect(() => captureAuthorizedNativeProject(eventFor(sender), projectB)).toThrow(
      'project-mismatch',
    );
    expect(() => captureAuthorizedNativeProject(eventFor(sender), '')).toThrow('project-invalid');
    const captured = captureAuthorizedNativeProject(
      eventFor(sender),
      `${projectA}${path.sep}..${path.sep}a`,
    );
    expect(captured.projectPath).toBe(projectA);
    expect(() => captured.assertCurrent()).not.toThrow();
  });

  it.each(['destroyed', 'new-main-frame', 'changed-event-frame'] as const)(
    'rejects %s after capture',
    async (change) => {
      const sender = new Sender(108);
      await watch(sender);
      const event = eventFor(sender);
      const captured = captureAuthorizedNativeProject(event, projectA);
      if (change === 'destroyed') sender.destroyed = true;
      else {
        sender.mainFrame = {};
        if (change === 'changed-event-frame')
          Object.assign(event, { senderFrame: sender.mainFrame });
      }
      expect(() => captured.assertCurrent()).toThrow(/untrusted-frame|project-association-changed/);
    },
  );
});

describe('actual restore IPC mutation boundary', () => {
  it('refuses missing assembly before Git access while ordinary Git utility registration remains usable', async () => {
    registerGitIpc();
    const senderEvent = eventFor(new Sender(109));
    await expect(restore(senderEvent)).resolves.toMatchObject({
      state: 'refused-before-checkout',
      effect: 'none',
      error: { code: 'assembly-unavailable' },
    });
    expect(fixture.findRoot).not.toHaveBeenCalled();
    expect(fixture.checkout).not.toHaveBeenCalled();
    await expect(invoke('git:is-repo', undefined, projectA)).rejects.toThrow(
      'native IPC: untrusted-frame',
    );
    await expect(invoke('git:is-repo', senderEvent, projectA)).resolves.toBe(true);
  });

  it.each(['subframe', 'unassociated', 'foreign-project'] as const)(
    'rejects %s before Git lookup',
    async (invalid) => {
      const sender = new Sender(110);
      await watch(sender);
      const event =
        invalid === 'unassociated'
          ? eventFor(new Sender(111))
          : eventFor(sender, invalid !== 'subframe');
      if (invalid === 'subframe') {
        await expect(restore(event, projectA)).rejects.toThrow('native IPC: untrusted-frame');
      } else {
        await expect(
          restore(event, invalid === 'foreign-project' ? projectB : projectA),
        ).resolves.toMatchObject({
          state: 'refused-before-checkout',
          effect: 'none',
          error: { code: 'authorization' },
        });
      }
      expect(fixture.findRoot).not.toHaveBeenCalled();
      expect(fixture.checkout).not.toHaveBeenCalled();
    },
  );

  it('keeps valid restore and its existing source aftermath inside the same project lock', async () => {
    const sender = new Sender(112);
    await watch(sender);
    const order: string[] = [];
    fixture.checkout.mockImplementation(async () => {
      expect(isProjectLockHeld(projectA)).toBe(true);
      order.push('checkout');
    });
    setRestoreSourceReconciler(async (project) => {
      expect(project).toBe(projectA);
      expect(isProjectLockHeld(projectA)).toBe(true);
      order.push('source-aftermath');
      return { state: 'completed' };
    });
    await expect(restore(eventFor(sender))).resolves.toMatchObject({
      resultOid: 'actual-restored-head',
    });
    expect(order).toEqual(['checkout', 'source-aftermath']);
  });

  it.each(['switch', 'ABA', 'same-project-rewatch', 'unwatch', 'active-run'] as const)(
    'refuses %s while queued on the actual project lock before Git lookup',
    async (change) => {
      const sender = new Sender(113);
      await watch(sender);
      let active = false;
      setRestoreProjectRunChecker(() => active);
      const entered = deferred();
      const release = deferred();
      const holder = withProjectLock(projectA, async () => {
        entered.resolve();
        await release.promise;
      });
      await entered.promise;
      const pending = restore(eventFor(sender)); // Captures synchronously, before lock wait.
      if (change === 'active-run') active = true;
      else if (change === 'unwatch') await invoke('project:unwatch', eventFor(new Sender(0)));
      else if (change === 'same-project-rewatch') await watch(sender);
      else {
        await watch(sender, projectB);
        if (change === 'ABA') await watch(sender);
      }
      expect(fixture.findRoot).not.toHaveBeenCalled();
      release.resolve();
      await holder;
      await expect(pending).rejects.toThrow(
        change === 'active-run' ? RESTORE_RUN_ACTIVE_MESSAGE : 'project-association-changed',
      );
      expect(fixture.findRoot).not.toHaveBeenCalled();
      expect(fixture.checkout).not.toHaveBeenCalled();
    },
  );

  it('allows an unchanged queued request after the actual project lock is released', async () => {
    const sender = new Sender(114);
    await watch(sender);
    const entered = deferred();
    const release = deferred();
    const holder = withProjectLock(projectA, async () => {
      entered.resolve();
      await release.promise;
    });
    await entered.promise;
    const pending = restore(eventFor(sender));
    release.resolve();
    await holder;
    await expect(pending).resolves.toMatchObject({ resultOid: 'actual-restored-head' });
    expect(fixture.checkout).toHaveBeenCalledTimes(1);
  });

  it.each(['switch', 'ABA', 'unwatch', 'destroyed', 'new-main-frame', 'active-run'] as const)(
    'refuses %s during async Git-root lookup immediately before checkout',
    async (change) => {
      const sender = new Sender(115);
      await watch(sender);
      let active = false;
      setRestoreProjectRunChecker(() => active);
      const entered = deferred();
      const release = deferred();
      fixture.findRoot.mockImplementationOnce(async ({ filepath }: { filepath: string }) => {
        entered.resolve();
        await release.promise;
        return filepath;
      });
      const source = vi.fn(async () => ({ state: 'completed' as const }));
      setRestoreSourceReconciler(source);
      const pending = restore(eventFor(sender));
      await entered.promise;
      if (change === 'active-run') active = true;
      else if (change === 'unwatch') await invoke('project:unwatch', eventFor(new Sender(0)));
      else if (change === 'destroyed') {
        sender.destroyed = true;
        sender.emit('destroyed');
      } else if (change === 'new-main-frame') sender.mainFrame = {};
      else {
        await watch(sender, projectB);
        if (change === 'ABA') await watch(sender);
      }
      release.resolve();
      await expect(pending).rejects.toThrow(
        change === 'active-run'
          ? RESTORE_RUN_ACTIVE_MESSAGE
          : /untrusted-frame|project-association-changed/,
      );
      expect(fixture.findRoot).toHaveBeenCalledTimes(1);
      expect(fixture.checkout).not.toHaveBeenCalled();
      expect(source).not.toHaveBeenCalled();
    },
  );
});
