import { describe, expect, it, vi } from 'vitest';
import {
  chapterRuleOverridesSchema,
  conditionalFeedbackRuleSchema,
  isRuleEligibleForAutoSurgicalRewrite,
  writingRulesConfigSchema,
  type ConditionalFeedbackRule,
} from '@closure/shared-contracts';
import {
  applySurgicalParagraphRewrites,
  buildSurgicalRewriteRequest,
} from '../src/nodes/paragraphSurgicalRewrite';
import { runBoundedProseRevisionLoop } from '../src/prose/boundedProseRevision';
import {
  countProtectedEntityOccurrences,
  evaluateSurgicalPolishConservation,
  extractCanonicalNumberCounts,
} from '../src/prose/surgicalPolishGuard';

describe('A2 autoRewrite & ruleLayer contracts', () => {
  it('defaults legacy rules to auto-rewrite eligible and blocks narrative/disabled/opt-out', () => {
    expect(isRuleEligibleForAutoSurgicalRewrite({ enabled: true })).toBe(true);
    expect(isRuleEligibleForAutoSurgicalRewrite({ enabled: true, ruleLayer: 'prose' })).toBe(true);
    expect(isRuleEligibleForAutoSurgicalRewrite({ enabled: false })).toBe(false);
    expect(isRuleEligibleForAutoSurgicalRewrite({ enabled: true, ruleLayer: 'narrative' })).toBe(
      false,
    );
    expect(isRuleEligibleForAutoSurgicalRewrite({ enabled: true, autoRewrite: false })).toBe(false);
    expect(isRuleEligibleForAutoSurgicalRewrite(null)).toBe(false);
  });

  it('validates strict conditional feedback and writing-rules autoRewrite fields', () => {
    const parsedRule = conditionalFeedbackRuleSchema.parse({
      id: 'r1',
      title: '句式克制',
      instruction: '减少形容词堆砌。',
      enabled: true,
      applyTo: ['revise'],
      condition: { always: true },
      autoRewrite: false,
      ruleLayer: 'narrative',
    });
    expect(parsedRule.autoRewrite).toBe(false);
    expect(parsedRule.ruleLayer).toBe('narrative');
    expect(() =>
      conditionalFeedbackRuleSchema.parse({
        ...parsedRule,
        ruleLayer: 'invalid',
      }),
    ).toThrow();

    const cfg = writingRulesConfigSchema.parse({ autoRewrite: false });
    expect(cfg.autoRewrite).toBe(false);
    const ov = chapterRuleOverridesSchema.parse({ autoRewrite: true });
    expect(ov.autoRewrite).toBe(true);
  });
});

