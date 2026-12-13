// ── MR-5 M5_CODEMODE：run/审计/store 持久层（唯一 Durable authority 内）──
//
// 不建第二 runDB/queue：全部行落既有 per-project Durable 连接（BetterSqliteAdapter），
// schema 为独立版本线 closure_codemode_* v1（schema.ts）。合同要点：
// - outer run 行 begin 即提交（脚本尚未执行也是已提交事实：防「找不到 result
//   即未执行」误判）；非 terminal run_key 重入 = typed conflict，terminal 重入
//   = run-completed（不静默重跑、不 heap 续跑；新作者重试 = 新 callId 新键）。
// - 每 leaf 审计行在 dispatch 前落（ordinal/occurrence/target），结算回填
//   status/result；VM 结束后到达的事实 late=1 落账（迟到事实不推进失效 run）。
// - store 行与 blob 行走宿主事务；删除仅按宿主 retention，且不自动删除与
//   unknown leaf 关联的数据。

import { createHash } from 'node:crypto';
import type { BetterSqliteAdapter, BetterSqliteTransactionContext } from '../piDurable';
import { applyClosureCodeModeSchema, CLOSURE_CODEMODE_SCHEMA_VERSION } from './schema';

export type CodeModeRunStatus =
  | 'running'
  | 'completed'
  | 'partial'
  | 'failed'
  | 'aborted'
  | 'unknown';

export interface CodeModeRunStartRecord {
  readonly runKey: string;
  readonly conversationId: string;
  readonly callId: string;
  readonly outerTaskId?: string;
  readonly projectPath: string;
  readonly actor: string;
  readonly scriptDigest: string;
  readonly scriptVersion: string;
  readonly scriptSource: string;
  readonly bindingJson: string;
  readonly budgetsJson: string;
}

export interface CodeModeRunFinalRecord {
  readonly status: Exclude<CodeModeRunStatus, 'running'>;
  readonly resultKind:
    | 'value'
    | 'script-error'
    | 'timeout'
    | 'aborted'
    | 'sandbox'
    | 'budget'
    | 'crash'
    | 'stalled';
  readonly valueJson?: string;
  readonly rawValueRef?: string;
  readonly finalOutputJson?: string;
  readonly outputTruncatedBytes: number;
  readonly errorJson?: string;
  readonly partialJson?: string;
}

export interface CodeModeLeafAuditStart {
  readonly runKey: string;
  readonly ordinal: number;
  readonly occurrenceKey: string;
  readonly leafKind: 'tool' | 'global' | 'store' | 'load';
  readonly name: string;
  readonly targetJson: string;
  readonly startedAtMs: number;
}

export type CodeModeLeafAuditStatus =
  | 'refused'
  | 'conflict'
  | 'reused'
  | 'dispatched'
  | 'confirmed'
  | 'failed-no-effect'
  | 'unknown';

export interface CodeModeLeafAuditSettle {
  readonly status: CodeModeLeafAuditStatus;
  readonly dispatched: boolean;
  readonly resultJson?: string;
  readonly resultTruncated: boolean;
  readonly late: boolean;
  readonly settledAtMs: number;
  readonly detailJson?: string;
}

export interface CodeModeStoreEntry {
  readonly projectPath: string;
  readonly runKey: string;
  readonly key: string;
  readonly version: number;
  readonly digest: string;
  readonly chars: number;
  readonly valueJson: string;
  readonly expiresAtMs: number;
}

export class CodeModeLayerError extends Error {
  constructor(
    readonly reason: 'run-in-flight' | 'run-completed',
    message: string,
  ) {
    super(message);
    this.name = 'CodeModeLayerError';
  }
}

export interface ClosureCodeModeLayerOptions {
  readonly adapter: BetterSqliteAdapter;
  readonly projectPath: string;
  readonly now?: () => number;
}

export interface ClosureCodeModeLayer {
  readonly projectPath: string;
  /** schema 版本（幂等自 apply 后读回）。 */
  readonly schemaVersion: number;
  beginRun(record: CodeModeRunStartRecord): void;
  readRun(runKey: string): CodeModeRunRow | undefined;
  finalizeRun(runKey: string, record: CodeModeRunFinalRecord): void;
  startLeafAudit(record: CodeModeLeafAuditStart): void;
  settleLeafAudit(runKey: string, ordinal: number, settle: CodeModeLeafAuditSettle): void;
  listLeafAudits(runKey: string): CodeModeLeafAuditRow[];
  /** 全量 raw value blob（超大脚本产物；当前权限回查走 load leaf，不直读）。 */
  putRawValue(valueJson: string): string;
  readRawValue(digest: string): string | undefined;
  readStoreEntry(runKey: string, key: string): CodeModeStoreEntry | undefined;
  /** upsert（version+1）或删除（valueJson=undefined）；返回落行事实。 */
  writeStoreEntry(
    runKey: string,
    key: string,
    valueJson: string | undefined,
    retentionMs: number,
  ): CodeModeStoreEntry | undefined;
  countStoreChars(runKey: string): number;
  /** retention 清理：仅过期行，且不删任何与 unknown leaf 关联 run 的数据。 */
  purgeExpiredStore(nowMs: number): number;
  close(): void;
}

