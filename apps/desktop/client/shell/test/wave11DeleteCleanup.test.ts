import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  WORKSPACE_DIRECTORY_NAME,
  type DeepInquiryRunSummary,
  type DeepReadingSessionSummary,
} from '@closure/shared-contracts';
import { getIpcChannelPolicy } from '../../../../../packages/shared-contracts/src/ipc/channelRegistry';

const mockTrashItem = vi.hoisted(() => ({
  fn: undefined as ((p: string) => Promise<void>) | undefined,
}));

vi.mock('electron', () => ({
  app: { getPath: () => tmpdir(), isPackaged: false },
  ipcMain: { handle: vi.fn(), removeHandler: vi.fn(), on: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] },
  shell: {
    get trashItem() {
      return mockTrashItem.fn;
    },
  },
}));

import { compileSharedStoryContext } from '../../../agent/src/context/sharedStoryContext';
import { openManagedSqliteDatabase } from '../main/db';
import { deleteDeepInquiryRun, deleteDeepReadingSession } from '../main/ipc/deepInquiryIpc';
import { getProjectsRoot, initProjectsRoot } from '../main/core/pathGuard';
import { materialLibraryReadHandler } from '../main/ipc/toolHandlers/fileHandlers';
import {
  closeAllDeepInquiryStores,
  getDeepInquiryStore,
  type StoredInquiryRunConfig,
} from '../main/runtime/deepInquiry/sqliteStore';
import { BetterSqliteAdapter } from '../main/runtime/piDurable/sqliteAdapter';
import {
  cleanupWorkbenchDraftsForDeletedSessions,
  previewWorkbenchDraftsForSessions,
  summarizeWorkbenchDraftsForRadar,
  WorkbenchDraftStore,
} from '../main/runtime/piDurable/workbenchDrafts';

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
  artifactDirRelPath: string,
): DeepInquiryRunSummary {
  const now = Date.now();
  return {
    runId,
    projectPath: path.resolve(projectPath),
    slug: path.basename(artifactDirRelPath),
    mode: 'research',
    title: `推演 ${runId}`,
    rootQuestion: `问题 ${runId}`,
    genrePreset: 'worldbuilding-progressive',
    scalePreset: 'standard',
    status: 'completed',
    currentPhase: 'report',
    dualLoopRound: 1,
    activeSistersCount: 0,
    unreadResults: 0,
    pendingAuthorDecisionCount: 0,
    tokensSettled: 500,
    unlimitedCeiling: true,
    leaseHealth: 'healthy',
    artifactDirRelPath,
    createdAtMs: now - 5_000,
    updatedAtMs: now - 1_000,
  };
}

function makeReadingSession(
  projectPath: string,
  sessionId: string,
  artifactDirRelPath: string,
): DeepReadingSessionSummary {
  const now = Date.now();
  return {
    sessionId,
    projectPath: path.resolve(projectPath),
    slug: path.basename(artifactDirRelPath),
    title: `共读 ${sessionId}`,
    docIds: ['doc-1'],
    status: 'active',
    turnCount: 1,
    artifactDirRelPath,
    createdAtMs: now - 4_000,
    updatedAtMs: now - 1_000,
  };
}

