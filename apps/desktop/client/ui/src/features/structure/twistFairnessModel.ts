import {
  collectAllStoryUnits,
  episodeOutlineSchema,
  outlineV2Schema,
  promiseEntrySchema,
  promiseRegistrySchema,
  type CharacterMasqueradeItem,
  type EpisodeOutline,
  type PromiseArrangement,
  type PromiseBeat,
  type PromiseEntry,
  type PromiseRegistry,
  type ResolvedStoryUnit,
  type SceneGraph,
  type SceneGraphIssue,
  type SceneNode,
} from '@closure/shared-contracts';
import { normalizePromiseRegistry } from './foreshadowRadarModel';
import { PENDING_CHAPTER_SENTINEL, resolveSceneChapterRange } from './workbenchLayout';

export const DEFAULT_MIN_TWIST_FORESHADOWS = 2;

export type DisguiserCharacterInfo = {
  id: string;
  name: string;
  functionalRole?: string;
  masquerades: CharacterMasqueradeItem[];
  boundToTwist: boolean;
};

export type PriorForeshadowHit = {
  id: string;
  title: string;
  chapterIndex?: number;
  kind: 'promise' | 'suspense_edge';
};

export type PriorPlantWindow = {
  id: string;
  chapterIndex: number;
  episodeId: string;
  episodeTitle: string;
  phaseId?: string;
  unitId?: string;
  sceneId?: string;
  sceneTitle?: string;
  reasonTag: 'same_disguiser' | 'same_line' | 'same_unit_setup' | 'earlier_chapter';
  score: number;
};

export type TwistFairnessAudit = {
  isTwist: boolean;
  twistLabel: string;
  twistType?: string;
  twistChapterIndex?: number;
  twistNodeId?: string;
  twistEpisodeId?: string;
  disguisers: DisguiserCharacterInfo[];
  unboundDisguisers: DisguiserCharacterInfo[];
  priorHits: PriorForeshadowHit[];
  priorCount: number;
  minRequired: number;
  isFair: boolean;
  priorWindows: PriorPlantWindow[];
};

type CharacterCardLike = {
  id: string;
  type: string;
  name: string;
  basics?: { functionalRole?: string } | null;
  masqueradeIdentities?: CharacterMasqueradeItem[];
};

function extractCharacterCards(rawAssetCards: unknown): CharacterCardLike[] {
  if (!Array.isArray(rawAssetCards)) return [];
  const out: CharacterCardLike[] = [];
  for (const item of rawAssetCards) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    if (rec.type === 'character' && typeof rec.id === 'string' && typeof rec.name === 'string') {
      out.push(rec as unknown as CharacterCardLike);
    }
  }
  return out;
}

function isDisguiserCard(card: CharacterCardLike): boolean {
  const role = card.basics?.functionalRole ?? '';
  const hasMasquerade =
    Array.isArray(card.masqueradeIdentities) && card.masqueradeIdentities.length > 0;
  return role.includes('伪装人物') || hasMasquerade;
}

function safeParseEpisodes(raw: unknown): EpisodeOutline[] {
  if (!Array.isArray(raw)) return [];
  const out: EpisodeOutline[] = [];
  for (const item of raw) {
    const parsed = episodeOutlineSchema.safeParse(item);
    if (parsed.success) out.push(parsed.data);
  }
  return out;
}

function resolveChapterOfNode(
  node: SceneNode,
  episodeById: Map<string, EpisodeOutline>,
  episodeByIndex: Map<number, EpisodeOutline>,
): number | undefined {
  const range = resolveSceneChapterRange(node, episodeById, episodeByIndex);
  if (range && range.colStart >= 0 && range.colStart !== PENDING_CHAPTER_SENTINEL) {
    return range.colStart;
  }
  const ch = node.presentationOrder?.chapter;
  return typeof ch === 'number' && ch >= 0 && ch !== PENDING_CHAPTER_SENTINEL ? ch : undefined;
}

