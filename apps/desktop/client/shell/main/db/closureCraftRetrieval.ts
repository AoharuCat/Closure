import { createHash } from 'node:crypto';
import { qualifyWriterEntries, searchWriterVectors, type VectorSource } from './vectorIntegration';
import type {
  RerankEvidence,
  RerankRequestIdentity,
  RerankTrace,
} from '@closure/shell-core/model/localReranker/types';
import { findEvidenceMatch } from './retrievalEvidenceAssembly';
import {
  RetrievalQuerySession,
  currentRetrievalQuerySession,
} from '@closure/storage-engine/db/retrievalQuerySession';
import {
  CRAFT_CARD_TO_DOC_TYPE_MAP,
  CRAFT_DOC_TO_CARD_CATEGORY_MAP,
  detectConservativeRatingScope,
  normalizeCraftDocType,
  type CanonicalCraftDocType,
  type CraftCardCategory,
  type CraftHit,
} from '@closure/shared-contracts';

import { getDb } from '@closure/storage-engine/db';
import {
  craftCardHasCurrentMediaEvidence,
  decodeCardCraftId,
  getCraftCard,
  reconcileCraftMediaEvidence,
} from './closureCraftCardRepository';
import {
  listBundledSkillReferenceDocs,
  type BundledSkillReferenceDoc,
} from '@closure/storage-engine/db/craftKbPaths';

import {
  buildLexicalQueryPlan,
  computeRrfScore,
  escapeSqlLikeTerm,
  mergePartialRerankedHits,
  rankLexicalCandidateRows,
  sanitizeFtsTerm,
  type RetrievalDeps,
} from './closureRetrieval';
import { rerankCandidates } from './closureRerank';
import { isProjectLocalOnly, localOnlyVectorIds } from '@closure/pi-runtime-host/model/embeddingLocalOnlyGuard';

import { getLogger } from '@closure/shell-core/logger';

/** Global craft KB hybrid retrieval (FTS5 + vec0 + RRF + dual-vector + rerank). */

type CraftRow = {
  craft_id: string;
  craft_type: string;
  source_kind: string;
  name: string;
  body_text: string;
  source_proof_json: string | null;
  content_hash?: string | null;
  /** Story 8.7: doc-level one-liner summary (curated / generated; NULL = none). */
  summary_text: string | null;
  /** Story 8.7: vector_kind of the hit row ('body' | 'identity'; NULL = vec arm did not surface this hit). */
  vector_kind: string | null;
  score: number;
  fts_rank: number | null;
  vec_distance: number | null;
};

function rowToCraftHit(r: CraftRow): CraftHit {
  return {
    craftId: r.craft_id,
    craftType: r.craft_type,
    sourceKind: r.source_kind,
    name: r.name,
    bodyText: r.body_text,
    score: r.score,
    ftsRank: r.fts_rank ?? undefined,
    vecDistance: r.vec_distance ?? undefined,
    summaryText: r.summary_text ?? undefined,
    vectorKind: r.vector_kind ?? undefined,
  };
}

function buildCraftTypeFilterCandidates(rawCraftType: string) {
  const trimmed = rawCraftType.trim();
  const normalizedDocType = normalizeCraftDocType(trimmed);
  const docTypes = new Set<string>([trimmed, normalizedDocType]);
  const cardCategories = new Set<string>([trimmed]);
  if (normalizedDocType in CRAFT_DOC_TO_CARD_CATEGORY_MAP) {
    for (const cat of CRAFT_DOC_TO_CARD_CATEGORY_MAP[normalizedDocType as CanonicalCraftDocType])
      cardCategories.add(cat);
  }
  const lower = trimmed.toLowerCase();
  if (lower in CRAFT_CARD_TO_DOC_TYPE_MAP) {
    cardCategories.add(lower);
    for (const dt of CRAFT_CARD_TO_DOC_TYPE_MAP[lower as CraftCardCategory]) docTypes.add(dt);
  }
  return { docTypes: [...docTypes], cardCategories: [...cardCategories] };
}

