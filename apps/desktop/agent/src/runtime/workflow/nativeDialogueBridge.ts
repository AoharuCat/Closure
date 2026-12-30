import { bindAtlasChildConsumer } from '../../tool/atlas-operation';
import { randomUUID } from 'node:crypto';
import { addMessage } from '../../agent/session';
import { registry } from '../../tool/registry';
import { renderPinnedContext } from '../../context/pinnedContext';
import {
  piNativeImageReferenceSchema,
  type PiNativeOperationRef,
  type PiNativeThinkingOverride,
} from '@closure/shared-contracts';
import { type SessionMessage } from '../../types';
import { mapNativeThinkingLevel, throwIfAborted } from './eventsAndGuards';
import { executeNativeChildLane } from './nativeChildLaneRunner';
import { createNativeSolverAndResearchHelpers } from './nativeSolverAndResearchHelpers';
import { createNativeDialogueToolBridgeFactory } from './nativeToolExecutionBridge';
import { createNativeDialogueEventHandler } from './nativeDialogueTurnEvents';
import { createChainLoopFactories } from './nativeChainLoopFactories';
import type {
  NativeDialogueTurnArgs,
  WorkflowRuntimeContext,
} from './types/runtimeOptionsAndLeaderTypes';

export function createNativeDialogueBridge(ctx: WorkflowRuntimeContext) {
  const { nativeDialogue, projectToolSpecForNative, runtime } = ctx;

  const toolBridgeRef: { current?: ReturnType<typeof createNativeDialogueToolBridgeFactory> } = {};

  const solverHelpers = createNativeSolverAndResearchHelpers(ctx, (args, readSourceAssistant) =>
    toolBridgeRef.current!(args, readSourceAssistant),
  );
  const {
    solverScopeFor,
    solverOriginFor,
    supportsExternalForProject,
    requireNativeDialogue,
    prepareNativeSolverTools,
    createResearchReportRunner,
  } = solverHelpers;

  const createNativeDialogueToolBridge = createNativeDialogueToolBridgeFactory(ctx, {
    solverScopeFor,
    supportsExternalForProject,
    requireNativeDialogue,
    prepareNativeSolverTools,
  });
  toolBridgeRef.current = createNativeDialogueToolBridge;

  const runNativeDialogueTurn = async (args: NativeDialogueTurnArgs): Promise<SessionMessage[]> => {
    const solverScope = solverScopeFor(args.sessionId);
    if (solverScope) {
      if (!args.origin || !args.origin.toolOccurrence)
        throw new Error('native-enhanced-solver-descendant-live-origin-required');
      const admitted = new Map(solverScope.toolCandidates.map((spec) => [spec.id, spec]));
      const tools = args.tools.filter((tool) => {
        const spec = admitted.get(tool.id);
        return spec && JSON.stringify(projectToolSpecForNative(tool)) === JSON.stringify(spec);
      });
      args = {
        ...args,
        tools,
        progressiveCandidatePool: undefined,
        toolCandidates: tools.map(projectToolSpecForNative),
        modelRef: solverScope.modelRef,
        ...(solverScope.readContext ? { readContext: solverScope.readContext } : {}),
      };
    }
    const projected: SessionMessage[] = [];
    let sourceOperation: PiNativeOperationRef | undefined;
    const eventHandlerRef: { current?: ReturnType<typeof createNativeDialogueEventHandler> } = {};
    const bridge = await createNativeDialogueToolBridge(args, async (sourceMessageId) => {
      const actual = eventHandlerRef.current?.findProjectedAssistant(sourceMessageId);
      if (actual?.content.trim()) return actual.content;
      if (nativeDialogue?.readNativeOperationAssistantText) {
        if (!sourceOperation) throw new Error('native-tool-source-operation-unavailable');
        return nativeDialogue.readNativeOperationAssistantText({
          operation: sourceOperation,
          sourceMessageId,
        });
      }
      return actual?.content;
    });
    args = bridge.args;
    const {
      ports,
      externalMode,
      toolCandidates,
      executeTool,
      resolveTools,
      prepareSolverTools,
      resolveVisibleTools,
    } = bridge;
    args.onToolBridge?.({ executeTool, resolveTools, prepareSolverTools });
    bindAtlasChildConsumer(executeTool, async (input) => {
      if (
        input.projectPath !== args.session.projectPath ||
        input.operation?.source !== 'atlas-authoring' ||
        input.operation.localRoot !== true
      )
        throw new Error('native-atlas-child-purpose-required');
      const tools = input.tools.map((spec) => {
        const definition = registry.get(spec.id);
        if (!definition) throw new Error('native-atlas-child-tool-unavailable');
        const captured = { ...definition, description: spec.description };
        if (JSON.stringify(projectToolSpecForNative(captured)) !== JSON.stringify(spec))
          throw new Error('native-atlas-child-manifest-mismatch');
        return captured;
      });
      await runtime.dispatchSubagent({
        parentSessionId: args.sessionId,
        role: input.role,
        prompt: input.taskPrompt,
        complete: async ({ session: childSession }) => {
          const messages = await runNativeDialogueTurn({
            sessionId: childSession.id,
            session: childSession,
            userContent: input.taskPrompt,
            requestId: input.requestId,
            turnStartIndex: 0,
            systemPrompt: input.systemPrompt,
            tools,
            toolCandidates: input.toolCandidates ?? input.tools,
            modelRef: input.modelRef,
            thinking: undefined,
            fallbacks: input.fallbacks,
            sourceRevisions: input.sourceRevisions,
            abort: input.abort ?? args.abort,
            sendEvent: args.sendEvent,
            onLaneMessage: (message) => {
              addMessage(childSession.id, message);
            },
            lane: 'child',
            parentSessionId: input.parentSessionId,
            childConversationId: input.childSessionId,
            role: input.role,
            spawnDepth: (args.spawnDepth ?? 0) + 1,
            enableQuestionChannel: false,
            maxRounds: input.maxRounds,
            operation: input.operation,
          });
          return {
            content:
              [...messages].reverse().find((message) => message.role === 'assistant')?.content ??
              '',
          };
        },
      });
    });

    const eventHandler = createNativeDialogueEventHandler({
      args,
      projected,
      pathologyGuards: bridge.pathologyGuards,
      threePointTrace: bridge.threePointTrace,
      presentedResult: () => bridge.presentedResult,
      markPathologyConvergence: (note) => bridge.markPathologyConvergence(note),
    });
    eventHandlerRef.current = eventHandler;
    const {
      onEvent,
      publishAbortedPartial,
      projectEnhancedAnswer,
      getAssistantRounds,
      getPartialContent,
    } = eventHandler;

    const thinkingLevel = mapNativeThinkingLevel(args.thinking);
    const thinkingOverride: PiNativeThinkingOverride | undefined = args.thinking
      ? {
          level: args.thinking.level,
          ...(args.thinking.custom !== undefined ? { custom: args.thinking.custom } : {}),
        }
      : undefined;
    const pinnedContent = renderPinnedContext(args.session.pinnedContext ?? []);
    const childRoundIntent = args.childRoundTarget
      ? `\n<current-author-child-round-action>\n${JSON.stringify(args.childRoundTarget)}\nThe genuine author requests one readonly new child round for exactly this completed native cutoff with the current message. Use workbench_plan_discussion with one member.continueFrom equal to this target and basis {kind:"current-author-child-round-action"}; freeze the plan, preserve bounds, then dispatch its exact member. No sibling substitution or other council members.\n</current-author-child-round-action>`
      : '';
    const baseSystemPrompt = pinnedContent
      ? `${args.systemPrompt}\n\n<pinned_context>\n${pinnedContent}\n</pinned_context>`
      : args.systemPrompt;
    const systemPrompt = childRoundIntent
      ? `${baseSystemPrompt ?? ''}${childRoundIntent}`
      : baseSystemPrompt;

    if (args.lane === 'child') {
      return executeNativeChildLane({
        args,
        ports,
        externalMode,
        systemPrompt,
        toolCandidates,
        resolveVisibleTools,
        resolveTools,
        prepareSolverTools,
        projectToolSpecForNative,
        executeTool,
        thinkingLevel,
        thinkingOverride,
        projected,
        onEvent,
        getPartialContent,
        getAssistantRounds,
        publishAbortedPartial,
        projectEnhancedAnswer,
        setSourceOperation: (op) => {
          sourceOperation = op;
        },
      });
    }

    sourceOperation = {
      projectPath: args.session.projectPath,
      sessionId: args.sessionId,
      originalRequestId: args.requestId,
    };
    const shouldFinalizeNonMethodologySkill =
      !args.completionRepair && !(args.autoContinueDepth && args.autoContinueDepth > 0);
    try {
      const turnInput: Parameters<typeof ports.runNativeTurn>[0] = {
        externalMode,
        sessionId: args.sessionId,
        projectPath: args.session.projectPath,
        userContent: args.userImages?.length
          ? [
              { type: 'text', text: args.userContent },
              ...args.userImages.map((image) =>
                piNativeImageReferenceSchema.parse({
                  type: 'image-reference',
                  path: image.path,
                  sha256: image.b64hash,
                }),
              ),
            ]
          : args.userContent,
        requestId: args.requestId,
        followUpOfRequestId: args.followUpOfRequestId,
        recoveredAuthorQuestion: args.recoveredAuthorQuestion,
        systemPrompt,
        tools: resolveVisibleTools().map(projectToolSpecForNative),
        toolCandidates,
        resolveTools,
        prepareSolverTools,
        modelRef: args.modelRef,
        thinkingLevel,
        thinkingOverride,
        permissionMode: args.session.permissionMode ?? 'discussion',
        sourceRevisions: args.sourceRevisions,
        fallbacks: args.fallbacks?.length ? args.fallbacks : undefined,
        stopMarkers: args.stopMarkers?.length ? args.stopMarkers : undefined,
        maxRounds: args.maxRounds,
        toolErrorPolicy: 'three-consecutive-all-error-rounds',
        runPlan: args.runPlan,
        operationCapture: args.operationCapture,
        childRoundTarget: args.childRoundTarget,
        childRoundActionId: args.childRoundActionId,
        abort: args.abort,
        onEvent,
      };
      for (const k of Object.keys(turnInput) as (keyof typeof turnInput)[])
        if (turnInput[k] === undefined) delete turnInput[k];
      const result = await ports.runNativeTurn(turnInput, executeTool);
      if (result.status === 'aborted') {
        publishAbortedPartial();
        throw new DOMException('native dialogue turn aborted', 'AbortError');
      }
      if (result.status === 'error') {
        if (
          result.error === 'unanswered: domain-wait: writer-tool-errors:three-consecutive-rounds'
        ) {
          if (args.requirePresentResult && !bridge.presentedResult)
            throw new Error('native-dialogue:present-result-required');
          if (!args.onToolErrorStop) {
            const stopMsg: SessionMessage = {
              id: randomUUID(),
              role: 'assistant',
              content:
                '⚠️ 本轮连续 3 次工具调用未通过宿主校验，已自动中止以防死循环。你可以直接发送下一条消息继续，或换一种方式描述你的意图。',
              createdAt: Date.now(),
            };
            projected.push(stopMsg);
            args.onLaneMessage(stopMsg);
          }
          args.onToolErrorStop?.();
          return projected;
        }
        throw new Error(result.error);
      }
      if (result.enhancedGoal) {
        throwIfAborted(args.abort);
        projectEnhancedAnswer();
        return projected;
      }
      if (args.requirePresentResult && !bridge.presentedResult) {
        if (args.abort.aborted) publishAbortedPartial();
        throwIfAborted(args.abort);
        if (args.completionRepair) {
          throw new Error('native-dialogue:present-result-required');
        }
        const repair = await runNativeDialogueTurn({
          ...args,
          userContent:
            '你停下来向用户呈现结果前，必须先调用 present_result 工具声明这次停是否在等用户确认意图（awaiting_intent_confirmation 参数）。若你刚才原本准备调用其他工具（如 ask_author 或 workbench_plan_discussion）但漏发了工具调用，请立即发出该工具调用；若已完成呈现，请重新呈现并用 present_result 收尾。',
          userImages: undefined,
          requestId: `${args.requestId}:present-result`,
          followUpOfRequestId: args.followUpOfRequestId ?? args.requestId,
          runPlan: undefined,
          turnStartIndex: args.session.messages.length,
          completionRepair: true,
        });
        return [...projected, ...repair];
      }
      if (
        !args.requirePresentResult &&
        !bridge.presentedResult &&
        externalMode === undefined &&
        !args.abort.aborted
      ) {
        const lastMsg = projected.at(-1);
        const depth = args.autoContinueDepth ?? 0;
        const hadToolExecutionInThisTurn = projected.some((m) => m.role === 'tool');
        if (
          lastMsg?.role === 'assistant' &&
          (!lastMsg.toolCalls || lastMsg.toolCalls.length === 0) &&
          (depth === 0 || (depth < 4 && hadToolExecutionInThisTurn))
        ) {
          const visibleIds = new Set(resolveVisibleTools().map((t) => t.id));
          const hasInteractiveOrFinishTools =
            visibleIds.has('present_result') ||
            visibleIds.has('ask_author') ||
            visibleIds.has('workbench_plan_discussion');
          const hadAnsweredAskAuthorInThisTurn = projected.some(
            (m) =>
              m.role === 'tool' &&
              (m.toolResults ?? []).some(
                (tr) =>
                  tr.toolName === 'ask_author' &&
                  (tr.metadata as { authorAnswer?: { kind?: unknown } } | undefined)?.authorAnswer
                    ?.kind !== 'aborted',
              ),
          );
          const reasoningText = lastMsg.reasoning ?? '';
          const contentText = lastMsg.content.trim();
          const allowTrailingColonAutoContinue =
            args.session.behaviorMode === 'plan' || args.session.behaviorMode === 'discuss';
          const danglingToolIntent =
            /(?:ask_author|workbench_plan_discussion|dispatch_council_member|workbench_save_draft|给[二三四五2345]个候选|候选[：:\s0123ABC]|问这个|下一刀)/i.test(
              reasoningText,
            ) ||
            /(?:下一刀[：:]?|接下来[：:]?|第一个问题[：:]?|第二个问题[：:]?|第三个问题[：:]?|先问[：:]?|现在把计划钉死[：:]?|不过有一件事卡在前面[：:]?|这部书分几卷[\s\S]{0,90})$/u.test(
              contentText,
            ) ||
            (allowTrailingColonAutoContinue && /[：:]$/u.test(contentText));
          const shouldAutoContinue =
            !bridge.hasPathologyStop() &&
            hasInteractiveOrFinishTools &&
            (hadAnsweredAskAuthorInThisTurn ||
              danglingToolIntent ||
              (args.session.creationMode === true && hadToolExecutionInThisTurn) ||
              (bridge.activeSkillKind === 'methodology' && hadToolExecutionInThisTurn));
          if (shouldAutoContinue) {
            const nextDepth = depth + 1;
            const repair = await runNativeDialogueTurn({
              ...args,
              userContent:
                '你在上一条消息中尚未完成本回合动作（既未发出原本准备调用的工具如 ask_author / workbench_plan_discussion / dispatch_council_member，也未调用 present_result 声明回合结束）。若你刚才写完铺垫准备向作者提问或调用工具，请立即直接发出对应的工具调用（无需重复上一条消息已输出的铺垫段落）；若本回合确实已全部呈现完毕，请调用 present_result 收尾。',
              userImages: undefined,
              requestId: `${args.requestId}:auto-continue:${nextDepth}`,
              followUpOfRequestId: args.followUpOfRequestId ?? args.requestId,
              runPlan: undefined,
              turnStartIndex: args.session.messages.length,
              autoContinueDepth: nextDepth,
            });
            return [...projected, ...repair];
          }
        }
      }
      return projected;
    } finally {
      if (shouldFinalizeNonMethodologySkill) {
        bridge.clearNonMethodologyActiveSkill();
      }
    }
  };

  const { makeChainNativeLoopFactory, makeInChainReadonlyLoopRunner } = createChainLoopFactories(
    ctx,
    { requireNativeDialogue, runNativeDialogueTurn },
  );

  return {
    solverScopeFor,
    solverOriginFor,
    requireNativeDialogue,
    prepareNativeSolverTools,
    createResearchReportRunner,
    createNativeDialogueToolBridge,
    runNativeDialogueTurn,
    makeChainNativeLoopFactory,
    makeInChainReadonlyLoopRunner,
  };
}

export type NativeDialogueBridge = ReturnType<typeof createNativeDialogueBridge>;
