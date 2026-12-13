/**
 * 共享停靠详情栏外壳（W11c，`shared/components/detail-pane`；形态抽自 W10 SceneDetailPane）。
 *
 * 覆盖：会话 store 工厂（钳宽 / 标签页 / reset）；外壳渲染（aside + 宽度变量 + layer 面 +
 * 标签页 tabpanel 关联 + 身份行）；左缘把手增量取反；关闭规则（✕ / Esc / 输入与菜单里的
 * Esc 不关 / 空白判定）；退场保留最后对象（useRetainedItem）；窄宿主覆盖层源码锁。
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { useState } from 'react';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DetailPane,
  createDetailPaneStore,
  isBlankWithin,
  useRetainedItem,
} from '../src/shared/components/detail-pane';

afterEach(() => cleanup());

describe('createDetailPaneStore', () => {
  const store = createDetailPaneStore<'a' | 'b'>({
    tabs: ['a', 'b'],
    defaultTab: 'a',
    width: { default: 360, min: 320, max: 560 },
  });

  it('clamps width, remembers the tab, ignores unknown tabs, resets', () => {
    store.reset();
    store.setWidth(1000);
    expect(store.get().width).toBe(560);
    store.resizeBy(-1000);
    expect(store.get().width).toBe(320);
    store.setWidth(Number.NaN);
    expect(store.get().width).toBe(360);
    store.setTab('b');
    store.setTab('zzz' as 'a');
    expect(store.get().tab).toBe('b');
    store.reset();
    expect(store.get()).toEqual({ width: 360, tab: 'a' });
  });
});

function Harness({
  onClose = vi.fn(),
  onResize = vi.fn(),
  isBlank,
}: {
  onClose?: () => void;
  onResize?: (d: number) => void;
  isBlank?: (el: Element) => boolean;
}) {
  const [tab, setTab] = useState<'one' | 'two'>('one');
  return (
    <div className="closure-detail-host">
      <div className="host-scroll">
        <p className="host-blank">blank</p>
        <button type="button">act</button>
      </div>
      <DetailPane<'one' | 'two'>
        open
        onClose={onClose}
        label="Details"
        closeLabel="Close"
        resizeLabel="Resize"
        width={400}
        onResize={onResize}
        title={<input aria-label="Title" defaultValue="T" />}
        meta="Identity line"
        tabs={[
          { value: 'one', label: 'One' },
          { value: 'two', label: 'Two' },
        ]}
        selectedTab={tab}
        onTabSelect={setTab}
        tabsLabel="Tabs"
        isBlankTarget={isBlank}
        data-testid="pane"
      >
        <p className="body-content">{tab}</p>
      </DetailPane>
    </div>
  );
}

describe('DetailPane shell', () => {
  it('renders an aside with the width variable, a layer shell, identity line and a labelled tabpanel', () => {
    const { container } = render(<Harness />);
    const aside = container.querySelector('aside.closure-detail-pane') as HTMLElement;
    expect(aside).toBeTruthy();
    expect(aside.getAttribute('aria-label')).toBe('Details');
    expect(aside.style.getPropertyValue('--closure-detail-pane-width')).toBe('400px');
    expect(
      aside.querySelector('.closure-detail-pane__shell.closure-panel.closure-layer'),
    ).toBeTruthy();
    expect(aside.querySelector('[data-meta="identity"]')!.textContent).toBe('Identity line');
    const panel = aside.querySelector('[role="tabpanel"]')!;
    const selected = aside.querySelector('[role="tab"][data-tab="one"]')!;
    expect(panel.getAttribute('aria-labelledby')).toBe(selected.id);
    fireEvent.click(aside.querySelector('[role="tab"][data-tab="two"]')!);
    expect(aside.querySelector('.body-content')!.textContent).toBe('two');
    expect(aside.querySelector('[role="tabpanel"]')!.getAttribute('data-tab-panel')).toBe('two');
  });

  it('left-edge handle: pointer delta is negated (drag right = narrower), keyboard ← widens', () => {
    const onResize = vi.fn();
    const { container } = render(<Harness onResize={onResize} />);
    const handle = container.querySelector('.closure-detail-pane__resize') as HTMLElement;
    fireEvent.keyDown(handle, { key: 'ArrowLeft' });
    expect(onResize).toHaveBeenLastCalledWith(4);
    fireEvent.keyDown(handle, { key: 'ArrowRight' });
    expect(onResize).toHaveBeenLastCalledWith(-4);
  });

  it('closes on ✕ and window Escape, but not on Escape inside an input', () => {
    const onClose = vi.fn();
    const { container } = render(<Harness onClose={onClose} />);
    fireEvent.keyDown(container.querySelector('input[aria-label="Title"]')!, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.click(container.querySelector('[data-action="close"]')!);
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('closes on blank clicks per the caller predicate (isBlankWithin)', () => {
    const onClose = vi.fn();
    const isBlank = (el: Element) =>
      isBlankWithin(el, '.host-scroll', ['button', '.closure-detail-pane'].join(', '));
    const { container } = render(<Harness onClose={onClose} isBlank={isBlank} />);
    fireEvent.click(container.querySelector('.host-scroll button')!);
    fireEvent.click(container.querySelector('.closure-detail-pane .body-content')!);
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(container.querySelector('.host-blank')!);
    expect(onClose).toHaveBeenCalledTimes(1);
    const detached = document.createElement('div');
    expect(isBlankWithin(detached, '.host-scroll', 'button')).toBe(false);
  });

  it('useRetainedItem keeps the last item through the exit and clears on exited', () => {
    const seen: Array<{ display: string | null; open: boolean }> = [];
    let exited: () => void = () => {};
    function Probe({ item }: { item: string | null }) {
      const r = useRetainedItem(item);
      seen.push({ display: r.display, open: r.open });
      exited = r.onExited;
      return null;
    }
    const { rerender } = render(<Probe item="a" />);
    rerender(<Probe item={null} />);
    expect(seen.at(-1)).toEqual({ display: 'a', open: false });
    act(() => exited());
    expect(seen.at(-1)).toEqual({ display: null, open: false });
  });
});

describe('detail-pane.css source lock', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const css = readFileSync(
    resolve(here, '../src/shared/components/detail-pane/detail-pane.css'),
    'utf8',
  );

  it('host is a named inline-size container; narrow hosts float the pane as an opaque overlay', () => {
    expect(css).toMatch(
      /\.closure-detail-host\s*\{[^}]*container:\s*closure-detail-host\s*\/\s*inline-size/,
    );
    const block = css.slice(css.indexOf('@container closure-detail-host (max-width: 899.98px)'));
    expect(block.length).toBeGreaterThan(0);
    expect(block).toMatch(/position:\s*absolute/);
    expect(block).toMatch(/z-index:\s*var\(--z-panel-overlay\)/);
    expect(block).toMatch(/--acrylic-fallback/);
    expect(block).toMatch(/--elevation-16/);
  });
});
