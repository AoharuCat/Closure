import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import * as yaml from 'yaml';
import {
  createDefaultChapterDistributionPolicy,
  resolveChapterIdForEpisode,
  type AntiClicheWordbankOverrideInput,
  type LintChapterReport,
  type LintDensityIssue,
  type LintFixPatch,
  type LintFullReport,
  type LintIssue,
  type LintReview,
  type WritingRulesConfig,
} from '@closure/shared-contracts';
import { projectCheckIssues } from './vendor/llmlint/src/check-report';
import { applyAutoFixWithChanges } from './vendor/llmlint/src/fix';
import { computeMaskedRanges } from './vendor/llmlint/src/markdown-mask';
import { countableVisibleChars } from './vendor/llmlint/src/scan-context';
import {
  buildLineStarts,
  ensureGlobalFlags,
  locatePosition,
  scanHandlerRules,
  scanWithContext,
} from './vendor/llmlint/src/scanner';
import { scanDensity } from './vendor/llmlint/src/density';
import { loadRules } from './vendor/llmlint/src/rules';
import { LLMLINT_VERSION } from './vendor/llmlint/src/version';
import type {
  CompactIssue,
  CompactRuleEntry,
  LoadedRules,
  MaskedRange,
  NormalizedLlmlintConfig,
  RegexRuleRecord,
} from './vendor/llmlint/src/types';
import { logger } from '../logger';
import { readProjectDocumentAssembledSync } from '../tool/readShardedProjectYaml';
import {
  extractChapterRuleOverrides,
  loadAntiClicheWordbankOverrideSync,
  loadProjectWritingRulesSync,
} from '../writing-rules/projectRulesLoader';
import {
  loadDualTrackChapterRecordsSync,
  resolveCrossChapterCanonContext,
} from '../writing-rules/dualTrackCanonIsolation';
import { extractAssetCardIgnoreTerms } from './assetCardTerms';
import {
  buildCustomLexiconRule,
  CLOSURE_FICTION_PACK_IDS,
  isAdultUnlockedMode,
  isSlopRuleEnabledByFamilies,
  loadClosureFictionCatalog,
  resolveActiveFictionRulePacks,
  resolveClosureFictionRulesetsDir,
  resolveUnifiedAntiClicheWordbank,
  scanCooccurrenceRules,
  type BookDistributionProfile,
  type ChapterDistributionMode,
  type ClosureFictionCatalog,
  type ClosureFictionPackId,
  type CooccurrenceRuleRecord,
  type FictionRuleRoutingOptions,
  type LoadedClosureFictionPack,
  type UnifiedAntiClicheLintResolution,
} from './fictionRulesetLoader';
import {
  ZH_RADAR_STOPWORDS,
  scanCrossChapterRepetitionRadar,
  type RadarChapterInput,
  type RepetitionRadarHit,
  type RepetitionRadarOptions,
  type RepetitionRadarReport,
  type RepetitionRadarSpan,
} from './repetitionRadar';
import { fnv1a32, selectShuffledSuggestions } from './shuffledSuggestions';
import {
  buildEqualLengthLayerView,
  computeThreeLayerRanges,
  prepareThreeLayerScanContext,
  wrapRulesWithNarrativeDefaultScope,
  type ThreeLayerRanges,
  type ThreeLayerScanContext,
} from './threeLayerMask';
import { readAtlasDocument, type AtlasWorkspace } from '@closure/shared-contracts/atlas';

export {
  CLOSURE_FICTION_PACK_IDS,
  ZH_RADAR_STOPWORDS,
  buildEqualLengthLayerView,
  computeThreeLayerRanges,
  extractAssetCardIgnoreTerms,
  fnv1a32,
  isAdultUnlockedMode,
  loadClosureFictionCatalog,
  prepareThreeLayerScanContext,
  resolveActiveFictionRulePacks,
  resolveClosureFictionRulesetsDir,
  resolveUnifiedAntiClicheWordbank,
  scanCooccurrenceRules,
  scanCrossChapterRepetitionRadar,
  selectShuffledSuggestions,
  wrapRulesWithNarrativeDefaultScope,
};
export type {
  BookDistributionProfile,
  ChapterDistributionMode,
  ClosureFictionCatalog,
  ClosureFictionPackId,
  CooccurrenceRuleRecord,
  FictionRuleRoutingOptions,
  LoadedClosureFictionPack,
  RadarChapterInput,
  RepetitionRadarHit,
  RepetitionRadarOptions,
  RepetitionRadarReport,
  RepetitionRadarSpan,
  ThreeLayerRanges,
  ThreeLayerScanContext,
  UnifiedAntiClicheLintResolution,
};

// ── C1.2 + Slice P1 llmlint 零侵入三层掩码去八股与多尺度适配引擎 ──
//
// Closure 消费面 = vendored llmlint 静态引擎（./vendor/llmlint/，upstream commit 7b0e5a0，
// AGPL-3.0-only，逐字节零改动） + 外层小说创作专属适配：
//  1. 零侵入三层掩码与默认叙述层 scope：将未显式声明非全域 scope 的叙述/修辞规则在内存包装为
//     `layer: 'narrative'`，加固嵌套/跨行引号对白遮罩，并新增独立人物内心独白（`『…』`、心想等）遮罩，
//     保护角色台词与心声口癖零误报，且严格维持 1-based Unicode 码点零偏移。
//  2. 自动专名豁免：自动从 `asset_cards` 提取角色名、别名、马甲名（`masqueradeIdentities`）及地标/派系专名
//     注入 `ignoreTerms`。
//  3. 默认关闭上游无门控 `vocabulary.r18`（20 条直白替换规则），防公开发布章与克制文风被违和污染。
//  4. 按全书尺度底座（`bookDistributionProfile`）与单章发布模式（`distributionMode`）动态挂载
//     `rulesets/closure-fiction/`：
//     - 全年龄/双轨主线公开章：`ai-cliche-vocabulary` + `webnovel-12-slop-families` + `platform-audit-redline`；
//     - 纯 R18 整书与 `12.5` 解限章：关闭 `platform-audit-redline`，改挂 `adult-anti-greasy-slop`
//       精准拦截油腻劣质套话与廉价羞耻雅称，对正常成人感官/生理描写零误伤。
//  5. 确定性无放回洗牌词袋 `selectShuffledSuggestions`：同章多处命中同一八股词时轮换推荐不同地道候选。

/** 上游溯源常量（re-vendor 时随 vendor README 同步）。 */
export const LINT_UPSTREAM_REPO = 'https://github.com/notnotype/llmlint';
export const LINT_UPSTREAM_COMMIT = '7b0e5a0';

/**
 * 默认基础规则配置：builtin/default 全量 active 集，无覆盖（mirror 上游 cloneDefaultConfig）。
 *
 * 单源导出（CR-020）：lintEngine 内部缺省 + 两个 vendored 不变量/引擎测试共用。
 */
export function defaultLintConfig(): NormalizedLlmlintConfig {
  return {
    rulesets: ['builtin/default'],
    trustedRulesets: [],
    rulesetOverrides: {},
    namespaces: {},
    rules: {},
    ignoreTerms: [],
    output: 'json',
  };
}

/**
 * 小说创作默认配置：显式在配置层关闭上游无门控 `vocabulary.r18`。
 * （注：即便使用 `defaultLintConfig()`，`scanText` 运行期也默认屏蔽 `vocabulary.r18`，除非显式开启。）
 */
export function defaultFictionLintConfig(): NormalizedLlmlintConfig {
  return {
    ...defaultLintConfig(),
    namespaces: {
      'vocabulary.r18': { enabled: false },
    },
  };
}

