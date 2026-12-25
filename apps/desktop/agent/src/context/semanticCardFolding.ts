import { batchCosineTopK } from '@closure/native-core';
import {
  doesEffectiveRatingTrackAllowAdult,
  type EffectiveRatingTrack,
  type RatingScope,
} from '@closure/shared-contracts';
import { estimateTokens } from './tokenEstimator';
import { embedTextsInProjectSnapshot, type TurnEmbeddingComputeFn } from './projectSnapshotContext';

/**
 * Declarative Local Semantic Card Folding for L1 / L2 Context Tiers (Closure 0.5.0+ W3A):
 *
 * Keeps setting-card token footprint constant even in 100+ card novels:
 * - Pinned cards and cards whose local vector cosine similarity (or lexical fallback score)
 *   to the active scene/query meets `expandThreshold` (capped by `maxExpandedCards` and
 *   `tokenBudget`) expand in full;
 * - All remaining cards fold deterministically into a declarative 1-line pointer
 *   (`[cardId] Name (category) — compactSummary`), preserving discoverability via `recall_story`;
 * - Strictly enforces Fail-Closed dual-track `ratingScope` (`general` excludes `adult_only`).
 */

export interface FoldableSettingCard {
  readonly cardId: string;
  readonly name: string;
  readonly category: string;
  readonly compactSummary: string;
  readonly fullContent: string;
  readonly pinned?: boolean;
  readonly priority?: number;
  readonly ratingScope?: RatingScope;
  readonly embedding?: Float32Array | readonly number[] | null;
}

export interface SemanticCardFoldingInput {
  readonly query: string;
  readonly queryVector?: Float32Array | readonly number[] | null;
  readonly cards: readonly FoldableSettingCard[];
  readonly targetTrack?: EffectiveRatingTrack;
  readonly ratingScope?: RatingScope;
  /** Minimum cosine similarity to auto-expand a non-pinned card. Default: 0.45. */
  readonly expandThreshold?: number;
  /** Maximum number of non-pinned cards allowed to expand in full. Default: 6. */
  readonly maxExpandedCards?: number;
  /** Token budget allocated to the folded + expanded card block. Default: 4000. */
  readonly tokenBudget?: number;
  /** Optional local embedder (runs through active ProjectSnapshot Single-Flight when inside a turn). */
  readonly embedBatch?: TurnEmbeddingComputeFn;
  readonly modelSig?: string;
  readonly signal?: AbortSignal;
}

export interface FoldedCardDecision {
  readonly cardId: string;
  readonly name: string;
  readonly mode: 'expanded' | 'folded';
  readonly reason:
    | 'pinned'
    | 'semantic-match'
    | 'lexical-match'
    | 'folded-below-threshold'
    | 'folded-budget';
  readonly similarity: number;
  readonly renderedText: string;
  readonly estimatedTokens: number;
}

export interface SemanticCardFoldingResult {
  readonly expandedCards: FoldedCardDecision[];
  readonly foldedCards: FoldedCardDecision[];
  readonly excludedByRatingTrack: number;
  readonly totalTokens: number;
  readonly scoringMode: 'vector' | 'lexical-fallback';
  readonly renderedExpandedBlock: string;
  readonly renderedFoldedIndexBlock: string;
}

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

function toFloat32Array(vec: Float32Array | readonly number[]): Float32Array {
  return vec instanceof Float32Array ? vec : Float32Array.from(vec);
}

function toLeFloat32Buffer(vec: Float32Array | readonly number[]): Buffer {
  const f32 = toFloat32Array(vec);
  return Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength);
}

function lexicalOverlapScore(query: string, card: FoldableSettingCard): number {
  const q = query.trim().toLowerCase();
  if (!q) return 0;
  const hay =
    `${card.name} ${card.category} ${card.compactSummary} ${card.fullContent}`.toLowerCase();
  if (card.name.trim().length >= 2 && q.includes(card.name.trim().toLowerCase())) {
    return 0.92;
  }
  const tokens = q.split(/[\s,，。！？、;；:：]+/).filter((t) => t.length >= 2);
  if (tokens.length === 0) {
    return hay.includes(q) ? 0.65 : 0;
  }
  let hits = 0;
  for (const t of tokens) {
    if (hay.includes(t)) hits += 1;
  }
  return hits / tokens.length;
}

function formatExpandedCard(card: FoldableSettingCard): string {
  return `### [${card.cardId}] ${card.name} (${card.category})\n${card.fullContent.trim()}`;
}

