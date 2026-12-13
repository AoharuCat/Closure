import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  BRANCH_JOURNAL_FILENAME,
  DEEP_INQUIRY_BRANCH_PREFIX,
  MAX_ACTIVE_BRANCH_WORKSPACES_PER_PROJECT,
  SHADOW_BRANCH_FORBIDDEN_TOOLS,
  SHADOW_BRANCH_FORBIDDEN_TOOL_SET,
  branchDryRunMergeReportSchema,
  branchJournalFileSchema,
  branchMergeSelectionSchema,
  deepInquiryBranchMetadataSchema,
  deepInquiryCreateInputSchema,
  deepInquiryDetailResultSchema,
  deepInquiryRunSummarySchema,
  deepInquiryStartToolInputSchema,
  isToolAllowedInShadowBranch,
  type BranchDryRunMergeReport,
  type DeepInquiryBranchMetadata,
  type DeepInquiryRunSummary,
} from '@closure/shared-contracts';
import { openManagedSqliteDatabase } from '../main/db';
import {
  INQUIRY_RUNS_V22_BRANCH_COLUMNS,
  ensureInquiryRunsV22BranchColumns,
  hasInquiryRunsV22BranchColumns,
} from '../main/runtime/deepInquiry/branchRunStoreHelpers';
import {
  INQUIRY_DB_USER_VERSION,
  closeAllDeepInquiryStores,
  getDeepInquiryStore,
  hasInquiryDbOnDisk,
  resolveInquiryDbPath,
  withExistingDeepInquiryStoreReadonly,
  type StoredInquiryRunConfig,
} from '../main/runtime/deepInquiry/sqliteStore';

const tempDirs: string[] = [];

function createTempProjectDir(prefix = 'closure-w20a-'): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeBaseSummary(
  projectPath: string,
  runId: string,
  extra?: Partial<DeepInquiryRunSummary>,
): DeepInquiryRunSummary {
  const now = 1_765_000_000_000;
  return {
    runId,
    projectPath,
    slug: `20261205-${runId}`,
    mode: 'research',
    title: `Inquiry ${runId}`,
    rootQuestion: 'How should the northern faction react to the eclipse?',
    genrePreset: 'worldbuilding-progressive',
    scalePreset: 'standard',
    status: 'running',
    currentPhase: 'cards',
    dualLoopRound: 1,
    activeSistersCount: 2,
    unreadResults: 0,
    pendingAuthorDecisionCount: 0,
    tokensSettled: 1200,
    unlimitedCeiling: true,
    leaseHealth: 'healthy',
    artifactDirRelPath: `research/20261205-${runId}`,
    createdAtMs: now,
    updatedAtMs: now,
    ...extra,
  };
}

function makeBaseConfig(extra?: Partial<StoredInquiryRunConfig>): StoredInquiryRunConfig {
  return {
    depth: 5,
    sisterParallel: 3,
    materialDocIds: [],
    budget: { unlimitedCeiling: true },
    roleModels: {},
    ...extra,
  };
}