describe('A2 surgicalPolishGuard', () => {
  it('canonicalizes Arabic and Chinese quantity tokens while skipping non-quantitative idioms', () => {
    const counts = extractCanonicalNumberCounts(
      '他在第十二章里等了三天，掏出1,200元，又看了一眼，积水一层层漫过台阶，一直忘了带3.5%的契约。',
    );
    expect(counts.get('12')).toBe(1);
    expect(counts.get('3')).toBe(1);
    expect(counts.get('1200')).toBe(1);
    expect(counts.get('3.5%')).toBe(1);
    expect(counts.has('1')).toBe(false);
  });

  it('counts non-overlapping protected entities including absent names', () => {
    const counts = countProtectedEntityOccurrences('林深站在青城城门下，林深望向青城深处。', [
      '林深',
      '青城',
      '顾言',
    ]);
    expect(counts.get('林深')).toBe(2);
    expect(counts.get('青城')).toBe(2);
    expect(counts.get('顾言')).toBe(0);
  });

  it('passes small conserved polish and catches budget/number/entity violations', () => {
    const before =
      '林深站在青城门外的冷风里，静静等待了三天，手里紧紧攥着那张价值1200元的旧票据。\n雨滴沿着檐角滑落，他没有再开口说话。';
    const cleanAfter =
      '林深立在青城门外的冷风里，静等了3天，手里攥着那张价值1,200元的旧票据。\n雨滴沿着檐角滑落，他没有再开口说话。';
    const okReport = evaluateSurgicalPolishConservation({
      before,
      after: cleanAfter,
      config: { protectedEntities: ['林深', '青城'] },
    });
    expect(okReport.ok).toBe(true);
    expect(okReport.numberMismatches).toEqual([]);
    expect(okReport.entityMismatches).toEqual([]);

    const badNum = evaluateSurgicalPolishConservation({
      before,
      after: before.replace('三天', '五天').replace('1200', '1500'),
      config: { protectedEntities: ['林深', '青城'] },
    });
    expect(badNum.ok).toBe(false);
    expect(badNum.numberMismatches.length).toBeGreaterThanOrEqual(2);

    const badEntity = evaluateSurgicalPolishConservation({
      before,
      after: before.replace('青城', '北境'),
      config: { protectedEntities: ['林深', '青城', '北境'] },
    });
    expect(badEntity.ok).toBe(false);
    expect(badEntity.entityMismatches).toEqual([
      { entity: '青城', before: 1, after: 0 },
      { entity: '北境', before: 0, after: 1 },
    ]);

    const overBudget = evaluateSurgicalPolishConservation({
      before: '甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳午未申酉',
      after: '一二三四五六七八九十甲乙丙丁戊己庚辛壬癸',
      config: { maxTouchedRatio: 0.25, maxAddedRatio: 0.25 },
    });
    expect(overBudget.ok).toBe(false);
    expect(overBudget.touchedRatio).toBeGreaterThan(0.25);
    expect(overBudget.addedRatio).toBeGreaterThan(0.25);
  });

  it('excludes pie-chart AI cliches and everyday idioms, parses multi-digit Chinese years, and catches novel classifiers', () => {
    // 1. Everyday idioms & pie-chart micro-expression slop must not be counted as quantities
    const idiomCounts = extractCanonicalNumberCounts(
      '他眼底带着三分凉薄、三分讥诮与四分漫不经心，十分从容，万分笃定，一时语塞，一时间四处无人，咱们一块儿走，第一反应是第一时间转身，他一点也不怕，一贯冷静，一本正经地环顾四周，三两下收拾完一回事。',
    );
    expect(idiomCounts.size).toBe(0);

    // Legal surgical polish removing pie-chart AI cliches must NOT trigger rollback
    const clicheBefore =
      '林深立在青城长街尽头，唇角带着三分凉薄与四分漫不经心，十分冷淡地盯着他，一时没有说话。';
    const clicheAfter = '林深立在青城长街尽头，垂眼盯着他，袖口微紧，没有说话。';
    const clicheReport = evaluateSurgicalPolishConservation({
      before: clicheBefore,
      after: clicheAfter,
      config: { maxTouchedRatio: 0.6, maxAddedRatio: 0.6, protectedEntities: ['林深', '青城'] },
    });
    expect(clicheReport.ok).toBe(true);
    expect(clicheReport.numberMismatches).toEqual([]);

    // 2. Pure multi-digit Chinese year sequences conserve across 二零二六年 <-> 2026年 and catch year mutations
    const yearCounts = extractCanonicalNumberCounts('二零二六年的霜降比二〇〇八年更冷。');
    expect(yearCounts.get('2026')).toBe(1);
    expect(yearCounts.get('2008')).toBe(1);

    const yearConserved = evaluateSurgicalPolishConservation({
      before: '档案记载此事发生在二零二六年深秋。',
      after: '档案记载此事发生在2026年深秋。',
      config: { maxTouchedRatio: 0.5, maxAddedRatio: 0.5 },
    });
    expect(yearConserved.ok).toBe(true);
    expect(yearConserved.numberMismatches).toEqual([]);

    const yearMutated = evaluateSurgicalPolishConservation({
      before: '档案记载此事发生在二零二五年深秋，当时并无旁人在场。',
      after: '档案记载此事发生在二零二六年深秋，当时并无旁人在场。',
    });
    expect(yearMutated.ok).toBe(false);
    expect(yearMutated.numberMismatches).toEqual([
      { token: '2025', before: 1, after: 0 },
      { token: '2026', before: 0, after: 1 },
    ]);

    // 3. Novel concrete classifiers (个/人/张/步/把/次/回/条/只/件/本/封/两/贯/文/钱/点/周)
    const classifierCounts = extractCanonicalNumberCounts(
      '五个人退后三步，递出两张信纸、一把折扇、四封密函、十两银子、六贯铜钱、八文钱、三点钟与两周后。',
    );
    expect(classifierCounts.get('5')).toBe(1);
    expect(classifierCounts.get('3')).toBe(2);
    expect(classifierCounts.get('2')).toBe(2);
    expect(classifierCounts.get('1')).toBe(1);
    expect(classifierCounts.get('4')).toBe(1);
    expect(classifierCounts.get('10')).toBe(1);
    expect(classifierCounts.get('6')).toBe(1);
    expect(classifierCounts.get('8')).toBe(1);

    const headcountMutated = evaluateSurgicalPolishConservation({
      before: '院子里站着五个人，谁也没有先迈步。',
      after: '院子里站着六个人，谁也没有先迈步。',
    });
    expect(headcountMutated.ok).toBe(false);
    expect(headcountMutated.numberMismatches).toEqual([
      { token: '5', before: 1, after: 0 },
      { token: '6', before: 0, after: 1 },
    ]);
  });

  it('honors enabled=false and enforceNumberConservation=false flags', () => {
    const disabled = evaluateSurgicalPolishConservation({
      before: '他拿了10元。',
      after: '他走了。',
      config: { enabled: false },
    });
    expect(disabled.ok).toBe(true);

    const skipNum = evaluateSurgicalPolishConservation({
      before: '他拿了10元。',
      after: '他拿了20元。',
      config: { enforceNumberConservation: false, maxTouchedRatio: 0.5, maxAddedRatio: 0.5 },
    });
    expect(skipNum.ok).toBe(true);
  });
});

