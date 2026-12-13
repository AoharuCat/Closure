import { z } from 'zod';
import type { NormalizedSkill } from './skill/types';
import type { SessionPermissionMode } from './runtime/toolPolicy';
import type { SerializedSkillRunState } from './runtime/skillRunState';
import type { RunSnapshotSummary } from './contracts/run';
import type {
  AgentBehaviorMode,
  AgentCapabilityMode,
  AgentSessionStatus,
  BalancedAskCategory,
  BatchKind,
  BgTaskInitiator,
  BgTaskRecord,
  BgTaskStatus,
  ModelFallbackSwitchEvent,
  ModelRef,
  ParticipationGear,
  PiNativeLiveToolOccurrence,
  PiNativeOccurrenceContext,
  PiNativeRecoveredAuthorQuestion,
  PiNativeTurnTiming,
  PiNativeUsage,
  ResumeBgTaskInput,
  ResumeBgTaskResult,
  ResumeTurnInput,
  ResumeTurnMode,
} from '@closure/shared-contracts';
import { MAX_BG_AUTO_RESUME_ATTEMPTS } from '@closure/shared-contracts';
export type {
  AgentSessionStatus,
  BgTaskInitiator,
  BgTaskRecord,
  BgTaskStatus,
  ResumeBgTaskInput,
  ResumeBgTaskResult,
  ResumeTurnInput,
  ResumeTurnMode,
};
export { MAX_BG_AUTO_RESUME_ATTEMPTS };

// ── Agent Config ──

const _agentConfigSchema = z.object({
  name: z.string(),
  description: z.string().optional(),
  model: z
    .object({
      keyId: z.string(),
      modelId: z.string(),
    })
    .optional(),
  maxSteps: z.number().int().positive().default(50),
  temperature: z.number().min(0).max(2).optional(),
});

export type AgentConfig = z.infer<typeof _agentConfigSchema>;

// ── Tool Types ──

export interface SkillExecutionResult {
  skill: string;
  outputs: string[];
  checkpoints: string[];
  pendingConfirmations: Array<{ name: string }>;
  nested: Array<{ skill: string }>;
}

export interface SkillExecutorInvokeOptions {
  abort?: AbortSignal;
  spawnDepth?: number;
  emitChildEvent?: (event: ChildStreamEvent) => void;
  /** Surface a skill's pending tool confirmation to the UI as it arises. */
  emitConfirmation?: (pending: PendingConfirmationState) => void;
}

/** spawn_agent_bg 的结果送达通道（R3 三通道；缺省 toast——chat-fatigue 防护 + 摘要段兜底不丢）。 */
export type BgNotifyChannel = 'toast' | 'wake' | 'silent';

/** spawn_agent_bg 立返句柄（<1s：登记 + child session + promise 起飞，不等首 LLM 帧）。 */
export interface BgTaskHandle {
  taskId: string;
  childSessionId: string;
  role: string;
  status: 'running';
}

/**
 * 09-21-subagent-bg-decouple W2（design §3.1 / R3）：后台任务终态事件载荷（`bg-update` 变体）。
 * 任务到达终态（completed/failed/aborted）时发一次（运行中不发——起点可见由 child started 事件兜底）。
 * `notify` 通道随载荷携带：UI 按 notify 决定呈现（toast/wake → 通知 + 任务条终态；silent → 只刷任务条
 * 不出通知——「只记账不通知」的呈现裁量在消费面）。additive：既有消费者不认识照旧忽略；UI 消费面
 * （后台任务条 + toast）归 W4。
 */
export interface BgTaskUpdateEventData {
  taskId: string;
  /** 子会话 id（钻取检视入口 + 计量归因键）。 */
  childSessionId: string;
  role: string;
  status: 'completed' | 'failed' | 'aborted';
  /** 派发 prompt 首 120 字（mirror registry promptDigest——通知/任务条文案用，不存全量）。 */
  digest: string;
  notify: BgNotifyChannel;
  /** 派发时刻（CR-14：registry 行值）——UI 首知即终态场景耗时显示不塌缩为 ~0s。 */
  startedAt: number;
  /** 仅 failed 携带（错误摘要）。 */
  error?: string;
}

/** Observation of the native child terminal; never an admission or billing grant. */
export interface ExplicitChildTerminal {
  nativeAtlasSyncReviewLocator?: import('@closure/shared-contracts').PiNativeCompletedAtlasSyncReviewLocator;
  nativeArcLocator?: import('@closure/shared-contracts').PiNativeCompletedArcAuditLocator;
  status: 'completed' | 'stopped' | 'aborted' | 'error';
  reason?: 'max-rounds' | 'tool-error-limit' | 'output-limit' | 'provider-stop';
  content: string;
  committedRounds: number;
  providerStopReason?: string;
  error?: string;
}

/** Observed child identity. A selection/claim does not prove a provider response. */
export interface ExplicitChildExecution {
  childSessionId?: string;
  childRequestId?: string;
  resolvedModelRef?: ModelRef;
  perspective?: string;
}

export interface ExplicitChildResult extends ExplicitChildExecution {
  content: string;
  terminal?: ExplicitChildTerminal;
  nativeAtlasSyncReviewLocator?: import('@closure/shared-contracts').PiNativeCompletedAtlasSyncReviewLocator;
  nativeArcLocator?: import('@closure/shared-contracts').PiNativeCompletedArcAuditLocator;
}

export interface ExplicitChildInvokeOptions extends SkillExecutorInvokeOptions {
  researchDispatch?: { readonly original: NativeTurnReference };
  atlasSyncReview?: {
    original: NativeTurnReference;
    selection: import('@closure/shared-contracts').AtlasSyncProposalSelection;
  };
  arcAudit?: import('@closure/shared-contracts').PiNativeArcAuditRequest;
  discussionMember?: {
    plan: import('../../../../packages/shared-contracts/src/contracts/workbench-discussion').WorkbenchDiscussionPlanRef;
    memberId: string;
    original: NativeTurnReference;
  };
  /** 链内多视角会诊（consult_plot_council）受控内部标记；仅在有效链内会诊上下文下放行 council-member-agent。 */
  chainConsultationMember?: boolean;
  allowedTools?: string[];
  modelOverride?: string;
  sceneTag?: string;
  /** Historical round estimate, observed without stopping generation. */
  maxRounds?: number;
  onTerminal?: (terminal: ExplicitChildTerminal, execution?: ExplicitChildExecution) => void;
  /** Invocation-local research hooks, inside the existing policy/occurrence gateway. */
  researchTools?: {
    beforeExecute(
      toolId:
        | 'web_search'
        | 'web_fetch'
        | keyof typeof import('@closure/shared-contracts').RESEARCH_TOOL_POLICY,
      ctx: ToolContext,
    ): void;
    onResult(
      toolId:
        | 'web_search'
        | 'web_fetch'
        | keyof typeof import('@closure/shared-contracts').RESEARCH_TOOL_POLICY,
      result: ToolResult,
      ctx: ToolContext,
    ): ToolResult | void;
  };
}

