import type { CustomThemePreference } from './custom-theme';
import type { OnboardingProgress, PreferencesPresence } from './onboarding';
import type { CloseBehavior } from './windowTray';

export {
  CUSTOM_THEME_DARK_LUMINANCE_THRESHOLD,
  CUSTOM_THEME_DEFAULT,
  computeCustomThemeRelativeLuminance,
  normalizeCustomThemeHex,
  normalizeCustomThemePreference,
  resolveCustomThemeEffectiveMode,
  type CustomThemePreference,
} from './custom-theme';

export type WindowMaterialPreference =
  | 'auto'
  | 'mica'
  | 'mica-alt'
  | 'acrylic'
  | 'vibrancy-window'
  | 'vibrancy-sidebar'
  | 'vibrancy-hud'
  | 'simulated'
  | 'none';
export type EffectiveWindowMaterial =
  'mica' | 'mica-alt' | 'acrylic' | 'vibrancy' | 'simulated' | 'none';
export type ThemePaletteId = 'serene' | 'sakura' | 'skyline';
export type StreamTextEffect = 'glow' | 'ink' | 'stardust' | 'none';
export const POST_WRITE_MODES = ['full_5axis', 'compact_budgeted'] as const;
export type PostWriteModePreference = (typeof POST_WRITE_MODES)[number];
export const DEFAULT_POST_WRITE_MODE: PostWriteModePreference = 'full_5axis';

export type WindowMaterialState = {
  platform: string;
  options: WindowMaterialPreference[];
  effective: EffectiveWindowMaterial;
  systemReducedTransparency: boolean;
};

export type UserPreferencesConfig = {
  onboarding?: OnboardingProgress;
  preferencesPresence?: PreferencesPresence;
  theme: string;
  locale: string;
  autoCheckUpdates?: boolean;
  updateManifestUrl?: string;
  readingFontFamily?: string;
  readingFontWeight?: number;
  readingFontScale?: number;
  paragraphIndent?: boolean;
  showWordCount?: boolean;
  autoSaveEnabled?: boolean;
  autoSaveInterval?: number;
  spellCheck?: boolean;
  wordCountGoal?: number;
  editorLineHeight?: number;
  wallpaperUrl?: string;
  wallpaperOpacity?: number;
  wallpaperFrostBlur?: number;
  contextCompaction?: { redlinePercent: number };
  interfaceScale?: number;
  usageRetentionDays?: number;
  budgetSoftCny?: number;
  budgetHardCny?: number;
  windowMaterial?: WindowMaterialPreference;
  themePalette?: ThemePaletteId;
  transparencyEffects?: boolean;
  animationEffects?: boolean;
  streamTextEffect?: StreamTextEffect;
  showPortraits?: boolean;
  customTheme?: CustomThemePreference;
  closeBehavior?: CloseBehavior;
  showTrayIcon?: boolean;
  agyAcpQuotaSaver?: boolean;
  agyAcpConservativeConcurrency?: boolean;
  defaultPostWriteMode?: PostWriteModePreference;
};

export const WINDOW_MATERIAL_PREFERENCES: readonly WindowMaterialPreference[] = [
  'auto',
  'mica',
  'mica-alt',
  'acrylic',
  'vibrancy-window',
  'vibrancy-sidebar',
  'vibrancy-hud',
  'simulated',
  'none',
];
export const THEME_PALETTE_IDS: readonly ThemePaletteId[] = ['serene', 'sakura', 'skyline'];
export const STREAM_TEXT_EFFECTS: readonly StreamTextEffect[] = ['glow', 'ink', 'stardust', 'none'];

export const WINDOW_MATERIAL_DEFAULT: WindowMaterialPreference = 'auto';
export const THEME_PALETTE_DEFAULT: ThemePaletteId = 'sakura';
export const STREAM_TEXT_EFFECT_DEFAULT: StreamTextEffect = 'glow';
export const TRANSPARENCY_EFFECTS_DEFAULT = true;
export const ANIMATION_EFFECTS_DEFAULT = true;
export const SHOW_PORTRAITS_DEFAULT = true;

export function normalizeWindowMaterialPreference(value: unknown): WindowMaterialPreference {
  return typeof value === 'string' &&
    (WINDOW_MATERIAL_PREFERENCES as readonly string[]).includes(value)
    ? (value as WindowMaterialPreference)
    : WINDOW_MATERIAL_DEFAULT;
}