/** 单章扫描入参（向后兼容 `{ chapterId, sceneId }`，同时支持项目设定卡与尺度路由）。 */
export interface LintScanOptions {
  chapterId: string;
  sceneId?: string;
  /** 项目设定卡数组或包装对象（自动提取真名、别名、马甲名注入 ignoreTerms） */
  assetCards?: unknown;
  /** 附加豁免词列表 */
  ignoreTerms?: readonly string[];
  /** 全书尺度模式底座 */
  bookDistributionProfile?: BookDistributionProfile;
  /** 单章发布模式（如 12.5 番外传 `'internal_unlocked'`） */
  distributionMode?: ChapterDistributionMode;
  /** 洗牌词袋确定性章节种子（缺省取 chapterId） */
  chapterSeed?: string | number;
  /** 公开章机审敏感词预检开关（显式传 `false` 时关闭 `platform-audit-redline`） */
  autoAuditRedlinePrecheck?: boolean;
  /** 启用的网文套话家族列表（未传默认全开） */
  enabledSlopFamilies?: readonly string[];
  /** 项目自定义禁用词列表 */
  projectCustomLexicon?: readonly string[];
  /** Wave 10.1B：统一反 AI 套话/去味词库加减覆写（经 `mergeAntiClicheWordbanks` 同步写前与写后） */
  antiClicheWordbankOverride?: AntiClicheWordbankOverrideInput | null;
  /** 跨章高频复读词雷达窗口大小（>0 时启用 `scanCrossChapterRepetitionRadar`） */
  crossChapterRepetitionWindow?: number;
  /** 供跨章复读词雷达对比的近期前序章节正文列表 */
  recentChapters?: readonly RadarChapterInput[];
  /** 是否显式放行上游无门控 vocabulary.r18（默认 false 关闭） */
  enableUpstreamR18Vocabulary?: boolean;
  /** 是否关闭 closure-fiction 扩展词包（默认 false，即按尺度动态挂载） */
  disableClosureFictionRulesets?: boolean;
  /** P1-1：项目 Atlas 空间工作区（仅当启用地图且有场景地标元数据时激活静默零数据跳过） */
  atlasWorkspace?: AtlasWorkspace;
  /** P1-1：本章场景地标元数据（objectId/locationId/title/aliases），缺省时静态地图异常检测跳过 */
  sceneLandmarks?: readonly AtlasSceneLandmarkRef[];
  /** P1-1：可选显式场景跳转序（from/to objectId 或 landmark id） */
  sceneTransitions?: ReadonlyArray<{ from: string; to: string }>;
  /** Wave 7 M10：本章有效镜头视角模式（全知或机动侧写模式下放宽 f09 信息差侧写限制） */
  povMode?: WritingRulesConfig['cameraDiscipline']['pov']['mode'];
  /** Wave 7 M10：本章有效内省黑箱模式（tactical_foil_glimpse 下允许短促旁观认知错位侧写） */
  introspectionMode?: WritingRulesConfig['cameraDiscipline']['mind']['introspectionMode'];
  /** Wave 7 M10：本章启用的信息差操控模式（reveal_first / subjective_mislead / omniscient_coincidence 自动放宽 f09） */
  manipulationModes?: readonly string[];
}

export interface AtlasSceneLandmarkRef {
  sceneId?: string;
  objectId?: string;
  locationId?: string;
  title?: string;
  aliases?: readonly string[];
}

export interface LintAutoFixOptions {
  text: string;
  chapterId: string;
  filePath: string;
  assetCards?: unknown;
  ignoreTerms?: readonly string[];
  bookDistributionProfile?: BookDistributionProfile;
  distributionMode?: ChapterDistributionMode;
  autoAuditRedlinePrecheck?: boolean;
  enabledSlopFamilies?: readonly string[];
  antiClicheWordbankOverride?: AntiClicheWordbankOverrideInput | null;
  enableUpstreamR18Vocabulary?: boolean;
  disableClosureFictionRulesets?: boolean;
}

/** 引擎只读快照：规则集装载结果 + 上游溯源。 */
export interface LintEngine {
  /** 上游溯源（写入 LintChapterReport.upstream）。 */
  readonly upstream: LintChapterReport['upstream'];
  /** 规则库规模（数字随上游演进漂移，只作可观测，不作断言依据）。 */
  readonly registry: { totalRules: number; activeRules: number; disabledRules: number };
  /**
   * 单章扫描（纯同步纯函数；review 不过滤 = all 桶全量）。
   */
  scanText(text: string, opts: LintScanOptions): LintChapterReport;
  /**
   * 受众桶投影（scan 一次、投影两次）：'agent' = 只留 review=agent 命中（喂 L2）；
   * 'all' = 原样。summary 随过滤重算（density 计数同上游 summarizeIssues 口径：只数 issues）。
   */
  filterByReview(report: LintChapterReport, review: 'agent' | 'all'): LintChapterReport;
  /**
   * 机械修复投影（dry-run，不落盘）。
   */
  projectAutoFixes(args: LintAutoFixOptions): {
    patches: LintFixPatch[];
    fixedText: string;
    changed: boolean;
  };
}

/** CompactIssue + 规则元数据 → LintIssue（带确定性无放回洗牌词袋投影）。 */
function toLintIssue(
  issue: CompactIssue,
  meta: CompactRuleEntry,
  chapterId: string,
  sceneId: string | undefined,
  occurrenceIndex: number,
  chapterSeed: string | number,
): LintIssue {
  const replacements =
    meta.action.type === 'replace'
      ? selectShuffledSuggestions(
          issue.ruleId,
          occurrenceIndex,
          chapterSeed,
          meta.action.replacements,
        )
      : undefined;

  return {
    ruleId: issue.ruleId,
    namespace: meta.namespace,
    title: meta.title,
    level: meta.level,
    review: meta.review,
    fixability: meta.fixability,
    chapterId,
    ...(sceneId ? { sceneId } : {}),
    line: issue.line,
    column: issue.column,
    endLine: issue.endLine,
    endColumn: issue.endColumn,
    match: issue.match,
    ...(issue.detail ? { detail: issue.detail } : {}),
    context: issue.context,
    ...(replacements && replacements.length > 0 ? { fix: { replacements } } : {}),
  };
}

/**
 * Wave 7 M10：当本章处于全知调度视点（`omniscient_observer`）、第三人称机动侧写（`third_person_flexible_foil`）、
 * 战术侧写微露（`tactical_foil_glimpse`）或启用了需要跨视点预埋/烘托的信息差操控
 *（`reveal_first` / `subjective_mislead` / `omniscient_coincidence`）时，放宽 `f09` 中针对限知视角越界
 * 断言他人认知盲区的模式（`[他她]并不知道，此刻的…内心正`），同时保留「一眼看穿灵魂深处 / 眼底一闪而过千百种思绪」等真劣质读心套话拦截。
 * 全程在内存规则副本上过滤，零侵入 `lint/vendor/llmlint/`。
 */
export function shouldRelaxFoilPerspectiveGate(
  opts: Pick<LintScanOptions, 'povMode' | 'introspectionMode' | 'manipulationModes'>,
): boolean {
  if (opts.povMode === 'omniscient_observer' || opts.povMode === 'third_person_flexible_foil') {
    return true;
  }
  if (opts.introspectionMode === 'tactical_foil_glimpse') {
    return true;
  }
  if (
    opts.manipulationModes?.some(
      (m) => m === 'reveal_first' || m === 'subjective_mislead' || m === 'omniscient_coincidence',
    )
  ) {
    return true;
  }
  return false;
}

