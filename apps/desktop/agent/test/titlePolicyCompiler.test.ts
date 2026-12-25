import { describe, expect, it } from 'vitest';
import {
  createDefaultWritingRulesConfig,
  type WritingRulesConfig,
} from '@closure/shared-contracts';
import {
  compileChapterTitleDirective,
  isOverstuffedPossessivePlatter,
  validateChapterTitleCandidate,
} from '../src/writing-rules/titlePolicyCompiler';

describe('titlePolicyCompiler — 真网文起名四律、拼盘拦截与问号句放宽', () => {
  it('compileChapterTitleDirective 注入真网文起名四律并彻底移除强制器物/时间刻度硬令', () => {
    const cfg = createDefaultWritingRulesConfig();
    const directive = compileChapterTitleDirective(
      {
        ...cfg.chapterTitlePolicy,
        enabled: true,
        candidateCount: 3,
      },
      {
        recentTitles: ['转生猫娘'],
        includeCandidatesInstruction: true,
      },
    );

    expect(directive).toContain('真网文起名四律');
    expect(directive).toContain('单焦点一眼可读');
    expect(directive).toContain('罐头厂清晨的六百美元糖蜜账');
    expect(directive).toContain('半盏冷茶');
    expect(directive).toContain('允许真实网文高频活人标点');
    expect(directive).not.toContain('具象锚点：标题须包含具体器物、时间刻度');
    expect(directive).not.toContain('轮换名词短语、动宾冲突、时刻刻度');
    expect(directive).toContain('额外构思 2 个不同切入角度的备选章名（共 3 个候选）');
  });

  it('兼容 minChars: 2 / maxChars: 24 / requireConcreteAnchor: false 与 minimal_punch，放行短题与活人吐槽句', () => {
    const cfg = createDefaultWritingRulesConfig();
    const relaxedPolicy: WritingRulesConfig['chapterTitlePolicy'] = {
      ...cfg.chapterTitlePolicy,
      enabled: true,
      generalChecks: {
        ...cfg.chapterTitlePolicy.generalChecks,
        minChars: 2,
        maxChars: 24,
        requireConcreteAnchor: false,
      },
      defaultRule: {
        enabled: true,
        presetCardId: 'minimal_punch',
        exampleTitles: ['转生猫娘', '敲门'],
        antiCloneMode: 'diverse_hooks',
      },
    };

    expect(validateChapterTitleCandidate('转生猫娘', relaxedPolicy).passed).toBe(true);
    expect(validateChapterTitleCandidate('敲门', relaxedPolicy).passed).toBe(true);
    expect(
      validateChapterTitleCandidate('关于我重生成猫娘这档事，猫娘很不高兴为您服务', relaxedPolicy)
        .passed,
    ).toBe(true);
    expect(validateChapterTitleCandidate('开局被关，马上变猫干？！', relaxedPolicy).passed).toBe(
      true,
    );

    // 拦截过长四层偏正名词拼盘
    expect(isOverstuffedPossessivePlatter('罐头厂清晨的六百美元糖蜜账')).toBe(true);
    expect(isOverstuffedPossessivePlatter('你见过凌晨三点钟的江城大街吗？')).toBe(false);
    expect(isOverstuffedPossessivePlatter('濒临倒闭的恐怖屋')).toBe(false);

    const platter = validateChapterTitleCandidate('罐头厂清晨的六百美元糖蜜账', relaxedPolicy);
    expect(platter.passed).toBe(false);
    expect(platter.issues.map((i) => i.code)).toContain('OVERSTUFFED_POSSESSIVE_PLATTER');

    // 修复常见问号句误杀：窗口内已有 2 个问号句仍放行，第 4 个才提示切换句式
    const q3 = validateChapterTitleCandidate('他，想杀我？', relaxedPolicy, {
      recentTitles: ['假的？', '谁动了监控？'],
    });
    expect(q3.passed).toBe(true);

    const q4 = validateChapterTitleCandidate('这不对吧？！', relaxedPolicy, {
      recentTitles: ['假的？', '谁动了监控？', '他，想杀我？'],
    });
    expect(q4.passed).toBe(false);
    expect(q4.issues.map((i) => i.code)).toContain('ANTI_CLONE_STRUCTURE_REPEATED');

    // 拦截连撞「第N枚/把/颗」序数物件模板
    const ordinalClone = validateChapterTitleCandidate('第三颗纽扣', relaxedPolicy, {
      recentTitles: ['第二枚泥鞋印'],
    });
    expect(ordinalClone.passed).toBe(false);
    expect(ordinalClone.issues.map((i) => i.code)).toContain('ANTI_CLONE_STRUCTURE_REPEATED');
  });
});
