import type { NativeEnhancedConversation } from '../nativeEnhancedConversation';
import { projectNativeEnhancedCompaction } from '../nativeEnhancedContext';
import { captureNativeEnhancedProjectFiles } from '../nativeEnhancedProjectFiles';
import {
  assertNativeModelBillingCurrent,
  captureNativeModelBilling,
} from '../nativeEnhancedModelBilling';
import { type NativeModelBudgetFacts, prepareNativeModelBudget } from '../nativeModelBudget';
import type { PiNativeEnhancedGoalRunInput } from '@closure/shared-contracts';
import { captureNativeEnhancedGeneration } from '../nativeEnhancedCapture';
import { readModelConfigFromDisk } from '../../../ipc/configIpc';
import {
  assertNotShowcaseSandboxWrite,
  resolveProjectEffectiveRatingTrack,
} from '../../../ipc/showcaseExecutionPolicy';
import { readNativeEnhancedGoalState, nativeEnhancedGoalId } from '../nativeEnhancedGoalStore';
import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import { AsyncLocalStorage } from 'node:async_hooks';
import { currentChatgptPlanTurn, assertChatgptPlanMutationCurrent } from '../chatgptPlanNative';
import { currentCommitSeq } from '../hostFacts';
import {
  type SourceUpdateResumePlan,
  readSourceUpdateActionHistoryInTx,
} from '../sourceUpdateResumeFacts';
import type { NativeRestoreWriteOwner } from '../nativeRestoreAuthorWrite';
import { assertNativeSourceUpdateCurrentInTx } from '../sourceUpdateActions';
import {
  type NativeEnhancedSummaryIntake,
  readNativeEnhancedSummaryIntake,
} from '../nativeEnhancedSummary';
import type { WorkbenchSourceUpdateView } from '@closure/shared-contracts';
import { createNativeAuthorActionWriter } from '../nativeAuthorActionWrite';
import {
  type DiscussionExecutionBudget,
  createWorkbenchDiscussionPlans,
} from '../workbenchDiscussionPlans';
import { assertWorkbenchInheritedEffect } from '../workbenchInheritance';
import { WorkbenchCheckpoints } from '../workbenchCheckpoints';
import { WorkbenchInputLine } from '../workbenchInputLine';
import { DEFAULT_NATIVE_DIALOGUE_ACTOR } from '../nativeSessionPresentationWitness';
import { mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { defineTask, defineExtension } from '@earendil-works/pi-durable';
import type { ConversationId, TaskId, Conversation } from '@earendil-works/pi-durable';
import type { UserMessage } from '@earendil-works/pi-ai';
import type {
  PiNativeOperationRef,
  PiNativeLiveToolOccurrence,
  PiNativeOperationOneShotInput,
  PiNativeToolSpec,
  ModelRef,
  PiNativeOneShotInput,
  NativeAuthorToolSourceRef,
  PiNativeThinkingLevel,
  PiNativeTurnInput,
  PiNativeHistoryMessage,
  GenerateFallbackEntry,
  PiNativeGenerationControls,
  PiNativeTurnEvent,
  PiNativeToolExecute,
  ResearchActivityConversationEntry,
} from '@closure/shared-contracts';
import { loadProject } from '../../../sync';
import { resolveModel } from '../../../ipc/modelGatewayIpc';
import { readNativeForkPoint, readNativeBranchOrigin } from '../nativeBranchOrigin';
import type { DocumentParseNativeOwnerRegistration } from '../../../research/documentParseService';
import type { NativeOriginalRequestBookend } from '../nativeOriginalRequestBookend';
import type { NativeInboxDocumentDelivery } from '../nativeInboxDocumentContext';
import { isCliProtocol, formatCliBridgeConsentError } from '@closure/shared-contracts';
import type { NativeExternalTurn } from '../../cliBridge/nativeExternalTurn';
import { readCliBridgeConsent } from '../../cliBridge/consent';
import { TOOL_ERROR_ROUNDS_WAIT_REASON } from '../toolErrorRounds';
import { parseNativeLiveToolOccurrence } from '../nativeOriginalRequestWitness';
import { DEFAULT_HOST_MAX_VIEW_TOKENS } from '../../lcm';
import type { DomainBoundaryPolicy } from '../boundary';
import { createAgyCompactionSettings as agySettings } from '../../cliBridge/antigravityAcpSessionPolicy';
import { isClosurePiRuntimeAdapterClosed, openClosurePiDurableRuntime } from '../factory';
import { sameRunBudgetBindingBlock, readRunBudgetFromBindingJson } from '../runBudget';
import {
  OPERATION_REVISION,
  parseNativeOperationSnapshot,
  OPERATION_LINEAGE_REVISION,
  OPERATION_ORIGIN_REVISION,
  parseNativeConfiguredRole,
  type NativeConfiguredRole,
  type NativeOperationSnapshot,
} from '../nativeOperation';
import {
  currentNativeToolOccurrence,
  nativeSourceHash,
  assertNativeOperationToolsSettledInTx,
} from '../nativeOperationTool';
import { externalAuthorityRowMatches } from '../externalAuthoritySnapshot';
import {
  type NativeChapterAuthorContinuation,
  captureNativeChapterContinuationWitness,
} from '../nativeChapterAuthorContinuation';
import { SqliteQueueBusyError, type BetterSqliteTransactionContext } from '../sqliteAdapter';
import type {
  PiRunBudgetBindingBlock,
  PiAttemptRunBudgetResolution,
} from '@closure/shared-contracts';
import { createGatewayModels, realKeyIdOf } from '../modelsGateway';
import {
  openClosureCodeModeLayer,
  buildCodeModeExtension,
  registerCodeModeManifests,
} from '../../codeMode';
import type { ClosureCodeModeLayer } from '../../codeMode';
import type { GatewayServicesOptions } from '../gatewayServices';
import { ClosureAuthorApplicationLane } from '../../researchAuthor';
import { captureNativeToolManifest as captureToolManifest } from '../nativeOperationTool';
import {
  assertConfiguredRoleControls,
  CARD_RUN_TASK_NAME,
  CARD_RUNS_EXTENSION_NAME,
  type CardRunTaskInput,
  type ClosureDialogueHost,
  type ClosureDialogueHostOptions,
  closureDialogueOwnerId,
  type ConfiguredOrigin,
  type DialogueHostAllPorts,
  type EnhancedPreflightOutcome,
  evaluateAdmittedTurnFacts,
  isNativePermissionMode,
  nativeId,
  type NativeOwnerReadContext,
  type NativeReadTail,
  type NativeTurnControls,
  originalThinkingControl,
  type ProjectHostState,
  type ReadContextSourceValidationScope,
  sessionRefusal,
  TOOL_VISIBILITY_REVISION,
  TURN_CONTROLS_REVISION,
  type TurnOutcome,
  type TurnToolErrorPolicy,
} from './typesAndGuards';
import { createNativeOwnerReadSelectors } from './ownerReadSelectors';

export interface DialogueHostLifecycleControl {
  isUnavailable(): boolean;
  getFailureError(): unknown;
  releaseAfterEviction(): void;
  setUnexpectedCloseListener(listener: ((error: unknown) => void) | undefined): void;
}
const hostLifecycleControls = new WeakMap<ClosureDialogueHost, DialogueHostLifecycleControl>();
export const registerDialogueHostLifecycleControl = (
  host: ClosureDialogueHost,
  control: DialogueHostLifecycleControl,
): void => {
  hostLifecycleControls.set(host, control);
};
export const getDialogueHostLifecycleControl = (
  host: ClosureDialogueHost,
): DialogueHostLifecycleControl | undefined => hostLifecycleControls.get(host);

export interface HostMutableState {
  state: ProjectHostState | undefined;
  codeModeLayerRef: ClosureCodeModeLayer | undefined;
  opening: Promise<ProjectHostState> | undefined;
  restoreOwner: NativeRestoreWriteOwner | undefined;
  closing: Promise<void> | undefined;
  runtimeFailed: boolean;
  runtimeFailureError: unknown;
  documentParserRegistration: DocumentParseNativeOwnerRegistration | undefined;
  documentParserAssertCurrent: (() => void) | undefined;
  documentParserReadAdmission: (() => () => void) | undefined;
  documentParserOpening: Promise<void> | undefined;
  documentParserIntakeClosed: boolean;
  nativeForkMappingHookInstalled: boolean;
  hostLiveChecks: Set<(parentSessionId: string) => boolean> | undefined;
}

export interface HostLateBindings {
  chapterAuthorActive: Map<string, NativeChapterAuthorContinuation>;
  chapterAuthorWitnessInTx: (
    host: ProjectHostState,
    tx: BetterSqliteTransactionContext,
    sessionId: string,
    requestId: string,
  ) => ReturnType<typeof captureNativeChapterContinuationWitness> | undefined;
  chapterOperationKey: (operation: PiNativeOperationRef) => string;
  enhancedConversationService: (host: ProjectHostState) => Promise<NativeEnhancedConversation>;
  enhancedGoalContinuationControllers: Map<string, AbortController>;
  enhancedGoalControllers: Map<string, AbortController>;
  inChapterAuthorScope: <T>(proof: NativeChapterAuthorContinuation | undefined, run: () => T) => T;
  readConfiguredOriginInTx: (
    host: ProjectHostState,
    tx: BetterSqliteTransactionContext,
    origin: ConfiguredOrigin,
    existingTool?: boolean,
    admittedLocal?: NativeOperationSnapshot,
  ) => {
    block: PiRunBudgetBindingBlock;
    conversationId: string;
    revisions: Record<string, string>;
    selection: NativeConfiguredRole;
    lineage?: readonly PiNativeOperationRef[];
    executionBudget?: DiscussionExecutionBudget;
  };
  qualifyNativeAuthorSourceInTx: (
    host: ProjectHostState,
    tx: BetterSqliteTransactionContext,
    source: NativeAuthorToolSourceRef,
    publication?: { proposalId: string; version: number; manifestHash: string },
  ) => void;
  executeTurn: (
    host: ProjectHostState,
    input: {
      conversation: Conversation;
      lane: 'dialogue' | 'background';
      modelRef: ModelRef;
      systemPrompt: string | undefined;
      thinkingLevel: PiNativeThinkingLevel | undefined;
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
  ) => Promise<TurnOutcome>;
  readAssistantEntryText: (
    host: ProjectHostState,
    conversationId: string,
    entryId: string,
  ) => Promise<string>;
  readConversationEntriesView: (
    host: ProjectHostState,
    conversationId: string,
    limit: number,
  ) => Promise<ResearchActivityConversationEntry[]>;
  assertDiscussionBudgetReadyInTx: (
    host: ProjectHostState,
    tx: BetterSqliteTransactionContext,
    budget: DiscussionExecutionBudget,
    current?: { conversationId: string; taskId: string },
  ) => void;
  discussionPlans: ReturnType<typeof createWorkbenchDiscussionPlans>;
  summaryOccurrenceInTx: (
    host: ProjectHostState,
    tx: BetterSqliteTransactionContext,
    intake: NativeEnhancedSummaryIntake,
  ) => unknown;
  onRuntimeUnexpectedClose?: (error: unknown) => void;
  ports: DialogueHostAllPorts;
}

export function createHostKernel(options: ClosureDialogueHostOptions) {
  const mutable: HostMutableState = {
    state: undefined,
    codeModeLayerRef: undefined,
    opening: undefined,
    restoreOwner: undefined,
    closing: undefined,
    runtimeFailed: false,
    runtimeFailureError: undefined,
    documentParserRegistration: undefined,
    documentParserAssertCurrent: undefined,
    documentParserReadAdmission: undefined,
    documentParserOpening: undefined,
    documentParserIntakeClosed: false,
    nativeForkMappingHookInstalled: false,
    hostLiveChecks: undefined,
  };
  const late = {} as HostLateBindings;
  const projectPath = options.projectPath;
  const actor = options.actor ?? DEFAULT_NATIVE_DIALOGUE_ACTOR;
  const ownerId = options.ownerId ?? closureDialogueOwnerId(projectPath);
  const work = options.resolveWorkIdentity?.();
  if (work !== undefined && work.namespace !== 'project')
    throw new Error('pi dialogue host requires project identity');
  const log = options.log ?? (() => undefined);
  const now = options.now ?? Date.now;
  const workbenchInputs = new WorkbenchInputLine();
  const workbenchCheckpoints = new WorkbenchCheckpoints(projectPath, async () =>
    mutable.state &&
    !mutable.state.closed &&
    !mutable.runtimeFailed &&
    !isClosurePiRuntimeAdapterClosed(mutable.state.runtime)
      ? mutable.state.runtime.adapter
      : (await ensureHost()).runtime.adapter,
  );
  const context = options.context ?? BACKGROUND_CONTEXT;
  const codeModeOptions = options.codeMode;

  const characterGraphLifetime = new AbortController();
  const sdkNwmWork = new Set<Promise<unknown>>();
  const sdkNwmCleanupErrors: unknown[] = [];
  const trackSdkNwm = <T>(execute: () => Promise<T>): Promise<T> => {
    const work = Promise.resolve().then(execute);
    sdkNwmWork.add(work);
    void work.then(
      () => sdkNwmWork.delete(work),
      () => sdkNwmWork.delete(work),
    );
    return work;
  };
  const drainSdkNwm = async () => {
    await Promise.allSettled([...sdkNwmWork]);
    if (sdkNwmCleanupErrors.length)
      throw new AggregateError(sdkNwmCleanupErrors, 'sdk-nwm/native-physical-cleanup-unproved');
  };

  const pendingNativeForks = new Map<
    string,
    { applied: boolean; apply: (tx: BetterSqliteTransactionContext) => void }
  >();

  const activeNativeForkTargets = new Set<string>();
  const sourceValidators = new Map<string, () => void | Promise<void>>();
  const documentToolDeliveries = new Map<string, NativeInboxDocumentDelivery>();
  // Invocation-local binding to the genuine write_chapter owner. This retains
  // no history and cannot be created by Agent/model parameters.
  const researchWriterScope = new AsyncLocalStorage<{
    operation: PiNativeOperationRef;
    occurrence: PiNativeLiveToolOccurrence;
    original: NativeOriginalRequestBookend;
    active: boolean;
  }>();
  // Only a source guard's own recursive context proof may re-enter this scope.
  // Independent callers have no token; inherited callbacks lose it when the owner exits.

  const readContextSourceValidationScope =
    new AsyncLocalStorage<ReadContextSourceValidationScope>();
  // Read-only invocation purpose: never installed by question writes or effect admission.
  const completedRootReadPurpose = new AsyncLocalStorage<{
    readonly operationKey: string;
    active: boolean;
  }>();
  // Only the short native action admission window is serialized here. Model
  // tasks/effects remain owned by the existing native runtime.
  const sourceUpdateAdmissions = new Map<string, Promise<void>>();
  const sourceUpdateExecutions = new Map<
    string,
    {
      nonce: string;
      packetHash: string;
      resumeActionId?: string;
      plan?: SourceUpdateResumePlan;
      retryCapture?: PiNativeOperationOneShotInput['modelRetryCapture'];
      promise?: Promise<WorkbenchSourceUpdateView>;
    }
  >();
  const enhancedSourceUpdateOwners = new Map<string, PiNativeEnhancedGoalRunInput['ref']>();
  const sourceUpdateReconciliations = new Map<
    string,
    { packetHash: string; promise: Promise<WorkbenchSourceUpdateView> }
  >();
  // Ephemeral continuation of the first immutable chapter basis, only within its
  // still-active original ordinary turn. Cold/history reads never acquire this scope.
  const chapterParentSourceGuards = new Map<
    string,
    { requestId: string; anchor: PiNativeOperationRef; family: PiNativeOperationRef }
  >();
  const toolOriginalRequests = new Map<string, string>();
  const toolSelections = new Map<string, readonly PiNativeToolSpec[]>();
  const operationBinders = new Map<string, () => Promise<void>>();
  const externalTurns = new Map<string, NativeExternalTurn>();
  const enhancedPreflightConversations = new Set<string>();
  const enhancedPreflightChecks = new Map<string, () => Promise<void>>();

  const enhancedPreflightOutcomes = new Map<string, EnhancedPreflightOutcome>();
  const checkDefaultExternalTurn = (model: ModelRef, mode: 'text-only' | 'closure-tools'): void => {
    const resolved = (options.resolveExternalModel ?? resolveModel)(model);
    if (!isCliProtocol(resolved.protocol)) throw new Error('cli-native-model-mismatch');
    if (mode === 'closure-tools') {
      const consent = readCliBridgeConsent(resolved.protocol);
      if (consent.state !== 'ok') throw new Error(formatCliBridgeConsentError(consent));
    }
  };
  const qualifyExternalTurn = async (
    model: ModelRef,
    mode: 'text-only' | 'closure-tools',
  ): Promise<void> => {
    if (options.qualifyExternalTurn) return options.qualifyExternalTurn(model, mode);
    checkDefaultExternalTurn(model, mode);
  };

  // Card run coordinator task (conversation-owned, background); missing executor on restart fails truthfully.
  const cardRunTask = defineTask<CardRunTaskInput, { phase: 'execute' }, TurnOutcome>({
    name: CARD_RUN_TASK_NAME,
    version: 1,
    initial: () => ({ phase: 'execute' }),
    phases: {
      execute: async (task, runtime, taskContext) => {
        const hostState = mutable.state;
        const executor = hostState?.cardRunExecutors.get(`run:${task.input.runId}`);
        if (executor === undefined) {
          // 重启/崩溃恢复窗：在途真相未知——task truthful failed 并按行真值收口。
          const message = `card-run-executor-absent: run ${task.input.runId} resumed without an in-process executor`;
          hostState?.runtime.adapter.transactionSync((tx) => {
            tx.runSync(
              `UPDATE closure_pi_card_runs SET status = 'failed', updated_at_ms = ?
               WHERE run_id = ? AND status = 'running'`,
              now(),
              task.input.runId,
            );
          });
          await runtime.commit(
            () => ({ status: 'terminal', outcome: { status: 'failed', error: { message } } }),
            taskContext,
          );
          return;
        }
        let outcome: TurnOutcome;
        try {
          outcome = await executor();
        } catch (error) {
          outcome = {
            status: 'error',
            error: error instanceof Error ? error.message : String(error),
          };
        }
        const terminal =
          outcome.status === 'completed'
            ? { status: 'completed' as const, result: outcome }
            : outcome.status === 'aborted'
              ? { status: 'aborted' as const, reason: 'turn-aborted' }
              : {
                  status: 'failed' as const,
                  error: { message: outcome.error ?? 'card-run-error' },
                };
        await runtime.commit(() => ({ status: 'terminal', outcome: terminal }), taskContext);
      },
    },
    abort: async (_task, runtime, taskContext) => {
      await runtime.commit(
        () => ({
          status: 'terminal',
          outcome: { status: 'aborted', reason: 'coordinator-cancel' },
        }),
        taskContext,
      );
    },
  });

  const ensureHost = async (): Promise<ProjectHostState> => {
    if (mutable.restoreOwner) throw new Error('native-project-restore-sealed');
    if (
      mutable.closing ||
      mutable.runtimeFailed ||
      mutable.state?.closed ||
      (mutable.state !== undefined && isClosurePiRuntimeAdapterClosed(mutable.state.runtime))
    )
      throw new Error('native-project-host-closed');
    assertNotShowcaseSandboxWrite({ projectDir: projectPath });
    if (mutable.state !== undefined) return mutable.state;
    if (mutable.opening === undefined) {
      mutable.opening = (async () => {
        assertNotShowcaseSandboxWrite({ projectDir: projectPath });
        const dbPath = join(projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite');
        mkdirSync(dirname(dbPath), { recursive: true });
        const gateway = options.gateway ?? createGatewayModels({ log });
        const anyTerminalRound = new Map<string, boolean>();
        const turnStopMarkers = new Map<string, readonly string[]>();
        const markerHit = new Map<string, boolean>();
        const turnRoundBudget = new Map<string, number>();
        const turnAssistantRounds = new Map<string, number>();
        const activeRunBudget = new Map<string, PiRunBudgetBindingBlock | null>();
        const toolErrorPolicies = new Map<string, TurnToolErrorPolicy>();
        const contextUsageEvents: ProjectHostState['contextUsageEvents'] = new Map();
        /**
         * D5 准入缝（services.attemptRunBudget）：在 fenced 事务内按精确身份序解析
         * originating-run 域（在途冻结块 → 同 task holds → 会话有界扫描，损坏/歧义 fail-closed）。
         */
        const attemptRunBudget = (
          tx: Parameters<
            NonNullable<Parameters<typeof openClosurePiDurableRuntime>[0]['attemptRunBudget']>
          >[0],
          carrier: { conversationId: string | number; task: string },
          budgetOptions?: { readonly allowLiveDispatchingNativeOperationTools?: boolean },
        ): PiAttemptRunBudgetResolution => {
          const hostState = mutable.state;
          if (hostState === undefined || hostState.closed) return { kind: 'none' };
          const conversationId = String(carrier.conversationId);
          // Fork ancestry cannot turn paid/held work into a fresh standalone domain.
          // Read current native parents and authority in this physical admission transaction.
          let branchBudget: PiRunBudgetBindingBlock | undefined;
          try {
            const chain = readNativeAuthorityChainInTx(hostState, tx, conversationId);
            const controlsText = chain[0].revisions[TURN_CONTROLS_REVISION];
            const revisions = chain[0].revisions;
            const operationRefs: PiNativeOperationRef[] = [];
            if (revisions[OPERATION_REVISION] !== undefined) {
              const operation = parseNativeOperationSnapshot(revisions[OPERATION_REVISION]);
              operationRefs.push({
                projectPath: operation.projectPath,
                sessionId: operation.sessionId,
                originalRequestId: operation.originalRequestId,
              });
            }
            if (revisions[OPERATION_LINEAGE_REVISION] !== undefined)
              operationRefs.push(
                ...(JSON.parse(revisions[OPERATION_LINEAGE_REVISION]) as PiNativeOperationRef[]),
              );
            const liveSummary = currentNativeToolOccurrence();
            const summaryOrigin =
              revisions[OPERATION_ORIGIN_REVISION] === undefined
                ? undefined
                : (JSON.parse(revisions[OPERATION_ORIGIN_REVISION]) as ConfiguredOrigin);
            const ownSummary =
              liveSummary &&
              summaryOrigin?.kind === 'operation' &&
              summaryOrigin.role === 'setting-summary' &&
              nativeSourceHash(summaryOrigin.operation) ===
                nativeSourceHash(liveSummary.operation) &&
              nativeSourceHash(summaryOrigin.toolOccurrence) ===
                nativeSourceHash(liveSummary.toolOccurrence)
                ? liveSummary.occurrenceKey
                : undefined;
            assertNativeOperationToolsSettledInTx(
              tx,
              operationRefs,
              ownSummary,
              budgetOptions?.allowLiveDispatchingNativeOperationTools ? conversationId : undefined,
            );
            if (revisions[OPERATION_ORIGIN_REVISION] !== undefined) {
              const origin = JSON.parse(revisions[OPERATION_ORIGIN_REVISION]) as ConfiguredOrigin;
              const original = late.readConfiguredOriginInTx(
                hostState,
                tx,
                origin,
                false,
                revisions[OPERATION_REVISION] === undefined
                  ? undefined
                  : parseNativeOperationSnapshot(revisions[OPERATION_REVISION]),
              );
              const own = JSON.parse(controlsText ?? '') as NativeTurnControls;
              if (original.executionBudget) {
                const mapped =
                  origin.kind === 'discussion' &&
                  own.originRequestId === origin.childRequestId &&
                  hostState.activeTurns.has(conversationId) &&
                  tx.getSync(
                    "SELECT 1 FROM closure_pi_session_map WHERE project_path=? AND map_kind='child' AND business_id=? AND conversation_id=?",
                    projectPath,
                    origin.childSessionId,
                    conversationId,
                  );
                late.assertDiscussionBudgetReadyInTx(
                  hostState,
                  tx,
                  original.executionBudget,
                  mapped ? { conversationId, taskId: carrier.task } : undefined,
                );
              }
              const operation =
                revisions[OPERATION_REVISION] === undefined
                  ? undefined
                  : parseNativeOperationSnapshot(revisions[OPERATION_REVISION]);
              assertConfiguredRoleControls(
                operation === undefined
                  ? original.selection
                  : {
                      ...original.selection,
                      permissionMode:
                        operation.authorPermissionMode ?? original.selection.permissionMode,
                    },
                own,
              );
              const active = hostState.activeRunBudget.get(conversationId);
              if (
                active !== undefined &&
                (active === null || !sameRunBudgetBindingBlock(active, original.block))
              )
                return { kind: 'refused', reason: 'native-operation-domain-mismatch' };
            }
            if (revisions[OPERATION_REVISION] !== undefined) {
              const snapshot = parseNativeOperationSnapshot(revisions[OPERATION_REVISION]);
              if (snapshot.projectPath !== projectPath)
                return { kind: 'refused', reason: 'native-operation-project-mismatch' };
              if (snapshot.rootKind !== 'session')
                assertConfiguredRoleControls(
                  {
                    ...parseNativeConfiguredRole(snapshot.roles[snapshot.rootRole]),
                    permissionMode:
                      snapshot.authorPermissionMode ??
                      parseNativeConfiguredRole(snapshot.roles[snapshot.rootRole]).permissionMode,
                  },
                  JSON.parse(controlsText ?? '') as NativeTurnControls,
                );
            }
            if (revisions['origin-original-request'] !== undefined) {
              const ownControls = JSON.parse(controlsText ?? '') as NativeTurnControls;
              if (!revisions['origin-session'] || !revisions['origin-parent-conversation'])
                return {
                  kind: 'refused',
                  reason: 'native-one-shot-original-reference-unsupported',
                };
              const liveProducer = revisions['origin-live-producer'];
              if (
                liveProducer !== undefined &&
                liveProducer !== 'configured-role' &&
                liveProducer !== 'tool-error'
              )
                return {
                  kind: 'refused',
                  reason: 'native-one-shot-original-live-producer-unsupported',
                };
              const original = readOneShotOriginInTx(hostState, tx, {
                sessionId: revisions['origin-session'],
                originalRequestId: revisions['origin-original-request'],
                expectedConversationId: revisions['origin-parent-conversation'],
                modelRef: ownControls.modelRef,
                ...(revisions['origin-tool-occurrence'] !== undefined
                  ? {
                      toolOccurrence: parseNativeLiveToolOccurrence(
                        JSON.parse(revisions['origin-tool-occurrence']),
                      ),
                    }
                  : {}),
                ...(liveProducer === 'configured-role' ? { configuredRoleWitness: true } : {}),
                fallbacks: ownControls.fallbacks,
                thinkingLevel: originalThinkingControl(ownControls),
                generation: ownControls.generation ?? undefined,
                maxOutputTokens: ownControls.outputCapTokens,
              });
              const active = hostState.activeRunBudget.get(conversationId);
              if (
                active !== undefined &&
                (active === null || !sameRunBudgetBindingBlock(active, original.block))
              )
                return { kind: 'refused', reason: 'native-one-shot-original-domain-mismatch' };
            }
            if (controlsText !== undefined || chain.length > 1) {
              let parents: NativeTurnControls['nativeParents'];
              try {
                parents = parseNativeParents(
                  (JSON.parse(controlsText ?? '') as NativeTurnControls).nativeParents,
                );
              } catch {
                return { kind: 'refused', reason: 'native-session-parent-witness-unsupported' };
              }
              for (const parent of parents) {
                const current = hostState.runtime.authority.adjudicateInTx(
                  tx,
                  'conversation',
                  parent.conversationId,
                  { actor, expectedProjectPath: projectPath },
                );
                if (!current.ok || current.binding.cancelGeneration !== parent.cancelGeneration) {
                  return {
                    kind: 'refused',
                    reason: 'native-session-parent-cancel-generation-mismatch',
                  };
                }
              }
            }
            if (chain.length > 1) {
              readNativeAuthorityChainInTx(hostState, tx, conversationId, chain[0].permissions);
              branchBudget = readNativeBranchBudgetInTx(tx, { conversationId }).block;
            }
          } catch (error) {
            return {
              kind: 'refused',
              reason: error instanceof Error ? error.message : String(error),
            };
          }
          const inFlight = hostState.activeRunBudget.get(conversationId);
          if (inFlight !== undefined) {
            if (
              branchBudget !== undefined &&
              (inFlight === null || !sameRunBudgetBindingBlock(inFlight, branchBudget))
            ) {
              return { kind: 'refused', reason: 'native-session-budget-domain-drift' };
            }
            return inFlight === null ? { kind: 'none' } : { kind: 'budget', binding: inFlight };
          }
          // Recover accounting only from this exact original request, never a scan
          // of old holds or unrelated conversation history. Source/owner validation
          // above is independent of whether its accounting can be read.
          const authority = hostState.runtime.authority.adjudicateInTx(
            tx,
            'conversation',
            conversationId,
            { actor, expectedProjectPath: projectPath },
          );
          if (!authority.ok) return { kind: 'refused', reason: authority.code };
          const controls = JSON.parse(
            authority.binding.revisions[TURN_CONTROLS_REVISION] ?? 'null',
          ) as NativeTurnControls | null;
          let originRequestId = controls?.originRequestId;
          if (!originRequestId && authority.binding.role === 'image-operation') {
            const taskRow = tx.getSync<{ record: string }>(
              'SELECT record FROM tasks WHERE id=? AND conversation_id=?',
              Number(carrier.task),
              Number(conversationId),
            );
            const task = JSON.parse(taskRow?.record ?? 'null') as {
              kind?: unknown;
              input?: { operationId?: unknown; actionId?: unknown };
            } | null;
            if (
              task?.kind === 'closure.image-operation-http' &&
              typeof task.input?.operationId === 'string' &&
              typeof task.input?.actionId === 'string'
            ) {
              originRequestId = `${task.input.operationId}:${task.input.actionId}`;
            }
          }
          const row = originRequestId
            ? tx.getSync<{ binding_json: string }>(
                'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
                conversationId,
                originRequestId,
              )
            : undefined;
          const accounting = readRunBudgetFromBindingJson(row?.binding_json);
          return accounting.kind === 'block'
            ? { kind: 'budget', binding: accounting.block }
            : branchBudget === undefined
              ? { kind: 'none' }
              : { kind: 'budget', binding: branchBudget };
        };
        /**
         * D5 gate 闭包（runBudgetOf）：mutation line 上读本轮 in-flight 冻结块——
         * stageBinding 嵌入 binding_json.runBudget 的数据源；无声明（miss/null）=
         * 不嵌入（legacy 绑定行为不变）。
         */
        const runBudgetOf = (conversationId: string): PiRunBudgetBindingBlock | undefined =>
          activeRunBudget.get(conversationId) ?? undefined;
        const policy: DomainBoundaryPolicy = (decision) => {
          const conversationId = String(decision.conversationId);
          if (decision.kind === 'admission') {
            anyTerminalRound.delete(conversationId);
            return undefined;
          }
          if (decision.kind === 'tools') {
            if (anyTerminalRound.get(conversationId) === true) {
              anyTerminalRound.delete(conversationId);
              return { action: 'end' };
            }
            if (markerHit.get(conversationId) === true) {
              markerHit.delete(conversationId);
              return { action: 'end' };
            }
            const errorPolicy = toolErrorPolicies.get(conversationId);
            if (errorPolicy !== undefined) {
              const observation = errorPolicy.observation;
              if (errorPolicy.failure !== undefined)
                return { action: 'wait', reason: errorPolicy.failure };
              if (
                errorPolicy.abort.aborted ||
                mutable.state?.activeTurns.get(conversationId) !== errorPolicy.token ||
                observation === undefined ||
                observation.scope.taskId !== Number(decision.taskId) ||
                observation.scope.assistantId !== Number(decision.assistant) ||
                observation.scope.requestId !== errorPolicy.requestId ||
                observation.scope.resultEntryIds.length !== decision.results.length ||
                observation.scope.resultEntryIds.some(
                  (id, index) => id !== Number(decision.results[index]),
                )
              ) {
                return {
                  action: 'wait',
                  reason: 'tool-error-rounds:boundary-evidence-unsupported',
                };
              }
              if (observation.verdict.kind === 'unsupported')
                return { action: 'wait', reason: observation.verdict.reason };
              if (observation.verdict.kind === 'stop')
                return { action: 'wait', reason: TOOL_ERROR_ROUNDS_WAIT_REASON };
            }
          }
          return undefined;
        };
        // Revalidate live turn qualification inside beginModelAttempt before any provider I/O.
        const modelAdmissionGuard: NonNullable<GatewayServicesOptions['modelAdmissionGuard']> = (
          carrier,
          reader,
        ) => {
          if (
            (carrier.phase === 'generation' || carrier.phase === 'generation-poll') &&
            enhancedPreflightConversations.has(String(carrier.conversationId))
          ) {
            return { ok: false, reason: 'enhanced-preflight' };
          }
          if (externalTurns.has(carrier.conversationId)) {
            const original = mutable.state?.externalOwnerAuthority.get(carrier.conversationId);
            const current = reader?.getSync(
              'SELECT * FROM closure_pi_authority WHERE scope=? AND scope_id=?',
              'conversation',
              carrier.conversationId,
            );
            if (!original || !externalAuthorityRowMatches(original, current))
              return { ok: false, reason: 'external-owner-authority-drift' };
          }
          if (carrier.phase === 'compaction-summary') {
            const current = mutable.state?.runtime.authority.adjudicateMirror(
              'conversation',
              carrier.conversationId,
              { actor, expectedProjectPath: projectPath },
            );
            if (
              current?.ok &&
              current.binding.revisions['closure.maintenance-kind'] === 'manual-compaction'
            ) {
              const validate = sourceValidators.get(carrier.conversationId);
              if (!validate || !mutable.state?.activeTurns.has(carrier.conversationId))
                return { ok: false, reason: 'native-compaction-source-validator-unavailable' };
              try {
                if (validate() instanceof Promise)
                  return {
                    ok: false,
                    reason: 'native-compaction-source-validator-async-unsupported',
                  };
              } catch (error) {
                return {
                  ok: false,
                  reason: error instanceof Error ? error.message : String(error),
                };
              }
            }
            return { ok: true };
          }
          if (carrier.phase !== 'generation' && carrier.phase !== 'generation-poll')
            return { ok: true };
          const hostState = mutable.state;
          if (
            !hostState?.activeTurns.has(String(carrier.conversationId)) &&
            reader?.getSync(
              "SELECT 1 FROM entries WHERE conversation_id=? AND json_extract(record,'$.kind')='closure.workbench-input-accepted' LIMIT 1",
              Number(carrier.conversationId),
            )
          ) {
            return { ok: false, reason: 'workbench-recovery-explicit-continuation-required' };
          }
          if (hostState === undefined || hostState.closed) return { ok: true };
          const conversationId = String(carrier.conversationId);
          const errorPolicy = hostState.toolErrorPolicies.get(conversationId);
          if (errorPolicy !== undefined) {
            if (
              hostState.activeTurns.get(conversationId) !== errorPolicy.token ||
              errorPolicy.abort.aborted
            )
              return { ok: false, reason: 'tool-error-rounds:owner-or-abort-unsupported' };
            if (errorPolicy.failure !== undefined)
              return { ok: false, reason: errorPolicy.failure };
            if (errorPolicy.preparedTask !== carrier.task)
              return { ok: false, reason: 'tool-error-rounds:required-request-evidence-missing' };
          } else {
            const current = hostState.runtime.authority.adjudicateMirror(
              'conversation',
              conversationId,
              { actor, expectedProjectPath: projectPath },
            );
            const controlsText = current.ok
              ? current.binding.revisions?.[TURN_CONTROLS_REVISION]
              : undefined;
            if (controlsText !== undefined) {
              try {
                if ((JSON.parse(controlsText) as NativeTurnControls).toolErrorPolicy !== undefined)
                  return { ok: false, reason: 'tool-error-rounds:recovery-owner-unsupported' };
              } catch {
                return { ok: false, reason: 'tool-error-rounds:recovery-controls-unsupported' };
              }
            }
          }
          const visibility = hostState.toolVisibility.get(conversationId);
          if (visibility !== undefined) {
            if (
              hostState.activeTurns.get(conversationId) !== visibility.token ||
              !hostState.admittedFacts.has(conversationId)
            ) {
              return { ok: false, reason: 'tool-refresh-owner-unsupported' };
            }
            if (visibility.abort.aborted) return { ok: false, reason: 'tool-refresh-aborted' };
            if (visibility.failure !== undefined) return { ok: false, reason: visibility.failure };
            if (visibility.preparedTask !== carrier.task)
              return { ok: false, reason: 'tool-refresh-required' };
          } else {
            const current = hostState.runtime.authority.adjudicateMirror(
              'conversation',
              conversationId,
              { actor, expectedProjectPath: projectPath },
            );
            if (current.ok && current.binding.revisions?.[TOOL_VISIBILITY_REVISION] !== undefined) {
              return { ok: false, reason: 'tool-refresh-state-unsupported' };
            }
          }
          // maxRounds and completed assistant responses are observations, not admission policy.
          const facts = hostState.admittedFacts.get(conversationId);
          if (facts === undefined) return { ok: true };
          const verdict = evaluateAdmittedTurnFacts({
            conversationId,
            facts,
            authority: hostState.runtime.authority,
            actor,
            projectPath,
          });
          return verdict.ok ? { ok: true } : { ok: false, reason: verdict.reason };
        };
        assertNotShowcaseSandboxWrite({ projectDir: projectPath });
        const runtime = await openClosurePiDurableRuntime({
          dbPath,
          // 首次接纳显式建库（新会话车道 = new-run 激活；existing-only 探测不建库）。
          openMode: 'create',
          ownerId,
          actor,
          projectPath,
          ...(work === undefined
            ? {}
            : {
                ownerScope: {
                  kind: 'project' as const,
                  projectPath,
                  workId: work.workId,
                  registryId: work.registryId,
                },
              }),
          models: gateway.models,
          projectCompactionRequest: async (carrier, context) => {
            const hostState = mutable.state;
            if (!hostState) throw new Error('native-enhanced-context-host-unavailable');
            const task = await runtime.adapter.get<{ record: string }>(
              'SELECT record FROM tasks WHERE id=? AND conversation_id=?',
              Number(carrier.task),
              Number(carrier.conversationId),
            );
            const actual = JSON.parse(task?.record ?? 'null');
            const checkpoint = actual?.state?.checkpoint;
            if (
              actual?.kind !== 'pi.compaction' ||
              checkpoint?.phase !== 'summarize' ||
              String(checkpoint.firstKept) !== carrier.firstKept
            )
              throw new Error('native-enhanced-context-compaction-task-mismatch');
            const conversation = await runtime.harness.conversation(
              nativeId(carrier.conversationId) as ConversationId,
              hostState.context,
            );
            if (!conversation) throw new Error('native-enhanced-context-conversation-unavailable');
            const view = await conversation.context(hostState.context, { at: checkpoint.tail });
            const visibilities = [];
            const enhancedSvc = await late.enhancedConversationService(hostState);
            for (const id of new Set([
              carrier.conversationId,
              ...view.entries.map((entry) => String(entry.conversationId)),
            ]))
              visibilities.push(await enhancedSvc.readConversationVisibility(id));
            return projectNativeEnhancedCompaction(
              context,
              view,
              Number(carrier.firstKept),
              visibilities,
            );
          },
          settings: agySettings(
            externalTurns,
            options.resolveExternalModel ?? resolveModel,
            realKeyIdOf,
          ),
          boundaryPolicy: policy,
          modelAdmissionGuard,
          workbenchLeafGuard: (tx, input, targets) => {
            const mappings = tx.allSync<{ business_id: string }>(
              "SELECT business_id FROM closure_pi_session_map WHERE project_path=? AND conversation_id=? AND map_kind IN ('session','child')",
              projectPath,
              input.sessionId,
            );
            if (mappings.length !== 1) throw new Error('workbench-local-writer-owner-unavailable');
            const current = runtime.authority.adjudicateInTx(tx, 'conversation', input.sessionId, {
              actor,
              expectedProjectPath: projectPath,
            });
            const originalRequestId = current.ok
              ? JSON.parse(current.binding.revisions[TURN_CONTROLS_REVISION] ?? 'null')
                  ?.originRequestId
              : undefined;
            const workId = loadProject(projectPath)?.meta.id;
            if (!originalRequestId || !workId)
              throw new Error('workbench-local-writer-operation-unavailable');
            assertWorkbenchInheritedEffect(tx, runtime.authority, {
              projectPath,
              sessionId: mappings[0].business_id,
              conversationId: input.sessionId,
              workId,
              actor,
              originalRequestId,
              effect: { taskId: originalRequestId, toolId: input.toolId, targets },
            });
          },
          attemptRunBudget,
          prepareModelBudgetInTx: (tx, { carrier, target }) => {
            const current = runtime.authority.adjudicateInTx(
              tx,
              'conversation',
              carrier.conversationId,
              { actor, expectedProjectPath: projectPath },
            );
            if (!current.ok) throw new Error(`native-model-budget-authority:${current.code}`);
            const snapshot = parseNativeOperationSnapshot(
              current.binding.revisions[OPERATION_REVISION],
            );
            const ref = target?.modelRef ?? {
              keyId: realKeyIdOf(carrier.model.provider),
              modelId: carrier.model.modelId,
            };
            const frozen = snapshot.modelBilling?.find(
              (item) => item.modelRef.keyId === ref.keyId && item.modelRef.modelId === ref.modelId,
            );
            if (!frozen)
              throw new Error(
                'run-budget-no-justifiable-request-bound: frozen billing selection missing',
              );
            assertNativeModelBillingCurrent(
              frozen,
              readModelConfigFromDisk(),
              options.resolveExternalModel ?? resolveModel,
            );
            if (target && frozen.protocol !== target.protocol)
              throw new Error('native-model-budget-target-protocol-changed');
            const declaredLimits = target?.hardLimits ?? carrier.modelHardLimits;
            // Catalog/settings defaults are useful generation estimates, not a
            // provider-contract upper bound. Only the separately registered
            // trusted hard-limit path may justify a composite reservation.
            const limits =
              declaredLimits?.provenance === 'configured-model-settings-v1'
                ? undefined
                : declaredLimits;
            const tokenUpperBound = limits && limits.contextWindow + limits.maxOutputTokens;
            const facts: NativeModelBudgetFacts =
              limits && Number.isSafeInteger(tokenUpperBound)
                ? {
                    provenance: `${limits.provenance}/native-physical-billing-v1`,
                    tokenUpperBound,
                    usageUpperBound: {
                      measurement: 'estimated',
                      inputTokens: limits.contextWindow,
                      outputTokens: limits.maxOutputTokens,
                    },
                    zeroDecisions: true,
                  }
                : {
                    provenance: 'native-physical-billing-v1/unknown-wire-bound',
                    zeroDecisions: true,
                  };
            return { snapshot: frozen, facts, envelope: prepareNativeModelBudget(frozen, facts) };
          },
          runBudgetOf,
          ...(options.onAttemptSettled === undefined
            ? {}
            : { onAttemptSettled: options.onAttemptSettled }),
          // MR-4 R4：LCM 派生索引（缺省不装；projectPath 由 host 绑定）。
          ...(options.lcm === undefined
            ? {}
            : {
                lcm: {
                  projectPath,
                  budgets: {
                    ...(options.lcm.budgets ?? {}),
                    maxViewTokens:
                      options.lcm.budgets?.maxViewTokens ??
                      options.lcm.budgets?.pinnedTokenBudget ??
                      DEFAULT_HOST_MAX_VIEW_TOKENS,
                  },
                  ...(options.lcm.projectKbSearch === undefined
                    ? {}
                    : { projectKbSearch: options.lcm.projectKbSearch }),
                  ...(options.lcm.rerank === undefined ? {} : { rerank: options.lcm.rerank }),
                },
              }),
          now,
          context,
        });
        // Seal host synchronously when pi-durable fails/closes internally (no Session API calls inside subscribeClose).
        runtime.harness.subscribeClose(() => {
          if (mutable.closing !== undefined) return;
          mutable.runtimeFailed = true;
          if (mutable.state?.runtime === runtime) mutable.state.closed = true;
        });
        void runtime.harness.closed.then((end) => {
          if (end.kind === 'failed') mutable.runtimeFailureError = end.error;
          if (mutable.closing !== undefined) return;
          mutable.runtimeFailed = true;
          if (mutable.state?.runtime === runtime) mutable.state.closed = true;
          late.onRuntimeUnexpectedClose?.(end.kind === 'failed' ? end.error : undefined);
        });
        runtime.adapter.appendBeforeCommitHook((tx) => {
          const commitSeq = currentCommitSeq(tx);
          const entryRows =
            commitSeq === undefined
              ? []
              : tx.allSync<{ conversation_id: number }>(
                  'SELECT DISTINCT conversation_id FROM entries WHERE commit_seq = ?',
                  commitSeq,
                );
          const planTurn = currentChatgptPlanTurn();
          // Parent cancellation also aborts the Main lease. Let Pi persist its
          // scheduler-only stop; assistant/tool entries still need a live lease.
          if (
            entryRows.length === 0 &&
            planTurn?.lease.signal.aborted &&
            mutable.state?.activeTurns.get(planTurn.conversationId)?.abort.aborted &&
            runtime.services.chatgptPlanTurnFor(planTurn.conversationId) === planTurn
          )
            return;
          assertChatgptPlanMutationCurrent({
            entryConversationIds: entryRows.map((row) => String(row.conversation_id)),
            lookup: (cid) => runtime.services.chatgptPlanTurnFor(cid),
            activeCount: runtime.services.activeChatgptPlanTurnCount(),
          });
        });
        runtime.adapter.appendBeforeCommitHook((tx) => {
          for (const [taskId, delivery] of documentToolDeliveries) {
            const task = JSON.parse(
              tx.getSync<{ record: string }>('SELECT record FROM tasks WHERE id=?', Number(taskId))
                ?.record ?? 'null',
            );
            const entryId =
              task?.state?.status === 'terminal' ? task.state.outcome?.result?.entryId : undefined;
            if (entryId === undefined) {
              if (task?.state?.status === 'terminal' && task.state.outcome?.status === 'faulted') {
                delivery.release();
                documentToolDeliveries.delete(taskId);
              }
              continue;
            }
            const row = tx.getSync<{ record: string; commit_seq: number }>(
              'SELECT record,commit_seq FROM entries WHERE id=?',
              entryId,
            );
            if (!row) continue;
            const entry = JSON.parse(row.record);
            if (entry.kind !== 'pi.tool-result' || String(entry.byTaskId) !== taskId) continue;
            // Check the actual pending ToolResult transaction after Pi's final
            // awaits. External cached replies require this committed entry too.
            if (row.commit_seq === currentCommitSeq(tx) && entry.model?.[0]?.isError !== true) {
              delivery.assertCurrent();
              delivery.release();
              documentToolDeliveries.delete(taskId);
            }
            if (row.commit_seq !== currentCommitSeq(tx) || entry.model?.[0]?.isError === true) {
              delivery.release();
              documentToolDeliveries.delete(taskId);
            }
          }
        });
        runtime.services.setPreparationSourceValidator(async (conversationId) => {
          const validate = sourceValidators.get(conversationId);
          if (validate !== undefined) await validate();
          else {
            const current = runtime.authority.adjudicateMirror('conversation', conversationId, {
              actor,
              expectedProjectPath: projectPath,
            });
            if (
              current.ok &&
              current.binding.revisions['closure.operation-source-validation'] === 'required'
            )
              throw new Error('native-operation-source-validator-unavailable');
          }
        });
        // D2-I03：coordinator task 定义注册（native registry；不是第二 scheduler）。
        runtime.registry.install(
          defineExtension({ name: CARD_RUNS_EXTENSION_NAME, tasks: [cardRunTask] }),
        );
        // Optional CodeMode layer/extension installation on this host's single registry.
        if (codeModeOptions !== undefined) {
          const codeModeLayer =
            codeModeOptions.layer ??
            openClosureCodeModeLayer({ adapter: runtime.adapter, projectPath, now });
          mutable.codeModeLayerRef = codeModeLayer;
          runtime.registry.install(
            buildCodeModeExtension({
              deps: { services: runtime.services, authority: runtime.authority },
              layer: codeModeLayer,
              projectPath,
              actor,
              ...(codeModeOptions.localTools
                ? { localTools: [...codeModeOptions.localTools] }
                : {}),
              ...(codeModeOptions.globalTools
                ? { globalTools: [...codeModeOptions.globalTools] }
                : {}),
              ...(codeModeOptions.mcpLeaves ? { mcpLeaves: [...codeModeOptions.mcpLeaves] } : {}),
              ...(codeModeOptions.budgets ? { budgets: codeModeOptions.budgets } : {}),
              ...(codeModeOptions.scriptVersion
                ? { scriptVersion: codeModeOptions.scriptVersion }
                : {}),
            }),
          );
          registerCodeModeManifests(runtime.authority, {
            ...(codeModeOptions.localTools ? { localTools: [...codeModeOptions.localTools] } : {}),
            ...(codeModeOptions.globalTools
              ? { globalTools: [...codeModeOptions.globalTools] }
              : {}),
          });
          codeModeOptions.onInstalled?.({
            services: runtime.services,
            authority: runtime.authority,
          });
        }
        // Author application lane (used by V20 DeepInquiry & AgentPanel proposal cards).
        if (options.authorApplication !== undefined) {
          new ClosureAuthorApplicationLane({
            projectPath,
            actor,
            now,
            context,
            getRuntime: () => mutable.state?.runtime,
            qualifyNativeAuthorSession: (tx, sessionId) => {
              if (!mutable.state) throw new Error('native-author-host-unavailable');
              const mappings = tx.allSync<{ conversation_id: string }>(
                `SELECT conversation_id FROM closure_pi_session_map WHERE project_path = ? AND business_id = ? AND map_kind IN ('session', 'child')`,
                projectPath,
                sessionId,
              );
              if (mappings.length !== 1) throw new Error('native-author-session-map-unavailable');
              readNativeAuthorityChainInTx(mutable.state, tx, mappings[0].conversation_id, [
                'readonly',
              ]);
            },
            qualifyNativeToolSource: (tx, source, publication) => {
              if (!mutable.state) throw new Error('native-author-host-unavailable');
              late.qualifyNativeAuthorSourceInTx(mutable.state, tx, source, publication);
            },
            ...(options.onAuthorApplyPreSettle === undefined
              ? {}
              : { onAuthorApplyPreSettle: options.onAuthorApplyPreSettle }),
          });
        }
        // Idempotently settle orphaned running card runs whose task was never bound or already terminated.
        runtime.adapter.transactionSync((tx) => {
          tx.runSync(
            `UPDATE closure_pi_card_runs SET status = 'failed', updated_at_ms = ?
             WHERE project_path = ? AND status = 'running' AND native_task_id IS NULL`,
            now(),
            projectPath,
          );
        });
        const boundRunning = await runtime.adapter.all<{ run_id: string; native_task_id: string }>(
          `SELECT run_id, native_task_id FROM closure_pi_card_runs
           WHERE project_path = ? AND status = 'running' AND native_task_id IS NOT NULL`,
          projectPath,
        );
        for (const row of boundRunning) {
          const taskRecord = await runtime.harness.getTask(
            Number(row.native_task_id) as unknown as TaskId<TurnOutcome>,
            context,
          );
          if (taskRecord === undefined) {
            runtime.adapter.transactionSync((tx) => {
              tx.runSync(
                `UPDATE closure_pi_card_runs SET status = 'failed', updated_at_ms = ? WHERE run_id = ? AND status = 'running'`,
                now(),
                row.run_id,
              );
            });
            continue;
          }
          if (taskRecord.state.status !== 'terminal') continue;
          const outcome = taskRecord.state.outcome;
          const finalStatus =
            outcome.status === 'completed'
              ? 'completed'
              : outcome.status === 'aborted'
                ? 'aborted'
                : 'failed';
          runtime.adapter.transactionSync((tx) => {
            tx.runSync(
              `UPDATE closure_pi_card_runs SET status = ?, updated_at_ms = ? WHERE run_id = ? AND status = 'running'`,
              finalStatus,
              now(),
              row.run_id,
            );
          });
        }
        const fresh: ProjectHostState = {
          runtime,
          authorActionWriter: createNativeAuthorActionWriter({
            adapter: runtime.adapter,
            authority: runtime.authority,
            gate: runtime.gate,
            services: runtime.services,
            actor,
            projectPath,
            now,
          }),
          gateway,
          context,
          conversations: new Map(),
          toolSpecs: new Map(),
          toolExecute: new Map(),
          occurrenceByCall: new Map(),
          anyTerminalRound,
          activeTurns: new Map(),
          toolVisibility: new Map(),
          turnIdentity: new Map(),
          admittedFacts: new Map(),
          externalOwnerAuthority: new Map(),
          cardRunExecutors: new Map(),
          cardRunCommandLocks: new Map(),
          stopMarkers: turnStopMarkers,
          markerHit,
          turnRoundBudget,
          turnAssistantRounds,
          activeRunBudget,
          toolErrorPolicies,
          contextUsageEvents,
          mcpService: undefined,
          mcpExtensions: new Map(),
          mcpSeededConversations: new Set(),
          agentToolsNamesKey: '',
          codeModeInstalled: codeModeOptions !== undefined,
          closed: false,
        };
        mutable.state = fresh;
        return fresh;
      })();
      mutable.opening = mutable.opening.finally(() => {
        mutable.opening = undefined;
      });
    }
    return mutable.opening;
  };

  const assertProject = (inputProjectPath: string): void => {
    if (inputProjectPath !== projectPath) {
      throw new Error(
        `pi dialogue host is bound to ${projectPath}; refusing cross-project call for ${inputProjectPath}`,
      );
    }
  };

  // ── 会话映射（closure_pi_session_map；唯一登记点）──

  type MapKind = 'session' | 'child' | 'card' | 'oneshot';
  const mapKey = (kind: MapKind, businessId: string): string => `${kind}\u0000${businessId}`;

  const readMappedConversationId = async (
    host: ProjectHostState,
    kind: MapKind,
    businessId: string,
  ): Promise<string | undefined> =>
    (
      await host.runtime.adapter.get<{ conversation_id: string }>(
        `SELECT conversation_id FROM closure_pi_session_map WHERE project_path = ? AND map_kind = ? AND business_id = ?`,
        projectPath,
        kind,
        businessId,
      )
    )?.conversation_id;

  const recordMappingInTx = (
    tx: BetterSqliteTransactionContext,
    kind: MapKind,
    businessId: string,
    conversationId: ConversationId,
    parentBusinessId?: string,
  ): string => {
    const readWinner = () =>
      tx.getSync<{ conversation_id: string }>(
        'SELECT conversation_id FROM closure_pi_session_map WHERE project_path = ? AND map_kind = ? AND business_id = ?',
        projectPath,
        kind,
        businessId,
      )?.conversation_id ?? String(conversationId);
    if (parentBusinessId !== undefined && (kind === 'child' || kind === 'oneshot')) {
      const ins = tx.runSync(
        'INSERT OR IGNORE INTO closure_pi_session_map (project_path, map_kind, business_id, conversation_id, parent_business_id, created_at_ms) VALUES (?, ?, ?, ?, ?, ?)',
        projectPath,
        kind,
        businessId,
        String(conversationId),
        parentBusinessId,
        now(),
      );
      tx.runSync(
        'UPDATE closure_pi_session_map SET parent_business_id = ? WHERE project_path = ? AND map_kind = ? AND business_id = ?',
        parentBusinessId,
        projectPath,
        kind,
        businessId,
      );
      return ins.changes === 0 ? readWinner() : String(conversationId);
    }
    const ins = tx.runSync(
      'INSERT OR IGNORE INTO closure_pi_session_map (project_path, map_kind, business_id, conversation_id, created_at_ms) VALUES (?, ?, ?, ?, ?)',
      projectPath,
      kind,
      businessId,
      String(conversationId),
      now(),
    );
    return ins.changes === 0 ? readWinner() : String(conversationId);
  };

  const recordMappingQueued = (
    host: ProjectHostState,
    kind: MapKind,
    businessId: string,
    conversationId: ConversationId,
    parentBusinessId?: string,
  ): Promise<string> =>
    host.runtime.adapter.transactionSyncQueued((tx) =>
      recordMappingInTx(tx, kind, businessId, conversationId, parentBusinessId),
    );

  const recordMapping = (
    host: ProjectHostState,
    kind: MapKind,
    businessId: string,
    conversationId: ConversationId,
    parentBusinessId?: string,
  ): string => {
    try {
      return host.runtime.adapter.transactionSync((tx) =>
        recordMappingInTx(tx, kind, businessId, conversationId, parentBusinessId),
      );
    } catch (error) {
      if (!(error instanceof SqliteQueueBusyError)) throw error;
      // Enqueue FIFO on the adapter queue so concurrent child/oneshot bursts serialize cleanly
      // before any subsequent queued query or turn admission executes.
      void recordMappingQueued(host, kind, businessId, conversationId, parentBusinessId).catch(
        (queuedError) => {
          log(
            `pi dialogue host: queued recordMapping failed for ${kind} ${businessId}: ${queuedError instanceof Error ? queuedError.message : String(queuedError)}`,
          );
        },
      );
      return String(conversationId);
    }
  };

  const localSessionInitializations = new Map<
    string,
    Promise<
      import('../../../../../../../../packages/shared-contracts/src/contracts/workbench-recall').WorkbenchLocalSessionResult
    >
  >();
  const inFlightConversationsByHost = new WeakMap<
    ProjectHostState,
    Map<string, Promise<Conversation>>
  >();

  const resolveConversation = async (
    host: ProjectHostState,
    kind: MapKind,
    businessId: string,
  ): Promise<Conversation> => {
    const key = mapKey(kind, businessId);
    const cached = host.conversations.get(key);
    if (cached !== undefined) return cached;
    let inFlight = inFlightConversationsByHost.get(host);
    if (inFlight === undefined) {
      inFlight = new Map();
      inFlightConversationsByHost.set(host, inFlight);
    }
    const pending = inFlight.get(key);
    if (pending !== undefined) return pending;
    const resolving = (async (): Promise<Conversation> => {
      const mapped = await readMappedConversationId(host, kind, businessId);
      let conversation: Conversation | undefined;
      if (mapped !== undefined) {
        conversation = await host.runtime.harness.conversation(
          Number(mapped) as ConversationId,
          host.context,
        );
        if (conversation === undefined)
          throw new Error(
            `pi session map points at missing conversation ${mapped} (${kind} ${businessId})`,
          );
      } else {
        const created = await host.runtime.harness.createConversation(
          { ownership: { kind: 'ownerless' } },
          host.context,
        );
        const winningId = await recordMappingQueued(host, kind, businessId, created.id);
        if (winningId !== String(created.id)) {
          conversation = await host.runtime.harness.conversation(
            Number(winningId) as ConversationId,
            host.context,
          );
          if (conversation === undefined)
            throw new Error(
              `pi session map points at missing conversation ${winningId} (${kind} ${businessId})`,
            );
          log(
            `pi dialogue host: reconciled concurrent ${kind} conversation race for ${businessId} -> ${winningId}`,
          );
        } else {
          conversation = created;
          log(
            `pi dialogue host: created ${kind} conversation ${conversation.id} for ${businessId}`,
          );
        }
      }
      host.conversations.set(key, conversation);
      return conversation;
    })();
    inFlight.set(key, resolving);
    try {
      return await resolving;
    } finally {
      if (inFlight.get(key) === resolving) inFlight.delete(key);
    }
  };

  const nativeOwnerReaders = createNativeOwnerReadSelectors(
    projectPath,
    actor,
    options.resolveExternalModel ?? resolveModel,
  );
  const parseNativeParents = nativeOwnerReaders.parseNativeParents;
  const nativeOwnerContext = (host: ProjectHostState): NativeOwnerReadContext => ({
    authority: host.runtime.authority,
    classifyAmbiguous: (tx, row, block) =>
      host.runtime.services.classifyOperationProjectionAmbiguousInTx(tx, row, block),
    activeExternal: (id) => externalTurns.get(id)?.originalAdmission(),
    hasExternal: (id) => externalTurns.has(id),
    chapterContinuation: (tx, sessionId, requestId) =>
      late.chapterAuthorWitnessInTx(host, tx, sessionId, requestId),
    summaryContinuation: (tx, input) => {
      if (
        input.configuredRoleWitness !== true ||
        input.nativeAuthorParamsHash !== undefined ||
        !input.toolOccurrence ||
        !['setting_md_update', 'save_craft_doc'].includes(input.toolOccurrence.toolName)
      )
        return false;
      return tx
        .allSync<{ capture_json: string }>(
          'SELECT capture_json FROM closure_pi_enhanced_summary_inputs WHERE operation_json=? AND occurrence_json=?',
          JSON.stringify({
            projectPath,
            sessionId: input.sessionId,
            originalRequestId: input.originalRequestId,
          }),
          JSON.stringify(input.toolOccurrence),
        )
        .some((row) => {
          const locator = JSON.parse(row.capture_json) as NativeEnhancedSummaryIntake;
          const capture = readNativeEnhancedSummaryIntake(tx, locator.ref),
            goal = readNativeEnhancedGoalState(tx, locator.ref)?.state;
          if (
            !capture ||
            !goal ||
            goal.completed ||
            goal.stage === 'cancelled' ||
            !goal.continueActionIds.length ||
            (!late.enhancedGoalControllers.has(nativeEnhancedGoalId(locator.ref)) &&
              !late.enhancedGoalContinuationControllers.has(nativeEnhancedGoalId(locator.ref)))
          )
            return false;
          late.summaryOccurrenceInTx(host, tx, capture);
          return true;
        });
    },
    withChapterScope: (ref, run) =>
      late.inChapterAuthorScope(late.chapterAuthorActive.get(late.chapterOperationKey(ref)), run),
    receiptScope: (operation) =>
      [...chapterParentSourceGuards.entries()].find(
        ([id, value]) =>
          nativeSourceHash(value.anchor) === nativeSourceHash(operation) &&
          toolOriginalRequests.get(id) === value.requestId,
      )?.[1].family ?? operation,
    discussionHistory: (tx, origin) => late.discussionPlans.history(tx, origin),
  });
  const readNativeAuthorityChainInTx = (
    host: ProjectHostState,
    ...args: NativeReadTail<Parameters<typeof nativeOwnerReaders.readNativeAuthorityChainInTx>>
  ) => nativeOwnerReaders.readNativeAuthorityChainInTx(nativeOwnerContext(host), ...args);
  const readNativeParentsInTx = (
    host: ProjectHostState,
    ...args: NativeReadTail<Parameters<typeof nativeOwnerReaders.readNativeParentsInTx>>
  ) => nativeOwnerReaders.readNativeParentsInTx(nativeOwnerContext(host), ...args);
  const assertFrozenNativeParents = (
    host: ProjectHostState,
    ...args: NativeReadTail<Parameters<typeof nativeOwnerReaders.assertFrozenNativeParents>>
  ) => nativeOwnerReaders.assertFrozenNativeParents(nativeOwnerContext(host), ...args);
  const readOneShotOriginInTx = (
    host: ProjectHostState,
    ...args: NativeReadTail<Parameters<typeof nativeOwnerReaders.readOneShotOriginInTx>>
  ) => nativeOwnerReaders.readOneShotOriginInTx(nativeOwnerContext(host), ...args);
  const exactOperationBindingInTx = (
    host: ProjectHostState,
    ...args: NativeReadTail<Parameters<typeof nativeOwnerReaders.exactOperationBindingInTx>>
  ) => nativeOwnerReaders.exactOperationBindingInTx(nativeOwnerContext(host), ...args);
  const projectOperationUsageInTx = (
    host: ProjectHostState,
    ...args: NativeReadTail<Parameters<typeof nativeOwnerReaders.projectOperationUsageInTx>>
  ) => nativeOwnerReaders.projectOperationUsageInTx(nativeOwnerContext(host), ...args);
  const readOperationSourceReceiptsInTx = (
    host: ProjectHostState,
    ...args: NativeReadTail<Parameters<typeof nativeOwnerReaders.readOperationSourceReceiptsInTx>>
  ) => nativeOwnerReaders.readOperationSourceReceiptsInTx(nativeOwnerContext(host), ...args);
  const sourceUpdateStepFamilyInTx = nativeOwnerReaders.sourceUpdateStepFamilyInTx;
  const sourceUpdateAnswerInTx = nativeOwnerReaders.sourceUpdateAnswerInTx;
  const sourceUpdatePublicationInTx = nativeOwnerReaders.sourceUpdatePublicationInTx;
  const sourceUpdateRecoveryHistoryHash = nativeOwnerReaders.sourceUpdateRecoveryHistoryHash;
  const sourceUpdateRecoveryConfigHash = nativeOwnerReaders.sourceUpdateRecoveryConfigHash;
  const qualifySourceUpdateProducerInTx = nativeOwnerReaders.qualifySourceUpdateProducerInTx;
  const sourceUpdateClaimInTx = (
    tx: BetterSqliteTransactionContext,
    operation: PiNativeOperationRef,
    packetHash: string,
    requireOwner = false,
    nonce?: string,
  ) => {
    const result = nativeOwnerReaders.sourceUpdateClaimFactsInTx(tx, operation, packetHash, nonce);
    const fact = result.claim;
    const history = readSourceUpdateActionHistoryInTx(tx, operation, actor);
    if (requireOwner) {
      const live = sourceUpdateExecutions.get(nativeSourceHash(operation));
      if (
        !live ||
        live.packetHash !== packetHash ||
        live.nonce !== fact.data.nonce ||
        live.resumeActionId !== fact.data.resumeActionId ||
        history.terminal
      ) {
        const ref = enhancedSourceUpdateOwners.get(nativeSourceHash(operation));
        const goal = ref && readNativeEnhancedGoalState(tx, ref)?.state;
        if (
          !ref ||
          !late.enhancedGoalControllers.has(nativeEnhancedGoalId(ref)) ||
          !goal ||
          goal.family !== 'world-extraction' ||
          goal.completed ||
          goal.stage === 'cancelled' ||
          (!goal.resumeRequested &&
            !late.enhancedGoalContinuationControllers.has(nativeEnhancedGoalId(ref))) ||
          !goal.continueActionIds.length ||
          history.terminal?.data.state === 'stopped'
        )
          return sessionRefusal('native-source-update-claim-owner-unavailable');
        assertNativeSourceUpdateCurrentInTx(tx, {
          operation,
          actor,
          expectedPacketHash: packetHash,
        });
      }
    }
    return result;
  };
  // Native parent records are immutable history edges, never permission grants.
  const readNativeBranchBudgetInTx = (
    tx: BetterSqliteTransactionContext,
    point: { conversationId: string; entryId?: string },
  ): { block?: PiRunBudgetBindingBlock; parentConversationId?: string } => {
    try {
      const origin =
        point.entryId === undefined
          ? readNativeForkPoint(tx, point.conversationId)
          : { conversationId: point.conversationId, entryId: point.entryId };
      return origin === undefined
        ? {}
        : readNativeBranchOrigin(tx, { ...origin, actor, projectPath });
    } catch (error) {
      return sessionRefusal(
        error instanceof Error ? error.message : 'native-session-budget-origin-unavailable',
      );
    }
  };

  const operationCalls = new WeakMap<
    PiNativeOneShotInput,
    {
      snapshot?: NativeOperationSnapshot;
      origin?: ConfiguredOrigin;
      block: PiRunBudgetBindingBlock;
      apiOnlyOutputCap?: true;
      apiOnlyGenerationKeys?: NativeConfiguredRole['apiOnlyGenerationKeys'];
      cliVisibleRoundsCap?: number;
      jsonCompletionAllowance?: PiNativeOneShotInput['jsonCompletionAllowance'];
      markdownOutputAllocation?: PiNativeOneShotInput['markdownOutputAllocation'];
      role: string;
      sourceRevisions: Record<string, string>;
      parentConversationId?: string;
      validateSource?: () => void | Promise<void>;
      onOperationBound?: (operation: PiNativeOperationRef) => void | Promise<void>;
    }
  >();

  return {
    options,
    mutable,
    late,
    activeNativeForkTargets,
    actor,
    assertFrozenNativeParents,
    assertProject,
    cardRunTask,
    chapterParentSourceGuards,
    characterGraphLifetime,
    checkDefaultExternalTurn,
    completedRootReadPurpose,
    documentToolDeliveries,
    drainSdkNwm,
    enhancedPreflightChecks,
    enhancedPreflightConversations,
    enhancedPreflightOutcomes,
    enhancedSourceUpdateOwners,
    ensureHost,
    exactOperationBindingInTx,
    externalTurns,
    localSessionInitializations,
    log,
    mapKey,
    nativeOwnerContext,
    nativeOwnerReaders,
    now,
    operationBinders,
    operationCalls,
    pendingNativeForks,
    projectOperationUsageInTx,
    projectPath,
    qualifyExternalTurn,
    qualifySourceUpdateProducerInTx,
    readContextSourceValidationScope,
    readMappedConversationId,
    readNativeAuthorityChainInTx,
    readNativeBranchBudgetInTx,
    readNativeParentsInTx,
    readOneShotOriginInTx,
    readOperationSourceReceiptsInTx,
    recordMapping,
    researchWriterScope,
    resolveConversation,
    sdkNwmCleanupErrors,
    sourceUpdateAdmissions,
    sourceUpdateAnswerInTx,
    sourceUpdateClaimInTx,
    sourceUpdateExecutions,
    sourceUpdatePublicationInTx,
    sourceUpdateReconciliations,
    sourceUpdateRecoveryConfigHash,
    sourceUpdateRecoveryHistoryHash,
    sourceUpdateStepFamilyInTx,
    sourceValidators,
    toolOriginalRequests,
    toolSelections,
    trackSdkNwm,
    workbenchCheckpoints,
    workbenchInputs,
  };
}

export type HostKernel = ReturnType<typeof createHostKernel>;
