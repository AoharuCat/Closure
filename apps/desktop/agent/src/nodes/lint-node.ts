import {
  antiClicheWordbankOverrideSchema,
  mergeAntiClicheWordbanks,
  resolveEffectiveRatingTrack,
  type AntiClicheWordbankOverrideInput,
  type LintChapterReport,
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
}

const LINT_NODE_CONTRACT: ReusableAgentNodeContract = {
  nodeId: 'lint-node',
  displayName: 'Lint Static Scan Node',
  inputSchemaName: 'lintScanInput',
  outputSchemaName: 'lintChapterReport',
  // draft.initial 必填门：lint 扫的是终版章正文，无正文即无扫描意义。链位上 draft-writer /
  // revision-guard（idx 1-2）恒先产 draft.initial，链段实际运行不会 blocked；bypass 直测路径
  // 缺 draft 时 run() 内 graceful 降级空 report（不依赖 chainRunner 拦截）。
  requiredArtifactKeys: ['draft.initial'],
  producedArtifactKeys: [LINT_REPORT_KEY],
  // 纯代码扫描无副作用（引擎只读 vendored 静态数据；无 'none' 项，最小诚实面用空数组，mirror
  // storytime-drift-node sideEffects: [] 先例）。
  sideEffects: [],
};

/**
 * 降级空 report（schema 合法形态——引擎缺位/异常/draft 缺位时产，链照跑）。
 *
 * degraded: true（CR-007）：**issues 空 ≠ 干净章**——本 report 是降级产物，消费侧（C1.3 统计、
 * ±20% 篇幅护栏基线）必须排除；visibleChars 诚实保 0（引擎没跑不算字数，不用真跑结果才有的
 * 字数伪造完整）。upstream 填静态溯源常量（描述 vendored 规则库来源，非装载成功声明）；
 * 消费侧 lintReport 投影 findings 空 → L2 跳过 lint 段。
 */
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

/** lint-node deps（可选注入，mirror Reader-Audit DI seams——生产缺省走 getLintEngine 单例）。 */
export interface LintNodeDeps {
  /** 引擎装载器（测试注入 null/坏引擎验降级路径）；缺省 getLintEngine（进程级单例）。 */
  getEngine?: () => Promise<LintEngine | null>;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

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
    if (typeof item.name === 'string' && item.name.trim().length >= 2) {
      names.add(item.name.trim());
    }
    if (Array.isArray(item.aliases)) {
      for (const alias of item.aliases) {
        if (typeof alias === 'string' && alias.trim().length >= 2) {
          names.add(alias.trim());
        }
      }
    }
  }
  return [...names];
}

/**
 * Safely resolve the immediately preceding chapter's prose (read-only, dual-track isolated)
 * for cross-chapter 8-gram repetition detection. Always returns undefined in `00000` showcase sandbox
 * or when no valid previous chapter is available.
 */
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

/**
 * 构造 lint 静态扫描节点（纯代码，无 LLM，design §3.1）。
 *
 * run 流程：
 *  1. 解析 chapterId（chapter_brief_input.episodeId → LintChapterReport.chapterId 定位锚）。
 *  2. 读 `draft.initial`.text（revision-guard splice 后终版正文）；缺/空 → 空 report 降级。
 *  3. `await getLintEngine()`（**async**：loadRules 走 node:fs/promises，单例缓存一次装载）；
 *     null（rulesets 装载失败）→ 空 report 降级。
 *  4. scanText（全量桶）→ filterByReview('agent')（design §2「scan 一次、投影两次」：链段内消费
 *     agent 桶；report 面全量桶归 post-settle / lintIpc 独立重扫）→ 产 `lint_report`。
 *
 * 全程 try/catch 兜底（mirror Reader-Audit L1 E1 哲学）：任何异常 → 空 report，永不 error
 * artifact / 永不阻断链（lint 是增强非硬约束）。
 */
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
        const proseDiagnostics: LintProseDiagnosticsArtifact = {
          chapterId,
          previousChapterLoaded: Boolean(resolvedPrev.text),
          previousChapterSourceId: resolvedPrev.sourceChapterId,
          literaryStylometrics,
          fiveChapterDrift,
          dialogueVoiceConvergence,
          chineseAntiAiElevenCriteria,
        };
        run.artifacts[LINT_PROSE_DIAGNOSTICS_KEY] = proseDiagnostics;

        const mergedIssues = [...agentBucket.issues, ...sixDimSlop.lintIssues];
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
        // defensive：引擎调用/投影异常 → 空 report（违「不崩链」承诺须兜底，mirror emotion-verify
        // runEmotionVerify try/catch 先例）。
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