function makeSampleDryRunReport(runId: string): BranchDryRunMergeReport {
  return {
    runId,
    branchName: `${DEEP_INQUIRY_BRANCH_PREFIX}${runId}`,
    baseCommitOid: 'a'.repeat(40),
    mainHeadOid: 'b'.repeat(40),
    branchHeadOid: 'c'.repeat(40),
    status: 'conflict',
    canDirectMerge: false,
    changedFiles: [
      {
        filePath: 'project.yaml',
        status: 'modified',
        domain: 'outline_v2',
        addedLines: 14,
        removedLines: 3,
        previewUnifiedDiff: '@@ -1,3 +1,5 @@\n+phase: eclipse',
      },
    ],
    domainChanges: [
      {
        domain: 'outline_v2',
        added: 1,
        modified: 1,
        deleted: 0,
        entityIds: ['phase-eclipse'],
        summary: 'Added eclipse phase and updated act 2 turning point',
      },
    ],
    journalOpCount: 2,
    journalOpsSummary: [
      { opId: 'op-1', kind: 'world_table_mutate', summary: 'Updated northern garrison readiness' },
      {
        opId: 'op-2',
        kind: 'hindsight_retain_project',
        summary: 'Retained treaty constraint',
        ratingTrack: 'all_ages',
      },
    ],
    conflicts: [
      {
        id: 'conflict-1',
        filePath: 'project.yaml',
        domain: 'asset_cards',
        entityId: 'char-lin',
        fieldPath: 'asset_cards.char-lin.motivation',
        reason: 'locked_field_protected',
        baseSummary: 'Protect the border',
        mainSummary: 'Protect the border (author locked)',
        branchSummary: 'Defect to the capital',
        recommendedResolution: 'keep_main',
        locked: true,
      },
    ],
    lockedConflictCount: 1,
    generatedAt: '2026-12-05T07:30:00.000Z',
  };
}

