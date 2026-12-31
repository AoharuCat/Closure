import { getSession } from '../../agent/session';
import { logger } from '../../logger';
import {
  AUTHOR_PLAN_OVERRIDE_ARTIFACT_KEY,
  readAuthorPlanOverrideAck,
} from '../../nodes/writerNodeAuthorialHelper';
import { getDurableRunBridge } from '../durableRunBridge';
import type { RevisionIntent } from '@closure/shared-contracts';
import { type RunSnapshot } from '../../contracts/run';
import { OPTIMIZER_FAILED_KEY } from '../../nodes/revision-optimizer-node';
import { CHAPTER_CHAIN_BACKBONE_NODE_IDS } from '../../nodes/chapter-chain';
import { applyEditedDraft, resolveEpisodeId } from '../../nodes/chapter-nodes';
import type { ChapterCheckpointsAndOperations } from './chapterCheckpointsAndOperations';
import type { WorkflowRuntimeContext } from './types/runtimeOptionsAndLeaderTypes';
import type { WorkflowRuntime } from './types/workflowRuntimeContract';

export const LEGACY_COMPACT_NODE_ALIASES: Record<string, string> = {
  'brief-plan': 'brief-compiler-node',
  'draft-write': 'draft-writer-agent',
  'revision-guard': 'revision-guard-agent',
  'deterministic-lint': 'lint-node',
  'quality-review': 'multi-review-agent',
  'route-decide': 'route-agent',
};

type RunChapterChainOptions = Parameters<WorkflowRuntime['runChapterChain']>[2];

export interface ResolvedChapterChainResumeState {
  resumedCompletedNodes: string[] | undefined;
  resumeArtifacts: Record<string, unknown> | undefined;
  redoFeedback: string | undefined;
  redoRevisionIntent: RevisionIntent | undefined;
  redoGuardOverride: 'force-accept' | undefined;
  didAuthorReplan: boolean;
  prePersistedRunningRunId?: string;
  prePersistedRunningAbort?: AbortSignal;
}

