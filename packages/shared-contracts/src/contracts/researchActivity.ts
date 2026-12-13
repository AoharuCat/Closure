// ── MR-6 R2 / MR-3 唯一集成 owner：深度创作活动链 DTO（JSON-safe，additive）──
//
// 边界（module-boundaries）：本文件只描述 host-native 活动链的公开载荷；执行事实
// （conversation/task/submission/attempt）仍由 R1 `closure.research*` 行/doc 承载，
// caller 不持 native branded id。活动链消费 ResearchLane（R1）的公开方法驱动每一
// 次模型轮次——活动层不新增 scheduler/DB/queue，只新增活动/步骤/消息三张宿主表与
// `closure.researchActivityStep` native task（per-step 链，冷恢复按 durable 状态重derive）。
//
// R2 有限范围（m6-r2-activity brief）：
// - 单 root 固定材料 → plan/coverage → 独立研究卡 → synthesis → exact error
//   review/response → 作者决策 → 确定性 partial/report 的最小链。
// - 作者/专家消息三档范围（question/requirement/premise）带精确幂等与安全步点；
//   同卡单 writer 由 R1 command lock 串行保证，本层不开第二消费队列。
// - pause/resume/stop/recovery 语义：在途请求如实收敛、unknown 不重放、恢复先摘要
//   后显式继续、停止按当前 binding 精确取消并从已接受回执确定性组装 partial。
// - 活动不占用普通 foreground leader 租约：全部轮次走 R1 研究卡会话（card map-kind）。
//
// UI 边界（2026-10-05 steering）：本契约对渲染层的使用语义冻结于设计审阅边界——
// 本文件由 shared owner 冻结为后端实际接口；renderer 消费（deep-creative feature、
// Workbench 活动视图）在作者审阅最终体验方案后另行实施，不在本 DTO 中预设 UI 状态机。
// 载荷全部 JSON 可表达；无 callback/AbortSignal（host 本地缝不入 IPC 面）。

import type { ModelRef } from '../ipc';
import type { GenerateFallbackEntry } from './generation';
import type {
  ResearchBudgetFacts,
  ResearchBudgetLineage,
  ResearchBudgetSpec,
  ResearchSourceRange,
} from './researchBridge';
// MR-6 R3 additive：域限额/域视图/join 组（researchDomain.ts 自包含，无环）。
import type {
  ResearchDomainJoinGroup,
  ResearchDomainLimits,
  ResearchDomainView,
} from './researchDomain';
// MR-6 R4 additive：报告再审轮上限（researchReport.ts 只依赖 researchDomain，无环）。
import type { ResearchReportLimits } from './researchReport';

/** Optional finding/answer payload; legacy plain text has no inferred classification. */
export type ResearchConclusionKind =
  | 'observation'
  | 'source_statement'
  | 'interpretation'
  | 'craft_candidate';
export interface ResearchConclusionEvidence {
  readonly evidenceId: string;
  readonly version: string;
  readonly originalEvidenceHash: string;
  readonly derivedTextHash?: string;
  readonly coverage: {
    readonly requested: ResearchSourceRange;
    readonly covered: readonly ResearchSourceRange[];
    readonly uncovered: readonly { readonly range: ResearchSourceRange; readonly reason: string }[];
    /** Exact ranges whose pixels were delivered; not semantic claim verification. */
    readonly deliveredVisual: readonly ResearchSourceRange[];
  };
  readonly modalities: readonly (
    | 'text'
    | 'rendered-text'
    | 'subtitles'
    | 'screenshots'
    | 'frames'
  )[];
  readonly visualDelivery: 'response-completed' | 'not-established';
  readonly limitations: readonly string[];
}
export interface ResearchConclusion {
  /** Classification and claim text come from the model, never host verification of truth. */
  readonly kind: ResearchConclusionKind;
  readonly text: string;
  readonly classification: 'model-proposed';
  readonly visualDelivery: 'response-completed' | 'not-established';
  readonly evidenceIds: readonly string[];
  readonly unresolvedEvidenceIds: readonly string[];
  /** Versions, coverage and delivery facts are resolved by Main from actual receipts. */
  readonly evidence: readonly ResearchConclusionEvidence[];
  readonly limitations: readonly string[];
}
export interface ResearchFindingPayload {
  readonly content: string;
  readonly conclusions?: readonly ResearchConclusion[];
}

