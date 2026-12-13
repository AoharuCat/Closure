import { z } from 'zod';
import { MODEL_RETRY_REASON_CODES, type ModelRetryStatusEvent } from './modelRetry';
import {
  deepInquiryBranchMetadataSchema,
  deepInquiryWorkspaceModeSchema,
  type DeepInquiryBranchMetadata,
  type DeepInquiryWorkspaceMode,
} from './deepInquiryBranch';
import {
  MAX_DEEP_INQUIRY_CARDS_PER_NODE,
  MAX_DEEP_INQUIRY_MAX_DEPTH,
  MAX_DEEP_INQUIRY_MAX_FOLLOWUPS,
  MAX_DEEP_INQUIRY_MAX_NODES,
  MAX_DEEP_INQUIRY_MAX_REVISIONS,
  MAX_DEEP_INQUIRY_PARALLEL_NODES,
  MAX_DEEP_INQUIRY_SISTER_PARALLEL,
  MIN_DEEP_INQUIRY_CARDS_PER_NODE,
  MIN_DEEP_INQUIRY_MAX_DEPTH,
  MIN_DEEP_INQUIRY_MAX_FOLLOWUPS,
  MIN_DEEP_INQUIRY_MAX_NODES,
  MIN_DEEP_INQUIRY_MAX_REVISIONS,
  MIN_DEEP_INQUIRY_PARALLEL_NODES,
  MIN_DEEP_INQUIRY_SISTER_PARALLEL,
  deepInquiryExecutionModeSchema,
  deepInquiryRuntimeLimitsSchema,
  deepInquiryShadowSlotUsageSchema,
  runtimeLimitsPatchSchema,
  type DeepInquiryExecutionMode,
  type DeepInquiryRuntimeLimits,
  type RuntimeLimitsPatch,
} from './deepInquiryLimits';
import {
  effectiveRatingTrackSchema,
  sessionTrackScopeSchema,
  type EffectiveRatingTrack,
  type SessionTrackScope,
} from './effective-rating-track';
export * from './deepInquiryLimits';

export const modelRetryStatusEventSchema = z.object({
  attempt: z.number().int().min(1),
  maxRetries: z.number().int().min(1),
  delayMs: z.number().int().min(0),
  nextRetryAt: z.number(),
  reasonCode: z.enum(MODEL_RETRY_REASON_CODES),
  detail: z.string().optional(),
  modelId: z.string().optional(),
  protocol: z.string().optional(),
  scope: z.enum(['chat', 'subagent', 'chapter-chain', 'deep-inquiry', 'background']).optional(),
  targetId: z.string().optional(),
  runId: z.string().optional(),
});
import type { DeepInquiryAdoptSandboxInput, DeepInquiryAdoptSandboxResult } from './world-sim-v2';
import { contradictionCategorySchema, type ContradictionCategory } from './contradiction-category';
export { contradictionCategorySchema, type ContradictionCategory };

export const contradictionDispositionSchema = z.enum([
  'accept_and_revise',
  'supplement_card',
  'preserve_tension',
  'partition_cognition',
  'concede_ambiguity',
  'escalate_to_author',
]);
export type ContradictionDisposition = z.infer<typeof contradictionDispositionSchema>;

export const inquiryGenrePresetSchema = z.enum([
  'auto',
  'worldbuilding-progressive',
  'romance-psychological',
  'niche-lore-archivist',
  'mystery-asymmetry',
]);
export type InquiryGenrePreset = z.infer<typeof inquiryGenrePresetSchema>;

export const inquiryScalePresetSchema = z.enum(['light', 'standard', 'deep']);
export type InquiryScalePreset = z.infer<typeof inquiryScalePresetSchema>;

export const inquiryPhaseSchema = z.enum([
  'plan',
  'cards',
  'conclusion',
  'red_team',
  'dispose',
  'divergence',
  'decision',
  'report',
]);
export type InquiryPhase = z.infer<typeof inquiryPhaseSchema>;

export const inquiryRunStatusSchema = z.enum([
  'pending',
  'running',
  'awaiting-author',
  'paused',
  'partial',
  'completed',
  'stopped',
  'interrupted',
  'error',
]);
export type InquiryRunStatus = z.infer<typeof inquiryRunStatusSchema>;

export const inquiryNodeLifecycleStateSchema = z.enum([
  'planning',
  'executing',
  'synthesizing',
  'followup',
  'critiquing',
  'disposing',
  'diverging',
  'filling_gaps',
  'deciding',
  'awaiting_author',
  'completed',
  'partial',
  'cancelled',
  'failed',
]);
export type InquiryNodeLifecycleState = z.infer<typeof inquiryNodeLifecycleStateSchema>;

export const inquiryDagNodeKindSchema = z.enum(['root', 'gap', 'possibility', 'join']);
export type InquiryDagNodeKind = z.infer<typeof inquiryDagNodeKindSchema>;

export const inquiryAnchorRefSchema = z.object({
  domain: z.string().min(1),
  entityId: z.string().min(1).optional(),
  label: z.string().min(1),
});
export type InquiryAnchorRef = z.infer<typeof inquiryAnchorRefSchema>;

export const inquiryPendingAuthorPromptOptionSchema = z.object({
  optionId: z.string().min(1),
  label: z.string().min(1),
  summary: z.string().optional(),
  tradeOff: z.string().optional(),
  recommended: z.boolean().optional(),
});
export type InquiryPendingAuthorPromptOption = z.infer<
  typeof inquiryPendingAuthorPromptOptionSchema
>;

export const inquiryPendingAuthorPromptSchema = z.object({
  kind: z.enum(['contradiction', 'reframe', 'locked_canon', 'divergence', 'level_approval']),
  summary: z.string().min(1),
  options: z.array(inquiryPendingAuthorPromptOptionSchema).optional(),
  candidateImpact: z.string().optional(),
  lockedFieldKeys: z.array(z.string()).optional(),
  createdAtMs: z.number().optional(),
});
export type InquiryPendingAuthorPrompt = z.infer<typeof inquiryPendingAuthorPromptSchema>;

export const authorRulingActionSchema = z.enum([
  'approve',
  'reject',
  'override',
  'defer',
  'intentionally_blank',
]);
export type AuthorRulingAction = z.infer<typeof authorRulingActionSchema>;

export const inquiryCanonicalRulingSchema = z.object({
  action: authorRulingActionSchema,
  overrideNote: z.string().optional(),
  authorConstraints: z.array(z.string()).optional(),
  selectedOptionIds: z.array(z.string()).optional(),
  decidedAtMs: z.number(),
});
export type InquiryCanonicalRuling = z.infer<typeof inquiryCanonicalRulingSchema>;

export const inquiryPathKindSchema = z.enum(['gap', 'possibility']);
export type InquiryPathKind = z.infer<typeof inquiryPathKindSchema>;

export const inquiryPathStatusSchema = z.enum([
  'proposed',
  'active',
  'approved',
  'rejected_with_reason',
  'conceded',
  'deferred',
  'intentionally_blank',
]);
export type InquiryPathStatus = z.infer<typeof inquiryPathStatusSchema>;

export const inquiryPathEntrySchema = z.object({
  runId: z.string().min(1),
  pathKey: z.string().min(1),
  topic: z.string().min(1),
  kind: inquiryPathKindSchema,
  status: inquiryPathStatusSchema,
  reason: z.string().optional(),
  authorConstraint: z.string().optional(),
  nodeId: z.string().optional(),
  createdAtMs: z.number(),
  updatedAtMs: z.number(),
});
export type InquiryPathEntry = z.infer<typeof inquiryPathEntrySchema>;

export const planChangeOpSchema = z.discriminatedUnion('op', [
  z.object({
    op: z.literal('add_card'),
    nodeId: z.string().min(1),
    title: z.string().optional(),
    question: z.string().min(1),
    sisterId: z.string().optional(),
    sisterPersona: z.string().optional(),
  }),
  z.object({
    op: z.literal('reassign_card'),
    cardId: z.string().min(1),
    question: z.string().min(1).optional(),
    sisterId: z.string().min(1).optional(),
    sisterPersona: z.string().min(1).optional(),
  }),
  z.object({
    op: z.literal('cancel_card'),
    cardId: z.string().min(1),
    reason: z.string().optional(),
  }),
  z.object({
    op: z.literal('add_child_node'),
    parentNodeIds: z.array(z.string().min(1)).min(1),
    title: z.string().min(1),
    question: z.string().min(1),
    nodeKind: z.enum(['gap', 'possibility', 'join']).optional(),
    pathKey: z.string().min(1).optional(),
    anchorRef: inquiryAnchorRefSchema.optional(),
    userInstructions: z.array(z.string().min(1)).optional(),
  }),
  z.object({
    op: z.literal('prune_branch'),
    nodeId: z.string().min(1),
    reason: z.string().optional(),
    recordAsRejected: z.boolean().optional(),
    authorConstraint: z.string().optional(),
  }),
]);
export type PlanChangeOp = z.infer<typeof planChangeOpSchema>;

export const authorRulingInputSchema = z.object({
  projectPath: z.string().min(1),
  runId: z.string().min(1),
  nodeId: z.string().min(1).optional(),
  pathKey: z.string().min(1).optional(),
  action: authorRulingActionSchema,
  overrideNote: z.string().optional(),
  authorConstraints: z.array(z.string().min(1)).optional(),
  selectedOptionIds: z.array(z.string().min(1)).optional(),
});
export type AuthorRulingInput = z.infer<typeof authorRulingInputSchema>;

