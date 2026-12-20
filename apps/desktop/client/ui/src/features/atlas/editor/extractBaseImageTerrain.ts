import { createContext } from 'react';
import {
  extractTerrainFromBaseImagePixels,
  validateGeometry,
  type AtlasCommand,
  type AtlasDelta,
  type BaseImagePlacementV1,
  type MapDocument,
  type MapFeature,
  type Polygon2,
  type SpatialObject,
  type Terrain2,
} from '@closure/shared-contracts/atlas';

export type BaseImageTerrainResolution = 48 | 64 | 96;

export interface BaseImageTerrainExtractOptions {
  resolution: BaseImageTerrainResolution;
  darkOcean?: boolean;
  includeBarriers?: boolean;
}

export interface DecodedAtlasBaseImageRef {
  source: object;
  image: CanvasImageSource;
  width: number;
  height: number;
}

export interface AtlasBaseImageExtractBridge {
  getDecodedImage: () => DecodedAtlasBaseImageRef | null;
  setDecodedImage: (entry: DecodedAtlasBaseImageRef | null) => void;
  plane: boolean;
  layerId: string | undefined;
  activeFrame: string | undefined;
  activeFloor: string | undefined;
  run: (
    deltas: AtlasDelta[],
    after?: () => void,
    editIntent?: AtlasCommand['intent'],
  ) => Promise<void>;
  terrainTitle: string;
  barrierTitle: string;
}

export const AtlasBaseImageExtractContext = createContext<AtlasBaseImageExtractBridge | null>(null);

export interface SampledBaseImagePixels {
  rgba: Uint8ClampedArray;
  width: number;
  height: number;
}

export const BASE_IMAGE_SAMPLE_MAX_DIM = 256;

export function sampleBaseImageRgba(
  source: CanvasImageSource,
  srcWidth: number,
  srcHeight: number,
  maxDim = BASE_IMAGE_SAMPLE_MAX_DIM,
): SampledBaseImagePixels | null {
  if (!Number.isFinite(srcWidth) || !Number.isFinite(srcHeight) || srcWidth < 2 || srcHeight < 2) {
    return null;
  }
  const safeMax = Math.max(2, Math.min(BASE_IMAGE_SAMPLE_MAX_DIM, Math.round(maxDim)));
  const scale =
    Math.max(srcWidth, srcHeight) > safeMax ? safeMax / Math.max(srcWidth, srcHeight) : 1;
  const width = Math.max(2, Math.round(srcWidth * scale));
  const height = Math.max(2, Math.round(srcHeight * scale));
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx || typeof ctx.getImageData !== 'function') return null;
  ctx.drawImage(source, 0, 0, width, height);
  const imageData = ctx.getImageData(0, 0, width, height);
  return { rgba: imageData.data, width: imageData.width, height: imageData.height };
}

function invertTerrainPolarity(terrain: Terrain2): Terrain2 {
  const wl = terrain.waterLevel ?? 0.35;
  const landSpan = Math.max(0.08, 0.85 - wl - 0.03);
  const aboveSpan = Math.max(0.001, 1 - wl);
  const values = terrain.values.map((raw) => {
    const v = Math.max(0, Math.min(1, raw));
    if (v < wl) {
      const t = wl > 0 ? 1 - v / wl : 0.5;
      return Math.max(0, Math.min(1, wl + 0.03 + t * landSpan));
    }
    const t = Math.max(0, Math.min(1, (v - wl) / aboveSpan));
    return Math.max(0, Math.min(1, wl * (1 - 0.85 * t)));
  });
  return { ...terrain, values };
}

export function extractBarrierPolygons(
  barrierMask: Uint8Array,
  terrain: Terrain2,
  maxPolygons = 24,
): Polygon2[] {
  const { width, height, origin, cellSize } = terrain;
  const total = width * height;
  if (barrierMask.length !== total || width < 2 || height < 2) return [];
  const seen = new Uint8Array(total);
  const components: Array<{
    minX: number;
    minY: number;
    maxX: number;
    maxY: number;
    count: number;
  }> = [];

  for (let start = 0; start < total; start++) {
    if (!barrierMask[start] || seen[start]) continue;
    seen[start] = 1;
    const queue = [start];
    let minX = start % width;
    let maxX = minX;
    let minY = Math.floor(start / width);
    let maxY = minY;
    for (let head = 0; head < queue.length; head++) {
      const cur = queue[head]!;
      const cx = cur % width;
      const cy = Math.floor(cur / width);
      if (cx < minX) minX = cx;
      if (cx > maxX) maxX = cx;
      if (cy < minY) minY = cy;
      if (cy > maxY) maxY = cy;
      const tryPush = (next: number) => {
        if (barrierMask[next] && !seen[next]) {
          seen[next] = 1;
          queue.push(next);
        }
      };
      if (cx > 0) tryPush(cur - 1);
      if (cx < width - 1) tryPush(cur + 1);
      if (cy > 0) tryPush(cur - width);
      if (cy < height - 1) tryPush(cur + width);
    }
    if (queue.length >= 2) {
      components.push({ minX, minY, maxX, maxY, count: queue.length });
    }
  }

  components.sort((a, b) => b.count - a.count);
  const polygons: Polygon2[] = [];
  for (const box of components.slice(0, Math.max(0, maxPolygons))) {
    const x0 = origin.x + box.minX * cellSize;
    const y0 = origin.y + box.minY * cellSize;
    const x1 = origin.x + (box.maxX + 1) * cellSize;
    const y1 = origin.y + (box.maxY + 1) * cellSize;
    const poly: Polygon2 = {
      type: 'polygon',
      exterior: [
        { x: x0, y: y0 },
        { x: x1, y: y0 },
        { x: x1, y: y1 },
        { x: x0, y: y1 },
      ],
      holes: [],
    };
    if (validateGeometry(poly).length === 0) {
      polygons.push(poly);
    }
  }
  return polygons;
}

