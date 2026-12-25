import {
  createDarkTheme,
  createLightTheme,
  webDarkTheme,
  webLightTheme,
  type BrandVariants,
  type Theme,
} from '@fluentui/react-components';
import { loadYamlDocument } from '../utils/yaml';
import lightSource from './light.yaml?raw';
import darkSource from './dark.yaml?raw';
import sakuraLightSource from './palettes/sakura.light.yaml?raw';
import sakuraDarkSource from './palettes/sakura.dark.yaml?raw';
import skylineLightSource from './palettes/skyline.light.yaml?raw';
import skylineDarkSource from './palettes/skyline.dark.yaml?raw';
import {
  THEME_PRESET_IDS,
  validatePresetOverrides,
  type ThemePaletteId,
  type ThemePresetId,
} from './paletteRules';
import { MONOSPACE_FONT_FAMILY, uiFontFamily } from './fontFamilies';
import { getDesktopNamespace } from '../api/callDesktop';

export { uiFontFamily } from './fontFamilies';

export type ResolvedTheme = 'light' | 'dark';
// Structurally identical to shared-contracts `ThemePaletteId`; kept local so the
// theme layer builds independently of the preferences contract.
export type { ThemePaletteId, ThemePresetId } from './paletteRules';
export { THEME_PALETTE_IDS } from './paletteRules';

function currentPlatform(): string {
  return typeof window === 'undefined' ? '' : (getDesktopNamespace('system')?.platform ?? '');
}

/** Bundled defaults with the running platform's missing-glyph fallbacks. */
export const UI_FONT_FAMILY = uiFontFamily(currentPlatform());
const hexKeys = [
  'background',
  'surface',
  'surface-container-low',
  'surface-container',
  'surface-container-high',
  'surface-container-highest',
  'surface-container-lowest',
  'on-surface',
  'on-surface-variant',
  'primary',
  'accent',
  'accent-strong',
  'accent-2',
  'error',
  'success',
  'warning',
  'outline',
  'on-accent',
] as const;
const cssColorKeys = ['border-default', 'border-subtle', 'overlay-backdrop'] as const;
type Palette = Record<(typeof hexKeys)[number] | (typeof cssColorKeys)[number], string>;

function loadMapping(source: string, label: string): Record<string, unknown> {
  const parsed = loadYamlDocument(source);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${label} must contain a color mapping`);
  }
  return parsed as Record<string, unknown>;
}

function validatePalette(values: Record<string, unknown>, label: string): Palette {
  for (const key of hexKeys) {
    if (typeof values[key] !== 'string' || !/^#[0-9a-f]{6}$/i.test(values[key])) {
      throw new Error(`${label}: ${key} must be a #rrggbb color`);
    }
  }
  for (const key of cssColorKeys) {
    if (
      typeof values[key] !== 'string' ||
      !/^(#[0-9a-f]{6}|rgba?\([\d.,\s]+\))$/i.test(values[key])
    ) {
      throw new Error(`${label}: ${key} must be a CSS hex/rgb color`);
    }
  }
  return values as Palette;
}

function parsePalette(source: string, name: ResolvedTheme): Palette {
  return validatePalette(loadMapping(source, `${name}.yaml`), `${name}.yaml`);
}

/** Base palette + preset overrides (preset YAML may be empty → base). */
function parsePresetPalette(
  baseSource: string,
  presetSource: string,
  preset: ThemePresetId,
  mode: ResolvedTheme,
): Palette {
  const label = `palettes/${preset}.${mode}.yaml`;
  const base = loadMapping(baseSource, `${mode}.yaml`);
  const parsed = loadYamlDocument(presetSource);
  const overrides = validatePresetOverrides(label, parsed ?? {});
  return validatePalette({ ...base, ...overrides }, label);
}

/** Opaque interpolation keeps the brand ramp in the YAML palette's hue family. */
function mix(from: string, to: string, amount: number): string {
  const channel = (color: string, offset: number) => parseInt(color.slice(offset, offset + 2), 16);
  return `#${[1, 3, 5]
    .map((offset) =>
      Math.round(channel(from, offset) * (1 - amount) + channel(to, offset) * amount)
        .toString(16)
        .padStart(2, '0'),
    )
    .join('')}`;
}

function makeBrand(light: Palette): BrandVariants {
  return Object.fromEntries(
    Array.from({ length: 16 }, (_, index) => {
      const step = (index + 1) * 10;
      const color =
        step <= 80
          ? mix(light.primary, light['accent-strong'], (step - 10) / 70)
          : mix(light['accent-strong'], light['surface-container-lowest'], (step - 80) / 90);
      return [step, color];
    }),
  ) as BrandVariants;
}

