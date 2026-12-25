import type Database from 'better-sqlite3';
import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { WORKSPACE_DIRECTORY_NAME, foldPathForDenyOrKey } from '@closure/shared-contracts';
import {
  DEFAULT_SQLITE_BUSY_TIMEOUT_MS,
  openManagedSqliteDatabase,
  registerManagedDbCloser,
} from './index';
import { getProject } from './projectRepository';
import { resolveSqliteVecExtensionPath } from './sqliteVecLoader';
import { EPISTEMIC_BELIEF_VECTORS_DDL } from './epistemicDistortedVectorIndex';
import { VECTOR_SPACE_ALIASES_DDL } from './vectorSpaceProbe';
import {
  WORKSPACE_SQLITE_FILENAME,
  consolidateProjectDerivedDbsSyncIfNeeded,
  registerConsolidationPreCloseHook,
} from './workspaceSqliteConsolidation';

export const PROJECT_SQLITE_FILENAME = WORKSPACE_SQLITE_FILENAME;
export const PROJECT_SQLITE_SCHEMA_VERSION = 2;

export function resolveAuthoritativeProjectId(projectDir: string, explicitId?: string): string {
  const trimmed = explicitId?.trim();
  if (trimmed) return trimmed;
  const resolved = path.resolve(projectDir.trim());
  try {
    const regId = getProject(resolved)?.projectId?.trim();
    if (regId) return regId;
  } catch {
    /* isolated unit test without registry DB */
  }
  return path.basename(resolved) || 'default';
}

export function resolveProjectIdReadCandidates(projectDir: string, explicitId?: string): string[] {
  const primary = resolveAuthoritativeProjectId(projectDir, explicitId);
  const basename = path.basename(path.resolve(projectDir.trim())) || 'default';
  return basename && basename !== primary ? [primary, basename] : [primary];
}

const LEGACY_PROJECT_ID_MIGRATION_TABLES = [
  'derived_index_generations',
  'derived_index_files',
  'derived_index_chunks',
  'epistemic_belief_vectors',
  'project_setting_links',
  'project_graph_nodes',
  'project_graph_edges',
  'project_ledger_entries',
  'project_visual_configs',
  'project_chapter_archives',
  'project_ledger_events',
  'project_temporal_facts',
  'project_knowledge_events',
  'project_foreshadow_items',
  'project_story_graph_edges',
  'chapter_derivation_state',
] as const;

/**
 * Smoothly migrates legacy `path.basename`-keyed rows in `<projectDir>/.closure/project.sqlite`
 * to the authoritative 5-digit registry `projectId`. Safe & idempotent; no-op when already aligned.
 */
export function migrateLegacyProjectIdInProjectDb(
  db: Database.Database,
  projectDir: string,
  authoritativeProjectId: string,
): number {
  const targetId = authoritativeProjectId.trim();
  if (!targetId || db.readonly) return 0;
  const legacyBasename = path.basename(path.resolve(projectDir.trim())) || 'default';
  const legacyIds = new Set<string>();
  if (legacyBasename && legacyBasename !== targetId) legacyIds.add(legacyBasename);
  try {
    const meta = db
      .prepare('SELECT project_id FROM project_meta WHERE singleton = 1 LIMIT 1')
      .get() as { project_id?: string | null } | undefined;
    const storedId = typeof meta?.project_id === 'string' ? meta.project_id.trim() : '';
    if (storedId && storedId !== targetId) legacyIds.add(storedId);
  } catch {
    return 0;
  }
  if (legacyIds.size === 0) return 0;

  let migrated = 0;
  const tx = db.transaction(() => {
    for (const legacyId of legacyIds) {
      for (const table of LEGACY_PROJECT_ID_MIGRATION_TABLES) {
        const exists = db
          .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ? LIMIT 1")
          .get(table);
        if (!exists) continue;
        migrated += db
          .prepare(`UPDATE "${table}" SET project_id = ? WHERE project_id = ?`)
          .run(targetId, legacyId).changes;
      }
      // `project_volume_retrospectives` has UNIQUE(project_id, volume_id, rating_scope):
      // migrate non-conflicting legacy rows, leaving newer authoritative rows intact.
      const retroExists = db
        .prepare(
          "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'project_volume_retrospectives' LIMIT 1",
        )
        .get();
      if (retroExists) {
        migrated += db
          .prepare(
            `UPDATE OR IGNORE project_volume_retrospectives
             SET project_id = ? WHERE project_id = ?`,
          )
          .run(targetId, legacyId).changes;
      }
    }
    db.prepare('UPDATE project_meta SET project_id = ?, updated_at_ms = ? WHERE singleton = 1').run(
      targetId,
      Date.now(),
    );
  });
  tx();
  return migrated;
}

