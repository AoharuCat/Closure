/* ── 自定义三色主题契约（12A）── */

export type CustomThemePreference = {
  enabled: boolean;
  accent: string;
  surface: string;
  ink: string;
};

export const CUSTOM_THEME_DEFAULT: CustomThemePreference = {
  enabled: false,
  accent: '#586657',
  surface: '#faf9f7',
  ink: '#1a1c1b',
};

export const CUSTOM_THEME_DARK_LUMINANCE_THRESHOLD = 0.25;

const CUSTOM_THEME_HEX6_RE = /^#[0-9a-f]{6}$/i;
const CUSTOM_THEME_HEX3_RE = /^#[0-9a-f]{3}$/i;

function linearizeSrgbChannel(channelByte: number): number {
  const s = channelByte / 255;
  return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

/** Strict hex color normalizer (`#rrggbb` or `#rgb` -> lowercase `#rrggbb`); illegal values return fallback. */
export function normalizeCustomThemeHex(value: unknown, fallback: string): string {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim().toLowerCase();
  if (CUSTOM_THEME_HEX6_RE.test(trimmed)) return trimmed;
  if (CUSTOM_THEME_HEX3_RE.test(trimmed)) {
    return `#${trimmed[1]}${trimmed[1]}${trimmed[2]}${trimmed[2]}${trimmed[3]}${trimmed[3]}`;
  }
  return fallback;
}

/** WCAG 2.1 relative luminance (`0` = black, `1` = white) for `#rrggbb` / `#rgb`; `null` if invalid. */
export function computeCustomThemeRelativeLuminance(hex: unknown): number | null {
  if (typeof hex !== 'string') return null;
  const clean = hex.trim().toLowerCase();
  const full = CUSTOM_THEME_HEX6_RE.test(clean)
    ? clean
    : CUSTOM_THEME_HEX3_RE.test(clean)
      ? `#${clean[1]}${clean[1]}${clean[2]}${clean[2]}${clean[3]}${clean[3]}`
      : null;
  if (!full) return null;
  const r = linearizeSrgbChannel(Number.parseInt(full.slice(1, 3), 16));
  const g = linearizeSrgbChannel(Number.parseInt(full.slice(3, 5), 16));
  const b = linearizeSrgbChannel(Number.parseInt(full.slice(5, 7), 16));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** Single-source polarity resolver shared by main & renderer (`luminance < 0.25 ? 'dark' : 'light'`). */
export function resolveCustomThemeEffectiveMode(surfaceHex: string): 'dark' | 'light' {
  const normalized = normalizeCustomThemeHex(surfaceHex, CUSTOM_THEME_DEFAULT.surface);
  const lum = computeCustomThemeRelativeLuminance(normalized);
  return lum !== null && lum < CUSTOM_THEME_DARK_LUMINANCE_THRESHOLD ? 'dark' : 'light';
}

/** Lenient-read & write normalizer for persisted `CustomThemePreference`. Returns `undefined` when absent or non-object. */
export function normalizeCustomThemePreference(value: unknown): CustomThemePreference | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const obj = value as Record<string, unknown>;
  return {
    enabled: Boolean(obj.enabled),
    accent: normalizeCustomThemeHex(obj.accent, CUSTOM_THEME_DEFAULT.accent),
    surface: normalizeCustomThemeHex(obj.surface, CUSTOM_THEME_DEFAULT.surface),
    ink: normalizeCustomThemeHex(obj.ink, CUSTOM_THEME_DEFAULT.ink),
  };
}
