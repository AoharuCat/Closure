import { normalizeProjectKey } from '@closure/shell-core/core/pathGuard';
import { isShowcaseSandboxTarget } from '@closure/shell-core/core/showcaseExecutionPolicy';
import { readModelConfigFromDisk } from '@closure/shell-core/config/modelConfigReaders';
import { resolveEnhancedConfigForSessionTrack } from '../../../../ipc/dualTrackShellHelpers';
import type { NativeChapterAuthorContinuation } from '@closure/pi-runtime-host/runtime/piDurable/nativeChapterAuthorContinuation';
import type { NativeEnhancedConversation } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedConversation';
import type { NativeEnhancedDecisionOriginal } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedDecisionAdmission';
import type { SolverVisibility } from '../../nativeEnhancedVisibility';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import { isSafetyRefusalAssistantMessage, isSafetyRefusalText } from '@closure/pi-runtime-host/runtime/piDurable/dialogueHost/refusalTurnRollback';
import type { ChapterAuthor, ProjectHostState, TurnOutcome } from '../types/internalHostState';
import { liveNativeChapterChainChecks } from '../types/ownerGuards';
import {
  enhancedGenerationConfigSchema,
  type PiNativeEnhancedGoalRestorer,
  type PiNativeEnhancedGoalRunInput,
  type PiNativeLiveToolOccurrence,
  type PiNativeOperationRef,
} from '@closure/shared-contracts';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import { resolve } from 'node:path';
import type { HostKernel } from '../kernel/kernelSessionMappings';

type ChapterExecutionOrigin = {
  version: 1;
  executionKey: string;
  parent: PiNativeOperationRef;
  parentBindingHash: string;
  conversationId: string;
  occurrence: PiNativeLiveToolOccurrence;
  submissionId: number;
  inputEntryId: number;
  taskId: number;
  toolTaskId: number;
  paramsHash: string;
  callArgumentsHash: string;
  preparedOrigin: {
    version: 1;
    conversationId: number;
    submissionId: number;
    requestId: string;
    inputEntryId: number;
    taskId: number;
  };
  child: {
    sessionId: string;
    requestId: string;
    invocationKey: string;
    role: string;
    attempt: number;
    nodeId?: string;
    nodeAttempt?: number;
  };
};

