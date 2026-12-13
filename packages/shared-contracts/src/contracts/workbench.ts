import { z } from 'zod';
import {
  sourceRefSchema,
  sourceQualificationSchema,
  type SourceRef,
  type SourceQualification,
} from './source-lifecycle';
import { readContextSelectionSchema, type ReadContextSelection } from './read-context';
import {
  readContextChoiceSchema,
  nativeReadContextQuestionSchema,
  type NativeReadContextQuestion,
} from './read-context-question';
import type { PiNativeChapterCheckpointRef, PiNativeOperationRef } from './piDialoguePorts';

export const WORKBENCH_EXECUTION_QUESTION_PREFIX = 'workbench-execution:';
export const workbenchStateSchema = z.enum(['discussion', 'execution']);
export type WorkbenchState = z.infer<typeof workbenchStateSchema>;
export const workbenchTargetSchema = z
  .object({
    domain: z.enum(['chapter', 'field', 'setting', 'profile', 'file', 'derived', 'git']),
    id: z.string().trim().min(1).max(1024),
  })
  .strict();
export type WorkbenchTarget = z.infer<typeof workbenchTargetSchema>;
export const workbenchScopeSchema = z
  .object({
    taskId: z.string().trim().min(1).max(256),
    goal: z.string().trim().min(1).max(4000),
    targets: z.array(workbenchTargetSchema).min(1).max(200),
    toolIds: z.array(z.string().trim().min(1).max(128)).min(1).max(100),
    // Explicit author-authored boundary; deliberately no duration default.
    termination: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('task'), taskId: z.string().min(1) }).strict(),
      z
        .object({ kind: z.literal('continuing'), condition: z.string().trim().min(1).max(2000) })
        .strict(),
      z
        .object({
          kind: z.literal('manual'),
          condition: z.string().trim().min(1).max(2000).optional(),
        })
        .strict(),
    ]),
  })
  .strict()
  .refine(
    (value) => value.termination.kind !== 'task' || value.termination.taskId === value.taskId,
    { message: 'termination task must match scope task', path: ['termination'] },
  );
export type WorkbenchScope = z.infer<typeof workbenchScopeSchema>;
export interface WorkbenchExecutionQuestion {
  readonly readContextQuestion?: NativeReadContextQuestion;
  readonly id: string;
  readonly entryId: string;
  readonly text: string;
  readonly proposedScope: WorkbenchScope;
}
/** Stored on existing native authority. Drafts and summaries never issue this state. */
export interface WorkbenchAuthority {
  readonly version: 1;
  readonly revision: number;
  readonly workId: string;
  readonly sessionId: string;
  readonly state: WorkbenchState;
  readonly question?: WorkbenchExecutionQuestion;
  readonly grant?: {
    readonly questionId: string;
    readonly questionEntryId: string;
    readonly answerEntryId: string;
    readonly answerText: string;
    readonly scope: WorkbenchScope;
    readonly grantedAtMs: number;
    readonly revokedAtMs?: number;
    /** 作者同一 answer 携带的结构化阅读上下文选择（2026-10-22 read-context）；legacy grant 无此键照常解析。 */
    readonly readContext?: ReadContextSelection;
  };
}
export interface WorkbenchEffect {
  readonly taskId: string;
  readonly toolId: string;
  readonly targets: readonly WorkbenchTarget[];
}
export type WorkbenchAuthorityResult =
  | { readonly ok: true; readonly authority: WorkbenchAuthority }
  | {
      readonly ok: false;
      readonly reason:
        | 'not-found'
        | 'conflict'
        | 'question-required'
        | 'not-user-evidence'
        | 'scope-exceeded'
        | 'discussion'
        | 'revoked';
    };
