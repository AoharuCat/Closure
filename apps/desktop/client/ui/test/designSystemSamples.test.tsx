/**
 * 设计系统样板（09-29 UI 美化 R11.4）：预设 / 透明 / 动画 / 立绘切换只改内存状态，离开样板时恢复；
 * 各组共享件都能渲染。
 *
 * Run: `cd apps/desktop/client/ui && npx vitest run test/designSystemSamples.test.tsx`
 */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DesignSystemSamples } from '../src/dev/DesignSystemSamples';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { useAppStore } from '../src/shared/store/appStore';

vi.mock('../src/shared/store/appStore', async () => {
  const { create } = await import('zustand');
  return {
    useAppStore: create(() => ({
      theme: 'light',
      resolvedLocale: 'en-US',
      themePalette: 'serene',
      transparencyEffects: true,
      animationEffects: true,
      showPortraits: true,
    })),
  };
});

beforeEach(() => {
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
  }));
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  useAppStore.setState({
    themePalette: 'serene',
    transparencyEffects: true,
    animationEffects: true,
    showPortraits: true,
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('DesignSystemSamples', () => {
  it('renders every sample group', () => {
    render(
      <ClosureFluentProvider>
        <DesignSystemSamples />
      </ClosureFluentProvider>,
    );
    for (const name of [
      'Surfaces and materials',
      'Panel family',
      'Panel states and empty states',
      'Settings cards',
      'Navigation indicator',
      'Motion',
      'Assistant avatar and streaming text effects',
      'Portrait',
    ]) {
      expect(screen.getByRole('heading', { name })).toBeInTheDocument();
    }
    expect(document.querySelector('.closure-acrylic')).not.toBeNull();
    expect(document.querySelector('.closure-glass')).not.toBeNull();
    expect(document.querySelectorAll('[data-nav-indicator]')).toHaveLength(2);
    expect(document.querySelectorAll('.agent-stream-tail')).toHaveLength(4);
  });

  it('previews preset, transparency, motion and portraits in memory and restores them on unmount', () => {
    const { unmount } = render(
      <ClosureFluentProvider>
        <DesignSystemSamples />
      </ClosureFluentProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Sakura' }));
    expect(useAppStore.getState().themePalette).toBe('sakura');
    expect(document.documentElement.dataset.palette).toBe('sakura');
    fireEvent.click(screen.getByRole('switch', { name: 'Transparency effects' }));
    fireEvent.click(screen.getByRole('switch', { name: 'Animation effects' }));
    fireEvent.click(screen.getByRole('switch', { name: 'Show character art' }));
    expect(useAppStore.getState()).toMatchObject({
      transparencyEffects: false,
      animationEffects: false,
      showPortraits: false,
    });
    expect(document.querySelector('[data-portrait]')).toBeNull();
    act(() => unmount());
    expect(useAppStore.getState()).toMatchObject({
      themePalette: 'serene',
      transparencyEffects: true,
      animationEffects: true,
      showPortraits: true,
    });
  });
});
