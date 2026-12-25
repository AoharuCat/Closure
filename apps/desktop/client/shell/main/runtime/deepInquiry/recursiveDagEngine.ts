import { randomUUID } from 'node:crypto';
import path from 'node:path';
import {
  compileDialogueAndInquiryRulesSummary,
  createAgentPathologyGuards,
  TextRepetitionGuard,
  type AgentPathologyGuards,
} from '@closure/desktop-agent';
import {
  type ContradictionCategory,
  type ContradictionDisposition,
  type DeepInquiryRunSummary,
  type DeepInquiryRuntimeLimits,
  type InquiryContradictionView,
  type InquiryDivergenceOptionView,
  type InquiryGenrePreset,
  type InquiryNodeLifecycleState,
  type InquiryNodeView,
  type InquiryPendingAuthorPrompt,
  type LeaderMilestoneEventKind,
  type LeaderMilestoneEventPayload,
  type ModelRetryStatusEvent,
} from '@closure/shared-contracts';
import { getLogger } from '@closure/shell-core/logger';
import { resolveProjectEffectiveRatingTrack } from '@closure/shell-core/core/showcaseExecutionPolicy';
import { stripRestrictedTextBlocks } from '@closure/shell-core/core/restrictedBlockSanitizer';
import {
  buildSisterTrackFieldsFromRun,
  dedupeTrimmedStrings as dedupeStrings,
  runAdvancedNodePendingRecoveryCatchup,
} from './dagNodeRecoveryCatchup';
import { emitDeepInquiryEvent } from '@closure/creative-domains/runtime/deepInquiry/eventBus';
import {
  runSemanticCoverageMapAudit,
  toLegacyWorldbuildingCoverageScores,
} from '@closure/creative-domains/runtime/deepInquiry/coverageMapAudit';
import {
  defaultDispositionForCategory,
  formatExpertRosterLayer1ForPrompt,
  listExpertProfilesLayer1,
  resolveFormationForInquiry,
  resolveInquiryGenrePreset,
} from '@closure/creative-domains/runtime/deepInquiry/genreSisterTemplates';
import {
  completeWithStrictSchema,
  divergenceAndGapsOutputSchema,
  InquiryBudgetExhaustedError,
  InquirySchemaValidationError,
  planSubtasksOutputSchema,
  promoteDeferredPathsAfterLimitIncrease,
  readLockedProjectFieldKeys,
  reconcileProposedPossibilities,
  redTeamCritiqueOutputSchema,
  type ProposedPossibilityCandidate,
} from './inquiryReconcile';
import { normalizeInquiryPathKey } from '@closure/creative-domains/runtime/deepInquiry/livingGapTree';
import {
  projectFinalReportsAndSources,
  projectInquiryBriefMarkdown,
  projectInquiryPlanMarkdown,
  projectRedTeamRoundMarkdown,
  verifySealedCardOnDisk,
} from '@closure/creative-domains/runtime/deepInquiry/markdownProjector';
import * as pg from '@closure/creative-domains/runtime/deepInquiry/deepInquiryPromptGuard';
import {
  DynamicRequestLeaseTracker,
  estimateTextTokens,
  isInquiryRoleAntigravityAcp,
  type InquiryModelDriver,
} from '@closure/creative-domains/runtime/deepInquiry/modelDriver';
import { docVerify } from './pageIndexTools';
import { buildInquiryApplyPlanCandidates } from './producerV2';
import { isBudgetInterruptedCard, runSisterCardsBatch } from './sisterNetwork';
import { reportDeepInquiryPartialRunFailure as reportPartialRun } from '@closure/creative-domains/runtime/deepInquiry/inquiryRecoveryHelpers';
import {
  buildAwaitingAuthorDedupeKey,
  createAwaitingAuthorNotifier,
  shouldDowngradeContradictionCriticalToDigest,
} from '@closure/creative-domains/runtime/deepInquiry/awaitingAuthorNotifyHelpers';
import {
  DIVERGENCE_SELECTION_INSTRUCTION_PREFIX,
  formatDivergenceSelectionInstruction,
  formatQuestionWithInstructions,
  formatUserInstructionsBlock,
  resolveLiveNodeInstructions,
} from '@closure/creative-domains/runtime/deepInquiry/authorDecisionHelpers';
import type { DeepInquirySqliteStore, StoredInquiryRunConfig } from '@closure/creative-domains/runtime/deepInquiry/sqliteStore';

export {
  buildAwaitingAuthorDedupeKey,
  DIVERGENCE_SELECTION_INSTRUCTION_PREFIX,
  formatDivergenceSelectionInstruction,
};

export interface DeferredDagTerminalCompletionInfo {
  readonly finalStatus: 'completed' | 'partial';
  readonly candidateSummaryLines: string;
  readonly candidateCount: number;
  readonly overallClosureRate: number;
  readonly presuppositionSymptomsCount: number;
  readonly blindSpotsCount: number;
}

export interface RecursiveDagLoopContext {
  readonly projectRoot: string;
  readonly runId: string;
  readonly store: DeepInquirySqliteStore;
  readonly driver: InquiryModelDriver;
  readonly leaseTracker: DynamicRequestLeaseTracker;
  readonly abortSignal: AbortSignal;
  readonly isSuperseded: () => boolean;
  readonly shouldHalt: () => 'stop' | 'pause' | null;
  readonly applyHaltState: (halt: 'stop' | 'pause') => void;
  readonly isSettleAfterCurrentRound: () => boolean;
  readonly isPauseRequested: () => boolean;
  readonly releaseActiveController: () => void;
  readonly isCardRetryActive?: (cardId: string) => boolean;
  readonly drainCardRetryTasks?: () => Promise<void>;
  readonly planAlreadyApproved?: boolean;
  /** When true, keep `status = 'running'` and defer `run_completed` wakeup until after shadow branch finalization. */
  readonly deferTerminalCompletionForBranch?: boolean;
  readonly onDeferredTerminalReady?: (info: DeferredDagTerminalCompletionInfo) => void;
}

interface ExtendedDagRunConfig extends StoredInquiryRunConfig {
  readonly supplementedContradictionIds?: string[];
}

interface SingleNodeExecutionOutcome {
  readonly nodeId: string;
  readonly completed: boolean;
  readonly suspended: boolean;
  readonly halted: boolean;
  readonly budgetExhausted: boolean;
  readonly failed: boolean;
  readonly error?: string;
  readonly proposedPossibilities: ProposedPossibilityCandidate[];
  readonly hadStateTransition: boolean;
  readonly hadNewArtifacts: boolean;
  readonly forceFinalizedDeferred?: boolean;
}

const TERMINAL_OR_WAITING_LIFECYCLES = new Set<InquiryNodeLifecycleState>([
  'completed',
  'cancelled',
  'failed',
  'partial',
  'awaiting_author',
]);

function isNodeCompleted(node: InquiryNodeView): boolean {
  return node.lifecycleState ? node.lifecycleState === 'completed' : node.status === 'completed';
}

function isTopicNode(node: InquiryNodeView): boolean {
  if (node.nodeKind) return true;
  return (
    node.kind === 'plan' ||
    node.kind === 'card_pack' ||
    node.kind === 'fork_branch' ||
    node.kind === 'join_merge'
  );
}

function computeLoopStateFingerprint(store: DeepInquirySqliteStore, runId: string): string {
  const nodes = store
    .listNodes(runId)
    .map((n) => `${n.nodeId}:${n.lifecycleState ?? n.status}:${n.coveredByCardIds.length}`)
    .join('|');
  const cards = store
    .listCards(runId)
    .map((c) => `${c.cardId}:${c.status}`)
    .join('|');
  const paths = store
    .listInquiryPaths(runId)
    .map((p) => `${p.pathKey}:${p.status}`)
    .join('|');
  return `${nodes}#${cards}#${paths}`;
}

function buildMilestoneDedupeKey(input: {
  readonly runId: string;
  readonly eventKind: LeaderMilestoneEventKind;
  readonly nodeId?: string;
  readonly revision?: number;
}): string {
  const nodePart = input.nodeId?.trim() || 'root';
  const revPart = Math.max(0, Math.trunc(input.revision ?? 0));
  return `deep-inquiry:${input.eventKind}:${input.runId}:${nodePart}:rev${revPart}`;
}

export function buildTerminalRunMilestoneDedupeKey(input: {
  readonly runId: string;
  readonly finalStatus: 'completed' | 'partial';
  readonly revision?: number;
}): string {
  const rev = Math.max(0, Math.trunc(input.revision ?? 0));
  if (input.finalStatus === 'completed' && rev <= 1) {
    // Preserve Wave 6 first-completion backward-compatible dedupe key
    return `deep-inquiry:${input.runId}`;
  }
  return input.finalStatus === 'completed'
    ? `deep-inquiry:${input.runId}:rev${rev}`
    : `deep-inquiry:partial:${input.runId}:rev${rev}`;
}