export const workbenchAuthoritySchema: z.ZodType<WorkbenchAuthority> = z
  .object({
    version: z.literal(1),
    revision: z.number().int().nonnegative(),
    workId: z.string().min(1),
    sessionId: z.string().min(1),
    state: workbenchStateSchema,
    question: z
      .object({
        id: z.string().min(1),
        entryId: z.string().min(1),
        text: z.string().min(1),
        proposedScope: workbenchScopeSchema,
        readContextQuestion: nativeReadContextQuestionSchema.optional(),
      })
      .strict()
      .optional(),
    grant: z
      .object({
        questionId: z.string().min(1),
        questionEntryId: z.string().min(1),
        answerEntryId: z.string().min(1),
        answerText: z.string().min(1),
        scope: workbenchScopeSchema,
        grantedAtMs: z.number().finite(),
        revokedAtMs: z.number().finite().optional(),
        readContext: readContextSelectionSchema.optional(),
      })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.revision === 0 && (value.state !== 'discussion' || value.question || value.grant))
      ctx.addIssue({
        code: 'custom',
        path: ['revision'],
        message: 'Initial native authority is discussion without evidence',
      });
    if (value.state === 'execution' && (!value.grant || value.grant.revokedAtMs !== undefined))
      ctx.addIssue({
        code: 'custom',
        path: ['grant'],
        message: 'Execution requires an unrevoked genuine author grant',
      });
  });
/** Actual native host initial representation; it cannot manufacture an execution grant. */
export function initialWorkbenchAuthority(workId: string, sessionId: string): WorkbenchAuthority {
  return workbenchAuthoritySchema.parse({
    version: 1,
    revision: 0,
    workId,
    sessionId,
    state: 'discussion',
  });
}
/** Retired labels never recover execution permission. */
export function migrateWorkbenchState(_legacy: unknown): WorkbenchState {
  return 'discussion';
}

/**
 * 不可变 Agent 能力模式（Wave A1 · 根治 M-P0-12）：
 * 收敛 `permissionMode` 与 `behaviorMode` 双轴，保证严格单调守恒——
 * 任何旧 `'readonly'` 态迁移后绝不可静默升权为可写或批量写任务模式，
 * 且任何遗留 `'auto'`/`'execution'` 标签均不可凭空恢复真实执行授权。
 */
export const AGENT_CAPABILITY_MODES = [
  'readonly',
  'discuss',
  'plan',
  'interactive',
  'execution',
] as const;
export const agentCapabilityModeSchema = z.enum(AGENT_CAPABILITY_MODES);
export type AgentCapabilityMode = z.infer<typeof agentCapabilityModeSchema>;

export const AGENT_CAPABILITY_RANK: Readonly<Record<AgentCapabilityMode, number>> = Object.freeze({
  readonly: 0,
  discuss: 1,
  plan: 2,
  interactive: 3,
  execution: 4,
});

export type MigratedBehaviorMode = 'normal' | 'discuss' | 'plan';

export interface MigratedAgentCapabilityState {
  readonly capabilityMode: AgentCapabilityMode;
  readonly workbenchState: WorkbenchState;
  readonly behaviorMode: MigratedBehaviorMode;
}

export function isReadOnlyAgentCapability(mode: AgentCapabilityMode): boolean {
  return mode === 'readonly' || mode === 'discuss';
}

export function canStartBatchForCapability(mode: AgentCapabilityMode): boolean {
  return !isReadOnlyAgentCapability(mode);
}

export function canExecuteDirectWriteForCapability(mode: AgentCapabilityMode): boolean {
  return mode === 'execution';
}

export function stricterAgentCapabilityMode(
  a: AgentCapabilityMode,
  b?: AgentCapabilityMode,
): AgentCapabilityMode {
  if (!b) return a;
  return AGENT_CAPABILITY_RANK[b] < AGENT_CAPABILITY_RANK[a] ? b : a;
}

/**
 * 单调迁移旧会话状态到权威不可变能力态：
 * - `'readonly'` 无论搭配何种 `behaviorMode`，永远收敛到 `{ capabilityMode: 'readonly', workbenchState: 'discussion', behaviorMode: 'discuss' }`；
 * - `'discuss'` 行为模式永远收敛到 `{ capabilityMode: 'discuss', workbenchState: 'discussion', behaviorMode: 'discuss' }`；
 * - 遗留 `'suggest' | 'auto' | 'execution'` 均不得恢复 `'execution'` 写授权，统一收敛为 `workbenchState: 'discussion'`。
 */