function applyF09PerspectiveGate(
  rules: readonly RegexRuleRecord[],
  relaxFoilPerspective: boolean,
): RegexRuleRecord[] {
  if (!relaxFoilPerspective) return [...rules];
  const out: RegexRuleRecord[] = [];
  for (const rule of rules) {
    if (rule.id !== 'closure.slop12.f09.blackbox-mind-reading') {
      out.push(rule);
      continue;
    }
    const filteredTargets = rule.detector.targets.filter(
      (target) => !target.includes('并不知道，此刻的'),
    );
    if (filteredTargets.length > 0) {
      out.push({
        ...rule,
        detector: {
          ...rule.detector,
          targets: filteredTargets,
        },
      });
    }
  }
  return out;
}

/** 按当前 issues 重算 summary（mirror 上游 summarizeIssues：只数 issues，density 不计入级别）。 */
function summarize(issues: LintIssue[], visibleChars: number): LintChapterReport['summary'] {
  const summary = { total: issues.length, high: 0, medium: 0, low: 0, visibleChars };
  for (const issue of issues) {
    summary[issue.level] += 1;
  }
  return summary;
}

/** 从引擎装载结果构建 LintEngine 实例（纯装配，无 IO）。 */
function createEngine(
  loaded: LoadedRules,
  fictionCatalog: ClosureFictionCatalog,
  config: NormalizedLlmlintConfig,
): LintEngine {
  const upstream = {
    repo: LINT_UPSTREAM_REPO,
    commit: LINT_UPSTREAM_COMMIT,
    ruleVersion: LLMLINT_VERSION,
  };

  // 将上游未声明特殊 scope 的叙述/修辞规则在内存中包装为 narrative 层，保护台词与心声
  const wrappedRegexRules = wrapRulesWithNarrativeDefaultScope(loaded.regexRules);
  const wrappedHandlerRules = wrapRulesWithNarrativeDefaultScope(loaded.handlerRules);
  const wrappedDensityRules = wrapRulesWithNarrativeDefaultScope(loaded.densityRules);

  // 默认关闭上游无门控 vocabulary.r18（仅当配置或单次调用显式开启时放行）
  const configExplicitlyEnablesR18 = config.namespaces['vocabulary.r18']?.enabled === true;
  const wrappedRegexWithoutUpstreamR18 = wrappedRegexRules.filter(
    (r) => r.namespace !== 'vocabulary.r18',
  );

  // density 命中按 review 过滤需要规则元数据（含上游与 closure-fiction 扩展包）
  const reviewById = new Map<string, LintReview>(loaded.rules.map((r) => [r.id, r.review]));
  for (const packId of CLOSURE_FICTION_PACK_IDS) {
    const pack = fictionCatalog.packs[packId];
    for (const r of pack.rules) {
      reviewById.set(r.id, r.review);
    }
    for (const c of pack.cooccurrenceRules) {
      reviewById.set(c.id, c.review);
    }
  }
  reviewById.set('closure.custom.project-lexicon', 'agent');
  reviewById.set('closure.radar.cross-chapter-sticky', 'agent');
  reviewById.set('closure.radar.chapter-spike', 'agent');

  const autoRules: RegexRuleRecord[] = loaded.regexRules.filter((r) => r.fixability === 'auto');
  const autoRulesWithoutUpstreamR18: RegexRuleRecord[] = autoRules.filter(
    (r) => r.namespace !== 'vocabulary.r18',
  );

  return {
    upstream,
    registry: {
      totalRules: loaded.summary.totalRules,
      activeRules: loaded.summary.activeRules,
      disabledRules: loaded.summary.disabledRules,
    },
    scanText(text, opts) {
      const unifiedWordbank = resolveUnifiedAntiClicheWordbank(
        opts.antiClicheWordbankOverride,
        opts.projectCustomLexicon,
      );
      const mergedIgnoreTerms = extractAssetCardIgnoreTerms(opts.assetCards, [
        ...config.ignoreTerms,
        ...(opts.ignoreTerms ?? []),
        ...unifiedWordbank.exemptedTerms,
      ]);
      const ctx = prepareThreeLayerScanContext(text, {
        maskedRanges: computeMaskedRanges(text),
        ignoreTerms: mergedIgnoreTerms,
      });

      const baseRegexRules =
        configExplicitlyEnablesR18 || opts.enableUpstreamR18Vocabulary
          ? wrappedRegexRules
          : wrappedRegexWithoutUpstreamR18;

      const activePackIds = opts.disableClosureFictionRulesets
        ? []
        : resolveActiveFictionRulePacks({
            bookDistributionProfile: opts.bookDistributionProfile,
            distributionMode: opts.distributionMode,
            autoAuditRedlinePrecheck: opts.autoAuditRedlinePrecheck,
            disabledLintPackIds: unifiedWordbank.disabledLintPackIds,
          });

      const extraRegexRules: RegexRuleRecord[] = [];
      const extraDensityRules = [...wrappedDensityRules];
      const extraCooccurrenceRules: CooccurrenceRuleRecord[] = [];

      for (const packId of activePackIds) {
        const pack = fictionCatalog.packs[packId];
        if (!pack) continue;
        if (packId === 'webnovel-12-slop-families' && opts.enabledSlopFamilies !== undefined) {
          extraRegexRules.push(
            ...pack.regexRules.filter((r) =>
              isSlopRuleEnabledByFamilies(r.id, opts.enabledSlopFamilies),
            ),
          );
          extraDensityRules.push(
            ...pack.densityRules.filter((r) =>
              isSlopRuleEnabledByFamilies(r.id, opts.enabledSlopFamilies),
            ),
          );
        } else {
          extraRegexRules.push(...pack.regexRules);
          extraDensityRules.push(...pack.densityRules);
        }
        extraCooccurrenceRules.push(...pack.cooccurrenceRules);
      }

      const customLexiconRule = buildCustomLexiconRule(
        opts.projectCustomLexicon,
        opts.antiClicheWordbankOverride,
      );
      if (customLexiconRule) {
        extraRegexRules.push(customLexiconRule);
      }

      const gatedExtraRegexRules = applyF09PerspectiveGate(
        extraRegexRules,
        shouldRelaxFoilPerspectiveGate(opts),
      );

      const cooccurrenceFindings = scanCooccurrenceRules(ctx, extraCooccurrenceRules);
      const issues = [
        ...scanWithContext(ctx, [...baseRegexRules, ...gatedExtraRegexRules]),
        ...scanHandlerRules(ctx, wrappedHandlerRules),
        ...cooccurrenceFindings.map((f) => f.issue),
      ];
      const densityIssues = scanDensity(ctx, extraDensityRules);
      const compact = projectCheckIssues(issues, densityIssues);

      // 按正文阅读顺序（line 升序 → column 升序）统计每条规则的出现序号，驱动确定性无放回洗牌
      const readingOrderIndices = compact.issues
        .map((_, idx) => idx)
        .sort((idxA, idxB) => {
          const a = compact.issues[idxA]!;
          const b = compact.issues[idxB]!;
          return a.line - b.line || a.column - b.column || idxA - idxB;
        });

      const occurrenceIndexByCompactIdx = new Array<number>(compact.issues.length).fill(0);
      const ruleHitCounters = new Map<string, number>();
      for (const compactIdx of readingOrderIndices) {
        const ruleId = compact.issues[compactIdx]!.ruleId;
        const currentOcc = ruleHitCounters.get(ruleId) ?? 0;
        occurrenceIndexByCompactIdx[compactIdx] = currentOcc;
        ruleHitCounters.set(ruleId, currentOcc + 1);
      }

      const chapterSeed = opts.chapterSeed ?? opts.chapterId;
      const projected = compact.issues.map((issue, idx) =>
        toLintIssue(
          issue,
          compact.rules[issue.ruleId]!,
          opts.chapterId,
          opts.sceneId,
          occurrenceIndexByCompactIdx[idx] ?? 0,
          chapterSeed,
        ),
      );

      const projectedDensityIssues: LintDensityIssue[] = (compact.densityIssues ?? []).map(
        (issue): LintDensityIssue => ({
          ruleId: issue.ruleId,
          chapterId: opts.chapterId,
          line: issue.line,
          column: issue.column,
          hits: issue.hits,
          perKilo: issue.perKilo,
          samples: issue.samples,
        }),
      );

      if ((opts.crossChapterRepetitionWindow ?? 0) > 0) {
        const radar = scanCrossChapterRepetitionRadar({
          currentChapter: { chapterId: opts.chapterId, text },
          recentChapters: opts.recentChapters ?? [],
          maxRecentChapters: opts.crossChapterRepetitionWindow,
          assetCards: opts.assetCards,
          ignoreTerms: mergedIgnoreTerms,
        });
        if ((opts.recentChapters?.length ?? 0) > 0) {
          for (const sticky of radar.stickyWords) {
            const firstSpan = sticky.currentChapterSpans[0] ?? {
              line: 1,
              column: 1,
              endLine: 1,
              endColumn: 1,
            };
            projected.push({
              ruleId: 'closure.radar.cross-chapter-sticky',
              namespace: 'radar.cross-chapter',
              title: '跨章高频复读口头禅',
              level: 'low',
              review: 'agent',
              fixability: 'manual',
              chapterId: opts.chapterId,
              ...(opts.sceneId ? { sceneId: opts.sceneId } : {}),
              line: firstSpan.line,
              column: firstSpan.column,
              endLine: firstSpan.endLine,
              endColumn: firstSpan.endColumn,
              match: sticky.term,
              detail: `近 ${radar.windowChapterIds.length} 章累计复读 ${sticky.totalCount} 次（本章 ${sticky.currentCount} 次，横跨 ${sticky.chapterSpread} 章）`,
              context: { before: '', current: sticky.term, after: '' },
            });
          }
        }
        for (const spike of radar.spikeWords) {
          const firstSpan = spike.currentChapterSpans[0] ?? {
            line: 1,
            column: 1,
            endLine: 1,
            endColumn: 1,
          };
          projectedDensityIssues.push({
            ruleId: 'closure.radar.chapter-spike',
            chapterId: opts.chapterId,
            line: firstSpan.line,
            column: firstSpan.column,
            hits: spike.currentCount,
            perKilo: spike.currentPerKilo,
            samples: [spike.term],
          });
        }
      }

      const atlasIssues = scanAtlasTopologyAnomalies(text, opts);
      if (atlasIssues.length > 0) {
        projected.push(...atlasIssues);
      }

      return {
        chapterId: opts.chapterId,
        issues: projected,
        densityIssues: projectedDensityIssues,
        summary: summarize(projected, countableVisibleChars(ctx, ctx.layers.all)),
        upstream,
      };
    },
    filterByReview(report, review) {
      if (review === 'all') {
        return report;
      }
      const issues = report.issues.filter((issue) => issue.review === 'agent');
      const densityIssues = report.densityIssues.filter(
        (issue) => reviewById.get(issue.ruleId) === 'agent',
      );
      return {
        ...report,
        issues,
        densityIssues,
        summary: summarize(issues, report.summary.visibleChars),
      };
    },
    projectAutoFixes(args) {
      const { text, chapterId, filePath } = args;
      const unifiedWordbank = resolveUnifiedAntiClicheWordbank(args.antiClicheWordbankOverride);
      const baseAutoRules =
        configExplicitlyEnablesR18 || args.enableUpstreamR18Vocabulary
          ? autoRules
          : autoRulesWithoutUpstreamR18;
      const activePackIds = args.disableClosureFictionRulesets
        ? []
        : resolveActiveFictionRulePacks({
            bookDistributionProfile: args.bookDistributionProfile,
            distributionMode: args.distributionMode,
            disabledLintPackIds: unifiedWordbank.disabledLintPackIds,
          });
      const extraAutoRules: RegexRuleRecord[] = [];
      for (const packId of activePackIds) {
        const pack = fictionCatalog.packs[packId];
        if (!pack) continue;
        for (const r of pack.regexRules) {
          if (r.fixability === 'auto') {
            extraAutoRules.push(r);
          }
        }
      }
      const effectiveAutoRules =
        extraAutoRules.length > 0 ? [...baseAutoRules, ...extraAutoRules] : baseAutoRules;

      const mergedIgnoreTerms = extractAssetCardIgnoreTerms(args.assetCards, [
        ...config.ignoreTerms,
        ...(args.ignoreTerms ?? []),
        ...unifiedWordbank.exemptedTerms,
      ]);
      const maskedRanges = mergeMaskedRangesWithConflictingIgnoreTerms(
        text,
        computeMaskedRanges(text),
        mergedIgnoreTerms,
        effectiveAutoRules,
      );
      const result = applyAutoFixWithChanges(text, effectiveAutoRules, maskedRanges);
      const lineStarts = buildLineStarts(result.fixed);
      const patches = result.changes.map((change) => {
        const start = locatePosition(result.fixed, lineStarts, change.from);
        const end = locatePosition(result.fixed, lineStarts, Math.max(change.from, change.to - 1));
        const rule = effectiveAutoRules.find((r) => r.id === change.ruleId);
        return {
          chapterId,
          filePath,
          ruleId: change.ruleId,
          span: {
            line: start.line,
            column: start.column,
            endLine: end.line,
            endColumn: end.column,
          },
          replacements:
            rule?.action.type === 'replace' ? rule.action.replacements : [change.inserted],
        };
      });
      return { patches, fixedText: result.fixed, changed: result.changes.length > 0 };
    },
  };
}

