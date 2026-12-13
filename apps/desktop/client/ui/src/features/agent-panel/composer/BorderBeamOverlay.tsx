import { memo, useEffect, useRef, useState } from 'react';
import { useReducedMotion } from '../../../shared/components/motion/reducedMotion';
import { getComposerBeamPalette, type ComposerBeamStyle } from './composerBeamPalettes';
import {
  computeOrbitDurationMs,
  computeRoundedRectGeometry,
  renderBorderBeamFrame,
  resolvePaletteStopsToRgb,
  type RgbColor,
} from './borderBeamRenderer';
import './border-beam-overlay.css';

export interface BorderBeamOverlayProps {
  /** Strictly driven by true working state (running && !readonly && !pendingQuestion && !switching). */
  active: boolean;
  style: ComposerBeamStyle;
  /** Capsule corner radius in px (default 22). */
  radius?: number;
  /** Compact settings preview mode (renders slightly tighter filament & aura). */
  preview?: boolean;
  /** Optional deterministic phase in [0, 1) for visual regression capture & tests (pauses RAF). */
  phase?: number;
}

interface BoxSize {
  width: number;
  height: number;
}

const DEFAULT_BOX: BoxSize = { width: 360, height: 112 };
const DEFAULT_PREVIEW_BOX: BoxSize = { width: 120, height: 40 };
const FADE_OUT_MS = 580;

function readIsDarkTheme(): boolean {
  if (typeof document === 'undefined') return false;
  return document.documentElement?.getAttribute('data-theme') === 'dark';
}

function readDevicePixelRatio(): number {
  if (typeof window === 'undefined') return 1;
  const raw = Number(window.devicePixelRatio);
  return Number.isFinite(raw) && raw > 0 ? Math.min(raw, 3) : 1;
}

