import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect } from 'vitest';
import { parseSkillFile } from '../src/skill/loader';
import { loadSkillFromDir } from '../src/skill/loadSkillFromDir';
import type { NormalizedSkill } from '../src/skill/types';

// ─────────────────────────────────────────────────────────────────────────────
// 三条方法论 seed 测试共享 helper（CR-09-22-e9-2bcd-10：三 seed 测试 ~90% 同形 → 消复制）。
// 提供：bundled 根定位（cwd 免疫）/ 古典违禁词表（CR-09-22-e9-2bcd-8 扩词后）+ 红线行判据 /
// frontmatter 全字段断言器 / loadSkillFromDir 直读 helper / 网文语境抽查。
// seed 特有面（description 锚、正文内容锚、produces 路由对拍、VAD 口径）仍归各 seed 文件——
// 只收编跨文件逐字同形的部分。本文件无 .test. 后缀，不被 vitest 收集。
// ─────────────────────────────────────────────────────────────────────────────

/** 跨包真文件定位（cwd 免疫）：mirror six-step-seed.integration.test.ts 的 fileURLToPath 先例。 */
export const BUNDLED_SKILLS_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../client/shell/resources/skills',
);

/**
 * 网文语境硬红线（memory feedback-webnovel-framing-no-classical）：古典文学例与类比腔零容忍。
 * CR-09-22-e9-2bcd-8 扩词：六大古典名著/笔记/话本补入（封神演义/聊斋志异/儒林外史/镜花缘/拍案惊奇）。
 */
export const CLASSICAL_MARKERS = [
  '西游记',
  '红楼梦',
  '三国演义',
  '水浒传',
  '金圣叹',
  '亚里士多德',
  '质料因',
  '封神演义',
  '聊斋志异',
  '儒林外史',
  '镜花缘',
  '拍案惊奇',
] as const;

/**
 * 红线行豁免判据（CR-09-22-e9-2bcd-8）：SKILL.md 的纪律红线行自身点名违禁样式——
 * 含违禁词的行必须同时含「禁止古典文学腔」（比旧判据「一律不用」更精确：豁免只属于红线行本体，
 * 任何其他行借「一律不用」字样不再获豁免）；references 无红线行，全文零命中。
 */
export const REDLINE_MARKER = '禁止古典文学腔';

/** seed skill frontmatter 契约（断言器入参形状——各 seed 的 SEED_FIELDS 即此形状）。 */
export interface SeedFrontmatter {
  name: string;
  appliesTo: string;
  produces: string;
  allowedTools: string[];
  permission?: 'readonly' | 'suggest' | 'auto';
  /** description 应包含的锚串。 */
  descriptionAnchor: string;
}

/** parseSkillFile 直读产物的 frontmatter 全字段断言（字段名精确/单行/枚举/描述锚）。 */
export function expectSeedFrontmatter(
  parsed: ReturnType<typeof parseSkillFile>,
  fields: SeedFrontmatter,
): void {
  expect(parsed?.name).toBe(fields.name);
  expect(parsed?.kind).toBe('methodology');
  expect(parsed?.appliesTo).toBe(fields.appliesTo);
  expect(parsed?.produces).toBe(fields.produces);
  expect(parsed?.allowedTools).toEqual(fields.allowedTools);
  expect(parsed?.permission).toBe(fields.permission);
  expect(parsed?.description).toContain(fields.descriptionAnchor);
}

/** loadSkillFromDir 直读真 bundled 目录：装载成功断言收拢，返回 skill 供后续对拍。 */
export async function loadSeedSkill(skillName: string): Promise<NormalizedSkill> {
  const outcome = await loadSkillFromDir(path.join(BUNDLED_SKILLS_ROOT, skillName), 'bundled');
  expect(outcome.kind).toBe('loaded');
  if (outcome.kind !== 'loaded') throw new Error(`seed ${skillName} failed to load`);
  return outcome.skill;
}

/**
 * 网文语境抽查（CR-09-22-e9-2bcd-8 判据）：SKILL.md 违禁词仅允许出现在红线行
 *（含「禁止古典文学腔」的行）；references/ 目录全文零命中。
 */
export function assertWebnovelOnlyCorpus(skillName: string): void {
  const seedDir = path.join(BUNDLED_SKILLS_ROOT, skillName);
  const skillRaw = readFileSync(path.join(seedDir, 'SKILL.md'), 'utf-8');
  for (const line of skillRaw.split('\n')) {
    const hit = CLASSICAL_MARKERS.find((marker) => line.includes(marker));
    if (hit !== undefined) {
      expect(line, `违禁词「${hit}」只允许出现在纪律红线行`).toContain(REDLINE_MARKER);
    }
  }
  const referencesDir = path.join(seedDir, 'references');
  if (existsSync(referencesDir)) {
    for (const entry of readdirSync(referencesDir)) {
      const raw = readFileSync(path.join(referencesDir, entry), 'utf-8');
      for (const marker of CLASSICAL_MARKERS) {
        expect(raw, `references/${entry} 违禁词「${marker}」`).not.toContain(marker);
      }
    }
  }
}