export interface OpenProjectDatabaseOptions {
  readonly?: boolean;
  busyTimeoutMs?: number;
}

interface CachedProjectDb {
  readonly projectDir: string;
  readonly dbPath: string;
  readonly db: Database.Database;
}

/**
 * Unified table catalog hosted inside each project's single `<projectDir>/.closure/project.sqlite`.
 * Every table here is strictly derived / rebuildable from `project.yaml + chapters/*.md`
 * (C3 single-DB architecture; zero legacy multi-DB migration shells).
 */
export const PROJECT_SQLITE_TABLE_NAMES = Object.freeze([
  'project_meta',
  'derived_index_generations',
  'derived_index_files',
  'derived_index_chunks',
  'embedding_cache',
  'project_setting_links',
  'project_graph_nodes',
  'project_graph_edges',
  'project_ledger_entries',
  'project_visual_configs',
  // W3A extensions (schema v2)
  'project_chapter_archives',
  'project_ledger_events',
  'project_temporal_facts',
  'project_knowledge_events',
  'project_foreshadow_items',
  'project_volume_retrospectives',
  'project_story_graph_edges',
  'chapter_derivation_state',
  'epistemic_belief_vectors',
  'vector_space_aliases',
] as const);

const openProjectDbs = new Map<string, CachedProjectDb>();
const sqliteVecLoadedByConn = new WeakMap<Database.Database, boolean>();
const projectDbCloseHooks = new Set<(projectDir: string) => void>();
let projectDbCloserRegistered = false;

/**
 * Register a per-project in-memory eviction callback invoked when a project's unified
 * `workspace.sqlite` handle closes (no multi-DB cascade hooks remain).
 */
export function registerProjectDbCloseHook(hook: (projectDir: string) => void): () => void {
  projectDbCloseHooks.add(hook);
  return () => {
    projectDbCloseHooks.delete(hook);
  };
}

function invokeProjectDbCloseHooks(projectDir: string): void {
  for (const hook of [...projectDbCloseHooks]) {
    try {
      hook(projectDir);
    } catch {
      // Best-effort hook fan-out; never block closing the project DB.
    }
  }
}

function ensureProjectDbCloserRegistered(): void {
  if (projectDbCloserRegistered) return;
  projectDbCloserRegistered = true;
  registerManagedDbCloser(closeAllProjectDbs);
  registerConsolidationPreCloseHook(closeProjectSqliteDatabase);
}

export function resolveProjectSqlitePath(projectDir: string): string {
  const trimmed = projectDir.trim();
  if (!trimmed) {
    throw new Error('project-db/empty-project-dir');
  }
  return path.join(path.resolve(trimmed), WORKSPACE_DIRECTORY_NAME, PROJECT_SQLITE_FILENAME);
}

function projectDbCacheKey(projectDir: string): string {
  return foldPathForDenyOrKey(path.resolve(projectDir.trim()));
}

