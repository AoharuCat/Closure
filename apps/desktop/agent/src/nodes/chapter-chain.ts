import { gzipSync } from 'node:zlib';
import { CHAPTER_CHECKPOINT_STAGES } from './chapter-checkpoint-stages';
import type { ChainLoopConfig, ChainNodeDef } from '../contracts/run';
import type { SessionState } from '../types';
import type { GenerateFn, LlmNodeDeps } from './llm-node';
import { createBriefCompilerNode } from './brief-compiler-node';
import { createBriefReviewerNode } from './brief-reviewer-node';
import { createRevisionOptimizerNode } from './revision-optimizer-node';
import { createRevisionGuardNode, createRouteNode } from './chapter-nodes';
import { createMultiReviewNode as createReaderAuditNode } from './multi-review-node';
import { createWriterNode, type WriterNodeDeltaPayload, type WriterNodeDeps } from './writer-node';
import { createResearchVerifier } from './research-verifier';
import { createStorySyncNode } from './story-sync-agent';
import {
  getPostAcceptAtlasAutoReflowHandler,
  setPostAcceptAtlasAutoReflowHandler,
  type AtlasPostWriteAutoReflowInput,
  type AtlasPostWriteAutoReflowItemResult,
  type AtlasPostWriteAutoReflowOutcome,
  type AtlasPostWriteSemanticReviewCallback,
  type AtlasSyncCandidate,
  type AtlasSyncConflictFinding,
  type AtlasSyncConflictReason,
  type AtlasSyncConflictSummary,
  type PostAcceptAtlasAutoReflowHandler,
  type PostAcceptAtlasAutoReflowInput,
} from '../tool/atlas-sync';
import {
  createPostAcceptAtlasSemanticReviewCallback,
  type PostAcceptAtlasSemanticReviewContext,
} from './postWriteAtlasSemanticReview';
import {
  runPostAcceptAtlasSyncReflow,
  type StorySyncAtlasAutoReflowSummary,
} from './postWriteAtlasSyncHelper';
export {
  CANONICAL_POST_WRITE_PERSISTENCE_TARGETS,
  COMPACT_BUDGETED_POST_WRITE_COVERAGE,
  EXTRACTION_SEGMENT_SHARED_CALLBACK_KEYS,
  FULL_5AXIS_POST_WRITE_COVERAGE,
  type CanonicalPostWritePersistenceTarget,
  type ExtractionSegmentSharedCallbackKey,
  type PostWriteTargetCoverageEntry,
} from './postWriteParityContract';

export {
  getPostAcceptAtlasAutoReflowHandler,
  setPostAcceptAtlasAutoReflowHandler,
  type AtlasPostWriteAutoReflowInput,
  type AtlasPostWriteAutoReflowItemResult,
  type AtlasPostWriteAutoReflowOutcome,
  type AtlasPostWriteSemanticReviewCallback,
  type AtlasSyncConflictFinding,
  type AtlasSyncConflictReason,
  type AtlasSyncConflictSummary,
  type PostAcceptAtlasAutoReflowHandler,
  type PostAcceptAtlasAutoReflowInput,
  type StorySyncAtlasAutoReflowSummary,
};
import { currentChainNodeScope } from '../runtime/chainNodeScope';
import type { NativeTurnReference } from '../types';
import {
  createWorldExtractorNode,
  createWorldMergeNode,
  evaluateWorldSimTickTrigger,
  getPostWorldMergeUndercurrentReconciler,
  getWorldSimTickScheduler,
  reconcileUndercurrentManifestation,
  setPostWorldMergeUndercurrentReconciler,
  setWorldSimTickScheduler,
  type ScheduleWorldSimTickPayload,
  type UndercurrentManifestationHookInput,
  type UndercurrentManifestationHookResult,
  type UndercurrentManifestationReconciler,
  type WorldGenerationPublisher,
  type WorldSimTickScheduler,
  type WorldSimTickTriggerDecision,
  type WorldSimTickTriggerEvaluationInput,
  type WorldWriter,
} from './world-extractor-node';

export {
  evaluateWorldSimTickTrigger,
  getPostWorldMergeUndercurrentReconciler,
  getWorldSimTickScheduler,
  reconcileUndercurrentManifestation,
  setPostWorldMergeUndercurrentReconciler,
  setWorldSimTickScheduler,
  type ScheduleWorldSimTickPayload,
  type UndercurrentManifestationHookInput,
  type UndercurrentManifestationHookResult,
  type UndercurrentManifestationReconciler,
  type WorldSimTickScheduler,
  type WorldSimTickTriggerDecision,
  type WorldSimTickTriggerEvaluationInput,
};
import { createPromiseEmergenceNode } from './promise-emergence-node';
import { createArcEmergenceNode } from './arc-emergence-node';
import { createEmotionVerifyNode } from './emotion-verify-node';
import { createLintNode } from './lint-node';
import { createCompletenessVerifyNode } from './completeness-verify-node';
import { createFeedbackLedgerNode, FEEDBACK_LEDGER_NODE_ID } from './feedback-ledger-node';
import { createChapterSummaryNode } from './chapter-summary-node';
import { createStoryTimeDriftNode } from './storytime-drift-node';
import { createMentionLedgerNode } from './mention-ledger-node';
import { tagChinese } from '../audit/pos-tagger';
import { registry } from '../tool/registry';
import { executeChainToolCall } from '../gateway';
import { logger } from '../logger';
import {
  type PostWriteDepthAxis,
  type SlotAssignment,
  type TaskModelSlot,
  type WriteWorldStateRequest,
} from '@closure/shared-contracts';
import type { ModelFallbackEventData, ChainToolEventData } from '../types';
import type { CreateNativeAgentLoopSession } from './native-agent-loop';
import { withNodeArtifact, type ChainNodeArtifactEmit } from './chain-node-artifact';
import {
  assignmentContextWindowTokens,
  assignmentFallbackChain,
  assignmentModelRef,
  assignmentThinkingControl,
} from '../runtime/taskModelRouting';
import { readContextPolicy } from '../runtime/contextPolicy';
import {
  CHAPTER_CHAIN_POST_WRITE_MODES,
  COMPACT_CHAPTER_CHAIN_LOOPS,
  COMPACT_CHAPTER_CHAIN_STAGES,
  COMPACT_CHAPTER_CHAIN_STEP_IDS,
  buildCompactPostWriteNodes,
  createCompactChapterChainNodes,
  mapLegacyNodeToCompactStep,
  type ChapterChainPostWriteMode,
  type PostWriteBudgetPolicy,
} from './postWriteCompactPipeline';

