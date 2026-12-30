import { getSession, loadSession } from '../../agent/session';
import { M2_CORE_READONLY_TOOL_IDS } from '../../agent/agentDefinitions';
import { registry } from '../../tool/registry';
import { logger } from '../../logger';
import { getDurableRunBridge } from '../durableRunBridge';
import { createNativeChapterOperation } from '../../nodes/native-chapter-operation';
import { WRITER_READONLY_TOOL_IDS } from '../../nodes/writer-node';
import { filterToolsForPolicy, isChainConsultationTool } from '../toolPolicy';
import {
  CHAIN_COUNCIL_MEMBER_ALLOWED_TOOLS,
  CHAIN_COUNCIL_MEMBER_ROLE,
  CHAIN_RESEARCHER_ALLOWED_TOOLS,
  CHAIN_RESEARCHER_ROLE,
} from '../../tool/chain-consultation-tools';
import { releaseActiveChainGuardForSession } from './eventsAndGuards';
import { createChapterCheckpointPersistence } from './chapterCheckpointPersistence';
import { createChapterManualAndLandingOps } from './chapterManualAndLandingOps';
import { createChapterSyncAndAuxOps } from './chapterSyncAndAuxOps';
import type { NativeDialogueBridge } from './nativeDialogueBridge';
import type { WorkflowRuntime } from './types/workflowRuntimeContract';
import type { WorkflowRuntimeContext } from './types/runtimeOptionsAndLeaderTypes';

export function createChapterCheckpointsAndOperations(
  ctx: WorkflowRuntimeContext,
  bridge: NativeDialogueBridge,
) {
  const {
    runState,
    nativeDialogue,
    chapterOperations,
    chapterCheckpointRefs,
    chapterCheckpointClaims,
    chapterOperationControls,
    projectToolSpecForNative,
  } = ctx;

  const persistence = createChapterCheckpointPersistence(ctx);
  const manualAndLanding = createChapterManualAndLandingOps(ctx, bridge);
  const syncAndAux = createChapterSyncAndAuxOps(ctx, bridge);

  const methods: Pick<
    WorkflowRuntime,
    | 'cancelChapterOperation'
    | 'loadChainSnapshotForResume'
    | 'claimChapterSnapshotForResume'
    | 'persistClaimedChapterSnapshotRunning'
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
          ? await persistence.loadChapterSnapshot(
              sessionId,
              session.projectPath,
              expectedRunId,
              true,
            )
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
        await persistence.persistDurableChainCheckpoint(sessionId, 'final', {
          ...snapshot,
          status: 'aborted',
        });
      }
      chapterOperations.delete(sessionId);
      chapterOperationControls.delete(sessionId);
    },

    loadChainSnapshotForResume: persistence.loadChapterSnapshot,
    claimChapterSnapshotForResume: persistence.claimChapterSnapshot,
    persistClaimedChapterSnapshotRunning: persistence.persistClaimedRunningSnapshot,
    releaseChapterSnapshotResume(sessionId) {
      chapterCheckpointClaims.delete(sessionId);
      persistence.clearPrePersistedRunning(sessionId);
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

    ...manualAndLanding,
    ...syncAndAux,

    resumeRun(sessionId) {
      return runState.resumeRun(sessionId);
    },

    clearChainSnapshot(sessionId) {
      chapterCheckpointRefs.delete(sessionId);
      chapterCheckpointClaims.delete(sessionId);
      persistence.clearPrePersistedRunning(sessionId);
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
  };

  return {
    ...persistence,
    methods,
  };
}

export type ChapterCheckpointsAndOperations = ReturnType<
  typeof createChapterCheckpointsAndOperations
>;
