import { z } from 'zod';
import type {
  PromiseBeatKind,
  PromiseEntry,
  PromiseMilestone,
  PromiseMilestoneBeat,
  PromiseMilestoneTrack,
  PromiseRegistry,
} from './creativeFields/promiseRegistry';

/** Closed 10-key i18n-friendly promise category taxonomy. */
export const PROMISE_CATEGORY_KEYS = [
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
] as const;
export type PromiseCategoryKey = (typeof PROMISE_CATEGORY_KEYS)[number];
export const promiseCategoryKeySchema = z.enum(PROMISE_CATEGORY_KEYS);

export type EffectivePromiseRatingScope = 'general' | 'adult_only';

export interface NormalizedPromiseCategory {
  readonly category: PromiseCategoryKey;
  readonly customTag?: string;
}

export interface PromiseMetaEntryInput {
  readonly ratingScope?: string | null;
  readonly rating_scope?: string | null;
  readonly lockedFields?: readonly string[] | null;
  readonly volumeId?: string | null;
  readonly notes?: string | null;
}

const CANONICAL_CATEGORY_SET = new Set<string>(PROMISE_CATEGORY_KEYS);

const CATEGORY_ALIAS_GROUPS: ReadonlyArray<readonly [PromiseCategoryKey, readonly string[]]> = [
  [
    'plot_hook',
    [
      'setup_payoff',
      'foreshadow',
      'foreshadowing',
      'hook',
      'event',
      'countdown_crisis',
      'revenge_debt',
      'mirror',
      'motif',
      'payoff',
    ],
  ],
  ['mystery', ['secret', 'identity', 'clue', 'suspense']],
  ['character_arc', ['character', 'arc', 'growth', 'motivation']],
  ['relationship', ['romance', 'bond', 'rival', 'betrayal']],
  ['world_rule', ['rule', 'lore', 'world', 'setting', 'taboo']],
  [
    'power_system',
    ['ability', 'power_showcase', 'ranking_milestone', 'cultivation', 'golden_finger'],
  ],
  ['item_clue', ['item', 'prop', 'artifact', 'relic']],
  ['prophecy', ['omen', 'vision', 'fate', 'destiny']],
  ['faction_conflict', ['faction', 'organization', 'war', 'politics', 'conspiracy']],
  ['other', ['custom']],
];
const CATEGORY_EXACT_ALIASES: Readonly<Record<string, PromiseCategoryKey>> = Object.fromEntries(
  CATEGORY_ALIAS_GROUPS.flatMap(([key, aliases]) => aliases.map((alias) => [alias, key] as const)),
);

const CATEGORY_KEYWORD_RULES: ReadonlyArray<readonly [PromiseCategoryKey, RegExp]> = [
  ['prophecy', /预言|谶语|宿命|天命|卦象|征兆|神谕|prophec|omen/i],
  ['item_clue', /信物|道具|物件|宝物|法宝|器物|遗物|线索物|item|relic|artifact/i],
  [
    'power_system',
    /力量|战力|能力|境界|晋阶|异能|金手指|外挂|功法|修为|榜单|power|ability|cultivat/i,
  ],
  ['faction_conflict', /势力|阵营|政局|帮派|宗门|战争|阴谋|权谋|faction|guild|empire|conflict/i],
  [
    'relationship',
    /关系|情感|感情|羁绊|宿敌|背叛|恋情|师徒|父子|母女|兄妹|CP|relation|romance|bond/i,
  ],
  ['character_arc', /角色弧|人物弧|成长|蜕变|心魔|黑化|救赎|人设|character|arc|growth/i],
  ['world_rule', /世界观|世界规则|规则|法则|设定|禁忌|world|rule|lore/i],
  ['mystery', /悬念|谜团|秘密|身世|身份|悬疑|真相|隐秘|myster|secret|identit/i],
  ['plot_hook', /伏笔|钩子|事件|倒计时|危机|复仇|恩怨|母题|镜像|契诃夫|foreshadow|hook|payoff/i],
];

/**
 * Normalize legacy English snake_case or Chinese free-text category labels into the
 * closed 10-key taxonomy, preserving the original non-canonical text in `customTag`.
 */
export function normalizePromiseCategory(
  raw?: string | null,
  existingCustomTag?: string | null,
): NormalizedPromiseCategory {
  const existingTag =
    typeof existingCustomTag === 'string' && existingCustomTag.trim()
      ? existingCustomTag.trim()
      : undefined;
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed) {
    return existingTag ? { category: 'other', customTag: existingTag } : { category: 'other' };
  }

  const normalizedKey = trimmed.toLowerCase().replace(/[\s-]+/g, '_');
  if (CANONICAL_CATEGORY_SET.has(normalizedKey)) {
    const category = normalizedKey as PromiseCategoryKey;
    return existingTag ? { category, customTag: existingTag } : { category };
  }

  const exactAlias = CATEGORY_EXACT_ALIASES[normalizedKey];
  if (exactAlias) {
    const customTag = existingTag ?? (normalizedKey === 'custom' ? undefined : trimmed);
    return customTag ? { category: exactAlias, customTag } : { category: exactAlias };
  }

  for (const [key, pattern] of CATEGORY_KEYWORD_RULES) {
    if (pattern.test(trimmed)) return { category: key, customTag: existingTag ?? trimmed };
  }

  return { category: 'other', customTag: existingTag ?? trimmed };
}

