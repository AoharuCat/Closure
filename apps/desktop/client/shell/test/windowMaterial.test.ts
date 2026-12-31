/**
 * 09-29 UI 美化 W1-A：窗口材质解析纯函数全矩阵（design §2.0 / §2.2，PRD AC11）。
 *
 * 平台（Win11 ≥22621 / Win11 旧构建 / Win10 / macOS / Linux）× 全部偏好值 × 系统降低
 * 透明度 × 透明效果开关 × dev 强制覆盖。回归关注：任何组合都不得解析到当前平台不存在的
 * 原生材质（= 透明黑底，R1.2）；不支持的偏好降级为 auto 的结果；透明门控先于一切偏好。
 */
import { describe, expect, it, vi } from 'vitest';
import {
  CUSTOM_THEME_DARK_LUMINANCE_THRESHOLD,
  WINDOW_MATERIAL_PREFERENCES,
  resolveCustomThemeEffectiveMode,
  type WindowMaterialPreference,
} from '@closure/shared-contracts';

vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => process.cwd() },
  BrowserWindow: { fromWebContents: () => null },
  nativeTheme: { prefersReducedTransparency: false, themeSource: 'system', on: vi.fn() },
}));

import { resolveNativeThemeSource } from '../main/windowMaterialRuntime';
import {
  DARK_OPAQUE_WINDOW_BACKGROUND,
  LIGHT_OPAQUE_WINDOW_BACKGROUND,
  OPAQUE_WINDOW_BACKGROUND,
  OPAQUE_WINDOW_BACKGROUND_DARK,
  OPAQUE_WINDOW_BACKGROUND_LIGHT,
  TRANSPARENT_WINDOW_BACKGROUND,
  browserWindowMaterialOptions,
  buildWindowMaterialState,
  effectiveMaterialOf,
  materialOptions,
  materialResolutionKey,
  parseForcedMaterial,
  parseWindowsBuild,
  resolveOpaqueWindowBackground,
  resolveWindowMaterial,
  type MaterialEnv,
  type WindowMaterialResolution,
} from '@closure/shell-core/windowMaterial';

type Platform = { name: string; platform: string; osBuild: number | null };

const WIN11 = { name: 'Win11 26200', platform: 'win32', osBuild: 26200 };
const WIN11_MIN = { name: 'Win11 22621', platform: 'win32', osBuild: 22621 };
const WIN11_OLD = { name: 'Win11 22000', platform: 'win32', osBuild: 22000 };
const WIN10 = { name: 'Win10 19045', platform: 'win32', osBuild: 19045 };
const WIN_UNKNOWN = { name: 'Win unknown build', platform: 'win32', osBuild: null };
const MAC = { name: 'macOS', platform: 'darwin', osBuild: null };
const LINUX = { name: 'Linux', platform: 'linux', osBuild: null };
const PLATFORMS: Platform[] = [WIN11, WIN11_MIN, WIN11_OLD, WIN10, WIN_UNKNOWN, MAC, LINUX];

function env(p: Platform, over: Partial<MaterialEnv> = {}): MaterialEnv {
  return {
    platform: p.platform,
    osBuild: p.osBuild,
    reducedTransparency: false,
    transparencyEffects: true,
    ...over,
  };
}

/** 期望表：每平台每偏好 → 解析结果（透明开、系统不减透明、无强制）。 */
const EXPECTED: Record<
  string,
  Record<WindowMaterialPreference, WindowMaterialResolution>