export interface SkillExecutorRef {
  /** One whole report; undefined is unarmed and never invokes runNormal. */
  runResearchReport?(
    original: NativeTurnReference,
    runNormal: () => Promise<ToolResult>,
    options: { readonly abort: AbortSignal },
  ): ReturnType<
    NonNullable<
      import('@closure/shared-contracts').NativeDialoguePorts['runNativeEnhancedResearchReport']
    >
  >;
  atlasSyncPropose?(
    sessionId: string,
    params: import('@closure/shared-contracts').AtlasSyncProposeParams,
    original: NativeTurnReference,
    signal: AbortSignal,
  ): Promise<import('@closure/shared-contracts').Json>;
  atlasSyncReview?(
    sessionId: string,
    selection: import('@closure/shared-contracts').AtlasSyncProposalSelection,
    original: NativeTurnReference,
    options: SkillExecutorInvokeOptions,
  ): Promise<import('@closure/shared-contracts').Json>;
  atlasSyncApply?(
    sessionId: string,
    params: {
      proposal: import('@closure/shared-contracts').AtlasSyncProposalSelection;
      review: import('@closure/shared-contracts').PiNativeLiveToolOccurrence;
    },
    original: NativeTurnReference,
    signal: AbortSignal,
  ): Promise<import('@closure/shared-contracts').Json>;
  runChapterArcAuditAction?<T>(
    sessionId: string,
    params: import('@closure/shared-contracts').RecordArcAuditRequest,
    execute: (
      occurrence: import('@closure/shared-contracts').PiNativeOccurrenceContext,
    ) => Promise<T>,
  ): Promise<T>;
  publishReadContextQuestion?(
    sessionId: string,
    params: unknown,
    choices: import('@closure/shared-contracts').ReadContextChoice[],
    questionId: string,
    original: NativeTurnReference,
  ): Promise<import('@closure/shared-contracts').NativeReadContextQuestion>;
  observeNativeChapterWorldSource?(
    sessionId: string,
    original: ChapterAuthorReference,
    abort: AbortSignal,
  ): Promise<import('@closure/shared-contracts').PiNativeChapterSourceBasis['world']>;
  planWorkbenchDiscussion?(
    sessionId: string,
    params: import('../../../../packages/shared-contracts/src/contracts/workbench-discussion').WorkbenchDiscussionRequest,
    original: NativeTurnReference,
  ): Promise<
    import('../../../../packages/shared-contracts/src/contracts/workbench-discussion').WorkbenchDiscussionPlan
  >;
  readWorkbenchDiscussion?(
    sessionId: string,
    id: string,
  ): Promise<
    import('../../../../packages/shared-contracts/src/contracts/workbench-discussion').WorkbenchDiscussionPlan
  >;
  /** Availability only; native admission and execution checks remain authoritative. */
  canRunExplicitChildren?(sessionId: string): Promise<boolean>;
  loadSkill?(sessionId: string, skillName: string): Promise<NormalizedSkill | undefined>;
  /**
   * F-501（桥车道方法论回路件入面批）：ask_author 提问通道窄面——桥本地执行缝
   * （shell executeBridgeToolCall 自建 ToolContext）从本 ref 取件注入 ctx，桥车道与
   * leader runLoop 车道同享提问卡回路。缺省 undefined = 工具 graceful 降级（测试
   * stub / 未接线环境零崩溃，mirror skillExecutor? optional 先例）。
   */
  questionChannel?: QuestionChannelRef;
  executeSkillByName(
    sessionId: string,
    skillName: string,
    request?: string | { input?: string },
    options?: SkillExecutorInvokeOptions,
  ): Promise<SkillExecutionResult>;
  runSubagent(
    parentSessionId: string,
    role: string,
    prompt: string,
    options?: SkillExecutorInvokeOptions,
  ): Promise<{ content: string }>;
  /**
   * Story 4.5：leader 侧工具子 agent 派发 seam（yaml 契约驱动，design §3.3 / D1-b）。
   *
   * runChildAgent 变体——区别在 system/user 来源：runChildAgent/loadAgentDefinition 读 `.md`
   * agent definition（systemPrompt + allowedTools frontmatter）；本方法读 `prompts/<role>.yaml`
   * （ADR-4 单契约源：system 段 + user 段 mustache 模板），caller 传 vars 渲染 user 段 + allowedTools
   * 限制可见工具（caller 责任收窄白名单，防子 agent 拿写工具）。
   *
   * 派发机制同 runChapterChain：经 SubagentRuntime.dispatch（createChildSession + narrowPermission +
   * evict），child session 跑 runLoop（system = yaml system + baseRuntimeSystemPrompt；tools =
   * allowedTools 过滤；maxSteps 30）。只返 `{content}`（context isolation：子 agent 只回最终内容）。
   *
   * @param parentSessionId  leader 会话（dispatchSubagent 父）。
   * @param role             prompts/<role>.yaml 的 role（如 'director-agent'）。
   * @param vars             user 段 `{{var}}` 渲染变量（renderTemplate）。
   * @param options.abort    子 agent abort 信号。
   * @param options.spawnDepth 入口 spawnDepth（leader→子 agent 兄弟于 leader→chain，depth+1）。
   * @param options.allowedTools 可见工具白名单（缺省→全工具，慎用）。
   * @param options.modelOverride 9.8 W1：per-spawn 模型覆盖——显式 `${keyId}::${modelId}`
   *   ref 或 `pool:<池名>` 引用（随机家族去重抽取 + 窗口/thinking 按 ref 重算跟随）。编排
   *   参数非用户控制面（2026-08-21 决策 6dc39ac3 消灭的是工作台 per-session 选择器）。
   * @param options.sceneTag 9.8 W3：场景计量标签（'model-selected' 事件携带；议会派发件传 'council'）。
   * @returns `{content}` —— 子 agent assistant 内容（caller 按 role 的输出契约 parse）。
   *   9.8 W2：modelOverride 在场时附加 `resolvedModelRef`（池随机 pick / 显式 ref 的实收
   *   ref）——议会候选模型署名的数据源（leader 据此知道哪位成员由哪个模型代言）；无
   *   override（slot 路由）不落键（二态展开纪律，与 slot 懒解析时序一致）。
   */
  runAgentWithExplicitSystem(
    parentSessionId: string,
    role: string,
    vars: Record<string, string>,
    options?: ExplicitChildInvokeOptions,
  ): Promise<ExplicitChildResult>;
  /**
   * 09-21-subagent-bg-decouple（design §1.2 / R1）：后台子 agent 派发 seam——spawn_agent_bg 工具
   * 经此立返句柄（不等子 agent 跑完）。与 runSubagent 同一条 child runLoop 路径（createChildSession
   * + narrowPermission + .md 契约 allowedTools），差异：调用方不 await（结果经 BgTaskRegistry 送达）、
   * finally 豁免 evictSession（子会话保留可检视）、子 run 走自身 sessionId 的 beginRun 生命周期
   * （abort-run 既有通道可停）、独立 AbortController 不透传 leader turn 的 ctx.abort（design §2）。
   *
   * optional（mirror loadSkill?）——旧 runtime / 测试 mock 未实现时工具层 graceful 降级。
   *
   * @param options.spawnDepth 入口 spawnDepth（leader→子 agent depth+1，深度闸照用）。
   * @param options.notify 结果送达通道（缺省 'toast'；消费面在 W2）。
   * @returns BgTaskHandle（taskId / childSessionId / role / status:'running'）——同步返回。
   */
  runSubagentBackground?(
    parentSessionId: string,
    role: string,
    prompt: string,
    options?: { spawnDepth?: number; notify?: BgNotifyChannel },
  ): BgTaskHandle;
  /** Background subagent checkpoint resume entry (shared by bg_task_resume tool and shell IPC). */
  resumeBgTask?(
    taskId: string,
    options?: {
      projectPath?: string;
      initiatedBy?: BgTaskInitiator;
      additionalPrompt?: string;
      newParentSessionId?: string;
    },
  ): Promise<ResumeBgTaskResult>;
  /**
   * Story 4.0：leader `write_chapter` tool 经此派发写章战术链段（design §4.7/§4.8 / implement.md 6.1）。
   * runtime（WorkflowRuntime）实现此方法（Step 5.2 已建）；leader runLoop 的 tool ctx.skillExecutor 即
   * runtime，故 local tool 可经 ctx.skillExecutor.runChapterChain(...) 触发链段（mirror spawn_agent 模式）。
   *
   * 4.1 Step 4：options.onAccept（accept 分支产 chapter_accept，不写盘）+ options.nowISO（入口注入时间戳）。
   *
   * 4.3 Step 1（CR-2）：options.resume.fromSnapshot=true 时，runChapterChain 读 runState.getChainSnapshot
   * （parentSessionId）→ 推导 resumedCompletedNodes + initialArtifacts → runChain 跳过已完成节点（design §3.3）。
   * 缺省（不传 / fromSnapshot=false）→ 从头跑（4.0 行为，向后兼容）。chainSnapshot 缺/损坏 → graceful 降级
   * （从头跑 + warn 日志，AC7 不静默认错）。leader 再派 resume directive 经 options 传——IPC 接通留 Step 3。
   */
  runChapterChain(
    parentSessionId: string,
    initialArtifacts: Record<string, unknown>,
    options?: {
      requirement?: string;
      abort?: AbortSignal;
      nativeOperation?: import('./nodes/native-chapter-operation').NativeChapterOperationInput;
      onAccept?: (
        snapshot: import('./contracts/run').RunSnapshot,
        ctx: { nowISO: string },
      ) => import('@closure/shared-contracts').ChapterAcceptResult | undefined;
      nowISO?: string;
      /** 4.3 Step 1 / CR-2：resume 读回 directive（additive optional，缺省 = 从头跑）。 */
      resume?: {
        fromSnapshot?: boolean;
        /**
         * 链流程重排 W2（R3 终稿手改通道）：人手改正文**全文**（resume-chapter-chain action='accept'
         * 携带）。runChapterChain resume 读回处经 applyEditedDraft 单源覆写 draft.initial（text +
         * wordCount 机械重算 + 申报类 stale 清理）——E 段续跑对改后正文提取。shell resume 入口 F1a
         * 立即落正文也用同一 helper 组候选（两入口单源）。
         */
        editedDraft?: string;
      };
      /**
       * 4.3 Step 2：checkpoint 策略（CheckpointPolicy，additive optional）。pauseStages 决定链段在哪些 checkpoint
       * scheduled pause（半自动/微操模式交还 leader 人检）。入口层（write_chapter / closureChainIpc）从
       * session.permissionMode 经 deriveCheckpointPolicy 推导后传入。缺省 = 全自动 no-pause（零回归）。
       */
      mode?: import('./contracts/run').CheckpointPolicy;
      /**
       * 4.3 Step 3：redo directive（design §3.4，additive optional）。配合 resume——移除 redo.nodeId 出
       * resumedCompletedNodes 让其重跑 + feedback 注入 draft-writer {{revisionFeedback}}。消费点 =
       * resume-chapter-chain IPC redo action（write_chapter 不直接用，签名对齐 runtime）。
       *
       * Story 7.1/7.2/7.4：revisionIntent / guardOverride / loopNodes additive optional（与 workflow.ts
       * WorkflowRuntime.runChapterChain redo 签名同步）。write_chapter auto_revise leader redo 用 revisionIntent
       * + loopNodes（闭环四节点）；IPC redo action 用 feedback / revisionIntent / guardOverride。
       */
      redo?: {
        nodeId: string;
        feedback?: string;
        revisionIntent?: import('@closure/shared-contracts').RevisionIntent;
        guardOverride?: 'force-accept';
        loopNodes?: string[];
      };
      /** 链事件通道（chain-delta / chain-node-done，缺省不开零回归）。 */
      emitChainEvent?: (event: ChainStreamEvent) => void;
    } & import('./runtime/workflow/creativePreferenceGuidance').ChapterChainPostWriteRunOptions,
  ): Promise<RunSnapshotSummary>;
  /**
   * dogfood R2 #105 缝①（R2.1）：write_chapter 自家租约重入分派所需的快照 seam。
   *
   * runtime（WorkflowRuntime）已实现两方法（resume IPC abort 入口 / RunStateStore 读回的既有
   * 成员）；leader runLoop 的 tool ctx.skillExecutor 即 runtime，结构化类型天然满足。
   *
   * write_chapter busy 检测点解析 `chain_run_active|heldBy=<id>` 识别自家 paused 链时：
   * - getChainSnapshot 读快照 chapter_brief_input.brief 与本次 chapterBrief 比对——有差异（①②改卡
   *   语义）→ clearChainSnapshot 释放租约 + fresh 重跑（briefHash 变 → cardChanged=true → 全量重查）；
   * - 无差异 / 无 brief / 拿不到快照（③维持原案默认语义）→ resume:{fromSnapshot:true} 裸 continue
   *   重调（挂起 belt 自动转重查 + approvedDeviations 绑定）。
   *
   * optional——mock / 旧 runtime 不实现时 write_chapter 拿不到快照 → 按缺省语义保守走 resume。
   */
  getChainSnapshot?(sessionId: string): import('./contracts/run').RunSnapshot | undefined;
  /** R2.1 分派规则 fresh 车道用（mirror runtime.clearChainSnapshot：释放活动链守卫 + 清快照）。 */
  clearChainSnapshot?(sessionId: string): boolean;
  qualifyChapterLanding?(
    sessionId: string,
    original: ChapterAuthorReference | undefined,
    chapterId: string,
    create: boolean,
  ): Promise<boolean>;
  /**
   * 2026-10-22 read-context（Q1/Q12/CR6）：write_chapter 消费点解析请求局部阅读上下文
   * （H/T/POV 冻结投影，native host 唯一构造点铸造——grant 重读 + answer 逐字重校后产出）。
   * 返回 host closed-vocab 结果；`undefined` = 未接线 / 会话身份不匹配（无 trusted context，
   * 调用方记 note 后跳过 T-bound 取数，绝不整书「latest」兜底）。mirror qualifyChapterLanding
   * 的 ordinary（NativeTurnReference）/ manual（author ref）双路形态。
   */
  resolveNativeReadContext?(
    sessionId: string,
    original: ChapterAuthorReference | undefined,
    episodeId: string | undefined,
  ): Promise<import('@closure/shared-contracts').NativeReadContextResolution | undefined>;
  landChapterCandidate?(
    sessionId: string,
    candidate: import('@closure/shared-contracts').ChapterAcceptArtifact,
    original: ChapterAuthorReference,
    abort: AbortSignal,
    createPlan?: NonNullable<
      ReturnType<typeof import('@closure/shared-contracts').planAutoCreateChapter>
    >,
    episodeId?: string,
  ): Promise<ToolResult>;
  applyChapterStorySync?(
    sessionId: string,
    payload: NonNullable<import('./contracts/run').RunSnapshotSummary['storySync']>,
    original: ChapterAuthorReference,
    abort: AbortSignal,
  ): Promise<ToolResult>;
  publishManualChapterQuestion?(
    input: import('@closure/shared-contracts').PiNativeManualChapterContentQuestion,
  ): Promise<void>;
  prepareChapterOperation?(
    sessionId: string,
    artifacts: Record<string, unknown>,
    control: import('./nodes/native-chapter-operation').NativeChapterOperationInput,
  ): Promise<void>;
  /** Select and claim an existing exact paused chapter from this actual live author call. */
  prepareChapterContinuation?(
    sessionId: string,
    params: { episodeId: string; chapterBrief?: unknown },
    original: NativeTurnReference | undefined,
    validateBrief?: (brief: unknown) => void,
  ): Promise<{ runId: string; replan: boolean } | undefined>;
  runChapterAuthorAction?<T>(
    sessionId: string,
    params: {
      chapterId: string;
      runId: string;
      candidate: unknown;
      storyDecisions?: unknown;
      createPlan?: unknown;
      episodeId?: string;
    },
    execute: (
      occurrence: import('@closure/shared-contracts').PiNativeOccurrenceContext,
    ) => Promise<T>,
    actionKey?: string,
  ): Promise<T>;
  /**
   * Story 3.4（C-A1 backfill 接线）：leader `diagnose_impacts` tool 经此触发旧章 world-state 补提取
   * （design §3 / world-state-backfill.ts:146）。mirror runChapterChain 模式——runtime 持 generateImpl +
   * 能构造 writeWorldEvents writer（registry.get('write_world_events')），故 local tool 经
   * ctx.skillExecutor.runBackfill(...) 触发。
   *
   * 流程：读 project.yaml → 对每个已写 episode 解析 chapterId（resolveChapterIdForEpisode）→ 读 prose →
   * 组装 BackfillInput → backfillWorldState（5 轴 extractor + merge + writer）。
   *
   * **幂等**：per-slice idempotency（稳定 slice.id `${episodeId}:${storyTime}` 替换不累积）。
   * **graceful**：generateImpl 不可用 / 无旧章 / 读盘失败 → {ok:false, reason}（不崩，caller 继续 degrade）。
   * **context isolation**：只返汇总计数（episodesProcessed/Written/totalPatches）+ ok/reason，不灌全 writes。
   *
   * optional——旧 runtime / mock 不实现此方法时 diagnose_impacts 走 graceful degrade 路径（mirror loadSkill?）。
   *
   * @param parentSessionId leader 会话（resolve projectPath）。
   * @param options.abort   backfill abort 信号。
   * @returns               摘要（context isolation——汇总计数 + ok/reason）。
   */
  runBackfill?(
    parentSessionId: string,
    options?: { abort?: AbortSignal; force?: boolean },
  ): Promise<{
    ok: boolean;
    episodesProcessed?: number;
    episodesWritten?: number;
    totalPatches?: number;
    degraded?: boolean;
    reason?: string;
    /**
     * Story 8.1 Step 6：summary 重建 pass 成功物化数（重提取落表后逐 episode materialize）。
     * 仅当 materialize_chapter_summary 工具已注册（pass 真跑）才携带——旧 wiring 返回形状零变。
     */
    summariesMaterialized?: number;
    /**
     * Story 8.1 Step 6：per-episode 物化失败明细（容错不中断整批；有失败才携带）。
     * summary 是二级 DERIVED 缓存——其失败不翻 ok/degraded/reason，只经此字段透传。
     */
    summaryFailed?: Array<{ episodeId: string; error: string }>;
  }>;
  listSkillNames?(sessionId: string): Promise<string[]>;
  /**
   * Stage 2（Misaka v0.19.29 CardOwner 并行看板）：日常对话并行拆卡入口——委托宿主 NativeDialoguePorts.dispatchDeepCardBoard。
   * 宿主未注入端口时返回 undefined，工具层优雅降级。
   */
  dispatchDeepCardBoard?(
    input: import('@closure/shared-contracts').CardBoardDispatchInput,
  ): Promise<import('@closure/shared-contracts').CardBoardRunView | undefined>;
  /**
   * Stage 2（Misaka v0.19.29 R40 Consultation）：对已完成（completed）子卡发起只读侧挂追问——委托宿主 NativeDialoguePorts.consultCompletedCard。
   * 宿主未注入端口时返回 undefined，工具层优雅降级。
   */
  consultCompletedCard?(
    input: import('@closure/shared-contracts').DeepInquiryConsultInput,
  ): Promise<import('@closure/shared-contracts').DeepInquiryConsultResult | undefined>;
}

