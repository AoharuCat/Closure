import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  BlurRegular,
  ColorRegular,
  DarkThemeRegular,
  DropRegular,
  ImageRegular,
  TextBoldRegular,
  TextFontRegular,
  TextFontSizeRegular,
  TextLineSpacingRegular,
  ZoomInRegular,
} from '@fluentui/react-icons';
import type { ImportedFont, SystemFontEntry } from '@closure/shared-contracts';
import { INTERFACE_SCALE_PRESETS } from '@closure/shared-contracts';
import { FontPicker, type FontOptionGroup, type FontPickerNotice } from './FontPicker';
import {
  buildMergedFontOptions,
  getPlatformChineseFontPresets,
  hasTtcFontDataUrl,
  injectImportedFonts,
  isFontInstalled,
  isTtcFontError,
} from './fonts';
import { isMacPlatform } from '../../platform/macosShortcuts';
import { useAppStore } from '../../store/appStore';
import { useToastStore } from '../../store/toastStore';
import type { ThemeSetting } from '../../store/types';
import {
  Badge,
  Button,
  FluentIcon,
  MessageBar,
  MessageBarBody,
  Slider,
  Switch,
  ToggleButton,
} from '../fluent';
import { VisualEffectsSection } from './VisualEffectsSection';
import { SettingsCard, SettingsGroup, SettingsPageHeader } from './SettingsCard';
import { mapWallpaperImportErrorKey } from '../../utils/wallpaperUrl';
import {
  DEFAULT_CUSTOM_THEME_SEED,
  deriveCustomThemeTokens,
  getCustomThemeSeed,
  hydrateCustomThemeFromPreferences,
  resetCustomThemeSeed,
  setCustomThemeSeed,
  subscribeCustomThemeSeed,
  type CustomThemeSeed,
} from '../../themes/customThemeEngine';
import { withViewTransition } from '../../utils/viewTransition';
type Props = {
  t: (key: string, params?: Record<string, string | number>) => string;
  theme: ThemeSetting;
  setTheme: (value: ThemeSetting) => void;
  editorLineHeight: number;
  setEditorLineHeight: (value: number) => void;
  readingFontFamily: string;
  setReadingFontFamily: (value: string) => void;
  readingFontWeight: number;
  setReadingFontWeight: (value: number) => void;
  readingFontScale: number;
  setReadingFontScale: (value: number) => void;
  resetReadingPreferences: () => void;
  wallpaperUrl: string;
  setWallpaperUrl: (value: string) => void;
  wallpaperOpacity: number;
  setWallpaperOpacity: (value: number) => void;
  previewWallpaperOpacity?: (value: number) => void;
  /** 08-29 滑杆化：磨砂强度（blur 壁纸整层 0–50px；0 = 关）。 */
  wallpaperFrostBlur: number;
  setWallpaperFrostBlur: (value: number) => void;
  previewWallpaperFrostBlur?: (value: number) => void;
  /** R8 全局界面缩放（0.85–1.3；shell 经 webContents.setZoomFactor 施加）。 */
  interfaceScale: number;
  setInterfaceScale: (value: number) => void;
};

const LINE_HEIGHT_OPTIONS: Array<{ value: number; label: string }> = [
  { value: 1.5, label: '1.5' },
  { value: 1.75, label: '1.75' },
  { value: 2.0, label: '2.0' },
];

const WEIGHT_OPTIONS: { value: number; key: string }[] = [
  { value: 400, key: 'settings.fontWeightNormal' },
  { value: 500, key: 'settings.fontWeightMedium' },
  { value: 600, key: 'settings.fontWeightSemibold' },
  { value: 700, key: 'settings.fontWeightBold' },
];

const SCALE_OPTIONS: { value: number; key: string }[] = [
  { value: 0.9, key: 'settings.fontSizeSmall' },
  { value: 1, key: 'settings.fontSizeDefault' },
  { value: 1.15, key: 'settings.fontSizeLarge' },
  { value: 1.3, key: 'settings.fontSizeXLarge' },
];

