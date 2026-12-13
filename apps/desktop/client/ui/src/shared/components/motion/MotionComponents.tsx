import {
  Children,
  isValidElement,
  useCallback,
  useEffect,
  useId,
  useRef,
  type ComponentProps,
  type ReactElement,
  type ReactNode,
} from 'react';
import {
  PresenceGroup,
  createPresenceComponent,
  motionTokens,
  type JSXElement,
  type PresenceComponentProps,
} from '@fluentui/react-components';
import {
  collapseMotion,
  enterFallbackTimeoutMs,
  fadeRiseMotion,
  isDocumentHidden,
  scaleFadeMotion,
  slideInMotion,
  staggerDelay,
  type FadeRiseParams,
  type MotionTimingParams,
  type ScaleFadeParams,
  type SlideDirection,
  type SlideInParams,
} from './motions';
import { useReducedMotion } from './reducedMotion';

type ElementGuardParam = {
  guardKey?: string;
};

const guardedElements = new Map<string, HTMLElement>();

function recordGuardedElement(guardKey: string | undefined, element: HTMLElement): void {
  if (guardKey) {
    guardedElements.set(guardKey, element);
  }
}

function flushStalledEnterAnimations(element: HTMLElement | null | undefined): void {
  if (!element || !element.isConnected) return;
  try {
    const animations = typeof element.getAnimations === 'function' ? element.getAnimations() : [];
    for (const anim of animations) {
      if (anim.playState === 'running' || anim.pending) {
        try {
          anim.finish();
        } catch {
          try {
            anim.cancel();
          } catch {
            // ignore
          }
        }
      }
    }
  } catch {
    // environments without Web Animations API (e.g. jsdom)
  }
  if (element.style.opacity === '0') {
    element.style.opacity = '';
  }
}

function useEnterVisibilityGuard(
  visible: boolean,
  reduced: boolean,
  timeoutMs: number,
  onMotionStart: PresenceComponentProps['onMotionStart'],
  onMotionFinish: PresenceComponentProps['onMotionFinish'],
  onMotionCancel: PresenceComponentProps['onMotionCancel'],
) {
  const guardKey = useId();
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearGuard = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const armGuard = useCallback(() => {
    clearGuard();
    if (!visible || reduced) return;
    if (isDocumentHidden()) {
      flushStalledEnterAnimations(guardedElements.get(guardKey));
      return;
    }
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      flushStalledEnterAnimations(guardedElements.get(guardKey));
    }, timeoutMs);
  }, [clearGuard, guardKey, reduced, timeoutMs, visible]);

  useEffect(() => {
    return () => {
      guardedElements.delete(guardKey);
    };
  }, [guardKey]);

  useEffect(() => {
    if (!visible || reduced) {
      clearGuard();
      return;
    }
    armGuard();
    const handleVisibility = () => {
      if (isDocumentHidden()) {
        clearGuard();
        flushStalledEnterAnimations(guardedElements.get(guardKey));
      }
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibility);
    }
    return () => {
      clearGuard();
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibility);
      }
    };
  }, [armGuard, clearGuard, guardKey, reduced, visible]);

  const handleMotionStart: PresenceComponentProps['onMotionStart'] = useCallback(
    (ev, data) => {
      if (data.direction === 'enter') {
        armGuard();
      } else {
        clearGuard();
      }
      onMotionStart?.(ev, data);
    },
    [armGuard, clearGuard, onMotionStart],
  );

  const handleMotionFinish: PresenceComponentProps['onMotionFinish'] = useCallback(
    (ev, data) => {
      clearGuard();
      onMotionFinish?.(ev, data);
    },
    [clearGuard, onMotionFinish],
  );

  const handleMotionCancel: PresenceComponentProps['onMotionCancel'] = useCallback(
    (ev, data) => {
      clearGuard();
      if (data.direction === 'enter') {
        flushStalledEnterAnimations(guardedElements.get(guardKey));
      }
      onMotionCancel?.(ev, data);
    },
    [clearGuard, guardKey, onMotionCancel],
  );

  return {
    guardKey,
    motionHandlers: {
      onMotionStart: handleMotionStart,
      onMotionFinish: handleMotionFinish,
      onMotionCancel: handleMotionCancel,
    },
  };
}