/**
 * dogfood T1 Stage 2（design §3.1 / #27①）：增量 delta 事件载荷。messageId = runLoop 预分配的
 * assistantId——终帧 assistant 消息/事件用同一 id（消除「占位消息→终帧合并」的 id 漂移，r4 坑 5）。
 * channel 区分正文与深度思考（#27② reasoning 穿线）。additive：既有消费者不认识 delta 变体照旧忽略。
 * dogfood R2 #30：channel 增 `tool`——工具参数流活性（正文毕、参数仍在流的静默窗指示）；
 * toolName 仅该调用首块携带。
 */
export interface StreamDeltaData {
  messageId: string;
  channel: 'text' | 'reasoning' | 'tool';
  delta: string;
  /** `tool` 通道：调用首块携带的工具名。 */
  toolName?: string;
}

/**
 * 子4 W4（09-12 agy MCP 工具桥）：桥车道运行期通知载荷。`soft-denied` = **MCP 主体**软拒
 * 三形态任一信号命中（预授权缺失——W0 §2 matcher）；`sendback` / `sendback-missed` =
 * present_result 打回一次 / 二次未调接受（§5.3）。
 *
 * 09-19 工具面修复批 R5：新增 `builtin-tool-started`——模型发起 agy **内置**工具调用
 * （非桥工具族；`toolName` 携被调工具名）。纯观测相位：只报告「模型离开了桥工具族」，
 * 不断言该调用失败（内置步可成功也可被 headless 权限软拒——research f8 §5.4）。
 * R6（F13）：新增 `builtin-tool-denied`——该内置调用被 headless 权限系统拦下（软拒的
 * 内置工具主体侧；与 `soft-denied` 的 MCP 预授权语义分开）。
 * W4（09-25 停摆轻推/F-505）：新增 `stall-nudged`——turn 以纯「合规确认」收场且零桥
 * 调用（真任务被吞）→ 已同会话注入续跑指令恰一次。救援动作非拒绝；不携 toolName。
 */
