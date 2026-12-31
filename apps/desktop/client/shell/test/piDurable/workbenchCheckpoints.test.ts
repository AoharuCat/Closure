// Audited SQLite memory + wholly mocked Git; never executes Git/FS/App code.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
vi.mock('@closure/storage-engine/fs/gitOperations', () => ({
  createNode: vi.fn(),
  initRepo: vi.fn(),
  isGitRepo: vi.fn(),
  statusCount: vi.fn(),
}));
import {
  createNode,
  initRepo,
  isGitRepo,
  statusCount,
} from '@closure/storage-engine/fs/gitOperations';
import { WorkbenchCheckpoints } from '@closure/pi-runtime-host/runtime/piDurable/workbenchCheckpoints';
import { BetterSqliteAdapter } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import { applyClosurePiHostSchema } from '@closure/pi-runtime-host/runtime/piDurable/hostSchema';
const opened: BetterSqliteAdapter[] = [];
beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(isGitRepo).mockResolvedValue(true);
  vi.mocked(statusCount).mockResolvedValue(1);
});
afterEach(async () => {
  await Promise.all(opened.splice(0).map((db) => db.close()));
});
function fixture() {
  const db = BetterSqliteAdapter.open(':memory:');
  opened.push(db);
  db.transactionSync((tx) => {
    applyClosurePiHostSchema(tx, 0);
    tx.runSync(
      'INSERT INTO closure_pi_bindings VALUES(?,?,?,?,?)',
      '1',
      'task',
      'hash',
      JSON.stringify({ original: 'preserved' }),
      0,
    );
  });
  return { db, checkpoints: new WorkbenchCheckpoints('project', async () => db) };
}
it('takes one preimage including saved author work and a postimage on the existing operation binding', async () => {
  const f = fixture();
  vi.mocked(createNode)
    .mockResolvedValueOnce({ oid: 'pre' })
    .mockResolvedValueOnce({ oid: 'post' });
  await Promise.all([f.checkpoints.begin('1', 'task'), f.checkpoints.begin('1', 'task')]);
  expect(createNode).toHaveBeenCalledTimes(1);
  expect(createNode).toHaveBeenNthCalledWith(1, 'project', 'AI 任务开始前 · 已保存的作者内容');
  expect(initRepo).not.toHaveBeenCalled();
  await f.checkpoints.finish('1', 'task', 'completed');
  expect(createNode).toHaveBeenCalledTimes(2);
  expect(createNode).toHaveBeenNthCalledWith(2, 'project', 'AI任务结束 · 已完成');
  const row = await f.db.get<{ binding_json: string }>(
    'SELECT binding_json FROM closure_pi_bindings',
  );
  expect(JSON.parse(row!.binding_json)).toEqual({ original: 'preserved' });
  expect(
    JSON.parse(
      (await f.db.get<{ record_json: string }>(
        'SELECT record_json FROM closure_pi_workbench_checkpoints',
      ))!.record_json,
    ),
  ).toMatchObject({ preOid: 'pre', postOid: 'post', status: 'completed' });
});
it('reports no effect on pre failure and possible partial effect on post failure, retaining the preimage', async () => {
  const a = fixture();
  vi.mocked(createNode).mockRejectedValueOnce(new Error('no pre'));
  await expect(a.checkpoints.begin('1', 'task')).rejects.toMatchObject({
    phase: 'pre',
    effect: 'none',
  });
  const b = fixture();
  vi.mocked(createNode)
    .mockResolvedValueOnce({ oid: 'pre' })
    .mockRejectedValueOnce(new Error('no post'));
  await b.checkpoints.begin('1', 'task');
  await expect(b.checkpoints.finish('1', 'task', 'error')).rejects.toMatchObject({
    phase: 'post',
    effect: 'possible',
    preOid: 'pre',
  });
  expect(createNode).toHaveBeenCalledWith('project', 'AI任务结束 · 未完成');
  expect(
    JSON.parse(
      (await b.db.get<{ record_json: string }>(
        'SELECT record_json FROM closure_pi_workbench_checkpoints',
      ))!.record_json,
    ),
  ).toMatchObject({ preOid: 'pre', status: 'post-failed' });
});
it('localizes aborted checkpoint commit messages without English status suffixes', async () => {
  const f = fixture();
  vi.mocked(createNode)
    .mockResolvedValueOnce({ oid: 'pre' })
    .mockResolvedValueOnce({ oid: 'post-abort' });
  await f.checkpoints.begin('1', 'task');
  await f.checkpoints.finish('1', 'task', 'aborted');
  expect(createNode).toHaveBeenNthCalledWith(2, 'project', 'AI任务结束 · 已中止');
});

it('rejects closed checkpoints by default, clears rejected pending entry, and allows explicit reopen with fresh pre/post images', async () => {
  const f = fixture();
  vi.mocked(createNode)
    .mockResolvedValueOnce({ oid: 'pre-1' })
    .mockResolvedValueOnce({ oid: 'post-1' })
    .mockResolvedValueOnce({ oid: 'pre-2' })
    .mockResolvedValueOnce({ oid: 'post-2' });

  await f.checkpoints.begin('1', 'task');
  await f.checkpoints.finish('1', 'task', 'completed');

  // Default begin() stays 100% fail-closed on a completed checkpoint.
  await expect(f.checkpoints.begin('1', 'task')).rejects.toMatchObject({
    phase: 'pre',
    effect: 'none',
    preOid: 'pre-1',
    cause: expect.objectContaining({ message: 'workbench-checkpoint-operation-closed' }),
  });
  // Rejected promise must be evicted from pending map (not permanently poisoned).
  expect(f.checkpoints.hasPending('1', 'task')).toBe(false);

  // Explicit allowReopenClosed captures a fresh pre-image and moves row back to prepared.
  const reopened = await f.checkpoints.begin('1', 'task', { allowReopenClosed: true });
  expect(reopened).toEqual({ version: 1, preOid: 'pre-2', status: 'prepared' });
  expect(f.checkpoints.hasPending('1', 'task')).toBe(true);
  expect(
    JSON.parse(
      (await f.db.get<{ record_json: string }>(
        'SELECT record_json FROM closure_pi_workbench_checkpoints',
      ))!.record_json,
    ),
  ).toEqual({ version: 1, preOid: 'pre-2', status: 'prepared' });

  // Finishing the reopened segment seals post-image cleanly and preserves original binding untouched.
  await f.checkpoints.finish('1', 'task', 'completed');
  expect(f.checkpoints.hasPending('1', 'task')).toBe(false);
  expect(
    JSON.parse(
      (await f.db.get<{ record_json: string }>(
        'SELECT record_json FROM closure_pi_workbench_checkpoints',
      ))!.record_json,
    ),
  ).toMatchObject({ preOid: 'pre-2', postOid: 'post-2', status: 'completed' });
  const row = await f.db.get<{ binding_json: string }>(
    'SELECT binding_json FROM closure_pi_bindings',
  );
  expect(JSON.parse(row!.binding_json)).toEqual({ original: 'preserved' });
});
