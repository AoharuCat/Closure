import type {
  AtlasImageControlPoint,
  BaseImagePlacementV1,
  Camera2,
  Point2,
} from '@closure/shared-contracts/atlas';
import {
  geometryBounds,
  isFiniteAtlasImagePlane,
  screenToWorld,
  worldToScreen,
} from '@closure/shared-contracts/atlas';
import type { RenderItem } from './editorModel';

export type BaseImageDragHandle = 'tl' | 'tr' | 'bl' | 'br' | 'move';

export interface BaseImageQuad {
  tl: Point2;
  tr: Point2;
  bl: Point2;
  br: Point2;
  center: Point2;
}

const MIN_AXIS_SCALE = 0.06;

/** Derives the four plane corners and center from a BaseImagePlacementV1 parallelogram. */
export function placementToQuad(placement: BaseImagePlacementV1): BaseImageQuad {
  const tl = { x: placement.origin.x, y: placement.origin.y };
  const tr = {
    x: placement.origin.x + placement.xAxis.x,
    y: placement.origin.y + placement.xAxis.y,
  };
  const bl = {
    x: placement.origin.x + placement.yAxis.x,
    y: placement.origin.y + placement.yAxis.y,
  };
  const br = {
    x: placement.origin.x + placement.xAxis.x + placement.yAxis.x,
    y: placement.origin.y + placement.xAxis.y + placement.yAxis.y,
  };
  const center = {
    x: placement.origin.x + (placement.xAxis.x + placement.yAxis.x) / 2,
    y: placement.origin.y + (placement.xAxis.y + placement.yAxis.y) / 2,
  };
  return { tl, tr, bl, br, center };
}

/**
 * Computes a sensible initial non-degenerate placement for a newly attached or unmapped base image,
 * centered over existing map items (or the current viewport when the map is empty) while preserving
 * the decoded image aspect ratio.
 */
export function createDefaultBaseImagePlacement(
  frame: { frameId: string; floorId?: string },
  imageSize: { width: number; height: number },
  items: readonly RenderItem[],
  camera: Camera2,
  viewport: { width: number; height: number },
): BaseImagePlacementV1 {
  const aspect =
    imageSize.width > 0 && imageSize.height > 0 ? imageSize.width / imageSize.height : 1.5;
  const boundsList = items
    .map((item) => geometryBounds(item.geometry))
    .filter((b) => b !== undefined);

  let center: Point2;
  let targetWidth: number;
  let targetHeight: number;

  if (boundsList.length > 0) {
    const minX = Math.min(...boundsList.map((b) => b.minX));
    const minY = Math.min(...boundsList.map((b) => b.minY));
    const maxX = Math.max(...boundsList.map((b) => b.maxX));
    const maxY = Math.max(...boundsList.map((b) => b.maxY));
    center = { x: (minX + maxX) / 2, y: (minY + maxY) / 2 };
    const spanX = Math.max(120, (maxX - minX) * 1.35);
    const spanY = Math.max(90, (maxY - minY) * 1.35);
    if (spanX / spanY >= aspect) {
      targetHeight = spanY;
      targetWidth = spanY * aspect;
    } else {
      targetWidth = spanX;
      targetHeight = spanX / aspect;
    }
  } else {
    const topLeft = screenToWorld({ x: viewport.width * 0.15, y: viewport.height * 0.15 }, camera);
    const bottomRight = screenToWorld(
      { x: viewport.width * 0.85, y: viewport.height * 0.85 },
      camera,
    );
    center = { x: (topLeft.x + bottomRight.x) / 2, y: (topLeft.y + bottomRight.y) / 2 };
    const spanX = Math.max(80, Math.abs(bottomRight.x - topLeft.x));
    const spanY = Math.max(60, Math.abs(bottomRight.y - topLeft.y));
    if (spanX / spanY >= aspect) {
      targetHeight = spanY;
      targetWidth = spanY * aspect;
    } else {
      targetWidth = spanX;
      targetHeight = spanX / aspect;
    }
  }

  return {
    schemaVersion: 1,
    frameId: frame.frameId,
    ...(frame.floorId !== undefined ? { floorId: frame.floorId } : {}),
    origin: { x: center.x - targetWidth / 2, y: center.y - targetHeight / 2 },
    xAxis: { x: targetWidth, y: 0 },
    yAxis: { x: 0, y: targetHeight },
  };
}