export const livingGapTreeNodeProjectionSchema = z.object({
  nodeId: z.string().min(1),
  title: z.string(),
  question: z.string(),
  nodeKind: inquiryDagNodeKindSchema,
  realDepth: z.number().int().min(0).max(MAX_DEEP_INQUIRY_MAX_DEPTH),
  lifecycleState: inquiryNodeLifecycleStateSchema,
  parentNodeIds: z.array(z.string()),
  blockedByNodeIds: z.array(z.string()),
  pathKey: z.string().optional(),
  anchorRef: inquiryAnchorRefSchema.optional(),
  pendingAuthorPrompt: inquiryPendingAuthorPromptSchema.optional(),
  summaryExcerpt: z.string().optional(),
  completedCardCount: z.number().int().nonnegative(),
  totalCardCount: z.number().int().nonnegative(),
});
export type LivingGapTreeNodeProjection = z.infer<typeof livingGapTreeNodeProjectionSchema>;

export const livingGapTreeSnapshotSchema = z.object({
  runId: z.string().min(1),
  title: z.string(),
  status: inquiryRunStatusSchema,
  executionMode: deepInquiryExecutionModeSchema,
  limits: deepInquiryRuntimeLimitsSchema,
  currentMaxDepthReached: z.number().int().nonnegative(),
  totalNodes: z.number().int().nonnegative(),
  activeNodes: z.number().int().nonnegative(),
  completedNodes: z.number().int().nonnegative(),
  awaitingAuthorNodes: z.number().int().nonnegative(),
  deferredPathsCount: z.number().int().nonnegative(),
  rejectedPathsCount: z.number().int().nonnegative(),
  userInstructions: z.array(z.string()),
  nodes: z.array(livingGapTreeNodeProjectionSchema),
  awaitingPrompts: z.array(
    z.object({
      nodeId: z.string().min(1),
      title: z.string(),
      realDepth: z.number().int().nonnegative(),
      prompt: inquiryPendingAuthorPromptSchema,
    }),
  ),
  paths: z.array(inquiryPathEntrySchema),
  compactMarkdown: z.string(),
  generatedAtMs: z.number(),
});
export type LivingGapTreeSnapshot = z.infer<typeof livingGapTreeSnapshotSchema>;

export const inquiryNodeKindSchema = z.enum([
  'plan',
  'card_pack',
  'conclusion',
  'red_team',
  'dispose',
  'divergence',
  'decision',
  'fork_branch',
  'join_merge',
  'report',
]);
export type InquiryNodeKind = z.infer<typeof inquiryNodeKindSchema>;

export const inquiryEdgeKindSchema = z.enum([
  'depends_on',
  'fork',
  'join',
  'refutes',
  'supersedes',
]);
export type InquiryEdgeKind = z.infer<typeof inquiryEdgeKindSchema>;

export const docVerifyStatusSchema = z.enum(['on_page', 'elsewhere', 'not_found', 'no_document']);
export type DocVerifyStatus = z.infer<typeof docVerifyStatusSchema>;

export const readingActionKindSchema = z.enum([
  'overview',
  'reconstruct',
  'presuppose',
  'transform',
  'compare',
  'translate',
  'reread',
  'generate',
]);
export type ReadingActionKind = z.infer<typeof readingActionKindSchema>;

export const steerIntentKindSchema = z.enum([
  'follow_up',
  'hidden_lore',
  'course_correct',
  'update_premise',
]);
export type SteerIntentKind = z.infer<typeof steerIntentKindSchema>;

export const steerDeliveryStatusSchema = z.enum(['queued', 'injected', 'acknowledged']);
export type SteerDeliveryStatus = z.infer<typeof steerDeliveryStatusSchema>;

export const worldbuildingCoverageScoresSchema = z.object({
  rulesAndCost: z.number().min(0).max(100),
  factionsAndStakes: z.number().min(0).max(100),
  dailyTexture: z.number().min(0).max(100),
  historyAndTaboos: z.number().min(0).max(100),
  narrativeHooks: z.number().min(0).max(100),
});
export interface WorldbuildingCoverageScores {
  rulesAndCost: number; // 0..100 核心法则/代价
  factionsAndStakes: number; // 0..100 势力生态与利益链
  dailyTexture: number; // 0..100 地理与日常衣食住行
  historyAndTaboos: number; // 0..100 历史断层与禁忌
  narrativeHooks: number; // 0..100 叙事钩子密度
}

export const deepInquiryBudgetInputSchema = z.object({
  unlimitedCeiling: z.boolean().optional(),
  softCeilingTokens: z.number().int().nonnegative().optional(),
  planApproval: z.boolean().optional(),
});
export interface DeepInquiryBudgetInput {
  unlimitedCeiling?: boolean; // default true (dynamic-request-lease without artificial 240k deadlock)
  softCeilingTokens?: number; // optional guardrail ceiling
  planApproval?: boolean;
}

export const deepInquiryRoleModelsSchema = z.object({
  coordinatorModelKey: z.string().optional(),
  researchModelKey: z.string().optional(),
  synthesisModelKey: z.string().optional(),
  reviewModelKey: z.string().optional(),
  allyCliProtocol: z.enum(['codex-cli', 'claude-code-cli', 'antigravity-cli']).optional(),
});
export interface DeepInquiryRoleModels {
  coordinatorModelKey?: string;
  researchModelKey?: string;
  synthesisModelKey?: string;
  reviewModelKey?: string;
  allyCliProtocol?: 'codex-cli' | 'claude-code-cli' | 'antigravity-cli';
}

export const inquiryScenarioIdSchema = z.enum([
  'worldbuilding',
  'psychology',
  'niche-lore',
  'plot-fork',
  'deep-read',
  'continuity',
  'world-sandbox',
]);
export type InquiryScenarioId = z.infer<typeof inquiryScenarioIdSchema>;

/** Wave 9A：DeepInquiry 世界沙盘多方博弈默认规模（3–5 位 S/A 棋手 × 3 回合，支持 2–4 回合调节）。 */
export const WORLD_SANDBOX_DEFAULT_ROUNDS = 3;
export const WORLD_SANDBOX_MIN_ROUNDS = 2;
export const WORLD_SANDBOX_MAX_ROUNDS = 4;
export const WORLD_SANDBOX_RECOMMENDED_ACTORS = Object.freeze({ min: 3, max: 5 });

export const worldSandboxSetupInputSchema = z.object({
  /** 参与沙盘多方博弈的 S/A 活棋手 ID（推荐 3–5 位，允许 2–6 位）。 */
  actorIds: z.array(z.string().min(1)).min(2).max(6),
  /** 推演回合数（默认 3 回合，支持 2–4 回合自由调节）。 */
  rounds: z.number().int().min(2).max(4).default(3),
  /** 可选挂载的势力宏观时钟 ID。 */
  factionClockIds: z.array(z.string().min(1)).min(1).optional(),
  /** 可选挂载的 Atlas 关键地形节点 ID。 */
  atlasNodeIds: z.array(z.string().min(1)).min(1).optional(),
  /** 可选挂载的自定义系统表 ID。 */
  customTableIds: z.array(z.string().min(1)).min(1).optional(),
  /** 可选 What-If 作者假设条件。 */
  whatIfPremise: z.string().min(1).optional(),
  /** 多方认知隔离沙盘预设标记（不改动既有 inquiryGenrePresetSchema 五项枚举）。 */
  sandboxPreset: z.enum(['multi-actor-sandbox']).default('multi-actor-sandbox'),
});
export type WorldSandboxSetupInput = z.infer<typeof worldSandboxSetupInputSchema>;

