import type {
  EmotionPoint,
  EpisodeOutline,
  OutlinePhase,
  ResolvedStoryUnit,
  SceneLine,
  SceneNode,
} from '@closure/shared-contracts/renderer';
import { resolveSceneLocationIds } from '@closure/shared-contracts/renderer';
import type { StreamFilterState } from '../../../shared/store/structureStore';
import type { deriveAuthorPulseTint, EmotionTint } from '../authorPulseHelpers';

export type StreamCardPlacement = {
  key: string;
  kind: 'primary' | 'convergence' | 'continuation' | 'echo';
  node: SceneNode;
  chapterIndex: number;
  startChapterIndex: number;
  endChapterIndex: number;
  isCrossChapter: boolean;
  colIndex: number;
  colSpan: number;
  lineId: string;
  allLineIds: string[];
  visibleLineIds: string[];
  hiddenLineCount: number;
  orderInChapter: number;
  echoTargetLineName?: string;
};

export type StreamChapterInsight = {
  emotionPoint?: EmotionPoint;
  emotionTint?: EmotionTint;
  valence: number | null;
  authorPulse?: ReturnType<typeof deriveAuthorPulseTint>;
  pacingIntensity?: number;
  infoGapCount: number;
  infoGapLabel?: string;
  promiseCount: number;
  promiseLabels: string[];
};

export type StreamChapterRow = {
  chapterIndex: number;
  episode?: EpisodeOutline;
  title: string;
  status: 'planning' | 'drafted' | 'finalized';
  isWritten: boolean;
  laneItems: Map<number, StreamCardPlacement[]>;
  convergenceItems: StreamCardPlacement[];
  hiddenLineCount: number;
  hiddenLineNames: string[];
  foreshadowLabels: string[];
  insight: StreamChapterInsight;
};

export type StreamStoryUnitGroup = {
  id: string;
  title: string;
  phaseId?: string;
  arcTags: string[];
  deliberateBreak: boolean;
  chapterFrom: number;
  chapterTo: number;
  rows: StreamChapterRow[];
};

export type StreamVolumeGroup = {
  id: string;
  title: string;
  chapterFrom: number;
  chapterTo: number;
  units: StreamStoryUnitGroup[];
};

export type StreamRibbonCell = {
  volumeId: string;
  lineId: string;
  sceneCount: number;
  chapterBars: number[];
  firstChapterIndex: number;
};

const LEGACY_META_OPEN_RE = /<!--\s*closure-foreshadow-meta/gi;
const LEGACY_META_COMMENT_RE = /<!--\s*closure-foreshadow-meta(?:\s*:\s*|\s+)([\s\S]*?)-->/gi;
const LEGACY_ADULT_MARKER_RE = /<!--\s*adult_only\b/i;
const META_COMMENT_SCAN_FIELDS = [
  'notes',
  'summary',
  'description',
  'note',
  'title',
  'label',
  'reason',
] as const;

const PUBLIC_DISTRIBUTION_MODES = new Set(['public_platform', 'public_serialized', 'public']);
const PUBLIC_RATING_TRACKS = new Set(['all_ages', 'dual_track_public']);

function isNonGeneralExplicitScope(raw: unknown): boolean {
  if (raw === undefined || raw === null) return false;
  if (typeof raw !== 'string') return true;
  return raw.trim().toLowerCase() !== 'general';
}

function isRestrictedDistributionMode(raw: unknown): boolean {
  if (raw === undefined || raw === null) return false;
  if (typeof raw !== 'string') return true;
  return !PUBLIC_DISTRIBUTION_MODES.has(raw.trim().toLowerCase());
}

function isRestrictedRatingTrack(raw: unknown): boolean {
  if (raw === undefined || raw === null) return false;
  if (typeof raw !== 'string') return true;
  return !PUBLIC_RATING_TRACKS.has(raw.trim().toLowerCase());
}

function isRestrictedCanonPolicy(raw: unknown): boolean {
  if (raw === undefined || raw === null) return false;
  if (typeof raw !== 'string') return true;
  return raw.trim().toLowerCase() !== 'full_canon_merge';
}

