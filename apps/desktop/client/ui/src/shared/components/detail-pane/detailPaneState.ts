import { useSyncExternalStore } from 'react';

/**
 * W11c（design §16.6，抽自 W10 `features/structure/sceneDetailPaneState.ts`）：停靠详情栏的
 * 会话级界面偏好工厂——栏宽 + 上次所在标签页。
 *
 * 只活在本次会话（不写 localStorage、不进 app store、不随项目切换重置）：它是纯界面记忆，
 * 和业务数据无关。每个页面建一个实例（模块级小 store + `useSyncExternalStore`）；测试在
 * `beforeEach` 调 `reset()`，否则标签页记忆会串到下一个用例。
 */

export type DetailPaneWidthLimits = { default: number; min: number; max: number };

export type DetailPaneSessionState<TTab extends string> = { width: number; tab: TTab };

export type DetailPaneStore<TTab extends string> = {
  readonly tabs: readonly TTab[];
  readonly limits: DetailPaneWidthLimits;
  clampWidth: (width: number) => number;
  get: () => DetailPaneSessionState<TTab>;
  setWidth: (width: number) => void;
  /** 按增量调宽（`DetailPane` 已把左缘把手的指针增量取反，这里直接加）。 */
  resizeBy: (delta: number) => void;
  setTab: (tab: TTab) => void;
  reset: () => void;
  useState: () => DetailPaneSessionState<TTab>;
};

export function createDetailPaneStore<TTab extends string>(config: {
  tabs: readonly TTab[];
  defaultTab: TTab;
  width: DetailPaneWidthLimits;
}): DetailPaneStore<TTab> {
  const initial: DetailPaneSessionState<TTab> = {
    width: config.width.default,
    tab: config.defaultTab,
  };
  let state = initial;
  const listeners = new Set<() => void>();

  const emit = (next: DetailPaneSessionState<TTab>) => {
    if (next.width === state.width && next.tab === state.tab) return;
    state = next;
    listeners.forEach((fn) => fn());
  };

  /** 钳到 [min, max]；非有限值回默认宽。 */
  const clampWidth = (width: number) => {
    if (!Number.isFinite(width)) return config.width.default;
    return Math.min(config.width.max, Math.max(config.width.min, Math.round(width)));
  };

  const subscribe = (fn: () => void) => {
    listeners.add(fn);
    return () => {
      listeners.delete(fn);
    };
  };
  const get = () => state;

  return {
    tabs: config.tabs,
    limits: config.width,
    clampWidth,
    get,
    setWidth: (width) => emit({ ...state, width: clampWidth(width) }),
    resizeBy: (delta) => emit({ ...state, width: clampWidth(state.width + delta) }),
    setTab: (tab) => {
      if (!config.tabs.includes(tab)) return;
      emit({ ...state, tab });
    },
    reset: () => emit(initial),
    useState: () => useSyncExternalStore(subscribe, get, get),
  };
}
