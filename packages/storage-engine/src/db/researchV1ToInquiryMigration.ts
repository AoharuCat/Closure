import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, statSync } from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import { openManagedSqliteDatabase } from './index';
import { resolveAuthoritativeProjectId, resolveProjectSqlitePath } from './projectDatabase';
import { SHOWCASE_SANDBOX_PROJECT_ID } from './projectRepository';

export const RESEARCH_V1_MIGRATION_MARKER = 'research-v1-to-inquiry-v1';

/** Mirrors `SAFE_INQUIRY_ID_RE` in `deepInquiryIpc.ts` (forbids `:`, path separators, traversal). */
export const SAFE_INQUIRY_RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/**
 * Deterministic `SAFE_INQUIRY_ID_RE`-compliant V20 `run_id` for a migrated V1 `activity_id`.
 * Never contains `:` (illegal on Windows paths and rejected by `deepInquiryIpc.ts`).
 * Appends a collision-proof 8-hex SHA-256 suffix whenever sanitization or truncation occurs.
 */
export function buildMigratedV1RunId(activityId: string): string {
  const trimmed = activityId.trim();
  const sanitized = trimmed
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[._-]+/, '')
    .replace(/-+/g, '-');
  const direct = `v1-${sanitized}`;
  if (
    sanitized.length > 0 &&
    sanitized === trimmed &&
    direct.length <= 128 &&
    SAFE_INQUIRY_RUN_ID_RE.test(direct)
  ) {
    return direct;
  }
  const sha8 = createHash('sha256').update(activityId, 'utf8').digest('hex').slice(0, 8);
  const maxStemLen = 128 - 'v1-'.length - 1 - sha8.length;
  const stem = sanitized.slice(0, maxStemLen).replace(/-+$/, '');
  return stem.length > 0 ? `v1-${stem}-${sha8}` : `v1-${sha8}`;
}

/**
 * Complete list of retired V1 `researchActivity` / `researchDomain` / `researchMaterial` /
 * `researchReport` / `researchLane` tables inside `<project>/.closure/runtime/pi-durable.sqlite`.
 *
 * Strictly EXCLUDES live V20/author-application tables (`closure_research_author_proposals`,
 * `closure_research_author_decisions`) and `dispatch_researcher` (`closure_pi_enhanced_research_reports`).
 */
export const LEGACY_RESEARCH_V1_TABLES = [
  'closure_research_report_manifests',
  'closure_research_report_adjudications',
  'closure_research_report_reviews',
  'closure_research_report_drafts',
  'closure_research_report_sections',
  'closure_research_report_state',
  'closure_research_material_tool_raw',
  'closure_research_material_packets',
  'closure_research_material_manifests',
  'closure_research_material_citations',
  'closure_research_material_consultations',
  'closure_research_domain_pinned_inputs',
  'closure_research_domain_version_refs',
  'closure_research_domain_errata',
  'closure_research_domain_issues',
  'closure_research_domain_options',
  'closure_research_domain_nodes',
  'closure_research_activity_messages',
  'closure_research_activity_steps',
  'closure_research_activity_cards_v9',
  'closure_research_activity_cards_v8',
  'closure_research_activity_cards',
  'closure_research_activities_v8',
  'closure_research_activities',
  'closure_research_card_runs',
  'closure_research_runs',
  'closure_pi_enhanced_activity_inputs',
] as const;

export type ResearchV1MigrationStatus =
  'skipped-sandbox' | 'no-legacy-db' | 'already-migrated' | 'migrated';

export interface ResearchV1MigrationResult {
  readonly status: ResearchV1MigrationStatus;
  readonly migratedCount: number;
  readonly droppedTables: readonly string[];
  readonly backupPath?: string;
  readonly convertedRunIds: readonly string[];
}

