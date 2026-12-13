/** 4-Step / <=2 LLM Post-Write Compact Extraction Pipeline (`postWriteCompactPipeline.ts`). */

import { randomUUID } from 'node:crypto';
import {
  collectAssetCardAliases,
  isAdultOnlyAssetCard,
  type CreativeFieldKey,
  type RelationshipGraph,
  type ReusableAgentNodeContract,
  type SceneGraph,
  type ThinkingControl,
  type WorldPatchAxis,
} from '@closure/shared-contracts';
import type {
  AgentNode,
  ChainNodeDef,
  NodeResult,
  NodeRunInput,
  RunSnapshot,
} from '../contracts/run';
import { isAbortError, type GenerateFn, type LlmNodeDeps } from './llm-node';
import { normalizeCreativeJsonEnvelope, type SafeJsonNormalizationStep } from './safeJsonRepair';
import {
  scanSixDimAiSlop,
  splitNumberedParagraphs,
  type AiSlopSixDimReport,
} from '../lint/aiSlopSixDimDetector';
import { resolveEpisodeId } from './nodeArtifactHelpers';
import { resolveStorySyncAllowAdult } from './story-sync-agent';
import { currentNativeChapterOperation } from './native-chapter-operation';
import { currentChainNodeScope } from '../runtime/chainNodeScope';
import type { NativeTurnReference, ToolContext } from '../types';
import type {
  AtlasPostWriteSemanticReviewCallback,
  AtlasSyncCandidate,
  PostAcceptAtlasAutoReflowHandler,
} from '../tool/atlas-sync';
import {
  evaluatePostWriteBudgetGate,
  normalizeCompactWorldPatchOp,
  resolveCompactBaseStoryTime,
  type CompactWorldPatchOp,
  type PostWriteBudgetDecision,
  type PostWriteBudgetPolicy,
} from './compactChapterChain';
import {
  epistemicPatchMetaSchema,
  type EpistemicPatchMeta,
} from '@closure/shared-contracts/agent-tools';
import type {
  UndercurrentManifestationReconciler,
  WorldGenerationPublisher,
  WorldSimTickScheduler,
  WorldWriter,
} from './world-extractor-node';
import {
  extractGrowthArcCandidates,
  extractLineArcCandidates,
  extractUnitArcCandidates,
  extractVolumeArcCandidates,
  type GrowthArcCandidate,
  type LineArcCandidate,
  type UnitArcCandidate,
  type VolumeArcCandidate,
} from './arc-emergence-node';
import {
  settleCompactArcs,
  settleCompactPromises,
  settleCompactWorldAndRelations,
} from './postWriteCompactSettleWorldAndLedger';
import {
  settleCompactEmotionSummaryDrift,
  settleCompactFeedbackAndEvolution,
  settleCompactMentionsAndStorySync,
} from './postWriteCompactSettlePostNodes';

export {
  settleChapterProseAndEvolution,
  registerPostWriteSelfEvolutionCallback,
  getPostWriteSelfEvolutionCallback,
  type PostWriteEvolutionSettleInput,
  type PostWriteEvolutionSettleResult,
  type PostWriteSelfEvolutionCallback,
  type PostWriteSelfEvolutionCallbackResult,
  type PostWriteSelfEvolutionLessonOutcome,
  type PostWriteSelfEvolutionRecordInput,
} from './postWriteEvolutionSettle';
export {
  mergeDualReviewResults,
  runScreenwritingProseAuditor,
  SCREENWRITING_PROSE_AUDITOR_ARTIFACT_KEY,
  SELF_REVISION_LESSONS_ARTIFACT_KEY,
  type RunScreenwritingProseAuditorInput,
  type ScreenwritingProseAuditResult,
} from './screenwritingProseAuditor';
export {
  CHAPTER_CHAIN_POST_WRITE_MODES,
  COMPACT_CHAPTER_CHAIN_LOOPS,
  COMPACT_CHAPTER_CHAIN_STAGES,
  COMPACT_CHAPTER_CHAIN_STEP_IDS,
  POST_WRITE_BUDGET_MODES,
  createCompactChapterChainNodes,
  estimatePostWriteTokens,
  evaluatePostWriteBudgetGate,
  mapLegacyNodeToCompactStep,
  type ChapterChainPostWriteMode,
  type CompactChainStageDescriptor,
  type CompactChapterChainAssemblyDeps,
  type CompactChapterChainStepId,
  type PostWriteBudgetDecision,
  type PostWriteBudgetMode,
  type PostWriteBudgetPolicy,
} from './compactChapterChain';

// ── Step 1: 0-LLM Numbering (P1..P30), Flashback Isolation & 6-Dim Lint ──────
export const MAX_PRIMARY_PARAGRAPH_TAG = 30;
export interface NumberedParagraphEntry {
  tag: string;
  paragraphIndex: number;
  start: number;
  end: number;
  line: number;
  text: string;
  isFlashback: boolean;
  flashbackCues: string[];
}
export interface PostWritePreprocessResult {
  chapterId: string;
  paragraphs: NumberedParagraphEntry[];
  numberedText: string;
  flashbackParagraphTags: string[];
  sixDimSlop: AiSlopSixDimReport;
}

const FLASHBACK_BLOCK_OPEN_PATTERNS: readonly { label: string; re: RegExp }[] = [
  { label: '显式回忆块', re: /【回忆】|\[回忆\]|【倒叙】|\[倒叙\]|梦境中|在梦里|梦回|恍惚回到/ },
  {
    label: '回忆切入段',
    re: /(?:回忆(?:起|中|里)|脑海中浮现)(?:[^。！？\n]{0,12}(?:当年|从前|过去|曾经|那一年|多年前|十年前|五年前|三年前))?/,
  },
];

const FLASHBACK_SINGLE_MENTION_PATTERNS: readonly { label: string; re: RegExp }[] = [
  {
    label: '单句回忆提及',
    re: /(?:三|五|十|几|数|很多|多)年前|那一年|昔日|往事如烟|记忆深处|想起(?:当年|从前|过去|曾经|幼时|小时候)/,
  },
];

const FLASHBACK_CONTINUATION_RE = /那时候|彼时|当年|年少的|那时|记忆里|梦中|从前|幼时/;

const FLASHBACK_RETURN_RE =
  /思绪(?:被拉回|回到现实|收回)|回过神来|回到眼前|拉回现实|梦醒|睁开眼|【回到现在】|\[现实\]/;

export function normalizeParagraphTag(tag: string | undefined): string | undefined {
  if (typeof tag !== 'string') return undefined;
  const cleaned = tag
    .trim()
    .replace(/^\[|\]$/g, '')
    .trim();
  const match = /^[pP](\d+(?:\+\d+)?)$/.exec(cleaned);
  return match ? `P${match[1]}` : cleaned || undefined;
}

