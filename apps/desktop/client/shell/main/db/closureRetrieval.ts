import { createHash } from 'node:crypto';
import {
  qualifyWriterEntries,
  searchWriterVectors,
  vectorIntegrationAvailable,
} from './vectorIntegration';
import type {
  RerankEvidence,
  RerankRequestIdentity,
  RerankTrace,
} from '@closure/shell-core/model/localReranker/types';
import {
  RetrievalQuerySession,
  currentRetrievalQuerySession,
  type QueryVectorIdentity,
} from '@closure/storage-engine/db/retrievalQuerySession';
import {
  doesEffectiveRatingTrackAllowAdult,
  type EffectiveRatingTrack,
  type EntryHit,
  type ResolvedModel,
} from '@closure/shared-contracts';

import { getDb, isDbOpen } from '@closure/storage-engine/db';
import { searchGlobalMaterialChunks } from '@closure/storage-engine/db/globalMaterialChunkStore';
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
import {
  isProjectIdLocalOnly,
  isProjectLocalOnly,
} from '@closure/storage-engine/sync/projectLocalOnlyPolicy';
import { localOnlyVectorIds } from '@closure/pi-runtime-host/model/embeddingLocalOnlyGuard';

import { withOptionalSettledAbortScope } from './archiveGuardAbortScope';
import { getLogger } from '@closure/shell-core/logger';

