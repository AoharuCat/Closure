import {
  qualifyWriterEntries,
  searchWriterVectors,
  vectorIntegrationAvailable,
} from './vectorIntegration';
import type {
  RerankEvidence,
  RerankRequestIdentity,
  RerankTrace,
} from '../model/localReranker/types';
import {
  RetrievalQuerySession,
  currentRetrievalQuerySession,
  type QueryVectorIdentity,
} from './retrievalQuerySession';
import {
  doesEffectiveRatingTrackAllowAdult,
  type EffectiveRatingTrack,
  type EntryHit,
  type ResolvedModel,
} from '@closure/shared-contracts';

import { getDb } from './index';
import * as chapterChunkIndexerMod from './chapterChunkIndexer';
import * as materialIndexerMod from './materialIndexer';
import type { CoveredNarrativeEntry } from './narrativeReadQualification';
import { findEvidenceMatch } from './retrievalEvidenceAssembly';
import {
  sdkNwmRanks,
  sdkNwmSelectionBasis,
  type SdkNwmRetrievalSelection,
} from '../graphRag/retrieval';

import { rerankCandidates } from './closureRerank';
import { isProjectIdLocalOnly, isProjectLocalOnly } from '../sync/projectLocalOnlyPolicy';
import { localOnlyVectorIds } from '../model/embeddingLocalOnlyGuard';

import { getLogger } from '../logger';

/**
 * Closure KB hybrid retrieval (ADR-3 / VS1 R4/AC4).
 *
 * Fuses a structured pre-filter + FTS5 bm25 + vec0 KNN via Reciprocal Rank
 * Fusion (RRF, k=60) in a single SQL query (Alex Garcia CTE pattern, research
 * `hybrid-retrieval-sqlite-vec-research.md` §1/§3), then returns parent-doc
 * entries (name + body_text from closure_entry).
 *
 * KEY ADAPTATION vs the research template: the canonical pattern JOINs FTS and
 * vec by `rowid`. That does NOT apply here - closure_entry has a TEXT PRIMARY
 * KEY (its implicit rowid is the FTS external-content linkage key, not a stable
 * join id). All three tables are JOINed by `entry_id` (TEXT): entry_fts.entry_id
 * (UNINDEXED but SELECTable), entry_vec.entry_id (PK), closure_entry.entry_id
 * (PK). FULL OUTER JOIN (SQLite 3.39+, bundled by better-sqlite3 3.53+) keeps
 * FTS-only and vec-only matches alive through fusion.
 *
 * Offline / best-effort degradation (design §2): no embedding model, embed
 * endpoint failure, dim mismatch, or sqlite-vec not loaded -> the vector arm is
 * skipped ENTIRELY and the query degrades to FTS5 + structured pre-filter + RRF
 * (single-arm). An empty/unsanitizable query + no vector -> structured-only
 * fallback (closure_entry by project/type, score 0). This graceful degradation
 * is the default-robust path, never an afterthought.
 *
 * Story 8.7 dual-vector retrieval (design §3.2): the vec arm runs KNN over ALL
 * entry_vec rows (#body full-text vectors + #identity name/type/summary vectors
 * live in the same table — kind is NEVER filtered, 双臂齐搜 is the user's call).
 * The KNN pool is deduped to each entry's BEST (nearest) row, and that row's
 * vector_kind becomes the hit's `vectorKind` ('identity' = "what it is" match /
 * 'body' = content-semantic match — the consumer LLM triages). One entry = one
 * vec rank, so the RRF fusion stays per-doc.
 *
 * Story 8.3: (a) chunk vectors (`vector_kind='chunk'`, one row per chapter
 * chunk entry — the indexer writes vector_id = entry_id) join the same KNN
 * pool. Each chunk entry owns exactly ONE vector row, so the per-entry dedupe
 * keeps chunks ranked PER CHUNK (same-chapter multi-chunk hits each hold a
 * result slot — paragraph-level provenance, not a merged chapter slot; the
 * body/identity/chunk kinds coexist without conflict). Chapter-source hits
 * carry chapterId + span fields for 段级出处 (8.4 调查简报消费). (b) CR-005
 * structural fix: `status`/`visibility` are now entry_vec METADATA columns
 * (S1 DDL) — they pre-prune the KNN candidates exactly like entry_type, and
 * the final closure_entry WHERE belt stays as double insurance. The 8.7
 * vecK-x2/x4 compensation is retired (see buildRrfQuery).
 *
 * The module is the shared retrieval core for both the human command bar and
 * the AI `query_story` function call (design §8 downstream interface). The IPC
 * channel + agent tool are wired in VS1 阶段5 (scope fence: this module adds
 * neither).
 */

/** RRF fusion constant (industry standard, research §3). */
export const RRF_K = 60;
/**
 * Dependency-injection seam (ADR-2 "全注入", mirrors closureIndexer's
 * ReindexDeps). Tests pass stubs so the DB-integration suite runs (under the
 * Electron ABI) with ZERO network - no real embed/rerank endpoint is hit.
 * Production callers omit `deps` and get the real resolveEmbeddingModel +
 * generateEmbeddings + resolveRerankModel + rerank cloud API.
 */
