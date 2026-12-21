/** A sticky save dock covered a model switch after automatic scrolling. Reserve measured clearance and release it on page exit. */
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useProviderActionClearance } from '../src/features/model-settings/useProviderActionClearance';

const property = '--provider-action-dock-height';
let height = 72;
let onResize: () => void;
const observe = vi.fn();
const disconnect = vi.fn();
function Harness() {
  const dockRef = useProviderActionClearance();
  return (
    <div className="provider-detail">
      <section>
        <input aria-label="Fixture model" />
      </section>
      <div ref={dockRef} className="provider-action-dock" />
    </div>
  );
}
function mount(prior = '', priorityFixture?: string) {
  const scrollport = document.createElement('section');
  scrollport.className = 'settings-dialog-page';
  if (prior) scrollport.style.setProperty(property, prior, 'important');
  if (priorityFixture)
    vi.spyOn(scrollport.style, 'getPropertyPriority').mockReturnValue(priorityFixture);
  document.body.appendChild(scrollport);
  const rendered = render(<Harness />, { container: scrollport });
  return { scrollport, ...rendered };
}
beforeEach(() => {
  height = 72;
  observe.mockClear();
  disconnect.mockClear();
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function () {
    return {
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      right: 100,
      bottom: height,
      width: 100,
      height,
      toJSON: () => ({}),
    };
  });
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(callback: () => void) {
        onResize = callback;
      }
      observe = observe;
      disconnect = disconnect;
    },
  );
});
afterEach(() => {
  cleanup();
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('provider action dock scroll clearance', () => {
  it('measures the dock, follows multiline errors/wrapped buttons and avoids fractional resize feedback', () => {
    const { scrollport } = mount();
    expect(scrollport.style.getPropertyValue(property)).toBe('72px');
    expect(observe).toHaveBeenCalledWith(scrollport.querySelector('.provider-action-dock'));
    height = 168.4;
    act(() => onResize());
    expect(scrollport.style.getPropertyValue(property)).toBe('169px');
    const set = vi.spyOn(scrollport.style, 'setProperty');
    height = 168.6;
    act(() => onResize());
    expect(set).not.toHaveBeenCalled();
    height = 84;
    act(() => window.dispatchEvent(new Event('resize')));
    expect(scrollport.style.getPropertyValue(property)).toBe('84px');
  });

  it('restores the earlier scrollport value/priority on exit and ignores late observer callbacks', () => {
    const { scrollport, unmount } = mount('28px', 'important');
    // jsdom's custom-property implementation drops !important. Assert the setter's restoration contract.
    const write = vi.spyOn(scrollport.style, 'setProperty');
    unmount();
    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(scrollport.style.getPropertyValue(property)).toBe('28px');
    expect(write).toHaveBeenLastCalledWith(property, '28px', 'important');
    height = 200;
    act(() => onResize());
    expect(scrollport.style.getPropertyValue(property)).toBe('28px');
  });

  it('does not overwrite a newer owner value during cleanup and ignores invalid measurements', () => {
    const { scrollport, unmount } = mount();
    height = Number.POSITIVE_INFINITY;
    act(() => onResize());
    expect(scrollport.style.getPropertyValue(property)).toBe('72px');
    scrollport.style.setProperty(property, '240px');
    unmount();
    expect(scrollport.style.getPropertyValue(property)).toBe('240px');
  });

  it('removes its scroll clearance when there was no original inline value', () => {
    const { scrollport, unmount } = mount();
    unmount();
    expect(scrollport.style.getPropertyValue(property)).toBe('');
  });
});
