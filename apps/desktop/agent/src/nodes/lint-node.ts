import {
  antiClicheWordbankOverrideSchema,
  mergeAntiClicheWordbanks,
  resolveEffectiveRatingTrack,
  type AntiClicheWordbankOverrideInput,
  type LintChapterReport,
  type LintIssue,
  type ReusableAgentNodeContract,
} from '@closure/shared-contracts';
import type { AgentNode, NodeResult, NodeRunInput } from '../contracts/run';
import {
  extractAssetCardIgnoreTerms,
  getLintEngine,
  LINT_UPSTREAM_COMMIT,
  LINT_UPSTREAM_REPO,
  resolveChapterLintScanContext,
  type LintEngine,
} from '../lint/lintEngine';
import { LLMLINT_VERSION } from '../lint/vendor/llmlint/src/version';
import {
  computeLiteraryStylometrics,
  scanSixDimAiSlop,
  type LiteraryStylometricsReport,
} from '../lint/aiSlopSixDimDetector';
import {
  detectChineseAntiAiElevenCriteria,
  isLiteraryFreeformArtifacts,
  type ChineseAntiAiElevenCriteriaReport,
} from '../lint/chineseAntiAiElevenCriteria';
import {
  analyzeDialogueVoiceConvergence,
  evaluateFiveChapterStyleDrift,
  extractDeconStyleExcerptsFromMarkdown,
  runDeconPlagiarismGuard,
  type DeconPlagiarismGuardReport,
  type DialogueVoiceConvergenceReport,
  type FiveChapterDriftReport,
} from '../lint/proseDriftAndVoiceLedger';
import { isShowcaseSandboxPath } from '../runtime/drawVariants';
import {
  loadDualTrackChapterRecordsSync,
  resolveCrossChapterCanonContext,
  stripStructuredRestrictedBlocks,
} from '../writing-rules/dualTrackCanonIsolation';
import { logger } from '../logger';
import { resolveEpisodeId } from './nodeArtifactHelpers';

/** 节点产出 artifact key（链段，mirror route_decision / storytime_drift 形态，非 creative field）。 */
export const LINT_REPORT_KEY = 'lint_report';
/** 0-LLM 6 维 AI 味量化诊断独立 artifact 键（保持 lint_report 严格符合 lintChapterReportSchema）。 */
export const LINT_SIX_DIM_SLOP_KEY = 'lint_six_dim_slop';
/** Wave 19A L1 计算文体学 + 5 章滑窗风格漂移 + 对白声线趋同预筛结构化报告 artifact 键。 */
export const LINT_PROSE_DIAGNOSTICS_KEY = 'lint_prose_diagnostics';

export interface LintProseDiagnosticsArtifact {
  chapterId: string;
  previousChapterLoaded: boolean;
  previousChapterSourceId: string | null;
  literaryStylometrics: LiteraryStylometricsReport;
  fiveChapterDrift: FiveChapterDriftReport;
  dialogueVoiceConvergence: DialogueVoiceConvergenceReport;
  chineseAntiAiElevenCriteria: ChineseAntiAiElevenCriteriaReport;
  deconOriginGuard?: DeconPlagiarismGuardReport;
}

const LINT_NODE_CONTRACT: ReusableAgentNodeContract = {
  nodeId: 'lint-node',
  displayName: 'Lint Static Scan Node',
  inputSchemaName: 'lintScanInput',
  outputSchemaName: 'lintChapterReport',
  requiredArtifactKeys: ['draft.initial'],
  producedArtifactKeys: [LINT_REPORT_KEY],
  sideEffects: [],
};

/** 降级空 report（degraded: true，链照跑）。 */
function emptyLintChapterReport(chapterId: string): LintChapterReport {
  return {
    chapterId,
    issues: [],
    densityIssues: [],
    summary: { total: 0, high: 0, medium: 0, low: 0, visibleChars: 0 },
    upstream: {
      repo: LINT_UPSTREAM_REPO,
      commit: LINT_UPSTREAM_COMMIT,
      ruleVersion: LLMLINT_VERSION,
    },
    degraded: true,
  };
}

