import type Database from 'better-sqlite3';
import { batchCosineTopK, normalizeVectorL2 } from '@closure/native-core';
import {
  DEFAULT_SHORT_VECTOR_SIMILARITY_THRESHOLD,
  DEFAULT_SHORT_VECTOR_TOP_K,
  type RatingScopeTag,
} from '@closure/shared-contracts';
import { stripRestrictedTextBlocks } from '@closure/shell-core/core/restrictedBlockSanitizer';
import { decodeFloat32Blob, encodeFloat32Blob } from '../db/sharedEmbeddingCache';

export interface DepictionEchoReference {
  readonly chapterId: string;
  readonly entityId?: string;
  readonly facetId?: string;
  readonly excerpt: string;
  readonly embedding?: Float32Array | readonly number[];
  readonly modelSig?: string;
  readonly embeddingDim?: number;
}
export interface DepictionEchoAnchor {
  readonly entityId: string;
  readonly facetId?: string;
  readonly text: string;
  readonly embedding?: Float32Array | readonly number[];
  readonly modelSig?: string;
  readonly embeddingDim?: number;
}
export interface DepictionEchoPair {
  readonly priorChapterId: string;
  readonly score: number;
  readonly priorExcerpt: string;
  readonly draftExcerpt: string;
  readonly entityId?: string;
  readonly facetId?: string;
}
export interface ScanDraftDepictionEchoesInput {
  readonly draftText: string;
  readonly priorExposures: readonly DepictionEchoReference[];
  readonly entityAnchors?: readonly DepictionEchoAnchor[];
  readonly ratingScope?: RatingScopeTag;
  readonly allowSemanticScan?: boolean;
  readonly embedTexts?: (
    texts: readonly string[],
    signal?: AbortSignal,
  ) => Promise<readonly (readonly number[] | Float32Array)[]>;
  readonly modelSig?: string;
  readonly expectedEmbeddingDim?: number;
  readonly threshold?: number;
  readonly lexicalFallbackThreshold?: number;
  readonly topK?: number;
  readonly timeoutMs?: number;
}
export interface ScanDraftDepictionEchoesResult {
  readonly semanticChannelDegraded: boolean;
  readonly degradedReason?: string;
  readonly topPairs: DepictionEchoPair[];
}
export interface CrossUnitBeatClusterMember {
  readonly chunkKey: string;
  readonly chapterId: string;
  readonly unitId: string;
  readonly excerpt: string;
}
export interface CrossUnitBeatCluster {
  readonly clusterId: string;
  readonly avgCosine: number;
  readonly unitIds: string[];
  readonly chapterIds: string[];
  readonly members: CrossUnitBeatClusterMember[];
}
export interface ClusterCrossUnitBeatMonotonyInput {
  readonly projectId: string;
  readonly generationId?: number;
  readonly unitChapterMap: Readonly<Record<string, string>>;
  readonly allowAdult: boolean;
  readonly modelSig: string;
  readonly embeddingDim: number;
  readonly minCosine?: number;
  readonly topKPerChunk?: number;
  readonly maxClusters?: number;
}

const MAX_SEMANTIC_TIMEOUT_MS = 5000;

function splitDraftSentences(raw: string, ratingScope: RatingScopeTag): string[] {
  const sanitized = stripRestrictedTextBlocks(raw, {
    stripAuthorOnly: true,
    stripAdultOnly: ratingScope !== 'adult_only',
  });
  const out: string[] = [];
  for (const para of sanitized.replace(/\r\n?/g, '\n').split('\n')) {
    const trimmed = para.trim();
    if (!trimmed) continue;
    for (const part of trimmed.match(/[^。！？!?；;]+[。！？!?；;]?/gu) ?? [trimmed]) {
      const clean = part.replace(/\s+/g, ' ').trim();
      if (clean.length >= 6) out.push(clean);
    }
  }
  return out;
}

function buildCharNgrams(text: string, n: number): Set<string> {
  const norm = text.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
  const grams = new Set<string>();
  if (norm.length < n) {
    if (norm.length > 0) grams.add(norm);
    return grams;
  }
  for (let i = 0; i <= norm.length - n; i += 1) grams.add(norm.slice(i, i + n));
  return grams;
}

