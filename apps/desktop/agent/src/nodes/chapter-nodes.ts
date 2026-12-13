import { randomUUID } from 'node:crypto';
import { chapterReviewContext } from '@closure/shared-contracts';
import { writingMemoryText, WRITING_MEMORY_INSTRUCTIONS } from './writing-memory';
import { z } from 'zod';
import {
  BREATH_THRESHOLD,
  computeL1SignalReport,
  computePacingBreathHotspot,
  computeRevisionGuardL1,
  emptyRevisionGuardL1Report,
  formatSceneExecutionContractMarkdown,
  parseRevisionGuard,
  selectScenesForEpisode,
  selectWriterScenePlanForChapter,
  splicePassage,
  type ChapterBrief,
  type ChapterSceneExecutionContract,
  type ChapterSceneSpanBinding,
  type GuardFinding,
  type GuardVerdict,
  type L1SignalReport,
  type ReusableAgentNodeContract,
  type RevisionGuardL1Report,
  type RevisionIntent,
  type SceneGraph,
  type SelectionAnchor,
  type TagChineseFn,
  type ThinkingControl,
  collectRelevantDecisions,
  REVIEW_ATTRIBUTION_VALUES,
  AUTHENTICITY_FLAG_VALUES,
  FINDING_BASIS_VALUES,
  isAuthenticityFindingLocator,
} from '@closure/shared-contracts';
import type {
  GenerateFallbackEntry,
  RevisionScope,
  StoryDecision,
} from '@closure/shared-contracts';
import {
  createLlmNode,
  isAbortError,
  MAX_ATTEMPTS,
  type GenerateFn,
  type LlmNodeDeps,
} from './llm-node';
import { collectChapterSceneIds, filterPromiseRegistryForChapter } from './brief-compiler-node';
import {
  buildAntiCollapseAuditContext,
  buildPostWriteSymmetryContext,
  buildVisualCanonAuditContext,
  clampSycophancySeverity,
  filterPlaybookOutputForContentMode,
  preparePlaybookQueryForContentMode,
  resolveChapterAllowAdult,
} from './multi-review-node';
import {
  buildVisualEvidenceInlineImages,
  formatCanonicalVisualEvidenceTextBlock,
  normalizeCanonicalVisualEvidence,
  resolveModelSupportsVision,
} from './visual-canon-evidence';
import { extractJson } from './extract-json';
import { artifactAsRecord, resolveEpisodeId, scalarOf } from './nodeArtifactHelpers';
import { loadAgentPrompt } from '../prompt/agentPrompt';
import { renderTemplate } from '../prompt/template';
import { formatCompactPromptKv, serializePromptVar } from '../utils/compactPromptKv';
import { isPosTaggerAvailable } from '../audit/pos-tagger';
import { projectLintReportForL2 } from '../lint/lintL2Signal';
import { logger } from '../logger';
import { registry } from '../tool/registry';
import { assessChapterImportance, type ChapterImportanceAssessment } from '../tool/batch-signals';
import {
  currentChainConsultationContext,
  executeChainDeepResearch,
  executeChainPlotCouncil,
  readChapterConsultationMode,
} from '../tool/chain-consultation-tools';
import { currentNativeChapterOperation } from './native-chapter-operation';
import {
  extractChapterRuleOverrides,
  loadProjectWritingRulesSync,
  readProjectStyleMarkdownSync,
  type CompiledWriterChapterRules,
} from '../writing-rules';
import { compileSovereignWriterChapterRules } from '../runtime/storyContextCompiler';
import {
  buildStyleYieldAuditNotice,
  DRAFT_SIDE_NOTES_ARTIFACT_KEY,
  isPureProsePhase2Active,
  parsePureProsePhase2Output,
  readTavernSovereigntyFromArtifacts,
  resolveMutedClosureSlots,
  resolveRelaxedAuditDimensionsFromArtifacts,
  type TavernPureProseSideNote,
} from '../runtime/tavernSovereignty';
import type { SessionMessage } from '../types';
import type { GenerationDelta } from '../provider/ipc-provider';
import type { AgentNode, NodeResult, RunSnapshot } from '../contracts/run';

/** LLM 节点共享 deps（Reader-Audit 额外消费 tagChinese/compress/withRetrievalQuerySession）。 */
export interface AuditRerankIdentity {
  projectId: string;
  requestId: string;
  logicalQueryId: string;
  priority: 'foreground' | 'background';
  signal?: AbortSignal;
}

export type AuditRetrievalQuerySessionRunner = <T>(
  fn: () => Promise<T>,
  rerankIdentity?: AuditRerankIdentity,
) => Promise<T>;

let _auditRetrievalQuerySessionRunner: AuditRetrievalQuerySessionRunner | undefined;

export function setAuditRetrievalQuerySessionRunner(
  runner: AuditRetrievalQuerySessionRunner | undefined,
): void {
  _auditRetrievalQuerySessionRunner = runner;
}

export interface ChapterLlmNodeDeps extends LlmNodeDeps {
  generate: GenerateFn;
  /** Reader-Audit L1 中文 POS tagger（@node-rs/jieba，agent 注入）。缺 → POS-gram/CR:PoS skip（design §10 rollback）。 */
  tagChinese?: TagChineseFn;
  /** Reader-Audit L1 gzip 压缩函数（agent node:zlib 注入）。缺 → CR-words/CR:PoS skip。 */
  compress?: (input: string) => number;
  /** 可选检索查询会话包装（激活本地重排与单查询嵌入去重，通常绑定 shell withRetrievalQuerySession）。 */
  withRetrievalQuerySession?: AuditRetrievalQuerySessionRunner;
}

// ── helper：draft-writer storyPlan 精选（4.1 §3.1）──
export { resolveEpisodeId };

// draft-writer 节点

export const DRAFT_WRITER_CONTRACT: ReusableAgentNodeContract = {
  nodeId: 'draft-writer-agent',
  displayName: 'Draft Writer Node',
  inputSchemaName: 'chapterBriefSchema',
  outputSchemaName: 'draftOutputSchema',
  requiredArtifactKeys: ['chapter_brief', 'scene_graph', 'settings_context'],
  producedArtifactKeys: ['draft.initial', 'research_brief', 'cast_declaration'],
  sideEffects: ['call_model'],
};

/** draft-writer 输出 schema（支持整章 text 或段落级 passageText 改稿）。 */
const draftOutputSchema = z
  .object({
    title: z.string(),
    text: z.string(),
    wordCount: z.coerce.number().optional(),
    chapterId: z.string().optional(),
    passageText: z.string().optional(),
  })
  .refine((d) => (d.text ?? '').trim().length > 0 || (d.passageText ?? '').trim().length > 0, {
    message:
      'draft-writer 输出 text 与 passageText 均空——正文核心缺失（段落级改稿时 passageText 必填）',
  });

/** draft artifact shape（draft.initial；段落级改稿形态 text=改前整章 + passageText=改后段）。 */
export type DraftArtifact = z.infer<typeof draftOutputSchema> & {
  candidateTitles?: string[];
  sideNotes?: TavernPureProseSideNote[];
};

export function resolveWriterChapterRulesFromRun(
  run: RunSnapshot,
): CompiledWriterChapterRules | null {
  const episodeId = resolveEpisodeId(run.artifacts['chapter_brief_input']);
  const overrides = extractChapterRuleOverrides(run.artifacts, {
    projectPath: run.projectPath,
    episodeId,
  });
  const config = loadProjectWritingRulesSync(run.projectPath, run.artifacts);
  if (!config) {
    if (!overrides) return null;
    const capsuleLines: string[] = ['【单章胶囊规则覆写】'];
    if (overrides.povMode) capsuleLines.push(`- 本章视角模式：${overrides.povMode}`);
    if (overrides.cameraDistance) capsuleLines.push(`- 镜头视距：${overrides.cameraDistance}`);
    if (overrides.endingDiscipline)
      capsuleLines.push(`- 章末收束纪律：${overrides.endingDiscipline}`);
    if (overrides.distributionPolicy?.distributionMode) {
      capsuleLines.push(`- 分发轨道：${overrides.distributionPolicy.distributionMode}`);
    }
    if (overrides.ratingCeilingOverride) {
      capsuleLines.push(
        `- 尺度上限覆写：${overrides.ratingCeilingOverride.sex}/${overrides.ratingCeilingOverride.violence}`,
      );
    }
    if (overrides.customChapterNotes?.trim()) {
      capsuleLines.push(`【本章作者特别叮嘱】\n${overrides.customChapterNotes.trim()}`);
    }
    if (capsuleLines.length <= 1) return null;
    const block = capsuleLines.join('\n');
    const allowAdult = overrides.distributionPolicy?.distributionMode === 'internal_unlocked';
    return {
      distributionPolicy: {
        chapterKind: overrides.distributionPolicy?.chapterKind ?? 'mainline',
        distributionMode: overrides.distributionPolicy?.distributionMode ?? 'public_platform',
        canonMemoryPolicy: overrides.distributionPolicy?.canonMemoryPolicy ?? 'full_canon_merge',
        ...(overrides.distributionPolicy?.displayNumber
          ? { displayNumber: overrides.distributionPolicy.displayNumber }
          : {}),
        ...(overrides.distributionPolicy?.sourceMainlineChapterId
          ? { sourceMainlineChapterId: overrides.distributionPolicy.sourceMainlineChapterId }
          : {}),
      },
      allowAdult,
      stablePrefixRulesBlock: block,
      phase1SelfCheckBlock: '',
      buildPhase2DynamicSupplement: () => '',
      cameraResult: {
        effectiveConfig: {} as CompiledWriterChapterRules['cameraResult']['effectiveConfig'],
        stableRulesBlock: block,
        phase1SelfCheckBlock: '',
        arbitrations: [],
        activeForbiddenTerms: [],
      },
      adultIntimacyResult: {
        active: allowAdult,
        effectiveArousalGate: 'flexible_romance',
        engineRulesBlock: '',
        phase1KinematicsBlock: '',
      },
    };
  }

  let phaseId: string | undefined;
  let phaseTitle: string | undefined;
  let chapterOrdinal: number | undefined;
  let recentTitles: string[] = [];

  const rawEpisodes = run.artifacts['episode_outlines'];
  if (Array.isArray(rawEpisodes)) {
    const idx = episodeId
      ? rawEpisodes.findIndex(
          (ep) => ep && typeof ep === 'object' && (ep as Record<string, unknown>).id === episodeId,
        )
      : -1;
    if (idx >= 0) {
      chapterOrdinal = idx + 1;
      const matched = rawEpisodes[idx] as Record<string, unknown>;
      if (typeof matched.phase_ref === 'string') {
        phaseId = matched.phase_ref;
      }
      recentTitles = rawEpisodes
        .slice(Math.max(0, idx - config.chapterTitlePolicy.recentTitlesAntiCloneWindow), idx)
        .map((ep) =>
          ep && typeof ep === 'object' && typeof (ep as Record<string, unknown>).title === 'string'
            ? ((ep as Record<string, unknown>).title as string)
            : '',
        )
        .filter((t) => t.length > 0);
    }
  }

  if (recentTitles.length === 0 && Array.isArray(run.artifacts['recent_chapter_titles'])) {
    recentTitles = (run.artifacts['recent_chapter_titles'] as unknown[]).filter(
      (t): t is string => typeof t === 'string' && t.trim().length > 0,
    );
  }

  const briefRecord =
    run.artifacts['chapter_brief'] && typeof run.artifacts['chapter_brief'] === 'object'
      ? (run.artifacts['chapter_brief'] as Record<string, unknown>)
      : undefined;
  if (chapterOrdinal === undefined && briefRecord) {
    const rawNum = briefRecord.chapterNumber ?? briefRecord.index;
    if (typeof rawNum === 'number' && Number.isFinite(rawNum) && rawNum >= 1) {
      chapterOrdinal = Math.floor(rawNum);
    }
  }
  if (!phaseId && briefRecord && typeof briefRecord.phase_ref === 'string') {
    phaseId = briefRecord.phase_ref;
  }

  let genreTags: string[] = [];
  const rawOutline = run.artifacts['outline_v2'] ?? run.artifacts['outline'];
  if (rawOutline && typeof rawOutline === 'object') {
    const outlineRec = rawOutline as Record<string, unknown>;
    if (phaseId && Array.isArray(outlineRec.phases)) {
      const matchedPhase = outlineRec.phases.find(
        (p) => p && typeof p === 'object' && (p as Record<string, unknown>).id === phaseId,
      ) as Record<string, unknown> | undefined;
      if (matchedPhase && typeof matchedPhase.title === 'string') {
        phaseTitle = matchedPhase.title;
      }
    }
    if (Array.isArray(outlineRec.genre_tags)) {
      genreTags = outlineRec.genre_tags.filter((g): g is string => typeof g === 'string');
    }
  }
  if (genreTags.length === 0 && Array.isArray(run.artifacts['genre_tags'])) {
    genreTags = (run.artifacts['genre_tags'] as unknown[]).filter(
      (g): g is string => typeof g === 'string',
    );
  }

  const briefSource = run.artifacts['chapter_brief'] ?? run.artifacts['chapter_brief_input'];
  const chapterTaskSummaryText =
    briefSource !== undefined ? JSON.stringify(briefSource) : undefined;
  const manipulationModes = Array.isArray(briefRecord?.manipulationDirectives)
    ? (briefRecord.manipulationDirectives as Array<{ mode?: unknown }>)
        .map((d) => (typeof d?.mode === 'string' ? d.mode.trim() : ''))
        .filter((m) => m.length > 0)
    : undefined;

  const tavernSovereignty = readTavernSovereigntyFromArtifacts(run.artifacts);
  return compileSovereignWriterChapterRules(config, {
    chapterOrdinal,
    phaseId,
    phaseTitle,
    recentTitles,
    genreTags,
    chapterOverrides: overrides,
    chapterTaskSummaryText,
    ...(manipulationModes && manipulationModes.length > 0 ? { manipulationModes } : {}),
    ...(tavernSovereignty ? { tavernSovereignty } : {}),
  });
}

export function resolveWriterVisualEvidence(
  run: RunSnapshot,
  options?: { modelSupportsVision?: boolean },
): import('@closure/shared-contracts').CanonicalVisualEvidence | null {
  const raw = run.artifacts['canonical_visual_evidence'];
  if (raw === undefined) return null;
  const effectiveVision = resolveModelSupportsVision(run.artifacts, options?.modelSupportsVision);
  return normalizeCanonicalVisualEvidence(raw, { modelSupportsVision: effectiveVision });
}

export function resolveWriterVisualEvidenceInlineImages(
  run: RunSnapshot,
  options?: { modelSupportsVision?: boolean },
): import('../types').SessionInlineImage[] {
  const effectiveVision = resolveModelSupportsVision(run.artifacts, options?.modelSupportsVision);
  const evidence = resolveWriterVisualEvidence(run, { modelSupportsVision: effectiveVision });
  return buildVisualEvidenceInlineImages(evidence, { modelSupportsVision: effectiveVision });
}

function stripSuffixOrExact(
  value: unknown,
  rule: string | undefined,
  suffixBuilder: (r: string) => string,
): { changed: boolean; value: string | undefined } {
  if (typeof value !== 'string' || !rule) return { changed: false, value: undefined };
  const trimmed = value.trim();
  if (trimmed === rule) return { changed: true, value: undefined };
  const suffix = suffixBuilder(rule);
  if (trimmed.endsWith(suffix)) {
    const rest = trimmed.slice(0, -suffix.length).trim();
    return { changed: true, value: rest.length > 0 ? rest : undefined };
  }
  return { changed: false, value: trimmed };
}

