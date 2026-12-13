import {
  ACTOR_FLIP_WARNING_PRESSURE_THRESHOLD,
  DRAMATIC_DISCREPANCY_LABELS,
  type DramaticDiscrepancy,
  type DramaticDiscrepancyKind,
  type DualTrackCharacterGraphSnapshot,
  type DualTrackGraphEdge,
  type WorldDisplayOrigin,
} from '@closure/shared-contracts';
import { validateGraphLayout } from './domain/selectors';
import type {
  AuthoredEdgePatch,
  GraphEdge,
  GraphLayout,
  GraphLayoutCommand,
  QualifiedGraphResult,
} from './domain/types';
import type { CanvasEdge, CanvasGraph, CanvasNode } from './engine/cytoscapeAdapter';
import type { GraphTranslator } from './uiTypes';

export type DualTrackEnrichedEdge = GraphEdge & {
  displayOrigin?: WorldDisplayOrigin;
  dramaticDiscrepancy?: DramaticDiscrepancy;
};

export type LayoutDelta = GraphLayoutCommand['delta'];
export interface LocalLayout {
  canonical: GraphLayout;
  delta: LayoutDelta;
  needsRebase: boolean;
  readbackRevision?: number;
  issue?: string;
}
const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
export const hasLayoutChanges = (delta: LayoutDelta) => Object.keys(delta).length > 0;
function changedSet(
  current: readonly string[],
  change?: { add: readonly string[]; remove: readonly string[] },
): string[] {
  const ids = new Set(current);
  for (const id of change?.remove ?? []) ids.delete(id);
  for (const id of change?.add ?? []) ids.add(id);
  return [...ids].sort();
}
export function applyLayoutDelta(base: GraphLayout, delta: LayoutDelta): GraphLayout {
  return validateGraphLayout(
    {
      ...base,
      positions: { ...base.positions, ...delta.positions },
      hiddenNodeIds: changedSet(base.hiddenNodeIds, delta.hiddenNodeIds),
      collapsedNodeIds: changedSet(base.collapsedNodeIds, delta.collapsedNodeIds),
      viewport: delta.viewport ?? base.viewport,
    },
    base.projectId,
  );
}
export function mergeLayoutDeltas(base: LayoutDelta, change: LayoutDelta): LayoutDelta {
  const result: LayoutDelta = { ...base };
  if (change.positions) result.positions = { ...base.positions, ...change.positions };
  if (change.viewport) result.viewport = { ...change.viewport };
  for (const key of ['hiddenNodeIds', 'collapsedNodeIds'] as const) {
    if (!change[key]) continue;
    const added = new Set(base[key]?.add);
    const removed = new Set(base[key]?.remove);
    for (const id of change[key].add) {
      removed.delete(id);
      added.add(id);
    }
    for (const id of change[key].remove) {
      added.delete(id);
      removed.add(id);
    }
    result[key] = { add: [...added].sort(), remove: [...removed].sort() };
  }
  return result;
}
export function clearAcknowledgedDelta(current: LayoutDelta, submitted: LayoutDelta): LayoutDelta {
  const result: LayoutDelta = { ...current };
  if (current.positions) {
    const positions = Object.fromEntries(
      Object.entries(current.positions).filter(
        ([id, point]) => !equal(point, submitted.positions?.[id]),
      ),
    );
    if (Object.keys(positions).length) result.positions = positions;
    else delete result.positions;
  }
  if (current.viewport && equal(current.viewport, submitted.viewport)) delete result.viewport;
  for (const key of ['hiddenNodeIds', 'collapsedNodeIds'] as const) {
    if (!current[key]) continue;
    const add = current[key].add.filter((id) => !submitted[key]?.add.includes(id));
    const remove = current[key].remove.filter((id) => !submitted[key]?.remove.includes(id));
    if (add.length || remove.length) result[key] = { add, remove };
    else delete result[key];
  }
  return result;
}
export function receiveCanonicalLayout(
  current: LocalLayout,
  value: unknown,
  explicitRebase = false,
): LocalLayout {
  const canonical = validateGraphLayout(value, current.canonical.projectId);
  if (canonical.revision < current.canonical.revision) throw new Error('Older canonical layout');
  if (
    explicitRebase &&
    current.readbackRevision !== undefined &&
    canonical.revision < current.readbackRevision
  )
    throw new Error('Canonical layout predates saved receipt');
  return {
    canonical,
    delta: current.delta,
    needsRebase: explicitRebase
      ? false
      : current.needsRebase ||
        (canonical.revision > current.canonical.revision && hasLayoutChanges(current.delta)),
    ...(current.readbackRevision !== undefined && !explicitRebase
      ? { readbackRevision: current.readbackRevision }
      : {}),
    ...(explicitRebase ? { issue: 'layoutRebased' } : {}),
  };
}
export function settleSavedLayout(
  current: LocalLayout,
  expectedRevision: number,
  revision: number,
  submitted: LayoutDelta,
): LocalLayout {
  if (revision < current.canonical.revision)
    return {
      ...current,
      needsRebase: current.needsRebase || hasLayoutChanges(current.delta),
      issue: 'layoutSuperseded',
    };
  const matchesCanonical =
    Object.entries(submitted.positions ?? {}).every(([id, point]) =>
      equal(current.canonical.positions[id], point),
    ) &&
    (!submitted.viewport || equal(current.canonical.viewport, submitted.viewport)) &&
    (['hiddenNodeIds', 'collapsedNodeIds'] as const).every(
      (key) =>
        !submitted[key] ||
        (submitted[key].add.every((id) => current.canonical[key].includes(id)) &&
          submitted[key].remove.every((id) => !current.canonical[key].includes(id))),
    );
  if (revision === current.canonical.revision && !matchesCanonical) {
    return {
      ...current,
      needsRebase: current.needsRebase || hasLayoutChanges(current.delta),
      issue: 'layoutSuperseded',
    };
  }
  if (revision > current.canonical.revision && expectedRevision !== current.canonical.revision) {
    return {
      ...current,
      needsRebase: true,
      readbackRevision: Math.max(current.readbackRevision ?? 0, revision),
      issue: undefined,
    };
  }
  const canonical =
    revision > current.canonical.revision
      ? { ...applyLayoutDelta(current.canonical, submitted), revision }
      : current.canonical;
  return {
    ...current,
    canonical,
    delta: clearAcknowledgedDelta(current.delta, submitted),
    issue: 'layoutSaved',
  };
}
export function changeLocalLayout(current: LocalLayout, change: LayoutDelta): LocalLayout {
  const delta = mergeLayoutDeltas(current.delta, change);
  applyLayoutDelta(current.canonical, delta);
  return { ...current, delta, issue: undefined };
}
/** Folding hides only a node's incident visual edges in this already-qualified local projection. */
export function graphForCanvas(
  result: QualifiedGraphResult | undefined,
  layout: GraphLayout,
  t: GraphTranslator,
): CanvasGraph {
  const hidden = new Set(layout.hiddenNodeIds);
  const folded = new Set(layout.collapsedNodeIds);
  const nodes = (result?.nodes ?? [])
    .filter((node) => !hidden.has(node.id))
    .map((node) => ({
      id: node.id,
      label: node.label,
      orphan: node.status !== 'available',
      folded: folded.has(node.id),
    }));
  const ids = new Set(nodes.map((node) => node.id));
  return {
    nodes,
    edges: (result?.edges ?? [])
      .filter(
        (edge) =>
          ids.has(edge.from) && ids.has(edge.to) && !folded.has(edge.from) && !folded.has(edge.to),
      )
      .map((rawEdge) => {
        const edge = rawEdge as DualTrackEnrichedEdge;
        return {
          id: edge.id,
          from: edge.from,
          to: edge.to,
          label: edge.label || t(`relation.${edge.relationType}`),
          uncertain: edge.evidenceState !== 'supported' || edge.actuality !== 'established',
          ...(edge.dramaticDiscrepancy
            ? {
                trackStyle:
                  edge.dramaticDiscrepancy.kind === 'offstage_undercurrent'
                    ? ('undercurrent_dotted' as const)
                    : ('actual_tension' as const),
                discrepancyBadge: resolveDiscrepancyBadge(edge.dramaticDiscrepancy.kind, t),
              }
            : edge.displayOrigin === 'undercurrent'
              ? {
                  trackStyle: 'undercurrent_dotted' as const,
                }
              : {}),
        };
      }),
  };
}

