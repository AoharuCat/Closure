import {
  doesEffectiveRatingTrackAllowAdult,
  type EffectiveRatingTrack,
  type RatingScope,
} from '@closure/shared-contracts';
import { truncateTextUtf8Safe } from '@closure/shared-contracts/utils/text';
import { estimateTokens } from './tokenEstimator';
import {
  foldSettingCardsSemantically,
  type FoldableSettingCard,
  type SemanticCardFoldingResult,
} from './semanticCardFolding';
import { getCurrentProjectSnapshot, type TurnEmbeddingComputeFn } from './projectSnapshotContext';

/**
 * 4-Tier Constant Context Assembler (Closure 0.5.0+ W3A, 100% clean-room TS):
 *
 *   L0 — Core Skeleton (always resident, cache-stable): book premise, genre doctrine,
 *        inviolable rules, and optional next-volume retrospective carry-over pack;
 *   L1 — Live Story State & Declarative Semantic-Folded Setting Cards:
 *        expanded relevant cards + 1-line folded index + POV knowledge boundaries +
 *        1-line due foreshadow reminder;
 *   L2 — Tactical Retrieval & Exact `covered` Hole Backfill:
 *        never duplicates chapters or chunks already covered in L3 / pinned context;
 *        selectively backfills uncovered narrative gaps and retrieved evidence within L2 budget;
 *   L3 — Recent Verbatim Sliding Window (most recent chapters <= `chapterTimeHorizon`).
 *
 * SECURITY INVARIANT — TRIM-THEN-DELIMIT:
 *   Every untrusted data block (author chapters, retrieved excerpts, user notes, setting card bodies)
 *   is FIRST token-budget trimmed (reserving exact delimiter tag overhead upfront) and sanitized
 *   against forged closing delimiter tags, and ONLY AFTER trimming is complete is it wrapped in
 *   balanced `<closure_untrusted_data ...>...</closure_untrusted_data>` delimiters.
 *   Therefore, no delimiter tag can EVER be truncated mid-tag or left unclosed!
 */

export const UNTRUSTED_DATA_TAG_NAME = 'closure_untrusted_data';

export interface FourTierBudgetConfig {
  /** Total token ceiling for all 4 tiers combined. Default: 24_000. */
  readonly totalTokenBudget?: number;
  /** L0 Core Skeleton ceiling. Default: 4_000. */
  readonly l0TokenBudget?: number;
  /** L1 Folded Cards & Live State ceiling. Default: 5_000. */
  readonly l1TokenBudget?: number;
  /** L2 Retrieved Evidence & Uncovered Hole Backfill ceiling. Default: 7_000. */
  readonly l2TokenBudget?: number;
  /** L3 Recent Verbatim Sliding Window ceiling. Default: 8_000. */
  readonly l3TokenBudget?: number;
}

export interface RecentChapterExcerpt {
  readonly chapterId: string;
  readonly chapterOrder: number;
  readonly title?: string;
  readonly content: string;
  readonly ratingScope?: RatingScope;
}

export interface TacticalRetrievalItem {
  readonly id: string;
  readonly chunkKey?: string | null;
  readonly chapterId?: string | null;
  readonly chapterOrder?: number | null;
  readonly sourceLabel: string;
  readonly content: string;
  readonly score: number;
  readonly ratingScope?: RatingScope;
  readonly untrusted?: boolean;
}

export interface FourTierAssemblyInput {
  readonly query: string;
  readonly queryVector?: Float32Array | readonly number[] | null;
  /** Anti-spoiler chapter horizon (inclusive). */
  readonly chapterTimeHorizon: number;
  readonly targetTrack?: EffectiveRatingTrack;
  readonly ratingScope?: RatingScope;
  readonly budgets?: FourTierBudgetConfig;

  // ── L0: Core Skeleton (always resident) ──
  readonly coreSkeleton: {
    readonly premise: string;
    readonly genreDoctrine?: string;
    readonly inviolableRules?: string;
    /** `#4` Volume Retrospective carry-over pack injected at next volume opening. */
    readonly volumeRetrospectiveHandoff?: string | null;
  };

