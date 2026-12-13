import { MotionBehaviourProvider } from '@fluentui/react-motion';
import { LazyMotion, MotionConfig } from 'motion/react';
import type { ReactNode } from 'react';
import { useReducedMotion } from './reducedMotion';

const loadMotionFeatures = () => import('./motionFeatures').then((mod) => mod.default);

export interface MotionProviderProps {
  children: ReactNode;
  /**
   * Explicit reduced-motion override (for example `!animationEffects` from `ClosureFluentProvider`).
   * When omitted, falls back to `useReducedMotion()` (`html[data-motion="reduced"]` or OS query).
   */
  reduced?: boolean;
}

function StandaloneMotionProvider({ children }: { children: ReactNode }) {
  const reduced = useReducedMotion();
  return <MotionProviderInner reduced={reduced}>{children}</MotionProviderInner>;
}

function MotionProviderInner({ reduced, children }: { reduced: boolean; children: ReactNode }) {
  return (
    <MotionBehaviourProvider value={reduced ? 'skip' : 'default'}>
      <MotionConfig reducedMotion={reduced ? 'always' : 'user'}>
        <LazyMotion features={loadMotionFeatures} strict>
          {children}
        </LazyMotion>
      </MotionConfig>
    </MotionBehaviourProvider>
  );
}

/**
 * Single motion authority combining Fluent UI v9 `MotionBehaviourProvider` and
 * `motion/react` `MotionConfig` + `LazyMotion` (async `domMax`, `strict` mode).
 *
 * When `reduced` is explicitly passed (e.g. from `ClosureFluentProvider`), this
 * avoids subscribing to `matchMedia` at the root provider (preserving Fluent
 * focus timing), while `MotionConfig reducedMotion="user"` and Fluent WAAPI
 * continue to respect the OS `prefers-reduced-motion` setting automatically.
 */
export function MotionProvider({ reduced, children }: MotionProviderProps) {
  if (typeof reduced === 'boolean') {
    return <MotionProviderInner reduced={reduced}>{children}</MotionProviderInner>;
  }
  return <StandaloneMotionProvider>{children}</StandaloneMotionProvider>;
}
