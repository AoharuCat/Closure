import type {
  EmotionPoint,
  EpisodeOutline,
  PacingPoint,
  ResolvedStoryUnit,
  SceneGraph,
  SceneLine,
  SceneNode,
} from '@closure/shared-contracts/renderer';
import {
  isSceneUnscheduled,
  resolveEmotionCurveMixed,
  resolvePacingCurveMixed,
  resolveSceneChapterIndices,
  resolveSceneLineIds,
  UNSCHEDULED_CHAPTER_SENTINEL,
} from '@closure/shared-contracts/renderer';
import { orderLinesByPriority, UNASSIGNED_LINE_ID } from './sceneGraphGuards';
import {
  deriveAuthorPulseTint,
  deriveEmotionTint,
  resolveEmotionCurve,
  resolvePacingCurve,
} from '../authorPulseHelpers';
import type { StreamFilterState } from '../../../shared/store/structureStore';
import {
  areContiguousIndices,
  buildRibbonCells,
  extractOutlinePhasesAndUnits,
  groupRowsByStoryUnit,
  matchesStreamFilters,
  readCardMaps,
  readInfoGapsByChapter,
  readOrderInChapter,
  readPromises,
  type StreamCardPlacement,
  type StreamChapterInsight,
  type StreamChapterRow,
  type StreamRibbonCell,
  type StreamStoryUnitGroup,
  type StreamVolumeGroup,
} from './streamModelHelpers';

export type {
  StreamCardPlacement,
  StreamChapterInsight,
  StreamChapterRow,
  StreamRibbonCell,
  StreamStoryUnitGroup,
  StreamVolumeGroup,
};

export type StreamModel = {
  allLines: SceneLine[];
  visibleLines: SceneLine[];
  hiddenLines: SceneLine[];
  isSingleLineMode: boolean;
  chapterCount: number;
  writtenChapterIndex: number | null;
  allVolumes: StreamVolumeGroup[];
  volumes: StreamVolumeGroup[];
  allRows: StreamChapterRow[];
  pendingNodes: SceneNode[];
  pendingCount: number;
  ribbonCells: StreamRibbonCell[];
  emotionByChapter: Map<number, EmotionPoint>;
  emotionByNode: Map<string, EmotionPoint>;
  pacingByChapter: Map<number, PacingPoint>;
  pacingByNode: Map<string, PacingPoint>;
  filterOptions: {
    characters: Array<{ id: string; name: string }>;
    locations: Array<{ id: string; name: string }>;
    promises: Array<{ id: string; title: string }>;
    obsessions: string[];
  };
  nodeTitleById: Map<string, string>;
  lineById: Map<string, SceneLine>;
  locationNameById: Map<string, string>;
  characterNameById: Map<string, string>;
  totalMatchedScenes: number;
};

export const ALL_VOLUMES_ID = '__all_vol__';
export const UNASSIGNED_VOLUME_ID = '__unassigned_vol__';

export type BuildStreamModelInput = {
  sceneGraph: SceneGraph;
  episodes: readonly EpisodeOutline[];
  rawOutline: unknown;
  rawEmotionCurve: unknown;
  rawPacingCurve: unknown;
  rawAssetCards: unknown;
  rawPromiseRegistry: unknown;
  rawInfoReleaseMap: unknown;
  novelChapters: ReadonlyArray<{ id: string; index?: number; title?: string; wordCount?: number }>;
  filters: StreamFilterState;
  activeVolumeId: string | null;
  allowAdult?: boolean;
  t?: (key: string, vars?: Record<string, string | number>) => string;
};