export {
  CANONICAL_CHAPTER_STAGE_IDS,
  CANONICAL_SEVEN_STAGE_PIPELINE,
  mapNodeToCanonicalChapterStage,
  type CanonicalChapterStageDescriptor,
  type CanonicalChapterStageId,
} from '../runtime/storyContextCompiler';
export {
  CHAPTER_CHAIN_POST_WRITE_MODES,
  COMPACT_CHAPTER_CHAIN_LOOPS,
  COMPACT_CHAPTER_CHAIN_STAGES,
  COMPACT_CHAPTER_CHAIN_STEP_IDS,
  buildCompactPostWriteNodes,
  createCompactChapterChainNodes,
  mapLegacyNodeToCompactStep,
  type ChapterChainPostWriteMode,
};

export interface ChapterChainOptions {
  /** 写后提取预算档：'full_5axis'（默认完整 5 轴 E1–E10）或 'compact_budgeted'（P1..P30 回忆隔离 + <=2 LLM + 3 档预算闸）。 */
  postWriteMode?: ChapterChainPostWriteMode;
  /** 项目级写后同步深度偏好（creative_preferences.post_write_depth）：'full' 硬锁 'full_5axis'；'adaptive' 默认 'full_5axis' 并允许按章显式传 'compact_budgeted'；缺省兼容老项目。 */
  projectPostWriteDepth?: PostWriteDepthAxis;
  /** 历史兼容参数：`true` 自动归一为 `postWriteMode: 'compact_budgeted'`，`false` 归一为 `'full_5axis'`。 */
  compactMode?: boolean;
  /** 写后动态三档预算闸（仅在 `postWriteMode === 'compact_budgeted'` 生效）。 */
  postWriteBudgetPolicy?: PostWriteBudgetPolicy;
}
export type ChapterChainConfig = ChapterChainOptions;

export type ChainSlotResolver = (slot: TaskModelSlot) => SlotAssignment | undefined;

/**
 * 双环配置（design §1 / 链流程重排 W1d）。
 *
 * - 规划环 {from: brief-compiler, through: brief-reviewer, cap 2}：plan_review.verdict=revise（hard
 *   findings）→ 回 A1 重编；cap 超限 / LLM 判 escalate → escalate-pause（R4b）。软维度 findings 不
 *   抬档（verdict 归一在 brief-reviewer 节点 parseOutput 单源）。
 * - 自审环 {from: revision-optimizer, through: route, cap 3}：route decision=auto_revise → 链内回环
 *   （翻 7.4 候选④——环体含意图编译 + 保义护栏，不再 break 交 leader）；环体 7 节点（C1-C7 含写手，
 *   AC5 环瘦身：提取段 E1-E10 在环外零重跑）；cap 超限 → 强制 escalate-pause；accept → onAccept +
 *   verdict checkpoint 后自然前进进提取段。
 */
export const CHAPTER_CHAIN_LOOPS: readonly ChainLoopConfig[] = [
  { from: 'brief-compiler-node', through: 'brief-reviewer-node', cap: 2 },
  { from: 'revision-optimizer-node', through: 'route-agent', cap: 3 },
] as const;

/** 唯一共享主干节点序（A 规划环 + C 自审环共 9 节点，`full_5axis` 与 `compact_budgeted` 100% 共用）。 */
export const CHAPTER_CHAIN_BACKBONE_NODE_IDS = [
  'brief-compiler-node',
  'brief-reviewer-node',
  'revision-optimizer-node',
  'draft-writer-agent',
  'revision-guard-agent',
  'lint-node',
  'multi-review-agent',
  'completeness-verify-node',
  'route-agent',
] as const;

export const CHAPTER_CHAIN_COMPACT_POST_WRITE_NODE_IDS = [
  ...CHAPTER_CHAIN_BACKBONE_NODE_IDS,
  'post-write-extract',
  'post-write-settle',
] as const;

/** 全量 5 轴写章链节点序（9 主干 + 14 E 段提取结算 = 23 节点，供测试与 UI 镜像同步）。 */
export const CHAPTER_CHAIN_NODE_IDS = [
  ...CHAPTER_CHAIN_BACKBONE_NODE_IDS,
  // ── E 提取段（对最终稿一次，零 checkpoint；accept 后自然前进）──
  'world-extractor-physical',
  'world-extractor-cognitive',
  'world-extractor-emotional',
  'world-extractor-relational',
  'world-extractor-factional',
  'world-merge-node',
  'emotion-verify-node',
  'promise-emergence-node',
  'arc-emergence-node',
  'chapter-summary-node',
  'storytime-drift-node',
  'mention-ledger-node',
  'story-sync-agent',
  FEEDBACK_LEDGER_NODE_ID,
] as const;

export { createPostAcceptAtlasSemanticReviewCallback, type PostAcceptAtlasSemanticReviewContext };

/**
 * E 段装配 deps（链流程重排 W4 / R6：buildExtractionSegment 消费——链装配与链外重提取单源）。
 */
