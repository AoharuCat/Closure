import type {
  BaseImagePlacementV1,
  Camera2,
  Connection,
  Geometry2,
  Point2,
} from '@closure/shared-contracts/atlas';
import { atlasImagePixelToPlane, worldToScreen } from '@closure/shared-contracts/atlas';
import type { WorldSimDashboardState } from '@closure/shared-contracts';
import {
  extractGeometryAnchor,
  geometryPoints,
  type ConnectionVisualStatus,
  type ProjectedObjectMeta,
  type RenderItem,
} from './editorModel';
import {
  buildCardBox,
  computeQuadraticEdgeControlPoint,
  evaluateQuadraticBezier,
} from './topologyLayout';
import { placementToQuad, type BaseImageDragHandle } from './baseImageCornerDrag';
import {
  formatAtlasRouteLabel,
  resolveEdgePills,
  type PendingEdgePill,
  type PlacedAtlasLabel,
} from './atlasLabelCollision';

export interface AtlasSemanticPaintTokens {
  canvasBg: string;
  gridStroke: string;
  nodeCardBg: string;
  nodeCardStroke: string;
  candidateBg: string;
  candidateStroke: string;
  candidateText: string;
  passageOpen: string;
  passageSecret: string;
  passageBlocked: string;
  routeHighlight: string;
  routeFootprint: string;
  pawnProtagonist: string;
  pawnAlly: string;
  pawnRival: string;
  threatBg: string;
  threatStroke: string;
  threatText: string;
  damageBg: string;
  damageStroke: string;
  damageText: string;
  fogFill: string;
  fogStroke: string;
  fogHatch: string;
  fogText: string;
  overrideBg: string;
  overrideStroke: string;
  overrideFg: string;
  factions: Array<{ fill: string; stroke: string }>;
}

export interface AtlasPaintColors {
  background: string;
  line: string;
  text: string;
  fill: string;
  accent: string;
  water: string;
  fontFamily?: string;
  tokens?: Partial<AtlasSemanticPaintTokens>;
}

export interface AtlasPaintImage {
  image: CanvasImageSource;
  width: number;
  height: number;
  placement: BaseImagePlacementV1;
}

export interface AtlasPaintConnection {
  connectionId: string;
  fromObjectId: string;
  toObjectId: string;
  direction: Connection['direction'];
  passageKind: Connection['passageKind'];
  status: ConnectionVisualStatus;
  label?: string;
  durationLabel?: string;
  selected?: boolean;
  hovered?: boolean;
  hiddenByFog?: boolean;
  showLockedOutline?: boolean;
  isCandidate?: boolean;
}

export interface AtlasPaintRouteOverlay {
  objectIds: string[];
  connectionIds?: string[];
  kind: 'route' | 'footprint' | 'inquiry-preview';
  label?: string;
  numbered?: boolean;
}

export interface AtlasPaintPawn {
  id: string;
  name: string;
  initial: string;
  objectId: string;
  role: 'protagonist' | 'ally' | 'rival';
}

export interface AtlasPaintThreat {
  fromObjectId: string;
  toObjectId: string;
  label?: string;
}

export interface AtlasOverlayVisibility {
  pawns?: boolean;
  rivalThreat?: boolean;
  battleDamage?: boolean;
  factionTerritory?: boolean;
  unitFootprint?: boolean;
  systemMetrics?: boolean;
  fogLayer?: boolean;
}

export interface AtlasPaintCornerAlignOverlay {
  placement: BaseImagePlacementV1;
  activeHandle?: BaseImageDragHandle | null;
  opacity?: number;
}

export interface AtlasPaintUndercurrentPressureRing {
  id: string;
  objectId: string;
  pressureLevel: number;
  label?: string;
}

export interface AtlasPaintUndercurrentActorBadge {
  id: string;
  actorId: string;
  objectId: string;
  label: string;
  tier?: 'S' | 'A';
}

export interface AtlasPaintUndercurrentRippleArrow {
  id: string;
  fromObjectId: string;
  toObjectId: string;
  etaLabel?: string;
  summary?: string;
}

export interface AtlasPaintUndercurrentLayer {
  enabled: boolean;
  pressureRings: readonly AtlasPaintUndercurrentPressureRing[];
  actorBadges: readonly AtlasPaintUndercurrentActorBadge[];
  rippleArrows: readonly AtlasPaintUndercurrentRippleArrow[];
  colors?: {
    undercurrent?: string;
    undercurrentBg?: string;
    ripple?: string;
    rippleBg?: string;
    actorActive?: string;
    actorActiveBg?: string;
  };
}

export function readWorldSimCanvasColors(): NonNullable<AtlasPaintUndercurrentLayer['colors']> {
  if (typeof window === 'undefined' || typeof document === 'undefined') return {};
  const style = window.getComputedStyle(document.documentElement);
  const read = (name: string): string | undefined => {
    const val = style.getPropertyValue(name).trim();
    return val.length > 0 ? val : undefined;
  };
  return {
    undercurrent: read('--world-sim-undercurrent'),
    undercurrentBg: read('--world-sim-undercurrent-bg'),
    ripple: read('--world-sim-ripple'),
    rippleBg: read('--world-sim-ripple-bg'),
    actorActive: read('--world-sim-actor-active'),
    actorActiveBg: read('--world-sim-actor-active-bg'),
  };
}

export function projectAtlasUndercurrentLayer(
  dashboard: WorldSimDashboardState | null | undefined,
  items: readonly RenderItem[],
  opts: {
    enabled: boolean;
    formatEtaChapter?: (chapter: number) => string;
    colors?: AtlasPaintUndercurrentLayer['colors'];
  },
): AtlasPaintUndercurrentLayer | undefined {
  if (!opts.enabled) return undefined;
  if (!dashboard) {
    return {
      enabled: true,
      pressureRings: [],
      actorBadges: [],
      rippleArrows: [],
      ...(opts.colors ? { colors: opts.colors } : {}),
    };
  }

  const objectById = new Set<string>();
  const objectByLocationId = new Map<string, string>();
  for (const item of items) {
    const obj = item.object;
    if (!obj) continue;
    objectById.add(obj.objectId);
    if (obj.locationId) objectByLocationId.set(obj.locationId, obj.objectId);
  }
  const resolveObjectId = (ref: string | undefined): string | undefined => {
    if (!ref) return undefined;
    if (objectById.has(ref)) return ref;
    return objectByLocationId.get(ref);
  };

  const pressureRings: AtlasPaintUndercurrentPressureRing[] = [];
  const seenPressureNodes = new Set<string>();
  const actorBadges: AtlasPaintUndercurrentActorBadge[] = [];
  const seenActorKeys = new Set<string>();
  const rippleArrows: AtlasPaintUndercurrentRippleArrow[] = [];

  for (const ov of dashboard.atlasOverlays) {
    if (ov.status !== 'active') continue;
    const objId = resolveObjectId(ov.atlasNodeId);
    if (!objId) continue;
    if (ov.kind === 'faction_control' || ov.kind === 'ripple_front') {
      seenPressureNodes.add(objId);
      pressureRings.push({
        id: ov.overlayId,
        objectId: objId,
        pressureLevel: ov.pressureLevel ?? 65,
        ...(ov.label ? { label: ov.label } : {}),
      });
    } else if (ov.kind === 'actor_presence' && ov.actorId) {
      const clock = dashboard.activeActorClocks.find((c) => c.actorId === ov.actorId);
      const actorKey = `${ov.actorId}:${objId}`;
      if (seenActorKeys.has(actorKey)) continue;
      seenActorKeys.add(actorKey);
      const label = ov.label || (clock ? `${clock.tier} · ${clock.actorName}` : ov.actorId);
      actorBadges.push({
        id: ov.overlayId,
        actorId: ov.actorId,
        objectId: objId,
        label,
        ...(clock ? { tier: clock.tier } : {}),
      });
    }
  }

  for (const fc of dashboard.factionClocks) {
    if (fc.status !== 'active' && fc.status !== 'triggered') continue;
    if (
      fc.authorOverride === 'deferred' ||
      fc.authorOverride === 'ignored' ||
      fc.authorOverride === 'paused'
    ) {
      continue;
    }
    const ratio =
      fc.segmentsTotal > 0 ? Math.round((fc.segmentsFilled / fc.segmentsTotal) * 100) : 50;
    for (const nodeRef of fc.affectedAtlasNodeIds ?? []) {
      const objId = resolveObjectId(nodeRef);
      if (!objId || seenPressureNodes.has(objId)) continue;
      seenPressureNodes.add(objId);
      pressureRings.push({
        id: `fc:${fc.clockId}:${objId}`,
        objectId: objId,
        pressureLevel: Math.max(20, Math.min(100, ratio)),
        label: `${fc.title} ${fc.segmentsFilled}/${fc.segmentsTotal}`,
      });
    }
  }

  for (const ripple of dashboard.ripples) {
    if (ripple.status !== 'in_transit' && ripple.status !== 'arrived') continue;
    const fromId = resolveObjectId(ripple.originNodeId);
    const toId = resolveObjectId(ripple.targetNodeId);
    if (!fromId || !toId || fromId === toId) continue;
    const epMatch = ripple.estimatedArrivalEpisodeId?.match(/(\d+)/);
    const etaChapter = epMatch ? Number(epMatch[1]) : undefined;
    const etaLabel =
      etaChapter && Number.isFinite(etaChapter) && opts.formatEtaChapter
        ? opts.formatEtaChapter(etaChapter)
        : ripple.estimatedArrivalEpisodeId;
    rippleArrows.push({
      id: ripple.rippleId,
      fromObjectId: fromId,
      toObjectId: toId,
      ...(etaLabel ? { etaLabel } : {}),
      summary: ripple.consequenceSummary || ripple.originEventSummary,
    });
  }

  return {
    enabled: true,
    pressureRings,
    actorBadges,
    rippleArrows,
    ...(opts.colors ? { colors: opts.colors } : {}),
  };
}

