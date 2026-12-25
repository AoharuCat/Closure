import { UNIFIED_RETRIEVAL_TOOL_IDS } from '@closure/shared-contracts';
import { isStrictOneshotRole, isZeroToolIsolatedRole } from '../../agent/agentDefinitions';

export const SPECIALIST_TOOL_GUIDE_MARKER = '## 本角色可用工具分工指引';

/**
 * Single source of truth for static Leader high-frequency tool map and
 * runtime intersection-filtered specialist role tool guides.
 *
 * Invariants:
 * 1. Leader tool map is 100% static (zero per-turn dynamic data -> zero prompt-cache busting).
 * 2. Every tool ID referenced in Leader tool map is a real public tool in ToolRegistry
 *    (zero retired legacy read tools, zero ghost aliases such as `fetch_url`).
 * 3. Strict oneshot roles (`M2_STRICT_ONESHOT_ROLES`), zero-tool isolated roles
 *    (`M2_ZERO_TOOL_ISOLATED_ROLES`), `search-boost-summarizer-agent`, and empty
 *    `availableToolIds` ALWAYS receive `""` (zero injection).
 * 4. Specialist role guides strictly render the intersection with `availableToolIds`
 *    (the actual policy-filtered tool face for that invocation) — zero ghost tools.
 */

const EXTRA_ZERO_TOOL_ROLES = new Set<string>([
  'search-boost-summarizer-agent',
  'search-boost-summarizer',
  'extraction',
  'world-extract',
]);

/**
 * Returns true if the role is strictly prohibited from receiving any tool guide
 * (strict oneshot, zero-tool isolated, summarizer, or pure event extractor).
 */
export function isZeroToolGuideRole(role: string): boolean {
  const normalized = role.trim();
  if (!normalized) return false;
  if (isZeroToolIsolatedRole(normalized) || isStrictOneshotRole(normalized)) return true;
  if (EXTRA_ZERO_TOOL_ROLES.has(normalized)) return true;
  if (normalized.startsWith('event-extractor-')) return true;
  return false;
}

