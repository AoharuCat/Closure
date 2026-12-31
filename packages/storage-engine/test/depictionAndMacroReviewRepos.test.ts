import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { encodeFloat32Blob } from '../src/db/sharedEmbeddingCache';
import {
  computeDepictionFacetId,
  deleteDepictionExposuresForChapter,
  extractChapterDepictionExposures,
  makeDepictionScannedSentinelRecord,
  migrateLegacyProjectIdForDepictionExposure,
  queryChapterDepictionExposureContext,
  replaceChapterDepictionExposures,
  upsertChapterDepictionExposures,
} from '../src/db/depictionExposureRepository';
import {
  getMacroReviewByTarget,
  isMacroReviewFingerprintFresh,
  listMacroReviewChunks,
  listMacroReviews,
  markSpanningMacroReviewsStale,
  migrateLegacyProjectIdForMacroReviews,
  migrateLegacyVolumeRetrospectivesToMacroReviews,
  resetMacroReviewDerivedColumns,
  upsertMacroReview,
  upsertMacroReviewChunk,
} from '../src/db/macroReviewRepository';
import {
  PROJECT_SQLITE_TABLE_NAMES,
  initProjectDatabaseSchema,
  migrateLegacyProjectIdInProjectDb,
  resetProjectDerivedTables,
} from '../src/db/projectDatabase';
import { PROJECT_SCOPED_SQLITE_TABLES } from '../src/db/projectScopedTables';
import {
  clusterCrossUnitBeatMonotony,
  scanDraftDepictionEchoes,
} from '../src/graphRag/depictionEchoScanner';

const openedDbs: Database.Database[] = [];

function createProjectDb(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  initProjectDatabaseSchema(db);
  openedDbs.push(db);
  return db;
}

afterEach(() => {
  while (openedDbs.length > 0) {
    const db = openedDbs.pop()!;
    if (db.open) db.close();
  }
});

