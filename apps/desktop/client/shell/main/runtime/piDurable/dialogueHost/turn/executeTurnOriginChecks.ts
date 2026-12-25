import { canonicalJsonHash, nativeSourceHash } from '@closure/shell-core/core/storeRuntimeCore';
import { resolveCliTurnMode } from '@closure/pi-runtime-host/runtime/cliBridge/consent';
import { resolveModel } from '@closure/pi-runtime-host/runtime/modelGateway/modelResolution';
import {
  currentChatgptPlanTurn,
  PLAN_MAX_OUTPUT,
  planResolvedModel,
  readChatgptPlanHistoryBinding,
  samePlanBinding,
  withNativeChatgptPlanTurn,
} from '@closure/pi-runtime-host/runtime/piDurable/chatgptPlanNative';
import type { GatewayModelHardLimits } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import type { NativeChapterAuthorContinuation } from '@closure/pi-runtime-host/runtime/piDurable/nativeChapterAuthorContinuation';
import { JSON_COMPLETION_ALLOWANCE_REVISION } from '@closure/pi-runtime-host/runtime/piDurable/nativeJsonCompletion';
import { captureNativeToolManifest as captureToolManifest } from '../../nativeOperationTool';
import { sameRunBudgetBindingBlock } from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import { THREE_TOOL_ERROR_ROUNDS } from '@closure/pi-runtime-host/runtime/piDurable/toolErrorRounds';
import {
  type NativeTurnControls,
  type ProjectHostState,
  TOOL_VISIBILITY_REVISION,
  type TurnOutcome,
} from '../types/internalHostState';
import { exactToolSubset, sessionRefusal } from '../types/ownerGuards';
import {
  isCliProtocol,
  type Json,
  type ModelRef,
  type PiRunBudgetBindingBlock,
  type ResolvedModel,
} from '@closure/shared-contracts';
import type { HostKernel } from '../kernel/kernelSessionMappings';
import type { HostEnhancedAndChapterSupport } from '../support/createEnhancedAndChapterSupport';
import type { createTurnHelpers, ExecuteTurnInput } from './turnHelpersAndFollowUp';
import type { createFollowUpReferenceResolver } from './followUpReference';

