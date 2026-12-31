import { useMemo } from 'react';
import {
  validateSceneGraph,
  type SceneGraph,
  type SceneGraphIssue,
  type WorldSimDashboardState,
} from '@closure/shared-contracts';
import type { AtlasProjectSnapshot, SpatialContinuityIssue } from '../../shared/api/atlasEcosystem';
import type { NovelChapterMeta } from '../../shared/store/novelChapterSlice';
import { findChapterForEpisode } from '../outline/episodeWritingBridge';
import { matchSceneUndercurrents } from './stream/analysisLensModel';
import { auditTwistFairness, buildTwistFairnessIssues } from './twistFairnessModel';
import { edgesTouchingNode } from './sceneGraphEditModel';
import { PENDING_CHAPTER_SENTINEL } from './stream/sceneGraphGuards';
import {
  formatSceneIdentity,
  resolveSceneActs,
  resolveSceneEpisode,
  type EpisodeOutline,
  type OutlineV2,
  type SceneNode,
} from './sceneDetailHelpers';

export interface SceneDetailDerivedInput {
  node: SceneNode;
  sceneGraph: SceneGraph;
  validationOverlayOn: boolean;
  spatialValidationEnabled: boolean;
  episodeOutlines: EpisodeOutline[] | undefined;
  outline: OutlineV2 | undefined;
  rawAssetCards: unknown;
  rawPromiseRegistry: unknown;
  atlasContinuityIssues: readonly SpatialContinuityIssue[];
  atlasSnapshot: AtlasProjectSnapshot | null;
  worldSimDashboard: WorldSimDashboardState | null;
  novelChapters: readonly NovelChapterMeta[];
  t: (key: string, vars?: Record<string, string | number>) => string;
}