export interface MigrateResearchV1Options {
  /** Optional explicit sandbox flag from callers holding Showcase/IPC context. */
  readonly isSandbox?: boolean;
  /** Optional explicit projectId (e.g. '00000') for sandbox gating in tests/callers. */
  readonly projectId?: string;
  /** Deterministic clock hook for tests. */
  readonly nowMs?: () => number;
  /**
   * Required project write-lock serializer (injected by callers such as `projectOpenCoordinator`
   * to keep `db/` strictly acyclic from `fs/projectWriteLock` while preserving Fail-Closed locking).
   */
  readonly runWithProjectLock: <T>(projectDir: string, fn: () => Promise<T> | T) => Promise<T>;
  /**
   * Required canonical V22 `inquiry.sqlite` schema initializer (e.g. constructing and closing
   * `DeepInquirySqliteStore` with `{ reconcileOrphansOnOpen: false }`). Ensures all 11 tables,
   * v21/v22 columns, and `user_version = 22` exist BEFORE readonly UI queries run, while keeping
   * `db/` free of `db -> runtime` layer inversion.
   */
  readonly initializeInquirySchema: (projectDir: string) => void;
}

interface LegacyActivityRow {
  activity_id: string;
  project_path: string;
  title: string;
  goal: string;
  status: string;
  phase: string;
  failure_reason: string | null;
  created_at_ms: number;
  updated_at_ms: number;
}

interface LegacyCardRow {
  card_id: string;
  kind: string;
  question: string;
  status: string;
  note: string | null;
}

interface LegacyMessageRow {
  scope: string;
  text: string;
  status: string;
  created_at_ms: number;
}

interface LegacyReportDraftRow {
  section_id: string;
  draft_version: number;
  content_md: string;
}

interface LegacyReportManifestRow {
  report_id: string;
  title: string;
  summary_md: string | null;
  body_md: string | null;
  created_at_ms: number;
}

function isSandboxDirectory(projectDir: string, options?: MigrateResearchV1Options): boolean {
  if (options?.isSandbox === true) return true;
  if (options?.projectId?.trim() === SHOWCASE_SANDBOX_PROJECT_ID) return true;
  const resolved = path.resolve(projectDir);
  if (path.basename(resolved) === SHOWCASE_SANDBOX_PROJECT_ID) return true;
  try {
    if (
      resolveAuthoritativeProjectId(resolved, options?.projectId) === SHOWCASE_SANDBOX_PROJECT_ID
    ) {
      return true;
    }
  } catch {
    // Unregistered directory in isolated tests.
  }
  return false;
}

function getExistingTables(db: Database.Database): Set<string> {
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
    name: string;
  }>;
  return new Set(rows.map((r) => r.name));
}

function hasMigrationMarker(db: Database.Database, existingTables: Set<string>): boolean {
  if (!existingTables.has('closure_pi_migrations')) return false;
  const row = db
    .prepare('SELECT 1 FROM closure_pi_migrations WHERE migration_id = ? LIMIT 1')
    .get(RESEARCH_V1_MIGRATION_MARKER);
  return Boolean(row);
}

