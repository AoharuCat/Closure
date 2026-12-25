import { PLAN_BINDING_REVISION } from '@closure/pi-runtime-host/runtime/piDurable/chatgptPlanNative';
import { withdrawStaleQueuedCompactions } from '@closure/pi-runtime-host/runtime/piDurable/compactionInboxHygiene';
import {
  captureExternalAuthoritySnapshot,
  externalAuthorityRowMatches,
} from '@closure/pi-runtime-host/runtime/piDurable/externalAuthoritySnapshot';
import type { GatewayModelHardLimits } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { ARC_RECIPE_REVISION } from '../../nativeArcCompletion';
import { ATLAS_SYNC_RECIPE_REVISION } from '../../nativeAtlasSyncReview';
import {
  currentNativeEnhancedSolverVisibility,
  type SolverVisibility,
  withNativeEnhancedSolverVisibility,
} from '../../nativeEnhancedVisibility';
import { THREE_TOOL_ERROR_ROUNDS } from '@closure/pi-runtime-host/runtime/piDurable/toolErrorRounds';
import { resolveLiveWorkbenchPermissionMode } from '../hostRuntimeHelpers';
import {
  wrapPreWriteBackupExecutor,
  wrapTurnMutationWatermarkExecutor,
} from '../preWriteCheckpoint';
import { resolveEffectiveTurnThinking } from '@closure/pi-runtime-host/runtime/piDurable/dialogueHost/turnThinkingControl';
import {
  type NativeTurnControls,
  type ProjectHostState,
  TURN_CONTROLS_REVISION,
  type TurnOutcome,
} from '../types/internalHostState';
import { LiveDoc } from '@earendil-works/pi-durable';
import type { HostKernel } from '../kernel/kernelSessionMappings';
import type { HostEnhancedAndChapterSupport } from '../support/createEnhancedAndChapterSupport';
import type { HostToolsAndProjection } from '../tools/createToolsAndProjection';
import type { createTurnHelpers, ExecuteTurnInput } from './turnHelpersAndFollowUp';
import type { TurnPreflightReady } from './executeTurnPreflight';