export function migrateAgentCapabilityMode(
  input?: {
    readonly permissionMode?: unknown;
    readonly behaviorMode?: unknown;
    readonly capabilityMode?: unknown;
  } | null,
): MigratedAgentCapabilityState {
  const rawCapability = input?.capabilityMode;
  const rawPermission = input?.permissionMode;
  const rawBehavior = input?.behaviorMode;

  if (rawCapability === 'readonly' || rawPermission === 'readonly') {
    return Object.freeze({
      capabilityMode: 'readonly',
      workbenchState: 'discussion',
      behaviorMode: 'discuss',
    });
  }

  if (rawCapability === 'discuss' || rawBehavior === 'discuss') {
    return Object.freeze({
      capabilityMode: 'discuss',
      workbenchState: 'discussion',
      behaviorMode: 'discuss',
    });
  }

  if (rawCapability === 'plan' || rawBehavior === 'plan') {
    return Object.freeze({
      capabilityMode: 'plan',
      workbenchState: 'discussion',
      behaviorMode: 'plan',
    });
  }

  return Object.freeze({
    capabilityMode: 'interactive',
    workbenchState: 'discussion',
    behaviorMode: 'normal',
  });
}

/**
 * 运行期（含显式授权后）的只读能力判定：仅已持有有效 `execution` 态或非只读/讨论态可写。
 * 若输入包含 `'readonly'`，单调压制一切可写态。
 */
export function resolveAgentCapabilityMode(
  input?: {
    readonly permissionMode?: unknown;
    readonly behaviorMode?: unknown;
    readonly capabilityMode?: unknown;
    readonly hasActiveExecutionGrant?: boolean;
  } | null,
): AgentCapabilityMode {
  if (!input) return 'readonly';
  if (input.capabilityMode === 'readonly' || input.permissionMode === 'readonly') {
    return 'readonly';
  }
  if (input.capabilityMode === 'discuss' || input.behaviorMode === 'discuss') {
    return 'discuss';
  }
  if (input.hasActiveExecutionGrant === true && input.permissionMode === 'execution') {
    return 'execution';
  }
  if (input.capabilityMode === 'plan' || input.behaviorMode === 'plan') {
    return 'plan';
  }
  return 'interactive';
}
export function qualifyWorkbenchEffect(
  authority: WorkbenchAuthority | undefined,
  effect: WorkbenchEffect,
): WorkbenchAuthorityResult {
  if (!authority || authority.state !== 'execution' || !authority.grant)
    return { ok: false, reason: 'discussion' };
  const grant = authority.grant;
  if (grant.revokedAtMs !== undefined) return { ok: false, reason: 'revoked' };
  if (grant.scope.termination.kind === 'manual') {
    return effect.targets.length > 0
      ? { ok: true, authority }
      : { ok: false, reason: 'scope-exceeded' };
  }
  if (
    grant.scope.taskId !== effect.taskId ||
    !grant.scope.toolIds.includes(effect.toolId) ||
    effect.targets.length === 0 ||
    effect.targets.some(
      (target) =>
        !grant.scope.targets.some(
          (allowed) => allowed.domain === target.domain && allowed.id === target.id,
        ),
    )
  ) {
    return { ok: false, reason: 'scope-exceeded' };
  }
  return { ok: true, authority };
}
export interface WorkbenchMessageTarget {
  readonly operation: PiNativeOperationRef;
  readonly parentSessionId?: string;
  readonly conversationId: string;
  readonly taskId: string;
  readonly attemptId: string;
  readonly inputRevision: number;
}
export interface WorkbenchMessageInput {
  readonly id: string;
  readonly target: WorkbenchMessageTarget;
  readonly text: string;
}
export interface WorkbenchMessageReceipt {
  readonly id: string;
  readonly target: WorkbenchMessageTarget;
  readonly submissionId: string;
  /** Immutable native intake audit entry, including exact text, retained through unanswered/crash recovery. */
  readonly intakeEntryId?: string;
  readonly state: 'queued' | 'admitted' | 'responded' | 'recovery';
  readonly entryId?: string;
  readonly admittedTaskId?: string;
  readonly admittedAttemptId?: string;
  readonly answerEntryId?: string;
  readonly reason?: string;
  readonly parentNotification: 'not-required' | 'recorded' | 'recovery';
}
export interface WorkbenchStoredMessage {
  readonly input: WorkbenchMessageInput;
  readonly intakeEntryId: string;
  readonly receipt?: WorkbenchMessageReceipt;
  readonly recoveryReason?: string;
}
export interface WorkbenchMessagePage {
  readonly messages: WorkbenchStoredMessage[];
  readonly nextBeforeEntryId?: string;
}
export interface WorkbenchCancelMessageInput {
  readonly projectPath: string;
  readonly sessionId: string;
  readonly messageId: string;
  readonly submissionId?: string;
}
export type WorkbenchCancelMessageReason = 'already-consumed' | 'not-found' | 'already-cancelled';
export type WorkbenchCancelMessageResult =
  | {
      readonly cancelled: true;
      readonly messageId: string;
      readonly submissionId: string;
    }
  | {
      readonly cancelled: false;
      readonly messageId: string;
      readonly submissionId?: string;
      readonly reason: WorkbenchCancelMessageReason;
    };
