import type { z } from 'zod';
import {
  autoCreatedChapterFileContent,
  buildAcceptStoryDecisions,
  buildChapterAccept,
  type ChapterAcceptSkipReason,
  type ChapterBrief,
  type ChapterChainProjectInput,
  type PiNativeChapterSourceBasis,
} from '@closure/shared-contracts';
import { getSession } from '../../agent/session';
import {
  CHAIN_RUN_ACTIVE_ERROR_PREFIX,
  deriveCheckpointPolicy,
  type RunSnapshotSummary,
} from '../../contracts/run';
import { logger } from '../../logger';
import { stableStringify } from '../../nodes/writer-node';
import type { AuthorAnswer, ToolContext, ToolResult } from '../../types';
import {
  LEGACY_PAUSE_STAGES_BY_NODE,
  briefFromChapterBriefInput,
  buildChapterChainPostWriteOptions,
  isDiscardedLegacyPause,
  parseChainRunActiveHolder,
} from '../writeChapterPostWriteSupport';
import { dispatchAdjudicator } from './adjudicatorAndPrevFeedback';
import {
  readPlanEscalate,
  type LoadedChainProjectInput,
  type writeChapterParams,
} from './paramsAndProjectInput';
import type { WorkflowGateState } from './workflowPreFlightAndGuard';

