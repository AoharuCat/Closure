import type { Transition } from 'motion/react';

/**
 * Wave 16 Fluent 2 critically-damped motion presets (decision 1A / 2C).
 *
 * Single source of truth for spring physics, enter/exit easing curves, grid
 * stagger timing, and short-list layout reflow threshold across Closure UI.
 */

/** Snappy critically-damped Fluent 2 spring — segmented pill indicator, icon morphs, micro-feedback. */
export const SPRING_SNAPPY = {
  type: 'spring',
  stiffness: 520,
  damping: 38,
  mass: 0.7,
} as const satisfies Transition;

/** Gentle critically-damped Fluent 2 spring — collapse/expand, short-list position reflow. */
export const SPRING_GENTLE = {
  type: 'spring',
  stiffness: 420,
  damping: 38,
  mass: 0.8,
} as const satisfies Transition;

/** Fluent 2 decelerate-max enter curve (0.2s, cubic-bezier(0.1, 0.9, 0.2, 1)). */
export const EASE_ENTER = {
  duration: 0.2,
  ease: [0.1, 0.9, 0.2, 1] as const,
} as const satisfies Transition;

/** Fluent 2 accelerate-mid exit curve (0.12s, cubic-bezier(1, 0, 1, 1)). */
export const EASE_EXIT = {
  duration: 0.12,
  ease: [1, 0, 1, 1] as const,
} as const satisfies Transition;

/** First-screen card grid stagger step (ms). */
export const STAGGER_STEP_MS = 22;

/** Maximum stagger delay cap (ms) so long grids never feel sluggish. */
export const STAGGER_CAP_MS = 150;

/** Maximum non-virtual short-list length eligible for layout reflow animation. */
export const SHORT_LIST_LAYOUT_MAX = 20;
