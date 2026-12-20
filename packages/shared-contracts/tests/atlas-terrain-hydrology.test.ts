import { describe, expect, it } from 'vitest';
import {
  buildBootstrapAtlasCommand,
  buildBootstrapAtlasWorkspace,
  applyAtlasCommand,
} from '../src/atlas';
import { multiSourceFiniteDijkstra, type WeightedArc } from '../src/atlas/geography-dijkstra';
import {
  applyTerrainBrush,
  generateGeography,
  GEOGRAPHY_GENERATOR_VERSION,
} from '../src/atlas/generator';
import { terrainFingerprint, validateGeometry, type Terrain2 } from '../src/atlas/geometry';
import {
  applyTerrainBrushStroke,
  buildNaturalTerrainRegions,
  priorityFloodFillTerrain,
} from '../src/atlas/terrain-hydrology';

function makeTestTerrain(
  width: number,
  height: number,
  values: number[],
  waterLevel = 0.35,
): Terrain2 {
  return {
    type: 'terrain',
    width,
    height,
    origin: { x: 0, y: 0 },
    cellSize: 1,
    values,
    waterLevel,
  };
}

function makeReadyWorkspace() {
  const base = buildBootstrapAtlasWorkspace('proj-b1', 'author-1', 'B1');
  const res = applyAtlasCommand(base, buildBootstrapAtlasCommand('proj-b1', 'author-1', 'B1'));
  const ws = res.workspace;
  const frameId = Object.keys(ws.frames)[0]!;
  const domainId = Object.keys(ws.domains)[0]!;
  const mapId = Object.keys(ws.maps)[0]!;
  const layerId = Object.keys(ws.layers)[0]!;
  return { ws, frameId, domainId, mapId, layerId };
}

describe('B1: multiSourceFiniteDijkstra', () => {
  it('breaks equal-distance ties deterministically by sourceId regardless of seed order', () => {
    const adj = new Map<string, WeightedArc[]>([
      ['a', [{ to: 'm', weight: 1, edgeId: 'a-m' }]],
      ['b', [{ to: 'm', weight: 1, edgeId: 'b-m' }]],
      ['m', []],
    ]);
    const r1 = multiSourceFiniteDijkstra(
      [
        { sourceId: 's2', node: 'b' },
        { sourceId: 's1', node: 'a' },
      ],
      adj,
      10,
    );
    const r2 = multiSourceFiniteDijkstra(
      [
        { sourceId: 's1', node: 'a' },
        { sourceId: 's2', node: 'b' },
      ],
      adj,
      10,
    );
    expect(r1.owner.get('m')).toBe('s1');
    expect(r2.owner.get('m')).toBe('s1');
    expect(r1.distance.get('m')).toBe(1);
    expect(r1.incomplete).toBe(false);
    expect(r1.cancelled).toBe(false);
  });

  it('rejects negative weights and honors cancellation & maxSettled', () => {
    const badAdj = new Map<string, WeightedArc[]>([
      ['a', [{ to: 'b', weight: -1, edgeId: 'neg' }]],
    ]);
    expect(() => multiSourceFiniteDijkstra([{ sourceId: 's1', node: 'a' }], badAdj, 5)).toThrow(
      RangeError,
    );
    const adj = new Map<string, WeightedArc[]>([
      ['a', [{ to: 'b', weight: 1, edgeId: 'ab' }]],
      ['b', [{ to: 'c', weight: 1, edgeId: 'bc' }]],
      ['c', []],
    ]);
    expect(multiSourceFiniteDijkstra([{ sourceId: 's1', node: 'a' }], adj, 1).incomplete).toBe(
      true,
    );
    expect(
      multiSourceFiniteDijkstra([{ sourceId: 's1', node: 'a' }], adj, 10, () => true).cancelled,
    ).toBe(true);
  });
});

