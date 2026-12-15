import { MotionBehaviourProvider } from '@fluentui/react-motion';
import { LazyMotion, MotionConfig, type FeatureBundle } from 'motion/react';
import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { useReducedMotion } from './reducedMotion';

let cachedMotionFeatures: FeatureBundle | null = null;
let inflightMotionFeatures: Promise<FeatureBundle> | null = null;

const loadMotionFeatures = (): Promise<FeatureBundle> => {
  if (cachedMotionFeatures) return Promise.resolve(cachedMotionFeatures);
  if (!inflightMotionFeatures) {
    inflightMotionFeatures = import('./motionFeatures')
      .then((mod) => {
        cachedMotionFeatures = mod.default;
        return mod.default;
      })
      .catch((err) => {
        inflightMotionFeatures = null;
        throw err;
      });
  }
  return inflightMotionFeatures;
};

const MotionFeaturesReadyContext = createContext(false);

export function useMotionFeaturesReady(): boolean {
  return useContext(MotionFeaturesReadyContext);
}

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
  const [features, setFeatures] = useState<FeatureBundle | null>(() => cachedMotionFeatures);
  useEffect(() => {
    if (features) return;
    let cancelled = false;
    void loadMotionFeatures()
      .then((loaded) => {
        if (!cancelled) setFeatures(loaded);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [features]);
  return (
    <MotionFeaturesReadyContext.Provider value={features !== null}>
      <MotionBehaviourProvider value={reduced ? 'skip' : 'default'}>
        <MotionConfig reducedMotion={reduced ? 'always' : 'user'}>
          <LazyMotion features={features ?? cachedMotionFeatures ?? loadMotionFeatures} strict>
            {children}
          </LazyMotion>
        </MotionConfig>
      </MotionBehaviourProvider>
    </MotionFeaturesReadyContext.Provider>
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
