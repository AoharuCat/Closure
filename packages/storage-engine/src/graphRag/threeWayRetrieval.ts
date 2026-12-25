import type Database from 'better-sqlite3';
import {
  batchCosineTopK,
  computeResidualQueryVector as computeResidualQueryVectorNative,
  fuseRrfRankings,
  normalizeVectorL2 as normalizeVectorL2Native,
  type RrfArmInput,
} from '@closure/native-core';
import type { EffectiveRatingTrack, RatingScope } from '@closure/shared-contracts';
import { resolveAllowedRatingScopes } from '../db/projectLedgerEvents';
import { resolveNarrativeOrderMap } from '../db/projectLedgerTemporal';
import {
  decodeFloat32Blob,
  encodeFloat32Blob,
  getSharedEmbeddingCache,
  type EmbeddingRatingScope,
  type SharedEmbeddingCache,
} from '../db/sharedEmbeddingCache';
import { stripRestrictedTextBlocks } from '@closure/shell-core/core/restrictedBlockSanitizer';
import {
  deduplicateRetrievalResults,
  type DeduplicatableHit,
  type DeduplicationStats,
  type RetrievalChannelTag,
} from './resultDeduplicator';
import {
  diffuseStoryGraph,
  loadPrunedStoryGraphFromDb,
  matchStoryGraphSeeds,
  type StoryGraphEdge,
  type StoryGraphHealthMetrics,
  type StoryGraphNode,
} from './storyGraph';
import { executeCharacterPovEpistemicRetrieval, type ThreeWayPovContext } from './threeWayGenCache';

export const THREE_WAY_RRF_K = 60;

export interface ThreeWayRetrievedHit extends DeduplicatableHit {
  readonly chunkKey: string;
  readonly fileRelPath: string;
  readonly chapterId: string | null;
  readonly chapterOrder: number | null;
  readonly ratingScope: RatingScope;
  readonly rrfScore: number;
  readonly cosineScore?: number;
  readonly graphScore?: number;
}

export interface ThreeWayRetrievalDiagnostics {
  readonly ftsCount: number;
  readonly vecPrimaryCount: number;
  readonly vecResidualCount: number;
  readonly vecBackend: 'sqlite-vec' | 'js-cosine-fallback' | 'degraded' | 'disabled';
  readonly vecDegradedReason?: string;
  readonly graphChunkCount: number;
  readonly graphHealth: StoryGraphHealthMetrics;
  readonly graphFallbackTriggered: boolean;
  readonly recentWindowExcludedChapters: readonly string[];
  readonly dedupStats: DeduplicationStats;
}

export interface ThreeWayRetrievalResult {
  readonly hits: ThreeWayRetrievedHit[];
  readonly diagnostics: ThreeWayRetrievalDiagnostics;
}

