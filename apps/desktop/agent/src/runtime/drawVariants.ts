import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import type { EffectiveRatingTrack } from '@closure/shared-contracts';
import {
  doesEffectiveRatingTrackAllowAdult,
  foldPathForDenyOrKey,
  splitChapterFrontmatter,
  stripLeadingFrontmatter,
} from '@closure/shared-contracts';
import {
  OPENING_ARENA_DEFAULT_DIRECTIONS,
  SCENARIO_PIVOT_DEFAULT_DIRECTIONS,
  parseAndVerifyNextBeatCards,
  verifyNextBeatCardCharacters,
  type DrawVariantDirection,
  type KnownCharacterWhitelistEntry,
  type NextBeatCardCandidate,
} from './drawVariantPresetsAndBeatCards';
export {
  OPENING_ARENA_DEFAULT_DIRECTIONS,
  SCENARIO_PIVOT_DEFAULT_DIRECTIONS,
  parseAndVerifyNextBeatCards,
  verifyNextBeatCardCharacters,
  type DrawVariantDirection,
  type KnownCharacterWhitelistEntry,
  type NextBeatCardCandidate,
};
import { computeLiteraryStylometrics } from '../lint/aiSlopSixDimDetector';
import { fitBradleyTerryScores, rankProseVariantsArena } from '../prose/pairwiseBradleyTerry';
import type { BradleyTerryComparisonEdge, ProseJudgeLlmRunner } from '../prose/types';
import { stripStructuredRestrictedBlocks } from '../writing-rules/dualTrackCanonIsolation';
import { isAuthorizedExecutionMode, type SessionPermissionMode } from './toolPolicy';

/**
 * Wave 19B-2 Opening Arena & Scenario/Staging Pivot Multi-Candidate Scheduler:
 * - 2–10 variants (default 5 in `opening`, 3 in `scenario_pivot`), bounded concurrency (default 3), real AbortSignal,
 * - Grounded Tier S+D context + cross-variant anti-cliché blacklist, Bradley-Terry blind ranking + Ch1–3 signing rubric,
 * - Enforces `00000` sandbox, `EffectiveRatingTrack` Fail-Closed isolation, project ownership, CAS & single-commit.
 */
export const MIN_DRAW_VARIANTS = 2;
export const MAX_DRAW_VARIANTS = 10;
export const DEFAULT_OPENING_ARENA_VARIANTS = 5;
export const DEFAULT_DRAW_MAX_CONCURRENCY = 3;
const MAX_DRAW_SESSIONS = 32;

export type DrawVariantMode = 'standard' | 'opening' | 'scenario_pivot' | 'next_beat_cards';
export type OpeningStrategyId =
  | 'hook_first'
  | 'atmosphere_immersion'
  | 'conflict_in_media_res'
  | 'golden_finger_immediate'
  | 'character_voice_contrast';
export type ScenarioPivotParadigmId =
  | 'paradigm_a_cadence_freeze'
  | 'paradigm_b_spatial_symbolism'
  | 'paradigm_c_causal_montage';
export type ScenarioDirectorConstraintId =
  | 'lower_volume_undercurrent'
  | 'zero_psych_pure_action'
  | 'foil_noise_buffer'
  | 'moving_stage';

export type DrawVariantsErrorCode =
  | 'invalid-variant-count'
  | 'duplicate-direction-id'
  | 'showcase-sandbox-readonly'
  | 'rating-track-blocked'
  | 'permission-denied'
  | 'project-mismatch'
  | 'draw-session-not-found'
  | 'variant-not-found'
  | 'already-committed'
  | 'commit-in-progress'
  | 'invalid-target-path'
  | 'cas-hash-mismatch';

export class DrawVariantsError extends Error {
  readonly code: DrawVariantsErrorCode;
  constructor(code: DrawVariantsErrorCode, message: string) {
    super(message);
    this.name = 'DrawVariantsError';
    this.code = code;
  }
}

export const SCENARIO_DIRECTOR_CONSTRAINT_PRESETS: Readonly<
  Record<
    ScenarioDirectorConstraintId,
    {
      readonly id: ScenarioDirectorConstraintId;
      readonly label: string;
      readonly directive: string;
    }
  >
> = Object.freeze({
  lower_volume_undercurrent: {
    id: 'lower_volume_undercurrent',
    label: '降音量暗流',
    directive:
      '导演约束【降音量暗流】：禁止高声嘶吼与直白摊牌，冲突全部压低音量藏进礼节客套、停顿与细微动作。',
  },
  zero_psych_pure_action: {
    id: 'zero_psych_pure_action',
    label: '零心理纯动作',
    directive:
      '导演约束【零心理纯动作】：严禁直接写“心想/感到/意识到”等心理剖析，情绪与算计全部外化为动作、道具与对白。',
  },
  foil_noise_buffer: {
    id: 'foil_noise_buffer',
    label: '配角杂音垫场',
    directive:
      '导演约束【配角杂音垫场】：引入一名不知情的旁观配角或市井杂音穿插打断，用错位缓冲拉紧核心双方暗流。',
  },
  moving_stage: {
    id: 'moving_stage',
    label: '移动舞台',
    directive:
      '导演约束【移动舞台】：人物不得原地站桩对话，必须在步行、乘车、换场或劳作的持续物理位移中完成极性反转。',
  },
});