export const deepInquiryCreateInputSchema = z.object({
  projectPath: z.string().min(1),
  title: z.string().optional(),
  rootQuestion: z.string().min(1),
  scenarioId: inquiryScenarioIdSchema.optional(),
  genrePreset: inquiryGenrePresetSchema.optional(),
  scalePreset: inquiryScalePresetSchema.optional(),
  depth: z
    .number()
    .int()
    .min(MIN_DEEP_INQUIRY_MAX_DEPTH)
    .max(MAX_DEEP_INQUIRY_MAX_DEPTH)
    .optional(),
  maxDepth: z
    .number()
    .int()
    .min(MIN_DEEP_INQUIRY_MAX_DEPTH)
    .max(MAX_DEEP_INQUIRY_MAX_DEPTH)
    .optional(),
  maxNodes: z
    .number()
    .int()
    .min(MIN_DEEP_INQUIRY_MAX_NODES)
    .max(MAX_DEEP_INQUIRY_MAX_NODES)
    .optional(),
  cardsPerNode: z
    .number()
    .int()
    .min(MIN_DEEP_INQUIRY_CARDS_PER_NODE)
    .max(MAX_DEEP_INQUIRY_CARDS_PER_NODE)
    .optional(),
  maxFollowups: z
    .number()
    .int()
    .min(MIN_DEEP_INQUIRY_MAX_FOLLOWUPS)
    .max(MAX_DEEP_INQUIRY_MAX_FOLLOWUPS)
    .optional(),
  maxRevisions: z
    .number()
    .int()
    .min(MIN_DEEP_INQUIRY_MAX_REVISIONS)
    .max(MAX_DEEP_INQUIRY_MAX_REVISIONS)
    .optional(),
  parallelNodes: z
    .number()
    .int()
    .min(MIN_DEEP_INQUIRY_PARALLEL_NODES)
    .max(MAX_DEEP_INQUIRY_PARALLEL_NODES)
    .optional(),
  sisterParallel: z
    .number()
    .int()
    .min(MIN_DEEP_INQUIRY_SISTER_PARALLEL)
    .max(MAX_DEEP_INQUIRY_SISTER_PARALLEL)
    .optional(),
  executionMode: deepInquiryExecutionModeSchema.optional(),
  userInstructions: z.array(z.string().min(1)).optional(),
  materialDocIds: z.array(z.string()).optional(),
  asOfEpisodeId: z.string().optional(),
  povCharacterId: z.string().optional(),
  characterPair: z
    .object({
      characterA: z.string().optional(),
      characterB: z.string().optional(),
    })
    .optional(),
  plotBranches: z
    .object({
      branchA: z.string().optional(),
      branchB: z.string().optional(),
    })
    .optional(),
  /** Wave 9A：`scenarioId === 'world-sandbox'` 时的多方棋手沙盘配置（100% additive optional）。 */
  worldSandbox: worldSandboxSetupInputSchema.optional(),
  budget: deepInquiryBudgetInputSchema.optional(),
  roleModels: deepInquiryRoleModelsSchema.optional(),
  sourceSessionId: z.string().optional(),
  workspaceMode: deepInquiryWorkspaceModeSchema.optional(),
  requestedTrack: sessionTrackScopeSchema.optional(),
  targetChapterId: z.string().min(1).optional(),
});
export interface DeepInquiryCreateInput {
  projectPath: string;
  title?: string;
  rootQuestion: string;
  scenarioId?: InquiryScenarioId;
  genrePreset?: InquiryGenrePreset;
  scalePreset?: InquiryScalePreset;
  depth?: number; // 1..12 (alias for maxDepth)
  maxDepth?: number; // 1..12 (default 5)
  maxNodes?: number; // 1..500 (default 60)
  cardsPerNode?: number; // 1..12 (default 4)
  maxFollowups?: number; // 0..8 (default 3)
  maxRevisions?: number; // 0..8 (default 3)
  parallelNodes?: number; // 1..6 (default 2)
  sisterParallel?: number; // 1..8 (default 3)
  executionMode?: DeepInquiryExecutionMode;
  userInstructions?: string[];
  materialDocIds?: string[];
  asOfEpisodeId?: string;
  povCharacterId?: string;
  characterPair?: { characterA?: string; characterB?: string };
  plotBranches?: { branchA?: string; branchB?: string };
  worldSandbox?: WorldSandboxSetupInput;
  budget?: DeepInquiryBudgetInput;
  roleModels?: DeepInquiryRoleModels;
  sourceSessionId?: string;
  workspaceMode?: DeepInquiryWorkspaceMode;
  requestedTrack?: SessionTrackScope;
  targetChapterId?: string;
}

export const inquiryNodeViewSchema = z.object({
  nodeId: z.string().min(1),
  runId: z.string().min(1),
  kind: inquiryNodeKindSchema,
  depth: z.number().int().nonnegative(),
  status: z.enum(['pending', 'running', 'retrying', 'completed', 'blocked', 'error']),
  title: z.string(),
  question: z.string(),
  coveredByCardIds: z.array(z.string()),
  coverageStatus: z.enum(['verified', 'supplementing', 'gap']).optional(),
  markdownRelPath: z.string().optional(),
  summaryExcerpt: z.string().optional(),
  errorReason: z.string().optional(),
  retryState: modelRetryStatusEventSchema.optional(),
  // Wave 18A recursive DAG fields (additive optional for full backward compatibility)
  lifecycleState: inquiryNodeLifecycleStateSchema.optional(),
  nodeKind: inquiryDagNodeKindSchema.optional(),
  realDepth: z.number().int().min(0).max(MAX_DEEP_INQUIRY_MAX_DEPTH).optional(),
  parentNodeIds: z.array(z.string()).optional(),
  blockedByNodeIds: z.array(z.string()).optional(),
  anchorRef: inquiryAnchorRefSchema.optional(),
  userInstructions: z.array(z.string()).optional(),
  pendingAuthorPrompt: inquiryPendingAuthorPromptSchema.optional(),
  canonicalRuling: inquiryCanonicalRulingSchema.optional(),
  pathKey: z.string().optional(),
  updatedAtMs: z.number(),
});
export interface InquiryNodeView {
  nodeId: string;
  runId: string;
  kind: InquiryNodeKind;
  depth: number;
  status: 'pending' | 'running' | 'retrying' | 'completed' | 'blocked' | 'error';
  title: string;
  question: string;
  coveredByCardIds: string[];
  coverageStatus?: 'verified' | 'supplementing' | 'gap';
  markdownRelPath?: string;
  summaryExcerpt?: string;
  errorReason?: string;
  retryState?: ModelRetryStatusEvent;
  lifecycleState?: InquiryNodeLifecycleState;
  nodeKind?: InquiryDagNodeKind;
  realDepth?: number;
  parentNodeIds?: string[];
  blockedByNodeIds?: string[];
  anchorRef?: InquiryAnchorRef;
  userInstructions?: string[];
  pendingAuthorPrompt?: InquiryPendingAuthorPrompt;
  canonicalRuling?: InquiryCanonicalRuling;
  pathKey?: string;
  updatedAtMs: number;
}

export const inquiryEdgeViewSchema = z.object({
  fromNodeId: z.string().min(1),
  toNodeId: z.string().min(1),
  edgeKind: inquiryEdgeKindSchema,
});
export interface InquiryEdgeView {
  fromNodeId: string;
  toNodeId: string;
  edgeKind: InquiryEdgeKind;
}

export const inquirySisterCardViewSchema = z.object({
  cardId: z.string().min(1),
  runId: z.string().min(1),
  nodeId: z.string().min(1),
  sisterId: z.string().min(1),
  sisterPersona: z.string(),
  question: z.string(),
  status: z.enum(['pending', 'running', 'retrying', 'completed', 'interrupted', 'error']),
  allyProvider: z.string().optional(),
  streamingText: z.string().optional(),
  toolTraceSummary: z.array(z.string()).optional(),
  deliveryRelPath: z.string().optional(),
  deliverySha256: z.string().optional(),
  deliveryBytes: z.number().int().nonnegative().optional(),
  summaryExcerpt: z.string().optional(),
  sealedBodyMarkdown: z.string().optional(),
  errorReason: z.string().optional(),
  retryState: modelRetryStatusEventSchema.optional(),
  updatedAtMs: z.number(),
});
export interface InquirySisterCardView {
  cardId: string;
  runId: string;
  nodeId: string;
  sisterId: string;
  sisterPersona: string;
  question: string;
  status: 'pending' | 'running' | 'retrying' | 'completed' | 'interrupted' | 'error';
  allyProvider?: string;
  streamingText?: string;
  toolTraceSummary?: string[];
  deliveryRelPath?: string;
  deliverySha256?: string;
  deliveryBytes?: number;
  summaryExcerpt?: string;
  sealedBodyMarkdown?: string;
  errorReason?: string;
  retryState?: ModelRetryStatusEvent;
  updatedAtMs: number;
}

export const inquiryContradictionViewSchema = z.object({
  contradictionId: z.string().min(1),
  runId: z.string().min(1),
  nodeId: z.string().min(1),
  category: contradictionCategorySchema,
  severity: z.enum(['high', 'medium', 'low']),
  title: z.string(),
  claimA: z.object({ text: z.string(), sourceRef: z.string().optional() }),
  claimB: z.object({ text: z.string(), sourceRef: z.string().optional() }),
  nwmDomainHint: z
    .enum(['public_canon', 'character_belief', 'unspoken_subtext', 'author_hidden_truth'])
    .optional(),
  recommendedDisposition: contradictionDispositionSchema,
  authorRuling: z
    .object({
      disposition: contradictionDispositionSchema,
      overrideCategory: contradictionCategorySchema.optional(),
      note: z.string().optional(),
      decidedAtMs: z.number(),
    })
    .optional(),
});
export interface InquiryContradictionView {
  contradictionId: string;
  runId: string;
  nodeId: string;
  category: ContradictionCategory;
  severity: 'high' | 'medium' | 'low';
  title: string;
  claimA: { text: string; sourceRef?: string };
  claimB: { text: string; sourceRef?: string };
  nwmDomainHint?: 'public_canon' | 'character_belief' | 'unspoken_subtext' | 'author_hidden_truth';
  recommendedDisposition: ContradictionDisposition;
  authorRuling?: {
    disposition: ContradictionDisposition;
    overrideCategory?: ContradictionCategory;
    note?: string;
    decidedAtMs: number;
  };
}

export const inquirySourceCitationViewSchema = z.object({
  citationId: z.string().min(1),
  docId: z.string(),
  docTitle: z.string(),
  quoteExcerpt: z.string(),
  verifyStatus: docVerifyStatusSchema,
  claimedPage: z.number().int().positive().optional(),
  physicalPage: z.number().int().positive().optional(),
  printedPage: z.string().optional(),
  assetToken: z.string().optional(),
  sha256: z.string().optional(),
});
export interface InquirySourceCitationView {
  citationId: string;
  docId: string;
  docTitle: string;
  quoteExcerpt: string;
  verifyStatus: DocVerifyStatus;
  claimedPage?: number;
  physicalPage?: number;
  printedPage?: string;
  assetToken?: string;
  sha256?: string;
}