export interface BuildBaseImageTerrainDeltasInput {
  rgba: Uint8Array | Uint8ClampedArray;
  width: number;
  height: number;
  map: MapDocument;
  layerId: string;
  frameId?: string;
  floorId?: string;
  placement: Pick<BaseImagePlacementV1, 'origin' | 'xAxis' | 'yAxis'>;
  options: BaseImageTerrainExtractOptions;
  terrainTitle: string;
  barrierTitle: string;
  idFactory?: () => string;
}

export interface BaseImageTerrainDeltaResult {
  deltas: AtlasDelta[];
  terrainObjectId: string;
  terrainFeatureId: string;
  barrierCount: number;
  waterRatio: number;
  barrierRatio: number;
  detectedMode: 'color' | 'grayscale';
}

export function buildBaseImageTerrainDeltas(
  input: BuildBaseImageTerrainDeltasInput,
): BaseImageTerrainDeltaResult {
  const idOf = input.idFactory ?? (() => crypto.randomUUID());
  const extracted = extractTerrainFromBaseImagePixels({
    rgba: input.rgba,
    width: input.width,
    height: input.height,
    targetMaxDimension: input.options.resolution,
    placement: input.placement,
  });
  const terrain = input.options.darkOcean
    ? invertTerrainPolarity(extracted.terrain)
    : extracted.terrain;
  const scope = {
    ...(input.frameId ? { frameId: input.frameId } : {}),
    ...(input.floorId ? { floorId: input.floorId } : {}),
  };

  const terrainObjectId = idOf();
  const terrainFeatureId = idOf();
  const terrainObject: SpatialObject = {
    objectId: terrainObjectId,
    version: 0,
    title: input.terrainTitle,
    kind: 'terrain',
    domainId: input.map.domainId,
    ...scope,
    geometry: terrain,
    sourceRefs: [],
    adoption: 'adopted',
    authored: true,
    properties: {
      extractedFromBaseImage: true,
      detectedMode: extracted.detectedMode,
      darkOcean: Boolean(input.options.darkOcean),
    },
  };
  const terrainFeature: MapFeature = {
    featureId: terrainFeatureId,
    version: 0,
    mapId: input.map.mapId,
    layerId: input.layerId,
    objectId: terrainObjectId,
    presentation: {},
  };

  const deltas: AtlasDelta[] = [
    { op: 'put', collection: 'objects', id: terrainObjectId, value: terrainObject },
    { op: 'put', collection: 'features', id: terrainFeatureId, value: terrainFeature },
  ];

  const barriers =
    input.options.includeBarriers !== false
      ? extractBarrierPolygons(extracted.barrierMask, terrain)
      : [];
  barriers.forEach((poly, index) => {
    const objectId = idOf();
    const featureId = idOf();
    const barrierObj: SpatialObject = {
      objectId,
      version: 0,
      title: `${input.barrierTitle} ${index + 1}`,
      kind: 'region',
      domainId: input.map.domainId,
      ...scope,
      geometry: poly,
      sourceRefs: [],
      adoption: 'adopted',
      authored: true,
      properties: { extractedFromBaseImage: true, barrier: true },
    };
    const barrierFeature: MapFeature = {
      featureId,
      version: 0,
      mapId: input.map.mapId,
      layerId: input.layerId,
      objectId,
      presentation: {},
    };
    deltas.push(
      { op: 'put', collection: 'objects', id: objectId, value: barrierObj },
      { op: 'put', collection: 'features', id: featureId, value: barrierFeature },
    );
  });

  return {
    deltas,
    terrainObjectId,
    terrainFeatureId,
    barrierCount: barriers.length,
    waterRatio: extracted.waterRatio,
    barrierRatio: extracted.barrierRatio,
    detectedMode: extracted.detectedMode,
  };
}
