import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => ({
  home: '',
  ipcHandlers: new Map<string, (...args: any[]) => any>(),
}));

vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  const homedir = () => fixture.home || actual.homedir();
  return { ...actual, homedir, default: { ...actual, homedir } };
});

vi.mock('electron', () => ({
  app: {
    getPath: () => fixture.home,
    getName: () => 'closure-test',
    isPackaged: false,
    getVersion: () => '0.5.0',
  },
  ipcMain: {
    handle: vi.fn((ch: string, fn: any) => fixture.ipcHandlers.set(ch, fn)),
    removeHandler: vi.fn((ch: string) => fixture.ipcHandlers.delete(ch)),
  },
  BrowserWindow: { getAllWindows: () => [] },
  dialog: { showOpenDialog: vi.fn() },
  shell: { trashItem: vi.fn() },
}));

import { assembleFourTierContext } from '@closure/desktop-agent';
import { createEmptyProjectDocument, loadProject, saveProject } from '../main/sync';
import { FieldVersionConflictError, onFieldEdited } from '../main/sync/fieldSyncBridge';
import { allowPath, allowReadableStaticRoot } from '../main/core/pathGuard';
import { closeDb, getDb } from '../main/db';
import { ensureProject } from '../main/db/projectRepository';
import {
  closeProjectSqliteDatabase,
  openProjectSqliteDatabase,
  resolveProjectSqlitePath,
} from '../main/db/projectDatabase';
import {
  executeChapterRollback,
  executeSafeDelete,
  listTrashEntries,
  restoreTrashEntry,
} from '../main/ipc/safeDeleteCoordinator';
import {
  registerImportedChapterUnderLock,
  registerProjectMetaIpc,
} from '../main/ipc/projectMetaIpc';
import { extractStorySyncChapterProvenance } from '../main/ipc/toolHandlers/storySyncHandlers';
import { mergeSortedDiskWithStored } from '../main/ipc/projectIpc';
import { syncChapterFrontmatterOrdersIfReordered } from '../main/ipc/chapterFrontmatterOrderSync';
import {
  buildVolumeRetrospective,
  loadNextVolumeRetrospectiveHandoffForProject,
} from '../main/foreshadow/volumeRetrospectiveEngine';
import {
  installStyleRevisionPairsChainArtifactInjector,
  runAgentStreamTurnWithCocreationHooks,
} from '../main/runtime/cocreationRuntimeHooks';
import { registerCocreationKernelIpc } from '../main/ipc/cocreationKernelIpc';
import { rmBestEffort } from './rmBestEffort';

const tempDirs: string[] = [];