export interface WorkflowChainExecutionOutcome {
  busyResult?: ToolResult;
  summary: RunSnapshotSummary;
  discardedLegacyPauseStage: string | null;
  acceptSkipReason: ChapterAcceptSkipReason | undefined;
  acceptSkipRunId: string | undefined;
  adjudication: Awaited<ReturnType<typeof dispatchAdjudicator>>;
  planEscalationCard: {
    source: 'brief-reviewer';
    episodeId: string;
    summary: string;
    hardFindings: ReturnType<typeof readPlanEscalate> extends infer T
      ? T extends { findings: infer F }
        ? F
        : never
      : never;
    softFindings: ReturnType<typeof readPlanEscalate> extends infer T
      ? T extends { findings: infer F }
        ? F
        : never
      : never;
    methodologyQuestions: string[];
  } | null;
  auditRescueSuggestion: {
    tool: 'run_audit_rescue';
    chapterId: string | undefined;
    reason: string;
  } | null;
  hasBlockFinding: boolean;
  contentDecisionRequired: boolean;
  isEscalatePause: boolean;
  authorContentDecision: AuthorAnswer | undefined;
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

export async function executeChapterChainAndDecide(args: {
  params: z.infer<typeof writeChapterParams>;
  ctx: ToolContext;
  project: LoadedChainProjectInput;
  initialArtifacts: Record<string, unknown>;
  gateState: WorkflowGateState;
  beforeDagStart?: (args: { artifacts: Record<string, unknown> }) => Promise<void>;
  control: (basis?: PiNativeChapterSourceBasis) => Record<string, unknown>;
}): Promise<WorkflowChainExecutionOutcome> {
  const { params, ctx, project, initialArtifacts, gateState, beforeDagStart, control } = args;
  const { continuation, landingPlan, landingTarget, executionLanding } = gateState;
  const episodeOutlines: ChapterChainProjectInput['episode_outlines'] = project.episode_outlines;
  const novelChapters = project.novelChapters;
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

  const sessionPermissionMode = getSession(ctx.sessionId)?.permissionMode ?? 'suggest';
  const policy = deriveCheckpointPolicy(sessionPermissionMode);
  const emitChainEvent = ctx.emitChainEvent;
  const emitChildEvent = ctx.emitChildEvent;
  const postWriteRunOptions = buildChapterChainPostWriteOptions(
    params.postWriteMode ?? ctx.postWriteModeOverride,
    project.creativePreferences,
  );
  let summary = await ctx.skillExecutor!.runChapterChain!(ctx.sessionId, initialArtifacts, {
    requirement: params.episodeId,
    nativeOperation: control() as never,
    ...(continuation ? { resume: { fromSnapshot: true } } : {}),
    abort: ctx.abort,
    onAccept,
    mode: policy,
    ...postWriteRunOptions,
    ...(emitChainEvent ? { emitChainEvent } : {}),
    ...(emitChildEvent ? { emitChildEvent } : {}),
    ...(beforeDagStart ? { beforeDagStart } : {}),
  });

  let discardedLegacyPauseStage: string | null = null;
  if (
    summary.status === 'error' &&
    (summary.errors ?? []).some((e) => e.startsWith(CHAIN_RUN_ACTIVE_ERROR_PREFIX))
  ) {
    const heldBy = parseChainRunActiveHolder(summary.errors);
    if (heldBy !== ctx.sessionId) {
      return {
        busyResult: buildActiveChainBusyResult(params.episodeId, summary),
        summary,
        discardedLegacyPauseStage,
        acceptSkipReason,
        acceptSkipRunId,
        adjudication: null,
        planEscalationCard: null,
        auditRescueSuggestion: null,
        hasBlockFinding: false,
        contentDecisionRequired: false,
        isEscalatePause: false,
        authorContentDecision: undefined,
      };
    }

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
    if (discardedLegacyPauseStage === null && briefChanged) {
      ctx.skillExecutor!.clearChainSnapshot?.(ctx.sessionId);
      logger.info(
        { sessionId: ctx.sessionId, episodeId: params.episodeId },
        'write_chapter: self-held paused chain + changed chapterBrief → abort snapshot + fresh rerun',
      );
    }
    summary = await ctx.skillExecutor!.runChapterChain!(ctx.sessionId, initialArtifacts, {
      requirement: params.episodeId,
      nativeOperation: control() as never,
      abort: ctx.abort,
      onAccept,
      mode: policy,
      ...postWriteRunOptions,
      ...(briefChanged || discardedLegacyPauseStage !== null
        ? {}
        : { resume: { fromSnapshot: true } }),
      ...(emitChainEvent ? { emitChainEvent } : {}),
      ...(emitChildEvent ? { emitChildEvent } : {}),
      ...(beforeDagStart ? { beforeDagStart } : {}),
    });
    if (
      summary.status === 'error' &&
      (summary.errors ?? []).some((e) => e.startsWith(CHAIN_RUN_ACTIVE_ERROR_PREFIX))
    ) {
      return {
        busyResult: buildActiveChainBusyResult(params.episodeId, summary),
        summary,
        discardedLegacyPauseStage,
        acceptSkipReason,
        acceptSkipRunId,
        adjudication: null,
        planEscalationCard: null,
        auditRescueSuggestion: null,
        hasBlockFinding: false,
        contentDecisionRequired: false,
        isEscalatePause: false,
        authorContentDecision: undefined,
      };
    }
  }

  const planEscalateAtDispatch = readPlanEscalate(summary);
  const hasBlockFinding = (summary.escalateFindings ?? []).some((f) => f.severity === 'block');
  const adjudicatorSnap =
    summary.routeDecision?.decision === 'escalate_user'
      ? ctx.skillExecutor!.getChainSnapshot?.(ctx.sessionId)
      : undefined;
  const compiledBriefForAdjudicator = (adjudicatorSnap?.artifacts?.['chapter_brief'] ??
    initialArtifacts['chapter_brief'] ??
    params.chapterBrief) as ChapterBrief | undefined;
  const compiledContractForAdjudicator =
    typeof adjudicatorSnap?.artifacts?.['scene_execution_contract_markdown'] === 'string'
      ? adjudicatorSnap.artifacts['scene_execution_contract_markdown']
      : typeof initialArtifacts['scene_execution_contract_markdown'] === 'string'
        ? initialArtifacts['scene_execution_contract_markdown']
        : undefined;
  const adjudication =
    summary.routeDecision?.decision === 'escalate_user'
      ? await dispatchAdjudicator(
          summary,
          compiledBriefForAdjudicator,
          ctx,
          initialArtifacts,
          undefined,
          compiledContractForAdjudicator,
          adjudicatorSnap,
        )
      : null;

  const planEscalationCard = planEscalateAtDispatch
    ? {
        source: 'brief-reviewer' as const,
        episodeId: params.episodeId,
        summary:
          planEscalateAtDispatch.summary ||
          '写前规划审核发现结构性冲突或硬缺口，需先修正规划再开写。',
        hardFindings: planEscalateAtDispatch.findings.filter((f) => f.severity === 'hard'),
        softFindings: planEscalateAtDispatch.findings.filter((f) => f.severity !== 'hard'),
        methodologyQuestions: planEscalateAtDispatch.findings
          .filter((f) => f.severity === 'hard')
          .slice(0, 4)
          .map(
            (f, idx) =>
              `${idx + 1}. 针对「${f.dimension}」的冲突（${f.note}），作者倾向如何调整本集分场/大纲或设定？`,
          ),
      }
    : null;

  const complianceRedlineDetected = (() => {
    const textPool = [
      summary.routeDecision?.reason ?? '',
      ...(summary.escalateFindings ?? []).map((f) => `${f.location} ${f.explanation} ${f.quote}`),
    ].join(' ');
    return /(?:合规红线|平台合规|敏感词|过审|尺度违规|compliance[_\s-]*redline|audit[_\s-]*rescue|platform[_\s-]*compliance|explicit[_\s-]*content)/i.test(
      textPool,
    );
  })();
  const auditRescueSuggestion =
    complianceRedlineDetected &&
    (summary.routeDecision?.decision === 'escalate_user' || hasBlockFinding)
      ? {
          tool: 'run_audit_rescue' as const,
          chapterId: summary.chapter_accept?.chapterId ?? landingTarget ?? params.chapterId,
          reason:
            '自审环检出平台合规红线或敏感表达风险，建议调用 run_audit_rescue 执行保福利微创转译（先预览后应用）。',
        }
      : null;

  const contentDecisionRequired = Boolean(
    summary.escalatePause ||
      summary.researchSuspension ||
      planEscalateAtDispatch ||
      summary.routeDecision?.decision === 'escalate_user',
  );
  const isEscalatePause = summary.status === 'paused' && summary.escalatePause === true;
  let authorContentDecision: AuthorAnswer | undefined;
  if (contentDecisionRequired && executionLanding && ctx.questionChannel) {
    const isPlanEscalationWithoutDraft = Boolean(planEscalateAtDispatch);
    const hardConflictSummaries = planEscalateAtDispatch
      ? (planEscalateAtDispatch.findings.some((f) => f.severity === 'hard')
          ? planEscalateAtDispatch.findings.filter((f) => f.severity === 'hard')
          : planEscalateAtDispatch.findings
        )
          .slice(0, 2)
          .map((f) => {
            const raw = `${f.dimension}：${f.note}`.replace(/\s+/g, ' ').trim();
            return raw.length <= 120 ? raw : `${raw.slice(0, 119)}…`;
          })
      : [];
    const conflictInlineBlock =
      hardConflictSummaries.length > 0
        ? `\n主要冲突：\n${hardConflictSummaries.map((line, i) => `${i + 1}. ${line}`).join('\n')}`
        : '';
    const questionText = isPlanEscalationWithoutDraft
      ? `写前规划审核发现结构性冲突或硬缺口，本章尚未开写正文。${conflictInlineBlock}\n请确认按审阅意见修正规划后继续写，或先讨论规划冲突。`
      : '章节核查或审读发现仍需讨论的内容问题。原生检查点与已有候选已经保留；请说明先解决什么，或保留草稿结束本轮。';
    const candidates = isPlanEscalationWithoutDraft
      ? [{ headline: '按审阅意见修正规划并继续写' }, { headline: '先讨论规划冲突，暂不开写' }]
      : [{ headline: '保留草稿，先讨论问题' }, { headline: '保留草稿，结束本轮' }];
    if (ctx.manualChapter) {
      if (
        typeof summary.runId !== 'string' ||
        !summary.runId ||
        !ctx.skillExecutor!.publishManualChapterQuestion
      ) {
        throw new Error('native-manual-chapter-content-checkpoint-unavailable');
      }
      await ctx.skillExecutor!.publishManualChapterQuestion({
        author: ctx.manualChapter.author,
        questionId: `chapter-content:${summary.runId}`,
        runId: summary.runId,
        text: questionText,
        candidates,
      });
    }
    authorContentDecision = await ctx.questionChannel.register(
      ctx.sessionId,
      {
        questionId: `chapter-content:${summary.runId}`,
        projectPath: ctx.projectPath,
        createdAt: Date.now(),
        question: questionText,
        candidates,
      },
      ctx.abort,
    );
    ctx.abort.throwIfAborted();
  }

  return {
    summary,
    discardedLegacyPauseStage,
    acceptSkipReason,
    acceptSkipRunId,
    adjudication,
    planEscalationCard,
    auditRescueSuggestion,
    hasBlockFinding,
    contentDecisionRequired,
    isEscalatePause,
    authorContentDecision,
  };
}
