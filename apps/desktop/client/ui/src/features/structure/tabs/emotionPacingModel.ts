import {
  extractAuthorPulseFromPoint,
  type EmotionCurve,
  type EmotionPoint,
  type PacingCurve,
  type VadTriple,
} from '@closure/shared-contracts/renderer';
import { isRecordAllowedForScope } from '../stream/streamModelHelpers';

export interface EpisodeRowLite {
  id: string;
  index: number;
  title: string;
  phase_ref?: string;
  dramaticBudget?: string;
}

export const COLD_STREAK_MIN = 6;

const asCurveUnit = (u: unknown): EmotionCurve['unit'] =>
  u === 'act' || u === 'episode' || u === 'chapter' || u === 'scene' ? u : 'episode';

export const asEmotionCurve = (raw: unknown): EmotionCurve => {
  if (raw && typeof raw === 'object' && Array.isArray((raw as EmotionCurve).points)) {
    const r = raw as Partial<EmotionCurve>;
    return {
      unit: asCurveUnit(r.unit),
      points: [...(r.points ?? [])],
      emotional_promises: Array.isArray(r.emotional_promises) ? [...r.emotional_promises] : [],
      catharsis_points: Array.isArray(r.catharsis_points) ? [...r.catharsis_points] : [],
    };
  }
  return { unit: 'episode', points: [], emotional_promises: [], catharsis_points: [] };
};

export const asPacingCurve = (raw: unknown): PacingCurve => {
  if (raw && typeof raw === 'object' && Array.isArray((raw as PacingCurve).points)) {
    const r = raw as Partial<PacingCurve>;
    return {
      unit: asCurveUnit(r.unit),
      points: [...(r.points ?? [])],
      ...(r.target_shape ? { target_shape: r.target_shape } : {}),
      risks: Array.isArray(r.risks) ? [...r.risks] : [],
    };
  }
  return { unit: 'episode', points: [], risks: [] };
};

export const asEpisodes = (raw: unknown): EpisodeRowLite[] => {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'))
    .map((ep, i) => ({
      id: typeof ep.id === 'string' && ep.id.trim() ? ep.id : `ep-${i + 1}`,
      index: typeof ep.index === 'number' && Number.isInteger(ep.index) ? ep.index : i,
      title: typeof ep.title === 'string' ? ep.title : '',
      phase_ref: typeof ep.phase_ref === 'string' ? ep.phase_ref : undefined,
      dramaticBudget: typeof ep.dramaticBudget === 'string' ? ep.dramaticBudget : undefined,
    }))
    .sort((a, b) => a.index - b.index);
};

/** Maps internal episode IDs (e.g. `ep-02` / `episode:ep-02`) to localized chapter labels. */
export const formatEmotionChipLabel = (
  raw: string,
  episodes: readonly EpisodeRowLite[],
  tOr: (k: string, f: string, v?: Record<string, string | number>) => string,
): string => {
  const cleaned = raw.trim().replace(/^(?:episode|chapter-plan):/, '');
  const ep = episodes.find((item) => item.id === cleaned);
  if (ep) {
    const ch = tOr('structure.v3.chapterNo', '第 {num} 章', { num: ep.index + 1 });
    return ep.title ? `${ch} · ${ep.title}` : ch;
  }
  const idMatch = /^ep-0*(\d+)$/i.exec(cleaned);
  if (idMatch && Number(idMatch[1]) > 0) {
    return tOr('structure.v3.chapterNo', '第 {num} 章', { num: Number(idMatch[1]) });
  }
  return raw;
};

export const effectiveVad = (pt?: EmotionPoint): VadTriple | null => {
  if (!pt) return null;
  if (pt.sceneVad) return pt.sceneVad;
  const vads = (pt.characters ?? []).map((c) => c.vad).filter((v): v is VadTriple => Boolean(v));
  if (!vads.length) return null;
  return {
    v: vads.reduce((s, x) => s + x.v, 0) / vads.length,
    a: vads.reduce((s, x) => s + x.a, 0) / vads.length,
    d: vads.reduce((s, x) => s + x.d, 0) / vads.length,
  };
};

export function filterEmotionPointCharacters(
  pt: EmotionPoint | undefined,
  allowAdult: boolean,
  restrictedCharRefs: ReadonlySet<string>,
): EmotionPoint | undefined {
  if (!pt || allowAdult || !pt.characters?.length) return pt;
  return {
    ...pt,
    characters: pt.characters.filter(
      (ch) => !restrictedCharRefs.has(ch.characterId.trim()) && isRecordAllowedForScope(ch, false),
    ),
  };
}

export function computeEmotionWorkbenchStats(
  episodes: readonly EpisodeRowLite[],
  byChapter: ReadonlyMap<number, EmotionPoint>,
  rawBrief: unknown,
  allowAdult: boolean,
  restrictedCharRefs: ReadonlySet<string>,
): { ratio: string; obsessedCount: number; coldStreak: number | null } {
  let negSum = 0;
  let posSum = 0;
  let obsessedCount = 0;
  let maxCraftRun = 0;
  let run = 0;
  const taste = (rawBrief as { author_taste_profile?: { writingOrientation?: unknown } } | null)
    ?.author_taste_profile;
  const orientation =
    taste?.writingOrientation === 'commercial' || taste?.writingOrientation === 'expressive'
      ? taste.writingOrientation
      : 'living_human_default';
  for (const ep of episodes) {
    const pt = filterEmotionPointCharacters(
      byChapter.get(ep.index),
      allowAdult,
      restrictedCharRefs,
    );
    const v = effectiveVad(pt)?.v ?? 0;
    if (v < -0.15) negSum += Math.abs(v);
    else if (v > 0.15) posSum += v;
    const pulse = extractAuthorPulseFromPoint(pt);
    if (pulse.authorPulse === 'obsessed') obsessedCount += 1;
    if (pt && pulse.authorPulse === 'craft') {
      run += 1;
      if (run > maxCraftRun) maxCraftRun = run;
    } else run = 0;
  }
  return {
    ratio: negSum > 0 ? (posSum / negSum).toFixed(1) : '—',
    obsessedCount,
    coldStreak:
      orientation === 'living_human_default' && maxCraftRun >= COLD_STREAK_MIN ? maxCraftRun : null,
  };
}

export const upsertByRef = <T extends { refId: string }>(points: T[], next: T): T[] => {
  const idx = points.findIndex((p) => p.refId === next.refId);
  if (idx < 0) return [...points, next];
  const copy = [...points];
  copy[idx] = next;
  return copy;
};
