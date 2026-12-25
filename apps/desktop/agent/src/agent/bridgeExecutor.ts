import { randomUUID } from 'node:crypto';
import type {
  AgentBehaviorMode,
  CanonicalVisualEvidence,
  GenerationLane,
  GenerationMessage,
  ModelProtocol,
  ThinkingControl,
} from '@closure/shared-contracts';
import { toolInputJsonSchema } from '../tool/jsonSchema';
import {
  buildVisualEvidenceInlineImages,
  clampSessionInlineImages,
  formatCanonicalVisualEvidenceTextBlock,
  normalizeCanonicalVisualEvidence,
} from '../nodes/visual-canon-evidence';
import type {
  AgyBridgeNoticeData,
  SessionMessage,
  StreamDeltaData,
  ToolDefinition,
} from '../types';
import type { GenerationDelta, GenerateTextUsage } from '../provider/ipc-provider';
import { filterToolsForPolicy, type SessionPermissionMode } from '../runtime/toolPolicy';
import { compileDialogueAndInquiryRulesSummary } from '../writing-rules/projectRulesLoader';
import { logger } from '../logger';

/**
 * 排除表（语义反转后的唯一策展面）：registry 全集里不上桥面的件，逐件文档化理由
 * （= design §7 差异表 / AC3 对拍基线的代码侧单源——新增排除必须先有文档化理由）。
 * 漂移护栏：bridgeExecutor.test.ts 钉死「BRIDGE_TOOL_FACE = registerBuiltinTools 全注册
 * id 集 − 本表」——新增注册件不更新面/排除表即红，逼一次显式决策。
 *
 * **F-501（2026-09-25，task 09-25-bridge-methodology-loop-parity）起本表为空**：桥面 =
 * registry 全集，双车道工具面对等收官。此前六件排除的决议档案（revert 前先读）：
 *   - skill / skill_resource_list / skill_resource_read：旧理由 = skill VM confirm UI 回路
 *     缺失 + shell 同名 handler 只读实现。勘误：skill 工具加载路径零 requestConfirmation
 *     （skill.ts execute 全文无 emitConfirmation）；三件均为本地件，桥本地分派走 agent
 *     registry 定义（getLocalToolDefinition 命中在 handleToolExecute 之前——shell 只读
 *     handler 不在路径上）。入面后 metadata.activeSkill → jsonl + record 会话级收窄
 *     （agyBridge.ts 预埋消费）。
 *   - ask_author / end_methodology：旧理由 = 提问通道只在 leader runLoop 车道接线。
 *     F-501 修复 = ToolContext 经 SkillExecutorRef.questionChannel 接线（桥 ctx 同源）+
 *     面装配按 activeSkill.kind 门控（filterToolsForPolicy 反向过滤对等）+ 闸1b kind 豁免
 *     （D12 防死锁对等）。详 research/w1-ask-author-bridge.md。
 *   - dispatch_council_member：旧理由 = 桥无协议段治理。勘误：协议段经 buildMainRunConfig
 *     注入（councilSegment creationMode 门控），桥 systemPrompt 消费同一产物——唯一缺口是
 *     面装配不透传 creationMode，本批补齐（filterToolsForPolicy CREATION_MODE_ONLY_TOOLS
 *     门在桥面对等生效：creationMode off 恒剔，on 留面）。
 */
export const BRIDGE_TOOL_FACE_EXCLUSIONS: readonly string[] = [];

/**
 * Tier 1（首发策展层）：桥原生收尾 + 写章派发 + Wave 6 六大统一只读检索门面 + 研究两件。
 * 38 个历史散只读工具已于 W3A 退役下沉至内部委托层，主对话桥面严格收口至六大统一门面。
 */
export const BRIDGE_TOOL_FACE_TIER1: readonly string[] = [
  'present_result',
  'write_chapter',
  // Wave 6 六大统一只读检索门面（取代全部 38 个历史散只读工具）。
  'recall_story',
  'read_chapters',
  'inspect_world',
  'inspect_plot',
  'inspect_atlas',
  'search_craft',
  // 研究两件（近邻撞名注意：agy 内置是 search_web，词序互反——描述已写清归属）。
  'web_search',
  'wiki_search',
];

/** Tier 2（W5 入面）：diff 家族（产人审 envelope——三道闸重建 + envelope 经桥消息流路由）。 */
export const BRIDGE_TOOL_FACE_TIER2: readonly string[] = [
  'outline_update',
  'overview_update',
  'memory_update',
  'scene_graph_update',
  'info_release_map_update',
  'promise_ledger_update',
  'genre_contract_update',
  'rewrite_passage',
  'setting_md_update',
  'asset_cards_update',
];

/**
 * 对等扩面件（Tier1/Tier2 之外的公开 registry 全集件，排除 38 个已退役内部旧读委托）。
 * 顺序 = builtin.ts 注册序（漂移护栏按集合对拍，顺序非契约）。
 */
export const BRIDGE_TOOL_FACE_PARITY: readonly string[] = [
  // 代理件。
  'write_file',
  'assess_visual_opportunities',
  'propose_visual_generation',
  'studio_prompt_edit',
  'chapter_write',
  'story_decisions_update',
  'list_stale_fields',
  'dismiss_stale_fields',
  'query_app_help',
  'write_world_events',
  'amend_world_state',
  'materialize_chapter_summary',
  'record_episode_mentions',
  'degrade_episode_mentions',
  'arc_ledger_update',
  'record_arc_audit',
  'growth_curve_update',
  'pacing_curve_update',
  'emotion_curve_update',
  'episode_outlines_update',
  'creative_brief_update',
  'creative_preferences_update',
  'author_profile_update',
  'feedback_ledger_write',
  'git_status',
  'git_log',
  'git_commit',
  'git_diff',
  'wiki_read',
  'web_fetch',
  'render_page',
  'parse_document',
  'analyze_image',
  'promote_research_cache',
  'save_craft_doc',
  'story_sync_apply',
  'request_style_input',
  'configure_writing_style_and_rules',
  'review_episode_batch',
  'run_audit_rescue',
  'sync_chapter_state',
  'review_existing_chapter',
  'relationship_graph_apply',
  // 本地编排/子代理/批量/方法论/skill 族件。
  'spawn_agent',
  'spawn_agent_bg',
  'bg_tasks_status',
  'bg_task_result',
  'bg_task_cancel',
  'request_world_amendment',
  'start_batch',
  'batch_status',
  'end_batch',
  'set_participation_gear',
  'dispatch_researcher',
  'dispatch_story_planner',
  'dispatch_episode_planner',
  'dispatch_asset_architect',
  'dispatch_style_analyzer',
  'dispatch_council_member',
  'ask_author',
  'end_methodology',
  'skill',
  'skill_resource_list',
  'skill_resource_read',
  // Stage 2（Misaka v0.19.29）：CardOwner 通用并行拆卡看板 + R40 已完成卡只读追问。
  'card_board_dispatch',
  'card_board_consult',
  // Atlas 读写与同步工具（5 件；只读 5 件已收口至 inspect_atlas）+ 后台子代理续跑（1 件）。
  'atlas_edit',
  'atlas_operation',
  'atlas_sync_propose',
  'atlas_sync_review',
  'atlas_sync_apply',
  'bg_task_resume',
  // 浏览器与音视频研究证据工具（10 件）。
  'browser_start',
  'browser_observe',
  'browser_action',
  'browser_close',
  'browser_list',
  'media_observe',
  'media_subtitles',
  'media_transcribe',
  'research_media_candidate',
  'video_fetch_evidence',
  // 工作台受控草稿/讨论/执行请求（7 件）。
  'workbench_read',
  'workbench_read_discussion',
  'workbench_request_execution',
  'workbench_write_draft',
  'workbench_read_draft',
  'workbench_discover_drafts',
  'workbench_plan_discussion',
  'deep_inquiry_start',
  'deep_inquiry_read',
  'deep_inquiry_apply',
  'deep_inquiry_steer',
  'deep_inquiry_plan_change',
  'deep_inquiry_decide',
  'deep_inquiry_control',
  'deep_inquiry_merge',
  'deep_inquiry_discard_branch',
  'request_deep_research',
  'consult_plot_council',
  // Wave 7：设定卡 Schema/关系图（3 件）、自定义世界系统表（3 件）、安全删除/回退只读提议（3 件）、时间线里程碑与恢复只读提议（2 件）。
  'card_schema_read',
  'card_schema_update',
  'relationship_graph_update',
  'query_world_tables',
  'world_table_define',
  'world_table_mutate',
  'delete_impact_preview',
  'propose_safe_delete',
  'propose_chapter_rollback',
  'git_create_checkpoint',
  'propose_git_restore',
  // W3A：渐进工具披露、多候选抽卡、跨全书安全实体重命名（3 件）。
  'discover_tools',
  'draw_variants',
  'safe_entity_rename',
  // Wave 19B-2：对话式编剧蓝图原子提交与 Hindsight 作者创作意见沉淀（L2 按需披露）。
  'screenwriting_blueprint_commit',
  'record_author_opinion',
];

