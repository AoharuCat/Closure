import { randomUUID } from 'node:crypto';
import {
  recoveredAuthorQuestionRequestId,
  type WorkbenchAuthority,
} from '@closure/shared-contracts';
import { logger } from '../../logger';
import type { SkillCatalog } from '../../skill/catalog';
import {
  expandDeferredToolsForSession,
  inferAutoExpandedDisclosureTools,
  rehydrateExpandedToolsFromSession,
} from '../../tool/progressiveDisclosure';
import type {
  ChainStreamEvent,
  ChildStreamEvent,
  PendingConfirmationState,
  SessionMessage,
  SessionState,
} from '../../types';
import { readLatestActiveSkillMetadata, resolveActiveSkillLayers } from '../activeSkillState';
import {
  METHODOLOGY_QUESTION_NUDGE_MESSAGE,
  shouldNudgeMethodologyFirstQuestion,
} from '../methodologyDiscipline';
import {
  assignmentContextWindowTokens,
  assignmentFallbackChain,
  assignmentModelRef,
  assignmentThinkingControl,
} from '../taskModelRouting';
import {
  extractWrittenChapterCount,
  inferColdStartAutoExpandedTools,
  isProjectInColdStartPhase,
  resolveWorkingStylePreset,
} from './coldStartRouting';
import { resolveDialogueProgressiveTools } from './dialogueStreamHelpers';
import {
  assembleNativeUserContent,
  isAbortError,
  resolveTurnStartIndex,
  throwIfAborted,
} from './eventsAndGuards';
import type { NativeDialogueBridge } from './nativeDialogueBridge';
import { prepareSessionContextWithCompaction } from './skillCompactionHelpers';
import { buildMainRunConfig } from './systemPrompt';
import type {
  PipelineStageLeaderInfo,
  ProjectYamlReadResult,
  WorkflowRuntimeContext,
} from './types/runtimeOptionsAndLeaderTypes';
import type { LiveStudioDraftBriefSummary, StreamMessageInput } from './types/sessionInputTypes';

export async function runDialogueLaneWithNudge(args: {
  ctx: WorkflowRuntimeContext;
  bridge: NativeDialogueBridge;
  session: SessionState;
  input: StreamMessageInput;
  leaderSkillCatalog: SkillCatalog;
  turnProjectYaml: ProjectYamlReadResult;
  turnPipelineStage: PipelineStageLeaderInfo | null | undefined;
  turnTargetOverrides: { targetChapterId?: string; targetEpisodeId?: string } | undefined;
  turnWorkbenchAuthority: WorkbenchAuthority | undefined;
  turnLiveStudioDraftSummary: LiveStudioDraftBriefSummary | null | undefined;
  dialogueAssignment: ReturnType<typeof import('../taskModelRouting').resolveTaskModel>;
  isNativeDurableActive: boolean;
  effectiveBaseUserContent: string;
  effectiveUserImages: SessionMessage['images'];
  effectiveTurnStartIndex: number;
  turnAnchorMessageId: string | undefined;
  userMsg: SessionMessage;
  preTurnMessageCount: number;
  preTurnNudgeAnchorId: string | undefined;
  operationCapture: ReturnType<
    typeof import('./dialogueStreamHelpers').buildDialogueOperationCapture
  >;
  runAbortSignal: AbortSignal;
  onActiveTurnRequestId: (id: string) => void;
  onLaneMessage: (msg: SessionMessage) => void;
  recordAssistantTelemetry: (msg: SessionMessage) => void;
  emitChildEvent: (event: ChildStreamEvent) => void;
  emitChainEvent: (event: ChainStreamEvent) => void;
}): Promise<void> {
  const {
    ctx,
    bridge,
    session,
    input,
    leaderSkillCatalog,
    turnProjectYaml,
    turnPipelineStage,
    turnTargetOverrides,
    turnWorkbenchAuthority,
    turnLiveStudioDraftSummary,
    dialogueAssignment,
    isNativeDurableActive,
    effectiveBaseUserContent,
    effectiveUserImages,
    effectiveTurnStartIndex,
    turnAnchorMessageId,
    userMsg,
    preTurnMessageCount,
    preTurnNudgeAnchorId,
    operationCapture,
    runAbortSignal,
    onActiveTurnRequestId,
    onLaneMessage,
    recordAssistantTelemetry,
    emitChildEvent,
    emitChainEvent,
  } = args;
  const { generateImpl, externalSkillRoots, resolveLeaderPersonaOpt, questionChannel } = ctx;
  const dialogueModelRef = assignmentModelRef(dialogueAssignment);
  const dialogueThinking = assignmentThinkingControl(dialogueAssignment);
  const dialogueFallbacks = assignmentFallbackChain(dialogueAssignment);
  const dialogueWindowTokens = assignmentContextWindowTokens(dialogueAssignment);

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
      if (mergedExpandedIds.length > 0)
        expandDeferredToolsForSession(input.sessionId, mergedExpandedIds);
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
        ? resolveTurnStartIndex(session.messages, turnAnchorMessageId, effectiveTurnStartIndex)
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
    onActiveTurnRequestId(turnRequestId);
    throwIfAborted(runAbortSignal);
    input.sendEvent({
      type: 'run_phase',
      data: { phase: 'waiting_first_token', detailKey: 'model_wait', startedAtMs: Date.now() },
    });
    const turnMessages = await bridge.runNativeDialogueTurn({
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
      emitConfirmation: (pending: PendingConfirmationState) =>
        input.sendEvent({ type: 'confirm_required', data: pending }),
      ...(input.postWriteMode !== undefined ? { postWriteMode: input.postWriteMode } : {}),
      ...(input.checkpointProfileOverride !== undefined
        ? { checkpointProfileOverride: input.checkpointProfileOverride }
        : {}),
      maxRounds: 50,
      requirePresentResult: session.behaviorMode === 'plan' || session.behaviorMode === 'discuss',
      ...(!isNudge && input.runPlan !== undefined ? { runPlan: input.runPlan } : {}),
      ...(!isNudge && operationCapture ? { operationCapture } : {}),
      ...(!isNudge && input.childRoundTarget
        ? { childRoundTarget: input.childRoundTarget, childRoundActionId: input.childRoundActionId }
        : {}),
    });
    for (const msg of turnMessages) recordAssistantTelemetry(msg);
  };

  await runLaneTurn();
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
      const signal = runAbortSignal as { aborted: boolean };
      if ((nudgeErr instanceof Error && nudgeErr.name === 'AbortError') || signal.aborted === true)
        throw nudgeErr;
      logger.warn(
        {
          sessionId: input.sessionId,
          err: nudgeErr instanceof Error ? nudgeErr.message : String(nudgeErr),
        },
        '[methodology-nudge] nudged turn failed — accepting first-turn result',
      );
    }
  }
}
