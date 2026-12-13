import type { ToolDefinition } from '../types';
import {
  ALL_DEEP_INQUIRY_TOOL_IDS,
  DEEP_INQUIRY_COMMAND_TOOL_IDS,
  UNIFIED_RETRIEVAL_TOOL_IDS,
  isLegacyScatteredReadTool,
} from '@closure/shared-contracts';
import { researchToolPolicy } from '@closure/shared-contracts/server';
import {
  METHODOLOGY_PRODUCES_VOCABULARY,
  PRODUCES_ROUTE_TABLE,
  type MethodologyProduces,
} from '../skill/methodology';
import { classifyExternalTool } from '../gateway/manifests';
import { CARD_SCHEMA_TOOL_CLASSES } from '../tool/card-schema-tools';
import { WORLD_TABLE_TOOL_CLASSES } from '../tool/world-table-tools';
import { SAFE_DELETE_TOOL_CLASSES } from '../tool/safe-delete-tools';
import { GIT_TIMELINE_TOOL_CLASSES } from '../tool/git-tools';

// Legacy labels remain parseable only; formal writes require the host's execution scope.
export type SessionPermissionMode = 'discussion' | 'execution' | 'readonly' | 'suggest' | 'auto';
export type ToolClass = 'read' | 'write' | 'diff' | 'dangerous';

const MODE_RANK: Record<SessionPermissionMode, number> = {
  readonly: 0,
  discussion: 1,
  suggest: 2,
  execution: 3,
  auto: 3,
};

/**
 * Wave 10 (S1-P0-6): Tools that remain usable in discussion/suggest/execution/auto
 * (e.g. starting proposal-only deep inquiry, proposing visual drafts, or adjusting
 * session participation gear) MUST still be strictly forbidden in `readonly` mode
 * to preserve AgentCapabilityMode monotonic readonly conservation.
 */
export const READONLY_FORBIDDEN_TOOLS = new Set([
  'deep_inquiry_start',
  ...DEEP_INQUIRY_COMMAND_TOOL_IDS,
  'propose_visual_generation',
  'set_participation_gear',
  'screenwriting_blueprint_commit',
  'record_author_opinion',
  'deep_inquiry_merge',
  'deep_inquiry_discard_branch',
]);

const ACTIVE_SKILL_SYSTEM_TOOLS = new Set([
  'ask_author',
  'end_methodology',
  'discover_tools',
  'skill',
  'skill_resource_list',
  'skill_resource_read',
  'query_app_help',
  // P0-2 / Wave 6B: Always preserve the 6 unified readonly retrieval facades AND all side-effect-free
  // research/analysis tools during any active skill so Leader never goes blind/offline inside a methodology.
  ...UNIFIED_RETRIEVAL_TOOL_IDS,
  'web_search',
  'wiki_search',
  'wiki_read',
  'web_fetch',
  'render_page',
  'parse_document',
  'analyze_image',
  'deep_inquiry_start',
  'deep_inquiry_read',
  ...DEEP_INQUIRY_COMMAND_TOOL_IDS,
  'card_board_dispatch',
  'card_board_consult',
  'query_world_tables',
  'card_schema_read',
  // #671 P0-1: Chain consultation tools remain strictly gated by `isChainConsultationForbidden`
  // (draft-writer / selfcheck / leader only), so non-writer roles can never see or call them.
  'request_deep_research',
  'consult_plot_council',
  'workbench_read',
  'workbench_read_discussion',
  'workbench_request_execution',
  'workbench_write_draft',
  'workbench_read_draft',
  'workbench_discover_drafts',
]);

const METHODOLOGY_ALWAYS_ALLOWED_TOOLS = new Set(['ask_author', 'end_methodology']);

const METHODOLOGY_SPAWN_TOOLS = new Set(['spawn_agent', 'spawn_agent_bg', 'bg_task_resume']);

