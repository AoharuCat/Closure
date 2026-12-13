import { useEffect, useState } from 'react';
import { isReducedMotion } from '../../shared/components/motion';
import { isDocumentHidden } from '../../shared/components/motion/motions';

/**
 * 停靠侧栏开合动效（09-29 ui-fluent-acg-refresh，W2 补做）。
 *
 * workspace-body 网格固定 3 列（导航 / 侧栏 / 主区），侧栏列宽在「面板宽 + 4」与 0 之间
 * 过渡。过渡只在「停靠态下开 / 关侧栏」这一刻打开（phase ≠ idle），拖拽调宽、窗口缩放、
 * 导航宽度切换、停靠 ↔ 浮层翻转都即时生效，不被动画化。
 *
 * 关闭时侧栏保留挂载到收起动画结束（phase = closing），面板内容不先卸载再重挂。
 * phase 在渲染期从「上一次的停靠态」派生（setState-during-render），保证关闭当帧就以
 * closing 形态提交，不会出现侧栏消失一帧的闪烁。
 */
export type SidebarMotionPhase = 'idle' | 'opening' | 'closing';

export type SidebarMotionState = {
  /** 上一次渲染的「侧栏停靠可见」。 */
  docked: boolean;
  /** 上一次渲染的「侧栏打开」（projectTreeOpen）。 */
  open: boolean;
  phase: SidebarMotionPhase;
};

/** 与 CSS 过渡同长（--duration-gentle 250ms）+ 余量；到点后回 idle 并卸载关闭中的侧栏。 */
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

export function useSidebarMotion(docked: boolean, open: boolean): SidebarMotionPhase {
  const [state, setState] = useState<SidebarMotionState>({ docked, open, phase: 'idle' });
  let current = state;
  if (state.docked !== docked || state.open !== open) {
    current = nextSidebarMotion(state, docked, open, isReducedMotion() || isDocumentHidden());
    setState(current);
  }

  useEffect(() => {
    if (current.phase === 'idle') return;
    const timer = window.setTimeout(() => {
      setState((s) => (s.phase === 'idle' ? s : { ...s, phase: 'idle' }));
    }, SIDEBAR_MOTION_MS);
    return () => window.clearTimeout(timer);
  }, [current.phase, current.docked]);

  return current.phase;
}
