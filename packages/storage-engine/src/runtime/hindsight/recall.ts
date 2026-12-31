import { fuseRrfRankings, type RrfArmInput } from '@closure/native-core';
import {
  hindsightRecallInputSchema,
  type CompiledAuthorOpinionsBlock,
  type HindsightDirective,
  type HindsightMemoryUnit,
  type HindsightMentalModel,
  type HindsightMentalModelKey,
  type HindsightRecallDiagnostics,
  type HindsightRecallInput,
  type HindsightRecallResult,
  type HindsightRecalledUnit,
} from '@closure/shared-contracts';
import { isShowcaseSandboxTarget } from '@closure/shell-core/core/showcaseExecutionPolicy';
import { HARD_MENTAL_MODEL_MAX_TOKENS } from './reflect';
import {
  computeScopeAndRecencyWeight,
  loadActiveDirectives,
  loadStandingMentalModels,
  runFtsAndShortExactArm,
  runGraphDiffusionArm,
  runVectorArm,
  scanFallbackRecentUnits,
  type BankRecallContext,
} from './recallArms';
import {
  acquireGlobalHindsightDbForRead,
  acquireProjectHindsightDbForRead,
  dedupeTrimmedStrings,
  estimateTokenCount,
  type HindsightStoreOptions,
} from './store';

export const HINDSIGHT_RRF_K = 60;
export const DEFAULT_COMPILED_OPINIONS_MAX_CHARS = 3200;

export interface HindsightRecallOptions extends HindsightStoreOptions {
  /** Optional local/remote embedding callback when caller provides text query without precomputed vector. */
  readonly embedQuery?: (query: string) => Promise<readonly number[] | Float32Array | null>;
  /** Optional local GTE / remote reranker callback (scores aligned to `docs` order). */
  readonly rerank?: (query: string, docs: string[]) => Promise<number[]>;
}

interface CandidateAccumulator {
  readonly key: string;
  readonly origin: 'project' | 'global';
  readonly unit: HindsightMemoryUnit;
  readonly channels: Set<'vector' | 'fts' | 'graph' | 'scope_recency' | 'rerank'>;
  vectorRank?: number;
  vectorScore?: number;
  ftsRank?: number;
  ftsScore?: number;
  graphRank?: number;
  graphScore?: number;
  scopeRecencyScore: number;
  rrfScore: number;
  rerankScore?: number;
}

/**
 * Full Two-Tier Hybrid Recall Engine:
 * - Tier A: O(1) active high-priority Directives + compiled Mental Models
 * - Tier B: 4-way hybrid recall (Vector [sqlite-vec / JS cosine] + Trigram FTS5/Exact +
 *           Entity/Causal/Evolution 1-2 hop Graph Diffusion + Scope/Recency Decay) -> RRF (k=60)
 *           -> Optional Closure local GTE Reranker callback.
 *
 * Strictly pure read (zero lazy DB creation), Fail-Closed on `00000` sandbox, and
 * enforces `effectiveAllowAdult` dual-track isolation across project & global banks.
 */
