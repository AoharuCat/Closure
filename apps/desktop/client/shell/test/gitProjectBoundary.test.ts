import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IpcMainInvokeEvent } from 'electron';

const { gitMock, ipcHandlers, eventSend } = vi.hoisted(() => ({
  gitMock: {
    findRoot: vi.fn(),
    init: vi.fn(),
    statusMatrix: vi.fn(),
    add: vi.fn(),
    remove: vi.fn(),
    commit: vi.fn(),
    tag: vi.fn(),
    branch: vi.fn(),
    checkout: vi.fn(),
    listBranches: vi.fn(),
    log: vi.fn(),
    listTags: vi.fn(),
    resolveRef: vi.fn(),
    readCommit: vi.fn(),
    readBlob: vi.fn(),
    walk: vi.fn(),
    currentBranch: vi.fn(),
    TREE: vi.fn(),
  },
  ipcHandlers: new Map<string, (...args: unknown[]) => unknown>(),
  eventSend: vi.fn(),
}));

vi.mock('isomorphic-git', () => ({ default: gitMock }));
vi.mock('electron', () => ({
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
      ipcHandlers.set(channel, handler);
    }),
  },
  BrowserWindow: { getAllWindows: () => [{ webContents: { send: eventSend } }] },
}));
vi.mock('@closure/shell-core/core/pathGuard', () => ({
  assertSafePath: vi.fn(),
  assertWritableSafePath: vi.fn(),
}));
// No database is used in this Git-only fixture; keep the shared teardown inside its mocked boundary.
vi.mock('@closure/storage-engine/db', () => ({ closeDb: () => undefined, isDbOpen: () => false }));
vi.mock('@closure/shell-core/logger', () => ({ getLogger: () => ({ warn: vi.fn() }) }));
vi.mock('@closure/shell-core/core/toolNotify', () => ({
  notifyUI: vi.fn(),
  registerShadowWorkspaceNotifyChecker: vi.fn(),
}));
vi.mock('../main/ipc/toolHandlers/effectEvidence', () => ({ effectApplied: vi.fn(() => ({})) }));

import {
  commitProjectCreateNode,
  createNode,
  initRepo,
  isGitRepo,
  registerGitIpc,
  statusCount,
} from '../main/ipc/gitIpc';
import {
  gitCommitHandler,
  gitDiffHandler,
  gitLogHandler,
  gitStatusHandler,
} from '../main/ipc/toolHandlers/gitHandlers';
import { setRestoreProjectRunChecker, setRestoreSourceReconciler } from '../main/ipc/gitIpc';
import type { ExecuteGitRestore } from '../main/ipc/gitRestoreCoordinator';

const parentRoot = path.join(process.cwd(), 'fixture', 'checkout');
const projectDir = path.join(parentRoot, 'documents', 'Closure', 'new-novel');
const downstreamGit = Object.entries(gitMock).filter(([name]) => name !== 'findRoot');
// Qualified fixture admission; production guard has its own actual lifecycle coverage.
const mainFrame = { isDestroyed: () => false };
const restoreEvent = {
  senderFrame: mainFrame,
  sender: { id: 52, mainFrame, isDestroyed: () => false },
} as unknown as IpcMainInvokeEvent;

function expectNoRepositoryAccess(): void {
  for (const [name, fn] of downstreamGit) expect(fn, name).not.toHaveBeenCalled();
}

async function invoke(channel: string, ...args: unknown[]): Promise<unknown> {
  const handler = ipcHandlers.get(channel);
  if (!handler) throw new Error(`Missing IPC handler: ${channel}`);
  return channel === 'git:restore-version'
    ? handler(restoreEvent, {
        projectPath: projectDir,
        targetOid: 'a'.repeat(40),
        actionId: 'boundary-fixture',
        message: String(args[1] ?? 'restore'),
      })
    : handler(restoreEvent, projectDir, ...args);
}

function toolContext(params: Record<string, unknown> = {}) {
  return { params, projectDir, sessionId: 'boundary-test', abort: new AbortController().signal };
}

