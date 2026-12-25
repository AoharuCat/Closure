import type { ArcBeat, ArcRegistry } from './arc-registry';
import {
  compareOnionRevealLayer,
  getNextOnionRevealLayer,
  type OnionRevealLayer,
} from './character-design-schools';
import type { AssetCard } from './creativeFields/assetCardUnionSchema';
import type { GrowthCurve } from './creativeFields/curvesAndInfoRelease';
import type { RelationshipGraph } from './creativeFields/relationshipGraph';

/**
 * Pure 0-LLM character pipeline radar aggregator.
 * Combines S/A cards, growth curves, arc beats, presence rows, and relationship graph
 * into compact pre-write onion hints and cast health diagnostics.
 */

export const DEFAULT_STAGNANT_L1_CHAPTERS = 3;
export const DEFAULT_LONG_ABSENT_CHAPTERS = 5;
export const DEFAULT_MIN_L2_WARMUP_CHAPTERS = 1;
const MAX_PREWRITE_ONION_HINT_CHARS = 55;

export interface CharacterPresenceRecord {
  readonly entryId?: string;
  readonly cardId?: string;
  readonly characterId?: string;
  readonly episodeId?: string;
  readonly ordinal?: number;
  readonly episodeIndex?: number;
  readonly presence?: 'present' | 'mentioned';
}

export interface CharacterPipelineRadarThresholds {
  readonly stagnantL1Chapters?: number;
  readonly longAbsentChapters?: number;
  readonly minL2WarmupChapters?: number;
}

export interface CharacterPipelineRadarInput {
  readonly assetCards?: readonly AssetCard[] | null;
  readonly growthCurves?: readonly GrowthCurve[] | null;
  readonly arcRegistry?: Pick<ArcRegistry, 'beats'> | readonly ArcBeat[] | null;
  readonly mentionRows?: readonly CharacterPresenceRecord[] | null;
  readonly relationshipGraph?: Pick<RelationshipGraph, 'nodes' | 'edges'> | null;
  readonly currentOrdinal: number;
  readonly protagonistCardId?: string;
  readonly episodeOrdinalById?: Readonly<Record<string, number>> | ReadonlyMap<string, number>;
  readonly episodeOutlines?: ReadonlyArray<{ id: string; index: number }> | null;
  readonly thresholds?: CharacterPipelineRadarThresholds;
}

export interface CharacterPipelineRadarEntry {
  readonly characterId: string;
  readonly characterName: string;
  readonly tier: 'S' | 'A';
  readonly isProtagonist: boolean;
  readonly highestRevealedLayer: OnionRevealLayer | null;
  readonly plannedNextLayer: OnionRevealLayer | null;
  readonly l2WarmupChapters: number;
  readonly chaptersAtCurrentLayer: number;
  readonly chaptersSinceLastPresent: number | null;
  readonly nonProtagonistEdgeCount: number;
  readonly sunflowerRisk: boolean;
  readonly needsL2WarmupBeforeDarkTurn: boolean;
  readonly stagnantAtL1: boolean;
  readonly longAbsent: boolean;
  readonly preWriteOnionHint: string;
}

export interface CharacterPipelineCastSummary {
  readonly longAbsentIds: string[];
  readonly stagnantL1Ids: string[];
  readonly missingL2WarmupIds: string[];
  readonly sunflowerRiskIds: string[];
}

export interface CharacterPipelineRadarResult {
  readonly currentOrdinal: number;
  readonly characters: CharacterPipelineRadarEntry[];
  readonly byCharacterId: Record<string, CharacterPipelineRadarEntry>;
  readonly castSummary: CharacterPipelineCastSummary;
}

type CharacterCard = Extract<AssetCard, { type: 'character' }>;

const SHORT_LAYER_CODE: Readonly<Record<OnionRevealLayer, string>> = {
  L1_hook: 'L1',
  L2_daily: 'L2',
  L3_vulnerability: 'L3',
  L4_pressure_choice: 'L4',
  L5_resonance: 'L5',
};