export interface ExtractionSegmentDeps {
  /** extraction 档 llmDeps（E 段全部 LLM 位共用——world×5 / promise 段2 / arc 段2 / story-sync）。 */
  llmDeps: LlmNodeDeps;
  /** world-state 写入器（E2 world-merge 落表；mirror chapter-chain 装配 writeWorldEvents）。 */
  writeWorldEvents: WorldWriter;
  /**
   * task2 S4/F3 整章生成 publisher（可选）：注入 → world-merge 走 envelope 单口发布
   * （`{generation, writes}` 整章替换语义，失败不回退 per-slice）；缺省 → legacy per-slice
   * （task3 workflow.ts 链外重提取等未接线调用方零回归）。root 集成后全线收敛 envelope。
   */
  publishWorldGeneration?: WorldGenerationPublisher;
  /** story-sync loadStorySyncContext 的 projectPath（读 project.yaml 组提取 context）。 */
  projectPath: string;
  /** 宿主会话 id（story-sync-agent 后置触发 atlas_sync_propose 提案桥用）。 */
  sessionId?: string;
  /** 若当前链处于原生 toolOccurrence 下，透传供 atlas_sync_propose 使用；绝不伪造。 */
  nativeTurnReference?: NativeTurnReference;
  /** 可选注入的 post-accept atlas_sync_propose 执行桥（缺省自动桥接注册表等效 handler）。 */
  proposeAtlasSync?: (
    candidate: AtlasSyncCandidate,
    workspaceRevision: number,
  ) => Promise<void> | void;
  /** Wave 8 Atlas P0：可选注入的写后三步自动回流（自动审核 → 自动存档 → 自动落稿）执行桥（缺省读取模块级 setPostAcceptAtlasAutoReflowHandler）。 */
  autoReflowAtlasSync?: PostAcceptAtlasAutoReflowHandler;
  /** Wave 8 Stage 0 M-2：可选显式注入的写后 Atlas 语义连贯性审核回调（缺省在 `llmDeps?.generate` 可用时自动构建只读语义审核器；离线无模型能力时保持 undefined 交由 Shell 保守入冲突池）。 */
  reviewAtlasSync?: AtlasPostWriteSemanticReviewCallback;
  /** Wave 9A：可选写后正文显化暗流对账端口（缺省尝试读取模块级注册器，兼容老测安全 no-op）。 */
  reconcileUndercurrentManifestation?: UndercurrentManifestationReconciler;
  /** Wave 9A：可选写后异步非阻断世界模拟推演调度端口（绝不阻断正文流式输出，缺省尝试读取模块级注册器）。 */
  scheduleWorldSimTick?: WorldSimTickScheduler;
  /** 节点流增量回调（09-13 子2 可观测；缺省不开零回归）。E 段 JSON 节点无 phase 标注。 */
  onNodeDelta?: (data: {
    nodeId: string;
    role: string;
    phase?: string;
    channel?: 'text' | 'reasoning';
    messageId: string;
    delta: string;
  }) => void;
  /** 写后提取预算档：'full_5axis'（默认）或 'compact_budgeted'（<=2 LLM + 预算闸）。 */
  postWriteMode?: ChapterChainPostWriteMode;
  /** 历史兼容参数：`true` 等价 `postWriteMode: 'compact_budgeted'`。 */
  compact?: boolean;
  /** 写后动态三档预算闸（off | suggest | auto-with-budget）。 */
  postWriteBudgetPolicy?: PostWriteBudgetPolicy;
}

