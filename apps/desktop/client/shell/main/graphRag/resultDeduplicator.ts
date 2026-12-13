/**
 * Two-Tier Result Deduplicator for 3-Way Orthogonal Retrieval (100% clean-room TS):
 *
 * Tier 1 — Transitive Identity-Equivalence Deduplication (Union-Find):
 *   Merges items sharing any exact identity key (`entityId`, `chapterId + span`, or `chunkKey`)
 *   transitively across retrieval channels (`fts5`, `vec_primary`, `vec_residual`, `story_graph`),
 *   keeping the highest fused score, best available vector, and union of channel provenance.
 *
 * Tier 2 — Cauchy-Schwarz Suffix-Norm Pruned Cosine Deduplication:
 *   For vectorized candidates sorted by score descending, eliminates near-duplicate semantic hits
 *   with `cosine(a, b) >= cosineThreshold`. Uses exact Cauchy-Schwarz suffix-norm upper-bound
 *   pruning (`partialDot + suffixNormA[k] * suffixNormB[k] < cosineThreshold`) for zero-false-negative
 *   early termination.
 *
 * HARD INVARIANT:
 *   Items WITHOUT vectors (pure FTS5 hits, setting cards, ledger facts) are ALWAYS retained
 *   verbatim in Tier 2 and NEVER dropped by semantic deduplication!
 */

export type RetrievalChannelTag = 'fts5' | 'vec_primary' | 'vec_residual' | 'story_graph';

export interface DeduplicatableHit {
  readonly id: string;
  readonly entityId?: string | null;
  readonly chunkKey?: string | null;
  readonly chapterId?: string | null;
  readonly chapterOrder?: number | null;
  readonly charStart?: number | null;
  readonly charEnd?: number | null;
  readonly text: string;
  readonly score: number;
  readonly channels: readonly RetrievalChannelTag[];
  readonly vector?: Float32Array | readonly number[] | null;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface DeduplicationStats {
  readonly inputCount: number;
  readonly afterTier1Count: number;
  readonly outputCount: number;
  readonly tier1MergedCount: number;
  readonly tier2VectorPrunedCount: number;
  readonly cauchySchwarzEarlyExits: number;
  readonly unvectorizedRetainedCount: number;
}

export interface DeduplicateOptions {
  /** Cosine similarity threshold above which lower-ranked vectorized items are deduped. Default: 0.92. */
  readonly cosineThreshold?: number;
  /** Block stride for Cauchy-Schwarz suffix-norm early-exit check. Default: 16. */
  readonly cauchyBlockSize?: number;
  /** Maximum results to return after deduplication. Default: unlimited. */
  readonly limit?: number;
}

export interface DeduplicateResult<T extends DeduplicatableHit> {
  readonly items: T[];
  readonly stats: DeduplicationStats;
}

interface NormalizedVectorWithSuffix {
  readonly unit: Float32Array;
  readonly suffixNorm: Float32Array;
}

class UnionFind {
  private readonly parent: Int32Array;

  constructor(size: number) {
    this.parent = new Int32Array(size);
    for (let i = 0; i < size; i++) this.parent[i] = i;
  }

  find(x: number): number {
    let root = x;
    while (this.parent[root]! !== root) {
      root = this.parent[root]!;
    }
    let cur = x;
    while (this.parent[cur]! !== root) {
      const next = this.parent[cur]!;
      this.parent[cur] = root;
      cur = next;
    }
    return root;
  }

  union(a: number, b: number): void {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra !== rb) {
      this.parent[rb] = ra;
    }
  }
}