function filterDoNotWriteForWriter(
  raw: unknown,
  effectiveCompiledRules: CompiledWriterChapterRules | null,
  mutedSlots: ReadonlySet<string>,
): { changed: boolean; value: string | undefined } {
  if (typeof raw !== 'string' || !raw.includes('禁用套话与自定义禁用词：')) {
    return { changed: false, value: typeof raw === 'string' ? raw : undefined };
  }
  const hasAuthStyle = effectiveCompiledRules !== null;
  const muteD6 = mutedSlots.has('camera.D6') || mutedSlots.has('anti_ai_slop');
  if (!muteD6 && !hasAuthStyle) return { changed: false, value: raw };
  const styleBlock = effectiveCompiledRules?.stablePrefixRulesBlock ?? '';
  const coveredTerms = new Set(effectiveCompiledRules?.cameraResult.activeForbiddenTerms ?? []);
  const parts = raw
    .split('；')
    .map((p) => p.trim())
    .filter((p) => p.length > 0)
    .flatMap((part) => {
      if (!part.startsWith('禁用套话与自定义禁用词：')) return [part];
      if (muteD6) return [];
      const remaining = part
        .slice('禁用套话与自定义禁用词：'.length)
        .split('、')
        .map((t) => t.trim())
        .filter((t) => t.length > 0 && !coveredTerms.has(t) && !styleBlock.includes(t));
      return remaining.length > 0 ? [`禁用套话与自定义禁用词：${remaining.join('、')}`] : [];
    });
  return { changed: true, value: parts.length > 0 ? parts.join('；') : undefined };
}

function dedupWritingMemoryForTask(args: {
  writingMemory: unknown;
  compiledBriefRules: Record<string, unknown> | undefined;
  effectiveCompiledRules: CompiledWriterChapterRules | null;
  mutedSlots: ReadonlySet<string>;
}): unknown {
  const { writingMemory, compiledBriefRules, effectiveCompiledRules, mutedSlots } = args;
  if (!writingMemory || typeof writingMemory !== 'object' || Array.isArray(writingMemory)) {
    return writingMemory;
  }
  const hasAuthStyle = effectiveCompiledRules !== null;
  if (!hasAuthStyle && mutedSlots.size === 0) return writingMemory;
  const wm = writingMemory as Record<string, unknown>;
  if (!wm.authorPlan || typeof wm.authorPlan !== 'object' || Array.isArray(wm.authorPlan)) {
    return writingMemory;
  }
  const ap = wm.authorPlan as Record<string, unknown>;
  const endingRule =
    typeof compiledBriefRules?.endingRule === 'string' ? compiledBriefRules.endingRule : undefined;
  const endingRes =
    hasAuthStyle || mutedSlots.has('camera.D3')
      ? stripSuffixOrExact(ap.ending, endingRule, (r) => `（收束纪律：${r}）`)
      : { changed: false, value: undefined };
  const constraints =
    ap.constraints && typeof ap.constraints === 'object' && !Array.isArray(ap.constraints)
      ? (ap.constraints as Record<string, unknown>)
      : undefined;
  const doNotWriteRes = constraints
    ? filterDoNotWriteForWriter(constraints.doNotWrite, effectiveCompiledRules, mutedSlots)
    : { changed: false, value: undefined };
  if (!endingRes.changed && !doNotWriteRes.changed) return writingMemory;
  const nextAp: Record<string, unknown> = { ...ap };
  if (endingRes.changed) {
    if (endingRes.value) nextAp.ending = endingRes.value;
    else delete nextAp.ending;
  }
  if (constraints && doNotWriteRes.changed) {
    const nextConstraints = { ...constraints };
    if (doNotWriteRes.value) nextConstraints.doNotWrite = doNotWriteRes.value;
    else delete nextConstraints.doNotWrite;
    nextAp.constraints = nextConstraints;
  }
  return { ...wm, authorPlan: nextAp };
}

function dedupWriterChapterBriefForTask(args: {
  briefRecord: Record<string, unknown> | undefined;
  compiledBriefRules: Record<string, unknown> | undefined;
  effectiveCompiledRules: CompiledWriterChapterRules | null;
  mutedSlots: ReadonlySet<string>;
  hasTopLevelSceneContract: boolean;
}): Record<string, unknown> | undefined {
  const { briefRecord, compiledBriefRules, effectiveCompiledRules, mutedSlots } = args;
  if (!briefRecord) return undefined;
  const hasAuthStyle = effectiveCompiledRules !== null;
  const next: Record<string, unknown> = { ...briefRecord };

  if (
    args.hasTopLevelSceneContract &&
    next.preloadedSections &&
    typeof next.preloadedSections === 'object'
  ) {
    const pre = { ...(next.preloadedSections as Record<string, unknown>) };
    if (
      typeof pre.episodeAnchors === 'string' &&
      pre.episodeAnchors.includes('## 《导演场次执行单》')
    ) {
      const idx = pre.episodeAnchors.indexOf('## 《导演场次执行单》');
      const tailMarkerIdx = pre.episodeAnchors.indexOf('【防剧透', idx);
      const before = pre.episodeAnchors.slice(0, idx).trimEnd();
      const after = tailMarkerIdx >= 0 ? pre.episodeAnchors.slice(tailMarkerIdx).trimStart() : '';
      const cleaned = [before, after].filter(Boolean).join('\n\n');
      if (cleaned) pre.episodeAnchors = cleaned;
      else delete pre.episodeAnchors;
      next.preloadedSections = pre;
    }
  }

  if (hasAuthStyle || mutedSlots.size > 0) {
    const povRule =
      typeof compiledBriefRules?.povRule === 'string' ? compiledBriefRules.povRule : undefined;
    const endingRule =
      typeof compiledBriefRules?.endingRule === 'string'
        ? compiledBriefRules.endingRule
        : undefined;
    const pacingRule =
      typeof compiledBriefRules?.pacingRule === 'string'
        ? compiledBriefRules.pacingRule
        : undefined;
    const toneRule =
      typeof compiledBriefRules?.toneRule === 'string' ? compiledBriefRules.toneRule : undefined;

    if (hasAuthStyle || mutedSlots.has('camera.D1')) {
      const res = stripSuffixOrExact(next.pov, povRule, (r) => `（规则约束：${r}）`);
      if (res.changed) {
        if (res.value) next.pov = res.value;
        else delete next.pov;
      }
    }
    if (hasAuthStyle || mutedSlots.has('camera.D3')) {
      const res = stripSuffixOrExact(next.ending, endingRule, (r) => `（收束纪律：${r}）`);
      if (res.changed) {
        if (res.value) next.ending = res.value;
        else delete next.ending;
      }
    }
    if (hasAuthStyle || (mutedSlots.has('camera.D3') && mutedSlots.has('camera.D4'))) {
      const res = stripSuffixOrExact(next.pacing, pacingRule, (r) => `（${r}）`);
      if (res.changed) {
        if (res.value) next.pacing = res.value;
        else delete next.pacing;
      }
    }
    if (hasAuthStyle) {
      const res = stripSuffixOrExact(next.tone, toneRule, (r) => `；${r}`);
      if (res.changed) {
        if (res.value) next.tone = res.value;
        else delete next.tone;
      }
    }
    const doNotWriteRes = filterDoNotWriteForWriter(
      next.doNotWrite,
      effectiveCompiledRules,
      mutedSlots,
    );
    if (doNotWriteRes.changed) {
      if (doNotWriteRes.value) next.doNotWrite = doNotWriteRes.value;
      else delete next.doNotWrite;
    }
  }
  return next;
}

/** draft-writer user 模板 vars 单源构造（供 writer-node 与降级直写节点共用）。 */
export function buildDraftWriterVars(
  run: RunSnapshot,
  options?: {
    skipCompiledRules?: boolean;
    authoritativeCompiledRules?: CompiledWriterChapterRules | null;
    includeDynamicSupplement?: boolean;
    modelSupportsVision?: boolean;
  },
): Record<string, string> {
  const inputs = chapterReviewContext(run.artifacts);
  const previousChapterTail =
    typeof run.artifacts['previous_chapter_tail'] === 'string' &&
    run.artifacts['previous_chapter_tail'].trim().length > 0
      ? run.artifacts['previous_chapter_tail']
      : undefined;
  const sanitizedBridgeFacts =
    Array.isArray(run.artifacts['sanitized_bridge_facts']) &&
    run.artifacts['sanitized_bridge_facts'].length > 0
      ? run.artifacts['sanitized_bridge_facts']
      : undefined;
  const rawStyleArtifact = scalarOf(run.artifacts['style_context']);
  const mutedSlots = resolveMutedClosureSlots(readTavernSovereigntyFromArtifacts(run.artifacts));
  const muteProseOrder = mutedSlots.has('prose_order');
  const diskStyleBody =
    !muteProseOrder && !rawStyleArtifact && run.projectPath
      ? readProjectStyleMarkdownSync(run.projectPath, 2000)
      : '';
  const baseStyleContext = muteProseOrder
    ? ''
    : rawStyleArtifact ||
      (diskStyleBody ? `【项目文风卡（settings/style.md）】\n${diskStyleBody}` : '');
  const compiledRules =
    options?.skipCompiledRules === true ? null : resolveWriterChapterRulesFromRun(run);
  const effectiveCompiledRules =
    options?.skipCompiledRules === true
      ? (options.authoritativeCompiledRules ?? null)
      : compiledRules;
  const hasAuthoritativeStyleRules = effectiveCompiledRules !== null;
  const dynamicSupplement =
    options?.includeDynamicSupplement === true && compiledRules
      ? compiledRules.buildPhase2DynamicSupplement()
      : '';
  const mergedStyleContext = [
    baseStyleContext,
    compiledRules?.stablePrefixRulesBlock ?? '',
    dynamicSupplement,
  ]
    .filter((part) => part.length > 0)
    .join('\n\n');

  const rawEpisodesArtifact = run.artifacts['episode_outlines'];
  const episodeListForPlan = Array.isArray(rawEpisodesArtifact)
    ? (rawEpisodesArtifact as import('@closure/shared-contracts').EpisodeOutline[])
    : rawEpisodesArtifact &&
        typeof rawEpisodesArtifact === 'object' &&
        Array.isArray((rawEpisodesArtifact as { episodes?: unknown }).episodes)
      ? (rawEpisodesArtifact as { episodes: import('@closure/shared-contracts').EpisodeOutline[] })
          .episodes
      : undefined;
  const compiledBriefRules = run.artifacts['compiled_brief_rules'];
  const compiledBriefRulesRecord = artifactAsRecord(run, 'compiled_brief_rules');
  const chapterBriefRecord = artifactAsRecord(run, 'chapter_brief');
  const prewriteDirectorResolution = scalarOf(run.artifacts['director_prewrite_resolution']);
  const includePrewriteFallback =
    chapterBriefRecord?.directorPrewriteResolution === undefined &&
    prewriteDirectorResolution.trim().length > 0;
  const standaloneWorldSim = run.artifacts['world_simulation_sheet'];
  const includeWorldSimFallback =
    chapterBriefRecord?.worldSimulationSheet === undefined && standaloneWorldSim !== undefined;
  const authorPlanForTask =
    chapterBriefRecord !== undefined &&
    inputs.authorPlan.brief &&
    typeof inputs.authorPlan.brief === 'object'
      ? (() => {
          // Omit duplicated chapter_brief body here; chapterTask already carries it at top level.
          const { brief: _omitBrief, ...restAuthorPlan } = inputs.authorPlan;
          void _omitBrief;
          return restAuthorPlan;
        })()
      : inputs.authorPlan;

  const briefInputRaw = artifactAsRecord(run, 'chapter_brief_input');
  const planInputsRaw = artifactAsRecord(run, 'chapter_plan_inputs');
  const primaryEpisodeId = resolveEpisodeId(run.artifacts['chapter_brief_input']);
  const explicitBriefEpisodeIds = Array.isArray(briefInputRaw?.episodeIds)
    ? (briefInputRaw.episodeIds as unknown[]).filter(
        (v): v is string => typeof v === 'string' && v.length > 0,
      )
    : [];
  const compiledPlanEpisodeIds = Array.isArray(planInputsRaw?.episodeIds)
    ? (planInputsRaw.episodeIds as unknown[]).filter(
        (v): v is string => typeof v === 'string' && v.length > 0,
      )
    : [];
  const mergedEpisodeIds = Array.from(
    new Set([
      ...explicitBriefEpisodeIds,
      ...compiledPlanEpisodeIds,
      ...(primaryEpisodeId ? [primaryEpisodeId] : []),
    ]),
  );
  const rawBindings =
    (Array.isArray(briefInputRaw?.sceneSpanBindings)
      ? briefInputRaw?.sceneSpanBindings
      : undefined) ??
    (Array.isArray(planInputsRaw?.sceneSpanBindings)
      ? planInputsRaw?.sceneSpanBindings
      : undefined);
  const sceneSpanBindings = rawBindings as ChapterSceneSpanBinding[] | undefined;
  const rawExplicitSceneIds = Array.isArray(briefInputRaw?.sceneIds)
    ? (briefInputRaw.sceneIds as unknown[]).filter(
        (v): v is string => typeof v === 'string' && v.trim().length > 0,
      )
    : [];
  const rawSpanFilter = briefInputRaw?.spanFilter;
  const spanFilterSceneIds = Array.isArray(rawSpanFilter)
    ? rawSpanFilter.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    : rawSpanFilter &&
        typeof rawSpanFilter === 'object' &&
        Array.isArray((rawSpanFilter as { sceneIds?: unknown[] }).sceneIds)
      ? (rawSpanFilter as { sceneIds: unknown[] }).sceneIds.filter(
          (v): v is string => typeof v === 'string' && v.trim().length > 0,
        )
      : [];
  const spanFilterRoles =
    rawSpanFilter &&
    typeof rawSpanFilter === 'object' &&
    !Array.isArray(rawSpanFilter) &&
    Array.isArray((rawSpanFilter as { spanRoles?: unknown[] }).spanRoles)
      ? (rawSpanFilter as { spanRoles: unknown[] }).spanRoles.filter(
          (v): v is 'start' | 'continue' | 'close' =>
            v === 'start' || v === 'continue' || v === 'close',
        )
      : [];
  const focusedSceneSet = new Set([...rawExplicitSceneIds, ...spanFilterSceneIds]);
  const focusedRoleSet = new Set(spanFilterRoles);
  const baseWriterScenePlan = selectWriterScenePlanForChapter(
    run.artifacts['scene_graph'] as SceneGraph | undefined,
    {
      episodeIds: mergedEpisodeIds,
      ...(episodeListForPlan ? { episodeContext: { episodes: episodeListForPlan } } : {}),
      ...(sceneSpanBindings ? { sceneSpanBindings } : {}),
    },
  );
  const writerScenePlan =
    focusedSceneSet.size > 0 || focusedRoleSet.size > 0
      ? baseWriterScenePlan.filter((digest) => {
          if (focusedSceneSet.size > 0 && !focusedSceneSet.has(digest.id)) return false;
          if (focusedRoleSet.size > 0 && (!digest.spanRole || !focusedRoleSet.has(digest.spanRole)))
            return false;
          return true;
        })
      : baseWriterScenePlan;

  const visualEvidence = resolveWriterVisualEvidence(run, {
    modelSupportsVision: options?.modelSupportsVision,
  });
  const visualReferenceBlock = formatCanonicalVisualEvidenceTextBlock(visualEvidence, 'writer');
  const bookConstitutionObj = run.artifacts['book_screenwriting_constitution'] as
    | { markdown?: unknown }
    | undefined;
  const bookScreenwritingConstitution =
    typeof bookConstitutionObj?.markdown === 'string' &&
    bookConstitutionObj.markdown.trim().length > 0
      ? bookConstitutionObj.markdown.trim()
      : undefined;
  const rawContractMd =
    typeof run.artifacts['scene_execution_contract_markdown'] === 'string' &&
    run.artifacts['scene_execution_contract_markdown'].trim().length > 0
      ? run.artifacts['scene_execution_contract_markdown'].trim()
      : undefined;
  const rawContractObj = artifactAsRecord(run, 'chapter_screenwriting_contract');
  const sceneExecutionContract =
    rawContractMd ??
    (rawContractObj
      ? formatSceneExecutionContractMarkdown(
          rawContractObj as unknown as ChapterSceneExecutionContract,
        ).trim() || undefined
      : undefined);
  const writerChapterBriefRecord = dedupWriterChapterBriefForTask({
    briefRecord: chapterBriefRecord,
    compiledBriefRules: compiledBriefRulesRecord,
    effectiveCompiledRules,
    mutedSlots,
    hasTopLevelSceneContract: Boolean(sceneExecutionContract),
  });
  const directorAntiClicheBlacklist =
    Array.isArray(run.artifacts['director_anti_cliche_blacklist']) &&
    run.artifacts['director_anti_cliche_blacklist'].length > 0
      ? run.artifacts['director_anti_cliche_blacklist']
      : undefined;
  const directorSceneVoiceSensoryLens =
    run.artifacts['director_scene_voice_sensory_lens'] &&
    typeof run.artifacts['director_scene_voice_sensory_lens'] === 'object'
      ? run.artifacts['director_scene_voice_sensory_lens']
      : undefined;

  return {
    // Delivery history grows while the same writer conversation continues. Its
    // diagnostic CompileReport belongs in review/route, never the stable prefix.
    chapterTask: formatCompactPromptKv({
      ...(writerChapterBriefRecord ?? {}),
      ...(includePrewriteFallback
        ? { directorPrewriteResolution: prewriteDirectorResolution }
        : {}),
      ...(includeWorldSimFallback ? { worldSimulationSheet: standaloneWorldSim } : {}),
      ...(bookScreenwritingConstitution ? { bookScreenwritingConstitution } : {}),
      ...(sceneExecutionContract ? { sceneExecutionContract } : {}),
      ...(directorAntiClicheBlacklist ? { directorAntiClicheBlacklist } : {}),
      ...(directorSceneVoiceSensoryLens
        ? { sceneVoiceAndSensoryLens: directorSceneVoiceSensoryLens }
        : {}),
      writingMemory: dedupWritingMemoryForTask({
        writingMemory: run.artifacts['writing_memory'],
        compiledBriefRules: compiledBriefRulesRecord,
        effectiveCompiledRules,
        mutedSlots,
      }),
      ...(!hasAuthoritativeStyleRules && !chapterBriefRecord && compiledBriefRules !== undefined
        ? { compiledBriefRules }
        : {}),
      ...(previousChapterTail !== undefined ? { previousChapterTail } : {}),
      ...(sanitizedBridgeFacts !== undefined ? { sanitizedBridgeFacts } : {}),
      inputContext: {
        authorPlan: authorPlanForTask,
        actualInputs: inputs.actualInputs,
        gaps: inputs.gaps,
      },
    }),
    storyPlan: formatCompactPromptKv(writerScenePlan),
    projectContext:
      scalarOf(run.artifacts['settings_context']) +
      (run.artifacts['writing_memory'] ? `\n\n${WRITING_MEMORY_INSTRUCTIONS}` : '') +
      (visualReferenceBlock ? `\n\n${visualReferenceBlock}` : ''),
    styleContext: mergedStyleContext,
    revisionFeedback: formatRevisionFeedback(run.artifacts['revision_feedback']),
    revisionIntent: formatRevisionIntent(run.artifacts['revision_intent']),
  };
}