// ── 身份与阶段（host 落库真值；status/phase 两级显式，不互相推断）──

/** 活动链位置。terminal 状态（completed/stopped/failed）统一配 phase 'finalized'。 */
export type ResearchActivityPhase =
  | 'planning' // 协调员从 root 材料产 plan/coverage artifact
  | 'researching' // 计划内独立研究卡逐张执行
  | 'synthesizing' // synthesis 卡合并已接受研究发现
  | 'reviewing' // exact error review 卡 + response 轮
  | 'diverging' // MR-6 R3：独立分歧复审（separate reviewer 会话）→ frontier options 待决（仅 domainLimits 启用的活动）
  | 'awaiting-decision' // 方向报告已就绪，等待作者决策（配 status 'awaiting-author'）
  | 'reporting' // 决策后确定性报告组装
  | 'finalized'; // 终态（completed/stopped/failed）

/** 活动控制状态（与 phase 正交：paused 保留 phase；recovery 摘要先于继续）。 */
export type ResearchActivityStatus =
  | 'running'
  | 'paused' // 阻新派发；在途卡如实显示收敛中（不取消）
  | 'awaiting-author' // 等作者决策/回答（持久待办，非瞬时 toast）
  | 'waiting-reconciliation' // crash/unknown 残留：先恢复摘要，作者确认摘要 digest 后才可继续
  | 'completed'
  | 'stopped' // 作者显式停止：按当前 binding 精确取消 + 确定性 partial
  | 'failed'; // 链级 typed 失败（保留产物与事实，作者可介入）

/** 活动内模型角色（显式 ModelRef 路由；不新增 task-model slot）。 */
export type ResearchActivityRole = 'coordinator' | 'research' | 'synthesis' | 'review';

export type ResearchActivityModelRefs = Readonly<Record<ResearchActivityRole, ModelRef>>;

/** 活动链产出的 artifact kind（R1 manifest.kind 的活动域约束词表）。 */
export type ResearchActivityArtifactKind =
  | 'research-plan'
  | 'research-finding'
  | 'research-synthesis'
  | 'research-review'
  | 'research-response'
  | 'research-report'
  | 'research-answer' // MR-6 R3：同卡追问回答的 immutable 版本（explanation-only 也有版本）
  | 'research-divergence' // MR-6 R3：独立分歧复审产物（gaps/alternatives 的 exact-version lineage）
  | 'research-survey' // MR-6 R4：报告链 survey 节正文（survey:<nodeId>:v<n>）
  | 'report-draft' // MR-6 R4：报告草稿版本（report-draft:v<n>；含再审候选稿）
  | 'report-critique' // MR-6 R4：终稿复审非空 critique 正文（critique:v<n>）
  | 'report-adjudication' // MR-6 R4：逐 issue typed 裁决记录（adj:<reviewId> 轮产物）
  | 'research-candidate'; // MR-6 R6 followup：producer LONG 候选正文 immutable 版本（candidate:<key>:v1）

/** 活动内稳定卡种类（coordination = Last Order 协调员伪卡）。 */
export type ResearchActivityCardKind =
  | 'coordination'
  | 'research'
  | 'synthesis'
  | 'review'
  | 'divergence' // MR-6 R3：独立分歧复审卡（与 error review 卡分离会话）
  | 'report-review'; // MR-6 R4：独立终稿复审卡（U27——reviewer 角色 + 独立会话，非 error-review 卡）

/** 活动卡状态（host 行真值投影；superseded = premise 变更后被新计划替代）。 */
export type ResearchActivityCardStatus =
  | 'pending'
  | 'running'
  | 'completed'
  | 'aborted'
  | 'failed'
  | 'quarantined'
  | 'superseded';

// ── 创建（幂等：同 activityId 同载荷回原活动，异载荷 typed 冲突）──

/** 活动固定许可本地 source 声明（创建时冻结集合；实际读取走 R1 readResearchSource）。 */
export interface ResearchActivitySourceInput {
  readonly range?: import('./researchBridge').ResearchSourceRange;
  /** 研究域 source 键（进入 run doc sourceManifest；如 `material:main-notes`）。 */
  readonly sourceKey: string;
  /** 项目内相对路径（host pathGuard 校验；`.orison` 内部拒绝）。 */
  readonly relativePath: string;
  readonly encoding?: 'utf-8';
}

