import { z } from 'zod';
import { collectionNames } from '../atlas';
import { craftCardCategorySchema } from './closure-craft-card';
import { deconCanonDomainSchema } from './closure-decon';
import { deconReportAliasSchema } from './read-tools';
export { queryPromiseRequestSchema } from './grounded-beat';

/**
 * Wave 6 统一只读检索门面（6 大聚合工具）：
 * 1. recall_story   — 搜全书历史片段/人物卡/关系/记忆（可 expand 残片或配合 read_chapters 回读全文）
 * 2. read_chapters  — 回翻章节清单、章节摘要、完整正文（支持可选字符分段）
 * 3. inspect_world  — 查世界切片/状态/快照/引用/人物认知/信息释放计划/涟漪影响（支持多角色 bundle）
 * 4. inspect_plot   — 查大纲/多线场景图/伏笔账/弧线与弧审/三曲线/反馈账本
 * 5. inspect_atlas  — 查地图能力/空间布局/场景回读/路线耗时/拓扑校验
 * 6. search_craft   — 查手艺卡/写作技法术语/同人正史拆解三路对照
 *
 * 所有 schema 顶层均为纯 `z.object(...)`（无顶层 discriminatedUnion/transform/refine），
 * 确保 Draft-7 JSON Schema（type:'object'）与网关 `projectZodShape` 100% 兼容。
 */

export const UNIFIED_RETRIEVAL_TOOL_IDS = [
  'recall_story',
  'read_chapters',
  'inspect_world',
  'inspect_plot',
  'inspect_atlas',
  'search_craft',
] as const;

export type UnifiedRetrievalToolId = (typeof UNIFIED_RETRIEVAL_TOOL_IDS)[number];

/**
 * Wave 6B 单一真源：全仓核心只读工具集合（六大统一门面 + 自定义世界表 + 卡片结构 + 文档解析 + 视觉分析）。
 * 供 Planner / Writer / Director / Council / Multi-Review / Arc-Audit / Researcher 等专职子代理统一复用，
 * 杜绝各节点手写过时白名单或遗漏 0.5.0 新只读工具。
 */
export const ALL_CORE_READONLY_TOOL_IDS = [
  ...UNIFIED_RETRIEVAL_TOOL_IDS,
  'query_world_tables',
  'card_schema_read',
  'parse_document',
  'analyze_image',
] as const;

/**
 * Wave 6B 单一真源：全仓联网与深度考据只读工具集合。
 * 供 Leader（含激活任意方法论 Skill 时）、Researcher、Search-Boost 并行研究等场景统一放开。
 */
export const ALL_WEB_RESEARCH_READONLY_TOOL_IDS = [
  'web_search',
  'wiki_search',
  'wiki_read',
  'web_fetch',
  'render_page',
  'parse_document',
  'analyze_image',
  'promote_research_cache',
] as const;

/**
 * Wave 6 已被六大统一只读检索门面取代的旧版零散只读工具集合。
 * 这些底层工具仅保留用于壳层/门面内部委托与子代理兼容，严禁暴露在主对话（Leader）
 * 的讨论态或执行态顶层工具面（除非 activeSkillAllowedTools 显式白名单要求）。
 */
export const LEGACY_SCATTERED_READ_TOOL_IDS = [
  // Superseded by recall_story
  'query_story',
  'query_relations',
  'catalog_entries',
  'get_entry',
  'query_mentions',
  'memory_query',
  // Superseded by read_chapters
  'chapter_list',
  'chapter_read',
  'query_chapter_summary',
  // Superseded by inspect_world
  'query_world_state',
  'query_world_slice',
  'build_world_snapshot',
  'find_world_refs',
  'query_cognition',
  'query_cognition_graph',
  'info_release_map_read',
  'diagnose_impacts',
  // Superseded by inspect_plot
  'outline_read',
  'scene_graph_read',
  'query_promise',
  'query_arc',
  'query_arc_summary',
  'emotion_curve_read',
  'growth_curve_read',
  'pacing_curve_read',
  'feedback_ledger_read',
  'project_meta',
  // Superseded by inspect_atlas
  'atlas_capabilities',
  'atlas_read',
  'atlas_scene_readback',
  'atlas_route',
  'atlas_check',
  // Superseded by search_craft
  'query_craft',
  'craft_terms_read',
  'decon_canon_read',
  // Raw filesystem reads superseded on primary Leader face by recall_story(materials)/read_chapters/inspect_world(writing_rules)
  'read_file',
  'list_files',
  'search',
] as const;