export function buildStreamModel(input: BuildStreamModelInput): StreamModel {
  const { sceneGraph, episodes, filters, activeVolumeId } = input;
  const labelOf = (key: string, fallback: string, vars?: Record<string, string | number>) => {
    if (!input.t) return fallback;
    const resolved = input.t(key, vars);
    return !resolved || resolved === key ? fallback : resolved;
  };
  const sortedEpisodes = [...episodes].sort((a, b) => a.index - b.index);
  const episodeByIndex = new Map<number, EpisodeOutline>();
  const episodeIndexById = new Map<string, number>();
  for (const ep of sortedEpisodes) {
    episodeByIndex.set(ep.index, ep);
    episodeIndexById.set(ep.id, ep.index);
  }

  const orderedLines = orderLinesByPriority(sceneGraph.lines);
  const declaredLineIds = new Set(orderedLines.map((l) => l.id));
  const hasUnassigned = sceneGraph.nodes.some((n) => {
    if (isSceneUnscheduled(n)) return false;
    const ids = resolveSceneLineIds(n);
    return ids.length === 0 || ids.every((id) => !declaredLineIds.has(id));
  });
  const allLines: SceneLine[] = hasUnassigned
    ? [
        ...orderedLines,
        {
          id: UNASSIGNED_LINE_ID,
          name: labelOf('sceneDetail.identityNoLines', UNASSIGNED_LINE_ID),
          topology_role: 'side',
          displacement: 'none',
          visibility: { status: 'open' },
          is_main_thread: false,
        },
      ]
    : orderedLines;
  const lineById = new Map(allLines.map((l) => [l.id, l] as const));
  const hiddenSet = new Set(filters.hiddenLineIds);
  const visibleLines = allLines.filter((l) => !hiddenSet.has(l.id));
  const effectiveVisibleLines = visibleLines.length > 0 ? visibleLines : allLines.slice(0, 1);
  const hiddenLines = allLines.filter((l) => !effectiveVisibleLines.some((v) => v.id === l.id));
  const visibleColByLineId = new Map(effectiveVisibleLines.map((l, idx) => [l.id, idx] as const));

  const allowAdult = input.allowAdult ?? false;
  const { phases, storyUnits } = extractOutlinePhasesAndUnits(input.rawOutline);

  const emotionMixed = resolveEmotionCurveMixed(
    resolveEmotionCurve(input.rawEmotionCurve),
    sceneGraph,
    sortedEpisodes,
    phases,
  );
  const pacingMixed = resolvePacingCurveMixed(
    resolvePacingCurve(input.rawPacingCurve),
    sceneGraph,
    sortedEpisodes,
    phases,
  );

  const { characters, locations, locationNameById, characterNameById } = readCardMaps(
    input.rawAssetCards,
    allowAdult,
  );
  const locationCardIds = new Set(locationNameById.keys());
  const promises = readPromises(input.rawPromiseRegistry, allowAdult);
  const promiseById = new Map(promises.map((p) => [p.id, { title: p.title }] as const));
  const infoGapsByChapter = readInfoGapsByChapter(input.rawInfoReleaseMap, episodeIndexById);

  const promisesByChapter = new Map<number, string[]>();
  for (const p of promises) {
    for (const ch of p.chapterIndices) {
      const list = promisesByChapter.get(ch);
      if (list) list.push(p.title);
      else promisesByChapter.set(ch, [p.title]);
    }
  }

  let maxChapter = sortedEpisodes.reduce((max, ep) => Math.max(max, ep.index), -1);
  const pendingNodes: SceneNode[] = [];
  const nodeTitleById = new Map<string, string>();
  const chapterNodesMap = new Map<number, Array<{ node: SceneNode; start: number; end: number }>>();
  let totalMatchedScenes = 0;

  for (const node of sceneGraph.nodes) {
    nodeTitleById.set(node.id, node.title || node.id);
    if (isSceneUnscheduled(node)) {
      pendingNodes.push(node);
      continue;
    }
    if (!matchesStreamFilters(node, filters, locationCardIds, emotionMixed.byNode, promiseById)) {
      continue;
    }
    totalMatchedScenes += 1;
    const chs = resolveSceneChapterIndices(node, sortedEpisodes);
    if (chs.length === 0) {
      pendingNodes.push(node);
      continue;
    }
    const start = chs[0]!;
    const end = chs[chs.length - 1]!;
    if (end > maxChapter && end < UNSCHEDULED_CHAPTER_SENTINEL) maxChapter = end;
    for (const ch of chs) {
      const list = chapterNodesMap.get(ch);
      if (list) list.push({ node, start, end });
      else chapterNodesMap.set(ch, [{ node, start, end }]);
    }
  }

  const chapterCount = Math.max(0, maxChapter + 1);
  const writtenSet = new Set<number>();
  let writtenChapterIndex: number | null = null;
  for (const ch of input.novelChapters) {
    if (typeof ch.index === 'number' && ch.index >= 0 && (ch.wordCount ?? 1) > 0) {
      writtenSet.add(ch.index);
      if (writtenChapterIndex === null || ch.index > writtenChapterIndex) {
        writtenChapterIndex = ch.index;
      }
    }
  }

  const allRows: StreamChapterRow[] = [];
  for (let ch = 0; ch < chapterCount; ch++) {
    const ep = episodeByIndex.get(ch);
    const entries = chapterNodesMap.get(ch) ?? [];
    entries.sort((a, b) => readOrderInChapter(a.node) - readOrderInChapter(b.node));

    const laneItems = new Map<number, StreamCardPlacement[]>();
    const convergenceItems: StreamCardPlacement[] = [];
    const hiddenLineNamesSet = new Set<string>();
    const pushLane = (col: number, item: StreamCardPlacement) => {
      const bucket = laneItems.get(col);
      if (bucket) bucket.push(item);
      else laneItems.set(col, [item]);
    };

    for (const { node, start, end } of entries) {
      const rawLineIds = resolveSceneLineIds(node, UNASSIGNED_LINE_ID);
      let visibleCols = rawLineIds
        .map((id) => visibleColByLineId.get(id))
        .filter((col): col is number => col !== undefined)
        .sort((a, b) => a - b);
      // Route scenes whose lineTags are all dangling/undeclared to the unassigned column instead of dropping them.
      if (
        visibleCols.length === 0 &&
        rawLineIds.every((id) => !lineById.has(id)) &&
        visibleColByLineId.has(UNASSIGNED_LINE_ID)
      ) {
        visibleCols = [visibleColByLineId.get(UNASSIGNED_LINE_ID)!];
      }
      const hiddenForNode = rawLineIds.filter((id) => !visibleColByLineId.has(id));
      for (const hid of hiddenForNode) hiddenLineNamesSet.add(lineById.get(hid)?.name ?? hid);
      if (visibleCols.length === 0) continue;

      const base = {
        node,
        chapterIndex: ch,
        startChapterIndex: start,
        endChapterIndex: end,
        isCrossChapter: end > start,
        allLineIds: rawLineIds,
        visibleLineIds: visibleCols.map((c) => effectiveVisibleLines[c]!.id),
        hiddenLineCount: hiddenForNode.length,
        orderInChapter: readOrderInChapter(node),
      };

      if (ch > start) {
        const primaryCol = visibleCols[0]!;
        pushLane(primaryCol, {
          ...base,
          key: `${node.id}@ch${ch}#cont`,
          kind: 'continuation',
          colIndex: primaryCol,
          colSpan: 1,
          lineId: effectiveVisibleLines[primaryCol]!.id,
        });
        continue;
      }

      if (
        visibleCols.length >= 2 &&
        areContiguousIndices(visibleCols) &&
        effectiveVisibleLines.length > 1
      ) {
        convergenceItems.push({
          ...base,
          key: `${node.id}@ch${ch}#conv`,
          kind: 'convergence',
          colIndex: visibleCols[0]!,
          colSpan: visibleCols.length,
          lineId: effectiveVisibleLines[visibleCols[0]!]!.id,
        });
        continue;
      }

      const primaryCol = visibleCols[0]!;
      const primaryLine = effectiveVisibleLines[primaryCol]!;
      pushLane(primaryCol, {
        ...base,
        key: `${node.id}@ch${ch}#primary`,
        kind: 'primary',
        colIndex: primaryCol,
        colSpan: 1,
        lineId: primaryLine.id,
      });

      for (let i = 1; i < visibleCols.length; i++) {
        const echoCol = visibleCols[i]!;
        pushLane(echoCol, {
          ...base,
          key: `${node.id}@ch${ch}#echo-${echoCol}`,
          kind: 'echo',
          colIndex: echoCol,
          colSpan: 1,
          lineId: effectiveVisibleLines[echoCol]!.id,
          echoTargetLineName: primaryLine.name,
        });
      }
    }

    const emotionPoint = emotionMixed.byChapter.get(ch);
    const pacingPoint = pacingMixed.byChapter.get(ch);
    const valenceRaw = emotionPoint?.sceneVad?.v;
    const hookLabels = entries
      .map((e) => e.node.craftBlueprint?.infoGapHook?.dramaticIrony)
      .filter((s): s is string => Boolean(s && s.trim()));
    const combinedGapLabels = [...(infoGapsByChapter.get(ch) ?? []), ...hookLabels];
    const promiseLabels = promisesByChapter.get(ch) ?? [];
    const isWritten = writtenSet.has(ch);

    allRows.push({
      chapterIndex: ch,
      episode: ep,
      title: ep?.title?.trim() || labelOf('structure.v3.chapterNum', `#${ch + 1}`, { n: ch + 1 }),
      status: isWritten ? 'drafted' : 'planning',
      isWritten,
      laneItems,
      convergenceItems,
      hiddenLineCount: hiddenLineNamesSet.size,
      hiddenLineNames: [...hiddenLineNamesSet],
      foreshadowLabels: promiseLabels,
      insight: {
        emotionPoint,
        emotionTint: emotionPoint ? deriveEmotionTint(emotionPoint) : undefined,
        valence:
          typeof valenceRaw === 'number' && Number.isFinite(valenceRaw)
            ? Math.max(-1, Math.min(1, valenceRaw))
            : null,
        authorPulse: deriveAuthorPulseTint(emotionPoint?.authorPulse),
        pacingIntensity: pacingPoint?.intensity,
        infoGapCount: combinedGapLabels.length,
        infoGapLabel: combinedGapLabels[0],
        promiseCount: promiseLabels.length,
        promiseLabels,
      },
    });
  }

  const unitByEpId = new Map<string, ResolvedStoryUnit>();
  for (const ep of sortedEpisodes) {
    const unitRef = (ep as { unit_ref?: string }).unit_ref;
    if (unitRef) {
      const unit = storyUnits.find((u) => u.id === unitRef);
      if (unit) unitByEpId.set(ep.id, unit);
    }
  }

  const volumes: StreamVolumeGroup[] = [];
  if (phases.length === 0) {
    volumes.push({
      id: ALL_VOLUMES_ID,
      title: labelOf('structure.v3.allVolumes', ALL_VOLUMES_ID),
      chapterFrom: 0,
      chapterTo: Math.max(0, chapterCount - 1),
      units: groupRowsByStoryUnit(allRows, unitByEpId, undefined),
    });
  } else {
    const assigned = new Set<number>();
    for (const phase of phases) {
      const phaseRows = allRows.filter((r) => r.episode?.phase_ref === phase.id);
      if (phaseRows.length === 0) continue;
      for (const r of phaseRows) assigned.add(r.chapterIndex);
      volumes.push({
        id: phase.id,
        title: phase.title || phase.id,
        chapterFrom: phaseRows[0]!.chapterIndex,
        chapterTo: phaseRows[phaseRows.length - 1]!.chapterIndex,
        units: groupRowsByStoryUnit(phaseRows, unitByEpId, phase.id),
      });
    }
    const unassignedRows = allRows.filter((r) => !assigned.has(r.chapterIndex));
    if (unassignedRows.length > 0) {
      volumes.push({
        id: UNASSIGNED_VOLUME_ID,
        title: labelOf('structure.v3.unset', UNASSIGNED_VOLUME_ID),
        chapterFrom: unassignedRows[0]!.chapterIndex,
        chapterTo: unassignedRows[unassignedRows.length - 1]!.chapterIndex,
        units: groupRowsByStoryUnit(unassignedRows, unitByEpId, undefined),
      });
    }
  }

  const filteredVolumes =
    activeVolumeId && volumes.some((v) => v.id === activeVolumeId)
      ? volumes.filter((v) => v.id === activeVolumeId)
      : volumes;

  return {
    allLines,
    visibleLines: effectiveVisibleLines,
    hiddenLines,
    isSingleLineMode: effectiveVisibleLines.length === 1,
    chapterCount,
    writtenChapterIndex,
    allVolumes: volumes,
    volumes: filteredVolumes,
    allRows,
    pendingNodes,
    pendingCount: pendingNodes.length,
    ribbonCells: buildRibbonCells(volumes, allLines, visibleColByLineId),
    emotionByChapter: emotionMixed.byChapter,
    emotionByNode: emotionMixed.byNode,
    pacingByChapter: pacingMixed.byChapter,
    pacingByNode: pacingMixed.byNode,
    filterOptions: {
      characters,
      locations,
      promises: promises.map((p) => ({ id: p.id, title: p.title })),
      obsessions: ['obsessed', 'fond', 'craft', 'skip'],
    },
    nodeTitleById,
    lineById,
    locationNameById,
    characterNameById,
    totalMatchedScenes,
  };
}
