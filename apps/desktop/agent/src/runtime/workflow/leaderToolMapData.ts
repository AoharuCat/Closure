import { UNIFIED_RETRIEVAL_TOOL_IDS } from '@closure/shared-contracts';

export const LEADER_TOOL_MAP_MARKER = '## 高频工具分工地图与按需加载策略';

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
      {
        id: 'dispatch_story_planner',
        purpose: '派无头故事规划员成块起草/修订总大纲+多线场结构',
      },
      {
        id: 'dispatch_episode_planner',
        purpose: '派无头集纲规划员成块起草分集大纲与黄金三章细纲',
      },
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
        id: 'dispatch_asset_architect',
        purpose: '派无头设定架构师成块创建/完善人物班底卡、世界观、关系网、成长弧与系统表',
      },
      {
        id: 'asset_cards_update',
        purpose: '增删改 8 类结构化设定卡（单条微调/小字段修改；角色卡支持 namingProfile）',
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
        id: 'deep_reading_start',
        purpose: '对参考材料或 inbox 附件启动带双页码核验的深度共读并直出首轮精析',
      },
      {
        id: 'deep_reading_read',
        purpose: '列出项目深度共读会话或分页读取指定共读笔记与引文',
      },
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
        purpose: '热调深度推演规模上限/模式、暂停恢复、调预算、取消强终或拉取未解问题清单摘要',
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
  '- **批次并行与防碎步**：独立只读同轮并行、不重复同参；1–2 次快查直调（克制派发轻量级子代理），成块大纲/三章/人物世界落盘派 `dispatch_story_planner`/`dispatch_episode_planner`/`dispatch_asset_architect`，单条微调直改。',
  '',
  '### 3. 中高频 L2 领域索引（直接传精确 `toolIds` 给 `discover_tools`；`deep_inquiry_decide` 落 `canonical ruling`）',
  ...LEADER_HIGH_FREQ_LEVEL2_GROUPS.map(
    (group) =>
      `- **${group.title}**（\`domain: "${group.domain}"\`）：` +
      group.tools.map((t) => `\`${t.id}\``).join('、') +
      '。',
  ),
].join('\n');

export function buildLeaderHighFrequencyToolMap(): string {
  return CACHED_LEADER_TOOL_MAP;
}
