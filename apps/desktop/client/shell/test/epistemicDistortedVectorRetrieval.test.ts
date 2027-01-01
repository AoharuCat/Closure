import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildNativeReadContext, type NativeReadContext } from '@closure/shared-contracts';

const {
  getProject,
  searchClosure,
  readReadContextProjectFacts,
  embedderRef,
  trackRef,
  userDataRef,
} = vi.hoisted(() => ({
  getProject: vi.fn(),
  searchClosure: vi.fn(),
  readReadContextProjectFacts: vi.fn(),
  embedderRef: {
    current: null as {
      modelSig: string;
      embedDocuments: (texts: readonly string[]) => Promise<number[][]>;
      embedQueries: (texts: readonly string[]) => Promise<number[][]>;
    } | null,
  },
  trackRef: {
    track: 'all_ages' as 'all_ages' | 'adult_only',
    allowAdult: false,
    ratingScope: 'general' as 'general' | 'adult_only',
  },
  userDataRef: { current: '' },
}));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return {
    ...actual,
    homedir: () => userDataRef.current || actual.homedir(),
    default: { ...actual, homedir: () => userDataRef.current || actual.homedir() },
  };
});
vi.mock('electron', () => ({
  app: { getPath: () => userDataRef.current || os.tmpdir(), isPackaged: false },
  ipcMain: { handle: () => undefined },
}));
vi.mock('@closure/storage-engine/db/projectRepository', () => ({ getProject }));
vi.mock('../main/db/closureRetrieval', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../main/db/closureRetrieval')>();
  return { ...actual, searchClosure };
});
vi.mock('@closure/storage-engine/fs/readContextProjectFacts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@closure/storage-engine/fs/readContextProjectFacts')>()),
  readReadContextProjectFacts,
}));
vi.mock('../main/fs/sourceObserver', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../main/fs/sourceObserver')>();
  return {
    ...actual,
    resolveProjectWorkIdentity: () => ({
      ok: true,
      identity: { namespace: 'project', registryId: '42001', workId: 'w-epistemic' },
    }),
  };
});
vi.mock('@closure/shell-core/core/showcaseExecutionPolicy', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@closure/shell-core/core/showcaseExecutionPolicy')>();
  return {
    ...actual,
    resolveProjectEffectiveRatingTrack: () => ({
      track: trackRef.track,
      allowAdult: trackRef.allowAdult,
      ratingScope: trackRef.ratingScope,
      reason: 'test-override',
    }),
  };
});
vi.mock('../main/graphRag/threeWayProductionBridge', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../main/graphRag/threeWayProductionBridge')>();
  return {
    ...actual,
    resolveProductionThreeWayEmbedder: async () => embedderRef.current,
  };
});

import { closeAllDbs, getDb, openManagedSqliteDatabase } from '@closure/storage-engine/db';
import { DerivedIndexBus } from '../main/db/derivedIndexBus';
import {
  extractDistortedBeliefsFromWorldDb,
  extractSubjectiveValueText,
  queryEpistemicBeliefVectors,
  syncEpistemicBeliefVectors,
} from '@closure/storage-engine/db/epistemicDistortedVectorIndex';
import {
  closeAllProjectDbs,
  openProjectSqliteDatabase,
  PROJECT_SQLITE_TABLE_NAMES,
} from '@closure/storage-engine/db/projectDatabase';
import { PROJECT_SCOPED_SQLITE_TABLES } from '@closure/storage-engine/db/projectScopedTables';
import { encodeFloat32Blob } from '@closure/storage-engine/db/sharedEmbeddingCache';
import { resetSharedThreeWayGenCacheForTest } from '@closure/storage-engine/graphRag/threeWayGenCache';
import { allowPath } from '@closure/shell-core/core/pathGuard';
import { queryStoryHandler } from '../main/ipc/toolHandlers/closureHandlers';

let sqliteUsable = true;
try {
  const probe = openManagedSqliteDatabase(':memory:', { trackForShutdown: false });
  probe.close();
} catch {
  sqliteUsable = false;
}

