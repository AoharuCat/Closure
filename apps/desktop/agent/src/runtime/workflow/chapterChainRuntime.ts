import { isChapterFinalLandingReady } from '@closure/shared-contracts/server';
import { getSession, loadSession, flushSessionTranscript } from '../../agent/session';
import { loadSessionMeta } from '../../agent/persistence';
import { runWithInChainReadonlyLoopRunner } from '../../nodes/revision-optimizer-node';
import { logger } from '../../logger';
import { getDurableRunBridge } from '../durableRunBridge';
import { updateChainModelHistory } from '../chainModelHistory';
import {
  readNativeChapterModelFacts,
  createNativeChapterOperation,
  runWithNativeChapterEnhancedAttempt,
  runWithNativeChapterOperation,
  NATIVE_CHAPTER_OPERATION,
} from '../../nodes/native-chapter-operation';
import {
  extractChapterRuleOverrides,
  loadProjectWritingRulesSync,
} from '../../writing-rules/projectRulesLoader';
import { resolveAdultModelRoutingHint } from '../../writing-rules/welfareAndIntimacyCompiler';
import type { ModelRef, PiNativeOperationRef, SlotAssignment } from '@closure/shared-contracts';
import type { ToolResult } from '../../types';
import {
  CHAIN_CONSULTATION_BUDGET_ARTIFACT_KEY,
  createChainConsultationBudget,
  PREWRITE_DIRECTOR_RESOLUTION_ARTIFACT_KEY,
  snapshotChainConsultationBudget,
  withChainConsultationContext,
} from '../../tool/chain-consultation-tools';
import { assignmentModelRef, resolveTaskModel } from '../taskModelRouting';
import {
  runChain,
  summarizeRunSnapshot,
  resolveCheckpointStage,
  NATIVE_CHAIN_EXECUTION_KEY,
} from '../chainRunner';
import { createStandardChapterChainNodes } from '../../nodes/chapter-chain';
import { writeDraftCheckpointArchive } from '../../nodes/writer-node';
import { applyEditedDraft, resolveEpisodeId } from '../../nodes/chapter-nodes';
import { OPTIMIZER_FAILED_KEY } from '../../nodes/revision-optimizer-node';
import {
  blockedChainNodeArtifactLine,
  chainNodeArtifactRoleOf,
  emitChainNodeArtifactFor,
  type ChainNodeArtifactEmit,
} from '../../nodes/chain-node-artifact';
import {
  ChainAbortedError,
  CHAIN_RUN_ACTIVE_ERROR_PREFIX,
  decideCheckpointPause,
  type RunSnapshot,
  type RunSnapshotSummary,
} from '../../contracts/run';
import {
  CHAIN_RUN_SENTINEL_NODE_ID,
  type ChainNodeDonePauseKind,
  type ChainToolEventData,
  type ModelFallbackEventData,
} from '../../types';
import {
  activeChainByProject,
  deriveSentinelPauseKind,
  isAbortError,
  nextChainNodeSeq,
  peekChainNodeSeq,
  persistSession,
} from './eventsAndGuards';
import type { ChapterCheckpointsAndOperations } from './chapterCheckpointsAndOperations';
import type { ChapterEnhancedAndRestorers } from './chapterEnhancedAndRestorers';
import type { NativeDialogueBridge } from './nativeDialogueBridge';
import {
  resolveRuntimePostWriteConfig,
  wrapChapterChainPostWriteNode,
  type PreChainDirectState,
} from './chapterChainPostWriteRuntime';
import type { WorkflowRuntime, WorkflowRuntimeContext } from './types';

const LEGACY_COMPACT_NODE_ALIASES: Record<string, string> = {
  'brief-plan': 'brief-compiler-node',
  'draft-write': 'draft-writer-agent',
  'revision-guard': 'revision-guard-agent',
  'deterministic-lint': 'lint-node',
  'quality-review': 'multi-review-agent',
  'route-decide': 'route-agent',
};