/**
 * 全量桥面（Tier 1 + Tier 2 + 对等扩面 = registry 全集 − 排除表，F-501 起 95 件 = 全集；
 * 排除表现为空，见其决议档案）。read_file 入面（F4b）时与 agy 内置同名读文件工具并存，
 * 曾靠描述归属句 + 桥指令硬禁令双面消歧（MCP 派发器 ServerName+ToolName 本就分命名
 * 空间，技术上无冲突）。09-19 白名单落地后桥 spawn 恒挂声明式 agent，消歧文案随 W5
 * 瘦身移除（CR-21 收口：不改名）。
 *
 * 可见性门（与 HTTP 车道 filterToolsForPolicy 对等，bridgeFaceToolIds 装配时生效）：
 *   - ask_author / end_methodology 仅 activeSkillKind==='methodology' 时在面（CR-3 反向过滤）；
 *   - dispatch_council_member 仅 creationMode===true 时在面（9.8 CR-1 CREATION_MODE_ONLY_TOOLS）；
 *   - allowedTools 白名单收窄（ACTIVE_SKILL_SYSTEM_TOOLS / METHODOLOGY_ALWAYS_ALLOWED 豁免同源）。
 *
 * ⚠️ 归因纠正（2026-09-19 F8 真机实证）：零工具 agent **没有**把内置工具面从桥会话
 * 模型侧清零——agy 1.2.2 实测挂 agent（日志 agent=true、system prompt 被整体替换、
 * input tokens 腰斩）时内置工具仍可调用、可执行（`find_by_name` 在默认无头权限下执行
 * 成功并逐字回读随机标记文件名）。`--agent` 的真实效果 = 替换 system prompt + **收窄**
 * 内置工具面（收窄但未清零）；「出现内置工具步 ⇒ agent 未加载」不成立，工具步与加载
 * 状态**无因果关系**。故本面策展是给模型铺正路，不是「同名词机制性不存在」的兜底。
 * 证据：task 09-19-agy-toolface-fix-batch research/f8-builtin-tool-stream-signal.md §4/§5。
 */
export const BRIDGE_TOOL_FACE: readonly string[] = [
  ...BRIDGE_TOOL_FACE_TIER1,
  ...BRIDGE_TOOL_FACE_TIER2,
  ...BRIDGE_TOOL_FACE_PARITY,
];

/**
 * 工具描述写作域措辞改写（w0-findings §8 基线——剥离工作台/产品名/实现词，保持真实
 * 用途；MCP 描述逐字进模型上下文与 agy 侧缓存 json）。未列出的工具沿用 registry 描述
 * （既有描述已按「作用视角说人话」纪律书写——agent-tools spec）。
 */
export const BRIDGE_TOOL_DESCRIPTION_OVERRIDES: Readonly<Record<string, string>> = {
  present_result:
    '呈现结果并声明本轮结束。每次你向用户呈现结果、停下来等回应前，必须调用此工具声明这次停下的性质：' +
    '等待用户确认（awaiting_intent_confirmation=true）或本轮已完成（false）。' +
    // 「呈现性回复文字」限定（09-20 R12 残留措辞，F16 同族）：旧承重词「正文」可被模型
    // 后向推导出「章节正文写在对话里」的旧授权。措辞家族四处同步（agents.ts 桥 agent
    // body / 本覆写 / present-result.ts 工具描述 / workflow.ts interaction 能力段〔后两处
    // HTTP 车道可见，09-20 check 阶段统一〕），改文案四处同改。
    '呈现给用户看的呈现性回复文字（讨论/说明/评审等，不含章节正文/改稿产物）必须写在调用本工具的同一条消息里。',
  write_chapter:
    '为指定章节触发完整写作流程：编译写作简报 → 生成初稿 → 同步故事档案 → 五维审核 → 定稿路线判定与修订闭环。' +
    '只回摘要（标题/字数/判定结论）。写作简报传本章目标/参数/信息控制/节奏/禁写/情绪目标。',
};

// ── seam 类型（本地声明——mirror GenerationDelta 先例；shell 实现按导出类型编译）──

/** 桥面工具条目（tools.json 内容原形；inputSchema = toolInputJsonSchema 的 JSON Schema 1:1）。 */
export interface BridgeFaceEntry {
  name: string;
  description: string;
  inputSchema: unknown;
}

/**
 * 桥 turn 内一次工具调用的执行记录（管道 result 回来即达——live 持久化素材）。
 * 生产侧填充缝（CR-17 核实结论：非死字段）：shell `agyBridge.executeBridgeToolCall`
 * 的三道闸结果经 registry `callListener`（BridgeCallRecord——结构兼容本型，含 gate）
 * 直达 executor 的 onToolCall；gate 标记闸门拦截（面外 'face' / 档位 'policy' /
 * 自审 'self-review'），未被拦截的执行无此键。
 */
export interface BridgeToolCallRecord {
  toolId: string;
  arguments?: unknown;
  ok: boolean;
  output?: string;
  error?: string;
  metadata?: Record<string, unknown>;
  /** Wave 9B：工具返回的受控有界正典视觉证据（<=3 张、as-of-T 防剧透）。 */
  canonicalVisualEvidence?: CanonicalVisualEvidence;
  /** 三道闸拦截标记（生产侧 = shell executeBridgeToolCall 经管道调用记录透传）。 */
  gate?: 'face' | 'policy' | 'self-review';
}

/** 桥 turn 运行期相位事件（protocol 层 AgyBridgePhaseEvent 的 seam 同构声明）。 */
export type BridgeTurnPhaseEvent =
  | { kind: 'tool-started'; toolName: string; stepIndex: number }
  // 09-19 工具面修复批 R5：agy 内置工具步（非桥工具族）——「模型离开了桥工具族」的可观测
  // 相位；与 tool-started 分开发（内置工具不是桥件，混进桥相位 = UI 语义错误）。
  | { kind: 'builtin-tool-started'; toolName: string; stepIndex: number }
  // 09-19 工具面修复批 R6（F13）：内置工具**权限软拒**——模型离开桥工具族且该调用被
  // headless 权限系统拦下（与 soft-denied 分开：后者是 MCP 预授权缺失，指向设置页授权）。
  // 工具名/步号可缺席（stderr 兜底信号无步上下文——见 protocol 层相位注）。
  | { kind: 'builtin-tool-denied'; toolName?: string; stepIndex?: number }
  | { kind: 'sendback' }
  | { kind: 'sendback-missed' }
  | { kind: 'stall-nudged' }
  | { kind: 'soft-denied' };

