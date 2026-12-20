import { type RefObject, useEffect, useState } from 'react';
import { isReducedMotion } from '../../shared/components/motion';
import { isDocumentHidden } from '../../shared/components/motion/motions';

/**
 * 停靠侧栏与工作台开合动效状态机（纯合成层 transform/clip-path + 事件收尾）。
 *
 * 仅在「作者开 / 关面板」时进入 opening / closing，拖拽调宽、窗口缩放、跨断点停靠 ↔ 浮层
 * 翻转、减少动态效果一律即时（idle）。关闭时保留挂载至动画结束（phase = closing），
 * 通过监听宿主元素自身的 animationend / transitionend 立即收尾，仅保留 SIDEBAR_MOTION_MS
 * 作为一次性安全兜底计时器；单调序列号 seq 保证连点切换时立即撤销旧监听器与兜底计时器。
 */
export type SidebarMotionPhase = 'idle' | 'opening' | 'closing';

export type SidebarMotionState = {
  /** 上一次渲染的「侧栏停靠可见」。 */
  docked: boolean;
  /** 上一次渲染的「侧栏打开」（projectTreeOpen）。 */
  open: boolean;
  phase: SidebarMotionPhase;
};

/** 与 CSS 动效同长（--duration-gentle 250ms）+ 余量；事件缺失时的安全兜底收尾时长。 */
export const SIDEBAR_MOTION_MS = 300;

/**
 * 纯函数：停靠态变化时决定下一相位。只有「作者开 / 关侧栏」引起的停靠变化才做动画——
 * 打开后处于停靠态 → opening；关闭前处于停靠态 → closing。窗口跨断点导致的停靠 ↔ 浮层
 * 翻转（open 不变）、减少动态效果，一律即时（idle）。
 */
export function nextSidebarMotion(
  prev: SidebarMotionState,
  docked: boolean,
  open: boolean,
  reduced: boolean,
): SidebarMotionState {
  if (prev.docked === docked && prev.open === open) return prev;
  const toggled = prev.open !== open;
  const animate = !reduced && toggled && (open ? docked : prev.docked);
  return {
    docked,
    open,
    phase: animate ? (open ? 'opening' : 'closing') : 'idle',
  };
}

export function useSidebarMotion(
  docked: boolean,
  open: boolean,
  targetRef?: RefObject<HTMLElement | null>,
  expectedAnimationPrefix?: string,
): SidebarMotionPhase {
  const [entry, setEntry] = useState<{ motion: SidebarMotionState; seq: number }>(() => ({
    motion: { docked, open, phase: 'idle' },
    seq: 0,
  }));
  let current = entry;
  if (entry.motion.docked !== docked || entry.motion.open !== open) {
    const next = nextSidebarMotion(
      entry.motion,
      docked,
      open,
      isReducedMotion() || isDocumentHidden(),
    );
    current = { motion: next, seq: entry.seq + 1 };
    setEntry(current);
  }

  useEffect(() => {
    if (current.motion.phase === 'idle') return;
    let settled = false;
    const activeSeq = current.seq;
    const settle = () => {
      if (settled) return;
      settled = true;
      setEntry((prev) =>
        prev.seq !== activeSeq || prev.motion.phase === 'idle'
          ? prev
          : { ...prev, motion: { ...prev.motion, phase: 'idle' } },
      );
    };

    const el = targetRef?.current ?? null;
    const onAnimationDone = (event: Event) => {
      if (event.target !== el) return;
      if (expectedAnimationPrefix) {
        const animName = (event as AnimationEvent).animationName;
        if (animName && !animName.startsWith(expectedAnimationPrefix)) return;
      }
      settle();
    };
    const onTransitionDone = (event: Event) => {
      if (event.target !== el) return;
      settle();
    };

    if (el) {
      el.addEventListener('animationend', onAnimationDone);
      el.addEventListener('animationcancel', onAnimationDone);
      if (!expectedAnimationPrefix) {
        el.addEventListener('transitionend', onTransitionDone);
        el.addEventListener('transitioncancel', onTransitionDone);
      }
    }
    const timer = window.setTimeout(settle, SIDEBAR_MOTION_MS);
    return () => {
      settled = true;
      window.clearTimeout(timer);
      if (el) {
        el.removeEventListener('animationend', onAnimationDone);
        el.removeEventListener('animationcancel', onAnimationDone);
        if (!expectedAnimationPrefix) {
          el.removeEventListener('transitionend', onTransitionDone);
          el.removeEventListener('transitioncancel', onTransitionDone);
        }
      }
    };
  }, [current.motion.phase, current.seq, targetRef, expectedAnimationPrefix]);

  return current.motion.phase;
}
