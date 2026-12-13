import type { CraftCardCategory } from './closure-craft-card';

// Craft-type taxonomy vocabulary - 网文 craft 参考库 9 类策展词表 + 与手艺卡 13 类双向映射。
// Story 2.1（epics.md Story 2-1 / FR-344）+ Wave 10.1A（拼写修复 + 双向类目打通）：
// 全局 craft KB 的 craft_type 分类词表，作 query_craft 工具描述 / UI 补全 / 查询建议的先验注入（非封闭枚举）。
//
// 范式判据 (ADR-3 / .trellis/spec/core/creative-vs-mechanical.md)：craft_type 是
// 结构型分类标签（检索过滤域），但穷举归 LLM/用户（写作分类判断 = 语义）。
// - schema 收任意 string（closureCraftQuerySchema.craft_type: z.string().optional()）；
// - 词表是确定性数据（类比 PATTERN_SEEDS / narrative-enums），零 LLM、零主观阈值；
// - 词表是「先验提示非门禁」，用户 frontmatter 直接写新 craft_type 即自建新类，零 migration。

// ── craft_type 9 类 + 兜底（open string 词表先验非封闭枚举）──
// value = frontmatter craft_type 值（拼音 slug，稳定可过滤）；gloss = 中文注解。
export const CRAFT_TYPE_VOCAB = [
  { value: 'shuangdian', gloss: '爽点：3 层满足感机制（即时/累积/终极），先抑后扬等情绪回报模式' },
  {
    value: 'jinshouzhi',
    gloss: '金手指：主角核心外挂/特权体系（7 类 8 字段：来源/限制/代价/成长/系统表落地）',
  },
  {
    value: 'playbook',
    gloss:
      '题材 playbook：20 篇分题材与流派实战手册（双轨分级 + jwynia 11 元素 + 8 病态规避 + Wave 7–9B 工程落地）',
  },
  {
    value: 'qiaoduan',
    gloss: '桥段：可复用情节单元（Polti 36 + YY 103 + narrative_function 8 + Swain 6 拍）',
  },
  {
    value: 'jiezou',
    gloss: '节奏：章节与卷级节奏范式（黄金 300 字 + 25 套题材节奏标尺 + 6 钩子）',
  },
  { value: 'liliang', gloss: '力量体系：修炼/科技/血脉/契约等力量进阶与等价代价模型' },
  {
    value: 'pattern',
    gloss:
      '10 套结构 pattern：6 经典 + 4 Wave 8 网文五族多线叙事结构骨架（含空间梯次，与 scene_graph 结构种子互补）',
  },
  {
    value: 'character',
    gloss:
      '角色设计(OC)：人设 craft（S/A/B/C 分级/原型/弧模式/声线/欲望向量/npcAutonomy/OOC 规避）',
  },
  {
    value: 'kaogu',
    gloss: '考据（真实细节/史料——查证过的现实世界或原作事实，必带 sourceUrl 出处）',
  },
  { value: 'uncategorized', gloss: '兜底：无法归入上述 9 类的 craft 文档' },
] as const;

export type CanonicalCraftDocType = (typeof CRAFT_TYPE_VOCAB)[number]['value'];

const CANONICAL_CRAFT_DOC_TYPE_SET: ReadonlySet<string> = new Set(
  CRAFT_TYPE_VOCAB.map((entry) => entry.value),
);

/**
 * 历史与子目录/拆书兼容别名映射：
 * - `jinzhishao`：历史拼音错字 → 规整为 `jinshouzhi`；
 * - `spatial_ladder`：Wave 8B.2 `decon/p4Craft.ts` 空间梯次拆书产物 → 规整为 `pattern`（结构骨架）；
 * - `payoff` / `pacing` / `scene`：Wave 7 内置目录名与英文简称 → 规整至对应中文拼音规范类目。
 */
export const LEGACY_CRAFT_DOC_TYPE_ALIASES: Readonly<Record<string, CanonicalCraftDocType>> =
  Object.freeze({
    jinzhishao: 'jinshouzhi',
    spatial_ladder: 'pattern',
    payoff: 'shuangdian',
    pacing: 'jiezou',
    scene: 'qiaoduan',
  });

/**
 * 规整文档级 `craft_type`：
 * - 空串返回 `'uncategorized'`；
 * - 命中历史兼容别名（如 `'jinzhishao'` → `'jinshouzhi'`、`'spatial_ladder'` → `'pattern'`）返回规范值；
 * - 命中 9 类规范词表返回小写规范值；
 * - 词表外用户自建开放类目去首尾空白原样保留（维护 open-string 先验非门禁原则）。
 */
export function normalizeCraftDocType(rawType: string | null | undefined): string {
  if (typeof rawType !== 'string') return 'uncategorized';
  const trimmed = rawType.trim();
  if (!trimmed) return 'uncategorized';
  const lower = trimmed.toLowerCase();
  if (lower in LEGACY_CRAFT_DOC_TYPE_ALIASES) {
    return LEGACY_CRAFT_DOC_TYPE_ALIASES[lower]!;
  }
  if (CANONICAL_CRAFT_DOC_TYPE_SET.has(lower)) {
    return lower;
  }
  return trimmed;
}