function makeTheme(
  mode: ResolvedTheme,
  light: Palette,
  dark: Palette,
  brand: BrandVariants,
  fontFamily: string,
): Theme {
  const p = mode === 'dark' ? dark : light;
  const base = mode === 'dark' ? createDarkTheme(brand) : createLightTheme(brand);
  const onBrand = mode === 'dark' ? p['surface-container-lowest'] : p['on-accent'];
  const brandBackground = mode === 'dark' ? p.accent : p['accent-strong'];
  // The existing success/warning palette is suitable for marks, but the light
  // variants need darker foregrounds for small text on opaque reading surfaces.
  const semanticForeground = (color: string) =>
    mode === 'dark' ? color : mix(color, p.primary, 0.42);
  return {
    ...base,
    fontFamilyBase: fontFamily,
    fontFamilyNumeric: fontFamily,
    fontFamilyMonospace: MONOSPACE_FONT_FAMILY,
    colorNeutralBackground1: p.surface,
    colorNeutralBackground1Hover: p['surface-container-low'],
    colorNeutralBackground1Pressed: p['surface-container-high'],
    colorNeutralBackground1Selected: p['surface-container'],
    colorNeutralBackground2: p['surface-container-low'],
    colorNeutralBackground2Hover: p['surface-container'],
    colorNeutralBackground2Pressed: p['surface-container-high'],
    colorNeutralBackground2Selected: p['surface-container'],
    colorNeutralBackground3: p['surface-container'],
    colorNeutralBackground4: p['surface-container-high'],
    colorNeutralBackground5: p['surface-container-highest'],
    colorNeutralBackground6: p.background,
    colorNeutralBackgroundStatic: p['surface-container-lowest'],
    colorNeutralBackgroundInverted: p['on-surface'],
    colorNeutralBackgroundDisabled: p['surface-container'],
    colorNeutralForeground1: p['on-surface'],
    colorNeutralForeground1Hover: p['on-surface'],
    colorNeutralForeground1Pressed: p['on-surface'],
    colorNeutralForeground1Selected: p['on-surface'],
    colorNeutralForeground2: p['on-surface-variant'],
    colorNeutralForeground2Hover: p['on-surface'],
    colorNeutralForeground2Pressed: p['on-surface'],
    colorNeutralForeground2Selected: p['on-surface'],
    colorNeutralForeground3: p['on-surface-variant'],
    colorNeutralForegroundInverted: p.surface,
    colorNeutralForegroundOnBrand: onBrand,
    colorNeutralStroke1: p['border-default'],
    colorNeutralStroke2: p['border-subtle'],
    colorNeutralStrokeAccessible: p.outline,
    colorNeutralStrokeAccessibleHover: p['on-surface-variant'],
    colorNeutralStrokeAccessiblePressed: p['on-surface'],
    colorNeutralStrokeAccessibleSelected: p.accent,
    colorStrokeFocus1: p.surface,
    colorStrokeFocus2: p['on-surface'],
    colorBrandBackground: brandBackground,
    colorBrandBackgroundHover:
      mode === 'dark' ? p['accent-strong'] : mix(brandBackground, p.primary, 0.12),
    colorBrandBackgroundPressed: mix(
      brandBackground,
      mode === 'dark' ? light.surface : p.primary,
      0.22,
    ),
    colorBrandBackgroundSelected: brandBackground,
    colorBrandBackground2: mix(p.surface, p.accent, 0.14),
    colorBrandForeground1: p['accent-strong'],
    // Foreground2 sits on the darker inherited Background2 pressed state.
    colorBrandForeground2:
      mode === 'dark' ? p['accent-strong'] : mix(p['accent-strong'], p.primary, 0.5),
    colorBrandForegroundLink: p['accent-strong'],
    colorBrandForegroundLinkHover: p['on-surface'],
    colorBrandForegroundLinkPressed: p['on-surface'],
    colorBrandForegroundLinkSelected: p['accent-strong'],
    colorBrandStroke1: p['accent-strong'],
    colorBrandStroke2: p.accent,
    colorStatusDangerForeground1: semanticForeground(p.error),
    colorStatusDangerForeground2: '#ffffff',
    colorStatusDangerBackground1: mix(p.surface, p.error, 0.12),
    colorStatusDangerBackground3: mode === 'dark' ? mix(p.error, dark.background, 0.45) : p.error,
    colorStatusDangerBorder1: p.error,
    colorStatusDangerBorder2: p.error,
    colorStatusSuccessForeground1: semanticForeground(p.success),
    colorStatusSuccessForeground2: '#ffffff',
    colorStatusSuccessBackground1: mix(p.surface, p.success, 0.12),
    colorStatusSuccessBorder1: semanticForeground(p.success),
    colorStatusWarningForeground1: semanticForeground(p.warning),
    colorStatusWarningForeground2: mode === 'dark' ? p['surface-container-lowest'] : p.primary,
    colorStatusWarningBackground1: mix(p.surface, p.warning, 0.12),
    colorStatusWarningBorder1: semanticForeground(p.warning),
    colorBackgroundOverlay: p['overlay-backdrop'],
  };
}

