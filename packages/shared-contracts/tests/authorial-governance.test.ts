import { describe, expect, it } from 'vitest';
import {
  AUTHORIAL_QUOTA_CAP_RATIOS,
  DEFAULT_DEPICTION_COOLDOWN_CHAPTERS,
  DEFAULT_DEPICTION_FADING_MINOR_CHAPTERS,
  DEFAULT_DEPICTION_FADING_REGULAR_CHAPTERS,
  DEFAULT_SHORT_VECTOR_SIMILARITY_THRESHOLD,
  HINDSIGHT_DOMAINS,
  authorTasteProfileSchema,
  creativeBriefSchema,
  emotionPointSchema,
  evaluateUnitAuthorialQuota,
  hindsightDomainSchema,
  mapDramaticBudgetToPlotSignificance,
  mapPlotSignificanceToDramaticBudget,
  resolveChapterAuthorialGovernance,
  resolveEffectiveAuthorTaboos,
  resolveEffectiveWritingOrientation,
  selectDeterministicMilestoneChapters,
  styleExemplarItemSchema,
  type ChapterWorkMode,
  type MacroMilestoneCandidateChapter,
} from '../src';
import * as browserEntry from '../src/browser-index';

describe('author taste & depiction defaults', () => {
  it('exports expected browser-safe defaults without leaking Zod schemas or server resolvers', () => {
    expect(browserEntry.DEFAULT_DEPICTION_COOLDOWN_CHAPTERS).toBe(
      DEFAULT_DEPICTION_COOLDOWN_CHAPTERS,
    );
    expect(browserEntry.DEFAULT_DEPICTION_FADING_REGULAR_CHAPTERS).toBe(
      DEFAULT_DEPICTION_FADING_REGULAR_CHAPTERS,
    );
    expect(browserEntry.DEFAULT_DEPICTION_FADING_MINOR_CHAPTERS).toBe(
      DEFAULT_DEPICTION_FADING_MINOR_CHAPTERS,
    );
    expect(browserEntry.DEFAULT_SHORT_VECTOR_SIMILARITY_THRESHOLD).toBe(
      DEFAULT_SHORT_VECTOR_SIMILARITY_THRESHOLD,
    );
    expect(browserEntry.AUTHORIAL_QUOTA_CAP_RATIOS).toEqual({
      commercial: 0.15,
      living_human_default: 0.25,
      expressive: 0.45,
    });
    expect(browserEntry.MACRO_ISSUE_CODES).toContain('homogenized_plot_solution');
    expect(browserEntry.MACRO_ISSUE_CODES).toContain('volume_settlement_weak');
    expect(browserEntry.MACRO_ISSUE_CODES).toContain('ink_allocation_inverted');
    expect('authorTasteProfileSchema' in browserEntry).toBe(false);
    expect('resolveEffectiveAuthorTaboos' in browserEntry).toBe(false);
    expect('resolveChapterAuthorialGovernance' in browserEntry).toBe(false);
    expect('selectDeterministicMilestoneChapters' in browserEntry).toBe(false);
  });

  it('resolves writing orientation with explicit taste taking priority over legacy fields', () => {
    expect(
      resolveEffectiveWritingOrientation({
        authorTasteProfile: { writingOrientation: 'expressive' },
        structureStrictness: 'commercial_tight',
        openingMode: 'newbie_contract',
      }),
    ).toBe('expressive');
    expect(
      resolveEffectiveWritingOrientation({
        structureStrictness: 'commercial_tight',
        openingMode: 'literary_freeform',
      }),
    ).toBe('commercial');
    expect(
      resolveEffectiveWritingOrientation({
        openingMode: 'literary_freeform',
      }),
    ).toBe('expressive');
    expect(resolveEffectiveWritingOrientation({})).toBe('living_human_default');
  });

  it('merges structured taboos, world guardrails, and legacy strings with deduplication and zero adult_only leak', () => {
    const resolvedGeneral = resolveEffectiveAuthorTaboos({
      allowAdult: false,
      creativeBrief: {
        taboos: ['绝不圣母原谅', '  绝不，圣母原谅！ ', '配角立场反转三条件', '禁止降智强行误会'],
        author_taste_profile: {
          structuredTaboos: [
            {
              id: 'taboo-no-saint',
              title: '绝不圣母原谅',
              description: '主角面对背叛不无条件原谅。',
              ratingScope: 'general',
              enforcement: 'hard_on_endorsement',
            },
            {
              id: 'taboo-adult-secret',
              title: '秘密R18红线',
              description: '仅限成人轨生效的隐藏红线。',
              ratingScope: 'adult_only',
              enforcement: 'hard_on_endorsement',
            },
          ],
        },
      },
      worldSetting: {
        world_guardrails: {
          reversalThreeConditions: { enabled: true },
          romanceAndPersonaGuard: { enabled: true, forbidArtificialMisunderstanding: true },
        },
      },
    });

    const idsGeneral = resolvedGeneral.map((t) => t.id);
    expect(idsGeneral).toContain('taboo-no-saint');
    expect(idsGeneral).toContain('guardrail:reversal_three_conditions');
    expect(idsGeneral).toContain('guardrail:forbid_artificial_misunderstanding');
    expect(idsGeneral).not.toContain('taboo-adult-secret');
    expect(JSON.stringify(resolvedGeneral)).not.toContain('秘密R18红线');
    expect(JSON.stringify(resolvedGeneral)).not.toContain('adult_only');
    // Structured taboo + duplicate legacy variant + duplicate guardrail title collapse cleanly.
    expect(resolvedGeneral.filter((t) => t.title.includes('圣母'))).toHaveLength(1);
    expect(resolvedGeneral.filter((t) => t.title.includes('立场反转'))).toHaveLength(1);
    expect(resolvedGeneral).toHaveLength(4);

    const resolvedAdult = resolveEffectiveAuthorTaboos({
      allowAdult: true,
      creativeBrief: {
        taboos: [],
        author_taste_profile: {
          structuredTaboos: [
            {
              id: 'taboo-adult-secret',
              title: '秘密R18红线',
              description: '仅限成人轨生效的隐藏红线。',
              ratingScope: 'adult_only',
              enforcement: 'hard_on_endorsement',
            },
          ],
        },
      },
    });
    expect(resolvedAdult.map((t) => t.id)).toEqual(['taboo-adult-secret']);
    expect(resolvedAdult[0]?.ratingScope).toBe('adult_only');
  });

  it('respects disabled world_guardrails switches when merging taboos', () => {
    const resolved = resolveEffectiveAuthorTaboos({
      allowAdult: false,
      worldSetting: {
        world_guardrails: {
          reversalThreeConditions: { enabled: false },
          romanceAndPersonaGuard: { enabled: false, forbidArtificialMisunderstanding: true },
        },
      },
    });
    expect(resolved).toEqual([]);
  });
});

