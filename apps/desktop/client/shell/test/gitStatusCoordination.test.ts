import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import git from 'isomorphic-git';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai';
import { atomicWriteFileSync } from '../../../../../packages/shared-contracts/src/fs/atomicWrite';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { registerGitIpc, statusCount } from '../main/ipc/gitIpc';
import {
  isProjectLockHeld,
  projectWriteKey,
  withProjectLock,
} from '@closure/storage-engine/fs/projectWriteLock';
import { withWorkbenchWriteGuard } from '@closure/shell-core/core/workbenchWriteGuard';
import { openClosurePiDurableRuntime } from '@closure/pi-runtime-host/runtime/piDurable/factory';
import { DEFAULT_NATIVE_DIALOGUE_ACTOR } from '@closure/pi-runtime-host/runtime/piDurable/nativeSessionPresentationWitness';
import { assertNoPendingNativeRestore } from '@closure/pi-runtime-host/runtime/piDurable/nativeRestoreReceipt';

const { handlers } = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
}));
vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) =>
      handlers.set(channel, handler),
  },
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('@closure/shell-core/logger', () => ({ getLogger: () => ({ warn: vi.fn() }) }));

const relativeTarget = 'assets/studio/workbench.json';
const headBytes = '{"version":1}';
const editedBytes = '{"version":2,"author":"真实 Git tracked content read 中文"}';
const publishedBytes = '{"version":3,"publication":"same project FIFO writer"}';
const author = { name: 'Owned fixture', email: 'fixture@example.invalid' };
const roots: string[] = [];
const realReadFile = fs.promises.readFile.bind(fs.promises);

function barrier() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
function retain(name: string, value: unknown): void {
  const destination = process.env.GIT_STATUS_OBSERVATIONS;
  if (!destination || !path.isAbsolute(destination)) return;
  fs.appendFileSync(destination, JSON.stringify({ name, value }) + '\n');
}
async function fixture(): Promise<string> {
  const parent =
    process.env.GIT_STATUS_FIXTURES ||
    fs.mkdtempSync(
      path.join(
        process.env.TEMP || process.env.TMP || require('node:os').tmpdir(),
        'closure-git-status-',
      ),
    );
  const info = fs.lstatSync(parent);
  if (!info.isDirectory() || info.isSymbolicLink())
    throw new Error('ordinary owned fixture parent required');
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'git-status-')));
  // Retain these exclusively-created fixtures and native histories; no recursive teardown.
  roots.push(root);
  fs.mkdirSync(path.dirname(path.join(root, relativeTarget)), { recursive: true });
  fs.writeFileSync(path.join(root, relativeTarget), headBytes);
  await git.init({ fs, dir: root, defaultBranch: 'fixture' });
  await git.add({ fs, dir: root, filepath: relativeTarget });
  const oid = await git.commit({ fs, dir: root, message: 'Tracked Studio fixture', author });
  const tracked = await git.listFiles({ fs, dir: root });
  expect(tracked).toContain(relativeTarget);
  expect(
    Buffer.from((await git.readBlob({ fs, dir: root, oid, filepath: relativeTarget })).blob),
  ).toEqual(Buffer.from(headBytes));
  fs.writeFileSync(path.join(root, relativeTarget), editedBytes);
  expect(Buffer.byteLength(editedBytes)).not.toBe(Buffer.byteLength(headBytes));
  allowPath(root);
  return root;
}
async function invoke(root: string): Promise<unknown> {
  const handler = handlers.get('git:status-count');
  if (!handler) throw new Error('actual Git status handler missing');
  const frame = {};
  const event = {
    senderFrame: frame,
    sender: { id: 1, mainFrame: frame, isDestroyed: () => false },
  };
  return await handler(event, root);
}
function heldContentRead(root: string, events: string[]) {
  const target = path.join(root, relativeTarget);
  const opened = barrier(),
    release = barrier();
  let reads = 0,
    closed = false,
    heldProjectLock = false;
  vi.spyOn(fs.promises, 'readFile').mockImplementation(async (file, options) => {
    if (typeof file !== 'string' || path.resolve(file) !== target)
      return await realReadFile(file, options);
    reads++;
    const handle = await fs.promises.open(file, 'r');
    heldProjectLock = isProjectLockHeld(root);
    events.push('reader-open');
    opened.release();
    try {
      await release.promise;
      return await handle.readFile(options);
    } finally {
      await handle.close();
      closed = true;
      events.push('reader-close');
    }
  });
  return { opened, release, facts: () => ({ reads, closed, heldProjectLock }) };
}