export function buildExtractionSegment(deps: ExtractionSegmentDeps): ChainNodeDef[] {
  const effectivePostWriteMode: ChapterChainPostWriteMode =
    deps.postWriteMode ?? (deps.compact ? 'compact_budgeted' : 'full_5axis');
  if (effectivePostWriteMode === 'compact_budgeted') {
    return buildCompactPostWriteNodes({
      llmDeps: deps.llmDeps,
      writeWorldEvents: deps.writeWorldEvents,
      ...(deps.publishWorldGeneration
        ? { publishWorldGeneration: deps.publishWorldGeneration }
        : {}),
      projectPath: deps.projectPath,
      ...(deps.sessionId ? { sessionId: deps.sessionId } : {}),
      ...(deps.nativeTurnReference ? { nativeTurnReference: deps.nativeTurnReference } : {}),
      ...(deps.proposeAtlasSync ? { proposeAtlasSync: deps.proposeAtlasSync } : {}),
      ...(deps.autoReflowAtlasSync ? { autoReflowAtlasSync: deps.autoReflowAtlasSync } : {}),
      ...(deps.reviewAtlasSync ? { reviewAtlasSync: deps.reviewAtlasSync } : {}),
      ...(deps.reconcileUndercurrentManifestation
        ? { reconcileUndercurrentManifestation: deps.reconcileUndercurrentManifestation }
        : {}),
      ...(deps.scheduleWorldSimTick ? { scheduleWorldSimTick: deps.scheduleWorldSimTick } : {}),
      ...(deps.onNodeDelta ? { onNodeDelta: deps.onNodeDelta } : {}),
      budgetPolicy: deps.postWriteBudgetPolicy ?? { mode: 'auto-with-budget' },
    });
  }
  // 节点流包装（mirror createChapterChainNodes withNodeStreaming 的无 phase 形态——E 段 JSON 节点
  // 恒不带 phaseOf）。onNodeDelta 缺省 → deps 原样（零回归）。
  const streamWrap = (nodeId: string, role: string, d: LlmNodeDeps): LlmNodeDeps =>
    deps.onNodeDelta
      ? {
          ...d,
          onDelta: (delta: { messageId: string; channel: 'text' | 'reasoning'; delta: string }) =>
            deps.onNodeDelta!({ nodeId, role, ...delta }),
        }
      : d;
  return [
    // ── E 提取段（对最终稿一次，零 checkpoint；route accept 后自然前进；redo 重跑幂等覆盖）──
    // E1 五轴 world-state 提取（LLM，物理串行顺序跑）：axis 强制注入每条 patch（不信 LLM 标注）。
    // 09-13 子2 W2a：开流（五轴提取 reasoning 思考流；role=event-extractor-<axis>——工厂 config 的
    // yaml prompt 名，与节点 id world-extractor-<axis> 有意区分）。
    {
      id: 'world-extractor-physical',
      node: createWorldExtractorNode(
        'physical',
        streamWrap('world-extractor-physical', 'event-extractor-physical', deps.llmDeps),
      ),
    },
    {
      id: 'world-extractor-cognitive',
      node: createWorldExtractorNode(
        'cognitive',
        streamWrap('world-extractor-cognitive', 'event-extractor-cognitive', deps.llmDeps),
      ),
    },
    {
      id: 'world-extractor-emotional',
      node: createWorldExtractorNode(
        'emotional',
        streamWrap('world-extractor-emotional', 'event-extractor-emotional', deps.llmDeps),
      ),
    },
    {
      id: 'world-extractor-relational',
      node: createWorldExtractorNode(
        'relational',
        streamWrap('world-extractor-relational', 'event-extractor-relational', deps.llmDeps),
      ),
    },
    {
      id: 'world-extractor-factional',
      node: createWorldExtractorNode(
        'factional',
        streamWrap('world-extractor-factional', 'event-extractor-factional', deps.llmDeps),
      ),
    },
    // E2 merge 写表（纯代码）：五轴 world_events 机械组装 + write_world_events 落表（幂等替换）。
    // task2 S4/F3：publisher 注入时 merge 节点走 envelope 整章发布（单口完整替换 + 轴结局门），
    // writeWorldEvents 保留给未注入调用方（legacy per-slice）。
    {
      id: 'world-merge-node',
      node: createWorldMergeNode({
        writeWorldEvents: deps.writeWorldEvents,
        ...(deps.publishWorldGeneration
          ? { publishWorldGeneration: deps.publishWorldGeneration }
          : {}),
        ...(deps.reconcileUndercurrentManifestation
          ? { reconcileUndercurrentManifestation: deps.reconcileUndercurrentManifestation }
          : {}),
        ...(deps.scheduleWorldSimTick ? { scheduleWorldSimTick: deps.scheduleWorldSimTick } : {}),
      }),
    },
    // E3 emotion-verify 纯代码节点（world-merge 后、promise-emergence 前——emotional patches 须落表
    // 后可读；payoff 联动读 promise_registry 截止态避循环）。graceful：任一源缺陷降级不阻断链。
    // 不声明 checkpointStage（增强非硬约束节点，mirror E 段全部提取节点）。
    { id: 'emotion-verify-node', node: createEmotionVerifyNode() },
    // E4 Promise 涌现登记（段 1 纯代码 gap 检测 + 段 2 LLM 涌现）→ promise_ledger_update 写
    // promise_registry（自然键 upsert 幂等，W0-2）。graceful：失败不破链（增强非硬约束）。
    // 09-13 子2 W2a：开流（段 2 LLM 涌现登记 reasoning 思考流——段 1 纯代码无 LLM 零事件）。
    {
      id: 'promise-emergence-node',
      node: createPromiseEmergenceNode(
        streamWrap('promise-emergence-node', 'promise-emergence-agent', deps.llmDeps),
      ),
    },
    // E5 写时弧节拍登记（段 1 纯代码候选 + 段 2 LLM 声明）→ arc_ledger_update（autoApply）写
    // arc_registry（自然键幂等，W0-2）。对终稿声明（提取后移语义：人审后的正文）。
    // 09-13 子2 W2a：开流（段 2 LLM 弧节拍声明 reasoning 思考流——段 1 纯代码无 LLM 零事件）。
    {
      id: 'arc-emergence-node',
      node: createArcEmergenceNode(
        streamWrap('arc-emergence-node', 'arc-emergence-agent', deps.llmDeps),
      ),
    },
    // E6 ChapterStateSummary 物化（纯代码薄节点）：summary 六字段须在 promise 登记后取数新鲜
    // （E4 后）。graceful：episodeId 缺/工具未注册/失败 → warn 降级不破链（DERIVED 可 backfill）。
    {
      id: 'chapter-summary-node',
      node: createChapterSummaryNode({ sessionId: deps.sessionId, signal: deps.llmDeps.signal }),
    },
    // E7 storyTime 漂移守卫（纯代码观测）：读 world_state.events × scene_graph 场窗比对 →
    // storytime_drift artifact → summarize driftWarnings 透出。零阻断零噪音。
    { id: 'storytime-drift-node', node: createStoryTimeDriftNode() },
    // E8 mention 共现账汇账（纯代码薄节点）：四通道合并 → record_episode_mentions（per-episode
    // 全量替换幂等）+ synopsis 回填（E6 物化在前由链序保证）。
    // 链流程重排（W1d）：targeted-revision 降档包装退役——新链 mention 账恒在终稿后计算
    // （提取后置 + redo 重跑到链尾必经本节点重收），环内改稿不再留 stale 账窗口（详
    // mention-ledger-node.ts 退役注释）。
    { id: 'mention-ledger-node', node: createMentionLedgerNode() },
    // E9 story-sync 节点（WP-E）：对终稿提取 → story.sync artifact（patches 供收尾 applier——
    // W3 收尾时序已移 E 段完成：summary 到达入口层时 E9 已对终稿提取）。graceful：LLM/parse 失败 → rules 兜底
    // （空 patches）链不破。
    // 09-13 子2 W2b：开流（LLM 提取 reasoning 思考流——单发无重试环）。
    {
      id: 'story-sync-agent',
      node: (() => {
        const hasGenerate = typeof deps.llmDeps?.generate === 'function';
        const baseNode = createStorySyncNode({
          llm: hasGenerate
            ? streamWrap('story-sync-agent', 'story-sync-agent', deps.llmDeps)
            : undefined,
          projectPath: deps.projectPath,
        });
        return {
          contract: baseNode.contract,
          async run(input) {
            const res = await baseNode.run(input);
            if (!res.artifact || typeof res.artifact !== 'object' || Array.isArray(res.artifact)) {
              return res;
            }
            const briefInput = input.run.artifacts['chapter_brief_input'] as
              | { episodeId?: unknown }
              | undefined;
            const episodeId =
              typeof briefInput?.episodeId === 'string' ? briefInput.episodeId : undefined;
            const resolvedProjectPath = deps.projectPath ?? input.run.projectPath;
            const syncedArtifact = await runPostAcceptAtlasSyncReflow({
              projectPath: resolvedProjectPath,
              sessionId: deps.sessionId,
              episodeId,
              artifacts: input.run.artifacts,
              storySyncArtifact: res.artifact as Record<string, unknown>,
              nativeTurnReference: deps.nativeTurnReference,
              proposeAtlasSync: deps.proposeAtlasSync,
              autoReflowAtlasSync: deps.autoReflowAtlasSync,
              reviewAtlasSync: deps.reviewAtlasSync,
              buildDefaultSemanticReview: hasGenerate
                ? (ctx) =>
                    createPostAcceptAtlasSemanticReviewCallback({
                      llmDeps: deps.llmDeps,
                      projectPath: ctx.projectPath,
                      sessionId: ctx.sessionId,
                      episodeId: ctx.episodeId,
                      chapterId: ctx.chapterId,
                      artifacts: ctx.artifacts,
                      candidates: ctx.candidates,
                    })
                : undefined,
              signal: deps.llmDeps?.signal,
            });
            return { ...res, artifact: syncedArtifact };
          },
        };
      })(),
    },
    // E10 feedback-ledger 终态一次写（纯代码薄节点）：读 review.latest（环终态）+
    // emotion_verify_result（E3 产）+ completeness_verify_result（C6 终态）三输入——提取后移后
    // 三者在 E 段末点齐（design §1 E10 链位理由）。graceful：artifact 不全/工具未注册 → warn 继续。
    { id: FEEDBACK_LEDGER_NODE_ID, node: createFeedbackLedgerNode() },
  ];
}

