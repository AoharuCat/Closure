/**
 * Deterministic multi-connected-component layout engine for the character graph.
 * Zero `Math.random()`: identical inputs yield byte-identical coordinates.
 */
export const GRAPH_MIN_ZOOM = 0.55;
export const GRAPH_MAX_ZOOM = 2.2;
export const GRAPH_FIT_PADDING = 48;
export const FORCE_ITERATIONS = 80;

export type NodeTier = 'S' | 'A' | 'B' | 'C';
export interface LayoutNodeInput {
  readonly id: string;
  readonly tier?: NodeTier;
  readonly orphan?: boolean;
}
export interface LayoutEdgeInput {
  readonly id: string;
  readonly from: string;
  readonly to: string;
}
export interface LayoutPoint {
  x: number;
  y: number;
}
export interface CardDimensions {
  readonly width: number;
  readonly height: number;
  readonly radius: number;
  readonly avatarSize: number;
}
export interface LayoutBounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  width: number;
  height: number;
}
export interface PartitionedComponents {
  readonly connectedComponents: readonly (readonly string[])[];
  readonly isolatedIds: readonly string[];
}
export interface ComputedGraphLayout {
  readonly positions: Record<string, LayoutPoint>;
  readonly primaryComponentIds: readonly string[];
  readonly isolatedIds: readonly string[];
  readonly visibleNodeIds: readonly string[];
  readonly mainBounds: LayoutBounds | null;
  readonly fullBounds: LayoutBounds | null;
}
export interface ComputedViewport {
  readonly x: number;
  readonly y: number;
  readonly zoom: number;
}

export function getNodeCardSize(tier?: NodeTier): CardDimensions {
  if (tier === 'S') return { width: 196, height: 66, radius: 10, avatarSize: 38 };
  if (tier === 'A') return { width: 190, height: 60, radius: 8, avatarSize: 34 };
  return { width: 170, height: 54, radius: 8, avatarSize: 30 };
}

const tierWeight = (t?: NodeTier) =>
  t === 'S' ? 4 : t === 'A' ? 3 : t === 'B' ? 2 : t === 'C' ? 1 : 0;
const roundCoord = (v: number) => Math.round(v * 10) / 10;

export function partitionGraphComponents(
  nodes: readonly LayoutNodeInput[],
  edges: readonly LayoutEdgeInput[],
): PartitionedComponents {
  const nodeMap = new Map(nodes.map((n) => [n.id, n]));
  const adj = new Map<string, Set<string>>(nodes.map((n) => [n.id, new Set()]));
  for (const e of edges) {
    if (e.from !== e.to && nodeMap.has(e.from) && nodeMap.has(e.to)) {
      adj.get(e.from)!.add(e.to);
      adj.get(e.to)!.add(e.from);
    }
  }
  const visited = new Set<string>();
  const connectedComponents: string[][] = [];
  const isolatedIds: string[] = [];
  for (const start of [...nodeMap.keys()].sort((a, b) => a.localeCompare(b))) {
    if (visited.has(start)) continue;
    visited.add(start);
    if (adj.get(start)!.size === 0) {
      isolatedIds.push(start);
      continue;
    }
    const comp: string[] = [];
    const queue = [start];
    while (queue.length > 0) {
      const curr = queue.shift()!;
      comp.push(curr);
      for (const next of [...adj.get(curr)!].sort((a, b) => a.localeCompare(b))) {
        if (!visited.has(next)) {
          visited.add(next);
          queue.push(next);
        }
      }
    }
    connectedComponents.push(comp.sort((a, b) => a.localeCompare(b)));
  }
  connectedComponents.sort((a, b) => {
    if (b.length !== a.length) return b.length - a.length;
    const wa = a.reduce((s, id) => s + tierWeight(nodeMap.get(id)?.tier), 0);
    const wb = b.reduce((s, id) => s + tierWeight(nodeMap.get(id)?.tier), 0);
    return wb !== wa ? wb - wa : a[0].localeCompare(b[0]);
  });
  isolatedIds.sort(
    (a, b) =>
      tierWeight(nodeMap.get(b)?.tier) - tierWeight(nodeMap.get(a)?.tier) || a.localeCompare(b),
  );
  return { connectedComponents, isolatedIds };
}

function measureBounds(
  ids: readonly string[],
  pos: ReadonlyMap<string, LayoutPoint>,
  nodeMap: ReadonlyMap<string, LayoutNodeInput>,
): LayoutBounds | null {
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const id of ids) {
    const p = pos.get(id);
    if (!p) continue;
    const { width, height } = getNodeCardSize(nodeMap.get(id)?.tier);
    minX = Math.min(minX, p.x - width / 2);
    minY = Math.min(minY, p.y - height / 2);
    maxX = Math.max(maxX, p.x + width / 2);
    maxY = Math.max(maxY, p.y + height / 2);
  }
  return Number.isFinite(minX)
    ? { minX, minY, maxX, maxY, width: maxX - minX, height: maxY - minY }
    : null;
}