export const inquiryConsultationViewSchema = z.object({
  consultationId: z.string().min(1),
  cardId: z.string().min(1),
  runId: z.string().min(1),
  question: z.string(),
  answerMarkdown: z.string(),
  promotedNodeId: z.string().optional(),
  createdAtMs: z.number(),
});
export interface InquiryConsultationView {
  consultationId: string;
  cardId: string;
  runId: string;
  question: string;
  answerMarkdown: string;
  promotedNodeId?: string;
  createdAtMs: number;
}

export const inquirySteerReceiptViewSchema = z.object({
  steerId: z.string().min(1),
  runId: z.string().min(1),
  targetCardId: z.string().optional(),
  targetNodeId: z.string().optional(),
  intent: steerIntentKindSchema,
  message: z.string(),
  status: steerDeliveryStatusSchema,
  createdAtMs: z.number(),
  updatedAtMs: z.number(),
});
export interface InquirySteerReceiptView {
  steerId: string;
  runId: string;
  targetCardId?: string;
  targetNodeId?: string;
  intent: SteerIntentKind;
  message: string;
  status: SteerDeliveryStatus;
  createdAtMs: number;
  updatedAtMs: number;
}

export const inquiryDivergenceOptionViewSchema = z.object({
  optionId: z.string().min(1),
  title: z.string(),
  summary: z.string(),
  pros: z.array(z.string()),
  cons: z.array(z.string()),
  affectedChaptersHint: z.string().optional(),
  recommended: z.boolean().optional(),
});
export interface InquiryDivergenceOptionView {
  optionId: string;
  title: string;
  summary: string;
  pros: string[];
  cons: string[];
  affectedChaptersHint?: string;
  recommended?: boolean;
}

export const DEEP_INQUIRY_TOOL_IDS = [
  'deep_inquiry_start',
  'deep_inquiry_read',
  'deep_inquiry_apply',
] as const;
export type DeepInquiryToolId = (typeof DEEP_INQUIRY_TOOL_IDS)[number];

/** Wave 18B: Leader real-time bidirectional command tools (Level-2 on-demand, forbidden in readonly & child/chapter-chain). */
export const DEEP_INQUIRY_COMMAND_TOOL_IDS = [
  'deep_inquiry_steer',
  'deep_inquiry_plan_change',
  'deep_inquiry_decide',
  'deep_inquiry_control',
] as const;
export type DeepInquiryCommandToolId = (typeof DEEP_INQUIRY_COMMAND_TOOL_IDS)[number];

export const ALL_DEEP_INQUIRY_TOOL_IDS = [
  ...DEEP_INQUIRY_TOOL_IDS,
  ...DEEP_INQUIRY_COMMAND_TOOL_IDS,
] as const;
export type AnyDeepInquiryToolId = (typeof ALL_DEEP_INQUIRY_TOOL_IDS)[number];

// ── Wave 18B: 5 Real-Time Leader Milestone Event Kinds ──

export const leaderMilestoneEventKindSchema = z.enum([
  'node_completed_digest',
  'awaiting_author_focus',
  'contradiction_critical',
  'budget_or_error_alert',
  'run_completed',
]);
export type LeaderMilestoneEventKind = z.infer<typeof leaderMilestoneEventKindSchema>;

export const leaderMilestoneEventPayloadSchema = z.object({
  runId: z.string().min(1),
  eventKind: leaderMilestoneEventKindSchema,
  nodeId: z.string().optional(),
  revision: z.number().int().nonnegative().default(0),
  dedupeKey: z.string().min(1),
  title: z.string().min(1),
  digest: z.string().min(1),
  severity: z.enum(['info', 'warning', 'critical']).default('info'),
  createdAtMs: z.number(),
});
export type LeaderMilestoneEventPayload = z.infer<typeof leaderMilestoneEventPayloadSchema>;

// ── Wave 18B: 2-Layer Lazy-Loaded ExpertProfile Contracts ──

export const expertProfileRoleKindSchema = z.enum(['explorer', 'reader', 'verifier']);
export type ExpertProfileRoleKind = z.infer<typeof expertProfileRoleKindSchema>;

export const expertProfileSourceKindSchema = z.enum(['builtin', 'project', 'user']);
export type ExpertProfileSourceKind = z.infer<typeof expertProfileSourceKindSchema>;

export const expertProfileLayer1Schema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  focusDimension: z.string().min(1),
  roleKind: expertProfileRoleKindSchema,
  describe: z.string().min(1),
  domainTags: z.array(z.string()).default([]),
  preset: inquiryGenrePresetSchema.optional(),
  supportsLocalWorkFastPath: z.boolean().default(false),
  source: expertProfileSourceKindSchema,
  filePath: z.string().optional(),
});
export type ExpertProfileLayer1 = z.infer<typeof expertProfileLayer1Schema>;

export const expertProfileLayer2Schema = z.object({
  id: z.string().min(1),
  systemDirective: z.string().min(1),
  antiHallucinationRole: expertProfileRoleKindSchema,
  soulMarkdown: z.string(),
  loadedAtMs: z.number(),
});
export type ExpertProfileLayer2 = z.infer<typeof expertProfileLayer2Schema>;

// ── Wave 18B: Semantic CoverageMapAudit Report (replaces regex fake scores) ──

export const presuppositionSymptomSchema = z.object({
  symptomId: z.string().min(1),
  dimension: z.enum([
    'rulesAndCost',
    'factionsAndStakes',
    'dailyTexture',
    'historyAndTaboos',
    'narrativeHooks',
  ]),
  premise: z.string().min(1),
  unexaminedRisk: z.string().min(1),
  severity: z.enum(['high', 'medium', 'low']),
  evidenceNodeIds: z.array(z.string()).default([]),
  suggestedProbe: z.string().min(1),
});
export type PresuppositionSymptom = z.infer<typeof presuppositionSymptomSchema>;

export const coverageDimensionAuditSchema = z.object({
  dimension: z.enum([
    'rulesAndCost',
    'factionsAndStakes',
    'dailyTexture',
    'historyAndTaboos',
    'narrativeHooks',
  ]),
  label: z.string().min(1),
  closureScore: z.number().min(0).max(100),
  verifiedEvidenceCount: z.number().int().nonnegative(),
  openGapCount: z.number().int().nonnegative(),
  unresolvedContradictionCount: z.number().int().nonnegative(),
  blindSpots: z.array(z.string()),
  presuppositionCount: z.number().int().nonnegative(),
});
export type CoverageDimensionAudit = z.infer<typeof coverageDimensionAuditSchema>;

export const coverageMapAuditReportSchema = z.object({
  runId: z.string().min(1),
  auditMethod: z.enum(['semantic_gap_tree_presuppose', 'semantic_llm_enriched']),
  overallClosureRate: z.number().min(0).max(100),
  completedNodes: z.number().int().nonnegative(),
  totalNodes: z.number().int().nonnegative(),
  verifiedCards: z.number().int().nonnegative(),
  totalCards: z.number().int().nonnegative(),
  openGapsCount: z.number().int().nonnegative(),
  deferredPathsCount: z.number().int().nonnegative(),
  rejectedPathsCount: z.number().int().nonnegative(),
  unresolvedContradictionsCount: z.number().int().nonnegative(),
  dimensions: z.array(coverageDimensionAuditSchema),
  presuppositionSymptoms: z.array(presuppositionSymptomSchema),
  blindSpots: z.array(z.string()),
  legacyScores: worldbuildingCoverageScoresSchema,
  summaryMarkdown: z.string(),
  generatedAtMs: z.number(),
});
export type CoverageMapAuditReport = z.infer<typeof coverageMapAuditReportSchema>;

// ── Wave 18B: Sister Card-Level Help Request Protocol ──

export const sisterHelpRequestSchema = z.object({
  helpId: z.string().min(1),
  sourceCardId: z.string().min(1),
  nodeId: z.string().min(1),
  helpKind: z.enum(['second_perspective', 'missing_evidence', 'author_clarification']),
  reason: z.string().min(1),
  suggestedQuestion: z.string().min(1),
  suggestedExpertId: z.string().optional(),
  spawnedCardId: z.string().optional(),
  createdAtMs: z.number(),
});
export type SisterHelpRequest = z.infer<typeof sisterHelpRequestSchema>;

export const landingLockPolicySchema = z.enum(['skip_locked', 'override_with_audit']);
export type LandingLockPolicy = z.infer<typeof landingLockPolicySchema>;

export const landingExecutionAppliedDomainSchema = z.object({
  domain: z.string().min(1),
  summary: z.string(),
  affectedIds: z.array(z.string()).default([]),
  itemCount: z.number().int().nonnegative().default(0),
});
export type LandingExecutionAppliedDomain = z.infer<typeof landingExecutionAppliedDomainSchema>;

export const landingSkippedLockedItemSchema = z.object({
  domain: z.string().min(1),
  itemId: z.string().min(1),
  reason: z.enum(['locked', 'full_card', 'field_locked']),
  label: z.string().optional(),
});
export type LandingSkippedLockedItem = z.infer<typeof landingSkippedLockedItemSchema>;

export const landingExecutionReportSchema = z.object({
  runId: z.string().min(1),
  appliedAtMs: z.number().int().nonnegative(),
  snapshotId: z.string().min(1),
  lockPolicy: landingLockPolicySchema,
  appliedDomains: z.array(landingExecutionAppliedDomainSchema),
  diffSummaryMarkdown: z.string(),
  skippedLockedItems: z.array(landingSkippedLockedItemSchema),
  reportFilePath: z.string(),
  storyDecisionId: z.string().optional(),
  errors: z.array(z.string()),
});
export type LandingExecutionReport = z.infer<typeof landingExecutionReportSchema>;

