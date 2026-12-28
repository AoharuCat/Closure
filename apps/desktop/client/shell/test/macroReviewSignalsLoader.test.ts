import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { detectMacroReviewBoundary, packMacroReviewEvidence } from '@closure/creative-domains';
import {
  enrichChaptersWithAuthorialSignals,
  loadMacroLedgerSignals,
  resolveChapterMacroBoundaryDecision,
} from '../main/runtime/macroReviewSignalsLoader';

describe('macroReviewSignalsLoader Wave 1C — 5 production dead-link fixes', () => {
  it('resolves unit and volume boundaries from episode_outlines / outline_v2.story_units / scene_graph when novel.chapters has no unit_ref or volume_id', () => {
    const doc: Record<string, unknown> = {
      novel: {
        chapters: [
          { id: 'ch1', title: '一', sort_order: 1, episodeRefs: ['ep1'] },
          { id: 'ch2', title: '二', sort_order: 2, episodeRefs: ['ep2'] },
          { id: 'ch3', title: '三', sort_order: 3, episodeRefs: ['ep3'] },
        ],
      },
      outline_v2: {
        phases: [
          {
            id: 'vol-1',
            title: '第一卷',
            story_units: [{ id: 'unit-a', title: '雨夜案', phase_ref: 'vol-1' }],
          },
          { id: 'vol-2', title: '第二卷' },
        ],
      },
      episode_outlines: [
        { id: 'ep1', index: 0, title: '集1', phase_ref: 'vol-1', unit_ref: 'unit-a' },
        { id: 'ep2', index: 1, title: '集2', phase_ref: 'vol-1', unit_ref: 'unit-a' },
        { id: 'ep3', index: 2, title: '集3', phase_ref: 'vol-2', unit_ref: 'unit-b' },
      ],
      scene_graph: {
        nodes: [
          {
            id: 's1',
            episodeId: 'ep1',
            storyTime: 0,
            presentationOrder: { chapter: 0, pos: 0 },
            role: 'normal',
            lineTags: [],
          },
        ],
        edges: [],
        lines: [],
        art_overrides: [],
        version: 1,
        updatedBy: 'user',
      },
    };

    const mid = resolveChapterMacroBoundaryDecision(doc, 'ch1', detectMacroReviewBoundary);
    expect(mid).toBeNull();

    const volEnd = resolveChapterMacroBoundaryDecision(doc, 'ch2', detectMacroReviewBoundary);
    expect(volEnd).not.toBeNull();
    expect(volEnd?.scopeLevel).toBe('volume');
    expect(volEnd?.targetId).toBe('vol-1');

    // Enriching chapters also populates unitId/volumeId + mixed emotion_curve authorPulse
    const enriched = enrichChaptersWithAuthorialSignals(
      [
        { chapterId: 'ch1', order: 1, text: '' },
        { chapterId: 'ch2', order: 2, text: '' },
        { chapterId: 'ch3', order: 3, text: '' },
      ],
      {
        ...doc,
        emotion_curve: {
          unit: 'scene',
          points: [
            { refId: 's1', author_pulse: 'fond', characters: [] },
            { refId: 'ep2', authorPulse: 'obsessed', characters: [] },
          ],
        },
      },
      true,
    );
    expect(enriched[0]).toMatchObject({ unitId: 'unit-a', volumeId: 'vol-1', authorPulse: 'fond' });
    expect(enriched[1]).toMatchObject({
      unitId: 'unit-a',
      volumeId: 'vol-1',
      authorPulse: 'obsessed',
    });
    expect(enriched[2]).toMatchObject({ unitId: 'unit-b', volumeId: 'vol-2' });
  });

  it('triggers unit closure from arc_registry.beats even without next chapter boundary change', () => {
    const doc: Record<string, unknown> = {
      novel: {
        chapters: [
          { id: 'ch1', title: '一', sort_order: 1, episodeRefs: ['ep1'] },
          { id: 'ch2', title: '二', sort_order: 2, episodeRefs: ['ep2'] },
        ],
      },
      episode_outlines: [
        { id: 'ep1', index: 0, title: '集1' },
        { id: 'ep2', index: 1, title: '集2' },
      ],
      arc_registry: {
        beats: [
          {
            id: 'b1',
            episodeId: 'ep1',
            episodeIndex: 0,
            arcRef: 'unit-arc-1',
            arcKind: 'unit',
            action: 'close',
            grounding: '收束原句',
          },
        ],
      },
    };
    const dec = resolveChapterMacroBoundaryDecision(doc, 'ch1', detectMacroReviewBoundary);
    expect(dec).not.toBeNull();
    expect(dec?.scopeLevel).toBe('unit');
    expect(dec?.targetId).toBe('unit-arc-1');
  });

  it('feeds info_release_map, growth_curve, arc_registry.beats, knowledge events, and prose agency into packMacroReviewEvidence to fire epistemic_gap_stall and character_toolization', () => {
    const db = new Database(':memory:');
    db.exec(`
      CREATE TABLE project_knowledge_events (
        event_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        character_id TEXT NOT NULL,
        character_name TEXT NOT NULL,
        knowledge_key TEXT NOT NULL,
        statement TEXT NOT NULL,
        verb TEXT NOT NULL,
        belief TEXT,
        source_chapter_id TEXT,
        source_quote TEXT,
        status TEXT NOT NULL,
        rating_scope TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );
    `);
    db.prepare(
      `INSERT INTO project_knowledge_events VALUES ('k1','p1','c_guide','苏老','rule','所谓禁咒规则其实早就失效了','told','true','ch1','q','confirmed','general',1,1)`,
    ).run();

    const chapters = Array.from({ length: 18 }, (_, i) => ({
      chapterId: `ch${i + 1}`,
      order: i + 1,
      text:
        i < 4
          ? `苏老说道：“所谓禁咒的规则其实当年就是用来骗人的，传说里早已记载。”`
          : '林晚沉默地走在雨夜长街上。',
    }));

    const doc: Record<string, unknown> = {
      novel: {
        chapters: chapters.map((c) => ({
          id: c.chapterId,
          sort_order: c.order,
          episodeRefs: [`ep${c.order}`],
        })),
      },
      episode_outlines: chapters.map((c) => ({
        id: `ep${c.order}`,
        index: c.order - 1,
        title: c.chapterId,
      })),
      asset_cards: [
        { id: 'c_guide', type: 'character', name: '苏老' },
        { id: 'c_lin', type: 'character', name: '林晚' },
      ],
      growth_curve: [
        {
          character_id: 'c_lin',
          start_state: '戒备',
          turning_points: [
            {
              turning_point: '放下怀疑',
              linked_episode_ids: ['ep2'],
              revealLayer: 'L3_vulnerability',
            },
          ],
          regressions: [],
          linked_episode_ids: ['ep1'],
        },
      ],
      arc_registry: {
        beats: [
          {
            id: 'ab1',
            episodeId: 'ep2',
            episodeIndex: 1,
            arcRef: 'growth:c_lin',
            arcKind: 'growth',
            action: 'advance',
            revealLayer: 'L3_vulnerability',
          },
        ],
      },
      info_release_map: {
        entries: [
          {
            id: 'irm-secret',
            sceneRef: 'chapter-plan:ep1',
            episodeId: 'ep1',
            reveal: ['真凶是副院长'],
          },
          {
            id: 'irm-adult',
            sceneRef: 'chapter-plan:ep1',
            episodeId: 'ep1',
            rating_scope: 'adult_only',
            reveal: ['[ADULT_ONLY]秘密段[/ADULT_ONLY]'],
          },
        ],
      },
    };

    const signals = loadMacroLedgerSignals({
      db,
      projectId: 'p1',
      doc,
      chapters,
      allowAdult: false,
    });
    db.close();

    // Adult info_release_map entry is strictly excluded
    expect(signals.promises?.some((p) => p.itemId === 'irm:irm-adult')).toBe(false);
    expect(signals.promises?.some((p) => p.itemId === 'irm:irm-secret')).toBe(true);
    const lin = signals.characters?.find((c) => c.entityId === 'c_lin');
    expect(lin?.revealLayer).toBe(3);
    expect(lin?.revealStagnantChapters).toBe(16);
    expect(lin?.stateTransitions?.length).toBeGreaterThan(0);
    expect(lin?.stateTransitions?.map((t) => t.predicate)).toContain('成长转折');
    expect(lin?.stateTransitions?.map((t) => t.predicate)).not.toContain('growth_turning_point');
    expect(lin?.stateTransitions?.map((t) => t.predicate)).not.toContain('growth_arc');

    const pack = packMacroReviewEvidence({
      projectId: 'p1',
      scopeLevel: 'volume',
      targetId: 'vol-1',
      chapters,
      allowAdult: false,
      signals,
    });
    const codes = new Set(pack.layer1.findings.map((f) => f.issueCode));
    expect(codes.has('epistemic_gap_stall')).toBe(true);
    expect(codes.has('character_toolization')).toBe(true);
    expect(codes.has('character_growth_stagnation')).toBe(true);
  });

  it('excludes legacy episode:<adultEp> and R18 text in info_release_map and uses non-planned promise milestones for lastAdvancedOrder', () => {
    const db = new Database(':memory:');
    db.exec(`
      CREATE TABLE project_foreshadow_items (
        item_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        summary TEXT NOT NULL,
        planted_chapter_order INTEGER NOT NULL,
        resolved_chapter_order INTEGER,
        deadline_chapter_order INTEGER,
        holder_character TEXT,
        secret_from_characters_json TEXT NOT NULL,
        status TEXT NOT NULL,
        rating_scope TEXT NOT NULL
      );
    `);
    db.prepare(
      `INSERT INTO project_foreshadow_items VALUES ('pr-1','p1','foreshadow','旧钥匙','s',1,NULL,NULL,NULL,'[]','planted','general')`,
    ).run();

    const chapters = Array.from({ length: 10 }, (_, i) => ({
      chapterId: `ch${i + 1}`,
      order: i + 1,
      text: '正文。',
    }));
    const doc: Record<string, unknown> = {
      novel: {
        chapters: chapters.map((c) => ({
          id: c.chapterId,
          sort_order: c.order,
          episodeRefs: [`ep${c.order}`],
        })),
      },
      episode_outlines: chapters.map((c) => ({
        id: `ep${c.order}`,
        index: c.order - 1,
        title: c.chapterId,
        ...(c.order === 2 ? { rating_scope: 'adult_only' } : {}),
      })),
      promise_registry: {
        promises: [
          {
            id: 'pr-1',
            milestones: [
              { id: 'm1', track: 'planned', beat: 'payoff', chapterIndex: 9 },
              { id: 'm2', track: 'manuscript_verified', beat: 'advance', episodeId: 'ep6' },
            ],
          },
        ],
        beats: [],
      },
      info_release_map: {
        entries: [
          { id: 'irm-leg-adult', sceneRef: 'episode:ep2', reveal: ['成人集秘密'] },
          {
            id: 'irm-r18-text',
            sceneRef: 'chapter-plan:ep1',
            episodeId: 'ep1',
            reveal: ['R18 NSFW explicit'],
          },
          { id: 'irm-ok', sceneRef: 'chapter-plan:ep1', episodeId: 'ep1', reveal: ['普通线索'] },
        ],
      },
    };
    const signals = loadMacroLedgerSignals({
      db,
      projectId: 'p1',
      doc,
      chapters,
      allowAdult: false,
    });
    db.close();

    expect(signals.promises?.some((p) => p.itemId === 'irm:irm-leg-adult')).toBe(false);
    expect(signals.promises?.some((p) => p.itemId === 'irm:irm-r18-text')).toBe(false);
    expect(signals.promises?.some((p) => p.itemId === 'irm:irm-ok')).toBe(true);
    // Uses manuscript_verified ep6 (order 6), ignoring planned chapterIndex 9 (order 10)
    expect(signals.promises?.find((p) => p.itemId === 'pr-1')?.lastAdvancedOrder).toBe(6);
  });
});
