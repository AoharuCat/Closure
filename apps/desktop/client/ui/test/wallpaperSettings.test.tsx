/**
 * 08-25 设置：全窗口壁纸式背景（App 根唯一层，不分区）。三层：
 * - App 根背景层——有 url 渲染（background-image + opacity 内联变量）、无 url 不渲染、
 *   清空即卸载；`html[data-wallpaper]` 开关随 url 走（页面底面让位用）；
 *   08-29 磨砂滑杆化：wallpaperFrostBlur > 0 → 内联 filter blur + 过扫 transform
 *   （N=20 时 =1.05 与旧固定磨砂严格一致）；= 0 → 无 filter/transform；
 * - settingsSlice——setter 即存快照（携带 wallpaperUrl/wallpaperOpacity/wallpaperFrostBlur）
 *   + 0.1–1 / 0–50 钳制 + loadUserPreferences 水合；
 * - AppearanceSettingsPage——不透明度滑杆 10–100（0.1–1 的百分数面）、磨砂滑杆 0–50
 *   （{n}px 值面）、选图/恢复走 preload 桥（两滑杆均仅已设壁纸时显示）。
 *
 * （本包测试纪律：cd 到包内跑 vitest，勿在仓库根直跑——jsdom env 会丢。）
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { create } from 'zustand';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSettingsSlice, type SettingsSlice } from '../src/shared/store/settingsSlice';

const HERE = dirname(fileURLToPath(import.meta.url));
const readUiCss = (relPath: string) => readFileSync(resolve(HERE, '../src', relPath), 'utf8');

// App 渲染面：五个视图组件与两个窗口钩子与本任务无关，mock 成空——被测对象是
// App.tsx 挂的那一层 .app-wallpaper。store 用真实 appStore（jsdom 可直接组装）。
vi.mock('../src/features/top-bar/TopBar', () => ({ TopBar: () => null }));
vi.mock('../src/pages/projects/ProjectsPage', () => ({ ProjectsPage: () => null }));
vi.mock('../src/pages/workspace/WorkspacePage', () => ({ WorkspacePage: () => null }));
vi.mock('../src/features/command-palette/CommandPalette', () => ({ CommandPalette: () => null }));
vi.mock('../src/shared/components/Toast', () => ({ Toast: () => null }));
vi.mock('../src/shared/components/ConfirmDialog', () => ({ ConfirmDialog: () => null }));
vi.mock('../src/shared/hooks/useToolEvents', () => ({ useToolEvents: () => {} }));
vi.mock('../src/shared/hooks/useCloseGuard', () => ({ useCloseGuard: () => {} }));

import { App, sanitizeWallpaperUrl } from '../src/app/App';
import { mapWallpaperImportErrorKey } from '../src/shared/utils/wallpaperUrl';
import { useAppStore } from '../src/shared/store/appStore';
import { AppearanceSettingsPage } from '../src/shared/components/settings/AppearanceSettingsPage';
import { VisualEffectsSection } from '../src/shared/components/settings/VisualEffectsSection';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { SettingsDialog } from '../src/shared/components/SettingsDialog';
import { resetWindowMaterialStateForTests } from '../src/shared/hooks/useWindowMaterialState';
import { translate } from '../src/shared/i18n/useI18n';

const tFake = (key: string, vars?: Record<string, string | number>) =>
  vars?.n !== undefined ? `${key}:${vars.n}` : key;

afterEach(() => cleanup());

describe('App 根背景层（全窗口壁纸，08-25）', () => {
  beforeEach(() => {
    (window as any).closureDesktop = {
      settings: {
        saveUserPreferences: vi.fn().mockResolvedValue(undefined),
        loadUserPreferences: vi.fn(),
        listImportedFonts: vi.fn().mockResolvedValue([]),
      },
    };
    useAppStore.setState({
      wallpaperUrl: '',
      wallpaperLoadStatus: 'idle',
      wallpaperOpacity: 1,
      wallpaperFrostBlur: 0,
    } as any);
    delete document.documentElement.dataset.wallpaper;
    delete document.documentElement.dataset.wallpaperFrost;
  });

  it('renders nothing when no wallpaper url is set', () => {
    const { container } = render(<App />);
    expect(container.querySelector('.app-wallpaper')).toBeNull();
    expect(document.documentElement.dataset.wallpaper).toBeUndefined();
  });

  it('renders the fixed bottom layer with the url and opacity when set', () => {
    useAppStore.getState().setWallpaperUrl('orison-file:///C:/Users/t/bg.png');
    useAppStore.getState().setWallpaperOpacity(0.4);

    const { container } = render(<App />);
    const layer = container.querySelector('.app-wallpaper') as HTMLElement;
    expect(layer).not.toBeNull();
    expect(layer.style.backgroundImage).toContain('orison-file:///C:/Users/t/bg.png');
    expect(layer.style.opacity).toBe('0.4');
    // 页面底面让位开关随 url 挂上（global.css 的 html[data-wallpaper] 规则消费）。
    expect(document.documentElement.dataset.wallpaper).toBe('on');
  });

  it('unmounts the layer (and clears the html flag) when the wallpaper is reset', () => {
    useAppStore.getState().setWallpaperUrl('orison-file:///C:/Users/t/bg.png');
    const { container, rerender } = render(<App />);
    expect(container.querySelector('.app-wallpaper')).not.toBeNull();

    useAppStore.getState().setWallpaperUrl('');
    rerender(<App />);
    expect(container.querySelector('.app-wallpaper')).toBeNull();
    expect(document.documentElement.dataset.wallpaper).toBeUndefined();
  });

  it('08-29 磨砂滑杆化：blur > 0 → 内联 filter + 过扫 transform（20 = 旧固定行为）；0 → 无', () => {
    useAppStore.getState().setWallpaperUrl('orison-file:///C:/Users/t/bg.png');
    useAppStore.setState({ wallpaperFrostBlur: 20 } as any);
    const { container, rerender } = render(<App />);
    let layer = container.querySelector('.app-wallpaper') as HTMLElement;
    // 类名恒为纯基类（--frost 固定变体已退役，强度走内联样式）。
    expect(layer.className).toBe('app-wallpaper');
    expect(layer.style.filter).toBe('blur(20px)');
    expect(layer.style.transform).toBe('scale(1.05)');

    useAppStore.setState({ wallpaperFrostBlur: 6 } as any);
    rerender(<App />);
    layer = container.querySelector('.app-wallpaper') as HTMLElement;
    expect(layer.style.filter).toBe('blur(6px)');
    expect(layer.style.transform).toBe('scale(1.015)');

    useAppStore.setState({ wallpaperFrostBlur: 0 } as any);
    rerender(<App />);
    layer = container.querySelector('.app-wallpaper') as HTMLElement;
    expect(layer.style.filter).toBe('');
    expect(layer.style.transform).toBe('');
  });

  it('blocks external URLs, file://, CSS breakout payloads, and control chars in wallpaperUrl while accepting closure-file:/// and orison-file:///', () => {
    const validUrls = [
      'closure-file:///C:/Users/t/wallpaper/bg.webp',
      'orison-file:///C:/Users/t/bg.png',
      'closure-file:///Users/alice/my%20bg.jpg',
      'closure-file:///C:/Users/t/wallpaper/bg.png?v=1732752000000',
      'orison-file:///C:/Users/t/bg.webp?v=42',
      'closure-file:///%2Fserver/share/bg.png?v=7',
    ];
    for (const url of validUrls) {
      expect(sanitizeWallpaperUrl(url)).toBe(url);
      useAppStore.setState({
        wallpaperUrl: url,
        wallpaperLoadStatus: 'ok',
        wallpaperOpacity: 0.6,
        wallpaperFrostBlur: 0,
      } as any);
      const { container, unmount } = render(<App />);
      const layer = container.querySelector('.app-wallpaper') as HTMLElement | null;
      expect(layer).not.toBeNull();
      expect(layer!.style.backgroundImage).toContain(url);
      unmount();
    }

    const maliciousUrls = [
      '',
      '   ',
      'closure-file:///',
      'orison-file:///',
      'closure-file:////evil.host/share/bg.png',
      'https://evil.example/track.png',
      'http://127.0.0.1:8080/leak.png',
      'file:///C:/Windows/System32/drivers/etc/hosts',
      'javascript:alert(1)',
      'data:image/svg+xml,<svg onload=alert(1)>',
      'closure-file:///C:/w/bg.png"), url("https://evil.example/x',
      "closure-file:///C:/w/bg.png'); background: red",
      'closure-file:///C:/w/bg\\escape.png',
      'closure-file:///C:/w/bg(1).png',
      'closure-file:///C:/w/bg.png\n;background:url(https://evil.example)',
      'closure-file:///C:/w/bg.png\r\nX',
      'closure-file:///C:/w/bg.png\u0000',
      'closure-file:///C:/w/bg.png?v=abc',
      'closure-file:///C:/w/bg.png?v=1&evil=2',
      'closure-file:///C:/w/bg.png?foo=bar',
      'closure-file:///C:/w/bg.png#frag',
      'closure-file:///C:/w/bg.png injected',
    ];
    for (const bad of maliciousUrls) {
      expect(sanitizeWallpaperUrl(bad), `Expected rejection for ${JSON.stringify(bad)}`).toBe('');
      useAppStore.setState({
        wallpaperUrl: bad,
        wallpaperLoadStatus: 'idle',
        wallpaperOpacity: 0.8,
        wallpaperFrostBlur: 0,
      } as any);
      const { container, unmount } = render(<App />);
      expect(
        container.querySelector('.app-wallpaper'),
        `Should not render layer for ${JSON.stringify(bad)}`,
      ).toBeNull();
      unmount();
    }
  });

  it('auto-revokes html[data-wallpaper] and hides .app-wallpaper when Image probe fails, then recovers on new ?v= url', () => {
    const probes: Array<{
      src: string;
      onload: (() => void) | null;
      onerror: (() => void) | null;
    }> = [];
    const OriginalImage = globalThis.Image;
    class FakeImage {
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      private _src = '';
      get src() {
        return this._src;
      }
      set src(value: string) {
        this._src = value;
        probes.push(this);
      }
    }
    vi.stubGlobal('Image', FakeImage);
    try {
      useAppStore.getState().setWallpaperUrl('closure-file:///C:/w/bg.png?v=1');
      useAppStore.getState().setWallpaperFrostBlur(16);
      const { container, rerender } = render(<App />);
      expect(document.documentElement.dataset.wallpaper).toBe('on');
      expect(document.documentElement.dataset.wallpaperFrost).toBe('on');
      expect(container.querySelector('.app-wallpaper')).not.toBeNull();
      expect(probes.at(-1)?.src).toBe('closure-file:///C:/w/bg.png?v=1');

      // Simulate externally deleted/corrupted wallpaper file
      act(() => {
        probes.at(-1)?.onerror?.();
      });
      rerender(<App />);
      expect(useAppStore.getState().wallpaperLoadStatus).toBe('error');
      expect(document.documentElement.dataset.wallpaper).toBeUndefined();
      expect(document.documentElement.dataset.wallpaperFrost).toBeUndefined();
      expect(container.querySelector('.app-wallpaper')).toBeNull();

      // Re-importing same filename with fresh ?v=2 restores wallpaper cleanly
      act(() => {
        useAppStore.getState().setWallpaperUrl('closure-file:///C:/w/bg.png?v=2');
      });
      rerender(<App />);
      expect(document.documentElement.dataset.wallpaper).toBe('on');
      expect(document.documentElement.dataset.wallpaperFrost).toBe('on');
      expect(probes.at(-1)?.src).toBe('closure-file:///C:/w/bg.png?v=2');
      act(() => {
        probes.at(-1)?.onload?.();
      });
      expect(useAppStore.getState().wallpaperLoadStatus).toBe('ok');
      expect(container.querySelector('.app-wallpaper')).not.toBeNull();
    } finally {
      vi.stubGlobal('Image', OriginalImage);
    }
  });
});

describe('settingsSlice 壁纸持久化（08-25）', () => {
  // 最小组合 store（本包测试纪律）：只装被测 slice。
  const useTestStore = create<SettingsSlice>()((...args) => ({
    ...createSettingsSlice(...args),
  }));

  beforeEach(() => {
    vi.restoreAllMocks();
    (window as any).closureDesktop = {
      settings: {
        saveUserPreferences: vi.fn().mockResolvedValue(undefined),
        loadUserPreferences: vi.fn(),
        listImportedFonts: vi.fn().mockResolvedValue([]),
      },
    };
  });

  it('setter 即存快照，payload 携带 wallpaperUrl / wallpaperOpacity', () => {
    useTestStore.getState().setWallpaperUrl('orison-file:///C:/w/bg.png');
    expect((window as any).closureDesktop.settings.saveUserPreferences).toHaveBeenCalledWith(
      expect.objectContaining({ wallpaperUrl: 'orison-file:///C:/w/bg.png' }),
    );
    expect(useTestStore.getState().wallpaperUrl).toBe('orison-file:///C:/w/bg.png');

    useTestStore.getState().setWallpaperOpacity(0.55);
    expect((window as any).closureDesktop.settings.saveUserPreferences).toHaveBeenCalledWith(
      expect.objectContaining({ wallpaperOpacity: 0.55 }),
    );
  });

  it('清空壁纸的快照不携带旧 URL（整文件覆盖写不复活已清除的壁纸）', () => {
    useTestStore.getState().setWallpaperUrl('orison-file:///C:/w/old.png');
    (window as any).closureDesktop.settings.saveUserPreferences.mockClear();
    useTestStore.getState().setWallpaperUrl('');
    const call = (window as any).closureDesktop.settings.saveUserPreferences.mock.calls[0][0];
    expect(call.wallpaperUrl).toBeUndefined();
    expect(useTestStore.getState().wallpaperUrl).toBe('');
  });

  it('他处偏好 setter 的基座快照携带壁纸三键（不丢字段）', () => {
    useTestStore.getState().setWallpaperUrl('orison-file:///C:/w/bg.png');
    useTestStore.getState().setWallpaperOpacity(0.7);
    useTestStore.getState().setWallpaperFrostBlur(20);
    (window as any).closureDesktop.settings.saveUserPreferences.mockClear();
    useTestStore.getState().setShowWordCount(false);
    expect((window as any).closureDesktop.settings.saveUserPreferences).toHaveBeenCalledWith(
      expect.objectContaining({
        wallpaperUrl: 'orison-file:///C:/w/bg.png',
        wallpaperOpacity: 0.7,
        wallpaperFrostBlur: 20,
      }),
    );
  });

  it('透明度钳制到 0.1–1 界内；非法值回默认 1', () => {
    useTestStore.getState().setWallpaperOpacity(0);
    expect(useTestStore.getState().wallpaperOpacity).toBe(0.1);
    useTestStore.getState().setWallpaperOpacity(5);
    expect(useTestStore.getState().wallpaperOpacity).toBe(1);
    useTestStore.getState().setWallpaperOpacity(Number.NaN);
    expect(useTestStore.getState().wallpaperOpacity).toBe(1);
  });

  it('loadUserPreferences 水合壁纸（越界值防御性钳回；缺键回默认）', async () => {
    (window as any).closureDesktop.settings.loadUserPreferences.mockResolvedValue({
      theme: 'system',
      locale: 'system',
      wallpaperUrl: 'orison-file:///C:/w/bg.png',
      wallpaperOpacity: 2,
    });
    await useTestStore.getState().loadUserPreferences();
    expect(useTestStore.getState().wallpaperUrl).toBe('orison-file:///C:/w/bg.png');
    expect(useTestStore.getState().wallpaperOpacity).toBe(1);
    expect(document.documentElement.dataset.wallpaper).toBe('on');

    // 存量偏好文件（无壁纸键）→ 无壁纸 + 默认透明度。
    (window as any).closureDesktop.settings.loadUserPreferences.mockResolvedValue({
      theme: 'system',
      locale: 'system',
    });
    await useTestStore.getState().loadUserPreferences();
    expect(useTestStore.getState().wallpaperUrl).toBe('');
    expect(useTestStore.getState().wallpaperOpacity).toBe(1);
    expect(document.documentElement.dataset.wallpaper).toBeUndefined();
  });

  it('08-29 磨砂滑杆化：setter 即存快照；水合回读（缺键回默认 0）', async () => {
    useTestStore.getState().setWallpaperFrostBlur(20);
    expect((window as any).closureDesktop.settings.saveUserPreferences).toHaveBeenCalledWith(
      expect.objectContaining({ wallpaperFrostBlur: 20 }),
    );
    expect(useTestStore.getState().wallpaperFrostBlur).toBe(20);

    (window as any).closureDesktop.settings.loadUserPreferences.mockResolvedValue({
      theme: 'system',
      locale: 'system',
      wallpaperFrostBlur: 12,
    });
    await useTestStore.getState().loadUserPreferences();
    expect(useTestStore.getState().wallpaperFrostBlur).toBe(12);

    // 存量文件无 wallpaperFrostBlur 键 → 默认 0（关）。
    (window as any).closureDesktop.settings.loadUserPreferences.mockResolvedValue({
      theme: 'system',
      locale: 'system',
    });
    await useTestStore.getState().loadUserPreferences();
    expect(useTestStore.getState().wallpaperFrostBlur).toBe(0);
  });

  it('磨砂半径钳制到 0–50 整数界内；非法值回默认 0', () => {
    useTestStore.getState().setWallpaperFrostBlur(999);
    expect(useTestStore.getState().wallpaperFrostBlur).toBe(50);
    useTestStore.getState().setWallpaperFrostBlur(-5);
    expect(useTestStore.getState().wallpaperFrostBlur).toBe(0);
    useTestStore.getState().setWallpaperFrostBlur(12.7);
    expect(useTestStore.getState().wallpaperFrostBlur).toBe(13);
    useTestStore.getState().setWallpaperFrostBlur(Number.NaN);
    expect(useTestStore.getState().wallpaperFrostBlur).toBe(0);
  });

  it('applyWallpaper gates html[data-wallpaper] through sanitizeWallpaperUrl and syncs data-wallpaper-frost', async () => {
    delete document.documentElement.dataset.wallpaper;
    delete document.documentElement.dataset.wallpaperFrost;

    useTestStore.getState().setWallpaperUrl('javascript:alert(1)');
    expect(document.documentElement.dataset.wallpaper).toBeUndefined();
    expect(document.documentElement.dataset.wallpaperFrost).toBeUndefined();

    (window as any).closureDesktop.settings.loadUserPreferences.mockResolvedValue({
      theme: 'dark',
      locale: 'zh-CN',
      wallpaperUrl: 'https://evil.example/a.png',
      wallpaperFrostBlur: 20,
    });
    await useTestStore.getState().loadUserPreferences();
    expect(document.documentElement.dataset.wallpaper).toBeUndefined();
    expect(document.documentElement.dataset.wallpaperFrost).toBeUndefined();

    useTestStore.getState().setWallpaperUrl('closure-file:///C:/w/ok.png?v=123');
    useTestStore.getState().previewWallpaperFrostBlur(18);
    expect(document.documentElement.dataset.wallpaper).toBe('on');
    expect(document.documentElement.dataset.wallpaperFrost).toBe('on');
    // previewWallpaperFrostBlur updates store/DOM without IPC write
    (window as any).closureDesktop.settings.saveUserPreferences.mockClear();
    useTestStore.getState().previewWallpaperOpacity(0.45);
    useTestStore.getState().previewWallpaperFrostBlur(0);
    expect(useTestStore.getState().wallpaperOpacity).toBe(0.45);
    expect(useTestStore.getState().wallpaperFrostBlur).toBe(0);
    expect(document.documentElement.dataset.wallpaperFrost).toBeUndefined();
    expect((window as any).closureDesktop.settings.saveUserPreferences).not.toHaveBeenCalled();
  });
});

describe('AppearanceSettingsPage 背景卡（08-25）', () => {
  function renderAppearancePage(opts: {
    url: string;
    opacity: number;
    frostBlur?: number;
    setUrl?: ReturnType<typeof vi.fn>;
    setOpacity?: ReturnType<typeof vi.fn>;
    previewOpacity?: ReturnType<typeof vi.fn>;
    setFrostBlur?: ReturnType<typeof vi.fn>;
    previewFrostBlur?: ReturnType<typeof vi.fn>;
  }) {
    return render(
      <AppearanceSettingsPage
        t={tFake}
        theme="system"
        setTheme={vi.fn()}
        editorLineHeight={1.75}
        setEditorLineHeight={vi.fn()}
        readingFontFamily=""
        setReadingFontFamily={vi.fn()}
        readingFontWeight={400}
        setReadingFontWeight={vi.fn()}
        readingFontScale={1}
        setReadingFontScale={vi.fn()}
        resetReadingPreferences={vi.fn()}
        wallpaperUrl={opts.url}
        setWallpaperUrl={opts.setUrl ?? vi.fn()}
        wallpaperOpacity={opts.opacity}
        setWallpaperOpacity={opts.setOpacity ?? vi.fn()}
        previewWallpaperOpacity={opts.previewOpacity}
        wallpaperFrostBlur={opts.frostBlur ?? 0}
        setWallpaperFrostBlur={opts.setFrostBlur ?? vi.fn()}
        previewWallpaperFrostBlur={opts.previewFrostBlur}
        // R8 界面缩放：与本文件无关的兄弟设置项，喂缺省桩即可。
        interfaceScale={1}
        setInterfaceScale={vi.fn()}
      />,
    );
  }

  beforeEach(() => {
    useAppStore.setState({
      wallpaperUrl: '',
      wallpaperLoadStatus: 'idle',
      wallpaperOpacity: 1,
      wallpaperFrostBlur: 0,
    } as any);
    (window as any).closureDesktop = {
      settings: {
        listImportedFonts: vi.fn().mockResolvedValue([]),
        importFonts: vi.fn(),
        importWallpaper: vi.fn(),
        clearWallpaper: vi.fn().mockResolvedValue(undefined),
      },
    };
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('unset state: shows the none-label, no slider, no reset button', () => {
    renderAppearancePage({ url: '', opacity: 1 });
    expect(screen.getByText('settings.backgroundNone')).toBeInTheDocument();
    expect(screen.queryByRole('slider')).toBeNull();
    expect(screen.queryByText('settings.backgroundReset')).toBeNull();
    expect(screen.getByText('settings.backgroundChoose')).toBeInTheDocument();
    // 08-29 磨砂滑杆同样只在有壁纸时出现（queryByRole('slider') 全 null 已覆盖两滑杆）。
    expect(screen.queryByLabelText('settings.backgroundFrost')).toBeNull();
  });

  it('set state: thumbnail + 10–100 slider bound to the opacity', () => {
    renderAppearancePage({ url: 'orison-file:///C:/w/bg.png', opacity: 0.4 });
    const img = screen.getByAltText('') as HTMLImageElement;
    expect(img.className).toContain('wallpaper-preview');
    expect(img.getAttribute('src')).toBe('orison-file:///C:/w/bg.png');

    const slider = screen.getByLabelText('settings.backgroundOpacity') as HTMLInputElement;
    expect(slider.type).toBe('range');
    expect(slider.getAttribute('min')).toBe('10');
    expect(slider.getAttribute('max')).toBe('100');
    expect(slider.value).toBe('40');
    expect(screen.getByText('40%')).toBeInTheDocument();
  });

  it('moving opacity slider previews at 0ms, debounces persistence (~250ms), and flushes immediately on pointerUp/unmount', () => {
    vi.useFakeTimers();
    const setWallpaperOpacity = vi.fn();
    const previewWallpaperOpacity = vi.fn();
    const view = renderAppearancePage({
      url: 'orison-file:///C:/w/bg.png',
      opacity: 1,
      setOpacity: setWallpaperOpacity,
      previewOpacity: previewWallpaperOpacity,
    });
    const slider = screen.getByLabelText('settings.backgroundOpacity');
    fireEvent.change(slider, { target: { value: '60' } });
    fireEvent.change(slider, { target: { value: '40' } });
    fireEvent.change(slider, { target: { value: '25' } });
    // Live preview & display update at 0ms; persistence has not fired yet
    expect(previewWallpaperOpacity).toHaveBeenCalledTimes(3);
    expect(previewWallpaperOpacity).toHaveBeenLastCalledWith(0.25);
    expect(screen.getByText('25%')).toBeInTheDocument();
    expect(setWallpaperOpacity).not.toHaveBeenCalled();

    // Pointer release flushes once with final value
    fireEvent.pointerUp(slider);
    expect(setWallpaperOpacity).toHaveBeenCalledTimes(1);
    expect(setWallpaperOpacity).toHaveBeenCalledWith(0.25);

    // Debounce timer fires after 250ms when no pointerUp occurs
    setWallpaperOpacity.mockClear();
    fireEvent.change(slider, { target: { value: '55' } });
    vi.advanceTimersByTime(249);
    expect(setWallpaperOpacity).not.toHaveBeenCalled();
    vi.advanceTimersByTime(2);
    expect(setWallpaperOpacity).toHaveBeenCalledTimes(1);
    expect(setWallpaperOpacity).toHaveBeenCalledWith(0.55);

    // Unmount flushes any pending adjustment
    setWallpaperOpacity.mockClear();
    fireEvent.change(slider, { target: { value: '70' } });
    view.unmount();
    expect(setWallpaperOpacity).toHaveBeenCalledTimes(1);
    expect(setWallpaperOpacity).toHaveBeenCalledWith(0.7);
  });

  it('08-29 磨砂滑杆：0–50 整数档、0ms 实时预览、250ms 防抖与 keyUp/blur flush', () => {
    vi.useFakeTimers();
    const setWallpaperFrostBlur = vi.fn();
    const previewWallpaperFrostBlur = vi.fn();
    renderAppearancePage({
      url: 'orison-file:///C:/w/bg.png',
      opacity: 1,
      frostBlur: 20,
      setFrostBlur: setWallpaperFrostBlur,
      previewFrostBlur: previewWallpaperFrostBlur,
    });
    const slider = screen.getByLabelText('settings.backgroundFrost') as HTMLInputElement;
    expect(slider.type).toBe('range');
    expect(slider.getAttribute('min')).toBe('0');
    expect(slider.getAttribute('max')).toBe('50');
    expect(slider.getAttribute('step')).toBe('1');
    expect(slider.value).toBe('20');
    expect(screen.getByText('20px')).toBeInTheDocument();

    fireEvent.change(slider, { target: { value: '35' } });
    expect(previewWallpaperFrostBlur).toHaveBeenCalledWith(35);
    expect(screen.getByText('35px')).toBeInTheDocument();
    expect(setWallpaperFrostBlur).not.toHaveBeenCalled();

    fireEvent.keyUp(slider);
    expect(setWallpaperFrostBlur).toHaveBeenCalledTimes(1);
    expect(setWallpaperFrostBlur).toHaveBeenCalledWith(35);

    setWallpaperFrostBlur.mockClear();
    fireEvent.change(slider, { target: { value: '12' } });
    fireEvent.blur(slider);
    expect(setWallpaperFrostBlur).toHaveBeenCalledTimes(1);
    expect(setWallpaperFrostBlur).toHaveBeenCalledWith(12);
  });

  it('choosing an image stores the returned url; buttons disable while busy; errors show localized feedback', async () => {
    const setWallpaperUrl = vi.fn();
    let resolveImport!: (val: { url: string } | null) => void;
    (window as any).closureDesktop.settings.importWallpaper.mockImplementationOnce(
      () =>
        new Promise((res) => {
          resolveImport = res;
        }),
    );
    const view = renderAppearancePage({
      url: 'closure-file:///C:/w/old.png?v=1',
      opacity: 1,
      setUrl: setWallpaperUrl,
    });

    const chooseBtn = view.getByRole('button', { name: 'settings.backgroundChoose' });
    const resetBtn = view.getByRole('button', { name: 'settings.backgroundReset' });
    fireEvent.click(chooseBtn);
    expect(chooseBtn).toBeDisabled();
    expect(resetBtn).toBeDisabled();
    fireEvent.click(chooseBtn);
    expect((window as any).closureDesktop.settings.importWallpaper).toHaveBeenCalledTimes(1);

    resolveImport({ url: 'closure-file:///C:/userData/wallpaper/pic.webp?v=2' });
    await waitFor(() =>
      expect(setWallpaperUrl).toHaveBeenCalledWith(
        'closure-file:///C:/userData/wallpaper/pic.webp?v=2',
      ),
    );
    expect(chooseBtn).not.toBeDisabled();

    // Error code mapping (too large / invalid file / import failed)
    for (const [errMsg, expectedKey] of [
      ['WALLPAPER_FILE_TOO_LARGE: 40MB', 'settings.backgroundErrorTooLarge'],
      ['WALLPAPER_INVALID_FILE: symlink', 'settings.backgroundErrorInvalidFile'],
      ['WALLPAPER_IMPORT_FAILED: EACCES', 'settings.backgroundErrorImportFailed'],
    ] as const) {
      (window as any).closureDesktop.settings.importWallpaper.mockRejectedValueOnce(
        new Error(errMsg),
      );
      fireEvent.click(chooseBtn);
      await waitFor(() => expect(screen.getByText(expectedKey)).toBeInTheDocument());
      expect(chooseBtn).not.toBeDisabled();
    }

    // Reset clears via the bridge
    fireEvent.click(resetBtn);
    await waitFor(() =>
      expect((window as any).closureDesktop.settings.clearWallpaper).toHaveBeenCalled(),
    );
    expect(setWallpaperUrl).toHaveBeenCalledWith('');
  });

  it('preview onError displays localized warning and automatically recovers when wallpaperUrl updates with a fresh ?v=', () => {
    const props = {
      t: tFake,
      theme: 'system' as const,
      setTheme: vi.fn(),
      editorLineHeight: 1.75,
      setEditorLineHeight: vi.fn(),
      readingFontFamily: '',
      setReadingFontFamily: vi.fn(),
      readingFontWeight: 400,
      setReadingFontWeight: vi.fn(),
      readingFontScale: 1,
      setReadingFontScale: vi.fn(),
      resetReadingPreferences: vi.fn(),
      wallpaperUrl: 'closure-file:///C:/w/bg.png?v=1',
      setWallpaperUrl: vi.fn(),
      wallpaperOpacity: 0.7,
      setWallpaperOpacity: vi.fn(),
      wallpaperFrostBlur: 0,
      setWallpaperFrostBlur: vi.fn(),
      interfaceScale: 1,
      setInterfaceScale: vi.fn(),
    };
    const { rerender } = render(<AppearanceSettingsPage {...props} />);
    const img1 = screen.getByAltText('') as HTMLImageElement;
    fireEvent.error(img1);
    expect(screen.getByText('settings.backgroundLoadError')).toBeInTheDocument();
    expect(screen.queryByAltText('')).toBeNull();

    // Re-importing same file with new ?v=2 immediately restores preview without stale display:none
    rerender(<AppearanceSettingsPage {...props} wallpaperUrl="closure-file:///C:/w/bg.png?v=2" />);
    expect(screen.queryByText('settings.backgroundLoadError')).toBeNull();
    const img2 = screen.getByAltText('') as HTMLImageElement;
    expect(img2.getAttribute('src')).toBe('closure-file:///C:/w/bg.png?v=2');
    expect(img2.style.display).not.toBe('none');
  });
});

describe('壁纸与材质联动 / 设置搜索 / 跨页透出 CSS 护栏', () => {
  beforeEach(() => {
    resetWindowMaterialStateForTests();
    delete document.documentElement.dataset.wallpaper;
    delete document.documentElement.dataset.wallpaperFrost;
    delete document.documentElement.dataset.material;
    delete document.documentElement.dataset.transparency;
    vi.stubGlobal('matchMedia', () => ({
      matches: false,
      addEventListener() {},
      removeEventListener() {},
    }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    resetWindowMaterialStateForTests();
  });

  it('ClosureFluentProvider pauses native material when wallpaper is active (restoring acrylic blur) and VisualEffectsSection shows hint', async () => {
    (window as any).closureDesktop = {
      system: {
        platform: 'win32',
        getWindowMaterialState: vi.fn().mockResolvedValue({
          platform: 'win32',
          options: ['auto', 'mica', 'none'],
          effective: 'mica',
          systemReducedTransparency: false,
        }),
        onWindowMaterialChanged: vi.fn(() => () => {}),
      },
    };
    useAppStore.setState({
      theme: 'dark',
      themePalette: 'serene',
      transparencyEffects: true,
      animationEffects: true,
      wallpaperUrl: 'closure-file:///C:/w/bg.png?v=1',
      wallpaperLoadStatus: 'ok',
    } as any);

    render(
      <ClosureFluentProvider>
        <VisualEffectsSection t={tFake} />
      </ClosureFluentProvider>,
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(document.documentElement.dataset.material).toBe('none');
    expect(screen.getByText('settings.windowMaterialWallpaperHint')).toBeInTheDocument();

    // Broken wallpaper hides hint and allows material fallback
    act(() => {
      useAppStore.setState({ wallpaperLoadStatus: 'error' } as any);
    });
    expect(document.documentElement.dataset.material).toBe('mica');
    expect(screen.queryByText('settings.windowMaterialWallpaperHint')).toBeNull();
  });

  it('SettingsDialog search hits Appearance page for wallpaper, blur, frost, and opacity keywords in zh-CN & en-US', () => {
    document.documentElement.dataset.motion = 'reduced';
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      theme: 'light',
      locale: 'zh-CN',
      animationEffects: false,
    } as any);
    try {
      const { rerender } = render(
        <ClosureFluentProvider>
          <SettingsDialog open onClose={vi.fn()} />
        </ClosureFluentProvider>,
      );
      const searchBox = screen.getByRole('textbox', {
        name: translate('zh-CN', 'settings.searchPages'),
      });

      for (const kw of ['壁纸', '磨砂', '模糊', '不透明度']) {
        fireEvent.change(searchBox, { target: { value: kw } });
        expect(
          screen.getByRole('button', { name: translate('zh-CN', 'settings.appearance') }),
          `zh-CN query "${kw}" should hit Appearance`,
        ).toBeInTheDocument();
      }

      act(() => {
        useAppStore.setState({ resolvedLocale: 'en-US', locale: 'en-US' } as any);
      });
      rerender(
        <ClosureFluentProvider>
          <SettingsDialog open onClose={vi.fn()} />
        </ClosureFluentProvider>,
      );
      const enSearchBox = screen.getByRole('textbox', {
        name: translate('en-US', 'settings.searchPages'),
      });
      for (const kw of ['wallpaper', 'blur', 'frost', 'opacity']) {
        fireEvent.change(enSearchBox, { target: { value: kw } });
        expect(
          screen.getByRole('button', { name: translate('en-US', 'settings.appearance') }),
          `en-US query "${kw}" should hit Appearance`,
        ).toBeInTheDocument();
      }
    } finally {
      delete document.documentElement.dataset.motion;
    }
  });

  it('maps Electron IPC-wrapped wallpaper error codes reliably via mapWallpaperImportErrorKey', () => {
    expect(
      mapWallpaperImportErrorKey(
        new Error(
          "Error invoking remote method 'config:import-wallpaper': Error: WALLPAPER_FILE_TOO_LARGE: 32 MiB exceeds 30 MiB",
        ),
      ),
    ).toBe('settings.backgroundErrorTooLarge');
    expect(
      mapWallpaperImportErrorKey(
        new Error(
          "Error invoking remote method 'config:import-wallpaper': Error: WALLPAPER_INVALID_FILE: unsupported header",
        ),
      ),
    ).toBe('settings.backgroundErrorInvalidFile');
    expect(
      mapWallpaperImportErrorKey(
        new Error(
          "Error invoking remote method 'config:import-wallpaper': Error: WALLPAPER_IMPORT_FAILED: EACCES",
        ),
      ),
    ).toBe('settings.backgroundErrorImportFailed');
    expect(mapWallpaperImportErrorKey(new Error('unexpected failure'))).toBe(
      'settings.backgroundErrorImportFailed',
    );
  });

  it('locks opaque canvas backdrop, custom theme coexistence, transparency-off gate, frost blur guard, and cross-page translucency', () => {
    const globalCss = readUiCss('shared/styles/global.css');
    const materialsCss = readUiCss('shared/styles/materials.css');
    const agentPanelCss = readUiCss('features/agent-panel/agent-panel.css');
    const writingRulesCss = readUiCss('features/writing-rules/WritingRulesPage.css');
    const atlasCss = readUiCss('features/atlas/atlas.css');
    const charGraphCss = readUiCss('features/characterGraph/characterGraph.css');
    const deconCss = readUiCss('features/decon/decon.css');
    const visualStudioCss = readUiCss('features/editor/visualAssets/studio/visualStudio.css');
    const overviewCss = readUiCss('features/overview/overviewSetup.css');

    // Custom theme + wallpaper canvas backdrop & transparency-off gate
    expect(globalCss).toContain('--wallpaper-canvas-base: var(--custom-bg-base);');
    expect(globalCss).toContain(
      'html[data-wallpaper="on"][data-wallpaper="on"]:not([data-transparency="off"])',
    );
    expect(globalCss).toContain('background-color: var(--wallpaper-canvas-base);');
    expect(globalCss).toContain('html[data-wallpaper="on"]:not([data-transparency="off"]) body');

    // Frost blur avoids stacking redundant backdrop-filter on permanently mounted composer capsule
    expect(materialsCss).toContain(
      'html[data-wallpaper="on"][data-wallpaper-frost="on"] .agent-input-area.closure-glass.closure-glass',
    );
    expect(materialsCss).toContain('html[data-wallpaper="on"]:not([data-transparency="off"])');
    expect(agentPanelCss).toMatch(
      /html\[data-wallpaper="on"\]:not\(\[data-transparency="off"\]\)\s+\.agent-input-area\.closure-glass\.closure-composer-capsule\.closure-composer-capsule/,
    );

    // Cross-page fixes while preserving §13.1/§14.2/§15.2b opaque contracts
    expect(writingRulesCss).toMatch(/\.writing-rules-page\s*\{[^}]*background:\s*transparent/);
    expect(atlasCss).toMatch(/\.atlas-workspace-shell\s*\{[^}]*background:\s*transparent/);
    expect(atlasCss).toMatch(/\.atlas-editor\s*\{[^}]*background:\s*transparent/);
    expect(atlasCss).toContain(
      'html[data-wallpaper="on"]:not([data-transparency="off"]) .atlas-canvas-host',
    );
    expect(charGraphCss).toMatch(
      /\.closure-character-graph__canvas\s*\{[^}]*background:\s*var\(--surface-container-low\)/,
    );
    expect(deconCss).toMatch(/\.decon-page\.decon-page\s*\{[^}]*background:\s*transparent/);
    expect(visualStudioCss).toMatch(/\.vs-host\s*\{[^}]*background:\s*transparent/);
    expect(visualStudioCss).toMatch(
      /\.vs-compose-sticky-bar\s*\{[^}]*background:\s*var\(--colorNeutralBackground1\)/,
    );
    expect(overviewCss).toMatch(
      /\.overview-scale-card\s*\{[^}]*background:\s*var\(--surface-container-low,\s*var\(--colorNeutralBackground2\)\)/,
    );
    expect(overviewCss).toMatch(
      /\.decon-ruler-dialog__empty\s*\{[^}]*background:\s*var\(--colorNeutralBackground2/,
    );
  });
});
