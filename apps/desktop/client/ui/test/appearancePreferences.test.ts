/**
 * 09-29 UI 美化 W1-A：settingsSlice 外观五键（窗口材质 / 主题预设 / 透明效果 / 动画效果 /
 * 出字特效）+ shared/api/windowMaterial 桥封装（design §2.3，mirror wallpaperSettings 谱）。
 *
 * - setter 即存快照（payload 携带新值）；他处偏好 setter 的基座快照携带五键（整文件覆盖写
 *   不抹掉材质/预设）；非法值归一；
 * - loadUserPreferences 水合（缺键回默认、手改垃圾值防御性归一）；
 * - api：无桥 → 安全默认（effective none）/ no-op 退订；有桥 → 透传。
 *
 * （本包测试纪律：cd 到包内跑 vitest，勿在仓库根直跑——jsdom env 会丢。）
 */
import { create } from 'zustand';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { WindowMaterialState } from '@closure/shared-contracts';
import { createSettingsSlice, type SettingsSlice } from '../src/shared/store/settingsSlice';
import { getWindowMaterialState, subscribeWindowMaterial } from '../src/shared/api/windowMaterial';

describe('settingsSlice 外观五键（09-29 UI 美化）', () => {
  // 最小组合 store（本包测试纪律）：只装被测 slice。
  const useTestStore = create<SettingsSlice>()((...args) => ({
    ...createSettingsSlice(...args),
  }));

  const saveSpy = () =>
    (window as any).closureDesktop.settings.saveUserPreferences as ReturnType<typeof vi.fn>;

  beforeEach(() => {
    (window as any).closureDesktop = {
      settings: {
        saveUserPreferences: vi.fn().mockResolvedValue(undefined),
        loadUserPreferences: vi.fn(),
        listImportedFonts: vi.fn().mockResolvedValue([]),
      },
    };
    useTestStore.setState({
      windowMaterial: 'auto',
      themePalette: 'serene',
      transparencyEffects: true,
      animationEffects: true,
      streamTextEffect: 'glow',
    });
  });

  it('默认值：auto / sakura / 透明开 / 动画开 / glow（保留显式旧选择）', () => {
    const fresh = create<SettingsSlice>()((...args) => ({ ...createSettingsSlice(...args) }));
    const s = fresh.getState();
    expect(s.windowMaterial).toBe('auto');
    expect(s.themePalette).toBe('sakura');
    expect(s.transparencyEffects).toBe(true);
    expect(s.animationEffects).toBe(true);
    expect(s.streamTextEffect).toBe('glow');
  });

  it('setter 即存快照，payload 携带新值', () => {
    const s = useTestStore.getState();
    s.setWindowMaterial('acrylic');
    expect(saveSpy()).toHaveBeenLastCalledWith(
      expect.objectContaining({ windowMaterial: 'acrylic' }),
    );
    s.setThemePalette('sakura');
    expect(saveSpy()).toHaveBeenLastCalledWith(expect.objectContaining({ themePalette: 'sakura' }));
    s.setTransparencyEffects(false);
    expect(saveSpy()).toHaveBeenLastCalledWith(
      expect.objectContaining({ transparencyEffects: false }),
    );
    s.setAnimationEffects(false);
    expect(saveSpy()).toHaveBeenLastCalledWith(
      expect.objectContaining({ animationEffects: false }),
    );
    s.setStreamTextEffect('ink');
    expect(saveSpy()).toHaveBeenLastCalledWith(
      expect.objectContaining({ streamTextEffect: 'ink' }),
    );

    const after = useTestStore.getState();
    expect(after.windowMaterial).toBe('acrylic');
    expect(after.themePalette).toBe('sakura');
    expect(after.transparencyEffects).toBe(false);
    expect(after.animationEffects).toBe(false);
    expect(after.streamTextEffect).toBe('ink');
  });

  it('他处偏好 setter 的基座快照携带外观五键（不丢字段）', () => {
    const s = useTestStore.getState();
    s.setWindowMaterial('mica-alt');
    s.setThemePalette('skyline');
    s.setTransparencyEffects(false);
    s.setAnimationEffects(false);
    s.setStreamTextEffect('stardust');
    saveSpy().mockClear();
    useTestStore.getState().setShowWordCount(false);
    expect(saveSpy()).toHaveBeenCalledWith(
      expect.objectContaining({
        windowMaterial: 'mica-alt',
        themePalette: 'skyline',
        transparencyEffects: false,
        animationEffects: false,
        streamTextEffect: 'stardust',
      }),
    );
  });

  it('非法值归一为默认（防御性——类型面之外的调用）', () => {
    const s = useTestStore.getState();
    s.setWindowMaterial('liquid' as never);
    s.setThemePalette('neon' as never);
    s.setTransparencyEffects('no' as never);
    s.setAnimationEffects(undefined as never);
    s.setStreamTextEffect('rainbow' as never);
    const after = useTestStore.getState();
    expect(after.windowMaterial).toBe('auto');
    expect(after.themePalette).toBe('sakura');
    expect(after.transparencyEffects).toBe(true);
    expect(after.animationEffects).toBe(true);
    expect(after.streamTextEffect).toBe('glow');
  });

  it('loadUserPreferences 水合（合法值读回；缺键回默认；垃圾值防御性归一）', async () => {
    const load = (window as any).closureDesktop.settings.loadUserPreferences as ReturnType<
      typeof vi.fn
    >;
    load.mockResolvedValue({
      theme: 'system',
      locale: 'system',
      windowMaterial: 'vibrancy-sidebar',
      themePalette: 'sakura',
      transparencyEffects: false,
      animationEffects: false,
      streamTextEffect: 'none',
    });
    await useTestStore.getState().loadUserPreferences();
    let s = useTestStore.getState();
    expect(s.windowMaterial).toBe('vibrancy-sidebar');
    expect(s.themePalette).toBe('sakura');
    expect(s.transparencyEffects).toBe(false);
    expect(s.animationEffects).toBe(false);
    expect(s.streamTextEffect).toBe('none');

    // 存量偏好文件（无五键）→ 默认。
    load.mockResolvedValue({ theme: 'system', locale: 'system' });
    await useTestStore.getState().loadUserPreferences();
    s = useTestStore.getState();
    expect(s.windowMaterial).toBe('auto');
    expect(s.themePalette).toBe('sakura');
    expect(s.transparencyEffects).toBe(true);
    expect(s.animationEffects).toBe(true);
    expect(s.streamTextEffect).toBe('glow');

    // 手改垃圾值 → 归一为默认。
    load.mockResolvedValue({
      theme: 'system',
      locale: 'system',
      windowMaterial: 7,
      themePalette: null,
      transparencyEffects: 'off',
      animationEffects: 0,
      streamTextEffect: 'sparkle',
    });
    await useTestStore.getState().loadUserPreferences();
    s = useTestStore.getState();
    expect(s.windowMaterial).toBe('auto');
    expect(s.themePalette).toBe('sakura');
    expect(s.transparencyEffects).toBe(true);
    expect(s.animationEffects).toBe(true);
    expect(s.streamTextEffect).toBe('glow');
  });

  // Oil UI: a new default must never overwrite an existing explicit palette.
  it.each(['serene', 'skyline'] as const)('显式 %s 读回、保存其它设置后仍保持', async (palette) => {
    const load = (window as any).closureDesktop.settings.loadUserPreferences as ReturnType<
      typeof vi.fn
    >;
    load.mockResolvedValue({ theme: 'system', locale: 'system', themePalette: palette });
    await useTestStore.getState().loadUserPreferences();
    expect(useTestStore.getState().themePalette).toBe(palette);
    expect(saveSpy()).not.toHaveBeenCalled();
    useTestStore.getState().setShowWordCount(false);
    const saved = saveSpy().mock.calls.at(-1)?.[0];
    expect(saved).toMatchObject({ themePalette: palette });
    load.mockResolvedValue(saved);
    await useTestStore.getState().loadUserPreferences();
    expect(useTestStore.getState().themePalette).toBe(palette);
  });

  it('showPortraits（R12）：默认开；setter 存快照；他处保存携带；非法值与缺键回默认', async () => {
    const fresh = create<SettingsSlice>()((...args) => ({ ...createSettingsSlice(...args) }));
    expect(fresh.getState().showPortraits).toBe(true);

    useTestStore.setState({ showPortraits: true });
    useTestStore.getState().setShowPortraits(false);
    expect(saveSpy()).toHaveBeenLastCalledWith(expect.objectContaining({ showPortraits: false }));
    useTestStore.getState().setShowWordCount(true);
    expect(saveSpy()).toHaveBeenLastCalledWith(expect.objectContaining({ showPortraits: false }));
    useTestStore.getState().setShowPortraits('no' as never);
    expect(useTestStore.getState().showPortraits).toBe(true);

    const load = (window as any).closureDesktop.settings.loadUserPreferences as ReturnType<
      typeof vi.fn
    >;
    load.mockResolvedValue({ theme: 'system', locale: 'system', showPortraits: false });
    await useTestStore.getState().loadUserPreferences();
    expect(useTestStore.getState().showPortraits).toBe(false);
    load.mockResolvedValue({ theme: 'system', locale: 'system', showPortraits: 'off' });
    await useTestStore.getState().loadUserPreferences();
    expect(useTestStore.getState().showPortraits).toBe(true);
  });
});