/** Tests whether a world point falls inside the parallelogram defined by placement. */
function pointInPlacement(worldPoint: Point2, placement: BaseImagePlacementV1): boolean {
  const det = placement.xAxis.x * placement.yAxis.y - placement.xAxis.y * placement.yAxis.x;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-9) return false;
  const rx = worldPoint.x - placement.origin.x;
  const ry = worldPoint.y - placement.origin.y;
  const u = (rx * placement.yAxis.y - ry * placement.yAxis.x) / det;
  const v = (placement.xAxis.x * ry - placement.xAxis.y * rx) / det;
  return u >= 0 && u <= 1 && v >= 0 && v <= 1;
}

/** Hit-tests the four draggable corner handles first, then the interior move region. */
export function hitTestBaseImageHandle(
  screenPoint: Point2,
  placement: BaseImagePlacementV1,
  camera: Camera2,
  handleRadiusPx = 13,
): BaseImageDragHandle | null {
  if (!isFiniteAtlasImagePlane(placement)) return null;
  const quad = placementToQuad(placement);
  const corners: Array<[Exclude<BaseImageDragHandle, 'move'>, Point2]> = [
    ['tl', worldToScreen(quad.tl, camera)],
    ['tr', worldToScreen(quad.tr, camera)],
    ['bl', worldToScreen(quad.bl, camera)],
    ['br', worldToScreen(quad.br, camera)],
  ];
  let bestHandle: Exclude<BaseImageDragHandle, 'move'> | null = null;
  let bestDist = handleRadiusPx;
  for (const [handle, pt] of corners) {
    const dist = Math.hypot(screenPoint.x - pt.x, screenPoint.y - pt.y);
    if (dist <= bestDist) {
      bestDist = dist;
      bestHandle = handle;
    }
  }
  if (bestHandle) return bestHandle;
  const worldPoint = screenToWorld(screenPoint, camera);
  return pointInPlacement(worldPoint, placement) ? 'move' : null;
}

/**
 * Applies a pointer drag on a corner handle or interior body to recompute BaseImagePlacementV1.
 * Corner drags pin the opposite corner via exact parallelogram basis projection (or allow free
 * affine shear on TR/BL when `freeAffine` is true), rejecting singular/degenerate collapses.
 */
