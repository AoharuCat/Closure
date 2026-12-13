import { createNode, initRepo, isGitRepo, statusCount } from '../../ipc/gitIpc';
import { withProjectLock } from '../../fs/projectWriteLock';
import type { BetterSqliteAdapter } from './sqliteAdapter';

export interface WorkbenchCheckpoint {
  readonly version: 1;
  readonly preOid: string;
  readonly postOid?: string;
  readonly status: 'prepared' | 'completed' | 'aborted' | 'error' | 'post-failed';
  readonly error?: string;
}
export class WorkbenchCheckpointError extends Error {
  constructor(
    readonly phase: 'pre' | 'post',
    readonly effect: 'none' | 'possible',
    readonly preOid?: string,
    options?: ErrorOptions,
  ) {
    super(`workbench-checkpoint-${phase}-failed`, options);
    this.name = 'WorkbenchCheckpointError';
  }
}
/** Task versions use existing Git plus metadata keyed to its original native binding, without mutating its frozen input hash. */
export class WorkbenchCheckpoints {
  private readonly pending = new Map<string, Promise<WorkbenchCheckpoint>>();
  constructor(
    private readonly projectPath: string,
    private readonly adapter: () => Promise<BetterSqliteAdapter>,
  ) {}
  private key(conversationId: string, requestId: string): string {
    return `${conversationId}\0${requestId}`;
  }
  private async read(
    conversationId: string,
    requestId: string,
  ): Promise<WorkbenchCheckpoint | undefined> {
    const db = await this.adapter();
    return db.transactionSyncQueued((tx) => {
      const row = tx.getSync<{ binding_json: string }>(
        'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
        conversationId,
        requestId,
      );
      if (!row) throw new Error('workbench-checkpoint-binding-missing');
      const checkpoint = tx.getSync<{ record_json: string }>(
        'SELECT record_json FROM closure_pi_workbench_checkpoints WHERE conversation_id=? AND request_id=?',
        conversationId,
        requestId,
      );
      return checkpoint ? (JSON.parse(checkpoint.record_json) as WorkbenchCheckpoint) : undefined;
    });
  }
  private async record(
    conversationId: string,
    requestId: string,
    checkpoint: WorkbenchCheckpoint,
  ): Promise<void> {
    const db = await this.adapter();
    await db.transactionSyncQueued((tx) => {
      const row = tx.getSync<{ binding_json: string }>(
        'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
        conversationId,
        requestId,
      );
      if (!row) throw new Error('workbench-checkpoint-binding-missing');
      const binding = JSON.parse(row.binding_json);
      if (!binding || typeof binding !== 'object')
        throw new Error('workbench-checkpoint-binding-corrupt');
      tx.runSync(
        'INSERT INTO closure_pi_workbench_checkpoints VALUES(?,?,?) ON CONFLICT(conversation_id,request_id) DO UPDATE SET record_json=excluded.record_json',
        conversationId,
        requestId,
        JSON.stringify(checkpoint),
      );
    });
  }
  begin(conversationId: string, requestId: string): Promise<WorkbenchCheckpoint> {
    const key = this.key(conversationId, requestId);
    const previous = this.pending.get(key);
    if (previous) return previous;
    const created = (async () => {
      const existing = await this.read(conversationId, requestId);
      if (existing && existing.status !== 'prepared')
        throw new WorkbenchCheckpointError('pre', 'none', existing.preOid, {
          cause: new Error('workbench-checkpoint-operation-closed'),
        });
      if (existing) return existing;
      try {
        const checkpoint = await withProjectLock(this.projectPath, async () => {
          if (!(await isGitRepo(this.projectPath))) await initRepo(this.projectPath);
          const pre = await createNode(this.projectPath, 'AI任务开始前 · 已保存的作者内容');
          return { version: 1 as const, preOid: pre.oid, status: 'prepared' as const };
        });
        await this.record(conversationId, requestId, checkpoint);
        return checkpoint;
      } catch (cause) {
        throw new WorkbenchCheckpointError('pre', 'none', undefined, { cause });
      }
    })();
    this.pending.set(key, created);
    return created;
  }
  async finish(
    conversationId: string,
    requestId: string,
    status: 'completed' | 'aborted' | 'error',
  ): Promise<void> {
    const key = this.key(conversationId, requestId);
    const started = this.pending.get(key);
    if (!started) return;
    let checkpoint: WorkbenchCheckpoint;
    try {
      checkpoint = await started;
    } catch {
      this.pending.delete(key);
      return;
    }
    try {
      const postOid = await withProjectLock(this.projectPath, async () =>
        (await statusCount(this.projectPath)) === 0
          ? checkpoint.preOid
          : (await createNode(this.projectPath, `AI任务结束 · ${status}`)).oid,
      );
      await this.record(conversationId, requestId, { ...checkpoint, postOid, status });
    } catch (cause) {
      await this.record(conversationId, requestId, {
        ...checkpoint,
        status: 'post-failed',
        error: String(cause),
      }).catch(() => {});
      throw new WorkbenchCheckpointError('post', 'possible', checkpoint.preOid, { cause });
    } finally {
      this.pending.delete(key);
    }
  }
}
