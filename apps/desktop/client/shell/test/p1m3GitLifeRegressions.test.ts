import fs, { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import git from 'isomorphic-git';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { rmBestEffort } from './rmBestEffort';

const harness = await vi.hoisted(async () => {
  const fsMod = await import('node:fs');
  const osMod = await import('node:os');
  const pathMod = await import('node:path');
  const tempHome = fsMod.realpathSync.native(
    fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), 'closure-p1m3-git-home-')),
  );
  const handlers = new Map<string, (...args: any[]) => any>();
  return { tempHome, handlers };
});

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const patched = { ...actual, homedir: () => harness.tempHome };
  return { ...patched, default: patched };
});

vi.mock('electron', () => ({
  app: {
    getPath: () => harness.tempHome,
    isPackaged: false,
  },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: {
    handle: vi.fn((channel: string, fn: (...args: any[]) => any) => {
      harness.handlers.set(channel, fn);
    }),
    removeHandler: vi.fn((channel: string) => {
      harness.handlers.delete(channel);
    }),
  },
  dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
  safeStorage: {
    isEncryptionAvailable: vi.fn(() => false),
    encryptString: vi.fn(),
    decryptString: vi.fn(),
  },
}));

vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => null,
  resolveSummaryModel: () => null,
  resolveModel: () => {
    throw new Error('resolveModel should not be called');
  },
}));

import { closeAllDbs, getDb } from '../main/db';
import {
  closeProjectSqliteDatabase,
  openProjectSqliteDatabase,
  PROJECT_SQLITE_FILENAME,
} from '../main/db/projectDatabase';
import { ensureProject } from '../main/db/projectRepository';
import { ensureOrisonGitIgnore } from '../main/fs/localHistory';
import { withProjectLock } from '../main/fs/projectWriteLock';
import { qualifyRestoreFootprint } from '../main/fs/restoreProtection';
import { reconcileProjectSources } from '../main/fs/sourceObserver';
import {
  checkoutBranch,
  commitProjectCreateNode,
  createNode,
  createNodeUnlocked,
  initRepo,
  registerGitIpc,
  setRestoreProjectRunChecker,
  setRestoreSourceReconciler,
} from '../main/ipc/gitIpc';
import {
  createGitBranchSwitchCoordinator,
  createGitRestoreCoordinator,
  type ExecuteGitBranchSwitch,
  type ExecuteGitRestore,
} from '../main/ipc/gitRestoreCoordinator';
import { allowPath } from '../main/core/pathGuard';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import type { NativeRestoreWriteOwner } from '../main/runtime/piDurable/nativeRestoreAuthorWrite';

const mainFrame = { isDestroyed: () => false };
const invokeEvent = {
  sender: { id: 1, mainFrame, isDestroyed: () => false },
  senderFrame: mainFrame,
};

function attachNoopRestoreHolds(owner: NativeRestoreWriteOwner): void {
  for (const kind of [
    'agent',
    'native',
    'materials',
    'backup',
    'transcripts',
    'watchers',
  ] as const) {
    owner.attach(kind, {
      assertSealed() {},
      async drain() {},
      release() {},
    });
  }
}

async function createRegisteredProjectFixture(
  baseDir: string,
  name: string,
): Promise<{ root: string; workId: string; registryId: string; v1Oid: string; v2Oid: string }> {
  const rawRoot = path.join(baseDir, name);
  mkdirSync(path.join(rawRoot, 'chapters'), { recursive: true });
  const root = fs.realpathSync.native(rawRoot);
  allowPath(root);

  const doc = createEmptyProjectDocument(name, 'novel');
  doc.novel = {
    ...(doc.novel ?? {}),
    chapters: [
      {
        id: 'ch_01',
        title: '第一章',
        sort_order: 1,
        word_count: 10,
        file: 'chapters/ch_01.md',
        sections: [],
      },
    ],
  } as any;
  saveProject(root, doc);
  writeFileSync(path.join(root, 'chapters', 'ch_01.md'), '# 第一章\n\n初始版本正文。\n', 'utf8');
  ensureOrisonGitIgnore(root);

  const reg = ensureProject({
    name,
    type: 'novel',
    localFingerprint: path.resolve(root),
    path: root,
  });
  await initRepo(root);
  const v1Oid = await git.resolveRef({ fs, dir: root, ref: 'HEAD' });

  writeFileSync(path.join(root, 'chapters', 'ch_01.md'), '# 第一章\n\n第二版本正文。\n', 'utf8');
  const { oid: v2Oid } = await createNode(root, 'v2 update');

  reconcileProjectSources(root, { channel: 'git-restore' });
  return { root, workId: doc.meta.id, registryId: reg.projectId, v1Oid, v2Oid };
}

