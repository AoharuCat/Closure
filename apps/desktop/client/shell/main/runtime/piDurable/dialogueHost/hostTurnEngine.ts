import {
  currentNativeEnhancedSolverVisibility,
  withNativeEnhancedSolverVisibility,
} from '../nativeEnhancedVisibility';
import { filterNativeEnhancedConversationHistory } from '../nativeEnhancedConversation';
import { bindNativeEnhancedBudget } from '../nativeEnhancedBudget';
import { readNativeEnhancedGoalState } from '../nativeEnhancedGoalStore';
import { ATLAS_SYNC_RECIPE_REVISION } from '../nativeAtlasSyncReview';
import { ARC_RECIPE_REVISION } from '../nativeArcCompletion';
import {
  currentChatgptPlanTurn,
  readChatgptPlanHistoryBinding,
  samePlanBinding,
  withNativeChatgptPlanTurn,
  PLAN_MAX_OUTPUT,
  planResolvedModel,
  PLAN_BINDING_REVISION,
} from '../chatgptPlanNative';
import { assertWorkbenchExternalSuccessor } from '../workbenchExternalSuccessor';
import { JSON_COMPLETION_ALLOWANCE_REVISION } from '../nativeJsonCompletion';
import { externalTargetMatchesSelection } from '../externalInvocationFacts';
import { withdrawStaleQueuedCompactions } from '../compactionInboxHygiene';
import { createHash, randomUUID } from 'node:crypto';
import { withAbortSignal } from '@earendil-works/chord/context';
import {
  LiveDoc,
  InboxDoc,
  ConversationBusy,
  type ContextEdit,
  type Conversation,
  type ConversationId,
  type EntryId,
  type TaskId,
} from '@earendil-works/pi-durable';
import type {
  UserMessage,
  ToolCall,
  AssistantMessage,
  ThinkingContent,
  TextContent,
} from '@earendil-works/pi-ai';
import { ProtocolCapabilityError } from '@closure/model-protocols';
import { isPiTextCarrierProtocol } from '@closure/desktop-agent';
import {
  cliObservedBudgetSchema,
  isCliProtocol,
  cliExecutionSourceSchema,
  type PiNativeThinkingLevel,
  type PiNativeThinkingOverride,
  type ModelRef,
  type PiNativeToolSpec,
  type PiNativeTurnInput,
  type PiNativeHistoryMessage,
  type GenerateFallbackEntry,
  type PiNativeGenerationControls,
  type PiNativeOneShotInput,
  type PiAuthorityBinding,
  type PiNativeLiveToolOccurrence,
  type PiNativeTurnEvent,
  type PiNativeToolExecute,
  type ResolvedModel,
  type Json,
  type PiNativeCardRunInput,
  type PiNativeUsage,
  type PiNativeCardRunRecord,
  type ResearchActivityConversationEntry,
  type PiNativeBridgeTurnInput,
  type PiRunBudgetBindingBlock,
} from '@closure/shared-contracts';
import { resolveModel } from '../../../ipc/modelGatewayIpc';
import {
  getCliProviderAdapter,
  qualifyCliExecution,
  assertCliExecutionSelection,
  registerActiveCliTurn,
} from '../../cliBridge/providerRegistry';
import { nativeReleaseConsent } from '../../cliBridge/nativeReleaseGuard';
import {
  runPostDoneSummaryMaintenance,
  verifySummaryOriginInTx,
  verifySummaryPlacementInTx,
} from '../../cliBridge/nativeExternalTurnLifecycleHelpers';
import {
  assertCliInvocationCapabilities,
  type NativeExternalOwnerValidation,
  type NativeToolResultReceipt,
  NativeExternalTurn,
  NativeExternalFallbackConfigurationError,
} from '../../cliBridge/nativeExternalTurn';
import { resolveCliTurnMode } from '../../cliBridge/consent';
import { THREE_TOOL_ERROR_ROUNDS } from '../toolErrorRounds';
import { LIVE_TOOL_ORIGIN_SCAN_LIMIT } from '../nativeOriginalRequestWitness';
import { PiSubmissionConflictError, PiRunBudgetReseedError } from '../boundary';
import {
  readRunBudgetFromBindingJson,
  RUN_BUDGET_DOMAIN_SCAN_LIMIT,
  scanConversationRunBudgetDomains,
  sameRunBudgetBindingBlock,
  RUN_BUDGET_TASK_HOLD_SCAN_LIMIT,
  isPlainObject,
} from '../runBudget';
import {
  type NativeConfiguredRole,
  VISION_ROLE_REVISION,
  OPERATION_REVISION,
  parseNativeOperationSnapshot,
  OPERATION_ORIGIN_REVISION,
} from '../nativeOperation';
import { nativeSourceHash } from '../nativeOperationTool';
import {
  externalAuthorityMatches,
  externalAuthorityRowMatches,
  captureExternalAuthoritySnapshot,
} from '../externalAuthoritySnapshot';
import { canonicalJsonHash } from '../../storeRuntimeCore';
import type { NativeChapterAuthorContinuation } from '../nativeChapterAuthorContinuation';
import { discardNeverAdmittedTurnIdentity } from '../nativeEmptyOperationMap';
import { type GatewayModelHardLimits, resolveAssignmentProviderId } from '../modelsGateway';
import { captureNativeToolManifest as captureToolManifest } from '../nativeOperationTool';
import {
  assertNativeHttpSuccessorInTx,
  assertNativeToolSourceInTx,
  type CardRunRow,
  type ConfiguredOrigin,
  exactToolSubset,
  nativeId,
  type NativeTurnControls,
  permitsNativeMode,
  type ProjectHostState,
  REPLAY_EVIDENCE_MAX_PAGES,
  sessionRefusal,
  TOOL_VISIBILITY_REVISION,
  TURN_CONTROLS_REVISION,
  type TurnOutcome,
} from './typesAndGuards';
import type { HostKernel } from './hostKernel';
import type { HostEnhancedAndChapterSupport } from './hostEnhancedAndChapterSupport';
import type { HostToolsAndProjection } from './hostToolsAndProjection';
import { mapThinkingLevel, resolveEffectiveTurnThinking } from './turnThinkingControl';
import { wrapPreWriteBackupExecutor } from './preWriteCheckpoint';
import { resolveLiveWorkbenchPermissionMode } from './hostRuntimeHelpers';
import {
  appendMissingVerbatimConstraintsToInstructions,
  buildCompactionInstructions,
  extractVerbalConstraintsFromNativeEntries,
  isLcmCompactionInstructions,
} from '../../lcm/summarizerPrompt';

