import { isFiniteAtlasImagePlane, validateGeometry, type Terrain2 } from './geometry';
import type { BaseImagePlacementV1 } from './types';

export interface ExtractBaseImageTerrainInput {
  rgba: Uint8Array | Uint8ClampedArray;
  width: number;
  height: number;
  targetMaxDimension?: number;
  placement?: Pick<BaseImagePlacementV1, 'origin' | 'xAxis' | 'yAxis'>;
  waterLevel?: number;
  imageModeOverride?: 'auto' | 'color' | 'grayscale';
}

export interface BaseImageTerrainExtractionResult {
  terrain: Terrain2;
  barrierMask: Uint8Array;
  landMask: Uint8Array;
  detectedMode: 'color' | 'grayscale';
  parchmentBorderStrippedCells: number;
  textNoiseSuppressedCells: number;
  preservedMicroFeatures: number;
  waterRatio: number;
  barrierRatio: number;
}

const INF = 1e20;
const clamp01 = (v: number) => Math.max(0, Math.min(1, v));
const lumaOf = (r: number, g: number, b: number) => 0.299 * r + 0.587 * g + 0.114 * b;

/** Clean-room 1D parabolic lower-envelope distance transform (Felzenszwalb & Huttenlocher 2012). */
function edt1D(f: Float64Array, n: number, out: Float64Array, v: Int32Array, z: Float64Array) {
  let k = 0;
  v[0] = 0;
  z[0] = -INF;
  z[1] = INF;
  for (let q = 1; q < n; q++) {
    let s = (f[q]! + q * q - (f[v[k]!]! + v[k]! * v[k]!)) / (2 * q - 2 * v[k]!);
    while (k > 0 && s <= z[k]!) {
      k--;
      s = (f[q]! + q * q - (f[v[k]!]! + v[k]! * v[k]!)) / (2 * q - 2 * v[k]!);
    }
    if (s <= z[k]!) {
      v[0] = q;
      z[1] = INF;
    } else {
      k++;
      v[k] = q;
      z[k] = s;
      z[k + 1] = INF;
    }
  }
  k = 0;
  for (let q = 0; q < n; q++) {
    while (z[k + 1]! < q) k++;
    const d = q - v[k]!;
    out[q] = d * d + f[v[k]!]!;
  }
}

/** Exact O(W*H) 2D squared Euclidean distance transform to cells matching `foregroundValue`. */
export function squaredEuclideanDistanceTransform2D(
  binaryMask: Uint8Array,
  width: number,
  height: number,
  foregroundValue: 0 | 1 = 1,
): Float32Array {
  const n = width * height;
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < 1 ||
    height < 1 ||
    binaryMask.length !== n
  ) {
    throw new RangeError('Invalid binary mask or dimensions for EDT.');
  }
  const out = new Float32Array(n);
  let hasFg = false;
  for (let i = 0; i < n; i++) {
    if (binaryMask[i] === foregroundValue) {
      hasFg = true;
      break;
    }
  }
  if (!hasFg) {
    out.fill(Infinity);
    return out;
  }
  const grid = new Float64Array(n);
  for (let i = 0; i < n; i++) grid[i] = binaryMask[i] === foregroundValue ? 0 : INF;
  const maxDim = Math.max(width, height);
  const f = new Float64Array(maxDim),
    d = new Float64Array(maxDim),
    v = new Int32Array(maxDim),
    z = new Float64Array(maxDim + 1);
  // Pass 1: columns
  for (let x = 0; x < width; x++) {
    for (let y = 0; y < height; y++) f[y] = grid[y * width + x]!;
    edt1D(f, height, d, v, z);
    for (let y = 0; y < height; y++) grid[y * width + x] = d[y]!;
  }
  // Pass 2: rows
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) f[x] = grid[row + x]!;
    edt1D(f, width, d, v, z);
    for (let x = 0; x < width; x++) out[row + x] = d[x]!;
  }
  return out;
}