describe('B1: priorityFloodFillTerrain (Barnes 2014 Priority-Flood+ε)', () => {
  it('eliminates interior local sinks so every interior land cell has a strictly lower neighbor', () => {
    const w = 12,
      h = 12;
    const values = new Array<number>(w * h).fill(0.7);
    // Low ocean border
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++)
        if (x === 0 || y === 0 || x === w - 1 || y === h - 1) values[y * w + x] = 0.2;
    // Deep interior dry sink surrounded by 0.8 rim
    values[5 * w + 5] = 0.4;
    values[5 * w + 6] = 0.42;
    values[6 * w + 5] = 0.45;
    for (let y = 4; y <= 7; y++)
      for (let x = 4; x <= 7; x++)
        if (y === 4 || y === 7 || x === 4 || x === 7) values[y * w + x] = 0.8;

    const { filledValues, filledCellCount, maxFillDepth } = priorityFloodFillTerrain(values, w, h, {
      waterLevel: 0.35,
    });
    expect(filledCellCount).toBeGreaterThanOrEqual(3);
    expect(maxFillDepth).toBeGreaterThan(0.3);
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        const i = y * w + x;
        if (values[i]! <= 0.35) continue;
        const lowestNeighbor = Math.min(
          filledValues[i - 1]!,
          filledValues[i + 1]!,
          filledValues[i - w]!,
          filledValues[i + w]!,
        );
        expect(lowestNeighbor).toBeLessThan(filledValues[i]!);
      }
    }
  });

  it('fills a 96x96 grid fast without throwing', () => {
    const w = 96,
      h = 96;
    const values = Array.from({ length: w * h }, (_, i) => {
      const x = i % w,
        y = Math.floor(i / w);
      const edge = Math.min(x, y, w - 1 - x, h - 1 - y) / 48;
      return Math.min(1, 0.1 + edge * 0.7 + Math.sin(x * 0.5) * Math.cos(y * 0.5) * 0.12);
    });
    const t0 = Date.now();
    const res = priorityFloodFillTerrain(values, w, h, { waterLevel: 0.25 });
    const elapsed = Date.now() - t0;
    expect(res.filledValues.length).toBe(w * h);
    expect(elapsed).toBeLessThan(200);
  });
});

describe('B1: applyTerrainBrush / applyTerrainBrushStroke', () => {
  it('matches legacy additive behavior bit-for-bit when optional fields are omitted', () => {
    const t = makeTestTerrain(
      8,
      8,
      Array.from({ length: 64 }, (_, i) => (i % 10) * 0.08 + 0.1),
    );
    const brush = { center: { x: 4, y: 4 }, radius: 2.5, strength: 0.2, mode: 'raise' as const };
    expect(applyTerrainBrush(t, brush)).toEqual(applyTerrainBrushStroke(t, brush));
    // Reproducing original formula explicitly
    const expected = t.values.map((v, i) => {
      const x = (i % 8) + 0.5,
        y = Math.floor(i / 8) + 0.5;
      const d = Math.hypot(x - 4, y - 4);
      if (d > 2.5) return v;
      return Math.max(0, Math.min(1, v + (1 - d / 2.5) * 0.2));
    });
    expect(applyTerrainBrush(t, brush).values).toEqual(expected);
  });

  it('max composeMode with strokeBaseValues prevents over-accumulation on repeated drag stamps', () => {
    const t = makeTestTerrain(8, 8, new Array<number>(64).fill(0.4));
    const stroke1 = applyTerrainBrush(t, {
      center: { x: 4, y: 4 },
      radius: 2,
      strength: 0.25,
      mode: 'raise',
      composeMode: 'max',
      strokeBaseValues: t.values,
    });
    const stroke2 = applyTerrainBrush(stroke1, {
      center: { x: 4, y: 4 },
      radius: 2,
      strength: 0.25,
      mode: 'raise',
      composeMode: 'max',
      strokeBaseValues: t.values,
    });
    expect(stroke2.values).toEqual(stroke1.values);
  });

  it('lockCoast strictly keeps land above waterLevel and water at or below waterLevel', () => {
    const values = Array.from({ length: 64 }, (_, i) => (i % 8 < 4 ? 0.3 : 0.4));
    const t = makeTestTerrain(8, 8, values, 0.35);
    const raised = applyTerrainBrush(t, {
      center: { x: 4, y: 4 },
      radius: 5,
      strength: 0.8,
      mode: 'raise',
      lockCoast: true,
    });
    const lowered = applyTerrainBrush(t, {
      center: { x: 4, y: 4 },
      radius: 5,
      strength: 0.8,
      mode: 'lower',
      lockCoast: true,
    });
    for (let i = 0; i < 64; i++) {
      if (values[i]! <= 0.35) {
        expect(raised.values[i]!).toBeLessThanOrEqual(0.35);
        expect(lowered.values[i]!).toBeLessThanOrEqual(0.35);
      } else {
        expect(raised.values[i]!).toBeGreaterThan(0.35);
        expect(lowered.values[i]!).toBeGreaterThan(0.35);
      }
    }
  });
});