export function createSupportState(kernel: HostKernel) {
  const {
    actor,
    assertFrozenNativeParents,
    assertProject,
    chapterParentSourceGuards,
    characterGraphLifetime,
    enhancedPreflightChecks,
    enhancedPreflightConversations,
    enhancedPreflightOutcomes,
    exactOperationBindingInTx,
    externalTurns,
    late,
    mutable,
    now,
    operationCalls,
    options,
    projectOperationUsageInTx,
    projectPath,
    readNativeAuthorityChainInTx,
    readOneShotOriginInTx,
    readOperationSourceReceiptsInTx,
    sourceUpdateClaimInTx,
    sourceValidators,
    toolOriginalRequests,
    toolSelections,
  } = kernel;
  const enhancedGoalRestorers = new Map<
    PiNativeEnhancedGoalRunInput['family'],
    PiNativeEnhancedGoalRestorer
  >();
  const enhancedConversations = new WeakMap<
    ProjectHostState,
    Promise<NativeEnhancedConversation>
  >();
  const enhancedConversationHooks = new WeakMap<ProjectHostState, () => void>();
  const enhancedConversationIntakes = new Map<
    string,
    {
      ref: PiNativeEnhancedGoalRunInput['ref'];
      operation: PiNativeOperationRef;
      streamDeltas?: boolean;
    }
  >();
  const safetyRefusalFallbackConversations = new Set<string>();
  const deferredTurnFinishes = new Map<string, string>();
  const isNativeSafetyRefusalText = isSafetyRefusalText;
  const isNativeSafetyRefusalAssistantMessage = isSafetyRefusalAssistantMessage;
  const resolveRefusalRollbackPolicy = (
    explicitFallback?: boolean,
    explicitRetries?: number,
    sessionId?: string,
  ): { readonly enabled: boolean; readonly sameModelRetries: number } => {
    if (isShowcaseSandboxTarget(projectPath)) return { enabled: false, sameModelRetries: 0 };
    if (explicitFallback !== undefined)
      return { enabled: explicitFallback, sameModelRetries: explicitRetries ?? 1 };
    try {
      const raw = readModelConfigFromDisk()?.enhancedGeneration;
      const parsed = raw ? enhancedGenerationConfigSchema.safeParse(raw) : undefined;
      if (parsed?.success) {
        const { config: resolved } = resolveEnhancedConfigForSessionTrack(
          projectPath,
          parsed.data,
          { sessionId },
        );
        return {
          enabled: resolved.safetyRefusalFallback !== false,
          sameModelRetries: explicitRetries ?? resolved.refusalSameModelRetries,
        };
      }
    } catch {
      /* default policy */
    }
    return { enabled: true, sameModelRetries: explicitRetries ?? 1 };
  };
  const isNativeSafetyRefusalOutcome = async (
    host: ProjectHostState,
    conversationId: string,
    outcome: TurnOutcome,
  ): Promise<boolean> => {
    if (outcome.status === 'error') return isNativeSafetyRefusalText(outcome.error);
    if (outcome.status === 'completed' && outcome.answerEntryId !== undefined) {
      const raw = await host.runtime.adapter.get<{ record: string }>(
        'SELECT record FROM entries WHERE id=? AND conversation_id=?',
        Number(outcome.answerEntryId),
        Number(conversationId),
      );
      const message = raw
        ? (JSON.parse(raw.record)?.model?.[0] as AssistantMessage | undefined)
        : undefined;
      return isNativeSafetyRefusalAssistantMessage(message);
    }
    return false;
  };
  const readLatestChildAnswerEntryId = async (
    host: ProjectHostState,
    childConversationId: string,
    childRequestId: string,
  ): Promise<string | undefined> =>
    host.runtime.adapter.transactionSyncQueued((tx) => {
      const subRow = tx.getSync<{ record: string }>(
        'SELECT record FROM submissions WHERE conversation_id=? AND request_id=?',
        Number(childConversationId),
        childRequestId,
      );
      const sub = subRow ? (JSON.parse(subRow.record) as { answer?: unknown }) : undefined;
      if (typeof sub?.answer === 'number' && Number.isSafeInteger(sub.answer))
        return String(sub.answer);
      const rows = tx.allSync<{ record: string }>(
        'SELECT record FROM entries WHERE conversation_id=? ORDER BY id DESC LIMIT 16',
        Number(childConversationId),
      );
      for (const row of rows) {
        const entry = JSON.parse(row.record) as { id?: unknown; kind?: unknown };
        if (
          entry.kind === 'pi.assistant' &&
          typeof entry.id === 'number' &&
          Number.isSafeInteger(entry.id)
        )
          return String(entry.id);
      }
      return undefined;
    });
  const enhancedForceEffectiveRefs = new Set<string>();
  const enhancedInitialOutcomeRefs = new Set<string>();
  const enhancedGoalControllers = new Map<string, AbortController>();
  const enhancedGoalContinuationControllers = new Map<string, AbortController>();
  const enhancedActivities = new Set<Promise<void>>();
  const enhancedDecisionLifetime = new AbortController();
  const retainEnhancedActivity = () => {
    let release!: () => void;
    const settled = new Promise<void>((resolve) => {
      release = resolve;
    });
    enhancedActivities.add(settled);
    return () => {
      enhancedActivities.delete(settled);
      release();
    };
  };
  const enhancedSolverVisibility = new Map<string, SolverVisibility>();
  const enhancedDecisionContinuations = new WeakMap<
    import('@closure/shared-contracts').DecisionRequest,
    NonNullable<NativeEnhancedDecisionOriginal['continuation']>
  >();
  const enhancedPublishedDecisions = new WeakMap<
    import('@closure/shared-contracts').DecisionRequest,
    {
      ref: PiNativeEnhancedGoalRunInput['ref'];
      candidateSha256: string;
      receiptSha256: string;
      prior?: true;
    }
  >();
  const chapterAuthorScopes: NativeChapterAuthorContinuation[] = [];
  const chapterAuthorActive = new Map<string, NativeChapterAuthorContinuation>();
  // Metadata closeout guards minted only after a qualified running checkpoint commits.
  const chapterCancellationCaptures = new Map<
    string,
    {
      parentSessionId: string;
      runId: string;
      revision: number;
      snapshotHash: string;
      snapshotSource: object;
    }
  >();
  const chapterCancellationWrites = new Map<string, string>();
  const normalizedHostProjectKey = normalizeProjectKey(resolve(projectPath));
  const isParentChainLiveInHost = (parentSessionId: string): boolean => {
    if (mutable.state?.closed) return false;
    for (const capture of chapterCancellationCaptures.values()) {
      if (capture.parentSessionId === parentSessionId) return true;
    }
    return false;
  };
  mutable.hostLiveChecks = liveNativeChapterChainChecks.get(normalizedHostProjectKey);
  if (!mutable.hostLiveChecks) {
    mutable.hostLiveChecks = new Set();
    liveNativeChapterChainChecks.set(normalizedHostProjectKey, mutable.hostLiveChecks);
  }
  mutable.hostLiveChecks.add(isParentChainLiveInHost);

  const chapterAuthorIntakes: {
    parentSessionId: string;
    author: ChapterAuthor;
    proof?: NativeChapterAuthorContinuation;
  }[] = [];
  const chapterOperationKey = (operation: PiNativeOperationRef) =>
    `${operation.sessionId}\0${operation.originalRequestId}`;
  const inChapterAuthorScope = <T>(
    proof: NativeChapterAuthorContinuation | undefined,
    run: () => T,
  ): T => {
    if (!proof) return run();
    chapterAuthorScopes.push(proof);
    try {
      return run();
    } finally {
      chapterAuthorScopes.pop();
    }
  };
  const chapterExecutionRevision = 'closure.chapter-execution';
  const chapterRecord = (
    tx: BetterSqliteTransactionContext,
    table: 'entries' | 'tasks',
    id: number,
  ): unknown =>
    JSON.parse(
      tx.getSync<{ record: string }>(`SELECT record FROM ${table} WHERE id=?`, id)?.record ??
        'null',
    );
  const isResumableAuthorCheckpointSnapshot = (candidate: Record<string, unknown>) =>
    candidate.status === 'paused' ||
    candidate.status === 'running' ||
    ((candidate.status === 'error' || candidate.status === 'aborted') &&
      candidate.resumable === true);
  const retiredModelRetryCaptures = new WeakSet<object>();
  const modelRetryCalls = new WeakMap<object, { revision: string; logicalInvocationKey: string }>();
  return {
    enhancedGoalRestorers,
    enhancedConversations,
    enhancedConversationHooks,
    enhancedConversationIntakes,
    safetyRefusalFallbackConversations,
    deferredTurnFinishes,
    isNativeSafetyRefusalText,
    isNativeSafetyRefusalAssistantMessage,
    resolveRefusalRollbackPolicy,
    isNativeSafetyRefusalOutcome,
    readLatestChildAnswerEntryId,
    enhancedForceEffectiveRefs,
    enhancedInitialOutcomeRefs,
    enhancedGoalControllers,
    enhancedGoalContinuationControllers,
    enhancedActivities,
    enhancedDecisionLifetime,
    retainEnhancedActivity,
    enhancedSolverVisibility,
    enhancedDecisionContinuations,
    enhancedPublishedDecisions,
    chapterAuthorScopes,
    chapterAuthorActive,
    chapterCancellationCaptures,
    chapterCancellationWrites,
    normalizedHostProjectKey,
    isParentChainLiveInHost,
    chapterAuthorIntakes,
    chapterOperationKey,
    inChapterAuthorScope,
    chapterExecutionRevision,
    chapterRecord,
    isResumableAuthorCheckpointSnapshot,
    retiredModelRetryCaptures,
    modelRetryCalls,
  };
}

export type SupportState = ReturnType<typeof createSupportState>;
export type { ChapterExecutionOrigin };