export interface ThreeWayExtraCandidate {
  readonly id: string;
  readonly entityId?: string | null;
  readonly chunkKey?: string | null;
  readonly chapterId?: string | null;
  readonly chapterOrder?: number | null;
  readonly text: string;
  readonly score: number;
  readonly channels: readonly RetrievalChannelTag[];
  readonly ratingScope: RatingScope;
  readonly vector?: Float32Array | readonly number[] | null;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface ThreeWayRetrievalInput {
  readonly db: Database.Database;
  readonly projectDir: string;
  readonly projectId: string;
  readonly query: string;
  readonly chapterOrder: readonly string[];
  readonly chapterTimeHorizon: number;
  readonly targetTrack?: EffectiveRatingTrack;
  readonly ratingScope?: RatingScope;
  readonly recentWindowChapters?: number;
  readonly topK?: number;
  readonly modelSig?: string;
  readonly queryVector?: Float32Array | readonly number[];
  readonly embedQuery?: (
    texts: readonly string[],
    signal?: AbortSignal,
  ) => Promise<readonly (readonly number[] | Float32Array)[]>;
  readonly embeddingCache?: SharedEmbeddingCache;
  readonly storyGraph?: {
    readonly nodes: readonly StoryGraphNode[];
    readonly edges: readonly StoryGraphEdge[];
  };
  readonly seedNodeIds?: readonly string[];
  readonly extraCandidates?: readonly ThreeWayExtraCandidate[];
  readonly residualAlpha?: number;
  readonly cosineDedupThreshold?: number;
  readonly omegaFallbackThreshold?: number;
  readonly generationId?: number;
  readonly povContext?: ThreeWayPovContext;
  readonly signal?: AbortSignal;
}

interface ChunkDbRow {
  chunk_key: string;
  file_rel_path: string;
  chapter_id: string | null;
  chunk_index: number;
  char_start: number;
  char_end: number;
  rating_scope: RatingScope;
  text_content: string;
  embedding_blob: Buffer | null;
  embedding_dim: number;
}

interface LightweightVecRow {
  chunk_key: string;
  chapter_id: string | null;
  embedding_blob: Buffer;
  embedding_dim: number;
  distance?: number;
}

interface ScoredVecCandidate {
  chunkKey: string;
  chapterId: string | null;
  chapterOrder: number | null;
  vector: Float32Array;
  cosine: number;
}

const CJK_SHORT_RE = /[\u3400-\u9fff\uf900-\ufaff]/;
const CHUNK_SELECT_COLS =
  'c.chunk_key, c.file_rel_path, c.chapter_id, c.chunk_index, c.char_start, c.char_end, c.rating_scope, c.text_content, c.embedding_blob, c.embedding_dim';

const normalizeScope = (scope?: RatingScope): RatingScope =>
  scope === 'adult_only' ? 'adult_only' : 'general';
const normalizeChapterId = (raw: string): string => raw.replace(/\.md$/i, '').trim();
const isAbortError = (err: unknown, signal?: AbortSignal): boolean =>
  Boolean(signal?.aborted) || (err instanceof Error && err.name === 'AbortError');

function isWithinHorizon(
  chapterId: string | null,
  orderOf: ReadonlyMap<string, number>,
  horizon: number,
  excludedChapters?: ReadonlySet<string>,
): { allowed: boolean; chapterOrder: number | null } {
  if (!chapterId) return { allowed: true, chapterOrder: null };
  const clean = normalizeChapterId(chapterId);
  if (excludedChapters?.has(clean)) return { allowed: false, chapterOrder: null };
  const ord = orderOf.get(clean) ?? orderOf.get(chapterId);
  return ord === undefined
    ? { allowed: false, chapterOrder: null }
    : { allowed: ord <= horizon, chapterOrder: ord };
}

export function interleaveByChapterRoundRobin<T extends { readonly chapterId: string | null }>(
  rankedItems: readonly T[],
  limit: number,
): T[] {
  if (!rankedItems.length || limit <= 0) return [];
  const buckets = new Map<string, T[]>();
  const bucketOrder: string[] = [];
  for (const item of rankedItems) {
    const key = item.chapterId ? normalizeChapterId(item.chapterId) : '__non_chapter__';
    let list = buckets.get(key);
    if (!list) {
      list = [];
      buckets.set(key, list);
      bucketOrder.push(key);
    }
    list.push(item);
  }
  const out: T[] = [];
  for (let round = 0; out.length < limit; round++) {
    let emitted = 0;
    for (const key of bucketOrder) {
      const list = buckets.get(key)!;
      if (round >= list.length) continue;
      out.push(list[round]!);
      emitted += 1;
      if (out.length >= limit) break;
    }
    if (!emitted) break;
  }
  return out;
}

function normalizeVectorL2(vec: Float32Array | readonly number[]): Float32Array | null {
  if (vec.length === 0) return null;
  return normalizeVectorL2Native(vec instanceof Float32Array ? vec : Float32Array.from(vec));
}

/** Clean-room Residual Second-Hop Query Vector backed by Rust `@closure/native-core`. */
export function computeResidualQueryVector(
  queryUnit: Float32Array,
  primaryVectors: readonly Float32Array[],
  alpha = 0.85,
  minResidualNorm = 0.12,
): Float32Array | null {
  if (primaryVectors.length === 0) return null;
  const primaryBlobs = primaryVectors.map((vec) => encodeFloat32Blob(vec));
  return computeResidualQueryVectorNative(queryUnit, primaryBlobs, alpha, minResidualNorm);
}

function resolveActiveGenerationId(db: Database.Database, explicitGen?: number): number {
  if (explicitGen !== undefined) return explicitGen;
  const row = db.prepare('SELECT active_generation FROM project_meta WHERE singleton = 1').get() as
    | { active_generation: number }
    | undefined;
  return row?.active_generation ?? 0;
}

function buildChapterSqlFilter(
  columnExpr: string,
  allowedChapterIds: readonly string[],
): { sql: string; params: string[] } {
  if (allowedChapterIds.length === 0) return { sql: `AND ${columnExpr} IS NULL`, params: [] };
  const expanded: string[] = [];
  for (const id of allowedChapterIds) expanded.push(id, `${id}.md`);
  if (expanded.length <= 400) {
    return {
      sql: `AND (${columnExpr} IS NULL OR ${columnExpr} IN (${expanded.map(() => '?').join(',')}))`,
      params: expanded,
    };
  }
  // For >200 chapters (>400 expanded IDs), use `json_each(?)` (1 bind param, works on readonly/query_only handles)
  // so SQL ALWAYS filters allowed chapters BEFORE LIMIT and earlier chapters are never starved by later ones.
  return {
    sql: `AND (${columnExpr} IS NULL OR ${columnExpr} IN (SELECT value FROM json_each(?)))`,
    params: [JSON.stringify(expanded)],
  };
}

function probeSqliteVecDistance(db: Database.Database): boolean {
  try {
    const unit = encodeFloat32Blob(Float32Array.from([1, 0]));
    const row = db.prepare('SELECT vec_distance_cosine(?, ?) AS d').get(unit, unit) as
      | { d: number }
      | undefined;
    return typeof row?.d === 'number' && Number.isFinite(row.d);
  } catch {
    return false;
  }
}

function buildSafeFtsQuery(query: string): {
  matchExpr: string | null;
  shortTerms: string[];
  allTerms: string[];
} {
  const cleaned = query
    .replace(/["*:()^]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return { matchExpr: null, shortTerms: [], allTerms: [] };
  const parts = cleaned.split(/\s+/).filter(Boolean).slice(0, 8);
  const ftsTerms = new Set<string>();
  const shortTerms: string[] = [];
  const allTerms = new Set<string>();
  if (Array.from(cleaned).length >= 3) {
    ftsTerms.add(`"${cleaned}"`);
    allTerms.add(cleaned);
  }
  for (const p of parts) {
    if (p.length >= 2 || CJK_SHORT_RE.test(p)) allTerms.add(p);
    if (Array.from(p).length >= 3) ftsTerms.add(`"${p}"`);
    else if (CJK_SHORT_RE.test(p) || p.length >= 2) shortTerms.push(p);
  }
  return {
    matchExpr: ftsTerms.size > 0 ? [...ftsTerms].join(' OR ') : null,
    shortTerms,
    allTerms: [...allTerms],
  };
}

function hydrateChunksByKeys(
  db: Database.Database,
  projectId: string,
  generationId: number,
  chunkKeys: readonly string[],
): Map<string, ChunkDbRow> {
  const map = new Map<string, ChunkDbRow>();
  const unique = [...new Set(chunkKeys)];
  for (let offset = 0; offset < unique.length; offset += 400) {
    const slice = unique.slice(offset, offset + 400);
    const rows = db
      .prepare(
        `SELECT ${CHUNK_SELECT_COLS} FROM derived_index_chunks c
         WHERE c.project_id = ? AND c.generation_id = ? AND c.chunk_key IN (${slice.map(() => '?').join(',')})`,
      )
      .all(projectId, generationId, ...slice) as ChunkDbRow[];
    for (const r of rows) map.set(r.chunk_key, r);
  }
  return map;
}

/** Way 1 — FTS5 lexical recall with SQL horizon/window pre-filter BEFORE LIMIT + deterministic LIKE fallback. */
function runWay1Fts5(
  db: Database.Database,
  opts: {
    projectId: string;
    generationId: number;
    query: string;
    orderOf: ReadonlyMap<string, number>;
    horizon: number;
    excludedChapters: ReadonlySet<string>;
    allowedChapterIds: readonly string[];
    allowedScopes: readonly RatingScope[];
    limit: number;
  },
): Array<{ row: ChunkDbRow; chapterOrder: number | null; rank: number }> {
  const { matchExpr, shortTerms, allTerms } = buildSafeFtsQuery(opts.query);
  if (!matchExpr && allTerms.length === 0) return [];
  const scopeClause = opts.allowedScopes.length === 1 ? 'AND c.rating_scope = ?' : '';
  const chapterFilter = buildChapterSqlFilter('c.chapter_id', opts.allowedChapterIds);
  const rowsByKey = new Map<string, { row: ChunkDbRow; chapterOrder: number | null }>();
  let ftsFailed = false;

  if (matchExpr) {
    try {
      const pageSize = Math.max(opts.limit * 2, 32);
      const maxPages = chapterFilter.sql ? 1 : 6;
      for (let page = 0; page < maxPages && rowsByKey.size < opts.limit; page++) {
        const params: unknown[] = [matchExpr, opts.projectId, opts.generationId];
        if (opts.allowedScopes.length === 1) params.push(opts.allowedScopes[0]);
        params.push(...chapterFilter.params, pageSize, page * pageSize);
        const rows = db
          .prepare(
            `SELECT ${CHUNK_SELECT_COLS}, bm25(derived_index_chunks_fts) AS bm25_rank
             FROM derived_index_chunks_fts
             JOIN derived_index_chunks c ON c.rowid = derived_index_chunks_fts.rowid
             WHERE derived_index_chunks_fts MATCH ? AND c.project_id = ? AND c.generation_id = ?
               ${scopeClause} ${chapterFilter.sql}
             ORDER BY bm25_rank ASC, c.chunk_key ASC LIMIT ? OFFSET ?`,
          )
          .all(...params) as ChunkDbRow[];
        for (const row of rows) {
          const check = isWithinHorizon(
            row.chapter_id,
            opts.orderOf,
            opts.horizon,
            opts.excludedChapters,
          );
          if (!check.allowed || rowsByKey.has(row.chunk_key)) continue;
          rowsByKey.set(row.chunk_key, { row, chapterOrder: check.chapterOrder });
          if (rowsByKey.size >= opts.limit) break;
        }
        if (rows.length < pageSize) break;
      }
    } catch {
      ftsFailed = true;
    }
  }

  const likeTerms = ftsFailed ? allTerms : shortTerms;
  if (rowsByKey.size < opts.limit && likeTerms.length > 0) {
    const likeConditions = likeTerms.map(() => "c.text_content LIKE ? ESCAPE '\\'").join(' OR ');
    const likeParams = likeTerms.map((t) => `%${t.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`);
    const params: unknown[] = [opts.projectId, opts.generationId];
    if (opts.allowedScopes.length === 1) params.push(opts.allowedScopes[0]);
    params.push(...chapterFilter.params, ...likeParams, opts.limit * 4);
    const rows = db
      .prepare(
        `SELECT ${CHUNK_SELECT_COLS} FROM derived_index_chunks c
         WHERE c.project_id = ? AND c.generation_id = ? ${scopeClause} ${chapterFilter.sql} AND (${likeConditions})
         ORDER BY c.chunk_key ASC LIMIT ?`,
      )
      .all(...params) as ChunkDbRow[];
    for (const row of rows) {
      const check = isWithinHorizon(
        row.chapter_id,
        opts.orderOf,
        opts.horizon,
        opts.excludedChapters,
      );
      if (check.allowed && !rowsByKey.has(row.chunk_key)) {
        rowsByKey.set(row.chunk_key, { row, chapterOrder: check.chapterOrder });
      }
    }
  }

  return [...rowsByKey.values()]
    .slice(0, opts.limit)
    .map((entry, idx) => ({ ...entry, rank: idx + 1 }));
}

function scanVectorsInDb(
  db: Database.Database,
  opts: {
    projectId: string;
    generationId: number;
    targetUnit: Float32Array;
    hasSqliteVec: boolean;
    allowedScopes: readonly RatingScope[];
    chapterFilter: { sql: string; params: string[] };
    orderOf: ReadonlyMap<string, number>;
    horizon: number;
    excludedChapters: ReadonlySet<string>;
    excludeKeys?: ReadonlySet<string>;
    minCosine: number;
    topK: number;
  },
): { candidates: ScoredVecCandidate[]; usedJsFallback: boolean } {
  const scopeClause = opts.allowedScopes.length === 1 ? 'AND rating_scope = ?' : '';
  const expectedByteLength = opts.targetUnit.length * Float32Array.BYTES_PER_ELEMENT;
  let usedJsFallback = !opts.hasSqliteVec;

  const queryJsFallbackRows = (): LightweightVecRow[] => {
    const params: unknown[] = [opts.projectId, opts.generationId, opts.targetUnit.length];
    if (opts.allowedScopes.length === 1) params.push(opts.allowedScopes[0]);
    params.push(...opts.chapterFilter.params);
    return db
      .prepare(
        `SELECT chunk_key, chapter_id, embedding_blob, embedding_dim
         FROM derived_index_chunks
         WHERE project_id = ? AND generation_id = ? AND embedding_blob IS NOT NULL AND embedding_dim = ?
           ${scopeClause} ${opts.chapterFilter.sql}`,
      )
      .all(...params) as LightweightVecRow[];
  };

  let rows: LightweightVecRow[];
  if (opts.hasSqliteVec) {
    try {
      const params: unknown[] = [
        encodeFloat32Blob(opts.targetUnit),
        opts.projectId,
        opts.generationId,
        opts.targetUnit.length,
        expectedByteLength,
      ];
      if (opts.allowedScopes.length === 1) params.push(opts.allowedScopes[0]);
      params.push(...opts.chapterFilter.params, opts.topK * 6);
      rows = db
        .prepare(
          `SELECT chunk_key, chapter_id, embedding_blob, embedding_dim,
                  vec_distance_cosine(embedding_blob, ?) AS distance
           FROM derived_index_chunks
           WHERE project_id = ? AND generation_id = ? AND embedding_blob IS NOT NULL
             AND embedding_dim = ? AND length(embedding_blob) = ?
             ${scopeClause} ${opts.chapterFilter.sql}
           ORDER BY distance ASC, chunk_key ASC LIMIT ?`,
        )
        .all(...params) as LightweightVecRow[];
    } catch {
      usedJsFallback = true;
      rows = queryJsFallbackRows();
    }
  } else {
    rows = queryJsFallbackRows();
  }

  const scored: ScoredVecCandidate[] = [];
  if (usedJsFallback) {
    const eligible: Array<{ row: LightweightVecRow; chapterOrder: number | null; blob: Buffer }> =
      [];
    for (const r of rows) {
      if (opts.excludeKeys?.has(r.chunk_key)) continue;
      const check = isWithinHorizon(
        r.chapter_id,
        opts.orderOf,
        opts.horizon,
        opts.excludedChapters,
      );
      if (!check.allowed || !r.embedding_blob || r.embedding_dim !== opts.targetUnit.length) {
        continue;
      }
      eligible.push({
        row: r,
        chapterOrder: check.chapterOrder,
        blob: r.embedding_blob,
      });
    }
    const topHits = batchCosineTopK(
      opts.targetUnit,
      eligible.map((e) => e.blob),
      opts.targetUnit.length,
      Math.max(1, opts.topK * 6),
      opts.minCosine,
      false,
    );
    for (const hit of topHits) {
      const entry = eligible[hit.index]!;
      const decoded = decodeFloat32Blob(entry.blob, entry.row.embedding_dim);
      const unit = decoded ? normalizeVectorL2(decoded) : null;
      if (!unit) continue;
      scored.push({
        chunkKey: entry.row.chunk_key,
        chapterId: entry.row.chapter_id,
        chapterOrder: entry.chapterOrder,
        vector: unit,
        cosine: hit.cosine,
      });
    }
    scored.sort((a, b) => b.cosine - a.cosine || a.chunkKey.localeCompare(b.chunkKey));
  } else {
    for (const r of rows) {
      if (opts.excludeKeys?.has(r.chunk_key)) continue;
      const check = isWithinHorizon(
        r.chapter_id,
        opts.orderOf,
        opts.horizon,
        opts.excludedChapters,
      );
      if (!check.allowed) continue;
      if (typeof r.distance !== 'number' || !Number.isFinite(r.distance)) continue;
      const cosine = 1 - r.distance;
      if (cosine < opts.minCosine) continue;
      const decoded = decodeFloat32Blob(r.embedding_blob, r.embedding_dim);
      if (!decoded || decoded.length !== opts.targetUnit.length) continue;
      const unit = normalizeVectorL2(decoded);
      if (!unit) continue;
      scored.push({
        chunkKey: r.chunk_key,
        chapterId: r.chapter_id,
        chapterOrder: check.chapterOrder,
        vector: unit,
        cosine,
      });
    }
  }
  return { candidates: scored, usedJsFallback };
}

export async function executeThreeWayRetrieval(
  input: ThreeWayRetrievalInput,
): Promise<ThreeWayRetrievalResult> {
  input.signal?.throwIfAborted();
  if (!Number.isFinite(input.chapterTimeHorizon)) {
    throw new Error('three-way-retrieval/invalid-chapter-time-horizon');
  }
  const horizon = Math.floor(input.chapterTimeHorizon);
  const topK = Number.isFinite(input.topK) ? Math.max(1, Math.floor(input.topK!)) : 16;
  const recentWindowSize = Number.isFinite(input.recentWindowChapters)
    ? Math.max(0, Math.floor(input.recentWindowChapters!))
    : 3;
  const normalizedOrder = input.chapterOrder.map(normalizeChapterId);
  const orderOf = resolveNarrativeOrderMap(normalizedOrder);
  const allowedScopes = resolveAllowedRatingScopes(input);
  const queryRatingScope: EmbeddingRatingScope = allowedScopes.includes('adult_only')
    ? 'adult_only'
    : 'general';
  const generationId = resolveActiveGenerationId(input.db, input.generationId);
  const recentWindowExcludedSet = new Set<string>();
  const recentWindowExcludedChapters: string[] = [];
  if (recentWindowSize > 0 && horizon >= 0) {
    for (
      let i = Math.max(0, horizon - recentWindowSize + 1);
      i <= horizon && i < normalizedOrder.length;
      i++
    ) {
      const cid = normalizedOrder[i];
      if (!cid) continue;
      recentWindowExcludedSet.add(cid);
      recentWindowExcludedChapters.push(cid);
    }
  }
  const allowedChapterIds: string[] = [];
  for (let i = 0; i <= horizon && i < normalizedOrder.length; i++) {
    const cid = normalizedOrder[i];
    if (cid && !recentWindowExcludedSet.has(cid)) allowedChapterIds.push(cid);
  }
  let queryUnit: Float32Array | null = null;
  let vecBackend: ThreeWayRetrievalDiagnostics['vecBackend'] = 'disabled';
  let vecDegradedReason: string | undefined;
  if (input.queryVector) {
    queryUnit = normalizeVectorL2(input.queryVector);
  } else if (input.embedQuery && input.query.trim().length > 0) {
    try {
      const cache = input.embeddingCache ?? getSharedEmbeddingCache();
      const embedRes = await cache.embedBatch({
        projectDir: input.projectDir,
        db: input.db,
        modelSig: input.modelSig?.trim() || 'default-embed:v1',
        ratingScope: queryRatingScope,
        texts: [input.query],
        computeBatch: input.embedQuery,
        signal: input.signal,
      });
      queryUnit = normalizeVectorL2(embedRes.vectors[0]!);
    } catch (err) {
      if (isAbortError(err, input.signal)) throw err;
      vecBackend = 'degraded';
      vecDegradedReason = err instanceof Error ? err.message : String(err);
    }
  }
  if (input.povContext?.kind === 'character') {
    return executeCharacterPovEpistemicRetrieval({
      db: input.db,
      projectId: input.projectId,
      povContext: input.povContext,
      fallbackHorizon: horizon,
      targetTrack: input.targetTrack,
      ratingScope: input.ratingScope,
      query: input.query,
      queryUnit,
      vecDegradedReason,
      topK,
      recentWindowExcludedChapters,
    });
  }

  // Way 1: FTS5 Exact Lexical Recall
  const ftsHits = runWay1Fts5(input.db, {
    projectId: input.projectId,
    generationId,
    query: input.query,
    orderOf,
    horizon,
    excludedChapters: recentWindowExcludedSet,
    allowedChapterIds,
    allowedScopes,
    limit: topK * 2,
  });

  const vecPrimaryHits: Array<ScoredVecCandidate & { rank: number }> = [];
  const vecResidualHits: Array<ScoredVecCandidate & { rank: number }> = [];
  if (queryUnit) {
    const hasSqliteVec = probeSqliteVecDistance(input.db);
    const chapterFilter = buildChapterSqlFilter('chapter_id', allowedChapterIds);
    const primaryScan = scanVectorsInDb(input.db, {
      projectId: input.projectId,
      generationId,
      targetUnit: queryUnit,
      hasSqliteVec,
      allowedScopes,
      chapterFilter,
      orderOf,
      horizon,
      excludedChapters: recentWindowExcludedSet,
      minCosine: -1,
      topK,
    });
    let usedJsFallback = primaryScan.usedJsFallback;
    const interleavedPrimary = interleaveByChapterRoundRobin(primaryScan.candidates, topK * 2);
    interleavedPrimary.forEach((h, i) => vecPrimaryHits.push({ ...h, rank: i + 1 }));

    const residualQuery = computeResidualQueryVector(
      queryUnit,
      interleavedPrimary.slice(0, Math.min(6, interleavedPrimary.length)).map((c) => c.vector),
      input.residualAlpha ?? 0.85,
    );
    if (residualQuery) {
      const primaryTopKeys = new Set(interleavedPrimary.slice(0, topK).map((c) => c.chunkKey));
      const residualScan = scanVectorsInDb(input.db, {
        projectId: input.projectId,
        generationId,
        targetUnit: residualQuery,
        hasSqliteVec: hasSqliteVec && !usedJsFallback,
        allowedScopes,
        chapterFilter,
        orderOf,
        horizon,
        excludedChapters: recentWindowExcludedSet,
        excludeKeys: primaryTopKeys,
        minCosine: 0.15,
        topK,
      });
      usedJsFallback = usedJsFallback || residualScan.usedJsFallback;
      interleaveByChapterRoundRobin(residualScan.candidates, Math.max(4, topK)).forEach((h, i) =>
        vecResidualHits.push({ ...h, rank: i + 1 }),
      );
    }
    vecBackend = usedJsFallback ? 'js-cosine-fallback' : 'sqlite-vec';
  }

  const vecChunkMap = hydrateChunksByKeys(input.db, input.projectId, generationId, [
    ...vecPrimaryHits.map((h) => h.chunkKey),
    ...vecResidualHits.map((h) => h.chunkKey),
  ]);

  // Way 3: Lightweight StoryGraph (1/sqrt(inDegree) + single omega fusion weight)
  const graphData =
    input.storyGraph ??
    loadPrunedStoryGraphFromDb(input.db, {
      projectId: input.projectId,
      chapterTimeHorizon: horizon,
      targetTrack: input.targetTrack,
      ratingScope: input.ratingScope,
    });
  const seeds = input.seedNodeIds?.length
    ? [...input.seedNodeIds]
    : matchStoryGraphSeeds(input.query, graphData.nodes);
  const diffusion = diffuseStoryGraph(graphData.nodes, graphData.edges, {
    seedNodeIds: seeds,
    chapterTimeHorizon: horizon,
    targetTrack: input.targetTrack,
    ratingScope: input.ratingScope,
    omegaFallbackThreshold: input.omegaFallbackThreshold,
    topK: topK * 2,
  });

  const scopeSet = new Set<RatingScope>(allowedScopes);
  const graphChunkRows = new Map<
    string,
    { row: ChunkDbRow; chapterOrder: number | null; graphScore: number; rank: number }
  >();
  if (!diffusion.health.degradedFallback && diffusion.evidenceChunks.length > 0) {
    const hydratedGraph = hydrateChunksByKeys(
      input.db,
      input.projectId,
      generationId,
      diffusion.evidenceChunks.map((c) => c.chunkId),
    );
    let rank = 0;
    for (const item of diffusion.evidenceChunks) {
      const row = hydratedGraph.get(item.chunkId);
      if (!row || !scopeSet.has(normalizeScope(row.rating_scope))) continue;
      const check = isWithinHorizon(row.chapter_id, orderOf, horizon, recentWindowExcludedSet);
      if (!check.allowed) continue;
      graphChunkRows.set(row.chunk_key, {
        row,
        chapterOrder: check.chapterOrder,
        graphScore: item.score,
        rank: ++rank,
      });
    }
  }

  // Weighted RRF Fusion + RRF-scaled extraCandidates
  const allowAdult = allowedScopes.includes('adult_only');
  const sanitizeOpts = { stripAdultOnly: !allowAdult, stripAuthorOnly: true } as const;
  const sanitizeHitText = (raw: string): string => {
    if (!raw) return raw;
    const cleaned = stripRestrictedTextBlocks(raw, sanitizeOpts);
    return cleaned === raw.replace(/\n{3,}/g, '\n\n').trim() ? raw : cleaned;
  };
  const graphWeight = diffusion.health.degradedFallback ? 0 : 0.85 * diffusion.health.omega;
  const fusedByKey = new Map<string, ThreeWayRetrievedHit>();
  const register = (
    row: ChunkDbRow,
    chapterOrder: number | null,
    channel: RetrievalChannelTag,
    extras?: { vector?: Float32Array | null; cosineScore?: number; graphScore?: number },
  ) => {
    const sanitizedText = sanitizeHitText(row.text_content);
    if (!sanitizedText.trim()) return false;
    const existing = fusedByKey.get(row.chunk_key);
    const decodedVec =
      extras?.vector ??
      (row.embedding_blob && row.embedding_dim > 0
        ? decodeFloat32Blob(row.embedding_blob, row.embedding_dim)
        : null);
    if (existing) {
      fusedByKey.set(row.chunk_key, {
        ...existing,
        channels: existing.channels.includes(channel)
          ? existing.channels
          : [...existing.channels, channel],
        vector: existing.vector ?? decodedVec,
        cosineScore: extras?.cosineScore ?? existing.cosineScore,
        graphScore: extras?.graphScore ?? existing.graphScore,
      });
    } else {
      fusedByKey.set(row.chunk_key, {
        id: row.chunk_key,
        chunkKey: row.chunk_key,
        fileRelPath: row.file_rel_path,
        chapterId: row.chapter_id,
        chapterOrder,
        charStart: row.char_start,
        charEnd: row.char_end,
        text: sanitizedText,
        ratingScope: normalizeScope(row.rating_scope),
        score: 0,
        rrfScore: 0,
        channels: [channel],
        vector: decodedVec,
        cosineScore: extras?.cosineScore,
        graphScore: extras?.graphScore,
      });
    }
    return true;
  };

  const rrfArms: RrfArmInput[] = [];
  const ftsKeys: string[] = [];
  for (const hit of ftsHits) {
    if (register(hit.row, hit.chapterOrder, 'fts5')) ftsKeys.push(hit.row.chunk_key);
  }
  if (ftsKeys.length > 0) rrfArms.push({ weight: 1.0, keys: ftsKeys });

  const vecPrimaryKeys: string[] = [];
  for (const hit of vecPrimaryHits) {
    const row = vecChunkMap.get(hit.chunkKey);
    if (
      row &&
      register(row, hit.chapterOrder, 'vec_primary', {
        vector: hit.vector,
        cosineScore: hit.cosine,
      })
    ) {
      vecPrimaryKeys.push(hit.chunkKey);
    }
  }
  if (vecPrimaryKeys.length > 0) rrfArms.push({ weight: 1.0, keys: vecPrimaryKeys });

  const vecResidualKeys: string[] = [];
  for (const hit of vecResidualHits) {
    const row = vecChunkMap.get(hit.chunkKey);
    if (
      row &&
      register(row, hit.chapterOrder, 'vec_residual', {
        vector: hit.vector,
        cosineScore: hit.cosine,
      })
    ) {
      vecResidualKeys.push(hit.chunkKey);
    }
  }
  if (vecResidualKeys.length > 0) rrfArms.push({ weight: 0.65, keys: vecResidualKeys });

  if (graphWeight > 0) {
    const orderedGraphHits = [...graphChunkRows.values()].sort((a, b) => a.rank - b.rank);
    const graphKeys: string[] = [];
    for (const hit of orderedGraphHits) {
      if (register(hit.row, hit.chapterOrder, 'story_graph', { graphScore: hit.graphScore })) {
        graphKeys.push(hit.row.chunk_key);
      }
    }
    if (graphKeys.length > 0) rrfArms.push({ weight: graphWeight, keys: graphKeys });
  }

  for (const fused of fuseRrfRankings(rrfArms, THREE_WAY_RRF_K)) {
    const item = fusedByKey.get(fused.key);
    if (item) {
      fusedByKey.set(fused.key, {
        ...item,
        score: fused.score,
        rrfScore: fused.score,
      });
    }
  }

  const eligibleExtras = (input.extraCandidates ?? [])
    .filter((extra) => {
      if (!scopeSet.has(normalizeScope(extra.ratingScope))) return false;
      if (
        extra.chapterOrder != null &&
        (!Number.isFinite(extra.chapterOrder) || extra.chapterOrder > horizon)
      )
        return false;
      if (
        extra.chapterId &&
        !isWithinHorizon(extra.chapterId, orderOf, horizon, recentWindowExcludedSet).allowed
      )
        return false;
      return true;
    })
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));

  const allCandidates: ThreeWayRetrievedHit[] = [...fusedByKey.values()];
  eligibleExtras.forEach((extra, i) => {
    const cleanedText = sanitizeHitText(extra.text);
    if (!cleanedText.trim()) return;
    const rrfScore = 0.9 / (THREE_WAY_RRF_K + i + 1);
    allCandidates.push({
      id: extra.id,
      entityId: extra.entityId ?? null,
      chunkKey: extra.chunkKey ?? extra.id,
      fileRelPath: extra.chunkKey ?? extra.id,
      chapterId: extra.chapterId ?? null,
      chapterOrder: extra.chapterOrder ?? null,
      text: cleanedText,
      ratingScope: normalizeScope(extra.ratingScope),
      score: rrfScore,
      rrfScore,
      channels: extra.channels,
      vector: extra.vector ?? null,
      metadata: extra.metadata,
    });
  });

  const deduped = deduplicateRetrievalResults(allCandidates, {
    cosineThreshold: input.cosineDedupThreshold ?? 0.92,
    limit: topK,
  });
  return {
    hits: deduped.items,
    diagnostics: {
      ftsCount: ftsHits.length,
      vecPrimaryCount: vecPrimaryHits.length,
      vecResidualCount: vecResidualHits.length,
      vecBackend,
      ...(vecDegradedReason ? { vecDegradedReason } : {}),
      graphChunkCount: graphChunkRows.size,
      graphHealth: diffusion.health,
      graphFallbackTriggered: diffusion.health.degradedFallback,
      recentWindowExcludedChapters,
      dedupStats: deduped.stats,
    },
  };
}
