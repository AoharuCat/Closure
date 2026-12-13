import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import * as yaml from 'yaml';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import {
  compileSharedStoryContext,
  getLiveStoryWatermark,
  setLiveStoryRadarHostProvider,
} from '../src/context/sharedStoryContext';
import {
  dispatchEpisodePlannerTool,
  dispatchStoryPlannerTool,
} from '../src/tool/dispatch-planners';
import { registry } from '../src/tool/registry';
import { registerBuiltinTools } from '../src/tool/builtin';
import { rmBestEffort } from './rmBestEffort';

const req = createRequire(import.meta.url);
const BetterSqlite3 = req('better-sqlite3') as typeof import('better-sqlite3');

function writeMinimalProjectYaml(projectPath: string, overrides?: Record<string, unknown>) {
  const doc = {
    meta: { id: 'work-r10', name: '雪原钟塔', logline: '极北守夜人重建失落钟塔' },
    creative_brief: {
      genres: ['奇幻'],
      bookDistributionProfile: 'public_serialized',
      content_rating: 'general',
    },
    asset_cards: [
      { id: 'char-lin', type: 'character', name: '林夜', importance: 'S', summary: '北境守夜人' },
      { id: 'loc-tower', type: 'location', name: '雪原钟塔', summary: '古钟塔遗址' },
    ],
    episode_outlines: [
      { id: 'ep-1', index: 0, title: '第一章 雪夜启程', status: 'completed' },
      { id: 'ep-2', index: 1, title: '第二章 钟塔残骸', status: 'planned' },
    ],
    novel: {
      chapters: [
        {
          id: 'ch-1',
          order: 1,
          episode_ref: 'ep-1',
          title: '第一章 雪夜启程',
          status: 'completed',
          sections: [{ id: 's1', content_file: 'chapters/ch-1.md' }],
        },
      ],
    },
    ...overrides,
  };
  mkdirSync(path.join(projectPath, 'chapters'), { recursive: true });
  writeFileSync(path.join(projectPath, 'chapters', 'ch-1.md'), '风雪漫过钟塔石阶。', 'utf8');
  writeFileSync(path.join(projectPath, 'project.yaml'), yaml.stringify(doc), 'utf8');
  return doc;
}

/**
 * Seeds real 0.5.0 SQLite databases using exact production DDL:
 * - `.closure/project.sqlite` (`project_chapter_archives`, `project_temporal_facts`,
 *   `closure_world_patch`, `closure_world_custom_table`, `closure_world_custom_row`)
 * - `.closure/inquiry/inquiry.sqlite` (`inquiry_runs`)
 * - `.closure/runtime/pi-durable.sqlite` (`closure_pi_workbench_drafts`)
 */
