import { resolveVerifiedContextWindowTokens } from '../../../cocreationRuntimeHooks';
import * as localOnlyAdapters from '@closure/pi-runtime-host/runtime/modelGateway/localOnlyAdapters';
import { createNativeChapterSourceValidator } from '../../../nativeChapterSourceReceipt';
import { currentChatgptPlanTurn } from '@closure/pi-runtime-host/runtime/piDurable/chatgptPlanNative';
import { resolveAssignmentProviderId } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { ATLAS_SYNC_RECIPE_REVISION } from '../../nativeAtlasSyncReview';
import {
  nativeVisionIntake,
  OPERATION_REVISION,
  parseNativeOperationSnapshot,
  readNativeOperationCapture,
  VISION_ROLE_REVISION,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import {
  readRecoveredAuthorQuestion,
  RECOVERED_QUESTION_REVISION,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeRecoveredQuestion';
import { sameRunBudgetBindingBlock } from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import {
  readWorkbenchChildRound,
  WORKBENCH_CHILD_ROUND_ACTION_REVISION,
  WORKBENCH_CHILD_ROUND_BUDGET_REVISION,
  WORKBENCH_CHILD_ROUND_REVISION,
  workbenchChildRoundRequestId,
} from '@closure/pi-runtime-host/runtime/piDurable/workbenchChildRounds';
import { buildVerifiedGatewayModelInput } from '../hostRuntimeHelpers';
import { hasRootInteractiveDialogueTool } from '@closure/pi-runtime-host/runtime/piDurable/dialogueHost/hostTurnHelpers';
import type { TurnOutcome } from '../types/internalHostState';
import { nativeId, permitsNativeMode, sessionRefusal } from '../types/ownerGuards';
import {
  type PiNativeGenerationControls,
  type PiNativeOperationRef,
  type PiNativeToolExecute,
  type PiNativeTurnInput,
  type PiNativeTurnResult,
  piNativeUserContentSchema,
  type PiRunBudgetBindingBlock,
  workbenchChildRoundTargetSchema,
  WORKSPACE_DIRECTORY_NAME,
} from '@closure/shared-contracts';
import type { Conversation, ConversationId } from '@earendil-works/pi-durable';
import { join } from 'node:path';
import { access } from 'node:fs/promises';
import type { DomainPortsDeps } from './domainPortsDeps';
import {
  formatNativeMethodologyKeepAliveSystemBlock,
  NATIVE_METHODOLOGY_KEEPALIVE_HEADER,
  resolveNativeActiveMethodologyKeepAlive,
} from './methodologyKeepAlive';
import { prepareNativeTurnAuthorCapture } from './nativeTurnAuthorCapture';

export async function prepareNativeTurnExecution(
  deps: DomainPortsDeps,
  initialInput: PiNativeTurnInput,
) {
  let input = initialInput;
  const {
    actor,
    assertProject,
    ensureHost,
    exactOperationBindingInTx,
    mutable,
    projectPath,
    readNativeAuthorityChainInTx,
    readNativeBranchBudgetInTx,
    readOperationSourceReceiptsInTx,
    resolveConversation,
  } = deps.kernel;
  const {
    enhancedConversationIntakes,
    enhancedConversationService,
    prepareEnhancedDialoguePreflight,
    readSessionWitness,
    safetyRefusalFallbackConversations,
  } = deps.enhanced;
  const { partitionNativeMcpTools } = deps.tools;
  input = localOnlyAdapters.nativeInputForProject(input, 'native-turn');
  if (Object.hasOwn(input.sourceRevisions ?? {}, ATLAS_SYNC_RECIPE_REVISION))
    return { status: 'error' as const, error: 'native-atlas-sync-reserved-recipe' };
  input = { ...input, userContent: piNativeUserContentSchema.parse(input.userContent) };
  const authorCapture =
    input.operationCapture === undefined
      ? undefined
      : readNativeOperationCapture(input.operationCapture, projectPath);
  const vision =
    authorCapture === undefined ? nativeVisionIntake(input) : authorCapture.roles.vision;
  input = {
    ...input,
    sourceRevisions: {
      ...input.sourceRevisions,
      ...(vision === undefined ? {} : { [VISION_ROLE_REVISION]: JSON.stringify(vision) }),
    },
  };
  assertProject(input.projectPath);
  if (input.abort.aborted) return { status: 'aborted' as const };
  if (
    input.followUpOfRequestId !== undefined &&
    mutable.state === undefined &&
    !(await access(
      join(projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite'),
    ).then(
      () => true,
      () => false,
    ))
  ) {
    return { status: 'error' as const, error: 'native-follow-up-original-unavailable' };
  }
  const host = await ensureHost();
  if (input.modelRef === undefined) {
    return { status: 'error' as const, error: 'model-unconfigured' };
  }
  let conversation: Conversation;
  if (input.followUpOfRequestId === undefined)
    conversation = await resolveConversation(host, 'session', input.sessionId);
  else {
    try {
      const witness = await readSessionWitness(host, input.sessionId, input.sourceRevisions);
      const existing = await host.runtime.harness.conversation(
        nativeId(witness.conversationId) as ConversationId,
        host.context,
      );
      if (existing === undefined)
        return { status: 'error' as const, error: 'native-follow-up-original-unavailable' };
      conversation = existing;
    } catch (error) {
      return {
        status: 'error' as const,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }
  if (input.recoveredAuthorQuestion !== undefined) {
    if (input.followUpOfRequestId !== undefined)
      return {
        status: 'error' as const,
        error: 'native-author-question-recovery-old-continuation-refused',
      };
    try {
      const question = await host.runtime.adapter.transactionSyncQueued((tx) =>
        readRecoveredAuthorQuestion(tx, {
          projectPath,
          sessionId: input.sessionId,
          conversationId: String(conversation.id),
          requestId: input.requestId,
          reference: input.recoveredAuthorQuestion!,
        }),
      );
      input = {
        ...input,
        sourceRevisions: {
          ...input.sourceRevisions,
          [RECOVERED_QUESTION_REVISION]: question.revision,
        },
      };
    } catch (error) {
      return {
        status: 'error' as const,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }
  let branchParent: string | undefined;
  let branchBudget: PiRunBudgetBindingBlock | undefined;
  try {
    branchParent = await host.runtime.adapter.transactionSyncQueued((tx) => {
      const chain = readNativeAuthorityChainInTx(
        host,
        tx,
        String(conversation.id),
        undefined,
        true,
      );
      if (chain.length === 0) return undefined;
      // A new turn may narrow current source permissions, never revive a historical grant.
      for (const ancestor of chain) {
        const verdict = host.runtime.authority.adjudicateInTx(
          tx,
          'conversation',
          ancestor.scopeId,
          {
            actor,
            expectedProjectPath: projectPath,
            ...(input.role === undefined ? {} : { expectedRole: input.role }),
            ...(input.media === undefined ? {} : { requestedMedia: input.media }),
          },
        );
        if (!verdict.ok) return sessionRefusal(`native-session-parent-${verdict.code}`);
        if (!permitsNativeMode(verdict.binding.permissions, input.permissionMode))
          return sessionRefusal('native-session-parent-policy-denied');
      }
      const origin = readNativeBranchBudgetInTx(tx, {
        conversationId: String(conversation.id),
      });
      branchBudget = origin.block;
      return origin.parentConversationId ?? chain[0].scopeId;
    });
  } catch (error) {
    return {
      status: 'error' as const,
      error: error instanceof Error ? error.message : String(error),
    };
  }
  let childRound: ReturnType<typeof readWorkbenchChildRound> | undefined;
  if (Object.hasOwn(input.sourceRevisions ?? {}, WORKBENCH_CHILD_ROUND_REVISION))
    return { status: 'error' as const, error: 'workbench-child-round-author-action-reserved' };
  if (input.childRoundTarget === undefined && input.childRoundActionId !== undefined)
    return { status: 'error' as const, error: 'workbench-child-round-action-target-required' };
  if (input.childRoundTarget !== undefined) {
    try {
      if (
        typeof input.childRoundActionId !== 'string' ||
        !input.childRoundActionId ||
        input.childRoundActionId.length > 256 ||
        (input.followUpOfRequestId ?? input.requestId) !==
          workbenchChildRoundRequestId(input.childRoundActionId)
      )
        return { status: 'error' as const, error: 'workbench-child-round-stable-action-required' };
      const target = workbenchChildRoundTargetSchema.parse(input.childRoundTarget);
      if (
        target.projectPath !== projectPath ||
        target.leaderSessionId !== input.sessionId ||
        authorCapture === undefined
      )
        return {
          status: 'error' as const,
          error: 'workbench-child-round-author-operation-required',
        };
      childRound = await host.runtime.adapter.transactionSyncQueued((tx) =>
        readWorkbenchChildRound(tx, projectPath, actor, {
          parentSessionId: input.sessionId,
          sessionId: target.sessionId,
          requestId: target.requestId,
          target,
        }),
      );
      await host.runtime.adapter.transactionSyncQueued((tx) => {
        const original = exactOperationBindingInTx(host, tx, childRound!.budgetOrigin, 'history');
        if (!sameRunBudgetBindingBlock(original.block, childRound!.block))
          return sessionRefusal('workbench-child-round-accounting-domain-mismatch');
      });
      input = {
        ...input,
        childRoundTarget: target,
        sourceRevisions: {
          ...input.sourceRevisions,
          [WORKBENCH_CHILD_ROUND_REVISION]: JSON.stringify(target),
          [WORKBENCH_CHILD_ROUND_ACTION_REVISION]: input.childRoundActionId,
          [WORKBENCH_CHILD_ROUND_BUDGET_REVISION]: JSON.stringify(childRound.budgetOrigin),
        },
      };
    } catch (error) {
      return {
        status: 'error' as const,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }
  let operationBudget: PiRunBudgetBindingBlock | undefined = branchBudget;
  const generation: PiNativeGenerationControls | undefined = undefined;
  let cap: number | undefined;
  let ordinarySource: Awaited<ReturnType<typeof createNativeChapterSourceValidator>> | undefined;
  const sourcePorts = {
    readOriginalSourceRevisions: async ({ operation }: { operation: PiNativeOperationRef }) =>
      host.runtime.adapter.transactionSyncQueued(
        (tx) => exactOperationBindingInTx(host, tx, operation, 'history').revisions,
      ),
    readReceipts: async (input: {
      operation: PiNativeOperationRef;
      expectedSourceRevisions: Readonly<Record<string, string>>;
    }) =>
      host.runtime.adapter.transactionSyncQueued((tx) =>
        readOperationSourceReceiptsInTx(host, tx, input.operation, input.expectedSourceRevisions),
      ),
  };
  if (authorCapture !== undefined) {
    const capRes = await prepareNativeTurnAuthorCapture({
      deps,
      host,
      conversation,
      input,
      authorCapture,
      branchParent,
      branchBudget,
      childRound,
      sourcePorts,
      operationBudget,
      cap,
      ordinarySource,
    });
    if ('status' in capRes) return capRes;
    input = capRes.input;
    operationBudget = capRes.operationBudget;
    cap = capRes.cap;
    ordinarySource = capRes.ordinarySource;
  }
  if (authorCapture === undefined && input.followUpOfRequestId !== undefined) {
    try {
      const operation = {
        projectPath,
        sessionId: input.sessionId,
        originalRequestId: input.followUpOfRequestId,
      };
      const row = await host.runtime.adapter.get<{ binding_json: string }>(
        'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
        String(conversation.id),
        input.followUpOfRequestId,
      );
      const binding =
        row === undefined
          ? undefined
          : (JSON.parse(row.binding_json) as {
              authority?: { revisions?: Record<string, string> };
            });
      if (binding?.authority?.revisions?.native_chapter_source_basis !== undefined) {
        ordinarySource = await createNativeChapterSourceValidator({
          projectPath,
          operation,
          ...sourcePorts,
        });
        await ordinarySource.validateSource();
      }
    } catch (error) {
      return {
        status: 'error' as const,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }
  if (input.modelRef === undefined)
    return { status: 'error' as const, error: 'model-unconfigured' };
  const frozenOperation =
    input.sourceRevisions?.[OPERATION_REVISION] === undefined
      ? undefined
      : parseNativeOperationSnapshot(input.sourceRevisions[OPERATION_REVISION]);
  const enhancedCapture = frozenOperation?.enhancedGeneration;
  const localDialogueTools = partitionNativeMcpTools(
    host,
    input.toolCandidates ?? input.tools,
  ).local;
  // P0 B-02 + B-05: TVD only runs when an evaluator is configured; without evaluator it
  // degrades to tagged-direct. Keep enhancedRef armed even when local tools need an interactive
  const effectiveTvdMode =
    enhancedCapture?.config.executionMode === 'tvd' && Boolean(enhancedCapture.evaluator);
  const needsInteractiveParentTurn =
    localDialogueTools.length > 0 &&
    effectiveTvdMode &&
    (!input.prepareSolverTools ||
      hasRootInteractiveDialogueTool(input.permissionMode, localDialogueTools));
  const canRouteEnhancedDialogue = Boolean(
    enhancedCapture && frozenOperation?.rootSource === 'dialogue',
  );
  const enhancedRef = canRouteEnhancedDialogue
    ? {
        operation: {
          projectPath,
          sessionId: input.sessionId,
          originalRequestId: input.followUpOfRequestId ?? input.requestId,
        },
        goalKey: `dialogue:${input.followUpOfRequestId ?? input.requestId}`,
      }
    : undefined;
  const promptPlainText =
    typeof input.userContent === 'string'
      ? input.userContent
      : input.userContent.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n');
  const convKey = String(conversation.id);
  const preflightHook =
    enhancedRef && enhancedCapture && !needsInteractiveParentTurn
      ? await prepareEnhancedDialoguePreflight(
          host,
          convKey,
          enhancedRef,
          enhancedCapture,
          promptPlainText,
          input.abort,
        )
      : undefined;
  if (enhancedRef && needsInteractiveParentTurn) {
    await enhancedConversationService(host);
    enhancedConversationIntakes.set(convKey, {
      ref: enhancedRef,
      operation: enhancedRef.operation,
    });
  }
  const hasEnhancedFallbackArmed = Boolean(
    enhancedRef &&
      enhancedCapture?.config.safetyRefusalFallback &&
      !needsInteractiveParentTurn &&
      !(preflightHook?.shouldEnterEnhanced() ?? false),
  );
  if (hasEnhancedFallbackArmed) safetyRefusalFallbackConversations.add(convKey);
  let effectiveSystemPrompt = input.systemPrompt;
  const activeMethodologyKeepAlive = await resolveNativeActiveMethodologyKeepAlive(
    host,
    convKey,
    input.sessionId,
  );
  if (
    activeMethodologyKeepAlive &&
    !effectiveSystemPrompt?.includes(NATIVE_METHODOLOGY_KEEPALIVE_HEADER)
  ) {
    let needsKeepAlive = activeMethodologyKeepAlive.compactedAfterLoad;
    if (!needsKeepAlive && activeMethodologyKeepAlive.entryId !== undefined) {
      try {
        const nativeView = await conversation.context(host.context);
        if (!nativeView.entries.some((e) => Number(e.id) === activeMethodologyKeepAlive.entryId)) {
          needsKeepAlive = true;
        } else if (host.runtime.lcm) {
          const providerId = resolveAssignmentProviderId(
            input.modelRef!.keyId,
            false,
            input.fallbacks,
          );
          const verifiedWindowTokens = resolveVerifiedContextWindowTokens({
            gatewayModel: buildVerifiedGatewayModelInput(host, providerId, input.modelRef!.modelId),
            planHardLimitsContextWindow:
              currentChatgptPlanTurn(convKey)?.registration.hardLimits?.contextWindow,
            modelId: input.modelRef!.modelId,
          });
          const lcmView = await host.runtime.lcm.assembleView(convKey, {
            limits: { maxTokens: verifiedWindowTokens ?? 128_000 },
            overflowStrategy: 'trim-tool-results',
          });
          const targetId = String(activeMethodologyKeepAlive.entryId);
          if (
            lcmView.toolResultsFolded?.includes(targetId) === true ||
            (lcmView.summary !== null && !lcmView.tail.some((item) => item.entryId === targetId))
          ) {
            needsKeepAlive = true;
          }
        }
      } catch {
        /* best-effort LCM inspection */
      }
    }
    if (needsKeepAlive) {
      const keepAliveBlock = formatNativeMethodologyKeepAliveSystemBlock(
        activeMethodologyKeepAlive,
      );
      effectiveSystemPrompt = effectiveSystemPrompt?.trim()
        ? `${effectiveSystemPrompt.trimEnd()}\n\n${keepAliveBlock}`
        : keepAliveBlock;
    }
  }
  const finalStatus: TurnOutcome['status'] = 'error';
  return {
    kind: 'ready' as const,
    host,
    conversation,
    input,
    branchParent,
    operationBudget,
    generation,
    cap,
    ordinarySource,
    frozenOperation,
    enhancedCapture,
    enhancedRef,
    hasEnhancedFallbackArmed,
    needsInteractiveParentTurn,
    convKey,
    preflightHook,
    effectiveSystemPrompt,
  };
}

export type PreparedNativeTurn = Extract<
  Awaited<ReturnType<typeof prepareNativeTurnExecution>>,
  { kind: 'ready' }
>;