// Authorization/Git-root fixture only; actual protection/native/partial semantics live in workbenchGitRestore.
const boundaryExecutor: ExecuteGitRestore = async (request, authorization, actions) => {
  authorization.assertCurrent();
  await actions.getRoot(request.projectPath);
  authorization.assertCurrent();
  await actions.restore(
    request.projectPath,
    request.targetOid,
    request.message ?? '',
    async () => {
      authorization.assertCurrent();
      actions.assertNoActiveRun(request.projectPath);
    },
    () => undefined,
    () => undefined,
  );
  return {
    version: 1,
    state: 'partial-or-unknown',
    phase: 'checkout',
    effect: 'confirmed',
    projectPath: request.projectPath,
    actionId: request.actionId,
    selectedOid: request.targetOid,
    work: null,
    invalidation: { state: 'not-started' },
    reconcile: { state: 'not-started' },
    error: { code: 'unexpected', detail: 'Boundary-only fixture; no protection claim' },
  };
};
beforeEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
  ipcHandlers.clear();
  vi.spyOn(fs.promises, 'realpath').mockImplementation(async (file) =>
    path.resolve(file.toString()),
  );
  vi.spyOn(fs, 'lstatSync').mockReturnValue({
    isSymbolicLink: () => false,
    isFile: () => true,
  } as fs.Stats);
  gitMock.findRoot.mockResolvedValue(projectDir);
  gitMock.statusMatrix.mockResolvedValue([['project.yaml', 1, 2, 1]]);
  gitMock.commit.mockResolvedValue('local-commit');
  gitMock.listBranches.mockResolvedValue(['main']);
  gitMock.listTags.mockResolvedValue([]);
  gitMock.currentBranch.mockResolvedValue('main');
  gitMock.resolveRef.mockResolvedValue('existing-head');
  gitMock.log.mockResolvedValue([
    {
      oid: 'local-commit',
      commit: { message: 'Local version', author: { name: 'Closure', timestamp: 1 }, parent: [] },
    },
  ]);
  gitMock.readCommit.mockResolvedValue({ commit: { parent: [] } });
  gitMock.readBlob.mockResolvedValue({ blob: new Uint8Array() });
  setRestoreProjectRunChecker(() => false);
  setRestoreSourceReconciler(async () => ({ state: 'completed' }));
  registerGitIpc((event, requestedProject) => {
    expect(event).toBe(restoreEvent);
    return { projectPath: String(requestedProject), assertCurrent: () => undefined };
  }, boundaryExecutor);
});

describe('project Git root boundary', () => {
  it('an ancestor repository does not enable project version management', async () => {
    gitMock.findRoot.mockResolvedValue(parentRoot);
    expect(await isGitRepo(projectDir)).toBe(false);
    expectNoRepositoryAccess();
  });

  it('a relative cwd fallback does not become the project repository', async () => {
    gitMock.findRoot.mockResolvedValue('.');
    await expect(createNode(projectDir, 'snapshot', 'milestone')).rejects.toThrow();
    expectNoRepositoryAccess();
  });

  it('manual saves refuse ancestors before staging, committing or tagging', async () => {
    gitMock.findRoot.mockResolvedValue(parentRoot);
    await expect(createNode(projectDir, 'snapshot', 'milestone')).rejects.toThrow();
    expectNoRepositoryAccess();
  });

  it('backup dirty checks refuse ancestors without reading their status', async () => {
    gitMock.findRoot.mockResolvedValue(parentRoot);
    await expect(statusCount(projectDir)).rejects.toThrow();
    expectNoRepositoryAccess();
  });

  it('first-node initialization leaves the ancestor HEAD and index untouched', async () => {
    gitMock.findRoot.mockResolvedValue(parentRoot);
    expect(await commitProjectCreateNode(projectDir)).toEqual({ committed: false });
    expectNoRepositoryAccess();
  });

  it('a nested new project initializes and snapshots only its own directory', async () => {
    gitMock.findRoot.mockResolvedValue(parentRoot);
    expect(await initRepo(projectDir)).toEqual({ initialized: true });
    expect(gitMock.init).toHaveBeenCalledWith(
      expect.objectContaining({ dir: projectDir, defaultBranch: 'main' }),
    );
    expect(gitMock.statusMatrix).toHaveBeenCalledWith(expect.objectContaining({ dir: projectDir }));
    expect(gitMock.add).toHaveBeenCalledWith(
      expect.objectContaining({ dir: projectDir, filepath: 'project.yaml' }),
    );
    expect(gitMock.commit).toHaveBeenCalledWith(
      expect.objectContaining({ dir: projectDir, message: '开启版本管理' }),
    );
    expect(gitMock.tag).not.toHaveBeenCalled();
  });

  it('an empty nested project initializes locally without an empty commit', async () => {
    gitMock.findRoot.mockResolvedValue(parentRoot);
    gitMock.statusMatrix.mockResolvedValue([]);
    expect(await initRepo(projectDir)).toEqual({ initialized: true });
    expect(gitMock.init).toHaveBeenCalledWith(expect.objectContaining({ dir: projectDir }));
    expect(gitMock.statusMatrix).toHaveBeenCalledWith(expect.objectContaining({ dir: projectDir }));
    expect(gitMock.add).not.toHaveBeenCalled();
    expect(gitMock.commit).not.toHaveBeenCalled();
  });

  it('an existing local repository keeps initialization idempotent', async () => {
    expect(await isGitRepo(projectDir)).toBe(true);
    expect(await initRepo(projectDir)).toEqual({ initialized: false });
    expectNoRepositoryAccess();
  });

  it('local save, status and first-node behavior remains available', async () => {
    expect(await statusCount(projectDir)).toBe(1);
    expect(await createNode(projectDir, 'snapshot', 'milestone')).toEqual({ oid: 'local-commit' });
    expect(gitMock.commit).toHaveBeenCalledWith(
      expect.objectContaining({ dir: projectDir, message: 'snapshot' }),
    );
    expect(gitMock.tag).toHaveBeenCalledWith(
      expect.objectContaining({ dir: projectDir, ref: 'milestone' }),
    );
    gitMock.resolveRef.mockRejectedValue(new Error('unborn HEAD'));
    expect(await commitProjectCreateNode(projectDir)).toEqual({ committed: true });
    expect(gitMock.commit).toHaveBeenCalledWith(
      expect.objectContaining({ dir: projectDir, message: '项目创建' }),
    );
  });

  it('canonical aliases use the physical project root without widening the scope', async () => {
    const alias = path.join(process.cwd(), 'fixture', 'novel-alias');
    vi.mocked(fs.promises.realpath).mockImplementation(async (file) =>
      path.resolve(file.toString()) === alias ? projectDir : path.resolve(file.toString()),
    );
    expect(await createNode(alias, 'snapshot')).toEqual({ oid: 'local-commit' });
    expect(gitMock.findRoot).toHaveBeenCalledWith(
      expect.objectContaining({ filepath: projectDir }),
    );
    expect(gitMock.commit).toHaveBeenCalledWith(expect.objectContaining({ dir: projectDir }));
  });
});

