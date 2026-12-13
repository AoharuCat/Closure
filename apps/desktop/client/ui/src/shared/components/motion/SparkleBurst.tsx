import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react';
import { Sparkle } from './Sparkle';
import { isReducedMotion } from './reducedMotion';

/**
 * Imperative sparkle burst (design §5.2 "发送星芒"): `burst()` spawns ~6 ✦ particles
 * that fly outward using the shared `closure-sparkle-burst` keyframe and are removed
 * after ~450ms. Purely decorative (`aria-hidden`); a no-op under reduced motion.
 *
 * Usage: render `node` inside a `position: relative` host (e.g. the send button
 * wrapper) and call `burst()` from the event handler.
 *
 * Per-particle CSS variables (consumed by the keyframe / motion-components.css):
 * `--sparkle-dx`, `--sparkle-dy` (px travel), `--sparkle-rotate` (deg),
 * `--sparkle-scale`, `--sparkle-delay` (ms).
 */
export const SPARKLE_BURST_COUNT = 6;
export const SPARKLE_BURST_LIFETIME_MS = 450;

type Particle = {
  id: number;
  dx: number;
  dy: number;
  rotate: number;
  scale: number;
  delay: number;
  size: number;
};
type Burst = { id: number; particles: Particle[] };

export type SparkleBurstOptions = {
  /** Particle count (default 6). */
  count?: number;
  /** Travel distance range in px (default [16, 28]). */
  distance?: [number, number];
  /** Particle lifetime before removal (default 450ms). */
  lifetime?: number;
};

let nextId = 1;

function makeParticles(count: number, [minD, maxD]: [number, number]): Particle[] {
  const base = Math.random() * Math.PI * 2;
  return Array.from({ length: count }, (_, i) => {
    const angle = base + (i / count) * Math.PI * 2 + (Math.random() - 0.5) * 0.5;
    const distance = minD + Math.random() * Math.max(0, maxD - minD);
    return {
      id: nextId++,
      dx: Math.round(Math.cos(angle) * distance),
      dy: Math.round(Math.sin(angle) * distance),
      rotate: Math.round((Math.random() - 0.5) * 120),
      scale: 0.7 + Math.random() * 0.5,
      delay: Math.round(Math.random() * 40),
      size: i % 2 === 0 ? 10 : 8,
    };
  });
}

export function useSparkleBurst(options: SparkleBurstOptions = {}): {
  burst: () => void;
  node: ReactNode;
} {
  const {
    count = SPARKLE_BURST_COUNT,
    distance = [16, 28],
    lifetime = SPARKLE_BURST_LIFETIME_MS,
  } = options;
  const [bursts, setBursts] = useState<Burst[]>([]);
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>());
  const minD = distance[0];
  const maxD = distance[1];

  useEffect(() => {
    const pending = timers.current;
    return () => {
      pending.forEach((t) => clearTimeout(t));
      pending.clear();
    };
  }, []);

  const burst = useCallback(() => {
    if (isReducedMotion()) return;
    const id = nextId++;
    const particles = makeParticles(Math.max(0, count), [minD, maxD]);
    setBursts((prev) => [...prev, { id, particles }]);
    const maxDelay = particles.reduce((m, p) => Math.max(m, p.delay), 0);
    const timer = setTimeout(() => {
      timers.current.delete(timer);
      setBursts((prev) => prev.filter((b) => b.id !== id));
    }, lifetime + maxDelay);
    timers.current.add(timer);
  }, [count, minD, maxD, lifetime]);

  const node =
    bursts.length === 0 ? null : (
      <span className="closure-sparkle-burst" aria-hidden="true" data-sparkle-burst="">
        {bursts.flatMap((b) =>
          b.particles.map((p) => (
            <span
              key={p.id}
              className="closure-sparkle-burst__particle"
              style={
                {
                  '--sparkle-dx': `${p.dx}px`,
                  '--sparkle-dy': `${p.dy}px`,
                  '--sparkle-rotate': `${p.rotate}deg`,
                  '--sparkle-scale': String(p.scale),
                  '--sparkle-delay': `${p.delay}ms`,
                } as CSSProperties
              }
            >
              <Sparkle size={p.size} />
            </span>
          )),
        )}
      </span>
    );

  return { burst, node };
}