/** draft-writer 输出解析（供单发与 writer-node 阶段二共用，失败抛错触发重试）。 */
function resolveFallbackDraftTitle(run: RunSnapshot): string {
  const brief = artifactAsRecord(run, 'chapter_brief');
  const briefInput = artifactAsRecord(run, 'chapter_brief_input');
  const direct =
    scalarOf(brief?.title) ||
    scalarOf(brief?.chapterTitle) ||
    scalarOf(briefInput?.title) ||
    scalarOf(briefInput?.chapterTitle);
  if (direct) return direct;
  const episodeId = resolveEpisodeId(run.artifacts['chapter_brief_input']);
  const episodes = run.artifacts['episode_outlines'];
  if (episodeId && Array.isArray(episodes)) {
    const matched = episodes.find(
      (ep) => ep && typeof ep === 'object' && (ep as Record<string, unknown>).id === episodeId,
    ) as Record<string, unknown> | undefined;
    const epTitle = scalarOf(matched?.title);
    if (epTitle) return epTitle;
  }
  return '';
}

export function parseDraftOutput(content: string, run: RunSnapshot): NodeResult {
  const intent = readRevisionIntent(run.artifacts['revision_intent']);
  if (
    isPureProsePhase2Active(readTavernSovereigntyFromArtifacts(run.artifacts)) &&
    !intent?.scope?.anchor
  ) {
    const pureParsed = parsePureProsePhase2Output(content);
    if (pureParsed.cleanProse.trim().length === 0)
      throw new Error('draft-writer 纯正文直出输出为空——未解析到有效章节正文');
    const title = pureParsed.title ?? resolveFallbackDraftTitle(run);
    const chapterId =
      pureParsed.chapterId ??
      (scalarOf(artifactAsRecord(run, 'chapter_brief_input')?.chapterId) ||
        scalarOf(artifactAsRecord(run, 'chapter_brief')?.chapterId) ||
        undefined);
    const wordCount = pureParsed.wordCount ?? recountDraftWordCount(pureParsed.cleanProse);
    if (pureParsed.sideNotes.length > 0)
      run.artifacts[DRAFT_SIDE_NOTES_ARTIFACT_KEY] = pureParsed.sideNotes;
    else delete run.artifacts[DRAFT_SIDE_NOTES_ARTIFACT_KEY];
    if (pureParsed.candidateTitles?.length)
      run.artifacts['draft.candidate_titles'] = pureParsed.candidateTitles;
    delete run.artifacts['draft.revised'];
    delete run.artifacts['revision_protected_quotes_plan'];
    return {
      stateKey: 'draft.initial',
      artifact: {
        title,
        text: pureParsed.cleanProse,
        wordCount,
        ...(chapterId ? { chapterId } : {}),
        ...(pureParsed.candidateTitles?.length
          ? { candidateTitles: pureParsed.candidateTitles }
          : {}),
        ...(pureParsed.sideNotes.length > 0 ? { sideNotes: pureParsed.sideNotes } : {}),
      },
    };
  }
  const rawJsonObj = JSON.parse(extractJson(content)) as Record<string, unknown>;
  const parsed = draftOutputSchema.parse(rawJsonObj);
  const candidateTitles = Array.isArray(rawJsonObj.candidateTitles)
    ? rawJsonObj.candidateTitles
        .filter((item): item is string => typeof item === 'string')
        .map((item) => item.trim())
        .filter((item) => item.length > 0)
    : [];
  if (candidateTitles.length > 0) run.artifacts['draft.candidate_titles'] = candidateTitles;
  if (parsed.passageText && intent?.scope?.anchor) {
    const previousDraft = artifactAsRecord(run, 'draft.initial');
    const previousText = scalarOf(previousDraft?.text);
    if (!previousText) {
      return {
        stateKey: 'draft.initial',
        artifact: {
          error: true,
          nodeId: 'draft-writer-agent',
          message: '段落级改稿但无 previousText（draft.initial.text 缺），无法保改前整章——请重试',
        },
      };
    }
    const prevCandidates = Array.isArray(previousDraft?.candidateTitles)
      ? (previousDraft.candidateTitles as string[])
      : [];
    const effectiveCandidates = candidateTitles.length > 0 ? candidateTitles : prevCandidates;
    delete run.artifacts['draft.revised'];
    delete run.artifacts['revision_protected_quotes_plan'];
    return {
      stateKey: 'draft.initial',
      artifact: {
        ...parsed,
        text: previousText,
        passageText: parsed.passageText,
        ...(effectiveCandidates.length > 0 ? { candidateTitles: effectiveCandidates } : {}),
      },
    };
  }
  delete run.artifacts['draft.revised'];
  delete run.artifacts['revision_protected_quotes_plan'];
  return {
    stateKey: 'draft.initial',
    artifact: { ...parsed, ...(candidateTitles.length > 0 ? { candidateTitles } : {}) },
  };
}

/**
 * W2（plan-review L2）：editedDraft 覆写后的 wordCount 机械重算——终稿卡编辑面只有正文全文，
 * LLM 自报 wordCount 对手改稿必 stale。非空白字符计数（CJK 习惯口径）。纯代码机械。
 */
export function recountDraftWordCount(text: string): number {
  return text.replace(/\s+/g, '').length;
}

/** 终稿 checkpoint 人手改正文后覆写 draft.initial 并清理过期的 cast_declaration 与挂起标记。 */
export function applyEditedDraft(
  artifacts: Record<string, unknown>,
  editedText: string,
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...artifacts };
  const draft = next['draft.initial'];
  if (draft && typeof draft === 'object' && !Array.isArray(draft)) {
    const { passageText: _stale, ...restDraft } = draft as Record<string, unknown>;
    void _stale;
    next['draft.initial'] = {
      ...restDraft,
      text: editedText,
      wordCount: recountDraftWordCount(editedText),
    };
  }
  delete next['cast_declaration'];
  const researchBrief = next['research_brief'];
  if (researchBrief && typeof researchBrief === 'object' && !Array.isArray(researchBrief)) {
    const { suspended: _s, ...restBrief } = researchBrief as Record<string, unknown>;
    void _s;
    next['research_brief'] = restBrief;
  }
  return next;
}

/** draft-writer 单发降级直写节点（工具不可用时的直写引擎）。 */
export function createDraftWriterNode(deps: ChapterLlmNodeDeps): AgentNode {
  return createLlmNode(
    {
      nodeId: 'draft-writer-agent',
      role: 'draft-writer-agent',
      contract: DRAFT_WRITER_CONTRACT,
      buildPrompt: (run: RunSnapshot) => {
        const vars = buildDraftWriterVars(run, {
          includeDynamicSupplement: true,
          modelSupportsVision: deps.modelSupportsVision,
        });
        if (
          isPureProsePhase2Active(readTavernSovereigntyFromArtifacts(run.artifacts)) &&
          !readRevisionIntent(run.artifacts['revision_intent'])?.scope?.anchor
        ) {
          vars.styleContext = [
            vars.styleContext,
            '【输出格式覆盖 · 纯正文直出协议】忽略下方 JSON 格式要求：直接输出本章完整中文正文，禁止包裹 JSON 对象或 Markdown 代码围栏；可选首行写 `# 章节标题` 后空一行开始正文。',
          ]
            .filter((part) => part.length > 0)
            .join('\n\n');
        }
        return vars;
      },
      buildUserImages: (run: RunSnapshot, nodeDeps) =>
        resolveWriterVisualEvidenceInlineImages(run, {
          modelSupportsVision: nodeDeps.modelSupportsVision,
        }),
      parseOutput: parseDraftOutput,
    },
    deps,
  );
}

/** 渲染 redo 改稿反馈指令块（空串时折叠）。 */
function formatRevisionFeedback(feedback: unknown): string {
  if (typeof feedback !== 'string' || feedback.trim().length === 0) return '';
  return `\n---\n【改稿反馈】用户审阅初稿后要求重写本章，请按以下反馈调整（其余指令不变）：\n${feedback.trim()}\n`;
}

/** 安全读取并校验 revision_intent artifact（畸形时降级返回 undefined，非布尔 structuralEdit 原地剥离）。 */
export function readRevisionIntent(raw: unknown): RevisionIntent | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const change = obj.change as Record<string, unknown> | undefined;
  if (!change || typeof change.summary !== 'string') return undefined;
  // change.details 可选；有则须数组（formatRevisionIntent .join）。
  if (change.details !== undefined && !Array.isArray(change.details)) return undefined;
  if (!Array.isArray(obj.lockedItems)) return undefined;
  const rationale = obj.rationale as Record<string, unknown> | undefined;
  if (!rationale || typeof rationale.note !== 'string') return undefined;
  const provenance = obj.provenance as Record<string, unknown> | undefined;
  if (!provenance || typeof provenance.rawUserInstruction !== 'string') return undefined;
  if (typeof provenance.compilerNote !== 'string') return undefined;
  // scope.anchor 可选（整章 intent 无 scope）；有则校验 quote。
  const scope = obj.scope as Record<string, unknown> | undefined;
  if (scope) {
    const anchor = scope.anchor as Record<string, unknown> | undefined;
    if (!anchor || typeof anchor.quote !== 'string') return undefined;
  }
  if (obj.structuralEdit !== undefined && typeof obj.structuralEdit !== 'boolean') {
    delete obj.structuralEdit;
  }
  return raw as RevisionIntent;
}

/** 将 RevisionIntent 渲染为段落级/整章改稿指令块（空或形态不符时返回空串）。 */
function formatRevisionIntent(raw: unknown): string {
  const intent = readRevisionIntent(raw);
  if (!intent) return '';
  if (intent.structuralEdit && !intent.scope?.anchor) return '';
  const hasScope = Boolean(intent.scope?.anchor);
  const lockLines = intent.lockedItems
    .map((item) => {
      const tag = item.authority === 'hard' ? '硬锁（用户原话）' : '软锁（AI 推断）';
      const ev = item.evidence ? `；依据：${item.evidence}` : '';
      return `  - [${tag}] ${item.field}${ev}`;
    })
    .join('\n');
  const scopeBlock = hasScope
    ? `\n【选区范围】只修改以下选中段落，其余正文一字不动：\n${intent.scope?.anchor.quote ?? ''}`
    : '\n【范围】整章范围（无选区）';
  const outputRule = hasScope
    ? '**只输出改后的该段落（passageText 字段），不要输出整章正文（text 字段留空串）。**'
    : '输出完整章节正文（text 字段）。';
  return `\n---\n【段落级改稿指令】${scopeBlock}
【改什么】${intent.change.summary}${
    intent.change.details && intent.change.details.length > 0
      ? `\n【细化】${intent.change.details.join('；')}`
      : ''
  }
【不改什么（锁定项，严禁越界改动）】
${lockLines || '  （无锁定项）'}
【用户原话（硬权威）】${intent.provenance.rawUserInstruction}
【AI 编译说明（软，标「LLM 理解非用户原话」）】${intent.provenance.compilerNote}
【触发原因】${intent.rationale.note}
【输出要求】${outputRule}
`;
}

const READER_AUDIT_CONTRACT: ReusableAgentNodeContract = {
  nodeId: 'multi-review-agent',
  displayName: 'Reader-Audit Node',
  inputSchemaName: 'reviewInput',
  outputSchemaName: 'reviewOutputSchema',
  requiredArtifactKeys: ['draft.initial', 'scene_graph', 'chapter_brief'],
  producedArtifactKeys: ['review.latest'],
  sideEffects: ['call_model'],
};

