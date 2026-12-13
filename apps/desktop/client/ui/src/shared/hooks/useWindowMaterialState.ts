import { useSyncExternalStore } from 'react';
import type { WindowMaterialState } from '@closure/shared-contracts';
import {
  defaultWindowMaterialState,
  getWindowMaterialState,
  subscribeWindowMaterial,
} from '../api/windowMaterial';

/**
 * 窗口材质状态单源（09-29 UI 美化 W1）：Provider 写 `data-material`、App 挂模拟材质层、
 * 外观设置页列平台可选项，三处共享同一份 shell 回传状态——模块级缓存 + 单一 IPC 订阅，
 * 不各自拉取。首次订阅时 invoke 一次 `window:get-material-state`，之后跟随
 * `window:material-changed` 推送；桥缺失时停在安全默认（effective='none'，不透明）。
 */
let snapshot: WindowMaterialState = defaultWindowMaterialState();
const listeners = new Set<() => void>();
let unsubscribeBridge: (() => void) | null = null;

function sameState(a: WindowMaterialState, b: WindowMaterialState): boolean {
  return (
    a.platform === b.platform &&
    a.effective === b.effective &&
    a.systemReducedTransparency === b.systemReducedTransparency &&
    a.options.length === b.options.length &&
    a.options.every((option, i) => option === b.options[i])
  );
}

function publish(next: WindowMaterialState) {
  // 内容相同不发布：无桥时首拉回来的是等值默认对象，多一次 Provider 重渲染会打断
  // 对时序敏感的焦点流程（菜单延迟动作 → 对话框聚焦）。
  if (sameState(snapshot, next)) return;
  snapshot = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  if (unsubscribeBridge === null) {
    unsubscribeBridge = subscribeWindowMaterial(publish);
    void getWindowMaterialState().then(publish);
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && unsubscribeBridge !== null) {
      unsubscribeBridge();
      unsubscribeBridge = null;
    }
  };
}

function getSnapshot() {
  return snapshot;
}

export function useWindowMaterialState(): WindowMaterialState {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/** 测试用：复位模块缓存（每个用例安装新的假桥前调用）。 */
export function resetWindowMaterialStateForTests() {
  unsubscribeBridge?.();
  unsubscribeBridge = null;
  listeners.clear();
  snapshot = defaultWindowMaterialState();
}