export interface WorkbenchControlInput {
  readonly target: WorkbenchMessageTarget;
  readonly command: 'stop';
}
export interface WorkbenchControlReceipt {
  readonly target: WorkbenchMessageTarget;
  readonly status: 'requested' | 'cancelled' | 'refused';
  readonly reason?: string;
}
export const workbenchDraftStatusSchema = z.enum([
  'candidate',
  'confirmed',
  'unverified',
  'abandoned',
]);
export type WorkbenchDraftStatus = z.infer<typeof workbenchDraftStatusSchema>;
export interface WorkbenchDiscussionRef {
  readonly conversationId: string;
  readonly entryId: string;
  readonly lcmSummaryEntryId?: string;
}
export interface WorkbenchDraftRef {
  readonly sessionId: string;
  readonly draftId: string;
  readonly version: number;
}
export const workbenchDraftTypeSchema = z.enum([
  'chapter_prose',
  'episode_outline',
  'setting_card',
  'scene_blueprint',
  'general',
]);
export type WorkbenchDraftType = z.infer<typeof workbenchDraftTypeSchema>;

export interface WorkbenchDraft {
  readonly workId: string;
  readonly sessionId: string;
  readonly id: string;
  readonly version: number;
  readonly title: string;
  readonly body: string;
  readonly draftType?: WorkbenchDraftType;
  readonly status: WorkbenchDraftStatus;
  readonly updatedAtMs: number;
  readonly discussionRefs: readonly WorkbenchDiscussionRef[];
  readonly sourceRefs?: readonly SourceRef[];
  /** Fresh output projection only; never persisted or accepted as draft input authority. */
  readonly sourceQualifications?: readonly SourceQualification[];
  /** Exact historical native snapshot references, not source eligibility or authority. */
  readonly checkpointRefs?: readonly PiNativeChapterCheckpointRef[];
  readonly derivedFrom?: WorkbenchDraftRef;
  readonly excluded: boolean;
  readonly deleted: boolean;
}

const id = z.string().trim().min(1).max(256);
const path = z.string().min(1).max(32768);
const revision = z.number().int().nonnegative();
export const workbenchOperationSchema = z
  .object({ projectPath: path, sessionId: id, originalRequestId: id })
  .strict();
export const workbenchMessageTargetSchema = z
  .object({
    operation: workbenchOperationSchema,
    parentSessionId: id.optional(),
    conversationId: id.regex(/^[1-9][0-9]*$/),
    taskId: id.regex(/^[1-9][0-9]*$/),
    attemptId: id,
    inputRevision: z.number().int().positive(),
  })
  .strict();
export const workbenchMessageInputSchema = z
  .object({ id, target: workbenchMessageTargetSchema, text: z.string().trim().min(1).max(100_000) })
  .strict();
export const workbenchMessageReceiptSchema: z.ZodType<WorkbenchMessageReceipt> = z
  .object({
    id,
    target: workbenchMessageTargetSchema,
    submissionId: id.regex(/^[1-9][0-9]*$/),
    state: z.enum(['queued', 'admitted', 'responded', 'recovery']),
    intakeEntryId: id.regex(/^[1-9][0-9]*$/).optional(),
    entryId: id.regex(/^[1-9][0-9]*$/).optional(),
    admittedTaskId: id.regex(/^[1-9][0-9]*$/).optional(),
    admittedAttemptId: id.optional(),
    answerEntryId: id.regex(/^[1-9][0-9]*$/).optional(),
    reason: z.string().min(1).optional(),
    parentNotification: z.enum(['not-required', 'recorded', 'recovery']),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (
      ['admitted', 'responded'].includes(value.state) &&
      (!value.entryId || !value.admittedTaskId || !value.admittedAttemptId)
    )
      ctx.addIssue({
        code: 'custom',
        message: 'Admission requires actual native entry, task and attempt',
      });
    if (value.state === 'responded' && !value.answerEntryId)
      ctx.addIssue({ code: 'custom', message: 'Response requires actual native answer' });
  });