export interface AgyBridgeNoticeData {
  notice:
    | 'sendback'
    | 'sendback-missed'
    | 'soft-denied'
    | 'builtin-tool-started'
    | 'builtin-tool-denied'
    | 'skill-narrow-denied'
    | 'stall-nudged';
  /**
   * `builtin-tool-started` / `builtin-tool-denied` / `skill-narrow-denied`：被调（被拒）工具名
   * （其余信号缺席；denied 形态由 stderr 兜底信号检出时可缺席——缺席即不带键）。
   */
  toolName?: string;
}

/**
 * 09-12 子5 R6（design §11）：leader 会话上下文窗口占用快照载荷。usedTokens =
 * prepareContext loadTokens × 校准比（估算口径与压缩触发同源——同一份计算，非两处
 * 公式各自维护）；windowTokens = **注入原值**（contextWindowTokens 未注入 → null——
 * UI 收 null 隐藏条，不得用 1M 缺省充数，那是压缩行为的防御回落不是显示真相，与
 * assignmentContextWindowTokens「不猜窗口」语义一致）；redlinePercent = clamp 后生效
 * 红线（UI 红线变色消费——与红线压缩触发同值）。仅 leader 对话流式车道发射
 * （child/chain 事件不含本变体；非流式 sendMessage 无事件面不发）。
 */
export interface ContextUsageEventData {
  usedTokens: number;
  windowTokens: number | null;
  redlinePercent: number;
  provenance?: 'native-prepared-estimate';
  compactionEnabled?: boolean;
}

/**
 * 09-12 子2 fallback chains（design §7）：一次模型切换的运行期事件载荷。from/to 是网关
 * 环回传的**真实身份**（from = 失败家的解析身份，to = 接管条目 ref）；`attempt` 为 1-based
 * 失败 attempt 序号。链车道（ChainStreamEvent 同型变体）由 chapter-chain 装配处补
 * nodeId/role（链节点运行卡按它翻转「当前模型」chip）；leader/child 车道不携带。
 * additive：既有消费者不认识 'model-fallback' 变体照旧忽略。
 *
 * CR-15（09-12 子2 CR 批）：载荷单源 = shared-contracts `ModelFallbackSwitchEvent`
 *（contracts/generation.ts）+ 链车道扩展（nodeId/role）——RuntimeEventPayload /
 * ChildInnerEvent / ChainStreamEvent 三变体共用本接口；shell 侧 FallbackSwitchEvent 与
 * provider 缝 ModelFallbackSwitch 同引契约类型。
 */
export interface ModelFallbackEventData extends ModelFallbackSwitchEvent {
  runId?: string;
  phase?: string;
  /** 链车道专用：发生切换的链节点（链卡 chip 定位）；leader/child 车道缺席。 */
  nodeId?: string;
  /** 链车道专用：节点角色（与 chain-delta 的 role 同源）。 */
  role?: string;
}

export type ChildInnerEvent =
  | {
      type: 'assistant';
      data: {
        id: string;
        content: string;
        toolCalls?: ToolCall[];
        /**
         * dogfood T1 Stage 5（#27② child 侧补齐）：child 终帧 reasoning 透传——child 占位
         * 流式期折叠块在终帧后不丢（mirror leader assistant 事件 additive 字段）。
         */
        reasoning?: string;
        /**
         * BMad CR-T1-017：child 终帧 kind 透传（mirror leader assistant 事件 additive 字段——
         * S5 给 reasoning 修过同型缺口，kind 漏修）。aborted_partial 在子 agent 面可辨（UI 直出
         * 跳过打字机，PRD AC「标记可辨」无车道限定）。
         */
        kind?: SessionMessage['kind'];
      };
    }
  | { type: 'tool'; data: { id: string; results: ToolCallResult[] } }
  | { type: 'delta'; data: StreamDeltaData }
  | { type: 'started'; data: Record<string, never> }
  | { type: 'model-fallback'; data: ModelFallbackEventData }
  | { type: 'model-selected'; data: ModelSelectedEventData }
  | { type: 'model_retry'; data: import('@closure/shared-contracts').ModelRetryStatusEvent }
  | { type: 'run_phase'; data: import('@closure/shared-contracts').AgentRunPhaseEvent };

/**
 * 9.8 创作模式 W3（design D9/§3）：'model-selected' 事件载荷（keyId/modelId = override
 * 解析的实收 ref，与 resolvedModelRef 回传同源同值）。
 */
export interface ModelSelectedEventData {
  keyId: string;
  modelId: string;
  /** 场景计量标签（如 'council'）；缺省缺席（二态展开——非场景派发不落键）。 */
  sceneTag?: string;
}

export interface ChildStreamEvent {
  source: 'subagent' | 'skill';
  role: string;
  sessionId: string;
  depth: number;
  event: ChildInnerEvent;
}

/**
 * dogfood T1 Stage 6（design §4 / r1）：写章链节点事件载荷。`chain-delta` = 节点流增量
 * （seq = 该 nodeId 在本会话的流式轮次计数，redo/loopNodes 重跑 +1——UI 按 (nodeId, seq)
 * 拼接防旧流混入，r1 坑）；`chain-node-done` = 节点边界步进（status：
 * 'done' | 'error' | 'blocked'，以及 `CHAIN_RUN_SENTINEL_NODE_ID` 终态帧的 run status）。
 * additive：既有消费者不认识这两变体照旧忽略。
 *
 * 09-13 子2 W1（design §1）：`channel` 双通道——text = 正文增量（现状仅 draft-writer 阶段二，
 * 语义不变）；reasoning = 思考流增量（W1 起逐 LLM 节点开）。缺省 'text'（旧事件无此字段 =
 * 正文流，additive 零破坏）。
 */
export interface ChainNodeDeltaData {
  runId?: string;
  nodeId: string;
  role: string;
  /**
   * 产出阶段标注：draft-writer 相位 'research' | 'writing' | 'declaration'（design §1 H2
   * phase union——子3「写作三层」分层锚）；单发 JSON 节点缺省不带。
   */
  phase?: string;
  /** 流通道（缺省 'text'——正文流语义与既有 UI 解信封依赖不变）。 */
  channel?: 'text' | 'reasoning';
  /** 该轮 assistantId（与 makeAgentLoop / llm-node 预分配的轮消息同 id——UI 侧轮次分段用）。 */
  messageId: string;
  delta: string;
  /** 流式轮次计数（同一 nodeId 每 run 首条 delta 时 +1）。 */
  seq: number;
}