const PROJECT_SQLITE_SCHEMA_DDL = `
  CREATE TABLE IF NOT EXISTS project_meta (
    singleton          INTEGER PRIMARY KEY CHECK (singleton = 1),
    schema_version     INTEGER NOT NULL,
    project_id         TEXT,
    active_generation  INTEGER NOT NULL DEFAULT 0,
    graph_generation   INTEGER NOT NULL DEFAULT 0,
    updated_at_ms      INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS derived_index_generations (
    generation_id       INTEGER PRIMARY KEY,
    project_id          TEXT NOT NULL DEFAULT '',
    status              TEXT NOT NULL CHECK (status IN ('building','active','superseded','aborted')),
    source_revision     TEXT NOT NULL DEFAULT '',
    dirty_chapter_count INTEGER NOT NULL DEFAULT 0,
    total_chapter_count INTEGER NOT NULL DEFAULT 0,
    graph_generation    INTEGER NOT NULL DEFAULT 0,
    created_at_ms       INTEGER NOT NULL,
    activated_at_ms     INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_derived_gen_status
    ON derived_index_generations (status, generation_id DESC);

  CREATE TABLE IF NOT EXISTS derived_index_files (
    file_rel_path  TEXT PRIMARY KEY,
    project_id     TEXT NOT NULL DEFAULT '',
    chapter_id     TEXT,
    content_hash   TEXT NOT NULL,
    size_bytes     INTEGER NOT NULL,
    mtime_ms       REAL NOT NULL,
    rating_scope   TEXT NOT NULL DEFAULT 'general' CHECK (rating_scope IN ('general','adult_only')),
    generation_id  INTEGER NOT NULL DEFAULT 0,
    updated_at_ms  INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_derived_files_hash
    ON derived_index_files (content_hash, rating_scope);
  CREATE INDEX IF NOT EXISTS idx_derived_files_chapter
    ON derived_index_files (chapter_id);

  CREATE TABLE IF NOT EXISTS derived_index_chunks (
    chunk_key             TEXT PRIMARY KEY,
    project_id            TEXT NOT NULL DEFAULT '',
    generation_id         INTEGER NOT NULL DEFAULT 0,
    file_rel_path         TEXT NOT NULL,
    chapter_id            TEXT,
    chunk_index           INTEGER NOT NULL,
    char_start            INTEGER NOT NULL DEFAULT 0,
    char_end              INTEGER NOT NULL DEFAULT 0,
    normalized_chunk_hash TEXT NOT NULL,
    model_sig             TEXT NOT NULL DEFAULT '',
    rating_scope          TEXT NOT NULL DEFAULT 'general' CHECK (rating_scope IN ('general','adult_only')),
    text_content          TEXT NOT NULL,
    embedding_blob        BLOB,
    embedding_dim         INTEGER NOT NULL DEFAULT 0,
    updated_at_ms         INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_derived_chunks_reuse
    ON derived_index_chunks (model_sig, rating_scope, normalized_chunk_hash);
  CREATE INDEX IF NOT EXISTS idx_derived_chunks_gen_file
    ON derived_index_chunks (generation_id, file_rel_path, chunk_index);
  CREATE INDEX IF NOT EXISTS idx_derived_chunks_chapter
    ON derived_index_chunks (generation_id, chapter_id, rating_scope);

  CREATE VIRTUAL TABLE IF NOT EXISTS derived_index_chunks_fts USING fts5(
    chunk_key UNINDEXED,
    text_content,
    content='derived_index_chunks',
    content_rowid='rowid',
    tokenize='trigram'
  );

  CREATE TRIGGER IF NOT EXISTS trg_derived_chunks_ai AFTER INSERT ON derived_index_chunks BEGIN
    INSERT INTO derived_index_chunks_fts(rowid, chunk_key, text_content)
    VALUES (new.rowid, new.chunk_key, new.text_content);
  END;
  CREATE TRIGGER IF NOT EXISTS trg_derived_chunks_ad AFTER DELETE ON derived_index_chunks BEGIN
    INSERT INTO derived_index_chunks_fts(derived_index_chunks_fts, rowid, chunk_key, text_content)
    VALUES ('delete', old.rowid, old.chunk_key, old.text_content);
  END;
  CREATE TRIGGER IF NOT EXISTS trg_derived_chunks_au AFTER UPDATE ON derived_index_chunks BEGIN
    INSERT INTO derived_index_chunks_fts(derived_index_chunks_fts, rowid, chunk_key, text_content)
    VALUES ('delete', old.rowid, old.chunk_key, old.text_content);
    INSERT INTO derived_index_chunks_fts(rowid, chunk_key, text_content)
    VALUES (new.rowid, new.chunk_key, new.text_content);
  END;

  CREATE TABLE IF NOT EXISTS embedding_cache (
    model_sig       TEXT NOT NULL,
    rating_scope    TEXT NOT NULL DEFAULT 'general' CHECK (rating_scope IN ('general','adult_only')),
    text_hash       TEXT NOT NULL,
    embedding_blob  BLOB NOT NULL,
    embedding_dim   INTEGER NOT NULL,
    hits            INTEGER NOT NULL DEFAULT 1,
    created_at_ms   INTEGER NOT NULL,
    last_used_at_ms INTEGER NOT NULL,
    PRIMARY KEY (model_sig, rating_scope, text_hash)
  );
  CREATE INDEX IF NOT EXISTS idx_embedding_cache_lru
    ON embedding_cache (model_sig, rating_scope, last_used_at_ms ASC);

  CREATE TABLE IF NOT EXISTS project_setting_links (
    relation_id   TEXT PRIMARY KEY,
    project_id    TEXT NOT NULL DEFAULT '',
    src_entry_id  TEXT NOT NULL,
    tgt_entry_id  TEXT NOT NULL,
    relation_type TEXT NOT NULL,
    source        TEXT NOT NULL DEFAULT 'setting_link',
    rating_scope  TEXT NOT NULL DEFAULT 'general' CHECK (rating_scope IN ('general','adult_only')),
    basis_json    TEXT,
    updated_at_ms INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_project_setting_links_src
    ON project_setting_links (src_entry_id, rating_scope);

  CREATE TABLE IF NOT EXISTS project_graph_nodes (
    graph_generation INTEGER NOT NULL,
    node_id          TEXT NOT NULL,
    project_id       TEXT NOT NULL DEFAULT '',
    label            TEXT NOT NULL,
    name             TEXT NOT NULL,
    rating_scope     TEXT NOT NULL DEFAULT 'general' CHECK (rating_scope IN ('general','adult_only')),
    properties_json  TEXT NOT NULL DEFAULT '{}',
    embedding_blob   BLOB,
    updated_at_ms    INTEGER NOT NULL,
    PRIMARY KEY (graph_generation, node_id)
  );
  CREATE INDEX IF NOT EXISTS idx_project_graph_nodes_lookup
    ON project_graph_nodes (graph_generation, rating_scope, label, name);

  CREATE TABLE IF NOT EXISTS project_graph_edges (
    graph_generation INTEGER NOT NULL,
    edge_id          TEXT NOT NULL,
    project_id       TEXT NOT NULL DEFAULT '',
    src_node_id      TEXT NOT NULL,
    tgt_node_id      TEXT NOT NULL,
    relation_type    TEXT NOT NULL,
    rating_scope     TEXT NOT NULL DEFAULT 'general' CHECK (rating_scope IN ('general','adult_only')),
    properties_json  TEXT NOT NULL DEFAULT '{}',
    updated_at_ms    INTEGER NOT NULL,
    PRIMARY KEY (graph_generation, edge_id),
    FOREIGN KEY (graph_generation, src_node_id) REFERENCES project_graph_nodes(graph_generation, node_id) ON DELETE CASCADE,
    FOREIGN KEY (graph_generation, tgt_node_id) REFERENCES project_graph_nodes(graph_generation, node_id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_project_graph_edges_src
    ON project_graph_edges (graph_generation, src_node_id, rating_scope);

  CREATE TABLE IF NOT EXISTS project_ledger_entries (
    ledger_id     TEXT PRIMARY KEY,
    project_id    TEXT NOT NULL DEFAULT '',
    kind          TEXT NOT NULL,
    chapter_id    TEXT,
    rating_scope  TEXT NOT NULL DEFAULT 'general' CHECK (rating_scope IN ('general','adult_only')),
    payload_json  TEXT NOT NULL,
    updated_at_ms INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_project_ledger_kind_chapter
    ON project_ledger_entries (kind, chapter_id, rating_scope);

  CREATE TABLE IF NOT EXISTS project_visual_configs (
    config_key    TEXT PRIMARY KEY,
    project_id    TEXT NOT NULL DEFAULT '',
    rating_scope  TEXT NOT NULL DEFAULT 'general' CHECK (rating_scope IN ('general','adult_only')),
    payload_json  TEXT NOT NULL,
    updated_at_ms INTEGER NOT NULL
  );

  -- W3A Schema v2: Event replay ledger, author-locked chapter archives, temporal facts,
  -- 4-verb closed-set POV knowledge ledger, info_gap foreshadows, volume retrospectives,
  -- and chapter-ordered StoryGraph edges.
  CREATE TABLE IF NOT EXISTS project_chapter_archives (
    chapter_id          TEXT PRIMARY KEY,
    project_id          TEXT NOT NULL DEFAULT '',
    chapter_order       INTEGER NOT NULL DEFAULT 0,
    volume_id           TEXT,
    rating_scope        TEXT NOT NULL DEFAULT 'general' CHECK (rating_scope IN ('general','adult_only')),
    title               TEXT NOT NULL DEFAULT '',
    summary_text        TEXT NOT NULL DEFAULT '',
    author_notes        TEXT NOT NULL DEFAULT '',
    word_count          INTEGER NOT NULL DEFAULT 0,
    locked_fields_json  TEXT NOT NULL DEFAULT '[]',
    ai_suggestions_json TEXT NOT NULL DEFAULT '{}',
    revision            INTEGER NOT NULL DEFAULT 1,
    updated_by          TEXT NOT NULL DEFAULT 'author' CHECK (updated_by IN ('author','ai','system')),
    updated_at_ms       INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_project_chapter_archives_order
    ON project_chapter_archives (project_id, chapter_order, rating_scope);

  CREATE TABLE IF NOT EXISTS project_ledger_events (
    event_seq     INTEGER PRIMARY KEY AUTOINCREMENT,
    event_id      TEXT NOT NULL UNIQUE,
    project_id    TEXT NOT NULL DEFAULT '',
    entity_kind   TEXT NOT NULL,
    entity_id     TEXT NOT NULL,
    chapter_id    TEXT,
    chapter_order INTEGER,
    actor         TEXT NOT NULL CHECK (actor IN ('author','ai','system')),
    op_type       TEXT NOT NULL,
    rating_scope  TEXT NOT NULL DEFAULT 'general' CHECK (rating_scope IN ('general','adult_only')),
    payload_json  TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_project_ledger_events_entity
    ON project_ledger_events (project_id, entity_kind, entity_id, event_seq);
  CREATE INDEX IF NOT EXISTS idx_project_ledger_events_horizon
    ON project_ledger_events (project_id, chapter_order, rating_scope, event_seq);

  CREATE TABLE IF NOT EXISTS project_temporal_facts (
    fact_id               TEXT PRIMARY KEY,
    project_id            TEXT NOT NULL DEFAULT '',
    world_group_id        TEXT,
    subject_key           TEXT NOT NULL,
    subject_name          TEXT NOT NULL,
    predicate             TEXT NOT NULL,
    fact_kind             TEXT NOT NULL CHECK (fact_kind IN ('state','event')),
    value                 TEXT NOT NULL,
    source_chapter_id     TEXT,
    source_quote          TEXT,
    valid_from_chapter_id TEXT,
    valid_to_chapter_id   TEXT,
    status                TEXT NOT NULL CHECK (status IN ('candidate','confirmed','superseded','rejected')),
    locked                INTEGER NOT NULL DEFAULT 0 CHECK (locked IN (0,1)),
    supersedes_fact_id    TEXT,
    rating_scope          TEXT NOT NULL DEFAULT 'general' CHECK (rating_scope IN ('general','adult_only')),
    created_at_ms         INTEGER NOT NULL,
    updated_at_ms         INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_project_temporal_facts_lookup
    ON project_temporal_facts (project_id, subject_key, predicate, status, rating_scope);

  CREATE TABLE IF NOT EXISTS project_knowledge_events (
    event_id          TEXT PRIMARY KEY,
    project_id        TEXT NOT NULL DEFAULT '',
    character_id      TEXT NOT NULL,
    character_name    TEXT NOT NULL,
    knowledge_key     TEXT NOT NULL,
    statement         TEXT NOT NULL,
    verb              TEXT NOT NULL CHECK (verb IN ('witnessed','told','inferred','discovered')),
    belief            TEXT,
    source_chapter_id TEXT,
    source_quote      TEXT,
    status            TEXT NOT NULL CHECK (status IN ('candidate','confirmed','rejected')),
    rating_scope      TEXT NOT NULL DEFAULT 'general' CHECK (rating_scope IN ('general','adult_only')),
    created_at_ms     INTEGER NOT NULL,
    updated_at_ms     INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_project_knowledge_events_char
    ON project_knowledge_events (project_id, character_id, knowledge_key, status, rating_scope);

  CREATE TABLE IF NOT EXISTS project_foreshadow_items (
    item_id                    TEXT PRIMARY KEY,
    project_id                 TEXT NOT NULL DEFAULT '',
    kind                       TEXT NOT NULL CHECK (kind IN ('foreshadow','promise','info_gap','mystery')),
    title                      TEXT NOT NULL,
    summary                    TEXT NOT NULL DEFAULT '',
    planted_chapter_id         TEXT,
    planted_chapter_order      INTEGER NOT NULL DEFAULT 0,
    resolved_chapter_id        TEXT,
    resolved_chapter_order     INTEGER,
    deadline_chapter_order     INTEGER,
    holder_character           TEXT,
    secret_from_characters_json TEXT NOT NULL DEFAULT '[]',
    status                     TEXT NOT NULL CHECK (status IN ('planted','echoed','overdue','resolved','abandoned')),
    importance                 INTEGER NOT NULL DEFAULT 50,
    volume_id                  TEXT,
    locked_fields_json         TEXT NOT NULL DEFAULT '[]',
    rating_scope               TEXT NOT NULL DEFAULT 'general' CHECK (rating_scope IN ('general','adult_only')),
    updated_at_ms              INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_project_foreshadow_items_status
    ON project_foreshadow_items (project_id, status, kind, rating_scope);

  CREATE TABLE IF NOT EXISTS project_volume_retrospectives (
    retro_id            TEXT PRIMARY KEY,
    project_id          TEXT NOT NULL DEFAULT '',
    volume_id           TEXT NOT NULL,
    volume_index        INTEGER NOT NULL,
    start_chapter_order INTEGER NOT NULL,
    end_chapter_order   INTEGER NOT NULL,
    rating_scope        TEXT NOT NULL DEFAULT 'general' CHECK (rating_scope IN ('general','adult_only')),
    payload_json        TEXT NOT NULL,
    handoff_prompt      TEXT NOT NULL DEFAULT '',
    created_at_ms       INTEGER NOT NULL,
    updated_at_ms       INTEGER NOT NULL,
    UNIQUE (project_id, volume_id, rating_scope)
  );
  CREATE INDEX IF NOT EXISTS idx_project_volume_retro_idx
    ON project_volume_retrospectives (project_id, volume_index, rating_scope);

  CREATE TABLE IF NOT EXISTS project_story_graph_edges (
    graph_generation        INTEGER NOT NULL,
    edge_id                 TEXT NOT NULL,
    project_id              TEXT NOT NULL DEFAULT '',
    src_node_id             TEXT NOT NULL,
    tgt_node_id             TEXT NOT NULL,
    relation_type           TEXT NOT NULL,
    chapter_id              TEXT,
    chapter_order           INTEGER NOT NULL DEFAULT 0,
    weight                  REAL NOT NULL DEFAULT 1.0,
    rating_scope            TEXT NOT NULL DEFAULT 'general' CHECK (rating_scope IN ('general','adult_only')),
    evidence_chunk_ids_json TEXT NOT NULL DEFAULT '[]',
    updated_at_ms           INTEGER NOT NULL,
    PRIMARY KEY (graph_generation, edge_id)
  );
  CREATE INDEX IF NOT EXISTS idx_project_story_graph_edges_src
    ON project_story_graph_edges (graph_generation, src_node_id, chapter_order, rating_scope);
  CREATE INDEX IF NOT EXISTS idx_project_story_graph_edges_tgt
    ON project_story_graph_edges (graph_generation, tgt_node_id, chapter_order, rating_scope);

  CREATE TABLE IF NOT EXISTS chapter_derivation_state (
    chapter_id    TEXT PRIMARY KEY,
    project_id    TEXT NOT NULL DEFAULT '',
    stale         INTEGER NOT NULL DEFAULT 1 CHECK (stale IN (0, 1)),
    reason        TEXT NOT NULL DEFAULT 'manual-edit',
    updated_at_ms INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_chapter_derivation_state_stale
    ON chapter_derivation_state (project_id, stale, updated_at_ms DESC);
`;

