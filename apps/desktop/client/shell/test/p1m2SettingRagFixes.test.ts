import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cardSchemaSpecSchema, type CardSchemaSpec } from '@closure/shared-contracts';
import { createEmptyProjectDocument, saveProject } from '../main/sync';

const fixture = vi.hoisted(() => ({ home: '' }));
vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  return {
    ...actual,
    homedir: () => fixture.home,
    default: { ...actual, homedir: () => fixture.home },
  };
});
vi.mock('electron', () => ({
  app: { getPath: () => fixture.home, isPackaged: false },
  ipcMain: { handle: () => undefined },
  dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
}));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => null,
  resolveSummaryModel: () => null,
}));

import { allowPath, revokePath } from '../main/core/pathGuard';
import { closeAllDbs, closeDb, getDb, openManagedSqliteDatabase } from '../main/db/index';
import { ensureProject, getProject } from '../main/db/projectRepository';
import { resetSqliteVecState } from '../main/db/sqliteVecLoader';
import {
  migrateLegacyProjectIdInProjectDb,
  openProjectSqliteDatabase,
  resolveAuthoritativeProjectId,
} from '../main/db/projectDatabase';
import { DerivedIndexBus } from '../main/db/derivedIndexBus';
import { encodeFloat32Blob, SharedEmbeddingCache } from '../main/db/sharedEmbeddingCache';
import {
  buildAssetCardCustomIndexText,
  resolveAssetCardRatingScope,
} from '../main/db/assetCardRepresentation';
import { materializeAssetCardSource } from '../main/db/assetCardSource';
import { reindexAssetCards } from '../main/db/assetCardsIndexer';
import { parseSettingMd, resolveSettingMdRatingScope } from '../main/db/settingMd';
import { reindexSettingMd } from '../main/db/settingMdIndexer';
import { buildLexicalQueryPlan, searchClosure } from '../main/db/closureRetrieval';
import {
  executeThreeWayRetrieval,
  writeStoryGraphSnapshot,
  diffuseStoryGraph,
  loadPrunedStoryGraphFromDb,
} from '../main/graphRag';
import {
  materializeStoryGraphFromProjectDb,
  resolveProductionThreeWayEmbedder,
  tryQueryThreeWayProjectRetrieval,
} from '../main/graphRag/threeWayProductionBridge';
import {
  buildVolumeRetrospectiveOp,
  getVolumeRetrospectiveOp,
  resolveCocreationProjectId,
  updateVolumeRetrospectiveNotesOp,
} from '../main/runtime/cocreationKernelLedgerService';
import { createCocreationKernelService } from '../main/runtime/cocreationKernelService';
import { queryNovelTemporalContext } from '../main/runtime/deepInquiry/novelContextTools';
import { stripAdultFieldsFromAssetCard } from '../main/db/narrativeReadQualification';
import { sanitizeLcmKbSearchHits } from '../main/runtime/piDurable/dialogueHostRegistry';
import type { ResolvedSecurityScope } from '../main/security/securityAndScopeMiddleware';
import { rmBestEffort } from './rmBestEffort';

let sqliteUsable = true;
try {
  const probe = openManagedSqliteDatabase(':memory:', { trackForShutdown: false });
  probe.close();
} catch {
  sqliteUsable = false;
}

function makeScope(track: 'all_ages' | 'adult_only' = 'all_ages'): ResolvedSecurityScope {
  const allowAdult = track === 'adult_only';
  return {
    operationName: 'test',
    operationKind: 'write',
    executionPolicy: { mode: 'normal' },
    effectivePermissionMode: 'execution',
    directWriteAuthorized: true,
    ratingTrack: {
      track,
      allowAdult,
      ratingScope: allowAdult ? 'adult_only' : 'general',
      source: 'book_profile',
    },
  };
}

const TEST_CARD_SCHEMA: CardSchemaSpec = cardSchemaSpecSchema.parse({
  version: 1,
  customCategories: [{ id: 'r18_fetish', label: '成人向设定', baseType: 'lore', adultOnly: true }],
  customFields: [
    { key: 'public_trait', label: '公开特征', control: 'text', appliesTo: ['character'] },
    {
      key: 'intimate_pref',
      label: '私密偏好',
      control: 'text',
      appliesTo: ['character'],
      adultOnly: true,
    },
  ],
});