function layoutConnectedComponent(
  compIds: readonly string[],
  edges: readonly LayoutEdgeInput[],
  nodeMap: ReadonlyMap<string, LayoutNodeInput>,
): Map<string, LayoutPoint> {
  const idSet = new Set(compIds);
  const degree = new Map(compIds.map((id) => [id, 0]));
  const internalEdges = edges.filter(
    (e) => e.from !== e.to && idSet.has(e.from) && idSet.has(e.to),
  );
  for (const e of internalEdges) {
    degree.set(e.from, (degree.get(e.from) ?? 0) + 1);
    degree.set(e.to, (degree.get(e.to) ?? 0) + 1);
  }
  const ranked = [...compIds].sort(
    (a, b) =>
      tierWeight(nodeMap.get(b)?.tier) - tierWeight(nodeMap.get(a)?.tier) ||
      (degree.get(b) ?? 0) - (degree.get(a) ?? 0) ||
      a.localeCompare(b),
  );
  const pos = new Map<string, LayoutPoint>();
  const n = ranked.length;
  if (n === 1) {
    pos.set(ranked[0], { x: 0, y: 0 });
    return pos;
  }
  if (n === 2) {
    pos.set(ranked[0], { x: -202, y: 0 });
    pos.set(ranked[1], { x: 202, y: 0 });
    return pos;
  }
  // Compact balanced 2D cluster layouts for small connected groups (3-6 nodes):
  // keeps clear horizontal spacing >= 208px for Chinese edge labels while keeping
  // total bounding width <= 600px so 360px drawer-open fit stays >= 0.78 zoom.
  if (n >= 3 && n <= 6) {
    if (n === 3) {
      pos.set(ranked[0], { x: 0, y: -145 });
      pos.set(ranked[1], { x: -202, y: 135 });
      pos.set(ranked[2], { x: 202, y: 135 });
    } else if (n === 4) {
      const hasEdge = (u: string, v: string) =>
        internalEdges.some((e) => (e.from === u && e.to === v) || (e.from === v && e.to === u));
      const directScore =
        (hasEdge(ranked[0], ranked[2]) ? 1 : 0) + (hasEdge(ranked[1], ranked[3]) ? 1 : 0);
      const crossScore =
        (hasEdge(ranked[0], ranked[3]) ? 1 : 0) + (hasEdge(ranked[1], ranked[2]) ? 1 : 0);
      const bottomLeft = crossScore > directScore ? ranked[3] : ranked[2];
      const bottomRight = crossScore > directScore ? ranked[2] : ranked[3];
      pos.set(ranked[0], { x: -202, y: -160 });
      pos.set(ranked[1], { x: 202, y: -160 });
      pos.set(bottomLeft, { x: -202, y: 160 });
      pos.set(bottomRight, { x: 202, y: 160 });
    } else if (n === 5) {
      pos.set(ranked[0], { x: 0, y: -195 });
      pos.set(ranked[1], { x: -218, y: -25 });
      pos.set(ranked[2], { x: 218, y: -25 });
      pos.set(ranked[3], { x: -192, y: 175 });
      pos.set(ranked[4], { x: 192, y: 175 });
    } else {
      pos.set(ranked[0], { x: -185, y: -195 });
      pos.set(ranked[1], { x: 185, y: -195 });
      pos.set(ranked[2], { x: -218, y: 0 });
      pos.set(ranked[3], { x: 218, y: 0 });
      pos.set(ranked[4], { x: -185, y: 195 });
      pos.set(ranked[5], { x: 185, y: 195 });
    }
    const compactBounds = measureBounds(ranked, pos, nodeMap);
    if (compactBounds) {
      const cx = (compactBounds.minX + compactBounds.maxX) / 2;
      const cy = (compactBounds.minY + compactBounds.maxY) / 2;
      for (const p of pos.values()) {
        p.x = roundCoord(p.x - cx);
        p.y = roundCoord(p.y - cy);
      }
    }
    return pos;
  }
  {
    const hubs =
      n >= 7
        ? Math.min(2, ranked.filter((id) => tierWeight(nodeMap.get(id)?.tier) >= 4).length || 1)
        : 1;
    if (hubs === 1) pos.set(ranked[0], { x: 0, y: 0 });
    else for (let i = 0; i < hubs; i++) pos.set(ranked[i], { x: i === 0 ? -190 : 190, y: 0 });
    const rest = ranked.slice(hubs);
    const firstRing = Math.min(6, rest.length);
    rest.forEach((id, idx) => {
      const ring = idx < firstRing ? 0 : 1;
      const count = ring === 0 ? firstRing : rest.length - firstRing;
      const k = ring === 0 ? idx : idx - firstRing;
      const angle =
        -Math.PI / 2 +
        (ring === 1 ? Math.PI / Math.max(1, count) : 0) +
        (2 * Math.PI * k) / Math.max(1, count);
      pos.set(id, {
        x: Math.cos(angle) * ((n <= 5 ? 340 : 370) + ring * 260),
        y: Math.sin(angle) * ((n <= 5 ? 190 : 215) + ring * 170),
      });
    });
  }

  for (let iter = 0; iter < FORCE_ITERATIONS; iter++) {
    const maxStep = Math.max(4, 38 * (1 - iter / (FORCE_ITERATIONS + 12)));
    const disp = new Map(ranked.map((id) => [id, { x: 0, y: 0 }]));
    for (let i = 0; i < n; i++) {
      const a = pos.get(ranked[i])!;
      const da = disp.get(ranked[i])!;
      for (let j = i + 1; j < n; j++) {
        const b = pos.get(ranked[j])!;
        const db = disp.get(ranked[j])!;
        let dx = a.x - b.x;
        let dy = a.y - b.y;
        const distSq = dx * dx + dy * dy;
        const dist = Math.sqrt(Math.max(100, distSq));
        if (Math.abs(dx) < 0.01 && Math.abs(dy) < 0.01) {
          dx = 1;
          dy = 0.5;
        }
        const f = 96_000 / Math.max(2400, distSq);
        da.x += (dx / dist) * f;
        da.y += (dy / dist) * f * 1.1;
        db.x -= (dx / dist) * f;
        db.y -= (dy / dist) * f * 1.1;
      }
    }
    for (const e of internalEdges) {
      const a = pos.get(e.from)!;
      const b = pos.get(e.to)!;
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const dist = Math.max(1, Math.hypot(dx, dy));
      const stretch = (dist - 365) * 0.095;
      disp.get(e.from)!.x += (dx / dist) * stretch;
      disp.get(e.from)!.y += (dy / dist) * stretch;
      disp.get(e.to)!.x -= (dx / dist) * stretch;
      disp.get(e.to)!.y -= (dy / dist) * stretch;
    }
    for (const id of ranked) {
      const p = pos.get(id)!;
      const d = disp.get(id)!;
      const pull = id === ranked[0] ? 0.05 : 0.014;
      d.x -= p.x * pull;
      d.y -= p.y * pull * 1.25;
      const mag = Math.hypot(d.x, d.y);
      if (mag > 0.01) {
        const s = Math.min(maxStep, mag) / mag;
        p.x += d.x * s;
        p.y += d.y * s;
      }
    }
    for (let i = 0; i < n; i++) {
      const sA = getNodeCardSize(nodeMap.get(ranked[i])?.tier);
      const a = pos.get(ranked[i])!;
      for (let j = i + 1; j < n; j++) {
        const sB = getNodeCardSize(nodeMap.get(ranked[j])?.tier);
        const b = pos.get(ranked[j])!;
        const ox = (sA.width + sB.width) / 2 + 150 - Math.abs(a.x - b.x);
        const oy = (sA.height + sB.height) / 2 + 96 - Math.abs(a.y - b.y);
        if (ox > 0 && oy > 0) {
          if (oy < ox) {
            const push = (oy / 2) * (a.y >= b.y ? 1 : -1);
            a.y += push;
            b.y -= push;
          } else {
            const push = (ox / 2) * (a.x >= b.x ? 1 : -1);
            a.x += push;
            b.x -= push;
          }
        }
      }
    }
  }
  const b = measureBounds(ranked, pos, nodeMap);
  if (b) {
    const cx = (b.minX + b.maxX) / 2;
    const cy = (b.minY + b.maxY) / 2;
    for (const p of pos.values()) {
      p.x = roundCoord(p.x - cx);
      p.y = roundCoord(p.y - cy);
    }
  }
  return pos;
}