describe('shared/api/windowMaterial 桥封装', () => {
  const state: WindowMaterialState = {
    platform: 'win32',
    options: ['auto', 'mica', 'mica-alt', 'acrylic', 'simulated', 'none'],
    effective: 'mica',
    systemReducedTransparency: false,
  };

  it('无桥 → 安全默认（不透明）与 no-op 退订', async () => {
    (window as any).closureDesktop = {};
    expect(await getWindowMaterialState()).toEqual({
      platform: 'unknown',
      options: ['auto', 'none'],
      effective: 'none',
      systemReducedTransparency: false,
    });
    const unsubscribe = subscribeWindowMaterial(vi.fn());
    expect(typeof unsubscribe).toBe('function');
    expect(() => unsubscribe()).not.toThrow();
  });

  it('桥调用失败 → 安全默认', async () => {
    (window as any).closureDesktop = {
      system: { getWindowMaterialState: vi.fn().mockRejectedValue(new Error('x')) },
    };
    expect(await getWindowMaterialState()).toMatchObject({ effective: 'none' });
  });

  it('有桥 → 透传状态；订阅挂桥并返回桥的退订函数', async () => {
    const off = vi.fn();
    let captured: ((s: WindowMaterialState) => void) | undefined;
    (window as any).closureDesktop = {
      system: {
        getWindowMaterialState: vi.fn().mockResolvedValue(state),
        onWindowMaterialChanged: vi.fn((cb: (s: WindowMaterialState) => void) => {
          captured = cb;
          return off;
        }),
      },
    };
    expect(await getWindowMaterialState()).toEqual(state);
    const cb = vi.fn();
    const unsubscribe = subscribeWindowMaterial(cb);
    captured?.({ ...state, effective: 'acrylic' });
    expect(cb).toHaveBeenCalledWith({ ...state, effective: 'acrylic' });
    unsubscribe();
    expect(off).toHaveBeenCalledTimes(1);
  });
});