function formatFoldedPointer(card: FoldableSettingCard): string {
  const summary =
    card.compactSummary.replace(/\s+/g, ' ').trim() ||
    card.fullContent.slice(0, 60).replace(/\s+/g, ' ').trim();
  return `- [${card.cardId}] ${card.name} (${card.category}) — ${summary}`;
}

/**
 * Fold setting cards declaratively using local vector cosine similarity (via `sqlite-vec`/local
 * embedding vectors & Single-Flight snapshot cache) with automatic lexical fallback.
 */
export async function foldSettingCardsSemantically(
  input: SemanticCardFoldingInput,
): Promise<SemanticCardFoldingResult> {
  input.signal?.throwIfAborted();

  const allowAdult = isAdultAllowed(input);
  const eligibleCards: FoldableSettingCard[] = [];
  let excludedByRatingTrack = 0;

  for (const card of input.cards) {
    if (!allowAdult && normalizeScope(card.ratingScope) === 'adult_only') {
      excludedByRatingTrack += 1;
      continue;
    }
    eligibleCards.push(card);
  }

  if (eligibleCards.length === 0) {
    return {
      expandedCards: [],
      foldedCards: [],
      excludedByRatingTrack,
      totalTokens: 0,
      scoringMode: 'lexical-fallback',
      renderedExpandedBlock: '',
      renderedFoldedIndexBlock: '',
    };
  }

  // Resolve query vector & missing card vectors when an embedder is available.
  let queryVec: Float32Array | readonly number[] | null = input.queryVector ?? null;
  const cardVecs = new Map<string, Float32Array | readonly number[]>();
  for (const card of eligibleCards) {
    if (card.embedding && card.embedding.length > 0) {
      cardVecs.set(card.cardId, card.embedding);
    }
  }

  const ratingScope: RatingScope = allowAdult ? 'adult_only' : 'general';
  if (input.embedBatch && input.query.trim().length > 0) {
    const textsToEmbed: string[] = [];
    const needQuery = !queryVec;
    if (needQuery) textsToEmbed.push(input.query);
    const missingCards = eligibleCards.filter((c) => !cardVecs.has(c.cardId));
    for (const c of missingCards) {
      textsToEmbed.push(`${c.name} ${c.category}: ${c.compactSummary}`);
    }
    if (textsToEmbed.length > 0) {
      try {
        const vectors = await embedTextsInProjectSnapshot({
          texts: textsToEmbed,
          modelSig: input.modelSig,
          ratingScope,
          computeBatch: input.embedBatch,
          signal: input.signal,
        });
        if (vectors.length === textsToEmbed.length) {
          let cursor = 0;
          if (needQuery) {
            queryVec = vectors[cursor++]!;
          }
          for (const c of missingCards) {
            cardVecs.set(c.cardId, vectors[cursor++]!);
          }
        }
      } catch (err) {
        if (input.signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
          throw err;
        }
        // Gracefully degrade to lexical fallback on transient embedding failures.
      }
    }
  }

  const hasVectors = Boolean(queryVec && queryVec.length > 0 && cardVecs.size > 0);
  const scoringMode: 'vector' | 'lexical-fallback' = hasVectors ? 'vector' : 'lexical-fallback';
  const expandThreshold = input.expandThreshold ?? 0.45;
  const maxExpandedCards = Math.max(0, Math.floor(input.maxExpandedCards ?? 6));
  const tokenBudget = Number.isFinite(input.tokenBudget)
    ? Math.max(0, Math.floor(input.tokenBudget!))
    : 4000;
  if (tokenBudget === 0) {
    return {
      expandedCards: [],
      foldedCards: [],
      excludedByRatingTrack,
      totalTokens: 0,
      scoringMode,
      renderedExpandedBlock: '',
      renderedFoldedIndexBlock: '',
    };
  }

  const vectorCosines = new Map<string, number>();
  if (hasVectors && queryVec) {
    const qF32 = toFloat32Array(queryVec);
    const dim = qF32.length;
    const blobCardIds: string[] = [];
    const blobs: Buffer[] = [];
    for (const card of eligibleCards) {
      const vec = cardVecs.get(card.cardId);
      if (vec && vec.length === dim) {
        blobCardIds.push(card.cardId);
        blobs.push(toLeFloat32Buffer(vec));
      }
    }
    if (blobs.length > 0) {
      const hits = batchCosineTopK(qF32, blobs, dim, blobs.length, -2.0, false);
      for (const hit of hits) {
        vectorCosines.set(blobCardIds[hit.index]!, hit.cosine);
      }
    }
  }

  const scored = eligibleCards.map((card) => {
    const vec = cardVecs.get(card.cardId);
    const similarity =
      hasVectors && queryVec && vec && vec.length === queryVec.length
        ? (vectorCosines.get(card.cardId) ?? 0)
        : lexicalOverlapScore(input.query, card);
    return {
      card,
      similarity: Number(similarity.toFixed(4)),
    };
  });

  // Sort: pinned first, then highest similarity, then explicit priority, then deterministic cardId.
  scored.sort(
    (a, b) =>
      Number(Boolean(b.card.pinned)) - Number(Boolean(a.card.pinned)) ||
      b.similarity - a.similarity ||
      (b.card.priority ?? 0) - (a.card.priority ?? 0) ||
      a.card.cardId.localeCompare(b.card.cardId),
  );

  // Reserve minimum tokens for folded 1-line index entries so folded cards remain discoverable.
  const foldedReserveTokens = scored.reduce(
    (sum, s) => sum + estimateTokens(formatFoldedPointer(s.card)) + 2,
    0,
  );
  const expandedBudget = Math.max(
    0,
    tokenBudget - Math.min(foldedReserveTokens, Math.floor(tokenBudget * 0.35)),
  );

  const expandedCards: FoldedCardDecision[] = [];
  const foldedCards: FoldedCardDecision[] = [];
  let expandedTokensUsed = 0;
  let nonPinnedExpandedCount = 0;

  for (const { card, similarity } of scored) {
    const isPinned = Boolean(card.pinned);
    const qualifiesByScore =
      similarity >= expandThreshold && nonPinnedExpandedCount < maxExpandedCards;

    if (isPinned || qualifiesByScore) {
      const rendered = formatExpandedCard(card);
      const tokens = estimateTokens(rendered) + 4;
      if (
        expandedTokensUsed + tokens <= expandedBudget ||
        (isPinned && expandedCards.length === 0 && tokens <= tokenBudget)
      ) {
        expandedCards.push({
          cardId: card.cardId,
          name: card.name,
          mode: 'expanded',
          reason: isPinned
            ? 'pinned'
            : scoringMode === 'vector'
              ? 'semantic-match'
              : 'lexical-match',
          similarity,
          renderedText: rendered,
          estimatedTokens: tokens,
        });
        expandedTokensUsed += tokens;
        if (!isPinned) nonPinnedExpandedCount += 1;
        continue;
      }
      // Budget exceeded -> gracefully fold to 1-line pointer
      const pointer = formatFoldedPointer(card);
      foldedCards.push({
        cardId: card.cardId,
        name: card.name,
        mode: 'folded',
        reason: 'folded-budget',
        similarity,
        renderedText: pointer,
        estimatedTokens: estimateTokens(pointer) + 2,
      });
      continue;
    }

    const pointer = formatFoldedPointer(card);
    foldedCards.push({
      cardId: card.cardId,
      name: card.name,
      mode: 'folded',
      reason: 'folded-below-threshold',
      similarity,
      renderedText: pointer,
      estimatedTokens: estimateTokens(pointer) + 2,
    });
  }

  // Fit folded index lines within remaining token budget
  const remainingBudget = Math.max(0, tokenBudget - expandedTokensUsed);
  const keptFolded: FoldedCardDecision[] = [];
  let foldedTokensUsed = 0;
  for (const item of foldedCards) {
    if (foldedTokensUsed + item.estimatedTokens > remainingBudget) break;
    keptFolded.push(item);
    foldedTokensUsed += item.estimatedTokens;
  }

  const renderedExpandedBlock = expandedCards.map((c) => c.renderedText).join('\n\n');
  const renderedFoldedIndexBlock =
    keptFolded.length > 0
      ? `[已折叠设定卡索引（共 ${keptFolded.length} 张，按需经 recall_story 展开）]\n${keptFolded.map((c) => c.renderedText).join('\n')}`
      : '';

  return {
    expandedCards,
    foldedCards: keptFolded,
    excludedByRatingTrack,
    totalTokens: expandedTokensUsed + foldedTokensUsed,
    scoringMode,
    renderedExpandedBlock,
    renderedFoldedIndexBlock,
  };
}