export async function resolveChapterChainResumeState(
  ctx: WorkflowRuntimeContext,
  chapterOps: Pick<
    ChapterCheckpointsAndOperations,
    | 'loadChapterSnapshot'
    | 'claimChapterSnapshot'
    | 'consumePrePersistedRunning'
    | 'sealDurableChainRun'
  >,
  parentSessionId: string,
  options: RunChapterChainOptions,
): Promise<ResolvedChapterChainResumeState> {
  const {
    runState,
    nativeDialogue,
    chapterCheckpointRefs,
    chapterCheckpointClaims,
    chapterAuthorReplans,
  } = ctx;
  const {
    loadChapterSnapshot,
    claimChapterSnapshot,
    consumePrePersistedRunning,
    sealDurableChainRun,
  } = chapterOps;

  let resumedCompletedNodes: string[] | undefined;
  let resumeArtifacts: Record<string, unknown> | undefined;
  let redoFeedback: string | undefined;
  let redoRevisionIntent: RevisionIntent | undefined;
  let redoGuardOverride: 'force-accept' | undefined;
  let didAuthorReplan = false;
  let prePersistedRunningRunId: string | undefined;
  let prePersistedRunningAbort: AbortSignal | undefined;
  const wantResume = options?.resume?.fromSnapshot || Boolean(options?.redo);

  if (!wantResume) {
    const priorMemSnap = runState.getChainSnapshot(parentSessionId);
    if (
      priorMemSnap &&
      priorMemSnap.resumable === true &&
      ['error', 'aborted', 'blocked'].includes(priorMemSnap.status)
    ) {
      // 全新覆盖开跑：封存此前保留用于断点续跑的旧链 run 并清快照。
      await sealDurableChainRun(parentSessionId, priorMemSnap.status);
      runState.clearChainSnapshot(parentSessionId);
      chapterCheckpointRefs.delete(parentSessionId);
      chapterCheckpointClaims.delete(parentSessionId);
    }
  }
  if (!wantResume && nativeDialogue?.readNativeChapterCheckpoint) {
    const projectPath = getSession(parentSessionId)?.projectPath;
    if (!projectPath) throw new Error('native-chapter-operation:session-project-conflict');
    const prior = await nativeDialogue.readNativeChapterCheckpoint({
      projectPath,
      parentSessionId,
      forCancellation: true,
    });
    const priorSnapshot = prior?.snapshot as RunSnapshot | undefined;
    if (priorSnapshot && ['running', 'paused'].includes(priorSnapshot.status))
      throw new Error('native-chapter-checkpoint-active-run-conflict');
  }
  if (wantResume) {
    let snap = runState.getChainSnapshot(parentSessionId);
    const prePersisted = consumePrePersistedRunning(parentSessionId, snap?.runId);
    if (prePersisted) {
      prePersistedRunningRunId = prePersisted.runId;
      prePersistedRunningAbort = prePersisted.abort;
    }
    if (
      !prePersisted &&
      nativeDialogue?.readNativeChapterCheckpoint &&
      !chapterCheckpointClaims.has(parentSessionId)
    ) {
      const projectPath = getSession(parentSessionId)?.projectPath;
      if (!projectPath) throw new Error('native-chapter-operation:session-project-conflict');
      snap = await loadChapterSnapshot(parentSessionId, projectPath, snap?.runId);
      if (!snap) throw new Error('native-chapter-checkpoint-unavailable');
      await claimChapterSnapshot(parentSessionId, projectPath, snap.runId);
    }
    if (!snap) {
      const projectPath = getSession(parentSessionId)?.projectPath;
      if (projectPath && !nativeDialogue) {
        try {
          snap =
            (await getDurableRunBridge()?.loadChainSnapshotForResume({
              projectPath,
              parentSessionId,
            })) ?? undefined;
        } catch (err) {
          logger.warn(
            {
              sessionId: parentSessionId,
              err: err instanceof Error ? err.message : String(err),
            },
            'chapter chain resume: durable cold-restore failed → degrade to from-head run',
          );
        }
        if (snap) {
          runState.setChainSnapshot(parentSessionId, snap);
          logger.info(
            { sessionId: parentSessionId, completedNodes: snap.completedNodes },
            'chapter chain resume: cold-restored chainSnapshot from durable checkpoint (loop budget preserved)',
          );
        }
      }
    }
    if (
      snap &&
      Array.isArray(snap.completedNodes) &&
      snap.artifacts &&
      typeof snap.artifacts === 'object' &&
      !Array.isArray(snap.artifacts)
    ) {
      resumedCompletedNodes = snap.completedNodes;
      resumeArtifacts = snap.artifacts as Record<string, unknown>;
      const authorReplan = chapterAuthorReplans.get(parentSessionId);
      if (authorReplan) {
        if (!chapterCheckpointClaims.has(parentSessionId) || authorReplan.runId !== snap.runId)
          throw new Error('native-chapter-author-run-mismatch');
        didAuthorReplan = true;
        const { [AUTHOR_PLAN_OVERRIDE_ARTIFACT_KEY]: _dropOverride, ...restResumeArtifacts } =
          resumeArtifacts;
        void _dropOverride;
        resumeArtifacts = {
          ...restResumeArtifacts,
          chapter_brief_input: {
            ...(resumeArtifacts.chapter_brief_input as Record<string, unknown>),
            brief: authorReplan.brief,
          },
        };
        // Recompile in this execution; retain original operation and native loop/revision counters.
        resumedCompletedNodes = resumedCompletedNodes.filter(
          (id) => id !== 'brief-compiler-node' && id !== 'brief-plan',
        );
        chapterAuthorReplans.delete(parentSessionId);
      }
      logger.info(
        { sessionId: parentSessionId, completedNodes: snap.completedNodes },
        'chapter chain resume: read back chainSnapshot, skipping completed nodes',
      );
      const resolveResumeNodeId = (id: string) =>
        resumedCompletedNodes!.includes(id) ? id : (LEGACY_COMPACT_NODE_ALIASES[id] ?? id);
      const rawRedoFromId = options?.resume?.redoFrom;
      if (rawRedoFromId) {
        const redoFromId = resolveResumeNodeId(rawRedoFromId);
        if (resumedCompletedNodes.includes(redoFromId)) {
          resumedCompletedNodes = resumedCompletedNodes.filter((id) => id !== redoFromId);
          logger.info(
            { sessionId: parentSessionId, redoFromId },
            'chapter chain resume: redoFrom boundary node will rerun',
          );
        } else {
          logger.warn(
            { sessionId: parentSessionId, redoFromId, completedNodes: snap.completedNodes },
            'chapter chain resume: redoFrom not in completedNodes',
          );
        }
      }
      if (options?.redo) {
        const redoNodeId = resolveResumeNodeId(options.redo.nodeId);
        if (resumedCompletedNodes.includes(redoNodeId)) {
          resumedCompletedNodes = resumedCompletedNodes.filter((id) => id !== redoNodeId);
          logger.info(
            {
              sessionId: parentSessionId,
              redoNodeId,
              hasFeedback: Boolean(options.redo!.feedback),
            },
            'chapter chain redo: node will rerun',
          );
        } else {
          logger.warn(
            { sessionId: parentSessionId, redoNodeId, completedNodes: snap.completedNodes },
            'chapter chain redo: nodeId not in completedNodes',
          );
        }
        if (options.redo.feedback) redoFeedback = options.redo.feedback;
        if (options.redo.revisionIntent) redoRevisionIntent = options.redo.revisionIntent;
        if (options.redo.guardOverride) redoGuardOverride = options.redo.guardOverride;
        if (options.redo.revisionIntent || options.redo.guardOverride) {
          const guardIds = new Set(['revision-guard-agent', 'revision-guard']);
          if (resumedCompletedNodes.some((id) => guardIds.has(id))) {
            resumedCompletedNodes = resumedCompletedNodes.filter((id) => !guardIds.has(id));
            logger.info(
              {
                sessionId: parentSessionId,
                hasRevisionIntent: Boolean(options.redo!.revisionIntent),
                hasGuardOverride: Boolean(options.redo!.guardOverride),
              },
              'chapter chain redo: revision-guard will rerun (段落级 splice 在 guard 节点)',
            );
          }
        }
        if (options.redo.loopNodes && options.redo.loopNodes.length > 0) {
          const loopSet = new Set(options.redo.loopNodes);
          const beforeCount = resumedCompletedNodes.length;
          resumedCompletedNodes = resumedCompletedNodes.filter((id) => !loopSet.has(id));
          const removedCount = beforeCount - resumedCompletedNodes.length;
          if (removedCount > 0) {
            logger.info(
              { sessionId: parentSessionId, loopNodes: options.redo.loopNodes, removedCount },
              'chapter chain redo: loopNodes will rerun (auto_revise 闭环四节点重跑)',
            );
          }
          const unknownLoopIds = options.redo.loopNodes.filter(
            (id) => !snap.completedNodes.includes(id),
          );
          if (unknownLoopIds.length > 0) {
            logger.warn(
              {
                sessionId: parentSessionId,
                unknownLoopIds,
                completedNodes: snap.completedNodes,
              },
              'chapter chain redo: loopNodes has unknown IDs not in completedNodes → no removal (pending will run anyway / invalid no-op)',
            );
          }
        }
      }
      if (options?.resume?.fromSnapshot === true && options.resume.acceptEscalateDraft === true) {
        const draftObj = resumeArtifacts['draft.initial'];
        const draftText =
          draftObj && typeof draftObj === 'object' && !Array.isArray(draftObj)
            ? (draftObj as { text?: unknown }).text
            : undefined;
        const hasValidDraftProse = typeof draftText === 'string' && draftText.trim().length > 0;
        const isResearchSuspended =
          (resumeArtifacts['research_brief'] as { suspended?: unknown } | undefined)?.suspended !==
          undefined;
        const planReviewVerdict = (
          resumeArtifacts['plan_review'] as { verdict?: unknown } | undefined
        )?.verdict;
        const prevRouteDecision =
          resumeArtifacts['route_decision'] &&
          typeof resumeArtifacts['route_decision'] === 'object' &&
          !Array.isArray(resumeArtifacts['route_decision'])
            ? (resumeArtifacts['route_decision'] as Record<string, unknown>)
            : undefined;
        const isPlanEscalateOnly =
          planReviewVerdict === 'escalate' && prevRouteDecision?.decision !== 'escalate_user';
        const canAcceptEscalateDraft =
          !options.redo &&
          !options.resume.redoFrom &&
          !didAuthorReplan &&
          snap.status === 'paused' &&
          snap.escalatePause === true &&
          hasValidDraftProse &&
          !isResearchSuspended &&
          !isPlanEscalateOnly;
        if (canAcceptEscalateDraft) {
          const completedSet = new Set(resumedCompletedNodes);
          const usesLegacyCompactIds =
            completedSet.has('route-decide') || completedSet.has('draft-write');
          for (const nodeId of CHAPTER_CHAIN_BACKBONE_NODE_IDS) {
            completedSet.add(nodeId);
          }
          if (usesLegacyCompactIds) {
            for (const legacyId of Object.keys(LEGACY_COMPACT_NODE_ALIASES)) {
              completedSet.add(legacyId);
            }
          }
          resumedCompletedNodes = [...completedSet];
          resumeArtifacts = {
            ...resumeArtifacts,
            route_decision: {
              ...(prevRouteDecision?.deviation !== undefined
                ? { deviation: prevRouteDecision.deviation }
                : {}),
              decision: 'accept_as_truth',
              reason: '作者在审读升级暂停时确认接受当前草稿并保存',
              authorAcceptedEscalate: true,
            },
          };
          logger.info(
            { sessionId: parentSessionId, runId: snap.runId },
            'chapter chain resume: author accepted escalate draft → skipping route into post-write extraction',
          );
        } else {
          logger.warn(
            {
              sessionId: parentSessionId,
              status: snap.status,
              escalatePause: snap.escalatePause === true,
              hasValidDraftProse,
              isResearchSuspended,
              isPlanEscalateOnly,
            },
            'chapter chain resume: acceptEscalateDraft rejected by fail-closed preconditions',
          );
        }
      }
    } else {
      if (nativeDialogue) throw new Error('native-chapter-checkpoint-unavailable');
      logger.warn(
        {
          sessionId: parentSessionId,
          hasSnapshot: Boolean(snap),
          hasRedo: Boolean(options?.redo),
        },
        'chapter chain resume: chainSnapshot missing/invalid → degrade to from-head run',
      );
      if (options?.redo?.feedback) redoFeedback = options.redo.feedback;
      if (options?.redo?.revisionIntent) {
        logger.warn(
          { sessionId: parentSessionId },
          'chapter chain redo: degrade path drops revisionIntent (no previous draft for splice) — feedback-only',
        );
      }
    }
  }

  return {
    resumedCompletedNodes,
    resumeArtifacts,
    redoFeedback,
    redoRevisionIntent,
    redoGuardOverride,
    didAuthorReplan,
    ...(prePersistedRunningRunId ? { prePersistedRunningRunId } : {}),
    ...(prePersistedRunningAbort ? { prePersistedRunningAbort } : {}),
  };
}

