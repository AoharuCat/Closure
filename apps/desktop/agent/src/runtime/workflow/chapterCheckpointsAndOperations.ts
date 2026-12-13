import { ATLAS_READ_TOOL_IDS } from '../../tool/atlas-tools';
import { executeChapterWorkflow } from '../../tool/write-chapter';
import {
  UNIFIED_RETRIEVAL_TOOL_IDS,
  WORKBENCH_DISCUSSION_READ_TOOLS,
  WORKBENCH_EXECUTION_QUESTION_PREFIX,
  autoCreatedChapterFileContent,
  type PiNativeOperationRef,
  type WorkbenchDiscussionRequest,
} from '@closure/shared-contracts';
import { resumeManualDerivedChapterChain } from './chapterChainPostWriteRuntime';
import { isChapterFinalLandingReady } from '@closure/shared-contracts/server';
import type { NativeTurnReference, ToolResult } from '../../types';
import { executeRemoteTool } from '../../tool/remote';
import { createHash } from 'node:crypto';
import { getSession, loadSession } from '../../agent/session';
import { M2_CORE_READONLY_TOOL_IDS } from '../../agent/agentDefinitions';
import { registry } from '../../tool/registry';
import { executeChainToolCall } from '../../gateway';
import { logger } from '../../logger';
import { getDurableRunBridge } from '../durableRunBridge';
import { createNativeChapterOperation } from '../../nodes/native-chapter-operation';
import {
  applyChapterSelectionReplacement,
  type NativeEnhancedChapterDescriptor,
} from '../../nodes/native-chapter-enhanced';
import { enhancedHash } from '../enhancedGeneration/value';
import {
  WRITER_READONLY_TOOL_IDS,
  WRITER_OUTPUT_KEY,
  isWriterOutputIncomplete,
} from '../../nodes/writer-node';
import {
  projectStorySyncArtifactForReExtract,
  settleChapterOpSettingMdPatches,
} from '../../nodes/story-sync-agent/settingMdBlindSync';
import { filterToolsForPolicy, isChainConsultationTool } from '../toolPolicy';
import {
  CHAIN_COUNCIL_MEMBER_ALLOWED_TOOLS,
  CHAIN_COUNCIL_MEMBER_ROLE,
  CHAIN_RESEARCHER_ALLOWED_TOOLS,
  CHAIN_RESEARCHER_ROLE,
} from '../../tool/chain-consultation-tools';
import {
  assignmentModelRef,
  listModelPools,
  pickFromPool,
  resolveDispatchModelOverride,
  resolveTaskModelForAgent,
} from '../taskModelRouting';
import { type CheckpointStage, type RunSnapshot } from '../../contracts/run';
import { releaseActiveChainGuardForSession } from './eventsAndGuards';
import type { NativeDialogueBridge } from './nativeDialogueBridge';
import type { WorkflowRuntime, WorkflowRuntimeContext } from './types';