export interface ResearchActivityCreateInput {
  readonly projectPath: string;
  /** caller 侧业务 id（同 researchRunId 约定：显式提供，幂等键的一部分）。 */
  readonly activityId: string;
  readonly title: string;
  /** 活动目标（作者意图原文；进入协调员 planning 输入与活动 doc 谱系）。 */
  readonly goal: string;
  /** 固定许可 source 集合（冻结；后续变更走 premise 消息，不走本输入）。 */
  readonly sources: readonly ResearchActivitySourceInput[];
  readonly modelRefs: ResearchActivityModelRefs;
  /** 每 role 可选 fallback 链（与 R1 卡轮次同语义；host 准入冻结）。 */
  readonly fallbacks?: Readonly<
    Partial<Record<ResearchActivityRole, readonly GenerateFallbackEntry[]>>
  >;
  /** run 级冻结预算（透传 R1 createResearchRun；活动不放宽）。 */
  readonly budgets: ResearchBudgetSpec;
  readonly budgetLineage: ResearchBudgetLineage;
  /** 协调员系统提示（host 模板 + caller 附加；留空 = 仅 host 模板）。 */
  readonly coordinatorSystemPrompt?: string;
  readonly permissionMode: string;
  /**
   * MR-6 R3 启用门：提供 = R3 完整链（diverging/divergence 卡/六处置/frontier
   * settle）；缺省 = R2 链逐字节不变。创建冻结（进 payload hash）；域结构预算
   * 与 R1 ResearchBudgetSpec（token/cost/wall/attempts）两层都真实计数。
   */
  readonly domainLimits?: ResearchDomainLimits;
  /**
   * MR-6 R4 additive：报告再审轮上限（substantive 变更的终稿再审轮）；缺省 =
   * host 冻结常量（activityLane REPORT_MAX_FINAL_REVIEWS_DEFAULT）。创建冻结
   * （进 payload hash）；预算共享活动 run 累计，不因报告版本重置。
   */
  readonly reportLimits?: ResearchReportLimits;
}

export type ResearchActivityCreateResult =
  | { readonly status: 'created'; readonly record: ResearchActivityRecord }
  | { readonly status: 'replayed'; readonly record: ResearchActivityRecord }
  | { readonly status: 'conflict'; readonly reason: string; readonly recordedPayloadHash?: string }
  | { readonly status: 'rejected'; readonly reason: string };

// ── 活动 read model（SQL 行 + 有界 doc 投影；可重建视图，非第二运行权威）──

export interface ResearchActivitySourceView {
  readonly range?: import('./researchBridge').ResearchSourceRange;
  readonly sourceKey: string;
  readonly relativePath: string;
  /** host 签发当前修订（`rev<N>`；未读取过 = 未签发）。 */
  readonly revision?: string;
  readonly rawSha256?: string;
}

/** 活动卡投影（Sister/协调员视图的数据面；真实 card run 细节经 R1 record 另读）。 */
export interface ResearchActivityCardView {
  readonly cardId: string;
  readonly kind: ResearchActivityCardKind;
  /** 卡研究问题/职责（计划 artifact 内语义内容，模型产出）。 */
  readonly question: string;
  readonly status: ResearchActivityCardStatus;
  /** MR-6 R3：所属问题 node（活动级卡锚 'root'；R2 活动同 'root'）。 */
  readonly nodeId: string;
  /** stale 标记（requirement/premise 传播；附精确原因）。 */
  readonly stale?:
    | { readonly reason: 'requirement-updated' | 'premise-updated'; readonly atMs: number }
    /** MR-6 R3：精确 stale（实际消费了变更版本引用；changedRef = 变更引用）。 */
    | { readonly reason: 'node-input-changed'; readonly atMs: number; readonly changedRef: string };
  readonly conversationId?: string;
  readonly latestCommandId?: string;
  readonly latestCardRunId?: string;
  /** 本卡已接受 artifact receipt key（有界最近窗口）。 */
  readonly acceptedArtifactKeys: readonly string[];
  /** 该卡待处理作者消息数（安全步点待投递）。 */
  readonly pendingMessageCount: number;
}

