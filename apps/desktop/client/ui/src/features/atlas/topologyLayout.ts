import type {
  AtlasWorkspace,
  MapDocument,
  Point2,
  SpatialObject,
} from '@closure/shared-contracts/atlas';
import { isMapObjectCompatible, ownValue } from '@closure/shared-contracts/atlas';

export type TopologyLayoutAlgorithm = 'force' | 'grid' | 'hierarchy';

export interface TopologyLayoutNode {
  objectId: string;
  title: string;
  kind: SpatialObject['kind'];
  parentObjectId?: string;
  floorId?: string;
  degree: number;
  currentPosition?: Point2;
  pinned?: boolean;
}

export interface TopologyLayoutEdge {
  connectionId: string;
  fromObjectId: string;
  toObjectId: string;
}

export interface TopologyLayoutOptions {
  origin?: Point2;
  spacingX?: number;
  spacingY?: number;
  iterations?: number;
}

export interface CardBox {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

export const DEFAULT_CARD_WIDTH = 156;
export const DEFAULT_CARD_HEIGHT = 60;

/**
 * Returns true when a map should render in Mode B (card network / interior floor plan)
 * rather than Mode A (macro geographic terrain).
 */
export function isTopologyView(workspace: AtlasWorkspace, map?: MapDocument): boolean {
  if (!map) return false;
  if (map.viewKind === 'topology' || map.viewKind === 'floor') return true;
  const domain = ownValue(workspace.domains, map.domainId);
  if (domain?.geometryKind === 'topology') return true;
  // Auto-detect pure logical maps where all features lack explicit geometry.
  const mapFeatures = Object.values(workspace.features).filter((f) => f.mapId === map.mapId);
  if (mapFeatures.length > 0) {
    const anyGeometry = mapFeatures.some((f) => {
      const obj = f.objectId ? ownValue(workspace.objects, f.objectId) : undefined;
      return Boolean(obj?.geometry || f.presentation.geometry || f.presentation.position);
    });
    if (!anyGeometry) return true;
  }
  return false;
}

/** Screen-space card rectangle centered on a projected screen point. */
export function buildCardBox(
  screenCenter: Point2,
  zoom: number,
  baseWidth = DEFAULT_CARD_WIDTH,
  baseHeight = DEFAULT_CARD_HEIGHT,
): CardBox {
  const scale = Math.max(0.68, Math.min(1.25, Math.sqrt(Math.max(0.2, zoom))));
  const width = Math.round(baseWidth * scale);
  const height = Math.round(baseHeight * scale);
  return {
    left: screenCenter.x - width / 2,
    top: screenCenter.y - height / 2,
    right: screenCenter.x + width / 2,
    bottom: screenCenter.y + height / 2,
    width,
    height,
  };
}

/**
 * Computes a clean quadratic Bézier control point between two points.
 * Multiple parallel passages fan symmetrically so labels and lines never collide.
 */
export function computeQuadraticEdgeControlPoint(
  from: Point2,
  to: Point2,
  parallelIndex = 0,
  parallelTotal = 1,
): Point2 {
  const midX = (from.x + to.x) / 2;
  const midY = (from.y + to.y) / 2;
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const length = Math.hypot(dx, dy);
  if (length < 1e-4) return { x: midX, y: midY };
  const nx = -dy / length;
  const ny = dx / length;
  const centerOffset = parallelIndex - (parallelTotal - 1) / 2;
  const curveScale =
    parallelTotal > 1
      ? centerOffset * Math.min(44, Math.max(22, length * 0.16))
      : Math.min(16, length * 0.055);
  return {
    x: midX + nx * curveScale,
    y: midY + ny * curveScale,
  };
}

/** Evaluates a quadratic Bézier curve at t ∈ [0, 1]. */
export function evaluateQuadraticBezier(
  from: Point2,
  control: Point2,
  to: Point2,
  t: number,
): Point2 {
  const u = 1 - t;
  return {
    x: u * u * from.x + 2 * u * t * control.x + t * t * to.x,
    y: u * u * from.y + 2 * u * t * control.y + t * t * to.y,
  };
}

/** Shortest distance from point p to a quadratic Bézier curve (sampled). */
export function pointToQuadraticDistance(
  p: Point2,
  from: Point2,
  control: Point2,
  to: Point2,
  samples = 14,
): number {
  let best = Infinity;
  let prev = from;
  for (let i = 1; i <= samples; i++) {
    const cur = evaluateQuadraticBezier(from, control, to, i / samples);
    const dx = cur.x - prev.x;
    const dy = cur.y - prev.y;
    const lenSq = dx * dx + dy * dy;
    const t =
      lenSq === 0
        ? 0
        : Math.max(0, Math.min(1, ((p.x - prev.x) * dx + (p.y - prev.y) * dy) / lenSq));
    const dist = Math.hypot(p.x - (prev.x + dx * t), p.y - (prev.y + dy * t));
    if (dist < best) best = dist;
    prev = cur;
  }
  return best;
}

function sortedNodes(nodes: readonly TopologyLayoutNode[]): TopologyLayoutNode[] {
  return [...nodes].sort(
    (a, b) =>
      (a.parentObjectId ?? '').localeCompare(b.parentObjectId ?? '') ||
      a.kind.localeCompare(b.kind) ||
      a.title.localeCompare(b.title) ||
      a.objectId.localeCompare(b.objectId),
  );
}

function layoutGrid(
  nodes: readonly TopologyLayoutNode[],
  origin: Point2,
  spacingX: number,
  spacingY: number,
): Record<string, Point2> {
  const ordered = sortedNodes(nodes);
  const cols = Math.max(1, Math.ceil(Math.sqrt(ordered.length)));
  const rows = Math.ceil(ordered.length / cols);
  const offsetX = ((cols - 1) * spacingX) / 2;
  const offsetY = ((rows - 1) * spacingY) / 2;
  const result: Record<string, Point2> = {};
  ordered.forEach((node, index) => {
    const col = index % cols;
    const row = Math.floor(index / cols);
    result[node.objectId] = {
      x: Math.round(origin.x + col * spacingX - offsetX),
      y: Math.round(origin.y + row * spacingY - offsetY),
    };
  });
  return result;
}

function layoutHierarchy(
  nodes: readonly TopologyLayoutNode[],
  edges: readonly TopologyLayoutEdge[],
  origin: Point2,
  spacingX: number,
  spacingY: number,
): Record<string, Point2> {
  const ordered = sortedNodes(nodes);
  const idSet = new Set(ordered.map((n) => n.objectId));
  const adjacency = new Map<string, string[]>();
  const incoming = new Map<string, number>();
  for (const node of ordered) {
    adjacency.set(node.objectId, []);
    incoming.set(node.objectId, 0);
  }
  for (const edge of edges) {
    if (
      !idSet.has(edge.fromObjectId) ||
      !idSet.has(edge.toObjectId) ||
      edge.fromObjectId === edge.toObjectId
    )
      continue;
    adjacency.get(edge.fromObjectId)!.push(edge.toObjectId);
    adjacency.get(edge.toObjectId)!.push(edge.fromObjectId);
    incoming.set(edge.toObjectId, (incoming.get(edge.toObjectId) ?? 0) + 1);
  }

  // Deterministic BFS layers starting from parentless/root or highest-degree nodes.
  const roots = ordered
    .filter((n) => !n.parentObjectId || !idSet.has(n.parentObjectId))
    .sort(
      (a, b) =>
        (incoming.get(a.objectId) ?? 0) - (incoming.get(b.objectId) ?? 0) ||
        b.degree - a.degree ||
        a.objectId.localeCompare(b.objectId),
    );
  const queue: string[] = [];
  const depth = new Map<string, number>();
  const enqueueRoot = (id: string) => {
    if (depth.has(id)) return;
    depth.set(id, 0);
    queue.push(id);
  };
  if (roots.length > 0) enqueueRoot(roots[0]!.objectId);
  const runBfs = () => {
    while (queue.length > 0) {
      const current = queue.shift()!;
      const curDepth = depth.get(current) ?? 0;
      const neighbors = [...new Set(adjacency.get(current) ?? [])].sort();
      for (const next of neighbors) {
        if (!depth.has(next)) {
          depth.set(next, curDepth + 1);
          queue.push(next);
        }
      }
    }
  };
  runBfs();
  for (const node of ordered) {
    if (!depth.has(node.objectId)) {
      const parentDepth = node.parentObjectId ? depth.get(node.parentObjectId) : undefined;
      depth.set(node.objectId, parentDepth !== undefined ? parentDepth + 1 : 0);
      queue.push(node.objectId);
      runBfs();
    }
  }

  const layers = new Map<number, TopologyLayoutNode[]>();
  for (const node of ordered) {
    const level = depth.get(node.objectId) ?? 0;
    const list = layers.get(level) ?? [];
    list.push(node);
    layers.set(level, list);
  }
  const sortedLevels = [...layers.keys()].sort((a, b) => a - b);
  const totalHeight = Math.max(0, sortedLevels.length - 1) * spacingY;
  const result: Record<string, Point2> = {};
  sortedLevels.forEach((level, rowIndex) => {
    const rowNodes = layers.get(level)!;
    const totalWidth = Math.max(0, rowNodes.length - 1) * spacingX;
    rowNodes.forEach((node, colIndex) => {
      result[node.objectId] = {
        x: Math.round(origin.x + colIndex * spacingX - totalWidth / 2),
        y: Math.round(origin.y + rowIndex * spacingY - totalHeight / 2),
      };
    });
  });
  return result;
}

function layoutForce(
  nodes: readonly TopologyLayoutNode[],
  edges: readonly TopologyLayoutEdge[],
  origin: Point2,
  spacingX: number,
  spacingY: number,
  iterations: number,
): Record<string, Point2> {
  const ordered = sortedNodes(nodes);
  const n = ordered.length;
  if (n === 0) return {};
  if (n === 1) return { [ordered[0]!.objectId]: { ...origin } };

  // Deterministic circular/spiral seed so identical inputs always yield identical output.
  const radius = Math.max(spacingX * 0.75, (n * spacingX) / (2 * Math.PI));
  const pos = new Map<string, Point2>();
  ordered.forEach((node, idx) => {
    if (
      node.pinned &&
      node.currentPosition &&
      Number.isFinite(node.currentPosition.x) &&
      Number.isFinite(node.currentPosition.y)
    ) {
      pos.set(node.objectId, { ...node.currentPosition });
    } else {
      const angle = (2 * Math.PI * idx) / n - Math.PI / 2;
      pos.set(node.objectId, {
        x: origin.x + Math.cos(angle) * radius,
        y: origin.y + Math.sin(angle) * radius * 0.78,
      });
    }
  });

  const idSet = new Set(ordered.map((node) => node.objectId));
  const validEdges = edges.filter(
    (e) => idSet.has(e.fromObjectId) && idSet.has(e.toObjectId) && e.fromObjectId !== e.toObjectId,
  );
  const idealDist = Math.max(spacingX, spacingY) * 1.05;
  const minClearX = spacingX * 0.92;
  const minClearY = spacingY * 0.92;

  for (let step = 0; step < iterations; step++) {
    const disp = new Map<string, Point2>();
    for (const node of ordered) disp.set(node.objectId, { x: 0, y: 0 });

    // Pairwise repulsion
    for (let i = 0; i < n; i++) {
      const a = ordered[i]!;
      const pa = pos.get(a.objectId)!;
      for (let j = i + 1; j < n; j++) {
        const b = ordered[j]!;
        const pb = pos.get(b.objectId)!;
        let dx = pa.x - pb.x;
        let dy = pa.y - pb.y;
        let dist = Math.hypot(dx, dy);
        if (dist < 1) {
          const angle = ((i * 31 + j * 17) % 360) * (Math.PI / 180);
          dx = Math.cos(angle);
          dy = Math.sin(angle);
          dist = 1;
        }
        const repulse = (idealDist * idealDist) / dist;
        const fx = (dx / dist) * repulse * 0.35;
        const fy = (dy / dist) * repulse * 0.35;
        disp.get(a.objectId)!.x += fx;
        disp.get(a.objectId)!.y += fy;
        disp.get(b.objectId)!.x -= fx;
        disp.get(b.objectId)!.y -= fy;
      }
    }

    // Spring attraction along edges
    for (const edge of validEdges) {
      const pa = pos.get(edge.fromObjectId)!;
      const pb = pos.get(edge.toObjectId)!;
      const dx = pb.x - pa.x;
      const dy = pb.y - pa.y;
      const dist = Math.max(1, Math.hypot(dx, dy));
      const attract = ((dist * dist) / idealDist) * 0.22;
      const fx = (dx / dist) * attract;
      const fy = (dy / dist) * attract;
      disp.get(edge.fromObjectId)!.x += fx;
      disp.get(edge.fromObjectId)!.y += fy;
      disp.get(edge.toObjectId)!.x -= fx;
      disp.get(edge.toObjectId)!.y -= fy;
    }

    // Gentle gravity toward origin to keep disconnected islands compact
    for (const node of ordered) {
      const p = pos.get(node.objectId)!;
      const d = disp.get(node.objectId)!;
      d.x += (origin.x - p.x) * 0.04;
      d.y += (origin.y - p.y) * 0.04;
    }

    const temperature = Math.max(6, idealDist * 0.45 * (1 - step / iterations));
    for (const node of ordered) {
      if (node.pinned) continue;
      const p = pos.get(node.objectId)!;
      const d = disp.get(node.objectId)!;
      const mag = Math.hypot(d.x, d.y);
      if (mag > 0) {
        const clamped = Math.min(mag, temperature);
        p.x += (d.x / mag) * clamped;
        p.y += (d.y / mag) * clamped;
      }
    }
  }

  // Final box-overlap separation pass so topology cards never overlap each other.
  for (let pass = 0; pass < 12; pass++) {
    let moved = false;
    for (let i = 0; i < n; i++) {
      const a = ordered[i]!;
      const pa = pos.get(a.objectId)!;
      for (let j = i + 1; j < n; j++) {
        const b = ordered[j]!;
        const pb = pos.get(b.objectId)!;
        const dx = pb.x - pa.x;
        const dy = pb.y - pa.y;
        const overlapX = minClearX - Math.abs(dx);
        const overlapY = minClearY - Math.abs(dy);
        if (overlapX > 0 && overlapY > 0) {
          moved = true;
          if (overlapX < overlapY) {
            const push = (overlapX / 2 + 4) * (dx >= 0 ? 1 : -1);
            if (!a.pinned) pa.x -= push;
            if (!b.pinned) pb.x += push;
          } else {
            const push = (overlapY / 2 + 4) * (dy >= 0 ? 1 : -1);
            if (!a.pinned) pa.y -= push;
            if (!b.pinned) pb.y += push;
          }
        }
      }
    }
    if (!moved) break;
  }

  // Re-center around origin
  let sumX = 0;
  let sumY = 0;
  for (const p of pos.values()) {
    sumX += p.x;
    sumY += p.y;
  }
  const shiftX = origin.x - sumX / n;
  const shiftY = origin.y - sumY / n;
  const result: Record<string, Point2> = {};
  for (const node of ordered) {
    const p = pos.get(node.objectId)!;
    result[node.objectId] = node.pinned
      ? { x: Math.round(p.x), y: Math.round(p.y) }
      : { x: Math.round(p.x + shiftX), y: Math.round(p.y + shiftY) };
  }
  return result;
}

/** Deterministic topology layout supporting organic spread ('force'), grid snap ('grid'), and layered flow ('hierarchy'). */
export function computeTopologyLayout(
  nodes: readonly TopologyLayoutNode[],
  edges: readonly TopologyLayoutEdge[],
  algorithm: TopologyLayoutAlgorithm = 'force',
  options?: TopologyLayoutOptions,
): Record<string, Point2> {
  if (nodes.length === 0) return {};
  const origin = options?.origin ?? { x: 0, y: 0 };
  const spacingX = options?.spacingX ?? 220;
  const spacingY = options?.spacingY ?? 124;
  const iterations = options?.iterations ?? 72;

  if (algorithm === 'grid') return layoutGrid(nodes, origin, spacingX, spacingY);
  if (algorithm === 'hierarchy') return layoutHierarchy(nodes, edges, origin, spacingX, spacingY);
  return layoutForce(nodes, edges, origin, spacingX, spacingY, iterations);
}

/**
 * Pure display-only fallback coordinates for topology/floor objects that have no
 * saved geometry or feature presentation position yet.
 */
export function synthesizeTopologyPositionsForItems(
  workspace: AtlasWorkspace,
  mapId: string,
  floorId?: string,
): Record<string, Point2> {
  const map = ownValue(workspace.maps, mapId);
  if (!map) return {};
  const activeFloor = floorId ?? map.floorId;
  const activeFrame = activeFloor
    ? (ownValue(workspace.floors, activeFloor)?.frameId ?? map.frameId)
    : map.frameId;
  const features = Object.values(workspace.features).filter((feature) => {
    const layer = ownValue(workspace.layers, feature.layerId);
    const object = feature.objectId ? ownValue(workspace.objects, feature.objectId) : undefined;
    return (
      feature.mapId === mapId &&
      layer?.mapId === mapId &&
      layer.visible &&
      !feature.presentation.hidden &&
      ((!object && (feature.floorId ?? map.floorId) === activeFloor) ||
        (object &&
          isMapObjectCompatible(map, object, workspace) &&
          object.floorId === activeFloor &&
          (!activeFrame ||
            (object.frameId ??
              (object.floorId
                ? ownValue(workspace.floors, object.floorId)?.frameId
                : undefined)) === activeFrame)))
    );
  });

  const nodes: TopologyLayoutNode[] = [];
  const degreeMap = new Map<string, number>();
  const edges: TopologyLayoutEdge[] = [];
  for (const conn of Object.values(workspace.connections)) {
    if (conn.destination.kind !== 'object') continue;
    edges.push({
      connectionId: conn.connectionId,
      fromObjectId: conn.from.objectId,
      toObjectId: conn.destination.objectId,
    });
    degreeMap.set(conn.from.objectId, (degreeMap.get(conn.from.objectId) ?? 0) + 1);
    degreeMap.set(conn.destination.objectId, (degreeMap.get(conn.destination.objectId) ?? 0) + 1);
  }

  let needsSynthesis = false;
  for (const feature of features) {
    const obj = feature.objectId ? ownValue(workspace.objects, feature.objectId) : undefined;
    if (!obj) continue;
    const explicit =
      obj.geometry?.type === 'point' ? obj.geometry.point : feature.presentation.position;
    if (!obj.geometry && !feature.presentation.geometry && !feature.presentation.position) {
      needsSynthesis = true;
    }
    nodes.push({
      objectId: obj.objectId,
      title: obj.title,
      kind: obj.kind,
      parentObjectId: obj.parentObjectId,
      floorId: obj.floorId,
      degree: degreeMap.get(obj.objectId) ?? 0,
      currentPosition: explicit,
      pinned: Boolean(explicit),
    });
  }
  if (!needsSynthesis) return {};
  return computeTopologyLayout(nodes, edges, 'force');
}

/**
 * Computes non-overlapping placement positions along the right edge of existing map nodes
 * for "arrange unmapped places along canvas edge".
 */
export function computeEdgePlacementPositions(
  existingPositions: readonly Point2[],
  count: number,
  options?: { spacingX?: number; spacingY?: number; marginX?: number },
): Point2[] {
  if (count <= 0) return [];
  const spacingX = options?.spacingX ?? 210;
  const spacingY = options?.spacingY ?? 112;
  const marginX = options?.marginX ?? 240;

  if (existingPositions.length === 0) {
    const cols = Math.max(1, Math.ceil(Math.sqrt(count)));
    return Array.from({ length: count }, (_, idx) => ({
      x: Math.round((idx % cols) * spacingX),
      y: Math.round(Math.floor(idx / cols) * spacingY),
    }));
  }

  const maxX = Math.max(...existingPositions.map((p) => p.x));
  const minY = Math.min(...existingPositions.map((p) => p.y));
  const maxY = Math.max(...existingPositions.map((p) => p.y));
  const centerY = (minY + maxY) / 2;
  const perColumn = Math.max(4, Math.min(6, Math.ceil(Math.sqrt(count * 1.5))));
  const startX = Math.round(maxX + marginX);

  return Array.from({ length: count }, (_, idx) => {
    const col = Math.floor(idx / perColumn);
    const row = idx % perColumn;
    const rowsInCol = Math.min(perColumn, count - col * perColumn);
    const colStartY = centerY - ((rowsInCol - 1) * spacingY) / 2;
    return {
      x: Math.round(startX + col * spacingX),
      y: Math.round(colStartY + row * spacingY),
    };
  });
}