export const DEFAULT_OPENING_ANTI_CLICHE_BLACKLIST: readonly string[] = Object.freeze([
  '睁开眼发现自己穿越',
  '天空一声巨响',
  '空气仿佛凝固',
  '嘴角微微上扬',
  '瞳孔骤缩',
  '深吸一口气',
  '眼中闪过一丝不易察觉',
  '仿佛有一股无形的力量',
]);

export interface DrawVariantMetrics {
  readonly charCount: number;
  readonly paragraphCount: number;
  readonly dialogueRatio: number;
  readonly avgSentenceLength: number;
  readonly sentenceLengthStdDev: number;
  readonly lexicalDiversity: number;
}
export interface DrawVariantDiffSummary {
  readonly addedLines: number;
  readonly removedLines: number;
  readonly unchangedLines: number;
  readonly charDelta: number;
  readonly previewLines: readonly string[];
}
export interface DrawVariantCandidate {
  readonly variantId: string;
  readonly index: number;
  readonly label: string;
  readonly stylePrompt: string;
  readonly status: 'ok' | 'error';
  readonly text: string;
  readonly contentSha256: string;
  readonly latencyMs: number;
  readonly metrics: DrawVariantMetrics;
  readonly diffFromBaseline?: DrawVariantDiffSummary;
  readonly blindRank?: number;
  readonly bradleyTerryScore?: number;
  readonly signingScore?: number;
  readonly signingHighlights?: readonly string[];
  readonly error?: string;
}
export interface DrawVariantsArenaRankingSummary {
  readonly method: 'llm_bradley_terry' | 'l1_deterministic_bradley_terry';
  readonly rankedVariantIds: readonly string[];
  readonly scores: ReadonlyArray<{
    readonly variantId: string;
    readonly rank: number;
    readonly bradleyTerryScore: number;
    readonly signingScore: number;
    readonly l1Penalty: number;
  }>;
}
export interface DrawVariantProgressEvent {
  readonly drawSessionId: string;
  readonly variantId: string;
  readonly index: number;
  readonly total: number;
  readonly completedCount: number;
  readonly status: 'started' | 'ok' | 'error';
  readonly candidate?: DrawVariantCandidate;
}
export interface DrawVariantsSession {
  readonly drawSessionId: string;
  readonly projectPath: string;
  readonly targetChapterId?: string;
  readonly mode?: DrawVariantMode;
  readonly directorConstraints?: readonly ScenarioDirectorConstraintId[];
  readonly antiClicheBlacklist?: readonly string[];
  readonly groundedContextTokens?: number;
  readonly basePrompt?: string;
  readonly baselineText?: string;
  readonly directions?: readonly DrawVariantDirection[];
  readonly requireAdultTrack?: boolean;
  readonly effectiveRatingTrack: EffectiveRatingTrack;
  readonly baselineHash?: string;
  readonly variants: readonly DrawVariantCandidate[];
  readonly pairwiseDivergence: ReadonlyArray<{
    readonly leftId: string;
    readonly rightId: string;
    readonly jaccardDistance: number;
  }>;
  readonly arenaRanking?: DrawVariantsArenaRankingSummary;
  readonly nextBeatCards?: readonly NextBeatCardCandidate[];
  readonly createdAt: number;
  committed: boolean;
  winnerVariantId?: string;
  committedAt?: number;
}

export type VariantGeneratorFn = (input: {
  readonly variantId: string;
  readonly index: number;
  readonly direction: DrawVariantDirection;
  readonly basePrompt: string;
  readonly baselineText?: string;
  readonly effectiveRatingTrack: EffectiveRatingTrack;
  readonly mode?: DrawVariantMode;
  readonly groundedContext?: string;
  readonly antiClicheBlacklist?: readonly string[];
  readonly peerDirections?: readonly { readonly id?: string; readonly label: string }[];
  readonly directorConstraints?: readonly ScenarioDirectorConstraintId[];
  readonly abort: AbortSignal;
}) => Promise<string>;