function lexicalSimilarity(a: string, b: string): number {
  const dice = (x: ReadonlySet<string>, y: ReadonlySet<string>): number => {
    if (x.size === 0 || y.size === 0) return 0;
    let shared = 0;
    for (const g of x) if (y.has(g)) shared += 1;
    return (2 * shared) / (x.size + y.size);
  };
  return (
    dice(buildCharNgrams(a, 2), buildCharNgrams(b, 2)) * 0.4 +
    dice(buildCharNgrams(a, 3), buildCharNgrams(b, 3)) * 0.6
  );
}

function toNormalizedVector(
  vec: Float32Array | readonly number[] | undefined,
): Float32Array | null {
  if (!vec || vec.length === 0) return null;
  return normalizeVectorL2(vec instanceof Float32Array ? vec : Float32Array.from(vec));
}

async function embedWithBoundedTimeout(
  embedTexts: NonNullable<ScanDraftDepictionEchoesInput['embedTexts']>,
  texts: readonly string[],
  timeoutMs: number,
): Promise<readonly (readonly number[] | Float32Array)[]> {
  const boundedMs = Math.max(50, Math.min(MAX_SEMANTIC_TIMEOUT_MS, Math.floor(timeoutMs)));
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      embedTexts(texts, controller.signal),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort(new Error('depiction-echo/semantic-timeout'));
          reject(new Error('depiction-echo/semantic-timeout'));
        }, boundedMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

interface NormalizedTarget {
  readonly priorChapterId: string;
  readonly entityId?: string;
  readonly facetId?: string;
  readonly text: string;
  readonly precomputed?: Float32Array;
}

function collectTargets(input: ScanDraftDepictionEchoesInput): NormalizedTarget[] {
  const accept = (
    vec?: Float32Array | readonly number[],
    sig?: string,
    dim?: number,
  ): Float32Array | undefined => {
    if (!vec || vec.length === 0) return undefined;
    if (input.modelSig && sig && sig !== input.modelSig) return undefined;
    if (input.expectedEmbeddingDim && (dim ?? vec.length) !== input.expectedEmbeddingDim)
      return undefined;
    return toNormalizedVector(vec) ?? undefined;
  };
  const targets: NormalizedTarget[] = [];
  for (const exp of input.priorExposures) {
    if (exp.excerpt.trim())
      targets.push({
        priorChapterId: exp.chapterId,
        entityId: exp.entityId,
        facetId: exp.facetId,
        text: exp.excerpt.trim(),
        precomputed: accept(exp.embedding, exp.modelSig, exp.embeddingDim),
      });
  }
  for (const anchor of input.entityAnchors ?? []) {
    if (anchor.text.trim())
      targets.push({
        priorChapterId: `anchor:${anchor.entityId}`,
        entityId: anchor.entityId,
        facetId: anchor.facetId,
        text: anchor.text.trim(),
        precomputed: accept(anchor.embedding, anchor.modelSig, anchor.embeddingDim),
      });
  }
  return targets;
}

function runLexicalFallback(
  sentences: readonly string[],
  targets: readonly NormalizedTarget[],
  threshold: number,
  topK: number,
  degradedReason: string,
): ScanDraftDepictionEchoesResult {
  const pairs: DepictionEchoPair[] = [];
  for (const draftExcerpt of sentences) {
    for (const target of targets) {
      const score = lexicalSimilarity(draftExcerpt, target.text);
      if (score >= threshold)
        pairs.push({
          priorChapterId: target.priorChapterId,
          score: Number(score.toFixed(4)),
          priorExcerpt: target.text,
          draftExcerpt,
          entityId: target.entityId,
          facetId: target.facetId,
        });
    }
  }
  pairs.sort((a, b) => b.score - a.score || a.priorChapterId.localeCompare(b.priorChapterId));
  return { semanticChannelDegraded: true, degradedReason, topPairs: pairs.slice(0, topK) };
}