/** lint-node deps（可选注入；缺省走 getLintEngine 单例）。 */
export interface LintNodeDeps {
  getEngine?: () => Promise<LintEngine | null>;
}

const isPlainRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function extractCharacterNamesFromAssetCards(assetCards: unknown): string[] {
  const names = new Set<string>();
  const list = Array.isArray(assetCards)
    ? assetCards
    : isPlainRecord(assetCards) && Array.isArray(assetCards.cards)
      ? assetCards.cards
      : [];
  for (const item of list) {
    if (!isPlainRecord(item)) continue;
    const type = typeof item.type === 'string' ? item.type.toLowerCase() : '';
    if (type && type !== 'character' && type !== 'role' && type !== 'person') continue;
    if (typeof item.name === 'string' && item.name.trim().length >= 2) names.add(item.name.trim());
    if (Array.isArray(item.aliases)) {
      for (const a of item.aliases)
        if (typeof a === 'string' && a.trim().length >= 2) names.add(a.trim());
    }
  }
  return [...names];
}

/** 只读解析上一章正文（双轨隔离；00000 沙盒返回空）。 */
function resolvePreviousChapterTextForLint(params: {
  projectPath?: string;
  targetChapterId: string;
  artifacts: Readonly<Record<string, unknown>>;
  lintCtx: ReturnType<typeof resolveChapterLintScanContext>;
}): { text?: string; sourceChapterId: string | null } {
  // `00000` showcase sandbox: strict zero-leak / safe empty
  if (params.projectPath && isShowcaseSandboxPath(params.projectPath)) {
    return { text: undefined, sourceChapterId: null };
  }

  // 1. Reuse already-isolated recentChapters from lintCtx when present
  if (params.lintCtx.recentChapters && params.lintCtx.recentChapters.length > 0) {
    for (let i = params.lintCtx.recentChapters.length - 1; i >= 0; i -= 1) {
      const ch = params.lintCtx.recentChapters[i]!;
      if (ch.chapterId !== params.targetChapterId && ch.text.trim().length > 0) {
        return { text: ch.text, sourceChapterId: ch.chapterId };
      }
    }
  }

  // 2. Check explicit in-memory artifacts (strictly passed through dual-track restricted-block stripping)
  const allowAdult = resolveEffectiveRatingTrack({
    bookDistributionProfile: params.lintCtx.bookDistributionProfile ?? 'public_serialized',
    chapterDistributionMode: params.lintCtx.distributionMode ?? 'public_platform',
  }).allowAdult;

  const sanitizeArtifactPreviousText = (raw: unknown): string | undefined => {
    if (typeof raw !== 'string' || !raw.trim()) return undefined;
    const stripped = stripStructuredRestrictedBlocks(raw, {
      stripAdultOnly: !allowAdult,
      stripAuthorOnly: true,
    }).trim();
    return stripped.length > 0 ? stripped : undefined;
  };

  const directPrev = sanitizeArtifactPreviousText(params.artifacts['previous_chapter_text']);
  if (directPrev) {
    return { text: directPrev, sourceChapterId: 'artifact:previous_chapter_text' };
  }
  const briefInput = params.artifacts['chapter_brief_input'];
  if (isPlainRecord(briefInput)) {
    const prevFromBriefInput =
      sanitizeArtifactPreviousText(briefInput.previousChapterText) ??
      sanitizeArtifactPreviousText(briefInput.previousChapterTail);
    if (prevFromBriefInput) {
      return { text: prevFromBriefInput, sourceChapterId: 'artifact:chapter_brief_input' };
    }
  }
  const chapterBrief = params.artifacts['chapter_brief'];
  if (isPlainRecord(chapterBrief)) {
    const prevFromBrief =
      sanitizeArtifactPreviousText(chapterBrief.previousChapterText) ??
      sanitizeArtifactPreviousText(chapterBrief.previousChapterTail);
    if (prevFromBrief) {
      return { text: prevFromBrief, sourceChapterId: 'artifact:chapter_brief' };
    }
  }

  // 3. Read-only fallback from dual-track chapter records (respects 12.5 adult isolation)
  try {
    const allRecords = loadDualTrackChapterRecordsSync(params.projectPath, params.artifacts, {
      includeBodies: true,
    });
    if (allRecords.length === 0) {
      return { text: undefined, sourceChapterId: null };
    }
    const effectiveProfile = params.lintCtx.bookDistributionProfile ?? 'public_serialized';
    const targetId = params.targetChapterId;
    const chaptersForCanon = allRecords.some((c) => c.id === targetId)
      ? allRecords
      : [
          ...allRecords,
          {
            id: targetId,
            title: targetId,
            chapterKind: 'mainline' as const,
            distributionMode: params.lintCtx.distributionMode ?? 'public_platform',
          },
        ];
    const canon = resolveCrossChapterCanonContext({
      chapters: chaptersForCanon,
      targetChapterId: targetId,
      bookDistributionProfile: effectiveProfile,
      maxTailChars: 120_000,
    });
    if (canon.previousChapterTail && canon.previousChapterTail.trim().length > 0) {
      return {
        text: canon.previousChapterTail,
        sourceChapterId: canon.tailSourceChapterId,
      };
    }
  } catch {
    // Read-only graceful degrade
  }

  return { text: undefined, sourceChapterId: null };
}