export function detectFlashbackParagraphs(
  paragraphs: readonly { text: string }[],
): Array<{ isFlashback: boolean; cues: string[] }> {
  let inExplicitFlashbackBlock = false;
  let lastWasFlashback = false;

  return paragraphs.map((p) => {
    const blockCues: string[] = [];
    for (const pat of FLASHBACK_BLOCK_OPEN_PATTERNS) {
      if (pat.re.test(p.text)) blockCues.push(pat.label);
    }
    const singleCues: string[] = [];
    for (const pat of FLASHBACK_SINGLE_MENTION_PATTERNS) {
      if (pat.re.test(p.text)) singleCues.push(pat.label);
    }
    const returnsNow = FLASHBACK_RETURN_RE.test(p.text);

    if (returnsNow) {
      inExplicitFlashbackBlock = false;
      lastWasFlashback = false;
      return { isFlashback: false, cues: [] };
    }

    if (blockCues.length > 0) {
      inExplicitFlashbackBlock = true;
      lastWasFlashback = true;
      return { isFlashback: true, cues: [...blockCues, ...singleCues] };
    }

    if (singleCues.length > 0) {
      // Single-sentence mention marks ONLY this paragraph unless next paragraph also carries past cues
      lastWasFlashback = true;
      return { isFlashback: true, cues: singleCues };
    }

    if (inExplicitFlashbackBlock || (lastWasFlashback && FLASHBACK_CONTINUATION_RE.test(p.text))) {
      lastWasFlashback = true;
      return { isFlashback: true, cues: ['延续回忆段'] };
    }

    lastWasFlashback = false;
    return { isFlashback: false, cues: [] };
  });
}

export function runPostWritePreprocess(
  chapterText: string,
  chapterId = 'chapter',
  ignoreTerms?: readonly string[],
): PostWritePreprocessResult {
  const rawParagraphs = splitNumberedParagraphs(chapterText);
  const flashbackFlags = detectFlashbackParagraphs(rawParagraphs);

  const paragraphs: NumberedParagraphEntry[] = rawParagraphs.map((p, idx) => {
    const num = idx + 1;
    const tag =
      num <= MAX_PRIMARY_PARAGRAPH_TAG
        ? `P${num}`
        : `P${MAX_PRIMARY_PARAGRAPH_TAG}+${num - MAX_PRIMARY_PARAGRAPH_TAG}`;
    const fb = flashbackFlags[idx]!;
    return {
      tag,
      paragraphIndex: num,
      start: p.start,
      end: p.end,
      line: p.line,
      text: p.text,
      isFlashback: fb.isFlashback,
      flashbackCues: fb.cues,
    };
  });

  const numberedText = paragraphs
    .map((p) => `[${p.tag}${p.isFlashback ? '|FLASHBACK' : ''}] ${p.text}`)
    .join('\n');

  const flashbackParagraphTags = paragraphs.filter((p) => p.isFlashback).map((p) => p.tag);
  const sixDimSlop = scanSixDimAiSlop(chapterText, { chapterId, ignoreTerms });

  return {
    chapterId,
    paragraphs,
    numberedText,
    flashbackParagraphTags,
    sixDimSlop,
  };
}

// ── Step 2 & Step 3 Payloads + Truncation Sentinel ───────────────────────────

export interface CompactWorldPatch {
  axis: WorldPatchAxis;
  subjectId: string;
  path: string;
  op: CompactWorldPatchOp;
  value: unknown;
  summary: string;
  paragraphTag?: string;
  evidenceSceneId?: string;
  epistemicMeta?: EpistemicPatchMeta;
}
export interface CompactForeshadowDelta {
  action: 'plant' | 'advance' | 'payoff';
  label: string;
  detail: string;
  paragraphTag?: string;
}
export interface CompactArcDelta {
  arcKind: 'line' | 'volume' | 'growth' | 'unit';
  arcRef: string;
  action: 'advance' | 'close';
  summary: string;
  grounding?: string;
  unitPhase?: string;
}
export interface CompactTimelineEvent {
  what: string;
  storyTimeDeltaDays?: number;
  paragraphTag?: string;
  isFlashback?: boolean;
}
export interface CompactEmotionDelta {
  dominantMood: string;
  valence: number;
  arousal: number;
  turningPointTag?: string;
}
export type PrimaryExtractionBlockKey =
  | 'worldPatches'
  | 'foreshadowDeltas'
  | 'arcDeltas'
  | 'timelineEvents'
  | 'emotionDelta'
  | 'synopsis';
export type PrimaryExtractionBlockStatus = 'present' | 'missing_stale';
export type PrimaryExtractionBlockStatuses = Record<
  PrimaryExtractionBlockKey,
  PrimaryExtractionBlockStatus
>;
export const PRIMARY_EXTRACTION_BLOCK_KEYS: readonly PrimaryExtractionBlockKey[] = [
  'worldPatches',
  'foreshadowDeltas',
  'arcDeltas',
  'timelineEvents',
  'emotionDelta',
  'synopsis',
] as const;

export interface PrimaryExtractionPayload {
  storyTime: number;
  title: string;
  synopsis: string;
  worldPatches: CompactWorldPatch[];
  foreshadowDeltas: CompactForeshadowDelta[];
  arcDeltas: CompactArcDelta[];
  timelineEvents: CompactTimelineEvent[];
  emotionDelta: CompactEmotionDelta | null;
  blockStatuses: PrimaryExtractionBlockStatuses;
  end: true;
}
export interface EntityCandidateItem {
  name: string;
  type: 'character' | 'location' | 'faction' | 'item' | 'concept';
  summary: string;
  paragraphTag?: string;
}
export interface RelationshipChangeCandidate {
  from: string;
  to: string;
  relation: string;
  changeSummary: string;
  emotionalOpenness?: RelationshipGraph['edges'][number]['emotionalOpenness'];
  paragraphTag?: string;
}
export interface SecondaryEntityPayload {
  entityCandidates: EntityCandidateItem[];
  relationshipChanges: RelationshipChangeCandidate[];
  end: true;
}
export interface SentinelCheckResult {
  complete: boolean;
  reason?: string;
}

export function verifyTruncationSentinel(
  parsed: Record<string, unknown> | null,
  finishReason?: string,
): SentinelCheckResult {
  if (finishReason === 'length' || finishReason === 'max_tokens' || finishReason === 'MAX_TOKENS') {
    return { complete: false, reason: `finishReason=${finishReason} 触发截断保护` };
  }
  if (!parsed || parsed.end !== true) {
    return { complete: false, reason: '缺少末尾截断哨兵 "end": true，拒绝入库半截提取结果' };
  }
  return { complete: true };
}

const VALID_AXES = new Set<WorldPatchAxis>([
  'physical',
  'cognitive',
  'emotional',
  'relational',
  'factional',
]);