function hasProtagonistMarker(card: CharacterCard): boolean {
  const role = card.basics?.functionalRole ?? card.narrative?.storyFunction ?? '';
  if (/主角|protagonist/i.test(role)) return true;
  return (
    Array.isArray(card.tags) &&
    card.tags.some((t) => typeof t === 'string' && /主角|protagonist/i.test(t))
  );
}

function resolveRadarProtagonistIds(
  charCards: readonly CharacterCard[],
  explicitId?: string,
): Set<string> {
  const ids = new Set<string>();
  const trimmedExplicit = explicitId?.trim();
  if (trimmedExplicit) {
    for (const card of charCards) {
      if (card.id === trimmedExplicit) ids.add(card.id);
    }
    return ids;
  }
  for (const card of charCards) {
    if (hasProtagonistMarker(card)) ids.add(card.id);
  }
  if (ids.size === 0) {
    const firstS = charCards.find((card) => card.characterTier === 'S');
    if (firstS) ids.add(firstS.id);
  }
  return ids;
}

function buildEpisodeOrdinalLookup(input: CharacterPipelineRadarInput): Map<string, number> {
  const map = new Map<string, number>();
  for (const ep of [...(input.episodeOutlines ?? [])].sort((a, b) => a.index - b.index)) {
    map.set(ep.id, ep.index);
  }
  const entries =
    input.episodeOrdinalById instanceof Map
      ? input.episodeOrdinalById.entries()
      : Object.entries(input.episodeOrdinalById ?? {});
  for (const [epId, ord] of entries) {
    if (Number.isFinite(ord)) map.set(epId, ord);
  }
  for (const row of input.mentionRows ?? []) {
    if (!row.episodeId || map.has(row.episodeId)) continue;
    const rowOrd =
      typeof row.ordinal === 'number' && Number.isFinite(row.ordinal)
        ? row.ordinal
        : typeof row.episodeIndex === 'number' && Number.isFinite(row.episodeIndex)
          ? row.episodeIndex
          : undefined;
    if (rowOrd !== undefined) map.set(row.episodeId, rowOrd);
  }
  return map;
}

function resolveBeatOrdinal(beat: ArcBeat, episodeOrdMap: ReadonlyMap<string, number>): number {
  const mapped = beat.episodeId ? episodeOrdMap.get(beat.episodeId) : undefined;
  return mapped !== undefined ? mapped : beat.episodeIndex;
}

function extractArcBeats(
  arcRegistry: CharacterPipelineRadarInput['arcRegistry'],
): readonly ArcBeat[] {
  if (!arcRegistry) return [];
  if (Array.isArray(arcRegistry)) return arcRegistry;
  return 'beats' in arcRegistry && Array.isArray(arcRegistry.beats) ? arcRegistry.beats : [];
}

function resolvePresenceOrdinal(
  row: CharacterPresenceRecord,
  episodeOrdMap: ReadonlyMap<string, number>,
): number | undefined {
  if (typeof row.ordinal === 'number' && Number.isFinite(row.ordinal)) return row.ordinal;
  if (typeof row.episodeIndex === 'number' && Number.isFinite(row.episodeIndex)) {
    return row.episodeIndex;
  }
  return row.episodeId ? episodeOrdMap.get(row.episodeId) : undefined;
}

function addMapSet<K, V>(map: Map<K, Set<V>>, key: K, val: V): void {
  let set = map.get(key);
  if (!set) {
    set = new Set<V>();
    map.set(key, set);
  }
  set.add(val);
}