export function createExecuteTurnOriginChecks(
  kernel: HostKernel,
  enhanced: HostEnhancedAndChapterSupport,
  deps: {
    resolveTurnRunBudget: ReturnType<typeof createTurnHelpers>['resolveTurnRunBudget'];
    resolveFollowUpReference: ReturnType<typeof createFollowUpReferenceResolver>;
    getExecuteTurn: () => (host: ProjectHostState, input: ExecuteTurnInput) => Promise<TurnOutcome>;
  },
) {
  const { actor, now, options, projectPath, readNativeParentsInTx, readOneShotOriginInTx } = kernel;
  const {
    chapterAuthorActive,
    chapterAuthorProof,
    chapterOperationKey,
    readConfiguredOriginInTx,
    readReadonlyFallbackInTx,
  } = enhanced;
  const { resolveTurnRunBudget, resolveFollowUpReference, getExecuteTurn } = deps;

  return async function runExecuteTurnOriginChecks(
    host: ProjectHostState,
    input: ExecuteTurnInput,
  ) {
    const conversationId = String(input.conversation.id);
    if (input.abort.aborted) return { status: 'aborted' as const };
    const existingPlanTurn = () =>
      host.runtime.services.chatgptPlanTurnFor(conversationId) ??
      currentChatgptPlanTurn(conversationId);
    if (existingPlanTurn() === undefined) {
      try {
        const preparation = host.gateway.prepareChatgptPlan?.(input.modelRef, input.abort);
        if (preparation) await preparation;
      } catch (error) {
        if (input.abort.aborted) return { status: 'aborted' as const };
        return {
          status: 'error' as const,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }
    const plan = host.gateway.chatgptPlan(input.modelRef);
    if (plan && existingPlanTurn() === undefined) {
      try {
        if (input.fallbacks?.length || input.externalMode !== undefined)
          throw new Error('chatgpt-plan-fallback-unsupported');
        const history = await host.runtime.adapter.transactionSyncQueued((tx) =>
          readChatgptPlanHistoryBinding(tx, conversationId),
        );
        if (history && !samePlanBinding(history, plan.binding))
          throw new Error('chatgpt-plan-history-selected-registration-mismatch');
        return await withNativeChatgptPlanTurn(
          plan,
          input.abort,
          conversationId,
          history,
          () => getExecuteTurn()(host, input),
          (active) => host.runtime.services.bindChatgptPlanTurn(conversationId, active),
        );
      } catch (error) {
        return {
          status: 'error' as const,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }
    if (plan) {
      const explicit = input.apiOnlyOutputCap ? undefined : input.maxOutputTokens;
      if (
        explicit !== undefined &&
        (!Number.isSafeInteger(explicit) ||
          plan.hardLimits === undefined ||
          explicit < PLAN_MAX_OUTPUT)
      )
        return { status: 'error' as const, error: 'chatgpt-plan-request-output-cap-unsupported' };
      input = { ...input, maxOutputTokens: undefined, apiOnlyOutputCap: undefined };
    }
    const turnStartedAtMs = now();
    // 预中止信号短路：native scheduler abort 只标记 LIVE 任务/撤回 QUEUED 输入——
    // idle conversation 的 abort() 是 no-op，不短路则 submit 照跑整轮（D2 dialogue
    // leaf 证据 2026-10-04：typed aborted、零 dispatch、零工具执行）。
    if (input.abort.aborted) return { status: 'aborted' as const };
    if (input.toolErrorPolicy !== undefined && input.toolErrorPolicy !== THREE_TOOL_ERROR_ROUNDS)
      return { status: 'error' as const, error: 'tool-error-rounds:policy-unsupported' };
    try {
      if (input.toolCandidates !== undefined && typeof input.resolveTools !== 'function')
        throw new Error('tool-refresh-resolver-missing');
      if (input.resolveTools !== undefined && input.toolCandidates === undefined)
        throw new Error('tool-refresh-manifest-missing');
      const candidates = captureToolManifest(input.toolCandidates ?? input.tools);
      input = {
        ...input,
        tools: exactToolSubset(candidates, input.tools),
        ...(input.toolCandidates === undefined ? {} : { toolCandidates: candidates }),
      };
    } catch (error) {
      return {
        status: 'error' as const,
        error: error instanceof Error ? error.message : String(error),
      };
    }
    let configuredModel: ResolvedModel;
    try {
      const resolved = (configuredModel = plan
        ? planResolvedModel(plan, input.modelRef)
        : (options.resolveExternalModel ?? resolveModel)(input.modelRef));
      if (isCliProtocol(resolved.protocol)) {
        const mode = options.resolveExternalTurnMode
          ? await options.resolveExternalTurnMode(
              input.modelRef,
              input.tools.length > 0,
              input.externalMode,
            )
          : resolveCliTurnMode(resolved.protocol, input.tools.length > 0, input.externalMode);
        if (mode === undefined)
          return { status: 'error' as const, error: 'cli-native-turn-mode-unavailable' };
        const mappings = await host.runtime.adapter.all<{ business_id: string }>(
          'SELECT business_id FROM closure_pi_session_map WHERE project_path = ? AND conversation_id = ?',
          projectPath,
          conversationId,
        );
        if (
          mappings.length !== 1 ||
          (input.externalSessionId !== undefined &&
            input.externalSessionId !== mappings[0].business_id)
        )
          return { status: 'error' as const, error: 'cli-native-conversation-map-unqualified' };
        input = {
          ...input,
          ...(input.maxOutputTokens === undefined &&
          resolved.configuredMaxOutputTokens !== undefined
            ? { maxOutputTokens: resolved.configuredMaxOutputTokens }
            : {}),
          externalMode: mode,
          externalSessionId: mappings[0].business_id,
          maxRounds: input.maxRounds ?? (input.lane === 'dialogue' ? 50 : 30),
          ...(mode === 'text-only'
            ? { tools: [], toolCandidates: undefined, resolveTools: undefined }
            : {}),
        };
      } else {
        if (input.externalMode !== undefined)
          return { status: 'error' as const, error: 'cli-native-model-mismatch' };
        if (input.generation?.outputSchema !== undefined)
          return { status: 'error' as const, error: 'native-output-schema-unsupported' };
      }
    } catch (error) {
      return {
        status: 'error' as const,
        error: error instanceof Error ? error.message : String(error),
      };
    }
    // D5：originating-run 预算域解析先于一切共享态变更（含 busy/assignment 检查）——
    // 声明/继承错误 typed 返回零变更（无 authority/identity/activeTurns 写、零 I/O）。
    let originalCancelGeneration: number | undefined;
    let originalValidatedBound: GatewayModelHardLimits | undefined;
    let referencedBudget: PiRunBudgetBindingBlock | undefined;
    let chapterAuthorDeadlineMs: number | undefined;
    let qualifiedVisionRole: ModelRef | undefined;
    if (input.configuredOrigin !== undefined) {
      try {
        const original = await host.runtime.adapter.transactionSyncQueued((tx) => {
          const original = readConfiguredOriginInTx(host, tx, input.configuredOrigin!);
          const proofs = [
            ...new Set(
              (original.lineage ?? [])
                .map((ref) => chapterAuthorActive.get(chapterOperationKey(ref)))
                .filter((proof): proof is NativeChapterAuthorContinuation => proof !== undefined),
            ),
          ];
          if (proofs.length > 1) return sessionRefusal('native-chapter-author-deadline-ambiguous');
          const proof = proofs[0];
          if (proof) {
            const row = tx.getSync<{
              deadline_ms: number | null;
              snapshot_hash: string;
              operation_json: string;
            }>(
              'SELECT deadline_ms,snapshot_hash,operation_json FROM closure_pi_chapter_checkpoints WHERE project_path=? AND parent_session_id=? AND run_id=? AND revision=?',
              projectPath,
              proof.checkpoint.parentSessionId,
              proof.checkpoint.runId,
              proof.checkpoint.revision,
            );
            if (
              !row ||
              row.snapshot_hash !== proof.checkpoint.snapshotHash ||
              nativeSourceHash(JSON.parse(row.operation_json)) !== nativeSourceHash(proof.operation)
            )
              return sessionRefusal('native-chapter-checkpoint-expired');
            chapterAuthorDeadlineMs = row.deadline_ms ?? undefined;
          }
          return original;
        });
        if (
          input.operationBudget === undefined ||
          !sameRunBudgetBindingBlock(original.block, input.operationBudget)
        )
          return { status: 'error' as const, error: 'native-operation-domain-mismatch' };
        if (
          (original.revisions['closure.operation-source-validation'] === 'required' ||
            original.revisions.native_chapter_source_basis !== undefined) &&
          input.validateSource === undefined
        )
          return {
            status: 'error' as const,
            error: 'native-operation-source-validator-unavailable',
          };
        if (
          input.configuredOrigin.role === 'vision' &&
          original.selection.modelRef.keyId === input.modelRef.keyId &&
          original.selection.modelRef.modelId === input.modelRef.modelId &&
          original.selection.fallbacks.length === 0 &&
          (input.fallbacks?.length ?? 0) === 0
        )
          qualifiedVisionRole = original.selection.modelRef;
      } catch (error) {
        return {
          status: 'error' as const,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }
    if (input.exactOneShotOrigin !== undefined) {
      try {
        const original = await host.runtime.adapter.transactionSyncQueued((tx) => {
          const witness = readOneShotOriginInTx(host, tx, {
            sessionId: input.exactOneShotOrigin!.sessionId,
            originalRequestId: input.exactOneShotOrigin!.originalRequestId,
            expectedConversationId: input.exactOneShotOrigin!.conversationId,
            modelRef: input.modelRef,
            toolOccurrence: input.exactOneShotOrigin!.toolOccurrence,
            configuredRoleWitness: input.exactOneShotOrigin!.configuredRoleWitness,
            fallbacks: input.fallbacks,
            thinkingLevel: input.thinkingLevel,
            generation: input.generation,
            maxOutputTokens: input.maxOutputTokens,
            planId: input.runPlan?.planId,
          });
          const row = tx.getSync<{ binding_json: string }>(
            'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
            input.exactOneShotOrigin!.conversationId,
            input.exactOneShotOrigin!.originalRequestId,
          );
          if (!row) return sessionRefusal('native-child-parent-binding-unavailable');
          return {
            ...witness,
            parentBindingHash: canonicalJsonHash(JSON.parse(row.binding_json) as Json),
          };
        });
        originalValidatedBound = original.validatedBound;
        referencedBudget = original.block;
        const inherited = JSON.parse(original.controlsText) as NativeTurnControls;
        if (inherited.apiOnlyOutputCap !== undefined && inherited.apiOnlyOutputCap !== true)
          return sessionRefusal('native-child-parent-api-controls-corrupt');
        if (
          inherited.apiOnlyGenerationKeys !== undefined &&
          (!Array.isArray(inherited.apiOnlyGenerationKeys) ||
            inherited.apiOnlyGenerationKeys.length > 2 ||
            new Set(inherited.apiOnlyGenerationKeys).size !==
              inherited.apiOnlyGenerationKeys.length ||
            inherited.apiOnlyGenerationKeys.some(
              (key) => key !== 'temperature' && key !== 'cacheControl',
            ))
        )
          return sessionRefusal('native-child-parent-api-controls-corrupt');
        const revisions: Record<string, string> = {
          ...original.sourceRevisions,
          ...input.sourceRevisions,
          'origin-parent-conversation': input.exactOneShotOrigin.conversationId,
          'origin-session': input.exactOneShotOrigin.sessionId,
          'origin-original-request': input.exactOneShotOrigin.originalRequestId,
          'origin-original-binding-hash': original.parentBindingHash,
          'origin-live-producer':
            input.exactOneShotOrigin.configuredRoleWitness === true
              ? 'configured-role'
              : 'tool-error',
          ...(input.exactOneShotOrigin.toolOccurrence === undefined
            ? {}
            : {
                'origin-tool-occurrence': JSON.stringify(input.exactOneShotOrigin.toolOccurrence),
              }),
        };
        // This is the parent's live face, not the child's refresh state. Its full
        // original binding remains sealed above and is requalified independently.
        delete revisions[TOOL_VISIBILITY_REVISION];
        delete revisions[JSON_COMPLETION_ALLOWANCE_REVISION];
        input = {
          ...input,
          maxOutputTokens: inherited.apiOnlyOutputCap
            ? original.outputCapTokens
            : original.cliBudget
              ? input.maxOutputTokens
              : original.outputCapTokens,
          thinkingLevel: original.thinkingLevel,
          ...(inherited.apiOnlyOutputCap ? { apiOnlyOutputCap: inherited.apiOnlyOutputCap } : {}),
          ...(inherited.apiOnlyGenerationKeys === undefined
            ? {}
            : { apiOnlyGenerationKeys: inherited.apiOnlyGenerationKeys }),
          generation: original.generation,
          fallbacks: original.fallbacks,
          sourceRevisions: revisions,
        };
      } catch (error) {
        return {
          status: 'error' as const,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }
    if (input.followUpOfRequestId !== undefined) {
      try {
        const original = await resolveFollowUpReference(host, {
          ...input,
          followUpOfRequestId: input.followUpOfRequestId,
        });
        originalCancelGeneration = original.cancelGeneration;
        originalValidatedBound = original.validatedBound;
        referencedBudget = original.block;
        input = {
          ...input,
          sourceRevisions: original.sourceRevisions,
          maxOutputTokens: original.cliBudget ? input.maxOutputTokens : original.outputCapTokens,
          maxRounds: original.maxRounds,
        };
      } catch (error) {
        return {
          status: 'error' as const,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }
    const runBudgetResolution: {
      block?: PiRunBudgetBindingBlock;
      error?: string;
      ownDurable?: PiRunBudgetBindingBlock;
    } =
      input.operationBudget !== undefined
        ? { block: input.operationBudget }
        : input.followUpOfRequestId !== undefined || input.exactOneShotOrigin !== undefined
          ? { block: referencedBudget }
          : await resolveTurnRunBudget(
              host,
              conversationId,
              input.requestId,
              input.parentConversationId,
              input.runPlan,
              input.maxOutputTokens,
            );
    if (runBudgetResolution.error !== undefined) {
      return { status: 'error' as const, error: runBudgetResolution.error };
    }
    const turnRunBudget = runBudgetResolution.block;
    return {
      kind: 'origin-ready' as const,
      input,
      conversationId,
      plan,
      turnStartedAtMs,
      configuredModel,
      originalCancelGeneration,
      originalValidatedBound,
      chapterAuthorDeadlineMs,
      qualifiedVisionRole,
      runBudgetResolution,
      turnRunBudget,
    };
  };
}

export type TurnOriginReady = Extract<
  Awaited<ReturnType<ReturnType<typeof createExecuteTurnOriginChecks>>>,
  { kind: 'origin-ready' }
>;
