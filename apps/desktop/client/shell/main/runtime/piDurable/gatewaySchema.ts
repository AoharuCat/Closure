/**
 * Single-source DDL for PiDurable 1.6.0 gateway ledger tables (v18).
 * Shared by `hostSchema.ts` (migration v18) and `durableGatewayFacade.ts` (idempotent ensure).
 */
export const CLOSURE_PI_GATEWAY_V18_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS closure_pi_gateway_invocations (
    invocation_id TEXT PRIMARY KEY,
    occurrence_key TEXT NOT NULL UNIQUE,
    tool_id TEXT NOT NULL,
    origin TEXT NOT NULL,
    session_id TEXT NOT NULL,
    args_hash TEXT NOT NULL,
    tool_revision TEXT,
    effects_json TEXT NOT NULL DEFAULT '[]',
    replay TEXT NOT NULL DEFAULT 'never',
    owner_instance_id TEXT NOT NULL,
    run_id TEXT,
    state TEXT NOT NULL CHECK (state IN ('open','confirmed','failed','unknown')),
    effect_state TEXT CHECK (effect_state IS NULL OR effect_state IN ('prepared','dispatching','confirmed','failed-no-effect','unknown','abandoned')),
    outcome_ok INTEGER,
    outcome_detail TEXT,
    target_resources_json TEXT NOT NULL DEFAULT '[]',
    created_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL
  ) STRICT`,
  `CREATE INDEX IF NOT EXISTS closure_pi_gateway_invocations_session
    ON closure_pi_gateway_invocations (session_id, created_at_ms DESC)`,
  `CREATE TABLE IF NOT EXISTS closure_pi_gateway_claims (
    resource_id TEXT PRIMARY KEY,
    holder_invocation_id TEXT,
    owner_instance_id TEXT NOT NULL,
    tool_id TEXT NOT NULL DEFAULT '',
    replay TEXT NOT NULL DEFAULT 'never',
    effects_json TEXT NOT NULL DEFAULT '[]',
    state TEXT NOT NULL CHECK (state IN ('held','blocked-unknown','released')),
    detail TEXT,
    release_evidence_ref TEXT,
    release_actor TEXT,
    created_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS closure_pi_gateway_decisions (
    decision_id TEXT PRIMARY KEY,
    occurrence_key TEXT NOT NULL,
    tool_id TEXT NOT NULL,
    args_hash TEXT NOT NULL,
    manifest_revision TEXT,
    session_id TEXT NOT NULL,
    project_root TEXT NOT NULL,
    decision TEXT NOT NULL CHECK (decision IN ('approved','denied')),
    approval_ref TEXT,
    actor TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL
  ) STRICT`,
  `CREATE INDEX IF NOT EXISTS closure_pi_gateway_decisions_occ
    ON closure_pi_gateway_decisions (occurrence_key, created_at_ms DESC)`,
  `CREATE TABLE IF NOT EXISTS closure_pi_gateway_checkpoints (
    run_id TEXT PRIMARY KEY,
    parent_session_id TEXT NOT NULL,
    status TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 1,
    seq INTEGER NOT NULL DEFAULT 0,
    snapshot_json TEXT NOT NULL,
    cancel_generation INTEGER NOT NULL DEFAULT 0,
    created_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL
  ) STRICT`,
  `CREATE INDEX IF NOT EXISTS closure_pi_gateway_checkpoints_parent
    ON closure_pi_gateway_checkpoints (parent_session_id, updated_at_ms DESC)`,
  `CREATE TABLE IF NOT EXISTS closure_pi_gateway_outbox (
    outbox_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    message_id TEXT NOT NULL UNIQUE,
    sequence INTEGER NOT NULL,
    payload_json TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('pending','delivered')),
    created_at_ms INTEGER NOT NULL,
    delivered_at_ms INTEGER
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS closure_pi_gateway_events (
    event_id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT,
    kind TEXT NOT NULL,
    detail_json TEXT,
    created_at_ms INTEGER NOT NULL
  ) STRICT`,
];

export const CLOSURE_PI_GATEWAY_DDL_SQL = `${CLOSURE_PI_GATEWAY_V18_STATEMENTS.join(';\n')};`;