> = (() => {
  const winNative: Record<WindowMaterialPreference, WindowMaterialResolution> = {
    auto: { kind: 'native-win', value: 'mica' },
    mica: { kind: 'native-win', value: 'mica' },
    'mica-alt': { kind: 'native-win', value: 'tabbed' },
    acrylic: { kind: 'native-win', value: 'acrylic' },
    // mac 专属值在 Windows 不支持 → auto 结果（Mica）。
    'vibrancy-window': { kind: 'native-win', value: 'mica' },
    'vibrancy-sidebar': { kind: 'native-win', value: 'mica' },
    'vibrancy-hud': { kind: 'native-win', value: 'mica' },
    simulated: { kind: 'simulated' },
    none: { kind: 'none' },
  };
  const simulatedOnly: Record<WindowMaterialPreference, WindowMaterialResolution> = {
    auto: { kind: 'simulated' },
    mica: { kind: 'simulated' },
    'mica-alt': { kind: 'simulated' },
    acrylic: { kind: 'simulated' },
    'vibrancy-window': { kind: 'simulated' },
    'vibrancy-sidebar': { kind: 'simulated' },
    'vibrancy-hud': { kind: 'simulated' },
    simulated: { kind: 'simulated' },
    none: { kind: 'none' },
  };
  const mac: Record<WindowMaterialPreference, WindowMaterialResolution> = {
    auto: { kind: 'native-mac', vibrancy: 'under-window' },
    // Windows 专属值在 macOS 不支持 → auto 结果（窗口毛玻璃）。
    mica: { kind: 'native-mac', vibrancy: 'under-window' },
    'mica-alt': { kind: 'native-mac', vibrancy: 'under-window' },
    acrylic: { kind: 'native-mac', vibrancy: 'under-window' },
    'vibrancy-window': { kind: 'native-mac', vibrancy: 'under-window' },
    'vibrancy-sidebar': { kind: 'native-mac', vibrancy: 'sidebar' },
    'vibrancy-hud': { kind: 'native-mac', vibrancy: 'hud' },
    simulated: { kind: 'simulated' },
    none: { kind: 'none' },
  };
  return {
    [WIN11.name]: winNative,
    [WIN11_MIN.name]: winNative,
    [WIN11_OLD.name]: simulatedOnly,
    [WIN10.name]: simulatedOnly,
    [WIN_UNKNOWN.name]: simulatedOnly,
    [MAC.name]: mac,
    [LINUX.name]: simulatedOnly,
  };
})();

describe('parseWindowsBuild / parseForcedMaterial', () => {
  it('取 os.release() 第三段为构建号；格式不符 → null', () => {
    expect(parseWindowsBuild('10.0.26200')).toBe(26200);
    expect(parseWindowsBuild('10.0.22621')).toBe(22621);
    expect(parseWindowsBuild('10.0.19045')).toBe(19045);
    expect(parseWindowsBuild('10.0')).toBeNull();
    expect(parseWindowsBuild('10.0.x')).toBeNull();
    expect(parseWindowsBuild('')).toBeNull();
    expect(parseWindowsBuild(undefined)).toBeNull();
    expect(parseWindowsBuild(null)).toBeNull();
  });

  it('ORISON_FORCE_MATERIAL 只采纳合法偏好字面量', () => {
    expect(parseForcedMaterial('simulated')).toBe('simulated');
    expect(parseForcedMaterial(' none ')).toBe('none');
    expect(parseForcedMaterial('acrylic')).toBe('acrylic');
    expect(parseForcedMaterial('vibrancy-hud')).toBe('vibrancy-hud');
    expect(parseForcedMaterial('glass')).toBeUndefined();
    expect(parseForcedMaterial('')).toBeUndefined();
    expect(parseForcedMaterial(undefined)).toBeUndefined();
  });
});

describe('materialOptions（设置页只显示当前平台可用项）', () => {
  it.each([
    [WIN11, ['auto', 'mica', 'mica-alt', 'acrylic', 'simulated', 'none']],
    [WIN11_MIN, ['auto', 'mica', 'mica-alt', 'acrylic', 'simulated', 'none']],
    [WIN11_OLD, ['auto', 'simulated', 'none']],
    [WIN10, ['auto', 'simulated', 'none']],
    [WIN_UNKNOWN, ['auto', 'simulated', 'none']],
    [MAC, ['auto', 'vibrancy-window', 'vibrancy-sidebar', 'vibrancy-hud', 'simulated', 'none']],
    [LINUX, ['auto', 'simulated', 'none']],
  ])('%o', (p, expected) => {
    expect(materialOptions(p)).toEqual(expected);
  });
});