/** Deterministic 4-dim semantic encoder where butler/key, altar, passage, and adult-room are orthogonal. */
function fakeSemanticVector(text: string): number[] {
  if (text.includes('管家') || text.includes('偷走')) return [1, 0, 0, 0];
  if (text.includes('祭坛') || text.includes('暗格')) return [0, 1, 0, 0];
  if (text.includes('密道')) return [0, 0, 1, 0];
  if (text.includes('成人密室') || text.includes('秘境禁地')) return [0, 0, 0, 1];
  return [0.5, 0.5, 0.5, 0.5];
}

const hashJson = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');

describe.skipIf(!sqliteUsable)(
  'Epistemic distorted cognitive vectors & zero side-channel retrieval',
  () => {
    let tmpRoot: string;
    let projectDir: string;
    const projectId = '42001';

    beforeEach(() => {
      tmpRoot = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'closure-epistemic-vec-')));
      projectDir = path.join(tmpRoot, 'book-epistemic');
      mkdirSync(path.join(projectDir, 'chapters'), { recursive: true });
      allowPath(projectDir);
      writeFileSync(
        path.join(projectDir, 'project.yaml'),
        'title: Epistemic Test\nchapters:\n  - id: ch01\n    sort_order: 0\n  - id: ch02\n    sort_order: 1\n',
        'utf8',
      );
      userDataRef.current = tmpRoot;
      getDb();
      getProject.mockReset().mockReturnValue({ projectId, path: projectDir });
      searchClosure.mockReset().mockResolvedValue([]);
      readReadContextProjectFacts.mockReset().mockReturnValue({
        episodeOutlines: [
          { id: 'ep-1', index: 0 },
          { id: 'ep-2', index: 1 },
        ],
        novelChapters: [
          { id: 'ch01', sort_order: 0 },
          { id: 'ch02', sort_order: 1 },
        ],
        characterCardIds: ['card_lin'],
        characterSubjects: [{ cardId: 'card_lin', subjectId: 'char_lin' }],
      });
      trackRef.track = 'all_ages';
      trackRef.allowAdult = false;
      trackRef.ratingScope = 'general';
      embedderRef.current = {
        modelSig: 'mock-epistemic:4',
        embedDocuments: async (texts) => texts.map(fakeSemanticVector),
        embedQueries: async (texts) => texts.map(fakeSemanticVector),
      };
      resetSharedThreeWayGenCacheForTest();
    });

    afterEach(() => {
      closeAllProjectDbs();
      closeAllDbs();
      rmSync(tmpRoot, { recursive: true, force: true });
    });

    it('registers epistemic_belief_vectors and vector_space_aliases in project schema catalogs', () => {
      expect(PROJECT_SQLITE_TABLE_NAMES).toContain('epistemic_belief_vectors');
      expect(PROJECT_SQLITE_TABLE_NAMES).toContain('vector_space_aliases');
      const scoped = new Set(PROJECT_SCOPED_SQLITE_TABLES.map((t) => t.table));
      expect(scoped.has('epistemic_belief_vectors')).toBe(true);
      expect(scoped.has('vector_space_aliases')).toBe(true);
    });

    it('queryStoryHandler in character POV hits distorted belief, returns 0 for objective altar truth, and isolates adult_only + future beliefs in SQL', async () => {
      const pdb = openProjectSqliteDatabase(projectDir);
      // Seed objective truth in derived_index_chunks (MUST NEVER be scanned or leaked in character POV).
      pdb
        .prepare(
          `INSERT INTO derived_index_chunks (
           chunk_key, project_id, generation_id, file_rel_path, chapter_id, chunk_index,
           char_start, char_end, normalized_chunk_hash, model_sig, rating_scope,
           text_content, embedding_blob, embedding_dim, updated_at_ms
         ) VALUES (?, ?, 1, 'chapters/ch01.md', 'ch01', 0, 0, 20, 'h_obj', 'mock-epistemic:4', 'general', ?, ?, 4, ?)`,
        )
        .run(
          'g1:ch01#c0',
          projectId,
          '钥匙藏在祭坛下的暗格里，只有大祭司知道。',
          encodeFloat32Blob(Float32Array.from(fakeSemanticVector('祭坛 暗格'))),
          Date.now(),
        );
      pdb.prepare('UPDATE project_meta SET active_generation = 1 WHERE singleton = 1').run();

      // Sync distorted subjective beliefs (general, future, and adult_only).
      const syncRes = await syncEpistemicBeliefVectors({
        db: pdb,
        projectId,
        projectDir,
        modelSig: 'mock-epistemic:4',
        beliefs: [
          {
            characterId: 'char_lin',
            tier: 'misunderstands',
            storyTimeOrdinal: 1,
            ratingScope: 'general',
            subjectiveText: '以为钥匙被老管家偷走并藏进柴房。',
          },
          {
            characterId: 'char_lin',
            tier: 'believes',
            storyTimeOrdinal: 10,
            ratingScope: 'general',
            subjectiveText: '后来听说钥匙藏在密道尽头。',
          },
          {
            characterId: 'char_lin',
            tier: 'rumor',
            storyTimeOrdinal: 1,
            ratingScope: 'adult_only',
            subjectiveText: '秘境禁地传闻钥匙藏在成人密室。',
          },
        ],
        embedTexts: async ({ texts }) => texts.map(fakeSemanticVector),
      });
      expect(syncRes.synced).toBe(3);
      expect(syncRes.embedded).toBe(3);

      const built = buildNativeReadContext({
        selection: {
          version: 1,
          hBoundary: 'target-chapter',
          pov: 'character',
          characterSubjectId: 'card_lin',
        },
        projectPath: projectDir,
        sessionId: 'sess-ep-1',
        workId: 'w-epistemic',
        originalRequestId: 'req-ep-1',
        targetEpisodeId: 'ep-2',
        episodeOutlines: [
          { id: 'ep-1', index: 0 },
          { id: 'ep-2', index: 1 },
        ],
        novelChapters: [
          { id: 'ch01', sort_order: 0 },
          { id: 'ch02', sort_order: 1 },
        ],
        characterCardIds: ['card_lin'],
        characterSubjects: [{ cardId: 'card_lin', subjectId: 'char_lin' }],
        storyTimeEndByEpisode: [{ episodeId: 'ep-1', storyTimeEnd: 2 }],
        provenance: {
          source: 'workbench-answer',
          questionEntryId: 'q1',
          answerEntryId: 'a1',
          grantedAtMs: 1,
        },
        hash: hashJson,
      });
      expect(built.ok).toBe(true);
      const charCtx = (built as { ok: true; context: NativeReadContext }).context;

      const runQuery = (query: string) =>
        queryStoryHandler({
          params: { query, k: 5 },
          projectDir,
          sessionId: 'sess-ep-1',
          abort: new AbortController().signal,
          readContext: charCtx,
          validateReadContext: async () => undefined,
        });

      // 1. Querying distorted belief hits epistemic vector via real queryStoryHandler!
      const distortedRes = await runQuery('管家 偷走 钥匙');
      expect(distortedRes.metadata?.error).toBeUndefined();
      expect(distortedRes.metadata).toMatchObject({ ok: true, count: 1 });
      expect(distortedRes.output).toContain('以为钥匙被老管家偷走并藏进柴房');
      expect(distortedRes.metadata?.diagnostics).toMatchObject({
        threeWayOrthogonal: { ftsCount: 0, vecPrimaryCount: 1, graphChunkCount: 0 },
      });

      // 2. Querying objective truth ("祭坛") returns 0 hits (zero existence side-channel).
      const objectiveRes = await runQuery('祭坛');
      expect(objectiveRes.metadata?.count).toBe(0);
      expect(objectiveRes.output).not.toContain('暗格');
      expect(objectiveRes.output).not.toContain('大祭司');

      // 3. Querying future belief ("密道", storyTimeOrdinal=10 > horizon=2) returns 0 hits.
      const futureRes = await runQuery('密道');
      expect(futureRes.metadata?.count).toBe(0);

      // 4. Querying adult_only rumor under all_ages track returns 0 SQL hits & 0 leak.
      const adultOnAllAges = await runQuery('成人密室');
      expect(adultOnAllAges.metadata?.count).toBe(0);
      expect(adultOnAllAges.output).not.toContain('秘境禁地');

      // 5. Under adult_only track, the adult_only rumor IS physically queryable.
      const adultDirectHits = queryEpistemicBeliefVectors({
        db: pdb,
        projectId,
        characterIds: ['char_lin'],
        storyTimeOrdinal: 2,
        targetTrack: 'adult_only',
        queryVector: fakeSemanticVector('成人密室'),
      });
      expect(adultDirectHits).toHaveLength(1);
      expect(adultDirectHits[0]!.subjectiveText).toContain('成人密室');
    });

    it('strips objective truth from cognitive world patches and excludes knows tier', () => {
      const worldDb = openManagedSqliteDatabase(':memory:', { trackForShutdown: false });
      worldDb.exec(`
      CREATE TABLE closure_world_slice (id TEXT, project_id TEXT, story_time INTEGER, episode_id TEXT);
      CREATE TABLE closure_world_patch (
        id TEXT, slice_id TEXT, project_id TEXT, subject_id TEXT, path TEXT, op TEXT,
        value TEXT, axis TEXT, source TEXT, summary TEXT, evidence_scene_id TEXT, epistemic_meta_json TEXT
      );
    `);
      worldDb
        .prepare('INSERT INTO closure_world_slice VALUES (?, ?, ?, ?)')
        .run('s1', projectId, 1, 'ep-1');
      // Objective 'knows' patch MUST be ignored.
      worldDb
        .prepare('INSERT INTO closure_world_patch VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(
          'p1',
          's1',
          projectId,
          'char_lin',
          '/knows/vault_key',
          'set',
          JSON.stringify('钥匙藏在祭坛下'),
          'cognitive',
          'derived',
          null,
          null,
          null,
        );
      // Layered 'misunderstands' patch MUST strip `objective` and keep subjective belief only.
      worldDb
        .prepare('INSERT INTO closure_world_patch VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(
          'p2',
          's1',
          projectId,
          'char_lin',
          '/misunderstands/key_thief',
          'set',
          JSON.stringify({ objective: '钥匙藏在祭坛下', character_perceived: '钥匙被管家偷走了' }),
          'cognitive',
          'derived',
          null,
          null,
          null,
        );

      const extracted = extractDistortedBeliefsFromWorldDb(worldDb, projectId);
      expect(extracted).toHaveLength(1);
      expect(extracted[0]!.tier).toBe('misunderstands');
      expect(extracted[0]!.subjectiveText).toBe('钥匙被管家偷走了');
      expect(extracted[0]!.subjectiveText).not.toContain('祭坛');

      // Pure OBJ_KEYS object MUST return empty string and NEVER fall back to objective summary.
      expect(
        extractSubjectiveValueText({ objective: '祭坛暗格真相' }, '客观总结：钥匙在祭坛下'),
      ).toBe('');

      // Adult-episode conflict rumor MUST inherit adult_only from its patch's slice episodeId.
      worldDb
        .prepare('INSERT INTO closure_world_slice VALUES (?, ?, ?, ?)')
        .run('s_adult', projectId, 2, 'ep-adult');
      worldDb
        .prepare('INSERT INTO closure_world_patch VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(
          'p_know_truth',
          's1',
          projectId,
          'char_lin',
          '/knows/secret_room',
          'set',
          JSON.stringify('密室无锁'),
          'cognitive',
          'derived',
          null,
          null,
          JSON.stringify({ acquisitionTier: 'DIRECT_WITNESS' }),
        );
      worldDb
        .prepare('INSERT INTO closure_world_patch VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(
          'p_adult_rumor',
          's_adult',
          projectId,
          'char_lin',
          '/knows/secret_room',
          'set',
          JSON.stringify('成人密室暗门传闻'),
          'cognitive',
          'derived',
          null,
          null,
          JSON.stringify({ acquisitionTier: 'RUMOR_FALSE' }),
        );
      const withAdult = extractDistortedBeliefsFromWorldDb(
        worldDb,
        projectId,
        new Set(['ep-adult']),
      );
      const adultRumor = withAdult.find((b) => b.subjectiveText.includes('成人密室暗门传闻'));
      expect(adultRumor?.ratingScope).toBe('adult_only');
      worldDb.close();
    });

    it('DerivedIndexBus file-save rebuild preserves adult_only rating_scope on adult-episode cognitive patches', async () => {
      // Configure an adult chapter/episode in project.yaml and seed a cognitive patch in projects.db without inline rating_scope.
      writeFileSync(
        path.join(projectDir, 'project.yaml'),
        [
          'title: Epistemic Adult Rebuild Test',
          'novel:',
          '  chapters:',
          '    - id: ch01',
          '      sort_order: 0',
          '    - id: ch_adult',
          '      sort_order: 1',
          '      rating_scope: adult_only',
          '      explicit_adult: true',
          '      episodeRefs:',
          '        - ep_adult',
          'episode_outlines:',
          '  - id: ep_adult',
          '    index: 1',
        ].join('\n'),
        'utf8',
      );
      writeFileSync(
        path.join(projectDir, 'chapters', 'ch01.md'),
        '普通章节正文用于触发派生重建。',
        'utf8',
      );
      const mainDb = getDb();
      mainDb
        .prepare(
          'INSERT INTO closure_world_slice (id, project_id, story_time, kind, title, summary, episode_id) VALUES (?, ?, ?, ?, ?, ?, ?)',
        )
        .run('slice_adult_1', projectId, 1, 'scene', '成人幕', null, 'ep_adult');
      mainDb
        .prepare(
          'INSERT INTO closure_world_patch (id, slice_id, project_id, subject_id, path, op, value, axis, source, summary, evidence_scene_id, epistemic_meta_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .run(
          'patch_adult_1',
          'slice_adult_1',
          projectId,
          'char_lin',
          '/believes/hidden_room',
          'replace',
          JSON.stringify('以为成人密室的暗门在酒窖后面'),
          'cognitive',
          'derived',
          null,
          null,
          null,
        );

      const seenScopes: string[] = [];
      const bus = new DerivedIndexBus({
        batchWindowMs: 10,
        embedTexts: async ({ ratingScope, texts }) => {
          seenScopes.push(ratingScope);
          return texts.map(fakeSemanticVector);
        },
      });
      bus.publish({
        projectDir,
        projectId,
        scope: 'chapters',
        fileRelPaths: ['chapters/ch01.md'],
        modelSig: 'mock-epistemic:4',
        priority: 'finalized',
      });
      await bus.waitForIdle(projectDir);
      await bus.dispose();

      const pdb = openProjectSqliteDatabase(projectDir);
      const stored = pdb
        .prepare(
          "SELECT rating_scope, subjective_text FROM epistemic_belief_vectors WHERE project_id = ? AND character_id = 'char_lin'",
        )
        .all(projectId) as Array<{ rating_scope: string; subjective_text: string }>;
      expect(stored).toHaveLength(1);
      expect(stored[0]!.rating_scope).toBe('adult_only');
      expect(seenScopes).toContain('adult_only');
      // All-ages SQL query MUST return 0 hits (never downgraded to general on file save!).
      expect(
        queryEpistemicBeliefVectors({
          db: pdb,
          projectId,
          characterIds: ['char_lin'],
          storyTimeOrdinal: 2,
          targetTrack: 'all_ages',
          queryVector: fakeSemanticVector('成人密室'),
        }),
      ).toHaveLength(0);
    });

    it('00000 showcase sandbox performs zero table creation, zero writes, and zero embedder calls', async () => {
      const memDb = openManagedSqliteDatabase(':memory:', { trackForShutdown: false });
      const embedSpy = vi.fn(async () => [[1, 0, 0, 0]]);
      const res = await syncEpistemicBeliefVectors({
        db: memDb,
        projectId: '00000',
        projectDir: path.join(tmpRoot, 'showcase-sandbox', 'magical-girl-rice-shower'),
        modelSig: 'mock:4',
        beliefs: [
          {
            characterId: 'char_1',
            tier: 'believes',
            storyTimeOrdinal: 1,
            ratingScope: 'general',
            subjectiveText: '测试沙盒零写盘信念',
          },
        ],
        embedTexts: embedSpy,
      });
      expect(res.skippedReason).toBe('sandbox');
      expect(res.synced).toBe(0);
      expect(embedSpy).not.toHaveBeenCalled();
      const tableRow = memDb
        .prepare(
          "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='epistemic_belief_vectors'",
        )
        .get();
      expect(tableRow).toBeUndefined();
      memDb.close();
    });
  },
);