export function createChapterCheckpointsAndOperations(
  ctx: WorkflowRuntimeContext,
  bridge: NativeDialogueBridge,
) {
  const {
    options,
    runState,
    nativeDialogue,
    chapterOperations,
    chapterCheckpointRefs,
    chapterCheckpointClaims,
    chapterAuthorReplans,
    chapterOperationControls,
    questionChannel,
    projectToolSpecForNative,
    runtime,
  } = ctx;
  const { requireNativeDialogue } = bridge;

  const persistChainSnapshot = (
    sessionId: string,
    stage: CheckpointStage,
    snapshot: RunSnapshot,
  ): void => {
    logger.debug(
      { sessionId, stage, status: snapshot.status, nodeId: snapshot.currentNodeId },
      'chain checkpoint persisted',
    );
    runState.setChainSnapshot(sessionId, snapshot);
  };

  const persistDurableChainCheckpoint = async (
    parentSessionId: string,
    stage: CheckpointStage,
    snapshot: RunSnapshot,
    childSessionId?: string,
  ): Promise<void> => {
    if (nativeDialogue?.persistNativeChapterCheckpoint) {
      const operation = chapterOperations.get(parentSessionId);
      const session =
        getSession(parentSessionId) ??
        (operation ? loadSession(parentSessionId, operation.projectPath) : undefined);
      if (!session || !operation || session.projectPath !== operation.projectPath)
        throw new Error('native-chapter-operation:checkpoint-context-unavailable');
      const closingRun = !['running', 'paused'].includes(snapshot.status);
      const ref = await operation.checkpointOperation(closingRun);
      if (!ref) {
        if (
          snapshot.status !== 'paused' &&
          !chapterCheckpointRefs.has(parentSessionId) &&
          !chapterCheckpointClaims.has(parentSessionId)
        )
          return;
        throw new Error('native-chapter-operation:checkpoint-original-unavailable');
      }
      const checkpoint = await nativeDialogue.persistNativeChapterCheckpoint({
        projectPath: session.projectPath,
        parentSessionId,
        operation: ref,
        snapshot,
        previous: chapterCheckpointRefs.get(parentSessionId),
        claim: chapterCheckpointClaims.get(parentSessionId),
      });
      chapterCheckpointRefs.set(parentSessionId, checkpoint);
      return;
    }
    const bridge = getDurableRunBridge();
    if (!bridge) return;
    const projectPath =
      getSession(parentSessionId)?.projectPath ??
      bridge.resolveSessionProjectScope?.(parentSessionId);
    if (!projectPath) {
      logger.warn(
        { sessionId: parentSessionId, stage },
        'durable chain checkpoint skipped: session not resolvable via memory or bridge (evicted?) — durability for this chain segment is lost until next checkpoint',
      );
      return;
    }
    try {
      await bridge.persistChainCheckpoint({
        projectPath,
        parentSessionId,
        ...(childSessionId ? { childSessionId } : {}),
        stage,
        status: snapshot.status,
        snapshot,
      });
    } catch (err) {
      logger.warn(
        {
          sessionId: parentSessionId,
          stage,
          err: err instanceof Error ? err.message : String(err),
        },
        'durable chain checkpoint persist failed (chain continues; effects stay hard-stopped at gateway intent)',
      );
    }
  };

  const loadChapterSnapshot = async (
    sessionId: string,
    projectPath: string,
    expectedRunId?: string,
    forCancellation = false,
  ): Promise<RunSnapshot | undefined> => {
    const session = getSession(sessionId) ?? loadSession(sessionId, projectPath);
    if (!session || session.projectPath !== projectPath)
      throw new Error('native-chapter-operation:session-project-conflict');
    const cached = runState.getChainSnapshot(sessionId);
    if (nativeDialogue?.readNativeChapterCheckpoint) {
      const checkpoint = await nativeDialogue.readNativeChapterCheckpoint({
        projectPath,
        parentSessionId: sessionId,
        expectedRunId,
        ...(forCancellation ? { forCancellation: true as const } : {}),
      });
      if (!checkpoint) return undefined;
      if (!forCancellation && expectedRunId === undefined && !cached)
        throw new Error('native-chapter-checkpoint-expected-run-required');
      const snapshot = checkpoint.snapshot as RunSnapshot;
      chapterCheckpointRefs.set(sessionId, checkpoint.ref);
      runState.setChainSnapshot(sessionId, snapshot);
      return snapshot;
    }
    if (cached) {
      if (expectedRunId !== undefined && cached.runId !== expectedRunId)
        throw new Error('native-chapter-checkpoint-run-mismatch');
      return cached;
    }
    if (nativeDialogue) throw new Error('native-chapter-checkpoint-ports-unavailable');
    const snapshot = await getDurableRunBridge()?.loadChainSnapshotForResume({
      projectPath,
      parentSessionId: sessionId,
    });
    if (snapshot && expectedRunId !== undefined && snapshot.runId !== expectedRunId)
      throw new Error('native-chapter-checkpoint-run-mismatch');
    if (snapshot) runState.setChainSnapshot(sessionId, snapshot);
    return snapshot ?? undefined;
  };

  const claimChapterSnapshot = async (
    sessionId: string,
    projectPath: string,
    expectedRunId?: string,
  ): Promise<void> => {
    if (!nativeDialogue?.consumeNativeChapterCheckpoint) return;
    const cached = runState.getChainSnapshot(sessionId);
    if (chapterCheckpointClaims.has(sessionId)) {
      if (!cached || (expectedRunId !== undefined && cached.runId !== expectedRunId))
        throw new Error('native-chapter-checkpoint-run-mismatch');
      return;
    }
    const snapshot = await loadChapterSnapshot(sessionId, projectPath, expectedRunId);
    const checkpoint = chapterCheckpointRefs.get(sessionId);
    if (!snapshot || !checkpoint) throw new Error('native-chapter-checkpoint-unavailable');
    const operation = createNativeChapterOperation({
      ports: nativeDialogue,
      projectPath,
      parentSessionId: sessionId,
      artifacts: snapshot.artifacts,
      resuming: true,
    });
    await operation.checkpointOperation();
    const claim = await nativeDialogue.consumeNativeChapterCheckpoint({ checkpoint });
    operation.bindCheckpointAbort(claim.abort);
    chapterOperations.set(sessionId, operation);
    chapterCheckpointClaims.set(sessionId, claim);
  };

  const sealDurableChainRun = async (parentSessionId: string, status: string): Promise<void> => {
    const bridge = getDurableRunBridge();
    if (!bridge) return;
    const projectPath =
      getSession(parentSessionId)?.projectPath ??
      bridge.resolveSessionProjectScope?.(parentSessionId);
    if (!projectPath) {
      logger.warn(
        { sessionId: parentSessionId, status },
        'durable chain seal skipped: session not resolvable via memory or bridge (evicted?) — run stays open for recovery paths',
      );
      return;
    }
    const sealed =
      status === 'completed' ? 'completed' : status === 'aborted' ? 'cancelled' : 'failed';
    try {
      await bridge.sealChainRun({ projectPath, parentSessionId, status: sealed });
    } catch (err) {
      logger.warn(
        {
          sessionId: parentSessionId,
          status: sealed,
          err: err instanceof Error ? err.message : String(err),
        },
        'durable chain run seal failed (run left open — recovery paths still apply)',
      );
    }
  };

  const methods: Pick<
    WorkflowRuntime,
    | 'cancelChapterOperation'
    | 'loadChainSnapshotForResume'
    | 'claimChapterSnapshotForResume'
    | 'releaseChapterSnapshotResume'
    | 'captureChapterRoleToolCandidates'
    | 'publishManualChapterQuestion'
    | 'runManualChapter'
    | 'qualifyChapterLanding'
    | 'resolveNativeReadContext'
    | 'observeNativeChapterWorldSource'
    | 'landChapterCandidate'
    | 'prepareChapterOperation'
    | 'applyChapterStorySync'
    | 'prepareChapterContinuation'
    | 'runChapterAuthorAction'
    | 'resumeRun'
    | 'clearChainSnapshot'
    | 'getChainSnapshot'
    | 'canRunExplicitChildren'
    | 'publishReadContextQuestion'
    | 'planWorkbenchDiscussion'
    | 'readWorkbenchDiscussion'
    | 'runChapterArcAuditAction'
    | 'atlasSyncPropose'
    | 'atlasSyncReview'
    | 'atlasSyncApply'
  > = {
    async cancelChapterOperation(sessionId, projectPath, expectedRunId) {
      let operation = chapterOperations.get(sessionId);
      if (!operation) {
        const session =
          getSession(sessionId) ?? (projectPath ? loadSession(sessionId, projectPath) : undefined);
        if (session && projectPath && session.projectPath !== projectPath)
          throw new Error('native-chapter-operation:session-project-conflict');
        const snapshot = session
          ? await loadChapterSnapshot(sessionId, session.projectPath, expectedRunId, true)
          : undefined;
        if (session && nativeDialogue) {
          operation = createNativeChapterOperation({
            ports: nativeDialogue,
            projectPath: session.projectPath,
            parentSessionId: sessionId,
            artifacts: snapshot?.artifacts ?? {},
            resuming: true,
          });
        }
      }
      const snapshot = runState.getChainSnapshot(sessionId);
      if (expectedRunId !== undefined && snapshot?.runId !== expectedRunId)
        throw new Error('native-chapter-checkpoint-run-mismatch');
      await operation?.cancel('author cancelled chapter chain');
      if (snapshot && operation && nativeDialogue?.persistNativeChapterCheckpoint) {
        chapterOperations.set(sessionId, operation);
        await persistDurableChainCheckpoint(sessionId, 'final', { ...snapshot, status: 'aborted' });
      }
      chapterOperations.delete(sessionId);
      chapterOperationControls.delete(sessionId);
    },

    loadChainSnapshotForResume: loadChapterSnapshot,
    claimChapterSnapshotForResume: claimChapterSnapshot,
    releaseChapterSnapshotResume(sessionId) {
      chapterCheckpointClaims.delete(sessionId);
    },

    captureChapterRoleToolCandidates(permissionMode, purpose) {
      const tools = filterToolsForPolicy({ tools: registry.all(), sessionMode: permissionMode });
      const available = new Map(tools.map((tool) => [tool.id, tool]));
      const mutationIds = [
        'write_world_events',
        'amend_world_state',
        'story_sync_apply',
        'promise_ledger_update',
        'arc_ledger_update',
        'record_episode_mentions',
        'record_arc_audit',
      ];
      const pickAvailable = (ids: readonly string[]) =>
        ids.flatMap((id) => {
          const tool = available.get(id);
          return tool ? [projectToolSpecForNative(tool)] : [];
        });
      const manualChainMutations =
        purpose === 'manual-chapter'
          ? mutationIds.flatMap((id) => {
              const tool = available.has(id) ? undefined : registry.get(id);
              return tool ? [projectToolSpecForNative(tool)] : [];
            })
          : [];
      const writing = pickAvailable(WRITER_READONLY_TOOL_IDS);
      const chainResearcherTools = pickAvailable(CHAIN_RESEARCHER_ALLOWED_TOOLS);
      const chainCouncilMemberTools = pickAvailable(CHAIN_COUNCIL_MEMBER_ALLOWED_TOOLS);
      const m2ReadonlySpecs = pickAvailable(Array.from(new Set(M2_CORE_READONLY_TOOL_IDS))).filter(
        (tool) => !isChainConsultationTool(tool.id),
      );
      const reviewJudgeBase = writing.filter(
        (tool) =>
          !isChainConsultationTool(tool.id) &&
          tool.id !== 'skill' &&
          tool.id !== 'skill_resource_list' &&
          tool.id !== 'skill_resource_read',
      );
      const reviewJudgeIds = new Set(reviewJudgeBase.map((t) => t.id));
      const reviewJudgeMerged = [
        ...reviewJudgeBase,
        ...m2ReadonlySpecs.filter((t) => !reviewJudgeIds.has(t.id)),
      ];
      const directorWrites = pickAvailable([
        'info_release_map_update',
        'emotion_curve_update',
        'assess_visual_opportunities',
      ]);
      const directorIdSet = new Set(directorWrites.map((t) => t.id));
      return {
        'writer-draft': writing,
        'writer-selfcheck': writing,
        dispatch: m2ReadonlySpecs,
        director: [...directorWrites, ...m2ReadonlySpecs.filter((t) => !directorIdSet.has(t.id))],
        'review-judge': reviewJudgeMerged,
        'route-judge': m2ReadonlySpecs,
        'multi-review': m2ReadonlySpecs,
        'multi-review-agent': m2ReadonlySpecs,
        'plan-review': m2ReadonlySpecs,
        'brief-reviewer-node': m2ReadonlySpecs,
        'brief-reviewer-agent': m2ReadonlySpecs,
        'revision-optimizer-node': m2ReadonlySpecs,
        'revision-optimizer-agent': m2ReadonlySpecs,
        'completeness-verify-node': m2ReadonlySpecs,
        'completeness-verify-agent': m2ReadonlySpecs,
        'ripple-diagnosis-agent': m2ReadonlySpecs,
        'world-amender-agent': m2ReadonlySpecs,
        [CHAIN_RESEARCHER_ROLE]: chainResearcherTools,
        [CHAIN_COUNCIL_MEMBER_ROLE]: chainCouncilMemberTools,
        'chain-mutation': [
          ...tools.filter((tool) => mutationIds.includes(tool.id)).map(projectToolSpecForNative),
          ...manualChainMutations,
          {
            id: 'accept_chapter_candidate',
            description:
              'Apply the chapter candidate through the existing author acceptance boundary.',
            parametersJson: {
              type: 'object',
              properties: {
                chapterId: { type: 'string' },
                runId: { type: 'string' },
                candidate: { type: 'object' },
                storyDecisions: { type: 'array' },
                createPlan: { type: 'object' },
                episodeId: { type: 'string' },
                nativeEnhanced: { type: 'object' },
              },
              required: ['chapterId', 'runId', 'candidate'],
              additionalProperties: false,
            },
            manifestRevision: 'chapter-ordinary-accept-v3',
          },
        ],
      };
    },

    async publishManualChapterQuestion(input) {
      if (!nativeDialogue?.publishNativeManualChapterQuestion)
        throw new Error('native-manual-chapter-question-port-unavailable');
      await nativeDialogue.publishNativeManualChapterQuestion(input);
    },
    async runManualChapter(view, abort, assertAssociation, emitChainEvent, resumeExisting) {
      const session = getSession(view.author.operation.sessionId);
      if (
        !session ||
        session.projectPath !== view.author.operation.projectPath ||
        !nativeDialogue?.readNativeManualChapter ||
        !nativeDialogue.createNativeChapterSourceValidator
      )
        throw new Error('native-manual-chapter-owner-unavailable');
      const actual = await nativeDialogue.readNativeManualChapter({ author: view.author });
      if ((actual.checkpoint && !resumeExisting) || actual.cancelled || actual.result)
        return {
          title: 'manual chapter',
          output: '原任务已有原生检查点或终态，已保留完整候选；不会自动重复整章。',
          metadata: {
            type: 'workbench-chapter-recovery',
            manualAuthor: actual.author,
            checkpoint: actual.checkpoint?.ref,
            effectStatus: 'unverified',
          },
        };
      const validator = await nativeDialogue.createNativeChapterSourceValidator({
        projectPath: session.projectPath,
        operation: actual.author.operation,
      });
      const validateSource = async () => {
        abort.throwIfAborted();
        assertAssociation();
        await validator.validateSource();
        abort.throwIfAborted();
        assertAssociation();
      };
      await validateSource();
      await runtime.refreshWorkbenchAuthority(session.id);
      if (resumeExisting) {
        const saved = actual.checkpoint?.snapshot as RunSnapshot | undefined;
        if (!saved || saved.status !== 'paused' || !chapterCheckpointClaims.has(session.id))
          throw new Error('native-chapter-resume-claim-required');
        if (isWriterOutputIncomplete(saved.artifacts[WRITER_OUTPUT_KEY])) {
          return executeChapterWorkflow(
            {
              ...actual.request,
              sceneIds: actual.request.sceneIds ? [...actual.request.sceneIds] : undefined,
            },
            {
              sessionId: session.id,
              projectPath: session.projectPath,
              abort,
              skillExecutor: runtime,
              questionChannel,
              nativeTurnReference: actual.author.operation,
              manualChapter: { author: actual.author, basis: actual.basis, validateSource },
              ...(emitChainEvent ? { emitChainEvent } : {}),
            },
          );
        }
        const landing = saved?.artifacts.native_manual_pre_extraction_landing as
          | {
              candidate?: import('@closure/shared-contracts').ChapterAcceptArtifact;
              result?: import('../../types').ToolResult;
            }
          | undefined;
        const candidate = landing?.candidate;
        if (
          !saved ||
          saved.status !== 'paused' ||
          !candidate ||
          JSON.stringify(candidate) !== JSON.stringify(saved.artifacts.chapter_accept) ||
          !(await runtime.qualifyChapterLanding(
            session.id,
            actual.author,
            candidate.chapterId,
            !!actual.createPlan,
          ))
        )
          throw new Error('native-chapter-derived-continuation-required');
        const receipt = await nativeDialogue.readNativeManualChapterLanding?.({
          author: actual.author,
          params: {
            chapterId: candidate.chapterId,
            runId: candidate.runId,
            candidate: candidate.candidate,
            ...(candidate.storyDecisions?.length
              ? { storyDecisions: candidate.storyDecisions }
              : {}),
            ...(actual.createPlan
              ? { createPlan: actual.createPlan, episodeId: actual.request.episodeId }
              : {}),
          },
        });
        if (
          !receipt ||
          landing.result?.metadata?.type !== 'workbench-chapter-landed' ||
          landing.result.metadata.applied !== true
        )
          throw new Error('native-chapter-derived-body-receipt-required');
        return resumeManualDerivedChapterChain({
          runtime,
          sessionId: session.id,
          nativeOperation: { manual: actual.author, basis: actual.basis, validateSource },
          landingResult: landing.result,
          abort,
          emitChainEvent,
        });
      }
      return executeChapterWorkflow(
        {
          ...actual.request,
          sceneIds: actual.request.sceneIds ? [...actual.request.sceneIds] : undefined,
        },
        {
          sessionId: session.id,
          projectPath: session.projectPath,
          abort,
          skillExecutor: runtime,
          questionChannel,
          nativeTurnReference: actual.author.operation,
          manualChapter: { author: actual.author, basis: actual.basis, validateSource },
          ...(emitChainEvent ? { emitChainEvent } : {}),
        },
      );
    },
    async qualifyChapterLanding(sessionId, original, chapterId, create) {
      const session = getSession(sessionId);
      if (!session || !original || !nativeDialogue?.readNativeWorkbench) return false;
      const manual =
        'kind' in original && original.kind === 'manual-chapter' ? original : undefined;
      const ordinary = manual ? undefined : (original as import('../../types').NativeTurnReference);
      if (manual) {
        if (
          manual.operation.sessionId !== sessionId ||
          manual.operation.projectPath !== session.projectPath ||
          !nativeDialogue.readNativeManualChapter
        )
          return false;
        const actual = await nativeDialogue.readNativeManualChapter({ author: manual });
        if (actual.chapterId !== chapterId || !!actual.createPlan !== create || actual.cancelled)
          return false;
      } else if (
        !ordinary?.toolOccurrence ||
        ordinary.sessionId !== sessionId ||
        ordinary.toolOccurrence.toolName !== 'write_chapter'
      )
        return false;
      const requestId = manual?.operation.originalRequestId ?? ordinary!.originalRequestId;
      const state = await nativeDialogue.readNativeWorkbench({
        projectPath: session.projectPath,
        sessionId,
      });
      if (state?.state !== 'execution') return false;
      for (const toolId of ['accept_chapter_candidate', ...(create ? ['chapter_write'] : [])]) {
        if (!nativeDialogue.assertNativeWorkbenchEffect)
          throw new Error('native-chapter-operation:authority-unavailable');
        await nativeDialogue.assertNativeWorkbenchEffect({
          projectPath: session.projectPath,
          sessionId,
          originalRequestId: requestId,
          effect: { taskId: requestId, toolId, targets: [{ domain: 'chapter', id: chapterId }] },
        });
      }
      return true;
    },
    async resolveNativeReadContext(sessionId, original, episodeId) {
      const session = getSession(sessionId);
      if (!session || !original) return undefined;
      const manual =
        'kind' in original && original.kind === 'manual-chapter' ? original : undefined;
      const ordinary = manual ? undefined : (original as import('../../types').NativeTurnReference);
      if (manual) {
        if (
          manual.operation.sessionId !== sessionId ||
          manual.operation.projectPath !== session.projectPath
        )
          return undefined;
      } else if (ordinary?.sessionId !== sessionId) return undefined;
      const ports = await requireNativeDialogue(session.projectPath, []);
      if (!ports.readNativeReadContext) return undefined;
      return ports.readNativeReadContext(
        manual
          ? {
              projectPath: session.projectPath,
              sessionId,
              episodeId,
              source: 'manual',
              author: manual,
            }
          : {
              projectPath: session.projectPath,
              sessionId,
              episodeId,
              source: 'ordinary',
              originalRequestId: ordinary!.originalRequestId,
              toolOccurrence: ordinary!.toolOccurrence,
            },
      );
    },
    async observeNativeChapterWorldSource(sessionId, original, abort) {
      const session = getSession(sessionId);
      if (!session) throw new Error('read-context-session-unavailable');
      abort.throwIfAborted();
      const ports = await requireNativeDialogue(session.projectPath, []);
      if (!ports.observeNativeChapterWorldSource)
        throw new Error('read-context-observation-unavailable');
      const manual =
        'kind' in original && original.kind === 'manual-chapter' ? original : undefined;
      const ordinary = manual ? undefined : (original as NativeTurnReference);
      const result = await ports.observeNativeChapterWorldSource(
        manual
          ? { operation: manual.operation, author: manual }
          : {
              operation: {
                projectPath: session.projectPath,
                sessionId,
                originalRequestId: ordinary!.originalRequestId,
              },
              toolOccurrence: ordinary!.toolOccurrence,
            },
      );
      abort.throwIfAborted();
      return result;
    },
    async landChapterCandidate(
      sessionId,
      candidate,
      original,
      abort,
      createPlan,
      episodeId,
      enhanced,
    ) {
      const session = getSession(sessionId);
      const snapshot = runState.getChainSnapshot(sessionId);
      const control = chapterOperationControls.get(sessionId);
      if (
        !session ||
        !snapshot ||
        (!enhanced &&
          snapshot.status !== 'completed' &&
          !isChapterFinalLandingReady(snapshot) &&
          !(
            snapshot.status === 'paused' && snapshot.artifacts.native_manual_pre_extraction_landing
          )) ||
        snapshot.runId !== candidate.runId ||
        !(control?.manual ?? control?.original) ||
        JSON.stringify(control?.manual ?? control?.original) !== JSON.stringify(original)
      )
        throw new Error('native-chapter-operation:ordinary-snapshot-required');
      const saved = snapshot.artifacts.chapter_accept;
      if (enhanced) {
        const qualified = await nativeDialogue!.qualifyNativeEnhancedChapterCandidate!({
          ...enhanced,
        });
        const fixed = saved as
          | import('@closure/shared-contracts').ChapterAcceptArtifact
          | undefined;
        const descriptor = snapshot.artifacts.native_enhanced_chapter as
          | NativeEnhancedChapterDescriptor
          | undefined;
        const selectionSpec = descriptor?.selectionRevise;
        let payloadMatches = false;
        if (
          selectionSpec &&
          typeof (qualified.data as { replacement?: unknown }).replacement === 'string'
        ) {
          try {
            const expectedMerged = applyChapterSelectionReplacement(
              selectionSpec,
              (qualified.data as { replacement: string }).replacement,
            );
            payloadMatches =
              candidate.candidate.title === selectionSpec.baseTitle &&
              candidate.candidate.content === expectedMerged;
          } catch {
            payloadMatches = false;
          }
        } else {
          payloadMatches =
            qualified.data.title === candidate.candidate.title &&
            qualified.data.content === candidate.candidate.content;
        }
        if (
          !fixed ||
          fixed.chapterId !== candidate.chapterId ||
          fixed.runId !== candidate.runId ||
          enhancedHash(fixed.storyDecisions ?? null) !==
            enhancedHash(candidate.storyDecisions ?? null) ||
          enhancedHash(qualified.data) !== enhanced.candidateSha256 ||
          !payloadMatches
        )
          throw new Error('native-chapter-operation:enhanced-original-mismatch');
      }
      if (createPlan) {
        const draft = snapshot.artifacts['draft.initial'] as { text?: unknown } | undefined;
        const brief = snapshot.artifacts.chapter_brief_input as { episodeId?: string } | undefined;
        if (
          (!enhanced && JSON.stringify(saved) !== JSON.stringify(candidate)) ||
          JSON.stringify(snapshot.artifacts.chapter_creation_plan) !== JSON.stringify(createPlan) ||
          typeof draft?.text !== 'string' ||
          brief?.episodeId !== episodeId ||
          candidate.chapterId !== createPlan.stem ||
          (!enhanced &&
            candidate.candidate.content !== autoCreatedChapterFileContent(createPlan, draft.text))
        )
          throw new Error('native-chapter-operation:ordinary-create-candidate-mismatch');
      } else if (!enhanced && JSON.stringify(saved) !== JSON.stringify(candidate))
        throw new Error('native-chapter-operation:ordinary-candidate-mismatch');
      const params = {
        chapterId: candidate.chapterId,
        runId: candidate.runId,
        candidate: candidate.candidate,
        ...(enhanced ? { nativeEnhanced: enhanced } : {}),
        ...(candidate.storyDecisions?.length ? { storyDecisions: candidate.storyDecisions } : {}),
        ...(createPlan ? { createPlan, episodeId } : {}),
      };
      const earlier = snapshot.artifacts.native_manual_pre_extraction_landing as
        | { candidate?: unknown; result?: import('../../types').ToolResult }
        | undefined;
      const priorEnhanced = earlier?.result?.metadata?.nativeEnhancedChapter as
        | {
            ref: import('@closure/shared-contracts').PiNativeEnhancedGoalRef;
            candidateSha256: string;
          }
        | undefined;
      if (!enhanced && !priorEnhanced && !control?.manual && earlier?.result) {
        if (JSON.stringify(earlier.candidate) !== JSON.stringify(candidate))
          throw new Error('native-ordinary-chapter-earlier-candidate-mismatch');
        if (
          earlier.result.metadata?.type !== 'workbench-chapter-landed' ||
          earlier.result.metadata.applied !== true
        )
          throw new Error('native-ordinary-chapter-earlier-receipt-unavailable');
        if (nativeDialogue?.readNativeOperationSourceReceipts) {
          const disposition = earlier.result.metadata.nativeLeafDisposition as
            | {
                status?: unknown;
                evidence?: {
                  operation?: import('@closure/shared-contracts').PiNativeOperationRef;
                  occurrenceKey?: unknown;
                  paramsHash?: unknown;
                };
              }
            | undefined;
          const evidence = disposition?.evidence;
          if (
            disposition?.status !== 'confirmed' ||
            !evidence?.operation ||
            evidence.operation.projectPath !== session.projectPath
          )
            throw new Error('native-ordinary-chapter-earlier-receipt-unavailable');
          const receipts = await nativeDialogue.readNativeOperationSourceReceipts({
            operation: evidence.operation,
          });
          if (
            !receipts.some(
              (receipt) =>
                receipt.toolId === 'accept_chapter_candidate' &&
                (evidence.occurrenceKey === undefined ||
                  receipt.occurrenceKey === evidence.occurrenceKey) &&
                (evidence.paramsHash === undefined || receipt.paramsHash === evidence.paramsHash),
            )
          )
            throw new Error('native-ordinary-chapter-earlier-receipt-unavailable');
        }
        return earlier.result;
      }
      if (
        !(await runtime.qualifyChapterLanding(
          sessionId,
          original,
          candidate.chapterId,
          !!createPlan,
        ))
      )
        throw new Error('native-chapter-operation:execution-required');
      if (!enhanced && earlier?.result && priorEnhanced) {
        if (JSON.stringify(earlier.candidate) !== JSON.stringify(candidate))
          throw new Error('native-enhanced-chapter-earlier-candidate-mismatch');
        const checked = await nativeDialogue!.readNativeEnhancedChapterPublication!({
          ...priorEnhanced,
          receipt: JSON.parse(JSON.stringify(earlier.result)),
        });
        if (checked.status !== 'confirmed')
          throw new Error('native-enhanced-chapter-earlier-receipt-unavailable');
        return earlier.result;
      }
      if (control?.manual && earlier && !enhanced) {
        if (
          JSON.stringify(earlier.candidate) !== JSON.stringify(candidate) ||
          !nativeDialogue?.readNativeManualChapterLanding
        )
          throw new Error('native-manual-chapter-earlier-candidate-mismatch');
        await chapterOperations.get(sessionId)?.checkpointOperation();
        const receipt = await nativeDialogue.readNativeManualChapterLanding({
          author: control.manual,
          params,
        });
        if (
          !receipt ||
          !earlier.result ||
          earlier.result.metadata?.type !== 'workbench-chapter-landed' ||
          earlier.result.metadata.applied !== true
        )
          throw new Error('native-manual-chapter-earlier-receipt-unavailable');
        return earlier.result;
      }
      return runtime.runChapterAuthorAction(
        sessionId,
        params,
        async () =>
          executeRemoteTool('accept_chapter_candidate', params, {
            projectPath: session.projectPath,
            sessionId,
            abort,
            ...('kind' in original ? {} : { nativeTurnReference: original }),
          }),
        enhanced ? `enhanced-land:${enhanced.candidateSha256}` : 'ordinary-land',
      );
    },

    async prepareChapterOperation(sessionId, artifacts, control) {
      const session = getSession(sessionId);
      if (!session) throw new Error('native-chapter-operation:session-unavailable');
      const ports = await requireNativeDialogue(session.projectPath, []);
      chapterOperations.set(
        sessionId,
        createNativeChapterOperation({
          ports,
          projectPath: session.projectPath,
          parentSessionId: sessionId,
          artifacts,
          control,
          resuming: false,
        }),
      );
      chapterOperationControls.set(sessionId, control);
    },

    async applyChapterStorySync(sessionId, payload, original, abort) {
      abort.throwIfAborted();
      const session = getSession(sessionId);
      const control = chapterOperationControls.get(sessionId);
      const operation = chapterOperations.get(sessionId);
      const snapshot = runState.getChainSnapshot(sessionId);
      const saved = snapshot?.artifacts['story.sync'] as Record<string, unknown> | undefined;
      const manual =
        'kind' in original && original.kind === 'manual-chapter' ? original : undefined;
      const ordinary = manual ? undefined : (original as import('../../types').NativeTurnReference);
      const requestId = manual?.operation.originalRequestId ?? ordinary!.originalRequestId;
      if (
        !session ||
        !operation ||
        !snapshot ||
        snapshot.status !== 'completed' ||
        !saved ||
        (manual
          ? manual.operation.sessionId !== sessionId
          : ordinary?.sessionId !== sessionId ||
            ordinary.toolOccurrence?.toolName !== 'write_chapter') ||
        JSON.stringify(control?.manual ?? control?.original) !== JSON.stringify(original)
      )
        throw new Error('native-story-sync-current-chapter-required');
      const chId = typeof saved.chapterId === 'string' ? saved.chapterId : '';
      const expected = projectStorySyncArtifactForReExtract(saved, snapshot.runId, chId) ?? {
        runId: saved.runId ?? snapshot.runId,
        chapterId: chId,
        summary: saved.summary,
        patches: saved.patches,
      };
      if (JSON.stringify(expected) !== JSON.stringify(payload))
        throw new Error('native-story-sync-saved-output-mismatch');
      const ports = await requireNativeDialogue(session.projectPath, []);
      if (manual) {
        if (!ports.readNativeManualChapter)
          throw new Error('native-story-sync-manual-original-unavailable');
        const actual = await ports.readNativeManualChapter({ author: manual });
        if (
          actual.cancelled ||
          actual.result ||
          actual.chapterId !== payload.chapterId ||
          payload.runId !== snapshot.runId ||
          actual.checkpoint?.ref.runId !== snapshot.runId
        )
          throw new Error('native-story-sync-manual-target-mismatch');
      }
      const settingMdPatches = payload.settingMdPatches ?? [];
      const targets = [
        ...[...new Set(payload.patches.map((patch) => patch.field))].map((id) => ({
          domain: 'field' as const,
          id,
        })),
        ...[...new Set(settingMdPatches.map((patch) => patch.settingId))].map((id) => ({
          domain: 'setting' as const,
          id,
        })),
      ];
      if (targets.length === 0) {
        return settleChapterOpSettingMdPatches({
          saved,
          baseRes: {
            title: 'story_sync_apply',
            output: '',
            metadata: {
              ok: false,
              applied: false,
              nativeLeafDisposition: { status: 'failed-no-effect' },
            },
          },
        });
      }
      const effect = {
        projectPath: session.projectPath,
        sessionId,
        originalRequestId: requestId,
        effect: { taskId: requestId, toolId: 'story_sync_apply', targets },
      };
      const tool = registry.get('story_sync_apply');
      try {
        if (!ports.assertNativeWorkbenchEffect || !ports.prepareNativeWorkbenchEffect || !tool)
          throw new Error('native-story-sync-effect-port-unavailable');
        await ports.assertNativeWorkbenchEffect(effect);
        await ports.prepareNativeWorkbenchEffect(effect);
      } catch (error) {
        return {
          title: 'story-sync draft',
          output: error instanceof Error ? error.message : String(error),
          metadata: {
            type: 'workbench-story-sync-draft',
            effectStatus: 'not-dispatched',
            stage: 'story-sync',
            runId: payload.runId,
          },
        };
      }
      const params = {
        runId: payload.runId,
        patches: payload.patches,
        ...(settingMdPatches.length > 0 ? { settingMdPatches } : {}),
        autoApply: true,
        chapterNote: `章节 ${payload.chapterId || '本章'} story-sync 提取`,
      };
      const baseRes: ToolResult = await operation.runAction(
        'story_sync_apply',
        `story-sync:${snapshot.runId}`,
        params,
        (nativeOccurrence) =>
          executeChainToolCall({
            tool: tool!,
            toolId: 'story_sync_apply',
            params,
            ctx: {
              sessionId,
              projectPath: session.projectPath,
              abort,
              ...(ordinary ? { nativeTurnReference: ordinary } : {}),
              nativeOccurrence,
            },
            grant: { workflowId: 'chapter-chain', stage: 'story-sync' },
          }),
      );
      return settleChapterOpSettingMdPatches({ saved, baseRes });
    },

    async prepareChapterContinuation(sessionId, params, original, validateBrief) {
      if (!nativeDialogue) return undefined;
      const session = getSession(sessionId);
      if (
        !session ||
        !original?.toolOccurrence ||
        original.sessionId !== sessionId ||
        original.toolOccurrence.toolName !== 'write_chapter' ||
        !nativeDialogue.readNativeChapterCheckpoint ||
        !nativeDialogue.consumeNativeChapterCheckpoint
      )
        throw new Error('native-chapter-author-source-unavailable');
      const author = {
        originalRequestId: original.originalRequestId,
        toolOccurrence: original.toolOccurrence,
        params: structuredClone(params),
      };
      const saved = await nativeDialogue.readNativeChapterCheckpoint({
        projectPath: session.projectPath,
        parentSessionId: sessionId,
        author,
      });
      if (!saved) return undefined;
      const snapshot = saved.snapshot as RunSnapshot;
      const input = snapshot.artifacts.chapter_brief_input as
        | { episodeId?: string; brief?: unknown }
        | undefined;
      if (
        (snapshot.status !== 'paused' && snapshot.resumable !== true) ||
        input?.episodeId !== params.episodeId
      )
        throw new Error('native-chapter-author-episode-mismatch');
      validateBrief?.(params.chapterBrief ?? input.brief);
      if (chapterCheckpointClaims.has(sessionId))
        throw new Error('native-chapter-checkpoint-consumed');
      const operation = createNativeChapterOperation({
        ports: nativeDialogue,
        projectPath: session.projectPath,
        parentSessionId: sessionId,
        artifacts: snapshot.artifacts,
        resuming: true,
      });
      // Validate original source receipts before consumption; source drift cannot spend the claim.
      await operation.checkpointOperation();
      const claim = await nativeDialogue.consumeNativeChapterCheckpoint({
        checkpoint: saved.ref,
        author,
      });
      operation.bindCheckpointAbort(claim.abort);
      chapterOperations.set(sessionId, operation);
      chapterCheckpointRefs.set(sessionId, saved.ref);
      chapterCheckpointClaims.set(sessionId, claim);
      runState.setChainSnapshot(sessionId, snapshot);
      const replan =
        params.chapterBrief !== undefined &&
        JSON.stringify(params.chapterBrief) !== JSON.stringify(input.brief);
      if (replan)
        chapterAuthorReplans.set(sessionId, {
          runId: snapshot.runId,
          brief: structuredClone(params.chapterBrief),
        });
      return { runId: snapshot.runId, replan };
    },

    async runChapterAuthorAction(sessionId, params, execute, actionKey = 'accept') {
      chapterCheckpointClaims.get(sessionId)?.abort.throwIfAborted();
      let operation = chapterOperations.get(sessionId);
      if (!operation) {
        const session = getSession(sessionId);
        const artifacts = runState.getChainSnapshot(sessionId)?.artifacts;
        if (!session || !artifacts || !nativeDialogue)
          throw new Error('native-chapter-operation:author-action-unavailable');
        operation = createNativeChapterOperation({
          ports: nativeDialogue,
          projectPath: session.projectPath,
          parentSessionId: sessionId,
          artifacts,
          resuming: true,
        });
        chapterOperations.set(sessionId, operation);
      }
      return operation.runAction(
        'accept_chapter_candidate',
        `${actionKey}:${params.chapterId}:${params.runId}`,
        params,
        execute,
      );
    },

    resumeRun(sessionId) {
      return runState.resumeRun(sessionId);
    },

    clearChainSnapshot(sessionId) {
      chapterCheckpointRefs.delete(sessionId);
      chapterCheckpointClaims.delete(sessionId);
      releaseActiveChainGuardForSession(sessionId);
      const cleared = runState.clearChainSnapshot(sessionId);
      const bridge = getDurableRunBridge();
      const projectPath =
        getSession(sessionId)?.projectPath ?? bridge?.resolveSessionProjectScope?.(sessionId);
      if (bridge && projectPath && cleared) {
        void bridge
          .cancelChainRun({
            projectPath,
            parentSessionId: sessionId,
            reason: 'resume-chapter-chain abort (clearChainSnapshot)',
          })
          .then(() =>
            bridge.sealChainRun({ projectPath, parentSessionId: sessionId, status: 'cancelled' }),
          )
          .catch((err) => {
            logger.warn(
              { sessionId, err: err instanceof Error ? err.message : String(err) },
              'durable chain cancel/seal on clearChainSnapshot failed (run left open — recovery paths still apply)',
            );
          });
      }
      return cleared;
    },

    getChainSnapshot(sessionId) {
      return runState.getChainSnapshot(sessionId);
    },

    async canRunExplicitChildren(sessionId) {
      const owner = getSession(sessionId);
      return (
        !!owner &&
        !!nativeDialogue &&
        (await nativeDialogue.isProjectNativeActive(owner.projectPath)) &&
        registry.get('web_search') !== undefined &&
        registry.get('web_fetch') !== undefined
      );
    },

    async publishReadContextQuestion(sessionId, params, choices, questionId, original) {
      const session = getSession(sessionId);
      if (!session || original.sessionId !== sessionId || !original.toolOccurrence)
        throw new Error('read-context-original-required');
      const ports = await requireNativeDialogue(session.projectPath, []);
      if (!ports.publishNativeReadContextQuestion) throw new Error('read-context-port-unavailable');
      return ports.publishNativeReadContextQuestion({
        operation: {
          projectPath: session.projectPath,
          sessionId,
          originalRequestId: original.originalRequestId,
        },
        toolOccurrence: original.toolOccurrence,
        params,
        questionId,
        choices,
      });
    },
    async planWorkbenchDiscussion(sessionId, params: WorkbenchDiscussionRequest, original) {
      const session = getSession(sessionId);
      if (
        !session ||
        original.sessionId !== sessionId ||
        !original.toolOccurrence ||
        original.toolOccurrence.toolName !== 'workbench_plan_discussion'
      )
        throw new Error('workbench-discussion-original-required');
      const ports = await requireNativeDialogue(session.projectPath, []);
      if (!ports.createNativeDiscussionPlan)
        throw new Error('workbench-discussion-port-unavailable');
      const configuredPools = listModelPools();
      const singlePoolRefs =
        configuredPools && Object.keys(configuredPools).length === 1
          ? Object.values(configuredPools)[0]
          : undefined;
      const resolvedModels = params.members.map((member) => {
        const ref =
          member.modelOverride === undefined
            ? ((singlePoolRefs ? pickFromPool(singlePoolRefs) : undefined) ??
              assignmentModelRef(resolveTaskModelForAgent('council-member-agent')) ?? {
                keyId: 'default',
                modelId: 'default',
              })
            : resolveDispatchModelOverride(member.modelOverride);
        if (!ref) throw new Error('workbench-discussion-model-selection-unavailable');
        return ref;
      });
      return ports.createNativeDiscussionPlan({
        operation: {
          projectPath: session.projectPath,
          sessionId,
          originalRequestId: original.originalRequestId,
        },
        toolOccurrence: original.toolOccurrence,
        params,
        resolvedModels,
        tools: registry
          .all()
          .filter((tool) =>
            (WORKBENCH_DISCUSSION_READ_TOOLS as readonly string[]).includes(tool.id),
          )
          .map(projectToolSpecForNative),
      });
    },
    async readWorkbenchDiscussion(sessionId, id) {
      const session = getSession(sessionId);
      if (!session) throw new Error('workbench-discussion-owner-unavailable');
      const ports = await requireNativeDialogue(session.projectPath, []);
      if (!ports.readNativeDiscussionPlan) throw new Error('workbench-discussion-port-unavailable');
      return ports.readNativeDiscussionPlan({ projectPath: session.projectPath, sessionId, id });
    },
    async runChapterArcAuditAction(sessionId, params, execute) {
      const operation = chapterOperations.get(sessionId);
      const locator = params.nativeCompletedInput;
      if (
        !operation ||
        !locator ||
        !operation.operation ||
        JSON.stringify(operation.operation) !== JSON.stringify(locator.operation)
      )
        throw new Error('native-arc-original-chapter-operation-required');
      return operation.runAction(
        'record_arc_audit',
        `arc-audit:${locator.conversationId}:${locator.requestId}:${locator.answerEntryId}`,
        params,
        async (occurrence) => {
          const control = chapterOperationControls.get(sessionId);
          if (control?.manual) {
            const session = getSession(sessionId),
              abort = control.abort;
            if (!session || !abort) throw new Error('native-manual-arc-owner-unavailable');
            const ports = await requireNativeDialogue(session.projectPath, []);
            if (
              !ports.readNativeWorkbench ||
              !ports.requestNativeWorkbenchExecution ||
              !ports.assertNativeWorkbenchEffect
            )
              throw new Error('native-manual-arc-author-port-unavailable');
            // The native owner has already validated this exact completed child,
            // recipe and derived target before entering the real occurrence.
            await occurrence.assertCurrent();
            abort.throwIfAborted();
            const questionId = `manual-arc:${createHash('sha256').update(occurrence.occurrenceKey).digest('hex')}`;
            const scope: import('@closure/shared-contracts').WorkbenchScope = {
              taskId: control.manual.operation.originalRequestId,
              goal: `仅留存本次弧审 ${params.result.arcRef}（${params.auditKind}，#${params.result.span.fromEpisodeIndex}-#${params.result.span.toEpisodeIndex}）；不扩大章节授权。`,
              targets: [{ domain: 'derived', id: params.result.arcRef }],
              toolIds: ['record_arc_audit'],
              termination: { kind: 'task', taskId: control.manual.operation.originalRequestId },
            };
            const fullId = `${WORKBENCH_EXECUTION_QUESTION_PREFIX}${questionId}`;
            const waiter = questionChannel.register(
              sessionId,
              {
                questionId: fullId,
                projectPath: session.projectPath,
                createdAt: Date.now(),
                question: `是否允许留存弧审「${params.result.arcRef}」？仅授权 record_arc_audit 写入该弧的派生摘要；不会修改正文或创作决策。`,
              },
              abort,
            );
            try {
              const previous = await ports.readNativeWorkbench({
                projectPath: session.projectPath,
                sessionId,
              });
              abort.throwIfAborted();
              const proposed = await ports.requestNativeWorkbenchExecution({
                projectPath: session.projectPath,
                sessionId,
                id: questionId,
                text: `请求本次弧审的独立作者授权：${params.result.arcRef}`,
                scope,
                expectedRevision: previous?.revision ?? 0,
              });
              if (proposed.question?.id !== questionId)
                throw new Error('native-manual-arc-question-unavailable');
              questionChannel.refresh(sessionId, fullId);
              const answer = await waiter;
              abort.throwIfAborted();
              if (answer.kind === 'aborted')
                throw new DOMException('Manual Arc author question cancelled', 'AbortError');
              const current = await runtime.refreshWorkbenchAuthority(sessionId);
              if (
                current.state !== 'execution' ||
                current.grant?.questionId !== questionId ||
                current.grant.questionEntryId !== proposed.question.entryId ||
                JSON.stringify(current.grant.scope) !== JSON.stringify(scope)
              )
                throw new Error('native-manual-arc-fresh-author-answer-required');
              await ports.assertNativeWorkbenchEffect({
                projectPath: session.projectPath,
                sessionId,
                originalRequestId: scope.taskId,
                effect: {
                  taskId: scope.taskId,
                  toolId: 'record_arc_audit',
                  targets: scope.targets,
                },
              });
              await occurrence.assertCurrent();
              abort.throwIfAborted();
            } finally {
              if (
                questionChannel
                  .listPending(sessionId)
                  .some((question) => question.questionId === fullId)
              )
                questionChannel.resolve(sessionId, fullId, { kind: 'aborted' });
              await waiter;
            }
          }
          return execute(occurrence);
        },
      );
    },
    async atlasSyncPropose(sessionId, params, original, signal) {
      const session = getSession(sessionId);
      if (!session) throw new Error('atlas-sync-session-unavailable');
      const ports = await requireNativeDialogue(session.projectPath, []);
      if (
        original.sessionId !== sessionId ||
        original.toolOccurrence?.toolName !== 'atlas_sync_propose'
      )
        throw new Error('atlas-sync-native-proposal-original-required');
      return (
        await ports.proposeNativeAtlasSync({
          operation: {
            projectPath: session.projectPath,
            sessionId,
            originalRequestId: original.originalRequestId,
          },
          toolOccurrence: original.toolOccurrence,
          params,
          signal,
        })
      ).result;
    },
    async atlasSyncReview(sessionId, selection, original, options) {
      const session = getSession(sessionId);
      if (!session) throw new Error('atlas-sync-session-unavailable');
      const ports = await requireNativeDialogue(session.projectPath, []);
      if (
        original.sessionId !== sessionId ||
        original.toolOccurrence?.toolName !== 'atlas_sync_review'
      )
        throw new Error('atlas-sync-native-review-original-required');
      const child = await runtime.runAgentWithExplicitSystem(
        sessionId,
        'atlas-sync-review-agent',
        {},
        {
          ...options,
          allowedTools: ['chapter_read', ...UNIFIED_RETRIEVAL_TOOL_IDS, ...ATLAS_READ_TOOL_IDS],
          atlasSyncReview: { original, selection },
        },
      );
      if (
        !child.nativeAtlasSyncReviewLocator ||
        !['completed', 'stopped'].includes(child.terminal?.status ?? '')
      )
        throw new Error('atlas-sync-natural-review-locator-required');
      return ports.completeNativeAtlasSyncReview({
        operation: {
          projectPath: session.projectPath,
          sessionId,
          originalRequestId: original.originalRequestId,
        },
        toolOccurrence: original.toolOccurrence,
        selection,
        child: child.nativeAtlasSyncReviewLocator,
        signal: options.abort ?? new AbortController().signal,
      });
    },
    async atlasSyncApply(sessionId, params, original, signal) {
      const session = getSession(sessionId);
      if (!session) throw new Error('atlas-sync-session-unavailable');
      const ports = await requireNativeDialogue(session.projectPath, []);
      if (
        original.sessionId !== sessionId ||
        original.toolOccurrence?.toolName !== 'atlas_sync_apply'
      )
        throw new Error('atlas-sync-native-apply-original-required');
      return ports.applyNativeAtlasSync({
        operation: {
          projectPath: session.projectPath,
          sessionId,
          originalRequestId: original.originalRequestId,
        },
        toolOccurrence: original.toolOccurrence,
        selection: params.proposal,
        review: params.review,
        signal,
      });
    },
  };

  return {
    persistChainSnapshot,
    persistDurableChainCheckpoint,
    loadChapterSnapshot,
    claimChapterSnapshot,
    sealDurableChainRun,
    methods,
  };
}

export type ChapterCheckpointsAndOperations = ReturnType<
  typeof createChapterCheckpointsAndOperations
>;
