import {
  isAdultOnlyAssetCard,
  type DeleteCascadeOptions,
  type DeleteTarget,
} from '@closure/shared-contracts';
import { isRestrictedJsonRecord } from '@closure/shell-core/core/restrictedBlockSanitizer';
import {
  isAdultEpisodeRef,
  SAFE_DELETE_ADULT_PRUNE,
  type SafeDeleteAdultScope,
} from './adultScopeGuard';

export interface HiddenArrayItem<T = any> {
  index: number;
  item: T;
}

export type PreservedAdultDocSlices = {
  coverImage?: string;
} & Record<
  | 'novelChapters'
  | 'storyDecisions'
  | 'assetCards'
  | 'assetChars'
  | 'assetLocs'
  | 'assetProps'
  | 'episodes'
  | 'relNodes'
  | 'relEdges'
  | 'sceneNodes'
  | 'sceneEdges'
  | 'sceneLines'
  | 'promises'
  | 'promiseBeats'
  | 'promiseArrs'
  | 'promiseOccs'
  | 'infoEntries'
  | 'emotionPoints'
  | 'arcBeats'
  | 'growthCurves'
  | 'scriptScenes'
  | 'storyboardShots',
  HiddenArrayItem[]
>;

function splitArrayByKeep<T>(
  items: readonly T[] | undefined,
  keep: (item: T) => boolean,
): { kept: T[] | undefined; hidden: HiddenArrayItem<T>[] } {
  if (!Array.isArray(items)) return { kept: items as T[] | undefined, hidden: [] };
  const kept: T[] = [];
  const hidden: HiddenArrayItem<T>[] = [];
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!;
    if (keep(item)) kept.push(item);
    else hidden.push({ index: i, item: structuredClone(item) });
  }
  return { kept, hidden };
}

function mergeHiddenItems<T>(
  nextItems: readonly T[] | undefined,
  hidden: readonly HiddenArrayItem<T>[],
  getKey?: (item: T) => string | undefined,
  mapHidden?: (item: T) => T,
): T[] {
  const base = Array.isArray(nextItems) ? [...nextItems] : [];
  if (hidden.length === 0) return base;
  const seen = new Set<string>();
  if (getKey) {
    for (const it of base) {
      const k = getKey(it);
      if (k) seen.add(k);
    }
  }
  for (const { index, item } of hidden) {
    const k = getKey?.(item);
    if (k && seen.has(k)) continue;
    base.splice(
      Math.min(Math.max(0, index), base.length),
      0,
      mapHidden ? mapHidden(structuredClone(item)) : structuredClone(item),
    );
    if (k) seen.add(k);
  }
  return base;
}

