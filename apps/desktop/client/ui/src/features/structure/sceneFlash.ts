import { isReducedMotion } from '../../shared/components/motion';

/**
 * W6（design §12.2）：场景卡 / 工作台 chip 的一次性高亮环。
 *
 *   - `land`   ：拖拽落位后在落点卡上闪一次（「落位回弹」的反馈半边）。
 *   - `locate` ：「定位到场景」平滑滚动结束后目标卡闪一次（CSS 侧带滚动时长的延迟）。
 *
 * 只切 DOM 类（与 lineHover.applyLineHover 同一做法：零 React state、零重渲染），动画
 * 只动 box-shadow——**不动 transform / 尺寸**，所以落位后紧接着的 DOM 实测
 * （collectStackBands / AssocLayer.measure 都用 getBoundingClientRect）读到的仍是
 * 静止几何。React 若在动画中途按新 className 重写该元素，类随之消失 = 提前结束，
 * 无副作用。减少动态效果下 motion.css 总闸把时长压到近 0，类在 animationend 或兜底
 * 计时器到期后移除。
 */
export type SceneFlashKind = 'land' | 'locate';

const FLASH_CLASS: Record<SceneFlashKind, string> = {
  land: 'closure-scene-flash--land',
  locate: 'closure-scene-flash--locate',
};

/** 兜底清除（jsdom / 被打断时收不到 animationend）。须长于 CSS 侧最长「延迟 + 时长」。 */
export const SCENE_FLASH_CLEANUP_MS = 1600;

const timers = new WeakMap<Element, ReturnType<typeof setTimeout>>();

export function flashSceneElement(el: Element | null | undefined, kind: SceneFlashKind): void {
  if (!el) return;
  const cls = FLASH_CLASS[kind];
  const pending = timers.get(el);
  if (pending !== undefined) clearTimeout(pending);
  Object.values(FLASH_CLASS).forEach((c) => el.classList.remove(c));
  // 移除后强制一次样式计算，同一元素连续两次定位也能重播动画。
  if (el instanceof HTMLElement) void el.offsetWidth;
  el.classList.add(cls);
  const clear = () => {
    el.classList.remove(cls);
    timers.delete(el);
  };
  el.addEventListener('animationend', clear, { once: true });
  timers.set(el, setTimeout(clear, SCENE_FLASH_CLEANUP_MS));
}

/** 定位滚动的行为：减少动态效果下即时，否则平滑（block/inline 由调用方给定，口径不变）。 */
export function locateScrollBehavior(): ScrollBehavior {
  return isReducedMotion() ? 'auto' : 'smooth';
}