export type LegacyScatteredReadToolId = (typeof LEGACY_SCATTERED_READ_TOOL_IDS)[number];

const LEGACY_SCATTERED_READ_TOOL_SET: ReadonlySet<string> = new Set(LEGACY_SCATTERED_READ_TOOL_IDS);

export function isLegacyScatteredReadTool(toolId: string): boolean {
  return LEGACY_SCATTERED_READ_TOOL_SET.has(toolId);
}

/** Normalize a chapter ID parameter by trimming whitespace and stripping an optional trailing `.md` suffix. */
export function normalizeChapterIdParam(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  return trimmed.replace(/\.md$/i, '');
}

/**
 * Format a chapter ID into a clean human-readable chapter label without duplicating `第...章`.
 * - `ch-0003` -> `第 3 章`
 * - `第02章` / `第 2 章` -> `第02章` / `第 2 章` (no duplicate `第 第02章 章`)
 * - other custom stems -> stem as-is
 */
export function formatChapterDisplayLabel(chapterId: string): string {
  const clean = normalizeChapterIdParam(chapterId);
  if (!clean) return clean;
  const chMatch = /^ch-(\d+)$/i.exec(clean);
  if (chMatch) return `第 ${Number(chMatch[1])} 章`;
  if (/^第\s*.+?\s*[章回节卷话幕集]$/.test(clean)) return clean;
  if (/^\d+$/.test(clean)) return `第 ${Number(clean)} 章`;
  return clean;
}

const PROTOCOL_PLACEHOLDER_TAG_RE = /<\/?tool_call_placeholder\s*\/?>/gi;
const PROTOCOL_PLACEHOLDER_NAME = 'tool_call_placeholder';

/**
 * Check whether `tail` (starting at the last `<`) is a partial prefix of a `<tool_call_placeholder>`,
 * `</tool_call_placeholder>`, `<tool_call_placeholder/>`, or `<tool_call_placeholder />` tag.
 */
function isPartialProtocolPlaceholderPrefix(tail: string): boolean {
  const lower = tail.toLowerCase();
  if (!lower.startsWith('<') || lower.length > 40) return false;
  let idx = 1;
  const isClosing = lower[idx] === '/';
  if (isClosing) idx += 1;
  const rest = lower.slice(idx);
  if (rest.length <= PROTOCOL_PLACEHOLDER_NAME.length) {
    return PROTOCOL_PLACEHOLDER_NAME.startsWith(rest);
  }
  if (!rest.startsWith(PROTOCOL_PLACEHOLDER_NAME)) return false;
  const afterName = rest.slice(PROTOCOL_PLACEHOLDER_NAME.length);
  return isClosing ? /^\s*$/.test(afterName) : /^\s*\/?$/.test(afterName);
}

/**
 * Strip leaked model/CLI internal `<tool_call_placeholder>` protocol tags from user-visible text
 * without touching legitimate story angle-bracket markup (e.g. `<系统提示>...</系统提示>`).
 */
export function stripProtocolPlaceholderTags(text: string): string {
  if (!text || !PROTOCOL_PLACEHOLDER_TAG_RE.test(text)) {
    PROTOCOL_PLACEHOLDER_TAG_RE.lastIndex = 0;
    return text;
  }
  PROTOCOL_PLACEHOLDER_TAG_RE.lastIndex = 0;
  return text
    .replace(PROTOCOL_PLACEHOLDER_TAG_RE, '')
    .replace(/\n{3,}/g, '\n\n')
    .trimEnd();
}

/**
 * Streaming chunk sanitizer for `<tool_call_placeholder>` / `</tool_call_placeholder>` /
 * `<tool_call_placeholder />` tags split across arbitrary SSE/CLI deltas.
 * Holds only genuine partial tag prefixes in `nextBuffer`; callers should flush any
 * remaining `pendingBuffer` via `stripProtocolPlaceholderTags` on stream end/abort so
 * benign fragments like `<t` are never dropped.
 */
