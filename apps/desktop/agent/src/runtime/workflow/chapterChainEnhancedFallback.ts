import { isChapterFinalLandingReady } from '@closure/shared-contracts/server';
import type { ChapterAcceptArtifact, planAutoCreateChapter } from '@closure/shared-contracts';
import type { ChapterAuthorReference } from '../../types';
import {
  NATIVE_CHAPTER_OPERATION,
  type NativeChapterOperation,
} from '../../nodes/native-chapter-operation';
import { CHAIN_CONSULTATION_BUDGET_ARTIFACT_KEY } from '../../tool/chain-consultation-tools';
import { NATIVE_CHAIN_EXECUTION_KEY } from '../chainRunner';
import {
  decideCheckpointPause,
  type CheckpointDecision,
  type CheckpointPolicy,
  type CheckpointStage,
  type RunSnapshot,
} from '../../contracts/run';
import type { ChapterCheckpointsAndOperations } from './chapterCheckpointsAndOperations';
import type { ChapterEnhancedAndRestorers } from './chapterEnhancedAndRestorers';
import { finalizeFinalReviewCandidateSnapshot } from './chapterEnhancedHelpers';
import type { WorkflowRuntimeContext } from './types/runtimeOptionsAndLeaderTypes';

type ExecuteSegmentFn = (
  artifacts: Record<string, unknown>,
  completed: string[] | undefined,
  candidateOnly: boolean,
  fixedRunId?: string,
) => Promise<RunSnapshot>;

function cloneResetChainExecution(source: Record<string, unknown>): Record<string, unknown> {
  const execution = structuredClone(source[NATIVE_CHAIN_EXECUTION_KEY]) as {
    nodes: Record<string, { attempt: number; completed: boolean }>;
    loops: Record<string, { count: number }>;
  };
  for (const node of Object.values(execution.nodes)) {
    node.attempt += 1;
    node.completed = false;
  }
  for (const loop of Object.values(execution.loops)) loop.count = 0;
  return execution;
}

