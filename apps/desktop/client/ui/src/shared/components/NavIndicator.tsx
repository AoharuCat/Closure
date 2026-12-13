import { useCallback, useEffect, useLayoutEffect, useRef, type HTMLAttributes } from 'react';
import { isReducedMotion } from './motion/reducedMotion';

/**
 * Win11 NavigationView-style selection indicator (design §5.2 / §7.1).
 *
 * A single absolutely positioned pill rendered inside the (positioned) list
 * container. It measures the selected item relative to its own parent and moves
 * with `transform` only. When the selection changes it plays the two-phase
 * "stretch then settle" animation: first it stretches to span both the old and the
 * new item, then it contracts onto the new one. Instant under reduced motion and on
 * the first placement.
 *
 * Selection sources (either):
 * - `target`: the selected element itself;
 * - `selector`: a CSS selector resolved inside the parent (e.g.
 *   `'[aria-current="page"]'`); pass `selectionKey` so it re-resolves on change.
 *
 * Re-measures on selection change, parent/target resize (ResizeObserver when
 * available) and window resize.
 */
export type NavIndicatorProps = Omit<HTMLAttributes<HTMLSpanElement>, 'children'> & {
  target?: HTMLElement | null;
  selector?: string;
  /** Changes whenever the selection changes (needed with `selector`). */
  selectionKey?: unknown;
  /** 'vertical' = side nav / settings nav (default); 'horizontal' = tab strips. */
  orientation?: 'vertical' | 'horizontal';
  /** 'bar' = thin underline/side bar (default); 'pill' = full-tab liquid glass capsule. */
  variant?: 'bar' | 'pill';
  /** Indicator length along the main axis in px (default 16). `'fill'` = item size. */
  length?: number | 'fill';
  /** Cross-axis offset from the item's leading edge in px (default 0). */
  inset?: number;
  /** Total move duration in ms (default 300 ≈ Fluent durationSlow). */
  duration?: number;
};

type Geometry = { main: number; size: number; cross: number; crossSize?: number };

const STRETCH_EASING = 'cubic-bezier(0.1,0.9,0.2,1)'; // Fluent curveDecelerateMax

export function measureIndicator(
  parent: HTMLElement,
  target: HTMLElement,
  orientation: 'vertical' | 'horizontal',
  length: number | 'fill',
  inset: number,
  variant: 'bar' | 'pill' = 'bar',
): Geometry {
  const p = parent.getBoundingClientRect();
  const t = target.getBoundingClientRect();
  // Rects include ancestor transforms (e.g. a dialog's 0.85→1 scale-in), while the
  // indicator is positioned in the parent's untransformed layout space. Convert
  // rect deltas back with the parent's rendered/layout ratio, otherwise a measure
  // taken mid-entrance stays offset after the animation ends (2026-10-01 CU:
  // settings nav indicator sat 15px above the selected item).
  const sx = parent.offsetWidth > 0 && p.width > 0 ? p.width / parent.offsetWidth : 1;
  const sy = parent.offsetHeight > 0 && p.height > 0 ? p.height / parent.offsetHeight : 1;
  if (orientation === 'vertical') {
    const height = t.height / sy;
    const top = (t.top - p.top) / sy + parent.scrollTop - (parent.clientTop || 0);
    const size = length === 'fill' ? height : length;
    return {
      main: top + (height - size) / 2,
      size,
      cross: (t.left - p.left) / sx + parent.scrollLeft - (parent.clientLeft || 0) + inset,
    };
  }
  const width = t.width / sx;
  const height = t.height / sy;
  const left = (t.left - p.left) / sx + parent.scrollLeft - (parent.clientLeft || 0);
  const top = (t.top - p.top) / sy + parent.scrollTop - (parent.clientTop || 0);
  const size = length === 'fill' ? width : length;
  if (variant === 'pill') {
    return {
      main: left + (width - size) / 2,
      size,
      cross: top + inset,
      crossSize: Math.max(0, height - inset * 2),
    };
  }
  return { main: left + (width - size) / 2, size, cross: top + height - inset };
}

function transformFor(
  orientation: 'vertical' | 'horizontal',
  main: number,
  cross: number,
  scale: number,
): string {
  const s = Number(scale.toFixed(4));
  return orientation === 'vertical'
    ? `translate(${cross}px, ${main}px) scaleY(${s})`
    : `translate(${main}px, ${cross}px) scaleX(${s})`;
}