export interface AtlasPaintOptions {
  viewMode?: 'region' | 'topology' | 'floor';
  connections?: readonly AtlasPaintConnection[];
  routes?: readonly AtlasPaintRouteOverlay[];
  pawns?: readonly AtlasPaintPawn[];
  threats?: readonly AtlasPaintThreat[];
  objectMeta?: Readonly<Record<string, ProjectedObjectMeta>>;
  overlayVisibility?: AtlasOverlayVisibility;
  cornerAlign?: AtlasPaintCornerAlignOverlay;
  undercurrentLayer?: AtlasPaintUndercurrentLayer;
  fogUnknownLabel?: string;
  secretBadgeLabel?: string;
  statusLabels?: Readonly<Record<string, string>>;
  reducedMotion?: boolean;
  /** Skip opaque canvas backdrop fillRect (e.g. wallpaper translucency) while keeping pal.canvasBg / colors.background opaque for foreground labels, pills, pawns, and handles. */
  transparentBackdrop?: boolean;
  hideGrid?: boolean;
}

const DEFAULT_STATUS_LABELS: Readonly<Record<string, string>> = {
  intact: '完好',
  damaged: '已受损',
  destroyed: '已毁损',
  sealed: '已封锁',
  occupied: '已易主',
  contested: '争夺中',
  besieged: '围困中',
  fallen: '已沦陷',
  ruins: '已成废墟',
  controlled: '稳固掌控',
};

interface ScreenBox {
  left: number;
  top: number;
  right: number;
  bottom: number;
  ownerFeatureId: string;
  kind: 'pin' | 'label' | 'card' | 'badge';
}

interface LabelCandidate {
  featureId: string;
  rawLabel: string;
  screen: Point2;
  selected: boolean;
  priorityRank: number;
  order: number;
  foggy?: boolean;
}

interface DeferredTextDraw {
  text: string;
  x: number;
  y: number;
  font: string;
  fillStyle: string;
  align?: CanvasTextAlign;
  baseline?: CanvasTextBaseline;
  clipRect?: {
    left: number;
    top: number;
    width: number;
    height: number;
  };
  pill?: {
    left: number;
    top: number;
    width: number;
    height: number;
    radius: number;
    fill: string;
    backingFill?: string;
    backingAlpha?: number;
    stroke?: string;
    strokeWidth?: number;
    alpha?: number;
  };
}

const UNSELECTED_LABEL_MAX_CHARS = 18;
const SELECTED_LABEL_MAX_CHARS = 42;
const LABEL_PAD_X = 6;
const LABEL_PAD_Y = 3;
const LABEL_ASCENT = 10;
const LABEL_DESCENT = 2;
const LABEL_PILL_RADIUS = 4;

export function truncateAtlasLabel(label: string, selected: boolean): string {
  const glyphs = Array.from(label);
  const maxChars = selected ? SELECTED_LABEL_MAX_CHARS : UNSELECTED_LABEL_MAX_CHARS;
  return glyphs.length > maxChars ? `${glyphs.slice(0, maxChars).join('')}…` : label;
}

function truncateChars(text: string, maxChars: number): string {
  const glyphs = Array.from(text);
  return glyphs.length > maxChars ? `${glyphs.slice(0, maxChars).join('')}…` : text;
}

function labelPriorityRank(item: RenderItem): number {
  const kind = item.object?.kind;
  if (kind === 'region' || kind === 'settlement' || kind === 'landmark') return 1;
  return 2;
}

function measureLabelWidth(
  context: CanvasRenderingContext2D,
  text: string,
  selected: boolean,
): number {
  if (typeof context.measureText === 'function') {
    const measured = context.measureText(text)?.width;
    if (typeof measured === 'number' && Number.isFinite(measured) && measured > 0) {
      return measured;
    }
  }
  let width = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    width += code >= 0x2e80 ? (selected ? 13.5 : 13) : selected ? 8 : 7.5;
  }
  return Math.max(12, width);
}