describe('A2 paragraphSurgicalRewrite conservation rollback', () => {
  const chapterText = [
    '林深站在青城门外的石阶上，袖口沾了点雨水，没有抬头。',
    '他嘴角勾起一抹弧度，瞳孔猛地一缩，手里握着3枚铜钱。',
    '风从长街尽头吹过，灯笼轻轻晃了两下。',
  ].join('\n');

  it('leaves behavior unchanged without polishConservationGuard and rolls back on violation', () => {
    const noGuard = buildSurgicalRewriteRequest({
      chapterId: 'ch-1',
      chapterText,
      targets: [{ paragraphId: 'P2', instruction: '去除套话' }],
    });
    const noGuardRes = applySurgicalParagraphRewrites({
      plan: noGuard.plan,
      originalText: chapterText,
      raw: JSON.stringify({
        rewrites: [{ paragraphId: 'P2', text: '他垂下眼，指尖摩挲着5枚铜钱。' }],
      }),
    });
    expect(noGuardRes.ok).toBe(true);
    expect(noGuardRes.conservationReport).toBeUndefined();

    const guarded = buildSurgicalRewriteRequest({
      chapterId: 'ch-1',
      chapterText,
      targets: [{ paragraphId: 'P2', instruction: '去除套话' }],
      polishConservationGuard: {
        enabled: true,
        enforceNumberConservation: true,
        protectedEntities: ['林深', '青城'],
        maxTouchedRatio: 0.4,
        maxAddedRatio: 0.4,
      },
    });

    const rolledBack = applySurgicalParagraphRewrites({
      plan: guarded.plan,
      originalText: chapterText,
      raw: JSON.stringify({
        rewrites: [{ paragraphId: 'P2', text: '他垂下眼，指尖摩挲着5枚铜钱。' }],
      }),
    });
    expect(rolledBack.ok).toBe(false);
    expect(rolledBack.rolledBack).toBe(true);
    expect(rolledBack.outputText).toBe(chapterText);
    expect(rolledBack.conservationReport?.ok).toBe(false);
    expect(rolledBack.conservationReport?.numberMismatches.length).toBeGreaterThan(0);

    const passed = applySurgicalParagraphRewrites({
      plan: guarded.plan,
      originalText: chapterText,
      raw: JSON.stringify({
        rewrites: [{ paragraphId: 'P2', text: '他神色一顿，手里握着3枚铜钱。' }],
      }),
    });
    expect(passed.ok).toBe(true);
    expect(passed.rolledBack).toBe(false);
    expect(passed.conservationReport?.ok).toBe(true);
  });
});

