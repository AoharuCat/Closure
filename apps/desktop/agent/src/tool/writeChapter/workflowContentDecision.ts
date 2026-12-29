import type { z } from 'zod';
import {
  isAdultOnlyAssetCard,
  type CardSchemaSpec,
  type ChapterBrief,
} from '@closure/shared-contracts';
import type { RunSnapshotSummary } from '../../contracts/run';
import { extractOverrideTargetKeys } from '../../nodes/writerNodeAuthorialHelper';
import type { AuthorAnswer, ToolContext } from '../../types';
import { dispatchAdjudicator } from './adjudicatorAndPrevFeedback';
import { readPlanEscalate, type writeChapterParams } from './paramsAndProjectInput';

export type ChapterContentDecisionSource = 'plan' | 'research' | 'review';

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

const INTERNAL_FIELD_REPLACEMENTS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bchapterBrief\.characterProgressions\b/g, '角色成长推进'],
  [/\bcharacterProgressions\b/g, '角色成长推进'],
  [/\bcharacter_progressions\b/g, '角色成长推进'],
  [/\bcraftBlueprint\.infoGapHook\b/g, '信息差钩子'],
  [/\bcraftBlueprint(?:\.[A-Za-z0-9_]+)*\b/g, '技法蓝图'],
  [/\bnamingProfile\.deprecatedNames\b/g, '已废弃旧名'],
  [/\bnamingProfile(?:\.[A-Za-z0-9_]+)*\b/g, '命名设定'],
  [/\bevolutionStages\[\d+\]/g, '成长阶段'],
  [/\bevolutionStages\b/g, '成长阶段'],
  [/\bdetails(?:\.[A-Za-z0-9_]+)+\b/g, '设定细项'],
  [/\bturningPoint\b/g, '成长转折点'],
  [/\bturning_point\b/g, '成长转折点'],
  [/\bmustHide\b/g, '本章禁露信息'],
  [/\bhintOnly\b/g, '仅可暗示信息'],
  [/\bdoNotWrite\b/g, '本章禁写约束'],
  [/\breaderKnows\b/g, '读者已知信息'],
  [/\bprotagonistKnows\b/g, '主角已知信息'],
  [/\bscene_ref\b/g, '场次'],
  [/\bplan_says\b/g, '原规划'],
  [/\bbrief_says\b/g, '拟定规避方案'],
  [/\bresearch_contradiction\b/g, '写前核查冲突'],
  [/\bverify_exhausted\b/g, '核查缺漏未清'],
];

const ENTITY_PREFIX_LABELS: Readonly<Record<string, string>> = {
  char: '角色',
  org: '组织',
  loc: '地点',
};

