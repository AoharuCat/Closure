import type { GrowthCurve, StoryDecision } from '@closure/shared-contracts/renderer';
import { isRecordAllowedForScope } from '../stream/streamModelHelpers';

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

/** Fail-closed check aligned with streamModelHelpers.isRecordAllowedForScope. */
function isAdultRestrictedRecord(rec: Record<string, unknown>): boolean {
  return !isRecordAllowedForScope(rec, false);
}

function normalizeRefTokens(raw: string): string[] {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return [];
  const tokens = new Set<string>([trimmed]);
  const strippedPrefix = trimmed.replace(/^(?:episode|chapter-plan|chapter):/, '');
  if (strippedPrefix) tokens.add(strippedPrefix);
  const slashBase = strippedPrefix.split('/').pop()?.replace(/\.md$/i, '');
  if (slashBase) tokens.add(slashBase);
  return [...tokens];
}

function collectUnlockedChapterRefs(doc: unknown): Set<string> {
  const unlocked = new Set<string>();
  if (!doc || typeof doc !== 'object') return unlocked;
  const novel = (doc as { novel?: { chapters?: unknown } }).novel;
  const chapters = novel?.chapters;
  if (!Array.isArray(chapters)) return unlocked;
  for (const item of chapters) {
    if (!item || typeof item !== 'object') continue;
    const ch = item as Record<string, unknown>;
    if (!isAdultRestrictedRecord(ch)) continue;
    const singleRefs = [
      ch.id,
      ch.chapterId,
      ch.chapter_id,
      ch.episodeId,
      ch.episode_id,
      ch.file,
      ch.path,
    ];
    for (const ref of singleRefs) {
      if (typeof ref === 'string') {
        for (const tok of normalizeRefTokens(ref)) unlocked.add(tok);
      }
    }
    for (const arr of [ch.episodeRefs, ch.episode_refs]) {
      if (!Array.isArray(arr)) continue;
      for (const ref of arr) {
        if (typeof ref === 'string') {
          for (const tok of normalizeRefTokens(ref)) unlocked.add(tok);
        }
      }
    }
  }
  return unlocked;
}

function referencesUnlockedChapter(
  rec: Record<string, unknown>,
  unlocked: ReadonlySet<string>,
): boolean {
  if (unlocked.size === 0) return false;
  const epRef = rec.relatedEpisodeId ?? rec.related_episode_id;
  if (typeof epRef === 'string') {
    for (const tok of normalizeRefTokens(epRef)) {
      if (unlocked.has(tok)) return true;
    }
  }
  const sourceRefs = rec.sourceRefs ?? rec.source_refs;
  if (Array.isArray(sourceRefs)) {
    for (const ref of sourceRefs) {
      if (typeof ref !== 'string') continue;
      for (const tok of normalizeRefTokens(ref)) {
        if (unlocked.has(tok)) return true;
      }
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
    const rawCharTier =
      typeof rec.characterTier === 'string' ? rec.characterTier.trim().toUpperCase() : '';
    const rawTier = typeof rec.tier === 'string' ? rec.tier.trim().toUpperCase() : '';
    const effectiveTier: 'S' | 'A' | null =
      rawCharTier === 'S' || rawCharTier === 'A'
        ? rawCharTier
        : !rawCharTier && (rawTier === 'S' || rawTier === 'A')
          ? rawTier
          : !rawCharTier && rawTier === 'CORE'
            ? 'A'
            : null;
    if (!id || !name || !effectiveTier) continue;
    out.push({ id, name, tier: effectiveTier });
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
  const unlockedRefs = allowAdult ? new Set<string>() : collectUnlockedChapterRefs(doc);
  return raw.filter((item): item is StoryDecision => {
    if (!item || typeof item !== 'object') return false;
    const rec = item as Record<string, unknown>;
    if (typeof rec.id !== 'string' || typeof rec.summary !== 'string') return false;
    if (
      !allowAdult &&
      (isAdultRestrictedRecord(rec) || referencesUnlockedChapter(rec, unlockedRefs))
    ) {
      return false;
    }
    return true;
  });
}
