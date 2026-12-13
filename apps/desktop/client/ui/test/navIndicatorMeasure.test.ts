/**
 * NavIndicator 测量（2026-10-01 CU 修复）：祖先处于缩放变换（对话框 0.85→1 入场）时，
 * 测量结果仍是父容器未变换的布局坐标，动画结束后指示条不会偏位。
 *
 * Run: `cd apps/desktop/client/ui && npx vitest run test/navIndicatorMeasure.test.ts`
 */
import { describe, expect, it } from 'vitest';
import { measureIndicator } from '../src/shared/components/NavIndicator';

function el(
  rect: { x: number; y: number; w: number; h: number },
  layout?: { w: number; h: number },
): HTMLElement {
  const node = document.createElement('div');
  node.getBoundingClientRect = () => ({
    x: rect.x,
    y: rect.y,
    left: rect.x,
    top: rect.y,
    width: rect.w,
    height: rect.h,
    right: rect.x + rect.w,
    bottom: rect.y + rect.h,
    toJSON: () => ({}),
  });
  if (layout) {
    Object.defineProperty(node, 'offsetWidth', { value: layout.w });
    Object.defineProperty(node, 'offsetHeight', { value: layout.h });
  }
  return node;
}

describe('measureIndicator', () => {
  it('无变换：位置 = 矩形差值', () => {
    const parent = el({ x: 100, y: 100, w: 252, h: 600 }, { w: 252, h: 600 });
    const item = el({ x: 110, y: 182, w: 228, h: 36 });
    expect(measureIndicator(parent, item, 'vertical', 16, 0)).toEqual({
      main: 92,
      size: 16,
      cross: 10,
    });
  });

  it('祖先缩放 0.85 时换算回布局坐标（与无变换结果一致）', () => {
    const s = 0.85;
    const parent = el({ x: 100, y: 100, w: 252 * s, h: 600 * s }, { w: 252, h: 600 });
    const item = el({ x: 100 + 10 * s, y: 100 + 82 * s, w: 228 * s, h: 36 * s });
    const g = measureIndicator(parent, item, 'vertical', 16, 0);
    expect(g.main).toBeCloseTo(92, 5);
    expect(g.cross).toBeCloseTo(10, 5);
    expect(g.size).toBe(16);
  });

  it('横向 fill：宽度同样换算', () => {
    const s = 0.5;
    const parent = el({ x: 0, y: 0, w: 400 * s, h: 40 * s }, { w: 400, h: 40 });
    const item = el({ x: 120 * s, y: 0, w: 80 * s, h: 32 * s });
    const g = measureIndicator(parent, item, 'horizontal', 'fill', 0);
    expect(g.main).toBeCloseTo(120, 5);
    expect(g.size).toBeCloseTo(80, 5);
    expect(g.cross).toBeCloseTo(32, 5);
  });

  it('布局尺寸为 0（jsdom / 未挂载）时按 1 处理，不产生 NaN', () => {
    const parent = el({ x: 0, y: 0, w: 0, h: 0 });
    const item = el({ x: 0, y: 10, w: 0, h: 20 });
    expect(measureIndicator(parent, item, 'vertical', 16, 0)).toEqual({
      main: 12,
      size: 16,
      cross: 0,
    });
  });
});
