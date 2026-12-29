import { createHash } from 'node:crypto';
import type { ActorCognitionRecord, CausalRippleSeed } from '@closure/desktop-agent';
import {
  resolveEffectiveCharacterTier,
  worldSubjectSlug,
  type ActorAgendaClock,
  type AssetCard,
  type CausalRipple,
  type CausalRippleChannelKind,
  type CausalRippleConsequenceKind,
  type CharacterAssetCard,
  type SceneGraph,
  type WorldPatch,
  type WorldPatchInput,
  type WorldSlice,
} from '@closure/shared-contracts';
import { getCognitionAtTime, projectBeliefStatus } from '@closure/shared-contracts/agent-tools';
import type { AtlasWorkspace } from '@closure/shared-contracts/atlas';
import {
  isRestrictedJsonRecord,
  pruneRestrictedJsonValue,
} from '@closure/shell-core/core/restrictedBlockSanitizer';
import {
  ADULT_PRUNE_OPTS,
  buildAtlasLookup,
  createBlockedIdMatcher,
  hasAdultPath,
  hasAdultValue,
  isAdultText,
  isSceneBlocked,
  matchesAdultId,
  normLoc,
  type TrackScope,
} from './worldSimRippleDualTrack';

export interface PublishedWorldSliceWrite {
  slice: { id: string; episodeId?: string; storyTime: number; title?: string; summary?: string };
  patches: readonly WorldPatchInput[];
}
type SliceLike = Pick<WorldSlice, 'id' | 'storyTime'> & {
  episodeId?: string;
  title?: string;
  summary?: string;
  patches?: readonly WorldPatch[];
};
export interface ProjectWorldSimRippleInputsInput {
  assetCards: readonly AssetCard[];
  growthCurves?: unknown;
  sceneGraph?: SceneGraph;
  atlasWorkspace?: AtlasWorkspace | null;
  actorClocks: readonly ActorAgendaClock[];
  eligibleSlices: readonly SliceLike[];
  worldPatches: readonly WorldPatch[];
  existingRipples: readonly CausalRipple[];
  recentPublishedWrites?: readonly PublishedWorldSliceWrite[];
  asOfEpisodeId?: string;
  asOfStoryTime?: number;
  isEpisodeWithinHorizon: (episodeId: string | undefined) => boolean;
  resolveSliceEpisodeId: (slice: { id: string; episodeId?: string }) => string | undefined;
  allowAdult: boolean;
  adultScope?: TrackScope;
}
export interface ProjectWorldSimRippleInputsResult {
  actorLocationNodeIds: Record<string, string>;
  presentSceneIdsByActor?: Record<string, string[]>;
  cognitionByActor?: Record<string, ActorCognitionRecord[]>;
  triggerEvents?: CausalRippleSeed[];
  worldPatches: WorldPatch[];
}

const MAX_SEEDS = 6;
const MAX_LEN = 160;
const LOC_PATH_RE = /^\/?(?:location|position|current_?location|location_?id|atlas_node_id)$/i;
const PHYS_IMPACT_RE =
  /(?:^|\/)(?:location|position|status|vital|is_alive|alive|hp|injury|wound|captured|imprisoned|artifact|weapon|item|inventory|ownership|control|territory|condition|destroyed|sealed)(?:$|\/)/i;
const LOC_KEYS = 'objectId,atlasNodeId,locationId,location_id,id,name,title,location'.split(',');
const BELIEF: Record<string, ActorCognitionRecord['status']> = {
  believes_false: 'false_belief',
  suspects: 'suspecting',
  believes_true: 'true',
};
const EMPTY: ReadonlySet<string> = new Set();

function resolveLoc(value: unknown, map: ReadonlyMap<string, string>): string | undefined {
  if (!map.size || value == null) return undefined;
  const get = (s: unknown) =>
    typeof s === 'string' && s.trim() ? (map.get(s.trim()) ?? map.get(normLoc(s))) : undefined;
  if (typeof value === 'string') return get(value);
  if (typeof value === 'object' && !Array.isArray(value))
    return LOC_KEYS.map((k) => get((value as Record<string, unknown>)[k])).find(Boolean);
  return undefined;
}