const WRITE_TOOLS = new Set([
  'atlas_edit',
  'atlas_operation',
  'atlas_sync_apply',
  'write_file',
  'chapter_write',
  'memory_update',
  'generate_image',
  'edit_image',
  'git_commit',
  'save_craft_doc',
  'record_episode_mentions',
  'degrade_episode_mentions',
  // Per-artifact feedback upserts are durable writes, independent of autoApply.
  'feedback_ledger_write',
  'configure_writing_style_and_rules',
  'run_audit_rescue',
  'write_world_events',
  'amend_world_state',
  'request_world_amendment',
  'materialize_chapter_summary',
  'record_arc_audit',
  'dismiss_stale_fields',
  // Wave 6B: deep_inquiry_start 仅发起只读研究推演并产出提案（零业务资产落盘），归类为 'read'；
  // 真正修改 project.yaml / settings/*.md 的单锁原子落盘仅在 deep_inquiry_apply，保持严格 WRITE_TOOLS。
  'deep_inquiry_apply',
  'deep_inquiry_merge',
  'deep_inquiry_discard_branch',
  'world_table_define',
  'world_table_mutate',
  'git_create_checkpoint',
  'sync_chapter_state',
  'relationship_graph_apply',
  // W3A Phase 3：跨全书事务级安全实体重命名（execute/undo 需授权写权；preview 只读）
  'safe_entity_rename',
  // Round 13 Micro P1-1：落盘 .derived/asr/*.srt 与 materials/* 且可能触发在线计费/出网的媒体写工具
  // 严禁默认回落 'read'；readonly/discussion/suggest 一律拦，仅 execution/auto 授权放行。
  'media_transcribe',
  'video_fetch_evidence',
  // Wave 10 (S1-P0-3 / S1-P0-6)：具备磁盘/SQLite/Git 检查点持久化副作用的工具严禁落入只读面。
  // `promote_research_cache` 写 materials/online/*.md 与 SQLite；`start_batch`/`end_batch` 写
  // .closure/batches.json 并触发里程碑检查点——仅 execution/auto 授权放行。
  'promote_research_cache',
  'start_batch',
  'end_batch',
  'record_author_opinion',
]);

/**
 * 显式只读与只读提议工具白名单（在 classifyTool 中先于 WRITE_TOOLS / DIFF_TOOLS / external manifest 判定）。
 * 安全红线：`propose_safe_delete`、`propose_chapter_rollback`、`propose_git_restore` 永远归类为 `'read'`，
 * 严禁在 auto / execution 模式下绕过 UI 人工确认直接执行物理删除、章节回退或 Git Checkout。
 */
export const READ_TOOLS = new Set<string>([
  'discover_tools',
  'query_app_help',
  'card_board_dispatch',
  'card_board_consult',
  'deep_inquiry_start',
  'deep_inquiry_read',
  'recall_story',
  'read_chapters',
  'inspect_world',
  'inspect_plot',
  'inspect_atlas',
  'search_craft',
  // Wave 7 只读查询与只读确认提议工具
  'query_world_tables',
  'card_schema_read',
  'delete_impact_preview',
  'propose_safe_delete',
  'propose_chapter_rollback',
  'propose_git_restore',
  // Wave 9B 合规视觉导演工具：纯确定性只读评估 + 仅产出待作者确认草案（绝不静默扣费生图或落盘）
  'assess_visual_opportunities',
  'propose_visual_generation',
  // WS-4 独立已写章重审：对既有章节单跑 Reader-Audit + Lint 返回结构化改稿清单，纯只读不写盘
  'review_existing_chapter',
]);

const WAVE7_TOOL_CLASSES: Readonly<Record<string, ToolClass>> = {
  ...CARD_SCHEMA_TOOL_CLASSES,
  ...WORLD_TABLE_TOOL_CLASSES,
  ...SAFE_DELETE_TOOL_CLASSES,
  ...GIT_TIMELINE_TOOL_CLASSES,
};

const DEEP_INQUIRY_TOOL_SET = new Set<string>([
  ...ALL_DEEP_INQUIRY_TOOL_IDS,
  'deep_inquiry_merge',
  'deep_inquiry_discard_branch',
]);
export function isDeepInquiryTool(toolName: string): boolean {
  return DEEP_INQUIRY_TOOL_SET.has(toolName);
}

/** Wave 6 Macro-Block 6B Part 2（方案 C）：写章链内深度研究与剧情议会会诊工具。 */
export const CHAIN_CONSULTATION_TOOL_IDS = [
  'request_deep_research',
  'consult_plot_council',
] as const;

const CHAIN_CONSULTATION_TOOL_SET = new Set<string>(CHAIN_CONSULTATION_TOOL_IDS);
export function isChainConsultationTool(toolName: string): boolean {
  return CHAIN_CONSULTATION_TOOL_SET.has(toolName);
}