function downsampleRgba(
  rgba: Uint8Array | Uint8ClampedArray,
  srcW: number,
  srcH: number,
  maxDim: number,
) {
  const scale = Math.max(srcW, srcH) > maxDim ? maxDim / Math.max(srcW, srcH) : 1;
  const gw = Math.max(2, Math.round(srcW * scale));
  const gh = Math.max(2, Math.round(srcH * scale));
  const gn = gw * gh;
  const r = new Float32Array(gn),
    g = new Float32Array(gn),
    b = new Float32Array(gn),
    a = new Float32Array(gn),
    lum = new Float32Array(gn);
  for (let gy = 0; gy < gh; gy++) {
    const y0 = Math.floor((gy * srcH) / gh);
    const y1 = Math.max(y0 + 1, Math.floor(((gy + 1) * srcH) / gh));
    for (let gx = 0; gx < gw; gx++) {
      const x0 = Math.floor((gx * srcW) / gw);
      const x1 = Math.max(x0 + 1, Math.floor(((gx + 1) * srcW) / gw));
      let sr = 0,
        sg = 0,
        sb = 0,
        sa = 0,
        cnt = 0;
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const p = (y * srcW + x) * 4;
          sr += rgba[p]!;
          sg += rgba[p + 1]!;
          sb += rgba[p + 2]!;
          sa += rgba[p + 3]!;
          cnt++;
        }
      }
      const i = gy * gw + gx;
      r[i] = sr / cnt;
      g[i] = sg / cnt;
      b[i] = sb / cnt;
      a[i] = sa / cnt;
      lum[i] = lumaOf(r[i]!, g[i]!, b[i]!);
    }
  }
  return { gw, gh, gn, r, g, b, a, lum };
}

function otsuThreshold(lum: Float32Array, skip: Uint8Array): number {
  const hist = new Uint32Array(256);
  let total = 0;
  for (let i = 0; i < lum.length; i++) {
    if (skip[i]) continue;
    hist[Math.max(0, Math.min(255, Math.round(lum[i]!)))]!++;
    total++;
  }
  if (!total) return 128;
  let sum = 0;
  for (let t = 0; t < 256; t++) sum += t * hist[t]!;
  let sumB = 0,
    wB = 0,
    maxVar = -1,
    threshold = 128;
  for (let t = 0; t < 256; t++) {
    wB += hist[t]!;
    if (!wB) continue;
    const wF = total - wB;
    if (!wF) break;
    sumB += t * hist[t]!;
    const mB = sumB / wB;
    const mF = (sum - sumB) / wF;
    const between = wB * wF * (mB - mF) * (mB - mF);
    if (between > maxVar) {
      maxVar = between;
      threshold = t;
    }
  }
  return threshold;
}

function stripParchmentBorders(
  gw: number,
  gh: number,
  r: Float32Array,
  g: Float32Array,
  b: Float32Array,
  a: Float32Array,
) {
  const gn = gw * gh;
  const stripped = new Uint8Array(gn);
  const border: number[] = [];
  for (let i = 0; i < gn; i++) {
    const x = i % gw;
    if (x === 0 || x === gw - 1 || i < gw || i >= gn - gw) border.push(i);
  }
  let br = 0,
    bg = 0,
    bb = 0,
    opaque = 0;
  for (const i of border) {
    if (a[i]! >= 32) {
      br += r[i]!;
      bg += g[i]!;
      bb += b[i]!;
      opaque++;
    }
  }
  const hasOpaque = opaque > 0;
  if (hasOpaque) {
    br /= opaque;
    bg /= opaque;
    bb /= opaque;
  }
  const dist = (i: number) => Math.hypot(r[i]! - br, g[i]! - bg, b[i]! - bb);
  const uniform = hasOpaque
    ? border.filter((i) => a[i]! >= 32 && dist(i) <= 34).length / opaque
    : 0;
  const bl = lumaOf(br, bg, bb);
  const coolBlue = bb - br >= 18 && bb >= 90;
  const paperLike =
    hasOpaque &&
    !coolBlue &&
    uniform >= 0.65 &&
    ((br >= bg - 10 && bg >= bb - 10 && bl >= 145) || bl >= 215 || bl <= 45);
  const q: number[] = [];
  for (const i of border) {
    if (a[i]! < 32 || (paperLike && dist(i) <= 38)) {
      stripped[i] = 1;
      q.push(i);
    }
  }
  let count = q.length;
  for (let head = 0; head < q.length; head++) {
    const cur = q[head]!,
      cx = cur % gw;
    const tryPush = (ni: number) => {
      if (stripped[ni]) return;
      if (a[ni]! < 32 || (paperLike && dist(ni) <= 42)) {
        stripped[ni] = 1;
        q.push(ni);
        count++;
      }
    };
    if (cx > 0) tryPush(cur - 1);
    if (cx < gw - 1) tryPush(cur + 1);
    if (cur >= gw) tryPush(cur - gw);
    if (cur < gn - gw) tryPush(cur + gw);
  }
  return { stripped, count };
}

