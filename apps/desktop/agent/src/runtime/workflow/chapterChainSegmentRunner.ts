import { runWithInChainReadonlyLoopRunner } from '../../nodes/revision-optimizer-node';
import { logger } from '../../logger';
import {
  type NativeChapterOperation,
  runWithNativeChapterOperation,
} from '../../nodes/native-chapter-operation';
import {
  CHAIN_CONSULTATION_BUDGET_ARTIFACT_KEY,
  createChainConsultationBudget,
  PREWRITE_DIRECTOR_RESOLUTION_ARTIFACT_KEY,
  snapshotChainConsultationBudget,
  withChainConsultationContext,
  type ChainConsultationChildRunArgs,
} from '../../tool/chain-consultation-tools';
import { runChain, resolveCheckpointStage } from '../chainRunner';
import { type createStandardChapterChainNodes } from '../../nodes/chapter-chain';
import { writeDraftCheckpointArchive } from '../../nodes/writer-node';
import { resolveEpisodeId } from '../../nodes/chapter-nodes';
import {
  decideCheckpointPause,
  type CheckpointPolicy,
  type RunSnapshot,
} from '../../contracts/run';
import { CHAIN_RUN_SENTINEL_NODE_ID, type ChildStreamEvent, type SessionState } from '../../types';
import { runFinalEnhancedChapterHook } from './chapterChainEnhancedFallback';
import type { ChapterCheckpointsAndOperations } from './chapterCheckpointsAndOperations';
import type { ChapterEnhancedAndRestorers } from './chapterEnhancedAndRestorers';
import type { NativeDialogueBridge } from './nativeDialogueBridge';
import type { ChapterChainEventEmitterState } from './chapterChainEventEmitters';
import type { WorkflowRuntimeContext } from './types/runtimeOptionsAndLeaderTypes';
import type { WorkflowRuntime } from './types/workflowRuntimeContract';

type RunChapterChainOptions = Parameters<WorkflowRuntime['runChapterChain']>[2];

