import type { BetterSqliteTransactionContext } from '../piDurable/sqliteAdapter';

// ── MR-4 LCM：closure_lcm_* 派生索引 schema（独立版本线）──
//
// 三条版本线共存：MR1 runtime schema 7、上游 `durable_schema`、MR3
// `closure_pi_host_schema`（v5），本模块 `closure_lcm_schema` 是第四条——只建
// **派生索引/策略表**，不建第二 raw authority：
//
// - raw 真相 = native entries（不可变）+ closure_pi_compaction（D-PORT-04 同事务
//   placement/provenance，MR3 所有）。本模块所有行都可从这两者**重建**
//   （AC-06：`maintenance().rebuild()` 全量重建；索引故障不抹除接纳事实）。
// - 表内**不存** summary 正文/原文副本（除检索项的 bounded excerpt——可重建的
//   投影）；blob 字节留在 native entry record 内，`closure_lcm_blob_refs` 只登记
//   内容寻址引用（digest-only，无第二物理存储）。
// - 事实表长寿命：revocation/import/cursor 不因任务终态或 compaction 消失。

export const CLOSURE_LCM_SCHEMA_VERSION = 2;

const V1_STATEMENTS = [
  // 摘要节点：一条 placed summary 的 LCM 派生行（来源 = closure_pi_compaction
  // 同事务行 + 不可变 source entries 的 part 级投影）。PK 即 native summary
  // entry id——不产生第二 id 空间。depth 由 DAG 边派生（leaf=0；condensed>0 当
  // 源含先前 summary entry）。gap_reason 非空 = 派生失败显式留痕（fail-closed，
  // 待 resync；绝不静默跳过）。
  `CREATE TABLE IF NOT EXISTS closure_lcm_summary_nodes (
    summary_entry_id TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL,
    task_id TEXT,
    attempt_id TEXT,
    first_kept TEXT NOT NULL,
    reason TEXT NOT NULL,
    depth INTEGER NOT NULL,
    source_entry_ids_json TEXT NOT NULL,
    part_coverage_json TEXT NOT NULL,
    source_head TEXT,
    summary_sha256 TEXT NOT NULL,
    inner_sha256 TEXT,
    algorithm_id TEXT NOT NULL,
    committed_at_ms INTEGER NOT NULL,
    indexed_at_ms INTEGER NOT NULL,
    gap_reason TEXT
  ) STRICT`,
  `CREATE INDEX IF NOT EXISTS closure_lcm_nodes_by_conversation
    ON closure_lcm_summary_nodes (conversation_id)`,
  // DAG 边：child summary → parent source entry（parent 是普通 entry 或先前
  // summary entry——parent_kind 都在 native entries 里，kind 区分派生用途）。
  // 同 child 的边保序（ordinal = source 顺序）；identity 去重靠 PK。
  `CREATE TABLE IF NOT EXISTS closure_lcm_summary_edges (
    child_entry_id TEXT NOT NULL,
    parent_entry_id TEXT NOT NULL,
    ordinal INTEGER NOT NULL,
    parent_kind TEXT NOT NULL CHECK (parent_kind IN ('entry', 'summary')),
    PRIMARY KEY (child_entry_id, parent_entry_id)
  ) STRICT`,
  `CREATE INDEX IF NOT EXISTS closure_lcm_edges_by_parent
    ON closure_lcm_summary_edges (parent_entry_id)`,
  // blob 引用（digest-only）：大体积 part 的内容寻址登记。字节留在不可变
  // native entry record；本表是「写/flush/摘要先于引用登记」中的引用侧（字节
  // 已在不可变存储中，登记即完成闭环）。物理外置化是后续 store-owner 决策。
  `CREATE TABLE IF NOT EXISTS closure_lcm_blob_refs (
    blob_id TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL,
    entry_id TEXT NOT NULL,
    message_index INTEGER NOT NULL,
    part_index INTEGER NOT NULL,
    role TEXT NOT NULL,
    media_kind TEXT NOT NULL,
    byte_length INTEGER NOT NULL,
    first_seen_ms INTEGER NOT NULL,
    UNIQUE (conversation_id, entry_id, message_index, part_index)
  ) STRICT`,
  // committed-cursor 摄取游标（L03：committed cursors，无第二 timer/queue/retry）。
  `CREATE TABLE IF NOT EXISTS closure_lcm_ingest_cursor (
    scope TEXT PRIMARY KEY,
    last_value TEXT NOT NULL,
    updated_at_ms INTEGER NOT NULL
  ) STRICT`,
  // 幂等 legacy 导入登记（AC-03）：import_key = archive 指纹 + legacy message id，
  // **绝不**落在 body hash 上（同正文不同 id 各占一行，L01/L13）。
  `CREATE TABLE IF NOT EXISTS closure_lcm_legacy_import (
    import_key TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL,
    entry_id TEXT,
    source_archive TEXT NOT NULL,
    role TEXT NOT NULL,
    text_sha256 TEXT NOT NULL,
    imported_at_ms INTEGER NOT NULL
  ) STRICT`,
  // 撤销/删除墓碑（AC-06）：scope 级联 project → conversation → entry → part →
  // blob；视图/检索消费时判当前撤销态。物理擦除/archive/GC 等 D1/D5 策略。
  `CREATE TABLE IF NOT EXISTS closure_lcm_revocations (
    revocation_id INTEGER PRIMARY KEY AUTOINCREMENT,
    scope TEXT NOT NULL CHECK (scope IN ('project', 'conversation', 'entry', 'part', 'blob')),
    target_ref TEXT NOT NULL,
    reason TEXT NOT NULL,
    actor TEXT NOT NULL,
    revoked_at_ms INTEGER NOT NULL,
    UNIQUE (scope, target_ref)
  ) STRICT`,
  // 检索项投影（AC-04）：scope 分离 + fact status 传播。text_excerpt 是可重建的
  // bounded 投影；status 只从源显式传播，缺省 unclassified（缺省≠fact）。
  `CREATE TABLE IF NOT EXISTS closure_lcm_retrieval_items (
    item_id TEXT PRIMARY KEY,
    project_path TEXT NOT NULL,
    conversation_id TEXT NOT NULL,
    scope TEXT NOT NULL CHECK (scope IN ('project-kb', 'research-evidence', 'conversation-archive')),
    source_kind TEXT NOT NULL CHECK (source_kind IN ('entry-part', 'summary', 'blob')),
    entry_id TEXT,
    message_index INTEGER,
    part_index INTEGER,
    role TEXT NOT NULL,
    fact_status TEXT NOT NULL CHECK (fact_status IN ('fact', 'inference', 'hypothesis', 'fiction', 'author-decision', 'unclassified')),
    text_sha256 TEXT NOT NULL,
    text_excerpt TEXT NOT NULL,
    token_estimate INTEGER NOT NULL,
    indexed_at_ms INTEGER NOT NULL
  ) STRICT`,
  `CREATE INDEX IF NOT EXISTS closure_lcm_retrieval_by_conversation
    ON closure_lcm_retrieval_items (conversation_id)`,
  // trigram FTS（zh 友好；复用 closureRetrieval 的 sanitize 纪律——查询侧消毒，
  // 索引侧原文）。item_id UNINDEXED 作回表键。
  `CREATE VIRTUAL TABLE IF NOT EXISTS closure_lcm_retrieval_fts USING fts5(
    text_excerpt,
    item_id UNINDEXED,
    tokenize = 'trigram'
  )`,
  // token EMA 校准（AC-04）：estimated vs actual（native attempt usage）的
  // 0.8 旧 + 0.2 观测镜像（agent contextManager 模式）。
  `CREATE TABLE IF NOT EXISTS closure_lcm_token_calibration (
    scope TEXT PRIMARY KEY,
    ema_ratio REAL NOT NULL,
    samples INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL
  ) STRICT`,
];