function mergeMaskedRangesWithConflictingIgnoreTerms(
  text: string,
  baseRanges: MaskedRange[],
  ignoreTerms: readonly string[],
  rules: readonly RegexRuleRecord[],
): MaskedRange[] {
  if (ignoreTerms.length === 0 || rules.length === 0 || text.length === 0) {
    return baseRanges;
  }
  const extraRanges: MaskedRange[] = [];
  for (const term of ignoreTerms) {
    if (!term) continue;
    let searchFrom = 0;
    while (searchFrom < text.length) {
      const idx = text.indexOf(term, searchFrom);
      if (idx === -1) break;
      const termEnd = idx + term.length;
      const winStart = Math.max(0, idx - 8);
      const winEnd = Math.min(text.length, termEnd + 8);
      const windowSlice = text.slice(winStart, winEnd);
      let overlapsAutoRule = false;
      for (const rule of rules) {
        if (rule.action.type !== 'replace') continue;
        for (const target of rule.detector.targets) {
          const re = new RegExp(target, ensureGlobalFlags(rule.detector.flags));
          let m: RegExpExecArray | null;
          while ((m = re.exec(windowSlice)) !== null) {
            const absStart = winStart + m.index;
            const absEnd = absStart + m[0].length;
            if (absStart < termEnd && absEnd > idx) {
              overlapsAutoRule = true;
              break;
            }
            if (m[0].length === 0) re.lastIndex += 1;
          }
          if (overlapsAutoRule) break;
        }
        if (overlapsAutoRule) break;
      }
      if (overlapsAutoRule) {
        extraRanges.push([idx, termEnd]);
      }
      searchFrom = idx + Math.max(1, term.length);
    }
  }
  if (extraRanges.length === 0) {
    return baseRanges;
  }
  const combined = [...baseRanges, ...extraRanges].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: MaskedRange[] = [];
  for (const [start, end] of combined) {
    const last = merged[merged.length - 1];
    if (!last || start > last[1]) {
      merged.push([start, end]);
    } else if (end > last[1]) {
      last[1] = end;
    }
  }
  return merged;
}

