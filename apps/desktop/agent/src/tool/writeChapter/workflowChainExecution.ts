import type { z } from 'zod';
import {
  autoCreatedChapterFileContent,
  buildAcceptStoryDecisions,
  buildChapterAccept,
  chapterCheckpointProfileSchema,
  type ChapterAcceptSkipReason,
  type ChapterBrief,
  type ChapterChainProjectInput,
  type ChapterCheckpointProfile,
  type PiNativeChapterSourceBasis,
} from '@closure/shared-contracts';
import { getSession } from '../../agent/session';
import { loadProjectCardSchemaSync } from '../../context/sharedStoryContext';
import {
  CHAIN_RUN_ACTIVE_ERROR_PREFIX,
  deriveCheckpointPolicy,
  type RunSnapshotSummary,
} from '../../contracts/run';
import { logger } from '../../logger';
import { nativeChapterSourceRevision } from '../../nodes/researchArchiveReuseHelper';
import { stableStringify } from '../../nodes/writer-node';
import type { AuthorPlanOverrideAck } from '../../nodes/writerNodeAuthorialHelper';
import {
  createSessionSteeringDrainer,
  runWithChainSteeringDrainer,
} from '../../runtime/chainRunner';
import type { AuthorAnswer, ToolContext, ToolResult } from '../../types';
import { PREWRITE_DIRECTOR_RESOLUTION_ARTIFACT_KEY } from '../chain-consultation-tools';
import { attachPrewriteDirectorResolution } from '../chainConsultationGuards';
import {
  PREWRITE_DIRECTOR_RESOLUTION_SCOPE_ARTIFACT_KEY,
  computePrewriteScopeFingerprint,
} from '../prewriteScopeHelper';
import {
  LEGACY_PAUSE_STAGES_BY_NODE,
  briefFromChapterBriefInput,
  buildChapterChainPostWriteOptions,
  isDiscardedLegacyPause,
  parseChainRunActiveHolder,
  supersedePlanEscalatePauseForLeaderHandover,
} from '../writeChapterPostWriteSupport';
import type { LoadedChainProjectInput, writeChapterParams } from './paramsAndProjectInput';
import { resolveSessionChapterAllowAdult } from './preWriteValveInput';
import {
  buildEntityDisplayNameMap,
  collectAcknowledgedOverrideDetails,
  evaluatePostChainDecisionState,
  hasNonEmptyDraftProse,
  isAuthorPlanOverrideDecision,
  isAuthorResearchOverrideDecision,
  promptAuthorContentDecision,
} from './workflowContentDecision';
import type { WorkflowGateState } from './workflowPreFlightAndGuard';

type PostChainDecision = Awaited<ReturnType<typeof evaluatePostChainDecisionState>>;

export interface WorkflowChainExecutionOutcome {
  busyResult?: ToolResult;
  summary: RunSnapshotSummary;
  discardedLegacyPauseStage: string | null;
  acceptSkipReason: ChapterAcceptSkipReason | undefined;
  acceptSkipRunId: string | undefined;
  adjudication: PostChainDecision['adjudication'];
  planEscalationCard: PostChainDecision['planEscalationCard'];
  auditRescueSuggestion: PostChainDecision['auditRescueSuggestion'];
  hasBlockFinding: boolean;
  contentDecisionRequired: boolean;
  isEscalatePause: boolean;
  authorContentDecision: AuthorAnswer | undefined;
  planReviewOverriddenByAuthor?: boolean;
  escalateSupersededByLeaderHandover?: boolean;
}

export function buildActiveChainBusyResult(episodeId: string, s: RunSnapshotSummary): ToolResult {
  return {
    title: `write_chapter: ${episodeId}`,
    output: [
      `status: ${s.status}`,
      `errors: ${s.errors.join('; ')}`,
      '',
      '本章未能开始：项目已有活动章节任务。请查看原任务、保留草稿及当前作者内容问题；运行中等待实际终态，停止需通过实际任务控制。历史检查点不授予续跑或落盘权限。',
    ].join('\n'),
  };
}

