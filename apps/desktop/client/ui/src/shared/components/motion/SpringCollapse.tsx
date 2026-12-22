import type { Transition } from 'motion/react';
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type HTMLAttributes,
  type ReactNode,
  type TransitionEvent as ReactTransitionEvent,
} from 'react';
import { useReducedMotion } from './reducedMotion';

export type SpringCollapseMountStrategy = 'unmount' | 'after-open' | 'always';

export interface SpringCollapseProps extends Omit<HTMLAttributes<HTMLDivElement>, 'children'> {
  /** Whether the collapsible body is expanded. */
  open: boolean;
  /** Content rendered inside the collapsible region. Put padding on inner content to avoid height jump. */
  children: ReactNode;
  /** Animate on initial mount when `open` starts true (default `false`). */
  initial?: boolean;
  /**
   * Keep the DOM subtree mounted while collapsed (e.g. to preserve local form drafts).
   * Ignored when `mountStrategy` is explicitly provided.
   * Collapsed state sets `inert` and `visibility: hidden` (plus `hidden` after exit)
   * to prevent keyboard Tab penetration without naked `aria-hidden="true"`.
   */
  keepMounted?: boolean;
  /**
   * Controls subtree mounting lifecycle:
   * - `'unmount'` (default when `!keepMounted`): mount on open, unmount after exit transition.
   * - `'after-open'`: stay unmounted until first open, then keep mounted across closes.
   * - `'always'` (default when `keepMounted`): always mounted (collapsed with `hidden` + `inert`).
   */
  mountStrategy?: SpringCollapseMountStrategy;
  /** Optional class applied to the inner content wrapper. */
  contentClassName?: string;
  /**
   * @deprecated Collapse/expand is now driven by native CSS `grid-template-rows: 0fr <-> 1fr`
   * in `motion-components.css`. Kept optional for backward compatibility.
   */
  transition?: Transition;
}

/** Matches close `grid-template-rows` transition (150ms) + safety margin for missed `transitionend`. */
const EXIT_FALLBACK_MS = 220;

function isJsdomEnv(): boolean {
  return typeof navigator !== 'undefined' && /jsdom/i.test(navigator.userAgent);
}

/**
 * Native CSS `grid-template-rows: 0fr <-> 1fr` collapse/expand primitive.
 *
 * Key properties:
 * - Zero JS per-frame reflow / WAAPI opacity drift: height and opacity transition
 *   together on the browser style/compositor pipeline (`220ms` enter / `150ms` exit).
 * - Double-`requestAnimationFrame` cold-mount staging: mounts heavy subtrees at
 *   `0fr` / `opacity: 0` before flipping `data-open="true"` so Griffel injection
 *   and layout happen before frame 0 instead of swallowing the enter animation.
 * - Interruptible exit: reopening mid-close cancels pending cleanup and reverses
 *   seamlessly from the current rendered fraction.
 * - Reduced motion & `jsdom` fall back immediately without waiting for `transitionend`.
 */
