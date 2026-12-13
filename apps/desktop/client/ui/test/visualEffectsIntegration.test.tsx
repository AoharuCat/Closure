/**
 * 09-29 UI 美化 W1 整合：Provider 把偏好 + shell 材质状态落到 html 数据属性（design §1 表），
 * 材质状态 hook 单源订阅，外观页「视觉效果」段读写 store 且只列平台可选项。
 */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WindowMaterialState } from '@closure/shared-contracts';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { VisualEffectsSection } from '../src/shared/components/settings/VisualEffectsSection';
import { resetWindowMaterialStateForTests } from '../src/shared/hooks/useWindowMaterialState';
import { useAppStore } from '../src/shared/store/appStore';
import { Button } from '../src/shared/components/fluent';

vi.mock('../src/shared/store/appStore', async () => {
  const { create } = await import('zustand');
  return {
    useAppStore: create<Record<string, unknown>>((set) => ({
      theme: 'light',
      themePalette: 'serene',
      windowMaterial: 'auto',
      transparencyEffects: true,
      animationEffects: true,
      streamTextEffect: 'glow',
      setThemePalette: (v: string) => set({ themePalette: v }),
      setWindowMaterial: (v: string) => set({ windowMaterial: v }),
      setTransparencyEffects: (v: boolean) => set({ transparencyEffects: v }),
      setAnimationEffects: (v: boolean) => set({ animationEffects: v }),
      setStreamTextEffect: (v: string) => set({ streamTextEffect: v }),
    })),
  };
});

let reducedMotion = false;
let pushMaterial: ((s: WindowMaterialState) => void) | null = null;
const win11: WindowMaterialState = {
  platform: 'win32',
  options: ['auto', 'mica', 'mica-alt', 'acrylic', 'simulated', 'none'],
  effective: 'mica',
  systemReducedTransparency: false,
};

function installBridge(state: WindowMaterialState) {
  (window as unknown as { closureDesktop: unknown }).closureDesktop = {
    system: {
      platform: state.platform,
      getWindowMaterialState: vi.fn().mockResolvedValue(state),
      onWindowMaterialChanged: vi.fn((cb: (s: WindowMaterialState) => void) => {
        pushMaterial = cb;
        return () => {
          pushMaterial = null;
        };
      }),
    },
  };
  resetWindowMaterialStateForTests();
}

beforeEach(() => {
  reducedMotion = false;
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query === '(prefers-reduced-motion: reduce)' && reducedMotion,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
  }));
  installBridge(win11);
  useAppStore.setState({
    theme: 'light',
    themePalette: 'serene',
    transparencyEffects: true,
    animationEffects: true,
    windowMaterial: 'auto',
    streamTextEffect: 'glow',
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  for (const key of ['palette', 'material', 'transparency', 'motion', 'platform'])
    delete document.documentElement.dataset[key];
});

const flush = () =>
  act(async () => {
    await Promise.resolve();
  });
const t = (key: string) => key;
const renderProvider = () =>
  render(
    <ClosureFluentProvider>
      <Button>x</Button>
    </ClosureFluentProvider>,
  );

describe('ClosureFluentProvider · 视觉效果数据属性', () => {
  it('写入 palette / material / platform / transparency / motion，并跟随 shell 推送', async () => {
    renderProvider();
    await flush();
    const ds = document.documentElement.dataset;
    expect(ds).toMatchObject({
      palette: 'serene',
      material: 'mica',
      platform: 'win32',
      transparency: 'on',
      motion: 'full',
    });
    act(() => pushMaterial?.({ ...win11, effective: 'acrylic' }));
    expect(ds.material).toBe('acrylic');
    act(() => useAppStore.setState({ themePalette: 'sakura' }));
    expect(ds.palette).toBe('sakura');
  });

  it('透明效果关闭或系统降低透明度 → material=none + transparency=off（不等 IPC 往返）', async () => {
    renderProvider();
    await flush();
    act(() => useAppStore.setState({ transparencyEffects: false }));
    expect(document.documentElement.dataset).toMatchObject({
      material: 'none',
      transparency: 'off',
    });
    act(() => useAppStore.setState({ transparencyEffects: true }));
    act(() => pushMaterial?.({ ...win11, systemReducedTransparency: true }));
    expect(document.documentElement.dataset).toMatchObject({
      material: 'none',
      transparency: 'off',
    });
  });

  it('动画效果关闭 → motion=reduced；系统减少动态不写属性（由 CSS 媒体查询与 isReducedMotion 兜底）', () => {
    reducedMotion = true;
    renderProvider();
    expect(document.documentElement.dataset.motion).toBe('full');
    act(() => useAppStore.setState({ animationEffects: false }));
    expect(document.documentElement.dataset.motion).toBe('reduced');
  });

  it('非法预设值回落共享樱花默认', () => {
    useAppStore.setState({ themePalette: 'bogus' });
    renderProvider();
    expect(document.documentElement.dataset.palette).toBe('sakura');
  });

  it('无桥时停在安全默认：material=none（不透明），不写 platform', () => {
    (window as unknown as { closureDesktop: unknown }).closureDesktop = undefined;
    resetWindowMaterialStateForTests();
    renderProvider();
    expect(document.documentElement.dataset.material).toBe('none');
    expect(document.documentElement.dataset.platform).toBeUndefined();
  });
});

describe('VisualEffectsSection', () => {
  it('材质下拉只列平台可选项；各控件写回 store', async () => {
    installBridge({
      platform: 'linux',
      options: ['auto', 'simulated', 'none'],
      effective: 'simulated',
      systemReducedTransparency: false,
    });
    render(<VisualEffectsSection t={t} />);
    await flush();
    const select = screen.getByLabelText('settings.windowMaterial') as HTMLSelectElement;
    expect(Array.from(select.options).map((o) => o.value)).toEqual(['auto', 'simulated', 'none']);
    fireEvent.change(select, { target: { value: 'simulated' } });
    expect(useAppStore.getState().windowMaterial).toBe('simulated');

    fireEvent.click(screen.getByRole('button', { name: 'settings.palette_skyline' }));
    expect(useAppStore.getState().themePalette).toBe('skyline');
    fireEvent.click(screen.getByRole('button', { name: 'settings.streamEffect_stardust' }));
    expect(useAppStore.getState().streamTextEffect).toBe('stardust');
    fireEvent.click(screen.getByRole('switch', { name: 'settings.animationEffects' }));
    expect(useAppStore.getState().animationEffects).toBe(false);
  });

  it('系统降低透明度时透明开关锁定并提示', async () => {
    installBridge({ ...win11, systemReducedTransparency: true });
    render(<VisualEffectsSection t={t} />);
    await flush();
    expect(screen.getByRole('switch', { name: 'settings.transparencyEffects' })).toBeDisabled();
    expect(screen.getByText('settings.transparencyLockedBySystem')).toBeInTheDocument();
  });
});
