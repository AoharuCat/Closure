/** Theme changes must update both render systems without mutating reading/wallpaper preferences. */
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { closureThemes, loadClosureThemes, UI_FONT_FAMILY } from '../src/shared/themes/fluentTheme';
import { MONOSPACE_FONT_FAMILY } from '../src/shared/themes/fontFamilies';
import lightSource from '../src/shared/themes/light.yaml?raw';
import darkSource from '../src/shared/themes/dark.yaml?raw';
import { useAppStore } from '../src/shared/store/appStore';
import { Button } from '../src/shared/components/fluent';

vi.mock('../src/shared/store/appStore', async () => {
  const { create } = await import('zustand');
  return { useAppStore: create(() => ({ theme: 'system', resolvedLocale: 'en-US' })) };
});

const listeners = new Map<string, Set<() => void>>();
let dark = false;
beforeEach(() => {
  dark = false;
  listeners.clear();
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query === '(prefers-color-scheme: dark)' && dark,
    media: query,
    addEventListener: (_: string, handler: () => void) => {
      if (!listeners.has(query)) listeners.set(query, new Set());
      listeners.get(query)!.add(handler);
    },
    removeEventListener: (_: string, handler: () => void) => listeners.get(query)?.delete(handler),
    addListener: () => {},
    removeListener: () => {},
  }));
  useAppStore.setState({ theme: 'system', themePalette: undefined as never });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  document.documentElement.removeAttribute('style');
  delete document.documentElement.dataset.wallpaper;
});