/**
 * 哨兵 paused 帧暂停理由枚举（09-13 子2 W4 design §4）：五暂停面——'escalate'（灰区裁决
 * escalate-pause）/ 'brief'（readonly 档规划卡人审）/ 'draft'（出发核查挂起 researchSuspension
 * 动态 pause）/ 'revision-guard'（保义护栏 soft-violation 动态 pause）/ 'final'（终稿人审
 * checkpoint）。
 */
export type ChainNodeDonePauseKind = 'final' | 'escalate' | 'brief' | 'draft' | 'revision-guard';

export interface ChainNodeDoneData {
  runId?: string;
  nodeId: string;
  status: string;
  /**
   * 09-13 子2 W4（design §4）：哨兵 paused 帧的暂停理由（additive——仅 `CHAIN_RUN_SENTINEL_NODE_ID`
   * 终态帧携带，普通节点 done 帧不带）。时间线（子3）暂停瞬间可显理由——现有 metadata/summary
   * 通道是 run 结束后的，不够即时（prd R4）。投影单源 = workflow `deriveSentinelPauseKind`
   * （五暂停面；escalatePause 优先于 stage 解析——escalate-pause 的 currentNodeId 停在 through
   * 节点，stage 会误报 'final'/'brief'）。边界声明（design §4）：escalate 的 findings/裁决理由
   * **不入链事件面**（走 metadata/summary 通道——子3 暂停档从 chapter_review metadata / IPC
   * summary 取）。非 paused 终态不携带。
   */
  pauseKind?: ChainNodeDonePauseKind;
}

/**
 * 09-13 子2 W3（design §2）：节点产出快照摘要（`chain-node-artifact` 事件载荷）五 kind。
 *
 * 装配处投影包装（`nodes/chain-node-artifact.ts` 发射形态表单源）在**节点 run 终态后**从 artifact
 * 机械投影产 summary——不侵入节点实现（快照是投影非节点职责）。全部投影 unknown 安全读取
 * （recordOf 防御），缺字段降级 line『（快照缺失）』不造数据；error / blocked 终态走通用行
 * （M4——投影守卫前置判 `{error:true}` 先于产物投影）。
 *
 * UI 镜像同步纪律：`client/ui/src/shared/store/chainStreamBuffer.ts` 平行镜像本 union
 * （CHAIN_NODE_ORDER 先例——UI 包不依赖 agent 包）。
 */
export type ChainNodeArtifactSummary =
  /** 任务卡快照（brief-compiler：chapter_brief artifact 整体）。 */
  | { kind: 'brief-card'; brief: Record<string, unknown> }
  /**
   * 条目清单（world-extractor×5 / promise-emergence）：items 封顶 50（design §6 量控），
   * total = 全量计数（截断时 UI 可示「N/total」）。
   */
  | { kind: 'items'; label: string; items: string[]; total: number }
  /**
   * 审读发现（brief-reviewer / multi-review / completeness-verify）：quote/note 截断 200；
   * total = 全量计数（rows 封顶 50）。verdict = 源 artifact 判定串（completeness 无 verdict
   * 字段——缺省不造）。
   */
  | {
      kind: 'findings';
      verdict?: string;
      summary: string;
      findings: ChainNodeArtifactFindingRow[];
      total: number;
    }
  /** 路由判决（route-agent：decision + reason）。 */
  | { kind: 'route-decision'; decision: string; reason: string }
  /** 单行机械摘要（纯代码节点 / LLM 节点一行产出 / error·blocked·快照缺失降级通用行）。 */
  | { kind: 'line'; line: string };

/** findings kind 单行：label = 维度/实体标签，severity = 源 artifact 原值透传（机械控制信号）。 */
export interface ChainNodeArtifactFindingRow {
  /** 维度/实体标签（multi-review 维名〔+subClass〕/ plan 维度 / completeness 实体标签）。 */
  label: string;
  /** 严重度/判定标记（block|warn|info / hard|soft / missing|under-developed——源值透传）。 */
  severity: string;
  /** 正文或对照引文（截断 200）。 */
  quote: string;
  /** 一句话说明（源 explanation/note，截断 200）。 */
  note: string;
}

/**
 * 09-13 子2 W3（design §2 M6 定案）：节点产出快照事件载荷。发射点 = 装配处 withNodeArtifact
 * 包装（节点 run 终态后），结构性先于同节点 `chain-node-done`（AC2 顺序断言钉死）；环重跑每圈
 * run 终态都发一份（seq 锚归组，不 dedupe）。additive：既有消费者不认识本变体照旧忽略。
 */
export interface ChainNodeArtifactData {
  runId?: string;
  nodeId: string;
  role: string;
  /**
   * 发射时读该 (session, node) 流式轮次计数器**当前值快照（不消耗）**——与该节点本轮流式
   * delta 同 seq 归组；从未开流的节点（纯代码位 / no-op 圈）= -1（计数器算术零点——
   * `nextChainNodeSeq` 的 `(get(nodeId) ?? -1) + 1` 隐式当前值；UI 可辨「无 attempt 锚」）。
   * 环重跑同 run 共用同 seq（delta 每 run 首条才分配）；跨 run（redo）随 delta seq+1。
   */
  seq: number;
  summary: ChainNodeArtifactSummary;
}

/**
 * 链事件哨兵 nodeId：run 级终态帧（chain-node-done 的 data.nodeId === 本值时 status =
 * runChain 终态 status——'completed' | 'aborted' | 'error' | 'blocked' | 'paused'
 * 〔09-13 W1a 起含 escalate-pause 形态；'auto_revise_pending' 已随链内回环退役〕）。与普通节点
 * id 空间隔离（真实节点 id 不含双下划线前后缀）。
 */
export const CHAIN_RUN_SENTINEL_NODE_ID = '__chain_run__';

/**
 * 09-13 子2 W4（design §3，B 路线定案）：链内工具调用事件载荷。发射 seam = `nodes/agent-loop.ts`
 * 工具执行循环体（executeCallSafely 后）——链内唯一带工具的循环（写手两阶段+补查+申报 + 核实
 * 子循环；createLlmNode 系节点 tools=[] 传空零调用），「draft-writer 阶段一 research 工具为主」
 * 自动成立（AC3）。leader/child 车道不发射（本事件链专用——链内工具调用零消息车道痕迹，
 * A「消息车道复用」已核实不可行）。
 *
 * inputSummary = 归一后 call.arguments JSON 截断 200（agent-loop 单一常数两消费点——与畸形参数
 * 回显先例同形）；status = 输出 `Error:` 前缀机械判；resultCount = 输出字符数恒档（seam 现实：
 * executeCallSafely 只返回 output 字符串——不强改其返回结构透传 ToolResult metadata，结构化计数
 * 档机会主义）。
 *
 * UI 镜像同步纪律：`client/ui/src/shared/store/chainStreamBuffer.ts` 平行镜像本类型
 * （CHAIN_NODE_ORDER 先例——UI 包不依赖 agent 包）。dispatcher default 忽略（additive）。
 */
export interface ChainToolEventData {
  runId?: string;
  /** 工具调用发生的链节点（当前唯一 'draft-writer-agent'——写手+核实子循环都在该节点位）。 */
  nodeId: string;
  toolName: string;
  /** 调用参数摘要（归一 JSON 截断 200 + '…'）。 */
  inputSummary: string;
  /**
   * 结果规模（**输出字符数恒档**——design §3 定谳：executeCallSafely seam 只返回 output 字符串，
   * 结构化计数需 seam 升级透传 ToolResult metadata，机会主义不承诺）。发射侧恒携带
   * （`output.length`）；optional 形态留给消费面容错（旧事件 / 降级通道）。CR 批 CR-7：三层
   * （本类型 / AgentLoopDeps.onToolCall / UI 镜像）注释同源，形态差异 = 发射恒带 vs 消费容错。
   */
  resultCount?: number;
  status: 'ok' | 'error';
}