function seedReal050SqliteDatabases(projectPath: string): {
  projectDbPath: string;
  inquiryDbPath: string;
  piDurableDbPath: string;
} {
  const wsDir = path.join(projectPath, WORKSPACE_DIRECTORY_NAME);
  const inquiryDir = path.join(wsDir, 'inquiry');
  const runtimeDir = path.join(wsDir, 'runtime');
  mkdirSync(inquiryDir, { recursive: true });
  mkdirSync(runtimeDir, { recursive: true });

  const projectDbPath = path.join(wsDir, 'project.sqlite');
  const pdb = new BetterSqlite3(projectDbPath);
  pdb.pragma('journal_mode = WAL');
  pdb.exec(`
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

    CREATE TABLE IF NOT EXISTS closure_world_patch (
      id                TEXT PRIMARY KEY,
      slice_id          TEXT NOT NULL,
      project_id        TEXT NOT NULL,
      subject_id        TEXT NOT NULL,
      path              TEXT NOT NULL,
      op                TEXT NOT NULL CHECK(op IN ('replace','increment','remove','append')),
      value             TEXT,
      axis              TEXT NOT NULL,
      source            TEXT NOT NULL CHECK(source IN ('derived','amendment')),
      summary           TEXT,
      evidence_scene_id TEXT
    );

    CREATE TABLE IF NOT EXISTS closure_world_custom_table (
      project_id  TEXT NOT NULL,
      table_id    TEXT NOT NULL,
      schema_json TEXT NOT NULL,
      updated_at  TEXT NOT NULL,
      PRIMARY KEY (project_id, table_id)
    );

    CREATE TABLE IF NOT EXISTS closure_world_custom_row (
      project_id  TEXT NOT NULL,
      table_id    TEXT NOT NULL,
      row_id      TEXT NOT NULL,
      data_json   TEXT NOT NULL,
      sort_order  INTEGER NOT NULL DEFAULT 0,
      updated_at  TEXT NOT NULL,
      PRIMARY KEY (project_id, table_id, row_id)
    );

    INSERT INTO project_chapter_archives
      (chapter_id, project_id, chapter_order, rating_scope, title, summary_text, updated_at_ms)
    VALUES
      ('ch-1', '00001', 1, 'general', '第一章 雪夜启程', '林夜在暴风雪中独自登上雪原钟塔点燃烽火', 1700000001000),
      ('ch-r18', '00001', 2, 'adult_only', '成人间章', '绝密R18成人间章内容不应进入全龄雷达', 1700000002000);

    INSERT INTO project_temporal_facts
      (fact_id, project_id, subject_key, subject_name, predicate, fact_kind, value, status, locked, rating_scope, created_at_ms, updated_at_ms)
    VALUES
      ('fact-1', '00001', 'char-lin', '林夜', 'left_arm_status', 'state', '左臂霜毒已暂时封印', 'confirmed', 1, 'general', 1700000001000, 1700000001000),
      ('fact-loc', '00001', 'char-lin', '林夜', 'location', 'state', 'subject://loc-tower', 'confirmed', 0, 'general', 1700000001000, 1700000001000),
      ('fact-r18', '00001', 'char-lin', '林夜', 'secret_intimacy', 'state', '仅限成人轨私密羁绊状态', 'confirmed', 1, 'adult_only', 1700000002000, 1700000002000),
      ('fact-sup', '00001', 'char-lin', '林夜', 'old_weapon', 'state', '已废弃的旧断剑', 'superseded', 0, 'general', 1700000000000, 1700000000000);

    INSERT INTO closure_world_patch
      (id, slice_id, project_id, subject_id, path, op, value, axis, source, summary)
    VALUES
      ('p-1', 'ep-1:10', '00001', 'loc-tower', '/structural_integrity', 'replace', '"受损40%"', 'world', 'amendment', '钟塔东侧承重墙在雷暴后开裂');

    INSERT INTO closure_world_custom_table (project_id, table_id, schema_json, updated_at)
    VALUES
      ('00001', 'tbl-garrison', '{"tableId":"tbl-garrison","name":"钟塔守备面板","category":"faction_economy"}', '2026-11-26T08:00:00Z'),
      ('00001', 'tbl-adult-bond', '{"tableId":"tbl-adult-bond","name":"成人私密好感表","category":"custom","ratingScope":"adult_only"}', '2026-11-26T08:00:00Z');

    INSERT INTO closure_world_custom_row (project_id, table_id, row_id, data_json, sort_order, updated_at)
    VALUES
      ('00001', 'tbl-garrison', 'tower-north', '{"fuel":"82%","watchmen":14}', 0, '2026-11-26T08:00:00Z'),
      ('00001', 'tbl-adult-bond', 'secret-row', '{"intimacy":"R18_ONLY_SECRET"}', 0, '2026-11-26T08:00:00Z');
  `);
  pdb.close();

  const inquiryDbPath = path.join(inquiryDir, 'inquiry.sqlite');
  const idb = new BetterSqlite3(inquiryDbPath);
  idb.pragma('journal_mode = WAL');
  idb.exec(`
    CREATE TABLE IF NOT EXISTS inquiry_runs (
      run_id TEXT PRIMARY KEY,
      project_path TEXT NOT NULL,
      slug TEXT NOT NULL,
      mode TEXT NOT NULL,
      title TEXT NOT NULL,
      root_question TEXT NOT NULL,
      genre_preset TEXT NOT NULL,
      scale_preset TEXT NOT NULL,
      status TEXT NOT NULL,
      current_phase TEXT NOT NULL,
      artifact_dir_rel_path TEXT NOT NULL,
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL
    );
    INSERT INTO inquiry_runs
      (run_id, project_path, slug, mode, title, root_question, genre_preset, scale_preset, status, current_phase, artifact_dir_rel_path, created_at_ms, updated_at_ms)
    VALUES
      ('inq-01', '${projectPath.replace(/'/g, "''")}', 'bell-acoustics', 'research', '极寒钟声传播考据', '零下四十度金属古钟传声极限', 'fantasy', 'medium', 'completed', 'settled', '.closure/inquiry/runs/inq-01', 1700000001000, 1700000005000);
  `);
  idb.close();

  const piDurableDbPath = path.join(runtimeDir, 'pi-durable.sqlite');
  const ddb = new BetterSqlite3(piDurableDbPath);
  ddb.pragma('journal_mode = WAL');
  ddb.exec(`
    CREATE TABLE IF NOT EXISTS closure_pi_workbench_drafts (
      work_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      draft_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      record_json TEXT NOT NULL,
      PRIMARY KEY(work_id, session_id, draft_id, version)
    ) STRICT;
    INSERT INTO closure_pi_workbench_drafts VALUES
      ('work-r10', 'sess-1', 'draft-1', 1, '${JSON.stringify({ id: 'draft-1', title: '旧版已覆盖草稿标题', status: 'draft', deleted: false, excluded: false, updatedAtMs: 1700000001000 })}'),
      ('work-r10', 'sess-1', 'draft-1', 2, '${JSON.stringify({ id: 'draft-1', title: '第二卷钟塔守城推演草稿', status: 'draft', deleted: false, excluded: false, updatedAtMs: 1700000002000 })}'),
      ('work-r10', 'sess-1', 'draft-del', 1, '${JSON.stringify({ id: 'draft-del', title: '已删除草稿不应出现', status: 'draft', deleted: true, excluded: false, updatedAtMs: 1700000003000 })}'),
      ('work-r10', 'sess-1', 'draft-r18', 1, '${JSON.stringify({ id: 'draft-r18', title: '成人私密草稿不应泄露', status: 'draft', deleted: false, excluded: false, ratingScope: 'adult_only', updatedAtMs: 1700000004000 })}');
  `);
  ddb.close();

  return { projectDbPath, inquiryDbPath, piDurableDbPath };
}