const BRIEF_COMPILER_NODE_IDS = new Set(['brief-compiler-node', 'brief-plan']);

export function applyChapterChainRedoArtifacts(input: {
  parentSessionId: string;
  baseArtifacts: Record<string, unknown>;
  authorReplan?: boolean;
  resumedCompletedNodes: string[] | undefined;
  redoFeedback: string | undefined;
  redoRevisionIntent: RevisionIntent | undefined;
  redoGuardOverride: 'force-accept' | undefined;
  draftWriterNodeId: string;
  options: RunChapterChainOptions;
}): { effectiveArtifacts: Record<string, unknown>; resumedCompletedNodes: string[] | undefined } {
  const { parentSessionId, options, draftWriterNodeId } = input;
  let effectiveArtifacts = input.baseArtifacts;
  let resumedCompletedNodes = input.resumedCompletedNodes;

  if (input.redoFeedback) {
    effectiveArtifacts = { ...effectiveArtifacts, revision_feedback: input.redoFeedback };
  }
  if (input.redoRevisionIntent) {
    effectiveArtifacts = { ...effectiveArtifacts, revision_intent: input.redoRevisionIntent };
  }
  if (input.redoGuardOverride) {
    effectiveArtifacts = {
      ...effectiveArtifacts,
      revision_guard_override: input.redoGuardOverride,
    };
  }
  const redoLike = Boolean(options?.redo || options?.resume?.redoFrom);
  if (redoLike && effectiveArtifacts['review.latest'] !== undefined) {
    effectiveArtifacts = { ...effectiveArtifacts };
    delete effectiveArtifacts['review.latest'];
    logger.info(
      { sessionId: parentSessionId },
      'chapter chain redo: cleared review.latest → revision-optimizer no-op + multi-review reruns (avoid stale review feeding the loop)',
    );
  }
  if (
    redoLike &&
    !input.redoRevisionIntent &&
    !input.redoGuardOverride &&
    effectiveArtifacts['revision_intent'] !== undefined
  ) {
    effectiveArtifacts = { ...effectiveArtifacts };
    delete effectiveArtifacts['revision_intent'];
    logger.info(
      { sessionId: parentSessionId },
      'chapter chain redo: cleared stale revision_intent (feedback/plain redo supersedes last compiled directive; guardOverride redo keeps it for force-accept splice)',
    );
  }
  if (redoLike && effectiveArtifacts[OPTIMIZER_FAILED_KEY] !== undefined) {
    effectiveArtifacts = { ...effectiveArtifacts };
    delete effectiveArtifacts[OPTIMIZER_FAILED_KEY];
    logger.info(
      { sessionId: parentSessionId },
      'chapter chain redo: cleared stale optimizer_failed (redo boundary may skip C1 entry cleanup → stale signal would force-escalate every lap)',
    );
  }
  if (options?.resume?.editedDraft && options.resume.editedDraft.trim().length > 0) {
    effectiveArtifacts = applyEditedDraft(effectiveArtifacts, options.resume.editedDraft);
    logger.info(
      { sessionId: parentSessionId },
      'chapter chain resume: editedDraft applied（终稿手改覆写 draft.initial + 申报类 stale 清理）',
    );
  }
  const isResumeOrRedo = Boolean(options?.resume?.fromSnapshot || options?.redo);
  const briefRecompileTriggered = Boolean(
    input.authorReplan ||
      (options?.resume?.redoFrom && BRIEF_COMPILER_NODE_IDS.has(options.resume.redoFrom)) ||
      (options?.redo?.nodeId && BRIEF_COMPILER_NODE_IDS.has(options.redo.nodeId)) ||
      options?.redo?.loopNodes?.some((id) => BRIEF_COMPILER_NODE_IDS.has(id)),
  );
  const targetEpisodeId =
    resolveEpisodeId(effectiveArtifacts['chapter_brief_input']) ??
    (typeof options?.requirement === 'string' && options.requirement.trim().length > 0
      ? options.requirement.trim()
      : undefined);

  if (
    effectiveArtifacts[AUTHOR_PLAN_OVERRIDE_ARTIFACT_KEY] !== undefined &&
    (!isResumeOrRedo ||
      briefRecompileTriggered ||
      !targetEpisodeId ||
      !readAuthorPlanOverrideAck(effectiveArtifacts, targetEpisodeId))
  ) {
    effectiveArtifacts = { ...effectiveArtifacts };
    delete effectiveArtifacts[AUTHOR_PLAN_OVERRIDE_ARTIFACT_KEY];
  }

  if (
    isResumeOrRedo &&
    !briefRecompileTriggered &&
    options?.resume?.planOverrideAck &&
    targetEpisodeId
  ) {
    const verifiedAck = readAuthorPlanOverrideAck(
      { [AUTHOR_PLAN_OVERRIDE_ARTIFACT_KEY]: options.resume.planOverrideAck },
      targetEpisodeId,
    );
    if (verifiedAck) {
      effectiveArtifacts = {
        ...effectiveArtifacts,
        [AUTHOR_PLAN_OVERRIDE_ARTIFACT_KEY]: verifiedAck,
      };
    }
  }
  if (!options?.redo) {
    const suspended = (effectiveArtifacts['research_brief'] as { suspended?: unknown } | undefined)
      ?.suspended;
    if (suspended !== undefined && resumedCompletedNodes?.includes(draftWriterNodeId)) {
      resumedCompletedNodes = resumedCompletedNodes.filter((id) => id !== draftWriterNodeId);
      logger.warn(
        { sessionId: parentSessionId },
        'chapter chain resume: suspension pause + continue → forced redo draft-writer（挂起无正文可续，重查重写是唯一合法继续形态）',
      );
    }
  }
  if (
    !resumedCompletedNodes?.includes(draftWriterNodeId) &&
    (effectiveArtifacts['research_brief'] as { suspended?: unknown } | undefined)?.suspended !==
      undefined
  ) {
    const { suspended: _stale, ...restBrief } = effectiveArtifacts['research_brief'] as Record<
      string,
      unknown
    >;
    void _stale;
    effectiveArtifacts = { ...effectiveArtifacts, research_brief: restBrief };
    logger.info(
      { sessionId: parentSessionId },
      'chapter chain redo: cleared stale research_brief.suspended（悬挂态与重跑互斥——防 presence 判定再 pause 成环）',
    );
  }
  return { effectiveArtifacts, resumedCompletedNodes };
}
