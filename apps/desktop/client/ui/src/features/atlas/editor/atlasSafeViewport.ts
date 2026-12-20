import type { Camera2, Point2 } from '@closure/shared-contracts/atlas';
import { geometryBounds } from '@closure/shared-contracts/atlas';
import type { RenderItem } from '../editorModel';

export const ATLAS_DIRECTORY_DEFAULT_WIDTH = 220;
export const ATLAS_INSPECTOR_DEFAULT_WIDTH = 316;
export const ATLAS_SAFE_MIN_SIZE = 120;

export interface AtlasViewportInsets {
  leftInset?: number;
  rightInset?: number;
  topInset?: number;
  bottomInset?: number;
}

export interface AtlasSafeRect {
  x: number;
  y: number;
  width: number;
  height: number;
  centerX: number;
  centerY: number;
}

/**
 * Computes the visible, unobscured safe rectangle inside the canvas viewport after
 * subtracting left directory and right inspector drawer insets.
 */
export function computeAtlasSafeRect(
  viewport: { width: number; height: number },
  insets?: AtlasViewportInsets,
): AtlasSafeRect {
  const vw = Math.max(1, Number.isFinite(viewport.width) ? viewport.width : 1);
  const vh = Math.max(1, Number.isFinite(viewport.height) ? viewport.height : 1);
  const rawLeft = Math.max(0, insets?.leftInset ?? 0);
  const rawRight = Math.max(0, insets?.rightInset ?? 0);
  const rawTop = Math.max(0, insets?.topInset ?? 0);
  const rawBottom = Math.max(0, insets?.bottomInset ?? 0);

  const maxHoriz = Math.max(0, vw - Math.min(vw, ATLAS_SAFE_MIN_SIZE));
  const maxVert = Math.max(0, vh - Math.min(vh, ATLAS_SAFE_MIN_SIZE));
  const hSum = rawLeft + rawRight;
  const vSum = rawTop + rawBottom;
  const hScale = hSum > maxHoriz && hSum > 0 ? maxHoriz / hSum : 1;
  const vScale = vSum > maxVert && vSum > 0 ? maxVert / vSum : 1;

  const left = rawLeft * hScale;
  const right = rawRight * hScale;
  const top = rawTop * vScale;
  const bottom = rawBottom * vScale;
  const width = Math.max(1, vw - left - right);
  const height = Math.max(1, vh - top - bottom);

  return {
    x: left,
    y: top,
    width,
    height,
    centerX: left + width / 2,
    centerY: top + height / 2,
  };
}

/**
 * Computes camera translation so that `worldPt` lands at the geometric center of the
 * safe visible canvas rectangle.
 */
export function centerWorldInSafeRect(
  worldPt: Point2,
  zoom: number,
  viewport: { width: number; height: number },
  insets?: AtlasViewportInsets,
  rotation = 0,
): Camera2 {
  const safe = computeAtlasSafeRect(viewport, insets);
  const safeZoom = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
  const cos = Math.cos(rotation);
  const sin = Math.sin(rotation);
  const rx = (worldPt.x * cos - worldPt.y * sin) * safeZoom;
  const ry = (worldPt.x * sin + worldPt.y * cos) * safeZoom;
  return {
    x: safe.centerX - rx,
    y: safe.centerY - ry,
    zoom: safeZoom,
    rotation,
  };
}

/**
 * Fits all given items inside the unobscured safe canvas rectangle while keeping the
 * union bounding box centered in that safe region.
 */
export function fitCameraInSafeRect(
  items: readonly RenderItem[],
  viewport: { width: number; height: number },
  insets?: AtlasViewportInsets,
  padding = 32,
): Camera2 {
  const safe = computeAtlasSafeRect(viewport, insets);
  const bounds = items
    .map((item) => geometryBounds(item.geometry))
    .filter((b): b is NonNullable<typeof b> => b !== undefined);
  if (!bounds.length) {
    return { x: safe.x + 48, y: safe.y + 48, zoom: 1, rotation: 0 };
  }
  const minX = Math.min(...bounds.map((b) => b.minX));
  const minY = Math.min(...bounds.map((b) => b.minY));
  const maxX = Math.max(...bounds.map((b) => b.maxX));
  const maxY = Math.max(...bounds.map((b) => b.maxY));
  const availW = Math.max(1, safe.width - padding * 2);
  const availH = Math.max(1, safe.height - padding * 2);
  const zoom = Math.min(
    8,
    Math.max(0.05, Math.min(availW / Math.max(maxX - minX, 1), availH / Math.max(maxY - minY, 1))),
  );
  return centerWorldInSafeRect(
    { x: (minX + maxX) / 2, y: (minY + maxY) / 2 },
    zoom,
    viewport,
    insets,
    0,
  );
}

/**
 * Derives canvas overlay insets based on drawer open states and container width.
 * When the inspector opens right before a focus camera jump (before flex resize settles),
 * its width is reserved so the focused target lands in the post-open visible center.
 */
export function computeAtlasDrawerInsets(params: {
  rootWidth: number;
  directoryOpen: boolean;
  inspectorOpen: boolean;
  pendingInspectorOpen?: boolean;
  directoryWidth?: number;
  inspectorWidth?: number;
}): AtlasViewportInsets {
  const { rootWidth, directoryOpen, inspectorOpen, pendingInspectorOpen = false } = params;
  const dirW = params.directoryWidth ?? ATLAS_DIRECTORY_DEFAULT_WIDTH;
  const inspW = params.inspectorWidth ?? ATLAS_INSPECTOR_DEFAULT_WIDTH;
  const isOverlayNarrow = rootWidth > 0 && rootWidth < 720;
  return {
    leftInset: directoryOpen && isOverlayNarrow ? dirW : 0,
    rightInset: (inspectorOpen && isOverlayNarrow) || pendingInspectorOpen ? inspW : 0,
  };
}
