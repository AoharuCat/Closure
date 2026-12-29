import {
  detectConservativeRatingScope,
  worldSubjectSlug,
  type AssetCard,
  type SceneGraph,
} from '@closure/shared-contracts';
import { extractAtlasBindingTargetId, type AtlasWorkspace } from '@closure/shared-contracts/atlas';
import {
  hasAdultRestrictedTextContent,
  isRestrictedJsonRecord,
} from '@closure/shell-core/core/restrictedBlockSanitizer';

export const ADULT_PRUNE_OPTS = { stripAuthorOnly: false, stripAdultOnly: true } as const;
export type TrackScope = {
  readonly adultActorIds: ReadonlySet<string>;
  readonly adultEpisodeIds: ReadonlySet<string>;
};
export interface BlockedIdMatcher {
  readonly exactLower: ReadonlySet<string>;
  readonly slugs: ReadonlySet<string>;
  readonly isEmpty: boolean;
  add: (raw: string | undefined) => void;
}

const SCHEME_RE = /^[a-z][a-z0-9+.-]*:\/\//i;
const SPLIT_RE = /[/\\.\s,[\]()'"{};=?&#|]+/;

function extractIdCandidates(raw: string): string[] {
  const t = raw.trim();
  if (!t) return [];
  const noScheme = t.replace(SCHEME_RE, '').trim();
  const out = new Set<string>([t, noScheme]);
  for (const item of [t, noScheme]) {
    const colon = item.lastIndexOf(':');
    if (colon > 0 && colon + 1 < item.length) out.add(item.slice(colon + 1).trim());
    const target = extractAtlasBindingTargetId(item, 'location');
    if (target?.trim()) out.add(target.trim());
  }
  return [...out].filter(Boolean);
}

export function createBlockedIdMatcher(ids?: Iterable<string>): BlockedIdMatcher {
  const exactLower = new Set<string>();
  const slugs = new Set<string>();
  const add = (raw: string | undefined) => {
    if (!raw) return;
    for (const c of extractIdCandidates(raw)) {
      exactLower.add(c.toLowerCase());
      const slug = worldSubjectSlug(c);
      if (slug && slug !== 'unnamed') slugs.add(slug);
    }
  };
  if (ids) for (const id of ids) add(id);
  return {
    exactLower,
    slugs,
    get isEmpty() {
      return exactLower.size === 0 && slugs.size === 0;
    },
    add,
  };
}

export function normLoc(raw: string): string {
  const t = raw.trim();
  return t.startsWith('subject://')
    ? t.slice(10).trim()
    : (extractAtlasBindingTargetId(t, 'location') ?? t);
}

export const isAdultText = (v: unknown): boolean =>
  typeof v === 'string' &&
  Boolean(v.trim()) &&
  (hasAdultRestrictedTextContent(v) || detectConservativeRatingScope({ text: v }) === 'adult_only');

export function matchesAdultId(raw: string | undefined, matcher: BlockedIdMatcher): boolean {
  if (!raw || matcher.isEmpty) return false;
  for (const c of extractIdCandidates(raw)) {
    if (matcher.exactLower.has(c.toLowerCase())) return true;
    const slug = worldSubjectSlug(c);
    if (slug && slug !== 'unnamed' && matcher.slugs.has(slug)) return true;
  }
  return false;
}

export function hasAdultPath(p: string | undefined, matcher: BlockedIdMatcher): boolean {
  if (!p?.trim()) return false;
  if (isAdultText(p)) return true;
  if (matcher.isEmpty) return false;
  return (
    matchesAdultId(p, matcher) ||
    p.split(SPLIT_RE).some((seg) => Boolean(seg) && matchesAdultId(seg, matcher))
  );
}

export function hasAdultValue(value: unknown, matcher: BlockedIdMatcher, depth = 0): boolean {
  if (value == null) return false;
  if (typeof value === 'string') {
    const s = value.trim();
    if (!s) return false;
    if (isAdultText(s)) return true;
    if (matcher.isEmpty) return false;
    if (matchesAdultId(s, matcher) || hasAdultPath(s, matcher)) return true;
    const low = s.toLowerCase();
    for (const id of matcher.exactLower) {
      if (low === id || low.includes(`/${id}`) || low.includes(`:${id}`) || low.includes(`"${id}"`))
        return true;
    }
    return false;
  }
  if (depth >= 8) {
    try {
      return hasAdultValue(JSON.stringify(value), matcher, depth + 1);
    } catch {
      return true;
    }
  }
  if (Array.isArray(value)) return value.some((item) => hasAdultValue(item, matcher, depth + 1));
  if (typeof value === 'object') {
    const rec = value as Record<string, unknown>;
    if (isRestrictedJsonRecord(rec, ADULT_PRUNE_OPTS)) return true;
    for (const [k, v] of Object.entries(rec)) {
      if (hasAdultPath(k, matcher) || hasAdultValue(v, matcher, depth + 1)) return true;
    }
  }
  return false;
}

export function isSceneBlocked(
  node: SceneGraph['nodes'][number],
  allowAdult: boolean,
  blockedIds: BlockedIdMatcher,
  adultEpisodeIds: ReadonlySet<string>,
): boolean {
  if (allowAdult) return false;
  const r = node as Record<string, unknown>;
  if (
    isRestrictedJsonRecord(r, ADULT_PRUNE_OPTS) ||
    (Array.isArray(node.lineTags) &&
      isRestrictedJsonRecord({ tags: node.lineTags }, ADULT_PRUNE_OPTS))
  )
    return true;
  const epHit = (id: unknown) => typeof id === 'string' && adultEpisodeIds.has(id.trim());
  const epIds = [
    node.episodeId,
    r.chapterId,
    ...(node.placement?.status === 'scheduled' ? node.placement.episodeIds : []),
    ...(node.presentationSpans?.map((sp) => sp.episodeId) ?? []),
  ];
  const refs = [
    ...(node.assetRefs ?? []),
    ...(node.locationIds ?? []),
    ...(node.location_refs ?? []),
  ];
  return (
    epIds.some(epHit) ||
    refs.some((ref) => matchesAdultId(ref, blockedIds)) ||
    [node.title, node.summary, r.goal, r.conflict].some(isAdultText)
  );
}

export function buildAtlasLookup(
  atlas: AtlasWorkspace | null | undefined,
  cards: readonly AssetCard[],
  allowAdult: boolean,
  baseMatcher: BlockedIdMatcher,
): { atlasMap: Map<string, string>; blockedAtlasIds: Set<string> } {
  const atlasMap = new Map<string, string>();
  const blockedAtlasIds = new Set<string>();
  if (!atlas?.objects) return { atlasMap, blockedAtlasIds };
  const ok = (a: string) => a === 'adopted' || a === 'story_change';
  const put = (k: string | undefined, v: string) => k?.trim() && atlasMap.set(k.trim(), v);
  const bad = (id?: string) => !allowAdult && matchesAdultId(id, baseMatcher);
  const bindings = Object.values(atlas.bindings ?? {});
  for (const b of allowAdult ? [] : bindings) {
    if (
      isRestrictedJsonRecord(b as unknown as Record<string, unknown>, ADULT_PRUNE_OPTS) ||
      [b.objectId, b.target?.id, extractAtlasBindingTargetId(b, 'location')].some(bad)
    )
      blockedAtlasIds.add(b.objectId);
  }
  for (const o of Object.values(atlas.objects)) {
    const bare = o.locationId ? extractAtlasBindingTargetId(o.locationId, 'location') : undefined;
    const rec = o as unknown as Record<string, unknown>;
    if (
      !allowAdult &&
      (blockedAtlasIds.has(o.objectId) ||
        isRestrictedJsonRecord(rec, ADULT_PRUNE_OPTS) ||
        [o.objectId, o.locationId, bare].some(bad) ||
        isAdultText(o.title) ||
        hasAdultValue(rec.description, baseMatcher) ||
        hasAdultValue(rec.notes, baseMatcher))
    ) {
      blockedAtlasIds.add(o.objectId);
      continue;
    }
    if (ok(o.adoption))
      for (const k of [o.objectId, o.locationId, bare, o.title]) put(k, o.objectId);
  }
  for (const b of bindings) {
    if (b.targetKind !== 'location' || blockedAtlasIds.has(b.objectId)) continue;
    const o = atlas.objects[b.objectId];
    if (o && ok(o.adoption))
      for (const k of [extractAtlasBindingTargetId(b, 'location'), b.target?.id])
        put(k, b.objectId);
  }
  for (const c of cards) {
    if (c.type !== 'location') continue;
    const rec = c as unknown as Record<string, unknown>;
    if (
      !allowAdult &&
      (bad(c.id) || isRestrictedJsonRecord(rec, ADULT_PRUNE_OPTS) || isAdultText(c.name))
    )
      continue;
    const hit =
      atlasMap.get(c.id) ??
      atlasMap.get(normLoc(c.id)) ??
      (c.name ? atlasMap.get(c.name.trim()) : undefined);
    if (hit && !blockedAtlasIds.has(hit)) for (const k of [c.id, c.name]) put(k, hit);
  }
  return { atlasMap, blockedAtlasIds };
}