export const workbenchStoredMessageSchema: z.ZodType<WorkbenchStoredMessage> = z
  .object({
    input: workbenchMessageInputSchema,
    intakeEntryId: id.regex(/^[1-9][0-9]*$/),
    receipt: workbenchMessageReceiptSchema.optional(),
    recoveryReason: z.string().min(1).optional(),
  })
  .strict()
  .refine((value) => value.receipt !== undefined || value.recoveryReason !== undefined, {
    message: 'Actual receipt or explicit recovery reason required',
  });
export const workbenchMessagePageSchema: z.ZodType<WorkbenchMessagePage> = z
  .object({
    messages: z.array(workbenchStoredMessageSchema).max(100),
    nextBeforeEntryId: id.regex(/^[1-9][0-9]*$/).optional(),
  })
  .strict();
export const workbenchCancelMessageInputSchema = z
  .object({
    projectPath: path,
    sessionId: id,
    messageId: id,
    submissionId: id.regex(/^[1-9][0-9]*$/).optional(),
  })
  .strict();
export const workbenchCancelMessageResultSchema: z.ZodType<WorkbenchCancelMessageResult> =
  z.discriminatedUnion('cancelled', [
    z
      .object({
        cancelled: z.literal(true),
        messageId: id,
        submissionId: id.regex(/^[1-9][0-9]*$/),
      })
      .strict(),
    z
      .object({
        cancelled: z.literal(false),
        messageId: id,
        submissionId: id.regex(/^[1-9][0-9]*$/).optional(),
        reason: z.enum(['already-consumed', 'not-found', 'already-cancelled']),
      })
      .strict(),
  ]);
export const workbenchControlReceiptSchema: z.ZodType<WorkbenchControlReceipt> = z
  .object({
    target: workbenchMessageTargetSchema,
    status: z.enum(['requested', 'cancelled', 'refused']),
    reason: z.string().min(1).optional(),
  })
  .strict();
export const workbenchControlInputSchema = z
  .object({ target: workbenchMessageTargetSchema, command: z.literal('stop') })
  .strict();
export const workbenchDiscussionRefSchema = z
  .object({ conversationId: id, entryId: id, lcmSummaryEntryId: id.optional() })
  .strict();
export const workbenchDraftRefSchema = z
  .object({ sessionId: id, draftId: id, version: z.number().int().positive() })
  .strict();
