import { describe, expect, it } from 'vitest';
import { createDefaultWritingRulesConfig } from '@closure/shared-contracts';
import { evaluateWritingRulesDryRun } from '../src/writing-rules/writingRulesDryRun';

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
  }
  return value;
}

describe('C3.3 evaluateWritingRulesDryRun', () => {
  it('never mutates inputs or consumes ephemeralRevisionNote', () => {
    const config = deepFreeze(
      createDefaultWritingRulesConfig({
        conditionalFeedbackRules: [
          {
            id: 'r-prose',
            title: '克制形容词',
            instruction: '保留动词骨干，删除多余形容词。',
            enabled: true,
            applyTo: ['revise'],
            condition: { always: true },
            ruleLayer: 'prose',
          },
        ],
        ephemeralRevisionNote: {
          text: '本章末尾停在门口敲响那一瞬。',
          createdAtIso: '2026-12-20T00:00:00.000Z',
          targetChapterId: 'ch-03',
        },
      }),
    );

    const res = evaluateWritingRulesDryRun({
      rulesConfig: config,
      context: { applyTo: 'revise', chapterId: 'ch-03' },
    });

    expect(res.ephemeralNoteWouldApply).toBe(true);
    expect(res.ephemeralNoteTargetChapterId).toBe('ch-03');
    expect(res.compiledPromptPreview).toContain('本章末尾停在门口敲响那一瞬。');
    expect(config.ephemeralRevisionNote?.text).toBe('本章末尾停在门口敲响那一瞬。');

    const otherChapter = evaluateWritingRulesDryRun({
      rulesConfig: config,
      context: { applyTo: 'revise', chapterId: 'ch-04' },
    });
    expect(otherChapter.ephemeralNoteWouldApply).toBe(false);
    expect(otherChapter.compiledPromptPreview).not.toContain('本章末尾停在门口敲响那一瞬。');

    const excluded = evaluateWritingRulesDryRun({
      rulesConfig: config,
      context: { applyTo: 'revise', chapterId: 'ch-03' },
      includeEphemeralNote: false,
    });
    expect(excluded.ephemeralNoteWouldApply).toBe(false);
  });

  it('strictly enforces EffectiveRatingTrack and never leaks adult_only text on general track', () => {
    const adultTitle = '私密感官秘密规则';
    const adultInstruction = 'SECRET_ADULT_INSTRUCTION_TOKEN_XYZ';
    const publicConfig = createDefaultWritingRulesConfig({
      bookDistributionProfile: 'public_serialized',
      conditionalFeedbackRules: [
        {
          id: 'r-adult',
          title: adultTitle,
          instruction: adultInstruction,
          enabled: true,
          applyTo: ['write', 'revise'],
          condition: { always: true },
          ratingScope: 'adult_only',
        },
        {
          id: 'r-gen',
          title: '全龄文笔规则',
          instruction: '保持长短句起伏。',
          enabled: true,
          applyTo: ['write', 'revise'],
          condition: { always: true },
          ratingScope: 'general',
        },
      ],
    });

    const generalRes = evaluateWritingRulesDryRun({
      rulesConfig: publicConfig,
      chapterOverrides: {
        distributionPolicy: {
          chapterKind: 'interlude_bonus',
          distributionMode: 'internal_unlocked',
          canonMemoryPolicy: 'isolated_no_leak',
        },
      },
      context: { applyTo: 'write', allowAdult: true },
    });

    expect(generalRes.allowAdult).toBe(false);
    expect(generalRes.compiledPromptPreview).not.toContain(adultTitle);
    expect(generalRes.compiledPromptPreview).not.toContain(adultInstruction);
    const blocked = generalRes.excludedRules.find((r) => r.ruleId === 'r-adult');
    expect(blocked?.exclusionReason).toBe('adult_track_blocked');
    expect(blocked?.title).not.toContain(adultTitle);
    expect(generalRes.matchedRules.map((r) => r.ruleId)).toEqual(['r-gen']);

    const dualTrackConfig = createDefaultWritingRulesConfig({
      bookDistributionProfile: 'dual_track_hybrid',
      conditionalFeedbackRules: publicConfig.conditionalFeedbackRules,
    });
    const unlockedRes = evaluateWritingRulesDryRun({
      rulesConfig: dualTrackConfig,
      chapterOverrides: {
        distributionPolicy: {
          chapterKind: 'interlude_bonus',
          distributionMode: 'internal_unlocked',
          canonMemoryPolicy: 'isolated_no_leak',
        },
      },
      context: { applyTo: 'write' },
    });
    expect(unlockedRes.allowAdult).toBe(true);
    expect(unlockedRes.matchedRules.map((r) => r.ruleId)).toEqual(['r-adult', 'r-gen']);
    expect(unlockedRes.compiledPromptPreview).toContain(adultInstruction);
  });

  it('reports every exclusion reason, priority truncation, and autoRewriteEligible accurately', () => {
    const config = createDefaultWritingRulesConfig({
      autoRewrite: true,
      conditionalFeedbackRules: [
        {
          id: 'disabled',
          title: '关闭规则',
          instruction: '不会命中。',
          enabled: false,
          applyTo: ['revise'],
          condition: { always: true },
        },
        {
          id: 'expired',
          title: '过期规则',
          instruction: '章节计数已归零。',
          enabled: true,
          applyTo: ['revise'],
          condition: { always: true },
          ttl: { remainingChapters: 0 },
        },
        {
          id: 'scope-miss',
          title: '作用域不符',
          instruction: '仅用于审校。',
          enabled: true,
          applyTo: ['review'],
          condition: { always: true },
        },
        {
          id: 'cond-miss',
          title: '角色条件不符',
          instruction: '仅限特定角色。',
          enabled: true,
          applyTo: ['revise'],
          condition: { characterIds: ['char-other'] },
        },
        {
          id: 'high-narrative',
          title: '高优叙事规则',
          instruction: '核对人物动机弧线。',
          enabled: true,
          applyTo: ['revise'],
          condition: { characterIds: ['char-a'] },
          priority: 10,
          ruleLayer: 'narrative',
        },
        {
          id: 'mid-prose',
          title: '中优文笔规则',
          instruction: '削减冗余修饰词。',
          enabled: true,
          applyTo: ['revise'],
          condition: { always: true },
          priority: 5,
          ruleLayer: 'prose',
        },
        {
          id: 'low-truncated',
          title: '低优被预算截断',
          instruction: '应该被 maxMatchedRules 截断。',
          enabled: true,
          applyTo: ['revise'],
          condition: { always: true },
          priority: 1,
        },
      ],
    });

    const res = evaluateWritingRulesDryRun({
      rulesConfig: config,
      context: {
        applyTo: 'revise',
        characterIds: ['char-a'],
        maxMatchedRules: 2,
      },
    });

    const reasonById = new Map(res.excludedRules.map((e) => [e.ruleId, e.exclusionReason]));
    expect(reasonById.get('disabled')).toBe('disabled');
    expect(reasonById.get('expired')).toBe('expired_ttl');
    expect(reasonById.get('scope-miss')).toBe('scope_mismatch');
    expect(reasonById.get('cond-miss')).toBe('condition_mismatch');
    expect(reasonById.get('low-truncated')).toBe('budget_truncated');

    expect(res.matchedRules.map((m) => m.ruleId)).toEqual(['high-narrative', 'mid-prose']);
    expect(res.matchedRules[0]?.autoRewriteEligible).toBe(false);
    expect(res.matchedRules[1]?.autoRewriteEligible).toBe(true);
    expect(res.effectiveAutoRewrite).toBe(true);

    const overrideOff = evaluateWritingRulesDryRun({
      rulesConfig: config,
      chapterOverrides: { autoRewrite: false },
      context: {
        applyTo: 'revise',
        characterIds: ['char-a'],
        maxMatchedRules: 2,
      },
    });
    expect(overrideOff.effectiveAutoRewrite).toBe(false);
    expect(overrideOff.matchedRules.every((m) => !m.autoRewriteEligible)).toBe(true);
  });

  it('scans forbidden term hits respecting wordbank overrides and estimates prompt tokens', () => {
    const config = createDefaultWritingRulesConfig({
      cameraDiscipline: {
        rhetoric: {
          projectCustomLexicon: ['禁忌回声'],
        },
      },
    });

    const res = evaluateWritingRulesDryRun({
      rulesConfig: config,
      context: { applyTo: 'write' },
      sampleDraftText: '她瞳孔猛地一缩，禁忌回声再次响起，禁忌回声未停，自定义套词也出现了。',
      wordbankOverride: {
        addCliches: ['自定义套词'],
        removeCliches: ['瞳孔猛地一缩'],
      },
    });

    const hitMap = new Map(res.forbiddenTermHits.map((h) => [h.term, h.count]));
    expect(hitMap.get('禁忌回声')).toBe(2);
    expect(hitMap.get('自定义套词')).toBe(1);
    expect(hitMap.has('瞳孔猛地一缩')).toBe(false);
    expect(res.estimatedPromptTokens).toBeGreaterThan(0);
  });

  it('propagates context.allowAdult=false narrowing to cameraDiscipline, strips restricted blocks from ephemeralRevisionNote, and prioritizes adult_track_blocked', () => {
    const config = deepFreeze(
      createDefaultWritingRulesConfig({
        bookDistributionProfile: 'adult_native_r18',
        cameraDiscipline: {
          contextualSubPacks: {
            intimacyWelfare: 'raw_direct',
          },
        },
        conditionalFeedbackRules: [
          {
            id: 'adult-disabled',
            title: '秘密禁用成人规则',
            instruction: 'SECRET_DISABLED_ADULT',
            enabled: false,
            applyTo: ['write'],
            condition: { always: true },
            ratingScope: 'adult_only',
          },
          {
            id: 'adult-expired',
            title: '秘密过期成人规则',
            instruction: 'SECRET_EXPIRED_ADULT',
            enabled: true,
            applyTo: ['write'],
            condition: { always: true },
            ratingScope: 'adult_only',
            ttl: { remainingChapters: 0 },
          },
        ],
        ephemeralRevisionNote: {
          text: '公开保留批注：收紧开头节奏。\n<!-- adult_only_start -->\nSECRET_EPHEMERAL_ADULT_NOTE\n<!-- adult_only_end -->',
          createdAtIso: '2026-12-20T00:00:00.000Z',
          targetChapterId: 'ch-09',
        },
      }),
    );

    const res = evaluateWritingRulesDryRun({
      rulesConfig: config,
      chapterOverrides: {
        distributionPolicy: {
          chapterKind: 'interlude_bonus',
          distributionMode: 'internal_unlocked',
          canonMemoryPolicy: 'isolated_no_leak',
        },
        intimacyPackMode: 'sensory_literary',
      },
      context: { applyTo: 'write', chapterId: 'ch-09', allowAdult: false },
    });

    expect(res.allowAdult).toBe(false);
    // 1. Camera discipline narrowed to public_serialized/public_platform with adult overrides stripped
    expect(res.compiledPromptPreview).toContain('合规张力留白');
    expect(res.compiledPromptPreview).not.toContain('感官文学细描');
    expect(res.compiledPromptPreview).not.toContain('直白灼热张力');
    // 2. Ephemeral note sanitized on !allowAdult without mutating input
    expect(res.ephemeralNoteWouldApply).toBe(true);
    expect(res.compiledPromptPreview).toContain('公开保留批注：收紧开头节奏。');
    expect(res.compiledPromptPreview).not.toContain('SECRET_EPHEMERAL_ADULT_NOTE');
    // 3. adult_track_blocked evaluated BEFORE disabled / expired_ttl
    const reasonById = new Map(res.excludedRules.map((e) => [e.ruleId, e.exclusionReason]));
    expect(reasonById.get('adult-disabled')).toBe('adult_track_blocked');
    expect(reasonById.get('adult-expired')).toBe('adult_track_blocked');
    expect(res.excludedRules.every((e) => !e.title.includes('秘密'))).toBe(true);
  });
});
