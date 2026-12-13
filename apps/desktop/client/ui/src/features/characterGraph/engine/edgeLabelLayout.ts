import type { CanvasEdge, CanvasEdgeTrackStyle, Point } from './cytoscapeAdapter';

const NODE_WIDTH = 152;
const NODE_HEIGHT = 54;
const OBSTACLE_DETECT_PAD_X = 10;
const OBSTACLE_DETECT_PAD_Y = 10;
const OBSTACLE_CURVE_MARGIN = 22;
const OBSTACLE_LABEL_MARGIN = 16;
const MIN_OBSTACLE_CP_DIST = 88;
const MAX_OBSTACLE_CP_DIST = 320;
const PARALLEL_STEP_PAIR = 144;
const PARALLEL_STEP_MULTI_SPAN = 240;
const PARALLEL_STEP_MIN = 96;
const MAX_LABEL_TEXT_WIDTH = 118;
const MIN_LABEL_GAP_X = 10;
const MIN_LABEL_GAP_Y = 12;
const TARGET_VERTICAL_STAGGER_PADDING = 6;
const MIN_CONTROL_WEIGHT = 0.22;
const MAX_CONTROL_WEIGHT = 0.78;
const MAX_COLLISION_PASSES = 24;

export interface EdgeLabelBox {
  edgeId: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface EdgeCurveAndLabelLayout {
  edgeId: string;
  parallelCount: number;
  /** 1 when the edge renders as an `unbundled-bezier` (parallel bundle or intermediate-card obstacle avoidance). */
  curved: 0 | 1;
  cpDist: number;
  cpWeight: number;
  hasLabelOffset: 0 | 1;
  labelOffsetX: number;
  labelOffsetY: number;
  /** Exact quadratic Bezier curve midpoint B(0.5) in model coordinates. */
  anchorX: number;
  anchorY: number;
  /** Final resolved label box centered at (anchorX + labelOffsetX, anchorY + labelOffsetY). */
  labelBox: EdgeLabelBox;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function roundTenth(value: number): number {
  if (Math.abs(value) < 0.05) return 0;
  return Math.round(value * 10) / 10;
}

/**
 * Estimates the rendered Cytoscape edge label pill bounding box matching
 * `buildCytoscapeStylesheet` (`font-size: 12`, `text-max-width: 112px`, padding + border).
 */
export function estimateEdgeLabelSize(
  label: string,
  trackStyle?: CanvasEdgeTrackStyle,
): { width: number; height: number } {
  const trimmed = label.trim();
  if (!trimmed) return { width: 0, height: 0 };

  let rawWidth = 0;
  for (const ch of trimmed) {
    const code = ch.codePointAt(0) ?? 0;
    rawWidth += code > 0x2e7f ? 12.5 : 7.2;
  }

  const hasBoldPill = trackStyle === 'actual_tension' || trackStyle === 'undercurrent_dotted';
  const hasBorderedPill =
    hasBoldPill || trackStyle === 'belief_dashed' || trackStyle === 'belief_lag';
  const padPerSide = hasBoldPill ? 5 : hasBorderedPill ? 4 : 3;

  return {
    width: Math.ceil(Math.min(MAX_LABEL_TEXT_WIDTH, rawWidth) + padPerSide * 2),
    height: hasBorderedPill ? 26 : 24,
  };
}

function intersectNodeRect(from: Point, to: Point): { start: Point; end: Point } {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  if (Math.abs(dx) < 1e-6 && Math.abs(dy) < 1e-6) {
    return { start: { ...from }, end: { ...to } };
  }
  const tx = Math.abs(dx) > 1e-6 ? NODE_WIDTH / 2 / Math.abs(dx) : Number.POSITIVE_INFINITY;
  const ty = Math.abs(dy) > 1e-6 ? NODE_HEIGHT / 2 / Math.abs(dy) : Number.POSITIVE_INFINITY;
  const t = Math.min(tx, ty, 0.5);
  return {
    start: { x: from.x + dx * t, y: from.y + dy * t },
    end: { x: to.x - dx * t, y: to.y - dy * t },
  };
}

/**
 * Computes the exact quadratic Bezier midpoint `B(0.5)` produced by Cytoscape's
 * `unbundled-bezier` (`edge-distances: intersection`) for a single control point
 * parameterized by `(cpDist, cpWeight)` relative to `from -> to`.
 */
export function computeQuadraticBezierMidpoint(
  from: Point,
  to: Point,
  cpDist: number,
  cpWeight: number,
): Point {
  const { start, end } = intersectNodeRect(from, to);
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const len = Math.hypot(dx, dy);
  const normalX = len > 1e-6 ? -dy / len : 0;
  const normalY = len > 1e-6 ? dx / len : 0;

  const ctrlX = start.x * (1 - cpWeight) + end.x * cpWeight + normalX * cpDist;
  const ctrlY = start.y * (1 - cpWeight) + end.y * cpWeight + normalY * cpDist;

  return {
    x: 0.25 * start.x + 0.5 * ctrlX + 0.25 * end.x,
    y: 0.25 * start.y + 0.5 * ctrlY + 0.25 * end.y,
  };
}

export function edgeLabelBoxesOverlap(
  a: EdgeLabelBox,
  b: EdgeLabelBox,
  padX = 0,
  padY = 0,
): boolean {
  if (a.width <= 0 || a.height <= 0 || b.width <= 0 || b.height <= 0) return false;
  const overlapX = (a.width + b.width) / 2 + padX - Math.abs(a.x - b.x);
  const overlapY = (a.height + b.height) / 2 + padY - Math.abs(a.y - b.y);
  return overlapX > 0 && overlapY > 0;
}

/**
 * Liang-Barsky slab test checking whether line segment `a -> b` intersects
 * a node card axis-aligned bounding box centered at `nodeCenter`.
 */
export function segmentIntersectsNodeCard(
  a: Point,
  b: Point,
  nodeCenter: Point,
  padX = OBSTACLE_DETECT_PAD_X,
  padY = OBSTACLE_DETECT_PAD_Y,
): boolean {
  const halfW = NODE_WIDTH / 2 + padX;
  const halfH = NODE_HEIGHT / 2 + padY;
  const minX = nodeCenter.x - halfW;
  const maxX = nodeCenter.x + halfW;
  const minY = nodeCenter.y - halfH;
  const maxY = nodeCenter.y + halfH;
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  let tMin = 0;
  let tMax = 1;

  if (Math.abs(dx) < 1e-6) {
    if (a.x < minX || a.x > maxX) return false;
  } else {
    const tx1 = (minX - a.x) / dx;
    const tx2 = (maxX - a.x) / dx;
    tMin = Math.max(tMin, Math.min(tx1, tx2));
    tMax = Math.min(tMax, Math.max(tx1, tx2));
    if (tMin > tMax) return false;
  }

  if (Math.abs(dy) < 1e-6) {
    if (a.y < minY || a.y > maxY) return false;
  } else {
    const ty1 = (minY - a.y) / dy;
    const ty2 = (maxY - a.y) / dy;
    tMin = Math.max(tMin, Math.min(ty1, ty2));
    tMax = Math.min(tMax, Math.max(ty1, ty2));
    if (tMin > tMax) return false;
  }

  return tMax >= 0 && tMin <= 1;
}

function quadraticBezierPoint(start: Point, ctrl: Point, end: Point, t: number): Point {
  const mt = 1 - t;
  return {
    x: mt * mt * start.x + 2 * mt * t * ctrl.x + t * t * end.x,
    y: mt * mt * start.y + 2 * mt * t * ctrl.y + t * t * end.y,
  };
}

function countCurveNodeCollisions(
  start: Point,
  end: Point,
  normalX: number,
  normalY: number,
  cpDist: number,
  cpWeight: number,
  labelSize: { width: number; height: number },
  otherNodes: readonly Point[],
): number {
  if (otherNodes.length === 0) return 0;
  const ctrl: Point = {
    x: start.x * (1 - cpWeight) + end.x * cpWeight + normalX * cpDist,
    y: start.y * (1 - cpWeight) + end.y * cpWeight + normalY * cpDist,
  };
  const samples: Point[] = [];
  const steps = 10;
  for (let i = 0; i <= steps; i += 1) {
    samples.push(quadraticBezierPoint(start, ctrl, end, i / steps));
  }
  const mid = samples[steps / 2];
  const labelBox: EdgeLabelBox = {
    edgeId: '',
    x: mid.x,
    y: mid.y,
    width: labelSize.width,
    height: labelSize.height,
  };

  let hits = 0;
  for (const nodePos of otherNodes) {
    let hit = false;
    for (let i = 0; i < steps; i += 1) {
      if (segmentIntersectsNodeCard(samples[i], samples[i + 1], nodePos, 4, 4)) {
        hit = true;
        break;
      }
    }
    if (
      !hit &&
      labelSize.width > 0 &&
      labelSize.height > 0 &&
      edgeLabelBoxesOverlap(
        labelBox,
        { edgeId: '', x: nodePos.x, y: nodePos.y, width: NODE_WIDTH, height: NODE_HEIGHT },
        8,
        8,
      )
    ) {
      hit = true;
    }
    if (hit) hits += 1;
  }
  return hits;
}

function computeRequiredDistForSide(
  start: Point,
  ux: number,
  uy: number,
  len: number,
  normalX: number,
  normalY: number,
  side: 1 | -1,
  labelSize: { width: number; height: number },
  blockingNodes: readonly Point[],
): number {
  const cardHalfN = (NODE_WIDTH / 2) * Math.abs(normalX) + (NODE_HEIGHT / 2) * Math.abs(normalY);
  const cardHalfU = (NODE_WIDTH / 2) * Math.abs(ux) + (NODE_HEIGHT / 2) * Math.abs(uy);
  const labelHalfN =
    labelSize.width > 0 && labelSize.height > 0
      ? (labelSize.width / 2) * Math.abs(normalX) + (labelSize.height / 2) * Math.abs(normalY)
      : 0;
  const labelHalfU =
    labelSize.width > 0 && labelSize.height > 0
      ? (labelSize.width / 2) * Math.abs(ux) + (labelSize.height / 2) * Math.abs(uy)
      : 0;

  let required = MIN_OBSTACLE_CP_DIST;
  for (const obs of blockingNodes) {
    const relX = obs.x - start.x;
    const relY = obs.y - start.y;
    const tRaw = (relX * ux + relY * uy) / len;
    const tObs = clamp(tRaw, 0.18, 0.82);
    const pN = relX * normalX + relY * normalY;
    const obsOuterOnSide = side * pN + cardHalfN;

    const curveNeed = (obsOuterOnSide + OBSTACLE_CURVE_MARGIN) / (2 * tObs * (1 - tObs));
    if (curveNeed > required) required = curveNeed;

    if (labelHalfN > 0 && Math.abs(tRaw - 0.5) * len < cardHalfU + labelHalfU + 12) {
      const labelNeed = (obsOuterOnSide + labelHalfN + OBSTACLE_LABEL_MARGIN) * 2;
      if (labelNeed > required) required = labelNeed;
    }
  }

  const maxCap = Math.max(MAX_OBSTACLE_CP_DIST, len * 0.75);
  return clamp(required, MIN_OBSTACLE_CP_DIST, maxCap);
}

/**
 * Detects intermediate node cards blocking a straight edge `from -> to` and
 * returns a smooth outward quadratic Bezier control-point distance (`cpDist`)
 * for `cpWeight = 0.5` so both the edge arc and its `t = 0.5` label pill clear
 * all obstructing cards cleanly. Returns `0` when the direct path is clear.
 */
function resolveObstacleAvoidanceCpDist(
  fromPos: Point,
  toPos: Point,
  fromId: string,
  toId: string,
  labelSize: { width: number; height: number },
  nodePositions: ReadonlyMap<string, Point>,
  graphCentroid: Point,
  forcedSide?: 1 | -1,
): number {
  const { start, end } = intersectNodeRect(fromPos, toPos);
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const len = Math.hypot(dx, dy);
  if (len < 1) return 0;

  const ux = dx / len;
  const uy = dy / len;
  const normalX = -uy;
  const normalY = ux;

  const otherNodes: Point[] = [];
  const blockingNodes: Point[] = [];
  for (const [id, pos] of nodePositions) {
    if (id === fromId || id === toId) continue;
    otherNodes.push(pos);
    if (segmentIntersectsNodeCard(start, end, pos)) {
      blockingNodes.push(pos);
    }
  }
  if (blockingNodes.length === 0) return 0;

  const evaluateSide = (side: 1 | -1) => {
    const maxCap = Math.max(MAX_OBSTACLE_CP_DIST, len * 0.75);
    let mag = computeRequiredDistForSide(
      start,
      ux,
      uy,
      len,
      normalX,
      normalY,
      side,
      labelSize,
      blockingNodes,
    );
    let hits = countCurveNodeCollisions(
      start,
      end,
      normalX,
      normalY,
      side * mag,
      0.5,
      labelSize,
      otherNodes,
    );
    for (let attempt = 0; attempt < 3 && hits > 0 && mag < maxCap; attempt += 1) {
      mag = Math.min(maxCap, mag + 28);
      hits = countCurveNodeCollisions(
        start,
        end,
        normalX,
        normalY,
        side * mag,
        0.5,
        labelSize,
        otherNodes,
      );
    }
    return { side, mag, hits };
  };

  if (forcedSide !== undefined) {
    const chosen = evaluateSide(forcedSide);
    return chosen.side * chosen.mag;
  }

  const posCand = evaluateSide(1);
  const negCand = evaluateSide(-1);
  if (posCand.hits !== negCand.hits) {
    const best = posCand.hits < negCand.hits ? posCand : negCand;
    return best.side * best.mag;
  }

  const midX = (start.x + end.x) / 2;
  const midY = (start.y + end.y) / 2;
  const outDot = (midX - graphCentroid.x) * normalX + (midY - graphCentroid.y) * normalY;
  if (Math.abs(outDot) > 2) {
    const best = outDot > 0 ? posCand : negCand;
    return best.side * best.mag;
  }

  if (Math.abs(posCand.mag - negCand.mag) > 8) {
    const best = posCand.mag < negCand.mag ? posCand : negCand;
    return best.side * best.mag;
  }

  // Deterministic tie-breaker when all graph nodes are collinear: prefer bowing downward (horizontal) or rightward (vertical).
  const preferredSide: 1 | -1 =
    Math.abs(normalY) >= Math.abs(normalX) ? (normalY >= 0 ? 1 : -1) : normalX >= 0 ? 1 : -1;
  const best = preferredSide === 1 ? posCand : negCand;
  return best.side * best.mag;
}

interface MutableLabelItem {
  edgeId: string;
  anchorX: number;
  anchorY: number;
  x: number;
  y: number;
  width: number;
  height: number;
  offsetX: number;
  offsetY: number;
  orderIndex: number;
}

/**
 * Computes deterministic `unbundled-bezier` curve geometry and collision-free
 * label offsets for all edges in the graph:
 * 1. Groups bidirectional (`A->B` & `B->A`) and same-direction parallel edges
 *    between the same unordered node pair `{A, B}`.
 * 2. Offsets control points along opposite normal directions AND staggers
 *    `control-point-weights` when the bundle is steep/vertical so each edge
 *    label anchors directly on its own curve apex with vertical separation.
 * 3. Runs a deterministic global AABB collision-resolution pass over all
 *    labeled edges to guarantee zero overlap (with minimum safety padding)
 *    even on short edges or crossing bundles.
 */
export function computeParallelEdgeLabelLayout(
  edges: readonly CanvasEdge[],
  nodePositions: ReadonlyMap<string, Point>,
): ReadonlyMap<string, EdgeCurveAndLabelLayout> {
  const results = new Map<string, EdgeCurveAndLabelLayout>();
  const bundles = new Map<string, Array<{ edge: CanvasEdge; orderIndex: number }>>();

  let centroidX = 0;
  let centroidY = 0;
  let centroidCount = 0;
  for (const pos of nodePositions.values()) {
    centroidX += pos.x;
    centroidY += pos.y;
    centroidCount += 1;
  }
  const graphCentroid: Point =
    centroidCount > 0
      ? { x: centroidX / centroidCount, y: centroidY / centroidCount }
      : { x: 0, y: 0 };

  edges.forEach((edge, orderIndex) => {
    if (edge.from === edge.to) {
      const pos = nodePositions.get(edge.from) ?? { x: 0, y: 0 };
      const size = estimateEdgeLabelSize(edge.label, edge.trackStyle);
      results.set(edge.id, {
        edgeId: edge.id,
        parallelCount: 1,
        curved: 0,
        cpDist: 0,
        cpWeight: 0.5,
        hasLabelOffset: 0,
        labelOffsetX: 0,
        labelOffsetY: 0,
        anchorX: pos.x,
        anchorY: pos.y,
        labelBox: { edgeId: edge.id, x: pos.x, y: pos.y, width: size.width, height: size.height },
      });
      return;
    }

    const canonA = edge.from < edge.to ? edge.from : edge.to;
    const canonB = edge.from < edge.to ? edge.to : edge.from;
    const key = `${canonA}\u0000${canonB}`;
    const list = bundles.get(key);
    if (list) list.push({ edge, orderIndex });
    else bundles.set(key, [{ edge, orderIndex }]);
  });

  const labeledItems: MutableLabelItem[] = [];

  for (const [, bundle] of bundles) {
    const parallelCount = bundle.length;
    const first = bundle[0].edge;
    const canonA = first.from < first.to ? first.from : first.to;
    const canonB = first.from < first.to ? first.to : first.from;
    const posA = nodePositions.get(canonA) ?? { x: 0, y: 0 };
    const posB = nodePositions.get(canonB) ?? { x: 0, y: 0 };

    const { start: startA, end: endB } = intersectNodeRect(posA, posB);
    const cdx = endB.x - startA.x;
    const cdy = endB.y - startA.y;
    const spanLen = Math.hypot(cdx, cdy);

    const step =
      parallelCount <= 1
        ? 0
        : parallelCount === 2
          ? PARALLEL_STEP_PAIR
          : Math.max(PARALLEL_STEP_MIN, Math.round(PARALLEL_STEP_MULTI_SPAN / (parallelCount - 1)));

    let maxPillW = 0;
    let maxPillH = 0;
    let labeledInBundle = 0;
    for (const { edge } of bundle) {
      const size = estimateEdgeLabelSize(edge.label, edge.trackStyle);
      if (size.width > 0 && size.height > 0) {
        labeledInBundle += 1;
        if (size.width > maxPillW) maxPillW = size.width;
        if (size.height > maxPillH) maxPillH = size.height;
      }
    }

    const normalMidStep = 0.5 * step;
    const normalSepX = spanLen > 1e-6 ? normalMidStep * (Math.abs(cdy) / spanLen) : normalMidStep;
    const normalSepY = spanLen > 1e-6 ? normalMidStep * (Math.abs(cdx) / spanLen) : 0;
    const needX = maxPillW + MIN_LABEL_GAP_X;
    const needY = maxPillH + MIN_LABEL_GAP_Y;

    let perSlotWeightDelta = 0;
    let staggerSign = 1;
    if (
      parallelCount > 1 &&
      labeledInBundle >= 2 &&
      normalSepX < needX &&
      normalSepY < needY &&
      Math.abs(cdy) > 1
    ) {
      const maxAbsSlot = (parallelCount - 1) / 2;
      const remainingY = Math.max(0, needY + TARGET_VERTICAL_STAGGER_PADDING - normalSepY);
      const maxWeightSpan = Math.min(0.5 - MIN_CONTROL_WEIGHT, MAX_CONTROL_WEIGHT - 0.5);
      perSlotWeightDelta = Math.min(maxWeightSpan / maxAbsSlot, (2 * remainingY) / Math.abs(cdy));
      // Reinforce normal Y separation on steep diagonals; on pure verticals put left curve upper & right curve lower.
      staggerSign = Math.abs(cdx) > 1 ? Math.sign(cdx * cdy) || 1 : -1;
    }

    bundle.forEach(({ edge, orderIndex }, idx) => {
      const slot = parallelCount > 1 ? idx - (parallelCount - 1) / 2 : 0;
      const canonDist = parallelCount > 1 ? slot * step : 0;
      const canonWeight =
        parallelCount > 1
          ? clamp(
              0.5 + staggerSign * slot * perSlotWeightDelta,
              MIN_CONTROL_WEIGHT,
              MAX_CONTROL_WEIGHT,
            )
          : 0.5;

      const isReversed = edge.from !== canonA;
      let cpDist = isReversed ? -canonDist : canonDist;
      const cpWeight = isReversed ? 1 - canonWeight : canonWeight;

      const edgeFromPos = nodePositions.get(edge.from) ?? { x: 0, y: 0 };
      const edgeToPos = nodePositions.get(edge.to) ?? { x: 0, y: 0 };
      const size = estimateEdgeLabelSize(edge.label, edge.trackStyle);

      if (parallelCount === 1) {
        const obstacleDist = resolveObstacleAvoidanceCpDist(
          edgeFromPos,
          edgeToPos,
          edge.from,
          edge.to,
          size,
          nodePositions,
          graphCentroid,
        );
        if (obstacleDist !== 0) {
          cpDist = obstacleDist;
        }
      } else {
        const side: 1 | -1 = cpDist >= 0 ? 1 : -1;
        const obstacleDist = resolveObstacleAvoidanceCpDist(
          edgeFromPos,
          edgeToPos,
          edge.from,
          edge.to,
          size,
          nodePositions,
          graphCentroid,
          side,
        );
        if (obstacleDist !== 0 && Math.abs(obstacleDist) > Math.abs(cpDist)) {
          cpDist = obstacleDist;
        }
      }

      const curved: 0 | 1 = parallelCount > 1 || Math.abs(cpDist) >= 0.05 ? 1 : 0;
      const normalizedCpDist = Math.abs(cpDist) < 0.05 ? 0 : Math.round(cpDist * 100) / 100;
      const anchor = computeQuadraticBezierMidpoint(
        edgeFromPos,
        edgeToPos,
        normalizedCpDist,
        cpWeight,
      );

      const layout: EdgeCurveAndLabelLayout = {
        edgeId: edge.id,
        parallelCount,
        curved,
        cpDist: normalizedCpDist,
        cpWeight: Math.round(cpWeight * 1000) / 1000,
        hasLabelOffset: 0,
        labelOffsetX: 0,
        labelOffsetY: 0,
        anchorX: anchor.x,
        anchorY: anchor.y,
        labelBox: {
          edgeId: edge.id,
          x: anchor.x,
          y: anchor.y,
          width: size.width,
          height: size.height,
        },
      };
      results.set(edge.id, layout);

      if (size.width > 0 && size.height > 0) {
        labeledItems.push({
          edgeId: edge.id,
          anchorX: anchor.x,
          anchorY: anchor.y,
          x: anchor.x,
          y: anchor.y,
          width: size.width,
          height: size.height,
          offsetX: 0,
          offsetY: 0,
          orderIndex,
        });
      }
    });
  }

  // Deterministic global AABB collision resolution pass (Y-axis displacement preserves curve X association)
  labeledItems.sort(
    (a, b) =>
      a.anchorY - b.anchorY ||
      a.anchorX - b.anchorX ||
      a.orderIndex - b.orderIndex ||
      a.edgeId.localeCompare(b.edgeId),
  );

  for (let pass = 0; pass < MAX_COLLISION_PASSES; pass += 1) {
    let moved = false;
    for (let i = 0; i < labeledItems.length; i += 1) {
      const a = labeledItems[i];
      for (let j = i + 1; j < labeledItems.length; j += 1) {
        const b = labeledItems[j];
        const overlapX = (a.width + b.width) / 2 + MIN_LABEL_GAP_X - Math.abs(a.x - b.x);
        const overlapY = (a.height + b.height) / 2 + MIN_LABEL_GAP_Y - Math.abs(a.y - b.y);
        if (overlapX <= 0 || overlapY <= 0) continue;

        const dir = a.y < b.y - 0.01 ? -1 : b.y < a.y - 0.01 ? 1 : -1;
        const shift = overlapY / 2 + 0.5;
        a.y += dir * shift;
        a.offsetY += dir * shift;
        b.y -= dir * shift;
        b.offsetY -= dir * shift;
        moved = true;
      }
    }
    if (!moved) break;
  }

  for (const item of labeledItems) {
    const existing = results.get(item.edgeId);
    if (!existing) continue;
    const labelOffsetX = roundTenth(item.offsetX);
    const labelOffsetY = roundTenth(item.offsetY);
    const hasLabelOffset: 0 | 1 = labelOffsetX !== 0 || labelOffsetY !== 0 ? 1 : 0;
    results.set(item.edgeId, {
      ...existing,
      hasLabelOffset,
      labelOffsetX,
      labelOffsetY,
      labelBox: {
        edgeId: item.edgeId,
        x: existing.anchorX + labelOffsetX,
        y: existing.anchorY + labelOffsetY,
        width: item.width,
        height: item.height,
      },
    });
  }

  return results;
}