/** Concise per-tool role guidance keyed by real tool ID. */
const SPECIALIST_TOOL_DESCRIPTIONS: Readonly<Record<string, string>> = {
  // 6 unified readonly facades
  recall_story:
    '全书检索（`search`/`expand`/`catalog`/`entry`/`entries`/`relations`/`relationship_graph`/`mentions`/`memory`/`materials`/`chapter_archive`/`sessions`）',
  read_chapters:
    '读取章节清单（`list`）、章摘要（`summaries`）或指定章节完整正文（`full_text`，权威 grounding 源）',
  inspect_world:
    '核查五轴世界状态、切片、角色认知与认知图（`cognition`/`cognition_graph`）、信息释放（`info_release`）、写作规则（`writing_rules`）与世界暗流（`world_sim`）',
  inspect_plot:
    '核查总览（`overview`）、总大纲（`outline`）、集纲（`episodes`）、场结构（`scene_graph`）、伏笔（`promise`）、弧与弧审（`arc`/`arc_summary`）、三曲线与创作决策（`decisions`）',
  inspect_atlas: '核查空间地图能力、分页布局、场景回读、路程耗时与连通性校验',
  search_craft: '检索手艺卡、写作术语、同人拆书对照与内置手艺指南（`catalog`/`read`）',
  query_world_tables: '查询项目自定义世界系统数值表',
  card_schema_read: '查看项目自定义设定卡字段 Schema',
  assess_visual_opportunities: '纯只读评估场景/章节的配图与视觉呈现机会',
  // Research & external evidence tools
  web_search: '联网检索外部权威资料与最新事实',
  wiki_search: '检索百科或原作 Wiki 词条候选',
  wiki_read:
    '读取指定 Wiki 词条正文（ACG/原作设定首选，支持 `offset`/`focus`/`maxChars`/`refresh` 翻页与缓存复用）',
  web_fetch:
    '抓取指定网页正文（支持 `offset`/`focus`/`maxChars`/`refresh`，长页优先带 `focus` 定向提取并复用项目考据缓存池）',
  render_page: '渲染依赖 JS/CSS 动态加载的网页（支持 `offset`/`focus`，仅静态 `web_fetch` 不足时）',
  parse_document:
    '解析项目内相对路径 PDF/DOCX/EPUB/TXT/MD 参考文档（支持 `offset`/`focus`/`pageRange` 分页读完）',
  analyze_image: '分析项目图片或外部 URL 图像（无视觉模型返回 manual 时原样转交，严禁编造）',
  promote_research_cache: '将项目考据缓存池中已验证的重要 Wiki/网页考据一键转正存入正式材料库',
  browser_start: '启动受管浏览器会话观测动态页面',
  browser_action: '在受管浏览器会话中执行交互动作',
  browser_observe: '观测受管浏览器页面并获取登记视图',
  browser_list: '列出当前受管浏览器会话',
  browser_close: '关闭受管浏览器会话',
  media_observe: '按登记 `materialId` 与精确时间范围采帧观测视频',
  media_subtitles: '读取登记音视频的字幕轨（字幕不等于看过画面）',
  research_media_candidate: '基于本请求实收原图提交内部 `pending_review` 媒体候选',
  // Chain consultation tools (draft-writer only)
  request_deep_research: '发起链内静默只读深度研究（查跨章因果、历史细节或考据）',
  consult_plot_council: '发起 2–3 席链内只读剧情议会会诊（戏剧张力/人物潜台词/逻辑时间线）',
  // Specialist authorized write tools (only rendered when actually mounted)
  outline_update: '输出/更新总大纲 `outlineV2Schema` 草案',
  scene_graph_update: '通过有界 actions 构建/修订多线场景结构 `scene_graph`',
  episode_outlines_update: '通过有界 actions 新增/更新/删除分集集纲 `episode_outlines`',
  asset_cards_update:
    '批量创建/增量更新 8 类结构化设定卡（严禁覆写锁定字段或写入旧 relationships）',
  setting_md_update: '成块编写或有界更新长文世界观设定文档',
  relationship_graph_update: '通过有界 actions 建立/更新人物与势力关系网边',
  growth_curve_update: '为 S/A 级核心角色建立/更新成长弧与转折节拍',
  world_table_define: '定义 4–8 列自定义世界系统表（配公式与不变量）',
  world_table_mutate: '按原子操作与不变量演进或初始化自定义世界系统表',
  info_release_map_update: '在 `autoApplyFlag=true` 下持久化逐场信息差操控指令',
  emotion_curve_update: '在 `autoApplyFlag=true` 下持久化逐场情绪目标点',
  story_decisions_update: '仅在 `autoApply=true` 且发现 `deviation` 时登记弧审创作决策',
};

interface SpecialistRoleProfile {
  readonly roleLabel: string;
  readonly summary: string;
  readonly preferredOrder: readonly string[];
  readonly boundaries: readonly string[];
}

const RESEARCH_TOOLS_ORDER = [
  'web_search',
  'wiki_search',
  'wiki_read',
  'web_fetch',
  'render_page',
  'parse_document',
  'analyze_image',
  'promote_research_cache',
  'browser_start',
  'browser_action',
  'browser_observe',
  'browser_list',
  'browser_close',
  'media_observe',
  'media_subtitles',
  'research_media_candidate',
  ...UNIFIED_RETRIEVAL_TOOL_IDS,
  'query_world_tables',
  'card_schema_read',
] as const;

const M2_READONLY_ORDER = [
  ...UNIFIED_RETRIEVAL_TOOL_IDS,
  'query_world_tables',
  'card_schema_read',
  'assess_visual_opportunities',
] as const;