export async function runFinalEnhancedChapterHook(input: {
  ctx: WorkflowRuntimeContext;
  chapterOps: Pick<
    ChapterCheckpointsAndOperations,
    'persistChainSnapshot' | 'persistDurableChainCheckpoint'
  >;
  chapterEnhanced: ChapterEnhancedAndRestorers;
  parentSessionId: string;
  childSessionId: string;
  projectPath: string;
  stage: CheckpointStage;
  snap: RunSnapshot;
  author: ChapterAuthorReference;
  accepted: ChapterAcceptArtifact;
  workbenchState: string | undefined;
  checkpointMode: CheckpointPolicy | undefined;
  signal: AbortSignal;
  requirement: string;
  nowISO: string;
  originalCandidateArtifacts: Record<string, unknown>;
  preChainDirectTrigger: boolean;
  preChainDirectExecuted: boolean;
  routeRole: string;
  operation: NativeChapterOperation;
  executeChapterSegment: ExecuteSegmentFn;
}): Promise<CheckpointDecision> {
  const {
    ctx,
    chapterOps,
    chapterEnhanced,
    parentSessionId,
    childSessionId,
    stage,
    snap,
    author,
    accepted,
    workbenchState,
    checkpointMode,
    signal,
    requirement,
    nowISO,
    originalCandidateArtifacts,
    preChainDirectTrigger,
    preChainDirectExecuted,
    routeRole,
    operation,
    executeChapterSegment,
  } = input;
  const { runState, nativeDialogue, runtime } = ctx;
  const { persistChainSnapshot, persistDurableChainCheckpoint } = chapterOps;
  const {
    prepareChapterEnhanced,
    chapterSegmentCandidate,
    applyPublishedChapter,
    runDeterministicPostEnhancedLint,
    chapterRevisionInputs,
    chapterEnhancedConsumer,
  } = chapterEnhanced;

  const deliveryMode: 'execution' | 'discussion-candidate' =
    workbenchState === 'execution' ? 'execution' : 'discussion-candidate';
  const willPauseForFinalReview =
    deliveryMode === 'execution' &&
    decideCheckpointPause(stage, snap, checkpointMode).action === 'pause';
  if (
    deliveryMode === 'execution' &&
    !(await runtime.qualifyChapterLanding(
      parentSessionId,
      author,
      accepted.chapterId,
      !!snap.artifacts.chapter_creation_plan,
    ))
  ) {
    return decideCheckpointPause(stage, snap, checkpointMode);
  }
  const preservedFinalAudit = willPauseForFinalReview
    ? structuredClone(snap.artifacts['review.latest'])
    : undefined;
  snap.artifacts.chapter_accept = accepted;
  if (deliveryMode === 'execution' && !isChapterFinalLandingReady(snap))
    throw new Error('native-manual-chapter-final-checkpoint-unready');
  if (!willPauseForFinalReview) {
    persistChainSnapshot(parentSessionId, stage, snap);
    await persistDurableChainCheckpoint(parentSessionId, stage, snap, childSessionId);
  }

  const effectiveDeliveryMode: 'execution' | 'discussion-candidate' | 'final-review-candidate' =
    willPauseForFinalReview ? 'final-review-candidate' : deliveryMode;
  const enhanced = await prepareChapterEnhanced(
    snap,
    parentSessionId,
    author,
    signal,
    requirement,
    nowISO,
    originalCandidateArtifacts,
    preChainDirectTrigger,
    effectiveDeliveryMode,
    preservedFinalAudit,
  );
  if (enhanced) {
    let initialNormal = true;
    let initialDirectReused = preChainDirectExecuted;
    const consumer = chapterEnhancedConsumer(
      snap,
      parentSessionId,
      enhanced,
      signal,
      async (attempt) => {
        const useInitial = initialNormal;
        initialNormal = false;
        if (attempt.strategy === 'normal' && useInitial) return accepted;
        if (initialDirectReused && attempt.strategy === 'tagged') {
          initialDirectReused = false;
          return accepted;
        }
        const retry = await chapterRevisionInputs(originalCandidateArtifacts, snap, enhanced);
        delete retry.chapter_accept;
        retry[NATIVE_CHAPTER_OPERATION] = snap.artifacts[NATIVE_CHAPTER_OPERATION];
        // Preserve consumed consultation budget across taggedRetry runs (prevent token multiplication).
        if (snap.artifacts[CHAIN_CONSULTATION_BUDGET_ARTIFACT_KEY] !== undefined) {
          retry[CHAIN_CONSULTATION_BUDGET_ARTIFACT_KEY] = structuredClone(
            snap.artifacts[CHAIN_CONSULTATION_BUDGET_ARTIFACT_KEY],
          );
        }
        retry[NATIVE_CHAIN_EXECUTION_KEY] = cloneResetChainExecution(snap.artifacts);
        retry.native_enhanced_chapter = enhanced;
        retry.native_enhanced_chapter_normal_inputs = originalCandidateArtifacts;
        const next = await executeChapterSegment(retry, undefined, true, snap.runId);
        operation.assertNoNativeFailure();
        const candidate = chapterSegmentCandidate(next);
        // Keep the original runner's execution object: E continues in this same runner.
        const originalExecution = snap.artifacts[NATIVE_CHAIN_EXECUTION_KEY] as Record<
          string,
          unknown
        >;
        Object.assign(originalExecution, next.artifacts[NATIVE_CHAIN_EXECUTION_KEY]);
        Object.assign(snap.artifacts, next.artifacts, {
          [NATIVE_CHAIN_EXECUTION_KEY]: originalExecution,
          chapter_accept: accepted,
        });
        snap.status = 'running';
        snap.currentNodeId = routeRole;
        runState.setChainSnapshot(parentSessionId, snap);
        return candidate;
      },
      accepted,
    );
    const result = await nativeDialogue!.runNativeEnhancedGoal!(
      {
        ...enhanced.input,
        abort: signal,
        validateSource: () => operation.checkpointOperation().then(() => {}),
      },
      consumer,
    );
    if (!result.view.completed) return { action: 'pause' };
    if (willPauseForFinalReview) {
      await finalizeFinalReviewCandidateSnapshot({
        snapshot: snap,
        sessionId: parentSessionId,
        descriptor: enhanced,
        fallbackCandidate: accepted,
        ...(result.data ? { resultData: result.data } : {}),
      });
      persistChainSnapshot(parentSessionId, stage, snap);
      await persistDurableChainCheckpoint(parentSessionId, stage, snap, childSessionId);
      return { action: 'pause' };
    }
    if (deliveryMode === 'execution') {
      if (!snap.artifacts.native_manual_pre_extraction_landing)
        throw new Error('native-enhanced-chapter-publication-unproved');
    } else {
      if (!snap.artifacts.native_enhanced_discussion_candidate && result.data) {
        const mergedContent =
          enhanced.selectionRevise && typeof result.data.replacement === 'string'
            ? applyPublishedChapter(snap, {
                ...accepted,
                candidate: {
                  title: enhanced.selectionRevise.baseTitle,
                  content: `${enhanced.selectionRevise.baseContent.slice(0, enhanced.selectionRevise.startOffset)}${result.data.replacement}${enhanced.selectionRevise.baseContent.slice(enhanced.selectionRevise.endOffset)}`,
                },
              })
            : typeof result.data.content === 'string'
              ? applyPublishedChapter(snap, {
                  ...accepted,
                  candidate: {
                    title:
                      typeof result.data.title === 'string'
                        ? result.data.title
                        : accepted.candidate.title,
                    content: result.data.content,
                  },
                })
              : false;
        if (mergedContent || !snap.artifacts['lint_report']) {
          await runDeterministicPostEnhancedLint(snap, parentSessionId);
        }
        snap.artifacts.native_enhanced_discussion_candidate = {
          kind: 'workbench-chapter-discussion-candidate',
          version: 1,
          deliveryMode: 'discussion-candidate',
          pendingAuthorReview: true,
          chapterId: accepted.chapterId,
          runId: accepted.runId,
          candidate: (snap.artifacts.chapter_accept as ChapterAcceptArtifact).candidate,
          recordedAt: new Date().toISOString(),
        };
        persistChainSnapshot(parentSessionId, stage, snap);
        await persistDurableChainCheckpoint(parentSessionId, stage, snap, childSessionId);
      }
      // Discussion mode delivers a pending PatchReview candidate; pause for human review.
      return { action: 'pause' };
    }
    return decideCheckpointPause(stage, snap, checkpointMode);
  }

  if (willPauseForFinalReview) {
    delete snap.artifacts.chapter_accept;
    return { action: 'pause' };
  }

  if (deliveryMode === 'execution') {
    const createPlan = snap.artifacts.chapter_creation_plan as
      | NonNullable<ReturnType<typeof planAutoCreateChapter>>
      | undefined;
    const episode = (snap.artifacts.chapter_brief_input as { episodeId?: string } | undefined)
      ?.episodeId;
    const result = await runtime.landChapterCandidate(
      parentSessionId,
      accepted,
      author,
      signal,
      createPlan,
      episode,
    );
    if (result.metadata?.type !== 'workbench-chapter-landed' || result.metadata.applied !== true)
      throw new Error('native-manual-chapter-final-landing-unproved');
    snap.artifacts.native_manual_pre_extraction_landing = {
      candidate: accepted,
      result,
    };
    persistChainSnapshot(parentSessionId, stage, snap);
    await persistDurableChainCheckpoint(parentSessionId, stage, snap, childSessionId);
  }
  return decideCheckpointPause(stage, snap, checkpointMode);
}