/** 消费 @closure/shared-contracts 单源 DRAMATIC_DISCREPANCY_LABELS，英文界面优先取对称翻译。 */
export function resolveDiscrepancyBadge(kind: DramaticDiscrepancyKind, t: GraphTranslator): string {
  const key = `divergence.${kind}`;
  const translated = t(key);
  if (translated && translated !== key && translated !== `characterGraph.${key}`) {
    return translated;
  }
  return DRAMATIC_DISCREPANCY_LABELS[kind];
}

function edgePairKey(fromId: string, toId: string): string {
  return `${fromId}\u0000${toId}`;
}

function formatDualEdgeRelationLabel(edge: DualTrackGraphEdge, t: GraphTranslator): string {
  if (edge.label && edge.label.trim().length > 0) return edge.label.trim();
  const key = `relation.${edge.relationType}`;
  const translated = t(key);
  if (translated && translated !== key && translated !== `characterGraph.${key}`) return translated;
  return edge.relationType;
}

const CANVAS_EDGE_LABEL_MAX_CHARS = 14;

function truncateCanvasEdgeLabel(raw: string, maxChars = CANVAS_EDGE_LABEL_MAX_CHARS): string {
  const trimmed = raw.trim();
  const chars = Array.from(trimmed);
  if (chars.length <= maxChars) return trimmed;
  return `${chars.slice(0, maxChars).join('')}…`;
}

