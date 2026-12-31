import { CHAIN_RUN_ACTIVE_ERROR_PREFIX, type RunSnapshotSummary } from '../../contracts/run';
import type { AuthorPlanOverrideAck } from '../../nodes/writerNodeAuthorialHelper';
import type { AuthorAnswer, ToolContext } from '../../types';
import {
  collectAcknowledgedOverrideDetails,
  evaluatePostChainDecisionState,
  hasNonEmptyDraftProse,
  isAuthorPlanOverrideDecision,
  isAuthorResearchOverrideDecision,
  isAuthorReviewAcceptDecision,
} from './workflowContentDecision';

type PlanEscalateAtDispatch = Awaited<
  ReturnType<typeof evaluatePostChainDecisionState>
>['planEscalateAtDispatch'];

const MAX_PRE_DRAFT_OVERRIDE_RESUMES = 2;
const MAX_REVIEW_ACCEPT_RESUMES = 1;

export function isChainRunActiveError(summary: RunSnapshotSummary): boolean {
  return (
    summary.status === 'error' &&
    (summary.errors ?? []).some((e) => e.startsWith(CHAIN_RUN_ACTIVE_ERROR_PREFIX))
  );
}

export function classifyAuthorContentDecision(args: {
  summary: RunSnapshotSummary;
  planEscalateAtDispatch: PlanEscalateAtDispatch;
  authorContentDecision: AuthorAnswer | undefined;
  overrideResumeCount: number;
  reviewAcceptResumeCount: number;
}) {
  const { summary, planEscalateAtDispatch, authorContentDecision } = args;
  const hasDraft = hasNonEmptyDraftProse(summary);
  const isPaused = summary.status === 'paused';
  const isPlanOverride =
    Boolean(planEscalateAtDispatch) &&
    isPaused &&
    !hasDraft &&
    isAuthorPlanOverrideDecision(authorContentDecision);
  const isResearchOverride =
    !planEscalateAtDispatch &&
    Boolean(summary.researchSuspension) &&
    isPaused &&
    !hasDraft &&
    isAuthorResearchOverrideDecision(authorContentDecision);
  const isReviewAcceptOverride =
    !planEscalateAtDispatch &&
    !summary.researchSuspension &&
    isPaused &&
    summary.escalatePause === true &&
    hasDraft &&
    isAuthorReviewAcceptDecision(authorContentDecision);
  return {
    isPlanOverride,
    canTryPreDraftOverride:
      (isPlanOverride || isResearchOverride) &&
      args.overrideResumeCount < MAX_PRE_DRAFT_OVERRIDE_RESUMES,
    canTryReviewAcceptOverride:
      isReviewAcceptOverride && args.reviewAcceptResumeCount < MAX_REVIEW_ACCEPT_RESUMES,
    shouldSupersedePlanEscalateForHandover:
      Boolean(planEscalateAtDispatch) &&
      !isPlanOverride &&
      isPaused &&
      !hasDraft &&
      authorContentDecision?.kind !== 'aborted',
  };
}

export async function canQualifyResumeOverride(
  ctx: ToolContext,
  landingTarget: string | undefined,
  hasLandingPlan: boolean,
): Promise<boolean> {
  await ctx.manualChapter?.validateSource();
  ctx.abort.throwIfAborted();
  if (!landingTarget) return true;
  const author = ctx.manualChapter?.author ?? ctx.nativeTurnReference;
  return Boolean(
    author &&
      ctx.skillExecutor?.qualifyChapterLanding &&
      (await ctx.skillExecutor.qualifyChapterLanding(
        ctx.sessionId,
        author,
        landingTarget,
        hasLandingPlan,
      )),
  );
}

export function buildAuthorPlanOverrideAck(args: {
  episodeId: string;
  summary: RunSnapshotSummary;
  planEscalateAtDispatch: PlanEscalateAtDispatch;
  isPlanOverride: boolean;
  entityDisplayNames: Readonly<Record<string, string>>;
}): AuthorPlanOverrideAck {
  const { episodeId, summary, planEscalateAtDispatch, isPlanOverride, entityDisplayNames } = args;
  const { acknowledgedConflictSummary, acknowledgedIssues, acknowledgedTargets } =
    collectAcknowledgedOverrideDetails({
      planEscalateAtDispatch,
      researchSuspension: summary.researchSuspension,
      entityDisplayNames,
    });
  const priorApprovedDeviations = summary.researchSuspension?.evidence?.deviations;
  return {
    planOverrideAcknowledged: true,
    episodeId,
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
}
