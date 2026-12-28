import type { z } from 'zod';
import type { ChapterBrief } from '@closure/shared-contracts';
import type { RunSnapshotSummary } from '../../contracts/run';
import type { AuthorAnswer, ToolContext } from '../../types';
import { dispatchAdjudicator } from './adjudicatorAndPrevFeedback';
import { readPlanEscalate, type writeChapterParams } from './paramsAndProjectInput';

const PLAN_REVIEW_DIMENSION_LABELS: Readonly<Record<string, string>> = {
  'red-line': '红线约束',
  'info-gap-control': '信息差控制',
  'drama-quality': '戏剧张力',
  'premise-compliance': '设定契合',
  'pacing-budget': '节奏控制',
  pacing: '节奏控制',
  'character-voice': '角色声线',
  voice: '角色声线',
  'book-fit': '全书契合',
  writability: '可写性',
};

export const PLAN_ESCALATION_OVERRIDE_CANDIDATE_INDEX = 2;
export const PLAN_ESCALATION_OVERRIDE_HEADLINE = '我已知晓冲突，直接按当前规划开写';

export function formatPlanReviewDimensionLabel(dimension: string): string {
  const trimmed = dimension.trim();
  if (!trimmed) return '规划项';
  return PLAN_REVIEW_DIMENSION_LABELS[trimmed.toLowerCase()] ?? trimmed;
}

export function hasNonEmptyDraftProse(summary: RunSnapshotSummary): boolean {
  return (
    (typeof summary.draftText === 'string' && summary.draftText.trim().length > 0) ||
    (typeof summary.draftContent === 'string' && summary.draftContent.trim().length > 0)
  );
}

export function isAuthorPlanOverrideDecision(decision: AuthorAnswer | undefined): boolean {
  return (
    decision?.kind === 'candidate' && decision.index === PLAN_ESCALATION_OVERRIDE_CANDIDATE_INDEX
  );
}

export async function evaluatePostChainDecisionState(args: {
  summary: RunSnapshotSummary;
  params: z.infer<typeof writeChapterParams>;
  ctx: ToolContext;
  initialArtifacts: Record<string, unknown>;
  landingTarget: string | undefined;
}) {
  const { summary, params, ctx, initialArtifacts, landingTarget } = args;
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
              `${idx + 1}. 针对「${formatPlanReviewDimensionLabel(f.dimension)}」的冲突（${f.note}），作者倾向如何调整本集分场/大纲或设定？`,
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
  return {
    planEscalateAtDispatch,
    hasBlockFinding,
    adjudication,
    planEscalationCard,
    auditRescueSuggestion,
    contentDecisionRequired,
    isEscalatePause,
  };
}

export async function promptAuthorContentDecision(args: {
  ctx: ToolContext;
  summary: RunSnapshotSummary;
  planEscalateAtDispatch: ReturnType<typeof readPlanEscalate>;
}): Promise<AuthorAnswer> {
  const { ctx, summary, planEscalateAtDispatch } = args;
  const isPlanEscalationWithoutDraft = Boolean(planEscalateAtDispatch);
  const hardConflictSummaries = planEscalateAtDispatch
    ? (planEscalateAtDispatch.findings.some((f) => f.severity === 'hard')
        ? planEscalateAtDispatch.findings.filter((f) => f.severity === 'hard')
        : planEscalateAtDispatch.findings
      )
        .slice(0, 2)
        .map((f) => {
          const raw = `${formatPlanReviewDimensionLabel(f.dimension)}：${f.note}`
            .replace(/\s+/g, ' ')
            .trim();
          return raw.length <= 120 ? raw : `${raw.slice(0, 119)}…`;
        })
    : [];
  const conflictInlineBlock =
    hardConflictSummaries.length > 0
      ? `\n\n主要冲突：\n${hardConflictSummaries.map((line, i) => `${i + 1}. ${line}`).join('\n')}`
      : '';
  const questionText = isPlanEscalationWithoutDraft
    ? `写前规划审核发现结构性冲突或硬缺口，本章尚未开写正文。${conflictInlineBlock}\n\n请确认按审阅意见修正规划后继续写、先讨论规划冲突，或直接按当前规划开写。`
    : '章节核查或审读发现仍需讨论的内容问题。原生检查点与已有候选已经保留；请说明先解决什么，或保留草稿结束本轮。';
  const candidates = isPlanEscalationWithoutDraft
    ? [
        { headline: '按审阅意见修正规划并继续写' },
        { headline: '先讨论规划冲突，暂不开写' },
        { headline: PLAN_ESCALATION_OVERRIDE_HEADLINE },
      ]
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
  const decision = await ctx.questionChannel!.register(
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
  return decision;
}