/** 作者决策（持久事实；进活动 doc，不进瞬时 UI 状态）。 */
export interface ResearchActivityDecision {
  readonly decisionId: string;
  readonly choice: 'accept' | 'reject';
  /** accept 时选中的方向卡（空 = 全部）。 */
  readonly selectedCardIds: readonly string[];
  readonly note?: string;
  readonly premiseRevision: number;
  readonly decidedAtMs: number;
  /** MR-6 R3 additive：该决策 settle 的 frontier 选项（有 pending options 的轮次）。 */
  readonly selectedOptionIds?: readonly string[];
  /** MR-6 R3 additive：作者显式同题合并组（多父 join node；只计一次）。 */
  readonly joinGroups?: readonly ResearchDomainJoinGroup[];
}

export interface ResearchActivityRecord {
  readonly activityId: string;
  readonly projectPath: string;
  /** 底层 R1 run（活动唯一 run 绑定；预算/取消/卡 run 真值在那）。 */
  readonly researchRunId: string;
  readonly title: string;
  readonly goal: string;
  readonly status: ResearchActivityStatus;
  readonly phase: ResearchActivityPhase;
  /** typed 失败原因（status 'failed' 时非空；保留产物引用不抹历史）。 */
  readonly failureReason?: string;
  readonly premiseRevision: number;
  /** premise 谱系（有界；每条 = 一次显式 premise 消息或创建初始值）。 */
  readonly premiseHistory: readonly {
    readonly revision: number;
    readonly text: string;
    readonly atMs: number;
  }[];
  readonly sources: readonly ResearchActivitySourceView[];
  readonly cards: readonly ResearchActivityCardView[];
  readonly decisions: readonly ResearchActivityDecision[];
  /** 最终/部分报告 artifact receipt key（确定性组装产物引用）。 */
  readonly reportArtifactKeys: readonly string[];
  /** R1 run 级预算事实（unknown 不归零；unknown 时 hasUnknownUsage=true）。 */
  readonly budgetFacts: ResearchBudgetFacts;
  /** 未读新成果计数（> lastSeenAtMs 的已接受 artifact 数；机械计数）。 */
  readonly unreadResultCount: number;
  readonly modelRefs: ResearchActivityModelRefs;
  readonly budgets: ResearchBudgetSpec;
  readonly budgetLineage: ResearchBudgetLineage;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly lastSeenAtMs?: number;
  /** MR-6 R3：域视图（仅 domainLimits 启用的活动出现；R2 活动无此字段）。 */
  readonly domain?: ResearchDomainView;
}

/** 项目级入口摘要（活动列表；计数为行真值机械汇总）。 */
export interface ResearchActivitySummary {
  readonly activityId: string;
  readonly title: string;
  readonly status: ResearchActivityStatus;
  readonly phase: ResearchActivityPhase;
  readonly runningCards: number;
  readonly pendingFailures: number;
  readonly pendingMessages: number;
  readonly unreadResults: number;
  readonly updatedAtMs: number;
}

export interface ResearchActivityListResult {
  readonly projectPath: string;
  readonly activities: readonly ResearchActivitySummary[];
}

// ── 作者/专家消息（三档范围；requestId 幂等；同卡单 writer 不破）──

export type ResearchActivityMessageScope = 'question' | 'requirement' | 'premise';

/**
 * 消息投递语义（与批准设计一致）：
 * - `question`：问当前卡的问题。cardId 省略 = 问协调员（coord 伪卡）。卡执行中 →
 *   pending，安全步点（卡 terminal 后）作为同卡新 command 投递；卡空闲 → 立即
 *   follow-up command（`ask:<messageId>`，新 domainInputRevision）。回执如实：
 *   pending ≠ 已回答。
 * - `requirement`：补充当前卡要求 → 该卡新输入版本（input_revision+1）；依赖它的
 *   后继卡标 stale（requirement-updated）。旧版本与结果保留。
 * - `premise`：改整项研究前提（仅活动级；带 cardId = typed 拒）。premiseRevision+1，
 *   全部未终态卡标 superseded/stale，链回 planning 重计划。经协调员形成新活动输入
 *   版本；不把局部聊天升级为全局改写——sender 显式选择了活动范围。
 */