const V2_INDEX_STATEMENTS = [
  `CREATE INDEX IF NOT EXISTS closure_lcm_retrieval_by_source
    ON closure_lcm_retrieval_items (project_path, source)`,
  `CREATE INDEX IF NOT EXISTS closure_lcm_retrieval_by_agent_role
    ON closure_lcm_retrieval_items (project_path, agent_role)`,
  `CREATE VIRTUAL TABLE IF NOT EXISTS closure_lcm_retrieval_fts USING fts5(
    text_excerpt,
    item_id UNINDEXED,
    tokenize = 'trigram'
  )`,
];

/**
 * 幂等补齐 v2 溯源列（`source`/`agent_role`/`tool_name`/`message_timestamp_ms`）与 FTS5 虚表。
 * 可在迁移与自愈路径重复调用，零破坏既有 v1 行。
 */
export function ensureLcmRetrievalV2Columns(tx: BetterSqliteTransactionContext): void {
  const cols = tx.allSync<{ name: string }>('PRAGMA table_info(closure_lcm_retrieval_items)');
  const names = new Set(cols.map((c) => c.name));
  if (!names.has('source')) {
    tx.execSync('ALTER TABLE closure_lcm_retrieval_items ADD COLUMN source TEXT');
  }
  if (!names.has('agent_role')) {
    tx.execSync('ALTER TABLE closure_lcm_retrieval_items ADD COLUMN agent_role TEXT');
  }
  if (!names.has('tool_name')) {
    tx.execSync('ALTER TABLE closure_lcm_retrieval_items ADD COLUMN tool_name TEXT');
  }
  if (!names.has('message_timestamp_ms')) {
    tx.execSync('ALTER TABLE closure_lcm_retrieval_items ADD COLUMN message_timestamp_ms INTEGER');
  }
  for (const statement of V2_INDEX_STATEMENTS) {
    tx.execSync(statement);
  }
}

