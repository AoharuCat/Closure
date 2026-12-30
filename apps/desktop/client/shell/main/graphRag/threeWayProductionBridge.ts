import { existsSync } from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import {
  doesEffectiveRatingTrackAllowAdult,
  isAdultOnlyAssetCard,
  type CardSchemaSpec,
  type EffectiveRatingTrack,
  type EntryHit,
  type RatingScope,
} from '@closure/shared-contracts';
import { randomUUID } from 'node:crypto';
import { resolveAssetCardRatingScope } from '@closure/storage-engine/db/assetCardRepresentation';
import type { DerivedGraphBuildContext } from '../db/derivedIndexBusHelpers';
import { resolveProjectIdReadCandidates } from '@closure/storage-engine/db/projectDatabase';
import { loadProjectReadonly } from '@closure/storage-engine/sync/localProjectRepository';
import { readCardSchemaOptionalSync } from '@closure/storage-engine/db/cardSchemaReader';
import {
  isRestrictedJsonRecord,
  stripRestrictedTextBlocks,
} from '@closure/shell-core/core/restrictedBlockSanitizer';
import {
  writeStoryGraphSnapshot,
  type StoryGraphEdge,
  type StoryGraphNode,
} from '@closure/storage-engine/graphRag/storyGraph';
import type { ThreeWayRetrievalResult } from '@closure/storage-engine/graphRag/threeWayRetrieval';
import {
  buildThreeWayGenCacheKey,
  formatThreeWayPovKey,
  getSharedThreeWayGenCache,
  readProjectGenerationsSafe,
  type ThreeWayGenCache,
  type ThreeWayPovContext,
} from '@closure/storage-engine/graphRag/threeWayGenCache';
import { hasSqliteTable } from '@closure/storage-engine/db/vectorSpaceProbe';
import {
  embeddingAllowedForProject,
  isProjectIdLocalOnly,
} from '@closure/pi-runtime-host/model/embeddingLocalOnlyGuard';
export interface ProductionThreeWayEmbedder {
  readonly modelSig: string;
  readonly embedDocuments: (texts: readonly string[], signal?: AbortSignal) => Promise<number[][]>;
  readonly embedQueries: (texts: readonly string[], signal?: AbortSignal) => Promise<number[][]>;
}

export async function resolveProductionThreeWayEmbedder(
  projectId: string,
): Promise<ProductionThreeWayEmbedder | null> {
  const localOnly = isProjectIdLocalOnly(projectId);
  try {
    const vi = await import('../db/vectorIntegration');
    const owner = vi.publishedVectorIntegrationOwner?.();
    if (owner?.provider && embeddingAllowedForProject(projectId, owner.provider.descriptor)) {
      const desc = owner.provider.descriptor;
      const modelSig = `local:${desc.recipeId}`;
      const runBatch = async (
        kind: 'document' | 'query',
        texts: readonly string[],
        signal?: AbortSignal,
      ): Promise<number[][]> => {
        if (texts.length === 0) return [];
        const requestId = randomUUID();
        const deadline = AbortSignal.timeout(30_000);
        const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
        const res = await owner.provider.embed(
          {
            projectId,
            requestId,
            logicalQueryId: requestId,
            indexGeneration: 'three-way',
            selectionRevision: owner.selectionRevision,
            priority: 'background',
            signal: combined,
          },
          texts.map((text) => ({ kind, title: '', text })),
        );
        if (!Array.isArray(res.vectors) || res.vectors.length !== texts.length) {
          throw new Error('three-way-embed/vector-count-mismatch');
        }
        return res.vectors;
      };
      return {
        modelSig,
        embedDocuments: (texts, signal) => runBatch('document', texts, signal),
        embedQueries: (texts, signal) => runBatch('query', texts, signal),
      };
    }
  } catch {
    // Local vector integration unavailable — try configured remote embedding model below.
  }

  try {
    const gateway = await import('../ipc/modelGatewayIpc');
    const resolved = gateway.resolveEmbeddingModel?.(undefined, { localOnly });
    if (!resolved) return null;
    const { generateEmbeddings } = await import('@closure/model-protocols');
    const modelSig = `remote:${resolved.protocol}:${resolved.modelId}`;
    const runRemote = async (
      texts: readonly string[],
      signal?: AbortSignal,
    ): Promise<number[][]> => {
      if (texts.length === 0) return [];
      const deadline = AbortSignal.timeout(30_000);
      const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
      const resp = await generateEmbeddings(
        resolved,
        { input: [...texts] },
        { signal: combined, taskType: 'kb-three-way-embed' },
      );
      if (!Array.isArray(resp.embeddings) || resp.embeddings.length !== texts.length) {
        throw new Error('three-way-embed/remote-vector-count-mismatch');
      }
      return resp.embeddings;
    };
    return {
      modelSig,
      embedDocuments: runRemote,
      embedQueries: runRemote,
    };
  } catch {
    return null;
  }
}