describe('depictionExposureRepository', () => {
  it('enforces entity co-occurrence, strips restricted blocks, supports cardless mods and deterministic facet_id', () => {
    const text = [
      '路人甲穿着旧黑大衣匆匆穿过巷口。',
      '雨水噼啪砸在青石板上，街灯闪烁不定。',
      '远处钟楼响了三声。',
      '<!-- author_only -->作者私密备忘：黑大衣里藏着绝密地图。<!-- /author_only -->',
      '<!-- adult_only -->不可展示的成人段落与黑大衣。<!-- /adult_only -->',
      '林砚推开铁门，随手扶了扶缠布长刀。',
      '那件黑大衣的肩头还沾着未干的霜雪。',
      '酒保低头擦着杯子，银白短发垂在额前。',
    ].join('');

    const records = extractChapterDepictionExposures({
      projectId: '10001',
      chapterId: 'ch_01',
      chapterText: text,
      ratingScope: 'general',
      entities: [
        {
          entityId: 'char_lin',
          name: '林砚',
          aliases: ['阿砚'],
          slots: {
            attireAndDemeanor: '黑大衣，散漫佛系',
            ironicProp: '缠布长刀',
          },
        },
        {
          entityId: 'char_bartender',
          name: '酒保',
        },
      ],
      indulgences: [
        { id: 'ind_blade', anchorKeywords: ['缠布长刀'], ratingScope: 'general' },
        { id: 'ind_adult', anchorKeywords: ['黑大衣'], ratingScope: 'adult_only' },
      ],
    });

    const linCoatFacet = computeDepictionFacetId('char_lin', 'attireAndDemeanor', '黑大衣');
    const linCoat = records.find((r) => r.entityId === 'char_lin' && r.facetId === linCoatFacet);
    expect(linCoat).toBeDefined();
    expect(linCoat!.excerpt).toContain('肩头还沾着未干的霜雪');
    expect(linCoat!.excerpt).not.toContain('路人甲');
    expect(linCoat!.excerpt).not.toContain('作者私密备忘');
    expect(linCoat!.excerpt).not.toContain('不可展示的成人段落');
    expect(linCoat!.excerpt.length).toBeLessThanOrEqual(120);

    // Non-co-occurring mention at sentence 0 must NOT attach to char_lin if only sentence 0 has it.
    const isolated = extractChapterDepictionExposures({
      projectId: '10001',
      chapterId: 'ch_02',
      chapterText: '路人穿着黑大衣走过。雨水打在屋顶。钟声敲响。林砚独自坐在炉火旁喝茶。',
      entities: [{ entityId: 'char_lin', name: '林砚', slots: { attireAndDemeanor: '黑大衣' } }],
    });
    expect(isolated).toHaveLength(0);

    // Cardless entity extracts modifier phrases as cardless_mod.
    const bartenderMod = records.find(
      (r) => r.entityId === 'char_bartender' && r.facetKind === 'cardless_mod',
    );
    expect(bartenderMod).toBeDefined();

    // General chapter records general indulgence, skips adult_only indulgence.
    expect(records.some((r) => r.entityId === 'indulgence:ind_blade')).toBe(true);
    expect(records.some((r) => r.entityId === 'indulgence:ind_adult')).toBe(false);
  });

  it('computes dynamic narrative order 3-states, ignores flashbacks, enforces !allowAdult, POV, and horizon', () => {
    const db = createProjectDb();
    const coatFacet = computeDepictionFacetId('char_main', 'attireAndDemeanor', '黑大衣');
    const bladeFacet = computeDepictionFacetId('char_main', 'ironicProp', '缠布长刀');
    const minorFacet = computeDepictionFacetId('char_minor', 'visualSignature', '独眼');

    upsertChapterDepictionExposures(db, [
      {
        projectId: '10001',
        chapterId: 'ch_01',
        entityId: 'char_main',
        facetId: coatFacet,
        facetKind: 'attireAndDemeanor',
        povTrack: 'main',
        inStoryTimeAnchor: 'day1',
        isFlashback: false,
        excerpt: '林砚披着黑大衣走进雨幕。',
        sourceContentHash: 'h1',
        ratingScope: 'general',
        updatedAtMs: 100,
      },
      {
        projectId: '10001',
        chapterId: 'ch_02',
        entityId: 'char_minor',
        facetId: minorFacet,
        facetKind: 'visualSignature',
        povTrack: 'main',
        inStoryTimeAnchor: 'day2',
        isFlashback: false,
        excerpt: '独眼铁匠敲下铁锤。',
        sourceContentHash: 'h2',
        ratingScope: 'general',
        updatedAtMs: 200,
      },
      {
        // Flashback in ch_28 must NOT reset ch_01's mainline distance!
        projectId: '10001',
        chapterId: 'ch_28',
        entityId: 'char_main',
        facetId: coatFacet,
        facetKind: 'attireAndDemeanor',
        povTrack: 'main',
        inStoryTimeAnchor: 'flashback',
        isFlashback: true,
        excerpt: '回忆里的黑大衣。',
        sourceContentHash: 'h28',
        ratingScope: 'general',
        updatedAtMs: 300,
      },
      {
        projectId: '10001',
        chapterId: 'ch_29',
        entityId: 'char_main',
        facetId: bladeFacet,
        facetKind: 'ironicProp',
        povTrack: 'main',
        inStoryTimeAnchor: 'day29',
        isFlashback: false,
        excerpt: '成人支线里的缠布长刀。',
        sourceContentHash: 'h29',
        ratingScope: 'adult_only',
        updatedAtMs: 400,
      },
      {
        projectId: '10001',
        chapterId: 'ch_15',
        entityId: 'indulgence:ind_humor',
        facetId: 'f_ind',
        facetKind: 'indulgence',
        povTrack: 'main',
        inStoryTimeAnchor: 'day15',
        isFlashback: false,
        excerpt: '毕爵士又把茶杯拿反了。',
        sourceContentHash: 'h15',
        ratingScope: 'general',
        updatedAtMs: 500,
      },
    ]);

    const orderMap: Record<string, number> = {};
    for (let i = 1; i <= 30; i += 1) orderMap[`ch_${String(i).padStart(2, '0')}`] = i;

    const generalCtx = queryChapterDepictionExposureContext(db, {
      projectId: '10001',
      chapterId: 'ch_30',
      onStageEntityIds: ['char_main', 'char_minor'],
      narrativeOrderMap: orderMap,
      allowAdult: false,
      adultChapterIds: ['ch_29'],
      povKind: 'author',
      minorEntityIds: ['char_minor'],
      expectedFacetsByEntity: {
        char_main: [
          { facetId: coatFacet, facetKind: 'attireAndDemeanor' },
          { facetId: bladeFacet, facetKind: 'ironicProp' },
        ],
      },
    });

    // ch_01 -> ch_30 = distance 29 >= 25 (fading), flashback at ch_28 ignored
    const coatEntry = generalCtx.entries.find((e) => e.facetId === coatFacet);
    expect(coatEntry?.state).toBe('fading');
    expect(coatEntry?.narrativeDistance).toBe(29);

    // adult_only ch_29 completely invisible under !allowAdult -> bladeFacet stays unestablished
    const bladeEntry = generalCtx.entries.find((e) => e.facetId === bladeFacet);
    expect(bladeEntry?.state).toBe('unestablished');

    // minor entity distance 28 >= 10 -> fading
    const minorEntry = generalCtx.entries.find((e) => e.facetId === minorFacet);
    expect(minorEntry?.state).toBe('fading');

    // backfill excludes adult chapter ch_29 AND target chapter ch_30 -> total = 28
    expect(generalCtx.backfillProgress.total).toBe(28);
    expect(generalCtx.indulgenceRecentHits.ind_humor).toEqual([15]);

    // Unknown target chapter without horizon falls back to maxKnownOrdinal + 1 (31), NOT Infinity
    const sentinelRec = makeDepictionScannedSentinelRecord({
      projectId: '10001',
      chapterId: 'ch_03',
      sourceContentHash: 's3',
      ratingScope: 'general',
      nowMs: 120,
    });
    upsertChapterDepictionExposures(db, [sentinelRec]);
    const unknownCtx = queryChapterDepictionExposureContext(db, {
      projectId: '10001',
      chapterId: 'ch_new_unindexed',
      onStageEntityIds: ['char_main'],
      narrativeOrderMap: { ch_01: 1, ch_03: 3, ch_25: 25 },
      allowAdult: false,
    });
    expect(unknownCtx.entries.some((e) => e.entityId === '__scanned__')).toBe(false);
    expect(unknownCtx.backfillProgress).toEqual({ done: 2, total: 3 });
    expect(unknownCtx.entries.find((e) => e.facetId === coatFacet)?.narrativeDistance).toBe(25);

    // Reader POV strips indulgence:* completely
    const readerCtx = queryChapterDepictionExposureContext(db, {
      projectId: '10001',
      chapterId: 'ch_30',
      onStageEntityIds: ['char_main'],
      narrativeOrderMap: orderMap,
      allowAdult: false,
      povKind: 'reader',
    });
    expect(readerCtx.indulgenceRecentHits).toEqual({});

    // Reordering narrativeOrderMap dynamically changes distance without touching DB; horizon caps future chapters
    const reordered = { ...orderMap, ch_01: 27, ch_30: 30 };
    const horizonCtx = queryChapterDepictionExposureContext(db, {
      projectId: '10001',
      chapterId: 'ch_30',
      onStageEntityIds: ['char_main', 'char_minor'],
      narrativeOrderMap: reordered,
      allowAdult: false,
      horizonMaxOrdinal: 10,
    });
    // ch_01 moved to ordinal 27 > horizon 10 -> excluded! Only ch_02 (ord 2) visible.
    expect(horizonCtx.entries.some((e) => e.facetId === coatFacet)).toBe(false);
    expect(horizonCtx.entries.some((e) => e.facetId === minorFacet)).toBe(true);

    // Delete & replace helpers
    expect(deleteDepictionExposuresForChapter(db, '10001', 'ch_02')).toBe(1);
    expect(replaceChapterDepictionExposures(db, '10001', 'ch_01', [])).toBe(0);
  });
});