/**
 * Wave 9A 纯函数投影：将 `DualTrackCharacterGraphSnapshot` 确定性映射为 Cytoscape 3.34.4 双弧画布图。
 * - 存在认知背离（`明盟暗敌 / 暗度陈仓 / 单向误判`）且开启双轨对照时，为同对节点生成平行双弧：
 *   外实弧（`actual_tension`，`--world-sim-tension`）+ 内虚弧（`belief_dashed`，`--world-sim-belief`）；
 * - `offstage_undercurrent` 生成淡紫点划线（`undercurrent_dotted`，`--world-sim-undercurrent`）；
 * - 仅有旧认知而无客观边时生成认知滞后细虚线（`belief_lag`）。
 */
export function projectDualBoardGraph(
  snapshot: DualTrackCharacterGraphSnapshot,
  layout: GraphLayout,
  t: GraphTranslator,
  options?: {
    showObserverComparison?: boolean;
    nodeIdByActorId?: ReadonlyMap<string, string>;
  },
): CanvasGraph {
  const hidden = new Set(layout.hiddenNodeIds);
  const folded = new Set(layout.collapsedNodeIds);
  const showDual =
    snapshot.viewMode === 'observer_belief_diff' ||
    (snapshot.viewMode === 'actual_with_undercurrent' && (options?.showObserverComparison ?? true));

  const resolveId = (actorId: string) => options?.nodeIdByActorId?.get(actorId) ?? actorId;

  const discrepancyById = new Map<string, DramaticDiscrepancy>();
  const discrepancyByPair = new Map<string, DramaticDiscrepancy>();
  const discrepantActorIds = new Set<string>();
  for (const disc of snapshot.dramaticDiscrepancies) {
    discrepancyById.set(disc.discrepancyId, disc);
    discrepancyByPair.set(edgePairKey(disc.fromActorId, disc.toActorId), disc);
    discrepantActorIds.add(disc.fromActorId);
    discrepantActorIds.add(disc.toActorId);
  }

  const nodes: CanvasNode[] = [];
  const visibleIds = new Set<string>();
  for (const node of snapshot.nodes) {
    const id = resolveId(node.actorId);
    if (hidden.has(id) || visibleIds.has(id)) continue;
    visibleIds.add(id);
    nodes.push({
      id,
      label: node.name,
      orphan: false,
      folded: folded.has(id),
      tier: node.tier,
      hasActiveClock: node.hasActiveClock,
      nearFlip: (node.flipPressure ?? 0) >= ACTOR_FLIP_WARNING_PRESSURE_THRESHOLD,
      hasDiscrepancy: showDual && discrepantActorIds.has(node.actorId),
    });
  }

  const beliefByPair = new Map<string, DualTrackGraphEdge>();
  for (const bEdge of snapshot.beliefEdges) {
    beliefByPair.set(edgePairKey(bEdge.fromActorId, bEdge.toActorId), bEdge);
  }

  const edges: CanvasEdge[] = [];
  const matchedBeliefPairs = new Set<string>();
  const seenEdgeIds = new Set<string>();
  const pushEdge = (edge: CanvasEdge) => {
    if (!visibleIds.has(edge.from) || !visibleIds.has(edge.to)) return;
    if (folded.has(edge.from) || folded.has(edge.to)) return;
    if (seenEdgeIds.has(edge.id)) return;
    seenEdgeIds.add(edge.id);
    edges.push({ ...edge, label: truncateCanvasEdgeLabel(edge.label) });
  };

  const actualPrefix = t('divergence.actualPrefix');
  const beliefPrefix = t('divergence.beliefPrefix');

  for (const aEdge of snapshot.actualEdges) {
    const from = resolveId(aEdge.fromActorId);
    const to = resolveId(aEdge.toActorId);
    const pairKey = edgePairKey(aEdge.fromActorId, aEdge.toActorId);
    const pairedBelief = beliefByPair.get(pairKey);
    const disc =
      (aEdge.discrepancyId ? discrepancyById.get(aEdge.discrepancyId) : undefined) ??
      discrepancyByPair.get(pairKey);
    const actualText = formatDualEdgeRelationLabel(aEdge, t);

    if (showDual && disc) {
      const badge = resolveDiscrepancyBadge(disc.kind, t);
      if (disc.kind === 'offstage_undercurrent') {
        pushEdge({
          id: aEdge.edgeId,
          selectDomainId: aEdge.edgeId,
          from,
          to,
          label: `${badge} · ${actualText}`,
          uncertain: false,
          trackStyle: 'undercurrent_dotted',
          discrepancyBadge: badge,
        });
      } else {
        // 平行双弧：外实弧（客观真实）+ 内虚弧（角色认知）
        pushEdge({
          id: `${aEdge.edgeId}::actual`,
          selectDomainId: aEdge.edgeId,
          from,
          to,
          label: `${badge} · ${actualPrefix}${actualText}`,
          uncertain: false,
          trackStyle: 'actual_tension',
          discrepancyBadge: badge,
        });
        const perceivedText = pairedBelief
          ? formatDualEdgeRelationLabel(pairedBelief, t)
          : disc.perceivedRelationSummary;
        pushEdge({
          id: `${aEdge.edgeId}::belief`,
          selectDomainId: aEdge.edgeId,
          from,
          to,
          label: `${beliefPrefix}${perceivedText}`,
          uncertain: true,
          trackStyle: 'belief_dashed',
          discrepancyBadge: badge,
        });
      }
      if (pairedBelief) matchedBeliefPairs.add(pairKey);
      continue;
    }

    if (aEdge.displayOrigin === 'undercurrent') {
      const badge = resolveDiscrepancyBadge('offstage_undercurrent', t);
      pushEdge({
        id: aEdge.edgeId,
        selectDomainId: aEdge.edgeId,
        from,
        to,
        label: `${badge} · ${actualText}`,
        uncertain: false,
        trackStyle: 'undercurrent_dotted',
        discrepancyBadge: badge,
      });
      if (pairedBelief) matchedBeliefPairs.add(pairKey);
      continue;
    }

    pushEdge({
      id: aEdge.edgeId,
      selectDomainId: aEdge.edgeId,
      from,
      to,
      label: actualText,
      uncertain: false,
      trackStyle: 'standard',
    });
    if (pairedBelief) matchedBeliefPairs.add(pairKey);
  }

  // 认知滞后 / 仅存于角色主观认知的边
  if (showDual) {
    for (const bEdge of snapshot.beliefEdges) {
      const pairKey = edgePairKey(bEdge.fromActorId, bEdge.toActorId);
      if (matchedBeliefPairs.has(pairKey)) continue;
      const disc =
        (bEdge.discrepancyId ? discrepancyById.get(bEdge.discrepancyId) : undefined) ??
        discrepancyByPair.get(pairKey);
      const from = resolveId(bEdge.fromActorId);
      const to = resolveId(bEdge.toActorId);
      const beliefText = formatDualEdgeRelationLabel(bEdge, t);
      const badge = disc ? resolveDiscrepancyBadge(disc.kind, t) : t('divergence.cognitiveLag');
      pushEdge({
        id: bEdge.edgeId,
        selectDomainId: bEdge.edgeId,
        from,
        to,
        label: `${badge} · ${beliefPrefix}${beliefText}`,
        uncertain: true,
        trackStyle: disc ? 'belief_dashed' : 'belief_lag',
        discrepancyBadge: badge,
      });
    }
  }

  return { nodes, edges };
}
/** Optional null/unset values represent the same unchanged baseline; strength zero stays distinct. */
export function normalizeEdgeDraft(edge: GraphEdge, patch: AuthoredEdgePatch): AuthoredEdgePatch {
  const result = { ...patch };
  for (const key of Object.keys(result) as (keyof AuthoredEdgePatch)[]) {
    const value = result[key];
    const original = edge[key];
    const same =
      key === 'label'
        ? (value ?? '') === (original ?? '')
        : key === 'sourceRefs'
          ? equal(value, original)
          : (value ?? undefined) === (original ?? undefined);
    if (same) delete result[key];
  }
  return result;
}
