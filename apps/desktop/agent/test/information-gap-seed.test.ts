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
// E9.2 9.2c W3（task 09-22-e9-2bcd D5/D8）：information-gap-method 真种子机械对拍。
// mirror four-causes-seed.test.ts 形态：真 bundled 文件直读——frontmatter 契约（字段名精确/
// 单行/枚举）、produces 路由与 allowed-tools 对拍（D5 扩键 info-release-design → 双写工具）、
// 正文内容锚（铁律/候选策略/终章汇编 shape/end_methodology）、网文语境抽查锚（零古典文学例）。
// 跨文件同形面（根定位/古典词表/红线判据/frontmatter 断言器/loader 直读）走共享 helper
//（methodology-seed-test-utils.ts，CR-09-22-e9-2bcd-10）。
// 全链真机 dogfood（逼问质量/候选真不同）归 W5 人审台账，不在本文件辖域。
// ─────────────────────────────────────────────────────────────────────────────

const SEED_NAME = 'information-gap-method';
const SEED_ENTRY = path.join(BUNDLED_SKILLS_ROOT, SEED_NAME, 'SKILL.md');
const REFERENCE_ENTRY = path.join(
  BUNDLED_SKILLS_ROOT,
  SEED_NAME,
  'references',
  'principles-excerpt.md',
);

const SEED_FIELDS = {
  name: SEED_NAME,
  appliesTo: '信息设计/悬念规划/伏笔布局/揭秘节奏诊断',
  produces: 'info-release-design',
  allowedTools: ['info_release_map_update', 'promise_ledger_update'],
  permission: undefined,
  descriptionAnchor: '信息差设计',
};

describe('information-gap-method 真种子机械对拍（E9.2 9.2c W3）', () => {
  it('A1 真种子两件套在库：SKILL.md + references 原理节选（打包面完整）', () => {
    if (!existsSync(SEED_ENTRY)) {
      throw new Error(
        `bundled information-gap-method seed not found at "${SEED_ENTRY}" — bundled skills wiring is broken`,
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

  it('A4 checkMethodologyConsistency 真种子通过 + 路由表 info-release-design 与 allowed-tools 对拍（D5 扩键防漂移）', async () => {
    const skill = await loadSeedSkill(SEED_NAME);
    expect(checkMethodologyConsistency(skill)).toEqual([]);
    expect([...PRODUCES_ROUTE_TABLE['info-release-design']].sort()).toEqual(
      [...SEED_FIELDS.allowedTools].sort(),
    );
  });

  it('A5 正文内容锚：铁律五条 / 候选策略口令 / 五问骨架 / 终章双工具汇编 shape / end_methodology 出口句', () => {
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
      '认知盘点',
      '伏笔埋点',
      'add_entry',
      'add_promise',
      'info_release_map_update',
      'promise_ledger_update',
      '终章：汇编与落盘',
      'end_methodology',
      '禁止古典文学腔',
    ]) {
      expect(raw, `正文缺少锚：「${anchor}」`).toContain(anchor);
    }
  });

  it('A6 网文语境抽查锚：违禁词仅允许出现在红线行（references 全文零命中）', () => {
    assertWebnovelOnlyCorpus(SEED_NAME);
  });
});