export function useSceneDetailDerived(input: SceneDetailDerivedInput) {
  const {
    node,
    sceneGraph,
    validationOverlayOn,
    spatialValidationEnabled,
    episodeOutlines,
    outline,
    rawAssetCards,
    rawPromiseRegistry,
    atlasContinuityIssues,
    atlasSnapshot,
    worldSimDashboard,
    novelChapters,
    t,
  } = input;

  const graphIssues = useMemo<SceneGraphIssue[]>(
    () =>
      validationOverlayOn
        ? [
            ...validateSceneGraph(sceneGraph),
            ...buildTwistFairnessIssues({
              sceneGraph,
              rawEpisodes: episodeOutlines,
              rawOutline: outline,
              rawAssetCards,
              rawPromiseRegistry,
            }),
          ]
        : [],
    [sceneGraph, validationOverlayOn, episodeOutlines, outline, rawAssetCards, rawPromiseRegistry],
  );
  const nodeIssues = useMemo(
    () =>
      graphIssues.filter((i) => i.targets.some((tg) => tg.kind === 'node' && tg.id === node.id)),
    [graphIssues, node.id],
  );
  const nodeSpatialIssues = useMemo(
    () =>
      validationOverlayOn || spatialValidationEnabled
        ? atlasContinuityIssues.filter((i) => i.sceneId === node.id)
        : [],
    [atlasContinuityIssues, node.id, validationOverlayOn, spatialValidationEnabled],
  );
  const locationCards = useMemo(() => {
    if (!Array.isArray(rawAssetCards)) return [] as Array<{ id: string; name: string }>;
    return rawAssetCards
      .filter(
        (c: unknown): c is { id: string; type: string; name: string } =>
          Boolean(c) &&
          typeof c === 'object' &&
          (c as { type?: unknown }).type === 'location' &&
          typeof (c as { id?: unknown }).id === 'string' &&
          typeof (c as { name?: unknown }).name === 'string',
      )
      .map((c) => ({ id: c.id, name: c.name }));
  }, [rawAssetCards]);
  const locationCardIdSet = useMemo(() => new Set(locationCards.map((c) => c.id)), [locationCards]);
  const boundLocation = useMemo<{ id: string; name: string } | null>(() => {
    const refs = Array.isArray(node.assetRefs) ? node.assetRefs : [];
    for (const refId of refs) {
      const card = locationCards.find((c) => c.id === refId);
      if (card) return card;
    }
    const byScene = (atlasSnapshot?.locationBindings ?? []).find(
      (b) => Array.isArray(b.sceneIds) && b.sceneIds.includes(node.id),
    );
    if (byScene) {
      return { id: byScene.locationId ?? byScene.objectId, name: byScene.title };
    }
    return null;
  }, [node.assetRefs, node.id, locationCards, atlasSnapshot]);
  const acts = useMemo(
    () => resolveSceneActs(sceneGraph, outline, node.id),
    [sceneGraph, outline, node.id],
  );
  const episode = useMemo(
    () => resolveSceneEpisode(episodeOutlines, node.id, sceneGraph),
    [sceneGraph, episodeOutlines, node.id],
  );
  const nodeUndercurrents = useMemo(
    () =>
      matchSceneUndercurrents(worldSimDashboard, {
        episodeId: node.episodeId,
        chapterOrdinal: episode ? episode.index + 1 : node.presentationOrder?.chapter,
        locationId: boundLocation?.id,
        actorIds: node.assetRefs,
      }),
    [
      worldSimDashboard,
      node.episodeId,
      episode,
      node.presentationOrder?.chapter,
      boundLocation?.id,
      node.assetRefs,
    ],
  );
  const twistAudit = useMemo(
    () =>
      auditTwistFairness({
        sceneNode: node,
        episode,
        sceneGraph,
        rawEpisodes: episodeOutlines,
        rawOutline: outline,
        rawAssetCards,
        rawPromiseRegistry,
      }),
    [node, episode, sceneGraph, episodeOutlines, outline, rawAssetCards, rawPromiseRegistry],
  );
  const targetChapterIndex =
    episode?.index ??
    (typeof node.presentationOrder?.chapter === 'number' &&
    node.presentationOrder.chapter >= 0 &&
    node.presentationOrder.chapter !== PENDING_CHAPTER_SENTINEL
      ? node.presentationOrder.chapter
      : undefined);
  const resolvedWriteEpisode = useMemo(
    () =>
      episode ??
      (targetChapterIndex !== undefined
        ? {
            id: node.episodeId || `ch-idx-${targetChapterIndex}`,
            index: targetChapterIndex,
            title: `第 ${targetChapterIndex + 1} 章`,
          }
        : undefined),
    [episode, targetChapterIndex, node.episodeId],
  );
  const matchedWritingChapter = useMemo(
    () =>
      resolvedWriteEpisode ? findChapterForEpisode(novelChapters, resolvedWriteEpisode) : undefined,
    [novelChapters, resolvedWriteEpisode],
  );
  const { incoming, outgoing } = useMemo(
    () => ({
      incoming: sceneGraph.edges.filter((e) => e.to === node.id),
      outgoing: sceneGraph.edges.filter((e) => e.from === node.id),
    }),
    [sceneGraph, node.id],
  );
  const touchingEdges = useMemo(
    () => edgesTouchingNode(sceneGraph, node.id),
    [sceneGraph, node.id],
  );
  const nodeTitleById = useMemo(() => {
    const m = new Map<string, string>();
    for (const n of sceneGraph.nodes) m.set(n.id, n.title ?? n.id);
    return m;
  }, [sceneGraph.nodes]);
  const lineNameById = useMemo(
    () => new Map(sceneGraph.lines.map((l) => [l.id, l.name] as const)),
    [sceneGraph.lines],
  );
  const identity = useMemo(
    () => formatSceneIdentity(node, sceneGraph, episodeOutlines, t),
    [node, sceneGraph, episodeOutlines, t],
  );

  return {
    nodeIssues,
    nodeSpatialIssues,
    locationCards,
    locationCardIdSet,
    boundLocation,
    acts,
    episode,
    nodeUndercurrents,
    twistAudit,
    targetChapterIndex,
    resolvedWriteEpisode,
    matchedWritingChapter,
    incoming,
    outgoing,
    touchingEdges,
    nodeTitleById,
    lineNameById,
    identity,
  };
}
