import { randomUUID } from 'node:crypto';
import { addMessage } from '../../agent/session';
import { readActiveSkillMetadata, type ActiveSkillMetadata } from '../activeSkillState';
import { buildEndMethodologyToolResult } from '../../tool/end-methodology';
import { logger } from '../../logger';
import { type PiNativeToolCall, type PiNativeToolExecutionResult } from '@closure/shared-contracts';
import {
  UNIFIED_FACADE_TOOLS,
  linkResearchArchiveDispatchResult,
} from '../../nodes/research-archive-dependencies';
import { type ToolResult } from '../../types';
import { isActiveSkillEndMetadata } from '../methodologyDiscipline';
import { type createAgentPathologyGuards } from '../agentPathologyGuards';
import {
  EXECUTION_GRANT_GATE_GUIDANCE,
  MAX_EXEMPT_GATE_HOLD_ROUNDS,
  READ_CONTEXT_GATE_GUIDANCE,
  classifyAuthorScopeGateHold,
  type AuthorScopeGateHoldKind,
} from './nativeDialogueGateHelpers';
import { type getSharedRuntimeThreePointTrace } from './runtimeThreePointTrace';
import type { NativeDialogueToolBridgeArgs } from './types/runtimeOptionsAndLeaderTypes';

export interface ActiveSkillBridgeState {
  activeMethodology: ActiveSkillMetadata | undefined;
  activeOverlay: ActiveSkillMetadata | undefined;
  pendingMidTurnMethodologyCallId: string | undefined;
  presentedResult: boolean;
  currentToolRoundHadProgress: boolean;
  lastToolOutcomeSignature: string | undefined;
  pendingPathologyConvergenceNote: string | undefined;
  pathologyConvergenceTriggered: boolean;
  fallbackGateHoldCount: number;
}