function buildDeconOriginGuardReport(p: {
  projectPath?: string;
  chapterId: string;
  text: string;
  artifacts: Readonly<Record<string, unknown>>;
  lintCtx: ReturnType<typeof resolveChapterLintScanContext>;
  ignoreTerms: readonly string[];
  styleCardBody?: string;
}): { report?: DeconPlagiarismGuardReport; advisoryIssues: LintIssue[] } {
  if (p.projectPath && isShowcaseSandboxPath(p.projectPath)) return { advisoryIssues: [] };
  const allowAdult = resolveEffectiveRatingTrack({
    bookDistributionProfile: p.lintCtx.bookDistributionProfile ?? 'public_serialized',
    chapterDistributionMode: p.lintCtx.distributionMode ?? 'public_platform',
  }).allowAdult;
  const clean = (s: string) =>
    stripStructuredRestrictedBlocks(s, {
      stripAdultOnly: !allowAdult,
      stripAuthorOnly: true,
    }).trim();
  const rawNouns = p.artifacts['decon_source_proper_nouns'];
  const sourceProperNouns = (Array.isArray(rawNouns) ? rawNouns : []).flatMap((v) => {
    const cleaned = typeof v === 'string' ? clean(v) : '';
    return cleaned ? [cleaned] : [];
  });
  const normMeta = (v: unknown) => (typeof v === 'string' ? v.trim().toLowerCase() : '');
  const rawExcerpts = p.artifacts['decon_source_excerpts'];
  const sourceExcerpts = (Array.isArray(rawExcerpts) ? rawExcerpts : []).flatMap((it, i) => {
    const rec = isPlainRecord(it) ? it : null;
    if (rec) {
      const isAuthorOnly =
        rec.author_only === true ||
        rec.authorOnly === true ||
        normMeta(rec.visibility) === 'author_only';
      if (isAuthorOnly) return [];
      if (
        !allowAdult &&
        (normMeta(rec.rating_scope) === 'adult_only' ||
          normMeta(rec.ratingScope) === 'adult_only' ||
          rec.adult_only === true ||
          rec.adultOnly === true ||
          rec.r18 === true ||
          normMeta(rec.distribution_mode) === 'internal_unlocked' ||
          normMeta(rec.distributionMode) === 'internal_unlocked')
      ) {
        return [];
      }
    }
    const raw = typeof it === 'string' ? it : typeof rec?.text === 'string' ? rec.text : '';
    const text = raw ? clean(raw) : '';
    const lbl = typeof rec?.label === 'string' ? clean(rec.label) : '';
    return text ? [{ label: lbl || `decon:excerpt#${i + 1}`, text }] : [];
  });
  const cleanStyle = p.styleCardBody ? clean(p.styleCardBody) : '';
  if (cleanStyle) sourceExcerpts.push(...extractDeconStyleExcerptsFromMarkdown(cleanStyle));
  if (!sourceProperNouns.length && !sourceExcerpts.length) return { advisoryIssues: [] };
  const report = runDeconPlagiarismGuard({
    draftText: p.text,
    sourceProperNouns,
    sourceExcerpts,
    projectAllowedTerms: p.ignoreTerms,
  });
  const base = {
    namespace: 'closure-decon',
    level: 'low' as const,
    review: 'human' as const,
    fixability: 'manual' as const,
    chapterId: p.chapterId,
    line: 1,
    column: 1,
    endLine: 1,
    endColumn: 1,
    context: { before: '', current: '', after: '' },
  };
  const leaks = report.properNounLeaks.map(
    (l): LintIssue => ({
      ...base,
      ruleId: 'closure-decon.proper-noun-leak',
      title: '拆书防串名提醒',
      match: l.term,
      detail: `疑似原书专名「${l.term}」（${l.count} 处）`,
    }),
  );
  const overlaps = report.fiveGramOverlaps
    .filter((h) => h.flagged)
    .map(
      (h): LintIssue => ({
        ...base,
        ruleId: 'closure-decon.five-gram-overlap',
        title: '拆书防抄袭提醒',
        match: h.sampleOverlaps[0] ?? h.sourceLabel,
        detail: `与「${h.sourceLabel}」5-gram 重合偏高（Jaccard=${h.jaccard}）`,
      }),
    );
  return { report, advisoryIssues: [...leaks, ...overlaps] };
}

