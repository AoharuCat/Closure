import { describe, expect, it } from 'vitest';
import {
  ADULT_DICTION_TIERS,
  ADULT_INTIMACY_TONES,
  BOOK_DISTRIBUTION_PROFILES,
  DEFAULT_WRITING_RULES_CONFIG,
  STYLE_STAGE_SLOTS,
  auditRescueAnchorSpanSchema,
  auditRescueRequestSchema,
  auditRescueResultSchema,
  chapterDistributionPolicySchema,
  chapterRuleOverridesSchema,
  createDefaultChapterDistributionPolicy,
  createDefaultWritingRulesConfig,
  fiveStageStyleConfigSchema,
  mindIntrospectionModeSchema,
  povDisciplineModeSchema,
  resolveDefaultPovAndEndingForTags,
  resolveEffectiveArousalGate,
  resolveEffectiveVolumeTitleRule,
  writingPresetSchema,
  writingRulesConfigSchema,
} from '../src/contracts/writing-rules';
import {
  GENRE_TAXONOMY,
  filterGenreTaxonomyForContentMode,
  findGenreAxisOfValue,
  findGenreValueOfTag,
  resolveActivePlaybookRefs,
} from '../src/contracts/genre-taxonomy';
import {
  EPISODE_BATCH_ANTI_COLLAPSE_DIMENSIONS,
  EPISODE_BATCH_CORE_DIMENSIONS,
  EPISODE_BATCH_REVIEW_DIMENSIONS,
  episodeBatchReviewReportSchema,
  episodeBatchReviewRequestSchema,
  parseEpisodeBatchReviewReport,
  summarizeEpisodeBatchBadges,
} from '../src/contracts/episode-batch-review';
import {
  DEFAULT_LEADER_PERSONA_CONFIG,
  LEADER_PERSONA_PRESET_IDS,
  LEADER_PERSONA_PRESET_META,
  createDefaultLeaderPersonaConfig,
  leaderPersonaConfigSchema,
  resolveEffectiveLeaderPersonaConfig,
} from '../src/contracts/leader-persona';
import {
  AUDIT_RESCUE_GUARD_THRESHOLDS,
  checkForbiddenTermsNonDegradation,
  computeRevisionGuardL1,
  validateAuditRescueRevision,
} from '../src/contracts/revision-guard-l1';