function parseCompactEpistemicMeta(raw: unknown): EpistemicPatchMeta | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const normalized =
    typeof obj.acquisitionTier === 'string'
      ? { ...obj, acquisitionTier: obj.acquisitionTier.trim().toUpperCase() }
      : obj;
  const parsed = epistemicPatchMetaSchema.safeParse(normalized);
  return parsed.success ? parsed.data : undefined;
}

export function normalizePrimaryPayload(
  rawObj: Record<string, unknown>,
  fallbackTitle: string,
): PrimaryExtractionPayload {
  const hasWorldPatches =
    Object.hasOwn(rawObj, 'worldPatches') && Array.isArray(rawObj.worldPatches);
  const hasForeshadowDeltas =
    Object.hasOwn(rawObj, 'foreshadowDeltas') && Array.isArray(rawObj.foreshadowDeltas);
  const hasArcDeltas = Object.hasOwn(rawObj, 'arcDeltas') && Array.isArray(rawObj.arcDeltas);
  const hasTimelineEvents =
    Object.hasOwn(rawObj, 'timelineEvents') && Array.isArray(rawObj.timelineEvents);
  const hasEmotionDelta =
    Object.hasOwn(rawObj, 'emotionDelta') &&
    (rawObj.emotionDelta === null ||
      (typeof rawObj.emotionDelta === 'object' && !Array.isArray(rawObj.emotionDelta)));
  const hasSynopsis = Object.hasOwn(rawObj, 'synopsis') && typeof rawObj.synopsis === 'string';
  const blockStatuses: PrimaryExtractionBlockStatuses = {
    worldPatches: hasWorldPatches ? 'present' : 'missing_stale',
    foreshadowDeltas: hasForeshadowDeltas ? 'present' : 'missing_stale',
    arcDeltas: hasArcDeltas ? 'present' : 'missing_stale',
    timelineEvents: hasTimelineEvents ? 'present' : 'missing_stale',
    emotionDelta: hasEmotionDelta ? 'present' : 'missing_stale',
    synopsis: hasSynopsis ? 'present' : 'missing_stale',
  };

  const storyTime =
    typeof rawObj.storyTime === 'number' && Number.isFinite(rawObj.storyTime)
      ? Math.trunc(rawObj.storyTime)
      : 0;
  const title =
    typeof rawObj.title === 'string' && rawObj.title.trim() ? rawObj.title.trim() : fallbackTitle;
  const synopsis = hasSynopsis ? (rawObj.synopsis as string).trim() : '';

  const worldPatches: CompactWorldPatch[] = [];
  if (hasWorldPatches) {
    for (const item of rawObj.worldPatches as unknown[]) {
      if (!item || typeof item !== 'object') continue;
      const r = item as Record<string, unknown>;
      if (typeof r.subjectId !== 'string' || !r.subjectId.trim()) continue;
      if (typeof r.path !== 'string' || !r.path.trim()) continue;
      const normalizedOp = normalizeCompactWorldPatchOp(r.op);
      const epistemicMeta = parseCompactEpistemicMeta(r.epistemicMeta);
      const sid = typeof r.evidenceSceneId === 'string' ? r.evidenceSceneId.trim() : '';
      worldPatches.push({
        axis: VALID_AXES.has(r.axis as WorldPatchAxis) ? (r.axis as WorldPatchAxis) : 'physical',
        subjectId: r.subjectId.trim(),
        path: r.path.trim(),
        op: normalizedOp,
        value: r.value === undefined && normalizedOp === 'remove' ? undefined : (r.value ?? null),
        summary: typeof r.summary === 'string' ? r.summary.trim() : '',
        ...(typeof r.paragraphTag === 'string' ? { paragraphTag: r.paragraphTag.trim() } : {}),
        ...(sid ? { evidenceSceneId: sid } : {}),
        ...(epistemicMeta ? { epistemicMeta } : {}),
      });
    }
  }

  const foreshadowDeltas: CompactForeshadowDelta[] = [];
  if (Array.isArray(rawObj.foreshadowDeltas)) {
    for (const item of rawObj.foreshadowDeltas) {
      if (!item || typeof item !== 'object') continue;
      const r = item as Record<string, unknown>;
      if (typeof r.label !== 'string' || !r.label.trim()) continue;
      foreshadowDeltas.push({
        action:
          r.action === 'plant' || r.action === 'advance' || r.action === 'payoff'
            ? r.action
            : 'advance',
        label: r.label.trim(),
        detail: typeof r.detail === 'string' ? r.detail.trim() : '',
        ...(typeof r.paragraphTag === 'string' ? { paragraphTag: r.paragraphTag.trim() } : {}),
      });
    }
  }

  const timelineEvents: CompactTimelineEvent[] = [];
  if (Array.isArray(rawObj.timelineEvents)) {
    for (const item of rawObj.timelineEvents) {
      if (!item || typeof item !== 'object') continue;
      const r = item as Record<string, unknown>;
      if (typeof r.what !== 'string' || !r.what.trim()) continue;
      timelineEvents.push({
        what: r.what.trim(),
        ...(typeof r.storyTimeDeltaDays === 'number' && Number.isFinite(r.storyTimeDeltaDays)
          ? { storyTimeDeltaDays: r.storyTimeDeltaDays }
          : {}),
        ...(typeof r.paragraphTag === 'string' ? { paragraphTag: r.paragraphTag.trim() } : {}),
        ...(typeof r.isFlashback === 'boolean' ? { isFlashback: r.isFlashback } : {}),
      });
    }
  }

  let emotionDelta: CompactEmotionDelta | null = null;
  if (rawObj.emotionDelta && typeof rawObj.emotionDelta === 'object') {
    const e = rawObj.emotionDelta as Record<string, unknown>;
    if (typeof e.dominantMood === 'string' && e.dominantMood.trim()) {
      emotionDelta = {
        dominantMood: e.dominantMood.trim(),
        valence: typeof e.valence === 'number' && Number.isFinite(e.valence) ? e.valence : 0,
        arousal: typeof e.arousal === 'number' && Number.isFinite(e.arousal) ? e.arousal : 0.5,
        ...(typeof e.turningPointTag === 'string'
          ? { turningPointTag: e.turningPointTag.trim() }
          : {}),
      };
    }
  }

  const arcDeltas: CompactArcDelta[] = [];
  if (hasArcDeltas) {
    for (const item of rawObj.arcDeltas as unknown[]) {
      if (!item || typeof item !== 'object') continue;
      const r = item as Record<string, unknown>;
      const arcKind =
        r.arcKind === 'line' ||
        r.arcKind === 'volume' ||
        r.arcKind === 'growth' ||
        r.arcKind === 'unit'
          ? r.arcKind
          : undefined;
      const arcRef = typeof r.arcRef === 'string' ? r.arcRef.trim() : '';
      const summary = typeof r.summary === 'string' ? r.summary.trim() : '';
      if (!arcKind || !arcRef || !summary) continue;
      const action: CompactArcDelta['action'] = r.action === 'close' ? 'close' : 'advance';
      const grounding = typeof r.grounding === 'string' ? r.grounding.trim() : '';
      const unitPhase = typeof r.unitPhase === 'string' ? r.unitPhase.trim() : '';
      arcDeltas.push({
        arcKind,
        arcRef,
        action,
        summary,
        ...(grounding ? { grounding } : {}),
        ...(unitPhase ? { unitPhase } : {}),
      });
    }
  }

  return {
    storyTime,
    title,
    synopsis,
    worldPatches,
    foreshadowDeltas,
    arcDeltas,
    timelineEvents,
    emotionDelta,
    blockStatuses,
    end: true,
  };
}

