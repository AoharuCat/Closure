import * as sc from '@closure/shared-contracts';
import type { RunSnapshot } from '../contracts/run';
import * as rulesLoader from '../writing-rules/projectRulesLoader';
import type { QualityReviewArtifact } from './anchorQualityReview';
import type { ReviewArtifact } from './chapter-nodes';
import type { GenerateFn } from './llm-node';
import { formatProseDiagnosticsForReview } from './proseDiagnosticsReviewBridge';
import { buildCrossChapterReviewerMemoryWindow } from './reviewerAcpBudget';
import type { ScreenwritingProseAuditResult } from './screenwritingProseAuditor';

export type StandaloneChapterReviewMode = 'full_dual_review' | 'fast_zero_tool';
export type StandaloneChapterReviewExplicitRunner = (
  vars: Record<string, string>,
  options: { allowedTools: string[]; abort?: AbortSignal },
) => Promise<{ content?: string } | undefined>;
export interface StandaloneChapterReviewInput {
  projectPath: string;
  sessionId?: string;
  chapterId: string;
  chapterTitle?: string;
  episodeId?: string;
  episodeSummary?: string;
  draftText: string;
  mode?: StandaloneChapterReviewMode;
  allowAdult?: boolean;
  revisionScope?: sc.RevisionScope;
  readContext?: sc.NativeReadContext;
  projectDoc?: Record<string, unknown> | null;
  writingRules?: sc.WritingRulesConfig | null;
  effectiveAuthorOpinionsBlock?: string;
  lintReport?: unknown;
  lintReportText?: string;
  artifacts?: Record<string, unknown>;
  generate?: GenerateFn;
  modelRef?: sc.ModelRef;
  thinking?: sc.ThinkingControl;
  fallbacks?: sc.GenerateFallbackEntry[];
  runExplicitAgent?: StandaloneChapterReviewExplicitRunner;
  signal?: AbortSignal;
}
export interface StandaloneChapterReviewResult {
  ok: boolean;
  degraded: boolean;
  error?: string;
  modeUsed: StandaloneChapterReviewMode;
  revisionScope: sc.RevisionScope;
  readerAuditText?: string;
  reviewArtifact?: ReviewArtifact;
  dualAuditResult?: ScreenwritingProseAuditResult | null;
  anchorQualityReview?: QualityReviewArtifact;
  proseDiagnosticsSummary?: string;
  hasApplicableEphemeralNote: boolean;
  hindsightApplied: boolean;
}

const RESHAPE_GUIDANCE =
  '【整章重塑审读档位（whole_chapter_reshape）】当前为受护栏整章重塑审读：允许从节拍编排、视角重心与段落推进提出整章结构重组建议；严禁突破事实连续性、时间线、P0 认知边界、分级轨与作者锁定蓝图。';
const asRec = (v: unknown) =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;