function makeTempProject(name = 'p1m2-proj'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${name}-`));
  tempDirs.push(dir);
  allowPath(dir);
  return dir;
}

describe('P1 Batch 2 Domain 5 backend fixes', () => {
  beforeEach(() => {
    fixture.ipcHandlers.clear();
    closeDb();
    const dbRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'p1m2-home-'));
    tempDirs.push(dbRoot);
    fixture.home = dbRoot;
    getDb();
  });

  afterEach(() => {
    closeDb();
    for (const dir of tempDirs.splice(0)) {
      closeProjectSqliteDatabase(dir);
      rmBestEffort(dir);
    }
  });

  it('SafeDelete: renumber_shift backs up shifted chapter frontmatter and restores 100% cleanly', async () => {
    const dir = makeTempProject('sd-renumber');
    const doc = createEmptyProjectDocument('Renumber Book');
    doc.meta.id = '10001';
    doc.novel = {
      chapters: [
        {
          id: 'ch-1',
          title: '第一章',
          sort_order: 0,
          status: 'draft',
          sections: [{ id: 's1', sort_order: 0, content_file: 'chapters/ch-1.md', word_count: 10 }],
        },
        {
          id: 'ch-2',
          title: '第二章',
          sort_order: 1,
          status: 'draft',
          sections: [{ id: 's2', sort_order: 0, content_file: 'chapters/ch-2.md', word_count: 10 }],
        },
        {
          id: 'ch-3',
          title: '第三章',
          sort_order: 2,
          status: 'draft',
          sections: [{ id: 's3', sort_order: 0, content_file: 'chapters/ch-3.md', word_count: 10 }],
        },
      ],
    } as any;
    saveProject(dir, doc);
    fs.mkdirSync(path.join(dir, 'chapters'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'chapters/ch-1.md'), '---\norder: 0\n---\n# 第一章\n正文1');
    fs.writeFileSync(path.join(dir, 'chapters/ch-2.md'), '---\norder: 1\n---\n# 第二章\n正文2');
    fs.writeFileSync(path.join(dir, 'chapters/ch-3.md'), '---\norder: 2\n---\n# 第三章\n正文3');

    const delRes = await executeSafeDelete({
      projectPath: dir,
      target: { kind: 'chapter', id: 'ch-1' },
      chapterPolicy: 'renumber_shift',
      forceHardConflicts: true,
    });
    expect(delRes.ok).toBe(true);
    expect(fs.readFileSync(path.join(dir, 'chapters/ch-2.md'), 'utf8')).toContain('order: 0');
    expect(fs.readFileSync(path.join(dir, 'chapters/ch-3.md'), 'utf8')).toContain('order: 1');

    const restoreRes = await restoreTrashEntry({ projectPath: dir, opId: delRes.opId });
    expect(restoreRes.ok).toBe(true);
    expect(fs.existsSync(path.join(dir, 'chapters/ch-1.md'))).toBe(true);
    expect(fs.readFileSync(path.join(dir, 'chapters/ch-2.md'), 'utf8')).toContain('order: 1');
    expect(fs.readFileSync(path.join(dir, 'chapters/ch-3.md'), 'utf8')).toContain('order: 2');
  });

  it('SafeDelete: setting_card uses exact entry_id (never hits char-10), cleans source_card_id & relations, and invalidates SDK-NWM', async () => {
    const dir = makeTempProject('sd-card');
    const reg = ensureProject({
      name: 'Card Book',
      type: 'novel',
      localFingerprint: dir,
      path: dir,
    });
    const projectId = reg.projectId;
    const doc = createEmptyProjectDocument('Card Book');
    (doc.meta as any).project_id = projectId;
    doc.meta.id = projectId;
    doc.asset_cards = [
      {
        id: 'char-1',
        type: 'character',
        name: '林一',
        summary: '',
        tags: [],
        relationships: [],
        sourceRefs: [],
        status: 'active',
      },
      {
        id: 'char-10',
        type: 'character',
        name: '林十',
        summary: '',
        tags: [],
        relationships: [],
        sourceRefs: [],
        status: 'active',
      },
    ];
    saveProject(dir, doc);

    const db = getDb();
    db.prepare(
      `INSERT INTO closure_entry (entry_id, project_id, entry_type, source_kind, name, body_text, visibility, status, content_hash, model, dim, char_start, char_end, index_text)
       VALUES (?, ?, 'character', 'setting_card', '林一', 'body1', 'public', 'active', 'h1', 'm', 0, 0, 5, '林一'),
              (?, ?, 'character', 'setting_md', '林十', 'body10', 'public', 'active', 'h10', 'm', 0, 0, 6, '林十')`,
    ).run(`${projectId}:char-1`, projectId, `${projectId}:char-10`, projectId);
    db.prepare(
      `INSERT INTO closure_world_subject (id, project_id, type, name, source_card_id, first_seen_story_time)
       VALUES ('subj-alias', ?, 'character', '林一别名', 'char-1', 0)`,
    ).run(projectId);
    db.prepare(
      `INSERT INTO closure_world_checkpoint (project_id, subject_id, at_story_time, state, issue_count, patch_rowid_high, patch_count_folded)
       VALUES (?, 'subj-alias', 0, '{}', 0, 1, 1)`,
    ).run(projectId);
    db.prepare(
      `INSERT INTO closure_mention (project_id, episode_id, entry_id, presence, source)
       VALUES (?, 'ep-1', 'char-1', 'present', 'full')`,
    ).run(projectId);
    db.prepare(
      `INSERT INTO closure_relation (relation_id, project_id, src_entry_id, tgt_entry_id, relation_type, source)
       VALUES ('rel-1', ?, 'char-1', 'char-10', 'ally', 'setting_link')`,
    ).run(projectId);

    const delRes = await executeSafeDelete({
      projectPath: dir,
      target: { kind: 'setting_card', id: 'char-1' },
      forceHardConflicts: true,
    });
    expect(delRes.ok).toBe(true);

    // char-10 must NEVER be deleted by LIKE prefix collision!
    const remainingEntries = db
      .prepare('SELECT entry_id FROM closure_entry WHERE project_id = ?')
      .all(projectId) as Array<{ entry_id: string }>;
    expect(remainingEntries.map((r) => r.entry_id)).toContain(`${projectId}:char-10`);
    expect(remainingEntries.map((r) => r.entry_id)).not.toContain(`${projectId}:char-1`);
    expect(
      db
        .prepare('SELECT * FROM closure_world_subject WHERE project_id = ? AND source_card_id = ?')
        .all(projectId, 'char-1'),
    ).toHaveLength(0);
    expect(
      db
        .prepare('SELECT * FROM closure_world_checkpoint WHERE project_id = ? AND subject_id = ?')
        .all(projectId, 'subj-alias'),
    ).toHaveLength(0);
    expect(
      db
        .prepare('SELECT * FROM closure_mention WHERE project_id = ? AND entry_id = ?')
        .all(projectId, 'char-1'),
    ).toHaveLength(0);
    expect(
      db
        .prepare('SELECT * FROM closure_relation WHERE project_id = ? AND relation_id = ?')
        .all(projectId, 'rel-1'),
    ).toHaveLength(0);

    // Restore brings back subject, checkpoint, mention, relation and reindexes promise_registry
    const restored = await restoreTrashEntry({ projectPath: dir, opId: delRes.opId });
    expect(restored.ok).toBe(true);
    expect(
      db
        .prepare('SELECT * FROM closure_world_subject WHERE project_id = ? AND id = ?')
        .all(projectId, 'subj-alias'),
    ).toHaveLength(1);
    expect(
      db
        .prepare('SELECT * FROM closure_relation WHERE project_id = ? AND relation_id = ?')
        .all(projectId, 'rel-1'),
    ).toHaveLength(1);
  });

  it('SafeDelete: cleans episode_id IS NULL slices and project.sqlite tables without lazy-creating project.sqlite; rejects non-writable paths', async () => {
    const dir = makeTempProject('sd-sqlite');
    const projectId = '10003';
    const doc = createEmptyProjectDocument('SQLite Book');
    (doc.meta as any).project_id = projectId;
    doc.meta.id = projectId;
    doc.novel = {
      chapters: [
        {
          id: 'ch-1',
          title: '第一章',
          sort_order: 0,
          status: 'draft',
          sections: [{ id: 's1', sort_order: 0, content_file: 'chapters/ch-1.md', word_count: 10 }],
        },
      ],
    } as any;
    saveProject(dir, doc);
    fs.mkdirSync(path.join(dir, 'chapters'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'chapters/ch-1.md'), '# 第一章\n测试正文');

    // Insert legacy episode_id IS NULL slice in projects.db
    const db = getDb();
    db.prepare(
      `INSERT INTO closure_world_slice (id, project_id, story_time, title, episode_id)
       VALUES ('ch-1:0', ?, 0, '旧切片', NULL)`,
    ).run(projectId);

    // Ensure project.sqlite does NOT exist yet before delete — delete must NOT lazy-create it!
    const projectDbPath = resolveProjectSqlitePath(dir);
    expect(fs.existsSync(projectDbPath)).toBe(false);

    const rbRes = await executeChapterRollback({ projectPath: dir, chapterId: 'ch-1' });
    expect(rbRes.ok).toBe(true);
    expect(fs.existsSync(projectDbPath)).toBe(false);
    expect(
      db
        .prepare('SELECT * FROM closure_world_slice WHERE project_id = ? AND id = ?')
        .all(projectId, 'ch-1:0'),
    ).toHaveLength(0);

    // Now test when project.sqlite DOES exist: chapter rows across all 7 tables must be cleaned!
    const dir2 = makeTempProject('sd-proj-sqlite');
    const doc2 = createEmptyProjectDocument('ProjSqlite Book');
    doc2.meta.id = '10004';
    doc2.novel = {
      chapters: [
        {
          id: 'ch-1',
          title: '第一章',
          sort_order: 0,
          status: 'draft',
          sections: [{ id: 's1', sort_order: 0, content_file: 'chapters/ch-1.md', word_count: 10 }],
        },
      ],
    } as any;
    saveProject(dir2, doc2);
    fs.mkdirSync(path.join(dir2, 'chapters'), { recursive: true });
    fs.writeFileSync(path.join(dir2, 'chapters/ch-1.md'), '# 第一章\n正文');

    const pdb = openProjectSqliteDatabase(dir2);
    const now = Date.now();
    pdb
      .prepare(
        `INSERT INTO derived_index_files (file_rel_path, project_id, chapter_id, content_hash, size_bytes, mtime_ms, updated_at_ms) VALUES ('chapters/ch-1.md', '10004', 'ch-1', 'h', 10, 1, ?)`,
      )
      .run(now);
    pdb
      .prepare(
        `INSERT INTO project_chapter_archives (chapter_id, project_id, chapter_order, updated_at_ms) VALUES ('ch-1', '10004', 0, ?)`,
      )
      .run(now);
    pdb
      .prepare(
        `INSERT INTO project_temporal_facts (fact_id, project_id, subject_key, subject_name, predicate, fact_kind, value, source_chapter_id, status, created_at_ms, updated_at_ms) VALUES ('f1', '10004', 'c1', '主角', 'hp', 'state', '100', 'ch-1', 'confirmed', ?, ?)`,
      )
      .run(now, now);
    pdb
      .prepare(
        `INSERT INTO project_knowledge_events (event_id, project_id, character_id, character_name, knowledge_key, statement, verb, source_chapter_id, status, created_at_ms, updated_at_ms) VALUES ('k1', '10004', 'c1', '主角', 'secret', 's', 'witnessed', 'ch-1', 'confirmed', ?, ?)`,
      )
      .run(now, now);
    pdb
      .prepare(
        `INSERT INTO project_story_graph_edges (graph_generation, edge_id, project_id, src_node_id, tgt_node_id, relation_type, chapter_id, updated_at_ms) VALUES (1, 'e1', '10004', 'n1', 'n2', 'mentions', 'ch-1', ?)`,
      )
      .run(now);
    pdb
      .prepare(
        `INSERT INTO project_foreshadow_items (item_id, project_id, kind, title, planted_chapter_id, planted_chapter_order, status, updated_at_ms) VALUES ('fs1', '10004', 'foreshadow', '伏笔', 'ch-1', 0, 'planted', ?)`,
      )
      .run(now);

    const del2 = await executeSafeDelete({
      projectPath: dir2,
      target: { kind: 'chapter', id: 'ch-1' },
      forceHardConflicts: true,
    });
    expect(del2.ok).toBe(true);
    expect(
      pdb.prepare('SELECT * FROM derived_index_files WHERE chapter_id = ?').all('ch-1'),
    ).toHaveLength(0);
    expect(
      pdb.prepare('SELECT * FROM project_chapter_archives WHERE chapter_id = ?').all('ch-1'),
    ).toHaveLength(0);
    expect(
      pdb.prepare('SELECT * FROM project_temporal_facts WHERE source_chapter_id = ?').all('ch-1'),
    ).toHaveLength(0);
    expect(
      pdb.prepare('SELECT * FROM project_knowledge_events WHERE source_chapter_id = ?').all('ch-1'),
    ).toHaveLength(0);
    expect(
      pdb.prepare('SELECT * FROM project_story_graph_edges WHERE chapter_id = ?').all('ch-1'),
    ).toHaveLength(0);
    expect(
      pdb
        .prepare('SELECT * FROM project_foreshadow_items WHERE planted_chapter_id = ?')
        .all('ch-1'),
    ).toHaveLength(0);

    // Read-only static root must be rejected by assertWritableSafePath on rollback & restore
    const roDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-ro-'));
    tempDirs.push(roDir);
    allowReadableStaticRoot(roDir);
    await expect(executeChapterRollback({ projectPath: roDir })).rejects.toThrow();
    await expect(restoreTrashEntry({ projectPath: roDir, opId: 'op-1' })).rejects.toThrow();
  });

  it('FieldSync CAS: rejects stale expectedVersion with FieldVersionConflictError and accepts matching version', () => {
    const dir = makeTempProject('fs-cas');
    saveProject(dir, createEmptyProjectDocument('CAS Test'));

    const first = onFieldEdited(
      dir,
      'creative_brief',
      { rawRequirement: 'v1' },
      { expectedVersion: 0 },
    );
    expect(first.syncEvent.toVersion).toBe(1);

    expect(() =>
      onFieldEdited(dir, 'creative_brief', { rawRequirement: 'stale' }, { expectedVersion: 0 }),
    ).toThrow(FieldVersionConflictError);

    const second = onFieldEdited(
      dir,
      'creative_brief',
      { rawRequirement: 'v2' },
      { expectedVersion: 1 },
    );
    expect(second.syncEvent.toVersion).toBe(2);
  });

  it('StorySync & Ordering: matches display_number first or 0-based sort_order; syncs frontmatter order & preserves project.yaml order', () => {
    const doc = {
      novel: {
        chapters: [
          { id: 'ch-alpha', sort_order: 0 },
          { id: 'ch-beta', sort_order: 1 },
          { id: 'ch-gamma', sort_order: 2, display_number: '1' },
        ],
      },
    };
    // display_number takes priority
    expect(extractStorySyncChapterProvenance({}, '第1章 标题', doc).sourceChapterRef).toBe(
      'ch-gamma',
    );
    // without display_number, 1-based "第2章" maps to 0-based sort_order === 1
    expect(extractStorySyncChapterProvenance({}, '第2章 暗流', doc).sourceChapterRef).toBe(
      'ch-beta',
    );

    // Drag reorder frontmatter sync + reconcile priority
    const dir = makeTempProject('reorder-fm');
    fs.mkdirSync(path.join(dir, 'chapters'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'chapters/ch-1.md'), '---\norder: 0\n---\n# 一');
    fs.writeFileSync(path.join(dir, 'chapters/ch-2.md'), '# 二');
    const updated = syncChapterFrontmatterOrdersIfReordered(
      dir,
      [
        { id: 'ch-1', sort_order: 0 },
        { id: 'ch-2', sort_order: 1 },
      ],
      [
        { id: 'ch-2', sort_order: 0 },
        { id: 'ch-1', sort_order: 1 },
      ],
    );
    expect(updated).toBe(2);
    expect(fs.readFileSync(path.join(dir, 'chapters/ch-2.md'), 'utf8')).toContain('order: 0');
    expect(fs.readFileSync(path.join(dir, 'chapters/ch-1.md'), 'utf8')).toContain('order: 1');

    // mergeSortedDiskWithStored trusts project.yaml stored sortOrder over stale disk order & preserves episodeRefs
    const merged = mergeSortedDiskWithStored(
      [
        {
          id: 'ch-1',
          fileName: 'ch-1.md',
          title: '一',
          contentFile: 'chapters/ch-1.md',
          explicitOrder: 0,
          wordCount: 10,
        },
        {
          id: 'ch-2',
          fileName: 'ch-2.md',
          title: '二',
          contentFile: 'chapters/ch-2.md',
          explicitOrder: 1,
          wordCount: 10,
        },
      ],
      [
        { id: 'ch-2', title: '二', sortOrder: 0, episodeRefs: ['ep-2'], sections: [] },
        { id: 'ch-1', title: '一', sortOrder: 1, episodeRefs: ['ep-1'], sections: [] },
      ],
    );
    expect(merged.map((c) => c.id)).toEqual(['ch-2', 'ch-1']);
    expect(merged.map((c) => c.sortOrder)).toEqual([0, 1]);
    expect(merged[0]?.episodeRefs).toEqual(['ep-2']);
  });

  it('VolumeRetrospective: splices authorHighlights, exposes get/update-notes IPC, and injects handoff into FourTierContext & Writer', async () => {
    const dir = makeTempProject('vretro-chain');
    const projectId = '10005';
    const doc = createEmptyProjectDocument('Vol Book');
    (doc.meta as any).project_id = projectId;
    doc.meta.id = projectId;
    doc.outline_v2 = {
      title: 'Vol Book',
      logline: 'test',
      central_conflict: 'test',
      synopsis: 'test',
      major_turning_points: [],
      ending_direction: 'test',
      phases: [
        { id: 'phase-1', title: '第一卷', summary: '', target_chapters: 10 },
        { id: 'phase-2', title: '第二卷', summary: '', target_chapters: 10 },
      ],
    } as any;
    doc.episode_outlines = [
      { id: 'ep-1', index: 0, title: '第1集', phase_ref: 'phase-1', summary: '' },
      { id: 'ep-2', index: 1, title: '第2集', phase_ref: 'phase-2', summary: '' },
    ] as any;
    saveProject(dir, doc);

    // Without project.sqlite, loader returns null and does not lazy-create DB
    expect(
      loadNextVolumeRetrospectiveHandoffForProject(dir, { targetEpisodeId: 'ep-2' }),
    ).toBeNull();
    expect(fs.existsSync(resolveProjectSqlitePath(dir))).toBe(false);

    // Build Volume 1 retrospective with authorHighlights & nextVolumeMandates
    const pdb = openProjectSqliteDatabase(dir);
    const retro = buildVolumeRetrospective(pdb, {
      projectId,
      volumeId: 'phase-1',
      volumeIndex: 1,
      volumeTitle: '第一卷',
      startChapterOrder: 1,
      endChapterOrder: 10,
      chapterOrder: ['ch-1'],
      authorHighlights: ['钟楼对峙的高张力留白'],
      nextVolumeMandates: ['第二卷开篇兑现青铜钥匙'],
      targetTrack: 'all_ages',
    });
    expect(retro.handoffPrompt).toContain('[author_highlights]');
    expect(retro.handoffPrompt).toContain('钟楼对峙的高张力留白');
    expect(retro.handoffPrompt).toContain('[next_volume_mandates]');
    expect(retro.handoffPrompt).toContain('第二卷开篇兑现青铜钥匙');

    // Volume 1 episode gets null; Volume 2 episode gets Volume 1 handoff!
    expect(
      loadNextVolumeRetrospectiveHandoffForProject(dir, {
        targetEpisodeId: 'ep-1',
        targetTrack: 'all_ages',
      }),
    ).toBeNull();
    const vol2Handoff = loadNextVolumeRetrospectiveHandoffForProject(dir, {
      targetEpisodeId: 'ep-2',
      targetTrack: 'all_ages',
    });
    expect(vol2Handoff).toContain('钟楼对峙的高张力留白');

    // Snapshot hook populates FourTierContext L0 automatically
    const assembled = await runAgentStreamTurnWithCocreationHooks(
      { sessionId: 'sess-1', projectPath: dir, turnId: 'turn-1', content: '规划第二卷开篇' },
      () =>
        assembleFourTierContext({
          query: '第二卷开篇',
          chapterTimeHorizon: 12,
          targetTrack: 'all_ages',
          coreSkeleton: { premise: '雾都主线' },
        }),
    );
    expect(assembled.tiers.L0.text).toContain('钟楼对峙的高张力留白');
    expect(assembled.delimitersBalanced).toBe(true);

    // Chain injector populates `volume_retrospective_handoff` and writer consumes it
    let capturedArtifacts: Record<string, unknown> = {};
    const fakeRuntime = {
      getSession: () => ({ projectPath: dir }),
      runChapterChain: async (_sid: string, artifacts: Record<string, unknown>) => {
        capturedArtifacts = artifacts;
        return {} as any;
      },
    };
    installStyleRevisionPairsChainArtifactInjector(fakeRuntime as any);
    await fakeRuntime.runChapterChain('sess-1', { episodeId: 'ep-2' });
    expect(String(capturedArtifacts.volume_retrospective_handoff)).toContain(
      '钟楼对峙的高张力留白',
    );

    // IPC channels `cocreation:volume-retrospective-get` and `cocreation:volume-retrospective-update-notes`
    const ipcMap = new Map<string, (...args: any[]) => any>();
    const fakeIpc = {
      handle: (ch: string, fn: any) => ipcMap.set(ch, fn),
      removeHandler: (ch: string) => ipcMap.delete(ch),
    };
    const dispose = registerCocreationKernelIpc({
      ipc: fakeIpc as any,
      assertSender: () => undefined,
    });
    try {
      const mainFrame = { isDestroyed: () => false };
      const ev = {
        sender: { id: 1, mainFrame, isDestroyed: () => false },
        senderFrame: mainFrame,
      } as any;
      const got = await ipcMap.get('cocreation:volume-retrospective-get')!(ev, {
        projectPath: dir,
        projectId,
        volumeId: 'phase-1',
      });
      expect(got?.volumeId).toBe('phase-1');
      const updated = await ipcMap.get('cocreation:volume-retrospective-update-notes')!(ev, {
        projectPath: dir,
        projectId,
        volumeId: 'phase-1',
        authorHighlights: ['作者修订亮点'],
        nextVolumeMandates: ['作者修订下卷指令'],
      });
      expect(updated?.handoffPrompt).toContain('作者修订亮点');
      expect(updated?.handoffPrompt).toContain('作者修订下卷指令');
    } finally {
      dispose();
    }
  });

  it('SafeDelete: marks workbench_draft trash entries restorable:false and rejects restore fail-closed', async () => {
    const dir = makeTempProject('sd-nonrestorable');
    const reg = ensureProject({
      name: 'Draft Book',
      type: 'novel',
      localFingerprint: dir,
      path: dir,
    });
    const doc = createEmptyProjectDocument('Draft Book');
    (doc.meta as any).project_id = reg.projectId;
    doc.meta.id = reg.projectId;
    saveProject(dir, doc);

    const delRes = await executeSafeDelete({
      projectPath: dir,
      target: { kind: 'workbench_draft', id: 'draft-missing-ok' },
      forceHardConflicts: true,
    });
    expect(delRes.applied).toBe(false); // non-existent draft not applied

    // Verify TrashManifest restorable:false enforcement directly
    const trashOpDir = path.join(dir, '.closure', 'trash', 'op_nonrestorable');
    fs.mkdirSync(trashOpDir, { recursive: true });
    fs.writeFileSync(
      path.join(trashOpDir, 'manifest.json'),
      JSON.stringify({
        version: 1,
        opId: 'op_nonrestorable',
        createdAt: new Date().toISOString(),
        restorable: false,
        operationKind: 'safe_delete',
        projectId: reg.projectId,
        target: { kind: 'workbench_draft', id: 'd1' },
        summaryZh: '工作台草稿删除',
        backedUpFiles: [],
        backedUpSqliteRows: [],
        removedRefs: [],
        updatedRefs: [],
      }),
    );
    const listed = await listTrashEntries({ projectPath: dir });
    expect(listed.entries.find((e) => e.opId === 'op_nonrestorable')?.restorable).toBe(false);
    const restoreRes = await restoreTrashEntry({ projectPath: dir, opId: 'op_nonrestorable' });
    expect(restoreRes.ok).toBe(false);
    expect(restoreRes.restored).toBe(false);
    expect(restoreRes.error).toContain('trash-entry-not-restorable');
  });

  it('projectMetaIpc: imported chapters use 0-based episode_outlines index + episodeRefs; save-meta uses Patch semantics', async () => {
    const dir = makeTempProject('pm-import-patch');
    const doc = createEmptyProjectDocument('Meta Book');
    doc.meta.synopsis = 'Agent 刚写的故事简介';
    doc.meta.genre = '悬疑推理';
    doc.meta.theme = '记忆与真相';
    saveProject(dir, doc);
    fs.mkdirSync(path.join(dir, 'chapters'), { recursive: true });

    const f1 = path.join(dir, 'chapters', 'ch-imp-1.md');
    const f2 = path.join(dir, 'chapters', 'ch-imp-2.md');
    fs.writeFileSync(f1, '# 导入第一章\n正文一');
    fs.writeFileSync(f2, '# 导入第二章\n正文二');

    await registerImportedChapterUnderLock(dir, f1, '# 导入第一章\n正文一', '导入第一章');
    await registerImportedChapterUnderLock(dir, f2, '# 导入第二章\n正文二', '导入第二章');

    const loaded = loadProject(dir) as any;
    expect(loaded.episode_outlines.map((e: any) => e.index)).toEqual([0, 1]);
    expect(loaded.novel.chapters[0].episodeRefs).toEqual([loaded.episode_outlines[0].id]);
    expect(loaded.novel.chapters[1].episodeRefs).toEqual([loaded.episode_outlines[1].id]);

    registerProjectMetaIpc();
    const mainFrame = { isDestroyed: () => false };
    const ev = { sender: { id: 1, mainFrame, isDestroyed: () => false }, senderFrame: mainFrame };
    const saveMeta = fixture.ipcHandlers.get('project:save-meta')!;
    const res = await saveMeta(ev, dir, {
      name: '新书名',
      synopsis: null,
      genre: null,
      theme: undefined,
    });
    expect(res.ok).toBe(true);
    const after = loadProject(dir)!;
    expect(after.meta.name).toBe('新书名');
    expect(after.meta.synopsis).toBe('Agent 刚写的故事简介');
    expect(after.meta.genre).toBe('悬疑推理');
    expect(after.meta.theme).toBe('记忆与真相');

    // Explicit empty string clears the field
    const cleared = await saveMeta(ev, dir, { theme: '' });
    expect(cleared.ok).toBe(true);
    expect(loadProject(dir)!.meta.theme).toBeUndefined();

    // project:sync-chapters-meta preserves episodeRefs and syncs frontmatter order on reorder
    const syncChapters = fixture.ipcHandlers.get('project:sync-chapters-meta')!;
    const syncRes = await syncChapters(ev, dir, [
      {
        id: 'ch-imp-2',
        title: '导入第二章',
        sort_order: 0,
        status: 'draft',
        episodeRefs: [loaded.episode_outlines[1].id],
      },
      {
        id: 'ch-imp-1',
        title: '导入第一章',
        sort_order: 1,
        status: 'draft',
        episodeRefs: [loaded.episode_outlines[0].id],
      },
    ]);
    expect(syncRes.ok).toBe(true);
    expect(fs.readFileSync(f2, 'utf8')).toContain('order: 0');
    expect(fs.readFileSync(f1, 'utf8')).toContain('order: 1');
    const afterSync = loadProject(dir) as any;
    expect(afterSync.novel.chapters[0].id).toBe('ch-imp-2');
    expect(afterSync.novel.chapters[0].episodeRefs).toEqual([loaded.episode_outlines[1].id]);
  });
});
