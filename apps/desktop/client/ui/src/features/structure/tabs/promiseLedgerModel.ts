import type {
  PromiseCategoryKey,
  PromiseEntry,
  PromiseMilestone,
  PromiseRegistry,
} from '@closure/shared-contracts/renderer';

export type LedgerFormat = 'table' | 'gantt';
export type StatusFilter = 'all' | 'active' | 'overdue' | 'resolved' | 'unscheduled';

export const CAT_KEYS: readonly PromiseCategoryKey[] = [
  'plot_hook',
  'mystery',
  'character_arc',
  'relationship',
  'world_rule',
  'power_system',
  'item_clue',
  'prophecy',
  'faction_conflict',
  'other',
];

export const CAT_META: Record<PromiseCategoryKey, { label: string; tone: string }> = {
  plot_hook: { label: '剧情钩子', tone: 'pa-cat-badge--hook' },
  mystery: { label: '悬念谜团', tone: 'pa-cat-badge--info' },
  character_arc: { label: '角色弧光', tone: 'pa-cat-badge--hook' },
  relationship: { label: '关系羁绊', tone: 'pa-cat-badge--err' },
  world_rule: { label: '世界规则', tone: 'pa-cat-badge--info' },
  power_system: { label: '力量体系', tone: 'pa-cat-badge--warn' },
  item_clue: { label: '器物线索', tone: 'pa-cat-badge--ok' },
  prophecy: { label: '预言宿命', tone: 'pa-cat-badge--warn' },
  faction_conflict: { label: '势力纷争', tone: 'pa-cat-badge--err' },
  other: { label: '其他', tone: '' },
};

const CAT_ALIASES: Record<string, PromiseCategoryKey> = {
  setup_payoff: 'plot_hook',
  foreshadow: 'plot_hook',
  foreshadowing: 'plot_hook',
  hook: 'plot_hook',
  countdown_crisis: 'plot_hook',
  revenge_debt: 'plot_hook',
  mirror: 'plot_hook',
  motif: 'plot_hook',
  secret: 'mystery',
  identity: 'mystery',
  clue: 'mystery',
  suspense: 'mystery',
  character: 'character_arc',
  arc: 'character_arc',
  growth: 'character_arc',
  romance: 'relationship',
  bond: 'relationship',
  rival: 'relationship',
  rule: 'world_rule',
  lore: 'world_rule',
  ability: 'power_system',
  power_showcase: 'power_system',
  ranking_milestone: 'power_system',
  item: 'item_clue',
  prop: 'item_clue',
  artifact: 'item_clue',
  omen: 'prophecy',
  fate: 'prophecy',
  faction: 'faction_conflict',
  conspiracy: 'faction_conflict',
};

const META_OPEN_RE = /<!--\s*closure-foreshadow-meta/gi;
const META_COMMENT_RE = /<!--\s*closure-foreshadow-meta(?:\s*:\s*|\s+)([\s\S]*?)-->/gi;

export interface ParsedPromiseRow {
  entry: PromiseEntry;
  milestones: PromiseMilestone[];
  category: PromiseCategoryKey;
  customTag?: string;
  locked: string[];
  volumeId?: string;
  scope: 'general' | 'adult_only';
  statusInfo: { kind: Exclude<StatusFilter, 'all'>; overdueBy: number };
}

function parseMeta(notes?: string) {
  if (!notes || !notes.toLowerCase().includes('closure-foreshadow-meta')) {
    return { malformed: false, locked: [] as string[] };
  }
  const openCount = (notes.match(META_OPEN_RE) ?? []).length;
  let closed = 0;
  let malformed = false;
  let volumeId: string | undefined;
  let ratingScope: 'general' | 'adult_only' | undefined;
  const locked: string[] = [];
  const re = new RegExp(META_COMMENT_RE.source, 'gi');
  for (let m = re.exec(notes); m !== null; m = re.exec(notes)) {
    try {
      const obj = JSON.parse((m[1] ?? '').trim()) as unknown;
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
        malformed = true;
        continue;
      }
      closed += 1;
      const r = obj as Record<string, unknown>;
      if (r.adultOnly === true || r.adult_only === true) ratingScope = 'adult_only';
      for (const c of [r.ratingScope, r.rating_scope]) {
        if (c == null) continue;
        if (typeof c !== 'string' || c.trim().toLowerCase() !== 'general')
          ratingScope = 'adult_only';
        else if (ratingScope !== 'adult_only') ratingScope = 'general';
      }
      if (Array.isArray(r.lockedFields)) {
        for (const f of r.lockedFields)
          if (typeof f === 'string' && f.trim()) locked.push(f.trim());
      }
      if (typeof r.volumeId === 'string' && r.volumeId.trim()) volumeId = r.volumeId.trim();
    } catch {
      malformed = true;
    }
  }
  return {
    ratingScope,
    malformed: malformed || openCount !== closed,
    locked: [...new Set(locked)],
    volumeId,
  };
}

/** Fail-closed resolver checking first-class ratingScope and legacy HTML meta comments. */
export function resolvePromiseScope(entry: PromiseEntry): 'general' | 'adult_only' {
  const raw = entry.ratingScope ?? (entry as { rating_scope?: unknown }).rating_scope;
  if (raw != null && (typeof raw !== 'string' || raw.trim().toLowerCase() !== 'general')) {
    return 'adult_only';
  }
  const legacy = parseMeta(entry.notes);
  return legacy.malformed || legacy.ratingScope === 'adult_only' ? 'adult_only' : 'general';
}

