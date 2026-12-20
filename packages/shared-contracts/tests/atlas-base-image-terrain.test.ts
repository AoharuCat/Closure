import { describe, expect, it } from 'vitest';
import {
  extractTerrainFromBaseImagePixels,
  squaredEuclideanDistanceTransform2D,
} from '../src/atlas/base-image-terrain';
import { validateGeometry } from '../src/atlas/geometry';

function makeRgba(
  w: number,
  h: number,
  paint: (x: number, y: number) => [number, number, number, number],
): Uint8ClampedArray {
  const buf = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const [r, g, b, a] = paint(x, y);
      const i = (y * w + x) * 4;
      buf[i] = r;
      buf[i + 1] = g;
      buf[i + 2] = b;
      buf[i + 3] = a;
    }
  }
  return buf;
}

describe('B4: squaredEuclideanDistanceTransform2D (Felzenszwalb-Huttenlocher 2012)', () => {
  it('matches brute-force exact squared Euclidean distances on a non-trivial binary grid', () => {
    const w = 13,
      h = 9;
    const mask = new Uint8Array(w * h);
    const pts = [
      [0, 0],
      [6, 4],
      [12, 8],
      [3, 7],
      [10, 1],
    ];
    for (const [x, y] of pts) mask[y! * w + x!] = 1;
    const edt = squaredEuclideanDistanceTransform2D(mask, w, h, 1);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const expected = Math.min(...pts.map(([px, py]) => (x - px!) ** 2 + (y - py!) ** 2));
        expect(edt[y * w + x]).toBe(expected);
      }
    }
  });

  it('returns Infinity when no foreground cells exist and rejects mismatched buffer sizes', () => {
    const empty = new Uint8Array(12);
    const res = squaredEuclideanDistanceTransform2D(empty, 4, 3, 1);
    expect(Array.from(res).every((v) => v === Infinity)).toBe(true);
    expect(() => squaredEuclideanDistanceTransform2D(empty, 4, 4, 1)).toThrow(RangeError);
  });
});

