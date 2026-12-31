import type {
  ActorAgendaClock,
  DramaticDiscrepancy,
  DualTrackCharacterGraphSnapshot,
  DualTrackGraphEdge,
} from '@closure/shared-contracts';
import type { PosterPackAvatarSlot } from '../../shared/api/visualStudioApi';
import type { GraphContext, GraphEdge, QualifiedGraphResult } from './domain/types';
import type { PolymorphicAvatarCardLike, ResolvedPolymorphicGraphAvatar } from './GraphAvatar';
import { buildCharacterGraphSubtitle, type GraphActorCardMeta } from './characterGraphScope';
import type { CanvasGraph } from './engine/cytoscapeAdapter';
import { tOr, type GraphTranslator } from './uiTypes';

const VALID_REL_TYPES = new Set([
  'family',
  'alliance',
  'romance',
  'rivalry',
  'mentor',
  'secret',
  'debt',
  'organization',
  'custom',
]);

export function buildDualDiscrepancyByEdgeId(
  dualSnapshot: DualTrackCharacterGraphSnapshot | null,
): Map<string, DramaticDiscrepancy> {
  const map = new Map<string, DramaticDiscrepancy>();
  if (!dualSnapshot) return map;
  const byId = new Map(dualSnapshot.dramaticDiscrepancies.map((d) => [d.discrepancyId, d]));
  const byPair = new Map(
    dualSnapshot.dramaticDiscrepancies.map((d) => [`${d.fromActorId}\u0000${d.toActorId}`, d]),
  );
  for (const e of [...dualSnapshot.actualEdges, ...dualSnapshot.beliefEdges]) {
    const hit =
      (e.discrepancyId ? byId.get(e.discrepancyId) : undefined) ??
      byPair.get(`${e.fromActorId}\u0000${e.toActorId}`);
    if (hit) map.set(e.edgeId, hit);
  }
  return map;
}

export function buildDualAllEdges(
  dualSnapshot: DualTrackCharacterGraphSnapshot | null,
  showObserverComparison: boolean,
): DualTrackGraphEdge[] {
  if (!dualSnapshot) return [];
  const out: DualTrackGraphEdge[] = [...dualSnapshot.actualEdges];
  const coveredPairs = new Set(
    dualSnapshot.actualEdges.map((e) => `${e.fromActorId}\u0000${e.toActorId}`),
  );
  const showDual =
    dualSnapshot.viewMode === 'observer_belief_diff' ||
    (dualSnapshot.viewMode === 'actual_with_undercurrent' && showObserverComparison);
  if (showDual) {
    for (const bEdge of dualSnapshot.beliefEdges) {
      if (!coveredPairs.has(`${bEdge.fromActorId}\u0000${bEdge.toActorId}`)) {
        out.push(bEdge);
      }
    }
  }
  return out;
}

export function buildDualQualifiedResult(params: {
  dualSnapshot: DualTrackCharacterGraphSnapshot | null;
  context: GraphContext;
  focus: string;
  nodeIdByActorId: ReadonlyMap<string, string>;
  actorMetaById?: ReadonlyMap<string, GraphActorCardMeta>;
  dualAllEdges: readonly DualTrackGraphEdge[];
  dualDiscrepancyByEdgeId: ReadonlyMap<string, DramaticDiscrepancy>;
}): QualifiedGraphResult | undefined {
  const {
    dualSnapshot,
    context,
    focus,
    nodeIdByActorId,
    actorMetaById,
    dualAllEdges,
    dualDiscrepancyByEdgeId,
  } = params;
  if (!dualSnapshot) return undefined;
  const key = `dual:${dualSnapshot.projectId}:${dualSnapshot.viewMode}:${dualSnapshot.asOfEpisodeId ?? 'latest'}:${dualSnapshot.observerId ?? 'all'}`;
  const toRelType = (raw: string) =>
    (VALID_REL_TYPES.has(raw) ? raw : 'custom') as GraphEdge['relationType'];

  return {
    requestId: key,
    context: {
      ...context,
      mode: dualSnapshot.viewMode === 'observer_belief_diff' ? 'belief' : 'history',
    },
    qualification: { kind: 'producer-qualified', contextKey: key },
    scope: { kind: 'local', focusNodeIds: focus ? [focus] : [], depth: 2 },
    completeness: 'complete',
    nodes: dualSnapshot.nodes.map((n) => ({
      id: nodeIdByActorId.get(n.actorId) ?? n.actorId,
      assetCardId: n.actorId,
      label: n.name,
      type: 'character',
      aliases: [],
      status: 'available',
      locked: Boolean(actorMetaById?.get(n.actorId)?.locked),
      qualificationKey: key,
      hasActiveAgendaClock: n.hasActiveClock,
      flipPressure: n.flipPressure,
    })),
    edges: dualAllEdges.map((e) => {
      const disc = dualDiscrepancyByEdgeId.get(e.edgeId);
      return {
        id: e.edgeId,
        from: nodeIdByActorId.get(e.fromActorId) ?? e.fromActorId,
        to: nodeIdByActorId.get(e.toActorId) ?? e.toActorId,
        relationType: toRelType(e.relationType),
        label: e.label ?? e.summary,
        polarity: e.polarity === 'complex' ? 'ambivalent' : e.polarity,
        sourceRefs: e.asOfEpisodeId ? [e.asOfEpisodeId] : [],
        locked: false,
        qualificationKey: key,
        domain: e.track === 'belief' ? 'belief' : e.track === 'history' ? 'history' : 'authored',
        actuality: 'established',
        evidenceState: disc ? 'conflicting' : 'supported',
        evidence: [],
        displayOrigin: e.displayOrigin,
        ...(disc ? { dramaticDiscrepancy: disc } : {}),
      };
    }),
    diagnostics: [],
    work: {
      visitedNodes: dualSnapshot.nodes.length,
      examinedEdges: dualAllEdges.length,
      sourceReads: 1,
    },
    dramaticDiscrepancies: dualSnapshot.dramaticDiscrepancies,
    undercurrentTickId: dualSnapshot.latestSimTickId,
  } as QualifiedGraphResult;
}