export function partitionDocForAllAgesDeleteScan(
  doc: Record<string, any>,
  scope: SafeDeleteAdultScope,
): { scanDoc: Record<string, any>; hidden: PreservedAdultDocSlices } {
  const next: Record<string, any> = { ...doc };
  let coverImage: string | undefined;
  if (
    doc.meta &&
    typeof doc.meta === 'object' &&
    typeof doc.meta.cover_image === 'string' &&
    scope.isVisualAssetAdult(doc.meta.cover_image)
  ) {
    coverImage = doc.meta.cover_image;
    next.meta = { ...doc.meta, cover_image: undefined };
  }
  const chSplit = splitArrayByKeep(
    doc.novel?.chapters,
    (c: any) => !c || !scope.adultChapterIds.has(String(c.id)),
  );
  const decSplit = splitArrayByKeep(
    doc.novel?.story_decisions,
    (d: any) =>
      Boolean(d) &&
      !isRestrictedJsonRecord(d, SAFE_DELETE_ADULT_PRUNE) &&
      !(typeof d.scopeRef === 'string' && scope.adultSubjectIds.has(d.scopeRef)),
  );
  if (doc.novel && typeof doc.novel === 'object') {
    next.novel = {
      ...doc.novel,
      ...(chSplit.kept ? { chapters: chSplit.kept } : {}),
      ...(decSplit.kept ? { story_decisions: decSplit.kept } : {}),
    };
  }
  const cardSplit = splitArrayByKeep(
    doc.asset_cards,
    (c: any) => !c || !scope.adultCardIds.has(String(c.id)),
  );
  if (cardSplit.kept) next.asset_cards = cardSplit.kept;
  const charSplit = splitArrayByKeep(
    doc.assets?.characters,
    (c: any) => !scope.adultCardIds.has(String(c?.id)),
  );
  const locSplit = splitArrayByKeep(
    doc.assets?.locations,
    (c: any) => !scope.adultCardIds.has(String(c?.id)),
  );
  const propSplit = splitArrayByKeep(
    doc.assets?.props,
    (c: any) => !scope.adultCardIds.has(String(c?.id)),
  );
  if (doc.assets && typeof doc.assets === 'object') {
    next.assets = {
      ...doc.assets,
      ...(charSplit.kept ? { characters: charSplit.kept } : {}),
      ...(locSplit.kept ? { locations: locSplit.kept } : {}),
      ...(propSplit.kept ? { props: propSplit.kept } : {}),
    };
  }
  const epSplit = splitArrayByKeep(
    doc.episode_outlines,
    (ep: any) => !ep || !scope.adultEpisodeIds.has(String(ep.id)),
  );
  if (epSplit.kept) next.episode_outlines = epSplit.kept;
  const removedRelNodes = new Set<string>();
  const relNodeSplit = splitArrayByKeep(doc.relationship_graph?.nodes, (n: any) => {
    const drop =
      !n ||
      scope.adultCardIds.has(String(n.assetCardId ?? '')) ||
      scope.adultCardIds.has(String(n.id ?? '')) ||
      isAdultOnlyAssetCard(n, scope.cardSchema) ||
      isRestrictedJsonRecord(n, SAFE_DELETE_ADULT_PRUNE);
    if (drop && typeof n?.id === 'string') removedRelNodes.add(n.id);
    return !drop;
  });
  const relEdgeSplit = splitArrayByKeep(
    doc.relationship_graph?.edges,
    (e: any) =>
      Boolean(e) &&
      !removedRelNodes.has(String(e.from ?? '')) &&
      !removedRelNodes.has(String(e.to ?? '')) &&
      !scope.adultCardIds.has(String(e.from ?? '')) &&
      !scope.adultCardIds.has(String(e.to ?? '')) &&
      !scope.adultCardIds.has(String(e.perspectiveCardId ?? '')) &&
      !isAdultOnlyAssetCard(e, scope.cardSchema) &&
      !isRestrictedJsonRecord(e, SAFE_DELETE_ADULT_PRUNE),
  );
  if (doc.relationship_graph && typeof doc.relationship_graph === 'object') {
    next.relationship_graph = {
      ...doc.relationship_graph,
      ...(relNodeSplit.kept ? { nodes: relNodeSplit.kept } : {}),
      ...(relEdgeSplit.kept ? { edges: relEdgeSplit.kept } : {}),
    };
  }
  const scNodeSplit = splitArrayByKeep(
    doc.scene_graph?.nodes,
    (s: any) => !scope.adultSceneIds.has(String(s?.id)),
  );
  const scEdgeSplit = splitArrayByKeep(
    doc.scene_graph?.edges,
    (e: any) =>
      !scope.adultSceneIds.has(String(e?.from)) && !scope.adultSceneIds.has(String(e?.to)),
  );
  const scLineSplit = splitArrayByKeep(
    doc.scene_graph?.lines,
    (l: any) =>
      !isAdultOnlyAssetCard(l, scope.cardSchema) &&
      !isRestrictedJsonRecord(l, SAFE_DELETE_ADULT_PRUNE),
  );
  if (doc.scene_graph && typeof doc.scene_graph === 'object') {
    next.scene_graph = {
      ...doc.scene_graph,
      ...(scNodeSplit.kept ? { nodes: scNodeSplit.kept } : {}),
      ...(scEdgeSplit.kept ? { edges: scEdgeSplit.kept } : {}),
      ...(scLineSplit.kept ? { lines: scLineSplit.kept } : {}),
    };
  }
  const keptPromiseIds = new Set<string>();
  const droppedPromiseIds = new Set<string>();
  const prSplit = splitArrayByKeep(doc.promise_registry?.promises, (pr: any) => {
    const drop =
      !pr ||
      isAdultOnlyAssetCard(pr, scope.cardSchema) ||
      isRestrictedJsonRecord(pr, SAFE_DELETE_ADULT_PRUNE) ||
      (typeof pr.plantedChapter === 'string' && isAdultEpisodeRef(pr.plantedChapter, scope)) ||
      (typeof pr.resolvedChapter === 'string' && isAdultEpisodeRef(pr.resolvedChapter, scope)) ||
      (typeof pr.deadlineEpisodeId === 'string' && isAdultEpisodeRef(pr.deadlineEpisodeId, scope));
    if (typeof pr?.id === 'string') (drop ? droppedPromiseIds : keptPromiseIds).add(pr.id);
    return !drop;
  });
  const keepPrSub = (item: any) =>
    Boolean(item) &&
    !isRestrictedJsonRecord(item, SAFE_DELETE_ADULT_PRUNE) &&
    !(item.promiseId && droppedPromiseIds.has(String(item.promiseId))) &&
    (keptPromiseIds.size === 0 || !item.promiseId || keptPromiseIds.has(String(item.promiseId))) &&
    !(typeof item.episodeId === 'string' && isAdultEpisodeRef(item.episodeId, scope)) &&
    !(
      typeof item.sceneRef === 'string' &&
      (scope.adultSceneIds.has(item.sceneRef) || isAdultEpisodeRef(item.sceneRef, scope))
    );
  const prBeatSplit = splitArrayByKeep(doc.promise_registry?.beats, keepPrSub);
  const prArrSplit = splitArrayByKeep(doc.promise_registry?.arrangements, keepPrSub);
  const prOccSplit = splitArrayByKeep(doc.promise_registry?.occurrences, keepPrSub);
  if (doc.promise_registry && typeof doc.promise_registry === 'object') {
    next.promise_registry = {
      ...doc.promise_registry,
      ...(prSplit.kept ? { promises: prSplit.kept } : {}),
      ...(prBeatSplit.kept ? { beats: prBeatSplit.kept } : {}),
      ...(prArrSplit.kept ? { arrangements: prArrSplit.kept } : {}),
      ...(prOccSplit.kept ? { occurrences: prOccSplit.kept } : {}),
    };
  }
  const infoSplit = splitArrayByKeep(
    doc.info_release_map?.entries,
    (e: any) =>
      Boolean(e) &&
      !isRestrictedJsonRecord(e, SAFE_DELETE_ADULT_PRUNE) &&
      !(typeof e.episodeId === 'string' && isAdultEpisodeRef(e.episodeId, scope)) &&
      !(typeof e.sceneRef === 'string' && scope.adultSceneIds.has(e.sceneRef)),
  );
  if (infoSplit.kept) next.info_release_map = { ...doc.info_release_map, entries: infoSplit.kept };
  const emoSplit = splitArrayByKeep(
    doc.emotion_curve?.points,
    (p: any) =>
      Boolean(p) &&
      !(
        typeof p.refId === 'string' &&
        (scope.adultSceneIds.has(p.refId) || isAdultEpisodeRef(p.refId, scope))
      ),
  );
  if (emoSplit.kept) next.emotion_curve = { ...doc.emotion_curve, points: emoSplit.kept };
  const arcBeatSplit = splitArrayByKeep(
    doc.arc_registry?.beats,
    (b: any) =>
      Boolean(b) &&
      !(typeof b.episodeId === 'string' && isAdultEpisodeRef(b.episodeId, scope)) &&
      !(
        typeof b.arcRef === 'string' &&
        b.arcRef.startsWith('growth:') &&
        scope.adultCardIds.has(b.arcRef.slice(7))
      ),
  );
  if (arcBeatSplit.kept) next.arc_registry = { ...doc.arc_registry, beats: arcBeatSplit.kept };
  const growthSplit = splitArrayByKeep(
    doc.growth_curve,
    (g: any) => !scope.adultCardIds.has(String(g?.character_id ?? '')),
  );
  if (growthSplit.kept) next.growth_curve = growthSplit.kept;
  const scriptSplit = splitArrayByKeep(
    doc.script?.scenes,
    (s: any) => !scope.adultSceneIds.has(String(s?.id)),
  );
  if (scriptSplit.kept) next.script = { ...doc.script, scenes: scriptSplit.kept };
  const sbSplit = splitArrayByKeep(
    doc.storyboard?.shots,
    (s: any) =>
      Boolean(s) &&
      !isRestrictedJsonRecord(s, SAFE_DELETE_ADULT_PRUNE) &&
      !(typeof s.image_url === 'string' && scope.isVisualAssetAdult(s.image_url)) &&
      !(
        typeof s.source_ref?.entity_id === 'string' &&
        scope.adultSubjectIds.has(s.source_ref.entity_id)
      ),
  );
  if (sbSplit.kept) next.storyboard = { ...doc.storyboard, shots: sbSplit.kept };
  return {
    scanDoc: next,
    hidden: {
      coverImage,
      novelChapters: chSplit.hidden,
      storyDecisions: decSplit.hidden,
      assetCards: cardSplit.hidden,
      assetChars: charSplit.hidden,
      assetLocs: locSplit.hidden,
      assetProps: propSplit.hidden,
      episodes: epSplit.hidden,
      relNodes: relNodeSplit.hidden,
      relEdges: relEdgeSplit.hidden,
      sceneNodes: scNodeSplit.hidden,
      sceneEdges: scEdgeSplit.hidden,
      sceneLines: scLineSplit.hidden,
      promises: prSplit.hidden,
      promiseBeats: prBeatSplit.hidden,
      promiseArrs: prArrSplit.hidden,
      promiseOccs: prOccSplit.hidden,
      infoEntries: infoSplit.hidden,
      emotionPoints: emoSplit.hidden,
      arcBeats: arcBeatSplit.hidden,
      growthCurves: growthSplit.hidden,
      scriptScenes: scriptSplit.hidden,
      storyboardShots: sbSplit.hidden,
    },
  };
}

