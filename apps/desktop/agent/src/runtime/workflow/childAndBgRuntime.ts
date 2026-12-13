import { RESEARCHER_ALLOWED_TOOLS, RESEARCHER_ROLE } from '../../tool/dispatch-researcher';
import { resolveCouncilMemberAllowedTools, COUNCIL_MEMBER_ROLE } from '../../tool/dispatch-council';
import { SEARCH_BOOST_ROLES } from '../../tool/searchBoostParallel';
import type { ExplicitChildExecution } from '../../types';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { getSession, addMessage, loadSession } from '../../agent/session';
import {
  M2_CORE_READONLY_TOOL_IDS,
  M2_SPECIALIST_LOOP_ROLES,
  isStrictOneshotRole,
  isZeroToolIsolatedRole,
  loadAgentDefinition,
} from '../../agent/agentDefinitions';
import { loadAgentPrompt } from '../../prompt/agentPrompt';
import { renderTemplate } from '../../prompt/template';
import { registry } from '../../tool/registry';
import { compileSharedStoryContext, formatRadarWatermark } from '../../context/sharedStoryContext';
import { hydrateCappedChildSharedStoryContext } from '../toolResultBudget';
import { logger } from '../../logger';
import { SessionRunAlreadyActiveError } from '../runState';
import type { ModelRef } from '@closure/shared-contracts';
import type { PiNativeToolSpec } from '@closure/shared-contracts';
import {
  recoveredAuthorQuestionRequestId,
  stripProtocolPlaceholderTags,
} from '@closure/shared-contracts';
import { researchToolPolicy } from '@closure/shared-contracts/server';
import { classifyTool, filterToolsForPolicy } from '../toolPolicy';
import {
  CHAIN_COUNCIL_MEMBER_ALLOWED_TOOLS,
  CHAIN_COUNCIL_MEMBER_ROLE,
  CHAIN_RESEARCHER_ALLOWED_TOOLS,
  CHAIN_RESEARCHER_ROLE,
  currentChainConsultationContext,
  sanitizeConsultationChildTools,
} from '../../tool/chain-consultation-tools';
import {
  assignmentFallbackChain,
  assignmentModelRef,
  assignmentThinkingControl,
  resolveDispatchModelOverride,
  resolveTaskModelForAgent,
} from '../taskModelRouting';
import {
  MAX_SPAWN_DEPTH,
  SpawnDepthExceededError,
  type AuthorAnswer,
  type BgNotifyChannel,
  type ChildStreamEvent,
  type PendingQuestionState,
  type RuntimeStreamEvent,
  type SessionMessage,
  type SessionState,
  type ExplicitChildInvokeOptions,
  type ExplicitChildTerminal,
  type ToolContext,
  type ToolDefinition,
  type ToolResult,
} from '../../types';
import { getBgTaskRegistry } from '../bgTasks';
import {
  emitChildStarted,
  isAbortError,
  makeChildOnDelta,
  makeChildOnMessage,
  mapNativeThinkingLevel,
  persistSession,
  renderBgCompletedEventMessage,
  renderChainCompletedEventMessage,
  throwIfAborted,
} from './eventsAndGuards';
import { drainBgWakeQueueEntries, enqueueBgWakeEntry } from './bgWakeQueueHelpers';
import { loadAuthorProfileForLeader } from './leaderContextLoaders';
import { buildRuntimeSystemPrompt } from './systemPrompt';
import { buildSpecialistRoleToolGuide } from './roleToolGuides';
import { getRuntimeIncidentAgentHooks, registerLiveInquiryTreeProvider } from './sessionStateNote';
import {
  dispatchLeaderWakeupEvent,
  drainPendingLeaderWakeupsForProject,
  resetAwaitingAuthorWakeGate,
  type LeaderWakeupEventInput,
} from './leaderWakeupQueue';
export { drainPendingLeaderWakeupsForProject };
import { MAX_AUTO_RESUME_ATTEMPTS } from '@closure/shared-contracts';
import type { NativeDialogueBridge } from './nativeDialogueBridge';
import type {
  BgCompletedEventInfo,
  BgWakeEntry,
  ChainCompletedEventPayload,
  ResearchReportRole,
  WorkflowRuntime,
  WorkflowRuntimeContext,
} from './types';

function reportBgFailedIncident(info: {
  projectPath?: string;
  parentSessionId: string;
  taskId: string;
  role: string;
  error: string;
  notify?: 'toast' | 'wake' | 'silent';
  autoResumeCount: number;
}): boolean {
  try {
    return getRuntimeIncidentAgentHooks()?.onBgTaskFailed?.(info) === true;
  } catch {
    return false;
  }
}

export const DEFAULT_READONLY_SUBAGENT_MAX_ROUNDS = 60;
export const BG_RESUME_FALLBACK_TOTAL_MAX_CHARS = 16_000;

/**
 * Wave 18B: Canonical deduplication key `(runId, eventKind, nodeId, revision)` for the
 * 5 real-time DeepInquiry Leader milestones to prevent high-frequency spam.
 */
export function buildLeaderMilestoneDedupeKey(input: {
  readonly runId: string;
  readonly eventKind: import('@closure/shared-contracts').LeaderMilestoneEventKind;
  readonly nodeId?: string;
  readonly revision?: number;
}): string {
  const cleanRunId = input.runId.trim();
  const cleanNodeId = input.nodeId?.trim() || 'root';
  const rev =
    typeof input.revision === 'number' && Number.isFinite(input.revision)
      ? Math.max(0, Math.trunc(input.revision))
      : 0;
  return `deep-inquiry:${input.eventKind}:${cleanRunId}:${cleanNodeId}:rev${rev}`;
}

/** Tail-keeping bounded transcript builder for non-native `bg_task_resume` fallback recovery. */
export function buildBoundedBgResumeTranscript(
  messages: readonly SessionMessage[],
  maxTotalChars: number = BG_RESUME_FALLBACK_TOTAL_MAX_CHARS,
): string {
  const entries = messages
    .filter((m) => m.role === 'assistant' || m.role === 'tool')
    .map((m) =>
      m.role === 'tool' && m.toolResults?.length
        ? m.toolResults
            .map(
              (tr) =>
                `[tool:${tr.toolName}] ${typeof tr.output === 'string' ? tr.output.slice(0, 1200) : ''}`,
            )
            .join('\n')
        : `[assistant] ${m.content.slice(0, 1200)}`,
    )
    .filter((line) => line.trim().length > 0);
  if (entries.length === 0) return '';
  const joined = entries.join('\n');
  if (joined.length <= maxTotalChars) return joined;
  const effectiveBudget = Math.max(256, maxTotalChars - 72);
  const keptReversed: string[] = [];
  for (let i = entries.length - 1, used = 0; i >= 0; i -= 1) {
    const entry = entries[i]!;
    const sep = keptReversed.length > 0 ? 1 : 0;
    if (used + sep + entry.length <= effectiveBudget) {
      keptReversed.push(entry);
      used += sep + entry.length;
    } else if (keptReversed.length === 0) {
      keptReversed.push(entry.slice(-effectiveBudget));
      break;
    } else break;
  }
  const omittedCount = Math.max(0, entries.length - keptReversed.length);
  const kept = keptReversed.reverse();
  if (omittedCount === 0) return kept.join('\n').slice(-maxTotalChars);
  const combined = `[... 省略较早 ${omittedCount} 条历史记录，仅保留最近回执 ...]\n${kept.join('\n')}`;
  return combined.length <= maxTotalChars ? combined : combined.slice(-maxTotalChars);
}

/**
 * Deterministic task fingerprint for `runAgentWithExplicitSystem` sync retry receipt isolation.
 * Ensures two distinct tasks sharing the same `(parentSessionId, role)` never collide on retry keys.
 */
export function buildExplicitChildRetryKeySalt(input: {
  role: string;
  vars: Record<string, string>;
  allowedTools?: readonly string[];
  modelOverride?: string;
  sceneTag?: string;
  discussionMemberId?: string;
  discussionPlanId?: string;
  researchRequestId?: string;
}): string {
  const sortedVars = Object.keys(input.vars)
    .sort()
    .map((key) => [key, input.vars[key]]);
  return createHash('sha256')
    .update(
      JSON.stringify({
        role: input.role,
        vars: sortedVars,
        allowedTools: input.allowedTools ?? null,
        modelOverride: input.modelOverride ?? null,
        sceneTag: input.sceneTag ?? null,
        discussionMemberId: input.discussionMemberId ?? null,
        discussionPlanId: input.discussionPlanId ?? null,
        researchRequestId: input.researchRequestId ?? null,
      }),
      'utf8',
    )
    .digest('hex')
    .slice(0, 32);
}

export interface CollectedReadonlyToolEvidence {
  toolId: string;
  round: number;
  summary: string;
}

export function isAdjudicatorRole(role: string): boolean {
  const normalized = role.trim();
  return normalized === 'adjudicator-agent' || normalized === 'adjudicator';
}

/** Determines whether a child subagent system prompt includes the `## Available Skills` section. */
export function shouldIncludeSkillsForChild(input: {
  readonly isZeroOrOneshot: boolean;
  readonly effectiveAllowedToolIds?: readonly string[];
  readonly policyVisibleToolIds: readonly string[];
  readonly hasRegisteredCandidates: boolean;
}): boolean {
  if (input.isZeroOrOneshot) return false;
  if (input.effectiveAllowedToolIds !== undefined) {
    if (!input.effectiveAllowedToolIds.includes('skill')) return false;
    return input.hasRegisteredCandidates ? input.policyVisibleToolIds.includes('skill') : true;
  }
  return input.hasRegisteredCandidates ? input.policyVisibleToolIds.includes('skill') : true;
}

export function isReadonlyRoundLimitFailure(
  terminal: ExplicitChildTerminal | undefined,
  error: unknown,
): boolean {
  if (terminal?.reason === 'max-rounds') return true;
  const errMsg = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  const combined = `${terminal?.error ?? ''} ${errMsg}`;
  return (
    combined.includes('cli-native-visible-round-limit-exceeded') ||
    combined.includes('turn-round-budget-exceeded')
  );
}

