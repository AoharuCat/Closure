import { multiSourceFiniteDijkstra, type WeightedArc } from './geography-dijkstra';
import { finitePoint, validateGeometry, type Polygon2, type Terrain2 } from './geometry';
import type { Bounds2, Point2 } from './types';

export interface PriorityFloodOptions {
  waterLevel: number;
  epsilon?: number;
}
export interface PriorityFloodResult {
  filledValues: number[];
  filledCellCount: number;
  maxFillDepth: number;
}
export interface NaturalRegionInput {
  width: number;
  height: number;
  origin: Point2;
  cellSize: number;
  values: readonly number[];
  waterLevel: number;
  riverCells: ReadonlySet<number>;
  regionCount: number;
  seedCells: readonly { regionIndex: number; cellIndex: number }[];
  slopeCost: number;
  riverCrossingPenalty?: number;
  oceanPenalty?: number;
  localBounds?: Bounds2;
  cancelled?: () => boolean;
}
export interface NaturalRegionBand {
  regionIndex: number;
  cellIndices: number[];
  polygon: Polygon2;
}
export interface TerrainBrushStrokeOptions {
  center: Point2;
  radius: number;
  strength: number;
  mode: 'raise' | 'lower' | 'set';
  lockedCellIndices?: readonly number[];
  composeMode?: 'additive' | 'max';
  lockCoast?: boolean;
  waterLevel?: number;
  strokeBaseValues?: readonly number[];
}

const clamp01 = (n: number) => Math.max(0, Math.min(1, n));
const forEach4 = (i: number, w: number, h: number, fn: (j: number) => void) => {
  const x = i % w;
  if (x > 0) fn(i - 1);
  if (x < w - 1) fn(i + 1);
  if (i >= w) fn(i - w);
  if (i < w * (h - 1)) fn(i + w);
};

/** Clean-room Barnes (2014) Priority-Flood+ε using TypedArray min-heap and FIFO pit queue. */
export function priorityFloodFillTerrain(
  values: readonly number[],
  width: number,
  height: number,
  options: PriorityFloodOptions,
): PriorityFloodResult {
  const n = width * height,
    eps = options.epsilon ?? 1e-5,
    wl = options.waterLevel;
  const badDim = !Number.isInteger(width) || !Number.isInteger(height) || width < 2 || height < 2;
  if (
    badDim ||
    values.length !== n ||
    !Number.isFinite(wl) ||
    wl < 0 ||
    wl > 1 ||
    !Number.isFinite(eps) ||
    eps <= 0
  )
    throw new RangeError('Invalid terrain field or priority-flood options.');
  const filled = Float64Array.from(values),
    closed = new Uint8Array(n);
  const hIdx = new Int32Array(n),
    hKey = new Float64Array(n),
    pit = new Int32Array(n);
  let hs = 0,
    ph = 0,
    pt = 0,
    filledCellCount = 0,
    maxFillDepth = 0;
  const lt = (ak: number, ai: number, bk: number, bi: number) => ak < bk || (ak === bk && ai < bi);
  const push = (idx: number, key: number) => {
    let i = hs++;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (!lt(key, idx, hKey[p]!, hIdx[p]!)) break;
      hIdx[i] = hIdx[p]!;
      hKey[i] = hKey[p]!;
      i = p;
    }
    hIdx[i] = idx;
    hKey[i] = key;
  };
  const pop = () => {
    const out = hIdx[0]!;
    if (--hs > 0) {
      const ti = hIdx[hs]!,
        tk = hKey[hs]!;
      let i = 0;
      for (let c = 1; c < hs; i = c, c = i * 2 + 1) {
        if (c + 1 < hs && lt(hKey[c + 1]!, hIdx[c + 1]!, hKey[c]!, hIdx[c]!)) c++;
        if (!lt(hKey[c]!, hIdx[c]!, tk, ti)) break;
        hIdx[i] = hIdx[c]!;
        hKey[i] = hKey[c]!;
      }
      hIdx[i] = ti;
      hKey[i] = tk;
    }
    return out;
  };
  for (let i = 0; i < n; i++) {
    const x = i % width;
    if (x === 0 || x === width - 1 || i < width || i >= n - width || filled[i]! <= wl) {
      closed[i] = 1;
      push(i, filled[i]!);
    }
  }
  while (ph < pt || hs > 0) {
    // Pop global minimum across pit FIFO and open heap to preserve strict monotonic outflow.
    const cur = ph < pt && (hs === 0 || filled[pit[ph]!]! <= hKey[0]!) ? pit[ph++]! : pop();
    const ce = filled[cur]!;
    forEach4(cur, width, height, (ni) => {
      if (closed[ni]) return;
      closed[ni] = 1;
      if (filled[ni]! <= ce) {
        const raised = ce + eps;
        filled[ni] = raised;
        filledCellCount++;
        maxFillDepth = Math.max(maxFillDepth, raised - values[ni]!);
        if (ph === pt || raised >= filled[pit[pt - 1]!]!) pit[pt++] = ni;
        else push(ni, raised);
      } else push(ni, filled[ni]!);
    });
  }
  return { filledValues: Array.from(filled), filledCellCount, maxFillDepth };
}