/** Reader-Audit 输出 schema（verdict/dimensions.name 开放字符串；findings 强制带非空 grounding）。 */
const reviewOutputSchema = z.object({
  verdict: z.string(),
  summary: z.string(),
  dimensions: z
    .array(
      z.object({
        name: z.string(),
        findings: z
          .array(
            z.object({
              subClass: z.string().optional(),
              // 非法 severity 值降级为 warn，避免单条坏值丢弃整份审稿报告。
              severity: z.enum(['block', 'warn', 'info']).catch('warn'),
              quote: z.string().min(1),
              location: z.string().min(1),
              explanation: z.string(),
              attribution: z.enum(REVIEW_ATTRIBUTION_VALUES).optional().catch(undefined),
              // 'lint' 标记机械引擎命中的真阳条目，其余为 LLM 自判条目。
              source: z.enum(['lint', 'agent']).optional().catch(undefined),
              flag: z.preprocess((raw) => {
                if (raw === undefined) return undefined;
                if (typeof raw === 'string') {
                  const trimmed = raw.trim();
                  if ((AUTHENTICITY_FLAG_VALUES as readonly string[]).includes(trimmed))
                    return trimmed;
                }
                return 'needs-verification';
              }, z.enum(AUTHENTICITY_FLAG_VALUES).optional()),
              basis: z.enum(FINDING_BASIS_VALUES).optional().catch(undefined),
            }),
          )
          .default([]),
      }),
    )
    .default([]),
  reasons: z.array(z.string()).default([]),
  consultationRequests: z
    .array(
      z.object({
        kind: z.enum(['deep_research', 'plot_council']),
        question: z.string().min(1),
        focus: z.string().optional(),
      }),
    )
    .max(4)
    .optional()
    .catch(undefined),
});

/** review artifact shape（review.latest；route 节点读 verdict + dimensions + reasons 路由）。 */
export type ReviewArtifact = z.infer<typeof reviewOutputSchema>;

/** trope-staleness 的 severity 机械钳制为 warn（保留 finding，不触发 escalate）。 */
function clampTropeStalenessSeverity(review: ReviewArtifact, nodeId: string): ReviewArtifact {
  let downgraded = false;
  for (const dim of review.dimensions) {
    for (const finding of dim.findings) {
      if (finding.subClass?.trim() !== 'trope-staleness') continue;
      if (finding.severity === 'block') downgraded = true;
      finding.severity = 'warn';
    }
  }
  if (downgraded) {
    logger.warn(
      { nodeId },
      'reader-audit: trope-staleness severity block → clamped to warn（yaml 恒 warn 契约机械钳，不触发 escalate）',
    );
  }
  return review;
}

/** authenticity 维 needs-verification 标记的 severity 机械钳制为 info（保留 finding 供查证）。 */
function clampAuthenticityFlagSeverity(review: ReviewArtifact, nodeId: string): ReviewArtifact {
  let downgraded = false;
  for (const dim of review.dimensions) {
    for (const finding of dim.findings) {
      if (finding.flag !== 'needs-verification') continue;
      if (!isAuthenticityFindingLocator(dim.name, finding.subClass)) continue;
      if (finding.severity !== 'info') downgraded = true;
      finding.severity = 'info';
    }
  }
  if (downgraded) {
    logger.warn(
      { nodeId },
      'reader-audit: authenticity needs-verification severity block/warn → clamped to info（需查证不进修订环/裁决面，呈现走查证清单段）',
    );
  }
  return review;
}

/**
 * Story 9.4：从 genreContract artifact 抽 genre_tags（trim 非空过滤）。
 * 数据源单源 = 既有 genreContract artifact（assembleChapterChainArtifacts safeParse 产——与
 * `{{genreContract}}` var 同源，零新增磁盘读）。坏形态（缺 / 非对象 / 非数组 / 非串元素）→ 空数组。
 */
function extractGenreTagsFromContract(genreContractArtifact: unknown): string[] {
  if (
    !genreContractArtifact ||
    typeof genreContractArtifact !== 'object' ||
    Array.isArray(genreContractArtifact)
  ) {
    return [];
  }
  const tags = (genreContractArtifact as { genre_tags?: unknown }).genre_tags;
  if (!Array.isArray(tags)) return [];
  const out: string[] = [];
  for (const t of tags) {
    if (typeof t !== 'string') continue;
    const trimmed = t.trim();
    if (trimmed.length > 0) out.push(trimmed);
  }
  return out;
}

const PLAYBOOK_FETCH_TAGS_CAP = 8;
const PLAYBOOK_FETCH_TIMEOUT_MS = 10_000;
const PLAYBOOK_REFS_MAX_CHARS = 12_000;

const REALIA_CHUNK_MAX_CHARS = 1_200;
const REALIA_CHUNK_STEP_CHARS = 1_000;
const REALIA_MAX_WINDOWS = 6;
const REALIA_FETCH_TIMEOUT_MS = 10_000;
const REALIA_REFS_MAX_CHARS = 12_000;
const REALIA_FETCH_K = 8;

/** 节点代码侧直调 query_craft 拉取 playbook 对照材料（带 10s 超时、12k 截断与优雅降级）。 */
export async function fetchPlaybookRefsForAudit(
  projectPath: string,
  genreTags: readonly string[],
  nodeId: string,
  options?: {
    allowAdult?: boolean;
    signal?: AbortSignal;
    nativeTurnReference?: import('../types').NativeTurnReference;
    sessionId?: string;
  },
): Promise<string> {
  const allowAdult = options?.allowAdult === true;
  const prepared = preparePlaybookQueryForContentMode(genreTags, {
    allowAdult,
    tagsCap: PLAYBOOK_FETCH_TAGS_CAP,
  });
  if (!prepared.shouldQuery) {
    return '';
  }
  const tool = registry.get('query_craft');
  if (!tool) {
    logger.warn(
      { nodeId },
      'reader-audit: query_craft not registered → playbookRefs degrade to empty (trope-staleness 无对照材料)',
    );
    return '';
  }
  const tags = prepared.searchTags;
  try {
    const controller = new AbortController();
    const onParentAbort = () => controller.abort(options?.signal?.reason);
    if (options?.signal) {
      if (options.signal.aborted) controller.abort(options.signal.reason);
      else options.signal.addEventListener('abort', onParentAbort, { once: true });
    }
    const timedOut = Symbol('query-craft-timeout');
    let resolveTimeout: ((v: typeof timedOut) => void) | undefined;
    const timer = setTimeout(() => {
      controller.abort();
      resolveTimeout?.(timedOut);
    }, PLAYBOOK_FETCH_TIMEOUT_MS);
    const timeoutPromise = new Promise<typeof timedOut>((resolve) => {
      resolveTimeout = resolve;
    });
    const raced = await Promise.race([
      tool.execute(
        { query: '', craft_type: 'playbook', tags, k: 2 },
        {
          projectPath,
          // 节点无 sessionId（chain node 不持 session 引用），传空串 placeholder（mirror
          // fetchExistingPromises；query_craft 是全局 KB 工具，handler 不读 session）。
          sessionId: options?.sessionId ?? '',
          abort: controller.signal,
          ...(options?.nativeTurnReference
            ? { nativeTurnReference: options.nativeTurnReference }
            : {}),
        },
      ),
      timeoutPromise,
    ]).finally(() => {
      clearTimeout(timer);
      options?.signal?.removeEventListener('abort', onParentAbort);
    });
    if (raced === timedOut) {
      logger.warn(
        { nodeId, projectPath, timeoutMs: PLAYBOOK_FETCH_TIMEOUT_MS },
        'reader-audit: query_craft 索引超时 → playbookRefs degrade to empty（悬挂 IPC 不卡死链节点）',
      );
      return '';
    }
    const result = raced as { output?: unknown; metadata?: unknown };
    const meta = result.metadata as { count?: unknown; error?: unknown } | undefined;
    if (meta && typeof meta.error === 'string') {
      // handler never-throws 契约：检索失败以 metadata.error 回传（output「检索失败: …」），非 throw。
      logger.warn(
        { nodeId, projectPath, err: meta.error },
        'reader-audit: query_craft handler failed → playbookRefs degrade to empty',
      );
      return '';
    }
    if (typeof meta?.count !== 'number' || meta.count <= 0) return ''; // 零命中 = 合法 miss，不 warn。
    if (typeof result.output !== 'string' || result.output.trim().length === 0) {
      logger.warn(
        { nodeId, projectPath },
        'reader-audit: query_craft output malformed (non-string/blank despite count>0) → playbookRefs degrade to empty',
      );
      return '';
    }
    // Wave 2D：输出侧 rating_scope: adult_only 物理门禁——全年龄普通章 100% 剥离成人向手册（全被剥离时返空串 = 0 条）。
    const filteredOutput = filterPlaybookOutputForContentMode({
      output: result.output,
      metadata: result.metadata,
      allowAdult,
    });
    if (!filteredOutput) return '';
    if (filteredOutput.length > PLAYBOOK_REFS_MAX_CHARS) {
      return `${filteredOutput.slice(0, PLAYBOOK_REFS_MAX_CHARS)}\n（对照材料超长已截断）`;
    }
    return filteredOutput;
  } catch (err) {
    logger.warn(
      { nodeId, projectPath, err: err instanceof Error ? err.message : String(err) },
      'reader-audit: query_craft threw → playbookRefs degrade to empty',
    );
    return '';
  }
}

/** 将长正文切为有界滑窗供真实性对照检索（控制总窗口上限）。 */
function buildRealiaSlidingWindows(draftText: string): string[] {
  if (draftText.trim().length === 0) return [];
  if (draftText.length <= REALIA_CHUNK_MAX_CHARS) return [draftText];
  const allSlices: string[] = [];
  for (let start = 0; start < draftText.length; start += REALIA_CHUNK_STEP_CHARS) {
    const slice = draftText.slice(start, start + REALIA_CHUNK_MAX_CHARS);
    if (slice.trim().length > 0) allSlices.push(slice);
    if (start + REALIA_CHUNK_MAX_CHARS >= draftText.length) break;
  }
  if (allSlices.length <= REALIA_MAX_WINDOWS) return allSlices;
  const sampled: string[] = [];
  const usedIdx = new Set<number>();
  for (let i = 0; i < REALIA_MAX_WINDOWS; i++) {
    const idx = Math.round((i * (allSlices.length - 1)) / (REALIA_MAX_WINDOWS - 1));
    if (!usedIdx.has(idx)) {
      usedIdx.add(idx);
      sampled.push(allSlices[idx]!);
    }
  }
  return sampled;
}

interface RealiaMergedEntry {
  key: string;
  score: number;
  text: string;
}