function resolveSpecialistRoleProfile(role: string): SpecialistRoleProfile {
  switch (role) {
    case 'researcher-agent':
    case 'chain-researcher':
    case 'researcher':
      return {
        roleLabel: '考据与研究专员',
        summary: '负责外部联网/百科/文档考据与项目库内只读对照，输出带来源分层与置信度的蒸馏报告。',
        preferredOrder: RESEARCH_TOOLS_ORDER,
        boundaries: [
          '仅可调用下方实际挂载的只读研究与库内检索工具；联网查证必须走 Closure 自身的 `web_search` / `wiki_search` / `web_fetch` / `render_page`，严禁调用宿主 CLI 内置搜索绕过。',
          '严禁触碰任何正式写工具、改写项目设定/正文，严禁派发或嵌套调用其他子代理。',
        ],
      };

    case 'search-boost-searcher-agent':
    case 'search-boost-searcher':
      return {
        roleLabel: '并行网页与百科取证员',
        summary:
          '在批准范围内独立完成网页、官方 Wiki、本地参考文档及受管媒体取证，返回带真实 URL 证据的结构化简报。',
        preferredOrder: [
          'wiki_search',
          'wiki_read',
          'web_search',
          'web_fetch',
          'render_page',
          'parse_document',
          'analyze_image',
          'browser_start',
          'browser_action',
          'browser_observe',
          'browser_list',
          'browser_close',
          'media_observe',
          'media_subtitles',
          'research_media_candidate',
        ],
        boundaries: [
          '以证据完整度与准确率为第一（优先官方 Wiki `wiki_search` → `wiki_read` 与精准 `web_search` + `web_fetch`/`render_page`），严禁调用宿主 CLI 内置搜索或伪造未执行检索。',
          '严禁触碰任何写工具、项目正式数据写入或再派子代理；缺少必需工具时直接报 `BLOCKED`。',
        ],
      };

    case 'story-planner-agent':
    case 'story-planner':
      return {
        roleLabel: '总大纲与多线场结构规划员',
        summary:
          '先按需用只读门面核对既有设定与约束，再通过专职规划工具输出总大纲与多线 `scene_graph`。',
        preferredOrder: ['outline_update', 'scene_graph_update', ...M2_READONLY_ORDER],
        boundaries: [
          '仅使用当前实际挂载的只读门面与专属规划工具；未挂载写工具（如讨论态）时直接在回复中输出完整结构化草案。',
          '严禁越权修改世界设定、集纲或直接写章节正文，严禁调用 `info_release_map_update` / `promise_ledger_update`（悬空引用仅列对账表）。',
        ],
      };

    case 'episode-planner-agent':
    case 'episode-planner':
      return {
        roleLabel: '分集/分章集纲规划员',
        summary:
          '按卷/阶段切分集纲并对齐成长弧与场结构，按需只读核查既有状态后经专职工具产出集纲。',
        preferredOrder: ['episode_outlines_update', ...M2_READONLY_ORDER],
        boundaries: [
          '仅使用当前实际挂载的只读门面与 `episode_outlines_update`；未挂载写工具时直接输出完整结构化集纲草案。',
          '严禁修改总大纲、`scene_graph`、成长曲线或直接写章节正文。',
        ],
      };

    case 'asset-architect-agent':
    case 'asset-architect':
      return {
        roleLabel: '人物与世界设定架构师',
        summary:
          '先用只读门面与卡片 Schema 核对既有设定与角色名录，再成块创建或完善设定卡、世界观、关系网、成长弧与世界系统表。',
        preferredOrder: [
          'asset_cards_update',
          'setting_md_update',
          'relationship_graph_update',
          'growth_curve_update',
          'world_table_define',
          'world_table_mutate',
          ...M2_READONLY_ORDER,
        ],
        boundaries: [
          '仅使用当前实际挂载的只读门面与设定/关系/成长弧/系统表写工具；未挂载写工具（如讨论态）时直接在回复中输出完整结构化草案。',
          '严禁修改总大纲/集纲或直接写章节正文，严禁覆写 `AuthorLock` 锁定字段或在角色卡内写旧 `relationships` 数组。',
        ],
      };

    case 'director-agent':
    case 'director':
      return {
        roleLabel: '戏剧执导与结构重规划导演',
        summary: '结合认知差、情绪轨、跨章反馈与场结构做前向执导与按需高潮规划，最终输出纯 JSON。',
        preferredOrder: [
          'inspect_world',
          'inspect_plot',
          'recall_story',
          'read_chapters',
          'inspect_atlas',
          'search_craft',
          'query_world_tables',
          'card_schema_read',
          'assess_visual_opportunities',
          'info_release_map_update',
          'emotion_curve_update',
        ],
        boundaries: [
          '查三视角信息差优先调用 `inspect_world(mode="cognition_graph" | "cognition" | "info_release")`；仅在 `autoApplyFlag=true` 且实际挂载写工具时才调 `info_release_map_update` / `emotion_curve_update`。',
          '`autoApplyFlag=false` 或未挂载写工具时严禁调用任何写工具；严禁调 `scene_graph_update` / `story_decisions_update` / `write_file` / `spawn_agent`。',
        ],
      };

    case 'ripple-diagnosis-agent':
    case 'ripple-diagnosis':
      return {
        roleLabel: '涟漪影响诊断员',
        summary:
          '基于世界状态累积轨迹与场景结构语义裁决设定/结构改动波及范围，排除假阳性并输出纯 JSON。',
        preferredOrder: [
          'inspect_world',
          'inspect_plot',
          'recall_story',
          'query_world_tables',
          'card_schema_read',
          'inspect_atlas',
          'search_craft',
          'read_chapters',
        ],
        boundaries: [
          '仅限只读核查世界状态、场景结构与相关设定约束；你是诊断员而非执行者。',
          '严禁写盘、严禁修改设定/大纲/正文，严禁再派子代理。',
        ],
      };

    case 'arc-audit-agent':
    case 'arc-audit':
      return {
        roleLabel: '长程连贯弧审员',
        summary:
          '逐章通读目标 span 正文作为 grounding 权威，核查跨章/跨弧连贯性、伏笔兑现与角色成长挣得。',
        preferredOrder: [
          'read_chapters',
          'inspect_plot',
          'recall_story',
          'inspect_world',
          'inspect_atlas',
          'search_craft',
          'query_world_tables',
          'card_schema_read',
          'story_decisions_update',
        ],
        boundaries: [
          '必须通过实际挂载的章读工具（如 `read_chapters(mode="full_text")`）通读目标正文，章摘要仅作导航不可替代正文。',
          '仅在 `autoApply=true` 且实际挂载 `story_decisions_update` 时才为 `deviation` 登记决策；其余情况严禁写盘或回改历史章。',
        ],
      };

    case 'world-amender-agent':
    case 'world-amender':
      return {
        roleLabel: '世界状态修补裁决器',
        summary:
          '以已写章节正文为唯一真相源，独立核验状态修补请求并输出 `accept/reject` 与临时覆盖补丁 JSON。',
        preferredOrder: [
          'read_chapters',
          'inspect_world',
          'recall_story',
          'inspect_plot',
          'query_world_tables',
          'card_schema_read',
        ],
        boundaries: [
          '仅在输入上下文不足时调用实际挂载的只读查询工具补核正文或状态快照。',
          '严禁直接写盘、修改正文或直接调用任何写工具，补丁交由下游落盘。',
        ],
      };

    case 'atlas-sync-review-agent':
    case 'atlas-sync-review':
    case 'atlas-authoring':
    case 'atlas-authoring-readonly':
    case 'atlas-design-readonly':
      return {
        roleLabel: '只读地图语义审核员',
        summary:
          '逐章完整读取覆盖范围正文并对照图册拓扑，核查空间同步提案是否与既有剧情或地理事实冲突。',
        preferredOrder: [
          'read_chapters',
          'inspect_atlas',
          'inspect_world',
          'inspect_plot',
          'recall_story',
          'query_world_tables',
          'card_schema_read',
        ],
        boundaries: [
          '必须逐章读取覆盖正文作为唯一依据，摘要与检索片段不能替代全文；仅限当前挂载的只读工具。',
          '严禁修改地图、正文或设定，严禁派发任何子代理。',
        ],
      };

    case 'council-member-agent':
    case 'chain-council-member':
      return {
        roleLabel: '只读创作议会成员',
        summary:
          '从指派视角独立评议议题与宿主提供的草案原文，按需通过 M2 只读工具补核既有设定后直陈真实意见。',
        preferredOrder: M2_READONLY_ORDER,
        boundaries: [
          '优先直接评议宿主已注入的草案原文；仅需补充核实既有设定/前文时调用下方实际挂载的只读工具。',
          '严禁调用任何写盘工具，严禁再派子代理或触发嵌套会诊。',
        ],
      };

    case 'draft-writer-agent':
    case 'writer-draft':
    case 'writer-selfcheck':
      return {
        roleLabel: '正文写手（写前自查与起草）',
        summary:
          '先用 M2 只读门面完成写前核验与前文回翻，必要时调用链内静默会诊工具，再专注写出自然流畅的章节正文。',
        preferredOrder: [
          ...UNIFIED_RETRIEVAL_TOOL_IDS,
          'request_deep_research',
          'consult_plot_council',
        ],
        boundaries: [
          '写前自查与前文核对严格使用下方实际挂载的只读门面；遇高难动机/伏笔/悬疑段可在限额内使用链内静默会诊工具（若已挂载）。',
          '严禁写盘、严禁直接修改项目设定或绕过会诊机制私自派发子代理。',
        ],
      };

    case 'retrieval-agent':
      return {
        roleLabel: '出发核查员（写前简报复核）',
        summary:
          '坚持一手原则不代查塞货，使用 M2 只读门面抽查写手调查简报的出处真伪与硬性事实矛盾。',
        preferredOrder: [...UNIFIED_RETRIEVAL_TOOL_IDS],
        boundaries: [
          '仅使用下方实际挂载的 6 大只读门面抽查出处与矛盾，问题项只写 `gaps` / `archive_issues` 不直接代改。',
          '严禁写盘、严禁调用会诊工具，严禁再派子代理。',
        ],
      };

    case 'multi-review-agent':
    case 'multi-review-node':
    case 'multi-review':
    case 'review-judge':
    case 'brief-reviewer-agent':
    case 'brief-reviewer-node':
    case 'plan-review':
    case 'revision-optimizer-agent':
    case 'revision-optimizer-node':
    case 'completeness-verify-agent':
    case 'completeness-verify-node':
      return {
        roleLabel: '链内 M2 只读审校/编译专员',
        summary:
          '在限定只读上下文内结合输入材料与实际挂载的 M2 只读取证工具核实设定、前文、伏笔与结构事实。',
        preferredOrder: M2_READONLY_ORDER,
        boundaries: [
          '仅在需要核实具体事实/设定锚点时调用下方实际挂载的 M2 只读工具；严禁编造未查证依据。',
          '严禁写盘、严禁修改设定/正文，严禁再派子代理。',
        ],
      };

    default:
      return {
        roleLabel: `${role} 专职子代理`,
        summary: '在分配职责与策略允许范围内使用实际挂载工具完成任务。',
        preferredOrder: [...M2_READONLY_ORDER, ...RESEARCH_TOOLS_ORDER],
        boundaries: [
          '严格仅调用下方实际挂载的工具，绝不尝试调用未挂载的工具名。',
          '禁止越权写盘或私自递归派发子代理。',
        ],
      };
  }
}

