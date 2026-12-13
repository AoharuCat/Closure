import { motionTokens, type AtomMotion, type PresenceMotion } from '@fluentui/react-components';
import { STAGGER_CAP_MS, STAGGER_STEP_MS } from './presets';

/**
 * Pure presence-motion definitions (Web Animations keyframes) for the shared
 * motion components. Kept separate from the React wrappers so they can be unit
 * tested directly.
 *
 * Fill discipline (important for layout safety):
 * - enter atoms use `fill: 'backwards'` — the first keyframe applies during the
 *   delay, and once the animation ends it stops contributing, so the element falls
 *   back to its own stylesheet (a persisted `transform` would otherwise override
 *   hover lift and turn the element into a containing block for `position: fixed`
 *   descendants).
 * - exit atoms use `fill: 'forwards'` so the element stays in its hidden end state
 *   until it unmounts (or while `visible=false` without `unmountOnExit`).
 *
 * `reduced` (from `isReducedMotion()`) returns zero-duration atoms that jump
 * straight to the final state. `reducedMotion` also covers the OS query path that
 * Fluent evaluates internally.
 */
export type MotionTimingParams = {
  /** Jump to the final state (data-motion="reduced" / system reduced motion). */
  reduced: boolean;
  /** Enter delay in ms (used by StaggerGroup). */
  delay: number;
  /** Optional enter duration override in ms (0 = token default). */
  duration: number;
};

const INSTANT = { duration: 0 } as const;

/** Extra safety buffer (ms) beyond enter delay + duration before forcing stalled WAAPI enter to finish (M-P3-16). */
export const ENTER_FALLBACK_BUFFER_MS = 120;

export function isDocumentHidden(): boolean {
  return typeof document !== 'undefined' && document.hidden === true;
}

export function enterFallbackTimeoutMs(
  p: Pick<MotionTimingParams, 'delay' | 'duration'>,
  defaultDuration: number,
): number {
  const effectiveDuration = p.duration > 0 ? p.duration : defaultDuration;
  return Math.max(0, p.delay) + effectiveDuration + ENTER_FALLBACK_BUFFER_MS;
}

function enterAtom(
  from: Keyframe,
  to: Keyframe,
  p: MotionTimingParams,
  defaultDuration: number,
  easing: string,
): AtomMotion {
  if (p.reduced || isDocumentHidden())
    return { keyframes: [to, to], duration: 0, fill: 'backwards' };
  return {
    keyframes: [from, to],
    duration: p.duration > 0 ? p.duration : defaultDuration,
    easing,
    delay: Math.max(0, p.delay),
    fill: 'backwards',
    reducedMotion: INSTANT,
  };
}

function exitAtom(
  from: Keyframe,
  to: Keyframe,
  p: MotionTimingParams,
  defaultDuration: number,
  easing: string,
): AtomMotion {
  if (p.reduced || isDocumentHidden())
    return { keyframes: [to, to], duration: 0, fill: 'forwards' };
  return {
    keyframes: [from, to],
    duration: defaultDuration,
    easing,
    fill: 'forwards',
    reducedMotion: INSTANT,
  };
}

export type FadeRiseParams = MotionTimingParams & { distance: number };
export function fadeRiseMotion(p: FadeRiseParams): PresenceMotion {
  return {
    enter: enterAtom(
      { opacity: 0, transform: `translateY(${p.distance}px)` },
      { opacity: 1, transform: 'translateY(0)' },
      p,
      motionTokens.durationGentle,
      motionTokens.curveDecelerateMax,
    ),
    exit: exitAtom(
      { opacity: 1 },
      { opacity: 0 },
      p,
      motionTokens.durationFast,
      motionTokens.curveAccelerateMid,
    ),
  };
}

export type ScaleFadeParams = MotionTimingParams & { scale: number };
export function scaleFadeMotion(p: ScaleFadeParams): PresenceMotion {
  return {
    enter: enterAtom(
      { opacity: 0, transform: `scale(${p.scale})` },
      { opacity: 1, transform: 'scale(1)' },
      p,
      motionTokens.durationNormal,
      motionTokens.curveDecelerateMid,
    ),
    exit: exitAtom(
      { opacity: 1, transform: 'scale(1)' },
      { opacity: 0, transform: `scale(${p.scale})` },
      p,
      motionTokens.durationFaster,
      motionTokens.curveAccelerateMid,
    ),
  };
}

export type SlideDirection = 'left' | 'right' | 'up' | 'down';
export type SlideInParams = MotionTimingParams & { from: string; distance: number };
function slideOffset(from: string, distance: number): string {
  switch (from as SlideDirection) {
    case 'left':
      return `translateX(${-distance}px)`;
    case 'up':
      return `translateY(${-distance}px)`;
    case 'down':
      return `translateY(${distance}px)`;
    case 'right':
    default:
      return `translateX(${distance}px)`;
  }
}
export function slideInMotion(p: SlideInParams): PresenceMotion {
  const offset = slideOffset(p.from, p.distance);
  return {
    enter: enterAtom(
      { opacity: 0, transform: offset },
      { opacity: 1, transform: 'translate(0, 0)' },
      p,
      motionTokens.durationSlow,
      motionTokens.curveDecelerateMax,
    ),
    exit: exitAtom(
      { opacity: 1, transform: 'translate(0, 0)' },
      { opacity: 0, transform: offset },
      p,
      motionTokens.durationFast,
      motionTokens.curveAccelerateMid,
    ),
  };
}

/**
 * Height collapse. Measures `scrollHeight` at animation time; the enter animation
 * ends with no residual max-height (fill backwards), so later content growth is
 * never clipped.
 */
export function collapseMotion(p: MotionTimingParams & { element: HTMLElement }): PresenceMotion {
  const size = `${p.element.scrollHeight}px`;
  return {
    enter: enterAtom(
      { maxHeight: '0px', opacity: 0, overflow: 'hidden' },
      { maxHeight: size, opacity: 1, overflow: 'hidden' },
      p,
      motionTokens.durationNormal,
      motionTokens.curveEasyEase,
    ),
    exit: exitAtom(
      { maxHeight: size, opacity: 1, overflow: 'hidden' },
      { maxHeight: '0px', opacity: 0, overflow: 'hidden' },
      p,
      motionTokens.durationFast,
      motionTokens.curveAccelerateMid,
    ),
  };
}

/** Stagger step and cap for list entrances (Wave 16: 22ms step, 150ms cap). */
export { STAGGER_STEP_MS, STAGGER_CAP_MS };
export const STAGGER_MAX_DELAY_MS = STAGGER_CAP_MS;
export function staggerDelay(index: number, step = STAGGER_STEP_MS, max = STAGGER_CAP_MS): number {
  if (!Number.isFinite(index) || index <= 0) return 0;
  return Math.min(index * Math.max(0, step), Math.max(0, max));
}
