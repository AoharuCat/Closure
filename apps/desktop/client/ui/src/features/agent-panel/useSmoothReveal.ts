import { useEffect, useRef, useState } from 'react';

/**
 * 流式出字平滑过渡的 displayLen 动画轨（grow-only）。
 *
 * - 挂载即取当时 target 全长（不重放挂载前既有内容）；
 * - target.length 增长时立即唤醒 rAF 向 target 收敛，追平即自然停帧（零空闲空转、零 250ms 轮询盲等）；
 * - 拉满路径：`!active`（终帧）、`revealed`（直出）、`prefers-reduced-motion` 直接返回全量；
 * - 代理对边界守卫（CR-46）：绝不在高低代理对中间切片产生 U+FFFD。
 */
export type SmoothRevealOptions = {
  /** 动画轨活跃（AgentMessageItem 的 snapshotActive：streaming 或打字机在途）。 */
  active: boolean;
  /** CR-T1-043 直出激活：displayLen 恒贴 target（拉满 + 后续即时跟随）。 */
  revealed?: boolean;
};

/** 积压追平目标时长（ms）——速率 = backlog / CATCHUP_MS，积压越大速率越快。 */
const CATCHUP_MS = 750;
/** 最小速率保底（字/ms，~2 字/帧 @60fps）——小积压时不至于近乎停滞。 */
const MIN_RATE = 0.036;

/**
 * jsdom 无 matchMedia（typeof 守卫）——按无偏好处理，测试经手动 rAF 步进驱动动画路径。
 * CR-43：模块级缓存（懒初始化单例）。
 */
let reducedMotionQuery: MediaQueryList | null = null;
function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  if (reducedMotionQuery === null) {
    reducedMotionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
  }
  return reducedMotionQuery.matches;
}

/** CR-46：展示边界避开代理对中间——`target.charCodeAt(len)` 是低代理（0xDC00-0xDFFF）时回退一码位。 */
function avoidSplitSurrogate(target: string, len: number): number {
  if (len <= 0 || len >= target.length) return len;
  return (target.charCodeAt(len) & 0xfc00) === 0xdc00 ? len - 1 : len;
}

export function useSmoothReveal(target: string, options: SmoothRevealOptions): number {
  const { active, revealed = false } = options;
  // 挂载即取当时 target 全长（r4 不变式：不重放挂载前的既有内容）。
  const [displayLen, setDisplayLen] = useState(() => target.length);
  const targetRef = useRef(target);
  targetRef.current = target;
  const lenRef = useRef(displayLen);
  lenRef.current = displayLen;

  const wakeRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    // 拉满路径（!active / revealed / reduced-motion）无需时钟，由渲染期覆写承担。
    if (!active || revealed || prefersReducedMotion()) {
      wakeRef.current = null;
      return;
    }
    if (typeof requestAnimationFrame !== 'function') {
      wakeRef.current = null;
      return;
    }
    let raf = 0;
    let last = 0;
    let disposed = false;

    const step = (time: number) => {
      if (disposed) return;
      const targetLen = targetRef.current.length;
      const current = lenRef.current;
      if (current >= targetLen) {
        // 追平即拆 rAF（零空闲帧，等待 target.length 增长 effect 立即唤醒）。
        raf = 0;
        last = 0;
        return;
      }
      raf = requestAnimationFrame(step);
      if (last === 0) {
        last = time;
        return;
      }
      const elapsed = Math.max(time - last, 0);
      last = time;
      const backlog = targetLen - current;
      const rate = Math.max(backlog / CATCHUP_MS, MIN_RATE);
      const next = Math.min(current + Math.max(elapsed * rate, 1), targetLen);
      setDisplayLen(next);
    };

    const wake = () => {
      if (disposed || raf !== 0) return;
      if (lenRef.current >= targetRef.current.length) return;
      last = 0;
      raf = requestAnimationFrame(step);
    };

    wakeRef.current = wake;
    raf = requestAnimationFrame(step);
    return () => {
      disposed = true;
      wakeRef.current = null;
      if (raf !== 0) cancelAnimationFrame(raf);
    };
  }, [active, revealed]);

  // target.length 增长立即唤醒休眠的 rAF，彻底消除 250ms 盲等轮询。
  useEffect(() => {
    if (!active || revealed || prefersReducedMotion()) return;
    if (target.length > lenRef.current) {
      wakeRef.current?.();
    }
  }, [target.length, active, revealed]);

  // 渲染期覆写：拉满路径不经动画（终帧直出 / reveal 即时跟随 / reduced-motion 全量）。
  if (!active || revealed || prefersReducedMotion()) return target.length;
  // target 收缩防御（append-only 假设被破坏时防切片越界——clamp 展示值，不动状态）。
  return avoidSplitSurrogate(target, Math.min(displayLen, target.length));
}