describe.skipIf(!sqliteUsable)(
  'P1 Micro-Lens Batch 2 (Domain 4: Setting/RAG/Ledger/Rename)',
  () => {
    let projectDir: string;
    let projectId: string;

    beforeEach(() => {
      fixture.home = mkdtempSync(path.join(os.tmpdir(), 'closure-p1m2-d4-'));
      projectDir = path.join(fixture.home, 'my-novel-folder');
      mkdirSync(path.join(projectDir, 'chapters'), { recursive: true });
      mkdirSync(path.join(projectDir, 'settings'), { recursive: true });
      allowPath(projectDir);
      const doc = createEmptyProjectDocument('P1M2 Novel', 'novel');
      saveProject(projectDir, doc);
      ensureProject({
        name: doc.meta.name,
        type: 'novel',
        localFingerprint: path.resolve(projectDir),
        path: path.resolve(projectDir),
      });
      projectId = getProject(path.resolve(projectDir))!.projectId;
    });

    afterEach(() => {
      try {
        revokePath(projectDir);
      } catch {
        /* noop */
      }
      closeAllDbs();
      closeDb();
      resetSqliteVecState();
      rmBestEffort(fixture.home);
    });

    it('P0-1: DerivedIndexBus preserves adult_only files and never downgrades them via broadRatingScope=general or omitted scope', async () => {
      writeFileSync(
        path.join(projectDir, 'chapters', 'ch-001.md'),
        '---\ntitle: 全龄章\n---\n晴朗清晨的学院广场。',
        'utf8',
      );
      writeFileSync(
        path.join(projectDir, 'chapters', 'ch-002.md'),
        '---\ntitle: 间章\nrating_scope: adult_only\ndistribution_mode: internal_unlocked\n---\n秘密成人向间章正文。',
        'utf8',
      );
      writeFileSync(
        path.join(projectDir, 'settings', 'r18-lore.md'),
        '---\nid: r18-lore\ntype: lore\nrating_scope: adult_only\n---\n# 秘境设定\n仅成人轨可见设定。',
        'utf8',
      );

      const bus = new DerivedIndexBus({
        batchWindowMs: 5,
        embeddingCache: new SharedEmbeddingCache(),
      });
      try {
        // First index without explicit ratingScope — must infer adult_only from frontmatter
        bus.publish({ projectDir, scope: 'all', revision: 1 });
        await bus.waitForIdle(projectDir, { includeGraph: true });

        const db = openProjectSqliteDatabase(projectDir);
        const getScopes = () =>
          Object.fromEntries(
            (
              db
                .prepare(
                  'SELECT file_rel_path, rating_scope FROM derived_index_files ORDER BY file_rel_path',
                )
                .all() as Array<{
                file_rel_path: string;
                rating_scope: string;
              }>
            ).map((r) => [r.file_rel_path, r.rating_scope]),
          );

        expect(getScopes()).toEqual({
          'chapters/ch-001.md': 'general',
          'chapters/ch-002.md': 'adult_only',
          'settings/r18-lore.md': 'adult_only',
        });

        // Now publish a broad `scope: 'all'` event with `ratingScope: 'general'` (the P0-1 wash bug!)
        bus.publish({ projectDir, scope: 'all', ratingScope: 'general', revision: 2 });
        await bus.waitForIdle(projectDir, { includeGraph: true });
        expect(getScopes()['chapters/ch-002.md']).toBe('adult_only');
        expect(getScopes()['settings/r18-lore.md']).toBe('adult_only');

        // Also verify an existing adult_only file without frontmatter is NOT downgraded by broadRatingScope='general'
        writeFileSync(path.join(projectDir, 'chapters', 'ch-003.md'), '普通文本无头信息。', 'utf8');
        bus.publish({
          projectDir,
          scope: 'chapters',
          fileRelPaths: ['chapters/ch-003.md'],
          ratingScope: 'adult_only',
          revision: 3,
        });
        await bus.waitForIdle(projectDir);
        expect(getScopes()['chapters/ch-003.md']).toBe('adult_only');

        bus.publish({ projectDir, scope: 'all', ratingScope: 'general', revision: 4 });
        await bus.waitForIdle(projectDir);
        expect(getScopes()['chapters/ch-003.md']).toBe('adult_only');
      } finally {
        await bus.dispose();
      }
    });

    it('P0-2: assetCardRepresentation/Source/Indexer & settingMdIndexer persist rating_scope, strip adultOnly fields, and gate DeepInquiry', async () => {
      const generalWithAdultField = {
        id: 'char-hero',
        type: 'character',
        name: '林晚',
        status: 'draft',
        details: {
          public_trait: '冷峻剑客',
          intimate_pref: 'SECRET_R18_KINK_TOKEN',
        },
      };
      const adultCategoryCard = {
        id: 'card-r18-cat',
        type: 'lore',
        customCategory: 'r18_fetish',
        name: '暗夜秘录',
        status: 'draft',
        details: { note: 'ADULT_CATEGORY_ONLY_TOKEN' },
      };

      expect(resolveAssetCardRatingScope(generalWithAdultField, TEST_CARD_SCHEMA)).toBe('general');
      expect(resolveAssetCardRatingScope(adultCategoryCard, TEST_CARD_SCHEMA)).toBe('adult_only');

      const generalIndexText = buildAssetCardCustomIndexText(
        generalWithAdultField,
        TEST_CARD_SCHEMA,
        'known',
      );
      expect(generalIndexText).toContain('冷峻剑客');
      expect(generalIndexText).not.toContain('SECRET_R18_KINK_TOKEN');

      const materialized = materializeAssetCardSource(
        [generalWithAdultField, adultCategoryCard],
        TEST_CARD_SCHEMA,
      );
      const heroCard = materialized.cards.find((c) => c.id === 'char-hero')!;
      const r18Card = materialized.cards.find((c) => c.id === 'card-r18-cat')!;
      expect(heroCard.ratingScope).toBe('general');
      expect(heroCard.publicBody).toContain('冷峻剑客');
      expect(heroCard.publicBody).not.toContain('SECRET_R18_KINK_TOKEN');
      expect(r18Card.ratingScope).toBe('adult_only');

      // Persist cards into project.yaml & reindex
      const doc = createEmptyProjectDocument('P1M2 Novel', 'novel');
      doc.asset_cards = [
        generalWithAdultField,
        adultCategoryCard,
      ] as unknown as typeof doc.asset_cards;
      saveProject(projectDir, doc);
      await reindexAssetCards(projectDir, { cardSchema: TEST_CARD_SCHEMA, force: true });

      const rows = getDb()
        .prepare(
          'SELECT entry_id, rating_scope, index_text FROM closure_entry WHERE project_id = ?',
        )
        .all(projectId) as Array<{
        entry_id: string;
        rating_scope: string;
        index_text: string | null;
      }>;
      const byId = new Map(rows.map((r) => [r.entry_id, r]));
      expect(byId.get('char-hero')?.rating_scope).toBe('general');
      expect(byId.get('char-hero')?.index_text ?? '').not.toContain('SECRET_R18_KINK_TOKEN');
      expect(byId.get('card-r18-cat')?.rating_scope).toBe('adult_only');

      // settingMd parsing & indexing persists rating_scope = 'adult_only'
      const settingFile = path.join(projectDir, 'settings', 'adult-setting.md');
      const settingRaw =
        '---\nid: adult-setting\ntype: lore\nrating_scope: adult_only\n---\n# 暗夜设定\nADULT_SETTING_UNIQUE_BODY';
      writeFileSync(settingFile, settingRaw, 'utf8');
      const parsedSetting = parseSettingMd(settingRaw);
      expect(parsedSetting.frontmatter.rating_scope).toBe('adult_only');
      expect(
        resolveSettingMdRatingScope(parsedSetting.frontmatter, parsedSetting.body, settingFile),
      ).toBe('adult_only');
      await reindexSettingMd(projectDir, settingFile, { force: true });

      const settingRow = getDb()
        .prepare('SELECT rating_scope FROM closure_entry WHERE entry_id = ?')
        .get(`${projectId}:adult-setting`) as { rating_scope: string } | undefined;
      expect(settingRow?.rating_scope).toBe('adult_only');

      // All-ages searchClosure excludes adult_only card & adult_only setting_md; adult_only track sees them
      const allAgesCardHits = await searchClosure(projectId, 'ADULT_CATEGORY_ONLY_TOKEN', {
        effectiveRatingTrack: 'all_ages',
      });
      expect(allAgesCardHits).toHaveLength(0);
      const adultCardHits = await searchClosure(projectId, 'ADULT_CATEGORY_ONLY_TOKEN', {
        effectiveRatingTrack: 'adult_only',
      });
      expect(adultCardHits.some((h) => h.entryId === 'card-r18-cat')).toBe(true);

      const allAgesSettingHits = await searchClosure(projectId, 'ADULT_SETTING_UNIQUE_BODY', {
        effectiveRatingTrack: 'all_ages',
      });
      expect(allAgesSettingHits).toHaveLength(0);

      // DeepInquiry without 3-param readContext must STILL enforce dual-track isolation!
      const inquiryAllAges = await queryNovelTemporalContext({
        projectPath: projectDir,
        query: 'ADULT_CATEGORY_ONLY_TOKEN',
      });
      expect(inquiryAllAges.items.some((it) => it.entryId === 'card-r18-cat')).toBe(false);
    });

    it('P0-3: unifies 5-digit registry projectId (with legacy basename migration), builds bidirectional StoryGraph edges, and gracefully falls back when embedder is absent', async () => {
      expect(resolveAuthoritativeProjectId(projectDir)).toBe(projectId);
      expect(resolveCocreationProjectId(projectDir)).toBe(projectId);
      expect(projectId).not.toBe('my-novel-folder');

      // Seed legacy basename row into project.sqlite and verify readonly fallback + write migration
      const db = openProjectSqliteDatabase(projectDir);
      db.prepare(
        'UPDATE project_meta SET active_generation = 1, project_id = ? WHERE singleton = 1',
      ).run('my-novel-folder');
      db.prepare(
        `INSERT INTO derived_index_chunks (
         chunk_key, project_id, generation_id, file_rel_path, chapter_id, chunk_index,
         char_start, char_end, normalized_chunk_hash, model_sig, rating_scope,
         text_content, embedding_blob, embedding_dim, updated_at_ms
       ) VALUES ('g1:chapters/ch-1.md#c0', 'my-novel-folder', 1, 'chapters/ch-1.md', 'ch-1', 0, 0, 20, 'h1', 'm1', 'general', '青铜古剑藏于北境冰窟之中', NULL, 0, ?)`,
      ).run(Date.now());

      // Readonly 3-way query with authoritative 5-digit ID seamlessly reads legacy basename chunks!
      const legacyRead = await tryQueryThreeWayProjectRetrieval({
        projectDir,
        projectId,
        query: '青铜古剑',
        chapterOrder: ['ch-1', 'ch-2', 'ch-3', 'ch-4', 'ch-5'],
        chapterTimeHorizon: 4,
        targetTrack: 'all_ages',
        topK: 8,
      });
      expect(legacyRead).not.toBeNull();
      expect(legacyRead!.hits.length).toBeGreaterThan(0);

      // Migration converts legacy basename rows to 5-digit registry ID
      const migrated = migrateLegacyProjectIdInProjectDb(db, projectDir, projectId);
      expect(migrated).toBeGreaterThan(0);
      const afterMig = db
        .prepare('SELECT project_id FROM derived_index_chunks WHERE chunk_key = ?')
        .get('g1:chapters/ch-1.md#c0') as {
        project_id: string;
      };
      expect(afterMig.project_id).toBe(projectId);

      // Bidirectional StoryGraph edges (`file <-> entity` mentions & `a <-> b` co_occurs)
      const doc = createEmptyProjectDocument('P1M2 Novel', 'novel');
      doc.asset_cards = [
        { id: 'c1', type: 'character', name: '沈砚', status: 'draft' },
        { id: 'c2', type: 'character', name: '苏晚', status: 'draft' },
        { id: 'c3', type: 'character', name: '老铁匠', status: 'draft' },
      ] as unknown as typeof doc.asset_cards;
      saveProject(projectDir, doc);

      db.prepare(
        `INSERT OR REPLACE INTO derived_index_files (file_rel_path, project_id, chapter_id, content_hash, size_bytes, mtime_ms, rating_scope, generation_id, updated_at_ms)
       VALUES ('chapters/ch-1.md', ?, 'ch-1', 'fh1', 100, 1, 'general', 2, ?)`,
      ).run(projectId, Date.now());
      db.prepare(
        `INSERT INTO derived_index_chunks (
         chunk_key, project_id, generation_id, file_rel_path, chapter_id, chunk_index,
         char_start, char_end, normalized_chunk_hash, model_sig, rating_scope,
         text_content, embedding_blob, embedding_dim, updated_at_ms
       ) VALUES ('g2:chapters/ch-1.md#c0', ?, 2, 'chapters/ch-1.md', 'ch-1', 0, 0, 50, 'h2', 'm1', 'general', '沈砚与苏晚在铁匠铺拜访老铁匠。', NULL, 0, ?)`,
      ).run(projectId, Date.now());

      materializeStoryGraphFromProjectDb({
        projectDir,
        projectId,
        db,
        generationId: 2,
        nextGraphGeneration: 1,
        dirtyUnits: 1,
        totalUnits: 1,
        signal: new AbortController().signal,
      });

      const loaded = loadPrunedStoryGraphFromDb(db, {
        projectId,
        chapterTimeHorizon: 5,
        targetTrack: 'all_ages',
      });
      // Trailing entity `c3` (老铁匠) MUST have outgoing edges to `file:chapters/ch-1.md`, `entity:c1`, and `entity:c2`!
      const c3Outgoing = loaded.edges.filter((e) => e.srcNodeId === 'entity:c3');
      expect(
        c3Outgoing.some(
          (e) => e.tgtNodeId === 'file:chapters/ch-1.md' && e.relationType === 'mentions',
        ),
      ).toBe(true);
      expect(
        c3Outgoing.some((e) => e.tgtNodeId === 'entity:c1' && e.relationType === 'co_occurs'),
      ).toBe(true);
      expect(
        c3Outgoing.some((e) => e.tgtNodeId === 'entity:c2' && e.relationType === 'co_occurs'),
      ).toBe(true);

      // Diffusion seeded from trailing entity `entity:c3` reaches both chapter file & peer entities!
      const diff = diffuseStoryGraph(loaded.nodes, loaded.edges, {
        seedNodeIds: ['entity:c3'],
        chapterTimeHorizon: 5,
        targetTrack: 'all_ages',
      });
      expect(diff.activatedNodes.some((n) => n.nodeId === 'file:chapters/ch-1.md')).toBe(true);
      expect(diff.activatedNodes.some((n) => n.nodeId === 'entity:c1')).toBe(true);

      // No embedding service configured -> returns null cleanly without throwing
      expect(await resolveProductionThreeWayEmbedder(projectId)).toBeNull();
    });

    it('P1-1: >400 chapter SQL filter prevents starvation, vec scan survives corrupt blobs via JS fallback, and storyGraph prunes old generations', async () => {
      const db = openProjectSqliteDatabase(projectDir);
      db.prepare(
        'UPDATE project_meta SET active_generation = 1, project_id = ? WHERE singleton = 1',
      ).run(projectId);

      const chapterOrder = Array.from(
        { length: 450 },
        (_, i) => `ch-${String(i + 1).padStart(4, '0')}`,
      );
      const insertChunk = db.prepare(
        `INSERT INTO derived_index_chunks (
         chunk_key, project_id, generation_id, file_rel_path, chapter_id, chunk_index,
         char_start, char_end, normalized_chunk_hash, model_sig, rating_scope,
         text_content, embedding_blob, embedding_dim, updated_at_ms
       ) VALUES (?, ?, 1, ?, ?, 0, 0, 40, ?, 'm1', 'general', ?, ?, ?, ?)`,
      );

      const now = Date.now();
      // Seed ch-0001 with target keyword + valid 4-dim vector, AND seed 100 future chapters (ch-0420..ch-0450) with repeated keyword + corrupt blob
      db.transaction(() => {
        insertChunk.run(
          'g1:ch-0001#c0',
          projectId,
          'chapters/ch-0001.md',
          'ch-0001',
          'h-early',
          '星辰罗盘在第一章首次现世。',
          encodeFloat32Blob(Float32Array.from([1, 0, 0, 0])),
          4,
          now,
        );
        // Corrupt blob with mismatched byte length (3 bytes instead of 16 bytes) but embedding_dim = 4
        insertChunk.run(
          'g1:ch-0002#c0',
          projectId,
          'chapters/ch-0002.md',
          'ch-0002',
          'h-corrupt',
          '无关内容。',
          Buffer.from([1, 2, 3]),
          4,
          now,
        );
        for (let i = 415; i < 450; i++) {
          const cid = chapterOrder[i]!;
          insertChunk.run(
            `g1:${cid}#c0`,
            projectId,
            `chapters/${cid}.md`,
            cid,
            `h-${cid}`,
            '星辰罗盘 星辰罗盘 星辰罗盘 未来章节高频干扰。',
            encodeFloat32Blob(Float32Array.from([1, 0, 0, 0])),
            4,
            now,
          );
        }
      })();

      // Horizon = 412 (413 chapters allowed > 400!), recentWindow = 2 -> ch-0416..ch-0450 are future spoilers!
      const res = await executeThreeWayRetrieval({
        db,
        projectDir,
        projectId,
        query: '星辰罗盘',
        chapterOrder,
        chapterTimeHorizon: 412,
        recentWindowChapters: 2,
        targetTrack: 'all_ages',
        queryVector: [1, 0, 0, 0],
        topK: 5,
      });
      expect(res.hits.some((h) => h.chapterId === 'ch-0001')).toBe(true);
      expect(res.hits.every((h) => !h.chapterId || chapterOrder.indexOf(h.chapterId) <= 410)).toBe(
        true,
      );

      // storyGraph prunes old graph_generation rows in the same tx
      writeStoryGraphSnapshot(db, {
        projectId,
        graphGeneration: 1,
        nodes: [{ nodeId: 'n1', label: 'Char', name: 'A', ratingScope: 'general' }],
        edges: [
          {
            edgeId: 'e1',
            srcNodeId: 'n1',
            tgtNodeId: 'n1',
            relationType: 'r',
            chapterId: 'ch-1',
            chapterOrder: 0,
            weight: 1,
            ratingScope: 'general',
            evidenceChunkIds: [],
          },
        ],
      });
      writeStoryGraphSnapshot(db, {
        projectId,
        graphGeneration: 2,
        nodes: [{ nodeId: 'n2', label: 'Char', name: 'B', ratingScope: 'general' }],
        edges: [
          {
            edgeId: 'e2',
            srcNodeId: 'n2',
            tgtNodeId: 'n2',
            relationType: 'r',
            chapterId: 'ch-1',
            chapterOrder: 0,
            weight: 1,
            ratingScope: 'general',
            evidenceChunkIds: [],
          },
        ],
      });
      const edgeGens = db
        .prepare(
          'SELECT DISTINCT graph_generation FROM project_story_graph_edges WHERE project_id = ?',
        )
        .all(projectId) as Array<{ graph_generation: number }>;
      const nodeGens = db
        .prepare('SELECT DISTINCT graph_generation FROM project_graph_nodes WHERE project_id = ?')
        .all(projectId) as Array<{ graph_generation: number }>;
      expect(edgeGens.map((r) => r.graph_generation)).toEqual([2]);
      expect(nodeGens.map((r) => r.graph_generation)).toEqual([2]);
    });

    it('P2-2: closureRetrieval matches 1-2 char ASCII tokens (e.g. AI, HP, X) via escaped LIKE fallback', async () => {
      const plan = buildLexicalQueryPlan(['AI', 'HP', 'X', '100%_test']);
      expect(plan.shortCjkTerms).toEqual(expect.arrayContaining(['AI', 'HP', 'X']));

      const asciiFile = path.join(projectDir, 'settings', 'ascii-rule.md');
      writeFileSync(
        asciiFile,
        '---\nid: ascii-rule\ntype: rule\n---\n# AI System\nMax HP is 100 and code X.\n',
        'utf8',
      );
      await reindexSettingMd(projectDir, asciiFile, { force: true });
      const expectedEntryId = `${projectId}:ascii-rule`;

      const aiHits = await searchClosure(projectId, 'AI', { effectiveRatingTrack: 'all_ages' });
      expect(aiHits.some((h) => h.entryId === expectedEntryId)).toBe(true);
      const hpHits = await searchClosure(projectId, 'HP', { effectiveRatingTrack: 'all_ages' });
      expect(hpHits.some((h) => h.entryId === expectedEntryId)).toBe(true);
      const xHits = await searchClosure(projectId, 'X', { effectiveRatingTrack: 'all_ages' });
      expect(xHits.some((h) => h.entryId === expectedEntryId)).toBe(true);
    });

    it('Cross-team #8 & P1-3 shell: volume retrospective query/notes update & consumed rename undo patch eviction', async () => {
      const generalScope = makeScope('all_ages');
      const built = await buildVolumeRetrospectiveOp(
        {
          projectPath: projectDir,
          volumeId: 'vol-01',
          volumeIndex: 1,
          volumeTitle: '第一卷·破晓',
          startChapterOrder: 1,
          endChapterOrder: 10,
          chapterOrder: ['ch-001', 'ch-002'],
          authorHighlights: ['初遇高光'],
          nextVolumeMandates: ['交代玉佩来历'],
        },
        generalScope,
      );
      expect(built.volumeId).toBe('vol-01');

      const loaded = getVolumeRetrospectiveOp(
        { projectPath: projectDir, volumeId: 'vol-01' },
        generalScope,
      );
      expect(loaded).not.toBeNull();
      expect(loaded!.retroId).toBe(built.retroId);
      expect(loaded!.payload.authorHighlights).toEqual(['初遇高光']);

      const updated = await updateVolumeRetrospectiveNotesOp(
        {
          projectPath: projectDir,
          volumeId: 'vol-01',
          authorHighlights: ['初遇高光', '雨夜决斗'],
          nextVolumeMandates: ['交代玉佩来历', '引入北境线'],
        },
        generalScope,
      );
      expect(updated).not.toBeNull();
      expect(updated!.payload.authorHighlights).toEqual(['初遇高光', '雨夜决斗']);
      expect(updated!.payload.nextVolumeMandates).toEqual(['交代玉佩来历', '引入北境线']);
      expect(updated!.handoffPrompt).toContain('[author_highlights]');
      expect(updated!.handoffPrompt).toContain('雨夜决斗');
      expect(updated!.handoffPrompt).toContain('[next_volume_mandates]');
      expect(updated!.handoffPrompt).toContain('引入北境线');

      // Dual-track Fail-Closed: all_ages cannot update adult_only retrospective
      await expect(
        updateVolumeRetrospectiveNotesOp(
          {
            projectPath: projectDir,
            volumeId: 'vol-01',
            ratingScope: 'adult_only',
            authorHighlights: ['x'],
          },
          generalScope,
        ),
      ).rejects.toThrow(/rating-track-blocked/);

      // P1-3 shell: undoEntityRename removes consumed patchId after successful undo
      const doc = createEmptyProjectDocument('Rename Test', 'novel');
      doc.asset_cards = [
        { id: 'c-hero', type: 'character', name: '林渊', status: 'draft' },
      ] as unknown as typeof doc.asset_cards;
      saveProject(projectDir, doc);
      writeFileSync(path.join(projectDir, 'chapters', 'ch-001.md'), '林渊拔剑。', 'utf8');

      const service = createCocreationKernelService({ derivedIndexBus: null });
      const preview = await service.previewEntityRename(
        { projectPath: projectDir, entityId: 'c-hero', requestedName: '沈砚' },
        generalScope,
      );
      const execRes = await service.executeEntityRename(
        {
          projectPath: projectDir,
          entityId: 'c-hero',
          newName: '沈砚',
          expectedBaselineHash: preview.baselineHash,
        },
        generalScope,
      );
      const undo1 = await service.undoEntityRename(
        { projectPath: projectDir, patchId: execRes.undoPatch.patchId },
        generalScope,
      );
      expect(undo1.ok).toBe(true);
      // Consumed patch must be evicted so re-submitting fails closed
      await expect(
        service.undoEntityRename(
          { projectPath: projectDir, patchId: execRes.undoPatch.patchId },
          generalScope,
        ),
      ).rejects.toThrow(/rename-undo-patch-not-found/);
    });

    it('Review P1 #3 & P2 #13: LCM projectKbSearch strips setting_card secrets/adultOnly & DerivedIndexBus reuses resolveSettingMdRatingScope for settings/r18 and body', async () => {
      // 1. Review P1 #3: sanitizeLcmKbSearchHits strips author secrets & adultOnly fields/cards
      const generalWithSecretsAndAdult = {
        id: 'char-hero',
        type: 'character',
        name: '林晚',
        status: 'draft',
        personality: { coreTraits: ['沉稳'], innerTruth: 'HIDDEN_INNER_TRUTH' },
        secrets: { surface: '学徒', truth: 'HIDDEN_SECRET_TRUTH' },
        details: {
          public_trait: 'PUBLIC_SWORD_STYLE',
          intimate_pref: 'ADULT_CUSTOM_FIELD_SECRET',
        },
      };
      const adultCategoryCard = {
        id: 'card-r18',
        type: 'lore',
        customCategory: 'r18_fetish',
        name: '暗夜秘录',
        status: 'draft',
        details: { note: 'ADULT_CAT_BODY' },
      };
      const rawHits = [
        {
          entryId: 'char-hero',
          sourceKind: 'setting_card',
          bodyText: JSON.stringify(generalWithSecretsAndAdult),
          score: 0.9,
        },
        {
          entryId: 'card-r18',
          sourceKind: 'setting_card',
          bodyText: JSON.stringify(adultCategoryCard),
          score: 0.8,
        },
        { entryId: 'ch-1#c0', sourceKind: 'chapter', bodyText: '第一章正文片段', score: 0.7 },
      ];

      const allAgesOut = sanitizeLcmKbSearchHits(rawHits, {
        allowAdult: false,
        cardSchema: TEST_CARD_SCHEMA,
        stripAdult: stripAdultFieldsFromAssetCard,
      });
      expect(allAgesOut.map((h) => h.id)).toEqual(['char-hero', 'ch-1#c0']);
      const heroAllAges = allAgesOut.find((h) => h.id === 'char-hero')!;
      expect(heroAllAges.excerpt).toContain('PUBLIC_SWORD_STYLE');
      expect(heroAllAges.excerpt).not.toContain('HIDDEN_SECRET_TRUTH');
      expect(heroAllAges.excerpt).not.toContain('HIDDEN_INNER_TRUTH');
      expect(heroAllAges.excerpt).not.toContain('ADULT_CUSTOM_FIELD_SECRET');

      const adultTrackOut = sanitizeLcmKbSearchHits(rawHits, {
        allowAdult: true,
        cardSchema: TEST_CARD_SCHEMA,
        stripAdult: stripAdultFieldsFromAssetCard,
      });
      expect(adultTrackOut.map((h) => h.id)).toEqual(['char-hero', 'card-r18', 'ch-1#c0']);
      const heroAdult = adultTrackOut.find((h) => h.id === 'char-hero')!;
      expect(heroAdult.excerpt).not.toContain('HIDDEN_SECRET_TRUTH');
      expect(heroAdult.excerpt).not.toContain('HIDDEN_INNER_TRUTH');
      expect(heroAdult.excerpt).toContain('ADULT_CUSTOM_FIELD_SECRET');

      // 2. Review P2 #13: DerivedIndexBus detects settings/r18/... path and conservative adult body via resolveSettingMdRatingScope
      mkdirSync(path.join(projectDir, 'settings', 'r18'), { recursive: true });
      writeFileSync(
        path.join(projectDir, 'settings', 'r18', 'taboo.md'),
        '# 路径成人设定\n普通描述文本。',
        'utf8',
      );
      writeFileSync(
        path.join(projectDir, 'settings', 'body-r18.md'),
        '# 普通标题\n此处为限制级成人向描写。',
        'utf8',
      );
      writeFileSync(
        path.join(projectDir, 'settings', 'safe.md'),
        '# 安全设定\n学院基础规则。',
        'utf8',
      );

      const bus = new DerivedIndexBus({
        batchWindowMs: 5,
        embeddingCache: new SharedEmbeddingCache(),
      });
      try {
        bus.publish({ projectDir, scope: 'settings', revision: 1 });
        await bus.waitForIdle(projectDir, { includeGraph: true });
        const db = openProjectSqliteDatabase(projectDir);
        const scopes = Object.fromEntries(
          (
            db
              .prepare('SELECT file_rel_path, rating_scope FROM derived_index_files')
              .all() as Array<{
              file_rel_path: string;
              rating_scope: string;
            }>
          ).map((r) => [r.file_rel_path, r.rating_scope]),
        );
        expect(scopes['settings/r18/taboo.md']).toBe('adult_only');
        expect(scopes['settings/body-r18.md']).toBe('adult_only');
        expect(scopes['settings/safe.md']).toBe('general');
      } finally {
        await bus.dispose();
      }
    });
  },
);