function hasRestrictedFields(rec: Record<string, unknown>): boolean {
  if (
    rec.adultOnly === true ||
    rec.adult_only === true ||
    rec.explicitAdult === true ||
    rec.explicit_adult === true ||
    rec.r18 === true
  ) {
    return true;
  }
  for (const candidate of [rec.ratingScope, rec.rating_scope, rec.rail]) {
    if (isNonGeneralExplicitScope(candidate)) return true;
  }
  for (const candidate of [rec.distributionMode, rec.distribution_mode]) {
    if (isRestrictedDistributionMode(candidate)) return true;
  }
  for (const candidate of [rec.ratingTrack, rec.rating_track]) {
    if (isRestrictedRatingTrack(candidate)) return true;
  }
  for (const candidate of [rec.canonMemoryPolicy, rec.canon_memory_policy]) {
    if (isRestrictedCanonPolicy(candidate)) return true;
  }
  const distPolicy = rec.distributionPolicy ?? rec.distribution_policy;
  if (distPolicy && typeof distPolicy === 'object' && !Array.isArray(distPolicy)) {
    const dp = distPolicy as Record<string, unknown>;
    if (isRestrictedDistributionMode(dp.distributionMode ?? dp.distribution_mode)) return true;
    if (isRestrictedCanonPolicy(dp.canonMemoryPolicy ?? dp.canon_memory_policy)) return true;
  }
  return false;
}

function hasRestrictedMetaComment(rawText: unknown): boolean {
  if (typeof rawText !== 'string') return false;
  if (LEGACY_ADULT_MARKER_RE.test(rawText)) return true;
  if (!rawText.toLowerCase().includes('closure-foreshadow-meta')) {
    return false;
  }
  const openMatches = rawText.match(LEGACY_META_OPEN_RE);
  const openCount = openMatches ? openMatches.length : 0;
  let validClosedCount = 0;
  const regex = new RegExp(LEGACY_META_COMMENT_RE.source, 'gi');
  let match: RegExpExecArray | null = regex.exec(rawText);
  while (match !== null) {
    try {
      const parsed = JSON.parse((match[1] ?? '').trim()) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return true;
      }
      validClosedCount += 1;
      if (hasRestrictedFields(parsed as Record<string, unknown>)) return true;
    } catch {
      return true;
    }
    match = regex.exec(rawText);
  }
  return openCount !== validClosedCount;
}

/**
 * Pure zero-Zod fail-closed rating scope filter for public_only projects.
 */
export function isRecordAllowedForScope(raw: unknown, allowAdult: boolean): boolean {
  if (allowAdult) return true;
  if (!raw || typeof raw !== 'object') return false;
  const rec = raw as Record<string, unknown>;
  if (hasRestrictedFields(rec)) return false;
  for (const field of META_COMMENT_SCAN_FIELDS) {
    if (hasRestrictedMetaComment(rec[field])) return false;
  }
  return true;
}

/**
 * Zero-Zod structural extractor for outline phases and story units.
 */
export function extractOutlinePhasesAndUnits(rawOutline: unknown): {
  phases: OutlinePhase[];
  storyUnits: ResolvedStoryUnit[];
} {
  if (!rawOutline || typeof rawOutline !== 'object') {
    return { phases: [], storyUnits: [] };
  }
  const rawPhases = (rawOutline as { phases?: unknown }).phases;
  if (!Array.isArray(rawPhases)) return { phases: [], storyUnits: [] };
  const phases: OutlinePhase[] = [];
  const storyUnits: ResolvedStoryUnit[] = [];
  for (const p of rawPhases) {
    if (!p || typeof p !== 'object') continue;
    const phaseRec = p as Record<string, unknown>;
    if (typeof phaseRec.id !== 'string' || !phaseRec.id.trim()) continue;
    phases.push(phaseRec as unknown as OutlinePhase);
    const units = phaseRec.story_units;
    if (Array.isArray(units)) {
      for (const u of units) {
        if (!u || typeof u !== 'object') continue;
        const unitRec = u as Record<string, unknown>;
        if (typeof unitRec.id !== 'string' || !unitRec.id.trim()) continue;
        storyUnits.push({
          ...(unitRec as unknown as ResolvedStoryUnit),
          phase_ref: phaseRec.id,
        });
      }
    }
  }
  return { phases, storyUnits };
}

