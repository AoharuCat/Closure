import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import type { MacroLayer2RubricOutput } from '@closure/shared-contracts';
import {
  DEPICTION_EXPOSURE_DDL,
  MACRO_REVIEW_DDL,
  upsertChapterDepictionExposures,
} from '@closure/storage-engine';
import {
  detectMacroReviewBoundary,
  packMacroReviewEvidence,
  runLayer2DeepJudge,
  type MacroChapterInput,
  type MacroJudgeInvocationRequest,
} from '../src/macroReview';

function openTestDb(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  db.exec(MACRO_REVIEW_DDL);
  db.exec(DEPICTION_EXPOSURE_DDL);
  db.exec(`
    CREATE TABLE IF NOT EXISTS project_meta (singleton INTEGER PRIMARY KEY, active_generation INTEGER NOT NULL DEFAULT 1);
    INSERT INTO project_meta (singleton, active_generation) VALUES (1, 1);
    CREATE TABLE IF NOT EXISTS derived_index_chunks (
      chunk_key TEXT PRIMARY KEY, project_id TEXT NOT NULL, generation_id INTEGER NOT NULL,
      chapter_id TEXT NOT NULL, chunk_index INTEGER NOT NULL, text_content TEXT NOT NULL,
      embedding_blob BLOB, embedding_dim INTEGER NOT NULL, model_sig TEXT NOT NULL, rating_scope TEXT NOT NULL DEFAULT 'general'
    );
  `);
  return db;
}

function makeRubricJson(
  chapters: readonly string[],
  overrides?: Partial<MacroLayer2RubricOutput>,
): string {
  const payload: MacroLayer2RubricOutput = {
    readingPullSummary: '整体推进紧凑，悬念层层递进，追读引力稳定。',
    chapterPulses: chapters.map((id, idx) => ({
      chapterId: id,
      order: idx + 1,
      pullScore: 4,
      note: '节奏顺畅',
    })),
    coreTasteFulfillment: '角色反差与执念细节均有到位呼应。',
    livingHumanVsCraftAssessment: '底盘扎实且有鲜活个人笔触。',
    dualEmotionFlowAssessment: '张弛有度，喘息与爆发衔接自然。',
    highlights: chapters[0]
      ? [
          {
            id: 'hl_1',
            chapterId: chapters[0],
            excerpt: '雨滴砸在铁皮檐口，她把断刃插回鞘里，回头笑得没心没肺。',
            reason: '极简动作里见人物筋骨与偏爱反差。',
            ratingScope: 'general',
          },
        ]
      : [],
    skipRiskRanges: [],
    ...overrides,
  };
  return JSON.stringify(payload);
}

const encodeVec = (vals: number[]): Buffer => {
  const f32 = Float32Array.from(vals);
  return Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength);
};

