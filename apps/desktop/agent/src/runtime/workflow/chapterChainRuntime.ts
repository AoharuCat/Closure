import { getSession, flushSessionTranscript } from '../../agent/session';
import { logger } from '../../logger';
import { getDurableRunBridge } from '../durableRunBridge';
import { createNativeChapterOperation } from '../../nodes/native-chapter-operation';
import {
  summarizeRunSnapshot,
  resolveCheckpointStage,
  NATIVE_CHAIN_EXECUTION_KEY,
} from '../chainRunner';
import { type createStandardChapterChainNodes } from '../../nodes/chapter-chain';
import {
  ChainAbortedError,
  CHAIN_RUN_ACTIVE_ERROR_PREFIX,
  type RunSnapshot,
  type RunSnapshotSummary,
} from '../../contracts/run';
import { isAbortError } from '../../nodes/llm-node';
import { CHAIN_RUN_SENTINEL_NODE_ID, type ToolResult } from '../../types';
import { activeChainByProject, deriveSentinelPauseKind } from './eventsAndGuards';
import type { ChapterCheckpointsAndOperations } from './chapterCheckpointsAndOperations';
import type { ChapterEnhancedAndRestorers } from './chapterEnhancedAndRestorers';
import type { NativeDialogueBridge } from './nativeDialogueBridge';
import {
  createChapterChainEventEmitters,
  formatConciseSentinelError,
  type ChapterChainEventEmitterState,
} from './chapterChainEventEmitters';
import {
  applyChapterChainRedoArtifacts,
  resolveChapterChainResumeState,
} from './chapterChainResumeSetup';
import { prepareChapterChainPrecheckAndNodes } from './chapterChainPrecheckAndNodes';
import { runErrorEnhancedChapterFallback } from './chapterChainEnhancedFallback';
import { createChapterChainSegmentRunner } from './chapterChainSegmentRunner';
import type { WorkflowRuntime } from './types/workflowRuntimeContract';
import type { WorkflowRuntimeContext } from './types/runtimeOptionsAndLeaderTypes';