function normalizeSecondaryPayload(rawObj: Record<string, unknown>): SecondaryEntityPayload {
  const validTypes = new Set(['character', 'location', 'faction', 'item', 'concept']);
  const entityCandidates: EntityCandidateItem[] = [];
  if (Array.isArray(rawObj.entityCandidates)) {
    for (const item of rawObj.entityCandidates) {
      if (!item || typeof item !== 'object') continue;
      const r = item as Record<string, unknown>;
      if (typeof r.name !== 'string' || !r.name.trim()) continue;
      entityCandidates.push({
        name: r.name.trim(),
        type: validTypes.has(String(r.type)) ? (r.type as EntityCandidateItem['type']) : 'concept',
        summary: typeof r.summary === 'string' ? r.summary.trim() : '',
        ...(typeof r.paragraphTag === 'string' ? { paragraphTag: r.paragraphTag.trim() } : {}),
      });
    }
  }

  const relationshipChanges: RelationshipChangeCandidate[] = [];
  if (Array.isArray(rawObj.relationshipChanges)) {
    for (const item of rawObj.relationshipChanges) {
      if (!item || typeof item !== 'object') continue;
      const r = item as Record<string, unknown>;
      if (typeof r.from !== 'string' || !r.from.trim()) continue;
      if (typeof r.to !== 'string' || !r.to.trim()) continue;
      const rawOpenness =
        typeof r.emotionalOpenness === 'string'
          ? r.emotionalOpenness.trim().toLowerCase()
          : typeof r.emotional_openness === 'string'
            ? r.emotional_openness.trim().toLowerCase()
            : '';
      const emotionalOpenness: RelationshipGraph['edges'][number]['emotionalOpenness'] | undefined =
        rawOpenness === 'open' ||
        rawOpenness === 'guarded' ||
        rawOpenness === 'ajar' ||
        rawOpenness === 'closed'
          ? rawOpenness
          : undefined;
      relationshipChanges.push({
        from: r.from.trim(),
        to: r.to.trim(),
        relation: typeof r.relation === 'string' ? r.relation.trim() : 'related',
        changeSummary: typeof r.changeSummary === 'string' ? r.changeSummary.trim() : '',
        ...(emotionalOpenness ? { emotionalOpenness } : {}),
        ...(typeof r.paragraphTag === 'string' ? { paragraphTag: r.paragraphTag.trim() } : {}),
      });
    }
  }

  return { entityCandidates, relationshipChanges, end: true };
}

// ── Prompts & 4-Step / <=2 LLM Orchestrator ──────────────────────────────────

const EXTRACTION_THINKING_OFF: ThinkingControl = { level: 'off' };

const PRIMARY_EXTRACTION_SYSTEM = [
  '你是 Closure 写后事实与时间线压缩提取器（必成通道 #1）。',
  '严格只基于带段落短编号 [P1..P30] 的本章正文提取：worldPatches、foreshadowDeltas、arcDeltas、emotionDelta、timelineEvents 与 synopsis（无变化时输出空数组 []，严禁省略键名）。',
  '认知轴强门控（axis="cognitive" 的 worldPatches 必填 epistemicMeta，仅据正文填写，严禁编造前提）：acquisitionTier 须取 5 级枚举 ACTOR(亲历行动者)|WITNESS(现场目击)|INFERRED(前提推理)|HEARSAY(他人转述)|RUMOR_FALSE(假消息/流言)；INFERRED 须填 basisFactIds（严禁循环或凭空读心），HEARSAY/RUMOR_FALSE 须填 sourceSubjectId（源头主动编造设局时 RUMOR_FALSE 置 fabricatedBySource:true），隐蔽破绽须填 noticedCue（及 requiresNoticedCue:true），涉职业/专长填 requiresAbilities，可选填 evidenceSceneId 与 targetFactKey。',
  '弧节拍 arcDeltas：每条为 {arcKind:"line|volume|growth|unit", arcRef, action:"advance|close", summary, grounding?(close 必填正文原文句), unitPhase?}，仅登记本章真实推进或闭合的弧。',
  '时间线回忆隔离铁律：凡标注 |FLASHBACK 或属于角色回忆/梦境/倒叙的事件，必须标记 "isFlashback": true 且不得推进主线 storyTimeDeltaDays。',
  '严格只输出一个完整 JSON 对象，末尾必须包含截断哨兵 "end": true。',
].join('\n');

const SECONDARY_ENTITY_SYSTEM = [
  '你是 Closure 写后新实体与角色关系候选提取器（可选并行通道 #2）。',
  '只提取本章新出现或状态显著变化的 entityCandidates 与 relationshipChanges。',
  '严格只输出一个完整 JSON 对象，末尾必须包含截断哨兵 "end": true。',
].join('\n');

export interface CompactKnownEntityHint {
  id: string;
  name: string;
  type?: string;
  aliases?: readonly string[];
}

export interface CompactKnownPromiseHint {
  id: string;
  title: string;
  summary?: string;
}

export interface CompactArcCandidatesHint {
  lines: readonly LineArcCandidate[];
  phases: readonly VolumeArcCandidate[];
  growth: readonly GrowthArcCandidate[];
  units: readonly UnitArcCandidate[];
}

export interface CompactPostWriteInput {
  chapterId: string;
  chapterTitle?: string;
  chapterText: string;
  baseStoryTime?: number;
  ignoreTerms?: readonly string[];
  existingEntities?: readonly CompactKnownEntityHint[];
  existingPromises?: readonly CompactKnownPromiseHint[];
  arcCandidates?: CompactArcCandidatesHint;
  budgetPolicy?: PostWriteBudgetPolicy;
  llmDeps?: Pick<LlmNodeDeps, 'generate' | 'modelRef' | 'fallbacks' | 'signal'>;
}