function recordMigrationMarker(
  db: Database.Database,
  nowMs: number,
  details: { migratedCount: number; droppedCount: number; backupPath: string },
): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS closure_pi_migrations (
      migration_id TEXT PRIMARY KEY,
      applied_at_ms INTEGER NOT NULL,
      details_json TEXT NOT NULL
    ) STRICT
  `);
  db.prepare(
    `INSERT OR REPLACE INTO closure_pi_migrations (migration_id, applied_at_ms, details_json)
     VALUES (?, ?, ?)`,
  ).run(RESEARCH_V1_MIGRATION_MARKER, nowMs, JSON.stringify(details));
}

function mapLegacyStatusToInquiryStatus(status: string): 'completed' | 'stopped' | 'error' {
  if (status === 'completed') return 'completed';
  if (status === 'failed') return 'error';
  return 'stopped';
}

function sanitizeSlug(activityId: string): string {
  const cleaned = activityId
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return `v1-${cleaned || 'legacy'}`;
}

function buildArchivedNarrativeMarkdown(
  db: Database.Database,
  existingTables: Set<string>,
  activity: LegacyActivityRow,
): string {
  const parts: string[] = [
    `# ${activity.title || activity.activity_id}`,
    '',
    `> Archived read-only legacy V1 research activity (\`${activity.activity_id}\`, status: \`${activity.status}\`, phase: \`${activity.phase}\`).`,
  ];

  if (activity.goal.trim()) {
    parts.push('', '## Goal', '', activity.goal.trim());
  }
  if (activity.failure_reason?.trim()) {
    parts.push('', '## Failure Note', '', activity.failure_reason.trim());
  }

  if (existingTables.has('closure_research_report_manifests')) {
    try {
      const cols = new Set(
        (
          db.prepare('PRAGMA table_info(closure_research_report_manifests)').all() as Array<{
            name: string;
          }>
        ).map((c) => c.name),
      );
      if (cols.has('activity_id')) {
        const selectBody = cols.has('body_md') ? 'body_md' : 'NULL AS body_md';
        const selectSummary = cols.has('summary_md') ? 'summary_md' : 'NULL AS summary_md';
        const selectTitle = cols.has('title') ? 'title' : "'' AS title";
        const selectId = cols.has('report_id') ? 'report_id' : "'' AS report_id";
        const selectCreated = cols.has('created_at_ms') ? 'created_at_ms' : '0 AS created_at_ms';
        const manifests = db
          .prepare(
            `SELECT ${selectId}, ${selectTitle}, ${selectSummary}, ${selectBody}, ${selectCreated}
             FROM closure_research_report_manifests
            WHERE activity_id = ?
            ORDER BY ${cols.has('created_at_ms') ? 'created_at_ms DESC' : 'rowid DESC'}
            LIMIT 1`,
          )
          .all(activity.activity_id) as LegacyReportManifestRow[];
        const latest = manifests[0];
        if (latest) {
          const text = (latest.body_md || latest.summary_md || '').trim();
          if (text) {
            parts.push('', '## Archived Report', '', text);
          }
        }
      }
    } catch {
      // Best-effort optional table harvest; legacy schema variants must not block migration.
    }
  }

  if (existingTables.has('closure_research_report_drafts')) {
    try {
      const cols = new Set(
        (
          db.prepare('PRAGMA table_info(closure_research_report_drafts)').all() as Array<{
            name: string;
          }>
        ).map((c) => c.name),
      );
      if (cols.has('activity_id') && cols.has('content_md')) {
        const drafts = db
          .prepare(
            `SELECT section_id, draft_version, content_md
             FROM closure_research_report_drafts
            WHERE activity_id = ?
            ORDER BY section_id ASC, draft_version DESC`,
          )
          .all(activity.activity_id) as LegacyReportDraftRow[];
        const seenSections = new Set<string>();
        const sectionBlocks: string[] = [];
        for (const draft of drafts) {
          if (seenSections.has(draft.section_id)) continue;
          seenSections.add(draft.section_id);
          if (draft.content_md?.trim()) {
            sectionBlocks.push(`### ${draft.section_id}\n\n${draft.content_md.trim()}`);
          }
        }
        if (sectionBlocks.length > 0) {
          parts.push('', '## Report Sections', '', ...sectionBlocks);
        }
      }
    } catch {
      // Best-effort harvest.
    }
  }

  if (existingTables.has('closure_research_activity_cards')) {
    try {
      const cards = db
        .prepare(
          `SELECT card_id, kind, question, status, note
           FROM closure_research_activity_cards
          WHERE activity_id = ?
          ORDER BY plan_order ASC, card_id ASC`,
        )
        .all(activity.activity_id) as LegacyCardRow[];
      if (cards.length > 0) {
        parts.push('', '## Research Cards', '');
        for (const card of cards) {
          const noteSuffix = card.note?.trim() ? ` — ${card.note.trim()}` : '';
          parts.push(`- [${card.kind}/${card.status}] ${card.question}${noteSuffix}`);
        }
      }
    } catch {
      // Best-effort harvest.
    }
  }

  if (existingTables.has('closure_research_activity_messages')) {
    try {
      const messages = db
        .prepare(
          `SELECT scope, text, status, created_at_ms
           FROM closure_research_activity_messages
          WHERE activity_id = ?
          ORDER BY created_at_ms ASC`,
        )
        .all(activity.activity_id) as LegacyMessageRow[];
      if (messages.length > 0) {
        parts.push('', '## Author Notes', '');
        for (const msg of messages) {
          if (msg.text.trim()) {
            parts.push(`- (${msg.scope}/${msg.status}) ${msg.text.trim()}`);
          }
        }
      }
    } catch {
      // Best-effort harvest.
    }
  }

  return parts.join('\n').trim();
}

