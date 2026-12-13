import type { StateCreator } from 'zustand';
import type { ThemeSetting, LocaleSetting } from './types';
import { isLocaleLoaded, loadLocale } from '../i18n/useI18n';
import type {
  CloseBehavior,
  GuideSectionId,
  ModelConfig,
  OnboardingModalMode,
  OnboardingProgress,
  PreferencesPresence,
  StreamTextEffect,
  ThemePaletteId,
  UserPreferencesConfig,
  WindowMaterialPreference,
} from '@closure/shared-contracts';
import {
  AGY_ACP_CONSERVATIVE_CONCURRENCY_DEFAULT,
  AGY_ACP_QUOTA_SAVER_DEFAULT,
  ANIMATION_EFFECTS_DEFAULT,
  CLOSE_BEHAVIOR_DEFAULT,
  DEFAULT_USER_PREFERENCES,
  ONBOARDING_V3_VERSION,
  SHOW_PORTRAITS_DEFAULT,
  SHOW_TRAY_ICON_DEFAULT,
  STREAM_TEXT_EFFECT_DEFAULT,
  THEME_PALETTE_DEFAULT,
  TRANSPARENCY_EFFECTS_DEFAULT,
  WINDOW_MATERIAL_DEFAULT,
  buildCompletedOnboardingProgress,
  buildSkippedOnboardingProgress,
  buildWhatsNewSeenProgress,
  clampInterfaceScale,
  clampUsageRetentionDays,
  normalizeBooleanPreference,
  normalizeCloseBehavior,
  normalizeStreamTextEffect,
  normalizeThemePalette,
  normalizeWindowMaterialPreference,
  resolveAutoOnboardingModalMode,
} from '@closure/shared-contracts';
import { injectImportedFonts } from '../components/settings/fonts';
import { readSavedCodexModelConfig } from '../api/codexLogin';
import {
  canLoadPreferences,
  loadPreferences,
  savePreferences,
  saveUserPreferencesSnapshot,
} from '../api/preferences';
import { onUsageRetentionDaysSaved } from '../api/usagePanel';
import {
  listImportedFonts,
  readAppVersion,
  readModelConfig,
  saveModelConfig,
} from '../api/settings';
import { hasUserConfiguredModelKeys } from '../model/antigravityAutoProvisionState';
import { sanitizeWallpaperUrl } from '../utils/wallpaperUrl';
import { readTypedStorage, STORAGE_KEYS, writeTypedStorage } from './storage';
import {
  DEFAULT_INTERFACE_SCALE,
  DEFAULT_MODEL_CONFIG,
  DEFAULT_READING_FONT_FAMILY,
  DEFAULT_READING_FONT_SCALE,
  DEFAULT_READING_FONT_WEIGHT,
  DEFAULT_REDLINE_PERCENT,
  DEFAULT_WALLPAPER_FROST_BLUR,
  DEFAULT_WALLPAPER_OPACITY,
  DEFAULT_WALLPAPER_URL,
  GUIDE_OPENED_EVENT,
  applyEditorLineHeight,
  applyParagraphIndent,
  applyReadingFont,
  applyWallpaper,
  clampRedlinePercent,
  clampWallpaperFrostBlur,
  clampWallpaperOpacity,
  isOnboardingModalMode,
  isRealUserProject,
  notifyGuideOpened,
  registerGuideOpenListener,
  resolveLocale,
  type WallpaperLoadStatus,
} from './settingsPreferencesHelpers';

export {
  GUIDE_OPENED_EVENT,
  isRealUserProject,
  registerGuideOpenListener,
  type WallpaperLoadStatus,
};

