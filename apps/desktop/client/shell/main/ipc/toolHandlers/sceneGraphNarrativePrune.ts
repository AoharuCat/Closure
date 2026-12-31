import type { SceneGraph } from '@closure/shared-contracts';
import { isRestrictedJsonRecord } from '@closure/shell-core/core/restrictedBlockSanitizer';

const ADULT_PRUNE_OPTS = { stripAuthorOnly: false, stripAdultOnly: true } as const;

export function pruneNarrativeTimeForDroppedNodes(
  graph: SceneGraph,
  keptNodes: SceneGraph['nodes'],
  keptIds: ReadonlySet<string>,
  collectAnchorIdsDeep: (value: unknown, out: Set<string>) => void,
): SceneGraph['narrativeTime'] {
  const nextNt = graph.narrativeTime;
  if (!nextNt) return nextNt;
  const droppedNodes = graph.nodes.filter((n) => !keptIds.has(n.id));
  const keptPlanIds = new Set(
    keptNodes.map((n) => n.timePlanRef?.planId).filter((id): id is string => Boolean(id)),
  );
  const droppedOnlyPlanIds = new Set(
    droppedNodes
      .map((n) => n.timePlanRef?.planId)
      .filter(
        (id): id is string => typeof id === 'string' && id.length > 0 && !keptPlanIds.has(id),
      ),
  );
  const keptPlans = nextNt.plans.filter(
    (p) =>
      !droppedOnlyPlanIds.has(p.planId) &&
      !isRestrictedJsonRecord(p as unknown as Record<string, unknown>, ADULT_PRUNE_OPTS),
  );
  const keptPlanIdSet = new Set(keptPlans.map((p) => p.planId));
  const droppedPlans = nextNt.plans.filter((p) => !keptPlanIdSet.has(p.planId));
  const byId = new Map(nextNt.anchors.map((a) => [a.anchorId, a] as const));
  const expandAnchors = (plans: NonNullable<SceneGraph['narrativeTime']>['plans']) => {
    const ids = new Set<string>();
    for (const p of plans) collectAnchorIdsDeep(p, ids);
    const queue = [...ids];
    while (queue.length > 0) {
      const anchor = byId.get(queue.pop()!);
      if (!anchor) continue;
      const nested = new Set<string>();
      collectAnchorIdsDeep(anchor, nested);
      for (const id of nested) {
        if (!ids.has(id)) {
          ids.add(id);
          queue.push(id);
        }
      }
    }
    return ids;
  };
  const keptRefAnchors = expandAnchors(keptPlans);
  const droppedRefAnchors = expandAnchors(droppedPlans);
  const droppedNodeIds = new Set(droppedNodes.map((n) => n.id));
  const keptAnchors = nextNt.anchors.filter((a) => {
    const sceneId = (a as { sceneId?: unknown }).sceneId;
    return (
      !(droppedRefAnchors.has(a.anchorId) && !keptRefAnchors.has(a.anchorId)) &&
      !(typeof sceneId === 'string' && droppedNodeIds.has(sceneId)) &&
      !isRestrictedJsonRecord(a as unknown as Record<string, unknown>, ADULT_PRUNE_OPTS)
    );
  });
  return { ...nextNt, plans: keptPlans, anchors: keptAnchors };
}