export const deepInquiryApplyPlanCandidateViewSchema = z.object({
  candidateId: z.string().min(1),
  targetKind: z.enum([
    'setting-md',
    'asset-cards',
    'creative-field',
    'chapter-candidate',
    'story-decision',
    'author-profile-note',
    'overview',
    'world-undercurrent-plan',
  ]),
  creativeField: z
    .enum([
      'outline',
      'outline_v2',
      'episode_outlines',
      'scene_graph',
      'creative_brief',
      'promise_registry',
      'relationship_graph',
    ])
    .optional(),
  title: z.string(),
  targetLabel: z.string(),
  summary: z.string(),
  markdownBody: z.string(),
  targetRelPath: z.string().optional(),
  structuredPayload: z.unknown().optional(),
  sourceCardIds: z.array(z.string()),
});
export type DeepInquiryApplyPlanCandidateView = z.infer<
  typeof deepInquiryApplyPlanCandidateViewSchema
>;

export const deepInquiryStartToolInputSchema = z.object({
  rootQuestion: z.string().min(1),
  title: z.string().optional(),
  scenarioId: inquiryScenarioIdSchema.optional(),
  genrePreset: inquiryGenrePresetSchema.optional(),
  scalePreset: inquiryScalePresetSchema.optional(),
  depth: z
    .number()
    .int()
    .min(MIN_DEEP_INQUIRY_MAX_DEPTH)
    .max(MAX_DEEP_INQUIRY_MAX_DEPTH)
    .optional(),
  maxDepth: z
    .number()
    .int()
    .min(MIN_DEEP_INQUIRY_MAX_DEPTH)
    .max(MAX_DEEP_INQUIRY_MAX_DEPTH)
    .optional(),
  maxNodes: z
    .number()
    .int()
    .min(MIN_DEEP_INQUIRY_MAX_NODES)
    .max(MAX_DEEP_INQUIRY_MAX_NODES)
    .optional(),
  cardsPerNode: z
    .number()
    .int()
    .min(MIN_DEEP_INQUIRY_CARDS_PER_NODE)
    .max(MAX_DEEP_INQUIRY_CARDS_PER_NODE)
    .optional(),
  maxFollowups: z
    .number()
    .int()
    .min(MIN_DEEP_INQUIRY_MAX_FOLLOWUPS)
    .max(MAX_DEEP_INQUIRY_MAX_FOLLOWUPS)
    .optional(),
  maxRevisions: z
    .number()
    .int()
    .min(MIN_DEEP_INQUIRY_MAX_REVISIONS)
    .max(MAX_DEEP_INQUIRY_MAX_REVISIONS)
    .optional(),
  parallelNodes: z
    .number()
    .int()
    .min(MIN_DEEP_INQUIRY_PARALLEL_NODES)
    .max(MAX_DEEP_INQUIRY_PARALLEL_NODES)
    .optional(),
  sisterParallel: z
    .number()
    .int()
    .min(MIN_DEEP_INQUIRY_SISTER_PARALLEL)
    .max(MAX_DEEP_INQUIRY_SISTER_PARALLEL)
    .optional(),
  executionMode: deepInquiryExecutionModeSchema.optional(),
  userInstructions: z.array(z.string().min(1)).optional(),
  materialDocIds: z.array(z.string().min(1)).optional(),
  asOfEpisodeId: z.string().optional(),
  povCharacterId: z.string().optional(),
  initialQuestions: z.array(z.string().min(1)).optional(),
  worldSandbox: worldSandboxSetupInputSchema.optional(),
  workspaceMode: deepInquiryWorkspaceModeSchema.optional(),
});
export type DeepInquiryStartToolInput = z.infer<typeof deepInquiryStartToolInputSchema>;

export const DEEP_INQUIRY_READ_SECTIONS = [
  'summary',
  'candidates',
  'contradictions',
  'options',
  'narrative',
  'audit',
  'branch',
] as const;
export const deepInquiryReadSectionSchema = z.enum(DEEP_INQUIRY_READ_SECTIONS);
export type DeepInquiryReadSection = z.infer<typeof deepInquiryReadSectionSchema>;

export const deepInquiryReadToolInputSchema = z.object({
  runId: z.string().min(1),
  includeApplyPlanCandidates: z.boolean().optional(),
  section: deepInquiryReadSectionSchema.optional(),
  offsetChar: z.number().int().min(0).optional(),
  maxChars: z.number().int().min(500).max(24000).optional(),
  branchId: z.string().min(1).max(120).optional(),
});
export type DeepInquiryReadToolInput = z.infer<typeof deepInquiryReadToolInputSchema>;

export const deepInquiryDirectLandingPayloadSchema = z.object({
  outline_v2: z
    .object({
      main_goal: z.string().optional(),
      central_conflict: z.string().optional(),
      ending_direction: z.string().optional(),
      arc_design_notes: z.string().optional(),
      pacing_design_notes: z.string().optional(),
      constraints: z.array(z.string()).optional(),
      major_turning_points: z.array(z.unknown()).optional(),
      phases: z.array(z.unknown()).optional(),
    })
    .optional(),
  episode_outlines: z
    .array(
      z.object({
        episodeId: z.string().optional(),
        id: z.string().optional(),
        index: z.number().int().nonnegative().optional(),
        phase_ref: z.string().optional(),
        title: z.string().optional(),
        summary: z.string().optional(),
        purpose: z.string().optional(),
        core_event: z.string().optional(),
        hook: z.string().optional(),
        sort_order: z.number().int().optional(),
        episodeRefs: z.array(z.string().min(1)).optional(),
      }),
    )
    .optional(),
  scene_graph: z
    .object({
      actions: z.array(z.unknown()).optional(),
      lines: z.array(z.unknown()).optional(),
      scenes: z.array(z.unknown()).optional(),
    })
    .optional(),
  asset_cards: z
    .object({
      cards: z.array(z.unknown()).optional(),
      actions: z.array(z.unknown()).optional(),
      relationshipGraphActions: z.array(z.unknown()).optional(),
      relationship_graph: z.unknown().optional(),
    })
    .optional(),
  promise_registry: z
    .object({
      actions: z.array(z.unknown()).optional(),
    })
    .optional(),
  story_decisions: z
    .object({
      actions: z.array(z.unknown()).optional(),
      decisions: z.array(z.unknown()).optional(),
      force: z.boolean().optional(),
    })
    .optional(),
  chapterBrief: z
    .object({
      episodeId: z.string().optional(),
      chapterId: z.string().optional(),
      summary: z.string().optional(),
      note: z.string().optional(),
      chapterBriefPatch: z.record(z.string(), z.unknown()).optional(),
      userConstraints: z.array(z.string()).optional(),
    })
    .optional(),
  setting_md: z
    .array(
      z.object({
        settingId: z.string().optional(),
        filePath: z.string().optional(),
        title: z.string().optional(),
        markdown: z.string().optional(),
        actions: z.array(z.unknown()).optional(),
      }),
    )
    .optional(),
});
export type DeepInquiryDirectLandingPayload = z.infer<typeof deepInquiryDirectLandingPayloadSchema>;

export const deepInquiryApplyToolInputSchema = z.object({
  runId: z.string().min(1),
  selectedCandidateIds: z.array(z.string().min(1)).optional(),
  lockPolicy: landingLockPolicySchema.optional(),
  auditOverrideReason: z.string().optional(),
  domainOverrides: deepInquiryDirectLandingPayloadSchema.optional(),
});
export type DeepInquiryApplyToolInput = z.infer<typeof deepInquiryApplyToolInputSchema>;

// ── Wave 18B: Leader 4 Bidirectional Command Tool Input Schemas ──

export const deepInquirySteerToolInputSchema = z.object({
  runId: z.string().min(1).describe('Target deep inquiry run ID'),
  targetNodeId: z.string().min(1).optional().describe('Optional node ID to focus steering on'),
  targetCardId: z
    .string()
    .min(1)
    .optional()
    .describe('Optional single sister card ID to steer directly'),
  intent: steerIntentKindSchema.default('course_correct').describe('Steering intent kind'),
  message: z.string().min(1).describe('Author direction constraint or live correction to inject'),
});
export type DeepInquirySteerToolInput = z.infer<typeof deepInquirySteerToolInputSchema>;