export type SettingsSlice = {
  onboarding?: OnboardingProgress;
  preferencesPresence: PreferencesPresence;
  preferencesReadState: 'loading' | 'available' | 'unavailable';
  persistOnboarding: (progress: OnboardingProgress) => Promise<void>;
  guideOpen: boolean;
  guideSection: GuideSectionId;
  onboardingModalMode: OnboardingModalMode;
  openGuide: (
    sectionOrMode?: GuideSectionId | OnboardingModalMode,
    mode?: OnboardingModalMode,
  ) => void;
  openWhatsNewGuide: () => void;
  reopenFullOnboarding: (section?: GuideSectionId) => void;
  dismissWhatsNewGuide: () => Promise<void>;
  completeOnboarding: (wizardStep?: number) => Promise<void>;
  skipOnboarding: (wizardStep?: number) => Promise<void>;
  resolveAutoOnboardingMode: () => OnboardingModalMode | null;
  closeGuide: () => void;
  selectGuideSection: (section: GuideSectionId) => void;
  theme: ThemeSetting;
  setTheme: (theme: ThemeSetting) => void;
  locale: LocaleSetting;
  resolvedLocale: string;
  setLocale: (locale: LocaleSetting) => void;
  loadUserPreferences: () => Promise<void>;
  /** Persist the current preference snapshot. Use after mutating a preference
   *  owned by another slice (e.g. autoSaveEnabled in autoSaveSlice). */
  persistPreferences: () => void;
  modelConfig: ModelConfig;
  /** Only the backend selector supplies intent; ordinary full-config saves retain the saved backend. */
  setModelConfig: (config: ModelConfig, intent?: { embeddingBackend: true }) => Promise<void>;
  loadModelConfig: () => Promise<ModelConfig | undefined>;
  /** Reading font family for editor + agent panel body. '' = built-in default. */
  readingFontFamily: string;
  setReadingFontFamily: (value: string) => void;
  /** Reading font weight for editor + agent panel body. */
  readingFontWeight: number;
  setReadingFontWeight: (value: number) => void;
  /** Reading font scale multiplier for editor + agent panel body. */
  readingFontScale: number;
  setReadingFontScale: (value: number) => void;
  resetReadingPreferences: () => void;
  /** Application version, populated at bootstrap via preload. Empty until loaded. */
  appVersion: string;
  loadAppVersion: () => Promise<void>;
  /** Whether to silently check for updates on startup. */
  autoCheckUpdates: boolean;
  setAutoCheckUpdates: (value: boolean) => void;
  /** Default behavior when clicking the window close button. */
  closeBehavior: CloseBehavior;
  setCloseBehavior: (value: CloseBehavior) => void;
  /** In-memory sync when main process already persisted `closeBehavior` (e.g. close dialog remember). */
  syncCloseBehavior: (value: CloseBehavior) => void;
  /** Whether to keep the system tray icon visible. */
  showTrayIcon: boolean;
  setShowTrayIcon: (value: boolean) => void;

  // ── Writing settings ──
  paragraphIndent: boolean;
  setParagraphIndent: (value: boolean) => void;
  showWordCount: boolean;
  setShowWordCount: (value: boolean) => void;
  /** Auto-save debounce interval in ms. Consumed by useAutoSave. */
  autoSaveInterval: number;
  setAutoSaveInterval: (value: number) => void;
  /** Native browser spellcheck in the manuscript/code editors. */
  spellCheck: boolean;
  setSpellCheck: (value: boolean) => void;
  /** Target character count for the active document. 0 = no goal. */
  wordCountGoal: number;
  setWordCountGoal: (value: number) => void;

  // ── Appearance settings ──
  editorLineHeight: number;
  setEditorLineHeight: (value: number) => void;

  // ── App wallpaper（08-25 全窗口背景，壁纸式不分区）──
  /** Full-window wallpaper URL. '' = no wallpaper (layer not rendered). */
  wallpaperUrl: string;
  setWallpaperUrl: (value: string) => void;
  /** Runtime image load health (non-persisted): 'error' auto-revokes html[data-wallpaper]. */
  wallpaperLoadStatus: WallpaperLoadStatus;
  setWallpaperLoadStatus: (status: WallpaperLoadStatus) => void;
  /** Wallpaper image opacity 0.1–1. */
  wallpaperOpacity: number;
  setWallpaperOpacity: (value: number) => void;
  /** Immediate 0ms live preview update during slider drag without IPC disk write. */
  previewWallpaperOpacity: (value: number) => void;
  /** Optional frosted-glass blur on the wallpaper layer, 0–50px (0 = off; 08-29 滑杆化). */
  wallpaperFrostBlur: number;
  setWallpaperFrostBlur: (value: number) => void;
  /** Immediate 0ms live preview update during slider drag without IPC disk write. */
  previewWallpaperFrostBlur: (value: number) => void;

  // ── Global interface scale（08-26 structure-rebuild R8）──
  /**
   * Whole-app UI zoom (0.85–1.3 band; four presets in the settings UI). The
   * shell applies it via webContents.setZoomFactor — see DEFAULT_INTERFACE_SCALE
   * above for the split of duties.
   */
  interfaceScale: number;
  setInterfaceScale: (value: number) => void;

  // ── 窗口材质 / 主题预设 / 透明与动效 / 出字特效（09-29 UI 美化，design §2.3）──
  /**
   * 窗口材质偏好（shell 施加；实际生效值由 shell 经 window:get-material-state /
   * window:material-changed 回传，不在本 slice）。
   */
  windowMaterial: WindowMaterialPreference;
  setWindowMaterial: (value: WindowMaterialPreference) => void;
  /** 主题预设（与 theme 亮/暗/系统正交）。 */
  themePalette: ThemePaletteId;
  setThemePalette: (value: ThemePaletteId) => void;
  /** 透明效果总开关（false → 材质/Acrylic/玻璃退为不透明）。 */
  transparencyEffects: boolean;
  setTransparencyEffects: (value: boolean) => void;
  /** 动画效果开关（false → 新增动效即时化）。 */
  animationEffects: boolean;
  setAnimationEffects: (value: boolean) => void;
  /** 对话流式出字特效（R7）。 */
  streamTextEffect: StreamTextEffect;
  setStreamTextEffect: (value: StreamTextEffect) => void;
  /** 流式输出打字机闪烁光标与思考过程横条扫光开关。 */
  streamCursorBlink: boolean;
  setStreamCursorBlink: (value: boolean) => void;
  /** 用户打字渐显与缓动长方形光标开关（独立于 AI 流式出字，受动画总闸一票否决）。 */
  typingRevealEffect: boolean;
  setTypingRevealEffect: (value: boolean) => void;
  /** 显示可露希尔立绘（R12）。 */
  showPortraits: boolean;
  setShowPortraits: (value: boolean) => void;

  // ── Context compaction (thinking adapters task, design §3.2) ──
  /** 压缩红线（上下文窗口用量百分比，50–100）。未到红线不压缩（思考历史完整保留）。 */
  contextRedlinePercent: number;
  setContextRedlinePercent: (value: number) => void;
  /** 用量明细保留天数（未水合时为 undefined，避免覆盖盘面已有配置）。 */
  usageRetentionDays?: number;
  setUsageRetentionDays: (value: number) => void;
  /** 纯内存同步已落盘的 usageRetentionDays（不触发二次 saveUserPreferences IPC）。 */
  syncUsageRetentionDays: (value: number) => void;
  /** Antigravity CLI 省额度模式（1× 默认代理；默认 false，热生效无需重启）。 */
  agyAcpQuotaSaver: boolean;
  setAgyAcpQuotaSaver: (value: boolean) => void;
  /** Antigravity CLI 低并发省安全预审模式（默认 false，热生效无需重启）。 */
  agyAcpConservativeConcurrency: boolean;
  setAgyAcpConservativeConcurrency: (value: boolean) => void;
};