export type TwistPromiseLike = {
  readonly id: string;
  readonly title: string;
  readonly summary?: string;
  readonly tags?: readonly string[];
  readonly related_asset_ids?: readonly string[];
  readonly deadlineEpisodeId?: string;
};

/**
 * Evaluate the `🎭 反转公平性三件套` for a specific SceneNode (or Episode/Promise):
 *  1. Associated disguiser characters (`⑥伪装人物` / `masqueradeIdentities`)
 *  2. Prior foreshadow count strictly before the twist (`已埋 X / 需 ≥ 2 处`)
 *  3. Ranked optimal prior planting windows for 1-click forward planting
 */
export function auditTwistFairness(input: {
  sceneNode?: SceneNode | null;
  episode?: EpisodeOutline | null;
  promise?: PromiseEntry | TwistPromiseLike | null;
  sceneGraph?: SceneGraph;
  rawEpisodes?: unknown;
  rawOutline?: unknown;
  rawAssetCards?: unknown;
  rawPromiseRegistry?: unknown;
  minRequired?: number;
}): TwistFairnessAudit {
  const minRequired = input.minRequired ?? DEFAULT_MIN_TWIST_FORESHADOWS;
  const episodes = safeParseEpisodes(input.rawEpisodes);
  const episodeById = new Map(episodes.map((e) => [e.id, e] as const));
  const episodeByIndex = new Map(episodes.map((e) => [e.index, e] as const));

  const parsedOutline = outlineV2Schema.safeParse(input.rawOutline);
  const units: ResolvedStoryUnit[] = parsedOutline.success
    ? collectAllStoryUnits(parsedOutline.data)
    : [];
  const unitById = new Map(units.map((u) => [u.id, u] as const));

  const graph = input.sceneGraph;
  const registry = normalizePromiseRegistry(input.rawPromiseRegistry);
  const characterCards = extractCharacterCards(input.rawAssetCards);

  // Resolve target node + episode
  let node = input.sceneNode ?? null;
  let ep = input.episode ?? null;
  if (!ep && node?.episodeId) {
    ep = episodeById.get(node.episodeId) ?? null;
  }
  if (!ep && node) {
    const ch = resolveChapterOfNode(node, episodeById, episodeByIndex);
    if (ch !== undefined) ep = episodeByIndex.get(ch) ?? null;
  }

  // If called from PromiseDetailPane, locate the twist payoff/target scene or episode
  if (!node && !ep && input.promise) {
    const pid = input.promise.id;
    const arrs = (registry.arrangements ?? []).filter((a) => a.promiseId === pid);
    const occs = (registry.occurrences ?? []).filter((o) => o.promiseId === pid);
    const beats = (registry.beats ?? []).filter((b) => b.promiseId === pid);

    const candidateEpIds = [
      ...arrs.filter((a) => a.kind === 'payoff').map((a) => a.episodeId),
      ...occs.filter((o) => o.kind === 'payoff').map((o) => o.episodeId),
      ...beats
        .filter((b) => b.kind === 'payoff')
        .map((b) => b.episodeId)
        .filter((x): x is string => Boolean(x)),
      ...arrs.map((a) => a.episodeId),
      ...occs.map((o) => o.episodeId),
      ...(input.promise.deadlineEpisodeId ? [input.promise.deadlineEpisodeId] : []),
    ];
    const candidateSceneIds = [
      ...arrs.map((a) => a.sceneRef).filter((x): x is string => Boolean(x)),
      ...occs.map((o) => o.sceneRef).filter((x): x is string => Boolean(x)),
      ...beats.map((b) => b.sceneRef),
    ];

    for (const sid of candidateSceneIds) {
      const foundNode = graph?.nodes.find((n) => n.id === sid);
      if (foundNode) {
        const foundEp = foundNode.episodeId ? episodeById.get(foundNode.episodeId) : undefined;
        if (foundNode.outcomeType === '反转' || Boolean(foundEp?.conflict_chain?.twist_type)) {
          node = foundNode;
          ep = foundEp ?? null;
          break;
        }
      }
    }
    if (!ep) {
      for (const eid of candidateEpIds) {
        const foundEp = episodeById.get(eid);
        if (foundEp?.conflict_chain?.twist_type) {
          ep = foundEp;
          break;
        }
      }
    }
    // Also check tag `twist-target:<nodeId|episodeId>`
    if (!node && !ep && Array.isArray(input.promise.tags)) {
      const targetTag = input.promise.tags.find((tg) => tg.startsWith('twist-target:'));
      if (targetTag) {
        const ref = targetTag.slice('twist-target:'.length);
        node = graph?.nodes.find((n) => n.id === ref) ?? null;
        ep =
          (node?.episodeId ? episodeById.get(node.episodeId) : undefined) ??
          episodeById.get(ref) ??
          null;
      }
    }
  }

  const twistType = ep?.conflict_chain?.twist_type?.trim() || undefined;
  const isTwistNodeOutcome = node?.outcomeType === '反转';
  const promiseTaggedTwist = Boolean(
    input.promise?.tags?.some(
      (tg) => tg === 'twist-fairness' || tg.startsWith('twist-target:') || tg.includes('反转'),
    ),
  );
  const isTwist = Boolean(twistType || isTwistNodeOutcome || promiseTaggedTwist);

  if (!isTwist) {
    return {
      isTwist: false,
      twistLabel: '',
      disguisers: [],
      unboundDisguisers: [],
      priorHits: [],
      priorCount: 0,
      minRequired,
      isFair: true,
      priorWindows: [],
    };
  }

  const twistChapterIndex =
    ep?.index ?? (node ? resolveChapterOfNode(node, episodeById, episodeByIndex) : undefined);
  const twistLabel = node?.title ?? ep?.title ?? input.promise?.title ?? '反转节点';
  const unit = ep?.unit_ref ? unitById.get(ep.unit_ref) : undefined;

  // 1. Disguiser character resolution (`⑥伪装人物` / `masqueradeIdentities`)
  const boundAssetIds = new Set<string>([
    ...(node?.assetRefs ?? []),
    ...(ep?.character_progressions?.map((cp) => cp.characterId) ?? []),
    ...(input.promise?.related_asset_ids ?? []),
  ]);
  if (unit?.functional_cast) {
    for (const member of unit.functional_cast) {
      if (typeof member === 'string') boundAssetIds.add(member);
      else if (member?.characterId) boundAssetIds.add(member.characterId);
    }
  }

  const allDisguiserCards = characterCards.filter(isDisguiserCard);
  const disguisers: DisguiserCharacterInfo[] = [];
  const unboundDisguisers: DisguiserCharacterInfo[] = [];
  for (const card of allDisguiserCards) {
    const info: DisguiserCharacterInfo = {
      id: card.id,
      name: card.name,
      functionalRole: card.basics?.functionalRole,
      masquerades: card.masqueradeIdentities ?? [],
      boundToTwist: boundAssetIds.has(card.id),
    };
    if (info.boundToTwist) disguisers.push(info);
    else unboundDisguisers.push(info);
  }

  // 2. Prior foreshadow count strictly before twist chapter/storyTime
  const priorHits: PriorForeshadowHit[] = [];
  const countedPromiseIds = new Set<string>();
  const sceneChapterById = new Map<string, number>();
  if (graph) {
    for (const n of graph.nodes) {
      const ch = resolveChapterOfNode(n, episodeById, episodeByIndex);
      if (ch !== undefined) sceneChapterById.set(n.id, ch);
    }
  }

  const isStrictlyPrior = (ch: number | undefined, sceneRef?: string): boolean => {
    if (twistChapterIndex !== undefined && ch !== undefined) {
      if (ch < twistChapterIndex) return true;
      if (ch > twistChapterIndex) return false;
    }
    if (node && sceneRef && graph) {
      const srcNode = graph.nodes.find((n) => n.id === sceneRef);
      if (srcNode && srcNode.id !== node.id && srcNode.storyTime < node.storyTime) {
        return true;
      }
    }
    return false;
  };

  for (const promise of registry.promises) {
    const arrs = (registry.arrangements ?? []).filter((a) => a.promiseId === promise.id);
    const occs = (registry.occurrences ?? []).filter((o) => o.promiseId === promise.id);
    const beats = (registry.beats ?? []).filter((b) => b.promiseId === promise.id);

    // Check if this promise relates to the twist (explicit tag, payoff at twist, deadline at twist, or shares bound disguiser/asset)
    const linksToTwistByTag = Boolean(
      promise.tags?.some(
        (tg) =>
          (node && tg === `twist-target:${node.id}`) || (ep && tg === `twist-target:${ep.id}`),
      ),
    );
    const linksToTwistByPayoff =
      arrs.some(
        (a) =>
          a.kind === 'payoff' &&
          ((node && a.sceneRef === node.id) || (ep && a.episodeId === ep.id)),
      ) ||
      occs.some(
        (o) =>
          o.kind === 'payoff' &&
          ((node && o.sceneRef === node.id) || (ep && o.episodeId === ep.id)),
      ) ||
      beats.some(
        (b) =>
          b.kind === 'payoff' &&
          ((node && b.sceneRef === node.id) || (ep && b.episodeId === ep.id)),
      ) ||
      (ep !== null && promise.deadlineEpisodeId === ep.id);
    const linksToTwistByAsset =
      boundAssetIds.size > 0 &&
      (promise.related_asset_ids ?? []).some((aid) => boundAssetIds.has(aid));
    const isSelfPromise = input.promise?.id === promise.id;

    if (!linksToTwistByTag && !linksToTwistByPayoff && !linksToTwistByAsset && !isSelfPromise) {
      continue;
    }

    // Find earliest strictly-prior plant marker
    const priorPlantChapters: number[] = [];
    for (const a of arrs) {
      if (a.kind !== 'plant') continue;
      const ch =
        episodeById.get(a.episodeId)?.index ??
        (a.sceneRef ? sceneChapterById.get(a.sceneRef) : undefined);
      if (isStrictlyPrior(ch, a.sceneRef)) {
        if (ch !== undefined) priorPlantChapters.push(ch);
        else priorPlantChapters.push(-1);
      }
    }
    for (const o of occs) {
      if (o.kind !== 'plant') continue;
      const ch =
        episodeById.get(o.episodeId)?.index ??
        (o.sceneRef ? sceneChapterById.get(o.sceneRef) : undefined);
      if (isStrictlyPrior(ch, o.sceneRef)) {
        if (ch !== undefined) priorPlantChapters.push(ch);
        else priorPlantChapters.push(-1);
      }
    }
    for (const b of beats) {
      if (b.kind !== 'plant') continue;
      const ch =
        (b.episodeId ? episodeById.get(b.episodeId)?.index : undefined) ??
        sceneChapterById.get(b.sceneRef);
      if (isStrictlyPrior(ch, b.sceneRef)) {
        if (ch !== undefined) priorPlantChapters.push(ch);
        else priorPlantChapters.push(-1);
      }
    }

    if (priorPlantChapters.length > 0 && !countedPromiseIds.has(promise.id)) {
      countedPromiseIds.add(promise.id);
      const validCh = priorPlantChapters.filter((x) => x >= 0);
      priorHits.push({
        id: promise.id,
        title: promise.title,
        chapterIndex: validCh.length > 0 ? Math.min(...validCh) : undefined,
        kind: 'promise',
      });
    }
  }

  // Also count incoming SUSPENSE edges from strictly earlier scenes
  if (node && graph) {
    for (const edge of graph.edges) {
      if (edge.type !== 'SUSPENSE' || edge.to !== node.id) continue;
      const src = graph.nodes.find((n) => n.id === edge.from);
      if (!src) continue;
      const srcCh = sceneChapterById.get(src.id);
      if (isStrictlyPrior(srcCh, src.id)) {
        priorHits.push({
          id: edge.id,
          title: src.title ?? src.id,
          chapterIndex: srcCh,
          kind: 'suspense_edge',
        });
      }
    }
  }

  // 3. Ranked optimal prior planting windows
  const priorWindows: PriorPlantWindow[] = [];
  const maxPriorChapter =
    twistChapterIndex !== undefined ? twistChapterIndex - 1 : episodes.length - 1;
  const twistLineSet = new Set(node?.lineTags ?? []);
  const disguiserIds = new Set(disguisers.map((d) => d.id));

  const earlierEpisodes = episodes
    .filter((e) => e.index <= maxPriorChapter && e.id !== ep?.id)
    .sort((a, b) => b.index - a.index);

  for (const prevEp of earlierEpisodes) {
    const scenesInEp = (graph?.nodes ?? []).filter((n) => {
      const ch = sceneChapterById.get(n.id);
      return ch === prevEp.index || n.episodeId === prevEp.id;
    });

    if (scenesInEp.length > 0) {
      for (const s of scenesInEp) {
        const hasDisguiser = (s.assetRefs ?? []).some((aid) => disguiserIds.has(aid));
        const sameLine = s.lineTags.some((l) => twistLineSet.has(l));
        const sameUnitSetup =
          Boolean(ep?.unit_ref && prevEp.unit_ref === ep.unit_ref) &&
          (prevEp.unit_phase === 'setup' || prevEp.unit_phase === 'escalate');

        const reasonTag: PriorPlantWindow['reasonTag'] = hasDisguiser
          ? 'same_disguiser'
          : sameLine
            ? 'same_line'
            : sameUnitSetup
              ? 'same_unit_setup'
              : 'earlier_chapter';
        const score =
          (hasDisguiser ? 100 : 0) +
          (sameLine ? 40 : 0) +
          (sameUnitSetup ? 30 : 0) +
          Math.max(0, 20 - Math.abs((twistChapterIndex ?? 0) - prevEp.index));

        priorWindows.push({
          id: `${prevEp.id}::${s.id}`,
          chapterIndex: prevEp.index,
          episodeId: prevEp.id,
          episodeTitle: prevEp.title,
          phaseId: prevEp.phase_ref,
          unitId: prevEp.unit_ref,
          sceneId: s.id,
          sceneTitle: s.title ?? s.id,
          reasonTag,
          score,
        });
      }
    } else {
      const sameUnitSetup =
        Boolean(ep?.unit_ref && prevEp.unit_ref === ep.unit_ref) &&
        (prevEp.unit_phase === 'setup' || prevEp.unit_phase === 'escalate');
      priorWindows.push({
        id: `${prevEp.id}::chapter`,
        chapterIndex: prevEp.index,
        episodeId: prevEp.id,
        episodeTitle: prevEp.title,
        phaseId: prevEp.phase_ref,
        unitId: prevEp.unit_ref,
        reasonTag: sameUnitSetup ? 'same_unit_setup' : 'earlier_chapter',
        score:
          (sameUnitSetup ? 30 : 10) +
          Math.max(0, 15 - Math.abs((twistChapterIndex ?? 0) - prevEp.index)),
      });
    }
  }

  priorWindows.sort((a, b) => b.score - a.score || b.chapterIndex - a.chapterIndex);

  return {
    isTwist: true,
    twistLabel,
    twistType,
    twistChapterIndex,
    twistNodeId: node?.id,
    twistEpisodeId: ep?.id,
    disguisers,
    unboundDisguisers,
    priorHits,
    priorCount: priorHits.length,
    minRequired,
    isFair: priorHits.length >= minRequired,
    priorWindows: priorWindows.slice(0, 8),
  };
}