export interface ResolveChapterLintScanContextOptions {
  projectPath?: string | null;
  chapterId?: string;
  episodeId?: string;
  chapterText?: string;
  artifacts?: Readonly<Record<string, unknown>>;
  projectDoc?: Record<string, unknown> | null;
  writingRules?: WritingRulesConfig | null;
  antiClicheWordbankOverride?: AntiClicheWordbankOverrideInput | null;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isDecimalInterludeDisplayNumber(value: string): boolean {
  return /^\d+\.\d+$/.test(value.trim());
}

function inferProfileFromProjectDoc(
  doc: Record<string, unknown> | null | undefined,
): BookDistributionProfile | undefined {
  if (!doc) return undefined;
  const meta = isPlainRecord(doc.meta) ? doc.meta : undefined;
  if (meta) {
    const cr = meta.content_rating;
    if (cr === 'r18' || (isPlainRecord(cr) && cr.rating === 'r18')) {
      return 'adult_native_r18';
    }
    if (
      Array.isArray(meta.tags) &&
      meta.tags.some((t) => typeof t === 'string' && t.trim().toLowerCase() === 'r18')
    ) {
      return 'adult_native_r18';
    }
  }
  const brief = isPlainRecord(doc.creative_brief) ? doc.creative_brief : undefined;
  if (brief && (brief.content_mode === 'r18' || brief.adult_mode === true)) {
    return 'adult_native_r18';
  }
  const novel = isPlainRecord(doc.novel) ? doc.novel : undefined;
  if (novel && Array.isArray(novel.chapters)) {
    for (const ch of novel.chapters) {
      if (!isPlainRecord(ch)) continue;
      if (
        ch.distribution_mode === 'internal_unlocked' ||
        ch.distributionMode === 'internal_unlocked' ||
        ch.chapter_kind === 'interlude_bonus' ||
        ch.chapter_kind === 'interlude' ||
        ch.chapterKind === 'interlude_bonus' ||
        ch.chapterKind === 'interlude' ||
        (typeof ch.display_number === 'string' &&
          isDecimalInterludeDisplayNumber(ch.display_number))
      ) {
        return 'dual_track_hybrid';
      }
    }
  }
  return undefined;
}

function resolveDistributionModeFromFrontmatter(
  chapterText: string | undefined,
  effectiveProfile: BookDistributionProfile | undefined,
): ChapterDistributionMode | undefined {
  if (!chapterText || !chapterText.startsWith('---')) return undefined;
  const match = chapterText.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) return undefined;
  try {
    const fm = yaml.parse(match[1] ?? '');
    if (!isPlainRecord(fm)) return undefined;
    const rawMode = fm.distribution_mode ?? fm.distributionMode;
    if (rawMode === 'public_platform' || rawMode === 'internal_unlocked') {
      return rawMode;
    }
    const rawKind = fm.chapter_kind ?? fm.chapterKind;
    const rawDisplay =
      typeof fm.display_number === 'string'
        ? fm.display_number
        : typeof fm.displayNumber === 'string'
          ? fm.displayNumber
          : undefined;
    if (
      rawKind === 'interlude_bonus' ||
      rawKind === 'interlude' ||
      (rawDisplay && isDecimalInterludeDisplayNumber(rawDisplay))
    ) {
      return createDefaultChapterDistributionPolicy(
        'interlude_bonus',
        effectiveProfile ?? 'dual_track_hybrid',
      ).distributionMode;
    }
  } catch {
    // ignore malformed frontmatter
  }
  return undefined;
}

/**
 * 统一解析生产 `lintEngine.scanText` / `projectAutoFixes` 所需的项目尺度底座（`bookDistributionProfile`）、
 * 目标章分发轨道（`distributionMode`）与设定卡专名集合（`assetCards`）。
 */
export function resolveChapterLintScanContext(
  options: ResolveChapterLintScanContextOptions,
): Pick<
  LintScanOptions,
  | 'bookDistributionProfile'
  | 'distributionMode'
  | 'assetCards'
  | 'autoAuditRedlinePrecheck'
  | 'enabledSlopFamilies'
  | 'projectCustomLexicon'
  | 'antiClicheWordbankOverride'
  | 'crossChapterRepetitionWindow'
  | 'recentChapters'
  | 'atlasWorkspace'
  | 'sceneLandmarks'
  | 'povMode'
  | 'introspectionMode'
  | 'manipulationModes'