export function createChapterChainRuntime(
  ctx: WorkflowRuntimeContext,
  bridge: NativeDialogueBridge,
  chapterOps: ChapterCheckpointsAndOperations,
  chapterEnhanced: ChapterEnhancedAndRestorers,
) {
  const {
    runState,
    chapterOperations,
    chapterCheckpointClaims,
    chapterOperationControls,
    inFlightChainSessions,
    runtime,
  } = ctx;
  const { requireNativeDialogue } = bridge;
  const { persistChainSnapshot, persistDurableChainCheckpoint, sealDurableChainRun } = chapterOps;

  const methods: Pick<WorkflowRuntime, 'runChapterChain'> = {
    async runChapterChain(parentSessionId, initialArtifacts, options) {
      const requirement = options?.requirement ?? '';
      const callerSignal = options?.abort ?? new AbortController().signal;
      let signal = callerSignal;
      const onAccept = options?.onAccept;
      const nowISO = options?.nowISO ?? new Date().toISOString();
      const checkpointMode = options?.mode;
      const emitChainEvent = options?.emitChainEvent;
      const emitChildEvent = options?.emitChildEvent;

      const emitterState: ChapterChainEventEmitterState = {
        chainRunId: undefined,
        chainHistoryArtifacts: undefined,
        chainHistoryProjectPath: undefined,
      };
      const emitters = createChapterChainEventEmitters(
        parentSessionId,
        emitChainEvent,
        emitterState,
      );
      const { persistChainModelHistory, onNodeDone, onNodeBlocked, onVerdictOverwritten } =
        emitters;

      const guardProjectPath = getSession(parentSessionId)?.projectPath;
      const isResumeEntry = Boolean(options?.resume?.fromSnapshot || options?.redo);
      if (inFlightChainSessions.has(parentSessionId)) {
        logger.info(
          { projectPath: guardProjectPath, sessionId: parentSessionId, resume: isResumeEntry },
          'chapter chain rejected: chain execution already in-flight for this session (chain_run_active)',
        );
        return {
          status: 'error',
          errors: [`${CHAIN_RUN_ACTIVE_ERROR_PREFIX}|heldBy=${parentSessionId}`],
        };
      }
      if (guardProjectPath) {
        const heldBy = activeChainByProject.get(guardProjectPath);
        if (heldBy !== undefined && !(heldBy === parentSessionId && isResumeEntry)) {
          logger.info(
            {
              projectPath: guardProjectPath,
              heldBy,
              sessionId: parentSessionId,
              resume: isResumeEntry,
            },
            'chapter chain rejected: another chain already active in this project (chain_run_active)',
          );
          return {
            status: 'error',
            errors: [`${CHAIN_RUN_ACTIVE_ERROR_PREFIX}|heldBy=${heldBy}`],
          };
        }
        activeChainByProject.set(guardProjectPath, parentSessionId);
      }
      inFlightChainSessions.add(parentSessionId);
      const releaseChainGuard = (): void => {
        if (guardProjectPath && activeChainByProject.get(guardProjectPath) === parentSessionId) {
          activeChainByProject.delete(guardProjectPath);
        }
      };

      const wantResume = options?.resume?.fromSnapshot || Boolean(options?.redo);
      let resumeState;
      try {
        resumeState = await resolveChapterChainResumeState(
          ctx,
          chapterOps,
          parentSessionId,
          options,
        );
      } catch (error) {
        await chapterOps.releaseChapterSnapshotClaim(parentSessionId);
        inFlightChainSessions.delete(parentSessionId);
        releaseChainGuard();
        throw error;
      }
      let resumedCompletedNodes = resumeState.resumedCompletedNodes;
      const resumeArtifacts = resumeState.resumeArtifacts;

      const checkpointClaim = chapterCheckpointClaims.get(parentSessionId);
      const checkpointAbort = checkpointClaim?.abort ?? resumeState.prePersistedRunningAbort;
      if (checkpointAbort) signal = AbortSignal.any([signal, checkpointAbort]);

      const dispatchedPromise = runtime.dispatchSubagent({
        parentSessionId,
        role: 'chapter-chain',
        prompt: '',
        complete: async ({ session: childSession }) => {
          {
            const durableBridge = getDurableRunBridge();
            const projectPath = getSession(parentSessionId)?.projectPath;
            if (durableBridge && projectPath) {
              try {
                await durableBridge.bindChainEffectScope({
                  projectPath,
                  parentSessionId,
                  childSessionId: childSession.id,
                  mode: isResumeEntry ? 'resume' : 'fresh',
                });
              } catch (err) {
                logger.warn(
                  {
                    sessionId: parentSessionId,
                    childSessionId: childSession.id,
                    err: err instanceof Error ? err.message : String(err),
                  },
                  'durable chain effect scope bind failed (effects fall back to dialogue ledger for this child session)',
                );
              }
            }
          }
          let chainNodes: ReturnType<typeof createStandardChapterChainNodes>['chain'] | undefined;
          try {
            const operationArtifacts = resumeArtifacts ?? initialArtifacts;
            emitterState.chainHistoryArtifacts = operationArtifacts;
            emitterState.chainHistoryProjectPath = childSession.projectPath;
            const ports = await requireNativeDialogue(childSession.projectPath, []);
            const operation = createNativeChapterOperation({
              ports,
              projectPath: childSession.projectPath,
              parentSessionId,
              control: options?.nativeOperation ?? chapterOperationControls.get(parentSessionId),
              artifacts: operationArtifacts,
              resuming: Boolean(wantResume),
              onModelSelected: (fact) => {
                persistChainModelHistory(fact.runId);
                emitChainEvent?.({ type: 'chain-model-selected', data: fact });
              },
            });
            const activeAbort =
              chapterCheckpointClaims.get(parentSessionId)?.abort ??
              resumeState.prePersistedRunningAbort;
            if (activeAbort) operation.bindCheckpointAbort(activeAbort);
            if (options?.nativeOperation)
              chapterOperationControls.set(parentSessionId, options.nativeOperation);
            chapterOperations.set(parentSessionId, operation);

            const prepared = await prepareChapterChainPrecheckAndNodes({
              ctx,
              bridge,
              chapterOps,
              chapterEnhanced,
              parentSessionId,
              childSession,
              operation,
              operationArtifacts,
              options,
              requirement,
              signal,
              wantResume: Boolean(wantResume),
              emitters,
            });
            chainNodes = prepared.chainNodes;
            const { chainLoops, chainRoles, preChainDirect, wasPreChainDirectExecuted } = prepared;

            const redoApplied = applyChapterChainRedoArtifacts({
              parentSessionId,
              baseArtifacts: operationArtifacts,
              authorReplan: resumeState.didAuthorReplan,
              resumedCompletedNodes,
              redoFeedback: resumeState.redoFeedback,
              redoRevisionIntent: resumeState.redoRevisionIntent,
              redoGuardOverride: resumeState.redoGuardOverride,
              draftWriterNodeId: chainRoles.draftWriter,
              options,
            });
            const effectiveArtifacts = redoApplied.effectiveArtifacts;
            resumedCompletedNodes = redoApplied.resumedCompletedNodes;

            if (options?.retryDerived) {
              const saved = runState.getChainSnapshot(parentSessionId);
              const route = chainNodes.findIndex((node) => node.id === chainRoles.route);
              const derivedIds = new Set(chainNodes.slice(route + 1).map((node) => node.id));
              const landing = effectiveArtifacts.native_manual_pre_extraction_landing as
                | { result?: ToolResult }
                | undefined;
              if (
                !wantResume ||
                !saved ||
                saved.status !== 'paused' ||
                !saved.currentNodeId ||
                !derivedIds.has(saved.currentNodeId) ||
                landing?.result?.metadata?.type !== 'workbench-chapter-landed' ||
                landing.result.metadata.applied !== true
              )
                throw new Error('native-chapter-derived-checkpoint-required');
              type RetryNodeState = { attempt: number; completed: boolean; failed?: boolean };
              const native = effectiveArtifacts[NATIVE_CHAIN_EXECUTION_KEY] as
                | { nodes: Record<string, RetryNodeState> }
                | undefined;
              const failed = native?.nodes[saved.currentNodeId];
              if (failed && !failed.completed) failed.failed = true;
            }
            const nodesForRun = chainNodes;
            const originalCandidateArtifacts = structuredClone(effectiveArtifacts);
            const pausePublishedDerivedFailure = (snapshot: RunSnapshot) => {
              const landing = snapshot.artifacts.native_manual_pre_extraction_landing as
                | { result?: ToolResult }
                | undefined;
              if (
                landing?.result?.metadata?.type !== 'workbench-chapter-landed' ||
                landing.result.metadata.applied !== true
              )
                return;
              const routeIndex = nodesForRun.findIndex((node) => node.id === chainRoles.route);
              const derived = options?.retryDerived
                ? nodesForRun
                : nodesForRun.slice(routeIndex + 1);
              const world = snapshot.artifacts['world_state.events'] as
                | { writeErrors?: unknown[] }
                | undefined;
              const failed =
                snapshot.status === 'error'
                  ? derived.find((node) => !snapshot.completedNodes.includes(node.id))
                  : world?.writeErrors?.length
                    ? derived.find((node) => node.id === chainRoles.worldMerge)
                    : undefined;
              if (failed) {
                snapshot.status = 'paused';
                snapshot.currentNodeId = failed.id;
                snapshot.completedNodes = snapshot.completedNodes.filter((id) => id !== failed.id);
              }
            };

            const executeChapterSegment = createChapterChainSegmentRunner({
              ctx,
              bridge,
              chapterOps,
              chapterEnhanced,
              parentSessionId,
              childSession,
              operation,
              chainNodes: nodesForRun,
              chainLoops,
              chainRoles,
              emitterState,
              persistChainModelHistory,
              onNodeDone,
              onNodeBlocked,
              onVerdictOverwritten,
              ...(emitChildEvent ? { emitChildEvent } : {}),
              requirement,
              nowISO,
              signal,
              checkpointMode,
              onAccept,
              options,
              originalCandidateArtifacts,
              preChainDirectTrigger: preChainDirect?.directTrigger === true,
              wasPreChainDirectExecuted,
              pausePublishedDerivedFailure,
            });

            let snapshot = await executeChapterSegment(
              effectiveArtifacts,
              resumedCompletedNodes,
              !!options?.enhancedCandidateOnly,
              options?.enhancedOriginalRunId ?? resumeState.prePersistedRunningRunId,
            );
            if (
              !options?.enhancedCandidateOnly &&
              ['error', 'blocked'].includes(snapshot.status) &&
              !snapshot.artifacts.native_manual_pre_extraction_landing
            ) {
              const author = options?.nativeOperation?.manual ?? options?.nativeOperation?.original;
              if (author) {
                snapshot = await runErrorEnhancedChapterFallback({
                  ctx,
                  chapterEnhanced,
                  parentSessionId,
                  projectPath: childSession.projectPath,
                  snapshot,
                  author,
                  signal,
                  requirement,
                  nowISO,
                  originalCandidateArtifacts,
                  chainNodeIds: chainNodes.map((node) => node.id),
                  routeRole: chainRoles.route,
                  operation,
                  executeChapterSegment,
                });
              }
            }
            pausePublishedDerivedFailure(snapshot);
            const terminalStage =
              resolveCheckpointStage(chainNodes, snapshot.currentNodeId) ?? 'final';
            persistChainSnapshot(parentSessionId, terminalStage, snapshot);
            await persistDurableChainCheckpoint(
              parentSessionId,
              terminalStage,
              snapshot,
              childSession.id,
            );
            persistChainModelHistory(snapshot.runId, snapshot.status);
            const terminalError =
              snapshot.status === 'error'
                ? formatConciseSentinelError(snapshot.errors?.filter(Boolean).join('；'))
                : undefined;
            onNodeDone?.(
              CHAIN_RUN_SENTINEL_NODE_ID,
              snapshot.status,
              deriveSentinelPauseKind(chainNodes, snapshot),
              terminalError ? { error: terminalError } : undefined,
            );
            const pauseHint =
              snapshot.status === 'paused' && snapshot.escalatePause !== true
                ? { pausedStage: resolveCheckpointStage(chainNodes, snapshot.currentNodeId) }
                : undefined;
            try {
              await flushSessionTranscript(childSession.id);
            } catch (flushErr) {
              logger.warn(
                {
                  sessionId: childSession.id,
                  err: flushErr instanceof Error ? flushErr.message : String(flushErr),
                },
                'chain child transcript flush at terminal failed (messages stay append-durable; outbox reconciles)',
              );
            }
            return { content: JSON.stringify(summarizeRunSnapshot(snapshot, pauseHint)) };
          } catch (err) {
            const isAborted =
              err instanceof ChainAbortedError || isAbortError(err) || signal.aborted;
            const abortSource = callerSignal.aborted
              ? 'caller-signal'
              : checkpointClaim?.abort.aborted
                ? 'checkpoint-claim'
                : signal.aborted
                  ? 'merged-signal'
                  : 'error-throw';
            const abortReason =
              signal.reason !== undefined
                ? String(signal.reason)
                : err instanceof Error && err.message
                  ? err.message
                  : undefined;
            persistChainModelHistory(emitterState.chainRunId, isAborted ? 'aborted' : 'error');
            if (err instanceof ChainAbortedError) {
              if (
                err.snapshot.resumable === true &&
                runState.getChainSnapshot(parentSessionId)?.status !== 'aborted'
              ) {
                const abortStage =
                  (chainNodes
                    ? resolveCheckpointStage(chainNodes, err.snapshot.currentNodeId)
                    : undefined) ?? 'draft';
                persistChainSnapshot(parentSessionId, abortStage, err.snapshot);
                try {
                  await persistDurableChainCheckpoint(
                    parentSessionId,
                    abortStage,
                    err.snapshot,
                    childSession.id,
                  );
                } catch {
                  err.snapshot.errors = [
                    ...(err.snapshot.errors ?? []),
                    'chapter-abort-checkpoint-failed',
                  ];
                }
              }
              logger.warn(
                {
                  sessionId: parentSessionId,
                  currentNodeId: err.snapshot.currentNodeId,
                  resumable: err.snapshot.resumable === true,
                  abortSource,
                  ...(chainNodes && err.snapshot.currentNodeId
                    ? { stage: resolveCheckpointStage(chainNodes, err.snapshot.currentNodeId) }
                    : {}),
                  ...(abortReason !== undefined ? { reason: abortReason } : {}),
                },
                'chapter chain aborted',
              );
              onNodeDone?.(CHAIN_RUN_SENTINEL_NODE_ID, err.snapshot.status);
              try {
                await flushSessionTranscript(childSession.id);
              } catch (flushErr) {
                logger.warn(
                  {
                    sessionId: childSession.id,
                    err: flushErr instanceof Error ? flushErr.message : String(flushErr),
                  },
                  'chain child transcript flush at abort failed (messages stay append-durable; outbox reconciles)',
                );
              }
              return { content: JSON.stringify(summarizeRunSnapshot(err.snapshot)) };
            }
            if (isAborted) {
              logger.warn(
                {
                  sessionId: parentSessionId,
                  abortSource,
                  ...(abortReason !== undefined ? { reason: abortReason } : {}),
                },
                'chapter chain aborted',
              );
              onNodeDone?.(CHAIN_RUN_SENTINEL_NODE_ID, 'aborted');
              await flushSessionTranscript(childSession.id).catch(() => {});
              return {
                content: JSON.stringify({
                  status: 'aborted',
                  errors: [],
                } satisfies RunSnapshotSummary),
              };
            }
            const conciseError = formatConciseSentinelError(err);
            onNodeDone?.(
              CHAIN_RUN_SENTINEL_NODE_ID,
              'error',
              undefined,
              conciseError ? { error: conciseError } : undefined,
            );
            throw err;
          } finally {
            getDurableRunBridge()?.unbindChainEffectScope({ childSessionId: childSession.id });
          }
        },
      });
      let holdsPause = false;
      try {
        const dispatched = await dispatchedPromise;
        const summary = JSON.parse(dispatched.result.content) as RunSnapshotSummary;
        holdsPause = summary.status === 'paused';
        const keepUnsealedForResume = holdsPause || summary.resumable === true;
        if (!keepUnsealedForResume) {
          await sealDurableChainRun(parentSessionId, summary.status);
        }
        return summary;
      } catch (err) {
        const isAborted = isAbortError(err) || signal.aborted;
        await sealDurableChainRun(parentSessionId, isAborted ? 'aborted' : 'error');
        throw err;
      } finally {
        inFlightChainSessions.delete(parentSessionId);
        await chapterOps.releaseChapterSnapshotClaim(parentSessionId);
        if (!holdsPause) releaseChainGuard();
      }
    },
  };

  return { methods };
}