/**
 * Emit `SceneGraphIssue[]` for twist scenes whose prior foreshadow count is below
 * the fairness threshold (default 2), so `ValidationOverlay` highlights them inline.
 */
export function buildTwistFairnessIssues(input: {
  sceneGraph: SceneGraph;
  rawEpisodes?: unknown;
  rawOutline?: unknown;
  rawAssetCards?: unknown;
  rawPromiseRegistry?: unknown;
  minRequired?: number;
}): SceneGraphIssue[] {
  const episodes = safeParseEpisodes(input.rawEpisodes);
  const episodeById = new Map(episodes.map((e) => [e.id, e] as const));
  const episodeByIndex = new Map(episodes.map((e) => [e.index, e] as const));

  const issues: SceneGraphIssue[] = [];
  for (const node of input.sceneGraph.nodes) {
    const ch = resolveChapterOfNode(node, episodeById, episodeByIndex);
    const ep =
      (node.episodeId ? episodeById.get(node.episodeId) : undefined) ??
      (ch !== undefined ? episodeByIndex.get(ch) : undefined);
    const isTwist = node.outcomeType === '反转' || Boolean(ep?.conflict_chain?.twist_type);
    if (!isTwist) continue;

    const audit = auditTwistFairness({
      sceneNode: node,
      episode: ep ?? null,
      sceneGraph: input.sceneGraph,
      rawEpisodes: input.rawEpisodes,
      rawOutline: input.rawOutline,
      rawAssetCards: input.rawAssetCards,
      rawPromiseRegistry: input.rawPromiseRegistry,
      minRequired: input.minRequired,
    });
    if (!audit.isFair) {
      issues.push({
        code: 'twist-insufficient-foreshadow',
        severity: 'warning',
        message: `反转场「${audit.twistLabel}」前置伏笔仅埋 ${audit.priorCount} 处（需 ≥ ${audit.minRequired} 处），读者可能感到突兀。`,
        targets: [{ kind: 'node', id: node.id }],
        suggestion: '打开场景详情中的「反转公平性三件套」，一键向前序章节补埋伏笔。',
      });
    }
  }
  return issues;
}

