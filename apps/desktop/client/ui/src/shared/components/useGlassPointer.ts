import { useEffect, type RefObject } from 'react';
import { isReducedMotion, isTransparencyOff } from './motion/reducedMotion';

/**
 * Pointer-following highlight for `.closure-glass--interactive` (design §4.2).
 *
 * Writes `--glass-x` / `--glass-y` (percent of the element box) on pointermove,
 * throttled to one write per animation frame, and removes them on pointerleave so
 * the CSS default position returns. A no-op while reduced motion is active or
 * `html[data-transparency="off"]` (checked per event, so toggles apply live).
 */
export function useGlassPointer<T extends HTMLElement>(
  target: RefObject<T | null>,
  options: { enabled?: boolean } = {},
): void {
  const enabled = options.enabled ?? true;
  useEffect(() => {
    const el = target.current;
    if (!el || !enabled) return;
    let frame: number | null = null;
    let pending: { x: number; y: number } | null = null;
    const hasRaf =
      typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function';

    const reset = () => {
      el.style.removeProperty('--glass-x');
      el.style.removeProperty('--glass-y');
    };
    const flush = () => {
      frame = null;
      if (!pending) return;
      el.style.setProperty('--glass-x', `${pending.x}%`);
      el.style.setProperty('--glass-y', `${pending.y}%`);
      pending = null;
    };
    const onMove = (event: PointerEvent) => {
      if (isReducedMotion() || isTransparencyOff()) return;
      const rect = el.getBoundingClientRect();
      if (
        rect.width <= 0 ||
        rect.height <= 0 ||
        !Number.isFinite(event.clientX) ||
        !Number.isFinite(event.clientY)
      )
        return;
      const clamp = (v: number) => Math.min(100, Math.max(0, v));
      pending = {
        x: Number(clamp(((event.clientX - rect.left) / rect.width) * 100).toFixed(2)),
        y: Number(clamp(((event.clientY - rect.top) / rect.height) * 100).toFixed(2)),
      };
      if (!hasRaf) {
        flush();
        return;
      }
      if (frame === null) frame = window.requestAnimationFrame(flush);
    };
    const onLeave = () => {
      if (frame !== null && hasRaf) window.cancelAnimationFrame(frame);
      frame = null;
      pending = null;
      reset();
    };

    el.addEventListener('pointermove', onMove);
    el.addEventListener('pointerleave', onLeave);
    return () => {
      el.removeEventListener('pointermove', onMove);
      el.removeEventListener('pointerleave', onLeave);
      if (frame !== null && hasRaf) window.cancelAnimationFrame(frame);
      reset();
    };
  }, [target, enabled]);
}
