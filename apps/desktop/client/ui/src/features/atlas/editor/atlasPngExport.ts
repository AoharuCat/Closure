import { createContext } from 'react';
import type { Camera2 } from '@closure/shared-contracts/atlas';
import { geometryBounds } from '@closure/shared-contracts/atlas';
import type { RenderItem } from '../editorModel';
import {
  paintAtlas,
  type AtlasPaintColors,
  type AtlasPaintImage,
  type AtlasPaintOptions,
} from '../paintAtlas';

export const ATLAS_PNG_MAX_DIMENSION = 8192;
export const ATLAS_PNG_MAX_PIXELS = ATLAS_PNG_MAX_DIMENSION * ATLAS_PNG_MAX_DIMENSION;

export type AtlasPngExportMode = 'viewport' | 'full' | 'layered';
export type AtlasPngExportScale = 1 | 2 | 4;

export interface AtlasPngLayerFilter {
  terrain: boolean;
  water: boolean;
  routes: boolean;
  labels: boolean;
}

export interface AtlasPngExportOptions {
  mode: AtlasPngExportMode;
  scale: AtlasPngExportScale;
  transparentBackdrop: boolean;
  hideGrid: boolean;
  layers: AtlasPngLayerFilter;
}

export const DEFAULT_ATLAS_PNG_EXPORT_OPTIONS: AtlasPngExportOptions = {
  mode: 'viewport',
  scale: 1,
  transparentBackdrop: false,
  hideGrid: false,
  layers: { terrain: true, water: true, routes: true, labels: true },
};

export interface AtlasPngDowngradeInfo {
  requestedScale: number;
  effectiveScale: number;
  width: number;
  height: number;
}

export interface AtlasPngExportBridge {
  exportWithOptions: (options: AtlasPngExportOptions) => Promise<void>;
}

export const AtlasPngExportContext = createContext<AtlasPngExportBridge | null>(null);

export function clampExportCanvasDimensions(
  baseWidth: number,
  baseHeight: number,
  requestedScale: number,
  maxDim = ATLAS_PNG_MAX_DIMENSION,
): { width: number; height: number; effectiveScale: number; downgraded: boolean } {
  const safeBaseW = Math.max(1, Number.isFinite(baseWidth) ? baseWidth : 1);
  const safeBaseH = Math.max(1, Number.isFinite(baseHeight) ? baseHeight : 1);
  const safeScale = Number.isFinite(requestedScale) && requestedScale > 0 ? requestedScale : 1;
  const maxPixels = maxDim * maxDim;

  const scaleByEdge = Math.min(maxDim / safeBaseW, maxDim / safeBaseH);
  const scaleByArea = Math.sqrt(maxPixels / (safeBaseW * safeBaseH));
  const maxAllowedScale = Math.min(scaleByEdge, scaleByArea);
  const effectiveScale = safeScale > maxAllowedScale ? maxAllowedScale : safeScale;
  const downgraded = safeScale > maxAllowedScale + 1e-6;

  return {
    width: Math.max(1, Math.min(maxDim, Math.round(safeBaseW * effectiveScale))),
    height: Math.max(1, Math.min(maxDim, Math.round(safeBaseH * effectiveScale))),
    effectiveScale: Math.max(0.05, Number(effectiveScale.toFixed(4))),
    downgraded,
  };
}

export function filterItemsForPngLayers(
  items: readonly RenderItem[],
  filter: AtlasPngLayerFilter,
): RenderItem[] {
  const out: RenderItem[] = [];
  for (const item of items) {
    const kind = item.object?.kind;
    if (kind === 'terrain' || item.geometry.type === 'terrain') {
      if (!filter.terrain) continue;
    } else if (kind === 'water' || kind === 'river') {
      if (!filter.water) continue;
    } else if (kind === 'road' || item.geometry.type === 'polyline') {
      if (!filter.routes) continue;
    } else if (kind === 'annotation' || (!item.object && Boolean(item.feature.annotation))) {
      if (!filter.labels) continue;
    }
    out.push(filter.labels ? item : { ...item, label: undefined });
  }
  return out;
}

