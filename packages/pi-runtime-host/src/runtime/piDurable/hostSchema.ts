import type { BetterSqliteTransactionContext } from './sqliteAdapter';
import { installNativeContentRatingSchema } from './nativeContentRatingStore';
import { installNativeEnhancedGoalSchema } from './nativeEnhancedGoalStore';
import { installNativeEnhancedConversationSchema } from './nativeEnhancedConversation';
import { installClosurePiSecondaryIndexes } from './hostSchemaIndexes';
import { CLOSURE_PI_GATEWAY_V18_STATEMENTS } from './gatewaySchema';

/**
 * Append-only immutable content-addressed blob table in `pi-durable.sqlite` (v19).
 * Defined inline in `hostSchema.ts` to prevent module-init circular TDZ with `piBlobStore.ts`.
 */
export const CLOSURE_PI_BLOBS_V19_DDL = `CREATE TABLE IF NOT EXISTS closure_pi_blobs (
  sha256 TEXT PRIMARY KEY,
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
  created_at INTEGER NOT NULL
) STRICT`;

export const CLOSURE_PI_COMPACTION_STAGING_V20_DDL = `CREATE TABLE IF NOT EXISTS closure_pi_compaction_staging (
  conversation_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  source_entry_ids_json TEXT NOT NULL CHECK (json_valid(source_entry_ids_json)),
  first_kept TEXT NOT NULL,
  source_tail TEXT,
  staged_at_ms INTEGER NOT NULL,
  qualification_json TEXT CHECK (qualification_json IS NULL OR json_valid(qualification_json)),
  attempt_id TEXT,
  PRIMARY KEY (conversation_id, task_id)
) STRICT`;

export const CLOSURE_PI_HOST_SCHEMA_VERSION = 21;

const V1_STATEMENTS = [
  // D-FR-03 / E-D02：单写 owner + fence。DB lease 元记录是 host ownership 协议，
  // 不是第二任务 scheduler；TTL 失效不释放 unknown claims。
  `CREATE TABLE IF NOT EXISTS closure_pi_owner (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    owner_id TEXT NOT NULL,
    owner_epoch INTEGER NOT NULL,
    acquired_at_ms INTEGER NOT NULL,
    lease_expires_at_ms INTEGER NOT NULL
  ) STRICT`,
  // D-PORT-01 / E-D03：每个物理模型请求的独立可信账（admission→dispatch→settle）。
  // status: admitted / dispatching / settled / denied / unknown。
  `CREATE TABLE IF NOT EXISTS closure_pi_attempts (
    attempt_id TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL,
    task_id TEXT,
    phase TEXT NOT NULL,
    model_provider TEXT NOT NULL,
    model_id TEXT NOT NULL,
    carrier_attempt INTEGER,
    cutoff TEXT,
    first_kept TEXT,
    status TEXT NOT NULL,
    admitted_at_ms INTEGER NOT NULL,
    settled_at_ms INTEGER,
    denial_reason TEXT,
    usage_json TEXT,
    outcome_json TEXT
  ) STRICT`,
  `CREATE INDEX IF NOT EXISTS closure_pi_attempts_by_conversation
    ON closure_pi_attempts (conversation_id)`,
  // D-PORT-02 / E-D04：same key + full payload hash → 唯一 native 消费绑定。
  // 冲突（同 request_id 异 payload_hash）在 admission 事务整批拒绝（零写）。
  `CREATE TABLE IF NOT EXISTS closure_pi_bindings (
    conversation_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    payload_hash TEXT NOT NULL,
    binding_json TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL,
    PRIMARY KEY (conversation_id, request_id)
  ) STRICT`,
  // A-01/A-02（E-D05..E-D09）：gateway leaf occurrence 资格与 receipt。
  // status: prepared / dispatching / confirmed / failed-no-effect / unknown。
  `CREATE TABLE IF NOT EXISTS closure_pi_occurrences (
    occurrence_key TEXT PRIMARY KEY,
    tool_id TEXT NOT NULL,
    origin TEXT NOT NULL,
    session_id TEXT NOT NULL,
    params_hash TEXT NOT NULL,
    manifest_revision TEXT NOT NULL,
    status TEXT NOT NULL,
    prepared_at_ms INTEGER NOT NULL,
    settled_at_ms INTEGER,
    evidence_json TEXT,
    claim_json TEXT,
    result_json TEXT
  ) STRICT`,
  // D-PORT-03 / E-D13：领域屏障决定日志（proceed/end/wait/hold + reason）。
  `CREATE TABLE IF NOT EXISTS closure_pi_boundary (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    conversation_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    action TEXT NOT NULL,
    reason TEXT,
    detail_json TEXT,
    decided_at_ms INTEGER NOT NULL
  ) STRICT`,
  // D-PORT-04 / E-D19（seam 子集）：summary placement 与 provenance 同批提交。
  `CREATE TABLE IF NOT EXISTS closure_pi_compaction (
    summary_entry_id TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL,
    first_kept TEXT NOT NULL,
    reason TEXT NOT NULL,
    source_entry_ids_json TEXT NOT NULL,
    source_head TEXT,
    summary_sha256 TEXT NOT NULL,
    attempt_id TEXT,
    committed_at_ms INTEGER NOT NULL
  ) STRICT`,
  // D-FR-09 / E-D09：关键保存失败后的 fail-closed admission 闩。
  `CREATE TABLE IF NOT EXISTS closure_pi_admission_latch (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    latched INTEGER NOT NULL CHECK (latched IN (0, 1)),
    reason TEXT,
    latched_at_ms INTEGER
  ) STRICT`,
  `INSERT OR IGNORE INTO closure_pi_admission_latch (singleton, latched) VALUES (1, 0)`,
];