const SKILL_REF_STOP_SEPARATOR_RE = /[\s,，、；;：:|()（）【】[\]「」《》"'\u3000]+/;
const SKILL_REF_HAS_CONTENT_CHAR_RE = /[\p{L}\p{N}\u3400-\u9fff]/u;
const SKILL_REF_CJK_RUN_RE = /[\u3400-\u9fff]{2,}/g;
const SKILL_REF_ASCII_WORD_RE = /[a-z0-9]+(?:[/-][a-z0-9]+)*/gi;

function extractSkillRefQueryTokens(rawQuery: string): {
  exactPhrases: string[];
  tokens: string[];
  cjkChunks: string[];
} {
  const lower = rawQuery.trim().toLowerCase();
  if (!lower || !SKILL_REF_HAS_CONTENT_CHAR_RE.test(lower)) {
    return { exactPhrases: [], tokens: [], cjkChunks: [] };
  }
  const slashNorm = lower.replace(/(\d+)\s*[-–—]\s*(\d+)/g, '$1/$2');
  const hyphenNorm = lower.replace(/(\d+)\s*\/\s*(\d+)/g, '$1-$2');
  const exactPhrases = [...new Set([lower, slashNorm, hyphenNorm])];

  const tokenSet = new Set<string>();
  const rawParts = lower.split(SKILL_REF_STOP_SEPARATOR_RE).filter(Boolean);
  for (const part of rawParts) {
    if (SKILL_REF_HAS_CONTENT_CHAR_RE.test(part)) {
      tokenSet.add(part);
    }
    const partSlash = part.replace(/(\d+)[-–—](\d+)/g, '$1/$2');
    const partHyphen = part.replace(/(\d+)\/(\d+)/g, '$1-$2');
    if (partSlash !== part) tokenSet.add(partSlash);
    if (partHyphen !== part) tokenSet.add(partHyphen);

    for (const m of part.matchAll(SKILL_REF_CJK_RUN_RE)) {
      if (m[0]) tokenSet.add(m[0]);
    }
    for (const m of part.matchAll(SKILL_REF_ASCII_WORD_RE)) {
      if (m[0] && m[0].length >= 2) tokenSet.add(m[0]);
    }
  }

  const cjkChunkSet = new Set<string>();
  for (const token of tokenSet) {
    if (/^[\u3400-\u9fff]{4,}$/.test(token)) {
      const chars = Array.from(token);
      for (let i = 0; i + 2 <= chars.length; i += 2) {
        cjkChunkSet.add(chars.slice(i, i + 2).join(''));
      }
      if (chars.length % 2 === 1) {
        cjkChunkSet.add(chars.slice(chars.length - 2).join(''));
      }
    }
  }

  return {
    exactPhrases,
    tokens: [...tokenSet],
    cjkChunks: [...cjkChunkSet],
  };
}

function scoreSkillRefDoc(
  doc: BundledSkillReferenceDoc,
  plan: ReturnType<typeof extractSkillRefQueryTokens>,
): { score: number; exactTitleOrTagHit: boolean } | null {
  const titleLower = doc.title.toLowerCase();
  const tagsLower = doc.tags.map((t) => t.toLowerCase());
  const tagsJoined = tagsLower.join(' ');
  const summaryLower = doc.summary.toLowerCase();
  const bodyLower = doc.body.toLowerCase();
  const skillIdLower = doc.skillId.toLowerCase();
  const titleAndTags = `${titleLower}\n${skillIdLower}\n${tagsJoined}`;
  const fullText = `${titleAndTags}\n${summaryLower}\n${bodyLower}`;

  let score = 0;
  let exactTitleOrTagHit = false;
  let hasExactPhraseHit = false;

  for (const phrase of plan.exactPhrases) {
    if (tagsLower.includes(phrase) || titleLower.includes(phrase) || skillIdLower === phrase) {
      score += 12;
      exactTitleOrTagHit = true;
      hasExactPhraseHit = true;
    } else if (summaryLower.includes(phrase)) {
      score += 8;
      hasExactPhraseHit = true;
    } else if (bodyLower.includes(phrase)) {
      score += 5;
      hasExactPhraseHit = true;
    }
  }

  let matchedTokens = 0;
  let meaningfulTokenHits = 0;
  for (const tok of plan.tokens) {
    const inHeader = titleAndTags.includes(tok);
    const inSummary = !inHeader && summaryLower.includes(tok);
    const inBody = !inHeader && !inSummary && bodyLower.includes(tok);
    if (inHeader || inSummary || inBody) {
      matchedTokens += 1;
      if (Array.from(tok).length >= 2) meaningfulTokenHits += 1;
      score += inHeader ? 3.5 : inSummary ? 2.0 : 1.0;
    }
  }

  let chunkHits = 0;
  if (!hasExactPhraseHit && plan.cjkChunks.length >= 2) {
    for (const chunk of plan.cjkChunks) {
      if (fullText.includes(chunk)) {
        chunkHits += 1;
        score += titleAndTags.includes(chunk) ? 2.0 : 1.0;
      }
    }
  }

  const tokenCoverage = plan.tokens.length > 0 ? matchedTokens / plan.tokens.length : 0;
  const chunkCoverage = plan.cjkChunks.length > 0 ? chunkHits / plan.cjkChunks.length : 0;

  const qualifies =
    hasExactPhraseHit ||
    (plan.tokens.length >= 2 && meaningfulTokenHits >= 1 && tokenCoverage >= 0.5) ||
    (plan.tokens.length === 1 && meaningfulTokenHits === 1) ||
    (plan.cjkChunks.length >= 2 && chunkHits >= 2 && chunkCoverage >= 0.6);

  if (!qualifies || score <= 0) return null;
  return { score, exactTitleOrTagHit };
}
/**
 * Read-only supplemental retrieval over the 3 bundled overlay skills' 13 reference docs
 * (`character-naming`, `narrative-depth-architect`, `scene-storycraft-director`).
 * Returns `[]` on empty query with no tags so SQLite structured-only fallbacks remain untouched.
 */
export function searchBundledSkillReferenceDocs(
  query: string,
  opts?: {
    craftType?: string;
    tags?: readonly string[];
    eligibleCraftIds?: readonly string[];
    allowAdult?: boolean;
    limit?: number;
  },
): Array<{ hit: CraftHit; doc: BundledSkillReferenceDoc }> {
  const allowAdult = opts?.allowAdult === true;
  const trimmedQuery = query.trim();
  const normalizedTags = [
    ...new Set(
      (opts?.tags ?? []).map((t) => t.trim().replace(/^#/, '').toLowerCase()).filter(Boolean),
    ),
  ];
  if (!trimmedQuery && normalizedTags.length === 0) return [];
  const docs = listBundledSkillReferenceDocs();
  if (docs.length === 0) return [];
  const eligibleSet = opts?.eligibleCraftIds !== undefined ? new Set(opts.eligibleCraftIds) : null;
  const trimmedCraftType = opts?.craftType?.trim();
  const craftTypeCandidates =
    opts?.craftType !== undefined
      ? trimmedCraftType && trimmedCraftType.length > 0
        ? buildCraftTypeFilterCandidates(trimmedCraftType)
        : { docTypes: [''], cardCategories: [''] }
      : null;
  const craftTypeSetLower = craftTypeCandidates
    ? new Set(craftTypeCandidates.docTypes.map((d) => d.toLowerCase()))
    : null;
  const rawCraftTypeLower = trimmedCraftType?.toLowerCase() ?? '';
  const filtered = docs.filter((doc) => {
    if (eligibleSet && !eligibleSet.has(doc.craftId)) return false;
    if (
      !allowAdult &&
      (doc.tags.some((t) => /^(?:r18|nsfw|adult|adult_only|18\+|限制级|成人)$/i.test(t.trim())) ||
        detectConservativeRatingScope({ title: doc.title, text: `${doc.summary}\n${doc.body}` }) ===
          'adult_only')
    ) {
      return false;
    }
    if (craftTypeSetLower) {
      const matchesType =
        craftTypeSetLower.has(doc.craftType.toLowerCase()) ||
        (rawCraftTypeLower.length > 0 && doc.skillId.toLowerCase() === rawCraftTypeLower);
      if (!matchesType) return false;
    }
    if (normalizedTags.length > 0) {
      const docTagSet = new Set(doc.tags.map((t) => t.toLowerCase()));
      if (!normalizedTags.some((tag) => docTagSet.has(tag))) return false;
    }
    return true;
  });
  if (filtered.length === 0) return [];
  const limit = Math.max(1, opts?.limit ?? 10);
  if (!trimmedQuery) {
    return filtered.slice(0, limit).map((doc) => ({
      doc,
      hit: {
        craftId: doc.craftId,
        craftType: doc.craftType,
        sourceKind: 'bundled_skill_ref',
        name: `${doc.title}（${doc.skillId}）`,
        bodyText: doc.body,
        summaryText: doc.summary,
        score: 0,
      },
    }));
  }
  const plan = extractSkillRefQueryTokens(trimmedQuery);
  if (plan.exactPhrases.length === 0 && plan.tokens.length === 0) return [];
  const ranked = filtered
    .flatMap((doc) => {
      const scored = scoreSkillRefDoc(doc, plan);
      return scored ? [{ doc, ...scored }] : [];
    })
    .sort((a, b) => b.score - a.score || a.doc.craftId.localeCompare(b.doc.craftId))
    .slice(0, limit);
  return ranked.map((entry, idx) => ({
    doc: entry.doc,
    hit: {
      craftId: entry.doc.craftId,
      craftType: entry.doc.craftType,
      sourceKind: 'bundled_skill_ref',
      name: `${entry.doc.title}（${entry.doc.skillId}）`,
      bodyText: entry.doc.body,
      summaryText: entry.doc.summary,
      score: computeRrfScore(idx + 1, null) + (entry.exactTitleOrTagHit ? 0.005 : 0),
      ftsRank: idx + 1,
    },
  }));
}
export async function searchCraft(
  query: string,
  opts?: {
    craftType?: string;
    tags?: readonly string[];
    allowAdult?: boolean;
    k?: number;
    topN?: number;
    signal?: AbortSignal;
    querySession?: RetrievalQuerySession;
    eligibleCraftIds?: readonly string[];
    revalidate?: () => Promise<void>;
    mediaProjectDir?: string;
    onArchiveSelection?: (basis: unknown, assertCurrent: () => void) => void;
    rerankIdentity?: RerankRequestIdentity;
    rerankEvidence?: ReadonlyMap<string, RerankEvidence>;
    onRerankTrace?: (trace: RerankTrace) => void;
    projectPath?: string;
    localOnly?: boolean;
    includeMaterialChunks?: boolean;
  },
  deps?: RetrievalDeps,
): Promise<CraftHit[]> {
  const k = opts?.k ?? 10,
    limit = Math.max(k, opts?.topN ?? 20),
    session = opts?.querySession ?? currentRetrievalQuerySession() ?? new RetrievalQuerySession();
  const allowAdult = opts?.allowAdult === true;
  const rerankProjectPath = opts?.projectPath ?? deps?.projectPath ?? opts?.mediaProjectDir;
  const rerankLocalOnly =
    opts?.localOnly === true || deps?.localOnly === true || isProjectLocalOnly(rerankProjectPath);
  await opts?.revalidate?.();
  opts?.signal?.throwIfAborted();
  const db = getDb();
  if (
    db
      .prepare('SELECT 1 FROM closure_craft_card WHERE teachings_json LIKE ? LIMIT 1')
      .get('%"evidenceKind":"media"%')
  ) {
    reconcileCraftMediaEvidence(opts?.mediaProjectDir);
  }
  const tags = [
    ...new Set((opts?.tags ?? []).map((tag) => tag.trim().replace(/^#/, '')).filter(Boolean)),
  ];
  const includeMaterialChunks =
    opts?.includeMaterialChunks === true || opts?.craftType?.trim() === 'material';
  const cardGate = allowAdult
    ? `card.status='verified'`
    : `card.status='verified' AND card.rating_scope='general'`;
  const materialChunkGate = allowAdult
    ? `m.scope='global' AND m.project_id IS NULL AND m.status IN ('ready','low-confidence')`
    : `m.scope='global' AND m.project_id IS NULL AND m.status IN ('ready','low-confidence') AND m.rating_scope='general'`;
  const filters = [
    `(c.source_kind!='craft_card' OR EXISTS (SELECT 1 FROM closure_craft_card card WHERE c.craft_id='card:' || card.card_id AND ${cardGate}))`,
    includeMaterialChunks
      ? `(c.source_kind!='material_chunk' OR (json_valid(c.source_proof_json) AND EXISTS (SELECT 1 FROM closure_material m JOIN json_each(c.source_proof_json,'$.refs') ref ON json_extract(ref.value,'$.domain')='material' AND json_extract(ref.value,'$.sourceId')=m.material_id WHERE ${materialChunkGate})))`
      : `c.source_kind!='material_chunk'`,
  ];
  const parameters: unknown[] = [];
  if (!allowAdult) filters.push("c.rating_scope = 'general'");
  if (opts?.craftType !== undefined) {
    const trimmedCraftType = opts.craftType.trim();
    if (trimmedCraftType.length > 0) {
      const { docTypes, cardCategories } = buildCraftTypeFilterCandidates(trimmedCraftType);
      filters.push(
        `((c.source_kind='craft_card' AND c.craft_type IN (SELECT value FROM json_each(?))) OR (c.source_kind!='craft_card' AND c.craft_type IN (SELECT value FROM json_each(?))))`,
      );
      parameters.push(JSON.stringify(cardCategories), JSON.stringify(docTypes));
    } else {
      filters.push('c.craft_type=?');
      parameters.push(opts.craftType);
    }
  }
  if (tags.length) {
    filters.push(
      'json_valid(c.tags) AND EXISTS(SELECT 1 FROM json_each(c.tags) tag WHERE tag.value IN (SELECT value FROM json_each(?)))',
    );
    parameters.push(JSON.stringify(tags));
  }
  if (opts?.eligibleCraftIds !== undefined) {
    filters.push('c.craft_id IN (SELECT value FROM json_each(?))');
    parameters.push(JSON.stringify(opts.eligibleCraftIds));
  }
  const readRows = () =>
    (
      db
        .prepare(`SELECT c.* FROM closure_craft_entry c WHERE ${filters.join(' AND ')}`)
        .all(...parameters) as CraftRow[]
    ).filter((row) => {
      if (row.source_kind !== 'craft_card') return true;
      const id = decodeCardCraftId(row.craft_id);
      const raw = id
        ? (db.prepare('SELECT teachings_json FROM closure_craft_card WHERE card_id=?').get(id) as
            | { teachings_json: string }
            | undefined)
        : undefined;
      if (!raw?.teachings_json.includes('"evidenceKind":"media"')) return true;
      const card = id ? getCraftCard(id) : null;
      return card !== null && craftCardHasCurrentMediaEvidence(card, opts?.mediaProjectDir);
    });
  const rows = readRows(),
    snapshots = new Map(rows.map((row) => [row.craft_id, JSON.stringify(row)]));
  const ids = await qualifyWriterEntries(
    'craft',
    rows.map((row) => row.craft_id),
    opts?.signal,
  );
  await opts?.revalidate?.();
  opts?.signal?.throwIfAborted();
  const term = sanitizeFtsTerm(query);
  const lexicalPlan = buildLexicalQueryPlan([query]);
  const archiveFilters =
    (includeMaterialChunks ? filters.slice(2) : filters.slice(1)).join(' AND ') || '1=1';
  const likeClauses = lexicalPlan.shortCjkTerms.map(
    () => `(c.name LIKE ? ESCAPE '\\' OR c.body_text LIKE ? ESCAPE '\\')`,
  );
  const likeArgs = lexicalPlan.shortCjkTerms.flatMap((t) => {
    const pat = `%${escapeSqlLikeTerm(t)}%`;
    return [pat, pat];
  });
  const archiveSql = lexicalPlan.matchExpr
    ? likeClauses.length
      ? `SELECT c.* FROM closure_craft_entry c WHERE (${archiveFilters}) AND (c.rowid IN (SELECT rowid FROM closure_craft_fts WHERE closure_craft_fts MATCH ?) OR ${likeClauses.join(' OR ')}) ORDER BY c.craft_id`
      : `SELECT c.* FROM closure_craft_fts JOIN closure_craft_entry c ON c.rowid=closure_craft_fts.rowid WHERE closure_craft_fts MATCH ? AND ${archiveFilters} ORDER BY c.craft_id`
    : `SELECT c.* FROM closure_craft_entry c WHERE ${archiveFilters} ORDER BY c.craft_id`;
  const archiveArgs = lexicalPlan.matchExpr
    ? likeClauses.length
      ? [...parameters, lexicalPlan.matchExpr, ...likeArgs]
      : [lexicalPlan.matchExpr, ...parameters]
    : parameters;
  const archiveRows = opts?.onArchiveSelection
    ? (db.prepare(archiveSql).all(...archiveArgs) as CraftRow[])
    : [];
  const archiveReads = new Map<string, { id: string; proof: string; assertCurrent: () => void }>();
  if (opts?.onArchiveSelection)
    await qualifyWriterEntries(
      'craft',
      archiveRows.map((row) => row.craft_id),
      opts.signal,
      (read) => archiveReads.set(read.id, read),
    );
  const ftsPoolLimit = Math.max(limit * 3, 60);
  const ftsRaw =
    lexicalPlan.matchExpr && ids.length
      ? (db
          .prepare(`SELECT c.craft_id AS id, c.name, c.body_text AS bodyText, bm25(closure_craft_fts) AS bm25
        FROM closure_craft_fts JOIN closure_craft_entry c ON c.rowid=closure_craft_fts.rowid
        WHERE closure_craft_fts MATCH ? AND c.craft_id IN (SELECT value FROM json_each(?))
        ORDER BY bm25(closure_craft_fts), c.craft_id LIMIT ?`)
          .all(lexicalPlan.matchExpr, JSON.stringify(ids), ftsPoolLimit) as Array<{
          id: string;
          name: string;
          bodyText: string;
          bm25: number;
        }>)
      : [];
  const likeRaw =
    likeClauses.length && ids.length
      ? (db
          .prepare(`SELECT c.craft_id AS id, c.name, c.body_text AS bodyText
        FROM closure_craft_entry c
        WHERE (${likeClauses.join(' OR ')}) AND c.craft_id IN (SELECT value FROM json_each(?))
        ORDER BY c.craft_id LIMIT ?`)
          .all(...likeArgs, JSON.stringify(ids), ftsPoolLimit) as Array<{
          id: string;
          name: string;
          bodyText: string;
        }>)
      : [];
  const mergedCraftLexical = new Map<
    string,
    { id: string; name: string; bodyText: string; bm25: number }
  >();
  for (const row of ftsRaw) mergedCraftLexical.set(row.id, row);
  for (const row of likeRaw) {
    if (!mergedCraftLexical.has(row.id)) mergedCraftLexical.set(row.id, { ...row, bm25: 0 });
  }
  const lexical = rankLexicalCandidateRows(
    [...mergedCraftLexical.values()],
    lexicalPlan,
    limit,
  ).map((row) => ({ craft_id: row.id }));
  let dense: Awaited<ReturnType<typeof searchWriterVectors>> = [];
  let vectorSelection: { basis: unknown; assertCurrent: () => void } | undefined;
  let rerankStage: { basis: unknown; assertCurrent: () => void } | undefined;
  try {
    const vectorIds = await localOnlyVectorIds(rerankLocalOnly, ids, session.diagnostics.fallbacks);
    dense = await searchWriterVectors(query, 'craft', vectorIds, limit, {
      signal: opts?.signal,
      session,
      onArchiveSelection: opts?.onArchiveSelection
        ? (basis, assertCurrent) => void (vectorSelection = { basis, assertCurrent })
        : undefined,
    });
  } catch (error) {
    opts?.signal?.throwIfAborted();
    getLogger().warn({ err: String(error) }, 'craft Lance search degraded to FTS');
  }
  const currentIds = new Set(await qualifyWriterEntries('craft', ids, opts?.signal));
  const currentRows = new Map(
    readRows()
      .filter(
        (row) =>
          currentIds.has(row.craft_id) && JSON.stringify(row) === snapshots.get(row.craft_id),
      )
      .map((row) => [row.craft_id, row]),
  );
  const lexicalRanks = new Map(
    lexical
      .filter((row) => currentRows.has(row.craft_id))
      .map((row, index) => [row.craft_id, index + 1]),
  );
  const denseRanks = new Map(
    dense
      .filter((hit) => currentRows.has(hit.entryId))
      .map((hit, index) => [hit.entryId, { ...hit, rank: index + 1 }]),
  );
  const candidates = [
    ...new Set([
      ...lexicalRanks.keys(),
      ...denseRanks.keys(),
      ...(!term && !dense.length ? [...currentRows.keys()] : []),
    ]),
  ]
    .map((id) => {
      const vector = denseRanks.get(id),
        rank = lexicalRanks.get(id) ?? null;
      return rowToCraftHit({
        ...currentRows.get(id)!,
        score: computeRrfScore(rank, vector?.rank ?? null),
        fts_rank: rank,
        vec_distance: vector?.distance ?? null,
        vector_kind: vector?.vectorKind ?? null,
      });
    })
    .sort((a, b) => b.score - a.score || a.craftId.localeCompare(b.craftId))
    .slice(0, limit);
  await opts?.revalidate?.();
  opts?.signal?.throwIfAborted();
  const evidence = candidates.map((hit): RerankEvidence | undefined => {
    const supplied = opts?.rerankEvidence?.get(hit.craftId);
    if (supplied)
      return supplied.candidateId === hit.craftId && supplied.body === hit.bodyText
        ? supplied
        : undefined;
    const row = currentRows.get(hit.craftId)!;
    const match = findEvidenceMatch(hit.bodyText, query);
    const primarySpan = match
      ? { start: match.found.index, end: match.found.index + match.found[0].length }
      : { start: 0, end: hit.bodyText.length };
    if (
      row.source_kind === 'craft_card' ||
      row.source_kind === 'material_chunk' ||
      row.source_kind === 'document_parse'
    ) {
      let sourceRevision: string | undefined;
      if (row.source_proof_json) {
        try {
          const parsed = JSON.parse(row.source_proof_json) as Pick<VectorSource, 'original'>;
          if (parsed.original?.kind === 'file' && typeof parsed.original.digest === 'string') {
            sourceRevision = parsed.original.digest;
          }
        } catch {
          // Fall through to deterministic content hash below.
        }
      }
      sourceRevision ??= createHash('sha256')
        .update(
          JSON.stringify({
            sourceKind: row.source_kind,
            craftId: hit.craftId,
            bodyText: hit.bodyText,
            contentHash: row.content_hash ?? null,
          }),
        )
        .digest('hex');
      return {
        candidateId: hit.craftId,
        sourceRevision,
        textKind: 'text',
        body: hit.bodyText,
        metadata: hit.name,
        sourceStart: 0,
        primarySpan,
      };
    }
    if (!row.source_proof_json || (row.source_kind !== 'user' && row.source_kind !== 'bundled'))
      return;
    // The existing qualified writer receipt identifies parsed Markdown, not inferred OCR quality.
    const source = JSON.parse(row.source_proof_json) as Pick<VectorSource, 'original'>;
    if (source.original?.kind !== 'file') return;
    return {
      candidateId: hit.craftId,
      sourceRevision: source.original.digest,
      textKind: 'text',
      body: hit.bodyText,
      metadata: hit.name,
      sourceStart: 0,
      primarySpan,
    };
  });
  const identity = opts?.rerankIdentity ?? session.rerankIdentity;
  const validIndices = evidence.flatMap((item, idx) => (item !== undefined ? [idx] : []));
  const allQualified = validIndices.length === candidates.length;
  const hasAnyQualified = validIndices.length > 0;
  let selected: CraftHit[];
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
      taskType: 'craft-rerank',
      signal: opts?.signal,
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
        const qualified = new Set(
          await qualifyWriterEntries(
            'craft',
            candidates.map((hit) => hit.craftId),
            signal,
          ),
        );
        signal?.throwIfAborted();
        const current = new Map(readRows().map((row) => [row.craft_id, JSON.stringify(row)]));
        return candidates.every(
          (hit) =>
            qualified.has(hit.craftId) && current.get(hit.craftId) === snapshots.get(hit.craftId),
        );
      },
    });
  } else {
    const validCandidates = validIndices.map((idx) => candidates[idx]);
    const validEvidence = validIndices.map((idx) => evidence[idx]!);
    const rerankedSubset = await rerankCandidates(query, validCandidates, validCandidates.length, {
      resolveModel: deps?.resolveRerankModel,
      rerank: deps?.rerank,
      projectPath: rerankProjectPath,
      localOnly: rerankLocalOnly,
      taskType: 'craft-rerank',
      signal: opts?.signal,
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
        const qualified = new Set(
          await qualifyWriterEntries(
            'craft',
            validCandidates.map((hit) => hit.craftId),
            signal,
          ),
        );
        signal?.throwIfAborted();
        const current = new Map(readRows().map((row) => [row.craft_id, JSON.stringify(row)]));
        return validCandidates.every(
          (hit) =>
            qualified.has(hit.craftId) && current.get(hit.craftId) === snapshots.get(hit.craftId),
        );
      },
    });
    selected = mergePartialRerankedHits(candidates, rerankedSubset, (hit) => hit.craftId, k);
  }
  await opts?.revalidate?.();
  opts?.signal?.throwIfAborted();
  const finalIds = new Set(
      await qualifyWriterEntries(
        'craft',
        selected.map((hit) => hit.craftId),
        opts?.signal,
      ),
    ),
    finalRows = new Map(readRows().map((row) => [row.craft_id, JSON.stringify(row)]));
  const dbResult = selected.filter(
    (hit) => finalIds.has(hit.craftId) && finalRows.get(hit.craftId) === snapshots.get(hit.craftId),
  );
  const skillRefMatches = searchBundledSkillReferenceDocs(query, {
    craftType: opts?.craftType,
    tags,
    eligibleCraftIds: opts?.eligibleCraftIds,
    allowAdult,
    limit: k,
  });
  let result: CraftHit[];
  if (skillRefMatches.length === 0) {
    result = dbResult;
  } else {
    const mergedById = new Map<string, CraftHit>();
    for (const hit of dbResult) mergedById.set(hit.craftId, hit);
    for (const { hit } of skillRefMatches) {
      if (!mergedById.has(hit.craftId)) mergedById.set(hit.craftId, hit);
    }
    result = [...mergedById.values()]
      .sort((a, b) => b.score - a.score || a.craftId.localeCompare(b.craftId))
      .slice(0, k);
  }
  await opts?.revalidate?.();
  opts?.signal?.throwIfAborted();
  if (opts?.onArchiveSelection) {
    if (!vectorSelection || !rerankStage) return result;
    const vector = vectorSelection;
    if (archiveRows.some((row) => !archiveReads.has(row.craft_id))) return result;
    // Dense candidate membership is replayed too, including non-delivered ranks.
    const selectionIds = [
      ...new Set([
        ...archiveRows.map((row) => row.craft_id),
        ...dense.map((hit) => hit.entryId),
        ...candidates.map((hit) => hit.craftId),
      ]),
    ];
    await qualifyWriterEntries('craft', selectionIds, opts.signal, (read) =>
      archiveReads.set(read.id, read),
    );
    if (selectionIds.some((id) => !archiveReads.has(id) || !snapshots.has(id))) return result;
    const selectedRows = selectionIds.map(
      (id) => currentRows.get(id) ?? rows.find((row) => row.craft_id === id),
    );
    const skillRefSnapshot = skillRefMatches.map(({ doc }) => ({
      craftId: doc.craftId,
      digest: doc.digest,
    }));
    const assertCurrent = () => {
      opts.signal?.throwIfAborted();
      if (
        (vector.basis as { requiresEligibleInventory?: boolean }).requiresEligibleInventory &&
        JSON.stringify(readRows()) !== JSON.stringify(rows)
      )
        throw new Error('archive-vector-eligibility-changed');
      if (
        JSON.stringify(db.prepare(archiveSql).all(...archiveArgs)) !== JSON.stringify(archiveRows)
      )
        throw new Error('archive-craft-selection-changed');
      vector.assertCurrent();
      rerankStage!.assertCurrent();
      for (const read of archiveReads.values()) read.assertCurrent();
      for (const row of selectedRows)
        if (
          !row ||
          JSON.stringify(
            db.prepare('SELECT * FROM closure_craft_entry WHERE craft_id=?').get(row.craft_id),
          ) !== snapshots.get(row.craft_id)
        )
          throw new Error('archive-craft-candidate-changed');
      if (skillRefSnapshot.length > 0) {
        const currentById = new Map(
          listBundledSkillReferenceDocs().map((d) => [d.craftId, d.digest]),
        );
        for (const snap of skillRefSnapshot) {
          if (currentById.get(snap.craftId) !== snap.digest)
            throw new Error('archive-skill-ref-changed');
        }
      }
    };
    assertCurrent();
    opts.onArchiveSelection(
      {
        recipe: 'craft-hybrid-selection:v1',
        query,
        filters: { craftType: opts.craftType, tags, allowAdult, includeMaterialChunks, k, limit },
        vector: vector.basis,
        rerank: rerankStage.basis,
        lexical: archiveRows,
        qualified: [...archiveReads.values()].map(({ id, proof }) => ({ id, proof })),
        dense,
        candidates,
        skillRefs: skillRefSnapshot,
        selected: result,
      },
      assertCurrent,
    );
  }
  return result;
}
