import { useRef } from 'react';
import { isReducedMotion } from '../motion';

/**
 * 对话框进出动效与「动画效果」开关对齐（09-29 UI 美化 W5，design-system §5）。
 *
 * Fluent `Dialog` 自带 Win11 ContentDialog 进出动效（表面缩放 + 淡入、遮罩淡入），
 * 全部对话框共用这一套——不另写关键帧。但 Fluent 只认系统 `prefers-reduced-motion`，
 * 不认 Closure 的用户开关 `html[data-motion="reduced"]`；关闭动画时把两个 motion
 * slot 置 null（立即出现 / 立即消失）。
 *
 * 取值在每次「打开」时锁定：对话框开着时切换开关（设置对话框里就能切）不改 slot
 * 类型——否则 Fluent 会重挂表面子树，丢焦点、丢滚动位置与页面局部状态。
 *
 * 用法：
 * ```tsx
 * const motion = useDialogMotion(open);
 * <Dialog open={open} {...motion.dialog}>
 *   <DialogSurface {...motion.surface}>…
 * ```
 * 条件挂载（挂载即打开）的对话框省略参数。
 */
export type DialogMotionProps = {
  dialog: { surfaceMotion?: null };
  surface: { backdropMotion?: null };
};

const FULL_MOTION: DialogMotionProps = { dialog: {}, surface: {} };
const NO_MOTION: DialogMotionProps = {
  dialog: { surfaceMotion: null },
  surface: { backdropMotion: null },
};

export function useDialogMotion(open = true): DialogMotionProps {
  const latch = useRef<{ open: boolean; reduced: boolean } | null>(null);
  if (latch.current === null || (open && !latch.current.open)) {
    latch.current = { open, reduced: isReducedMotion() };
  } else if (latch.current.open !== open) {
    latch.current = { open, reduced: latch.current.reduced };
  }
  return latch.current.reduced ? NO_MOTION : FULL_MOTION;
}
