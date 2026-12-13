/**
 * SearchBoost Web+X community merge (10-11-search-boost-x child).
 *
 * Faithful TS port of vendored `upstream/x/community.js` — the FINAL Web/X
 * aggregation. All votes retain their original provider rank; X posts enter
 * the same fused ranking the web results use (weights extended with the two
 * X sources); non-X web rows pass through untouched. Honest provenance: the
 * contribution weights list only sources that actually contributed kept rows.
 */
import {
  logicalEngine,
  type FusedProvenance,
  normalizeSearchHit,
  publicFusedRow,
  rankFusedRows,
  type PublicFusedRow,
  type ProviderHit,
} from './searchBoostFusion';
import { createXPipeline, type XPipelineArgs, type XPost } from './searchBoostXPipeline';

export interface MergeCommunityOptions {
  query: string;
  recency: 'day' | 'week' | 'month' | 'year' | null;
  effectiveWeights: Record<string, number>;
  xArgs: XPipelineArgs;
}

export interface MergedCommunityResult {
  results: PublicFusedRow[];
  note?: string;
  contributionWeights: Record<string, number>;
}

export function mergeCommunityResults(
  web: readonly PublicFusedRow[],
  posts: readonly XPost[],
  opts: MergeCommunityOptions,
): MergedCommunityResult {
  const filtered = createXPipeline(opts.xArgs, 30).finish(
    [
      {
        source: 'web',
        data: web
          .filter((r) => r.kind === 'x')
          .map((r) => ({ ...r, text: r.snippet, created_at: r.published ?? undefined })),
      },
      { source: 'community', data: posts },
    ],
    { limitResults: false },
  );
  const weights: Record<string, number> = {
    ...opts.effectiveWeights,
    'x-official': 1,
    'x-fallback': 1,
  };
  const xRows = filtered.items.flatMap((item) => {
    const p = item as XPost;
    const engineRanks: Record<string, number> = {};
    for (const [name, rank] of Object.entries(p.engineRanks ?? {})) {
      const engine = logicalEngine(name);
      if (Object.hasOwn(weights, engine))
        engineRanks[engine] = Math.min(engineRanks[engine] ?? Infinity, rank);
    }
    const normalized = normalizeSearchHit({
      url: p.url,
      title: `${p.author || p.username || 'X post'}: ${p.text.slice(0, 120)}`,
      snippet: p.text,
      published: p.created_at,
    } as ProviderHit);
    if (!normalized) return [];
    return [
      {
        ...normalized,
        engines: Object.keys(engineRanks).sort(),
        engineRanks,
        provenance: [
          ...((p.provenance ?? []) as NonNullable<XPost['provenance']>).map(
            (entry): FusedProvenance => ({
              engine: entry.engine ?? 'x',
              rank: entry.rank ?? 1,
              variant: entry.variant ?? 'x',
              url: entry.url ?? normalized.url,
              title: entry.title ?? normalized.title,
              snippet: entry.snippet ?? normalized.snippet,
              published: entry.published ?? null,
            }),
          ),
          ...Object.entries(engineRanks).map(
            ([engine, rank]): FusedProvenance => ({
              engine,
              rank,
              variant: 'x',
              url: normalized.url,
              title: normalized.title,
              snippet: normalized.snippet,
              published: normalized.published ?? null,
            }),
          ),
        ],
        dateStatus: normalized.published ? ('known' as const) : ('unknown' as const),
      },
    ];
  });
  const ranked = rankFusedRows(xRows, opts.query, opts.recency, weights);
  const results = [
    ...web.filter((r) => r.kind !== 'x'),
    ...ranked.map((row) => publicFusedRow(row)),
  ].sort((a, b) => b.score - a.score);
  // Source weights this aggregation really used: zero-weight engines never
  // reached the fused score, and an X source is listed only when a kept row
  // carries it as provenance.
  const contributors = new Set(results.flatMap((row) => row.engines));
  const contributionWeights = Object.fromEntries(
    Object.entries(weights).filter(
      ([engine, weight]) => contributors.has(engine) && Number.isFinite(weight) && weight > 0,
    ),
  );
  return {
    results,
    ...(filtered.note ? { note: filtered.note } : {}),
    contributionWeights,
  };
}