describe('B1: generateGeography integration (rivers & natural regions)', () => {
  it('routes rivers through drainage surface without mutating terrain.values or fingerprint', () => {
    const { ws, frameId, domainId, mapId, layerId } = makeReadyWorkspace();
    const w = 16,
      h = 16;
    const values = Array.from({ length: w * h }, (_, i) => {
      const x = i % w,
        y = Math.floor(i / w);
      const edge = Math.min(x, y, w - 1 - x, h - 1 - y);
      if (edge === 0) return 0.2;
      if (x === 7 && y === 7) return 0.42; // dry sink trapped by ridge
      if (x === 8 && y === 8) return 0.85; // high peak
      return 0.65;
    });
    const inputTerrain = makeTestTerrain(w, h, values, 0.35);
    const expectedFp = terrainFingerprint(inputTerrain);
    const candidate = generateGeography(ws, {
      generatorVersion: GEOGRAPHY_GENERATOR_VERSION,
      seed: 'hydro-test-seed',
      baseRevision: ws.revision,
      mapId,
      layerId,
      domainId,
      frameId,
      idPrefix: 'hydro',
      width: w,
      height: h,
      cellSize: 1,
      origin: { x: 0, y: 0 },
      waterLevel: 0.35,
      settlementCount: 4,
      riverCount: 3,
      regionCount: 3,
      inputTerrain,
    });
    expect(candidate.status).toBe('ready');
    const terrainPut = candidate.deltas.find(
      (d) => d.op === 'put' && d.collection === 'objects' && d.id === 'hydro:terrain',
    );
    expect(terrainPut && terrainPut.op === 'put' && terrainPut.collection === 'objects').toBe(true);
    if (terrainPut?.op === 'put' && terrainPut.collection === 'objects') {
      expect(terrainPut.value.geometry).toEqual(inputTerrain);
      expect(terrainFingerprint(terrainPut.value.geometry as Terrain2)).toBe(expectedFp);
    }
    const rivers = candidate.deltas
      .filter((d) => d.op === 'put' && d.collection === 'objects' && d.value.kind === 'river')
      .map((d) => (d.op === 'put' && d.collection === 'objects' ? d.value : null)!);
    expect(rivers.length).toBeGreaterThan(0);
    for (const r of rivers) {
      expect(r.properties?.outlet).not.toBe('local-sink');
      expect(validateGeometry(r.geometry!)).toEqual([]);
    }
    const regions = candidate.deltas
      .filter((d) => d.op === 'put' && d.collection === 'objects' && d.value.kind === 'region')
      .map((d) => (d.op === 'put' && d.collection === 'objects' ? d.value : null)!);
    expect(regions.length).toBe(3);
    for (const reg of regions) {
      expect(validateGeometry(reg.geometry!)).toEqual([]);
    }
  });

  it('produces valid non-self-intersecting polygons for natural regions with rivers and ridges', () => {
    const w = 16,
      h = 16;
    const values = Array.from({ length: w * h }, (_, i) => {
      const x = i % w,
        y = Math.floor(i / w);
      return x === 8 ? 0.92 : 0.45 + 0.01 * y;
    });
    const riverCells = new Set<number>(Array.from({ length: h }, (_, y) => y * w + 4));
    const bands = buildNaturalTerrainRegions({
      width: w,
      height: h,
      origin: { x: 0, y: 0 },
      cellSize: 2,
      values,
      waterLevel: 0.35,
      riverCells,
      regionCount: 4,
      seedCells: [
        { regionIndex: 0, cellIndex: 2 * w + 2 },
        { regionIndex: 1, cellIndex: 12 * w + 2 },
        { regionIndex: 2, cellIndex: 2 * w + 12 },
        { regionIndex: 3, cellIndex: 12 * w + 12 },
      ],
      slopeCost: 12,
    });
    expect(bands).toHaveLength(4);
    for (const band of bands) {
      expect(band.cellIndices.length).toBeGreaterThan(0);
      expect(validateGeometry(band.polygon)).toEqual([]);
    }
  });

  it('renumbers regionIndex contiguously 0..bands.length-1 when early seeds are skipped by duplicate cell or localBounds', () => {
    const w = 12,
      h = 12;
    const values = new Array<number>(w * h).fill(0.6);
    const bands = buildNaturalTerrainRegions({
      width: w,
      height: h,
      origin: { x: 0, y: 0 },
      cellSize: 1,
      values,
      waterLevel: 0.35,
      riverCells: new Set<number>(),
      regionCount: 3,
      localBounds: { minX: 4, minY: 0, maxX: 12, maxY: 12 },
      seedCells: [
        { regionIndex: 0, cellIndex: 1 * w + 1 }, // outside localBounds -> skipped
        { regionIndex: 1, cellIndex: 2 * w + 6 }, // accepted -> becomes 0
        { regionIndex: 2, cellIndex: 2 * w + 6 }, // duplicate cell -> skipped
        { regionIndex: 3, cellIndex: 9 * w + 6 }, // accepted -> becomes 1
        { regionIndex: 4, cellIndex: 6 * w + 10 }, // accepted -> becomes 2
      ],
      slopeCost: 4,
    });
    expect(bands).toHaveLength(3);
    expect(bands.map((b) => b.regionIndex)).toEqual([0, 1, 2]);
    for (const band of bands) {
      expect(band.cellIndices.length).toBeGreaterThan(0);
      expect(validateGeometry(band.polygon)).toEqual([]);
    }
  });
});