/** Applies a terrain brush stroke; omitting optional fields preserves exact legacy behavior. */
export function applyTerrainBrushStroke(
  terrain: Terrain2,
  brush: TerrainBrushStrokeOptions,
): Terrain2 {
  const wl = brush.waterLevel ?? terrain.waterLevel ?? 0.35;
  const baseArr = brush.strokeBaseValues;
  const badBase =
    baseArr &&
    (baseArr.length !== terrain.values.length ||
      baseArr.some((v) => !Number.isFinite(v) || v < 0 || v > 1));
  if (
    validateGeometry(terrain).length ||
    !finitePoint(brush.center) ||
    !Number.isFinite(brush.radius) ||
    brush.radius <= 0 ||
    !Number.isFinite(brush.strength) ||
    brush.strength < 0 ||
    brush.strength > 1 ||
    !Number.isFinite(wl) ||
    wl < 0 ||
    wl > 1 ||
    badBase
  )
    throw new RangeError('Invalid terrain brush or source field.');
  const locks = new Set(brush.lockedCellIndices ?? []),
    maxMode = brush.composeMode === 'max',
    coastMin = Math.min(1, wl + 1e-4);
  const values = terrain.values.map((value, index) => {
    if (locks.has(index)) return value;
    const x = terrain.origin.x + ((index % terrain.width) + 0.5) * terrain.cellSize;
    const y = terrain.origin.y + (Math.floor(index / terrain.width) + 0.5) * terrain.cellSize;
    const d = Math.hypot(x - brush.center.x, y - brush.center.y);
    if (d > brush.radius) return value;
    const infl = 1 - d / brush.radius;
    const base = maxMode && baseArr ? baseArr[index]! : value;
    const delta =
      brush.mode === 'set'
        ? (brush.strength - base) * infl
        : infl * brush.strength * (brush.mode === 'raise' ? 1 : -1);
    const raw = clamp01(base + delta);
    const next = !maxMode
      ? raw
      : brush.mode === 'raise' || (brush.mode === 'set' && brush.strength >= base)
        ? Math.max(value, raw)
        : Math.min(value, raw);
    return brush.lockCoast ? (value > wl ? Math.max(next, coastMin) : Math.min(next, wl)) : next;
  });
  return { ...terrain, origin: { ...terrain.origin }, values };
}

/** Traces a single strictly descending river path on `drainage` until water, confluence, or edge. */
export function traceDrainageRiverPath(
  source: number,
  drainage: readonly number[],
  values: readonly number[],
  width: number,
  height: number,
  waterLevel: number,
  riverCells: ReadonlySet<number>,
): { path: number[]; outlet: 'water' | 'confluence' | 'edge' | 'local-sink' } {
  const n = width * height;
  const isBorder = (i: number) =>
    i % width === 0 || i % width === width - 1 || i < width || i >= n - width;
  const path = [source];
  let cur = source;
  while (path.length < n) {
    let best = -1;
    forEach4(cur, width, height, (j) => {
      if (
        best < 0 ||
        drainage[j]! < drainage[best]! ||
        (drainage[j] === drainage[best] && j < best)
      )
        best = j;
    });
    if (best < 0 || drainage[best]! >= drainage[cur]!) break;
    path.push(best);
    if (values[best]! <= waterLevel || riverCells.has(best) || isBorder(best)) break;
    cur = best;
  }
  const mouth = path[path.length - 1]!;
  const outlet =
    values[mouth]! <= waterLevel
      ? 'water'
      : riverCells.has(mouth)
        ? 'confluence'
        : isBorder(mouth)
          ? 'edge'
          : 'local-sink';
  return { path, outlet };
}