export function initProjectDatabaseSchema(db: Database.Database): void {
  db.exec(PROJECT_SQLITE_SCHEMA_DDL);
  db.exec(EPISTEMIC_BELIEF_VECTORS_DDL);
  db.exec(VECTOR_SPACE_ALIASES_DDL);
  const now = Date.now();
  db.prepare(
    `INSERT OR IGNORE INTO project_meta (
       singleton, schema_version, project_id, active_generation, graph_generation, updated_at_ms
     ) VALUES (1, ?, NULL, 0, 0, ?)`,
  ).run(PROJECT_SQLITE_SCHEMA_VERSION, now);
  db.prepare(
    `UPDATE project_meta
     SET schema_version = ?, updated_at_ms = ?
     WHERE singleton = 1 AND schema_version < ?`,
  ).run(PROJECT_SQLITE_SCHEMA_VERSION, now, PROJECT_SQLITE_SCHEMA_VERSION);
}

function tryLoadSqliteVecOnConnection(conn: Database.Database): boolean {
  try {
    const extPath = resolveSqliteVecExtensionPath();
    if (!extPath) {
      sqliteVecLoadedByConn.set(conn, false);
      return false;
    }
    conn.loadExtension(extPath);
    sqliteVecLoadedByConn.set(conn, true);
    return true;
  } catch {
    sqliteVecLoadedByConn.set(conn, false);
    return false;
  }
}