describe('MacroReviewEngine (L5 headless boundary-absorbing 3-level dual-eye engine)', () => {
  it('1. detects boundary absorption (even volume L3 absorbs L2 + enables milestone) and no-outline 8/30/60 fallbacks', () => {
    expect(
      detectMacroReviewBoundary({
        hasOutline: true,
        chapterOrder: 40,
        isUnitEnd: true,
        isVolumeEnd: true,
        unitId: 'u_8',
        volumeId: 'vol_2',
        volumeIndex: 2,
      }),
    ).toMatchObject({
      shouldTrigger: true,
      scopeLevel: 'volume',
      targetId: 'vol_2',
      milestoneIncluded: true,
      absorbedUnitId: 'u_8',
      triggerSource: 'outline_volume_end',
    });
    const oddVol = detectMacroReviewBoundary({
      hasOutline: true,
      chapterOrder: 20,
      isUnitEnd: true,
      isVolumeEnd: true,
      unitId: 'u_4',
      volumeId: 'vol_1',
      volumeIndex: 1,
    });
    expect(oddVol.milestoneIncluded).toBe(false);
    expect(oddVol.absorbedUnitId).toBe('u_4');
    expect(
      detectMacroReviewBoundary({
        hasOutline: true,
        chapterOrder: 10,
        isUnitEnd: true,
        unitId: 'u_2',
      }),
    ).toMatchObject({
      shouldTrigger: true,
      scopeLevel: 'unit',
      targetId: 'u_2',
      milestoneIncluded: false,
    });
    expect(
      detectMacroReviewBoundary({ hasOutline: true, chapterOrder: 9, arcClosedUnitId: 'arc_1' }),
    ).toMatchObject({
      shouldTrigger: true,
      scopeLevel: 'unit',
      targetId: 'arc_1',
      triggerSource: 'arc_emergence_close',
    });
    expect(detectMacroReviewBoundary({ hasOutline: false, chapterOrder: 7 }).shouldTrigger).toBe(
      false,
    );
    expect(detectMacroReviewBoundary({ hasOutline: false, chapterOrder: 8 })).toMatchObject({
      shouldTrigger: true,
      scopeLevel: 'unit',
      targetId: 'window:1-8',
      milestoneIncluded: false,
    });
    expect(detectMacroReviewBoundary({ hasOutline: false, chapterOrder: 30 })).toMatchObject({
      shouldTrigger: true,
      scopeLevel: 'volume',
      targetId: 'window:1-30',
      milestoneIncluded: false,
      absorbedUnitId: 'window:23-30',
    });
    expect(detectMacroReviewBoundary({ hasOutline: false, chapterOrder: 60 })).toMatchObject({
      shouldTrigger: true,
      scopeLevel: 'volume',
      targetId: 'window:31-60',
      milestoneIncluded: true,
    });
  });

  it('2. packs all 8+1 0-LLM pathologies plus absorbed volume ledger stats with language-neutral issueCodes', () => {
    const db = openTestDb();
    const clicheLine = '他嘴角微微上扬，眼底闪过一丝寒芒，空气仿佛凝固。';
    const chapters: MacroChapterInput[] = Array.from({ length: 12 }, (_, idx) => {
      const order = idx + 1;
      const speech =
        order <= 6
          ? '林默说：「走吧。」「快。」'
          : '林默长篇大论地剖析道：「鉴于当前多方博弈格局已经彻底失衡，我们必须在黎明之前重新校准防线并兼顾后勤补给线的战略安全。」';
      return {
        chapterId: `ch_${order}`,
        order,
        unitId: order <= 6 ? 'u_1' : 'u_2',
        text: `${speech}\n${order <= 5 ? clicheLine : '宛如惊涛骇浪，仿佛令人窒息，犹如刹那间难以言喻。'}\n第${order}章正文。`,
        wordCount: 2500 + order * 50,
        authorPulse: 'craft',
        conflictPattern: {
          opener: '被伏击',
          obstacle: '人数劣势',
          solution: '临阵爆种反杀',
          landing: '全员惊叹',
        },
        inStoryDaysElapsed: 0.4,
        majorEventCount: order <= 4 ? 1 : 0,
        styleMetrics:
          order <= 5
            ? { burstinessCv: 0.8, mtld: 75, purpleProseRisk: 5 }
            : { burstinessCv: 0.3, mtld: 50, purpleProseRisk: 35 },
      };
    });
    const vec = encodeVec([1, 0, 0, 0]);
    db.prepare('INSERT INTO derived_index_chunks VALUES (?, ?, 1, ?, 0, ?, ?, 4, ?, ?)').run(
      'ck1',
      'proj_1',
      'ch_2',
      '主角临阵爆种击退伏兵',
      vec,
      'sig-v1',
      'general',
    );
    db.prepare('INSERT INTO derived_index_chunks VALUES (?, ?, 1, ?, 0, ?, ?, 4, ?, ?)').run(
      'ck2',
      'proj_1',
      'ch_9',
      '主角再次爆种击溃伏兵',
      vec,
      'sig-v1',
      'general',
    );
    upsertChapterDepictionExposures(
      db,
      [1, 2, 3].map((o) => ({
        projectId: 'proj_1',
        chapterId: `ch_${o}`,
        entityId: 'char_lin',
        facetId: 'coat',
        facetKind: 'attireAndDemeanor',
        povTrack: 'main',
        inStoryTimeAnchor: '',
        isFlashback: false,
        excerpt: '黑大衣',
        sourceContentHash: `h${o}`,
        ratingScope: 'general',
        updatedAtMs: o,
      })),
    );

    const pack = packMacroReviewEvidence({
      projectId: 'proj_1',
      scopeLevel: 'volume',
      targetId: 'vol_1',
      chapters,
      allowAdult: false,
      latestBookChapterOrder: 32,
      signals: {
        db,
        monotonyVectorConfig: { modelSig: 'sig-v1', embeddingDim: 4, minCosine: 0.75 },
        powerCostAxis: [
          {
            chapterId: 'ch_1',
            order: 1,
            threatLevel: 10,
            costPaid: 10,
            scarceResourceCount: 2,
            isDepleted: false,
          },
          {
            chapterId: 'ch_2',
            order: 2,
            threatLevel: 10,
            costPaid: 10,
            scarceResourceCount: 2,
            isDepleted: false,
          },
          {
            chapterId: 'ch_10',
            order: 10,
            threatLevel: 30,
            costPaid: 2,
            scarceResourceCount: 10,
            isDepleted: false,
          },
          {
            chapterId: 'ch_11',
            order: 11,
            threatLevel: 40,
            costPaid: 2,
            scarceResourceCount: 12,
            isDepleted: false,
          },
        ],
        characters: [
          {
            entityId: 'char_lin',
            name: '林默',
            revealLayer: 1,
            revealStagnantChapters: 14,
            autonomousDecisions: 1,
            expositionLines: 8,
            stateTransitions: [
              { predicate: 'stance', fromValue: '中立', toValue: '反叛', chapterId: 'ch_10' },
            ],
          },
        ],
        worldEvents: [
          {
            eventId: 'ev_camp',
            title: '炸毁军营',
            chapterId: 'ch_2',
            order: 2,
            aftermathMentions: 0,
          },
        ],
        settingAssets: [{ assetId: 'relic_1', name: '禁忌星盘', weight: 3, volumeMentions: 0 }],
        promises: [
          {
            itemId: 'p_old',
            title: '失踪密信',
            kind: 'foreshadow',
            status: 'open',
            plantedOrder: -20,
            lastAdvancedOrder: -20,
            summary: '迟迟未推进',
          },
          {
            itemId: 'p_gap',
            title: '卧底真相',
            kind: 'info_gap',
            status: 'open',
            plantedOrder: 1,
            readerKnownOrder: -10,
            summary: '主角长期迟钝',
          },
          {
            itemId: 'p_done',
            title: '首战立威',
            kind: 'foreshadow',
            status: 'resolved',
            plantedOrder: 1,
          },
        ],
        depictionExposures: [
          {
            chapterId: 'ch_1',
            order: 1,
            entityId: 'char_lin',
            facetId: 'coat',
            facetKind: 'attireAndDemeanor',
          },
          {
            chapterId: 'ch_2',
            order: 2,
            entityId: 'char_lin',
            facetId: 'coat',
            facetKind: 'attireAndDemeanor',
          },
          {
            chapterId: 'ch_3',
            order: 3,
            entityId: 'char_lin',
            facetId: 'coat',
            facetKind: 'attireAndDemeanor',
          },
          {
            chapterId: 'ch_1',
            order: -20,
            entityId: 'char_lin',
            facetId: 'scar',
            facetKind: 'visualSignature',
          },
        ],
        volumeSettlementSignals: {
          nextVolumeHookIgnited: false,
          commitmentCount: 4,
          commitmentFulfilledCount: 1,
        },
      },
    });
    const codes = new Set(pack.layer1.findings.map((f) => f.issueCode));
    for (const code of [
      'homogenized_plot_solution',
      'power_cost_inflation',
      'resource_scarcity_evaporation',
      'character_growth_stagnation',
      'character_toolization',
      'character_voice_drift',
      'world_amnesia_zero_aftermath',
      'zombie_setting_asset',
      'suspense_shelf_life_expired',
      'epistemic_gap_stall',
      'timeline_density_distortion',
      'prose_style_drift',
      'cross_chapter_ai_cliche_ngram',
      'depiction_repetition_fatigue',
      'depiction_long_forget_gap',
      'volume_settlement_weak',
      'post_volume_sag_risk',
      'author_flow_cold_streak',
    ] as const) {
      expect(codes.has(code), `missing ${code}`).toBe(true);
    }
    expect(pack.beatClusters.length).toBeGreaterThanOrEqual(1);
    expect(pack.characterVoices[0]!.earlyDialogues.length).toBe(5);
    expect(pack.characterVoices[0]!.lateDialogues.length).toBe(5);
    expect(pack.aiClicheHeatmap[0]!.ngram).toBe('嘴角微微上扬');
    expect(pack.volumeLedger.pacingCode).toBe('volume.retrospective.pacing.summary');
    expect(pack.volumeLedger.promiseFulfillment.fulfillmentRate).toBeCloseTo(1 / 3, 2);
    expect(pack.volumeLedger.characterArcs).toHaveLength(1);
    db.close();
  });

  it('3. enforces Layer 2 blind isolation (zero Layer 1 leak), sliding windows + cliff deep-dive + milestone 8-10 slices', async () => {
    const db = openTestDb();
    const chapters: MacroChapterInput[] = Array.from({ length: 14 }, (_, i) => ({
      chapterId: `ch_${i + 1}`,
      order: i + 1,
      volumeId: i < 7 ? 'vol_1' : 'vol_2',
      volumeIndex: i < 7 ? 1 : 2,
      isVolumeClimax: i === 5 || i === 12,
      isVolumeEnd: i === 6 || i === 13,
      text: `第${i + 1}章故事正文。主角在雨夜穿行于废墟之中，寻找最后一枚遗失的徽章。`,
      authorPulse: 'craft',
    }));
    const seenRequests: MacroJudgeInvocationRequest[] = [];
    const result = await runLayer2DeepJudge({
      projectId: 'proj_blind',
      scopeLevel: 'volume',
      targetId: 'vol_2',
      volumeIndex: 2,
      milestoneIncluded: true,
      chapters,
      allBookChapters: chapters,
      allowAdult: false,
      explicitTrigger: true,
      originDrive: '想写残酷世界里一点微小的温柔反差。',
      db,
      invokeJudgeModel: async (req) => {
        seenRequests.push(req);
        const pulses = req.chapterIds.map((id, idx) => ({
          chapterId: id,
          order: Number(id.replace('ch_', '')) || idx + 1,
          pullScore: id === 'ch_6' ? 1.5 : 4.5,
          note: id === 'ch_6' ? '明显发倦' : '拉满',
        }));
        return {
          outputText: makeRubricJson(req.chapterIds, {
            chapterPulses: pulses,
            dropOffChapterId: req.chapterIds.includes('ch_6') ? 'ch_6' : undefined,
            pivotSuggestion: req.chapterIds.includes('ch_6')
              ? '建议第7章直接让盟友反水打破按部就班推进。'
              : undefined,
          }),
          usage: { inputTokens: 800, outputTokens: 200 },
        };
      },
    });
    expect(result.report.status).toBe('completed');
    const kinds = seenRequests.map((r) => r.chunkKind);
    expect(kinds.filter((k) => k === 'volume_window')).toHaveLength(2);
    expect(kinds.filter((k) => k === 'milestone_slice')).toHaveLength(1);
    expect(kinds.filter((k) => k === 'cliff_deep_dive')).toHaveLength(1);
    const milestoneReq = seenRequests.find((r) => r.chunkKind === 'milestone_slice')!;
    expect(milestoneReq.chapterIds.length).toBeGreaterThanOrEqual(8);
    expect(milestoneReq.chapterIds.length).toBeLessThanOrEqual(10);
    for (const req of seenRequests) {
      expect(req.tavernBypass).toBe(true);
      const combined = `${req.systemPrompt}\n${req.userPrompt}`;
      expect(combined).not.toContain('author_flow_cold_streak');
      expect(combined).not.toContain('homogenized_plot_solution');
      expect(combined).not.toContain('depiction_repetition_fatigue');
    }
    expect(
      result.report.handoff.proposedMandates.some(
        (m) => m.proposal.includes('盟友反水') && m.approvalState === 'pending_author_approval',
      ),
    ).toBe(true);
    db.close();
  });

  it('4. strips trailing punctuation from speaker names, attributes character_voice_drift, and excludes frontmatter/whitespace from avgWordCountPerChapter', () => {
    const ch1Raw = `---\ntitle: 第一章\norder: 1\n---\n\n${Array.from({ length: 5 }, (_, i) => `米拉·科瓦尔下士。“短句${i + 1}。”`).join('\n')}\n`;
    const ch2Raw = `---\ntitle: 第二章\norder: 2\n---\n\n${Array.from({ length: 5 }, (_, i) => `米拉·科瓦尔下士。“这里突然变成了一句非常非常长而且明显偏离前期短促风格的完整陈述句子${i + 1}。”`).join('\n')}\n`;
    const pack = packMacroReviewEvidence({
      projectId: 'proj_voice_wc',
      scopeLevel: 'volume',
      targetId: 'vol_1',
      allowAdult: false,
      chapters: [
        { chapterId: 'ch_1', order: 1, text: ch1Raw, wordCount: ch1Raw.length },
        { chapterId: 'ch_2', order: 2, text: ch2Raw, wordCount: ch2Raw.length },
      ],
      signals: {
        characters: [{ entityId: 'char_mira', name: '米拉·科瓦尔下士。' }],
      },
    });
    expect(pack.characterVoices[0]!.name).toBe('米拉·科瓦尔下士');
    const drift = pack.layer1.findings.find((f) => f.issueCode === 'character_voice_drift');
    expect(drift).toBeDefined();
    expect(drift!.params.characterName).toBe('米拉·科瓦尔下士');
    expect(String(drift!.params.summary)).toContain('米拉·科瓦尔下士');
    expect(drift!.evidenceExcerpts?.[0]).toBe('【米拉·科瓦尔下士】');
    const rawAvg = Math.round((ch1Raw.length + ch2Raw.length) / 2);
    expect(pack.volumeLedger.pacingParams.avgWordCountPerChapter).toBeLessThan(rawAvg);
  });
});