const MIGRATIONS: ReadonlyArray<{ version: number; statements: readonly string[] }> = [
  { version: 1, statements: V1_STATEMENTS },
  {
    // v2（G1-I01）：宿主资格三表 + 两列。cancelled/cancel_generation 使跨进程取消
    // 在同事务 SELECT 复核中可见（decision/input 漂移同理），堵死 guard 前置后独立
    // tx 的变更窗。decisions 行绑定 actor/tool/payload hash，可过期。
    version: 2,
    statements: [
      `CREATE TABLE IF NOT EXISTS closure_pi_authority (
        scope TEXT NOT NULL CHECK (scope IN ('conversation', 'session')),
        scope_id TEXT NOT NULL,
        actor TEXT NOT NULL,
          project_path TEXT NOT NULL,
        input_revision INTEGER NOT NULL DEFAULT 1,
        cancel_generation INTEGER NOT NULL DEFAULT 0,
        cancelled INTEGER NOT NULL DEFAULT 0 CHECK (cancelled IN (0, 1)),
        policy_ceiling TEXT,
        permissions_json TEXT NOT NULL DEFAULT '[]',
        role TEXT,
        model_json TEXT,
        media_json TEXT,
        revisions_json TEXT NOT NULL DEFAULT '{}',
        updated_at_ms INTEGER NOT NULL,
        PRIMARY KEY (scope, scope_id)
      ) STRICT`,
      // 宿主工具 manifest 目录：真实 revision 锚定；caller 自报版本不作数（A-02）。
      `CREATE TABLE IF NOT EXISTS closure_pi_tool_manifest (
        tool_id TEXT PRIMARY KEY,
        revision TEXT NOT NULL,
        updated_at_ms INTEGER NOT NULL
      ) STRICT`,
      // 宿主签发决定：requiredDecision 存在而无有效决定 → fail-closed（effects 0）。
      `CREATE TABLE IF NOT EXISTS closure_pi_decisions (
        decision_id TEXT PRIMARY KEY,
        scope TEXT NOT NULL,
        scope_id TEXT NOT NULL,
        tool_id TEXT,
        payload_hash TEXT,
        actor TEXT NOT NULL,
        decision TEXT NOT NULL CHECK (decision IN ('approved', 'denied')),
        granted_at_ms INTEGER NOT NULL,
        expires_at_ms INTEGER
      ) STRICT`,
      `ALTER TABLE closure_pi_attempts ADD COLUMN actor TEXT`,
      `ALTER TABLE closure_pi_occurrences ADD COLUMN authority_json TEXT`,
    ],
  },
  {
    // v3（G1-I01 follow-up）：资格绑定三件套。basis_epoch 使权威行更新可被检测
    // （决定签发时锚定 granted_basis_epoch，authority 任何写都 bump → 旧决定
    // stale-decision 拒绝，不再跨越权威变更存活）；requires_confirmation 让强制
    // 确认来自宿主 manifest 目录而非 caller 可选携带；granted_input_revision 把
    // 决定绑到签发时的输入修订代。
    version: 3,
    statements: [
      `ALTER TABLE closure_pi_authority ADD COLUMN basis_epoch INTEGER NOT NULL DEFAULT 1`,
      `ALTER TABLE closure_pi_tool_manifest ADD COLUMN requires_confirmation INTEGER NOT NULL DEFAULT 0 CHECK (requires_confirmation IN (0, 1))`,
      `ALTER TABLE closure_pi_decisions ADD COLUMN granted_basis_epoch INTEGER NOT NULL DEFAULT 0`,
      `ALTER TABLE closure_pi_decisions ADD COLUMN granted_input_revision INTEGER NOT NULL DEFAULT 0`,
    ],
  },
  {
    // v4（post-reboot G1-R01/R02）：决定锚定宿主 manifest 基代 + 摘要文本 hash 溯源。
    // granted_tool_revision：recordDecision 同事务从宿主目录读取并记录真实
    // revision；消费点（begin/dispatch 同一 evaluate）比较当前目录 revision——
    // 目录换版后旧批准 stale-decision（NULL 的 v3 历史行同样拒绝，fail-closed），
    // 不需要 registerToolManifest 主动失效任何行。summary_text_sha256：D-PORT-01
    // 包装在 compaction-summary settle 成功时记录归一化摘要文本 hash，correlate
    // 据此在 head 匹配候选中选取精确产生该 placement 的 attempt（R02）。
    version: 4,
    statements: [
      `ALTER TABLE closure_pi_decisions ADD COLUMN granted_tool_revision TEXT`,
      `ALTER TABLE closure_pi_attempts ADD COLUMN summary_text_sha256 TEXT`,
    ],
  },
  {
    // v5（MR-3 D2）：typed card/run binding + 业务会话映射。
    // closure_pi_session_map：business session/child/card ↔ native conversation 的
    // 稳定映射（唯一登记点；不是第二执行 registry——执行事实全在 native
    // entries/tasks，本表只回答“这个业务 id 对应哪个会话/run”）。
    // closure_pi_card_runs：每次 run/follow-up 一行——command_id UNIQUE 承载
    // D-PORT-02 幂等（同 command 重放按 native submission 判重/冲突；payload_hash
    // 在 host 行侧同样比较——sealed replay 不比较载荷会把异载荷静默当幂等重放，
    // D2 card leaf 证据 2026-10-04），attempt/
    // owner_epoch/budget_lineage 是 MR-6 消费的 typed 域合同；sealed_result_json
    // 在 completed 后不可变（新追问走新 input_revision 行，不改旧行）。
    version: 5,
    statements: [
      `CREATE TABLE closure_pi_session_map (
         project_path TEXT NOT NULL,
         map_kind TEXT NOT NULL CHECK (map_kind IN ('session', 'child', 'card')),
         business_id TEXT NOT NULL,
         conversation_id TEXT NOT NULL,
         created_at_ms INTEGER NOT NULL,
         PRIMARY KEY (project_path, map_kind, business_id)
       ) STRICT`,
      // D2-I01：child 行的父业务 id（live 祖先资格/取消消费的登记锚点）。
      // v5 原地修订（未发布 migration；与 D2 phase-1 payload_hash 同政策）。
      `ALTER TABLE closure_pi_session_map ADD COLUMN parent_business_id TEXT`,
      `CREATE TABLE closure_pi_card_runs (
         run_id TEXT PRIMARY KEY,
         card_id TEXT NOT NULL,
         project_path TEXT NOT NULL,
         conversation_id TEXT NOT NULL,
         command_id TEXT NOT NULL,
         request_id TEXT NOT NULL,
         input_revision INTEGER NOT NULL,
         attempt INTEGER NOT NULL,
         owner_epoch INTEGER NOT NULL,
         budget_lineage TEXT NOT NULL,
         payload_hash TEXT NOT NULL,
         status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'aborted', 'failed')),
         sealed_result_json TEXT,
         created_at_ms INTEGER NOT NULL,
         updated_at_ms INTEGER NOT NULL,
         UNIQUE (card_id, command_id)
       ) STRICT`,
      // D2-I03：本 run 绑定的真实 native coordinator task id（任务创建后回填）。
      `ALTER TABLE closure_pi_card_runs ADD COLUMN native_task_id TEXT`,
      `CREATE INDEX idx_pi_card_runs_card ON closure_pi_card_runs (project_path, card_id, input_revision)`,
    ],
  },
  // v6..v9 retired (V1 researchActivity/researchDomain/researchMaterial/researchReport tables
  // migrated once to inquiry.sqlite and dropped by db/researchV1ToInquiryMigration.ts).
  { version: 6, statements: [] },
  { version: 7, statements: [] },
  { version: 8, statements: [] },
  { version: 9, statements: [] },
  {
    // v10（MR-6 R5）：exact author application 两表（additive；m6-r5-author-application
    // interface-contract.md §1）。proposals 是 generic staged generated-proposal 的
    // append-only 不可变版本（manifest_hash = canonicalJsonHash(manifestPayload) 宿主
    // 计算）；decisions 是宿主侧「用户动作键 → 精确提案版本 + native 决策」绑定记录
    // （权威批准仍是 closure_pi_decisions，逐目标效果真值仍是 closure_pi_occurrences
    // ——本组表不开第二 approval issuer / write ledger / publication journal）。
    version: 10,
    statements: [
      `CREATE TABLE closure_research_author_proposals (
         project_path TEXT NOT NULL,
         proposal_id TEXT NOT NULL,
         version INTEGER NOT NULL,
         activity_id TEXT,
         proposal_kind TEXT NOT NULL,
         source_refs_json TEXT NOT NULL CHECK (json_valid(source_refs_json)),
         targets_json TEXT NOT NULL CHECK (json_valid(targets_json)),
         manifest_hash TEXT NOT NULL,
         payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
         created_at_ms INTEGER NOT NULL,
         PRIMARY KEY (project_path, proposal_id, version)
       ) STRICT`,
      `CREATE INDEX idx_author_proposals_activity
         ON closure_research_author_proposals (project_path, activity_id)`,
      `CREATE TABLE closure_research_author_decisions (
         project_path TEXT NOT NULL,
         action_key TEXT NOT NULL,
         proposal_id TEXT NOT NULL,
         proposal_version INTEGER NOT NULL,
         manifest_hash TEXT NOT NULL,
         payload_hash TEXT NOT NULL,
         decision_id TEXT NOT NULL,
         session_id TEXT NOT NULL,
         actor TEXT NOT NULL,
         decision TEXT NOT NULL CHECK (decision IN ('approved', 'rejected')),
         selected_target_ids_json TEXT NOT NULL CHECK (json_valid(selected_target_ids_json)),
         granted_at_ms INTEGER NOT NULL,
         expires_at_ms INTEGER,
         PRIMARY KEY (project_path, action_key)
       ) STRICT`,
    ],
  },
  {
    // v11（MR-3 D5）：closure_pi_session_map 扩 'oneshot' map_kind（D5 单发 helper
    // cutover——interface-contract.md §3）。跨进程重试的零物理重调依赖 native
    // D-PORT-02 admission 在**同一 conversation** 内判重，故 oneshot 业务键
    // （`oneshot:<source>:<invocationKey>`）↔ conversation 映射必须持久化。
    // SQLite 不能 ALTER CHECK——STRICT 表原位重建（新表→显式列序拷贝→drop→改名），
    // 迁移事务内原子；既有行零变化（只放宽 CHECK）。v11 落地时 'oneshot' 行无
    // parent（parent_business_id 恒 NULL）；admission-intake G2（同日晚）后
    // runNativeOneShot 携 origin.sessionId 时经 recordMapping 回填该列作谱系锚
    // （接口合同 §5c——列本身 v11 已存在，G2 零 schema 变更，纯写入语义扩）。
    version: 11,
    statements: [
      `CREATE TABLE closure_pi_session_map_v11 (
         project_path TEXT NOT NULL,
         map_kind TEXT NOT NULL CHECK (map_kind IN ('session', 'child', 'card', 'oneshot')),
         business_id TEXT NOT NULL,
         conversation_id TEXT NOT NULL,
         created_at_ms INTEGER NOT NULL,
         parent_business_id TEXT,
         PRIMARY KEY (project_path, map_kind, business_id)
       ) STRICT`,
      `INSERT INTO closure_pi_session_map_v11 (project_path, map_kind, business_id, conversation_id, created_at_ms, parent_business_id)
         SELECT project_path, map_kind, business_id, conversation_id, created_at_ms, parent_business_id FROM closure_pi_session_map`,
      `DROP TABLE closure_pi_session_map`,
      `ALTER TABLE closure_pi_session_map_v11 RENAME TO closure_pi_session_map`,
    ],
  },
  {
    // Keep the supported native version; fresh databases need no historical import mapping.
    version: 12,
    statements: [],
  },
  {
    // Explicit maintenance action identity. This is not a model attempt or a second transcript.
    version: 13,
    statements: [
      `CREATE TABLE closure_pi_manual_compactions (
      project_path TEXT NOT NULL, conversation_id TEXT NOT NULL, request_id TEXT NOT NULL,
      payload_hash TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('running','completed','error','aborted')),
      entry_id TEXT, error TEXT,
      PRIMARY KEY(project_path, conversation_id, request_id)
    ) STRICT`,
    ],
  },
  {
    // Native chapter control state shares this project runtime and fenced writer.
    // Immutable versions supply no grant; the current pointer is atomically consumed.
    version: 14,
    statements: [
      `CREATE TABLE closure_pi_chapter_checkpoints (
        project_path TEXT NOT NULL, parent_session_id TEXT NOT NULL, run_id TEXT NOT NULL,
        revision INTEGER NOT NULL, snapshot_hash TEXT NOT NULL, snapshot_json TEXT NOT NULL,
        operation_json TEXT NOT NULL, binding_hash TEXT NOT NULL, actor TEXT NOT NULL,
        deadline_ms INTEGER, created_at_ms INTEGER NOT NULL,
        PRIMARY KEY(project_path,parent_session_id,run_id,revision)
      ) STRICT`,
      `CREATE TABLE closure_pi_chapter_current (
        project_path TEXT NOT NULL, parent_session_id TEXT NOT NULL, run_id TEXT NOT NULL,
        revision INTEGER NOT NULL, snapshot_hash TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('running','paused','consumed','terminal')), claim_id TEXT,
        PRIMARY KEY(project_path,parent_session_id)
      ) STRICT`,
    ],
  },
  {
    version: 15,
    statements: [
      `ALTER TABLE closure_pi_authority ADD COLUMN workbench_json TEXT`,
      `CREATE TABLE closure_pi_workbench_checkpoints (
        conversation_id TEXT NOT NULL, request_id TEXT NOT NULL, record_json TEXT NOT NULL,
        PRIMARY KEY(conversation_id,request_id),
        FOREIGN KEY(conversation_id,request_id) REFERENCES closure_pi_bindings(conversation_id,request_id)
      ) STRICT`,
      `CREATE TABLE closure_pi_workbench_history (
        work_id TEXT NOT NULL, session_id TEXT NOT NULL, conversation_id TEXT NOT NULL, cursor INTEGER NOT NULL,
        PRIMARY KEY(work_id,session_id,conversation_id)
      ) STRICT`,
      `CREATE TABLE closure_pi_workbench_drafts (
        work_id TEXT NOT NULL, session_id TEXT NOT NULL, draft_id TEXT NOT NULL,
        version INTEGER NOT NULL, record_json TEXT NOT NULL,
        PRIMARY KEY(work_id,session_id,draft_id,version)
      ) STRICT`,
    ],
  },
  {
    version: 16,
    statements: [
      `ALTER TABLE closure_pi_workbench_history ADD COLUMN checkpoint_cursor_json TEXT`,
      `ALTER TABLE closure_pi_workbench_history ADD COLUMN migration_version INTEGER NOT NULL DEFAULT 1`,
    ],
  },
  {
    // v17: one additive namespace owner line. The legacy authority table remains
    // the sole issuer; this singleton binds the global-material journal identity
    // and its current physical root without granting upload/model permission.
    version: 17,
    statements: [
      `CREATE TABLE IF NOT EXISTS closure_pi_native_owner_binding (
         singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
         owner_kind TEXT NOT NULL CHECK (owner_kind = 'global-materials'),
         store_id TEXT NOT NULL,
         library_id TEXT NOT NULL,
         library_generation INTEGER NOT NULL CHECK (library_generation > 0),
         root_binding_revision INTEGER NOT NULL CHECK (root_binding_revision > 0),
         canonical_registry_state_root TEXT NOT NULL,
         canonical_materials_root TEXT NOT NULL,
         root_witness_json TEXT NOT NULL CHECK (json_valid(root_witness_json)),
         registry_root_witness_json TEXT NOT NULL CHECK (json_valid(registry_root_witness_json)),
         journal_witness_json TEXT NOT NULL CHECK (json_valid(journal_witness_json)),
         adoption_kind TEXT NOT NULL CHECK (adoption_kind IN ('trusted-initial-bootstrap','qualified-legacy-adoption')),
         created_at_ms INTEGER NOT NULL,
         updated_at_ms INTEGER NOT NULL
       ) STRICT`,
      `CREATE TABLE closure_pi_authority_v17 (
         scope TEXT NOT NULL CHECK (scope IN ('conversation', 'session')),
         scope_id TEXT NOT NULL,
         actor TEXT NOT NULL,
         project_path TEXT,
         input_revision INTEGER NOT NULL DEFAULT 1,
         cancel_generation INTEGER NOT NULL DEFAULT 0,
         cancelled INTEGER NOT NULL DEFAULT 0 CHECK (cancelled IN (0, 1)),
         policy_ceiling TEXT,
         permissions_json TEXT NOT NULL DEFAULT '[]',
         role TEXT,
         model_json TEXT,
         media_json TEXT,
         revisions_json TEXT NOT NULL DEFAULT '{}',
         workbench_json TEXT,
         basis_epoch INTEGER NOT NULL DEFAULT 1,
         owner_scope_json TEXT CHECK (owner_scope_json IS NULL OR json_valid(owner_scope_json)),
         updated_at_ms INTEGER NOT NULL,
         PRIMARY KEY (scope, scope_id)
       ) STRICT`,
      `INSERT INTO closure_pi_authority_v17
         (scope, scope_id, actor, project_path, input_revision, cancel_generation, cancelled,
          policy_ceiling, permissions_json, role, model_json, media_json, revisions_json,
          workbench_json, basis_epoch, owner_scope_json, updated_at_ms)
       SELECT scope, scope_id, actor, project_path, input_revision, cancel_generation, cancelled,
              policy_ceiling, permissions_json, role, model_json, media_json, revisions_json,
              workbench_json, basis_epoch, NULL, updated_at_ms
         FROM closure_pi_authority`,
      `DROP TABLE closure_pi_authority`,
      `ALTER TABLE closure_pi_authority_v17 RENAME TO closure_pi_authority`,
    ],
  },
  {
    // v18 (W2A): single-track PiDurable gateway ledger tables (retires legacy runs.sqlite).
    version: 18,
    statements: CLOSURE_PI_GATEWAY_V18_STATEMENTS,
  },
  {
    version: 19,
    statements: [CLOSURE_PI_BLOBS_V19_DDL],
  },
  {
    version: 20,
    statements: [CLOSURE_PI_COMPACTION_STAGING_V20_DDL],
  },
  {
    version: 21,
    statements: [
      `ALTER TABLE closure_pi_authority ADD COLUMN track_scope TEXT CHECK (track_scope IS NULL OR track_scope IN ('public', 'adult'))`,
    ],
  },
];