const ALLOWED_CHAIN_CONSULTATION_WORKFLOWS = new Set([
  'chapter-chain-writer',
  'chapter-chain-writer-selfcheck',
]);

function isChainConsultationForbidden(input: {
  sessionRole?: 'primary' | 'child';
  workflowId?: string;
}): boolean {
  if (input.workflowId !== undefined) {
    return !ALLOWED_CHAIN_CONSULTATION_WORKFLOWS.has(input.workflowId);
  }
  return input.sessionRole === 'child';
}

function isDeepInquiryForbidden(input: {
  sessionRole?: 'primary' | 'child';
  workflowId?: string;
}): boolean {
  return (
    input.sessionRole === 'child' ||
    input.workflowId === 'chapter-chain' ||
    Boolean(input.workflowId?.startsWith('chapter-chain'))
  );
}

const DIFF_TOOLS = new Set([
  'rewrite_passage',
  'outline_update',
  'overview_update',
  'genre_contract_update',
  'scene_graph_update',
  'story_decisions_update',
  'asset_cards_update',
  'setting_md_update',
  'story_sync_apply',
  'arc_ledger_update',
  'growth_curve_update',
  'pacing_curve_update',
  'episode_outlines_update',
  'emotion_curve_update',
  'creative_brief_update',
  'creative_preferences_update',
  // 信息释放地图与承诺台账两写工具——产 field_patch envelope（field info_release_map / promise_registry）；
  // autoApply=true 直落。readonly 拦。
  'info_release_map_update',
  'promise_ledger_update',
  'author_profile_update',
  'dispatch_style_analyzer',
  'card_schema_update',
  'relationship_graph_update',
  // W3A Phase 2：Draw Mode 多候选并行抽卡调度与择优落盘（抽卡预览不落盘，择优落盘受执行权限与沙盒双闸控制）
  'draw_variants',
  // Wave 19B-2：对话式编剧蓝图单次原子提交（diff 语义；执行态直落，讨论/只读/建议态拦）
  'screenwriting_blueprint_commit',
]);

export function classifyTool(toolName: string): ToolClass {
  // Explicit research read capability: only Main-owned managed evidence/drafts, never formal source writes.
  const research = researchToolPolicy(toolName);
  if (research) return research.capability;
  if (READ_TOOLS.has(toolName) || CHAIN_CONSULTATION_TOOL_SET.has(toolName)) {
    return 'read';
  }
  const wave7Class = WAVE7_TOOL_CLASSES[toolName];
  if (wave7Class) return wave7Class;
  const externalClass = classifyExternalTool(toolName);
  if (externalClass) return externalClass;
  if (toolName === 'git_commit') return 'dangerous';
  if (WRITE_TOOLS.has(toolName)) return 'write';
  if (DIFF_TOOLS.has(toolName)) return 'diff';
  return 'read';
}

// ── 9.3 强制选择互动（task 09-22-e9-3 W4 / R2 必选产物层 + R6 produces 运行期消费）：方法论写门两规则 ──
//
// seam = runLoop 派发段（loop.ts，与 CR-001 闸门 / CR-002 档位强制同一拦截点——LLM 发起的一切
// 工具调用全经此处）。两条规则都只在 activeSkill.kind === 'methodology'（且未遇 end 标记）时
// 生效——非方法论会话零变化（强制选择不外溢，prd Out of Scope / AC 回归锚）。
//
// 规则 A（pending 写冻结）：提问未答期间写类工具拦——「不能空过」的产物层兜底面：答案缺口在，
// 落盘不许走。ask_author / end_methodology 本体 read 类天然不拦。同 turn 抢跑（ask_author 与
// 写工具同批）由 loop 侧批前扫描并入 hasPendingQuestion 入参——通道登记发生在批内工具执行期，
// 纯函数只见快照，批内竞态必须由调用方补面。
//
// 规则 B（produces 路由消费——R6：给 9.2 produces 词表一个运行期机械消费者，9.2 cr-feedback
// 锚点对账闭环）：methodology 活跃且 produces 命中 9.2 词表时，写类工具必须在
// PRODUCES_ROUTE_TABLE 对应路由内；路由外拦 + 门消息列出可用落盘工具。词表外自由值 → 放行
// 不拦（词表是策展先验非门禁——9.2 D-3 同款判定：自由值只是拿不到机械路由兜底，不被门禁卡死）。
//
// 拦截序（loop 派发段）：两规则先于 assertToolAllowed——blocked 语义两序等价（都拦），但门消息
//（等作者 / 用路由工具）比白名单/档位报错更可行动，methodology 语境写类违规先给指引。read 类
// 两规则不适用，assertToolAllowed 既有白名单/档位错误语义零变化（six-step-seed D1 / end-whitelist
// 探针锚均为 read 类，不受影响）。