function extractIdentityKeys(item: DeduplicatableHit): string[] {
  const keys: string[] = [];
  if (item.entityId && item.entityId.trim().length > 0) {
    keys.push(`entity:${item.entityId.trim()}`);
  }
  if (item.chunkKey && item.chunkKey.trim().length > 0) {
    keys.push(`chunk:${item.chunkKey.trim()}`);
  }
  if (
    item.chapterId &&
    item.chapterId.trim().length > 0 &&
    typeof item.charStart === 'number' &&
    typeof item.charEnd === 'number' &&
    item.charEnd > item.charStart
  ) {
    keys.push(`span:${item.chapterId.trim()}:${item.charStart}:${item.charEnd}`);
  }
  return keys;
}

/**
 * Normalize a vector to unit L2 norm and precompute exact suffix L2 norms:
 * `suffixNorm[i] = sqrt(sum_{j=i..d-1} unit[j]^2)`.
 */
export function buildUnitVectorWithSuffixNorm(
  raw: Float32Array | readonly number[] | null | undefined,
): NormalizedVectorWithSuffix | null {
  if (!raw || raw.length === 0) return null;
  const dim = raw.length;
  let normSq = 0;
  for (let i = 0; i < dim; i++) {
    const v = raw[i]!;
    if (!Number.isFinite(v)) return null;
    normSq += v * v;
  }
  if (normSq <= 1e-12) return null;
  const invNorm = 1 / Math.sqrt(normSq);

  const unit = new Float32Array(dim);
  for (let i = 0; i < dim; i++) {
    unit[i] = raw[i]! * invNorm;
  }

  // Exact suffix L2 norms computed right-to-left in O(d).
  const suffixNorm = new Float32Array(dim + 1);
  let tailSq = 0;
  for (let i = dim - 1; i >= 0; i--) {
    tailSq += unit[i]! * unit[i]!;
    suffixNorm[i] = Math.sqrt(tailSq);
  }
  suffixNorm[dim] = 0;

  return { unit, suffixNorm };
}

/**
 * Exact Cauchy-Schwarz suffix-norm pruned cosine threshold check:
 * Returns `{ aboveThreshold, earlyExited, similarity }` with ZERO false negatives because
 * `|sum_{j=k..d-1} a[j]*b[j]| <= suffixNormA[k] * suffixNormB[k]` by Cauchy-Schwarz.
 */
export function isCosineAboveThresholdPruned(
  a: NormalizedVectorWithSuffix,
  b: NormalizedVectorWithSuffix,
  threshold: number,
  blockSize = 16,
): { aboveThreshold: boolean; earlyExited: boolean; similarity: number } {
  const dim = a.unit.length;
  if (dim !== b.unit.length) {
    return { aboveThreshold: false, earlyExited: false, similarity: 0 };
  }

  const stride = Number.isFinite(blockSize) ? Math.max(1, Math.floor(blockSize)) : 16;
  let partialDot = 0;

  for (let i = 0; i < dim; ) {
    const end = Math.min(dim, i + stride);
    for (let j = i; j < end; j++) {
      partialDot += a.unit[j]! * b.unit[j]!;
    }
    i = end;
    if (i < dim) {
      const maxPossibleRemaining = a.suffixNorm[i]! * b.suffixNorm[i]!;
      // Cauchy-Schwarz upper bound: even if the entire suffix aligns perfectly, cosine < threshold.
      if (partialDot + maxPossibleRemaining < threshold - 1e-7) {
        return { aboveThreshold: false, earlyExited: true, similarity: partialDot };
      }
      // Optional lower-bound early accept: even if suffix is completely anti-aligned, cosine >= threshold.
      if (partialDot - maxPossibleRemaining >= threshold + 1e-7) {
        return { aboveThreshold: true, earlyExited: true, similarity: partialDot };
      }
    }
  }

  return { aboveThreshold: partialDot >= threshold, earlyExited: false, similarity: partialDot };
}

/**
 * Execute two-tier deduplication:
 * 1. Tier 1: Transitive identity equivalence across `entityId`, `chunkKey`, and `chapterId+span`;
 * 2. Tier 2: Cauchy-Schwarz pruned cosine dedup for vectorized hits, while unconditionally
 *    retaining every unvectorized entry (pure FTS5 / setting cards / ledger facts).
 */
