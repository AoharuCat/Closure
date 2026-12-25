import { createHash } from 'node:crypto';
import type * as FsModule from 'node:fs';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import git from 'isomorphic-git';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IpcMainInvokeEvent } from 'electron';
import type { GitRestoreResult } from '../../../../../packages/shared-contracts/src/contracts/git-restore';
import { rmBestEffort } from './rmBestEffort';

const fsHarness = vi.hoisted(() => ({
  renameErrors: [] as Error[],
  renameCalls: [] as Array<{ from: string; to: string }>,
  handlers: new Map<string, (...args: unknown[]) => Promise<unknown>>(),
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof FsModule>();
  const wrappedRenameSync: typeof actual.renameSync = (oldPath, newPath) => {
    fsHarness.renameCalls.push({ from: String(oldPath), to: String(newPath) });
    const nextErr = fsHarness.renameErrors.shift();
    if (nextErr) throw nextErr;
    return actual.renameSync(oldPath, newPath);
  };
  const patched = { ...actual, renameSync: wrappedRenameSync };
  return { ...patched, default: patched };
});

vi.mock('electron', () => ({
  ipcMain: {
    handle: vi.fn((channel: string, fn: (...args: unknown[]) => Promise<unknown>) => {
      fsHarness.handlers.set(channel, fn);
    }),
    removeHandler: vi.fn((channel: string) => {
      fsHarness.handlers.delete(channel);
    }),
  },
  BrowserWindow: { getAllWindows: () => [] },
  dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
  shell: { trashItem: vi.fn(async () => undefined) },
  app: { getPath: () => os.tmpdir(), isPackaged: false, getVersion: () => '0.5.0' },
}));

vi.mock('../main/logger', () => ({
  getLogger: () => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

import {
  createNode,
  isRestoreWorktreeDirtyRow,
  registerGitIpc,
  setRestoreProjectRunChecker,
  setRestoreSourceReconciler,
} from '../main/ipc/gitIpc';
import type { GitRestoreActions } from '../main/ipc/gitRestoreCoordinator';
import {
  clearTransientFileGrants,
  initProjectsRoot,
  issueTransientFileGrant,
  allowPath,
  revokePath,
} from '../main/core/pathGuard';
import { registerProjectFileIpc, renameSyncWithRetry } from '../main/ipc/projectFileIpc';
import {
  downloadVerifiedArtifactToFile,
  renameArtifactSyncWithRetry,
} from '../main/tools/verifiedArtifactDownloader';

function makeErrno(code: string, message = `mock ${code}`): NodeJS.ErrnoException {
  const err = new Error(message) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

const MAIN_FRAME = { isDestroyed: () => false };
const MAIN_EVENT = {
  sender: { id: 42, mainFrame: MAIN_FRAME, isDestroyed: () => false },
  senderFrame: MAIN_FRAME,
} as unknown as IpcMainInvokeEvent;

function getHandler(channel: string): (...args: unknown[]) => Promise<unknown> {
  const fn = fsHarness.handlers.get(channel);
  if (!fn) throw new Error(`Missing IPC handler: ${channel}`);
  return fn;
}

describe('Round 30 Micro P2-5: gitIpc restoreVersion dirty check', () => {
  const tempRoots: string[] = [];

  afterEach(() => {
    fsHarness.renameErrors.length = 0;
    fsHarness.renameCalls.length = 0;
    setRestoreProjectRunChecker(null);
    setRestoreSourceReconciler(undefined);
    for (const root of tempRoots.splice(0)) {
      revokePath(root);
      rmBestEffort(root);
    }
  });

  it('isRestoreWorktreeDirtyRow ignores protected runtime paths and untracked-only files while flagging tracked changes', () => {
    // Protected runtime paths — always ignored
    expect(isRestoreWorktreeDirtyRow(['.closure/runtime/pi-durable.sqlite', 0, 2, 0])).toBe(false);
    expect(isRestoreWorktreeDirtyRow(['.orison/project.sqlite', 0, 2, 0])).toBe(false);
    expect(isRestoreWorktreeDirtyRow(['node_modules/foo/index.js', 0, 2, 0])).toBe(false);
    expect(isRestoreWorktreeDirtyRow(['.CLOSURE\\cache\\tmp.json', 1, 2, 1])).toBe(false);

    // Ordinary untracked-only files (head=0, stage=0) — never committed by git.commit
    expect(isRestoreWorktreeDirtyRow(['scratch.tmp', 0, 2, 0])).toBe(false);
    expect(isRestoreWorktreeDirtyRow(['notes/untracked.md', 0, 2, 0])).toBe(false);
    expect(isRestoreWorktreeDirtyRow(['ghost.md', 0, 0, 0])).toBe(false);

    // Clean tracked file
    expect(isRestoreWorktreeDirtyRow(['chapters/001.md', 1, 1, 1])).toBe(false);

    // Real tracked worktree / staged changes — must remain dirty
    expect(isRestoreWorktreeDirtyRow(['chapters/001.md', 1, 2, 2])).toBe(true); // modified & staged
    expect(isRestoreWorktreeDirtyRow(['chapters/001.md', 1, 2, 1])).toBe(true); // modified in worktree
    expect(isRestoreWorktreeDirtyRow(['chapters/001.md', 1, 2, 3])).toBe(true); // staged + worktree modified
    expect(isRestoreWorktreeDirtyRow(['chapters/002.md', 1, 0, 0])).toBe(true); // deleted & staged
    expect(isRestoreWorktreeDirtyRow(['chapters/002.md', 1, 0, 1])).toBe(true); // deleted in worktree
    expect(isRestoreWorktreeDirtyRow(['chapters/000.md', 0, 2, 2])).toBe(true); // restored/added & staged
    expect(isRestoreWorktreeDirtyRow(['chapters/001.md', 1, 1, 2])).toBe(true); // staged diff vs HEAD
    expect(isRestoreWorktreeDirtyRow(['chapters/001.md', 1, 1, 0])).toBe(true); // staged removal vs HEAD
  });

  it('restoreVersion skips empty commits when only runtime/untracked files exist, and still commits real modified/deleted/added restores', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'closure-r30-git-dirty-'));
    tempRoots.push(root);
    allowPath(root);
    mkdirSync(path.join(root, 'chapters'), { recursive: true });
    writeFileSync(path.join(root, 'project.yaml'), 'meta:\n  id: work-r30\n  name: R30\n', 'utf-8');
    writeFileSync(path.join(root, 'chapters', '001.md'), 'version-1\n', 'utf-8');

    const fsActual = (await import('node:fs')).default;
    await git.init({ fs: fsActual, dir: root, defaultBranch: 'main' });
    const oid1 = (await createNode(root, 'v1')).oid;

    // Capture the real `restoreVersion` action wired by registerGitIpc
    let capturedActions: GitRestoreActions | undefined;
    fsHarness.handlers.clear();
    setRestoreProjectRunChecker(() => false);
    setRestoreSourceReconciler(async () => ({ state: 'completed' }));
    registerGitIpc(
      (_event, requested) => ({ projectPath: String(requested), assertCurrent() {} }),
      async (req, _auth, actions) => {
        capturedActions = actions;
        return {
          version: 1,
          state: 'restored',
          phase: 'complete',
          effect: 'confirmed',
          projectPath: req.projectPath,
          actionId: req.actionId,
          selectedOid: req.targetOid,
          work: null,
          invalidation: { state: 'completed' },
          reconcile: { state: 'completed' },
        } satisfies GitRestoreResult;
      },
    );

    const restoreHandler = getHandler('git:restore-version');
    await restoreHandler(MAIN_EVENT, {
      projectPath: root,
      targetOid: oid1,
      actionId: 'capture-restore-action',
    });
    expect(capturedActions).toBeDefined();

    // 1. Place untracked runtime file (without .closure/.gitignore) + untracked user file; restore to HEAD-equivalent oid1
    mkdirSync(path.join(root, '.closure', 'runtime'), { recursive: true });
    writeFileSync(
      path.join(root, '.closure', 'runtime', 'runtime-cache.dat'),
      'runtime-bytes',
      'utf-8',
    );
    writeFileSync(path.join(root, 'untracked-notes.tmp'), 'scratch', 'utf-8');

    const preMatrix = await git.statusMatrix({ fs: fsActual, dir: root });
    expect(preMatrix).toContainEqual(['.closure/runtime/runtime-cache.dat', 0, 2, 0]);
    expect(preMatrix).toContainEqual(['untracked-notes.tmp', 0, 2, 0]);

    const beforeCommitNoop = vi.fn();
    const afterCheckoutNoop = vi.fn();
    const noopRes = await capturedActions!.restore(
      root,
      oid1,
      'should not create empty commit',
      async () => {},
      afterCheckoutNoop,
      beforeCommitNoop,
    );
    expect(afterCheckoutNoop).toHaveBeenCalledTimes(1);
    expect(beforeCommitNoop).not.toHaveBeenCalled();
    expect(noopRes.oid).toBe(oid1);
    expect((await git.log({ fs: fsActual, dir: root })).length).toBe(1);
    expect(existsSync(path.join(root, '.closure', 'runtime', 'runtime-cache.dat'))).toBe(true);
    expect(existsSync(path.join(root, 'untracked-notes.tmp'))).toBe(true);

    // 2. Real modified tracked file -> must commit restore
    writeFileSync(path.join(root, 'chapters', '001.md'), 'version-2\n', 'utf-8');
    const oid2 = (await createNode(root, 'v2')).oid;
    const beforeCommitMod = vi.fn();
    const modRes = await capturedActions!.restore(
      root,
      oid1,
      'restore modified 001',
      async () => {},
      () => {},
      beforeCommitMod,
    );
    expect(beforeCommitMod).toHaveBeenCalledTimes(1);
    expect(modRes.oid).not.toBe(oid2);
    expect(readFileSync(path.join(root, 'chapters', '001.md'), 'utf-8')).toBe('version-1\n');

    // 3. Real deleted tracked file (HEAD has 002.md, target oid1 does not) -> must commit deletion
    writeFileSync(path.join(root, 'chapters', '002.md'), 'chapter-2\n', 'utf-8');
    const oidWithCh2 = (await createNode(root, 'add ch2')).oid;
    const beforeCommitDel = vi.fn();
    const delRes = await capturedActions!.restore(
      root,
      oid1,
      'restore deleting 002',
      async () => {},
      () => {},
      beforeCommitDel,
    );
    expect(beforeCommitDel).toHaveBeenCalledTimes(1);
    expect(delRes.oid).not.toBe(oidWithCh2);
    expect(existsSync(path.join(root, 'chapters', '002.md'))).toBe(false);

    // 4. Real added/restored tracked file (target oidWithCh2 brings back 002.md) -> must commit addition
    const beforeCommitAdd = vi.fn();
    const addRes = await capturedActions!.restore(
      root,
      oidWithCh2,
      'restore adding 002',
      async () => {},
      () => {},
      beforeCommitAdd,
    );
    expect(beforeCommitAdd).toHaveBeenCalledTimes(1);
    expect(addRes.oid).not.toBe(delRes.oid);
    expect(readFileSync(path.join(root, 'chapters', '002.md'), 'utf-8')).toBe('chapter-2\n');
  });
});

describe('Round 30 Micro P2-6: Windows renameSync transient retry & 100MB total-import limit message', () => {
  const tempRoots: string[] = [];

  beforeEach(() => {
    fsHarness.renameErrors.length = 0;
    fsHarness.renameCalls.length = 0;
    fsHarness.handlers.clear();
    clearTransientFileGrants();
  });

  afterEach(() => {
    fsHarness.renameErrors.length = 0;
    fsHarness.renameCalls.length = 0;
    clearTransientFileGrants();
    for (const root of tempRoots.splice(0)) {
      revokePath(root);
      rmBestEffort(root);
    }
  });

  it.each([
    ['projectFileIpc.renameSyncWithRetry', renameSyncWithRetry],
    ['verifiedArtifactDownloader.renameArtifactSyncWithRetry', renameArtifactSyncWithRetry],
  ] as const)(
    '%s retries EPERM/EBUSY/EACCES with 4-step [15, 45, 120, 250]ms backoff and throws immediately on non-transient errors',
    (_name, fn) => {
      // Recovers on 5th attempt after all 4 transient retries across EPERM/EBUSY/EACCES
      const delays: number[] = [];
      const errors = [
        makeErrno('EPERM'),
        makeErrno('EBUSY'),
        makeErrno('EACCES'),
        makeErrno('EPERM'),
      ];
      let attempts = 0;
      fn(
        'a.tmp',
        'a.bin',
        () => {
          attempts += 1;
          const next = errors.shift();
          if (next) throw next;
        },
        (ms) => delays.push(ms),
      );
      expect(attempts).toBe(5);
      expect(delays).toEqual([15, 45, 120, 250]);

      // Exhausts all 4 retries (5 attempts total) and throws final transient error
      const exhaustDelays: number[] = [];
      let exhaustAttempts = 0;
      expect(() =>
        fn(
          'b.tmp',
          'b.bin',
          () => {
            exhaustAttempts += 1;
            throw makeErrno('EBUSY', `busy-${exhaustAttempts}`);
          },
          (ms) => exhaustDelays.push(ms),
        ),
      ).toThrow('busy-5');
      expect(exhaustAttempts).toBe(5);
      expect(exhaustDelays).toEqual([15, 45, 120, 250]);

      // Non-transient error (ENOENT / EXDEV) throws immediately on attempt 1 with 0 sleeps
      for (const code of ['ENOENT', 'EXDEV']) {
        const fastDelays: number[] = [];
        let fastAttempts = 0;
        expect(() =>
          fn(
            'c.tmp',
            'c.bin',
            () => {
              fastAttempts += 1;
              throw makeErrno(code, `fatal-${code}`);
            },
            (ms) => fastDelays.push(ms),
          ),
        ).toThrow(`fatal-${code}`);
        expect(fastAttempts).toBe(1);
        expect(fastDelays).toEqual([]);
      }
    },
  );

  it('projectFileIpc copy-cover-image, rename-entry, and move-file recover from transient Windows rename locks and do not retry ENOENT', async () => {
    const baseTmp = mkdtempSync(path.join(os.tmpdir(), 'closure-r30-pfi-'));
    tempRoots.push(baseTmp);
    initProjectsRoot(baseTmp);
    const projectDir = path.join(baseTmp, 'Closure', 'book1');
    const sourcesDir = path.join(baseTmp, 'sources');
    mkdirSync(path.join(projectDir, 'notes'), { recursive: true });
    mkdirSync(sourcesDir, { recursive: true });
    writeFileSync(path.join(projectDir, 'project.yaml'), 'meta:\n  name: book1\n', 'utf-8');
    allowPath(projectDir);
    registerProjectFileIpc();

    // 1. project:copy-cover-image recovers from EPERM + EBUSY
    const srcCover = path.join(sourcesDir, 'art.png');
    writeFileSync(srcCover, 'PNG-BYTES', 'utf-8');
    const grant = issueTransientFileGrant(srcCover, {
      purpose: 'cover-image',
      maxUses: 1,
      senderId: 42,
    });
    fsHarness.renameErrors.push(makeErrno('EPERM'), makeErrno('EBUSY'));
    fsHarness.renameCalls.length = 0;

    const copyCover = getHandler('project:copy-cover-image');
    const coverDest = await copyCover(MAIN_EVENT, grant.grantId, projectDir);
    expect(coverDest).toBe(path.join(projectDir, 'cover.png'));
    expect(readFileSync(path.join(projectDir, 'cover.png'), 'utf-8')).toBe('PNG-BYTES');
    expect(fsHarness.renameCalls).toHaveLength(3);
    expect(readdirSync(projectDir).filter((n) => n.endsWith('.tmp'))).toEqual([]);

    // 2. project:rename-entry recovers from EACCES + EPERM
    const noteA = path.join(projectDir, 'notes', 'a.md');
    const noteB = path.join(projectDir, 'notes', 'b.md');
    writeFileSync(noteA, 'hello-a', 'utf-8');
    fsHarness.renameErrors.push(makeErrno('EACCES'), makeErrno('EPERM'));
    fsHarness.renameCalls.length = 0;

    const renameEntry = getHandler('project:rename-entry');
    expect(await renameEntry(MAIN_EVENT, noteA, noteB)).toBe(true);
    expect(readFileSync(noteB, 'utf-8')).toBe('hello-a');
    expect(fsHarness.renameCalls).toHaveLength(3);

    // 3. project:move-file recovers from EBUSY + EACCES
    fsHarness.renameErrors.push(makeErrno('EBUSY'), makeErrno('EACCES'));
    fsHarness.renameCalls.length = 0;

    const moveFile = getHandler('project:move-file');
    const movedPath = await moveFile(MAIN_EVENT, projectDir, 'notes/b.md', 'notes/c.md');
    expect(movedPath).toBe(path.join(projectDir, 'notes', 'c.md'));
    expect(readFileSync(path.join(projectDir, 'notes', 'c.md'), 'utf-8')).toBe('hello-a');
    expect(fsHarness.renameCalls).toHaveLength(3);

    // 4. project:move-file immediately throws non-transient ENOENT without retrying
    fsHarness.renameCalls.length = 0;
    await expect(
      moveFile(MAIN_EVENT, projectDir, 'notes/missing.md', 'notes/d.md'),
    ).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect(fsHarness.renameCalls).toHaveLength(1);
  });

  it('verifiedArtifactDownloader recovers from transient EPERM/EBUSY on final renameSync and fails fast on non-transient errors', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'closure-r30-vad-'));
    tempRoots.push(tmpDir);
    const payload = Buffer.from('verified-binary-payload-r30', 'utf-8');
    const sha256 = createHash('sha256').update(payload).digest('hex');
    const destPath = path.join(tmpDir, 'tool.bin');
    const guard = vi.fn(async () => undefined);
    const fetchFn = vi.fn(async () => new Response(payload, { status: 200 }));

    fsHarness.renameErrors.push(makeErrno('EPERM'), makeErrno('EBUSY'));
    fsHarness.renameCalls.length = 0;

    const res = await downloadVerifiedArtifactToFile({
      urls: ['https://downloads.example.invalid/tool.bin'],
      destPath,
      expectedSha256: sha256,
      guard,
      fetchFn,
    });
    expect(res.filePath).toBe(destPath);
    expect(res.sha256).toBe(sha256);
    expect(readFileSync(destPath)).toEqual(payload);
    expect(existsSync(`${destPath}.part`)).toBe(false);
    expect(fsHarness.renameCalls).toHaveLength(3);

    // Non-transient EXDEV fails immediately (1 rename attempt, .part cleaned up)
    const destPath2 = path.join(tmpDir, 'tool2.bin');
    fsHarness.renameErrors.push(makeErrno('EXDEV', 'cross-device'));
    fsHarness.renameCalls.length = 0;
    await expect(
      downloadVerifiedArtifactToFile({
        urls: ['https://downloads.example.invalid/tool2.bin'],
        destPath: destPath2,
        expectedSha256: sha256,
        guard,
        fetchFn,
      }),
    ).rejects.toThrow(/cross-device/);
    expect(fsHarness.renameCalls).toHaveLength(1);
    expect(existsSync(`${destPath2}.part`)).toBe(false);
  });

  it('project:import-file-buffers reports accurate 100MB total limit (not 50MB) when cumulative batch bytes exceed MAX_IMPORT_DIR_TOTAL_BYTES', async () => {
    const baseTmp = mkdtempSync(path.join(os.tmpdir(), 'closure-r30-limit-'));
    tempRoots.push(baseTmp);
    initProjectsRoot(baseTmp);
    const projectDir = path.join(baseTmp, 'Closure', 'book-limit');
    mkdirSync(path.join(projectDir, 'inbox'), { recursive: true });
    allowPath(projectDir);
    registerProjectFileIpc();

    const importBuffers = getHandler('project:import-file-buffers');
    // Each file is 34 MiB (<= 50 MiB single-file cap); 3 files total 102 MiB (> 100 MiB MAX_IMPORT_DIR_TOTAL_BYTES)
    const chunk34MiB = new Uint8Array(34 * 1024 * 1024);
    chunk34MiB.fill(0x61); // ASCII 'a'

    const res = (await importBuffers(
      MAIN_EVENT,
      projectDir,
      'inbox',
      [
        { name: 'part1.md', bytes: chunk34MiB },
        { name: 'part2.md', bytes: chunk34MiB },
        { name: 'part3.md', bytes: chunk34MiB },
      ],
      ['.md'],
    )) as { imported: string[]; rejected: string[] };

    expect(res.imported).toEqual(['/inbox/part1.md', '/inbox/part2.md']);
    expect(res.rejected).toEqual(['part3.md (超过 100MB 总上限)']);
    expect(res.rejected[0]).not.toContain('50MB');
    expect(existsSync(path.join(projectDir, 'inbox', 'part3.md'))).toBe(false);
  });
});