function formatEntitySlug(slug: string): string {
  return slug
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

/** Builds a lowercase entity ID -> display name lookup map from project asset cards (fail-closed on adult_only cards). */
export function buildEntityDisplayNameMap(
  assetCards: unknown,
  options?: { allowAdult?: boolean; cardSchema?: CardSchemaSpec | null },
): Record<string, string> {
  const map: Record<string, string> = {};
  if (!Array.isArray(assetCards)) return map;
  const allowAdult = options?.allowAdult === true;
  for (const item of assetCards) {
    if (!item || typeof item !== 'object') continue;
    if (!allowAdult && isAdultOnlyAssetCard(item, options?.cardSchema)) continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === 'string' ? rec.id.trim().toLowerCase() : '';
    const name = typeof rec.name === 'string' ? rec.name.trim() : '';
    if (id && name && id !== '__proto__' && id !== 'constructor' && id !== 'prototype')
      map[id] = name;
  }
  return map;
}

export const PLAN_ESCALATION_OVERRIDE_CANDIDATE_INDEX = 2;
export const PLAN_ESCALATION_OVERRIDE_HEADLINE = '我已知晓冲突，直接按当前规划开写';
export const PRE_DRAFT_RESEARCH_OVERRIDE_CANDIDATE_INDEX = 0;
export const PRE_DRAFT_RESEARCH_OVERRIDE_HEADLINE = '认可规避方案，直接按当前规划开写';

export function formatPlanReviewDimensionLabel(dimension: string): string {
  const trimmed = dimension.trim();
  const key = trimmed.toLowerCase();
  return !trimmed
    ? '规划项'
    : Object.hasOwn(PLAN_REVIEW_DIMENSION_LABELS, key)
      ? PLAN_REVIEW_DIMENSION_LABELS[key]!
      : trimmed;
}

/** Replaces internal schema/field/entity identifiers with readable Chinese labels for author-facing prompts. */
export function sanitizeAuthorFacingPauseText(
  text: string,
  entityDisplayNames?: Readonly<Record<string, string>>,
): string {
  let out = text.replace(/\s+/g, ' ').trim();
  for (const [pattern, replacement] of INTERNAL_FIELD_REPLACEMENTS)
    out = out.replace(pattern, replacement);
  out = out.replace(
    /\b(?:sc|s)-(\d+)-(\d+)\b/gi,
    (_, ch: string, sc: string) => `第${Number(ch)}章第${Number(sc)}场`,
  );
  out = out.replace(/\bep-(\d+)\b/gi, (_, ch: string) => `第${Number(ch)}章`);
  out = out.replace(
    /\b(char|org|loc)-([a-z0-9][a-z0-9_-]*)\b/gi,
    (full, pfx: string, slug: string) => {
      const key = full.toLowerCase();
      if (entityDisplayNames && Object.hasOwn(entityDisplayNames, key))
        return entityDisplayNames[key]!;
      const pfxKey = pfx.toLowerCase();
      const label = Object.hasOwn(ENTITY_PREFIX_LABELS, pfxKey)
        ? ENTITY_PREFIX_LABELS[pfxKey]!
        : '条目';
      return `${label} ${formatEntitySlug(slug)}`;
    },
  );
  return out;
}

function findLastBoundary(windowText: string, minCut: number, re: RegExp): number {
  for (let i = windowText.length - 1; i >= minCut; i -= 1) {
    if (re.test(windowText[i]!)) return i;
  }
  return -1;
}

function truncateLine(
  text: string,
  maxChars = 240,
  entityDisplayNames?: Readonly<Record<string, string>>,
): string {
  const clean = sanitizeAuthorFacingPauseText(text, entityDisplayNames);
  if (clean.length <= maxChars) return clean;
  const minCut = Math.floor(maxChars * 0.55);
  const windowText = clean.slice(0, maxChars);
  const terminalIdx = findLastBoundary(windowText, minCut, /[。！？]/);
  if (terminalIdx >= minCut) return clean.slice(0, terminalIdx + 1);
  const clauseIdx = findLastBoundary(windowText, minCut, /[；，;,]/);
  if (clauseIdx >= minCut) return `${clean.slice(0, clauseIdx).trimEnd()}…`;
  return `${clean.slice(0, maxChars - 1).trimEnd()}…`;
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

export function isAuthorResearchOverrideDecision(decision: AuthorAnswer | undefined): boolean {
  return (
    decision?.kind === 'candidate' && decision.index === PRE_DRAFT_RESEARCH_OVERRIDE_CANDIDATE_INDEX
  );
}

export function resolveChapterContentDecisionSource(
  summary: RunSnapshotSummary,
  planEscalateAtDispatch: ReturnType<typeof readPlanEscalate>,
): ChapterContentDecisionSource {
  if (planEscalateAtDispatch) return 'plan';
  if (summary.researchSuspension || !hasNonEmptyDraftProse(summary)) return 'research';
  return 'review';
}

export function buildChapterContentQuestionId(args: {
  source: ChapterContentDecisionSource;
  episodeId?: string;
  runId?: string;
  isManualChapter: boolean;
}): string {
  if (args.isManualChapter) {
    return `chapter-content:${args.runId ?? ''}`;
  }
  const ep = (args.episodeId ?? 'chapter').trim() || 'chapter';
  const run = (args.runId ?? 'pause').trim() || 'pause';
  return `chapter-content:${args.source}:${ep}:${run}`;
}

/** Extracts summary lines, raw issue descriptions, and normalized scene/entity target keys for override matching. */
export function collectAcknowledgedOverrideDetails(args: {
  planEscalateAtDispatch?: ReturnType<typeof readPlanEscalate>;
  researchSuspension?: RunSnapshotSummary['researchSuspension'];
  entityDisplayNames?: Readonly<Record<string, string>>;
}): {
  acknowledgedConflictSummary: string[];
  acknowledgedIssues: string[];
  acknowledgedTargets: string[];
} {
  const summaryOut: string[] = [];
  const rawIssues: string[] = [];
  const targetSet = new Set<string>();
  const names = args.entityDisplayNames;
  const recordRaw = (text: string | undefined) => {
    const normalized = text?.replace(/\s+/g, ' ').trim();
    if (!normalized) return;
    rawIssues.push(normalized.length > 600 ? normalized.slice(0, 600) : normalized);
    for (const key of extractOverrideTargetKeys(normalized)) targetSet.add(key);
  };
  if (args.planEscalateAtDispatch) {
    const findings = args.planEscalateAtDispatch.findings;
    const picked = findings.some((f) => f.severity === 'hard')
      ? findings.filter((f) => f.severity === 'hard')
      : findings;
    for (const f of picked.slice(0, 8)) {
      if (summaryOut.length < 6) {
        summaryOut.push(
          truncateLine(`${formatPlanReviewDimensionLabel(f.dimension)}：${f.note}`, 240, names),
        );
      }
      recordRaw(`${f.dimension} ${f.grounding ?? ''} ${f.note}`);
    }
  }
  if (args.researchSuspension) {
    const susp = args.researchSuspension;
    for (const c of (susp.evidence?.contradictions ?? []).slice(0, 8)) {
      summaryOut.push(truncateLine(c.desc, 240, names));
      recordRaw(c.desc);
    }
    for (const d of (susp.evidence?.deviations ?? []).slice(0, 8)) {
      const line = `场次 ${d.scene_ref}：${d.plan_says} → ${d.brief_says}（${d.reason}）`;
      summaryOut.push(truncateLine(line, 240, names));
      recordRaw(line);
    }
    for (const g of (susp.gaps ?? susp.evidence?.verdict?.gaps ?? []).slice(0, 6)) {
      summaryOut.push(truncateLine(g.desc, 240, names));
      recordRaw(`${g.desc} ${g.source_hint ?? ''}`);
    }
  }
  return {
    acknowledgedConflictSummary: Array.from(new Set(summaryOut)),
    acknowledgedIssues: Array.from(new Set(rawIssues)),
    acknowledgedTargets: Array.from(targetSet),
  };
}

/** Formats concrete Chinese details for a writer pre-draft researchSuspension pause. */
export function formatResearchSuspensionDetails(
  suspension: NonNullable<RunSnapshotSummary['researchSuspension']>,
  entityDisplayNames?: Readonly<Record<string, string>>,
): string {
  const sections: string[] = [];
  const pushList = (title: string, items: readonly string[]) => {
    if (items.length > 0)
      sections.push(`${title}：\n${items.map((s, i) => `${i + 1}. ${s}`).join('\n')}`);
  };
  const fmt = (text: string, max = 240) => truncateLine(text, max, entityDisplayNames);
  if (suspension.kind === 'research_contradiction') {
    pushList(
      '发现的冲突',
      (suspension.evidence?.contradictions ?? []).slice(0, 4).map((item) => fmt(item.desc, 240)),
    );
    pushList(
      '写手拟定的规避与调整方案',
      (suspension.evidence?.deviations ?? [])
        .slice(0, 4)
        .map(
          (d) =>
            `场次 ${sanitizeAuthorFacingPauseText(d.scene_ref, entityDisplayNames)}：原规划「${fmt(d.plan_says, 100)}」→ 拟按「${fmt(d.brief_says, 100)}」处理（理由：${fmt(d.reason, 120)}）`,
        ),
    );
    pushList(
      '设定档案待核对',
      (suspension.evidence?.verdict?.archive_issues ?? [])
        .slice(0, 3)
        .map((ai) => fmt(`${ai.card_ref}：${ai.problem}`, 200)),
    );
    pushList(
      '未补齐核查缺漏',
      (suspension.evidence?.verdict?.gaps ?? [])
        .slice(0, 3)
        .map((g) => `${fmt(g.desc, 180)}（线索：${fmt(g.source_hint, 90)}）`),
    );
  } else {
    pushList(
      '未补齐核查缺漏',
      (suspension.gaps ?? [])
        .slice(0, 4)
        .map((g) => `${fmt(g.desc, 200)}（核查线索：${fmt(g.source_hint, 90)}）`),
    );
  }
  return sections.join('\n\n');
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
  episodeId?: string;
  entityDisplayNames?: Readonly<Record<string, string>>;
}): Promise<AuthorAnswer> {
  const { ctx, summary, planEscalateAtDispatch, episodeId, entityDisplayNames } = args;
  const source = resolveChapterContentDecisionSource(summary, planEscalateAtDispatch);
  const hasDraft = hasNonEmptyDraftProse(summary);
  const questionId = buildChapterContentQuestionId({
    source,
    episodeId,
    runId: summary.runId,
    isManualChapter: Boolean(ctx.manualChapter),
  });

  let questionText: string;
  let candidates: Array<{ headline: string }>;

  if (source === 'plan' && planEscalateAtDispatch) {
    const hardConflictSummaries = (
      planEscalateAtDispatch.findings.some((f) => f.severity === 'hard')
        ? planEscalateAtDispatch.findings.filter((f) => f.severity === 'hard')
        : planEscalateAtDispatch.findings
    )
      .slice(0, 2)
      .map((f) =>
        truncateLine(
          `${formatPlanReviewDimensionLabel(f.dimension)}：${f.note}`,
          200,
          entityDisplayNames,
        ),
      );
    const conflictInlineBlock =
      hardConflictSummaries.length > 0
        ? `\n\n主要冲突：\n${hardConflictSummaries.map((line, i) => `${i + 1}. ${line}`).join('\n')}`
        : '';
    questionText = `写前规划审核发现结构性冲突或硬缺口，本章尚未开写正文。${conflictInlineBlock}\n\n请确认按审阅意见修正规划后继续写、先讨论规划冲突，或直接按当前规划开写。`;
    candidates = [
      { headline: '按审阅意见修正规划并继续写' },
      { headline: '先讨论规划冲突，暂不开写' },
      { headline: PLAN_ESCALATION_OVERRIDE_HEADLINE },
    ];
  } else if (source === 'research' && summary.researchSuspension) {
    const susp = summary.researchSuspension;
    const details = formatResearchSuspensionDetails(susp, entityDisplayNames);
    const detailsBlock = details ? `\n\n${details}` : '';
    const leadLine =
      susp.kind === 'verify_exhausted'
        ? `写前资料核查连续 ${susp.rounds} 轮仍存在未补齐缺漏，${hasDraft ? '已有草稿保留' : '本章尚未开写正文'}。`
        : `写前自查核对发现以下待确认冲突，${hasDraft ? '已有草稿保留' : '本章尚未开写正文'}。`;
    if (!hasDraft) {
      questionText = `${leadLine}${detailsBlock}\n\n请确认是否认可上述规避方案直接按当前规划开写、返回对话修改设定或大纲后再重跑，或取消本轮写章。`;
      candidates = [
        { headline: PRE_DRAFT_RESEARCH_OVERRIDE_HEADLINE },
        { headline: '返回对话修改设定或大纲后再重跑' },
        { headline: '取消本轮写章' },
      ];
    } else {
      questionText = `${leadLine}${detailsBlock}\n\n已有草稿与原生检查点已保留；请说明先解决什么，或保留草稿结束本轮。`;
      candidates = [{ headline: '保留草稿，先讨论问题' }, { headline: '保留草稿，结束本轮' }];
    }
  } else if (!hasDraft) {
    const reasonLine = summary.routeDecision?.reason
      ? `\n\n待确认原因：${truncateLine(summary.routeDecision.reason, 240, entityDisplayNames)}`
      : '';
    questionText = `章节写前核查发现待确认问题，本章尚未开写正文。${reasonLine}\n\n请先返回对话补充说明，或取消本轮写章。`;
    candidates = [{ headline: '返回对话补充说明' }, { headline: '取消本轮写章' }];
  } else {
    questionText =
      '章节核查或审读发现仍需讨论的内容问题。原生检查点与已有候选已经保留；请说明先解决什么，或保留草稿结束本轮。';
    candidates = [{ headline: '保留草稿，先讨论问题' }, { headline: '保留草稿，结束本轮' }];
  }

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
      questionId,
      runId: summary.runId,
      text: questionText,
      candidates,
    });
  }
  const decision = await ctx.questionChannel!.register(
    ctx.sessionId,
    {
      questionId,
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
