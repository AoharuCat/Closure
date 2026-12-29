import { getSession, isNativeEphemeralSession } from '../../agent/session';
import {
  buildActiveSkillPinnedToolIds,
  clearActiveSkill,
  resolveActiveSkillLayers,
  resolveLatestActiveSkillMetadata,
} from '../activeSkillState';
import { logger } from '../../logger';
import { currentChainNodeScope } from '../chainNodeScope';
import { WRITER_READONLY_TOOL_IDS } from '../../nodes/writer-node';
import {
  type ModelRef,
  type NativeDialoguePorts,
  type PiNativeToolCall,
  type PiNativeToolExecutionResult,
} from '@closure/shared-contracts';
import { resolveGatewayProgressiveTools } from '../../gateway/dispatch';
import { filterToolsForPolicy } from '../toolPolicy';
import {
  CHAIN_COUNCIL_MEMBER_ROLE,
  CHAIN_RESEARCHER_ROLE,
  currentChainConsultationContext,
} from '../../tool/chain-consultation-tools';
import { NativeAgentLoopUnavailableError } from '../../nodes/native-agent-loop';
import { type ToolResult } from '../../types';
import { createAgentPathologyGuards } from '../agentPathologyGuards';
import { isAbortError, resolveChildAncestorGate } from './eventsAndGuards';
import { persistSessionTranscriptIfPresent } from './nativeDialogueGateHelpers';
import { buildNativeLiveToolContext } from './nativeToolContextBuilder';
import { dispatchNativeToolCall } from './nativeToolDispatchRunner';
import {
  postProcessNativeToolDispatch,
  type ActiveSkillBridgeState,
} from './nativeToolDispatchPostProcess';
import { getSharedRuntimeThreePointTrace } from './runtimeThreePointTrace';
import type {
  NativeDialogueToolBridgeArgs,
  NativeSolverTools,
  SolverToolScope,
  WorkflowRuntimeContext,
} from './types/runtimeOptionsAndLeaderTypes';