export function computeFullMapExportFrame(
  items: readonly RenderItem[],
  fallbackWidth: number,
  fallbackHeight: number,
  padding = 48,
): { width: number; height: number; camera: Camera2 } {
  const bounds = items
    .map((item) => geometryBounds(item.geometry))
    .filter((b): b is NonNullable<typeof b> => b !== undefined);
  if (!bounds.length) {
    return {
      width: Math.max(1, Math.round(fallbackWidth)),
      height: Math.max(1, Math.round(fallbackHeight)),
      camera: { x: 48, y: 48, zoom: 1, rotation: 0 },
    };
  }
  const minX = Math.min(...bounds.map((b) => b.minX));
  const minY = Math.min(...bounds.map((b) => b.minY));
  const maxX = Math.max(...bounds.map((b) => b.maxX));
  const maxY = Math.max(...bounds.map((b) => b.maxY));
  const contentW = Math.max(64, maxX - minX);
  const contentH = Math.max(64, maxY - minY);
  const width = Math.max(1, Math.round(contentW + padding * 2));
  const height = Math.max(1, Math.round(contentH + padding * 2));
  return {
    width,
    height,
    camera: {
      x: width / 2 - (minX + maxX) / 2,
      y: height / 2 - (minY + maxY) / 2,
      zoom: 1,
      rotation: 0,
    },
  };
}

export function readCanvasPaintColors(canvas: HTMLCanvasElement): AtlasPaintColors {
  const style = getComputedStyle(canvas);
  const read = (token: string) => style.getPropertyValue(token).trim();
  return {
    background: read('--colorNeutralBackground1') || '#ffffff',
    line: read('--colorNeutralStroke1') || '#666666',
    text: read('--colorNeutralForeground1') || '#1f1f1f',
    fontFamily: style.fontFamily || 'sans-serif',
    fill: read('--colorNeutralBackground3') || '#e5e5e5',
    accent: read('--colorBrandForeground1') || '#0f6cbd',
    water: read('--colorPaletteBlueBackground2') || '#cfe4fa',
    tokens: {
      canvasBg: read('--atlas-canvas-bg') || undefined,
      gridStroke: read('--atlas-grid-stroke') || undefined,
    },
  };
}

export interface ExportAtlasPngParams {
  items: readonly RenderItem[];
  camera: Camera2;
  selection: string[];
  colors: AtlasPaintColors;
  baseWidth: number;
  baseHeight: number;
  options: AtlasPngExportOptions;
  backgroundImage?: AtlasPaintImage;
  paintOptions?: AtlasPaintOptions;
  maxDimension?: number;
  onDowngrade?: (info: AtlasPngDowngradeInfo) => void;
}

export interface ExportAtlasPngResult {
  bytes: Uint8Array;
  width: number;
  height: number;
  effectiveScale: number;
  downgraded: boolean;
}

export async function exportAtlasPngBytes(
  params: ExportAtlasPngParams,
): Promise<ExportAtlasPngResult> {
  const { options } = params;
  const isViewport = options.mode === 'viewport';
  const filteredItems =
    options.mode === 'layered'
      ? filterItemsForPngLayers(params.items, options.layers)
      : [...params.items];
  const frame = isViewport
    ? {
        width: Math.max(1, Math.round(params.baseWidth)),
        height: Math.max(1, Math.round(params.baseHeight)),
        camera: params.camera,
      }
    : computeFullMapExportFrame(filteredItems, params.baseWidth, params.baseHeight);
  const requestedScale = isViewport ? 1 : options.scale;
  const dims = clampExportCanvasDimensions(
    frame.width,
    frame.height,
    requestedScale,
    params.maxDimension ?? ATLAS_PNG_MAX_DIMENSION,
  );
  if (dims.downgraded) {
    params.onDowngrade?.({
      requestedScale,
      effectiveScale: dims.effectiveScale,
      width: dims.width,
      height: dims.height,
    });
  }

  const offscreen = document.createElement('canvas');
  offscreen.width = dims.width;
  offscreen.height = dims.height;
  const ctx = offscreen.getContext('2d');
  if (!ctx) throw new Error('atlas:export-canvas-context-unavailable');
  ctx.setTransform(dims.effectiveScale, 0, 0, dims.effectiveScale, 0, 0);

  paintAtlas(
    ctx,
    filteredItems,
    frame.camera,
    isViewport ? params.selection : [],
    {},
    [],
    params.colors,
    frame.width,
    frame.height,
    false,
    params.options.mode === 'layered' && params.options.transparentBackdrop
      ? undefined
      : params.backgroundImage,
    {
      ...params.paintOptions,
      transparentBackdrop: options.transparentBackdrop,
      hideGrid: options.hideGrid,
    },
  );

  const blob = await new Promise<Blob>((resolve, reject) =>
    offscreen.toBlob(
      (value) => (value ? resolve(value) : reject(new Error('atlas:export-png-encode-failed'))),
      'image/png',
    ),
  );
  const bytes = new Uint8Array(await blob.arrayBuffer());
  return {
    bytes,
    width: dims.width,
    height: dims.height,
    effectiveScale: dims.effectiveScale,
    downgraded: dims.downgraded,
  };
}