export const deepInquiryPlanChangeToolInputSchema = z.object({
  runId: z.string().min(1).describe('Target deep inquiry run ID'),
  op: z
    .enum([
      'add_card',
      'reassign_card',
      'cancel_card',
      'add_child_node',
      'prune_branch',
      'consult',
      'promote_consultation',
    ])
    .describe('Live plan mutation operation'),
  nodeId: z.string().min(1).optional().describe('Target node ID (for add_card / prune_branch)'),
  cardId: z
    .string()
    .min(1)
    .optional()
    .describe('Target card ID (for reassign_card / cancel_card / consult)'),
  consultationId: z
    .string()
    .min(1)
    .optional()
    .describe('Target consultation ID (for promote_consultation)'),
  parentNodeIds: z
    .array(z.string().min(1))
    .min(1)
    .optional()
    .describe('Parent node IDs (for add_child_node)'),
  title: z.string().min(1).optional().describe('Title for new card or child node'),
  question: z
    .string()
    .min(1)
    .optional()
    .describe('Question for new/reassigned card, child node, or short consult'),
  sisterId: z.string().min(1).optional().describe('Optional expert profile ID for card assignment'),
  sisterPersona: z.string().min(1).optional().describe('Optional expert display persona'),
  nodeKind: z.enum(['gap', 'possibility', 'join']).optional(),
  pathKey: z.string().min(1).optional(),
  anchorRef: inquiryAnchorRefSchema.optional(),
  userInstructions: z.array(z.string().min(1)).optional(),
  reason: z.string().optional().describe('Reason for cancellation or branch pruning'),
  recordAsRejected: z.boolean().optional(),
  authorConstraint: z.string().optional(),
  promote: z
    .boolean()
    .optional()
    .describe('For consult op: immediately promote consultation into a formal graph node'),
});
export type DeepInquiryPlanChangeToolInput = z.infer<typeof deepInquiryPlanChangeToolInputSchema>;

export const deepInquiryDecideActionSchema = z.enum([
  'approve',
  'reject',
  'override',
  'reframe',
  'defer',
  'reopen',
  'intentionally_blank',
]);
export type DeepInquiryDecideAction = z.infer<typeof deepInquiryDecideActionSchema>;

export const deepInquiryDecideToolInputSchema = z.object({
  runId: z.string().min(1).describe('Target deep inquiry run ID'),
  nodeId: z.string().min(1).optional().describe('Target awaiting or active node ID'),
  pathKey: z
    .string()
    .min(1)
    .optional()
    .describe('Target inquiry_paths key (e.g. for defer / reject / reopen)'),
  action: deepInquiryDecideActionSchema.describe('Canonical author ruling action'),
  reason: z
    .string()
    .optional()
    .describe('Author rationale (recorded in inquiry_paths & canonical ruling)'),
  authorConstraint: z
    .string()
    .optional()
    .describe('Single high-authority author constraint to propagate downstream'),
  authorConstraints: z
    .array(z.string().min(1))
    .optional()
    .describe('Multiple high-authority constraints to propagate downstream'),
  overrideNote: z.string().optional().describe('Explicit author override or canonical ruling note'),
  proposedQuestion: z
    .string()
    .min(1)
    .optional()
    .describe('Reframed question text when action="reframe"'),
  rebuttalToReason: z
    .string()
    .min(1)
    .optional()
    .describe('New evidence rebutting prior rejection reason when action="reopen"'),
  selectedOptionIds: z.array(z.string().min(1)).optional(),
  contradictionRulings: z
    .array(
      z.object({
        contradictionId: z.string().min(1),
        disposition: contradictionDispositionSchema,
        overrideCategory: contradictionCategorySchema.optional(),
        note: z.string().optional(),
      }),
    )
    .optional(),
});
export type DeepInquiryDecideToolInput = z.infer<typeof deepInquiryDecideToolInputSchema>;

export const deepInquiryControlToolActionSchema = z.enum([
  'limits',
  'update-limits',
  'pause',
  'resume',
  'update-budget',
  'cancel',
  'stop',
  'force-finalize',
  'living_tree_snapshot',
]);
export type DeepInquiryControlToolAction = z.infer<typeof deepInquiryControlToolActionSchema>;

export const deepInquiryControlToolInputSchema = z.object({
  runId: z.string().min(1).describe('Target deep inquiry run ID'),
  action: deepInquiryControlToolActionSchema.describe('Control or inspection action'),
  limits: runtimeLimitsPatchSchema.optional().describe('Hot-adjustable DAG limits patch'),
  limitsPatch: runtimeLimitsPatchSchema.optional().describe('Alias for limits patch'),
  maxDepth: z
    .number()
    .int()
    .min(MIN_DEEP_INQUIRY_MAX_DEPTH)
    .max(MAX_DEEP_INQUIRY_MAX_DEPTH)
    .optional(),
  maxNodes: z
    .number()
    .int()
    .min(MIN_DEEP_INQUIRY_MAX_NODES)
    .max(MAX_DEEP_INQUIRY_MAX_NODES)
    .optional(),
  cardsPerNode: z
    .number()
    .int()
    .min(MIN_DEEP_INQUIRY_CARDS_PER_NODE)
    .max(MAX_DEEP_INQUIRY_CARDS_PER_NODE)
    .optional(),
  maxFollowups: z
    .number()
    .int()
    .min(MIN_DEEP_INQUIRY_MAX_FOLLOWUPS)
    .max(MAX_DEEP_INQUIRY_MAX_FOLLOWUPS)
    .optional(),
  maxRevisions: z
    .number()
    .int()
    .min(MIN_DEEP_INQUIRY_MAX_REVISIONS)
    .max(MAX_DEEP_INQUIRY_MAX_REVISIONS)
    .optional(),
  parallelNodes: z
    .number()
    .int()
    .min(MIN_DEEP_INQUIRY_PARALLEL_NODES)
    .max(MAX_DEEP_INQUIRY_PARALLEL_NODES)
    .optional(),
  sisterParallel: z
    .number()
    .int()
    .min(MIN_DEEP_INQUIRY_SISTER_PARALLEL)
    .max(MAX_DEEP_INQUIRY_SISTER_PARALLEL)
    .optional(),
  executionMode: deepInquiryExecutionModeSchema.optional(),
  unlimitedCeiling: z.boolean().optional(),
  softCeilingTokens: z.number().int().nonnegative().optional(),
  addTokensDelta: z.number().int().optional(),
  settleAfterCurrentRound: z.boolean().optional(),
  userInstructions: z.array(z.string().min(1)).optional(),
  nodeId: z.string().min(1).optional(),
});
export type DeepInquiryControlToolInput = z.infer<typeof deepInquiryControlToolInputSchema>;

export interface DeepInquiryApplyResult {
  ok: boolean;
  error?: string;
  runId: string;
  report?: LandingExecutionReport;
}

export const deepInquiryRunSummarySchema = z.object({
  runId: z.string().min(1),
  projectPath: z.string().min(1),
  slug: z.string().min(1),
  mode: z.enum(['research', 'read', 'card_board']),
  title: z.string(),
  rootQuestion: z.string(),
  genrePreset: inquiryGenrePresetSchema,
  scalePreset: inquiryScalePresetSchema,
  status: inquiryRunStatusSchema,
  currentPhase: inquiryPhaseSchema,
  dualLoopRound: z.number().int().nonnegative(),
  activeSistersCount: z.number().int().nonnegative(),
  failedCardsCount: z.number().int().nonnegative().optional(),
  retryingCardsCount: z.number().int().nonnegative().optional(),
  unreadResults: z.number().int().nonnegative(),
  pendingAuthorDecisionCount: z.number().int().nonnegative(),
  tokensSettled: z.number().int().nonnegative(),
  unlimitedCeiling: z.boolean(),
  softCeilingTokens: z.number().int().nonnegative().optional(),
  leaseHealth: z.enum(['healthy', 'deep-reading', 'near-ceiling']),
  worldbuildingCoverage: worldbuildingCoverageScoresSchema.optional(),
  artifactDirRelPath: z.string(),
  sourceSessionId: z.string().optional(),
  landingExecutionReport: landingExecutionReportSchema.optional(),
  archivedAtMs: z.number().int().nonnegative().optional(),
  runtimeLimits: deepInquiryRuntimeLimitsSchema.optional(),
  userInstructions: z.array(z.string()).optional(),
  maxDepthReached: z.number().int().nonnegative().optional(),
  totalNodesCount: z.number().int().nonnegative().optional(),
  branchMetadata: deepInquiryBranchMetadataSchema.optional(),
  ratingTrack: effectiveRatingTrackSchema.optional(),
  targetChapterId: z.string().min(1).optional(),
  createdAtMs: z.number(),
  updatedAtMs: z.number(),
});
export interface DeepInquiryRunSummary {
  runId: string;
  projectPath: string;
  slug: string;
  mode: 'research' | 'read' | 'card_board';
  title: string;
  rootQuestion: string;
  genrePreset: InquiryGenrePreset;
  scalePreset: InquiryScalePreset;
  status: InquiryRunStatus;
  currentPhase: InquiryPhase;
  dualLoopRound: number;
  activeSistersCount: number;
  failedCardsCount?: number;
  retryingCardsCount?: number;
  unreadResults: number;
  pendingAuthorDecisionCount: number;
  tokensSettled: number;
  unlimitedCeiling: boolean;
  softCeilingTokens?: number;
  leaseHealth: 'healthy' | 'deep-reading' | 'near-ceiling';
  worldbuildingCoverage?: WorldbuildingCoverageScores;
  artifactDirRelPath: string; // e.g. "research/20261112-slug"
  sourceSessionId?: string;
  landingExecutionReport?: LandingExecutionReport;
  archivedAtMs?: number;
  runtimeLimits?: DeepInquiryRuntimeLimits;
  userInstructions?: string[];
  maxDepthReached?: number;
  totalNodesCount?: number;
  branchMetadata?: DeepInquiryBranchMetadata;
  ratingTrack?: EffectiveRatingTrack;
  targetChapterId?: string;
  createdAtMs: number;
  updatedAtMs: number;
}