/** Extracts a valid Terrain2 height field plus land/barrier masks directly from RGBA pixels. */
export function extractTerrainFromBaseImagePixels(
  input: ExtractBaseImageTerrainInput,
): BaseImageTerrainExtractionResult {
  const { rgba, width, height } = input;
  const wl = input.waterLevel ?? 0.35;
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < 2 ||
    height < 2 ||
    rgba.length !== width * height * 4 ||
    !Number.isFinite(wl) ||
    wl <= 0 ||
    wl >= 1
  ) {
    throw new RangeError('Invalid RGBA buffer, image dimensions, or waterLevel.');
  }
  if (input.placement && !isFiniteAtlasImagePlane(input.placement)) {
    throw new RangeError('Invalid base image placement plane.');
  }
  const rawMax = input.targetMaxDimension;
  const safeMax = typeof rawMax === 'number' && Number.isFinite(rawMax) ? rawMax : 64;
  const maxDim = Math.max(8, Math.min(96, Math.round(safeMax)));
  const { gw, gh, gn, r, g, b, a, lum } = downsampleRgba(rgba, width, height, maxDim);

  // Mode detection via chroma ratio across opaque cells.
  let chromaSum = 0,
    colorful = 0,
    opaqueCount = 0;
  for (let i = 0; i < gn; i++) {
    if (a[i]! < 32) continue;
    const ch = Math.max(r[i]!, g[i]!, b[i]!) - Math.min(r[i]!, g[i]!, b[i]!);
    chromaSum += ch;
    if (ch >= 24) colorful++;
    opaqueCount++;
  }
  const detectedMode: 'color' | 'grayscale' =
    input.imageModeOverride && input.imageModeOverride !== 'auto'
      ? input.imageModeOverride
      : opaqueCount > 0 && (colorful / opaqueCount >= 0.08 || chromaSum / opaqueCount >= 18)
        ? 'color'
        : 'grayscale';

  const { stripped, count: parchmentBorderStrippedCells } = stripParchmentBorders(
    gw,
    gh,
    r,
    g,
    b,
    a,
  );
  const grad = new Float32Array(gn);
  for (let y = 0; y < gh; y++) {
    for (let x = 0; x < gw; x++) {
      const i = y * gw + x,
        l0 = lum[i]!;
      let mg = 0;
      if (x > 0) mg = Math.max(mg, Math.abs(l0 - lum[i - 1]!));
      if (x < gw - 1) mg = Math.max(mg, Math.abs(l0 - lum[i + 1]!));
      if (y > 0) mg = Math.max(mg, Math.abs(l0 - lum[i - gw]!));
      if (y < gh - 1) mg = Math.max(mg, Math.abs(l0 - lum[i + gw]!));
      grad[i] = mg;
    }
  }

  const landMask = new Uint8Array(gn);
  const barrierMask = new Uint8Array(gn);
  const otsu = otsuThreshold(lum, stripped);
  let outerDark = 0,
    outerLight = 0;
  for (let i = 0; i < gn; i++) {
    if (stripped[i]) continue;
    const x = i % gw;
    if (x === 0 || x === gw - 1 || i < gw || i >= gn - gw) {
      if (lum[i]! <= otsu) outerDark++;
      else outerLight++;
    }
  }
  const grayWaterIsDark = outerDark >= outerLight;

  for (let i = 0; i < gn; i++) {
    if (stripped[i] || a[i]! < 32) continue;
    const ch = Math.max(r[i]!, g[i]!, b[i]!) - Math.min(r[i]!, g[i]!, b[i]!);
    const isWater =
      detectedMode === 'color'
        ? b[i]! > r[i]! + 12 && b[i]! >= g[i]! - 12 && b[i]! >= 60
        : grayWaterIsDark
          ? lum[i]! <= otsu
          : lum[i]! > otsu;
    const isInkBarrier =
      (lum[i]! < 72 && grad[i]! >= 40) ||
      (lum[i]! < 48 && ch < 28 && !(detectedMode === 'color' && b[i]! > r[i]! + 12));
    if (isInkBarrier) {
      barrierMask[i] = 1;
      landMask[i] = 1;
    } else if (!isWater) {
      landMask[i] = 1;
    }
  }

  // Suppress dark text specks in ocean while keeping isolated 1px islands and 1px inland lakes.
  const seen = new Uint8Array(gn);
  let textNoiseSuppressedCells = 0,
    preservedMicroFeatures = 0;
  const landComps: number[][] = [];
  for (let i = 0; i < gn; i++) {
    if (!landMask[i] || seen[i]) continue;
    seen[i] = 1;
    const comp = [i];
    for (let h = 0; h < comp.length; h++) {
      const c = comp[h]!,
        cx = c % gw;
      const push = (ni: number) => {
        if (landMask[ni] && !seen[ni]) {
          seen[ni] = 1;
          comp.push(ni);
        }
      };
      if (cx > 0) push(c - 1);
      if (cx < gw - 1) push(c + 1);
      if (c >= gw) push(c - gw);
      if (c < gn - gw) push(c + gw);
    }
    landComps.push(comp);
  }
  const smallComps = landComps.filter((c) => c.length <= 3);
  const smallOwner = new Int32Array(gn).fill(-1);
  smallComps.forEach((comp, cid) => comp.forEach((i) => (smallOwner[i] = cid)));
  smallComps.forEach((comp, cid) => {
    let minL = 255,
      nearSmall = 0;
    for (const idx of comp) {
      if (lum[idx]! < minL) minL = lum[idx]!;
      const cx = idx % gw,
        cy = Math.floor(idx / gw);
      for (let dy = -3; dy <= 3; dy++) {
        for (let dx = -3; dx <= 3; dx++) {
          const nx = cx + dx,
            ny = cy + dy;
          if (nx < 0 || nx >= gw || ny < 0 || ny >= gh) continue;
          const oid = smallOwner[ny * gw + nx]!;
          if (oid >= 0 && oid !== cid) nearSmall++;
        }
      }
    }
    const looksLikeOceanText = (minL < 78 && nearSmall > 0) || (minL < 55 && comp.length <= 2);
    if (looksLikeOceanText) {
      for (const idx of comp) {
        landMask[idx] = 0;
        barrierMask[idx] = 0;
        textNoiseSuppressedCells++;
      }
    } else if (comp.length <= 2) {
      preservedMicroFeatures++;
    }
  });
  for (let y = 1; y < gh - 1; y++) {
    for (let x = 1; x < gw - 1; x++) {
      const i = y * gw + x;
      if (
        !landMask[i] &&
        !stripped[i] &&
        landMask[i - 1] &&
        landMask[i + 1] &&
        landMask[i - gw] &&
        landMask[i + gw]
      ) {
        preservedMicroFeatures++;
      }
    }
  }

  // Exact two-pass EDT maps land interior elevation and bathymetry cleanly into [0, 1].
  const landDistSq = squaredEuclideanDistanceTransform2D(landMask, gw, gh, 0);
  const waterDistSq = squaredEuclideanDistanceTransform2D(landMask, gw, gh, 1);
  let maxLand = 0,
    maxWater = 0,
    waterCount = 0,
    barrierCount = 0;
  for (let i = 0; i < gn; i++) {
    if (landMask[i]) {
      const d = Number.isFinite(landDistSq[i]!) ? Math.sqrt(landDistSq[i]!) : 1;
      if (d > maxLand) maxLand = d;
    } else {
      waterCount++;
      const d = Number.isFinite(waterDistSq[i]!) ? Math.sqrt(waterDistSq[i]!) : 1;
      if (d > maxWater) maxWater = d;
    }
    if (barrierMask[i]) barrierCount++;
  }
  const values = new Array<number>(gn);
  for (let i = 0; i < gn; i++) {
    if (landMask[i]) {
      const d = Number.isFinite(landDistSq[i]!) ? Math.sqrt(landDistSq[i]!) : maxLand;
      const t = maxLand > 0 ? Math.min(1, d / maxLand) : 0.5;
      let h = wl + 0.03 + t * Math.max(0.08, 0.85 - wl - 0.03);
      if (barrierMask[i]) h = Math.max(h, Math.min(1, Math.max(wl + 0.35, 0.82)));
      values[i] = clamp01(h);
    } else {
      const d = Number.isFinite(waterDistSq[i]!) ? Math.sqrt(waterDistSq[i]!) : maxWater;
      const t = maxWater > 0 ? Math.min(1, d / maxWater) : 0.5;
      values[i] = clamp01(wl * (1 - 0.85 * t));
    }
  }
  const cellSize = input.placement
    ? (Math.hypot(input.placement.xAxis.x, input.placement.xAxis.y) / gw +
        Math.hypot(input.placement.yAxis.x, input.placement.yAxis.y) / gh) /
      2
    : 1;
  const origin = input.placement
    ? { x: input.placement.origin.x, y: input.placement.origin.y }
    : { x: 0, y: 0 };
  const terrain: Terrain2 = {
    type: 'terrain',
    width: gw,
    height: gh,
    origin,
    cellSize: Number.isFinite(cellSize) && cellSize > 0 ? cellSize : 1,
    values,
    waterLevel: wl,
  };
  if (validateGeometry(terrain).length) {
    throw new RangeError('Extracted terrain failed deterministic geometry validation.');
  }
  return {
    terrain,
    barrierMask,
    landMask,
    detectedMode,
    parchmentBorderStrippedCells,
    textNoiseSuppressedCells,
    preservedMicroFeatures,
    waterRatio: waterCount / gn,
    barrierRatio: barrierCount / gn,
  };
}