export interface CodeModeRunRow {
  readonly run_key: string;
  readonly conversation_id: string;
  readonly call_id: string;
  readonly outer_task_id: string | null;
  readonly project_path: string;
  readonly actor: string;
  readonly script_digest: string;
  readonly script_version: string;
  readonly script_source: string;
  readonly binding_json: string;
  readonly status: CodeModeRunStatus;
  readonly started_at_ms: number;
  readonly ended_at_ms: number | null;
  readonly result_kind: string | null;
  readonly value_json: string | null;
  readonly raw_value_ref: string | null;
  readonly final_output_json: string | null;
  readonly output_truncated_bytes: number;
  readonly error_json: string | null;
  readonly partial_json: string | null;
  readonly budgets_json: string;
}

export interface CodeModeLeafAuditRow {
  readonly run_key: string;
  readonly ordinal: number;
  readonly occurrence_key: string;
  readonly leaf_kind: string;
  readonly name: string;
  readonly target_json: string;
  readonly status: string;
  readonly dispatched: number;
  readonly result_json: string | null;
  readonly result_truncated: number;
  readonly late: number;
  readonly started_at_ms: number;
  readonly settled_at_ms: number | null;
  readonly detail_json: string | null;
}

/** 幂等开层：apply schema（独立版本线）后返回持久 API。 */
export function openClosureCodeModeLayer(
  options: ClosureCodeModeLayerOptions,
): ClosureCodeModeLayer {
  const { adapter } = options;
  const now = options.now ?? Date.now;
  adapter.transactionSync((tx) => applyClosureCodeModeSchema(tx, now()));
  const projectPath = options.projectPath;

  const writeStoreTx = (
    tx: BetterSqliteTransactionContext,
    runKey: string,
    key: string,
    valueJson: string | undefined,
    retentionMs: number,
  ): CodeModeStoreEntry | undefined => {
    const existing = tx.getSync<{ version: number; chars: number; created_at_ms: number }>(
      'SELECT version, chars, created_at_ms FROM closure_codemode_store WHERE project_path = ? AND run_key = ? AND key = ?',
      projectPath,
      runKey,
      key,
    );
    const nowMs = now();
    const expiresAt = nowMs + retentionMs;
    if (valueJson === undefined) {
      if (existing === undefined) return undefined;
      tx.runSync(
        'DELETE FROM closure_codemode_store WHERE project_path = ? AND run_key = ? AND key = ?',
        projectPath,
        runKey,
        key,
      );
      return undefined;
    }
    const nextVersion = (existing?.version ?? 0) + 1;
    const entry: CodeModeStoreEntry = {
      projectPath,
      runKey,
      key,
      version: nextVersion,
      digest: digestOf(valueJson),
      chars: valueJson.length,
      valueJson,
      expiresAtMs: expiresAt,
    };
    tx.runSync(
      `INSERT OR REPLACE INTO closure_codemode_store
       (project_path, run_key, key, version, digest, chars, value_json, created_at_ms, updated_at_ms, expires_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      projectPath,
      runKey,
      key,
      entry.version,
      entry.digest,
      entry.chars,
      entry.valueJson,
      existing?.created_at_ms ?? nowMs,
      nowMs,
      entry.expiresAtMs,
    );
    return entry;
  };

  return {
    projectPath,
    schemaVersion: CLOSURE_CODEMODE_SCHEMA_VERSION,
    beginRun(record) {
      adapter.transactionSync((tx) => {
        const existing = tx.getSync<{ status: string }>(
          'SELECT status FROM closure_codemode_runs WHERE run_key = ?',
          record.runKey,
        );
        if (existing !== undefined) {
          if (existing.status === 'running') {
            throw new CodeModeLayerError('run-in-flight', `${record.runKey}: run already running`);
          }
          throw new CodeModeLayerError(
            'run-completed',
            `${record.runKey}: run already terminal (${existing.status})`,
          );
        }
        tx.runSync(
          `INSERT INTO closure_codemode_runs
           (run_key, conversation_id, call_id, outer_task_id, project_path, actor, script_digest, script_version,
            script_source, binding_json, status, started_at_ms, budgets_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', ?, ?)`,
          record.runKey,
          record.conversationId,
          record.callId,
          record.outerTaskId ?? null,
          record.projectPath,
          record.actor,
          record.scriptDigest,
          record.scriptVersion,
          record.scriptSource,
          record.bindingJson,
          now(),
          record.budgetsJson,
        );
      });
    },
    readRun(runKey) {
      return adapter.transactionSync((tx) =>
        tx.getSync<CodeModeRunRow>('SELECT * FROM closure_codemode_runs WHERE run_key = ?', runKey),
      );
    },
    finalizeRun(runKey, record) {
      adapter.transactionSync((tx) => {
        const res = tx.runSync(
          `UPDATE closure_codemode_runs
           SET status = ?, ended_at_ms = ?, result_kind = ?, value_json = ?, raw_value_ref = ?,
               final_output_json = ?, output_truncated_bytes = ?, error_json = ?, partial_json = ?
           WHERE run_key = ? AND status = 'running'`,
          record.status,
          now(),
          record.resultKind,
          record.valueJson ?? null,
          record.rawValueRef ?? null,
          record.finalOutputJson ?? null,
          record.outputTruncatedBytes,
          record.errorJson ?? null,
          record.partialJson ?? null,
          runKey,
        );
        // 终态行不可再写：二次 finalize 是 typed 冲突，不是静默 no-op
        // （否则迟到写者会误以为已落自己的事实；与 beginRun 终态纪律一致）。
        if (res.changes === 0) {
          throw new CodeModeLayerError(
            'run-completed',
            `${runKey}: finalize refused (run not running)`,
          );
        }
      });
    },
    startLeafAudit(record) {
      adapter.transactionSync((tx) => {
        tx.runSync(
          `INSERT INTO closure_codemode_leaf_audit
           (run_key, ordinal, occurrence_key, leaf_kind, name, target_json, status, dispatched, started_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, 'dispatched', 0, ?)`,
          record.runKey,
          record.ordinal,
          record.occurrenceKey,
          record.leafKind,
          record.name,
          record.targetJson,
          record.startedAtMs,
        );
      });
    },
    settleLeafAudit(runKey, ordinal, settle) {
      adapter.transactionSync((tx) => {
        tx.runSync(
          `UPDATE closure_codemode_leaf_audit
           SET status = ?, dispatched = ?, result_json = ?, result_truncated = ?, late = ?, settled_at_ms = ?, detail_json = ?
           WHERE run_key = ? AND ordinal = ?`,
          settle.status,
          settle.dispatched ? 1 : 0,
          settle.resultJson ?? null,
          settle.resultTruncated ? 1 : 0,
          settle.late ? 1 : 0,
          settle.settledAtMs,
          settle.detailJson ?? null,
          runKey,
          ordinal,
        );
      });
    },
    listLeafAudits(runKey) {
      return adapter.transactionSync((tx) =>
        tx.allSync<CodeModeLeafAuditRow>(
          'SELECT * FROM closure_codemode_leaf_audit WHERE run_key = ? ORDER BY ordinal',
          runKey,
        ),
      );
    },
    putRawValue(valueJson) {
      const digest = digestOf(valueJson);
      adapter.transactionSync((tx) => {
        tx.runSync(
          'INSERT OR IGNORE INTO closure_codemode_blobs (digest, bytes, value_json, created_at_ms) VALUES (?, ?, ?, ?)',
          digest,
          Buffer.byteLength(valueJson, 'utf8'),
          valueJson,
          now(),
        );
      });
      return digest;
    },
    readRawValue(digest) {
      return adapter.transactionSync((tx) => {
        const row = tx.getSync<{ value_json: string }>(
          'SELECT value_json FROM closure_codemode_blobs WHERE digest = ?',
          digest,
        );
        return row?.value_json;
      });
    },
    readStoreEntry(runKey, key) {
      return adapter.transactionSync((tx) =>
        tx.getSync<CodeModeStoreEntry>(
          'SELECT project_path AS projectPath, run_key AS runKey, key, version, digest, chars, value_json AS valueJson, expires_at_ms AS expiresAtMs FROM closure_codemode_store WHERE project_path = ? AND run_key = ? AND key = ?',
          projectPath,
          runKey,
          key,
        ),
      );
    },
    writeStoreEntry(runKey, key, valueJson, retentionMs) {
      return adapter.transactionSync((tx) => writeStoreTx(tx, runKey, key, valueJson, retentionMs));
    },
    countStoreChars(runKey) {
      return adapter.transactionSync((tx) => {
        const row = tx.getSync<{ total: number | null }>(
          'SELECT SUM(chars) AS total FROM closure_codemode_store WHERE project_path = ? AND run_key = ?',
          projectPath,
          runKey,
        );
        return row?.total ?? 0;
      });
    },
    purgeExpiredStore(nowMs) {
      return adapter.transactionSync((tx) => {
        const stale = tx.allSync<{ run_key: string }>(
          `SELECT DISTINCT s.run_key FROM closure_codemode_store s
           WHERE s.project_path = ? AND s.expires_at_ms < ?
             AND NOT EXISTS (
               SELECT 1 FROM closure_codemode_leaf_audit a
               WHERE a.run_key = s.run_key AND a.status = 'unknown'
             )`,
          projectPath,
          nowMs,
        );
        let deleted = 0;
        for (const row of stale) {
          const res = tx.runSync(
            'DELETE FROM closure_codemode_store WHERE project_path = ? AND run_key = ? AND expires_at_ms < ?',
            projectPath,
            row.run_key,
            nowMs,
          );
          deleted += res.changes;
        }
        return deleted;
      });
    },
    close() {
      /* 无独立资源；连接归 runtime 所有。 */
    },
  };
}

function digestOf(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}