/**
 * 装配写章链段节点数组（design §1 链序权威 / implement.md W1d）。
 *
 * @param generate LLM 生成函数（GenerateFn，与 provider generate 兼容子集；runChapterChain 注入 generateImpl）。
 * @param resolveSlot C3.2/R1b 任务路由：每节点 slot 解析闭包——各 LLM 节点装配行按档位表各自调
 *   resolveSlot(<slot>)；缺省 undefined → 全 undefined（自动选择现状）。
 * @param _session 派发链段的 child session（4.0 LLM 节点不直接用，签名预留供未来节点读 projectPath 等）。
 * @param signal  链段 abort 信号（CR-001 接线：runChain deps 持有的取消信号在此**同源透传给节点构造 deps**，
 *   写手 agent 循环（阶段一自查/补查/阶段二）与资料员核实子循环的取消窗口从「native conversation 兜底自建
 *   永不 abort 的 signal」变为真可中断。缺省 = 各节点内部自建永不 abort 的 signal（4.0 既有行为））。
 * @returns ChainNodeDef[]——按链序排好的节点（A1 → A2 → C1-C7 → E1-E10）。
 */
export function createChapterChainNodes(
  generate: GenerateFn,
  resolveSlot: ChainSlotResolver | undefined,
  session: SessionState,
  signal?: AbortSignal,
  /**
   * dogfood T1 Stage 6（design §4 / r1）→ 09-13 子2 W1 双通道：节点流增量回调（runChapterChain
   * 注入；装配处补 nodeId/role/channel/phase——draft-writer 阶段二正文 text + 各 LLM 位思考流
   * reasoning）。缺省不开（零回归）。
   */
  onNodeDelta?: (data: {
    nodeId: string;
    role: string;
    phase?: string;
    channel?: 'text' | 'reasoning';
    messageId: string;
    delta: string;
  }) => void,
  /**
   * 09-12 子2 fallback chains（design §7）：链内模型切换事件回调（runChapterChain 注入
   * emitChainEvent 包装；本装配方补 nodeId/role 后转 ChainStreamEvent 'model-fallback'）。
   * 覆盖面 = writer 两阶段循环 + 核实子循环（链上唯一有运行期事件面的 LLM 位）；单发
   * JSON 节点（brief-reviewer/revision-guard/route 等）无事件面，靠网关 logger.warn
   * 兜底（design §7 如实接受）。缺省不开（零回归）。
   */
  onModelFallback?: (event: ModelFallbackEventData) => void,
  /**
   * 09-13 子2 W3（design §2 产出快照）：节点终态产出快照发射回调（runChapterChain 注入——
   * workflow 侧补 seq 快照后转 ChainStreamEvent 'chain-node-artifact'）。本装配方对全链
   * 23 节点统一应用 withNodeArtifact 包装（发射形态表单源 = nodes/chain-node-artifact.ts）
   * ——节点 run 终态后从 artifact 机械投影 summary，不侵入节点实现。缺省不开 → 包装恒
   * identity（测试 / 链外 reExtractChapter 车道零回归）。
   */
  onNodeArtifact?: ChainNodeArtifactEmit,
  /**
   * 09-13 子2 W4（design §3，B 路线定案）：链内工具调用事件回调（runChapterChain 注入
   * emitChainEvent 包装）。覆盖面 = 写手三循环 + 核实子循环（链内唯一带工具的循环——
   * createLlmNode 系节点 tools=[] 传空零调用，「阶段一 research 工具为主」自动成立）；
   * 本装配方补 nodeId（draft-writer-agent——工具调用全发生在该节点位）转 ChainStreamEvent
   * 'chain-tool'。leader/child 车道不经本装配不发射。缺省不开（测试 / 非流式车道零事件
   * 零回归）。
   */
  onChainToolCall?: (data: ChainToolEventData) => void,
  /**
   * MR-3 D3：writer 两阶段循环 / 资料员核实子循环的 native 会话工厂（workflow 装配注入——
   * Pi Durable Harness/Session native 车道）。缺省 undefined = 两循环保持 legacy native conversation
   *（测试 / 未注入 / 模型不适用 native 的分级迁移缺省路径）。单发 createLlmNode 节点不经
   * 本工厂（D1 网关接纳已覆盖其模型调用）。
   */
  createNativeLoop?: CreateNativeAgentLoopSession,
  options?: ChapterChainOptions,
): ChainNodeDef[] {
  const postWriteMode = resolveChapterChainPostWriteMode(options);
  const resolveAssignment = (slot: TaskModelSlot): SlotAssignment | undefined =>
    resolveSlot?.(slot);
  // Story 4.2：tagChinese + compress 注入 Reader-Audit L1（ADR-2 DI seams）。draft-writer/route 等
  // 经 createLlmNode 忽略这两个字段（只读 generate/modelRef/signal）。compress 用 gzip level 9（同
  // stylometry.test.ts fixture 形态）。tagChinese native binding 缺时 isPosTaggerAvailable()=false，L1 跳过
  // POS 信号（design §10 rollback，余 7 信号仍上）。
  const llmDepsFor = (slot: TaskModelSlot) => {
    const assignment = resolveAssignment(slot);
    const fallbacks = assignmentFallbackChain(assignment);
    return {
      generate,
      modelRef: assignmentModelRef(assignment),
      thinking: assignmentThinkingControl(assignment),
      // 09-12 usage-panel：taskType = 节点档位名（writer-draft / review-judge / extraction…
      // 与路由同 slot 单源——byTask 分解的六档词面即此）。
      taskType: slot,
      ...(fallbacks?.length ? { fallbacks } : {}),
      ...(signal !== undefined ? { signal } : {}),
      tagChinese,
      compress: (s: string) => gzipSync(s, { level: 9 }).length,
    };
  };
  const writerSelfcheckAssignment =
    resolveAssignment('writer-selfcheck') ?? resolveAssignment('writer-draft');
  // CR-14（09-12 子2 CR 批）：自查档链投影单次求值（writer 两阶段循环与核实子循环两处
  // 消费同一份——spread 条件+取值双写 = TOCTOU + 复制粘贴面）。
  const selfcheckFallbackChain = assignmentFallbackChain(writerSelfcheckAssignment);
  // S4c（design §4.1「native conversation 补闸门」接线）：写手两阶段循环 + 资料员核实子循环的 pre-gate
  // 窗口/红线——窗口取各自 loop 所用 assignment 的模型 limits（Phase2 写作/2.5 申报 = writer-draft；
  // Phase1 自查/补查 + 核实 = selfcheck 回退链整体）；红线链装配时 readContextPolicy() 现读
  //（seam 由 shell 注入，与 slot 同「下一次链装配生效」语义）。链段单发 createLlmNode 节点无会话史，
  // 不涉闸门（design §4.1）。未配置/未知模型 → undefined → S4a 接收面回落 1M。
  const writerDraftAssignment = resolveAssignment('writer-draft');
  const selfcheckWindowTokens = assignmentContextWindowTokens(writerSelfcheckAssignment);
  const draftWindowTokens = assignmentContextWindowTokens(writerDraftAssignment);
  const chainRedlinePercent = readContextPolicy()?.redlinePercent;
  const writeWorldEvents: WorldWriter = async (req: WriteWorldStateRequest) => {
    const tool = registry.get('write_world_events');
    if (!tool) {
      logger.warn(
        { sliceId: req.slice.id },
        'chapter-chain: write_world_events tool not registered → skip world-state write (merge node still produces artifact)',
      );
      return;
    }
    await executeChainToolCall({
      tool,
      toolId: 'write_world_events',
      params: req,
      ctx: {
        projectPath: session.projectPath,
        sessionId: session.id,
        abort: signal !== undefined ? signal : new AbortController().signal,
      },
      grant: { workflowId: 'chapter-chain', stage: 'world-state-write' },
    });
  };
  // task2 S4/F3：整章生成 publisher——同一 write_world_events 工具通道发 envelope（`{generation,
  // writes}` 形态；shell worldStateHandlers duck-type dispatch 到 publishWorldGenerationHandler
  // 三门：轴复核 / basis 对账 / native receipt 单事务发布）。工具未注册 → 返回 undefined
  // （merge 节点 envelope 路径不产 generation 摘要；与 writeWorldEvents 未注册 skip 同形，
  // 测试环境 registry 空不破链）。metadata.ok===false（parse 红/未注册/发布事务 throw）才上抛，
  // 由 merge 节点记 writeErrors；published=false 的 failed/rejected 是 durable 诚实失败记录
  // （返回 summary，链不崩）。
  const publishWorldGeneration: WorldGenerationPublisher = async (req) => {
    const tool = registry.get('write_world_events');
    if (!tool) {
      logger.warn(
        { episodeId: req.generation.episodeId },
        'chapter-chain: write_world_events tool not registered → generation publisher unavailable (envelope skipped, no per-slice fallback)',
      );
      return undefined;
    }
    const result = await executeChainToolCall({
      tool,
      toolId: 'write_world_events',
      params: req,
      ctx: {
        projectPath: session.projectPath,
        sessionId: session.id,
        abort: signal !== undefined ? signal : new AbortController().signal,
      },
      grant: { workflowId: 'chapter-chain', stage: 'world-state-write' },
    });
    const md = (result.metadata ?? {}) as Record<string, unknown>;
    if (md.ok === false) {
      throw new Error(
        `write_world_events generation publish failed: ${typeof md.error === 'string' ? md.error : result.output}`,
      );
    }
    return {
      published: md.published === true,
      ...(typeof md.generation === 'number' ? { generation: md.generation } : {}),
      ...(md.generationStatus === 'published' ||
      md.generationStatus === 'failed' ||
      md.generationStatus === 'rejected'
        ? { generationStatus: md.generationStatus }
        : {}),
      ...(typeof md.detail === 'string' ? { detail: md.detail } : {}),
    };
  };
  const draftNodeFallbackEmit = onModelFallback
    ? (event: ModelFallbackEventData) =>
        onModelFallback({
          ...event,
          nodeId: event.nodeId ?? 'draft-writer-agent',
          role: event.role ?? 'draft-writer-agent',
        })
    : undefined;
  const draftNodeToolCallEmit = onChainToolCall
    ? (d: {
        nodeId?: string;
        toolName: string;
        inputSummary: string;
        resultCount?: number;
        status: 'ok' | 'error';
      }) => {
        const { nodeId: emittedNodeId, ...rest } = d;
        onChainToolCall({ ...rest, nodeId: emittedNodeId ?? 'draft-writer-agent' });
      }
    : undefined;
  const withNodeStreaming = (
    nodeId: string,
    role: string,
    deps: LlmNodeDeps,
    phaseOf?: string,
  ): LlmNodeDeps =>
    onNodeDelta
      ? {
          ...deps,
          onDelta: (d: { messageId: string; channel: 'text' | 'reasoning'; delta: string }) =>
            onNodeDelta({
              nodeId,
              role,
              ...(phaseOf !== undefined ? { phase: phaseOf } : {}),
              ...d,
            }),
        }
      : deps;
  const withWriterNodeStreaming = (
    nodeId: string,
    role: string,
    deps: WriterNodeDeps,
  ): WriterNodeDeps =>
    onNodeDelta
      ? {
          ...deps,
          onNodeDelta: (d: WriterNodeDeltaPayload) => onNodeDelta({ nodeId, role, ...d }),
        }
      : deps;
  // 核实子循环（createResearchVerifier）reasoning-only 流：phase 静态标 'research'（核实与
  // 调查同层，子3「写作三层」锚；text 已在 research-verifier 内滤——verdict JSON 不开正文流）。
  const verifyDeltaEmit = onNodeDelta
    ? (d: { messageId: string; channel: 'text' | 'reasoning'; delta: string }) =>
        onNodeDelta({
          nodeId: 'draft-writer-agent',
          role: 'draft-writer-agent',
          phase: 'research',
          ...d,
        })
    : undefined;
  const defs: ChainNodeDef[] = [
    // A 规划环：[brief-compiler..brief-reviewer] cap 2
    { id: 'brief-compiler-node', node: createBriefCompilerNode() },
    {
      id: 'brief-reviewer-node',
      node: createBriefReviewerNode(
        withNodeStreaming('brief-reviewer-node', 'brief-reviewer-agent', llmDepsFor('plan-review')),
      ),
      checkpointStage: CHAPTER_CHECKPOINT_STAGES['brief-reviewer-node'],
    },
    // C 自审环：[revision-optimizer..route] cap 3（含写手单位置）
    {
      id: 'revision-optimizer-node',
      node: createRevisionOptimizerNode(
        withNodeStreaming(
          'revision-optimizer-node',
          'revision-optimizer-agent',
          llmDepsFor('review-judge'),
        ),
      ),
    },
    {
      id: 'draft-writer-agent',
      node: createWriterNode(
        withWriterNodeStreaming('draft-writer-agent', 'draft-writer-agent', {
          ...llmDepsFor('writer-draft'),
          selfcheckModelRef: assignmentModelRef(writerSelfcheckAssignment),
          selfcheckThinking: assignmentThinkingControl(writerSelfcheckAssignment),
          ...(createNativeLoop !== undefined ? { createNativeLoop } : {}),
          selfcheckFallbacks: selfcheckFallbackChain,
          ...(draftNodeFallbackEmit ? { onModelFallback: draftNodeFallbackEmit } : {}),
          ...(draftNodeToolCallEmit ? { onToolCall: draftNodeToolCallEmit } : {}),
          ...(draftWindowTokens !== undefined ? { contextWindowTokens: draftWindowTokens } : {}),
          ...(selfcheckWindowTokens !== undefined
            ? { selfcheckContextWindowTokens: selfcheckWindowTokens }
            : {}),
          ...(chainRedlinePercent !== undefined ? { redlinePercent: chainRedlinePercent } : {}),
          sessionKey: `chain:${session.id}:writer`,
          verifier: createResearchVerifier({
            generate,
            modelRef: assignmentModelRef(writerSelfcheckAssignment),
            thinking: assignmentThinkingControl(writerSelfcheckAssignment),
            ...(createNativeLoop !== undefined ? { createNativeLoop } : {}),
            taskType: 'writer-selfcheck',
            ...(selfcheckFallbackChain?.length ? { fallbacks: selfcheckFallbackChain } : {}),
            ...(draftNodeFallbackEmit ? { onFallback: draftNodeFallbackEmit } : {}),
            ...(draftNodeToolCallEmit ? { onToolCall: draftNodeToolCallEmit } : {}),
            ...(selfcheckWindowTokens !== undefined
              ? { contextWindowTokens: selfcheckWindowTokens }
              : {}),
            ...(chainRedlinePercent !== undefined ? { redlinePercent: chainRedlinePercent } : {}),
            ...(signal !== undefined ? { signal } : {}),
            ...(verifyDeltaEmit ? { onDelta: verifyDeltaEmit } : {}),
            sessionKey: `chain:${session.id}:verify`,
            projectPath: session.projectPath,
          }),
        }),
      ),
      checkpointStage: CHAPTER_CHECKPOINT_STAGES['draft-writer-agent'],
    },
    {
      id: 'revision-guard-agent',
      node: createRevisionGuardNode(
        withNodeStreaming(
          'revision-guard-agent',
          'revision-guard-agent',
          llmDepsFor('revision-guard'),
        ),
      ),
      checkpointStage: CHAPTER_CHECKPOINT_STAGES['revision-guard-agent'],
    },
    { id: 'lint-node', node: createLintNode() },
    {
      id: 'multi-review-agent',
      node: createReaderAuditNode(
        withNodeStreaming('multi-review-agent', 'multi-review-agent', llmDepsFor('multi-review')),
      ),
    },
    {
      id: 'completeness-verify-node',
      node: createCompletenessVerifyNode(
        withNodeStreaming(
          'completeness-verify-node',
          'completeness-verify-agent',
          llmDepsFor('multi-review'),
        ),
      ),
    },
    {
      id: 'route-agent',
      node: createRouteNode(
        withNodeStreaming('route-agent', 'route-agent', llmDepsFor('route-judge')),
      ),
      checkpointStage: CHAPTER_CHECKPOINT_STAGES['route-agent'],
    },
    // E 提取段（对最终稿一次，零 checkpoint；route accept 后前进；按 postWriteMode 切换完整 5 轴或省流预算档）
    ...buildExtractionSegment({
      llmDeps: llmDepsFor('extraction'),
      writeWorldEvents,
      publishWorldGeneration,
      projectPath: session.projectPath,
      sessionId: session.id,
      postWriteMode,
      ...(onNodeDelta ? { onNodeDelta } : {}),
      ...(options?.postWriteBudgetPolicy
        ? { postWriteBudgetPolicy: options.postWriteBudgetPolicy }
        : {}),
    }),
  ];
  return defs.map((def) => withNodeArtifact(def, onNodeArtifact));
}