const REQUIRED_PROJECT_SQLITE_SCHEMA_VERSION = 2;

function readProjectDbSchemaVersion(db: Database.Database): number {
  try {
    const row = db
      .prepare('SELECT schema_version FROM project_meta WHERE singleton = 1 LIMIT 1')
      .get() as { schema_version?: number } | undefined;
    return typeof row?.schema_version === 'number' && Number.isFinite(row.schema_version)
      ? row.schema_version
      : 0;
  } catch {
    return 0;
  }
}

interface AssetCardEntity {
  readonly id: string;
  readonly name: string;
  readonly label: string;
  readonly aliases: readonly string[];
  readonly ratingScope: RatingScope;
}

const STORY_GRAPH_ADULT_PRUNE = { stripAuthorOnly: false, stripAdultOnly: true } as const;
const STORY_GRAPH_AUTHOR_PRUNE = { stripAuthorOnly: true, stripAdultOnly: false } as const;
const STORY_GRAPH_GENERAL_CHUNK_PRUNE = { stripAuthorOnly: true, stripAdultOnly: true } as const;

function readCardSchemaSafe(projectDir: string): CardSchemaSpec | null {
  try {
    return readCardSchemaOptionalSync(projectDir);
  } catch {
    return null;
  }
}

function hasAdultLegacyField(rec: Record<string, unknown>): boolean {
  if (!Array.isArray(rec.legacyFields)) return false;
  return rec.legacyFields.some((item) => {
    if (!item || typeof item !== 'object') return false;
    const lf = item as { path?: unknown; value?: unknown };
    const p = typeof lf.path === 'string' ? lf.path.toLowerCase() : '';
    return (
      ((p.endsWith('ratingscope') || p.endsWith('rating_scope')) && lf.value === 'adult_only') ||
      ((p.endsWith('adult_only') || p.endsWith('adultonly')) && lf.value === true) ||
      ((p.endsWith('distributionmode') || p.endsWith('distribution_mode')) &&
        lf.value === 'internal_unlocked')
    );
  });
}

function readCachedProjectRecordSafe(projectDir: string): Record<string, unknown> | null {
  let rawSnapshot: Record<string, unknown> | null = null;
  const doc = loadProjectReadonly(projectDir, (raw) => {
    rawSnapshot = raw;
  });
  return rawSnapshot ?? (doc as Record<string, unknown> | null);
}

export function loadAssetCardEntitiesSafe(projectDir: string): AssetCardEntity[] {
  try {
    const parsed = readCachedProjectRecordSafe(projectDir);
    const rawCards = Array.isArray(parsed?.asset_cards) ? parsed.asset_cards : [];
    const cardSchema = readCardSchemaSafe(projectDir);
    const entities: AssetCardEntity[] = [];
    for (const raw of rawCards) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const rec = raw as Record<string, unknown>;
      if (isRestrictedJsonRecord(rec, STORY_GRAPH_AUTHOR_PRUNE)) continue;
      const id = typeof rec.id === 'string' ? rec.id.trim() : '';
      const name = typeof rec.name === 'string' ? rec.name.trim() : '';
      if (!id || !name || name.length < 2) continue;
      const label = typeof rec.type === 'string' && rec.type.trim() ? rec.type.trim() : 'Entity';
      const rawAliases = Array.isArray(rec.aliases) ? rec.aliases : [];
      const aliases = rawAliases.filter(
        (a): a is string => typeof a === 'string' && a.trim().length >= 2,
      );
      const isAdult =
        isAdultOnlyAssetCard(rec, cardSchema) ||
        resolveAssetCardRatingScope(rec, cardSchema) === 'adult_only' ||
        isRestrictedJsonRecord(rec, STORY_GRAPH_ADULT_PRUNE) ||
        stripRestrictedTextBlocks(name, STORY_GRAPH_ADULT_PRUNE) !== name ||
        hasAdultLegacyField(rec);
      const ratingScope: RatingScope = isAdult ? 'adult_only' : 'general';
      entities.push({ id, name, label, aliases, ratingScope });
    }
    return entities;
  } catch {
    return [];
  }
}