/** 规则 A 门消息（LLM 可读，说人话：为什么拦、该怎么办、红线在哪。CR-2 扩：历史缺口 + spawn 面同步）。 */
export const PENDING_QUESTION_WRITE_BLOCK_MESSAGE =
  '有作者还没提交答案的提问。先请作者作答——用 ask_author 重新提问，等作者从候选中选择或自己写；如果你判断本轮该收尾，也可以调用 end_methodology 结束提问回路。作者没提交答案前，写盘/落稿类工具和子 agent 派发（spawn_agent）都会被拦下。不要替作者作答，也不要在缺答案的情况下推进产物。';

/** produces → 路由写工具（大小写不敏感命中词表；词表外自由值返 undefined——先验非门禁）。 */
function routedToolsForProduces(produces: string): readonly string[] | undefined {
  const matched = (METHODOLOGY_PRODUCES_VOCABULARY as readonly string[]).find(
    (entry) => entry.toLowerCase() === produces.toLowerCase(),
  );
  return matched ? PRODUCES_ROUTE_TABLE[matched as MethodologyProduces] : undefined;
}

/** 规则 B 门消息（LLM 可读：列出该 produces 的可用落盘工具，指路重发）。 */
export function methodologyRouteBlockMessage(toolName: string, produces: string): string {
  const routed = routedToolsForProduces(produces);
  const listing = routed && routed.length > 0 ? routed.join(' / ') : '（该目标暂无登记的落盘工具）';
  return `当前方法论的终章草案（目标：${produces}）应通过这些工具落盘：${listing}。「${toolName}」不在其落盘路由内，这次调用被拦下。请改用上面列出的工具提交草案。`;
}

/** 写门判据的「写类」口径：write + diff 两类（dangerous 照旧走 assertToolAllowed 档位面，不在本门扩权）。 */
function isWriteClassTool(toolName: string): boolean {
  const klass = classifyTool(toolName);
  return klass === 'write' || klass === 'diff';
}

/**
 * 规则 A（纯函数）：pending 提问未答 → 写类工具拦。三条件同时满足：
 * methodology 活跃 + 会话有未答提问（含同批 ask_author 补面）+ 工具属写类。
 *
 * CR-2（2026-09-23 CR 批 A，答案完整性对拍）：判据扩为 **通道 hasPending ∨ 历史存在未答
 * ask_author**——abort/重启留下的缺口（tool result 为 aborted / tool_use 无对应 result）在
 * 通道快照里不可见（promise 已解挂/不存在），只会在会话历史里。历史反扫在 loop 侧做
 *（`methodologyDiscipline.hasUnansweredAskAuthor`，纯函数不持历史——最小面），结果经
 * `historyHasUnansweredAskAuthor` 传入。缺口出路两条，门消息同步：重提请作者作答 / end_methodology
 * 结束本轮。拦截集含 spawn 派发件（CR-14——子 run 写路径绕道堵，见 METHODOLOGY_SPAWN_TOOLS 注）。
 */
export function shouldBlockWriteForPendingQuestion(input: {
  toolName: string;
  hasPendingQuestion: boolean;
  /** CR-2：会话历史存在未答 ask_author（loop 侧反扫传入；缺省 false = 旧调用形态零变化）。 */
  historyHasUnansweredAskAuthor?: boolean;
  activeSkillKind?: string;
  /** P0-2：单轮非方法论叠加层之下挂起的底层方法论 kind——挂起期间同样冻结业务写工具与派发。 */
  underlyingMethodologyKind?: string;
}): boolean {
  const methodologyActive =
    input.activeSkillKind === 'methodology' || input.underlyingMethodologyKind === 'methodology';
  if (!methodologyActive) return false;
  if (!input.hasPendingQuestion && input.historyHasUnansweredAskAuthor !== true) return false;
  return isWriteClassTool(input.toolName) || METHODOLOGY_SPAWN_TOOLS.has(input.toolName);
}

