import { normalizeThemePalette, resolveCustomThemeEffectiveMode } from '@closure/shared-contracts';
import { FluentProvider } from '@fluentui/react-components';
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import { useAppStore } from '../store/appStore';
import { useConfirmStore } from '../store/confirmStore';
import {
  dispatchEditorHistoryCommand,
  type EditorHistoryAction,
} from '../store/editorCommandSlice';
import { hasActiveBlockingModal } from '../store/modalStackStore';
import { useDesktopSystemEvents } from '../hooks/useDesktopSystemEvents';
import { useWindowFullScreen } from '../hooks/useWindowFullScreen';
import { useWindowMaterialState } from '../hooks/useWindowMaterialState';
import { rememberSettingsDialogOpener } from '../components/settingsDialogFocus';
import { installHoverEllipsisScroll } from '../components/motion/hoverEllipsisScroll';
import { MotionProvider } from '../components/motion/MotionProvider';
import { getLocaleMeta } from '../i18n/useI18n';
import { sanitizeWallpaperUrl } from '../utils/wallpaperUrl';
import {
  closurePaletteThemes,
  resolveTheme,
  type ResolvedTheme,
  type ThemePaletteId,
} from './fluentTheme';
import {
  applyCustomThemeToDocument,
  buildCustomFluentTheme,
  DEFAULT_CUSTOM_THEME_SEED,
  getCustomThemeSeed,
  hydrateCustomThemeFromPreferences,
  subscribeCustomThemeSeed,
} from './customThemeEngine';
import { callDesktopOptional, getDesktopNamespace } from '../api/callDesktop';

function mediaSubscriber(query: string) {
  return (onChange: () => void) => {
    const media = window.matchMedia?.(query);
    media?.addEventListener('change', onChange);
    return () => media?.removeEventListener('change', onChange);
  };
}
const subscribeSystemTheme = mediaSubscriber('(prefers-color-scheme: dark)');
function systemIsDark() {
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? false;
}

function readDomTheme(root: HTMLElement): ResolvedTheme | null {
  const raw = root.dataset.theme;
  return raw === 'dark' || raw === 'light' ? raw : null;
}

const NON_TEXT_INPUT_TYPES = new Set([
  'button',
  'submit',
  'reset',
  'checkbox',
  'radio',
  'file',
  'image',
  'range',
  'color',
  'hidden',
]);

function isEditableElement(el: HTMLElement | null): boolean {
  if (!el) return false;
  if (el.tagName === 'TEXTAREA') {
    const ta = el as HTMLTextAreaElement;
    return !ta.disabled && !ta.readOnly;
  }
  if (el.tagName === 'INPUT') {
    const input = el as HTMLInputElement;
    return (
      !input.disabled &&
      !input.readOnly &&
      !NON_TEXT_INPUT_TYPES.has((input.type || 'text').toLowerCase())
    );
  }
  return Boolean(
    el.isContentEditable || el.closest('[contenteditable="true"], [contenteditable=""]'),
  );
}

function dispatchNativeMenuHistory(action: EditorHistoryAction): void {
  const activeEl =
    typeof document !== 'undefined' ? (document.activeElement as HTMLElement | null) : null;
  if (isEditableElement(activeEl)) {
    if (dispatchEditorHistoryCommand(action, activeEl)) return;
    if (typeof document.execCommand === 'function') {
      document.execCommand(action);
    }
    return;
  }
  if (useConfirmStore.getState().confirmOpen || hasActiveBlockingModal()) return;
  if (dispatchEditorHistoryCommand(action)) return;
  const store = useAppStore.getState();
  if (action === 'redo') {
    store.redoField();
  } else {
    store.undoField();
  }
}

interface DomThemeOverride {
  readonly storeKey: string;
  readonly theme: ResolvedTheme;
  readonly palette: ThemePaletteId;
}

