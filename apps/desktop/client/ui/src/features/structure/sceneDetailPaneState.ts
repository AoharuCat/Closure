import { useSyncExternalStore } from 'react';

/**
 * W10a（design §15.3）：结构页场景详情栏的会话级界面偏好——栏宽与上次所在标签页。
 *
 * 只活在本次会话（不写 localStorage、不进 app store）：它是纯界面记忆，和场景图数据
 * 无关，也不随项目切换重置（与画布缩放 / 图例展开同口径）。模块级小 store +
 * `useSyncExternalStore`，避免为两项界面状态去改 `structureSlice`。
 */

export type SceneDetailTab = 'summary' | 'time' | 'relations' | 'reference' | 'craft';

export const SCENE_DETAIL_TABS: readonly SceneDetailTab[] = [
  'summary',
  'time',
  'relations',
  'reference',
  'craft',
];

/** 栏宽（px）：默认 360，拖拽把手钳在 320–520。 */
export const SCENE_DETAIL_PANE_WIDTH = { default: 360, min: 320, max: 520 } as const;

export type SceneDetailPaneState = { width: number; tab: SceneDetailTab };

const INITIAL: SceneDetailPaneState = { width: SCENE_DETAIL_PANE_WIDTH.default, tab: 'summary' };

let state: SceneDetailPaneState = INITIAL;
const listeners = new Set<() => void>();

function emit(next: SceneDetailPaneState) {
  if (next.width === state.width && next.tab === state.tab) return;
  state = next;
  listeners.forEach((fn) => fn());
}

/** 钳到 [min, max]；非有限值回默认宽。 */
export function clampSceneDetailPaneWidth(width: number): number {
  if (!Number.isFinite(width)) return SCENE_DETAIL_PANE_WIDTH.default;
  return Math.min(
    SCENE_DETAIL_PANE_WIDTH.max,
    Math.max(SCENE_DETAIL_PANE_WIDTH.min, Math.round(width)),
  );
}

export function getSceneDetailPaneState(): SceneDetailPaneState {
  return state;
}

export function setSceneDetailPaneWidth(width: number): void {
  emit({ ...state, width: clampSceneDetailPaneWidth(width) });
}

/** 按增量调宽（把手在栏左缘：指针右移 = 栏变窄，调用方传 `-delta`）。 */
export function resizeSceneDetailPaneBy(delta: number): void {
  setSceneDetailPaneWidth(state.width + delta);
}

export function setSceneDetailPaneTab(tab: SceneDetailTab): void {
  if (!SCENE_DETAIL_TABS.includes(tab)) return;
  emit({ ...state, tab });
}

/** 测试用：回到初始值（会话记忆跨用例会串）。 */
export function resetSceneDetailPaneState(): void {
  emit(INITIAL);
}

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

export function useSceneDetailPaneState(): SceneDetailPaneState {
  return useSyncExternalStore(subscribe, getSceneDetailPaneState, getSceneDetailPaneState);
}
