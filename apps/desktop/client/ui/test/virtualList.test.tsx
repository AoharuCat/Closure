import { createRef } from 'react';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_VIRTUAL_THRESHOLD,
  VirtualList,
  type VirtualListHandle,
} from '../src/shared/components/VirtualList';

afterEach(cleanup);

function makeItems(count: number) {
  return Array.from({ length: count }, (_, i) => ({ id: `row-${i}`, label: `Item ${i}` }));
}

function mockScrollMetrics(el: HTMLElement, clientHeight: number, scrollTop = 0) {
  let currentScrollTop = scrollTop;
  Object.defineProperty(el, 'clientHeight', { value: clientHeight, configurable: true });
  Object.defineProperty(el, 'scrollTop', {
    get: () => currentScrollTop,
    set: (v: number) => {
      currentScrollTop = v;
    },
    configurable: true,
  });
  el.scrollTo = ((arg: unknown) => {
    if (
      typeof arg === 'object' &&
      arg !== null &&
      'top' in arg &&
      typeof (arg as { top: number }).top === 'number'
    ) {
      currentScrollTop = (arg as { top: number }).top;
    }
  }) as typeof el.scrollTo;
}

describe('VirtualList', () => {
  it('renders flat without virtualization below threshold', () => {
    const items = makeItems(DEFAULT_VIRTUAL_THRESHOLD - 1);
    const { container } = render(
      <VirtualList
        data-testid="vlist"
        items={items}
        estimateSize={40}
        getItemKey={(item) => item.id}
        renderItem={(item) => (
          <div key={item.id} data-row={item.id}>
            {item.label}
          </div>
        )}
      />,
    );
    const root = container.querySelector('[data-testid="vlist"]')!;
    expect(root.getAttribute('data-virtualized')).toBe('false');
    expect(container.querySelectorAll('[data-row]')).toHaveLength(items.length);
  });

  it('gracefully renders initial window in jsdom when container height is 0', () => {
    const items = makeItems(250);
    const { container } = render(
      <VirtualList
        data-testid="vlist"
        items={items}
        estimateSize={40}
        jsdomFallbackCount={50}
        getItemKey={(item) => item.id}
        renderItem={(item) => (
          <div key={item.id} data-row={item.id}>
            {item.label}
          </div>
        )}
      />,
    );
    const root = container.querySelector('[data-testid="vlist"]')!;
    expect(root.getAttribute('data-virtualized')).toBe('false');
    const rendered = container.querySelectorAll('[data-row]');
    expect(rendered).toHaveLength(50);
    expect(rendered[0]?.getAttribute('data-row')).toBe('row-0');
    expect(rendered[49]?.getAttribute('data-row')).toBe('row-49');
  });

  it('virtualizes large lists when viewport height > 0 and slides window on scroll', () => {
    const items = makeItems(500);
    const scrollRef = createRef<HTMLDivElement>();
    const handleRef = createRef<VirtualListHandle>();

    const { container } = render(
      <div
        data-testid="scroll-host"
        ref={(el) => {
          (scrollRef as { current: HTMLDivElement | null }).current = el;
          if (el) mockScrollMetrics(el, 400, 0);
        }}
      >
        <VirtualList
          ref={handleRef}
          data-testid="vlist"
          items={items}
          scrollElementRef={scrollRef}
          estimateSize={40}
          overscan={4}
          getItemKey={(item) => item.id}
          renderItem={(item) => (
            <div key={item.id} data-row={item.id}>
              {item.label}
            </div>
          )}
        />
      </div>,
    );

    const host = container.querySelector<HTMLElement>('[data-testid="scroll-host"]')!;
    fireEvent.scroll(host);

    const initialRange = handleRef.current!.getRange();
    expect(initialRange.virtualized).toBe(true);
    expect(initialRange.startIndex).toBe(0);
    const initialRows = container.querySelectorAll('[data-row]');
    expect(initialRows.length).toBeGreaterThanOrEqual(10);
    expect(initialRows.length).toBeLessThan(40);
    expect(container.querySelector('[data-vlist-spacer="bottom"]')).not.toBeNull();

    // Scroll down to row 200 (200 * 40 = 8000px).
    host.scrollTop = 8000;
    fireEvent.scroll(host);

    const scrolledRange = handleRef.current!.getRange();
    expect(scrolledRange.virtualized).toBe(true);
    expect(scrolledRange.startIndex).toBeGreaterThan(190);
    expect(scrolledRange.endIndex).toBeGreaterThanOrEqual(205);
    expect(container.querySelector('[data-row="row-0"]')).toBeNull();
    expect(container.querySelector('[data-row="row-200"]')).not.toBeNull();
    expect(container.querySelector('[data-vlist-spacer="top"]')).not.toBeNull();
  });

  it('supports dynamic row estimates, scrollToIndex, and keyboard navigation', () => {
    const items = makeItems(120);
    const scrollRef = createRef<HTMLDivElement>();
    const handleRef = createRef<VirtualListHandle>();
    const onActiveIndexChange = vi.fn();

    const { container } = render(
      <div
        data-testid="scroll-host"
        ref={(el) => {
          (scrollRef as { current: HTMLDivElement | null }).current = el;
          if (el) mockScrollMetrics(el, 320, 0);
        }}
      >
        <VirtualList
          ref={handleRef}
          data-testid="vlist"
          items={items}
          scrollElementRef={scrollRef}
          estimateSize={(i) => (i % 2 === 0 ? 32 : 64)}
          overscan={4}
          enableKeyboardNav
          onActiveIndexChange={onActiveIndexChange}
          getItemKey={(item) => item.id}
          renderItem={(item) => (
            <button type="button" key={item.id} data-row={item.id}>
              {item.label}
            </button>
          )}
        />
      </div>,
    );

    const vlist = container.querySelector<HTMLElement>('[data-testid="vlist"]')!;
    const firstRowBtn = container.querySelector<HTMLElement>('[data-row="row-0"]')!;
    fireEvent.keyDown(firstRowBtn, { key: 'ArrowDown' });
    expect(onActiveIndexChange).toHaveBeenLastCalledWith(1);

    fireEvent.keyDown(vlist, { key: 'End' });
    expect(onActiveIndexChange).toHaveBeenLastCalledWith(119);

    fireEvent.keyDown(vlist, { key: 'Home' });
    expect(onActiveIndexChange).toHaveBeenLastCalledWith(0);

    act(() => {
      handleRef.current!.scrollToIndex(60, { align: 'start' });
    });
    expect(scrollRef.current!.scrollTop).toBeGreaterThan(0);
  });
});
