import type Database from 'better-sqlite3';
import type { EffectiveRatingTrack, RatingScope } from '@closure/shared-contracts';
import { resolveAllowedRatingScopes } from '../db/projectLedgerEvents';

/**
 * Lightweight StoryGraph (~450L) for Closure 0.5.0+ 3-Way Orthogonal Retrieval (100% clean-room TS):
 * - Chapter-ordered directed co-occurrence edges (`chapterOrder`, `srcNodeId -> tgtNodeId`, `weight`, `ratingScope`);
 * - Real-time pruning by `chapterTimeHorizon` (anti-spoiler) and `ratingScope` (dual-track Fail-Closed);
 * - `1 / sqrt(inDegree)` hub-damped 2-hop bounded diffusion so protagonist super-hubs do not drown long-tail clues;
 * - Graph degeneration auto-fallback guard `omega`: detects sparse, disconnected/island, or hub-dominated
 *   degenerate topologies and scales graph fusion weight smoothly toward 0 (triggering FTS5 + sqlite-vec fallback).
 */

export interface StoryGraphNode {
  readonly nodeId: string;
  readonly label: string;
  readonly name: string;
  readonly ratingScope: RatingScope;
  readonly aliases?: readonly string[];
}

export interface StoryGraphEdge {
  readonly edgeId: string;
  readonly srcNodeId: string;
  readonly tgtNodeId: string;
  readonly relationType: string;
  readonly chapterId: string | null;
  readonly chapterOrder: number;
  readonly weight: number;
  readonly ratingScope: RatingScope;
  readonly evidenceChunkIds: readonly string[];
}

export interface StoryGraphHealthMetrics {
  /** Overall graph health factor in `[0, 1]`. Values below `omegaFallbackThreshold` trigger fallback. */
  readonly omega: number;
  readonly degradedFallback: boolean;
  readonly activeNodeCount: number;
  readonly activeEdgeCount: number;
  readonly giantComponentRatio: number;
  readonly densityScore: number;
  readonly hubDominancePenalty: number;
  readonly reason:
    | 'healthy'
    | 'empty'
    | 'too-sparse'
    | 'fragmented-islands'
    | 'hub-noise-degenerate';
}

export interface StoryGraphDiffuseOptions {
  readonly seedNodeIds: readonly string[];
  readonly chapterTimeHorizon: number;
  readonly targetTrack?: EffectiveRatingTrack;
  readonly ratingScope?: RatingScope;
  /** Maximum hops (hard-capped to 2). Default: 2. */
  readonly maxHops?: number;
  /** Per-hop decay factor in `(0, 1]`. Default: 0.65. */
  readonly hopDecay?: number;
  /** Maximum frontier nodes expanded per hop. Default: 32. */
  readonly maxFrontierPerHop?: number;
  /** Maximum total visited nodes. Default: 128. */
  readonly maxVisitedNodes?: number;
  /** Threshold below which `omega` triggers fallback to FTS5 + sqlite-vec. Default: 0.35. */
  readonly omegaFallbackThreshold?: number;
  /** Minimum active edges required before graph is considered non-sparse. Default: 3. */
  readonly minHealthyEdges?: number;
  /** Maximum top-K scored nodes/chunks returned. Default: 24. */
  readonly topK?: number;
}

export interface StoryGraphActivatedNode {
  readonly nodeId: string;
  readonly name: string;
  readonly label: string;
  readonly hop: number;
  readonly inDegree: number;
  readonly rawScore: number;
  readonly dampedScore: number;
  readonly evidenceChunkIds: readonly string[];
  readonly maxChapterOrder: number;
}

export interface StoryGraphDiffusionResult {
  readonly health: StoryGraphHealthMetrics;
  readonly activatedNodes: StoryGraphActivatedNode[];
  readonly evidenceChunks: Array<{
    readonly chunkId: string;
    readonly score: number;
    readonly viaNodeIds: readonly string[];
    readonly chapterOrder: number;
  }>;
}

