import type { AtlasSemanticPaintTokens } from '../paintAtlas';

export interface AtlasViewportSize {
  width: number;
  height: number;
}

export interface CanvasBackingDimensions {
  cssWidth: number;
  cssHeight: number;
  backingWidth: number;
  backingHeight: number;
  ratio: number;
}

export function computeCanvasBackingSize(
  cssWidth: number,
  cssHeight: number,
  devicePixelRatio = 1,
): CanvasBackingDimensions {
  const safeW = Math.max(1, Number.isFinite(cssWidth) ? cssWidth : 1);
  const safeH = Math.max(1, Number.isFinite(cssHeight) ? cssHeight : 1);
  const ratio = Number.isFinite(devicePixelRatio) && devicePixelRatio > 0 ? devicePixelRatio : 1;
  return {
    cssWidth: safeW,
    cssHeight: safeH,
    backingWidth: Math.max(1, Math.round(safeW * ratio)),
    backingHeight: Math.max(1, Math.round(safeH * ratio)),
    ratio,
  };
}

/**
 * Updates canvas backing buffer dimensions only when integer pixel size actually changes.
 * Returns true if width or height was mutated (which clears the canvas buffer and requires
 * an immediate synchronous repaint in the same stack frame to prevent black/blank flash).
 */
export function syncCanvasBackingSize(
  element: HTMLCanvasElement,
  cssWidth: number,
  cssHeight: number,
  devicePixelRatio = 1,
): boolean {
  const dims = computeCanvasBackingSize(cssWidth, cssHeight, devicePixelRatio);
  let resized = false;
  if (element.width !== dims.backingWidth) {
    element.width = dims.backingWidth;
    resized = true;
  }
  if (element.height !== dims.backingHeight) {
    element.height = dims.backingHeight;
    resized = true;
  }
  return resized;
}

export interface ObserveAtlasCanvasHostOptions {
  getCanvas: () => HTMLCanvasElement | null;
  getRatio?: () => number;
  paintSync: (size: AtlasViewportSize) => void;
  onResize: (size: AtlasViewportSize) => void;
}

/**
 * Synchronously measures host element dimensions, resizes the backing canvas only on
 * integer pixel change, immediately paints in the same synchronous call stack (preventing
 * ResizeObserver blank/black flash frames), then propagates the new viewport size to React.
 */
export function observeAtlasCanvasHost(
  host: HTMLElement,
  options: ObserveAtlasCanvasHostOptions,
): () => void {
  const getRatio =
    options.getRatio ?? (() => (typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1));
  let lastWidth = -1;
  let lastHeight = -1;
  let lastRatio = -1;

  const measure = () => {
    const nextWidth = Math.max(1, host.clientWidth);
    const nextHeight = Math.max(1, host.clientHeight);
    const ratio = getRatio();
    const safeRatio = Number.isFinite(ratio) && ratio > 0 ? ratio : 1;
    if (nextWidth === lastWidth && nextHeight === lastHeight && safeRatio === lastRatio) {
      return;
    }
    lastWidth = nextWidth;
    lastHeight = nextHeight;
    lastRatio = safeRatio;
    const next: AtlasViewportSize = { width: nextWidth, height: nextHeight };
    const canvasEl = options.getCanvas();
    if (canvasEl) {
      syncCanvasBackingSize(canvasEl, next.width, next.height, safeRatio);
    }
    options.paintSync(next);
    options.onResize(next);
  };

  measure();
  if (typeof ResizeObserver !== 'function') {
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }
  const observer = new ResizeObserver(measure);
  observer.observe(host);
  return () => observer.disconnect();
}

export function readAtlasSemanticTokens(
  style: CSSStyleDeclaration,
): Partial<AtlasSemanticPaintTokens> {
  const token = (name: string) => style.getPropertyValue(name).trim() || undefined;
  const factions = [0, 1, 2, 3, 4, 5].map((i) => ({
    fill: style.getPropertyValue(`--atlas-faction-${i}-fill`).trim(),
    stroke: style.getPropertyValue(`--atlas-faction-${i}-stroke`).trim(),
  }));
  const hasAllFactions = factions.every((f) => Boolean(f.fill && f.stroke));
  return {
    canvasBg: token('--atlas-canvas-bg'),
    gridStroke: token('--atlas-grid-stroke'),
    nodeCardBg: token('--atlas-node-card-bg'),
    nodeCardStroke: token('--atlas-node-card-stroke'),
    candidateBg: token('--atlas-candidate-bg'),
    candidateStroke: token('--atlas-candidate-stroke'),
    candidateText: token('--atlas-candidate-text'),
    passageOpen: token('--atlas-passage-open'),
    passageSecret: token('--atlas-passage-secret'),
    passageBlocked: token('--atlas-passage-blocked'),
    routeHighlight: token('--atlas-route-highlight'),
    routeFootprint: token('--atlas-route-footprint'),
    pawnProtagonist: token('--atlas-pawn-protagonist'),
    pawnAlly: token('--atlas-pawn-ally'),
    pawnRival: token('--atlas-pawn-rival'),
    threatBg: token('--atlas-threat-bg'),
    threatStroke: token('--atlas-threat-stroke'),
    threatText: token('--atlas-threat-text'),
    damageBg: token('--atlas-damage-bg'),
    damageStroke: token('--atlas-damage-stroke'),
    damageText: token('--atlas-damage-text'),
    fogFill: token('--atlas-fog-fill'),
    fogStroke: token('--atlas-fog-stroke'),
    fogHatch: token('--atlas-fog-hatch'),
    fogText: token('--atlas-fog-text'),
    overrideBg: token('--atlas-override-bg'),
    overrideStroke: token('--atlas-override-stroke'),
    overrideFg: token('--atlas-override-fg'),
    ...(hasAllFactions ? { factions } : {}),
  };
}