export async function notifyLeaderInquiryEvent(input: {
  readonly projectRoot: string;
  readonly store?: DeepInquirySqliteStore;
  readonly sourceSessionId?: string;
  readonly runId: string;
  readonly eventKind: LeaderMilestoneEventKind;
  readonly nodeId?: string;
  readonly revision?: number;
  readonly severity?: 'info' | 'warning' | 'critical';
  readonly title: string;
  readonly dedupeKey?: string;
  readonly digest: string;
  readonly userContent: string;
  readonly notifyMode?: 'wake' | 'digest_queue';
  readonly logMeta?: Record<string, unknown>;
}): Promise<boolean> {
  let liveSessionId = input.store?.getRunSummary(input.runId)?.sourceSessionId;
  if (!liveSessionId && !input.store) {
    try {
      const { withExistingDeepInquiryStoreReadonly } = await import('@closure/creative-domains/runtime/deepInquiry/sqliteStore');
      liveSessionId = withExistingDeepInquiryStoreReadonly(
        input.projectRoot,
        (roStore) => roStore.getRunSummary(input.runId)?.sourceSessionId,
        undefined,
      );
    } catch {
      /* fall back to input.sourceSessionId */
    }
  }
  const targetSessionId = (liveSessionId ?? input.sourceSessionId)?.trim();
  if (!targetSessionId) return false;

  // P0-3 Fail-Closed dual-track guard: never leak R18 runs or restricted text blocks to all-ages Leader
  let allowAdult = false;
  try {
    allowAdult = resolveProjectEffectiveRatingTrack(input.projectRoot).allowAdult;
  } catch {
    return false;
  }
  if (!allowAdult) {
    try {
      const [
        { collectDeepInquiryAdultScope, isDeepInquiryRunAdultRestricted },
        { withExistingDeepInquiryStoreReadonly },
      ] = await Promise.all([import('./inquiryGraphV20'), import('@closure/creative-domains/runtime/deepInquiry/sqliteStore')]);
      const adultScope = collectDeepInquiryAdultScope(input.projectRoot);
      const checkRestricted = (s: DeepInquirySqliteStore): boolean => {
        const run = s.getRunSummary(input.runId);
        return run ? isDeepInquiryRunAdultRestricted(s, run, adultScope) : false;
      };
      const isRestricted = input.store
        ? checkRestricted(input.store)
        : withExistingDeepInquiryStoreReadonly(input.projectRoot, checkRestricted, false);
      if (isRestricted) {
        getLogger().info(
          { runId: input.runId, eventKind: input.eventKind, sourceSessionId: targetSessionId },
          'deep-inquiry: suppressed adult-restricted milestone notification on all-ages track',
        );
        return false;
      }
    } catch {
      return false;
    }
  }
  const sanitizeForTrack = (text: string): string =>
    allowAdult
      ? text
      : stripRestrictedTextBlocks(text, { stripAuthorOnly: false, stripAdultOnly: true });
  const safeTitle = sanitizeForTrack(input.title);
  const safeDigest = sanitizeForTrack(input.digest);
  const safeUserContent = sanitizeForTrack(input.userContent);
  const dedupeKey =
    input.dedupeKey?.trim() ||
    buildMilestoneDedupeKey({
      runId: input.runId,
      eventKind: input.eventKind,
      nodeId: input.nodeId,
      revision: input.revision,
    });
  const milestone: LeaderMilestoneEventPayload = {
    runId: input.runId,
    eventKind: input.eventKind,
    ...(input.nodeId ? { nodeId: input.nodeId } : {}),
    revision: Math.max(0, Math.trunc(input.revision ?? 0)),
    dedupeKey,
    title: safeTitle,
    digest: safeDigest.slice(0, 180),
    severity: input.severity ?? 'info',
    createdAtMs: Date.now(),
  };
  try {
    const agentIpcMod = await import('../../ipc/agentIpc/runLeaseRegistry');
    const getRuntime = (agentIpcMod as { getAgentRuntime?: () => unknown }).getAgentRuntime;
    const runtime = (typeof getRuntime === 'function' ? getRuntime() : undefined) as
      | { notifyLeaderEvent?: (sid: string, payload: Record<string, unknown>) => Promise<boolean> }
      | undefined;
    if (!runtime || typeof runtime.notifyLeaderEvent !== 'function') return false;
    return await runtime.notifyLeaderEvent(targetSessionId, {
      kind: 'bg_completed_event',
      dedupeKey,
      bgInfo: {
        taskId: input.runId,
        role: 'deep-inquiry',
        childSessionId: input.runId,
        digest: safeDigest.slice(0, 120),
      },
      milestone,
      ...(input.notifyMode ? { notifyMode: input.notifyMode } : {}),
      userContent: safeUserContent,
      logMeta: { ...(input.logMeta ?? {}), projectPath: path.resolve(input.projectRoot) },
    });
  } catch (err) {
    getLogger().warn(
      {
        runId: input.runId,
        eventKind: input.eventKind,
        sourceSessionId: targetSessionId,
        err: err instanceof Error ? err.message : String(err),
      },
      'deep-inquiry: failed to notify source leader session',
    );
    return false;
  }
}

export async function resetAwaitingAuthorWakeGateViaRuntime(
  runId: string,
  reason = 'deep_inquiry_decide',
): Promise<void> {
  try {
    const agentIpcMod = await import('../../ipc/agentIpc/runLeaseRegistry');
    const getRuntime = (agentIpcMod as { getAgentRuntime?: () => unknown }).getAgentRuntime;
    const runtime = (typeof getRuntime === 'function' ? getRuntime() : undefined) as
      | { resetAwaitingAuthorWakeGate?: (input: { runId?: string; reason?: string }) => number }
      | undefined;
    runtime?.resetAwaitingAuthorWakeGate?.({ runId, reason });
  } catch {
    /* ignore when agent runtime is not initialized in isolated unit tests */
  }
}

function formatRejectedRedlineBlock(store: DeepInquirySqliteStore, runId: string): string {
  const rejected = store.listInquiryPaths(runId, { status: 'rejected_with_reason' });
  if (rejected.length === 0) return '';
  return [
    '## 已拒否分支红线（`inquiry_paths` 账本 — 严禁重提，除非给出直接反驳原拒绝理由的新证据 `rebuttalToReason`）',
    ...rejected.map(
      (r) =>
        `- [${r.pathKey}] 「${r.topic}」｜原拒绝理由：${r.reason ?? '作者/系统否决'}${r.authorConstraint ? `｜作者硬约束：${r.authorConstraint}` : ''}`,
    ),
  ].join('\n');
}

function formatLockedCanonBlock(lockedFieldKeys: ReadonlySet<string>): string {
  if (lockedFieldKeys.size === 0) return '';
  return `## 已锁定核心设定域（\`field_metadata.locked\`）\n以下设定域已被作者锁定：${[...lockedFieldKeys].join('、')}。若任何推演结论或派生分支需改动上述锁定域，必须将 \`touchesLockedCanon: true\` 并列出 \`lockedFieldKeys\`，触发单点挂起请作者授权，严禁静默覆写。`;
}

function buildParentSynthesisContext(
  store: DeepInquirySqliteStore,
  runId: string,
  node: InquiryNodeView,
): string {
  const parentIds = node.parentNodeIds ?? [];
  if (parentIds.length === 0) return '';
  const allNodes = store.listNodes(runId);
  const activeParents = parentIds
    .map((pid) => allNodes.find((n) => n.nodeId === pid))
    .filter((p): p is InquiryNodeView => Boolean(p && p.lifecycleState !== 'cancelled'));
  if (activeParents.length === 0) return '';
  const allCards = store.listCards(runId);
  const lines: string[] = [
    activeParents.length > 1
      ? `## 多父汇聚 Join 上游父节点结论（共 ${activeParents.length} 路汇聚）`
      : '## 上游父节点结论',
  ];
  for (const parent of activeParents) {
    const pCards = allCards
      .filter((c) => c.nodeId === parent.nodeId && c.status === 'completed')
      .map((c) => `${c.sisterPersona}: ${c.summaryExcerpt ?? c.question}`)
      .slice(0, 4);
    lines.push(
      `- [${parent.nodeId} · L${parent.realDepth ?? parent.depth}] **${parent.title}**：${parent.summaryExcerpt ?? parent.question}${pCards.length > 0 ? `\n  - 卡片要点：${pCards.join('；')}` : ''}`,
    );
  }
  return lines.join('\n');
}