function loadNarrativeChapterOrderMapSafe(projectDir: string): Map<string, number> {
  const orderMap = new Map<string, number>();
  const register = (rawId: unknown) => {
    if (typeof rawId !== 'string') return;
    const clean = rawId.trim().replace(/\.md$/i, '');
    if (clean && !orderMap.has(clean)) orderMap.set(clean, orderMap.size);
  };
  try {
    const parsed = readCachedProjectRecordSafe(projectDir);
    if (!parsed || typeof parsed !== 'object') return orderMap;
    const novel = (
      parsed.novel && typeof parsed.novel === 'object' ? parsed.novel : null
    ) as Record<string, unknown> | null;
    const chapters = Array.isArray(parsed.chapters)
      ? parsed.chapters
      : Array.isArray(novel?.chapters)
        ? novel.chapters
        : [];
    const sortOrd = (c: Record<string, unknown>) =>
      typeof c.sort_order === 'number'
        ? c.sort_order
        : typeof c.sortOrder === 'number'
          ? c.sortOrder
          : Number.MAX_SAFE_INTEGER;
    for (const ch of [...chapters]
      .filter((c): c is Record<string, unknown> => Boolean(c && typeof c === 'object'))
      .sort((a, b) => sortOrd(a) - sortOrd(b))) {
      register(ch.id);
    }
    const volumes = Array.isArray(parsed.volumes)
      ? parsed.volumes
      : Array.isArray(novel?.volumes)
        ? novel.volumes
        : [];
    for (const vol of volumes) {
      const volChapters =
        vol && typeof vol === 'object' && Array.isArray((vol as Record<string, unknown>).chapters)
          ? ((vol as Record<string, unknown>).chapters as unknown[])
          : [];
      for (const ch of volChapters)
        register(typeof ch === 'string' ? ch : (ch as Record<string, unknown> | null)?.id);
    }
    const outline = (
      parsed.outline && typeof parsed.outline === 'object' ? parsed.outline : novel?.outline
    ) as Record<string, unknown> | null;
    for (const ep of Array.isArray(outline?.episodes) ? outline.episodes : []) {
      if (ep && typeof ep === 'object') {
        const rec = ep as Record<string, unknown>;
        register(rec.chapterId ?? rec.chapter_id ?? rec.id);
      }
    }
  } catch {
    // Fall back to numeric-aware chapter ordering below.
  }
  return orderMap;
}

