import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseSkillFile } from '../src/skill/loader';
import { checkMethodologyConsistency, PRODUCES_ROUTE_TABLE } from '../src/skill/methodology';
import {
  BUNDLED_SKILLS_ROOT,
  assertWebnovelOnlyCorpus,
  expectSeedFrontmatter,
  loadSeedSkill,
} from './methodology-seed-test-utils';

// ─────────────────────────────────────────────────────────────────────────────
// E9.2 9.2d W4（task 09-22-e9-2bcd D6）：desire-emotion-method 真种子机械对拍。
// mirror four-causes-seed.test.ts 形态：真 bundled 文件直读——frontmatter 契约（字段名精确/
// 单行/枚举）、produces 路由与 allowed-tools 对拍（D6 单键 character-design → 卡/弧双写工具）、
// 正文内容锚（铁律/候选策略/终章双工具汇编 shape/end_methodology）、网文语境抽查锚（零古典
// 文学例）+ 情绪语义词口径锚（原理零 VAD，提问只采语义情绪词——情绪旅程落 growth_curve 语义
// 字段，无数值坐标）。
// 跨文件同形面（根定位/古典词表/红线判据/frontmatter 断言器/loader 直读）走共享 helper
//（methodology-seed-test-utils.ts，CR-09-22-e9-2bcd-10）。
// 全链真机 dogfood（逼问质量/候选真不同）归 W5 人审台账，不在本文件辖域。
// ─────────────────────────────────────────────────────────────────────────────

const SEED_NAME = 'desire-emotion-method';
const SEED_ENTRY = path.join(BUNDLED_SKILLS_ROOT, SEED_NAME, 'SKILL.md');
const REFERENCE_ENTRY = path.join(
  BUNDLED_SKILLS_ROOT,
  SEED_NAME,
  'references',
  'principles-excerpt.md',
);

const SEED_FIELDS = {
  name: SEED_NAME,
  appliesTo: '角色设计/角色扁平诊断/弧规划/欲望驱动缺失',
  produces: 'character-design',
  allowedTools: ['asset_cards_update', 'growth_curve_update'],
  permission: undefined,
  descriptionAnchor: '角色欲望与情绪旅程',
};

describe('desire-emotion-method 真种子机械对拍（E9.2 9.2d W4）', () => {
  it('A1 真种子两件套在库：SKILL.md + references 原理节选（打包面完整）', () => {
    if (!existsSync(SEED_ENTRY)) {
      throw new Error(
        `bundled desire-emotion-method seed not found at "${SEED_ENTRY}" — bundled skills wiring is broken`,
      );
    }
    expect(existsSync(REFERENCE_ENTRY)).toBe(true);
  });

  it('A2 parseSkillFile 直读真文件：frontmatter 全字段契约（字段名精确/单行/枚举）', () => {
    const raw = readFileSync(SEED_ENTRY, 'utf-8');
    expectSeedFrontmatter(parseSkillFile(raw, SEED_ENTRY), SEED_FIELDS);
  });

  it('A3 loadSkillFromDir 真目录装载：方法论字段端到端存活', async () => {
    const skill = await loadSeedSkill(SEED_NAME);
    expect(skill.kind).toBe('methodology');
    expect(skill.appliesTo).toBe(SEED_FIELDS.appliesTo);
    expect(skill.produces).toBe(SEED_FIELDS.produces);
    expect(skill.allowedTools).toEqual(SEED_FIELDS.allowedTools);
  });

  it('A4 checkMethodologyConsistency 真种子通过 + 路由表 character-design 与 allowed-tools 对拍（D6 卡/弧双工具防漂移）', async () => {
    const skill = await loadSeedSkill(SEED_NAME);
    expect(checkMethodologyConsistency(skill)).toEqual([]);
    expect([...PRODUCES_ROUTE_TABLE['character-design']].sort()).toEqual(
      [...SEED_FIELDS.allowedTools].sort(),
    );
  });

  it('A5 正文内容锚：铁律五条 / 候选策略口令 / 五问骨架 / 终章卡+弧双工具汇编 shape / end_methodology 出口句', () => {
    const raw = readFileSync(SEED_ENTRY, 'utf-8');
    for (const anchor of [
      '一问一停',
      '经 ask_author 工具发出',
      '提问期不碰工具',
      '追问不超过两轮',
      '拒收套话',
      '已答内容自动带入',
      '候选策略：给作者的候选沿',
      '两三个真方向，别同义换皮',
      '九类欲望轴',
      'add_card',
      'add_curve',
      'desireAndBottomline',
      'start_state',
      'turning_points',
      'end_state',
      'update_card',
      '终章：汇编与落盘',
      'end_methodology',
      '禁止古典文学腔',
    ]) {
      expect(raw, `正文缺少锚：「${anchor}」`).toContain(anchor);
    }
  });

  it('A6 情绪语义词口径锚（D6）：零 VAD 数值坐标（大小写不敏感）——旅程落 growth_curve 语义词', () => {
    const skillRaw = readFileSync(SEED_ENTRY, 'utf-8');
    expect(
      skillRaw,
      'SKILL.md 不应出现 VAD 数值口径（原理零 VAD，情绪提问只采语义词）',
    ).not.toMatch(/vad/i);
    const referenceRaw = readFileSync(REFERENCE_ENTRY, 'utf-8');
    expect(referenceRaw, 'references 不应出现 VAD 数值口径').not.toMatch(/vad/i);
  });

  it('A7 网文语境抽查锚：违禁词仅允许出现在红线行（references 全文零命中）', () => {
    assertWebnovelOnlyCorpus(SEED_NAME);
  });
});