export type ChainStreamEvent =
  | { type: 'chain-model-selected'; data: import('@closure/shared-contracts').ChainModelSelected }
  | { type: 'chain-delta'; data: ChainNodeDeltaData }
  | { type: 'chain-node-done'; data: ChainNodeDoneData }
  /**
   * 09-13 子2 W3（design §2）：节点产出快照事件——节点 run 终态后从 artifact 机械投影的
   * 五 kind summary（发射形态表单源 = `nodes/chain-node-artifact.ts`）。additive：既有消费者
   * 不认识本变体照旧忽略（UI dispatcher default 分支已核实零改动）。
   */
  | { type: 'chain-node-artifact'; data: ChainNodeArtifactData }
  /**
   * 09-13 子2 W4（design §3，B 路线定案）：链内工具调用事件（agent-loop 工具执行 seam 发射；
   * chapter-chain 装配方补 nodeId）。additive：既有消费者不认识本变体照旧忽略（UI dispatcher
   * default 分支零改动——已核实）。
   */
  | { type: 'chain-tool'; data: ChainToolEventData }
  /**
   * 09-12 子2 fallback chains（design §7/§8⑤）：链节点 LLM 的模型切换事件——data 带
   * nodeId/role（链节点运行卡据此翻转「当前模型」chip）。载荷单源 ModelFallbackEventData；
   * leader 的 RuntimeEventPayload 同型变体共用同一 data 接口。additive。
   */
  | { type: 'model-fallback'; data: ModelFallbackEventData }
  | { type: 'model_retry'; data: import('@closure/shared-contracts').ModelRetryStatusEvent }
  | { type: 'run_phase'; data: import('@closure/shared-contracts').AgentRunPhaseEvent };

/**
 * 09-12 稳定化 C 批 CR-P12：压缩摘要调用的流程标签 taskType 单源。runLoop 摘要 seam
 * （agent/loop.ts summarizationGenerate）恒携本值；leader 两车道装配闭包（workflow.ts
 * sendMessage / streamMessage）的 cacheControl 门控以本常量比对——此前生产/门控三处
 * 裸串复制，rename 任一处即静默失效（摘要重付 cache 写溢价且零测试红）。链段摘要
 * （nodes/agent-loop.ts gateSummarizationGenerate）走独立 seam 不经该门控，字面量保留
 *（writer 链红线文件零交集）。
 */
export const CONTEXT_SUMMARY_TASK_TYPE = 'context-summary';

/** Producer references only. The native host still adjudicates original authority and budget. */
export interface NativeTurnReference {
  readonly sessionId?: string;
  readonly originalRequestId: string;
  readonly runPlan?: { readonly planId: string };
  readonly toolOccurrence?: PiNativeLiveToolOccurrence;
}
export type ChapterAuthorReference =
  | NativeTurnReference
  | import('@closure/shared-contracts').PiNativeManualChapterAuthorRef;

export interface ToolContext {
  /** Native solver-only qualified skill/project reference reader. */
  referenceReader?: import('./skill/runtime/referenceResolver').ScopedSkillReferenceReader;
  /** Installed only by the genuine main manual workflow facade; never model params. */
  manualChapter?: {
    readonly author: import('@closure/shared-contracts').PiNativeManualChapterAuthorRef;
    readonly basis: import('@closure/shared-contracts').PiNativeChapterSourceBasis;
    readonly validateSource: () => Promise<void>;
  };
  sessionId: string;
  projectPath: string;
  abort: AbortSignal;
  nativeTurnReference?: NativeTurnReference;
  nativeOccurrence?: PiNativeOccurrenceContext;
  /** 冻结的请求局部阅读上下文投影（host 铸造；transport 边界 safeParse 复核）。查询参数/模型解读不能铸造或改写。 */
  readContext?: import('@closure/shared-contracts').NativeReadContext;
  /** Host-bound exact workbench scope; never derived from model manifest/parameters. */
  qualifyWorkbenchEffect?: (input: {
    toolId: string;
    targets: readonly import('@closure/shared-contracts').WorkbenchTarget[];
  }) => Promise<void>;
  nativeOperationTool?: <T>(
    input: { toolId: string; params: unknown },
    execute: (occurrence: PiNativeOccurrenceContext) => Promise<T>,
  ) => Promise<T>;
  /** Stage 2：CardOwner 看板与 R40 追问直通端口（测试或宿主直接挂载用；缺省回退 skillExecutor 同名方法）。 */
  nativeDialogue?: Pick<
    import('@closure/shared-contracts').NativeDialoguePorts,
    'dispatchDeepCardBoard' | 'consultCompletedCard'
  >;
  skillExecutor?: SkillExecutorRef;
  spawnDepth?: number;
  emitChildEvent?: (event: ChildStreamEvent) => void;
  /**
   * dogfood T1 Stage 6（design §4）：写章链事件通道（chain-delta / chain-node-done）——
   * 与 emitChildEvent 同模式由 streamMessage 装配处注入（sendEvent 包装）；write_chapter
   * 等 leader 工具转发给 runChapterChain（options.emitChainEvent）。缺省不开（mock / 非
   * 流式车道零事件）。
   */
  emitChainEvent?: (event: ChainStreamEvent) => void;
  /** Surface a tool's (e.g. skill's) pending confirmation to the UI. */
  emitConfirmation?: (pending: PendingConfirmationState) => void;
  /**
   * 9.3 强制选择（W2）：ask_author 提问通道——登记提问并挂起等作者提交（resolve/abort 经
   * runtime 面）。缺省 undefined = 工具 graceful 降级（无通道环境零崩溃，mirror skillExecutor?
   * optional 先例——测试 mock / 非 leader 车道不注入）。
   */
  questionChannel?: QuestionChannelRef;
}

export const MAX_SPAWN_DEPTH = 5;

export class SpawnDepthExceededError extends Error {
  constructor(
    public readonly depth: number,
    public readonly limit: number = MAX_SPAWN_DEPTH,
  ) {
    super(`Spawn depth ${depth} exceeds limit ${limit}; refusing further nesting.`);
    this.name = 'SpawnDepthExceededError';
  }
}

/**
 * A2（MR-1 残余修复轮）：第一方**应用证据**通道——resolved ≠ applied，结算采信的唯一
 * 证明面。仅第一方宿主代码（shell mutating builtin handler / 宿主登记的可信外部
 * application-evidence adapter）在**真实效果落地后**设置；模型可见的 output/metadata
 * 自证不采信。dispatch 结算按 services.applicationEvidenceAdapters 注册表判定 adapter
 * 可信性（未注册 adapter 的证据 = 不可证明 → 保守 unknown）。
 */
export type ToolEffectEvidence =
  | { adapter: string; applied: true; verifiedBy: string }
  | { adapter: string; applied: false; noEffect: true; verifiedBy: string; reason: string };

/** shell toolExecution（第一方 mutating builtin 执行面）的固定 adapter 身份。 */
export const SHELL_EFFECT_EVIDENCE_ADAPTER = 'shell-tool-exec@v1';

export interface ToolResult {
  title: string;
  output: string;
  modelImages?: import('@closure/shared-contracts').PiNativeToolImageSet;
  /**
   * Wave 9B: optional bounded canonical visual evidence packet (<= 3 images, <= 7500 tokens,
   * as-of-T spoiler-firewalled) preserved through tool results without stripping.
   */
  canonicalVisualEvidence?: import('@closure/shared-contracts').CanonicalVisualEvidence;
  metadata?: Record<string, unknown>;
  /**
   * A2 应用证据（见 ToolEffectEvidence）：由第一方 adapter 在真实效果落地后附加。
   * 不改变 ToolResult 对模型/UI 的呈现——仅 gateway durable 结算消费。
   */
  effectEvidence?: ToolEffectEvidence;
  /**
   * 标记该结果即为面向用户的最终答复。为 true 时，agent 主循环不再就此结果
   * 追加生成新一轮回复——用于 skill 这类「输出本身就是回答」的工具，避免
   * skill 已经对用户说完话后，父模型又把同样内容复述一遍。
   */
  terminal?: boolean;
}

export interface ToolDefinition<TParams = any> {
  id: string;
  description: string;
  parameters: z.ZodType<TParams>;
  execute: (params: TParams, ctx: ToolContext) => Promise<ToolResult>;
}

// ── Skill Types ──

export interface SkillInfo {
  name: string;
  description?: string;
  location: string;
  content: string;
}

// ── Session Types ──

export type MessageRole = 'system' | 'user' | 'assistant' | 'tool';

export type RetentionPriority = 'critical' | 'normal' | 'compressible';

/**
 * 消息携带图片的指针形态（task 09-01 B 波 R2.3 / dogfood #45）：path = 项目相对路径
 * （`inbox/images/<file>`，字节已落盘）；b64hash = 落盘字节 sha256 指纹（shell 转述
 * 缓存 key）；name = 展示名（附件 label）。**不内嵌 b64**——jsonl 防膨胀 + agent 零
 * FS（ADR-2），指针→字节的解析/归一/vision 路由收在 shell generate 缝。
 */
/**
 * Wave 9B: bounded inline multimodal image payload derived from `CanonicalVisualEvidence`
 * (strictly <= 3 images, <= 7500 tokens, spoiler-firewalled). Carried in memory on
 * `SessionMessage` for vision-capable writer/reviewer turns and degraded cleanly to text
 * anchors when vision is unsupported.
 */