describe('macroReviewRepository & projectDatabase lifecycle', () => {
  it('registers new tables, migrates legacy volume retrospectives idempotently, preserves author annotations on reset, and uses UPDATE OR IGNORE', () => {
    expect(PROJECT_SQLITE_TABLE_NAMES).toContain('project_depiction_exposure');
    expect(PROJECT_SQLITE_TABLE_NAMES).toContain('project_macro_reviews');
    expect(PROJECT_SQLITE_TABLE_NAMES).toContain('project_macro_review_chunks');
    const scopedNames = PROJECT_SCOPED_SQLITE_TABLES.map((t) => t.table);
    expect(scopedNames.indexOf('project_macro_review_chunks')).toBeLessThan(
      scopedNames.indexOf('project_macro_reviews'),
    );

    const db = createProjectDb();
    db.prepare(
      `INSERT INTO project_volume_retrospectives (
         retro_id, project_id, volume_id, volume_index, start_chapter_order,
         end_chapter_order, rating_scope, payload_json, handoff_prompt, created_at_ms, updated_at_ms
       ) VALUES ('retro_1', '10001', 'vol_1', 1, 1, 30, 'general', '{"ok":true}', '下卷保持冷硬基调', 1000, 1200)`,
    ).run();

    // Verify DESC ordering picks newest row when a legacy table without UNIQUE holds duplicates
    const dupDb = new Database(':memory:');
    openedDbs.push(dupDb);
    dupDb.exec(`
      CREATE TABLE project_volume_retrospectives (
        retro_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, volume_id TEXT NOT NULL,
        volume_index INTEGER NOT NULL, start_chapter_order INTEGER NOT NULL, end_chapter_order INTEGER NOT NULL,
        rating_scope TEXT NOT NULL, payload_json TEXT NOT NULL, handoff_prompt TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL
      );
      INSERT INTO project_volume_retrospectives VALUES
        ('r_old', '10001', 'vol_dup', 1, 1, 10, 'general', '{}', '最旧交接', 100, 100),
        ('r_new', '10001', 'vol_dup', 1, 1, 10, 'general', '{}', '最新交接', 200, 900);
    `);
    initProjectDatabaseSchema(dupDb);
    const picked = getMacroReviewByTarget(dupDb, {
      projectId: '10001',
      scopeLevel: 'volume',
      targetId: 'vol_dup',
      ratingScope: 'general',
    });
    expect(picked?.reviewId).toBe('r_new');
    expect(picked?.handoffReadonlyFactsJson).toContain('最新交接');

    expect(migrateLegacyVolumeRetrospectivesToMacroReviews(db)).toBe(1);
    // Idempotent second run inserts 0 duplicates
    expect(migrateLegacyVolumeRetrospectivesToMacroReviews(db)).toBe(0);

    const migrated = getMacroReviewByTarget(db, {
      projectId: '10001',
      scopeLevel: 'volume',
      targetId: 'vol_1',
      ratingScope: 'general',
    });
    expect(migrated?.reviewId).toBe('retro_1');
    expect(migrated?.handoffReadonlyFactsJson).toContain('下卷保持冷硬基调');

    // Upsert with author annotations + chunks
    const saved = upsertMacroReview(db, {
      projectId: '10001',
      scopeLevel: 'unit',
      targetId: 'unit_1',
      startChapterOrder: 1,
      endChapterOrder: 8,
      chapterSetSha256: 'sha_u1',
      ratingScope: 'general',
      status: 'completed',
      layer1Json: '{"chapterCount":8}',
      layer2Json: '{"readingPullSummary":"紧凑"}',
      authorHighlightsJson: '[{"id":"hl_1","excerpt":"雨夜刀光"}]',
      approvedMandatesJson: '[{"id":"m_1","proposal":"下一单元加压"}]',
    });
    upsertMacroReviewChunk(db, {
      reviewId: saved.reviewId,
      chunkIndex: 0,
      chunkKind: 'unit_full',
      chapterIds: ['ch_01', 'ch_02'],
      chunkSha256: 'csha_0',
      status: 'completed',
      resultJson: '{}',
    });
    expect(listMacroReviewChunks(db, saved.reviewId)).toHaveLength(1);
    expect(
      isMacroReviewFingerprintFresh(db, {
        projectId: '10001',
        scopeLevel: 'unit',
        targetId: 'unit_1',
        ratingScope: 'general',
        chapterSetSha256: 'sha_u1',
      }).fresh,
    ).toBe(true);

    // Spanning stale marks stale=1 without wiping author annotations
    expect(markSpanningMacroReviewsStale(db, '10001', 5, 'chapter_edited')).toBe(2);
    const staled = getMacroReviewByTarget(db, {
      projectId: '10001',
      scopeLevel: 'unit',
      targetId: 'unit_1',
      ratingScope: 'general',
    });
    expect(staled?.stale).toBe(true);
    expect(staled?.authorHighlightsJson).toContain('雨夜刀光');

    // resetProjectDerivedTables clears chunks + depiction exposure, resets derived columns, PRESERVES author highlights & approved mandates
    upsertChapterDepictionExposures(db, [
      {
        projectId: '10001',
        chapterId: 'ch_01',
        entityId: 'e1',
        facetId: 'f1',
        facetKind: 'visualSignature',
        povTrack: 'main',
        inStoryTimeAnchor: '',
        isFlashback: false,
        excerpt: '测试',
        sourceContentHash: 'h',
        ratingScope: 'general',
        updatedAtMs: 1,
      },
    ]);
    resetProjectDerivedTables(db);
    expect(db.prepare('SELECT COUNT(*) AS c FROM project_depiction_exposure').get()).toEqual({
      c: 0,
    });
    expect(listMacroReviewChunks(db, saved.reviewId)).toHaveLength(0);
    const afterReset = getMacroReviewByTarget(db, {
      projectId: '10001',
      scopeLevel: 'unit',
      targetId: 'unit_1',
      ratingScope: 'general',
    });
    expect(afterReset?.stale).toBe(true);
    expect(afterReset?.layer2Json).toBeNull();
    expect(afterReset?.authorHighlightsJson).toContain('雨夜刀光');
    expect(afterReset?.approvedMandatesJson).toContain('下一单元加压');

    // UPDATE OR IGNORE prevents UNIQUE crash when legacy and authoritative rows collide
    upsertMacroReview(db, {
      projectId: 'legacy-dir',
      scopeLevel: 'unit',
      targetId: 'unit_1',
      startChapterOrder: 1,
      endChapterOrder: 8,
      chapterSetSha256: 'sha_old',
      ratingScope: 'general',
      status: 'completed',
    });
    upsertMacroReview(db, {
      projectId: 'legacy-dir',
      scopeLevel: 'unit',
      targetId: 'unit_2',
      startChapterOrder: 9,
      endChapterOrder: 16,
      chapterSetSha256: 'sha_old2',
      ratingScope: 'general',
      status: 'completed',
    });
    upsertChapterDepictionExposures(db, [
      {
        projectId: '10001',
        chapterId: 'ch_01',
        entityId: 'e1',
        facetId: 'f1',
        facetKind: 'visualSignature',
        povTrack: 'main',
        inStoryTimeAnchor: '',
        isFlashback: false,
        excerpt: '新',
        sourceContentHash: 'h',
        ratingScope: 'general',
        updatedAtMs: 2,
      },
      {
        projectId: 'legacy-dir',
        chapterId: 'ch_01',
        entityId: 'e1',
        facetId: 'f1',
        facetKind: 'visualSignature',
        povTrack: 'main',
        inStoryTimeAnchor: '',
        isFlashback: false,
        excerpt: '旧',
        sourceContentHash: 'h',
        ratingScope: 'general',
        updatedAtMs: 1,
      },
      {
        projectId: 'legacy-dir',
        chapterId: 'ch_02',
        entityId: 'e1',
        facetId: 'f2',
        facetKind: 'visualSignature',
        povTrack: 'main',
        inStoryTimeAnchor: '',
        isFlashback: false,
        excerpt: '旧2',
        sourceContentHash: 'h',
        ratingScope: 'general',
        updatedAtMs: 1,
      },
    ]);
    db.prepare('UPDATE project_meta SET project_id = ? WHERE singleton = 1').run('legacy-dir');
    expect(() => migrateLegacyProjectIdInProjectDb(db, '/tmp/legacy-dir', '10001')).not.toThrow();
    expect(migrateLegacyProjectIdForDepictionExposure(db, '10001', 'legacy-dir')).toBe(0);
    expect(migrateLegacyProjectIdForMacroReviews(db, '10001', 'legacy-dir')).toBe(0);
    expect(
      listMacroReviews(db, { projectId: '10001', allowAdult: false }).some(
        (r) => r.targetId === 'unit_2',
      ),
    ).toBe(true);
    expect(resetMacroReviewDerivedColumns(db, '10001').resetReviews).toBeGreaterThanOrEqual(2);
  });
});

