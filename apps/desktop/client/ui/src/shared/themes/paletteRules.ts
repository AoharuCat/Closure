/**
 * Theme preset rules shared by the token generator (buildThemes.ts, Node) and
 * the Fluent theme builder (fluentTheme.ts, renderer). Pure — no fs / DOM.
 *
 * A preset file (`palettes/<id>.<mode>.yaml`) only overrides the accent family
 * plus an optional faint neutral tint. Semantic colours keep one meaning across
 * presets, so they are rejected outright instead of being silently ignored.
 */

import type { ThemePaletteId } from '@closure/shared-contracts';

export type { ThemePaletteId };
/** Presets backed by override files; `serene` is the base light/dark palette. */
export type ThemePresetId = Exclude<ThemePaletteId, 'serene'>;
export const THEME_PALETTE_IDS: readonly ThemePaletteId[] = ['serene', 'sakura', 'skyline'];
export const THEME_PRESET_IDS: readonly ThemePresetId[] = ['sakura', 'skyline'];

/** Keys a preset may override. `surface*` / `background` are for a ≤3% tint only. */
export const PRESET_ALLOWED_KEYS: ReadonlySet<string> = new Set([
  'accent',
  'accent-strong',
  'accent-soft',
  'accent-2',
  'active-indicator',
  'notice-bg',
  'on-accent',
  'primary',
  'background',
  'surface',
  'surface-variant',
  'surface-container-lowest',
  'surface-container-low',
  'surface-container',
  'surface-container-high',
  'surface-container-highest',
]);

/** Semantic colours: error / warning / success / info / diff / plot-reservoir / atlas never vary by preset. */
export function isSemanticColorKey(key: string): boolean {
  return /^(error|warning|success|info|diff|plot-reservoir|atlas)(-|$)/.test(key);
}

/** Returns the preset's override record, or throws with a message naming preset and key. */
export function validatePresetOverrides(label: string, overrides: unknown): Record<string, string> {
  if (overrides === undefined || overrides === null) return {};
  if (typeof overrides !== 'object' || Array.isArray(overrides)) {
    throw new Error(`${label}: preset must be a key/color mapping`);
  }
  const record = overrides as Record<string, unknown>;
  for (const [key, value] of Object.entries(record)) {
    if (isSemanticColorKey(key)) {
      throw new Error(
        `${label}: "${key}" is a semantic color and must not be overridden by a theme preset`,
      );
    }
    if (!PRESET_ALLOWED_KEYS.has(key)) {
      throw new Error(
        `${label}: "${key}" is not an overridable preset key (allowed: ${[...PRESET_ALLOWED_KEYS].join(', ')})`,
      );
    }
    if (typeof value !== 'string' || value.trim() === '') {
      throw new Error(`${label}: "${key}" must be a non-empty color string`);
    }
  }
  return record as Record<string, string>;
}
