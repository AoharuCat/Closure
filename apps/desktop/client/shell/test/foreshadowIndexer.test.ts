import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PromiseRegistry } from '@closure/shared-contracts';
import { rmBestEffort } from './rmBestEffort';

const TEST_HOME = vi.hoisted(
  () => process.cwd() + (process.platform === 'win32' ? '\\' : '/') + 'test-tmp-foreshadow-indexer',
);

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const withHome = { ...actual, homedir: () => TEST_HOME };
  return { ...withHome, default: withHome };
});
vi.mock('electron', () => ({
  app: { getPath: () => TEST_HOME, isPackaged: false },
}));

import { closeDb, getDb } from '@closure/storage-engine/db';
import {
  closeProjectSqliteDatabase,
  openProjectSqliteDatabase,
  resolveProjectSqlitePath,
} from '@closure/storage-engine/db/projectDatabase';
import { listForeshadowItems } from '@closure/storage-engine/foreshadow/foreshadowLedgerService';
import {
  ensureForeshadowProjectionFromProjectYaml,
  projectPromiseRegistryToForeshadowRecords,
  reindexForeshadowRegistry,
} from '../main/db/foreshadowIndexer';

let sqliteUsable = true;
try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const Database = require('better-sqlite3');
  new Database(':memory:').close();
} catch {
  sqliteUsable = false;
}

const projectDir = path.join(TEST_HOME, 'proj-single-source');

const registry: PromiseRegistry = {
  promises: [
    {
      id: 'p-verified',
      title: '徽章之谜',
      summary: '神秘徽章的来历',
      status: 'open',
      importance: 0.9,
      category: 'mystery',
      volumeId: 'vol-1',
      lockedFields: ['title', 'status'],
      milestones: [
        { id: 'ms-plan', track: 'planned', beat: 'plant', episodeId: 'ep-1', chapterIndex: 0 },
        {
          id: 'ms-claimed',
          track: 'manuscript_claimed',
          beat: 'advance',
          episodeId: 'ep-2',
          chapterIndex: 1,
        },
        {
          id: 'ms-verified',
          track: 'manuscript_verified',
          beat: 'plant',
          episodeId: 'ep-2',
          chapterIndex: 1,
          sourceRef: 'ch-02',
        },
      ],
      related_asset_ids: ['asset-A'],
      source_type: 'emergent',
      related_promise_ids: [],
      tags: [],
      sourceRefs: [],
      autoFulfill: true,
    },
    {
      id: 'p-adult-first-class',
      title: '私密伏笔',
      summary: '一等成人字段',
      status: 'open',
      ratingScope: 'adult_only',
      importance: 0.5,
      related_asset_ids: [],
      source_type: 'manual',
      related_promise_ids: [],
      tags: [],
      sourceRefs: [],
      autoFulfill: true,
    },
    {
      id: 'p-adult-malformed-meta',
      title: '畸形注释伏笔',
      summary: '普通描述',
      status: 'open',
      importance: 0.4,
      notes: '<!-- closure-foreshadow-meta:{"ratingScope":',
      related_asset_ids: [],
      source_type: 'manual',
      related_promise_ids: [],
      tags: [],
      sourceRefs: [],
      autoFulfill: true,
    },
    {
      id: 'p-resolved',
      title: '已兑现',
      summary: '已回收的伏笔',
      status: 'fulfilled',
      resolvedChapter: 'ep-3',
      importance: 0.6,
      related_asset_ids: [],
      source_type: 'emergent',
      related_promise_ids: [],
      tags: [],
      sourceRefs: [],
      autoFulfill: true,
    },
  ],
  beats: [
    {
      id: 'b-legacy',
      promiseId: 'p-resolved',
      sceneRef: 'scene-1',
      episodeId: 'ep-1',
      kind: 'plant',
    },
  ],
  version: 1,
  updatedBy: 'user',
};

const sampleDoc: Record<string, unknown> = {
  meta: { id: 'proj-fs-1', name: 'Test Project' },
  episode_outlines: [
    { id: 'ep-1', index: 0, title: '第一章' },
    { id: 'ep-2', index: 1, title: '第二章' },
    { id: 'ep-3', index: 2, title: '第三章' },
  ],
  promise_registry: registry,
};

