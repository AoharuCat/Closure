import {
  isSceneInEpisode,
  resolveSceneTimePlan,
  sceneGraphSchema,
  type NativeReadContext,
  type SceneGraph,
} from '@closure/shared-contracts';
import { pruneNarrativeTimeForDroppedNodes } from './sceneGraphNarrativePrune';

export interface SceneGraphEpisodeFilterSummary {
  episodeId: string;
  matchedScenes: number;
  totalScenes: number;
  matchedEdges?: number;
  totalEdges?: number;
}

export function extractEpisodeIdParam(params: unknown): string | undefined {
  if (!params || typeof params !== 'object') return undefined;
  const raw = (params as { episodeId?: unknown }).episodeId;
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function filterSceneGraphByEpisode(
  graph: SceneGraph,
  episodeId: string,
): { graph: SceneGraph; episodeFilter: SceneGraphEpisodeFilterSummary } {
  const matchedNodes = graph.nodes.filter((node) => isSceneInEpisode(node, episodeId));
  const matchedIds = new Set(matchedNodes.map((node) => node.id));
  const matchedEdges = graph.edges.filter(
    (edge) => matchedIds.has(edge.from) || matchedIds.has(edge.to),
  );
  return {
    graph: { ...graph, nodes: matchedNodes, edges: matchedEdges },
    episodeFilter: {
      episodeId,
      matchedScenes: matchedNodes.length,
      totalScenes: graph.nodes.length,
      matchedEdges: matchedEdges.length,
      totalEdges: graph.edges.length,
    },
  };
}

export function filterBoundedGraphByEpisode(
  graph: SceneGraph,
  episodeId: string,
  collectAnchorIdsDeep: (value: unknown, out: Set<string>) => void,
): { graph: SceneGraph; episodeFilter: SceneGraphEpisodeFilterSummary } {
  const matchedNodes = graph.nodes.filter((node) => isSceneInEpisode(node, episodeId));
  const matchedIds = new Set(matchedNodes.map((node) => node.id));
  const matchedEdges = graph.edges.filter(
    (edge) => matchedIds.has(edge.from) || matchedIds.has(edge.to),
  );
  const nextNt = pruneNarrativeTimeForDroppedNodes(
    graph,
    matchedNodes,
    matchedIds,
    collectAnchorIdsDeep,
  );
  return {
    graph: {
      ...graph,
      nodes: matchedNodes,
      edges: matchedEdges,
      ...(nextNt ? { narrativeTime: nextNt } : { narrativeTime: undefined }),
    },
    episodeFilter: {
      episodeId,
      matchedScenes: matchedNodes.length,
      totalScenes: graph.nodes.length,
      matchedEdges: matchedEdges.length,
      totalEdges: graph.edges.length,
    },
  };
}

export function applyOptionalEpisodeFilterPayload(
  projected: SceneGraph,
  episodeId: string | undefined,
  extraPayload?: Record<string, unknown>,
): { payload: Record<string, unknown>; episodeFilter?: SceneGraphEpisodeFilterSummary } {
  if (!episodeId) {
    return { payload: extraPayload ? { ...projected, ...extraPayload } : { ...projected } };
  }
  const filtered = filterSceneGraphByEpisode(projected, episodeId);
  return {
    payload: {
      ...filtered.graph,
      ...(extraPayload ?? {}),
      episodeFilter: filtered.episodeFilter,
    },
    episodeFilter: filtered.episodeFilter,
  };
}

export function buildAuthorPlanSceneRows(graph: SceneGraph) {
  return graph.nodes.map((node) => ({
    sceneId: node.id,
    storyTime: node.storyTime,
    ...(node.storyTimeLabel !== undefined ? { storyTimeLabel: node.storyTimeLabel } : {}),
    ...(node.literaryTime !== undefined ? { literaryTime: node.literaryTime } : {}),
    presentationOrder: { ...node.presentationOrder },
    ...(node.timePlanRef
      ? {
          timePlanRef: { ...node.timePlanRef },
          authorTimePlan: resolveSceneTimePlan(graph, node.timePlanRef),
        }
      : { timeStatus: 'unknown' as const }),
  }));
}

export function buildBoundedTimeHorizonSceneRows(graph: SceneGraph) {
  return graph.nodes.map((node) => ({
    sceneId: node.id,
    ...(node.title !== undefined ? { title: node.title } : {}),
    ...(node.summary !== undefined ? { summary: node.summary } : {}),
    ...(node.episodeId !== undefined ? { episodeId: node.episodeId } : {}),
    role: node.role,
    ...(node.outcomeType !== undefined ? { outcomeType: node.outcomeType } : {}),
    ...(node.pacingRole !== undefined ? { pacingRole: node.pacingRole } : {}),
    ...(node.assetRefs !== undefined ? { assetRefs: [...node.assetRefs] } : {}),
    ...(node.location_refs !== undefined ? { location_refs: [...node.location_refs] } : {}),
    ...(node.spatialTransition !== undefined ? { spatialTransition: node.spatialTransition } : {}),
    ...(node.craftBlueprint !== undefined ? { craftBlueprint: node.craftBlueprint } : {}),
    ...(node.craftBlueprint?.authoredBy !== undefined
      ? { authoredBy: node.craftBlueprint.authoredBy }
      : {}),
    storyTime: node.storyTime,
    ...(node.storyTimeLabel !== undefined ? { storyTimeLabel: node.storyTimeLabel } : {}),
    ...(node.literaryTime !== undefined ? { literaryTime: node.literaryTime } : {}),
    presentationOrder: { ...node.presentationOrder },
    ...(node.timePlanRef
      ? {
          timePlanRef: { ...node.timePlanRef },
          authorTimePlan: resolveSceneTimePlan(graph, node.timePlanRef),
        }
      : { timeStatus: 'unknown' as const }),
  }));
}

export function collectAnchorIdsDeep(value: unknown, out: Set<string>): void {
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) collectAnchorIdsDeep(item, out);
    return;
  }
  const rec = value as Record<string, unknown>;
  if (typeof rec.anchorId === 'string' && rec.anchorId.length > 0) {
    out.add(rec.anchorId);
  }
  for (const child of Object.values(rec)) collectAnchorIdsDeep(child, out);
}