function collectNonProtagonistPeersByCard(
  graph: Pick<RelationshipGraph, 'nodes' | 'edges'> | null | undefined,
  characterCardIds: ReadonlySet<string>,
  protagonistIds: ReadonlySet<string>,
): Map<string, Set<string>> {
  const peers = new Map<string, Set<string>>();
  if (!graph?.edges?.length) return peers;

  const nodeToCardId = new Map<string, string>();
  const graphCharIds = new Set<string>(characterCardIds);
  for (const node of graph.nodes ?? []) {
    nodeToCardId.set(node.id, node.assetCardId);
    if (node.type === 'character') graphCharIds.add(node.assetCardId);
  }
  const linkPeer = (a: string, b: string) => {
    if (a === b || protagonistIds.has(b)) return;
    if (graphCharIds.size > 0 && !graphCharIds.has(b)) return;
    addMapSet(peers, a, b);
  };
  for (const edge of graph.edges) {
    const fromId = nodeToCardId.get(edge.from) ?? edge.from;
    const toId = nodeToCardId.get(edge.to) ?? edge.to;
    linkPeer(fromId, toId);
    linkPeer(toId, fromId);
  }
  return peers;
}

function buildPreWriteOnionHint(p: Omit<CharacterPipelineRadarEntry, 'preWriteOnionHint'>): string {
  const curCode = p.highestRevealedLayer ? SHORT_LAYER_CODE[p.highestRevealedLayer] : '未登场';
  const nextCode = p.plannedNextLayer ? SHORT_LAYER_CODE[p.plannedNextLayer] : null;
  let base: string;
  if (p.needsL2WarmupBeforeDarkTurn) {
    base = `当前${curCode}，进${nextCode ?? 'L3/L4'}前缺L2日常蓄水，禁提前掀底牌`;
  } else if (p.stagnantAtL1) {
    base = `当前L1（已${p.chaptersAtCurrentLayer}章未进L2），宜给日常毛边；禁掀L4底牌`;
  } else if (p.highestRevealedLayer === null) {
    base = '尚未登场，首秀锚定L1识别钩与人性毛边，禁掀深层底牌';
  } else if (p.highestRevealedLayer === 'L1_hook') {
    base = `当前L1（已${p.chaptersAtCurrentLayer}章），稳步过渡至L2日常；禁掀L4底牌`;
  } else if (p.highestRevealedLayer === 'L2_daily') {
    base = `当前L2日常蓄水（已${p.l2WarmupChapters}章），可铺垫L3裂缝，暂禁L4摊牌`;
  } else if (p.highestRevealedLayer === 'L3_vulnerability') {
    base = '当前L3已露裂缝，推进向L4高压抉择，守住缺陷代价';
  } else if (p.highestRevealedLayer === 'L4_pressure_choice') {
    base = '当前L4抉择已落，收束L5羁绊余韵与人物句号';
  } else {
    base = '已达L5羁绊句号，守住终局余韵不倒退';
  }
  if (p.longAbsent && p.chaptersSinceLastPresent !== null) {
    const suffix = `；失踪${p.chaptersSinceLastPresent}章宜召回`;
    if (base.length + suffix.length <= MAX_PREWRITE_ONION_HINT_CHARS) base += suffix;
  }
  return base.length <= MAX_PREWRITE_ONION_HINT_CHARS
    ? base
    : `${base.slice(0, MAX_PREWRITE_ONION_HINT_CHARS - 1)}…`;
}