/** Largest 4-connected component with interior holes filled and diagonal pinches resolved. */
function simpleComponent(cells: readonly number[], w: number, h: number) {
  const member = new Uint8Array(w * h),
    seen = new Uint8Array(w * h);
  for (const idx of cells) member[idx] = 1;
  let best: number[] = [];
  for (const start of cells) {
    if (seen[start]) continue;
    seen[start] = 1;
    const q = [start];
    for (let head = 0; head < q.length; head++)
      forEach4(q[head]!, w, h, (ni) => {
        if (member[ni] && !seen[ni]) {
          seen[ni] = 1;
          q.push(ni);
        }
      });
    if (q.length > best.length) best = q;
  }
  const mask = new Uint8Array(w * h);
  let minX = w,
    minY = h,
    maxX = 0,
    maxY = 0;
  for (const idx of best) {
    mask[idx] = 1;
    const x = idx % w,
      y = Math.floor(idx / w);
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  const bw = maxX - minX + 3,
    bh = maxY - minY + 3;
  const ext = new Uint8Array(bw * bh),
    eq = [0];
  ext[0] = 1;
  for (let head = 0; head < eq.length; head++)
    forEach4(eq[head]!, bw, bh, (ni) => {
      if (ext[ni]) return;
      const gx = minX - 1 + (ni % bw),
        gy = minY - 1 + Math.floor(ni / bw);
      if (gx >= 0 && gx < w && gy >= 0 && gy < h && mask[gy * w + gx]) return;
      ext[ni] = 1;
      eq.push(ni);
    });
  for (let y = minY; y <= maxY; y++)
    for (let x = minX; x <= maxX; x++)
      if (!mask[y * w + x] && !ext[(y - minY + 1) * bw + (x - minX + 1)]) mask[y * w + x] = 1;
  for (let pass = 0; pass < 8; pass++) {
    let changed = false;
    for (let y = minY; y < maxY; y++)
      for (let x = minX; x < maxX; x++) {
        const i = y * w + x,
          a = mask[i]!,
          b = mask[i + 1]!,
          c = mask[i + w]!,
          d = mask[i + w + 1]!;
        if (a && d && !b && !c) {
          mask[i + 1] = 1;
          changed = true;
        } else if (!a && !d && b && c) {
          mask[i] = 1;
          changed = true;
        }
      }
    if (!changed) break;
  }
  return { mask, minX, minY, maxX, maxY };
}

function traceMaskPolygon(
  cells: readonly number[],
  w: number,
  h: number,
  origin: Point2,
  cs: number,
): Polygon2 {
  const { mask, minX, minY, maxX, maxY } = simpleComponent(cells, w, h);
  const x0 = origin.x + minX * cs,
    y0 = origin.y + minY * cs;
  const x1 = origin.x + (maxX + 1) * cs,
    y1 = origin.y + (maxY + 1) * cs;
  const fallback: Polygon2 = {
    type: 'polygon',
    exterior: [
      { x: x0, y: y0 },
      { x: x1, y: y0 },
      { x: x1, y: y1 },
      { x: x0, y: y1 },
    ],
    holes: [],
  };
  const solid = (x: number, y: number) =>
    x >= 0 && x < w && y >= 0 && y < h && mask[y * w + x] === 1;
  let sx = -1,
    sy = -1;
  for (let y = minY; y <= maxY && sx < 0; y++)
    for (let x = minX; x <= maxX; x++)
      if (solid(x, y)) {
        sx = x;
        sy = y;
        break;
      }
  if (sx < 0) return fallback;
  const dx = [1, 0, -1, 0],
    dy = [0, 1, 0, -1];
  const edge = (vx: number, vy: number, d: number) =>
    d === 0
      ? solid(vx, vy) && !solid(vx, vy - 1)
      : d === 1
        ? solid(vx - 1, vy) && !solid(vx, vy)
        : d === 2
          ? solid(vx - 1, vy - 1) && !solid(vx - 1, vy)
          : solid(vx, vy - 1) && !solid(vx - 1, vy - 1);
  const pts: [number, number][] = [];
  let vx = sx,
    vy = sy,
    dir = 0;
  for (let step = 0; step < (w + 1) * (h + 1) * 4; step++) {
    pts.push([vx, vy]);
    vx += dx[dir]!;
    vy += dy[dir]!;
    if (vx === sx && vy === sy) break;
    const nd = [(dir + 3) % 4, dir, (dir + 1) % 4].find((d) => edge(vx, vy, d));
    if (nd === undefined) return fallback;
    dir = nd;
  }
  if (vx !== sx || vy !== sy || pts.length < 4) return fallback;
  const exterior = pts
    .filter((cur, i) => {
      const p = pts[(i - 1 + pts.length) % pts.length]!,
        q = pts[(i + 1) % pts.length]!;
      return !((p[0] === cur[0] && cur[0] === q[0]) || (p[1] === cur[1] && cur[1] === q[1]));
    })
    .map(([x, y]) => ({ x: origin.x + x * cs, y: origin.y + y * cs }));
  const poly: Polygon2 = { type: 'polygon', exterior, holes: [] };
  return validateGeometry(poly).length === 0 ? poly : fallback;
}

/** Partitions terrain into natural Dijkstra bands using slope, ridges, rivers, and water costs. */
export function buildNaturalTerrainRegions(input: NaturalRegionInput): NaturalRegionBand[] {
  const { width, height, origin, cellSize, values, waterLevel, riverCells, regionCount } = input;
  const n = width * height;
  if (regionCount <= 0 || n === 0 || values.length !== n) return [];
  const riverPen = input.riverCrossingPenalty ?? 6,
    oceanPen = input.oceanPenalty ?? 12;
  const slopeCost = Math.max(0, input.slopeCost),
    local = input.localBounds;
  const inLocal = (i: number, strict: boolean) => {
    if (!local) return true;
    const x0 = origin.x + (i % width) * cellSize,
      y0 = origin.y + Math.floor(i / width) * cellSize;
    return strict
      ? x0 >= local.minX &&
          x0 + cellSize <= local.maxX &&
          y0 >= local.minY &&
          y0 + cellSize <= local.maxY
      : x0 + cellSize * 0.5 >= local.minX &&
          x0 + cellSize * 0.5 <= local.maxX &&
          y0 + cellSize * 0.5 >= local.minY &&
          y0 + cellSize * 0.5 <= local.maxY;
  };
  let eligible = Array.from({ length: n }, (_, i) => i).filter((i) => inLocal(i, true));
  if (!eligible.length && local)
    eligible = Array.from({ length: n }, (_, i) => i).filter((i) => inLocal(i, false));
  if (!eligible.length) return [];
  const eligSet = new Uint8Array(n);
  for (const i of eligible) eligSet[i] = 1;
  const chosen: { regionIndex: number; cellIndex: number }[] = [];
  const usedC = new Set<number>(),
    usedR = new Set<number>();
  for (const s of [...input.seedCells].sort(
    (a, b) => a.regionIndex - b.regionIndex || a.cellIndex - b.cellIndex,
  )) {
    if (
      chosen.length >= regionCount ||
      !eligSet[s.cellIndex] ||
      usedC.has(s.cellIndex) ||
      usedR.has(s.regionIndex)
    )
      continue;
    chosen.push({ regionIndex: chosen.length, cellIndex: s.cellIndex });
    usedC.add(s.cellIndex);
    usedR.add(s.regionIndex);
  }
  const land = eligible.filter((i) => values[i]! > waterLevel),
    pool = land.length ? land : eligible;
  while (chosen.length < regionCount && usedC.size < pool.length) {
    let bestC = -1,
      bestD = -1;
    for (const c of pool) {
      if (usedC.has(c)) continue;
      const cx = c % width,
        cy = Math.floor(c / width);
      const minD = chosen.length
        ? Math.min(
            ...chosen.map(
              (s) =>
                (cx - (s.cellIndex % width)) ** 2 + (cy - Math.floor(s.cellIndex / width)) ** 2,
            ),
          )
        : 0;
      if (minD > bestD || (minD === bestD && (bestC < 0 || c < bestC))) {
        bestD = minD;
        bestC = c;
      }
    }
    if (bestC < 0) break;
    chosen.push({ regionIndex: chosen.length, cellIndex: bestC });
    usedC.add(bestC);
  }
  const adj = new Map<string, WeightedArc[]>();
  for (const i of eligible) {
    const arcs: WeightedArc[] = [];
    forEach4(i, width, height, (j) => {
      if (!eligSet[j]) return;
      arcs.push({
        to: String(j),
        edgeId: `${i}-${j}`,
        weight:
          1 +
          Math.abs(values[i]! - values[j]!) * slopeCost +
          Math.max(0, values[j]! - waterLevel) * 1.5 +
          (riverCells.has(i) || riverCells.has(j) ? riverPen : 0) +
          (values[i]! <= waterLevel || values[j]! <= waterLevel ? oceanPen : 0),
      });
    });
    adj.set(String(i), arcs);
  }
  const res = multiSourceFiniteDijkstra(
    chosen.map((s) => ({
      sourceId: String(s.regionIndex).padStart(6, '0'),
      node: String(s.cellIndex),
    })),
    adj,
    eligible.length,
    input.cancelled,
  );
  if (res.cancelled) return [];
  const buckets = new Map<number, number[]>();
  for (const [node, src] of res.owner) {
    const idx = Number(src),
      list = buckets.get(idx);
    if (list) list.push(Number(node));
    else buckets.set(idx, [Number(node)]);
  }
  return [...buckets.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, cellIndices], regionIndex) => ({
      regionIndex,
      cellIndices: cellIndices.sort((a, b) => a - b),
      polygon: traceMaskPolygon(cellIndices, width, height, origin, cellSize),
    }));
}
