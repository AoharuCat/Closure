import { SEARCH_BOOST_ROLES } from '../../tool/searchBoostParallel';
import { executeModelToolCall } from '../../gateway/pipeline';
import {
  ARCHIVE_QUERY_TOOLS,
  UNIFIED_FACADE_TOOLS,
} from '../../nodes/research-archive-dependencies';
import {
  withChainConsultationContext,
  type ChainConsultationContext,
} from '../../tool/chain-consultation-tools';
import {
  countAnsweredAskAuthors,
  countMethodologyAnsweredAskAuthors,
  hasMethodologyUnansweredAskAuthor,
  hasUnansweredAskAuthor,
} from '../methodologyDiscipline';
import type { ActiveSkillMetadata } from '../activeSkillState';
import type { PiNativeToolCall, PiNativeToolExecutionResult } from '@closure/shared-contracts';
import type { ToolContext, ToolDefinition, ToolResult } from '../../types';
import type {
  NativeDialogueToolBridgeArgs,
  NativeSolverTools,
  ResearchReportOwner,
  SolverToolScope,
  WorkflowRuntimeContext,
} from './types/runtimeOptionsAndLeaderTypes';
import type { ActiveSkillBridgeState } from './nativeToolDispatchPostProcess';

export async function dispatchNativeToolCall(input: {
  ctx: WorkflowRuntimeContext;
  args: NativeDialogueToolBridgeArgs;
  call: PiNativeToolCall;
  toolCtx: ToolContext;
  nativeTurnReference: Readonly<{ sessionId: string; originalRequestId: string }>;
  ephemeralCarrier: boolean;
  assertCarrierCurrent: () => void;
  solverScopeFor: (sessionId: string) => SolverToolScope | undefined;
  capturedConsultCtx: ChainConsultationContext | undefined;
  ancestorGate: { blocked: boolean; effectiveMode?: any };
  bridgeSessionRole: 'primary' | 'child';
  bridgeWorkflowId: string | undefined;
  state: ActiveSkillBridgeState;
  getCurrentActiveSkill: () => ActiveSkillMetadata | undefined;
  isMethodologyHistorySynced: () => boolean;
  roundPendingSnapshot: Map<string, boolean>;
  seen: Set<string>;
  resolveVisibleTools: () => ToolDefinition[];
  executeTool: (call: PiNativeToolCall) => Promise<PiNativeToolExecutionResult>;
  resolveTools: () => Promise<any>;
  prepareSolverTools: NativeSolverTools;
  researchResults: Array<{ toolId: string; params: unknown; result: ToolResult }>;
}) {
  const {
    ctx,
    args,
    call,
    toolCtx,
    nativeTurnReference,
    ephemeralCarrier,
    assertCarrierCurrent,
    solverScopeFor,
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
  } = input;

  const dispatch = () => {
    const runToolCall = () =>
      executeModelToolCall({
        call: {
          id: call.callId,
          name: call.toolName,
          arguments: JSON.stringify(call.args ?? {}),
        },
        ctx: toolCtx,
        visibleTools: resolveVisibleTools().map((tool) =>
          !(ARCHIVE_QUERY_TOOLS.has(tool.id) || UNIFIED_FACADE_TOOLS.has(tool.id))
            ? tool
            : {
                ...tool,
                execute: async (params, context) => {
                  const result = await tool.execute(params, context);
                  researchResults.push({ toolId: tool.id, params, result });
                  return result;
                },
              },
        ),
        sessionMode: ancestorGate.blocked ? undefined : ancestorGate.effectiveMode,
        ...(() => {
          const currentSkill = getCurrentActiveSkill();
          const hasUnderlyingMethodology =
            state.activeOverlay !== undefined && state.activeMethodology !== undefined;
          const historySynced = isMethodologyHistorySynced();
          const effectiveAllowedTools =
            bridgeSessionRole === 'child' && currentSkill?.kind !== 'methodology'
              ? undefined
              : currentSkill?.allowedTools;
          return {
            activeSkill: {
              allowedTools: effectiveAllowedTools,
              permission: currentSkill?.permission,
              kind: currentSkill?.kind,
              produces: currentSkill?.produces,
              ...(hasUnderlyingMethodology
                ? {
                    underlyingMethodologyKind: 'methodology' as const,
                    underlyingMethodologyProduces: state.activeMethodology?.produces,
                  }
                : {}),
            },
            methodology: {
              pendingQuestionAtDispatch: roundPendingSnapshot.get(call.sourceMessageId) === true,
              batchHasAskAuthor: seen.has('ask_author'),
              historyHasUnansweredAskAuthor: historySynced
                ? hasUnderlyingMethodology
                  ? hasMethodologyUnansweredAskAuthor(args.session.messages)
                  : hasUnansweredAskAuthor(args.session.messages)
                : false,
              answeredAskAuthorCount: historySynced
                ? hasUnderlyingMethodology
                  ? countMethodologyAnsweredAskAuthors(args.session.messages)
                  : countAnsweredAskAuthors(args.session.messages)
                : 0,
            },
          };
        })(),
        sessionId: args.sessionId,
        sessionRole: bridgeSessionRole,
        ...(bridgeWorkflowId !== undefined ? { workflowId: bridgeWorkflowId } : {}),
        sourceMessageId: call.sourceMessageId,
        callIndex: call.callIndex,
      });
    return capturedConsultCtx
      ? withChainConsultationContext(capturedConsultCtx, runToolCall)
      : runToolCall();
  };

  const dispatchReport = async () => {
    if (call.toolName !== 'dispatch_researcher') return dispatch();
    let active = true;
    const owner: ResearchReportOwner = {
      sessionId: args.sessionId,
      operation: {
        projectPath: args.session.projectPath,
        sessionId: nativeTurnReference.sessionId,
        originalRequestId: nativeTurnReference.originalRequestId,
      },
      toolOccurrence: toolCtx.nativeTurnReference!.toolOccurrence!,
      abort: toolCtx.abort,
      assertCurrent() {
        assertCarrierCurrent();
        toolCtx.abort.throwIfAborted();
        if (!active) throw new Error('native-research-report-dispatch-ended');
      },
      memberAttempts: { [SEARCH_BOOST_ROLES.searcher]: 0, [SEARCH_BOOST_ROLES.summarizer]: 0 },
    };
    try {
      return await ctx.researchReportDispatch.run(
        {
          original: toolCtx.nativeTurnReference!,
          owner,
          tools: { executeTool, resolveTools, prepareSolverTools },
        },
        dispatch,
      );
    } finally {
      active = false;
    }
  };

  return ephemeralCarrier && solverScopeFor(args.sessionId)
    ? ctx.solverDispatch.run(
        {
          sessionId: args.sessionId,
          origin: Object.freeze({
            sessionId: nativeTurnReference.sessionId,
            originalRequestId: nativeTurnReference.originalRequestId,
            requireNativeParent: true,
            toolOccurrence: toolCtx.nativeTurnReference!.toolOccurrence,
          }),
        },
        dispatchReport,
      )
    : dispatchReport();
}