> {
  let projectDoc: Record<string, unknown> | null = options.projectDoc ?? null;
  if (!projectDoc && options.artifacts) {
    const basis = options.artifacts['native_chapter_source_basis'];
    if (isPlainRecord(basis) && isPlainRecord(basis.project)) {
      projectDoc = basis.project;
    }
  }
  if (!projectDoc && options.projectPath && options.projectPath.trim()) {
    const yamlPath = resolve(options.projectPath, 'project.yaml');
    if (existsSync(yamlPath)) {
      try {
        const loadedDoc = readProjectDocumentAssembledSync(options.projectPath);
        if (isPlainRecord(loadedDoc)) projectDoc = loadedDoc;
      } catch {
        // ignore unreadable project.yaml
      }
    }
  }

  const assetCards =
    options.artifacts && options.artifacts['asset_cards'] !== undefined
      ? options.artifacts['asset_cards']
      : projectDoc?.asset_cards;

  const writingRules =
    options.writingRules ?? loadProjectWritingRulesSync(options.projectPath, options.artifacts);
  const bookDistributionProfile: BookDistributionProfile | undefined =
    writingRules?.bookDistributionProfile ?? inferProfileFromProjectDoc(projectDoc);

  let distributionMode: ChapterDistributionMode | undefined;

  const overrides = extractChapterRuleOverrides(options.artifacts, {
    projectPath: options.projectPath,
    chapterId: options.chapterId,
    episodeId: options.episodeId,
  });
  if (
    overrides?.distributionPolicy?.distributionMode === 'public_platform' ||
    overrides?.distributionPolicy?.distributionMode === 'internal_unlocked'
  ) {
    distributionMode = overrides.distributionPolicy.distributionMode;
  }

  // Check artifacts (chapter_creation_plan / chapter_brief_input) for newly created chapters
  if (!distributionMode && options.artifacts) {
    for (const key of ['chapter_creation_plan', 'chapter_brief_input'] as const) {
      const rec = options.artifacts[key];
      if (!isPlainRecord(rec)) continue;
      const modeVal = rec.distributionMode ?? rec.distribution_mode;
      if (modeVal === 'public_platform' || modeVal === 'internal_unlocked') {
        distributionMode = modeVal;
        break;
      }
      const kindVal = rec.chapterKind ?? rec.chapter_kind;
      const dispVal =
        typeof rec.displayNumber === 'string'
          ? rec.displayNumber
          : typeof rec.display_number === 'string'
            ? rec.display_number
            : undefined;
      if (
        kindVal === 'interlude_bonus' ||
        kindVal === 'interlude' ||
        (dispVal && isDecimalInterludeDisplayNumber(dispVal))
      ) {
        distributionMode = createDefaultChapterDistributionPolicy(
          'interlude_bonus',
          bookDistributionProfile ?? 'dual_track_hybrid',
        ).distributionMode;
        break;
      }
    }
  }

  // Check matching chapter in projectDoc.novel.chapters
  if (!distributionMode && projectDoc) {
    const novel = isPlainRecord(projectDoc.novel) ? projectDoc.novel : undefined;
    const rawChapters = novel && Array.isArray(novel.chapters) ? novel.chapters : [];
    const lookupIds = new Set<string>();
    if (options.chapterId && options.chapterId.trim()) {
      lookupIds.add(options.chapterId.trim());
    }
    if (options.episodeId && options.episodeId.trim()) {
      lookupIds.add(options.episodeId.trim());
      const episodes = Array.isArray(projectDoc.episode_outlines)
        ? (projectDoc.episode_outlines as Array<{ id: string; index: number }>)
        : undefined;
      const mapped = resolveChapterIdForEpisode(
        episodes,
        rawChapters as Array<{ id: string; sort_order?: number }>,
        options.episodeId.trim(),
        undefined,
      );
      if (mapped) lookupIds.add(mapped);
    }

    for (const rawCh of rawChapters) {
      if (!isPlainRecord(rawCh) || typeof rawCh.id !== 'string') continue;
      if (!lookupIds.has(rawCh.id)) continue;
      const rawMode = rawCh.distribution_mode ?? rawCh.distributionMode;
      if (rawMode === 'public_platform' || rawMode === 'internal_unlocked') {
        distributionMode = rawMode;
        break;
      }
      const rawKind = rawCh.chapter_kind ?? rawCh.chapterKind;
      const rawDisplay =
        typeof rawCh.display_number === 'string'
          ? rawCh.display_number
          : typeof rawCh.displayNumber === 'string'
            ? rawCh.displayNumber
            : undefined;
      if (
        rawKind === 'interlude_bonus' ||
        rawKind === 'interlude' ||
        (rawDisplay && isDecimalInterludeDisplayNumber(rawDisplay))
      ) {
        distributionMode = createDefaultChapterDistributionPolicy(
          'interlude_bonus',
          bookDistributionProfile ?? 'dual_track_hybrid',
        ).distributionMode;
      }
      break;
    }
  }

  if (!distributionMode) {
    distributionMode = resolveDistributionModeFromFrontmatter(
      options.chapterText,
      bookDistributionProfile,
    );
  }

  if (!distributionMode && bookDistributionProfile) {
    distributionMode = createDefaultChapterDistributionPolicy(
      'mainline',
      bookDistributionProfile,
    ).distributionMode;
  }

  const out: Pick<
    LintScanOptions,
    | 'bookDistributionProfile'
    | 'distributionMode'
    | 'assetCards'
    | 'autoAuditRedlinePrecheck'
    | 'enabledSlopFamilies'
    | 'projectCustomLexicon'
    | 'antiClicheWordbankOverride'
    | 'crossChapterRepetitionWindow'
    | 'recentChapters'
    | 'atlasWorkspace'
    | 'sceneLandmarks'
    | 'povMode'
    | 'introspectionMode'
    | 'manipulationModes'
  > = {};
  const antiClicheOverride =
    options.antiClicheWordbankOverride ??
    loadAntiClicheWordbankOverrideSync(options.projectPath, options.artifacts);
  if (antiClicheOverride) {
    out.antiClicheWordbankOverride = antiClicheOverride;
  }
  if (bookDistributionProfile !== undefined) {
    out.bookDistributionProfile = bookDistributionProfile;
  }
  if (distributionMode !== undefined) {
    out.distributionMode = distributionMode;
  }
  if (assetCards !== undefined) {
    out.assetCards = assetCards;
  }
  const effectivePovMode = overrides?.povMode ?? writingRules?.cameraDiscipline?.pov?.mode;
  if (effectivePovMode !== undefined) {
    out.povMode = effectivePovMode;
  }
  const effectiveIntrospectionMode =
    overrides?.introspectionMode ?? writingRules?.cameraDiscipline?.mind?.introspectionMode;
  if (effectiveIntrospectionMode !== undefined) {
    out.introspectionMode = effectiveIntrospectionMode;
  }
  const modes = new Set<string>();
  const briefArtifact = options.artifacts?.['chapter_brief'];
  if (isPlainRecord(briefArtifact) && Array.isArray(briefArtifact.manipulationDirectives)) {
    for (const rawDir of briefArtifact.manipulationDirectives) {
      if (isPlainRecord(rawDir) && typeof rawDir.mode === 'string' && rawDir.mode.trim()) {
        modes.add(rawDir.mode.trim());
      }
    }
  }
  const rawInfoMap = options.artifacts?.['info_release_map'] ?? projectDoc?.info_release_map;
  if (isPlainRecord(rawInfoMap) && Array.isArray(rawInfoMap.entries)) {
    const targetEpisodeId = options.episodeId?.trim();
    for (const entry of rawInfoMap.entries) {
      if (!isPlainRecord(entry)) continue;
      if (
        targetEpisodeId &&
        typeof entry.episodeId === 'string' &&
        entry.episodeId.trim() &&
        entry.episodeId.trim() !== targetEpisodeId
      ) {
        continue;
      }
      const dir = isPlainRecord(entry.directive) ? entry.directive : undefined;
      if (typeof dir?.mode === 'string' && dir.mode.trim()) {
        modes.add(dir.mode.trim());
      }
    }
  }
  if (modes.size > 0) {
    out.manipulationModes = [...modes];
  }
  if (writingRules) {
    out.autoAuditRedlinePrecheck =
      writingRules.platformCompliantWelfare?.autoAuditRedlinePrecheck ?? true;
    out.enabledSlopFamilies = writingRules.cameraDiscipline?.rhetoric?.enabledSlopFamilies;
    out.projectCustomLexicon = writingRules.cameraDiscipline?.rhetoric?.projectCustomLexicon;
    const radarWindow = writingRules.cameraDiscipline?.rhetoric?.crossChapterRepetitionWindow ?? 0;
    if (radarWindow > 0) {
      out.crossChapterRepetitionWindow = radarWindow;
      const allRecords = loadDualTrackChapterRecordsSync(options.projectPath, options.artifacts, {
        includeBodies: true,
      });
      if (allRecords.length > 0) {
        const targetId =
          options.chapterId?.trim() || options.episodeId?.trim() || '__lint_target__';
        const effectiveProfile = bookDistributionProfile ?? 'public_serialized';
        const chaptersForCanon = allRecords.some((c) => c.id === targetId)
          ? allRecords
          : [
              ...allRecords,
              {
                id: targetId,
                title: targetId,
                chapterKind: 'mainline' as const,
                distributionMode: distributionMode ?? 'public_platform',
              },
            ];
        const canonRes = resolveCrossChapterCanonContext({
          chapters: chaptersForCanon,
          targetChapterId: targetId,
          bookDistributionProfile: effectiveProfile,
        });
        const isolatedIds = new Set(canonRes.isolatedRawChapterIds);
        const targetIndex = allRecords.findIndex((c) => c.id === targetId);
        const precedingPool = targetIndex >= 0 ? allRecords.slice(0, targetIndex) : allRecords;
        const recent: RadarChapterInput[] = precedingPool
          .filter(
            (c) =>
              c.id !== targetId &&
              !isolatedIds.has(c.id) &&
              typeof c.bodyText === 'string' &&
              c.bodyText.trim().length > 0,
          )
          .slice(-radarWindow)
          .map((c) => ({ chapterId: c.id, text: c.bodyText! }));
        if (recent.length > 0) {
          out.recentChapters = recent;
        }
      }
    }
  }

  const atlasCtx = resolveAtlasTopologyContextSync({
    projectPath: typeof options.projectPath === 'string' ? options.projectPath : undefined,
    episodeId: options.episodeId,
    projectDoc,
    artifacts: options.artifacts,
    assetCards,
  });
  if (atlasCtx) {
    out.atlasWorkspace = atlasCtx.atlasWorkspace;
    out.sceneLandmarks = atlasCtx.sceneLandmarks;
  }
  return out;
}

const SHORT_TIMESPAN_RE =
  /(转瞬|瞬间|片刻之间|片刻|下一秒|一眨眼|瞬息|几分钟|不过半刻|立刻出现在|顷刻)/;