export function normalizeThemePalette(value: unknown): ThemePaletteId {
  return typeof value === 'string' && (THEME_PALETTE_IDS as readonly string[]).includes(value)
    ? (value as ThemePaletteId)
    : THEME_PALETTE_DEFAULT;
}

export function normalizeStreamTextEffect(value: unknown): StreamTextEffect {
  return typeof value === 'string' && (STREAM_TEXT_EFFECTS as readonly string[]).includes(value)
    ? (value as StreamTextEffect)
    : STREAM_TEXT_EFFECT_DEFAULT;
}

export function normalizePostWriteMode(value: unknown): PostWriteModePreference {
  return value === 'compact_budgeted' || value === 'full_5axis' ? value : DEFAULT_POST_WRITE_MODE;
}

export function normalizeBooleanPreference(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

export const INTERFACE_SCALE_PRESETS = [0.85, 1, 1.15, 1.3] as const;
export const INTERFACE_SCALE_MIN = INTERFACE_SCALE_PRESETS[0];
export const INTERFACE_SCALE_MAX = INTERFACE_SCALE_PRESETS[INTERFACE_SCALE_PRESETS.length - 1];
export const INTERFACE_SCALE_DEFAULT: number = INTERFACE_SCALE_PRESETS[1];

export const USAGE_RETENTION_DAYS_DEFAULT: number = 90;
export const USAGE_RETENTION_DAYS_MIN = 7;
export const USAGE_RETENTION_DAYS_MAX = 730;

export function clampUsageRetentionDays(value: unknown): number {
  if (!Number.isFinite(value as number)) return USAGE_RETENTION_DAYS_DEFAULT;
  return Math.min(USAGE_RETENTION_DAYS_MAX, Math.max(USAGE_RETENTION_DAYS_MIN, value as number));
}

export const BUDGET_CNY_MAX = 1_000_000;

export function clampBudgetCny(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return undefined;
  return Math.min(BUDGET_CNY_MAX, value);
}

export type BudgetCapsPair = {
  softCny?: number;
  hardCny?: number;
  softClampedToHard: boolean;
};

export function normalizeBudgetCaps(softCny: unknown, hardCny: unknown): BudgetCapsPair {
  const hard = clampBudgetCny(hardCny);
  const soft = clampBudgetCny(softCny);
  if (soft !== undefined && hard !== undefined && soft > hard) {
    return { softCny: hard, hardCny: hard, softClampedToHard: true };
  }
  return { softCny: soft, hardCny: hard, softClampedToHard: false };
}

export function validateBudgetCapsForSave(softCny: unknown, hardCny: unknown): string | null {
  const soft = clampBudgetCny(softCny);
  const hard = clampBudgetCny(hardCny);
  if (soft !== undefined && hard !== undefined && soft > hard) {
    return `软线金额（¥${soft}）须不大于硬线金额（¥${hard}）`;
  }
  return null;
}

export const DEFAULT_USER_PREFERENCES: UserPreferencesConfig = {
  theme: 'system',
  locale: 'system',
  autoCheckUpdates: true,
  readingFontWeight: 400,
  readingFontScale: 1,
  paragraphIndent: true,
  showWordCount: true,
  autoSaveEnabled: true,
  autoSaveInterval: 1500,
  spellCheck: false,
  wordCountGoal: 0,
  editorLineHeight: 1.75,
  wallpaperOpacity: 1,
  wallpaperFrostBlur: 0,
  contextCompaction: { redlinePercent: 95 },
  interfaceScale: INTERFACE_SCALE_DEFAULT,
  usageRetentionDays: USAGE_RETENTION_DAYS_DEFAULT,
  windowMaterial: WINDOW_MATERIAL_DEFAULT,
  themePalette: THEME_PALETTE_DEFAULT,
  transparencyEffects: TRANSPARENCY_EFFECTS_DEFAULT,
  animationEffects: ANIMATION_EFFECTS_DEFAULT,
  streamTextEffect: STREAM_TEXT_EFFECT_DEFAULT,
  showPortraits: SHOW_PORTRAITS_DEFAULT,
  closeBehavior: 'ask',
  showTrayIcon: true,
  agyAcpQuotaSaver: false,
  agyAcpConservativeConcurrency: false,
  defaultPostWriteMode: DEFAULT_POST_WRITE_MODE,
};

export function clampInterfaceScale(value: unknown): number {
  if (!Number.isFinite(value as number)) return INTERFACE_SCALE_DEFAULT;
  return Math.min(INTERFACE_SCALE_MAX, Math.max(INTERFACE_SCALE_MIN, value as number));
}
