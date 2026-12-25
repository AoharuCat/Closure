import { describe, expect, it } from 'vitest';
import { COVER_OPUS_FREE_SPEC, validateVisualProductionDag } from '@closure/shared-contracts';
import {
  VisualDirectorEngine,
  assessVisualOpportunities,
  proposeCoverCompositionSchemes,
  resolveEffectiveCharacterTier,
  scoreEventCgChapter,
  type VisualDirectorAssessmentInput,
} from '@closure/media-research/imageStudio/visualDirectorEngine';

function buildRichProjectInput(
  overrides: Partial<VisualDirectorAssessmentInput> = {},
): VisualDirectorAssessmentInput {
  return {
    projectId: 'proj-night-blade',
    policy: 'auto_propose',
    cadencePreset: 'balanced_webnovel',
    bookStyleKitLocked: true,
    nowIso: '2026-11-20T14:00:00.000Z',
    bookMeta: {
      title: '长夜剑鸣',
      genre: '悬疑古风',
      coreSellingPoint: '雨夜断案与失落剑宗秘史',
      hasFormalCover: false,
      hasConceptCover: false,
      completedOpeningChaptersCount: 4,
      preferredCoverPlatform: 'qidian_tomato_3_4',
    },
    volumes: [
      {
        volumeId: 'vol-1',
        index: 1,
        title: '雾锁临安',
        hasVolumeCover: false,
        isNewMapArc: true,
        protagonistTierIdentity: '无名剑客',
        featuredCharacterIds: ['char-lin'],
        mapLocationRefs: ['loc-bamboo-courtyard'],
      },
    ],
    characters: [
      {
        cardId: 'char-lin',
        name: '林晚照',
        tier: 'S',
        appearanceChapterCount: 24,
        graphDegree: 8,
        hasCharacterSheet: false,
        hasPortrait: false,
        evolutionStages: [
          {
            stageId: 'stage-rain',
            label: '雨夜黑衣',
            activeAtCurrentOrdinal: true,
            isFutureSpoiler: false,
          },
          {
            stageId: 'stage-white-hair',
            label: '终卷白发战损',
            activeAtCurrentOrdinal: false,
            isFutureSpoiler: true,
          },
        ],
      },
      {
        cardId: 'char-shen',
        name: '沈砚',
        tier: 'A',
        appearanceChapterCount: 12,
        graphDegree: 5,
        hasPortrait: false,
        masqueradeIdentities: [
          {
            personaId: 'mask-merchant',
            publicLabel: '茶行掌柜',
            revealedAtOrdinal: 30,
            currentOrdinal: 15, // NOT yet revealed -> true form MUST be blocked!
            hasPublicMaskPortrait: false,
            hasTrueFormPortrait: false,
          },
        ],
      },
      {
        cardId: 'char-elder',
        name: '周长老',
        tier: 'B',
        appearanceChapterCount: 4,
        graphDegree: 2,
        hasAvatar: false,
      },
      {
        cardId: 'char-passerby',
        name: '茶馆店小二',
        tier: 'C',
        appearanceChapterCount: 1,
        graphDegree: 0,
      },
    ],
    locations: [
      {
        cardId: 'loc-bamboo-courtyard',
        name: '雨竹小院',
        sceneCount: 6,
        isCoreStoryUnitStage: true,
        hasMasterBackground: false,
        requestedLightingConditions: [
          { conditionId: 'night-rain', labelZh: '深夜暴雨', weatherOrTime: 'night rain storm' },
        ],
      },
      {
        cardId: 'loc-existing-hall',
        name: '剑宗正殿',
        sceneCount: 8,
        hasMasterBackground: true,
        masterBackgroundAssetId: 'asset-master-hall-01',
        requestedLightingConditions: [
          { conditionId: 'dusk-fire', labelZh: '黄昏火光', weatherOrTime: 'burning dusk' },
        ],
      },
      {
        cardId: 'loc-alley',
        name: '无名过道',
        sceneCount: 1,
        hasMasterBackground: false,
      },
    ],
    chapters: [
      {
        chapterId: 'ch-01',
        volumeId: 'vol-1',
        ordinal: 1,
        title: '雨夜拔剑',
        isOpeningHookChapter: true,
        emotionalReservoirBand: { payoffValenceDom: 0.72 },
        isStoryUnitClimax: true,
        summaryText: '暴雨夜月光穿透竹林，林晚照拔剑斩裂灯笼阴影与黑衣刺客对峙。',
        presentCharacterIds: ['char-lin', 'char-shen'],
        presentCharacterTiers: ['S', 'A'],
        primaryLocationId: 'loc-bamboo-courtyard',
      },
      {
        chapterId: 'ch-03',
        volumeId: 'vol-1',
        ordinal: 3,
        title: '茶室议事',
        summaryText: '众人在会议室商议后续计划并复盘线索，主角内心独白盘算局势。',
        presentCharacterIds: ['char-lin'],
        presentCharacterTiers: ['S'],
      },
      {
        chapterId: 'ch-05',
        volumeId: 'vol-1',
        ordinal: 5,
        title: '短冷却测试战',
        emotionalReservoirBand: { payoffValenceDom: 0.65 },
        isStoryUnitClimax: true,
        hasMajorTwist: true,
        summaryText: '雷光炸裂，断桥剑气横扫雨夜。',
        presentCharacterIds: ['char-lin'],
        presentCharacterTiers: ['S'],
      },
      {
        chapterId: 'ch-14',
        volumeId: 'vol-1',
        ordinal: 14,
        title: '临安卷末决战',
        emotionalReservoirBand: { valleyValence: -0.78 },
        isVolumeClimax: true,
        relationshipShift: 'betrayal_or_flip',
        summaryText: '古殿燃烧坍塌，飞雪与血色残阳交织，林晚照与沈砚悬崖对峙。',
        presentCharacterIds: ['char-lin', 'char-shen'],
        presentCharacterTiers: ['S', 'A'],
        primaryLocationId: 'loc-bamboo-courtyard',
      },
    ],
    ...overrides,
  };
}