describe('authorial governance 5-state matrix, quotas, and flow radar', () => {
  it('maps dramaticBudget <-> plotSignificance 1:1', () => {
    expect(mapDramaticBudgetToPlotSignificance('functional_summary')).toBe('transition');
    expect(mapDramaticBudgetToPlotSignificance('standard')).toBe('backbone');
    expect(mapDramaticBudgetToPlotSignificance('heavy_dramatize')).toBe('turning_point');
    expect(mapDramaticBudgetToPlotSignificance(undefined)).toBe('backbone');

    expect(mapPlotSignificanceToDramaticBudget('transition')).toBe('functional_summary');
    expect(mapPlotSignificanceToDramaticBudget('backbone')).toBe('standard');
    expect(mapPlotSignificanceToDramaticBudget('turning_point')).toBe('heavy_dramatize');
  });

  it('resolves all 5 work modes accurately and keeps two_chapter_relay out of single-chapter mode', () => {
    const bridge = resolveChapterAuthorialGovernance({
      dramaticBudget: 'functional_summary',
      emotionPoint: { authorPulse: 'skip', expandWordBudget: true },
      globalChapterOrder: 10,
      volumeChapterOrder: 5,
    });
    expect(bridge.workMode).toBe('compressed_bridge');
    expect(bridge.wordBudgetRatioRange).toEqual({ min: 0.4, max: 0.5 });
    expect(bridge.compressLocationEnvironment).toBe(true);
    expect(bridge.allowSingleTransitionBeat).toBe(true);
    expect(bridge.exemptDramaQuality).toBe(true);
    expect(bridge.exemptPacing).toBe(true);
    expect(bridge.naAuditSignals).toEqual(['goalAndObstacleHonor', 'polarityTurnDelivered']);

    const backbone = resolveChapterAuthorialGovernance({
      dramaticBudget: 'standard',
      emotionPoint: { authorPulse: 'craft' },
      globalChapterOrder: 10,
      volumeChapterOrder: 5,
    });
    expect(backbone.workMode).toBe('craft_backbone');
    expect(backbone.exemptDramaQuality).toBe(false);
    expect(backbone.wordBudgetRatioRange).toEqual({ min: 1, max: 1 });
    expect(backbone.preserveUnifiedNarrativeVoice).toBe(true);

    const seam = resolveChapterAuthorialGovernance({
      dramaticBudget: 'standard',
      emotionPoint: { authorPulse: 'fond' },
      globalChapterOrder: 10,
      volumeChapterOrder: 5,
    });
    expect(seam.workMode).toBe('craft_with_seam');
    expect(seam.requirePhysicalBreathSeam).toBe(true);
    expect(seam.requireNonEfficiencyAnchor).toBe(true);

    const indulgent = resolveChapterAuthorialGovernance({
      dramaticBudget: 'functional_summary',
      emotionPoint: { authorPulse: 'obsessed', expandWordBudget: true },
      globalChapterOrder: 10,
      volumeChapterOrder: 5,
      unitTotalChapters: 8,
      unitUsedIndulgentChapters: 0,
    });
    expect(indulgent.workMode).toBe('indulgent_essay');
    expect(indulgent.freeformExemptSource).toBe('author_taste');
    expect(indulgent.newBeatIntervalChars).toBe(200);
    expect(indulgent.wordBudgetRatioRange).toEqual({ min: 1.4, max: 1.6 });

    const dualFromRelay = resolveChapterAuthorialGovernance({
      dramaticBudget: 'heavy_dramatize',
      emotionPoint: { authorPulse: 'obsessed', expandWordBudget: true },
      authorTasteProfile: { dualClimaxDefaultStrategy: 'two_chapter_relay' },
      globalChapterOrder: 15,
      volumeChapterOrder: 8,
    });
    expect(dualFromRelay.workMode).toBe('dual_climax');
    expect(dualFromRelay.dualClimaxInChapterMode).toBe('split_beats');
    expect(dualFromRelay.freeformExemptSource).toBe('author_taste');
    expect(dualFromRelay.checkInkAllocationInverted).toBe(true);
    expect(dualFromRelay.requirePhysicalBreathSeam).toBe(true);
    expect(dualFromRelay.wordBudgetRatioRange).toEqual({ min: 1.4, max: 1.6 });
    expect(dualFromRelay.reasonCodes).toContain('relay_strategy_handled_at_outline_layer');

    const dualIntertwined = resolveChapterAuthorialGovernance({
      dramaticBudget: 'heavy_dramatize',
      emotionPoint: { authorPulse: 'fond', dualClimaxInChapterMode: 'intertwined' },
      globalChapterOrder: 15,
      volumeChapterOrder: 8,
    });
    expect(dualIntertwined.workMode).toBe('dual_climax');
    expect(dualIntertwined.dualClimaxInChapterMode).toBe('intertwined');
    expect(dualIntertwined.requirePhysicalBreathSeam).toBe(false);
    expect(dualIntertwined.relaxedAuditDimensions).toContain('efficiency');
  });

  it('enforces Ch1-3 and volume-first golden opening lock unless explicitly overridden', () => {
    const ch2Locked = resolveChapterAuthorialGovernance({
      dramaticBudget: 'functional_summary',
      emotionPoint: { authorPulse: 'obsessed' },
      globalChapterOrder: 2,
      volumeChapterOrder: 2,
      unitTotalChapters: 8,
      unitUsedIndulgentChapters: 0,
    });
    expect(ch2Locked.openingLockActive).toBe(true);
    expect(ch2Locked.workMode).toBe('craft_backbone');
    expect(ch2Locked.downgradedFromIndulgentByQuotaOrLock).toBe(true);
    expect(ch2Locked.reasonCodes).toContain('indulgent_blocked_by_opening_lock');

    const vol1Locked = resolveChapterAuthorialGovernance({
      dramaticBudget: 'functional_summary',
      emotionPoint: { authorPulse: 'fond' },
      globalChapterOrder: 32,
      volumeChapterOrder: 1,
      unitTotalChapters: 8,
      unitUsedIndulgentChapters: 0,
    });
    expect(vol1Locked.openingLockActive).toBe(true);
    expect(vol1Locked.workMode).toBe('craft_backbone');

    const overridden = resolveChapterAuthorialGovernance({
      dramaticBudget: 'functional_summary',
      emotionPoint: { authorPulse: 'obsessed' },
      globalChapterOrder: 1,
      volumeChapterOrder: 1,
      freeformOverride: true,
    });
    expect(overridden.workMode).toBe('indulgent_essay');
    expect(overridden.quotaOverriddenByExplicitFlag).toBe(true);
    expect(overridden.freeformExemptSource).toBe('author_taste');
  });

  it('evaluates outlined unit quotas (including 3-chapter small unit floor) and rolling 8-chapter windows', () => {
    expect(AUTHORIAL_QUOTA_CAP_RATIOS.commercial).toBe(0.15);
    expect(AUTHORIAL_QUOTA_CAP_RATIOS.living_human_default).toBe(0.25);
    expect(AUTHORIAL_QUOTA_CAP_RATIOS.expressive).toBe(0.45);

    // 3-chapter unit: floor(3 * 0.15) = 0 -> guarded to 1 so small units are never deadlocked.
    const smallUnit = evaluateUnitAuthorialQuota({
      orientation: 'commercial',
      unitTotalChapters: 3,
      unitUsedIndulgentChapters: 0,
      globalChapterOrder: 10,
      volumeChapterOrder: 4,
    });
    expect(smallUnit.mode).toBe('unit_outline');
    expect(smallUnit.maxIndulgentChapters).toBe(1);
    expect(smallUnit.isQuotaExhausted).toBe(false);

    const smallUnitUsed = evaluateUnitAuthorialQuota({
      orientation: 'commercial',
      unitTotalChapters: 3,
      unitUsedIndulgentChapters: 1,
      globalChapterOrder: 11,
      volumeChapterOrder: 5,
    });
    expect(smallUnitUsed.isQuotaExhausted).toBe(true);

    // Rolling window default: <= 2 in last 8, forbid 2 consecutive.
    const consecBlocked = evaluateUnitAuthorialQuota({
      orientation: 'living_human_default',
      recentWorkModes: ['craft_backbone', 'indulgent_essay'],
      globalChapterOrder: 12,
      volumeChapterOrder: 6,
    });
    expect(consecBlocked.mode).toBe('rolling_window');
    expect(consecBlocked.maxIndulgentChapters).toBe(2);
    expect(consecBlocked.isQuotaExhausted).toBe(true);
    expect(consecBlocked.reasonCodes).toContain('rolling_window_consecutive_limit');

    const expressiveAllowedConsec: ChapterWorkMode[] = ['craft_backbone', 'indulgent_essay'];
    const expressiveOk = evaluateUnitAuthorialQuota({
      orientation: 'expressive',
      recentWorkModes: expressiveAllowedConsec,
      globalChapterOrder: 12,
      volumeChapterOrder: 6,
    });
    expect(expressiveOk.maxIndulgentChapters).toBe(3);
    expect(expressiveOk.isQuotaExhausted).toBe(false);

    const expressiveBlockedThird = evaluateUnitAuthorialQuota({
      orientation: 'expressive',
      recentWorkModes: ['indulgent_essay', 'indulgent_essay'],
      globalChapterOrder: 13,
      volumeChapterOrder: 7,
    });
    expect(expressiveBlockedThird.isQuotaExhausted).toBe(true);
  });

  it('triggers the reverse 6-chapter cold-craft author flow radar only for living_human_default', () => {
    const fivePriorCraft = evaluateUnitAuthorialQuota({
      orientation: 'living_human_default',
      recentAuthorPulses: ['craft', 'craft', 'craft', 'craft', 'craft'],
      currentAuthorPulse: 'craft',
      globalChapterOrder: 10,
      volumeChapterOrder: 5,
    });
    expect(fivePriorCraft.coldCraftStreak).toBe(6);
    expect(fivePriorCraft.authorFlowWarning).toBe(true);

    const warmReset = evaluateUnitAuthorialQuota({
      orientation: 'living_human_default',
      recentAuthorPulses: ['craft', 'craft', 'craft', 'craft', 'craft'],
      currentAuthorPulse: 'fond',
      globalChapterOrder: 10,
      volumeChapterOrder: 5,
    });
    expect(warmReset.coldCraftStreak).toBe(0);
    expect(warmReset.authorFlowWarning).toBe(false);

    const commercialCold = evaluateUnitAuthorialQuota({
      orientation: 'commercial',
      recentAuthorPulses: ['craft', 'craft', 'craft', 'craft', 'craft', 'craft'],
      currentAuthorPulse: 'craft',
      globalChapterOrder: 10,
      volumeChapterOrder: 5,
    });
    expect(commercialCold.coldCraftStreak).toBe(7);
    expect(commercialCold.authorFlowWarning).toBe(false);
  });
});