interface LcmSchemaRow {
  version: number;
}

const selectLcmVersion = 'SELECT version FROM closure_lcm_schema WHERE singleton = 1';

/**
 * 在显式事务内应用 closure_lcm_* schema（幂等起步 + 拒更高版本）。
 * 独立于 closure_pi_host_schema / durable_schema / MR1 schema7——本模块自己的
 * 版本线，host 迁移不 bump 其他线。
 */
export function applyClosureLcmSchema(tx: BetterSqliteTransactionContext, nowMs: number): void {
  tx.execSync(`CREATE TABLE IF NOT EXISTS closure_lcm_schema (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    version INTEGER NOT NULL,
    applied_at_ms INTEGER NOT NULL
  ) STRICT`);
  const row = tx.getSync<LcmSchemaRow>(selectLcmVersion);
  // 全新库从 0 起步统一走迁移循环（镜像 hostSchema 的 fresh-path 修复纪律）。
  let current = 0;
  if (row === undefined) {
    tx.runSync(
      `INSERT INTO closure_lcm_schema (singleton, version, applied_at_ms) VALUES (1, 0, ?)`,
      nowMs,
    );
  } else {
    current = Number(row.version);
    if (current > CLOSURE_LCM_SCHEMA_VERSION) {
      throw new Error(
        `closure_lcm_schema version ${current} is newer than supported ${CLOSURE_LCM_SCHEMA_VERSION}; refusing to downgrade`,
      );
    }
  }
  if (current < 1) {
    for (const statement of V1_STATEMENTS) tx.execSync(statement);
    current = 1;
  }
  if (current < 2) {
    ensureLcmRetrievalV2Columns(tx);
    current = 2;
  }
  tx.runSync(
    `UPDATE closure_lcm_schema SET version = ?, applied_at_ms = ? WHERE singleton = 1`,
    CLOSURE_LCM_SCHEMA_VERSION,
    nowMs,
  );
}
