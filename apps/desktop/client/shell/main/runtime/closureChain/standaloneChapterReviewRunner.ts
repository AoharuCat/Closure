import { existsSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import {
  getLintEngine,
  projectLintReportForL2,
  runStandaloneChapterReview,
  scanPlatformAuditRedlines,
  type StandaloneChapterReviewInput,
  type StandaloneChapterReviewMode,
  type StandaloneChapterReviewResult,
} from '@closure/desktop-agent';
import {
  normalizeChapterIdParam,
  resolveEpisodeIdForChapter,
  shouldExcludeChapterFromTrack,
  stripChapterFrontmatter,
  type NativeReadContext,
  type RevisionScope,
  type RevisionScopeInput,
} from '@closure/shared-contracts';
import { decodeFileToUtf8 } from '@closure/shared-contracts/fs/decodeText';
import { consumeEphemeralRevisionNoteForChapter } from '../../fs/chapterSwipeCaptureHelper';
import { getAgentRuntime } from '../../ipc/agentIpc/runLeaseRegistry';
import {
  assertNotInternalProjectMetadataPath,
  assertSafePath,
  assertStrictlyInside,
  assertWithinProject,
} from '@closure/shell-core/core/pathGuard';
import {
  assertNotShowcaseSandboxBilling,
  isShowcaseSandboxTarget,
  readProjectChapterTrackMetadata,
  resolveProjectEffectiveRatingTrack,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import { readWritingRulesSync } from '../../ipc/toolHandlers/cardSchemaAndGraphHandlers';
import {
  hasRestrictedFrontmatterDocument,
  isRestrictedAdultRelativePath,
  stripRestrictedTextBlocks,
} from '@closure/shell-core/core/restrictedBlockSanitizer';
import { getLogger } from '@closure/shell-core/logger';

export interface ReviewExistingChapterResult {
  ok: boolean;
  chapterId: string;
  episodeId?: string;
  error?: string;
  lintSummary?: {
    totalIssues: number;
    highCount: number;
    mediumCount: number;
    lowCount: number;
    reportText: string;
  };
  complianceRedlines: Array<{ excerpt: string; category: string; reason: string }>;
  recommendAuditRescue: boolean;
  readerAuditText?: string;
  readerAuditDegraded?: boolean;
  readerAuditError?: string;
  reviewMode?: StandaloneChapterReviewMode;
  reviewArtifact?: StandaloneChapterReviewResult['reviewArtifact'];
  dualAuditResult?: StandaloneChapterReviewResult['dualAuditResult'];
  anchorQualityReview?: StandaloneChapterReviewResult['anchorQualityReview'];
  feedbackLedgerPersisted?: boolean;
  hindsightApplied?: boolean;
  revisionScope?: RevisionScope;
  consumedEphemeralNote?: boolean;
  output: string;
}

/** Independent existing-chapter review unified on `runStandaloneChapterReview` + Lint + redlines. */
export async function reviewExistingChapterForProject(input: {
  projectPath: string;
  sessionId?: string;
  chapterId: string;
  episodeId?: string;
  revisionScope?: RevisionScopeInput;
  mode?: StandaloneChapterReviewMode;
  generate?: Parameters<typeof runStandaloneChapterReview>[0]['generate'];
  readContext?: NativeReadContext;
  signal?: AbortSignal;
}): Promise<ReviewExistingChapterResult> {
  const { projectPath, sessionId, signal } = input;
  const scope: RevisionScope =
    input.revisionScope === 'whole_chapter_reshape' ? 'whole_chapter_reshape' : 'surgical';
  assertNotShowcaseSandboxBilling({ projectPath });
  const rawChId = String(input.chapterId ?? '');
  const chapterId = normalizeChapterIdParam(rawChId);
  const badId = /[\\/]|\.\.|[:\x00-\x1f\x7f]|[. ]$/;
  if (!chapterId || chapterId === '.' || badId.test(rawChId) || badId.test(chapterId)) {
    throw new Error(`invalid-chapter-id:${rawChId}`);
  }
  assertSafePath(projectPath);

  const { loadProject } = await import('../../sync');
  const doc = loadProject(projectPath) as Record<string, unknown> | null;
  type EpRow = { id: string; index: number; summary?: string };
  type ChRow = { id: string; title?: string; sort_order?: number; sections?: unknown };
  const rawEpisodes = Array.isArray(doc?.episode_outlines)
    ? (doc!.episode_outlines as Array<Record<string, unknown>>).filter(
        (ep): ep is EpRow => typeof ep.id === 'string' && typeof ep.index === 'number',
      )
    : [];
  const novelChs = (doc?.novel as { chapters?: unknown } | undefined)?.chapters;
  const rawChapters = Array.isArray(novelChs)
    ? (novelChs as Array<Record<string, unknown>>).filter(
        (ch): ch is ChRow => typeof ch.id === 'string',
      )
    : [];
  const matchedChapter = rawChapters.find((c) => c.id === chapterId);
  const resolvedEpisodeId =
    input.episodeId?.trim() ||
    resolveEpisodeIdForChapter(rawEpisodes, rawChapters, chapterId) ||
    undefined;
  const firstSec = Array.isArray(matchedChapter?.sections)
    ? (matchedChapter!.sections[0] as { content_file?: unknown } | undefined)?.content_file
    : undefined;
  const relPath =
    typeof firstSec === 'string' && firstSec.trim() ? firstSec.trim() : `chapters/${chapterId}.md`;
  const absPath = path.resolve(projectPath, relPath);
  assertWithinProject(projectPath, absPath);
  assertStrictlyInside(path.join(projectPath, 'chapters'), absPath);
  assertNotInternalProjectMetadataPath(absPath, projectPath);

  const ratingTrack = resolveProjectEffectiveRatingTrack(projectPath, {
    targetChapterId: chapterId,
    targetEpisodeId: resolvedEpisodeId,
    readContext: input.readContext,
  });
  const failResult = (error: string, output: string): ReviewExistingChapterResult => ({
    ok: false,
    chapterId,
    ...(resolvedEpisodeId ? { episodeId: resolvedEpisodeId } : {}),
    error,
    complianceRedlines: [],
    recommendAuditRescue: false,
    output,
  });
  const missingResult = () =>
    failResult(
      `章节文件不存在（chapters/${chapterId}.md）`,
      `未找到章节 ${chapterId} 的正文文件（chapters/${chapterId}.md），无法执行独立重审。`,
    );
  if (!ratingTrack.allowAdult) {
    const chMeta = readProjectChapterTrackMetadata(projectPath, chapterId);
    if (
      shouldExcludeChapterFromTrack(chMeta, ratingTrack.track) ||
      isRestrictedAdultRelativePath(relPath)
    )
      return missingResult();
    const realRoot = existsSync(projectPath)
      ? realpathSync.native(path.resolve(projectPath))
      : path.resolve(projectPath);
    const realAbs = existsSync(absPath) ? realpathSync.native(absPath) : absPath;
    if (isRestrictedAdultRelativePath(path.relative(realRoot, realAbs).replace(/\\/g, '/')))
      return missingResult();
  }
  if (!existsSync(absPath)) return missingResult();

  const rawText = decodeFileToUtf8(readFileSync(absPath));
  if (
    !ratingTrack.allowAdult &&
    hasRestrictedFrontmatterDocument(rawText, { stripAuthorOnly: false, stripAdultOnly: true })
  )
    return missingResult();
  const rawProse = stripChapterFrontmatter(rawText);
  const prose = ratingTrack.allowAdult
    ? rawProse
    : stripRestrictedTextBlocks(rawProse, { stripAuthorOnly: false, stripAdultOnly: true });
  if (!prose.trim())
    return failResult('章节正文为空', `章节 ${chapterId} 正文为空，暂无可审内容。`);

  const lintEngine = await getLintEngine();
  const lintReport = lintEngine ? lintEngine.scanText(prose, { chapterId }) : null;
  const lintIssues = lintReport?.issues ?? [];
  const lintL2 = lintReport ? projectLintReportForL2(lintReport) : null;
  const highCount = lintIssues.filter((f) => f.level === 'high').length;
  const mediumCount = lintIssues.filter((f) => f.level === 'medium').length;
  const lowCount = lintIssues.filter((f) => f.level === 'low').length;
  const lintLines = (lintL2?.findings ?? [])
    .slice(0, 8)
    .map((b) => `- [${b.ruleId}] ${b.title} (${b.count}处)：${b.excerpts.slice(0, 2).join(' / ')}`);
  const lintReportText =
    lintLines.length > 0 ? lintLines.join('\n') : '未发现高/中频机械去味或结构告警。';

  const redlineAnchors = await scanPlatformAuditRedlines(prose, {
    allowAdultTrack: ratingTrack.allowAdult,
  });
  const complianceRedlines = redlineAnchors.map((a) => ({
    excerpt: a.originalText,
    category: a.riskLevel,
    reason:
      a.reason ??
      (a.matchedTerms.length ? `命中敏感词：${a.matchedTerms.join('、')}` : '平台合规风险锚点'),
  }));
  const recommendAuditRescue = complianceRedlines.length > 0;

  const isShowcase = isShowcaseSandboxTarget({ projectPath });
  let effectiveAuthorOpinionsBlock = '';
  if (!isShowcase) {
    try {
      const { compileEffectiveAuthorOpinionsBlock } = await import(
        '@closure/storage-engine/runtime/hindsight'
      );
      effectiveAuthorOpinionsBlock = (
        await compileEffectiveAuthorOpinionsBlock({
          projectPath,
          query: [matchedChapter?.title, prose.slice(0, 800)].filter(Boolean).join(' '),
          chapterId,
          effectiveAllowAdult: ratingTrack.allowAdult,
        })
      ).markdown;
    } catch {
      /* Best-effort Hindsight author opinions */
    }
  }

  let runtime: ReturnType<typeof getAgentRuntime> | undefined;
  try {
    runtime = getAgentRuntime();
  } catch {
    runtime = undefined;
  }
  const runExplicitAgent =
    sessionId && typeof runtime?.runAgentWithExplicitSystem === 'function'
      ? (vars: Record<string, string>, opts: { allowedTools: string[]; abort?: AbortSignal }) =>
          runtime!.runAgentWithExplicitSystem!(sessionId, 'reader-audit', vars, opts)
      : undefined;
  const hasFullRuntime = Boolean(sessionId && typeof runtime?.runChapterChain === 'function');
  const effectiveMode: StandaloneChapterReviewMode =
    input.mode ?? (input.generate || hasFullRuntime ? 'full_dual_review' : 'fast_zero_tool');
  const epOutline = resolvedEpisodeId
    ? rawEpisodes.find((e) => e.id === resolvedEpisodeId)
    : undefined;
  const prodGenerate: StandaloneChapterReviewInput['generate'] =
    !input.generate && effectiveMode === 'full_dual_review'
      ? async (messages, system, _tools, abortSignal, opts) => {
          const { runUnifiedSlotOneShot } = await import(
            '@closure/pi-runtime-host/runtime/piDurable/nativeOneShotRouting'
          );
          const user = messages
            .map((m) => (typeof m.content === 'string' ? m.content : ''))
            .filter(Boolean)
            .join('\n\n');
          const r = await runUnifiedSlotOneShot({
            projectPath,
            source: 'e9-standalone-review',
            slotPriority: ['multi-review', 'review-judge', 'dialogue'],
            explicitRef: opts?.modelRef,
            fallbacks: opts?.fallbacks,
            fallbackToSlotOnExplicitError: true,
            system,
            user,
            thinking: opts?.thinking,
            lane: opts?.lane ?? 'background',
            taskType: opts?.taskType ?? 'multi-review',
            sessionKey: sessionId,
            effectiveRatingTrack: ratingTrack.track,
            targetChapterId: chapterId,
            tavern: { bypass: true },
            abortSignal,
          });
          return { content: r.text, finishReason: r.finishReason ?? 'stop' };
        }
      : undefined;

  let reviewRes: StandaloneChapterReviewResult;
  try {
    reviewRes = await runStandaloneChapterReview({
      projectPath,
      sessionId,
      chapterId,
      chapterTitle: matchedChapter?.title ?? '',
      episodeId: resolvedEpisodeId,
      episodeSummary: epOutline?.summary ?? '',
      draftText: prose,
      mode: effectiveMode,
      allowAdult: ratingTrack.allowAdult,
      revisionScope: scope,
      readContext: input.readContext,
      projectDoc: doc,
      writingRules: readWritingRulesSync(projectPath),
      effectiveAuthorOpinionsBlock,
      lintReport,
      lintReportText,
      generate: input.generate ?? prodGenerate,
      runExplicitAgent,
      signal,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    getLogger().warn(
      { err: msg, projectPath, chapterId },
      'reviewExistingChapterForProject: review failed',
    );
    reviewRes = {
      ok: true,
      degraded: true,
      error: msg,
      modeUsed: effectiveMode,
      revisionScope: scope,
      hasApplicableEphemeralNote: false,
      hindsightApplied: Boolean(effectiveAuthorOpinionsBlock),
    };
  }

  const readerAuditText = reviewRes.readerAuditText;
  const readerAuditDegraded = reviewRes.degraded || !readerAuditText;
  const readerAuditError = readerAuditDegraded
    ? (reviewRes.error ??
      (!sessionId && !input.generate
        ? 'session-id-unavailable'
        : 'runtime-explicit-system-unavailable'))
    : undefined;
  let consumedEphemeralNote = false;
  let feedbackLedgerPersisted = false;
  if (!readerAuditDegraded && readerAuditText) {
    if (!isShowcase && reviewRes.hasApplicableEphemeralNote) {
      consumedEphemeralNote = Boolean(
        await consumeEphemeralRevisionNoteForChapter(projectPath, chapterId),
      );
    }
    if (!isShowcase && resolvedEpisodeId) {
      try {
        const [{ isDbOpen }, { getProject }, { upsertFeedbackLedger }] = await Promise.all([
          import('@closure/storage-engine/db'),
          import('@closure/storage-engine/db/projectRepository'),
          import('@closure/storage-engine/db/feedbackLedgerRepository'),
        ]);
        const projectId = isDbOpen() ? getProject(path.resolve(projectPath))?.projectId : undefined;
        if (projectId) {
          const payload: Record<string, unknown> = reviewRes.reviewArtifact
            ? {
                ...reviewRes.reviewArtifact,
                source: 'standalone-e9-review',
                chapterId,
                revisionScope: scope,
                ...(reviewRes.dualAuditResult?.verdict
                  ? { screenwritingProseVerdict: reviewRes.dualAuditResult.verdict }
                  : {}),
                ...(reviewRes.anchorQualityReview
                  ? { anchorQualityReview: reviewRes.anchorQualityReview }
                  : {}),
              }
            : {
                verdict: recommendAuditRescue ? 'revise' : 'pass',
                summary: readerAuditText.slice(0, 400),
                dimensions: [],
                reasons: ['standalone-e9-review'],
                source: 'standalone-e9-review',
                chapterId,
                revisionScope: scope,
                readerAuditText,
              };
          upsertFeedbackLedger(projectId, resolvedEpisodeId, 'review.latest', payload);
          feedbackLedgerPersisted = true;
        }
      } catch {
        /* Best-effort feedback_ledger persistence */
      }
    }
  }

  const outSections = [
    `## 章节独立重审报告：${matchedChapter?.title ? `${chapterId}《${matchedChapter.title}》` : chapterId}`,
    `### 1. 文风与结构体检（Lint）`,
    `共检出 ${lintIssues.length} 项（高 ${highCount} / 中 ${mediumCount} / 低 ${lowCount}）：`,
    lintReportText,
    ...(recommendAuditRescue
      ? [
          `### 2. 平台合规红线告警（建议调用 \`run_audit_rescue\`）`,
          `检测到 ${complianceRedlines.length} 处合规红线风险：`,
          ...complianceRedlines
            .slice(0, 6)
            .map((r) => `- [${r.category}] 「${r.excerpt}」— ${r.reason}`),
          `> 建议：调用 \`run_audit_rescue\` 对本章执行保福利微创转译（自动保留原稿无损快照，仅在锚点内安全替换）。`,
        ]
      : [`### 2. 平台合规红线扫描`, `未命中平台合规红线。`]),
    ...(readerAuditText
      ? [`### 3. 读者视角深度审读（Reader-Audit · ${reviewRes.modeUsed}）`, readerAuditText]
      : [
          `### 3. 读者视角深度审读（Reader-Audit · 已降级）`,
          `> 本次 LLM 读者审读不可用（${readerAuditError ?? 'unknown'}），当前仅展示静态文风体检与平台合规红线结果；不会写入 \`feedback_ledger(review.latest)\`。`,
        ]),
  ];

  return {
    ok: true,
    chapterId,
    ...(resolvedEpisodeId ? { episodeId: resolvedEpisodeId } : {}),
    lintSummary: {
      totalIssues: lintIssues.length,
      highCount,
      mediumCount,
      lowCount,
      reportText: lintReportText,
    },
    complianceRedlines,
    recommendAuditRescue,
    revisionScope: scope,
    reviewMode: reviewRes.modeUsed,
    ...(reviewRes.reviewArtifact ? { reviewArtifact: reviewRes.reviewArtifact } : {}),
    ...(reviewRes.dualAuditResult !== undefined
      ? { dualAuditResult: reviewRes.dualAuditResult }
      : {}),
    ...(reviewRes.anchorQualityReview
      ? { anchorQualityReview: reviewRes.anchorQualityReview }
      : {}),
    ...(feedbackLedgerPersisted ? { feedbackLedgerPersisted: true } : {}),
    ...(reviewRes.hindsightApplied ? { hindsightApplied: true } : {}),
    ...(consumedEphemeralNote ? { consumedEphemeralNote: true } : {}),
    ...(readerAuditText ? { readerAuditText } : {}),
    ...(readerAuditDegraded
      ? { readerAuditDegraded: true, ...(readerAuditError ? { readerAuditError } : {}) }
      : {}),
    output: outSections.join('\n\n'),
  };
}