describe('Round 10 Macro P1-3 — 0.5.0 SQLite LiveStoryRadar probe, dual-track isolation & watermark', () => {
  let projectPath = '';

  beforeEach(() => {
    projectPath = mkdtempSync(path.join(os.tmpdir(), 'round10-radar-db-'));
    registry.__clearForTest();
    registerBuiltinTools();
    setLiveStoryRadarHostProvider(undefined);
  });

  afterEach(() => {
    setLiveStoryRadarHostProvider(undefined);
    registry.__clearForTest();
    rmBestEffort(projectPath);
    vi.restoreAllMocks();
  });

  it('(a) reads all 5 L1 LiveStoryRadar summaries and world_state_snapshot from real 0.5.0 project.sqlite + inquiry.sqlite + pi-durable.sqlite', async () => {
    writeMinimalProjectYaml(projectPath);
    seedReal050SqliteDatabases(projectPath);

    const ctx = await compileSharedStoryContext({
      projectPath,
      targetEpisodeId: 'ep-2',
      targetOrdinal: 2,
      includeL2: true,
    });

    // 1. calendarAndRecentSummaries from project_chapter_archives
    expect(ctx.l1LiveStoryRadar.calendarAndRecentSummaries).toContain(
      '林夜在暴风雪中独自登上雪原钟塔点燃烽火',
    );
    // 2. worldStateAndDirtyWarning from project_temporal_facts + closure_world_patch (excluding superseded)
    expect(ctx.l1LiveStoryRadar.worldStateAndDirtyWarning).toContain('左臂霜毒已暂时封印');
    expect(ctx.l1LiveStoryRadar.worldStateAndDirtyWarning).toContain('钟塔东侧承重墙在雷暴后开裂');
    expect(ctx.l1LiveStoryRadar.worldStateAndDirtyWarning).not.toContain('已废弃的旧断剑');
    // 3. customWorldTablesSummary + L2 HUD from closure_world_custom_table / closure_world_custom_row
    expect(ctx.l1LiveStoryRadar.customWorldTablesSummary).toContain(
      '钟塔守备面板 (tbl-garrison, 类型=faction_economy, 行数=1)',
    );
    expect(ctx.l2TacticalSlice?.asOfTWorldAndTableHud).toContain('watchmen');
    // 4. workbenchDraftsSummary from closure_pi_workbench_drafts (latest version only, excluding deleted)
    expect(ctx.l1LiveStoryRadar.workbenchDraftsSummary).toContain('第二卷钟塔守城推演草稿');
    expect(ctx.l1LiveStoryRadar.workbenchDraftsSummary).not.toContain('旧版已覆盖草稿标题');
    expect(ctx.l1LiveStoryRadar.workbenchDraftsSummary).not.toContain('已删除草稿不应出现');
    // 5. deepInquirySummary from .closure/inquiry/inquiry.sqlite inquiry_runs
    expect(ctx.l1LiveStoryRadar.deepInquirySummary).toContain('极寒钟声传播考据');
    expect(ctx.l1LiveStoryRadar.deepInquirySummary).toContain('零下四十度金属古钟传声极限');

    // dispatch-planners hydrates world_state_snapshot from real 0.5.0 SQLite
    const runAgentWithExplicitSystem = vi.fn(async () => ({ content: '# 规划草案\n钟塔防线规划' }));
    const toolCtx = {
      sessionId: 'sess-r10',
      projectPath,
      abort: new AbortController().signal,
      skillExecutor: {
        runAgentWithExplicitSystem,
        executeSkillByName: vi.fn(),
        runSubagent: vi.fn(),
        runChapterChain: vi.fn(),
      },
    };
    const storyRes = await dispatchStoryPlannerTool.execute(
      { intent: '规划第二卷钟塔守城' },
      toolCtx as never,
    );
    expect(storyRes.metadata).toMatchObject({ ok: true });
    const storyVars = runAgentWithExplicitSystem.mock.calls[0]![2] as Record<string, string>;
    expect(storyVars.world_state_snapshot).toContain('左臂霜毒已暂时封印');
    expect(storyVars.world_state_snapshot).toContain('钟塔东侧承重墙在雷暴后开裂');
    expect(storyVars.world_state_snapshot).toContain('钟塔守备面板');

    const epRes = await dispatchEpisodePlannerTool.execute(
      { intent: '细化第二集' },
      toolCtx as never,
    );
    expect(epRes.metadata).toMatchObject({ ok: true });
    const epVars = runAgentWithExplicitSystem.mock.calls[1]![2] as Record<string, string>;
    expect(epVars.world_state_snapshot).toContain('左臂霜毒已暂时封印');
    expect(epVars.world_state_snapshot).toContain('钟塔守备面板');
  });

  it('(b) advances getLiveStoryWatermark immediately when .closure/project.sqlite, -wal, or .closure/inquiry/inquiry.sqlite changes', async () => {
    writeMinimalProjectYaml(projectPath);
    const { projectDbPath, inquiryDbPath } = seedReal050SqliteDatabases(projectPath);

    const wm1 = await getLiveStoryWatermark(projectPath);

    // Open project.sqlite in WAL mode, disable autocheckpoint so changes stay in `-wal`!
    const pdb = new BetterSqlite3(projectDbPath);
    pdb.pragma('journal_mode = WAL');
    pdb.pragma('wal_autocheckpoint = 0');
    pdb
      .prepare(
        `INSERT INTO project_chapter_archives
         (chapter_id, project_id, chapter_order, rating_scope, title, summary_text, updated_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run('ch-2', '00001', 2, 'general', '第二章 钟塔残骸', '发现地底暖炉遗址', Date.now());
    expect(existsSync(`${projectDbPath}-wal`)).toBe(true);

    const wm2 = await getLiveStoryWatermark(projectPath);
    expect(wm2.digest).not.toBe(wm1.digest);
    pdb.close();

    // Now write a new DeepInquiry run into `.closure/inquiry/inquiry.sqlite`
    const wm3 = await getLiveStoryWatermark(projectPath);
    const idb = new BetterSqlite3(inquiryDbPath);
    idb.pragma('journal_mode = WAL');
    idb.pragma('wal_autocheckpoint = 0');
    idb
      .prepare(
        `INSERT INTO inquiry_runs
         (run_id, project_path, slug, mode, title, root_question, genre_preset, scale_preset, status, current_phase, artifact_dir_rel_path, created_at_ms, updated_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        'inq-02',
        projectPath,
        'furnace-fuel',
        'research',
        '地底暖炉燃料考据',
        '极寒煤油储备消耗速率',
        'fantasy',
        'small',
        'completed',
        'settled',
        '.closure/inquiry/runs/inq-02',
        Date.now(),
        Date.now() + 10,
      );

    const wm4 = await getLiveStoryWatermark(projectPath);
    expect(wm4.digest).not.toBe(wm3.digest);
    idb.close();
  });

  it('(c) stays strictly read-only on an empty project directory (creates zero files/WALs and leaks zero handles)', async () => {
    const emptyDir = mkdtempSync(path.join(os.tmpdir(), 'round10-radar-empty-'));
    try {
      const wm = await getLiveStoryWatermark(emptyDir);
      expect(wm.chaptersWrittenCount).toBe(0);

      const ctx = await compileSharedStoryContext({ projectPath: emptyDir, includeL2: true });
      expect(ctx.l1LiveStoryRadar.calendarAndRecentSummaries).toBe('');
      expect(ctx.l1LiveStoryRadar.worldStateAndDirtyWarning).toBe('');
      expect(ctx.l1LiveStoryRadar.customWorldTablesSummary).toBe('');
      expect(ctx.l1LiveStoryRadar.workbenchDraftsSummary).toBe('');
      expect(ctx.l1LiveStoryRadar.deepInquirySummary).toBe('');

      // Zero files or `.closure/` created on disk!
      expect(readdirSync(emptyDir)).toEqual([]);
      expect(existsSync(path.join(emptyDir, WORKSPACE_DIRECTORY_NAME))).toBe(false);
    } finally {
      rmBestEffort(emptyDir);
    }
  });

  it('(d) enforces Fail-Closed dual-track isolation: filters rating_scope=adult_only in all-ages context while allowing in adult context', async () => {
    writeMinimalProjectYaml(projectPath);
    seedReal050SqliteDatabases(projectPath);

    // All-ages context (bookDistributionProfile = public_serialized -> allowAdult = false)
    const generalCtx = await compileSharedStoryContext({
      projectPath,
      targetEpisodeId: 'ep-2',
      targetOrdinal: 2,
      includeL2: true,
    });
    expect(generalCtx.formattedL1).toContain('林夜在暴风雪中独自登上雪原钟塔点燃烽火');
    expect(generalCtx.formattedL1).not.toContain('绝密R18成人间章内容不应进入全龄雷达');
    expect(generalCtx.formattedL1).not.toContain('仅限成人轨私密羁绊状态');
    expect(generalCtx.formattedL1).not.toContain('成人私密好感表');
    expect(generalCtx.formattedL1).not.toContain('成人私密草稿不应泄露');
    expect(generalCtx.formattedL2).not.toContain('R18_ONLY_SECRET');

    // Explicit adult-track context (allowAdult = true) allows adult_only rows
    const adultCtx = await compileSharedStoryContext({
      projectPath,
      targetEpisodeId: 'ep-2',
      targetOrdinal: 2,
      includeL2: true,
      scope: { allowAdult: true },
    });
    expect(adultCtx.formattedL1).toContain('绝密R18成人间章内容不应进入全龄雷达');
    expect(adultCtx.formattedL1).toContain('仅限成人轨私密羁绊状态');
    expect(adultCtx.formattedL1).toContain('成人私密好感表');
    expect(adultCtx.formattedL1).toContain('成人私密草稿不应泄露');
    expect(adultCtx.formattedL2).toContain('R18_ONLY_SECRET');
  });
});