export const deepInquiryDetailResultSchema = z.object({
  ok: z.boolean(),
  error: z.string().optional(),
  run: deepInquiryRunSummarySchema.optional(),
  nodes: z.array(inquiryNodeViewSchema),
  edges: z.array(inquiryEdgeViewSchema),
  cards: z.array(inquirySisterCardViewSchema),
  contradictions: z.array(inquiryContradictionViewSchema),
  divergenceOptions: z.array(inquiryDivergenceOptionViewSchema),
  consultations: z.array(inquiryConsultationViewSchema),
  steerReceipts: z.array(inquirySteerReceiptViewSchema),
  sources: z.array(inquirySourceCitationViewSchema),
  paths: z.array(inquiryPathEntrySchema).optional(),
  livingGapTree: livingGapTreeSnapshotSchema.optional(),
  coverageAudit: coverageMapAuditReportSchema.optional(),
  narrativeReportMarkdown: z.string().optional(),
  auditReportMarkdown: z.string().optional(),
  applyPlanCandidateCount: z.number().int().nonnegative().optional(),
  applyPlanCandidates: z.array(deepInquiryApplyPlanCandidateViewSchema).optional(),
  landingExecutionReport: landingExecutionReportSchema.optional(),
  branchMetadata: deepInquiryBranchMetadataSchema.optional(),
});
export interface DeepInquiryDetailResult {
  ok: boolean;
  error?: string;
  run?: DeepInquiryRunSummary;
  nodes: InquiryNodeView[];
  edges: InquiryEdgeView[];
  cards: InquirySisterCardView[];
  contradictions: InquiryContradictionView[];
  divergenceOptions: InquiryDivergenceOptionView[];
  consultations: InquiryConsultationView[];
  steerReceipts: InquirySteerReceiptView[];
  sources: InquirySourceCitationView[];
  paths?: InquiryPathEntry[];
  livingGapTree?: LivingGapTreeSnapshot;
  coverageAudit?: CoverageMapAuditReport;
  narrativeReportMarkdown?: string; // REPORT.md (故事圣经体)
  auditReportMarkdown?: string; // AUDIT_REPORT.md (严谨考据体)
  applyPlanCandidateCount?: number;
  applyPlanCandidates?: DeepInquiryApplyPlanCandidateView[];
  landingExecutionReport?: LandingExecutionReport;
  branchMetadata?: DeepInquiryBranchMetadata;
}

export const deepInquiryCreateResultSchema = z.object({
  ok: z.boolean(),
  error: z.string().optional(),
  run: deepInquiryRunSummarySchema.optional(),
});
export type DeepInquiryCreateResult = z.infer<typeof deepInquiryCreateResultSchema>;
export const deepInquiryListResultSchema = z.object({
  ok: z.boolean(),
  runs: z.array(deepInquiryRunSummarySchema),
  shadowSlotUsage: deepInquiryShadowSlotUsageSchema.optional(),
});
export type DeepInquiryListResult = z.infer<typeof deepInquiryListResultSchema>;

export const deepInquiryControlInputSchema = z.object({
  projectPath: z.string().min(1),
  runId: z.string().min(1),
  action: z.enum([
    'pause',
    'resume',
    'stop',
    'cancel',
    'force-finalize',
    'retry-node',
    'update-budget',
    'update-limits',
    'archive',
    'unarchive',
  ]),
  nodeId: z.string().optional(),
  unlimitedCeiling: z.boolean().optional(),
  softCeilingTokens: z.number().int().nonnegative().optional(),
  addTokensDelta: z.number().int().optional(),
  settleAfterCurrentRound: z.boolean().optional(),
  limitsPatch: runtimeLimitsPatchSchema.optional(),
  userInstructions: z.array(z.string().min(1)).optional(),
});
export interface DeepInquiryControlInput {
  projectPath: string;
  runId: string;
  action:
    | 'pause'
    | 'resume'
    | 'stop'
    | 'cancel'
    | 'force-finalize'
    | 'retry-node'
    | 'update-budget'
    | 'update-limits'
    | 'archive'
    | 'unarchive';
  nodeId?: string;
  unlimitedCeiling?: boolean;
  softCeilingTokens?: number;
  addTokensDelta?: number;
  settleAfterCurrentRound?: boolean;
  limitsPatch?: RuntimeLimitsPatch;
  userInstructions?: string[];
}

export const deepInquiryControlResultSchema = z.object({
  ok: z.boolean(),
  error: z.string().optional(),
  run: deepInquiryRunSummarySchema.optional(),
});
export interface DeepInquiryControlResult {
  ok: boolean;
  error?: string;
  run?: DeepInquiryRunSummary;
}

export const deepInquirySteerInputSchema = z.object({
  projectPath: z.string().min(1),
  runId: z.string().min(1),
  targetCardId: z.string().optional(),
  targetNodeId: z.string().optional(),
  intent: steerIntentKindSchema,
  message: z.string().min(1),
});
export interface DeepInquirySteerInput {
  projectPath: string;
  runId: string;
  targetCardId?: string;
  targetNodeId?: string;
  intent: SteerIntentKind;
  message: string;
}

export const deepInquirySteerResultSchema = z.object({
  ok: z.boolean(),
  error: z.string().optional(),
  errorCode: z.string().optional(),
  receipt: inquirySteerReceiptViewSchema.optional(),
});
export interface DeepInquirySteerResult {
  ok: boolean;
  error?: string;
  errorCode?: string;
  receipt?: InquirySteerReceiptView;
}

export const deepInquiryDecisionInputSchema = z.object({
  projectPath: z.string().min(1),
  runId: z.string().min(1),
  selectedOptionIds: z.array(z.string()).optional(),
  contradictionRulings: z
    .array(
      z.object({
        contradictionId: z.string().min(1),
        disposition: contradictionDispositionSchema,
        overrideCategory: contradictionCategorySchema.optional(),
        note: z.string().optional(),
      }),
    )
    .optional(),
  authorNote: z.string().optional(),
});
export interface DeepInquiryDecisionInput {
  projectPath: string;
  runId: string;
  selectedOptionIds?: string[];
  contradictionRulings?: Array<{
    contradictionId: string;
    disposition: ContradictionDisposition;
    overrideCategory?: ContradictionCategory;
    note?: string;
  }>;
  authorNote?: string;
}

export const deepInquiryDecisionResultSchema = z.object({
  ok: z.boolean(),
  error: z.string().optional(),
  detail: deepInquiryDetailResultSchema.optional(),
});
export interface DeepInquiryDecisionResult {
  ok: boolean;
  error?: string;
  detail?: DeepInquiryDetailResult;
}

export const deepInquiryConsultInputSchema = z.object({
  projectPath: z.string().min(1),
  runId: z.string().min(1),
  cardId: z.string().min(1),
  question: z.string().min(1),
});
export interface DeepInquiryConsultInput {
  projectPath: string;
  runId: string;
  cardId: string;
  question: string;
}

export const deepInquiryConsultResultSchema = z.object({
  ok: z.boolean(),
  error: z.string().optional(),
  consultation: inquiryConsultationViewSchema.optional(),
});
export interface DeepInquiryConsultResult {
  ok: boolean;
  error?: string;
  consultation?: InquiryConsultationView;
}

export const deepInquiryPromoteConsultationInputSchema = z.object({
  projectPath: z.string().min(1),
  runId: z.string().min(1),
  consultationId: z.string().min(1),
});
export interface DeepInquiryPromoteConsultationInput {
  projectPath: string;
  runId: string;
  consultationId: string;
}

export const deepInquiryStageApplyInputSchema = z.object({
  projectPath: z.string().min(1),
  runId: z.string().min(1),
  selectedCandidateIds: z.array(z.string()).optional(),
});
export interface DeepInquiryStageApplyInput {
  projectPath: string;
  runId: string;
  selectedCandidateIds?: string[];
}

export const deepInquiryStageApplyResultSchema = z.object({
  ok: z.boolean(),
  error: z.string().optional(),
  stagedCount: z.number().int().nonnegative(),
  applicationId: z.string().optional(),
});
export interface DeepInquiryStageApplyResult {
  ok: boolean;
  error?: string;
  stagedCount: number;
  applicationId?: string;
}

// /read Deep Reading DTOs
export const deepReadingTurnViewSchema = z.object({
  turnId: z.string().min(1),
  sessionId: z.string().min(1),
  actionKind: readingActionKindSchema,
  pageRangeLabel: z.string().optional(),
  physicalPage: z.number().int().positive().optional(),
  printedPage: z.string().optional(),
  notesMarkdown: z.string(),
  citations: z.array(inquirySourceCitationViewSchema),
  promotedRunId: z.string().optional(),
  createdAtMs: z.number(),
});
export interface DeepReadingTurnView {
  turnId: string;
  sessionId: string;
  actionKind: ReadingActionKind;
  pageRangeLabel?: string;
  physicalPage?: number;
  printedPage?: string;
  notesMarkdown: string;
  citations: InquirySourceCitationView[];
  promotedRunId?: string;
  createdAtMs: number;
}

export const deepReadingSessionSummarySchema = z.object({
  sessionId: z.string().min(1),
  projectPath: z.string().min(1),
  slug: z.string().min(1),
  title: z.string(),
  docIds: z.array(z.string()),
  status: z.enum(['active', 'running', 'paused', 'completed', 'interrupted']),
  currentAction: readingActionKindSchema.optional(),
  turnCount: z.number().int().nonnegative(),
  artifactDirRelPath: z.string(),
  ratingTrack: effectiveRatingTrackSchema.optional(),
  targetChapterId: z.string().min(1).optional(),
  createdAtMs: z.number(),
  updatedAtMs: z.number(),
});
export interface DeepReadingSessionSummary {
  sessionId: string;
  projectPath: string;
  slug: string;
  title: string;
  docIds: string[];
  status: 'active' | 'running' | 'paused' | 'completed' | 'interrupted';
  currentAction?: ReadingActionKind;
  turnCount: number;
  artifactDirRelPath: string; // e.g. "reading/20261112-doc"
  ratingTrack?: EffectiveRatingTrack;
  targetChapterId?: string;
  createdAtMs: number;
  updatedAtMs: number;
}