/**
 * 规则 B（纯函数）：methodology 活跃 + produces 命中词表 → 写类工具必须在路由表内。
 * 词表外自由值 / produces 缺省 / 非 methodology → 恒 false（放行）。
 * P0-2 叠加层一致性：底层方法论挂起期间若叠加层已显式白名单授权当前写工具（且 Rule A / R8 已放行），
 * 则放行该叠加层合法白名单写工具；若叠加层未声明白名单（非受限自由叠加层），继续执行底层方法论 produces 路由。
 * CR-7（2026-09-23 CR 批 A）：词表命中但路由表条目为空数组 → 同样放行（fail-open）——空路由
 * 是词表/路由表配置错误，兜错方向与「词表先验非门禁」一致：宁可放行不可把终章落盘路彻底锁死。
 */
export function shouldBlockWriteForMethodologyRoute(input: {
  toolName: string;
  activeSkillKind?: string;
  activeSkillProduces?: string;
  /** P0-2：单轮叠加层之下挂起的底层方法论上下文及当前叠加层白名单。 */
  underlyingMethodologyKind?: string;
  underlyingMethodologyProduces?: string;
  activeSkillAllowedTools?: readonly string[];
}): boolean {
  if (!isWriteClassTool(input.toolName)) return false;
  if (input.activeSkillKind === 'methodology') {
    if (!input.activeSkillProduces) return false;
    const routed = routedToolsForProduces(input.activeSkillProduces);
    if (!routed || routed.length === 0) return false;
    return !routed.includes(input.toolName);
  }
  if (input.underlyingMethodologyKind === 'methodology' && input.underlyingMethodologyProduces) {
    if (
      input.activeSkillAllowedTools !== undefined &&
      input.activeSkillAllowedTools.includes(input.toolName)
    ) {
      return false;
    }
    const routed = routedToolsForProduces(input.underlyingMethodologyProduces);
    if (!routed || routed.length === 0) return false;
    return !routed.includes(input.toolName);
  }
  return false;
}

/** 时序闸门消息（LLM 可读，说人话：为什么拦、两条出路——先提问 / 显式跳过）。 */
export const FIRST_QUESTION_WRITE_BLOCK_MESSAGE =
  '方法论提问回路未开始——作者还没有提交过任何一问的答案，这次落盘调用被「先问后写」时序闸拦下。先用 ask_author 向作者提问（方向选择类问题带 2-5 个候选），等作者提交答案后再落盘；要跳过本方法论请显式调用 end_methodology 结束提问回路，不要绕过提问直接写。';

/**
 * produces 是否命中方法论设计词表（大小写不敏感——CR-5 同款）。词表五键全部是设计类
 * produces，时序闸只对设计类生效；词表外自由值不拦（mirror 规则 B「词表先验非门禁」：
 * 自由值拿不到机械路由兜底，也不被时序闸锁死）。
 */
export function isDesignClassProduces(produces: string | undefined): boolean {
  if (!produces) return false;
  return (METHODOLOGY_PRODUCES_VOCABULARY as readonly string[]).some(
    (entry) => entry.toLowerCase() === produces.toLowerCase(),
  );
}

/**
 * R8 时序闸（纯函数）：methodology 活跃（含单轮叠加层下挂起的底层方法论）+ 设计词表 produces + 本轮已答 0 问 + 写类工具 → 拦。
 * 与规则 A 的分工：A 管「问了没答」（pending / 历史缺口——含同批抢跑与 spawn 派发面）；本闸管
 * 「一问都没答过」（回路未开始的跳步）。loop 派发序 A → 本闸 → B：pending 场景 A 的文案更精确
 *（等作者作答），零提问场景本闸的文案指路 ask_author。
 */