export function materializeStoryGraphFromProjectDb(ctx: DerivedGraphBuildContext): void {
  const { db, projectDir, projectId, generationId, nextGraphGeneration } = ctx;
  if (readProjectDbSchemaVersion(db) < REQUIRED_PROJECT_SQLITE_SCHEMA_VERSION) {
    return;
  }

  const files = db
    .prepare(
      `SELECT file_rel_path, chapter_id, rating_scope
       FROM derived_index_files
       WHERE generation_id = ?
       ORDER BY file_rel_path ASC`,
    )
    .all(generationId) as Array<{
    file_rel_path: string;
    chapter_id: string | null;
    rating_scope: RatingScope;
  }>;

  const chunks = db
    .prepare(
      `SELECT chunk_key, file_rel_path, chapter_id, text_content, rating_scope
       FROM derived_index_chunks
       WHERE generation_id = ?
       ORDER BY file_rel_path ASC, chunk_index ASC`,
    )
    .all(generationId) as Array<{
    chunk_key: string;
    file_rel_path: string;
    chapter_id: string | null;
    text_content: string;
    rating_scope: RatingScope;
  }>;

  const nodes: StoryGraphNode[] = [];
  const nodeIds = new Set<string>();
  const chapterOrderById = loadNarrativeChapterOrderMapSafe(projectDir);

  const unlistedChapterIds: string[] = [];
  for (const f of files) {
    const nodeId = `file:${f.file_rel_path}`;
    if (!nodeIds.has(nodeId)) {
      nodeIds.add(nodeId);
      nodes.push({
        nodeId,
        label: f.chapter_id ? 'Chapter' : 'Setting',
        name: f.chapter_id ?? path.posix.basename(f.file_rel_path),
        ratingScope: f.rating_scope === 'adult_only' ? 'adult_only' : 'general',
      });
    }
    if (f.chapter_id && !chapterOrderById.has(f.chapter_id)) unlistedChapterIds.push(f.chapter_id);
  }
  unlistedChapterIds.sort((a, b) =>
    a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }),
  );
  for (const cid of unlistedChapterIds) {
    if (!chapterOrderById.has(cid)) chapterOrderById.set(cid, chapterOrderById.size);
  }

  const entities = loadAssetCardEntitiesSafe(projectDir);
  for (const ent of entities) {
    const nodeId = `entity:${ent.id}`;
    if (!nodeIds.has(nodeId)) {
      nodeIds.add(nodeId);
      nodes.push({
        nodeId,
        label: ent.label,
        name: ent.name,
        aliases: ent.aliases,
        ratingScope: ent.ratingScope,
      });
    }
  }

  const edges: StoryGraphEdge[] = [];
  type EdgeAccItem = {
    srcNodeId: string;
    tgtNodeId: string;
    relationType: string;
    chapterId: string | null;
    chapterOrder: number;
    weight: number;
    ratingScope: RatingScope;
    evidenceChunkIds: Set<string>;
  };
  const edgeAcc = new Map<string, EdgeAccItem>();
  const addBidirEdge = (
    a: string,
    b: string,
    relationType: string,
    chapterId: string | null,
    chapterOrder: number,
    ratingScope: RatingScope,
    chunkKey: string,
  ) => {
    for (const [srcNodeId, tgtNodeId] of [
      [a, b],
      [b, a],
    ] as const) {
      const edgeKey = `${srcNodeId}|${tgtNodeId}|${chapterId ?? ''}|${relationType}`;
      const prev = edgeAcc.get(edgeKey);
      if (prev) {
        prev.weight += 1;
        prev.evidenceChunkIds.add(chunkKey);
        if (ratingScope === 'adult_only') prev.ratingScope = 'adult_only';
      } else {
        edgeAcc.set(edgeKey, {
          srcNodeId,
          tgtNodeId,
          relationType,
          chapterId,
          chapterOrder,
          weight: 1,
          ratingScope,
          evidenceChunkIds: new Set([chunkKey]),
        });
      }
    }
  };

  for (const ch of chunks) {
    const fileNodeId = `file:${ch.file_rel_path}`;
    const order = ch.chapter_id ? (chapterOrderById.get(ch.chapter_id) ?? 0) : 0;
    const chunkScope: RatingScope = ch.rating_scope === 'adult_only' ? 'adult_only' : 'general';
    const matchText = stripRestrictedTextBlocks(
      ch.text_content,
      chunkScope === 'adult_only' ? STORY_GRAPH_AUTHOR_PRUNE : STORY_GRAPH_GENERAL_CHUNK_PRUNE,
    );
    if (!matchText) continue;
    const mentioned = entities.filter(
      (ent) =>
        matchText.includes(ent.name) || ent.aliases.some((alias) => matchText.includes(alias)),
    );
    for (const ent of mentioned) {
      const entScope: RatingScope =
        chunkScope === 'adult_only' || ent.ratingScope === 'adult_only' ? 'adult_only' : 'general';
      addBidirEdge(
        fileNodeId,
        `entity:${ent.id}`,
        'mentions',
        ch.chapter_id,
        order,
        entScope,
        ch.chunk_key,
      );
    }
    const bounded = mentioned.slice(0, 8);
    for (let i = 0; i < bounded.length; i += 1) {
      for (let j = i + 1; j < bounded.length; j += 1) {
        const a = bounded[i]!,
          b = bounded[j]!;
        const scope: RatingScope =
          chunkScope === 'adult_only' ||
          a.ratingScope === 'adult_only' ||
          b.ratingScope === 'adult_only'
            ? 'adult_only'
            : 'general';
        addBidirEdge(
          `entity:${a.id}`,
          `entity:${b.id}`,
          'co_occurs',
          ch.chapter_id,
          order,
          scope,
          ch.chunk_key,
        );
      }
    }
  }

  let idx = 0;
  for (const item of edgeAcc.values()) {
    edges.push({
      edgeId: `sg_${nextGraphGeneration}_${idx++}`,
      srcNodeId: item.srcNodeId,
      tgtNodeId: item.tgtNodeId,
      relationType: item.relationType,
      chapterId: item.chapterId,
      chapterOrder: item.chapterOrder,
      weight: item.weight,
      ratingScope: item.ratingScope,
      evidenceChunkIds: [...item.evidenceChunkIds],
    });
  }

  if (nodes.length > 0 || edges.length > 0) {
    writeStoryGraphSnapshot(db, {
      projectId,
      graphGeneration: nextGraphGeneration,
      nodes,
      edges,
    });
  }
}

