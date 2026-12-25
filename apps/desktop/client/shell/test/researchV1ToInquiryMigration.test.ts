import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import { openManagedSqliteDatabase } from '@closure/storage-engine/db';
import {
  LEGACY_RESEARCH_V1_TABLES,
  RESEARCH_V1_MIGRATION_MARKER,
  SAFE_INQUIRY_RUN_ID_RE,
  buildMigratedV1RunId,
  migrateLegacyResearchV1ToInquiry,
} from '@closure/storage-engine/db/researchV1ToInquiryMigration';
import { DeepInquirySqliteStore } from '@closure/creative-domains/runtime/deepInquiry/sqliteStore';
import { getInquiryRunDetail, listInquiryRuns } from '../main/runtime/deepInquiry/inquiryGraphV20';
import { withProjectLock } from '@closure/storage-engine/fs/projectWriteLock';
import { createEmptyProjectDocument, saveProject } from '../main/sync';

function initializeInquirySchema(projectDir: string): void {
  const store = new DeepInquirySqliteStore(projectDir, { reconcileOrphansOnOpen: false });
  store.close();
}

const tempDirs: string[] = [];

function createTempProject(suffix = 'proj'): string {
  const dir = mkdtempSync(path.join(tmpdir(), `closure-v1-mig-${suffix}-`));
  tempDirs.push(dir);
  return dir;
}

