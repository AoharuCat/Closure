import { AsyncLocalStorage } from 'node:async_hooks';
import type {
  GenerateFallbackEntry,
  ModelRef,
  NativeAuthorToolSourceRef,
  NativeDialoguePorts,
  PiNativeEnhancedGoalRunInput,
  PiNativeGenerationControls,
  PiNativeHistoryMessage,
  PiNativeLiveToolOccurrence,
  PiNativeOneShotInput,
  PiNativeOperationOneShotInput,
  PiNativeOperationRef,
  PiNativeThinkingLevel,
  PiNativeToolExecute,
  PiNativeToolSpec,
  PiNativeTurnEvent,
  PiNativeTurnInput,
  PiRunBudgetBindingBlock,
  ResearchActivityConversationEntry,
  WorkbenchLocalSessionResult,
  WorkbenchSourceUpdateView,
} from '@closure/shared-contracts';
import { formatCliBridgeConsentError, isCliProtocol } from '@closure/shared-contracts';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { UserMessage } from '@earendil-works/pi-ai';
import { type Conversation, defineTask } from '@earendil-works/pi-durable';
import type { DocumentParseNativeOwnerRegistration } from '../../../../research/documentParseService';
import { readCliBridgeConsent } from '@closure/pi-runtime-host/runtime/cliBridge/consent';
import type { NativeExternalTurn } from '@closure/pi-runtime-host/runtime/cliBridge/nativeExternalTurn';
import type { ClosureCodeModeLayer } from '@closure/pi-runtime-host/runtime/codeMode';
import { resolveModel } from '@closure/pi-runtime-host/runtime/modelGateway/modelResolution';
import type {
  captureNativeChapterContinuationWitness,
  NativeChapterAuthorContinuation,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeChapterAuthorContinuation';
import type { NativeEnhancedConversation } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedConversation';
import type { NativeEnhancedSummaryIntake } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedSummary';
import type { NativeInboxDocumentDelivery } from '@closure/pi-runtime-host/runtime/piDurable/nativeInboxDocumentContext';
import type {
  NativeConfiguredRole,
  NativeOperationSnapshot,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import type { NativeOriginalRequestBookend } from '@closure/pi-runtime-host/runtime/piDurable/nativeOriginalRequestBookend';
import type { NativeRestoreWriteOwner } from '@closure/pi-runtime-host/runtime/piDurable/nativeRestoreAuthorWrite';
import { DEFAULT_NATIVE_DIALOGUE_ACTOR } from '@closure/pi-runtime-host/runtime/piDurable/nativeSessionPresentationWitness';
import type { SourceUpdateResumePlan } from '@closure/pi-runtime-host/runtime/piDurable/sourceUpdateResumeFacts';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import type {
  createWorkbenchDiscussionPlans,
  DiscussionExecutionBudget,
} from '@closure/pi-runtime-host/runtime/piDurable/workbenchDiscussionPlans';
import { sameCheckpointProjectPath } from '@closure/pi-runtime-host/runtime/piDurable/nativeChapterCheckpointRecovery';
import { WorkbenchInputLine } from '@closure/pi-runtime-host/runtime/piDurable/workbenchInputLine';
import {
  CARD_RUN_TASK_NAME,
  type CardRunTaskInput,
  type EnhancedPreflightOutcome,
  type ProjectHostState,
  type ReadContextSourceValidationScope,
  type TurnOutcome,
} from '../types/internalHostState';
import { closureDialogueOwnerId, type ConfiguredOrigin } from '../types/ownerGuards';
import type {
  ClosureDialogueHost,
  ClosureDialogueHostOptions,
  DialogueHostAllPorts,
} from '../types/publicContracts';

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

export type MapKind = 'session' | 'child' | 'card' | 'oneshot';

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
      stopMarkers: readonly string[] | undefined;
      maxRounds: number | undefined;
      toolErrorPolicy?: PiNativeTurnInput['toolErrorPolicy'];
      maxOutputTokens?: number | undefined;
      apiOnlyOutputCap?: true;
      apiOnlyGenerationKeys?: NativeConfiguredRole['apiOnlyGenerationKeys'];
      cliVisibleRoundsCap?: number;
      jsonCompletionAllowance?: PiNativeOneShotInput['jsonCompletionAllowance'];
      markdownOutputAllocation?: PiNativeOneShotInput['markdownOutputAllocation'];
      generation?: PiNativeGenerationControls;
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
      runPlan?: { readonly planId: string } | undefined;
      abort: AbortSignal;
      onEvent: (event: PiNativeTurnEvent) => void;
      executeTool: PiNativeToolExecute;
      externalMode?: PiNativeTurnInput['externalMode'];
      externalSessionId?: string;
      cliImplicitOneShotRounds?: true;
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
  reconcileOrphanedChapterCheckpointsInTx?: (
    tx: BetterSqliteTransactionContext,
    parentSessionId?: string,
  ) => number;
  onRuntimeUnexpectedClose?: (error: unknown) => void;
  ports: DialogueHostAllPorts;
}

export function createKernelCoreState(options: ClosureDialogueHostOptions) {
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
  const context = options.context ?? BACKGROUND_CONTEXT;
  const codeModeOptions = options.codeMode;

  const characterGraphLifetime = new AbortController();
  const sdkNwmWork = new Set<Promise<unknown>>();
  const sdkNwmCleanupErrors: unknown[] = [];
  const trackSdkNwm = <T>(execute: () => Promise<T>): Promise<T> => {
    const workItem = Promise.resolve().then(execute);
    sdkNwmWork.add(workItem);
    void workItem.then(
      () => sdkNwmWork.delete(workItem),
      () => sdkNwmWork.delete(workItem),
    );
    return workItem;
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
  const researchWriterScope = new AsyncLocalStorage<{
    operation: PiNativeOperationRef;
    occurrence: PiNativeLiveToolOccurrence;
    original: NativeOriginalRequestBookend;
    episodeId?: string;
    active: boolean;
  }>();
  const readContextSourceValidationScope =
    new AsyncLocalStorage<ReadContextSourceValidationScope>();
  const completedRootReadPurpose = new AsyncLocalStorage<{
    readonly operationKey: string;
    active: boolean;
  }>();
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
  const localSessionInitializations = new Map<string, Promise<WorkbenchLocalSessionResult>>();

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

  const assertProject = (inputProjectPath: string): void => {
    if (!sameCheckpointProjectPath(inputProjectPath, projectPath)) {
      throw new Error(
        `pi dialogue host is bound to ${projectPath}; refusing cross-project call for ${inputProjectPath}`,
      );
    }
  };

  const mapKey = (kind: MapKind, businessId: string): string => `${kind}\u0000${businessId}`;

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
    projectPath,
    actor,
    ownerId,
    work,
    log,
    now,
    workbenchInputs,
    context,
    codeModeOptions,
    characterGraphLifetime,
    sdkNwmCleanupErrors,
    trackSdkNwm,
    drainSdkNwm,
    pendingNativeForks,
    activeNativeForkTargets,
    sourceValidators,
    documentToolDeliveries,
    researchWriterScope,
    readContextSourceValidationScope,
    completedRootReadPurpose,
    sourceUpdateAdmissions,
    sourceUpdateExecutions,
    enhancedSourceUpdateOwners,
    sourceUpdateReconciliations,
    chapterParentSourceGuards,
    toolOriginalRequests,
    toolSelections,
    operationBinders,
    externalTurns,
    enhancedPreflightConversations,
    enhancedPreflightChecks,
    enhancedPreflightOutcomes,
    localSessionInitializations,
    checkDefaultExternalTurn,
    qualifyExternalTurn,
    cardRunTask,
    assertProject,
    mapKey,
    operationCalls,
  };
}

export type KernelCoreState = ReturnType<typeof createKernelCoreState>;
export type { NativeDialoguePorts };