export const workbenchCheckpointRefSchema: z.ZodType<PiNativeChapterCheckpointRef> = z
  .object({
    projectPath: path,
    parentSessionId: id,
    runId: id,
    revision: z.number().int().positive(),
    snapshotHash: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();
export interface WorkbenchHistoryMigration {
  readonly processed: number;
  readonly archived: number;
  readonly complete: boolean;
  readonly cursor: string;
  readonly checkpointCursor?: {
    readonly rowId: number;
    readonly runId: string;
    readonly revision: number;
  };
}
export const workbenchHistoryMigrationSchema: z.ZodType<WorkbenchHistoryMigration> = z
  .object({
    processed: revision,
    archived: revision,
    complete: z.boolean(),
    cursor: z.string().regex(/^[0-9]+$/),
    checkpointCursor: z
      .object({
        rowId: z.number().int().positive(),
        runId: id,
        revision: z.number().int().positive(),
      })
      .strict()
      .optional(),
  })
  .strict();
export const workbenchDraftContentSchema = z
  .object({
    id,
    title: z.string().trim().min(1).max(500),
    body: z.string().max(1_000_000),
    draftType: workbenchDraftTypeSchema.optional(),
    status: workbenchDraftStatusSchema,
    sourceRefs: z.array(sourceRefSchema).max(200).optional(),
    checkpointRefs: z.array(workbenchCheckpointRefSchema).max(200).optional(),
    discussionRefs: z.array(workbenchDiscussionRefSchema).max(200),
    derivedFrom: workbenchDraftRefSchema.optional(),
    excluded: z.boolean(),
    deleted: z.boolean(),
  })
  .strict();
export const workbenchDraftSchema: z.ZodType<WorkbenchDraft> = workbenchDraftContentSchema.extend({
  workId: id,
  sessionId: id,
  version: z.number().int().positive(),
  updatedAtMs: z.number().finite(),
  sourceQualifications: z.array(sourceQualificationSchema).max(200).optional(),
});
export type WorkbenchDraftSummary = Omit<WorkbenchDraft, 'body'>;
export interface WorkbenchDraftDiscovery {
  readonly drafts: WorkbenchDraftSummary[];
  readonly nextOffset?: number;
  readonly historyMigration?: WorkbenchHistoryMigration;
}
export const workbenchDraftSummarySchema: z.ZodType<WorkbenchDraftSummary> =
  workbenchDraftContentSchema.omit({ body: true }).extend({
    workId: id,
    sessionId: id,
    version: z.number().int().positive(),
    updatedAtMs: z.number().finite(),
    sourceQualifications: z.array(sourceQualificationSchema).max(200).optional(),
  });
export const workbenchDraftDiscoverySchema: z.ZodType<WorkbenchDraftDiscovery> = z
  .object({
    drafts: z.array(workbenchDraftSummarySchema).max(100),
    nextOffset: revision.optional(),
    historyMigration: workbenchHistoryMigrationSchema.optional(),
  })
  .strict();
const session = { projectPath: path, sessionId: id };
export const workbenchRequestSchemas = {
  read: z.object(session).strict(),
  requestExecution: z
    .object({
      ...session,
      id,
      text: z.string().trim().min(1).max(10_000),
      scope: workbenchScopeSchema,
      expectedRevision: revision,
      readContextChoice: readContextChoiceSchema.optional(),
    })
    .strict(),
  answerExecution: z
    .object({
      ...session,
      id,
      questionId: id,
      text: z.string().trim().min(1).max(10_000),
      allow: z.boolean(),
      scope: workbenchScopeSchema.optional(),
      expectedRevision: revision,
      readContext: readContextSelectionSchema.optional(),
    })
    .strict()
    .refine((value) => !value.allow || value.scope !== undefined, {
      message: 'Explicit author scope required',
      path: ['scope'],
    }),
  revokeExecution: z.object({ ...session, expectedRevision: revision }).strict(),
  setMode: z.object({ ...session, state: workbenchStateSchema }).strict(),
  writeDraft: z
    .object({ ...session, expectedVersion: revision, draft: workbenchDraftContentSchema })
    .strict(),
  readCheckpointHistory: z.object({ ...session, ref: workbenchCheckpointRefSchema }).strict(),
  readDiscussion: z.object({ ...session, ref: workbenchDiscussionRefSchema }).strict(),
  readDraft: z.object({ ...session, ref: workbenchDraftRefSchema }).strict(),
  listMessages: z
    .object({
      ...session,
      beforeEntryId: id.regex(/^[1-9][0-9]*$/).optional(),
      limit: z.number().int().min(1).max(100).optional(),
    })
    .strict(),
  cancelMessage: workbenchCancelMessageInputSchema,
  browseDrafts: z
    .object({
      ...session,
      query: z.string().max(500),
      offset: revision.optional(),
      limit: z.number().int().min(1).max(100).optional(),
    })
    .strict(),
  discoverDrafts: z
    .object({
      ...session,
      query: z.string().max(500),
      offset: revision.optional(),
      limit: z.number().int().min(1).max(100).optional(),
    })
    .strict(),
  message: workbenchMessageInputSchema,
  control: workbenchControlInputSchema,
} as const;

/** Model-authored draft status never asserts a genuine author confirmation. */
export const workbenchModelDraftWriteSchema = workbenchRequestSchemas.writeDraft.extend({
  draft: workbenchDraftContentSchema.extend({
    status: z.enum(['candidate', 'unverified', 'abandoned']),
  }),
});