describe.runIf(sqliteUsable)(
  'foreshadowIndexer single-source projection & dead-table removal',
  () => {
    beforeAll(() => {
      mkdirSync(projectDir, { recursive: true });
      writeFileSync(
        path.join(projectDir, 'project.yaml'),
        [
          'meta:',
          '  id: proj-fs-1',
          '  name: Test Project',
          '  type: novel',
          '  version: 1',
          '  created_at: "2026-01-01T00:00:00.000Z"',
          '  updated_at: "2026-01-01T00:00:00.000Z"',
          'storyboard:',
          '  shots: []',
          'episode_outlines:',
          '  - id: ep-1',
          '    index: 0',
          '    title: 第一章',
          '  - id: ep-2',
          '    index: 1',
          '    title: 第二章',
          'promise_registry:',
          '  promises:',
          '    - id: p-pure-read',
          '      title: 纯读伏笔',
          '      summary: 验证纯读不写 SQLite',
          '      status: open',
          '      milestones:',
          '        - id: ms-1',
          '          track: manuscript_claimed',
          '          beat: plant',
          '          episodeId: ep-2',
          '          chapterIndex: 1',
          '  beats: []',
          '  version: 1',
        ].join('\n'),
        'utf8',
      );
    });

    afterAll(() => {
      closeProjectSqliteDatabase(projectDir);
      closeDb();
      try {
        rmBestEffort(TEST_HOME);
      } catch {
        // ignore
      }
    });

    it('physically removes dead table closure_foreshadow from projects.db (including legacy upgrade)', () => {
      const db = getDb();
      const row = db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'closure_foreshadow'",
        )
        .get();
      expect(row).toBeUndefined();

      // Simulate legacy DB with closure_foreshadow and verify reopen drops it cleanly.
      db.exec('CREATE TABLE closure_foreshadow (foreshadow_id TEXT PRIMARY KEY, project_id TEXT)');
      closeDb();
      const reopened = getDb();
      const afterReopen = reopened
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'closure_foreshadow'",
        )
        .get();
      expect(afterReopen).toBeUndefined();
    });

    it('projects unified milestones (manuscript_verified > manuscript_claimed > planned), first-class fields, and Fail-Closed adult scopes', () => {
      const records = projectPromiseRegistryToForeshadowRecords(sampleDoc, 'proj-fs-1', 1000);
      const verified = records.find((r) => r.itemId === 'p-verified')!;
      expect(verified.plantedChapter).toBe('ep-2');
      expect(verified.plantedChapterOrder).toBe(2);
      expect(verified.status).toBe('echoed');
      expect(verified.volumeId).toBe('vol-1');
      expect(verified.lockedFields).toEqual(['status', 'title']);
      expect(verified.ratingScope).toBe('general');

      const adultFirst = records.find((r) => r.itemId === 'p-adult-first-class')!;
      expect(adultFirst.ratingScope).toBe('adult_only');

      const adultMalformed = records.find((r) => r.itemId === 'p-adult-malformed-meta')!;
      expect(adultMalformed.ratingScope).toBe('adult_only');

      const resolved = records.find((r) => r.itemId === 'p-resolved')!;
      expect(resolved.status).toBe('resolved');
      expect(resolved.plantedChapterOrder).toBe(1);
      expect(resolved.resolvedChapter).toBe('ep-3');
      expect(resolved.resolvedChapterOrder).toBe(3);
    });

    it('ensureForeshadowProjectionFromProjectYaml is pure in-memory read and never creates or writes project SQLite', () => {
      const dbPath = resolveProjectSqlitePath(projectDir);
      expect(existsSync(dbPath)).toBe(false);

      const result = ensureForeshadowProjectionFromProjectYaml(projectDir, 'proj-fs-1');
      expect(result).not.toBeNull();
      expect(result!.records).toHaveLength(1);
      expect(result!.records[0]).toMatchObject({
        itemId: 'p-pure-read',
        plantedChapter: 'ep-2',
        plantedChapterOrder: 2,
        ratingScope: 'general',
      });
      expect(existsSync(dbPath)).toBe(false);
    });

    it('reindexForeshadowRegistry explicitly syncs project_foreshadow_items and isolates adult_only rows on all_ages track', () => {
      const written = reindexForeshadowRegistry(registry, 'proj-fs-1', {
        projectDir,
        projectDoc: sampleDoc,
      });
      expect(written).toBe(4);
      const pDb = openProjectSqliteDatabase(projectDir);
      const allAges = listForeshadowItems(pDb, { projectId: 'proj-fs-1', targetTrack: 'all_ages' });
      expect(allAges.map((r) => r.itemId).sort()).toEqual(['p-resolved', 'p-verified']);
      const adultAllowed = listForeshadowItems(pDb, {
        projectId: 'proj-fs-1',
        targetTrack: 'adult_only',
      });
      expect(adultAllowed).toHaveLength(4);
    });

    it('reuses collectProjectAdultIsolationScope to classify DB/chapter-only adult episodes and placement.episodeIds scenes as adult_only', () => {
      const chaptersDir = path.join(projectDir, 'chapters');
      mkdirSync(chaptersDir, { recursive: true });
      writeFileSync(
        path.join(chaptersDir, 'ch-adult-only.md'),
        '---\nid: ch-adult-only\nratingScope: adult_only\n---\n\n正文\n',
        'utf8',
      );
      const docWithPlacement: Record<string, unknown> = {
        meta: { id: 'proj-fs-1', name: 'Test Project' },
        episode_outlines: [
          { id: 'ep-1', index: 0, title: '公开章' },
          { id: 'ep-adult-2', index: 1, title: '未标明但对应成人章' },
        ],
        novel: {
          chapters: [
            { id: 'ch-pub', index: 0, episodeRefs: ['ep-1'] },
            { id: 'ch-adult-only', index: 1, episodeRefs: ['ep-adult-2'] },
          ],
        },
        scene_graph: {
          nodes: [
            {
              id: 'sc-via-placement',
              episodeId: 'ep-1',
              placement: { status: 'scheduled', episodeIds: ['ep-1', 'ep-adult-2'] },
            },
            {
              id: 'sc-via-span',
              episodeId: 'ep-1',
              presentationSpans: [{ episodeId: 'ep-adult-2', pos: 0 }],
            },
            {
              id: 'sc-clean',
              episodeId: 'ep-1',
              placement: { status: 'scheduled', episodeIds: ['ep-1'] },
            },
          ],
        },
        promise_registry: {
          promises: [
            {
              id: 'p-bound-placement',
              title: '绑定 placement 成人场',
              summary: '普通描述',
              status: 'open',
              milestones: [
                { id: 'ms-pl', track: 'planned', beat: 'plant', sceneId: 'sc-via-placement' },
              ],
            },
            {
              id: 'p-bound-span',
              title: '绑定 presentationSpans 成人场',
              summary: '普通描述',
              status: 'open',
              milestones: [
                {
                  id: 'ms-sp',
                  track: 'manuscript_claimed',
                  beat: 'advance',
                  sceneId: 'sc-via-span',
                },
              ],
            },
            {
              id: 'p-bound-disk-ep',
              title: '绑定磁盘成人章分集',
              summary: '普通描述',
              status: 'open',
              deadlineEpisodeId: 'ep-adult-2',
            },
            {
              id: 'p-clean',
              title: '纯公开伏笔',
              summary: '普通描述',
              status: 'open',
              milestones: [{ id: 'ms-cl', track: 'planned', beat: 'plant', sceneId: 'sc-clean' }],
            },
          ],
          beats: [],
          version: 1,
        },
      };

      const records = projectPromiseRegistryToForeshadowRecords(
        docWithPlacement,
        'proj-fs-1',
        1000,
        projectDir,
      );
      expect(records.find((r) => r.itemId === 'p-bound-placement')?.ratingScope).toBe('adult_only');
      expect(records.find((r) => r.itemId === 'p-bound-span')?.ratingScope).toBe('adult_only');
      expect(records.find((r) => r.itemId === 'p-bound-disk-ep')?.ratingScope).toBe('adult_only');
      expect(records.find((r) => r.itemId === 'p-clean')?.ratingScope).toBe('general');
    });
  },
);