const CUSTOM_THEME_STARTERS: ReadonlyArray<{
  id: string;
  labelKey: string;
  fallbackLabel: string;
  accent: string;
  surface: string;
  ink: string;
}> = [
  {
    id: 'parchment',
    labelKey: 'settings.customThemeStarterParchment',
    fallbackLabel: '暖羊皮纸',
    accent: '#6b5b3e',
    surface: '#f8f4ec',
    ink: '#231f1a',
  },
  {
    id: 'midnight',
    labelKey: 'settings.customThemeStarterMidnight',
    fallbackLabel: '深夜墨蓝',
    accent: '#7aa2f7',
    surface: '#161822',
    ink: '#e2e6f3',
  },
  {
    id: 'matcha',
    labelKey: 'settings.customThemeStarterMatcha',
    fallbackLabel: '清茶松绿',
    accent: '#4e7a5b',
    surface: '#f3f7f2',
    ink: '#1c261f',
  },
];

export function AppearanceSettingsPage({
  t,
  theme,
  setTheme,
  editorLineHeight,
  setEditorLineHeight,
  readingFontFamily,
  setReadingFontFamily,
  readingFontWeight,
  setReadingFontWeight,
  readingFontScale,
  setReadingFontScale,
  resetReadingPreferences,
  wallpaperUrl,
  setWallpaperUrl,
  wallpaperOpacity,
  setWallpaperOpacity,
  previewWallpaperOpacity,
  wallpaperFrostBlur,
  setWallpaperFrostBlur,
  previewWallpaperFrostBlur,
  interfaceScale,
  setInterfaceScale,
}: Props) {
  const [importedFonts, setImportedFonts] = useState<ImportedFont[]>([]);
  const [systemFonts, setSystemFonts] = useState<SystemFontEntry[]>([]);
  const [systemFontsLoading, setSystemFontsLoading] = useState(false);
  const [fontImportNotice, setFontImportNotice] = useState<FontPickerNotice | null>(null);
  const [wallpaperBusy, setWallpaperBusy] = useState<'choose' | 'reset' | null>(null);
  const [wallpaperActionError, setWallpaperActionError] = useState<string | null>(null);
  const [brokenPreviewUrl, setBrokenPreviewUrl] = useState<string | null>(null);
  const [draftOpacity, setDraftOpacity] = useState<number>(wallpaperOpacity);
  const [draftFrostBlur, setDraftFrostBlur] = useState<number>(wallpaperFrostBlur);
  const mountedRef = useRef(true);
  const importedFontsSeqRef = useRef(0);
  const systemFontsSeqRef = useRef(0);
  const importFontsSeqRef = useRef(0);
  const isMac = isMacPlatform();
  const opacityTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const frostTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingOpacityRef = useRef<number | null>(null);
  const pendingFrostRef = useRef<number | null>(null);
  const latestSetOpacityRef = useRef(setWallpaperOpacity);
  const latestSetFrostRef = useRef(setWallpaperFrostBlur);
  latestSetOpacityRef.current = setWallpaperOpacity;
  latestSetFrostRef.current = setWallpaperFrostBlur;

  const storeWallpaperUrl = useAppStore((s) => s.wallpaperUrl);
  const storeWallpaperLoadStatus = useAppStore((s) => s.wallpaperLoadStatus);
  const setWallpaperLoadStatus = useAppStore((s) => s.setWallpaperLoadStatus);
  const isPreviewBroken =
    Boolean(wallpaperUrl) &&
    (brokenPreviewUrl === wallpaperUrl ||
      (storeWallpaperUrl === wallpaperUrl && storeWallpaperLoadStatus === 'error'));

  useEffect(() => {
    if (opacityTimerRef.current === null && pendingOpacityRef.current === null) {
      setDraftOpacity(wallpaperOpacity);
    }
  }, [wallpaperOpacity]);

  useEffect(() => {
    if (frostTimerRef.current === null && pendingFrostRef.current === null) {
      setDraftFrostBlur(wallpaperFrostBlur);
    }
  }, [wallpaperFrostBlur]);

  const flushWallpaperOpacity = useCallback(() => {
    if (opacityTimerRef.current !== null) {
      clearTimeout(opacityTimerRef.current);
      opacityTimerRef.current = null;
    }
    if (pendingOpacityRef.current !== null) {
      const next = pendingOpacityRef.current;
      pendingOpacityRef.current = null;
      latestSetOpacityRef.current(next);
    }
  }, []);

  const flushWallpaperFrostBlur = useCallback(() => {
    if (frostTimerRef.current !== null) {
      clearTimeout(frostTimerRef.current);
      frostTimerRef.current = null;
    }
    if (pendingFrostRef.current !== null) {
      const next = pendingFrostRef.current;
      pendingFrostRef.current = null;
      latestSetFrostRef.current(next);
    }
  }, []);

  const cancelPendingWallpaperSliders = useCallback(() => {
    if (opacityTimerRef.current !== null) {
      clearTimeout(opacityTimerRef.current);
      opacityTimerRef.current = null;
    }
    if (frostTimerRef.current !== null) {
      clearTimeout(frostTimerRef.current);
      frostTimerRef.current = null;
    }
    pendingOpacityRef.current = null;
    pendingFrostRef.current = null;
  }, []);

  useEffect(
    () => () => {
      flushWallpaperOpacity();
      flushWallpaperFrostBlur();
    },
    [flushWallpaperOpacity, flushWallpaperFrostBlur],
  );
  const customThemeSeed = useSyncExternalStore(
    subscribeCustomThemeSeed,
    getCustomThemeSeed,
    () => DEFAULT_CUSTOM_THEME_SEED,
  );
  const customDerivation = useMemo(
    () => deriveCustomThemeTokens(customThemeSeed),
    [customThemeSeed],
  );
  const tOr = (key: string, fallback: string): string => {
    const value = t(key);
    return value && value !== key ? value : fallback;
  };

  useEffect(() => {
    void hydrateCustomThemeFromPreferences();
  }, []);

  const updateCustomTheme = (patch: Partial<CustomThemeSeed>) => {
    setCustomThemeSeed(patch, { persist: true });
  };

  const handleResetCustomTheme = () => {
    resetCustomThemeSeed({ persist: true });
  };

  useEffect(() => {
    mountedRef.current = true;
    const importedSeq = ++importedFontsSeqRef.current;
    const listImported = window.closureDesktop?.settings?.listImportedFonts?.();
    if (listImported) {
      void listImported
        .then((fonts) => {
          if (!mountedRef.current || importedSeq !== importedFontsSeqRef.current) return;
          const list = Array.isArray(fonts) ? fonts : [];
          const usable = list.filter((f) => !hasTtcFontDataUrl(f));
          injectImportedFonts(usable);
          setImportedFonts(usable);
        })
        .catch(() => {});
    }

    const systemSeq = ++systemFontsSeqRef.current;
    const listSystem = window.closureDesktop?.settings?.listSystemFonts?.();
    if (listSystem) {
      setSystemFontsLoading(true);
      void listSystem
        .then((fonts) => {
          if (!mountedRef.current || systemSeq !== systemFontsSeqRef.current) return;
          setSystemFonts(Array.isArray(fonts) ? fonts : []);
          setSystemFontsLoading(false);
        })
        .catch(() => {
          if (!mountedRef.current || systemSeq !== systemFontsSeqRef.current) return;
          setSystemFontsLoading(false);
        });
    }

    return () => {
      mountedRef.current = false;
      importedFontsSeqRef.current += 1;
      systemFontsSeqRef.current += 1;
      importFontsSeqRef.current += 1;
    };
  }, []);

  const handleImport = async () => {
    const seq = ++importFontsSeqRef.current;
    setFontImportNotice(null);
    try {
      const fonts = await window.closureDesktop?.settings?.importFonts?.();
      if (!mountedRef.current || seq !== importFontsSeqRef.current) return;
      if (!fonts) return;
      const list = Array.isArray(fonts) ? fonts : [];
      const hasTtc = list.some((f) => hasTtcFontDataUrl(f));
      const usable = list.filter((f) => !hasTtcFontDataUrl(f));
      injectImportedFonts(usable);
      setImportedFonts(usable);
      if (hasTtc) {
        const msg = t('settings.fontImportTtcUnsupported');
        setFontImportNotice({ intent: 'warning', message: msg });
        useToastStore.getState().showToast(msg, 'warning');
      }
    } catch (err) {
      if (!mountedRef.current || seq !== importFontsSeqRef.current) return;
      if (isTtcFontError(err)) {
        const msg = t('settings.fontImportTtcUnsupported');
        setFontImportNotice({ intent: 'warning', message: msg });
        useToastStore.getState().showToast(msg, 'warning');
      } else {
        const msg = t('settings.fontImportFailed');
        setFontImportNotice({ intent: 'error', message: msg });
        useToastStore.getState().showToast(msg, 'error');
      }
    }
  };

  // 08-25 全窗口背景：选图后存 closure-file URL（userData/wallpaper 拷贝件，含 ?v= 防缓存）。
  const handleChooseWallpaper = async () => {
    if (wallpaperBusy !== null) return;
    setWallpaperBusy('choose');
    setWallpaperActionError(null);
    try {
      const result = await window.closureDesktop?.settings?.importWallpaper?.();
      if (!result?.url) return;
      setBrokenPreviewUrl(null);
      setWallpaperUrl(result.url);
    } catch (error) {
      if (mountedRef.current) {
        setWallpaperActionError(mapWallpaperImportErrorKey(error));
      }
    } finally {
      if (mountedRef.current) setWallpaperBusy(null);
    }
  };

  // R8 高亮口径（BMad CR 组4）：非预设值（盘面手改 / 钳制后浮点，如 0.92/1.2）也
  // 必有一枚亮灯——取与当前值最近的预设；精确命中预设时原样。旧实现精确 `===` 比
  // 较，非预设值四钮全灭（读作「坏了」）。
  const activeInterfacePreset = useMemo<number>(() => {
    if ((INTERFACE_SCALE_PRESETS as readonly number[]).includes(interfaceScale)) {
      return interfaceScale;
    }
    let nearest: number = INTERFACE_SCALE_PRESETS[0];
    for (const preset of INTERFACE_SCALE_PRESETS) {
      if (Math.abs(preset - interfaceScale) < Math.abs(nearest - interfaceScale)) nearest = preset;
    }
    return nearest;
  }, [interfaceScale]);

  // 恢复默认：清主进程拷贝目录（best-effort）+ 置空本地状态；清不掉也照常回无背景。
  const handleResetWallpaper = async () => {
    if (wallpaperBusy !== null) return;
    setWallpaperBusy('reset');
    setWallpaperActionError(null);
    cancelPendingWallpaperSliders();
    try {
      await window.closureDesktop?.settings?.clearWallpaper?.();
    } catch {
      /* best-effort: local state clears regardless */
    } finally {
      setBrokenPreviewUrl(null);
      setWallpaperUrl('');
      if (mountedRef.current) setWallpaperBusy(null);
    }
  };

  const handleWallpaperOpacityChange = (rawPercent: number) => {
    const next = rawPercent / 100;
    setDraftOpacity(next);
    previewWallpaperOpacity?.(next);
    pendingOpacityRef.current = next;
    if (opacityTimerRef.current !== null) clearTimeout(opacityTimerRef.current);
    opacityTimerRef.current = setTimeout(() => {
      opacityTimerRef.current = null;
      if (pendingOpacityRef.current !== null) {
        const val = pendingOpacityRef.current;
        pendingOpacityRef.current = null;
        latestSetOpacityRef.current(val);
      }
    }, 250);
  };

  const handleWallpaperFrostBlurChange = (rawPx: number) => {
    setDraftFrostBlur(rawPx);
    previewWallpaperFrostBlur?.(rawPx);
    pendingFrostRef.current = rawPx;
    if (frostTimerRef.current !== null) clearTimeout(frostTimerRef.current);
    frostTimerRef.current = setTimeout(() => {
      frostTimerRef.current = null;
      if (pendingFrostRef.current !== null) {
        const val = pendingFrostRef.current;
        pendingFrostRef.current = null;
        latestSetFrostRef.current(val);
      }
    }, 250);
  };

  const mergedFonts = useMemo(
    () =>
      buildMergedFontOptions({
        presets: getPlatformChineseFontPresets(),
        systemFonts,
        importedFonts,
        probeInstalled: isFontInstalled,
      }),
    [isMac, systemFonts, importedFonts],
  );

  const fontGroups = useMemo<FontOptionGroup[]>(() => {
    const groups: FontOptionGroup[] = [];
    if (mergedFonts.presetOptions.length > 0) {
      groups.push({ label: t('settings.fontGroupPresets'), options: mergedFonts.presetOptions });
    }
    if (mergedFonts.systemOptions.length > 0) {
      groups.push({ label: t('settings.fontGroupSystem'), options: mergedFonts.systemOptions });
    }
    if (mergedFonts.importedOptions.length > 0) {
      groups.push({ label: t('settings.fontGroupImported'), options: mergedFonts.importedOptions });
    }
    return groups;
  }, [mergedFonts, t]);

  return (
    <div className="settings-page">
      <SettingsPageHeader title={t('settings.appearance')} />

      {/* 0.5.0 M-P2-33：将「主题模式 + 配色板」提至外观页首屏首位，立即可见即切换。 */}
      <VisualEffectsSection
        t={t}
        leading={
          <SettingsCard
            icon={<DarkThemeRegular />}
            header={t('settings.theme')}
            layout="stacked"
            description={t('settings.themeDesc')}
            action={
              <div className="form-field-options" role="group" aria-label={t('settings.theme')}>
                {(['system', 'light', 'dark'] as const).map((opt) => (
                  <ToggleButton key={opt} checked={theme === opt} onClick={() => setTheme(opt)}>
                    {t(`settings.theme${opt[0].toUpperCase()}${opt.slice(1)}`)}
                  </ToggleButton>
                ))}
              </div>
            }
          />
        }
      />

      {/* W4A 3-base-color color-mix(in oklch) custom theme derivation */}
      <SettingsGroup
        title={tOr('settings.customThemeGroup', '自定义三色配色')}
        description={tOr(
          'settings.customThemeGroupDesc',
          '选定强调色、表面底色与文字墨色，自动以 OKLCH 混合推导全套层级与对比度兜底；关闭后即时还原预设。',
        )}
        actions={
          customThemeSeed.enabled ? (
            <Button
              appearance="subtle"
              size="small"
              icon={<FluentIcon name="undo" />}
              onClick={() =>
                withViewTransition(() => {
                  handleResetCustomTheme();
                })
              }
            >
              {tOr('settings.customThemeReset', '恢复预设')}
            </Button>
          ) : undefined
        }
      >
        <SettingsCard
          icon={<ColorRegular />}
          header={tOr('settings.customThemeEnable', '启用自定义三色推导')}
          description={tOr(
            'settings.customThemeEnableDesc',
            '保留深浅预设与壁纸原样，开启后按 3 基准色实时推导全部 Fluent 语义 Token。',
          )}
          action={
            <Switch
              checked={customThemeSeed.enabled}
              aria-label={tOr('settings.customThemeEnable', '启用自定义三色推导')}
              onChange={(_, data) =>
                withViewTransition(() => {
                  updateCustomTheme({ enabled: data.checked });
                })
              }
            />
          }
        >
          <div className="custom-theme-editor" data-testid="custom-theme-editor">
            <div className="custom-theme-pickers">
              {(
                [
                  {
                    field: 'accent',
                    labelKey: 'settings.customThemeAccent',
                    fallback: '强调色 (Accent)',
                  },
                  {
                    field: 'surface',
                    labelKey: 'settings.customThemeSurface',
                    fallback: '表面色 (Surface)',
                  },
                  { field: 'ink', labelKey: 'settings.customThemeInk', fallback: '文字色 (Ink)' },
                ] as const
              ).map(({ field, labelKey, fallback }) => {
                const label = tOr(labelKey, fallback);
                const val = customThemeSeed[field];
                return (
                  <label key={field} className="custom-theme-picker">
                    <span className="custom-theme-picker__label">{label}</span>
                    <span className="custom-theme-picker__control">
                      <input
                        type="color"
                        className="custom-theme-picker__swatch"
                        value={val}
                        aria-label={label}
                        data-testid={`custom-theme-input-${field}`}
                        onChange={(e) =>
                          updateCustomTheme({ enabled: true, [field]: e.target.value })
                        }
                      />
                      <span className="custom-theme-picker__hex">{val.toUpperCase()}</span>
                    </span>
                  </label>
                );
              })}
            </div>
            <div className="custom-theme-footer">
              <div
                className="custom-theme-starters"
                role="group"
                aria-label={tOr('settings.customThemeStarters', '快捷三色参考')}
              >
                {CUSTOM_THEME_STARTERS.map((starter) => (
                  <Button
                    key={starter.id}
                    size="small"
                    appearance="secondary"
                    onClick={() =>
                      withViewTransition(() => {
                        updateCustomTheme({
                          enabled: true,
                          accent: starter.accent,
                          surface: starter.surface,
                          ink: starter.ink,
                        });
                      })
                    }
                  >
                    {tOr(starter.labelKey, starter.fallbackLabel)}
                  </Button>
                ))}
              </div>
              <div className="custom-theme-contrast">
                <Badge
                  size="small"
                  appearance="tint"
                  color={customDerivation.inkContrast >= 4.5 ? 'success' : 'warning'}
                >
                  <FluentIcon name={customDerivation.inkContrast >= 4.5 ? 'check' : 'warning'} />{' '}
                  WCAG {customDerivation.inkContrast}:1
                </Badge>
                {customDerivation.inkAdjusted && (
                  <span className="custom-theme-contrast__hint">
                    {tOr('settings.customThemeContrastAdjusted', '已自动微调对比度以保障清晰阅读')}
                  </span>
                )}
              </div>
            </div>
          </div>
        </SettingsCard>
      </SettingsGroup>

      {/* R8 全局界面缩放：四档单选（当前档高亮——精确命中或就近预设，见上方
          activeInterfacePreset 注；档位值面走 % 内联渲染——壁纸透明度滑杆同款范式，
          i18n 键只做纯标签）。实际缩放由 shell 施加。 */}
      <SettingsGroup title={t('settings.displayGroup')}>
        <SettingsCard
          icon={<ZoomInRegular />}
          header={t('settings.interfaceScale')}
          layout="stacked"
          description={t('settings.interfaceScaleDesc')}
          action={
            <div
              className="form-field-options"
              role="group"
              aria-label={t('settings.interfaceScale')}
            >
              {INTERFACE_SCALE_PRESETS.map((value) => (
                <ToggleButton
                  key={value}
                  checked={activeInterfacePreset === value}
                  onClick={() => setInterfaceScale(value)}
                >
                  {Math.round(value * 100)}%
                </ToggleButton>
              ))}
            </div>
          }
        />
      </SettingsGroup>

      <SettingsGroup
        title={t('settings.readingFont')}
        description={t('settings.readingFontDesc')}
        actions={
          <Button appearance="subtle" onClick={resetReadingPreferences}>
            {t('settings.resetReading')}
          </Button>
        }
      >
        <SettingsCard
          icon={<TextFontRegular />}
          header={t('settings.fontFamily')}
          layout="stacked"
          action={
            <FontPicker
              value={readingFontFamily}
              onChange={setReadingFontFamily}
              options={mergedFonts.allOptions}
              groups={fontGroups}
              defaultLabel={t('settings.fontFamilyDefault')}
              ariaLabel={t('settings.fontFamily')}
              sampleText={t('settings.fontSample')}
              importLabel={t('settings.fontImport')}
              onImport={handleImport}
              loadingLabel={systemFontsLoading ? t('settings.fontSystemLoading') : undefined}
              hint={isMac ? t('settings.fontImportFormatHint') : undefined}
              notice={fontImportNotice}
            />
          }
        />

        <SettingsCard
          icon={<TextBoldRegular />}
          header={t('settings.fontWeight')}
          layout="stacked"
          action={
            <div className="form-field-options" role="group" aria-label={t('settings.fontWeight')}>
              {WEIGHT_OPTIONS.map((opt) => (
                <ToggleButton
                  key={opt.value}
                  checked={readingFontWeight === opt.value}
                  style={{ fontWeight: opt.value }}
                  onClick={() => setReadingFontWeight(opt.value)}
                >
                  {t(opt.key)}
                </ToggleButton>
              ))}
            </div>
          }
        />

        <SettingsCard
          icon={<TextFontSizeRegular />}
          header={t('settings.fontSize')}
          layout="stacked"
          action={
            <div className="form-field-options" role="group" aria-label={t('settings.fontSize')}>
              {SCALE_OPTIONS.map((opt) => (
                <ToggleButton
                  key={opt.value}
                  checked={readingFontScale === opt.value}
                  onClick={() => setReadingFontScale(opt.value)}
                >
                  {t(opt.key)}
                </ToggleButton>
              ))}
            </div>
          }
        />

        <SettingsCard
          icon={<TextLineSpacingRegular />}
          header={t('settings.editorLineHeight')}
          layout="stacked"
          action={
            <div
              className="form-field-options"
              role="group"
              aria-label={t('settings.editorLineHeight')}
            >
              {LINE_HEIGHT_OPTIONS.map((opt) => (
                <ToggleButton
                  key={opt.value}
                  checked={editorLineHeight === opt.value}
                  onClick={() => setEditorLineHeight(opt.value)}
                >
                  {opt.label}
                </ToggleButton>
              ))}
            </div>
          }
        />
        <SettingsCard header={t('settings.readingPreview')}>
          <p
            className="appearance-reading-preview"
            style={{
              fontFamily: readingFontFamily || undefined,
              fontWeight: readingFontWeight,
              lineHeight: editorLineHeight,
            }}
          >
            {t('settings.readingPreviewText')}
          </p>
        </SettingsCard>
      </SettingsGroup>

      {/* 08-25 全窗口背景（壁纸式，不分区）：当前状态 + 选图/恢复 + 透明度/磨砂滑杆。 */}
      <SettingsGroup title={t('settings.background')} description={t('settings.backgroundDesc')}>
        <SettingsCard
          icon={<ImageRegular />}
          header={t('settings.backgroundCurrent')}
          action={
            <div className="form-field-options">
              <Button
                appearance="secondary"
                disabled={wallpaperBusy !== null}
                onClick={() => void handleChooseWallpaper()}
              >
                {t('settings.backgroundChoose')}
              </Button>
              {wallpaperUrl && (
                <Button
                  appearance="secondary"
                  disabled={wallpaperBusy !== null}
                  onClick={() => void handleResetWallpaper()}
                >
                  {t('settings.backgroundReset')}
                </Button>
              )}
            </div>
          }
        >
          <div className="wallpaper-field">
            {wallpaperUrl ? (
              isPreviewBroken ? (
                <MessageBar intent="warning" layout="multiline" className="wallpaper-status-bar">
                  <MessageBarBody>{t('settings.backgroundLoadError')}</MessageBarBody>
                </MessageBar>
              ) : (
                <img
                  key={wallpaperUrl}
                  src={wallpaperUrl}
                  alt=""
                  className="wallpaper-preview"
                  onLoad={() => {
                    setBrokenPreviewUrl((prev) => (prev === wallpaperUrl ? null : prev));
                    if (
                      storeWallpaperUrl === wallpaperUrl &&
                      storeWallpaperLoadStatus === 'error'
                    ) {
                      setWallpaperLoadStatus('ok');
                    }
                  }}
                  onError={() => {
                    setBrokenPreviewUrl(wallpaperUrl);
                    if (storeWallpaperUrl === wallpaperUrl) {
                      setWallpaperLoadStatus('error');
                    }
                  }}
                />
              )
            ) : (
              <span className="wallpaper-none">{t('settings.backgroundNone')}</span>
            )}
          </div>
          {wallpaperActionError && (
            <MessageBar intent="error" layout="multiline" className="wallpaper-status-bar">
              <MessageBarBody>{t(wallpaperActionError)}</MessageBarBody>
            </MessageBar>
          )}
        </SettingsCard>

        {wallpaperUrl && (
          <SettingsCard
            icon={<DropRegular />}
            header={t('settings.backgroundOpacity')}
            action={
              <div className="form-field-range-row">
                <Slider
                  className="form-field-range"
                  min={10}
                  max={100}
                  step={1}
                  aria-label={t('settings.backgroundOpacity')}
                  value={Math.round(draftOpacity * 100)}
                  onChange={(_, data) => handleWallpaperOpacityChange(data.value)}
                  onPointerUp={flushWallpaperOpacity}
                  onKeyUp={flushWallpaperOpacity}
                  onBlur={flushWallpaperOpacity}
                />
                {/* 值面走既有滑杆范式（GeneralSettingsPage 红线）：{n}% 内联渲染，i18n 键只做纯标签。 */}
                <span className="form-field-range-value">{Math.round(draftOpacity * 100)}%</span>
              </div>
            }
          />
        )}

        {/* 08-29 磨砂滑杆化（0 = 关，checkbox 退役）：行形态照不透明度滑杆。 */}
        {wallpaperUrl && (
          <SettingsCard
            icon={<BlurRegular />}
            header={t('settings.backgroundFrost')}
            action={
              <div className="form-field-range-row">
                <Slider
                  className="form-field-range"
                  min={0}
                  max={50}
                  step={1}
                  aria-label={t('settings.backgroundFrost')}
                  value={draftFrostBlur}
                  onChange={(_, data) => handleWallpaperFrostBlurChange(data.value)}
                  onPointerUp={flushWallpaperFrostBlur}
                  onKeyUp={flushWallpaperFrostBlur}
                  onBlur={flushWallpaperFrostBlur}
                />
                {/* 值面照 opacity {n}% 形态：内联渲染 {n}px，i18n 键只做纯标签。 */}
                <span className="form-field-range-value">{draftFrostBlur}px</span>
              </div>
            }
          />
        )}
      </SettingsGroup>
    </div>
  );
}