export const BorderBeamOverlay = memo(function BorderBeamOverlay({
  active,
  style,
  radius = 22,
  preview = false,
  phase,
}: BorderBeamOverlayProps) {
  const reducedMotion = useReducedMotion();
  const hostRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const scratchCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const resolvedColorsRef = useRef<RgbColor[]>([]);
  const isDarkRef = useRef<boolean>(readIsDarkTheme());
  const themeVersionRef = useRef<number>(0);
  const phaseRef = useRef<number>(0);

  const [box, setBox] = useState<BoxSize>(preview ? DEFAULT_PREVIEW_BOX : DEFAULT_BOX);
  // Keep canvas mounted only while active or finishing the 0.55s fade-out (zero idle cost).
  const [animating, setAnimating] = useState<boolean>(active);
  const [themeTick, setThemeTick] = useState<number>(0);

  useEffect(() => {
    if (active) {
      setAnimating(true);
      return;
    }
    if (!animating) return;
    const timer = setTimeout(() => {
      phaseRef.current = 0;
      setAnimating(false);
    }, FADE_OUT_MS);
    return () => clearTimeout(timer);
  }, [active, animating]);

  // Measure untransformed host layout size cleanly (immune to dialog enter-scale transforms
  // and protected against normal-flow ResizeObserver height feedback loops).
  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    const measure = () => {
      const computedPos =
        typeof window !== 'undefined' && typeof window.getComputedStyle === 'function'
          ? window.getComputedStyle(el).position
          : '';
      if (computedPos && computedPos !== 'absolute' && computedPos !== 'fixed') return;

      const rect =
        el.offsetWidth > 0 && el.offsetHeight > 0
          ? { width: el.offsetWidth, height: el.offsetHeight }
          : el.getBoundingClientRect();
      if (rect.width > 8 && rect.height > 8) {
        const nextW = Math.round(rect.width);
        const nextH = Math.round(rect.height);
        setBox((prev) =>
          prev.width === nextW && prev.height === nextH ? prev : { width: nextW, height: nextH },
        );
      }
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [style]);

  // Refresh cached RGB stops whenever palette style or document theme attributes change.
  useEffect(() => {
    if (
      style === 'off' ||
      typeof document === 'undefined' ||
      typeof MutationObserver === 'undefined'
    )
      return;
    const observer = new MutationObserver(() => {
      themeVersionRef.current += 1;
      setThemeTick(themeVersionRef.current);
    });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme', 'data-palette', 'data-custom-theme', 'style', 'class'],
    });
    return () => observer.disconnect();
  }, [style]);

  const mounted = style !== 'off' && (active || animating);
  const palette = getComposerBeamPalette(style);

  // Resolve CSS token stops into concrete RGB values once per style/theme change (zero per-frame style reads).
  useEffect(() => {
    if (!mounted || !hostRef.current) {
      resolvedColorsRef.current = [];
      return;
    }
    isDarkRef.current = readIsDarkTheme();
    resolvedColorsRef.current = resolvePaletteStopsToRgb(hostRef.current, palette.stops);
  }, [mounted, style, palette, themeTick]);

  // Parametric Canvas 2D rendering & zero-idle RAF scheduler.
  useEffect(() => {
    if (!mounted) return;
    const canvas = canvasRef.current;
    if (!canvas) return;

    let mainCtx: CanvasRenderingContext2D | null = null;
    try {
      mainCtx = canvas.getContext('2d');
    } catch {
      return;
    }
    if (!mainCtx) return;

    if (!scratchCanvasRef.current && typeof document !== 'undefined') {
      scratchCanvasRef.current = document.createElement('canvas');
    }
    const scratchCanvas = scratchCanvasRef.current;
    if (!scratchCanvas) return;

    let scratchCtx: CanvasRenderingContext2D | null = null;
    try {
      scratchCtx = scratchCanvas.getContext('2d');
    } catch {
      return;
    }
    if (!scratchCtx) return;

    const drawAt = (currentPhase: number) => {
      const colors = resolvedColorsRef.current;
      if (colors.length === 0 && hostRef.current) {
        resolvedColorsRef.current = resolvePaletteStopsToRgb(hostRef.current, palette.stops);
      }
      renderBorderBeamFrame(mainCtx!, scratchCanvas, scratchCtx!, {
        width: box.width,
        height: box.height,
        radius,
        dpr: readDevicePixelRatio(),
        colors: resolvedColorsRef.current,
        phase: currentPhase,
        dark: isDarkRef.current,
        preview,
        reducedMotion,
      });
    };

    // Static single-frame mode: reduced motion or deterministic phase override -> zero RAF!
    if (reducedMotion || typeof phase === 'number') {
      drawAt(typeof phase === 'number' ? phase : 0);
      return;
    }

    const geom = computeRoundedRectGeometry(box.width, box.height, radius, 0.5);
    const orbitMs = computeOrbitDurationMs(geom.perimeter);
    let rafId: number | null = null;
    let lastTimestamp: number | null = null;

    const stopLoop = () => {
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      lastTimestamp = null;
    };

    const tick = (now: number) => {
      rafId = null;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        lastTimestamp = null;
        return;
      }
      if (lastTimestamp !== null) {
        // Clamp huge tab-resume deltas so the beam resumes smoothly without jumping.
        const dt = Math.min(100, Math.max(0, now - lastTimestamp));
        phaseRef.current = (phaseRef.current + dt / orbitMs) % 1;
      }
      lastTimestamp = now;
      drawAt(phaseRef.current);
      rafId = requestAnimationFrame(tick);
    };

    const startLoop = () => {
      if (rafId !== null) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      lastTimestamp = null;
      rafId = requestAnimationFrame(tick);
    };

    // Paint initial frame synchronously so fade-in starts crisp with zero blank flash.
    drawAt(phaseRef.current);
    startLoop();

    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        stopLoop();
      } else {
        startLoop();
      }
    };

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }

    return () => {
      stopLoop();
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
    };
  }, [
    mounted,
    box.width,
    box.height,
    radius,
    preview,
    reducedMotion,
    phase,
    style,
    palette,
    themeTick,
  ]);

  if (style === 'off') return null;
  if (palette.stops.length === 0) return null;

  return (
    <div
      ref={hostRef}
      className={`closure-composer-beam${active ? ' is-active' : ''}${animating ? ' is-animating' : ''}${preview ? ' is-preview' : ''}${reducedMotion ? ' is-reduced-motion' : ''}`}
      data-beam-active={active ? 'true' : 'false'}
      data-beam-animating={animating ? 'true' : 'false'}
      data-beam-style={style}
      data-beam-reduced-motion={reducedMotion ? 'true' : 'false'}
      data-beam-width={box.width}
      data-beam-height={box.height}
      aria-hidden="true"
    >
      {mounted && (
        <canvas ref={canvasRef} className="closure-composer-beam-canvas" aria-hidden="true" />
      )}
    </div>
  );
});