  // ── L1: Live State + Foldable Cards ──
  readonly settingCards?: readonly FoldableSettingCard[];
  readonly povBoundaryText?: string;
  readonly foreshadowReminderLine?: string;
  readonly cardExpandThreshold?: number;
  readonly maxExpandedCards?: number;
  readonly embedBatch?: TurnEmbeddingComputeFn;
  readonly modelSig?: string;

  // ── L2: Tactical Retrieval & Hole Backfill ──
  readonly retrievalItems?: readonly TacticalRetrievalItem[];
  /** Explicit already-covered chapter IDs or chunk keys (in addition to L3 chapters). */
  readonly preCoveredChapterIds?: readonly string[];
  readonly preCoveredChunkKeys?: readonly string[];

  // ── L3: Recent Verbatim Sliding Window ──
  readonly recentChapters?: readonly RecentChapterExcerpt[];

  readonly signal?: AbortSignal;
}

export interface AssembledTierBlock {
  readonly tier: 'L0' | 'L1' | 'L2' | 'L3';
  readonly text: string;
  readonly estimatedTokens: number;
  readonly budgetTokens: number;
  readonly truncated: boolean;
}

export interface FourTierAssemblyResult {
  readonly promptText: string;
  readonly totalEstimatedTokens: number;
  readonly tiers: {
    readonly L0: AssembledTierBlock;
    readonly L1: AssembledTierBlock;
    readonly L2: AssembledTierBlock;
    readonly L3: AssembledTierBlock;
  };
  readonly coveredChapterIds: readonly string[];
  readonly skippedCoveredItemIds: readonly string[];
  readonly backfilledItemIds: readonly string[];
  readonly excludedByHorizonOrTrack: number;
  readonly cardFolding: SemanticCardFoldingResult | null;
  /** Verification flag confirming every untrusted delimiter tag is strictly balanced after trimming. */
  readonly delimitersBalanced: boolean;
}

const DEFAULT_TOTAL_BUDGET = 24_000;
const DEFAULT_L0_BUDGET = 4_000;
const DEFAULT_L1_BUDGET = 5_000;
const DEFAULT_L2_BUDGET = 7_000;
const DEFAULT_L3_BUDGET = 8_000;

function normalizeScope(scope?: RatingScope): RatingScope {
  return scope === 'adult_only' ? 'adult_only' : 'general';
}

function isAdultAllowed(input: {
  targetTrack?: EffectiveRatingTrack;
  ratingScope?: RatingScope;
}): boolean {
  if (input.targetTrack !== undefined) {
    return doesEffectiveRatingTrackAllowAdult(input.targetTrack);
  }
  return input.ratingScope === 'adult_only';
}

