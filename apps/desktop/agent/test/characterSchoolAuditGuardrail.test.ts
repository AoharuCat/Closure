import { describe, expect, it, vi } from 'vitest';
import {
  CHARACTER_ARC_TYPE_LABELS,
  CHARACTER_DESIGN_SCHOOLS,
  CHARACTER_DESIGN_SCHOOL_IDS,
  type AssetCard,
} from '@closure/shared-contracts';
import { lintChapterReportSchema } from '@closure/shared-contracts/server';
import type { RunSnapshot } from '../src/contracts/run';
import {
  buildCharacterSchoolAuditGuardrailBlock,
  extractCharacterForbiddenVocabLintIssues,
} from '../src/nodes/characterSchoolAuditHelpers';
import { createLintNode, LINT_REPORT_KEY } from '../src/nodes/lint-node';
import { runScreenwritingProseAuditor } from '../src/nodes/screenwritingProseAuditor';

function makeRun(artifacts: Record<string, unknown>): RunSnapshot {
  return {
    runId: 'run_char_school_guardrail',
    status: 'running',
    currentNodeId: null,
    projectPath: '/test',
    completedNodes: [],
    pendingNodes: [],
    artifacts,
    review: null,
    archive: null,
    delivery: null,
    feedback: null,
  };
}

describe('buildCharacterSchoolAuditGuardrailBlock (all 6 schools + arcType)', () => {
  it('returns empty string when neither bookSchools nor character arcType/override is configured', () => {
    expect(buildCharacterSchoolAuditGuardrailBlock({})).toBe('');
    expect(
      buildCharacterSchoolAuditGuardrailBlock({
        bookSchools: [],
        onStageCharacters: [{ name: '路人甲' }],
      }),
    ).toBe('');
  });

  it('emits bidirectional protection + warn/block grading for all 6 schools', () => {
    for (const id of CHARACTER_DESIGN_SCHOOL_IDS) {
      const def = CHARACTER_DESIGN_SCHOOLS[id];
      const block = buildCharacterSchoolAuditGuardrailBlock({ bookSchools: [id] });
      expect(block).toContain(def.nameZh);
      expect(block).toContain(def.referenceArchetypeZh);
      expect(block).toContain('保护侧（强生效防误杀）');
      for (const protect of def.reviewProtectZh) expect(block).toContain(protect);
      expect(block).toContain('反模式侧');
      expect(block).toContain('默认 warn');
      expect(block).toContain('writingCheatSheet.vocabulary.forbidden');
      expect(block).toContain('relationAdvanceCap');
      expect(block).toContain('reversalThreeConditions');
      for (const antiPattern of def.reviewAntiPatternsZh) expect(block).toContain(antiPattern);
    }
  });

  it('protects Limbus toxic defense, Type-Moon non-romantic martyrdom, and daily charm', () => {
    const limbus = buildCharacterSchoolAuditGuardrailBlock({
      bookSchools: ['toxic_defense_surgery'],
    });
    expect(limbus).toContain('不讨喜');
    expect(limbus).toContain('OOC');

    const mythic = buildCharacterSchoolAuditGuardrailBlock({
      bookSchools: ['mythic_curse_bond'],
    });
    expect(mythic).toContain('非恋爱向');

    const daily = buildCharacterSchoolAuditGuardrailBlock({
      bookSchools: ['daily_bond_charm'],
    });
    expect(daily).toContain('轻快逗趣');
  });

  it('protects flat_impact protagonists even when no book school is set, and notes other arcTypes', () => {
    const block = buildCharacterSchoolAuditGuardrailBlock({
      onStageCharacters: [
        { name: '芙莉莲', soulCraft: { arcType: 'flat_impact' } },
        { name: '阿撒托斯', soulCraft: { arcType: 'fall' } },
      ],
    });
    expect(block).toContain('芙莉莲');
    expect(block).toContain(CHARACTER_ARC_TYPE_LABELS.flat_impact);
    expect(block).toContain('动态稳态信念 + 冲击并改变配角变化评估');
    expect(block).toContain('绝不因主角自身未发生性格改变而判弧光停滞');
    expect(block).toContain('阿撒托斯');
    expect(block).toContain(CHARACTER_ARC_TYPE_LABELS.fall);
    expect(block).not.toContain('反模式侧');
  });

  it('merges per-character designSchoolOverride cleanly into guardrail block', () => {
    const block = buildCharacterSchoolAuditGuardrailBlock({
      bookSchools: ['daily_bond_charm'],
      onStageCharacters: [
        {
          name: '沈砚',
          designSchoolOverride: 'toxic_defense_surgery',
        },
      ],
    });
    expect(block).toContain('角色「沈砚」局部覆写学派');
    expect(block).toContain(CHARACTER_DESIGN_SCHOOLS.daily_bond_charm.nameZh);
    expect(block).toContain(CHARACTER_DESIGN_SCHOOLS.toxic_defense_surgery.nameZh);
  });
});