export function isProjectSqliteVecLoaded(conn: Database.Database): boolean {
  return sqliteVecLoadedByConn.get(conn) === true;
}

/** Open (or reuse) the unified single per-project `<projectDir>/.closure/workspace.sqlite`. */
export function openProjectSqliteDatabase(
  projectDir: string,
  options: OpenProjectDatabaseOptions = {},
): Database.Database {
  const dbPath = resolveProjectSqlitePath(projectDir);
  const readonly = options.readonly === true;
  const busyTimeoutMs = options.busyTimeoutMs ?? DEFAULT_SQLITE_BUSY_TIMEOUT_MS;

  if (readonly) {
    if (!existsSync(dbPath)) throw new Error(`project-db/not-found:${dbPath}`); // sync-fs-allow: sqlite-readonly-presence-probe
    const roConn = openManagedSqliteDatabase(dbPath, {
      readonly: true,
      fileMustExist: true,
      queryOnly: true,
      busyTimeoutMs,
    });
    tryLoadSqliteVecOnConnection(roConn);
    return roConn;
  }

  const key = projectDbCacheKey(projectDir);
  const existing = openProjectDbs.get(key);
  if (existing) {
    if (existing.db.open) return existing.db;
    openProjectDbs.delete(key);
  }

  consolidateProjectDerivedDbsSyncIfNeeded(projectDir);

  mkdirSync(path.dirname(dbPath), { recursive: true });
  const conn = openManagedSqliteDatabase(dbPath, {
    busyTimeoutMs,
    journalMode: 'WAL',
    synchronous: 'NORMAL',
    enforceForeignKeys: true,
  });

  try {
    tryLoadSqliteVecOnConnection(conn);
    initProjectDatabaseSchema(conn);
  } catch (error) {
    try {
      conn.close();
    } catch {
      /* preserve schema init error */
    }
    throw error;
  }

  openProjectDbs.set(key, { projectDir: path.resolve(projectDir.trim()), dbPath, db: conn });
  ensureProjectDbCloserRegistered();
  return conn;
}