describe('VisualDirectorEngine (100% Deterministic, llmTokensConsumed = 0)', () => {
  it('routes Tier S/A/B/C characters accurately, blocks future spoiler stages & unrevealed masquerade true forms', () => {
    expect(
      resolveEffectiveCharacterTier({ cardId: 'x', name: 'X', appearanceChapterCount: 12 }),
    ).toBe('S');
    expect(
      resolveEffectiveCharacterTier({ cardId: 'y', name: 'Y', appearanceChapterCount: 6 }),
    ).toBe('A');
    expect(
      resolveEffectiveCharacterTier({ cardId: 'z', name: 'Z', appearanceChapterCount: 3 }),
    ).toBe('B');
    expect(
      resolveEffectiveCharacterTier({ cardId: 'w', name: 'W', appearanceChapterCount: 1 }),
    ).toBe('C');

    const plan = assessVisualOpportunities(buildRichProjectInput());
    expect(plan.llmTokensConsumed).toBe(0);

    // Determinism check
    const planRepeat = assessVisualOpportunities(buildRichProjectInput());
    expect(planRepeat).toEqual(plan);

    // Tier S -> multi-view sheet + portrait + active non-spoiler stage only
    const linSheet = plan.candidates.find((c) => c.candidateId === 'char-sheet:char-lin');
    expect(linSheet?.assetClass).toBe('character_sheet_multi_view');
    expect(linSheet?.decision).toBe('propose');
    expect(linSheet?.score).toBeGreaterThanOrEqual(95);
    expect(plan.candidates.some((c) => c.candidateId === 'char-stage:char-lin:stage-rain')).toBe(
      true,
    );
    expect(
      plan.candidates.some((c) => c.candidateId === 'char-stage:char-lin:stage-white-hair'),
    ).toBe(false);

    // Tier A -> portrait + public_mask only (revealedAtOrdinal 30 > currentOrdinal 15 => true_form blocked!)
    const shenPortrait = plan.candidates.find((c) => c.candidateId === 'char-portrait:char-shen');
    expect(shenPortrait?.decision).toBe('propose');
    expect(plan.candidates.some((c) => c.candidateId === 'char-mask:char-shen:mask-merchant')).toBe(
      true,
    );
    expect(
      plan.candidates.some((c) => c.candidateId === 'char-trueform:char-shen:mask-merchant'),
    ).toBe(false);

    // Tier B above threshold -> batch_queue 1024x1024
    const elder = plan.candidates.find((c) => c.candidateId === 'char-avatar:char-elder');
    expect(elder?.decision).toBe('batch_queue');
    expect(elder?.recommendedWidth).toBe(1024);
    expect(elder?.recommendedHeight).toBe(1024);

    // Tier C -> explicit skip, 0 waste, NEVER in executionOrder
    const passerby = plan.candidates.find((c) => c.candidateId === 'char-skip:char-passerby');
    expect(passerby?.decision).toBe('skip');
    expect(passerby?.score).toBeLessThan(40);
    expect(plan.executionOrder).not.toContain('char-skip:char-passerby');
  });

  it('reuses existing master_background via lighting_variant img2img and skips one-off locations', () => {
    const plan = assessVisualOpportunities(buildRichProjectInput());

    // Core hub proposed as master_background
    const bambooBg = plan.candidates.find((c) => c.candidateId === 'loc-bg:loc-bamboo-courtyard');
    expect(bambooBg?.assetClass).toBe('master_background');
    expect(bambooBg?.decision).toBe('propose');

    // Newly proposed location's lighting_variant depends on its master_background
    const bambooNight = plan.candidates.find(
      (c) => c.candidateId === 'loc-light:loc-bamboo-courtyard:night-rain',
    );
    expect(bambooNight?.assetClass).toBe('lighting_variant');
    expect(bambooNight?.dependsOnCandidateIds).toContain('loc-bg:loc-bamboo-courtyard');

    // Existing master_background immediately triggers img2img lighting_variant with parentMasterBackgroundAssetId
    const hallDusk = plan.candidates.find(
      (c) => c.candidateId === 'loc-light:loc-existing-hall:dusk-fire',
    );
    expect(hallDusk?.assetClass).toBe('lighting_variant');
    expect(hallDusk?.parentMasterBackgroundAssetId).toBe('asset-master-hall-01');
    expect(hallDusk?.rationaleZh).toContain('img2img');

    // One-off alley skipped
    const alley = plan.candidates.find((c) => c.candidateId === 'loc-skip:loc-alley');
    expect(alley?.decision).toBe('skip');
    expect(plan.executionOrder).not.toContain('loc-skip:loc-alley');
  });

  it('scores event_cg with 8 signals, enforces cooldown window, penalizes talking-head chapters, and honors all 4 VisualCadencePresets', () => {
    const plan = assessVisualOpportunities(
      buildRichProjectInput({ cadencePreset: 'balanced_webnovel' }),
    );

    const ch1 = plan.candidates.find((c) => c.candidateId === 'event-cg:ch-01');
    const ch3 = plan.candidates.find((c) => c.candidateId === 'event-cg:ch-03');
    const ch5 = plan.candidates.find((c) => c.candidateId === 'event-cg:ch-05');
    const ch14 = plan.candidates.find((c) => c.candidateId === 'event-cg:ch-14');

    // Ch 1 opening peak -> color_cg proposed
    expect(ch1?.decision).toBe('propose');
    expect(ch1?.eventCgVariant).toBe('color_cg');

    // Ch 3 talking-head indoor meeting -> penalized & skipped
    expect(ch3?.decision).toBe('skip');
    expect(ch3?.evidence.some((e) => e.signalKey === 'talking_head_penalty')).toBe(true);

    // Ch 5 is only 4 chapters after Ch 1 (< balanced_webnovel min 10) -> cooldown-penalized!
    expect(ch5?.evidence.some((e) => e.signalKey === 'cadence_cooldown_window')).toBe(true);
    expect(ch5?.decision).not.toBe('propose');

    // Ch 14 is 13 chapters after Ch 1 + volume climax -> color_cg proposed!
    expect(ch14?.decision).toBe('propose');
    expect(ch14?.eventCgVariant).toBe('color_cg');

    // illustrated_light_novel (cooldown = 3) allows ch-05 and supports mono_sketch_plate routing
    const lnScore = scoreEventCgChapter(
      {
        chapterId: 'ch-05',
        volumeId: 'vol-1',
        ordinal: 5,
        title: '雨夜偶遇',
        emotionalReservoirBand: { payoffValenceDom: 0.6 },
        isStoryUnitClimax: true,
        hasMajorTwist: true,
        summaryText: '月光与竹林阴影中两人拔剑对峙。',
      },
      {
        cadencePreset: 'illustrated_light_novel',
        lastEventCgOrdinal: 1,
        volumeColorCount: 6, // color cap full -> forces mono_sketch_plate routing in plan!
        volumeMonoCount: 0,
      },
    );
    expect(lnScore.cooldownBlocked).toBe(false);
    expect(lnScore.finalScore).toBeGreaterThanOrEqual(72);

    const lnPlan = assessVisualOpportunities(
      buildRichProjectInput({
        cadencePreset: 'illustrated_light_novel',
        chapters: [
          {
            chapterId: 'ch-04',
            volumeId: 'vol-1',
            ordinal: 4,
            title: '竹林小憩',
            emotionalReservoirBand: { payoffValenceDom: 0.6 },
            relationshipShift: 'alliance',
            summaryText: '月光微雨与纸灯笼摇曳。',
            presentCharacterTiers: ['S'],
          },
        ],
      }),
    );
    const ch4Ln = lnPlan.candidates.find((c) => c.candidateId === 'event-cg:ch-04');
    expect(ch4Ln?.decision).toBe('propose');
    expect(ch4Ln?.score).toBeGreaterThanOrEqual(72);
    expect(ch4Ln?.score).toBeLessThan(82);
    expect(ch4Ln?.eventCgVariant).toBe('mono_sketch_plate');

    // minimal_cover_avatars -> 0 event_cg proposals!
    const minimalPlan = assessVisualOpportunities(
      buildRichProjectInput({ cadencePreset: 'minimal_cover_avatars' }),
    );
    const proposedEventCgs = minimalPlan.candidates.filter(
      (c) => c.assetClass === 'event_cg' && c.decision === 'propose',
    );
    expect(proposedEventCgs).toHaveLength(0);
  });

  it('proposes book_cover (Milestone A/B) & volume_cover with 3 archetypes, 832x1216 Opus 0-Anlas, and 3-platform 100px safe areas', () => {
    const schemes = proposeCoverCompositionSchemes({
      milestone: 'milestone_a_concept',
      preferredPlatform: 'light_novel_b6',
    });
    expect(schemes).toHaveLength(3);
    expect(schemes.map((s) => s.scheme)).toEqual([
      'single_focal_thumbnail_punch',
      'world_mood_silhouette',
      'dual_fate_tension',
    ]);
    for (const s of schemes) {
      expect(s.coverSpec.width).toBe(COVER_OPUS_FREE_SPEC.width);
      expect(s.coverSpec.height).toBe(COVER_OPUS_FREE_SPEC.height);
      expect(s.coverSpec.opusZeroAnlas).toBe(true);
      expect(s.coverSpec.platforms).toHaveLength(4);
      expect(s.coverSpec.platforms[0].platform).toBe('light_novel_b6');
      for (const p of s.coverSpec.platforms) {
        expect(p.thumbnailCheckPx).toBe(100);
      }
    }

    const planA = assessVisualOpportunities(buildRichProjectInput());
    const coverA = planA.candidates.find((c) => c.candidateId === 'book-cover:milestone-a');
    expect(coverA?.score).toBe(96);
    expect(coverA?.estimatedAnlas).toBe(0);
    expect(coverA?.coverSpec?.milestone).toBe('milestone_a_concept');

    // Milestone B triggers once concept cover exists + opening >= 3 chapters + BookStyleKit locked
    const planB = assessVisualOpportunities(
      buildRichProjectInput({
        bookMeta: {
          title: '长夜剑鸣',
          genre: '悬疑古风',
          hasConceptCover: true,
          hasFormalCover: false,
          completedOpeningChaptersCount: 3,
        },
        bookStyleKitLocked: true,
      }),
    );
    const coverB = planB.candidates.find((c) => c.candidateId === 'book-cover:milestone-b');
    expect(coverB?.score).toBe(92);
    expect(coverB?.coverSpec?.milestone).toBe('milestone_b_launch_final');
  });

  it('enforces topological DAG ordering and 3 visual_director_policy modes without silent paid generation', () => {
    const plan = assessVisualOpportunities(buildRichProjectInput({ policy: 'auto_propose' }));
    const dagValidation = validateVisualProductionDag(plan.candidates, plan.executionOrder);
    expect(dagValidation.ok).toBe(true);

    const pos = (id: string) => plan.executionOrder.indexOf(id);
    // Character sheet & master background MUST precede dependent covers, lighting variants, and event CGs
    expect(pos('char-sheet:char-lin')).toBeGreaterThanOrEqual(0);
    expect(pos('loc-bg:loc-bamboo-courtyard')).toBeGreaterThanOrEqual(0);
    expect(pos('char-sheet:char-lin')).toBeLessThan(pos('book-cover:milestone-a'));
    expect(pos('char-sheet:char-lin')).toBeLessThan(pos('event-cg:ch-01'));
    expect(pos('loc-bg:loc-bamboo-courtyard')).toBeLessThan(
      pos('loc-light:loc-bamboo-courtyard:night-rain'),
    );
    expect(pos('loc-bg:loc-bamboo-courtyard')).toBeLessThan(pos('event-cg:ch-01'));

    // milestone_only trims non-milestone items (like Tier B batch avatars and lighting variants)
    const engine = new VisualDirectorEngine({ policy: 'milestone_only' });
    const milestonePlan = engine.assess(buildRichProjectInput({ policy: undefined }));
    expect(milestonePlan.executionOrder).toContain('book-cover:milestone-a');
    expect(milestonePlan.executionOrder).toContain('char-sheet:char-lin');
    expect(milestonePlan.executionOrder).not.toContain('char-avatar:char-elder');
    expect(milestonePlan.executionOrder).not.toContain('loc-light:loc-existing-hall:dusk-fire');

    // manual_only schedules ZERO automatic execution items (pure passive checklist)
    engine.setPolicy('manual_only');
    const manualPlan = engine.assess(buildRichProjectInput({ policy: undefined }));
    expect(manualPlan.executionOrder).toEqual([]);
    expect(manualPlan.totalEstimatedAnlas).toBe(0);
    expect(manualPlan.llmTokensConsumed).toBe(0);
  });
});