export interface DrawVariantsRunPersistence {
  save(session: DrawVariantsSession): Promise<void> | void;
  load(
    drawSessionId: string,
    projectPath?: string,
  ): Promise<DrawVariantsSession | undefined> | DrawVariantsSession | undefined;
  delete?(drawSessionId: string, projectPath?: string): Promise<void> | void;
}
export interface RunDrawVariantsInput {
  readonly projectPath: string;
  readonly targetChapterId?: string;
  readonly mode?: DrawVariantMode;
  readonly variantCount?: number;
  readonly directorConstraints?: readonly ScenarioDirectorConstraintId[];
  readonly antiClicheBlacklist?: readonly string[];
  readonly groundedContext?: string;
  readonly groundedContextTokens?: number;
  readonly basePrompt: string;
  readonly baselineText?: string;
  readonly directions?: readonly DrawVariantDirection[];
  readonly generator: VariantGeneratorFn;
  readonly judgeLlmRunner?: ProseJudgeLlmRunner;
  readonly maxConcurrency?: number;
  readonly onVariantProgress?: (event: DrawVariantProgressEvent) => void;
  readonly abort?: AbortSignal;
  readonly isShowcaseSandbox?: boolean;
  readonly effectiveRatingTrack?: EffectiveRatingTrack;
  readonly requireAdultTrack?: boolean;
}
export interface CommitDrawWinnerInput {
  readonly drawSessionId: string;
  readonly winnerVariantId: string;
  readonly projectPath?: string;
  readonly targetRelativePath?: string;
  readonly requireTargetPath?: boolean;
  readonly effectiveRatingTrack?: EffectiveRatingTrack;
  readonly permissionMode?: SessionPermissionMode;
  readonly isShowcaseSandbox?: boolean;
  readonly expectedBaselineHash?: string;
  readonly overrideContent?: string;
  readonly writer: {
    readCurrentContent?: () => Promise<string | undefined>;
    writeWinner: (content: string, winner: DrawVariantCandidate) => Promise<void>;
  };
}
export interface CommitDrawWinnerResult {
  readonly ok: true;
  readonly drawSessionId: string;
  readonly winnerVariantId: string;
  readonly discardedVariantIds: readonly string[];
  readonly contentSha256: string;
  readonly charCount: number;
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function mergePreservedFrontmatter(
  existingContent: string | undefined,
  incomingText: string,
): string {
  if (!existingContent) return incomingText;
  const existing = splitChapterFrontmatter(existingContent);
  if (existing.frontmatter === null) return incomingText;
  const cleanBody = stripLeadingFrontmatter(incomingText);
  const needsNewline = cleanBody.length > 0 && !/(?:\r?\n)$/.test(existing.frontmatter);
  return `${existing.frontmatter}${needsNewline ? '\n' : ''}${cleanBody}`;
}

export function normalizeProjectPathKey(projectPath: string): string {
  const trimmed = (projectPath || '').trim();
  return trimmed ? foldPathForDenyOrKey(path.resolve(trimmed)) : '';
}

export function isShowcaseSandboxPath(projectPath: string, explicitFlag?: boolean): boolean {
  if (explicitFlag === true) return true;
  const normalized = path.normalize(projectPath || '').replace(/\\/g, '/');
  return (
    /(?:^|\/)00000(?:$|\/|-)/.test(normalized) ||
    /(?:^|\/)(?:showcase-sandbox|magical-girl-rice-shower)(?:$|\/|-)/i.test(normalized)
  );
}

function tokenizeBigrams(text: string): Set<string> {
  const clean = text.replace(/\s+/g, '').toLowerCase();
  const grams = new Set<string>();
  for (let i = 0; i < clean.length - 1; i += 1) grams.add(clean.slice(i, i + 2));
  return grams;
}

export function computeVariantMetrics(text: string): DrawVariantMetrics {
  const trimmed = text.trim();
  const charCount = trimmed.replace(/\s+/g, '').length;
  const paragraphs = trimmed
    ? trimmed.split(/\n\s*\n|\r?\n/).filter((p) => p.trim().length > 0)
    : [];
  const quoteMatches = trimmed.match(/[“「『"][^”」』"]+[”」』"]/g) ?? [];
  const dialogueChars = quoteMatches.reduce((sum, m) => sum + m.length, 0);
  const dialogueRatio =
    trimmed.length > 0 ? Number(Math.min(1, dialogueChars / trimmed.length).toFixed(3)) : 0;
  const lengths = trimmed
    .split(/[。！？!?]+/)
    .map((s) => s.trim().length)
    .filter((n) => n > 0);
  const avgSentenceLength =
    lengths.length > 0
      ? Number((lengths.reduce((a, b) => a + b, 0) / lengths.length).toFixed(1))
      : 0;
  const variance =
    lengths.length > 1
      ? lengths.reduce((sum, l) => sum + (l - avgSentenceLength) ** 2, 0) / lengths.length
      : 0;
  const sentenceLengthStdDev = Number(Math.sqrt(variance).toFixed(1));
  const compact = trimmed.replace(/\s+/g, '');
  const lexicalDiversity =
    compact.length > 1
      ? Number(
          Math.min(1, tokenizeBigrams(compact).size / Math.max(1, compact.length - 1)).toFixed(3),
        )
      : 0;
  return {
    charCount,
    paragraphCount: paragraphs.length,
    dialogueRatio,
    avgSentenceLength,
    sentenceLengthStdDev,
    lexicalDiversity,
  };
}

export function computeVariantDiffSummary(
  baseline: string,
  candidate: string,
): DrawVariantDiffSummary {
  const baseLines = baseline.split(/\r?\n/);
  const candLines = candidate.split(/\r?\n/);
  const baseSet = new Set(baseLines);
  const candSet = new Set(candLines);
  let unchangedLines = 0;
  let addedLines = 0;
  let removedLines = 0;
  const previewLines: string[] = [];
  for (const line of baseLines) {
    if (candSet.has(line)) unchangedLines += 1;
    else {
      removedLines += 1;
      if (previewLines.length < 12 && line.trim()) previewLines.push(`- ${line.slice(0, 120)}`);
    }
  }
  for (const line of candLines) {
    if (!baseSet.has(line)) {
      addedLines += 1;
      if (previewLines.length < 12 && line.trim()) previewLines.push(`+ ${line.slice(0, 120)}`);
    }
  }
  return {
    addedLines,
    removedLines,
    unchangedLines,
    charDelta: candidate.length - baseline.length,
    previewLines,
  };
}

function jaccardDistance(a: string, b: string): number {
  const setA = tokenizeBigrams(a);
  const setB = tokenizeBigrams(b);
  if (setA.size === 0 && setB.size === 0) return 0;
  let intersection = 0;
  for (const g of setA) if (setB.has(g)) intersection += 1;
  const union = setA.size + setB.size - intersection;
  return union === 0 ? 0 : Number((1 - intersection / union).toFixed(3));
}

function expandPresetDirections(
  presets: readonly DrawVariantDirection[],
  targetCount: number,
  variationHint: string,
): DrawVariantDirection[] {
  if (targetCount < MIN_DRAW_VARIANTS || targetCount > MAX_DRAW_VARIANTS) {
    throw new DrawVariantsError(
      'invalid-variant-count',
      `draw-variants: expected ${MIN_DRAW_VARIANTS}..${MAX_DRAW_VARIANTS} variants, got ${targetCount}`,
    );
  }
  const out: DrawVariantDirection[] = [];
  for (let i = 0; i < targetCount; i += 1) {
    const base = presets[i % presets.length]!;
    const cycle = Math.floor(i / presets.length);
    out.push(
      cycle === 0
        ? { ...base }
        : {
            id: `${base.id}_alt${cycle + 1}`,
            label: `${base.label}·变奏${cycle + 1}`,
            stylePrompt: `${base.stylePrompt}（变奏 ${cycle + 1}：${variationHint}）`,
            focusTags: [...(base.focusTags ?? []), `variation_${cycle + 1}`],
          },
    );
  }
  return out;
}

export function resolveDrawDirections(input: {
  readonly mode?: DrawVariantMode;
  readonly directions?: readonly DrawVariantDirection[];
  readonly variantCount?: number;
  readonly directorConstraints?: readonly ScenarioDirectorConstraintId[];
}): DrawVariantDirection[] {
  const mode: DrawVariantMode = input.mode ?? 'standard';
  let resolved: DrawVariantDirection[];
  if (Array.isArray(input.directions) && input.directions.length > 0) {
    resolved = input.directions.map((d) => ({
      ...(d.id ? { id: d.id } : {}),
      label: d.label,
      stylePrompt: d.stylePrompt,
      ...(d.focusTags ? { focusTags: [...d.focusTags] } : {}),
    }));
  } else if (mode === 'opening') {
    resolved = expandPresetDirections(
      OPENING_ARENA_DEFAULT_DIRECTIONS,
      input.variantCount ?? DEFAULT_OPENING_ARENA_VARIANTS,
      '更换切入物象、视角重心与首句节奏，严禁复刻同策略首案。',
    );
  } else if (mode === 'scenario_pivot') {
    resolved = expandPresetDirections(
      SCENARIO_PIVOT_DEFAULT_DIRECTIONS,
      input.variantCount ?? SCENARIO_PIVOT_DEFAULT_DIRECTIONS.length,
      '更换空间道具与镜头节拍，严禁复刻前案调度。',
    );
  } else {
    throw new DrawVariantsError(
      'invalid-variant-count',
      `draw-variants: expected ${MIN_DRAW_VARIANTS}..${MAX_DRAW_VARIANTS} directions, got 0`,
    );
  }
  if (resolved.length < MIN_DRAW_VARIANTS || resolved.length > MAX_DRAW_VARIANTS) {
    throw new DrawVariantsError(
      'invalid-variant-count',
      `draw-variants: expected ${MIN_DRAW_VARIANTS}..${MAX_DRAW_VARIANTS} directions, got ${resolved.length}`,
    );
  }
  const constraintIds = (input.directorConstraints ?? []).filter(
    (id): id is ScenarioDirectorConstraintId => id in SCENARIO_DIRECTOR_CONSTRAINT_PRESETS,
  );
  if (constraintIds.length > 0) {
    const constraintBlock = constraintIds
      .map((id) => SCENARIO_DIRECTOR_CONSTRAINT_PRESETS[id].directive)
      .join('\n');
    resolved = resolved.map((dir) => ({
      ...dir,
      stylePrompt: `${dir.stylePrompt}\n${constraintBlock}`,
      focusTags: [...new Set([...(dir.focusTags ?? []), ...constraintIds])],
    }));
  }
  return resolved;
}

const HOOK_CUE_RE =
  /[？?!！]|突然|却|居然|偏偏|死|血|账|契约|枪|剑|系统|倒计时|危机|秘密|消失|声音|敲门|冷笑/u;
const EXPOSITION_DUMP_RE = /(?:这个世界分为|相传在千万年前|大陆共有|境界划分为|众所周知|所谓修真)/u;

export function scoreOpeningSigningRubric(
  text: string,
  metrics: DrawVariantMetrics,
  antiClicheBlacklist: readonly string[] = DEFAULT_OPENING_ANTI_CLICHE_BLACKLIST,
): { readonly score: number; readonly highlights: string[]; readonly clicheHits: string[] } {
  const trimmed = text.trim();
  const lead300 = trimmed.slice(0, 300);
  const tail220 = trimmed.slice(-220);
  let score = 55;
  const highlights: string[] = [];
  if (HOOK_CUE_RE.test(lead300)) {
    score += 12;
    highlights.push('前300字具备即时抓手/异常信号');
  }
  if (metrics.paragraphCount >= 2 && metrics.sentenceLengthStdDev >= 4) {
    score += 10;
    highlights.push('句长起伏与段落呼吸自然');
  }
  if (metrics.dialogueRatio >= 0.08 && metrics.dialogueRatio <= 0.65) {
    score += 8;
    highlights.push('对白与动作比重均衡');
  }
  if (metrics.lexicalDiversity >= 0.55 && metrics.charCount >= 80) {
    score += 7;
    highlights.push('词汇密度扎实无复读');
  }
  if (HOOK_CUE_RE.test(tail220)) {
    score += 6;
    highlights.push('段尾保留翻页牵引力');
  }
  if (EXPOSITION_DUMP_RE.test(lead300)) {
    score -= 14;
    highlights.push('警报：前300字出现设定百科旁白倾向');
  }
  const clicheHits = antiClicheBlacklist.filter((term) => term && trimmed.includes(term));
  if (clicheHits.length > 0) {
    score -= Math.min(20, clicheHits.length * 6);
    highlights.push(`命中反套路黑名单：${clicheHits.slice(0, 3).join('、')}`);
  }
  return {
    score: Math.max(1, Math.min(99, Math.round(score))),
    highlights: highlights.slice(0, 4),
    clicheHits,
  };
}

export async function rankDrawVariantsWithBradleyTerry(
  variants: readonly DrawVariantCandidate[],
  options: {
    readonly mode?: DrawVariantMode;
    readonly styleCardContext?: string;
    readonly antiClicheBlacklist?: readonly string[];
    readonly judgeLlmRunner?: ProseJudgeLlmRunner;
  } = {},
): Promise<{
  readonly candidates: DrawVariantCandidate[];
  readonly rankingSummary?: DrawVariantsArenaRankingSummary;
}> {
  const okVariants = variants.filter((v) => v.status === 'ok' && v.text.trim().length > 0);
  const signingById = new Map<string, ReturnType<typeof scoreOpeningSigningRubric>>();
  const l1PenaltyById = new Map<string, number>();
  for (const v of okVariants) {
    signingById.set(
      v.variantId,
      scoreOpeningSigningRubric(v.text, v.metrics, options.antiClicheBlacklist),
    );
    l1PenaltyById.set(v.variantId, computeLiteraryStylometrics(v.text).aiSlopCompositePenalty);
  }
  if (okVariants.length === 0) return { candidates: [...variants] };
  if (okVariants.length === 1) {
    const only = okVariants[0]!;
    const sign = signingById.get(only.variantId)!;
    const l1Pen = l1PenaltyById.get(only.variantId) ?? 0;
    const btScore = Math.max(1, Math.min(99, Math.round(sign.score - l1Pen * 0.4)));
    return {
      candidates: variants.map((v) =>
        v.variantId === only.variantId
          ? {
              ...v,
              blindRank: 1,
              bradleyTerryScore: btScore,
              signingScore: sign.score,
              signingHighlights: sign.highlights,
            }
          : v,
      ),
      rankingSummary: {
        method: 'l1_deterministic_bradley_terry',
        rankedVariantIds: [only.variantId],
        scores: [
          {
            variantId: only.variantId,
            rank: 1,
            bradleyTerryScore: btScore,
            signingScore: sign.score,
            l1Penalty: l1Pen,
          },
        ],
      },
    };
  }

  let method: DrawVariantsArenaRankingSummary['method'] = 'l1_deterministic_bradley_terry';
  let btItems: ReadonlyArray<{ id: string; rank: number; normalizedScore: number }> = [];
  if (options.judgeLlmRunner) {
    try {
      const arena = await rankProseVariantsArena({
        candidates: okVariants.map((v) => ({ id: v.variantId, label: v.label, text: v.text })),
        styleCardContext: options.styleCardContext,
        llmRunner: options.judgeLlmRunner,
      });
      btItems = arena.candidateRanking;
      method = 'llm_bradley_terry';
    } catch {
      btItems = [];
    }
  }
  if (btItems.length === 0) {
    const compositeById = new Map<string, number>();
    const isOpening = options.mode === 'opening';
    for (const v of okVariants) {
      const sign = signingById.get(v.variantId)!.score;
      const proseQuality = Math.max(0, 100 - (l1PenaltyById.get(v.variantId) ?? 0) * 1.4);
      compositeById.set(
        v.variantId,
        isOpening ? sign * 0.55 + proseQuality * 0.45 : proseQuality * 0.65 + sign * 0.35,
      );
    }
    const edges: BradleyTerryComparisonEdge[] = [];
    for (let i = 0; i < okVariants.length; i += 1) {
      for (let j = i + 1; j < okVariants.length; j += 1) {
        const a = okVariants[i]!;
        const b = okVariants[j]!;
        const diff =
          (compositeById.get(a.variantId) ?? 50) - (compositeById.get(b.variantId) ?? 50);
        edges.push({
          itemAId: a.variantId,
          itemBId: b.variantId,
          winner: Math.abs(diff) < 1.5 ? 'tie' : diff > 0 ? 'A' : 'B',
          weight: 1.0,
        });
      }
    }
    btItems = fitBradleyTerryScores({
      itemIds: okVariants.map((v) => v.variantId),
      comparisons: edges,
    });
  }

  const btById = new Map(btItems.map((item) => [item.id, item] as const));
  const candidates = variants.map((v) => {
    const bt = btById.get(v.variantId);
    const sign = signingById.get(v.variantId);
    return bt && sign
      ? {
          ...v,
          blindRank: bt.rank,
          bradleyTerryScore: bt.normalizedScore,
          signingScore: sign.score,
          signingHighlights: sign.highlights,
        }
      : v;
  });
  const sortedBt = [...btItems].sort((a, b) => a.rank - b.rank);
  return {
    candidates,
    rankingSummary: {
      method,
      rankedVariantIds: sortedBt.map((item) => item.id),
      scores: sortedBt.map((item) => ({
        variantId: item.id,
        rank: item.rank,
        bradleyTerryScore: item.normalizedScore,
        signingScore: signingById.get(item.id)?.score ?? 50,
        l1Penalty: l1PenaltyById.get(item.id) ?? 0,
      })),
    },
  };
}

export class DrawVariantsScheduler {
  private readonly sessions = new Map<string, DrawVariantsSession>();
  private readonly committingIds = new Set<string>();
  private readonly persistence?: DrawVariantsRunPersistence;

  constructor(options: { readonly persistence?: DrawVariantsRunPersistence } = {}) {
    this.persistence = options.persistence;
  }

  async draw(input: RunDrawVariantsInput): Promise<DrawVariantsSession> {
    if (isShowcaseSandboxPath(input.projectPath, input.isShowcaseSandbox)) {
      throw new DrawVariantsError(
        'showcase-sandbox-readonly',
        'draw-variants: showcase sandbox is readonly / zero-billing',
      );
    }
    const effectiveTrack: EffectiveRatingTrack = input.effectiveRatingTrack ?? 'all_ages';
    const allowAdult = doesEffectiveRatingTrackAllowAdult(effectiveTrack);
    if (input.requireAdultTrack === true && !allowAdult) {
      throw new DrawVariantsError(
        'rating-track-blocked',
        `draw-variants: adult track blocked under effectiveRatingTrack="${effectiveTrack}"`,
      );
    }

    const mode: DrawVariantMode = input.mode ?? 'standard';
    const resolvedDirections = resolveDrawDirections({
      mode,
      directions: input.directions,
      variantCount: input.variantCount,
      directorConstraints: input.directorConstraints,
    });
    const drawSessionId = `draw_${randomUUID().slice(0, 12)}`;
    const seenIds = new Set<string>();
    const resolvedVariantIds = resolvedDirections.map((dir, index) => {
      const id = dir.id?.trim() || `${drawSessionId}_v${index + 1}`;
      if (seenIds.has(id))
        throw new DrawVariantsError(
          'duplicate-direction-id',
          `draw-variants: duplicate direction id "${id}"`,
        );
      seenIds.add(id);
      return id;
    });

    const antiClicheBlacklist =
      mode === 'opening' || (input.antiClicheBlacklist && input.antiClicheBlacklist.length > 0)
        ? Array.from(
            new Set([
              ...(mode === 'opening' ? DEFAULT_OPENING_ANTI_CLICHE_BLACKLIST : []),
              ...(input.antiClicheBlacklist ?? []).map((s) => s.trim()).filter(Boolean),
            ]),
          )
        : undefined;

    const abort = input.abort ?? new AbortController().signal;
    abort.throwIfAborted();

    const total = resolvedDirections.length;
    const maxConcurrency = Math.max(
      1,
      Math.min(5, Math.floor(input.maxConcurrency ?? DEFAULT_DRAW_MAX_CONCURRENCY)),
    );
    const settled = new Array<DrawVariantCandidate>(total);
    let nextIdx = 0;
    let completedCount = 0;
    let abortFailure: unknown = undefined;

    const runWorker = async (): Promise<void> => {
      while (abortFailure === undefined) {
        if (abort.aborted) {
          abortFailure = abort.reason ?? new DOMException('Aborted', 'AbortError');
          return;
        }
        const index = nextIdx;
        if (index >= total) return;
        nextIdx += 1;

        const direction = resolvedDirections[index]!;
        const variantId = resolvedVariantIds[index]!;
        const peerDirections = resolvedDirections
          .filter((_, idx) => idx !== index)
          .map((d) => ({ ...(d.id ? { id: d.id } : {}), label: d.label }));
        input.onVariantProgress?.({
          drawSessionId,
          variantId,
          index,
          total,
          completedCount,
          status: 'started',
        });
        const started = Date.now();
        try {
          abort.throwIfAborted();
          const rawText = await input.generator({
            variantId,
            index,
            direction,
            basePrompt: input.basePrompt,
            baselineText: input.baselineText,
            effectiveRatingTrack: effectiveTrack,
            mode,
            ...(input.groundedContext ? { groundedContext: input.groundedContext } : {}),
            ...(antiClicheBlacklist ? { antiClicheBlacklist } : {}),
            peerDirections,
            ...(input.directorConstraints?.length
              ? { directorConstraints: input.directorConstraints }
              : {}),
            abort,
          });
          abort.throwIfAborted();
          const safeText = allowAdult
            ? rawText
            : stripStructuredRestrictedBlocks(rawText, {
                stripAuthorOnly: false,
                stripAdultOnly: true,
              });
          const metrics = computeVariantMetrics(safeText);
          const diffFromBaseline =
            input.baselineText !== undefined
              ? computeVariantDiffSummary(input.baselineText, safeText)
              : undefined;
          const candidate: DrawVariantCandidate = {
            variantId,
            index,
            label: direction.label,
            stylePrompt: direction.stylePrompt,
            status: 'ok',
            text: safeText,
            contentSha256: sha256(safeText),
            latencyMs: Date.now() - started,
            metrics,
            ...(diffFromBaseline ? { diffFromBaseline } : {}),
          };
          settled[index] = candidate;
          completedCount += 1;
          input.onVariantProgress?.({
            drawSessionId,
            variantId,
            index,
            total,
            completedCount,
            status: 'ok',
            candidate,
          });
        } catch (err) {
          if (abort.aborted || (err instanceof Error && err.name === 'AbortError')) {
            abortFailure = err;
            return;
          }
          const candidate: DrawVariantCandidate = {
            variantId,
            index,
            label: direction.label,
            stylePrompt: direction.stylePrompt,
            status: 'error',
            text: '',
            contentSha256: sha256(''),
            latencyMs: Date.now() - started,
            metrics: computeVariantMetrics(''),
            error: err instanceof Error ? err.message : String(err),
          };
          settled[index] = candidate;
          completedCount += 1;
          input.onVariantProgress?.({
            drawSessionId,
            variantId,
            index,
            total,
            completedCount,
            status: 'error',
            candidate,
          });
        }
      }
    };

    await Promise.all(Array.from({ length: Math.min(maxConcurrency, total) }, () => runWorker()));
    if (abortFailure !== undefined) throw abortFailure;

    const ranked = await rankDrawVariantsWithBradleyTerry(settled, {
      mode,
      styleCardContext: input.groundedContext,
      antiClicheBlacklist,
      judgeLlmRunner: input.judgeLlmRunner,
    });
    const pairwiseDivergence: Array<{ leftId: string; rightId: string; jaccardDistance: number }> =
      [];
    for (let i = 0; i < ranked.candidates.length; i += 1) {
      for (let j = i + 1; j < ranked.candidates.length; j += 1) {
        const left = ranked.candidates[i]!;
        const right = ranked.candidates[j]!;
        if (left.status === 'ok' && right.status === 'ok') {
          pairwiseDivergence.push({
            leftId: left.variantId,
            rightId: right.variantId,
            jaccardDistance: jaccardDistance(left.text, right.text),
          });
        }
      }
    }

    const session: DrawVariantsSession = {
      drawSessionId,
      projectPath: input.projectPath,
      ...(input.targetChapterId ? { targetChapterId: input.targetChapterId } : {}),
      mode,
      ...(input.directorConstraints?.length
        ? { directorConstraints: [...input.directorConstraints] }
        : {}),
      ...(antiClicheBlacklist ? { antiClicheBlacklist } : {}),
      ...(input.groundedContextTokens !== undefined
        ? { groundedContextTokens: input.groundedContextTokens }
        : {}),
      basePrompt: input.basePrompt,
      ...(input.baselineText !== undefined ? { baselineText: input.baselineText } : {}),
      directions: resolvedDirections,
      ...(input.requireAdultTrack !== undefined
        ? { requireAdultTrack: input.requireAdultTrack }
        : {}),
      effectiveRatingTrack: effectiveTrack,
      ...(input.baselineText !== undefined ? { baselineHash: sha256(input.baselineText) } : {}),
      variants: ranked.candidates,
      pairwiseDivergence,
      ...(ranked.rankingSummary ? { arenaRanking: ranked.rankingSummary } : {}),
      createdAt: Date.now(),
      committed: false,
    };

    this.storeSessionInMemory(session);
    try {
      await this.persistence?.save(session);
    } catch {
      /* best-effort */
    }
    return session;
  }

  private storeSessionInMemory(session: DrawVariantsSession): void {
    if (!this.sessions.has(session.drawSessionId) && this.sessions.size >= MAX_DRAW_SESSIONS) {
      const oldest = this.sessions.keys().next().value;
      if (oldest !== undefined) this.sessions.delete(oldest);
    }
    this.sessions.set(session.drawSessionId, session);
  }

  restoreSession(session: DrawVariantsSession): void {
    this.storeSessionInMemory(session);
  }
  getSession(drawSessionId: string): DrawVariantsSession | undefined {
    return this.sessions.get(drawSessionId);
  }

  async resolveSession(
    drawSessionId: string,
    projectPath?: string,
  ): Promise<DrawVariantsSession | undefined> {
    const cached = this.sessions.get(drawSessionId);
    if (cached) return cached;
    if (!this.persistence) return undefined;
    try {
      const loaded = await this.persistence.load(drawSessionId, projectPath);
      if (loaded) this.storeSessionInMemory(loaded);
      return loaded;
    } catch {
      return undefined;
    }
  }

  async commitWinner(input: CommitDrawWinnerInput): Promise<CommitDrawWinnerResult> {
    const session = await this.resolveSession(input.drawSessionId, input.projectPath);
    if (!session)
      throw new DrawVariantsError(
        'draw-session-not-found',
        `draw-variants: session "${input.drawSessionId}" not found`,
      );
    if (session.committed)
      throw new DrawVariantsError(
        'already-committed',
        `draw-variants: session "${input.drawSessionId}" already committed`,
      );
    if (this.committingIds.has(input.drawSessionId))
      throw new DrawVariantsError(
        'commit-in-progress',
        `draw-variants: session "${input.drawSessionId}" commit already in progress`,
      );
    if (
      input.projectPath !== undefined &&
      normalizeProjectPathKey(input.projectPath) !== normalizeProjectPathKey(session.projectPath)
    ) {
      throw new DrawVariantsError(
        'project-mismatch',
        'draw-variants: draw session belongs to a different project',
      );
    }
    if (
      isShowcaseSandboxPath(session.projectPath, input.isShowcaseSandbox) ||
      (input.projectPath !== undefined &&
        isShowcaseSandboxPath(input.projectPath, input.isShowcaseSandbox))
    ) {
      throw new DrawVariantsError(
        'showcase-sandbox-readonly',
        'draw-variants: showcase sandbox is readonly',
      );
    }
    if (
      input.effectiveRatingTrack !== undefined &&
      doesEffectiveRatingTrackAllowAdult(session.effectiveRatingTrack) &&
      !doesEffectiveRatingTrackAllowAdult(input.effectiveRatingTrack)
    ) {
      throw new DrawVariantsError(
        'rating-track-blocked',
        `draw-variants: cannot commit adult-track variant into "${input.effectiveRatingTrack}"`,
      );
    }
    if (!isAuthorizedExecutionMode(input.permissionMode)) {
      throw new DrawVariantsError(
        'permission-denied',
        `draw-variants: commit requires execution/auto permission, got "${input.permissionMode ?? 'discussion'}"`,
      );
    }
    const explicitTarget = input.targetRelativePath;
    if (explicitTarget !== undefined && !explicitTarget.trim())
      throw new DrawVariantsError(
        'invalid-target-path',
        'draw-variants: targetRelativePath must be non-empty',
      );
    if (
      input.requireTargetPath === true &&
      !explicitTarget?.trim() &&
      !session.targetChapterId?.trim()
    ) {
      throw new DrawVariantsError(
        'invalid-target-path',
        'draw-variants: target path or chapterId is required to commit',
      );
    }

    let winner: DrawVariantCandidate | undefined;
    if (typeof input.overrideContent === 'string' && input.overrideContent.trim().length > 0) {
      const allowAdult = doesEffectiveRatingTrackAllowAdult(
        input.effectiveRatingTrack ?? session.effectiveRatingTrack,
      );
      const safeOverride = allowAdult
        ? input.overrideContent
        : stripStructuredRestrictedBlocks(input.overrideContent, {
            stripAuthorOnly: false,
            stripAdultOnly: true,
          });
      winner = {
        variantId: input.winnerVariantId,
        index: session.variants.length,
        label: '融合合成方案',
        stylePrompt: 'hybrid_synthesize',
        status: 'ok',
        text: safeOverride,
        contentSha256: sha256(safeOverride),
        latencyMs: 0,
        metrics: computeVariantMetrics(safeOverride),
      };
    } else {
      winner = session.variants.find(
        (v) => v.variantId === input.winnerVariantId && v.status === 'ok',
      );
    }
    if (!winner)
      throw new DrawVariantsError(
        'variant-not-found',
        `draw-variants: variant "${input.winnerVariantId}" not found or failed`,
      );

    this.committingIds.add(input.drawSessionId);
    try {
      const expectedHash = input.expectedBaselineHash ?? session.baselineHash;
      let currentContent: string | undefined;
      if (input.writer.readCurrentContent) {
        currentContent = await input.writer.readCurrentContent();
        if (
          expectedHash &&
          (currentContent === undefined || sha256(currentContent) !== expectedHash)
        ) {
          throw new DrawVariantsError(
            'cas-hash-mismatch',
            'draw-variants: CAS SHA-256 mismatch (target file modified or deleted since draw)',
          );
        }
      }
      const finalText = mergePreservedFrontmatter(currentContent, winner.text);
      await input.writer.writeWinner(finalText, winner);
      session.committed = true;
      session.winnerVariantId = winner.variantId;
      session.committedAt = Date.now();
      try {
        await this.persistence?.save(session);
      } catch {
        /* best-effort */
      }
      return {
        ok: true,
        drawSessionId: session.drawSessionId,
        winnerVariantId: winner.variantId,
        discardedVariantIds: session.variants
          .filter((v) => v.variantId !== winner.variantId)
          .map((v) => v.variantId),
        contentSha256: sha256(finalText),
        charCount: winner.metrics.charCount,
      };
    } finally {
      this.committingIds.delete(input.drawSessionId);
    }
  }

  evictProject(projectPath: string): void {
    const targetKey = normalizeProjectPathKey(projectPath);
    if (!targetKey) return;
    for (const [id, session] of this.sessions.entries()) {
      if (normalizeProjectPathKey(session.projectPath) === targetKey) this.sessions.delete(id);
    }
  }

  clearAll(): void {
    this.sessions.clear();
    this.committingIds.clear();
  }
}

const defaultDrawScheduler = new DrawVariantsScheduler();
export function getDefaultDrawVariantsScheduler(): DrawVariantsScheduler {
  return defaultDrawScheduler;
}