export async function recallHindsightMemories(
  projectPath: string,
  rawInput: HindsightRecallInput,
  options: HindsightRecallOptions = {},
): Promise<HindsightRecallResult> {
  const input = hindsightRecallInputSchema.parse(rawInput);

  if (!projectPath || !projectPath.trim() || isShowcaseSandboxTarget(projectPath)) {
    return {
      directives: [],
      mentalModels: [],
      recalledUnits: [],
      diagnostics: {
        sandboxShortCircuited: true,
        vectorBackend: 'disabled',
        vectorHits: 0,
        ftsHits: 0,
        graphHits: 0,
        rerankApplied: false,
        projectUnitsScanned: 0,
        globalUnitsScanned: 0,
      },
    };
  }

  const topK = input.topK ?? 12;
  const query = input.query?.trim() ?? '';
  const chapterId = input.chapterId?.trim() || null;
  const presentEntityIds = dedupeTrimmedStrings(input.presentEntityIds);
  const includeGlobal = input.includeGlobal !== false;
  const includeMentalModels = input.includeMentalModels !== false;
  const includeDirectives = input.includeDirectives !== false;

  let queryVector: Float32Array | null = null;
  if (input.queryEmbedding && input.queryEmbedding.length > 0) {
    queryVector = Float32Array.from(input.queryEmbedding);
  } else if (query && options.embedQuery) {
    try {
      const embedded = await options.embedQuery(query);
      if (embedded && embedded.length > 0) {
        queryVector = embedded instanceof Float32Array ? embedded : Float32Array.from(embedded);
      }
    } catch {
      queryVector = null;
    }
  }

  const projectHandle = acquireProjectHindsightDbForRead(projectPath, {
    busyTimeoutMs: options.busyTimeoutMs,
  });
  const globalHandle = includeGlobal
    ? acquireGlobalHindsightDbForRead(options.globalDbPath, {
        busyTimeoutMs: options.busyTimeoutMs,
      })
    : null;

  try {
    const banks: BankRecallContext[] = [];
    if (projectHandle) {
      banks.push({
        db: projectHandle.db,
        origin: 'project',
        allowedRatingScopes: input.effectiveAllowAdult ? ['general', 'adult_only'] : ['general'],
        domains: input.domains,
        scopes: input.scopes,
        chapterId,
        presentEntityIds,
        query,
        queryVector,
      });
    }
    if (globalHandle) {
      // Cross-book global bank is ALWAYS strictly limited to 'general' rating scope!
      banks.push({
        db: globalHandle.db,
        origin: 'global',
        allowedRatingScopes: ['general'],
        domains: input.domains,
        scopes: input.scopes,
        chapterId: null,
        presentEntityIds,
        query,
        queryVector,
      });
    }

    const directivesByCanonical = new Map<string, HindsightDirective>();
    const mentalModels: HindsightMentalModel[] = [];
    const accumulators = new Map<string, CandidateAccumulator>();
    const nowMs = Date.now();

    let vectorBackend: HindsightRecallDiagnostics['vectorBackend'] = 'disabled';
    let vectorHitsTotal = 0;
    let ftsHitsTotal = 0;
    let graphHitsTotal = 0;
    let projectUnitsScanned = 0;
    let globalUnitsScanned = 0;

    const getOrCreateAcc = (
      unit: HindsightMemoryUnit,
      ctx: BankRecallContext,
    ): CandidateAccumulator => {
      const key = `${ctx.origin}::${unit.unitId}`;
      let acc = accumulators.get(key);
      if (!acc) {
        acc = {
          key,
          origin: ctx.origin,
          unit,
          channels: new Set(),
          scopeRecencyScore: computeScopeAndRecencyWeight(unit, ctx, nowMs),
          rrfScore: 0,
        };
        accumulators.set(key, acc);
      }
      return acc;
    };

    for (const ctx of banks) {
      const scopesJson = JSON.stringify(ctx.allowedRatingScopes);
      const countRow = ctx.db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM hs_memory_units
           WHERE status = 'active' AND rating_scope IN (SELECT value FROM json_each(?))`,
        )
        .get(scopesJson) as { cnt: number };
      if (ctx.origin === 'project') projectUnitsScanned += Number(countRow?.cnt ?? 0);
      else globalUnitsScanned += Number(countRow?.cnt ?? 0);

      if (includeDirectives) {
        for (const dir of loadActiveDirectives(ctx)) {
          const dedupeKey = `${dir.domain}::${dir.canonicalKey}::${dir.ratingScope}`;
          if (!directivesByCanonical.has(dedupeKey)) {
            directivesByCanonical.set(dedupeKey, dir);
          }
        }
      }

      if (includeMentalModels) {
        const models = loadStandingMentalModels(ctx);
        for (const m of models) {
          const existingIdx = mentalModels.findIndex(
            (x) => x.modelKey === m.modelKey && x.ratingScope === m.ratingScope,
          );
          if (existingIdx === -1) {
            mentalModels.push(m);
          } else if (ctx.origin === 'global' && m.markdown.trim()) {
            const existing = mentalModels[existingIdx]!;
            const existingUnitSet = new Set(existing.basedOnUnitIds);
            const hasNewGlobalUnit =
              m.basedOnUnitIds.length === 0 ||
              m.basedOnUnitIds.some((id) => !existingUnitSet.has(id));
            if (hasNewGlobalUnit) {
              const existingLines = existing.markdown
                .split('\n')
                .map((line) => line.trimEnd())
                .filter((line) => line.length > 0);
              const seenLines = new Set(existingLines.map((line) => line.trim()));
              const mergedLines = [...existingLines];
              let usedTokens = estimateTokenCount(mergedLines.join('\n'));

              for (const rawLine of m.markdown.split('\n')) {
                const line = rawLine.trimEnd();
                if (!line.startsWith('- ')) continue;
                const norm = line.trim();
                if (seenLines.has(norm)) continue;
                const lineTokens = estimateTokenCount(line) + 1;
                if (usedTokens + lineTokens > HARD_MENTAL_MODEL_MAX_TOKENS) break;
                seenLines.add(norm);
                mergedLines.push(line);
                usedTokens += lineTokens;
              }

              const mergedMarkdown = mergedLines.join('\n').trim();
              mentalModels[existingIdx] = {
                ...existing,
                markdown: mergedMarkdown,
                basedOnUnitIds: dedupeTrimmedStrings([
                  ...existing.basedOnUnitIds,
                  ...m.basedOnUnitIds,
                ]),
                tokenEstimate: estimateTokenCount(mergedMarkdown),
              };
            }
          }
        }
      }

      const vecRes = runVectorArm(ctx, topK * 2);
      if (vecRes.backend === 'sqlite-vec') {
        vectorBackend = 'sqlite-vec';
      } else if (vecRes.backend === 'js-cosine-fallback' && vectorBackend === 'disabled') {
        vectorBackend = 'js-cosine-fallback';
      }
      vectorHitsTotal += vecRes.hits.length;
      vecRes.hits.forEach((hit, rank) => {
        const acc = getOrCreateAcc(hit.unit, ctx);
        acc.channels.add('vector');
        acc.vectorRank = rank;
        acc.vectorScore = hit.score;
      });

      const ftsHits = runFtsAndShortExactArm(ctx, topK * 2);
      ftsHitsTotal += ftsHits.length;
      ftsHits.forEach((hit, rank) => {
        const acc = getOrCreateAcc(hit.unit, ctx);
        acc.channels.add('fts');
        acc.ftsRank = rank;
        acc.ftsScore = hit.score;
      });

      const extraSeeds = dedupeTrimmedStrings([
        ...vecRes.hits.slice(0, 3).map((h) => h.unit.unitId),
        ...ftsHits.slice(0, 3).map((h) => h.unit.unitId),
      ]);
      const graphHits = runGraphDiffusionArm(ctx, extraSeeds, topK * 2);
      graphHitsTotal += graphHits.length;
      graphHits.forEach((hit, rank) => {
        const acc = getOrCreateAcc(hit.unit, ctx);
        acc.channels.add('graph');
        acc.graphRank = rank;
        acc.graphScore = hit.score;
      });

      if (!query && presentEntityIds.length === 0 && vecRes.hits.length === 0) {
        const recent = scanFallbackRecentUnits(ctx, topK);
        recent.forEach((unit) => {
          const acc = getOrCreateAcc(unit, ctx);
          acc.channels.add('scope_recency');
        });
      }
    }

    const candidates = [...accumulators.values()];
    const vecKeys = candidates
      .filter((acc) => acc.vectorRank !== undefined)
      .sort((a, b) => a.vectorRank! - b.vectorRank!)
      .map((acc) => acc.unit.unitId);
    const ftsKeys = candidates
      .filter((acc) => acc.ftsRank !== undefined)
      .sort((a, b) => a.ftsRank! - b.ftsRank!)
      .map((acc) => acc.unit.unitId);
    const graphKeys = candidates
      .filter((acc) => acc.graphRank !== undefined)
      .sort((a, b) => a.graphRank! - b.graphRank!)
      .map((acc) => acc.unit.unitId);
    const arms: RrfArmInput[] = [];
    if (vecKeys.length > 0) arms.push({ weight: 1.15, keys: vecKeys });
    if (ftsKeys.length > 0) arms.push({ weight: 1.1, keys: ftsKeys });
    if (graphKeys.length > 0) arms.push({ weight: 1.05, keys: graphKeys });
    const multipliers = candidates.map((acc) => ({
      key: acc.unit.unitId,
      multiplier: acc.scopeRecencyScore,
    }));
    const rrfScoreByKey = new Map(
      fuseRrfRankings(arms, HINDSIGHT_RRF_K, multipliers).map((e) => [e.key, e.score]),
    );
    for (const acc of candidates) {
      acc.channels.add('scope_recency');
      acc.rrfScore =
        rrfScoreByKey.get(acc.unit.unitId) ??
        (0.25 / (HINDSIGHT_RRF_K + 1)) * acc.scopeRecencyScore;
    }

    const dedupedByUnitId = new Map<string, CandidateAccumulator>();
    candidates.sort((a, b) => b.rrfScore - a.rrfScore);
    for (const acc of candidates) {
      if (!dedupedByUnitId.has(acc.unit.unitId)) {
        dedupedByUnitId.set(acc.unit.unitId, acc);
      }
    }

    let ranked = [...dedupedByUnitId.values()].slice(0, Math.max(topK * 2, 20));
    let rerankApplied = false;

    if (options.rerank && query && ranked.length >= 2) {
      try {
        const docs = ranked.map((c) => {
          const entityHeader =
            c.unit.entityRefs.length > 0 ? `[${c.unit.entityRefs.join(',')}] ` : '';
          const rep = c.unit.positiveReplacement ? ` => ${c.unit.positiveReplacement}` : '';
          return `${entityHeader}${c.unit.content}${rep}`;
        });
        const scores = await options.rerank(query, docs);
        if (
          Array.isArray(scores) &&
          scores.length === ranked.length &&
          scores.every((s) => typeof s === 'number' && Number.isFinite(s))
        ) {
          ranked = ranked
            .map((item, idx) => {
              item.rerankScore = scores[idx]!;
              item.channels.add('rerank');
              return item;
            })
            .sort((a, b) => (b.rerankScore ?? 0) - (a.rerankScore ?? 0) || b.rrfScore - a.rrfScore);
          rerankApplied = true;
        }
      } catch {
        rerankApplied = false;
      }
    }

    const recalledUnits: HindsightRecalledUnit[] = ranked.slice(0, topK).map((c) => ({
      unit: c.unit,
      origin: c.origin,
      score: Number((c.rerankScore !== undefined ? c.rerankScore : c.rrfScore).toFixed(6)),
      channels: [...c.channels],
      ...(c.vectorScore !== undefined ? { vectorScore: Number(c.vectorScore.toFixed(6)) } : {}),
      ...(c.ftsScore !== undefined ? { ftsScore: Number(c.ftsScore.toFixed(6)) } : {}),
      ...(c.graphScore !== undefined ? { graphScore: Number(c.graphScore.toFixed(6)) } : {}),
      ...(c.rerankScore !== undefined ? { rerankScore: Number(c.rerankScore.toFixed(6)) } : {}),
    }));

    const directives = [...directivesByCanonical.values()].sort((a, b) => {
      const lockDiff = Number(b.locked) - Number(a.locked);
      if (lockDiff !== 0) return lockDiff;
      const prioDiff = b.priority - a.priority;
      if (prioDiff !== 0) return prioDiff;
      const domDiff = a.domain.localeCompare(b.domain);
      if (domDiff !== 0) return domDiff;
      return a.canonicalKey.localeCompare(b.canonicalKey);
    });

    return {
      directives,
      mentalModels,
      recalledUnits,
      diagnostics: {
        sandboxShortCircuited: false,
        vectorBackend,
        vectorHits: vectorHitsTotal,
        ftsHits: ftsHitsTotal,
        graphHits: graphHitsTotal,
        rerankApplied,
        projectUnitsScanned,
        globalUnitsScanned,
      },
    };
  } finally {
    projectHandle?.dispose();
    globalHandle?.dispose();
  }
}

export interface CompileAuthorOpinionsBlockParams {
  readonly projectPath: string;
  readonly globalDbPath?: string;
  readonly chapterId?: string | null;
  readonly presentEntityIds?: readonly string[];
  readonly query?: string;
  readonly effectiveAllowAdult: boolean;
  readonly maxChars?: number;
  readonly topK?: number;
  readonly includeGlobal?: boolean;
  readonly queryEmbedding?: readonly number[];
  readonly embedQuery?: (query: string) => Promise<readonly number[] | Float32Array | null>;
  readonly rerank?: (query: string, docs: string[]) => Promise<number[]>;
}

/**
 * Pure prompt-assembly function producing a KV-Cache-friendly, dual-track-filtered,
 * strictly char-bounded Author Opinions & Craft Evolution block:
 * - Static Prefix (Tier A): Deterministic Active Directives + Standing Mental Models
 * - Dynamic Suffix (Tier B): Scene / Cast / Query dynamic recall (placed last to preserve prefix cache!)
 */
export async function compileEffectiveAuthorOpinionsBlock(
  params: CompileAuthorOpinionsBlockParams,
): Promise<CompiledAuthorOpinionsBlock> {
  const maxChars = Math.max(
    200,
    Math.min(20_000, Math.floor(params.maxChars ?? DEFAULT_COMPILED_OPINIONS_MAX_CHARS)),
  );

  const recall = await recallHindsightMemories(
    params.projectPath,
    {
      query: params.query,
      chapterId: params.chapterId ?? null,
      presentEntityIds: params.presentEntityIds ? [...params.presentEntityIds] : undefined,
      effectiveAllowAdult: params.effectiveAllowAdult,
      topK: params.topK ?? 10,
      includeGlobal: params.includeGlobal ?? true,
      includeMentalModels: true,
      includeDirectives: true,
      queryEmbedding: params.queryEmbedding ? [...params.queryEmbedding] : undefined,
      maxChars,
    },
    {
      globalDbPath: params.globalDbPath,
      embedQuery: params.embedQuery,
      rerank: params.rerank,
    },
  );

  if (recall.diagnostics.sandboxShortCircuited) {
    return {
      markdown: '',
      charCount: 0,
      tokenEstimate: 0,
      truncated: false,
      effectiveAllowAdult: params.effectiveAllowAdult,
      activeDirectiveIds: [],
      includedMentalModelKeys: [],
      recalledUnitIds: [],
      fromGlobalCount: 0,
      fromProjectCount: 0,
      sandboxShortCircuited: true,
    };
  }

  const lines: string[] = [];
  let charCount = 0;
  let truncated = false;

  const activeDirectiveIds: string[] = [];
  const includedModelKeys = new Set<HindsightMentalModelKey>();
  const recalledUnitIds: string[] = [];
  let fromProjectCount = 0;
  let fromGlobalCount = 0;

  const tryPushLine = (line: string): boolean => {
    const addedLen = (lines.length > 0 ? 1 : 0) + line.length;
    if (charCount + addedLen > maxChars) {
      truncated = true;
      return false;
    }
    lines.push(line);
    charCount += addedLen;
    return true;
  };

  if (recall.directives.length > 0) {
    if (tryPushLine('## 作者核心硬指令 (Active Author Directives)')) {
      for (const dir of recall.directives) {
        const entityTag = dir.entityRefs.length > 0 ? `【${dir.entityRefs.join('/')}】` : '';
        const lockTag = dir.locked ? '[锁定]' : '';
        const rep = dir.positiveReplacement ? ` -> 改用：${dir.positiveReplacement}` : '';
        const line = `- ${lockTag}[${dir.domain}] ${entityTag}${dir.content}${rep}`;
        if (!tryPushLine(line)) break;
        activeDirectiveIds.push(dir.directiveId);
      }
    }
  }

  if (!truncated && recall.mentalModels.length > 0) {
    for (const model of recall.mentalModels) {
      const modelLines = model.markdown
        .split('\n')
        .map((l) => l.trimEnd())
        .filter((l) => l.length > 0);
      if (modelLines.length === 0) continue;
      let addedAnyFromModel = false;
      for (const ml of modelLines) {
        if (!tryPushLine(ml)) break;
        addedAnyFromModel = true;
      }
      if (addedAnyFromModel) {
        includedModelKeys.add(model.modelKey);
      }
      if (truncated) break;
    }
  }

  const directiveUnitIds = new Set(
    recall.directives.map((d) => d.unitId).filter((id): id is string => Boolean(id)),
  );
  const dynamicOnly = recall.recalledUnits.filter(
    (item) => !directiveUnitIds.has(item.unit.unitId),
  );

  if (!truncated && dynamicOnly.length > 0) {
    if (tryPushLine('## 当前场景与角色定向记忆 (Dynamic Scene Recall)')) {
      for (const item of dynamicOnly) {
        const u = item.unit;
        const entityTag = u.entityRefs.length > 0 ? `【${u.entityRefs.join('/')}】` : '';
        const originTag = item.origin === 'global' ? '跨书' : '本书';
        const rep = u.positiveReplacement ? ` -> 改用：${u.positiveReplacement}` : '';
        const line = `- [${originTag}·${u.domain}] ${entityTag}${u.content}${rep}`;
        if (!tryPushLine(line)) break;
        recalledUnitIds.push(u.unitId);
        if (item.origin === 'global') fromGlobalCount += 1;
        else fromProjectCount += 1;
      }
    }
  }

  const markdown = lines.join('\n');
  return {
    markdown,
    charCount: markdown.length,
    tokenEstimate: estimateTokenCount(markdown),
    truncated,
    effectiveAllowAdult: params.effectiveAllowAdult,
    activeDirectiveIds,
    includedMentalModelKeys: [...includedModelKeys],
    recalledUnitIds,
    fromGlobalCount,
    fromProjectCount,
    sandboxShortCircuited: false,
  };
}