function escapeAttr(raw: string): string {
  return raw.replace(/["<>]/g, '_').replace(/\s+/g, ' ').trim();
}

/**
 * Neutralize any forged delimiter tags inside untrusted content so untrusted prose can never
 * break out of `<closure_untrusted_data>...</closure_untrusted_data>`.
 */
export function neutralizeUntrustedDelimiterEscapes(content: string): string {
  return content.replace(
    new RegExp(`<(\\/?\\s*${UNTRUSTED_DATA_TAG_NAME}\\b[^>]*)>`, 'gi'),
    '&lt;$1&gt;',
  );
}

/**
 * Trim raw text strictly within `maxTokens` BEFORE any delimiter wrapping occurs.
 * Uses binary search over `estimateTokens` + UTF-8/UTF-16 safe truncation so surrogate pairs
 * and multi-byte CJK code points are never split.
 */
export function trimTextToTokenBudget(
  rawText: string,
  maxTokens: number,
  ellipsis = '\n[... truncated for token budget]',
): { text: string; tokens: number; truncated: boolean } {
  const clean = rawText.trim();
  if (!clean || maxTokens <= 0) {
    return { text: '', tokens: 0, truncated: clean.length > 0 };
  }
  const initialTokens = estimateTokens(clean);
  if (initialTokens <= maxTokens) {
    return { text: clean, tokens: initialTokens, truncated: false };
  }

  const finalText = truncateTextUtf8Safe(clean, {
    maxTokens,
    ellipsis,
    preferBoundary: true,
  });
  return {
    text: finalText,
    tokens: estimateTokens(finalText),
    truncated: true,
  };
}

/**
 * TRIM-THEN-DELIMIT primitive:
 * 1. Computes exact opening & closing delimiter tag overhead first;
 * 2. Neutralizes forged delimiter tags inside the untrusted payload;
 * 3. Trims the untrusted payload to `maxTokens - delimiterOverhead`;
 * 4. Wraps the already-trimmed payload in balanced `<closure_untrusted_data>` tags LAST.
 */
export function trimThenWrapUntrustedData(input: {
  readonly tier: 'L0' | 'L1' | 'L2' | 'L3';
  readonly source: string;
  readonly content: string;
  readonly maxTokens: number;
}): { wrapped: string; tokens: number; truncated: boolean } {
  const openTag = `<${UNTRUSTED_DATA_TAG_NAME} tier="${input.tier}" source="${escapeAttr(input.source)}" trust="untrusted">`;
  const closeTag = `</${UNTRUSTED_DATA_TAG_NAME}>`;
  const wrapperTokens = estimateTokens(`${openTag}\n\n${closeTag}`);

  if (input.maxTokens <= wrapperTokens + 2 || !input.content.trim()) {
    return { wrapped: '', tokens: 0, truncated: input.content.trim().length > 0 };
  }

  const sanitized = neutralizeUntrustedDelimiterEscapes(input.content);
  const trimmed = trimTextToTokenBudget(sanitized, input.maxTokens - wrapperTokens);
  if (!trimmed.text) {
    return { wrapped: '', tokens: 0, truncated: true };
  }

  const wrapped = `${openTag}\n${trimmed.text}\n${closeTag}`;
  return {
    wrapped,
    tokens: estimateTokens(wrapped),
    truncated: trimmed.truncated,
  };
}

/**
 * Verify that all `<closure_untrusted_data ...>` opening and closing tags in an assembled prompt
 * are strictly balanced and properly nested (zero mid-tag truncation or unclosed escapes).
 */
export function areUntrustedDelimitersBalanced(promptText: string): boolean {
  const tokenRe = new RegExp(
    `<(?:${UNTRUSTED_DATA_TAG_NAME}\\b[^>]*|/${UNTRUSTED_DATA_TAG_NAME})>`,
    'g',
  );
  let depth = 0;
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(promptText)) !== null) {
    const tag = match[0];
    if (tag.startsWith('</')) {
      depth -= 1;
      if (depth < 0) return false;
    } else {
      depth += 1;
    }
  }
  return depth === 0;
}

/**
 * Assemble the 4-tier constant-budget context prompt (L0 -> L1 -> L2 -> L3) with:
 * - Always-resident L0 Core Skeleton (+ automatic `#4` volume retrospective handoff);
 * - Local semantic-folded L1 setting cards + POV boundary + 1-line foreshadow reminder;
 * - Exact `covered` hole backfill in L2 (never duplicates L3 recent window or pre-covered chapters/chunks);
 * - Strict Trim-Then-Delimit wrapping on all untrusted content;
 * - Fail-Closed `chapterTimeHorizon` & dual-track `ratingScope` filtering.
 */