/**
 * Shared presence motions (design §5.2) built on Fluent's `createPresenceComponent`.
 *
 * Every wrapper reads `useReducedMotion()` and passes it as a motion param, so
 * `html[data-motion="reduced"]` (or the system setting) makes them jump to their
 * final state. Under `document.hidden`, motions jump directly to their end state
 * and enter transitions carry a `duration + 120ms` safety fallback so stalled
 * WAAPI frames never leave a surface stuck at `opacity: 0` (M-P3-16).
 */
export const FadeRisePresence = createPresenceComponent<FadeRiseParams & ElementGuardParam>(
  ({ element, guardKey, ...p }) => {
    recordGuardedElement(guardKey, element);
    return fadeRiseMotion(p);
  },
);
export const ScaleFadePresence = createPresenceComponent<ScaleFadeParams & ElementGuardParam>(
  ({ element, guardKey, ...p }) => {
    recordGuardedElement(guardKey, element);
    return scaleFadeMotion(p);
  },
);
export const SlideInPresence = createPresenceComponent<SlideInParams & ElementGuardParam>(
  ({ element, guardKey, ...p }) => {
    recordGuardedElement(guardKey, element);
    return slideInMotion(p);
  },
);
export const CollapsePresence = createPresenceComponent<MotionTimingParams & ElementGuardParam>(
  ({ element, guardKey, ...p }) => {
    recordGuardedElement(guardKey, element);
    return collapseMotion({ ...p, element });
  },
);

type BaseMotionProps = Omit<PresenceComponentProps, 'children'> & {
  children: JSXElement;
  /** Enter delay (ms). */
  delay?: number;
  /** Enter duration override (ms); omitted = Fluent token default. */
  duration?: number;
};

export type FadeRiseProps = BaseMotionProps & {
  /** Rise distance in px (default 8). */ distance?: number;
};
export function FadeRise({
  visible = true,
  appear = true,
  delay = 0,
  duration = 0,
  distance = 8,
  onMotionStart,
  onMotionFinish,
  onMotionCancel,
  children,
  ...rest
}: FadeRiseProps) {
  const reduced = useReducedMotion();
  const { guardKey, motionHandlers } = useEnterVisibilityGuard(
    visible,
    reduced,
    enterFallbackTimeoutMs({ delay, duration }, motionTokens.durationGentle),
    onMotionStart,
    onMotionFinish,
    onMotionCancel,
  );
  return (
    <FadeRisePresence
      {...rest}
      {...motionHandlers}
      visible={visible}
      appear={appear}
      reduced={reduced}
      delay={delay}
      duration={duration}
      distance={distance}
      guardKey={guardKey}
    >
      {children}
    </FadeRisePresence>
  );
}

export type ScaleFadeProps = BaseMotionProps & {
  /** Start/end scale (default 0.96). */ scale?: number;
};
export function ScaleFade({
  visible = true,
  appear = true,
  delay = 0,
  duration = 0,
  scale = 0.96,
  onMotionStart,
  onMotionFinish,
  onMotionCancel,
  children,
  ...rest
}: ScaleFadeProps) {
  const reduced = useReducedMotion();
  const { guardKey, motionHandlers } = useEnterVisibilityGuard(
    visible,
    reduced,
    enterFallbackTimeoutMs({ delay, duration }, motionTokens.durationNormal),
    onMotionStart,
    onMotionFinish,
    onMotionCancel,
  );
  return (
    <ScaleFadePresence
      {...rest}
      {...motionHandlers}
      visible={visible}
      appear={appear}
      reduced={reduced}
      delay={delay}
      duration={duration}
      scale={scale}
      guardKey={guardKey}
    >
      {children}
    </ScaleFadePresence>
  );
}