export function sanitizeProtocolPlaceholderChunk(
  pendingBuffer: string,
  incoming: string,
): { emit: string; nextBuffer: string } {
  const combined = (pendingBuffer + incoming).replace(PROTOCOL_PLACEHOLDER_TAG_RE, '');
  PROTOCOL_PLACEHOLDER_TAG_RE.lastIndex = 0;
  const lastLt = combined.lastIndexOf('<');
  if (lastLt >= 0) {
    const tail = combined.slice(lastLt);
    if (isPartialProtocolPlaceholderPrefix(tail)) {
      return { emit: combined.slice(0, lastLt), nextBuffer: tail };
    }
  }
  return { emit: combined, nextBuffer: '' };
}

const primitiveParamValueSchema = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.null(),
  z.array(z.union([z.string(), z.number(), z.boolean()])),
]);

const optionalParamsBagSchema = z
  .record(z.string(), primitiveParamValueSchema)
  .optional()
  .describe('可选底层透传补充参数键值对。');

const optionalRangeReadFields = {
  head: z.number().int().positive().optional().describe('可选范围读：仅返回前 N 个字符。'),
  tail: z.number().int().positive().optional().describe('可选范围读：仅返回末尾 N 个字符。'),
  headChars: z
    .number()
    .int()
    .positive()
    .optional()
    .describe('可选范围读：仅返回前 N 个字符（head 别名）。'),
  tailChars: z
    .number()
    .int()
    .positive()
    .optional()
    .describe('可选范围读：仅返回末尾 N 个字符（tail 别名）。'),
  headLines: z.number().int().positive().optional().describe('可选范围读：仅返回前 N 行。'),
  tailLines: z.number().int().positive().optional().describe('可选范围读：仅返回末尾 N 行。'),
};

// ── 1. recall_story ──────────────────────────────────────────────────────────

export const RECALL_STORY_MODES = [
  'search',
  'expand',
  'catalog',
  'entry',
  'entries',
  'relations',
  'relationship_graph',
  'mentions',
  'memory',
  'materials',
  'chapter_archive',
  'sessions',
] as const;

export const recallStoryModeSchema = z.enum(RECALL_STORY_MODES);

export const recallStoryEvidenceHandleSchema = z.object({
  version: z.literal(1),
  projectId: z.string().min(1),
  workId: z.string().min(1),
  sourceKind: z.literal('chapter'),
  sourceId: z.string().min(1),
  entryId: z.string().min(1),
  sourceRevision: z.string().min(1),
  contextSha256: z.string().min(1),
  presentationOrderSha256: z.string().min(1),
  charStart: z.number().int().nonnegative(),
  charEnd: z.number().int().nonnegative(),
  spanSha256: z.string().min(1),
});