function normalizeScope(scope?: RatingScope): RatingScope {
  return scope === 'adult_only' ? 'adult_only' : 'general';
}

function parseJsonStringArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

/**
 * Persist a StoryGraph snapshot (nodes + chapter-ordered directed edges) into `.closure/project.sqlite`.
 */
export function writeStoryGraphSnapshot(
  db: Database.Database,
  input: {
    readonly projectId: string;
    readonly graphGeneration: number;
    readonly nodes: readonly StoryGraphNode[];
    readonly edges: readonly StoryGraphEdge[];
    readonly nowMs?: number;
  },
): { nodesWritten: number; edgesWritten: number } {
  const now = input.nowMs ?? Date.now();
  const tx = db.transaction(() => {
    // Prune superseded prior generations alongside current generation in the same transaction to prevent unbounded DB bloat.
    db.prepare(
      'DELETE FROM project_story_graph_edges WHERE graph_generation <= ? AND project_id = ?',
    ).run(input.graphGeneration, input.projectId);
    db.prepare(
      'DELETE FROM project_graph_nodes WHERE graph_generation <= ? AND project_id = ?',
    ).run(input.graphGeneration, input.projectId);

    const insertNode = db.prepare(
      `INSERT INTO project_graph_nodes (
         graph_generation, node_id, project_id, label, name, rating_scope, properties_json, updated_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const node of input.nodes) {
      insertNode.run(
        input.graphGeneration,
        node.nodeId,
        input.projectId,
        node.label,
        node.name,
        normalizeScope(node.ratingScope),
        JSON.stringify({ aliases: node.aliases ?? [] }),
        now,
      );
    }

    const insertEdge = db.prepare(
      `INSERT INTO project_story_graph_edges (
         graph_generation, edge_id, project_id, src_node_id, tgt_node_id, relation_type,
         chapter_id, chapter_order, weight, rating_scope, evidence_chunk_ids_json, updated_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const edge of input.edges) {
      insertEdge.run(
        input.graphGeneration,
        edge.edgeId,
        input.projectId,
        edge.srcNodeId,
        edge.tgtNodeId,
        edge.relationType,
        edge.chapterId,
        edge.chapterOrder,
        Number.isFinite(edge.weight) && edge.weight > 0 ? edge.weight : 1.0,
        normalizeScope(edge.ratingScope),
        JSON.stringify(edge.evidenceChunkIds),
        now,
      );
    }

    return { nodesWritten: input.nodes.length, edgesWritten: input.edges.length };
  });

  return tx();
}

/**
 * Load a StoryGraph from `.closure/project.sqlite` pre-pruned by `chapterTimeHorizon` and `ratingScope`.
 */
export function loadPrunedStoryGraphFromDb(
  db: Database.Database,
  options: {
    readonly projectId: string;
    readonly graphGeneration?: number;
    readonly chapterTimeHorizon: number;
    readonly targetTrack?: EffectiveRatingTrack;
    readonly ratingScope?: RatingScope;
  },
): { nodes: StoryGraphNode[]; edges: StoryGraphEdge[]; graphGeneration: number } {
  let graphGeneration = options.graphGeneration;
  if (graphGeneration === undefined) {
    const row = db
      .prepare(
        'SELECT MAX(graph_generation) AS max_gen FROM project_story_graph_edges WHERE project_id = ?',
      )
      .get(options.projectId) as { max_gen: number | null } | undefined;
    graphGeneration = row?.max_gen ?? 0;
  }

  const allowedScopes = resolveAllowedRatingScopes(options);
  const scopeFilter = allowedScopes.length === 1 ? 'AND rating_scope = ?' : '';
  const nodeParams: unknown[] = [graphGeneration, options.projectId];
  const edgeParams: unknown[] = [graphGeneration, options.projectId, options.chapterTimeHorizon];
  if (allowedScopes.length === 1) {
    nodeParams.push(allowedScopes[0]);
    edgeParams.push(allowedScopes[0]);
  }

  const nodeRows = db
    .prepare(
      `SELECT node_id, label, name, rating_scope, properties_json
       FROM project_graph_nodes
       WHERE graph_generation = ? AND project_id = ? ${scopeFilter}`,
    )
    .all(...nodeParams) as Array<Record<string, unknown>>;

  const edgeRows = db
    .prepare(
      `SELECT edge_id, src_node_id, tgt_node_id, relation_type, chapter_id,
              chapter_order, weight, rating_scope, evidence_chunk_ids_json
       FROM project_story_graph_edges
       WHERE graph_generation = ? AND project_id = ? AND chapter_order <= ? ${scopeFilter}
       ORDER BY chapter_order ASC, edge_id ASC`,
    )
    .all(...edgeParams) as Array<Record<string, unknown>>;

  const nodes: StoryGraphNode[] = nodeRows.map((row) => {
    let aliases: string[] = [];
    try {
      const parsed = JSON.parse(String(row.properties_json ?? '{}')) as { aliases?: unknown };
      if (Array.isArray(parsed.aliases)) {
        aliases = parsed.aliases.filter((a): a is string => typeof a === 'string');
      }
    } catch {
      aliases = [];
    }
    return {
      nodeId: String(row.node_id),
      label: String(row.label),
      name: String(row.name),
      ratingScope: normalizeScope(row.rating_scope as RatingScope),
      aliases,
    };
  });

  const nodeIdSet = new Set(nodes.map((n) => n.nodeId));
  const edges: StoryGraphEdge[] = edgeRows
    .map((row) => ({
      edgeId: String(row.edge_id),
      srcNodeId: String(row.src_node_id),
      tgtNodeId: String(row.tgt_node_id),
      relationType: String(row.relation_type),
      chapterId: row.chapter_id == null ? null : String(row.chapter_id),
      chapterOrder: Number(row.chapter_order),
      weight: Number(row.weight ?? 1.0),
      ratingScope: normalizeScope(row.rating_scope as RatingScope),
      evidenceChunkIds: parseJsonStringArray(row.evidence_chunk_ids_json as string | undefined),
    }))
    .filter((edge) => nodeIdSet.has(edge.srcNodeId) && nodeIdSet.has(edge.tgtNodeId));

  return { nodes, edges, graphGeneration };
}

/**
 * Compute graph degeneration guard `omega ∈ [0, 1]` on the horizon- & scope-pruned active graph.
 * Penalizes:
 * 1. Empty or ultra-sparse edge sets (`activeEdgeCount < minHealthyEdges`);
 * 2. Fragmented island topologies (low giant-component ratio across active nodes);
 * 3. Severe hub/noise collapse (e.g., extreme degree concentration or self-loop noise).
 */
export function computeGraphHealthOmega(
  nodes: readonly StoryGraphNode[],
  edges: readonly StoryGraphEdge[],
  options?: {
    readonly omegaFallbackThreshold?: number;
    readonly minHealthyEdges?: number;
  },
): StoryGraphHealthMetrics {
  const threshold = options?.omegaFallbackThreshold ?? 0.35;
  const minHealthyEdges = Math.max(1, options?.minHealthyEdges ?? 3);

  const nonSelfEdges = edges.filter((e) => e.srcNodeId !== e.tgtNodeId && e.weight > 0);
  if (nodes.length === 0 || nonSelfEdges.length === 0) {
    return {
      omega: 0,
      degradedFallback: true,
      activeNodeCount: nodes.length,
      activeEdgeCount: 0,
      giantComponentRatio: 0,
      densityScore: 0,
      hubDominancePenalty: 1,
      reason: 'empty',
    };
  }

  // Undirected adjacency for connected-component analysis over edge-bearing nodes only
  // (0-edge isolated setting cards must not drag giantComponentRatio down to trigger false degeneration).
  const adj = new Map<string, Set<string>>();
  const degree = new Map<string, number>();
  for (const edge of nonSelfEdges) {
    if (!adj.has(edge.srcNodeId)) adj.set(edge.srcNodeId, new Set());
    if (!adj.has(edge.tgtNodeId)) adj.set(edge.tgtNodeId, new Set());
    adj.get(edge.srcNodeId)!.add(edge.tgtNodeId);
    adj.get(edge.tgtNodeId)!.add(edge.srcNodeId);
    degree.set(edge.srcNodeId, (degree.get(edge.srcNodeId) ?? 0) + 1);
    degree.set(edge.tgtNodeId, (degree.get(edge.tgtNodeId) ?? 0) + 1);
  }

  const visited = new Set<string>();
  let giantSize = 0;
  for (const nodeId of adj.keys()) {
    if (visited.has(nodeId)) continue;
    const queue = [nodeId];
    visited.add(nodeId);
    let compSize = 0;
    while (queue.length > 0) {
      const cur = queue.pop()!;
      compSize += 1;
      for (const nxt of adj.get(cur) ?? []) {
        if (!visited.has(nxt)) {
          visited.add(nxt);
          queue.push(nxt);
        }
      }
    }
    if (compSize > giantSize) giantSize = compSize;
  }

  const activeNodeCount = adj.size;
  const activeEdgeCount = nonSelfEdges.length;
  const giantComponentRatio = activeNodeCount > 0 ? giantSize / activeNodeCount : 0;

  // Density score ramps smoothly up to 1.0 once avg degree >= 1.5 and edge count >= minHealthyEdges.
  const avgDegree = (2 * activeEdgeCount) / Math.max(1, activeNodeCount);
  const edgeSupportFactor = Math.min(1, activeEdgeCount / minHealthyEdges);
  const densityScore = Math.min(1, (avgDegree / 1.5) * edgeSupportFactor);

  // Noise / hub-collapse guard: if almost all edges collapse onto a single noisy hub with huge edge-to-node ratio
  // or self-loop ratio is dominant, penalize omega.
  const selfLoopRatio = edges.length > 0 ? (edges.length - nonSelfEdges.length) / edges.length : 0;
  const maxDegree = Math.max(0, ...degree.values());
  const totalDegreeSum = [...degree.values()].reduce((a, b) => a + b, 0);
  const hubShare = totalDegreeSum > 0 ? maxDegree / totalDegreeSum : 1;
  // In a star graph, hubShare = 0.5; only penalize extreme hub dominance (>0.48 with high degree) or heavy self-loops.
  const hubExcess =
    activeNodeCount >= 5 && hubShare > 0.45 ? Math.min(0.65, (hubShare - 0.45) * 4) : 0;
  const hubDominancePenalty = Math.max(0.1, 1 - hubExcess - selfLoopRatio * 0.8);

  const rawOmega =
    edgeSupportFactor * (0.45 * giantComponentRatio + 0.55 * densityScore) * hubDominancePenalty;
  const omega = Number(Math.max(0, Math.min(1, rawOmega)).toFixed(4));
  const degradedFallback = omega < threshold;

  let reason: StoryGraphHealthMetrics['reason'] = 'healthy';
  if (degradedFallback) {
    if (activeEdgeCount < minHealthyEdges) {
      reason = 'too-sparse';
    } else if (giantComponentRatio < 0.4) {
      reason = 'fragmented-islands';
    } else {
      reason = 'hub-noise-degenerate';
    }
  }

  return {
    omega,
    degradedFallback,
    activeNodeCount,
    activeEdgeCount,
    giantComponentRatio: Number(giantComponentRatio.toFixed(4)),
    densityScore: Number(densityScore.toFixed(4)),
    hubDominancePenalty: Number(hubDominancePenalty.toFixed(4)),
    reason,
  };
}

/**
 * Match query text against pruned StoryGraph node names and aliases to extract initial seed node IDs.
 */
export function matchStoryGraphSeeds(
  query: string,
  nodes: readonly StoryGraphNode[],
  maxSeeds = 8,
): string[] {
  const qLower = query.trim().toLowerCase();
  if (!qLower) return [];

  const scored: Array<{ nodeId: string; matchLen: number }> = [];
  for (const node of nodes) {
    const candidates = [node.name, ...(node.aliases ?? [])]
      .map((s) => s.trim())
      .filter((s) => s.length >= 2);
    let bestLen = 0;
    for (const term of candidates) {
      if (qLower.includes(term.toLowerCase())) {
        bestLen = Math.max(bestLen, term.length);
      }
    }
    if (bestLen > 0) {
      scored.push({ nodeId: node.nodeId, matchLen: bestLen });
    }
  }

  scored.sort((a, b) => b.matchLen - a.matchLen || a.nodeId.localeCompare(b.nodeId));
  return scored.slice(0, maxSeeds).map((s) => s.nodeId);
}

/**
 * Execute `1 / sqrt(inDegree)` hub-damped 2-hop bounded diffusion on a StoryGraph,
 * enforcing real-time `chapterTimeHorizon` + `ratingScope` pruning and `omega` auto-fallback.
 */
export function diffuseStoryGraph(
  nodes: readonly StoryGraphNode[],
  edges: readonly StoryGraphEdge[],
  options: StoryGraphDiffuseOptions,
): StoryGraphDiffusionResult {
  const allowedScopes = resolveAllowedRatingScopes(options);
  const scopeSet = new Set<RatingScope>(allowedScopes);

  // Real-time strict pruning by ratingScope, chapterTimeHorizon, and non-self-loop edges
  const prunedNodes = nodes.filter((n) => scopeSet.has(n.ratingScope));
  const nodeById = new Map(prunedNodes.map((n) => [n.nodeId, n]));
  const prunedEdges = edges.filter(
    (e) =>
      scopeSet.has(e.ratingScope) &&
      e.chapterOrder <= options.chapterTimeHorizon &&
      e.weight > 0 &&
      e.srcNodeId !== e.tgtNodeId &&
      nodeById.has(e.srcNodeId) &&
      nodeById.has(e.tgtNodeId),
  );

  const health = computeGraphHealthOmega(prunedNodes, prunedEdges, {
    omegaFallbackThreshold: options.omegaFallbackThreshold,
    minHealthyEdges: options.minHealthyEdges,
  });

  if (health.degradedFallback || options.seedNodeIds.length === 0) {
    return { health, activatedNodes: [], evidenceChunks: [] };
  }

  // Build directed outgoing adjacency + exact inDegree per target node on the pruned subgraph.
  const outgoing = new Map<string, StoryGraphEdge[]>();
  const inDegree = new Map<string, number>();
  for (const node of prunedNodes) {
    outgoing.set(node.nodeId, []);
    inDegree.set(node.nodeId, 0);
  }
  for (const edge of prunedEdges) {
    outgoing.get(edge.srcNodeId)!.push(edge);
    inDegree.set(edge.tgtNodeId, (inDegree.get(edge.tgtNodeId) ?? 0) + 1);
  }

  const maxHops = Math.min(2, Math.max(1, Math.floor(options.maxHops ?? 2)));
  const hopDecay = Math.min(1, Math.max(0.05, options.hopDecay ?? 0.65));
  const maxFrontier = Math.max(4, Math.floor(options.maxFrontierPerHop ?? 32));
  const maxVisited = Math.max(8, Math.floor(options.maxVisitedNodes ?? 128));
  const topK = Math.max(1, Math.floor(options.topK ?? 24));

  const nodeScores = new Map<
    string,
    {
      rawScore: number;
      dampedScore: number;
      hop: number;
      evidenceChunks: Set<string>;
      maxChapterOrder: number;
    }
  >();
  const chunkAccumulator = new Map<
    string,
    { score: number; viaNodeIds: Set<string>; chapterOrder: number }
  >();

  let frontier = new Map<string, number>();
  for (const seed of options.seedNodeIds) {
    if (!nodeById.has(seed)) continue;
    frontier.set(seed, 1.0);
    const seedDeg = Math.max(1, inDegree.get(seed) ?? 1);
    nodeScores.set(seed, {
      rawScore: 1.0,
      dampedScore: 1.0 / Math.sqrt(seedDeg),
      hop: 0,
      evidenceChunks: new Set(),
      maxChapterOrder: 0,
    });
  }

  for (let hop = 1; hop <= maxHops; hop++) {
    if (frontier.size === 0 || nodeScores.size >= maxVisited) break;
    const nextFrontier = new Map<string, number>();

    // Bounded frontier: expand top-scoring frontier nodes only.
    const rankedFrontier = [...frontier.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, maxFrontier);

    for (const [srcId, srcMass] of rankedFrontier) {
      const outEdges = outgoing.get(srcId) ?? [];
      if (outEdges.length === 0) continue;
      const totalOutWeight = outEdges.reduce((sum, e) => sum + e.weight, 0);
      if (totalOutWeight <= 0) continue;

      for (const edge of outEdges) {
        const tgtId = edge.tgtNodeId;
        const tgtInDeg = Math.max(1, inDegree.get(tgtId) ?? 1);
        const transitionProb = edge.weight / totalOutWeight;
        const rawDelta = srcMass * hopDecay * transitionProb;
        // Core hub suppression invariant: 1 / sqrt(inDegree).
        // `omega` is applied once at RRF fusion weight (never multiplied per hop to avoid omega^3 attenuation).
        const hubDamping = 1 / Math.sqrt(tgtInDeg);
        const dampedDelta = rawDelta * hubDamping;

        const existing = nodeScores.get(tgtId);
        if (!existing && nodeScores.size >= maxVisited) continue;

        if (existing) {
          existing.rawScore += rawDelta;
          existing.dampedScore += dampedDelta;
          existing.maxChapterOrder = Math.max(existing.maxChapterOrder, edge.chapterOrder);
          for (const cid of edge.evidenceChunkIds) existing.evidenceChunks.add(cid);
        } else {
          nodeScores.set(tgtId, {
            rawScore: rawDelta,
            dampedScore: dampedDelta,
            hop,
            evidenceChunks: new Set(edge.evidenceChunkIds),
            maxChapterOrder: edge.chapterOrder,
          });
        }

        nextFrontier.set(tgtId, (nextFrontier.get(tgtId) ?? 0) + dampedDelta);

        for (const chunkId of edge.evidenceChunkIds) {
          const prevChunk = chunkAccumulator.get(chunkId);
          if (prevChunk) {
            prevChunk.score += dampedDelta;
            prevChunk.viaNodeIds.add(tgtId);
            prevChunk.chapterOrder = Math.max(prevChunk.chapterOrder, edge.chapterOrder);
          } else {
            chunkAccumulator.set(chunkId, {
              score: dampedDelta,
              viaNodeIds: new Set([tgtId]),
              chapterOrder: edge.chapterOrder,
            });
          }
        }
      }
    }

    frontier = nextFrontier;
  }

  const activatedNodes: StoryGraphActivatedNode[] = [...nodeScores.entries()]
    .filter(([_, st]) => st.hop > 0)
    .map(([nodeId, st]) => {
      const node = nodeById.get(nodeId)!;
      return {
        nodeId,
        name: node.name,
        label: node.label,
        hop: st.hop,
        inDegree: inDegree.get(nodeId) ?? 0,
        rawScore: Number(st.rawScore.toFixed(6)),
        dampedScore: Number(st.dampedScore.toFixed(6)),
        evidenceChunkIds: [...st.evidenceChunks],
        maxChapterOrder: st.maxChapterOrder,
      };
    })
    .sort((a, b) => b.dampedScore - a.dampedScore || a.nodeId.localeCompare(b.nodeId))
    .slice(0, topK);

  const evidenceChunks = [...chunkAccumulator.entries()]
    .map(([chunkId, acc]) => ({
      chunkId,
      score: Number(acc.score.toFixed(6)),
      viaNodeIds: [...acc.viaNodeIds],
      chapterOrder: acc.chapterOrder,
    }))
    .sort((a, b) => b.score - a.score || a.chunkId.localeCompare(b.chunkId))
    .slice(0, topK);

  return { health, activatedNodes, evidenceChunks };
}