export function createChapterChainRuntime(
  ctx: WorkflowRuntimeContext,
  bridge: NativeDialogueBridge,
  chapterOps: ChapterCheckpointsAndOperations,
  chapterEnhanced: ChapterEnhancedAndRestorers,
) {
  const {
    options,
    generateImpl,
    runState,
    nativeDialogue,
    chapterOperations,
    chapterCheckpointRefs,
    chapterCheckpointClaims,
    chapterAuthorReplans,
    chapterOperationControls,
    inFlightChainSessions,
    runtime,
  } = ctx;
  const { requireNativeDialogue, makeChainNativeLoopFactory, makeInChainReadonlyLoopRunner } =
    bridge;
  const {
    persistChainSnapshot,
    persistDurableChainCheckpoint,
    loadChapterSnapshot,
    claimChapterSnapshot,
    sealDurableChainRun,
  } = chapterOps;
  const {
    isChapterSafetyRefusalCause,
    prepareChapterEnhanced,
    chapterSegmentCandidate,
    applyPublishedChapter,
    runDeterministicPostEnhancedLint,
    chapterRevisionInputs,
    chapterEnhancedConsumer,
  } = chapterEnhanced;

  const methods: Pick<WorkflowRuntime, 'runChapterChain'> = {
    async runChapterChain(parentSessionId, initialArtifacts, options) {
      const requirement = options?.requirement ?? '';
      let signal = options?.abort ?? new AbortController().signal;
      const onAccept = options?.onAccept;
      const nowISO = options?.nowISO ?? new Date().toISOString();
      const checkpointMode = options?.mode;

      const emitChainEvent = options?.emitChainEvent;
      let chainRunId: string | undefined;
      let chainHistoryArtifacts: Record<string, unknown> | undefined;
      let chainHistoryProjectPath: string | undefined;
      const persistChainModelHistory = (runId: string | undefined, status = 'running'): void => {
        if (!runId || !chainHistoryArtifacts || !chainHistoryProjectPath) return;
        let owner = getSession(parentSessionId);
        if (!owner) {
          // Display projection may outlive the LRU entry; reload only this original persisted owner.
          try {
            const saved = loadSessionMeta(chainHistoryProjectPath, parentSessionId);
            if (
              !saved ||
              saved.id !== parentSessionId ||
              saved.projectPath !== chainHistoryProjectPath ||
              typeof saved.agentName !== 'string' ||
              !saved.agentName ||
              typeof saved.status !== 'string' ||
              !Array.isArray(saved.children) ||
              !saved.children.every((id) => typeof id === 'string') ||
              !Number.isFinite(saved.createdAt) ||
              !Number.isFinite(saved.updatedAt)
            ) {
              throw new Error('chain-model-history:owner-unavailable');
            }
            owner = loadSession(parentSessionId, chainHistoryProjectPath);
          } catch {
            throw new Error('chain-model-history:owner-unavailable');
          }
        }
        if (
          !owner ||
          owner.id !== parentSessionId ||
          owner.projectPath !== chainHistoryProjectPath
        ) {
          throw new Error('chain-model-history:owner-unavailable');
        }
        const facts = readNativeChapterModelFacts(chainHistoryArtifacts);
        updateChainModelHistory(owner, {
          projectPath: chainHistoryProjectPath,
          sessionId: parentSessionId,
          runId,
          status,
          updatedAt: Date.now(),
          modelSelections: facts.modelSelections.filter((fact) => fact.runId === runId),
          modelFallbacks: facts.modelFallbacks.filter((fact) => fact.runId === runId),
        });
        persistSession(owner);
      };
      const runSeqCache = new Map<string, number>();
      const runSeqAssigned = new Set<string>();
      const onNodeDelta = emitChainEvent
        ? (data: {
            nodeId: string;
            role: string;
            phase?: string;
            channel?: 'text' | 'reasoning';
            messageId: string;
            delta: string;
          }) => {
            if (!runSeqAssigned.has(data.nodeId)) {
              runSeqAssigned.add(data.nodeId);
              runSeqCache.set(data.nodeId, nextChainNodeSeq(parentSessionId, data.nodeId));
            }
            emitChainEvent({
              type: 'chain-delta',
              data: {
                ...data,
                ...(chainRunId ? { runId: chainRunId } : {}),
                seq: runSeqCache.get(data.nodeId) ?? 0,
              },
            });
          }
        : undefined;
      const onNodeDone = emitChainEvent
        ? (nodeId: string, status: string, pauseKind?: ChainNodeDonePauseKind) => {
            emitChainEvent({
              type: 'chain-node-done',
              data: {
                nodeId,
                status,
                ...(chainRunId ? { runId: chainRunId } : {}),
                ...(pauseKind === undefined ? {} : { pauseKind }),
              },
            });
          }
        : undefined;
      const onChainModelFallback = emitChainEvent
        ? (data: ModelFallbackEventData) => {
            persistChainModelHistory(data.runId ?? chainRunId);
            emitChainEvent({
              type: 'model-fallback',
              data: {
                ...data,
                ...((data.runId ?? chainRunId) ? { runId: data.runId ?? chainRunId } : {}),
              },
            });
          }
        : undefined;
      const onChainToolCall = emitChainEvent
        ? (data: ChainToolEventData) => {
            emitChainEvent({
              type: 'chain-tool',
              data: {
                ...data,
                ...((data.runId ?? chainRunId) ? { runId: data.runId ?? chainRunId } : {}),
              },
            });
          }
        : undefined;
      const onNodeArtifact: ChainNodeArtifactEmit | undefined = emitChainEvent
        ? (data) => {
            emitChainEvent({
              type: 'chain-node-artifact',
              data: {
                ...data,
                ...(chainRunId ? { runId: chainRunId } : {}),
                seq: peekChainNodeSeq(parentSessionId, data.nodeId),
              },
            });
          }
        : undefined;
      const onNodeBlocked = emitChainEvent
        ? (nodeId: string, message: string) => {
            emitChainEvent({
              type: 'chain-node-artifact',
              data: {
                nodeId,
                role: chainNodeArtifactRoleOf(nodeId),
                ...(chainRunId ? { runId: chainRunId } : {}),
                seq: peekChainNodeSeq(parentSessionId, nodeId),
                summary: blockedChainNodeArtifactLine(message),
              },
            });
          }
        : undefined;
      const onVerdictOverwritten =
        emitChainEvent && onNodeArtifact
          ? (nodeId: string, run: RunSnapshot, result: { stateKey: string; artifact: unknown }) => {
              emitChainNodeArtifactFor(nodeId, run, result, onNodeArtifact);
            }
          : undefined;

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
      /** finally 释放（holder 匹配才删——别误删重入期间他人接棒的持有）。 */
      const releaseChainGuard = (): void => {
        if (guardProjectPath && activeChainByProject.get(guardProjectPath) === parentSessionId) {
          activeChainByProject.delete(guardProjectPath);
        }
      };

      let resumedCompletedNodes: string[] | undefined;
      let resumeArtifacts: Record<string, unknown> | undefined;
      let redoFeedback: string | undefined;
      let redoRevisionIntent: import('@closure/shared-contracts').RevisionIntent | undefined;
      let redoGuardOverride: 'force-accept' | undefined;
      const wantResume = options?.resume?.fromSnapshot || Boolean(options?.redo);
      try {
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
          if (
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
              if (
                !chapterCheckpointClaims.has(parentSessionId) ||
                authorReplan.runId !== snap.runId
              )
                throw new Error('native-chapter-author-run-mismatch');
              resumeArtifacts = {
                ...resumeArtifacts,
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
            // degrade（从头跑）+ redo feedback：feedback 仍生效（从头跑的 draft-writer 收到 {{revisionFeedback}}）。
            if (options?.redo?.feedback) redoFeedback = options.redo.feedback;
            if (options?.redo?.revisionIntent) {
              logger.warn(
                { sessionId: parentSessionId },
                'chapter chain redo: degrade path drops revisionIntent (no previous draft for splice) — feedback-only',
              );
            }
          }
        }
      } catch (error) {
        chapterCheckpointClaims.delete(parentSessionId);
        inFlightChainSessions.delete(parentSessionId);
        releaseChainGuard();
        throw error;
      }
      const checkpointClaim = chapterCheckpointClaims.get(parentSessionId);
      if (checkpointClaim) signal = AbortSignal.any([signal, checkpointClaim.abort]);

      const dispatchedPromise = runtime.dispatchSubagent({
        parentSessionId,
        role: 'chapter-chain',
        prompt: '',
        complete: async ({ session: childSession }) => {
          {
            const bridge = getDurableRunBridge();
            const projectPath = getSession(parentSessionId)?.projectPath;
            if (bridge && projectPath) {
              try {
                await bridge.bindChainEffectScope({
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
            chainHistoryArtifacts = operationArtifacts;
            chainHistoryProjectPath = childSession.projectPath;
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
            const claim = chapterCheckpointClaims.get(parentSessionId);
            if (claim) operation.bindCheckpointAbort(claim.abort);
            if (options?.nativeOperation)
              chapterOperationControls.set(parentSessionId, options.nativeOperation);
            chapterOperations.set(parentSessionId, operation);
            let preChainDirect: PreChainDirectState | undefined;
            let preChainDirectExecuted = false;
            if (
              !wantResume &&
              !options?.enhancedCandidateOnly &&
              nativeDialogue?.prepareNativeEnhancedChapter
            ) {
              const preOp: PiNativeOperationRef | undefined = options?.nativeOperation?.manual
                ? { ...options.nativeOperation.manual.operation }
                : options?.nativeOperation?.original?.sessionId
                  ? {
                      projectPath: childSession.projectPath,
                      sessionId: options.nativeOperation.original.sessionId,
                      originalRequestId: options.nativeOperation.original.originalRequestId,
                    }
                  : undefined;
              const preTarget = operationArtifacts.native_enhanced_chapter_target as
                | { chapterId?: string; title?: string }
                | undefined;
              const preEpisodeId = resolveEpisodeId(operationArtifacts.chapter_brief_input);
              const preWritingRules = loadProjectWritingRulesSync(
                childSession.projectPath,
                operationArtifacts,
              );
              const preChapterOverrides = extractChapterRuleOverrides(operationArtifacts, {
                projectPath: childSession.projectPath,
                chapterId: preTarget?.chapterId,
                episodeId: preEpisodeId,
              });
              const preRoutingHint = preWritingRules
                ? resolveAdultModelRoutingHint(
                    preWritingRules,
                    preChapterOverrides?.distributionPolicy,
                    assignmentModelRef(resolveTaskModel('writer-draft'))?.modelId,
                  )
                : undefined;
              if (preRoutingHint?.warningTag) {
                logger.warn(
                  {
                    sessionId: parentSessionId,
                    chapterId: preTarget?.chapterId,
                    warningTag: preRoutingHint.warningTag,
                  },
                  'chapter chain precheck: high-refusal commercial model detected for adult-unlocked chapter',
                );
              }
              const prePromptText = [
                requirement,
                typeof operationArtifacts.settings_context === 'string'
                  ? operationArtifacts.settings_context
                  : '',
                operationArtifacts.chapter_brief_input
                  ? JSON.stringify(operationArtifacts.chapter_brief_input)
                  : '',
                preRoutingHint?.requiresLowRefusalModel
                  ? '[r18] adult_native_r18 internal_unlocked'
                  : '',
              ]
                .filter(Boolean)
                .join('\n');
              if (preOp) {
                try {
                  const probe = await nativeDialogue.prepareNativeEnhancedChapter({
                    operation: preOp,
                    goalKey: `chapter:${JSON.stringify({ sessionId: parentSessionId, runId: 'precheck' })}`,
                    family: operationArtifacts.revision_intent ? 'revise' : 'write',
                    chapterId: preTarget?.chapterId ?? preEpisodeId ?? '',
                    runId: 'precheck',
                    preChainDirectCheck: {
                      promptText: prePromptText,
                      ...(preEpisodeId ? { episodeId: preEpisodeId } : {}),
                    },
                  });
                  if (probe?.directTrigger) {
                    preChainDirect = {
                      directTrigger: true,
                      ...(probe.directModelRef ? { directModelRef: probe.directModelRef } : {}),
                      ...(probe.directAttempt ? { directAttempt: probe.directAttempt } : {}),
                    };
                  }
                } catch (err) {
                  if (isAbortError(err) || signal.aborted) throw err;
                  // Ignore pre-check when test/stub ports do not support preChainDirectCheck.
                }
              }
            }
            const effectiveTaskModelResolver = (
              slot: Parameters<typeof resolveTaskModel>[0],
            ): SlotAssignment | undefined => {
              if (
                slot === 'writer-draft' &&
                preChainDirect?.directTrigger &&
                preChainDirect.directModelRef
              ) {
                return {
                  keyId: preChainDirect.directModelRef.keyId,
                  modelId: preChainDirect.directModelRef.modelId,
                };
              }
              return resolveTaskModel(slot);
            };
            const { projectPostWriteDepth, postWriteMode, postWriteBudgetPolicy } =
              await resolveRuntimePostWriteConfig({
                operationArtifacts,
                optionsPostWriteMode: options?.postWriteMode,
                optionsProjectPostWriteDepth: options?.projectPostWriteDepth,
                optionsPostWriteBudgetPolicy: options?.postWriteBudgetPolicy,
                wantResume: Boolean(wantResume),
                projectPath: childSession.projectPath,
              });
            const standardChain = createStandardChapterChainNodes(
              operation.generate,
              effectiveTaskModelResolver,
              childSession,
              signal,
              onNodeDelta,
              onChainModelFallback,
              onNodeArtifact,
              onChainToolCall,
              makeChainNativeLoopFactory(childSession, operation),
              {
                postWriteMode,
                ...(projectPostWriteDepth ? { projectPostWriteDepth } : {}),
                ...(postWriteBudgetPolicy ? { postWriteBudgetPolicy } : {}),
              },
            );
            chainNodes = standardChain.chain;
            const { loops: chainLoops, roles: chainRoles } = standardChain;
            chainNodes = chainNodes.map((def) => {
              if (
                def.id === chainRoles.draftWriter &&
                preChainDirect?.directTrigger &&
                !options?.enhancedCandidateOnly
              ) {
                return {
                  ...def,
                  node: {
                    ...def.node,
                    async run(input) {
                      let attempt = preChainDirect?.directAttempt;
                      if (nativeDialogue?.prepareNativeEnhancedChapter) {
                        const boundOp = await operation.checkpointOperation();
                        if (boundOp) {
                          const preTarget = input.run.artifacts.native_enhanced_chapter_target as
                            | { chapterId?: string }
                            | undefined;
                          const preEpisodeId = resolveEpisodeId(
                            input.run.artifacts.chapter_brief_input,
                          );
                          const prePromptText = [
                            requirement,
                            typeof input.run.artifacts.settings_context === 'string'
                              ? input.run.artifacts.settings_context
                              : '',
                            input.run.artifacts.chapter_brief_input
                              ? JSON.stringify(input.run.artifacts.chapter_brief_input)
                              : '',
                          ]
                            .filter(Boolean)
                            .join('\n');
                          try {
                            const boundProbe = await nativeDialogue.prepareNativeEnhancedChapter({
                              operation: boundOp,
                              goalKey: `chapter:${JSON.stringify({ sessionId: parentSessionId, runId: input.run.runId })}`,
                              family: input.run.artifacts.revision_intent ? 'revise' : 'write',
                              chapterId: preTarget?.chapterId ?? preEpisodeId ?? '',
                              runId: input.run.runId,
                              preChainDirectCheck: {
                                promptText: prePromptText,
                                ...(preEpisodeId ? { episodeId: preEpisodeId } : {}),
                              },
                            });
                            if (boundProbe?.directAttempt) attempt = boundProbe.directAttempt;
                          } catch (err) {
                            if (isAbortError(err) || signal.aborted) throw err;
                            // Keep pre-chain attempt when isolated test stub omits bound precheck.
                          }
                        }
                      }
                      preChainDirectExecuted = true;
                      return attempt
                        ? runWithNativeChapterEnhancedAttempt('writer-draft', attempt, () =>
                            def.node.run(input),
                          )
                        : def.node.run(input);
                    },
                  },
                };
              }
              return wrapChapterChainPostWriteNode(def, {
                parentSessionId,
                childSessionId: childSession.id,
                projectPath: childSession.projectPath,
                signal,
                worldMergeNodeId: chainRoles.worldMerge,
                postWriteBudgetPolicy,
                preChainDirect,
                nativeDialogue,
                operation,
                effectiveTaskModelResolver,
                onNodeDelta,
                isChapterSafetyRefusalCause,
                persistChainSnapshot,
                persistDurableChainCheckpoint,
              });
            });
            const baseArtifacts = operationArtifacts;
            let effectiveArtifacts = baseArtifacts;
            if (redoFeedback) {
              effectiveArtifacts = { ...effectiveArtifacts, revision_feedback: redoFeedback };
            }
            if (redoRevisionIntent) {
              effectiveArtifacts = { ...effectiveArtifacts, revision_intent: redoRevisionIntent };
            }
            if (redoGuardOverride) {
              effectiveArtifacts = {
                ...effectiveArtifacts,
                revision_guard_override: redoGuardOverride,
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
              !redoRevisionIntent &&
              !redoGuardOverride &&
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
            if (!options?.redo) {
              const suspended = (
                effectiveArtifacts['research_brief'] as { suspended?: unknown } | undefined
              )?.suspended;
              if (
                suspended !== undefined &&
                resumedCompletedNodes?.includes(chainRoles.draftWriter)
              ) {
                resumedCompletedNodes = resumedCompletedNodes.filter(
                  (id) => id !== chainRoles.draftWriter,
                );
                logger.warn(
                  { sessionId: parentSessionId },
                  'chapter chain resume: suspension pause + continue → forced redo draft-writer（挂起无正文可续，重查重写是唯一合法继续形态）',
                );
              }
            }
            if (
              !resumedCompletedNodes?.includes(chainRoles.draftWriter) &&
              (effectiveArtifacts['research_brief'] as { suspended?: unknown } | undefined)
                ?.suspended !== undefined
            ) {
              const { suspended: _stale, ...restBrief } = effectiveArtifacts[
                'research_brief'
              ] as Record<string, unknown>;
              void _stale;
              effectiveArtifacts = { ...effectiveArtifacts, research_brief: restBrief };
              logger.info(
                { sessionId: parentSessionId },
                'chapter chain redo: cleared stale research_brief.suspended（悬挂态与重跑互斥——防 presence 判定再 pause 成环）',
              );
            }
            let archivedDraftArtifact: unknown;
            if (options?.retryDerived) {
              const saved = runState.getChainSnapshot(parentSessionId);
              const route = chainNodes.findIndex((node) => node.id === chainRoles.route);
              const derivedIds = new Set(chainNodes.slice(route + 1).map((node) => node.id));
              const landing = effectiveArtifacts.native_manual_pre_extraction_landing as
                | { result?: import('../../types').ToolResult }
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
              // Keep the original loop controls. runChain skips the completed
              // prefix; removing its definitions would conflict with native loops.
              const native = effectiveArtifacts[NATIVE_CHAIN_EXECUTION_KEY] as
                | { nodes: Record<string, { attempt: number; completed: boolean }> }
                | undefined;
              const failed = native?.nodes[saved.currentNodeId];
              // An explicit retry is a new attempt under the same native original
              // and budget. Crash delivery continues to reuse its existing attempt.
              if (failed && !failed.completed) failed.attempt += 1;
            }
            const nodesForRun = chainNodes;
            const originalCandidateArtifacts = structuredClone(effectiveArtifacts);
            const pausePublishedDerivedFailure = (snapshot: RunSnapshot) => {
              const landing = snapshot.artifacts.native_manual_pre_extraction_landing as
                | { result?: import('../../types').ToolResult }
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
                runChildAgent: async (
                  args: import('../../tool/chain-consultation-tools').ChainConsultationChildRunArgs,
                ) => {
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
                    makeInChainReadonlyLoopRunner(childSession, operation),
                    async () => {
                      const alreadyResumedPrewrite =
                        Boolean(options?.enhancedCandidateOnly) ||
                        (Boolean(options?.resume?.fromSnapshot) &&
                          (artifacts[PREWRITE_DIRECTOR_RESOLUTION_ARTIFACT_KEY] !== undefined ||
                            (completed !== undefined && completed.length > 0)));
                      if (options?.beforeDagStart && !alreadyResumedPrewrite) {
                        await options.beforeDagStart({ artifacts });
                      }
                      return runChain(
                        {
                          chain: nodesForRun,
                          initialArtifacts: artifacts,
                          onRunStarted: (run) => {
                            activeChainRun = run;
                            syncBudget();
                            if (fixedRunId) run.runId = fixedRunId;
                            chainRunId = run.runId;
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
                            // Abort closeout is metadata only, including when its receipt
                            // arrives after the runner's finite wait. Never retry a failed
                            // draft archive or decide another pause after cancellation.
                            if (snap.status === 'aborted' || signal.aborted)
                              return { action: 'continue' };
                            // Persist draft archive before pause decision so auto-mode drafts are also backed up.
                            if (stage === 'draft') {
                              const draft = snap.artifacts['draft.initial'] as
                                | { text?: unknown }
                                | undefined;
                              if (draft && draft !== archivedDraftArtifact) {
                                const episodeId = resolveEpisodeId(
                                  snap.artifacts['chapter_brief_input'],
                                );
                                const draftText = typeof draft.text === 'string' ? draft.text : '';
                                const file = await writeDraftCheckpointArchive(
                                  childSession.projectPath,
                                  episodeId,
                                  draftText,
                                );
                                if (file) {
                                  archivedDraftArtifact = draft;
                                  logger.info(
                                    { sessionId: parentSessionId, episodeId, file },
                                    'chapter chain: draft checkpoint 草稿已落章档案（审阅卡只是视图，正文不随卡片蒸发）',
                                  );
                                }
                              }
                            }
                            // A pre-cancel archive may finish, but cannot release a pause
                            // or any successor decision after Stop arrived during its await.
                            if (snap.status === 'aborted' || signal.aborted)
                              return { action: 'continue' };
                            // An authorized final saves exactly the accepted full candidate before E reads its bytes.
                            // This running checkpoint and body receipt do not complete the chain.
                            const author =
                              options?.nativeOperation?.manual ??
                              options?.nativeOperation?.original;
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
                              const deliveryMode: 'execution' | 'discussion-candidate' =
                                workbenchState === 'execution'
                                  ? 'execution'
                                  : 'discussion-candidate';
                              const accepted = onAccept?.(snap, { nowISO });
                              if (!accepted || !('chapterId' in accepted))
                                throw new Error(
                                  'native-manual-chapter-final-candidate-unavailable',
                                );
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
                              snap.artifacts.chapter_accept = accepted;
                              if (deliveryMode === 'execution' && !isChapterFinalLandingReady(snap))
                                throw new Error('native-manual-chapter-final-checkpoint-unready');
                              persistChainSnapshot(parentSessionId, stage, snap);
                              await persistDurableChainCheckpoint(
                                parentSessionId,
                                stage,
                                snap,
                                childSession.id,
                              );
                              const enhanced = await prepareChapterEnhanced(
                                snap,
                                parentSessionId,
                                author,
                                signal,
                                requirement,
                                nowISO,
                                originalCandidateArtifacts,
                                preChainDirect?.directTrigger === true,
                                deliveryMode,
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
                                    if (attempt.strategy === 'normal' && useInitial)
                                      return accepted;
                                    if (initialDirectReused && attempt.strategy === 'tagged') {
                                      initialDirectReused = false;
                                      return accepted;
                                    }
                                    const retry = await chapterRevisionInputs(
                                      originalCandidateArtifacts,
                                      snap,
                                      enhanced,
                                    );
                                    delete retry.chapter_accept;
                                    retry[NATIVE_CHAPTER_OPERATION] =
                                      snap.artifacts[NATIVE_CHAPTER_OPERATION];
                                    // Preserve consumed consultation budget across taggedRetry runs (prevent token multiplication).
                                    if (
                                      snap.artifacts[CHAIN_CONSULTATION_BUDGET_ARTIFACT_KEY] !==
                                      undefined
                                    ) {
                                      retry[CHAIN_CONSULTATION_BUDGET_ARTIFACT_KEY] =
                                        structuredClone(
                                          snap.artifacts[CHAIN_CONSULTATION_BUDGET_ARTIFACT_KEY],
                                        );
                                    }
                                    const execution = structuredClone(
                                      snap.artifacts[NATIVE_CHAIN_EXECUTION_KEY],
                                    ) as {
                                      nodes: Record<
                                        string,
                                        { attempt: number; completed: boolean }
                                      >;
                                      loops: Record<string, { count: number }>;
                                    };
                                    for (const node of Object.values(execution.nodes)) {
                                      node.attempt += 1;
                                      node.completed = false;
                                    }
                                    for (const loop of Object.values(execution.loops))
                                      loop.count = 0;
                                    retry[NATIVE_CHAIN_EXECUTION_KEY] = execution;
                                    retry.native_enhanced_chapter = enhanced;
                                    retry.native_enhanced_chapter_normal_inputs =
                                      originalCandidateArtifacts;
                                    const next = await executeChapterSegment(
                                      retry,
                                      undefined,
                                      true,
                                      snap.runId,
                                    );
                                    operation.assertNoNativeFailure();
                                    const candidate = chapterSegmentCandidate(next);
                                    // Keep the original runner's execution object: E continues in this same runner.
                                    const originalExecution = snap.artifacts[
                                      NATIVE_CHAIN_EXECUTION_KEY
                                    ] as Record<string, unknown>;
                                    Object.assign(
                                      originalExecution,
                                      next.artifacts[NATIVE_CHAIN_EXECUTION_KEY],
                                    );
                                    Object.assign(snap.artifacts, next.artifacts, {
                                      [NATIVE_CHAIN_EXECUTION_KEY]: originalExecution,
                                      chapter_accept: accepted,
                                    });
                                    snap.status = 'running';
                                    snap.currentNodeId = chainRoles.route;
                                    runState.setChainSnapshot(parentSessionId, snap);
                                    return candidate;
                                  },
                                  accepted,
                                );
                                const result = await nativeDialogue!.runNativeEnhancedGoal!(
                                  {
                                    ...enhanced.input,
                                    abort: signal,
                                    validateSource: () =>
                                      operation.checkpointOperation().then(() => {}),
                                  },
                                  consumer,
                                );
                                if (!result.view.completed) return { action: 'pause' };
                                if (deliveryMode === 'execution') {
                                  if (!snap.artifacts.native_manual_pre_extraction_landing)
                                    throw new Error('native-enhanced-chapter-publication-unproved');
                                } else {
                                  if (
                                    !snap.artifacts.native_enhanced_discussion_candidate &&
                                    result.data
                                  ) {
                                    const mergedContent =
                                      enhanced.selectionRevise &&
                                      typeof result.data.replacement === 'string'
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
                                      candidate: (
                                        snap.artifacts
                                          .chapter_accept as import('@closure/shared-contracts').ChapterAcceptArtifact
                                      ).candidate,
                                      recordedAt: new Date().toISOString(),
                                    };
                                    persistChainSnapshot(parentSessionId, stage, snap);
                                    await persistDurableChainCheckpoint(
                                      parentSessionId,
                                      stage,
                                      snap,
                                      childSession.id,
                                    );
                                  }
                                  // Discussion mode delivers a pending PatchReview candidate; pause for human review.
                                  return { action: 'pause' };
                                }
                                return decideCheckpointPause(stage, snap, checkpointMode);
                              }
                              if (deliveryMode === 'execution') {
                                const createPlan = snap.artifacts.chapter_creation_plan as
                                  | NonNullable<
                                      ReturnType<
                                        typeof import('@closure/shared-contracts').planAutoCreateChapter
                                      >
                                    >
                                  | undefined;
                                const episode = (
                                  snap.artifacts.chapter_brief_input as
                                    | { episodeId?: string }
                                    | undefined
                                )?.episodeId;
                                const result = await runtime.landChapterCandidate(
                                  parentSessionId,
                                  accepted,
                                  author,
                                  signal,
                                  createPlan,
                                  episode,
                                );
                                if (
                                  result.metadata?.type !== 'workbench-chapter-landed' ||
                                  result.metadata.applied !== true
                                )
                                  throw new Error('native-manual-chapter-final-landing-unproved');
                                snap.artifacts.native_manual_pre_extraction_landing = {
                                  candidate: accepted,
                                  result,
                                };
                                persistChainSnapshot(parentSessionId, stage, snap);
                                await persistDurableChainCheckpoint(
                                  parentSessionId,
                                  stage,
                                  snap,
                                  childSession.id,
                                );
                              }
                            }
                            return decideCheckpointPause(stage, snap, checkpointMode);
                          },
                          onStepPersist: async (snap) => {
                            // A published body's failed E cursor is one paused checkpoint.
                            // Do not first persist resumable error, then rewrite a paused owner.
                            if (snap.status === 'error') pausePublishedDerivedFailure(snap);
                            const stepStage =
                              (chainNodes
                                ? resolveCheckpointStage(chainNodes, snap.currentNodeId)
                                : undefined) ?? 'draft';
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
                        {
                          generate: generateImpl,
                          sessionContext: childSession,
                          signal,
                        },
                      );
                    },
                  ),
                ),
              );
            };
            let snapshot = await executeChapterSegment(
              effectiveArtifacts,
              resumedCompletedNodes,
              !!options?.enhancedCandidateOnly,
              options?.enhancedOriginalRunId,
            );
            if (
              !options?.enhancedCandidateOnly &&
              ['error', 'blocked'].includes(snapshot.status) &&
              !snapshot.artifacts.native_manual_pre_extraction_landing
            ) {
              // Native technical failures retain their original cause; they are never content retries.
              const primarySafetyRefusal =
                isChapterSafetyRefusalCause(operation.peekNativeFailure()) ||
                (snapshot.errors?.some(isChapterSafetyRefusalCause) ?? false);
              const author = options?.nativeOperation?.manual ?? options?.nativeOperation?.original;
              const target = snapshot.artifacts.native_enhanced_chapter_target as
                | { chapterId: string; title: string }
                | undefined;
              if (author && target) {
                const fallbackWorkbenchState = (
                  await nativeDialogue?.readNativeWorkbench?.({
                    projectPath: childSession.projectPath,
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
                snapshot.artifacts.chapter_accept = fixed;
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
                if (descriptor) {
                  if (primarySafetyRefusal) {
                    operation.clearNativeFailure();
                  } else {
                    operation.assertNoNativeFailure();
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
                        return primarySafetyRefusal
                          ? { kind: 'failed', safetyRefusal: true }
                          : undefined;
                      }
                      const retry = await chapterRevisionInputs(
                        originalCandidateArtifacts,
                        current,
                        descriptor,
                      );
                      delete retry.chapter_accept;
                      retry[NATIVE_CHAPTER_OPERATION] = current.artifacts[NATIVE_CHAPTER_OPERATION];
                      if (current.artifacts[CHAIN_CONSULTATION_BUDGET_ARTIFACT_KEY] !== undefined) {
                        retry[CHAIN_CONSULTATION_BUDGET_ARTIFACT_KEY] = structuredClone(
                          current.artifacts[CHAIN_CONSULTATION_BUDGET_ARTIFACT_KEY],
                        );
                      }
                      const execution = structuredClone(
                        current.artifacts[NATIVE_CHAIN_EXECUTION_KEY],
                      ) as {
                        nodes: Record<string, { attempt: number; completed: boolean }>;
                        loops: Record<string, { count: number }>;
                      };
                      for (const node of Object.values(execution.nodes)) {
                        node.attempt += 1;
                        node.completed = false;
                      }
                      for (const loop of Object.values(execution.loops)) loop.count = 0;
                      retry[NATIVE_CHAIN_EXECUTION_KEY] = execution;
                      retry.native_enhanced_chapter = descriptor;
                      retry.native_enhanced_chapter_normal_inputs = originalCandidateArtifacts;
                      const next = await executeChapterSegment(
                        retry,
                        undefined,
                        true,
                        current.runId,
                      );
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
                          title:
                            typeof result.data.title === 'string'
                              ? result.data.title
                              : fixed.candidate.title,
                          content: result.data.content,
                        },
                      });
                      if (bodyChanged || !current.artifacts['lint_report']) {
                        await runDeterministicPostEnhancedLint(current, parentSessionId);
                      }
                    } else if (
                      !current.artifacts['lint_report'] &&
                      current.artifacts['draft.initial']
                    ) {
                      await runDeterministicPostEnhancedLint(current, parentSessionId);
                    }
                    if (
                      fallbackDeliveryMode === 'discussion-candidate' &&
                      current.artifacts.native_enhanced_discussion_candidate
                    ) {
                      current.status = 'paused';
                      current.currentNodeId = chainRoles.route;
                      snapshot = current;
                    } else {
                      const through = chainNodes.findIndex((node) => node.id === chainRoles.route);
                      snapshot = await executeChapterSegment(
                        current.artifacts,
                        chainNodes.slice(0, through + 1).map((node) => node.id),
                        false,
                        current.runId,
                      );
                    }
                  } else {
                    current.status = 'paused';
                    snapshot = current;
                  }
                }
              }
            }
            pausePublishedDerivedFailure(snapshot);
            persistChainSnapshot(
              parentSessionId,
              resolveCheckpointStage(chainNodes, snapshot.currentNodeId) ?? 'final',
              snapshot,
            );
            await persistDurableChainCheckpoint(
              parentSessionId,
              resolveCheckpointStage(chainNodes, snapshot.currentNodeId) ?? 'final',
              snapshot,
              childSession.id,
            );
            persistChainModelHistory(snapshot.runId, snapshot.status);
            onNodeDone?.(
              CHAIN_RUN_SENTINEL_NODE_ID,
              snapshot.status,
              deriveSentinelPauseKind(chainNodes, snapshot),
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
            // abort → runChain 抛 ChainAbortedError（携 snapshot）；summarize 给 status='aborted' summary
            persistChainModelHistory(
              chainRunId,
              err instanceof ChainAbortedError ? 'aborted' : 'error',
            );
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
                  ...(chainNodes && err.snapshot.currentNodeId
                    ? { stage: resolveCheckpointStage(chainNodes, err.snapshot.currentNodeId) }
                    : {}),
                  ...(signal.reason !== undefined ? { reason: String(signal.reason) } : {}),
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
        // dispatch/parse 环节 throw（链没跑到终态汇总）→ 按失败封存（best-effort，不顶替原 throw）。
        await sealDurableChainRun(parentSessionId, 'error');
        throw err;
      } finally {
        inFlightChainSessions.delete(parentSessionId);
        chapterCheckpointClaims.delete(parentSessionId);
        if (!holdsPause) releaseChainGuard();
      }
    },
  };

  return { methods };
}
