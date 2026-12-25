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

import { cauchySchwarzDedupIndices } from '@closure/native-core';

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

function toFloat32Buffer(
  raw: Float32Array | readonly number[] | null | undefined,
): { buf: Buffer; dim: number } | null {
  if (!raw || raw.length === 0) return null;
  const f32 = raw instanceof Float32Array ? raw : Float32Array.from(raw);
  return {
    buf: Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength),
    dim: f32.length,
  };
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

  // Tier 2: Rust R5 Cauchy-Schwarz pruned cosine dedup with mandatory retention for unvectorized items.
  const cosineThreshold = options.cosineThreshold ?? 0.92;
  const blockSize = options.cauchyBlockSize ?? 16;

  let dim = 0;
  const vectorBlobs: Array<Buffer | null> = tier1Merged.map((item) => {
    const converted = toFloat32Buffer(item.vector);
    if (!converted) return null;
    if (dim === 0) dim = converted.dim;
    return converted.dim === dim ? converted.buf : null;
  });

  const deduped = cauchySchwarzDedupIndices(
    vectorBlobs,
    dim,
    cosineThreshold,
    blockSize,
    options.limit !== undefined && options.limit >= 0 ? options.limit : undefined,
  );
  const finalItems = deduped.keptIndices.map((idx) => tier1Merged[idx]!);

  return {
    items: finalItems,
    stats: {
      inputCount: items.length,
      afterTier1Count: tier1Merged.length,
      outputCount: finalItems.length,
      tier1MergedCount: items.length - tier1Merged.length,
      tier2VectorPrunedCount: deduped.prunedCount,
      cauchySchwarzEarlyExits: deduped.earlyExits,
      unvectorizedRetainedCount: deduped.unvectorizedRetainedCount,
    },
  };
}