export type RetrievalDeps = {
  /** Resolve the embedding model; null -> skip the vector arm. Defaults to resolveEmbeddingModel. */
  resolveModel?: () => ResolvedModel | null;
  /**
   * Embed the query string -> vector. Defaults to a generateEmbeddings wrapper.
   * 2026-10-22 read-context：第三参 caller 取消信号（可选，既有 2 参 stub 兼容——
   * deps stub 忽略取消不破坏类型契约）。
   */
  embed?: (model: ResolvedModel, text: string, signal?: AbortSignal) => Promise<number[]>;
  /**
   * Resolve the rerank model; null -> skip the rerank stage (Story 2.1 shared
   * stage). Defaults to resolveRerankModel. Tests stub `() => null` to keep the
   * RRF-only path hermetic (no disk read).
   */
  resolveRerankModel?: () => ResolvedModel | null;
  /** Score docs against a query -> per-doc relevance. Defaults to a rerank wrapper. */
  rerank?: (
    model: ResolvedModel,
    query: string,
    docs: string[],
    signal?: AbortSignal,
  ) => Promise<number[]>;
  projectPath?: string;
  localOnly?: boolean;
};
/**
 * Default embed: one generateEmbeddings call, return the first vector.
 *
 * CR-04 follow-up: a 30s AbortSignal.timeout guards the call (mirrors the CR-06
 * fix on the on-save path in closureIndexer.defaultEmbed). A hung embed endpoint
 * must not stall a `query_story` call until the runLoop abort signal fires - the
 * timeout rejection lands in searchClosure's existing try/catch (logs + degrades
 * to FTS-only). 30s is generous for a single short query embed. AbortSignal.timeout
 * is available in Node 18+ / Electron.
 */
/**
 * Sanitize a free-text query into an FTS5 MATCH term, or `null` to skip the FTS
 * arm. Strips FTS5-special characters (`"` phrase delimiter, `*` prefix glob,
 * `:` column filter) so user input can never inject FTS5 query syntax (AND /
 * OR / NOT / NEAR / column filters), collapses whitespace, and wraps the
 * remainder as a single phrase (double-quoted). The trigram tokenizer matches
 * phrases as substrings, so this is substring search over name + body_text.
 * Returns null when the query is empty or sanitizes to empty (e.g. a query of
 * only special chars). Exported for unit testing.
 */