afterEach(() => {
  closeAllDeepInquiryStores();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('Wave 20A shared contracts (deepInquiryBranch + deepInquiry additive)', () => {
  it('exports pinned constants and blocks every required forbidden shadow-branch tool', () => {
    expect(BRANCH_JOURNAL_FILENAME).toBe('.closure-branch-journal.json');
    expect(DEEP_INQUIRY_BRANCH_PREFIX).toBe('di/');
    expect(MAX_ACTIVE_BRANCH_WORKSPACES_PER_PROJECT).toBe(3);

    const requiredForbidden = [
      'write_chapter',
      'chapter_write',
      'rewrite_passage',
      'run_audit_rescue',
      'start_batch',
      'batch_status',
      'end_batch',
      'draw_variants',
      'ask_author',
      'present_result',
      'end_methodology',
      'workbench_request_execution',
      'workbench_write_draft',
      'request_style_input',
      'set_participation_gear',
      'studio_prompt_edit',
      'propose_visual_generation',
      'propose_safe_delete',
      'propose_chapter_rollback',
      'propose_git_restore',
      'git_commit',
      'git_create_checkpoint',
      'safe_entity_rename',
      'save_craft_doc',
      'author_profile_update',
      'promote_research_cache',
      'media_transcribe',
      'video_fetch_evidence',
      'generate_image',
      'edit_image',
      'deep_inquiry_start',
      'deep_inquiry_read',
      'deep_inquiry_apply',
      'deep_inquiry_steer',
      'deep_inquiry_plan_change',
      'deep_inquiry_decide',
      'deep_inquiry_control',
      'deep_inquiry_merge',
      'deep_inquiry_discard_branch',
      'card_board_dispatch',
      'card_board_consult',
      'spawn_agent',
      'spawn_agent_bg',
      'bg_tasks_status',
      'bg_task_result',
      'bg_task_cancel',
      'bg_task_resume',
      'dispatch_researcher',
      'dispatch_story_planner',
      'dispatch_episode_planner',
      'dispatch_council_member',
      'workbench_plan_discussion',
      'dispatch_style_analyzer',
      'request_deep_research',
      'consult_plot_council',
    ];
    for (const tool of requiredForbidden) {
      expect(SHADOW_BRANCH_FORBIDDEN_TOOLS).toContain(tool);
      expect(SHADOW_BRANCH_FORBIDDEN_TOOL_SET.has(tool)).toBe(true);
      expect(isToolAllowedInShadowBranch(tool)).toBe(false);
    }
    expect(isToolAllowedInShadowBranch('')).toBe(false);
    expect(isToolAllowedInShadowBranch('   ')).toBe(false);

    for (const allowed of [
      'recall_story',
      'read_chapters',
      'inspect_world',
      'inspect_plot',
      'inspect_atlas',
      'search_craft',
      'update_outline_v2',
      'write_setting_md',
      'screenwriting_blueprint_commit',
    ]) {
      expect(isToolAllowedInShadowBranch(allowed)).toBe(true);
    }
  });

  it('validates journal, dry-run report, merge selection, branch metadata, and additive deepInquiry schemas', () => {
    const journal = branchJournalFileSchema.parse({
      version: 1,
      runId: 'run-j1',
      branchName: 'di/run-j1',
      baseCommitOid: '1'.repeat(40),
      ops: [
        {
          opId: 'op-1',
          kind: 'hindsight_retain_project',
          createdAt: '2026-12-05T07:20:00.000Z',
          payload: { content: 'Keep imperial calendar lunar' },
          ratingTrack: 'all_ages',
          summary: 'Lunar canon',
        },
        {
          opId: 'op-2',
          kind: 'global_proposal_note',
          createdAt: '2026-12-05T07:21:00.000Z',
          payload: { note: 'Author prefers tight POV' },
        },
      ],
    });
    expect(journal.ops).toHaveLength(2);

    const report = branchDryRunMergeReportSchema.parse(makeSampleDryRunReport('run-j1'));
    expect(report.lockedConflictCount).toBe(1);

    const selection = branchMergeSelectionSchema.parse({
      includeDomains: ['outline_v2', 'asset_cards'],
      excludeFiles: ['research/scratch.md'],
      resolutions: [
        { conflictId: 'conflict-1', action: 'custom_value', customValue: 'Secret border pact' },
      ],
      allowLockedOverride: false,
      includeJournalOps: true,
    });
    expect(selection.resolutions?.[0]?.action).toBe('custom_value');

    const branchMetadata = deepInquiryBranchMetadataSchema.parse({
      workspaceMode: 'branch_workspace',
      branchName: 'di/run-j1',
      baseCommitOid: 'a'.repeat(40),
      headCommitOid: 'c'.repeat(40),
      shadowWorkspacePath: 'C:/tmp/inquiry-workspaces/proj/run-j1',
      mergeStatus: 'ready_conflict',
      commitCount: 3,
      journalOpCount: 2,
      lastDryRunAt: report.generatedAt,
      mergeReport: report,
    });

    expect(
      deepInquiryCreateInputSchema.parse({
        projectPath: 'C:/tmp/project',
        rootQuestion: 'Design siege logistics',
        workspaceMode: 'branch_workspace',
      }).workspaceMode,
    ).toBe('branch_workspace');

    expect(
      deepInquiryStartToolInputSchema.parse({
        rootQuestion: 'Design siege logistics',
        workspaceMode: 'readonly_research',
      }).workspaceMode,
    ).toBe('readonly_research');

    const summary = deepInquiryRunSummarySchema.parse(
      makeBaseSummary('C:/tmp/project', 'run-j1', { branchMetadata }),
    );
    expect(summary.branchMetadata?.branchName).toBe('di/run-j1');

    const detail = deepInquiryDetailResultSchema.parse({
      ok: true,
      run: summary,
      nodes: [],
      edges: [],
      cards: [],
      contradictions: [],
      divergenceOptions: [],
      consultations: [],
      steerReceipts: [],
      sources: [],
      branchMetadata,
    });
    expect(detail.branchMetadata?.mergeStatus).toBe('ready_conflict');
  });
});

describe('Wave 20A inquiry.sqlite v21 -> v22 migration, readonly safety, and branch metadata CRUD', () => {
  it('upgrades a real v21 database to v22 idempotently while keeping unmigrated readonly access pure', () => {
    const projectDir = createTempProjectDir('closure-w20a-v21-');
    const dbPath = resolveInquiryDbPath(projectDir);
    mkdirSync(path.dirname(dbPath), { recursive: true });

    const legacyDb = openManagedSqliteDatabase(dbPath, { trackForShutdown: false });
    try {
      legacyDb.exec(`
        CREATE TABLE inquiry_runs (
          run_id TEXT PRIMARY KEY, project_path TEXT NOT NULL, slug TEXT NOT NULL, mode TEXT NOT NULL,
          title TEXT NOT NULL, root_question TEXT NOT NULL, scenario_id TEXT, genre_preset TEXT NOT NULL,
          scale_preset TEXT NOT NULL, status TEXT NOT NULL, current_phase TEXT NOT NULL,
          dual_loop_round INTEGER NOT NULL DEFAULT 0, active_sisters_count INTEGER NOT NULL DEFAULT 0,
          unread_results INTEGER NOT NULL DEFAULT 0, pending_author_decision_count INTEGER NOT NULL DEFAULT 0,
          tokens_settled INTEGER NOT NULL DEFAULT 0, unlimited_ceiling INTEGER NOT NULL DEFAULT 1,
          soft_ceiling_tokens INTEGER, lease_health TEXT NOT NULL DEFAULT 'healthy',
          worldbuilding_coverage_json TEXT, artifact_dir_rel_path TEXT NOT NULL,
          config_json TEXT NOT NULL DEFAULT '{}', narrative_report_markdown TEXT,
          audit_report_markdown TEXT, apply_plan_json TEXT, source_session_id TEXT,
          landing_execution_report_json TEXT, archived_at_ms INTEGER, runtime_limits_json TEXT,
          user_instructions_json TEXT, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL
        );
        CREATE TABLE inquiry_cards (
          card_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, node_id TEXT NOT NULL,
          sister_id TEXT NOT NULL, sister_persona TEXT NOT NULL, question TEXT NOT NULL,
          status TEXT NOT NULL, ally_provider TEXT, streaming_text TEXT,
          tool_trace_json TEXT NOT NULL DEFAULT '[]', delivery_rel_path TEXT,
          delivery_sha256 TEXT, delivery_bytes INTEGER, summary_excerpt TEXT,
          error_reason TEXT, retry_state_json TEXT, ordinal INTEGER NOT NULL DEFAULT 0,
          updated_at_ms INTEGER NOT NULL
        );
        INSERT INTO inquiry_runs (
          run_id, project_path, slug, mode, title, root_question, genre_preset, scale_preset,
          status, current_phase, artifact_dir_rel_path, config_json, created_at_ms, updated_at_ms
        ) VALUES (
          'legacy-v21-run', '${projectDir.replace(/'/g, "''")}', '20261201-legacy', 'research',
          'Legacy v21 Run', 'Old question', 'auto', 'standard', 'completed', 'report',
          'research/20261201-legacy', '{}', 1764000000000, 1764000001000
        );
      `);
      legacyDb.pragma('user_version = 21');
      expect(hasInquiryRunsV22BranchColumns(legacyDb)).toBe(false);
    } finally {
      legacyDb.close();
    }

    const preMigration = withExistingDeepInquiryStoreReadonly(
      projectDir,
      (store) => ({
        version: store.getUserVersion(),
        runs: store.listRuns(),
        branchMeta: store.getRunBranchMetadata('legacy-v21-run'),
        activeBranches: store.listActiveBranchRuns(),
        activeCount: store.countActiveBranchRuns(),
        byBranch: store.findRunByBranchName('di/legacy-v21-run'),
      }),
      null,
    );
    expect(preMigration).toMatchObject({
      version: 21,
      branchMeta: undefined,
      activeBranches: [],
      activeCount: 0,
      byBranch: undefined,
    });
    expect(preMigration!.runs).toHaveLength(1);
    expect(preMigration!.runs[0]?.branchMetadata).toBeUndefined();

    expect(INQUIRY_DB_USER_VERSION).toBe(22);
    const store = getDeepInquiryStore(projectDir, { reconcileOrphansOnOpen: false });
    expect(store.getUserVersion()).toBe(22);
    expect(store.getRunSummary('legacy-v21-run')?.title).toBe('Legacy v21 Run');
    expect(store.getRunSummary('legacy-v21-run')?.branchMetadata).toBeUndefined();

    const inspectDb = openManagedSqliteDatabase(dbPath, {
      readonly: true,
      fileMustExist: true,
      trackForShutdown: false,
    });
    try {
      const colNames = new Set(
        (inspectDb.prepare('PRAGMA table_info(inquiry_runs)').all() as Array<{ name: string }>).map(
          (c) => c.name,
        ),
      );
      for (const col of INQUIRY_RUNS_V22_BRANCH_COLUMNS) expect(colNames.has(col.name)).toBe(true);
      const idx = inspectDb
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_inquiry_runs_branch_status'",
        )
        .get() as { name?: string } | undefined;
      expect(idx?.name).toBe('idx_inquiry_runs_branch_status');
    } finally {
      inspectDb.close();
    }

    closeAllDeepInquiryStores();
    const reopened = getDeepInquiryStore(projectDir, { reconcileOrphansOnOpen: false });
    expect(reopened.getUserVersion()).toBe(22);
    expect(reopened.getRunSummary('legacy-v21-run')?.title).toBe('Legacy v21 Run');
    closeAllDeepInquiryStores();

    const rawDb = openManagedSqliteDatabase(dbPath, { trackForShutdown: false });
    try {
      expect(() => ensureInquiryRunsV22BranchColumns(rawDb)).not.toThrow();
      expect(hasInquiryRunsV22BranchColumns(rawDb)).toBe(true);
    } finally {
      rawDb.close();
    }
  });

  it('enforces zero lazy DB creation on readonly access and blocks writes on 00000 sandbox', () => {
    const cleanDir = createTempProjectDir('closure-w20a-clean-');
    expect(hasInquiryDbOnDisk(cleanDir)).toBe(false);

    const roResult = withExistingDeepInquiryStoreReadonly(
      cleanDir,
      (store) => ({
        runs: store.listRuns(),
        active: store.listActiveBranchRuns(),
        count: store.countActiveBranchRuns(),
      }),
      { runs: [], active: [], count: 0 },
    );
    expect(roResult).toEqual({ runs: [], active: [], count: 0 });
    expect(hasInquiryDbOnDisk(cleanDir)).toBe(false);
    expect(existsSync(path.join(cleanDir, '.closure', 'inquiry'))).toBe(false);

    const sandboxRoot = createTempProjectDir('closure-w20a-sandbox-');
    const showcaseDir = path.join(sandboxRoot, 'showcase-sandbox', 'magical-girl-rice-shower');
    mkdirSync(showcaseDir, { recursive: true });
    writeFileSync(
      path.join(showcaseDir, 'project.yaml'),
      'meta:\n  id: "00000"\n  title: Showcase\n',
      'utf8',
    );
    expect(() => getDeepInquiryStore(showcaseDir)).toThrow(/showcase-sandbox-readonly/i);
    expect(hasInquiryDbOnDisk(showcaseDir)).toBe(false);
    expect(
      withExistingDeepInquiryStoreReadonly(showcaseDir, (s) => s.countActiveBranchRuns(), -1),
    ).toBe(-1);
    expect(hasInquiryDbOnDisk(showcaseDir)).toBe(false);
  });

  it('round-trips full branch metadata lifecycle, active queries, partial patches, and corrupt report resilience', () => {
    const projectDir = createTempProjectDir('closure-w20a-crud-');
    const store = getDeepInquiryStore(projectDir, { reconcileOrphansOnOpen: false });

    const initialMeta: DeepInquiryBranchMetadata = {
      workspaceMode: 'branch_workspace',
      branchName: 'di/run-alpha',
      baseCommitOid: '1'.repeat(40),
      headCommitOid: '2'.repeat(40),
      shadowWorkspacePath: path.join(projectDir, 'shadow', 'run-alpha'),
      mergeStatus: 'active',
      commitCount: 2,
      journalOpCount: 1,
    };

    expect(
      store.insertRun({
        summary: makeBaseSummary(projectDir, 'run-alpha', { branchMetadata: initialMeta }),
        config: makeBaseConfig({ workspaceMode: 'branch_workspace' }),
      }).branchMetadata,
    ).toEqual(initialMeta);

    expect(
      store.insertRun({
        summary: makeBaseSummary(projectDir, 'run-beta'),
        config: makeBaseConfig({ workspaceMode: 'branch_workspace' }),
      }).branchMetadata,
    ).toEqual({
      workspaceMode: 'branch_workspace',
      mergeStatus: 'active',
      commitCount: 0,
      journalOpCount: 0,
    });

    store.insertRun({
      summary: makeBaseSummary(projectDir, 'run-readonly'),
      config: makeBaseConfig({ workspaceMode: 'readonly_research' }),
    });

    expect(store.countActiveBranchRuns()).toBe(2);
    expect(
      store
        .listActiveBranchRuns()
        .map((r) => r.runId)
        .sort(),
    ).toEqual(['run-alpha', 'run-beta']);
    expect(store.findRunByBranchName('di/run-alpha')?.runId).toBe('run-alpha');

    const report = makeSampleDryRunReport('run-alpha');
    expect(
      store.updateRunBranchMetadata('run-alpha', {
        headCommitOid: report.branchHeadOid,
        mergeStatus: 'ready_conflict',
        commitCount: 4,
        journalOpCount: 2,
        lastDryRunAt: report.generatedAt,
        mergeReport: report,
      }),
    ).toEqual({
      workspaceMode: 'branch_workspace',
      branchName: 'di/run-alpha',
      baseCommitOid: '1'.repeat(40),
      headCommitOid: report.branchHeadOid,
      shadowWorkspacePath: path.join(projectDir, 'shadow', 'run-alpha'),
      mergeStatus: 'ready_conflict',
      commitCount: 4,
      journalOpCount: 2,
      lastDryRunAt: report.generatedAt,
      mergeReport: report,
    });

    const afterMerge = store.updateRunBranchMetadata('run-alpha', {
      mergeStatus: 'merged',
      mergeCommitOid: 'd'.repeat(40),
      preMergeSnapshotOid: 'e'.repeat(40),
      shadowWorkspacePath: null,
      mergeReport: null,
    });
    expect(afterMerge).toMatchObject({
      mergeStatus: 'merged',
      mergeCommitOid: 'd'.repeat(40),
      preMergeSnapshotOid: 'e'.repeat(40),
    });
    expect(afterMerge?.shadowWorkspacePath).toBeUndefined();
    expect(afterMerge?.mergeReport).toBeUndefined();
    expect(store.countActiveBranchRuns()).toBe(1);

    const updatedBeta = store.updateRun('run-beta', {
      status: 'stopped',
      branchMetadata: { mergeStatus: 'discarded', shadowWorkspacePath: null },
    });
    expect(updatedBeta?.status).toBe('stopped');
    expect(updatedBeta?.branchMetadata?.mergeStatus).toBe('discarded');
    expect(store.countActiveBranchRuns()).toBe(0);

    closeAllDeepInquiryStores();
    expect(() =>
      withExistingDeepInquiryStoreReadonly(
        projectDir,
        (roStore) => {
          roStore.updateRunBranchMetadata('run-alpha', { mergeStatus: 'failed' });
          return true;
        },
        false,
      ),
    ).toThrow(/deep-inquiry-store-readonly/i);

    const rawDb = openManagedSqliteDatabase(resolveInquiryDbPath(projectDir), {
      trackForShutdown: false,
    });
    try {
      rawDb
        .prepare(
          "UPDATE inquiry_runs SET merge_report_json = '{not-valid-json' WHERE run_id = 'run-alpha'",
        )
        .run();
    } finally {
      rawDb.close();
    }

    const resilientRead = withExistingDeepInquiryStoreReadonly(
      projectDir,
      (roStore) => roStore.getRunSummary('run-alpha'),
      undefined,
    );
    expect(resilientRead?.branchMetadata?.mergeStatus).toBe('merged');
    expect(resilientRead?.branchMetadata?.mergeReport).toBeUndefined();
  });
});
