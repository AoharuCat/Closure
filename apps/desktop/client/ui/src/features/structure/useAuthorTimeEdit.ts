import { useAppStore } from '../../shared/store/appStore';
import { samePlanSource, type PlanChange } from './storyTimeModel';

/** One inverse of an acknowledged author edit, usable only at its exact source basis. */
export async function commitAuthorTimeEdit(change: PlanChange): Promise<boolean> {
  const before = useAppStore.getState();
  const graph = before.sceneGraphCommitted?.graph;
  const epoch = before.sceneGraphEpoch;
  const saved = await before.commitAuthorScenePlan(change);
  const after = useAppStore.getState();
  if (!saved || epoch !== after.sceneGraphEpoch || !after.sceneGraphCommitted) return false;
  const bindings =
    change.operation.kind === 'replace'
      ? change.operation.bindings.map((binding) => ({
          sceneId: binding.sceneId,
          planId: graph?.nodes.find((n) => n.id === binding.sceneId)?.timePlanRef?.planId ?? null,
        }))
      : [];
  // Replace cannot represent absence of the carrier. Do not advertise a false inverse for first setup.
  after.setLastAuthorTimeEdit(
    graph?.narrativeTime &&
      change.operation.kind === 'replace' &&
      JSON.stringify(graph.narrativeTime.calendars) ===
        JSON.stringify(change.operation.next.calendars)
      ? {
          expectedSource: after.sceneGraphCommitted.source,
          operation: { kind: 'replace', next: structuredClone(graph.narrativeTime), bindings },
        }
      : null,
  );
  return true;
}
export async function undoAuthorTimeEdit(): Promise<boolean> {
  const state = useAppStore.getState();
  const inverse = state.lastAuthorTimeEdit;
  if (
    !inverse ||
    !state.sceneGraphCommitted ||
    state.hasPendingSceneGraph() ||
    !samePlanSource(inverse.expectedSource, state.sceneGraphCommitted.source)
  )
    return false;
  const epoch = state.sceneGraphEpoch;
  const saved = await state.commitAuthorScenePlan(inverse);
  if (epoch === useAppStore.getState().sceneGraphEpoch && saved)
    useAppStore.getState().setLastAuthorTimeEdit(null);
  return saved;
}