export function createHostTurnEngine(deps: {
  kernel: HostKernel;
  enhanced: HostEnhancedAndChapterSupport;
  tools: HostToolsAndProjection;
}) {
  const {
    actor,
    assertFrozenNativeParents,
    chapterParentSourceGuards,
    checkDefaultExternalTurn,
    externalTurns,
    late,
    log,
    now,
    operationBinders,
    options,
    projectPath,
    qualifyExternalTurn,
    readNativeParentsInTx,
    readOneShotOriginInTx,
    sourceValidators,
    toolOriginalRequests,
    toolSelections,
    workbenchCheckpoints,
    workbenchInputs,
  } = deps.kernel;
  const {
    chapterAuthorActive,
    chapterOperationKey,
    deferredTurnFinishes,
    enhancedConversationIntakes,
    enhancedConversationService,
    enhancedSolverVisibility,
    isNativeSafetyRefusalOutcome,
    readConfiguredOriginInTx,
    safetyRefusalFallbackConversations,
  } = deps.enhanced;
  const {
    buildToolRegistration,
    ensureTools,
    issueAuthority,
    projectAssistantUsage,
    seedHistoryIfMissing,
    startProjection,
    stepRequestStartMs,
  } = deps.tools;
  // ── turn 执行骨架（dialogue / child / card 共用）──

  /**
   * D2-I02：完整 canonical assignment → sha256。native D-PORT-02 只比输入内容载荷；
   * role/model/media/system/tools/thinking/fallback/history/sourceRevisions 等赋格
   * 全在此闭合——同 requestId 异赋格 = typed conflict（零共享态变更）。
   */
  const turnAssignmentHash = (
    input: {
      lane: 'dialogue' | 'background';
      modelRef: ModelRef;
      systemPrompt: string | undefined;
      thinkingLevel: PiNativeThinkingLevel | undefined;
      thinkingOverride?: PiNativeThinkingOverride;
      tools: readonly PiNativeToolSpec[];
      toolCandidates?: readonly PiNativeToolSpec[];
      resolveTools?: PiNativeTurnInput['resolveTools'];
      permissionMode: string;
      role: string | undefined;
      media: readonly string[] | undefined;
      requestId: string;
      followUpOfRequestId?: string;
      content: UserMessage['content'];
      recoveredAuthorQuestion?: PiNativeTurnInput['recoveredAuthorQuestion'];
      history: readonly PiNativeHistoryMessage[] | undefined;
      sourceRevisions: Record<string, string> | undefined;
      fallbacks: readonly GenerateFallbackEntry[] | undefined;
      /** MR-3 D3-B01：本轮轮数上限——赋格一部分（同 requestId 异上限 = assignment conflict）。 */
      maxRounds: number | undefined;
      toolErrorPolicy?: PiNativeTurnInput['toolErrorPolicy'];
      /** MR-3 D5（root 修正 A5）：调用方输出 token 上限——赋格一部分（同 requestId 异上限 = conflict）。 */
      maxOutputTokens?: number | undefined;
      generation?: PiNativeGenerationControls;
      jsonCompletionAllowance?: PiNativeOneShotInput['jsonCompletionAllowance'];
      markdownOutputAllocation?: PiNativeOneShotInput['markdownOutputAllocation'];
      externalMode?: 'text-only' | 'closure-tools';
      /**
       * D5 run-budget：本轮 resolved 冻结块——赋格一部分（root 合同：canonical
       * payload/binding 比较含 budget reference/version/unit/ceiling/bound policy；
       * 同 requestId 异预算 = assignment conflict，changed cap 不能 reseed）。
       */
      runBudget?: PiRunBudgetBindingBlock | undefined;
    },
    legacyAccounting = false,
  ): string =>
    createHash('sha256')
      .update(
        JSON.stringify({
          lane: input.lane,
          ...(input.externalMode === undefined ? {} : { externalMode: input.externalMode }),
          requestId: input.requestId,
          ...(input.followUpOfRequestId === undefined
            ? {}
            : { followUpOfRequestId: input.followUpOfRequestId }),
          content: input.content,
          ...(input.recoveredAuthorQuestion === undefined
            ? {}
            : { recoveredAuthorQuestion: input.recoveredAuthorQuestion }),
          modelRef: input.modelRef,
          ...(input.systemPrompt !== undefined ? { systemPrompt: input.systemPrompt } : {}),
          ...(input.thinkingLevel !== undefined ? { thinkingLevel: input.thinkingLevel } : {}),
          ...(input.thinkingOverride !== undefined
            ? { thinkingOverride: input.thinkingOverride }
            : {}),
          tools: input.tools,
          ...(input.toolCandidates === undefined ? {} : { toolCandidates: input.toolCandidates }),
          ...(input.resolveTools === undefined ? {} : { dynamicTools: true }),
          permissionMode: input.permissionMode,
          ...(input.role !== undefined ? { role: input.role } : {}),
          ...(input.media !== undefined ? { media: [...input.media] } : {}),
          ...(input.history !== undefined ? { history: input.history } : {}),
          ...(input.sourceRevisions !== undefined
            ? { sourceRevisions: input.sourceRevisions }
            : {}),
          ...(input.fallbacks !== undefined ? { fallbacks: input.fallbacks } : {}),
          ...(legacyAccounting && input.maxRounds !== undefined
            ? { maxRounds: input.maxRounds }
            : {}),
          ...(input.toolErrorPolicy === undefined
            ? {}
            : { toolErrorPolicy: input.toolErrorPolicy }),
          ...(input.maxOutputTokens !== undefined
            ? { maxOutputTokens: input.maxOutputTokens }
            : {}),
          ...(input.generation !== undefined ? { generation: input.generation } : {}),
          ...(input.jsonCompletionAllowance === undefined
            ? {}
            : { jsonCompletionAllowance: input.jsonCompletionAllowance }),
          ...(input.markdownOutputAllocation === undefined
            ? {}
            : { markdownOutputAllocation: input.markdownOutputAllocation }),
          ...(legacyAccounting && input.runBudget !== undefined
            ? { runBudget: input.runBudget }
            : {}),
        }),
      )
      .digest('hex');

  /** Optional accounting projection. Exact source/owner checks live independently. */
  const resolveTurnRunBudget = async (
    host: ProjectHostState,
    conversationId: string,
    requestId: string,
    parentConversationId: string | undefined,
    declaredPlan: { readonly planId: string } | undefined,
    maxOutputTokens: number | undefined,
  ): Promise<{
    block?: PiRunBudgetBindingBlock;
    error?: string;
    ownDurable?: PiRunBudgetBindingBlock;
  }> => {
    // Accounting follows the exact request/current parent, never arbitrary old
    // conversation holds. Missing/corrupt observations do not veto new work.
    const ownRow = await host.runtime.adapter.get<{ binding_json: string }>(
      'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
      conversationId,
      requestId,
    );
    const own = readRunBudgetFromBindingJson(ownRow?.binding_json);
    if (own.kind === 'block') return { block: own.block, ownDurable: own.block };
    if (parentConversationId !== undefined) {
      const active = host.activeRunBudget.get(parentConversationId);
      if (active !== undefined) return active === null ? {} : { block: active };
      const parent = host.runtime.authority.adjudicateMirror('conversation', parentConversationId, {
        actor,
        expectedProjectPath: projectPath,
      });
      if (!parent.ok) return { error: `native-parent-${parent.code}` };
      const controls = JSON.parse(
        parent.binding.revisions[TURN_CONTROLS_REVISION] ?? 'null',
      ) as NativeTurnControls | null;
      const row = controls?.originRequestId
        ? await host.runtime.adapter.get<{ binding_json: string }>(
            'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
            parentConversationId,
            controls.originRequestId,
          )
        : undefined;
      const read = readRunBudgetFromBindingJson(row?.binding_json);
      return read.kind === 'block' ? { block: read.block } : {};
    }
    const plan =
      declaredPlan === undefined ? undefined : options.runBudgetPlans?.resolve(declaredPlan.planId);
    const ceiling = plan?.ceilingTokens;
    if (ceiling === undefined || !Number.isSafeInteger(ceiling) || ceiling <= 0) {
      const rows = await host.runtime.adapter.all<{ binding_json: string }>(
        `SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? ORDER BY rowid DESC LIMIT ${RUN_BUDGET_DOMAIN_SCAN_LIMIT + 1}`,
        conversationId,
      );
      const history = scanConversationRunBudgetDomains(
        rows.map((row) => row.binding_json),
        RUN_BUDGET_DOMAIN_SCAN_LIMIT,
      );
      // Incomplete/ambiguous accounting stays unknown; it does not become a
      // guessed current domain or a reason to refuse generation.
      return history.kind === 'single' ? { block: history.block } : {};
    }
    const budgetRef = `run-budget:${conversationId}:${requestId}`;
    const multiUnit =
      plan?.multiUnitLimits === undefined
        ? undefined
        : await host.runtime.adapter.transactionSyncQueued((tx) => {
            const authority = tx.getSync<{ cancel_generation: number; cancelled: number }>(
              "SELECT cancel_generation,cancelled FROM closure_pi_authority WHERE scope='conversation' AND scope_id=?",
              conversationId,
            );
            if (authority?.cancelled) throw new Error('native-budget-original-cancelled');
            return bindNativeEnhancedBudget(plan?.multiUnitLimits, {
              rootOperationId: budgetRef,
              operationId: budgetRef,
              cancelGeneration: authority?.cancel_generation ?? 0,
            });
          });
    return {
      block: {
        budgetRef,
        version: 1,
        unit: 'total-tokens',
        ceilingTokens: ceiling,
        source: 'ordinary-run-plan',
        sourceRef: declaredPlan!.planId,
        boundPolicy: { source: 'validated-hard-model-limits', version: 1 },
        ...(multiUnit ? { multiUnit } : {}),
        ...(maxOutputTokens === undefined ? {} : { outputCapTokens: maxOutputTokens }),
      },
    };
  };

  const resolveFollowUpReference = async (
    host: ProjectHostState,
    input: {
      conversation: Conversation;
      lane: 'dialogue' | 'background';
      modelRef: ModelRef;
      requestId: string;
      followUpOfRequestId: string;
      runPlan?: { readonly planId: string };
      permissionMode: string;
      role: string | undefined;
      media: readonly string[] | undefined;
      fallbacks: readonly GenerateFallbackEntry[] | undefined;
      maxOutputTokens?: number;
      maxRounds: number | undefined;
      generation?: PiNativeGenerationControls;
      sourceRevisions: Record<string, string> | undefined;
    },
  ): Promise<{
    block: PiRunBudgetBindingBlock;
    cancelGeneration: number;
    sourceRevisions: Record<string, string>;
    outputCapTokens?: number;
    maxRounds: number;
    validatedBound?: GatewayModelHardLimits;
    cliBudget?: import('@closure/shared-contracts').CliObservedBudget;
  }> => {
    if (
      !input.followUpOfRequestId ||
      input.followUpOfRequestId === input.requestId ||
      input.runPlan !== undefined
    ) {
      return sessionRefusal('native-follow-up-reference-invalid');
    }
    const conversationId = String(input.conversation.id);
    const original = await host.runtime.storage.submissionByRequest(
      input.conversation.id,
      input.followUpOfRequestId,
      host.context,
    );
    if (original?.type !== 'input' || original.status !== 'done')
      return sessionRefusal('native-follow-up-original-unavailable');
    const answer = await host.runtime.storage.entry(original.answer, host.context);
    if (answer === undefined || String(answer.entry.conversationId) !== conversationId) {
      return sessionRefusal('native-follow-up-original-answer-unavailable');
    }
    return host.runtime.adapter.transactionSyncQueued((tx) => {
      const row = tx.getSync<{ binding_json: string | null }>(
        'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id = ? AND request_id = ?',
        conversationId,
        input.followUpOfRequestId,
      );
      let frozen: Partial<PiAuthorityBinding> | undefined;
      try {
        frozen = (
          JSON.parse(row?.binding_json ?? '') as { authority?: Partial<PiAuthorityBinding> }
        )?.authority;
      } catch {
        return sessionRefusal('native-follow-up-original-binding-corrupt');
      }
      const read = readRunBudgetFromBindingJson(row?.binding_json);
      if (read.kind === 'corrupt')
        return sessionRefusal('native-follow-up-original-budget-corrupt');
      if (read.kind !== 'block')
        return sessionRefusal('native-follow-up-original-budget-unsupported');
      if (
        frozen === undefined ||
        frozen.actor !== actor ||
        frozen.projectPath !== projectPath ||
        typeof frozen.cancelGeneration !== 'number' ||
        !Number.isSafeInteger(frozen.cancelGeneration) ||
        frozen.cancelGeneration < 0 ||
        typeof frozen.inputRevision !== 'number' ||
        !Number.isSafeInteger(frozen.inputRevision) ||
        frozen.inputRevision < 1 ||
        !Array.isArray(frozen.permissions) ||
        !frozen.permissions.every((permission) => typeof permission === 'string') ||
        frozen.revisions === undefined ||
        typeof frozen.revisions !== 'object' ||
        frozen.revisions === null ||
        typeof frozen.model?.provider !== 'string' ||
        typeof frozen.model.modelId !== 'string'
      ) {
        return sessionRefusal('native-follow-up-original-authority-unsupported');
      }
      const provider = resolveAssignmentProviderId(
        input.modelRef.keyId,
        input.lane === 'background',
        input.fallbacks,
        input.maxOutputTokens,
        input.generation,
      );
      if (
        provider !== frozen.model.provider ||
        input.modelRef.modelId !== frozen.model.modelId ||
        input.role !== frozen.role
      ) {
        return sessionRefusal('native-follow-up-original-assignment-mismatch');
      }
      let controls: NativeTurnControls;
      try {
        controls = JSON.parse(frozen.revisions[TURN_CONTROLS_REVISION]);
      } catch {
        return sessionRefusal('native-follow-up-original-controls-unsupported');
      }
      const cliPolicy = cliObservedBudgetSchema.safeParse(controls?.cliBudget);
      if (controls?.cliBudget !== undefined && !cliPolicy.success)
        return sessionRefusal('native-follow-up-original-cli-budget-invalid');
      if (
        controls === null ||
        typeof controls !== 'object' ||
        controls.version !== 1 ||
        controls.originRequestId !== input.followUpOfRequestId ||
        controls.budgetRef !== read.block.budgetRef ||
        controls.modelRef?.keyId !== input.modelRef.keyId ||
        controls.modelRef.modelId !== input.modelRef.modelId ||
        JSON.stringify(controls.fallbacks) !== JSON.stringify(input.fallbacks ?? [])
      ) {
        return sessionRefusal('native-follow-up-original-controls-mismatch');
      }
      assertFrozenNativeParents(
        host,
        tx,
        conversationId,
        undefined,
        frozen.revisions[TURN_CONTROLS_REVISION],
      );
      const maxRounds = input.maxRounds ?? 1;
      if (answer.entry.byTaskId === undefined)
        return sessionRefusal('native-follow-up-original-attempt-unavailable');
      let costTaskId = String(answer.entry.byTaskId);
      if (cliPolicy.success) {
        const message = answer.entry.model?.find((message) => message.role === 'assistant');
        const diagnostics =
          message?.role === 'assistant'
            ? message.diagnostics?.filter((entry) => entry.type === 'closure.external-usage')
            : undefined;
        const id =
          diagnostics?.length === 1 ? diagnostics[0].details?.invocationAttemptId : undefined;
        const attempt =
          typeof id === 'string'
            ? tx.getSync<{ task_id: string; conversation_id: string; outcome_json: string }>(
                'SELECT task_id, conversation_id, outcome_json FROM closure_pi_attempts WHERE attempt_id = ?',
                id,
              )
            : undefined;
        const invocation = attempt && JSON.parse(attempt.outcome_json).cliInvocation;
        if (
          !attempt ||
          attempt.conversation_id !== conversationId ||
          invocation?.version !== 1 ||
          invocation.originalRequestId !== input.followUpOfRequestId ||
          invocation.taskId !== attempt.task_id
        )
          return sessionRefusal('native-follow-up-original-cli-alias-invalid');
        costTaskId = attempt.task_id;
      }
      const attempts = tx.allSync<{ status: string }>(
        "SELECT status FROM closure_pi_attempts WHERE conversation_id=? AND task_id=? AND status!='denied'",
        conversationId,
        costTaskId,
      );
      if (!attempts.length || attempts.some((row) => !['settled', 'aborted'].includes(row.status)))
        return sessionRefusal('native-follow-up-original-attempt-unsettled');
      if (!permitsNativeMode(frozen.permissions, input.permissionMode)) {
        return sessionRefusal('native-follow-up-original-policy-denied');
      }
      const current = host.runtime.authority.adjudicateInTx(tx, 'conversation', conversationId, {
        actor,
        expectedProjectPath: projectPath,
        ...(input.role === undefined ? {} : { expectedRole: input.role }),
        ...(input.media === undefined ? {} : { requestedMedia: input.media }),
      });
      if (!current.ok) return sessionRefusal(`native-follow-up-${current.code}`);
      if (!permitsNativeMode(current.binding.permissions, input.permissionMode))
        return sessionRefusal('native-follow-up-current-policy-denied');
      if (current.binding.cancelGeneration !== frozen.cancelGeneration)
        return sessionRefusal('native-follow-up-original-cancel-generation-mismatch');
      const withoutOutputCap = (id: unknown): unknown =>
        typeof id === 'string' ? id.replace(/::cap[0-9a-f]{8}(?=::|$)/g, '') : id;
      if (
        current.binding.role !== frozen.role ||
        current.binding.model?.modelId !== frozen.model.modelId ||
        withoutOutputCap(current.binding.model?.provider) !==
          withoutOutputCap(frozen.model.provider)
      ) {
        return sessionRefusal('native-follow-up-current-assignment-mismatch');
      }
      let currentOrigin: unknown;
      try {
        currentOrigin = (
          JSON.parse(current.binding.revisions[TURN_CONTROLS_REVISION]) as {
            originRequestId?: unknown;
          }
        ).originRequestId;
      } catch {
        return sessionRefusal('native-follow-up-current-controls-unsupported');
      }
      if (currentOrigin !== controls.originRequestId)
        return sessionRefusal('native-follow-up-original-stale');
      const sourceRevisions: Record<string, string> = {};
      for (const [key, revision] of Object.entries(frozen.revisions)) {
        if (key === 'closure.assignment' || key === TURN_CONTROLS_REVISION) continue;
        if (typeof revision !== 'string' || current.binding.revisions[key] !== revision)
          return sessionRefusal('native-follow-up-original-revision-mismatch');
        sourceRevisions[key] = revision;
      }
      for (const [key, revision] of Object.entries(input.sourceRevisions ?? {})) {
        if (sourceRevisions[key] !== revision)
          return sessionRefusal('native-follow-up-original-revision-mismatch');
      }
      const originalMedia = frozen.media?.allowed;
      if (
        input.media !== undefined &&
        input.media.length > 0 &&
        (!Array.isArray(originalMedia) ||
          input.media.some(
            (media) => !originalMedia.includes('*') && !originalMedia.includes(media),
          ))
      ) {
        return sessionRefusal('native-follow-up-original-media-denied');
      }
      return {
        block: read.block,
        cancelGeneration: frozen.cancelGeneration,
        sourceRevisions,
        outputCapTokens: controls.outputCapTokens,
        maxRounds,
        ...(cliPolicy.success
          ? { cliBudget: cliPolicy.data }
          : { validatedBound: controls.validatedBound }),
      };
    });
  };

  const hasVisibleAssistantOutput = (message: AssistantMessage | undefined): boolean => {
    if (message === undefined || message.role !== 'assistant' || !Array.isArray(message.content))
      return false;
    return message.content.some((part) => {
      if (part.type === 'toolCall') return true;
      if (part.type === 'text') return part.text.trim().length > 0;
      if (part.type === 'thinking') return part.thinking.trim().length > 0;
      return false;
    });
  };

  /**
   * Append-only ContextEdit omitting trailing zero-output `unanswered` `pi.user` entries
   * left by aborted/failed pre-output turns (e.g. ACP model-selection failures).
   * Preserves immutable audit entries & submissions untouched while keeping model/LCM/ACP
   * context clean so retries do not stack consecutive duplicate user turns.
   */
  const omitTrailingUnansweredUserInputs = async (
    host: ProjectHostState,
    conversation: Conversation,
    conversationId: string,
    supersededByRequestId: string,
  ): Promise<void> => {
    if (
      host.runtime.services.isLatched() ||
      host.runtime.services.isUnknownPresent(conversationId) ||
      host.runtime.services.isAuthorWaiting(conversationId) !== undefined
    ) {
      return;
    }
    // Fast-path synchronous read (zero async SQLite queue contention for parallel child turns):
    // only inspect context when this conversation's latest input submission actually ended unanswered.
    const latestInputSub = host.runtime.adapter.querySync<{ status: string | null }>(
      `SELECT json_extract(record, '$.status') AS status
       FROM submissions
       WHERE conversation_id = ? AND json_extract(record, '$.type') = 'input'
       ORDER BY id DESC LIMIT 1`,
      Number(conversationId),
    )[0];
    if (latestInputSub?.status !== 'unanswered') return;

    const [live, inbox] = await Promise.all([
      host.runtime.harness.snapshot(LiveDoc, conversation.id, host.context),
      host.runtime.harness.snapshot(InboxDoc, conversation.id, host.context),
    ]);
    if (live?.run !== undefined || (inbox?.items.length ?? 0) > 0) return;

    const view = await conversation.context(host.context);
    const trailingUsers: { id: EntryId }[] = [];
    for (let i = view.entries.length - 1; i >= 0; i -= 1) {
      const entry = view.entries[i]!;
      const contributed = view.contributions[i] ?? [];
      if (entry.kind === 'pi.system' || entry.kind === 'closure.aborted-input-omit') continue;
      if (entry.kind === 'pi.assistant') {
        if (contributed.length > 0) break;
        const message = entry.model?.[0] as AssistantMessage | undefined;
        if (hasVisibleAssistantOutput(message)) break;
        continue;
      }
      if (entry.kind === 'pi.user') {
        if (contributed.length === 0) continue;
        if (String(entry.conversationId) !== conversationId) break;
        trailingUsers.push({ id: entry.id });
        continue;
      }
      if (
        contributed.length > 0 ||
        entry.kind === 'pi.tool-result' ||
        entry.kind === 'pi.compaction' ||
        entry.kind === 'pi.reset'
      ) {
        break;
      }
    }
    if (trailingUsers.length === 0) return;

    const targetIds = trailingUsers.map((entry) => Number(entry.id));
    const placeholders = targetIds.map(() => '?').join(', ');
    const subRows = await host.runtime.adapter.all<{ record: string }>(
      `SELECT record FROM submissions WHERE conversation_id = ? AND json_extract(record, '$.entry') IN (${placeholders})`,
      Number(conversationId),
      ...targetIds,
    );
    const byEntryId = new Map<number, Record<string, unknown>>();
    for (const row of subRows) {
      try {
        const parsed = JSON.parse(row.record) as Record<string, unknown>;
        if (typeof parsed.entry === 'number' && Number.isSafeInteger(parsed.entry)) {
          byEntryId.set(parsed.entry, parsed);
        }
      } catch {
        // Ignore malformed rows; fail closed (do not omit unverified entries).
      }
    }

    const edits: ContextEdit[] = [];
    const omitted: { entryId: number; submissionId: number; reason: string }[] = [];
    for (const entry of trailingUsers) {
      const numericId = Number(entry.id);
      const sub = byEntryId.get(numericId);
      if (
        !sub ||
        sub.type !== 'input' ||
        sub.status !== 'unanswered' ||
        Number(sub.entry) !== numericId ||
        typeof sub.id !== 'number'
      ) {
        break;
      }
      edits.push({ target: entry.id, action: 'omit' });
      omitted.push({
        entryId: numericId,
        submissionId: sub.id,
        reason: typeof sub.reason === 'string' ? sub.reason : 'unanswered',
      });
    }
    if (edits.length === 0) return;

    edits.reverse();
    omitted.reverse();
    await conversation.submit(
      {
        type: 'write',
        entry: {
          kind: 'closure.aborted-input-omit',
          data: {
            version: 1,
            omitted,
            supersededByRequestId,
          },
          edits,
        },
      },
      host.context,
    );
  };

  const executeTurn = async (
    host: ProjectHostState,
    input: {
      conversation: Conversation;
      lane: 'dialogue' | 'background';
      modelRef: ModelRef;
      systemPrompt: string | undefined;
      thinkingLevel: PiNativeThinkingLevel | undefined;
      thinkingOverride?: PiNativeThinkingOverride;
      tools: readonly PiNativeToolSpec[];
      toolCandidates?: readonly PiNativeToolSpec[];
      resolveTools?: PiNativeTurnInput['resolveTools'];
      permissionMode: string;
      role: string | undefined;
      media: readonly string[] | undefined;
      requestId: string;
      followUpOfRequestId?: string;
      content: UserMessage['content'];
      recoveredAuthorQuestion?: PiNativeTurnInput['recoveredAuthorQuestion'];
      history: readonly PiNativeHistoryMessage[] | undefined;
      sourceRevisions: Record<string, string> | undefined;
      fallbacks: readonly GenerateFallbackEntry[] | undefined;
      /** MR-3 D3：宿主侧 stop markers（循环适配车道；缺省无 markers = 现行语义）。 */
      stopMarkers: readonly string[] | undefined;
      /** MR-3 D3-B01：本轮轮数上限（缺省无——本提交不设宿主轮上限）。 */
      maxRounds: number | undefined;
      toolErrorPolicy?: PiNativeTurnInput['toolErrorPolicy'];
      /**
       * MR-3 D5（root 修正 A5）：调用方输出 token 上限。进入 canonical assignment
       * （漂移 = conflict）并经 `::cap<8hex>` assignment provider 后缀 +
       * gateway setProviderOutputCap 上 provider wire——不被 catalog 65_536 静默顶替。
       * 缺省 undefined = 无调用方上限（既有车道现状零变化）。
       */
      maxOutputTokens?: number | undefined;
      /** Minted only by main's operationCalls; an HTTP tuning default is not a CLI hard control. */
      apiOnlyOutputCap?: true;
      apiOnlyGenerationKeys?: NativeConfiguredRole['apiOnlyGenerationKeys'];
      cliVisibleRoundsCap?: number;
      jsonCompletionAllowance?: PiNativeOneShotInput['jsonCompletionAllowance'];
      markdownOutputAllocation?: PiNativeOneShotInput['markdownOutputAllocation'];
      generation?: PiNativeGenerationControls;
      /** child 车道：父 native conversation id（父权威行 cancelled = 本轮物理请求拒）。 */
      parentConversationId: string | undefined;
      exactOneShotOrigin?: {
        readonly sessionId: string;
        readonly originalRequestId: string;
        readonly conversationId: string;
        readonly toolOccurrence?: PiNativeLiveToolOccurrence;
        readonly configuredRoleWitness?: true;
      };
      operationBudget?: PiRunBudgetBindingBlock;
      configuredOrigin?: ConfiguredOrigin;
      validateSource?: () => void | Promise<void>;
      onOperationBound?: () => Promise<void>;
      /**
       * D5 run-budget：ordinary originating-run plan 引用（仅 planId；trusted host
       * runBudgetPlans store 解析 cap——renderer/caller 数值不是权威）。缺省无声明。
       */
      runPlan?: { readonly planId: string } | undefined;
      abort: AbortSignal;
      onEvent: (event: PiNativeTurnEvent) => void;
      executeTool: PiNativeToolExecute;
      externalMode?: PiNativeTurnInput['externalMode'];
      externalSessionId?: string;
      cliImplicitOneShotRounds?: true;
      /** Only the opaque-capture maintenance port selects the stock native producer. */
      compaction?: { instructions?: string };
    },
  ): Promise<TurnOutcome> => {
    const conversationId = String(input.conversation.id);
    if (input.abort.aborted) return { status: 'aborted' };
    const existingPlanTurn = () =>
      host.runtime.services.chatgptPlanTurnFor(conversationId) ??
      currentChatgptPlanTurn(conversationId);
    if (existingPlanTurn() === undefined) {
      try {
        const preparation = host.gateway.prepareChatgptPlan?.(input.modelRef, input.abort);
        if (preparation) await preparation;
      } catch (error) {
        if (input.abort.aborted) return { status: 'aborted' };
        return { status: 'error', error: error instanceof Error ? error.message : String(error) };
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
          () => executeTurn(host, input),
          (active) => host.runtime.services.bindChatgptPlanTurn(conversationId, active),
        );
      } catch (error) {
        return { status: 'error', error: error instanceof Error ? error.message : String(error) };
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
        return { status: 'error', error: 'chatgpt-plan-request-output-cap-unsupported' };
      input = { ...input, maxOutputTokens: undefined, apiOnlyOutputCap: undefined };
    }
    const turnStartedAtMs = now();
    // 预中止信号短路：native scheduler abort 只标记 LIVE 任务/撤回 QUEUED 输入——
    // idle conversation 的 abort() 是 no-op，不短路则 submit 照跑整轮（D2 dialogue
    // leaf 证据 2026-10-04：typed aborted、零 dispatch、零工具执行）。
    if (input.abort.aborted) return { status: 'aborted' };
    if (input.toolErrorPolicy !== undefined && input.toolErrorPolicy !== THREE_TOOL_ERROR_ROUNDS)
      return { status: 'error', error: 'tool-error-rounds:policy-unsupported' };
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
      return { status: 'error', error: error instanceof Error ? error.message : String(error) };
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
          return { status: 'error', error: 'cli-native-turn-mode-unavailable' };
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
          return { status: 'error', error: 'cli-native-conversation-map-unqualified' };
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
          return { status: 'error', error: 'cli-native-model-mismatch' };
        if (input.generation?.outputSchema !== undefined)
          return { status: 'error', error: 'native-output-schema-unsupported' };
      }
    } catch (error) {
      return { status: 'error', error: error instanceof Error ? error.message : String(error) };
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
          return { status: 'error', error: 'native-operation-domain-mismatch' };
        if (
          (original.revisions['closure.operation-source-validation'] === 'required' ||
            original.revisions.native_chapter_source_basis !== undefined) &&
          input.validateSource === undefined
        )
          return { status: 'error', error: 'native-operation-source-validator-unavailable' };
        if (
          input.configuredOrigin.role === 'vision' &&
          original.selection.modelRef.keyId === input.modelRef.keyId &&
          original.selection.modelRef.modelId === input.modelRef.modelId &&
          original.selection.fallbacks.length === 0 &&
          (input.fallbacks?.length ?? 0) === 0
        )
          qualifiedVisionRole = original.selection.modelRef;
      } catch (error) {
        return { status: 'error', error: error instanceof Error ? error.message : String(error) };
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
        return { status: 'error', error: error instanceof Error ? error.message : String(error) };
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
        return { status: 'error', error: error instanceof Error ? error.message : String(error) };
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
      return { status: 'error', error: runBudgetResolution.error };
    }
    const turnRunBudget = runBudgetResolution.block;
    // D2-I02：接纳先于一切共享态变更——busy/assignment 身份检查之前不得动
    // authority/inputRevision/executor/native configure/history（拒绝零变更）。
    if (host.activeTurns.has(conversationId)) {
      return { status: 'error', error: 'conversation-busy' };
    }
    const identityKey = `${conversationId}\u0000${input.requestId}`;
    const saved = await host.runtime.adapter.get<{ binding_json: string | null }>(
      'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id = ? AND request_id = ?',
      conversationId,
      input.requestId,
    );
    if (saved !== undefined && input.operationBudget === undefined) {
      try {
        const frozen = JSON.parse(saved.binding_json ?? '') as {
          authority?: { revisions?: Record<string, string> };
        };
        const revisions = { ...input.sourceRevisions };
        if (frozen.authority?.revisions?.[VISION_ROLE_REVISION] !== undefined)
          revisions[VISION_ROLE_REVISION] = frozen.authority.revisions[VISION_ROLE_REVISION];
        else delete revisions[VISION_ROLE_REVISION];
        input = {
          ...input,
          sourceRevisions:
            Object.keys(revisions).length || input.sourceRevisions !== undefined
              ? revisions
              : undefined,
        };
      } catch {
        return { status: 'error', error: 'native-turn-binding-corrupt' };
      }
    }
    if (input.sourceRevisions?.[OPERATION_REVISION]) {
      const originalOperation = parseNativeOperationSnapshot(
        input.sourceRevisions[OPERATION_REVISION],
      );
      if (
        originalOperation.enhancedGeneration &&
        input.sourceRevisions['closure.enhanced-original-input'] === undefined
      ) {
        // These bytes come from the actual native intake, before any provider work.
        input = {
          ...input,
          sourceRevisions: {
            ...input.sourceRevisions,
            'closure.enhanced-original-input': JSON.stringify({
              systemPrompt: input.systemPrompt ?? '',
              content: input.content,
              history: input.history ?? [],
            }),
          },
        };
      }
      const originText = input.sourceRevisions?.[OPERATION_ORIGIN_REVISION];
      const origin =
        originText === undefined ? undefined : (JSON.parse(originText) as ConfiguredOrigin);
      if (origin?.kind === 'operation' && origin.enhanced) {
        const goal = await host.runtime.adapter.transactionSyncQueued(
          (tx) => readNativeEnhancedGoalState(tx, origin.enhanced!.ref)?.state,
        );
        if (goal && (goal.family === 'chat' || goal.family === 'research')) {
          await enhancedConversationService(host);
          enhancedConversationIntakes.set(conversationId, {
            ref: origin.enhanced.ref,
            operation: {
              projectPath,
              sessionId: originalOperation.sessionId,
              originalRequestId: originalOperation.originalRequestId,
            },
            streamDeltas: origin.enhanced?.phase === 'direct',
          });
        }
      }
    }
    let assignmentHash = turnAssignmentHash({ ...input, runBudget: turnRunBudget });
    if (
      saved !== undefined &&
      (input.exactOneShotOrigin !== undefined || input.operationBudget !== undefined)
    ) {
      const ownBudget = readRunBudgetFromBindingJson(saved.binding_json);
      if (
        ownBudget.kind !== 'block' ||
        turnRunBudget === undefined ||
        !sameRunBudgetBindingBlock(ownBudget.block, turnRunBudget)
      ) {
        return { status: 'error', error: 'native-one-shot-original-own-budget-mismatch' };
      }
    }
    let frozenAuthority: Record<string, unknown> | undefined;
    let nativeParentGenerations: NativeTurnControls['nativeParents'] | undefined;
    if (saved !== undefined) {
      let stamp: unknown;
      try {
        const binding = JSON.parse(saved.binding_json ?? '') as {
          authority?: Record<string, unknown> & { revisions?: Record<string, unknown> };
        } | null;
        frozenAuthority = binding?.authority;
        stamp = binding?.authority?.revisions?.['closure.assignment'];
        if (input.operationBudget !== undefined) {
          const text = binding?.authority?.revisions?.[TURN_CONTROLS_REVISION];
          const controls = JSON.parse(typeof text === 'string' ? text : '') as NativeTurnControls;
          originalValidatedBound = controls.validatedBound;
        }
      } catch {
        /* The original identity cannot be proved from damaged bytes. */
      }
      if (stamp !== assignmentHash) {
        // Old immutable assignments included numeric accounting. Qualify their
        // original serialization without rewriting it or replaying a claim.
        const legacy = turnAssignmentHash({ ...input, runBudget: turnRunBudget }, true);
        if (stamp !== legacy)
          return {
            status: 'error',
            error:
              'turn-assignment-conflict: original frozen assignment missing, damaged or different',
          };
        assignmentHash = legacy;
      }
      try {
        const revisions = frozenAuthority?.revisions as Record<string, unknown> | undefined;
        nativeParentGenerations = await host.runtime.adapter.transactionSyncQueued((tx) =>
          assertFrozenNativeParents(
            host,
            tx,
            conversationId,
            input.parentConversationId,
            revisions?.[TURN_CONTROLS_REVISION],
          ),
        );
      } catch (error) {
        return { status: 'error', error: error instanceof Error ? error.message : String(error) };
      }
    }
    const assignmentRevisions: Record<string, string> = {
      ...input.sourceRevisions,
      'closure.assignment': assignmentHash,
    };
    if (input.resolveTools !== undefined) {
      assignmentRevisions[TOOL_VISIBILITY_REVISION] = JSON.stringify({
        version: 1,
        requestId: input.requestId,
        manifestHash: createHash('sha256')
          .update(JSON.stringify(input.toolCandidates))
          .digest('hex'),
      });
    }
    const knownIdentity = host.turnIdentity.get(identityKey);
    if (knownIdentity !== undefined && knownIdentity !== assignmentHash) {
      return {
        status: 'error',
        error: `turn-assignment-conflict: requestId ${input.requestId} already admitted with a different assignment on this conversation`,
      };
    }
    if (saved !== undefined) {
      const original = await host.runtime.storage.submissionByRequest(
        input.conversation.id,
        input.requestId,
        host.context,
      );
      if (original?.status === 'done') {
        // Reusing an answer is still run admission. Preserve the frozen binding and
        // current authority rows; an older answer must not revive revoked work.
        const current = host.runtime.authority.adjudicateMirror('conversation', conversationId, {
          actor,
          expectedProjectPath: projectPath,
          ...(input.sourceRevisions !== undefined
            ? { expectedRevisions: input.sourceRevisions }
            : {}),
        });
        if (!current.ok) return { status: 'error', error: `turn-${current.code}` };
        if (
          frozenAuthority?.actor !== actor ||
          frozenAuthority.projectPath !== projectPath ||
          typeof frozenAuthority.cancelGeneration !== 'number' ||
          !Number.isSafeInteger(frozenAuthority.cancelGeneration) ||
          frozenAuthority.cancelGeneration < 0 ||
          !Number.isSafeInteger(current.binding.cancelGeneration) ||
          current.binding.cancelGeneration < 0
        ) {
          return {
            status: 'error',
            error: 'turn-authority-unsupported: original or current authority witness invalid',
          };
        }
        if (frozenAuthority.cancelGeneration !== current.binding.cancelGeneration)
          return { status: 'error', error: 'turn-cancel-generation-mismatch' };
        for (const [key, revision] of Object.entries(input.sourceRevisions ?? {})) {
          if (current.binding.revisions?.[key] !== revision)
            return {
              status: 'error',
              error: 'turn-revision-mismatch: current source witness missing or different',
            };
        }
        if (input.parentConversationId !== undefined) {
          const parent = host.runtime.authority.adjudicateMirror(
            'conversation',
            input.parentConversationId,
            {
              actor,
              expectedProjectPath: projectPath,
            },
          );
          if (!parent.ok) return { status: 'error', error: `turn-parent-${parent.code}` };
        }
        return { status: 'completed', answerEntryId: String(original.answer) };
      }
    }
    // 缺陷 C（leaf D5-Budget-B S8）：跨进程重开 + 同 requestId 同全载荷重投 + plan
    // store 值漂移——进程内 turnIdentity 表已随进程消亡，且上游 admitSubmission
    // replay dedup 先于 gate decideBoundary 返回 existing.id（预算块不在 submission
    // 载荷内）→ 此前干净放行。此处身份表缺席时以 durable 冻结块 canonical 比对补
    // 上该窗口：漂移 → typed 零写拒绝（§5d.1），同块重放照常走 replay 返回原结果。
    if (
      knownIdentity === undefined &&
      turnRunBudget !== undefined &&
      runBudgetResolution.ownDurable !== undefined &&
      !sameRunBudgetBindingBlock(turnRunBudget, runBudgetResolution.ownDurable)
    ) {
      return {
        status: 'error',
        error: `run-budget-reseed-conflict: request ${input.requestId} on conversation ${conversationId} frozen budget ${runBudgetResolution.ownDurable.budgetRef} ceiling ${runBudgetResolution.ownDurable.ceilingTokens} cannot be reseeded to ${turnRunBudget.budgetRef} ceiling ${turnRunBudget.ceilingTokens}`,
      };
    }
    input.onEvent({ kind: 'model_selected', modelRef: { ...input.modelRef } });
    let settleTurn!: (result: { error?: unknown }) => void;
    const turnToken = {
      settled: new Promise<{ error?: unknown }>((resolve) => {
        settleTurn = resolve;
      }),
      requestId: input.requestId,
      abort: input.abort,
      lifetime: new AbortController(),
    };
    let releaseExternal: (() => void) | undefined;
    let releaseActiveExternal: (() => void) | undefined;
    let cliBudget: import('@closure/shared-contracts').CliObservedBudget | undefined;
    let cliExecutionSource: import('@closure/shared-contracts').CliExecutionSource | undefined;
    const preparedTurns = new Set<import('@closure/shared-contracts').CliPreparedTurn>();
    host.activeTurns.set(conversationId, turnToken);
    // 身份条目进程生命周期内保留：轮次结束后的同 requestId 异赋格重放同样 typed
    // conflict（跨进程重启的 assignment-only 漂移由 native 内容绑定 + 权威行赋格
    // 签发收口，不依赖本内存表）。
    host.turnIdentity.set(identityKey, assignmentHash);
    let externalCloseError: unknown;
    let turnCompletionError: unknown;
    try {
      // Single-instance process ownership: extend once on-demand at turn entry instead of running a 60s background heartbeat timer.
      if (!host.closed && !turnToken.abort.aborted) {
        await host.runtime.owner.renewQueued(host.runtime.adapter).catch(() => undefined);
      }
      const outcome = await (async (): Promise<TurnOutcome> => {
        try {
          // D2-I02：assignment 冻结——providerId 含本轮 fallback 链指纹（::fb 后缀）与
          // 调用方输出上限指纹（::cap 后缀，D5 修正 A5），并发会话/child 各自的链/上限
          // 互不可换（共享 laneFallbacks last-writer-wins 泄漏收口）；authority/guard/
          // carrier.model 同 providerId 闭环。
          const { thinkingLevelForAgent, effectiveGeneration } =
            resolveEffectiveTurnThinking(input);
          const providerId = resolveAssignmentProviderId(
            input.modelRef.keyId,
            input.lane === 'background',
            input.fallbacks,
            input.maxOutputTokens,
            effectiveGeneration,
          );
          const cfgWin = configuredModel.limits?.contextWindow,
            cfgMax = configuredModel.limits?.maxOutputTokens;
          host.gateway.ensureModel({
            keyId: input.modelRef.keyId,
            modelId: input.modelRef.modelId,
            background: input.lane === 'background',
            providerId,
            configuredLimits: true,
            protocol: configuredModel.protocol,
            ...(typeof cfgWin === 'number' && Number.isSafeInteger(cfgWin) && cfgWin > 0
              ? { contextWindow: cfgWin }
              : {}),
            ...(typeof cfgMax === 'number' && Number.isSafeInteger(cfgMax) && cfgMax > 0
              ? { maxTokens: cfgMax }
              : {}),
          });
          const mixedHttpPrimary =
            input.externalMode === undefined &&
            ((turnRunBudget?.multiUnit !== undefined && (input.fallbacks?.length ?? 0) > 0) ||
              (input.fallbacks ?? []).some((entry) => {
                try {
                  return isCliProtocol(
                    (options.resolveExternalModel ?? resolveModel)(entry.ref).protocol,
                  );
                } catch {
                  return false;
                }
              }));
          if (input.externalMode !== undefined || mixedHttpPrimary) {
            if (input.externalMode !== undefined)
              await qualifyExternalTurn(input.modelRef, input.externalMode);
            // This exact, already-validated frozen role only qualifies local metadata.
            // It cannot replace an affirmative nonvision declaration or qualify a transport.
            const qualificationModel = (model: ResolvedModel): ResolvedModel =>
              model.vision === undefined &&
              qualifiedVisionRole !== undefined &&
              qualifiedVisionRole.keyId === model.keyId &&
              qualifiedVisionRole.modelId === model.modelId
                ? { ...model, vision: true }
                : model;
            let resolved = qualificationModel(configuredModel);
            const cliPrimary = isCliProtocol(resolved.protocol);
            if (mixedHttpPrimary && !isPiTextCarrierProtocol(resolved.protocol))
              return { status: 'error', error: 'native-http-primary-protocol-unavailable' };
            const adapter = isCliProtocol(resolved.protocol)
              ? getCliProviderAdapter(resolved.protocol)
              : undefined;
            if (cliPrimary && !adapter)
              return { status: 'error', error: 'cli-native-provider-unavailable' };
            const frozenControls =
              frozenAuthority?.revisions && typeof frozenAuthority.revisions === 'object'
                ? (JSON.parse(
                    String(
                      (frozenAuthority.revisions as Record<string, unknown>)[
                        TURN_CONTROLS_REVISION
                      ] ?? '{}',
                    ),
                  ) as NativeTurnControls)
                : undefined;
            const frozenSource =
              frozenControls?.cliExecutionSource === undefined
                ? undefined
                : cliExecutionSourceSchema.parse(frozenControls.cliExecutionSource);
            if (adapter?.resolveExecutable && saved !== undefined)
              return { status: 'error', error: 'cli-native-configuration-witness-unavailable' };
            const frozenCli =
              frozenControls?.cliBudget === undefined
                ? undefined
                : cliObservedBudgetSchema.parse(frozenControls.cliBudget);
            const fallbackDeadline =
              input.configuredOrigin?.kind === 'operation'
                ? input.configuredOrigin.readonlyFallback?.facts.deadlineMs
                : undefined;
            const originalDeadlineMs = Math.min(
              chapterAuthorDeadlineMs ?? Infinity,
              fallbackDeadline ?? Infinity,
            );
            const invocationDeadlineMs = Math.min(
              frozenCli?.deadlineMs ?? turnStartedAtMs + 5 * 60 * 60_000,
              originalDeadlineMs,
            );
            const qualificationSignal = input.abort;
            const firstPhysicalSessionId = `closure-physical-${randomUUID()}`;
            const execution = adapter
              ? await qualifyCliExecution(adapter, resolved, qualificationSignal, frozenSource, {
                  scope: {
                    projectPath,
                    sessionId: firstPhysicalSessionId,
                    requestId: input.requestId,
                    conversationId,
                  },
                })
              : undefined;
            if (execution?.prepared) preparedTurns.add(execution.prepared);
            const capabilities = execution?.capabilities;
            if (execution) {
              resolved = execution.resolved;
              cliExecutionSource = execution.source;
            }
            const qualifySelection = (
              ref: ModelRef,
              mode: 'text-only' | 'closure-tools',
              source: import('@closure/shared-contracts').CliExecutionSource | undefined,
              vision: boolean | undefined,
            ) => {
              const assertVision = () => {
                if (
                  qualificationModel((options.resolveExternalModel ?? resolveModel)(ref)).vision !==
                  vision
                )
                  throw new Error('cli-native-model-vision-declaration-changed');
              };
              const manualSource =
                input.compaction !== undefined &&
                input.sourceRevisions?.['closure.maintenance-kind'] === 'manual-compaction'
                  ? input.validateSource
                  : undefined;
              const nativeSource =
                input.compaction === undefined && input.validateSource !== undefined
                  ? input.validateSource
                  : undefined;
              if (
                options.qualifyExternalTurn === undefined &&
                options.resolveExternalModel === undefined &&
                ((input.validateSource === undefined && !sourceValidators.has(conversationId)) ||
                  manualSource !== undefined ||
                  nativeSource !== undefined)
              ) {
                return nativeReleaseConsent(() => {
                  if (manualSource !== undefined) {
                    const installed = sourceValidators.get(conversationId);
                    if (installed !== undefined && installed !== manualSource)
                      throw new Error('cli-native-release-source-validator-changed');
                    // Manual maintenance already requires a synchronous source
                    // validator at Native admission. Recheck it after lease I/O too;
                    // an async/injected validator cannot grant composed release.
                    if (manualSource() instanceof Promise)
                      throw new Error('native-compaction-source-validator-async-unsupported');
                  } else if (host.admittedFacts.has(conversationId)) {
                    const expectsValidator =
                      nativeSource !== undefined || chapterParentSourceGuards.has(conversationId);
                    if (expectsValidator !== sourceValidators.has(conversationId))
                      throw new Error('cli-native-release-source-validator-changed');
                  } else if (sourceValidators.has(conversationId))
                    throw new Error('cli-native-release-source-validator-changed');
                  assertVision();
                  if (source) assertCliExecutionSelection(source, resolveModel(ref));
                  checkDefaultExternalTurn(ref, mode);
                });
              }
              return async () => {
                assertVision();
                if (source)
                  assertCliExecutionSelection(
                    source,
                    (options.resolveExternalModel ?? resolveModel)(ref),
                  );
                await qualifyExternalTurn(ref, mode);
                assertVision();
              };
            };
            const qualifyPrimary = qualifySelection(
              input.modelRef,
              input.externalMode!,
              cliExecutionSource,
              resolved.vision,
            );
            if (cliPrimary) {
              await qualifyPrimary();
              if (input.compaction === undefined) await input.validateSource?.();
            }
            const externalThinking =
              effectiveGeneration?.thinking ??
              (input.thinkingLevel === undefined ? undefined : { level: input.thinkingLevel });
            try {
              if (capabilities)
                assertCliInvocationCapabilities(capabilities, {
                  mode: input.externalMode!,
                  generation: effectiveGeneration,
                  maxOutputTokens: input.maxOutputTokens,
                  thinking: externalThinking,
                });
            } catch (error) {
              return {
                status: 'error',
                error: error instanceof Error ? error.message : String(error),
              };
            }
            // A per-model catalog bound cannot bound an opaque multi-request CLI invocation.
            const tokenLimits = [turnRunBudget?.ceilingTokens].filter(
              (limit): limit is number => limit !== undefined,
            );
            let implicitVisibleRounds =
              input.jsonCompletionAllowance !== undefined && input.cliImplicitOneShotRounds
                ? 2
                : (input.maxRounds ?? 1);
            if (
              input.cliImplicitOneShotRounds &&
              (capabilities?.inputMediaMinimumRounds ?? 1) > implicitVisibleRounds
            ) {
              const hasImages = (content: unknown) =>
                Array.isArray(content) &&
                content.some(
                  (part) =>
                    part !== null &&
                    typeof part === 'object' &&
                    (part.type === 'image' || part.type === 'image-reference'),
                );
              let containsImages =
                hasImages(input.content) ||
                input.history?.some(
                  (message) => 'content' in message && hasImages(message.content),
                );
              if (!containsImages)
                containsImages = (await input.conversation.context(host.context)).messages.some(
                  (message) => hasImages(message.content),
                );
              if (containsImages) implicitVisibleRounds = capabilities!.inputMediaMinimumRounds!;
            }
            if (input.cliImplicitOneShotRounds) {
              implicitVisibleRounds += input.fallbacks?.length ?? 0;
              implicitVisibleRounds = Math.min(
                implicitVisibleRounds,
                input.cliVisibleRoundsCap ?? Number.MAX_SAFE_INTEGER,
              );
              if (input.jsonCompletionAllowance !== undefined && implicitVisibleRounds < 2)
                return { status: 'error', error: 'native-json-completion-bound-too-small' };
            }
            cliBudget = frozenCli ?? {
              mode: 'cli-observed',
              deadlineMs: invocationDeadlineMs,
              maxVisibleRounds: Math.min(
                input.cliImplicitOneShotRounds ? implicitVisibleRounds : (input.maxRounds ?? 50),
                1000,
              ),
              ...(tokenLimits.filter((limit) => limit > 0).length === 0
                ? {}
                : { softTokenLimit: Math.min(...tokenLimits.filter((limit) => limit > 0)) }),
              reservationTokens: turnRunBudget
                ? Math.min(65_536, Math.max(1, Math.floor(turnRunBudget.ceilingTokens / 8)))
                : 65_536,
            };
            if (
              !host.gateway.bindExternalTurn ||
              !input.externalSessionId ||
              !Number.isSafeInteger(input.maxRounds) ||
              input.maxRounds! < 1
            ) {
              return { status: 'error', error: 'cli-native-carrier-unavailable' };
            }
            const primaryBound = (
              host.gateway.models.getModel(providerId, input.modelRef.modelId) as
                | { closureHardLimits?: GatewayModelHardLimits }
                | undefined
            )?.closureHardLimits;
            if (
              !cliPrimary &&
              (!primaryBound ||
                (input.maxOutputTokens !== undefined &&
                  input.maxOutputTokens > primaryBound.maxOutputTokens))
            )
              return { status: 'error', error: 'native-http-primary-current-bound-unsupported' };
            if (!cliPrimary && input.generation?.outputSchema !== undefined)
              return { status: 'error', error: 'native-output-schema-unsupported' };
            const initialHttp = cliPrimary
              ? undefined
              : {
                  kind: 'http' as const,
                  resolved,
                  ref: input.modelRef,
                  hardLimits: primaryBound!,
                  qualifyConsent: () => {
                    const actual = (options.resolveExternalModel ?? resolveModel)(input.modelRef);
                    const current = (
                      host.gateway.models.getModel(providerId, input.modelRef.modelId) as
                        | { closureHardLimits?: GatewayModelHardLimits }
                        | undefined
                    )?.closureHardLimits;
                    if (
                      actual.protocol !== resolved.protocol ||
                      JSON.stringify(current) !== JSON.stringify(primaryBound)
                    )
                      throw new ProtocolCapabilityError(
                        'native-http-primary-current-bound-changed',
                      );
                  },
                  dispatch: (
                    messages: readonly import('@earendil-works/pi-ai').Message[],
                    streamOptions: import('@earendil-works/pi-ai').SimpleStreamOptions | undefined,
                    onDelta: (delta: import('@closure/model-protocols').GenerationDelta) => void,
                    onUsage: (usage: import('@closure/shared-contracts').GenerationUsage) => void,
                  ) =>
                    host.gateway.generateHttpFallback(
                      {
                        ref: input.modelRef,
                        background: input.lane === 'background',
                        maxOutputTokens: input.maxOutputTokens ?? primaryBound!.maxOutputTokens,
                        generation: effectiveGeneration,
                      },
                      messages,
                      streamOptions,
                      onDelta,
                      onUsage,
                    ),
                };
            const ownerValidation: NativeExternalOwnerValidation = {
              isCurrentOwner: (owner) => {
                if (
                  host.closed ||
                  host.activeTurns.get(conversationId) !== turnToken ||
                  externalTurns.get(conversationId) !== owner ||
                  input.abort.aborted
                )
                  return false;
                try {
                  const original = host.externalOwnerAuthority.get(conversationId);
                  const current = host.runtime.authority.adjudicateMirror(
                    'conversation',
                    conversationId,
                    { actor, expectedProjectPath: projectPath },
                  );
                  return (
                    original !== undefined &&
                    current.ok &&
                    externalAuthorityMatches(original, current.binding)
                  );
                } catch {
                  return false;
                } // Unproved ownership takes the existing failure/cancel path.
              },
              assertSource: async (owner) => {
                if (!ownerValidation.isCurrentOwner(owner))
                  throw new Error('cli-native-owner-unavailable');
                input.abort.throwIfAborted();
                owner.completionSignal.throwIfAborted();
                const validate = sourceValidators.get(conversationId);
                if (validate !== undefined) await validate();
                else if (
                  input.sourceRevisions?.['closure.operation-source-validation'] === 'required'
                ) {
                  throw new Error('native-operation-source-validator-unavailable');
                }
                if (!ownerValidation.isCurrentOwner(owner))
                  throw new Error('cli-native-owner-unavailable');
                input.abort.throwIfAborted();
                owner.completionSignal.throwIfAborted();
              },
              assertSupplementSuccessor: async (owner, boundary, carrier, messages) => {
                const assertOwner = () => {
                  if (!ownerValidation.isCurrentOwner(owner))
                    throw new Error('workbench-external-successor-owner');
                  input.abort.throwIfAborted();
                  owner.signal.throwIfAborted();
                };
                assertOwner();
                await sourceValidators.get(conversationId)?.();
                assertOwner();
                const live = await host.runtime.harness.snapshot(
                  LiveDoc,
                  nativeId(conversationId) as ConversationId,
                  host.context,
                );
                await host.runtime.adapter.transactionSyncQueued((tx) => {
                  assertOwner();
                  const original = host.externalOwnerAuthority.get(conversationId);
                  const row = tx.getSync(
                    'SELECT * FROM closure_pi_authority WHERE scope=? AND scope_id=?',
                    'conversation',
                    conversationId,
                  );
                  const current = host.runtime.authority.adjudicateInTx(
                    tx,
                    'conversation',
                    conversationId,
                    { actor, expectedProjectPath: projectPath, expectedModel: carrier.model },
                  );
                  if (!original || !externalAuthorityRowMatches(original, row) || !current.ok)
                    throw new Error('workbench-external-successor-authority');
                  assertWorkbenchExternalSuccessor(tx, {
                    boundary,
                    carrier,
                    messages,
                    expectedTools:
                      host.toolVisibility.get(conversationId)?.preparedTask === carrier.task
                        ? host.toolVisibility.get(conversationId)!.selection
                        : undefined,
                    live: live?.run
                      ? { taskId: Number(live.run.taskId), inputs: live.run.inputs.map(Number) }
                      : undefined,
                    projectPath,
                    originalRequestId: input.requestId,
                  });
                });
                await sourceValidators.get(conversationId)?.();
                assertOwner();
              },
              assertHttpSuccessor: async (owner, receipt, carrier, messages) => {
                const assertOwner = () => {
                  if (!ownerValidation.isCurrentOwner(owner))
                    throw new Error('native-http-successor-owner-unavailable');
                  input.abort.throwIfAborted();
                  owner.signal.throwIfAborted();
                };
                assertOwner();
                await sourceValidators.get(conversationId)?.();
                assertOwner();
                await host.runtime.adapter.transactionSyncQueued((tx) => {
                  assertOwner();
                  assertNativeHttpSuccessorInTx(tx, host, {
                    receipt,
                    carrier,
                    messages,
                    conversationId,
                    requestId: input.requestId,
                    actor,
                    projectPath,
                  });
                });
                // No asynchronous proof can authorize a later source or epoch.
                await sourceValidators.get(conversationId)?.();
                assertOwner();
              },
              assertToolSource: async (owner, fact, expected, call) => {
                const assertOwner = () => {
                  if (!ownerValidation.isCurrentOwner(owner))
                    throw new Error('cli-native-tool-source-owner-unavailable');
                  input.abort.throwIfAborted();
                  owner.signal.throwIfAborted();
                };
                const assertLiveTool = async () => {
                  assertOwner();
                  const live = await host.runtime.harness.snapshot(
                    LiveDoc,
                    nativeId(conversationId) as ConversationId,
                    host.context,
                  );
                  const slot = live?.tools?.[call.callIndex!];
                  if (
                    String(live?.run?.taskId) !== expected.carrier.task ||
                    slot?.status !== 'running' ||
                    String(slot.taskId) !== fact.toolTaskId ||
                    slot.callId !== call.callId ||
                    slot.name !== call.toolName
                  )
                    throw new Error('cli-native-tool-source-live-mismatch');
                  assertOwner();
                };
                await sourceValidators.get(conversationId)?.();
                await assertLiveTool();
                const assertCommittedSource = () =>
                  host.runtime.adapter.transactionSyncQueued((tx) => {
                    assertOwner();
                    assertNativeToolSourceInTx(tx, host, {
                      fact,
                      expected,
                      call,
                      conversationId,
                      actor,
                      projectPath,
                    });
                  });
                await assertCommittedSource();
                await sourceValidators.get(conversationId)?.();
                await assertLiveTool();
                await assertCommittedSource();
                assertOwner();
              },
              readToolResults: async (owner, expected) => {
                const assertOwner = () => {
                  if (!ownerValidation.isCurrentOwner(owner))
                    throw new Error('cli-native-tool-result-owner-unavailable');
                  input.abort.throwIfAborted();
                  owner.signal.throwIfAborted();
                };
                assertOwner();
                await sourceValidators.get(conversationId)?.();
                assertOwner();
                const receipts = await host.runtime.adapter.transactionSyncQueued((tx) => {
                  assertOwner();
                  const generation = JSON.parse(
                    tx.getSync<{ record: string }>(
                      'SELECT record FROM tasks WHERE id=?',
                      Number(expected.carrier.task),
                    )?.record ?? 'null',
                  );
                  const assistantId = generation?.state?.outcome?.result?.entryId;
                  const calls = expected.assistant.content.filter(
                    (part): part is ToolCall => part.type === 'toolCall',
                  );
                  const tasks = tx
                    .allSync<{ record: string }>(
                      `SELECT record FROM tasks WHERE conversation_id=? AND json_extract(record,'$.owner')=?
                AND json_extract(record,'$.kind')='pi.tool' LIMIT ${LIVE_TOOL_ORIGIN_SCAN_LIMIT + 1}`,
                      Number(conversationId),
                      Number(expected.carrier.task),
                    )
                    .map((row) => JSON.parse(row.record));
                  if (
                    !Number.isSafeInteger(assistantId) ||
                    !calls.length ||
                    calls.length > LIVE_TOOL_ORIGIN_SCAN_LIMIT ||
                    tasks.length !== calls.length
                  ) {
                    throw new Error('cli-native-tool-result-batch-mismatch');
                  }
                  return calls.map((call, callIndex): NativeToolResultReceipt => {
                    const matches = tasks.filter((task) => task?.input?.callId === call.id);
                    if (matches.length !== 1)
                      throw new Error('cli-native-tool-result-task-mismatch');
                    const fact = {
                      toolTaskId: String(matches[0].id),
                      assistantEntryId: String(assistantId),
                      generationTaskId: expected.carrier.task,
                    };
                    const message = assertNativeToolSourceInTx(tx, host, {
                      fact,
                      expected,
                      finalized: true,
                      call: {
                        callId: call.id,
                        callIndex,
                        sourceMessageId: `pi@${assistantId}`,
                        toolName: call.name,
                        args: call.arguments,
                      },
                      conversationId,
                      actor,
                      projectPath,
                    });
                    return { fact, message: message! };
                  });
                });
                await sourceValidators.get(conversationId)?.();
                assertOwner();
                return receipts;
              },
            };
            const freezeClone = <T>(v: T) => Object.freeze(structuredClone(v));
            const external = new NativeExternalTurn(
              adapter,
              {
                protocol:
                  resolved.protocol as import('../externalInvocationFacts').ExternalInvocationTarget['protocol'],
                executable: resolved.cliExecutable ?? '',
                ...(resolved.cliConfigRef ? { configRef: resolved.cliConfigRef } : {}),
                keyId: input.modelRef.keyId,
                modelId: input.modelRef.modelId,
                projectPath,
                sessionId: firstPhysicalSessionId,
                requestId: input.requestId,
                mode: input.externalMode ?? (input.tools.length ? 'closure-tools' : 'text-only'),
                budget: cliBudget!,
                ...(cliExecutionSource !== undefined
                  ? { executionSource: cliExecutionSource }
                  : {}),
                system: input.systemPrompt ?? '',
                messages: [],
                tools: input.tools,
                ...(externalThinking !== undefined ? { thinking: externalThinking } : {}),
                ...(effectiveGeneration !== undefined ? { generation: effectiveGeneration } : {}),
                ...(input.jsonCompletionAllowance !== undefined
                  ? { jsonCompletionAllowance: freezeClone(input.jsonCompletionAllowance) }
                  : {}),
                ...(input.markdownOutputAllocation !== undefined
                  ? { markdownOutputAllocation: freezeClone(input.markdownOutputAllocation) }
                  : {}),
                ...(input.maxOutputTokens !== undefined
                  ? { maxOutputTokens: input.maxOutputTokens }
                  : {}),
                maxRounds: cliBudget!.maxVisibleRounds,
                signal: input.abort,
              },
              initialHttp?.qualifyConsent ?? qualifyPrimary,
              async (reason, partial) => {
                await host.runtime.authority.cancelAuthorityQueued('conversation', conversationId);
                await input.conversation.abort(host.context);
                if (!partial) return;
                const tid = partial.taskId.trim() ? Number(partial.taskId) : 0;
                const existing =
                  Number.isSafeInteger(tid) && tid > 0
                    ? await host.runtime.adapter.all<{ id: number }>(
                        "SELECT id FROM entries WHERE conversation_id = ? AND json_extract(record, '$.kind') = 'pi.assistant' AND json_extract(record, '$.byTaskId') = ? LIMIT 1",
                        Number(conversationId),
                        tid,
                      )
                    : [];
                if (existing.length > 0) {
                  log(`pi host: skip duplicate partial ${conversationId} task=${partial.taskId}`);
                  return;
                }
                const errorMessage =
                  (typeof reason === 'string' ? reason.trim() : '') || 'turn-aborted';
                const partialTurn: PiNativeBridgeTurnInput & { readonly errorMessage?: string } = {
                  projectPath,
                  sessionId: input.externalSessionId!,
                  role: 'assistant',
                  content: partial.text,
                  reasoning: partial.reasoning,
                  modelRef: partial.modelRef,
                  usage: partial.usage,
                  isError: true,
                  stopReason: partial.stopReason,
                  errorMessage,
                  requestId: `cli-partial:${partial.attemptId}:${partial.taskId}`,
                  metadata: {
                    kind: 'native-cli-partial',
                    originalRequestId: input.requestId,
                    generationTaskId: partial.taskId,
                    invocationAttemptId: partial.attemptId,
                    conversationId,
                    ...(partial.modelIdentity ? { modelIdentity: partial.modelIdentity } : {}),
                  },
                };
                await late.ports.recordExternalTurn(partialTurn);
              },
              capabilities,
              {
                ...resolved,
                ...input.modelRef,
                vision:
                  resolved.vision ??
                  (capabilities?.nativeImageInput === 'unsupported' ? false : capabilities?.vision),
              },
              {
                entries: input.fallbacks ?? [],
                qualify: async (entry, fallbackIndex, physicalSessionId) => {
                  let selected: ResolvedModel;
                  try {
                    selected = (options.resolveExternalModel ?? resolveModel)(entry.ref);
                  } catch (error) {
                    throw new NativeExternalFallbackConfigurationError(
                      error instanceof Error ? error.message : String(error),
                    );
                  }
                  const { thinking: _httpPrimaryThinking, ...httpBaseGeneration } =
                    effectiveGeneration ?? {};
                  const httpGeneration = {
                    ...httpBaseGeneration,
                    ...(entry.thinking ? { thinking: entry.thinking } : {}),
                  };
                  if (!isCliProtocol(selected.protocol)) {
                    if (!isPiTextCarrierProtocol(selected.protocol))
                      throw new NativeExternalFallbackConfigurationError(
                        'HTTP fallback protocol unavailable',
                      );
                    if (httpGeneration.outputSchema !== undefined)
                      throw new ProtocolCapabilityError('native-output-schema-unsupported');
                    const fallbackProviderId = resolveAssignmentProviderId(
                      entry.ref.keyId,
                      input.lane === 'background',
                      undefined,
                    );
                    host.gateway.ensureModel({
                      ...entry.ref,
                      background: input.lane === 'background',
                    });
                    const hardLimits = (
                      host.gateway.models.getModel(fallbackProviderId, entry.ref.modelId) as
                        | { closureHardLimits?: GatewayModelHardLimits }
                        | undefined
                    )?.closureHardLimits;
                    if (
                      !hardLimits ||
                      (input.maxOutputTokens !== undefined &&
                        input.maxOutputTokens > hardLimits.maxOutputTokens)
                    )
                      throw new ProtocolCapabilityError(
                        'native-http-fallback-current-bound-unsupported',
                      );
                    return {
                      kind: 'http' as const,
                      resolved: selected,
                      ref: entry.ref,
                      hardLimits,
                      qualifyConsent: () => {
                        const actual = (options.resolveExternalModel ?? resolveModel)(entry.ref);
                        const current = (
                          host.gateway.models.getModel(fallbackProviderId, entry.ref.modelId) as
                            | { closureHardLimits?: GatewayModelHardLimits }
                            | undefined
                        )?.closureHardLimits;
                        if (
                          actual.protocol !== selected.protocol ||
                          JSON.stringify(current) !== JSON.stringify(hardLimits)
                        )
                          throw new ProtocolCapabilityError(
                            'native-http-fallback-current-bound-changed',
                          );
                      },
                      dispatch: (messages, streamOptions, onDelta, onUsage) =>
                        host.gateway.generateHttpFallback(
                          {
                            ref: entry.ref,
                            background: input.lane === 'background',
                            maxOutputTokens: input.maxOutputTokens ?? hardLimits.maxOutputTokens,
                            generation: httpGeneration,
                          },
                          messages,
                          streamOptions,
                          onDelta,
                          onUsage,
                        ),
                    };
                  }
                  input.abort.throwIfAborted();
                  const mode = options.resolveExternalTurnMode
                    ? await options.resolveExternalTurnMode(
                        entry.ref,
                        input.tools.length > 0,
                        input.externalMode,
                      )
                    : resolveCliTurnMode(
                        selected.protocol,
                        input.tools.length > 0,
                        input.externalMode,
                      );
                  if (mode === undefined)
                    throw new NativeExternalFallbackConfigurationError(
                      'CLI fallback turn mode unavailable',
                    );
                  const selectedAdapter = getCliProviderAdapter(selected.protocol);
                  if (!selectedAdapter)
                    throw new NativeExternalFallbackConfigurationError(
                      'CLI fallback provider unavailable',
                    );
                  await qualifyExternalTurn(entry.ref, mode);
                  // Exact original invocation facts, not the most recent installation or attempt.
                  let priorSource:
                    | import('@closure/shared-contracts').CliExecutionSource
                    | undefined;
                  if (saved !== undefined) {
                    const rows = await host.runtime.adapter.all<{ outcome_json: string }>(
                      `SELECT outcome_json FROM closure_pi_attempts WHERE conversation_id=? LIMIT ${RUN_BUDGET_TASK_HOLD_SCAN_LIMIT + 1}`,
                      conversationId,
                    );
                    if (rows.length > RUN_BUDGET_TASK_HOLD_SCAN_LIMIT)
                      throw new Error('cli-native-original-source-window-exhausted');
                    for (const row of rows) {
                      const invocation = JSON.parse(row.outcome_json ?? 'null')?.cliInvocation;
                      if (
                        invocation?.originalRequestId !== input.requestId ||
                        invocation.target?.fallbackIndex !== fallbackIndex
                      )
                        continue;
                      if (!externalTargetMatchesSelection(invocation.target, frozenControls))
                        throw new Error('cli-native-original-execution-source-unqualified');
                      const source = cliExecutionSourceSchema.parse(
                        invocation.target.executionSource,
                      );
                      if (priorSource && JSON.stringify(priorSource) !== JSON.stringify(source))
                        throw new Error('cli-native-original-execution-source-ambiguous');
                      priorSource = source;
                    }
                  }
                  input.abort.throwIfAborted();
                  const successorSignal = input.abort;
                  if (selectedAdapter.resolveExecutable && saved !== undefined)
                    throw new Error('cli-native-configuration-witness-unavailable');
                  const selectedExecution = await qualifyCliExecution(
                    selectedAdapter,
                    selected,
                    successorSignal,
                    priorSource,
                    {
                      scope: {
                        projectPath,
                        sessionId: physicalSessionId,
                        requestId: input.requestId,
                        conversationId,
                      },
                    },
                  );
                  if (selectedExecution.prepared) preparedTurns.add(selectedExecution.prepared);
                  selected = selectedExecution.resolved;
                  const selectedCapabilities = selectedExecution.capabilities;
                  const { thinking: _primaryThinking, ...baseGeneration } =
                    effectiveGeneration ?? {};
                  for (const key of input.apiOnlyGenerationKeys ?? []) delete baseGeneration[key];
                  const generation =
                    effectiveGeneration === undefined && entry.thinking === undefined
                      ? undefined
                      : {
                          ...baseGeneration,
                          ...(entry.thinking === undefined ? {} : { thinking: entry.thinking }),
                        };
                  const cliCap = input.apiOnlyOutputCap
                    ? selected.configuredMaxOutputTokens
                    : (input.maxOutputTokens ?? selected.configuredMaxOutputTokens);
                  assertCliInvocationCapabilities(selectedCapabilities, {
                    mode,
                    generation,
                    thinking: entry.thinking,
                    maxOutputTokens: cliCap,
                  });
                  return {
                    adapter: selectedAdapter,
                    resolved: selected,
                    ref: entry.ref,
                    mode,
                    tools: mode === 'text-only' ? [] : input.tools,
                    executionSource: selectedExecution.source,
                    prepared: selectedExecution.prepared,
                    capabilities: selectedCapabilities,
                    thinking: entry.thinking,
                    generation,
                    maxOutputTokens: cliCap,
                    qualifyConsent: qualifySelection(
                      entry.ref,
                      mode,
                      selectedExecution.source,
                      selectedExecution.resolved.vision,
                    ),
                  };
                },
                onSelected: (candidate) => {
                  input.onEvent({ kind: 'model_selected', modelRef: { ...candidate.ref } });
                  releaseActiveExternal?.();
                  if ('kind' in candidate) {
                    releaseActiveExternal = undefined;
                    return;
                  }
                  releaseActiveExternal = registerActiveCliTurn(
                    candidate.adapter.protocol,
                    async () => {
                      await host.runtime.authority.cancelAuthorityQueued(
                        'conversation',
                        conversationId,
                      );
                      await input.conversation.abort(host.context);
                      await external.close();
                    },
                  );
                },
              },
              initialHttp,
              execution?.prepared,
              async (carrier, signal, anchor, selection) => {
                if (
                  carrier.conversationId !== conversationId ||
                  carrier.model.modelId !== input.modelRef.modelId ||
                  carrier.model.provider !== providerId
                )
                  throw new Error('cli-native-physical-target-mismatch');
                const bounded = AbortSignal.any([qualificationSignal, signal]);
                await anchor.assertCurrent(bounded);
                const source = selection?.input.executionSource ?? execution?.source;
                const selectedAdapter = selection?.adapter ?? adapter;
                const selectedRef = selection
                  ? { keyId: selection.input.keyId, modelId: selection.input.modelId }
                  : input.modelRef;
                if (!source || !selectedAdapter)
                  throw new Error('cli-native-physical-source-anchor-unavailable');
                const currentSelectedModel = (options.resolveExternalModel ?? resolveModel)(
                  selectedRef,
                );
                assertCliExecutionSelection(source, currentSelectedModel);
                const sessionId = `closure-physical-${randomUUID()}`;
                const fresh = await qualifyCliExecution(
                  selectedAdapter,
                  qualificationModel(currentSelectedModel),
                  bounded,
                  undefined,
                  {
                    scope: { projectPath, sessionId, requestId: input.requestId, conversationId },
                  },
                );
                if (fresh.prepared) preparedTurns.add(fresh.prepared);
                try {
                  if (
                    !fresh.prepared ||
                    canonicalJsonHash(fresh.source as unknown as Json) !==
                      canonicalJsonHash(source as unknown as Json) ||
                    (selection &&
                      canonicalJsonHash(fresh.capabilities as unknown as Json) !==
                        canonicalJsonHash(selection.capabilities as unknown as Json))
                  )
                    throw new Error('cli-native-physical-source-changed');
                  await anchor.assertCurrent(bounded);
                  await fresh.prepared.assertCurrent(bounded);
                  return {
                    sessionId,
                    prepared: fresh.prepared,
                    assertSource: async (current) => {
                      assertCliExecutionSelection(
                        source,
                        (options.resolveExternalModel ?? resolveModel)(selectedRef),
                      );
                      // The invocation checks its current selected lease. After an
                      // eligible fallback this original fresh lease is retired.
                      await anchor.assertCurrent(current);
                    },
                  };
                } catch (error) {
                  try {
                    await fresh.prepared?.close();
                  } catch {
                    if (error instanceof Error)
                      Object.assign(error, { configurationCleanupFailed: true });
                  }
                  throw error;
                }
              },
              input.compaction === undefined ? undefined : input.maxOutputTokens,
              ownerValidation,
              undefined,
            );
            try {
              releaseExternal = host.gateway.bindExternalTurn(conversationId, external);
            } catch (error) {
              // The occupied gateway owner is unrelated. This exact new owner owns
              // its constructor listener/timers and initial (possibly unused) lease.
              try {
                await external.close();
              } catch (cleanupError) {
                throw new AggregateError(
                  [error, cleanupError],
                  error instanceof Error ? error.message : 'native-external-bind-failed',
                  { cause: error },
                );
              }
              throw error;
            }
            externalTurns.set(conversationId, external);
            if (cliPrimary)
              releaseActiveExternal = registerActiveCliTurn(adapter!.protocol, async () => {
                await host.runtime.authority.cancelAuthorityQueued('conversation', conversationId);
                await input.conversation.abort(host.context);
                await external.close();
              });
          }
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
              ...(input.toolErrorPolicy === undefined
                ? {}
                : { toolErrorPolicy: input.toolErrorPolicy }),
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
            if (!unchanged)
              return { status: 'error', error: 'external-owner-authority-issue-drift' };
            host.externalOwnerAuthority.set(conversationId, baseline);
          }
          const issued = host.runtime.authority.adjudicateMirror('conversation', conversationId, {
            actor,
            expectedProjectPath: projectPath,
          });
          if (!issued.ok) {
            return { status: 'error', error: `turn-authority-issue-failed: ${issued.code}` };
          }
          await withdrawStaleQueuedCompactions(
            host.runtime,
            input.conversation.id,
            host.context,
            now(),
          );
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
            if (
              input.configuredOrigin?.kind !== 'operation' &&
              input.exactOneShotOrigin === undefined
            )
              throw new Error('native-enhanced-solver-descendant-origin-required');
            enhancedSolverVisibility.set(conversationId, solverVisibility);
          }
          const guardedToolExec = wrapPreWriteBackupExecutor({
            projectPath,
            permissionMode: input.permissionMode,
            resolvePermissionMode: () =>
              resolveLiveWorkbenchPermissionMode(host, conversationId, input.permissionMode),
            executeTool: input.executeTool,
          });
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
              ...(thinkingLevelForAgent !== undefined
                ? { thinkingLevel: thinkingLevelForAgent }
                : {}),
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

          let aborted = false;
          const onAbort = (): void => {
            aborted = true;
            void input.conversation.abort(host.context).catch((error) => {
              log(
                `pi dialogue host: abort failed for ${conversationId}: ${
                  error instanceof Error ? error.message : String(error)
                }`,
              );
            });
          };
          if (input.abort.aborted) onAbort();
          else input.abort.addEventListener('abort', onAbort, { once: true });

          try {
            // configure/seedHistory await 窗口内中止同样不得进入提交（同上短路语义）。
            if (input.abort.aborted) return { status: 'aborted' };
            if (input.compaction !== undefined) {
              await input.validateSource?.();
              const entryRows = await host.runtime.adapter.all<{ record: string }>(
                'SELECT record FROM entries WHERE conversation_id = ? ORDER BY id ASC',
                Number(conversationId),
              );
              const nativeHistory = extractVerbalConstraintsFromNativeEntries(
                entryRows.map((row) => row.record),
              );
              const rawCompactionInstructions = input.compaction.instructions;
              const compactionInstructions = isLcmCompactionInstructions(rawCompactionInstructions)
                ? appendMissingVerbatimConstraintsToInstructions(
                    rawCompactionInstructions!,
                    nativeHistory.constraints,
                  )
                : buildCompactionInstructions({
                    targetTokens: Math.min(
                      Math.max(512, Math.floor((input.maxOutputTokens ?? 2_000) * 0.75)),
                      2_500,
                    ),
                    condensed: nativeHistory.hasPriorCompaction,
                    ...(rawCompactionInstructions?.trim()
                      ? { customInstructions: rawCompactionInstructions.trim() }
                      : {}),
                    ...(nativeHistory.constraints.length > 0
                      ? { verbatimConstraints: nativeHistory.constraints }
                      : {}),
                  });
              const taskId = await input.conversation.compact(compactionInstructions, host.context);
              const cancelTask = () => {
                void host.runtime.harness
                  .abortTask(taskId, host.context)
                  .catch((error) => log(`native compaction abort: ${String(error)}`));
              };
              if (input.abort.aborted) cancelTask();
              else input.abort.addEventListener('abort', cancelTask, { once: true });
              try {
                const task = await host.runtime.harness.waitForTask(taskId, host.context);
                const externalFailure = externalTurns.get(conversationId)?.failureOutcome();
                if (externalFailure?.kind === 'error')
                  return { status: 'error', error: externalFailure.message };
                if (task.state.status !== 'terminal')
                  return { status: 'error', error: 'native-compaction-task-not-terminal' };
                const taskOutcome = task.state.outcome;
                if (input.abort.aborted || taskOutcome.status === 'aborted')
                  return { status: 'aborted' };
                if (taskOutcome.status !== 'completed') {
                  externalTurns
                    .get(conversationId)
                    ?.markNativeBoundaryStopped('native-compaction-failed');
                  return {
                    status: 'error',
                    error:
                      externalTurns.get(conversationId)?.failureOutcome()?.message ??
                      `native-compaction-failed:${taskOutcome.status === 'failed' ? taskOutcome.error.message : taskOutcome.status}`,
                  };
                }
                await input.validateSource?.();
                const result = taskOutcome.result;
                let entryId = result.entryId;
                if (result.submissionId !== undefined) {
                  const placed = await host.runtime.adapter.get<{ id: number; record: string }>(
                    'SELECT id, record FROM submissions WHERE id = ?',
                    result.submissionId,
                  );
                  const record = placed ? JSON.parse(placed.record) : undefined;
                  if (
                    !record ||
                    record.type !== 'write' ||
                    record.status !== 'done' ||
                    record.requestId !== `compaction:${taskId}` ||
                    !Number.isSafeInteger(record.entry)
                  )
                    throw new Error('native-compaction-placement-unavailable');
                  entryId = record.entry;
                }
                externalTurns.get(conversationId)?.markNativeCompactionCompleted();
                return {
                  status: 'completed',
                  ...(entryId === undefined ? {} : { answerEntryId: String(entryId) }),
                };
              } finally {
                input.abort.removeEventListener('abort', cancelTask);
              }
            }
            const submission = await input.conversation.submit(
              {
                type: 'input',
                content: input.content,
                requestId: input.requestId,
                whenBusy: 'reject',
              },
              host.context,
            );
            const settled = await submission.wait(host.context);
            await workbenchInputs.retire(conversationId);
            if (settled.status === 'done') {
              const external = externalTurns.get(conversationId);
              await external?.markNativeCompleted();
              try {
                await external?.retireCompletedGeneration();
              } catch (error) {
                externalCloseError ??= error;
                log('pi dialogue host: owned completed generation retire failed');
              }
              if (external?.supportsSummaryCarrier) {
                const joinContext = withAbortSignal(external.completionSignal, host.context);
                await runPostDoneSummaryMaintenance({
                  seal: () => external.sealSummaryAdmissions(),
                  inspectOrigin: (record) =>
                    host.runtime.adapter.transactionSyncQueued((tx) =>
                      verifySummaryOriginInTx(tx, {
                        conversationId,
                        nativeConversationId: nativeId(conversationId),
                        actor,
                        attemptId: record.attemptId,
                        taskId: record.taskId,
                        nativeTaskId: nativeId(record.taskId),
                        carrierAttempt: record.carrier.attempt,
                        modelProvider: record.carrier.model.provider,
                        modelId: record.carrier.model.modelId,
                        originalRequestId: record.originalRequestId,
                      }),
                    ),
                  waitAndVerify: async (record) => {
                    let task;
                    try {
                      task = await host.runtime.harness.waitForTask(
                        nativeId(record.taskId) as TaskId,
                        joinContext,
                      );
                    } finally {
                      external.finishSealedRollingTask(record.taskId);
                    }
                    if (task.state.status !== 'terminal')
                      throw new Error('cli-native-summary-join-not-terminal');
                    const outcomeStatus = task.state.outcome.status;
                    if (outcomeStatus === 'completed') {
                      const finalRecord =
                        external.latestSummaryAdmissionForTask(record.taskId) ?? record;
                      const result =
                        task.state.status === 'terminal' &&
                        task.state.outcome.status === 'completed'
                          ? task.state.outcome.result
                          : undefined;
                      await host.runtime.adapter.transactionSyncQueued((tx) => {
                        if (finalRecord.attemptId !== record.attemptId) {
                          verifySummaryOriginInTx(tx, {
                            conversationId,
                            nativeConversationId: nativeId(conversationId),
                            actor,
                            attemptId: finalRecord.attemptId,
                            taskId: finalRecord.taskId,
                            nativeTaskId: nativeId(finalRecord.taskId),
                            carrierAttempt: finalRecord.carrier.attempt,
                            modelProvider: finalRecord.carrier.model.provider,
                            modelId: finalRecord.carrier.model.modelId,
                            originalRequestId: finalRecord.originalRequestId,
                          });
                        }
                        verifySummaryPlacementInTx(tx, {
                          conversationId,
                          nativeConversationId: nativeId(conversationId),
                          attemptId: finalRecord.attemptId,
                          taskId: finalRecord.taskId,
                          firstKept: finalRecord.carrier.firstKept,
                          result,
                        });
                      });
                    }
                    return { outcomeStatus };
                  },
                  validateFinal: async () => {
                    await input.validateSource?.();
                    await external.assertCompletionCurrent();
                  },
                  abortTask: (taskId) =>
                    host.runtime.harness.abortTask(nativeId(taskId) as TaskId, host.context),
                  isOuterAborted: () => aborted || input.abort.aborted,
                  log,
                });
              }
              return { status: 'completed', answerEntryId: String(settled.answer) };
            }
            // leaf 5f-B 缺陷修复（§5f 验证窗发现）：turn 终局 surface（此处 error/aborted；
            // done 由 wrapper settled 侧同清）= native generation 已放弃，同 task
            // stock-retry 窗关闭。清 unknownPresent 的会话级 admission hold——进程内与
            // 跨进程持久语义对齐（fresh host 放行同会话新 task；此前该 flag 无任何生产
            // 清点，provider 失败后同会话后续轮进程内永久 hold 直到重启）。unknown 的
            // 保守账不动：同 task 再驱仍被 unknownResidue typed 拒，预算域仍计该 attempt
            // 的 held 预留。
            host.runtime.services.clearUnknownPresent(conversationId);
            if (aborted) return { status: 'aborted' };
            const externalFailure = externalTurns.get(conversationId)?.failureOutcome();
            if (externalFailure?.kind === 'error')
              return { status: 'error', error: externalFailure.message };
            if (settled.reason === 'aborted') return { status: 'aborted' };
            if (externalFailure === undefined && settled.reason === 'domain-wait') {
              // A source/preparation fault is not an ordinary native boundary.
              // Recheck the real source before classifying bounded provider cleanup.
              await sourceValidators.get(conversationId)?.();
              input.abort.throwIfAborted();
              externalTurns
                .get(conversationId)
                ?.markNativeBoundaryStopped(
                  `native-boundary:${settled.reason}${typeof settled.detail === 'string' ? ':' + settled.detail : ''}`,
                );
            }
            // MR-3 D3-B01：unanswered 的 detail（failModelError/faulted 的 error message）
            // 如实随行——轮数保险丝拒绝（turn-round-budget-exceeded:maxRounds=<N>）与真实
            // provider model_error 由此可区分，wrapper 不猜原因。
            const detailText =
              typeof settled.detail === 'string' && settled.detail !== ''
                ? `: ${settled.detail}`
                : '';
            return { status: 'error', error: `unanswered: ${settled.reason}${detailText}` };
          } catch (error) {
            if (aborted) return { status: 'aborted' };
            if (error instanceof ConversationBusy) {
              return { status: 'error', error: 'conversation-busy' };
            }
            if (error instanceof PiSubmissionConflictError) {
              return { status: 'error', error: `submission-conflict: ${error.message}` };
            }
            if (error instanceof PiRunBudgetReseedError) {
              return { status: 'error', error: `run-budget-reseed-conflict: ${error.message}` };
            }
            // native requestId 复用检查先于 Closure domain gate 抛自身错误形态
            //（submission-payload-conflict: … with a different payload）——归一到同一
            // submission-conflict 家族，typed 合同保持单一可观察面（D2 dialogue leaf 证据）。
            const messageText = error instanceof Error ? error.message : String(error);
            if (messageText.includes('submission-payload-conflict')) {
              return { status: 'error', error: `submission-conflict: ${messageText}` };
            }
            return {
              status: 'error',
              error: error instanceof Error ? error.message : String(error),
            };
          } finally {
            input.abort.removeEventListener('abort', onAbort);
            await projection.stop();
          }
        } finally {
          const external = externalTurns.get(conversationId);
          if (releaseExternal) {
            try {
              await external?.close();
            } catch (error) {
              externalCloseError ??= error;
              log('pi dialogue host: owned external cleanup failed');
            } finally {
              releaseActiveExternal?.();
              releaseExternal();
              externalTurns.delete(conversationId);
            }
          }
          // Also owns preparations rejected after qualification but before carrier binding.
          for (const prepared of preparedTurns) {
            try {
              await prepared.close();
            } catch (error) {
              externalCloseError ??= error;
              log('pi dialogue host: owned configuration cleanup failed');
            }
          }
          if (saved === undefined && externalCloseError === undefined) {
            try {
              await discardNeverAdmittedTurnIdentity(host.runtime.adapter, {
                projectPath,
                actor,
                conversationId,
                requestId: input.requestId,
                expectedHash: assignmentHash,
                token: turnToken,
                activeTurns: host.activeTurns,
                identities: host.turnIdentity,
              });
            } catch {
              log('pi dialogue host: pre-admission identity cleanup could not be proved');
            }
          }
          if (host.activeTurns.get(conversationId) === turnToken) {
            sourceValidators.delete(conversationId);
            chapterParentSourceGuards.delete(conversationId);
            toolOriginalRequests.delete(conversationId);
            toolSelections.delete(conversationId);
            operationBinders.delete(conversationId);
            host.admittedFacts.delete(conversationId);
            host.externalOwnerAuthority.delete(conversationId);
            host.toolExecute.delete(conversationId);
            host.rawToolExecute.delete(conversationId);
            enhancedSolverVisibility.delete(conversationId);
            host.stopMarkers.delete(conversationId);
            host.markerHit.delete(conversationId);
            host.turnRoundBudget.delete(conversationId);
            host.turnAssistantRounds.delete(conversationId);
            host.activeRunBudget.delete(conversationId);
            if (host.toolVisibility.get(conversationId)?.token === turnToken)
              host.toolVisibility.delete(conversationId);
            if (host.toolErrorPolicies.get(conversationId)?.token === turnToken)
              host.toolErrorPolicies.delete(conversationId);
            if (host.contextUsageEvents.get(conversationId)?.token === turnToken)
              host.contextUsageEvents.delete(conversationId);
            stepRequestStartMs.delete(conversationId);
          }
        }
      })();
      const enhancedIntake = enhancedConversationIntakes.get(conversationId);
      const deferForSafetyFallback =
        safetyRefusalFallbackConversations.has(conversationId) &&
        outcome.status !== 'aborted' &&
        (await isNativeSafetyRefusalOutcome(host, conversationId, outcome));
      if (
        (!enhancedIntake ||
          nativeSourceHash(enhancedIntake.ref.operation) !==
            nativeSourceHash(enhancedIntake.operation)) &&
        !deferForSafetyFallback
      ) {
        await finishNativeTurn(host, conversationId, input.requestId, outcome.status);
      } else {
        deferredTurnFinishes.set(conversationId, input.requestId);
      }
      if (externalCloseError !== undefined && outcome.status === 'completed')
        throw externalCloseError;
      return outcome;
    } catch (error) {
      turnCompletionError = error;
      throw error;
    } finally {
      turnToken.lifetime.abort(new Error('native-original-request-ended'));
      if (host.activeTurns.get(conversationId) === turnToken)
        host.activeTurns.delete(conversationId);
      const intake = enhancedConversationIntakes.get(conversationId);
      if (intake && nativeSourceHash(intake.ref.operation) !== nativeSourceHash(intake.operation))
        enhancedConversationIntakes.delete(conversationId);
      settleTurn(
        turnCompletionError !== undefined
          ? { error: turnCompletionError }
          : externalCloseError === undefined
            ? {}
            : { error: externalCloseError },
      );
    }
  };

  const finishNativeTurn = async (
    host: ProjectHostState,
    conversationId: string,
    requestId: string,
    status: TurnOutcome['status'],
  ) => {
    if (deferredTurnFinishes.get(conversationId) === requestId)
      deferredTurnFinishes.delete(conversationId);
    // 持久执行态轮末不再自动回收回 discussion，直到人类在盾牌下拉手动切回 discussion。
    await workbenchCheckpoints.finish(conversationId, requestId, status);
  };

  // ── card run 记录（typed command/inputRevision/attempt/ownerEpoch/budget lineage）──

  /** 请求身份的规范投影 → sha256（replay 幂等/冲突判定的 host 侧真值）。 */
  const cardPayloadHashOf = (input: PiNativeCardRunInput): string =>
    createHash('sha256')
      .update(
        JSON.stringify({
          cardId: input.cardId,
          commandId: input.commandId,
          content: input.content,
          inputRevision: input.inputRevision,
          ...(input.systemPrompt !== undefined ? { systemPrompt: input.systemPrompt } : {}),
          ...(input.tools !== undefined ? { tools: input.tools } : {}),
          ...(input.modelRef !== undefined ? { modelRef: input.modelRef } : {}),
          ...(input.thinkingLevel !== undefined ? { thinkingLevel: input.thinkingLevel } : {}),
          ...(input.thinkingOverride !== undefined
            ? { thinkingOverride: input.thinkingOverride }
            : {}),
          permissionMode: input.permissionMode,
          ...(input.media !== undefined ? { media: [...input.media] } : {}),
          budgetLineage: input.budgetLineage,
          ...(input.fallbacks !== undefined ? { fallbacks: input.fallbacks } : {}),
        }),
      )
      .digest('hex');

  const loadCardRun = async (
    host: ProjectHostState,
    cardId: string,
    commandId: string,
  ): Promise<CardRunRow | undefined> =>
    host.runtime.adapter.get<CardRunRow>(
      `SELECT run_id, card_id, conversation_id, command_id, input_revision, attempt, owner_epoch, budget_lineage, payload_hash, status, sealed_result_json, native_task_id
       FROM closure_pi_card_runs WHERE card_id = ? AND command_id = ? AND project_path = ?`,
      cardId,
      commandId,
      projectPath,
    );

  const currentCardEpoch = async (host: ProjectHostState, cardId: string): Promise<number> =>
    (
      await host.runtime.adapter.get<{ epoch: number }>(
        `SELECT COALESCE(MAX(owner_epoch), 1) AS epoch FROM closure_pi_card_runs WHERE card_id = ? AND project_path = ?`,
        cardId,
        projectPath,
      )
    )?.epoch ?? 1;

  const recordCardRunRow = async (
    host: ProjectHostState,
    input: PiNativeCardRunInput,
    conversationId: string,
  ): Promise<CardRunRow> => {
    const runId = `pi-card-run-${randomUUID()}`;
    const payloadHash = cardPayloadHashOf(input);
    // epoch 读取与插行同短事务：并发 follow-up 不会双双读到同值；UNIQUE 兜底。
    // D2-I03：每 run/follow-up 单调 +1（首 run = 1，追问 = 2……）——stale owner 的
    // 取消/回执对不齐当前 epoch（cancelCardRuns epoch 门 + 行级 status 守卫）。
    const ownerEpoch = host.runtime.adapter.transactionSync((tx) => {
      const epochRow = tx.getSync<{ epoch: number }>(
        `SELECT COALESCE(MAX(owner_epoch), 0) + 1 AS epoch FROM closure_pi_card_runs WHERE card_id = ? AND project_path = ?`,
        input.cardId,
        projectPath,
      );
      const epoch = epochRow?.epoch ?? 1;
      tx.runSync(
        `INSERT INTO closure_pi_card_runs
           (run_id, card_id, project_path, conversation_id, command_id, request_id, input_revision, attempt, owner_epoch,
            budget_lineage, payload_hash, status, created_at_ms, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, 'running', ?, ?)`,
        runId,
        input.cardId,
        projectPath,
        conversationId,
        input.commandId,
        `card:${input.cardId}:${input.commandId}`,
        input.inputRevision,
        epoch,
        input.budgetLineage,
        payloadHash,
        now(),
        now(),
      );
      return epoch;
    });
    return {
      run_id: runId,
      card_id: input.cardId,
      conversation_id: conversationId,
      command_id: input.commandId,
      input_revision: input.inputRevision,
      attempt: 1,
      owner_epoch: ownerEpoch,
      budget_lineage: input.budgetLineage,
      payload_hash: payloadHash,
      status: 'running',
      sealed_result_json: null,
      native_task_id: null,
    };
  };

  /**
   * D2-I03：同 command 的接纳串行（loadCardRun 判重 → 行写入 → 任务创建 → id 回填
   * 的原子窗）。并发同 command 调用（同载荷重放/异载荷冲突）在窗内排队后按已落
   * 真值判定——不产生第二枚任务/第二执行（D-E04 同 key 复用；跨进程由 owner fence
   * 单宿主保证）。锁只包接纳，任务终局等待在锁外（长等待不阻塞其他 command）。
   */
  const withCardCommandLock = async <T>(
    host: ProjectHostState,
    key: string,
    fn: () => Promise<T>,
  ): Promise<T> => {
    const prior = host.cardRunCommandLocks.get(key) ?? Promise.resolve();
    const next = prior.then(fn, fn);
    host.cardRunCommandLocks.set(
      key,
      next.then(
        () => undefined,
        () => undefined,
      ),
    );
    return next;
  };

  /**
   * D2-I03：lineage 累计模型用量——直接汇总本卡 conversation 已 settle 物理请求的
   * attempts 台账（唯一预算权威，无第二账本）。follow-up 复用同 conversation =
   * 累计不重置。
   */
  const cumulativeCardUsage = (
    host: ProjectHostState,
    conversationId: string,
  ): PiNativeUsage | undefined => {
    const rows = host.runtime.adapter.transactionSync((tx) =>
      tx.allSync<{ usage_json: string | null }>(
        `SELECT usage_json FROM closure_pi_attempts
         WHERE conversation_id = ? AND status != 'denied'`,
        conversationId,
      ),
    );
    if (rows.length === 0) return undefined;
    const fields = {
      promptTokens: 'input',
      completionTokens: 'output',
      totalTokens: 'totalTokens',
      thinkingTokens: 'reasoning',
      cacheReadTokens: 'cacheRead',
      cacheWriteTokens: 'cacheWrite',
    } as const;
    const sum: PiNativeUsage = {};
    for (const [publicField, storedField] of Object.entries(fields)) {
      let total = 0;
      let complete = true;
      for (const row of rows) {
        try {
          const value = JSON.parse(row.usage_json ?? '')[storedField];
          if (!Number.isSafeInteger(value) || value < 0) {
            complete = false;
            break;
          }
          total += value;
        } catch {
          complete = false;
          break;
        }
      }
      if (complete) (sum as Record<string, number>)[publicField] = total;
    }
    return Object.keys(sum).length ? sum : undefined;
  };

  const cardRunRecordOf = (host: ProjectHostState, row: CardRunRow): PiNativeCardRunRecord => ({
    runId: row.run_id,
    cardId: row.card_id,
    commandId: row.command_id,
    conversationId: row.conversation_id,
    inputRevision: row.input_revision,
    attempt: row.attempt,
    ownerEpoch: row.owner_epoch,
    budgetLineage: row.budget_lineage,
    status: row.status,
    ...(row.native_task_id !== null ? { nativeTaskId: row.native_task_id } : {}),
    ...{
      cumulativeUsage:
        row.conversation_id !== '0' ? cumulativeCardUsage(host, row.conversation_id) : undefined,
    },
    ...(row.sealed_result_json !== null
      ? { sealedResult: JSON.parse(row.sealed_result_json) as Record<string, unknown> }
      : {}),
  });

  /**
   * replay/恢复窗的 durable 证据重构：从 native entry 原文提取 assistant 文本 +
   * stopReason + usage（派生只读）。D5 修正 A4：fresh-process 同 id 同载荷重放的
   * usage/finishReason 自已提交 entry 回读（native entry 是权威原文）；真不可得
   * 字段保持缺席（unknown，不虚构）。
   */
  const readAssistantEntryEvidence = async (
    host: ProjectHostState,
    conversationId: string,
    entryId: string,
  ): Promise<{
    text: string;
    reasoning?: string;
    reasoningSignature?: string;
    stopReason: string | undefined;
    usage: PiNativeUsage | undefined;
  }> => {
    const conversation = await host.runtime.harness.conversation(
      Number(conversationId) as ConversationId,
      host.context,
    );
    if (conversation === undefined) return { text: '', stopReason: undefined, usage: undefined };
    // CR-40（Closure review blind#4/edge#2）：单页 50 条窗口外的 answer entry 曾被静默
    // 读成空内容并按 replay 成功上报。改为 cursor 分页有界回读（新→旧），耗尽仍未见 =
    // typed throw（响亮失败，绝不静默空回放）；找不到 model 面（display/bookkeeping）
    // 仍按既有语义返回空文本。
    let cursor: Parameters<Conversation['entries']>[2] = undefined;
    for (let page = 0; page < REPLAY_EVIDENCE_MAX_PAGES; page++) {
      const result = await conversation.entries({}, 50, cursor, host.context);
      for (const entry of result.items) {
        if (String(entry.id) !== entryId) continue;
        const message = entry.model?.[0] as AssistantMessage | undefined;
        if (message === undefined) return { text: '', stopReason: undefined, usage: undefined };
        const thinking = message.content.filter(
          (part): part is ThinkingContent => part.type === 'thinking',
        );
        const signatures = new Set(
          thinking.flatMap((part) => (part.thinkingSignature ? [part.thinkingSignature] : [])),
        );
        return {
          text: message.content
            .map((part) => (part.type === 'text' ? (part as TextContent).text : ''))
            .join(''),
          ...(thinking.length > 0
            ? { reasoning: thinking.map((part) => part.thinking).join('\n\n') }
            : {}),
          ...(signatures.size === 1 ? { reasoningSignature: [...signatures][0] } : {}),
          stopReason: message.stopReason,
          usage: projectAssistantUsage(message),
        };
      }
      if (result.next === undefined) break;
      cursor = result.next;
    }
    throw new Error(
      `pi host: assistant entry ${entryId} not found within ${REPLAY_EVIDENCE_MAX_PAGES} pages of conversation ${conversationId} (replay evidence must resolve or fail loudly, never replay empty)`,
    );
  };

  /** replay/恢复窗的内容重构：从 native entry 原文提取 assistant 文本（派生只读）。 */
  const readAssistantEntryText = async (
    host: ProjectHostState,
    conversationId: string,
    entryId: string,
  ): Promise<string> => {
    const evidence = await readAssistantEntryEvidence(host, conversationId, entryId);
    return evidence.text;
  };

  /**
   * MR-6 R2：活动卡会话只读视图投影。native scan newest-first（`entries` 合同），
   * DTO 视图升序 → 逆序；role 取 message 原值透传（不发明枚举）；EntryRecord 模型
   * 面无时间戳——atMs 恒 0（未提供，不虚构）。文本部分机械拼接，无 model 条目
   * （display/bookkeeping entry）跳过。
   */
  const readConversationEntriesView = async (
    host: ProjectHostState,
    conversationId: string,
    limit: number,
  ): Promise<ResearchActivityConversationEntry[]> => {
    const conversation = await host.runtime.harness.conversation(
      Number(conversationId) as ConversationId,
      host.context,
    );
    if (conversation === undefined) return [];
    const page = await conversation.entries(
      {},
      Math.max(1, Math.min(limit, 50)),
      undefined,
      host.context,
    );
    const entries: ResearchActivityConversationEntry[] = [];
    const visibility = await (await enhancedConversationService(host)).readConversationVisibility(
      conversationId,
    );
    for (const entry of filterNativeEnhancedConversationHistory(
      [...page.items].reverse(),
      visibility,
    )) {
      const message = entry.model?.[0] as
        | { readonly role?: unknown; readonly content?: unknown }
        | undefined;
      if (message === undefined || typeof message.role !== 'string') continue;
      // content 两种真实形态：对话轮 = parts 数组；活动卡跑提示 = 纯文本 string
      // （runResearchCard 直接以文本提交）。string 整体即用户文本；其余形态空串
      // （不伪造历史）。投影对两者都机械处理，任一形态不得抛错逃逸只读视图。
      const content = message.content;
      const text =
        typeof content === 'string'
          ? content
          : (Array.isArray(content) ? content : [])
              .map((part) => {
                const typed = part as { readonly type?: unknown; readonly text?: unknown };
                return typed.type === 'text' && typeof typed.text === 'string' ? typed.text : '';
              })
              .join('');
      entries.push({ entryId: String(entry.id), role: message.role, text, atMs: 0 });
    }
    return entries;
  };

  const finishCardRun = (
    host: ProjectHostState,
    runId: string,
    status: 'completed' | 'aborted' | 'failed',
  ): void => {
    host.runtime.adapter.transactionSync((tx) => {
      tx.runSync(
        `UPDATE closure_pi_card_runs SET status = ?, updated_at_ms = ? WHERE run_id = ? AND status = 'running'`,
        status,
        now(),
        runId,
      );
    });
  };

  late.executeTurn = executeTurn;
  late.readAssistantEntryText = readAssistantEntryText;
  late.readConversationEntriesView = readConversationEntriesView;

  return {
    cardPayloadHashOf,
    cardRunRecordOf,
    currentCardEpoch,
    executeTurn,
    finishCardRun,
    finishNativeTurn,
    loadCardRun,
    mapThinkingLevel,
    readAssistantEntryEvidence,
    readAssistantEntryText,
    recordCardRunRow,
    resolveTurnRunBudget,
    withCardCommandLock,
  };
}

export type HostTurnEngine = ReturnType<typeof createHostTurnEngine>;