function backupPiDurableDatabase(projectDir: string, piDurablePath: string, nowMs: number): string {
  const backupDir = path.join(
    projectDir,
    WORKSPACE_DIRECTORY_NAME,
    'migration-backup',
    `research-v1-${nowMs}`,
  );
  mkdirSync(backupDir, { recursive: true });
  const backupDbPath = path.join(backupDir, 'pi-durable.sqlite');
  copyFileSync(piDurablePath, backupDbPath);
  for (const suffix of ['-wal', '-shm']) {
    const sidecar = `${piDurablePath}${suffix}`;
    if (existsSync(sidecar)) {
      copyFileSync(sidecar, `${backupDbPath}${suffix}`);
    }
  }
  const stat = statSync(backupDbPath);
  if (!stat.isFile() || stat.size <= 0) {
    throw new Error(`research-v1-migration-backup-invalid: ${backupDbPath}`);
  }
  return backupDbPath;
}

async function runMigrationLocked(
  resolvedProjectDir: string,
  nowMs: number,
  initializeInquirySchema: (projectDir: string) => void,
): Promise<ResearchV1MigrationResult> {
  const piDurablePath = path.join(
    resolvedProjectDir,
    WORKSPACE_DIRECTORY_NAME,
    'runtime',
    'pi-durable.sqlite',
  );
  if (!existsSync(piDurablePath)) {
    return { status: 'no-legacy-db', migratedCount: 0, droppedTables: [], convertedRunIds: [] };
  }

  let piDb: Database.Database | null = null;
  let inquiryDb: Database.Database | null = null;
  try {
    piDb = openManagedSqliteDatabase(piDurablePath, {
      synchronous: 'NORMAL',
      trackForShutdown: false,
    });
    const existingTables = getExistingTables(piDb);
    const presentV1Tables = LEGACY_RESEARCH_V1_TABLES.filter((t) => existingTables.has(t));

    if (presentV1Tables.length === 0) {
      if (!hasMigrationMarker(piDb, existingTables)) {
        recordMigrationMarker(piDb, nowMs, { migratedCount: 0, droppedCount: 0, backupPath: '' });
      }
      return {
        status: 'already-migrated',
        migratedCount: 0,
        droppedTables: [],
        convertedRunIds: [],
      };
    }

    // Flush WAL into main DB file before creating the pre-drop backup copy.
    try {
      piDb.pragma('wal_checkpoint(TRUNCATE)');
    } catch {
      // Best-effort checkpoint; backup still copies -wal/-shm sidecars.
    }
    const backupPath = backupPiDurableDatabase(resolvedProjectDir, piDurablePath, nowMs);

    const legacyActivities: LegacyActivityRow[] = existingTables.has('closure_research_activities')
      ? (piDb
          .prepare(
            `SELECT activity_id, project_path, title, goal, status, phase, failure_reason, created_at_ms, updated_at_ms
             FROM closure_research_activities
            ORDER BY created_at_ms ASC`,
          )
          .all() as LegacyActivityRow[])
      : [];

    const convertedRunIds: string[] = [];
    if (legacyActivities.length > 0) {
      initializeInquirySchema(resolvedProjectDir);
      const inquiryDbPath = resolveProjectSqlitePath(resolvedProjectDir);
      mkdirSync(path.dirname(inquiryDbPath), { recursive: true });
      inquiryDb = openManagedSqliteDatabase(inquiryDbPath, {
        synchronous: 'NORMAL',
        trackForShutdown: false,
      });

      const insertStmt = inquiryDb.prepare(`
        INSERT OR IGNORE INTO inquiry_runs (
          run_id, project_path, slug, mode, title, root_question, scenario_id,
          genre_preset, scale_preset, status, current_phase,
          dual_loop_round, active_sisters_count, unread_results, pending_author_decision_count,
          tokens_settled, unlimited_ceiling, soft_ceiling_tokens, lease_health,
          worldbuilding_coverage_json, artifact_dir_rel_path, config_json,
          narrative_report_markdown, audit_report_markdown, apply_plan_json,
          source_session_id, landing_execution_report_json,
          archived_at_ms, created_at_ms, updated_at_ms
        ) VALUES (
          @run_id, @project_path, @slug, 'research', @title, @root_question, NULL,
          'general', 'medium', @status, 'completed',
          0, 0, 0, 0,
          0, 1, NULL, 'healthy',
          NULL, @artifact_dir_rel_path, @config_json,
          @narrative_report_markdown, NULL, NULL,
          NULL, NULL,
          @archived_at_ms, @created_at_ms, @updated_at_ms
        )
      `);

      const migrateTx = inquiryDb.transaction(() => {
        for (const activity of legacyActivities) {
          const runId = buildMigratedV1RunId(activity.activity_id);
          const slug = sanitizeSlug(activity.activity_id);
          const narrative = buildArchivedNarrativeMarkdown(piDb!, existingTables, activity);
          const configJson = JSON.stringify({
            legacyV1: true,
            readOnlyArchive: true,
            originalActivityId: activity.activity_id,
            originalStatus: activity.status,
            originalPhase: activity.phase,
            convertedAtMs: nowMs,
            depth: 1,
            sisterParallel: 1,
            materialDocIds: [],
            budget: { unlimitedCeiling: true },
            roleModels: {},
          });
          insertStmt.run({
            run_id: runId,
            project_path: resolvedProjectDir,
            slug,
            title: activity.title || activity.activity_id,
            root_question: activity.goal || activity.title || activity.activity_id,
            status: mapLegacyStatusToInquiryStatus(activity.status),
            artifact_dir_rel_path: `${WORKSPACE_DIRECTORY_NAME}/inquiry/legacy-v1/${slug}`,
            config_json: configJson,
            narrative_report_markdown: narrative,
            archived_at_ms: activity.updated_at_ms || nowMs,
            created_at_ms: activity.created_at_ms || nowMs,
            updated_at_ms: activity.updated_at_ms || nowMs,
          });
          convertedRunIds.push(runId);
        }
      });
      migrateTx();

      // Verify every converted run is durably readable in inquiry.sqlite before dropping V1 tables.
      const verifyStmt = inquiryDb.prepare('SELECT 1 FROM inquiry_runs WHERE run_id = ? LIMIT 1');
      for (const runId of convertedRunIds) {
        if (!verifyStmt.get(runId)) {
          throw new Error(`research-v1-migration-verify-failed: missing ${runId}`);
        }
      }
      try {
        inquiryDb.pragma('wal_checkpoint(TRUNCATE)');
      } catch {
        // Best-effort checkpoint.
      }
    }

    const dropTx = piDb.transaction(() => {
      for (const table of presentV1Tables) {
        piDb!.exec(`DROP TABLE IF EXISTS "${table}"`);
      }
      recordMigrationMarker(piDb!, nowMs, {
        migratedCount: convertedRunIds.length,
        droppedCount: presentV1Tables.length,
        backupPath,
      });
    });
    dropTx();

    return {
      status: 'migrated',
      migratedCount: convertedRunIds.length,
      droppedTables: presentV1Tables,
      backupPath,
      convertedRunIds,
    };
  } finally {
    try {
      inquiryDb?.close();
    } catch {
      // Ignore close error.
    }
    try {
      piDb?.close();
    } catch {
      // Ignore close error.
    }
  }
}

