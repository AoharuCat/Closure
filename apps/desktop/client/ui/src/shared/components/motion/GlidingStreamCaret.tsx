import { m, type Transition } from 'motion/react';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type RefObject,
} from 'react';
import { useReducedMotion } from './reducedMotion';

export const STREAM_CARET_ANCHOR_ATTR = 'data-stream-caret-anchor';
export const STREAM_CARET_ANCHOR_SELECTOR = `[${STREAM_CARET_ANCHOR_ATTR}="true"]`;

export type GlidingStreamCaretEffect = 'glow' | 'ink' | 'stardust' | 'fade' | 'none';

export interface GlidingStreamCaretProps {
  /** Container element that hosts both the streaming content and this caret overlay (`position: relative`). */
  containerRef: RefObject<HTMLElement | null>;
  /** Whether streaming is actively in progress; immediately unmounts when false. */
  active: boolean;
  /** Change trigger (e.g. visible character count / active block text) that re-measures anchor geometry. */
  measureKey?: string | number;
  /** Optional explicit disable flag (e.g. user turned off `streamCursorBlink`). */
  disabled?: boolean;
  /** Optional stream text effect for subtle caret tone/glow harmonization. */
  effect?: GlidingStreamCaretEffect;
  /** Optional extra class name appended alongside `closure-gliding-stream-caret`. */
  className?: string;
  /** Which document attribute gates this caret: `'stream'` reads `data-stream-caret`, `'typing'` reads `data-typing-reveal`. */
  caretSource?: 'stream' | 'typing';
  /** Horizontal gap in px between anchor left edge and caret left edge (default `2` for streaming, `0` for typing). */
  horizontalGap?: number;
  /** Hide caret when anchor scrolls outside the visible container bounds (useful for scrolled textareas). */
  clipToContainer?: boolean;
}

interface CaretCoords {
  x: number;
  y: number;
  height: number;
}

const LINE_WRAP_DY_THRESHOLD = 6;
const DEFAULT_CARET_HEIGHT = 18;
const MIN_CARET_HEIGHT = 13;
const MAX_CARET_HEIGHT = 36;
const CARET_HORIZONTAL_GAP = 2;

export const GLIDING_CARET_SPRING = {
  type: 'spring' as const,
  stiffness: 320,
  damping: 30,
  mass: 0.5,
};

export const GLIDING_CARET_GLIDE_TRANSITION: Transition = {
  x: GLIDING_CARET_SPRING,
  y: { duration: 0.08, ease: [0.22, 1, 0.36, 1] },
  height: { duration: 0.08, ease: [0.22, 1, 0.36, 1] },
  opacity: { duration: 0.12, ease: 'easeOut' },
};

export const GLIDING_CARET_LINE_WRAP_TRANSITION: Transition = {
  x: { duration: 0.01 },
  y: { duration: 0.03, ease: [0.22, 1, 0.36, 1] },
  height: { duration: 0.06, ease: 'easeOut' },
  opacity: { duration: 0.1, ease: 'easeOut' },
};

function isDocumentCaretOff(source: 'stream' | 'typing'): boolean {
  if (typeof document === 'undefined') return false;
  const attr = source === 'typing' ? 'data-typing-reveal' : 'data-stream-caret';
  return document.documentElement.getAttribute(attr) === 'off';
}

function useDocumentCaretOff(source: 'stream' | 'typing'): boolean {
  const [off, setOff] = useState<boolean>(() => isDocumentCaretOff(source));

  useEffect(() => {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return;
    setOff(isDocumentCaretOff(source));
    const attr = source === 'typing' ? 'data-typing-reveal' : 'data-stream-caret';
    const observer = new MutationObserver(() => {
      setOff(isDocumentCaretOff(source));
    });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: [attr],
    });
    return () => observer.disconnect();
  }, [source]);

  return off;
}

function measureAnchorInContainer(
  container: HTMLElement,
  horizontalGap: number,
  clipToContainer: boolean,
): CaretCoords | null {
  const anchors = container.querySelectorAll<HTMLElement>(STREAM_CARET_ANCHOR_SELECTOR);
  const anchor = anchors.length > 0 ? anchors[anchors.length - 1] : null;
  if (!anchor) return null;

  const containerRect = container.getBoundingClientRect();
  const anchorRect = anchor.getBoundingClientRect();

  // In jsdom or unlaid-out hidden trees all rects are 0x0 at (0,0): degrade silently without error.
  const hasGeometry =
    containerRect.width > 0 ||
    containerRect.height > 0 ||
    anchorRect.width > 0 ||
    anchorRect.height > 0 ||
    anchorRect.left !== 0 ||
    anchorRect.top !== 0;
  if (!hasGeometry) return null;

  let rawHeight = anchorRect.height;
  if (
    rawHeight <= 2 &&
    typeof window !== 'undefined' &&
    typeof window.getComputedStyle === 'function'
  ) {
    const computed = window.getComputedStyle(anchor);
    const parsedFont = Number.parseFloat(computed.fontSize);
    rawHeight =
      Number.isFinite(parsedFont) && parsedFont > 0 ? parsedFont * 1.15 : DEFAULT_CARET_HEIGHT;
  }
  const resolvedHeight = Math.max(
    MIN_CARET_HEIGHT,
    Math.min(MAX_CARET_HEIGHT, Math.round((rawHeight || DEFAULT_CARET_HEIGHT) * 0.92)),
  );
  const verticalOffset = rawHeight > resolvedHeight ? (rawHeight - resolvedHeight) / 2 : 0;

  const relX = anchorRect.left - containerRect.left + container.scrollLeft + horizontalGap;
  const relY = anchorRect.top - containerRect.top + container.scrollTop + verticalOffset;

  if (clipToContainer && containerRect.height > 0) {
    if (relY + resolvedHeight < 0 || relY > containerRect.height) {
      return null;
    }
  }

  const x = Math.max(0, Math.round(relX * 10) / 10);
  const y = Math.max(0, Math.round(relY * 10) / 10);

  return { x, y, height: resolvedHeight };
}

