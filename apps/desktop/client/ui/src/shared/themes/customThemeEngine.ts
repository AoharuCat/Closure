import {
  CUSTOM_THEME_DARK_LUMINANCE_THRESHOLD,
  CUSTOM_THEME_DEFAULT,
  DEFAULT_USER_PREFERENCES,
  computeCustomThemeRelativeLuminance,
  normalizeCustomThemeHex,
  normalizeCustomThemePreference,
  resolveCustomThemeEffectiveMode,
  type CustomThemePreference,
  type UserPreferencesConfig,
} from '@closure/shared-contracts';
import type { Theme } from '@fluentui/react-components';
import { canLoadPreferences, loadPreferences, savePreferences } from '../api/preferences';
import {
  readTypedJsonStorage,
  readTypedStorage,
  removeTypedStorage,
  STORAGE_KEYS,
  writeTypedJsonStorage,
} from '../store/storage';
import type { ResolvedTheme } from './fluentTheme';
import { hasDesktopMethod } from '../api/callDesktop';

export interface CustomThemeSeed extends CustomThemePreference {
  enabled: boolean;
  accent: string;
  surface: string;
  ink: string;
}

export interface CustomThemeDerivation {
  mode: ResolvedTheme;
  accent: string;
  surface: string;
  ink: string;
  accentStrong: string;
  onAccent: string;
  inkContrast: number;
  inkAdjusted: boolean;
  accentContrast: number;
  cssVars: Record<string, string>;
}

const CUSTOM_THEME_STORAGE_KEY = STORAGE_KEYS.customThemeSeed;

export const DEFAULT_CUSTOM_THEME_SEED: CustomThemeSeed = { ...CUSTOM_THEME_DEFAULT };

const HEX_6_RE = /^#[0-9a-f]{6}$/i;

export function isValidHexColor(value: unknown): value is string {
  return typeof value === 'string' && HEX_6_RE.test(value.trim());
}

export function normalizeHexColor(value: string, fallback: string): string {
  return normalizeCustomThemeHex(value, fallback);
}

function parseRgb(hex: string): [number, number, number] {
  const clean = normalizeHexColor(hex, '#000000');
  return [
    Number.parseInt(clean.slice(1, 3), 16),
    Number.parseInt(clean.slice(3, 5), 16),
    Number.parseInt(clean.slice(5, 7), 16),
  ];
}

function formatRgb(r: number, g: number, b: number): string {
  const clamp = (n: number) => Math.max(0, Math.min(255, Math.round(n)));
  return `#${[clamp(r), clamp(g), clamp(b)].map((c) => c.toString(16).padStart(2, '0')).join('')}`;
}

function mixHex(from: string, to: string, ratio: number): string {
  const [r1, g1, b1] = parseRgb(from);
  const [r2, g2, b2] = parseRgb(to);
  const t = Math.max(0, Math.min(1, ratio));
  return formatRgb(r1 + (r2 - r1) * t, g1 + (g2 - g1) * t, b1 + (b2 - b1) * t);
}

/** WCAG 2.1 relative luminance (0 = black, 1 = white). */
export function relativeLuminance(hex: string): number {
  return computeCustomThemeRelativeLuminance(normalizeHexColor(hex, '#000000')) ?? 0;
}