describe('Fluent theme resolution', () => {
  it('contains malformed source palettes with a diagnostic and safe built-in themes', () => {
    const invalidHex = loadClosureThemes(
      lightSource.replace('primary: "#020302"', 'primary: "not-a-color"'),
      darkSource,
    );
    expect(invalidHex.diagnostic).toMatch(/light\.yaml: primary must be a #rrggbb color/);
    expect(invalidHex.themes.light.colorNeutralBackground1).toMatch(/^#[0-9a-f]{6}$/i);
    const malformedYaml = loadClosureThemes('surface: [', darkSource);
    expect(malformedYaml.diagnostic).toBeTruthy();
    expect(malformedYaml.themes.dark.colorNeutralBackground1).toMatch(/^#[0-9a-f]{6}$/i);
    for (const result of [invalidHex, malformedYaml]) {
      for (const theme of Object.values(result.themes)) {
        expect(theme.fontFamilyBase).toBe(UI_FONT_FAMILY);
        expect(theme.fontFamilyNumeric).toBe(UI_FONT_FAMILY);
        expect(theme.fontFamilyMonospace).toBe(MONOSPACE_FONT_FAMILY);
      }
    }
  });

  // Oil UI: missing/invalid renderer snapshots share the persistence default.
  it('uses sakura for absent or invalid palettes and preserves explicit choices', () => {
    render(
      <ClosureFluentProvider>
        <Button>Palette</Button>
      </ClosureFluentProvider>,
    );
    expect(document.documentElement.dataset.palette).toBe('sakura');
    act(() => useAppStore.setState({ themePalette: 'neon' as never }));
    expect(document.documentElement.dataset.palette).toBe('sakura');
    for (const palette of ['serene', 'skyline', 'sakura'] as const) {
      act(() => useAppStore.setState({ themePalette: palette }));
      expect(document.documentElement.dataset.palette).toBe(palette);
    }
  });

  it('switches light/dark/system atomically and leaves reading/wallpaper values intact', () => {
    document.documentElement.style.setProperty('--reading-font-family', 'Author Font');
    document.documentElement.style.setProperty('--reading-font-scale', '1.3');
    document.documentElement.dataset.wallpaper = 'on';
    const view = render(
      <ClosureFluentProvider>
        <Button>Action</Button>
      </ClosureFluentProvider>,
    );
    const themeRoot = screen.getByRole('button').closest('[data-resolved-theme]')!;
    const check = (mode: string) => {
      expect(themeRoot).toHaveAttribute('data-resolved-theme', mode);
      expect(document.documentElement.dataset.theme).toBe(mode);
    };
    check('light');
    act(() => useAppStore.setState({ theme: 'dark' }));
    check('dark');
    act(() => useAppStore.setState({ theme: 'light' }));
    check('light');
    act(() => {
      dark = true;
      listeners.get('(prefers-color-scheme: dark)')?.forEach((fn) => fn());
    });
    check('light'); // Explicit preference ignores OS changes.
    act(() => useAppStore.setState({ theme: 'system' }));
    check('dark');
    act(() => {
      dark = false;
      listeners.get('(prefers-color-scheme: dark)')?.forEach((fn) => fn());
    });
    check('light');
    expect(useAppStore.getState().theme).toBe('system');
    expect(document.documentElement.dataset.themePreference).toBe('system');
    expect(document.documentElement.dataset.wallpaper).toBe('on');
    expect(document.documentElement.style.getPropertyValue('--reading-font-family')).toBe(
      'Author Font',
    );
    expect(document.documentElement.style.getPropertyValue('--reading-font-scale')).toBe('1.3');
    view.unmount();
    expect(listeners.get('(prefers-color-scheme: dark)')?.size).toBe(0);
  });

  it('syncs FluentProvider atomically when html[data-theme]/html[data-palette] change out-of-band and yields back to store changes', async () => {
    useAppStore.setState({ theme: 'light', themePalette: 'serene' as never });
    render(
      <ClosureFluentProvider>
        <Button>Sync</Button>
      </ClosureFluentProvider>,
    );
    const themeRoot = screen.getByRole('button').closest('[data-resolved-theme]')!;
    expect(themeRoot).toHaveAttribute('data-resolved-theme', 'light');
    expect(document.documentElement.dataset.theme).toBe('light');

    await act(async () => {
      document.documentElement.setAttribute('data-theme', 'dark');
      document.documentElement.setAttribute('data-palette', 'sakura');
      await Promise.resolve();
    });
    expect(themeRoot).toHaveAttribute('data-resolved-theme', 'dark');
    expect(document.documentElement.dataset.theme).toBe('dark');
    expect(document.documentElement.dataset.palette).toBe('sakura');

    // External DOM switch back also syncs immediately.
    await act(async () => {
      document.documentElement.setAttribute('data-theme', 'light');
      document.documentElement.setAttribute('data-palette', 'serene');
      await Promise.resolve();
    });
    expect(themeRoot).toHaveAttribute('data-resolved-theme', 'light');
    expect(document.documentElement.dataset.theme).toBe('light');
    expect(document.documentElement.dataset.palette).toBe('serene');

    // Out-of-band DOM dark override is cleanly superseded by a subsequent store change.
    await act(async () => {
      document.documentElement.setAttribute('data-theme', 'dark');
      document.documentElement.setAttribute('data-palette', 'sakura');
      await Promise.resolve();
    });
    expect(themeRoot).toHaveAttribute('data-resolved-theme', 'dark');
    act(() => useAppStore.setState({ theme: 'light', themePalette: 'skyline' as never }));
    expect(themeRoot).toHaveAttribute('data-resolved-theme', 'light');
    expect(document.documentElement.dataset.theme).toBe('light');
    expect(document.documentElement.dataset.palette).toBe('skyline');
  });

  it('maintains text contrast on primary and semantic reading surfaces', () => {
    function luminance(color: string) {
      const channels = [1, 3, 5]
        .map((offset) => parseInt(color.slice(offset, offset + 2), 16) / 255)
        .map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
      return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
    }
    const violations: string[] = [];
    for (const [mode, theme] of Object.entries(closureThemes)) {
      const pairs = [
        [theme.colorNeutralForeground1, theme.colorNeutralBackground1],
        [theme.colorNeutralForeground2, theme.colorNeutralBackground2],
        [theme.colorNeutralForegroundOnBrand, theme.colorBrandBackground],
        [theme.colorNeutralForegroundOnBrand, theme.colorBrandBackgroundHover],
        [theme.colorNeutralForegroundOnBrand, theme.colorBrandBackgroundPressed],
        [theme.colorNeutralForegroundOnBrand, theme.colorBrandBackgroundSelected],
        [theme.colorBrandForeground2, theme.colorBrandBackground2],
        [theme.colorBrandForeground2, theme.colorBrandBackground2Hover],
        [theme.colorBrandForeground2, theme.colorBrandBackground2Pressed],
        [theme.colorStatusDangerForeground1, theme.colorStatusDangerBackground1],
        [theme.colorStatusDangerForeground2, theme.colorStatusDangerBackground3],
        [theme.colorStatusSuccessForeground1, theme.colorStatusSuccessBackground1],
        [theme.colorStatusSuccessForeground2, theme.colorStatusSuccessBackground3],
        [theme.colorStatusWarningForeground1, theme.colorStatusWarningBackground1],
        [theme.colorStatusWarningForeground2, theme.colorStatusWarningBackground3],
      ];
      for (const [index, [foreground, background]] of pairs.entries()) {
        if (!foreground || !background) {
          violations.push(`${mode}: pair ${index} missing color`);
          continue;
        }
        const a = luminance(foreground),
          b = luminance(background);
        const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
        if (ratio < 4.5)
          violations.push(`${mode}: ${foreground} / ${background} = ${ratio.toFixed(2)}`);
      }
    }
    expect(violations).toEqual([]);
  });
});
