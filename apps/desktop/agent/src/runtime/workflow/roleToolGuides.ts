import { UNIFIED_RETRIEVAL_TOOL_IDS } from '@closure/shared-contracts';
import { isStrictOneshotRole, isZeroToolIsolatedRole } from '../../agent/agentDefinitions';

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

export const LEADER_TOOL_MAP_MARKER = '## 高频工具分工地图与按需加载策略';
export const SPECIALIST_TOOL_GUIDE_MARKER = '## 本角色可用工具分工指引';

/**
 * All 30 permanently resident Level-1 tools on the Leader primary dialogue surface:
 * - 6 unified readonly retrieval facades
 * - 5 core interaction & chapter-writing tools
 * - 19 high-frequency promoted readonly/research/paired/draft(+discover)/skill(+resource)/inquiry/board tools
 */
export const LEADER_RESIDENT_LEVEL1_TOOL_IDS = [
  ...UNIFIED_RETRIEVAL_TOOL_IDS,
  'discover_tools',
  'ask_author',
  'present_result',
  'workbench_request_execution',
  'write_chapter',
  'web_search',
  'wiki_search',
  'wiki_read',
  'web_fetch',
  'render_page',
  'parse_document',
  'analyze_image',
  'query_world_tables',
  'card_schema_read',
  'workbench_write_draft',
  'workbench_read_draft',
  'workbench_discover_drafts',
  'skill',
  'skill_resource_list',
  'skill_resource_read',
  'deep_inquiry_start',
  'deep_inquiry_read',
  'card_board_dispatch',
  'card_board_consult',
] as const;

export interface LeaderDeferredToolGroup {
  readonly domain:
    | 'writing'
    | 'plot_structure'
    | 'world_settings'
    | 'research'
    | 'cocreation'
    | 'visual_media'
    | 'atlas'
    | 'workflow_git';
  readonly title: string;
  readonly tools: ReadonlyArray<{ readonly id: string; readonly purpose: string }>;
}

/**
 * Curated medium/high-frequency Level-2 tools grouped by disclosure domain so the Leader
 * loads exact tools via `discover_tools({ toolIds: [...] })` instead of blind full-catalog scans.
 */
