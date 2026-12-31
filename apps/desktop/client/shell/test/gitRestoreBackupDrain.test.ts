import { afterEach, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
vi.mock('electron', () => ({
  app: { getPath: () => process.env.USERPROFILE, isPackaged: false },
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('@closure/shell-core/logger', () => ({
  getLogger: () => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn() }),
}));
import { createNativeRestoreWriteOwner } from '@closure/pi-runtime-host/runtime/piDurable/nativeRestoreAuthorWrite';
import {
  sealProjectWritesForRestore,
  withProjectLock,
  isProjectLockHeld,
} from '@closure/storage-engine/fs/projectWriteLock';
import {
  sealBackupSchedulerForRestore,
  flushProjectNow,
  _setBackupSchedulerDepsForTest,
} from '../main/ipc/backupScheduler';
function deferred() {
  let resolve!: () => void;
  return {
    promise: new Promise<void>((r) => {
      resolve = r;
    }),
    resolve: () => resolve(),
  };
}
function fixture() {
  const temp = path.resolve(process.env.TEMP!);
  return fs.mkdtempSync(path.join(temp, 'restore-drain-'));
}
function ownerFor(dir: string, backup = true) {
  const owner = createNativeRestoreWriteOwner(
    { projectPath: dir, targetOid: 'a'.repeat(40), actionId: 'drain' },
    { projectPath: dir, assertCurrent() {} },
    { namespace: 'project', workId: 'A', registryId: '10001' },
  );
  sealProjectWritesForRestore(owner);
  for (const kind of ['agent', 'native', 'materials', 'transcripts', 'watchers'] as const)
    owner.attach(kind, { assertSealed() {}, async drain() {}, release() {} });
  if (backup) sealBackupSchedulerForRestore(owner);
  else owner.attach('backup', { assertSealed() {}, async drain() {}, release() {} });
  return owner;
}
afterEach(() => {
  _setBackupSchedulerDepsForTest();
});
it('pre-seal FIFO work finishes in order; no new admission or inherited maintenance permission is accepted', async () => {
  const root = fixture(),
    entered = deferred(),
    release = deferred(),
    order: string[] = [];
  const first = withProjectLock(root, async () => {
    order.push('first');
    entered.resolve();
    await release.promise;
  });
  await entered.promise;
  const second = withProjectLock(root, async () => {
    order.push('second');
  });
  const owner = ownerFor(root, false);
  const drain = owner.drain();
  await expect(
    withProjectLock(root, async () => {
      order.push('new');
    }),
  ).rejects.toThrow('restore');
  release.resolve();
  await first;
  await second;
  await drain;
  expect(order).toEqual(['first', 'second']);
  await owner.release();
});
it('existing real backup flush holds its one lock through status and commit, joins actual completion, and does not stop another project', async () => {
  const root = fixture(),
    other = fixture(),
    entered = deferred(),
    release = deferred(),
    committed: string[] = [];
  _setBackupSchedulerDepsForTest({
    isGitRepo: async (dir) => {
      expect(isProjectLockHeld(dir)).toBe(true);
      if (dir === root) {
        entered.resolve();
        await release.promise;
      }
      return true;
    },
    statusCount: async () => 1,
    createNode: async (dir) => {
      expect(isProjectLockHeld(dir)).toBe(true);
      committed.push(dir);
      return { oid: 'b'.repeat(40) };
    },
    tagExists: async () => false,
  });
  const flush = flushProjectNow(root, 'close');
  await entered.promise;
  const owner = ownerFor(root);
  let drained = false;
  const drain = owner.drain().then(() => {
    drained = true;
  });
  await Promise.resolve();
  expect(drained).toBe(false);
  await expect(flushProjectNow(root, 'close')).resolves.toBe('skipped');
  await expect(flushProjectNow(other, 'close')).resolves.toBe('committed');
  expect(committed).toEqual([other]);
  release.resolve();
  await expect(flush).resolves.toBe('committed');
  await drain;
  expect(committed).toEqual([other, root]);
  await owner.release();
});
it('a real accepted backup failure propagates into drain and keeps this project closed', async () => {
  const root = fixture(),
    entered = deferred(),
    release = deferred();
  _setBackupSchedulerDepsForTest({
    isGitRepo: async () => {
      entered.resolve();
      await release.promise;
      return true;
    },
    statusCount: async () => 1,
    createNode: async () => {
      throw new Error('real flush failed');
    },
    tagExists: async () => false,
  });
  const flush = flushProjectNow(root, 'close');
  await entered.promise;
  const owner = ownerFor(root),
    drain = owner.drain();
  release.resolve();
  await expect(flush).resolves.toBe('failed');
  await expect(drain).rejects.toThrow('restore-drain-failed');
  await expect(withProjectLock(root, async () => {})).rejects.toThrow('restore');
});