export function isKnownCraftDocType(
  rawType: string | null | undefined,
): rawType is CanonicalCraftDocType {
  const normalized = normalizeCraftDocType(rawType);
  return CANONICAL_CRAFT_DOC_TYPE_SET.has(normalized);
}

/**
 * 文档级 9 类（+ `uncategorized`）→ 手艺卡封闭 13 类（`closure-craft-card.ts`）正式映射表。
 * 供混合检索、前端跨维度筛选与拆书蒸馏入库时打通「doc 级 craft_type」与「card 级 category」。
 */
export const CRAFT_DOC_TO_CARD_CATEGORY_MAP: Readonly<
  Record<CanonicalCraftDocType, readonly CraftCardCategory[]>
> = Object.freeze({
  shuangdian: Object.freeze(['manzu', 'qingxu', 'zaogeng'] as const),
  jinshouzhi: Object.freeze(['shijieguan', 'manzu', 'xinxicha'] as const),
  playbook: Object.freeze(['huoke', 'jiegou', 'qidaigan', 'manzu'] as const),
  qiaoduan: Object.freeze(['qiaoduan', 'qingxu', 'xinxicha'] as const),
  jiezou: Object.freeze(['qidaigan', 'jiegoudafa', 'fubi'] as const),
  liliang: Object.freeze(['shijieguan', 'jiegou'] as const),
  pattern: Object.freeze(['jiegou', 'jiegoudafa', 'fubi', 'shijieguan'] as const),
  character: Object.freeze(['renshe', 'qingxu', 'xinxicha'] as const),
  kaogu: Object.freeze(['sucai', 'shijieguan'] as const),
  uncategorized: Object.freeze(['sucai'] as const),
});

/**
 * 手艺卡封闭 13 类（`closure-craft-card.ts`）→ 文档级规范 `craft_type` 反向映射表。
 * 保证 13 类全覆盖且与 `CRAFT_DOC_TO_CARD_CATEGORY_MAP` 语义一致。
 */
export const CRAFT_CARD_TO_DOC_TYPE_MAP: Readonly<
  Record<CraftCardCategory, readonly CanonicalCraftDocType[]>
> = Object.freeze({
  qingxu: Object.freeze(['shuangdian', 'qiaoduan', 'character'] as const),
  xinxicha: Object.freeze(['qiaoduan', 'character', 'jinshouzhi'] as const),
  fubi: Object.freeze(['jiezou', 'pattern'] as const),
  qiaoduan: Object.freeze(['qiaoduan'] as const),
  jiegou: Object.freeze(['pattern', 'playbook', 'liliang'] as const),
  huoke: Object.freeze(['playbook', 'jiezou'] as const),
  qidaigan: Object.freeze(['jiezou', 'playbook'] as const),
  jiegoudafa: Object.freeze(['pattern', 'jiezou'] as const),
  zaogeng: Object.freeze(['shuangdian', 'qiaoduan'] as const),
  shijieguan: Object.freeze(['liliang', 'jinshouzhi', 'pattern', 'kaogu'] as const),
  manzu: Object.freeze(['shuangdian', 'jinshouzhi', 'playbook'] as const),
  renshe: Object.freeze(['character'] as const),
  sucai: Object.freeze(['kaogu', 'uncategorized'] as const),
});

/**
 * 按文档级 `craft_type`（自动兼容 `jinzhishao` / `spatial_ladder` 等别名）查询对应的手艺卡封闭类目列表。
 */
export function getCraftCardCategoriesForDocType(
  docType: string | null | undefined,
): readonly CraftCardCategory[] {
  const normalized = normalizeCraftDocType(docType);
  if (normalized in CRAFT_DOC_TO_CARD_CATEGORY_MAP) {
    return CRAFT_DOC_TO_CARD_CATEGORY_MAP[normalized as CanonicalCraftDocType];
  }
  return CRAFT_DOC_TO_CARD_CATEGORY_MAP.uncategorized;
}

/**
 * 按手艺卡封闭大类 `CraftCardCategory` 反查关联的文档级 `craft_type` 列表。
 */
export function getCraftDocTypesForCardCategory(
  category: CraftCardCategory,
): readonly CanonicalCraftDocType[] {
  return CRAFT_CARD_TO_DOC_TYPE_MAP[category];
}

/**
 * 把 craft_type 词表格式化成 prompt 注入文本（纯函数，mirror
 * narrative-enums.formatNarrativeEnumGuide）。query_craft 工具描述 + 未来 UI 补全
 * 消费。确定性字符串格式化，零 LLM、零主观阈值。词表是先验提示非门禁--用户可
 * 在 frontmatter 写词表外的 craft_type 自建新类（schema 收任意 string）。
 */
export function formatCraftTypeVocab(): string {
  const entries = CRAFT_TYPE_VOCAB.map((e) => `${e.value}：${e.gloss}`).join('\n');
  return ['【craft_type 词表（先验，可超出--按词表值起步，也可自造更精确的值）】', entries].join(
    '\n',
  );
}