export const LEADER_HIGH_FREQ_LEVEL2_GROUPS: readonly LeaderDeferredToolGroup[] = [
  {
    domain: 'writing',
    title: '写作、审校与文风',
    tools: [
      { id: 'chapter_write', purpose: '写入/更新章节正文（需执行态）' },
      { id: 'rewrite_passage', purpose: '局部改写既有章节段落' },
      { id: 'review_existing_chapter', purpose: '对已写章独立重跑 Reader-Audit + Lint' },
      { id: 'sync_chapter_state', purpose: '改稿后同步本章世界状态/伏笔/弧/摘要' },
      { id: 'run_audit_rescue', purpose: '公开章敏感/过审急救改写' },
      { id: 'configure_writing_style_and_rules', purpose: '套用内置标杆流派或落盘写作规则' },
      { id: 'request_style_input', purpose: '弹窗收集作者模仿文风样本片段' },
      { id: 'dispatch_style_analyzer', purpose: '基于样本片段分析生成风格卡草案' },
      { id: 'start_batch', purpose: '按剧情线批量连写至下一锚点' },
      { id: 'batch_status', purpose: '查看批量连写进度' },
      { id: 'end_batch', purpose: '结束当前批量连写' },
      { id: 'set_participation_gear', purpose: '调整批写参与档位' },
      { id: 'save_craft_doc', purpose: '将技法/考据结论策展入库（考据用 craft_type=kaogu）' },
      {
        id: 'record_author_opinion',
        purpose: '沉淀/撤回/升格声明式文风与创作偏好至 Hindsight 记忆库',
      },
    ],
  },
  {
    domain: 'plot_structure',
    title: '大纲、分场、集纲与曲线',
    tools: [
      { id: 'creative_brief_update', purpose: '记录灵感原文与创作初衷' },
      { id: 'creative_preferences_update', purpose: '记录作者工作方式偏好五轴（含写后同步深度）' },
      { id: 'genre_contract_update', purpose: '落盘题材承诺、题材标签与世界宪法' },
      { id: 'outline_update', purpose: '更新总大纲（分卷/核心冲突/转折点）' },
      { id: 'overview_update', purpose: '更新项目总览' },
      { id: 'scene_graph_update', purpose: '增删改多线场结构与场→集挂载' },
      { id: 'episode_outlines_update', purpose: '增删改分集/分章集纲' },
      { id: 'dispatch_story_planner', purpose: '派故事规划员出总大纲+多线场结构草案' },
      { id: 'dispatch_episode_planner', purpose: '派集纲规划员出分集大纲草案' },
      { id: 'promise_ledger_update', purpose: '登记/推进/兑现伏笔承诺台账' },
      { id: 'arc_ledger_update', purpose: '更新弧节拍账本' },
      { id: 'growth_curve_update', purpose: '设计/更新角色成长弧线' },
      { id: 'emotion_curve_update', purpose: '设置逐场情绪目标曲线' },
      { id: 'pacing_curve_update', purpose: '调整张弛节奏曲线' },
      { id: 'story_decisions_update', purpose: '登记/取代/放弃创作决策 ADR' },
      {
        id: 'screenwriting_blueprint_commit',
        purpose: '单次原子提交构思/人物骨相/箱书预算/分场蓝图/ADR 与偏好',
      },
      { id: 'review_episode_batch', purpose: '批量审校多集集纲连贯性' },
    ],
  },
  {
    domain: 'world_settings',
    title: '设定卡、世界状态与关系网',
    tools: [
      {
        id: 'asset_cards_update',
        purpose: '增删改 8 类结构化设定卡（角色卡支持 namingProfile 命名考据档案）',
      },
      { id: 'setting_md_update', purpose: '有界编辑长文微观设定文档' },
      { id: 'relationship_graph_update', purpose: '更新角色/势力关系图谱' },
      { id: 'info_release_map_update', purpose: '编辑逐场信息差与揭示计划' },
      { id: 'request_world_amendment', purpose: '以正文为据提交世界状态修补裁决' },
      { id: 'card_schema_update', purpose: '调整自定义设定卡字段 Schema' },
      { id: 'world_table_define', purpose: '新建/定义自定义世界系统表' },
      { id: 'world_table_mutate', purpose: '算术变更自定义世界系统表记录' },
      { id: 'author_profile_update', purpose: '记录跨项目作者沟通偏好短笔记' },
      { id: 'memory_update', purpose: '写入/更新故事记忆条目' },
      { id: 'list_stale_fields', purpose: '查看改动波及的过期字段清单' },
      { id: 'dismiss_stale_fields', purpose: '确认忽略指定过期字段提醒' },
    ],
  },
  {
    domain: 'research',
    title: '深度考据、网页与本地文档',
    tools: [
      {
        id: 'dispatch_researcher',
        purpose: '派隔离研究员做多源/多跳深度考据（支持 fast/complex 并行）',
      },
      { id: 'browser_start', purpose: '启动受管浏览器会话观测动态页面' },
      { id: 'browser_action', purpose: '在受管浏览器中执行交互动作' },
      { id: 'browser_observe', purpose: '观测受管浏览器当前页面状态' },
      { id: 'browser_list', purpose: '列出活跃受管浏览器会话' },
      { id: 'browser_close', purpose: '关闭受管浏览器会话' },
    ],
  },
  {
    domain: 'cocreation',
    title: '深度推演、创作议会与协创',
    tools: [
      {
        id: 'deep_inquiry_steer',
        purpose: '向运行中深度推演节点/姐妹卡或全树实时注入作者方向约束与纠偏',
      },
      {
        id: 'deep_inquiry_plan_change',
        purpose: '动态加卡/改派/撤卡/剪枝或发起专家短咨询（支持升格为正式节点）',
      },
      {
        id: 'deep_inquiry_decide',
        purpose:
          '将作者对缺口/节点的拍板裁决记为最高权威 canonical ruling 并级联下游（坦诚提示风险一次、绝不强迫）',
      },
      {
        id: 'deep_inquiry_control',
        purpose: '热调深度推演规模上限/模式、暂停恢复、调预算、取消强终或拉取活体缺口树摘要',
      },
      { id: 'deep_inquiry_apply', purpose: '审定后一键原子落盘深度推演修改' },
      {
        id: 'deep_inquiry_merge',
        purpose:
          '将深度推演影子分支（di/<runId>）按三方合并回主项目（无冲突可直合；有冲突/锁定字段冲突须先向作者呈现冲突方案并按 selection.resolutions 选择性合并）',
      },
      {
        id: 'deep_inquiry_discard_branch',
        purpose: '丢弃深度推演影子分支并清理隔离工作区（不动主项目任何文件）',
      },
      { id: 'workbench_plan_discussion', purpose: '制定多模型创作议会不可变计划（仅创作模式）' },
      { id: 'dispatch_council_member', purpose: '按已批计划派发单席议会成员（仅创作模式）' },
      { id: 'draw_variants', purpose: '并行生成多版本文风/段落候选并择优' },
      {
        id: 'safe_entity_rename',
        purpose: '全书事务级安全实体重命名（改名/防撞名，支持 preview/execute/undo）',
      },
    ],
  },
  {
    domain: 'visual_media',
    title: '生图工作台、配图与多模态',
    tools: [
      {
        id: 'studio_prompt_edit',
        purpose: '实时读写生图工作台标签页提示词与画风包（先 read 再 patch）',
      },
      { id: 'assess_visual_opportunities', purpose: '评估章节/场景配图、立绘与封面机会' },
      { id: 'propose_visual_generation', purpose: '提交待作者确认的生图方案（零静默扣费）' },
      { id: 'media_observe', purpose: '按登记素材与精确范围采帧观测视频' },
      { id: 'media_subtitles', purpose: '读取受管音视频字幕轨' },
      { id: 'media_transcribe', purpose: '转写本地音视频字幕' },
      { id: 'video_fetch_evidence', purpose: '获取公开视频字幕与受管证据片段' },
    ],
  },
  {
    domain: 'atlas',
    title: '世界图册与空间同步',
    tools: [
      { id: 'atlas_edit', purpose: '编辑图册区域、地点与连接拓扑' },
      { id: 'atlas_operation', purpose: '执行图册结构化批量操作' },
      { id: 'atlas_sync_propose', purpose: '提出基于剧情变化的空间同步候选' },
      { id: 'atlas_sync_review', purpose: '派只读审核员逐章核查空间同步是否冲突旧剧情' },
      { id: 'atlas_sync_apply', purpose: '落盘经审核通过的空间同步提案' },
    ],
  },
  {
    domain: 'workflow_git',
    title: '工作台草稿、后台任务、版本与安全回退',
    tools: [
      { id: 'workbench_read', purpose: '读取工作台任务与授权状态' },
      {
        id: 'workbench_read_discussion',
        purpose: '按精确条目 ID 回读当前项目原生讨论记录原文（草稿/摘要溯源用，非议会计划）',
      },
      {
        id: 'end_methodology',
        purpose:
          '显式结束当前活跃的 skill / 方法论提问回路（退出临时单轮 skill 自动恢复底层方法论；切换新 skill 无需先调本工具）',
      },
      { id: 'spawn_agent', purpose: '同步派发通用子代理执行聚焦子任务' },
      { id: 'spawn_agent_bg', purpose: '后台异步派发子代理任务' },
      { id: 'bg_tasks_status', purpose: '查看后台子任务运行状态' },
      { id: 'bg_task_result', purpose: '读取已完成后台子任务结果' },
      { id: 'bg_task_resume', purpose: '从断点恢复中断的后台子任务' },
      { id: 'bg_task_cancel', purpose: '取消运行中的后台子任务' },
      { id: 'git_status', purpose: '查看小说项目本地版本改动状态' },
      { id: 'git_diff', purpose: '查看未提交稿件与设定差异' },
      { id: 'git_log', purpose: '查看小说项目历史版本快照' },
      { id: 'git_create_checkpoint', purpose: '创建创作时间线里程碑快照' },
      { id: 'git_commit', purpose: '提交小说项目本地版本快照（先 git_status）' },
      { id: 'delete_impact_preview', purpose: '预览删除卡片/集/场的影响面' },
      { id: 'propose_safe_delete', purpose: '向作者提议安全删除（仅提议，不静默删）' },
      { id: 'propose_chapter_rollback', purpose: '向作者提议章节回退' },
      { id: 'propose_git_restore', purpose: '向作者提议 Git 版本恢复' },
      { id: 'query_app_help', purpose: '查询 Closure 软件功能与使用帮助' },
    ],
  },
];

