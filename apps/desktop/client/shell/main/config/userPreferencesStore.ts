import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import {
  AGY_ACP_CONSERVATIVE_CONCURRENCY_DEFAULT,
  AGY_ACP_QUOTA_SAVER_DEFAULT,
  ANIMATION_EFFECTS_DEFAULT,
  DEFAULT_USER_PREFERENCES,
  SHOW_PORTRAITS_DEFAULT,
  SHOW_TRAY_ICON_DEFAULT,
  TRANSPARENCY_EFFECTS_DEFAULT,
  clampInterfaceScale,
  clampUsageRetentionDays,
  flatQuoted,
  isValidCloseBehavior,
  normalizeBooleanPreference,
  normalizeCloseBehavior,
  normalizePostWriteMode,
  normalizeStreamTextEffect,
  normalizeThemePalette,
  normalizeWindowMaterialPreference,
  onboardingProgressSchema,
  parseFlatYaml,
  stringifyFlatYaml,
  type FlatConfigValue,
  type ResearchNetConfig,
  type ResearchNetConfigView,
  type UserPreferencesConfig,
} from '@closure/shared-contracts';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import {
  readCustomThemeFromFlatYaml,
  shouldDropRetainedCustomThemeKey,
  writeCustomThemeToFlatYaml,
} from '@closure/shell-core/ipc/configCustomThemeHelper';
import { registerProxyConfigLoader } from '@closure/shell-core/core/hostNetPort';
import { getLogger } from '@closure/shell-core/logger';
import {
  DEFAULT_LOOPBACK_PROXY_BYPASS,
  buildChromiumProxyBypassRules,
} from '@closure/shell-core/net/proxyRules';
import {
  applyResearchProxyAt,
  readResearchNetConfigAt,
  readResearchNetConfigForViewAt,
  readStoredProxyPasswordAt,
  writeResearchNetConfigAt,
} from '@closure/shell-core/net/researchNetStore';
import { notifyAgyAcpQuotaPolicyChanged } from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpQuotaPolicy';
import { sanitizeWallpaperUrl } from '@closure/shell-core/wallpaperUrl';
import {
  getModelDir,
  getUserPreferencesPath,
} from '@closure/shell-core/config/configPathsAndSecrets';
import { rebindWallpaperUrlIfMoved } from './wallpaperAndFonts';

/* ── Research net proxy sidecar ── */

export const DEFAULT_PROXY_BYPASS = DEFAULT_LOOPBACK_PROXY_BYPASS;
export function resolveProxyBypassList(custom?: string): string {
  return buildChromiumProxyBypassRules(custom);
}
export function readResearchNetConfig(): ResearchNetConfig {
  return readResearchNetConfigAt(getModelDir());
}
export function readResearchNetConfigForView(): ResearchNetConfigView {
  return readResearchNetConfigForViewAt(getModelDir());
}
export function readStoredProxyPasswordInternal(): string | undefined {
  return readStoredProxyPasswordAt(getModelDir());
}
registerProxyConfigLoader(() => ({
  config: readResearchNetConfig(),
  password: readStoredProxyPasswordInternal(),
}));
export function applyResearchProxy(config: ResearchNetConfig, password?: string): void {
  applyResearchProxyAt(getModelDir(), config, password);
}
export function applyResearchProxyFromDisk(): void {
  applyResearchProxyAt(getModelDir(), readResearchNetConfigAt(getModelDir()));
}
export function writeResearchNetConfig(config: ResearchNetConfig): void {
  writeResearchNetConfigAt(getModelDir(), config);
}

/* ── User preferences ── */

function readOnboardingProgress(raw: unknown): UserPreferencesConfig['onboarding'] {
  if (raw === undefined) return undefined;
  try {
    return onboardingProgressSchema.parse(typeof raw === 'string' ? JSON.parse(raw) : raw);
  } catch {
    getLogger().warn('preferences: invalid onboarding progress; existing preferences retained');
    return undefined;
  }
}