/** Chapter-bounded time-horizon projection stripping future scenes, plans, and anchors. */
export function projectBoundedTimeHorizonGraph(
  graph: SceneGraph,
  readContext: NativeReadContext,
): SceneGraph {
  if (readContext.h.kind === 'whole-book-author-plan' && readContext.pov.kind === 'author') {
    return structuredClone(graph);
  }
  if (readContext.h.kind !== 'chapter-bounded') {
    return sceneGraphSchema.parse({ version: graph.version, updatedBy: graph.updatedBy });
  }
  const targetOrdinal = readContext.h.targetOrdinal;
  const eligible = new Set<string>();
  readContext.presentationOrder.orderedEpisodeIds.forEach((episodeId, ordinal) => {
    if (ordinal <= targetOrdinal) eligible.add(episodeId);
  });
  const anchorsOf = (node: SceneGraph['nodes'][number]): string[] =>
    [
      node.episodeId,
      ...(
        (node as { presentationSpans?: ReadonlyArray<{ episodeId?: string }> }).presentationSpans ??
        []
      ).map((span) => span.episodeId),
    ].filter((value): value is string => typeof value === 'string' && value.length > 0);

  const keptNodes = graph.nodes
    .filter((node) => {
      const anchors = anchorsOf(node);
      return anchors.length > 0 && anchors.every((episodeId) => eligible.has(episodeId));
    })
    .map((node) => {
      const {
        lineTags: _dropLines,
        origin_ref: _dropOrigin,
        art_overrides: _dropArt,
        ...safe
      } = node as typeof node & { origin_ref?: unknown; art_overrides?: unknown };
      return { ...structuredClone(safe), lineTags: [] } as SceneGraph['nodes'][number];
    });

  const keptIds = new Set(keptNodes.map((n) => n.id));
  const keptEdges = structuredClone(
    graph.edges.filter((edge) => keptIds.has(edge.from) && keptIds.has(edge.to)),
  );
  const nt = graph.narrativeTime;
  if (!nt) {
    return {
      version: graph.version,
      updatedBy: graph.updatedBy,
      art_overrides: [],
      nodes: keptNodes,
      edges: keptEdges,
      lines: [],
    };
  }
  const keptPlanIds = new Set(
    keptNodes
      .map((n) => n.timePlanRef?.planId)
      .filter((id): id is string => typeof id === 'string' && id.length > 0),
  );
  const keptPlans = structuredClone(nt.plans.filter((p) => keptPlanIds.has(p.planId)));
  const referencedAnchorIds = new Set<string>();
  for (const plan of keptPlans) collectAnchorIdsDeep(plan, referencedAnchorIds);
  const anchorById = new Map(nt.anchors.map((a) => [a.anchorId, a] as const));
  const queue = [...referencedAnchorIds];
  while (queue.length > 0) {
    const id = queue.pop()!;
    const anchor = anchorById.get(id);
    if (!anchor) continue;
    const nested = new Set<string>();
    collectAnchorIdsDeep(anchor, nested);
    for (const nextId of nested) {
      if (!referencedAnchorIds.has(nextId)) {
        referencedAnchorIds.add(nextId);
        queue.push(nextId);
      }
    }
  }
  const keptAnchors = structuredClone(
    nt.anchors.filter((a) => referencedAnchorIds.has(a.anchorId)),
  );
  return {
    version: graph.version,
    updatedBy: graph.updatedBy,
    art_overrides: [],
    nodes: keptNodes,
    edges: keptEdges,
    lines: [],
    narrativeTime: {
      ...structuredClone(nt),
      calendars: structuredClone(nt.calendars),
      plans: keptPlans,
      anchors: keptAnchors,
    },
  };
}
