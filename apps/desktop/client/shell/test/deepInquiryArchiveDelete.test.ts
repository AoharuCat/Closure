import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  deepInquiryControlInputSchema,
  deepInquiryRunSummarySchema,
  deepInquiryStreamEventSchema,
  WORKSPACE_DIRECTORY_NAME,
  type DeepInquiryRunSummary,
  type DeepInquiryStreamEvent,
} from '@closure/shared-contracts';

vi.mock('electron', () => ({
  app: { getPath: () => tmpdir(), isPackaged: false },
  ipcMain: { handle: vi.fn(), removeHandler: vi.fn(), on: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] },
}));

import { openManagedSqliteDatabase } from '@closure/storage-engine/db';
import { deleteDeepInquiryRun } from '../main/ipc/deepInquiryIpc';
import { getProjectsRoot, initProjectsRoot } from '@closure/shell-core/core/pathGuard';
import { subscribeDeepInquiryEvents } from '@closure/creative-domains/runtime/deepInquiry/eventBus';
import {
  controlInquiryRun,
  getInquiryRunDetail,
  listInquiryRuns,
} from '../main/runtime/deepInquiry/inquiryGraphV20';
import {
  closeAllDeepInquiryStores,
  closeDeepInquiryStoreForProject,
  getDeepInquiryStore,
  resolveInquiryDbPath,
  type StoredInquiryRunConfig,
} from '@closure/creative-domains/runtime/deepInquiry/sqliteStore';

const DEFAULT_CONFIG: StoredInquiryRunConfig = {
  depth: 2,
  sisterParallel: 2,
  materialDocIds: [],
  budget: { unlimitedCeiling: true },
  roleModels: {},
};

function makeRunSummary(
  projectPath: string,
  runId: string,
  overrides: Partial<DeepInquiryRunSummary> = {},
): DeepInquiryRunSummary {
  const now = Date.now();
  return {
    runId,
    projectPath: path.resolve(projectPath),
    slug: `slug-${runId}`,
    mode: 'research',
    title: `推演 ${runId}`,
    rootQuestion: `核心问题 ${runId}`,
    genrePreset: 'worldbuilding-progressive',
    scalePreset: 'standard',
    status: 'completed',
    currentPhase: 'report',
    dualLoopRound: 1,
    activeSistersCount: 0,
    unreadResults: 0,
    pendingAuthorDecisionCount: 0,
    tokensSettled: 1200,
    unlimitedCeiling: true,
    leaseHealth: 'healthy',
    artifactDirRelPath: `research/slug-${runId}`,
    createdAtMs: now - 5_000,
    updatedAtMs: now - 1_000,
    ...overrides,
  };
}

function seedRunWithNodeAndCards(
  projectDir: string,
  runId: string,
  overrides: Partial<DeepInquiryRunSummary> = {},
  cardStatuses: Array<'completed' | 'running'> = ['completed'],
): DeepInquiryRunSummary {
  const store = getDeepInquiryStore(projectDir);
  const summary = store.insertRun({
    summary: makeRunSummary(projectDir, runId, overrides),
    config: DEFAULT_CONFIG,
  });
  const now = Date.now();
  store.upsertNode(
    {
      nodeId: `${runId}-node-1`,
      runId,
      kind: 'card_pack',
      depth: 1,
      status: overrides.status === 'running' ? 'running' : 'completed',
      title: '世界观考据',
      question: '核心世界观设定？',
      coveredByCardIds: cardStatuses.map((_, idx) => `${runId}-card-${idx + 1}`),
      updatedAtMs: now,
    },
    1,
  );
  cardStatuses.forEach((st, idx) => {
    store.upsertCard(
      {
        cardId: `${runId}-card-${idx + 1}`,
        runId,
        nodeId: `${runId}-node-1`,
        sisterId: `sister-${idx + 1}`,
        sisterPersona: '考据员',
        question: `子问题 ${idx + 1}`,
        status: st,
        toolTraceSummary: [],
        summaryExcerpt: st === 'completed' ? '已完成成果摘要' : undefined,
        updatedAtMs: now,
      },
      idx + 1,
    );
  });
  return summary;
}