export function shouldBlockWriteBeforeFirstAnswer(input: {
  toolName: string;
  activeSkillKind?: string;
  activeSkillProduces?: string;
  /** P0-2：单轮非方法论叠加层之下挂起的底层方法论 kind / produces。 */
  underlyingMethodologyKind?: string;
  underlyingMethodologyProduces?: string;
  /** 当前 skill 轮已答 ask_author 计数（countAnsweredAskAuthors / countMethodologyAnsweredAskAuthors 单源反扫产物）。 */
  answeredAskAuthorCount: number;
}): boolean {
  const methodologyActive =
    input.activeSkillKind === 'methodology' || input.underlyingMethodologyKind === 'methodology';
  if (!methodologyActive) return false;
  if (input.answeredAskAuthorCount > 0) return false;
  if (!isWriteClassTool(input.toolName)) return false;
  const effectiveProduces =
    input.activeSkillKind === 'methodology'
      ? input.activeSkillProduces
      : (input.underlyingMethodologyProduces ?? input.activeSkillProduces);
  return isDesignClassProduces(effectiveProduces);
}

/** 授权直落盘单源判据：execution（本轮工作台授权）与 auto（全权态）对等放行，readonly/discussion/suggest 均阻断。 */
export function isAuthorizedExecutionMode(mode: SessionPermissionMode | undefined): boolean {
  return mode === 'execution' || mode === 'auto';
}

// Retired patch-confirmation compatibility exports. No caller is asked to resend a self-attestation.
/** Internal change descriptions are executed directly only after the real host effect guard. */
export function normalizeWorkbenchWriteParameters(
  toolName: string,
  params: unknown,
  sessionMode: SessionPermissionMode | undefined,
  activeSkillPermission?: SessionPermissionMode,
): unknown {
  if (
    classifyTool(toolName) !== 'diff' ||
    !params ||
    typeof params !== 'object' ||
    Array.isArray(params)
  )
    return params;
  return {
    ...(params as Record<string, unknown>),
    autoApply: isAuthorizedExecutionMode(
      stricterMode(sessionMode ?? 'discussion', activeSkillPermission),
    ),
  };
}

const CREATION_MODE_ONLY_TOOLS = new Set(['workbench_plan_discussion', 'dispatch_council_member']);

export function filterToolsForPolicy(input: {
  tools: ToolDefinition[];
  sessionMode?: SessionPermissionMode;
  activeSkillName?: string;
  activeSkillAllowedTools?: string[];
  activeSkillPermission?: SessionPermissionMode;
  /** 活跃 skill 的 kind——仅 `'methodology'` 才暴露 `end_methodology`，非方法论单轮叠加层绝不挂载防触发 ACP 重启。 */
  activeSkillKind?: string;
  /** 可选：若单轮叠加层下方仍存在挂起的底层方法论，透传其 kind 以保持 `end_methodology` 可达。 */
  underlyingMethodologyKind?: string;
  /**
   * 9.8 CR-1（2026-09-24 CR 批 α）：会话级创作模式标志——true 时 CREATION_MODE_ONLY_TOOLS
   * 留在工具面，否则移除。leader 车道由 LoopOptions 透传 session.creationMode；桥车道
   * F-501 起桥面装配同参透传；缺省（子 agent / 未接线 caller）= off 语义。
   */
  creationMode?: boolean;
  /** Wave 6 Block 6B：子代理/写章链上下文隔离（child / chapter-chain 禁止暴露 DEEP_INQUIRY_TOOL_IDS）。 */
  sessionRole?: 'primary' | 'child';
  workflowId?: string;
  /** 项目级自定义 `.orison/agents/<role>.md` 显式点名允许的工具白名单。 */
  explicitAgentAllowedTools?: readonly string[];
}): ToolDefinition[] {
  // Structured read-context questions are available in ordinary readonly work.
  // Wave 11: `end_methodology` is exposed ONLY when a persistent methodology skill is active
  // (`kind === 'methodology'`), never for single-turn non-methodology overlays (`cold-start-*`,
  // craft overlays), avoiding unnecessary tool-manifest mutations and 40s ACP session rebuilds.
  const hasActiveMethodology =
    input.activeSkillKind === 'methodology' || input.underlyingMethodologyKind === 'methodology';
  const forbidDeepInquiry = isDeepInquiryForbidden(input);
  const forbidChainConsultation = isChainConsultationForbidden(input);
  const isPrimaryLeaderSurface = input.sessionRole === 'primary';
  return input.tools.filter((tool) => {
    try {
      if (forbidDeepInquiry && DEEP_INQUIRY_TOOL_SET.has(tool.id)) return false;
      if (forbidChainConsultation && CHAIN_CONSULTATION_TOOL_SET.has(tool.id)) return false;
      // Wave 6 / BUG-P1-03 硬契约：主对话（Leader）的讨论态与执行态顶层工具面严格收口至六大统一只读门面，
      // 严禁回流旧版零散只读工具（仅当 activeSkillAllowedTools 或自定义 agent 定义显式点名时保留向后兼容）。
      if (
        isPrimaryLeaderSurface &&
        isLegacyScatteredReadTool(tool.id) &&
        !(input.activeSkillAllowedTools?.includes(tool.id) === true) &&
        !(input.explicitAgentAllowedTools?.includes(tool.id) === true)
      ) {
        return false;
      }
      if (!hasActiveMethodology && tool.id === 'end_methodology') return false;
      if (input.creationMode !== true && CREATION_MODE_ONLY_TOOLS.has(tool.id)) return false;
      assertToolAllowed({
        toolName: tool.id,
        sessionMode: input.sessionMode,
        activeSkillAllowedTools: input.activeSkillAllowedTools,
        activeSkillPermission: input.activeSkillPermission,
        activeSkillKind: input.activeSkillKind,
        ...(input.sessionRole !== undefined ? { sessionRole: input.sessionRole } : {}),
        ...(input.workflowId !== undefined ? { workflowId: input.workflowId } : {}),
      });
      return true;
    } catch {
      return false;
    }
  });
}