export interface TryQueryThreeWayInput {
  readonly projectDir: string;
  readonly projectId: string;
  readonly query: string;
  readonly chapterOrder: readonly string[];
  readonly chapterTimeHorizon: number;
  readonly targetTrack: EffectiveRatingTrack;
  readonly topK?: number;
  readonly povContext?: ThreeWayPovContext;
  readonly genCache?: ThreeWayGenCache;
  readonly signal?: AbortSignal;
}

export async function tryQueryThreeWayProjectRetrieval(
  input: TryQueryThreeWayInput,
): Promise<ThreeWayRetrievalResult | null> {
  input.signal?.throwIfAborted();
  const {
    isProjectSqliteDatabaseOpen,
    openProjectSqliteDatabase,
    PROJECT_SQLITE_SCHEMA_VERSION,
    resolveProjectSqlitePath,
  } = await import('@closure/storage-engine/db/projectDatabase');
  input.signal?.throwIfAborted();
  const dbPath = resolveProjectSqlitePath(input.projectDir);
  const alreadyOpen = isProjectSqliteDatabaseOpen(input.projectDir);
  if (!alreadyOpen && !existsSync(dbPath)) return null;

  const ratingScope: RatingScope = doesEffectiveRatingTrackAllowAdult(input.targetTrack)
    ? 'adult_only'
    : 'general';
  const isCharPov = input.povContext?.kind === 'character';

  const runOnDb = async (db: Database.Database): Promise<ThreeWayRetrievalResult | null> => {
    input.signal?.throwIfAborted();
    if (readProjectDbSchemaVersion(db) < PROJECT_SQLITE_SCHEMA_VERSION) return null;
    try {
      const candidates = resolveProjectIdReadCandidates(input.projectDir, input.projectId);
      const hasBeliefs = isCharPov && hasSqliteTable(db, 'epistemic_belief_vectors');
      const hasRows = (tbl: string, cid: string) =>
        Boolean(
          (
            db.prepare(`SELECT COUNT(1) AS cnt FROM ${tbl} WHERE project_id = ?`).get(cid) as
              | { cnt?: number }
              | undefined
          )?.cnt,
        );
      const effectiveProjectId =
        candidates.find(
          (cid) =>
            (hasBeliefs && hasRows('epistemic_belief_vectors', cid)) ||
            hasRows('derived_index_chunks', cid),
        ) ?? null;
      if (!effectiveProjectId) return null;
      input.signal?.throwIfAborted();
      const topK = input.topK ?? 16;
      const embedder = await resolveProductionThreeWayEmbedder(effectiveProjectId);
      input.signal?.throwIfAborted();
      const gens = readProjectGenerationsSafe(db, effectiveProjectId, isCharPov);
      const cacheKey = buildThreeWayGenCacheKey({
        ...gens,
        projectDir: input.projectDir,
        effectiveRatingTrack: input.targetTrack,
        povKey: formatThreeWayPovKey(input.povContext),
        query: input.query,
        chapterTimeHorizon: input.chapterTimeHorizon,
        topK,
        modelSig: embedder?.modelSig,
      });
      const genCache = input.genCache ?? getSharedThreeWayGenCache();
      const cached = genCache.get(cacheKey);
      if (cached) return cached;
      const { executeThreeWayRetrieval } = await import(
        '@closure/storage-engine/graphRag/threeWayRetrieval'
      );
      input.signal?.throwIfAborted();
      const deadline = AbortSignal.timeout(30_000);
      const querySignal = input.signal ? AbortSignal.any([input.signal, deadline]) : deadline;
      const embedQuery = embedder
        ? (texts: readonly string[], sig?: AbortSignal) =>
            embedder.embedQueries(texts, sig ? AbortSignal.any([querySignal, sig]) : querySignal)
        : undefined;
      const result = await executeThreeWayRetrieval({
        db,
        projectDir: input.projectDir,
        projectId: effectiveProjectId,
        query: input.query,
        chapterOrder: input.chapterOrder,
        chapterTimeHorizon: input.chapterTimeHorizon,
        targetTrack: input.targetTrack,
        ratingScope,
        topK,
        signal: querySignal,
        ...(input.povContext ? { povContext: input.povContext } : {}),
        ...(embedder && embedQuery ? { modelSig: embedder.modelSig, embedQuery } : {}),
      });
      querySignal.throwIfAborted();
      genCache.set(cacheKey, result);
      return result;
    } catch (err) {
      if (input.signal?.aborted) throw err;
      return null;
    }
  };

  if (alreadyOpen) return runOnDb(openProjectSqliteDatabase(input.projectDir));
  const roDb = openProjectSqliteDatabase(input.projectDir, { readonly: true });
  try {
    return await runOnDb(roDb);
  } finally {
    try {
      roDb.close();
    } catch {
      /* noop */
    }
  }
}

