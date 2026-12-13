import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WindowControls, detectIsLinux } from '../src/shared/components/WindowControls';
import { TopBar } from '../src/features/top-bar/TopBar';

beforeEach(() => {
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete (window as unknown as { closureDesktop?: unknown }).closureDesktop;
});

function setDesktopSystemMock(overrides: Record<string, unknown>) {
  window.closureDesktop = {
    system: {
      platform: 'linux',
      minimize: vi.fn(),
      maximize: vi.fn(),
      close: vi.fn(),
      isMaximized: vi.fn().mockResolvedValue(false),
      ...overrides,
    },
  } as unknown as typeof window.closureDesktop;
}

describe('WindowControls Linux synchronization', () => {
  it('renders custom controls on Linux, syncs initial isMaximized, and follows onMaximizedChanged without blind local flip', async () => {
    let listener: ((maximized: boolean) => void) | null = null;
    const unsubscribe = vi.fn();
    const maximize = vi.fn();
    const minimize = vi.fn();
    const close = vi.fn();

    setDesktopSystemMock({
      platform: 'linux',
      minimize,
      maximize,
      close,
      isMaximized: vi.fn().mockResolvedValue(false),
      onMaximizedChanged: vi.fn((cb: (maximized: boolean) => void) => {
        listener = cb;
        return unsubscribe;
      }),
    });

    expect(detectIsLinux()).toBe(true);
    const { unmount } = render(<WindowControls />);

    const buttons = screen.getAllByRole('button');
    expect(buttons).toHaveLength(3);
    const maxBtn = buttons[1];
    const initialLabel = maxBtn.getAttribute('aria-label');
    expect(initialLabel).toBeTruthy();

    // Clicking maximize with event bridge present must NOT optimistically flip label
    // (e.g. tiling WM may reject maximize).
    fireEvent.click(maxBtn);
    expect(maximize).toHaveBeenCalledTimes(1);
    expect(maxBtn.getAttribute('aria-label')).toBe(initialLabel);

    // Main process push updates button aria-label to restore, then back to maximize.
    act(() => {
      listener?.(true);
    });
    const restoredLabel = maxBtn.getAttribute('aria-label');
    expect(restoredLabel).not.toBe(initialLabel);

    act(() => {
      listener?.(false);
    });
    expect(maxBtn.getAttribute('aria-label')).toBe(initialLabel);

    fireEvent.click(buttons[0]);
    expect(minimize).toHaveBeenCalledTimes(1);
    fireEvent.click(buttons[2]);
    expect(close).toHaveBeenCalledTimes(1);

    unmount();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('ignores stale initial isMaximized() resolution if onMaximizedChanged already pushed newer state', async () => {
    let resolveInitial!: (val: boolean) => void;
    let listener: ((maximized: boolean) => void) | null = null;
    const initialPromise = new Promise<boolean>((resolve) => {
      resolveInitial = resolve;
    });

    setDesktopSystemMock({
      platform: 'linux',
      isMaximized: vi.fn(() => initialPromise),
      onMaximizedChanged: vi.fn((cb: (maximized: boolean) => void) => {
        listener = cb;
        return () => {};
      }),
    });

    render(<WindowControls />);
    const maxBtn = screen.getAllByRole('button')[1];
    const unmaxLabel = maxBtn.getAttribute('aria-label');

    act(() => {
      listener?.(true);
    });
    const maxLabel = maxBtn.getAttribute('aria-label');
    expect(maxLabel).not.toBe(unmaxLabel);

    await act(async () => {
      resolveInitial(false);
      await initialPromise;
    });
    expect(maxBtn.getAttribute('aria-label')).toBe(maxLabel);
  });

  it('falls back to local toggle when onMaximizedChanged bridge is absent', async () => {
    const maximize = vi.fn();
    setDesktopSystemMock({
      platform: 'linux',
      maximize,
      isMaximized: vi.fn().mockResolvedValue(false),
    });

    render(<WindowControls />);
    const maxBtn = screen.getAllByRole('button')[1];
    const initialLabel = maxBtn.getAttribute('aria-label');

    fireEvent.click(maxBtn);
    expect(maximize).toHaveBeenCalledTimes(1);
    await waitFor(() => {
      expect(maxBtn.getAttribute('aria-label')).not.toBe(initialLabel);
    });
  });

  it('returns null on darwin', () => {
    setDesktopSystemMock({ platform: 'darwin' });
    const { container } = render(<WindowControls />);
    expect(container.firstChild).toBeNull();
  });
});

describe('TopBar Linux double-click maximize', () => {
  it('maximizes when double-clicking empty topbar or brand area on Linux, and ignores interactive subtrees', () => {
    const maximize = vi.fn();
    setDesktopSystemMock({
      platform: 'linux',
      maximize,
      onMaximizedChanged: vi.fn(() => () => {}),
    });

    const { container } = render(<TopBar />);
    const header = container.querySelector('header.workspace-topbar') as HTMLElement;
    const brand = container.querySelector('.workspace-brand') as HTMLElement;
    const menu = container.querySelector('.topbar-menu') as HTMLElement;
    const menuTrigger = container.querySelector('.topbar-menu-trigger') as HTMLElement;
    const utility = container.querySelector('.topbar-utility-actions') as HTMLElement;
    const winControls = container.querySelector('.window-controls') as HTMLElement;

    expect(header).toBeTruthy();
    expect(brand).toBeTruthy();

    fireEvent.doubleClick(header);
    expect(maximize).toHaveBeenCalledTimes(1);

    fireEvent.doubleClick(brand);
    expect(maximize).toHaveBeenCalledTimes(2);

    fireEvent.doubleClick(menu);
    fireEvent.doubleClick(menuTrigger);
    fireEvent.doubleClick(utility);
    fireEvent.doubleClick(winControls);
    expect(maximize).toHaveBeenCalledTimes(2);
  });

  it('does not trigger double-click maximize on win32 or darwin', () => {
    const maximizeWin = vi.fn();
    setDesktopSystemMock({
      platform: 'win32',
      maximize: maximizeWin,
      onMaximizedChanged: vi.fn(() => () => {}),
    });

    const { container, unmount } = render(<TopBar />);
    fireEvent.doubleClick(container.querySelector('header.workspace-topbar') as HTMLElement);
    expect(maximizeWin).not.toHaveBeenCalled();
    unmount();

    const maximizeMac = vi.fn();
    setDesktopSystemMock({
      platform: 'darwin',
      maximize: maximizeMac,
    });
    const macView = render(<TopBar />);
    fireEvent.doubleClick(
      macView.container.querySelector('header.workspace-topbar') as HTMLElement,
    );
    expect(maximizeMac).not.toHaveBeenCalled();
  });
});