describe('writing-rules 契约、按卷标题豁免与自适应 R18 门禁', () => {
  it('默认工厂向后兼容：旧项目缺省默认 public_serialized、S2/V2、3 备选标题与完整 D1–D8 + 福利五法', () => {
    const defaults = createDefaultWritingRulesConfig();
    expect(defaults).toEqual(DEFAULT_WRITING_RULES_CONFIG);
    expect(defaults.bookDistributionProfile).toBe('public_serialized');
    expect(defaults.publicPlatformCeiling).toEqual({ sex: 'S2', violence: 'V2' });
    expect(defaults.chapterTitlePolicy.candidateCount).toBe(3);
    expect(defaults.chapterTitlePolicy.generalChecks.minChars).toBe(2);
    expect(defaults.chapterTitlePolicy.generalChecks.maxChars).toBe(24);
    expect(defaults.chapterTitlePolicy.generalChecks.requireConcreteAnchor).toBe(false);
    expect(defaults.chapterTitlePolicy.generalChecks.banEmDashAndColonSubtitles).toBe(true);
    expect(defaults.chapterTitlePolicy.bannedTitlePatterns).toEqual(
      expect.arrayContaining(['半盏冷茶', '失温临界', '雾银刻度', '违约金', '停表', '借寿红账']),
    );
    expect(defaults.platformCompliantWelfare.enabled).toBe(true);
    expect(defaults.platformCompliantWelfare.methods).toEqual({
      safeZoneDisplacement: true,
      objectiveCorrelativeImagery: true,
      draperyTensionFraming: true,
      composureCrack: true,
      curtainFallMorningAfter: true,
    });
    expect(Object.keys(defaults.cameraDiscipline)).toEqual([
      'pov',
      'mind',
      'pacing',
      'dialogue',
      'grounding',
      'rhetoric',
      'contextualSubPacks',
      'preflight',
    ]);
    expect(BOOK_DISTRIBUTION_PROFILES).toEqual([
      'public_serialized',
      'dual_track_hybrid',
      'adult_native_r18',
    ]);
  });

  it('FiveStageStyleConfig 支持五环节独立跨套装白盒混搭', () => {
    expect(STYLE_STAGE_SLOTS).toEqual([
      'opening',
      'arcTree',
      'chapterTitle',
      'proseNarrative',
      'polishRevision',
    ]);

    const mixed = fiveStageStyleConfigSchema.parse({
      opening: {
        cardId: 'suite2-opening-rules-deadlock',
        slot: 'opening',
        label: '规则死局高压破冰',
        sourceSuiteId: 'suite-2-rule-game',
        actionDirectives: ['首场直接亮出诡异规则与违规代价'],
        antiPatterns: ['禁止开篇连续三段写天气环境'],
      },
      arcTree: {
        cardId: 'suite8-arc-daily-undercurrent',
        slot: 'arcTree',
        label: '烟火日常暗线拼图',
        sourceSuiteId: 'suite-8-daily-warmth',
        actionDirectives: ['明线温馨经营，每卷末拼出一块暗线真相'],
      },
      polishRevision: {
        cardId: 'custom-polish',
        slot: 'polishRevision',
        label: '去水提速刀法',
        actionDirectives: ['删掉重复心理复盘，保留动作落点'],
        userCustomized: true,
      },
    });

    expect(mixed.opening?.slot).toBe('opening');
    expect(mixed.arcTree?.sourceSuiteId).toBe('suite-8-daily-warmth');
    expect(mixed.chapterTitle).toBeUndefined();
    expect(mixed.polishRevision?.userCustomized).toBe(true);
  });

  it('resolveEffectiveVolumeTitleRule：按卷继承 + 样题含「——」或冒号时自动豁免对应通用禁令并支持双去重模式', () => {
    const policy = {
      volumeOverrides: {
        'phase-1': {
          phaseId: 'phase-1',
          volumeLabelSnapshot: '第一卷',
          presetCardId: 'light_novel_quip',
          minChars: 10,
          maxChars: 22,
          antiCloneMode: 'diverse_hooks' as const,
          exampleTitles: ['关于我刚进宗门就被迫替师尊背锅这件事'],
        },
        'phase-2': {
          phaseId: 'phase-2',
          volumeLabelSnapshot: '第二卷',
          customRulePrompt: '2~4字中文形容词隐喻 + 破折号 —— + 高级英文命题',
          exampleTitles: ['沉沦——The Revolution', '灰烬——Silent Crown'],
          antiCloneMode: 'fixed_pattern_vary_core' as const,
        },
        'phase-3': {
          phaseId: 'phase-3',
          exampleTitles: ['罪证：第零号档案'],
        },
      },
    };

    const vol1 = resolveEffectiveVolumeTitleRule(policy, 'phase-1');
    expect(vol1.source).toBe('volume_override');
    expect(vol1.antiCloneMode).toBe('diverse_hooks');
    expect(vol1.minChars).toBe(10);
    expect(vol1.maxChars).toBe(22);
    expect(vol1.banEmDashAndColonSubtitles).toBe(true);
    expect(vol1.candidateCount).toBe(3);

    const vol2 = resolveEffectiveVolumeTitleRule(policy, 'phase-2');
    expect(vol2.source).toBe('volume_override');
    expect(vol2.matchedPhaseId).toBe('phase-2');
    expect(vol2.antiCloneMode).toBe('fixed_pattern_vary_core');
    expect(vol2.banEmDash).toBe(false);
    expect(vol2.banEmDashAndColonSubtitles).toBe(false);
    expect(vol2.requireConcreteAnchor).toBe(false);
    expect(vol2.maxChars).toBeGreaterThanOrEqual(28);
    expect(vol2.autoExemptions).toEqual(
      expect.arrayContaining(['banEmDash', 'banEmDashAndColonSubtitles', 'lengthRangeWidened']),
    );
    expect(vol2.autoExemptions).not.toContain('requireConcreteAnchor');

    // 当全局显式开启 requireConcreteAnchor 时，含外文/隐喻的样题仍会自动豁免
    const vol2WithConcrete = resolveEffectiveVolumeTitleRule(
      { ...policy, generalChecks: { requireConcreteAnchor: true } },
      'phase-2',
    );
    expect(vol2WithConcrete.requireConcreteAnchor).toBe(false);
    expect(vol2WithConcrete.autoExemptions).toContain('requireConcreteAnchor');

    const vol3 = resolveEffectiveVolumeTitleRule(policy, 'phase-3');
    expect(vol3.banColon).toBe(false);
    expect(vol3.banEmDash).toBe(true);
    expect(vol3.banEmDashAndColonSubtitles).toBe(false);

    const fallbackVol = resolveEffectiveVolumeTitleRule(policy, 'phase-99');
    expect(fallbackVol.source).toBe('general_baseline');
    expect(fallbackVol.banEmDashAndColonSubtitles).toBe(true);
    expect(fallbackVol.minChars).toBe(2);
    expect(fallbackVol.maxChars).toBe(24);
    expect(fallbackVol.requireConcreteAnchor).toBe(false);
  });

  it('resolveEffectiveArousalGate：按题材自适应映射三档防误发情门禁，且支持双档用词与四档亲密基调', () => {
    expect(ADULT_DICTION_TIERS).toEqual(['direct_candid', 'literary_implicit']);
    expect(ADULT_INTIMACY_TONES).toEqual([
      'gentle_mutual',
      'power_tension_yielding',
      'lush_sensory_gaze',
      'unbridled_passion',
    ]);

    expect(resolveEffectiveArousalGate('auto', ['奇幻', '魅魔'])).toBe('unrestricted_erotica');
    expect(resolveEffectiveArousalGate({ arousalGatePolicy: 'auto' }, ['ABO信息素'])).toBe(
      'unrestricted_erotica',
    );
    expect(resolveEffectiveArousalGate(undefined, ['催眠改写'])).toBe('unrestricted_erotica');
    expect(resolveEffectiveArousalGate('auto', ['纯肉PWP'])).toBe('unrestricted_erotica');
    expect(resolveEffectiveArousalGate('auto', ['SM'])).toBe('unrestricted_erotica');
    expect(resolveEffectiveArousalGate('auto', ['BDSM', '支配臣服'])).toBe('unrestricted_erotica');

    expect(resolveEffectiveArousalGate('auto', ['都市', '甜宠', '后宫'])).toBe('flexible_romance');
    expect(resolveEffectiveArousalGate('auto', ['恋爱修罗场', '轻松搞笑'])).toBe(
      'flexible_romance',
    );

    expect(resolveEffectiveArousalGate('auto', ['正剧', '悬疑', '慢热'])).toBe('strict_narrative');
    expect(resolveEffectiveArousalGate('auto', [])).toBe('strict_narrative');

    // 作者显式锁死门禁优先于标签自动推断
    expect(resolveEffectiveArousalGate('strict_narrative', ['魅魔', 'ABO'])).toBe(
      'strict_narrative',
    );

    const parsedR18 = writingRulesConfigSchema.parse({
      bookDistributionProfile: 'adult_native_r18',
      adultIntimacy: {
        dictionTier: 'literary_implicit',
        intimacyTone: 'power_tension_yielding',
        earsideAsmr: true,
        whiteBoxPreferencePrompt: '支配臣服 D/s 张力，重心理博弈与细节递进',
      },
    });
    expect(parsedR18.adultIntimacy.earsideAsmr).toBe(true);
    expect(parsedR18.adultIntimacy.physicalKinematicsCheck).toEqual({
      enabled: true,
      heightAndBuildDiff: true,
      weightBearingSupport: true,
      fourHandsOccupationLock: true,
      clothingStateContinuity: true,
    });
  });

  it('ChapterDistributionPolicy、ChapterRuleOverrides、AuditRescue 与 WritingPreset 契约完整校验', () => {
    const interludePolicy = createDefaultChapterDistributionPolicy(
      'interlude_bonus',
      'dual_track_hybrid',
    );
    expect(interludePolicy.chapterKind).toBe('interlude_bonus');
    expect(interludePolicy.distributionMode).toBe('internal_unlocked');
    expect(interludePolicy.canonMemoryPolicy).toBe('facts_only_sanitized');
    expect(interludePolicy.unlockedRatingCeiling?.sex).toBe('S4');

    const nativeR18Mainline = createDefaultChapterDistributionPolicy(
      'mainline',
      'adult_native_r18',
    );
    expect(nativeR18Mainline.canonMemoryPolicy).toBe('full_canon_merge');
    expect(nativeR18Mainline.distributionMode).toBe('internal_unlocked');

    const customDist = chapterDistributionPolicySchema.parse({
      chapterKind: 'interlude_bonus',
      displayNumber: '12.5',
      distributionMode: 'internal_unlocked',
      canonMemoryPolicy: 'facts_only_sanitized',
      sourceMainlineChapterId: 'ch-012',
    });
    expect(customDist.displayNumber).toBe('12.5');

    const overrides = chapterRuleOverridesSchema.parse({
      dialogueRatioTier: 'pure_dialogue_stage',
      intimacyPackMode: 'sensory_literary',
    });
    expect(overrides.dialogueRatioTier).toBe('pure_dialogue_stage');

    const rescueReq = auditRescueRequestSchema.parse({
      projectPath: 'c:/projects/demo',
      chapterId: 'ch-12',
      platformRejectionReason: '第8段涉及颈部以下敏感描写',
      manualRanges: [{ startOffset: 120, endOffset: 210 }],
    });
    expect(rescueReq.preferredStrategy).toBe('imagery_metaphor');
    expect(rescueReq.preserveWordCount).toBe(true);

    expect(
      auditRescueAnchorSpanSchema.safeParse({
        spanId: 'sp-1',
        startOffset: 50,
        endOffset: 40,
        originalText: 'bad',
      }).success,
    ).toBe(false);

    const rescueResult = auditRescueResultSchema.parse({
      chapterId: 'ch-12',
      anchors: [
        {
          spanId: 'sp-1',
          startOffset: 10,
          endOffset: 30,
          originalText: '原直白片段内容示例文本二十个字符左右测试',
        },
      ],
      candidates: [
        {
          candidateId: 'cand-a',
          spanId: 'sp-1',
          strategy: 'imagery_metaphor',
          replacementText: '烛火在穿堂风里剧烈摇晃，帐幔垂丝绷紧又松开',
          lengthRatio: 1.05,
          redlineHitsAfter: 0,
        },
      ],
      preAuditUncutSnapshotSaved: true,
      snapshotRef: 'snap-ch-12-uncut',
    });
    expect(rescueResult.candidates[0]?.redlineHitsAfter).toBe(0);

    const preset = writingPresetSchema.parse({
      presetId: 'noir-suspense-pack',
      name: '冷硬悬疑私藏模板',
      tags: ['悬疑', '黑箱'],
    });
    expect(preset.builtIn).toBe(false);
  });
});