export function mergeThreeWayHitsIntoStoryHits(input: {
  readonly projectId: string;
  readonly existingHits: readonly EntryHit[];
  readonly threeWay: ThreeWayRetrievalResult | null | undefined;
  readonly candidateRows: ReadonlyArray<{
    readonly entry_id: string;
    readonly name: string;
    readonly body_text: string;
    readonly entry_type?: string;
    readonly source_kind?: string | null;
    readonly visibility?: string | null;
    readonly chapter_id?: string | null;
  }>;
  readonly maxHits: number;
}): { readonly hits: EntryHit[]; readonly mergedCount: number } {
  const existing = [...input.existingHits];
  if (!input.threeWay || input.threeWay.hits.length === 0) {
    return { hits: existing, mergedCount: 0 };
  }

  const seenIds = new Set(existing.map((h) => h.entryId));
  const byEntryId = new Map<string, (typeof input.candidateRows)[number]>();
  const byChapterId = new Map<string, Array<(typeof input.candidateRows)[number]>>();
  for (const row of input.candidateRows) {
    byEntryId.set(row.entry_id, row);
    if (row.chapter_id) {
      const list = byChapterId.get(row.chapter_id) ?? [];
      list.push(row);
      byChapterId.set(row.chapter_id, list);
    }
  }

  let mergedCount = 0;
  for (const twHit of input.threeWay.hits) {
    if (existing.length >= Math.max(input.maxHits, 1)) break;

    if (twHit.metadata?.epistemicBelief === true) {
      if (seenIds.has(twHit.id)) continue;
      seenIds.add(twHit.id);
      const tier = typeof twHit.metadata.tier === 'string' ? twHit.metadata.tier : 'believes';
      existing.push({
        entryId: twHit.id,
        projectId: input.projectId,
        entryType: 'character_belief',
        sourceKind: 'epistemic_belief',
        name: `角色认知(${tier})`,
        bodyText: twHit.text,
        visibility: twHit.ratingScope === 'adult_only' ? 'restricted' : 'public',
        score: twHit.rrfScore,
        ...(twHit.cosineScore !== undefined
          ? { vecDistance: Math.max(0, 1 - twHit.cosineScore) }
          : {}),
      });
      mergedCount += 1;
      continue;
    }

    let matchedRow = byEntryId.get(twHit.id) ?? byEntryId.get(twHit.chunkKey);
    if (!matchedRow && twHit.chapterId) {
      const candidates = byChapterId.get(twHit.chapterId) ?? [];
      const needle = twHit.text.slice(0, 32).trim();
      matchedRow =
        candidates.find(
          (c) => !seenIds.has(c.entry_id) && needle && c.body_text.includes(needle),
        ) ?? candidates.find((c) => !seenIds.has(c.entry_id));
    }
    if (!matchedRow || seenIds.has(matchedRow.entry_id)) continue;

    seenIds.add(matchedRow.entry_id);
    existing.push({
      entryId: matchedRow.entry_id,
      projectId: input.projectId,
      entryType: matchedRow.entry_type ?? 'chapter',
      sourceKind: matchedRow.source_kind ?? 'chapter',
      name: matchedRow.name,
      bodyText: matchedRow.body_text,
      visibility: matchedRow.visibility ?? 'public',
      score: twHit.rrfScore,
      ...(matchedRow.chapter_id ? { chapterId: matchedRow.chapter_id } : {}),
    });
    mergedCount += 1;
  }
  return { hits: existing, mergedCount };
}