/** Application root. The store owns preferences; this component owns resolution. */
export function ClosureFluentProvider({ children }: { children: ReactNode }) {
  const preference = useAppStore((s) => s.theme);
  // 缺省兜底（旧快照 / 精简测试 store 无新键）：预设使用共享默认，开关视为开启。
  const storePalette = useAppStore((s) => normalizeThemePalette(s.themePalette));
  const transparencyEffects = useAppStore((s) => s.transparencyEffects !== false);
  const animationEffects = useAppStore((s) => s.animationEffects !== false);
  const typingRevealEffect = useAppStore((s) => s.typingRevealEffect !== false);
  const wallpaperUrl = useAppStore((s) => s.wallpaperUrl);
  const wallpaperLoadStatus = useAppStore((s) => s.wallpaperLoadStatus);
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const systemDark = useSyncExternalStore(subscribeSystemTheme, systemIsDark, () => false);
  const customThemeSeed = useSyncExternalStore(
    subscribeCustomThemeSeed,
    getCustomThemeSeed,
    () => DEFAULT_CUSTOM_THEME_SEED,
  );
  const material = useWindowMaterialState();
  const isFullScreen = useWindowFullScreen();
  useDesktopSystemEvents();
  const bridgePlatform =
    typeof window !== 'undefined' && typeof getDesktopNamespace('system')?.platform === 'string'
      ? getDesktopNamespace('system')?.platform
      : '';
  const effectivePlatform =
    material.platform !== 'unknown' ? material.platform : bridgePlatform || 'unknown';
  const storeResolved = resolveTheme(preference, systemDark);
  const storeKey = `${preference}|${storeResolved}|${storePalette}`;

  // Keep FluentProvider atomically in sync if `html[data-theme]` / `html[data-palette]`
  // is mutated out-of-band (e.g. direct DOM theme switch without a reload). Any subsequent
  // store-driven theme/palette change immediately supersedes the DOM override via `storeKey`.
  const [domOverride, setDomOverride] = useState<DomThemeOverride | null>(null);
  const effectiveTheme: ResolvedTheme =
    domOverride && domOverride.storeKey === storeKey ? domOverride.theme : storeResolved;
  const effectivePalette: ThemePaletteId =
    domOverride && domOverride.storeKey === storeKey ? domOverride.palette : storePalette;

  const customThemeMode = useMemo<ResolvedTheme | null>(
    () =>
      customThemeSeed.enabled ? resolveCustomThemeEffectiveMode(customThemeSeed.surface) : null,
    [customThemeSeed],
  );
  const activeThemeMode: ResolvedTheme = customThemeMode ?? effectiveTheme;

  const committedRef = useRef<{
    storeKey: string;
    theme: ResolvedTheme;
    presetTheme: ResolvedTheme;
    palette: ThemePaletteId;
    customThemeActive: boolean;
  }>({
    storeKey,
    theme: activeThemeMode,
    presetTheme: effectiveTheme,
    palette: effectivePalette,
    customThemeActive: customThemeMode !== null,
  });

  // 透明效果：用户开关与系统「降低透明度」任一关闭即全局不透明。有有效壁纸时主进程
  // 同步暂停原生透明窗材质（避免透出桌面 Mica 混叠并恢复浮层 backdrop-filter），本地
  // 先行按 none 归位，避免等待 IPC 往返期间误杀亚克力毛玻璃。
  const transparency = transparencyEffects && !material.systemReducedTransparency;
  const wallpaperActive =
    Boolean(sanitizeWallpaperUrl(wallpaperUrl)) && wallpaperLoadStatus !== 'error';
  const effectiveMaterial = transparency && !wallpaperActive ? material.effective : 'none';

  useLayoutEffect(() => {
    // Commit the CSS compatibility output in the same pre-paint phase as the
    // Fluent theme. Do not touch reading variables or wallpaper preferences.
    // 只在值变化时写：<html> 属性每变一次都会进 Fluent 焦点管理的根节点观察，
    // 无谓的同值重写会打断对时序敏感的焦点流程（settingsShellFocus 回归实证）。
    const root = document.documentElement;
    const assign = (key: string, value: string) => {
      if (root.dataset[key] !== value) root.dataset[key] = value;
    };
    assign('theme', activeThemeMode);
    assign('themePreference', preference);
    assign('palette', effectivePalette);
    assign('material', effectiveMaterial);
    assign('transparency', transparency ? 'on' : 'off');
    // data-motion 只反映用户「动画效果」开关。系统「减少动态效果」不在这里查询：CSS 侧
    // 由 global.css 的 prefers-reduced-motion 全局规则兜底，JS 侧由 isReducedMotion()
    // 自查媒体查询——两路并集即完整语义。Provider 在根部额外订阅该媒体查询会扰动
    // Fluent 菜单/焦点时序（settingsShellFocus 交替 A/B 实证），故不在此处做。
    assign('motion', animationEffects ? 'full' : 'reduced');
    assign('typingReveal', animationEffects && typingRevealEffect ? 'on' : 'off');
    if (effectivePlatform !== 'unknown') assign('platform', effectivePlatform);
    assign('windowFullscreen', String(isFullScreen));
    const htmlLang = getLocaleMeta(resolvedLocale).htmlLang;
    if (root.lang !== htmlLang) root.lang = htmlLang;
    applyCustomThemeToDocument(root, customThemeSeed);
    committedRef.current = {
      storeKey,
      theme: activeThemeMode,
      presetTheme: effectiveTheme,
      palette: effectivePalette,
      customThemeActive: customThemeMode !== null,
    };
  }, [
    preference,
    storeKey,
    effectiveTheme,
    activeThemeMode,
    customThemeMode,
    effectivePalette,
    effectiveMaterial,
    transparency,
    animationEffects,
    typingRevealEffect,
    effectivePlatform,
    isFullScreen,
    resolvedLocale,
    customThemeSeed,
  ]);

  useEffect(() => installHoverEllipsisScroll(document), []);

  useEffect(() => {
    const unsubscribe = callDesktopOptional('system', 'onMenuAction', (action) => {
      switch (action) {
        case 'undo':
        case 'redo':
          dispatchNativeMenuHistory(action);
          break;
        case 'open-settings': {
          const store = useAppStore.getState();
          if (!store.settingsDialogOpen) {
            const trigger = document.querySelector<HTMLElement>('[data-settings-focus-trigger]');
            rememberSettingsDialogOpener(trigger);
          }
          store.setSettingsDialogOpen(true);
          break;
        }
        case 'open-help': {
          const store = useAppStore.getState();
          if (typeof store.openWhatsNewGuide === 'function') {
            store.openWhatsNewGuide();
          } else {
            store.openGuide?.();
          }
          break;
        }
      }
    });
    return () => {
      unsubscribe?.();
    };
  }, []);

  useEffect(() => {
    void hydrateCustomThemeFromPreferences();
  }, []);

  useEffect(() => {
    if (typeof MutationObserver !== 'function') return;
    const root = document.documentElement;
    const observer = new MutationObserver(() => {
      const committed = committedRef.current;
      const domTheme = committed.customThemeActive
        ? committed.presetTheme
        : (readDomTheme(root) ?? committed.theme);
      const domPalette = root.dataset.palette
        ? normalizeThemePalette(root.dataset.palette)
        : committed.palette;
      if (
        (committed.customThemeActive || domTheme === committed.theme) &&
        domPalette === committed.palette
      ) {
        return;
      }
      setDomOverride({
        storeKey: committed.storeKey,
        theme: domTheme,
        palette: domPalette,
      });
    });
    observer.observe(root, { attributes: true, attributeFilter: ['data-theme', 'data-palette'] });
    return () => observer.disconnect();
  }, []);

  const baseFluentTheme = closurePaletteThemes[effectivePalette][activeThemeMode];
  const activeFluentTheme = useMemo(
    () => buildCustomFluentTheme(customThemeSeed, baseFluentTheme),
    [baseFluentTheme, customThemeSeed],
  );

  return (
    <FluentProvider
      theme={activeFluentTheme}
      className="closure-fluent-root"
      data-resolved-theme={activeThemeMode}
    >
      <MotionProvider reduced={!animationEffects}>{children}</MotionProvider>
    </FluentProvider>
  );
}