function isNonRecoverableControlError(error: unknown, abort: AbortSignal): boolean {
  if (abort.aborted) return true;
  if (!(error instanceof Error)) return false;
  if (error.name === 'AbortError') return true;
  const msg = error.message;
  return (
    msg === 'aborted' ||
    msg === 'unanswered: aborted' ||
    msg.includes('native-enhanced-dialogue-goal-pending') ||
    /(?:run-budget-|native-model-budget-)/.test(msg) ||
    /(?:turn-parent-cancelled|turn-parent-cancel-generation-mismatch|turn-original-cancel-generation-mismatch|native-session-parent-cancel-generation-mismatch|native-original-request-cancelled|native-budget-original-cancelled)/.test(
      msg,
    )
  );
}

/**
 * Builds an empirical grounded fallback summary strictly from real observed tool outputs
 * when a read-only subagent hits its round limit before emitting prose synthesis.
 */
export function buildReadonlyEvidenceFallback(
  role: string,
  records: readonly CollectedReadonlyToolEvidence[],
  maxRounds: number,
): string {
  const items = records
    .slice(0, 48)
    .map((rec, idx) => `${idx + 1}. [${rec.toolId} · 第 ${rec.round} 轮] ${rec.summary}`);
  return [
    `## 只读子代理实证汇总兜底（${role}）`,
    `该子任务在完成最终文字归纳前触达轮次上限（${maxRounds} 轮），但已取得 ${records.length} 条真实工具返回。以下内容严格摘自本轮已落袋的真实工具实证，未编造任何未查证事实，供主流程直接采信：`,
    '',
    '### 已取得的真实工具实证',
    ...items,
    '',
    '### 限制说明',
    '因在最后汇总前触达轮次上限，以上为原始实证摘录；如仍有未覆盖的具体缺口可针对该缺口定向补查。',
  ].join('\n');
}

function shouldSkipPlainTextConvergenceSuffix(toolId: string): boolean {
  return Boolean(researchToolPolicy(toolId));
}

function isReadonlyConvergenceEligible(args: {
  role: string;
  operationRole?: string;
  isChainConsultationChild: boolean;
  hasDiscussionClaim: boolean;
  candidateTools: readonly ToolDefinition[];
  hasCustomResearchTools: boolean;
}): boolean {
  if (args.hasCustomResearchTools) return false;
  if (args.candidateTools.length === 0) return false;
  if (isZeroToolIsolatedRole(args.role) || isStrictOneshotRole(args.role)) return false;
  if (
    args.hasDiscussionClaim ||
    args.isChainConsultationChild ||
    args.role === COUNCIL_MEMBER_ROLE ||
    args.role === CHAIN_COUNCIL_MEMBER_ROLE ||
    args.role === CHAIN_RESEARCHER_ROLE ||
    args.operationRole === CHAIN_COUNCIL_MEMBER_ROLE ||
    args.operationRole === CHAIN_RESEARCHER_ROLE ||
    args.role === RESEARCHER_ROLE
  ) {
    return true;
  }
  return args.candidateTools.every((tool) => classifyTool(tool.id) === 'read');
}

export function createReadonlyConvergenceGuard(args: {
  role: string;
  maxRounds: number;
  tools: readonly ToolDefinition[];
}) {
  const observedRounds = new Set<string>();
  const evidence: CollectedReadonlyToolEvidence[] = [];
  let fallbackRoundSeq = 0;

  const wrappedTools: ToolDefinition[] = args.tools.map((tool) => ({
    ...tool,
    async execute(params: unknown, toolCtx: ToolContext): Promise<ToolResult> {
      const roundKey =
        toolCtx.nativeTurnReference?.toolOccurrence?.sourceMessageId ??
        `call:${++fallbackRoundSeq}`;
      const isNewRound = !observedRounds.has(roundKey);
      // 末轮禁工具强制总结：若已用满 N-1 个工具轮次且进入了新的一轮（第 N 轮），直接阻断新工具调用并强制基于已得证据总结
      if (args.maxRounds >= 3 && isNewRound && observedRounds.size >= args.maxRounds - 1) {
        return {
          title: tool.id,
          output: `[最终轮次已禁工具：已达只读子代理最大工具轮次（${observedRounds.size}/${args.maxRounds}），本轮不再执行工具调用。请立即严格基于前序工具已返回的真实证据输出最终结论，严禁继续调用工具或编造未查证事实！]`,
          metadata: {
            ok: false,
            reason: 'readonly-final-round-tools-disabled',
            observedRounds: observedRounds.size,
            maxRounds: args.maxRounds,
          },
        };
      }

      const result = await tool.execute(params, toolCtx);
      observedRounds.add(roundKey);

      const meta = result.metadata ?? {};
      const isSubstantiveSuccess =
        !result.output.startsWith('Error:') &&
        meta.ok !== false &&
        !meta.error &&
        result.output.trim().length > 0;
      if (isSubstantiveSuccess && evidence.length < 60) {
        const compact = result.output.replace(/\s+/g, ' ').trim().slice(0, 2000);
        if (compact) {
          evidence.push({
            toolId: tool.id,
            round: observedRounds.size,
            summary: compact,
          });
        }
      }

      if (args.maxRounds < 3 || shouldSkipPlainTextConvergenceSuffix(tool.id)) {
        return result;
      }
      if (observedRounds.size >= args.maxRounds - 1) {
        return {
          ...result,
          output: `${result.output}\n\n[温和收尾提醒：本只读子任务已接近防死循环安全上限（${observedRounds.size}/${args.maxRounds} 轮），请基于已取得的完整真实工具证据整理并输出最终结论。]`,
        };
      }
      return result;
    },
  }));

  return {
    wrappedTools,
    getEvidence: (): readonly CollectedReadonlyToolEvidence[] => evidence,
    getObservedRounds: (): number => observedRounds.size,
  };
}