/** 构造 lint 静态扫描节点（纯代码，无 LLM；全程 try/catch 降级永不崩链）。 */
export function createLintNode(deps: LintNodeDeps = {}): AgentNode {
  const getEngine = deps.getEngine ?? getLintEngine;
  return {
    contract: LINT_NODE_CONTRACT,
    async run(input: NodeRunInput): Promise<NodeResult> {
      const { run } = input;
      const chapterId = resolveEpisodeId(run.artifacts['chapter_brief_input']) ?? 'chain';

      try {
        // ── 1-2. draft.initial 正文（终版，revision-guard splice 后）──
        const draft = run.artifacts['draft.initial'];
        const text =
          draft && typeof draft === 'object' && !Array.isArray(draft)
            ? String((draft as { text?: unknown }).text ?? '')
            : '';
        if (!text) {
          logger.warn(
            { nodeId: 'lint-node', runId: run.runId },
            'lint-node: draft.initial text missing/empty → degrade to empty lint_report (chain continues)',
          );
          return { stateKey: LINT_REPORT_KEY, artifact: emptyLintChapterReport(chapterId) };
        }

        // ── 3. 引擎（async 单例；null = rulesets 装载失败 → 降级）──
        const engine = await getEngine();
        if (!engine) {
          logger.warn(
            { nodeId: 'lint-node', runId: run.runId },
            'lint-node: lint engine unavailable (rulesets load failed?) → degrade to empty lint_report (chain continues)',
          );
          return { stateKey: LINT_REPORT_KEY, artifact: emptyLintChapterReport(chapterId) };
        }

        // ── 4. 扫描 + agent 桶投影 → lint_report artifact（链段，非 creative field）──
        const briefInputObj =
          run.artifacts['chapter_brief_input'] &&
          typeof run.artifacts['chapter_brief_input'] === 'object'
            ? (run.artifacts['chapter_brief_input'] as Record<string, unknown>)
            : undefined;
        const episodeId =
          typeof briefInputObj?.episodeId === 'string' && briefInputObj.episodeId.length > 0
            ? briefInputObj.episodeId
            : undefined;
        const draftChapterId =
          draft &&
          typeof draft === 'object' &&
          !Array.isArray(draft) &&
          typeof (draft as { chapterId?: unknown }).chapterId === 'string'
            ? (draft as { chapterId: string }).chapterId || undefined
            : undefined;
        const briefInputOverrideRaw = briefInputObj?.antiClicheWordbankOverride;
        const parsedBriefOverride =
          briefInputOverrideRaw && typeof briefInputOverrideRaw === 'object'
            ? antiClicheWordbankOverrideSchema.safeParse(briefInputOverrideRaw)
            : null;
        const lintCtx = resolveChapterLintScanContext({
          projectPath: run.projectPath,
          chapterId: draftChapterId ?? (chapterId !== 'chain' ? chapterId : undefined),
          episodeId,
          chapterText: text,
          artifacts: run.artifacts,
          ...(parsedBriefOverride?.success
            ? {
                antiClicheWordbankOverride:
                  parsedBriefOverride.data as AntiClicheWordbankOverrideInput,
              }
            : {}),
        });
        if (lintCtx.antiClicheWordbankOverride || (lintCtx.projectCustomLexicon?.length ?? 0) > 0) {
          mergeAntiClicheWordbanks(
            lintCtx.antiClicheWordbankOverride,
            lintCtx.projectCustomLexicon,
          );
        }
        const full = engine.scanText(text, { chapterId, ...lintCtx });
        const agentBucket = engine.filterByReview(full, 'agent');
        const ignoreTerms = extractAssetCardIgnoreTerms(lintCtx.assetCards);
        const resolvedPrev = resolvePreviousChapterTextForLint({
          projectPath: run.projectPath,
          targetChapterId: draftChapterId ?? chapterId,
          artifacts: run.artifacts,
          lintCtx,
        });
        const sixDimSlop = scanSixDimAiSlop(text, {
          chapterId,
          ignoreTerms,
          ...(resolvedPrev.text ? { previousChapterText: resolvedPrev.text } : {}),
        });
        run.artifacts[LINT_SIX_DIM_SLOP_KEY] = sixDimSlop;

        const literaryStylometrics =
          sixDimSlop.literaryStylometrics ?? computeLiteraryStylometrics(text, { ignoreTerms });
        const styleCardArtifact =
          typeof run.artifacts['style_context'] === 'string'
            ? run.artifacts['style_context']
            : undefined;
        const { report: fiveChapterDrift } = evaluateFiveChapterStyleDrift({
          chapterId,
          text,
          projectPath:
            run.projectPath && !isShowcaseSandboxPath(run.projectPath)
              ? run.projectPath
              : undefined,
          styleCardBody: styleCardArtifact,
          recordedAt: '',
        });
        const dialogueVoiceConvergence = analyzeDialogueVoiceConvergence(text, {
          knownCharacterNames: extractCharacterNamesFromAssetCards(lintCtx.assetCards),
        });
        const chineseAntiAiElevenCriteria = detectChineseAntiAiElevenCriteria(text, {
          chapterId,
          ignoreTerms,
          literaryFreeform: isLiteraryFreeformArtifacts(run.artifacts),
        });
        const deconOrigin = buildDeconOriginGuardReport({
          projectPath: run.projectPath,
          chapterId,
          text,
          artifacts: run.artifacts,
          lintCtx,
          ignoreTerms,
          styleCardBody: styleCardArtifact,
        });
        const proseDiagnostics: LintProseDiagnosticsArtifact = {
          chapterId,
          previousChapterLoaded: Boolean(resolvedPrev.text),
          previousChapterSourceId: resolvedPrev.sourceChapterId,
          literaryStylometrics,
          fiveChapterDrift,
          dialogueVoiceConvergence,
          chineseAntiAiElevenCriteria,
          ...(deconOrigin.report ? { deconOriginGuard: deconOrigin.report } : {}),
        };
        run.artifacts[LINT_PROSE_DIAGNOSTICS_KEY] = proseDiagnostics;

        const mergedIssues = [
          ...agentBucket.issues,
          ...sixDimSlop.lintIssues,
          ...deconOrigin.advisoryIssues,
        ];
        const summary = {
          total: mergedIssues.length,
          high: mergedIssues.filter((i) => i.level === 'high').length,
          medium: mergedIssues.filter((i) => i.level === 'medium').length,
          low: mergedIssues.filter((i) => i.level === 'low').length,
          visibleChars: agentBucket.summary.visibleChars,
        };
        return {
          stateKey: LINT_REPORT_KEY,
          artifact: {
            ...agentBucket,
            issues: mergedIssues,
            summary,
          },
        };
      } catch (err) {
        logger.warn(
          {
            nodeId: 'lint-node',
            runId: run.runId,
            err: err instanceof Error ? err.message : String(err),
          },
          'lint-node: scan threw → degrade to empty lint_report (chain continues)',
        );
        return { stateKey: LINT_REPORT_KEY, artifact: emptyLintChapterReport(chapterId) };
      }
    },
  };
}