describe('B4: extractTerrainFromBaseImagePixels', () => {
  it('validates RGBA length and downsamples images exceeding targetMaxDimension <= 96', () => {
    expect(() =>
      extractTerrainFromBaseImagePixels({ rgba: new Uint8Array(10), width: 4, height: 4 }),
    ).toThrow(RangeError);
    const big = makeRgba(128, 128, (x, y) =>
      x > 40 && x < 90 && y > 40 && y < 90 ? [95, 165, 80, 255] : [35, 95, 185, 255],
    );
    const result = extractTerrainFromBaseImagePixels({
      rgba: big,
      width: 128,
      height: 128,
      targetMaxDimension: 120,
      placement: { origin: { x: 10, y: 20 }, xAxis: { x: 192, y: 0 }, yAxis: { x: 0, y: 192 } },
    });
    expect(result.detectedMode).toBe('color');
    expect(Math.max(result.terrain.width, result.terrain.height)).toBeLessThanOrEqual(96);
    expect(result.terrain.origin).toEqual({ x: 10, y: 20 });
    expect(result.terrain.cellSize).toBeCloseTo(2, 5);
    expect(validateGeometry(result.terrain)).toEqual([]);
  });

  it('strips parchment outer border, suppresses dark ocean text specks, and preserves 1px island & lake', () => {
    const w = 32,
      h = 32;
    const rgba = makeRgba(w, h, (x, y) => {
      // 2px outer parchment frame
      if (x < 2 || x >= w - 2 || y < 2 || y >= h - 2) return [236, 224, 198, 255];
      // Ocean text specks (clustered tiny dark ink letters in ocean)
      if ((y === 6 && (x === 6 || x === 9 || x === 12)) || (y === 8 && (x === 7 || x === 10)))
        return [28, 26, 24, 255];
      // Isolated 1px green micro-island in bottom-left ocean
      if (x === 8 && y === 24) return [92, 175, 76, 255];
      // Main continent with a 1px inland lake and a dark ridge line
      if (x >= 16 && x <= 26 && y >= 10 && y <= 24) {
        if (x === 21 && y === 17) return [32, 96, 190, 255]; // 1px inland lake
        if (x === 19 && y >= 12 && y <= 22) return [22, 20, 18, 255]; // dark mountain ridge
        return [118, 168, 86, 255];
      }
      return [38, 102, 192, 255];
    });
    const res = extractTerrainFromBaseImagePixels({
      rgba,
      width: w,
      height: h,
      targetMaxDimension: 32,
      waterLevel: 0.35,
    });
    expect(res.detectedMode).toBe('color');
    expect(res.parchmentBorderStrippedCells).toBeGreaterThanOrEqual(200);
    expect(res.textNoiseSuppressedCells).toBeGreaterThanOrEqual(4);
    expect(res.preservedMicroFeatures).toBeGreaterThanOrEqual(2);
    expect(res.landMask[6 * w + 6]).toBe(0); // text speck suppressed
    expect(res.landMask[24 * w + 8]).toBe(1); // 1px island preserved
    expect(res.landMask[17 * w + 21]).toBe(0); // 1px inland lake preserved
    expect(res.barrierMask[16 * w + 19]).toBe(1); // ridge detected
    expect(res.waterRatio).toBeGreaterThan(0.3);
    expect(res.barrierRatio).toBeGreaterThan(0);
    expect(validateGeometry(res.terrain)).toEqual([]);
  });

  it('auto-detects grayscale images via Otsu thresholding and produces a valid Terrain2', () => {
    const w = 24,
      h = 24;
    const rgba = makeRgba(w, h, (x, y) => {
      const land = x >= 6 && x <= 17 && y >= 6 && y <= 17;
      const v = land ? 195 : 55;
      return [v, v, v, 255];
    });
    const res = extractTerrainFromBaseImagePixels({
      rgba,
      width: w,
      height: h,
      targetMaxDimension: 24,
    });
    expect(res.detectedMode).toBe('grayscale');
    expect(res.landMask[12 * w + 12]).toBe(1);
    expect(res.landMask[2 * w + 2]).toBe(0);
    expect(validateGeometry(res.terrain)).toEqual([]);
  });

  it('handles pure white, pure black, fully transparent, 2x2, 500x2, and non-finite targetMaxDimension cleanly', () => {
    const cases: {
      label: string;
      w: number;
      h: number;
      pixel: [number, number, number, number];
      targetMaxDimension?: number;
    }[] = [
      { label: 'pure-white', w: 16, h: 16, pixel: [255, 255, 255, 255] },
      { label: 'pure-black', w: 16, h: 16, pixel: [0, 0, 0, 255] },
      { label: 'fully-transparent', w: 16, h: 16, pixel: [0, 0, 0, 0] },
      { label: 'tiny-2x2', w: 2, h: 2, pixel: [120, 170, 90, 255] },
      { label: 'extreme-500x2', w: 500, h: 2, pixel: [120, 170, 90, 255] },
      {
        label: 'nan-targetMaxDimension',
        w: 120,
        h: 80,
        pixel: [95, 165, 80, 255],
        targetMaxDimension: Number.NaN,
      },
      {
        label: 'infinity-targetMaxDimension',
        w: 120,
        h: 80,
        pixel: [35, 95, 185, 255],
        targetMaxDimension: Number.POSITIVE_INFINITY,
      },
    ];

    for (const c of cases) {
      const rgba = makeRgba(c.w, c.h, () => c.pixel);
      const res = extractTerrainFromBaseImagePixels({
        rgba,
        width: c.w,
        height: c.h,
        ...(c.targetMaxDimension !== undefined ? { targetMaxDimension: c.targetMaxDimension } : {}),
      });
      expect(validateGeometry(res.terrain), c.label).toEqual([]);
      expect(
        res.terrain.values.every((v) => Number.isFinite(v) && v >= 0 && v <= 1),
        c.label,
      ).toBe(true);
      expect(Math.max(res.terrain.width, res.terrain.height), c.label).toBeLessThanOrEqual(64);
    }
  });
});
