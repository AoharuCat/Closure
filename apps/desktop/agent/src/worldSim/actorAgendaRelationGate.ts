import type {
  ActorAgendaClock,
  ActorAgendaStep,
  EmotionalOpenness,
  RelationshipGraph,
} from '@closure/shared-contracts';

export interface ActorRelationalOpennessItem {
  counterpartId: string;
  relationLabel: string;
  emotionalOpenness: EmotionalOpenness;
}

const ACTOR_OPENNESS_LABEL: Readonly<Record<EmotionalOpenness, string>> = {
  open: '敞开',
  guarded: '戒备',
  ajar: '半掩',
  closed: '紧闭',
};

export function projectActorRelationalOpenness(
  actorId: string,
  relationshipGraph?: RelationshipGraph,
): ActorRelationalOpennessItem[] {
  const out: ActorRelationalOpennessItem[] = [];
  if (!relationshipGraph?.edges?.length) return out;
  const nodeToCard = new Map<string, string>();
  for (const n of relationshipGraph.nodes ?? []) {
    if (n.id && n.assetCardId) nodeToCard.set(n.id, n.assetCardId);
  }
  const seenPairs = new Set<string>();
  for (const edge of relationshipGraph.edges) {
    if (!edge.emotionalOpenness) continue;
    const fromId = nodeToCard.get(edge.from) ?? edge.from;
    const toId = nodeToCard.get(edge.to) ?? edge.to;
    if (fromId !== actorId && toId !== actorId) continue;
    const counterpartId = fromId === actorId ? toId : fromId;
    if (!counterpartId || counterpartId === actorId || seenPairs.has(counterpartId)) continue;
    seenPairs.add(counterpartId);
    out.push({
      counterpartId,
      relationLabel: edge.label?.trim() || edge.relationType,
      emotionalOpenness: edge.emotionalOpenness,
    });
  }
  return out;
}

export function appendActorRelationalOpennessToPrompt(
  basePrompt: string,
  relationalOpenness?: readonly ActorRelationalOpennessItem[],
): string {
  if (!relationalOpenness?.length) return basePrompt;
  const lines = relationalOpenness.map(
    (r) =>
      `- 对 ${r.counterpartId}（${r.relationLabel}）：心防=${ACTOR_OPENNESS_LABEL[r.emotionalOpenness] ?? r.emotionalOpenness}(${r.emotionalOpenness})`,
  );
  return `${basePrompt}\n\n【关系心防开合态（决定互动试探与信任上限）】\n${lines.join('\n')}`;
}

export function getCurrentActiveStep(clock: ActorAgendaClock): ActorAgendaStep | undefined {
  const sorted = [...clock.steps].sort((a, b) => a.order - b.order);
  return (
    sorted.find((s) => s.status === 'in_progress') ?? sorted.find((s) => s.status === 'pending')
  );
}

export function isActorClockSkippedByOverride(
  clock: ActorAgendaClock,
  asOfEpisodeId?: string,
): boolean {
  if (clock.authorOverride === 'ignored') return true;
  if (clock.authorOverride === 'deferred') {
    return !clock.deferredUntilEpisodeId || clock.deferredUntilEpisodeId !== asOfEpisodeId;
  }
  return false;
}

export interface OffstageEncounterGroup {
  encounterId: string;
  sharedAnchorKind: 'atlas_location' | 'resource_pool' | 'episode_window';
  sharedAnchorRefId: string;
  actorIds: string[];
  clockIds: string[];
}

export function detectOffstageActorEncounters(
  clocks: readonly ActorAgendaClock[],
  options: {
    actorLocationNodeIds?: Readonly<Record<string, string>>;
    asOfEpisodeId?: string;
  } = {},
): OffstageEncounterGroup[] {
  const activeClocks = clocks.filter(
    (c) => !isActorClockSkippedByOverride(c, options.asOfEpisodeId),
  );
  const groupsByKey = new Map<
    string,
    { kind: OffstageEncounterGroup['sharedAnchorKind']; refId: string; clocks: ActorAgendaClock[] }
  >();

  const register = (
    kind: OffstageEncounterGroup['sharedAnchorKind'],
    refId: string,
    clock: ActorAgendaClock,
  ) => {
    const key = `${kind}::${refId}`;
    const bucket = groupsByKey.get(key) ?? { kind, refId, clocks: [] };
    if (!bucket.clocks.some((c) => c.actorId === clock.actorId)) {
      bucket.clocks.push(clock);
    }
    groupsByKey.set(key, bucket);
  };

  for (const clock of activeClocks) {
    const step = getCurrentActiveStep(clock);
    const locId =
      step?.triggerCondition.requiredLocationId ?? options.actorLocationNodeIds?.[clock.actorId];
    if (locId) {
      register('atlas_location', locId, clock);
    }
    for (const dep of step?.resourceDependencies ?? []) {
      if (dep.kind === 'custom_table_cell' || dep.kind === 'ally_actor') {
        register('resource_pool', dep.refId, clock);
      } else if (dep.kind === 'atlas_location') {
        register('atlas_location', dep.refId, clock);
      }
    }
  }

  const encounters: OffstageEncounterGroup[] = [];
  let idx = 0;
  for (const bucket of groupsByKey.values()) {
    if (bucket.clocks.length < 2) continue;
    encounters.push({
      encounterId: `enc_${++idx}_${bucket.kind}_${bucket.refId}`,
      sharedAnchorKind: bucket.kind,
      sharedAnchorRefId: bucket.refId,
      actorIds: bucket.clocks.map((c) => c.actorId),
      clockIds: bucket.clocks.map((c) => c.clockId),
    });
  }
  return encounters;
}

export function buildRelationOpennessLookup(
  relationshipGraph?: RelationshipGraph,
): Map<string, string> {
  const relationMap = new Map<string, string>();
  const relNodeToCard = new Map<string, string>();
  for (const n of relationshipGraph?.nodes ?? []) {
    if (n.id && n.assetCardId) relNodeToCard.set(n.id, n.assetCardId);
  }
  const rawRelEdges = Array.isArray(relationshipGraph?.edges) ? relationshipGraph!.edges : [];
  for (const edge of rawRelEdges) {
    const rec = edge as unknown as Record<string, unknown>;
    const rawSrc =
      typeof rec.source === 'string' ? rec.source : typeof rec.from === 'string' ? rec.from : '';
    const rawDst =
      typeof rec.target === 'string' ? rec.target : typeof rec.to === 'string' ? rec.to : '';
    const src = relNodeToCard.get(rawSrc) ?? rawSrc;
    const dst = relNodeToCard.get(rawDst) ?? rawDst;
    const rel =
      typeof rec.relation === 'string' && rec.relation.trim()
        ? rec.relation.trim()
        : typeof rec.label === 'string' && rec.label.trim()
          ? rec.label.trim()
          : typeof rec.relationType === 'string' && rec.relationType.trim()
            ? rec.relationType.trim()
            : typeof rec.type === 'string' && rec.type.trim()
              ? rec.type.trim()
              : '';
    const openness =
      typeof rec.emotionalOpenness === 'string'
        ? (ACTOR_OPENNESS_LABEL[rec.emotionalOpenness as EmotionalOpenness] ?? '')
        : '';
    const relWithOpenness =
      rel && openness ? `${rel}[心防:${openness}]` : rel || (openness ? `心防:${openness}` : '');
    if (src && dst && relWithOpenness) {
      relationMap.set(`${src}::${dst}`, relWithOpenness);
      relationMap.set(`${dst}::${src}`, relWithOpenness);
    }
  }
  return relationMap;
}