export const recallStoryInputSchema = z.object({
  mode: recallStoryModeSchema
    .default('search')
    .describe(
      '检索模式：search（透明合并检索全书历史片段/设定卡/设定文稿/章摘要/项目与全局材料/research/references/本项目考据缓存池）| expand（凭证据句柄展开正文上下文片段）| catalog（翻实体目录清单）| entry（读单条设定完整档案）| entries（按 ID 列表或类型批量读取多张设定卡完整正文）| relations（从单张设定卡出发沿关系网查找关联条目）| relationship_graph（直读全书人物关系图谱）| mentions（查人物出场与提及统计）| memory（查故事记忆笔记）| materials（列出、检索或分页读取项目材料、全局材料、research/references 与本项目考据缓存池；PDF/DOCX/EPUB 自动优先读派生 Markdown）| chapter_archive（分页读取指定集/章的章前研究档案）| sessions（跨同项目历史会话列出/检索/批量接续读取）。命中片段可 expand 或配合 read_chapters(full_text) 回读全文。',
    ),
  query: z
    .string()
    .optional()
    .describe(
      'search / memory / materials / sessions 模式查询词（搜人物卡、正文片段、设定、记忆、材料与历史会话对话关键词）。',
    ),
  k: z.number().int().min(1).max(50).optional().describe('search 返回条数上限（1..50，默认 10）。'),
  entryType: z
    .string()
    .optional()
    .describe('search / catalog / entries 条目类型过滤（character/location/rule 等）。'),
  status: z
    .string()
    .optional()
    .describe('search / catalog / entries 状态过滤（draft/active/deprecated/locked）。'),
  visibility: z.string().optional().describe('search / catalog / entries / relations 可见性过滤。'),
  evidenceHandle: recallStoryEvidenceHandleSchema
    .optional()
    .describe('expand 模式必需：上一轮 search 命中返回的证据句柄。'),
  totalTokens: z
    .number()
    .int()
    .min(128)
    .max(32768)
    .optional()
    .describe('search / expand / relations 内容长度预算上限。'),
  outputReserve: z.number().int().min(0).max(16384).optional().describe('预留输出长度预算。'),
  entryId: z
    .string()
    .min(1)
    .optional()
    .describe('entry / relations / mentions 模式的实体条目 ID。'),
  entryIds: z
    .array(z.string().min(1))
    .max(50)
    .optional()
    .describe(
      'entries 模式批量指定要读取正文的设定卡 ID 列表；省略时按 entryType/status/limit 批量读取。',
    ),
  materialPath: z
    .string()
    .min(1)
    .optional()
    .describe(
      'materials 模式可选参考资料相对路径（位于 research/、materials/ 或 references/ 下，亦支持传考据缓存池 cacheKey 如 wiki:... / url:...）；省略时列出全部可读项目/全局材料与考据缓存池，提供路径时自动优先读派生 Markdown 并支持分页续读。',
    ),
  focus: z
    .string()
    .min(1)
    .optional()
    .describe('materials 模式读取单篇资料或缓存正文时的可选聚焦关键词（定向提取相关段落）。'),
  offsetChar: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe('materials / chapter_archive 可选分段起始字符偏移（默认 0）。'),
  limitChar: z
    .number()
    .int()
    .positive()
    .optional()
    .describe('materials / chapter_archive 可选单次返回字符数上限（默认 64000，支持大窗续读）。'),
  depth: z
    .number()
    .int()
    .min(1)
    .max(5)
    .optional()
    .describe('relations 模式图遍历深度（1..5，默认 2）。'),
  budget: z
    .number()
    .int()
    .min(1)
    .max(100)
    .optional()
    .describe('relations 模式返回条目上限（1..100，默认 20）。'),
  relationType: z
    .string()
    .optional()
    .describe('relations / relationship_graph 模式关系类型过滤（alliance/rivalry/mentor 等）。'),
  episodeId: z
    .string()
    .min(1)
    .optional()
    .describe(
      'mentions 模式按章/集 ID 查询当章人物名册，或 chapter_archive 模式指定读取哪一集的章前研究档案。',
    ),
  presence: z
    .enum(['present', 'mentioned'])
    .optional()
    .describe('mentions 模式出场层级过滤（present=正式登场 / mentioned=仅提及）。'),
  mentionsView: z
    .enum(['ledger', 'gap_stats', 'signals'])
    .optional()
    .describe('mentions 返回视图（ledger=明细 / gap_stats=隔章遗忘统计 / signals=申报对拍差异）。'),
  gapThreshold: z
    .number()
    .int()
    .min(1)
    .max(200)
    .optional()
    .describe('mentions(gap_stats) 隔章未出场预警阈值。'),
  sessionAction: z
    .enum(['list', 'search', 'read'])
    .optional()
    .describe(
      'sessions 模式动作：list（列同项目会话）| search（跨会话搜对话/摘要）| read（单/多会话接续读）；省略时自动推断。',
    ),
  sessionId: z.string().min(1).optional().describe('sessions(read) 模式目标会话 ID。'),
  sessionIds: z
    .array(z.string().min(1))
    .max(10)
    .optional()
    .describe('sessions(read) 模式批量接续目标会话 ID 列表（最多 10 个）。'),
  sessionView: z
    .enum(['digest', 'recent', 'full'])
    .optional()
    .describe(
      'sessions(read) 视图：digest（精简摘要+首尾轮，默认）| recent（最近若干轮对话）| full（分页原文）。',
    ),
  includeChildren: z
    .boolean()
    .optional()
    .describe('sessions 模式是否包含子代理/写章链子会话（默认 false 仅主/分叉会话）。'),
  offset: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe('catalog / entries / sessions 模式分页偏移（默认 0）。'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(100)
    .optional()
    .describe('catalog / entries / mentions / sessions 分页每页条数。'),
  ...optionalRangeReadFields,
  params: optionalParamsBagSchema,
});
export type RecallStoryInput = z.infer<typeof recallStoryInputSchema>;

// ── 2. read_chapters ─────────────────────────────────────────────────────────

export const READ_CHAPTERS_MODES = ['list', 'summaries', 'full_text'] as const;
export const readChaptersModeSchema = z.enum(READ_CHAPTERS_MODES);

export const readChaptersInputSchema = z.object({
  mode: readChaptersModeSchema
    .default('full_text')
    .describe(
      '回读模式：list（列全书已注册章节清单）| summaries（批量读物化章节六字段摘要与 synopsis）| full_text（回读指定章节完整正文，默认返回完整全文，也可传 offsetChar/limitChar 分段读取）。写手可随时调用本工具回翻任意前序章摘要与原文。',
    ),
  chapterId: z
    .string()
    .min(1)
    .optional()
    .describe('full_text 模式单章 ID（chapters/*.md 去扩展名）。'),
  chapterIds: z
    .array(z.string().min(1))
    .optional()
    .describe('full_text 模式多章 ID 列表（依次读取多章正文）。'),
  episodeId: z.string().min(1).optional().describe('按集 ID 定向回读摘要或辅助定位。'),
  episodeIds: z.array(z.string().min(1)).optional().describe('summaries 模式精确集 ID 集合。'),
  fromIndex: z.number().int().optional().describe('summaries 模式起始章序位（0-based）。'),
  toIndex: z.number().int().optional().describe('summaries 模式结束章序位（0-based）。'),
  offsetChar: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe('full_text 可选分段起始字符偏移；省略则从头返回。'),
  limitChar: z
    .number()
    .int()
    .positive()
    .optional()
    .describe('full_text 可选单次返回字符数上限；省略默认返回完整正文。'),
  ...optionalRangeReadFields,
  params: optionalParamsBagSchema,
});
export type ReadChaptersInput = z.infer<typeof readChaptersInputSchema>;

// ── 3. inspect_world ─────────────────────────────────────────────────────────

export const INSPECT_WORLD_MODES = [
  'bundle',
  'slice',
  'state',
  'snapshot',
  'refs',
  'cognition',
  'cognition_graph',
  'info_release',
  'impacts',
  'writing_rules',
  'world_sim',
] as const;

export const inspectWorldModeSchema = z.enum(INSPECT_WORLD_MODES);

export const inspectWorldSourceChangeSchema = z.object({
  work: z.object({
    namespace: z.enum(['project', 'craft', 'material', 'workspace', 'runtime']),
    workId: z.string().min(1),
    registryId: z.string().optional(),
  }),
  domain: z.string().min(1),
  sourceId: z.string().min(1),
  clock: z.string().min(1),
  revision: z.string().min(1),
  contentHash: z.string().min(1),
});

export const inspectWorldInputSchema = z.object({
  mode: inspectWorldModeSchema
    .default('bundle')
    .describe(
      '世界与规则查验模式：bundle（一次传 characterIds/subjectIds 返回 5 轴世界快照/切片 + 角色认知图/单体认知边界 + 本章信息释放计划）| slice（状态切面与变更证据）| state（单主体当前有证据状态）| snapshot（世界总览/认知/在场投影）| refs（反查指向主体的引用）| cognition（单角色认知边界）| cognition_graph（全角色认知图）| info_release（信息释放计划）| impacts（涟漪影响语义诊断）| writing_rules（读取当前完整的写作规则、文风指南与世界法则）| world_sim（读取世界推演暗流与时钟推进状态）。',
    ),
  characterIds: z
    .array(z.string().min(1))
    .optional()
    .describe('bundle 模式下批量查询的角色/主体 ID 列表（同时拉取状态与认知边界）。'),
  subjectId: z
    .string()
    .min(1)
    .optional()
    .describe('state / refs / cognition / bundle 单主体 ID（如角色主体 ID 或道具 ID）。'),
  subjectIds: z.array(z.string().min(1)).optional().describe('slice / bundle 多主体过滤列表。'),
  type: z.string().optional().describe('slice 模式主体类型过滤（如 character/item/location）。'),
  withPatches: z.boolean().optional().describe('slice 模式是否附带 patches 明细。'),
  at: z.number().int().optional().describe('旧记录序额外 storyTime 单点截断（实际时间域请省略）。'),
  ats: z
    .array(z.number().int())
    .optional()
    .describe('snapshot 模式旧记录序批量截断点列表（与 at 互斥）。'),
  attrs: z
    .array(z.string().min(1))
    .optional()
    .describe('state / snapshot 模式顶层属性投影 key 列表。'),
  subjectCap: z.number().int().positive().optional().describe('snapshot 模式主体数量上限。'),
  projection: z
    .enum(['state', 'cognition', 'presence'])
    .optional()
    .describe('snapshot 模式投影视图。'),
  sceneId: z.string().optional().describe('info_release 模式按场景 ID 过滤。'),
  episodeId: z.string().optional().describe('info_release 模式按集 ID 过滤。'),
  sourceChange: inspectWorldSourceChangeSchema
    .optional()
    .describe('impacts 模式可选来源修订选择器。'),
  ...optionalRangeReadFields,
  params: optionalParamsBagSchema,
});
export type InspectWorldInput = z.infer<typeof inspectWorldInputSchema>;

// ── 4. inspect_plot ──────────────────────────────────────────────────────────

export const INSPECT_PLOT_MODES = [
  'bundle',
  'overview',
  'outline',
  'episodes',
  'decisions',
  'scene_graph',
  'promise',
  'arc',
  'arc_summary',
  'emotion_curve',
  'growth_curve',
  'pacing_curve',
  'feedback_ledger',
] as const;

export const inspectPlotModeSchema = z.enum(INSPECT_PLOT_MODES);

export const inspectPlotTimeQuerySchema = z
  .object({
    workId: z.string().min(1).describe('作品 ID（与当前项目一致）。'),
    expectedSource: z.record(z.string(), z.unknown()).optional().describe('可选时间源回执。'),
    query: z
      .record(z.string(), z.unknown())
      .describe(
        '时间计划查询体（如 resolve / difference / endpoint-difference / actual-world / character-knowledge）。',
      ),
  })
  .passthrough();

export const inspectPlotInputSchema = z.object({
  mode: inspectPlotModeSchema
    .default('scene_graph')
    .describe(
      '情节与结构查验模式：overview（项目总览、核心简介、题材标签与世界法则）| outline（总大纲与分卷结构）| episodes（完整集大纲规划，按集列出主线目标与章序）| decisions（完整创作决策记录，含已拍板/待定/历史替代链）| scene_graph（多线场景结构，默认带 chapterTimeHorizon:true 守卫有界时间视野）| promise（伏笔账本/正文推进证据）| arc（弧节拍账本）| arc_summary（卷弧审快照）| emotion_curve（情绪目标弧）| growth_curve（角色成长弧）| pacing_curve（节奏曲线）| feedback_ledger（跨章反馈账本）| bundle（一次汇总当前大纲+场景+伏笔+三曲线）。',
    ),
  chapterTimeHorizon: z
    .boolean()
    .optional()
    .describe(
      'scene_graph 模式可选时间视野开关；省略时交由权威 readContext 自动判定（整书作者态读全图，有界章视野自动裁剪），显式传 true/false 可覆盖。',
    ),
  authorPlans: z
    .boolean()
    .optional()
    .describe('scene_graph 模式读作者全书规划时间层（仅整书规划视野可用）。'),
  timeQuery: inspectPlotTimeQuerySchema
    .optional()
    .describe(
      'scene_graph 模式可选时间计划查询参数（{ workId, query, expectedSource? }），将安全透传至底层 scene_graph_read 校验执行。',
    ),
  episodeId: z
    .string()
    .min(1)
    .optional()
    .describe('按集 ID 过滤（promise / arc / feedback_ledger / bundle）。'),
  sceneId: z.string().min(1).optional().describe('按场景 ID 过滤（promise / emotion_curve）。'),
  arcRef: z.string().min(1).optional().describe('按弧引用 ID 过滤（arc / arc_summary）。'),
  characterId: z.string().min(1).optional().describe('growth_curve 按角色卡 ID 过滤。'),
  refId: z.string().min(1).optional().describe('pacing_curve 按集/场/卷引用 ID 过滤。'),
  promiseProjection: z
    .enum(['source-occurrences', 'actual-progress'])
    .optional()
    .describe('promise 模式投影口径（actual-progress 查正文已落盘推进证据）。'),
  arcProjection: z
    .enum(['source-occurrences'])
    .optional()
    .describe('arc 模式可选正文来源出现投影。'),
  artifactKey: z
    .enum(['review.latest', 'emotion_verify_result', 'completeness_verify_result'])
    .optional()
    .describe('feedback_ledger 模式可选指定账本 key。'),
  limit: z.number().int().positive().optional().describe('promise / arc occurrences 返回上限。'),
  ...optionalRangeReadFields,
  params: optionalParamsBagSchema,
});
export type InspectPlotInput = z.infer<typeof inspectPlotInputSchema>;

// ── 5. inspect_atlas ─────────────────────────────────────────────────────────

export const INSPECT_ATLAS_MODES = [
  'capabilities',
  'read',
  'scene_readback',
  'route',
  'check',
] as const;

export const inspectAtlasModeSchema = z.enum(INSPECT_ATLAS_MODES);

export const inspectAtlasViewSchema = z.object({
  mapId: z.string().min(1).optional(),
  domainId: z.string().min(1).optional(),
  floorId: z.string().min(1).optional(),
  objectIds: z.array(z.string().min(1)).max(500).optional(),
  includePlans: z.boolean().optional(),
  includeCandidates: z.boolean().optional(),
});

export const inspectAtlasRouteInputSchema = z.object({
  fromObjectId: z.string().min(1),
  toObjectId: z.string().min(1),
  metric: z.enum(['hops', 'distance', 'duration', 'cost']),
  unit: z.string().max(32).optional(),
  maxNodes: z.number().int().min(1).max(500).optional(),
  maxEdges: z.number().int().min(1).max(10_000).optional(),
  maxSettled: z.number().int().min(1).max(500).optional(),
  searchKind: z.enum(['static', 'dynamic', 'resource', 'infinite']).optional(),
});

export const inspectAtlasInputSchema = z.object({
  mode: inspectAtlasModeSchema
    .default('scene_readback')
    .describe(
      '空间地图查验模式：capabilities（区域能力与总览）| read（分页读地图集/楼层/对象/连接）| scene_readback（写前读当前场景布局与通路）| route（计算两点路线耗时/距离/代价）| check（只读校验几何修改提案一致性）。',
    ),
  collection: z.enum(collectionNames).optional().describe('read 模式必需：目标集合类型。'),
  view: inspectAtlasViewSchema.optional().describe('按图册/域/楼层/对象收窄作用域。'),
  limit: z.number().int().min(1).max(500).optional().describe('分页条数上限。'),
  cursor: z.string().max(262_144).optional().describe('分页游标 nextCursor。'),
  routeInput: inspectAtlasRouteInputSchema
    .optional()
    .describe('route 模式输入：起点/终点对象与度量维度。'),
  fromObjectId: z.string().min(1).optional().describe('route 模式捷径起点对象 ID。'),
  toObjectId: z.string().min(1).optional().describe('route 模式捷径终点对象 ID。'),
  metric: z
    .enum(['hops', 'distance', 'duration', 'cost'])
    .optional()
    .describe('route 模式捷径度量（默认 duration）。'),
  checkInputJson: z
    .string()
    .optional()
    .describe('check 模式 JSON 负荷字符串（含 kind/baseRevision/changes）。'),
  ...optionalRangeReadFields,
  params: optionalParamsBagSchema,
});
export type InspectAtlasInput = z.infer<typeof inspectAtlasInputSchema>;

// ── 6. search_craft ──────────────────────────────────────────────────────────

export const SEARCH_CRAFT_MODES = ['all', 'craft', 'terms', 'canon', 'catalog', 'read'] as const;
export const searchCraftModeSchema = z.enum(SEARCH_CRAFT_MODES);

export const searchCraftInputSchema = z.object({
  mode: searchCraftModeSchema
    .default('all')
    .describe(
      '技法与考据检索模式：all（一次查询并排返回手艺卡、写作术语词条、同人正史拆解三路对照，默认）| craft（仅搜手艺参考卡）| terms（仅搜写作技法术语词条）| canon（仅搜拆书正史设定与解读报告）| catalog（列出 10 语内置与用户 craft-kb 手艺指南目录清单）| read（按 docId 或 slug 整篇回读指定手艺指南正文）。',
    ),
  query: z
    .string()
    .optional()
    .describe('检索关键词或自然语言问题描述（all/craft/terms/canon/catalog 通用）。'),
  craftType: z
    .string()
    .optional()
    .describe('craft / catalog 类型过滤（如 爽点/金手指/题材playbook/节奏/pattern/角色设计）。'),
  tags: z.array(z.string().min(1)).optional().describe('craft / catalog 标签过滤（OR 语义）。'),
  category: craftCardCategorySchema.optional().describe('terms 模式技法大类过滤。'),
  projectId: z.string().min(1).optional().describe('canon 模式可选作品注册 projectId。'),
  sourceId: z.string().min(1).optional().describe('canon 模式可选来源材料 ID。'),
  jobId: z.string().min(1).optional().describe('canon 模式可选拆解任务 ID。'),
  domain: deconCanonDomainSchema.optional().describe('canon 模式设定域过滤。'),
  reportKinds: z.array(deconReportAliasSchema).optional().describe('canon 模式报告类型过滤。'),
  includeContent: z.boolean().optional().describe('canon 模式是否附带报告正文切片。'),
  docId: z
    .string()
    .min(1)
    .optional()
    .describe('read 模式目标手艺文档 ID（优先匹配 catalog 返回的 docId）。'),
  slug: z
    .string()
    .min(1)
    .optional()
    .describe('read 模式目标手艺指南 slug 或相对文件名（定位 10 语内置或用户 craft-kb 指南）。'),
  locale: z
    .string()
    .min(1)
    .optional()
    .describe(
      'catalog / read 模式可选语言代码（如 zh-CN / en-US / ja-JP 等 10 语之一；省略时默认当前语言并按需回退）。',
    ),
  k: z.number().int().min(1).max(50).optional().describe('craft 模式返回条数（默认 10）。'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(100)
    .optional()
    .describe('terms / canon / catalog 模式返回条数上限（默认 30）。'),
  ...optionalRangeReadFields,
  params: optionalParamsBagSchema,
});
export type SearchCraftInput = z.infer<typeof searchCraftInputSchema>;

// ── Shell-only 内部只读委托入参契约（严禁注册到面向 LLM 的顶层工具面）──

export const projectStructuredReadSectionSchema = z.enum([
  'overview',
  'episodes',
  'decisions',
  'relationship_graph',
  'writing_rules',
]);
export type ProjectStructuredReadSection = z.infer<typeof projectStructuredReadSectionSchema>;

export const projectStructuredReadInputSchema = z.object({
  section: projectStructuredReadSectionSchema,
  episodeId: z.string().min(1).optional(),
  relationType: z.string().optional(),
  visibility: z.string().optional(),
});
export type ProjectStructuredReadInput = z.infer<typeof projectStructuredReadInputSchema>;

export const craftCatalogReadInputSchema = z.object({
  query: z.string().optional(),
  craftType: z.string().optional(),
  tags: z.array(z.string().min(1)).optional(),
  locale: z.string().min(1).optional(),
  limit: z.number().int().min(1).max(100).optional(),
});
export type CraftCatalogReadInput = z.infer<typeof craftCatalogReadInputSchema>;

export const craftDocReadInputSchema = z.object({
  docId: z.string().min(1).optional(),
  slug: z.string().min(1).optional(),
  locale: z.string().min(1).optional(),
});
export type CraftDocReadInput = z.infer<typeof craftDocReadInputSchema>;

export const sessionHistoryReadInputSchema = z.object({
  sessionAction: z.enum(['list', 'search', 'read']).optional(),
  sessionId: z.string().min(1).optional(),
  sessionIds: z.array(z.string().min(1)).max(10).optional(),
  sessionView: z.enum(['digest', 'recent', 'full']).optional(),
  includeChildren: z.boolean().optional(),
  query: z.string().optional(),
  offset: z.number().int().nonnegative().optional(),
  limit: z.number().int().min(1).max(100).optional(),
  head: z.number().int().positive().optional(),
  tail: z.number().int().positive().optional(),
  headChars: z.number().int().positive().optional(),
  tailChars: z.number().int().positive().optional(),
  headLines: z.number().int().positive().optional(),
  tailLines: z.number().int().positive().optional(),
});
export type SessionHistoryReadInput = z.infer<typeof sessionHistoryReadInputSchema>;

export const unifiedRetrievalSchemas = {
  recall_story: recallStoryInputSchema,
  read_chapters: readChaptersInputSchema,
  inspect_world: inspectWorldInputSchema,
  inspect_plot: inspectPlotInputSchema,
  inspect_atlas: inspectAtlasInputSchema,
  search_craft: searchCraftInputSchema,
} as const;