function durationToMinutes(duration: { value?: number; unit?: string } | undefined): number {
  if (
    !duration ||
    typeof duration.value !== 'number' ||
    !Number.isFinite(duration.value) ||
    duration.value <= 0
  ) {
    return 0;
  }
  const unit = (duration.unit ?? '').trim().toLowerCase();
  if (unit === 'day' || unit === 'days' || unit === 'd' || unit === '天' || unit === '日') {
    return duration.value * 1440;
  }
  if (unit === 'hour' || unit === 'hours' || unit === 'hr' || unit === 'h' || unit === '小时') {
    return duration.value * 60;
  }
  if (unit === '时辰') {
    return duration.value * 120;
  }
  if (
    unit === 'minute' ||
    unit === 'minutes' ||
    unit === 'min' ||
    unit === 'm' ||
    unit === '分钟' ||
    unit === '分'
  ) {
    return duration.value;
  }
  return 0;
}

function lineColumnAtOffset(text: string, offset: number): { line: number; column: number } {
  const safeOffset = Math.max(0, Math.min(offset, text.length));
  const prefix = text.slice(0, safeOffset);
  const lines = prefix.split('\n');
  return {
    line: lines.length,
    column: (lines[lines.length - 1]?.length ?? 0) + 1,
  };
}

function isAtlasAncestor(
  workspace: AtlasWorkspace,
  candidateAncestorId: string,
  nodeId: string,
): boolean {
  let cursor = workspace.objects[nodeId]?.parentObjectId;
  const visited = new Set<string>([nodeId]);
  while (cursor && !visited.has(cursor)) {
    if (cursor === candidateAncestorId) return true;
    visited.add(cursor);
    cursor = workspace.objects[cursor]?.parentObjectId;
  }
  return false;
}

function findShortestAtlasPath(
  workspace: AtlasWorkspace,
  fromId: string,
  toId: string,
): { reachable: boolean; minDurationMinutes: number } {
  if (fromId === toId) return { reachable: true, minDurationMinutes: 0 };
  if (isAtlasAncestor(workspace, fromId, toId) || isAtlasAncestor(workspace, toId, fromId)) {
    return { reachable: true, minDurationMinutes: 0 };
  }

  const adj = new Map<string, Array<{ nextId: string; minutes: number }>>();
  const pushEdge = (u: string, v: string, minutes: number) => {
    const list = adj.get(u) ?? [];
    list.push({ nextId: v, minutes });
    adj.set(u, list);
  };
  for (const conn of Object.values(workspace.connections ?? {})) {
    if (!conn?.from?.objectId || conn.destination?.kind !== 'object') continue;
    const u = conn.from.objectId;
    const v = conn.destination.objectId;
    const minutes = durationToMinutes(conn.duration);
    pushEdge(u, v, minutes);
    if (conn.direction === 'bidirectional') {
      pushEdge(v, u, minutes);
    }
  }

  const bestDist = new Map<string, number>([[fromId, 0]]);
  const queue: Array<{ id: string; minutes: number }> = [{ id: fromId, minutes: 0 }];
  while (queue.length > 0) {
    queue.sort((a, b) => a.minutes - b.minutes);
    const cur = queue.shift()!;
    if (cur.id === toId) return { reachable: true, minDurationMinutes: cur.minutes };
    if (cur.minutes > (bestDist.get(cur.id) ?? Infinity)) continue;
    for (const edge of adj.get(cur.id) ?? []) {
      const nextCost = cur.minutes + edge.minutes;
      if (nextCost < (bestDist.get(edge.nextId) ?? Infinity)) {
        bestDist.set(edge.nextId, nextCost);
        queue.push({ id: edge.nextId, minutes: nextCost });
      }
    }
  }
  return { reachable: false, minDurationMinutes: Infinity };
}

export function scanAtlasTopologyAnomalies(text: string, opts: LintScanOptions): LintIssue[] {
  const workspace = opts.atlasWorkspace;
  const landmarks = opts.sceneLandmarks;
  if (!workspace || !landmarks || landmarks.length === 0) return [];
  const objEntries = Object.values(workspace.objects ?? {});
  if (objEntries.length === 0) return [];

  const objectByKey = new Map<string, { objectId: string; title: string; terms: string[] }>();
  for (const ref of landmarks) {
    const matchedObj =
      (ref.objectId && workspace.objects[ref.objectId]) ||
      (ref.locationId &&
        objEntries.find((o) => o.locationId === ref.locationId || o.objectId === ref.locationId)) ||
      (ref.title && objEntries.find((o) => o.title === ref.title));
    if (!matchedObj) continue;
    const terms = Array.from(
      new Set(
        [matchedObj.title, ref.title, ...(ref.aliases ?? [])]
          .filter((t): t is string => typeof t === 'string' && t.trim().length >= 2)
          .map((t) => t.trim()),
      ),
    );
    if (terms.length === 0) continue;
    const existing = objectByKey.get(matchedObj.objectId);
    if (existing) {
      existing.terms = Array.from(new Set([...existing.terms, ...terms]));
    } else {
      objectByKey.set(matchedObj.objectId, {
        objectId: matchedObj.objectId,
        title: matchedObj.title,
        terms,
      });
    }
  }
  if (objectByKey.size < 2 && (!opts.sceneTransitions || opts.sceneTransitions.length === 0)) {
    return [];
  }

  type Mention = { objectId: string; title: string; term: string; offset: number };
  const rawMentions: Mention[] = [];
  for (const entry of objectByKey.values()) {
    for (const term of entry.terms) {
      let idx = text.indexOf(term);
      while (idx !== -1) {
        rawMentions.push({ objectId: entry.objectId, title: entry.title, term, offset: idx });
        idx = text.indexOf(term, idx + term.length);
      }
    }
  }
  rawMentions.sort((a, b) => a.offset - b.offset || b.term.length - a.term.length);
  const mentions: Mention[] = [];
  let lastKeptEnd = -1;
  for (const m of rawMentions) {
    const mEnd = m.offset + m.term.length;
    if (m.offset < lastKeptEnd && mEnd <= lastKeptEnd) continue;
    if (m.offset < lastKeptEnd) continue;
    mentions.push(m);
    lastKeptEnd = mEnd;
  }

  const pairs: Array<{ from: Mention; to: Mention }> = [];
  if (mentions.length >= 2) {
    let prev = mentions[0]!;
    for (let i = 1; i < mentions.length; i++) {
      const cur = mentions[i]!;
      if (cur.objectId !== prev.objectId) {
        pairs.push({ from: prev, to: cur });
      }
      prev = cur;
    }
  } else if (opts.sceneTransitions && opts.sceneTransitions.length > 0) {
    for (const tr of opts.sceneTransitions) {
      const fromObj =
        objectByKey.get(tr.from) ??
        objEntries.find((o) => o.objectId === tr.from || o.locationId === tr.from);
      const toObj =
        objectByKey.get(tr.to) ??
        objEntries.find((o) => o.objectId === tr.to || o.locationId === tr.to);
      if (fromObj && toObj && fromObj.objectId !== toObj.objectId) {
        pairs.push({
          from: {
            objectId: fromObj.objectId,
            title: fromObj.title,
            term: fromObj.title,
            offset: 0,
          },
          to: { objectId: toObj.objectId, title: toObj.title, term: toObj.title, offset: 0 },
        });
      }
    }
  }

  const issues: LintIssue[] = [];
  const reportedEdges = new Set<string>();
  for (const { from, to } of pairs) {
    const edgeKey = `${from.objectId}->${to.objectId}`;
    if (reportedEdges.has(edgeKey)) continue;
    const pathRes = findShortestAtlasPath(workspace, from.objectId, to.objectId);
    const pos = lineColumnAtOffset(text, to.offset);
    if (!pathRes.reachable) {
      reportedEdges.add(edgeKey);
      issues.push({
        ruleId: 'closure.atlas.disconnected-region',
        namespace: 'atlas.topology',
        title: '地图未连通区域跳转',
        level: 'medium',
        review: 'agent',
        fixability: 'manual',
        chapterId: opts.chapterId,
        ...(opts.sceneId ? { sceneId: opts.sceneId } : {}),
        line: pos.line,
        column: pos.column,
        endLine: pos.line,
        endColumn: pos.column + to.term.length,
        match: to.term,
        detail: `从「${from.title}」到「${to.title}」在项目地图中无连通路径，疑似跨未连通区域瞬移`,
        context: { before: '', current: to.term, after: '' },
      });
      continue;
    }

    if (pathRes.minDurationMinutes >= 60) {
      const windowStart = Math.max(0, Math.min(from.offset, to.offset - 80));
      const windowEnd = Math.min(text.length, to.offset + to.term.length + 40);
      const snippet = text.slice(windowStart, windowEnd);
      const timeMatch = SHORT_TIMESPAN_RE.exec(snippet);
      if (timeMatch) {
        reportedEdges.add(edgeKey);
        const hours =
          pathRes.minDurationMinutes >= 1440
            ? `${(pathRes.minDurationMinutes / 1440).toFixed(1).replace(/\.0$/, '')} 天`
            : `${(pathRes.minDurationMinutes / 60).toFixed(1).replace(/\.0$/, '')} 小时`;
        issues.push({
          ruleId: 'closure.atlas.timespan-anomaly',
          namespace: 'atlas.topology',
          title: '地图路程时间跨度异常',
          level: 'medium',
          review: 'agent',
          fixability: 'manual',
          chapterId: opts.chapterId,
          ...(opts.sceneId ? { sceneId: opts.sceneId } : {}),
          line: pos.line,
          column: pos.column,
          endLine: pos.line,
          endColumn: pos.column + to.term.length,
          match: timeMatch[1] ?? to.term,
          detail: `从「${from.title}」到「${to.title}」地图最短路程约 ${hours}，正文却出现短时到达表述「${timeMatch[1]}」`,
          context: { before: '', current: to.term, after: '' },
        });
      }
    }
  }
  return issues;
}