export function resolvePromiseLocks(entry: PromiseEntry): string[] {
  if (Array.isArray(entry.lockedFields)) {
    return [...new Set(entry.lockedFields.filter((f) => typeof f === 'string' && f.trim()))];
  }
  return parseMeta(entry.notes).locked;
}

export function resolvePromiseVolume(entry: PromiseEntry): string | undefined {
  if (typeof entry.volumeId === 'string' && entry.volumeId.trim()) return entry.volumeId.trim();
  return parseMeta(entry.notes).volumeId;
}

export function normalizePromiseCat(
  raw?: string,
  customTag?: string,
): { cat: PromiseCategoryKey; tag?: string } {
  const tag = customTag?.trim() || undefined;
  const trimmed = raw?.trim();
  if (!trimmed) return { cat: 'other', tag };
  const key = trimmed.toLowerCase().replace(/[\s-]+/g, '_');
  if ((CAT_KEYS as readonly string[]).includes(key)) {
    return { cat: key as PromiseCategoryKey, tag };
  }
  return { cat: CAT_ALIASES[key] ?? 'other', tag: tag ?? trimmed };
}

export function readPromiseRegistry(raw: unknown): PromiseRegistry {
  if (!raw || typeof raw !== 'object') {
    return {
      promises: [],
      beats: [],
      arrangements: [],
      occurrences: [],
      version: 0,
      updatedBy: 'user',
    };
  }
  const r = raw as Partial<PromiseRegistry>;
  return {
    promises: Array.isArray(r.promises) ? r.promises : [],
    beats: Array.isArray(r.beats) ? r.beats : [],
    arrangements: Array.isArray(r.arrangements) ? r.arrangements : [],
    occurrences: Array.isArray(r.occurrences) ? r.occurrences : [],
    version: typeof r.version === 'number' ? r.version : 0,
    updatedBy: r.updatedBy ?? 'user',
    ...(r.legacyForeshadowRegistry !== undefined
      ? { legacyForeshadowRegistry: r.legacyForeshadowRegistry }
      : {}),
  };
}

export function mergePromiseMilestones(
  reg: PromiseRegistry,
  entry: PromiseEntry,
  epIdxById: Map<string, number>,
  sceneChById: Map<string, number>,
): PromiseMilestone[] {
  const out: PromiseMilestone[] = [];
  const seen = new Set<string>();
  const push = (ms: PromiseMilestone) => {
    const key = `${ms.track}|${ms.beat}|${ms.episodeId ?? ''}|${ms.sceneId ?? ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    const ch =
      ms.chapterIndex ??
      (ms.episodeId ? epIdxById.get(ms.episodeId) : undefined) ??
      (ms.sceneId ? sceneChById.get(ms.sceneId) : undefined);
    out.push({ ...ms, ...(ch !== undefined ? { chapterIndex: ch } : {}) });
  };
  for (const ms of entry.milestones ?? []) {
    if (ms && typeof ms.id === 'string') push(ms);
  }
  for (const occ of reg.occurrences ?? []) {
    if (occ.promiseId !== entry.id) continue;
    push({
      id: `occ:${occ.id}`,
      track: 'manuscript_claimed',
      beat: occ.kind === 'setback' ? 'twist' : occ.kind,
      episodeId: occ.episodeId,
      sceneId: occ.sceneRef,
      summary: occ.note,
    });
  }
  for (const arr of reg.arrangements ?? []) {
    if (arr.promiseId !== entry.id) continue;
    push({
      id: `arr:${arr.id}`,
      track: 'planned',
      beat: arr.kind === 'setback' ? 'twist' : arr.kind,
      episodeId: arr.episodeId,
      sceneId: arr.sceneRef,
      summary: arr.note,
    });
  }
  for (const b of reg.beats ?? []) {
    if (b.promiseId !== entry.id) continue;
    push({
      id: `beat:${b.id}`,
      track: b.grounding ? 'manuscript_claimed' : 'planned',
      beat: b.kind === 'setback' ? 'twist' : b.kind,
      episodeId: b.episodeId,
      sceneId: b.sceneRef,
      summary: b.note,
    });
  }
  return out.sort((a, b) => (a.chapterIndex ?? 9999) - (b.chapterIndex ?? 9999));
}

export function computePromiseStatus(
  entry: PromiseEntry,
  ms: readonly PromiseMilestone[],
  curCh: number,
): { kind: Exclude<StatusFilter, 'all'>; overdueBy: number } {
  if (entry.status === 'fulfilled' || entry.status === 'abandoned') {
    return { kind: 'resolved', overdueBy: 0 };
  }
  if (ms.length === 0) return { kind: 'unscheduled', overdueBy: 0 };
  const last = ms.reduce((m, x) => Math.max(m, x.chapterIndex ?? -1), -1);
  if (
    entry.cadenceChapters &&
    entry.cadenceChapters > 0 &&
    last >= 0 &&
    curCh - last > entry.cadenceChapters
  ) {
    return { kind: 'overdue', overdueBy: curCh - last - entry.cadenceChapters };
  }
  return { kind: 'active', overdueBy: 0 };
}
