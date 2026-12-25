import path from 'node:path';
import type Database from 'better-sqlite3';
import {
  foldPathForDenyOrKey,
  type EffectiveRatingTrack,
  type NativeReadContext,
} from '@closure/shared-contracts';
import {
  queryEpistemicBeliefVectors,
  readEpistemicBeliefVersionStamp,
} from '../db/epistemicDistortedVectorIndex';
import { LruTtlCache } from '@closure/shell-core/research/netGuard';
import type { StoryGraphHealthMetrics } from './storyGraph';
import type { ThreeWayRetrievalResult, ThreeWayRetrievedHit } from './threeWayRetrieval';

export interface ThreeWayPovContext {
  readonly kind: NativeReadContext['pov']['kind'];
  readonly subjectId?: string;
  readonly cardId?: string;
  readonly storyTimeOrdinal?: number;
}
export interface ThreeWayGenCacheKeyInput {
  readonly projectDir: string;
  readonly activeGeneration: number;
  readonly graphGeneration: number;
  readonly effectiveRatingTrack: EffectiveRatingTrack;
  readonly povKey: string;
  readonly query: string;
  readonly chapterTimeHorizon: number;
  readonly topK: number;
  readonly modelSig?: string;
  readonly epistemicStamp?: string;
}

export const DEFAULT_THREE_WAY_CACHE_TTL_MS = 5 * 60 * 1000;
export const DEFAULT_THREE_WAY_CACHE_CAPACITY = 128;

export const formatThreeWayPovKey = (pov?: ThreeWayPovContext): string =>
  !pov || pov.kind !== 'character'
    ? (pov?.kind ?? 'author')
    : `character:${pov.subjectId?.trim() ?? ''}:${pov.cardId?.trim() ?? ''}:${pov.storyTimeOrdinal ?? ''}`;

export const buildThreeWayGenCacheKey = (i: ThreeWayGenCacheKeyInput): string =>
  [
    foldPathForDenyOrKey(path.resolve(i.projectDir.trim())),
    i.activeGeneration,
    i.graphGeneration,
    i.effectiveRatingTrack,
    i.povKey,
    Math.floor(i.chapterTimeHorizon),
    i.topK,
    i.modelSig?.trim() ?? '',
    i.epistemicStamp ?? '',
    i.query.replace(/\r\n?/g, '\n').trim(),
  ].join('\0');

export function readProjectGenerationsSafe(
  db: Database.Database,
  projectId: string,
  includeEpistemicStamp: boolean,
): { activeGeneration: number; graphGeneration: number; epistemicStamp: string } {
  let activeGeneration = 0,
    graphGeneration = 0;
  try {
    const r = db
      .prepare(
        'SELECT active_generation AS a,graph_generation AS g FROM project_meta WHERE singleton=1',
      )
      .get() as { a?: number; g?: number } | undefined;
    [activeGeneration, graphGeneration] = [r?.a ?? 0, r?.g ?? 0];
  } catch {
    // Keep defaults when project_meta is absent.
  }
  const epistemicStamp = includeEpistemicStamp
    ? readEpistemicBeliefVersionStamp(db, projectId)
    : '';
  return { activeGeneration, graphGeneration, epistemicStamp };
}

export const cloneThreeWayRetrievalResult = (
  r: ThreeWayRetrievalResult,
): ThreeWayRetrievalResult => ({
  hits: r.hits.map((h) => ({
    ...h,
    channels: [...h.channels],
    vector: h.vector ? new Float32Array(h.vector) : h.vector,
    ...(h.metadata ? { metadata: structuredClone(h.metadata) } : {}),
  })),
  diagnostics: {
    ...r.diagnostics,
    graphHealth: { ...r.diagnostics.graphHealth },
    recentWindowExcludedChapters: [...r.diagnostics.recentWindowExcludedChapters],
    dedupStats: { ...r.diagnostics.dedupStats },
  },
});