export function readUserPreferences(): UserPreferencesConfig {
  try {
    const p = getUserPreferencesPath();
    if (!existsSync(p)) return { ...DEFAULT_USER_PREFERENCES, preferencesPresence: 'absent' };
    const raw = parseFlatYaml(readFileSync(p, 'utf-8')) as Record<string, unknown>;
    return {
      preferencesPresence: 'present',
      onboarding: readOnboardingProgress(raw?.onboarding),
      theme: typeof raw?.theme === 'string' ? raw.theme : DEFAULT_USER_PREFERENCES.theme,
      locale: typeof raw?.locale === 'string' ? raw.locale : DEFAULT_USER_PREFERENCES.locale,
      autoCheckUpdates:
        typeof raw?.autoCheckUpdates === 'boolean'
          ? raw.autoCheckUpdates
          : DEFAULT_USER_PREFERENCES.autoCheckUpdates,
      updateManifestUrl:
        typeof raw?.updateManifestUrl === 'string' && raw.updateManifestUrl.length > 0
          ? raw.updateManifestUrl
          : undefined,
      readingFontFamily:
        typeof raw?.readingFontFamily === 'string' && raw.readingFontFamily.length > 0
          ? raw.readingFontFamily
          : undefined,
      readingFontWeight:
        typeof raw?.readingFontWeight === 'number'
          ? raw.readingFontWeight
          : DEFAULT_USER_PREFERENCES.readingFontWeight,
      readingFontScale:
        typeof raw?.readingFontScale === 'number'
          ? raw.readingFontScale
          : DEFAULT_USER_PREFERENCES.readingFontScale,
      paragraphIndent:
        typeof raw?.paragraphIndent === 'boolean'
          ? raw.paragraphIndent
          : DEFAULT_USER_PREFERENCES.paragraphIndent,
      showWordCount:
        typeof raw?.showWordCount === 'boolean'
          ? raw.showWordCount
          : DEFAULT_USER_PREFERENCES.showWordCount,
      autoSaveEnabled:
        typeof raw?.autoSaveEnabled === 'boolean'
          ? raw.autoSaveEnabled
          : DEFAULT_USER_PREFERENCES.autoSaveEnabled,
      autoSaveInterval:
        typeof raw?.autoSaveInterval === 'number'
          ? raw.autoSaveInterval
          : DEFAULT_USER_PREFERENCES.autoSaveInterval,
      spellCheck:
        typeof raw?.spellCheck === 'boolean' ? raw.spellCheck : DEFAULT_USER_PREFERENCES.spellCheck,
      wordCountGoal:
        typeof raw?.wordCountGoal === 'number'
          ? raw.wordCountGoal
          : DEFAULT_USER_PREFERENCES.wordCountGoal,
      editorLineHeight:
        typeof raw?.editorLineHeight === 'number'
          ? raw.editorLineHeight
          : DEFAULT_USER_PREFERENCES.editorLineHeight,
      contextCompaction: {
        redlinePercent:
          typeof raw?.['contextCompaction.redlinePercent'] === 'number' &&
          Number.isFinite(raw['contextCompaction.redlinePercent'])
            ? Math.min(100, Math.max(50, raw['contextCompaction.redlinePercent']))
            : DEFAULT_USER_PREFERENCES.contextCompaction!.redlinePercent,
      },
      wallpaperUrl: rebindWallpaperUrlIfMoved(sanitizeWallpaperUrl(raw?.wallpaperUrl)),
      wallpaperOpacity:
        typeof raw?.wallpaperOpacity === 'number' && Number.isFinite(raw.wallpaperOpacity)
          ? Math.min(1, Math.max(0.1, raw.wallpaperOpacity))
          : DEFAULT_USER_PREFERENCES.wallpaperOpacity,
      wallpaperFrostBlur:
        typeof raw?.wallpaperFrostBlur === 'number' && Number.isFinite(raw.wallpaperFrostBlur)
          ? Math.min(50, Math.max(0, Math.round(raw.wallpaperFrostBlur)))
          : raw?.wallpaperFrost === true
            ? 20
            : DEFAULT_USER_PREFERENCES.wallpaperFrostBlur,
      interfaceScale: clampInterfaceScale(raw?.interfaceScale),
      usageRetentionDays: clampUsageRetentionDays(raw?.usageRetentionDays),
      windowMaterial: normalizeWindowMaterialPreference(raw?.windowMaterial),
      themePalette: normalizeThemePalette(raw?.themePalette),
      transparencyEffects: normalizeBooleanPreference(
        raw?.transparencyEffects,
        TRANSPARENCY_EFFECTS_DEFAULT,
      ),
      animationEffects: normalizeBooleanPreference(
        raw?.animationEffects,
        ANIMATION_EFFECTS_DEFAULT,
      ),
      streamTextEffect: normalizeStreamTextEffect(raw?.streamTextEffect),
      showPortraits: normalizeBooleanPreference(raw?.showPortraits, SHOW_PORTRAITS_DEFAULT),
      customTheme: readCustomThemeFromFlatYaml(raw),
      closeBehavior: normalizeCloseBehavior(raw?.closeBehavior),
      showTrayIcon: normalizeBooleanPreference(raw?.showTrayIcon, SHOW_TRAY_ICON_DEFAULT),
      agyAcpQuotaSaver: normalizeBooleanPreference(
        raw?.agyAcpQuotaSaver,
        AGY_ACP_QUOTA_SAVER_DEFAULT,
      ),
      agyAcpConservativeConcurrency: normalizeBooleanPreference(
        raw?.agyAcpConservativeConcurrency,
        AGY_ACP_CONSERVATIVE_CONCURRENCY_DEFAULT,
      ),
      defaultPostWriteMode: normalizePostWriteMode(raw?.defaultPostWriteMode),
    };
  } catch {
    return { ...DEFAULT_USER_PREFERENCES, preferencesPresence: 'unavailable' };
  }
}