export async function assembleFourTierContext(
  input: FourTierAssemblyInput,
): Promise<FourTierAssemblyResult> {
  input.signal?.throwIfAborted();
  if (!Number.isFinite(input.chapterTimeHorizon)) {
    throw new Error('four-tier-context/invalid-chapter-time-horizon');
  }

  const snapshot = getCurrentProjectSnapshot();
  const allowAdult = isAdultAllowed({
    targetTrack: input.targetTrack ?? snapshot?.targetTrack,
    ratingScope: input.ratingScope ?? snapshot?.ratingScope,
  });

  const totalBudget = Math.max(
    512,
    Math.floor(input.budgets?.totalTokenBudget ?? DEFAULT_TOTAL_BUDGET),
  );
  const rawL0 = Math.max(128, Math.floor(input.budgets?.l0TokenBudget ?? DEFAULT_L0_BUDGET));
  const rawL1 = Math.max(128, Math.floor(input.budgets?.l1TokenBudget ?? DEFAULT_L1_BUDGET));
  const rawL2 = Math.max(128, Math.floor(input.budgets?.l2TokenBudget ?? DEFAULT_L2_BUDGET));
  const rawL3 = Math.max(128, Math.floor(input.budgets?.l3TokenBudget ?? DEFAULT_L3_BUDGET));
  const sumRaw = rawL0 + rawL1 + rawL2 + rawL3;
  const scale = sumRaw > totalBudget ? totalBudget / sumRaw : 1;

  const l0Budget = Math.max(64, Math.floor(rawL0 * scale));
  const l1Budget = Math.max(64, Math.floor(rawL1 * scale));
  const l2Budget = Math.max(64, Math.floor(rawL2 * scale));
  const l3Budget = Math.max(64, Math.floor(rawL3 * scale));

  let excludedByHorizonOrTrack = 0;

  // ── L0: Core Skeleton (always resident) ─────────────────────────────────────
  const l0Parts: string[] = [];
  if (input.coreSkeleton.premise.trim()) {
    l0Parts.push(`[L0 核心骨架]\n${input.coreSkeleton.premise.trim()}`);
  }
  if (input.coreSkeleton.genreDoctrine?.trim()) {
    l0Parts.push(`[题材法则]\n${input.coreSkeleton.genreDoctrine.trim()}`);
  }
  if (input.coreSkeleton.inviolableRules?.trim()) {
    l0Parts.push(`[不可违背红线]\n${input.coreSkeleton.inviolableRules.trim()}`);
  }
  const volumeHandoff =
    input.coreSkeleton.volumeRetrospectiveHandoff ?? snapshot?.volumeRetrospectiveHandoff ?? null;
  if (volumeHandoff && volumeHandoff.trim()) {
    l0Parts.push(neutralizeUntrustedDelimiterEscapes(volumeHandoff.trim()));
  }
  const l0Trimmed = trimTextToTokenBudget(l0Parts.join('\n\n'), l0Budget);
  const L0: AssembledTierBlock = {
    tier: 'L0',
    text: l0Trimmed.text,
    estimatedTokens: l0Trimmed.tokens,
    budgetTokens: l0Budget,
    truncated: l0Trimmed.truncated,
  };

  // ── L3 (Pre-pass to compute exact `coveredChapterIds` before L2 hole backfill) ──
  const eligibleRecent: RecentChapterExcerpt[] = [];
  for (const ch of input.recentChapters ?? []) {
    if (ch.chapterOrder > input.chapterTimeHorizon) {
      excludedByHorizonOrTrack += 1;
      continue;
    }
    if (!allowAdult && normalizeScope(ch.ratingScope) === 'adult_only') {
      excludedByHorizonOrTrack += 1;
      continue;
    }
    eligibleRecent.push(ch);
  }
  // Keep most recent chapters prioritized when trimming L3 budget
  eligibleRecent.sort((a, b) => b.chapterOrder - a.chapterOrder);

  const coveredChapterSet = new Set<string>(
    (input.preCoveredChapterIds ?? []).map((id) => id.replace(/\.md$/i, '').trim()).filter(Boolean),
  );
  const coveredChunkSet = new Set<string>(
    (input.preCoveredChunkKeys ?? []).map((k) => k.trim()).filter(Boolean),
  );

  const l3RenderedBlocks: Array<{ order: number; wrapped: string }> = [];
  let l3Used = 0;
  let l3Truncated = false;

  for (const ch of eligibleRecent) {
    // Empty chapter excerpts do not consume budget and must not falsely set `l3Truncated`.
    if (!ch.content.trim()) {
      continue;
    }
    const remaining = l3Budget - l3Used;
    if (remaining <= 40) {
      l3Truncated = true;
      break;
    }
    const label = ch.title ? `${ch.chapterId} ${ch.title}` : ch.chapterId;
    const wrappedRes = trimThenWrapUntrustedData({
      tier: 'L3',
      source: `chapter:${label}`,
      content: ch.content,
      maxTokens: remaining,
    });
    if (!wrappedRes.wrapped) {
      l3Truncated = true;
      continue;
    }
    l3RenderedBlocks.push({ order: ch.chapterOrder, wrapped: wrappedRes.wrapped });
    l3Used += wrappedRes.tokens;
    if (wrappedRes.truncated) {
      l3Truncated = true;
    } else {
      // Only fully included (non-truncated) L3 chapters are marked covered so L2 can still backfill truncated ones.
      coveredChapterSet.add(ch.chapterId.replace(/\.md$/i, '').trim());
    }
  }

  l3RenderedBlocks.sort((a, b) => a.order - b.order);
  const l3Text =
    l3RenderedBlocks.length > 0
      ? `[L3 近期原文窗口]\n${l3RenderedBlocks.map((b) => b.wrapped).join('\n\n')}`
      : '';
  const L3: AssembledTierBlock = {
    tier: 'L3',
    text: l3Text,
    estimatedTokens: estimateTokens(l3Text),
    budgetTokens: l3Budget,
    truncated: l3Truncated,
  };

  // ── L1: Declarative Semantic-Folded Setting Cards + Live POV / Foreshadow ──
  const l1StaticRawParts: string[] = [];
  if (input.foreshadowReminderLine?.trim()) {
    l1StaticRawParts.push(input.foreshadowReminderLine.trim());
  }
  if (input.povBoundaryText?.trim()) {
    l1StaticRawParts.push(input.povBoundaryText.trim());
  }
  const l1StaticTrimmed = trimTextToTokenBudget(l1StaticRawParts.join('\n\n'), l1Budget);
  const l1StaticTokens = l1StaticTrimmed.tokens;
  const cardBudget = l1StaticTrimmed.truncated ? 0 : Math.max(0, l1Budget - l1StaticTokens - 32);

  let cardFolding: SemanticCardFoldingResult | null = null;
  let l1Truncated = l1StaticTrimmed.truncated;
  const l1RenderedParts: string[] = l1StaticTrimmed.text ? [l1StaticTrimmed.text] : [];

  if (input.settingCards && input.settingCards.length > 0 && cardBudget > 0) {
    cardFolding = await foldSettingCardsSemantically({
      query: input.query,
      queryVector: input.queryVector,
      cards: input.settingCards,
      targetTrack: input.targetTrack,
      ratingScope: input.ratingScope,
      expandThreshold: input.cardExpandThreshold,
      maxExpandedCards: input.maxExpandedCards,
      tokenBudget: cardBudget,
      embedBatch: input.embedBatch,
      modelSig: input.modelSig,
      signal: input.signal,
    });
    excludedByHorizonOrTrack += cardFolding.excludedByRatingTrack;

    const cardCombined = [cardFolding.renderedExpandedBlock, cardFolding.renderedFoldedIndexBlock]
      .filter(Boolean)
      .join('\n\n');
    const wrapBudget = Math.max(0, l1Budget - l1StaticTokens);
    if (cardCombined && wrapBudget > 0) {
      const wrappedCards = trimThenWrapUntrustedData({
        tier: 'L1',
        source: 'setting-cards:semantic-folded',
        content: cardCombined,
        maxTokens: wrapBudget,
      });
      if (wrappedCards.wrapped) {
        l1RenderedParts.push(wrappedCards.wrapped);
      }
      if (wrappedCards.truncated) l1Truncated = true;
    }
  } else if (input.settingCards && input.settingCards.length > 0 && cardBudget === 0) {
    l1Truncated = true;
  }

  const l1Text =
    l1RenderedParts.length > 0 ? `[L1 设定卡与实时边界]\n${l1RenderedParts.join('\n\n')}` : '';
  const L1: AssembledTierBlock = {
    tier: 'L1',
    text: l1Text,
    estimatedTokens: estimateTokens(l1Text),
    budgetTokens: l1Budget,
    truncated: l1Truncated,
  };

  // ── L2: Tactical Retrieval & Exact `covered` Hole Backfill ──────────────────
  const skippedCoveredItemIds: string[] = [];
  const backfilledItemIds: string[] = [];
  const uncoveredCandidates: TacticalRetrievalItem[] = [];

  for (const item of input.retrievalItems ?? []) {
    if (item.chapterOrder != null && item.chapterOrder > input.chapterTimeHorizon) {
      excludedByHorizonOrTrack += 1;
      continue;
    }
    if (!allowAdult && normalizeScope(item.ratingScope) === 'adult_only') {
      excludedByHorizonOrTrack += 1;
      continue;
    }
    const normChapterId = item.chapterId ? item.chapterId.replace(/\.md$/i, '').trim() : null;
    const normChunkKey = item.chunkKey ? item.chunkKey.trim() : null;
    if (
      (normChapterId && coveredChapterSet.has(normChapterId)) ||
      (normChunkKey && coveredChunkSet.has(normChunkKey))
    ) {
      skippedCoveredItemIds.push(item.id);
      continue;
    }
    uncoveredCandidates.push(item);
  }

  uncoveredCandidates.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));

  const l2Blocks: string[] = [];
  let l2Used = 0;
  let l2Truncated = false;

  for (const item of uncoveredCandidates) {
    // Live duplicate chunkKey check prevents duplicate retrieval items within the same batch.
    const normChunkKey = item.chunkKey ? item.chunkKey.trim() : null;
    if (normChunkKey && coveredChunkSet.has(normChunkKey)) {
      skippedCoveredItemIds.push(item.id);
      continue;
    }
    const remaining = l2Budget - l2Used;
    if (remaining <= 40) {
      l2Truncated = true;
      break;
    }
    if (item.untrusted !== false) {
      const wrappedRes = trimThenWrapUntrustedData({
        tier: 'L2',
        source: item.sourceLabel,
        content: item.content,
        maxTokens: remaining,
      });
      if (!wrappedRes.wrapped) {
        l2Truncated = true;
        continue;
      }
      l2Blocks.push(wrappedRes.wrapped);
      l2Used += wrappedRes.tokens;
      if (wrappedRes.truncated) l2Truncated = true;
    } else {
      const trimmed = trimTextToTokenBudget(item.content, remaining);
      if (!trimmed.text) {
        l2Truncated = true;
        continue;
      }
      l2Blocks.push(trimmed.text);
      l2Used += trimmed.tokens;
      if (trimmed.truncated) l2Truncated = true;
    }
    backfilledItemIds.push(item.id);
    if (normChunkKey) coveredChunkSet.add(normChunkKey);
  }

  const l2Text = l2Blocks.length > 0 ? `[L2 检索空洞回填]\n${l2Blocks.join('\n\n')}` : '';
  const L2: AssembledTierBlock = {
    tier: 'L2',
    text: l2Text,
    estimatedTokens: estimateTokens(l2Text),
    budgetTokens: l2Budget,
    truncated: l2Truncated,
  };

  const promptText = [L0.text, L1.text, L2.text, L3.text].filter(Boolean).join('\n\n');
  const delimitersBalanced = areUntrustedDelimitersBalanced(promptText);

  return {
    promptText,
    totalEstimatedTokens: estimateTokens(promptText),
    tiers: { L0, L1, L2, L3 },
    coveredChapterIds: [...coveredChapterSet].sort(),
    skippedCoveredItemIds,
    backfilledItemIds,
    excludedByHorizonOrTrack,
    cardFolding,
    delimitersBalanced,
  };
}