export interface BridgeTurnRequest {
  modelRef: { keyId: string; modelId: string };
  thinking?: ThinkingControl;
  /** 桥 turn 前置 system（不含 appendToolDescriptions——工具描述由 agy 经 MCP 注入）。 */
  system: string;
  messages: GenerationMessage[];
  /** 逻辑会话键（池键派生 `<sessionKey>｜bridge`——G5 W2 去面 hash，面变更不再换进程）。 */
  sessionKey: string;
  /** 桥会话身份（假宿归属 + 注册表键）。 */
  sessionId: string;
  projectDir: string;
  permissionMode: SessionPermissionMode;
  /** 本桥会话工具面（face_update 推帧载荷 + tools.json 冷启动初面）。 */
  face: BridgeFaceEntry[];
  /**
   * F-501：turn 装配时反扫所得 activeSkill 态（可缺）——shell 侧桥会话记录按本值做
   * turn 入口快照覆写（闸1b kind/permission 豁免与收窄对等），见 agyBridgeIpc attach。
   */
  activeSkill?: BridgeFaceActiveSkill;
  /**
   * R8 时序闸：turn 装配时反扫所得当前 skill 轮已答 ask_author 计数（可缺 = 0 语义，老
   * turn 生产者兼容）。shell 桥记录按本值 seed（record.answeredAskAuthorCount），turn 内
   * ask_author 结果 candidate/write 逐次自增（executeBridgeToolCall 执行后同步）——时序闸
   * 「已答 === 0 → 写类拒」的计数态。计数谓词单源 agent 侧 countAnsweredAskAuthors。
   */
  answeredAskAuthorCount?: number;
  /**
   * MR-1 AC-01（execution-path-audit 桥缺口）：规则 A 输入——turn 装配时 questionChannel
   * 现查的挂起提问（可缺 = false 语义，老 turn 生产者兼容）。shell 桥记录按本值 seed
   * （record.hasPendingQuestion）；HTTP 车道对应 loop 派发段 methodology.pendingQuestionAtDispatch。
   */
  hasPendingQuestion?: boolean;
  /**
   * MR-1 AC-01：规则 A 输入——turn 装配时反扫所得历史未答 ask_author（可缺 = false 语义）。
   * seed 后 turn 内 aborted 答案累加（record.historyHasUnansweredAskAuthor）——HTTP 车道每批
   * 重扫全史，桥按 turn 快照 + 增量，语义等价（candidate/write 清挂起、aborted 存缺口）。
   */
  historyHasUnansweredAskAuthor?: boolean;
  /** plan/discuss 档传 true（present_result 收尾强制）；normal/auto 传 false。 */
  requirePresentResult: boolean;
  lane?: GenerationLane;
  onDelta?: (d: GenerationDelta) => void;
  onPhase?: (event: BridgeTurnPhaseEvent) => void;
  /** 工具调用执行记录 live 回调（管道 result 回来即达——executor 即刻持久化消息对）。 */
  onToolCall?: (call: BridgeToolCallRecord) => void;
  signal?: AbortSignal;
}

export interface BridgeTurnOutcome {
  text: string;
  usage?: GenerateTextUsage;
  presentResultCalled: boolean;
  presentResultAwaiting: boolean | undefined;
  sentBack: boolean;
  secondPassMissedPresentResult: boolean;
  /** W4/F-505：是否发生停摆轻推（结果面/测试判据，照 sentBack 先例 executor 不读——可见性走相位事件）。 */
  stallNudged: boolean;
  mcpSoftDenied: boolean;
  bridgeToolCalls: number;
}

export type AgyBridgeTurnFn = (request: BridgeTurnRequest) => Promise<BridgeTurnOutcome>;

/** 同意征询态（missing-consent = 未同意；conflict = 用户 deny/ask 压制）。 */
export type AgyBridgeConsentAskState = 'missing-consent' | 'conflict';

/** 类型化拒绝可承载的全部同意态（turn 生产入口硬门含 declined——CR-27）。 */
export type AgyBridgeConsentErrorState = AgyBridgeConsentAskState | 'declined';

/** shell 注入的模式判定（design §5.1：protocol/同意态/桥面——agent 侧零盘读）。 */
export type AgyBridgeModeDecision =
  | { mode: 'off'; reason?: string }
  | { mode: 'bridge' }
  | { mode: 'rejected'; state: AgyBridgeConsentAskState; conflicts: string[] };

export type AgyBridgeModeResolver = (input: {
  modelRef: { keyId: string; modelId: string };
}) => AgyBridgeModeDecision;

/**
 * 同意类型化拒绝（车道上抛 → 既有 error 事件面；机器可读前缀 mirror
 * project_run_active|heldBy= 结构化拒绝族——W6 UI 波次按前缀消费转同意对话框）。
 * lane 车道只发 missing-consent / conflict（declined 在 shell resolver 即降级 off——
 * AC6 纯文本路径，会话不中断）；**turn 生产入口硬门（CR-27）三态全发**——declined 的
 * 用户选择不得被任何入口绕过（直接调 seam 也拦）。
 * rules 串接：逐条 encodeURIComponent 后 join(';')（CR-7——用户规则原文可含 '|' / ';'
 * 分隔符，未编码则 UI 侧 parse 按分隔符切开 = round-trip 损坏）；消费侧
 * agyBridgeStore.parseAgyBridgeConsentError 对应解码。
 */
export class AgyBridgeConsentRequiredError extends Error {
  readonly bridgeState: AgyBridgeConsentErrorState;
  readonly conflicts: string[];
  constructor(state: AgyBridgeConsentErrorState, conflicts: string[] = []) {
    super(
      state === 'conflict'
        ? `agy_bridge_consent|state=conflict|rules=${conflicts.map((r) => encodeURIComponent(r)).join(';')}`
        : `agy_bridge_consent|state=${state}`,
    );
    this.name = 'AgyBridgeConsentRequiredError';
    this.bridgeState = state;
    this.conflicts = conflicts;
  }
}

// ── 注入 seam（mirror setGenerateTextFn；agentIpc 装配，wiring 测试钉死漏装配）──

let _bridgeTurn: AgyBridgeTurnFn | undefined;
let _modeResolver: AgyBridgeModeResolver | undefined;

export function setBridgeTurnFn(fn: AgyBridgeTurnFn): void {
  _bridgeTurn = fn;
}

export function setAgyBridgeModeResolver(fn: AgyBridgeModeResolver): void {
  _modeResolver = fn;
}

/** 测试缝：清空注入（用例间隔离）。 */
export function __clearBridgeSeamsForTest(): void {
  _bridgeTurn = undefined;
  _modeResolver = undefined;
  _bridgeUsageSink = undefined;
}

/** 测试缝：探针已注入的 turn fn（shell wiring 测试钉死 agentIpc 装配行——删除接线即红）。 */
export function __getAgyBridgeTurnFnForTest(): AgyBridgeTurnFn | undefined {
  return _bridgeTurn;
}

/** 测试缝：探针已注入的模式判定 resolver（同上）。 */
export function __getAgyBridgeModeResolverForTest(): AgyBridgeModeResolver | undefined {
  return _modeResolver;
}

/**
 * 一次桥 turn 的计量记录。结构镜像 model-protocols `GenerationCallRecord`——本包零
 * model-protocols 依赖（mirror GenerationDelta 本地声明先例），shell 装配点把本型直传
 * `dispatchGenerationCallRecord`，结构类型化在装配行编译钉死不漂移（缺字段/类型漂移
 * shell typecheck 即红）。
 *
 * CR-18 两态纪律同族：桥 turn 结果自带 usage（成功在场）——已知则记，未知键 ABSENT
 * （≠0）；totalTokens 缺席不由 input+output 合成。lane 键本缝不产（executor 无 lane
 * 输入，照实 ABSENT）——桥车道归因键 = sessionKey（design m3 双键口径：per-chapter
 * 聚合 session_id ∪ session_key 并查）。
 */
