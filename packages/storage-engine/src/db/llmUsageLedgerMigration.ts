import type Database from 'better-sqlite3';

const EXTENDED_LLM_LOG_COLUMNS = [
  ['project_id', 'TEXT'],
  ['chapter_id', 'TEXT'],
  ['chain_id', 'TEXT'],
  ['attempt_number', 'INTEGER'],
  ['cache_write_tokens', 'INTEGER'],
  ['cache_status', "TEXT CHECK(cache_status IN ('reported','unavailable','invalid'))"],
  ['finish_reason', 'TEXT'],
] as const;

/**
 * Idempotently add attribution and cache-accounting columns + partial indexes to `closure_llm_log`.
 * Existing rows keep NULL values (CR-18: absent != 0) with zero destructive table rebuilds.
 */
export function ensureLlmUsageLedgerExtendedColumns(db: Database.Database): {
  addedColumns: string[];
} {
  const cols = db.pragma('table_info(closure_llm_log)') as Array<{ name: string }>;
  if (cols.length === 0) return { addedColumns: [] };

  const existing = new Set(cols.map((col) => col.name));
  const addedColumns: string[] = [];

  for (const [column, definition] of EXTENDED_LLM_LOG_COLUMNS) {
    if (!existing.has(column)) {
      db.exec(`ALTER TABLE closure_llm_log ADD COLUMN ${column} ${definition}`);
      addedColumns.push(column);
    }
  }

  db.exec(`CREATE INDEX IF NOT EXISTS idx_closure_llm_log_project_ts
    ON closure_llm_log (project_id, ts DESC) WHERE project_id IS NOT NULL`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_closure_llm_log_project_chapter_ts
    ON closure_llm_log (project_id, chapter_id, ts DESC)
    WHERE project_id IS NOT NULL AND chapter_id IS NOT NULL`);

  return { addedColumns };
}