/** Pure 0-LLM cast pipeline radar for S/A characters. */
export function deriveCharacterPipelineRadar(
  input: CharacterPipelineRadarInput,
): CharacterPipelineRadarResult {
  const currentOrdinal = Number.isFinite(input.currentOrdinal) ? input.currentOrdinal : 0;
  const stagnantL1Threshold = Math.max(
    1,
    input.thresholds?.stagnantL1Chapters ?? DEFAULT_STAGNANT_L1_CHAPTERS,
  );
  const longAbsentThreshold = Math.max(
    1,
    input.thresholds?.longAbsentChapters ?? DEFAULT_LONG_ABSENT_CHAPTERS,
  );
  const minL2Warmup = Math.max(
    1,
    input.thresholds?.minL2WarmupChapters ?? DEFAULT_MIN_L2_WARMUP_CHAPTERS,
  );

  const charCards = (input.assetCards ?? []).filter(
    (c): c is CharacterCard => c.type === 'character',
  );
  const characterCardIds = new Set(charCards.map((c) => c.id));
  const protagonistIds = resolveRadarProtagonistIds(charCards, input.protagonistCardId);
  const trackedCards: Array<{ card: CharacterCard; tier: 'S' | 'A'; isProtagonist: boolean }> = [];
  for (const card of charCards) {
    const isProtag = protagonistIds.has(card.id);
    const effectiveTier = card.characterTier ?? (isProtag ? 'S' : undefined);
    if (effectiveTier === 'S' || effectiveTier === 'A') {
      trackedCards.push({ card, tier: effectiveTier, isProtagonist: isProtag });
    }
  }

  const curveByCharId = new Map<string, GrowthCurve>();
  for (const curve of input.growthCurves ?? []) {
    if (curve.character_id) curveByCharId.set(curve.character_id, curve);
  }

  const episodeOrdMap = buildEpisodeOrdinalLookup(input);
  const presentOrdinalsByChar = new Map<string, Set<number>>();
  for (const row of input.mentionRows ?? []) {
    if (row.presence === 'mentioned') continue;
    const charId = row.entryId ?? row.cardId ?? row.characterId;
    const ord = charId ? resolvePresenceOrdinal(row, episodeOrdMap) : undefined;
    if (charId && ord !== undefined && ord <= currentOrdinal) {
      addMapSet(presentOrdinalsByChar, charId, ord);
    }
  }

  const growthBeatsByChar = new Map<string, Array<{ beat: ArcBeat; ord: number }>>();
  for (const beat of extractArcBeats(input.arcRegistry)) {
    if (beat.arcKind !== 'growth') continue;
    const ord = resolveBeatOrdinal(beat, episodeOrdMap);
    if (ord > currentOrdinal) continue;
    const raw = beat.arcRef.startsWith('growth:')
      ? beat.arcRef.slice('growth:'.length)
      : beat.arcRef;
    const charId = raw.trim();
    if (!charId) continue;
    const list = growthBeatsByChar.get(charId) ?? [];
    list.push({ beat, ord });
    growthBeatsByChar.set(charId, list);
  }

  const nonProtagPeersByCard = collectNonProtagonistPeersByCard(
    input.relationshipGraph,
    characterCardIds,
    protagonistIds,
  );

  const characters: CharacterPipelineRadarEntry[] = [];
  const byCharacterId: Record<string, CharacterPipelineRadarEntry> = {};
  const longAbsentIds: string[] = [];
  const stagnantL1Ids: string[] = [];
  const missingL2WarmupIds: string[] = [];
  const sunflowerRiskIds: string[] = [];

  for (const { card, tier, isProtagonist } of trackedCards) {
    const beats = growthBeatsByChar.get(card.id) ?? [];
    const presentOrdinals = presentOrdinalsByChar.get(card.id) ?? new Set<number>();

    let highestRevealedLayer: OnionRevealLayer | null = null;
    for (const { beat: b } of beats) {
      if (
        b.revealLayer &&
        (!highestRevealedLayer || compareOnionRevealLayer(b.revealLayer, highestRevealedLayer) > 0)
      ) {
        highestRevealedLayer = b.revealLayer;
      }
    }
    if (highestRevealedLayer === null && presentOrdinals.size > 0) highestRevealedLayer = 'L1_hook';

    let plannedNextLayer: OnionRevealLayer | null = null;
    for (const tp of curveByCharId.get(card.id)?.turning_points ?? []) {
      if (
        tp.revealLayer &&
        (!highestRevealedLayer || compareOnionRevealLayer(tp.revealLayer, highestRevealedLayer) > 0)
      ) {
        plannedNextLayer = tp.revealLayer;
        break;
      }
    }
    if (plannedNextLayer === null) plannedNextLayer = getNextOnionRevealLayer(highestRevealedLayer);

    const l2Ordinals = new Set<number>();
    let firstL2Ord: number | undefined;
    let firstL3PlusOrd: number | undefined;
    for (const { beat: b, ord } of beats) {
      if (b.revealLayer === 'L2_daily') {
        l2Ordinals.add(ord);
        if (firstL2Ord === undefined || ord < firstL2Ord) firstL2Ord = ord;
      } else if (b.revealLayer && compareOnionRevealLayer(b.revealLayer, 'L3_vulnerability') >= 0) {
        if (firstL3PlusOrd === undefined || ord < firstL3PlusOrd) firstL3PlusOrd = ord;
      }
    }
    if (firstL2Ord !== undefined) {
      for (const ord of presentOrdinals) {
        if (ord >= firstL2Ord && (firstL3PlusOrd === undefined || ord < firstL3PlusOrd))
          l2Ordinals.add(ord);
      }
    }
    const l2WarmupChapters = l2Ordinals.size;

    let chaptersAtCurrentLayer = 0;
    if (highestRevealedLayer !== null) {
      let enteredOrd: number | undefined;
      for (const { beat: b, ord } of beats) {
        if (
          b.revealLayer === highestRevealedLayer &&
          (enteredOrd === undefined || ord < enteredOrd)
        ) {
          enteredOrd = ord;
        }
      }
      if (enteredOrd === undefined && presentOrdinals.size > 0)
        enteredOrd = Math.min(...presentOrdinals);
      if (enteredOrd !== undefined) {
        const layerOrds = new Set<number>();
        for (const ord of presentOrdinals) if (ord >= enteredOrd) layerOrds.add(ord);
        for (const { ord } of beats) if (ord >= enteredOrd) layerOrds.add(ord);
        chaptersAtCurrentLayer = layerOrds.size;
      }
    }

    const lastPresentOrd =
      presentOrdinals.size > 0
        ? Math.max(...presentOrdinals)
        : beats.length > 0
          ? Math.max(...beats.map((b) => b.ord))
          : undefined;
    const chaptersSinceLastPresent =
      lastPresentOrd !== undefined ? Math.max(0, currentOrdinal - lastPresentOrd) : null;
    const nonProtagonistEdgeCount = nonProtagPeersByCard.get(card.id)?.size ?? 0;
    const sunflowerRisk = !isProtagonist && nonProtagonistEdgeCount === 0;
    const isDarkTurnNext =
      plannedNextLayer === 'L3_vulnerability' || plannedNextLayer === 'L4_pressure_choice';
    const hasNotEnteredDarkYet =
      highestRevealedLayer === null ||
      compareOnionRevealLayer(highestRevealedLayer, 'L3_vulnerability') < 0;
    const needsL2WarmupBeforeDarkTurn =
      isDarkTurnNext && hasNotEnteredDarkYet && l2WarmupChapters < minL2Warmup;
    const stagnantAtL1 =
      highestRevealedLayer === 'L1_hook' && chaptersAtCurrentLayer >= stagnantL1Threshold;
    const longAbsent =
      chaptersSinceLastPresent !== null && chaptersSinceLastPresent >= longAbsentThreshold;

    const baseEntry: Omit<CharacterPipelineRadarEntry, 'preWriteOnionHint'> = {
      characterId: card.id,
      characterName: card.name,
      tier,
      isProtagonist,
      highestRevealedLayer,
      plannedNextLayer,
      l2WarmupChapters,
      chaptersAtCurrentLayer,
      chaptersSinceLastPresent,
      nonProtagonistEdgeCount,
      sunflowerRisk,
      needsL2WarmupBeforeDarkTurn,
      stagnantAtL1,
      longAbsent,
    };
    const entry: CharacterPipelineRadarEntry = {
      ...baseEntry,
      preWriteOnionHint: buildPreWriteOnionHint(baseEntry),
    };
    characters.push(entry);
    byCharacterId[card.id] = entry;
    if (longAbsent) longAbsentIds.push(card.id);
    if (stagnantAtL1) stagnantL1Ids.push(card.id);
    if (needsL2WarmupBeforeDarkTurn) missingL2WarmupIds.push(card.id);
    if (sunflowerRisk) sunflowerRiskIds.push(card.id);
  }

  return {
    currentOrdinal,
    characters,
    byCharacterId,
    castSummary: { longAbsentIds, stagnantL1Ids, missingL2WarmupIds, sunflowerRiskIds },
  };
}