export function enrichCanvasNodes(params: {
  raw: CanvasGraph;
  actorIdByNodeId: ReadonlyMap<string, string>;
  actorMetaById?: ReadonlyMap<string, GraphActorCardMeta>;
  characterCardById: ReadonlyMap<string, PolymorphicAvatarCardLike>;
  actorClockById: ReadonlyMap<string, ActorAgendaClock>;
  edgeCountByNodeId: ReadonlyMap<string, number>;
  t: GraphTranslator;
}): CanvasGraph {
  const {
    raw,
    actorIdByNodeId,
    actorMetaById,
    characterCardById,
    actorClockById,
    edgeCountByNodeId,
    t,
  } = params;
  return {
    ...raw,
    nodes: raw.nodes.map((n) => {
      const actorId = actorIdByNodeId.get(n.id) ?? n.id;
      const meta = actorMetaById?.get(actorId);
      const card = characterCardById.get(actorId) as Record<string, unknown> | undefined;
      const rawSubtitle = meta?.subtitle ?? buildCharacterGraphSubtitle(card);
      const relCount = edgeCountByNodeId.get(n.id) ?? 0;
      const subtitle =
        rawSubtitle ||
        (relCount > 0
          ? tOr(t, 'v2.relationCountShort', '{count} 条关联', { count: relCount })
          : undefined);
      return {
        ...n,
        tier: n.tier ?? meta?.tier ?? actorClockById.get(actorId)?.tier,
        subtitle,
      };
    }),
  };
}

export function buildPosterAvatarSlots(
  result: QualifiedGraphResult,
  avatarResolutions: ReadonlyMap<string, ResolvedPolymorphicGraphAvatar>,
): PosterPackAvatarSlot[] {
  return result.nodes
    .filter((n) => n.type === 'character')
    .map((node) => {
      const res = avatarResolutions.get(node.id);
      const suppressed =
        !res || res.sourceKind === 'suppressed_spoiler' || res.sourceKind === 'text_only';
      const avatarMode: PosterPackAvatarSlot['avatarMode'] = suppressed
        ? 'text_only'
        : res.sourceKind === 'belief_disguise'
          ? 'belief_disguise'
          : res.sourceKind === 'history_stage'
            ? 'history_stage'
            : 'authored';
      return {
        subjectId: node.assetCardId,
        label: res?.maskedForPov && res.maskLabel ? res.maskLabel : node.label,
        assetId: suppressed ? null : (res.assetId ?? null),
        relativePath: suppressed ? null : (res.relativePath ?? null),
        sha256: suppressed ? null : (res.sha256 ?? null),
        avatarMode,
        ...(res?.stageId ? { stageId: res.stageId } : {}),
        ...(res?.personaId ? { personaId: res.personaId } : {}),
        ...(res?.maskedForPov ? { maskedForPov: true } : {}),
      };
    });
}