export function deduplicateRetrievalResults<T extends DeduplicatableHit>(
  items: readonly T[],
  options: DeduplicateOptions = {},
): DeduplicateResult<T> {
  if (items.length === 0) {
    return {
      items: [],
      stats: {
        inputCount: 0,
        afterTier1Count: 0,
        outputCount: 0,
        tier1MergedCount: 0,
        tier2VectorPrunedCount: 0,
        cauchySchwarzEarlyExits: 0,
        unvectorizedRetainedCount: 0,
      },
    };
  }

  // Tier 1: Transitive identity-equivalence grouping via Union-Find.
  const uf = new UnionFind(items.length);
  const firstOwnerByKey = new Map<string, number>();

  for (let i = 0; i < items.length; i++) {
    const keys = extractIdentityKeys(items[i]!);
    for (const key of keys) {
      const owner = firstOwnerByKey.get(key);
      if (owner === undefined) {
        firstOwnerByKey.set(key, i);
      } else {
        uf.union(owner, i);
      }
    }
  }

  const groups = new Map<number, number[]>();
  for (let i = 0; i < items.length; i++) {
    const root = uf.find(i);
    const list = groups.get(root) ?? [];
    list.push(i);
    groups.set(root, list);
  }

  const tier1Merged: T[] = [];
  for (const indices of groups.values()) {
    // Pick highest-scoring representative, merge channels and keep first valid vector.
    indices.sort((a, b) => items[b]!.score - items[a]!.score || a - b);
    const best = items[indices[0]!]!;
    const channelSet = new Set<RetrievalChannelTag>();
    let bestVector = best.vector ?? null;
    for (const idx of indices) {
      const member = items[idx]!;
      for (const ch of member.channels) channelSet.add(ch);
      if (!bestVector && member.vector && member.vector.length > 0) {
        bestVector = member.vector;
      }
    }
    tier1Merged.push({
      ...best,
      channels: [...channelSet],
      vector: bestVector,
    });
  }

  tier1Merged.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));

  // Tier 2: Cauchy-Schwarz pruned cosine dedup with mandatory retention for unvectorized items.
  const cosineThreshold = options.cosineThreshold ?? 0.92;
  const blockSize = options.cauchyBlockSize ?? 16;

  const kept: T[] = [];
  const keptVectors: NormalizedVectorWithSuffix[] = [];
  let tier2VectorPrunedCount = 0;
  let cauchySchwarzEarlyExits = 0;
  let unvectorizedRetainedCount = 0;

  for (const item of tier1Merged) {
    const vec = buildUnitVectorWithSuffixNorm(item.vector);
    if (!vec) {
      // HARD GUARANTEE: Unvectorized items (pure FTS5 / setting cards / ledger facts) are NEVER dropped.
      kept.push(item);
      unvectorizedRetainedCount += 1;
      continue;
    }

    let isDuplicate = false;
    for (const existingVec of keptVectors) {
      const check = isCosineAboveThresholdPruned(vec, existingVec, cosineThreshold, blockSize);
      if (check.earlyExited) cauchySchwarzEarlyExits += 1;
      if (check.aboveThreshold) {
        isDuplicate = true;
        break;
      }
    }

    if (isDuplicate) {
      tier2VectorPrunedCount += 1;
      continue;
    }

    kept.push(item);
    keptVectors.push(vec);
  }

  const finalItems =
    options.limit !== undefined && options.limit >= 0 ? kept.slice(0, options.limit) : kept;

  return {
    items: finalItems,
    stats: {
      inputCount: items.length,
      afterTier1Count: tier1Merged.length,
      outputCount: finalItems.length,
      tier1MergedCount: items.length - tier1Merged.length,
      tier2VectorPrunedCount,
      cauchySchwarzEarlyExits,
      unvectorizedRetainedCount,
    },
  };
}
