/* Dijkstra relaxation adapted from dagrejs/graphlib d649cb32a827619da09959c89d8973aaf2370b4e.
 * Copyright (c) 2012-2014 Chris Pettitt. MIT license: THIRD_PARTY_NOTICES.txt. */
export interface WeightedArc {
  to: string;
  weight: number;
  edgeId: string;
}
export interface FinitePath {
  nodes: string[];
  edges: string[];
  total: number;
}
export interface DijkstraResult {
  path?: FinitePath;
  settled: number;
  incomplete: boolean;
  cancelled: boolean;
}
export interface MultiSourceDijkstraSeed {
  sourceId: string;
  node: string;
  initialCost?: number;
}
export interface MultiSourceDijkstraResult {
  owner: Map<string, string>;
  distance: Map<string, number>;
  settled: number;
  incomplete: boolean;
  cancelled: boolean;
}
function heapPush<T>(heap: T[], item: T, less: (a: T, b: T) => boolean): void {
  heap.push(item);
  let i = heap.length - 1;
  while (i > 0) {
    const parent = (i - 1) >> 1;
    if (!less(item, heap[parent]!)) break;
    heap[i] = heap[parent]!;
    i = parent;
  }
  heap[i] = item;
}
function heapPop<T>(heap: T[], less: (a: T, b: T) => boolean): T {
  const result = heap[0]!,
    tail = heap.pop()!;
  if (heap.length) {
    let i = 0;
    while (i * 2 + 1 < heap.length) {
      let child = i * 2 + 1;
      if (child + 1 < heap.length && less(heap[child + 1]!, heap[child]!)) child++;
      if (!less(heap[child]!, tail)) break;
      heap[i] = heap[child]!;
      i = child;
    }
    heap[i] = tail;
  }
  return result;
}
/** Lazy binary heap, bounded by caller's finite arcs. No heuristic: teleport edges are safe. */
export function finiteDijkstra(
  start: string,
  target: string,
  adjacency: ReadonlyMap<string, readonly WeightedArc[]>,
  maxSettled: number,
  cancelled: () => boolean = () => false,
): DijkstraResult {
  const distance = new Map<string, number>([[start, 0]]);
  const previous = new Map<string, { node: string; edge: string }>();
  const heap: { node: string; distance: number; serial: number }[] = [];
  let serial = 0,
    settled = 0;
  const less = (a: (typeof heap)[number], b: (typeof heap)[number]) =>
    a.distance < b.distance || (a.distance === b.distance && a.serial < b.serial);
  heapPush(heap, { node: start, distance: 0, serial: serial++ }, less);
  while (heap.length) {
    if (cancelled()) return { settled, incomplete: true, cancelled: true };
    const entry = heapPop(heap, less);
    if (entry.distance !== distance.get(entry.node)) continue;
    if (settled >= maxSettled) return { settled, incomplete: true, cancelled: false };
    settled++;
    if (entry.node === target) {
      const nodes = [target],
        edges: string[] = [];
      let current = target;
      while (current !== start) {
        const prev = previous.get(current)!;
        nodes.push(prev.node);
        edges.push(prev.edge);
        current = prev.node;
      }
      return {
        path: { nodes: nodes.reverse(), edges: edges.reverse(), total: entry.distance },
        settled,
        incomplete: false,
        cancelled: false,
      };
    }
    for (const edge of adjacency.get(entry.node) ?? []) {
      if (!Number.isFinite(edge.weight) || edge.weight < 0)
        throw new RangeError('Dijkstra requires finite nonnegative weights.');
      const next = entry.distance + edge.weight;
      if (!Number.isFinite(next)) throw new RangeError('Route weight overflow.');
      if (next < (distance.get(edge.to) ?? Infinity)) {
        distance.set(edge.to, next);
        previous.set(edge.to, { node: entry.node, edge: edge.edgeId });
        heapPush(heap, { node: edge.to, distance: next, serial: serial++ }, less);
      }
    }
  }
  return { settled, incomplete: false, cancelled: false };
}
/** Deterministic multi-source Dijkstra; ties break by distance, sourceId, then insertion serial. */
export function multiSourceFiniteDijkstra(
  seeds: readonly MultiSourceDijkstraSeed[],
  adjacency: ReadonlyMap<string, readonly WeightedArc[]>,
  maxSettled: number,
  cancelled: () => boolean = () => false,
): MultiSourceDijkstraResult {
  const distance = new Map<string, number>();
  const owner = new Map<string, string>();
  const heap: { node: string; sourceId: string; distance: number; serial: number }[] = [];
  let serial = 0,
    settled = 0;
  const less = (a: (typeof heap)[number], b: (typeof heap)[number]) =>
    a.distance < b.distance ||
    (a.distance === b.distance &&
      (a.sourceId < b.sourceId || (a.sourceId === b.sourceId && a.serial < b.serial)));
  const enqueue = (node: string, sourceId: string, d: number) => {
    const cur = distance.get(node);
    if (cur !== undefined && (d > cur || (d === cur && sourceId >= owner.get(node)!))) return;
    distance.set(node, d);
    owner.set(node, sourceId);
    heapPush(heap, { node, sourceId, distance: d, serial: serial++ }, less);
  };
  for (const seed of seeds) {
    const cost = seed.initialCost ?? 0;
    if (!Number.isFinite(cost) || cost < 0)
      throw new RangeError('Dijkstra requires finite nonnegative seed costs.');
    enqueue(seed.node, seed.sourceId, cost);
  }
  while (heap.length) {
    if (cancelled()) return { owner, distance, settled, incomplete: true, cancelled: true };
    const entry = heapPop(heap, less);
    if (entry.distance !== distance.get(entry.node) || entry.sourceId !== owner.get(entry.node))
      continue;
    if (settled >= maxSettled)
      return { owner, distance, settled, incomplete: true, cancelled: false };
    settled++;
    for (const edge of adjacency.get(entry.node) ?? []) {
      if (!Number.isFinite(edge.weight) || edge.weight < 0)
        throw new RangeError('Dijkstra requires finite nonnegative weights.');
      const next = entry.distance + edge.weight;
      if (!Number.isFinite(next)) throw new RangeError('Route weight overflow.');
      enqueue(edge.to, entry.sourceId, next);
    }
  }
  return { owner, distance, settled, incomplete: false, cancelled: false };
}