const LEGACY_META_OPEN_RE = /<!--\s*closure-foreshadow-meta/gi;
const LEGACY_META_COMMENT_RE = /<!--\s*closure-foreshadow-meta(?:\s*:\s*|\s+)([\s\S]*?)-->/gi;

interface ParsedLegacyCommentMeta {
  readonly hasMalformed: boolean;
  readonly ratingScope?: EffectivePromiseRatingScope;
  readonly lockedFields?: string[];
  readonly volumeId?: string;
}

function classifyExplicitScope(raw: unknown): 'absent' | EffectivePromiseRatingScope {
  if (raw === undefined || raw === null) return 'absent';
  if (typeof raw !== 'string') return 'adult_only';
  return raw.trim().toLowerCase() === 'general' ? 'general' : 'adult_only';
}

function parseLegacyForeshadowMetaComments(
  notes: string | null | undefined,
): ParsedLegacyCommentMeta {
  if (typeof notes !== 'string' || !notes.toLowerCase().includes('closure-foreshadow-meta')) {
    return { hasMalformed: false };
  }

  const openMatches = notes.match(LEGACY_META_OPEN_RE);
  const openCount = openMatches ? openMatches.length : 0;
  let validClosedCount = 0;
  let hasMalformed = false;
  let ratingScope: EffectivePromiseRatingScope | undefined;
  const lockedFields: string[] = [];
  let volumeId: string | undefined;

  const regex = new RegExp(LEGACY_META_COMMENT_RE.source, 'gi');
  let match: RegExpExecArray | null = regex.exec(notes);
  while (match !== null) {
    try {
      const parsed = JSON.parse((match[1] ?? '').trim()) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        hasMalformed = true;
      } else {
        validClosedCount += 1;
        const rec = parsed as Record<string, unknown>;
        if (rec.adultOnly === true || rec.adult_only === true) {
          ratingScope = 'adult_only';
        }
        for (const candidate of [rec.ratingScope, rec.rating_scope]) {
          const classified = classifyExplicitScope(candidate);
          if (classified === 'adult_only') ratingScope = 'adult_only';
          else if (classified === 'general' && ratingScope !== 'adult_only') {
            ratingScope = 'general';
          }
        }
        if (Array.isArray(rec.lockedFields)) {
          for (const item of rec.lockedFields) {
            if (typeof item === 'string' && item.trim()) lockedFields.push(item.trim());
          }
        }
        if (typeof rec.volumeId === 'string' && rec.volumeId.trim()) {
          volumeId = rec.volumeId.trim();
        }
      }
    } catch {
      hasMalformed = true;
    }
    match = regex.exec(notes);
  }

  // Any unclosed, truncated, or malformed meta comment fails closed to adult_only.
  if (openCount !== validClosedCount) hasMalformed = true;

  return {
    hasMalformed,
    ...(ratingScope ? { ratingScope } : {}),
    ...(lockedFields.length > 0 ? { lockedFields: Array.from(new Set(lockedFields)) } : {}),
    ...(volumeId ? { volumeId } : {}),
  };
}

/** Fail-closed detector for adult or malformed legacy `closure-foreshadow-meta` comments in text. */
export function hasAdultPromiseMetaInText(text: string | null | undefined): boolean {
  const legacy = parseLegacyForeshadowMetaComments(text);
  return legacy.ratingScope === 'adult_only' || legacy.hasMalformed;
}

/**
 * Fail-closed resolver for a promise's effective rating scope:
 * Checks both first-class (`ratingScope` / `rating_scope`) AND legacy `notes` HTML comments;
 * any adult signal or malformed/unclosed comment from any source fails closed to `'adult_only'`.
 */
export function resolveEffectivePromiseRatingScope(
  entry: PromiseMetaEntryInput | null | undefined,
): EffectivePromiseRatingScope {
  if (!entry) return 'general';
  if (
    classifyExplicitScope(entry.ratingScope) === 'adult_only' ||
    classifyExplicitScope(entry.rating_scope) === 'adult_only'
  ) {
    return 'adult_only';
  }
  return hasAdultPromiseMetaInText(entry.notes) ? 'adult_only' : 'general';
}

/** Resolve locked field names preferring first-class `lockedFields`, then legacy HTML comments. */
export function resolvePromiseLockedFields(
  entry: PromiseMetaEntryInput | null | undefined,
): string[] {
  if (!entry) return [];
  if (Array.isArray(entry.lockedFields)) {
    return Array.from(
      new Set(
        entry.lockedFields
          .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
          .map((item) => item.trim()),
      ),
    );
  }
  return parseLegacyForeshadowMetaComments(entry.notes).lockedFields ?? [];
}