function buildPrefs(
  get: () => SettingsSlice,
  overrides: Partial<UserPreferencesConfig> = {},
): UserPreferencesConfig {
  // get() returns the full merged store at runtime; autoSaveEnabled lives in autoSaveSlice.
  const s = get() as SettingsSlice & { autoSaveEnabled: boolean };
  const base: UserPreferencesConfig = {
    theme: s.theme,
    locale: s.locale,
    autoCheckUpdates: s.autoCheckUpdates,
    closeBehavior: s.closeBehavior,
    showTrayIcon: s.showTrayIcon,
    agyAcpQuotaSaver: s.agyAcpQuotaSaver,
    agyAcpConservativeConcurrency: s.agyAcpConservativeConcurrency,
    readingFontWeight: s.readingFontWeight,
    readingFontScale: s.readingFontScale,
    paragraphIndent: s.paragraphIndent,
    showWordCount: s.showWordCount,
    autoSaveEnabled: s.autoSaveEnabled,
    autoSaveInterval: s.autoSaveInterval,
    spellCheck: s.spellCheck,
    wordCountGoal: s.wordCountGoal,
    editorLineHeight: s.editorLineHeight,
    // thinking adapters task：红线进 base 快照——**任何**偏好 setter 触发的整文件
    // 覆盖写都必须携带它，漏了会把他处保存把红线静默抹掉（sidecar 四处同步面同款坑）。
    contextCompaction: { redlinePercent: s.contextRedlinePercent },
    wallpaperOpacity: s.wallpaperOpacity,
    wallpaperFrostBlur: s.wallpaperFrostBlur,
    interfaceScale: s.interfaceScale,
    // 09-29 UI 美化：外观五键进 base 快照——整文件覆盖写不得抹掉他处设置的材质/预设。
    windowMaterial: s.windowMaterial,
    themePalette: s.themePalette,
    transparencyEffects: s.transparencyEffects,
    animationEffects: s.animationEffects,
    streamTextEffect: s.streamTextEffect,
    showPortraits: s.showPortraits,
  };
  if (s.onboarding !== undefined) base.onboarding = s.onboarding;
  if (s.usageRetentionDays !== undefined) base.usageRetentionDays = s.usageRetentionDays;
  if (s.readingFontFamily) base.readingFontFamily = s.readingFontFamily;
  if (s.wallpaperUrl) base.wallpaperUrl = s.wallpaperUrl;
  return { ...base, ...overrides };
}