export function computeDeterministicGraphLayout(
  nodes: readonly LayoutNodeInput[],
  edges: readonly LayoutEdgeInput[],
  options?: { showIsolated?: boolean; savedPositions?: Readonly<Record<string, LayoutPoint>> },
): ComputedGraphLayout {
  const showIsolated = options?.showIsolated ?? false;
  const nodeMap = new Map(nodes.map((n) => [n.id, n]));
  const { connectedComponents, isolatedIds } = partitionGraphComponents(nodes, edges);
  const posMap = new Map<string, LayoutPoint>();
  let mainBounds: LayoutBounds | null = null;
  let cursorX = 0;
  let topY = 0;
  let rowH = 0;
  const gap = 96;

  connectedComponents.forEach((comp, idx) => {
    const compPos = layoutConnectedComponent(comp, edges, nodeMap);
    const b = measureBounds(comp, compPos, nodeMap);
    if (!b) return;
    if (idx === 0) {
      for (const [id, p] of compPos) posMap.set(id, p);
      mainBounds = { ...b };
      cursorX = b.maxX + gap;
      topY = b.minY;
    } else {
      const pW = mainBounds?.width ?? 760;
      if (cursorX - (mainBounds?.minX ?? 0) + b.width > Math.max(960, pW * 1.65)) {
        cursorX = mainBounds?.minX ?? 0;
        topY += Math.max(rowH, mainBounds?.height ?? 0) + gap;
        rowH = 0;
      }
      const dx = cursorX - b.minX;
      const dy = topY - b.minY;
      for (const [id, p] of compPos)
        posMap.set(id, { x: roundCoord(p.x + dx), y: roundCoord(p.y + dy) });
      cursorX += b.width + gap;
      rowH = Math.max(rowH, b.height);
    }
  });

  const connectedIds = connectedComponents.flat();
  const connectedBounds = measureBounds(connectedIds, posMap, nodeMap);
  if (isolatedIds.length > 0) {
    const cols = Math.min(5, Math.max(3, Math.ceil(Math.sqrt(isolatedIds.length))));
    const originX =
      (connectedBounds ? (connectedBounds.minX + connectedBounds.maxX) / 2 : 0) -
      (cols * 224 - 40) / 2;
    const originY = connectedBounds ? connectedBounds.maxY + 88 : 0;
    isolatedIds.forEach((id, idx) => {
      const { width, height } = getNodeCardSize(nodeMap.get(id)?.tier);
      posMap.set(id, {
        x: roundCoord(originX + (idx % cols) * 224 + width / 2),
        y: roundCoord(originY + Math.floor(idx / cols) * 100 + height / 2),
      });
    });
  }
  for (const [id, p] of Object.entries(options?.savedPositions ?? {})) {
    if (posMap.has(id) && Number.isFinite(p.x) && Number.isFinite(p.y)) {
      posMap.set(id, { x: roundCoord(p.x), y: roundCoord(p.y) });
    }
  }
  const positions: Record<string, LayoutPoint> = {};
  for (const [id, p] of posMap) positions[id] = p;
  const visibleNodeIds =
    connectedComponents.length === 0 || showIsolated
      ? [...connectedIds, ...isolatedIds]
      : [...connectedIds];
  const fullBounds = measureBounds(visibleNodeIds, posMap, nodeMap);
  return {
    positions,
    primaryComponentIds: connectedComponents[0] ?? [],
    isolatedIds,
    visibleNodeIds,
    mainBounds: connectedComponents.length > 0 ? connectedBounds : fullBounds,
    fullBounds,
  };
}