export interface SessionInlineImage {
  b64Json: string;
  mimeType: 'image/jpeg' | 'image/png' | 'image/webp';
  label?: string;
  visualSummaryAnchor?: string;
  estimatedTokens?: number;
}

export interface SessionImagePointer {
  path: string;
  b64hash: string;
  name: string;
  /**
   * 指针所在项目根（session.projectPath，CR-001 决议 b / BMad CR 2026-09-01）：随线上
   * image part 透出，shell generate 缝据它**精确定位**读盘项目根（免注册库多候选扫描
   * 与跨项目同名歧义）。additive optional——旧消息无此字段缺省，shell 回落既有 fallback
   *（注册库候选根扫描 + b64hash 指纹消歧）。
   */
  projectPath?: string;
}

export interface SessionMessage {
  id: string;
  /** Exact committed native entry identity for branch selection; never inferred from id/content. */
  nativeEntryId?: string;
  /** Immutable question locators retained on a fresh author message, never a resumed grant. */
  nativeRecovery?: {
    kind: 'interrupted-native-question';
    reference: PiNativeRecoveredAuthorQuestion;
  };
  role: MessageRole;
  content: string;
  toolCalls?: ToolCall[];
  toolResults?: ToolCallResult[];
  createdAt: number;
  retention?: RetentionPriority;
  /**
   * 'aborted_partial' = 流式 abort/中断时已流出部分文本的保留（dogfood T1 §3.3——UI 直出跳过
   * 打字机）。additive optional（旧消息无 kind 照常）。
   *
   * dogfood R2 #16：'intent_restate'（Story 3.3 线 D 意图复述标记）已删——UI 快捷按钮移除后
   * 零消费者，loop 停止盖章。字面量保留仅为读旧会话 jsonl 兼容。
   *
   * dogfood R2 #93（2026-08-28）：'chain_completed_event' = resume 续链完成系统事件回注
   * （notifyLeaderChainCompleted 产）——role 是 'user'（该轮 user 侧输入即此事件），kind 标记
   * 「非作者发言」（jsonl 落盘可审计，防伪造用户消息）。UI 对 user 消息不消费 kind（普通
   * 气泡渲染）；LLM payload 组装（messagesToPayload）只看 role/content，kind 不进模型。
   *
   * system 稳定化（09-12）：'session_state_note' = interaction 会话状态注记（十三路 leader
   * 信号快照，turn 开始 diff 追加在消息尾）。同族语义：非作者发言 + jsonl 落盘审计 + kind
   * 不进模型（messagesToPayload 只看 role/content）。区别：UI 对此 kind **静默**（不渲染
   * 普通气泡——它是给 LLM 的状态广播，非对话内容）。
   *
   * 09-21-subagent-bg-decouple（design §3.2，W2 消费）：'bg_completed_event' = 后台子 agent
   * 完成（wake 通道排队 flush 后）合成事件回注——role 是 'user'（该轮 user 侧输入即此事件），
   * kind 标记「非作者发言」（同 chain_completed_event 族：jsonl 落盘可审计 + 不进模型 payload）。
   * W1 先扩词表（additive），生产写入点在 W2 notifyLeaderEvent bg 分支。
   */
  kind?:
    | 'intent_restate'
    | 'aborted_partial'
    | 'chain_completed_event'
    | 'session_state_note'
    | 'bg_completed_event'
    | 'methodology_nudge';
  /**
   * dogfood T1（#27② / design §6.3）：深度思考全文（终帧聚合值，与 delta 流独立）。
   * additive optional——旧 JSONL 无字段读回 undefined 零迁移。持久化 + 展示；
   * S4b（task 08-25 design §5.2）起**多轮回传**——messagesToPayload 装配 assistant
   * 消息时以 `reasoning_content` 字段回传（DeepSeek+tools / Kimi K3 硬义务；GLM 标准
   * API 忽略——无害），Anthropic 侧由协议层组 thinking 块。
   */
  reasoning?: string;
  /**
   * S4b（task 08-25 design §5.1/§5.2）：Anthropic thinking 块签名——工具循环须原样回传
   * （厂商校验签名；缺失时协议层跳过 thinking 块而非伪造）。与 reasoning 同生命周期
   *（终帧聚合 + 持久化；非 Anthropic 路径恒 undefined）。additive optional 零迁移。
   */
  reasoningSignature?: string;
  /**
   * Story 3.5 渐进披露：批量分组标记（additive optional，旧消息无字段 → 不分组，向后兼容）。
   * 运行时纯代码盖章（活跃批量存在时 workflow streamMessage/sendMessage 路径），不靠 LLM 自觉——
   * 范式：盖章=记账=纯代码。UI `<BatchGroup>` 按契约字段分组（非文本正则）。
   */
  batchId?: string;
  /** progress=批量中过程消息 / report=锚点收尾全景（end_batch 后同 turn 消息盖 report）。 */
  batchKind?: BatchKind;
  /**
   * Chat 图片附件指针（task 09-01 B 波 R2.3 / dogfood #45）：createUserMessage 从
   * image 附件提取；messagesToPayload 组 user 消息时按此出 image parts（指针形态）。
   * additive optional——旧消息无字段读回 undefined 零迁移（jsonl 形态守卫只查 role，
   * 读回天然兼容，persistence 无需改）。指针不内嵌 b64：见 {@link SessionImagePointer}。
   */
  images?: SessionImagePointer[];
  /**
   * Wave 9B: bounded inline canonical visual evidence images (<= 3 images, <= 7500 tokens,
   * spoiler-firewalled). Additive optional — absent on legacy turns (zero regression).
   */
  inlineImages?: SessionInlineImage[];
  /**
   * 09-12 子2 fallback chains（design §7.2）：本条 assistant 消息**实际由哪个模型生成**——
   * 网关环成功注记的 modelRef（解析真实身份，auto-pick 时非 {default,default} 哨兵）+
   * 发生过回退时的逐家失败记录。只在回退机械真正运行过（档位配了链）时由 runLoop 盖章；
   * additive optional——旧消息无字段读回 undefined 零迁移（images 同型先例）。
   * UI 终态徽标（「实际模型 B · 回退自 A」）消费面。
   */
  generatedBy?: {
    keyId: string;
    modelId: string;
    /** Provider-reported IDs remain attribution claims; the requested route stays modelId. */
    reportedModelIds?: readonly string[];
    /** 仅发生过回退时携带（二态——与响应 fallbackTrace 同语义）。 */
    fallbackFrom?: Array<{ keyId: string; modelId: string; reason: string }>;
  };
  usage?: PiNativeUsage;
  timing?: PiNativeTurnTiming;
}

export interface ToolCall {
  id: string;
  name: string;
  arguments: string;
}

export interface ToolCallResult {
  toolCallId: string;
  toolName: string;
  output: string;
  modelImages?: import('@closure/shared-contracts').PiNativeToolImageSet;
  canonicalVisualEvidence?: import('@closure/shared-contracts').CanonicalVisualEvidence;
  metadata?: Record<string, unknown>;
}

export type SessionStatus = AgentSessionStatus;

export type WorkflowRunStatus = SessionStatus;

export interface PendingConfirmationState {
  sessionId: string;
  callId: string;
  name: string;
  input: unknown;
  createdAt: number;
}

/**
 * ask_author 候选（D2 两层形态：方向句承载方向 + 可选短阐述/轴标签——不做完整设计，
 * 预支细设计 = 选项级一路生成）。
 */
export interface AuthorCandidate {
  /** 方向句：一行，分叉一眼可辨（ headline 承载方向——D11）。 */
  headline: string;
  /** 后果/走向提示（1-2 句；问题自明可省）。 */
  detail?: string;
  /** 分叉所在类型轴点标签（如「阻碍·内心自身」）。 */
  axisTag?: string;
}

/**
 * 作者对提问的提交（三态——D5 选后改写按自写计，故选候选与自写平级；'aborted' = 运行中止
 * 时解挂，语义是「放弃」不是「跳过空过」）。
 */
export type AuthorAnswer =
  | { kind: 'candidate'; index: number; text: string }
  | { kind: 'write'; text: string }
  | { kind: 'aborted' };

/** 单条待答提问（multi-slot：questionId 键，同 turn 多问并存——w1-probe T1④）。 */
export interface PendingQuestionState {
  ordinalDomains?: import('@closure/shared-contracts').ReadOrdinalDomainOptions;
  readContextChoices?: import('@closure/shared-contracts').ReadContextChoice[];
  readContextQuestion?: import('@closure/shared-contracts').ReadContextQuestionRef;
  discussionPlan?: import('../../../../packages/shared-contracts/src/contracts/workbench-discussion').WorkbenchDiscussionPlanRef;
  sessionId: string;
  questionId: string;
  question: string;
  candidates?: AuthorCandidate[];
  projectPath: string;
  createdAt: number;
  nativeRecovery?: {
    kind: 'interrupted-native-question';
    reference: PiNativeRecoveredAuthorQuestion;
  };
}