/**
 * Persist a 1-click forward-planted `plant` promise entry + arrangement + beat
 * bound to the twist target & disguiser characters so `auditTwistFairness` immediately
 * reflects the added foreshadowing.
 */
export function applyForwardPlantToRegistry(input: {
  rawRegistry: unknown;
  title: string;
  summary: string;
  window: PriorPlantWindow;
  twistNodeId?: string;
  twistEpisodeId?: string;
  disguiserIds?: readonly string[];
  idSeed?: string;
}): { nextRegistry: PromiseRegistry; promiseId: string } {
  const current = normalizePromiseRegistry(input.rawRegistry);
  const stamp =
    input.idSeed ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const promiseId = `promise-twist-${stamp}`;

  const tags: string[] = ['twist-fairness'];
  if (input.twistNodeId) tags.push(`twist-target:${input.twistNodeId}`);
  if (input.twistEpisodeId) tags.push(`twist-target:${input.twistEpisodeId}`);

  const relatedAssetIds = [...new Set((input.disguiserIds ?? []).filter(Boolean))];

  const entry = promiseEntrySchema.parse({
    id: promiseId,
    title: input.title.trim(),
    summary: input.summary.trim() || input.title.trim(),
    status: 'open',
    statusOrigin: 'author',
    paused: false,
    importance: 0.8,
    category: 'setup_payoff',
    source_type: 'manual',
    tags,
    related_asset_ids: relatedAssetIds,
    ...(input.twistEpisodeId ? { deadlineEpisodeId: input.twistEpisodeId } : {}),
  });

  const arrangement: PromiseArrangement = {
    id: `arr-plant-${stamp}`,
    promiseId,
    episodeId: input.window.episodeId,
    ...(input.window.sceneId ? { sceneRef: input.window.sceneId } : {}),
    kind: 'plant',
    note: input.summary.trim() || input.title.trim(),
  };

  const beat: PromiseBeat = {
    id: `${promiseId}::${input.window.sceneId ?? input.window.episodeId}`,
    promiseId,
    sceneRef: input.window.sceneId ?? input.window.episodeId,
    episodeId: input.window.episodeId,
    kind: 'plant',
    note: input.summary.trim() || input.title.trim(),
  };

  const nextRegistry = promiseRegistrySchema.parse({
    ...current,
    promises: [...current.promises, entry],
    arrangements: [...(current.arrangements ?? []), arrangement],
    beats: [...(current.beats ?? []), beat],
    updatedBy: 'user',
  });

  return { nextRegistry, promiseId };
}