function seedPiDurableWorkbenchDb(projectDir: string) {
  const dbPath = path.join(projectDir, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite');
  mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = openManagedSqliteDatabase(dbPath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS closure_pi_workbench_drafts (
      work_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      draft_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      record_json TEXT NOT NULL CHECK (json_valid(record_json)),
      PRIMARY KEY (work_id, session_id, draft_id, version)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS closure_research_author_proposals (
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
    ) STRICT;
    CREATE TABLE IF NOT EXISTS closure_research_author_decisions (
      project_path TEXT NOT NULL,
      action_key TEXT NOT NULL,
      proposal_id TEXT NOT NULL,
      proposal_version INTEGER NOT NULL,
      manifest_hash TEXT NOT NULL,
      payload_hash TEXT NOT NULL,
      decision_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      actor TEXT NOT NULL,
      decision TEXT NOT NULL,
      selected_target_ids_json TEXT NOT NULL,
      granted_at_ms INTEGER NOT NULL,
      expires_at_ms INTEGER,
      PRIMARY KEY (project_path, action_key)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS closure_pi_occurrences (
      occurrence_key TEXT PRIMARY KEY,
      origin TEXT NOT NULL,
      status TEXT NOT NULL,
      evidence_json TEXT,
      result_json TEXT
    );
  `);
  return { dbPath, db };
}

function insertWorkbenchDraft(
  db: ReturnType<typeof openManagedSqliteDatabase>,
  input: {
    workId: string;
    sessionId: string;
    draftId: string;
    version?: number;
    title: string;
    body?: string;
    deleted?: boolean;
    excluded?: boolean;
    updatedAtMs?: number;
  },
): void {
  const version = input.version ?? 1;
  const record = {
    workId: input.workId,
    sessionId: input.sessionId,
    id: input.draftId,
    version,
    title: input.title,
    body: input.body ?? `${input.title} 正文内容`,
    draftType: 'general',
    status: 'candidate',
    updatedAtMs: input.updatedAtMs ?? Date.now(),
    discussionRefs: [],
    excluded: input.excluded ?? false,
    deleted: input.deleted ?? false,
  };
  db.prepare(
    'INSERT INTO closure_pi_workbench_drafts (work_id, session_id, draft_id, version, record_json) VALUES (?, ?, ?, ?, ?)',
  ).run(input.workId, input.sessionId, input.draftId, version, JSON.stringify(record));
}

describe('Wave 11 Track 2: Deep Inquiry/Reading safe disk delete, orphan defense & session draft lifecycle', () => {
  let sandboxTempRoot: string;
  let originalProjectsRoot: string;
  const createdProjects: string[] = [];

  function createProjectDir(name: string, workId = `work-${name}`): string {
    const dir = path.join(getProjectsRoot(), name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      path.join(dir, 'project.yaml'),
      `meta:\n  id: ${workId}\n  name: ${name}\n  type: novel\n`,
      'utf8',
    );
    createdProjects.push(dir);
    return dir;
  }

  beforeAll(() => {
    originalProjectsRoot = getProjectsRoot();
    sandboxTempRoot = mkdtempSync(path.join(tmpdir(), 'closure-w11-del-'));
    initProjectsRoot(sandboxTempRoot);
  });

  afterEach(() => {
    mockTrashItem.fn = undefined;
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

  it('Group 1a: deleteDeepInquiryRun safely trashes research/<slug>/, staged apps, unapplied proposals & clears promoted_run_id while preserving formal assets', async () => {
    const projectDir = createProjectDir('di-full-cleanup');
    const runId = 'inq-b8a1c2d3';
    const siblingRunId = 'inq-keep9999';
    const runRelDir = 'research/20261129-world-audit-inq-b8';
    const siblingRelDir = 'research/20261129-keep-inq-ke';
    const store = getDeepInquiryStore(projectDir);

    store.insertRun({
      summary: makeRunSummary(projectDir, runId, runRelDir),
      config: DEFAULT_CONFIG,
    });
    store.insertRun({
      summary: makeRunSummary(projectDir, siblingRunId, siblingRelDir),
      config: DEFAULT_CONFIG,
    });

    // Seed a reading turn whose promoted_run_id points to runId
    const readSession = makeReadingSession(
      projectDir,
      'read-linked-1',
      'reading/20261129-read-linked',
    );
    store.insertReadingSession(readSession);
    store.insertReadingTurn(
      {
        turnId: 'turn-1',
        sessionId: 'read-linked-1',
        actionKind: 'overview',
        notesMarkdown: '共读笔记',
        citations: [],
        promotedRunId: runId,
        createdAtMs: Date.now(),
      },
      1,
    );

    // Seed workspace research/<slug>/ + sibling + adopted formal assets
    const runAbsDir = path.join(projectDir, runRelDir);
    const siblingAbsDir = path.join(projectDir, siblingRelDir);
    const adoptedReport = path.join(
      projectDir,
      'settings',
      'inquiry-reports',
      '2026-11-29-adopted.md',
    );
    const adoptedMaterial = path.join(projectDir, 'materials', 'online', 'wiki-fact.md');
    const historyFile = path.join(projectDir, WORKSPACE_DIRECTORY_NAME, 'history', 'snap.json');
    mkdirSync(path.join(runAbsDir, 'cards'), { recursive: true });
    mkdirSync(siblingAbsDir, { recursive: true });
    mkdirSync(path.dirname(adoptedReport), { recursive: true });
    mkdirSync(path.dirname(adoptedMaterial), { recursive: true });
    mkdirSync(path.dirname(historyFile), { recursive: true });
    writeFileSync(path.join(runAbsDir, '00-brief.md'), '# Brief', 'utf8');
    writeFileSync(path.join(runAbsDir, '01-plan.md'), '# Plan', 'utf8');
    writeFileSync(path.join(runAbsDir, 'cards', 'card-1.md'), '# Card', 'utf8');
    writeFileSync(path.join(runAbsDir, 'REPORT.md'), '# Report', 'utf8');
    writeFileSync(path.join(siblingAbsDir, '00-brief.md'), '# Sibling Brief', 'utf8');
    writeFileSync(adoptedReport, '# Adopted Formal Setting Report', 'utf8');
    writeFileSync(adoptedMaterial, '# Adopted Material', 'utf8');
    writeFileSync(historyFile, '{"ok":true}', 'utf8');

    // Seed staged-applications/*.json (1 matching runId, 1 belonging to siblingRunId)
    const stagedDir = path.join(
      projectDir,
      WORKSPACE_DIRECTORY_NAME,
      'inquiry',
      'staged-applications',
    );
    mkdirSync(stagedDir, { recursive: true });
    const stagedMatch = path.join(stagedDir, 'inq-stage-match.json');
    const stagedOther = path.join(stagedDir, 'inq-stage-other.json');
    writeFileSync(stagedMatch, JSON.stringify({ applicationId: 'inq-stage-match', runId }), 'utf8');
    writeFileSync(
      stagedOther,
      JSON.stringify({ applicationId: 'inq-stage-other', runId: siblingRunId }),
      'utf8',
    );

    // Seed pi-durable.sqlite with 1 unapplied proposal (must delete) and 1 applied proposal (must preserve)
    const { db } = seedPiDurableWorkbenchDb(projectDir);
    const projResolved = path.resolve(projectDir);
    const insertProposal = db.prepare(
      `INSERT INTO closure_research_author_proposals
       (project_path, proposal_id, version, activity_id, proposal_kind, source_refs_json, targets_json, manifest_hash, payload_json, created_at_ms)
       VALUES (?, ?, 1, ?, 'deep-inquiry.apply-plan', '[]', '[]', 'hash', '{}', ?)`,
    );
    insertProposal.run(projResolved, 'p-unapplied', runId, Date.now());
    insertProposal.run(projResolved, 'p-applied', runId, Date.now());
    db.prepare(
      `INSERT INTO closure_research_author_decisions
       (project_path, action_key, proposal_id, proposal_version, manifest_hash, payload_hash, decision_id, session_id, actor, decision, selected_target_ids_json, granted_at_ms)
       VALUES (?, 'act-1', 'p-unapplied', 1, 'hash', 'phash', 'dec-1', 's1', 'author', 'approved', '[]', ?)`,
    ).run(projResolved, Date.now());
    const projHash = createHash('sha256').update(projResolved).digest('hex').slice(0, 8);
    db.prepare(
      `INSERT INTO closure_pi_occurrences (occurrence_key, origin, status, result_json)
       VALUES (?, 'author-apply', 'committed', '{"status":"applied"}')`,
    ).run(`author-apply:${projHash}:p-applied:v1:t1:act`);
    db.close();

    const res = await deleteDeepInquiryRun(projectDir, runId);
    expect(res.ok).toBe(true);
    expect(res.deleted).toBe(true);
    expect(res.removedArtifactPaths).toContain(runRelDir);
    expect(res.removedArtifactPaths).toContain(
      `${WORKSPACE_DIRECTORY_NAME}/inquiry/staged-applications/inq-stage-match.json`,
    );

    // Research artifact dir & matching staged app removed from live paths, quarantined in .closure/trash/
    expect(existsSync(runAbsDir)).toBe(false);
    expect(existsSync(stagedMatch)).toBe(false);
    const trashRoot = path.join(projectDir, WORKSPACE_DIRECTORY_NAME, 'trash');
    expect(existsSync(trashRoot)).toBe(true);
    expect(readdirSync(trashRoot).some((d) => d.startsWith(`inquiry-${runId}-`))).toBe(true);

    // reading_turns.promoted_run_id cleared to null/undefined while keeping the reading turn
    const turnAfter = getDeepInquiryStore(projectDir).getReadingTurn('turn-1');
    expect(turnAfter).toBeDefined();
    expect(turnAfter?.promotedRunId).toBeUndefined();

    // Unapplied proposal & decision cleaned; applied proposal preserved
    const checkPi = openManagedSqliteDatabase(
      path.join(projectDir, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite'),
      { readonly: true },
    );
    try {
      const remaining = checkPi
        .prepare('SELECT proposal_id FROM closure_research_author_proposals ORDER BY proposal_id')
        .all() as Array<{ proposal_id: string }>;
      expect(remaining.map((r) => r.proposal_id)).toEqual(['p-applied']);
      const decCount = (
        checkPi
          .prepare(
            'SELECT COUNT(*) AS c FROM closure_research_author_decisions WHERE proposal_id = ?',
          )
          .get('p-unapplied') as { c: number }
      ).c;
      expect(decCount).toBe(0);
    } finally {
      checkPi.close();
    }

    // Sibling run, sibling staged app, and adopted formal assets remain completely untouched
    expect(existsSync(siblingAbsDir)).toBe(true);
    expect(existsSync(stagedOther)).toBe(true);
    expect(existsSync(adoptedReport)).toBe(true);
    expect(existsSync(adoptedMaterial)).toBe(true);
    expect(existsSync(historyFile)).toBe(true);
    expect(existsSync(path.join(projectDir, 'project.yaml'))).toBe(true);
  });

  it('Group 1b: deleteDeepInquiryRun protects hand-created research dir without markers, refuses symlinks, and never falls back to rmSync on shell.trashItem failure', async () => {
    const projectDir = createProjectDir('di-safety-guards');
    const store = getDeepInquiryStore(projectDir);

    // 1. Hand-created dir without markers or runId tail must NOT be deleted
    const handDir = path.join(projectDir, 'research', 'my-personal-notes');
    mkdirSync(handDir, { recursive: true });
    writeFileSync(path.join(handDir, 'notes.md'), '手写灵感笔记', 'utf8');
    store.insertRun({
      summary: makeRunSummary(projectDir, 'inq-9999aaaa', 'research/my-personal-notes'),
      config: DEFAULT_CONFIG,
    });
    const res1 = await deleteDeepInquiryRun(projectDir, 'inq-9999aaaa');
    expect(res1.ok).toBe(true);
    expect(existsSync(path.join(handDir, 'notes.md'))).toBe(true);

    // 2. When Electron shell.trashItem throws, MUST return ok:false with real error and NEVER silently rmSync!
    const failDir = path.join(projectDir, 'research', '20261129-trashfail-inq-fa');
    mkdirSync(failDir, { recursive: true });
    writeFileSync(path.join(failDir, '00-brief.md'), '# Brief', 'utf8');
    store.insertRun({
      summary: makeRunSummary(projectDir, 'inq-fail1234', 'research/20261129-trashfail-inq-fa'),
      config: DEFAULT_CONFIG,
    });
    mockTrashItem.fn = vi.fn(async () => {
      throw new Error('OS_TRASH_DENIED');
    });
    const res2 = await deleteDeepInquiryRun(projectDir, 'inq-fail1234');
    expect(res2.ok).toBe(false);
    expect(res2.error).toContain('OS_TRASH_DENIED');
    expect(existsSync(path.join(failDir, '00-brief.md'))).toBe(true);
    mockTrashItem.fn = undefined;

    // 3. Symlink/junction at research/<slug> must be rejected BEFORE deleting DB rows
    const chaptersDir = path.join(projectDir, 'chapters');
    mkdirSync(chaptersDir, { recursive: true });
    writeFileSync(path.join(chaptersDir, 'ch1.md'), '正文', 'utf8');
    const symTarget = path.join(projectDir, 'research', '20261129-sym-inq-sy');
    let createdLink = false;
    try {
      symlinkSync(chaptersDir, symTarget, process.platform === 'win32' ? 'junction' : 'dir');
      createdLink = true;
    } catch {
      createdLink = false;
    }
    if (createdLink) {
      store.insertRun({
        summary: makeRunSummary(projectDir, 'inq-symlink1', 'research/20261129-sym-inq-sy'),
        config: DEFAULT_CONFIG,
      });
      await expect(deleteDeepInquiryRun(projectDir, 'inq-symlink1')).rejects.toThrow(
        /DEEP_INQUIRY_SYMLINK_FORBIDDEN/,
      );
      expect(existsSync(path.join(chaptersDir, 'ch1.md'))).toBe(true);
      expect(getDeepInquiryStore(projectDir).getRunSummary('inq-symlink1')).toBeDefined();
      rmSync(symTarget, { recursive: true, force: true });
    }
  });

  it('Group 1c: deleteDeepReadingSession safely trashes reading/<slug>/ while preserving sibling sessions', async () => {
    const projectDir = createProjectDir('di-reading-delete');
    const store = getDeepInquiryStore(projectDir);
    const delRel = 'reading/20261129-novel-read-r1';
    const keepRel = 'reading/20261129-keep-read-r2';
    store.insertReadingSession(makeReadingSession(projectDir, 'read-r10000', delRel));
    store.insertReadingSession(makeReadingSession(projectDir, 'read-r20000', keepRel));

    const delAbs = path.join(projectDir, delRel);
    const keepAbs = path.join(projectDir, keepRel);
    mkdirSync(delAbs, { recursive: true });
    mkdirSync(keepAbs, { recursive: true });
    writeFileSync(path.join(delAbs, 'HIGHLIGHTS.md'), '# Highlights', 'utf8');
    writeFileSync(path.join(keepAbs, 'HIGHLIGHTS.md'), '# Keep Highlights', 'utf8');

    const res = await deleteDeepReadingSession(projectDir, 'read-r10000');
    expect(res.ok).toBe(true);
    expect(res.deleted).toBe(true);
    expect(res.removedArtifactPaths).toContain(delRel);
    expect(existsSync(delAbs)).toBe(false);
    expect(existsSync(keepAbs)).toBe(true);
    expect(getDeepInquiryStore(projectDir).getReadingSession('read-r10000')).toBeUndefined();
    expect(getDeepInquiryStore(projectDir).getReadingSession('read-r20000')).toBeDefined();
  });

  it('Group 2: materialLibraryReadHandler & L0 StaticBookBone filter orphan research dirs and suppress in-DB inquiry process drafts', async () => {
    const projectDir = createProjectDir('orphan-read-defense');
    const activeRel = 'research/20261129-active-inq-a1';
    const orphanRel = 'research/20261129-orphan-inq-b8';
    const manualRel = 'research/author-notes';

    // Register ONLY activeRel in inquiry.sqlite
    getDeepInquiryStore(projectDir).insertRun({
      summary: makeRunSummary(projectDir, 'inq-a10000', activeRel),
      config: DEFAULT_CONFIG,
    });

    // Populate orphan dir (NOT in inquiry.sqlite)
    mkdirSync(path.join(projectDir, orphanRel, 'cards'), { recursive: true });
    writeFileSync(
      path.join(projectDir, orphanRel, '00-brief.md'),
      'ORPHAN_SECRET_TOKEN brief',
      'utf8',
    );
    writeFileSync(
      path.join(projectDir, orphanRel, '01-plan.md'),
      'ORPHAN_SECRET_TOKEN plan',
      'utf8',
    );
    writeFileSync(
      path.join(projectDir, orphanRel, 'cards', 'card-inq-b8-1.md'),
      'ORPHAN_SECRET_TOKEN card',
      'utf8',
    );
    writeFileSync(
      path.join(projectDir, orphanRel, 'REPORT.md'),
      'ORPHAN_SECRET_TOKEN report',
      'utf8',
    );

    // Populate active in-DB dir
    mkdirSync(path.join(projectDir, activeRel, 'cards'), { recursive: true });
    mkdirSync(path.join(projectDir, activeRel, 'red-team'), { recursive: true });
    writeFileSync(
      path.join(projectDir, activeRel, '00-brief.md'),
      'ACTIVE_PROCESS_DRAFT brief',
      'utf8',
    );
    writeFileSync(
      path.join(projectDir, activeRel, '01-plan.md'),
      'ACTIVE_PROCESS_DRAFT plan',
      'utf8',
    );
    writeFileSync(
      path.join(projectDir, activeRel, 'cards', 'card-a1.md'),
      'ACTIVE_PROCESS_DRAFT card',
      'utf8',
    );
    writeFileSync(
      path.join(projectDir, activeRel, 'red-team', 'round-1.md'),
      'ACTIVE_PROCESS_DRAFT redteam',
      'utf8',
    );
    writeFileSync(
      path.join(projectDir, activeRel, 'REPORT.md'),
      'ACTIVE_REPORT_BODY final conclusion',
      'utf8',
    );

    // Populate user-authored manual research folder
    mkdirSync(path.join(projectDir, manualRel), { recursive: true });
    writeFileSync(
      path.join(projectDir, manualRel, 'lore-notes.md'),
      'MANUAL_RESEARCH_NOTE lore',
      'utf8',
    );

    // 1. material_library_read list mode
    const listRes = await materialLibraryReadHandler({
      params: { action: 'list' },
      projectDir,
      sessionId: 'sess-1',
    } as never);
    expect(listRes.output).not.toContain('orphan-inq-b8');
    expect(listRes.output).not.toContain('01-plan.md');
    expect(listRes.output).not.toContain('card-a1.md');
    expect(listRes.output).not.toContain('round-1.md');
    expect(listRes.output).toContain(`${activeRel}/REPORT.md`);
    expect(listRes.output).toContain(`${manualRel}/lore-notes.md`);

    // 2. material_library_read search_supplement (recall_story / brief-compiler-node)
    const orphanSearch = await materialLibraryReadHandler({
      params: { action: 'search_supplement', query: 'ORPHAN_SECRET_TOKEN' },
      projectDir,
      sessionId: 'sess-1',
    } as never);
    expect(orphanSearch.output).not.toContain('ORPHAN_SECRET_TOKEN');
    expect((orphanSearch.metadata as { hitCount?: number })?.hitCount).toBe(0);

    const draftSearch = await materialLibraryReadHandler({
      params: { action: 'search_supplement', query: 'ACTIVE_PROCESS_DRAFT' },
      projectDir,
      sessionId: 'sess-1',
    } as never);
    expect(draftSearch.output).not.toContain('ACTIVE_PROCESS_DRAFT');

    const reportSearch = await materialLibraryReadHandler({
      params: { action: 'search_supplement', query: 'ACTIVE_REPORT_BODY' },
      projectDir,
      sessionId: 'sess-1',
    } as never);
    expect(reportSearch.output).toContain(`${activeRel}/REPORT.md`);

    // 3. L0 StaticBookBone thinDirs skips orphan inquiry directory but keeps active + manual
    const compiled = await compileSharedStoryContext({
      projectPath: projectDir,
      projectDoc: { meta: { id: 'work-orphan-read-defense', name: 'Test', type: 'novel' } },
      scope: { allowAdult: false },
    });
    expect(compiled.l0StaticBookBone.materialsAndDeconIndexSummary).not.toContain(
      '20261129-orphan-inq-b8',
    );
    expect(compiled.l0StaticBookBone.materialsAndDeconIndexSummary).toContain(
      'research/20261129-active-inq-a1',
    );
    expect(compiled.l0StaticBookBone.materialsAndDeconIndexSummary).toContain(
      'research/author-notes',
    );
  });

  it('Group 3: session delete preview, deleteDrafts cleanup vs explicit retention, historical orphan filter & channelRegistry policy', async () => {
    // 0. Verify channelRegistry policy for agent:session-delete-preview
    expect(getIpcChannelPolicy('agent:session-delete-preview')).toMatchObject({
      channel: 'agent:session-delete-preview',
      domain: 'agent',
      risk: 'read',
      mainFrameOnly: true,
      sandboxPolicy: 'allow',
      transport: 'invoke',
    });

    const projectDir = createProjectDir('session-draft-lifecycle', 'work-sdl');

    // Preview on project without pi-durable.sqlite returns empty & never lazily creates DB
    const emptyPreview = previewWorkbenchDraftsForSessions(projectDir, ['sess-empty']);
    expect(emptyPreview).toEqual({ ok: true, draftCount: 0, draftTitles: [] });
    expect(
      existsSync(path.join(projectDir, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite')),
    ).toBe(false);

    const { dbPath, db } = seedPiDurableWorkbenchDb(projectDir);
    insertWorkbenchDraft(db, {
      workId: 'work-sdl',
      sessionId: 'sess-del',
      draftId: 'd-del-1',
      title: '待删主会话草案',
      updatedAtMs: 3000,
    });
    insertWorkbenchDraft(db, {
      workId: 'work-sdl',
      sessionId: 'sess-del-child',
      draftId: 'd-del-child',
      title: '待删子会话草案',
      updatedAtMs: 2500,
    });
    insertWorkbenchDraft(db, {
      workId: 'work-sdl',
      sessionId: 'sess-del',
      draftId: 'd-already-deleted',
      title: '已软删草案',
      deleted: true,
      updatedAtMs: 2400,
    });
    insertWorkbenchDraft(db, {
      workId: 'work-sdl',
      sessionId: 'sess-retain',
      draftId: 'd-keep-detached',
      title: '显式分离保留草案',
      updatedAtMs: 2000,
    });
    insertWorkbenchDraft(db, {
      workId: 'work-sdl',
      sessionId: '04f4189b',
      draftId: 'cold-start-idea-cloud',
      title: '历史已删会话孤儿草案',
      updatedAtMs: 4000,
    });
    insertWorkbenchDraft(db, {
      workId: 'work-sdl',
      sessionId: 'sess-live',
      draftId: 'd-live',
      title: '活跃会话草案',
      updatedAtMs: 1000,
    });
    db.close();

    // Create historical .jsonl.deleted tombstone for pre-fix deleted session `04f4189b`
    const sessionsDir = path.join(projectDir, WORKSPACE_DIRECTORY_NAME, 'sessions');
    mkdirSync(sessionsDir, { recursive: true });
    writeFileSync(path.join(sessionsDir, '04f4189b.jsonl.deleted'), '', 'utf8');

    // 1. Preview counts non-deleted drafts across parent + child cascade
    const singlePreview = previewWorkbenchDraftsForSessions(projectDir, ['sess-del']);
    expect(singlePreview).toEqual({ ok: true, draftCount: 1, draftTitles: ['待删主会话草案'] });

    const cascadePreview = previewWorkbenchDraftsForSessions(projectDir, [
      'sess-del',
      'sess-del-child',
    ]);
    expect(cascadePreview).toEqual({
      ok: true,
      draftCount: 2,
      draftTitles: ['待删主会话草案', '待删子会话草案'],
    });

    // 2. Historical orphan `04f4189b` is filtered out across radar, WorkbenchDraftStore.discover/read, and Agent SQLite radar probe
    const radarBefore = summarizeWorkbenchDraftsForRadar(projectDir, { limit: 12 });
    expect(radarBefore.map((e) => e.draftId)).not.toContain('cold-start-idea-cloud');
    expect(radarBefore.map((e) => e.draftId)).toContain('d-live');

    const adapter = BetterSqliteAdapter.open(dbPath, { busyTimeoutMs: 5_000 });
    try {
      const store = new WorkbenchDraftStore('work-sdl', Date.now, projectDir);
      const discovered = adapter.transactionSync((tx) => store.discover(tx, '', 0, 20));
      expect(discovered.drafts.map((d) => d.id)).not.toContain('cold-start-idea-cloud');
      const readOrphan = adapter.transactionSync((tx) =>
        store.read(tx, { sessionId: '04f4189b', draftId: 'cold-start-idea-cloud', version: 1 }),
      );
      expect(readOrphan).toBeUndefined();
    } finally {
      await adapter.close();
    }

    const agentRadarBefore = await compileSharedStoryContext({
      projectPath: projectDir,
      projectDoc: { meta: { id: 'work-sdl', name: 'Test', type: 'novel' } },
      sessionId: 'sess-live',
      scope: { allowAdult: false },
    });
    expect(agentRadarBefore.l1LiveStoryRadar.workbenchDraftsSummary).not.toContain(
      'cold-start-idea-cloud',
    );
    expect(agentRadarBefore.l1LiveStoryRadar.workbenchDraftsSummary).toContain('d-live');

    // 3. deleteDrafts !== false (default true): permanently clears rows for deleted sessions
    const delResult = cleanupWorkbenchDraftsForDeletedSessions(projectDir, [
      'sess-del',
      'sess-del-child',
    ]);
    expect(delResult.deletedRows).toBe(3);
    expect(delResult.retainedDrafts).toBe(0);
    expect(previewWorkbenchDraftsForSessions(projectDir, ['sess-del', 'sess-del-child'])).toEqual({
      ok: true,
      draftCount: 0,
      draftTitles: [],
    });

    // 4. deleteDrafts === false: marks drafts as retainedAfterSessionDelete=true so they survive `.jsonl.deleted` tombstone!
    writeFileSync(path.join(sessionsDir, 'sess-retain.jsonl.deleted'), '', 'utf8');
    const retainResult = cleanupWorkbenchDraftsForDeletedSessions(projectDir, ['sess-retain'], {
      deleteDrafts: false,
    });
    expect(retainResult.deletedRows).toBe(0);
    expect(retainResult.retainedDrafts).toBe(1);

    const radarAfter = summarizeWorkbenchDraftsForRadar(projectDir, { limit: 12 });
    expect(radarAfter.map((e) => e.draftId)).toContain('d-keep-detached');
    expect(radarAfter.map((e) => e.draftId)).not.toContain('d-del-1');
    expect(radarAfter.map((e) => e.draftId)).not.toContain('cold-start-idea-cloud');

    const adapter2 = BetterSqliteAdapter.open(dbPath, { busyTimeoutMs: 5_000 });
    try {
      const store = new WorkbenchDraftStore('work-sdl', Date.now, projectDir);
      const discovered = adapter2.transactionSync((tx) => store.discover(tx, '', 0, 20));
      expect(discovered.drafts.map((d) => d.id)).toContain('d-keep-detached');
      const readRetained = adapter2.transactionSync((tx) =>
        store.read(tx, { sessionId: 'sess-retain', draftId: 'd-keep-detached', version: 1 }),
      );
      expect(readRetained?.id).toBe('d-keep-detached');
    } finally {
      await adapter2.close();
    }

    const agentRadarAfter = await compileSharedStoryContext({
      projectPath: projectDir,
      projectDoc: { meta: { id: 'work-sdl', name: 'Test', type: 'novel' } },
      sessionId: 'sess-live',
      scope: { allowAdult: false },
    });
    expect(agentRadarAfter.l1LiveStoryRadar.workbenchDraftsSummary).toContain('d-keep-detached');
    expect(agentRadarAfter.l1LiveStoryRadar.workbenchDraftsSummary).not.toContain('d-del-1');
    expect(agentRadarAfter.l1LiveStoryRadar.workbenchDraftsSummary).not.toContain(
      'cold-start-idea-cloud',
    );
  });
});