export function SpringCollapse({
  open,
  children,
  initial = false,
  keepMounted = false,
  mountStrategy,
  className,
  contentClassName,
  transition: _deprecatedTransition,
  id,
  role,
  style,
  onTransitionEnd,
  'aria-label': ariaLabel,
  'aria-labelledby': ariaLabelledBy,
  ...rest
}: SpringCollapseProps) {
  const reduced = useReducedMotion();
  const staticMode = reduced || isJsdomEnv();
  const strategy: SpringCollapseMountStrategy =
    mountStrategy ?? (keepMounted ? 'always' : 'unmount');

  const [mounted, setMounted] = useState<boolean>(() => strategy === 'always' || open);
  const [visualOpen, setVisualOpen] = useState<boolean>(() => open && (staticMode || !initial));
  const [settledClosed, setSettledClosed] = useState<boolean>(() => !open);

  const rootRef = useRef<HTMLDivElement | null>(null);
  const openRef = useRef(open);
  openRef.current = open;
  const strategyRef = useRef(strategy);
  strategyRef.current = strategy;
  const isFirstEffectRef = useRef(true);
  const raf1Ref = useRef<number | null>(null);
  const raf2Ref = useRef<number | null>(null);
  const exitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const cancelOpenFrames = useCallback(() => {
    if (raf1Ref.current !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(raf1Ref.current);
      raf1Ref.current = null;
    }
    if (raf2Ref.current !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(raf2Ref.current);
      raf2Ref.current = null;
    }
  }, []);

  const clearExitTimer = useCallback(() => {
    if (exitTimerRef.current !== null) {
      clearTimeout(exitTimerRef.current);
      exitTimerRef.current = null;
    }
  }, []);

  const finishExit = useCallback(() => {
    clearExitTimer();
    if (openRef.current) return;
    setSettledClosed(true);
    if (strategyRef.current === 'unmount') {
      setMounted(false);
    }
  }, [clearExitTimer]);

  // Synchronize mounting immediately on render when opening or switching to `'always'`.
  if ((open || strategy === 'always') && !mounted) {
    setMounted(true);
  }
  if (open && settledClosed) {
    setSettledClosed(false);
  }

  useEffect(() => {
    const isFirstEffect = isFirstEffectRef.current;
    isFirstEffectRef.current = false;

    if (staticMode) {
      cancelOpenFrames();
      clearExitTimer();
      setVisualOpen(open);
      setSettledClosed(!open);
      if (!open && strategy === 'unmount') {
        setMounted(false);
      } else if (open || strategy === 'always') {
        setMounted(true);
      }
      return;
    }

    if (open) {
      clearExitTimer();
      setSettledClosed(false);
      if (isFirstEffect && !initial) {
        setVisualOpen(true);
        return;
      }
      if (visualOpen) {
        return;
      }
      cancelOpenFrames();
      if (typeof requestAnimationFrame !== 'function') {
        setVisualOpen(true);
        return;
      }
      raf1Ref.current = requestAnimationFrame(() => {
        raf1Ref.current = null;
        raf2Ref.current = requestAnimationFrame(() => {
          raf2Ref.current = null;
          if (openRef.current) {
            setVisualOpen(true);
          }
        });
      });
      return cancelOpenFrames;
    }

    // Closing: cancel any pending cold-open frames immediately.
    cancelOpenFrames();
    if (isFirstEffect && !visualOpen) {
      setSettledClosed(true);
      if (strategy === 'unmount') {
        setMounted(false);
      }
      return;
    }

    setVisualOpen(false);
    if (settledClosed) {
      if (strategy === 'unmount') {
        setMounted(false);
      }
      return;
    }
    clearExitTimer();
    exitTimerRef.current = setTimeout(finishExit, EXIT_FALLBACK_MS);
    return clearExitTimer;
  }, [
    cancelOpenFrames,
    clearExitTimer,
    finishExit,
    initial,
    open,
    settledClosed,
    staticMode,
    strategy,
    visualOpen,
  ]);

  useEffect(() => {
    return () => {
      cancelOpenFrames();
      clearExitTimer();
    };
  }, [cancelOpenFrames, clearExitTimer]);

  const handleTransitionEnd = (event: ReactTransitionEvent<HTMLDivElement>) => {
    onTransitionEnd?.(event);
    if (event.target !== rootRef.current || event.propertyName !== 'grid-template-rows') return;
    if (!openRef.current) {
      finishExit();
    }
  };

  if (!mounted && strategy !== 'always') {
    return null;
  }

  const rootClass = ['closure-spring-collapse', className].filter(Boolean).join(' ');
  const innerClass = ['closure-spring-collapse__inner', contentClassName].filter(Boolean).join(' ');
  const effectiveOpen = staticMode ? open : visualOpen;
  const isHidden = !open && (staticMode || settledClosed);

  return (
    <div
      {...rest}
      ref={rootRef}
      id={id}
      role={role}
      style={style}
      aria-label={ariaLabel}
      aria-labelledby={ariaLabelledBy}
      inert={!open}
      hidden={isHidden}
      className={rootClass}
      data-open={effectiveOpen ? 'true' : 'false'}
      onTransitionEnd={handleTransitionEnd}
    >
      <div className={innerClass}>{children}</div>
    </div>
  );
}