export interface BridgeUsageRecord {
  ts: number;
  /** 桥行恒 'antigravity-cli'（桥 turn = agy CLI 运行时）。 */
  protocol: ModelProtocol;
  keyId: string;
  modelId: string;
  /** 装配点标注（'bridge-dialogue' / 未来链桥 'bridge-chain'）；未标 = ABSENT。 */
  taskType?: string;
  /** agy 会话键（如 `dialogue:<id>`）——桥车道归因键。 */
  sessionKey?: string;
  /** 桥会话身份（假宿归属 + 注册表键）。 */
  sessionId?: string;
  /** 逻辑调用 id——每 turn 一枚（settle 点生成；桥 turn 单 attempt 行自成一组）。 */
  callId?: string;
  stream: boolean;
  success: boolean;
  /** mirror classifyGenerationFailure 词表（abort/auth/quota/timeout/server/other…）；成功行 ABSENT。 */
  errorKind?: string;
  /** 错误摘要（≤500 字符截断——error_message 列口径同族）；成功行 ABSENT。 */
  errorMessage?: string;
  inputTokens?: number;
  outputTokens?: number;
  thinkingTokens?: number;
  cacheReadTokens?: number;
  totalTokens?: number;
  latencyMs: number;
}

export type BridgeUsageSink = (record: BridgeUsageRecord) => void;

/** 模块级缺省未装配——未装时零发射零行为（mirror setGenerationUsageSink 缺省 no-op）。 */
let _bridgeUsageSink: BridgeUsageSink | undefined;

/**
 * 装配/卸载桥 turn 计量 sink（shell `installUsageMeteringProduction` 一次装配——全仓
 * 唯一装配点；测试传 undefined 还原）。发射 best-effort 在发射点兜底（sink 抛错不阻
 * 桥 turn——mirror CR-8 消费者异常隔离纪律）。
 */
export function setBridgeUsageSink(sink: BridgeUsageSink | undefined): void {
  _bridgeUsageSink = sink;
}

/** 测试缝：探针已注入的计量 sink（shell wiring 测试钉死 usageIpc 装配行——删除接线即红）。 */
export function __getBridgeUsageSinkForTest(): BridgeUsageSink | undefined {
  return _bridgeUsageSink;
}

/** 失败行错误摘要上限（error_message 列口径——mirror model-protocols LEDGER_ERROR_MESSAGE_CHAR_CAP）。 */
const BRIDGE_LEDGER_ERROR_MESSAGE_CHAR_CAP = 500;

function truncateForBridgeLedger(value: string): string {
  return value.length > BRIDGE_LEDGER_ERROR_MESSAGE_CHAR_CAP
    ? value.slice(0, BRIDGE_LEDGER_ERROR_MESSAGE_CHAR_CAP)
    : value;
}

/**
 * 桥 turn 失败分类（mirror model-protocols classifyGenerationFailure 词表——本包零
 * model-protocols 依赖，按协议层归一错误契约 duck-type：ProtocolHttpError.status 是
 * 全包统一归一面；abort 判据与 catch 臂 isAbortLike 同源 + 信号状态兜底〔CR-3 同形——
 * kill 级联下 502 先于 abort listener settle 时按 abort 语义归类的镜像〕）。
 * C3.1 复核 CR-3：非 HTTP 形态补 timeout（ProtocolTimeoutError name duck 判）/
 * network（TypeError / cause 链保守判）两族；词表外仍归 'other' 保守直记。
 */
function classifyBridgeTurnError(err: unknown, aborted: boolean): string {
  if (aborted || isAbortLike(err)) return 'abort';
  const status = (err as { status?: unknown } | null)?.status;
  if (typeof status === 'number') {
    if (status === 401 || status === 403) return 'auth';
    if (status === 429 || status === 402) return 'quota';
    if (status === 408) return 'timeout';
    if (status >= 500) return 'server';
    return 'other';
  }
  if (err instanceof Error && err.name === 'ProtocolTimeoutError') return 'timeout';
  if (isBridgeNetworkFamilyError(err)) return 'network';
  return 'other';
}

/**
 * network 保守判（CR-3，mirror model-protocols errors.ts isNetworkFamilyError 判据但
 * 零 import）：fetch 层传输失败形态 = TypeError（'fetch failed'），真实系统调用码嵌在
 * cause 链（undici 连接超时名 ConnectTimeoutError）——本体或 cause 链（深度帽 5，
 * mirror findTimeoutError）上命中 TypeError / ConnectTimeoutError / 传输签名任一即
 * network。签名族与协议层 NETWORK_ERROR_SIGNATURES 同词表（字面量镜像，跨包零依赖
 * 前提下以测试守门对齐）。
 */
const BRIDGE_NETWORK_ERROR_SIGNATURES =
  /fetch failed|ECONNREFUSED|ETIMEDOUT|ECONNRESET|EPROTO|EAI_AGAIN|connect timeout/i;