export function readCardMaps(rawAssetCards: unknown, allowAdult: boolean) {
  const characters: Array<{ id: string; name: string }> = [];
  const locations: Array<{ id: string; name: string }> = [];
  const locationNameById = new Map<string, string>();
  const characterNameById = new Map<string, string>();
  if (Array.isArray(rawAssetCards)) {
    for (const raw of rawAssetCards) {
      if (!isRecordAllowedForScope(raw, allowAdult)) continue;
      const card = raw as { id?: unknown; name?: unknown; type?: unknown };
      if (typeof card.id !== 'string' || typeof card.name !== 'string') continue;
      if (card.type === 'location') {
        locations.push({ id: card.id, name: card.name });
        locationNameById.set(card.id, card.name);
      } else if (card.type === 'character') {
        characters.push({ id: card.id, name: card.name });
        characterNameById.set(card.id, card.name);
      }
    }
  }
  return { characters, locations, locationNameById, characterNameById };
}

export function readPromises(rawPromiseRegistry: unknown, allowAdult: boolean) {
  const promises: Array<{ id: string; title: string; chapterIndices: number[] }> = [];
  if (!rawPromiseRegistry || typeof rawPromiseRegistry !== 'object') return promises;
  const reg = rawPromiseRegistry as { promises?: unknown[]; subjects?: unknown[] };
  const list = Array.isArray(reg.promises)
    ? reg.promises
    : Array.isArray(reg.subjects)
      ? reg.subjects
      : [];
  for (const item of list) {
    if (!isRecordAllowedForScope(item, allowAdult)) continue;
    const rec = item as {
      id?: unknown;
      title?: unknown;
      label?: unknown;
      milestones?: Array<{ chapterIndex?: number; chapter?: number }>;
      beats?: Array<{ chapterIndex?: number; chapter?: number }>;
    };
    const id = typeof rec.id === 'string' ? rec.id : '';
    const title =
      typeof rec.title === 'string' ? rec.title : typeof rec.label === 'string' ? rec.label : id;
    if (!id) continue;
    const chapterIndices: number[] = [];
    const msList = Array.isArray(rec.milestones)
      ? rec.milestones
      : Array.isArray(rec.beats)
        ? rec.beats
        : [];
    for (const ms of msList) {
      const ch = typeof ms?.chapterIndex === 'number' ? ms.chapterIndex : ms?.chapter;
      if (typeof ch === 'number' && Number.isInteger(ch) && ch >= 0) chapterIndices.push(ch);
    }
    promises.push({ id, title, chapterIndices });
  }
  return promises;
}

export function readInfoGapsByChapter(
  rawInfoReleaseMap: unknown,
  episodeIndexById: Map<string, number>,
) {
  const byChapter = new Map<number, string[]>();
  if (!rawInfoReleaseMap || typeof rawInfoReleaseMap !== 'object') return byChapter;
  const mapObj = rawInfoReleaseMap as {
    entries?: unknown[];
    items?: unknown[];
    secrets?: unknown[];
  };
  const entries = Array.isArray(mapObj.entries)
    ? mapObj.entries
    : Array.isArray(mapObj.items)
      ? mapObj.items
      : [];
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const rec = entry as {
      episodeId?: string;
      chapterIndex?: number;
      mode?: string;
      secretLabel?: string;
      title?: string;
    };
    const ch =
      typeof rec.chapterIndex === 'number'
        ? rec.chapterIndex
        : rec.episodeId
          ? episodeIndexById.get(rec.episodeId)
          : undefined;
    if (ch === undefined || ch < 0) continue;
    const label = rec.secretLabel ?? rec.title ?? rec.mode ?? '';
    if (!label) continue;
    const list = byChapter.get(ch);
    if (list) list.push(label);
    else byChapter.set(ch, [label]);
  }
  return byChapter;
}

export function areContiguousIndices(indices: readonly number[]): boolean {
  if (indices.length < 2) return false;
  for (let i = 1; i < indices.length; i++) {
    if (indices[i]! !== indices[i - 1]! + 1) return false;
  }
  return true;
}

export function readOrderInChapter(node: SceneNode): number {
  if (
    node.placement?.status === 'scheduled' &&
    typeof node.placement.orderInChapter === 'number' &&
    Number.isFinite(node.placement.orderInChapter)
  ) {
    return node.placement.orderInChapter;
  }
  if (
    typeof node.presentationOrder?.pos === 'number' &&
    Number.isFinite(node.presentationOrder.pos)
  ) {
    return node.presentationOrder.pos;
  }
  return 0;
}