describe('resolveWindowMaterial 全矩阵', () => {
  for (const p of PLATFORMS) {
    describe(p.name, () => {
      for (const pref of WINDOW_MATERIAL_PREFERENCES) {
        it(`pref=${pref}：透明开 → 期望表；透明关 / 系统降低透明度 → none`, () => {
          expect(resolveWindowMaterial(pref, env(p))).toEqual(EXPECTED[p.name][pref]);
          expect(resolveWindowMaterial(pref, env(p, { transparencyEffects: false }))).toEqual({
            kind: 'none',
          });
          expect(resolveWindowMaterial(pref, env(p, { reducedTransparency: true }))).toEqual({
            kind: 'none',
          });
          expect(
            resolveWindowMaterial(
              pref,
              env(p, { reducedTransparency: true, transparencyEffects: false }),
            ),
          ).toEqual({ kind: 'none' });
        });

        it(`forced=${pref}：覆盖任意用户偏好（结果同该值作偏好时），透明门控仍优先`, () => {
          for (const userPref of WINDOW_MATERIAL_PREFERENCES) {
            expect(resolveWindowMaterial(userPref, env(p, { forced: pref }))).toEqual(
              EXPECTED[p.name][pref],
            );
            expect(
              resolveWindowMaterial(userPref, env(p, { forced: pref, transparencyEffects: false })),
            ).toEqual({ kind: 'none' });
            expect(
              resolveWindowMaterial(userPref, env(p, { forced: pref, reducedTransparency: true })),
            ).toEqual({ kind: 'none' });
          }
        });
      }

      it('非法 / 缺失偏好 → auto 结果', () => {
        for (const bad of [undefined, null, '', 'glass', 42, true, {}]) {
          expect(resolveWindowMaterial(bad, env(p))).toEqual(EXPECTED[p.name].auto);
        }
      });

      it('有壁纸（hasWallpaper: true）时暂停全部透明/模拟材质，统一解析为 none', () => {
        for (const pref of WINDOW_MATERIAL_PREFERENCES) {
          expect(resolveWindowMaterial(pref, env(p, { hasWallpaper: true }))).toEqual({
            kind: 'none',
          });
          expect(resolveWindowMaterial(pref, env(p, { hasWallpaper: true, forced: pref }))).toEqual(
            { kind: 'none' },
          );
        }
        expect(buildWindowMaterialState('auto', env(p, { hasWallpaper: true })).effective).toBe(
          'none',
        );
      });

      it('任何组合都不会解析出当前平台不存在的原生材质（杜绝透明黑底）', () => {
        const nativeWinAllowed = p.platform === 'win32' && (p.osBuild ?? 0) >= 22621;
        const nativeMacAllowed = p.platform === 'darwin';
        for (const pref of [...WINDOW_MATERIAL_PREFERENCES, 'junk', undefined]) {
          for (const forced of [undefined, ...WINDOW_MATERIAL_PREFERENCES]) {
            for (const reducedTransparency of [false, true]) {
              for (const transparencyEffects of [false, true]) {
                const r = resolveWindowMaterial(
                  pref,
                  env(p, {
                    reducedTransparency,
                    transparencyEffects,
                    ...(forced ? { forced } : {}),
                  }),
                );
                if (r.kind === 'native-win') expect(nativeWinAllowed).toBe(true);
                if (r.kind === 'native-mac') expect(nativeMacAllowed).toBe(true);
              }
            }
          }
        }
      });
    });
  }
});