function buildBusyOutcome(args: {
  episodeId: string;
  summary: RunSnapshotSummary;
  discardedLegacyPauseStage: string | null;
  acceptSkipReason: ChapterAcceptSkipReason | undefined;
  acceptSkipRunId: string | undefined;
  authorContentDecision?: AuthorAnswer;
  planReviewOverriddenByAuthor?: boolean;
}): WorkflowChainExecutionOutcome {
  return {
    busyResult: buildActiveChainBusyResult(args.episodeId, args.summary),
    summary: args.summary,
    discardedLegacyPauseStage: args.discardedLegacyPauseStage,
    acceptSkipReason: args.acceptSkipReason,
    acceptSkipRunId: args.acceptSkipRunId,
    adjudication: null,
    planEscalationCard: null,
    auditRescueSuggestion: null,
    hasBlockFinding: false,
    contentDecisionRequired: false,
    isEscalatePause: false,
    authorContentDecision: args.authorContentDecision,
    ...(args.planReviewOverriddenByAuthor ? { planReviewOverriddenByAuthor: true } : {}),
  };
}

export async function executeChapterChainAndDecide(args: {
  params: z.infer<typeof writeChapterParams>;
  ctx: ToolContext;
  project: LoadedChainProjectInput;
  initialArtifacts: Record<string, unknown>;
  gateState: WorkflowGateState;
  beforeDagStart?: (args: {
    artifacts: Record<string, unknown>;
    emitPhase?: (
      phaseLabel: import('../chainConsultationGuards').PrewriteConsultationPhaseLabel,
    ) => void;
  }) => Promise<void>;
  control: (basis?: PiNativeChapterSourceBasis) => Record<string, unknown>;
}): Promise<WorkflowChainExecutionOutcome> {
  const { params, ctx, project, initialArtifacts, gateState, beforeDagStart, control } = args;
  const { continuation, landingPlan, landingTarget, executionLanding } = gateState;
  const { episode_outlines: episodeOutlines, novelChapters } = project;
  const directChapterId = params.chapterId;
  if (landingTarget) {
    initialArtifacts.target_chapter_id = landingTarget;
    initialArtifacts.native_enhanced_chapter_target = {
      chapterId: landingTarget,
      title: landingPlan?.title ?? '',
    };
  }
  if (landingPlan) initialArtifacts.chapter_creation_plan = { ...landingPlan };

  let acceptSkipReason: ChapterAcceptSkipReason | undefined;
  let acceptSkipRunId: string | undefined;
  const onAccept = (
    snapshot: { runId: string; artifacts: Record<string, unknown> },
    acceptCtx: { nowISO: string },
  ) => {
    const result = buildChapterAccept(snapshot, {
      nowISO: acceptCtx.nowISO,
      episodeId: params.episodeId,
      ...(episodeOutlines ? { episodeOutlines } : {}),
      ...(novelChapters ? { novelChapters } : {}),
      ...(directChapterId ? { directChapterId } : {}),
    });
    if ('skipReason' in result && result.skipReason === 'no-chapter' && landingPlan) {
      const draft = snapshot.artifacts['draft.initial'] as
        | { text?: unknown; wordCount?: number }
        | undefined;
      if (typeof draft?.text === 'string' && draft.text.trim()) {
        const storyDecisions = buildAcceptStoryDecisions({
          routeDecision: snapshot.artifacts.route_decision as Parameters<
            typeof buildAcceptStoryDecisions
          >[0]['routeDecision'],
          episodeId: params.episodeId,
          runId: snapshot.runId,
          nowISO: acceptCtx.nowISO,
        });
        snapshot.artifacts.chapter_creation_plan = { ...landingPlan };
        return {
          chapterId: landingPlan.stem,
          runId: snapshot.runId,
          candidate: {
            title: landingPlan.title,
            content: autoCreatedChapterFileContent(landingPlan, draft.text),
            ...(draft.wordCount !== undefined ? { wordCount: draft.wordCount } : {}),
          },
          ...(storyDecisions?.length ? { storyDecisions } : {}),
        };
      }
    }
    if ('skipReason' in result) {
      acceptSkipReason = result.skipReason;
      if (result.skipReason === 'no-chapter') acceptSkipRunId = snapshot.runId;
    }
    return result;
  };

  const parseCheckpointProfile = (value: unknown): ChapterCheckpointProfile | undefined => {
    const parsed = chapterCheckpointProfileSchema.safeParse(value);
    return parsed.success ? parsed.data : undefined;
  };
  const checkpointProfile =
    parseCheckpointProfile((params as { checkpointProfile?: unknown }).checkpointProfile) ??
    parseCheckpointProfile(ctx.checkpointProfileOverride) ??
    parseCheckpointProfile(initialArtifacts['checkpoint_profile']);
  if (checkpointProfile) initialArtifacts.checkpoint_profile = checkpointProfile;
  const sessionPermissionMode = getSession(ctx.sessionId)?.permissionMode ?? 'suggest';
  const policy = deriveCheckpointPolicy(sessionPermissionMode, checkpointProfile);
  const emitChainEvent = ctx.emitChainEvent;
  const emitChildEvent = ctx.emitChildEvent;
  const drainSteeringMessages = createSessionSteeringDrainer(ctx.sessionId, ctx.projectPath);
  const postWriteRunOptions = buildChapterChainPostWriteOptions(
    params.postWriteMode ?? ctx.postWriteModeOverride,
    project.creativePreferences,
  );
  const runChainWithOptions = (
    resumeFromSnapshot: boolean,
    planOverrideAck?: AuthorPlanOverrideAck,
  ) =>
    runWithChainSteeringDrainer(drainSteeringMessages, () =>
      ctx.skillExecutor!.runChapterChain!(ctx.sessionId, initialArtifacts, {
        requirement: params.episodeId,
        nativeOperation: control() as never,
        ...(resumeFromSnapshot
          ? { resume: { fromSnapshot: true, ...(planOverrideAck ? { planOverrideAck } : {}) } }
          : {}),
        abort: ctx.abort,
        onAccept,
        mode: policy,
        ...postWriteRunOptions,
        ...(emitChainEvent ? { emitChainEvent } : {}),
        ...(emitChildEvent ? { emitChildEvent } : {}),
        ...(beforeDagStart ? { beforeDagStart } : {}),
      }),
    );

  const activeChapterId = landingTarget ?? params.chapterId;
  const activeAllowAdult = resolveSessionChapterAllowAdult(
    initialArtifacts,
    ctx.projectPath,
    params.episodeId,
    activeChapterId,
    { novelChapters },
  );
  let summary = await runChainWithOptions(Boolean(continuation));

  const makeBusy = (extra?: Partial<Parameters<typeof buildBusyOutcome>[0]>) =>
    buildBusyOutcome({
      episodeId: params.episodeId,
      summary,
      discardedLegacyPauseStage,
      acceptSkipReason,
      acceptSkipRunId,
      ...extra,
    });
  let discardedLegacyPauseStage: string | null = null;
  if (
    summary.status === 'error' &&
    (summary.errors ?? []).some((e) => e.startsWith(CHAIN_RUN_ACTIVE_ERROR_PREFIX))
  ) {
    const heldBy = parseChainRunActiveHolder(summary.errors);
    if (heldBy !== ctx.sessionId) return makeBusy();

    const pausedSnapshot = ctx.skillExecutor!.getChainSnapshot?.(ctx.sessionId);
    if (isDiscardedLegacyPause(pausedSnapshot)) {
      discardedLegacyPauseStage =
        LEGACY_PAUSE_STAGES_BY_NODE[
          typeof pausedSnapshot?.currentNodeId === 'string' ? pausedSnapshot.currentNodeId : ''
        ] ?? null;
      ctx.skillExecutor!.clearChainSnapshot?.(ctx.sessionId);
      logger.info(
        {
          sessionId: ctx.sessionId,
          episodeId: params.episodeId,
          stage: discardedLegacyPauseStage,
          currentNodeId: pausedSnapshot?.currentNodeId,
        },
        'write_chapter: paused chain at retired legacy stage → snapshot discarded + fresh rerun',
      );
    }
    const snapBrief = briefFromChapterBriefInput(pausedSnapshot);
    const nextBrief = params.chapterBrief as ChapterBrief | undefined;
    const briefChanged =
      nextBrief !== undefined &&
      snapBrief !== undefined &&
      stableStringify(nextBrief) !== stableStringify(snapBrief);
    const priorPrewrite =
      typeof pausedSnapshot?.artifacts?.[PREWRITE_DIRECTOR_RESOLUTION_ARTIFACT_KEY] === 'string'
        ? pausedSnapshot.artifacts[PREWRITE_DIRECTOR_RESOLUTION_ARTIFACT_KEY].trim()
        : '';
    if (discardedLegacyPauseStage === null && briefChanged) {
      const pausedBriefInput = pausedSnapshot?.artifacts?.chapter_brief_input as
        | { episodeId?: unknown; chapterId?: unknown }
        | undefined;
      const pausedEp = pausedBriefInput?.episodeId;
      if (
        priorPrewrite &&
        initialArtifacts[PREWRITE_DIRECTOR_RESOLUTION_ARTIFACT_KEY] === undefined &&
        pausedEp === params.episodeId &&
        pausedSnapshot?.artifacts &&
        nativeChapterSourceRevision(pausedSnapshot.artifacts, params.episodeId) ===
          nativeChapterSourceRevision(initialArtifacts, params.episodeId)
      ) {
        const nextScope = computePrewriteScopeFingerprint({
          projectPath: ctx.projectPath,
          episodeId: params.episodeId,
          chapterId: activeChapterId,
          artifacts: initialArtifacts,
          allowAdult: activeAllowAdult,
          readContext: ctx.readContext,
          outlineV2: project.outlineV2,
        });
        const storedScope =
          pausedSnapshot.artifacts[PREWRITE_DIRECTOR_RESOLUTION_SCOPE_ARTIFACT_KEY];
        const pausedPath = pausedSnapshot.projectPath || ctx.projectPath;
        const pausedChId =
          typeof pausedBriefInput?.chapterId === 'string' ? pausedBriefInput.chapterId : undefined;
        const pausedScope =
          typeof storedScope === 'string'
            ? storedScope
            : computePrewriteScopeFingerprint({
                projectPath: pausedPath,
                episodeId: pausedEp,
                chapterId: pausedChId,
                artifacts: pausedSnapshot.artifacts,
                allowAdult: resolveSessionChapterAllowAdult(
                  pausedSnapshot.artifacts,
                  pausedPath,
                  pausedEp,
                  pausedChId,
                  { novelChapters },
                ),
                outlineV2: pausedSnapshot.artifacts['outline_v2'],
              });
        if (pausedScope === nextScope) {
          attachPrewriteDirectorResolution(
            [initialArtifacts],
            priorPrewrite,
            PREWRITE_DIRECTOR_RESOLUTION_ARTIFACT_KEY,
            nextScope,
          );
          logger.info(
            { sessionId: ctx.sessionId, episodeId: params.episodeId },
            'write_chapter: reused director_prewrite_resolution across local brief revision (canon unchanged)',
          );
        }
      }
      ctx.skillExecutor!.clearChainSnapshot?.(ctx.sessionId);
      logger.info(
        { sessionId: ctx.sessionId, episodeId: params.episodeId },
        'write_chapter: self-held paused chain + changed chapterBrief → abort snapshot + fresh rerun',
      );
    }
    summary = await runChainWithOptions(!(briefChanged || discardedLegacyPauseStage !== null));
    if (
      summary.status === 'error' &&
      (summary.errors ?? []).some((e) => e.startsWith(CHAIN_RUN_ACTIVE_ERROR_PREFIX))
    ) {
      return makeBusy();
    }
  }

  let decisionState = await evaluatePostChainDecisionState({
    summary,
    params,
    ctx,
    initialArtifacts,
    landingTarget,
  });
  let authorContentDecision: AuthorAnswer | undefined;
  let planReviewOverriddenByAuthor = false;
  let escalateSupersededByLeaderHandover = false;

  const MAX_PRE_DRAFT_OVERRIDE_RESUMES = 2;
  let overrideResumeCount = 0;

  const entityDisplayNames = buildEntityDisplayNameMap(
    initialArtifacts['asset_cards'] ?? project.asset_cards,
    { allowAdult: activeAllowAdult, cardSchema: loadProjectCardSchemaSync(ctx.projectPath) },
  );
  while (decisionState.contentDecisionRequired && executionLanding && ctx.questionChannel) {
    authorContentDecision = await promptAuthorContentDecision({
      ctx,
      summary,
      planEscalateAtDispatch: decisionState.planEscalateAtDispatch,
      episodeId: params.episodeId,
      entityDisplayNames,
    });

    const isPlanOverride =
      Boolean(decisionState.planEscalateAtDispatch) &&
      summary.status === 'paused' &&
      !hasNonEmptyDraftProse(summary) &&
      isAuthorPlanOverrideDecision(authorContentDecision);
    const isResearchOverride =
      !decisionState.planEscalateAtDispatch &&
      Boolean(summary.researchSuspension) &&
      summary.status === 'paused' &&
      !hasNonEmptyDraftProse(summary) &&
      isAuthorResearchOverrideDecision(authorContentDecision);

    if (
      (!isPlanOverride && !isResearchOverride) ||
      overrideResumeCount >= MAX_PRE_DRAFT_OVERRIDE_RESUMES
    ) {
      if (
        Boolean(decisionState.planEscalateAtDispatch) &&
        !isPlanOverride &&
        summary.status === 'paused' &&
        !hasNonEmptyDraftProse(summary) &&
        authorContentDecision?.kind !== 'aborted'
      ) {
        escalateSupersededByLeaderHandover = true;
        await supersedePlanEscalatePauseForLeaderHandover(ctx, summary.runId);
      }
      break;
    }

    await ctx.manualChapter?.validateSource();
    ctx.abort.throwIfAborted();
    const author = ctx.manualChapter?.author ?? ctx.nativeTurnReference;
    const canResumeOverride = !landingTarget
      ? true
      : Boolean(
          author &&
            ctx.skillExecutor?.qualifyChapterLanding &&
            (await ctx.skillExecutor.qualifyChapterLanding(
              ctx.sessionId,
              author,
              landingTarget,
              !!landingPlan,
            )),
        );
    if (!canResumeOverride) {
      break;
    }

    const { acknowledgedConflictSummary, acknowledgedIssues, acknowledgedTargets } =
      collectAcknowledgedOverrideDetails({
        planEscalateAtDispatch: decisionState.planEscalateAtDispatch,
        researchSuspension: summary.researchSuspension,
        entityDisplayNames,
      });
    const priorApprovedDeviations = summary.researchSuspension?.evidence?.deviations;
    const planOverrideAck: AuthorPlanOverrideAck = {
      planOverrideAcknowledged: true,
      episodeId: params.episodeId,
      ...(summary.runId ? { priorRunId: summary.runId } : {}),
      source: isPlanOverride ? 'plan-escalation' : 'research-suspension',
      acknowledgedAt: new Date().toISOString(),
      acknowledgedConflictSummary,
      ...(acknowledgedIssues.length > 0 ? { acknowledgedIssues } : {}),
      ...(acknowledgedTargets.length > 0 ? { acknowledgedTargets } : {}),
      ...(priorApprovedDeviations && priorApprovedDeviations.length > 0
        ? { approvedDeviations: priorApprovedDeviations }
        : {}),
    };

    logger.info(
      {
        sessionId: ctx.sessionId,
        episodeId: params.episodeId,
        priorRunId: summary.runId,
        overrideSource: planOverrideAck.source,
      },
      'write_chapter: author explicitly overrode pre-draft pause; resuming paused chain into draft writer',
    );
    planReviewOverriddenByAuthor = true;
    overrideResumeCount += 1;
    acceptSkipReason = undefined;
    acceptSkipRunId = undefined;
    summary = await runChainWithOptions(true, planOverrideAck);
    if (
      summary.status === 'error' &&
      (summary.errors ?? []).some((e) => e.startsWith(CHAIN_RUN_ACTIVE_ERROR_PREFIX))
    ) {
      return makeBusy({ authorContentDecision, planReviewOverriddenByAuthor });
    }
    decisionState = await evaluatePostChainDecisionState({
      summary,
      params,
      ctx,
      initialArtifacts,
      landingTarget,
    });
    if (!decisionState.contentDecisionRequired) {
      break;
    }
  }

  return {
    summary,
    discardedLegacyPauseStage,
    acceptSkipReason,
    acceptSkipRunId,
    adjudication: decisionState.adjudication,
    planEscalationCard: decisionState.planEscalationCard,
    auditRescueSuggestion: decisionState.auditRescueSuggestion,
    hasBlockFinding: decisionState.hasBlockFinding,
    contentDecisionRequired: decisionState.contentDecisionRequired,
    isEscalatePause: escalateSupersededByLeaderHandover ? false : decisionState.isEscalatePause,
    authorContentDecision,
    ...(planReviewOverriddenByAuthor ? { planReviewOverriddenByAuthor: true } : {}),
    ...(escalateSupersededByLeaderHandover ? { escalateSupersededByLeaderHandover: true } : {}),
  };
}