function buildPair(
  light: Palette,
  dark: Palette,
  fontFamily: string,
): Record<ResolvedTheme, Theme> {
  const brand = makeBrand(light);
  return {
    light: makeTheme('light', light, dark, brand, fontFamily),
    dark: makeTheme('dark', light, dark, brand, fontFamily),
  };
}

/** Invalid source colors stay a diagnostic, never a renderer-wide import crash. */
export function loadClosureThemes(
  lightYaml: string,
  darkYaml: string,
  fontFamily: string = UI_FONT_FAMILY,
): {
  themes: Record<ResolvedTheme, Theme>;
  diagnostic: string | null;
} {
  try {
    return {
      themes: buildPair(
        parsePalette(lightYaml, 'light'),
        parsePalette(darkYaml, 'dark'),
        fontFamily,
      ),
      diagnostic: null,
    };
  } catch (error) {
    const fonts = {
      fontFamilyBase: fontFamily,
      fontFamilyNumeric: fontFamily,
      fontFamilyMonospace: MONOSPACE_FONT_FAMILY,
    };
    return {
      themes: { light: { ...webLightTheme, ...fonts }, dark: { ...webDarkTheme, ...fonts } },
      diagnostic: error instanceof Error ? error.message : String(error),
    };
  }
}

export type PresetSources = Partial<Record<ThemePresetId, { light: string; dark: string }>>;

/**
 * Builds every preset as base palette ⊕ preset overrides. A broken preset falls
 * back to the serene pair with a diagnostic; other presets are unaffected.
 */
export function loadClosurePaletteThemes(
  lightYaml: string,
  darkYaml: string,
  presets: PresetSources,
  fontFamily: string = UI_FONT_FAMILY,
): {
  themes: Record<ThemePaletteId, Record<ResolvedTheme, Theme>>;
  diagnostics: Partial<Record<ThemePaletteId, string>>;
} {
  const serene = loadClosureThemes(lightYaml, darkYaml, fontFamily);
  const themes = { serene: serene.themes } as Record<ThemePaletteId, Record<ResolvedTheme, Theme>>;
  const diagnostics: Partial<Record<ThemePaletteId, string>> = {};
  if (serene.diagnostic) diagnostics.serene = serene.diagnostic;
  for (const id of THEME_PRESET_IDS) {
    const source = presets[id];
    try {
      if (!source) throw new Error(`palettes/${id}: preset source missing`);
      const light = parsePresetPalette(lightYaml, source.light, id, 'light');
      const dark = parsePresetPalette(darkYaml, source.dark, id, 'dark');
      themes[id] = buildPair(light, dark, fontFamily);
    } catch (error) {
      themes[id] = serene.themes;
      diagnostics[id] = error instanceof Error ? error.message : String(error);
    }
  }
  return { themes, diagnostics };
}

const loaded = loadClosurePaletteThemes(lightSource, darkSource, {
  sakura: { light: sakuraLightSource, dark: sakuraDarkSource },
  skyline: { light: skylineLightSource, dark: skylineDarkSource },
});
export const closurePaletteThemes = loaded.themes;
export const themePaletteDiagnostics = loaded.diagnostics;
/** Serene pair — kept for existing callers (`closureThemes[resolved]`). */
export const closureThemes = closurePaletteThemes.serene;
export const themeSourceDiagnostic = themePaletteDiagnostics.serene ?? null;
if (themeSourceDiagnostic)
  console.error(`Fluent theme source invalid; using built-in themes: ${themeSourceDiagnostic}`);
for (const id of THEME_PRESET_IDS) {
  const message = themePaletteDiagnostics[id];
  if (message && !themeSourceDiagnostic)
    console.error(`Theme preset "${id}" invalid; falling back to serene: ${message}`);
}

export function resolveTheme(preference: string, systemDark: boolean): ResolvedTheme {
  if (preference === 'dark' || preference === 'light') return preference;
  return systemDark ? 'dark' : 'light';
}