export interface CompactPostWriteResult {
  ok: boolean;
  llmCallsUsed: 0 | 1 | 2;
  budgetDecision: PostWriteBudgetDecision;
  preprocess: PostWritePreprocessResult;
  primary: PrimaryExtractionPayload | null;
  primaryRepairSteps: SafeJsonNormalizationStep[];
  primaryError?: string;
  secondary: SecondaryEntityPayload | null;
  secondaryRepairSteps: SafeJsonNormalizationStep[];
  entityChannelDegraded: boolean;
  entityChannelError?: string;
  staleBlocks: Array<PrimaryExtractionBlockKey | 'entityChannel'>;
  mainTimelineEvents: CompactTimelineEvent[];
  flashbackEvents: CompactTimelineEvent[];
  effectiveStoryTime: number;
  artifacts: Record<string, unknown>;
}

export async function runCompactPostWritePipeline(
  input: CompactPostWriteInput,
): Promise<CompactPostWriteResult> {
  const budgetPolicy: PostWriteBudgetPolicy = input.budgetPolicy ?? { mode: 'auto-with-budget' };
  const baseStoryTime = input.baseStoryTime ?? 0;
  const fallbackTitle = input.chapterTitle?.trim() || input.chapterId;

  const preprocess = runPostWritePreprocess(input.chapterText, input.chapterId, input.ignoreTerms);
  const budgetDecision = evaluatePostWriteBudgetGate(budgetPolicy, input.chapterText);

  if (!budgetDecision.shouldRunLlm || !input.llmDeps?.generate) {
    return {
      ok: true,
      llmCallsUsed: 0,
      budgetDecision,
      preprocess,
      primary: null,
      primaryRepairSteps: [],
      secondary: null,
      secondaryRepairSteps: [],
      entityChannelDegraded: false,
      staleBlocks: [],
      mainTimelineEvents: [],
      flashbackEvents: [],
      effectiveStoryTime: baseStoryTime,
      artifacts: {
        compact_post_write_report: {
          mode: budgetDecision.mode,
          decision: budgetDecision.decision,
          llmCallsUsed: 0,
          sixDimSlop: preprocess.sixDimSlop,
          flashbackParagraphTags: preprocess.flashbackParagraphTags,
        },
      },
    };
  }

  const generate: GenerateFn = input.llmDeps.generate;
  const abortSignal = input.llmDeps.signal ?? new AbortController().signal;
  const callOpts = {
    ...(input.llmDeps.modelRef ? { modelRef: input.llmDeps.modelRef } : {}),
    ...(input.llmDeps.fallbacks?.length ? { fallbacks: input.llmDeps.fallbacks } : {}),
    thinking: EXTRACTION_THINKING_OFF,
    taskType: 'extraction',
  };

  const entityCatalogBlock =
    Array.isArray(input.existingEntities) && input.existingEntities.length > 0
      ? [
          '【既有实体ID表（复用已有 id 作为 subjectId/entityCandidates.id，严禁臆造重复ID）】',
          ...input.existingEntities.slice(0, 40).map((e) => {
            const aliasPart =
              e.aliases && e.aliases.length > 0
                ? ` | aliases=${e.aliases.slice(0, 6).join('/')}`
                : '';
            return `- id=${e.id} | name=${e.name}${e.type ? ` | type=${e.type}` : ''}${aliasPart}`;
          }),
        ].join('\n')
      : '';

  const promiseCatalogBlock =
    Array.isArray(input.existingPromises) && input.existingPromises.length > 0
      ? [
          '【既有活跃伏笔/承诺ID表（foreshadowDeltas 优先复用已有 id/title）】',
          ...input.existingPromises.slice(0, 30).map((p) => {
            const sumPart = p.summary ? ` | ${p.summary.slice(0, 60)}` : '';
            return `- id=${p.id} | title=${p.title}${sumPart}`;
          }),
        ].join('\n')
      : '';

  const arcCatalogLines: string[] = [];
  if (input.arcCandidates) {
    for (const l of input.arcCandidates.lines.slice(0, 15)) {
      arcCatalogLines.push(`- [line] arcRef=${l.id} | name=${l.name}`);
    }
    for (const p of input.arcCandidates.phases.slice(0, 10)) {
      arcCatalogLines.push(`- [volume] arcRef=${p.id} | title=${p.title}`);
    }
    for (const g of input.arcCandidates.growth.slice(0, 15)) {
      arcCatalogLines.push(`- [growth] arcRef=growth:${g.characterId} | name=${g.name}`);
    }
    for (const u of input.arcCandidates.units.slice(0, 10)) {
      arcCatalogLines.push(`- [unit] arcRef=${u.id} | title=${u.title}`);
    }
  }
  const arcCatalogBlock =
    arcCatalogLines.length > 0
      ? ['【既有弧候选表（arcDeltas 仅使用以下 arcRef）】', ...arcCatalogLines].join('\n')
      : '';

  const userPayload = [
    `章节ID：${input.chapterId}`,
    `章题：${fallbackTitle}`,
    `当前基线 storyTime：${baseStoryTime}`,
    preprocess.flashbackParagraphTags.length > 0
      ? `系统预标回忆段落（必须隔离主时间线）：${preprocess.flashbackParagraphTags.join(', ')}`
      : '系统预标回忆段落：无',
    ...(entityCatalogBlock ? ['', entityCatalogBlock] : []),
    ...(promiseCatalogBlock ? ['', promiseCatalogBlock] : []),
    ...(arcCatalogBlock ? ['', arcCatalogBlock] : []),
    '【认知轴 epistemicMeta 字段约束】axis="cognitive" 的 patch 须附 epistemicMeta:{acquisitionTier:"ACTOR|WITNESS|INFERRED|HEARSAY|RUMOR_FALSE",requiresAbilities?,noticedCue?,requiresNoticedCue?,basisFactIds?,sourceSubjectId?,fabricatedBySource?,targetFactKey?} 与可选 evidenceSceneId。',
    '',
    '【带段落短编号的章节正文】',
    preprocess.numberedText,
  ].join('\n');

  let llmCallsUsed: 0 | 1 | 2 = 0;

  const runPrimary = async () => {
    llmCallsUsed = (llmCallsUsed + 1) as 1 | 2;
    try {
      const res = await generate(
        [{ id: randomUUID(), role: 'user', content: userPayload, createdAt: Date.now() }],
        PRIMARY_EXTRACTION_SYSTEM,
        [],
        abortSignal,
        callOpts,
      );
      const envelope = normalizeCreativeJsonEnvelope<Record<string, unknown>>(res.content ?? '', {
        root: 'object',
        maxChars: 240_000,
      });
      if (!envelope.ok || !envelope.value) {
        return {
          payload: null as PrimaryExtractionPayload | null,
          steps: envelope.steps,
          error: envelope.issues[0]?.message ?? '必成通道 JSON 解析失败',
        };
      }
      const sentinel = verifyTruncationSentinel(envelope.value, res.finishReason);
      if (!sentinel.complete) {
        return {
          payload: null as PrimaryExtractionPayload | null,
          steps: envelope.steps,
          error: sentinel.reason,
        };
      }
      return {
        payload: normalizePrimaryPayload(envelope.value, fallbackTitle),
        steps: envelope.steps,
        error: undefined as string | undefined,
      };
    } catch (err) {
      if (isAbortError(err)) throw err;
      return {
        payload: null as PrimaryExtractionPayload | null,
        steps: [] as SafeJsonNormalizationStep[],
        error: err instanceof Error ? err.message : String(err),
      };
    }
  };

  const runSecondary = async () => {
    if (budgetDecision.allowedLlmCalls < 2) {
      return {
        payload: null as SecondaryEntityPayload | null,
        steps: [] as SafeJsonNormalizationStep[],
        degraded: true,
        error: '预算门收敛为单通道，跳过实体候选并行通道。',
      };
    }
    llmCallsUsed = (llmCallsUsed + 1) as 1 | 2;
    try {
      const res = await generate(
        [{ id: randomUUID(), role: 'user', content: userPayload, createdAt: Date.now() }],
        SECONDARY_ENTITY_SYSTEM,
        [],
        abortSignal,
        callOpts,
      );
      const envelope = normalizeCreativeJsonEnvelope<Record<string, unknown>>(res.content ?? '', {
        root: 'object',
        maxChars: 160_000,
      });
      if (!envelope.ok || !envelope.value) {
        return {
          payload: null as SecondaryEntityPayload | null,
          steps: envelope.steps,
          degraded: true,
          error: envelope.issues[0]?.message ?? '实体关系通道 JSON 解析失败（已降级）',
        };
      }
      const sentinel = verifyTruncationSentinel(envelope.value, res.finishReason);
      if (!sentinel.complete) {
        return {
          payload: null as SecondaryEntityPayload | null,
          steps: envelope.steps,
          degraded: true,
          error: `${sentinel.reason}（已优雅降级）`,
        };
      }
      return {
        payload: normalizeSecondaryPayload(envelope.value),
        steps: envelope.steps,
        degraded: false,
        error: undefined as string | undefined,
      };
    } catch (err) {
      if (isAbortError(err)) throw err;
      return {
        payload: null as SecondaryEntityPayload | null,
        steps: [] as SafeJsonNormalizationStep[],
        degraded: true,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  };

  const [primaryOutcome, secondaryOutcome] = await Promise.all([runPrimary(), runSecondary()]);

  const flashbackSet = new Set(preprocess.flashbackParagraphTags);
  const mainTimelineEvents: CompactTimelineEvent[] = [];
  const flashbackEvents: CompactTimelineEvent[] = [];

  for (const ev of primaryOutcome.payload?.timelineEvents ?? []) {
    const normTag = normalizeParagraphTag(ev.paragraphTag);
    const isolated = ev.isFlashback === true || (normTag ? flashbackSet.has(normTag) : false);
    if (isolated) {
      flashbackEvents.push({
        ...ev,
        ...(normTag ? { paragraphTag: normTag } : {}),
        isFlashback: true,
        storyTimeDeltaDays: 0,
      });
    } else {
      mainTimelineEvents.push({
        ...ev,
        ...(normTag ? { paragraphTag: normTag } : {}),
        isFlashback: false,
      });
    }
  }

  // Isolate flashback-tagged world patches so past memories never overwrite present world state
  const mainWorldPatches: CompactWorldPatch[] = [];
  const isolatedFlashbackPatches: CompactWorldPatch[] = [];
  for (const patch of primaryOutcome.payload?.worldPatches ?? []) {
    const normTag = normalizeParagraphTag(patch.paragraphTag);
    if (normTag && flashbackSet.has(normTag)) {
      isolatedFlashbackPatches.push({ ...patch, paragraphTag: normTag });
    } else {
      mainWorldPatches.push(normTag ? { ...patch, paragraphTag: normTag } : patch);
    }
  }

  const mainDeltaDays = mainTimelineEvents.reduce(
    (sum, ev) =>
      sum +
      (typeof ev.storyTimeDeltaDays === 'number' && Number.isFinite(ev.storyTimeDeltaDays)
        ? Math.max(0, ev.storyTimeDeltaDays)
        : 0),
    0,
  );
  // Never allow unisolated LLM storyTime to jump past baseStoryTime + verified main timeline deltas
  const effectiveStoryTime =
    primaryOutcome.payload !== null
      ? Math.max(baseStoryTime, baseStoryTime + Math.max(0, mainDeltaDays))
      : baseStoryTime;

  const ok = primaryOutcome.payload !== null;
  const secondaryFailed = secondaryOutcome.degraded && budgetDecision.allowedLlmCalls >= 2;
  const staleBlocks: Array<PrimaryExtractionBlockKey | 'entityChannel'> = primaryOutcome.payload
    ? PRIMARY_EXTRACTION_BLOCK_KEYS.filter(
        (key) => primaryOutcome.payload!.blockStatuses[key] === 'missing_stale',
      )
    : [...PRIMARY_EXTRACTION_BLOCK_KEYS];
  if (secondaryFailed) {
    staleBlocks.push('entityChannel');
  }
  const artifacts: Record<string, unknown> = {
    compact_post_write_report: {
      ok,
      mode: budgetDecision.mode,
      decision: budgetDecision.decision,
      autoApplyAllowed: budgetDecision.autoApplyAllowed,
      llmCallsUsed,
      primaryRepairSteps: primaryOutcome.steps,
      entityChannelDegraded: secondaryOutcome.degraded,
      ...(secondaryOutcome.error ? { entityChannelError: secondaryOutcome.error } : {}),
      ...(primaryOutcome.error ? { primaryError: primaryOutcome.error } : {}),
      ...(primaryOutcome.payload ? { blockStatuses: primaryOutcome.payload.blockStatuses } : {}),
      staleBlocks,
      effectiveStoryTime,
      flashbackCount: flashbackEvents.length,
      isolatedFlashbackPatchCount: isolatedFlashbackPatches.length,
      sixDimSlop: preprocess.sixDimSlop,
    },
    ...(primaryOutcome.payload
      ? {
          chapter_summary: {
            chapterId: input.chapterId,
            title: primaryOutcome.payload.title,
            synopsis: primaryOutcome.payload.synopsis,
            storyTime: effectiveStoryTime,
          },
          'world_state.events': {
            storyTime: effectiveStoryTime,
            patches: mainWorldPatches,
            isolatedFlashbackPatches,
            autoApplyAllowed: budgetDecision.autoApplyAllowed,
          },
          'story.sync': {
            chapterId: input.chapterId,
            summary: primaryOutcome.payload.synopsis,
            foreshadowDeltas: primaryOutcome.payload.foreshadowDeltas,
            entityCandidates: secondaryOutcome.payload?.entityCandidates ?? [],
            relationshipChanges: secondaryOutcome.payload?.relationshipChanges ?? [],
            entityChannelDegraded: secondaryOutcome.degraded,
            autoApplyAllowed: budgetDecision.autoApplyAllowed,
          },
        }
      : {}),
  };

  return {
    ok,
    llmCallsUsed,
    budgetDecision,
    preprocess,
    primary: primaryOutcome.payload,
    primaryRepairSteps: primaryOutcome.steps,
    ...(primaryOutcome.error ? { primaryError: primaryOutcome.error } : {}),
    secondary: secondaryOutcome.payload,
    secondaryRepairSteps: secondaryOutcome.steps,
    entityChannelDegraded: secondaryOutcome.degraded,
    ...(secondaryOutcome.error ? { entityChannelError: secondaryOutcome.error } : {}),
    staleBlocks,
    mainTimelineEvents,
    flashbackEvents,
    effectiveStoryTime,
    artifacts,
  };
}

// ── Chain Node Adapter for Steps 7 & 8 ───────────────────────────────────────

const POST_WRITE_EXTRACT_CONTRACT: ReusableAgentNodeContract = {
  nodeId: 'post-write-extract',
  displayName: 'Compact Post-Write Extract (<=2 LLM)',
  inputSchemaName: 'draftOutputSchema',
  outputSchemaName: 'compactPostWriteExtract',
  requiredArtifactKeys: ['draft.initial'],
  producedArtifactKeys: ['compact_post_write_raw'],
  sideEffects: ['call_model'],
};

const POST_WRITE_SETTLE_CONTRACT: ReusableAgentNodeContract = {
  nodeId: 'post-write-settle',
  displayName: 'Compact Post-Write Settle (0-LLM)',
  inputSchemaName: 'compactPostWriteExtract',
  outputSchemaName: 'compactPostWriteReport',
  requiredArtifactKeys: ['compact_post_write_raw'],
  producedArtifactKeys: ['compact_post_write_report'],
  sideEffects: [],
};

export interface CompactPostWriteNodeDeps {
  llmDeps?: Pick<LlmNodeDeps, 'generate' | 'modelRef' | 'fallbacks' | 'signal'>;
  budgetPolicy?: PostWriteBudgetPolicy;
  writeWorldEvents?: WorldWriter;
  publishWorldGeneration?: WorldGenerationPublisher;
  baseStoryTime?: number;
  projectPath?: string;
  sessionId?: string;
  nativeTurnReference?: NativeTurnReference;
  proposeAtlasSync?: (
    candidate: AtlasSyncCandidate,
    workspaceRevision: number,
  ) => Promise<void> | void;
  autoReflowAtlasSync?: PostAcceptAtlasAutoReflowHandler;
  reviewAtlasSync?: AtlasPostWriteSemanticReviewCallback;
  reconcileUndercurrentManifestation?: UndercurrentManifestationReconciler;
  scheduleWorldSimTick?: WorldSimTickScheduler;
  onNodeDelta?: (data: {
    nodeId: string;
    role: string;
    phase?: string;
    channel?: 'text' | 'reasoning';
    messageId: string;
    delta: string;
  }) => void;
  fieldVersions?: Partial<Record<CreativeFieldKey, number>>;
}

function projectSnapshotOf(run: RunSnapshot): Record<string, unknown> | undefined {
  const s = run.artifacts['native_chapter_project_snapshot'];
  return s && typeof s === 'object' && !Array.isArray(s)
    ? (s as Record<string, unknown>)
    : undefined;
}

function collectKnownEntitiesForCompactExtract(
  run: RunSnapshot,
  allowAdult: boolean,
): CompactKnownEntityHint[] {
  const snapshot = projectSnapshotOf(run);
  const rawCards = Array.isArray(run.artifacts['asset_cards'])
    ? run.artifacts['asset_cards']
    : Array.isArray(snapshot?.asset_cards)
      ? snapshot.asset_cards
      : [];
  const out: CompactKnownEntityHint[] = [];
  for (const item of rawCards) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    if (!allowAdult && isAdultOnlyAssetCard(item)) continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === 'string' ? rec.id.trim() : '';
    const name = typeof rec.name === 'string' ? rec.name.trim() : '';
    if (!id || !name) continue;
    const aliases = collectAssetCardAliases(item);
    out.push({
      id,
      name,
      ...(typeof rec.type === 'string' && rec.type.trim() ? { type: rec.type.trim() } : {}),
      ...(aliases.length > 0 ? { aliases } : {}),
    });
  }
  return out;
}

function collectActivePromisesForCompactExtract(
  run: RunSnapshot,
  allowAdult: boolean,
): CompactKnownPromiseHint[] {
  const snapshot = projectSnapshotOf(run);
  const rawRegistry = (run.artifacts['promise_registry'] ?? snapshot?.promise_registry) as
    | { promises?: unknown[] }
    | unknown[]
    | undefined;
  const list = Array.isArray(rawRegistry)
    ? rawRegistry
    : rawRegistry && typeof rawRegistry === 'object' && Array.isArray(rawRegistry.promises)
      ? rawRegistry.promises
      : [];
  const out: CompactKnownPromiseHint[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (rec.archived === true || rec.status === 'abandoned' || rec.status === 'fulfilled') continue;
    if (
      !allowAdult &&
      (rec.adultOnly === true ||
        rec.rating_scope === 'adult_only' ||
        rec.ratingScope === 'adult_only')
    ) {
      continue;
    }
    const id = typeof rec.id === 'string' ? rec.id.trim() : '';
    const title = typeof rec.title === 'string' ? rec.title.trim() : '';
    if (!id || !title) continue;
    out.push({
      id,
      title,
      ...(typeof rec.summary === 'string' && rec.summary.trim()
        ? { summary: rec.summary.trim() }
        : {}),
    });
  }
  return out;
}

function resolveCompactSettleToolContext(
  run: RunSnapshot,
  deps: CompactPostWriteNodeDeps,
): ToolContext | null {
  const operation = currentNativeChapterOperation();
  if (operation && operation.projectPath === (deps.projectPath ?? run.projectPath)) {
    return operation.readToolContext();
  }
  const projectPath = deps.projectPath ?? run.projectPath;
  const scope = currentChainNodeScope();
  const sessionId = deps.sessionId ?? scope?.effectSessionId ?? scope?.parentSessionId ?? '';
  if (!projectPath) return null;
  return {
    projectPath,
    sessionId,
    abort: deps.llmDeps?.signal ?? new AbortController().signal,
  };
}

type DraftArtifact = { text?: string; title?: string; chapterId?: string };
const draftArtifactOf = (run: RunSnapshot): DraftArtifact | undefined =>
  (run.artifacts['draft.initial'] ??
    run.artifacts['draft.final'] ??
    run.artifacts['draft.revised']) as DraftArtifact | undefined;

export function buildCompactPostWriteNodes(deps: CompactPostWriteNodeDeps): ChainNodeDef[] {
  const extractNode: AgentNode = {
    contract: POST_WRITE_EXTRACT_CONTRACT,
    async run(input: NodeRunInput): Promise<NodeResult> {
      const run: RunSnapshot = input.run;
      const draft = draftArtifactOf(run);
      const episodeId = resolveEpisodeId(run.artifacts['chapter_brief_input']);
      const chapterId = draft?.chapterId || episodeId || 'chapter';
      const policyFromArtifact = run.artifacts['post_write_budget_policy'] as
        | PostWriteBudgetPolicy
        | undefined;
      const baseStoryTime = resolveCompactBaseStoryTime(run, episodeId, deps.baseStoryTime);
      const resolvedProjectPath = deps.projectPath ?? run.projectPath;
      const allowAdult = resolveStorySyncAllowAdult(resolvedProjectPath, episodeId, {
        artifacts: run.artifacts,
      });
      const existingEntities = collectKnownEntitiesForCompactExtract(run, allowAdult);
      const existingPromises = collectActivePromisesForCompactExtract(run, allowAdult);
      const arcLines = extractLineArcCandidates(
        run.artifacts['scene_graph'] as SceneGraph | undefined,
      );
      const arcPhases = extractVolumeArcCandidates(run.artifacts['outline_phases']);
      const visibleAssetCards = Array.isArray(run.artifacts['asset_cards'])
        ? run.artifacts['asset_cards'].filter((c) => allowAdult || !isAdultOnlyAssetCard(c))
        : [];
      const arcGrowth = extractGrowthArcCandidates(visibleAssetCards);
      const arcUnits = extractUnitArcCandidates({
        outlineV2: run.artifacts['outline_v2'],
        outlinePhases: run.artifacts['outline_phases'],
        storyUnits: run.artifacts['story_units'],
        episodeOutlines: run.artifacts['episode_outlines'],
        episodeId,
      });
      const hasArcCandidates =
        arcLines.length > 0 || arcPhases.length > 0 || arcGrowth.length > 0 || arcUnits.length > 0;
      const result = await runCompactPostWritePipeline({
        chapterId,
        chapterTitle: draft?.title,
        chapterText: typeof draft?.text === 'string' ? draft.text : '',
        baseStoryTime,
        ...(existingEntities.length > 0 ? { existingEntities } : {}),
        ...(existingPromises.length > 0 ? { existingPromises } : {}),
        ...(hasArcCandidates
          ? {
              arcCandidates: {
                lines: arcLines,
                phases: arcPhases,
                growth: arcGrowth,
                units: arcUnits,
              },
            }
          : {}),
        budgetPolicy: policyFromArtifact ?? deps.budgetPolicy,
        llmDeps: deps.llmDeps,
      });
      return { stateKey: 'compact_post_write_raw', artifact: result };
    },
  };

  const settleNode: AgentNode = {
    contract: POST_WRITE_SETTLE_CONTRACT,
    async run(input: NodeRunInput): Promise<NodeResult> {
      const { run } = input;
      const raw = run.artifacts['compact_post_write_raw'] as CompactPostWriteResult | undefined;
      if (!raw) {
        return {
          stateKey: 'compact_post_write_report',
          artifact: { ok: false, error: 'compact_post_write_raw missing' },
        };
      }
      const episodeId = resolveEpisodeId(run.artifacts['chapter_brief_input']);
      const draft = draftArtifactOf(run);
      const chapterId = draft?.chapterId || episodeId || 'chapter';
      const resolvedProjectPath = deps.projectPath ?? run.projectPath;
      const allowAdult = resolveStorySyncAllowAdult(resolvedProjectPath, episodeId, {
        artifacts: run.artifacts,
      });
      if (
        raw.artifacts['chapter_summary'] &&
        raw.primary?.blockStatuses?.synopsis !== 'missing_stale'
      ) {
        run.artifacts['chapter_summary'] = raw.artifacts['chapter_summary'];
      }
      const settleToolCtx = resolveCompactSettleToolContext(run, deps);
      const settlementSummary: Record<string, unknown> = {};
      const effectiveTitle = raw.primary?.title || draft?.title || chapterId;

      const driftCtx = { input, raw, deps, episodeId, settleToolCtx, settlementSummary };
      const { writeErrors, generationSummary } = await settleCompactWorldAndRelations({
        run,
        raw,
        deps,
        episodeId,
        chapterId,
        effectiveTitle,
        draftText: draft?.text,
        settlementSummary,
      });
      await settleCompactEmotionSummaryDrift({ ...driftCtx, phase: 'emotion' });
      await settleCompactPromises({
        run,
        raw,
        episodeId,
        settleToolCtx,
        knownPromises: collectActivePromisesForCompactExtract(run, allowAdult),
        settlementSummary,
      });
      await settleCompactArcs({
        run,
        raw,
        episodeId,
        resolvedProjectPath,
        allowAdult,
        signal: deps.llmDeps?.signal,
        settlementSummary,
      });
      await settleCompactEmotionSummaryDrift({ ...driftCtx, phase: 'summary_and_drift' });
      await settleCompactMentionsAndStorySync({
        input,
        raw,
        deps,
        episodeId,
        chapterId,
        effectiveTitle,
        draftText: draft?.text,
        resolvedProjectPath,
        allowAdult,
        settlementSummary,
      });
      await settleCompactFeedbackAndEvolution({
        input,
        episodeId,
        chapterId,
        draftText: draft?.text,
        allowAdult,
        settleToolCtx,
        settlementSummary,
      });

      const reportBase = (raw.artifacts['compact_post_write_report'] ?? {}) as Record<
        string,
        unknown
      >;
      const mirrorKeys = [
        'story.sync',
        'world_state.events',
        'emotion_verify_result',
        'promise_emergence',
        'arc_emergence',
        'chapter_summary_result',
        'storytime_drift',
        'mention_signals',
        'mention_ledger_rows',
        'feedback_ledger',
      ] as const;
      const settledArtifacts: Record<string, unknown> = { ...raw.artifacts };
      for (const key of mirrorKeys) {
        if (run.artifacts[key]) settledArtifacts[key] = run.artifacts[key];
      }
      return {
        stateKey: 'compact_post_write_report',
        artifact: {
          ...reportBase,
          ...(writeErrors.length > 0 ? { worldWriteErrors: writeErrors } : {}),
          ...(generationSummary ? { worldGeneration: generationSummary } : {}),
          ...(Object.keys(settlementSummary).length > 0 ? { settlementSummary } : {}),
          settledArtifacts,
        },
      };
    },
  };

  return [
    { id: 'post-write-extract', node: extractNode },
    { id: 'post-write-settle', node: settleNode },
  ];
}