export async function executeRecursiveInquiryDagLoop(ctx: RecursiveDagLoopContext): Promise<void> {
  const {
    projectRoot,
    runId,
    store,
    driver,
    leaseTracker,
    abortSignal,
    shouldHalt,
    applyHaltState,
  } = ctx;
  let summary = store.getRunSummary(runId);
  let config = store.getRunConfig(runId) as ExtendedDagRunConfig | undefined;
  if (!summary || !config) return;

  const resolvedGenre: InquiryGenrePreset = resolveInquiryGenrePreset({
    rootQuestion: summary.rootQuestion,
    scenarioId: config.scenarioId,
    requestedPreset: summary.genrePreset,
    projectPath: projectRoot,
  });
  const formation = resolveFormationForInquiry({
    preset: resolvedGenre,
    rootQuestion: summary.rootQuestion,
    enableWebResearch: config.enableWebResearch,
  });

  const pathologyGuards: AgentPathologyGuards = createAgentPathologyGuards({
    noProgress: { maxStallRounds: 3 },
  });

  store.updateRun(runId, {
    status: 'running',
    pendingAuthorDecisionCount: 0,
  });
  emitDeepInquiryEvent({ projectPath: projectRoot, runId, kind: 'run-updated' });

  const makeNodeRetryHandler = (targetNodeId: string) => (retryEvent: ModelRetryStatusEvent) => {
    if (ctx.isSuperseded() || !store.isOpen()) return;
    const existing = store.getNode(targetNodeId);
    if (!existing) return;
    const enriched: ModelRetryStatusEvent = {
      ...retryEvent,
      scope: 'deep-inquiry',
      targetId: targetNodeId,
    };
    store.upsertNode({
      ...existing,
      status: 'retrying',
      retryState: enriched,
      updatedAtMs: Date.now(),
    });
    emitDeepInquiryEvent({
      projectPath: projectRoot,
      runId,
      nodeId: targetNodeId,
      kind: 'node-retrying',
      retryState: enriched,
    });
    emitDeepInquiryEvent({
      projectPath: projectRoot,
      runId,
      nodeId: targetNodeId,
      kind: 'node-updated',
      retryState: enriched,
    });
  };

  // ── Bootstrap Root Node (realDepth = 0) if not created yet ──
  const initialNodes = store.listNodes(runId);
  const hasAnyTopicNode = initialNodes.some(isTopicNode);
  if (!hasAnyTopicNode) {
    const rootNodeId = `node-root-${runId}`;
    const rootPathKey = normalizeInquiryPathKey(summary.title || summary.rootQuestion);
    const runInstructions = store.getRunUserInstructions(runId);
    store.upsertNode(
      {
        nodeId: rootNodeId,
        runId,
        kind: 'plan',
        depth: 0,
        realDepth: 0,
        nodeKind: 'root',
        lifecycleState: 'planning',
        status: 'pending',
        title: summary.title,
        question: summary.rootQuestion,
        coveredByCardIds: [],
        coverageStatus: 'gap',
        parentNodeIds: [],
        blockedByNodeIds: [],
        userInstructions: runInstructions,
        pathKey: rootPathKey,
        markdownRelPath: `${summary.artifactDirRelPath}/01-plan.md`,
        updatedAtMs: Date.now(),
      },
      0,
    );
    store.upsertInquiryPath({
      runId,
      pathKey: rootPathKey,
      topic: summary.title,
      kind: 'possibility',
      status: 'active',
      nodeId: rootNodeId,
    });
    projectInquiryBriefMarkdown({ summary, config });
    emitDeepInquiryEvent({ projectPath: projectRoot, runId, kind: 'node-updated' });
    emitDeepInquiryEvent({ projectPath: projectRoot, runId, kind: 'gap-tree-updated' });
  }

  const lastPromptTsByNode = new Map<string, number>();
  const { notifySingle: notifyBranchAwaitingAuthor, notifyBatch: notifyBatchAwaitingAuthor } =
    createAwaitingAuthorNotifier({
      runId,
      lastPromptTsByNode,
      getRunMeta: () => {
        const latestRun = store.getRunSummary(runId);
        const latestCfg = store.getRunConfig(runId);
        return {
          sourceSessionId: latestRun?.sourceSessionId ?? latestCfg?.sourceSessionId,
          runTitle: latestRun?.title ?? summary?.title ?? runId,
          revision: latestRun?.dualLoopRound ?? 0,
        };
      },
      dispatch: (payload) =>
        notifyLeaderInquiryEvent({
          projectRoot,
          store,
          runId,
          eventKind: 'awaiting_author_focus',
          severity: 'warning',
          notifyMode: 'wake',
          ...payload,
        }),
    });

  // ── Per-Node Complete 9-State Dual-Loop Executor ──
  const executeSingleDagNode = async (
    initialNode: InquiryNodeView,
    limits: DeepInquiryRuntimeLimits,
    runUserInstructions: readonly string[],
    lockedFieldKeys: ReadonlySet<string>,
    finalizationHint: string | undefined,
    forceFinalize: boolean,
  ): Promise<SingleNodeExecutionOutcome> => {
    const nodeId = initialNode.nodeId;
    const realDepth = initialNode.realDepth ?? initialNode.depth ?? 0;
    let node = store.getNode(nodeId) ?? initialNode;
    let hadStateTransition = false;
    let hadNewArtifacts = false;
    let forceFinalizedDeferred = false;
    const proposedPossibilities: ProposedPossibilityCandidate[] = [];
    // Isolate repetition guard per node so parallel DAG nodes never cross-contaminate.
    const nodeRepetitionGuard = new TextRepetitionGuard();

    const resolveLiveInstructions = (): string[] =>
      resolveLiveNodeInstructions(store, runId, nodeId, runUserInstructions, node.userInstructions);
    const resolveQuestionWithInstructions = (): string =>
      formatQuestionWithInstructions(node.question, resolveLiveInstructions());

    const persistState = (
      lifecycleState: InquiryNodeLifecycleState,
      status: InquiryNodeView['status'],
      extra?: Partial<InquiryNodeView>,
    ): InquiryNodeView => {
      const latest = store.getNode(nodeId) ?? node;
      node = store.upsertNode({
        ...latest,
        ...extra,
        lifecycleState,
        status,
        userInstructions: resolveLiveInstructions(),
        updatedAtMs: Date.now(),
      });
      hadStateTransition = true;
      emitDeepInquiryEvent({ projectPath: projectRoot, runId, nodeId, kind: 'node-updated' });
      return node;
    };

    const makeOutcome = (
      overrides: Partial<SingleNodeExecutionOutcome> = {},
    ): SingleNodeExecutionOutcome => ({
      nodeId,
      completed: false,
      suspended: false,
      halted: false,
      budgetExhausted: false,
      failed: false,
      proposedPossibilities: [],
      hadStateTransition,
      hadNewArtifacts,
      ...overrides,
    });

    const suspendThisBranch = (prompt: InquiryPendingAuthorPrompt): SingleNodeExecutionOutcome => {
      const prevPromptTs = lastPromptTsByNode.get(nodeId) ?? 0;
      const promptTs = prompt.createdAtMs ?? Math.max(Date.now(), prevPromptTs + 1);
      lastPromptTsByNode.set(nodeId, promptTs);
      const suspended = store.suspendBranchForAuthor(runId, nodeId, {
        ...prompt,
        createdAtMs: promptTs,
      });
      const persistedNode = suspended.node ?? store.getNode(nodeId) ?? node;
      const persistedPrompt = persistedNode.pendingAuthorPrompt ?? {
        ...prompt,
        createdAtMs: promptTs,
      };
      emitDeepInquiryEvent({
        projectPath: projectRoot,
        runId,
        nodeId,
        kind: 'branch-awaiting-author',
        promptSummary: persistedPrompt.summary,
        deltaText: persistedPrompt.summary,
      });
      emitDeepInquiryEvent({ projectPath: projectRoot, runId, nodeId, kind: 'node-updated' });
      emitDeepInquiryEvent({ projectPath: projectRoot, runId, kind: 'gap-tree-updated' });
      if (suspended.ok) {
        void notifyBranchAwaitingAuthor(persistedNode, persistedPrompt, { runParked: false });
      }
      return makeOutcome({ suspended: true, hadStateTransition: true });
    };

    const makeFailOutcome = (reason: string): SingleNodeExecutionOutcome => {
      persistState('failed', 'error', {
        errorReason: reason.slice(0, 240),
        summaryExcerpt: reason.slice(0, 200),
        retryState: undefined,
      });
      return makeOutcome({ failed: true, error: reason, hadStateTransition: true });
    };

    try {
      const currentSummary = store.getRunSummary(runId)!;
      const currentConfig = store.getRunConfig(runId) as ExtendedDagRunConfig;
      const sisterTrackFields = buildSisterTrackFieldsFromRun({
        projectRoot,
        summary: currentSummary,
        config: currentConfig,
      });
      const runNodeSisterBatch = (
        cards: ReturnType<typeof store.listCards>,
        leaseCategory: 'sister' | 'followup' | 'red_team',
      ) =>
        runSisterCardsBatch({
          projectPath: projectRoot,
          runId,
          artifactDirRelPath: currentSummary.artifactDirRelPath,
          rootQuestion: resolveQuestionWithInstructions(),
          genrePreset: resolvedGenre,
          cards,
          sisterParallel: store.getRunLimits(runId).sisterParallel,
          materialDocIds: currentConfig.materialDocIds,
          asOfEpisodeId: currentConfig.asOfEpisodeId,
          povCharacterId: currentConfig.povCharacterId,
          enableWebResearch: currentConfig.enableWebResearch,
          roleModels: currentConfig.roleModels,
          ...sisterTrackFields,
          leaseTracker,
          leaseCategory,
          signal: abortSignal,
          shouldPause: () => ctx.isPauseRequested(),
        });
      const startState = node.lifecycleState ?? 'planning';
      const skipPlanningAndCards =
        startState === 'diverging' || startState === 'filling_gaps' || startState === 'deciding';
      const skipCritique =
        startState === 'diverging' || startState === 'filling_gaps' || startState === 'deciding';

      // ── STATE 1: PLANNING ──
      let nodeCards = store.listCards(runId).filter((c) => c.nodeId === nodeId);
      if (!skipPlanningAndCards && nodeCards.length === 0) {
        if (shouldHalt()) {
          return makeOutcome({ halted: true });
        }
        persistState('planning', 'running');
        if (realDepth === 0) {
          store.updateRun(runId, { currentPhase: 'plan' });
        }

        const guardRep = pathologyGuards.repeatedToolCall.record('node_plan', {
          nodeId,
          question: node.question,
        });
        if (guardRep.status === 'halt_tool') {
          return makeFailOutcome(guardRep.message ?? 'repeated-plan-loop-halted');
        }

        const inquiryRulesSummary = compileDialogueAndInquiryRulesSummary(projectRoot, {
          episodeId: currentConfig.asOfEpisodeId,
        });
        const parentContext = buildParentSynthesisContext(store, runId, node);
        const rejectedBlock = formatRejectedRedlineBlock(store, runId);
        const instructionsBlock = formatUserInstructionsBlock(resolveLiveInstructions());
        const lockedBlock = formatLockedCanonBlock(lockedFieldKeys);

        const planSystem = [
          `你是深度创作调查总协调官（${formation.displayName}）。`,
          formation.coordinatorDirective,
          `请将当前议题动态拆解为 1 至 ${limits.cardsPerNode} 个互补且互不重叠的调查子任务，严格输出 JSON：{"subtasks":[{"title":"子问题短标题","question":"具体可查证的子问题","sisterId":"角色ID","sisterPersona":"调查员角色名"}]}。`,
          '若发现该议题动摇或推翻了原始根问题前提，可附加 "reframedQuestion":{"summary":"原因与重构建议","proposedQuestion":"建议新问题"}。',
        ].join('\n');

        const layer1Experts = listExpertProfilesLayer1({
          projectPath: projectRoot,
          preset: resolvedGenre,
        });
        const expertRosterText =
          layer1Experts.length > 0
            ? `可选专家目录（Layer 1 极简路由视图，仅选人时浏览，派工后懒加载完整灵魂）：\n${formatExpertRosterLayer1ForPrompt(layer1Experts, 12)}`
            : `可用专家模板：${formation.sisters.map((s) => `${s.sisterId}(${s.sisterPersona})`).join('、')}`;

        const planPrompt = [
          `当前节点深度：L${realDepth}/${limits.maxDepth}（节点类型：${node.nodeKind ?? 'root'}）`,
          `议题标题：${node.title}`,
          `核心问题：${node.question}`,
          ...(realDepth > 0 ? [`原始根问题：${currentSummary.rootQuestion}`] : []),
          ...(parentContext ? [parentContext] : []),
          ...(instructionsBlock ? [instructionsBlock] : []),
          ...(rejectedBlock ? [rejectedBlock] : []),
          ...(lockedBlock ? [lockedBlock] : []),
          ...(currentConfig.plotBranches?.branchA || currentConfig.plotBranches?.branchB
            ? [
                `作者待权衡路线：A=${currentConfig.plotBranches?.branchA ?? ''} / B=${currentConfig.plotBranches?.branchB ?? ''}`,
              ]
            : []),
          ...(inquiryRulesSummary ? [inquiryRulesSummary] : []),
          expertRosterText,
          ...(finalizationHint ? [finalizationHint] : []),
        ].join('\n\n');

        const planResult = await completeWithStrictSchema({
          stage: `node-plan:${nodeId}`,
          schema: planSubtasksOutputSchema,
          driver,
          projectPath: projectRoot,
          runId,
          role: 'coordinator',
          roleModels: currentConfig.roleModels,
          systemPrompt: planSystem,
          userPrompt: planPrompt,
          maxOutputTokens: 4096,
          requestedLeaseOutputTokens: 1200,
          leaseCategory: 'leader',
          traceContext: { runId, nodeId },
          leaseTracker,
          store,
          signal: abortSignal,
          retryTargetId: nodeId,
          onRetry: makeNodeRetryHandler(nodeId),
          textRepetitionGuard: nodeRepetitionGuard,
        });

        if (shouldHalt()) {
          return makeOutcome({ halted: true });
        }

        if (planResult.data.reframedQuestion && !node.canonicalRuling) {
          return suspendThisBranch({
            kind: 'reframe',
            summary: planResult.data.reframedQuestion.summary,
            candidateImpact: planResult.data.reframedQuestion.proposedQuestion,
          });
        }

        const plannedSubtasks = planResult.data.subtasks.slice(0, limits.cardsPerNode);
        const existingCardsCount = store.listCards(runId).length;
        plannedSubtasks.forEach((item, idx) => {
          const tpl = formation.sisters[idx % formation.sisters.length]!;
          const cardId = `card-${nodeId.slice(-6)}-${idx + 1}-${randomUUID().slice(0, 4)}`;
          store.upsertCard(
            {
              cardId,
              runId,
              nodeId,
              sisterId: item.sisterId || tpl.sisterId,
              sisterPersona: item.sisterPersona || tpl.sisterPersona,
              question: item.question,
              status: 'pending',
              updatedAtMs: Date.now(),
            },
            existingCardsCount + idx,
          );
        });
        hadNewArtifacts = true;

        if (realDepth === 0) {
          projectInquiryPlanMarkdown({
            summary: store.getRunSummary(runId)!,
            nodes: store.listNodes(runId),
            cards: store.listCards(runId),
          });
          if (currentConfig.budget.planApproval && !ctx.planAlreadyApproved) {
            return suspendThisBranch({
              kind: 'level_approval',
              summary: `初始推演计划已拆解 ${plannedSubtasks.length} 张调查卡，请作者确认放行执行。`,
            });
          }
        }
      }

      // ── STATES 2, 3, 4: EXECUTING -> SYNTHESIZING <-> FOLLOWUP (controlled by maxFollowups 0..8) ──
      if (!skipPlanningAndCards) {
        for (let followupRound = 0; followupRound <= limits.maxFollowups; followupRound += 1) {
          if (shouldHalt()) {
            return makeOutcome({ halted: true });
          }
          const liveLimits = store.getRunLimits(runId);
          persistState(followupRound === 0 ? 'executing' : 'followup', 'running');
          store.updateRun(runId, { currentPhase: 'cards' });

          nodeCards = store
            .listCards(runId)
            .filter(
              (c) =>
                c.nodeId === nodeId &&
                !ctx.isCardRetryActive?.(c.cardId) &&
                (c.status !== 'interrupted' || isBudgetInterruptedCard(c)),
            );

          if (nodeCards.length === 0) {
            break;
          }

          const batchResult = await runNodeSisterBatch(
            nodeCards,
            followupRound === 0 ? 'sister' : 'followup',
          );

          if (batchResult.budgetExhausted) {
            persistState('partial', 'blocked', {
              summaryExcerpt: '卡片执行触及动态租约软上限，已优雅暂停等待提额无损续跑',
            });
            return makeOutcome({ budgetExhausted: true, hadStateTransition: true });
          }

          if (shouldHalt() || batchResult.pausedMidFlight) {
            return makeOutcome({ halted: true });
          }

          persistState('synthesizing', 'running');
          store.updateRun(runId, { currentPhase: 'conclusion' });

          const refreshedNodeCards = store.listCards(runId).filter((c) => c.nodeId === nodeId);
          const verifiedCardIds = refreshedNodeCards
            .filter((c) => verifySealedCardOnDisk(projectRoot, c).verified)
            .map((c) => c.cardId);

          const activeCards = refreshedNodeCards.filter((c) => c.status !== 'interrupted');
          const allCardsErrored =
            activeCards.length > 0 && activeCards.every((c) => c.status === 'error');
          if (allCardsErrored) {
            const firstErr =
              activeCards.find((c) => c.errorReason)?.errorReason ?? '节点所有调查卡片均执行失败';
            return makeFailOutcome(firstErr);
          }

          if (verifiedCardIds.length > 0) {
            hadNewArtifacts = true;
            persistState('synthesizing', 'running', {
              coveredByCardIds: verifiedCardIds,
              coverageStatus: 'verified',
              summaryExcerpt:
                refreshedNodeCards.find((c) => c.status === 'completed')?.summaryExcerpt ??
                node.summaryExcerpt,
              errorReason: refreshedNodeCards.find((c) => c.status === 'error')?.errorReason,
              retryState: undefined,
            });
            break;
          }

          if (followupRound < liveLimits.maxFollowups && !ctx.isSettleAfterCurrentRound()) {
            const fuCardId = `card-fu-${nodeId.slice(-6)}-r${followupRound + 1}-${randomUUID().slice(0, 4)}`;
            store.upsertCard(
              {
                cardId: fuCardId,
                runId,
                nodeId,
                sisterId: `followup-${followupRound + 1}`,
                sisterPersona: `跟进补查专员（${node.title.slice(0, 16)}）`,
                question: `补齐未覆盖证据缺口（第 ${followupRound + 1} 轮跟进）：${node.question}`,
                status: 'pending',
                updatedAtMs: Date.now(),
              },
              store.listCards(runId).length,
            );
            const curRun = store.getRunSummary(runId)!;
            store.updateRun(runId, { dualLoopRound: curRun.dualLoopRound + 1 });
            continue;
          }
          break;
        }
      } else {
        const catchup = await runAdvancedNodePendingRecoveryCatchup({
          projectRoot,
          runId,
          nodeId,
          startState,
          store,
          shouldHalt,
          isBudgetInterruptedCard,
          isCardRetryActive: ctx.isCardRetryActive,
          runBatch: runNodeSisterBatch,
          persistState,
          currentNodeSummaryExcerpt: node.summaryExcerpt,
        });
        if (catchup.kind === 'budget_exhausted')
          return makeOutcome({ budgetExhausted: true, hadStateTransition: true });
        if (catchup.kind === 'halted') return makeOutcome({ halted: true });
        if (catchup.kind === 'failed') return makeFailOutcome(catchup.error);
        if (catchup.hadNewArtifacts) hadNewArtifacts = true;
      }

      // ── STATES 5 & 6: CRITIQUING <-> DISPOSING (Red-Team Loop, controlled by maxRevisions 0..8) ──
      if (!skipCritique) {
        const latestNodeCards = store
          .listCards(runId)
          .filter((c) => c.nodeId === nodeId && c.status === 'completed');

        if (latestNodeCards.length > 0) {
          const supplementedIds = new Set<string>(
            (store.getRunConfig(runId) as ExtendedDagRunConfig | undefined)
              ?.supplementedContradictionIds ?? [],
          );

          for (let revRound = 0; revRound <= limits.maxRevisions; revRound += 1) {
            if (shouldHalt()) {
              return makeOutcome({ halted: true });
            }
            const liveLimits = store.getRunLimits(runId);
            persistState('critiquing', 'running');
            store.updateRun(runId, { currentPhase: 'red_team' });

            // Real `docVerify` spot-check on recorded sources
            const currentSources = store.listSources(runId);
            const existingContradictions = store.listContradictions(runId);
            for (const src of currentSources) {
              const recheck = docVerify(projectRoot, src.docId, src.quoteExcerpt, src.claimedPage);
              if (recheck.status === 'not_found' || recheck.status === 'elsewhere') {
                const cid = `contra-verify-${src.citationId}`;
                if (!existingContradictions.some((c) => c.contradictionId === cid)) {
                  const verifyContra = store.upsertContradiction({
                    contradictionId: cid,
                    runId,
                    nodeId,
                    category: 'fact_error',
                    severity: recheck.status === 'not_found' ? 'high' : 'medium',
                    title:
                      recheck.status === 'not_found'
                        ? `引文失真预警：《${src.docTitle}》未检出声称段落`
                        : `页码偏移修正：《${src.docTitle}》引文实位于物理 p.${recheck.verifiedPhysicalPage}`,
                    claimA: {
                      text: `卡片声称在 p.${src.claimedPage ?? '?'} 摘录：「${src.quoteExcerpt}」`,
                      sourceRef: src.docId,
                    },
                    claimB: {
                      text:
                        recheck.status === 'elsewhere'
                          ? `doc_verify 实测位于物理 p.${recheck.verifiedPhysicalPage} / 印刷 p.${recheck.verifiedPrintedPage ?? '?'}`
                          : 'doc_verify 全文扫描未命中该引文，须防幻觉误引',
                      sourceRef: `doc_verify:${recheck.status}`,
                    },
                    recommendedDisposition: 'accept_and_revise',
                  });
                  emitDeepInquiryEvent({
                    projectPath: projectRoot,
                    runId,
                    nodeId,
                    kind: 'contradiction-found',
                    deltaText: verifyContra.title,
                  });
                }
              }
            }

            const refreshedCompletedCards = store
              .listCards(runId)
              .filter((c) => c.nodeId === nodeId && c.status === 'completed');
            const cardDigests = refreshedCompletedCards
              .map((c) => {
                const onDisk = verifySealedCardOnDisk(projectRoot, c);
                return `### ${c.sisterPersona} (${c.cardId})\n${(onDisk.markdown ?? c.summaryExcerpt ?? '').slice(0, 1400)}`;
              })
              .join('\n\n');

            const redSystem = [
              '你是独立红队审计官（Red-Team Critic），专门审查文学与世界观推演中的内在张力与潜在穿帮。',
              formation.redTeamDirective,
              '请严格采用【矛盾四分法】输出 JSON：{"contradictions":[{"category":"fact_error|dramatic_tension|subjective_cognition|poetic_ambiguity","severity":"high|medium|low","title":"标题","claimA":{"text":"命题A","sourceRef":"来源"},"claimB":{"text":"命题B","sourceRef":"来源"},"nwmDomainHint":"public_canon|character_belief|unspoken_subtext|author_hidden_truth","recommendedDisposition":"accept_and_revise|supplement_card|preserve_tension|partition_cognition|concede_ambiguity|escalate_to_author","touchesLockedCanon":false,"lockedFieldKeys":[]}]}。',
              '若发现本节点推演颠覆原始根前提，可附加 "reframedQuestion":{"summary":"原因","proposedQuestion":"新问题"}。',
            ].join('\n');

            const roundRulesSummary = compileDialogueAndInquiryRulesSummary(projectRoot, {
              episodeId: currentConfig.asOfEpisodeId,
            });
            const priorNodeContras = store
              .listContradictions(runId)
              .filter((c) => c.nodeId === nodeId);
            const priorDigest =
              revRound > 0 && priorNodeContras.length > 0
                ? [
                    '上一轮已识别的矛盾与待核查条目（已由补查证据消解的争议请勿重复输出）：',
                    ...priorNodeContras.map(
                      (c) =>
                        `- [${c.contradictionId}] ${c.title}（原处置：${c.authorRuling?.disposition ?? c.recommendedDisposition}）`,
                    ),
                  ].join('\n')
                : '';

            const liveRedInstructions = formatUserInstructionsBlock(resolveLiveInstructions());
            const redUserPrompt = [
              `节点议题（L${realDepth}）：${node.title} — ${node.question}`,
              ...(liveRedInstructions ? [liveRedInstructions] : []),
              ...(formatLockedCanonBlock(lockedFieldKeys)
                ? [formatLockedCanonBlock(lockedFieldKeys)]
                : []),
              ...(roundRulesSummary ? [roundRulesSummary] : []),
              ...(priorDigest ? [priorDigest] : []),
              `本节点调查员定稿摘要：\n${cardDigests}`,
            ].join('\n\n');

            const redResult = await completeWithStrictSchema({
              stage: `node-critique:${nodeId}:r${revRound}`,
              schema: redTeamCritiqueOutputSchema,
              driver,
              projectPath: projectRoot,
              runId,
              role: 'review',
              roleModels: currentConfig.roleModels,
              systemPrompt: redSystem,
              userPrompt: redUserPrompt,
              maxOutputTokens: 8192,
              requestedLeaseOutputTokens: 1400,
              leaseCategory: 'red_team',
              traceContext: { runId, nodeId },
              leaseTracker,
              store,
              signal: abortSignal,
              retryTargetId: nodeId,
              onRetry: makeNodeRetryHandler(nodeId),
              textRepetitionGuard: nodeRepetitionGuard,
            });

            if (shouldHalt()) {
              return makeOutcome({ halted: true });
            }

            if (redResult.data.reframedQuestion && !node.canonicalRuling) {
              return suspendThisBranch({
                kind: 'reframe',
                summary: redResult.data.reframedQuestion.summary,
                candidateImpact: redResult.data.reframedQuestion.proposedQuestion,
              });
            }

            let touchedLockedCanonFields: string[] = [];
            for (const [idx, raw] of redResult.data.contradictions.entries()) {
              const category: ContradictionCategory = raw.category;
              const recommendedDisposition: ContradictionDisposition =
                raw.recommendedDisposition ?? defaultDispositionForCategory(category, raw.severity);
              const cid = `contra-${nodeId.slice(-6)}-r${revRound}-${idx + 1}`;
              const existingMatch = store
                .listContradictions(runId)
                .find((e) => e.contradictionId === cid);
              if (!existingMatch?.authorRuling) {
                const saved = store.upsertContradiction({
                  contradictionId: cid,
                  runId,
                  nodeId,
                  category,
                  severity: raw.severity,
                  title: raw.title,
                  claimA: {
                    text: raw.claimA.text,
                    ...(raw.claimA.sourceRef ? { sourceRef: raw.claimA.sourceRef } : {}),
                  },
                  claimB: {
                    text: raw.claimB.text,
                    ...(raw.claimB.sourceRef ? { sourceRef: raw.claimB.sourceRef } : {}),
                  },
                  ...(raw.nwmDomainHint ? { nwmDomainHint: raw.nwmDomainHint } : {}),
                  recommendedDisposition,
                });
                emitDeepInquiryEvent({
                  projectPath: projectRoot,
                  runId,
                  nodeId,
                  kind: 'contradiction-found',
                  deltaText: saved.title,
                });
              }
              const matchedKeys = (raw.lockedFieldKeys ?? []).filter((k) => lockedFieldKeys.has(k));
              if (raw.touchesLockedCanon || matchedKeys.length > 0) {
                touchedLockedCanonFields = dedupeStrings([
                  ...touchedLockedCanonFields,
                  ...(matchedKeys.length > 0
                    ? matchedKeys
                    : (raw.lockedFieldKeys ?? ['locked_canon'])),
                ]);
              }
            }

            const nodeContras = store.listContradictions(runId).filter((c) => c.nodeId === nodeId);
            projectRedTeamRoundMarkdown({
              summary: store.getRunSummary(runId)!,
              round: store.getRunSummary(runId)!.dualLoopRound + 1,
              contradictions: store.listContradictions(runId),
              sources: store.listSources(runId),
            });

            // ── STATE 6: DISPOSING ──
            persistState('disposing', 'running');
            store.updateRun(runId, { currentPhase: 'dispose' });

            const highUnresolvedContras = nodeContras.filter(
              (c) => !c.authorRuling && c.severity === 'high',
            );
            // Spawn revision cards for ALL un-supplemented `supplement_card` items (NO `.slice(0, 2)` cap!)
            const supplementTargets = nodeContras.filter((c) => {
              const disp = c.authorRuling?.disposition ?? c.recommendedDisposition;
              return disp === 'supplement_card' && !supplementedIds.has(c.contradictionId);
            });
            const willRunRevisionCards =
              supplementTargets.length > 0 &&
              revRound < liveLimits.maxRevisions &&
              !ctx.isSettleAfterCurrentRound();
            const unresolvedEscalations = nodeContras.filter(
              (c) => !c.authorRuling && c.recommendedDisposition === 'escalate_to_author',
            );
            const willSuspendImmediately = shouldDowngradeContradictionCriticalToDigest({
              touchedLockedCanonCount: touchedLockedCanonFields.length,
              hasCanonicalRuling: Boolean(node.canonicalRuling),
              unresolvedEscalationCount: unresolvedEscalations.length,
              willRunRevisionCards,
            });
            if (highUnresolvedContras.length > 0 || touchedLockedCanonFields.length > 0) {
              const criticalSummary =
                touchedLockedCanonFields.length > 0
                  ? `触及锁定设定域（${touchedLockedCanonFields.join('、')}）`
                  : highUnresolvedContras
                      .slice(0, 2)
                      .map((c) => c.title)
                      .join('；');
              void notifyLeaderInquiryEvent({
                projectRoot,
                store,
                sourceSessionId:
                  store.getRunSummary(runId)?.sourceSessionId ??
                  currentSummary.sourceSessionId ??
                  currentConfig.sourceSessionId,
                runId,
                eventKind: 'contradiction_critical',
                nodeId,
                revision: revRound,
                severity: 'critical',
                notifyMode: willSuspendImmediately ? 'digest_queue' : 'wake',
                title: `高危矛盾预警：${node.title}`,
                digest: `节点「${node.title}」检出高危冲突：${criticalSummary}`,
                userContent: [
                  `[系统里程碑：contradiction_critical · runId=${runId} · nodeId=${nodeId}]`,
                  `节点「${node.title}」（L${realDepth}）红队审校检出高危冲突或锁定设定触碰：${criticalSummary}`,
                  `如需立即纠偏或给出权威口径，可调用 \`deep_inquiry_decide\` 或 \`deep_inquiry_steer\`。`,
                ].join('\n'),
                logMeta: {
                  runId,
                  nodeId,
                  revRound,
                  highCount: highUnresolvedContras.length,
                  downgradedForPendingSuspend: willSuspendImmediately,
                },
              });
            }

            if (touchedLockedCanonFields.length > 0 && !node.canonicalRuling) {
              return suspendThisBranch({
                kind: 'locked_canon',
                summary: `红队审校发现节点「${node.title}」触及已锁定设定域（${touchedLockedCanonFields.join('、')}），请作者裁决是否解锁或保持原设定。`,
                lockedFieldKeys: touchedLockedCanonFields,
              });
            }

            if (willRunRevisionCards) {
              const nextRound = store.getRunSummary(runId)!.dualLoopRound + 1;
              const newRevCards = supplementTargets.map((contra, idx) => {
                supplementedIds.add(contra.contradictionId);
                const cardId = `card-redsupp-${nodeId.slice(-5)}-r${nextRound}-${idx + 1}`;
                return store.upsertCard(
                  {
                    cardId,
                    runId,
                    nodeId,
                    sisterId: `redteam-supplement-${idx + 1}`,
                    sisterPersona: '红队回流核查专员',
                    question: `回流补查：核实并消解争议「${contra.title}」：${contra.claimA.text} 与 ${contra.claimB.text}`,
                    status: 'pending',
                    updatedAtMs: Date.now(),
                  },
                  store.listCards(runId).length + idx,
                );
              });
              const latestCfg = store.getRunConfig(runId) as ExtendedDagRunConfig;
              store.updateRun(runId, {
                dualLoopRound: nextRound,
                config: {
                  ...latestCfg,
                  supplementedContradictionIds: [...supplementedIds],
                } as StoredInquiryRunConfig,
              });
              hadNewArtifacts = true;

              const revBatch = await runNodeSisterBatch(newRevCards, 'red_team');
              if (revBatch.budgetExhausted) {
                persistState('partial', 'blocked', {
                  summaryExcerpt: '红队回流补查触及动态租约软上限，已优雅暂停等待提额无损续跑',
                });
                return makeOutcome({ budgetExhausted: true, hadStateTransition: true });
              }
              if (shouldHalt() || revBatch.pausedMidFlight) {
                return makeOutcome({ halted: true });
              }
              continue;
            }

            // Non-blocking single-branch suspension for unresolved `escalate_to_author` contradictions!
            if (unresolvedEscalations.length > 0) {
              return suspendThisBranch({
                kind: 'contradiction',
                summary: `节点「${node.title}」存在 ${unresolvedEscalations.length} 项高敏叙事分歧待作者拍板：${unresolvedEscalations.map((c) => c.title).join('；')}`,
                options: unresolvedEscalations.slice(0, 4).map((c) => ({
                  optionId: c.contradictionId,
                  label: c.title,
                  summary: `${c.claimA.text} vs ${c.claimB.text}`,
                })),
              });
            }

            break;
          }
        }
      }

      // ── STATES 7 & 8: DIVERGING <-> FILLING_GAPS (Strict Separation: Gap in-node vs Possibility -> _reconcile) ──
      if (startState !== 'deciding' && node.canonicalRuling?.action !== 'intentionally_blank') {
        if (shouldHalt()) {
          return makeOutcome({ halted: true });
        }
        persistState('diverging', 'running');
        store.updateRun(runId, { currentPhase: 'divergence' });

        const completedNodeCards = store
          .listCards(runId)
          .filter((c) => c.nodeId === nodeId && c.status === 'completed');
        const cardSummariesText = completedNodeCards
          .map((c) => `- **${c.sisterPersona}**：${c.summaryExcerpt ?? c.question}`)
          .join('\n');

        const synthesisRulesSummary = compileDialogueAndInquiryRulesSummary(projectRoot, {
          episodeId: currentConfig.asOfEpisodeId,
        });
        const rejectedBlock = formatRejectedRedlineBlock(store, runId);
        const instructionsBlock = formatUserInstructionsBlock(resolveLiveInstructions());
        const lockedBlock = formatLockedCanonBlock(lockedFieldKeys);
        const liveLimits = store.getRunLimits(runId);

        const divSystem = [
          '你是深度创作路线参谋与分歧缺口审计官（divergence & gap analyzer）。',
          '请严格分离以下两类发现并输出合法 JSON：',
          '1. "gaps": 本节点内部遗漏但必须补齐的证据/细节（留在本节点 filling_gaps 补卡，绝不开新子节点）；',
          '2. "possibilities": 换前提/换视角/因果衍生的新下层子议题（送交跨层 _reconcile 去重与多父 Join，若无需再向下延伸可为空数组 []）；',
          '3. "options": 供作者权衡的叙事落地路线对比方案（可选）。',
          '输出结构：{"gaps":[{"title":"缺口标题","question":"本节点补查问题"}],"possibilities":[{"title":"下层分支标题","question":"下层递归核心问题","pathKey":"可选规范键","rebuttalToReason":"仅重开已拒否路径时必填","touchesLockedCanon":false,"lockedFieldKeys":[],"reframesRootQuestion":false}],"options":[{"title":"方案A","summary":"核心做法","pros":["优势1"],"cons":["代价1"],"affectedChaptersHint":"影响范围","recommended":true}]}。',
        ].join('\n');

        const divUserPrompt = [
          `当前节点（L${realDepth}/${liveLimits.maxDepth}）：${node.title}`,
          `节点核心问题：${node.question}`,
          `根问题：${currentSummary.rootQuestion}`,
          ...(instructionsBlock ? [instructionsBlock] : []),
          ...(rejectedBlock ? [rejectedBlock] : []),
          ...(lockedBlock ? [lockedBlock] : []),
          ...(synthesisRulesSummary ? [synthesisRulesSummary] : []),
          `本节点平行卡片结论：\n${cardSummariesText || '（暂无已完成卡片）'}`,
          ...(forceFinalize
            ? [
                '【收尾强制令】已接近节点或预算上限，请不再提出新的 possibilities（设为空数组 []），聚焦收束本节点结论与 options。',
              ]
            : []),
          ...(finalizationHint ? [finalizationHint] : []),
        ].join('\n\n');

        const divResult = await completeWithStrictSchema({
          stage: `node-diverge:${nodeId}`,
          schema: divergenceAndGapsOutputSchema,
          driver,
          projectPath: projectRoot,
          runId,
          role: 'synthesis',
          roleModels: currentConfig.roleModels,
          systemPrompt: divSystem,
          userPrompt: divUserPrompt,
          maxOutputTokens: 6144,
          requestedLeaseOutputTokens: 1400,
          leaseCategory: 'leader',
          traceContext: { runId, nodeId },
          leaseTracker,
          store,
          signal: abortSignal,
          retryTargetId: nodeId,
          onRetry: makeNodeRetryHandler(nodeId),
          textRepetitionGuard: nodeRepetitionGuard,
        });

        if (shouldHalt()) {
          return makeOutcome({ halted: true });
        }

        if (divResult.data.reframedQuestion && !node.canonicalRuling) {
          return suspendThisBranch({
            kind: 'reframe',
            summary: divResult.data.reframedQuestion.summary,
            candidateImpact: divResult.data.reframedQuestion.proposedQuestion,
          });
        }

        // Persist narrative options if returned (compatible with producerV2 & UI)
        if (Array.isArray(divResult.data.options) && divResult.data.options.length > 0) {
          const existingOpts = currentConfig.recomputeDownstream
            ? []
            : store.listDivergenceOptions(runId);
          const mappedOpts: InquiryDivergenceOptionView[] = divResult.data.options.map(
            (o, idx) => ({
              optionId: `opt-${nodeId.slice(-6)}-${idx + 1}`,
              title: o.title,
              summary: o.summary,
              pros: o.pros,
              cons: o.cons,
              ...(o.affectedChaptersHint ? { affectedChaptersHint: o.affectedChaptersHint } : {}),
              ...(o.recommended || (existingOpts.length === 0 && idx === 0)
                ? { recommended: true }
                : {}),
            }),
          );
          const mergedOpts = [...existingOpts];
          for (const opt of mappedOpts) {
            const existsIdx = mergedOpts.findIndex(
              (e) => e.optionId === opt.optionId || e.title === opt.title,
            );
            if (existsIdx >= 0) mergedOpts[existsIdx] = opt;
            else mergedOpts.push(opt);
          }
          store.replaceDivergenceOptions(runId, mergedOpts);
          hadNewArtifacts = true;
        }

        // STRICT SEPARATION — `gaps` stay INSIDE THIS NODE (`filling_gaps`), NEVER open child nodes!
        if (divResult.data.gaps.length > 0) {
          const gapItems = divResult.data.gaps.slice(0, liveLimits.cardsPerNode);
          for (const gap of gapItems) {
            store.upsertInquiryPath({
              runId,
              pathKey: normalizeInquiryPathKey(`gap-${nodeId}-${gap.title}`),
              topic: gap.title,
              kind: 'gap',
              status: 'active',
              nodeId,
            });
          }
          if (liveLimits.maxFollowups > 0 && !ctx.isSettleAfterCurrentRound()) {
            persistState('filling_gaps', 'running');
            const gapCards = gapItems.map((gap, idx) =>
              store.upsertCard(
                {
                  cardId: `card-gap-${nodeId.slice(-5)}-${idx + 1}-${randomUUID().slice(0, 4)}`,
                  runId,
                  nodeId,
                  sisterId: gap.sisterId || `gap-filler-${idx + 1}`,
                  sisterPersona: gap.sisterPersona || `缺口补全专员（${gap.title.slice(0, 14)}）`,
                  question: gap.question,
                  status: 'pending',
                  updatedAtMs: Date.now(),
                },
                store.listCards(runId).length + idx,
              ),
            );
            hadNewArtifacts = true;
            const gapBatch = await runNodeSisterBatch(gapCards, 'followup');
            if (gapBatch.budgetExhausted) {
              persistState('partial', 'blocked', {
                summaryExcerpt: '节点缺口补全触及动态租约软上限，已优雅暂停等待提额无损续跑',
              });
              return makeOutcome({ budgetExhausted: true, hadStateTransition: true });
            }
            if (shouldHalt() || gapBatch.pausedMidFlight) {
              return makeOutcome({ halted: true });
            }
            for (const gap of gapItems) {
              store.upsertInquiryPath({
                runId,
                pathKey: normalizeInquiryPathKey(`gap-${nodeId}-${gap.title}`),
                topic: gap.title,
                kind: 'gap',
                status: 'approved',
                nodeId,
              });
            }
          }
        }

        // Collect `possibilities` for wave-level `_reconcile` (multi-parent Join + dedup + soft limits).
        // When `forceFinalize` is active, never silently drop proposed possibilities: park them in
        // `inquiry_paths(status='deferred', reason='limit_reached:nodes...')` so raising limits promotes them cleanly.
        if (divResult.data.possibilities.length > 0) {
          if (forceFinalize) {
            const existingPathMap = new Map(
              store.listInquiryPaths(runId).map((p) => [p.pathKey, p]),
            );
            for (const poss of divResult.data.possibilities) {
              const pKey = normalizeInquiryPathKey(poss.pathKey || poss.title);
              const existingPath = existingPathMap.get(pKey);
              if (
                existingPath &&
                (existingPath.status === 'approved' ||
                  existingPath.status === 'rejected_with_reason' ||
                  existingPath.status === 'intentionally_blank')
              ) {
                continue;
              }
              store.upsertInquiryPath({
                runId,
                pathKey: pKey,
                topic: poss.title,
                kind: 'possibility',
                status: 'deferred',
                reason: `limit_reached:nodes|parents=${nodeId}|q=${poss.question.slice(0, 220)}`,
              });
              forceFinalizedDeferred = true;
            }
          } else {
            const latestInstructionsForChildren = resolveLiveInstructions();
            for (const poss of divResult.data.possibilities) {
              proposedPossibilities.push({
                parentNodeId: nodeId,
                parentDepth: realDepth,
                parentUserInstructions: latestInstructionsForChildren,
                title: poss.title,
                question: poss.question,
                ...(poss.pathKey ? { pathKey: poss.pathKey } : {}),
                ...(poss.rebuttalToReason ? { rebuttalToReason: poss.rebuttalToReason } : {}),
                ...(poss.anchorRef ? { anchorRef: poss.anchorRef } : {}),
                ...(poss.summary ? { summary: poss.summary } : {}),
                ...(poss.touchesLockedCanon !== undefined
                  ? { touchesLockedCanon: poss.touchesLockedCanon }
                  : {}),
                ...(poss.lockedFieldKeys ? { lockedFieldKeys: poss.lockedFieldKeys } : {}),
                ...(poss.reframesRootQuestion !== undefined
                  ? { reframesRootQuestion: poss.reframesRootQuestion }
                  : {}),
                ...(poss.dissolutionReason ? { dissolutionReason: poss.dissolutionReason } : {}),
              });
            }
          }
        }
      }

      // ── STATE 9: DECIDING -> COMPLETED ──
      persistState('deciding', 'running');
      const finalNodeCards = store
        .listCards(runId)
        .filter((c) => c.nodeId === nodeId && c.status === 'completed');
      const verifiedIds = finalNodeCards
        .filter((c) => verifySealedCardOnDisk(projectRoot, c).verified)
        .map((c) => c.cardId);

      persistState('completed', 'completed', {
        coveredByCardIds:
          verifiedIds.length > 0 ? verifiedIds : finalNodeCards.map((c) => c.cardId),
        coverageStatus: 'verified',
        summaryExcerpt:
          finalNodeCards[0]?.summaryExcerpt ??
          node.summaryExcerpt ??
          `已完成 L${realDepth} 节点「${node.title}」闭环推演`,
        errorReason: undefined,
        retryState: undefined,
      });

      const nodePathKey = node.pathKey || normalizeInquiryPathKey(node.title);
      if (node.canonicalRuling?.action !== 'intentionally_blank') {
        store.upsertInquiryPath({
          runId,
          pathKey: nodePathKey,
          topic: node.title,
          kind: node.nodeKind === 'gap' ? 'gap' : 'possibility',
          status: 'approved',
          nodeId,
        });
      }

      const completedSummaryExcerpt =
        finalNodeCards[0]?.summaryExcerpt ??
        node.summaryExcerpt ??
        `已完成 L${realDepth} 节点「${node.title}」闭环推演`;
      const hasRemainingDagWork =
        proposedPossibilities.length > 0 ||
        store
          .listNodes(runId)
          .some((other) => other.nodeId !== nodeId && other.status !== 'completed');
      // Only push intermediate `node_completed_digest` when more DAG work remains;
      // for the final terminal node, `run_completed` immediately carries the full summary (zero double-notify spam).
      if (hasRemainingDagWork) {
        void notifyLeaderInquiryEvent({
          projectRoot,
          store,
          sourceSessionId:
            store.getRunSummary(runId)?.sourceSessionId ??
            currentSummary.sourceSessionId ??
            currentConfig.sourceSessionId,
          runId,
          eventKind: 'node_completed_digest',
          nodeId,
          revision: store.getRunSummary(runId)?.dualLoopRound ?? 0,
          severity: 'info',
          title: `节点完成：${node.title}`,
          digest: `L${realDepth} 节点「${node.title}」已完成（${verifiedIds.length}/${finalNodeCards.length} 封存卡）：${completedSummaryExcerpt.slice(0, 90)}`,
          notifyMode: 'digest_queue',
          userContent: [
            `[系统里程碑：node_completed_digest · runId=${runId} · nodeId=${nodeId}]`,
            `L${realDepth} 节点「${node.title}」已完成闭环推演：${completedSummaryExcerpt.slice(0, 180)}`,
          ].join('\n'),
          logMeta: { runId, nodeId, realDepth },
        });
      }

      return makeOutcome({
        completed: true,
        proposedPossibilities,
        hadStateTransition: true,
        ...(forceFinalizedDeferred ? { forceFinalizedDeferred: true } : {}),
      });
    } catch (err) {
      if (err instanceof InquiryBudgetExhaustedError) {
        persistState('partial', 'blocked', {
          summaryExcerpt: `触及软预算上限，已优雅暂停等待提额续跑：${err.message}`,
        });
        return makeOutcome({ budgetExhausted: true, hadStateTransition: true });
      }
      if (shouldHalt()) {
        return makeOutcome({ halted: true });
      }
      const message =
        err instanceof InquirySchemaValidationError
          ? err.message
          : err instanceof Error
            ? err.message
            : String(err);
      return makeFailOutcome(message);
    }
  };

  // ── OUTER RECURSIVE FRONTIER QUEUE LOOP ──
  let budgetExhausted = false;
  let hitSoftLimit = false;
  let stallTriggered = false;

  while (true) {
    const haltBeforeWave = shouldHalt();
    if (haltBeforeWave) {
      applyHaltState(haltBeforeWave);
      return;
    }

    // Hot-read limits, user instructions, and locked fields on EVERY wave!
    summary = store.getRunSummary(runId)!;
    config = store.getRunConfig(runId) as ExtendedDagRunConfig;
    const limits = store.getRunLimits(runId);
    const runUserInstructions = store.getRunUserInstructions(runId);
    const lockedFieldKeys = readLockedProjectFieldKeys(projectRoot);

    const allNodes = store.listNodes(runId);
    const topicNodes = allNodes.filter(isTopicNode);
    const completedTopicCount = topicNodes.filter(isNodeCompleted).length;

    const reserveVerdict = pathologyGuards.finalizationReserve.observe({
      usedSteps: completedTopicCount,
      maxSteps: limits.maxNodes,
      usedTokens: summary.tokensSettled,
      maxTokens:
        !summary.unlimitedCeiling && summary.softCeilingTokens && summary.softCeilingTokens > 0
          ? summary.softCeilingTokens
          : undefined,
    });
    const forceFinalize = reserveVerdict.shouldForceFinalize;
    const finalizationHint = reserveVerdict.instruction;

    const nodesById = new Map(allNodes.map((n) => [n.nodeId, n]));
    const isNodeRunnable = (n: InquiryNodeView): boolean => {
      if (!isTopicNode(n)) return false;
      const state =
        n.lifecycleState ??
        (n.status === 'completed'
          ? 'completed'
          : n.status === 'error'
            ? 'failed'
            : n.status === 'blocked'
              ? 'awaiting_author'
              : 'planning');
      if (TERMINAL_OR_WAITING_LIFECYCLES.has(state)) return false;
      if (n.status === 'error') return false;
      const d = n.realDepth ?? n.depth ?? 0;
      if (d > limits.maxDepth) return false;
      // Multi-Parent Join barrier: wait for ALL non-cancelled parent nodes to complete!
      const parents = n.parentNodeIds ?? [];
      if (parents.length > 0) {
        let completedParents = 0;
        for (const pid of parents) {
          const p = nodesById.get(pid);
          if (!p) continue;
          const pState = p.lifecycleState ?? (p.status === 'completed' ? 'completed' : 'planning');
          if (pState === 'cancelled') continue;
          if (pState !== 'completed') return false;
          completedParents += 1;
        }
        if (completedParents === 0) return false;
      }
      // Single-branch suspension blocker check
      for (const bid of n.blockedByNodeIds ?? []) {
        const blocker = nodesById.get(bid);
        if (
          blocker &&
          (blocker.lifecycleState === 'awaiting_author' || blocker.status === 'blocked')
        ) {
          return false;
        }
      }
      return true;
    };

    const runnable = allNodes
      .filter(isNodeRunnable)
      .sort(
        (a, b) =>
          (a.realDepth ?? a.depth) - (b.realDepth ?? b.depth) || a.updatedAtMs - b.updatedAtMs,
      );

    if (runnable.length === 0) {
      // Never promote deferred paths while `forceFinalize` is active (honor finalization reserve until limits/budget are raised).
      if (!forceFinalize) {
        // Check if previously limit-deferred paths can now be promoted (e.g. limits/budget were hot-raised mid-run!)
        const promoted = promoteDeferredPathsAfterLimitIncrease({
          store,
          runId,
          limits,
          projectLockedFieldKeys: lockedFieldKeys,
        });
        if (promoted.length > 0) {
          emitDeepInquiryEvent({ projectPath: projectRoot, runId, kind: 'node-updated' });
          emitDeepInquiryEvent({ projectPath: projectRoot, runId, kind: 'gap-tree-updated' });
          continue;
        }
      }
      break;
    }

    const wave = runnable.slice(0, limits.parallelNodes);
    const waveOutcomes = await Promise.all(
      wave.map((node) =>
        executeSingleDagNode(
          node,
          limits,
          runUserInstructions,
          lockedFieldKeys,
          finalizationHint,
          forceFinalize,
        ),
      ),
    );

    if (waveOutcomes.some((o) => o.budgetExhausted)) {
      budgetExhausted = true;
    }

    if (waveOutcomes.some((o) => o.forceFinalizedDeferred)) {
      hitSoftLimit = true;
    }

    if (waveOutcomes.some((o) => o.halted) || shouldHalt()) {
      applyHaltState(shouldHalt() ?? 'pause');
      return;
    }

    // ── Wave-Level Cross-Level `_reconcile` (Multi-Parent Join + Rejection Guard + Soft Limits) ──
    const allWaveProposals = waveOutcomes.flatMap((o) => o.proposedPossibilities);
    if (allWaveProposals.length > 0 && !budgetExhausted) {
      const freshLimits = store.getRunLimits(runId);
      const reconcileResult = reconcileProposedPossibilities({
        store,
        runId,
        proposals: allWaveProposals,
        limits: freshLimits,
        projectLockedFieldKeys: lockedFieldKeys,
      });
      if (reconcileResult.hitSoftLimit) hitSoftLimit = true;
      if (reconcileResult.suspendedForAuthorNodes.length > 0) {
        for (const suspNode of reconcileResult.suspendedForAuthorNodes) {
          emitDeepInquiryEvent({
            projectPath: projectRoot,
            runId,
            nodeId: suspNode.nodeId,
            kind: 'branch-awaiting-author',
            promptSummary: suspNode.pendingAuthorPrompt?.summary,
            deltaText: suspNode.pendingAuthorPrompt?.summary,
          });
        }
        void notifyBatchAwaitingAuthor(reconcileResult.suspendedForAuthorNodes, {
          runParked: false,
        });
      }
      if (
        reconcileResult.createdNodes.length > 0 ||
        reconcileResult.mergedJoinNodes.length > 0 ||
        reconcileResult.deferredByLimits.length > 0
      ) {
        emitDeepInquiryEvent({ projectPath: projectRoot, runId, kind: 'node-updated' });
      }
    }
    emitDeepInquiryEvent({ projectPath: projectRoot, runId, kind: 'gap-tree-updated' });
    const progressVerdict = pathologyGuards.noProgress.recordRound({
      hasNewArtifacts: waveOutcomes.some((o) => o.hadNewArtifacts),
      hasNewToolOutcome: allWaveProposals.length > 0,
      hasStateTransition: waveOutcomes.some((o) => o.hadStateTransition),
      stateFingerprint: computeLoopStateFingerprint(store, runId),
    });
    if (progressVerdict.status === 'stalled') {
      stallTriggered = true;
      break;
    }
    if (budgetExhausted) break;
  }

  // ── POST-FRONTIER CONVERGENCE ──
  let haltBeforeConvergence = shouldHalt();
  if (!haltBeforeConvergence && ctx.drainCardRetryTasks) {
    await ctx.drainCardRetryTasks();
    haltBeforeConvergence = shouldHalt();
  }
  if (haltBeforeConvergence) {
    applyHaltState(haltBeforeConvergence);
    return;
  }
  const finalNodes = store.listNodes(runId).filter(isTopicNode);
  const awaitingNodes = finalNodes.filter((n) => n.lifecycleState === 'awaiting_author');
  const failedNodes = finalNodes.filter(
    (n) => n.lifecycleState === 'failed' || n.status === 'error',
  );
  const partialNodes = finalNodes.filter((n) => n.lifecycleState === 'partial');
  const completedNodes = finalNodes.filter(isNodeCompleted);
  const unexecutedNodes = finalNodes.filter(
    (n) =>
      !isNodeCompleted(n) &&
      n.lifecycleState !== 'cancelled' &&
      n.lifecycleState !== 'awaiting_author',
  );
  const deferredLimitPaths = store
    .listInquiryPaths(runId, { status: 'deferred' })
    .filter((p) => p.reason?.startsWith('limit_reached'));

  // Case 1: Honest total failure when zero nodes completed, no branches are awaiting author, and not a budget-exhausted partial stop
  if (!completedNodes.length && !awaitingNodes.length && failedNodes.length > 0 && !budgetExhausted)
    throw new Error(failedNodes[0]?.errorReason || '所有推演节点均执行失败');

  // Case 2: Non-blocking sibling branches finished; only author-gated branch(es) remain -> park at `awaiting-author`
  if (awaitingNodes.length > 0) {
    store.updateRun(runId, {
      status: 'awaiting-author',
      activeSistersCount: 0,
      pendingAuthorDecisionCount: awaitingNodes.length,
    });
    ctx.releaseActiveController();
    emitDeepInquiryEvent({ projectPath: projectRoot, runId, kind: 'run-updated' });
    emitDeepInquiryEvent({ projectPath: projectRoot, runId, kind: 'gap-tree-updated' });
    await notifyBatchAwaitingAuthor(awaitingNodes, {
      runParked: true,
      awaitingNodes,
      completedCount: completedNodes.length,
    });
    return;
  }

  // Case 3: Converge to Dual-Style Report + `producerV2` Apply Candidates (`completed` or `partial`)
  summary = store.getRunSummary(runId)!;
  config = store.getRunConfig(runId) as ExtendedDagRunConfig;
  const completedCards = store.listCards(runId).filter((c) => c.status === 'completed');
  const finalContradictions = store.listContradictions(runId);
  const divergenceOptions = store.listDivergenceOptions(runId);
  const isPartialRun =
    budgetExhausted ||
    hitSoftLimit ||
    stallTriggered ||
    deferredLimitPaths.length > 0 ||
    failedNodes.length > 0 ||
    partialNodes.length > 0 ||
    unexecutedNodes.length > 0;
  store.updateRun(runId, { currentPhase: 'report' });
  const cardsFullTexts = completedCards.map((c) => {
    const disk = verifySealedCardOnDisk(projectRoot, c);
    return disk.markdown ?? `### ${c.sisterPersona}\n${c.summaryExcerpt ?? ''}`;
  });
  const disposSummary = finalContradictions
    .map((c) => {
      const disp = c.authorRuling?.disposition ?? c.recommendedDisposition;
      return `- [${c.category} -> ${disp}] ${c.title}：${c.claimA.text} vs ${c.claimB.text}${c.authorRuling?.note ? `（作者指示：${c.authorRuling.note}）` : ''}`;
    })
    .join('\n');
  const gapTreeSnapshot = store.buildLivingGapTreeSnapshot(runId);
  const reportSystem = [
    '你是首席故事圣经主笔（Story Bible Synthesizer）。',
    '请将多层递归推演的各深度节点定稿与红队矛盾分流结论融汇为一篇结构清晰、文学质感浓郁、可直接用于长篇小说创作的《故事圣经与创作推演报告》（Markdown）。',
    '要求：1. 明确核心法则与代价/人物心理潜台词；2. 对 fact_error / accept_and_revise 完成修正；3. 保留 dramatic_tension、subjective_cognition、poetic_ambiguity 的文学张力；4. 给出至少 3 个可直接写入近几章的具体场景钩子。',
  ].join('\n');
  const reportRulesSummary = compileDialogueAndInquiryRulesSummary(projectRoot, {
    episodeId: config.asOfEpisodeId,
  });
  const allUserInstructions = resolveLiveNodeInstructions(store, runId);
  let narrativeDraft = '';
  if (!budgetExhausted) {
    const isAcp = isInquiryRoleAntigravityAcp('synthesis', config.roleModels, false, projectRoot);
    let reportHalted = false;
    let reportBudgetHit = false;
    const synthRes = await pg.synthesizeFinalReportWithMapReduce({
      rootQuestion: summary.rootQuestion,
      userInstructionsBlock: allUserInstructions.length
        ? formatUserInstructionsBlock(allUserInstructions)
        : undefined,
      gapTreeMarkdown: gapTreeSnapshot?.compactMarkdown,
      rulesSummary: reportRulesSummary || undefined,
      disposSummary: disposSummary || undefined,
      cardsFullTexts,
      reportSystem,
      directMaxBytes: isAcp ? pg.DI_REPORT_DIRECT_MAX_BYTES : pg.DI_NON_ACP_REPORT_DIRECT_MAX_BYTES,
      batchMaxBytes: isAcp ? pg.DI_REPORT_BATCH_MAX_BYTES : pg.DI_NON_ACP_REPORT_BATCH_MAX_BYTES,
      maxCallBytes: isAcp
        ? pg.DI_READING_MAX_BYTES
        : pg.DI_NON_ACP_REPORT_DIRECT_MAX_BYTES + 40_000,
      invokeModel: async ({ systemPrompt, userPrompt, maxOutputTokens, idempotencySuffix }) => {
        if (shouldHalt()) {
          reportHalted = true;
          return null;
        }
        const repLease = leaseTracker.reserve({
          category: 'leader',
          estimatedInputTokens: estimateTextTokens(`${systemPrompt}\n${userPrompt}`),
          requestedMaxOutputTokens: Math.min(2800, maxOutputTokens),
        });
        if (!repLease.ok) {
          reportBudgetHit = true;
          return null;
        }
        try {
          const repRes = await driver.complete({
            projectPath: projectRoot,
            role: 'synthesis',
            roleModels: config.roleModels,
            systemPrompt,
            userPrompt,
            maxOutputTokens,
            signal: abortSignal,
            leaseCategory: 'leader',
            traceContext: { runId, idempotencyKey: `${runId}:${idempotencySuffix}` },
          });
          const snap = leaseTracker.settle(repLease.leaseId, repRes.totalTokens, 'leader');
          store.updateRun(runId, {
            tokensSettled: snap.settledTokens,
            leaseHealth: snap.leaseHealth,
          });
          return repRes.text;
        } catch (err) {
          leaseTracker.releaseWithoutCharge(repLease.leaseId);
          if (shouldHalt()) {
            reportHalted = true;
            return null;
          }
          throw err;
        }
      },
    });
    if (reportHalted || shouldHalt()) {
      applyHaltState(shouldHalt() ?? 'stop');
      return;
    }
    if (reportBudgetHit) budgetExhausted = true;
    narrativeDraft = synthRes.text;
  }
  if (shouldHalt()) {
    applyHaltState(shouldHalt()!);
    return;
  }

  if (!narrativeDraft) {
    narrativeDraft = [
      `# 故事圣经与推演阶段报告：${summary.title}`,
      '',
      `> **核心议题**：${summary.rootQuestion}`,
      ...(isPartialRun || budgetExhausted
        ? [
            `> **阶段收束状态（partial）**：已达到软上限或延迟队列仍有 ${deferredLimitPaths.length} 个候选分支；上调 \`maxDepth\`/\`maxNodes\` 或预算后可无损续跑（已封存卡片自动跳过）。`,
          ]
        : []),
      '',
      ...completedCards.map((c) => `## ${c.sisterPersona}\n${c.summaryExcerpt ?? c.question}`),
    ].join('\n\n');
  }

  summary = store.getRunSummary(runId)!;
  const activeCfg = store.getRunConfig(runId);
  const applyPlanCandidates = buildInquiryApplyPlanCandidates({
    summary,
    cards: store.listCards(runId),
    contradictions: finalContradictions,
    divergenceOptions,
    narrativeReportMarkdown: narrativeDraft,
    asOfEpisodeId: activeCfg?.asOfEpisodeId,
    selectedOptionIds: activeCfg?.selectedOptionIds,
    authorNote: activeCfg?.authorNote,
  });

  const projected = projectFinalReportsAndSources({
    summary,
    nodes: store.listNodes(runId),
    cards: store.listCards(runId),
    contradictions: finalContradictions,
    divergenceOptions,
    sources: store.listSources(runId),
    narrativeReportMarkdown: narrativeDraft,
    applyPlanCandidates,
  });

  const coverageAuditReport = await runSemanticCoverageMapAudit({
    runId,
    projectPath: projectRoot,
    rootQuestion: summary.rootQuestion,
    nodes: store.listNodes(runId),
    cards: store.listCards(runId),
    paths: store.listInquiryPaths(runId),
    contradictions: finalContradictions,
    divergenceOptions,
    sources: store.listSources(runId),
    livingGapTree: gapTreeSnapshot,
    narrativeReportMarkdown: projected.narrativeReportMarkdown,
    driver: budgetExhausted ? undefined : driver,
    leaseTracker: budgetExhausted ? undefined : leaseTracker,
    roleModels: activeCfg?.roleModels,
    signal: abortSignal,
  });
  const worldbuildingCoverage = toLegacyWorldbuildingCoverageScores(coverageAuditReport);

  const finalStatus = isPartialRun || budgetExhausted ? 'partial' : 'completed';
  const refreshedSummary = store.getRunSummary(runId)!;
  const latestConfig = store.getRunConfig(runId);
  const deferForBranch = ctx.deferTerminalCompletionForBranch === true;
  store.updateRun(runId, {
    ...(deferForBranch
      ? {}
      : { status: finalStatus, unreadResults: refreshedSummary.unreadResults + 1 }),
    currentPhase: 'report',
    activeSistersCount: 0,
    pendingAuthorDecisionCount: 0,
    worldbuildingCoverage,
    narrativeReportMarkdown: projected.narrativeReportMarkdown,
    auditReportMarkdown: `${projected.auditReportMarkdown}\n\n${coverageAuditReport.summaryMarkdown}`,
    applyPlanCandidates,
    ...(latestConfig?.recomputeDownstream
      ? { config: { ...latestConfig, recomputeDownstream: false } }
      : {}),
  });
  for (const kind of ['node-updated', 'gap-tree-updated'] as const)
    emitDeepInquiryEvent({ projectPath: projectRoot, runId, kind });
  if (!deferForBranch)
    emitDeepInquiryEvent({ projectPath: projectRoot, runId, kind: 'run-updated' });
  if (budgetExhausted || stallTriggered || failedNodes.length > 0) {
    const alertReasons = reportPartialRun(ctx, failedNodes, {
      budgetExhausted,
      stallTriggered,
      finalStatus,
    });
    await notifyLeaderInquiryEvent({
      projectRoot,
      store,
      sourceSessionId:
        store.getRunSummary(runId)?.sourceSessionId ??
        refreshedSummary.sourceSessionId ??
        latestConfig?.sourceSessionId,
      runId,
      eventKind: 'budget_or_error_alert',
      revision: refreshedSummary.dualLoopRound,
      severity: 'warning',
      title: `预算或异常告警：${refreshedSummary.title}`,
      digest: `课题《${refreshedSummary.title}》触发告警：${alertReasons}`,
      userContent: `[系统里程碑：budget_or_error_alert · runId=${runId}]\n课题：《${refreshedSummary.title}》触发异常/预算告警：${alertReasons}\n可调用 \`deep_inquiry_control\` 上调预算/限额无损续跑，或先调 \`deep_inquiry_read\` 审查已产出的阶段报告。`,
      logMeta: { runId, budgetExhausted, stallTriggered, failedCount: failedNodes.length },
    });
  }
  const candidateSummaryLines = applyPlanCandidates
    .slice(0, 8)
    .map((c) => `- ${c.candidateId} (${c.creativeField ?? c.targetKind}): ${c.title}`)
    .join('\n');
  if (deferForBranch) {
    ctx.onDeferredTerminalReady?.({
      finalStatus,
      candidateSummaryLines,
      candidateCount: applyPlanCandidates.length,
      overallClosureRate: coverageAuditReport.overallClosureRate,
      presuppositionSymptomsCount: coverageAuditReport.presuppositionSymptoms.length,
      blindSpotsCount: coverageAuditReport.blindSpots.length,
    });
    return;
  }
  await notifyLeaderInquiryEvent({
    projectRoot,
    store,
    sourceSessionId:
      store.getRunSummary(runId)?.sourceSessionId ??
      refreshedSummary.sourceSessionId ??
      latestConfig?.sourceSessionId,
    runId,
    eventKind: 'run_completed',
    revision: refreshedSummary.dualLoopRound,
    severity: finalStatus === 'partial' ? 'warning' : 'info',
    title: `深度创作推演${finalStatus === 'partial' ? '阶段收束' : '已完成'}：${refreshedSummary.title}`,
    dedupeKey: buildTerminalRunMilestoneDedupeKey({
      runId,
      finalStatus,
      revision: refreshedSummary.dualLoopRound,
    }),
    digest: `${refreshedSummary.title} (${finalStatus}, 闭环率 ${coverageAuditReport.overallClosureRate}%, ${applyPlanCandidates.length} candidates)`,
    userContent: [
      `[系统通知：DeepInquiry 多层递归推演${finalStatus === 'partial' ? '已阶段收束（partial，可调限无损续跑）' : '已完成'} · runId=${runId}]`,
      `课题：《${refreshedSummary.title}》`,
      `语义覆盖率审计（CoverageMapAudit）：闭环率 ${coverageAuditReport.overallClosureRate}% · 隐含前提症候 ${coverageAuditReport.presuppositionSymptoms.length} 项 · 盲区 ${coverageAuditReport.blindSpots.length} 项`,
      `结构化提案候选共 ${applyPlanCandidates.length} 项：`,
      candidateSummaryLines || '- （无结构化提案候选）',
      '',
      `请调用 \`deep_inquiry_read({ runId: "${runId}", includeApplyPlanCandidates: true })\` 审查报告、活体缺口树与结构化候选；`,
      `审定后直接调用 \`deep_inquiry_apply({ runId: "${runId}" })\` 执行原子批落盘并完成三处留档。`,
    ].join('\n'),
    logMeta: {
      runId,
      finalStatus,
      candidateCount: applyPlanCandidates.length,
      overallClosureRate: coverageAuditReport.overallClosureRate,
    },
  });
}