/**
 * Backup-safe, idempotent convert-once migration that archives legacy V1 `researchActivity`
 * records from `<project>/.closure/runtime/pi-durable.sqlite` into read-only archived V20
 * `inquiry_runs` rows in `<project>/.closure/inquiry/inquiry.sqlite`, then drops the retired
 * V1 tables while preserving live `closure_research_author_*` and all other `closure_pi_*` tables.
 *
 * Hard invariants:
 * - NEVER writes in the `00000` showcase sandbox.
 * - NEVER called from pure-read `loadProject()`.
 * - Always runs serialized under `withProjectLock(projectDir, ...)`.
 */
export async function migrateLegacyResearchV1ToInquiry(
  projectDir: string,
  options: MigrateResearchV1Options,
): Promise<ResearchV1MigrationResult> {
  const resolvedProjectDir = path.resolve(projectDir);
  if (isSandboxDirectory(resolvedProjectDir, options)) {
    return { status: 'skipped-sandbox', migratedCount: 0, droppedTables: [], convertedRunIds: [] };
  }
  if (typeof options?.runWithProjectLock !== 'function') {
    throw new Error('migrateLegacyResearchV1ToInquiry requires options.runWithProjectLock');
  }
  if (typeof options?.initializeInquirySchema !== 'function') {
    throw new Error('migrateLegacyResearchV1ToInquiry requires options.initializeInquirySchema');
  }
  const nowMs = options.nowMs ? options.nowMs() : Date.now();
  return options.runWithProjectLock(resolvedProjectDir, () =>
    runMigrationLocked(resolvedProjectDir, nowMs, options.initializeInquirySchema),
  );
}