function buildActorResolver(
  cards: readonly AssetCard[],
  growth: unknown,
  clocks: readonly ActorAgendaClock[],
) {
  const exact = new Map<string, string>();
  const slugMap = new Map<string, string | null>();
  const nameToId = new Map<string, string>();
  const nameById = new Map<string, string>();
  const chess = new Set<string>();
  const all = new Set<string>();
  const add = (id: string, name?: string, isChess?: boolean) => {
    const c = id.trim();
    if (!c) return;
    if (!all.has(c)) {
      const slug = worldSubjectSlug(c);
      slugMap.set(slug, slugMap.has(slug) ? null : c);
      all.add(c);
    }
    if (isChess) chess.add(c);
    exact.set(c, c).set(`character:${c}`, c);
    const nm = name?.trim();
    if (nm) {
      nameById.set(c, nm);
      if (!nameToId.has(nm)) nameToId.set(nm, c);
    }
  };
  for (const card of cards) {
    if (card.type !== 'character') continue;
    const t = resolveEffectiveCharacterTier(card as CharacterAssetCard, growth);
    add(card.id, card.name, t === 'S' || t === 'A');
  }
  for (const clk of clocks) add(clk.actorId, clk.actorName, true);
  const allIds = [...all].sort();
  return {
    resolveActorId: (raw?: string) => {
      const t = raw?.trim();
      return t ? (exact.get(t) ?? slugMap.get(worldSubjectSlug(t)) ?? nameToId.get(t)) : undefined;
    },
    nameById,
    chessIds: chess.size ? [...chess].sort() : allIds,
    allIds,
  };
}

function classifyRipple(
  axis: WorldPatch['axis'],
  text: string,
): readonly [CausalRippleChannelKind, CausalRippleConsequenceKind] {
  if (/粮|价|商|税|资|财|矿|银|supply|grain|price|trade|economy|market/i.test(text))
    return ['merchant_rumor', 'price_spike'];
  if (/兵|援|军|围|战|调|驻|siege|reinforce|army|war|march|troop/i.test(text))
    return ['express_courier', 'delayed_reinforcement'];
  if (/亡|崩|废|位|主|倒台|灭|毁|vacuum|collapse|fall|death|dead|coup|destroy/i.test(text))
    return ['express_courier', 'power_vacuum'];
  return /谣|密|丑闻|曝光|泄露|rumor|secret|leak|scandal|whisper/i.test(text) ||
    axis === 'relational'
    ? ['merchant_rumor', 'rumor_distortion']
    : [axis === 'factional' ? 'express_courier' : 'merchant_rumor', 'lagged_antagonist_reaction'];
}

const rippleHashId = (k: string) =>
  `rip_evt_${createHash('sha1').update(k, 'utf8').digest('hex').slice(0, 12)}`;