let defaultChapterChainPostWriteMode: ChapterChainPostWriteMode | null = null;
export function setDefaultChapterChainPostWriteMode(mode: ChapterChainPostWriteMode | null): void {
  defaultChapterChainPostWriteMode = mode;
}
export function setDefaultChapterChainCompactMode(enabled: boolean | null): void {
  defaultChapterChainPostWriteMode =
    enabled === null ? null : enabled ? 'compact_budgeted' : 'full_5axis';
}
export function resolveChapterChainPostWriteMode(
  options?: ChapterChainOptions,
): ChapterChainPostWriteMode {
  if (options?.projectPostWriteDepth === 'full') {
    return 'full_5axis';
  }
  if (options?.postWriteMode === 'full_5axis' || options?.postWriteMode === 'compact_budgeted') {
    return options.postWriteMode;
  }
  if (typeof options?.compactMode === 'boolean') {
    return options.compactMode ? 'compact_budgeted' : 'full_5axis';
  }
  if (defaultChapterChainPostWriteMode !== null) return defaultChapterChainPostWriteMode;
  const envVal = process.env.CLOSURE_CHAPTER_CHAIN_COMPACT?.trim().toLowerCase();
  if (envVal === '1' || envVal === 'true') return 'compact_budgeted';
  if (envVal === '0' || envVal === 'false') return 'full_5axis';
  return 'full_5axis';
}
export function resolveChapterChainCompactMode(options?: ChapterChainOptions): boolean {
  return resolveChapterChainPostWriteMode(options) === 'compact_budgeted';
}
export type ChapterChainNodeRoles = Readonly<
  Record<
    'briefPlan' | 'draftWriter' | 'revisionGuard' | 'qualityReview' | 'route' | 'worldMerge',
    string
  >