describe('depictionEchoScanner', () => {
  it('scores semantic sentence echoes, filters mismatched model_sig, and degrades cleanly on timeout', async () => {
    const res = await scanDraftDepictionEchoes({
      draftText: '他披着黑色长风衣，背负缠布长刀踏入雨夜。窗外乌云低垂。',
      priorExposures: [
        {
          chapterId: 'ch_01',
          entityId: 'char_lin',
          excerpt: '黑大衣与缠布长刀在雨中泛着冷光。',
          embedding: [1, 0, 0, 0],
          modelSig: 'bge-m3',
          embeddingDim: 4,
        },
        {
          // Mismatched modelSig precomputed vector must be ignored (re-embedded cleanly)
          chapterId: 'ch_02',
          entityId: 'char_lin',
          excerpt: '厨房飘出烤面包香气。',
          embedding: [1, 0, 0, 0],
          modelSig: 'old-model',
          embeddingDim: 4,
        },
      ],
      allowSemanticScan: true,
      modelSig: 'bge-m3',
      expectedEmbeddingDim: 4,
      threshold: 0.72,
      embedTexts: async (texts) =>
        texts.map((t) => {
          if (t.includes('长刀')) return [0.98, 0.2, 0, 0];
          if (t.includes('乌云')) return [0, 0, 1, 0];
          return [0, 0, 0, 1];
        }),
    });
    expect(res.semanticChannelDegraded).toBe(false);
    expect(res.topPairs).toHaveLength(1);
    expect(res.topPairs[0]!.priorChapterId).toBe('ch_01');
    expect(res.topPairs[0]!.score).toBeGreaterThanOrEqual(0.72);

    // Timeout degrades cleanly to n-gram fallback with semanticChannelDegraded = true
    const degraded = await scanDraftDepictionEchoes({
      draftText: '林砚披着黑色长风衣背着缠布长刀踏进军营。',
      priorExposures: [
        {
          chapterId: 'ch_01',
          entityId: 'char_lin',
          excerpt: '林砚披着黑色长风衣背着缠布长刀走进军营。',
        },
      ],
      allowSemanticScan: true,
      timeoutMs: 60,
      embedTexts: async (_texts, signal) =>
        await new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    });
    expect(degraded.semanticChannelDegraded).toBe(true);
    expect(degraded.degradedReason).toBe('semantic_timeout');
    expect(degraded.topPairs.length).toBeGreaterThanOrEqual(1);
  });

  it('clusters cross-unit beat monotony from derived_index_chunks respecting rating_scope and model_sig', () => {
    const db = createProjectDb();
    db.prepare('UPDATE project_meta SET active_generation = 1 WHERE singleton = 1').run();
    const insert = db.prepare(
      `INSERT INTO derived_index_chunks (
         chunk_key, project_id, generation_id, file_rel_path, chapter_id, chunk_index,
         char_start, char_end, normalized_chunk_hash, model_sig, rating_scope,
         text_content, embedding_blob, embedding_dim, updated_at_ms
       ) VALUES (?, '10001', 1, 'ch.md', ?, 0, 0, 50, 'h', ?, ?, ?, ?, 4, 1)`,
    );
    const vBeat = encodeFloat32Blob(Float32Array.from([1, 0, 0, 0]));
    const vOther = encodeFloat32Blob(Float32Array.from([0, 1, 0, 0]));
    insert.run('k_u1', 'ch_01', 'bge-m3', 'general', '敌人设下埋伏，主角借地形反杀破局。', vBeat);
    insert.run('k_u2', 'ch_09', 'bge-m3', 'general', '敌军伏击，主角利用高地陷阱反杀突围。', vBeat);
    insert.run('k_u3_adult', 'ch_17', 'bge-m3', 'adult_only', '成人支线桥段。', vBeat);
    insert.run('k_u3_wrong_model', 'ch_18', 'other-model', 'general', '异模型向量。', vBeat);
    insert.run('k_u2_diff', 'ch_10', 'bge-m3', 'general', '平静的战后茶话会。', vOther);

    const clusters = clusterCrossUnitBeatMonotony(db, {
      projectId: '10001',
      unitChapterMap: { ch_01: 'u1', ch_09: 'u2', ch_10: 'u2', ch_17: 'u3', ch_18: 'u3' },
      allowAdult: false,
      modelSig: 'bge-m3',
      embeddingDim: 4,
      minCosine: 0.8,
    });
    expect(clusters).toHaveLength(1);
    expect(clusters[0]!.unitIds).toEqual(['u1', 'u2']);
    expect(clusters[0]!.chapterIds).toEqual(['ch_01', 'ch_09']);
  });
});