describe('Git IPC ancestor isolation', () => {
  it.each([
    ['git:log', [4], []],
    ['git:commit-diff', ['old-oid'], []],
    ['git:file-at-commit', ['old-oid', 'private.txt'], null],
    ['git:list-branches', [], []],
    ['git:current-branch', [], 'HEAD'],
    ['git:status-count', [], 0],
  ])(
    '%s returns its existing failure result without accessing the ancestor',
    async (channel, args, result) => {
      gitMock.findRoot.mockResolvedValue(parentRoot);
      expect(await invoke(channel as string, ...(args as unknown[]))).toEqual(result);
      expectNoRepositoryAccess();
    },
  );

  it.each([
    ['git:create-node', ['snapshot', 'milestone']],
    ['git:create-branch', ['other', 'old-oid']],
    ['git:checkout-branch', ['other']],
    ['git:restore-version', ['old-oid', 'restore']],
  ])('%s rejects before any ancestor mutation', async (channel, args) => {
    gitMock.findRoot.mockResolvedValue(parentRoot);
    await expect(invoke(channel as string, ...(args as unknown[]))).rejects.toThrow();
    expectNoRepositoryAccess();
  });

  it('local history and branch/restore operations remain project-scoped', async () => {
    expect(await invoke('git:log', 4)).toEqual([
      expect.objectContaining({ message: 'Local version' }),
    ]);
    expect(await invoke('git:current-branch')).toBe('main');
    await invoke('git:create-branch', 'other', 'local-commit');
    gitMock.listBranches.mockResolvedValueOnce(['main', 'other']);
    await invoke('git:checkout-branch', 'other');
    expect(eventSend).toHaveBeenLastCalledWith('tool:event', {
      type: 'git:changed',
      projectPath: projectDir,
    });
    expect(await invoke('git:restore-version', 'local-commit', 'restore')).toMatchObject({
      state: 'partial-or-unknown',
      effect: 'confirmed',
    });
    expect(eventSend).toHaveBeenLastCalledWith('tool:event', {
      type: 'git:changed',
      projectPath: projectDir,
    });
    gitMock.statusMatrix.mockResolvedValue([]);
    expect(await invoke('git:restore-version', 'local-commit', 'restore unchanged')).toMatchObject({
      state: 'partial-or-unknown',
      effect: 'confirmed',
    });
    expect(eventSend).toHaveBeenLastCalledWith('tool:event', {
      type: 'git:changed',
      projectPath: projectDir,
    });
    for (const [name, fn] of downstreamGit) {
      if (name === 'TREE') continue;
      for (const [options] of fn.mock.calls)
        expect(options, name).toEqual(expect.objectContaining({ dir: projectDir }));
    }
  });
});

describe('native Git tool ancestor isolation', () => {
  it.each([
    ['git_status', gitStatusHandler],
    ['git_log', gitLogHandler],
    ['git_diff', gitDiffHandler],
    ['git_commit', gitCommitHandler],
  ] as const)('%s refuses the ancestor before reads or effects', async (_name, handler) => {
    gitMock.findRoot.mockResolvedValue(parentRoot);
    await expect(handler(toolContext({ message: 'snapshot' }))).rejects.toThrow();
    expectNoRepositoryAccess();
  });

  it('local status, log, diff and commit tools remain usable', async () => {
    expect((await gitStatusHandler(toolContext())).metadata).toMatchObject({ count: 1 });
    expect((await gitLogHandler(toolContext())).metadata).toMatchObject({ count: 1 });
    expect(
      (await gitDiffHandler(toolContext({ filepath: 'project.yaml' }))).metadata,
    ).toMatchObject({ count: 1 });
    expect((await gitCommitHandler(toolContext({ message: 'snapshot' }))).metadata).toMatchObject({
      oid: 'local-commit',
    });
    expect(gitMock.add).toHaveBeenCalledWith(
      expect.objectContaining({ dir: projectDir, filepath: 'project.yaml' }),
    );
    expect(gitMock.commit).toHaveBeenCalledWith(
      expect.objectContaining({ dir: projectDir, message: 'snapshot' }),
    );
  });
});
