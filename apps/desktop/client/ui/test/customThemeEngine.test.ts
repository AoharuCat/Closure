import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { webLightTheme } from '@fluentui/react-components';
import {
  _resetCustomThemeCacheForTest,
  applyCustomThemeToDocument,
  buildCustomFluentTheme,
  DEFAULT_CUSTOM_THEME_SEED,
  deriveCustomThemeTokens,
  ensureMinContrast,
  flushCustomThemePersistenceForTest,
  getCustomThemeSeed,
  hydrateCustomThemeFromPreferences,
  persistCustomThemePreference,
  resetCustomThemeSeed,
  setCustomThemeSeed,
  wcagContrastRatio,
} from '../src/shared/themes/customThemeEngine';
import { STORAGE_KEYS, writeTypedJsonStorage } from '../src/shared/store/storage';

beforeEach(() => {
  globalThis.localStorage?.clear?.();
  vi.unstubAllGlobals();
  _resetCustomThemeCacheForTest();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('W4A 3-base-color color-mix(in oklch) custom theme engine', () => {
  it('derives complete semantic tokens with color-mix(in oklch) and preserves semantic status keys', () => {
    const derived = deriveCustomThemeTokens({
      enabled: true,
      accent: '#3b6ea5',
      surface: '#f8f6f2',
      ink: '#1f2224',
    });

    expect(derived.mode).toBe('light');
    expect(derived.inkContrast).toBeGreaterThanOrEqual(4.5);
    expect(derived.accentContrast).toBeGreaterThanOrEqual(4.5);
    expect(derived.cssVars['--acrylic-tint']).toBe('rgba(248, 246, 242, 0.8)');
    expect(derived.cssVars['--custom-surface-low-base']).toContain('color-mix(in oklch,');
    expect(derived.cssVars['--custom-chrome-base']).toContain('color-mix(in oklch,');
    expect(derived.cssVars['--hover-overlay']).toContain('color-mix(in oklch,');
    expect(derived.cssVars['--active-indicator']).toContain('color-mix(in oklch,');
    expect(derived.cssVars['--border-default']).toContain('color-mix(in oklch,');
    expect(derived.cssVars['--border-subtle']).toContain('color-mix(in oklch,');

    // Opaque surface/chrome/panel tokens must NOT be written inline on <html> so
    // html[data-wallpaper="on"] cleanly derives translucent custom-theme tiers.
    for (const forbiddenInlineSurface of [
      '--background',
      '--surface',
      '--layer-fill',
      '--chrome-fill',
      '--sidebar-bg',
      '--project-tree-bg',
      '--agent-panel-bg',
      '--bottom-panel-bg',
      '--card-bg',
    ]) {
      expect(
        derived.cssVars[forbiddenInlineSurface],
        `${forbiddenInlineSurface} must not be inline`,
      ).toBeUndefined();
    }

    // Semantic status colors must never be overwritten by custom theme seeds.
    expect(derived.cssVars['--error']).toBeUndefined();
    expect(derived.cssVars['--warning']).toBeUndefined();
    expect(derived.cssVars['--success']).toBeUndefined();
    expect(derived.cssVars['--info']).toBeUndefined();
  });

  it('auto-adjusts low-contrast ink to meet WCAG AA >= 4.5:1 floor', () => {
    const lowContrast = ensureMinContrast('#999999', '#aaaaaa', 4.5);
    expect(lowContrast.adjusted).toBe(true);
    expect(lowContrast.ratio).toBeGreaterThanOrEqual(4.5);
    expect(wcagContrastRatio(lowContrast.color, '#aaaaaa')).toBeGreaterThanOrEqual(4.5);

    const derivedDark = deriveCustomThemeTokens({
      enabled: true,
      accent: '#223344',
      surface: '#14161a',
      ink: '#30343a',
    });
    expect(derivedDark.mode).toBe('dark');
    expect(derivedDark.cssVars['--acrylic-tint']).toBe('rgba(20, 22, 26, 0.85)');
    expect(derivedDark.inkAdjusted).toBe(true);
    expect(derivedDark.inkContrast).toBeGreaterThanOrEqual(4.5);
    expect(derivedDark.accentContrast).toBeGreaterThanOrEqual(4.5);
  });

  it('returns base Fluent theme unchanged when disabled and derives OKLCH tokens when enabled', () => {
    const disabled = buildCustomFluentTheme(DEFAULT_CUSTOM_THEME_SEED, webLightTheme);
    expect(disabled).toBe(webLightTheme);

    const enabled = buildCustomFluentTheme(
      { enabled: true, accent: '#6b5b3e', surface: '#f8f4ec', ink: '#231f1a' },
      webLightTheme,
    );
    expect(enabled).not.toBe(webLightTheme);
    expect(enabled.colorNeutralBackground1).toBe('#f8f4ec');
    expect(enabled.colorNeutralBackground2).toContain('color-mix(in oklch,');
    expect(enabled.colorBrandBackgroundHover).toContain('color-mix(in oklch,');
    expect(enabled.colorCompoundBrandBackground).toBe('#6b5b3e');
    expect(enabled.colorCompoundBrandStroke).toBe('#6b5b3e');
    expect(enabled.colorNeutralForeground1).toBe('#231f1a');
  });

  it('persists through typed storage and cleans up document inline overrides on reset', () => {
    expect(getCustomThemeSeed()).toEqual(DEFAULT_CUSTOM_THEME_SEED);

    const saved = setCustomThemeSeed({
      enabled: true,
      accent: '#4e7a5b',
      surface: '#f3f7f2',
      ink: '#1c261f',
    });
    expect(saved.enabled).toBe(true);

    _resetCustomThemeCacheForTest();
    expect(getCustomThemeSeed()).toEqual(saved);

    const fakeStyle = new Map<string, string>();
    const fakeRoot = {
      dataset: {} as Record<string, string>,
      style: {
        getPropertyValue: (k: string) => fakeStyle.get(k) ?? '',
        setProperty: (k: string, v: string) => {
          fakeStyle.set(k, v);
        },
        removeProperty: (k: string) => {
          fakeStyle.delete(k);
          return '';
        },
      },
    } as unknown as HTMLElement;

    applyCustomThemeToDocument(fakeRoot, saved);
    expect(fakeRoot.dataset.customTheme).toBe('on');
    expect(fakeStyle.get('--accent')).toBe('var(--closure-custom-accent)');
    expect(fakeStyle.get('--acrylic-tint')).toBe('rgba(243, 247, 242, 0.8)');
    expect(fakeStyle.get('color-scheme')).toBe('light');

    const reset = resetCustomThemeSeed();
    expect(reset.enabled).toBe(false);
    applyCustomThemeToDocument(fakeRoot, reset);
    expect(fakeRoot.dataset.customTheme).toBeUndefined();
    expect(fakeStyle.get('--acrylic-tint')).toBeUndefined();
    expect(fakeStyle.get('color-scheme')).toBeUndefined();
    expect(fakeStyle.size).toBe(0);
  });

  it('hydrates from preferences.yaml as source of truth and performs one-time legacy localStorage migration', async () => {
    const loadUserPreferences = vi.fn().mockResolvedValue({
      preferencesPresence: 'present',
      theme: 'dark',
      locale: 'zh-CN',
      themePalette: 'skyline',
      customTheme: { enabled: true, accent: '#2b5f75', surface: '#161822', ink: '#e2e6f3' },
    });
    const saveUserPreferences = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('window', {
      closureDesktop: {
        settings: { loadUserPreferences, saveUserPreferences },
      },
    });

    // Stale localStorage gets superseded by main preferences.yaml without triggering save
    writeTypedJsonStorage(STORAGE_KEYS.customThemeSeed, {
      enabled: false,
      accent: '#111111',
      surface: '#ffffff',
      ink: '#000000',
    });
    const hydrated = await hydrateCustomThemeFromPreferences();
    expect(hydrated).toEqual({
      enabled: true,
      accent: '#2b5f75',
      surface: '#161822',
      ink: '#e2e6f3',
    });
    expect(getCustomThemeSeed()).toEqual(hydrated);
    expect(saveUserPreferences).not.toHaveBeenCalled();

    // Reset cache and simulate legacy user: main preferences has NO customTheme, localStorage has customized seed
    _resetCustomThemeCacheForTest();
    const legacySeed = { enabled: true, accent: '#6b5b3e', surface: '#f8f4ec', ink: '#231f1a' };
    writeTypedJsonStorage(STORAGE_KEYS.customThemeSeed, legacySeed);
    loadUserPreferences.mockResolvedValue({
      preferencesPresence: 'present',
      theme: 'light',
      locale: 'en-US',
      themePalette: 'sakura',
    });

    const migrated = await hydrateCustomThemeFromPreferences();
    expect(migrated).toEqual(legacySeed);
    expect(saveUserPreferences).toHaveBeenCalledTimes(1);
    expect(saveUserPreferences).toHaveBeenCalledWith(
      expect.objectContaining({
        theme: 'light',
        locale: 'en-US',
        themePalette: 'sakura',
        customTheme: legacySeed,
      }),
    );

    // Calling hydrate again in the same session does NOT duplicate the one-time migration
    await hydrateCustomThemeFromPreferences();
    expect(saveUserPreferences).toHaveBeenCalledTimes(1);

    // Updating customTheme persists merged preferences and preserves unrelated fields
    setCustomThemeSeed({ enabled: false });
    await flushCustomThemePersistenceForTest();
    expect(saveUserPreferences).toHaveBeenCalledTimes(2);
    expect(saveUserPreferences).toHaveBeenLastCalledWith(
      expect.objectContaining({
        theme: 'light',
        locale: 'en-US',
        themePalette: 'sakura',
        customTheme: { ...legacySeed, enabled: false },
      }),
    );
  });

  it('preserves actual boolean false return value across concurrent persistCustomThemePreference callers', async () => {
    let markFirstEntered!: () => void;
    const firstEntered = new Promise<void>((resolve) => {
      markFirstEntered = resolve;
    });
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const loadUserPreferences = vi
      .fn()
      .mockImplementationOnce(async () => {
        markFirstEntered();
        await firstGate;
        return { preferencesPresence: 'present', theme: 'light', locale: 'zh-CN' };
      })
      .mockResolvedValueOnce({
        preferencesPresence: 'unavailable',
        theme: 'light',
        locale: 'zh-CN',
      });
    const saveUserPreferences = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('window', {
      closureDesktop: {
        settings: { loadUserPreferences, saveUserPreferences },
      },
    });

    const p1 = persistCustomThemePreference({
      enabled: true,
      accent: '#112233',
      surface: '#faf9f7',
      ink: '#1a1c1b',
    });
    await firstEntered;
    const p2 = persistCustomThemePreference({
      enabled: true,
      accent: '#445566',
      surface: '#faf9f7',
      ink: '#1a1c1b',
    });
    releaseFirst();

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toBe(false);
    expect(r2).toBe(false);
    expect(loadUserPreferences).toHaveBeenCalledTimes(2);
    expect(saveUserPreferences).toHaveBeenCalledTimes(1);

    // Synchronous coalescing when save rejects also propagates false to every caller
    loadUserPreferences.mockResolvedValue({
      preferencesPresence: 'present',
      theme: 'light',
      locale: 'zh-CN',
    });
    saveUserPreferences.mockRejectedValueOnce(new Error('disk-full'));
    const [r3, r4] = await Promise.all([
      persistCustomThemePreference({
        enabled: true,
        accent: '#778899',
        surface: '#faf9f7',
        ink: '#1a1c1b',
      }),
      persistCustomThemePreference({
        enabled: true,
        accent: '#aabbcc',
        surface: '#faf9f7',
        ink: '#1a1c1b',
      }),
    ]);
    expect(r3).toBe(false);
    expect(r4).toBe(false);
  });
});
