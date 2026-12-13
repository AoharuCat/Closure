import { AnimatePresence, m, type Transition } from 'motion/react';
import { useRef, useState, type HTMLAttributes, type ReactNode } from 'react';
import { EASE_ENTER, SPRING_GENTLE } from './presets';
import { useReducedMotion } from './reducedMotion';

export interface SpringCollapseProps extends Omit<HTMLAttributes<HTMLDivElement>, 'children'> {
  /** Whether the collapsible body is expanded. */
  open: boolean;
  /** Content rendered inside the collapsible region. Put padding on inner content to avoid height jump. */
  children: ReactNode;
  /** Animate on initial mount when `open` starts true (default `false`). */
  initial?: boolean;
  /**
   * Keep the DOM subtree mounted while collapsed (e.g. to preserve local form drafts).
   * Collapsed state still runs the full `SPRING_GENTLE` height/opacity animation and
   * immediately sets `inert` + `aria-hidden="true"` to prevent keyboard Tab penetration.
   */
  keepMounted?: boolean;
  /** Optional class applied to the inner content wrapper. */
  contentClassName?: string;
  /** Optional transition override (defaults to `SPRING_GENTLE` height + decelerate opacity). */
  transition?: Transition;
}

const DEFAULT_SPRING_TRANSITION: Transition = {
  height: SPRING_GENTLE,
  opacity: { duration: 0.16, ease: EASE_ENTER.ease },
};

function pickDataAttrs(rest: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rest)) {
    if (k.startsWith('data-') && v !== undefined) {
      out[k] = v;
    }
  }
  return out;
}

function isJsdomEnv(): boolean {
  return typeof navigator !== 'undefined' && /jsdom/i.test(navigator.userAgent);
}

/**
 * Lightweight spring height collapse/expand primitive built on `motion/react`'s
 * `m.div` + `AnimatePresence` (compatible with `LazyMotion strict`).
 * Falls back to instant mount/unmount (or instant `hidden` + `inert` when
 * `keepMounted` is set) under reduced motion or in `jsdom` test environments
 * (preventing first-frame `opacity: 0` false negatives while preserving full
 * `SPRING_GENTLE` motion in Chromium/Electron).
 */
export function SpringCollapse({
  open,
  children,
  initial = false,
  keepMounted = false,
  className,
  contentClassName,
  transition,
  id,
  role,
  style,
  'aria-label': ariaLabel,
  'aria-labelledby': ariaLabelledBy,
  ...rest
}: SpringCollapseProps) {
  const reduced = useReducedMotion();
  const staticMode = reduced || isJsdomEnv();
  const [settledClosed, setSettledClosed] = useState(!open);
  const openRef = useRef(open);
  openRef.current = open;

  if (open && settledClosed) {
    setSettledClosed(false);
  }

  const rootClass = ['closure-spring-collapse', className].filter(Boolean).join(' ');
  const innerClass = ['closure-spring-collapse__inner', contentClassName].filter(Boolean).join(' ');
  const resolvedTransition = transition ?? DEFAULT_SPRING_TRANSITION;
  const dataAttrs = pickDataAttrs(rest as Record<string, unknown>);

  if (keepMounted) {
    if (staticMode) {
      return (
        <div
          id={id}
          role={role}
          style={style}
          aria-label={ariaLabel}
          aria-labelledby={ariaLabelledBy}
          aria-hidden={!open || undefined}
          inert={!open}
          hidden={!open}
          className={rootClass}
          data-open={open ? 'true' : 'false'}
          {...rest}
        >
          <div className={innerClass}>{children}</div>
        </div>
      );
    }

    const isHidden = !open && settledClosed;

    return (
      <m.div
        id={id}
        role={role}
        style={style}
        aria-label={ariaLabel}
        aria-labelledby={ariaLabelledBy}
        aria-hidden={!open || undefined}
        inert={!open}
        hidden={isHidden}
        className={rootClass}
        data-open={open ? 'true' : 'false'}
        {...dataAttrs}
        initial={initial ? { height: 0, opacity: 0 } : false}
        animate={open ? { height: 'auto', opacity: 1 } : { height: 0, opacity: 0 }}
        transition={resolvedTransition}
        onAnimationComplete={() => {
          if (!openRef.current) {
            setSettledClosed(true);
          }
        }}
      >
        <div className={innerClass}>{children}</div>
      </m.div>
    );
  }

  if (staticMode) {
    if (!open) return null;
    return (
      <div
        id={id}
        role={role}
        style={style}
        aria-label={ariaLabel}
        aria-labelledby={ariaLabelledBy}
        className={rootClass}
        data-open="true"
        {...rest}
      >
        <div className={innerClass}>{children}</div>
      </div>
    );
  }

  return (
    <AnimatePresence initial={initial}>
      {open && (
        <m.div
          key="closure-spring-collapse"
          id={id}
          role={role}
          aria-label={ariaLabel}
          aria-labelledby={ariaLabelledBy}
          className={rootClass}
          style={style}
          data-open="true"
          {...dataAttrs}
          initial={{ height: 0, opacity: 0 }}
          animate={{ height: 'auto', opacity: 1 }}
          exit={{ height: 0, opacity: 0 }}
          transition={resolvedTransition}
        >
          <div className={innerClass}>{children}</div>
        </m.div>
      )}
    </AnimatePresence>
  );
}