export const deepReadingStartInputSchema = z.object({
  projectPath: z.string().min(1),
  docIds: z.array(z.string().min(1)).min(1),
  title: z.string().optional(),
  initialAction: readingActionKindSchema.optional(),
  focusPrompt: z.string().optional(),
  requestedTrack: sessionTrackScopeSchema.optional(),
  targetChapterId: z.string().min(1).optional(),
});
export interface DeepReadingStartInput {
  projectPath: string;
  docIds: string[];
  title?: string;
  initialAction?: ReadingActionKind;
  focusPrompt?: string;
  requestedTrack?: SessionTrackScope;
  targetChapterId?: string;
}

export const deepReadingActionInputSchema = z.object({
  projectPath: z.string().min(1),
  sessionId: z.string().min(1),
  actionKind: readingActionKindSchema,
  pageSpec: z.string().optional(),
  focusPrompt: z.string().optional(),
  compareDocId: z.string().optional(),
});
export interface DeepReadingActionInput {
  projectPath: string;
  sessionId: string;
  actionKind: ReadingActionKind;
  pageSpec?: string;
  focusPrompt?: string;
  compareDocId?: string;
}

export const deepReadingDetailResultSchema = z.object({
  ok: z.boolean(),
  error: z.string().optional(),
  session: deepReadingSessionSummarySchema.optional(),
  outline: z
    .array(
      z.object({
        title: z.string(),
        physicalPage: z.number().int().positive(),
        printedPage: z.string().optional(),
      }),
    )
    .optional(),
  currentPageText: z.string().optional(),
  currentPhysicalPage: z.number().int().positive().optional(),
  currentPrintedPage: z.string().optional(),
  turns: z.array(deepReadingTurnViewSchema),
});
export interface DeepReadingDetailResult {
  ok: boolean;
  error?: string;
  session?: DeepReadingSessionSummary;
  outline?: Array<{ title: string; physicalPage: number; printedPage?: string }>;
  currentPageText?: string;
  currentPhysicalPage?: number;
  currentPrintedPage?: string;
  turns: DeepReadingTurnView[];
}

export const deepReadingListResultSchema = z.object({
  ok: z.boolean(),
  sessions: z.array(deepReadingSessionSummarySchema),
});
export interface DeepReadingListResult {
  ok: boolean;
  sessions: DeepReadingSessionSummary[];
}

export const promoteReadingNoteInputSchema = z.object({
  projectPath: z.string().min(1),
  sessionId: z.string().min(1),
  turnId: z.string().optional(),
  questionOverride: z.string().optional(),
  genrePreset: inquiryGenrePresetSchema.optional(),
});
export interface PromoteReadingNoteInput {
  projectPath: string;
  sessionId: string;
  turnId?: string;
  questionOverride?: string;
  genrePreset?: InquiryGenrePreset;
}

// Daily Chat CardOwner Board DTOs
export const cardBoardTaskInputSchema = z.object({
  title: z.string().min(1),
  question: z.string().min(1),
  persona: z.string().optional(),
});
export interface CardBoardTaskInput {
  title: string;
  question: string;
  persona?: string;
}

export const cardBoardDispatchInputSchema = z.object({
  projectPath: z.string().min(1),
  sessionId: z.string().optional(),
  boardTitle: z.string().min(1),
  tasks: z.array(cardBoardTaskInputSchema).min(2),
});
export interface CardBoardDispatchInput {
  projectPath: string;
  sessionId?: string;
  boardTitle: string;
  tasks: CardBoardTaskInput[];
}

export const cardBoardRunViewSchema = z.object({
  ok: z.boolean(),
  error: z.string().optional(),
  runId: z.string(),
  boardTitle: z.string(),
  status: z.enum(['running', 'completed', 'partial_error']),
  cards: z.array(inquirySisterCardViewSchema),
});
export interface CardBoardRunView {
  ok: boolean;
  error?: string;
  runId: string;
  boardTitle: string;
  status: 'running' | 'completed' | 'partial_error';
  cards: InquirySisterCardView[];
}

// Tier-2 Chat Proposal Block (<DEEP_INQUIRY_PROPOSAL>{...}</DEEP_INQUIRY_PROPOSAL>)
export const deepInquiryProposalPayloadSchema = z.object({
  proposalId: z.string().min(1),
  title: z.string().min(1),
  reasonSummary: z.string().min(1),
  rootQuestion: z.string().min(1),
  scenarioId: inquiryScenarioIdSchema.optional(),
  genrePreset: inquiryGenrePresetSchema,
  estimatedMinutes: z.number().positive(),
  suggestedSisters: z
    .number()
    .int()
    .min(MIN_DEEP_INQUIRY_SISTER_PARALLEL)
    .max(MAX_DEEP_INQUIRY_SISTER_PARALLEL),
  relatedDocsCount: z.number().int().nonnegative().optional(),
});
export interface DeepInquiryProposalPayload {
  proposalId: string;
  title: string;
  reasonSummary: string;
  rootQuestion: string;
  scenarioId?: DeepInquiryCreateInput['scenarioId'];
  genrePreset: InquiryGenrePreset;
  estimatedMinutes: number;
  suggestedSisters: number;
  relatedDocsCount?: number;
}

// Main -> Renderer Push Event
export const deepInquiryStreamEventSchema = z.object({
  projectPath: z.string().min(1),
  runId: z.string().optional(),
  readingSessionId: z.string().optional(),
  kind: z.enum([
    'run-updated',
    'node-updated',
    'sister-delta',
    'card-completed',
    'card-retrying',
    'node-retrying',
    'contradiction-found',
    'steer-receipt',
    'reading-turn-updated',
    'branch-awaiting-author',
    'limits-updated',
    'plan-changed',
    'gap-tree-updated',
  ]),
  cardId: z.string().optional(),
  nodeId: z.string().optional(),
  deltaText: z.string().optional(),
  resetStream: z.boolean().optional(),
  promptSummary: z.string().optional(),
  retryState: modelRetryStatusEventSchema.optional(),
  timestampMs: z.number(),
});
export interface DeepInquiryStreamEvent {
  projectPath: string;
  runId?: string;
  readingSessionId?: string;
  kind:
    | 'run-updated'
    | 'node-updated'
    | 'sister-delta'
    | 'card-completed'
    | 'card-retrying'
    | 'node-retrying'
    | 'contradiction-found'
    | 'steer-receipt'
    | 'reading-turn-updated'
    | 'branch-awaiting-author'
    | 'limits-updated'
    | 'plan-changed'
    | 'gap-tree-updated';
  cardId?: string;
  nodeId?: string;
  deltaText?: string;
  resetStream?: boolean;
  promptSummary?: string;
  retryState?: ModelRetryStatusEvent;
  timestampMs: number;
}

export interface DeepInquiryDesktopApi {
  createRun(input: DeepInquiryCreateInput): Promise<DeepInquiryCreateResult>;
  listRuns(input: { projectPath: string }): Promise<DeepInquiryListResult>;
  getRunDetail(input: {
    projectPath: string;
    runId: string;
    includeApplyPlanCandidates?: boolean;
  }): Promise<DeepInquiryDetailResult>;
  controlRun(input: DeepInquiryControlInput): Promise<DeepInquiryControlResult>;
  sendSteerMessage(input: DeepInquirySteerInput): Promise<DeepInquirySteerResult>;
  markSeen(input: { projectPath: string; runId: string }): Promise<{ ok: boolean }>;
  submitDecision(input: DeepInquiryDecisionInput): Promise<DeepInquiryDecisionResult>;
  consultCard(input: DeepInquiryConsultInput): Promise<DeepInquiryConsultResult>;
  promoteConsultation(input: DeepInquiryPromoteConsultationInput): Promise<DeepInquiryDetailResult>;
  stageApplyPlan(input: DeepInquiryStageApplyInput): Promise<DeepInquiryStageApplyResult>;
  startReading(input: DeepReadingStartInput): Promise<DeepReadingDetailResult>;
  runReadingAction(input: DeepReadingActionInput): Promise<DeepReadingDetailResult>;
  listReadingSessions(input: { projectPath: string }): Promise<DeepReadingListResult>;
  getReadingDetail(input: {
    projectPath: string;
    sessionId: string;
    physicalPage?: number;
  }): Promise<DeepReadingDetailResult>;
  promoteNoteToInquiry(input: PromoteReadingNoteInput): Promise<DeepInquiryCreateResult>;
  dispatchCardBoard(input: CardBoardDispatchInput): Promise<CardBoardRunView>;
  /** Wave 9A：将世界沙盘选定分支经双安全锚点落入世界模拟 V2 未来暗流计划（可选，兼容存量 preload）。 */
  adoptSandboxToUndercurrent?(
    input: DeepInquiryAdoptSandboxInput,
  ): Promise<DeepInquiryAdoptSandboxResult>;
  onEvent(listener: (event: DeepInquiryStreamEvent) => void): () => void;
}