export interface ResearchActivityMessageInput {
  readonly projectPath: string;
  readonly activityId: string;
  /** 目标卡（question 可省略 = 协调员；requirement 必填；premise 必须省略）。 */
  readonly cardId?: string;
  /** caller 侧幂等键（messageId = activityId\0requestId；同键同载荷 replay，异载荷冲突）。 */
  readonly requestId: string;
  readonly scope: ResearchActivityMessageScope;
  readonly text: string;
  /**
   * MR-6 R3 additive：question 消息绑定作者所见精确版本（artifact receipt key）。
   * 进消息 payload hash（同 requestId 异载荷含此字段 = typed 冲突）。
   */
  readonly seenArtifactKey?: string;
}

export type ResearchActivityMessageStatus = 'pending' | 'delivered' | 'responded' | 'failed';

export interface ResearchActivityMessageReceipt {
  readonly messageId: string;
  readonly activityId: string;
  readonly cardId?: string;
  readonly requestId: string;
  readonly scope: ResearchActivityMessageScope;
  readonly text: string;
  readonly status: ResearchActivityMessageStatus;
  /** delivered ≠ responded：已投递为同卡 command，回答在其后（responseCommandId 回填）。 */
  readonly deliveredAtMs?: number;
  readonly respondedAtMs?: number;
  readonly responseCommandId?: string;
  readonly responseCardRunId?: string;
  /** MR-6 R3：作者请求绑定的所见精确版本（消息输入透传）。 */
  readonly seenArtifactKey?: string;
  /** MR-6 R3：回答被接受为 `ask:<requestId>:v1` artifact 的回执键。 */
  readonly responseArtifactKey?: string;
  readonly error?: string;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

export type ResearchActivityMessageResult =
  | { readonly status: 'accepted'; readonly receipt: ResearchActivityMessageReceipt }
  | { readonly status: 'replayed'; readonly receipt: ResearchActivityMessageReceipt }
  | { readonly status: 'conflict'; readonly reason: string }
  | { readonly status: 'rejected'; readonly reason: string };

export interface ResearchActivityMessageListView {
  readonly activityId: string;
  /** 有界最近窗口（更早历史由 SQL 行承载；按 createdAtMs 倒序）。 */
  readonly messages: readonly ResearchActivityMessageReceipt[];
}

// ── 卡会话只读视图（Last Order / Sister “在进行什么工作”）──

/** native entry 的机械文本投影（role 为 native 侧原值透传，不发明枚举）。 */
export interface ResearchActivityConversationEntry {
  readonly entryId: string;
  readonly role: string;
  readonly text: string;
  readonly atMs: number;
}

export interface ResearchActivityConversationView {
  readonly activityId: string;
  readonly cardId: string;
  readonly kind: ResearchActivityCardKind;
  readonly conversationId: string;
  /** 有界最近 entries（升序返回；limit 上限 host 侧冻结）。 */
  readonly entries: readonly ResearchActivityConversationEntry[];
  readonly pendingMessages: readonly ResearchActivityMessageReceipt[];
  /** 向更早翻页游标（无更多 = undefined）。 */
  readonly olderCursor?: string;
}

// ── 控制：pause / resume / stop / 恢复摘要 / 决策 / 已读 ──

// ── MR-6 R6 followup：producer 候选正文公共读回（exact bytes；不发明第二 store）──

export interface ResearchCandidateBodyInput {
  readonly projectPath: string;
  readonly activityId: string;
  /** 已接受 `research-candidate` 工件精确引用（acceptedArtifactIndex 键）。 */
  readonly artifactKey: string;
  /** 期望 sha256（调用方所持 bodyRef；host 侧比对，不等 = typed 拒）。 */
  readonly sha256: string;
}

export type ResearchCandidateBodyResult =
  | {
      readonly status: 'accepted';
      readonly artifactKey: string;
      readonly sha256: string;
      readonly byteLength: number;
      /** exact accepted bytes（UTF-8 解码文本；renderer 不重建/不解码 cursor）。 */
      readonly text: string;
    }
  | { readonly status: 'rejected'; readonly reason: string };

export interface ResearchActivityPauseInput {
  readonly projectPath: string;
  readonly activityId: string;
}

export type ResearchActivityPauseResult =
  | {
      readonly status: 'paused';
      /** 暂停时点仍在途的卡 run（如实收敛中；不取消）。 */
      readonly drainingCardRunIds: readonly string[];
      readonly record: ResearchActivityRecord;
    }
  | {
      readonly status: 'unchanged';
      readonly reason: string;
      readonly drainingCardRunIds: readonly string[];
      readonly record: ResearchActivityRecord;
    }
  /** 活动不存在/项目失配等：无投影可返回。 */
  | { readonly status: 'rejected'; readonly reason: string };

export interface ResearchActivityResumeInput {
  readonly projectPath: string;
  readonly activityId: string;
  /**
   * status 'waiting-reconciliation' 时必填：caller 必须先读恢复摘要并回传其 digest
   * （机械 proof-of-review；digest 不匹配 = typed 拒，防盲继续）。其他状态忽略。
   */
  readonly acknowledgedRecoveryDigest?: string;
}

export type ResearchActivityResumeResult =
  | { readonly status: 'resumed'; readonly record: ResearchActivityRecord }
  | {
      readonly status: 'unchanged';
      readonly reason: string;
      readonly record: ResearchActivityRecord;
    }
  | {
      readonly status: 'rejected';
      readonly reason: string;
      readonly recovery?: ResearchActivityRecoverySummary;
    };

export interface ResearchActivityStopInput {
  readonly projectPath: string;
  readonly activityId: string;
}

export type ResearchActivityStopResult =
  | {
      readonly status: 'stopped';
      readonly record: ResearchActivityRecord;
      /** 确定性 partial 的 artifact receipt key（仅已接受回执组装；零模型调用）。 */
      readonly partialArtifactKeys: readonly string[];
    }
  | {
      readonly status: 'unchanged';
      readonly reason: string;
      readonly record: ResearchActivityRecord;
    }
  | { readonly status: 'rejected'; readonly reason: string };

/** 恢复摘要（crash/unknown 后先审阅；unknown 项不重放、不假装零费用）。 */
export interface ResearchActivityRecoverySummary {
  readonly activityId: string;
  readonly status: ResearchActivityStatus;
  readonly completedCards: readonly string[];
  readonly unstartedCards: readonly string[];
  /** unknown/隔离中的请求（保留原始事实；继续不重放）。 */
  readonly unknownRequests: readonly {
    readonly cardId: string;
    readonly commandId: string;
    readonly submissionRequestId: string;
    readonly note: string;
  }[];
  /** 输入已变更（premise/requirement）导致的 stale/superseded 卡。 */
  readonly staleCards: readonly { readonly cardId: string; readonly reason: string }[];
  /** 在途（恢复后由 native scheduler 自然收敛，不需要重放）。 */
  readonly inFlightCardRunIds: readonly string[];
  readonly premiseRevision: number;
  readonly lastUpdatedAtMs: number;
  /** 摘要内容 digest（resume 时回传 ack；摘要变化即失配）。 */
  readonly digest: string;
}

export interface ResearchActivityDecisionInput {
  readonly projectPath: string;
  readonly activityId: string;
  /** caller 侧决策幂等键（同键同载荷 replay）。 */
  readonly decisionId: string;
  readonly choice: 'accept' | 'reject';
  readonly selectedCardIds?: readonly string[];
  readonly note?: string;
  /**
   * MR-6 R3 additive：frontier settle。有 pending options 的 R3 活动必填
   * frontierDigest（proof-of-review，失配 typed 拒）；选中的 option id 集；
   * joinGroups = 作者对"同题多选项"的显式合并判断（≥2 closed 非祖先 origin
   * node → 一个多父新 node，只计一次）。
   */
  readonly selectedOptionIds?: readonly string[];
  readonly frontierDigest?: string;
  readonly joinGroups?: readonly ResearchDomainJoinGroup[];
}

export type ResearchActivityDecisionResult =
  | { readonly status: 'accepted'; readonly record: ResearchActivityRecord }
  | { readonly status: 'replayed'; readonly record: ResearchActivityRecord }
  | { readonly status: 'rejected'; readonly reason: string };

export interface ResearchActivitySeenInput {
  readonly projectPath: string;
  readonly activityId: string;
  readonly seenAtMs: number;
}

export type ResearchActivitySeenResult =
  | { readonly status: 'ok'; readonly lastSeenAtMs: number }
  | { readonly status: 'rejected'; readonly reason: string };