export function writeUserPreferences(config: UserPreferencesConfig): void {
  const onboarding =
    config.onboarding === undefined ? undefined : onboardingProgressSchema.parse(config.onboarding);
  const p = getUserPreferencesPath();
  const dir = path.dirname(p);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const flat: Record<string, FlatConfigValue> = {
    theme: config.theme,
    locale: config.locale,
    autoCheckUpdates: config.autoCheckUpdates ?? true,
  };
  if (config.updateManifestUrl) flat.updateManifestUrl = config.updateManifestUrl;
  if (config.readingFontFamily) flat.readingFontFamily = config.readingFontFamily;
  if (typeof config.readingFontWeight === 'number')
    flat.readingFontWeight = config.readingFontWeight;
  if (typeof config.readingFontScale === 'number') flat.readingFontScale = config.readingFontScale;
  if (typeof config.paragraphIndent === 'boolean') flat.paragraphIndent = config.paragraphIndent;
  if (typeof config.showWordCount === 'boolean') flat.showWordCount = config.showWordCount;
  if (typeof config.autoSaveEnabled === 'boolean') flat.autoSaveEnabled = config.autoSaveEnabled;
  if (typeof config.autoSaveInterval === 'number') flat.autoSaveInterval = config.autoSaveInterval;
  if (typeof config.spellCheck === 'boolean') flat.spellCheck = config.spellCheck;
  if (typeof config.wordCountGoal === 'number') flat.wordCountGoal = config.wordCountGoal;
  if (typeof config.editorLineHeight === 'number') flat.editorLineHeight = config.editorLineHeight;
  if (config.contextCompaction && typeof config.contextCompaction.redlinePercent === 'number') {
    flat['contextCompaction.redlinePercent'] = config.contextCompaction.redlinePercent;
  }
  const safeWallpaperUrl = sanitizeWallpaperUrl(config.wallpaperUrl);
  if (safeWallpaperUrl) flat.wallpaperUrl = safeWallpaperUrl;
  if (typeof config.wallpaperOpacity === 'number' && Number.isFinite(config.wallpaperOpacity)) {
    flat.wallpaperOpacity = Math.min(1, Math.max(0.1, config.wallpaperOpacity));
  }
  if (typeof config.wallpaperFrostBlur === 'number' && Number.isFinite(config.wallpaperFrostBlur)) {
    flat.wallpaperFrostBlur = Math.min(50, Math.max(0, Math.round(config.wallpaperFrostBlur)));
  }
  if (typeof config.interfaceScale === 'number' && Number.isFinite(config.interfaceScale)) {
    flat.interfaceScale = clampInterfaceScale(config.interfaceScale);
  }
  if (typeof config.usageRetentionDays === 'number' && Number.isFinite(config.usageRetentionDays)) {
    flat.usageRetentionDays = clampUsageRetentionDays(config.usageRetentionDays);
  }
  if (config.windowMaterial !== undefined) {
    flat.windowMaterial = normalizeWindowMaterialPreference(config.windowMaterial);
  }
  if (config.themePalette !== undefined)
    flat.themePalette = normalizeThemePalette(config.themePalette);
  if (typeof config.transparencyEffects === 'boolean')
    flat.transparencyEffects = config.transparencyEffects;
  if (typeof config.animationEffects === 'boolean') flat.animationEffects = config.animationEffects;
  if (config.streamTextEffect !== undefined) {
    flat.streamTextEffect = normalizeStreamTextEffect(config.streamTextEffect);
  }
  if (typeof config.showPortraits === 'boolean') flat.showPortraits = config.showPortraits;
  if (config.closeBehavior !== undefined) {
    if (!isValidCloseBehavior(config.closeBehavior))
      throw new Error('preferences-invalid:closeBehavior');
    flat.closeBehavior = config.closeBehavior;
  }
  if (config.showTrayIcon !== undefined) {
    if (typeof config.showTrayIcon !== 'boolean')
      throw new Error('preferences-invalid:showTrayIcon');
    flat.showTrayIcon = config.showTrayIcon;
  }
  if (config.agyAcpQuotaSaver !== undefined) {
    if (typeof config.agyAcpQuotaSaver !== 'boolean')
      throw new Error('preferences-invalid:agyAcpQuotaSaver');
    flat.agyAcpQuotaSaver = config.agyAcpQuotaSaver;
  }
  if (config.agyAcpConservativeConcurrency !== undefined) {
    if (typeof config.agyAcpConservativeConcurrency !== 'boolean')
      throw new Error('preferences-invalid:agyAcpConservativeConcurrency');
    flat.agyAcpConservativeConcurrency = config.agyAcpConservativeConcurrency;
  }
  if (config.defaultPostWriteMode !== undefined) {
    if (
      config.defaultPostWriteMode !== 'full_5axis' &&
      config.defaultPostWriteMode !== 'compact_budgeted'
    ) {
      throw new Error('preferences-invalid:defaultPostWriteMode');
    }
    flat.defaultPostWriteMode = config.defaultPostWriteMode;
  }
  writeCustomThemeToFlatYaml(flat, config.customTheme);
  if (onboarding) flat.onboarding = JSON.stringify(onboarding);
  if (existsSync(p)) {
    const previous = parseFlatYaml(readFileSync(p, 'utf-8'));
    if (
      config.usageRetentionDays === undefined &&
      typeof previous.usageRetentionDays === 'number' &&
      Number.isFinite(previous.usageRetentionDays)
    )
      flat.usageRetentionDays = clampUsageRetentionDays(previous.usageRetentionDays);
    if (config.closeBehavior === undefined && isValidCloseBehavior(previous.closeBehavior))
      flat.closeBehavior = previous.closeBehavior;
    if (config.showTrayIcon === undefined && typeof previous.showTrayIcon === 'boolean')
      flat.showTrayIcon = previous.showTrayIcon;
    if (config.agyAcpQuotaSaver === undefined && typeof previous.agyAcpQuotaSaver === 'boolean')
      flat.agyAcpQuotaSaver = previous.agyAcpQuotaSaver;
    if (
      config.agyAcpConservativeConcurrency === undefined &&
      typeof previous.agyAcpConservativeConcurrency === 'boolean'
    )
      flat.agyAcpConservativeConcurrency = previous.agyAcpConservativeConcurrency;
    if (
      config.defaultPostWriteMode === undefined &&
      (previous.defaultPostWriteMode === 'full_5axis' ||
        previous.defaultPostWriteMode === 'compact_budgeted')
    )
      flat.defaultPostWriteMode = previous.defaultPostWriteMode;
    if (config.onboarding === undefined && previous.onboarding !== undefined)
      flat.onboarding =
        typeof previous.onboarding === 'string'
          ? flatQuoted(previous.onboarding)
          : previous.onboarding;
    for (const [key, value] of Object.entries(previous)) {
      if (
        !(key in flat) &&
        !Object.hasOwn(config, key) &&
        !shouldDropRetainedCustomThemeKey(key, config) &&
        !Object.hasOwn(DEFAULT_USER_PREFERENCES, key) &&
        ![
          'updateManifestUrl',
          'readingFontFamily',
          'wallpaperUrl',
          'wallpaperFrost',
          'contextCompaction.redlinePercent',
          'preferencesPresence',
          'budgetSoftCny',
          'budgetHardCny',
        ].includes(key)
      ) {
        flat[key] = typeof value === 'string' ? flatQuoted(value) : value;
      }
    }
  }
  atomicWriteFileSync(p, stringifyFlatYaml(flat), 'utf-8');
}