const selectHostVersion = 'SELECT version FROM closure_pi_host_schema WHERE singleton = 1';

/** 在显式事务内应用 closure_pi_* schema（幂等起步 + 拒更高版本）。 */
export function applyClosurePiHostSchema(tx: BetterSqliteTransactionContext, nowMs: number): void {
  tx.execSync(`CREATE TABLE IF NOT EXISTS closure_pi_host_schema (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    version INTEGER NOT NULL,
    applied_at_ms INTEGER NOT NULL
  ) STRICT`);
  const row = tx.getSync<{ version: number }>(selectHostVersion);
  // 全新库从 0 起步统一走迁移循环：fresh 路径必须应用全部迁移语句（v1..vN），
  // 否则升版本后新库会带着缺表却标称当前版本（G1-I01 修正的 fresh-path 缺陷）。
  let current = 0;
  if (row === undefined) {
    tx.runSync(
      `INSERT INTO closure_pi_host_schema (singleton, version, applied_at_ms) VALUES (1, 0, ?)`,
      nowMs,
    );
  } else {
    current = Number(row.version);
    if (current > CLOSURE_PI_HOST_SCHEMA_VERSION) {
      throw new Error(
        `closure_pi_host_schema version ${current} is newer than supported ${CLOSURE_PI_HOST_SCHEMA_VERSION}; refusing to downgrade`,
      );
    }
  }
  for (const migration of MIGRATIONS) {
    if (migration.version <= current) continue;
    for (const statement of migration.statements) tx.execSync(statement);
    tx.runSync(
      `UPDATE closure_pi_host_schema SET version = ?, applied_at_ms = ? WHERE singleton = 1`,
      migration.version,
      nowMs,
    );
  }
  installNativeContentRatingSchema(tx);
  installNativeEnhancedGoalSchema(tx);
  installNativeEnhancedConversationSchema(tx);
  installClosurePiSecondaryIndexes(tx);
}