export async function runErrorEnhancedChapterFallback(input: {
  ctx: WorkflowRuntimeContext;
  chapterEnhanced: ChapterEnhancedAndRestorers;
  parentSessionId: string;
  projectPath: string;
  snapshot: RunSnapshot;
  author: ChapterAuthorReference;
  signal: AbortSignal;
  requirement: string;
  nowISO: string;
  originalCandidateArtifacts: Record<string, unknown>;
  chainNodeIds: readonly string[];
  routeRole: string;
  operation: NativeChapterOperation;
  executeChapterSegment: ExecuteSegmentFn;
}): Promise<RunSnapshot> {
  const {
    ctx,
    chapterEnhanced,
    parentSessionId,
    projectPath,
    snapshot,
    author,
    signal,
    requirement,
    nowISO,
    originalCandidateArtifacts,
    chainNodeIds,
    routeRole,
    operation,
    executeChapterSegment,
  } = input;
  const { nativeDialogue } = ctx;
  const {
    isChapterSafetyRefusalCause,
    prepareChapterEnhanced,
    chapterSegmentCandidate,
    applyPublishedChapter,
    runDeterministicPostEnhancedLint,
    chapterRevisionInputs,
    chapterEnhancedConsumer,
  } = chapterEnhanced;

  const target = snapshot.artifacts.native_enhanced_chapter_target as
    | { chapterId: string; title: string }
    | undefined;
  if (!target) return snapshot;

  // Native technical failures retain their original cause; they are never content retries.
  const primarySafetyRefusal =
    isChapterSafetyRefusalCause(operation.peekNativeFailure()) ||
    (snapshot.errors?.some(isChapterSafetyRefusalCause) ?? false);
  if (!primarySafetyRefusal) {
    operation.assertNoNativeFailure();
  }
  const fallbackWorkbenchState = (
    await nativeDialogue?.readNativeWorkbench?.({
      projectPath,
      sessionId: parentSessionId,
    })
  )?.state;
  const fallbackDeliveryMode: 'execution' | 'discussion-candidate' =
    fallbackWorkbenchState === 'execution' ? 'execution' : 'discussion-candidate';
  const fixed = {
    chapterId: target.chapterId,
    runId: snapshot.runId,
    candidate: { title: target.title, content: '' },
  };
  const descriptor = await prepareChapterEnhanced(
    snapshot,
    parentSessionId,
    author,
    signal,
    requirement,
    nowISO,
    originalCandidateArtifacts,
    false,
    fallbackDeliveryMode,
  );
  if (!descriptor) return snapshot;

  snapshot.artifacts.chapter_accept = fixed;
  if (primarySafetyRefusal) {
    operation.clearNativeFailure();
  }
  const current = snapshot;
  let initialNormal = true;
  const consumer = chapterEnhancedConsumer(
    current,
    parentSessionId,
    descriptor,
    signal,
    async (attempt) => {
      const useInitial = initialNormal;
      initialNormal = false;
      if (attempt.strategy === 'normal' && useInitial) {
        return primarySafetyRefusal ? { kind: 'failed', safetyRefusal: true } : undefined;
      }
      const retry = await chapterRevisionInputs(originalCandidateArtifacts, current, descriptor);
      delete retry.chapter_accept;
      retry[NATIVE_CHAPTER_OPERATION] = current.artifacts[NATIVE_CHAPTER_OPERATION];
      if (current.artifacts[CHAIN_CONSULTATION_BUDGET_ARTIFACT_KEY] !== undefined) {
        retry[CHAIN_CONSULTATION_BUDGET_ARTIFACT_KEY] = structuredClone(
          current.artifacts[CHAIN_CONSULTATION_BUDGET_ARTIFACT_KEY],
        );
      }
      retry[NATIVE_CHAIN_EXECUTION_KEY] = cloneResetChainExecution(current.artifacts);
      retry.native_enhanced_chapter = descriptor;
      retry.native_enhanced_chapter_normal_inputs = originalCandidateArtifacts;
      const next = await executeChapterSegment(retry, undefined, true, current.runId);
      const retrySafetyRefusal =
        ['error', 'blocked'].includes(next.status) &&
        (isChapterSafetyRefusalCause(operation.peekNativeFailure()) ||
          (next.errors?.some(isChapterSafetyRefusalCause) ?? false));
      if (retrySafetyRefusal) {
        operation.clearNativeFailure();
        return { kind: 'failed', safetyRefusal: true };
      }
      operation.assertNoNativeFailure();
      const candidate = chapterSegmentCandidate(next);
      Object.assign(current, next);
      current.artifacts.chapter_accept = fixed;
      return candidate;
    },
  );
  const result = await nativeDialogue!.runNativeEnhancedGoal!(
    {
      ...descriptor.input,
      abort: signal,
      validateSource: () => operation.checkpointOperation().then(() => {}),
    },
    consumer,
  );
  if (result.view.completed) {
    // Ensure Draft #2 replaces Draft #1 cleanly, purges obsolete review.latest, and runs deterministic lint before E segment.
    if (result.data && typeof result.data.content === 'string') {
      const bodyChanged = applyPublishedChapter(current, {
        ...fixed,
        candidate: {
          title: typeof result.data.title === 'string' ? result.data.title : fixed.candidate.title,
          content: result.data.content,
        },
      });
      if (bodyChanged || !current.artifacts['lint_report']) {
        await runDeterministicPostEnhancedLint(current, parentSessionId);
      }
    } else if (!current.artifacts['lint_report'] && current.artifacts['draft.initial']) {
      await runDeterministicPostEnhancedLint(current, parentSessionId);
    }
    if (
      fallbackDeliveryMode === 'discussion-candidate' &&
      current.artifacts.native_enhanced_discussion_candidate
    ) {
      current.status = 'paused';
      current.currentNodeId = routeRole;
      return current;
    }
    const through = chainNodeIds.indexOf(routeRole);
    return executeChapterSegment(
      current.artifacts,
      chainNodeIds.slice(0, through + 1),
      false,
      current.runId,
    );
  }
  current.status = 'paused';
  return current;
}