/** Resolve volumeId preferring first-class `entry.volumeId` over legacy HTML comment metadata. */
export function resolvePromiseVolumeId(
  entry: PromiseMetaEntryInput | null | undefined,
): string | undefined {
  if (!entry) return undefined;
  if (typeof entry.volumeId === 'string' && entry.volumeId.trim()) return entry.volumeId.trim();
  return parseLegacyForeshadowMetaComments(entry.notes).volumeId;
}

const TRACK_ORDER: Readonly<Record<PromiseMilestoneTrack, number>> = {
  planned: 0,
  manuscript_claimed: 1,
  manuscript_verified: 2,
};

function mapLegacyBeatKind(kind: PromiseBeatKind | PromiseMilestoneBeat): PromiseMilestoneBeat {
  return kind === 'setback' ? 'twist' : kind;
}

/**
 * Merge first-class `entry.milestones` with legacy `occurrences`, `arrangements`, and `beats`
 * into a unified, deduplicated track-separated milestone list.
 */
export function resolvePromiseMilestones(
  registry:
    | Pick<PromiseRegistry, 'promises' | 'beats' | 'arrangements' | 'occurrences'>
    | null
    | undefined,
  promiseId: string,
): PromiseMilestone[] {
  if (!registry || !promiseId.trim()) return [];
  const targetId = promiseId.trim();
  const entry: PromiseEntry | undefined = registry.promises?.find((p) => p.id === targetId);

  const out: PromiseMilestone[] = [];
  const seenIds = new Set<string>();
  const seenComposite = new Set<string>();
  const supersededBeatIds = new Set<string>();

  const pushUnique = (ms: PromiseMilestone): void => {
    if (seenIds.has(ms.id)) return;
    const compKey = `${ms.track}|${ms.beat}|${ms.episodeId ?? ''}|${ms.sceneId ?? ''}`;
    if (seenComposite.has(compKey)) return;
    seenIds.add(ms.id);
    seenComposite.add(compKey);
    out.push(ms);
  };

  for (const ms of entry?.milestones ?? []) {
    if (ms && typeof ms.id === 'string' && ms.id.trim()) pushUnique({ ...ms });
  }

  for (const occ of registry.occurrences ?? []) {
    if (!occ || occ.promiseId !== targetId) continue;
    const verified =
      occ.semanticClaim?.conclusion === 'fulfills' &&
      Array.isArray(occ.semanticClaim.basisRefs) &&
      occ.semanticClaim.basisRefs.length > 0;
    const sourceRef =
      occ.groundingRef?.sourceRef?.sourceId ?? occ.semanticClaim?.basisRefs?.[0]?.sourceId;
    pushUnique({
      id: occ.id,
      track: verified ? 'manuscript_verified' : 'manuscript_claimed',
      beat: mapLegacyBeatKind(occ.kind),
      episodeId: occ.episodeId,
      ...(occ.sceneRef ? { sceneId: occ.sceneRef } : {}),
      ...(occ.note ? { summary: occ.note } : {}),
      ...(sourceRef ? { sourceRef } : {}),
      ...(occ.created_at ? { recordedAt: occ.created_at } : {}),
    });
  }

  for (const arr of registry.arrangements ?? []) {
    if (!arr || arr.promiseId !== targetId) continue;
    if (arr.legacyBeatId) supersededBeatIds.add(arr.legacyBeatId);
    pushUnique({
      id: arr.id,
      track: 'planned',
      beat: mapLegacyBeatKind(arr.kind),
      episodeId: arr.episodeId,
      ...(arr.sceneRef ? { sceneId: arr.sceneRef } : {}),
      ...(arr.note ? { summary: arr.note } : {}),
      ...(arr.created_at ? { recordedAt: arr.created_at } : {}),
    });
  }

  for (const beat of registry.beats ?? []) {
    if (!beat || beat.promiseId !== targetId || supersededBeatIds.has(beat.id)) continue;
    const hasTextGrounding = typeof beat.grounding === 'string' && beat.grounding.trim().length > 0;
    const track: PromiseMilestoneTrack = beat.groundingRef
      ? 'manuscript_verified'
      : hasTextGrounding
        ? 'manuscript_claimed'
        : 'planned';
    const summary = beat.note ?? (hasTextGrounding ? beat.grounding!.trim() : undefined);
    pushUnique({
      id: beat.id,
      track,
      beat: mapLegacyBeatKind(beat.kind),
      ...(beat.episodeId ? { episodeId: beat.episodeId } : {}),
      sceneId: beat.sceneRef,
      ...(summary ? { summary } : {}),
      ...(beat.groundingRef?.sourceRef?.sourceId
        ? { sourceRef: beat.groundingRef.sourceRef.sourceId }
        : {}),
      ...(beat.created_at ? { recordedAt: beat.created_at } : {}),
    });
  }

  return out.sort((a, b) => {
    const chA = a.chapterIndex ?? Number.MAX_SAFE_INTEGER;
    const chB = b.chapterIndex ?? Number.MAX_SAFE_INTEGER;
    return chA !== chB ? chA - chB : TRACK_ORDER[a.track] - TRACK_ORDER[b.track];
  });
}