export class ThreeWayGenCache {
  private readonly cache: LruTtlCache<ThreeWayRetrievalResult>;
  private hits = 0;
  private misses = 0;
  constructor(opts?: { ttlMs?: number; capacity?: number; now?: () => number }) {
    this.cache = new LruTtlCache(
      opts?.ttlMs ?? DEFAULT_THREE_WAY_CACHE_TTL_MS,
      opts?.capacity ?? DEFAULT_THREE_WAY_CACHE_CAPACITY,
      opts?.now,
    );
  }
  get(key: string): ThreeWayRetrievalResult | undefined {
    const hit = this.cache.get(key);
    if (!hit) return ((this.misses += 1), undefined);
    this.hits += 1;
    return cloneThreeWayRetrievalResult(hit);
  }
  set(key: string, value: ThreeWayRetrievalResult): void {
    this.cache.set(key, cloneThreeWayRetrievalResult(value));
  }
  getStats = () => ({ size: this.cache.size, hits: this.hits, misses: this.misses });
}

let sharedCache: ThreeWayGenCache | undefined;
export const getSharedThreeWayGenCache = (): ThreeWayGenCache =>
  (sharedCache ??= new ThreeWayGenCache());
export const resetSharedThreeWayGenCacheForTest = (): void => {
  sharedCache = undefined;
};

export function executeCharacterPovEpistemicRetrieval(input: {
  db: Database.Database;
  projectId: string;
  povContext: ThreeWayPovContext;
  fallbackHorizon: number;
  targetTrack?: EffectiveRatingTrack;
  ratingScope?: 'general' | 'adult_only';
  query: string;
  queryUnit: Float32Array | null;
  vecDegradedReason?: string;
  topK: number;
  recentWindowExcludedChapters: readonly string[];
}): ThreeWayRetrievalResult {
  const { db, projectId, povContext, query, queryUnit, topK, vecDegradedReason } = input;
  const beliefHits = queryEpistemicBeliefVectors({
    db,
    projectId,
    characterIds: [povContext.subjectId ?? '', povContext.cardId ?? ''].filter(Boolean),
    storyTimeOrdinal: povContext.storyTimeOrdinal ?? input.fallbackHorizon,
    targetTrack: input.targetTrack,
    ratingScope: input.ratingScope,
    query,
    ...(queryUnit ? { queryVector: queryUnit } : {}),
    topK,
  });
  const hits: ThreeWayRetrievedHit[] = beliefHits.map((b) => ({
    id: b.beliefId,
    chunkKey: b.beliefId,
    fileRelPath: `epistemic/${b.beliefId}`,
    chapterId: null,
    chapterOrder: b.storyTimeOrdinal,
    text: b.subjectiveText,
    ratingScope: b.ratingScope,
    score: b.cosineScore,
    rrfScore: b.cosineScore,
    cosineScore: b.cosineScore,
    channels: ['vec_primary'],
    vector: b.vector ?? null,
    metadata: {
      epistemicBelief: true,
      characterId: b.characterId,
      tier: b.tier,
      storyTimeOrdinal: b.storyTimeOrdinal,
      contentHash: b.contentHash,
    },
  }));
  const vecBackend = vecDegradedReason
    ? 'degraded'
    : !queryUnit
      ? 'disabled'
      : beliefHits[0]?.backend === 'sqlite-vec'
        ? 'sqlite-vec'
        : 'js-cosine-fallback';
  const n = hits.length;
  const graphHealth: StoryGraphHealthMetrics = {
    omega: 0,
    degradedFallback: false,
    activeNodeCount: 0,
    activeEdgeCount: 0,
    giantComponentRatio: 0,
    densityScore: 0,
    hubDominancePenalty: 0,
    reason: 'empty',
  };
  const dedupStats = {
    inputCount: n,
    afterTier1Count: n,
    outputCount: n,
    tier1MergedCount: 0,
    tier2VectorPrunedCount: 0,
    cauchySchwarzEarlyExits: 0,
    unvectorizedRetainedCount: hits.filter((h) => !h.vector).length,
  };
  return {
    hits,
    diagnostics: {
      ftsCount: 0,
      vecPrimaryCount: n,
      vecResidualCount: 0,
      vecBackend,
      ...(vecDegradedReason ? { vecDegradedReason } : {}),
      graphChunkCount: 0,
      graphHealth,
      graphFallbackTriggered: false,
      recentWindowExcludedChapters: input.recentWindowExcludedChapters,
      dedupStats,
    },
  };
}