>;
export function resolveChapterChainNodeRoles(
  mode: boolean | ChapterChainPostWriteMode = false,
): ChapterChainNodeRoles {
  const postWriteMode: ChapterChainPostWriteMode =
    typeof mode === 'boolean' ? (mode ? 'compact_budgeted' : 'full_5axis') : mode;
  return {
    briefPlan: 'brief-compiler-node',
    draftWriter: 'draft-writer-agent',
    revisionGuard: 'revision-guard-agent',
    qualityReview: 'multi-review-agent',
    route: 'route-agent',
    worldMerge: postWriteMode === 'compact_budgeted' ? 'post-write-settle' : 'world-merge-node',
  };
}
/** 标准生产写章链入口：单一共享主干（A 规划环 + C 自审环）+ 可配写后提取档 `postWriteMode`（默认 `'full_5axis'`）。 */
export function createStandardChapterChainNodes(
  generate: GenerateFn,
  resolveSlot: ChainSlotResolver | undefined,
  session: SessionState,
  signal?: AbortSignal,
  onNodeDelta?: Parameters<typeof createChapterChainNodes>[4],
  onModelFallback?: Parameters<typeof createChapterChainNodes>[5],
  onNodeArtifact?: Parameters<typeof createChapterChainNodes>[6],
  onChainToolCall?: Parameters<typeof createChapterChainNodes>[7],
  createNativeLoop?: Parameters<typeof createChapterChainNodes>[8],
  options?: ChapterChainOptions,
): {
  chain: ChainNodeDef[];
  loops: readonly ChainLoopConfig[];
  postWriteMode: ChapterChainPostWriteMode;
  compactMode: boolean;
  roles: ChapterChainNodeRoles;
} {
  const postWriteMode = resolveChapterChainPostWriteMode(options);
  const compactMode = postWriteMode === 'compact_budgeted';
  const chain = createChapterChainNodes(
    generate,
    resolveSlot,
    session,
    signal,
    onNodeDelta,
    onModelFallback,
    onNodeArtifact,
    onChainToolCall,
    createNativeLoop,
    { ...options, postWriteMode },
  );
  return {
    chain,
    loops: CHAPTER_CHAIN_LOOPS,
    postWriteMode,
    compactMode,
    roles: resolveChapterChainNodeRoles(postWriteMode),
  };
}
