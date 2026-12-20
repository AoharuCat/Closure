import { ATLAS_READ_TOOL_IDS } from '../../tool/atlas-tools';
import { RESEARCHER_ALLOWED_TOOLS, RESEARCHER_ROLE } from '../../tool/dispatch-researcher';
import { SEARCH_BOOST_ROLES, SEARCH_BOOST_TOOLS } from '../../tool/searchBoostParallel';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import {
  getSession,
  addMessage,
  updateStatus,
  truncateSessionFromMessage,
  isNativeEphemeralSession,
} from '../../agent/session';
import { overwriteMessagesFile } from '../../agent/persistence';
import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import {
  ACTIVE_SKILL_AUTO_PINNED_TOOL_IDS,
  METHODOLOGY_AUTO_PINNED_TOOL_IDS,
  clearActiveSkill,
  isRealUserTurnBoundary,
  readLatestActiveSkillMetadata,
  resolveActiveSkillLayers,
} from '../activeSkillState';
import { M2_CORE_READONLY_TOOL_IDS } from '../../agent/agentDefinitions';
import { registry } from '../../tool/registry';
import { buildSkillCatalog } from '../../skill/catalog';
import type { SkillCatalog } from '../../skill/catalog';
import { logger } from '../../logger';
import {
  UNIFIED_RETRIEVAL_TOOL_IDS,
  stripProtocolPlaceholderTags,
} from '@closure/shared-contracts';
import type {
  PiNativeToolSpec,
  PiNativeTurnTiming,
  PiNativeUsage,
  WorkbenchAuthority,
} from '@closure/shared-contracts';
import { recoveredAuthorQuestionRequestId } from '@closure/shared-contracts';
import { filterToolsForPolicy, isChainConsultationTool, stricterMode } from '../toolPolicy';
import { stampBatchOnMessage } from '../../tool/batch-state';
import {
  expandDeferredToolsForSession,
  inferAutoExpandedDisclosureTools,
  rehydrateExpandedToolsFromSession,
} from '../../tool/progressiveDisclosure';
import {
  buildGatewayProgressiveToolSurface,
  resolveGatewayProgressiveTools,
} from '../../gateway/dispatch';
import {
  assignmentContextWindowTokens,
  assignmentFallbackChain,
  assignmentModelRef,
  assignmentThinkingControl,
  resolveTaskModel,
} from '../taskModelRouting';
import {
  buildSlashIntentAugmentation,
  parseDeepInquirySlashIntent,
} from '../../inquiry/proposalDetector';
import {
  type ChainStreamEvent,
  type ChildStreamEvent,
  type SessionMessage,
  type ToolDefinition,
} from '../../types';
import {
  METHODOLOGY_QUESTION_NUDGE_MESSAGE,
  shouldNudgeMethodologyFirstQuestion,
} from '../methodologyDiscipline';
import {
  assembleNativeUserContent,
  extractLeadingSteeringPrefix,
  isAbortError,
  parseSkillInvocation,
  persistSession,
  resolveChildAncestorGate,
  resolveTurnStartIndex,
  throwIfAborted,
} from './eventsAndGuards';
import { readProjectYamlOnce } from './leaderContextLoaders';
import {
  createSkillPreloadMessages,
  createUserMessage,
  renderAttachmentsIntoContent,
} from './messagesAndAttachments';
import {
  appendSessionStateNote,
  clearInjectedRuntimeIncidentIds,
  deriveDialogueSettingOptions,
  getRuntimeIncidentAgentHooks,
  judgmentServable,
  resolveJudgeModelRefForGate,
  syncDialogueSettingPrefix,
  takeInjectedRuntimeIncidentIds,
} from './sessionStateNote';
import {
  extractWrittenChapterCount,
  inferColdStartAutoExpandedTools,
  isProjectInColdStartPhase,
  resolveWorkingStylePreset,
} from './coldStartRouting';
import { prepareSessionContextWithCompaction } from './skillAndCompactionRuntime';
import { buildMainRunConfig } from './systemPrompt';
import { resetAwaitingAuthorWakeGate } from './leaderWakeupQueue';
import type { ChildAndBgRuntime } from './childAndBgRuntime';
import type { NativeDialogueBridge } from './nativeDialogueBridge';
import { preserveStructuredAdmissionError, readStructuredErrorCode } from './admissionError';
import {
  VerifiedWorkbenchAuthorityAbsentError,
  type WorkflowRuntime,
  type WorkflowRuntimeContext,
} from './types';

/** Two-stage progressive tool disclosure resolver for leader dialogue turns. */
export function resolveDialogueProgressiveTools(input: {
  sessionId: string;
  tools: readonly ToolDefinition[];
  explicitAgentAllowedTools?: readonly string[];
  activeSkillAllowedTools?: readonly string[];
  activeSkillKind?: string;
  underlyingMethodologyKind?: string;
  activeSkillActive?: boolean;
}): {
  tools: ToolDefinition[];
  residentBytes: number;
  deferredCount: number;
  progressiveActive: boolean;
} {
  if (input.explicitAgentAllowedTools && input.explicitAgentAllowedTools.length > 0) {
    return {
      tools: [...input.tools],
      residentBytes: 0,
      deferredCount: 0,
      progressiveActive: false,
    };
  }
  if (!input.tools.some((tool) => tool.id === 'discover_tools')) {
    return {
      tools: [...input.tools],
      residentBytes: 0,
      deferredCount: 0,
      progressiveActive: false,
    };
  }
  const hasMethodologyLayer =
    input.activeSkillKind === 'methodology' || input.underlyingMethodologyKind === 'methodology';
  const autoPinned = hasMethodologyLayer
    ? METHODOLOGY_AUTO_PINNED_TOOL_IDS
    : ACTIVE_SKILL_AUTO_PINNED_TOOL_IDS;
  const pinnedToolIds =
    input.activeSkillActive || input.activeSkillAllowedTools !== undefined || hasMethodologyLayer
      ? Array.from(new Set([...(input.activeSkillAllowedTools ?? []), ...autoPinned]))
      : undefined;
  const tools = resolveGatewayProgressiveTools(input.sessionId, {
    tools: input.tools,
    ...(pinnedToolIds?.length ? { pinnedToolIds } : {}),
  });
  const surface = buildGatewayProgressiveToolSurface(input.sessionId, { tools: input.tools });
  return {
    tools,
    residentBytes: surface.residentBytes,
    deferredCount: surface.deferredCount,
    progressiveActive: true,
  };
}