export function buildStandaloneReviewContext(input: StandaloneChapterReviewInput) {
  const allowAdult = input.allowAdult === true;
  const scope: sc.RevisionScope =
    input.revisionScope === 'whole_chapter_reshape' ? 'whole_chapter_reshape' : 'surgical';
  const doc = input.projectDoc ?? undefined;
  const chs = asRec(doc?.novel)?.chapters as Array<Record<string, unknown>> | undefined;
  const ch = Array.isArray(chs) ? chs.find((c) => c?.id === input.chapterId) : undefined;
  const rules =
    input.writingRules ??
    rulesLoader.loadProjectWritingRulesSync(input.projectPath, input.artifacts);
  const brief = asRec(doc?.creative_brief) ?? asRec(input.artifacts?.['creative_brief']);
  const rawCards = doc?.asset_cards ?? input.artifacts?.['asset_cards'];
  const safeCards = Array.isArray(rawCards)
    ? (rawCards as sc.AssetCard[]).filter((c) => allowAdult || !sc.isAdultOnlyAssetCard(c))
    : [];
  const opinions = input.effectiveAuthorOpinionsBlock?.trim() ?? '';
  const constitution = sc.compileBookScreenwritingConstitution({
    creativeBrief: brief,
    writingRules: rules ?? undefined,
    ...(opinions ? { effectiveAuthorOpinionsBlock: opinions } : {}),
  });
  const outline = asRec(doc?.outline_v2 ?? doc?.outline) as sc.OutlineV2 | undefined;
  const episodes = Array.isArray(doc?.episode_outlines)
    ? (doc.episode_outlines as sc.EpisodeOutline[])
    : undefined;
  const sceneGraph = asRec(doc?.scene_graph) as sc.SceneGraph | undefined;
  const emotionCurve = asRec(doc?.emotion_curve) as sc.EmotionCurve | undefined;
  const infoReleaseMap = asRec(doc?.info_release_map) as sc.InfoReleaseMap | undefined;
  const contract = sc.compileChapterScreenwritingContext({
    episodeId: input.episodeId,
    chapterId: input.chapterId,
    episodes,
    outline,
    sceneGraph,
    emotionCurve,
    infoReleaseMap,
    assetCards: safeCards,
    growthCurves: doc?.growth_curve as sc.GrowthCurve[] | undefined,
    creativeBrief: brief,
  });
  const contractMd = sc.formatSceneExecutionContractMarkdown(contract);
  const sceneTags = [ch?.tags, ch?.sceneTags, ch?.scene_tags].flatMap((v) =>
    Array.isArray(v) ? v : typeof v === 'string' ? [v] : [],
  );
  const { chapterId, episodeId, projectPath, draftText } = input;
  const a: Record<string, unknown> = {
    ...(input.artifacts ?? {}),
    allow_adult: allowAdult,
    standalone_readonly_review: true,
    include_ephemeral_revision_note: true,
    revision_scope: scope,
    'draft.initial': { text: draftText, chapterId },
    chapter_brief_input: {
      chapterId,
      episodeId,
      chapterKind: typeof ch?.chapterKind === 'string' ? ch.chapterKind : undefined,
      characterIds: safeCards.filter((c) => c.type === 'character').map((c) => c.id),
      ...(sceneTags.length ? { sceneTags } : {}),
      revisionScope: scope,
    },
    chapter_screenwriting_contract: contract,
    scene_execution_contract_markdown: contractMd,
    ...(brief && { creative_brief: brief }),
    ...(rules && { writing_rules: rules, writing_rules_config: rules }),
    ...(safeCards.length > 0 && { asset_cards: safeCards }),
    ...(episodes && { episode_outlines: episodes }),
    ...(outline && { outline_v2: outline }),
    ...(sceneGraph && { scene_graph: sceneGraph }),
    ...(emotionCurve && { emotion_curve: emotionCurve }),
    ...(infoReleaseMap && { info_release_map: infoReleaseMap }),
    ...(input.lintReport != null && { lint_report: input.lintReport }),
    ...(input.readContext && { read_context: input.readContext }),
    ...(opinions && {
      effective_author_opinions_block: opinions,
      hindsight_author_opinions_block: opinions,
    }),
  };
  const cf = rulesLoader.compileConditionalFeedbackFromRun({
    artifacts: a,
    applyTo: 'review',
    projectPath,
    rulesConfig: rules ?? undefined,
    allowAdult,
    chapterId,
    episodeId,
    includeEphemeralNote: true,
  });
  const constitutionMd = [
    constitution.markdown,
    scope === 'whole_chapter_reshape' ? RESHAPE_GUIDANCE : '',
  ]
    .filter(Boolean)
    .join('\n\n');
  const explicitConstitutionMd = [constitutionMd, cf.promptBlock].filter(Boolean).join('\n\n');
  a['book_screenwriting_constitution'] = { ...constitution, markdown: constitutionMd };
  a['chapter_brief'] ??= {
    chapterId,
    episodeId,
    revisionScope: scope,
    summary: input.episodeSummary,
  };
  const run: RunSnapshot = {
    runId: `standalone-review:${chapterId}:${Date.now()}`,
    status: 'running',
    currentNodeId: 'multi-review-node',
    projectPath,
    completedNodes: [],
    pendingNodes: ['multi-review-node'],
    artifacts: a,
    review: null,
    archive: null,
    delivery: null,
    feedback: null,
    revisionCount: 0,
  };
  const proseDiagnosticsSummary =
    formatProseDiagnosticsForReview(a['lint_prose_diagnostics']) || undefined;
  const combinedLintReport = [input.lintReportText ?? '', proseDiagnosticsSummary ?? '']
    .filter(Boolean)
    .join('\n\n');
  const explicitVars: Record<string, string> = {
    draftText,
    chapterId,
    chapterTitle: input.chapterTitle ?? '',
    episodeId: episodeId ?? '',
    episodeSummary: input.episodeSummary ?? '',
    bookConstitution: explicitConstitutionMd,
    sceneExecutionContract: contractMd,
    lintReport: combinedLintReport,
    revisionScope: scope,
    ...(proseDiagnosticsSummary ? { proseDiagnosticsSummary } : {}),
    ...(cf.promptBlock ? { conditionalFeedback: cf.promptBlock } : {}),
    ...(opinions ? { authorOpinions: opinions } : {}),
  };
  return {
    run,
    scope,
    explicitVars,
    proseDiagnosticsSummary,
    hasEphemeral: cf.ephemeralApplied,
    hasOpinions: !!opinions,
  };
}

