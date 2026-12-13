import { z } from 'zod';

// ── 全应用 Agent 断点续传与异常中断恢复共享契约（Phase 1 单源）──

export const agentSessionStatusSchema = z.enum([
  'idle',
  'running',
  'completed',
  'error',
  'aborted',
  'interrupted',
]);
export type AgentSessionStatus = z.infer<typeof agentSessionStatusSchema>;

export const resumeTurnModeSchema = z.enum(['continue', 'rerun']);
export type ResumeTurnMode = z.infer<typeof resumeTurnModeSchema>;

export const resumeTurnInputSchema = z.object({
  mode: resumeTurnModeSchema,
  targetUserMessageId: z.string().min(1).optional(),
});
export type ResumeTurnInput = z.infer<typeof resumeTurnInputSchema>;

// ── 后台子代理注册表与断点恢复契约 ──

/** 主力 Agent 自动拉起中断后台任务的单任务熔断上限。 */
export const MAX_BG_AUTO_RESUME_ATTEMPTS = 2;

export const bgNotifyChannelSchema = z.enum(['toast', 'wake', 'silent']);
export type BgNotifyChannel = z.infer<typeof bgNotifyChannelSchema>;

export const bgTaskStatusSchema = z.enum([
  'running',
  'completed',
  'failed',
  'aborted',
  'interrupted',
]);
export type BgTaskStatus = z.infer<typeof bgTaskStatusSchema>;

export const bgTaskInitiatorSchema = z.enum(['author', 'leader']);
export type BgTaskInitiator = z.infer<typeof bgTaskInitiatorSchema>;

export const bgTaskRecordSchema = z.object({
  taskId: z.string().min(1),
  parentSessionId: z.string().min(1),
  childSessionId: z.string().min(1),
  projectPath: z.string().min(1),
  role: z.string().min(1),
  promptDigest: z.string(),
  /** 完整初始派发 prompt（供断点续跑或回退重建上下文，避免仅剩 120 字摘要）。 */
  prompt: z.string().optional(),
  status: bgTaskStatusSchema,
  notify: bgNotifyChannelSchema,
  startedAt: z.number().optional(),
  updatedAt: z.number().optional(),
  createdAt: z.number().optional(),
  endedAt: z.number().optional(),
  /** 标记为异常中断的时间戳（epoch ms）。 */
  interruptedAt: z.number().optional(),
  /** 最近一次从断点拉起的时间戳（epoch ms）。 */
  resumedAt: z.number().optional(),
  /** 最近一次拉起发起方（供 UI 展示「AI 已自动续跑」等标识）。 */
  resumedBy: bgTaskInitiatorSchema.optional(),
  /** 主力 Agent 自动拉起计数（默认 0；达 MAX_BG_AUTO_RESUME_ATTEMPTS 后熔断）。 */
  autoResumeCount: z.number().int().nonnegative().optional(),
  result: z.object({ content: z.string() }).optional(),
  claimed: z.boolean().optional(),
  resultSummary: z.string().optional(),
  error: z.string().optional(),
});
export type BgTaskRecord = z.infer<typeof bgTaskRecordSchema>;

export const bgTaskHandleSchema = z.object({
  taskId: z.string().min(1),
  childSessionId: z.string().min(1),
  role: z.string().min(1),
  status: z.literal('running'),
});
export type BgTaskHandle = z.infer<typeof bgTaskHandleSchema>;

export const resumeBgTaskInputSchema = z.object({
  taskId: z.string().min(1),
  projectPath: z.string().min(1).optional(),
  initiatedBy: bgTaskInitiatorSchema.optional(),
  additionalPrompt: z.string().optional(),
});
export type ResumeBgTaskInput = z.infer<typeof resumeBgTaskInputSchema>;

export const resumeBgTaskErrorCodeSchema = z.enum([
  'not-found',
  'invalid-state',
  'aborted-by-author',
  'auto-resume-limit',
  'capacity-exceeded',
  'session-missing',
  'operation-failed',
]);
export type ResumeBgTaskErrorCode = z.infer<typeof resumeBgTaskErrorCodeSchema>;