/** 工具层向提问通道登记的窄面（ToolContext.questionChannel）——只暴露 register；resolve 走 runtime 面供 IPC 回传。 */
export interface QuestionChannelRef {
  /** Re-emits an existing pending question after its durable host data is published. */
  refresh?(sessionId: string, questionId: string): void;
  register(
    sessionId: string,
    question: Omit<PendingQuestionState, 'sessionId'>,
    abort?: AbortSignal,
  ): Promise<AuthorAnswer>;
  /**
   * 9.3 W4 规则 A 读面（optional additive）：runLoop 派发段批前查该会话有否待答提问——
   * 写类工具写门判据之一。缺省（测试 fake 通道 / 非 leader 车道）= 无门零变化。
   */
  hasPending?(sessionId: string): boolean;
}

/** `question_pending` 事件载荷（按 sessionId / projectPath 路由）。 */
export interface PendingQuestionEventData {
  ordinalDomains?: import('@closure/shared-contracts').ReadOrdinalDomainOptions;
  readContextChoices?: import('@closure/shared-contracts').ReadContextChoice[];
  readContextQuestion?: import('@closure/shared-contracts').ReadContextQuestionRef;
  discussionPlan?: import('../../../../packages/shared-contracts/src/contracts/workbench-discussion').WorkbenchDiscussionPlanRef;
  questionId: string;
  question: string;
  candidates?: AuthorCandidate[];
  projectPath: string;
}

/** `question_resolved` 事件载荷（answered=false = 中止/清理——UI 清卡）。 */
export interface QuestionResolvedEventData {
  questionId: string;
  projectPath: string;
  answered: boolean;
}

export interface ConfirmationResolution {
  callId: string;
  approved: boolean;
}

export type SessionTitleSource = 'fallback' | 'auto' | 'manual';

export interface SessionTitleUpdatedEventData {
  sessionId: string;
  title: string;
  titleSource: SessionTitleSource;
  projectPath?: string;
}

export type RuntimeEventPayload =
  | {
      type: 'assistant';
      data: {
        id: string;
        content: string;
        toolCalls?: ToolCall[];
        reasoning?: string;
        usage?: PiNativeUsage;
        timing?: PiNativeTurnTiming;
      };
    }
  | { type: 'tool'; data: { id: string; results: ToolCallResult[] } }
  | { type: 'confirm_required'; data: PendingConfirmationState }
  | {
      type: 'done';
      data: { status: WorkflowRunStatus; usage?: PiNativeUsage; timing?: PiNativeTurnTiming };
    }
  | { type: 'error'; data: { message: string } }
  | { type: 'child'; data: ChildStreamEvent }
  | { type: 'compaction'; data: { compactedCount: number } }
  | { type: 'session-title-updated'; data: SessionTitleUpdatedEventData }
  | { type: 'run-started'; data: { kind?: 'bg_completed_event' | 'chain_completed_event' } }
  | { type: 'delta'; data: StreamDeltaData }
  | { type: 'chain-model-selected'; data: import('@closure/shared-contracts').ChainModelSelected }
  | { type: 'chain-delta'; data: ChainNodeDeltaData }
  | { type: 'chain-node-done'; data: ChainNodeDoneData }
  | { type: 'chain-node-artifact'; data: ChainNodeArtifactData }
  | { type: 'chain-tool'; data: ChainToolEventData }
  | { type: 'model-fallback'; data: ModelFallbackEventData }
  | { type: 'bridge-notice'; data: AgyBridgeNoticeData }
  | { type: 'context-usage'; data: ContextUsageEventData }
  | { type: 'bg-update'; data: BgTaskUpdateEventData }
  | { type: 'question_pending'; data: PendingQuestionEventData }
  | { type: 'question_resolved'; data: QuestionResolvedEventData }
  | { type: 'model_retry'; data: import('@closure/shared-contracts').ModelRetryStatusEvent }
  | { type: 'run_phase'; data: import('@closure/shared-contracts').AgentRunPhaseEvent }
  | {
      type: 'inquiry_milestone';
      data: import('@closure/shared-contracts').LeaderMilestoneEventPayload;
    };

export type RuntimeStreamEvent = RuntimeEventPayload;

export interface SessionState {
  /** Main-normalized display facts; never an execution or author grant. */
  chainModelHistory?: import('@closure/shared-contracts').ChainModelHistory[];
  id: string;
  title?: string;
  titleSource?: SessionTitleSource;
  agentName: string;
  projectPath: string;
  status: SessionStatus;
  permissionMode?: SessionPermissionMode;
  /** 单调守恒的不可变能力态（随 .meta.json 持久化，防重启/LRU 淘汰后 readonly 退化升权）。 */
  capabilityMode?: AgentCapabilityMode;
  /** 不可变会话级双轨作用域（'public' | 'adult'；缺省 Fail-Closed 为 'public'，子/分叉会话禁止升权）。 */
  trackScope?: import('@closure/shared-contracts').SessionTrackScope;
  /** 绑定的目标章节 ID（双轨会话绑定特定章节时透传，子/分叉会话沿用）。 */
  boundChapterId?: string;
  /** leader runLoop behavior mode (normal/discuss/plan), orthogonal to permissionMode. Undefined -> 'normal'. */
  behaviorMode?: AgentBehaviorMode;
  /** 参与档位（smart/steer/balanced/hands_off），缺省 'smart'。Session 级持久化。 */
  participationGear?: ParticipationGear;
  /**
   * 9.8 创作模式（design D1/§3）：会话级创作模式标志——开启后 leader system 注入议会协议段
   * （buildMainRunConfig gating，「开启后协议段生效 + 议会工作流可达」）。与 behaviorMode
   * （单 turn 风格）/ permissionMode（执行权）正交的编排姿态轴。Undefined → off（普通对话
   * 零议会段）。Session 级持久化，运行中拒改（下一轮生效，mirror setSessionBehaviorMode）。
   */
  creationMode?: boolean;
  /**
   * Story 3.5: balanced 档圈定的必问类别。Undefined → 三项全（BALANCED_ASK_CATEGORIES_DEFAULT）。
   */
  balancedAskCategories?: BalancedAskCategory[];
  /**
   * Story 3.5: hands_off 档灰区处置。false（缺省）= 仍停下问（安全默认）；true = 信任裁决器初审继续。
   * BLOCK 硬违规任何配置都不豁免（§4 硬性打断与档位解耦）。
   */
  trustAdjudication?: boolean;
  /**
   * 渐次披露 Level-2 工具展开集（跨进程重启与会话 LRU 淘汰持久化，冷恢复自动回灌）。
   */
  expandedDisclosureTools?: string[];
  messages: SessionMessage[];
  parentId?: string;
  children: string[];
  branchFromMessageId?: string;
  sessionRole?: 'primary' | 'child' | 'fork';
  createdAt: number;
  updatedAt: number;
  error?: string;
  skillRunState?: SerializedSkillRunState;
  /**
   * 9.3 强制选择（W2 / D10）：待答提问快照（multi-slot）——ask_author 挂起期间随 session meta
   * 持久化，会话重载据此重发 question_pending 重显卡。三写点清写：注册 / 解除 / 中止。
   * 运行时真相在提问通道（promise 挂起面）；本字段是持久化镜像（进程内以通道为准）。
   */
  pendingQuestions?: PendingQuestionState[];
  /**
   * 9.5 动态选方法论（W2 / D4）：克制指纹——推荐信号行（判定成功态）进入快照产物时写入
   * 当前判定输入指纹；同指纹不重提（克制语义跨重启持久）。模块级判定缓存防重算（进程内），
   * 本字段防重提（跨重启）——两者分工。老会话无字段 = undefined = 门照常评估。
   */
  methodologyRecFingerprint?: string;
  /**
   * 9.6 研究真实性（W4 / D4.2）：真实性预检克制指纹——查证建议信号行（判定成功态）进入
   * 快照产物时写入当前判定输入指纹；同指纹不重提（克制语义跨重启持久）。与 9.5 克制指纹
   * 分工同构：模块级判定缓存防重算（进程内），本字段防重提（跨重启）。老会话无字段 =
   * undefined = 门照常评估。
   */
  researchRecFingerprint?: string;
  contextState?: import('./context/contextManager').ContextState;
  pinnedContext?: import('./context/pinnedContext').PinnedContextItem[];
}