/** Sentence-level short-vector depiction echo scanner with <= 5000ms timeout and n-gram fallback. */
export async function scanDraftDepictionEchoes(
  input: ScanDraftDepictionEchoesInput,
): Promise<ScanDraftDepictionEchoesResult> {
  const ratingScope: RatingScopeTag = input.ratingScope === 'adult_only' ? 'adult_only' : 'general';
  const threshold = input.threshold ?? DEFAULT_SHORT_VECTOR_SIMILARITY_THRESHOLD;
  const topK = Math.max(1, Math.min(20, input.topK ?? DEFAULT_SHORT_VECTOR_TOP_K));
  const lexicalThreshold = input.lexicalFallbackThreshold ?? Math.max(0.38, threshold * 0.65);
  const sentences = splitDraftSentences(input.draftText, ratingScope);
  const targets = collectTargets(input);
  if (sentences.length === 0 || targets.length === 0)
    return { semanticChannelDegraded: false, topPairs: [] };
  if (input.allowSemanticScan !== true || !input.embedTexts) {
    return runLexicalFallback(
      sentences,
      targets,
      lexicalThreshold,
      topK,
      input.allowSemanticScan !== true ? 'semantic_scan_disabled' : 'embedder_unavailable',
    );
  }
  try {
    const missingIdx: number[] = [];
    const textsToEmbed: string[] = [...sentences];
    targets.forEach((t, i) => {
      if (!t.precomputed) {
        missingIdx.push(i);
        textsToEmbed.push(t.text);
      }
    });
    const rawVectors = await embedWithBoundedTimeout(
      input.embedTexts,
      textsToEmbed,
      input.timeoutMs ?? MAX_SEMANTIC_TIMEOUT_MS,
    );
    if (rawVectors.length !== textsToEmbed.length)
      return runLexicalFallback(
        sentences,
        targets,
        lexicalThreshold,
        topK,
        'embedding_count_mismatch',
      );
    const sentenceVecs = sentences.map((_, i) => toNormalizedVector(rawVectors[i]));
    const dim = input.expectedEmbeddingDim ?? sentenceVecs.find((v) => v !== null)?.length ?? 0;
    if (dim <= 0)
      return runLexicalFallback(sentences, targets, lexicalThreshold, topK, 'empty_embedding_dim');
    const targetVecs: Array<Float32Array | null> = targets.map((t) =>
      t.precomputed && t.precomputed.length === dim ? t.precomputed : null,
    );
    missingIdx.forEach((idx, k) => {
      const n = toNormalizedVector(rawVectors[sentences.length + k]);
      if (n && n.length === dim) targetVecs[idx] = n;
    });
    const validTargets = targets.flatMap((target, i) =>
      targetVecs[i] ? [{ target, blob: encodeFloat32Blob(targetVecs[i]!) }] : [],
    );
    if (validTargets.length === 0)
      return runLexicalFallback(
        sentences,
        targets,
        lexicalThreshold,
        topK,
        'embedding_dim_mismatch',
      );
    const blobs = validTargets.map((t) => t.blob);
    const pairs: DepictionEchoPair[] = [];
    for (let i = 0; i < sentences.length; i += 1) {
      const q = sentenceVecs[i];
      if (!q || q.length !== dim) continue;
      for (const hit of batchCosineTopK(q, blobs, dim, topK, threshold, true)) {
        const matched = validTargets[hit.index]?.target;
        if (matched)
          pairs.push({
            priorChapterId: matched.priorChapterId,
            score: Number(hit.cosine.toFixed(4)),
            priorExcerpt: matched.text,
            draftExcerpt: sentences[i]!,
            entityId: matched.entityId,
            facetId: matched.facetId,
          });
      }
    }
    pairs.sort((a, b) => b.score - a.score || a.priorChapterId.localeCompare(b.priorChapterId));
    return { semanticChannelDegraded: false, topPairs: pairs.slice(0, topK) };
  } catch (error) {
    return runLexicalFallback(
      sentences,
      targets,
      lexicalThreshold,
      topK,
      error instanceof Error && error.message.includes('timeout')
        ? 'semantic_timeout'
        : 'semantic_error',
    );
  }
}

interface ChunkVecRow {
  chunk_key: string;
  chapter_id: string;
  text_content: string;
  embedding_blob: Buffer;
  embedding_dim: number;
}