describe('effectiveMaterialOf / browserWindowMaterialOptions / resolution key', () => {
  it('解析结果 → renderer 可见生效值', () => {
    expect(effectiveMaterialOf({ kind: 'native-win', value: 'mica' })).toBe('mica');
    expect(effectiveMaterialOf({ kind: 'native-win', value: 'tabbed' })).toBe('mica-alt');
    expect(effectiveMaterialOf({ kind: 'native-win', value: 'acrylic' })).toBe('acrylic');
    expect(effectiveMaterialOf({ kind: 'native-mac', vibrancy: 'under-window' })).toBe('vibrancy');
    expect(effectiveMaterialOf({ kind: 'native-mac', vibrancy: 'hud' })).toBe('vibrancy');
    expect(effectiveMaterialOf({ kind: 'simulated' })).toBe('simulated');
    expect(effectiveMaterialOf({ kind: 'none' })).toBe('none');
  });

  it('原生材质 → 构造选项带透明底色；模拟 / 无 → 显式带主题感知不透明底色（亮 #faf9f7 / 暗 #1a1c1b）', () => {
    expect(browserWindowMaterialOptions({ kind: 'native-win', value: 'tabbed' })).toEqual({
      backgroundMaterial: 'tabbed',
      backgroundColor: TRANSPARENT_WINDOW_BACKGROUND,
    });
    expect(browserWindowMaterialOptions({ kind: 'native-mac', vibrancy: 'sidebar' })).toEqual({
      vibrancy: 'sidebar',
      visualEffectState: 'followWindow',
      backgroundColor: TRANSPARENT_WINDOW_BACKGROUND,
    });
    expect(browserWindowMaterialOptions({ kind: 'simulated' })).toEqual({
      backgroundColor: OPAQUE_WINDOW_BACKGROUND_LIGHT,
    });
    expect(browserWindowMaterialOptions({ kind: 'none' })).toEqual({
      backgroundColor: OPAQUE_WINDOW_BACKGROUND_LIGHT,
    });
    expect(browserWindowMaterialOptions({ kind: 'none' }, OPAQUE_WINDOW_BACKGROUND_DARK)).toEqual({
      backgroundColor: OPAQUE_WINDOW_BACKGROUND_DARK,
    });
    expect(TRANSPARENT_WINDOW_BACKGROUND).toBe('#00000000');
    expect(OPAQUE_WINDOW_BACKGROUND_LIGHT).toBe('#faf9f7');
    expect(OPAQUE_WINDOW_BACKGROUND_LIGHT).toBe(LIGHT_OPAQUE_WINDOW_BACKGROUND);
    expect(OPAQUE_WINDOW_BACKGROUND_DARK).toBe(DARK_OPAQUE_WINDOW_BACKGROUND);
    expect(OPAQUE_WINDOW_BACKGROUND).toBe('#faf9f7');
    expect(resolveOpaqueWindowBackground('light')).toBe('#faf9f7');
    expect(resolveOpaqueWindowBackground('dark')).toBe('#1a1c1b');
  });

  it('resolution key 区分每种结果', () => {
    const keys = [
      materialResolutionKey({ kind: 'native-win', value: 'mica' }),
      materialResolutionKey({ kind: 'native-win', value: 'tabbed' }),
      materialResolutionKey({ kind: 'native-win', value: 'acrylic' }),
      materialResolutionKey({ kind: 'native-mac', vibrancy: 'under-window' }),
      materialResolutionKey({ kind: 'native-mac', vibrancy: 'sidebar' }),
      materialResolutionKey({ kind: 'native-mac', vibrancy: 'hud' }),
      materialResolutionKey({ kind: 'simulated' }),
      materialResolutionKey({ kind: 'none' }),
    ];
    expect(new Set(keys).size).toBe(keys.length);
  });
});

describe('buildWindowMaterialState（window:get-material-state 载荷）', () => {
  it('Win11 默认：Mica 生效，选项含三原生材质', () => {
    expect(buildWindowMaterialState('auto', env(WIN11))).toEqual({
      platform: 'win32',
      options: ['auto', 'mica', 'mica-alt', 'acrylic', 'simulated', 'none'],
      effective: 'mica',
      systemReducedTransparency: false,
    });
  });

  it('系统降低透明度：effective none + 旗标回传（设置页据此显示「已由系统关闭」）', () => {
    expect(buildWindowMaterialState('acrylic', env(MAC, { reducedTransparency: true }))).toEqual({
      platform: 'darwin',
      options: ['auto', 'vibrancy-window', 'vibrancy-sidebar', 'vibrancy-hud', 'simulated', 'none'],
      effective: 'none',
      systemReducedTransparency: true,
    });
  });

  it('Linux：auto → 模拟材质', () => {
    expect(buildWindowMaterialState(undefined, env(LINUX))).toEqual({
      platform: 'linux',
      options: ['auto', 'simulated', 'none'],
      effective: 'simulated',
      systemReducedTransparency: false,
    });
  });
});