describe('runScreenwritingProseAuditor guardrail injection', () => {
  const validVerdictJson = JSON.stringify({
    classification: 'aligned',
    fiveSignals: {
      goalAndObstacleHonor: 'pass',
      polarityTurnDelivered: 'pass',
      infoGapAndIronyIntact: 'pass',
      stagingAndBlockingGrounded: 'pass',
      voiceAndProseCalibrationMatch: 'pass',
    },
    rationale: '整体符合执行单与学派护栏',
    organicElevationHighlights: [],
    executionDriftBlockers: [],
    sceneCraftFindings: [],
    recommendedAction: 'accept',
    verifiedLessons: [],
  });

  it('injects school guardrail and flat_impact protection into auditor prompt when configured', async () => {
    const generate = vi.fn(async () => ({
      content: validVerdictJson,
      toolCalls: [],
      finishReason: 'stop' as const,
    }));
    const assetCards: AssetCard[] = [
      {
        id: 'char-hero',
        type: 'character',
        name: '林渊',
        characterTier: 'S',
        status: 'active',
        designSchoolOverride: 'toxic_defense_surgery',
        soulCraft: { arcType: 'flat_impact' },
      } as AssetCard,
    ];
    const run = makeRun({
      chapter_brief_input: { episodeId: 'ep-1', chapterId: 'ch-1' },
      creative_brief: {
        creative_philosophy: { characterDesignSchools: ['mythic_curse_bond'] },
      },
      asset_cards: assetCards,
    });

    const result = await runScreenwritingProseAuditor({
      run,
      draftText: '林渊把剑横在膝上，雨点顺着檐角砸在青石板上。他一句多余的安慰也没有说。',
      generate,
    });

    expect(result.ok).toBe(true);
    const userPrompt = String(generate.mock.calls[0]?.[0]?.[0]?.content ?? '');
    expect(userPrompt).toContain('【角色学派双向审稿护栏与弧光保护');
    expect(userPrompt).toContain(CHARACTER_DESIGN_SCHOOLS.mythic_curse_bond.nameZh);
    expect(userPrompt).toContain(CHARACTER_DESIGN_SCHOOLS.toxic_defense_surgery.nameZh);
    expect(userPrompt).toContain('林渊');
    expect(userPrompt).toContain('绝不因主角自身未发生性格改变而判弧光停滞');
  });

  it('omits character-school guardrail block completely for legacy projects', async () => {
    const generate = vi.fn(async () => ({
      content: validVerdictJson,
      toolCalls: [],
      finishReason: 'stop' as const,
    }));
    const run = makeRun({
      chapter_brief_input: { episodeId: 'ep-1', chapterId: 'ch-1' },
      asset_cards: [{ id: 'char-old', type: 'character', name: '旧角', status: 'active' }],
    });

    const result = await runScreenwritingProseAuditor({
      run,
      draftText: '旧角推开木门，屋内灯火微弱。',
      generate,
    });

    expect(result.ok).toBe(true);
    const userPrompt = String(generate.mock.calls[0]?.[0]?.[0]?.content ?? '');
    expect(userPrompt).not.toContain('【角色学派双向审稿护栏与弧光保护');
  });
});

describe('L1 0-LLM character forbidden vocabulary scan & lint-node integration', () => {
  const assetCards = [
    {
      id: 'c-hero',
      type: 'character',
      name: '沈砚',
      aliases: ['小沈'],
      writingCheatSheet: {
        vocabulary: {
          forbidden: ['老子', '哈哈哈'],
        },
      },
    },
    {
      id: 'c-clean',
      type: 'character',
      name: '苏清',
      writingCheatSheet: { vocabulary: { verbs: ['推算'] } },
    },
    {
      id: 'loc-1',
      type: 'location',
      name: '藏经阁',
      writingCheatSheet: { vocabulary: { forbidden: ['雨'] } },
    },
  ];

  it('flags forbidden word in same paragraph or adjacent sentence with character name/alias', () => {
    const text = [
      '藏经阁外的雨还没有停。苏清翻开旧册子。',
      '',
      '沈砚冷冷抬眼。',
      '“老子绝不退让！”',
      '',
      '远处的山路上，小沈低笑一声，转身道：“哈哈哈，果然如此。”',
    ].join('\n');

    const issues = extractCharacterForbiddenVocabLintIssues({
      text,
      chapterId: 'ep-1',
      assetCards,
    });

    expect(issues).toHaveLength(2);
    expect(issues[0]).toMatchObject({
      ruleId: 'character-vocab.forbidden',
      namespace: 'character-vocab',
      review: 'agent',
      level: 'medium',
      match: '老子',
      line: 4,
    });
    expect(issues[0]?.detail).toContain('沈砚');
    expect(issues[0]?.detail).toContain('老子');
    expect(issues[1]).toMatchObject({
      ruleId: 'character-vocab.forbidden',
      match: '哈哈哈',
      line: 6,
    });
  });

  it('does not false-positive when character is absent from paragraph and adjacent sentences', () => {
    const text = [
      '街角酒铺掌柜拍着桌子骂道：“老子今天不开门！”',
      '苏清摇了摇头，把账本收进袖口。',
      '两人一路沉默地走过长街。',
      '沈砚站在城楼上看着远方的灯火。',
    ].join('\n');

    const issues = extractCharacterForbiddenVocabLintIssues({
      text,
      chapterId: 'ep-1',
      assetCards,
    });

    expect(issues).toEqual([]);
  });

  it('merges character-vocab.forbidden soft signals into lint-node lint_report conforming to schema', async () => {
    const node = createLintNode();
    const run = makeRun({
      'draft.initial': {
        text: '沈砚把茶杯重重搁在桌上，冷声道：“老子不陪你们演了。”',
        chapterId: 'ep-2',
      },
      chapter_brief_input: { episodeId: 'ep-2', brief: { goal: 'g' } },
      asset_cards: assetCards,
    });

    const result = await node.run({ run, requirement: '' });
    expect(result.stateKey).toBe(LINT_REPORT_KEY);
    const report = lintChapterReportSchema.parse(result.artifact);
    const vocabIssues = report.issues.filter((i) => i.ruleId === 'character-vocab.forbidden');
    expect(vocabIssues).toHaveLength(1);
    expect(vocabIssues[0]?.review).toBe('agent');
    expect(vocabIssues[0]?.match).toBe('老子');
    expect(vocabIssues[0]?.detail).toContain('沈砚');
    expect(report.summary.total).toBe(report.issues.length);
  });
});
