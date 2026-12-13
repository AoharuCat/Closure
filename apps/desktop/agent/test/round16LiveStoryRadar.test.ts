import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import * as yaml from 'yaml';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import {
  compileSharedStoryContext,
  setLiveStoryRadarHostProvider,
  type LiveStoryRadarQueryOptions,
} from '../src/context/sharedStoryContext';
import { rmBestEffort } from './rmBestEffort';

const req = createRequire(import.meta.url);
const BetterSqlite3 = req('better-sqlite3') as typeof import('better-sqlite3');

const tempDirs: string[] = [];

function createFixtureProject(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'r16-live-radar-'));
  tempDirs.push(dir);
  mkdirSync(path.join(dir, 'chapters'), { recursive: true });
  writeFileSync(path.join(dir, 'chapters', 'ch-1.md'), '第一章正文。', 'utf8');
  const doc = {
    meta: { id: 'work-r16', name: '雪原钟塔' },
    creative_brief: { bookDistributionProfile: 'public_serialized', content_rating: 'general' },
    asset_cards: [
      { id: 'char-hero', type: 'character', name: '林夜', importance: 'S', summary: '守夜人' },
    ],
    episode_outlines: [
      { id: 'ep-1', index: 0, title: '第一章' },
      { id: 'ep-2', index: 1, title: '第二章' },
    ],
    novel: {
      chapters: [
        {
          id: 'ch-1',
          order: 1,
          episode_ref: 'ep-1',
          title: '第一章',
          sections: [{ id: 's1', content_file: 'chapters/ch-1.md' }],
        },
      ],
    },
    cognition_state: {
      secrets: [
        {
          id: 'sec-1',
          title: '仅反派知道的秘密',
          visibility: 'character',
          known_by: ['char-rival'],
        },
        {
          id: 'sec-2',
          title: '公开秘密 <!-- ADULT_ONLY -->成人隐秘<!-- /ADULT_ONLY -->',
          visibility: 'public',
          known_by: ['char-hero'],
        },
      ],
    },
  };
  writeFileSync(path.join(dir, 'project.yaml'), yaml.stringify(doc), 'utf8');
  return dir;
}

afterEach(() => {
  setLiveStoryRadarHostProvider(undefined);
  while (tempDirs.length > 0) rmBestEffort(tempDirs.pop()!);
});