function resolveAtlasTopologyContextSync(params: {
  projectPath?: string;
  episodeId?: string;
  projectDoc: Record<string, unknown> | null;
  artifacts?: Record<string, unknown>;
  assetCards?: unknown;
}): { atlasWorkspace: AtlasWorkspace; sceneLandmarks: AtlasSceneLandmarkRef[] } | undefined {
  if (!params.projectPath || !params.projectPath.trim()) return undefined;
  const atlasPath = resolve(params.projectPath, 'maps', 'atlas.json');
  if (!existsSync(atlasPath)) return undefined;
  let workspace: AtlasWorkspace;
  try {
    const raw = readFileSync(atlasPath, 'utf8');
    const doc = readAtlasDocument(raw);
    if (doc.status !== 'ok') return undefined;
    workspace = doc.workspace;
  } catch {
    return undefined;
  }
  if (Object.keys(workspace.objects ?? {}).length === 0) return undefined;

  const sceneGraph = (params.artifacts?.['scene_graph'] ?? params.projectDoc?.scene_graph) as
    | { nodes?: Array<Record<string, unknown>> }
    | undefined;
  const cardsRaw = Array.isArray(params.assetCards)
    ? (params.assetCards as Array<Record<string, unknown>>)
    : [];
  const cardById = new Map<string, Record<string, unknown>>();
  for (const c of cardsRaw) {
    if (c && typeof c.id === 'string') cardById.set(c.id, c);
  }
  const landmarks: AtlasSceneLandmarkRef[] = [];
  if (sceneGraph && Array.isArray(sceneGraph.nodes)) {
    for (const node of sceneGraph.nodes) {
      if (!node || typeof node.id !== 'string') continue;
      if (
        params.episodeId &&
        typeof node.episodeId === 'string' &&
        node.episodeId !== params.episodeId
      ) {
        const spans = Array.isArray(node.presentationSpans)
          ? (node.presentationSpans as Array<{ episodeId?: unknown }>)
          : [];
        if (!spans.some((sp) => sp?.episodeId === params.episodeId)) continue;
      }
      const assetRefs = Array.isArray(node.assetRefs) ? node.assetRefs : [];
      for (const ref of assetRefs) {
        if (typeof ref !== 'string') continue;
        const card = cardById.get(ref);
        if (card && card.type === 'location') {
          const aliases = Array.isArray(card.aliases)
            ? card.aliases.filter((a): a is string => typeof a === 'string')
            : [];
          landmarks.push({
            sceneId: node.id,
            locationId: ref,
            title:
              typeof card.name === 'string'
                ? card.name
                : typeof node.title === 'string'
                  ? node.title
                  : ref,
            aliases,
          });
        } else if (workspace.objects[ref]) {
          landmarks.push({
            sceneId: node.id,
            objectId: ref,
            title: workspace.objects[ref]!.title,
          });
        }
      }
      if (typeof node.locationRef === 'string') {
        landmarks.push({
          sceneId: node.id,
          locationId: node.locationRef,
          title: typeof node.title === 'string' ? node.title : undefined,
        });
      }
    }
  }
  if (landmarks.length === 0) return undefined;
  return { atlasWorkspace: workspace, sceneLandmarks: landmarks };
}

/**
 * 装载规则并构建引擎。失败（ruleset 缺失/JSON 损坏等）→ 记 error 日志 + 返 null（降级不抛）。
 */
export async function loadLintEngine(
  config: NormalizedLlmlintConfig = defaultLintConfig(),
  options?: { closureFictionRulesetsDir?: string },
): Promise<LintEngine | null> {
  try {
    const loaded = await loadRules(config);
    const fictionCatalog = await loadClosureFictionCatalog(options?.closureFictionRulesetsDir);
    return createEngine(loaded, fictionCatalog, config);
  } catch (err) {
    logger.error(
      {
        err: err instanceof Error ? err.message : String(err),
        rulesets: config.rulesets,
      },
      'lintEngine: rulesets load failed → null engine (degraded; next getLintEngine call retries)',
    );
    return null;
  }
}

// ── 进程级单例 ──

let enginePromise: Promise<LintEngine | null> | null = null;

/**
 * 进程级单例入口（design §2 getLintEngine）：首次调用装载规则（静态数据只装一次），成功结果
 * 进程内缓存。**装载失败不缓存**（CR-006）——null 结果清槽，下次调用重试。
 */
export function getLintEngine(): Promise<LintEngine | null> {
  if (!enginePromise) {
    const attempt = loadLintEngine();
    enginePromise = attempt;
    void attempt.then(
      (engine) => {
        if (!engine) enginePromise = null;
      },
      () => {
        enginePromise = null;
      },
    );
  }
  return enginePromise;
}

/** 测试专用：清空单例缓存（vitest 间隔离用；生产代码不得调用）。 */
export function resetLintEngineForTests(): void {
  enginePromise = null;
}

/** 全稿聚合（lint:scan-full / post-settle 消费形态预演）：章级 report 数组 → LintFullReport。 */
export function aggregateFullReport(chapters: LintChapterReport[]): LintFullReport {
  const stats = {
    chapters: chapters.length,
    total: 0,
    high: 0,
    medium: 0,
    low: 0,
    densityIssues: 0,
  };
  for (const chapter of chapters) {
    stats.total += chapter.summary.total;
    stats.high += chapter.summary.high;
    stats.medium += chapter.summary.medium;
    stats.low += chapter.summary.low;
    stats.densityIssues += chapter.densityIssues.length;
  }
  return { chapters, generatedAt: new Date().toISOString(), stats };
}