export function applyBaseImageCornerDrag(
  initial: BaseImagePlacementV1,
  handle: BaseImageDragHandle,
  worldStart: Point2,
  worldCurrent: Point2,
  options?: { freeAffine?: boolean },
): BaseImagePlacementV1 {
  if (!isFiniteAtlasImagePlane(initial)) return initial;
  const dx = worldCurrent.x - worldStart.x;
  const dy = worldCurrent.y - worldStart.y;
  if (!Number.isFinite(dx) || !Number.isFinite(dy)) return initial;

  if (handle === 'move') {
    const moved: BaseImagePlacementV1 = {
      ...initial,
      origin: { x: initial.origin.x + dx, y: initial.origin.y + dy },
    };
    return isFiniteAtlasImagePlane(moved) ? moved : initial;
  }

  if (options?.freeAffine && (handle === 'tr' || handle === 'bl')) {
    const next: BaseImagePlacementV1 =
      handle === 'tr'
        ? { ...initial, xAxis: { x: initial.xAxis.x + dx, y: initial.xAxis.y + dy } }
        : { ...initial, yAxis: { x: initial.yAxis.x + dx, y: initial.yAxis.y + dy } };
    return isFiniteAtlasImagePlane(next) ? next : initial;
  }

  // Express delta in (xAxis, yAxis) basis: delta = alpha * xAxis + beta * yAxis
  const { xAxis: ex, yAxis: ey } = initial;
  const det = ex.x * ey.y - ex.y * ey.x;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-9) return initial;
  const alpha = (dx * ey.y - dy * ey.x) / det;
  const beta = (ex.x * dy - ex.y * dx) / det;
  if (!Number.isFinite(alpha) || !Number.isFinite(beta)) return initial;

  let origin = initial.origin;
  let scaleX = 1;
  let scaleY = 1;

  if (handle === 'tl') {
    // Anchor bottom-right
    scaleX = Math.max(MIN_AXIS_SCALE, 1 - alpha);
    scaleY = Math.max(MIN_AXIS_SCALE, 1 - beta);
    const usedAlpha = 1 - scaleX;
    const usedBeta = 1 - scaleY;
    origin = {
      x: initial.origin.x + usedAlpha * ex.x + usedBeta * ey.x,
      y: initial.origin.y + usedAlpha * ex.y + usedBeta * ey.y,
    };
  } else if (handle === 'br') {
    // Anchor top-left
    scaleX = Math.max(MIN_AXIS_SCALE, 1 + alpha);
    scaleY = Math.max(MIN_AXIS_SCALE, 1 + beta);
  } else if (handle === 'tr') {
    // Anchor bottom-left
    scaleX = Math.max(MIN_AXIS_SCALE, 1 + alpha);
    scaleY = Math.max(MIN_AXIS_SCALE, 1 - beta);
    const usedBeta = 1 - scaleY;
    origin = {
      x: initial.origin.x + usedBeta * ey.x,
      y: initial.origin.y + usedBeta * ey.y,
    };
  } else {
    // handle === 'bl': anchor top-right
    scaleX = Math.max(MIN_AXIS_SCALE, 1 - alpha);
    scaleY = Math.max(MIN_AXIS_SCALE, 1 + beta);
    const usedAlpha = 1 - scaleX;
    origin = {
      x: initial.origin.x + usedAlpha * ex.x,
      y: initial.origin.y + usedAlpha * ex.y,
    };
  }

  const next: BaseImagePlacementV1 = {
    ...initial,
    origin,
    xAxis: { x: ex.x * scaleX, y: ex.y * scaleX },
    yAxis: { x: ey.x * scaleY, y: ey.y * scaleY },
  };
  return isFiniteAtlasImagePlane(next) ? next : initial;
}

/** Uniformly scales a BaseImagePlacementV1 around its geometric center. */
export function scaleBaseImagePlacement(
  placement: BaseImagePlacementV1,
  factor: number,
): BaseImagePlacementV1 {
  if (!isFiniteAtlasImagePlane(placement) || !Number.isFinite(factor) || factor <= MIN_AXIS_SCALE)
    return placement;
  const quad = placementToQuad(placement);
  const nextX = { x: placement.xAxis.x * factor, y: placement.xAxis.y * factor };
  const nextY = { x: placement.yAxis.x * factor, y: placement.yAxis.y * factor };
  const next: BaseImagePlacementV1 = {
    ...placement,
    origin: {
      x: quad.center.x - (nextX.x + nextY.x) / 2,
      y: quad.center.y - (nextX.y + nextY.y) / 2,
    },
    xAxis: nextX,
    yAxis: nextY,
  };
  return isFiniteAtlasImagePlane(next) ? next : placement;
}

/** Converts BaseImagePlacementV1 to three canonical pixel-to-plane control points for adoptManagedImage or precision fields. */
export function placementToControlPoints(
  placement: BaseImagePlacementV1,
  imageSize: { width: number; height: number },
): [AtlasImageControlPoint, AtlasImageControlPoint, AtlasImageControlPoint] {
  const quad = placementToQuad(placement);
  return [
    { pixel: { x: 0, y: 0 }, plane: quad.tl },
    { pixel: { x: imageSize.width, y: 0 }, plane: quad.tr },
    { pixel: { x: 0, y: imageSize.height }, plane: quad.bl },
  ];
}
