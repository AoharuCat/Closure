/**
 * R12（2026-10-01）：可露希尔立绘组件 Portrait——纯装饰契约与「显示立绘」开关。
 *
 * Run: `cd apps/desktop/client/ui && pnpm test portrait`
 * (never repo-root npx vitest — jsdom env lost — testing-discipline)
 */
import { cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Portrait } from '../src/shared/components/Portrait';
import { useAppStore } from '../src/shared/store/appStore';

describe('Portrait（R12 立绘）', () => {
  beforeEach(() => {
    useAppStore.setState({ showPortraits: true } as any);
  });
  afterEach(() => cleanup());

  it('默认 hero / 右侧 / 精英一；纯装饰：aria-hidden、空 alt、不可拖拽', () => {
    const { container } = render(<Portrait />);
    const img = container.querySelector('img') as HTMLImageElement;
    expect(img).not.toBeNull();
    expect(img.getAttribute('aria-hidden')).toBe('true');
    expect(img.getAttribute('alt')).toBe('');
    expect(img.getAttribute('draggable')).toBe('false');
    expect(img.dataset.portrait).toBe('e1');
    expect(img.className).toBe(
      'closure-portrait closure-portrait--hero closure-portrait--right closure-portrait--e1',
    );
    expect(img.getAttribute('src')).toMatch(/closure-e1/);
  });

  it('variant / mode / side / className 映射到类名与素材', () => {
    const { container } = render(
      <Portrait variant="e2" mode="backdrop" side="left" className="host-extra" />,
    );
    const img = container.querySelector('img') as HTMLImageElement;
    expect(img.classList.contains('closure-portrait--backdrop')).toBe(true);
    expect(img.classList.contains('closure-portrait--left')).toBe(true);
    expect(img.classList.contains('host-extra')).toBe(true);
    expect(img.getAttribute('src')).toMatch(/closure-e2/);
  });

  it('「显示立绘」关闭 → 不渲染；缺省键（旧快照）视为开启', () => {
    useAppStore.setState({ showPortraits: false } as any);
    const off = render(<Portrait />);
    expect(off.container.querySelector('img')).toBeNull();
    cleanup();
    useAppStore.setState({ showPortraits: undefined } as any);
    const legacy = render(<Portrait />);
    expect(legacy.container.querySelector('img')).not.toBeNull();
  });
});
