import { useAppStore } from '../../shared/store/appStore';
import { useStructureStore } from '../../shared/store/structureStore';
import type { StructureZone } from '../../shared/store/structureStore';

/**
 * W10（design §15.4）：结构页两区可折叠的定位辅助。
 *
 * 收起 = 裁切不卸载（区主体 height:0 + overflow:clip + inert），目标元素仍在 DOM 里；
 * 但滚到一个被裁切的元素没有意义。凡「定位 / 校验跳转 / 定位选中」命中收起区里的
 * 元素，先展开该区，等 React 提交后（下一帧）再滚动。命中展开区则立即滚动（行为与
 * 折叠功能出现前完全一致）。
 *
 * 区归属按 DOM 判：目标最近的 `[data-skeleton]` 祖先（StructurePage 的两个区段）。
 * 不在任何区里（工具条 / 详情栏等）→ 不涉及折叠，直接执行。
 */

/** 元素所在的区（不在区内 → null）。 */
export function zoneOfElement(el: Element | null | undefined): StructureZone | null {
  const zone = el?.closest('[data-skeleton]')?.getAttribute('data-skeleton');
  return zone === 'causal' || zone === 'workbench' ? zone : null;
}

/** 元素是否在收起区里（不在区内恒 false）。 */
export function isInCollapsedZone(el: Element | null | undefined): boolean {
  const zone = zoneOfElement(el);
  return zone !== null && useStructureStore.getState().structureZonesCollapsed[zone];
}

/** 下一帧执行（jsdom / 非浏览器环境回退 setTimeout 0）。 */
function nextFrame(fn: () => void): void {
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => fn());
  else setTimeout(fn, 0);
}

/**
 * 展开目标所在的收起区后再执行 reveal（滚动 + 闪烁等）；目标在展开区或不在区内时
 * 立即执行。target 为空 → no-op。
 */
export function revealStructureTarget(
  target: Element | null | undefined,
  reveal: (el: Element) => void,
): void {
  if (!target) return;
  const zone = zoneOfElement(target);
  const state = useAppStore.getState();
  if (zone !== null && useStructureStore.getState().structureZonesCollapsed[zone]) {
    useStructureStore.getState().setStructureZoneCollapsed(zone, false);
    nextFrame(() => {
      if (target.isConnected) reveal(target);
    });
    return;
  }
  reveal(target);
}

/**
 * 同一场景可能同时在两区出现（因果卡 + 工作台 chip）。定位时优先取**展开区**里的
 * 首个实例；全部实例都在收起区 → 取文档序首个（随后由 revealStructureTarget 展开）。
 */
export function preferVisibleInstance(candidates: Iterable<Element>): Element | null {
  let first: Element | null = null;
  for (const el of candidates) {
    if (first === null) first = el;
    if (!isInCollapsedZone(el)) return el;
  }
  return first;
}