function seedLegacyPiDurableDb(projectDir: string): string {
  const dbPath = path.join(projectDir, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite');
  mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = openManagedSqliteDatabase(dbPath, { trackForShutdown: false });
  try {
    db.exec(`
      CREATE TABLE closure_pi_admission_latch (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        latched INTEGER NOT NULL DEFAULT 0,
        reason TEXT,
        latched_at_ms INTEGER
      ) STRICT;
      INSERT INTO closure_pi_admission_latch (singleton, latched, reason, latched_at_ms) VALUES (1, 0, NULL, NULL);
      CREATE TABLE closure_pi_workbench_checkpoints (
        conversation_id TEXT NOT NULL,
        request_id TEXT NOT NULL,
        record_json TEXT NOT NULL,
        PRIMARY KEY (conversation_id, request_id)
      ) STRICT;
      CREATE TABLE closure_research_runs (
        research_run_id TEXT PRIMARY KEY,
        project_path TEXT NOT NULL
      );
      CREATE TABLE closure_research_activities (
        activity_id TEXT PRIMARY KEY,
        project_path TEXT NOT NULL,
        research_run_id TEXT NOT NULL,
        title TEXT NOT NULL,
        goal TEXT NOT NULL,
        status TEXT NOT NULL,
        phase TEXT NOT NULL,
        failure_reason TEXT,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );
      CREATE TABLE closure_research_activity_cards (
        activity_id TEXT NOT NULL,
        card_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        question TEXT NOT NULL,
        status TEXT NOT NULL,
        plan_order INTEGER NOT NULL,
        note TEXT,
        PRIMARY KEY (activity_id, card_id)
      );
      CREATE TABLE closure_research_activity_messages (
        message_id TEXT PRIMARY KEY,
        activity_id TEXT NOT NULL,
        scope TEXT NOT NULL,
        status TEXT NOT NULL,
        text TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL
      );
      CREATE TABLE closure_research_report_drafts (
        activity_id TEXT NOT NULL,
        section_id TEXT NOT NULL,
        draft_version INTEGER NOT NULL,
        content_md TEXT NOT NULL,
        PRIMARY KEY (activity_id, section_id, draft_version)
      );
      CREATE TABLE closure_research_domain_nodes (
        activity_id TEXT NOT NULL,
        node_id TEXT NOT NULL,
        PRIMARY KEY (activity_id, node_id)
      );
      CREATE TABLE closure_pi_enhanced_activity_inputs (
        goal_key TEXT PRIMARY KEY,
        activity_id TEXT NOT NULL,
        intake_json TEXT NOT NULL
      );
      -- Live V20/author tables that MUST be preserved intact:
      CREATE TABLE closure_research_author_proposals (
        project_path TEXT NOT NULL,
        proposal_id TEXT NOT NULL,
        version INTEGER NOT NULL,
        PRIMARY KEY (project_path, proposal_id, version)
      );
      CREATE TABLE closure_research_author_decisions (
        project_path TEXT NOT NULL,
        action_key TEXT NOT NULL,
        PRIMARY KEY (project_path, action_key)
      );
    `);

    db.prepare(
      `INSERT INTO closure_research_activities
       (activity_id, project_path, research_run_id, title, goal, status, phase, failure_reason, created_at_ms, updated_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'act-legacy-01',
      projectDir,
      'run-legacy-01',
      'Tang Dynasty Salt Trade',
      'Investigate salt monopoly logistics for Volume 2',
      'completed',
      'finalized',
      null,
      1_700_000_000_000,
      1_700_000_050_000,
    );
    db.prepare(
      `INSERT INTO closure_research_activities
       (activity_id, project_path, research_run_id, title, goal, status, phase, failure_reason, created_at_ms, updated_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'act:legacy/02 with spaces',
      projectDir,
      'run-legacy-02',
      'Broken Draft Run',
      'Explore court intrigue factions',
      'failed',
      'researching',
      'provider timeout',
      1_700_000_100_000,
      1_700_000_120_000,
    );
    db.prepare(
      `INSERT INTO closure_research_activity_cards (activity_id, card_id, kind, question, status, plan_order, note)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'act-legacy-01',
      'card-1',
      'research',
      'How were salt vouchers issued?',
      'completed',
      1,
      'Verified against Xin Tang Shu',
    );
    db.prepare(
      `INSERT INTO closure_research_activity_messages (message_id, activity_id, scope, status, text, created_at_ms)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      'msg-1',
      'act-legacy-01',
      'requirement',
      'responded',
      'Focus on Huainan circuit',
      1_700_000_010_000,
    );
    db.prepare(
      `INSERT INTO closure_research_report_drafts (activity_id, section_id, draft_version, content_md)
       VALUES (?, ?, ?, ?)`,
    ).run('act-legacy-01', 'overview', 2, 'Salt vouchers circulated as proto-bills of exchange.');
    db.prepare(
      `INSERT INTO closure_research_author_proposals (project_path, proposal_id, version) VALUES (?, ?, ?)`,
    ).run(projectDir, 'prop-live-1', 1);
    db.prepare(
      `INSERT INTO closure_research_author_decisions (project_path, action_key) VALUES (?, ?)`,
    ).run(projectDir, 'act-live-1');
  } finally {
    db.close();
  }
  return dbPath;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('migrateLegacyResearchV1ToInquiry', () => {
  it('backs up pi-durable.sqlite, converts V1 activities to archived V20 inquiry_runs readable via readonly listInquiryRuns/getInquiryRunDetail, drops V1 tables, preserves live author tables, and is idempotent', async () => {
    const projectDir = createTempProject('real');
    saveProject(projectDir, createEmptyProjectDocument('Legacy V1 Migration Test', 'novel'));
    const piDbPath = seedLegacyPiDurableDb(projectDir);

    const expectedRunId1 = buildMigratedV1RunId('act-legacy-01');
    const expectedRunId2 = buildMigratedV1RunId('act:legacy/02 with spaces');
    expect(expectedRunId1).toBe('v1-act-legacy-01');
    expect(expectedRunId2).toMatch(/^v1-act-legacy-02-with-spaces-[0-9a-f]{8}$/);

    const first = await migrateLegacyResearchV1ToInquiry(projectDir, {
      nowMs: () => 1_750_000_000_000,
      runWithProjectLock: withProjectLock,
      initializeInquirySchema,
    });

    expect(first.status).toBe('migrated');
    expect(first.migratedCount).toBe(2);
    expect(first.convertedRunIds).toEqual([expectedRunId1, expectedRunId2]);
    for (const id of first.convertedRunIds) {
      expect(SAFE_INQUIRY_RUN_ID_RE.test(id)).toBe(true);
      expect(id.includes(':')).toBe(false);
    }
    expect(first.droppedTables).toContain('closure_research_activities');
    expect(first.droppedTables).toContain('closure_research_activity_cards');
    expect(first.droppedTables).toContain('closure_pi_enhanced_activity_inputs');
    expect(first.backupPath).toBeTruthy();
    expect(existsSync(first.backupPath!)).toBe(true);

    // Verify backup contains original legacy V1 data intact.
    const backupDb = openManagedSqliteDatabase(first.backupPath!, {
      readonly: true,
      trackForShutdown: false,
    });
    try {
      const backupCount = backupDb
        .prepare('SELECT COUNT(*) AS n FROM closure_research_activities')
        .get() as { n: number };
      expect(backupCount.n).toBe(2);
    } finally {
      backupDb.close();
    }

    // Verify V1 tables were dropped while live author tables & migration marker survived.
    const piDb = openManagedSqliteDatabase(piDbPath, { readonly: true, trackForShutdown: false });
    try {
      const tables = new Set(
        (
          piDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
            name: string;
          }>
        ).map((r) => r.name),
      );
      for (const legacyTable of LEGACY_RESEARCH_V1_TABLES) {
        expect(tables.has(legacyTable)).toBe(false);
      }
      expect(tables.has('closure_research_author_proposals')).toBe(true);
      expect(tables.has('closure_research_author_decisions')).toBe(true);
      const liveProposals = piDb
        .prepare('SELECT COUNT(*) AS n FROM closure_research_author_proposals')
        .get() as { n: number };
      expect(liveProposals.n).toBe(1);
      const marker = piDb
        .prepare('SELECT migration_id FROM closure_pi_migrations WHERE migration_id = ?')
        .get(RESEARCH_V1_MIGRATION_MARKER) as { migration_id: string } | undefined;
      expect(marker?.migration_id).toBe(RESEARCH_V1_MIGRATION_MARKER);
    } finally {
      piDb.close();
    }

    // Verify FULL V22 inquiry.sqlite schema (user_version=22 + inquiry_cards etc.) AND readonly UI reads
    // BEFORE any write-mode DeepInquirySqliteStore open (regression guard for P0-1 & P0-2).
    const inquiryDbPath = path.join(
      projectDir,
      WORKSPACE_DIRECTORY_NAME,
      'inquiry',
      'inquiry.sqlite',
    );
    const rawInquiryDb = openManagedSqliteDatabase(inquiryDbPath, {
      readonly: true,
      trackForShutdown: false,
    });
    try {
      const userVersion = rawInquiryDb.pragma('user_version', { simple: true });
      expect(userVersion).toBe(22);
      const inquiryTables = new Set(
        (
          rawInquiryDb
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
            .all() as Array<{ name: string }>
        ).map((r) => r.name),
      );
      expect(inquiryTables.has('inquiry_runs')).toBe(true);
      expect(inquiryTables.has('inquiry_cards')).toBe(true);
      expect(inquiryTables.has('inquiry_nodes')).toBe(true);
      expect(inquiryTables.has('inquiry_edges')).toBe(true);
      expect(inquiryTables.has('reading_sessions')).toBe(true);
    } finally {
      rawInquiryDb.close();
    }

    const listed = listInquiryRuns({ projectPath: projectDir });
    expect(listed.ok).toBe(true);
    expect(listed.runs).toHaveLength(2);
    const run1 = listed.runs.find((r) => r.runId === expectedRunId1);
    const run2 = listed.runs.find((r) => r.runId === expectedRunId2);
    expect(run1).toBeDefined();
    expect(run1?.status).toBe('completed');
    expect(run1?.archivedAtMs).toBe(1_700_000_050_000);
    expect(run2).toBeDefined();
    expect(run2?.status).toBe('error');
    expect(run2?.archivedAtMs).toBe(1_700_000_120_000);

    const detail1 = getInquiryRunDetail({ projectPath: projectDir, runId: expectedRunId1 });
    expect(detail1.ok).toBe(true);
    expect(detail1.run?.runId).toBe(expectedRunId1);
    expect(detail1.narrativeReportMarkdown).toContain('Tang Dynasty Salt Trade');
    expect(detail1.narrativeReportMarkdown).toContain(
      'Salt vouchers circulated as proto-bills of exchange.',
    );
    expect(detail1.narrativeReportMarkdown).toContain('How were salt vouchers issued?');
    expect(detail1.narrativeReportMarkdown).toContain('Focus on Huainan circuit');

    const detail2 = getInquiryRunDetail({ projectPath: projectDir, runId: expectedRunId2 });
    expect(detail2.ok).toBe(true);
    expect(detail2.run?.runId).toBe(expectedRunId2);

    // Re-running migration is a strict idempotent no-op with zero duplicate rows or extra backups.
    const second = await migrateLegacyResearchV1ToInquiry(projectDir, {
      nowMs: () => 1_750_000_099_000,
      runWithProjectLock: withProjectLock,
      initializeInquirySchema,
    });
    expect(second.status).toBe('already-migrated');
    expect(second.migratedCount).toBe(0);
    expect(second.droppedTables).toEqual([]);
    expect(second.backupPath).toBeUndefined();
  });

  it('produces deterministic, collision-proof SAFE_INQUIRY_ID_RE-compliant run IDs for edge-case activity IDs', () => {
    const cases = [
      'act-legacy-01',
      'v1:colon:id',
      'nested/path/../traversal',
      '中文研究活动',
      'a'.repeat(200),
      '   ',
      '..',
    ];
    for (const raw of cases) {
      const id = buildMigratedV1RunId(raw);
      expect(SAFE_INQUIRY_RUN_ID_RE.test(id)).toBe(true);
      expect(id.length).toBeLessThanOrEqual(128);
      expect(id.includes(':')).toBe(false);
      expect(buildMigratedV1RunId(raw)).toBe(id);
    }
    // Distinct legacy IDs that sanitize to the same stem must never collide.
    expect(buildMigratedV1RunId('a:b')).not.toBe(buildMigratedV1RunId('a/b'));
    expect(buildMigratedV1RunId(`${'x'.repeat(150)}1`)).not.toBe(
      buildMigratedV1RunId(`${'x'.repeat(150)}2`),
    );
  });

  it('skips 00000 showcase sandbox with zero writes, zero backups, and zero inquiry.sqlite creation', async () => {
    const parent = createTempProject('sandbox-parent');
    const sandboxDir = path.join(parent, '00000');
    mkdirSync(sandboxDir, { recursive: true });
    seedLegacyPiDurableDb(sandboxDir);

    const res = await migrateLegacyResearchV1ToInquiry(sandboxDir, {
      runWithProjectLock: withProjectLock,
      initializeInquirySchema,
    });
    expect(res.status).toBe('skipped-sandbox');
    expect(res.migratedCount).toBe(0);
    expect(
      existsSync(path.join(sandboxDir, WORKSPACE_DIRECTORY_NAME, 'inquiry', 'inquiry.sqlite')),
    ).toBe(false);
    expect(existsSync(path.join(sandboxDir, WORKSPACE_DIRECTORY_NAME, 'migration-backup'))).toBe(
      false,
    );

    // Explicit projectId='00000' on arbitrary folder name also skips.
    const otherDir = createTempProject('explicit-sandbox');
    seedLegacyPiDurableDb(otherDir);
    const res2 = await migrateLegacyResearchV1ToInquiry(otherDir, {
      projectId: '00000',
      runWithProjectLock: withProjectLock,
      initializeInquirySchema,
    });
    expect(res2.status).toBe('skipped-sandbox');
    expect(
      existsSync(path.join(otherDir, WORKSPACE_DIRECTORY_NAME, 'inquiry', 'inquiry.sqlite')),
    ).toBe(false);
  });

  it('returns no-legacy-db without creating pi-durable.sqlite or inquiry.sqlite when absent', async () => {
    const emptyProject = createTempProject('empty');
    const res = await migrateLegacyResearchV1ToInquiry(emptyProject, {
      runWithProjectLock: withProjectLock,
      initializeInquirySchema,
    });
    expect(res.status).toBe('no-legacy-db');
    expect(
      existsSync(path.join(emptyProject, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite')),
    ).toBe(false);
    expect(
      existsSync(path.join(emptyProject, WORKSPACE_DIRECTORY_NAME, 'inquiry', 'inquiry.sqlite')),
    ).toBe(false);
  });
});