function isBridgeNetworkFamilyError(err: unknown): boolean {
  let current: unknown = err;
  for (let depth = 0; current instanceof Error && depth < 5; depth += 1) {
    if (current instanceof TypeError || current.name === 'ConnectTimeoutError') return true;
    if (BRIDGE_NETWORK_ERROR_SIGNATURES.test(current.message)) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/** 桥 turn usage → ledger token 字段（条件展开——ABSENT 键不出现，两态纪律）。 */
function bridgeUsageTokenFields(
  usage: BridgeTurnOutcome['usage'],
): Pick<
  BridgeUsageRecord,
  'inputTokens' | 'outputTokens' | 'thinkingTokens' | 'cacheReadTokens' | 'totalTokens'
> {
  return {
    ...(usage?.promptTokens !== undefined ? { inputTokens: usage.promptTokens } : {}),
    ...(usage?.completionTokens !== undefined ? { outputTokens: usage.completionTokens } : {}),
    ...(usage?.thinkingTokens !== undefined ? { thinkingTokens: usage.thinkingTokens } : {}),
    ...(usage?.cacheReadTokens !== undefined ? { cacheReadTokens: usage.cacheReadTokens } : {}),
    ...(usage?.totalTokens !== undefined ? { totalTokens: usage.totalTokens } : {}),
  };
}

// ── 工具面装配（纯函数）──

/**
 * 桥面装配的 activeSkill 态（F-501：与 HTTP 车道 filterToolsForPolicy 入参对齐的最小面）。
 * 数据源 = 会话历史反扫（loop.ts readLatest/resolveLatest——runLoop 启动恢复同源单据），
 * workflow 桥分支在 lane 判定前现算一次透传。
 */
export interface BridgeFaceActiveSkill {
  allowedTools?: string[];
  permission?: SessionPermissionMode;
  kind?: string;
  /** 可选：非方法论单轮叠加层下方存在挂起方法论时透传其 kind 以保持 end_methodology 可达。 */
  underlyingMethodologyKind?: string;
  /**
   * R8 时序闸：活跃 skill 的 produces（设计词表判据——闸纯函数 toolPolicy
   * shouldBlockWriteBeforeFirstAnswer 单源消费）。数据源同三键：历史反扫（workflow 桥分支）
   * 或 skill 工具结果 metadata（桥 record 写侧同步）。面级不消费（filterToolsForPolicy 非
   * 输入）——随封包透传供 gate 层。
   */
  produces?: string;
}

/**
 * G5 W1（2026-09-26）：桥面动态状态契约——filterToolsForPolicy 动态输入集的显式封包，
 * 替逐件可选参全链穿透（此前每加一项动态状态触 6+ 文件）。装配单点 = workflow 桥分支：
 * sessionMode/creationMode **门外恒装配**（session 现值免费读——保 CR-12 空面短路对等：
 * readonly 会话全写工具面时 lane 判定仍走 empty-face 短路零 resolver 调用）；activeSkill
 * 反扫留在 bridgePossible 门内（反射税纪律不动）。lane 判定 / face 构造 / executor 装配
 * 三处消费同一对象；新增动态面状态只扩本封包字段 + filterToolsForPolicy 一处。
 */
export interface BridgeDynamicFaceState {
  sessionMode?: SessionPermissionMode;
  /** 既有四键封包复用（面级消费 allowedTools/permission/kind；produces 归 R8 时序闸）。 */
  activeSkill?: BridgeFaceActiveSkill;
  creationMode?: boolean;
}

/** 策展面 ∩ 当轮 policy 面（同 toolPolicy 模块调用——第一层门；便宜序：零 schema 编译）。
 *  F-501：activeSkill / creationMode 透传——方法论回路件与议会件的可见性门与 HTTP 车道对等
 *  （缺省 undefined = off 语义：ask_author/end_methodology 与 dispatch_council_member 均剔）。
 *  G5 W1：动态输入经 BridgeDynamicFaceState 单封包（行为零变化——值等价对拍钉死）。 */
export function bridgeFaceToolIds(
  tools: ToolDefinition[],
  state?: BridgeDynamicFaceState,
): string[] {
  const activeSkill = state?.activeSkill;
  const visible = new Set(
    filterToolsForPolicy({
      tools,
      sessionRole: 'primary',
      ...(state?.sessionMode !== undefined ? { sessionMode: state.sessionMode } : {}),
      ...(activeSkill?.allowedTools !== undefined
        ? { activeSkillAllowedTools: activeSkill.allowedTools }
        : {}),
      ...(activeSkill?.permission !== undefined
        ? { activeSkillPermission: activeSkill.permission }
        : {}),
      ...(activeSkill?.kind !== undefined ? { activeSkillKind: activeSkill.kind } : {}),
      ...(activeSkill?.underlyingMethodologyKind !== undefined
        ? { underlyingMethodologyKind: activeSkill.underlyingMethodologyKind }
        : {}),
      ...(state?.creationMode !== undefined ? { creationMode: state.creationMode } : {}),
    }).map((t) => t.id),
  );
  return BRIDGE_TOOL_FACE.filter((id) => visible.has(id));
}

/** 完整面条目（含 JSON Schema——resolver 判 bridge 后才调，省 HTTP 车道每 turn 编译）。 */
export function buildBridgeFaceEntries(
  tools: ToolDefinition[],
  state?: BridgeDynamicFaceState,
): BridgeFaceEntry[] {
  const wanted = new Set(bridgeFaceToolIds(tools, state));
  const entries: BridgeFaceEntry[] = [];
  for (const tool of tools) {
    if (!wanted.has(tool.id)) continue;
    // mirror messagesToPayload 的 toolDefs 映射（toolInputJsonSchema 单源编译，$schema 已剥）。
    // 顶层 discriminatedUnion（如 atlas_operation）编译为 { oneOf: [...] } 缺顶层 type:'object'，
    // 桥 MCP 契约要求顶层对象声明：仅当全部变体均为 object 时补齐 type:'object'（Draft-7 语义全等）。
    const rawSchema = toolInputJsonSchema(tool.parameters);
    const unionBranches = Array.isArray(rawSchema.oneOf)
      ? rawSchema.oneOf
      : Array.isArray(rawSchema.anyOf)
        ? rawSchema.anyOf
        : null;
    const schema =
      rawSchema.type === undefined &&
      unionBranches !== null &&
      unionBranches.length > 0 &&
      unionBranches.every(
        (b) => Boolean(b) && typeof b === 'object' && (b as { type?: unknown }).type === 'object',
      )
        ? { type: 'object', ...rawSchema }
        : rawSchema;
    entries.push({
      name: tool.id,
      description: BRIDGE_TOOL_DESCRIPTION_OVERRIDES[tool.id] ?? tool.description,
      inputSchema: schema,
    });
  }
  return entries;
}

export type AgyBridgeLaneDecision =
  | { kind: 'off'; reason?: string }
  | { kind: 'bridge' }
  | { kind: 'rejected'; error: AgyBridgeConsentRequiredError };

/**
 * dialogue 车道桥判定：面 id 交集（纯集合运算）为空 → off（HTTP 模型零 resolver 调用）；
 * 非空 → 注入 resolver（shell 判 protocol + 同意态 + declined 降级）。resolver 未装配 →
 * off（缺 wiring 时回 runLoop 纯文本路径——fail-safe 方向：不误入桥车道）。
 *
 * CR-12（子4 CR 批）：判定/构造分家——**判定路径零 schema 编译**（只走
 * bridgeFaceToolIds 集合交集）；完整面（含 toolInputJsonSchema 编译）由车道分支点
 * （workflow streamMessage）单次构造经 `BridgeExecutorOptions.face` 注入 executor，
 * 消除「判定编译 → 丢弃 → executor 重编译」的三重计算。
 */
export function resolveAgyBridgeDialogueLane(input: {
  tools: ToolDefinition[];
  modelRef: { keyId: string; modelId: string } | undefined;
  /**
   * G5 W1：桥面动态状态契约封包（sessionMode/activeSkill/creationMode——替 permissionMode/
   * activeSkill/creationMode 三散字段）。面 id 交集与 lane 分支装配处（workflow）同参。
   */
  state?: BridgeDynamicFaceState;
}): AgyBridgeLaneDecision {
  if (bridgeFaceToolIds(input.tools, input.state).length === 0) {
    return { kind: 'off', reason: 'empty-face' };
  }
  const resolver = _modeResolver;
  if (resolver === undefined) {
    return { kind: 'off', reason: 'resolver-not-installed' };
  }
  // 未指派档（undefined）用 default 哨兵——shell resolveModel 对哨兵 auto-pick 默认 key，
  // 协议判定与生成车道同源。
  const modelRef = input.modelRef ?? { keyId: 'default', modelId: 'default' };
  const decision = resolver({ modelRef });
  if (decision.mode === 'off') {
    return { kind: 'off', reason: decision.reason };
  }
  if (decision.mode === 'rejected') {
    return {
      kind: 'rejected',
      error: new AgyBridgeConsentRequiredError(decision.state, decision.conflicts),
    };
  }
  return { kind: 'bridge' };
}

/**
 * 9.5 W2（design D9）→ G4（09-26 判定站桥车道放行）：桥可能性轻量预检——resolver 未装配 /
 * 判 off → 必非桥；判 bridge / rejected → 桥可能。消费点（workflow.ts 两处，判据各自独立
 * 求值不互引）：① 判定站放行门 judgmentServable——探 **judge 档**（review-judge，缺席
 * 回落 dialogue）能否被网关服务，agy-judge 拦 = 成本控制（CLI 文本车道**可服务**——网关
 * generate 对 antigravity-cli 协议早退分派；旧表述「agy-only 配置下 generate 未初始化恒
 * 失败空烧」仅单测语境成立，已订正）；② bridgePossible——探 **dialogue 档**，决定桥装配
 * 反射税（activeSkill 反扫 / R8 时序闸计数 / 桥面装配）是否付费。与 resolveAgyBridgeDialogueLane
 * 的分工：预检不做面 id 交集（tools 未在场），方向保守——face 空的误拦可接受，误放不可。
 * resolver 是纯读（shell 侧每次现读 protocol/同意态），二次调用幂等零副作用。
 *
 * CR-3（9.5 CR 批）健壮性：① resolver 抛错 / 返回非对象 → 保守 = 桥可能（跳过判定）
 * ——预检异常不得穿透 turn 装配（桥判定处的 infra 失败另有降级路，这里只需不炸）；
 * ② modelRef 不可得 → 不再伪造 default 哨兵注入 resolver——哨兵答案未必代表实际 turn 将
 * 用的模型（auto-pick 时机在 generate 侧），按「未知即保守」返桥可能。误拦代价 = 该 turn
 * 无 LLM 判定推荐（措辞级兜底仍在）；误放代价 = CLI 车道真跑的延迟/配额（8s race 顶 +
 * failed 缓存 15min）——方向维持「误拦可接受，误放不可」。
 */
export function probeAgyBridgePossible(
  modelRef: { keyId: string; modelId: string } | undefined,
): boolean {
  if (_modeResolver === undefined) return false;
  if (modelRef === undefined) return true;
  try {
    const decision = _modeResolver({ modelRef });
    if (decision === null || typeof decision !== 'object' || typeof decision.mode !== 'string') {
      return true;
    }
    return decision.mode !== 'off';
  } catch (err) {
    logger.warn(
      { err: err instanceof Error ? err.message : String(err) },
      'agy-bridge probe: mode resolver threw → conservatively treating as bridge-possible',
    );
    return true;
  }
}

// ── SessionMessage → GenerationMessage wire 映射（mirror ipc-provider messagesToPayload 核心）──

export interface SessionMessagesToWireOptions {
  /** 当前模型/通道是否支持多模态看图；false 时优雅降级为纯文本外貌/场景锚点摘要，零图片字节。 */
  supportsVision?: boolean;
}

/**
 * 会话历史 → 桥 turn 线格式。pinned context / 压缩摘要**不注入**（design §6：agy 自管
 * 上下文——Closure pinned context 不适用桥车道）；legacy 路径指针图片保留既有占位注记，
 * Wave 9B 受控有界 `inlineImages` 与工具结果中的 `CanonicalVisualEvidence`（<=3 张、as-of-T
 * 防剧透）安全透传为多模态 `user` parts；非视觉模型或 `text_anchor_fallback` 平滑降级为纯文本锚点。
 *
 * CR-6（子4 CR 批）：assistant.toolCalls **按已有 resultIds 过滤**——截断/崩溃落在
 * 工具对持久化之间时，历史会留下无对应 toolResults 的悬空 toolCall；wire 契约要求
 * toolCalls 与 tool 消息成对，悬空 call 上线 = CLI/协议拒收**整 turn**（一处历史损缺
 * 炸掉后续所有轮次）。过滤只影响上行 wire，不改动会话历史本身。
 */
export function sessionMessagesToWire(
  messages: SessionMessage[],
  options?: SessionMessagesToWireOptions,
): GenerationMessage[] {
  const supportsVision = options?.supportsVision !== false;
  // 先收集全部已有 toolResult 的 callId（tool 消息在 assistant 之后——须两遍扫描）。
  const answeredCallIds = new Set<string>();
  for (const m of messages) {
    if (m.role !== 'tool') continue;
    for (const tr of m.toolResults ?? []) answeredCallIds.add(tr.toolCallId);
  }
  const wire: GenerationMessage[] = [];
  for (const m of messages) {
    if (m.role === 'assistant') {
      const toolCalls = (m.toolCalls ?? []).filter((tc) => answeredCallIds.has(tc.id));
      wire.push({
        role: 'assistant',
        content: m.content,
        ...(toolCalls.length
          ? {
              toolCalls: toolCalls.map((tc) => ({
                id: tc.id,
                name: tc.name,
                arguments: tc.arguments,
              })),
            }
          : {}),
      });
    } else if (m.role === 'tool') {
      // 保持所有 role:'tool' 结果紧跟 assistant.toolCalls 连续排列，再追加受控多模态/文本锚点 user 上下文。
      const turnVisualBlocks: string[] = [];
      const turnInlineImages: NonNullable<SessionMessage['inlineImages']> = [];
      for (const tr of m.toolResults ?? []) {
        wire.push({ role: 'tool', toolCallId: tr.toolCallId, content: tr.output });
        const rawEvidence = tr.canonicalVisualEvidence ?? tr.metadata?.canonicalVisualEvidence;
        if (rawEvidence !== undefined) {
          const sanitized = normalizeCanonicalVisualEvidence(rawEvidence, {
            modelSupportsVision: supportsVision,
          });
          if (sanitized && sanitized.mode !== 'disabled') {
            const anchorText = formatCanonicalVisualEvidenceTextBlock(sanitized, 'brief');
            if (anchorText) turnVisualBlocks.push(anchorText);
            if (sanitized.mode === 'multimodal' && supportsVision) {
              turnInlineImages.push(...buildVisualEvidenceInlineImages(sanitized));
            }
          }
        }
      }
      const { kept: boundedImages } = supportsVision
        ? clampSessionInlineImages(turnInlineImages)
        : { kept: [] };
      const combinedText = turnVisualBlocks.join('\n\n').trim();
      if (boundedImages.length > 0) {
        const parts: Array<
          | { type: 'text'; text: string }
          | { type: 'image'; image: { b64Json: string; mimeType: string } }
        > = [];
        if (combinedText.length > 0) {
          parts.push({ type: 'text', text: combinedText });
        }
        for (const img of boundedImages) {
          parts.push({ type: 'image', image: { b64Json: img.b64Json, mimeType: img.mimeType } });
        }
        wire.push({ role: 'user', content: parts });
      } else if (combinedText.length > 0) {
        wire.push({ role: 'user', content: combinedText });
      }
    } else if (m.role === 'user') {
      const { kept: clampedInline } = m.inlineImages?.length
        ? clampSessionInlineImages(m.inlineImages)
        : { kept: [] };
      const legacyNotes = m.images?.length
        ? m.images.map(() => '[图片附件：本通道暂不支持图片输入，已省略]')
        : [];
      if (clampedInline.length > 0 && supportsVision) {
        const textChunks = [m.content, ...legacyNotes].filter((part) => part.length > 0);
        const textBody = textChunks.join('\n');
        const parts: Array<
          | { type: 'text'; text: string }
          | { type: 'image'; image: { b64Json: string; mimeType: string } }
        > = [];
        if (textBody.length > 0) {
          parts.push({ type: 'text', text: textBody });
        }
        for (const img of clampedInline) {
          parts.push({ type: 'image', image: { b64Json: img.b64Json, mimeType: img.mimeType } });
        }
        wire.push({ role: 'user', content: parts });
      } else if (clampedInline.length > 0 && !supportsVision) {
        const fallbackLines = clampedInline.map((img, idx) => {
          const title = img.label?.trim() || `视觉参考 #${idx + 1}`;
          const anchor = img.visualSummaryAnchor?.trim() || '（纯文本降级，已省略图像字节）';
          return `- [视觉锚点·纯文本降级] ${title}：${anchor}`;
        });
        wire.push({
          role: 'user',
          content: [m.content, ...legacyNotes, ...fallbackLines]
            .filter((s) => s.length > 0)
            .join('\n'),
        });
      } else if (legacyNotes.length > 0) {
        // 既有 legacy 路径指针图片（未归一 b64）沿用原占位注记，保持历史契约零漂移。
        wire.push({ role: 'user', content: [m.content, ...legacyNotes].join('\n') });
      } else {
        wire.push({ role: 'user', content: m.content });
      }
    }
    // 'system' SessionMessage：system 经独立参数传递（composeInstructionBlock 承载），跳过。
  }
  return wire;
}

// ── executor ──

export interface BridgeExecutorOptions {
  sessionId: string;
  projectPath: string;
  /** 入口快照纪律（mirror runLoop baseMessages）：live 引用由调用方传入，本模块不重读。 */
  messages: SessionMessage[];
  /** 基础 system（不含工具描述——工具面由 agy 经 MCP tools/list 注入，重复即双份噪音）。 */
  systemPrompt: string;
  tools: ToolDefinition[];
  modelRef: { keyId: string; modelId: string } | undefined;
  thinking?: ThinkingControl;
  /** Wave 9B：可选显式告知当前桥模型是否支持多模态看图（false 时自动降级纯文本锚点）。 */
  modelSupportsVision?: boolean;
  sessionKey: string;
  permissionMode: SessionPermissionMode | undefined;
  behaviorMode: AgentBehaviorMode | undefined;
  /**
   * C3.1 W2b：桥 turn 计量行任务标签——装配点逐点标注（mirror taskType 装配模式）：
   * dialogue 车道 'bridge-dialogue'（workflow.ts 装配行）；未来链桥车道装配点标
   * 'bridge-chain'。undefined = 未标注（ledger task_type NULL 组——自由值词表同族）。
   */
  taskType?: string;
  abort: AbortSignal;
  onMessage: (msg: SessionMessage) => void;
  /**
   * 本桥会话工具面（CR-12——车道判定处单次构造注入，消除 executor 重编译 schema）；
   * 缺省由本模块按 faceState 现算（测试直调/独立消费面形态）。
   */
  face?: BridgeFaceEntry[];
  /**
   * G5 W1：桥面动态状态契约封包（sessionMode/activeSkill/creationMode——替 activeSkill/
   * creationMode 两散参）。缺省现算 face 时参与可见性门；经 face 注入时 activeSkill 仍经
   * BridgeTurnRequest 透传（shell 记录侧 turn 入口快照——F-501 语义不变）。缺省回退组合 =
   * `faceState ?? { sessionMode: opts.permissionMode }`（直调测试只传 permissionMode——
   * 面集合零漂移）。permissionMode 本体是 wire 级（BridgeTurnRequest 必填），与面级
   * sessionMode 同源不同层，不合并。
   */
  faceState?: BridgeDynamicFaceState;
  /** R8 时序闸：当前 skill 轮已答提问计数（gate 级非面级——透传语义不变，BridgeTurnRequest → shell 记录 seed）。 */
  answeredAskAuthorCount?: number;
  /** MR-1 AC-01 规则 A：挂起提问 turn 快照（透传语义同上——workflow 装配 → BridgeTurnRequest → shell 记录 seed）。 */
  hasPendingQuestion?: boolean;
  /** MR-1 AC-01 规则 A：历史未答 ask_author turn 快照（透传语义同上）。 */
  historyHasUnansweredAskAuthor?: boolean;
  /** delta 事件发射钩子（messageId = 预分配 assistantId，终帧 assistant 同 id）。 */
  emitDelta?: (event: StreamDeltaData) => void;
  /** 运行期通知（打回/二次未调/软拒/内置工具步/内置工具被拒——bridge-notice 事件面，UI 消费归 W6/R5/R6）。 */
  onNotice?: (notice: AgyBridgeNoticeData) => void;
}

function isAbortLike(err: unknown): boolean {
  return err instanceof DOMException
    ? err.name === 'AbortError'
    : err instanceof Error && err.name === 'AbortError';
}

/**
 * 桥 turn 驱动 + 持久化同构映射。产出（与 runLoop 产物同构——shape 对拍测试钉死）：
 *   - 每次工具执行记录 → assistant(toolCalls) + tool(toolResults) 对（live 落盘——管道
 *     result 回来即 onMessage，长链工具中途 UI 可见结果卡）；
 *   - turn 终文 → assistant 消息（id = 预分配 assistantId，与 delta 流同锚）；
 *   - abort 中断 → delta 已流文本落 aborted_partial（!text && !reasoning 丢弃——桥车道
 *     无 reasoning 流，门退化为 !text）。
 * kind 盖章语义与 runLoop 既有口径一致（R2 #16 起 present_result 不盖 kind——仅
 * aborted_partial 中断落盘盖章）。
 */
export async function runBridgeExecutor(opts: BridgeExecutorOptions): Promise<SessionMessage[]> {
  if (_bridgeTurn === undefined) {
    throw new Error('agy bridge turn fn not initialized — call setBridgeTurnFn first');
  }
  const result: SessionMessage[] = [];
  const assistantId = randomUUID();
  let streamedText = '';
  // C3.1 W2b：桥 turn 计量（每 turn 恰一行——成功/失败各一；callId 每 turn 一枚，
  // latencyMs 由本发射点计时补齐——m1 必填不悬空）。best-effort：sink 抛错只记日志，
  // 绝不改变 turn 结果/错误语义（mirror CR-8 消费者异常隔离 + 计量降级 hook 哲学）。
  const meteringStartedAt = Date.now();
  const meteringCallId = randomUUID();
  const meteringStream = opts.emitDelta !== undefined;
  const emitBridgeUsage = (record: BridgeUsageRecord): void => {
    try {
      _bridgeUsageSink?.(record);
    } catch (err) {
      logger.warn(
        { err: err instanceof Error ? err.message : String(err) },
        'bridgeExecutor: bridge usage sink threw (best-effort metering; turn unaffected)',
      );
    }
  };
  const emitDelta = opts.emitDelta;
  const onDelta = emitDelta
    ? (d: GenerationDelta): void => {
        if (d.type === 'text') streamedText += d.delta;
        try {
          emitDelta({
            messageId: assistantId,
            channel: d.type,
            delta: d.delta,
            ...(d.toolName !== undefined ? { toolName: d.toolName } : {}),
          });
        } catch (err) {
          logger.warn(
            { err: err instanceof Error ? err.message : String(err) },
            'bridgeExecutor: emitDelta consumer threw (ignored)',
          );
        }
      }
    : undefined;

  const onPhase = (event: BridgeTurnPhaseEvent): void => {
    if (event.kind === 'tool-started') {
      // R2 #30 tool 通道：UI「正在调用 X」指示（占位流式消息上标记，终帧替换后消失）。
      if (emitDelta !== undefined) {
        try {
          emitDelta({
            messageId: assistantId,
            channel: 'tool',
            delta: '',
            toolName: event.toolName,
          });
        } catch {
          /* 同上：相位事件发射失败不阻桥 turn */
        }
      }
      return;
    }
    // 其余相位 → bridge-notice 通知面（打回/二次未调/软拒，以及 R5/R6 的内置工具步与
    // 内置工具被拒呈报；W4 停推 stall-nudged 同经此 fallthrough 自动映射——无 toolName、
    // 零新分支）。
    // R5（09-19 工具面修复批）：内置工具步与桥工具相位**分开**呈报——走通知条而非 tool
    // 通道的「正在调用 X」占位 chip（内置工具不是桥件，混用会给出错误的桥工具语义）。
    // R6：内置工具权限软拒（F13）同走通知面；工具名缺席时条件展开（stderr 兜底信号无
    // 步上下文——缺席即不带键，防 undefined 混进渲染面）。
    const notice: AgyBridgeNoticeData =
      event.kind === 'builtin-tool-started'
        ? { notice: 'builtin-tool-started', toolName: event.toolName }
        : event.kind === 'builtin-tool-denied'
          ? {
              notice: 'builtin-tool-denied',
              ...(event.toolName !== undefined ? { toolName: event.toolName } : {}),
            }
          : { notice: event.kind };
    try {
      opts.onNotice?.(notice);
    } catch (err) {
      logger.warn(
        { err: err instanceof Error ? err.message : String(err), notice: notice.notice },
        'bridgeExecutor: onNotice consumer threw (ignored; turn continues)',
      );
    }
  };

  // live 持久化：管道执行记录 → SessionMessage 对（成对落盘——无悬空 toolCall 风险）。
  const persistToolCallPair = (call: BridgeToolCallRecord): void => {
    try {
      const toolCallId = randomUUID();
      const assistantMsg: SessionMessage = {
        id: randomUUID(),
        role: 'assistant',
        content: '',
        toolCalls: [
          {
            id: toolCallId,
            name: call.toolId,
            arguments: JSON.stringify(call.arguments ?? {}),
          },
        ],
        createdAt: Date.now(),
      };
      result.push(assistantMsg);
      opts.onMessage(assistantMsg);
      // 失败输出对齐 runLoop 的 "Error: " 前缀惯例（gate 拒绝/执行异常同形）。
      const output = call.ok ? (call.output ?? '') : `Error: ${call.error ?? '工具调用失败'}`;
      // Wave 9B：受控有界 CanonicalVisualEvidence 透传保留（防剧透裁剪失败则 fail-closed 丢弃，绝不盲剥合法证据）。
      let persistedMetadata = call.ok ? call.metadata : undefined;
      let persistedVisualEvidence: CanonicalVisualEvidence | undefined;
      if (call.ok) {
        const rawEvidence = call.canonicalVisualEvidence ?? call.metadata?.canonicalVisualEvidence;
        if (rawEvidence !== undefined) {
          const sanitized = normalizeCanonicalVisualEvidence(rawEvidence, {
            modelSupportsVision: opts.modelSupportsVision,
          });
          if (sanitized) {
            persistedVisualEvidence = sanitized;
            persistedMetadata = {
              ...(call.metadata ?? {}),
              canonicalVisualEvidence: sanitized,
            };
          } else if (call.metadata !== undefined) {
            const { canonicalVisualEvidence: _dropped, ...rest } = call.metadata;
            persistedMetadata = Object.keys(rest).length > 0 ? rest : undefined;
          }
        }
      }
      const toolMsg: SessionMessage = {
        id: randomUUID(),
        role: 'tool',
        content: output,
        toolResults: [
          {
            toolCallId,
            toolName: call.toolId,
            output,
            // metadata（含 Tier 2 envelope field_patch 与受控 canonicalVisualEvidence）随 tool result 透传。
            ...(persistedMetadata !== undefined ? { metadata: persistedMetadata } : {}),
            ...(persistedVisualEvidence !== undefined
              ? { canonicalVisualEvidence: persistedVisualEvidence }
              : {}),
          },
        ],
        createdAt: Date.now(),
      };
      result.push(toolMsg);
      opts.onMessage(toolMsg);
    } catch (err) {
      // 落盘管线抛错只记日志，不顶替 turn 主流程（mirror persistAbortedPartial 纪律）。
      logger.error(
        { err: err instanceof Error ? err.message : String(err), toolId: call.toolId },
        'bridgeExecutor: persistToolCallPair failed (tool pair not persisted; turn continues)',
      );
    }
  };

  const baseMessages = [...opts.messages];
  const effectiveFaceState = {
    ...opts.faceState,
    sessionMode: opts.faceState?.sessionMode ?? opts.permissionMode,
  };
  const face = opts.face ?? buildBridgeFaceEntries(opts.tools, effectiveFaceState);
  const turnModelRef = opts.modelRef ?? { keyId: 'default', modelId: 'default' };
  const bridgeWritingRules =
    opts.projectPath && !opts.systemPrompt.includes('【项目文风与尺度创作规则')
      ? compileDialogueAndInquiryRulesSummary(opts.projectPath)
      : '';
  const effectiveBridgeSystem = bridgeWritingRules
    ? `${opts.systemPrompt}\n\n---\n${bridgeWritingRules}`
    : opts.systemPrompt;
  let outcome: BridgeTurnOutcome;
  try {
    outcome = await _bridgeTurn({
      modelRef: turnModelRef,
      thinking: opts.thinking,
      system: effectiveBridgeSystem,
      messages: sessionMessagesToWire(
        baseMessages,
        opts.modelSupportsVision !== undefined
          ? { supportsVision: opts.modelSupportsVision }
          : undefined,
      ),
      sessionKey: opts.sessionKey,
      sessionId: opts.sessionId,
      projectDir: opts.projectPath,
      permissionMode: opts.permissionMode ?? 'suggest',
      face,
      ...(opts.faceState?.activeSkill !== undefined
        ? { activeSkill: opts.faceState.activeSkill }
        : {}),
      // R8 时序闸：已答计数随快照透传（shell 记录 seed——turn 内增量见 executeBridgeToolCall）。
      ...(opts.answeredAskAuthorCount !== undefined
        ? { answeredAskAuthorCount: opts.answeredAskAuthorCount }
        : {}),
      ...(opts.hasPendingQuestion !== undefined
        ? { hasPendingQuestion: opts.hasPendingQuestion }
        : {}),
      ...(opts.historyHasUnansweredAskAuthor !== undefined
        ? { historyHasUnansweredAskAuthor: opts.historyHasUnansweredAskAuthor }
        : {}),
      // §5.3：plan/discuss 档强制 present_result 收尾（mirror runLoop behaviorMode 口径）。
      requirePresentResult: opts.behaviorMode === 'plan' || opts.behaviorMode === 'discuss',
      onDelta,
      onPhase,
      onToolCall: persistToolCallPair,
      signal: opts.abort,
    });
    emitBridgeUsage({
      ts: meteringStartedAt,
      protocol: 'antigravity-cli',
      keyId: turnModelRef.keyId,
      modelId: turnModelRef.modelId,
      ...(opts.taskType !== undefined ? { taskType: opts.taskType } : {}),
      sessionKey: opts.sessionKey,
      sessionId: opts.sessionId,
      callId: meteringCallId,
      stream: meteringStream,
      success: true,
      ...bridgeUsageTokenFields(outcome.usage),
      latencyMs: Date.now() - meteringStartedAt,
    });
  } catch (err) {
    emitBridgeUsage({
      ts: meteringStartedAt,
      protocol: 'antigravity-cli',
      keyId: turnModelRef.keyId,
      modelId: turnModelRef.modelId,
      ...(opts.taskType !== undefined ? { taskType: opts.taskType } : {}),
      sessionKey: opts.sessionKey,
      sessionId: opts.sessionId,
      callId: meteringCallId,
      stream: meteringStream,
      success: false,
      errorKind: classifyBridgeTurnError(err, opts.abort.aborted),
      errorMessage: truncateForBridgeLedger(err instanceof Error ? err.message : String(err)),
      latencyMs: Date.now() - meteringStartedAt,
    });
    // CR-3（子4 CR 批）：abort 竞态按**信号状态**归类而非仅错误形态——kill 级联下
    // exit-observer 的 502 可能先于 abort listener settle（非 AbortError 形态 + signal
    // 已断 = 用户中断），按 abort 语义落 aborted_partial，不得当 infra 错误丢已流文本。
    if (isAbortLike(err) || opts.abort.aborted) {
      // 中断落盘门：已流文本 → aborted_partial（预分配 assistantId——UI 占位同锚替换）；
      // 全空丢弃。工具对已 live 落盘的不动（成对完整）。
      if (streamedText) {
        try {
          const partialMsg: SessionMessage = {
            id: assistantId,
            role: 'assistant',
            content: streamedText,
            createdAt: Date.now(),
            kind: 'aborted_partial',
          };
          result.push(partialMsg);
          opts.onMessage(partialMsg);
        } catch (persistErr) {
          logger.error(
            { err: persistErr instanceof Error ? persistErr.message : String(persistErr) },
            'bridgeExecutor: aborted partial persist failed (original error preserved)',
          );
        }
      }
    }
    throw err;
  }

  const hasToolPair = result.some((m) => m.role === 'tool');
  if (outcome.text.length === 0 && hasToolPair && streamedText.length === 0) {
    return result;
  }
  const finalMsg: SessionMessage = {
    id: assistantId,
    role: 'assistant',
    content: outcome.text,
    createdAt: Date.now(),
  };
  result.push(finalMsg);
  try {
    opts.onMessage(finalMsg);
  } catch (persistErr) {
    logger.error(
      { err: persistErr instanceof Error ? persistErr.message : String(persistErr) },
      'bridgeExecutor: final assistant persist failed (turn result preserved)',
    );
  }
  return result;
}