const CACHED_LEADER_TOOL_MAP = [
  LEADER_TOOL_MAP_MARKER,
  '',
  '### 1. 常驻直调工具（30 个，首轮已挂载；完整参数见 MCP Schema）',
  '- **六大统一只读门面**：`recall_story`（检索/卡片 `entry`/`entries`/关系图/出场/全量材料与考据缓存池 `materials`/章档案/跨会话 `sessions`）、`read_chapters`（`list`/`summaries`/`full_text`）、`inspect_world`（五轴状态/认知/信息释放/`writing_rules`/`world_sim`）、`inspect_plot`（总览/大纲/集纲/决策/场图/伏笔/弧/曲线）、`inspect_atlas`（空间图册）、`search_craft`（39 篇戏剧冲突/单场极性/同题三景/人物骨相/反转/爽点/题材 playbook + 编剧手册 `01..06` + 术语/拆书，`catalog`/`read`）。',
  '- **核心交互与写章**：`ask_author`、`present_result`（本轮终局收尾）、`workbench_request_execution`（讨论态申请执行范围）、`write_chapter`（完整写章链）、`discover_tools`（按需加载 L2）。',
  '- **联网考据、文档识图与世界表**：`web_search`（禁宿主 CLI 内置搜索）、`wiki_search`、`wiki_read`、`web_fetch`、`render_page`、`parse_document`、`analyze_image`、`query_world_tables`、`card_schema_read`。涉二次创作/跨 IP/史实且未摸排时首轮先确认权威信源并询问一次「原典全量摸排」（`deep_inquiry_start`，全文入考据缓存池复用；重要条目按需加载 `promote_research_cache` 转正）。',
  '- **草稿、技能与深度推演**：`workbench_write_draft` / `workbench_read_draft` / `workbench_discover_drafts`；`skill` / `skill_resource_list` / `skill_resource_read`（覆盖全部内置方法论、调研增强、开书档位及项目/用户自定义 skill；无需先 `end_methodology` 即可随时直接 `skill({ name })` 切换到新 skill，非方法论单轮 skill 也会在回合末自动归位——含静默内化 `screenwriting-craft` 与四象限 `character-naming`〔新无名 S/A/B 落 `namingProfile`，驿丞/掌柜不触发〕/`character-craft-architect`/`narrative-depth-architect`/`scene-storycraft-director`〔≤180 字旁白、破「甲提乙附」、防「摄像头」化；轻松日常/`cold-start-lightweight`/纯粹愉悦犯不强触〕；品味走 `record_author_opinion`、蓝图落盘走 `screenwriting_blueprint_commit`）；`deep_inquiry_start` / `deep_inquiry_read`；`card_board_dispatch` / `card_board_consult`。',
  '',
  '### 2. 二级工具按需加载与效率铁律',
  '- 精确加载：`discover_tools({ toolIds: ["tool_a", "tool_b"] })`（同轮生效）；探索单域用 `domain`/`query`，**严禁 `discover_tools({ domain: "all" })` 盲扫**；已退役 38 个旧散读工具一律走 6 大门面。',
  '- 讨论态写工具暂不挂载（非未注册），落盘前调 `workbench_request_execution`；议会工具仅创作模式可用。',
  '- **批次并行与防碎步**：独立只读调用同轮并行发出，不重复同参调用；**克制派发轻量级子代理**：1–2 次直调可解的小查询勿派重子代理。',
  '',
  '### 3. 中高频 L2 领域索引（直接传精确 `toolIds` 给 `discover_tools`；`deep_inquiry_decide` 落 `canonical ruling`）',
  ...LEADER_HIGH_FREQ_LEVEL2_GROUPS.map(
    (group) =>
      `- **${group.title}**（\`domain: "${group.domain}"\`）：` +
      group.tools.map((t) => `\`${t.id}\``).join('、') +
      '。',
  ),
].join('\n');

/**
 * Returns the static high-frequency tool map for the primary Leader dialogue system prompt.
 * Pure constant string — zero per-turn dynamic mutation, 100% prefix-cache friendly.
 */
export function buildLeaderHighFrequencyToolMap(): string {
  return CACHED_LEADER_TOOL_MAP;
}

// ── Specialist Role Tool Guides (runtime intersection-rendered, zero ghost tools) ──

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