describe('Deep Inquiry archive / unarchive / delete backend', () => {
  let sandboxTempRoot: string;
  let originalProjectsRoot: string;
  const createdProjects: string[] = [];

  function createProjectDir(name: string): string {
    const dir = path.join(getProjectsRoot(), name);
    mkdirSync(dir, { recursive: true });
    createdProjects.push(dir);
    return dir;
  }

  beforeAll(() => {
    originalProjectsRoot = getProjectsRoot();
    sandboxTempRoot = mkdtempSync(path.join(tmpdir(), 'closure-di-archive-'));
    initProjectsRoot(sandboxTempRoot);
  });

  afterEach(() => {
    closeAllDeepInquiryStores();
    for (const dir of createdProjects.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  afterAll(() => {
    closeAllDeepInquiryStores();
    initProjectsRoot(path.dirname(originalProjectsRoot));
    rmSync(sandboxTempRoot, { recursive: true, force: true });
  });

  it('accepts archive/unarchive actions and archivedAtMs in shared contracts', () => {
    const parsedArchive = deepInquiryControlInputSchema.parse({
      projectPath: 'C:/tmp/proj',
      runId: 'run-1',
      action: 'archive',
    });
    const parsedUnarchive = deepInquiryControlInputSchema.parse({
      projectPath: 'C:/tmp/proj',
      runId: 'run-1',
      action: 'unarchive',
    });
    expect(parsedArchive.action).toBe('archive');
    expect(parsedUnarchive.action).toBe('unarchive');

    const summary = makeRunSummary('C:/tmp/proj', 'run-1', { archivedAtMs: 1_730_000_000_000 });
    expect(deepInquiryRunSummarySchema.parse(summary).archivedAtMs).toBe(1_730_000_000_000);
  });

  it('migrates legacy inquiry.sqlite without archived_at_ms column idempotently', async () => {
    const projectDir = createProjectDir('legacy-migration');
    const dbPath = resolveInquiryDbPath(projectDir);
    mkdirSync(path.dirname(dbPath), { recursive: true });

    // Create a legacy inquiry_runs table intentionally missing archived_at_ms
    const legacyDb = openManagedSqliteDatabase(dbPath);
    legacyDb.exec(`
      CREATE TABLE inquiry_runs (
        run_id TEXT PRIMARY KEY,
        project_path TEXT NOT NULL,
        slug TEXT NOT NULL,
        mode TEXT NOT NULL,
        title TEXT NOT NULL,
        root_question TEXT NOT NULL,
        scenario_id TEXT,
        genre_preset TEXT NOT NULL,
        scale_preset TEXT NOT NULL,
        status TEXT NOT NULL,
        current_phase TEXT NOT NULL,
        dual_loop_round INTEGER NOT NULL DEFAULT 0,
        active_sisters_count INTEGER NOT NULL DEFAULT 0,
        unread_results INTEGER NOT NULL DEFAULT 0,
        pending_author_decision_count INTEGER NOT NULL DEFAULT 0,
        tokens_settled INTEGER NOT NULL DEFAULT 0,
        unlimited_ceiling INTEGER NOT NULL DEFAULT 1,
        soft_ceiling_tokens INTEGER,
        lease_health TEXT NOT NULL DEFAULT 'healthy',
        worldbuilding_coverage_json TEXT,
        artifact_dir_rel_path TEXT NOT NULL,
        config_json TEXT NOT NULL DEFAULT '{}',
        narrative_report_markdown TEXT,
        audit_report_markdown TEXT,
        apply_plan_json TEXT,
        source_session_id TEXT,
        landing_execution_report_json TEXT,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );
    `);
    legacyDb
      .prepare(
        `INSERT INTO inquiry_runs (
          run_id, project_path, slug, mode, title, root_question,
          genre_preset, scale_preset, status, current_phase,
          artifact_dir_rel_path, config_json, created_at_ms, updated_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        'legacy-run-1',
        path.resolve(projectDir),
        'legacy-slug',
        'research',
        '老项目推演',
        '老问题',
        'worldbuilding-progressive',
        'standard',
        'completed',
        'report',
        'research/legacy-slug',
        JSON.stringify(DEFAULT_CONFIG),
        1_700_000_000_000,
        1_700_000_010_000,
      );
    legacyDb.close();

    // Open store -> bootstrap must idempotently add archived_at_ms
    const store = getDeepInquiryStore(projectDir);
    const loaded = store.getRunSummary('legacy-run-1');
    expect(loaded).toBeDefined();
    expect(loaded?.archivedAtMs).toBeUndefined();

    // Archive and unarchive the migrated row
    const archived = await controlInquiryRun({
      projectPath: projectDir,
      runId: 'legacy-run-1',
      action: 'archive',
    });
    expect(archived.ok).toBe(true);
    expect(archived.run?.archivedAtMs).toBeGreaterThan(0);

    // Re-open store to verify column persistence and idempotent bootstrap
    closeDeepInquiryStoreForProject(projectDir);
    const reopened = getDeepInquiryStore(projectDir);
    const persisted = reopened.getRunSummary('legacy-run-1');
    expect(persisted?.archivedAtMs).toBe(archived.run?.archivedAtMs);

    const checkDb = openManagedSqliteDatabase(dbPath, { readonly: true });
    try {
      const cols = checkDb.prepare('PRAGMA table_info(inquiry_runs)').all() as Array<{
        name: string;
      }>;
      expect(cols.some((c) => c.name === 'archived_at_ms')).toBe(true);
    } finally {
      checkDb.close();
    }
  });

  it('archives completed and running/pending runs safely and exposes archivedAtMs in list', async () => {
    const projectDir = createProjectDir('archive-runs');
    seedRunWithNodeAndCards(projectDir, 'run-completed', { status: 'completed' }, ['completed']);
    getDeepInquiryStore(projectDir).updateRun('run-completed', {
      narrativeReportMarkdown: '# 故事圣经报告',
    });
    seedRunWithNodeAndCards(
      projectDir,
      'run-running',
      { status: 'running', activeSistersCount: 2 },
      ['completed', 'running'],
    );
    seedRunWithNodeAndCards(projectDir, 'run-pending', { status: 'pending' }, ['running']);

    const events: DeepInquiryStreamEvent[] = [];
    const unsub = subscribeDeepInquiryEvents((ev) => events.push(ev));
    try {
      // 1. Archive a completed run
      const resCompleted = await controlInquiryRun({
        projectPath: projectDir,
        runId: 'run-completed',
        action: 'archive',
      });
      expect(resCompleted.ok).toBe(true);
      expect(resCompleted.run?.archivedAtMs).toBeGreaterThan(0);
      expect(resCompleted.run?.status).toBe('completed');
      const detailCompleted = getInquiryRunDetail({
        projectPath: projectDir,
        runId: 'run-completed',
      });
      expect(detailCompleted.narrativeReportMarkdown).toBe('# 故事圣经报告');
      expect(detailCompleted.cards).toHaveLength(1);

      // 2. Archive a running run -> stops safely, preserves completed card, interrupts running card
      const resRunning = await controlInquiryRun({
        projectPath: projectDir,
        runId: 'run-running',
        action: 'archive',
      });
      expect(resRunning.ok).toBe(true);
      expect(resRunning.run?.archivedAtMs).toBeGreaterThan(0);
      expect(resRunning.run?.status).not.toBe('running');
      expect(resRunning.run?.status).not.toBe('pending');
      expect(resRunning.run?.activeSistersCount).toBe(0);
      const runningCards = getDeepInquiryStore(projectDir).listCards('run-running');
      expect(runningCards.find((c) => c.cardId === 'run-running-card-1')?.status).toBe('completed');
      expect(runningCards.find((c) => c.cardId === 'run-running-card-2')?.status).toBe(
        'interrupted',
      );

      // 3. Archive a pending run -> transitions out of pending and persists archivedAtMs
      const resPending = await controlInquiryRun({
        projectPath: projectDir,
        runId: 'run-pending',
        action: 'archive',
      });
      expect(resPending.ok).toBe(true);
      expect(resPending.run?.archivedAtMs).toBeGreaterThan(0);
      expect(resPending.run?.status).toBe('stopped');

      // 4. List exposes archivedAtMs for all archived runs
      const listed = listInquiryRuns({ projectPath: projectDir });
      expect(listed.ok).toBe(true);
      const byId = new Map(listed.runs.map((r) => [r.runId, r]));
      expect(byId.get('run-completed')?.archivedAtMs).toBe(resCompleted.run?.archivedAtMs);
      expect(byId.get('run-running')?.archivedAtMs).toBe(resRunning.run?.archivedAtMs);
      expect(byId.get('run-pending')?.archivedAtMs).toBe(resPending.run?.archivedAtMs);

      // Events are schema-valid run-updated notifications
      expect(events.some((e) => e.runId === 'run-completed' && e.kind === 'run-updated')).toBe(
        true,
      );
      expect(events.some((e) => e.runId === 'run-running' && e.kind === 'run-updated')).toBe(true);
      for (const ev of events) {
        expect(() => deepInquiryStreamEventSchema.parse(ev)).not.toThrow();
      }
    } finally {
      unsub();
    }
  });

  it('unarchives a run cleanly and clears archivedAtMs', async () => {
    const projectDir = createProjectDir('unarchive-run');
    seedRunWithNodeAndCards(projectDir, 'run-toggle', { status: 'completed' });

    const archived = await controlInquiryRun({
      projectPath: projectDir,
      runId: 'run-toggle',
      action: 'archive',
    });
    expect(archived.ok).toBe(true);
    expect(archived.run?.archivedAtMs).toBeGreaterThan(0);

    const events: DeepInquiryStreamEvent[] = [];
    const unsub = subscribeDeepInquiryEvents((ev) => events.push(ev));
    try {
      const unarchived = await controlInquiryRun({
        projectPath: projectDir,
        runId: 'run-toggle',
        action: 'unarchive',
      });
      expect(unarchived.ok).toBe(true);
      expect(unarchived.run?.archivedAtMs).toBeUndefined();

      const listed = listInquiryRuns({ projectPath: projectDir });
      expect(listed.runs.find((r) => r.runId === 'run-toggle')?.archivedAtMs).toBeUndefined();
      expect(events.some((e) => e.runId === 'run-toggle' && e.kind === 'run-updated')).toBe(true);
    } finally {
      unsub();
    }
  });

  it('deleteDeepInquiryRun cascades DB, internal metadata and run research/<slug>/ to trash while preserving sibling runs, hand-authored research dirs and adopted reports', async () => {
    const projectDir = createProjectDir('delete-cascade');
    seedRunWithNodeAndCards(projectDir, 'run-delete', { status: 'completed' }, ['completed']);
    seedRunWithNodeAndCards(projectDir, 'run-keep', { status: 'completed' }, ['completed']);

    const delRunMeta = path.join(
      projectDir,
      WORKSPACE_DIRECTORY_NAME,
      'inquiry',
      'runs',
      'run-delete',
    );
    const delArtMeta = path.join(
      projectDir,
      WORKSPACE_DIRECTORY_NAME,
      'inquiry',
      'artifacts',
      'run-delete',
    );
    const keepRunMeta = path.join(
      projectDir,
      WORKSPACE_DIRECTORY_NAME,
      'inquiry',
      'runs',
      'run-keep',
    );
    const runArtifactResearchDir = path.join(projectDir, 'research', 'slug-run-delete');
    const handAuthoredResearchDir = path.join(projectDir, 'research', 'user-handwritten-notes');
    const adoptedSettingReport = path.join(
      projectDir,
      'settings',
      'inquiry-reports',
      '2026-11-29-adopted.md',
    );
    mkdirSync(delRunMeta, { recursive: true });
    mkdirSync(delArtMeta, { recursive: true });
    mkdirSync(keepRunMeta, { recursive: true });
    mkdirSync(runArtifactResearchDir, { recursive: true });
    mkdirSync(handAuthoredResearchDir, { recursive: true });
    mkdirSync(path.dirname(adoptedSettingReport), { recursive: true });
    writeFileSync(path.join(delRunMeta, 'state.json'), '{}', 'utf8');
    writeFileSync(path.join(delArtMeta, 'trace.log'), 'trace', 'utf8');
    writeFileSync(path.join(keepRunMeta, 'state.json'), '{}', 'utf8');
    writeFileSync(path.join(runArtifactResearchDir, 'REPORT.md'), '# 推演产物报告', 'utf8');
    writeFileSync(path.join(handAuthoredResearchDir, 'notes.md'), '# 用户手建笔记', 'utf8');
    writeFileSync(adoptedSettingReport, '# 已采纳正式设定报告', 'utf8');

    const events: DeepInquiryStreamEvent[] = [];
    const unsub = subscribeDeepInquiryEvents((ev) => events.push(ev));
    try {
      const res = await deleteDeepInquiryRun(projectDir, 'run-delete');
      expect(res.ok).toBe(true);
      expect(res.deleted).toBe(true);
      expect(res.runId).toBe('run-delete');
      expect(res.removedDbRows).toBeGreaterThanOrEqual(3); // run + node + card
      expect(res.removedArtifactPaths).toContain(
        `${WORKSPACE_DIRECTORY_NAME}/inquiry/runs/run-delete`,
      );
      expect(res.removedArtifactPaths).toContain(
        `${WORKSPACE_DIRECTORY_NAME}/inquiry/artifacts/run-delete`,
      );
      expect(res.removedArtifactPaths).toContain('research/slug-run-delete');

      // Internal metadata and run-owned research/<slug>/ safely moved out (quarantined in .closure/trash/ in headless mode)
      expect(existsSync(delRunMeta)).toBe(false);
      expect(existsSync(delArtMeta)).toBe(false);
      expect(existsSync(runArtifactResearchDir)).toBe(false);
      expect(existsSync(path.join(projectDir, WORKSPACE_DIRECTORY_NAME, 'trash'))).toBe(true);

      // Hand-authored research notes and adopted formal reports in settings/inquiry-reports/ remain intact
      expect(existsSync(path.join(handAuthoredResearchDir, 'notes.md'))).toBe(true);
      expect(readFileSync(path.join(handAuthoredResearchDir, 'notes.md'), 'utf8')).toBe(
        '# 用户手建笔记',
      );
      expect(existsSync(adoptedSettingReport)).toBe(true);
      expect(readFileSync(adoptedSettingReport, 'utf8')).toBe('# 已采纳正式设定报告');

      // Sibling run untouched in DB and on disk
      const store = getDeepInquiryStore(projectDir);
      expect(store.getRunSummary('run-delete')).toBeUndefined();
      expect(store.listNodes('run-delete')).toHaveLength(0);
      expect(store.listCards('run-delete')).toHaveLength(0);
      expect(store.getRunSummary('run-keep')).toBeDefined();
      expect(store.listNodes('run-keep')).toHaveLength(1);
      expect(store.listCards('run-keep')).toHaveLength(1);
      expect(existsSync(keepRunMeta)).toBe(true);

      // Emitted valid run-updated event for UI list refresh
      const deleteEv = events.find((e) => e.runId === 'run-delete' && e.kind === 'run-updated');
      expect(deleteEv).toBeDefined();
      expect(() => deepInquiryStreamEventSchema.parse(deleteEv)).not.toThrow();

      // Deleting a nonexistent run is a no-op and emits no event
      events.length = 0;
      const noop = await deleteDeepInquiryRun(projectDir, 'run-missing-999');
      expect(noop).toEqual({
        ok: true,
        deleted: false,
        runId: 'run-missing-999',
        removedDbRows: 0,
        removedArtifactPaths: [],
      });
      expect(events).toHaveLength(0);
    } finally {
      unsub();
    }
  });

  it('isolates archive and delete strictly across projects even with identical runId', async () => {
    const projectA = createProjectDir('proj-iso-a');
    const projectB = createProjectDir('proj-iso-b');

    seedRunWithNodeAndCards(projectA, 'shared-run-id', { status: 'completed', title: '项目A推演' });
    seedRunWithNodeAndCards(projectA, 'only-a-run', { status: 'completed', title: '项目A独有' });
    seedRunWithNodeAndCards(projectB, 'shared-run-id', { status: 'completed', title: '项目B推演' });
    seedRunWithNodeAndCards(projectB, 'only-b-run', { status: 'completed', title: '项目B独有' });

    const aMetaDir = path.join(
      projectA,
      WORKSPACE_DIRECTORY_NAME,
      'inquiry',
      'runs',
      'shared-run-id',
    );
    const bMetaDir = path.join(
      projectB,
      WORKSPACE_DIRECTORY_NAME,
      'inquiry',
      'runs',
      'shared-run-id',
    );
    mkdirSync(aMetaDir, { recursive: true });
    mkdirSync(bMetaDir, { recursive: true });
    writeFileSync(path.join(aMetaDir, 'a.txt'), 'A', 'utf8');
    writeFileSync(path.join(bMetaDir, 'b.txt'), 'B', 'utf8');

    // Archive in Project A must not affect Project B
    const archA = await controlInquiryRun({
      projectPath: projectA,
      runId: 'shared-run-id',
      action: 'archive',
    });
    expect(archA.ok).toBe(true);
    expect(archA.run?.archivedAtMs).toBeGreaterThan(0);

    const bAfterArch = getDeepInquiryStore(projectB).getRunSummary('shared-run-id');
    expect(bAfterArch?.archivedAtMs).toBeUndefined();
    expect(bAfterArch?.title).toBe('项目B推演');

    // Delete in Project A must not affect Project B (same runId or other runs)
    const delA = await deleteDeepInquiryRun(projectA, 'shared-run-id');
    expect(delA.ok).toBe(true);
    expect(delA.deleted).toBe(true);
    expect(existsSync(aMetaDir)).toBe(false);
    expect(getDeepInquiryStore(projectA).getRunSummary('shared-run-id')).toBeUndefined();
    expect(getDeepInquiryStore(projectA).getRunSummary('only-a-run')).toBeDefined();

    // Project B remains completely intact
    expect(existsSync(bMetaDir)).toBe(true);
    expect(readFileSync(path.join(bMetaDir, 'b.txt'), 'utf8')).toBe('B');
    const bAfterDel = getDeepInquiryStore(projectB).getRunSummary('shared-run-id');
    expect(bAfterDel).toBeDefined();
    expect(bAfterDel?.archivedAtMs).toBeUndefined();
    expect(getDeepInquiryStore(projectB).listCards('shared-run-id')).toHaveLength(1);
    expect(getDeepInquiryStore(projectB).getRunSummary('only-b-run')).toBeDefined();
  });
});