export function createExecuteTurnControlAndDispatch(
  kernel: HostKernel,
  enhanced: HostEnhancedAndChapterSupport,
  tools: HostToolsAndProjection,
  deps: {
    omitTrailingUnansweredUserInputs: ReturnType<
      typeof createTurnHelpers
    >['omitTrailingUnansweredUserInputs'];
  },
) {
  const {
    actor,
    externalTurns,
    now,
    operationBinders,
    projectPath,
    readNativeParentsInTx,
    sourceValidators,
    toolOriginalRequests,
    toolSelections,
    workbenchInputs,
  } = kernel;
  const { enhancedSolverVisibility } = enhanced;
  const {
    buildToolRegistration,
    ensureTools,
    issueAuthority,
    partitionNativeMcpTools,
    seedHistoryIfMissing,
    startProjection,
  } = tools;
  const { omitTrailingUnansweredUserInputs } = deps;

  return async function prepareTurnControlsAndProjection(params: {
    host: ProjectHostState;
    input: ExecuteTurnInput;
    preflight: TurnPreflightReady;
    turnToken: ProjectHostState['activeTurns'] extends Map<string, infer V> ? V : never;
    providerId: string;
    thinkingLevelForAgent: ReturnType<typeof resolveEffectiveTurnThinking>['thinkingLevelForAgent'];
    effectiveGeneration: ReturnType<typeof resolveEffectiveTurnThinking>['effectiveGeneration'];
    cliBudget: import('@closure/shared-contracts').CliObservedBudget | undefined;
    cliExecutionSource: import('@closure/shared-contracts').CliExecutionSource | undefined;
  }): Promise<
    | TurnOutcome
    | {
        kind: 'ready';
        projection: ReturnType<typeof startProjection>;
        solverVisibility: SolverVisibility | undefined;
      }
  > {
    const {
      host,
      input,
      preflight,
      turnToken,
      providerId,
      thinkingLevelForAgent,
      effectiveGeneration,
      cliBudget,
      cliExecutionSource,
    } = params;
    const {
      conversationId,
      identityKey,
      plan,
      originalCancelGeneration,
      originalValidatedBound,
      turnRunBudget,
      saved,
      frozenAuthority,
      assignmentRevisions,
    } = preflight;
    let nativeParentGenerations = preflight.nativeParentGenerations;
    if (effectiveGeneration !== undefined)
      host.gateway.setProviderGeneration(providerId, effectiveGeneration);
    if (plan) assignmentRevisions[PLAN_BINDING_REVISION] = JSON.stringify(plan.binding);
    const validatedBound = (
      host.gateway.models.getModel(providerId, input.modelRef.modelId) as
        | { closureHardLimits?: GatewayModelHardLimits }
        | undefined
    )?.closureHardLimits;
    if (
      validatedBound !== undefined &&
      input.maxOutputTokens !== undefined &&
      input.maxOutputTokens > validatedBound.maxOutputTokens
    )
      return { status: 'error', error: 'native-operation-output-cap-exceeded' };
    if (
      originalValidatedBound !== undefined &&
      (validatedBound === undefined ||
        validatedBound.version !== originalValidatedBound.version ||
        validatedBound.provenance !== originalValidatedBound.provenance ||
        validatedBound.contextWindow !== originalValidatedBound.contextWindow ||
        validatedBound.maxOutputTokens !== originalValidatedBound.maxOutputTokens)
    ) {
      return { status: 'error', error: 'native-follow-up-current-bound-mismatch' };
    }
    if (saved === undefined) {
      let effectiveThinking: 'off' | 'low' | 'medium' | 'high' | 'max' | undefined =
        thinkingLevelForAgent;
      if (effectiveThinking === undefined) {
        const agentDoc = await host.runtime.storage.findDocument(
          {
            kind: 'pi.agent',
            scope: { kind: 'conversation', conversationId: input.conversation.id },
          },
          'current',
          host.context,
        );
        const agent =
          agentDoc === undefined
            ? undefined
            : await host.runtime.storage.document(agentDoc.id, 'current', host.context);
        if (agentDoc !== undefined && agent === undefined)
          return { status: 'error', error: 'native-turn-thinking-witness-unavailable' };
        if (
          agent !== undefined &&
          (agent.version !== 1 ||
            (Object.hasOwn(agent.value, 'thinkingLevel') &&
              typeof agent.value.thinkingLevel !== 'string'))
        ) {
          return { status: 'error', error: 'native-turn-thinking-witness-unsupported' };
        }
        if (agentDoc === undefined) {
          const priorInput = await host.runtime.adapter.get(
            'SELECT 1 FROM submissions WHERE conversation_id = ? LIMIT 1',
            Number(conversationId),
          );
          if (priorInput !== undefined)
            return { status: 'error', error: 'native-turn-thinking-witness-unavailable' };
        }
        const nativeThinking = agent?.value.thinkingLevel ?? 'off';
        if (
          typeof nativeThinking !== 'string' ||
          !['off', 'low', 'medium', 'high', 'max'].includes(nativeThinking)
        ) {
          return { status: 'error', error: 'native-turn-thinking-witness-unsupported' };
        }
        effectiveThinking = nativeThinking as 'off' | 'low' | 'medium' | 'high' | 'max';
      }
      if (!['off', 'low', 'medium', 'high', 'max'].includes(effectiveThinking as string))
        return { status: 'error', error: 'native-turn-thinking-witness-unsupported' };
      if (host.activeTurns.get(conversationId) !== turnToken || input.abort.aborted)
        return { status: 'aborted' };
      nativeParentGenerations = await host.runtime.adapter.transactionSyncQueued((tx) =>
        readNativeParentsInTx(
          host,
          tx,
          conversationId,
          input.parentConversationId,
          input.sourceRevisions?.[ARC_RECIPE_REVISION] !== undefined,
          input.sourceRevisions?.[ATLAS_SYNC_RECIPE_REVISION] !== undefined,
        ),
      );
      const boundSupported =
        validatedBound !== undefined &&
        validatedBound.version === 1 &&
        validatedBound.provenance &&
        Number.isSafeInteger(validatedBound.contextWindow) &&
        validatedBound.contextWindow > 0 &&
        Number.isSafeInteger(validatedBound.maxOutputTokens) &&
        validatedBound.maxOutputTokens > 0;
      const controls: NativeTurnControls = {
        ...(cliBudget === undefined ? {} : { cliBudget }),
        ...(cliExecutionSource === undefined ? {} : { cliExecutionSource }),
        ...(input.jsonCompletionAllowance === undefined
          ? {}
          : { jsonCompletionAllowance: input.jsonCompletionAllowance }),
        ...(input.markdownOutputAllocation === undefined
          ? {}
          : { markdownOutputAllocation: input.markdownOutputAllocation }),
        ...(input.apiOnlyOutputCap ? { apiOnlyOutputCap: input.apiOnlyOutputCap } : {}),
        ...(input.apiOnlyGenerationKeys?.length
          ? { apiOnlyGenerationKeys: input.apiOnlyGenerationKeys }
          : {}),
        version: 1,
        originRequestId: input.followUpOfRequestId ?? input.requestId,
        modelRef: input.modelRef,
        fallbacks: input.fallbacks ?? [],
        maxRounds: input.maxRounds ?? null,
        ...(input.toolErrorPolicy === undefined ? {} : { toolErrorPolicy: input.toolErrorPolicy }),
        ...(cliBudget
          ? { outputCapTokens: input.maxOutputTokens ?? cliBudget.reservationTokens }
          : boundSupported && validatedBound !== undefined
            ? {
                outputCapTokens: input.maxOutputTokens ?? validatedBound.maxOutputTokens,
                validatedBound,
              }
            : input.maxOutputTokens === undefined
              ? {}
              : { outputCapTokens: input.maxOutputTokens }),
        budgetRef: turnRunBudget?.budgetRef ?? null,
        nativeParents: nativeParentGenerations,
        thinkingLevel: effectiveThinking,
        suppliedThinkingLevel: input.thinkingLevel ?? null,
        generation: effectiveGeneration ?? null,
        ...(input.recoveredAuthorQuestion === undefined
          ? {}
          : {
              recoveredAuthorQuestion: input.recoveredAuthorQuestion,
              recoverySessionId: input.externalSessionId,
            }),
        toolManifest: input.toolCandidates ?? input.tools,
        permissionMode: input.permissionMode,
      };
      assignmentRevisions[TURN_CONTROLS_REVISION] = JSON.stringify(controls);
    } else if (
      typeof frozenAuthority?.revisions === 'object' &&
      frozenAuthority.revisions !== null
    ) {
      const frozenControls = (frozenAuthority.revisions as Record<string, unknown>)[
        TURN_CONTROLS_REVISION
      ];
      if (typeof frozenControls === 'string')
        assignmentRevisions[TURN_CONTROLS_REVISION] = frozenControls;
    }
    if (input.fallbacks !== undefined && input.fallbacks.length > 0) {
      host.gateway.setProviderFallbacks(providerId, input.fallbacks);
    }
    if (
      input.maxOutputTokens !== undefined &&
      Number.isInteger(input.maxOutputTokens) &&
      input.maxOutputTokens > 0
    ) {
      // CR-44（Closure review edge#3）：0/负/NaN 帽不再上 shared provider cap（原先
      // 仅 !== undefined 守卫，坏值会毒化同 provider 一切后续 turn 的 maxTokens）。
      host.gateway.setProviderOutputCap(providerId, input.maxOutputTokens);
    }
    ensureTools(host, input.toolCandidates ?? input.tools);
    // M2 接缝 C：native 会话开工 → MCP session-scope 权威播撒（extension 派发
    // sessionId = 本 native conversationId；零配置/未装服务 = no-op 零写——无
    // mcp.json 的项目行为字节级不变）。每 conversation 一次；catalog 变化由
    // service 内部 reseed 刷新（权限收紧、basis epoch 递增使旧决定失效）。
    if (
      host.mcpService !== undefined &&
      host.mcpService.listServers().length > 0 &&
      !host.mcpSeededConversations.has(conversationId)
    ) {
      host.mcpService.ensureSessionAuthority(conversationId);
      host.mcpSeededConversations.add(conversationId);
    }
    if (
      saved === undefined &&
      [...host.turnIdentity.keys()].every(
        (k) => k === identityKey || !k.startsWith(`${conversationId}\u0000`),
      )
    ) {
      const coldLive = await host.runtime.harness.snapshot(
        LiveDoc,
        input.conversation.id,
        host.context,
      );
      if (coldLive?.run !== undefined) {
        await input.conversation.abort(host.context);
      }
    }
    const exactIssued = await issueAuthority(host, conversationId, {
      permissionMode: input.permissionMode,
      role: input.role,
      media: input.media,
      modelProvider: providerId,
      modelId: input.modelRef.modelId,
      revisions: assignmentRevisions,
    });
    if (externalTurns.has(conversationId)) {
      if (!exactIssued)
        return { status: 'error', error: 'external-owner-authority-issue-unavailable' };
      const baseline = captureExternalAuthoritySnapshot(exactIssued);
      const unchanged = await host.runtime.adapter.transactionSyncQueued((tx) => {
        const current = tx.getSync(
          'SELECT * FROM closure_pi_authority WHERE scope=? AND scope_id=?',
          'conversation',
          conversationId,
        );
        return externalAuthorityRowMatches(baseline, current);
      });
      if (!unchanged) return { status: 'error', error: 'external-owner-authority-issue-drift' };
      host.externalOwnerAuthority.set(conversationId, baseline);
    }
    const issued = host.runtime.authority.adjudicateMirror('conversation', conversationId, {
      actor,
      expectedProjectPath: projectPath,
    });
    if (!issued.ok) {
      return { status: 'error', error: `turn-authority-issue-failed: ${issued.code}` };
    }
    await withdrawStaleQueuedCompactions(host.runtime, input.conversation.id, host.context, now());
    host.admittedFacts.set(conversationId, {
      ...(nativeParentGenerations === undefined ? {} : { nativeParentGenerations }),
      ...(originalCancelGeneration === undefined ? {} : { originalCancelGeneration }),
      inputRevision: issued.binding.inputRevision,
      providerId,
      modelId: input.modelRef.modelId,
      role: input.role,
      media: input.media,
      revisions: assignmentRevisions,
      parentConversationId: input.parentConversationId,
    });
    if (input.validateSource !== undefined)
      sourceValidators.set(conversationId, input.validateSource);
    workbenchInputs.begin(conversationId);
    const solverVisibility = currentNativeEnhancedSolverVisibility();
    if (
      input.configuredOrigin?.kind === 'operation' &&
      input.configuredOrigin.enhanced?.phase === 'tvd'
    ) {
      if (!solverVisibility) throw new Error('native-enhanced-solver-visibility-unavailable');
    }
    if (solverVisibility) {
      if (input.configuredOrigin?.kind !== 'operation' && input.exactOneShotOrigin === undefined)
        throw new Error('native-enhanced-solver-descendant-origin-required');
      enhancedSolverVisibility.set(conversationId, solverVisibility);
    }
    const guardedToolExec = wrapTurnMutationWatermarkExecutor(
      host,
      conversationId,
      wrapPreWriteBackupExecutor({
        projectPath,
        permissionMode: input.permissionMode,
        resolvePermissionMode: () =>
          resolveLiveWorkbenchPermissionMode(host, conversationId, input.permissionMode),
        executeTool: input.executeTool,
      }),
    );
    host.rawToolExecute.set(conversationId, input.executeTool);
    host.toolExecute.set(
      conversationId,
      solverVisibility
        ? (call) =>
            withNativeEnhancedSolverVisibility(solverVisibility, () => guardedToolExec(call))
        : guardedToolExec,
    );
    toolOriginalRequests.set(conversationId, input.requestId);
    toolSelections.set(conversationId, input.tools);
    if (input.onOperationBound !== undefined)
      operationBinders.set(conversationId, input.onOperationBound);
    if (input.resolveTools !== undefined && input.toolCandidates !== undefined) {
      host.toolVisibility.set(conversationId, {
        token: turnToken,
        conversation: input.conversation,
        requestId: input.requestId,
        candidates: input.toolCandidates,
        selection: input.tools,
        resolveTools: input.resolveTools,
        abort: input.abort,
      });
    }
    host.occurrenceByCall.delete(conversationId);
    if (input.stopMarkers !== undefined && input.stopMarkers.length > 0) {
      host.stopMarkers.set(conversationId, input.stopMarkers);
    } else {
      host.stopMarkers.delete(conversationId);
    }
    host.markerHit.delete(conversationId);
    if (input.maxRounds !== undefined) {
      host.turnRoundBudget.set(conversationId, input.maxRounds);
    } else {
      host.turnRoundBudget.delete(conversationId);
    }
    host.turnAssistantRounds.delete(conversationId);
    host.contextUsageEvents.set(conversationId, {
      token: turnToken,
      abort: input.abort,
      onEvent: input.onEvent,
    });
    if (input.toolErrorPolicy === THREE_TOOL_ERROR_ROUNDS) {
      host.toolErrorPolicies.set(conversationId, {
        token: turnToken,
        requestId: input.requestId,
        abort: input.abort,
        rounds: [],
      });
    }
    // D5：本轮 resolved 预算域登记（null = 显式 standalone；gate 暂存/reseed 比对
    // 与 admission 预留 seam 在后续物理请求事务内消费）。
    host.activeRunBudget.set(conversationId, turnRunBudget ?? null);

    await input.conversation.configure(
      {
        model: { provider: providerId, modelId: input.modelRef.modelId },
        ...(thinkingLevelForAgent !== undefined ? { thinkingLevel: thinkingLevelForAgent } : {}),
        ...(input.systemPrompt !== undefined ? { instructions: input.systemPrompt } : {}),
        // 精确选择本轮工具（AgentChange.tools 收 registration 集，applyAgentChange
        // 折成名字过滤表；ensureTools 先行保证这些 registration 已注册）。
        tools: input.tools.map((spec) => buildToolRegistration(host, spec)),
      },
      host.context,
    );

    if (input.history !== undefined && input.history.length > 0) {
      // D5 修正 A2：repair attempt 重发全量先序载荷时会话内已提交轮不重复 seed
      //（fresh conversation 时与原 seedHistory 逐字节等价——见 seedHistoryIfMissing）。
      await seedHistoryIfMissing(host, input.conversation, input.history);
    }

    if (
      saved === undefined &&
      input.compaction === undefined &&
      input.followUpOfRequestId === undefined &&
      !input.abort.aborted
    ) {
      await omitTrailingUnansweredUserInputs(
        host,
        input.conversation,
        conversationId,
        input.requestId,
      );
    }

    const projection = startProjection(host, conversationId, input.onEvent);
    await projection.ready;

    return { kind: 'ready' as const, projection, solverVisibility };
  };
}