beforeEach(() => {
  handlers.clear();
  registerGitIpc();
});
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) revokePath(root);
});

describe('Git status shares the existing project publication FIFO', () => {
  it('registered status reader closes its real tracked-content handle before the queued atomic writer executes', async () => {
    const root = await fixture(),
      target = path.join(root, relativeTarget),
      events: string[] = [];
    const reader = heldContentRead(root, events);
    const realMatrix = git.statusMatrix.bind(git);
    vi.spyOn(git, 'statusMatrix').mockImplementation(async (options) => {
      const matrix = await realMatrix(options);
      events.push('matrix-settled');
      return matrix;
    });
    const status = invoke(root);
    const observedStatus = status.then(
      (value) => ({ value }),
      (error) => ({ error }),
    );
    let writer: Promise<{ error?: unknown }> | undefined;
    let entered = false;
    try {
      await reader.opened.promise;
      writer = withProjectLock(root, () => {
        entered = true;
        events.push('writer-enter');
        atomicWriteFileSync(target, publishedBytes, 'utf8');
        events.push('writer-published');
      }).then(
        () => ({}),
        (error) => ({ error }),
      );
      await turn();
      events.push(entered ? 'writer-overlapped' : 'writer-waiting');
      expect(fs.readFileSync(target, 'utf8')).toBe(editedBytes);
    } finally {
      reader.release.release();
      await observedStatus;
      await writer;
    }
    const result = await writer;
    const failure = result?.error;
    retain('reader-before-writer', {
      events,
      ...reader.facts(),
      writerError:
        failure instanceof Error
          ? { message: failure.message, code: (failure as NodeJS.ErrnoException).code }
          : failure,
      finalBytes: fs.readFileSync(target, 'utf8'),
    });
    expect(result).toEqual({});
    expect(await status).toBe(1);
    expect(reader.facts()).toEqual({ reads: 1, closed: true, heldProjectLock: true });
    expect(events).toEqual([
      'reader-open',
      'writer-waiting',
      'reader-close',
      'matrix-settled',
      'writer-enter',
      'writer-published',
    ]);
    expect(fs.readFileSync(target, 'utf8')).toBe(publishedBytes);
  });

  it('a prior writer finishes before root discovery or any Git status read begins', async () => {
    const root = await fixture(),
      target = path.join(root, relativeTarget),
      entered = barrier(),
      release = barrier();
    const discovery: string[] = [];
    const realpath = fs.promises.realpath.bind(fs.promises);
    vi.spyOn(fs.promises, 'realpath').mockImplementation(async (file) => {
      discovery.push(String(file));
      expect(isProjectLockHeld(root)).toBe(true);
      return await realpath(file);
    });
    const writer = withProjectLock(root, async () => {
      entered.release();
      await release.promise;
      atomicWriteFileSync(target, publishedBytes, 'utf8');
    });
    await entered.promise;
    const status = invoke(root);
    try {
      await turn();
      expect(discovery).toEqual([]);
    } finally {
      release.release();
      await writer;
      await status;
    }
    expect(await status).toBe(1);
    expect(discovery.length).toBeGreaterThan(0);
    expect(fs.readFileSync(target, 'utf8')).toBe(publishedBytes);
  });

  it('backup/checkpoint-style same-root calls use the held canonical lock without a nested FIFO wait', async () => {
    const root = await fixture(),
      alias = root + path.sep + '.';
    const physicalAlias = path.join(path.dirname(root), path.basename(root) + '-junction');
    fs.symlinkSync(root, physicalAlias, 'junction');
    expect(projectWriteKey(physicalAlias)).toBe(projectWriteKey(root));
    try {
      for (const spelling of [alias.replaceAll('\\', '/'), physicalAlias]) {
        let qualifications = 0;
        await expect(
          withWorkbenchWriteGuard(
            root,
            async () => {
              qualifications++;
            },
            () =>
              withProjectLock(root, async () => {
                expect(isProjectLockHeld(spelling)).toBe(true);
                return await statusCount(spelling);
              }),
          ),
        ).resolves.toBe(1);
        expect(qualifications).toBe(1);
      }
    } finally {
      fs.unlinkSync(physicalAlias);
    }
  });

  it('holding another project never bypasses the requested project FIFO', async () => {
    const root = await fixture(),
      other = await fixture(),
      entered = barrier(),
      release = barrier();
    const first = withProjectLock(root, async () => {
      entered.release();
      await release.promise;
    });
    await entered.promise;
    let read = false;
    const matrix = git.statusMatrix.bind(git);
    vi.spyOn(git, 'statusMatrix').mockImplementation(async (options) => {
      read = true;
      expect(isProjectLockHeld(root)).toBe(true);
      return await matrix(options);
    });
    const nested = withProjectLock(other, async () => {
      expect(isProjectLockHeld(root)).toBe(false);
      return await statusCount(root);
    });
    try {
      await turn();
      expect(read).toBe(false);
    } finally {
      release.release();
      await first;
      await nested;
    }
    expect(await nested).toBe(1);
    expect(read).toBe(true);
  });

  it('retains native restore admission and the registered handler failure result', async () => {
    const root = await fixture();
    fs.mkdirSync(path.join(root, '.closure/runtime'), { recursive: true });
    const runtime = await openClosurePiDurableRuntime({
      dbPath: path.join(root, '.closure/runtime/pi-durable.sqlite'),
      openMode: 'create',
      ownerId: `desktop-main:${root}`,
      actor: DEFAULT_NATIVE_DIALOGUE_ACTOR,
      projectPath: root,
      models: createModels(),
    });
    try {
      runtime.services.latchAdmission('git-restore:owned-status-fixture');
    } finally {
      await runtime.close();
    }
    expect(() => assertNoPendingNativeRestore(root)).toThrow('native-restore-pending');
    const journal = path.join(root, '.closure/runtime/pi-durable.sqlite');
    const before = fs.readFileSync(journal);
    const read = vi.spyOn(git, 'statusMatrix');
    await expect(statusCount(root)).rejects.toThrow('native-restore-pending');
    expect(await invoke(root)).toBe(0);
    expect(read).not.toHaveBeenCalled();
    expect(fs.readFileSync(journal)).toEqual(before);
  });

  it('revalidates the existing workbench guard after waiting and never reads revoked work', async () => {
    const root = await fixture(),
      entered = barrier(),
      release = barrier();
    const writer = withProjectLock(root, async () => {
      entered.release();
      await release.promise;
    });
    await entered.promise;
    let current = true,
      qualifications = 0;
    const read = vi.spyOn(git, 'statusMatrix');
    const status = withWorkbenchWriteGuard(
      root,
      async () => {
        qualifications++;
        if (!current) throw new Error('fixture-authority-revoked');
      },
      () => statusCount(root),
    );
    const refused = expect(status).rejects.toThrow('fixture-authority-revoked');
    try {
      expect(qualifications).toBe(0);
      current = false;
    } finally {
      release.release();
      await writer;
      await refused;
    }
    expect(qualifications).toBe(1);
    expect(read).not.toHaveBeenCalled();
    await expect(statusCount(root)).resolves.toBe(1);
  });

  it('retains ancestor-repository and unregistered-path refusal', async () => {
    const root = await fixture(),
      nested = path.join(root, 'nested-project');
    fs.mkdirSync(nested);
    const matrix = vi.spyOn(git, 'statusMatrix');
    await expect(statusCount(nested)).rejects.toThrow('版本管理仓库必须位于当前项目目录');
    expect(await invoke(nested)).toBe(0);
    revokePath(root);
    expect(await invoke(root)).toBe(0);
    expect(matrix).not.toHaveBeenCalled();
    expect(fs.readFileSync(path.join(root, relativeTarget), 'utf8')).toBe(editedBytes);
  });
});