export const openWorkspaceSqliteDatabase = openProjectSqliteDatabase;

export function isProjectSqliteDatabaseOpen(projectDir: string): boolean {
  const entry = openProjectDbs.get(projectDbCacheKey(projectDir));
  return Boolean(entry && entry.db.open);
}

function checkpointAndCloseProjectEntry(entry: CachedProjectDb): void {
  if (!entry.db.open) return;
  try {
    if (!entry.db.readonly) entry.db.pragma('wal_checkpoint(TRUNCATE)');
  } catch {
    /* best-effort WAL fold */
  }
  try {
    entry.db.close();
  } catch {
    /* ignore close error */
  }
}

/** Close and evict a single project's unified SQLite handle (never lazy-opens). */
export function closeProjectSqliteDatabase(projectDir: string): void {
  const key = projectDbCacheKey(projectDir);
  const entry = openProjectDbs.get(key);
  if (entry) {
    openProjectDbs.delete(key);
    checkpointAndCloseProjectEntry(entry);
  }
  invokeProjectDbCloseHooks(projectDir);
}

/** Close all open per-project unified SQLite handles (registered into `closeAllDbs()`). */
export function closeAllProjectDbs(): void {
  const entries = [...openProjectDbs.values()];
  openProjectDbs.clear();
  for (const entry of entries) {
    checkpointAndCloseProjectEntry(entry);
    invokeProjectDbCloseHooks(entry.projectDir);
  }
}