describe('deterministic milestone selector & consolidated schemas', () => {
  function buildBook(
    volumes: number,
    chaptersPerVol: number,
    charsEach: number,
  ): MacroMilestoneCandidateChapter[] {
    const out: MacroMilestoneCandidateChapter[] = [];
    let order = 1;
    for (let v = 1; v <= volumes; v += 1) {
      for (let c = 1; c <= chaptersPerVol; c += 1) {
        out.push({
          chapterId: `ch-${String(order).padStart(3, '0')}`,
          order,
          charCount: charsEach,
          volumeId: `vol-${v}`,
          volumeIndex: v,
          isVolumeClimax: c === chaptersPerVol - 2,
          isVolumeEnd: c === chaptersPerVol,
        });
        order += 1;
      }
    }
    return out;
  }

  it('deterministically anchors Ch1-3, volume climaxes, and latest 3 chapters, trimming middle non-climax first', () => {
    const book = buildBook(5, 12, 8000); // 60 chapters
    const planA = selectDeterministicMilestoneChapters(book, {
      minChapters: 8,
      maxChapters: 10,
      maxTotalChars: 80_000,
    });
    const planB = selectDeterministicMilestoneChapters([...book].reverse(), {
      minChapters: 8,
      maxChapters: 10,
      maxTotalChars: 80_000,
    });

    expect(planA.selectedChapterIds).toEqual(planB.selectedChapterIds);
    expect(planA.selectedChapterIds.length).toBeLessThanOrEqual(10);
    expect(planA.totalCharCount).toBeLessThanOrEqual(80_000);
    expect(planA.selectedChapterIds).toContain('ch-001');
    expect(planA.selectedChapterIds).toContain('ch-002');
    expect(planA.selectedChapterIds).toContain('ch-003');
    expect(planA.selectedChapterIds).toContain('ch-058');
    expect(planA.selectedChapterIds).toContain('ch-059');
    expect(planA.selectedChapterIds).toContain('ch-060');
    expect(planA.wasTrimmed).toBe(true);
    // Middle volume non-climax end chapter should be trimmed before climaxes.
    expect(planA.trimmedChapterIds).toContain('ch-036');
    // Final list must be strictly ordered ascending.
    const orders = planA.selectedChapters.map((c) => c.order);
    expect(orders).toEqual([...orders].sort((a, b) => a - b));
  });

  it('validates consolidated extensions on creative_brief, emotion_point, style_exemplar, and hindsightMemory', () => {
    const taste = authorTasteProfileSchema.parse({
      writingOrientation: 'living_human_default',
      originDrive: '想看纯真掉进残酷制度后的倔强微光',
      obsessions: [
        {
          id: 'obs-1',
          kind: 'character_favoritism_comedy',
          title: '毕爵士犯傻',
          motive: '高压战局间的呼吸口',
          cadence: 'opportunistic_treat',
          confidence: 'author_confirmed',
          ratingScope: 'general',
        },
      ],
    });
    const brief = creativeBriefSchema.parse({
      rawRequirement: '测试需求',
      author_taste_profile: taste,
      commitment_revisions: [
        {
          id: 'rev-1',
          supersedesCommitmentId: 'comm-1',
          content: '从纯黑残酷改为冷硬中留微光',
          reason: '第一卷结尾发现角色弧更动人',
        },
      ],
    });
    expect(brief.author_taste_profile?.obsessions).toHaveLength(1);
    expect(brief.commitment_revisions).toHaveLength(1);

    const point = emotionPointSchema.parse({
      refId: 'sc-1',
      plotSignificance: 'turning_point',
      authorPulse: 'obsessed',
      authorImpulseNote: '这里狠写濒死对质',
      dualClimaxInChapterMode: 'split_beats',
      expandWordBudget: true,
    });
    expect(point.authorPulse).toBe('obsessed');
    expect(point.expandWordBudget).toBe(true);

    const excerpt =
      '雨滴顺着帽檐滑落，她没有抹去，只是盯着对面炉火里将熄的炭红，良久才轻轻笑了一声。'.repeat(4);
    const exemplar = styleExemplarItemSchema.parse({
      id: 'ex-hl-1',
      sceneType: 'inner_turn',
      title: '炉火停顿高光',
      excerptText: excerpt,
      charCount: excerpt.length,
      origin: 'author_taste_highlight',
      tasteItemIds: ['obs-1'],
      authorNote: '保留这种不急着解释的克制笑意',
    });
    expect(exemplar.origin).toBe('author_taste_highlight');
    expect(exemplar.tasteItemIds).toEqual(['obs-1']);

    expect(HINDSIGHT_DOMAINS).toContain('author_taste');
    expect(hindsightDomainSchema.parse('author_taste')).toBe('author_taste');
  });
});