describe('resolveNativeThemeSource（自定义三色主题统一 0.25 亮度阈值）', () => {
  it('主进程与 shared-contracts 复用同一 0.25 阈值，消除中灰 0.25–0.5 区间极性撕裂', () => {
    expect(CUSTOM_THEME_DARK_LUMINANCE_THRESHOLD).toBe(0.25);
    // Mid-tone #999999 has WCAG luminance ~0.3185 (>= 0.25 -> light, previously < 0.5 dark in shell)
    expect(resolveCustomThemeEffectiveMode('#999999')).toBe('light');
    expect(
      resolveNativeThemeSource('dark', {
        enabled: true,
        accent: '#586657',
        surface: '#999999',
        ink: '#111312',
      }),
    ).toBe('light');
    // #808080 has WCAG luminance ~0.2159 (< 0.25 -> dark)
    expect(resolveCustomThemeEffectiveMode('#808080')).toBe('dark');
    expect(
      resolveNativeThemeSource('light', {
        enabled: true,
        accent: '#7aa2f7',
        surface: '#808080',
        ink: '#f5f6f5',
      }),
    ).toBe('dark');
    // Built-in starters: Midnight -> dark, Parchment & Matcha -> light
    expect(
      resolveNativeThemeSource('light', {
        enabled: true,
        accent: '#7aa2f7',
        surface: '#161822',
        ink: '#e2e6f3',
      }),
    ).toBe('dark');
    expect(
      resolveNativeThemeSource('dark', {
        enabled: true,
        accent: '#6b5b3e',
        surface: '#f8f4ec',
        ink: '#231f1a',
      }),
    ).toBe('light');
    expect(
      resolveNativeThemeSource('dark', {
        enabled: true,
        accent: '#4e7a5b',
        surface: '#f3f7f2',
        ink: '#1c261f',
      }),
    ).toBe('light');
    // Disabled custom theme falls back to preset preference
    expect(
      resolveNativeThemeSource('dark', {
        enabled: false,
        accent: '#6b5b3e',
        surface: '#f8f4ec',
        ink: '#231f1a',
      }),
    ).toBe('dark');
  });

  it('computes theme-aware opaque background color (light/dark/custom surface) to avoid Linux dark white-flash', () => {
    expect(LIGHT_OPAQUE_WINDOW_BACKGROUND).toBe('#faf9f7');
    expect(DARK_OPAQUE_WINDOW_BACKGROUND).toBe('#1a1c1b');
    expect(resolveOpaqueWindowBackground({ theme: 'light' })).toBe('#faf9f7');
    expect(resolveOpaqueWindowBackground({ theme: 'dark' })).toBe('#1a1c1b');
    expect(
      resolveOpaqueWindowBackground({ theme: 'system', systemShouldUseDarkColors: true }),
    ).toBe('#1a1c1b');
    expect(
      resolveOpaqueWindowBackground({ theme: 'system', systemShouldUseDarkColors: false }),
    ).toBe('#faf9f7');
    expect(
      resolveOpaqueWindowBackground({
        theme: 'light',
        customTheme: { enabled: true, accent: '#7aa2f7', surface: '#161822', ink: '#e2e6f3' },
      }),
    ).toBe('#161822');
    expect(
      resolveOpaqueWindowBackground({
        theme: 'light',
        customTheme: { enabled: true, accent: '#7aa2f7', surface: '#123', ink: '#e2e6f3' },
      }),
    ).toBe('#112233');
    expect(browserWindowMaterialOptions({ kind: 'simulated' }, '#1a1c1b')).toEqual({
      backgroundColor: '#1a1c1b',
    });
    expect(browserWindowMaterialOptions({ kind: 'none' }, '#faf9f7')).toEqual({
      backgroundColor: '#faf9f7',
    });
  });
});
