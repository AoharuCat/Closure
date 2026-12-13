import type Database from 'better-sqlite3';
import {
  HINDSIGHT_MENTAL_MODEL_KEYS,
  HINDSIGHT_SOURCE_PRIORITY,
  type HindsightDirective,
  type HindsightDomain,
  type HindsightMemoryUnit,
  type HindsightMentalModel,
  type HindsightMentalModelKey,
  type HindsightRatingScope,
  type HindsightScope,
} from '@closure/shared-contracts';
import {
  cosineSimilarity,
  decodeMemoryVector,
  encodeHindsightFloat32Blob,
  isHindsightVecLoaded,
  rowToDirective,
  rowToMemoryUnit,
  rowToMentalModel,
  safeParseStringArray,
  type HsDirectiveRow,
  type HsMemoryUnitRow,
  type HsMentalModelRow,
} from './store';

export interface BankRecallContext {
  readonly db: Database.Database;
  readonly origin: 'project' | 'global';
  readonly allowedRatingScopes: readonly HindsightRatingScope[];
  readonly domains?: readonly HindsightDomain[];
  readonly scopes?: readonly HindsightScope[];
  readonly chapterId: string | null;
  readonly presentEntityIds: readonly string[];
  readonly query: string;
  readonly queryVector: Float32Array | null;
}

