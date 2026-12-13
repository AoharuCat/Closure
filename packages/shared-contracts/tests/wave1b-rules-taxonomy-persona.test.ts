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

describe('Wave 1B — writing-rules 契约、按卷标题豁免与自适应 R18 门禁', () => {
  it('默认工厂向后兼容：旧项目缺省默认 public_serialized、S2/V2、3 备选标题与完整 D1–D8 + 福利五法', () => {
    const defaults = createDefaultWritingRulesConfig();
    expect(defaults).toEqual(DEFAULT_WRITING_RULES_CONFIG);
    expect(defaults.bookDistributionProfile).toBe('public_serialized');
    expect(defaults.publicPlatformCeiling).toEqual({ sex: 'S2', violence: 'V2' });
    expect(defaults.chapterTitlePolicy.candidateCount).toBe(3);
    expect(defaults.chapterTitlePolicy.generalChecks.banEmDashAndColonSubtitles).toBe(true);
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
      expect.arrayContaining([
        'banEmDash',
        'banEmDashAndColonSubtitles',
        'requireConcreteAnchor',
        'lengthRangeWidened',
      ]),
    );

    const vol3 = resolveEffectiveVolumeTitleRule(policy, 'phase-3');
    expect(vol3.banColon).toBe(false);
    expect(vol3.banEmDash).toBe(true);
    expect(vol3.banEmDashAndColonSubtitles).toBe(false);

    const fallbackVol = resolveEffectiveVolumeTitleRule(policy, 'phase-99');
    expect(fallbackVol.source).toBe('general_baseline');
    expect(fallbackVol.banEmDashAndColonSubtitles).toBe(true);
    expect(fallbackVol.maxChars).toBe(14);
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

describe('Wave 1B — genre-taxonomy 20 本双轴 playbookRef 与 allowAdult 物理隔离', () => {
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

describe('Wave 1B — episode-batch-review 连排细纲批量体检契约', () => {
  it('完整覆盖 Step 2 六维 + Step 3 五项防写崩维度，并聚合行级角标与解析 JSON 报告', () => {
    expect(EPISODE_BATCH_CORE_DIMENSIONS).toHaveLength(6);
    expect(EPISODE_BATCH_ANTI_COLLAPSE_DIMENSIONS).toHaveLength(5);
    expect(EPISODE_BATCH_REVIEW_DIMENSIONS).toHaveLength(11);
    expect(EPISODE_BATCH_REVIEW_DIMENSIONS).toEqual(
      expect.arrayContaining([
        'anti_deus_ex_machina',
        'reversal_three_conditions',
        'masquerade_premature_unmask',
        'map_transition_continuity',
        'artificial_misunderstanding_guard',
      ]),
    );

    const req = episodeBatchReviewRequestSchema.parse({
      phaseId: 'phase-1',
      episodeIds: ['ep-1', 'ep-2', 'ep-3', 'ep-4', 'ep-5'],
    });
    expect(req.rangePreset).toBe('first_10');

    const rawLlmOutput = [
      '体检完成，结果如下：',
      '```json',
      JSON.stringify({
        verdict: 'high_risk',
        phaseId: 'phase-1',
        reviewedEpisodeIds: ['ep-1', 'ep-2', 'ep-3'],
        summary: '第 3 章存在未铺垫天降强援与马甲无危机自爆风险。',
        findings: [
          {
            findingId: 'f-1',
            dimension: 'anti_deus_ex_machina',
            severity: 'block',
            episodeIds: ['ep-3'],
            title: '死局突降未铺垫新大佬救场',
            detail: 'ep-3 绝境出现前文未埋线的神秘剑仙，违背桑德森定律合法三入口。',
            suggestedPatches: [
              {
                episodeId: 'ep-3',
                field: 'summary',
                rationale: '改为调用 ep-1 已埋下的残破符箓机制脱身',
              },
            ],
          },
          {
            findingId: 'f-2',
            dimension: 'pacing_and_payoff_cadence',
            severity: 'warn',
            episodeIds: ['ep-2', 'ep-3'],
            title: '连续两章纯赶路铺垫偏慢',
            detail: '建议在 ep-2 末尾前置一次小反制爽点。',
          },
        ],
      }),
      '```',
    ].join('\n');

    const parsed = parseEpisodeBatchReviewReport(rawLlmOutput);
    expect(parsed).not.toBeNull();
    expect(parsed?.singlePassGuaranteed).toBe(true);
    expect(episodeBatchReviewReportSchema.safeParse(parsed).success).toBe(true);

    const badges = summarizeEpisodeBatchBadges(parsed!);
    expect(badges).toEqual({
      'ep-2': 'warn',
      'ep-3': 'block',
    });
  });
});

describe('Wave 1B — leader-persona 主 Agent 可露希尔人设契约', () => {
  it('默认启用 closure_engineer 可露希尔、称呼「老师」、口癖「moderate」，支持四预设与单项目覆写', () => {
    const defaults = createDefaultLeaderPersonaConfig();
    expect(defaults).toEqual(DEFAULT_LEADER_PERSONA_CONFIG);
    expect(defaults.enabled).toBe(true);
    expect(defaults.presetId).toBe('closure_engineer');
    expect(defaults.authorTitle).toBe('老师');
    expect(defaults.quirkLevel).toBe('moderate');

    expect(LEADER_PERSONA_PRESET_IDS).toEqual([
      'closure_engineer',
      'neko_liuli',
      'professional_editor',
      'gentle_partner',
      'custom',
    ]);
    expect(LEADER_PERSONA_PRESET_META.closure_engineer.strictArtifactIsolation).toBe(true);
    expect(LEADER_PERSONA_PRESET_META.closure_engineer.zeroMoralPreaching).toBe(true);
    expect(LEADER_PERSONA_PRESET_META.neko_liuli.strictArtifactIsolation).toBe(true);
    expect(LEADER_PERSONA_PRESET_META.neko_liuli.zeroMoralPreaching).toBe(true);

    // 空白称呼自动回退为「老师」，旧名 balanced 自动归一为 moderate
    const normalized = leaderPersonaConfigSchema.parse({
      presetId: 'professional_editor',
      authorTitle: '   ',
      quirkLevel: 'balanced',
    });
    expect(normalized.authorTitle).toBe('老师');
    expect(normalized.quirkLevel).toBe('moderate');

    // 单项目 inherit_global vs override
    const inherited = resolveEffectiveLeaderPersonaConfig(
      { presetId: 'gentle_partner', authorTitle: '博士' },
      { mode: 'inherit_global' },
    );
    expect(inherited.presetId).toBe('gentle_partner');
    expect(inherited.authorTitle).toBe('博士');

    const overridden = resolveEffectiveLeaderPersonaConfig(
      { presetId: 'closure_engineer', authorTitle: '老师' },
      {
        mode: 'override',
        overrideConfig: {
          presetId: 'custom',
          authorTitle: '老板',
          quirkLevel: 'lively',
          customName: '凯尔希',
          customPersonaPrompt: '冷静克制的医疗部顾问口吻。',
        },
      },
    );
    expect(overridden.presetId).toBe('custom');
    expect(overridden.authorTitle).toBe('老板');
    expect(overridden.quirkLevel).toBe('lively');
  });
});

describe('Wave 1B — revision-guard-l1 禁词零劣化与 Audit-Rescue 机械守卫', () => {
  it('保持原 computeRevisionGuardL1 签名与行为 100% 兼容', () => {
    const r = computeRevisionGuardL1({
      beforeText: '他把温热的茶盏轻轻放回檀木桌面，没有再多说一句话。',
      afterText: '他把温热的青瓷茶盏放回檀木桌面，没有再多说一句话。',
    });
    expect(r.rangeCheck.flagged).toBe(false);
  });

  it('checkForbiddenTermsNonDegradation：拦截新增/放大禁词，放行持平或净减少，并尊重专名豁免', () => {
    const cleanReduce = checkForbiddenTermsNonDegradation({
      beforeText: '他嘴角勾起三分薄凉七分讥诮，喉结滚动了一下。',
      afterText: '他偏过视线没有接话，指节抵住冰凉的桌沿。',
      forbiddenTerms: ['三分薄凉', '七分讥诮', '喉结滚动'],
    });
    expect(cleanReduce.passed).toBe(true);
    expect(cleanReduce.beforeTotalHits).toBe(3);
    expect(cleanReduce.afterTotalHits).toBe(0);
    expect(cleanReduce.reducedTerms).toHaveLength(3);

    const degraded = checkForbiddenTermsNonDegradation({
      beforeText: '屋里很安静，他看着窗外。',
      afterText: '屋里某种意义上很安静，他的眼眸深如寒潭，喉结滚动。',
      forbiddenTerms: ['某种意义上', '寒潭', '喉结滚动'],
    });
    expect(degraded.passed).toBe(false);
    expect(degraded.degradedTerms.map((d) => d.term)).toEqual(['某种意义上', '寒潭', '喉结滚动']);

    // asset_cards 专名（如宗门名“寒潭阁”）豁免不误判劣化
    const withIgnore = checkForbiddenTermsNonDegradation({
      beforeText: '他前往宗门驻地。',
      afterText: '他前往寒潭阁驻地。',
      forbiddenTerms: ['寒潭'],
      ignoreTerms: ['寒潭阁'],
    });
    expect(withIgnore.passed).toBe(true);
  });

  it('validateAuditRescueRevision：严格强制非锚点区 0 改动 + VIP 长度比 [0.85, 1.15]', () => {
    expect(AUDIT_RESCUE_GUARD_THRESHOLDS).toEqual({
      VIP_LENGTH_RATIO_MIN: 0.85,
      VIP_LENGTH_RATIO_MAX: 1.15,
    });

    const prefix = '窗外夜雨渐急，檐角铜铃轻响。';
    const riskySpan = '二十个字左右的直白违规原句用来测试锚点区'; // 20 字
    const suffix = '次日清晨，案头只余半盏冷茶。';
    const beforeChapter = prefix + riskySpan + suffix;

    const imageryReplacement = '烛火在疾风里摇晃叠影，帐幔垂丝绷紧又松开'; // 20 字 (ratio = 1.0)
    const validAfterChapter = prefix + imageryReplacement + suffix;

    const okReport = validateAuditRescueRevision({
      beforeText: beforeChapter,
      afterText: validAfterChapter,
      anchors: [
        {
          startOffset: prefix.length,
          endOffset: prefix.length + riskySpan.length,
          replacementText: imageryReplacement,
        },
      ],
    });
    expect(okReport.passed).toBe(true);
    expect(okReport.outsideAnchorZeroDiff).toBe(true);
    expect(okReport.outsideAnchorByteDiff).toBe(0);
    expect(okReport.vipLengthRatioPassed).toBe(true);
    expect(okReport.anchorLengthRatio).toBe(1);

    // 篡改了非锚点区 1 个字 -> 立即拦截
    const tamperedOutside = '窗外夜雨渐停，檐角铜铃轻响。' + imageryReplacement + suffix;
    const outsideFail = validateAuditRescueRevision({
      beforeText: beforeChapter,
      afterText: tamperedOutside,
      anchors: [
        {
          startOffset: prefix.length,
          endOffset: prefix.length + riskySpan.length,
        },
      ],
    });
    expect(outsideFail.passed).toBe(false);
    expect(outsideFail.outsideAnchorZeroDiff).toBe(false);
    expect(outsideFail.outsideAnchorByteDiff).toBeGreaterThan(0);

    // 锚点替换过短（跌破 0.85 VIP 长度比）-> 立即拦截
    const tooShortReplacement = '烛火微晃。'; // 5 字 / 20 字 = 0.25 < 0.85
    const ratioFail = validateAuditRescueRevision({
      beforeText: beforeChapter,
      afterText: prefix + tooShortReplacement + suffix,
      anchors: [
        {
          startOffset: prefix.length,
          endOffset: prefix.length + riskySpan.length,
          replacementText: tooShortReplacement,
        },
      ],
    });
    expect(ratioFail.passed).toBe(false);
    expect(ratioFail.outsideAnchorZeroDiff).toBe(true);
    expect(ratioFail.vipLengthRatioPassed).toBe(false);

    // VIP 档位底线保护（原章 3002 字，改后跌至 2999 字 < 3000 字底线 -> 拦截）
    const pad = '甲'.repeat(2982);
    const beforeVip = pad + riskySpan; // 3002 字
    const rep17Chars = '烛火在疾风里摇晃叠影帐幔垂丝轻颤动'; // 17 字 (17/20 = 0.85 合法，但总字数 2999 < 3000)
    const afterVip = pad + rep17Chars;
    const floorFail = validateAuditRescueRevision({
      beforeText: beforeVip,
      afterText: afterVip,
      anchors: [
        {
          startOffset: pad.length,
          endOffset: pad.length + riskySpan.length,
          replacementText: rep17Chars,
        },
      ],
      vipWordCountFloor: 3000,
    });
    expect(floorFail.vipLengthRatioPassed).toBe(true);
    expect(floorFail.vipFloorPassed).toBe(false);
    expect(floorFail.passed).toBe(false);
  });
});

describe('Wave 7 M10 — writing-rules 灵活反应衬托镜头与按题材默认视角收尾策略', () => {
  it('支持 third_person_flexible_foil 与 tactical_foil_glimpse 并写入章节覆盖契约', () => {
    expect(povDisciplineModeSchema.parse('third_person_flexible_foil')).toBe(
      'third_person_flexible_foil',
    );
    expect(mindIntrospectionModeSchema.parse('tactical_foil_glimpse')).toBe(
      'tactical_foil_glimpse',
    );

    const cfg = writingRulesConfigSchema.parse({
      cameraDiscipline: {
        pov: { mode: 'third_person_flexible_foil' },
        mind: { introspectionMode: 'tactical_foil_glimpse' },
      },
    });
    expect(cfg.cameraDiscipline.pov.mode).toBe('third_person_flexible_foil');
    expect(cfg.cameraDiscipline.mind.introspectionMode).toBe('tactical_foil_glimpse');

    const chOverride = chapterRuleOverridesSchema.parse({
      povMode: 'third_person_flexible_foil',
      introspectionMode: 'tactical_foil_glimpse',
    });
    expect(chOverride.introspectionMode).toBe('tactical_foil_glimpse');
  });

  it('resolveDefaultPovAndEndingForTags 按爽文/慢热种田/群像悬疑自适应返回默认镜头与收尾策略', () => {
    const faceSlap = resolveDefaultPovAndEndingForTags(['玄幻', '系统装逼打脸', '幕后迪化']);
    expect(faceSlap.povMode).toBe('third_person_flexible_foil');
    expect(faceSlap.introspectionMode).toBe('tactical_foil_glimpse');
    expect(faceSlap.endingDiscipline).toBe('cliffhanger_cut');

    const cozy = resolveDefaultPovAndEndingForTags(['日常', '治愈慢热']);
    expect(cozy.endingDiscipline).toBe('natural_cadence');

    const ensemble = resolveDefaultPovAndEndingForTags(['无限流'], { pov_mode: 'multi_pov' });
    expect(ensemble.povMode).toBe('third_person_rotating');
    expect(ensemble.endingDiscipline).toBe('cliffhanger_cut');
  });
});