export function createNativeDialogueToolBridgeFactory(
  ctx: WorkflowRuntimeContext,
  deps: {
    solverScopeFor: (sessionId: string) => SolverToolScope | undefined;
    supportsExternalForProject: (
      ports: NativeDialoguePorts,
      ref: ModelRef | undefined,
      projectPath: string,
    ) => Promise<boolean> | boolean | undefined;
    requireNativeDialogue: (
      projectPath: string,
      modelRefs: readonly (ModelRef | undefined)[],
    ) => Promise<NativeDialoguePorts>;
    prepareNativeSolverTools: (
      parent: Pick<NativeDialogueToolBridgeArgs, 'session' | 'readContext' | 'spawnDepth'> & {
        readonly candidateDefinitions: readonly import('../../types').ToolDefinition[];
        readonly workbenchParentSessionId: string;
      },
      input: Parameters<NativeSolverTools>[0],
    ) => ReturnType<NativeSolverTools>;
  },
) {
  const { questionChannel, projectToolSpecForNative, runtime } = ctx;
  const {
    solverScopeFor,
    supportsExternalForProject,
    requireNativeDialogue,
    prepareNativeSolverTools,
  } = deps;

  return async function createNativeDialogueToolBridge<T extends NativeDialogueToolBridgeArgs>(
    args: T,
    readSourceAssistant: (
      sourceMessageId: string,
    ) => string | undefined | Promise<string | undefined>,
  ) {
    const nativeTurnReference = Object.freeze({
      sessionId:
        args.lane === 'child' ? (args.childConversationId ?? args.sessionId) : args.sessionId,
      originalRequestId: args.requestId,
      ...(args.runPlan !== undefined
        ? { runPlan: Object.freeze({ planId: args.runPlan.planId }) }
        : {}),
    });
    const ephemeralCarrier = isNativeEphemeralSession(args.session);
    const assertCarrierCurrent = () => {
      args.abort.throwIfAborted();
      if (
        ephemeralCarrier &&
        (!isNativeEphemeralSession(args.session) || getSession(args.session.id) !== args.session)
      )
        throw new Error('native-enhanced-solver-carrier-released');
    };
    const capturedConsultCtx = currentChainConsultationContext();
    const isReadonlyConsultationRole =
      args.operation?.role === CHAIN_RESEARCHER_ROLE ||
      args.operation?.role === CHAIN_COUNCIL_MEMBER_ROLE;
    const ports = await requireNativeDialogue(args.session.projectPath, []);
    const refreshChildWorkbenchPolicy = async (initial = false): Promise<void> => {
      if (args.lane !== 'child') return;
      if (args.operation?.source === 'chapter-chain' && !ports.readNativeWorkbenchPolicy) {
        args.session.permissionMode = isReadonlyConsultationRole ? 'readonly' : 'discussion';
        const cached = getSession(args.session.id);
        if (cached) cached.permissionMode = args.session.permissionMode;
        return;
      }
      if (!ports.readNativeWorkbenchPolicy) throw new Error('workbench-child-policy-unavailable');
      const sessionId = initial
        ? (args.nativeParentSessionId ??
          args.origin?.sessionId ??
          args.parentSessionId ??
          args.session.parentId)
        : nativeTurnReference.sessionId;
      if (!sessionId) throw new Error('workbench-child-parent-required');
      const mode = await ports.readNativeWorkbenchPolicy({
        projectPath: args.session.projectPath,
        sessionId,
      });
      args.session.permissionMode =
        args.atlasSyncReview || isReadonlyConsultationRole
          ? 'readonly'
          : args.discussionClaim || args.operation?.source === 'chapter-chain'
            ? 'discussion'
            : mode;
      const cached = getSession(args.session.id);
      if (cached) cached.permissionMode = args.session.permissionMode;
    };
    await refreshChildWorkbenchPolicy(true);
    const initialLayers = resolveActiveSkillLayers(args.session.messages);
    const state: ActiveSkillBridgeState = {
      activeMethodology: initialLayers.methodology
        ? await resolveLatestActiveSkillMetadata(
            { sessionId: args.sessionId, skillExecutor: runtime },
            initialLayers.methodology.skill,
          )
        : undefined,
      activeOverlay: initialLayers.overlay
        ? await resolveLatestActiveSkillMetadata(
            { sessionId: args.sessionId, skillExecutor: runtime },
            initialLayers.overlay.skill,
          )
        : undefined,
      pendingMidTurnMethodologyCallId: undefined,
      presentedResult: false,
      currentToolRoundHadProgress: false,
      lastToolOutcomeSignature: undefined,
      pendingPathologyConvergenceNote: undefined,
      pathologyConvergenceTriggered: false,
      fallbackGateHoldCount: 0,
    };
    const getCurrentActiveSkill = () => state.activeOverlay ?? state.activeMethodology;
    const isMethodologyHistorySynced = (): boolean => {
      if (!state.pendingMidTurnMethodologyCallId) return true;
      for (let i = args.session.messages.length - 1; i >= 0; i -= 1) {
        const msg = args.session.messages[i];
        if (msg?.role !== 'tool') continue;
        if (
          msg.toolResults?.some((tr) => tr.toolCallId === state.pendingMidTurnMethodologyCallId)
        ) {
          state.pendingMidTurnMethodologyCallId = undefined;
          return true;
        }
      }
      return false;
    };
    const bridgeSessionRole: 'primary' | 'child' = args.lane === 'child' ? 'child' : 'primary';
    const bridgeWorkflowId: string | undefined =
      args.lane === 'child'
        ? args.operation?.role === 'writer-draft'
          ? 'chapter-chain-writer'
          : args.operation?.role === 'writer-selfcheck'
            ? 'chapter-chain-writer-selfcheck'
            : (args.operation?.role ?? args.operation?.source ?? 'child')
        : undefined;
    const resolveLiveAncestorGate = (): ReturnType<typeof resolveChildAncestorGate> =>
      resolveChildAncestorGate({
        lane: args.lane,
        sessionMode: getSession(args.session.id)?.permissionMode ?? args.session.permissionMode,
        parentSessionId: args.parentSessionId,
        sessionParentId: args.session.parentId,
        lookup: getSession,
      });
    const resolveVisibleTools = () => {
      const ancestorGate = resolveLiveAncestorGate();
      if (ancestorGate.blocked) throw new Error(`native-tool-visibility:${ancestorGate.reason}`);
      const currentSkill = getCurrentActiveSkill();
      const underlyingMethodologyKind = state.activeMethodology?.kind;
      const pinnedToolIds = buildActiveSkillPinnedToolIds(currentSkill, {
        ...(underlyingMethodologyKind !== undefined ? { underlyingMethodologyKind } : {}),
      });
      const baseTools =
        args.progressiveCandidatePool && args.progressiveCandidatePool.length > 0
          ? resolveGatewayProgressiveTools(args.sessionId, {
              tools: args.progressiveCandidatePool,
              ...(pinnedToolIds?.length ? { pinnedToolIds } : {}),
            })
          : args.tools;
      return filterToolsForPolicy({
        tools: baseTools,
        sessionMode: ancestorGate.effectiveMode,
        activeSkillName: currentSkill?.name,
        activeSkillAllowedTools: currentSkill?.allowedTools,
        activeSkillPermission: currentSkill?.permission,
        activeSkillKind: currentSkill?.kind,
        ...(underlyingMethodologyKind !== undefined ? { underlyingMethodologyKind } : {}),
        creationMode: args.session.creationMode,
        sessionRole: bridgeSessionRole,
        ...(args.explicitAgentAllowedTools
          ? { explicitAgentAllowedTools: args.explicitAgentAllowedTools }
          : {}),
        ...(bridgeWorkflowId !== undefined ? { workflowId: bridgeWorkflowId } : {}),
      });
    };
    const roundPendingSnapshot = new Map<string, boolean>();
    const roundSeenNames = new Map<string, Set<string>>();
    const exemptGateHoldRounds = new Set<string>();
    const pathologyGuards = createAgentPathologyGuards();
    const threePointTrace = getSharedRuntimeThreePointTrace();
    const seenToolRoundIds = new Set<string>();
    const ACP_TOOL_CALL_MARKER = ':acp:tool:';
    let activeToolEpochKey: string | undefined;
    let fallbackEpochSeq = 0;
    const resolveToolEpochKey = (call: PiNativeToolCall): string => {
      const markerIdx = call.callId.indexOf(ACP_TOOL_CALL_MARKER);
      if (markerIdx > 0 && markerIdx + ACP_TOOL_CALL_MARKER.length < call.callId.length) {
        const prefix = call.callId.slice(0, markerIdx);
        const epochPrefix = `${args.requestId}:epoch:`;
        if (
          prefix === args.requestId ||
          (prefix.startsWith(epochPrefix) && /^\d+$/.test(prefix.slice(epochPrefix.length)))
        ) {
          return prefix;
        }
      }
      const sourceId = call.sourceMessageId?.trim();
      if (sourceId) return sourceId;
      fallbackEpochSeq += 1;
      return `${args.requestId}:call:${fallbackEpochSeq}`;
    };
    const advanceToolRoundProgress = (call: PiNativeToolCall): void => {
      const nextEpochKey = resolveToolEpochKey(call);
      if (activeToolEpochKey !== undefined && nextEpochKey !== activeToolEpochKey) {
        const np = pathologyGuards.noProgress.recordRound({
          hasNewToolOutcome: state.currentToolRoundHadProgress,
          epochKey: activeToolEpochKey,
        });
        if (np.status === 'stalled' && np.message) {
          state.pathologyConvergenceTriggered = true;
          state.pendingPathologyConvergenceNote = np.message;
          logger.warn(
            { sessionId: args.sessionId, stallRounds: np.stallRounds },
            'agent pathology guard detected no-progress stall',
          );
        }
        state.currentToolRoundHadProgress = false;
      }
      activeToolEpochKey = nextEpochKey;
    };
    const externalMode = await ports.resolveExternalTurnMode?.(
      args.modelRef,
      resolveVisibleTools().length > 0,
    );
    if (externalMode === undefined && !args.operation) {
      await requireNativeDialogue(args.session.projectPath, [args.modelRef]);
    } else if (
      externalMode !== undefined &&
      !(await supportsExternalForProject(ports, args.modelRef, args.session.projectPath))
    ) {
      throw new NativeAgentLoopUnavailableError(
        'model-unsupported',
        'cli-native-capability-unavailable',
      );
    }
    const candidateDefinitions =
      args.progressiveCandidatePool && args.progressiveCandidatePool.length > 0
        ? args.progressiveCandidatePool
        : args.tools;
    const toolCandidates = structuredClone(
      args.toolCandidates ?? candidateDefinitions.map(projectToolSpecForNative),
    );
    if (externalMode === 'text-only') {
      args = {
        ...args,
        tools: [],
        progressiveCandidatePool: undefined,
        requirePresentResult: false,
      };
    }
    const executeTool = async (call: PiNativeToolCall): Promise<PiNativeToolExecutionResult> => {
      assertCarrierCurrent();
      await refreshChildWorkbenchPolicy();
      const ancestorGate = resolveLiveAncestorGate();
      if (ancestorGate.blocked) {
        return {
          output: `Error: child tool execution blocked — ${ancestorGate.reason}`,
          isError: true,
        };
      }
      const toolCtx = buildNativeLiveToolContext({
        args,
        call,
        ports,
        nativeTurnReference,
        ephemeralCarrier,
        solverScopeFor,
        skillExecutor: runtime,
        questionChannel,
      });
      if (!roundPendingSnapshot.has(call.sourceMessageId))
        roundPendingSnapshot.set(call.sourceMessageId, questionChannel.hasPending(args.sessionId));
      const seen = roundSeenNames.get(call.sourceMessageId) ?? new Set<string>();
      roundSeenNames.set(call.sourceMessageId, seen);
      seen.add(call.toolName);
      if (
        call.toolName === 'present_result' &&
        externalMode === undefined &&
        !args.completionRepair &&
        !(args.autoContinueDepth && args.autoContinueDepth > 0)
      ) {
        const sourceContent = await readSourceAssistant(call.sourceMessageId);
        if (sourceContent !== undefined && sourceContent.trim().length === 0) {
          return {
            output:
              'Error: present_result 调用被拒绝——本条消息未包含任何呈现给用户的回复正文（消息文本为空，思考过程对用户不可见）。请直接将你要呈现给用户的完整回复文字作为消息正文输出，并在同一条消息中调用 present_result 收尾。',
            isError: true,
          };
        }
      }
      if (call.sourceMessageId) seenToolRoundIds.add(call.sourceMessageId);
      advanceToolRoundProgress(call);
      const traceCallId = `${args.sessionId}:${call.callId}`;
      const chainRunId = currentChainNodeScope()?.chainRunId;
      threePointTrace.recordStarted({
        callId: traceCallId,
        toolOrOperation: call.toolName,
        sessionId: args.sessionId,
        ...(chainRunId ? { runId: chainRunId } : {}),
        ...(args.operation?.role ? { nodeId: args.operation.role } : {}),
        idempotencyKey: `${args.sessionId}:${call.sourceMessageId || 'turn'}:${call.callId}`,
      });
      const repeatedVerdict = pathologyGuards.repeatedToolCall.record(
        call.toolName,
        call.args ?? {},
      );
      if (repeatedVerdict.status === 'halt_tool') {
        state.pathologyConvergenceTriggered = true;
        logger.warn(
          { sessionId: args.sessionId, toolName: call.toolName, count: repeatedVerdict.count },
          'agent pathology guard halted repeated tool call',
        );
        threePointTrace.recordExecutorReturned(traceCallId, {
          outcome: 'halted',
          errorMessage: repeatedVerdict.message,
        });
        threePointTrace.recordReceiptPersisted(traceCallId, { outcome: 'halted' });
        return {
          output: `Error: ${repeatedVerdict.message}`,
          isError: true,
          metadata: {
            ok: false,
            pathologyGuard: 'repeated_tool_halt',
            count: repeatedVerdict.count,
          },
        };
      }
      const researchResults: Array<{ toolId: string; params: unknown; result: ToolResult }> = [];
      let dispatched: Awaited<ReturnType<typeof dispatchNativeToolCall>>;
      try {
        dispatched = await dispatchNativeToolCall({
          ctx,
          args,
          call,
          toolCtx,
          nativeTurnReference,
          ephemeralCarrier,
          assertCarrierCurrent,
          solverScopeFor: deps.solverScopeFor,
          capturedConsultCtx,
          ancestorGate,
          bridgeSessionRole,
          bridgeWorkflowId,
          state,
          getCurrentActiveSkill,
          isMethodologyHistorySynced,
          roundPendingSnapshot,
          seen,
          resolveVisibleTools,
          executeTool,
          resolveTools,
          prepareSolverTools,
          researchResults,
        });
      } catch (dispatchErr) {
        threePointTrace.recordExecutorReturned(traceCallId, {
          outcome: isAbortError(dispatchErr) ? 'aborted' : 'error',
          errorMessage: dispatchErr instanceof Error ? dispatchErr.message : String(dispatchErr),
        });
        throw dispatchErr;
      }
      return postProcessNativeToolDispatch({
        args,
        call,
        dispatched,
        ephemeralCarrier,
        traceCallId,
        repeatedVerdict,
        researchResults,
        exemptGateHoldRounds,
        seenToolRoundIds,
        pathologyGuards,
        threePointTrace,
        hasPendingQuestion: () => questionChannel.hasPending(args.sessionId),
        state,
      });
    };
    const resolveTools = async () => {
      assertCarrierCurrent();
      await refreshChildWorkbenchPolicy();
      if (
        args.shouldStripToolsForFinalRound?.() === true ||
        (args.lane === 'child' &&
          pathologyGuards.finalizationReserve.currentPhase === 'hard_finalize')
      ) {
        return [];
      }
      return resolveVisibleTools().map(projectToolSpecForNative);
    };
    const prepareSolverTools: NativeSolverTools = (input) =>
      prepareNativeSolverTools(
        {
          session: args.session,
          candidateDefinitions,
          spawnDepth: args.spawnDepth,
          readContext: args.readContext,
          workbenchParentSessionId: input.ref.operation.sessionId,
        },
        input,
      );
    return {
      args,
      ports,
      externalMode,
      toolCandidates,
      executeTool,
      resolveTools,
      prepareSolverTools,
      refreshChildWorkbenchPolicy,
      resolveVisibleTools,
      clearNonMethodologyActiveSkill() {
        state.activeOverlay = undefined;
        if (!clearActiveSkill(args.session, { onlyNonMethodology: true })) return;
        persistSessionTranscriptIfPresent(
          args.session,
          'clearNonMethodologyActiveSkill: failed to persist activeSkillCleared tombstone',
        );
      },
      get presentedResult() {
        return state.presentedResult;
      },
      get activeSkillKind() {
        return getCurrentActiveSkill()?.kind;
      },
      pathologyGuards,
      threePointTrace,
      markPathologyConvergence(note?: string) {
        state.pathologyConvergenceTriggered = true;
        if (note) state.pendingPathologyConvergenceNote = note;
      },
      hasPathologyStop() {
        return state.pathologyConvergenceTriggered;
      },
    };
  };
}