export function computeFitViewport(
  bounds: LayoutBounds | null,
  containerWidth: number,
  containerHeight: number,
  padding = GRAPH_FIT_PADDING,
  minZoom = GRAPH_MIN_ZOOM,
  maxZoom = GRAPH_MAX_ZOOM,
  bottomInset = 0,
): ComputedViewport {
  if (!bounds || containerWidth <= 0 || containerHeight <= 0) return { x: 0, y: 0, zoom: 1 };
  const availH = Math.max(120, containerHeight - padding * 2 - bottomInset);
  const rawZoom = Math.min(
    Math.max(120, containerWidth - padding * 2) / Math.max(1, bounds.width),
    availH / Math.max(1, bounds.height),
    1.15,
  );
  const zoom = Math.max(minZoom, Math.min(maxZoom, Math.round(rawZoom * 1000) / 1000));
  const centerY = (containerHeight - bottomInset) / 2;
  return {
    x: roundCoord(containerWidth / 2 - ((bounds.minX + bounds.maxX) / 2) * zoom),
    y: roundCoord(centerY - ((bounds.minY + bounds.maxY) / 2) * zoom),
    zoom,
  };
}

export function computeOneHopNeighborhood(
  focusNodeId: string | null,
  edges: readonly LayoutEdgeInput[],
): { nodeIds: Set<string>; edgeIds: Set<string> } {
  const nodeIds = new Set<string>();
  const edgeIds = new Set<string>();
  if (!focusNodeId) return { nodeIds, edgeIds };
  nodeIds.add(focusNodeId);
  for (const e of edges) {
    if (e.from === focusNodeId || e.to === focusNodeId) {
      edgeIds.add(e.id);
      nodeIds.add(e.from);
      nodeIds.add(e.to);
    }
  }
  return { nodeIds, edgeIds };
}