export interface TurnTelemetryStep {
  readonly usage?: PiNativeUsage;
  readonly timing?: PiNativeTurnTiming;
}

/** Accumulates multi-step LLM token counters (sums) and timing (first ttftMs, summed durations). */
export function accumulateTurnTelemetry(steps: readonly TurnTelemetryStep[]): {
  readonly usage?: PiNativeUsage;
  readonly timing?: PiNativeTurnTiming;
} {
  let promptTokens: number | undefined;
  let completionTokens: number | undefined;
  let totalTokens: number | undefined;
  let thinkingTokens: number | undefined;
  let cacheReadTokens: number | undefined;
  let cacheWriteTokens: number | undefined;
  let ttftMs: number | undefined;
  let durationMs: number | undefined;
  let streamDurationMs: number | undefined;

  const addFinite = (acc: number | undefined, value: number | undefined): number | undefined => {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return acc;
    return (acc ?? 0) + value;
  };

  for (const step of steps) {
    if (step.usage) {
      promptTokens = addFinite(promptTokens, step.usage.promptTokens);
      completionTokens = addFinite(completionTokens, step.usage.completionTokens);
      totalTokens = addFinite(totalTokens, step.usage.totalTokens);
      thinkingTokens = addFinite(thinkingTokens, step.usage.thinkingTokens);
      cacheReadTokens = addFinite(cacheReadTokens, step.usage.cacheReadTokens);
      cacheWriteTokens = addFinite(cacheWriteTokens, step.usage.cacheWriteTokens);
    }
    if (step.timing) {
      if (
        ttftMs === undefined &&
        typeof step.timing.ttftMs === 'number' &&
        Number.isFinite(step.timing.ttftMs) &&
        step.timing.ttftMs >= 0
      ) {
        ttftMs = step.timing.ttftMs;
      }
      durationMs = addFinite(durationMs, step.timing.durationMs);
      streamDurationMs = addFinite(streamDurationMs, step.timing.streamDurationMs);
    }
  }

  const hasUsage =
    promptTokens !== undefined ||
    completionTokens !== undefined ||
    totalTokens !== undefined ||
    thinkingTokens !== undefined ||
    cacheReadTokens !== undefined ||
    cacheWriteTokens !== undefined;
  const hasTiming =
    ttftMs !== undefined || durationMs !== undefined || streamDurationMs !== undefined;

  return {
    ...(hasUsage
      ? {
          usage: {
            ...(promptTokens !== undefined ? { promptTokens } : {}),
            ...(completionTokens !== undefined ? { completionTokens } : {}),
            ...(totalTokens !== undefined ? { totalTokens } : {}),
            ...(thinkingTokens !== undefined ? { thinkingTokens } : {}),
            ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
            ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
          },
        }
      : {}),
    ...(hasTiming
      ? {
          timing: {
            ...(ttftMs !== undefined ? { ttftMs } : {}),
            ...(durationMs !== undefined ? { durationMs } : {}),
            ...(streamDurationMs !== undefined ? { streamDurationMs } : {}),
          },
        }
      : {}),
  };
}

/**
 * Wave 13 Slice 2: Ordinary author messages (`undefined`) and authoritative background leader
 * wake events (`bg_completed_event` / `chain_completed_event`) capture a native author operation
 * (`closure.operation`) when a trusted `runPlan` is present. Internal nudges/restatements
 * (`methodology_nudge`, `intent_restate`, `session_state_note`, `aborted_partial`) stay excluded.
 */
export function shouldCaptureAuthorOperationForMessageKind(
  messageKind: SessionMessage['kind'] | undefined,
): boolean {
  return (
    messageKind === undefined ||
    messageKind === 'bg_completed_event' ||
    messageKind === 'chain_completed_event'
  );
}