export type SlideInProps = BaseMotionProps & {
  /** Edge the element slides in from (default 'right'). */
  from?: SlideDirection;
  /** Travel distance in px (default 16). */
  distance?: number;
};
export function SlideIn({
  visible = true,
  appear = true,
  delay = 0,
  duration = 0,
  from = 'right',
  distance = 16,
  onMotionStart,
  onMotionFinish,
  onMotionCancel,
  children,
  ...rest
}: SlideInProps) {
  const reduced = useReducedMotion();
  const { guardKey, motionHandlers } = useEnterVisibilityGuard(
    visible,
    reduced,
    enterFallbackTimeoutMs({ delay, duration }, motionTokens.durationSlow),
    onMotionStart,
    onMotionFinish,
    onMotionCancel,
  );
  return (
    <SlideInPresence
      {...rest}
      {...motionHandlers}
      visible={visible}
      appear={appear}
      reduced={reduced}
      delay={delay}
      duration={duration}
      from={from}
      distance={distance}
      guardKey={guardKey}
    >
      {children}
    </SlideInPresence>
  );
}

export type CollapseMotionProps = Omit<BaseMotionProps, 'visible'> & {
  /** Expanded state. */
  visible: boolean;
};
/**
 * Height expand/collapse. Defaults: no animation on first mount (`appear=false`)
 * and `unmountOnExit` so collapsed content leaves the DOM / tab order.
 * Put padding on an inner element — the animated node is measured by scrollHeight.
 */
export function CollapseMotion({
  visible,
  appear = false,
  unmountOnExit = true,
  delay = 0,
  duration = 0,
  onMotionStart,
  onMotionFinish,
  onMotionCancel,
  children,
  ...rest
}: CollapseMotionProps) {
  const reduced = useReducedMotion();
  const { guardKey, motionHandlers } = useEnterVisibilityGuard(
    visible,
    reduced,
    enterFallbackTimeoutMs({ delay, duration }, motionTokens.durationNormal),
    onMotionStart,
    onMotionFinish,
    onMotionCancel,
  );
  return (
    <CollapsePresence
      {...rest}
      {...motionHandlers}
      visible={visible}
      appear={appear}
      unmountOnExit={unmountOnExit}
      reduced={reduced}
      delay={delay}
      duration={duration}
      guardKey={guardKey}
    >
      {children}
    </CollapsePresence>
  );
}

export type StaggerGroupProps = {
  /** Keyed elements (each must accept a `ref`). Non-element children are dropped. */
  children: ReactNode;
  /** Delay step between siblings (ms, default 22). */
  step?: number;
  /** Maximum stagger delay (ms, default 150) — long lists never wait long. */
  maxDelay?: number;
  /** Rise distance in px (default 8). */
  distance?: number;
  /** Animate the initial batch on mount (default true). Items added later always animate in. */
  appear?: boolean;
};
/**
 * Staggered list entrance on `PresenceGroup`: the initial batch rises in with a
 * capped per-index delay; later additions enter without delay and removed items
 * fade out before unmounting.
 */
export function StaggerGroup({
  children,
  step,
  maxDelay,
  distance = 8,
  appear = true,
}: StaggerGroupProps) {
  const reduced = useReducedMotion();
  const mountedRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
  }, []);
  const items = Children.toArray(children).filter(isValidElement) as ReactElement[];
  return (
    <PresenceGroup>
      {items.map((child, index) => {
        // Only pass `appear` when true: an explicit key (even undefined) would
        // override the group's per-item context (new items appear=true).
        const presenceProps: Partial<ComponentProps<typeof FadeRisePresence>> = appear
          ? { appear: true }
          : {};
        return (
          <FadeRisePresence
            key={child.key ?? index}
            {...presenceProps}
            reduced={reduced}
            duration={0}
            distance={distance}
            delay={mountedRef.current ? 0 : staggerDelay(index, step, maxDelay)}
          >
            {child as JSXElement}
          </FadeRisePresence>
        );
      })}
    </PresenceGroup>
  );
}
