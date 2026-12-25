// ── MR-5 M5_CODEMODE：独立版本线 schema（M4-LCM 同族 extraSchema 模式）──
//
// closure_codemode_* v1：outer run 账本 + 每 leaf 完整审计 + 宿主持久 store。
// 独立版本线（closure_codemode_meta 自记版本），不 bump MR1 runtime schema 7
// 或 CLOSURE_PI_HOST_SCHEMA_VERSION 5。产品装配进 openClosurePiDurableRuntime
// 的同事务 bootstrap 由 MR-3 唯一集成 owner 接（boundary proposal 带精确 hunk）；
// 本层 openClosureCodeModeLayer 幂等自 apply（重复执行零损）。

import type { BetterSqliteTransactionContext } from '../piDurable/sqliteAdapter';

export const CLOSURE_CODEMODE_SCHEMA_VERSION = 1;

/** 同事务 apply（供宿主 extraSchema 或本层幂等自 apply）。 */
export function applyClosureCodeModeSchema(
  tx: BetterSqliteTransactionContext,
  nowMs: number,
): void {
  tx.runSync(`CREATE TABLE IF NOT EXISTS closure_codemode_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`);
  tx.runSync(`CREATE TABLE IF NOT EXISTS closure_codemode_runs (
    run_key TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL,
    call_id TEXT NOT NULL,
    outer_task_id TEXT,
    project_path TEXT NOT NULL,
    actor TEXT NOT NULL,
    script_digest TEXT NOT NULL,
    script_version TEXT NOT NULL,
    script_source TEXT NOT NULL,
    binding_json TEXT NOT NULL,
    status TEXT NOT NULL,
    started_at_ms INTEGER NOT NULL,
    ended_at_ms INTEGER,
    result_kind TEXT,
    value_json TEXT,
    raw_value_ref TEXT,
    final_output_json TEXT,
    output_truncated_bytes INTEGER NOT NULL DEFAULT 0,
    error_json TEXT,
    partial_json TEXT,
    budgets_json TEXT NOT NULL
  )`);
  tx.runSync(`CREATE TABLE IF NOT EXISTS closure_codemode_leaf_audit (
    run_key TEXT NOT NULL,
    ordinal INTEGER NOT NULL,
    occurrence_key TEXT NOT NULL,
    leaf_kind TEXT NOT NULL,
    name TEXT NOT NULL,
    target_json TEXT NOT NULL,
    status TEXT NOT NULL,
    dispatched INTEGER NOT NULL DEFAULT 0,
    result_json TEXT,
    result_truncated INTEGER NOT NULL DEFAULT 0,
    late INTEGER NOT NULL DEFAULT 0,
    started_at_ms INTEGER NOT NULL,
    settled_at_ms INTEGER,
    detail_json TEXT,
    PRIMARY KEY (run_key, ordinal)
  )`);
  tx.runSync(`CREATE UNIQUE INDEX IF NOT EXISTS idx_codemode_leaf_occurrence
    ON closure_codemode_leaf_audit (occurrence_key)`);
  tx.runSync(`CREATE TABLE IF NOT EXISTS closure_codemode_store (
    project_path TEXT NOT NULL,
    run_key TEXT NOT NULL,
    key TEXT NOT NULL,
    version INTEGER NOT NULL,
    digest TEXT NOT NULL,
    chars INTEGER NOT NULL,
    value_json TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL,
    expires_at_ms INTEGER NOT NULL,
    PRIMARY KEY (project_path, run_key, key)
  )`);
  tx.runSync(`CREATE TABLE IF NOT EXISTS closure_codemode_blobs (
    digest TEXT PRIMARY KEY,
    bytes INTEGER NOT NULL,
    value_json TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL
  )`);
  tx.runSync(
    `INSERT OR REPLACE INTO closure_codemode_meta (key, value) VALUES ('schema_version', ?)`,
    String(CLOSURE_CODEMODE_SCHEMA_VERSION),
  );
  void nowMs;
}