export function createDialogueStreamRuntime(
  ctx: WorkflowRuntimeContext,
  bridge: NativeDialogueBridge,
  childAndBg: ChildAndBgRuntime,
) {
  const {
    generateImpl,
    runState,
    externalSkillRoots,
    nativeDialogue,
    resolveLeaderPersonaOpt,
    questionChannel,
    projectToolSpecForNative,
    runtime,
  } = ctx;
  const { runNativeDialogueTurn } = bridge;
  const { scheduleBgWakeFlush } = childAndBg;

  const methods: Pick<WorkflowRuntime, 'sendMessage' | 'streamMessage'> = {
    async sendMessage(input) {
      const session = getSession(input.sessionId);
      if (!session) throw new Error('session not found');
      const before = session.messages.length;
      await runtime.streamMessage({ ...input, sendEvent: () => undefined });
      return {
        messages: session.messages
          .slice(before)
          .filter((message) => message.role === 'assistant' || message.role === 'tool'),
      };
    },

    async streamMessage(input) {
      const session = getSession(input.sessionId);
      if (!session) throw new Error('session not found');
      if (input.messageKind === undefined)
        resetAwaitingAuthorWakeGate({ sessionId: input.sessionId, reason: 'author_message' });
      let turnWorkbenchAuthority: WorkbenchAuthority | undefined;
      if (nativeDialogue?.readNativeWorkbench) {
        try {
          turnWorkbenchAuthority = await runtime.refreshWorkbenchAuthority(session.id);
        } catch (error) {
          if (!(error instanceof VerifiedWorkbenchAuthorityAbsentError)) throw error;
          const mode = session.permissionMode;
          if (mode === undefined || stricterMode(mode, 'discussion') !== mode)
            throw new Error('workbench-authority-absence-requires-discussion', { cause: error });
        }
      }
      const ancestorGate = resolveChildAncestorGate({
        lane: 'session',
        sessionMode: session.permissionMode,
        parentSessionId: session.parentId,
        sessionParentId: session.parentId,
        lookup: getSession,
      });
      if (ancestorGate.blocked) throw new Error(`native-operation-intake:${ancestorGate.reason}`);
      const intakeMode = ancestorGate.effectiveMode ?? 'suggest';
      // Do not freeze operationCapture to turn-entry initialSkill so mid-turn `skill(B)` switching
      // or `end_methodology` exit never locks out B's tools or downstream roles; live per-step
      // visibility & execution gates remain enforced in nativeDialogueBridge.
      const allExecutionPolicyTools = filterToolsForPolicy({
        tools: registry.all(),
        sessionMode: 'execution',
        creationMode: session.creationMode,
      });
      const initialTools = filterToolsForPolicy({
        tools: registry.all(),
        sessionMode: 'execution',
        creationMode: session.creationMode,
        sessionRole: 'primary',
      });
      const roleToolCandidates = runtime.captureChapterRoleToolCandidates('execution');
      const mainToolIds = new Set(allExecutionPolicyTools.map((tool) => tool.id));
      const researchSearcherTools = allExecutionPolicyTools
        .filter((tool) => (SEARCH_BOOST_TOOLS as readonly string[]).includes(tool.id))
        .map(projectToolSpecForNative);
      const researchSummarizerTools: readonly PiNativeToolSpec[] = [];
      const researchReportTools = [
        ...new Map(
          [...researchSearcherTools, ...researchSummarizerTools].map((spec) => [spec.id, spec]),
        ).values(),
      ];
      const operationCapture =
        input.runPlan && shouldCaptureAuthorOperationForMessageKind(input.messageKind)
          ? nativeDialogue?.captureNativeAuthorOperation?.({
              projectPath: session.projectPath,
              permissionMode: intakeMode,
              tools: initialTools.map(projectToolSpecForNative),
              roleToolCandidates: {
                ...Object.fromEntries(
                  Object.entries(roleToolCandidates).map(([role, candidates]) => [
                    role,
                    role === 'director'
                      ? candidates
                      : candidates.filter(
                          (tool) =>
                            mainToolIds.has(tool.id) ||
                            (role === 'chain-mutation' &&
                              ['accept_chapter_candidate', 'record_arc_audit'].includes(tool.id)),
                        ),
                  ]),
                ),
                'skill-instruction': initialTools
                  .filter((tool) => !isChainConsultationTool(tool.id))
                  .map(projectToolSpecForNative),
                [RESEARCHER_ROLE]: allExecutionPolicyTools
                  .filter((tool) => RESEARCHER_ALLOWED_TOOLS.includes(tool.id))
                  .map(projectToolSpecForNative),
                [SEARCH_BOOST_ROLES.searcher]: researchSearcherTools,
                [SEARCH_BOOST_ROLES.summarizer]: researchSummarizerTools,
                'research-report': researchReportTools,
                'atlas-authoring': allExecutionPolicyTools
                  .filter((tool) =>
                    [
                      'atlas_operation',
                      ...ATLAS_READ_TOOL_IDS,
                      ...M2_CORE_READONLY_TOOL_IDS,
                    ].includes(tool.id),
                  )
                  .map(projectToolSpecForNative),
                'atlas-design': allExecutionPolicyTools
                  .filter((tool) =>
                    ['atlas_edit', ...ATLAS_READ_TOOL_IDS, ...M2_CORE_READONLY_TOOL_IDS].includes(
                      tool.id,
                    ),
                  )
                  .map(projectToolSpecForNative),
                'atlas-sync-review-agent': allExecutionPolicyTools
                  .filter((tool) =>
                    (
                      [
                        ...UNIFIED_RETRIEVAL_TOOL_IDS,
                        ...ATLAS_READ_TOOL_IDS,
                        ...M2_CORE_READONLY_TOOL_IDS,
                      ] as readonly string[]
                    ).includes(tool.id),
                  )
                  .map(projectToolSpecForNative),
              },
            })
          : undefined;

      // explicit rerun：若目标用户消息之后仅存在纯对话尾巴（如 aborted_partial 半截回复、无工具副作用的旧回复），
      // 先在 turn 边界前截掉该尾巴，避免旧半截草稿残留在会话消息流中，同时保留原用户消息不造双气泡。
      if (input.resumeTurn?.mode === 'rerun') {
        let rerunTargetIdx = -1;
        if (input.resumeTurn.targetUserMessageId) {
          for (let i = session.messages.length - 1; i >= 0; i -= 1) {
            const m = session.messages[i]!;
            if (isRealUserTurnBoundary(m) && m.id === input.resumeTurn.targetUserMessageId) {
              rerunTargetIdx = i;
              break;
            }
          }
        }
        if (rerunTargetIdx < 0) {
          for (let i = session.messages.length - 1; i >= 0; i -= 1) {
            const m = session.messages[i]!;
            if (isRealUserTurnBoundary(m)) {
              rerunTargetIdx = i;
              break;
            }
          }
        }
        if (rerunTargetIdx >= 0 && rerunTargetIdx < session.messages.length - 1) {
          const tailAfterTarget = session.messages.slice(rerunTargetIdx + 1);
          const hasToolSideEffects = tailAfterTarget.some(
            (m) =>
              m.role === 'tool' ||
              (m.toolCalls && m.toolCalls.length > 0) ||
              (m.toolResults && m.toolResults.length > 0),
          );
          if (!hasToolSideEffects) {
            const firstTailMsg = tailAfterTarget[0]!;
            truncateSessionFromMessage(input.sessionId, firstTailMsg.id);
          }
        }
      }

      const runAbortSignal = runState.beginRun(input.sessionId, input.abortSignal);

      const turnStartIndex = session.messages.length;

      const previous = session.messages.at(-1);
      const { steeringPrefix, remainder: baseInputContent } = extractLeadingSteeringPrefix(
        input.content,
      );
      const withSteeringPrefix = (text: string): string =>
        steeringPrefix ? (text ? `${steeringPrefix}\n\n${text}` : steeringPrefix) : text;
      const reuseAuthorMessage =
        input.recoveredAuthorQuestion !== undefined &&
        previous?.role === 'user' &&
        (previous.content === input.content ||
          (steeringPrefix !== undefined && previous.content === baseInputContent)) &&
        previous.nativeRecovery !== undefined &&
        JSON.stringify(previous.nativeRecovery.reference) ===
          JSON.stringify(input.recoveredAuthorQuestion);
      const renderedInputContent = renderAttachmentsIntoContent(input.content, input.attachments);
      const renderedBaseInputContent =
        steeringPrefix !== undefined
          ? renderAttachmentsIntoContent(baseInputContent, input.attachments)
          : renderedInputContent;
      let explicitTargetUserIndex = -1;
      if (input.resumeTurn?.targetUserMessageId) {
        for (let i = session.messages.length - 1; i >= 0; i -= 1) {
          const m = session.messages[i]!;
          if (isRealUserTurnBoundary(m) && m.id === input.resumeTurn.targetUserMessageId) {
            explicitTargetUserIndex = i;
            break;
          }
        }
      }
      let lastRealUserIndex = -1;
      for (let i = session.messages.length - 1; i >= 0; i -= 1) {
        const m = session.messages[i]!;
        if (isRealUserTurnBoundary(m)) {
          lastRealUserIndex = i;
          break;
        }
      }
      const lastRealUserMsg =
        lastRealUserIndex >= 0 ? session.messages[lastRealUserIndex] : undefined;
      const activeTargetUserIndex =
        explicitTargetUserIndex >= 0 ? explicitTargetUserIndex : lastRealUserIndex;
      const activeTargetUserMsg =
        activeTargetUserIndex >= 0 ? session.messages[activeTargetUserIndex] : undefined;

      const isExplicitContinue =
        input.resumeTurn?.mode === 'continue' &&
        !reuseAuthorMessage &&
        activeTargetUserMsg !== undefined &&
        (session.status === 'error' ||
          session.status === 'interrupted' ||
          session.status === 'aborted' ||
          activeTargetUserIndex === session.messages.length - 1);
      const isExplicitRerun =
        input.resumeTurn?.mode === 'rerun' &&
        !reuseAuthorMessage &&
        activeTargetUserMsg !== undefined;
      const isHeuristicRetry =
        input.resumeTurn === undefined &&
        !reuseAuthorMessage &&
        input.messageKind === undefined &&
        input.recoveredAuthorQuestion === undefined &&
        input.childRoundTarget === undefined &&
        lastRealUserMsg !== undefined &&
        (lastRealUserMsg.content === renderedInputContent ||
          lastRealUserMsg.content === input.content ||
          (steeringPrefix !== undefined &&
            (lastRealUserMsg.content === renderedBaseInputContent ||
              lastRealUserMsg.content === baseInputContent))) &&
        (session.status === 'error' ||
          session.status === 'interrupted' ||
          lastRealUserIndex === session.messages.length - 1);

      const isRetryOfFailedTurn = isExplicitContinue || isExplicitRerun || isHeuristicRetry;
      const afterLastUser =
        (isExplicitContinue || isHeuristicRetry) && activeTargetUserIndex >= 0
          ? session.messages.slice(activeTargetUserIndex + 1)
          : [];
      const hasSkillPreloadAfterLastUser = afterLastUser.some(
        (m) => m.role === 'tool' && m.toolResults?.some((tr) => tr.toolName === 'load_skill'),
      );
      const committedNativeAfterLastUser = afterLastUser.filter(
        (m) =>
          (m.role === 'assistant' || m.role === 'tool') &&
          m.kind !== 'aborted_partial' &&
          m.nativeEntryId !== undefined,
      );
      const lastAbortedPartialMsg = isExplicitContinue
        ? [...afterLastUser]
            .reverse()
            .find(
              (m) =>
                m.role === 'assistant' &&
                m.kind === 'aborted_partial' &&
                m.content.trim().length > 0,
            )
        : undefined;
      const isMidTurnRetryContinuation =
        (isExplicitContinue || isHeuristicRetry) && committedNativeAfterLastUser.length > 0;
      let lastAskAuthorOutput: string | undefined;
      if (isMidTurnRetryContinuation) {
        for (let i = committedNativeAfterLastUser.length - 1; i >= 0; i -= 1) {
          const m = committedNativeAfterLastUser[i]!;
          if (m.role === 'tool') {
            const askRes = m.toolResults?.find(
              (tr) =>
                tr.toolName === 'ask_author' &&
                typeof tr.output === 'string' &&
                tr.output.trim().length > 0,
            );
            if (askRes) {
              lastAskAuthorOutput = askRes.output.trim();
              break;
            }
          }
        }
      }
      const partialTailInstruction = lastAbortedPartialMsg
        ? `\n\n<aborted_partial_output>\n${lastAbortedPartialMsg.content}\n</aborted_partial_output>\n上一轮回复在输出上述半截内容时被暂停或中断；请直接衔接上述已输出内容继续完成回复或执行下一步工具调用，不要从头重复已输出段落。`
        : '';
      const retryContinuationBase =
        (lastAskAuthorOutput
          ? `Continue from where you left off. 上一轮在作者回答 ask_author（${lastAskAuthorOutput}）后因错误中断；请直接基于该回答继续推进，不要重头复述初始问题或重复已经问过的 ask_author。`
          : 'Continue from where you left off. Execute the next step using the appropriate tool.') +
        partialTailInstruction;
      const effectiveTurnStartIndex =
        isMidTurnRetryContinuation || isExplicitContinue || isExplicitRerun || isHeuristicRetry
          ? Math.max(0, turnStartIndex - 1)
          : turnStartIndex;
      const userMsg = reuseAuthorMessage
        ? previous
        : createUserMessage(
            input.content,
            input.attachments,
            input.messageKind,
            session.projectPath,
          );
      const slashInquiry =
        !reuseAuthorMessage && !isRetryOfFailedTurn && input.messageKind === undefined
          ? parseDeepInquirySlashIntent(baseInputContent)
          : undefined;
      const effectiveBaseUserContent = (() => {
        if (reuseAuthorMessage) return withSteeringPrefix(previous.content);
        if (isMidTurnRetryContinuation) return withSteeringPrefix(retryContinuationBase);
        if (isExplicitContinue && activeTargetUserMsg) {
          return withSteeringPrefix(
            lastAbortedPartialMsg
              ? `${activeTargetUserMsg.content}${partialTailInstruction}`
              : activeTargetUserMsg.content,
          );
        }
        if (isExplicitRerun && activeTargetUserMsg) {
          return baseInputContent.trim().length > 0
            ? withSteeringPrefix(renderedBaseInputContent)
            : withSteeringPrefix(activeTargetUserMsg.content);
        }
        if (isHeuristicRetry && activeTargetUserMsg)
          return withSteeringPrefix(activeTargetUserMsg.content);
        return slashInquiry
          ? `${userMsg.content}${buildSlashIntentAugmentation(slashInquiry)}`
          : userMsg.content;
      })();
      const effectiveUserImages = isMidTurnRetryContinuation
        ? undefined
        : (userMsg.images ?? (isRetryOfFailedTurn ? activeTargetUserMsg?.images : undefined));
      if (!reuseAuthorMessage && !isRetryOfFailedTurn) addMessage(input.sessionId, userMsg);
      const turnAnchorMessageId: string | undefined = isRetryOfFailedTurn
        ? session.messages.at(-1)?.id
        : userMsg.id;

      const emitChildEvent = (event: ChildStreamEvent) =>
        input.sendEvent({ type: 'child', data: event });
      const emitChainEvent = (event: ChainStreamEvent) => input.sendEvent(event);

      const turnStepTelemetry = new Map<string, TurnTelemetryStep>();
      let activeTurnRequestId: string | undefined;
      const recordAssistantTelemetry = (msg: SessionMessage): void => {
        if (msg.role !== 'assistant') return;
        if (msg.usage === undefined && msg.timing === undefined) return;
        turnStepTelemetry.set(msg.id, {
          ...(msg.usage !== undefined ? { usage: msg.usage } : {}),
          ...(msg.timing !== undefined ? { timing: msg.timing } : {}),
        });
      };
      const onLaneMessage = (msg: SessionMessage): void => {
        if (msg.role === 'assistant' && typeof msg.content === 'string') {
          msg.content = stripProtocolPlaceholderTags(msg.content);
        }
        const msgWithTurn = msg as SessionMessage & { turnRequestId?: string };
        if (
          msg.role === 'assistant' &&
          msgWithTurn.turnRequestId === undefined &&
          activeTurnRequestId !== undefined
        ) {
          msgWithTurn.turnRequestId = activeTurnRequestId;
        }
        stampBatchOnMessage(session.projectPath, input.sessionId, msg);
        addMessage(input.sessionId, msg);
        if (msg.role === 'assistant') {
          recordAssistantTelemetry(msg);
          input.sendEvent({
            type: 'assistant',
            data: {
              id: msg.id,
              content: msg.content,
              toolCalls: msg.toolCalls,
              ...(msg.nativeEntryId !== undefined ? { nativeEntryId: msg.nativeEntryId } : {}),
              ...(msgWithTurn.turnRequestId !== undefined
                ? { turnRequestId: msgWithTurn.turnRequestId }
                : {}),
              ...(msg.kind ? { kind: msg.kind } : {}),
              ...(msg.reasoning !== undefined ? { reasoning: msg.reasoning } : {}),
              ...(msg.batchId !== undefined ? { batchId: msg.batchId } : {}),
              ...(msg.batchKind !== undefined ? { batchKind: msg.batchKind } : {}),
              ...(msg.usage !== undefined ? { usage: msg.usage } : {}),
              ...(msg.timing !== undefined ? { timing: msg.timing } : {}),
            },
          });
        } else if (msg.role === 'tool') {
          input.sendEvent({
            type: 'tool',
            data: {
              id: msg.id,
              results: msg.toolResults ?? [],
              ...(msg.batchId !== undefined ? { batchId: msg.batchId } : {}),
              ...(msg.batchKind !== undefined ? { batchKind: msg.batchKind } : {}),
            },
          });
        }
      };

      let turnCompletedNormally = false;
      try {
        updateStatus(input.sessionId, 'running');
        if (
          input.messageKind === 'bg_completed_event' ||
          input.messageKind === 'chain_completed_event'
        ) {
          input.sendEvent({ type: 'run-started', data: { kind: input.messageKind } });
        }

        // Resolve dialogue model slot once at turn entry so in-flight steps stay consistent.
        const dialogueAssignment = resolveTaskModel('dialogue');
        const dialogueModelRef = assignmentModelRef(dialogueAssignment);
        const dialogueThinking = assignmentThinkingControl(dialogueAssignment);
        const dialogueFallbacks = assignmentFallbackChain(dialogueAssignment);
        const dialogueWindowTokens = assignmentContextWindowTokens(dialogueAssignment);
        const skillInvocation =
          isMidTurnRetryContinuation || hasSkillPreloadAfterLastUser
            ? null
            : parseSkillInvocation(baseInputContent);
        if (skillInvocation) {
          const skill = await runtime.loadSkill(input.sessionId, skillInvocation.skillName);
          if (!skill) throw new Error(`skill "${skillInvocation.skillName}" not found`);
          const preloaded = createSkillPreloadMessages(skill, skillInvocation.input);
          addMessage(input.sessionId, preloaded.assistantMsg);
          addMessage(input.sessionId, preloaded.toolMsg);
          input.sendEvent({
            type: 'assistant',
            data: {
              id: preloaded.assistantMsg.id,
              content: preloaded.assistantMsg.content,
              toolCalls: preloaded.assistantMsg.toolCalls,
            },
          });
          input.sendEvent({
            type: 'tool',
            data: {
              id: preloaded.toolMsg.id,
              results: preloaded.toolMsg.toolResults ?? [],
            },
          });
        }

        // Build skill catalog once per turn; degrade to empty catalog on read failure.
        let leaderSkillCatalog: SkillCatalog;
        try {
          leaderSkillCatalog = await buildSkillCatalog(session.projectPath, externalSkillRoots);
        } catch (err) {
          logger.warn(
            {
              err: err instanceof Error ? err.message : String(err),
              projectPath: session.projectPath,
            },
            'skill catalog build failed → empty catalog downgrade (skill lists / proposal station omitted)',
          );
          leaderSkillCatalog = { skills: [], byName: new Map() };
        }
        const turnProjectYaml = await readProjectYamlOnce(session.projectPath);
        await syncDialogueSettingPrefix(session, turnProjectYaml, input.attachments);
        // Resolve judge model slot once per turn so gate evaluation and precheck dispatch share the same ref.
        const judgeModelRef = resolveJudgeModelRefForGate();
        const allowMethodologyJudgment = judgmentServable(
          judgeModelRef,
          dialogueModelRef,
          nativeDialogue?.resolveExternalTurnMode,
        );
        let turnStaleChapters = input.staleChapters;
        if (turnStaleChapters === undefined && ctx.options.listStaleChapters) {
          try {
            turnStaleChapters = await ctx.options.listStaleChapters(session.projectPath);
          } catch (err) {
            logger.warn(
              {
                err: err instanceof Error ? err.message : String(err),
                projectPath: session.projectPath,
              },
              'listStaleChapters hook failed → omitting stale chapters notice this turn',
            );
          }
        }
        let turnLiveStudioDraftSummary = input.liveStudioDraftSummary;
        if (turnLiveStudioDraftSummary === undefined && ctx.options.getLiveStudioDraftSummary) {
          try {
            turnLiveStudioDraftSummary = await ctx.options.getLiveStudioDraftSummary(
              session.projectPath,
            );
          } catch (err) {
            logger.warn(
              {
                err: err instanceof Error ? err.message : String(err),
                projectPath: session.projectPath,
              },
              'getLiveStudioDraftSummary hook failed → omitting live studio draft notice this turn',
            );
          }
        }
        const turnPipelineStage = await appendSessionStateNote(
          session,
          leaderSkillCatalog,
          generateImpl,
          judgeModelRef,
          allowMethodologyJudgment,
          {
            signal: runAbortSignal,
            resolveExternalTurnMode: nativeDialogue?.resolveExternalTurnMode,
            runStateStore: runState,
            preloadedProjectYaml: turnProjectYaml,
            staleChapters: turnStaleChapters?.length ? turnStaleChapters : undefined,
            liveStudioDraftSummary: turnLiveStudioDraftSummary ?? undefined,
            workbenchAuthority: turnWorkbenchAuthority,
            getProjectWorkStateSummary: ctx.options.getProjectWorkStateSummary,
            onRunPhase: (phase) => input.sendEvent({ type: 'run_phase', data: phase }),
          },
        );

        const turnTargetOverrides =
          turnProjectYaml.kind === 'ok'
            ? deriveDialogueSettingOptions(session, turnProjectYaml.doc, input.attachments)
            : undefined;
        const preTurnMessageCount = isRetryOfFailedTurn
          ? activeTargetUserIndex + 1
          : session.messages.length;
        const preTurnNudgeAnchorId = isRetryOfFailedTurn
          ? activeTargetUserMsg?.id
          : session.messages.at(-1)?.id;
        const isNativeDurableActive =
          nativeDialogue !== undefined &&
          (await nativeDialogue.isProjectNativeActive(session.projectPath));
        const runLaneTurn = async (isNudge = false): Promise<void> => {
          const runConfig = await buildMainRunConfig(
            session,
            externalSkillRoots,
            leaderSkillCatalog,
            resolveLeaderPersonaOpt,
            {
              ...(turnTargetOverrides?.targetChapterId
                ? { targetChapterId: turnTargetOverrides.targetChapterId }
                : {}),
              ...(turnTargetOverrides?.targetEpisodeId
                ? { targetEpisodeId: turnTargetOverrides.targetEpisodeId }
                : {}),
            },
          );
          const currentActiveSkill = readLatestActiveSkillMetadata(session.messages);

          // PiDurable native lane owns compaction/LCM; disable legacy in-memory pre-turn compaction there
          // so SQLite history + legacy summary never double-inflate or desync JSONL.
          if (!isNativeDurableActive && !isNudge && session.messages.length > 6) {
            try {
              const prepared = await prepareSessionContextWithCompaction({
                sessionId: input.sessionId,
                systemPrompt: runConfig.systemPrompt,
                skillRegistry: ctx.skillRegistry,
                contextWindowTokens: dialogueWindowTokens,
                abort: runAbortSignal,
                generate: async (msgs, system, abortSignal) => {
                  const res = await generateImpl(msgs, system, [], abortSignal, {
                    modelRef: dialogueModelRef,
                    thinking: dialogueThinking,
                    sessionId: input.sessionId,
                    taskType: 'dialogue',
                    ...(dialogueFallbacks?.length ? { fallbacks: dialogueFallbacks } : {}),
                  });
                  return { content: res.content };
                },
              });
              if (prepared.compactionOccurred && prepared.compactedCount > 0) {
                input.sendEvent({
                  type: 'compaction',
                  data: { compactedCount: prepared.compactedCount },
                });
              }
            } catch (prepErr) {
              if (isAbortError(prepErr)) throw prepErr;
              logger.warn(
                {
                  sessionId: input.sessionId,
                  err: prepErr instanceof Error ? prepErr.message : String(prepErr),
                },
                'dialogueStreamRuntime: pre-turn context preparation skipped (non-fatal)',
              );
            }
          }

          if (runConfig.tools.some((tool) => tool.id === 'discover_tools')) {
            const activeGrantToolIds =
              turnWorkbenchAuthority?.state === 'execution' &&
              turnWorkbenchAuthority.grant &&
              turnWorkbenchAuthority.grant.revokedAtMs === undefined
                ? turnWorkbenchAuthority.grant.scope.toolIds
                : undefined;
            rehydrateExpandedToolsFromSession(session, activeGrantToolIds);
            const turnUserText = isNudge ? undefined : effectiveBaseUserContent;
            const visualExpandedIds = inferAutoExpandedDisclosureTools({
              userText: turnUserText,
              hasLiveStudioDraft: Boolean(
                turnLiveStudioDraftSummary && turnLiveStudioDraftSummary.tabCount > 0,
              ),
            });
            const chapterCount = extractWrittenChapterCount(turnProjectYaml);
            const isColdStartPhase = isProjectInColdStartPhase(turnPipelineStage, { chapterCount });
            const workingStylePreset =
              turnPipelineStage && !turnPipelineStage.preferencesParseFailed
                ? resolveWorkingStylePreset(turnPipelineStage.preferences)
                : 'unset';
            const coldStartExpandedIds = inferColdStartAutoExpandedTools({
              isColdStart: isColdStartPhase,
              preset: workingStylePreset,
              creationMode: session.creationMode === true,
              userText: turnUserText,
            });
            const mergedExpandedIds = [...new Set([...visualExpandedIds, ...coldStartExpandedIds])];
            if (mergedExpandedIds.length > 0) {
              expandDeferredToolsForSession(input.sessionId, mergedExpandedIds);
            }
          }
          const activeLayersForProgressive = resolveActiveSkillLayers(session.messages);
          const progressive = resolveDialogueProgressiveTools({
            sessionId: input.sessionId,
            tools: runConfig.tools,
            explicitAgentAllowedTools: runConfig.explicitAgentAllowedTools,
            activeSkillAllowedTools: currentActiveSkill?.allowedTools,
            activeSkillKind: currentActiveSkill?.kind,
            underlyingMethodologyKind: activeLayersForProgressive.methodology?.skill.kind,
            activeSkillActive: Boolean(currentActiveSkill),
          });
          const effectiveSystemPrompt =
            !isNativeDurableActive && session.contextState?.compactedSummary
              ? `${runConfig.systemPrompt}\n\n---\n## Prior Context Summary & Rehydration\n${session.contextState.compactedSummary}`
              : runConfig.systemPrompt;
          const turnStartForRun =
            turnAnchorMessageId !== undefined
              ? resolveTurnStartIndex(
                  session.messages,
                  turnAnchorMessageId,
                  effectiveTurnStartIndex,
                )
              : session.messages.length > 0
                ? Math.min(effectiveTurnStartIndex, session.messages.length - 1)
                : 0;
          const turnRequestId =
            (input.childRoundTarget
              ? `workbench-child-round:${input.childRoundActionId}`
              : input.recoveredAuthorQuestion === undefined
                ? `turn:${input.sessionId}:${userMsg.id}`
                : recoveredAuthorQuestionRequestId(input.recoveredAuthorQuestion)) +
            (isNudge ? ':nudge' : '');
          activeTurnRequestId = turnRequestId;
          throwIfAborted(runAbortSignal);
          input.sendEvent({
            type: 'run_phase',
            data: {
              phase: 'waiting_first_token',
              detailKey: 'model_wait',
              startedAtMs: Date.now(),
            },
          });
          const turnMessages = await runNativeDialogueTurn({
            sessionId: input.sessionId,
            session,
            userContent: isNudge
              ? METHODOLOGY_QUESTION_NUDGE_MESSAGE
              : assembleNativeUserContent(
                  effectiveBaseUserContent,
                  session,
                  turnAnchorMessageId ?? turnStartForRun,
                ),
            userImages: isNudge ? undefined : effectiveUserImages,
            requestId: turnRequestId,
            ...(isNudge
              ? {
                  followUpOfRequestId:
                    input.recoveredAuthorQuestion === undefined
                      ? `turn:${input.sessionId}:${userMsg.id}`
                      : recoveredAuthorQuestionRequestId(input.recoveredAuthorQuestion),
                }
              : {}),
            ...(isNudge || input.recoveredAuthorQuestion === undefined
              ? {}
              : { recoveredAuthorQuestion: input.recoveredAuthorQuestion }),
            turnStartIndex: turnStartForRun,
            systemPrompt: effectiveSystemPrompt,
            tools: progressive.tools,
            ...(progressive.progressiveActive
              ? {
                  progressiveCandidatePool: runConfig.tools,
                  toolCandidates: runConfig.tools.map(ctx.projectToolSpecForNative),
                }
              : {}),
            ...(runConfig.explicitAgentAllowedTools
              ? { explicitAgentAllowedTools: runConfig.explicitAgentAllowedTools }
              : {}),
            modelRef: dialogueModelRef,
            thinking: dialogueThinking ?? ({ level: 'auto' } as const),
            fallbacks: dialogueFallbacks,
            abort: runAbortSignal,
            sendEvent: input.sendEvent,
            onLaneMessage,
            emitChildEvent,
            emitChainEvent,
            emitConfirmation: (pending) =>
              input.sendEvent({ type: 'confirm_required', data: pending }),
            maxRounds: 50,
            requirePresentResult:
              session.behaviorMode === 'plan' || session.behaviorMode === 'discuss',
            ...(!isNudge && input.runPlan !== undefined ? { runPlan: input.runPlan } : {}),
            ...(!isNudge && operationCapture ? { operationCapture } : {}),
            ...(!isNudge && input.childRoundTarget
              ? {
                  childRoundTarget: input.childRoundTarget,
                  childRoundActionId: input.childRoundActionId,
                }
              : {}),
          });
          for (const msg of turnMessages) recordAssistantTelemetry(msg);
        };

        await runLaneTurn();

        // One-time mechanical nudge if methodology is active with zero ask_author calls in a real user turn.
        if (
          input.messageKind === undefined &&
          !runAbortSignal.aborted &&
          shouldNudgeMethodologyFirstQuestion({
            messages: session.messages,
            turnStartIndex:
              preTurnNudgeAnchorId !== undefined
                ? resolveTurnStartIndex(
                    session.messages,
                    preTurnNudgeAnchorId,
                    Math.max(0, preTurnMessageCount - 1),
                  ) + 1
                : preTurnMessageCount,
            hasPendingQuestions: questionChannel.hasPending(input.sessionId),
          })
        ) {
          logger.warn(
            { sessionId: input.sessionId },
            '[methodology-nudge] methodology active with zero ask_author in turn — injecting once via synthetic user message',
          );
          onLaneMessage({
            id: randomUUID(),
            role: 'user',
            kind: 'methodology_nudge',
            content: METHODOLOGY_QUESTION_NUDGE_MESSAGE,
            createdAt: Date.now(),
          });
          try {
            await runLaneTurn(true);
          } catch (nudgeErr) {
            // 别名读取防 TS 流分析把 readonly aborted 收窄成 false（await 不重置属性收窄）。
            const signal = runAbortSignal as { aborted: boolean };
            const abortLike =
              (nudgeErr instanceof Error && nudgeErr.name === 'AbortError') ||
              signal.aborted === true;
            if (abortLike) throw nudgeErr;
            logger.warn(
              {
                sessionId: input.sessionId,
                err: nudgeErr instanceof Error ? nudgeErr.message : String(nudgeErr),
              },
              '[methodology-nudge] nudged turn failed — accepting first-turn result',
            );
          }
        }

        throwIfAborted(runAbortSignal);
        updateStatus(input.sessionId, 'completed');
        runState.completeRun(input.sessionId);
        turnCompletedNormally = true;
        const reportedIncidentIds = takeInjectedRuntimeIncidentIds(input.sessionId);
        if (reportedIncidentIds.length > 0 && session.projectPath) {
          try {
            getRuntimeIncidentAgentHooks()?.markIncidentsReported?.(
              session.projectPath,
              reportedIncidentIds,
            );
          } catch {
            /* isolate incident ack */
          }
        }
        const completedTelemetry = accumulateTurnTelemetry([...turnStepTelemetry.values()]);
        input.sendEvent({
          type: 'done',
          data: {
            status: 'completed',
            ...(completedTelemetry.usage !== undefined ? { usage: completedTelemetry.usage } : {}),
            ...(completedTelemetry.timing !== undefined
              ? { timing: completedTelemetry.timing }
              : {}),
          },
        });
      } catch (err) {
        const normalizedErr = preserveStructuredAdmissionError(err);
        questionChannel.abortSession(input.sessionId);
        const errMsg =
          normalizedErr instanceof Error ? normalizedErr.message : String(normalizedErr);
        if (isAbortError(normalizedErr)) {
          updateStatus(input.sessionId, 'aborted');
          runState.markAborted(input.sessionId);
          const abortedTelemetry = accumulateTurnTelemetry([...turnStepTelemetry.values()]);
          input.sendEvent({
            type: 'done',
            data: {
              status: 'aborted',
              ...(abortedTelemetry.usage !== undefined ? { usage: abortedTelemetry.usage } : {}),
              ...(abortedTelemetry.timing !== undefined ? { timing: abortedTelemetry.timing } : {}),
            },
          });
        } else {
          const errorCode = readStructuredErrorCode(normalizedErr);
          const logMeta = errorCode
            ? { sessionId: input.sessionId, err: errMsg, errorCode }
            : { sessionId: input.sessionId, err: errMsg };
          logger.error(logMeta, 'stream run failed');
          updateStatus(input.sessionId, 'error', errMsg);
          runState.failRun(input.sessionId, errMsg);
          input.sendEvent({ type: 'error', data: { message: errMsg } });
          try {
            getRuntimeIncidentAgentHooks()?.onDialogueStreamError?.({
              projectPath: session.projectPath,
              sessionId: input.sessionId,
              errorMessage: errMsg,
              ...(input.messageKind ? { messageKind: input.messageKind } : {}),
            });
          } catch {}
        }
        throw normalizedErr;
      } finally {
        clearInjectedRuntimeIncidentIds(input.sessionId);
        // Restore single-turn non-methodology skill state and persist tombstone if already on disk.
        if (clearActiveSkill(session, { onlyNonMethodology: true })) {
          if (!isNativeEphemeralSession(session) && session.projectPath) {
            const transcriptPath = path.join(
              session.projectPath,
              WORKSPACE_DIRECTORY_NAME,
              'sessions',
              `${session.id}.jsonl`,
            );
            if (existsSync(transcriptPath)) {
              try {
                overwriteMessagesFile(session.projectPath, session.id, session.messages);
              } catch (clearPersistErr) {
                const errText =
                  clearPersistErr instanceof Error
                    ? clearPersistErr.message
                    : String(clearPersistErr);
                logger.warn(
                  { sessionId: session.id, err: errText },
                  'clearActiveSkill: failed to persist activeSkillCleared tombstone',
                );
              }
            }
          }
        }
        if (turnCompletedNormally) scheduleBgWakeFlush(input.sessionId);
      }
    },
  };

  return { methods };
}