export function sanitizeFtsTerm(query: string): string | null {
  const stripped = query.replace(/["*:]/g, ' ');
  const collapsed = stripped.replace(/\s+/g, ' ').trim();
  if (!collapsed) return null;
  // All `"` have been stripped, so the closing quote is always well-formed.
  return `"${collapsed}"`;
}
const CJK_SHORT_RE = /[\u3400-\u9fff\uf900-\ufaff]/;
export function escapeSqlLikeTerm(term: string): string {
  return term.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}
/** Expand space-separated queries into safe FTS5 OR terms with full-phrase weighting and <3-char CJK LIKE fallback. */
export function buildLexicalQueryPlan(queries: readonly string[]): {
  phrases: string[];
  tokens: string[];
  matchExpr: string | null;
  shortCjkTerms: string[];
} {
  const sanitized = [
    ...new Set(queries.map(sanitizeFtsTerm).filter((t): t is string => t !== null)),
  ].slice(0, 8);
  const phrases: string[] = [];
  const tokenSet = new Set<string>();
  const ftsTerms = new Set<string>();
  const shortCjkSet = new Set<string>();
  for (const quoted of sanitized) {
    const inner = quoted.slice(1, -1).trim();
    if (!inner) continue;
    phrases.push(inner);
    ftsTerms.add(quoted);
    const parts = inner.split(/\s+/).filter(Boolean);
    for (const part of parts) {
      tokenSet.add(part);
      ftsTerms.add(`"${part}"`);
      const charLen = Array.from(part).length;
      if (charLen > 0 && charLen < 3) {
        shortCjkSet.add(part);
      }
    }
  }
  return {
    phrases,
    tokens: [...tokenSet],
    matchExpr: ftsTerms.size ? [...ftsTerms].join(' OR ') : null,
    shortCjkTerms: [...shortCjkSet],
  };
}
/** Rank combined FTS5/LIKE rows by exact-phrase boost, matched token coverage, then BM25. */
export function rankLexicalCandidateRows<
  T extends { id: string; name: string; bodyText: string; bm25?: number },
>(
  rows: readonly T[],
  plan: { phrases: readonly string[]; tokens: readonly string[] },
  limit: number,
): T[] {
  const phrasesLower = plan.phrases.map((p) => p.toLowerCase());
  const tokensLower = plan.tokens.map((t) => t.toLowerCase());
  const scored = rows.map((row) => {
    const hay = `${row.name}\n${row.bodyText}`.toLowerCase();
    const phraseHits = phrasesLower.filter((p) => hay.includes(p)).length;
    const tokenHits = tokensLower.filter((t) => hay.includes(t)).length;
    return { row, phraseHits, tokenHits, bm25: row.bm25 ?? 0 };
  });
  scored.sort(
    (a, b) =>
      b.phraseHits - a.phraseHits ||
      b.tokenHits - a.tokenHits ||
      a.bm25 - b.bm25 ||
      a.row.id.localeCompare(b.row.id),
  );
  return scored.slice(0, limit).map((item) => item.row);
}
/**
 * Pure RRF score computation - mirrors the SQL expression exactly so the
 * formula is auditable and unit-testable in plain vitest (no DB). `rank` is
 * 1-based (1 = best match in that arm); a null rank means the arm did not
 * surface the doc (contributes 0). Weights default to 1.0 (VS1 hardcodes equal
 * weight; per-intent weights are a downstream knob, design §8).
 */
export function computeRrfScore(
  ftsRank: number | null,
  vecRank: number | null,
  k: number = RRF_K,
  wFts: number = 1.0,
  wVec: number = 1.0,
): number {
  const f = ftsRank != null ? wFts / (k + ftsRank) : 0;
  const v = vecRank != null ? wVec / (k + vecRank) : 0;
  return f + v;
}
/**
 * Merge a partially-reranked subset back with un-reranked candidates using
 * normalized RRF + rerank fusion so low-scoring reranked hits never bury
 * high-RRF un-reranked hits while confident rerank matches stay boosted.
 */
export function mergePartialRerankedHits<T extends { score: number; rerankScore?: number }>(
  allCandidates: readonly T[],
  rerankedSubset: readonly T[],
  keyOf: (item: T) => string,
  k: number,
): T[] {
  const rerankedWithScore = rerankedSubset.filter(
    (item) => item.rerankScore !== undefined && Number.isFinite(item.rerankScore),
  );
  if (rerankedWithScore.length === 0) return allCandidates.slice(0, k);
  const rerankedById = new Map(rerankedWithScore.map((item) => [keyOf(item), item]));
  const maxRrf = Math.max(0, ...allCandidates.map((c) => c.score));
  const rawRerankScores = rerankedWithScore.map((item) => item.rerankScore!);
  const minRerank = Math.min(...rawRerankScores);
  const maxRerank = Math.max(...rawRerankScores);
  const scored = allCandidates.map((candidate, index) => {
    const id = keyOf(candidate);
    const reranked = rerankedById.get(id);
    const rrfNorm = maxRrf > 0 ? candidate.score / maxRrf : 0;
    const rerankNorm = reranked
      ? maxRerank > minRerank
        ? (reranked.rerankScore! - minRerank) / (maxRerank - minRerank)
        : reranked.rerankScore! >= 0 && reranked.rerankScore! <= 1
          ? reranked.rerankScore!
          : 1 / (1 + Math.exp(-reranked.rerankScore!))
      : 0.5;
    return {
      item: reranked ?? candidate,
      fused: 0.4 * rrfNorm + 0.6 * rerankNorm,
      index,
      id,
    };
  });
  scored.sort((a, b) => b.fused - a.fused || a.index - b.index || a.id.localeCompare(b.id));
  return scored.slice(0, k).map((entry) => entry.item);
}
type ClosureRow = {
  entry_id: string;
  project_id: string;
  entry_type: string;
  source_kind: string;
  name: string;
  body_text: string;
  visibility: string;
  /** Story 8.7: entry-level one-liner summary (curated / generated; NULL = none). */
  summary_text: string | null;
  /** Story 8.7: vector_kind of the hit row ('body' | 'identity'; NULL = vec arm did not surface this hit). */
  vector_kind: string | null;
  /**
   * Story 8.3 chapter-source provenance: only source_kind='chapter' rows (body
   * chunks) carry these; every other source kind leaves them NULL (二态 — the
   * hit object omits the keys entirely). chapter_index may be NULL even on a
   * chunk row when the episode mapping failed at index time.
   */
  chapter_id: string | null;
  chapter_index: number | null;
  char_start: number | null;
  char_end: number | null;
  para_start: number | null;
  para_end: number | null;
  score: number;
  fts_rank: number | null;
  vec_distance: number | null;
};
function rowToHit(r: ClosureRow): EntryHit {
  return {
    entryId: r.entry_id,
    projectId: r.project_id,
    entryType: r.entry_type,
    sourceKind: r.source_kind,
    name: r.name,
    bodyText: r.body_text,
    visibility: r.visibility,
    score: r.score,
    ftsRank: r.fts_rank ?? undefined,
    vecDistance: r.vec_distance ?? undefined,
    // Story 8.7: summary is entry-level (present on every arm's SELECT); the
    // vector kind is only set when the vec arm surfaced this hit.
    summaryText: r.summary_text ?? undefined,
    vectorKind: r.vector_kind ?? undefined,
    // Story 8.3: span fields ride along ONLY on chapter rows (chapter_id is the
    // gate — chunk rows always write it, non-chapter rows never do). Keys are
    // absent on non-chapter hits AND absent-when-NULL on chapter hits (二态字段
    // 纪律, entryHitSchema JSDoc — B7：`?? undefined` 会留下显式 undefined 键，
    // Object.keys 可见差；条件展开让「无值 = 键不出现」半边契约也兑现).
    ...(r.chapter_id !== null
      ? {
          chapterId: r.chapter_id,
          ...(r.chapter_index !== null ? { chapterIndex: r.chapter_index } : {}),
          ...(r.char_start !== null ? { charStart: r.char_start } : {}),
          ...(r.char_end !== null ? { charEnd: r.char_end } : {}),
          ...(r.para_start !== null ? { paraStart: r.para_start } : {}),
          ...(r.para_end !== null ? { paraEnd: r.para_end } : {}),
        }
      : {}),
  };
}
export function shouldRetryFtsOnly(failedQueryHadVec: boolean, ftsTerm: string | null): boolean {
  return failedQueryHadVec && ftsTerm !== null;
}
/** H 闸章集上界（bounded ≤5000）：超界拒绝（throw 明确错误），绝不静默撤掉过滤。 */
export const ALLOWED_CHAPTER_IDS_MAX = 5000;
/**
 * Run a hybrid retrieval against the closure derived index.
 *
 * @param projectId scope (vec0 partition key + closure_entry filter).
 * @param query free-text query (embedded for the vector arm; sanitized + phrase-
 *   quoted for the FTS arm).
 * @param opts entryType / status / visibility (structured pre-filters, applied
 *   inside the vec0 KNN metadata AND in the final closure_entry WHERE — Story
 *   8.3 CR-005 structural fix; a NULL status row never matches a status filter,
 *   and the vec0 '' sentinel behaves identically), k (final result count,
 *   default 10), topN (per-arm candidate depth fed into RRF, default 20 -
 *   research §3), allowedChapterIds (2026-10-22 read-context H 闸 — chapter 源
 *   只允许闭集内命中，非章源不限；> ALLOWED_CHAPTER_IDS_MAX 拒绝 throw，不静默
 *   撤过滤), signal (2026-10-22 caller 取消——贯穿 embed IO；caller 取消时
 *   rethrow「失败 ≠ 空」，非取消的 embed/vec 失败仍走既有 FTS 降级).
 * @param deps DI seam for tests (stubbed embed/resolveModel -> zero network).
 * @returns ranked EntryHit[]; vector unavailability may degrade to FTS.
 * Terminal SQL, source authority and cancellation failures propagate.
 */
export async function searchClosure(
  projectId: string,
  query: string,
  opts?: {
    entryType?: string;
    status?: string;
    visibility?: string;
    k?: number;
    topN?: number;
    allowedChapterIds?: readonly string[];
    eligibleEntryIds?: readonly string[];
    effectiveRatingTrack?: EffectiveRatingTrack;
    allowAdult?: boolean;
    signal?: AbortSignal;
    querySession?: RetrievalQuerySession;
    vectorIdentity?: QueryVectorIdentity;
    lexicalQueries?: readonly string[];
    revalidate?: () => Promise<void>;
    coveredEntries?: ReadonlyMap<string, CoveredNarrativeEntry>;
    sdkNwm?: SdkNwmRetrievalSelection;
    onArchiveSelection?: (basis: unknown, assertCurrent: () => void) => void;
    rerankIdentity?: RerankRequestIdentity;
    rerankEvidence?: ReadonlyMap<string, RerankEvidence>;
    onRerankTrace?: (trace: RerankTrace) => void;
    projectPath?: string;
    localOnly?: boolean;
  },
  deps?: RetrievalDeps,
): Promise<EntryHit[]> {
  opts?.signal?.throwIfAborted();
  if (opts?.allowedChapterIds && opts.allowedChapterIds.length > ALLOWED_CHAPTER_IDS_MAX) {
    throw new Error(
      `closure-retrieval:allowed-chapter-ids-over-bound:${opts.allowedChapterIds.length}>${ALLOWED_CHAPTER_IDS_MAX}; callers must batch allowedChapterIds into <=${ALLOWED_CHAPTER_IDS_MAX} chunks`,
    );
  }
  await opts?.revalidate?.();
  const session =
    opts?.querySession ?? currentRetrievalQuerySession() ?? new RetrievalQuerySession();
  const k = opts?.k ?? 10,
    candidateLimit = Math.max(k, opts?.topN ?? 20);
  const rerankProjectPath = opts?.projectPath ?? deps?.projectPath;
  const rerankLocalOnly =
    opts?.localOnly === true ||
    deps?.localOnly === true ||
    isProjectLocalOnly(rerankProjectPath) ||
    isProjectIdLocalOnly(projectId);
  const terms = [...new Set([query, ...(opts?.lexicalQueries ?? [])])]
    .map(sanitizeFtsTerm)
    .filter((term): term is string => term !== null)
    .slice(0, 8);
  const lexicalPlan = buildLexicalQueryPlan([query, ...(opts?.lexicalQueries ?? [])]);
  if (opts?.coveredEntries?.size) {
    // Accepted excerpts have no qualified full-chunk/name vector or FTS score.
    // Their request-local IDs also keep unqualified parent metadata out of caller name resolution.
    const eligible = new Set(opts.eligibleEntryIds ?? opts.coveredEntries.keys());
    const covered = [...opts.coveredEntries.values()].filter(
      ({ hit, status }) =>
        eligible.has(hit.entryId) &&
        hit.projectId === projectId &&
        (opts.entryType === undefined || hit.entryType === opts.entryType) &&
        (opts.status === undefined || status === opts.status) &&
        (opts.visibility === undefined || hit.visibility === opts.visibility) &&
        (opts.allowedChapterIds === undefined ||
          (hit.chapterId !== undefined && opts.allowedChapterIds.includes(hit.chapterId))),
    );
    const assertCurrent = () => {
      opts.signal?.throwIfAborted();
      opts.sdkNwm?.assertCurrent();
      for (const entry of covered) entry.assertCurrent();
    };
    assertCurrent();
    const matched = covered
      .map((entry) => ({
        entry,
        match: terms
          .map((phrase) => findEvidenceMatch(entry.hit.bodyText, phrase))
          .find((match) => match?.kind === 'phrase'),
      }))
      .filter((item) => item.match !== undefined)
      .sort(
        (a, b) =>
          Number(b.match!.kind === 'phrase') - Number(a.match!.kind === 'phrase') ||
          a.entry.hit.entryId.localeCompare(b.entry.hit.entryId),
      )
      .slice(0, candidateLimit);
    const byId = new Map(covered.map((entry) => [entry.hit.entryId, entry]));
    const lexicalRanks = new Map(
      matched.map(({ entry, match }, index) => [entry.hit.entryId, { rank: index + 1, match }]),
    );
    const sdkRanks = sdkNwmRanks(
      opts.sdkNwm,
      new Map(covered.map((entry) => [entry.hit.entryId, entry.hit.bodyText])),
    );
    const candidates = [...new Set([...lexicalRanks.keys(), ...sdkRanks.keys()])]
      .map((id) => ({
        ...byId.get(id)!.hit,
        score:
          computeRrfScore(lexicalRanks.get(id)?.rank ?? null, null) +
          (sdkRanks.get(id) ?? []).reduce((score, rank) => score + 1 / (RRF_K + rank), 0),
        ftsRank: undefined,
      }))
      .sort((a, b) => b.score - a.score || a.entryId.localeCompare(b.entryId))
      .slice(0, candidateLimit);
    const evidence = candidates.map((hit) => {
      const match = lexicalRanks.get(hit.entryId)?.match;
      return {
        ...byId.get(hit.entryId)!.evidence,
        primarySpan: match
          ? { start: match.found.index, end: match.found.index + match.found[0].length }
          : { start: 0, end: hit.bodyText.length },
      };
    });
    session.diagnostics.candidates += candidates.length;
    let stage: { basis: unknown; assertCurrent: () => void } | undefined;
    const selected = await rerankCandidates(query, candidates, k, {
      resolveModel: deps?.resolveRerankModel,
      rerank: deps?.rerank,
      projectPath: rerankProjectPath,
      localOnly: rerankLocalOnly,
      taskType: 'kb-rerank',
      signal: opts.signal,
      identity: opts.rerankIdentity ?? session.rerankIdentity,
      evidence,
      onStatus: (status) => session.diagnostics.rerank.push(status),
      onTrace: (trace) => {
        session.recordRerankTrace(trace);
        opts.onRerankTrace?.(trace);
      },
      onArchiveStage: (basis, current) => {
        stage = { basis, assertCurrent: current };
      },
      revalidate: async (signal = opts.signal) => {
        signal?.throwIfAborted();
        await opts.revalidate?.();
        signal?.throwIfAborted();
        assertCurrent();
        return true;
      },
    });
    await opts.revalidate?.();
    assertCurrent();
    session.diagnostics.selected += selected.length;
    // Preserve archive capture with the real excerpt/publication basis, never a fabricated vector selection.
    if (stage) {
      const capturedStage = stage;
      opts.onArchiveSelection?.(
        {
          kind: 'accepted-disclosure-excerpts',
          entries: candidates.map((hit) => byId.get(hit.entryId)!.basis),
          ...(opts.sdkNwm ? { sdkNwm: sdkNwmSelectionBasis(opts.sdkNwm) } : {}),
          rerank: capturedStage.basis,
        },
        () => {
          assertCurrent();
          capturedStage.assertCurrent();
        },
      );
    }
    return selected;
  }
  const db = getDb();
  if (typeof chapterChunkIndexerMod.ensureClosureEntryRatingScopeColumn === 'function') {
    chapterChunkIndexerMod.ensureClosureEntryRatingScopeColumn(db);
  }
  if (typeof materialIndexerMod.ensureClosureMaterialRatingScopeColumn === 'function') {
    materialIndexerMod.ensureClosureMaterialRatingScopeColumn(db);
  }
  const allowAdult =
    opts?.effectiveRatingTrack !== undefined
      ? doesEffectiveRatingTrackAllowAdult(opts.effectiveRatingTrack)
      : opts?.allowAdult === true;
  const restrictAdultContent = !allowAdult;
  const materialClause = restrictAdultContent
    ? `(c.source_kind!='material' OR EXISTS (SELECT 1 FROM closure_material m WHERE m.scope='project'
    AND m.project_id=c.project_id AND c.chapter_id=m.material_id || '.ch' || c.chapter_index AND m.status IN ('ready','low-confidence') AND COALESCE(m.rating_scope, 'general') = 'general'))`
    : `(c.source_kind!='material' OR EXISTS (SELECT 1 FROM closure_material m WHERE m.scope='project'
    AND m.project_id=c.project_id AND c.chapter_id=m.material_id || '.ch' || c.chapter_index AND m.status IN ('ready','low-confidence')))`;
  const filters = ['c.project_id=?', materialClause];
  if (restrictAdultContent) {
    filters.push("COALESCE(c.rating_scope, 'general') = 'general'");
  }
  const parameters: unknown[] = [projectId];
  for (const [column, value] of [
    ['entry_type', opts?.entryType],
    ['status', opts?.status],
    ['visibility', opts?.visibility],
  ]) {
    if (value !== undefined) {
      filters.push(`c.${column}=?`);
      parameters.push(value);
    }
  }
  if (opts?.allowedChapterIds !== undefined) {
    filters.push(`(c.source_kind!='chapter' OR c.chapter_id IN (SELECT value FROM json_each(?)))`);
    parameters.push(JSON.stringify(opts.allowedChapterIds));
  }
  const selectionFilters = [...filters],
    selectionParameters = [...parameters];
  if (opts?.eligibleEntryIds !== undefined) {
    filters.push('c.entry_id IN (SELECT value FROM json_each(?))');
    parameters.push(JSON.stringify(opts.eligibleEntryIds));
  }
  const readRows = () =>
    db
      .prepare(`SELECT c.* FROM closure_entry c WHERE ${filters.join(' AND ')}`)
      .all(...parameters) as ClosureRow[];
  const readRowsByIds = (targetIds: readonly string[]): ClosureRow[] => {
    if (targetIds.length === 0) return [];
    const stmt = db.prepare(
      `SELECT c.* FROM closure_entry c WHERE ${filters.join(' AND ')} AND c.entry_id IN (SELECT value FROM json_each(?))`,
    );
    const out: ClosureRow[] = [];
    for (let offset = 0; offset < targetIds.length; offset += 500) {
      out.push(
        ...(stmt.all(
          ...parameters,
          JSON.stringify(targetIds.slice(offset, offset + 500)),
        ) as ClosureRow[]),
      );
    }
    return out;
  };
  const rows = readRows();
  const rowById = new Map(rows.map((row) => [row.entry_id, row]));
  const ids = await qualifyWriterEntries(
    'entry',
    rows.map((row) => row.entry_id),
    opts?.signal,
  );
  const snapshots = new Map<string, string>();
  for (const id of ids) {
    const row = rowById.get(id);
    if (row) snapshots.set(id, JSON.stringify(row));
  }
  await opts?.revalidate?.();
  opts?.signal?.throwIfAborted();
  const ftsPoolLimit = Math.max(candidateLimit * 3, 60);
  const ftsRaw =
    lexicalPlan.matchExpr && ids.length
      ? (db
          .prepare(`SELECT c.entry_id AS id, c.name, c.body_text AS bodyText, bm25(entry_fts) AS bm25
        FROM entry_fts JOIN closure_entry c ON c.rowid=entry_fts.rowid
        WHERE entry_fts MATCH ? AND c.entry_id IN (SELECT value FROM json_each(?))
        ORDER BY bm25(entry_fts), c.entry_id LIMIT ?`)
          .all(lexicalPlan.matchExpr, JSON.stringify(ids), ftsPoolLimit) as Array<{
          id: string;
          name: string;
          bodyText: string;
          bm25: number;
        }>)
      : [];
  const likeClauses = lexicalPlan.shortCjkTerms.map(
    () => `(c.name LIKE ? ESCAPE '\\' OR c.body_text LIKE ? ESCAPE '\\')`,
  );
  const likeArgs = lexicalPlan.shortCjkTerms.flatMap((t) => {
    const pat = `%${escapeSqlLikeTerm(t)}%`;
    return [pat, pat];
  });
  const likeRaw =
    likeClauses.length && ids.length
      ? (db
          .prepare(`SELECT c.entry_id AS id, c.name, c.body_text AS bodyText
        FROM closure_entry c
        WHERE (${likeClauses.join(' OR ')}) AND c.entry_id IN (SELECT value FROM json_each(?))
        ORDER BY c.entry_id LIMIT ?`)
          .all(...likeArgs, JSON.stringify(ids), ftsPoolLimit) as Array<{
          id: string;
          name: string;
          bodyText: string;
        }>)
      : [];
  const mergedLexicalMap = new Map<
    string,
    { id: string; name: string; bodyText: string; bm25: number }
  >();
  for (const row of ftsRaw) mergedLexicalMap.set(row.id, row);
  for (const row of likeRaw) {
    if (!mergedLexicalMap.has(row.id)) mergedLexicalMap.set(row.id, { ...row, bm25: 0 });
  }
  const lexical = rankLexicalCandidateRows(
    [...mergedLexicalMap.values()],
    lexicalPlan,
    candidateLimit,
  ).map((row) => ({ entry_id: row.id }));
  const selectionSql = lexicalPlan.matchExpr
    ? likeClauses.length
      ? `SELECT c.* FROM closure_entry c WHERE (${selectionFilters.join(' AND ')}) AND (c.rowid IN (SELECT rowid FROM entry_fts WHERE entry_fts MATCH ?) OR ${likeClauses.join(' OR ')}) ORDER BY c.entry_id`
      : `SELECT c.* FROM entry_fts JOIN closure_entry c ON c.rowid=entry_fts.rowid WHERE entry_fts MATCH ? AND ${selectionFilters.join(' AND ')} ORDER BY c.entry_id`
    : `SELECT c.* FROM closure_entry c WHERE ${selectionFilters.join(' AND ')} ORDER BY c.entry_id`;
  const selectionArgs = lexicalPlan.matchExpr
    ? likeClauses.length
      ? [...selectionParameters, lexicalPlan.matchExpr, ...likeArgs]
      : [lexicalPlan.matchExpr, ...selectionParameters]
    : selectionParameters;
  const selectionRows = opts?.onArchiveSelection
    ? (db.prepare(selectionSql).all(...selectionArgs) as ClosureRow[])
    : [];
  const archiveReads = new Map<string, { id: string; proof: string; assertCurrent: () => void }>();
  let vectorSelection: { basis: unknown; assertCurrent: () => void } | undefined;
  let rerankStage: { basis: unknown; assertCurrent: () => void } | undefined;
  let dense: Awaited<ReturnType<typeof searchWriterVectors>> = [];
  if (ids.length && !vectorIntegrationAvailable())
    session.diagnostics.fallbacks.push('vector-runtime-unavailable:fts-only');
  try {
    const vectorIds = await localOnlyVectorIds(rerankLocalOnly, ids, session.diagnostics.fallbacks);
    dense = await searchWriterVectors(query, 'entry', vectorIds, candidateLimit, {
      projectId,
      signal: opts?.signal,
      session,
      onArchiveSelection: opts?.onArchiveSelection
        ? (basis, assertCurrent) => void (vectorSelection = { basis, assertCurrent })
        : undefined,
    });
  } catch (error) {
    opts?.signal?.throwIfAborted();
    session.diagnostics.fallbacks.push('vector-query-failed:fts-only');
    getLogger().warn({ err: String(error) }, 'Lance retrieval degraded');
  }
  const currentIds = new Set(await qualifyWriterEntries('entry', ids, opts?.signal));
  await opts?.revalidate?.();
  opts?.signal?.throwIfAborted();
  const currentRows = new Map(
    readRowsByIds([...currentIds])
      .filter(
        (row) =>
          currentIds.has(row.entry_id) && JSON.stringify(row) === snapshots.get(row.entry_id),
      )
      .map((row) => [row.entry_id, row]),
  );
  const lexicalRanks = new Map(
    lexical
      .filter((row) => currentRows.has(row.entry_id))
      .map((row, index) => [row.entry_id, index + 1]),
  );
  const denseRanks = new Map(
    dense
      .filter((hit) => currentRows.has(hit.entryId))
      .map((hit, index) => [hit.entryId, { ...hit, rank: index + 1 }]),
  );
  const sdkRanks = sdkNwmRanks(
    opts?.sdkNwm,
    new Map([...currentRows].map(([id, row]) => [id, row.body_text])),
  );
  const candidates = [
    ...new Set([
      ...lexicalRanks.keys(),
      ...denseRanks.keys(),
      ...sdkRanks.keys(),
      ...(!terms.length && !dense.length ? [...currentRows.keys()] : []),
    ]),
  ]
    .map((id) => {
      const vector = denseRanks.get(id),
        rank = lexicalRanks.get(id) ?? null;
      return rowToHit({
        ...currentRows.get(id)!,
        score:
          computeRrfScore(rank, vector?.rank ?? null) +
          (sdkRanks.get(id) ?? []).reduce((score, sdkRank) => score + 1 / (RRF_K + sdkRank), 0),
        fts_rank: rank,
        vector_kind: vector?.vectorKind ?? null,
        vec_distance: vector?.distance ?? null,
      });
    })
    .sort((a, b) => b.score - a.score || a.entryId.localeCompare(b.entryId))
    .slice(0, candidateLimit);
  session.diagnostics.candidates += candidates.length;
  const evidence = candidates.map((hit) => {
    const item = opts?.rerankEvidence?.get(hit.entryId);
    return item?.candidateId === hit.entryId && item.body === hit.bodyText ? item : undefined;
  });
  const identity = opts?.rerankIdentity ?? session.rerankIdentity;
  const validIndices = evidence.flatMap((item, idx) => (item !== undefined ? [idx] : []));
  const allQualified = validIndices.length === candidates.length;
  const hasAnyQualified = validIndices.length > 0;
  let selected: EntryHit[];
  if (identity && !hasAnyQualified) {
    session.diagnostics.rerank.push('evidence-window-unavailable');
    rerankStage = {
      basis: { recipe: 'rrf-evidence-unavailable:v1' },
      assertCurrent: () => opts?.signal?.throwIfAborted(),
    };
    selected = candidates.slice(0, k);
  } else if (!identity || allQualified) {
    const qualifiedEvidence = allQualified ? (evidence as RerankEvidence[]) : undefined;
    selected = await rerankCandidates(query, candidates, k, {
      resolveModel: deps?.resolveRerankModel,
      rerank: deps?.rerank,
      projectPath: rerankProjectPath,
      localOnly: rerankLocalOnly,
      taskType: 'kb-rerank',
      signal: opts?.signal,
      onStatus: (status) => session.diagnostics.rerank.push(status),
      identity,
      evidence: qualifiedEvidence,
      onArchiveStage: opts?.onArchiveSelection
        ? (basis, assertCurrent) => {
            rerankStage = { basis, assertCurrent };
          }
        : undefined,
      onTrace: (trace) => {
        session.recordRerankTrace(trace);
        opts?.onRerankTrace?.(trace);
      },
      revalidate: async (signal = opts?.signal) => {
        signal?.throwIfAborted();
        await opts?.revalidate?.();
        signal?.throwIfAborted();
        opts?.sdkNwm?.assertCurrent();
        const qualified = new Set(
          await qualifyWriterEntries(
            'entry',
            candidates.map((hit) => hit.entryId),
            signal,
          ),
        );
        signal?.throwIfAborted();
        const current = new Map(
          readRowsByIds(candidates.map((hit) => hit.entryId)).map((row) => [
            row.entry_id,
            JSON.stringify(row),
          ]),
        );
        return candidates.every(
          (hit) =>
            qualified.has(hit.entryId) && current.get(hit.entryId) === snapshots.get(hit.entryId),
        );
      },
    });
  } else {
    // Partial valid RerankEvidence subset: rerank the qualified subset and merge-sort back with un-reranked fallback items.
    const validCandidates = validIndices.map((idx) => candidates[idx]);
    const validEvidence = validIndices.map((idx) => evidence[idx]!);
    const rerankedSubset = await rerankCandidates(query, validCandidates, validCandidates.length, {
      resolveModel: deps?.resolveRerankModel,
      rerank: deps?.rerank,
      projectPath: rerankProjectPath,
      localOnly: rerankLocalOnly,
      taskType: 'kb-rerank',
      signal: opts?.signal,
      onStatus: (status) => session.diagnostics.rerank.push(status),
      identity,
      evidence: validEvidence,
      onArchiveStage: opts?.onArchiveSelection
        ? (basis, assertCurrent) => {
            rerankStage = { basis, assertCurrent };
          }
        : undefined,
      onTrace: (trace) => {
        session.recordRerankTrace(trace);
        opts?.onRerankTrace?.(trace);
      },
      revalidate: async (signal = opts?.signal) => {
        signal?.throwIfAborted();
        await opts?.revalidate?.();
        signal?.throwIfAborted();
        opts?.sdkNwm?.assertCurrent();
        const qualified = new Set(
          await qualifyWriterEntries(
            'entry',
            validCandidates.map((hit) => hit.entryId),
            signal,
          ),
        );
        signal?.throwIfAborted();
        const current = new Map(
          readRowsByIds(validCandidates.map((hit) => hit.entryId)).map((row) => [
            row.entry_id,
            JSON.stringify(row),
          ]),
        );
        return validCandidates.every(
          (hit) =>
            qualified.has(hit.entryId) && current.get(hit.entryId) === snapshots.get(hit.entryId),
        );
      },
    });
    selected = mergePartialRerankedHits(candidates, rerankedSubset, (hit) => hit.entryId, k);
  }
  await opts?.revalidate?.();
  opts?.signal?.throwIfAborted();
  const finalIds = new Set(
    await qualifyWriterEntries(
      'entry',
      selected.map((hit) => hit.entryId),
      opts?.signal,
    ),
  );
  const finalRows = new Map(
    readRowsByIds(selected.map((hit) => hit.entryId)).map((row) => [
      row.entry_id,
      JSON.stringify(row),
    ]),
  );
  const result = selected.filter(
    (hit) => finalIds.has(hit.entryId) && finalRows.get(hit.entryId) === snapshots.get(hit.entryId),
  );
  await opts?.revalidate?.();
  opts?.signal?.throwIfAborted();
  opts?.sdkNwm?.assertCurrent();
  session.diagnostics.selected += result.length;
  if (opts?.onArchiveSelection && vectorSelection && rerankStage) {
    const vector = vectorSelection;
    const selectionIds = [
      ...new Set([
        ...selectionRows.map((row) => row.entry_id),
        ...dense.map((hit) => hit.entryId),
        ...candidates.map((hit) => hit.entryId),
      ]),
    ];
    await qualifyWriterEntries('entry', selectionIds, opts.signal, (read) =>
      archiveReads.set(read.id, read),
    );
    if (selectionIds.some((id) => !archiveReads.has(id) || !ids.includes(id))) return result;
    const assertCurrent = () => {
      opts.signal?.throwIfAborted();
      opts.sdkNwm?.assertCurrent();
      vector.assertCurrent();
      rerankStage!.assertCurrent();
      if (
        (vector.basis as { requiresEligibleInventory?: boolean }).requiresEligibleInventory &&
        JSON.stringify(readRows()) !== JSON.stringify(rows)
      )
        throw new Error('archive-vector-eligibility-changed');
      if (
        JSON.stringify(db.prepare(selectionSql).all(...selectionArgs)) !==
        JSON.stringify(selectionRows)
      )
        throw new Error('archive-story-selection-changed');
      for (const read of archiveReads.values()) read.assertCurrent();
      for (const id of selectionIds)
        if (
          JSON.stringify(
            db
              .prepare('SELECT * FROM closure_entry WHERE entry_id=? AND project_id=?')
              .get(id, projectId),
          ) !== snapshots.get(id)
        )
          throw new Error('archive-story-candidate-changed');
    };
    assertCurrent();
    opts.onArchiveSelection(
      {
        recipe: 'story-hybrid-selection:v1',
        terms,
        lexical: selectionRows,
        vector: vector.basis,
        ...(opts.sdkNwm ? { sdkNwm: sdkNwmSelectionBasis(opts.sdkNwm) } : {}),
        rerank: rerankStage.basis,
        qualified: [...archiveReads.values()].map(({ id, proof }) => ({ id, proof })),
        candidates,
        selected: result,
      },
      assertCurrent,
    );
  }
  return result;
}
export interface GlobalMaterialSearchHit {
  materialId: string;
  name: string;
  sourcePath: string;
  format: string;
  charCount: number;
  snippet: string;
  score: number;
}
/**
 * Wave 6B: 检索全局材料库（`closure_material` `scope='global'` + `closure_craft_entry` `source_kind='material_chunk'`），
 * 供 `recall_story(mode="materials"|"search")` 与写章简报透明合并召回；严格遵守 `allowAdult` 双轨隔离。
 */
export function searchGlobalMaterialsForRecall(input: {
  query?: string;
  limit?: number;
  allowAdult?: boolean;
}): GlobalMaterialSearchHit[] {
  const limit = Math.max(1, Math.min(50, Math.floor(input.limit ?? 12)));
  const allowAdult = input.allowAdult === true;
  try {
    const db = getDb();
    if (!db || typeof db.prepare !== 'function') return [];
    const hasMatTable = Boolean(
      db
        .prepare(
          "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'closure_material' LIMIT 1",
        )
        .get(),
    );
    if (!hasMatTable) return [];
    if (typeof materialIndexerMod.ensureClosureMaterialRatingScopeColumn === 'function') {
      materialIndexerMod.ensureClosureMaterialRatingScopeColumn(db);
    }
    const ratingClause = allowAdult ? '' : " AND COALESCE(rating_scope, 'general') = 'general'";
    const globalMats = db
      .prepare(
        `SELECT material_id, name, source_path, format, char_count
         FROM closure_material
         WHERE scope = 'global' AND status IN ('ready', 'low-confidence')${ratingClause}
         ORDER BY updated_at DESC
         LIMIT 200`,
      )
      .all() as Array<{
      material_id: string;
      name: string;
      source_path: string;
      format: string;
      char_count: number;
    }>;
    if (globalMats.length === 0) return [];
    const matById = new Map(globalMats.map((m) => [m.material_id, m]));
    const trimmedQuery = (input.query ?? '').trim();
    if (!trimmedQuery) {
      return globalMats.slice(0, limit).map((m, idx) => ({
        materialId: m.material_id,
        name: (m.name ?? '').trim() || m.source_path || m.material_id,
        sourcePath: (m.source_path ?? '').trim(),
        format: m.format || 'unknown',
        charCount: Number.isFinite(m.char_count) ? m.char_count : 0,
        snippet: '',
        score: 1 - idx * 0.001,
      }));
    }
    const terms = trimmedQuery
      .split(/[\s,，、；;]+/)
      .map((t) => t.trim())
      .filter((t) => t.length >= 1)
      .slice(0, 6);
    const hits: GlobalMaterialSearchHit[] = [];
    const seenMat = new Set<string>();
    const hasCraftTable = Boolean(
      db
        .prepare(
          "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'closure_craft_entry' LIMIT 1",
        )
        .get(),
    );
    if (hasCraftTable && terms.length > 0) {
      const likeClauses = terms.map(
        () => `(name LIKE ? ESCAPE '\\' OR body_text LIKE ? ESCAPE '\\')`,
      );
      const likeArgs = terms.flatMap((t) => {
        const pat = `%${escapeSqlLikeTerm(t)}%`;
        return [pat, pat];
      });
      const rows = db
        .prepare(
          `SELECT craft_id, name, body_text
           FROM closure_craft_entry
           WHERE source_kind = 'material_chunk' AND (${likeClauses.join(' OR ')})
           LIMIT ?`,
        )
        .all(...likeArgs, limit * 4) as Array<{
        craft_id: string;
        name: string;
        body_text: string;
      }>;
      for (const row of rows) {
        const matchId = /^mat:(mat-[0-9a-f]+)\./i.exec(row.craft_id)?.[1];
        const mat = matchId ? matById.get(matchId) : undefined;
        if (!mat) continue;
        const lowerText = `${row.name}\n${row.body_text}`.toLowerCase();
        let matchCount = 0;
        for (const t of terms) {
          if (lowerText.includes(t.toLowerCase())) matchCount += 1;
        }
        if (matchCount === 0) continue;
        seenMat.add(mat.material_id);
        const rawBody = (row.body_text ?? '').replace(/\s+/g, ' ').trim();
        hits.push({
          materialId: mat.material_id,
          name: (mat.name ?? '').trim() || row.name || mat.material_id,
          sourcePath: (mat.source_path ?? '').trim(),
          format: mat.format || 'unknown',
          charCount: Number.isFinite(mat.char_count) ? mat.char_count : 0,
          snippet: rawBody.length > 480 ? `${rawBody.slice(0, 480)}…` : rawBody,
          score: matchCount / terms.length,
        });
        if (hits.length >= limit) break;
      }
    }
    if (hits.length < limit) {
      for (const m of globalMats) {
        if (seenMat.has(m.material_id)) continue;
        const hay = `${m.name ?? ''} ${m.source_path ?? ''}`.toLowerCase();
        if (terms.some((t) => hay.includes(t.toLowerCase()))) {
          seenMat.add(m.material_id);
          hits.push({
            materialId: m.material_id,
            name: (m.name ?? '').trim() || m.source_path || m.material_id,
            sourcePath: (m.source_path ?? '').trim(),
            format: m.format || 'unknown',
            charCount: Number.isFinite(m.char_count) ? m.char_count : 0,
            snippet: '',
            score: 0.4,
          });
          if (hits.length >= limit) break;
        }
      }
    }
    return hits.sort((a, b) => b.score - a.score).slice(0, limit);
  } catch {
    return [];
  }
}