export const resumeBgTaskResultSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    handle: bgTaskHandleSchema,
    task: bgTaskRecordSchema,
  }),
  z.object({
    ok: z.literal(false),
    code: resumeBgTaskErrorCodeSchema,
    error: z.string(),
    task: bgTaskRecordSchema.optional(),
  }),
]);
export type ResumeBgTaskResult = z.infer<typeof resumeBgTaskResultSchema>;

// ── 项目级异常中断工作枚举与一键复原契约 ──

export const interruptedWorkKindSchema = z.enum([
  'bg-task',
  'chapter-chain',
  'dialogue-turn',
  'decon',
  'craft-distill',
  'deep-inquiry',
  'deep-read',
]);
export type InterruptedWorkKind = z.infer<typeof interruptedWorkKindSchema>;

export const interruptedWorkItemSchema = z.object({
  kind: interruptedWorkKindSchema,
  /** 条目主键（bg-task=taskId；chapter-chain/dialogue-turn=sessionId；decon=jobId；craft-distill=materialId/jobId）。 */
  id: z.string().min(1),
  projectPath: z.string().min(1).optional(),
  sessionId: z.string().min(1).optional(),
  title: z.string(),
  detail: z.string().optional(),
  status: z.string().optional(),
  /** 最近更新或中断时间戳（epoch ms）。 */
  updatedAt: z.number(),
  chapterId: z.string().optional(),
  episodeId: z.string().optional(),
  completedNodeCount: z.number().int().nonnegative().optional(),
  totalNodeCount: z.number().int().nonnegative().optional(),
  failedNodeId: z.string().optional(),
  autoResumeCount: z.number().int().nonnegative().optional(),
  resumable: z.boolean().optional(),
});
export type InterruptedWorkItem = z.infer<typeof interruptedWorkItemSchema>;

export const listInterruptedWorkInputSchema = z.object({
  projectPath: z.string().min(1).optional(),
});
export type ListInterruptedWorkInput = z.infer<typeof listInterruptedWorkInputSchema>;

export const listInterruptedWorkResultSchema = z.object({
  items: z.array(interruptedWorkItemSchema),
});
export type ListInterruptedWorkResult = z.infer<typeof listInterruptedWorkResultSchema>;

export const recoverInterruptedWorkActionSchema = z.enum(['resume', 'dismiss']);
export type RecoverInterruptedWorkAction = z.infer<typeof recoverInterruptedWorkActionSchema>;

export const recoverInterruptedWorkInputSchema = z.object({
  projectPath: z.string().min(1).optional(),
  itemIds: z.array(z.string().min(1)).optional(),
  action: recoverInterruptedWorkActionSchema.optional(),
});
export type RecoverInterruptedWorkInput = z.infer<typeof recoverInterruptedWorkInputSchema>;

export const recoverInterruptedWorkFailureSchema = z.object({
  id: z.string().min(1),
  kind: interruptedWorkKindSchema.optional(),
  error: z.string(),
});
export type RecoverInterruptedWorkFailure = z.infer<typeof recoverInterruptedWorkFailureSchema>;

export const recoverInterruptedWorkResultSchema = z.object({
  ok: z.boolean(),
  resumedIds: z.array(z.string()),
  dismissedIds: z.array(z.string()),
  failed: z.array(recoverInterruptedWorkFailureSchema),
});
export type RecoverInterruptedWorkResult = z.infer<typeof recoverInterruptedWorkResultSchema>;

// ── World-State Backfill 缺口计划器跨层注入端口契约 ──

export type WorldBackfillGapReason =
  | 'never-extracted'
  | 'attempt-failed'
  | 'source-changed'
  | 'unproved-basis';

export interface WorldBackfillGapEntry {
  episodeId: string;
  reason: WorldBackfillGapReason;
  lastPublishedGeneration?: number;
}

export interface WorldBackfillGapPlan {
  scannedEpisodes: number;
  completeCount: number;
  unverifiedCount: number;
  limit: number;
  gaps: WorldBackfillGapEntry[];
}

export type PlanWorldBackfillPort = (
  projectPath: string,
  opts?: { limit?: number },
) => Promise<WorldBackfillGapPlan>;
