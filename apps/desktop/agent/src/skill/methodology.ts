import type { NormalizedSkill } from './types';

/** produces 词表（9.2 框架 design §2.2 四键 + 9.2b-d D5 info-release-design + 防写崩 world-guardrails + Wave 10.1B 角色群像 character-ensemble & 自定义系统表 world-system-tables；扩词表 = 加条目 + 路由表同步）。 */
export const METHODOLOGY_PRODUCES_VOCABULARY = [
  'scene-design',
  'character-design',
  'character-ensemble',
  'story-premise',
  'arc-design',
  'info-release-design',
  'world-guardrails',
  'world-system-tables',
] as const;

export type MethodologyProduces = (typeof METHODOLOGY_PRODUCES_VOCABULARY)[number];

/**
 * produces → 落地写工具路由表。校验用：kind: methodology 且 produces 在词表内时，
 * skill 的 allowedTools 必须至少声明一个路由表工具，否则终章草案没有合法落地面。
 */
export const PRODUCES_ROUTE_TABLE: Record<MethodologyProduces, readonly string[]> = {
  'scene-design': ['scene_graph_update', 'creative_brief_update'],
  // 9.2d D6：卡/弧分工——欲望 static 归角色卡、演变/转折/终点归成长弧，一条方法论终章两次汇编。
  'character-design': ['asset_cards_update', 'growth_curve_update'],
  'character-ensemble': ['asset_cards_update', 'growth_curve_update', 'relationship_graph_update'],
  'story-premise': ['creative_brief_update'],
  'arc-design': ['growth_curve_update'],
  // 9.2c D5：意图轨归信息释放图、伏笔承诺归读者债账本（CognitionGraph 是正文派生的只读实际轨，无写工具）。
  'info-release-design': ['info_release_map_update', 'promise_ledger_update'],
  // 防写崩与长程连载护栏：流派契约/世界底线归 genre_contract_update，马甲双层锚点/金手指封禁弧/NPC 独立动机归 asset_cards_update。
  'world-guardrails': ['genre_contract_update', 'asset_cards_update'],
  // Wave 10.1B：世界自定义系统表架构方法论（world-system-architect）——建表归 world_table_define、原子算账/升版归 world_table_mutate、关联角色/设定卡按需归 asset_cards_update。
  'world-system-tables': ['world_table_define', 'world_table_mutate', 'asset_cards_update'],
};

/** 词表外自由值的长度上限——produces 应是短标识（场景设计这类），超长多半是把描述误写进了 produces。 */
const MAX_FREE_FORM_PRODUCES_LENGTH = 64;

/** 装配期一致性问题的机器可读描述（reason 面向 skill 作者，中文说人话）。 */
export interface MethodologyConsistencyIssue {
  skill: string;
  reason: string;
}

/**
 * 纯校验函数（无 fs、无日志——日志留痕由调用方做）：kind: methodology 的 skill 装配期一致性。
 * 通过返回空数组。非 methodology skill 恒通过（kind 是方法论专用标记，其余 skill 不归本检查管）。
 *
 * 检查项：
 * 1. allowed-tools 非空恒查（CR-5）——无论 produces 词表内外，方法论终章必有落地一步，
 *    空/缺白名单 = 草案无处落盘，这一条独立于 produces 声明成立。
 * 2. produces 非空——没有目标声明的「方法论」无从路由落地。
 * 3. 词表外自由值长度合理——超长视为误用（描述该进 description/appliesTo）。
 * 4. produces 命中词表（大小写不敏感，CR-5）时，allowedTools 与路由表相交非空——声明了
 *    目标但没带对应写工具，终章草案落不了盘（allowedTools 白名单是 skill 车道唯一的机械纪律面）。
 * 5. 相交非空但未覆盖全部路由写工具（CR-09-22-e9-2bcd-7 部分覆盖漏检）——多工具路由只带一件
 *    时终章只能落一半产物（如 character-design 只带卡件 → 弧腿被写门拦），装配期补 issue 可见。
 */
export function checkMethodologyConsistency(skill: NormalizedSkill): MethodologyConsistencyIssue[] {
  if (skill.kind !== 'methodology') return [];
  const issues: MethodologyConsistencyIssue[] = [];

  const allowedTools = skill.allowedTools ?? [];
  if (allowedTools.length === 0) {
    issues.push({
      skill: skill.name,
      reason:
        'allowed-tools 缺失——方法论终章需要至少一件写工具把草案落盘（frontmatter 写 allowed-tools: [工具名]）',
    });
  }

  const produces = skill.produces?.trim();
  if (!produces) {
    issues.push({
      skill: skill.name,
      reason: 'produces 缺失——方法论需要声明目标 creative-element 才能落地',
    });
    return issues;
  }

  const matched = (METHODOLOGY_PRODUCES_VOCABULARY as readonly string[]).find(
    (entry) => entry.toLowerCase() === produces.toLowerCase(),
  );
  const routedTools = matched ? PRODUCES_ROUTE_TABLE[matched as MethodologyProduces] : undefined;

  if (!routedTools) {
    if (produces.length > MAX_FREE_FORM_PRODUCES_LENGTH) {
      issues.push({
        skill: skill.name,
        reason: `produces 自由值超过 ${MAX_FREE_FORM_PRODUCES_LENGTH} 字符——场景描述应写进 appliesTo，produces 保持短标识`,
      });
    }
    return issues;
  }

  // allowedTools 已空时上面恒查已报，相交空是同一根因，不重复报。
  if (allowedTools.length > 0) {
    const overlap = allowedTools.filter((tool) => routedTools.includes(tool));
    if (overlap.length === 0) {
      issues.push({
        skill: skill.name,
        reason: `allowedTools 与 produces「${produces}」的路由写工具（${routedTools.join(' / ')}）无交集——终章草案将无处落盘`,
      });
    } else if (overlap.length < routedTools.length) {
      const missing = routedTools.filter((tool) => !allowedTools.includes(tool));
      issues.push({
        skill: skill.name,
        reason: `allowedTools 未覆盖 produces「${produces}」的全部路由写工具（缺 ${missing.join(' / ')}）——终章将缺一半产物，frontmatter 的 allowed-tools 补齐（${routedTools.join(' / ')}）`,
      });
    }
  }
  return issues;
}