export const createSettingsSlice: StateCreator<SettingsSlice, [], [], SettingsSlice> = (
  set,
  get,
) => {
  let modelConfigVersion = 0;
  let modelLoadVersion = 0;
  let localeSwitchVersion = 0;
  let pendingBackendSaves = 0;
  let savedEmbeddingBackend: ModelConfig['embeddingBackend'];
  let modelSaveTail: Promise<void> = Promise.resolve();
  onUsageRetentionDaysSaved((days) => {
    set({ usageRetentionDays: clampUsageRetentionDays(days) });
  });
  return {
    onboarding: undefined,
    preferencesPresence: 'unavailable',
    preferencesReadState: 'loading',
    guideOpen: false,
    guideSection: 'preferences',
    onboardingModalMode: 'full',
    openGuide: (sectionOrMode, mode) => {
      const resolvedMode: OnboardingModalMode = isOnboardingModalMode(sectionOrMode)
        ? sectionOrMode
        : (mode ?? 'full');
      const resolvedSection = isOnboardingModalMode(sectionOrMode) ? undefined : sectionOrMode;
      notifyGuideOpened(resolvedMode);
      set({
        guideOpen: true,
        onboardingModalMode: resolvedMode,
        ...(resolvedSection ? { guideSection: resolvedSection } : {}),
      });
    },
    openWhatsNewGuide: () => {
      notifyGuideOpened('whats-new');
      set({ guideOpen: true, onboardingModalMode: 'whats-new' });
    },
    reopenFullOnboarding: (section = 'preferences') => {
      notifyGuideOpened('full');
      set({ guideOpen: true, onboardingModalMode: 'full', guideSection: section });
    },
    async dismissWhatsNewGuide() {
      if (get().preferencesReadState === 'available') {
        const next = buildWhatsNewSeenProgress(get().onboarding, ONBOARDING_V3_VERSION);
        await get().persistOnboarding(next);
      }
      set({ guideOpen: false });
    },
    async completeOnboarding(wizardStep = 4) {
      if (get().preferencesReadState === 'available') {
        const next = buildCompletedOnboardingProgress(
          get().onboarding,
          wizardStep,
          ONBOARDING_V3_VERSION,
        );
        await get().persistOnboarding(next);
      }
      set({ guideOpen: false });
    },
    async skipOnboarding(wizardStep) {
      if (get().preferencesReadState === 'available') {
        const step = wizardStep ?? get().onboarding?.wizardStep ?? 1;
        const next = buildSkippedOnboardingProgress(get().onboarding, step, ONBOARDING_V3_VERSION);
        await get().persistOnboarding(next);
      }
      set({ guideOpen: false });
    },
    resolveAutoOnboardingMode: () => {
      const s = get() as SettingsSlice & {
        currentProject?: unknown;
        recentProjects?: readonly unknown[];
      };
      const hasExistingUserProject =
        isRealUserProject(s.currentProject) ||
        (Array.isArray(s.recentProjects) &&
          s.recentProjects.some((project) => isRealUserProject(project)));
      const hasUserConfiguredModels = hasUserConfiguredModelKeys(s.modelConfig);
      return resolveAutoOnboardingModalMode({
        onboarding: s.onboarding,
        preferencesPresence: s.preferencesPresence,
        preferencesReadState: s.preferencesReadState,
        hasConfiguredModels: hasUserConfiguredModels || hasExistingUserProject,
      });
    },
    closeGuide: () => set({ guideOpen: false }),
    selectGuideSection: (guideSection) => set({ guideSection }),
    async persistOnboarding(progress) {
      if (get().preferencesReadState !== 'available') throw new Error('preferences-unavailable');
      const before = get().onboarding;
      set({ onboarding: progress });
      try {
        await savePreferences(buildPrefs(get));
        // Presence records load provenance; do not reclassify first-use after its own save.
      } catch (error) {
        if (get().onboarding === progress) set({ onboarding: before });
        throw error;
      }
    },
    theme: DEFAULT_USER_PREFERENCES.theme as ThemeSetting,
    setTheme(theme) {
      set({ theme });
      saveUserPreferencesSnapshot(buildPrefs(get, { theme }));
    },

    locale: DEFAULT_USER_PREFERENCES.locale as LocaleSetting,
    resolvedLocale: resolveLocale(DEFAULT_USER_PREFERENCES.locale),
    setLocale(locale) {
      const nextResolved = resolveLocale(locale);
      const version = ++localeSwitchVersion;
      if (isLocaleLoaded(nextResolved)) {
        set({ locale, resolvedLocale: nextResolved });
        saveUserPreferencesSnapshot(buildPrefs(get, { locale }));
        return;
      }
      void loadLocale(nextResolved).finally(() => {
        if (version !== localeSwitchVersion) return;
        set({ locale, resolvedLocale: nextResolved });
        saveUserPreferencesSnapshot(buildPrefs(get, { locale }));
      });
    },
    async loadUserPreferences() {
      if (!canLoadPreferences()) {
        set({ preferencesReadState: 'unavailable' });
        return;
      }
      try {
        const config = await loadPreferences();
        const theme = config.theme as ThemeSetting;
        const locale = config.locale as LocaleSetting;
        const resolvedNextLocale = resolveLocale(locale);
        if (!isLocaleLoaded(resolvedNextLocale)) {
          await loadLocale(resolvedNextLocale).catch(() => null);
        }
        const readingFontFamily = config.readingFontFamily ?? DEFAULT_READING_FONT_FAMILY;
        const readingFontWeight = config.readingFontWeight ?? DEFAULT_READING_FONT_WEIGHT;
        const readingFontScale = config.readingFontScale ?? DEFAULT_READING_FONT_SCALE;
        const editorLineHeight = config.editorLineHeight ?? 1.75;
        const paragraphIndent = config.paragraphIndent ?? true;
        const wallpaperUrl = config.wallpaperUrl ?? DEFAULT_WALLPAPER_URL;
        const wallpaperOpacity = clampWallpaperOpacity(
          config.wallpaperOpacity ?? DEFAULT_WALLPAPER_OPACITY,
        );
        // R8：水合时防御性再钳（盘文件可被手改；shell 读路径已钳一次，双保险与红线同款）。
        const interfaceScale = clampInterfaceScale(
          config.interfaceScale ?? DEFAULT_INTERFACE_SCALE,
        );
        // 磨砂同款双保险：旧布尔键折算归一在 shell 读路径单点完成，这里只防手改新键。
        const wallpaperFrostBlur = clampWallpaperFrostBlur(
          config.wallpaperFrostBlur ?? DEFAULT_WALLPAPER_FROST_BLUR,
        );
        const wallpaperLoadStatus: WallpaperLoadStatus = sanitizeWallpaperUrl(wallpaperUrl)
          ? 'loading'
          : 'idle';
        applyReadingFont(readingFontFamily, readingFontWeight, readingFontScale);
        applyEditorLineHeight(editorLineHeight);
        applyParagraphIndent(paragraphIndent);
        applyWallpaper(wallpaperUrl, wallpaperFrostBlur, wallpaperLoadStatus);
        listImportedFonts()
          ?.then((fonts) => injectImportedFonts(fonts))
          .catch(() => {});
        set({
          onboarding: config.onboarding,
          preferencesPresence: config.preferencesPresence ?? 'unavailable',
          preferencesReadState:
            config.preferencesPresence === 'unavailable' ? 'unavailable' : 'available',
          theme,
          locale,
          resolvedLocale: resolveLocale(locale),
          autoCheckUpdates: config.autoCheckUpdates ?? true,
          closeBehavior: normalizeCloseBehavior(config.closeBehavior),
          showTrayIcon: normalizeBooleanPreference(config.showTrayIcon, SHOW_TRAY_ICON_DEFAULT),
          readingFontFamily,
          readingFontWeight,
          readingFontScale,
          paragraphIndent: config.paragraphIndent ?? true,
          showWordCount: config.showWordCount ?? true,
          autoSaveEnabled: config.autoSaveEnabled ?? true,
          autoSaveInterval: config.autoSaveInterval ?? DEFAULT_USER_PREFERENCES.autoSaveInterval,
          spellCheck: config.spellCheck ?? false,
          wordCountGoal: config.wordCountGoal ?? 0,
          editorLineHeight,
          // shell 读路径已钳 50–100；渲染层防御性再钳（盘文件可被手改）。
          contextRedlinePercent: clampRedlinePercent(
            config.contextCompaction?.redlinePercent ?? DEFAULT_REDLINE_PERCENT,
          ),
          wallpaperUrl,
          wallpaperLoadStatus,
          wallpaperOpacity,
          wallpaperFrostBlur,
          interfaceScale,
          usageRetentionDays:
            config.usageRetentionDays !== undefined
              ? clampUsageRetentionDays(config.usageRetentionDays)
              : undefined,
          // 09-29 UI 美化：外观五键防御性再归一（shell 读路径已归一一次，盘文件可被手改）。
          windowMaterial: normalizeWindowMaterialPreference(config.windowMaterial),
          themePalette: normalizeThemePalette(config.themePalette),
          transparencyEffects: normalizeBooleanPreference(
            config.transparencyEffects,
            TRANSPARENCY_EFFECTS_DEFAULT,
          ),
          animationEffects: normalizeBooleanPreference(
            config.animationEffects,
            ANIMATION_EFFECTS_DEFAULT,
          ),
          streamTextEffect: normalizeStreamTextEffect(config.streamTextEffect),
          showPortraits: normalizeBooleanPreference(config.showPortraits, SHOW_PORTRAITS_DEFAULT),
          agyAcpQuotaSaver: normalizeBooleanPreference(
            config.agyAcpQuotaSaver,
            AGY_ACP_QUOTA_SAVER_DEFAULT,
          ),
          agyAcpConservativeConcurrency: normalizeBooleanPreference(
            config.agyAcpConservativeConcurrency,
            AGY_ACP_CONSERVATIVE_CONCURRENCY_DEFAULT,
          ),
        } as Partial<SettingsSlice> & { autoSaveEnabled: boolean });
      } catch {
        set({ preferencesReadState: 'unavailable', preferencesPresence: 'unavailable' });
        // Keep defaults when preferences cannot be read.
      }
    },

    persistPreferences() {
      saveUserPreferencesSnapshot(buildPrefs(get));
    },

    modelConfig: { ...DEFAULT_MODEL_CONFIG },
    async setModelConfig(config, intent) {
      const before = get().modelConfig;
      const isBackendIntent = Boolean(intent?.embeddingBackend);
      const queuedBehindBackend = isBackendIntent || pendingBackendSaves > 0;
      if (pendingBackendSaves === 0) savedEmbeddingBackend = before.embeddingBackend;
      const version = ++modelConfigVersion;
      // Keep the caller identity when the confirmed backend needs no adjustment.
      // Role editors use this identity to roll back only their own failed save.
      const optimistic =
        config.embeddingBackend === before.embeddingBackend
          ? config
          : { ...config, embeddingBackend: before.embeddingBackend };
      // Cloud-role edits stay immediate; the backend choice waits for persistence.
      set({ modelConfig: optimistic });
      if (isBackendIntent) pendingBackendSaves++;
      let save: Promise<void>;
      if (!queuedBehindBackend) {
        const request = saveModelConfig(optimistic);
        save = Promise.resolve(request).then(() => {
          savedEmbeddingBackend = optimistic.embeddingBackend;
        });
      } else {
        save = modelSaveTail.then(async () => {
          // Unrelated editors may still hold the previous confirmed backend while a selection saves.
          const next = isBackendIntent
            ? config
            : config.embeddingBackend === savedEmbeddingBackend
              ? config
              : { ...config, embeddingBackend: savedEmbeddingBackend };
          const request = saveModelConfig(next);
          if (request) {
            await request;
            savedEmbeddingBackend = next.embeddingBackend;
          } else if (next.embeddingBackend !== before.embeddingBackend) {
            throw new Error('embedding-backend-save-unavailable');
          }
        });
      }
      // Keep invocation order on disk, including after a rejected save.
      modelSaveTail = Promise.all([modelSaveTail, save]).then(
        () => {},
        () => {},
      );
      try {
        await save;
        if (
          version === modelConfigVersion &&
          get().modelConfig.embeddingBackend !== savedEmbeddingBackend
        ) {
          set({ modelConfig: { ...get().modelConfig, embeddingBackend: savedEmbeddingBackend } });
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (
          /\bcodex-(?:login|dedicated|managed-auth)-[a-z0-9-]+\b/.test(message) &&
          version === modelConfigVersion &&
          get().modelConfig === optimistic
        ) {
          // Preserve the existing dedicated-login readback on publication refusal.
          let saved: ModelConfig =
            before.embeddingBackend === savedEmbeddingBackend
              ? before
              : { ...before, embeddingBackend: savedEmbeddingBackend };
          try {
            saved = (await readSavedCodexModelConfig()) ?? saved;
          } catch {
            /* Preserve the saved snapshot and original error. */
          }
          if (version === modelConfigVersion && get().modelConfig === optimistic) {
            savedEmbeddingBackend = saved.embeddingBackend;
            set({ modelConfig: saved });
          }
        } else if (
          version === modelConfigVersion &&
          get().modelConfig.embeddingBackend !== savedEmbeddingBackend
        ) {
          set({ modelConfig: { ...get().modelConfig, embeddingBackend: savedEmbeddingBackend } });
        }
        throw error;
      } finally {
        if (isBackendIntent) pendingBackendSaves--;
      }
    },
    async loadModelConfig() {
      const version = modelConfigVersion;
      const load = ++modelLoadVersion;
      const saving = pendingBackendSaves > 0;
      try {
        const request = readModelConfig();
        if (!request) return;
        const config = await request;
        if (
          saving ||
          pendingBackendSaves > 0 ||
          version !== modelConfigVersion ||
          load !== modelLoadVersion
        )
          return;
        ++modelConfigVersion;
        savedEmbeddingBackend = config.embeddingBackend;
        set({ modelConfig: config });
        return config;
      } catch {
        /* Keep the current snapshot when configuration cannot be read. */
      }
    },

    readingFontFamily: DEFAULT_READING_FONT_FAMILY,
    setReadingFontFamily(value) {
      const next = value.trim();
      applyReadingFont(next, get().readingFontWeight, get().readingFontScale);
      set({ readingFontFamily: next });
      saveUserPreferencesSnapshot(buildPrefs(get, { readingFontFamily: next || undefined }));
    },

    readingFontWeight: DEFAULT_READING_FONT_WEIGHT,
    setReadingFontWeight(value) {
      applyReadingFont(get().readingFontFamily, value, get().readingFontScale);
      set({ readingFontWeight: value });
      saveUserPreferencesSnapshot(buildPrefs(get, { readingFontWeight: value }));
    },

    readingFontScale: DEFAULT_READING_FONT_SCALE,
    setReadingFontScale(value) {
      applyReadingFont(get().readingFontFamily, get().readingFontWeight, value);
      set({ readingFontScale: value });
      saveUserPreferencesSnapshot(buildPrefs(get, { readingFontScale: value }));
    },
    resetReadingPreferences() {
      applyReadingFont(
        DEFAULT_READING_FONT_FAMILY,
        DEFAULT_READING_FONT_WEIGHT,
        DEFAULT_READING_FONT_SCALE,
      );
      applyEditorLineHeight(1.75);
      set({
        readingFontFamily: DEFAULT_READING_FONT_FAMILY,
        readingFontWeight: DEFAULT_READING_FONT_WEIGHT,
        readingFontScale: DEFAULT_READING_FONT_SCALE,
        editorLineHeight: 1.75,
      });
      saveUserPreferencesSnapshot(buildPrefs(get, { readingFontFamily: undefined }));
    },

    appVersion: '',
    async loadAppVersion() {
      try {
        const request = readAppVersion();
        if (!request) return;
        const version = await request;
        set({ appVersion: version });
      } catch {
        // Keep empty version.
      }
    },

    autoCheckUpdates: true,
    setAutoCheckUpdates(value) {
      set({ autoCheckUpdates: value });
      saveUserPreferencesSnapshot(buildPrefs(get, { autoCheckUpdates: value }));
    },
    closeBehavior: CLOSE_BEHAVIOR_DEFAULT,
    setCloseBehavior(value) {
      const next = normalizeCloseBehavior(value);
      set({ closeBehavior: next });
      saveUserPreferencesSnapshot(buildPrefs(get, { closeBehavior: next }));
    },
    syncCloseBehavior(value) {
      set({ closeBehavior: normalizeCloseBehavior(value) });
    },
    showTrayIcon: SHOW_TRAY_ICON_DEFAULT,
    setShowTrayIcon(value) {
      const next = normalizeBooleanPreference(value, SHOW_TRAY_ICON_DEFAULT);
      set({ showTrayIcon: next });
      saveUserPreferencesSnapshot(buildPrefs(get, { showTrayIcon: next }));
    },

    // ── Writing settings ──
    paragraphIndent: true,
    setParagraphIndent(value) {
      applyParagraphIndent(value);
      set({ paragraphIndent: value });
      saveUserPreferencesSnapshot(buildPrefs(get, { paragraphIndent: value }));
    },
    showWordCount: true,
    setShowWordCount(value) {
      set({ showWordCount: value });
      saveUserPreferencesSnapshot(buildPrefs(get, { showWordCount: value }));
    },
    autoSaveInterval: DEFAULT_USER_PREFERENCES.autoSaveInterval as number,
    setAutoSaveInterval(value) {
      set({ autoSaveInterval: value });
      saveUserPreferencesSnapshot(buildPrefs(get, { autoSaveInterval: value }));
    },
    spellCheck: false,
    setSpellCheck(value) {
      set({ spellCheck: value });
      saveUserPreferencesSnapshot(buildPrefs(get, { spellCheck: value }));
    },
    wordCountGoal: 0,
    setWordCountGoal(value) {
      set({ wordCountGoal: value });
      saveUserPreferencesSnapshot(buildPrefs(get, { wordCountGoal: value }));
    },

    // ── Appearance settings ──
    editorLineHeight: 1.75,
    setEditorLineHeight(value) {
      applyEditorLineHeight(value);
      set({ editorLineHeight: value });
      saveUserPreferencesSnapshot(buildPrefs(get, { editorLineHeight: value }));
    },

    // ── App wallpaper（08-25 全窗口背景）：setter 即存快照（本 slice 既有模式）。 ──
    wallpaperUrl: DEFAULT_WALLPAPER_URL,
    setWallpaperUrl(value) {
      const nextStatus: WallpaperLoadStatus = sanitizeWallpaperUrl(value) ? 'loading' : 'idle';
      applyWallpaper(value, get().wallpaperFrostBlur, nextStatus);
      set({ wallpaperUrl: value, wallpaperLoadStatus: nextStatus });
      saveUserPreferencesSnapshot(buildPrefs(get, { wallpaperUrl: value || undefined }));
    },
    wallpaperLoadStatus: 'idle',
    setWallpaperLoadStatus(status) {
      applyWallpaper(get().wallpaperUrl, get().wallpaperFrostBlur, status);
      set({ wallpaperLoadStatus: status });
    },
    wallpaperOpacity: DEFAULT_WALLPAPER_OPACITY,
    setWallpaperOpacity(value) {
      const next = clampWallpaperOpacity(value);
      set({ wallpaperOpacity: next });
      saveUserPreferencesSnapshot(buildPrefs(get, { wallpaperOpacity: next }));
    },
    previewWallpaperOpacity(value) {
      const next = clampWallpaperOpacity(value);
      set({ wallpaperOpacity: next });
    },
    wallpaperFrostBlur: DEFAULT_WALLPAPER_FROST_BLUR,
    setWallpaperFrostBlur(value) {
      const next = clampWallpaperFrostBlur(value);
      applyWallpaper(get().wallpaperUrl, next, get().wallpaperLoadStatus);
      set({ wallpaperFrostBlur: next });
      saveUserPreferencesSnapshot(buildPrefs(get, { wallpaperFrostBlur: next }));
    },
    previewWallpaperFrostBlur(value) {
      const next = clampWallpaperFrostBlur(value);
      applyWallpaper(get().wallpaperUrl, next, get().wallpaperLoadStatus);
      set({ wallpaperFrostBlur: next });
    },

    // ── Global interface scale（R8）：setter 即存快照（本 slice 既有模式）。施加在 shell
    //（config:save-user-preferences 落盘后对 sender 施加 zoom），此处不再重复任何 DOM 操作。 ──
    interfaceScale: DEFAULT_INTERFACE_SCALE,
    setInterfaceScale(value) {
      const next = clampInterfaceScale(value);
      set({ interfaceScale: next });
      saveUserPreferencesSnapshot(buildPrefs(get, { interfaceScale: next }));
    },

    // ── 窗口材质 / 主题预设 / 透明与动效 / 出字特效（09-29 UI 美化）：setter 即存快照
    //（本 slice 既有模式，mirror wallpaper setters）。材质由 shell 在保存后即时施加并回传
    // 实际生效值；html data-* 属性由 ClosureFluentProvider 统一写入，此处零 DOM 操作。 ──
    windowMaterial: WINDOW_MATERIAL_DEFAULT,
    setWindowMaterial(value) {
      const next = normalizeWindowMaterialPreference(value);
      set({ windowMaterial: next });
      saveUserPreferencesSnapshot(buildPrefs(get, { windowMaterial: next }));
    },
    themePalette: THEME_PALETTE_DEFAULT,
    setThemePalette(value) {
      const next = normalizeThemePalette(value);
      set({ themePalette: next });
      saveUserPreferencesSnapshot(buildPrefs(get, { themePalette: next }));
    },
    transparencyEffects: TRANSPARENCY_EFFECTS_DEFAULT,
    setTransparencyEffects(value) {
      const next = normalizeBooleanPreference(value, TRANSPARENCY_EFFECTS_DEFAULT);
      set({ transparencyEffects: next });
      saveUserPreferencesSnapshot(buildPrefs(get, { transparencyEffects: next }));
    },
    animationEffects: ANIMATION_EFFECTS_DEFAULT,
    setAnimationEffects(value) {
      const next = normalizeBooleanPreference(value, ANIMATION_EFFECTS_DEFAULT);
      set({ animationEffects: next });
      saveUserPreferencesSnapshot(buildPrefs(get, { animationEffects: next }));
    },
    streamTextEffect: STREAM_TEXT_EFFECT_DEFAULT,
    setStreamTextEffect(value) {
      const next = normalizeStreamTextEffect(value);
      set({ streamTextEffect: next });
      saveUserPreferencesSnapshot(buildPrefs(get, { streamTextEffect: next }));
    },
    streamCursorBlink: (() => {
      let initial = true;
      try {
        const raw = readTypedStorage(STORAGE_KEYS.streamCursorBlink);
        if (raw === 'false' || raw === '0') initial = false;
        if (typeof document !== 'undefined')
          document.documentElement.dataset.streamCaret = initial ? 'on' : 'off';
      } catch {
        /* Ignore storage access errors */
      }
      return initial;
    })(),
    setStreamCursorBlink(value) {
      const next = Boolean(value);
      try {
        if (typeof document !== 'undefined')
          document.documentElement.dataset.streamCaret = next ? 'on' : 'off';
        writeTypedStorage(STORAGE_KEYS.streamCursorBlink, String(next));
      } catch {
        /* Ignore storage write errors */
      }
      set({ streamCursorBlink: next });
    },
    typingRevealEffect: (() => {
      let initial = true;
      try {
        const raw = readTypedStorage('closure.typingRevealEffect');
        if (raw === 'false' || raw === '0') initial = false;
        if (typeof document !== 'undefined')
          document.documentElement.dataset.typingReveal = initial ? 'on' : 'off';
      } catch {
        /* Ignore storage access errors */
      }
      return initial;
    })(),
    setTypingRevealEffect(value) {
      const next = Boolean(value);
      try {
        if (typeof document !== 'undefined') {
          const effective = next && get().animationEffects !== false;
          document.documentElement.dataset.typingReveal = effective ? 'on' : 'off';
        }
        writeTypedStorage('closure.typingRevealEffect', String(next));
      } catch {
        /* Ignore storage write errors */
      }
      set({ typingRevealEffect: next });
    },
    showPortraits: SHOW_PORTRAITS_DEFAULT,
    setShowPortraits(value) {
      const next = normalizeBooleanPreference(value, SHOW_PORTRAITS_DEFAULT);
      set({ showPortraits: next });
      saveUserPreferencesSnapshot(buildPrefs(get, { showPortraits: next }));
    },

    // ── Context compaction (thinking adapters task)：setter 即存快照（本 slice 既有模式）。 ──
    contextRedlinePercent: DEFAULT_REDLINE_PERCENT,
    setContextRedlinePercent(value) {
      const next = clampRedlinePercent(value);
      set({ contextRedlinePercent: next });
      saveUserPreferencesSnapshot(buildPrefs(get, { contextCompaction: { redlinePercent: next } }));
    },
    usageRetentionDays: undefined,
    setUsageRetentionDays(value) {
      const next = clampUsageRetentionDays(value);
      set({ usageRetentionDays: next });
      saveUserPreferencesSnapshot(buildPrefs(get, { usageRetentionDays: next }));
    },
    syncUsageRetentionDays(value) {
      set({ usageRetentionDays: clampUsageRetentionDays(value) });
    },
    agyAcpQuotaSaver: AGY_ACP_QUOTA_SAVER_DEFAULT,
    setAgyAcpQuotaSaver(value) {
      const next = normalizeBooleanPreference(value, AGY_ACP_QUOTA_SAVER_DEFAULT);
      set({ agyAcpQuotaSaver: next });
      saveUserPreferencesSnapshot(buildPrefs(get, { agyAcpQuotaSaver: next }));
    },
    agyAcpConservativeConcurrency: AGY_ACP_CONSERVATIVE_CONCURRENCY_DEFAULT,
    setAgyAcpConservativeConcurrency(value) {
      const next = normalizeBooleanPreference(value, AGY_ACP_CONSERVATIVE_CONCURRENCY_DEFAULT);
      set({ agyAcpConservativeConcurrency: next });
      saveUserPreferencesSnapshot(buildPrefs(get, { agyAcpConservativeConcurrency: next }));
    },
  };
};
