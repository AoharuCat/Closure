import type { BetterSqliteTransactionContext } from './sqliteAdapter';

type Reader = Pick<BetterSqliteTransactionContext, 'getSync' | 'allSync'>;

const PARENT_OP_SESSION_EXPR = `json_extract(json_extract(binding_json, '$.authority.revisions."closure.operation"'), '$.parentOperation.operation.sessionId')`;
const PARENT_OP_GUARD = `json_valid(binding_json) AND json_type(binding_json, '$.authority.revisions."closure.operation"') = 'text' AND json_valid(json_extract(binding_json, '$.authority.revisions."closure.operation"'))`;

const ORIGIN_OP_SESSION_EXPR = `json_extract(json_extract(binding_json, '$.authority.revisions."closure.operation-origin"'), '$.operation.sessionId')`;
const ORIGIN_OP_GUARD = `json_valid(binding_json) AND json_type(binding_json, '$.authority.revisions."closure.operation-origin"') = 'text' AND json_valid(json_extract(binding_json, '$.authority.revisions."closure.operation-origin"'))`;

const PRODUCER_OP_SESSION_EXPR = `json_extract(json_extract(authority_json, '$.revisions."closure.native-tool-producer"'), '$.operation.sessionId')`;
const PRODUCER_OP_GUARD = `authority_json IS NOT NULL AND json_valid(authority_json) AND json_type(authority_json, '$.revisions."closure.native-tool-producer"') = 'text' AND json_valid(json_extract(authority_json, '$.revisions."closure.native-tool-producer"'))`;

const HOST_SECONDARY_INDEX_STATEMENTS: readonly string[] = [
  `CREATE INDEX IF NOT EXISTS idx_pi_bindings_request_id
    ON closure_pi_bindings (request_id)`,
  `CREATE INDEX IF NOT EXISTS idx_pi_bindings_parent_op_session
    ON closure_pi_bindings (${PARENT_OP_SESSION_EXPR})
    WHERE ${PARENT_OP_GUARD} AND ${PARENT_OP_SESSION_EXPR} IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS idx_pi_bindings_origin_op_session
    ON closure_pi_bindings (${ORIGIN_OP_SESSION_EXPR})
    WHERE ${ORIGIN_OP_GUARD} AND ${ORIGIN_OP_SESSION_EXPR} IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS idx_pi_auth_scope_project
    ON closure_pi_authority (scope, project_path)`,
  `CREATE INDEX IF NOT EXISTS idx_pi_occ_origin_status
    ON closure_pi_occurrences (origin, status)`,
  `CREATE INDEX IF NOT EXISTS idx_pi_occ_session_id
    ON closure_pi_occurrences (session_id)`,
  `CREATE INDEX IF NOT EXISTS idx_pi_occ_producer_op_session
    ON closure_pi_occurrences (${PRODUCER_OP_SESSION_EXPR})
    WHERE ${PRODUCER_OP_GUARD} AND ${PRODUCER_OP_SESSION_EXPR} IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS idx_pi_attempts_task_id
    ON closure_pi_attempts (task_id)`,
  `CREATE INDEX IF NOT EXISTS idx_pi_session_map_conv
    ON closure_pi_session_map (project_path, map_kind, conversation_id)`,
  `CREATE INDEX IF NOT EXISTS idx_pi_session_map_parent
    ON closure_pi_session_map (project_path, parent_business_id)`,
];

function hasTable(tx: Reader, tableName: string): boolean {
  return (
    tx.getSync<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
      tableName,
    ) !== undefined
  );
}

/** Idempotent partial/expression indexes on upstream `entries` & `submissions` tables. */
export function installClosurePiDurableTableIndexes(tx: BetterSqliteTransactionContext): void {
  if (hasTable(tx, 'entries')) {
    tx.execSync(
      `CREATE INDEX IF NOT EXISTS entries_by_commit_seq
        ON entries (commit_seq, id)`,
    );
    tx.execSync(
      `CREATE INDEX IF NOT EXISTS idx_entries_source_update_action
        ON entries (id, conversation_id)
        WHERE json_extract(record, '$.kind') = 'closure.source-update-action'`,
    );
  }
  if (hasTable(tx, 'submissions')) {
    tx.execSync(
      `CREATE INDEX IF NOT EXISTS idx_submissions_entry
        ON submissions (json_extract(record, '$.entry'))`,
    );
  }
}

/** Idempotent secondary & partial expression indexes for `pi-durable.sqlite`. */
export function installClosurePiSecondaryIndexes(tx: BetterSqliteTransactionContext): void {
  for (const statement of HOST_SECONDARY_INDEX_STATEMENTS) {
    tx.execSync(statement);
  }
  installClosurePiDurableTableIndexes(tx);
}

export interface BindingMemberRow {
  conversation_id: string;
  request_id: string;
  binding_json: string;
}

/** Indexed lookup for child bindings referencing a parent operation's `sessionId`. */
export function queryChildBindingsByParentSessionInTx(
  tx: Reader,
  sessionIds: readonly string[],
  options?: { readonly includeOriginMembers?: boolean; readonly limit?: number },
): BindingMemberRow[] {
  if (sessionIds.length === 0) return [];
  const limit = options?.limit ?? 32769;
  const placeholders = sessionIds.map(() => '?').join(',');
  const parentSelect = `SELECT conversation_id, request_id, binding_json FROM closure_pi_bindings WHERE ${PARENT_OP_GUARD} AND ${PARENT_OP_SESSION_EXPR} IN (${placeholders})`;
  if (!options?.includeOriginMembers) {
    return tx.allSync<BindingMemberRow>(`${parentSelect} LIMIT ?`, ...sessionIds, limit);
  }
  const originSelect = `SELECT conversation_id, request_id, binding_json FROM closure_pi_bindings WHERE ${ORIGIN_OP_GUARD} AND ${ORIGIN_OP_SESSION_EXPR} IN (${placeholders})`;
  return tx.allSync<BindingMemberRow>(
    `SELECT conversation_id, request_id, binding_json FROM (${parentSelect} UNION ${originSelect}) LIMIT ?`,
    ...sessionIds,
    ...sessionIds,
    limit,
  );
}

/** Indexed lookup for `closure_pi_occurrences` produced by one or more operation `sessionId`s. */
export function queryOccurrencesByProducerSessionInTx<T extends object>(
  tx: Reader,
  sessionIds: readonly string[],
  options?: {
    readonly columns?: string;
    readonly origin?: string;
    readonly excludeTerminal?: boolean;
    readonly limit?: number;
  },
): T[] {
  if (sessionIds.length === 0) return [];
  const columns = options?.columns ?? '*';
  const limit = options?.limit ?? 32769;
  const placeholders = sessionIds.map(() => '?').join(',');
  const filters: string[] = [PRODUCER_OP_GUARD, `${PRODUCER_OP_SESSION_EXPR} IN (${placeholders})`];
  const params: Array<string | number> = [...sessionIds];
  if (options?.origin !== undefined) {
    filters.push('origin = ?');
    params.push(options.origin);
  }
  if (options?.excludeTerminal) {
    filters.push("status NOT IN ('confirmed', 'failed-no-effect')");
  }
  return tx.allSync<T>(
    `SELECT ${columns} FROM closure_pi_occurrences WHERE ${filters.join(' AND ')} LIMIT ?`,
    ...params,
    limit,
  );
}