describe('Micro Batch 3 — Git restore protection, checkout-branch routing & write locks', () => {
  let workDir = '';

  beforeAll(() => {
    getDb();
  });

  beforeEach(() => {
    workDir = fs.realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'closure-p1m3-git-work-')));
    harness.handlers.clear();
    setRestoreProjectRunChecker(() => false);
    setRestoreSourceReconciler(async (projectPath) => {
      const summary = reconcileProjectSources(projectPath, { channel: 'git-restore' });
      if ('error' in summary) {
        return {
          state: 'failed',
          errorCode: 'reconcile-failed',
          totalFailures: 1,
          failures: [summary.message],
        };
      }
      return { state: 'completed', totalFailures: 0, failures: [] };
    });
  });

  afterEach(() => {
    setRestoreProjectRunChecker(null);
    setRestoreSourceReconciler(undefined);
    if (workDir) {
      try {
        closeProjectSqliteDatabase(workDir);
      } catch {
        /* ignore */
      }
      rmBestEffort(workDir);
      workDir = '';
    }
  });

  afterAll(() => {
    closeAllDbs();
    rmBestEffort(harness.tempHome);
  });

  it('Item 1: allows .closure/project.sqlite & .orison/project.sqlite in restoreProtection and completes real restore + branchSwitch', async () => {
    const fx = await createRegisteredProjectFixture(workDir, 'proj-sqlite-restore');

    // Materialize a real `.closure/project.sqlite` database (Schema v2 + WAL) on disk
    const projectDb = openProjectSqliteDatabase(fx.root);
    expect(
      projectDb
        .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='project_meta'`)
        .get(),
    ).toBeDefined();

    const sqliteFile = path.join(fx.root, '.closure', PROJECT_SQLITE_FILENAME);
    expect(fs.existsSync(sqliteFile)).toBe(true);

    // 1a. qualifyRestoreFootprint accepts `.closure/project.sqlite` without `restore-unsupported-sqlite-owner`
    await expect(qualifyRestoreFootprint(fx.root, fx.v1Oid)).resolves.toBeUndefined();

    // 1b. Full protected `git:restore-version` succeeds with live `.closure/project.sqlite` on disk
    const restoreCoordinator = createGitRestoreCoordinator({
      sealResources: attachNoopRestoreHolds,
    });
    const branchCoordinator = createGitBranchSwitchCoordinator({
      sealResources: attachNoopRestoreHolds,
    });
    const captureAuth = (_event: unknown, requestedProject: unknown) => ({
      projectPath: path.resolve(String(requestedProject)),
      assertCurrent() {},
    });
    registerGitIpc(captureAuth, restoreCoordinator, branchCoordinator);

    const restoreHandler = harness.handlers.get('git:restore-version')!;
    const restoreRes = await restoreHandler(invokeEvent, {
      projectPath: fx.root,
      targetOid: fx.v1Oid,
      actionId: 'p1m3-restore-with-project-sqlite',
      message: '恢复至初始版本',
    });
    expect(restoreRes.state).toBe('restored');
    expect(restoreRes.effect).toBe('confirmed');
    expect(readFileSync(path.join(fx.root, 'chapters', 'ch_01.md'), 'utf8')).toContain(
      '初始版本正文',
    );

    // 1c. Re-open `.closure/project.sqlite`, then execute protected `git:branch-switch` -> succeeds
    openProjectSqliteDatabase(fx.root);
    const branchSwitchHandler = harness.handlers.get('git:branch-switch')!;
    const switchRes = await branchSwitchHandler(invokeEvent, {
      projectPath: fx.root,
      branchName: 'if/alt-route',
      createIfMissing: true,
      actionId: 'p1m3-branch-with-project-sqlite',
    });
    expect(switchRes.ok).toBe(true);
    expect(switchRes.currentBranch).toBe('if/alt-route');

    // 1d. Legacy `.orison/project.sqlite` (when git-ignored) is also accepted, while unowned SQLite stays rejected
    const legacyRepo = path.join(workDir, 'legacy-orison-sqlite');
    mkdirSync(path.join(legacyRepo, '.orison'), { recursive: true });
    writeFileSync(path.join(legacyRepo, '.orison', '.gitignore'), '*\n', 'utf8');
    writeFileSync(path.join(legacyRepo, 'chapter.md'), 'hello', 'utf8');
    await git.init({ fs, dir: legacyRepo, defaultBranch: 'main' });
    await git.add({ fs, dir: legacyRepo, filepath: 'chapter.md' });
    const legacyOid = await git.commit({
      fs,
      dir: legacyRepo,
      message: 'init',
      author: { name: 't', email: 't@t.local' },
    });
    fs.copyFileSync(sqliteFile, path.join(legacyRepo, '.orison', 'project.sqlite'));
    await expect(qualifyRestoreFootprint(legacyRepo, legacyOid)).resolves.toBeUndefined();

    fs.copyFileSync(sqliteFile, path.join(legacyRepo, '.orison', 'rogue.sqlite'));
    await expect(qualifyRestoreFootprint(legacyRepo, legacyOid)).rejects.toThrow(
      'restore-unsupported-sqlite-owner',
    );
  });

  it('Item 2: git:checkout-branch routes through gitRestoreCoordinator executeBranchSwitch (never bare git.checkout) and preserves void/error contract', async () => {
    const fx = await createRegisteredProjectFixture(workDir, 'proj-checkout-route');
    await git.branch({ fs, dir: fx.root, ref: 'if/branch-a' });

    const executeBranchSwitchSpy = vi.fn<ExecuteGitBranchSwitch>(async (req) => ({
      ok: true,
      projectPath: fx.root,
      previousBranch: 'main',
      currentBranch: req.branchName,
      createdBranch: false,
      headOid: fx.v2Oid,
      reconciled: true,
    }));
    const executeRestoreSpy = vi.fn<ExecuteGitRestore>();
    const captureSpy = vi.fn((_event: unknown, requestedProject: unknown) => ({
      projectPath: path.resolve(String(requestedProject)),
      assertCurrent: vi.fn(),
    }));

    registerGitIpc(captureSpy, executeRestoreSpy, executeBranchSwitchSpy);
    const checkoutHandler = harness.handlers.get('git:checkout-branch')!;
    const rawCheckoutSpy = vi.spyOn(git, 'checkout');
    try {
      const ret = await checkoutHandler(invokeEvent, fx.root, 'if/branch-a');
      expect(ret).toBeUndefined();
      expect(captureSpy).toHaveBeenCalledOnce();
      expect(executeBranchSwitchSpy).toHaveBeenCalledOnce();
      expect(executeBranchSwitchSpy.mock.calls[0]![0]).toEqual({
        projectPath: fx.root,
        branchName: 'if/branch-a',
        createIfMissing: false,
        ensureIfPrefix: false,
      });
      expect(rawCheckoutSpy).not.toHaveBeenCalled();

      // Propagates failure from coordinator as rejected promise (TimelinePanel catch toast contract)
      executeBranchSwitchSpy.mockResolvedValueOnce({
        ok: false,
        projectPath: fx.root,
        previousBranch: 'main',
        currentBranch: 'main',
        createdBranch: false,
        reconciled: false,
        error: { code: 'branch-not-found', detail: '未找到剧情分支「missing」' },
      });
      await expect(checkoutHandler(invokeEvent, fx.root, 'missing')).rejects.toThrow(
        '未找到剧情分支「missing」',
      );
    } finally {
      rawCheckoutSpy.mockRestore();
    }

    // Direct checkoutBranch also auto-saves dirty edits instead of clobbering them with bare force checkout
    writeFileSync(
      path.join(fx.root, 'chapters', 'ch_01.md'),
      '# 第一章\n\n未保存修改不应丢失。\n',
      'utf8',
    );
    await checkoutBranch(fx.root, 'if/branch-a');
    expect(await git.currentBranch({ fs, dir: fx.root })).toBe('if/branch-a');
    const mainLog = await git.log({ fs, dir: fx.root, ref: 'main', depth: 1 });
    expect(mainLog[0]!.commit.message).toContain('[支线暂存]');
    const { blob } = await git.readBlob({
      fs,
      dir: fx.root,
      oid: mainLog[0]!.oid,
      filepath: 'chapters/ch_01.md',
    });
    expect(new TextDecoder().decode(blob)).toContain('未保存修改不应丢失');
  });

  it('Item 3: wraps git:init / git:create-node / git:create-branch / commitProjectCreateNode in withProjectLock and provides createNodeUnlocked for in-lock callers', async () => {
    const repoDir = path.join(workDir, 'lock-verify');
    mkdirSync(repoDir, { recursive: true });
    allowPath(repoDir);
    registerGitIpc();

    const initHandler = harness.handlers.get('git:init')!;
    const createNodeHandler = harness.handlers.get('git:create-node')!;
    const createBranchHandler = harness.handlers.get('git:create-branch')!;

    // 3a. git:init waits for active withProjectLock
    const initOrder: string[] = [];
    let releaseInitLock!: () => void;
    const heldInit = withProjectLock(repoDir, async () => {
      initOrder.push('lock-acquired');
      await new Promise<void>((resolve) => {
        releaseInitLock = resolve;
      });
      initOrder.push('lock-released');
    });
    await vi.waitFor(() => expect(releaseInitLock).toBeTypeOf('function'));
    const initPromise = initHandler(invokeEvent, repoDir).then(() =>
      initOrder.push('git-init-done'),
    );
    await Promise.resolve();
    expect(initOrder).toEqual(['lock-acquired']);
    releaseInitLock();
    await heldInit;
    await initPromise;
    expect(initOrder).toEqual(['lock-acquired', 'lock-released', 'git-init-done']);

    // 3b. commitProjectCreateNode waits for active withProjectLock
    writeFileSync(path.join(repoDir, 'project.yaml'), 'meta:\n  name: locked\n', 'utf8');
    const firstOrder: string[] = [];
    let releaseFirstLock!: () => void;
    const heldFirst = withProjectLock(repoDir, async () => {
      firstOrder.push('lock-acquired');
      await new Promise<void>((resolve) => {
        releaseFirstLock = resolve;
      });
      firstOrder.push('lock-released');
    });
    await vi.waitFor(() => expect(releaseFirstLock).toBeTypeOf('function'));
    const firstNodePromise = commitProjectCreateNode(repoDir).then((r) => {
      firstOrder.push(`first-node-${r.committed}`);
      return r;
    });
    await Promise.resolve();
    expect(firstOrder).toEqual(['lock-acquired']);
    releaseFirstLock();
    await heldFirst;
    expect(await firstNodePromise).toEqual({ committed: true });
    expect(firstOrder).toEqual(['lock-acquired', 'lock-released', 'first-node-true']);

    // 3c. git:create-node and git:create-branch wait for active withProjectLock
    writeFileSync(path.join(repoDir, 'ch.md'), 'hello', 'utf8');
    const writeOrder: string[] = [];
    let releaseWriteLock!: () => void;
    const heldWrite = withProjectLock(repoDir, async () => {
      writeOrder.push('lock-acquired');
      await new Promise<void>((resolve) => {
        releaseWriteLock = resolve;
      });
      writeOrder.push('lock-released');
    });
    await vi.waitFor(() => expect(releaseWriteLock).toBeTypeOf('function'));
    const nodePromise = createNodeHandler(invokeEvent, repoDir, 'locked node').then(() =>
      writeOrder.push('create-node-done'),
    );
    const branchPromise = createBranchHandler(invokeEvent, repoDir, 'if/locked-branch').then(() =>
      writeOrder.push('create-branch-done'),
    );
    await Promise.resolve();
    expect(writeOrder).toEqual(['lock-acquired']);
    releaseWriteLock();
    await heldWrite;
    await Promise.all([nodePromise, branchPromise]);
    expect(writeOrder).toEqual([
      'lock-acquired',
      'lock-released',
      'create-node-done',
      'create-branch-done',
    ]);

    // 3d. createNodeUnlocked succeeds inside an already-held withProjectLock without self-deadlock
    writeFileSync(path.join(repoDir, 'ch.md'), 'updated-in-lock', 'utf8');
    const unlockedOid = await withProjectLock(repoDir, () =>
      createNodeUnlocked(repoDir, 'in-lock protective node'),
    );
    expect(typeof unlockedOid.oid).toBe('string');
    expect(unlockedOid.oid.length).toBe(40);
  });
});
