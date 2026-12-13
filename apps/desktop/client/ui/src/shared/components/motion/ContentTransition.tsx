import { m } from 'motion/react';
import type { HTMLAttributes, ReactNode } from 'react';
import { EASE_ENTER } from './presets';
import { useReducedMotion } from './reducedMotion';

export interface ContentTransitionProps extends Omit<HTMLAttributes<HTMLDivElement>, 'children'> {
  /** Key identifying the active content slice; changes trigger an immediate enter transition without blocking exit wait. */
  transitionKey: string | number;
  children: ReactNode;
  /** Vertical entrance travel distance in px (default `4`; set `0` for pure opacity fade). */
  distance?: number;
  /**
   * Optional visibility flag for stateful views that must stay mounted across
   * show/hide cycles (e.g. `AtlasWorkspace`). When provided, children are never
   * unmounted on toggle; hidden state applies `hidden` + `inert` and re-showing
   * smoothly animates back to full opacity/position with `EASE_ENTER`.
   */
  active?: boolean;
  className?: string;
}

function isJsdomEnv(): boolean {
  return typeof navigator !== 'undefined' && /jsdom/i.test(navigator.userAgent);
}

function pickDataAttrs(rest: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rest)) {
    if (k.startsWith('data-') && v !== undefined) {
      out[k] = v;
    }
  }
  return out;
}

/**
 * Lightweight non-blocking content switch reveal built on `motion/react` `m.div`.
 *
 * Uses `EASE_ENTER` (`0.2s` Fluent decelerate-max) with no `mode="wait"` delay so
 * tab/view switches feel immediate. Degrades to a static `<div>` under reduced motion
 * or in `jsdom` test environments (preventing first-frame `opacity: 0` false negatives
 * on `.toBeVisible()` assertions while keeping full `EASE_ENTER` motion in Chromium/Electron).
 */
export function ContentTransition({
  transitionKey,
  children,
  distance = 4,
  active,
  className,
  id,
  role,
  style,
  'aria-label': ariaLabel,
  'aria-labelledby': ariaLabelledBy,
  ...rest
}: ContentTransitionProps) {
  const reduced = useReducedMotion();
  const staticMode = reduced || isJsdomEnv();
  const staticModeAttr = reduced ? 'reduced' : 'static';
  const rootClass = ['closure-content-transition', className].filter(Boolean).join(' ');
  const dataAttrs = pickDataAttrs(rest as Record<string, unknown>);

  if (typeof active === 'boolean') {
    const hiddenAttrs = {
      hidden: !active,
      inert: !active,
      'aria-hidden': !active || undefined,
    };

    if (staticMode) {
      return (
        <div
          id={id}
          role={role}
          style={style}
          aria-label={ariaLabel}
          aria-labelledby={ariaLabelledBy}
          className={rootClass}
          data-content-transition={staticModeAttr}
          data-transition-key={String(transitionKey)}
          {...hiddenAttrs}
          {...rest}
        >
          {children}
        </div>
      );
    }

    const shownTarget = distance === 0 ? { opacity: 1 } : { opacity: 1, y: 0 };
    const hiddenTarget = distance === 0 ? { opacity: 0 } : { opacity: 0, y: distance };

    return (
      <m.div
        id={id}
        role={role}
        style={style}
        aria-label={ariaLabel}
        aria-labelledby={ariaLabelledBy}
        className={rootClass}
        {...dataAttrs}
        data-content-transition="animated"
        data-transition-key={String(transitionKey)}
        {...hiddenAttrs}
        initial={active ? hiddenTarget : false}
        animate={active ? shownTarget : hiddenTarget}
        transition={EASE_ENTER}
      >
        {children}
      </m.div>
    );
  }

  if (staticMode) {
    return (
      <div
        id={id}
        role={role}
        style={style}
        aria-label={ariaLabel}
        aria-labelledby={ariaLabelledBy}
        className={rootClass}
        data-content-transition={staticModeAttr}
        data-transition-key={String(transitionKey)}
        {...rest}
      >
        {children}
      </div>
    );
  }

  return (
    <m.div
      key={String(transitionKey)}
      id={id}
      role={role}
      style={style}
      aria-label={ariaLabel}
      aria-labelledby={ariaLabelledBy}
      className={rootClass}
      {...dataAttrs}
      data-content-transition="animated"
      data-transition-key={String(transitionKey)}
      initial={distance === 0 ? { opacity: 0 } : { opacity: 0, y: distance }}
      animate={distance === 0 ? { opacity: 1 } : { opacity: 1, y: 0 }}
      transition={EASE_ENTER}
    >
      {children}
    </m.div>
  );
}