let userPreferencesChangedListener:
  | ((next: UserPreferencesConfig, prev: UserPreferencesConfig) => void)
  | undefined;
export function setUserPreferencesChangedListener(
  listener: ((next: UserPreferencesConfig, prev: UserPreferencesConfig) => void) | undefined,
): void {
  userPreferencesChangedListener = listener;
}
export function notifyUserPreferencesChanged(
  next: UserPreferencesConfig,
  prev: UserPreferencesConfig,
): void {
  if (!userPreferencesChangedListener) return;
  try {
    userPreferencesChangedListener(next, prev);
  } catch (err) {
    getLogger().warn(
      { err: err instanceof Error ? err.message : String(err) },
      'user preferences observer failed (non-fatal)',
    );
  }
}
export function updateUserPreferencesFromMain(
  patch: Partial<UserPreferencesConfig>,
): UserPreferencesConfig {
  const prev = readUserPreferences();
  writeUserPreferences({ ...prev, ...patch });
  const next = readUserPreferences();
  if (
    next.agyAcpQuotaSaver !== prev.agyAcpQuotaSaver ||
    next.agyAcpConservativeConcurrency !== prev.agyAcpConservativeConcurrency
  ) {
    notifyAgyAcpQuotaPolicyChanged();
  }
  notifyUserPreferencesChanged(next, prev);
  return next;
}
export function readUserPreferencesFromDisk(): UserPreferencesConfig {
  return readUserPreferences();
}
