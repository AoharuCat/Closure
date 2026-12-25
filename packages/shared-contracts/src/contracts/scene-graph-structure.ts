import { z } from 'zod';
import { sceneGraphSchema, sceneNodeSchema, type SceneGraph } from './creativeFields/sceneGraph';

const structuralNodeSchema = sceneNodeSchema
  .extend({ timePlanRef: z.never().optional() })
  .strict()
  .superRefine((node, ctx) => {
    if (Object.hasOwn(node, 'timePlanRef'))
      ctx.addIssue({ code: 'custom', message: 'Structural nodes cannot carry timePlanRef' });
  });
export const sceneGraphStructureSchema = z
  .object({
    ...sceneGraphSchema.shape,
    narrativeTime: z.never().optional(),
    nodes: z.array(structuralNodeSchema).default([]),
  })
  .strict()
  .superRefine((graph, ctx) => {
    if (Object.hasOwn(graph, 'narrativeTime'))
      ctx.addIssue({ code: 'custom', message: 'Structural graphs cannot carry narrativeTime' });
    if (new Set(graph.nodes.map((node) => node.id)).size !== graph.nodes.length) {
      ctx.addIssue({ code: 'custom', message: 'Scene IDs must be unique' });
    }
  });
export type SceneGraphStructure = z.infer<typeof sceneGraphStructureSchema>;

/** Intentional detached structural read/proposal projection, lifted from the native handler. */
export function structureOnlyProjection(graph: SceneGraph): SceneGraphStructure {
  const structural = JSON.parse(JSON.stringify(graph)) as SceneGraph;
  delete structural.narrativeTime;
  for (const node of structural.nodes) delete node.timePlanRef;
  // The two deletions above establish the narrower structural result type.
  return structural as SceneGraphStructure;
}
/**
 * Order-insensitive canonical serialization: object keys sorted, `undefined` entries dropped,
 * arrays kept in order. Used for unchanged/no-op comparisons where raw `JSON.stringify` would be
 * key-order-sensitive — e.g. `retainScenePlanState` rebuilds nodes with `timePlanRef` re-appended
 * last, so a semantically identical graph whose persisted key order differs would otherwise be
 * misreported as a change.
 */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value !== null && typeof value === 'object') {
    const object = value as Record<string, unknown>;
    return (
      '{' +
      Object.keys(object)
        .filter((key) => object[key] !== undefined)
        .sort()
        .map((key) => JSON.stringify(key) + ':' + canonical(object[key]))
        .join(',') +
      '}'
    );
  }
  return JSON.stringify(value) ?? 'undefined';
}
export function hasScenePlanState(graph: SceneGraph | undefined): boolean {
  return (
    graph?.narrativeTime !== undefined ||
    !!graph?.nodes.some((node) => node.timePlanRef !== undefined)
  );
}
export function assertUniqueSceneIds(graph: SceneGraph): void {
  const seen = new Set<string>();
  for (const node of graph.nodes) {
    if (seen.has(node.id)) throw new Error('scene-graph-duplicate-id: ' + node.id);
    seen.add(node.id);
  }
}
/** Complete projected values only; field-version equality does not authorize author-plan edits. */
export function assertScenePlanStateUnchanged(current: unknown, projected: unknown): void {
  const before = current === undefined ? undefined : sceneGraphSchema.parse(current);
  const after = projected === undefined ? undefined : sceneGraphSchema.parse(projected);
  if (before) assertUniqueSceneIds(before);
  if (after) assertUniqueSceneIds(after);
  const state = (graph: SceneGraph | undefined) => ({
    narrativeTime: graph?.narrativeTime,
    bindings: (graph?.nodes ?? [])
      .filter((node) => node.timePlanRef !== undefined)
      .map((node) => [node.id, node.timePlanRef] as const)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  });
  if (canonical(state(before)) !== canonical(state(after)))
    throw new Error('scene-graph-protected-state: author plan change requires the plan domain');
}
/** Reassembly is allowed only after the caller qualifies this exact current source by CAS. */
export function retainScenePlanState(current: SceneGraph, next: SceneGraphStructure): SceneGraph {
  assertUniqueSceneIds(current);
  const bindings = new Map(
    current.nodes.filter((node) => node.timePlanRef).map((node) => [node.id, node.timePlanRef!]),
  );
  const ids = new Set(next.nodes.map((node) => node.id));
  for (const id of bindings.keys())
    if (!ids.has(id))
      throw new Error('scene-graph-bound-scene-removal: explicitly unbind before deleting ' + id);
  const graph = sceneGraphSchema.parse({
    ...next,
    ...(current.narrativeTime !== undefined ? { narrativeTime: current.narrativeTime } : {}),
    nodes: next.nodes.map((node) => ({
      ...node,
      ...(bindings.has(node.id) ? { timePlanRef: bindings.get(node.id) } : {}),
    })),
  });
  assertScenePlanStateUnchanged(current, graph);
  return graph;
}