describe('A2 boundedProseRevision autoRewrite & conservation integration', () => {
  const sloppyText = [
    '林深站在青城古巷口，手里握着3张信纸。',
    '他嘴角勾起一抹弧度，瞳孔猛地一缩，浑身血液倒流，心中无比愤怒。',
  ].join('\n');

  it('skips LLM calls with auto_rewrite_disabled when autoRewrite=false or all rules are advisory', async () => {
    const llmRunner = vi.fn(async () => '{}');
    const offRes = await runBoundedProseRevisionLoop({
      chapterId: 'ch-off',
      text: sloppyText,
      autoRewrite: false,
      llmRunner,
    });
    expect(offRes.exempted).toBe(true);
    expect(offRes.exemptionReason).toBe('auto_rewrite_disabled');
    expect(offRes.changed).toBe(false);
    expect(offRes.advisoryOnlyTargets).toContain('P2');
    expect(llmRunner).not.toHaveBeenCalled();

    const narrativeOnlyRules: ConditionalFeedbackRule[] = [
      {
        id: 'n1',
        title: '加强动机',
        instruction: '补足主角为何留在这里的叙事动机。',
        enabled: true,
        applyTo: ['revise'],
        condition: { always: true },
        ruleLayer: 'narrative',
      },
      {
        id: 'p-optout',
        title: '只提醒不自动改',
        instruction: '留意节奏起伏。',
        enabled: true,
        applyTo: ['revise'],
        condition: { always: true },
        ruleLayer: 'prose',
        autoRewrite: false,
      },
    ];
    const ruleRes = await runBoundedProseRevisionLoop({
      chapterId: 'ch-narr',
      text: sloppyText,
      conditionalRules: narrativeOnlyRules,
      llmRunner,
    });
    expect(ruleRes.exempted).toBe(true);
    expect(ruleRes.exemptionReason).toBe('auto_rewrite_disabled');
    expect(llmRunner).not.toHaveBeenCalled();
  });

  it('rolls back surgical pass inside runBoundedProseRevisionLoop when protected entity is altered', async () => {
    const llmRunner = vi.fn(async (req) => {
      if (req.purpose === 'l4_surgical_patch') {
        return JSON.stringify({
          rewrites: [{ paragraphId: 'P2', text: '林深垂下眼睫，指节攥紧。' }],
        });
      }
      if (req.purpose === 'l2_micro_probe') {
        return JSON.stringify({
          adjectiveStripSurvival: {
            passed: true,
            survivalRatio: 0.9,
            verdict: 'ok',
            weakSentences: [],
          },
          voiceMaskDistinction: {
            passed: true,
            distinguishableRatio: 0.9,
            verdict: 'ok',
            blurredPairs: [],
          },
          lineLevelDefects: [],
          dramaticPolarityBalance: {
            polarityShifts: 1,
            screenplayDrynessRisk: 'low',
            verdict: 'ok',
          },
          summaryVerdict: 'ok',
        });
      }
      return JSON.stringify({ winner: 'tie', confidence: 0.6, rationale: 'tie' });
    });

    const res = await runBoundedProseRevisionLoop({
      chapterId: 'ch-guard',
      text: sloppyText,
      knownCharacterNames: ['林深'],
      protectedEntityNames: ['青城'],
      calibrationTiers: ['B_competent_plain'],
      runMicroProbe: false,
      llmRunner,
    });
    expect(res.changed).toBe(false);
    expect(res.finalText).toBe(sloppyText);
    expect(res.passes.length).toBe(1);
    expect(res.passes[0]?.accepted).toBe(false);
    expect(res.passes[0]?.rolledBackReason).toContain('守恒');
  });
});