/** WCAG 2.1 contrast ratio (1..21). */
export function wcagContrastRatio(hexA: string, hexB: string): number {
  const l1 = relativeLuminance(hexA);
  const l2 = relativeLuminance(hexB);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

/**
 * Pull `foreground` progressively toward pure dark or light until it meets `minRatio`
 * against `background`, guaranteeing WCAG AA readability even for extreme user picks.
 */
export function ensureMinContrast(
  foreground: string,
  background: string,
  minRatio = 4.5,
): { color: string; ratio: number; adjusted: boolean } {
  const initial = wcagContrastRatio(foreground, background);
  if (initial >= minRatio) {
    return { color: foreground, ratio: initial, adjusted: false };
  }
  const bgLum = relativeLuminance(background);
  const target = bgLum < CUSTOM_THEME_DARK_LUMINANCE_THRESHOLD ? '#f5f6f5' : '#111312';
  let best = foreground;
  for (let step = 1; step <= 20; step += 1) {
    const candidate = mixHex(foreground, target, step / 20);
    const ratio = wcagContrastRatio(candidate, background);
    best = candidate;
    if (ratio >= minRatio) {
      return { color: candidate, ratio, adjusted: true };
    }
  }
  return { color: best, ratio: wcagContrastRatio(best, background), adjusted: true };
}

function chooseOnAccent(accentHex: string): string {
  const whiteContrast = wcagContrastRatio('#ffffff', accentHex);
  const darkContrast = wcagContrastRatio('#111312', accentHex);
  return whiteContrast >= darkContrast ? '#ffffff' : '#111312';
}

/**
 * Derive a full semantic token sheet from 3 base colors (`accent`, `surface`, `ink`)
 * using CSS `color-mix(in oklch, ...)` with WCAG contrast guardrails.
 * Semantic status colors (`--error`, `--warning`, `--success`, `--info`, diff, plot, atlas)
 * are intentionally never overwritten.
 */
export function deriveCustomThemeTokens(seed: CustomThemeSeed): CustomThemeDerivation {
  const surface = normalizeHexColor(seed.surface, DEFAULT_CUSTOM_THEME_SEED.surface);
  const accent = normalizeHexColor(seed.accent, DEFAULT_CUSTOM_THEME_SEED.accent);
  const rawInk = normalizeHexColor(seed.ink, DEFAULT_CUSTOM_THEME_SEED.ink);
  const mode: ResolvedTheme = resolveCustomThemeEffectiveMode(surface);
  const [sr, sg, sb] = parseRgb(surface);
  const acrylicTint = `rgba(${sr}, ${sg}, ${sb}, ${mode === 'dark' ? 0.85 : 0.8})`;

  const safeInk = ensureMinContrast(rawInk, surface, 4.5);
  const safeAccentText = ensureMinContrast(accent, surface, 4.5);
  const onAccent = chooseOnAccent(accent);
  const liftPole = mode === 'dark' ? '#0b0d0c' : '#ffffff';

  const cssVars: Record<string, string> = {
    '--closure-custom-accent': accent,
    '--closure-custom-surface': surface,
    '--closure-custom-ink': safeInk.color,
    '--closure-custom-lift': liftPole,

    // Opaque base surface tokens via color-mix(in oklch, ...).
    // Concrete surface/chrome/panel tokens (--background, --surface, --layer-fill,
    // --chrome-fill, --sidebar-bg, --card-bg, etc.) are intentionally mapped in
    // global.css under html[data-custom-theme="on"] rather than written inline on
    // <html>, so html[data-wallpaper="on"] cleanly derives translucent tiers on top
    // of custom themes instead of being blocked by inline opaque fills.
    '--custom-bg-base': 'var(--closure-custom-surface)',
    '--custom-surface-base': 'var(--closure-custom-surface)',
    '--custom-surface-lowest-base':
      'color-mix(in oklch, var(--closure-custom-surface) 88%, var(--closure-custom-lift))',
    '--custom-surface-low-base':
      'color-mix(in oklch, var(--closure-custom-surface) 95%, var(--closure-custom-ink))',
    '--custom-surface-container-base':
      'color-mix(in oklch, var(--closure-custom-surface) 91%, var(--closure-custom-ink))',
    '--custom-surface-high-base':
      'color-mix(in oklch, var(--closure-custom-surface) 86%, var(--closure-custom-ink))',
    '--custom-surface-highest-base':
      'color-mix(in oklch, var(--closure-custom-surface) 80%, var(--closure-custom-ink))',
    '--custom-surface-variant-base':
      'color-mix(in oklch, var(--closure-custom-surface) 82%, var(--closure-custom-ink))',
    '--custom-chrome-base':
      'color-mix(in oklch, var(--closure-custom-surface) 95%, var(--closure-custom-ink))',
    '--custom-card-base':
      'color-mix(in oklch, var(--closure-custom-surface) 90%, var(--closure-custom-lift))',
    '--custom-card-hover-base':
      'color-mix(in oklch, var(--closure-custom-surface) 94%, var(--closure-custom-ink))',
    '--custom-input-base':
      'color-mix(in oklch, var(--closure-custom-surface) 92%, var(--closure-custom-ink))',
    '--custom-input-focus-base':
      'color-mix(in oklch, var(--closure-custom-surface) 90%, var(--closure-custom-lift))',
    '--custom-chip-base':
      'color-mix(in oklch, var(--closure-custom-surface) 87%, var(--closure-custom-ink))',

    // Acrylic / simulated material fallbacks (safe inline — not overridden by wallpaper alpha tiers)
    '--acrylic-tint': acrylicTint,
    '--acrylic-fallback': 'var(--closure-custom-surface)',
    '--material-sim-base': 'var(--closure-custom-surface)',

    // Foreground & contrast hierarchy
    '--on-surface': 'var(--closure-custom-ink)',
    '--on-surface-variant':
      'color-mix(in oklch, var(--closure-custom-ink) 74%, var(--closure-custom-surface))',
    '--outline':
      'color-mix(in oklch, var(--closure-custom-ink) 52%, var(--closure-custom-surface))',
    '--primary': 'var(--closure-custom-ink)',
    '--input-text': 'var(--closure-custom-ink)',
    '--input-placeholder':
      'color-mix(in oklch, var(--closure-custom-ink) 64%, var(--closure-custom-surface))',
    '--chip-text':
      'color-mix(in oklch, var(--closure-custom-ink) 78%, var(--closure-custom-surface))',

    // Accent & interactive states (hover / active / subtle)
    '--accent': 'var(--closure-custom-accent)',
    '--accent-strong': safeAccentText.color,
    '--accent-soft': 'color-mix(in oklch, var(--closure-custom-accent) 18%, transparent)',
    '--accent-2':
      'color-mix(in oklch, var(--closure-custom-accent) 72%, var(--closure-custom-ink))',
    '--on-accent': onAccent,
    '--input-border-focus': 'var(--closure-custom-accent)',
    '--active-indicator': 'color-mix(in oklch, var(--closure-custom-accent) 15%, transparent)',
    '--notice-bg': 'color-mix(in oklch, var(--closure-custom-accent) 10%, transparent)',
    '--hover-overlay': 'color-mix(in oklch, var(--closure-custom-ink) 7%, transparent)',
    '--menu-item-hover': 'color-mix(in oklch, var(--closure-custom-ink) 9%, transparent)',
    '--file-item-hover': 'color-mix(in oklch, var(--closure-custom-ink) 7%, transparent)',

    // Borders & strokes
    '--border-default': 'color-mix(in oklch, var(--closure-custom-ink) 20%, transparent)',
    '--border-subtle': 'color-mix(in oklch, var(--closure-custom-ink) 11%, transparent)',
    '--border-faint': 'color-mix(in oklch, var(--closure-custom-ink) 6%, transparent)',
    '--outline-variant': 'color-mix(in oklch, var(--closure-custom-ink) 20%, transparent)',
    '--layer-stroke': 'color-mix(in oklch, var(--closure-custom-ink) 12%, transparent)',
    '--card-border': 'color-mix(in oklch, var(--closure-custom-ink) 16%, transparent)',
    '--input-border': 'color-mix(in oklch, var(--closure-custom-ink) 20%, transparent)',
  };

  return {
    mode,
    accent,
    surface,
    ink: safeInk.color,
    accentStrong: safeAccentText.color,
    onAccent,
    inkContrast: Number(safeInk.ratio.toFixed(2)),
    inkAdjusted: safeInk.adjusted,
    accentContrast: Number(safeAccentText.ratio.toFixed(2)),
    cssVars,
  };
}

export function buildCustomFluentTheme(seed: CustomThemeSeed, baseTheme: Theme): Theme {
  if (!seed.enabled) return baseTheme;
  const d = deriveCustomThemeTokens(seed);
  const bg1 = d.surface;
  const bg2 = `color-mix(in oklch, ${d.surface} 95%, ${d.ink})`;
  const bg3 = `color-mix(in oklch, ${d.surface} 91%, ${d.ink})`;
  const bg4 = `color-mix(in oklch, ${d.surface} 86%, ${d.ink})`;
  const bg5 = `color-mix(in oklch, ${d.surface} 80%, ${d.ink})`;
  const brandHover = `color-mix(in oklch, ${d.accent} 86%, ${d.ink})`;
  const brandPressed = `color-mix(in oklch, ${d.accent} 76%, ${d.ink})`;

  return {
    ...baseTheme,
    colorNeutralBackground1: bg1,
    colorNeutralBackground1Hover: bg2,
    colorNeutralBackground1Pressed: bg4,
    colorNeutralBackground1Selected: bg3,
    colorNeutralBackground2: bg2,
    colorNeutralBackground2Hover: bg3,
    colorNeutralBackground2Pressed: bg4,
    colorNeutralBackground2Selected: bg3,
    colorNeutralBackground3: bg3,
    colorNeutralBackground4: bg4,
    colorNeutralBackground5: bg5,
    colorNeutralBackground6: bg1,
    colorNeutralBackgroundStatic: `color-mix(in oklch, ${d.surface} 90%, ${d.mode === 'dark' ? '#0b0d0c' : '#ffffff'})`,
    colorNeutralBackgroundInverted: d.ink,
    colorNeutralBackgroundDisabled: bg3,
    colorNeutralForeground1: d.ink,
    colorNeutralForeground1Hover: d.ink,
    colorNeutralForeground1Pressed: d.ink,
    colorNeutralForeground1Selected: d.ink,
    colorNeutralForeground2: `color-mix(in oklch, ${d.ink} 74%, ${d.surface})`,
    colorNeutralForeground2Hover: d.ink,
    colorNeutralForeground2Pressed: d.ink,
    colorNeutralForeground2Selected: d.ink,
    colorNeutralForeground3: `color-mix(in oklch, ${d.ink} 68%, ${d.surface})`,
    colorNeutralForegroundInverted: d.surface,
    colorNeutralForegroundOnBrand: d.onAccent,
    colorNeutralStroke1: `color-mix(in oklch, ${d.ink} 20%, transparent)`,
    colorNeutralStroke2: `color-mix(in oklch, ${d.ink} 11%, transparent)`,
    colorNeutralStrokeAccessible: `color-mix(in oklch, ${d.ink} 52%, ${d.surface})`,
    colorStrokeFocus1: d.surface,
    colorStrokeFocus2: d.accent,
    colorBrandBackground: d.accent,
    colorBrandBackgroundHover: brandHover,
    colorBrandBackgroundPressed: brandPressed,
    colorBrandBackgroundSelected: d.accent,
    colorBrandBackground2: `color-mix(in oklch, ${d.accent} 16%, ${d.surface})`,
    colorBrandForeground1: d.accentStrong,
    colorBrandForeground2: d.accentStrong,
    colorBrandForegroundLink: d.accentStrong,
    colorBrandForegroundLinkHover: d.ink,
    colorBrandForegroundLinkPressed: d.ink,
    colorBrandForegroundLinkSelected: d.accentStrong,
    colorBrandStroke1: d.accentStrong,
    colorBrandStroke2: d.accent,
    colorCompoundBrandBackground: d.accent,
    colorCompoundBrandBackgroundHover: brandHover,
    colorCompoundBrandBackgroundPressed: brandPressed,
    colorCompoundBrandForeground1: d.accentStrong,
    colorCompoundBrandForeground1Hover: d.accent,
    colorCompoundBrandForeground1Pressed: brandPressed,
    colorCompoundBrandStroke: d.accent,
    colorCompoundBrandStrokeHover: brandHover,
    colorCompoundBrandStrokePressed: brandPressed,
  };
}

const MANAGED_CSS_KEYS = Object.keys(deriveCustomThemeTokens(DEFAULT_CUSTOM_THEME_SEED).cssVars);

export function applyCustomThemeToDocument(root: HTMLElement, seed: CustomThemeSeed): void {
  if (!seed.enabled) {
    if (root.dataset.customTheme) delete root.dataset.customTheme;
    for (const key of MANAGED_CSS_KEYS) {
      root.style.removeProperty(key);
    }
    root.style.removeProperty('color-scheme');
    if ('colorScheme' in root.style && root.style.colorScheme) {
      root.style.colorScheme = '';
    }
    return;
  }
  const derived = deriveCustomThemeTokens(seed);
  if (root.dataset.customTheme !== 'on') root.dataset.customTheme = 'on';
  for (const [key, value] of Object.entries(derived.cssVars)) {
    if (root.style.getPropertyValue(key) !== value) {
      root.style.setProperty(key, value);
    }
  }
  if (root.style.getPropertyValue('color-scheme') !== derived.mode) {
    root.style.setProperty('color-scheme', derived.mode);
  }
  if ('colorScheme' in root.style && root.style.colorScheme !== derived.mode) {
    root.style.colorScheme = derived.mode;
  }
}

// ── Reactive preferences IPC + anti-flicker typed-storage store (zero bare localStorage) ──

function validateSeed(raw: unknown): CustomThemeSeed | null {
  return normalizeCustomThemePreference(raw) ?? null;
}

function isSameSeed(a: CustomThemeSeed, b: CustomThemeSeed): boolean {
  return (
    a.enabled === b.enabled && a.accent === b.accent && a.surface === b.surface && a.ink === b.ink
  );
}

function hasCustomizedSeed(seed: CustomThemeSeed): boolean {
  return (
    seed.enabled ||
    seed.accent !== DEFAULT_CUSTOM_THEME_SEED.accent ||
    seed.surface !== DEFAULT_CUSTOM_THEME_SEED.surface ||
    seed.ink !== DEFAULT_CUSTOM_THEME_SEED.ink
  );
}

function readStoredLocalSeed(): CustomThemeSeed | null {
  const raw = readTypedStorage(CUSTOM_THEME_STORAGE_KEY);
  if (!raw) return null;
  try {
    return validateSeed(JSON.parse(raw));
  } catch {
    return null;
  }
}

function canLoadPreferencesSafe(): boolean {
  return typeof window !== 'undefined' && canLoadPreferences();
}

function canSavePreferences(): boolean {
  return (
    typeof window !== 'undefined' &&
    hasDesktopMethod('settings', 'saveUserPreferences')
  );
}

let cachedSeed: CustomThemeSeed | null = null;
let seedMutationVersion = 0;
let inFlightHydration: Promise<CustomThemeSeed> | null = null;
let prefsWriteChain: Promise<unknown> = Promise.resolve();
let pendingPersistSeed: CustomThemeSeed | null = null;
let activePersistRun: Promise<boolean> | null = null;
let migratedLegacyFingerprint: string | null = null;
const seedListeners = new Set<() => void>();

function notifySeedListeners(): void {
  for (const listener of seedListeners) listener();
}

async function writeCustomThemeToPreferencesNow(
  seed: CustomThemeSeed,
  preloadedPrefs?: UserPreferencesConfig,
): Promise<boolean> {
  if (!canSavePreferences()) return false;
  const normalized = normalizeCustomThemePreference(seed) ?? DEFAULT_CUSTOM_THEME_SEED;
  let base: UserPreferencesConfig;
  if (preloadedPrefs && typeof preloadedPrefs === 'object') {
    if (preloadedPrefs.preferencesPresence === 'unavailable') return false;
    base = preloadedPrefs;
  } else if (canLoadPreferencesSafe()) {
    const loaded = await loadPreferences();
    if (loaded && typeof loaded === 'object') {
      if (loaded.preferencesPresence === 'unavailable') return false;
      base = loaded;
    } else {
      base = { ...DEFAULT_USER_PREFERENCES };
    }
  } else {
    base = { ...DEFAULT_USER_PREFERENCES };
  }
  await savePreferences({ ...base, customTheme: normalized });
  return true;
}

/**
 * Persists `customTheme` into `preferences.yaml` via the serialized read-modify-write chain
 * (preserving all unrelated user preferences and triggering shell `nativeTheme.themeSource` sync).
 * Gracefully degrades to no-op in non-Electron browser/test environments without preload bridge.
 */
export function persistCustomThemePreference(seed: CustomThemeSeed): Promise<boolean> {
  if (!canSavePreferences()) return Promise.resolve(false);
  pendingPersistSeed = normalizeCustomThemePreference(seed) ?? DEFAULT_CUSTOM_THEME_SEED;
  if (!activePersistRun) {
    const run: Promise<boolean> = prefsWriteChain.then(async () => {
      let ok = false;
      try {
        while (pendingPersistSeed) {
          const nextSeed = pendingPersistSeed;
          pendingPersistSeed = null;
          try {
            ok = await writeCustomThemeToPreferencesNow(nextSeed);
          } catch {
            ok = false;
          }
        }
      } finally {
        if (activePersistRun === run) activePersistRun = null;
      }
      return ok;
    });
    activePersistRun = run;
    prefsWriteChain = run.catch(() => undefined);
    return run;
  }
  return activePersistRun;
}

/**
 * Hydrates custom theme state from `preferences.yaml` on startup:
 * - Main process `preferences.customTheme` wins as source of truth and refreshes the anti-flicker localStorage cache.
 * - If main process has no `customTheme` yet while legacy `localStorage` holds an enabled/customized seed,
 *   performs a one-time migration back to `preferences.yaml` (which also syncs shell `nativeTheme.themeSource`).
 */
export function hydrateCustomThemeFromPreferences(): Promise<CustomThemeSeed> {
  if (inFlightHydration) return inFlightHydration;
  if (!canLoadPreferencesSafe()) return Promise.resolve(getCustomThemeSeed());
  const startVersion = seedMutationVersion;
  const taskRef: { current?: Promise<CustomThemeSeed> } = {};
  const task = (async (): Promise<CustomThemeSeed> => {
    try {
      const prefs = await loadPreferences();
      if (!prefs || typeof prefs !== 'object') return getCustomThemeSeed();
      if (seedMutationVersion !== startVersion) return getCustomThemeSeed();

      const remoteSeed = normalizeCustomThemePreference(prefs.customTheme);
      if (remoteSeed) {
        const prev = getCustomThemeSeed();
        cachedSeed = remoteSeed;
        writeTypedJsonStorage(CUSTOM_THEME_STORAGE_KEY, remoteSeed);
        if (!isSameSeed(prev, remoteSeed)) notifySeedListeners();
        return remoteSeed;
      }

      const legacyLocalSeed = readStoredLocalSeed();
      if (legacyLocalSeed && hasCustomizedSeed(legacyLocalSeed)) {
        const prev = getCustomThemeSeed();
        cachedSeed = legacyLocalSeed;
        if (!isSameSeed(prev, legacyLocalSeed)) notifySeedListeners();
        const fingerprint = JSON.stringify(legacyLocalSeed);
        if (
          migratedLegacyFingerprint !== fingerprint &&
          canSavePreferences() &&
          prefs.preferencesPresence !== 'unavailable'
        ) {
          migratedLegacyFingerprint = fingerprint;
          const migration = prefsWriteChain.then(async () => {
            if (seedMutationVersion !== startVersion) return false;
            try {
              const saved = await writeCustomThemeToPreferencesNow(legacyLocalSeed, prefs);
              if (!saved && migratedLegacyFingerprint === fingerprint)
                migratedLegacyFingerprint = null;
              return saved;
            } catch {
              if (migratedLegacyFingerprint === fingerprint) migratedLegacyFingerprint = null;
              return false;
            }
          });
          prefsWriteChain = migration.catch(() => undefined);
          await migration;
        }
        return legacyLocalSeed;
      }
      return getCustomThemeSeed();
    } catch {
      return getCustomThemeSeed();
    } finally {
      if (inFlightHydration === taskRef.current) inFlightHydration = null;
    }
  })();
  taskRef.current = task;
  inFlightHydration = task;
  return task;
}

export function getCustomThemeSeed(): CustomThemeSeed {
  if (!cachedSeed) {
    cachedSeed = readTypedJsonStorage<CustomThemeSeed>(
      CUSTOM_THEME_STORAGE_KEY,
      DEFAULT_CUSTOM_THEME_SEED,
      { validate: validateSeed },
    );
  }
  return cachedSeed;
}

export function setCustomThemeSeed(
  patch: Partial<CustomThemeSeed>,
  options?: { persist?: boolean },
): CustomThemeSeed {
  const current = getCustomThemeSeed();
  const next: CustomThemeSeed = {
    enabled: patch.enabled ?? current.enabled,
    accent: patch.accent ? normalizeHexColor(patch.accent, current.accent) : current.accent,
    surface: patch.surface ? normalizeHexColor(patch.surface, current.surface) : current.surface,
    ink: patch.ink ? normalizeHexColor(patch.ink, current.ink) : current.ink,
  };
  seedMutationVersion += 1;
  cachedSeed = next;
  writeTypedJsonStorage(CUSTOM_THEME_STORAGE_KEY, next);
  notifySeedListeners();
  if (options?.persist !== false) {
    void persistCustomThemePreference(next);
  }
  return next;
}

export function resetCustomThemeSeed(options?: { persist?: boolean }): CustomThemeSeed {
  seedMutationVersion += 1;
  cachedSeed = { ...DEFAULT_CUSTOM_THEME_SEED };
  removeTypedStorage(CUSTOM_THEME_STORAGE_KEY);
  notifySeedListeners();
  if (options?.persist !== false) {
    void persistCustomThemePreference(cachedSeed);
  }
  return cachedSeed;
}

export function subscribeCustomThemeSeed(listener: () => void): () => void {
  seedListeners.add(listener);
  return () => seedListeners.delete(listener);
}

export async function flushCustomThemePersistenceForTest(): Promise<void> {
  await inFlightHydration?.catch(() => undefined);
  await prefsWriteChain.catch(() => undefined);
}

export function _resetCustomThemeCacheForTest(): void {
  cachedSeed = null;
  seedMutationVersion += 1;
  inFlightHydration = null;
  pendingPersistSeed = null;
  activePersistRun = null;
  migratedLegacyFingerprint = null;
  prefsWriteChain = Promise.resolve();
  notifySeedListeners();
}
