import {
  CUSTOM_THEME_DEFAULT,
  flatQuoted,
  normalizeCustomThemeHex,
  normalizeCustomThemePreference,
  type CustomThemePreference,
  type FlatConfigValue,
  type UserPreferencesConfig,
} from '@closure/shared-contracts';

export const CUSTOM_THEME_FLAT_KEYS = [
  'customTheme',
  'customTheme.enabled',
  'customTheme.accent',
  'customTheme.surface',
  'customTheme.ink',
] as const;

const CUSTOM_THEME_FLAT_KEY_SET: ReadonlySet<string> = new Set(CUSTOM_THEME_FLAT_KEYS);

/**
 * Reads `customTheme` from flat `preferences.yaml` scalars (`customTheme.enabled` /
 * `customTheme.accent` / `customTheme.surface` / `customTheme.ink`), also accepting
 * a legacy/hand-written JSON string scalar under `customTheme`.
 */
export function readCustomThemeFromFlatYaml(
  raw: Record<string, unknown> | undefined,
): CustomThemePreference | undefined {
  if (!raw) return undefined;
  const hasDotted =
    Object.hasOwn(raw, 'customTheme.enabled') ||
    Object.hasOwn(raw, 'customTheme.accent') ||
    Object.hasOwn(raw, 'customTheme.surface') ||
    Object.hasOwn(raw, 'customTheme.ink');
  if (hasDotted) {
    return {
      enabled: raw['customTheme.enabled'] === true,
      accent: normalizeCustomThemeHex(raw['customTheme.accent'], CUSTOM_THEME_DEFAULT.accent),
      surface: normalizeCustomThemeHex(raw['customTheme.surface'], CUSTOM_THEME_DEFAULT.surface),
      ink: normalizeCustomThemeHex(raw['customTheme.ink'], CUSTOM_THEME_DEFAULT.ink),
    };
  }
  if (typeof raw.customTheme === 'string' && raw.customTheme.trim().length > 0) {
    try {
      return normalizeCustomThemePreference(JSON.parse(raw.customTheme));
    } catch {
      return undefined;
    }
  }
  return normalizeCustomThemePreference(raw.customTheme);
}

/**
 * Writes normalized `customTheme` scalars into the flat YAML map using `flatQuoted`
 * for hex color strings so leading `#` is never misread as a YAML comment.
 */
export function writeCustomThemeToFlatYaml(
  flat: Record<string, FlatConfigValue>,
  customTheme: CustomThemePreference | undefined,
): void {
  const normalized = normalizeCustomThemePreference(customTheme);
  if (!normalized) return;
  flat['customTheme.enabled'] = normalized.enabled;
  flat['customTheme.accent'] = flatQuoted(normalized.accent);
  flat['customTheme.surface'] = flatQuoted(normalized.surface);
  flat['customTheme.ink'] = flatQuoted(normalized.ink);
}

/**
 * Returns true if `key` is a `customTheme` flat key that should be dropped (i.e. NOT
 * carried forward from previous disk YAML) because the caller explicitly provided
 * `customTheme` (including `{ customTheme: undefined }` to clear it).
 */
export function shouldDropRetainedCustomThemeKey(
  key: string,
  config: UserPreferencesConfig,
): boolean {
  return CUSTOM_THEME_FLAT_KEY_SET.has(key) && Object.hasOwn(config, 'customTheme');
}