export function listOpenProjectDatabasePaths(): string[] {
  const paths: string[] = [];
  for (const [key, entry] of openProjectDbs.entries()) {
    if (!entry.db.open) {
      openProjectDbs.delete(key);
      continue;
    }
    paths.push(entry.dbPath);
  }
  return paths;
}

/**
 * Clear all rebuildable derived tables inside `<projectDir>/.closure/project.sqlite`
 * in FK-safe child-first order so `project.yaml + chapters/*.md` can reconstruct them cleanly.
 */
export function resetProjectDerivedTables(db: Database.Database): {
  clearedTables: string[];
  totalDeletedRows: number;
} {
  const childFirstTables = [
    'project_story_graph_edges',
    'project_graph_edges',
    'project_graph_nodes',
    'derived_index_chunks',
    'derived_index_files',
    'derived_index_generations',
    'embedding_cache',
    'project_setting_links',
    'project_ledger_entries',
    'project_ledger_events',
    'project_chapter_archives',
    'project_temporal_facts',
    'project_knowledge_events',
    'project_foreshadow_items',
    'project_volume_retrospectives',
    'project_visual_configs',
    'chapter_derivation_state',
    'epistemic_belief_vectors',
    'vector_space_aliases',
  ] as const;

  const clearedTables: string[] = [];
  let totalDeletedRows = 0;

  const run = db.transaction(() => {
    for (const table of childFirstTables) {
      const exists = db
        .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ? LIMIT 1")
        .get(table);
      if (!exists) continue;
      const res = db.prepare(`DELETE FROM "${table}"`).run();
      clearedTables.push(table);
      totalDeletedRows += res.changes;
    }
    db.prepare(
      'UPDATE project_meta SET active_generation = 0, graph_generation = 0, updated_at_ms = ? WHERE singleton = 1',
    ).run(Date.now());
  });

  run();
  return { clearedTables, totalDeletedRows };
}

/**
 * Invalidate derived tables in `<projectDir>/.closure/project.sqlite` after a Git restore
 * or branch switch, without lazily creating `project.sqlite` when absent on disk.
 */
export function invalidateProjectSqliteDerivedTables(projectDir: string): {
  existed: boolean;
  clearedTables: string[];
  totalDeletedRows: number;
} {
  const dbPath = resolveProjectSqlitePath(projectDir);
  if (!isProjectSqliteDatabaseOpen(projectDir) && !existsSync(dbPath)) {
    return { existed: false, clearedTables: [], totalDeletedRows: 0 };
  }
  const db = openProjectSqliteDatabase(projectDir);
  const res = resetProjectDerivedTables(db);
  return { existed: true, ...res };
}