export function postProcessNativeToolDispatch(input: {
  args: NativeDialogueToolBridgeArgs;
  call: PiNativeToolCall;
  dispatched: {
    content: string;
    toolResults?: Array<{
      toolCallId: string;
      toolName: string;
      output: string;
      modelImages?: ToolResult['modelImages'];
      metadata?: Record<string, unknown>;
    }>;
    _terminal?: boolean;
  };
  ephemeralCarrier: boolean;
  traceCallId: string;
  repeatedVerdict: ReturnType<
    ReturnType<typeof createAgentPathologyGuards>['repeatedToolCall']['record']
  >;
  researchResults: Array<{ toolId: string; params: unknown; result: ToolResult }>;
  exemptGateHoldRounds: Set<string>;
  seenToolRoundIds: Set<string>;
  pathologyGuards: ReturnType<typeof createAgentPathologyGuards>;
  threePointTrace: ReturnType<typeof getSharedRuntimeThreePointTrace>;
  hasPendingQuestion: () => boolean;
  state: ActiveSkillBridgeState;
}): PiNativeToolExecutionResult {
  const {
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
    hasPendingQuestion,
    state,
  } = input;

  for (const toolResult of dispatched.toolResults ?? []) {
    if (toolResult.metadata?.presentResult) state.presentedResult = true;
    if (isActiveSkillEndMetadata(toolResult.metadata)) {
      const prevMeta = toolResult.metadata as
        | { summary?: string; artifacts?: string[] }
        | undefined;
      const liveEndResult = buildEndMethodologyToolResult({
        summary: typeof prevMeta?.summary === 'string' ? prevMeta.summary : undefined,
        artifacts: Array.isArray(prevMeta?.artifacts) ? prevMeta.artifacts : undefined,
        hasOverlay: state.activeOverlay !== undefined,
        overlayName: state.activeOverlay?.name,
        hasMethodology: state.activeMethodology !== undefined,
        methodologyName: state.activeMethodology?.name,
      });
      toolResult.output = liveEndResult.output;
      toolResult.metadata = liveEndResult.metadata;
      if (dispatched.toolResults?.length === 1) {
        dispatched.content = liveEndResult.output;
      }
      const exitedKind = (liveEndResult.metadata as { exitedKind?: unknown } | undefined)
        ?.exitedKind;
      if (exitedKind === 'methodology') {
        state.activeOverlay = undefined;
        state.activeMethodology = undefined;
        state.pendingMidTurnMethodologyCallId = undefined;
      } else if (exitedKind === 'overlay' || state.activeOverlay !== undefined) {
        state.activeOverlay = undefined;
      } else {
        state.activeMethodology = undefined;
        state.pendingMidTurnMethodologyCallId = undefined;
      }
      continue;
    }
    const nextActiveSkill = readActiveSkillMetadata(toolResult.metadata);
    if (nextActiveSkill) {
      if (nextActiveSkill.kind === 'methodology') {
        state.activeMethodology = nextActiveSkill;
        state.activeOverlay = undefined;
        state.pendingMidTurnMethodologyCallId = call.callId;
      } else {
        state.activeOverlay = nextActiveSkill;
      }
    }
  }

  if (ephemeralCarrier && dispatched.toolResults?.length) {
    addMessage(args.sessionId, {
      id: randomUUID(),
      role: 'tool',
      content: dispatched.content,
      toolResults: dispatched.toolResults,
      createdAt: Date.now(),
    });
  }

  const firstResult = dispatched.toolResults?.[0];
  const rawHasToolError =
    dispatched.content.startsWith('Error:') ||
    dispatched.toolResults?.some((tr) => tr.metadata?.ok === false) === true;
  const isColdStart =
    firstResult?.metadata?.coldStartNoChapters === true ||
    dispatched.toolResults?.some((tr) => tr.metadata?.coldStartNoChapters === true) === true;
  const metaOf = (m?: Record<string, unknown>) =>
    isColdStart ? { ...(m ?? {}), coldStartNoChapters: true } : m;
  let gateKind: AuthorScopeGateHoldKind | null = classifyAuthorScopeGateHold(
    dispatched.content,
    metaOf(firstResult?.metadata),
    rawHasToolError,
  );
  for (const tr of !gateKind && dispatched.toolResults ? dispatched.toolResults : []) {
    gateKind = classifyAuthorScopeGateHold(tr.output, metaOf(tr.metadata), rawHasToolError);
    if (gateKind) break;
  }
  let exemptGateHold = false;
  if (gateKind !== null) {
    if (call.sourceMessageId) {
      if (exemptGateHoldRounds.has(call.sourceMessageId)) exemptGateHold = true;
      else if (exemptGateHoldRounds.size < MAX_EXEMPT_GATE_HOLD_ROUNDS) {
        exemptGateHoldRounds.add(call.sourceMessageId);
        exemptGateHold = true;
      }
    } else {
      state.fallbackGateHoldCount += 1;
      exemptGateHold = state.fallbackGateHoldCount <= MAX_EXEMPT_GATE_HOLD_ROUNDS;
    }
  }
  const isReadonlyFinalRoundGuidance =
    firstResult?.metadata?.reason === 'readonly-final-round-tools-disabled' ||
    firstResult?.metadata?.readonlyFinalRoundGuidance === true ||
    dispatched.toolResults?.some(
      (tr) =>
        tr.metadata?.reason === 'readonly-final-round-tools-disabled' ||
        tr.metadata?.readonlyFinalRoundGuidance === true,
    ) === true;
  const hasToolError = exemptGateHold || isReadonlyFinalRoundGuidance ? false : rawHasToolError;
  threePointTrace.recordExecutorReturned(traceCallId, {
    outcome: rawHasToolError ? 'error' : 'ok',
    ...(rawHasToolError ? { errorMessage: dispatched.content.slice(0, 240) } : {}),
  });
  const outcomeSig = `${call.toolName}:${rawHasToolError ? 'err' : 'ok'}:${dispatched.content.length}:${dispatched.content.slice(0, 80)}:${dispatched.content.slice(-80)}`;
  if (
    !rawHasToolError &&
    repeatedVerdict.status === 'ok' &&
    outcomeSig !== state.lastToolOutcomeSignature
  ) {
    state.currentToolRoundHadProgress = true;
    state.lastToolOutcomeSignature = outcomeSig;
  }
  let responseOutput = dispatched.content;
  if (gateKind === 'read-context' && !responseOutput.includes('ask_author')) {
    responseOutput = `${responseOutput.trimEnd()}\n\n${READ_CONTEXT_GATE_GUIDANCE}`;
  } else if (
    gateKind === 'execution-grant' &&
    !responseOutput.includes('workbench_request_execution')
  ) {
    responseOutput = `${responseOutput.trimEnd()}\n\n${EXECUTION_GRANT_GATE_GUIDANCE}`;
  }
  const authorWaiting =
    args.enableQuestionChannel !== false && call.toolName === 'ask_author' && hasPendingQuestion();
  const terminal = dispatched._terminal === true;
  if (!terminal && !authorWaiting) {
    if (repeatedVerdict.status === 'warn' && repeatedVerdict.message) {
      logger.warn(
        { sessionId: args.sessionId, toolName: call.toolName, count: repeatedVerdict.count },
        'agent pathology guard soft-warned repeated tool call',
      );
      responseOutput = `${responseOutput.trimEnd()}\n\n${repeatedVerdict.message}`;
    }
    if (args.maxRounds !== undefined && args.maxRounds >= 4) {
      const fin = pathologyGuards.finalizationReserve.observe({
        usedSteps: seenToolRoundIds.size,
        maxSteps: args.maxRounds,
      });
      if (fin.newlyEntered && fin.instruction) {
        logger.info(
          {
            sessionId: args.sessionId,
            phase: fin.phase,
            usedSteps: seenToolRoundIds.size,
            maxSteps: args.maxRounds,
          },
          'agent finalization reserve threshold reached',
        );
        responseOutput = `${responseOutput.trimEnd()}\n\n${fin.instruction}`;
      }
    }
    if (state.pendingPathologyConvergenceNote) {
      responseOutput = `${responseOutput.trimEnd()}\n\n${state.pendingPathologyConvergenceNote}`;
      state.pendingPathologyConvergenceNote = undefined;
    }
  }
  args.observeToolExecution?.({
    toolName: call.toolName,
    ...(call.args !== undefined ? { args: call.args } : {}),
    inputSummary: (() => {
      const raw = JSON.stringify(call.args ?? {});
      return raw.length > 200 ? `${raw.slice(0, 200)}…` : raw;
    })(),
    resultCount: responseOutput.length,
    status: rawHasToolError ? 'error' : 'ok',
  });
  const response: PiNativeToolExecutionResult = {
    output: responseOutput,
    ...(firstResult?.modelImages === undefined ? {} : { modelImages: firstResult.modelImages }),
    isError: hasToolError,
    ...(firstResult?.metadata !== undefined ? { metadata: firstResult.metadata } : {}),
    ...(terminal ? { terminal: true } : {}),
    ...(authorWaiting ? { authorWaiting: true } : {}),
  };
  if (researchResults.length === 1 && dispatched.toolResults?.length === 1) {
    const actual = researchResults[0]!;
    if (
      actual.toolId === call.toolName &&
      firstResult?.toolName === call.toolName &&
      firstResult.toolCallId === call.callId
    )
      linkResearchArchiveDispatchResult(
        call.toolName,
        UNIFIED_FACADE_TOOLS.has(call.toolName) ? (call.args ?? {}) : actual.params,
        actual.result,
        response,
      );
  }
  return response;
}
