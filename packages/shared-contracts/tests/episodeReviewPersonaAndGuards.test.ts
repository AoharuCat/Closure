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

describe('episode-batch-review 连排细纲批量体检契约', () => {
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

describe('leader-persona 主 Agent 可露希尔人设契约', () => {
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

describe('revision-guard-l1 禁词零劣化与 Audit-Rescue 机械守卫', () => {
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

describe('writing-rules 灵活反应衬托镜头与按题材默认视角收尾策略', () => {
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