function fitTextToPixelWidth(
  context: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
  font: string,
  selected: boolean,
): string {
  const trimmed = text.trim();
  if (!trimmed) return '';
  context.font = font;
  if (measureLabelWidth(context, trimmed, selected) <= maxWidth) {
    return trimmed;
  }
  const glyphs = Array.from(trimmed);
  let low = 0;
  let high = glyphs.length - 1;
  let best = '…';
  while (low <= high) {
    const mid = (low + high) >> 1;
    const candidate = `${glyphs.slice(0, mid).join('').trimEnd()}…`;
    if (measureLabelWidth(context, candidate, selected) <= maxWidth) {
      best = candidate;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return best;
}

function wrapTextToPixelWidth(
  context: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
  maxLines: number,
  font: string,
  selected: boolean,
): string[] {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (!normalized) return [];
  if (maxLines <= 1) {
    return [fitTextToPixelWidth(context, normalized, maxWidth, font, selected)];
  }
  context.font = font;
  if (measureLabelWidth(context, normalized, selected) <= maxWidth) {
    return [normalized];
  }

  const lines: string[] = [];
  let remaining = normalized;
  for (let lineIndex = 0; lineIndex < maxLines && remaining.length > 0; lineIndex++) {
    if (lineIndex === maxLines - 1) {
      lines.push(fitTextToPixelWidth(context, remaining, maxWidth, font, selected));
      break;
    }
    const glyphs = Array.from(remaining);
    let low = 1;
    let high = glyphs.length;
    let fitCount = 1;
    while (low <= high) {
      const mid = (low + high) >> 1;
      const slice = glyphs.slice(0, mid).join('');
      if (measureLabelWidth(context, slice, selected) <= maxWidth) {
        fitCount = mid;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    if (fitCount >= glyphs.length) {
      lines.push(remaining);
      remaining = '';
      break;
    }
    // Prefer breaking on whitespace when wrapping spaced Latin phrases without losing too much width.
    let breakAt = fitCount;
    const rawSlice = glyphs.slice(0, fitCount).join('');
    const lastSpace = rawSlice.lastIndexOf(' ');
    if (lastSpace >= Math.floor(fitCount * 0.5)) {
      breakAt = lastSpace;
    }
    const lineText = glyphs.slice(0, breakAt).join('').trimEnd();
    lines.push(lineText || glyphs.slice(0, fitCount).join(''));
    remaining = glyphs.slice(breakAt).join('').trimStart();
  }
  return lines;
}

type RectBox = { left: number; top: number; right: number; bottom: number };

function boxesOverlap(a: RectBox, b: RectBox): boolean {
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
}

function inflateBox(box: RectBox, pad: number): RectBox {
  return {
    left: box.left - pad,
    top: box.top - pad,
    right: box.right + pad,
    bottom: box.bottom + pad,
  };
}

function boxOverlapArea(a: RectBox, b: RectBox): number {
  const ox = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left));
  const oy = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
  return ox * oy;
}

function placeUndercurrentPill(
  preferredCenters: ReadonlyArray<{ cx: number; cy: number }>,
  pillWidth: number,
  pillHeight: number,
  hasViewport: boolean,
  viewportWidth: number,
  viewportHeight: number,
  occupied: RectBox[],
): { cx: number; cy: number; left: number; top: number } {
  const MARGIN = 4;
  const GAP = 4;
  const halfW = pillWidth / 2;
  const halfH = pillHeight / 2;

  const clampCenter = (cx: number, cy: number) => {
    if (!hasViewport) return { cx, cy };
    const minX = MARGIN + halfW;
    const maxX = Math.max(minX, viewportWidth - MARGIN - halfW);
    const minY = MARGIN + halfH;
    const maxY = Math.max(minY, viewportHeight - MARGIN - halfH);
    return {
      cx: Math.max(minX, Math.min(maxX, cx)),
      cy: Math.max(minY, Math.min(maxY, cy)),
    };
  };

  const toBox = (cx: number, cy: number): RectBox => ({
    left: cx - halfW,
    top: cy - halfH,
    right: cx + halfW,
    bottom: cy + halfH,
  });

  const isFree = (box: RectBox): boolean => {
    const padded = inflateBox(box, GAP);
    return !occupied.some((existing) => boxesOverlap(padded, existing));
  };

  const isInViewport = (box: RectBox): boolean =>
    !hasViewport ||
    (box.left >= MARGIN &&
      box.top >= MARGIN &&
      box.right <= viewportWidth - MARGIN &&
      box.bottom <= viewportHeight - MARGIN);

  for (const cand of preferredCenters) {
    const rawBox = toBox(cand.cx, cand.cy);
    if (isInViewport(rawBox) && isFree(rawBox)) {
      occupied.push(rawBox);
      return { cx: cand.cx, cy: cand.cy, left: rawBox.left, top: rawBox.top };
    }
    const clamped = clampCenter(cand.cx, cand.cy);
    if (clamped.cx !== cand.cx || clamped.cy !== cand.cy) {
      const clampedBox = toBox(clamped.cx, clamped.cy);
      if (isFree(clampedBox)) {
        occupied.push(clampedBox);
        return { cx: clamped.cx, cy: clamped.cy, left: clampedBox.left, top: clampedBox.top };
      }
    }
  }

  const origin = preferredCenters[0] ?? { cx: viewportWidth / 2, cy: viewportHeight / 2 };
  const rings = [24, 42, 62, 84, 108, 136];
  const angles = 12;
  let bestFallback: { cx: number; cy: number; box: RectBox; penalty: number } | null = null;

  for (const dist of rings) {
    for (let i = 0; i < angles; i++) {
      const angle = (i * Math.PI * 2) / angles;
      const rawCx = origin.cx + Math.cos(angle) * dist;
      const rawCy = origin.cy + Math.sin(angle) * dist;
      const { cx, cy } = clampCenter(rawCx, rawCy);
      const box = toBox(cx, cy);
      if (isFree(box)) {
        occupied.push(box);
        return { cx, cy, left: box.left, top: box.top };
      }
      const padded = inflateBox(box, GAP);
      let penalty = 0;
      for (const existing of occupied) {
        penalty += boxOverlapArea(padded, existing);
      }
      if (!bestFallback || penalty < bestFallback.penalty) {
        bestFallback = { cx, cy, box, penalty };
      }
    }
  }

  const clampedOrigin = clampCenter(origin.cx, origin.cy);
  const fallback = bestFallback ?? {
    cx: clampedOrigin.cx,
    cy: clampedOrigin.cy,
    box: toBox(clampedOrigin.cx, clampedOrigin.cy),
    penalty: 0,
  };
  occupied.push(fallback.box);
  return { cx: fallback.cx, cy: fallback.cy, left: fallback.box.left, top: fallback.box.top };
}

function tracePillRect(
  context: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
): void {
  const r = Math.max(0, Math.min(radius, width / 2, height / 2));
  if (typeof context.roundRect === 'function') {
    context.roundRect(x, y, width, height, r);
    return;
  }
  context.moveTo(x + r, y);
  context.lineTo(x + width - r, y);
  context.lineTo(x + width, y + r);
  context.lineTo(x + width, y + height - r);
  context.lineTo(x + width - r, y + height);
  context.lineTo(x + r, y + height);
  context.lineTo(x, y + height - r);
  context.lineTo(x, y + r);
  context.closePath();
}

function traceQuadratic(
  context: CanvasRenderingContext2D,
  from: Point2,
  control: Point2,
  to: Point2,
): void {
  context.moveTo(from.x, from.y);
  if (typeof context.quadraticCurveTo === 'function') {
    context.quadraticCurveTo(control.x, control.y, to.x, to.y);
  } else {
    context.lineTo(control.x, control.y);
    context.lineTo(to.x, to.y);
  }
}

function paintArrowHead(
  context: CanvasRenderingContext2D,
  tip: Point2,
  from: Point2,
  size: number,
  color: string,
): void {
  const angle = Math.atan2(tip.y - from.y, tip.x - from.x);
  const spread = Math.PI / 6;
  context.beginPath();
  context.moveTo(tip.x, tip.y);
  context.lineTo(tip.x - size * Math.cos(angle - spread), tip.y - size * Math.sin(angle - spread));
  context.lineTo(tip.x - size * Math.cos(angle + spread), tip.y - size * Math.sin(angle + spread));
  context.closePath();
  context.fillStyle = color;
  context.fill();
}

function paintDiagonalHatch(
  context: CanvasRenderingContext2D,
  left: number,
  top: number,
  width: number,
  height: number,
  strokeColor: string,
  step = 9,
): void {
  context.save?.();
  if (typeof context.clip === 'function') {
    context.beginPath();
    tracePillRect(context, left, top, width, height, 6);
    context.clip();
  }
  context.strokeStyle = strokeColor;
  context.lineWidth = 1;
  context.setLineDash([]);
  context.beginPath();
  for (let offset = -height; offset < width + height; offset += step) {
    context.moveTo(left + offset, top + height);
    context.lineTo(left + offset + height, top);
  }
  context.stroke();
  context.restore?.();
}

function computeFeatureAnchor(geometry: Geometry2): Point2 | undefined {
  if (geometry.type === 'polyline' && geometry.points.length >= 2) {
    const pts = geometry.points;
    let total = 0;
    const segs: number[] = [];
    for (let i = 0; i < pts.length - 1; i++) {
      const len = Math.hypot(pts[i + 1]!.x - pts[i]!.x, pts[i + 1]!.y - pts[i]!.y);
      segs.push(len);
      total += len;
    }
    if (total <= 0) return pts[0];
    let half = total / 2;
    for (let i = 0; i < segs.length; i++) {
      const seg = segs[i]!;
      if (half <= seg || i === segs.length - 1) {
        const t = seg > 0 ? half / seg : 0.5;
        return {
          x: pts[i]!.x + (pts[i + 1]!.x - pts[i]!.x) * t,
          y: pts[i]!.y + (pts[i + 1]!.y - pts[i]!.y) * t,
        };
      }
      half -= seg;
    }
    return pts[0];
  }
  return geometryPoints(geometry)[0]?.[0];
}

function paintCoordinateGrid(
  context: CanvasRenderingContext2D,
  camera: Camera2,
  width: number,
  height: number,
  stroke: string,
  isSemanticStroke: boolean,
  topologyDots: boolean,
) {
  const step = Math.max(28, Math.min(160, Math.round(64 * camera.zoom)));
  const offsetX = ((camera.x % step) + step) % step;
  const offsetY = ((camera.y % step) + step) % step;

  if (topologyDots) {
    const dotStep = Math.max(24, Math.min(80, Math.round(36 * camera.zoom)));
    const ox = ((camera.x % dotStep) + dotStep) % dotStep;
    const oy = ((camera.y % dotStep) + dotStep) % dotStep;
    context.fillStyle = stroke;
    context.globalAlpha = isSemanticStroke ? 1 : 0.16;
    for (let x = ox; x < width; x += dotStep) {
      for (let y = oy; y < height; y += dotStep) {
        context.fillRect(x - 1, y - 1, 2, 2);
      }
    }
    context.globalAlpha = 1;
    return;
  }

  context.strokeStyle = stroke;
  context.lineWidth = 1;
  context.globalAlpha = isSemanticStroke ? 1 : 0.08;
  context.setLineDash([]);
  context.beginPath();
  for (let x = offsetX; x < width; x += step) {
    context.moveTo(x, 0);
    context.lineTo(x, height);
  }
  for (let y = offsetY; y < height; y += step) {
    context.moveTo(0, y);
    context.lineTo(width, y);
  }
  context.stroke();
  context.globalAlpha = 1;
}

function resolvePalette(colors: AtlasPaintColors) {
  const t = colors.tokens;
  const defaultFaction = (fallbackFill: string, fallbackStroke: string) => ({
    fill: fallbackFill,
    stroke: fallbackStroke,
  });
  return {
    canvasBg: t?.canvasBg || colors.background,
    gridStroke: t?.gridStroke || colors.line,
    hasSemanticGrid: Boolean(t?.gridStroke),
    nodeCardBg: t?.nodeCardBg || colors.background,
    nodeCardStroke: t?.nodeCardStroke || colors.line,
    candidateBg: t?.candidateBg || colors.fill,
    candidateStroke: t?.candidateStroke || colors.accent,
    candidateText: t?.candidateText || colors.text,
    passageOpen: t?.passageOpen || colors.line,
    passageSecret: t?.passageSecret || colors.accent,
    passageBlocked: t?.passageBlocked || colors.accent,
    routeHighlight: t?.routeHighlight || colors.accent,
    routeFootprint: t?.routeFootprint || colors.accent,
    pawnProtagonist: t?.pawnProtagonist || colors.accent,
    pawnAlly: t?.pawnAlly || colors.line,
    pawnRival: t?.pawnRival || colors.accent,
    threatBg: t?.threatBg || colors.fill,
    threatStroke: t?.threatStroke || colors.accent,
    threatText: t?.threatText || colors.text,
    damageBg: t?.damageBg || colors.fill,
    damageStroke: t?.damageStroke || colors.accent,
    damageText: t?.damageText || colors.text,
    fogFill: t?.fogFill || colors.fill,
    fogStroke: t?.fogStroke || colors.line,
    fogHatch: t?.fogHatch || colors.line,
    fogText: t?.fogText || colors.text,
    overrideBg: t?.overrideBg || colors.fill,
    overrideStroke: t?.overrideStroke || colors.line,
    overrideFg: t?.overrideFg || colors.text,
    factions:
      t?.factions && t.factions.length === 6
        ? t.factions
        : Array.from({ length: 6 }, () => defaultFaction(colors.fill, colors.line)),
  };
}

export function paintAtlas(
  context: CanvasRenderingContext2D,
  items: RenderItem[],
  camera: Camera2,
  selection: string[],
  previews: Record<string, Geometry2>,
  drawing: Point2[],
  colors: AtlasPaintColors,
  width: number,
  height: number,
  vertices: boolean,
  backgroundImage?: AtlasPaintImage,
  options?: AtlasPaintOptions,
) {
  let imageFailure: string | undefined;
  const pal = resolvePalette(colors);
  const viewMode = options?.viewMode ?? 'region';
  const isCardMode = viewMode === 'topology' || viewMode === 'floor';
  const visibility = options?.overlayVisibility ?? {};
  const showPawns = visibility.pawns !== false;
  const showThreats = visibility.rivalThreat !== false;
  const showDamage = visibility.battleDamage !== false;
  const showFactions = visibility.factionTerritory !== false;
  const showFootprints = visibility.unitFootprint !== false;
  const showMetrics = visibility.systemMetrics !== false;
  const showFog = visibility.fogLayer !== false;
  const fontFamily = colors.fontFamily || 'sans-serif';
  context.clearRect(0, 0, width, height);
  if (!options?.transparentBackdrop && pal.canvasBg) {
    context.fillStyle = pal.canvasBg;
    context.fillRect(0, 0, width, height);
  }
  if (!options?.hideGrid && pal.gridStroke) {
    paintCoordinateGrid(
      context,
      camera,
      width,
      height,
      pal.gridStroke,
      pal.hasSemanticGrid,
      isCardMode,
    );
  }

  if (backgroundImage) {
    const { image, placement, width: imageWidth, height: imageHeight } = backgroundImage;
    const project = (pixel: Point2) =>
      worldToScreen(atlasImagePixelToPlane(placement, pixel, backgroundImage), camera);
    const origin = project({ x: 0, y: 0 });
    const x = project({ x: imageWidth, y: 0 });
    const y = project({ x: 0, y: imageHeight });
    const matrix: [number, number, number, number, number, number] = [
      (x.x - origin.x) / imageWidth,
      (x.y - origin.y) / imageWidth,
      (y.x - origin.x) / imageHeight,
      (y.y - origin.y) / imageHeight,
      origin.x,
      origin.y,
    ];
    if (!matrix.every(Number.isFinite))
      imageFailure = 'atlas:base-image-screen-transform-unavailable';
    else {
      context.save?.();
      try {
        if (options?.cornerAlign) {
          context.globalAlpha = options.cornerAlign.opacity ?? 0.62;
        }
        context.transform(...matrix);
        context.drawImage(image, 0, 0, imageWidth, imageHeight);
      } catch (error) {
        imageFailure = error instanceof Error ? error.message : String(error);
      } finally {
        context.restore?.();
      }
    }
  }

  const pathRing = (points: Point2[], close: boolean) => {
    points.forEach((point, index) => {
      const screen = worldToScreen(point, camera);
      if (index === 0) context.moveTo(screen.x, screen.y);
      else context.lineTo(screen.x, screen.y);
    });
    if (close) context.closePath();
  };

  // Pre-compute screen anchors per objectId for connections, routes, pawns, threats
  const objectScreenAnchor = new Map<string, Point2>();
  for (const item of items) {
    if (!item.object) continue;
    const geom = previews[item.feature.featureId] ?? item.geometry;
    const anchor = extractGeometryAnchor(geom);
    if (anchor) objectScreenAnchor.set(item.object.objectId, worldToScreen(anchor, camera));
  }

  const deferredTexts: DeferredTextDraw[] = [];
  const pendingEdgePills: PendingEdgePill[] = [];
  const connectionCurves = new Map<string, { from: Point2; control: Point2; to: Point2 }>();

  // ── Pass 1B: Connections / Passages ──
  if (options?.connections && options.connections.length > 0) {
    const pairCounts = new Map<string, number>();
    const pairSeen = new Map<string, number>();
    const drawable = options.connections.filter((conn) => {
      if (conn.hiddenByFog && showFog && !conn.showLockedOutline) return false;
      return objectScreenAnchor.has(conn.fromObjectId) && objectScreenAnchor.has(conn.toObjectId);
    });
    for (const conn of drawable) {
      const key = [conn.fromObjectId, conn.toObjectId].sort().join('::');
      pairCounts.set(key, (pairCounts.get(key) ?? 0) + 1);
    }

    for (const conn of drawable) {
      const fromPt = objectScreenAnchor.get(conn.fromObjectId)!;
      const toPt = objectScreenAnchor.get(conn.toObjectId)!;
      const key = [conn.fromObjectId, conn.toObjectId].sort().join('::');
      const idx = pairSeen.get(key) ?? 0;
      pairSeen.set(key, idx + 1);
      const total = pairCounts.get(key) ?? 1;
      const control = computeQuadraticEdgeControlPoint(fromPt, toPt, idx, total);
      connectionCurves.set(conn.connectionId, { from: fromPt, control, to: toPt });

      const strokeColor = conn.selected
        ? colors.accent
        : conn.isCandidate
          ? pal.candidateStroke
          : conn.status === 'blocked'
            ? pal.passageBlocked
            : conn.status === 'secret'
              ? pal.passageSecret
              : pal.passageOpen;

      context.save?.();
      if (conn.hiddenByFog && showFog) {
        context.globalAlpha = 0.24;
      } else if (conn.status === 'blocked') {
        context.globalAlpha = 0.85;
      }

      if (conn.selected || conn.hovered) {
        context.beginPath();
        traceQuadratic(context, fromPt, control, toPt);
        context.strokeStyle = colors.accent;
        context.lineWidth = conn.selected ? 6 : 4.5;
        context.globalAlpha = 0.22;
        context.setLineDash([]);
        context.stroke();
        context.globalAlpha = 1;
      }

      context.beginPath();
      traceQuadratic(context, fromPt, control, toPt);
      context.strokeStyle = strokeColor;
      context.lineWidth = conn.selected ? 2.75 : conn.hovered ? 2.25 : 1.75;
      if (conn.isCandidate) context.setLineDash([6, 4]);
      else if (conn.status === 'secret') context.setLineDash([5, 5]);
      else if (conn.status === 'blocked') context.setLineDash([4, 4]);
      else if (conn.status === 'conditional') context.setLineDash([8, 4]);
      else context.setLineDash([]);
      context.stroke();
      context.setLineDash([]);

      const mid = evaluateQuadraticBezier(fromPt, control, toPt, 0.5);
      if (conn.direction === 'forward') {
        const before = evaluateQuadraticBezier(fromPt, control, toPt, 0.62);
        const arrowTip = evaluateQuadraticBezier(fromPt, control, toPt, 0.72);
        paintArrowHead(context, arrowTip, before, 7, strokeColor);
      }

      if (conn.status === 'blocked') {
        const s = 5;
        context.beginPath();
        context.moveTo(mid.x - s, mid.y - s);
        context.lineTo(mid.x + s, mid.y + s);
        context.moveTo(mid.x + s, mid.y - s);
        context.lineTo(mid.x - s, mid.y + s);
        context.strokeStyle = pal.passageBlocked;
        context.lineWidth = 2;
        context.stroke();
      } else if (conn.status === 'conditional') {
        const d = 4.5;
        context.beginPath();
        context.moveTo(mid.x, mid.y - d);
        context.lineTo(mid.x + d, mid.y);
        context.lineTo(mid.x, mid.y + d);
        context.lineTo(mid.x - d, mid.y);
        context.closePath();
        context.fillStyle = pal.canvasBg;
        context.fill();
        context.strokeStyle = strokeColor;
        context.lineWidth = 1.5;
        context.stroke();
      }

      const edgeLabel = formatAtlasRouteLabel(conn.label, conn.durationLabel);
      if (
        edgeLabel &&
        !conn.hiddenByFog &&
        (camera.zoom >= 0.65 || conn.selected || conn.hovered)
      ) {
        const text = truncateChars(edgeLabel, 18);
        const color = conn.status === 'blocked' ? pal.damageText : colors.text;
        const w = measureLabelWidth(context, text, false) + 10;
        pendingEdgePills.push({ text, conn, fromPt, toPt, mid, w, color, stroke: strokeColor });
      }
      context.restore?.();
    }
  }

  // ── Pass 1C: Route Highlights, StoryUnit Footprints & DeepInquiry Preview ──
  if (options?.routes && options.routes.length > 0) {
    for (const route of options.routes) {
      if (route.kind === 'footprint' && !showFootprints) continue;
      const pts = route.objectIds
        .map((id) => ({ id, pt: objectScreenAnchor.get(id) }))
        .filter((entry): entry is { id: string; pt: Point2 } => Boolean(entry.pt));
      if (pts.length >= 2) {
        const isPrimaryRoute = route.kind === 'route';
        const isPreview = route.kind === 'inquiry-preview';
        const strokeColor = isPrimaryRoute || isPreview ? pal.routeHighlight : pal.routeFootprint;

        context.save?.();
        if (isPrimaryRoute) {
          // Outer soft glow halo
          context.beginPath();
          for (let i = 0; i < pts.length - 1; i++) {
            const connId = route.connectionIds?.[i];
            const curve = connId ? connectionCurves.get(connId) : undefined;
            if (curve) traceQuadratic(context, curve.from, curve.control, curve.to);
            else {
              context.moveTo(pts[i]!.pt.x, pts[i]!.pt.y);
              context.lineTo(pts[i + 1]!.pt.x, pts[i + 1]!.pt.y);
            }
          }
          context.strokeStyle = pal.routeHighlight;
          context.lineWidth = 8;
          context.globalAlpha = 0.2;
          context.setLineDash([]);
          context.stroke();
        }

        context.beginPath();
        for (let i = 0; i < pts.length - 1; i++) {
          const connId = route.connectionIds?.[i];
          const curve = connId ? connectionCurves.get(connId) : undefined;
          if (curve) traceQuadratic(context, curve.from, curve.control, curve.to);
          else {
            context.moveTo(pts[i]!.pt.x, pts[i]!.pt.y);
            context.lineTo(pts[i + 1]!.pt.x, pts[i + 1]!.pt.y);
          }
        }
        context.strokeStyle = strokeColor;
        context.lineWidth = isPrimaryRoute ? 3.5 : isPreview ? 3 : 2.5;
        context.globalAlpha = isPreview ? 0.68 : 1;
        context.setLineDash(isPrimaryRoute ? [] : isPreview ? [10, 5] : [7, 5]);
        context.stroke();
        context.setLineDash([]);

        // Direction arrowheads along steps
        for (let i = 0; i < pts.length - 1; i++) {
          const a = pts[i]!.pt;
          const b = pts[i + 1]!.pt;
          const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
          paintArrowHead(context, mid, a, 7.5, strokeColor);
        }
        context.restore?.();
      }

      if (route.numbered) {
        pts.forEach(({ pt }, stepIdx) => {
          const bx = pt.x - 16;
          const by = pt.y - 16;
          context.beginPath();
          context.arc(bx, by, 9, 0, Math.PI * 2);
          context.fillStyle = pal.routeHighlight;
          context.fill();
          context.strokeStyle = pal.canvasBg;
          context.lineWidth = 1.5;
          context.stroke();
          deferredTexts.push({
            text: String(stepIdx + 1),
            x: bx,
            y: by + 0.5,
            font: `600 12px ${fontFamily}`,
            fillStyle: pal.canvasBg,
            align: 'center',
            baseline: 'middle',
          });
        });
      }
    }
  }

  // ── Pass 1D: Rival Approach Threat Warnings ──
  if (showThreats && options?.threats && options.threats.length > 0) {
    for (const threat of options.threats) {
      const fromPt = objectScreenAnchor.get(threat.fromObjectId);
      const toPt = objectScreenAnchor.get(threat.toObjectId);
      if (!fromPt || !toPt) continue;
      const control = computeQuadraticEdgeControlPoint(fromPt, toPt, 1, 2);
      context.save?.();
      context.beginPath();
      traceQuadratic(context, fromPt, control, toPt);
      context.strokeStyle = pal.threatStroke;
      context.lineWidth = 2.5;
      context.setLineDash([6, 4]);
      context.stroke();
      context.setLineDash([]);
      const before = evaluateQuadraticBezier(fromPt, control, toPt, 0.72);
      const tip = evaluateQuadraticBezier(fromPt, control, toPt, 0.85);
      paintArrowHead(context, tip, before, 9, pal.threatStroke);
      context.restore?.();

      if (threat.label) {
        const mid = evaluateQuadraticBezier(fromPt, control, toPt, 0.5);
        const clipped = truncateChars(threat.label, 22);
        const w = measureLabelWidth(context, clipped, true) + 14;
        deferredTexts.push({
          text: clipped,
          x: mid.x,
          y: mid.y,
          font: `600 12px ${fontFamily}`,
          fillStyle: pal.threatText,
          align: 'center',
          baseline: 'middle',
          pill: {
            left: mid.x - w / 2,
            top: mid.y - 10,
            width: w,
            height: 20,
            radius: 10,
            fill: pal.threatBg,
            stroke: pal.threatStroke,
            alpha: 0.96,
          },
        });
      }
    }
  }

  // ── Pass 1E: Spatial Objects, Region Geometry & Mode B Topology Cards ──
  const occupiedBoxes: ScreenBox[] = [];
  const labelCandidates: LabelCandidate[] = [];

  for (let order = 0; order < items.length; order++) {
    const item = items[order]!;
    const geometry = previews[item.feature.featureId] ?? item.geometry;
    const selected = selection.includes(item.feature.featureId);
    const meta = item.object ? options?.objectMeta?.[item.object.objectId] : undefined;
    const isCandidate = item.object?.adoption === 'candidate';
    const isHiddenByFog = showFog && meta?.fog?.state === 'secret-hidden';
    const isRumoredFog = showFog && meta?.fog?.state === 'rumored';
    const isAuthorSecret = showFog && meta?.fog?.state === 'secret-author-badge';
    const hasDamage = showDamage && Boolean(meta?.damageState);
    const factionColors =
      showFactions && meta?.factionIndex !== undefined
        ? pal.factions[meta.factionIndex % pal.factions.length]
        : undefined;

    context.lineWidth = selected ? 2.5 : 1.5;
    context.strokeStyle = selected
      ? colors.accent
      : meta?.highlighted
        ? pal.routeHighlight
        : isCandidate && options
          ? pal.candidateStroke
          : hasDamage
            ? pal.damageStroke
            : factionColors
              ? factionColors.stroke
              : colors.line;
    context.fillStyle = isCandidate && options ? pal.candidateBg : colors.fill;
    context.setLineDash(isCandidate ? [5, 4] : []);

    if (isCardMode && geometry.type === 'point') {
      const screen = worldToScreen(geometry.point, camera);
      const box = buildCardBox(screen, camera.zoom);
      context.save?.();
      context.beginPath();
      tracePillRect(context, box.left, box.top, box.width, box.height, 8);
      context.fillStyle = isHiddenByFog
        ? pal.fogFill
        : isCandidate
          ? pal.candidateBg
          : pal.nodeCardBg;
      context.fill();
      const stripeColor = selected
        ? colors.accent
        : hasDamage
          ? pal.damageStroke
          : isHiddenByFog
            ? pal.fogStroke
            : isCandidate
              ? pal.candidateStroke
              : factionColors
                ? factionColors.stroke
                : colors.accent;
      context.beginPath();
      tracePillRect(context, box.left + 1, box.top + 1, 4, box.height - 2, 2);
      context.fillStyle = stripeColor;
      context.fill();
      if (isHiddenByFog || isRumoredFog) {
        paintDiagonalHatch(context, box.left, box.top, box.width, box.height, pal.fogHatch, 10);
      } else if (hasDamage) {
        paintDiagonalHatch(context, box.right - 34, box.top + 2, 32, 18, pal.damageStroke, 6);
      }
      context.beginPath();
      tracePillRect(context, box.left, box.top, box.width, box.height, 8);
      context.strokeStyle = selected
        ? colors.accent
        : meta?.highlighted
          ? pal.routeHighlight
          : isHiddenByFog
            ? pal.fogStroke
            : isCandidate
              ? pal.candidateStroke
              : hasDamage
                ? pal.damageStroke
                : pal.nodeCardStroke;
      context.lineWidth = selected || meta?.highlighted ? 2.25 : 1.25;
      context.setLineDash(isCandidate || isAuthorSecret ? [5, 4] : []);
      context.stroke();
      context.setLineDash([]);
      context.restore?.();

      occupiedBoxes.push({
        left: box.left,
        top: box.top,
        right: box.right,
        bottom: box.bottom,
        ownerFeatureId: item.feature.featureId,
        kind: 'card',
      });

      const rawTitle = isHiddenByFog
        ? (meta?.fog?.facadeTitle ?? options?.fogUnknownLabel ?? '?')
        : isRumoredFog && meta?.fog?.facadeTitle
          ? meta.fog.facadeTitle
          : (item.feature.presentation.label ??
            item.label ??
            item.object?.title ??
            item.feature.annotation ??
            '');

      // Secondary status/metric line inside card
      const subBits: string[] = [];
      if (isAuthorSecret && options?.secretBadgeLabel) subBits.push(options.secretBadgeLabel);
      if (hasDamage && meta?.damageLabel) {
        subBits.push(
          options?.statusLabels?.[meta.damageLabel] ??
            DEFAULT_STATUS_LABELS[meta.damageLabel] ??
            meta.damageLabel,
        );
      } else if (hasDamage && meta?.damageState) {
        subBits.push(
          options?.statusLabels?.[meta.damageState] ??
            DEFAULT_STATUS_LABELS[meta.damageState] ??
            meta.damageState,
        );
      }
      if (showMetrics && meta?.metricBadge) subBits.push(meta.metricBadge);
      else if (meta?.factionLabel && showFactions) subBits.push(meta.factionLabel);

      const textPadLeft = 12;
      const textPadRight = 10;
      const maxCardTextWidth = Math.max(24, box.width - textPadLeft - textPadRight);
      const cardClipRect = {
        left: box.left + 6,
        top: box.top + 3,
        width: Math.max(0, box.width - 12),
        height: Math.max(0, box.height - 6),
      };
      const titleFont = `${selected ? '600 ' : '500 '}13px ${fontFamily}`;
      const titleColor = isHiddenByFog
        ? pal.fogText
        : isCandidate
          ? pal.candidateText
          : colors.text;
      const hasSubLine = subBits.length > 0 && box.height >= 46;
      const allowTwoLineTitle = !hasSubLine && box.height >= 50;
      const titleLines = wrapTextToPixelWidth(
        context,
        rawTitle,
        maxCardTextWidth,
        allowTwoLineTitle ? 2 : 1,
        titleFont,
        selected,
      );

      if (titleLines.length === 2) {
        const lineGap = Math.min(18, Math.max(15, Math.round(box.height * 0.27)));
        const centerY = box.top + box.height / 2;
        titleLines.forEach((line, idx) => {
          deferredTexts.push({
            text: line,
            x: box.left + textPadLeft,
            y: centerY + (idx === 0 ? -lineGap / 2 : lineGap / 2),
            font: titleFont,
            fillStyle: titleColor,
            align: 'left',
            baseline: 'middle',
            clipRect: cardClipRect,
          });
        });
      } else if (titleLines.length === 1) {
        deferredTexts.push({
          text: titleLines[0]!,
          x: box.left + textPadLeft,
          y: box.top + (hasSubLine ? Math.min(22, box.height * 0.36) : box.height / 2),
          font: titleFont,
          fillStyle: titleColor,
          align: 'left',
          baseline: 'middle',
          clipRect: cardClipRect,
        });
      }

      if (hasSubLine) {
        const subFont = `12px ${fontFamily}`;
        deferredTexts.push({
          text: fitTextToPixelWidth(context, subBits.join(' · '), maxCardTextWidth, subFont, false),
          x: box.left + textPadLeft,
          y: box.top + Math.min(box.height - 14, 42),
          font: subFont,
          fillStyle: hasDamage ? pal.damageText : isHiddenByFog ? pal.fogText : colors.text,
          align: 'left',
          baseline: 'middle',
          clipRect: cardClipRect,
        });
      }

      if (meta?.fog?.misbeliefNote && !isHiddenByFog) {
        const noteText = truncateChars(meta.fog.misbeliefNote, 18);
        const w = measureLabelWidth(context, noteText, false) + 12;
        deferredTexts.push({
          text: noteText,
          x: screen.x,
          y: box.bottom + 12,
          font: `12px ${fontFamily}`,
          fillStyle: pal.overrideFg,
          align: 'center',
          baseline: 'middle',
          pill: {
            left: screen.x - w / 2,
            top: box.bottom + 3,
            width: w,
            height: 18,
            radius: 9,
            fill: pal.overrideBg,
            stroke: pal.overrideStroke,
            alpha: 0.94,
          },
        });
      }
      continue;
    }

    // Mode A (Region) & General Geometry Rendering
    if (geometry.type === 'terrain') {
      for (let row = 0; row < geometry.height; row++) {
        for (let col = 0; col < geometry.width; col++) {
          const value = geometry.values[row * geometry.width + col] ?? 0;
          const x = geometry.origin.x + col * geometry.cellSize;
          const y = geometry.origin.y + row * geometry.cellSize;
          context.beginPath();
          pathRing(
            [
              { x, y },
              { x: x + geometry.cellSize, y },
              { x: x + geometry.cellSize, y: y + geometry.cellSize },
              { x, y: y + geometry.cellSize },
            ],
            true,
          );
          context.fillStyle = value <= (geometry.waterLevel ?? 0) ? colors.water : colors.fill;
          context.globalAlpha = 0.35 + Math.min(0.55, Math.abs(value) * 0.3);
          context.fill();
        }
      }
      context.globalAlpha = 1;
    } else if (geometry.type === 'point') {
      const screen = worldToScreen(geometry.point, camera);
      const radius = selected ? 7 : 5;

      // Optional faction territory aura ring
      if (factionColors && !isHiddenByFog) {
        context.beginPath();
        context.arc(screen.x, screen.y, radius + 11, 0, Math.PI * 2);
        context.fillStyle = factionColors.fill;
        context.fill();
        context.strokeStyle = factionColors.stroke;
        context.lineWidth = 1;
        context.setLineDash([3, 3]);
        context.stroke();
        context.setLineDash(isCandidate ? [5, 4] : []);
      }

      // Optional phase-stage highlight ring
      if (meta?.highlighted) {
        context.beginPath();
        context.arc(screen.x, screen.y, radius + 9, 0, Math.PI * 2);
        context.strokeStyle = pal.routeHighlight;
        context.lineWidth = 2;
        context.stroke();
      }

      // Restore primary point styles
      context.lineWidth = selected ? 2.5 : 1.5;
      context.strokeStyle = selected
        ? colors.accent
        : isHiddenByFog
          ? pal.fogStroke
          : hasDamage
            ? pal.damageStroke
            : isCandidate && options
              ? pal.candidateStroke
              : colors.line;
      context.fillStyle = isHiddenByFog
        ? pal.fogFill
        : hasDamage
          ? pal.damageBg
          : isCandidate && options
            ? pal.candidateBg
            : colors.fill;

      context.beginPath();
      context.arc(screen.x, screen.y, radius, 0, Math.PI * 2);
      context.fill();
      context.stroke();

      const kind = item.object?.kind;
      let markerExtent = radius;
      if (kind === 'settlement') {
        markerExtent = radius + 3.5;
        context.beginPath();
        context.arc(screen.x, screen.y, markerExtent, 0, Math.PI * 2);
        context.stroke();
      } else if (kind === 'building') {
        const s = radius + 3;
        markerExtent = s;
        context.beginPath();
        context.moveTo(screen.x - s, screen.y - s);
        context.lineTo(screen.x + s, screen.y - s);
        context.lineTo(screen.x + s, screen.y + s);
        context.lineTo(screen.x - s, screen.y + s);
        context.closePath();
        context.stroke();
      } else if (kind === 'landmark') {
        const d = radius + 4;
        markerExtent = d;
        context.beginPath();
        context.moveTo(screen.x, screen.y - d);
        context.lineTo(screen.x + d, screen.y);
        context.lineTo(screen.x, screen.y + d);
        context.lineTo(screen.x - d, screen.y);
        context.closePath();
        context.stroke();
      }

      // Battle damage crack cross over pin
      if (hasDamage) {
        const c = markerExtent + 2;
        context.beginPath();
        context.moveTo(screen.x - c, screen.y - c);
        context.lineTo(screen.x + c, screen.y + c);
        context.moveTo(screen.x + c, screen.y - c);
        context.lineTo(screen.x - c, screen.y + c);
        context.strokeStyle = pal.damageStroke;
        context.lineWidth = 1.75;
        context.setLineDash([]);
        context.stroke();
      }

      // Fog veil circle over hidden point
      if (isHiddenByFog) {
        const fogR = markerExtent + 8;
        context.beginPath();
        context.arc(screen.x, screen.y, fogR, 0, Math.PI * 2);
        context.fillStyle = pal.fogFill;
        context.fill();
        context.strokeStyle = pal.fogStroke;
        context.lineWidth = 1.25;
        context.setLineDash([4, 3]);
        context.stroke();
        context.setLineDash([]);
      }

      occupiedBoxes.push({
        left: screen.x - markerExtent,
        top: screen.y - markerExtent,
        right: screen.x + markerExtent,
        bottom: screen.y + markerExtent,
        ownerFeatureId: item.feature.featureId,
        kind: 'pin',
      });

      // Optional system metric pill under pin
      if (showMetrics && meta?.metricBadge && !isHiddenByFog) {
        const badgeText = truncateChars(meta.metricBadge, 16);
        const w = measureLabelWidth(context, badgeText, false) + 10;
        const metricTop = screen.y + markerExtent + (isAuthorSecret ? 22 : 5);
        const metricLeft = screen.x - w / 2;
        const metricHeight = 18;
        deferredTexts.push({
          text: badgeText,
          x: screen.x,
          y: metricTop + metricHeight / 2,
          font: `12px ${fontFamily}`,
          fillStyle: pal.overrideFg,
          align: 'center',
          baseline: 'middle',
          pill: {
            left: metricLeft,
            top: metricTop,
            width: w,
            height: metricHeight,
            radius: 4,
            fill: pal.overrideBg,
            stroke: pal.overrideStroke,
            alpha: 0.94,
          },
        });
        occupiedBoxes.push({
          left: metricLeft - 2,
          top: metricTop - 2,
          right: metricLeft + w + 2,
          bottom: metricTop + metricHeight + 2,
          ownerFeatureId: item.feature.featureId,
          kind: 'badge',
        });
      }

      // Author unrevealed secret marker (high-contrast opaque backing plate)
      if (isAuthorSecret && options?.secretBadgeLabel) {
        const badgeText = truncateChars(options.secretBadgeLabel, 12);
        const w = measureLabelWidth(context, badgeText, false) + 12;
        const secretLeft = screen.x - w / 2;
        const secretTop = screen.y - markerExtent - 24;
        const secretHeight = 19;
        deferredTexts.push({
          text: badgeText,
          x: screen.x,
          y: secretTop + secretHeight / 2,
          font: `600 12px ${fontFamily}`,
          fillStyle: colors.text,
          align: 'center',
          baseline: 'middle',
          pill: {
            left: secretLeft,
            top: secretTop,
            width: w,
            height: secretHeight,
            radius: 9,
            backingFill: pal.nodeCardBg,
            backingAlpha: 0.96,
            fill: pal.fogFill,
            stroke: pal.fogStroke,
            strokeWidth: 1.25,
            alpha: 0.94,
          },
        });
        occupiedBoxes.push({
          left: secretLeft - 2,
          top: secretTop - 2,
          right: secretLeft + w + 2,
          bottom: secretTop + secretHeight + 2,
          ownerFeatureId: item.feature.featureId,
          kind: 'badge',
        });
      }
    } else {
      context.beginPath();
      geometryPoints(geometry).forEach((ring) => pathRing(ring, geometry.type === 'polygon'));
      if (geometry.type === 'polygon') {
        if (isHiddenByFog) {
          context.fillStyle = pal.fogFill;
          context.globalAlpha = 1;
          context.fill('evenodd');
        } else if (hasDamage) {
          context.fillStyle = pal.damageBg;
          context.globalAlpha = 1;
          context.fill('evenodd');
        } else if (factionColors) {
          context.fillStyle = factionColors.fill;
          context.globalAlpha = 1;
          context.fill('evenodd');
        } else {
          context.fillStyle = item.object?.kind === 'water' ? colors.water : colors.fill;
          context.globalAlpha =
            item.object?.kind === 'region' ? 0.18 : item.object?.kind === 'water' ? 0.55 : 0.8;
          context.fill('evenodd');
          context.globalAlpha = 1;
        }
      }
      context.stroke();

      // Diagonal hatch overlay for fogged or battle-damaged polygons
      if (geometry.type === 'polygon' && (isHiddenByFog || hasDamage)) {
        const pts = geometry.exterior.map((p) => worldToScreen(p, camera));
        const minX = Math.min(...pts.map((p) => p.x));
        const minY = Math.min(...pts.map((p) => p.y));
        const maxX = Math.max(...pts.map((p) => p.x));
        const maxY = Math.max(...pts.map((p) => p.y));
        if (maxX - minX > 10 && maxY - minY > 10) {
          paintDiagonalHatch(
            context,
            minX,
            minY,
            maxX - minX,
            maxY - minY,
            isHiddenByFog ? pal.fogHatch : pal.damageStroke,
            11,
          );
        }
      }
    }

    context.setLineDash([]);
    const anchor = computeFeatureAnchor(geometry);
    const rawLabel = isHiddenByFog
      ? (meta?.fog?.facadeTitle ?? options?.fogUnknownLabel)
      : isRumoredFog && meta?.fog?.facadeTitle
        ? meta.fog.facadeTitle
        : (item.feature.presentation.label ??
          item.label ??
          item.object?.title ??
          item.feature.annotation);

    if (anchor && rawLabel) {
      labelCandidates.push({
        featureId: item.feature.featureId,
        rawLabel,
        screen: worldToScreen(anchor, camera),
        selected,
        priorityRank: labelPriorityRank(item),
        order,
        foggy: isHiddenByFog || isRumoredFog,
      });
    }

    if (vertices && selected && geometry.type !== 'terrain') {
      context.fillStyle = colors.accent;
      geometryPoints(geometry).forEach((ring) =>
        ring.forEach((point) => {
          const screen = worldToScreen(point, camera);
          context.fillRect(screen.x - 3, screen.y - 3, 6, 6);
        }),
      );
    }
  }

  // ── Pass 1F: Character Pawns (Grouped per Object, Max 3 + "+N" cluster) ──
  if (showPawns && options?.pawns && options.pawns.length > 0) {
    const byObject = new Map<string, AtlasPaintPawn[]>();
    for (const pawn of options.pawns) {
      if (!objectScreenAnchor.has(pawn.objectId)) continue;
      const list = byObject.get(pawn.objectId) ?? [];
      list.push(pawn);
      byObject.set(pawn.objectId, list);
    }
    const roleRank = (role: AtlasPaintPawn['role']) =>
      role === 'protagonist' ? 0 : role === 'rival' ? 1 : 2;
    for (const [objectId, pawns] of byObject) {
      const anchor = objectScreenAnchor.get(objectId)!;
      const ordered = [...pawns].sort((a, b) => roleRank(a.role) - roleRank(b.role));
      const overflow = ordered.length > 3 ? ordered.length - 2 : 0;
      const shown = overflow > 0 ? ordered.slice(0, 2) : ordered;
      const baseOffsetX = isCardMode ? 52 : 16;
      const baseOffsetY = isCardMode ? -26 : -16;

      shown.forEach((pawn, index) => {
        const px = anchor.x + baseOffsetX + index * 18;
        const py = anchor.y + baseOffsetY;
        const fill =
          pawn.role === 'protagonist'
            ? pal.pawnProtagonist
            : pawn.role === 'rival'
              ? pal.pawnRival
              : pal.pawnAlly;
        if (pawn.role === 'protagonist') {
          context.beginPath();
          context.arc(px, py, 13, 0, Math.PI * 2);
          context.strokeStyle = fill;
          context.lineWidth = 1.75;
          context.stroke();
        }
        context.beginPath();
        context.arc(px, py, 10, 0, Math.PI * 2);
        context.fillStyle = fill;
        context.fill();
        context.strokeStyle = pal.canvasBg;
        context.lineWidth = 1.5;
        context.stroke();

        deferredTexts.push({
          text: pawn.initial,
          x: px,
          y: py + 0.5,
          font: `600 12px ${fontFamily}`,
          fillStyle: pal.canvasBg,
          align: 'center',
          baseline: 'middle',
        });
      });

      if (overflow > 0) {
        const px = anchor.x + baseOffsetX + shown.length * 18;
        const py = anchor.y + baseOffsetY;
        context.beginPath();
        context.arc(px, py, 10, 0, Math.PI * 2);
        context.fillStyle = pal.nodeCardStroke;
        context.fill();
        context.strokeStyle = pal.canvasBg;
        context.lineWidth = 1.5;
        context.stroke();
        deferredTexts.push({
          text: `+${overflow}`,
          x: px,
          y: py + 0.5,
          font: `600 12px ${fontFamily}`,
          fillStyle: pal.canvasBg,
          align: 'center',
          baseline: 'middle',
        });
      }
    }
  }

  // ── Pass 1G: Base Image 4-Corner Visual Align Overlay ──
  if (options?.cornerAlign) {
    const quad = placementToQuad(options.cornerAlign.placement);
    const tl = worldToScreen(quad.tl, camera);
    const tr = worldToScreen(quad.tr, camera);
    const br = worldToScreen(quad.br, camera);
    const bl = worldToScreen(quad.bl, camera);
    const center = worldToScreen(quad.center, camera);

    context.save?.();
    context.beginPath();
    context.moveTo(tl.x, tl.y);
    context.lineTo(tr.x, tr.y);
    context.lineTo(br.x, br.y);
    context.lineTo(bl.x, bl.y);
    context.closePath();
    context.strokeStyle = colors.accent;
    context.lineWidth = 2;
    context.setLineDash([6, 4]);
    context.stroke();

    // Subtle diagonals
    context.beginPath();
    context.moveTo(tl.x, tl.y);
    context.lineTo(br.x, br.y);
    context.moveTo(tr.x, tr.y);
    context.lineTo(bl.x, bl.y);
    context.lineWidth = 1;
    context.globalAlpha = 0.35;
    context.stroke();
    context.globalAlpha = 1;
    context.setLineDash([]);

    // Center move handle
    context.beginPath();
    context.arc(center.x, center.y, 6, 0, Math.PI * 2);
    context.fillStyle = options.cornerAlign.activeHandle === 'move' ? colors.accent : pal.canvasBg;
    context.fill();
    context.strokeStyle = colors.accent;
    context.lineWidth = 2;
    context.stroke();

    // 4 Corner drag handles
    const handles: Array<[BaseImageDragHandle, Point2]> = [
      ['tl', tl],
      ['tr', tr],
      ['br', br],
      ['bl', bl],
    ];
    for (const [handleKey, pt] of handles) {
      const active = options.cornerAlign.activeHandle === handleKey;
      const half = active ? 7 : 6;
      context.beginPath();
      tracePillRect(context, pt.x - half, pt.y - half, half * 2, half * 2, 3);
      context.fillStyle = active ? colors.accent : pal.canvasBg;
      context.fill();
      context.strokeStyle = colors.accent;
      context.lineWidth = 2;
      context.stroke();
    }
    context.restore?.();
  }

  // ── Wave 9A Batch 9A.3 Stage A: Read-only Undercurrent Geometry (rings & ripple arrows before any text) ──
  const ucLayer = options?.undercurrentLayer;
  const ucPillFont = `600 12px ${fontFamily}`;
  const ucColor = ucLayer?.colors?.undercurrent || colors.accent || colors.line;
  const ucBg = ucLayer?.colors?.undercurrentBg || pal.nodeCardBg;
  const rippleColor = ucLayer?.colors?.ripple || ucColor;
  const rippleBg = ucLayer?.colors?.rippleBg || ucBg;
  const actorColor = ucLayer?.colors?.actorActive || ucColor;
  const actorBg = ucLayer?.colors?.actorActiveBg || ucBg;

  interface PendingUndercurrentPill {
    text: string;
    width: number;
    height: number;
    fillStyle: string;
    tintFill: string;
    stroke: string;
    preferredCenters: Array<{ cx: number; cy: number }>;
  }
  const pendingUndercurrentPills: PendingUndercurrentPill[] = [];

  if (ucLayer?.enabled) {
    // 1) Faction pressure rings (geometry first)
    for (const ring of ucLayer.pressureRings) {
      const center = objectScreenAnchor.get(ring.objectId);
      if (!center) continue;
      const normalized = Math.max(0, Math.min(100, ring.pressureLevel));
      const radius = 22 + (normalized / 100) * 18;
      context.save?.();
      context.beginPath();
      context.arc(center.x, center.y, radius, 0, Math.PI * 2);
      context.fillStyle = rippleBg;
      context.globalAlpha = 0.28;
      context.fill();
      context.globalAlpha = 0.92;
      context.strokeStyle = rippleColor;
      context.lineWidth = 2;
      context.setLineDash([6, 4]);
      context.stroke();
      context.setLineDash([]);
      context.restore?.();

      if (ring.label) {
        const clipped = truncateChars(ring.label, 18);
        context.font = ucPillFont;
        const pillW = measureLabelWidth(context, clipped, false) + 14;
        const pillH = 20;
        pendingUndercurrentPills.push({
          text: clipped,
          width: pillW,
          height: pillH,
          fillStyle: rippleColor,
          tintFill: rippleBg,
          stroke: rippleColor,
          preferredCenters: [
            { cx: center.x, cy: center.y + radius + 13 },
            { cx: center.x, cy: center.y - radius - 13 },
            { cx: center.x + radius + pillW / 2 + 6, cy: center.y },
            { cx: center.x - radius - pillW / 2 - 6, cy: center.y },
            { cx: center.x + radius * 0.72 + pillW / 2, cy: center.y + radius * 0.72 + 12 },
            { cx: center.x - radius * 0.72 - pillW / 2, cy: center.y + radius * 0.72 + 12 },
            { cx: center.x + radius * 0.72 + pillW / 2, cy: center.y - radius * 0.72 - 12 },
            { cx: center.x - radius * 0.72 - pillW / 2, cy: center.y - radius * 0.72 - 12 },
          ],
        });
      }
    }

    // 2) Delayed causal ripple arrows (curves & arrowheads first)
    ucLayer.rippleArrows.forEach((arrow, idx) => {
      const fromPt = objectScreenAnchor.get(arrow.fromObjectId);
      const toPt = objectScreenAnchor.get(arrow.toObjectId);
      if (!fromPt || !toPt) return;
      const control = computeQuadraticEdgeControlPoint(
        fromPt,
        toPt,
        idx,
        Math.max(1, ucLayer.rippleArrows.length),
      );
      context.save?.();
      context.beginPath();
      traceQuadratic(context, fromPt, control, toPt);
      context.strokeStyle = ucColor;
      context.lineWidth = 2.2;
      context.setLineDash([7, 4]);
      context.stroke();
      context.setLineDash([]);
      const before = evaluateQuadraticBezier(fromPt, control, toPt, 0.76);
      const tip = evaluateQuadraticBezier(fromPt, control, toPt, 0.9);
      paintArrowHead(context, tip, before, 8, ucColor);
      context.restore?.();

      const tagText = arrow.etaLabel || (arrow.summary ? truncateChars(arrow.summary, 14) : '');
      if (tagText) {
        const clipped = truncateChars(tagText, 18);
        context.font = ucPillFont;
        const pillW = measureLabelWidth(context, clipped, false) + 14;
        const pillH = 20;
        const dx = toPt.x - fromPt.x;
        const dy = toPt.y - fromPt.y;
        const len = Math.hypot(dx, dy) || 1;
        const nx = -dy / len;
        const ny = dx / len;
        const mid = evaluateQuadraticBezier(fromPt, control, toPt, 0.5);
        const early = evaluateQuadraticBezier(fromPt, control, toPt, 0.36);
        const late = evaluateQuadraticBezier(fromPt, control, toPt, 0.64);
        pendingUndercurrentPills.push({
          text: clipped,
          width: pillW,
          height: pillH,
          fillStyle: ucColor,
          tintFill: ucBg,
          stroke: ucColor,
          preferredCenters: [
            { cx: mid.x, cy: mid.y },
            { cx: mid.x + nx * 24, cy: mid.y + ny * 24 },
            { cx: mid.x - nx * 24, cy: mid.y - ny * 24 },
            { cx: early.x + nx * 18, cy: early.y + ny * 18 },
            { cx: late.x - nx * 18, cy: late.y - ny * 18 },
            { cx: early.x - nx * 24, cy: early.y - ny * 24 },
            { cx: late.x + nx * 24, cy: late.y + ny * 24 },
            { cx: mid.x + nx * 44, cy: mid.y + ny * 44 },
            { cx: mid.x - nx * 44, cy: mid.y - ny * 44 },
          ],
        });
      }
    });

    // 3) S/A Active Player residence badges (queued for Stage B collision placement)
    const actorStackByNode = new Map<string, number>();
    for (const badge of ucLayer.actorBadges) {
      const center = objectScreenAnchor.get(badge.objectId);
      if (!center) continue;
      const stackIdx = actorStackByNode.get(badge.objectId) ?? 0;
      actorStackByNode.set(badge.objectId, stackIdx + 1);
      const clipped = truncateChars(badge.label, 14);
      context.font = ucPillFont;
      const pillW = measureLabelWidth(context, clipped, false) + 14;
      const pillH = 20;
      const vStep = stackIdx * 24;
      pendingUndercurrentPills.push({
        text: clipped,
        width: pillW,
        height: pillH,
        fillStyle: actorColor,
        tintFill: actorBg,
        stroke: actorColor,
        preferredCenters: [
          { cx: center.x + 20 + pillW / 2, cy: center.y - 20 - vStep },
          { cx: center.x + 20 + pillW / 2, cy: center.y + 20 + vStep },
          { cx: center.x - 20 - pillW / 2, cy: center.y - 20 - vStep },
          { cx: center.x - 20 - pillW / 2, cy: center.y + 20 + vStep },
          { cx: center.x, cy: center.y - 28 - vStep },
          { cx: center.x, cy: center.y + 28 + vStep },
        ],
      });
    }
  }

  // ── Pass 2: Collision-Avoiding Labels (100% Preserved Engine) + Deferred Overlay Texts ──
  labelCandidates.sort((a, b) => {
    if (a.selected !== b.selected) return a.selected ? -1 : 1;
    if (a.priorityRank !== b.priorityRank) return a.priorityRank - b.priorityRank;
    return a.order - b.order;
  });

  const hasViewport = width >= 64 && height >= 64;
  const placedLabels: PlacedAtlasLabel[] = [];
  for (const candidate of labelCandidates) {
    const { screen, selected, featureId } = candidate;
    if (
      !selected &&
      hasViewport &&
      (screen.x < -24 || screen.x > width + 24 || screen.y < -24 || screen.y > height + 24)
    ) {
      continue;
    }
    const displayLabel = truncateAtlasLabel(candidate.rawLabel, selected);
    const font = `${selected ? '600 ' : ''}13px ${fontFamily}`;
    context.font = font;
    const textWidth = measureLabelWidth(context, displayLabel, selected);
    const slotOffsets: Array<{ dx: number; dy: number; displaced: boolean }> = [
      { dx: 10, dy: -10, displaced: false },
      { dx: 10, dy: 14, displaced: true },
      { dx: -textWidth - 10, dy: -10, displaced: true },
      { dx: -textWidth - 10, dy: 14, displaced: true },
      { dx: -textWidth / 2, dy: -14, displaced: true },
      { dx: -textWidth / 2, dy: 18, displaced: true },
    ];
    const buildSlot = (dx: number, dy: number, displaced: boolean) => {
      const textX = screen.x + dx;
      const textY = screen.y + dy;
      const box = {
        left: textX - LABEL_PAD_X,
        top: textY - LABEL_ASCENT - LABEL_PAD_Y,
        right: textX + textWidth + LABEL_PAD_X,
        bottom: textY + LABEL_DESCENT + LABEL_PAD_Y,
      };
      const inViewport =
        !hasViewport ||
        (box.left >= 2 && box.top >= 2 && box.right <= width - 2 && box.bottom <= height - 2);
      const collides = occupiedBoxes.some(
        (existing) =>
          !(existing.kind === 'pin' && existing.ownerFeatureId === featureId) &&
          boxesOverlap(box, existing),
      );
      return { textX, textY, box, displaced, inViewport, collides };
    };
    const evaluated = slotOffsets.map((slot) => buildSlot(slot.dx, slot.dy, slot.displaced));
    let chosen = evaluated.find((slot) => slot.inViewport && !slot.collides);
    if (!chosen && selected) {
      chosen = evaluated.find((slot) => !slot.collides) ?? evaluated[0]!;
      if (
        hasViewport &&
        screen.x >= -64 &&
        screen.x <= width + 64 &&
        screen.y >= -64 &&
        screen.y <= height + 64
      ) {
        const pillWidth = chosen.box.right - chosen.box.left;
        const pillHeight = chosen.box.bottom - chosen.box.top;
        const clampedLeft = Math.max(
          2,
          Math.min(Math.max(2, width - 2 - pillWidth), chosen.box.left),
        );
        const clampedTop = Math.max(
          2,
          Math.min(Math.max(2, height - 2 - pillHeight), chosen.box.top),
        );
        if (clampedLeft !== chosen.box.left || clampedTop !== chosen.box.top) {
          chosen = {
            ...chosen,
            textX: clampedLeft + LABEL_PAD_X,
            textY: clampedTop + LABEL_ASCENT + LABEL_PAD_Y,
            box: {
              left: clampedLeft,
              top: clampedTop,
              right: clampedLeft + pillWidth,
              bottom: clampedTop + pillHeight,
            },
            displaced: true,
          };
        }
      }
    }
    if (!chosen) continue;

    occupiedBoxes.push({ ...chosen.box, ownerFeatureId: featureId, kind: 'label' });
    placedLabels.push({ rawLabel: candidate.rawLabel, box: chosen.box });

    if (chosen.displaced) {
      const targetX = Math.max(chosen.box.left, Math.min(screen.x, chosen.box.right));
      const targetY = Math.max(chosen.box.top, Math.min(screen.y, chosen.box.bottom));
      if (Math.hypot(targetX - screen.x, targetY - screen.y) > 2) {
        context.beginPath();
        context.lineWidth = 1;
        context.strokeStyle = selected ? colors.accent || colors.line : colors.line || colors.text;
        context.globalAlpha = selected ? 0.75 : 0.45;
        context.setLineDash([]);
        context.moveTo(screen.x, screen.y);
        context.lineTo(targetX, targetY);
        context.stroke();
        context.globalAlpha = 1;
      }
    }

    const pillWidth = chosen.box.right - chosen.box.left;
    const pillHeight = chosen.box.bottom - chosen.box.top;
    context.beginPath();
    tracePillRect(
      context,
      chosen.box.left,
      chosen.box.top,
      pillWidth,
      pillHeight,
      LABEL_PILL_RADIUS,
    );
    context.fillStyle = candidate.foggy ? pal.fogFill : colors.background;
    context.globalAlpha = candidate.foggy ? 0.94 : 0.86;
    context.fill();
    context.globalAlpha = 1;
    if (selected) {
      context.lineWidth = 1;
      context.strokeStyle = colors.accent || colors.line;
      context.setLineDash([]);
      context.stroke();
    } else if (colors.line) {
      context.lineWidth = 1;
      context.strokeStyle = candidate.foggy ? pal.fogStroke : colors.line;
      context.globalAlpha = candidate.foggy ? 0.8 : 0.28;
      context.setLineDash([]);
      context.stroke();
      context.globalAlpha = 1;
    }

    context.font = font;
    context.fillStyle = candidate.foggy ? pal.fogText : colors.text;
    context.fillText(displayLabel, chosen.textX, chosen.textY);
  }

  const edgeOpts = {
    vp: hasViewport ? { w: width, h: height } : null,
    font: `12px ${fontFamily}`,
    fill: pal.canvasBg,
  };
  for (const { box, draw } of resolveEdgePills(
    pendingEdgePills,
    placedLabels,
    occupiedBoxes,
    edgeOpts,
  )) {
    occupiedBoxes.push({ ...box, ownerFeatureId: '', kind: 'badge' });
    deferredTexts.push(draw);
  }

  // ── Wave 9A Batch 9A.3 Stage B: Collision-Avoiding Undercurrent Pills with Opaque Backing Plate ──
  if (pendingUndercurrentPills.length > 0) {
    const pillOccupied: RectBox[] = occupiedBoxes.map((b) => ({
      left: b.left,
      top: b.top,
      right: b.right,
      bottom: b.bottom,
    }));
    // Reserve bottom-right minimap exclusion zone whenever minimap is displayed
    if (hasViewport && width >= 460 && height >= 240) {
      pillOccupied.push({
        left: width - 172,
        top: height - 118,
        right: width,
        bottom: height,
      });
    }
    for (const existing of deferredTexts) {
      if (existing.pill) {
        pillOccupied.push({
          left: existing.pill.left,
          top: existing.pill.top,
          right: existing.pill.left + existing.pill.width,
          bottom: existing.pill.top + existing.pill.height,
        });
      } else {
        pillOccupied.push({
          left: existing.x - 11,
          top: existing.y - 11,
          right: existing.x + 11,
          bottom: existing.y + 11,
        });
      }
    }

    // On narrow canvases, cap visible pills to 2 and summarize overflow into a single compact cluster pill
    const narrowCap =
      hasViewport && width < 560 && pendingUndercurrentPills.length > 2
        ? 2
        : pendingUndercurrentPills.length;
    const pillsToPlace = pendingUndercurrentPills.slice(0, narrowCap);
    const hiddenOverflowCount = pendingUndercurrentPills.length - pillsToPlace.length;

    if (hiddenOverflowCount > 0) {
      const clusterText = `+${hiddenOverflowCount}`;
      context.font = ucPillFont;
      const clusterW = measureLabelWidth(context, clusterText, false) + 14;
      const anchor = pendingUndercurrentPills[narrowCap]?.preferredCenters[0] ?? {
        cx: Math.max(40, width - 56),
        cy: 36,
      };
      pillsToPlace.push({
        text: clusterText,
        width: clusterW,
        height: 20,
        fillStyle: ucColor,
        tintFill: ucBg,
        stroke: ucColor,
        preferredCenters: [
          anchor,
          { cx: Math.max(40, width - clusterW / 2 - 12), cy: 24 },
          { cx: 12 + clusterW / 2, cy: 24 },
        ],
      });
    }

    for (const spec of pillsToPlace) {
      const placed = placeUndercurrentPill(
        spec.preferredCenters,
        spec.width,
        spec.height,
        hasViewport,
        width,
        height,
        pillOccupied,
      );
      deferredTexts.push({
        text: spec.text,
        x: placed.cx,
        y: placed.cy,
        font: ucPillFont,
        fillStyle: spec.fillStyle,
        align: 'center',
        baseline: 'middle',
        pill: {
          left: placed.left,
          top: placed.top,
          width: spec.width,
          height: spec.height,
          radius: 10,
          backingFill: pal.nodeCardBg,
          backingAlpha: 0.96,
          fill: spec.tintFill,
          stroke: spec.stroke,
          strokeWidth: 1.25,
          alpha: 0.92,
        },
      });
    }
  }

  // Paint deferred card titles, pawn initials, footprint numbers, passage labels & badges
  for (const item of deferredTexts) {
    context.save?.();
    if (item.pill) {
      if (item.pill.backingFill) {
        context.beginPath();
        tracePillRect(
          context,
          item.pill.left,
          item.pill.top,
          item.pill.width,
          item.pill.height,
          item.pill.radius,
        );
        context.fillStyle = item.pill.backingFill;
        context.globalAlpha = item.pill.backingAlpha ?? 0.96;
        context.fill();
      }
      context.beginPath();
      tracePillRect(
        context,
        item.pill.left,
        item.pill.top,
        item.pill.width,
        item.pill.height,
        item.pill.radius,
      );
      context.fillStyle = item.pill.fill;
      context.globalAlpha = item.pill.alpha ?? 0.92;
      context.fill();
      context.globalAlpha = 1;
      if (item.pill.stroke) {
        context.strokeStyle = item.pill.stroke;
        context.lineWidth = item.pill.strokeWidth ?? 1;
        context.stroke();
      }
    }
    if (item.clipRect && typeof context.clip === 'function' && typeof context.rect === 'function') {
      context.beginPath();
      context.rect(
        item.clipRect.left,
        item.clipRect.top,
        item.clipRect.width,
        item.clipRect.height,
      );
      context.clip();
    }
    context.font = item.font;
    context.fillStyle = item.fillStyle;
    if (item.align) context.textAlign = item.align;
    if (item.baseline) context.textBaseline = item.baseline;
    context.fillText(item.text, item.x, item.y);
    context.restore?.();
  }

  if (drawing.length) {
    context.strokeStyle = colors.accent;
    context.lineWidth = 2;
    context.setLineDash([4, 4]);
    context.beginPath();
    pathRing(drawing, false);
    context.stroke();
    context.setLineDash([]);
    context.fillStyle = colors.accent;
    drawing.forEach((point) => {
      const screen = worldToScreen(point, camera);
      context.fillRect(screen.x - 3, screen.y - 3, 6, 6);
    });
  }
  return imageFailure;
}