export function createChildAndBgRuntime(ctx: WorkflowRuntimeContext, bridge: NativeDialogueBridge) {
  const {
    options,
    runState,
    ensureSubagents,
    externalSkillRoots,
    notifiedChainRunIds,
    runtimeEventPump,
    nativeDialogue,
    chapterOperations,
    researchReportDispatch,
    researchReportAttempt,
    questionChannel,
    sweptPendingQuestionsBySession,
    notifiedBgTaskIds,
    bgWakeQueues,
    bgWakeFlushChain,
    runtime,
  } = ctx;
  if (options.getLiveInquiryTreeSummary) {
    registerLiveInquiryTreeProvider(options.getLiveInquiryTreeSummary);
  }
  const {
    solverScopeFor,
    solverOriginFor,
    requireNativeDialogue,
    createResearchReportRunner,
    runNativeDialogueTurn,
  } = bridge;

  const SWEPT_PENDING_SESSIONS_CAP = 32;

  const rememberSweptPendingQuestions = (sessionId: string): void => {
    const pending = questionChannel.listPending(sessionId);
    if (pending.length === 0) {
      sweptPendingQuestionsBySession.delete(sessionId);
      return;
    }
    sweptPendingQuestionsBySession.set(
      sessionId,
      new Map(pending.map((question) => [question.questionId, question])),
    );
    if (sweptPendingQuestionsBySession.size > SWEPT_PENDING_SESSIONS_CAP) {
      const oldest = sweptPendingQuestionsBySession.keys().next().value;
      if (oldest !== undefined) sweptPendingQuestionsBySession.delete(oldest);
    }
  };

  const takeSweptPendingQuestion = (
    sessionId: string,
    questionId: string,
  ): PendingQuestionState | undefined => {
    const snapshot = sweptPendingQuestionsBySession.get(sessionId);
    const swept = snapshot?.get(questionId);
    if (snapshot === undefined || swept === undefined) return undefined;
    snapshot.delete(questionId);
    if (snapshot.size === 0) sweptPendingQuestionsBySession.delete(sessionId);
    return swept;
  };

  /** Fallback answer persistence when a pending question was swept before answering. */
  const landFallbackQuestionAnswer = (
    sessionId: string,
    question: PendingQuestionState,
    answer: AuthorAnswer,
  ): AuthorAnswer & { fallback: boolean } => {
    if (answer.kind === 'candidate' || answer.kind === 'write') {
      const answerText =
        answer.kind === 'candidate'
          ? `选择了候选 ${answer.index}：「${answer.text}」`
          : answer.text;
      const content = `作者对提问的回答：「${question.question}」→ ${answerText}`;
      const id =
        question.nativeRecovery === undefined
          ? randomUUID()
          : recoveredAuthorQuestionRequestId(question.nativeRecovery.reference);
      const existing = getSession(sessionId)?.messages.find((message) => message.id === id);
      if (existing) {
        if (
          existing.role !== 'user' ||
          existing.content !== content ||
          JSON.stringify(existing.nativeRecovery) !== JSON.stringify(question.nativeRecovery)
        ) {
          throw new Error('native-question-answer-conflict');
        }
      } else
        addMessage(sessionId, {
          id,
          role: 'user',
          content,
          createdAt: Date.now(),
          ...(question.nativeRecovery === undefined
            ? {}
            : { nativeRecovery: structuredClone(question.nativeRecovery) }),
        });
    }
    runtimeEventPump?.(sessionId, {
      type: 'question_resolved',
      data: {
        questionId: question.questionId,
        projectPath: question.projectPath,
        answered: answer.kind !== 'aborted',
      },
    });
    return { ...answer, fallback: true };
  };

  (
    runtime as WorkflowRuntime & {
      resetAwaitingAuthorWakeGate?: typeof resetAwaitingAuthorWakeGate;
    }
  ).resetAwaitingAuthorWakeGate = resetAwaitingAuthorWakeGate;

  /** 入队（调用方已过幂等守卫）；队满先 coalesce 再 push。 */
  function enqueueBgWake(
    sessionId: string,
    info: BgCompletedEventInfo,
    userContent: string,
    milestone?: NonNullable<LeaderWakeupEventInput['milestone']>,
  ): void {
    enqueueBgWakeEntry(bgWakeQueues, sessionId, info, userContent, milestone);
  }

  /**
   * run 终态 flush（sendMessage/streamMessage finally 调用，fire-and-forget）：挂到串行链尾 drain。
   * 队列空 = 零开销（drain 首查即返）。
   */
  function scheduleBgWakeFlush(sessionId: string): void {
    const prev = bgWakeFlushChain.get(sessionId) ?? Promise.resolve();
    const job = prev.then(() => drainBgWakeQueue(sessionId));
    bgWakeFlushChain.set(sessionId, job);
    // drain 内部不抛（runLeaderEventTurn 全 catch；getSession 不抛）——防御兜底防 unhandled。
    void job.catch((err: unknown) => {
      logger.warn(
        { sessionId, err: err instanceof Error ? err.message : String(err) },
        'bg wake flush chain failed (defensive)',
      );
    });
    void job.then(
      () => {
        if (bgWakeFlushChain.get(sessionId) === job) bgWakeFlushChain.delete(sessionId);
      },
      () => {
        if (bgWakeFlushChain.get(sessionId) === job) bgWakeFlushChain.delete(sessionId);
      },
    );
  }

  /** Serial at-least-once drain for queued background wake events (coalesces Deep Inquiry milestones). */
  async function drainBgWakeQueue(sessionId: string): Promise<void> {
    await drainBgWakeQueueEntries({
      sessionId,
      bgWakeQueues,
      isSessionRunning: (sid) => runState.getSnapshot(sid)?.status === 'running',
      runLeaderEventTurn,
    });
  }

  /** Appends a system event message and runs a leader report turn on the dialogue lane. */
  async function runLeaderEventTurn(
    sessionId: string,
    input: {
      kind: 'chain_completed_event' | 'bg_completed_event';
      userContent: string;
      logMeta?: Record<string, unknown>;
    },
  ): Promise<boolean> {
    return (await runLeaderEventTurnDetailed(sessionId, input)).delivered;
  }
  /** Discriminated variant of runLeaderEventTurn separating leaderBusy race from ordinary failures. */
  async function runLeaderEventTurnDetailed(
    sessionId: string,
    input: {
      kind: 'chain_completed_event' | 'bg_completed_event';
      userContent: string;
      logMeta?: Record<string, unknown>;
    },
  ): Promise<{ delivered: boolean; leaderBusy: boolean; projectRunActive: boolean }> {
    try {
      const session = getSession(sessionId);
      const abortController = new AbortController();
      const sendEvent = (event: RuntimeStreamEvent) => runtimeEventPump?.(sessionId, event);
      const executeStream = (overrides?: {
        readonly runPlan?: { readonly planId: string };
        readonly abortSignal?: AbortSignal;
      }) =>
        runtime.streamMessage({
          sessionId,
          content: input.userContent,
          abortSignal: overrides?.abortSignal ?? abortController.signal,
          sendEvent,
          messageKind: input.kind,
          ...(overrides?.runPlan !== undefined ? { runPlan: overrides.runPlan } : {}),
        });
      if (options.runLeaderEventTurn) {
        await options.runLeaderEventTurn({
          sessionId,
          projectPath: session?.projectPath,
          kind: input.kind,
          content: input.userContent,
          abortController,
          sendEvent,
          executeStream,
        });
      } else {
        await executeStream();
      }
      return { delivered: true, leaderBusy: false, projectRunActive: false };
    } catch (err) {
      const errMessage = err instanceof Error ? err.message : String(err);
      const projectRunActive = errMessage.includes('project_run_active');
      const leaderBusy =
        !projectRunActive &&
        (err instanceof SessionRunAlreadyActiveError ||
          (err instanceof Error && err.name === 'SessionRunAlreadyActiveError'));
      logger.warn(
        {
          sessionId,
          kind: input.kind,
          ...(input.logMeta ?? {}),
          leaderBusy,
          projectRunActive,
          err: errMessage,
        },
        'notifyLeaderEvent: leader report turn failed (deliverable already available to UI via its own channel)',
      );
      return { delivered: false, leaderBusy, projectRunActive };
    }
  }

  const syncChildSharedStoryContext = async (
    childSession: SessionState,
    role: string,
  ): Promise<void> => {
    if (!childSession.projectPath) return;
    if (isZeroToolIsolatedRole(role) || isStrictOneshotRole(role)) return;
    if (!existsSync(path.join(childSession.projectPath, 'project.yaml'))) return;
    try {
      const capped = await hydrateCappedChildSharedStoryContext({
        compile: async () => {
          const shared = await compileSharedStoryContext({
            projectPath: childSession.projectPath!,
            sessionId: childSession.id,
          });
          return {
            pinnedItems: shared.pinnedItems,
            formattedL1: shared.formattedL1,
            watermark: formatRadarWatermark(shared.watermark),
          };
        },
      });
      if (capped.items.length > 0) childSession.pinnedContext = capped.items;
    } catch {
      // Best-effort shared context hydration; never block subagent execution
    }
  };

  const runChildAgent = async (
    childSession: SessionState,
    role: string,
    taskPrompt: string,
    options: {
      abort: AbortSignal;
      spawnDepth: number;
      emitChildEvent?: (event: ChildStreamEvent) => void;
      source: 'subagent' | 'skill';
      /** Mirror child messages into the child session JSONL for background task inspection. */
      persistChildMessages?: boolean;
      /** Resume from persisted childSession history without duplicating the initial prompt. */
      resume?: boolean;
      additionalPrompt?: string;
    },
  ): Promise<{ content: string }> => {
    if (options.spawnDepth > MAX_SPAWN_DEPTH) {
      throw new SpawnDepthExceededError(options.spawnDepth);
    }
    const solverScope = solverScopeFor(childSession.id);
    const origin = solverScope ? solverOriginFor(childSession.parentId ?? '') : undefined;
    const agentDefinition = await loadAgentDefinition({
      projectPath: childSession.projectPath,
      role,
      extraRoots: externalSkillRoots,
    });
    if (!solverScope) {
      await syncChildSharedStoryContext(childSession, role);
    }
    const rawChildTools =
      isZeroToolIsolatedRole(role) || isStrictOneshotRole(role)
        ? []
        : agentDefinition?.allowedTools?.length
          ? (solverScope?.tools ?? registry.all()).filter((t) =>
              agentDefinition.allowedTools!.includes(t.id),
            )
          : [...(solverScope?.tools ?? registry.all())];
    const policyVisibleChildTools = filterToolsForPolicy({
      tools: rawChildTools,
      sessionMode: childSession.permissionMode ?? 'discussion',
      creationMode: childSession.creationMode,
      sessionRole: 'child',
      workflowId: role,
      ...(agentDefinition?.allowedTools?.length
        ? { explicitAgentAllowedTools: agentDefinition.allowedTools }
        : {}),
    });
    const childToolGuide = buildSpecialistRoleToolGuide({
      role,
      availableToolIds: policyVisibleChildTools.map((t) => t.id),
    });
    const includeSkills = shouldIncludeSkillsForChild({
      isZeroOrOneshot: isZeroToolIsolatedRole(role) || isStrictOneshotRole(role),
      effectiveAllowedToolIds: agentDefinition?.allowedTools?.length
        ? agentDefinition.allowedTools
        : undefined,
      policyVisibleToolIds: policyVisibleChildTools.map((t) => t.id),
      hasRegisteredCandidates: rawChildTools.length > 0,
    });
    const baseSystemPrompt = solverScope
      ? ''
      : await buildRuntimeSystemPrompt(childSession, externalSkillRoots, undefined, {
          includeSkills,
          excludeColdStartSkills: true,
          excludeMethodologySkills: true,
        });
    const baseWithAgent = agentDefinition?.systemPrompt
      ? `${agentDefinition.systemPrompt}\n\n---\n${baseSystemPrompt}`
      : baseSystemPrompt;
    const systemPrompt = childToolGuide
      ? baseWithAgent
        ? `${baseWithAgent}\n\n---\n${childToolGuide}`
        : childToolGuide
      : baseWithAgent;
    const roleHeader = agentDefinition
      ? `You are the **${role}** agent.${agentDefinition.description ? ` ${agentDefinition.description}` : ''}`
      : `You are acting as the **${role}** subagent. Complete the task focused, then return your final answer.`;
    const enrichedPrompt = `${roleHeader}\n\n${taskPrompt}`;
    // bg 路径（persistChildMessages）：初始 user prompt 先入 child 会话（native turn 的 baseMessages
    // 不经 onMessage，双写需显式落）；resume 续跑时跳过重复落盘初始 user 消息。
    const initialUserMessage: SessionMessage = {
      id: randomUUID(),
      role: 'user',
      content: enrichedPrompt,
      createdAt: Date.now(),
    };
    if (options.persistChildMessages && !options.resume) {
      addMessage(childSession.id, initialUserMessage);
    }
    let effectiveChildPrompt = enrichedPrompt;
    let effectiveChildRequestId = `child:${childSession.id}`;
    if (options.resume) {
      effectiveChildRequestId = `child:${childSession.id}:resume:${randomUUID().slice(0, 8)}`;
      const existingMessages = childSession.messages;
      const hasCommittedNativeEntries = existingMessages.some(
        (m) =>
          (m.role === 'assistant' || m.role === 'tool') &&
          m.kind !== 'aborted_partial' &&
          m.nativeEntryId !== undefined,
      );
      const lastPartial = [...existingMessages]
        .reverse()
        .find(
          (m) =>
            m.role === 'assistant' && m.kind === 'aborted_partial' && m.content.trim().length > 0,
        );
      const extraInstruction = options.additionalPrompt?.trim()
        ? `\n\n补充指令：${options.additionalPrompt.trim()}`
        : '';
      if (hasCommittedNativeEntries) {
        const partialBlock = lastPartial
          ? `\n\n<interrupted_partial_output>\n${lastPartial.content}\n</interrupted_partial_output>`
          : '';
        effectiveChildPrompt = `Continue from where you left off. Previous tool calls and intermediate progress in this session are preserved; finish the remaining steps without repeating completed work.${partialBlock}${extraInstruction}`;
      } else {
        const boundedTranscript = buildBoundedBgResumeTranscript(existingMessages);
        const historyBlock =
          boundedTranscript.length > 0
            ? `\n\n<resumed_child_session_history>\n以下是中断前该子会话已落盘的步骤与工具回执，请直接在此基础上继续完成剩余任务，切勿重复已完成步骤：\n${boundedTranscript}\n</resumed_child_session_history>`
            : '';
        effectiveChildPrompt = `${enrichedPrompt}${historyBlock}${extraInstruction}`;
      }
    }
    const childOnMessage = makeChildOnMessage(
      options.source,
      role,
      childSession.id,
      options.spawnDepth,
      options.emitChildEvent,
      options.persistChildMessages,
    );
    const childEmitDelta = makeChildOnDelta(
      options.source,
      role,
      childSession.id,
      options.spawnDepth,
      options.emitChildEvent,
    );
    // dogfood 第二轮 findings #3：native turn 启动前发一次 started 起点信号（派发→首批输出间的 UI 空窗）。
    emitChildStarted(
      options.source,
      role,
      childSession.id,
      options.spawnDepth,
      options.emitChildEvent,
    );

    const messages = await runNativeDialogueTurn({
      sessionId: childSession.id,
      session: childSession,
      ...(origin ? { origin } : {}),
      userContent: effectiveChildPrompt,
      requestId: effectiveChildRequestId,
      turnStartIndex: 0,
      systemPrompt,
      tools: rawChildTools,
      modelRef: solverScope?.modelRef,
      thinking: undefined,
      fallbacks: undefined,
      abort: options.abort,
      sendEvent: (event) => {
        // child 无 RuntimeStreamEvent 面：delta → ChildStreamEvent delta 变体；终帧/
        // 工具经 onLaneMessage（childOnMessage）；fallback/compaction 无 child 事件变体
        //（loop 车道同样不发）——留 logger 语义由宿主侧记账承担。
        if (event.type === 'delta') {
          childEmitDelta?.(event.data);
        }
      },
      onLaneMessage: solverScope
        ? (message) => addMessage(childSession.id, message)
        : (childOnMessage ??
          ((): void => {
            // 无 emit/双写通道（makeChildOnMessage 缩空）——loop 车道同语义：不落盘不发事件。
          })),
      emitChildEvent: options.emitChildEvent,
      lane: 'child',
      parentSessionId: childSession.parentId,
      role,
      spawnDepth: options.spawnDepth,
      enableQuestionChannel: false,
      maxRounds: isAdjudicatorRole(role) ? 1 : 30,
    });
    const content = messages
      .filter((m) => m.role === 'assistant')
      .map((m) => m.content)
      .filter((c) => c && c.trim().length > 0)
      .join('\n\n');
    return { content };
  };

  const runChildAgentWithExplicitSystem = async (
    childSession: SessionState,
    role: string,
    vars: Record<string, string>,
    options: {
      abort: AbortSignal;
      spawnDepth: number;
      emitChildEvent?: (event: ChildStreamEvent) => void;
      allowedTools?: string[];
      /** Per-spawn model override (`keyId::modelId` or `pool:<name>`). */
      modelOverride?: string;
      /** Optional scene usage tag carried on `model-selected` events. */
      sceneTag?: string;
      source: 'subagent' | 'skill';
      discussionClaim?: import('@closure/shared-contracts').PiNativeChildInput['discussionClaim'];
      operation?: NonNullable<import('@closure/shared-contracts').PiNativeChildInput['operation']>;
      toolCandidates?: readonly PiNativeToolSpec[];
      maxRounds?: number;
      onTerminal?: (terminal: ExplicitChildTerminal) => void;
      onModelSelected?: (modelRef: ModelRef) => void;
      researchTools?: ExplicitChildInvokeOptions['researchTools'];
      arcAudit?: import('@closure/shared-contracts').PiNativeArcAuditRequest;
      atlasSyncReview?: import('@closure/shared-contracts').PiNativeAtlasSyncReviewRequest;
      recoveredPromptSuffix?: string;
    },
  ): Promise<{ content: string }> => {
    if (options.spawnDepth > MAX_SPAWN_DEPTH) {
      throw new SpawnDepthExceededError(options.spawnDepth);
    }
    const solverScope = solverScopeFor(childSession.id);
    const origin = solverScope ? solverOriginFor(childSession.parentId ?? '') : undefined;
    if (origin && options.operation)
      throw new Error('native-enhanced-solver-descendant-operation-conflict');
    const { system: yamlSystem, userTemplate } = await loadAgentPrompt(role);
    const userPrompt = renderTemplate(userTemplate, vars);
    if (!solverScope) {
      await syncChildSharedStoryContext(childSession, role);
    }
    // yaml system 在前（子 agent 契约头：角色 + 工具限制 + 输出 JSON 约束），base runtime system
    // 在后（工具引导 + pinned context；仅在实际具备 skill 工具权限时注入 Available Skills）。
    // 当子代理因显式空白名单或当前讨论态策略导致实际可见工具为空/收窄时，按实际可见工具精确提示，
    // 防止 DeepSeek 等模型按照 yaml 模板强行去调未挂载的写工具而吐出裸 <｜DSML｜function_calls>。
    const activeConsult = currentChainConsultationContext();
    const isChainConsultationChild =
      options.operation?.role === CHAIN_RESEARCHER_ROLE ||
      options.operation?.role === CHAIN_COUNCIL_MEMBER_ROLE ||
      activeConsult?.activeConsultationRole === CHAIN_RESEARCHER_ROLE ||
      activeConsult?.activeConsultationRole === CHAIN_COUNCIL_MEMBER_ROLE;
    const isZeroOrOneshot = isZeroToolIsolatedRole(role) || isStrictOneshotRole(role);
    const isSpecialistLoopRole =
      !options.discussionClaim &&
      !isChainConsultationChild &&
      (M2_SPECIALIST_LOOP_ROLES as readonly string[]).includes(role);
    const frozenCandidateSet = options.toolCandidates
      ? new Set(options.toolCandidates.map((c) => c.id))
      : undefined;
    const effectiveAllowedToolIds = isZeroOrOneshot
      ? []
      : isSpecialistLoopRole
        ? Array.from(
            new Set([
              ...(options.allowedTools ?? []),
              ...M2_CORE_READONLY_TOOL_IDS.filter(
                (id) => !frozenCandidateSet || frozenCandidateSet.has(id),
              ),
            ]),
          )
        : options.allowedTools;
    const candidateTools =
      effectiveAllowedToolIds !== undefined
        ? (solverScope?.tools ?? registry.all()).filter((t) =>
            effectiveAllowedToolIds.includes(t.id),
          )
        : [...(solverScope?.tools ?? registry.all())];
    const effectiveChildMode =
      options.arcAudit || options.atlasSyncReview || isChainConsultationChild
        ? 'readonly'
        : options.discussionClaim || options.operation?.source === 'chapter-chain'
          ? 'discussion'
          : (childSession.permissionMode ?? 'discussion');
    const policyVisibleTools = filterToolsForPolicy({
      tools: candidateTools,
      sessionMode: effectiveChildMode,
      creationMode: childSession.creationMode,
      sessionRole: 'child',
      workflowId: isChainConsultationChild
        ? (options.operation?.role ?? activeConsult?.activeConsultationRole ?? 'chain-consultation')
        : (options.operation?.role ?? role),
    });
    const includeSkills = shouldIncludeSkillsForChild({
      isZeroOrOneshot,
      effectiveAllowedToolIds,
      policyVisibleToolIds: policyVisibleTools.map((t) => t.id),
      hasRegisteredCandidates: candidateTools.length > 0,
    });
    const baseSystemPrompt = solverScope
      ? ''
      : await buildRuntimeSystemPrompt(childSession, externalSkillRoots, undefined, {
          includeSkills,
          excludeColdStartSkills: true,
          excludeMethodologySkills: true,
        });
    const withheldToolIds = candidateTools
      .filter((t) => !policyVisibleTools.some((v) => v.id === t.id))
      .map((t) => t.id);
    const guideRole = isChainConsultationChild
      ? (options.operation?.role ?? activeConsult?.activeConsultationRole ?? role)
      : role;
    const specialistToolGuide = buildSpecialistRoleToolGuide({
      role: guideRole,
      availableToolIds: policyVisibleTools.map((t) => t.id),
    });
    const specialistGuideBlock = specialistToolGuide ? `\n\n---\n${specialistToolGuide}` : '';
    const isZeroVisibleYamlChild =
      Boolean(yamlSystem) && options.allowedTools !== undefined && policyVisibleTools.length === 0;
    const isScopedVisibleYamlChild =
      Boolean(yamlSystem) && options.allowedTools !== undefined && policyVisibleTools.length > 0;
    const systemPrompt = yamlSystem
      ? isZeroVisibleYamlChild
        ? `${yamlSystem}\n\n---\n当前子代理未挂载任何工具${withheldToolIds.length ? `（当前处于「${effectiveChildMode}」模式，写工具 [${withheldToolIds.join(', ')}] 暂不挂载）` : '（纯产出模式）'}。请忽略上方指令中「调用某工具输出」的动作要求，严禁尝试调用任何工具，严禁输出 \`<｜DSML｜\`、\`<|DSML|>\` 或 \`<function_calls>\` 等伪工具标记；请直接在回复正文中完整输出结构化草案内容！`
        : `${yamlSystem}\n\n---\n${baseSystemPrompt}${specialistGuideBlock}${isScopedVisibleYamlChild ? `\n\n注意：当前子代理仅挂载以下工具：[${policyVisibleTools.map((t) => t.id).join(', ')}]${withheldToolIds.length ? `；写工具 [${withheldToolIds.join(', ')}] 因当前处于「${effectiveChildMode}」模式暂未挂载，请勿调用它们，改为直接在最终回复正文中完整输出结构化草案` : ''}。严禁尝试调用未挂载的工具，严禁在正文中输出 \`<｜DSML｜\`、\`<|DSML|>\` 或 XML 伪工具调用标记。` : ''}`
      : specialistToolGuide
        ? baseSystemPrompt
          ? `${baseSystemPrompt}\n\n---\n${specialistToolGuide}`
          : specialistToolGuide
        : baseSystemPrompt;
    const roleHeader = `You are the **${role}** agent.`;
    const canInjectRecoveredReceipts =
      !solverScope &&
      Boolean(options.recoveredPromptSuffix?.trim()) &&
      !options.atlasSyncReview &&
      !options.arcAudit &&
      !options.discussionClaim &&
      !options.operation;
    const enrichedPrompt = canInjectRecoveredReceipts
      ? `${roleHeader}\n\n${userPrompt}\n\n${options.recoveredPromptSuffix!.trim()}`
      : `${roleHeader}\n\n${userPrompt}`;
    const overrideRef = solverScope
      ? solverScope.modelRef
      : options.modelOverride !== undefined
        ? resolveDispatchModelOverride(options.modelOverride)
        : undefined;
    if (overrideRef) options.onModelSelected?.(overrideRef);
    if (options.modelOverride !== undefined && overrideRef === undefined) {
      logger.warn(
        { role, modelOverride: options.modelOverride },
        'yaml dispatch modelOverride unresolvable (pool missing/empty or malformed ref) → falling back to slot routing',
      );
    }
    const cleanPerspective =
      role === 'council-member-agent' && typeof vars.perspective === 'string'
        ? vars.perspective
            .replace(/[\]:·\r\n]+/g, ' ')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 42)
        : '';
    const eventRole = cleanPerspective
      ? `${role}·${overrideRef?.modelId ?? 'default'}·${cleanPerspective}`
      : overrideRef !== undefined
        ? `${role}·${overrideRef.modelId}`
        : role;
    if (overrideRef !== undefined && options.emitChildEvent) {
      options.emitChildEvent({
        source: options.source,
        role: eventRole,
        sessionId: childSession.id,
        depth: options.spawnDepth,
        event: {
          type: 'model-selected',
          data: {
            keyId: overrideRef.keyId,
            modelId: overrideRef.modelId,
            ...(options.sceneTag !== undefined ? { sceneTag: options.sceneTag } : {}),
          },
        },
      });
    }
    // 同步重型子代理（dispatch_researcher / dispatch_story_planner / dispatch_episode_planner 等）：
    // 将工具回执与中间消息写入 childSession（内存 + jsonl，evict 前供 subagent.ts 在非取消报错时提取
    // 已完成工具回执摘要供同轮重试复用，避免 15 轮调研全白跑）。
    const childOnMessage = makeChildOnMessage(
      options.source,
      eventRole,
      childSession.id,
      options.spawnDepth,
      options.emitChildEvent,
      true,
    );
    const childEmitDelta = makeChildOnDelta(
      options.source,
      eventRole,
      childSession.id,
      options.spawnDepth,
      options.emitChildEvent,
    );
    // dogfood 第二轮 findings #3：native turn 启动前发一次 started 起点信号（yaml 契约派发族——
    // dispatch_story_planner / dispatch_episode_planner / dispatch_researcher 等全走本装配点）。
    emitChildStarted(
      options.source,
      eventRole,
      childSession.id,
      options.spawnDepth,
      options.emitChildEvent,
    );
    // YAML explicit-system child 正常安装走单 Pi Durable native 车道；
    // 不支持的原生请求明确拒绝，CLI 保持独立外部 bridge 入口。
    // child = 独立 native
    // conversation（D-FR-10 messages/model/tools/role/env/controller 分离）；assignment
    // 单次解析 const 捕获（mirror dialogue CR-003 单轮纪律——child 单 turn，per-call
    // 求值 ≡ 一次，显式化消除轮内漂移面；legacy 侧保持 per-call 求值不动）。taskType
    // 不上 wire——usage 由 native+gateway 按 host 侧记账，档位名可经 role →
    // YAML_AGENT_SLOT 单源再导。内部轮数估计不参与生成准入或终止。
    if (options.discussionClaim) {
      childSession.permissionMode = 'discussion';
      if (!overrideRef) throw new Error('workbench-discussion-model-unavailable');
    }
    const dispatchAssignment = solverScope ? undefined : resolveTaskModelForAgent(role);
    const dispatchFallbacks =
      overrideRef === undefined ? assignmentFallbackChain(dispatchAssignment) : undefined;
    const adjudicatorForced = isAdjudicatorRole(role);
    const effectiveWireMaxRounds = adjudicatorForced ? 1 : options.maxRounds;
    const readonlyConvergenceEligible =
      !adjudicatorForced &&
      isReadonlyConvergenceEligible({
        role,
        operationRole: options.operation?.role,
        isChainConsultationChild,
        hasDiscussionClaim: Boolean(options.discussionClaim),
        candidateTools,
        hasCustomResearchTools: Boolean(options.researchTools),
      });
    const convergenceBudget =
      effectiveWireMaxRounds ??
      (readonlyConvergenceEligible ? DEFAULT_READONLY_SUBAGENT_MAX_ROUNDS : undefined);
    const convergenceGuard =
      readonlyConvergenceEligible && convergenceBudget !== undefined && convergenceBudget >= 3
        ? createReadonlyConvergenceGuard({
            role,
            maxRounds: convergenceBudget,
            tools: candidateTools,
          })
        : undefined;
    const effectiveTools = convergenceGuard
      ? convergenceGuard.wrappedTools
      : candidateTools.map((tool) => {
          if (
            !options.researchTools ||
            (tool.id !== 'web_search' && tool.id !== 'web_fetch' && !researchToolPolicy(tool.id))
          )
            return tool;
          const toolId = tool.id as Parameters<
            NonNullable<ExplicitChildInvokeOptions['researchTools']>['beforeExecute']
          >[0];
          const hooks = options.researchTools;
          return {
            ...tool,
            async execute(params: unknown, ctx: ToolContext) {
              hooks.beforeExecute(toolId, ctx);
              const result = await tool.execute(params, ctx);
              const adjusted = hooks.onResult(toolId, result, ctx);
              return adjusted ?? result;
            },
          };
        });

    let terminal: ExplicitChildTerminal | undefined;
    let nativeMessages: SessionMessage[] = [];
    let caughtError: unknown;
    const canUseDirectNativeOneShot =
      isStrictOneshotRole(role) &&
      !options.operation &&
      !options.discussionClaim &&
      !options.arcAudit &&
      !options.atlasSyncReview &&
      !solverScope &&
      effectiveTools.length === 0 &&
      typeof nativeDialogue?.runNativeOneShot === 'function';
    const preferDirectNativeOneShot =
      canUseDirectNativeOneShot && (role === 'reader-audit' || role === 'reader-audit-agent');
    const runDirectOneShot = async (): Promise<void> => {
      const resolvedModelRef = overrideRef ??
        assignmentModelRef(dispatchAssignment) ?? {
          keyId: 'default',
          modelId: 'default',
        };
      const resolvedThinking =
        overrideRef === undefined ? assignmentThinkingControl(dispatchAssignment) : undefined;
      const mappedThinkingLevel = mapNativeThinkingLevel(resolvedThinking);
      const oneShotRes = await nativeDialogue!.runNativeOneShot!({
        projectPath: childSession.projectPath,
        source: role,
        invocationKey: childSession.id,
        attempt: 1,
        systemPrompt,
        userContent: enrichedPrompt,
        modelRef: resolvedModelRef,
        ...(mappedThinkingLevel !== undefined ? { thinkingLevel: mappedThinkingLevel } : {}),
        ...(dispatchFallbacks?.length ? { fallbacks: dispatchFallbacks } : {}),
        ...(childSession.parentId
          ? { origin: { sessionId: childSession.parentId, lane: 'dialogue' } }
          : {}),
        abort: options.abort,
        onModelSelected: (m) => options.onModelSelected?.(m),
        onFallback: (event) => {
          options.emitChildEvent?.({
            source: options.source,
            role: eventRole,
            sessionId: childSession.id,
            depth: options.spawnDepth,
            event: { type: 'model-fallback', data: event },
          });
        },
        onGenerationDelta: (d) => {
          childEmitDelta?.({ messageId: childSession.id, channel: d.type, delta: d.delta });
        },
      });
      const sanitizedContent = stripProtocolPlaceholderTags(oneShotRes.content);
      const oneShotTerminal: ExplicitChildTerminal = {
        status: 'completed',
        content: sanitizedContent,
        committedRounds: 1,
      };
      terminal = oneShotTerminal;
      options.onTerminal?.(oneShotTerminal);
      const assistantMsg: SessionMessage = {
        id: oneShotRes.nativeEntryId || randomUUID(),
        nativeEntryId: oneShotRes.nativeEntryId,
        role: 'assistant',
        content: sanitizedContent,
        createdAt: Date.now(),
        ...(oneShotRes.reasoning !== undefined ? { reasoning: oneShotRes.reasoning } : {}),
      };
      nativeMessages = [assistantMsg];
      (childOnMessage ?? (() => {}))(assistantMsg);
    };
    try {
      if (preferDirectNativeOneShot) {
        await runDirectOneShot();
      } else {
        try {
          nativeMessages = await runNativeDialogueTurn({
            sessionId: childSession.id,
            session: childSession,
            userContent: enrichedPrompt,
            ...(origin ? { origin } : {}),
            ...(options.operation ? { operation: options.operation } : {}),
            ...(options.discussionClaim ? { discussionClaim: options.discussionClaim } : {}),
            ...(options.toolCandidates === undefined
              ? {}
              : { toolCandidates: options.toolCandidates }),
            requestId: `child:${childSession.id}`,
            turnStartIndex: 0,
            systemPrompt,
            tools: effectiveTools,
            modelRef: overrideRef ?? assignmentModelRef(dispatchAssignment),
            thinking:
              overrideRef === undefined ? assignmentThinkingControl(dispatchAssignment) : undefined,
            fallbacks: dispatchFallbacks?.length ? dispatchFallbacks : undefined,
            abort: options.abort,
            sendEvent: (event) => {
              if (event.type === 'delta') {
                childEmitDelta?.(event.data);
                return;
              }
              // legacy explicitSystem 独有：模型切换经 child 通道冒泡（onFallback → child
              // model-fallback 事件；plain runChildAgent 两车道都不发——各自语义保持）。
              if (event.type === 'model-fallback') {
                options.emitChildEvent?.({
                  source: options.source,
                  role: eventRole,
                  sessionId: childSession.id,
                  depth: options.spawnDepth,
                  event: { type: 'model-fallback', data: event.data },
                });
              }
            },
            onLaneMessage: solverScope
              ? (message) => addMessage(childSession.id, message)
              : (childOnMessage ?? (() => {})),
            emitChildEvent: options.emitChildEvent,
            lane: 'child',
            parentSessionId: childSession.parentId,
            role,
            spawnDepth: options.spawnDepth,
            enableQuestionChannel: false,
            ...(effectiveWireMaxRounds === undefined ? {} : { maxRounds: effectiveWireMaxRounds }),
            onChildTerminal: (value) => {
              terminal = value;
              options.onTerminal?.(value);
            },
            ...(options.arcAudit ? { arcAudit: options.arcAudit } : {}),
            ...(options.atlasSyncReview ? { atlasSyncReview: options.atlasSyncReview } : {}),
          });
        } catch (childErr) {
          const msg = childErr instanceof Error ? childErr.message : String(childErr);
          if (canUseDirectNativeOneShot && msg.includes('native-child-oneshot-role-required')) {
            await runDirectOneShot();
          } else {
            throw childErr;
          }
        }
      }
    } catch (error) {
      if (isNonRecoverableControlError(error, options.abort)) throw error;
      caughtError = error;
    }

    let nativeContent =
      terminal?.content ??
      [...nativeMessages].reverse().find((message) => message.role === 'assistant')?.content ??
      '';
    const collectedEvidence = convergenceGuard?.getEvidence() ?? [];
    if (
      convergenceGuard &&
      convergenceBudget !== undefined &&
      !nativeContent.trim() &&
      collectedEvidence.length > 0 &&
      isReadonlyRoundLimitFailure(terminal, caughtError)
    ) {
      nativeContent = buildReadonlyEvidenceFallback(role, collectedEvidence, convergenceBudget);
      const fallbackTerminal: ExplicitChildTerminal = {
        status: 'completed',
        content: nativeContent,
        committedRounds: terminal?.committedRounds ?? convergenceGuard.getObservedRounds(),
      };
      terminal = fallbackTerminal;
      options.onTerminal?.(fallbackTerminal);
      logger.warn(
        {
          role,
          sessionId: childSession.id,
          maxRounds: convergenceBudget,
          evidenceCount: collectedEvidence.length,
        },
        'readonly subagent hit round limit → synthesized grounded empirical evidence fallback',
      );
      caughtError = undefined;
    }
    if (caughtError !== undefined) {
      throw caughtError;
    }
    return {
      content: nativeContent,
      ...(overrideRef ? { resolvedModelRef: overrideRef } : {}),
    };
  };

  const methods: Pick<
    WorkflowRuntime,
    | 'dispatchSubagent'
    | 'runSubagent'
    | 'runSubagentBackground'
    | 'resumeBgTask'
    | 'runResearchReport'
    | 'runAgentWithExplicitSystem'
    | 'notifyLeaderChainCompleted'
    | 'notifyLeaderEvent'
  > = {
    async dispatchSubagent(input) {
      return ensureSubagents().dispatch(input);
    },

    async runSubagent(parentSessionId, role, prompt, options) {
      const abort = options?.abort ?? new AbortController().signal;
      const spawnDepth = (options?.spawnDepth ?? 0) + 1;
      const emitChildEvent = options?.emitChildEvent;
      const dispatched = await runtime.dispatchSubagent({
        parentSessionId,
        role,
        prompt,
        complete: async ({ session: childSession, prompt: taskPrompt, role: childRole }) => {
          return runChildAgent(childSession, childRole, taskPrompt, {
            abort,
            spawnDepth,
            emitChildEvent,
            source: 'subagent',
          });
        },
      });
      return { content: dispatched.result.content };
    },

    runSubagentBackground(parentSessionId, role, prompt, options) {
      const parentSession = getSession(parentSessionId);
      if (!parentSession) {
        throw new Error(`session "${parentSessionId}" not found`);
      }
      const spawnDepth = (options?.spawnDepth ?? 0) + 1;
      const notify: BgNotifyChannel = options?.notify ?? 'toast';
      const projectPath = parentSession.projectPath;
      return getBgTaskRegistry().dispatchBg({
        parentSessionId,
        projectPath,
        role,
        prompt,
        notify,
        start: ({ signal }) => {
          const handle = ensureSubagents().dispatchBackground({
            parentSessionId,
            role,
            prompt,
            signal,
            complete: async ({
              session: childSession,
              prompt: taskPrompt,
              role: childRole,
              signal: runSignal,
            }) => {
              return runChildAgent(childSession, childRole, taskPrompt, {
                // runSignal = runState.beginRun 返回信号（store 链）——agent:abort-run(childSid) 与
                // registry.cancel（外部链）两条路都经它停 child native turn（subagent.ts 🔑 注释）。
                abort: runSignal,
                spawnDepth,
                // 🔑 事件不接 leader turn 的 emitChildEvent（turn 可能已收尾）——接 onRuntimeEvent
                // 运行时级广播泵（design §5），载荷带自身 child sid（shell agentIpc 补 projectPath）。
                emitChildEvent: (event) =>
                  runtimeEventPump?.(childSession.id, { type: 'child', data: event }),
                persistChildMessages: true,
                source: 'subagent',
              });
            },
          });
          return { childSessionId: handle.childSessionId, outcome: handle.outcome };
        },
        onSettled: async ({ taskId, childSessionId, outcome }) => {
          const info: BgCompletedEventInfo = {
            taskId,
            role,
            childSessionId,
            digest: prompt.slice(0, 120),
            ...(outcome.status === 'failed' && outcome.error ? { error: outcome.error } : {}),
          };
          const rec = getBgTaskRegistry().get(taskId);
          const settledParentSessionId = rec?.parentSessionId ?? parentSessionId;
          const settledProjectPath = rec?.projectPath ?? projectPath;
          const startedAt = rec?.startedAt ?? Date.now();
          runtimeEventPump?.(settledParentSessionId, {
            type: 'bg-update',
            data: { ...info, status: outcome.status, notify, startedAt },
          });
          let handledByIncident = false;
          if (outcome.status === 'failed') {
            handledByIncident = reportBgFailedIncident({
              projectPath: settledProjectPath,
              parentSessionId: settledParentSessionId,
              taskId,
              role,
              error: outcome.error ?? '后台子代理执行失败',
              notify,
              autoResumeCount: rec?.autoResumeCount ?? 0,
            });
          }
          if (
            notify === 'wake' &&
            !handledByIncident &&
            (outcome.status === 'completed' || outcome.status === 'failed')
          ) {
            await runtime
              .notifyLeaderEvent(settledParentSessionId, {
                kind: 'bg_completed_event',
                userContent: renderBgCompletedEventMessage(info),
                dedupeKey: taskId,
                projectPath: settledProjectPath,
                bgInfo: info,
                logMeta: { taskId, role, projectPath: settledProjectPath },
              })
              .catch((err: unknown) => {
                logger.warn(
                  {
                    sessionId: settledParentSessionId,
                    taskId,
                    err: err instanceof Error ? err.message : String(err),
                  },
                  'bg wake notify failed (defensive)',
                );
                throw err;
              });
          }
        },
      });
    },

    async resumeBgTask(taskId, opts) {
      const registryRef = getBgTaskRegistry();
      if (opts?.projectPath) registryRef.hydrateProject(opts.projectPath);
      const existing = registryRef.get(taskId);
      if (!existing) {
        return { ok: false, code: 'not-found', error: `后台任务不存在（taskId: ${taskId}）` };
      }
      if (
        opts?.initiatedBy === 'leader' &&
        (opts as { autoResume?: boolean } | undefined)?.autoResume === true &&
        (existing.autoResumeCount ?? 0) >= MAX_AUTO_RESUME_ATTEMPTS
      ) {
        return {
          ok: false,
          code: 'auto-resume-limit',
          error: `后台任务自动恢复次数已达熔断上限（${existing.autoResumeCount ?? 0}/${MAX_AUTO_RESUME_ATTEMPTS}），请由作者手动检查或恢复`,
          task: existing,
        };
      }
      const childSession =
        getSession(existing.childSessionId) ??
        loadSession(existing.childSessionId, existing.projectPath);
      if (!childSession) {
        return {
          ok: false,
          code: 'session-missing',
          error: `后台任务对应的子会话记录不存在或无法读取（childSessionId: ${existing.childSessionId}）`,
          task: existing,
        };
      }
      const effectiveParentSessionId = opts?.newParentSessionId?.trim() || existing.parentSessionId;
      const parentSession =
        getSession(effectiveParentSessionId) ??
        loadSession(effectiveParentSessionId, existing.projectPath);
      const spawnDepth = 1;
      const notify: BgNotifyChannel = existing.notify ?? 'toast';

      const resumeResult = registryRef.resumeBg({
        taskId,
        projectPath: existing.projectPath,
        initiatedBy: opts?.initiatedBy ?? 'author',
        newParentSessionId: effectiveParentSessionId,
        start: ({ record, signal }) => {
          notifiedBgTaskIds.delete(taskId);
          const handle = ensureSubagents().resumeBackground({
            childSession,
            parentSession,
            role: record.role,
            prompt: record.prompt ?? record.promptDigest,
            signal,
            complete: async ({
              session: resumedChild,
              prompt: taskPrompt,
              role: childRole,
              signal: runSignal,
            }) => {
              return runChildAgent(resumedChild, childRole, taskPrompt, {
                abort: runSignal,
                spawnDepth,
                emitChildEvent: (event) =>
                  runtimeEventPump?.(resumedChild.id, { type: 'child', data: event }),
                persistChildMessages: true,
                resume: true,
                additionalPrompt: opts?.additionalPrompt,
                source: 'subagent',
              });
            },
          });
          return { childSessionId: handle.childSessionId, outcome: handle.outcome };
        },
        onSettled: async ({ taskId: settledTaskId, childSessionId, outcome }) => {
          const currentRecord = registryRef.get(settledTaskId);
          const settledParentSessionId = currentRecord?.parentSessionId ?? effectiveParentSessionId;
          const settledProjectPath = currentRecord?.projectPath ?? existing.projectPath;
          const digest = (currentRecord?.prompt ?? existing.prompt ?? existing.promptDigest).slice(
            0,
            120,
          );
          const info: BgCompletedEventInfo = {
            taskId: settledTaskId,
            role: existing.role,
            childSessionId,
            digest,
            ...(outcome.status === 'failed' && outcome.error ? { error: outcome.error } : {}),
          };
          const startedAt = currentRecord?.startedAt ?? existing.startedAt ?? Date.now();
          runtimeEventPump?.(settledParentSessionId, {
            type: 'bg-update',
            data: { ...info, status: outcome.status, notify, startedAt },
          });
          let handledByIncident = false;
          if (outcome.status === 'failed') {
            handledByIncident = reportBgFailedIncident({
              projectPath: settledProjectPath,
              parentSessionId: settledParentSessionId,
              taskId: settledTaskId,
              role: existing.role,
              error: outcome.error ?? '后台子代理续跑失败',
              notify,
              autoResumeCount: currentRecord?.autoResumeCount ?? existing.autoResumeCount ?? 0,
            });
          }
          if (
            notify === 'wake' &&
            !handledByIncident &&
            (outcome.status === 'completed' || outcome.status === 'failed')
          ) {
            await runtime
              .notifyLeaderEvent(settledParentSessionId, {
                kind: 'bg_completed_event',
                userContent: renderBgCompletedEventMessage(info),
                dedupeKey: settledTaskId,
                projectPath: settledProjectPath,
                bgInfo: info,
                logMeta: {
                  taskId: settledTaskId,
                  role: existing.role,
                  resumed: true,
                  projectPath: settledProjectPath,
                },
              })
              .catch((err: unknown) => {
                logger.warn(
                  {
                    sessionId: settledParentSessionId,
                    taskId: settledTaskId,
                    err: err instanceof Error ? err.message : String(err),
                  },
                  'bg wake notify after resume failed (defensive)',
                );
                throw err;
              });
          }
        },
      });
      if (resumeResult.ok && effectiveParentSessionId !== childSession.parentId) {
        childSession.parentId = effectiveParentSessionId;
        persistSession(childSession);
      }
      return resumeResult;
    },

    async runResearchReport(original, runNormal, options) {
      if (!nativeDialogue?.runNativeEnhancedResearchReport) return undefined;
      const dispatch = researchReportDispatch.getStore();
      if (!dispatch || dispatch.original !== original || dispatch.owner.abort !== options.abort)
        throw new Error('native-research-report-live-dispatch-required');
      dispatch.owner.assertCurrent();
      return nativeDialogue.runNativeEnhancedResearchReport(
        {
          operation: dispatch.owner.operation,
          toolOccurrence: dispatch.owner.toolOccurrence,
          abort: options.abort,
        },
        createResearchReportRunner(dispatch.owner, dispatch.tools, runNormal),
      );
    },
    async runAgentWithExplicitSystem(parentSessionId, role, vars, options) {
      const solverScope = solverScopeFor(parentSessionId);
      if (solverScope) solverOriginFor(parentSessionId);
      const report = researchReportAttempt.getStore();
      const reportRole: ResearchReportRole | undefined =
        role === SEARCH_BOOST_ROLES.searcher || role === SEARCH_BOOST_ROLES.summarizer
          ? role
          : undefined;
      const reportMember =
        report && reportRole && report.owner.sessionId === parentSessionId ? report : undefined;
      if (reportMember) {
        reportMember.owner.assertCurrent();
        if (!reportMember.active || solverScope || options?.researchDispatch)
          throw new Error('native-research-report-member-scope-mismatch');
      }
      if (
        options?.researchDispatch &&
        (role !== RESEARCHER_ROLE ||
          !options.researchDispatch.original.sessionId ||
          !options.researchDispatch.original.originalRequestId ||
          options.researchDispatch.original.toolOccurrence?.toolName !== 'dispatch_researcher')
      )
        throw new Error('native-research-dispatch-original-required');
      if ((role === 'atlas-sync-review-agent') !== !!options?.atlasSyncReview)
        throw new Error('atlas-sync-review-exact-original-required');
      const hasDiscussionMember = Boolean(options?.discussionMember);
      const hasChainConsultMember = Boolean(options?.chainConsultationMember);
      if (hasDiscussionMember && hasChainConsultMember) {
        throw new Error('workbench-discussion-exact-plan-required');
      }
      const isAllowedCouncilMember =
        hasDiscussionMember ||
        (hasChainConsultMember && currentChainConsultationContext() !== undefined);
      if ((role === 'council-member-agent') !== isAllowedCouncilMember) {
        throw new Error('workbench-discussion-exact-plan-required');
      }
      const abort = options?.abort ?? new AbortController().signal;
      let terminal: ExplicitChildTerminal | undefined;
      const execution: ExplicitChildExecution = {};
      try {
        throwIfAborted(abort);
        if (
          options?.maxRounds !== undefined &&
          (!Number.isInteger(options.maxRounds) || options.maxRounds <= 0)
        ) {
          throw new Error('maxRounds must be a positive finite integer');
        }
        const spawnDepth = (options?.spawnDepth ?? 0) + 1;
        const emitChildEvent = options?.emitChildEvent;
        const allowedTools = options?.allowedTools;
        const modelOverride = options?.modelOverride;
        const sceneTag = options?.sceneTag;
        const retryKeySalt = buildExplicitChildRetryKeySalt({
          role,
          vars,
          allowedTools,
          modelOverride,
          sceneTag,
          discussionMemberId: options?.discussionMember?.memberId,
          discussionPlanId: options?.discussionMember?.plan.id,
          researchRequestId: options?.researchDispatch?.original.originalRequestId,
        });
        const dispatched = await runtime.dispatchSubagent({
          parentSessionId,
          role,
          prompt: '',
          retryKeySalt,
          complete: async ({
            session: childSession,
            prompt: dispatchedPrompt,
            role: childRole,
          }) => {
            let discussionClaim: import('@closure/shared-contracts').PiNativeChildInput['discussionClaim'];
            let discussionVars = vars;
            let discussionModel = modelOverride;
            let discussionTools = allowedTools;
            if (!options?.discussionMember) {
              execution.childSessionId = childSession.id;
              execution.childRequestId = `child:${childSession.id}`;
            }
            if (options?.discussionMember) {
              const member = options.discussionMember;
              const original = member.original;
              if (
                original.sessionId !== parentSessionId ||
                !original.toolOccurrence ||
                original.toolOccurrence.toolName !== 'dispatch_council_member' ||
                member.plan.sessionId !== parentSessionId
              )
                throw new Error('workbench-discussion-original-required');
              const ports = await requireNativeDialogue(childSession.projectPath, []);
              if (!ports.claimNativeDiscussionMember || !ports.readNativeDiscussionPlan)
                throw new Error('workbench-discussion-port-unavailable');
              const plan = await ports.readNativeDiscussionPlan({
                projectPath: childSession.projectPath,
                sessionId: parentSessionId,
                id: member.plan.id,
              });
              const selected = plan.members.find((item) => item.id === member.memberId);
              if (!selected) throw new Error('workbench-discussion-member-unavailable');
              discussionClaim = await ports.claimNativeDiscussionMember({
                operation: {
                  projectPath: childSession.projectPath,
                  sessionId: parentSessionId,
                  originalRequestId: original.originalRequestId,
                },
                toolOccurrence: original.toolOccurrence,
                params: { plan: member.plan, memberId: member.memberId },
                childSessionId: childSession.id,
                childRequestId: `child:${childSession.id}`,
              });
              execution.childSessionId = childSession.id;
              execution.childRequestId = `child:${childSession.id}`;
              execution.perspective = selected.perspective;
              execution.resolvedModelRef = { ...selected.modelRef };
              discussionVars = {
                topic: plan.topic,
                perspective: selected.perspective,
                instruction: `目标：${plan.objective}\n方法：${plan.method}\n${selected.instruction}`,
                round: '1',
                othersOutput: '第一轮；没有其他成员输出。',
              };
              discussionModel = `${selected.modelRef.keyId}::${selected.modelRef.modelId}`;
              // Host snapshots are injected by the native owner. Mirror its usable
              // readonly face here so unavailable chapter tools cannot resurface.
              const effectiveAllowed = allowedTools
                ? Array.from(new Set([...allowedTools, ...resolveCouncilMemberAllowedTools()]))
                : undefined;
              discussionTools = [...(plan.readTools ?? resolveCouncilMemberAllowedTools())].filter(
                (id) => !effectiveAllowed || effectiveAllowed.includes(id),
              );
            }
            const chapterOperation = chapterOperations.get(parentSessionId);
            const activeConsult = currentChainConsultationContext();
            const consultationOperationRole =
              activeConsult?.activeConsultationRole === CHAIN_RESEARCHER_ROLE &&
              childRole === RESEARCHER_ROLE
                ? CHAIN_RESEARCHER_ROLE
                : activeConsult?.activeConsultationRole === CHAIN_COUNCIL_MEMBER_ROLE &&
                    childRole === COUNCIL_MEMBER_ROLE
                  ? CHAIN_COUNCIL_MEMBER_ROLE
                  : undefined;
            const operationRole =
              consultationOperationRole ??
              (isAdjudicatorRole(childRole)
                ? 'adjudicator-agent'
                : childRole === 'director-agent'
                  ? 'director'
                  : childRole === 'revision-optimizer-agent'
                    ? 'dispatch'
                    : childRole === 'arc-audit-agent'
                      ? 'review-judge'
                      : childRole === 'ripple-diagnosis-agent'
                        ? 'ripple-diagnosis-agent'
                        : childRole === 'world-amender-agent'
                          ? 'world-amender-agent'
                          : undefined);
            let operation:
              | NonNullable<import('@closure/shared-contracts').PiNativeChildInput['operation']>
              | undefined;
            let atlasSyncRequest:
              | import('@closure/shared-contracts').PiNativeAtlasSyncReviewRequest
              | undefined;
            if (reportMember && reportRole) {
              reportMember.owner.assertCurrent();
              if (!reportMember.active || childRole !== reportRole)
                throw new Error('native-research-report-member-scope-mismatch');
              operation = {
                ref: reportMember.owner.operation,
                role: reportRole,
                source: 'research-report-member',
                invocationKey: `${reportMember.owner.toolOccurrence.callId}:${childSession.id}`,
                attempt: ++reportMember.owner.memberAttempts[reportRole],
                localRoot: true,
                toolOccurrence: reportMember.owner.toolOccurrence,
                enhancedAttempt: reportMember.attempts[reportRole],
                onOperationBound(actual) {
                  reportMember.owner.assertCurrent();
                  if (!reportMember.active)
                    throw new Error('native-research-report-member-scope-mismatch');
                  reportMember.lastOperation = Object.freeze({ ...actual });
                },
              };
            } else if (options?.researchDispatch && !solverScope) {
              const original = options.researchDispatch.original;
              const occurrence = original.toolOccurrence;
              if (!original.sessionId || !occurrence || childRole !== RESEARCHER_ROLE)
                throw new Error('native-research-dispatch-original-required');
              operation = {
                ref: {
                  projectPath: childSession.projectPath,
                  sessionId: original.sessionId,
                  originalRequestId: original.originalRequestId,
                },
                role: RESEARCHER_ROLE,
                source: 'research-dispatch',
                invocationKey: occurrence.callId,
                attempt: 1,
                localRoot: true,
                toolOccurrence: occurrence,
              };
            } else if (options?.atlasSyncReview) {
              const request = options.atlasSyncReview,
                original = request.original;
              if (
                childRole !== 'atlas-sync-review-agent' ||
                original.sessionId !== parentSessionId ||
                original.toolOccurrence?.toolName !== 'atlas_sync_review'
              )
                throw new Error('atlas-sync-native-review-original-required');
              const ports = await requireNativeDialogue(childSession.projectPath, []);
              const prepared = await ports.prepareNativeAtlasSyncReviewChild({
                operation: {
                  projectPath: childSession.projectPath,
                  sessionId: original.sessionId,
                  originalRequestId: original.originalRequestId,
                },
                toolOccurrence: original.toolOccurrence,
                selection: request.selection,
                childSessionId: childSession.id,
                childRequestId: `child:${childSession.id}`,
                signal: abort,
              });
              operation = prepared.operation;
              atlasSyncRequest = prepared.request;
              discussionVars = prepared.promptVars;
            } else
              operation =
                chapterOperation && operationRole
                  ? await chapterOperation.dispatchedChild(operationRole, childSession.id)
                  : undefined;
            let toolCandidates: readonly PiNativeToolSpec[] | undefined;
            if (operation) {
              const ports = await requireNativeDialogue(childSession.projectPath, []);
              if (!ports.readNativeOperationRoleToolCandidates)
                throw new Error('native-child-role-candidates-unavailable');
              toolCandidates = await ports.readNativeOperationRoleToolCandidates({
                operation: operation.ref,
                role: operation.role,
                ...(operation.toolOccurrence === undefined
                  ? {}
                  : { toolOccurrence: operation.toolOccurrence }),
              });
              if (reportMember || options?.researchDispatch) {
                const capturedIds = new Set(toolCandidates.map((tool) => tool.id));
                discussionTools = (
                  allowedTools ?? (reportMember ? [] : [...RESEARCHER_ALLOWED_TOOLS])
                ).filter((id) => capturedIds.has(id));
              } else if (
                operationRole === CHAIN_RESEARCHER_ROLE ||
                operationRole === CHAIN_COUNCIL_MEMBER_ROLE
              ) {
                const capturedIds = new Set(toolCandidates.map((tool) => tool.id));
                const baseAllowed =
                  operationRole === CHAIN_RESEARCHER_ROLE
                    ? CHAIN_RESEARCHER_ALLOWED_TOOLS
                    : CHAIN_COUNCIL_MEMBER_ALLOWED_TOOLS;
                discussionTools = sanitizeConsultationChildTools(
                  (allowedTools ?? baseAllowed).filter((id) => capturedIds.has(id)),
                );
              }
            }
            const adjudicatorChild = isAdjudicatorRole(childRole);
            const effectiveChildAllowedTools = adjudicatorChild ? [] : discussionTools;
            const effectiveChildMaxRounds = adjudicatorChild ? 1 : options?.maxRounds;
            return runChildAgentWithExplicitSystem(childSession, childRole, discussionVars, {
              abort,
              spawnDepth,
              ...(emitChildEvent ? { emitChildEvent } : {}),
              ...(effectiveChildAllowedTools ? { allowedTools: effectiveChildAllowedTools } : {}),
              ...(discussionModel !== undefined ? { modelOverride: discussionModel } : {}),
              ...(discussionClaim ? { discussionClaim } : {}),
              ...(sceneTag !== undefined ? { sceneTag } : {}),
              ...(effectiveChildMaxRounds === undefined
                ? {}
                : { maxRounds: effectiveChildMaxRounds }),
              ...(options?.researchTools === undefined
                ? {}
                : { researchTools: options.researchTools }),
              ...(options?.arcAudit ? { arcAudit: options.arcAudit } : {}),
              ...(atlasSyncRequest ? { atlasSyncReview: atlasSyncRequest } : {}),
              onTerminal: (value) => {
                terminal = value;
              },
              onModelSelected: (modelRef) => {
                execution.resolvedModelRef = modelRef;
              },
              source: 'subagent',
              ...(dispatchedPrompt.trim().length > 0
                ? { recoveredPromptSuffix: dispatchedPrompt }
                : {}),
              ...(operation ? { operation } : {}),
              ...(toolCandidates === undefined ? {} : { toolCandidates }),
            });
          },
        });
        return {
          content: dispatched.result.content,
          ...execution,
          ...(terminal === undefined ? {} : { terminal }),
          ...(terminal?.nativeArcLocator ? { nativeArcLocator: terminal.nativeArcLocator } : {}),
          ...(terminal?.nativeAtlasSyncReviewLocator
            ? { nativeAtlasSyncReviewLocator: terminal.nativeAtlasSyncReviewLocator }
            : {}),
        };
      } catch (error) {
        terminal ??= {
          status: abort.aborted || isAbortError(error) ? 'aborted' : 'error',
          content: '',
          committedRounds: 0,
          error: error instanceof Error ? error.message : String(error),
        };
        throw error;
      } finally {
        if (terminal && options?.onTerminal) {
          try {
            options.onTerminal({ ...terminal }, { ...execution });
          } catch (error) {
            logger.warn(
              { err: error instanceof Error ? error.message : String(error) },
              'explicit child terminal observer failed',
            );
          }
        }
      }
    },

    async notifyLeaderChainCompleted(
      sessionId: string,
      payload: ChainCompletedEventPayload,
    ): Promise<boolean> {
      const effectiveProjectPath =
        payload.projectPath?.trim() || getSession(sessionId)?.projectPath;
      return runtime.notifyLeaderEvent(sessionId, {
        kind: 'chain_completed_event',
        userContent: renderChainCompletedEventMessage(payload),
        dedupeKey: payload.runId,
        ...(effectiveProjectPath ? { projectPath: effectiveProjectPath } : {}),
        logMeta: {
          runId: payload.runId,
          route: payload.routeDecision,
          persisted: payload.chapterPersisted === true,
          ...(effectiveProjectPath ? { projectPath: effectiveProjectPath } : {}),
        },
      });
    },

    async notifyLeaderEvent(targetSessionId, input) {
      return dispatchLeaderWakeupEvent(targetSessionId, input, {
        resolveOrLoadSessionForWakeup: options.resolveOrLoadSessionForWakeup,
        notifiedChainRunIds,
        notifiedBgTaskIds,
        isSessionRunning: (sid, s) =>
          s.status === 'running' || runState.getSnapshot(sid)?.status === 'running',
        emitMilestone: (sid, milestone) => {
          runtimeEventPump?.(sid, { type: 'inquiry_milestone', data: milestone });
        },
        enqueueBgWake,
        scheduleBgWakeFlush,
        runLeaderEventTurnDetailed,
        buildMilestoneDedupeKey: (milestone) =>
          buildLeaderMilestoneDedupeKey({
            runId: milestone.runId,
            eventKind: milestone.eventKind,
            nodeId: milestone.nodeId,
            revision: milestone.revision,
          }),
      });
    },
  };

  return {
    rememberSweptPendingQuestions,
    takeSweptPendingQuestion,
    landFallbackQuestionAnswer,
    scheduleBgWakeFlush,
    runChildAgent,
    runChildAgentWithExplicitSystem,
    methods,
  };
}

export type ChildAndBgRuntime = ReturnType<typeof createChildAndBgRuntime>;