/**
 * Strictly read-only enrichment for E9 standalone chapter review:
 * attaches the widened L1 Cross-Chapter Reviewer Memory Window (Top-K similarity echoes +
 * recent 5-10 chapter summaries under reviewerAcpBudget) with ZERO writes to exposure or Hindsight.
 */
export async function enrichStandaloneExplicitVarsWithMemoryWindow(
  input: StandaloneChapterReviewInput,
  ctx: ReturnType<typeof buildStandaloneReviewContext>,
): Promise<void> {
  const allowAdult = input.allowAdult === true;
  const briefInput = asRec(ctx.run.artifacts['chapter_brief_input']);
  const onStageEntityIds = Array.isArray(briefInput?.characterIds)
    ? (briefInput!.characterIds as string[])
    : [];
  const { budget } = await buildCrossChapterReviewerMemoryWindow({
    run: ctx.run,
    projectPath: input.projectPath,
    chapterId: input.chapterId,
    episodeId: input.episodeId,
    draftText: input.draftText,
    onStageEntityIds,
    ratingScope: allowAdult ? 'adult_only' : 'general',
    artifacts: ctx.run.artifacts,
    modelRef: input.modelRef,
    readContext: input.readContext,
    signal: input.signal,
  });
  if (budget.memoryWindowMarkdown) {
    ctx.run.artifacts['reviewer_memory_window_markdown'] = budget.memoryWindowMarkdown;
    ctx.explicitVars.reviewerMemoryWindow = budget.memoryWindowMarkdown;
    ctx.explicitVars.lintReport = [ctx.explicitVars.lintReport, budget.memoryWindowMarkdown]
      .filter(Boolean)
      .join('\n\n');
  }
}

export function formatDualReviewMarkdown(
  review: ReviewArtifact,
  auditor: ScreenwritingProseAuditResult | null,
  anchors: QualityReviewArtifact | undefined,
  scope: sc.RevisionScope,
  proseDiagnosticsSummary?: string,
): string {
  const out = [
    `- **综合裁决**：\`${review.verdict}\`（审读档位：\`${scope}\`）`,
    `- **审读总评**：${review.summary || '已完成并行双独立审稿。'}`,
  ];
  const findings = review.dimensions.flatMap((d) =>
    d.findings.map(
      (f) =>
        `- [${f.severity}][${d.name}${f.subClass ? `/${f.subClass}` : ''}] (${f.location}) 「${f.quote}」— ${f.explanation}`,
    ),
  );
  if (findings.length) out.push('#### 锚定发现与修改建议', ...findings.slice(0, 16));
  if (auditor?.ok && auditor.verdict) {
    const v = auditor.verdict;
    out.push(
      `#### 编剧双目 5-Signal 裁决（${auditor.routingMode}）`,
      `- 判定：\`${v.classification}\` / 建议动作：\`${v.recommendedAction}\` — ${v.rationale}`,
    );
  }
  if (anchors) {
    out.push(
      `#### 6-gram 证据锚定：有效 ${anchors.issues.length} 条 / 剔除 ${anchors.filteredUnsupportedCount} 条`,
    );
  }
  if (proseDiagnosticsSummary) {
    out.push(`#### 0-LLM 文体与防串戏诊断\n${proseDiagnosticsSummary}`);
  }
  return out.join('\n');
}