export function resolveGlidingCaretVisualStyle(effect: GlidingStreamCaretEffect): CSSProperties {
  const base: CSSProperties = {
    position: 'absolute',
    top: 0,
    left: 0,
    width: 3,
    borderRadius: 2,
    pointerEvents: 'none',
    zIndex: 1,
    willChange: 'transform',
    background: 'var(--accent)',
  };
  if (effect === 'stardust') {
    return {
      ...base,
      background: 'linear-gradient(180deg, var(--accent), var(--accent-2))',
      boxShadow: '0 0 8px color-mix(in srgb, var(--accent) 55%, transparent)',
    };
  }
  if (effect === 'glow') {
    return {
      ...base,
      boxShadow: '0 0 7px color-mix(in srgb, var(--accent) 50%, transparent)',
    };
  }
  if (effect === 'ink') {
    return {
      ...base,
      background: 'var(--accent-strong)',
    };
  }
  return base;
}

/**
 * Gliding rounded-rectangle typewriter caret for streaming prose.
 * Measures the trailing inline `<span data-stream-caret-anchor="true" />` inside `containerRef`,
 * smoothly glides horizontally along a damped spring curve within the same line, and snaps quickly
 * on line wraps (`|dy| > 6px`) so it never streaks diagonally across the viewport.
 */
export function GlidingStreamCaret({
  containerRef,
  active,
  measureKey,
  disabled = false,
  effect = 'glow',
  className,
  caretSource = 'stream',
  horizontalGap = CARET_HORIZONTAL_GAP,
  clipToContainer = false,
}: GlidingStreamCaretProps) {
  const reduced = useReducedMotion();
  const caretOff = useDocumentCaretOff(caretSource);
  const enabled = active && !disabled && !reduced && !caretOff;

  const [coords, setCoords] = useState<CaretCoords | null>(null);
  const [snapNext, setSnapNext] = useState<boolean>(true);
  const prevCoordsRef = useRef<CaretCoords | null>(null);

  const measureAndSync = useCallback(() => {
    const container = containerRef.current;
    if (!container) return;
    const next = measureAnchorInContainer(container, horizontalGap, clipToContainer);
    if (!next) {
      prevCoordsRef.current = null;
      setCoords(null);
      setSnapNext(true);
      return;
    }
    const prev = prevCoordsRef.current;
    const isLineWrap = prev === null || Math.abs(next.y - prev.y) > LINE_WRAP_DY_THRESHOLD;
    if (
      prev &&
      Math.abs(next.x - prev.x) < 0.25 &&
      Math.abs(next.y - prev.y) < 0.25 &&
      next.height === prev.height
    ) {
      return;
    }
    prevCoordsRef.current = next;
    setSnapNext(isLineWrap);
    setCoords(next);
  }, [containerRef, horizontalGap, clipToContainer]);

  useLayoutEffect(() => {
    if (!enabled) {
      prevCoordsRef.current = null;
      setCoords(null);
      setSnapNext(true);
      return;
    }
    measureAndSync();
  }, [enabled, measureKey, measureAndSync]);

  // Runs after parent `ref` attachment completes on initial mount (child layout effects fire before parent refs).
  useEffect(() => {
    if (!enabled) return;
    measureAndSync();
  }, [enabled, measureKey, measureAndSync]);

  // Keep ResizeObserver decoupled from `measureKey` so per-token updates never disconnect/reconnect the observer.
  useEffect(() => {
    if (!enabled) return;
    const container = containerRef.current;
    if (!container || typeof ResizeObserver === 'undefined') return;
    let rafId = 0;
    const ro = new ResizeObserver(() => {
      if (rafId !== 0) return;
      rafId =
        typeof requestAnimationFrame === 'function'
          ? requestAnimationFrame(() => {
              rafId = 0;
              measureAndSync();
            })
          : 0;
      if (rafId === 0) measureAndSync();
    });
    ro.observe(container);
    return () => {
      ro.disconnect();
      if (rafId !== 0 && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId);
      }
    };
  }, [enabled, containerRef, measureAndSync]);

  if (!enabled || !coords) return null;

  const classes = ['closure-gliding-stream-caret', className ?? ''].filter(Boolean).join(' ');

  return (
    <m.span
      aria-hidden="true"
      className={classes}
      data-stream-caret="active"
      data-caret-snap={snapNext ? 'wrap' : 'glide'}
      data-effect={effect}
      style={resolveGlidingCaretVisualStyle(effect)}
      initial={{ x: coords.x, y: coords.y, height: coords.height, opacity: 0.4 }}
      animate={{ x: coords.x, y: coords.y, height: coords.height, opacity: 1 }}
      transition={snapNext ? GLIDING_CARET_LINE_WRAP_TRANSITION : GLIDING_CARET_GLIDE_TRANSITION}
    />
  );
}