export function matchesStreamFilters(
  node: SceneNode,
  filters: StreamFilterState,
  locationCardIds: ReadonlySet<string>,
  emotionByNode: ReadonlyMap<string, EmotionPoint>,
  promiseById: ReadonlyMap<string, { title: string }>,
): boolean {
  const q = filters.query.trim().toLowerCase();
  if (q) {
    const hay = `${node.title ?? ''} ${node.summary ?? ''} ${node.id}`.toLowerCase();
    if (!hay.includes(q)) return false;
  }
  if (filters.characterId && !(node.assetRefs ?? []).includes(filters.characterId)) return false;
  if (filters.locationId) {
    const locs = resolveSceneLocationIds(node, { locationCardIds });
    if (!locs.includes(filters.locationId)) return false;
  }
  if (filters.promiseId) {
    const pTitle = promiseById.get(filters.promiseId)?.title?.toLowerCase() ?? '';
    const hay = `${node.title ?? ''} ${node.summary ?? ''}`.toLowerCase();
    const hookHit = Boolean(node.craftBlueprint?.infoGapHook?.readerKnows?.includes(pTitle));
    if (!hookHit && (!pTitle || !hay.includes(pTitle))) return false;
  }
  if (filters.obsession) {
    const pt = emotionByNode.get(node.id);
    if ((pt?.authorPulse ?? 'craft') !== filters.obsession) return false;
  }
  if (filters.infoGap === 'has_gap') {
    const hook = node.craftBlueprint?.infoGapHook;
    if (!(hook?.readerKnows || hook?.characterBlinds || hook?.dramaticIrony)) return false;
  }
  return true;
}

export function groupRowsByStoryUnit(
  rows: StreamChapterRow[],
  unitByEpId: Map<string, ResolvedStoryUnit>,
  phaseId: string | undefined,
): StreamStoryUnitGroup[] {
  const groups: StreamStoryUnitGroup[] = [];
  for (const row of rows) {
    const unit = row.episode ? unitByEpId.get(row.episode.id) : undefined;
    const unitId = unit?.id ?? `__unit_${phaseId ?? 'default'}`;
    const last = groups[groups.length - 1];
    if (last && last.id === unitId) {
      last.rows.push(row);
      last.chapterTo = row.chapterIndex;
      continue;
    }
    const rawUnit = unit as
      | (ResolvedStoryUnit & { arc_tags?: string[]; deliberate_break?: boolean; arcBeat?: string })
      | undefined;
    const arcTags = Array.isArray(rawUnit?.arc_tags)
      ? rawUnit.arc_tags
      : rawUnit?.arcBeat
        ? [rawUnit.arcBeat]
        : [];
    groups.push({
      id: unitId,
      title: unit?.title || unitId,
      phaseId,
      arcTags,
      deliberateBreak: Boolean(rawUnit?.deliberate_break),
      chapterFrom: row.chapterIndex,
      chapterTo: row.chapterIndex,
      rows: [row],
    });
  }
  return groups;
}

export function buildRibbonCells(
  volumes: readonly StreamVolumeGroup[],
  allLines: readonly SceneLine[],
  visibleColByLineId: ReadonlyMap<string, number>,
): StreamRibbonCell[] {
  const ribbonCells: StreamRibbonCell[] = [];
  for (const vol of volumes) {
    const volRows = vol.units.flatMap((u) => u.rows);
    for (const line of allLines) {
      const lineIdx = visibleColByLineId.get(line.id);
      let sceneCount = 0;
      const chapterBars: number[] = [];
      for (const row of volRows) {
        let countInRow = 0;
        if (lineIdx !== undefined) {
          countInRow += (row.laneItems.get(lineIdx) ?? []).length;
          countInRow += row.convergenceItems.filter((c) =>
            c.visibleLineIds.includes(line.id),
          ).length;
        }
        sceneCount += countInRow;
        chapterBars.push(countInRow);
      }
      ribbonCells.push({
        volumeId: vol.id,
        lineId: line.id,
        sceneCount,
        chapterBars,
        firstChapterIndex: vol.chapterFrom,
      });
    }
  }
  return ribbonCells;
}