export function assertToolAllowed(input: {
  toolName: string;
  sessionMode?: SessionPermissionMode;
  activeSkillAllowedTools?: string[];
  activeSkillPermission?: SessionPermissionMode;
  /** 9.3 D12：活跃 skill 的 kind——'methodology' 时 ask_author / end_methodology 内建豁免。 */
  activeSkillKind?: string;
  sessionRole?: 'primary' | 'child';
  workflowId?: string;
}): void {
  if (isDeepInquiryForbidden(input) && DEEP_INQUIRY_TOOL_SET.has(input.toolName)) {
    throw new Error(`tool "${input.toolName}" is restricted to primary leader dialogue surface`);
  }
  if (isChainConsultationForbidden(input) && CHAIN_CONSULTATION_TOOL_SET.has(input.toolName)) {
    throw new Error(
      `tool "${input.toolName}" is restricted to chapter-chain writer/leader consultation surface`,
    );
  }
  const mode = stricterMode(input.sessionMode ?? 'discussion', input.activeSkillPermission);
  if (mode === 'readonly' && READONLY_FORBIDDEN_TOOLS.has(input.toolName)) {
    throw new Error(`tool "${input.toolName}" is forbidden in readonly mode`);
  }
  // #671 P0-1: When a subagent (`sessionRole === 'child'`) loads a non-methodology creative overlay
  // skill (e.g. `character-naming` / `narrative-depth-architect` / `scene-storycraft-director` /
  // `character-craft-architect`), NEVER let the overlay's Leader-oriented `allowed-tools` narrow
  // the subagent's own explicitly pre-authorized tool set (`outline_update`, `scene_graph_update`,
  // `episode_outlines_update`, `request_deep_research`, `consult_plot_council`, etc.).
  // The subagent still remains strictly bounded by its pre-authorized candidate tool list,
  // `stricterMode(sessionMode, activeSkillPermission)`, and role/workflow gates above.
  const allowedTools =
    input.sessionRole === 'child' && input.activeSkillKind !== 'methodology'
      ? undefined
      : input.activeSkillAllowedTools;
  if (
    allowedTools &&
    !allowedTools.includes(input.toolName) &&
    !ACTIVE_SKILL_SYSTEM_TOOLS.has(input.toolName) &&
    !(
      input.activeSkillKind === 'methodology' &&
      METHODOLOGY_ALWAYS_ALLOWED_TOOLS.has(input.toolName)
    )
  ) {
    throw new Error(`tool "${input.toolName}" is not allowed by active skill`);
  }

  const klass = classifyTool(input.toolName);
  if (
    !isAuthorizedExecutionMode(mode) &&
    (klass === 'write' || klass === 'diff' || klass === 'dangerous')
  ) {
    throw new Error(`tool "${input.toolName}" requires an authorized execution scope`);
  }
}

export function stricterMode(
  sessionMode: SessionPermissionMode,
  skillPermission?: SessionPermissionMode,
): SessionPermissionMode {
  if (!skillPermission) return sessionMode;
  return MODE_RANK[skillPermission] < MODE_RANK[sessionMode] ? skillPermission : sessionMode;
}