export const sanitizeDocForAllAgesDeleteScan = (
  doc: Record<string, any>,
  scope: SafeDeleteAdultScope,
): Record<string, any> => partitionDocForAllAgesDeleteScan(doc, scope).scanDoc;

export function mergePreservedAdultEntriesIntoDoc(
  nextDoc: Record<string, any>,
  h: PreservedAdultDocSlices,
  target: DeleteTarget,
  reassignments?: DeleteCascadeOptions['reassignments'],
): void {
  const byId = (it: any): string | undefined =>
    typeof it?.id === 'string' && it.id ? it.id : undefined;
  const detachVol =
    <T extends Record<string, any>>(key: 'phase_ref' | 'volume_id') =>
    (item: T): T => {
      if (target.kind === 'volume' && item?.[key] === target.id) {
        if (reassignments?.fallbackPhaseId) (item as any)[key] = reassignments.fallbackPhaseId;
        else delete (item as any)[key];
      }
      return item;
    };
  const mergeNested = (
    parentKey: string,
    entries: Array<
      [string, HiddenArrayItem[], ((it: any) => string | undefined)?, ((it: any) => any)?]
    >,
  ) => {
    if (!entries.some(([, arr]) => arr.length > 0)) return;
    const obj: Record<string, any> = { ...(nextDoc[parentKey] ?? {}) };
    for (const [k, arr, gk, mf] of entries) {
      if (arr.length > 0) obj[k] = mergeHiddenItems(obj[k], arr, gk, mf);
    }
    nextDoc[parentKey] = obj;
  };
  if (h.coverImage && !nextDoc.meta?.cover_image) {
    nextDoc.meta = { ...(nextDoc.meta ?? {}), cover_image: h.coverImage };
  }
  mergeNested('novel', [
    ['chapters', h.novelChapters, byId, detachVol('volume_id')],
    ['story_decisions', h.storyDecisions, byId],
  ]);
  if (h.assetCards.length > 0) {
    nextDoc.asset_cards = mergeHiddenItems(nextDoc.asset_cards, h.assetCards, byId);
  }
  mergeNested('assets', [
    ['characters', h.assetChars, byId],
    ['locations', h.assetLocs, byId],
    ['props', h.assetProps, byId],
  ]);
  if (h.episodes.length > 0) {
    nextDoc.episode_outlines = mergeHiddenItems(
      nextDoc.episode_outlines,
      h.episodes,
      byId,
      detachVol('phase_ref'),
    );
  }
  mergeNested('relationship_graph', [
    ['nodes', h.relNodes, byId],
    ['edges', h.relEdges, byId],
  ]);
  mergeNested('scene_graph', [
    ['nodes', h.sceneNodes, byId],
    ['edges', h.sceneEdges, byId],
    ['lines', h.sceneLines, byId, detachVol('phase_ref')],
  ]);
  mergeNested('promise_registry', [
    ['promises', h.promises, byId],
    ['beats', h.promiseBeats, byId],
    ['arrangements', h.promiseArrs, byId],
    ['occurrences', h.promiseOccs, byId],
  ]);
  mergeNested('info_release_map', [['entries', h.infoEntries, byId]]);
  mergeNested('emotion_curve', [['points', h.emotionPoints]]);
  mergeNested('arc_registry', [['beats', h.arcBeats, byId]]);
  if (h.growthCurves.length > 0) {
    nextDoc.growth_curve = mergeHiddenItems(nextDoc.growth_curve, h.growthCurves, (g: any) =>
      typeof g?.character_id === 'string' ? g.character_id : undefined,
    );
  }
  mergeNested('script', [['scenes', h.scriptScenes, byId]]);
  mergeNested('storyboard', [['shots', h.storyboardShots, byId]]);
}