function mergeRealiaWindowResults(
  windowResults: Array<{ output: string; metadata?: Record<string, unknown> }>,
): string {
  const entries = new Map<string, RealiaMergedEntry>();
  for (const res of windowResults) {
    const hits = Array.isArray(res.metadata?.hits)
      ? (res.metadata!.hits as Array<Record<string, unknown>>)
      : undefined;
    if (hits && hits.length > 0) {
      const sections = res.output
        .split(/(?=^##\s)/m)
        .map((s) => s.trim())
        .filter((s) => s.startsWith('## '));
      for (let i = 0; i < hits.length; i++) {
        const hit = hits[i]!;
        const rawKey = hit.docId ?? hit.craftId ?? hit.id ?? hit.title ?? sections[i] ?? `hit-${i}`;
        const key = String(rawKey);
        const score = typeof hit.score === 'number' && Number.isFinite(hit.score) ? hit.score : 0;
        const text =
          sections[i] ??
          (typeof hit.snippet === 'string'
            ? hit.snippet
            : typeof hit.title === 'string'
              ? `## ${hit.title}`
              : res.output.trim());
        if (!text) continue;
        const prev = entries.get(key);
        if (!prev || score > prev.score) {
          entries.set(key, { key, score, text });
        }
      }
    } else {
      const sections = res.output
        .split(/(?=^##\s)/m)
        .map((s) => s.trim())
        .filter(Boolean);
      const blocks = sections.length > 0 ? sections : [res.output.trim()];
      for (const block of blocks) {
        if (!block) continue;
        const firstLine = block.split('\n')[0]?.trim() || block.slice(0, 80);
        if (!entries.has(firstLine)) {
          entries.set(firstLine, { key: firstLine, score: 0, text: block });
        }
      }
    }
  }
  if (entries.size === 0) return '';
  const merged = [...entries.values()]
    .sort((a, b) => b.score - a.score)
    .map((e) => e.text)
    .join('\n\n');
  if (merged.length > REALIA_REFS_MAX_CHARS) {
    return `${merged.slice(0, REALIA_REFS_MAX_CHARS)}\n（对照材料超长已截断）`;
  }
  return merged;
}

export async function fetchRealiaRefsForAudit(
  projectPath: string,
  draftText: string,
  nodeId: string,
  options?: {
    signal?: AbortSignal;
    nativeTurnReference?: import('../types').NativeTurnReference;
    sessionId?: string;
  },
): Promise<string> {
  const windows = buildRealiaSlidingWindows(draftText);
  if (windows.length === 0) return ''; // 空/纯空白正文 → 时机门短路（不查不 warn）
  const tool = registry.get('query_craft');
  if (!tool) {
    logger.warn(
      { nodeId },
      'reader-audit: query_craft not registered → realiaRefs degrade to empty（authenticity 无对照材料，按内知识判）',
    );
    return '';
  }
  try {
    const controller = new AbortController();
    const onParentAbort = () => controller.abort(options?.signal?.reason);
    if (options?.signal) {
      if (options.signal.aborted) controller.abort(options.signal.reason);
      else options.signal.addEventListener('abort', onParentAbort, { once: true });
    }
    const timedOut = Symbol('query-craft-timeout');
    let resolveTimeout: ((v: typeof timedOut) => void) | undefined;
    const timer = setTimeout(() => {
      controller.abort();
      resolveTimeout?.(timedOut);
    }, REALIA_FETCH_TIMEOUT_MS);
    const timeoutPromise = new Promise<typeof timedOut>((resolve) => {
      resolveTimeout = resolve;
    });
    const runQueries = Promise.allSettled(
      windows.map((query) =>
        tool.execute(
          // 不传 craft_type = 四类行全召回（拍板 2-⑥：kaogu 考据 + canon material_chunk 都要能召回）。
          { query, k: REALIA_FETCH_K },
          {
            projectPath,
            // 节点无 sessionId（mirror fetchPlaybookRefsForAudit；query_craft 是全局 KB 工具）。
            sessionId: options?.sessionId ?? '',
            abort: controller.signal,
            ...(options?.nativeTurnReference
              ? { nativeTurnReference: options.nativeTurnReference }
              : {}),
          },
        ),
      ),
    );
    const raced = await Promise.race([runQueries, timeoutPromise]).finally(() => {
      clearTimeout(timer);
      options?.signal?.removeEventListener('abort', onParentAbort);
    });
    if (raced === timedOut) {
      logger.warn(
        { nodeId, projectPath, timeoutMs: REALIA_FETCH_TIMEOUT_MS },
        'reader-audit: query_craft 索引超时 → realiaRefs degrade to empty（悬挂 IPC 不卡死链节点）',
      );
      return '';
    }
    const validResults: Array<{ output: string; metadata?: Record<string, unknown> }> = [];
    for (const raw of raced.flatMap((entry) =>
      entry.status === 'fulfilled' ? [entry.value] : [],
    )) {
      const result = raw as { output?: unknown; metadata?: unknown };
      const meta = result.metadata as
        | { count?: unknown; error?: unknown; hits?: unknown }
        | undefined;
      if (meta && typeof meta.error === 'string') {
        logger.warn(
          { nodeId, projectPath, err: meta.error },
          'reader-audit: query_craft handler failed for window → skipping errored window',
        );
        continue;
      }
      if (typeof meta?.count !== 'number' || meta.count <= 0) continue; // 零命中 = 合法 miss，不 warn。
      if (typeof result.output !== 'string' || result.output.trim().length === 0) {
        logger.warn(
          { nodeId, projectPath },
          'reader-audit: query_craft output malformed (non-string/blank despite count>0) → realiaRefs degrade to empty',
        );
        continue;
      }
      validResults.push({ output: result.output, metadata: meta as Record<string, unknown> });
    }
    return mergeRealiaWindowResults(validResults);
  } catch (err) {
    logger.warn(
      { nodeId, projectPath, err: err instanceof Error ? err.message : String(err) },
      'reader-audit: query_craft threw → realiaRefs degrade to empty',
    );
    return '';
  }
}

/** Reader-Audit 复合节点：L1 确定性文体计量 -> L2 LLM 审稿 -> review.latest（重试失败降级 escalate）。 */
export function createReaderAuditNode(deps: ChapterLlmNodeDeps): AgentNode {
  const { generate, modelRef, thinking, signal, compress, fallbacks, taskType, onDelta } = deps;
  const nodeId = 'multi-review-agent';
  const tagChinese = isPosTaggerAvailable() ? deps.tagChinese : undefined;
  const sessionRunner = deps.withRetrievalQuerySession ?? _auditRetrievalQuerySessionRunner;

  return {
    contract: READER_AUDIT_CONTRACT,
    async run(input): Promise<NodeResult> {
      const { run } = input;

      const draft = artifactAsRecord(run, 'draft.initial');
      const draftText = scalarOf(draft?.text);
      const sceneGraph = run.artifacts['scene_graph'] as SceneGraph | undefined;
      const episodeId = resolveEpisodeId(run.artifacts['chapter_brief_input']);
      let l1: L1SignalReport;
      try {
        l1 = computeL1SignalReport({
          draftText,
          sceneGraph,
          episodeId,
          deps: { tagChinese, compress },
        });
      } catch (err) {
        logger.warn(
          { nodeId, err: err instanceof Error ? err.message : String(err) },
          'createReaderAuditNode.run: L1 compute threw → degrade to empty report, continue to L2',
        );
        l1 = { signals: [], hotspots: [] };
      }

      // ── L2：render prompt + generate + parse（复用 loadAgentPrompt + renderTemplate + extractJson）──
      const { system, userTemplate } = await loadAgentPrompt(nodeId);
      const briefInputForAudit = artifactAsRecord(run, 'chapter_brief_input');
      const planInputsForAudit = artifactAsRecord(run, 'chapter_plan_inputs');
      const mountedEpIdsForAudit = Array.from(
        new Set([
          ...(Array.isArray(briefInputForAudit?.episodeIds)
            ? (briefInputForAudit.episodeIds as unknown[]).filter(
                (v): v is string => typeof v === 'string' && v.length > 0,
              )
            : []),
          ...(Array.isArray(planInputsForAudit?.episodeIds)
            ? (planInputsForAudit.episodeIds as unknown[]).filter(
                (v): v is string => typeof v === 'string' && v.length > 0,
              )
            : []),
          ...(episodeId ? [episodeId] : []),
        ]),
      );
      const rawEpOutlinesForPlan = run.artifacts['episode_outlines'];
      const epListForPlan = Array.isArray(rawEpOutlinesForPlan)
        ? (rawEpOutlinesForPlan as import('@closure/shared-contracts').EpisodeOutline[])
        : rawEpOutlinesForPlan &&
            typeof rawEpOutlinesForPlan === 'object' &&
            Array.isArray((rawEpOutlinesForPlan as { episodes?: unknown }).episodes)
          ? (
              rawEpOutlinesForPlan as {
                episodes: import('@closure/shared-contracts').EpisodeOutline[];
              }
            ).episodes
          : undefined;
      const chapterScenes = selectWriterScenePlanForChapter(sceneGraph, {
        episodeIds: mountedEpIdsForAudit,
        ...(epListForPlan ? { episodeContext: { episodes: epListForPlan } } : {}),
      });
      const storyPlan = formatCompactPromptKv(chapterScenes);
      const briefIntent = formatCompactPromptKv(
        run.artifacts['chapter_brief'] ?? ({} as ChapterBrief),
      );
      const worldStateContext = serializePromptVar(run.artifacts['world_state_snapshot']);
      const rawEpisodeOutlines = run.artifacts['episode_outlines'];
      const auditEpisodeOutlines = Array.isArray(rawEpisodeOutlines)
        ? (rawEpisodeOutlines as import('@closure/shared-contracts').EpisodeOutline[])
        : rawEpisodeOutlines &&
            typeof rawEpisodeOutlines === 'object' &&
            Array.isArray((rawEpisodeOutlines as { episodes?: unknown }).episodes)
          ? (
              rawEpisodeOutlines as {
                episodes: import('@closure/shared-contracts').EpisodeOutline[];
              }
            ).episodes
          : undefined;
      const chapterSceneIdsForAudit = collectChapterSceneIds(
        sceneGraph,
        episodeId,
        auditEpisodeOutlines,
      );
      const promiseLedgerSubset = filterPromiseRegistryForChapter(
        run.artifacts['promise_registry'],
        episodeId,
        chapterSceneIdsForAudit,
      );
      const promiseLedger = formatCompactPromptKv({
        origin: 'author-plan-reference',
        legacy: promiseLedgerSubset,
        actual: chapterReviewContext(run.artifacts).actualInputs.promise,
      });
      const cognitionContext = serializePromptVar(run.artifacts['cognition_snapshot']);
      const presenceContext = serializePromptVar(run.artifacts['presence_signal']);
      const emotionCurve = serializePromptVar(run.artifacts['emotion_curve']);
      let pacingBreathSignal;
      try {
        pacingBreathSignal = computePacingBreathHotspot(chapterScenes);
      } catch (err) {
        logger.warn(
          { nodeId, err: err instanceof Error ? err.message : String(err) },
          'createReaderAuditNode.run: computePacingBreathHotspot threw → degrade to empty signal, continue to L2',
        );
        pacingBreathSignal = {
          breached: false,
          maxConsecutiveIntense: 0,
          threshold: BREATH_THRESHOLD,
          intenseRuns: [],
          note: 'compute-failed',
        };
      }
      const pacingBreath = formatCompactPromptKv(pacingBreathSignal);
      const genreContract = serializePromptVar(run.artifacts['genreContract']);
      const genreTagsForPlaybook = extractGenreTagsFromContract(run.artifacts['genreContract']);
      const allowAdultForPlaybook = resolveChapterAllowAdult(
        run.artifacts,
        episodeId,
        run.projectPath,
      );
      const chapterSceneIdSet = new Set(chapterScenes.map((s) => s.id));
      const rawChapterSceneNodes = Array.isArray(sceneGraph?.nodes)
        ? sceneGraph.nodes.filter(
            (n) => n && typeof n.id === 'string' && chapterSceneIdSet.has(n.id),
          )
        : [];
      const auditNativeOp = currentNativeChapterOperation();
      const auditNativeRef = auditNativeOp?.operation;
      const metaRecord = artifactAsRecord(run, 'project_meta');
      const auditProjectId =
        (typeof metaRecord?.projectId === 'string' && metaRecord.projectId.trim()) ||
        (typeof run.projectPath === 'string' ? run.projectPath : '');
      const auditRerankIdentity: AuditRerankIdentity | undefined = auditProjectId
        ? {
            projectId: auditProjectId,
            requestId: auditNativeRef?.originalRequestId ?? `reader-audit:${run.runId}`,
            logicalQueryId: `reader-audit:${run.runId}:${episodeId || 'chapter'}`,
            priority: 'background',
            ...(signal ? { signal } : {}),
          }
        : undefined;
      const auditFetchOptions = {
        ...(signal ? { signal } : {}),
        ...(auditNativeRef
          ? { nativeTurnReference: auditNativeRef, sessionId: auditNativeRef.sessionId }
          : {}),
      };
      const runCraftRefsWithSession = () =>
        Promise.all([
          genreTagsForPlaybook.length > 0
            ? fetchPlaybookRefsForAudit(run.projectPath, genreTagsForPlaybook, nodeId, {
                allowAdult: allowAdultForPlaybook,
                ...auditFetchOptions,
              })
            : Promise.resolve(''),
          // 分段滑窗全篇考据：<=1200 字单次；>1200 字步长 1000 最多采样 6 段（头中尾）并行查 query_craft 后去重合并。
          fetchRealiaRefsForAudit(run.projectPath, draftText, nodeId, auditFetchOptions),
        ]);
      const [[playbookRefs, realiaRefs], symmetryCtx] = await Promise.all([
        sessionRunner
          ? sessionRunner(runCraftRefsWithSession, auditRerankIdentity)
          : runCraftRefsWithSession(),
        buildPostWriteSymmetryContext({
          projectPath: run.projectPath,
          artifacts: run.artifacts,
          episodeId,
          episodeScenes: rawChapterSceneNodes,
          draftText,
          signal,
        }),
      ]);
      const allDecisions = run.artifacts['story_decisions'] as StoryDecision[] | undefined;
      const relevantDecided = collectRelevantDecisions(allDecisions, {
        status: 'decided',
        ...(episodeId ? { episodeId } : {}),
        newestFirst: true,
      });
      const DECIDED_CAP = 10;
      const cappedDecided = relevantDecided.slice(0, DECIDED_CAP);
      const decidedDecisions = formatCompactPromptKv({
        decisions: cappedDecided,
        truncated: relevantDecided.length > DECIDED_CAP,
        total: relevantDecided.length,
      });
      const researchBrief = serializePromptVar(
        artifactAsRecord(run, 'research_brief')?.brief as object | undefined,
      );
      const lintReport = serializePromptVar(projectLintReportForL2(run.artifacts['lint_report']));
      const l1Hotspots = formatCompactPromptKv({
        signals: l1.signals,
        hotspots: l1.hotspots,
        storyTimeContext: l1.storyTimeContext,
      });
      const visualAudit = buildVisualCanonAuditContext(run.artifacts, {
        modelSupportsVision: deps.modelSupportsVision,
      });
      const styleYieldNotice = buildStyleYieldAuditNotice(
        resolveRelaxedAuditDimensionsFromArtifacts(run.artifacts),
      );
      const userPrompt =
        renderTemplate(userTemplate, {
          draftText,
          l1Hotspots,
          storyPlan,
          briefIntent,
          worldStateContext,
          promiseLedger,
          cognitionContext,
          presenceContext,
          emotionCurve,
          pacingBreath,
          pacingTarget: symmetryCtx.pacingTarget,
          atlasContext: symmetryCtx.atlasContext,
          genreContract,
          playbookRefs,
          realiaRefs,
          decidedDecisions,
          researchBrief,
          lintReport,
        }) +
        `\n\n【本次计划、实际输入及来源缺口】\n${formatCompactPromptKv(chapterReviewContext(run.artifacts))}` +
        writingMemoryText(run.artifacts['writing_memory']) +
        buildAntiCollapseAuditContext(run.artifacts, episodeId, run.projectPath) +
        (styleYieldNotice ? `\n\n${styleYieldNotice}` : '') +
        (visualAudit.textBlock ? `\n\n${visualAudit.textBlock}` : '');
      const messages: SessionMessage[] = [
        {
          id: randomUUID(),
          role: 'user',
          content: userPrompt,
          ...(visualAudit.inlineImages.length > 0
            ? { inlineImages: visualAudit.inlineImages }
            : {}),
          createdAt: Date.now(),
        },
      ];
      const abortSignal = signal ?? new AbortController().signal;

      let lastErr: unknown = null;
      for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
        try {
          const attemptMessageId = randomUUID();
          const result = await generate(messages, system, [], abortSignal, {
            nativeJsonCompletion: { version: 1, source: 'reader-audit-json-repair' },
            modelRef,
            thinking,
            taskType,
            ...(fallbacks?.length ? { fallbacks } : {}),
            ...(onDelta
              ? {
                  onDelta: (d: GenerationDelta) => {
                    if (d.type === 'tool') return;
                    onDelta({ messageId: attemptMessageId, channel: d.type, delta: d.delta });
                  },
                }
              : {}),
          });
          const parsed = reviewOutputSchema.parse(JSON.parse(extractJson(result.content)));
          const clampReview = (review: ReviewArtifact): ReviewArtifact =>
            clampAuthenticityFlagSeverity(
              clampSycophancySeverity(clampTropeStalenessSeverity(review, nodeId), nodeId),
              nodeId,
            );
          const initialArtifact = clampReview(parsed);

          // Wave 6 Block 6B Part 2（方案 C · 激活点 3 & 4）：外层组合节点写后自动触发 + 审稿主动会诊 + 修订争议环仲裁
          // （严禁给内层 multi-review-agent oneShot 挂工具循环——保持 tools=[] 契约完整。）
          const activeConsultCtx = currentChainConsultationContext();
          if (activeConsultCtx && activeConsultCtx.consultDepth === 0) {
            const rawImportance = run.artifacts['chapter_importance'] as
              | ChapterImportanceAssessment
              | undefined;
            const importance: ChapterImportanceAssessment =
              rawImportance && typeof rawImportance.autoTriggered === 'boolean'
                ? rawImportance
                : assessChapterImportance({
                    episodeId: episodeId ?? '',
                    episodeOutlines: auditEpisodeOutlines,
                    sceneGraph,
                    promiseRegistry: run.artifacts['promise_registry'] as
                      | import('@closure/shared-contracts').PromiseRegistry
                      | undefined,
                    infoReleaseMap: run.artifacts['info_release_map'] as
                      | import('@closure/shared-contracts').InfoReleaseMap
                      | undefined,
                    consultationMode: run.projectPath
                      ? await readChapterConsultationMode(run.projectPath, undefined, episodeId)
                      : 'auto',
                  });
            const requested = parsed.consultationRequests ?? [];
            const hasDisputedBlock =
              (run.revisionCount ?? 0) >= 1 &&
              parsed.dimensions.some((d) => d.findings.some((f) => f.severity === 'block'));
            const shouldAutoPostWriteConsult = importance.autoTriggered || hasDisputedBlock;

            if (shouldAutoPostWriteConsult || requested.length > 0) {
              const consultationDossiers: string[] = [];
              const draftExcerpt = draftText.slice(0, 5000);
              const preliminaryFindingsSummary = parsed.dimensions
                .flatMap((d) =>
                  d.findings.map(
                    (f) => `[${d.name}/${f.severity}] ${f.quote.slice(0, 80)} → ${f.explanation}`,
                  ),
                )
                .slice(0, 12)
                .join('\n');

              let ranResearch = false;
              let ranCouncil = false;

              for (const req of requested) {
                if (req.kind === 'deep_research') {
                  ranResearch = true;
                  const r = await executeChainDeepResearch(
                    {
                      question: req.question,
                      context: `写后审稿复核（episode=${episodeId}，焦点=${req.focus ?? 'general'}）`,
                      knownFacts: preliminaryFindingsSummary || undefined,
                    },
                    activeConsultCtx,
                    abortSignal,
                  );
                  if (r.ok && r.memo) {
                    consultationDossiers.push(
                      `### 链内研究员复核（针对：${req.question}）\n${r.memo}`,
                    );
                  } else if (r.budgetExhausted) {
                    consultationDossiers.push(`### 链内研究配额已尽（降级跳过：${req.question}）`);
                  }
                } else if (req.kind === 'plot_council') {
                  ranCouncil = true;
                  const c = await executeChainPlotCouncil(
                    {
                      topic: req.question,
                      draftExcerpt: `${draftExcerpt}\n\n【初审发现摘要】\n${preliminaryFindingsSummary}`,
                      instruction: `审稿方对「${req.question}」拿不准，请三视角评估是刻意伏笔/张力留白还是真穿帮/OOC/不公平线索。`,
                    },
                    activeConsultCtx,
                    abortSignal,
                  );
                  if (c.ok && c.resolution) {
                    consultationDossiers.push(
                      `### 剧情议会联合会诊（针对：${req.question}）\n${c.resolution}`,
                    );
                  } else if (c.budgetExhausted) {
                    consultationDossiers.push(`### 剧情议会配额已尽（降级跳过：${req.question}）`);
                  }
                }
              }

              if (shouldAutoPostWriteConsult && !ranResearch) {
                const triggerLabel = hasDisputedBlock
                  ? `第 ${run.revisionCount ?? 0} 轮修订争议 block 环`
                  : `高难/重要章（${importance.level}：${importance.reasons.join('、')}）`;
                const r = await executeChainDeepResearch(
                  {
                    question: `写后终审证据核查（${triggerLabel}）：对照前文与既有设定核验初审怀疑的连续性/伏笔/角色动机争议，区分「刻意伏笔/视角差」与「真正吃书穿帮」。`,
                    knownFacts: preliminaryFindingsSummary || undefined,
                    focus: 'continuity',
                  },
                  activeConsultCtx,
                  abortSignal,
                );
                if (r.ok && r.memo) {
                  consultationDossiers.push(
                    `### 写后自动深度取证备忘（${triggerLabel}）\n${r.memo}`,
                  );
                }
              }

              if (shouldAutoPostWriteConsult && !ranCouncil) {
                const triggerLabel = hasDisputedBlock
                  ? `第 ${run.revisionCount ?? 0} 轮修订争议 block 环`
                  : `高难/重要章（${importance.level}）`;
                const c = await executeChainPlotCouncil(
                  {
                    topic: `写后终审联合仲裁会诊（${triggerLabel}）：本章初审结论=${parsed.verdict}`,
                    draftExcerpt: `${draftExcerpt}\n\n【初审总结与关键争议】\n${parsed.summary}\n${preliminaryFindingsSummary}`,
                    instruction:
                      '重点仲裁：① 初审标记的疑问是刻意伏笔/合理压迫感还是真破坏读者契约；② 人物心理与潜台词是否真正立住；③ 如需修订该优先保什么、改什么。',
                  },
                  activeConsultCtx,
                  abortSignal,
                );
                if (c.ok && c.resolution) {
                  consultationDossiers.push(
                    `### 写后自动剧情议会仲裁决议（${triggerLabel}）\n${c.resolution}`,
                  );
                }
              }

              const hasSubstantiveEvidence = consultationDossiers.some(
                (entry) => !entry.includes('配额已尽（降级跳过'),
              );
              if (hasSubstantiveEvidence) {
                const arbitrationMessages: SessionMessage[] = [
                  ...messages,
                  {
                    id: randomUUID(),
                    role: 'assistant',
                    content: result.content,
                    createdAt: Date.now(),
                  },
                  {
                    id: randomUUID(),
                    role: 'user',
                    content: [
                      '【外层链内联合会诊与取证已返回 — 请完成终审二次综合仲裁】',
                      ...consultationDossiers,
                      '',
                      '请结合以上链内取证与三视角议会仲裁意见重新裁决：保留真实硬错误与实质违约，撤回误报为「刻意伏笔/合理戏剧张力/有效人物潜台词」的伪 block，并在 summary/reasons 中说明仲裁依据。',
                      '请只输出符合审核契约的最终纯 JSON 对象（无需再填 consultationRequests），不要带 markdown 围栏或额外解释。',
                    ].join('\n\n'),
                    createdAt: Date.now(),
                  },
                ];

                let arbitratedArtifact: ReviewArtifact | undefined;
                for (let arbAttempt = 1; arbAttempt <= MAX_ATTEMPTS; arbAttempt += 1) {
                  try {
                    const arbMessageId = randomUUID();
                    const arbResult = await generate(arbitrationMessages, system, [], abortSignal, {
                      nativeJsonCompletion: { version: 1, source: 'reader-audit-json-repair' },
                      modelRef,
                      thinking,
                      taskType,
                      ...(auditNativeOp
                        ? {
                            invocation: {
                              key: `node:${nodeId}:${nodeId}:revision:${run.revisionCount ?? 0}:arbitration`,
                              attempt: arbAttempt,
                            },
                          }
                        : {}),
                      ...(fallbacks?.length ? { fallbacks } : {}),
                      ...(onDelta
                        ? {
                            onDelta: (d: GenerationDelta) => {
                              if (d.type === 'tool') return;
                              onDelta({ messageId: arbMessageId, channel: d.type, delta: d.delta });
                            },
                          }
                        : {}),
                    });
                    const arbParsed = reviewOutputSchema.parse(
                      JSON.parse(extractJson(arbResult.content)),
                    );
                    arbitratedArtifact = clampReview(arbParsed);
                    break;
                  } catch (arbErr) {
                    if (isAbortError(arbErr)) throw arbErr;
                    logger.warn(
                      {
                        nodeId,
                        arbAttempt,
                        err: arbErr instanceof Error ? arbErr.message : String(arbErr),
                      },
                      'createReaderAuditNode.run: secondary arbitration attempt failed',
                    );
                    if (arbAttempt < MAX_ATTEMPTS) {
                      const errMsg = arbErr instanceof Error ? arbErr.message : String(arbErr);
                      arbitrationMessages.push({
                        id: randomUUID(),
                        role: 'user',
                        content: `你上次的终审二次仲裁输出无法解析为有效 JSON（错误：${errMsg}）。请只输出符合契约的纯 JSON 对象。`,
                        createdAt: Date.now(),
                      });
                    }
                  }
                }
                if (arbitratedArtifact) {
                  return {
                    stateKey: 'review.latest',
                    artifact: arbitratedArtifact,
                  };
                }
              }
            }
          }

          return {
            stateKey: 'review.latest',
            artifact: initialArtifact,
          };
        } catch (err) {
          if (isAbortError(err)) throw err; // 取消语义：传播，不吞成 fallback artifact
          lastErr = err;
          logger.warn(
            { nodeId, attempt, err: err instanceof Error ? err.message : String(err) },
            'createReaderAuditNode.run: attempt failed',
          );
          // 重试时把 parse/校验错误回灌成 user 消息（mirror createLlmNode 畸形 JSON 修复语义）。
          if (attempt < MAX_ATTEMPTS) {
            const errMsg = err instanceof Error ? err.message : String(err);
            messages.push({
              id: randomUUID(),
              role: 'user',
              content: `你上次的输出无法解析为有效 JSON（错误：${errMsg}）。请只输出符合契约的纯 JSON 对象，不要包含任何解释文字、markdown 代码围栏或多余内容。`,
              createdAt: Date.now(),
            });
          }
        }
      }

      const message =
        lastErr instanceof Error ? lastErr.message : String(lastErr ?? 'unknown error');
      logger.error(
        { nodeId, message },
        'createReaderAuditNode.run: all attempts failed → escalate fallback (R6①)',
      );
      return {
        stateKey: 'review.latest',
        artifact: {
          verdict: 'escalate',
          summary: `Reader-Audit 解析失败，需人工介入（${MAX_ATTEMPTS} 次尝试均失败：${message}）`,
          dimensions: [],
          reasons: ['reader-audit-parse-failure'],
        },
      };
    },
  };
}

/** Pre-commit meaning-preservation gate for anchored revisions and guarded whole-chapter reshapes. */
const REVISION_GUARD_CONTRACT: ReusableAgentNodeContract = {
  nodeId: 'revision-guard-agent',
  displayName: 'Revision Guard Node',
  inputSchemaName: 'revisionGuardInput',
  outputSchemaName: 'revisionGuardArtifact',
  requiredArtifactKeys: ['draft.initial'],
  producedArtifactKeys: ['draft.initial', 'revision_guard'],
  sideEffects: ['call_model'],
};

/** Composite revision-guard node (L1 range check + L2 drift judge + splice). */
export function createRevisionGuardNode(deps: ChapterLlmNodeDeps): AgentNode {
  const { generate, modelRef, thinking, signal, fallbacks, taskType, onDelta } = deps;
  const nodeId = 'revision-guard-agent';
  return {
    contract: REVISION_GUARD_CONTRACT,
    async run(input): Promise<NodeResult> {
      const { run } = input;

      // 1. 读 revision_intent；缺 OR 无 scope → pass-through（整章路径零回归）。
      //    force-accept（art-mode）：resume 重跑时 revision_guard.verdict==='soft-violation' + guardOverride 在 → splice。
      //    guardOverride 经 IPC redoOpts → workflow.ts redo merge → initialArtifacts['revision_guard_override']。
      const intent = readRevisionIntent(run.artifacts['revision_intent']);
      const forceAccept = run.artifacts['revision_guard_override'] === 'force-accept';

      // 既有 soft-violation pause 的 guard artifact 在（resume 重跑场景）+ forceAccept → 直接走 splice（art-mode 兑现）。
      const existingGuard = run.artifacts['revision_guard'] as
        | {
            verdict?: GuardVerdict;
            findings?: GuardFinding[];
            beforeText?: string;
            afterText?: string;
          }
        | undefined;
      if (forceAccept && existingGuard?.verdict === 'soft-violation' && intent?.scope?.anchor) {
        return forceAcceptSplice(run, intent.scope.anchor, existingGuard);
      }

      if (!intent?.scope?.anchor) {
        // 整章路径（首写 / 整章 redo / 无 intent）：draft.initial 已是完整正文（draft-writer 整章 text），
        // guard 不干预。mutate revision_guard 记 skipped（NodeResult 单 stateKey，见上注），return draft.initial 原样。
        run.artifacts['revision_guard'] = {
          verdict: 'clean',
          findings: [],
          summary: '整章路径（无段落级 revision_intent），护栏跳过',
          skipped: true,
        };
        return { stateKey: 'draft.initial', artifact: run.artifacts['draft.initial'] };
      }

      // 2. 取改前/改后 + previousFullText（splice 目标）。
      //    draft.initial 此时 = {text: 改前整章, passageText: 改后段}（draft-writer 段落级不 splice，§1.4）。
      const draft = artifactAsRecord(run, 'draft.initial');
      const previousFullText = scalarOf(draft?.text);
      const beforeText = intent.scope.anchor.quote;
      const afterText = scalarOf(draft?.passageText);
      if (!afterText || !previousFullText) {
        // 异常：段落级 intent 但 draft 缺 passageText / previousFullText → error artifact（防畸形/丢改前）。
        logger.warn(
          { nodeId, hasPassageText: !!afterText, hasPrevious: !!previousFullText },
          'revision-guard: 段落级 intent 但 draft 缺 passageText/previousFullText → error artifact',
        );
        return {
          stateKey: 'revision_guard',
          artifact: {
            error: true,
            nodeId,
            message:
              '段落级改稿但 draft 缺 passageText 或 previousFullText（draft-writer 未产段落输出？）',
          },
        };
      }

      const isWholeChapterReshape = intent.revisionScope === 'whole_chapter_reshape';
      let l1: RevisionGuardL1Report;
      try {
        l1 = computeRevisionGuardL1({ beforeText, afterText });
        if (isWholeChapterReshape && l1.rangeCheck.flagged) {
          const { lengthRatio, ngramSimilarity } = l1.rangeCheck;
          const withinReshape = lengthRatio >= 0.3 && lengthRatio <= 3.0;
          l1 = {
            rangeCheck: {
              ...l1.rangeCheck,
              flagged: !withinReshape,
              note: withinReshape
                ? `整章重塑档位放宽局部比例阈（lengthRatio=${lengthRatio.toFixed(3)}, ngramSim=${ngramSimilarity.toFixed(3)}，不因局部字数/段落重组误报）`
                : `整章重塑档位超大幅度提示：lengthRatio=${lengthRatio.toFixed(3)}, ngramSim=${ngramSimilarity.toFixed(3)}（聚焦 L2，核查事实与认知守恒）`,
            },
          };
        }
      } catch (err) {
        logger.warn(
          { nodeId, err: err instanceof Error ? err.message : String(err) },
          'revision-guard: L1 compute threw → degrade to empty report, continue to L2',
        );
        l1 = emptyRevisionGuardL1Report();
      }

      const l2 = await runGuardL2({
        beforeText,
        afterText,
        lockedItems: intent.lockedItems,
        chapterContext: buildGuardChapterContext(run),
        l1Hint: l1,
        userInstruction: intent.provenance.rawUserInstruction,
        compilerNote: intent.provenance.compilerNote,
        structuralEdit: intent.structuralEdit === true,
        revisionScope: intent.revisionScope,
        generate,
        modelRef,
        thinking,
        taskType,
        signal,
        ...(fallbacks?.length ? { fallbacks } : {}),
        ...(onDelta ? { onDelta } : {}),
        nodeId,
      });

      // L2 JSON parse failure degrades to soft-warn fallback so a valid generated chapter draft is never thrown away.
      if (l2 === null) {
        logger.warn(
          { nodeId, attempts: MAX_ATTEMPTS },
          'revision-guard: L2 JSON parse failed after all attempts → soft-warn fallback (preserving draft)',
        );
        return {
          stateKey: 'revision_guard',
          artifact: {
            verdict: 'soft-violation',
            softWarnFallback: true,
            fallbackReason: 'l2-json-parse-failed',
            findings: [],
            l1Report: l1,
            beforeText,
            afterText,
            summary: `保义裁判 JSON 解析失败（L2 ${MAX_ATTEMPTS} 次尝试均未返回合法 JSON）——已降级为软告警并保留草稿，请人工核验改前/改后后决定放行或重试`,
          },
        };
      }

      const { verdict, findings, summary } = l2;

      // 5. 三层处置。
      if (verdict === 'clean') {
        // clean → splice 落 draft.initial（splice 从 draft-writer 搬到此）+ guard 报告 mutate revision_guard。
        // BMad CR CR-BLIND-005：clean 时 L2 若不一致返了 findings（verdict/findings 矛盾），忽略 findings（clean
        // = 无越界），guard artifact 记空 findings。不把矛盾 findings 灌进 clean 报告误导可观测。
        const spliced = splicePassage(previousFullText, intent.scope.anchor, afterText);
        if (spliced.status === 'spliced') {
          run.artifacts['revision_guard'] = {
            verdict: 'clean',
            findings: [],
            l1Report: l1,
            beforeText,
            afterText,
            summary: summary || '保义通过',
          };
          return {
            stateKey: 'draft.initial',
            artifact: { ...draft, text: spliced.text, passageText: undefined },
          };
        }
        // clean 但 splice 失败（anchor 定位失败——draft 改了致选区漂移）→ error artifact（mirror 7.1 F1）。
        logger.warn(
          { nodeId, reason: spliced.reason },
          'revision-guard: clean 但 splice 定位失败 → error artifact',
        );
        return {
          stateKey: 'revision_guard',
          artifact: {
            error: true,
            nodeId,
            message: `保义通过但段落定位失败（${spliced.reason}），选区在正文中找不到或重复——请重选后重试`,
          },
        };
      }

      if (verdict === 'hard-violation') {
        // hard → error artifact（强制拦，mirror 7.1 F1）。draft.initial 不动（保改前）。
        // chainRunner isErrorArtifact 检 {error:true} → status=error → toast。
        // BMad CR CR-003：hard-violation 不进 soft-violation 的 pause payload（isErrorArtifact 先 break），
        // findings 不会经 summary.revisionGuard 到 UI——故把越界明细拼进 message，让 toast/summary.errors
        // 呈现「越界了什么 + 逐词对照」（保义护栏的价值在告诉作者漂移在哪，非笼统「越界」）。
        const findingDetail = formatFindingDetail(findings);
        return {
          stateKey: 'revision_guard',
          artifact: {
            error: true,
            nodeId,
            message: `硬锁越界（作者显式锁定项被改，不可放行）——请改指令或取消${findingDetail}`,
            findings,
          },
        };
      }

      // soft-violation → 不 splice（draft.initial 保改前），产 guard artifact，触发 checkpoint pause（art-mode gate）。
      // pause 由 chainRunner onCheckpoint 在节点边界触发（checkpointStage='revision-guard' + 仅 soft-violation 时
      // workflow.ts onCheckpoint 闭包返 pause）。
      // BMad CR CR-BLIND-005：soft-violation 但 findings 空（L2 判 soft 却没给 finding）→ summary 补注「无具体越界
      // 明细」，UI art-mode 卡显「无 findings」占位（不空卡）。
      const softSummary =
        findings.length === 0
          ? summary || '软锁越界但无具体明细（L2 未给 finding），请人工核验改前/改后'
          : summary || '软锁越界，等作者 art-mode 决定';
      return {
        stateKey: 'revision_guard',
        artifact: {
          verdict: 'soft-violation',
          findings,
          l1Report: l1,
          beforeText,
          afterText,
          summary: softSummary,
        },
      };
    },
  };
}

/**
 * 格式化 findings 为 message 附加明细（CR-003，hard-violation 用）。
 *
 * 把 per-finding 的模式 + violatedScope + before→after 拼成短串附在 error message 后，让 toast/summary.errors
 * 呈现越界明细（hard-violation 不进 pause payload，findings 只能经 message 到 UI）。纯字符串拼接，非语义。
 */
function formatFindingDetail(findings: GuardFinding[]): string {
  if (findings.length === 0) return '';
  const lines = findings.slice(0, 3).map((f) => {
    const arrow =
      f.evidence.before && f.evidence.after ? `${f.evidence.before} → ${f.evidence.after}` : '';
    return `  • [${f.authority}] ${f.violatedScope}（${f.pattern}）${arrow ? `：${arrow}` : ''}`;
  });
  const more = findings.length > 3 ? `\n  （另有 ${findings.length - 3} 条，详见审核）` : '';
  return `\n越界明细：\n${lines.join('\n')}${more}`;
}

/**
 * art-mode force-accept：resume 重跑时 soft-violation + guardOverride=force-accept → splice 落 draft.initial。
 *
 * 保留原 soft findings（forceAccepted:true 标记，可观测——7.5/Epic13 消费「作者强行放行了哪些越界」）。
 * draft.initial 此时仍持 {text:改前整章, passageText:改后段}（pause 时未 splice，snapshot 持久）。
 */
function forceAcceptSplice(
  run: RunSnapshot,
  anchor: SelectionAnchor,
  existingGuard: {
    verdict?: GuardVerdict;
    findings?: GuardFinding[];
    beforeText?: string;
    afterText?: string;
    summary?: string;
  },
): NodeResult {
  const nodeId = 'revision-guard-agent';
  const draft = artifactAsRecord(run, 'draft.initial');
  const previousFullText = scalarOf(draft?.text);
  const afterText = existingGuard.afterText ?? scalarOf(draft?.passageText);
  if (!previousFullText || !afterText) {
    return {
      stateKey: 'revision_guard',
      artifact: {
        error: true,
        nodeId,
        message: 'force-accept 但 draft 缺 previousFullText/passageText',
      },
    };
  }
  const spliced = splicePassage(previousFullText, anchor, afterText);
  if (spliced.status !== 'spliced') {
    return {
      stateKey: 'revision_guard',
      artifact: {
        error: true,
        nodeId,
        message: `force-accept splice 定位失败（${spliced.reason}）——请重选后重试`,
      },
    };
  }
  // splice 落 draft.initial + guard 报告标 forceAccepted（保留原 soft findings 可观测）。
  run.artifacts['revision_guard'] = {
    verdict: 'clean',
    findings: existingGuard.findings ?? [],
    forceAccepted: true,
    beforeText: existingGuard.beforeText ?? '',
    afterText,
    summary: '作者强行放行（art-mode），原软锁越界已记录',
  };
  return {
    stateKey: 'draft.initial',
    artifact: { ...draft, text: spliced.text, passageText: undefined },
  };
}

/**
 * 构 L2 chapterContext var（选区前后文 + brief，帮判「研究→拆要知道前文拆过」）。
 *
 * 纯代码组装（非语义）：取 chapter_brief 摘要 + draft.initial.text 的选区前后 N 字切片。brief 缺/短 →
 * 仅前后文切片。graceful：全缺 → 空串（L2 降级纯选区判，零回归）。
 */
function buildGuardChapterContext(run: RunSnapshot): string {
  const brief = run.artifacts['chapter_brief'];
  const briefStr =
    brief && typeof brief === 'object' ? formatCompactPromptKv(brief, { maxChars: 1200 }) : '';
  // 选区前后文：draft.initial.text 的前/后 200 字切片（机械，非语义）。
  const draft = artifactAsRecord(run, 'draft.initial');
  const fullText = scalarOf(draft?.text);
  const intent = readRevisionIntent(run.artifacts['revision_intent']);
  const rawFrom = intent?.scope?.anchor.rangeHint.from ?? 0;
  const anchorFrom = Math.max(0, Math.min(rawFrom, fullText.length));
  const contextStart = Math.max(0, anchorFrom - 200);
  const beforeCtx = fullText.slice(contextStart, anchorFrom);
  const afterCtx = fullText.slice(anchorFrom, Math.min(fullText.length, anchorFrom + 400));
  const ctxParts: string[] = [];
  if (briefStr) ctxParts.push(`【本章 brief】${briefStr}`);
  ctxParts.push(`【选区前文】${beforeCtx}`);
  ctxParts.push(`【选区及后文】${afterCtx}`);
  return ctxParts.join('\n');
}

/**
 * L2 派发（mirror createReaderAuditNode generate+retry+escalate fallback）。
 *
 * 流程：loadAgentPrompt('revision-guard-agent') → renderTemplate → generate(modelRef) → parseRevisionGuard
 * （三路径鲁棒）→ retry（畸形 JSON 回灌）→ escalate fallback（全失败返 null，caller → hard-violation）。
 * abort 传播（mirror reader-audit :614）。
 *
 * @returns {verdict, findings, summary} 或 null（全失败，caller escalate fallback → hard-violation）。
 */
async function runGuardL2(args: {
  beforeText: string;
  afterText: string;
  lockedItems: unknown;
  chapterContext: string;
  l1Hint: RevisionGuardL1Report;
  userInstruction: string;
  compilerNote: string;
  structuralEdit: boolean;
  revisionScope?: RevisionScope;
  generate: GenerateFn;
  modelRef: { keyId: string; modelId: string } | undefined;
  /** S4b：档位思考策略（ChapterLlmNodeDeps.thinking 透传）。 */
  thinking?: ThinkingControl;
  /** 09-12 子2（H2）：回退链透传（ChapterLlmNodeDeps.fallbacks）。 */
  fallbacks?: GenerateFallbackEntry[];
  /** 09-12 usage-panel：任务档位/流程标签（ChapterLlmNodeDeps.taskType 透传）。 */
  taskType?: string;
  signal?: AbortSignal;
  /**
   * 09-13 子2 W2b（思考流，design §1）：节点流回调——generate opts 透传 provider onDelta（每次
   * 尝试**预分配轮 messageId**，mirror llm-node attemptMessageId 模式；tool 通道滤除）。装配侧由
   * chapter-chain `withNodeStreaming` 注入（补 nodeId/role → workflow onNodeDelta）。缺省不开（零回归）。
   */
  onDelta?: (d: { messageId: string; channel: 'text' | 'reasoning'; delta: string }) => void;
  nodeId: string;
}): Promise<{ verdict: GuardVerdict; findings: GuardFinding[]; summary: string } | null> {
  const { system, userTemplate } = await loadAgentPrompt('revision-guard-agent');
  const l1HintStr = args.l1Hint.rangeCheck.flagged
    ? `${args.l1Hint.rangeCheck.note}（聚焦参考，不下结论）`
    : '改动幅度正常（无聚焦 hint）';
  const guardContextParts: string[] = [];
  if (args.structuralEdit) {
    guardContextParts.push(
      '【结构编辑标记】本次改稿是结构编辑（scene_graph 原子编辑后正文追平）——6 类检查对**故意的结构改动**放行（语义倒退/视角丢失/主体性消除/语气节奏删除/意象降级，凡因结构编辑本身需要的改动不报），**只查顺手越界改锁定项**（voice/结论/角色性格等作者显式锁定项）。即：结构编辑带来的正文重组是目标中的，不是漂移。',
    );
  }
  if (args.revisionScope === 'whole_chapter_reshape') {
    guardContextParts.push(
      '【受护栏整章重塑档位（whole_chapter_reshape）】允许整章节奏、段落切分、叙事张力重构与较大幅度局部措辞/字数调整（不因局部重写比例误判漂移）；但已确立事实、时间线顺序、P0 角色认知隔离边界、全龄/成人分级双轨守恒与作者显式 hard 锁定项零放宽，命中任一事实/认知/硬锁越界仍须严判 hard-violation。',
    );
  }
  const structuralEditContext = guardContextParts.join('\n');
  const userPrompt = renderTemplate(userTemplate, {
    beforeText: args.beforeText,
    afterText: args.afterText,
    lockedItems: formatCompactPromptKv(args.lockedItems ?? []),
    chapterContext: args.chapterContext,
    l1Hint: l1HintStr,
    userInstruction: args.userInstruction,
    compilerNote: args.compilerNote,
    structuralEditContext,
  });
  const messages: SessionMessage[] = [
    { id: randomUUID(), role: 'user', content: userPrompt, createdAt: Date.now() },
  ];
  const abortSignal = args.signal ?? new AbortController().signal;

  let lastErr: unknown = null;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    try {
      const attemptMessageId = randomUUID();
      const result = await args.generate(messages, system, [], abortSignal, {
        modelRef: args.modelRef,
        thinking: args.thinking,
        taskType: args.taskType,
        ...(args.fallbacks?.length ? { fallbacks: args.fallbacks } : {}),
        ...(args.onDelta
          ? {
              onDelta: (d: GenerationDelta) => {
                if (d.type === 'tool') return;
                args.onDelta!({ messageId: attemptMessageId, channel: d.type, delta: d.delta });
              },
            }
          : {}),
      });
      const parsed = parseRevisionGuard(result.content);
      if (parsed) return parsed;
      throw new Error('parseRevisionGuard returned null (no valid guard JSON or shape mismatch)');
    } catch (err) {
      if (isAbortError(err)) throw err;
      lastErr = err;
      logger.warn(
        { nodeId: args.nodeId, attempt, err: err instanceof Error ? err.message : String(err) },
        'revision-guard L2: attempt failed',
      );
      if (attempt < MAX_ATTEMPTS) {
        const errMsg = err instanceof Error ? err.message : String(err);
        messages.push({
          id: randomUUID(),
          role: 'user',
          content: `你上次的输出无法解析为有效 JSON（错误：${errMsg}）。请只输出符合契约的纯 JSON 对象（verdict/findings/summary），不要包含任何解释文字、markdown 代码围栏或多余内容。`,
          createdAt: Date.now(),
        });
      }
    }
  }
  void lastErr; // caller degrades null to soft-warn fallback preserving draft
  return null;
}

const ROUTE_CONTRACT: ReusableAgentNodeContract = {
  nodeId: 'route-agent',
  displayName: 'Route Decision Node',
  inputSchemaName: 'routeInput',
  outputSchemaName: 'routeDecisionSchema',
  requiredArtifactKeys: ['review.latest', 'chapter_brief', 'draft.initial'],
  producedArtifactKeys: ['route_decision'],
  sideEffects: ['call_model'],
};

/**
 * route 节点输出 shape（ADR-17 三档 route_decision）。
 *
 * decision 三档（LLM 按歧义度 + 创作意图判，**非预画线规则**——ADR-17 反馈路由 / ADR-3 假信心门）：
 * - auto_revise: 可自动改的明确缺陷（一致性违背 / 信息泄露 / 状态冲突 / 违反禁写）→ evaluator-optimizer 闭环
 * - accept_as_truth: 创造性偏离无错（正文比计划好的升级）→ 接受正文为真相 + 计划更新（StoryDecision 2.6 defer）
 * - escalate_user: 难断灰区（如 OOC bug-vs-feature）→ 上发 leader → PermissionService ask_user
 *
 * CR-8 / ADR-3：`decision: z.string()`（非封闭 enum）+ parse 端 `normalizeRouteDecision` 归一。
 * chainRunner 机械 switch on decision 值（readRouteDecision: `decision === 'auto_revise'`）需规范化
 * 三档之一——故 parseOutput 把 LLM 变体（"auto revise"/"自动修订"/"accept"/"通过"/"escalate"/"上报"）
 * 归一为 canonical enum，无法识别 → 抛 → 重试（machinery 不能驱动未知值，非假信心：是机械控制信号）。
 * verdict/review 走 z.string() 不归一（route LLM 读字符串作语义判断，无机械 switch）。
 *
 * 4.1 Step 4（CR-15b）：`deviation: z.boolean().optional()`——LLM 判正文是否偏离计划（创造性偏离，归
 * route LLM 语义判断，非纯代码推断）。route=accept_as_truth 且 deviation=true 时，链段 accept 分支
 * （onAccept → buildChapterAccept）建 decided StoryDecision 登记（source:'accept_as_truth'）。无偏离 /
 * 其他 route → deviation 缺省 / false，不登记。范式判据：偏离判定 = 语义 = LLM；本节点只机械读 boolean。
 */
const routeDecisionSchema = z.object({
  decision: z.string(),
  reason: z.string(),
  deviation: z.boolean().optional(),
});

/**
 * route decision 别名归一（CR-8）。LLM 常返变体（连字符/中文/缩写），归一为 canonical 三档。
 * lowercase + trim 后查别名表；未命中则按子串判（含 accept/revise/auto/escalate 关键字）。
 * 全不命中 → undefined（parseOutput 抛 → 重试，machinery 不能驱动未知 decision）。
 */
const ROUTE_DECISION_ALIASES: Record<string, 'auto_revise' | 'accept_as_truth' | 'escalate_user'> =
  {
    // auto_revise
    auto_revise: 'auto_revise',
    'auto-revise': 'auto_revise',
    autorevise: 'auto_revise',
    revise: 'auto_revise',
    自动修订: 'auto_revise',
    修订: 'auto_revise',
    // accept_as_truth
    accept_as_truth: 'accept_as_truth',
    'accept-as-truth': 'accept_as_truth',
    accept: 'accept_as_truth',
    accept_astruth: 'accept_as_truth',
    通过: 'accept_as_truth',
    接受: 'accept_as_truth',
    采纳: 'accept_as_truth',
    // escalate_user
    escalate_user: 'escalate_user',
    'escalate-user': 'escalate_user',
    escalate: 'escalate_user',
    升级: 'escalate_user',
    上报: 'escalate_user',
  };

export function normalizeRouteDecision(
  raw: unknown,
): 'auto_revise' | 'accept_as_truth' | 'escalate_user' | undefined {
  if (typeof raw !== 'string') return undefined;
  const key = raw.trim().toLowerCase();
  if (!key) return undefined;
  if (ROUTE_DECISION_ALIASES[key]) return ROUTE_DECISION_ALIASES[key];
  // 子串判（兜底常见关键字）
  if (key.includes('accept') || key.includes('通过') || key.includes('采纳'))
    return 'accept_as_truth';
  if (key.includes('escalate') || key.includes('上报') || key.includes('升级'))
    return 'escalate_user';
  if (key.includes('revise') || key.includes('auto') || key.includes('修订')) return 'auto_revise';
  return undefined;
}

/**
 * CR-5（W-CR 批）：lint 来源标记**机械交叉核对**（design H2「机械标注非 LLM 自报」的落地面）。
 *
 * Reader-Audit L2 按 yaml 契约给清单来源真阳携带 `source:'lint'`——但 source 是 LLM 自报字段，
 * 直接信任它豁免（hasNarrativeFeatureBlock 的 lint 豁免 + summarize.lintUnresolved）= LLM 自贴
 * 「机器确认」标签绕过人导演域硬规则。本函数对 claim 做**机械确认**：finding 必须与 lint_report
 * 的机械命中清单匹配（任一命中即确认——判源不判义，范式判据 ADR-3）：
 * - **quote 互含**：finding.quote 与 issue 的 `match`（命中原句）/ `context.current`（命中行）/
 *   densityIssue 的 `samples`（密度样本）**任一**剥空白后互含（L2 引文包住机械命中片段，或
 *   恰引用命中片段本身；CJK 散文空白无语义——容忍 LLM 引文换行/空格排版漂移）；
 * - **rule id 相等**：finding.subClass（yaml 契约：lint 来源条目 subClass 填规则 id）与 issue/
 *   densityIssue 的 `ruleId` 相等。
 *
 * 不匹配（LLM 给非清单来源条目误标/自造 lint 标签）→ false（caller 按非 lint 来源处理——叙事特征
 * block 维持强制 escalate）。lint_report artifact 缺/坏形态 → false（无机械清单可核对 = 无机械确认，
 * 保守不豁免）。纯代码字符串匹配，零语义。
 *
 * expected_downstream_consumers:
 * - hasNarrativeFeatureBlock（本文件，route 侧 R6② guard 的 lint 豁免）。
 * - chainRunner hasConfirmedLintFinding（summarize.lintUnresolved 判据）——同款机械核对接线归
 *   chainRunner 改造波（本函数单源供消费，防两处判据漂移）。
 */
export function isLintSourceMechanicallyConfirmed(
  finding: { quote?: unknown; subClass?: unknown },
  lintReportArtifact: unknown,
): boolean {
  const quote = typeof finding.quote === 'string' ? finding.quote.replace(/\s+/g, '') : '';
  const subClass = typeof finding.subClass === 'string' ? finding.subClass.trim() : '';
  if (!quote && !subClass) return false;
  if (
    !lintReportArtifact ||
    typeof lintReportArtifact !== 'object' ||
    Array.isArray(lintReportArtifact)
  ) {
    return false;
  }
  const report = lintReportArtifact as { issues?: unknown; densityIssues?: unknown };
  const contains = (a: string, b: string): boolean =>
    a.length > 0 && b.length > 0 && (a.includes(b) || b.includes(a));
  const matchText = (candidate: unknown): boolean => {
    if (typeof candidate !== 'string') return false;
    // CJK 散文空白无语义——全剥后互含（容忍 LLM 引文换行/加空格的排版漂移，非语义判断）。
    const norm = candidate.replace(/\s+/g, '');
    return norm.length > 0 && quote.length > 0 && contains(quote, norm);
  };
  if (Array.isArray(report.issues)) {
    for (const raw of report.issues) {
      if (!raw || typeof raw !== 'object') continue;
      const issue = raw as { ruleId?: unknown; match?: unknown; context?: { current?: unknown } };
      if (subClass && typeof issue.ruleId === 'string' && subClass === issue.ruleId) return true;
      if (matchText(issue.match)) return true;
      if (matchText(issue.context?.current)) return true;
    }
  }
  if (Array.isArray(report.densityIssues)) {
    for (const raw of report.densityIssues) {
      if (!raw || typeof raw !== 'object') continue;
      const density = raw as { ruleId?: unknown; samples?: unknown };
      if (subClass && typeof density.ruleId === 'string' && subClass === density.ruleId)
        return true;
      if (Array.isArray(density.samples)) {
        for (const sample of density.samples) {
          if (matchText(sample)) return true;
        }
      }
    }
  }
  return false;
}

/**
 * CR-6（9.4 CR 批）+ Wave 2D：Contract.* 例外归维的 subClass 白名单（trim 后整串精确匹配）。
 * 前缀判据（startsWith('Contract.')）过宽：LLM 可自造 "Contract.style" 等非契约 subClass 逃逸
 * escalate（narrative-feature 软文学评价 block 仍强制 escalate）。白名单精确放行四项硬规则违例：
 * - `Contract.commitment-violation`（题材核心承诺违背）
 * - `Contract.world-rule-break`（世界硬规则/防崩铁律违背）
 * - `Contract.writing-rule-violation`（镜头/视角/标题/动作连续性等硬写作规则违例 → 允许 auto_revise）
 * - `Contract.rating-ceiling-exceeded`（突破本章生效尺度上限 → 允许 auto_revise）
 */
export const CONTRACT_SUBCLASS_EXEMPT_WHITELIST = new Set([
  'Contract.commitment-violation',
  'Contract.world-rule-break',
  'Contract.writing-rule-violation',
  'Contract.rating-ceiling-exceeded',
]);

/**
 * R6② defense-in-depth guard：review.latest 是否含「叙事特征维」block 级 finding（design §7②）。
 *
 * 产品硬约束：叙事特征维（discourse 域）问题永不 auto_revise 给 writer——discourse 是人导演域，
 * 问题需用户结构重写（escalate_user）。Reader-Audit L2 prompt 已编码此约束（narrative-feature block
 * → 该维不触发 revise），本 helper 是 route 侧 defense-in-depth：route 读 review.latest 时若 LLM 误判
 * auto_revise 但 narrative-feature 维有 block finding → 强制 normalize 为 escalate_user。
 *
 * **ADR-17 边界**（design §7② / `.trellis/spec/agent/orchestration-pattern.md` 反模式）：这是「特定 finding
 * 类别（narrative-feature block）→ escalate」的**产品硬规则**（discourse 人导演域），**非** verdict→action
 * 启发式映射（OOC bug-vs-feature / consistency finding 仍归 route LLM 语义判）。不机械扩到其他维——
 * 仅 narrative-feature 维的 block finding 触发强制 escalate（warn/info 不触发，仍走 route LLM 判）。
 *
 * 链流程重排 W3（R2 去味门禁 H2 机械门豁免）+ CR-5（W-CR 批机械交叉核对）：source==='lint' 条目
 * 须经 `isLintSourceMechanicallyConfirmed` 机械核对（quote/ruleId 对 lint_report 命中清单匹配）才豁免
 * ——lint 来源的叙事特征 block 是「llmlint 静态命中经 L2 判真」的确认 AI 味，属机器可识别的明确缺陷
 * （有确定修复方向，writer 可自动修），走环内 auto_revise 去味非 escalate。**判源不判义**：豁免依据是
 * 「来源=机械引擎命中」经代码侧核对成立，非 LLM 自报 source 字段（design H2「机械标注非 LLM 自报」）；
 * 自报不匹配机械清单的条目按 agent 来源处理。非 lint 来源的叙事特征 block 维持强制 escalate（人导演域
 * 硬规则不动）；同维混有多种来源时，任一非 lint block 即触发（豁免只放行 lint 条目，不放行整个维度）。
 *
 * dim name 开放匹配（reviewOutputSchema dimensions[].name 为 z.string() 开放值，LLM 可能写中文/变体）：
 * E7（CR patch）：含 narrative / 叙事 / discourse / 话语 / anti-slop / 风格 / 文风 / imagery / agency / 骨架
 * 即视为叙事特征维（防 LLM 用同义词作 dim 名时 guard 漏触发）。severity='block' 为封闭 enum（机械控制信号）。
 *
 * CR-008（9.4 收紧）：正则测的是 **dimension name** 非 subClass——「风格/文风」等宽词会把被误命名的
 * 契约维（如 LLM 把承诺违背维命名为「风格承诺」）也拉进 narrative-feature 面，其 Contract.* findings
 * （承诺违背 block）被误强制 escalate。收紧 = subClass 命中白名单（CR-6：精确两 subClass，trim 后
 * 整串匹配——见 CONTRACT_SUBCLASS_EXEMPT_WHITELIST；前缀判据会让 LLM 自造 Contract.style 逃逸
 * escalate）的 finding 按子类例外归承诺违背维（block 走 route LLM 判常 auto_revise，mirror contract
 * 维既有边界）；例外只豁免白名单条目不放行整个维度——同维混有真 narrative-feature block 仍触发
 * （同 lint 豁免「只放行条目」哲学）。
 */
export function hasNarrativeFeatureBlock(
  reviewArtifact: unknown,
  lintReportArtifact: unknown,
): boolean {
  if (!reviewArtifact || typeof reviewArtifact !== 'object') return false;
  const review = reviewArtifact as { dimensions?: unknown };
  if (!Array.isArray(review.dimensions)) return false;
  for (const dim of review.dimensions) {
    if (!dim || typeof dim !== 'object') continue;
    const d = dim as { name?: unknown; findings?: unknown };
    const name = typeof d.name === 'string' ? d.name : '';
    if (!/narrative|叙事|discourse|话语|anti-slop|风格|文风|imagery|agency|骨架/.test(name))
      continue;
    if (!Array.isArray(d.findings)) continue;
    for (const f of d.findings) {
      if (!f || typeof f !== 'object') continue;
      // CR-008（9.4）：Contract 白名单 subClass 例外归维——dim name 误命中「风格」类正则词时（如 LLM
      // 把契约维命名为「风格承诺」），承诺违背 findings 仍按 subClass 归 contract 维语义（block 走
      // route LLM 判常 auto_revise），不误进 narrative-feature block 强制 escalate 面。CR-6：白名单精确
      // 两 subClass（trim 后整串）——LLM 自造 "Contract.style" 等前缀变体不豁免（防逃逸 escalate）。
      const rawSubClass = (f as { subClass?: unknown }).subClass;
      if (
        typeof rawSubClass === 'string' &&
        CONTRACT_SUBCLASS_EXEMPT_WHITELIST.has(rawSubClass.trim())
      )
        continue;
      if (
        (f as { source?: unknown }).source === 'lint' &&
        isLintSourceMechanicallyConfirmed(
          f as { quote?: unknown; subClass?: unknown },
          lintReportArtifact,
        )
      ) {
        continue;
      }
      if ((f as { severity?: unknown }).severity === 'block') return true;
    }
  }
  return false;
}

const ROUTE_COMPLIANCE_REDLINE_RE =
  /(platform[-_\s]?audit[-_\s]?redline|平台合规|过审红线|合规红线|审核红线|尺度违规|机审敏感|高危敏感词|audit[_-]?rescue|敏感词红线)/iu;

function detectRouteComplianceRedlineReason(
  reviewArtifact: unknown,
  lintArtifact: unknown,
  routeReason: string,
): string | undefined {
  if (ROUTE_COMPLIANCE_REDLINE_RE.test(routeReason)) {
    return routeReason.trim();
  }
  const reviewRec =
    reviewArtifact && typeof reviewArtifact === 'object' && !Array.isArray(reviewArtifact)
      ? (reviewArtifact as Record<string, unknown>)
      : undefined;
  const dims = Array.isArray(reviewRec?.dimensions) ? reviewRec.dimensions : [];
  for (const dim of dims) {
    if (!dim || typeof dim !== 'object') continue;
    const dRec = dim as Record<string, unknown>;
    const findings = Array.isArray(dRec.findings) ? dRec.findings : [];
    for (const f of findings) {
      if (!f || typeof f !== 'object') continue;
      const fRec = f as Record<string, unknown>;
      const text = [dRec.name, fRec.subClass, fRec.explanation, fRec.quote]
        .filter((v): v is string => typeof v === 'string')
        .join(' ');
      if (ROUTE_COMPLIANCE_REDLINE_RE.test(text)) {
        return (
          (typeof fRec.explanation === 'string' && fRec.explanation.trim()) ||
          '检测到平台合规红线风险'
        );
      }
    }
  }
  const lintRec =
    lintArtifact && typeof lintArtifact === 'object' && !Array.isArray(lintArtifact)
      ? (lintArtifact as Record<string, unknown>)
      : undefined;
  const issues = Array.isArray(lintRec?.issues) ? lintRec.issues : [];
  for (const issue of issues) {
    if (!issue || typeof issue !== 'object') continue;
    const iRec = issue as Record<string, unknown>;
    const text = [iRec.ruleId, iRec.packId, iRec.title, iRec.message]
      .filter((v): v is string => typeof v === 'string')
      .join(' ');
    if (ROUTE_COMPLIANCE_REDLINE_RE.test(text)) {
      return (typeof iRec.title === 'string' && iRec.title.trim()) || 'Lint 检出平台合规红线';
    }
  }
  return undefined;
}

/** route artifact shape（route_decision；runChain 驱动 revision 闭环 + escalate 上发）。 */
export type RouteDecisionArtifact = z.infer<typeof routeDecisionSchema>;

/**
 * route 节点：读 review.latest（verdict+reasons）+ chapter_brief（创作意图）+ draft.initial（正文）
 * → LLM 判 route_decision。stateKey='route_decision'。
 *
 * **route 非规则**（ADR-17）：不硬编码「某类 verdict→上发」（OOC→escalate / 客观→闭环 是假信心门）。
 * OOC bug-vs-feature 是创作判断（软弱角色 A 突然硬气 = 目标中的成长 ≠ OOC）→ 归 LLM 判。route-agent.yaml
 * system 段编码三档判据 + 创作意图优先（AC「route 非规则」）。
 *
 * buildPrompt 抽 verdict/reasons/chapterBrief/draft 四 var（对齐 prompts/route-agent.yaml 的
 * {{verdict}}/{{reasons}}/{{chapterBrief}}/{{draft}}）。
 */
export function createRouteNode(deps: ChapterLlmNodeDeps): AgentNode {
  return createLlmNode(
    {
      nodeId: 'route-agent',
      role: 'route-agent',
      contract: ROUTE_CONTRACT,
      buildPrompt: (run: RunSnapshot) => {
        const review = artifactAsRecord(run, 'review.latest');
        const draft = artifactAsRecord(run, 'draft.initial');
        return {
          verdict: scalarOf(review?.verdict),
          reasons: formatCompactPromptKv({
            readerAudit: review?.reasons ?? [],
            completeness: run.artifacts.completeness_verify_result ?? {
              degraded: true,
              reason: 'completeness-input-unavailable',
            },
            inputs: chapterReviewContext(run.artifacts),
          }),
          chapterBrief: formatCompactPromptKv(run.artifacts['chapter_brief'] ?? {}),
          draft: scalarOf(draft?.text),
        };
      },
      parseOutput: (content: string, run: RunSnapshot) => {
        const raw = routeDecisionSchema.parse(JSON.parse(extractJson(content)));
        let decision = normalizeRouteDecision(raw.decision);
        if (!decision) {
          throw new Error(
            `unrecognized route decision "${raw.decision}" (expected auto_revise/accept_as_truth/escalate_user or alias)`,
          );
        }
        const completeness = artifactAsRecord(run, 'completeness_verify_result');
        const inputGaps = chapterReviewContext(run.artifacts).gaps;
        if (
          decision !== 'escalate_user' &&
          hasNarrativeFeatureBlock(run.artifacts['review.latest'], run.artifacts['lint_report'])
        ) {
          decision = 'escalate_user';
        }
        // 4.1 Step 4：deviation 透传（LLM 判正文偏离计划；accept 分支 buildChapterAccept 读此登记 StoryDecision）。
        const complianceReason =
          decision === 'escalate_user'
            ? detectRouteComplianceRedlineReason(
                run.artifacts['review.latest'],
                run.artifacts['lint_report'],
                raw.reason,
              )
            : undefined;
        const artifact: {
          decision: string;
          reason: string;
          deviation?: boolean;
          inputGaps?: string[];
          completenessDegraded?: true;
          auditRescueSuggestion?: { tool: 'run_audit_rescue'; reason: string };
        } = {
          decision,
          reason: raw.reason,
          ...(inputGaps.length ? { inputGaps } : {}),
          ...(completeness?.degraded === true ? { completenessDegraded: true as const } : {}),
          ...(complianceReason
            ? {
                auditRescueSuggestion: {
                  tool: 'run_audit_rescue' as const,
                  reason: complianceReason,
                },
              }
            : {}),
        };
        if (raw.deviation !== undefined) artifact.deviation = raw.deviation;
        return { stateKey: 'route_decision', artifact };
      },
    },
    deps,
  );
}