export function NavIndicator({
  target,
  selector,
  selectionKey,
  orientation = 'vertical',
  variant = 'bar',
  length = 16,
  inset = 0,
  duration = 300,
  className,
  style,
  ...rest
}: NavIndicatorProps) {
  const ref = useRef<HTMLSpanElement>(null);
  const prev = useRef<Geometry | null>(null);
  const animation = useRef<Animation | null>(null);

  const resolveTarget = useCallback((): HTMLElement | null => {
    if (target) return target;
    const parent = ref.current?.parentElement;
    if (!parent || !selector) return null;
    return parent.querySelector<HTMLElement>(selector);
  }, [target, selector]);

  const place = useCallback(
    (animate: boolean) => {
      const el = ref.current;
      const parent = el?.parentElement;
      if (!el || !parent) return;
      const item = resolveTarget();
      if (!item) {
        el.dataset.hidden = 'true';
        prev.current = null;
        return;
      }
      const next = measureIndicator(parent, item, orientation, length, inset, variant);
      const before = prev.current;
      const moved =
        !before ||
        before.main !== next.main ||
        before.size !== next.size ||
        before.cross !== next.cross ||
        before.crossSize !== next.crossSize;
      delete el.dataset.hidden;
      // Unchanged geometry (e.g. the ResizeObserver's initial callback) must not
      // cancel an in-flight stretch animation.
      if (!moved) return;
      prev.current = next;
      const sizeProp = orientation === 'vertical' ? 'height' : 'width';
      el.style[sizeProp] = `${next.size}px`;
      if (variant === 'pill' && typeof next.crossSize === 'number') {
        el.style.height = `${next.crossSize}px`;
      }
      const finalTransform = transformFor(orientation, next.main, next.cross, 1);
      el.style.transform = finalTransform;
      animation.current?.cancel();
      animation.current = null;
      if (
        !animate ||
        !before ||
        next.size <= 0 ||
        isReducedMotion() ||
        typeof el.animate !== 'function'
      )
        return;
      // Phase 1 stretch: span from the old item to the new one; phase 2 settle.
      const start = Math.min(before.main, next.main);
      const end = Math.max(before.main + before.size, next.main + next.size);
      const keyframes: Keyframe[] =
        variant === 'pill' && orientation === 'horizontal'
          ? [
              {
                transform: `translate(${before.main}px, ${next.cross}px)`,
                width: `${before.size}px`,
                offset: 0,
              },
              {
                transform: `translate(${start}px, ${next.cross}px)`,
                width: `${end - start}px`,
                offset: 0.45,
              },
              {
                transform: `translate(${next.main}px, ${next.cross}px)`,
                width: `${next.size}px`,
                offset: 1,
              },
            ]
          : [
              {
                transform: transformFor(
                  orientation,
                  before.main,
                  before.cross,
                  before.size / next.size,
                ),
                offset: 0,
              },
              {
                transform: transformFor(orientation, start, next.cross, (end - start) / next.size),
                offset: 0.45,
              },
              { transform: finalTransform, offset: 1 },
            ];
      try {
        animation.current = el.animate(keyframes, { duration, easing: STRETCH_EASING });
      } catch {
        animation.current = null;
      }
    },
    [resolveTarget, orientation, variant, length, inset, duration],
  );

  // Selection changes animate; the very first placement is instant.
  useLayoutEffect(() => {
    place(true);
  }, [place, selectionKey]);

  useEffect(() => {
    const el = ref.current;
    const parent = el?.parentElement;
    if (!parent) return;
    const remeasure = () => place(false);
    const cleanups: Array<() => void> = [];
    if (typeof ResizeObserver === 'function') {
      const observer = new ResizeObserver(remeasure);
      observer.observe(parent);
      const item = resolveTarget();
      if (item) observer.observe(item);
      cleanups.push(() => observer.disconnect());
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('resize', remeasure);
      cleanups.push(() => window.removeEventListener('resize', remeasure));
    }
    return () => cleanups.forEach((fn) => fn());
  }, [place, resolveTarget, selectionKey]);

  useEffect(
    () => () => {
      animation.current?.cancel();
    },
    [],
  );

  return (
    <span
      {...rest}
      ref={ref}
      aria-hidden="true"
      data-nav-indicator={orientation}
      data-nav-indicator-variant={variant}
      className={[
        'closure-nav-indicator',
        `closure-nav-indicator--${orientation}`,
        variant === 'pill' ? 'closure-nav-indicator--pill' : '',
        className,
      ]
        .filter(Boolean)
        .join(' ')}
      style={style}
    />
  );
}