export function createChapterChainSegmentRunner(input: {
  ctx: WorkflowRuntimeContext;
  bridge: Pick<NativeDialogueBridge, 'makeInChainReadonlyLoopRunner'>;
  chapterOps: ChapterCheckpointsAndOperations;
  chapterEnhanced: ChapterEnhancedAndRestorers;
  parentSessionId: string;
  childSession: SessionState;
  operation: NativeChapterOperation;
  chainNodes: ReturnType<typeof createStandardChapterChainNodes>['chain'];
  chainLoops: ReturnType<typeof createStandardChapterChainNodes>['loops'];
  chainRoles: ReturnType<typeof createStandardChapterChainNodes>['roles'];
  emitterState: ChapterChainEventEmitterState;
  persistChainModelHistory: (runId: string | undefined, status?: string) => void;
  onNodeDone: Parameters<typeof runChain>[0]['onNodeDone'];
  onNodeBlocked: Parameters<typeof runChain>[0]['onNodeBlocked'];
  onVerdictOverwritten: Parameters<typeof runChain>[0]['onVerdictOverwritten'];
  emitChildEvent?: (event: ChildStreamEvent) => void;
  requirement: string;
  nowISO: string;
  signal: AbortSignal;
  checkpointMode: CheckpointPolicy | undefined;
  onAccept: NonNullable<RunChapterChainOptions>['onAccept'];
  options: RunChapterChainOptions;
  originalCandidateArtifacts: Record<string, unknown>;
  preChainDirectTrigger: boolean;
  wasPreChainDirectExecuted: () => boolean;
  pausePublishedDerivedFailure: (snapshot: RunSnapshot) => void;
}) {
  const {
    ctx,
    bridge,
    chapterOps,
    chapterEnhanced,
    parentSessionId,
    childSession,
    operation,
    chainNodes,
    chainLoops,
    chainRoles,
    emitterState,
    persistChainModelHistory,
    onNodeDone,
    onNodeBlocked,
    onVerdictOverwritten,
    emitChildEvent,
    requirement,
    nowISO,
    signal,
    checkpointMode,
    onAccept,
    options,
    originalCandidateArtifacts,
    preChainDirectTrigger,
    wasPreChainDirectExecuted,
    pausePublishedDerivedFailure,
  } = input;
  const { generateImpl, nativeDialogue, runtime } = ctx;
  const { persistChainSnapshot, persistDurableChainCheckpoint } = chapterOps;
  let archivedDraftArtifact: unknown;
  let archivedDraftText: string | undefined;

  const executeChapterSegment = (
    artifacts: Record<string, unknown>,
    completed: string[] | undefined,
    candidateOnly: boolean,
    fixedRunId?: string,
  ): Promise<RunSnapshot> => {
    const consultBudget = createChainConsultationBudget(
      artifacts[CHAIN_CONSULTATION_BUDGET_ARTIFACT_KEY],
    );
    let activeChainRun: RunSnapshot | undefined;
    const syncBudget = () => {
      const snapBudget = snapshotChainConsultationBudget(consultBudget);
      artifacts[CHAIN_CONSULTATION_BUDGET_ARTIFACT_KEY] = snapBudget;
      if (activeChainRun)
        activeChainRun.artifacts[CHAIN_CONSULTATION_BUDGET_ARTIFACT_KEY] = snapBudget;
    };
    syncBudget();
    const consultCtx = {
      projectPath: childSession.projectPath,
      leaderSessionId: parentSessionId,
      episodeId: resolveEpisodeId(artifacts['chapter_brief_input']) ?? requirement,
      abort: signal,
      consultDepth: 0,
      budget: consultBudget,
      syncBudgetArtifact: syncBudget,
      runChildAgent: async (args: ChainConsultationChildRunArgs) => {
        const res = await runtime.runAgentWithExplicitSystem(
          parentSessionId,
          args.role,
          args.vars,
          {
            abort: args.abort,
            spawnDepth: 1,
            allowedTools: [...args.allowedTools],
            maxRounds: args.maxRounds,
            ...(args.chainConsultationMember ? { chainConsultationMember: true } : {}),
            ...(args.modelOverride ? { modelOverride: args.modelOverride } : {}),
            ...(args.sceneTag ? { sceneTag: args.sceneTag } : {}),
            ...(emitChildEvent ? { emitChildEvent } : {}),
          },
        );
        return {
          content: res.content,
          ...(res.resolvedModelRef ? { modelRef: res.resolvedModelRef } : {}),
        };
      },
    };
    return withChainConsultationContext(consultCtx, () =>
      runWithNativeChapterOperation(operation, () =>
        runWithInChainReadonlyLoopRunner(
          bridge.makeInChainReadonlyLoopRunner(childSession, operation),
          async () => {
            const alreadyResumedPrewrite =
              Boolean(options?.enhancedCandidateOnly) ||
              artifacts[PREWRITE_DIRECTOR_RESOLUTION_ARTIFACT_KEY] !== undefined ||
              (Boolean(options?.resume?.fromSnapshot) &&
                completed !== undefined &&
                completed.length > 0);
            if (options?.beforeDagStart && !alreadyResumedPrewrite) {
              onNodeDone?.(CHAIN_RUN_SENTINEL_NODE_ID, 'running', undefined, {
                phaseLabel: 'prewrite-consultation',
              });
              await options.beforeDagStart({
                artifacts,
                emitPhase: (phaseLabel) => {
                  onNodeDone?.(CHAIN_RUN_SENTINEL_NODE_ID, 'running', undefined, { phaseLabel });
                },
              });
            }
            return runChain(
              {
                chain: chainNodes,
                initialArtifacts: artifacts,
                onRunStarted: (run) => {
                  activeChainRun = run;
                  syncBudget();
                  if (fixedRunId) run.runId = fixedRunId;
                  emitterState.chainRunId = run.runId;
                  persistChainModelHistory(run.runId);
                  for (const nodeId of completed ?? []) onNodeDone?.(nodeId, 'done');
                },
                requirement,
                loops: chainLoops,
                onCheckpoint: async (stage, snap) => {
                  persistChainModelHistory(snap.runId, snap.status);
                  persistChainSnapshot(parentSessionId, stage, snap);
                  await persistDurableChainCheckpoint(
                    parentSessionId,
                    stage,
                    snap,
                    childSession.id,
                  );
                  if (snap.status === 'aborted' || signal.aborted) return { action: 'continue' };
                  if (stage === 'draft' || stage === 'revision-guard') {
                    const draft = snap.artifacts['draft.initial'] as
                      | { text?: unknown; passageText?: unknown }
                      | undefined;
                    const revisionGuard = snap.artifacts['revision_guard'] as
                      | { verdict?: unknown; skipped?: unknown }
                      | undefined;
                    const allowArchiveAtStage =
                      stage === 'draft' ||
                      (stage === 'revision-guard' &&
                        revisionGuard?.skipped !== true &&
                        revisionGuard?.verdict === 'clean');
                    const hasPendingPassage =
                      typeof draft?.passageText === 'string' && draft.passageText.trim().length > 0;
                    const draftText = typeof draft?.text === 'string' ? draft.text : '';
                    // Defer draft-v*.md archival for anchored revisions until revision-guard splices passageText.
                    if (
                      allowArchiveAtStage &&
                      draft &&
                      draft !== archivedDraftArtifact &&
                      !hasPendingPassage &&
                      draftText !== archivedDraftText
                    ) {
                      const episodeId = resolveEpisodeId(snap.artifacts['chapter_brief_input']);
                      const file = await writeDraftCheckpointArchive(
                        childSession.projectPath,
                        episodeId,
                        draftText,
                      );
                      if (file) {
                        archivedDraftArtifact = draft;
                        archivedDraftText = draftText;
                        logger.info(
                          { sessionId: parentSessionId, episodeId, file, stage },
                          'chapter chain: draft checkpoint 草稿已落章档案（审阅卡只是视图，正文不随卡片蒸发）',
                        );
                      }
                    }
                  }
                  if (snap.status === 'aborted' || signal.aborted) return { action: 'continue' };
                  const author =
                    options?.nativeOperation?.manual ?? options?.nativeOperation?.original;
                  if (
                    candidateOnly &&
                    stage === 'final' &&
                    snap.currentNodeId === chainRoles.route &&
                    !snap.escalatePause &&
                    (snap.artifacts.route_decision as { decision?: string } | undefined)
                      ?.decision === 'accept_as_truth'
                  ) {
                    const accepted = onAccept?.(snap, { nowISO });
                    if (accepted && 'chapterId' in accepted)
                      snap.artifacts.chapter_accept = accepted;
                    persistChainSnapshot(parentSessionId, stage, snap);
                    await persistDurableChainCheckpoint(
                      parentSessionId,
                      stage,
                      snap,
                      childSession.id,
                    );
                    return { action: 'pause' };
                  }
                  const workbenchState = (
                    await nativeDialogue?.readNativeWorkbench?.({
                      projectPath: childSession.projectPath,
                      sessionId: parentSessionId,
                    })
                  )?.state;
                  if (
                    author &&
                    stage === 'final' &&
                    snap.status === 'running' &&
                    snap.currentNodeId === chainRoles.route &&
                    (snap.artifacts.route_decision as { decision?: unknown } | undefined)
                      ?.decision === 'accept_as_truth' &&
                    !snap.artifacts.native_manual_pre_extraction_landing &&
                    !snap.artifacts.native_enhanced_discussion_candidate &&
                    (workbenchState === 'execution' || workbenchState === 'discussion')
                  ) {
                    const accepted = onAccept?.(snap, { nowISO });
                    if (!accepted || !('chapterId' in accepted))
                      throw new Error('native-manual-chapter-final-candidate-unavailable');
                    return runFinalEnhancedChapterHook({
                      ctx,
                      chapterOps,
                      chapterEnhanced,
                      parentSessionId,
                      childSessionId: childSession.id,
                      projectPath: childSession.projectPath,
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
                      preChainDirectExecuted: wasPreChainDirectExecuted(),
                      routeRole: chainRoles.route,
                      operation,
                      executeChapterSegment,
                    });
                  }
                  return decideCheckpointPause(stage, snap, checkpointMode);
                },
                onStepPersist: async (snap) => {
                  if (snap.status === 'error') pausePublishedDerivedFailure(snap);
                  const stepStage =
                    resolveCheckpointStage(chainNodes, snap.currentNodeId) ?? 'draft';
                  persistChainSnapshot(parentSessionId, stepStage, snap);
                  await persistDurableChainCheckpoint(
                    parentSessionId,
                    stepStage,
                    snap,
                    childSession.id,
                  );
                },
                ...(onNodeDone ? { onNodeDone } : {}),
                ...(onNodeBlocked ? { onNodeBlocked } : {}),
                ...(onVerdictOverwritten ? { onVerdictOverwritten } : {}),
                ...(onAccept ? { onAccept, nowISO } : {}),
                ...(completed ? { resumedCompletedNodes: completed } : {}),
                durableChainScope: { parentSessionId },
                nativeChainScope: {
                  parentSessionId,
                  executionKey: operation.executionKey,
                },
              },
              { generate: generateImpl, sessionContext: childSession, signal },
            );
          },
        ),
      ),
    );
  };

  return executeChapterSegment;
}