describe('Round 16 LiveStoryRadar host provider option propagation and reader POV isolation', () => {
  it('propagates allowAdult, pov, episodeId, and chapterOrdinal to all 4 radar host providers', async () => {
    const projectPath = createFixtureProject();
    const calls: Record<string, LiveStoryRadarQueryOptions | undefined> = {};

    setLiveStoryRadarHostProvider({
      summarizeWorldStateWithAmendmentsForRadar: vi.fn((_p, opts) => {
        calls.world = opts;
        return '世界状态正常';
      }),
      summarizeCustomWorldTablesForRadar: vi.fn((_p, opts) => {
        calls.tables = opts;
        return '系统表正常';
      }),
      summarizeDeepInquiryForRadar: vi.fn((_p, opts) => {
        calls.inquiry = opts;
        return ['考据正常'];
      }),
      summarizeWorkbenchDraftsForRadar: vi.fn((_p, _sid, opts) => {
        calls.drafts = opts;
        return ['草稿正常'];
      }),
    });

    const compiled = await compileSharedStoryContext({
      projectPath,
      sessionId: 'sess-1',
      targetEpisodeId: 'ep-1',
      scope: { pov: 'character:char-hero', maxChapterOrdinal: 1, allowAdult: false },
    });

    const expected = {
      episodeId: 'ep-1',
      chapterOrdinal: 1,
      pov: 'character:char-hero',
      allowAdult: false,
    };
    expect(calls.world).toEqual(expected);
    expect(calls.tables).toEqual(expected);
    expect(calls.inquiry).toEqual(expected);
    expect(calls.drafts).toEqual(expected);
    expect(compiled.l1LiveStoryRadar.cognitionAndSecretsWatchlist).not.toContain(
      '仅反派知道的秘密',
    );
    expect(compiled.l1LiveStoryRadar.cognitionAndSecretsWatchlist).not.toContain('成人隐秘');
    expect(compiled.l1LiveStoryRadar.cognitionAndSecretsWatchlist).toContain('公开秘密');
  });

  it('prevents reader POV from leaking character-held secrets in cognitionAndSecretsWatchlist', async () => {
    const projectPath = createFixtureProject();
    const compiled = await compileSharedStoryContext({
      projectPath,
      targetEpisodeId: 'ep-1',
      scope: { pov: 'reader', maxChapterOrdinal: 1, allowAdult: false },
    });
    expect(compiled.l1LiveStoryRadar.cognitionAndSecretsWatchlist).toBe('');
  });

  it('does NOT fall back to sqliteProbe when host radar provider authoritatively returns empty string or empty array', async () => {
    const projectPath = createFixtureProject();
    const wsDir = path.join(projectPath, WORKSPACE_DIRECTORY_NAME);
    mkdirSync(path.join(wsDir, 'inquiry'), { recursive: true });
    mkdirSync(path.join(wsDir, 'runtime'), { recursive: true });

    const pdb = new BetterSqlite3(path.join(wsDir, 'project.sqlite'));
    pdb.exec(`
      CREATE TABLE closure_world_patch (id TEXT PRIMARY KEY, slice_id TEXT, project_id TEXT, subject_id TEXT, path TEXT, op TEXT, value TEXT, axis TEXT, source TEXT, summary TEXT);
      INSERT INTO closure_world_patch VALUES ('p1', 'ep-1:100', 'p', 'character:rival', '/secret', 'replace', '"反派心理秘密"', 'cognitive', 'derived', '秘密');
      CREATE TABLE closure_world_custom_table (project_id TEXT, table_id TEXT, schema_json TEXT, updated_at TEXT);
      INSERT INTO closure_world_custom_table VALUES ('p', 'tbl-1', '{"tableId":"tbl-1","name":"未来状态表","columns":[]}', '2026-11-26T00:00:00Z');
      CREATE TABLE closure_world_custom_row (project_id TEXT, table_id TEXT, row_id TEXT, data_json TEXT, sort_order INTEGER, updated_at TEXT);
      INSERT INTO closure_world_custom_row VALUES ('p', 'tbl-1', 'r1', '{"rowKey":"r1","values":{"gold":999}}', 0, '2026-11-26T00:00:00Z');
    `);
    pdb.close();

    const idb = new BetterSqlite3(path.join(wsDir, 'inquiry', 'inquiry.sqlite'));
    idb.exec(`
      CREATE TABLE inquiry_runs (run_id TEXT PRIMARY KEY, title TEXT, root_question TEXT, status TEXT, updated_at_ms INTEGER);
      INSERT INTO inquiry_runs VALUES ('run-1', '被宿主过滤的推演', '成人章推演问题', 'running', 1000);
    `);
    idb.close();

    const rdb = new BetterSqlite3(path.join(wsDir, 'runtime', 'pi-durable.sqlite'));
    rdb.exec(`
      CREATE TABLE closure_pi_workbench_drafts (work_id TEXT, session_id TEXT, draft_id TEXT, version INTEGER, record_json TEXT);
      INSERT INTO closure_pi_workbench_drafts VALUES ('work-r16', 's1', 'ch-12-5', 1, '{"id":"ch-12-5","title":"被宿主过滤的草稿","status":"candidate","deleted":false,"excluded":false}');
    `);
    rdb.close();

    // Authoritative empty responses from host MUST NOT fall back to sqliteProbe
    setLiveStoryRadarHostProvider({
      summarizeWorldStateWithAmendmentsForRadar: vi.fn(() => ''),
      summarizeCustomWorldTablesForRadar: vi.fn(() => ''),
      summarizeDeepInquiryForRadar: vi.fn(() => []),
      summarizeWorkbenchDraftsForRadar: vi.fn(() => []),
    });
    const filtered = await compileSharedStoryContext({
      projectPath,
      sessionId: 's1',
      targetEpisodeId: 'ep-1',
      scope: { pov: 'reader', maxChapterOrdinal: 1, allowAdult: false },
    });
    expect(filtered.l1LiveStoryRadar.worldStateAndDirtyWarning).toBe('');
    expect(filtered.l1LiveStoryRadar.customWorldTablesSummary).toBe('');
    expect(filtered.l1LiveStoryRadar.deepInquirySummary).toBe('');
    expect(filtered.l1LiveStoryRadar.workbenchDraftsSummary).toBe('');

    // True unavailability (undefined) STILL falls back to sqliteProbe cleanly
    setLiveStoryRadarHostProvider({
      summarizeWorldStateWithAmendmentsForRadar: vi.fn(() => undefined),
      summarizeCustomWorldTablesForRadar: vi.fn(() => undefined),
      summarizeDeepInquiryForRadar: vi.fn(() => undefined),
      summarizeWorkbenchDraftsForRadar: vi.fn(() => undefined),
    });
    const fallback = await compileSharedStoryContext({
      projectPath,
      sessionId: 's1',
      targetEpisodeId: 'ep-1',
      scope: { pov: 'author', maxChapterOrdinal: 1, allowAdult: true },
    });
    expect(fallback.l1LiveStoryRadar.worldStateAndDirtyWarning).toContain('character:rival');
    expect(fallback.l1LiveStoryRadar.worldStateAndDirtyWarning).toContain('秘密');
    expect(fallback.l1LiveStoryRadar.customWorldTablesSummary).toContain('未来状态表');
    expect(fallback.l1LiveStoryRadar.deepInquirySummary).toContain('被宿主过滤的推演');
    expect(fallback.l1LiveStoryRadar.workbenchDraftsSummary).toContain('被宿主过滤的草稿');
  });
});