function escapeLikePattern(term: string): string {
  return term.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

function sanitizeFtsPhrase(raw: string): string | null {
  const cleaned = raw
    .replace(/["*:^()[\]{}]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.length > 0 ? cleaned : null;
}

function extractQueryTerms(query: string): string[] {
  const cleaned = sanitizeFtsPhrase(query);
  if (!cleaned) return [];
  const rawTokens = cleaned.split(/\s+/).filter(Boolean);
  const terms = new Set<string>();
  if (cleaned.length <= 48) terms.add(cleaned);
  for (const tok of rawTokens) {
    if (tok.length >= 1) terms.add(tok);
  }
  return [...terms].slice(0, 8);
}

export function matchesScopeAndDomainFilters(
  row: {
    domain: HindsightDomain;
    scope: HindsightScope;
    chapter_id: string | null;
    rating_scope: HindsightRatingScope;
  },
  ctx: BankRecallContext,
): boolean {
  if (!ctx.allowedRatingScopes.includes(row.rating_scope)) return false;
  if (ctx.domains && ctx.domains.length > 0 && !ctx.domains.includes(row.domain)) return false;
  if (ctx.scopes && ctx.scopes.length > 0 && !ctx.scopes.includes(row.scope)) return false;
  if (row.scope === 'chapter') {
    if (!ctx.chapterId || row.chapter_id !== ctx.chapterId) return false;
  }
  return true;
}

export function computeScopeAndRecencyWeight(
  unit: HindsightMemoryUnit,
  ctx: BankRecallContext,
  nowMs: number,
): number {
  let scopeFactor = 1.0;
  if (unit.scope === 'chapter' && ctx.chapterId && unit.chapterId === ctx.chapterId) {
    scopeFactor = 1.25;
  } else if (unit.scope === 'global' || ctx.origin === 'global') {
    scopeFactor = 0.85;
  }

  const basePriority = HINDSIGHT_SOURCE_PRIORITY[unit.source] ?? 50;
  const sourceFactor = 0.8 + (basePriority / 100) * 0.45;
  const proofBoost = unit.proofCount >= 2 ? Math.min(0.25, Math.log2(unit.proofCount) * 0.12) : 0;
  const lockBoost = unit.locked ? 0.15 : 0;

  const ageDays = Math.max(0, (nowMs - unit.updatedAtMs) / 86_400_000);
  const recencyFactor = 0.75 + 0.25 * Math.exp(-ageDays / 60);

  return scopeFactor * (sourceFactor + proofBoost + lockBoost) * recencyFactor;
}

export function loadActiveDirectives(ctx: BankRecallContext): HindsightDirective[] {
  const scopesJson = JSON.stringify(ctx.allowedRatingScopes);
  const rows = ctx.db
    .prepare(
      `SELECT * FROM hs_directives
       WHERE status = 'active'
         AND rating_scope IN (SELECT value FROM json_each(?))
       ORDER BY locked DESC, priority DESC, updated_at_ms DESC
       LIMIT 100`,
    )
    .all(scopesJson) as HsDirectiveRow[];

  return rows.filter((row) => matchesScopeAndDomainFilters(row, ctx)).map(rowToDirective);
}

export function loadStandingMentalModels(ctx: BankRecallContext): HindsightMentalModel[] {
  const scopesJson = JSON.stringify(ctx.allowedRatingScopes);
  const rows = ctx.db
    .prepare(
      `SELECT * FROM hs_mental_models
       WHERE rating_scope IN (SELECT value FROM json_each(?))
         AND LENGTH(TRIM(markdown)) > 0`,
    )
    .all(scopesJson) as HsMentalModelRow[];

  const orderIdx = new Map<HindsightMentalModelKey, number>(
    HINDSIGHT_MENTAL_MODEL_KEYS.map((k, idx) => [k, idx]),
  );

  return rows.map(rowToMentalModel).sort((a, b) => {
    const idxDiff = (orderIdx.get(a.modelKey) ?? 99) - (orderIdx.get(b.modelKey) ?? 99);
    if (idxDiff !== 0) return idxDiff;
    return a.ratingScope.localeCompare(b.ratingScope);
  });
}

export function runVectorArm(
  ctx: BankRecallContext,
  limit: number,
): {
  hits: Array<{ unit: HindsightMemoryUnit; score: number }>;
  backend: 'sqlite-vec' | 'js-cosine-fallback' | 'disabled';
} {
  if (!ctx.queryVector || ctx.queryVector.length === 0) {
    return { hits: [], backend: 'disabled' };
  }
  const scopesJson = JSON.stringify(ctx.allowedRatingScopes);
  const queryDim = ctx.queryVector.length;
  const queryBlob = encodeHindsightFloat32Blob(ctx.queryVector);

  if (isHindsightVecLoaded(ctx.db)) {
    try {
      const sqlRows = ctx.db
        .prepare(
          `SELECT u.*, vec_distance_cosine(v.embedding_blob, ?) AS vec_dist
           FROM hs_memory_vectors v
           JOIN hs_memory_units u ON u.unit_id = v.unit_id
           WHERE u.status = 'active'
             AND u.rating_scope IN (SELECT value FROM json_each(?))
             AND v.embedding_dim = ?
           ORDER BY vec_dist ASC
           LIMIT ?`,
        )
        .all(queryBlob, scopesJson, queryDim, Math.max(limit * 3, 30)) as Array<
        HsMemoryUnitRow & { vec_dist: number | null }
      >;

      const hits: Array<{ unit: HindsightMemoryUnit; score: number }> = [];
      for (const row of sqlRows) {
        if (!matchesScopeAndDomainFilters(row, ctx)) continue;
        if (typeof row.vec_dist !== 'number' || !Number.isFinite(row.vec_dist)) continue;
        const sim = 1 - row.vec_dist;
        if (sim > 0.05) {
          hits.push({ unit: rowToMemoryUnit(row), score: sim });
        }
        if (hits.length >= limit) break;
      }
      return { hits, backend: 'sqlite-vec' };
    } catch {
      // Fall through gracefully to JS cosine similarity
    }
  }

  const vecRows = ctx.db
    .prepare(
      `SELECT u.*, v.embedding_blob, v.embedding_dim
       FROM hs_memory_vectors v
       JOIN hs_memory_units u ON u.unit_id = v.unit_id
       WHERE u.status = 'active'
         AND u.rating_scope IN (SELECT value FROM json_each(?))
         AND v.embedding_dim = ?
       LIMIT 500`,
    )
    .all(scopesJson, queryDim) as Array<
    HsMemoryUnitRow & { embedding_blob: Buffer; embedding_dim: number }
  >;

  const scored: Array<{ unit: HindsightMemoryUnit; score: number }> = [];
  for (const row of vecRows) {
    if (!matchesScopeAndDomainFilters(row, ctx)) continue;
    const vec = decodeMemoryVector(row.embedding_blob, Number(row.embedding_dim));
    if (!vec || vec.length !== queryDim) continue;
    const sim = cosineSimilarity(ctx.queryVector, vec);
    if (sim > 0.05) {
      scored.push({ unit: rowToMemoryUnit(row), score: sim });
    }
  }
  scored.sort((a, b) => b.score - a.score);
  return { hits: scored.slice(0, limit), backend: 'js-cosine-fallback' };
}

export function runFtsAndShortExactArm(
  ctx: BankRecallContext,
  limit: number,
): Array<{ unit: HindsightMemoryUnit; score: number }> {
  const terms = extractQueryTerms(ctx.query);
  if (terms.length === 0) return [];

  const scopesJson = JSON.stringify(ctx.allowedRatingScopes);
  const bestByUnit = new Map<string, { unit: HindsightMemoryUnit; score: number }>();

  const recordHit = (row: HsMemoryUnitRow, score: number) => {
    if (!matchesScopeAndDomainFilters(row, ctx)) return;
    const prev = bestByUnit.get(row.unit_id);
    if (!prev) {
      bestByUnit.set(row.unit_id, { unit: rowToMemoryUnit(row), score });
    } else {
      prev.score = Math.max(prev.score, score) + Math.min(prev.score, score) * 0.25;
    }
  };

  for (const term of terms) {
    if (term.length >= 3) {
      const quoted = `"${term.replace(/"/g, '')}"`;
      try {
        const ftsRows = ctx.db
          .prepare(
            `SELECT u.*, bm25(hs_memory_units_fts) AS rank_score
             FROM hs_memory_units_fts
             JOIN hs_memory_units u ON u.rowid = hs_memory_units_fts.rowid
             WHERE hs_memory_units_fts MATCH ?
               AND u.status = 'active'
               AND u.rating_scope IN (SELECT value FROM json_each(?))
             ORDER BY rank_score ASC
             LIMIT ?`,
          )
          .all(quoted, scopesJson, limit * 2) as Array<HsMemoryUnitRow & { rank_score: number }>;

        for (let i = 0; i < ftsRows.length; i++) {
          const row = ftsRows[i]!;
          const score = 1 / (1 + i * 0.25) + (term === ctx.query.trim() ? 0.35 : 0);
          recordHit(row, score);
        }
      } catch {
        // Fallback to LIKE below if FTS5 syntax fails
      }
    }

    if (term.length < 3 || bestByUnit.size < limit) {
      const likeArg = `%${escapeLikePattern(term)}%`;
      const exactRows = ctx.db
        .prepare(
          `SELECT * FROM hs_memory_units
           WHERE status = 'active'
             AND rating_scope IN (SELECT value FROM json_each(?))
             AND (
               content LIKE ? ESCAPE '\\'
               OR COALESCE(positive_replacement, '') LIKE ? ESCAPE '\\'
               OR canonical_key LIKE ? ESCAPE '\\'
               OR entity_refs_json LIKE ? ESCAPE '\\'
             )
           ORDER BY updated_at_ms DESC
           LIMIT ?`,
        )
        .all(scopesJson, likeArg, likeArg, likeArg, likeArg, limit * 2) as HsMemoryUnitRow[];

      for (const row of exactRows) {
        const exactBonus = term.length < 3 ? 0.95 : 0.7;
        recordHit(row, exactBonus);
      }
    }
  }

  return [...bestByUnit.values()].sort((a, b) => b.score - a.score).slice(0, limit);
}

export function runGraphDiffusionArm(
  ctx: BankRecallContext,
  extraSeedUnitIds: readonly string[],
  limit: number,
): Array<{ unit: HindsightMemoryUnit; score: number }> {
  const scopesJson = JSON.stringify(ctx.allowedRatingScopes);
  const seedScores = new Map<string, number>();
  const unitCache = new Map<string, HsMemoryUnitRow>();

  const loadUnitsByIds = (ids: readonly string[]): HsMemoryUnitRow[] => {
    const missing = ids.filter((id) => !unitCache.has(id));
    if (missing.length > 0) {
      const rows = ctx.db
        .prepare(
          `SELECT * FROM hs_memory_units
           WHERE unit_id IN (SELECT value FROM json_each(?))
             AND status = 'active'
             AND rating_scope IN (SELECT value FROM json_each(?))`,
        )
        .all(JSON.stringify(missing), scopesJson) as HsMemoryUnitRow[];
      for (const r of rows) {
        unitCache.set(r.unit_id, r);
      }
    }
    return ids.map((id) => unitCache.get(id)).filter((r): r is HsMemoryUnitRow => Boolean(r));
  };

  if (ctx.presentEntityIds.length > 0) {
    const activeRows = ctx.db
      .prepare(
        `SELECT * FROM hs_memory_units
         WHERE status = 'active'
           AND rating_scope IN (SELECT value FROM json_each(?))
           AND entity_refs_json != '[]'
         ORDER BY updated_at_ms DESC
         LIMIT 250`,
      )
      .all(scopesJson) as HsMemoryUnitRow[];

    const entitySet = new Set(ctx.presentEntityIds.map((e) => e.trim().toLowerCase()));
    for (const row of activeRows) {
      if (!matchesScopeAndDomainFilters(row, ctx)) continue;
      const refs = safeParseStringArray(row.entity_refs_json);
      let matches = 0;
      for (const ref of refs) {
        if (entitySet.has(ref.toLowerCase())) matches += 1;
      }
      if (matches > 0) {
        unitCache.set(row.unit_id, row);
        seedScores.set(
          row.unit_id,
          Math.max(seedScores.get(row.unit_id) ?? 0, 1.0 + matches * 0.25),
        );
      }
    }
  }

  for (const id of extraSeedUnitIds.slice(0, 5)) {
    if (!seedScores.has(id)) {
      seedScores.set(id, 0.55);
    }
  }

  if (seedScores.size === 0) return [];

  const hop1Scores = new Map<string, number>();
  const hop2Scores = new Map<string, number>();

  const queryNeighbors = (sourceIds: readonly string[]) => {
    if (sourceIds.length === 0) return [];
    return ctx.db
      .prepare(
        `SELECT from_unit_id, to_unit_id, link_type, weight
         FROM hs_memory_links
         WHERE (
           from_unit_id IN (SELECT value FROM json_each(?))
           OR to_unit_id IN (SELECT value FROM json_each(?))
         )
         AND link_type IN ('entity', 'causal', 'semantic', 'temporal')
         LIMIT 200`,
      )
      .all(JSON.stringify(sourceIds), JSON.stringify(sourceIds)) as Array<{
      from_unit_id: string;
      to_unit_id: string;
      link_type: string;
      weight: number;
    }>;
  };

  const linkTypeBoost = (linkType: string): number => {
    switch (linkType) {
      case 'entity':
        return 1.0;
      case 'causal':
        return 0.9;
      case 'semantic':
        return 0.75;
      case 'temporal':
        return 0.5;
      default:
        return 0.4;
    }
  };

  const seedIdList = [...seedScores.keys()];
  const hop1Edges = queryNeighbors(seedIdList);
  const degreeMap = new Map<string, number>();
  for (const e of hop1Edges) {
    degreeMap.set(e.from_unit_id, (degreeMap.get(e.from_unit_id) ?? 0) + 1);
    degreeMap.set(e.to_unit_id, (degreeMap.get(e.to_unit_id) ?? 0) + 1);
  }

  for (const edge of hop1Edges) {
    const fromScore = seedScores.get(edge.from_unit_id);
    const toScore = seedScores.get(edge.to_unit_id);
    if (fromScore !== undefined && !seedScores.has(edge.to_unit_id)) {
      const damping = 1 / Math.sqrt(Math.max(1, degreeMap.get(edge.to_unit_id) ?? 1));
      const gain = fromScore * edge.weight * linkTypeBoost(edge.link_type) * 0.65 * damping;
      hop1Scores.set(edge.to_unit_id, (hop1Scores.get(edge.to_unit_id) ?? 0) + gain);
    }
    if (toScore !== undefined && !seedScores.has(edge.from_unit_id)) {
      const damping = 1 / Math.sqrt(Math.max(1, degreeMap.get(edge.from_unit_id) ?? 1));
      const gain = toScore * edge.weight * linkTypeBoost(edge.link_type) * 0.65 * damping;
      hop1Scores.set(edge.from_unit_id, (hop1Scores.get(edge.from_unit_id) ?? 0) + gain);
    }
  }

  const topHop1 = [...hop1Scores.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10);
  if (topHop1.length > 0) {
    const hop1IdSet = new Set(topHop1.map(([id]) => id));
    const hop2Edges = queryNeighbors([...hop1IdSet]);
    for (const edge of hop2Edges) {
      const sFrom = hop1Scores.get(edge.from_unit_id);
      const sTo = hop1Scores.get(edge.to_unit_id);
      if (
        sFrom !== undefined &&
        !seedScores.has(edge.to_unit_id) &&
        !hop1IdSet.has(edge.to_unit_id)
      ) {
        const gain = sFrom * edge.weight * linkTypeBoost(edge.link_type) * 0.35;
        hop2Scores.set(edge.to_unit_id, (hop2Scores.get(edge.to_unit_id) ?? 0) + gain);
      }
      if (
        sTo !== undefined &&
        !seedScores.has(edge.from_unit_id) &&
        !hop1IdSet.has(edge.from_unit_id)
      ) {
        const gain = sTo * edge.weight * linkTypeBoost(edge.link_type) * 0.35;
        hop2Scores.set(edge.from_unit_id, (hop2Scores.get(edge.from_unit_id) ?? 0) + gain);
      }
    }
  }

  const combined = new Map<string, number>();
  for (const [id, sc] of seedScores.entries()) {
    if (unitCache.has(id)) {
      combined.set(id, sc);
    }
  }
  for (const [id, sc] of hop1Scores.entries()) {
    combined.set(id, (combined.get(id) ?? 0) + sc);
  }
  for (const [id, sc] of hop2Scores.entries()) {
    combined.set(id, (combined.get(id) ?? 0) + sc);
  }

  const allRows = loadUnitsByIds([...combined.keys()]);
  const results: Array<{ unit: HindsightMemoryUnit; score: number }> = [];
  for (const row of allRows) {
    if (!matchesScopeAndDomainFilters(row, ctx)) continue;
    const score = combined.get(row.unit_id) ?? 0;
    if (score > 0) {
      results.push({ unit: rowToMemoryUnit(row), score });
    }
  }
  results.sort((a, b) => b.score - a.score);
  return results.slice(0, limit);
}

export function scanFallbackRecentUnits(
  ctx: BankRecallContext,
  limit: number,
): HindsightMemoryUnit[] {
  const scopesJson = JSON.stringify(ctx.allowedRatingScopes);
  const rows = ctx.db
    .prepare(
      `SELECT * FROM hs_memory_units
       WHERE status = 'active'
         AND rating_scope IN (SELECT value FROM json_each(?))
       ORDER BY locked DESC, proof_count DESC, updated_at_ms DESC
       LIMIT ?`,
    )
    .all(scopesJson, limit * 2) as HsMemoryUnitRow[];
  return rows
    .filter((r) => matchesScopeAndDomainFilters(r, ctx))
    .slice(0, limit)
    .map(rowToMemoryUnit);
}