/** Pure projection of WorldSim v2 ripple, location, presence, and cognition inputs from horizon state. */
export function projectWorldSimRippleInputs(
  input: ProjectWorldSimRippleInputsInput,
): ProjectWorldSimRippleInputsResult {
  const aEps = input.allowAdult ? EMPTY : (input.adultScope?.adultEpisodeIds ?? EMPTY);
  const baseBlocked = createBlockedIdMatcher(
    input.allowAdult ? undefined : input.adultScope?.adultActorIds,
  );
  const { atlasMap, blockedAtlasIds } = buildAtlasLookup(
    input.atlasWorkspace,
    input.assetCards,
    input.allowAdult,
    baseBlocked,
  );
  const blockedIds = createBlockedIdMatcher(
    input.allowAdult
      ? undefined
      : [...(input.adultScope?.adultActorIds ?? EMPTY), ...blockedAtlasIds],
  );
  const prune = <T>(v: T): T =>
    input.allowAdult ? v : pruneRestrictedJsonValue(v, ADULT_PRUNE_OPTS);

  const sliceEpById = new Map<string, string | undefined>();
  const blockedSlices = new Set<string>();
  const blockedScenes = new Set<string>();
  const safeSlices: SliceLike[] = [];
  for (const s of input.eligibleSlices) {
    const ep = input.resolveSliceEpisodeId(s);
    sliceEpById.set(s.id, ep);
    if (
      !input.allowAdult &&
      ((ep && aEps.has(ep)) ||
        isRestrictedJsonRecord(s as unknown as Record<string, unknown>, ADULT_PRUNE_OPTS) ||
        isAdultText(s.title) ||
        isAdultText(s.summary))
    ) {
      blockedSlices.add(s.id);
    } else {
      safeSlices.push(prune(s));
    }
  }

  const eligibleScenes: SceneGraph['nodes'][number][] = [];
  for (const n of input.sceneGraph?.nodes ?? []) {
    if (!n) continue;
    if (isSceneBlocked(n, input.allowAdult, blockedIds, aEps)) {
      blockedScenes.add(n.id);
      if (!input.allowAdult) blockedIds.add(n.id);
    } else if (!n.episodeId || input.isEpisodeWithinHorizon(n.episodeId)) {
      eligibleScenes.push(prune(n));
    }
  }
  eligibleScenes.sort((a, b) => (a.storyTime ?? 0) - (b.storyTime ?? 0));

  const isSafePatch = (
    p: Pick<WorldPatch, 'subjectId' | 'path' | 'summary' | 'value'> & {
      sliceId?: string;
      evidenceSceneId?: string;
    },
    ep?: string,
  ) =>
    input.allowAdult ||
    (!isRestrictedJsonRecord(p as unknown as Record<string, unknown>, ADULT_PRUNE_OPTS) &&
      !(p.sliceId && blockedSlices.has(p.sliceId)) &&
      !(ep && aEps.has(ep)) &&
      !(p.evidenceSceneId && blockedScenes.has(p.evidenceSceneId.trim())) &&
      !matchesAdultId(p.subjectId, blockedIds) &&
      !hasAdultPath(p.path, blockedIds) &&
      !isAdultText(p.summary) &&
      !hasAdultValue(p.value, blockedIds));

  const filteredPatches = input.worldPatches
    .filter((p) => isSafePatch(p, sliceEpById.get(p.sliceId)))
    .map(prune);
  const { resolveActorId, nameById, chessIds, allIds } = buildActorResolver(
    input.assetCards,
    input.growthCurves,
    input.actorClocks,
  );

  const actorLocationNodeIds: Record<string, string> = {};
  const sceneLocById = new Map<string, string>();
  const presentSets = new Map<string, Set<string>>();
  const addScene = (aid: string, sid: string) => {
    const clean = sid.trim();
    if (!clean || blockedScenes.has(clean)) return;
    let set = presentSets.get(aid);
    if (!set) presentSets.set(aid, (set = new Set()));
    set.add(clean);
  };
  for (const sc of eligibleScenes) {
    const loc = [...(sc.locationIds ?? []), ...(sc.location_refs ?? [])]
      .map((r) => resolveLoc(r, atlasMap))
      .find(Boolean);
    if (loc) sceneLocById.set(sc.id, loc);
    for (const ref of sc.assetRefs ?? []) {
      const aid = resolveActorId(ref);
      if (aid) {
        addScene(aid, sc.id);
        if (loc) actorLocationNodeIds[aid] = loc;
      }
    }
  }

  const safeWrites = (input.recentPublishedWrites ?? []).filter((w) => {
    const ep = input.resolveSliceEpisodeId(w.slice);
    return (
      (!ep || input.isEpisodeWithinHorizon(ep)) &&
      (input.allowAdult ||
        (!(ep && aEps.has(ep)) &&
          !isRestrictedJsonRecord(
            w.slice as unknown as Record<string, unknown>,
            ADULT_PRUNE_OPTS,
          ) &&
          !isAdultText(w.slice.title) &&
          !isAdultText(w.slice.summary)))
    );
  });
  type CandPatch = WorldPatchInput & { evidenceSceneId?: string };
  const timed: Array<CandPatch & { storyTime: number }> = [...filteredPatches];
  for (const w of safeWrites) {
    const ep = input.resolveSliceEpisodeId(w.slice);
    for (const p of w.patches)
      if (isSafePatch(p, ep)) timed.push({ ...prune(p), storyTime: w.slice.storyTime });
  }
  for (const p of timed.sort((a, b) => a.storyTime - b.storyTime)) {
    const aid = resolveActorId(p.subjectId);
    if (!aid) continue;
    if (p.evidenceSceneId?.trim()) addScene(aid, p.evidenceSceneId);
    if (p.axis !== 'physical' || p.op === 'remove') continue;
    const np = p.path.trim().toLowerCase();
    if (/^\/?presence_scene$/.test(np) && typeof p.value === 'string' && p.value.trim())
      addScene(aid, p.value);
    else if (LOC_PATH_RE.test(np)) {
      const loc = resolveLoc(p.value, atlasMap);
      if (loc) actorLocationNodeIds[aid] = loc;
    }
  }
  for (const clk of atlasMap.size ? input.actorClocks : []) {
    if (actorLocationNodeIds[clk.actorId]) continue;
    const st = clk.steps.find((s) => s.status === 'in_progress' || s.status === 'pending');
    const loc = resolveLoc(st?.triggerCondition?.requiredLocationId, atlasMap);
    if (loc) actorLocationNodeIds[clk.actorId] = loc;
  }

  const presentSceneIdsByActor: Record<string, string[]> = {};
  for (const [aid, set] of presentSets) presentSceneIdsByActor[aid] = [...set].sort();

  const cogPatches = filteredPatches.flatMap((p) => {
    const aid = p.axis === 'cognitive' ? resolveActorId(p.subjectId) : undefined;
    return aid ? [aid === p.subjectId ? p : { ...p, subjectId: aid }] : [];
  });
  const cognitionByActor: Record<string, ActorCognitionRecord[]> = {};
  for (const aid of cogPatches.length ? allIds : []) {
    const { facts } = projectBeliefStatus(
      getCognitionAtTime(cogPatches, aid, input.asOfStoryTime),
      aid,
    );
    if (facts.length) {
      cognitionByActor[aid] = facts.map((f) => {
        const bare = f.path.split('/').pop() ?? f.path;
        return {
          factId: bare,
          path: f.path,
          status: BELIEF[f.status] ?? 'unaware',
          perceivedValue: f.value,
          perceivedSummary: typeof f.value === 'string' && f.value.trim() ? f.value.trim() : bare,
          source: 'cognition_graph',
        };
      });
    }
  }

  const triggerEvents: CausalRippleSeed[] = [];
  const emitted = new Set<string>();
  for (const r of input.existingRipples) {
    emitted.add(r.rippleId);
    const base = /^(rip_evt_[0-9a-f]{12})_\d+$/.exec(r.rippleId)?.[1];
    if (base) emitted.add(base);
  }
  const pushSeed = (
    key: string,
    raw: string,
    axis: WorldPatch['axis'],
    targets: readonly string[],
    meta?: { origin?: string; prio?: number; hint?: string },
  ) => {
    const rippleId = rippleHashId(key);
    const originEventSummary = raw.trim().slice(0, MAX_LEN);
    if (
      triggerEvents.length >= MAX_SEEDS ||
      emitted.has(rippleId) ||
      !originEventSummary ||
      (!input.allowAdult &&
        (isAdultText(originEventSummary) || hasAdultPath(originEventSummary, blockedIds)))
    )
      return;
    const [channelKind, expectedConsequenceKind] = classifyRipple(
      axis,
      `${meta?.hint ?? ''} ${originEventSummary}`,
    );
    emitted.add(rippleId);
    triggerEvents.push({
      rippleId,
      ...(meta?.origin ? { originNodeId: meta.origin } : {}),
      originEventSummary,
      magnitude: (meta?.prio ?? 1) >= 3 ? 'faction_wide' : 'regional',
      channelKind,
      ...(targets.length ? { targetActorIds: targets } : {}),
      expectedConsequenceKind,
      fallbackDistanceTier: 'adjacent_region',
    });
  };

  const candById = new Map<
    string,
    { id: string; ep?: string; t: number; txt: string; patches: readonly CandPatch[] }
  >();
  const addCand = (
    id: string,
    ep: string | undefined,
    t: number,
    txt: string,
    patches: readonly CandPatch[],
  ) => {
    const prev = candById.get(id);
    if (prev) prev.txt ||= txt;
    else candById.set(id, { id, ep, t, txt, patches });
  };
  for (const w of safeWrites) {
    const txt = (prune(w.slice.summary ?? '') || prune(w.slice.title ?? '')).trim();
    addCand(w.slice.id, input.resolveSliceEpisodeId(w.slice), w.slice.storyTime, txt, w.patches);
  }
  const sortedSafe = [...safeSlices].sort((a, b) => a.storyTime - b.storyTime);
  const targetEp = input.asOfEpisodeId?.trim();
  const matched = targetEp
    ? sortedSafe.filter((s) => input.resolveSliceEpisodeId(s) === targetEp)
    : [];
  for (const s of matched.length ? matched : sortedSafe.slice(-2)) {
    const txt = (s.summary?.trim() || s.title?.trim() || '').trim();
    addCand(s.id, input.resolveSliceEpisodeId(s), s.storyTime, txt, s.patches ?? []);
  }

  const prioOf = (p: CandPatch) =>
    p.axis === 'factional'
      ? 3
      : p.axis === 'relational'
        ? 2
        : p.axis === 'physical' && (PHYS_IMPACT_RE.test(p.path) || Boolean(p.summary?.trim()))
          ? 1
          : 0;
  for (const cand of [...candById.values()].sort((a, b) => b.t - a.t)) {
    if (triggerEvents.length >= MAX_SEEDS) break;
    const epKey = cand.ep || cand.id;
    const scored = cand.patches
      .filter((p) => isSafePatch(p, cand.ep))
      .map((p) => ({ p: prune(p) }))
      .map(({ p }) => ({ prio: prioOf(p), p }))
      .filter((x) => x.prio > 0)
      .sort((a, b) => b.prio - a.prio);
    for (const { prio, p } of scored) {
      if (triggerEvents.length >= MAX_SEEDS) break;
      const aid = resolveActorId(p.subjectId);
      const val =
        typeof p.value === 'string'
          ? p.value.trim()
          : p.value != null
            ? JSON.stringify(p.value)
            : '';
      const raw =
        p.summary?.trim() ||
        `${(aid ? nameById.get(aid) : undefined) ?? p.subjectId} ${p.path}${val ? `: ${val}` : ''}`;
      const origin =
        (LOC_PATH_RE.test(p.path.trim()) ? resolveLoc(p.value, atlasMap) : undefined) ??
        (aid ? actorLocationNodeIds[aid] : undefined) ??
        resolveLoc(p.subjectId, atlasMap) ??
        (p.evidenceSceneId ? sceneLocById.get(p.evidenceSceneId) : undefined);
      const others = aid ? chessIds.filter((id) => id !== aid) : chessIds;
      const key = `${epKey}|${p.subjectId}|${p.axis}|${p.path}`;
      pushSeed(key, raw, p.axis, others.length ? others : chessIds, { origin, prio, hint: p.path });
    }
    if (!scored.length && cand.txt)
      pushSeed(`${epKey}|slice|${cand.id}`, cand.txt, 'factional', chessIds);
  }

  return {
    actorLocationNodeIds,
    worldPatches: filteredPatches,
    ...(Object.keys(presentSceneIdsByActor).length ? { presentSceneIdsByActor } : {}),
    ...(Object.keys(cognitionByActor).length ? { cognitionByActor } : {}),
    ...(triggerEvents.length ? { triggerEvents } : {}),
  };
}