describe('genre-taxonomy 20 本双轴 playbookRef 与 allowAdult 物理隔离', () => {
  const EXPECTED_20_PLAYBOOK_REFS = [
    // 原有 6 本基础题材域手册
    'playbook-xianxia',
    'playbook-urban',
    'playbook-history',
    'playbook-mystery',
    'playbook-scifi',
    'playbook-romance',
    // 男频 6 本
    'rule-horror-time-loop',
    'infinite-stream-god-squad',
    'system-panel-life-sim',
    'clan-cultivation-kingdom-building',
    'behind-scenes-masquerade-fourth-crisis',
    'apocalypse-hoarding-cyber-evo',
    // 女频 4 本
    'crematorium-broken-mirror',
    'transmigration-mind-reading-melon',
    'ancient-household-intrigue-marriage',
    'quick-transmigration-villain-redemption',
    // 二次元同人 2 本
    'acg-fanfic-canon-redemption',
    'light-novel-shuraba-misunderstanding-comedy',
    // R18 专属 2 本
    'r18-high-tension-taboo-romance',
    'r18-special-setting-abo-succubus',
  ];

  it('全库精确包含 20 个唯一 playbookRef，且 2 本 R18 手册标记 adultOnly: true', () => {
    const allRefs = new Set<string>();
    const adultRefs = new Set<string>();

    for (const axis of GENRE_TAXONOMY) {
      for (const entry of axis.values) {
        if (entry.playbookRef) {
          allRefs.add(entry.playbookRef);
          if (entry.adultOnly) {
            adultRefs.add(entry.playbookRef);
          }
        }
      }
    }

    expect(Array.from(allRefs).sort()).toEqual([...EXPECTED_20_PLAYBOOK_REFS].sort());
    expect(allRefs.size).toBe(20);
    expect(Array.from(adultRefs).sort()).toEqual([
      'r18-high-tension-taboo-romance',
      'r18-special-setting-abo-succubus',
    ]);

    expect(findGenreAxisOfValue('规则怪谈')).toBe('trope');
    expect(findGenreValueOfTag('死亡轮回')?.playbookRef).toBe('rule-horror-time-loop');
    expect(findGenreValueOfTag('追妻火葬场')?.playbookRef).toBe('crematorium-broken-mirror');
    expect(findGenreValueOfTag('ABO')?.adultOnly).toBe(true);
    expect(findGenreValueOfTag('BDSM')?.playbookRef).toBe('r18-high-tension-taboo-romance');
    expect(findGenreValueOfTag('支配臣服')?.adultOnly).toBe(true);
  });

  it('filterGenreTaxonomyForContentMode 与 resolveActivePlaybookRefs 在 allowAdult=false 时 100% 剥离 adultOnly', () => {
    const publicTaxonomy = filterGenreTaxonomyForContentMode({ allowAdult: false });
    for (const axis of publicTaxonomy) {
      for (const entry of axis.values) {
        expect(entry.adultOnly, `${entry.value} 不应出现在全年龄分类表中`).not.toBe(true);
      }
    }

    const adultTaxonomy = filterGenreTaxonomyForContentMode({ allowAdult: true });
    const hasAdultInFull = adultTaxonomy.some((axis) =>
      axis.values.some((entry) => entry.adultOnly === true),
    );
    expect(hasAdultInFull).toBe(true);

    const mixedSelection = [
      '都市',
      '规则怪谈',
      '禁忌背德',
      'ABO',
      'r18-special-setting-abo-succubus',
    ];

    expect(resolveActivePlaybookRefs(mixedSelection, { allowAdult: false })).toEqual([
      'playbook-urban',
      'rule-horror-time-loop',
    ]);

    expect(resolveActivePlaybookRefs({ genreTags: mixedSelection }, { allowAdult: true })).toEqual([
      'playbook-urban',
      'rule-horror-time-loop',
      'r18-high-tension-taboo-romance',
      'r18-special-setting-abo-succubus',
    ]);
  });
});