export interface SpecialistRoleToolGuideInput {
  readonly role: string;
  readonly availableToolIds: readonly string[];
}

/**
 * Build a concise, role-aligned tool usage guide strictly intersected with `availableToolIds`.
 *
 * Guarantees:
 * - Zero injection (`""`) for strict oneshot roles, zero-tool isolated roles,
 *   `search-boost-summarizer-agent`, and empty `availableToolIds`.
 * - Zero ghost tools: every listed tool ID is guaranteed to be present in `availableToolIds`.
 */
export function buildSpecialistRoleToolGuide(input: SpecialistRoleToolGuideInput): string {
  const role = input.role.trim();
  if (isZeroToolGuideRole(role)) return '';

  const availableUnique: string[] = [];
  const availableSet = new Set<string>();
  for (const rawId of input.availableToolIds) {
    const id = typeof rawId === 'string' ? rawId.trim() : '';
    if (!id || availableSet.has(id)) continue;
    availableSet.add(id);
    availableUnique.push(id);
  }
  if (availableUnique.length === 0) return '';

  const profile = resolveSpecialistRoleProfile(role || 'subagent');
  const orderedIds: string[] = [];
  const emitted = new Set<string>();

  for (const preferredId of profile.preferredOrder) {
    if (availableSet.has(preferredId) && !emitted.has(preferredId)) {
      orderedIds.push(preferredId);
      emitted.add(preferredId);
    }
  }
  for (const id of availableUnique) {
    if (!emitted.has(id)) {
      orderedIds.push(id);
      emitted.add(id);
    }
  }

  const toolLines = orderedIds.map((id) => {
    const desc = SPECIALIST_TOOL_DESCRIPTIONS[id];
    return desc ? `- \`${id}\`：${desc}` : `- \`${id}\`：当前已挂载的受控专职工具`;
  });

  return [
    `${SPECIALIST_TOOL_GUIDE_MARKER}（${profile.roleLabel} · 仅列本次实际挂载的 ${orderedIds.length} 项工具）`,
    profile.summary,
    ...toolLines,
    ...profile.boundaries.map((rule) => `- 边界铁律：${rule}`),
    '- 效率纪律：多个彼此独立的只读查询/检索/读取应在同一轮并行合并发出，严禁拆成 1 次 1 个的碎步串行调用，不重复调用相同参数的只读工具。',
  ].join('\n');
}