/** Paragraph-level cross-unit beat monotony clustering reusing `derived_index_chunks` + native `batchCosineTopK`. */
export function clusterCrossUnitBeatMonotony(
  db: Database.Database,
  input: ClusterCrossUnitBeatMonotonyInput,
): CrossUnitBeatCluster[] {
  const chapterIds = Object.keys(input.unitChapterMap).filter((id) => id.trim().length > 0);
  if (chapterIds.length < 2 || !input.modelSig.trim() || input.embeddingDim <= 0) return [];
  const generationId =
    input.generationId ??
    Number(
      (
        db
          .prepare('SELECT active_generation FROM project_meta WHERE singleton = 1 LIMIT 1')
          .get() as { active_generation?: number } | undefined
      )?.active_generation ?? 0,
    );
  const scopeClause = input.allowAdult
    ? "rating_scope IN ('general', 'adult_only')"
    : "rating_scope = 'general'";
  const rows = db
    .prepare(
      `SELECT chunk_key, chapter_id, text_content, embedding_blob, embedding_dim FROM derived_index_chunks
     WHERE project_id = ? AND generation_id = ? AND ${scopeClause} AND model_sig = ? AND embedding_dim = ?
       AND embedding_blob IS NOT NULL AND chapter_id IN (SELECT value FROM json_each(?)) ORDER BY chapter_id ASC, chunk_index ASC`,
    )
    .all(
      input.projectId,
      generationId,
      input.modelSig,
      input.embeddingDim,
      JSON.stringify(chapterIds),
    ) as ChunkVecRow[];

  const normalized = rows.flatMap((row) => {
    const unitId = input.unitChapterMap[row.chapter_id];
    const decoded = unitId ? decodeFloat32Blob(row.embedding_blob, row.embedding_dim) : null;
    const unitVec =
      decoded && decoded.length === input.embeddingDim ? normalizeVectorL2(decoded) : null;
    return unitId && unitVec ? [{ row, unitId, unitVec, blob: encodeFloat32Blob(unitVec) }] : [];
  });
  if (normalized.length < 2) return [];
  const minCosine = input.minCosine ?? 0.78;
  const topKPerChunk = Math.max(2, Math.min(16, input.topKPerChunk ?? 5));
  const blobs = normalized.map((n) => n.blob);
  const parent = normalized.map((_, i) => i);
  const find = (x: number): number => {
    while (parent[x] !== x) {
      parent[x] = parent[parent[x]!]!;
      x = parent[x]!;
    }
    return x;
  };
  const edgeScores = new Map<string, number>();

  for (let i = 0; i < normalized.length; i += 1) {
    const src = normalized[i]!;
    for (const hit of batchCosineTopK(
      src.unitVec,
      blobs,
      input.embeddingDim,
      topKPerChunk + 1,
      minCosine,
      true,
    )) {
      if (hit.index <= i) continue;
      const dst = normalized[hit.index];
      if (!dst || dst.unitId === src.unitId) continue;
      const ra = find(i);
      const rb = find(hit.index);
      if (ra !== rb) parent[rb] = ra;
      edgeScores.set(`${i}:${hit.index}`, hit.cosine);
    }
  }

  const groups = new Map<number, number[]>();
  normalized.forEach((_, i) => {
    const r = find(i);
    const list = groups.get(r) ?? [];
    list.push(i);
    groups.set(r, list);
  });
  const clusters: CrossUnitBeatCluster[] = [];
  for (const indices of groups.values()) {
    const unitSet = new Set(indices.map((idx) => normalized[idx]!.unitId));
    if (unitSet.size < 2) continue;
    const indexSet = new Set(indices);
    let sum = 0;
    let count = 0;
    for (const [k, s] of edgeScores.entries()) {
      const [a, b] = k.split(':').map(Number);
      if (indexSet.has(a!) && indexSet.has(b!)) {
        sum += s;
        count += 1;
      }
    }
    const members: CrossUnitBeatClusterMember[] = indices.map((idx) => {
      const item = normalized[idx]!;
      const compact = item.row.text_content.replace(/\s+/g, ' ').trim();
      return {
        chunkKey: item.row.chunk_key,
        chapterId: item.row.chapter_id,
        unitId: item.unitId,
        excerpt: compact.length <= 140 ? compact : `${compact.slice(0, 139)}…`,
      };
    });
    clusters.push({
      clusterId: `beat_cluster_${members[0]!.chunkKey}`,
      avgCosine: Number((count > 0 ? sum / count : minCosine).toFixed(4)),
      unitIds: [...unitSet].sort(),
      chapterIds: [...new Set(members.map((m) => m.chapterId))].sort(),
      members,
    });
  }
  clusters.sort((a, b) => b.avgCosine - a.avgCosine || b.members.length - a.members.length);
  return clusters.slice(0, Math.max(1, Math.min(30, input.maxClusters ?? 12)));
}