/** Closure KB hybrid retrieval (structured pre-filter + FTS5/LIKE + vector KNN + RRF + rerank). */
export const RRF_K = 60;
/** Dependency-injection seam for hermetic retrieval tests. */
export type RetrievalDeps = {
  resolveModel?: () => ResolvedModel | null;
  embed?: (model: ResolvedModel, text: string, signal?: AbortSignal) => Promise<number[]>;
  resolveRerankModel?: () => ResolvedModel | null;
  rerank?: (
    model: ResolvedModel,
    query: string,
    docs: string[],
    signal?: AbortSignal,
  ) => Promise<number[]>;
  projectPath?: string;
  localOnly?: boolean;
};
export function sanitizeFtsTerm(query: string): string | null {
  const collapsed = query.replace(/["*:]/g, ' ').replace(/\s+/g, ' ').trim();
  return collapsed ? `"${collapsed}"` : null;
}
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
const META_COLS =
  'c.entry_id,c.project_id,c.entry_type,c.source_kind,c.name,c.visibility,c.status,c.rating_scope,c.content_hash,c.updated_at,c.summary_source,c.summary_hash,c.model,c.dim,c.chapter_id,c.chapter_index,c.char_start,c.char_end,c.para_start,c.para_end,length(c.body_text) AS body_len,length(c.summary_text) AS summary_len,length(c.index_text) AS index_len';
const FULL_COLS = `${META_COLS},c.body_text,c.summary_text,c.index_text`;
type ClosureMetaRow = Pick<
  ClosureRow,
  | 'entry_id'
  | 'project_id'
  | 'entry_type'
  | 'source_kind'
  | 'name'
  | 'visibility'
  | 'chapter_id'
  | 'chapter_index'
  | 'char_start'
  | 'char_end'
  | 'para_start'
  | 'para_end'
> & {
  status: string | null;
  rating_scope: string | null;
  content_hash: string | null;
  updated_at: string | null;
  summary_source: string | null;
  summary_hash: string | null;
  model: string | null;
  dim: number | null;
  body_len: number;
  summary_len: number | null;
  index_len: number | null;
};
type HydratedClosureRow = ClosureRow & ClosureMetaRow & { index_text: string | null };
const fingerprintMetaRow = (r: ClosureMetaRow): string =>
  `${r.entry_id}\0${r.project_id}\0${r.entry_type}\0${r.source_kind}\0${r.name}\0${r.visibility}\0${r.status ?? ''}\0${r.rating_scope ?? ''}\0${r.content_hash ?? ''}\0${r.updated_at ?? ''}\0${r.summary_source ?? ''}\0${r.summary_hash ?? ''}\0${r.model ?? ''}\0${r.dim ?? ''}\0${r.chapter_id ?? ''}\0${r.chapter_index ?? ''}\0${r.char_start ?? ''}\0${r.char_end ?? ''}\0${r.para_start ?? ''}\0${r.para_end ?? ''}\0${r.body_len}\0${r.summary_len ?? ''}\0${r.index_len ?? ''}`;
const fingerprintFullRow = (r: HydratedClosureRow): string =>
  `${fingerprintMetaRow(r)}\0${createHash('sha256')
    .update(r.body_text)
    .update('\0')
    .update(r.summary_text ?? '')
    .update('\0')
    .update(r.index_text ?? '')
    .digest('hex')}`;
const sameFingerprints = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((v, i) => v === b[i]);
async function yieldEventLoop(signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  await new Promise<void>((resolve) => setImmediate(resolve));
  signal?.throwIfAborted();
}

type ClosureRow = {
  entry_id: string;
  project_id: string;
  entry_type: string;
  source_kind: string;
  name: string;
  body_text: string;
  visibility: string;
  summary_text: string | null;
  vector_kind: string | null;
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
    summaryText: r.summary_text ?? undefined,
    vectorKind: r.vector_kind ?? undefined,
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
/** Run a hybrid retrieval against the closure derived index (FTS5/LIKE + vector KNN + RRF + optional rerank). */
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
    resolveRerankEvidence?: (
      entryIds: readonly string[],
      candidates?: ReadonlyArray<Pick<EntryHit, 'entryId' | 'bodyText' | 'name'>>,
    ) => ReadonlyMap<string, RerankEvidence> | Promise<ReadonlyMap<string, RerankEvidence>>;
    onRerankTrace?: (trace: RerankTrace) => void;
    projectPath?: string;
    localOnly?: boolean;
    vectorTimeoutMs?: number;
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
    const assertArchiveCurrent = () => {
      opts.sdkNwm?.assertCurrent();
      for (const entry of covered) entry.assertCurrent();
    };
    const assertCurrent = () => {
      opts.signal?.throwIfAborted();
      assertArchiveCurrent();
    };
    assertCurrent();
    const matchedRaw: Array<{
      entry: CoveredNarrativeEntry;
      match: NonNullable<ReturnType<typeof findEvidenceMatch>>;
    }> = [];
    for (let i = 0; i < covered.length; i++) {
      if (i > 0 && i % 32 === 0) await yieldEventLoop(opts.signal);
      const entry = covered[i]!;
      const match = terms
        .map((phrase) => findEvidenceMatch(entry.hit.bodyText, phrase))
        .find((m) => m?.kind === 'phrase');
      if (match !== undefined) matchedRaw.push({ entry, match });
    }
    const matched = matchedRaw
      .sort(
        (a, b) =>
          Number(b.match.kind === 'phrase') - Number(a.match.kind === 'phrase') ||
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
    const selected = await withOptionalSettledAbortScope(opts.signal, (rerankSignal) =>
      rerankCandidates(query, candidates, k, {
        resolveModel: deps?.resolveRerankModel,
        rerank: deps?.rerank,
        projectPath: rerankProjectPath,
        localOnly: rerankLocalOnly,
        taskType: 'kb-rerank',
        signal: rerankSignal,
        identity: opts.rerankIdentity ?? session.rerankIdentity,
        evidence,
        onStatus: (status) => session.diagnostics.rerank.push(status),
        onTrace: (trace) => {
          session.recordRerankTrace(trace);
          opts.onRerankTrace?.(trace);
        },
        onArchiveStage: (basis, current) => void (stage = { basis, assertCurrent: current }),
        revalidate: async (signal = opts.signal) => {
          signal?.throwIfAborted();
          await opts.revalidate?.();
          signal?.throwIfAborted();
          assertCurrent();
          return true;
        },
      }),
    );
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
          assertArchiveCurrent();
          capturedStage.assertCurrent();
        },
      );
    }
    return selected;
  }
  const initialDb = getDb();
  const liveDb = () => {
    if (!isDbOpen() || !initialDb.open) throw new Error('retrieval-db-closed');
    return getDb();
  };
  if (typeof chapterChunkIndexerMod.ensureClosureEntryRatingScopeColumn === 'function')
    chapterChunkIndexerMod.ensureClosureEntryRatingScopeColumn(initialDb);
  if (typeof materialIndexerMod.ensureClosureMaterialRatingScopeColumn === 'function')
    materialIndexerMod.ensureClosureMaterialRatingScopeColumn(initialDb);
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
  const readMetaRows = () =>
    liveDb()
      .prepare(
        `SELECT ${META_COLS} FROM closure_entry c WHERE ${filters.join(' AND ')} ORDER BY c.entry_id`,
      )
      .all(...parameters) as ClosureMetaRow[];
  const readChunkedByIds = <T>(cols: string, targetIds: readonly string[]): T[] => {
    if (targetIds.length === 0) return [];
    const stmt = liveDb().prepare(
      `SELECT ${cols} FROM closure_entry c WHERE ${filters.join(' AND ')} AND c.entry_id IN (SELECT value FROM json_each(?))`,
    );
    const out: T[] = [];
    for (let offset = 0; offset < targetIds.length; offset += 500) {
      out.push(
        ...(stmt.all(...parameters, JSON.stringify(targetIds.slice(offset, offset + 500))) as T[]),
      );
    }
    return out;
  };
  const readFullRowsByIds = (targetIds: readonly string[]) =>
    readChunkedByIds<HydratedClosureRow>(FULL_COLS, targetIds);
  const metaRows = readMetaRows();
  const metaById = new Map<string, ClosureMetaRow>();
  const initialMetaFingerprints: string[] = [];
  const metaEntryIds: string[] = [];
  for (let i = 0; i < metaRows.length; i++) {
    if (i > 0 && i % 32 === 0) await yieldEventLoop(opts?.signal);
    const row = metaRows[i]!;
    metaById.set(row.entry_id, row);
    metaEntryIds.push(row.entry_id);
    if (opts?.onArchiveSelection) initialMetaFingerprints.push(fingerprintMetaRow(row));
  }
  const ids = await qualifyWriterEntries('entry', metaEntryIds, opts?.signal);
  const eligibleIdSet = new Set(ids);
  const metaFingerprints = new Map<string, string>();
  for (let i = 0; i < ids.length; i++) {
    if (i > 0 && i % 32 === 0) await yieldEventLoop(opts?.signal);
    const row = metaById.get(ids[i]!);
    if (row) metaFingerprints.set(ids[i]!, fingerprintMetaRow(row));
  }
  await opts?.revalidate?.();
  opts?.signal?.throwIfAborted();
  const ftsPoolLimit = Math.max(candidateLimit * 3, 60);
  const ftsRaw =
    lexicalPlan.matchExpr && ids.length
      ? (liveDb()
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
      ? (liveDb()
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
      ? `SELECT ${META_COLS} FROM closure_entry c WHERE (${selectionFilters.join(' AND ')}) AND (c.rowid IN (SELECT rowid FROM entry_fts WHERE entry_fts MATCH ?) OR ${likeClauses.join(' OR ')}) ORDER BY c.entry_id`
      : `SELECT ${META_COLS} FROM entry_fts JOIN closure_entry c ON c.rowid=entry_fts.rowid WHERE entry_fts MATCH ? AND ${selectionFilters.join(' AND ')} ORDER BY c.entry_id`
    : `SELECT ${META_COLS} FROM closure_entry c WHERE ${selectionFilters.join(' AND ')} ORDER BY c.entry_id`;
  const selectionArgs = lexicalPlan.matchExpr
    ? likeClauses.length
      ? [...selectionParameters, lexicalPlan.matchExpr, ...likeArgs]
      : [lexicalPlan.matchExpr, ...selectionParameters]
    : selectionParameters;
  const selectionRows = opts?.onArchiveSelection
    ? (liveDb()
        .prepare(selectionSql)
        .all(...selectionArgs) as ClosureMetaRow[])
    : [];
  const selectionFingerprints = selectionRows.map(fingerprintMetaRow);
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
      ...(opts?.vectorTimeoutMs !== undefined ? { timeoutMs: opts.vectorTimeoutMs } : {}),
      onArchiveSelection: opts?.onArchiveSelection
        ? (basis, assertCurrent) => void (vectorSelection = { basis, assertCurrent })
        : undefined,
    });
  } catch (error) {
    opts?.signal?.throwIfAborted();
    const errText = error instanceof Error ? error.message : String(error);
    const isTimeout = errText.includes('vector-query-timeout');
    session.diagnostics.fallbacks.push(
      isTimeout ? 'vector-query-timeout:fts-only' : 'vector-query-failed:fts-only',
    );
    getLogger().warn(
      { err: errText, projectId, degradedTo: 'fts5-bm25', timedOut: isTimeout },
      isTimeout
        ? 'query_story vector search timed out; degraded to FTS5/BM25 lexical search'
        : 'query_story vector retrieval degraded to FTS5/BM25 lexical search',
    );
  }
  const currentIds = new Set(await qualifyWriterEntries('entry', ids, opts?.signal));
  await opts?.revalidate?.();
  opts?.signal?.throwIfAborted();
  const shortlistCap = Math.max(candidateLimit * 3, 60);
  const shortlistSet = new Set<string>();
  for (const row of lexical) if (currentIds.has(row.entry_id)) shortlistSet.add(row.entry_id);
  for (const hit of dense) if (currentIds.has(hit.entryId)) shortlistSet.add(hit.entryId);
  for (const channel of opts?.sdkNwm?.channels ?? []) {
    for (const chunk of channel.chunks) if (currentIds.has(chunk.id)) shortlistSet.add(chunk.id);
  }
  if (!terms.length && !dense.length) {
    for (const id of ids) {
      if (shortlistSet.size >= shortlistCap) break;
      if (currentIds.has(id)) shortlistSet.add(id);
    }
  }
  const shortlistRows = readFullRowsByIds([...shortlistSet]);
  const currentRows = new Map<string, HydratedClosureRow>();
  const candidateFullFingerprints = new Map<string, string>();
  for (let i = 0; i < shortlistRows.length; i++) {
    if (i > 0 && i % 32 === 0) await yieldEventLoop(opts?.signal);
    const row = shortlistRows[i]!;
    const lexSnap = mergedLexicalMap.get(row.entry_id);
    if (
      currentIds.has(row.entry_id) &&
      fingerprintMetaRow(row) === metaFingerprints.get(row.entry_id) &&
      (!lexSnap || (lexSnap.bodyText === row.body_text && lexSnap.name === row.name))
    ) {
      currentRows.set(row.entry_id, row);
      candidateFullFingerprints.set(row.entry_id, fingerprintFullRow(row));
    }
  }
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
  const resolvedEvidenceMap =
    opts?.rerankEvidence ??
    (candidates.length > 0 && opts?.resolveRerankEvidence
      ? await opts.resolveRerankEvidence(
          candidates.map((hit) => hit.entryId),
          candidates,
        )
      : undefined);
  const evidence = candidates.map((hit) => {
    const item = resolvedEvidenceMap?.get(hit.entryId);
    return item?.candidateId === hit.entryId && item.body === hit.bodyText ? item : undefined;
  });
  const identity = opts?.rerankIdentity ?? session.rerankIdentity;
  const validIndices = evidence.flatMap((item, idx) => (item !== undefined ? [idx] : []));
  const allQualified = validIndices.length === candidates.length;
  const hasAnyQualified = validIndices.length > 0;
  let selected: EntryHit[];
  const makeRerankRevalidate =
    (list: typeof candidates) =>
    async (signal = opts?.signal) => {
      signal?.throwIfAborted();
      await opts?.revalidate?.();
      signal?.throwIfAborted();
      opts?.sdkNwm?.assertCurrent();
      const qualified = new Set(
        await qualifyWriterEntries(
          'entry',
          list.map((hit) => hit.entryId),
          signal,
        ),
      );
      signal?.throwIfAborted();
      const current = new Map(
        readFullRowsByIds(list.map((hit) => hit.entryId)).map((row) => [
          row.entry_id,
          fingerprintFullRow(row),
        ]),
      );
      return list.every(
        (hit) =>
          qualified.has(hit.entryId) &&
          current.get(hit.entryId) === candidateFullFingerprints.get(hit.entryId),
      );
    };
  if (identity && !hasAnyQualified) {
    session.diagnostics.rerank.push('evidence-window-unavailable');
    rerankStage = {
      basis: { recipe: 'rrf-evidence-unavailable:v1' },
      assertCurrent: () => {},
    };
    selected = candidates.slice(0, k);
  } else if (!identity || allQualified) {
    const qualifiedEvidence = allQualified ? (evidence as RerankEvidence[]) : undefined;
    selected = await withOptionalSettledAbortScope(opts?.signal, (rerankSignal) =>
      rerankCandidates(query, candidates, k, {
        resolveModel: deps?.resolveRerankModel,
        rerank: deps?.rerank,
        projectPath: rerankProjectPath,
        localOnly: rerankLocalOnly,
        taskType: 'kb-rerank',
        signal: rerankSignal,
        onStatus: (status) => session.diagnostics.rerank.push(status),
        identity,
        evidence: qualifiedEvidence,
        onArchiveStage: opts?.onArchiveSelection
          ? (basis, assertCurrent) => void (rerankStage = { basis, assertCurrent })
          : undefined,
        onTrace: (trace) => {
          session.recordRerankTrace(trace);
          opts?.onRerankTrace?.(trace);
        },
        revalidate: makeRerankRevalidate(candidates),
      }),
    );
  } else {
    // Partial valid RerankEvidence subset: rerank the qualified subset and merge-sort back with un-reranked fallback items.
    const validCandidates = validIndices.map((idx) => candidates[idx]);
    const validEvidence = validIndices.map((idx) => evidence[idx]!);
    const rerankedSubset = await withOptionalSettledAbortScope(opts?.signal, (rerankSignal) =>
      rerankCandidates(query, validCandidates, validCandidates.length, {
        resolveModel: deps?.resolveRerankModel,
        rerank: deps?.rerank,
        projectPath: rerankProjectPath,
        localOnly: rerankLocalOnly,
        taskType: 'kb-rerank',
        signal: rerankSignal,
        onStatus: (status) => session.diagnostics.rerank.push(status),
        identity,
        evidence: validEvidence,
        onArchiveStage: opts?.onArchiveSelection
          ? (basis, assertCurrent) => void (rerankStage = { basis, assertCurrent })
          : undefined,
        onTrace: (trace) => {
          session.recordRerankTrace(trace);
          opts?.onRerankTrace?.(trace);
        },
        revalidate: makeRerankRevalidate(validCandidates),
      }),
    );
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
    readFullRowsByIds(selected.map((hit) => hit.entryId)).map((row) => [
      row.entry_id,
      fingerprintFullRow(row),
    ]),
  );
  const result = selected.filter(
    (hit) =>
      finalIds.has(hit.entryId) &&
      finalRows.get(hit.entryId) === candidateFullFingerprints.get(hit.entryId),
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
    if (selectionIds.some((id) => !archiveReads.has(id) || !eligibleIdSet.has(id))) return result;
    const extraCheckIds = selectionIds.filter((id) => !candidateFullFingerprints.has(id));
    if (extraCheckIds.length > 0) {
      const extraRows = readFullRowsByIds(extraCheckIds);
      for (const row of extraRows) {
        const lexSnap = mergedLexicalMap.get(row.entry_id);
        if (
          fingerprintMetaRow(row) !== metaFingerprints.get(row.entry_id) ||
          (lexSnap && (lexSnap.bodyText !== row.body_text || lexSnap.name !== row.name))
        )
          return result;
        candidateFullFingerprints.set(row.entry_id, fingerprintFullRow(row));
      }
      if (extraCheckIds.some((id) => !candidateFullFingerprints.has(id))) return result;
    }
    const assertCurrent = () => {
      opts.sdkNwm?.assertCurrent();
      vector.assertCurrent();
      rerankStage!.assertCurrent();
      if (
        (vector.basis as { requiresEligibleInventory?: boolean }).requiresEligibleInventory &&
        !sameFingerprints(readMetaRows().map(fingerprintMetaRow), initialMetaFingerprints)
      )
        throw new Error('archive-vector-eligibility-changed');
      if (
        !sameFingerprints(
          (
            liveDb()
              .prepare(selectionSql)
              .all(...selectionArgs) as ClosureMetaRow[]
          ).map(fingerprintMetaRow),
          selectionFingerprints,
        )
      )
        throw new Error('archive-story-selection-changed');
      for (const read of archiveReads.values()) read.assertCurrent();
      const currentFull = new Map(
        readFullRowsByIds(selectionIds).map((r) => [r.entry_id, fingerprintFullRow(r)]),
      );
      for (const id of selectionIds) {
        if (currentFull.get(id) !== candidateFullFingerprints.get(id))
          throw new Error('archive-story-candidate-changed');
      }
    };
    opts.signal?.throwIfAborted();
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
    if (typeof materialIndexerMod.ensureClosureMaterialRatingScopeColumn === 'function')
      materialIndexerMod.ensureClosureMaterialRatingScopeColumn(db);
    const ratingClause = allowAdult ? '' : " AND COALESCE(rating_scope, 'general') = 'general'";
    const globalMats = db
      .prepare(
        `SELECT material_id, name, source_path, format, char_count FROM closure_material WHERE scope = 'global' AND status IN ('ready', 'low-confidence')${ratingClause} ORDER BY updated_at DESC LIMIT 200`,
      )
      .all() as Array<{
      material_id: string;
      name: string;
      source_path: string;
      format: string;
      char_count: number;
    }>;
    if (globalMats.length === 0) return [];
    const toHit = (m: (typeof globalMats)[number], score: number): GlobalMaterialSearchHit => ({
      materialId: m.material_id,
      name: (m.name ?? '').trim() || m.source_path || m.material_id,
      sourcePath: (m.source_path ?? '').trim(),
      format: m.format || 'unknown',
      charCount: Number.isFinite(m.char_count) ? m.char_count : 0,
      snippet: '',
      score,
    });
    const matById = new Map(globalMats.map((m) => [m.material_id, m]));
    const trimmedQuery = (input.query ?? '').trim();
    if (!trimmedQuery) return globalMats.slice(0, limit).map((m, idx) => toHit(m, 1 - idx * 0.001));
    const terms = trimmedQuery
      .split(/[\s,，、；;]+/)
      .map((t) => t.trim())
      .filter(Boolean)
      .slice(0, 6);
    const { hits, seenMat } = searchGlobalMaterialChunks(db, { terms, limit, allowAdult, matById });
    if (hits.length < limit) {
      for (const m of globalMats) {
        if (seenMat.has(m.material_id)) continue;
        const hay = `${m.name ?? ''} ${m.source_path ?? ''}`.toLowerCase();
        if (terms.some((t) => hay.includes(t.toLowerCase()))) {
          seenMat.add(m.material_id);
          hits.push(toHit(m, 0.4));
          if (hits.length >= limit) break;
        }
      }
    }
    return hits.sort((a, b) => b.score - a.score).slice(0, limit);
  } catch {
    return [];
  }
}
