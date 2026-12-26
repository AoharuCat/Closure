import type { GrowthCurve, StoryDecision } from '@closure/shared-contracts/renderer';

export interface ArcBeatItem {
  id?: string;
  arcRef: string;
  arcKind?: string;
  action: 'advance' | 'close' | string;
  episodeId?: string;
  episodeIndex?: number;
  revealLayer?: string;
  note?: string;
}

export const STAGNATION_THRESHOLD = 10;
export const ONION_KEYS = ['L1', 'L2', 'L3', 'L4', 'L5'] as const;
export const ONION_DEFAULTS: Record<(typeof ONION_KEYS)[number], string> = {
  L1: '表层',
  L2: '习惯',
  L3: '软肋',
  L4: '执念',
  L5: '蜕变',
};

export interface CoreCharCard {
  id: string;
  name: string;
  tier: 'S' | 'A';
}

/** Fail-closed check: any non-'general' scope, adult flag, or adult rail hides the record. */
function isAdultRestrictedRecord(rec: Record<string, unknown>): boolean {
  if (rec.adultOnly === true || rec.adult_only === true || rec.rail === 'adult_only') {
    return true;
  }
  for (const rawScope of [rec.ratingScope, rec.rating_scope]) {
    if (rawScope === undefined || rawScope === null) continue;
    if (typeof rawScope !== 'string' || rawScope.trim().toLowerCase() !== 'general') {
      return true;
    }
  }
  return false;
}

export function readCoreCharacters(raw: unknown, allowAdult: boolean): CoreCharCard[] {
  if (!Array.isArray(raw)) return [];
  const out: CoreCharCard[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    if (rec.type !== 'character') continue;
    if (!allowAdult && isAdultRestrictedRecord(rec)) continue;
    const id = typeof rec.id === 'string' ? rec.id.trim() : '';
    const name = typeof rec.name === 'string' ? rec.name.trim() : '';
    const rawTier = typeof rec.tier === 'string' ? rec.tier.trim().toUpperCase() : '';
    if (!id || !name || (rawTier !== 'S' && rawTier !== 'A')) continue;
    out.push({ id, name, tier: rawTier });
  }
  return out;
}

export function readTolerantGrowthCurves(raw: unknown): Map<string, GrowthCurve> {
  const map = new Map<string, GrowthCurve>();
  if (!raw || typeof raw !== 'object') return map;
  const push = (item: unknown, fallbackId?: string) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return;
    const rec = item as Record<string, unknown>;
    const cid =
      typeof rec.character_id === 'string' && rec.character_id.trim()
        ? rec.character_id.trim()
        : fallbackId?.trim();
    if (!cid) return;
    const turning = Array.isArray(rec.turning_points)
      ? rec.turning_points.filter((p) => p && typeof p === 'object')
      : [];
    const regressions = Array.isArray(rec.regressions)
      ? rec.regressions.filter((r): r is string => typeof r === 'string' && r.trim().length > 0)
      : [];
    map.set(cid, {
      character_id: cid,
      start_state: typeof rec.start_state === 'string' ? rec.start_state : '',
      turning_points: turning as GrowthCurve['turning_points'],
      regressions,
      end_state: typeof rec.end_state === 'string' ? rec.end_state : undefined,
      linked_episode_ids: Array.isArray(rec.linked_episode_ids)
        ? rec.linked_episode_ids.filter((x): x is string => typeof x === 'string')
        : [],
    });
  };
  if (Array.isArray(raw)) {
    for (const item of raw) push(item);
  } else if ('character_id' in (raw as Record<string, unknown>)) {
    push(raw);
  } else {
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) push(v, k);
  }
  return map;
}

export function readArcBeats(raw: unknown): ArcBeatItem[] {
  if (!raw || typeof raw !== 'object') return [];
  const list = Array.isArray(raw)
    ? raw
    : Array.isArray((raw as { beats?: unknown }).beats)
      ? (raw as { beats: unknown[] }).beats
      : [];
  return list.filter(
    (item): item is ArcBeatItem =>
      Boolean(item) &&
      typeof item === 'object' &&
      typeof (item as Record<string, unknown>).arcRef === 'string' &&
      typeof (item as Record<string, unknown>).action === 'string',
  );
}

export function layerRank(layer?: string): number {
  if (!layer) return 0;
  const idx = ONION_KEYS.indexOf(layer as (typeof ONION_KEYS)[number]);
  return idx >= 0 ? idx + 1 : 0;
}

export function readDecisionsFromDoc(doc: unknown, allowAdult: boolean): StoryDecision[] {
  if (!doc || typeof doc !== 'object') return [];
  const novel = (doc as { novel?: { story_decisions?: unknown } }).novel;
  const raw = novel?.story_decisions;
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is StoryDecision => {
    if (!item || typeof item !== 'object') return false;
    const rec = item as Record<string, unknown>;
    if (typeof rec.id !== 'string' || typeof rec.summary !== 'string') return false;
    if (!allowAdult && isAdultRestrictedRecord(rec)) return false;
    return true;
  });
}
