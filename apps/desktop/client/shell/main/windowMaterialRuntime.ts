import { readNamespaceEnvironment } from '@closure/shared-contracts/contracts/namespace-env';
/**
 * 窗口材质运行时施加（09-29 UI 美化 W1-A，design §2.2）。解析规则全在纯函数模块
 * `windowMaterial.ts`；本文件只负责「读环境 → 调 BrowserWindow → 广播」三件事。
 *
 * 施加点三处（全部经此模块，零第二口径）：
 * - createWindow 启动读盘：构造选项增量 `resolveInitialWindowMaterial`；
 * - `config:save-user-preferences` 材质相关键在场：`applyWindowMaterialFromPrefs` 对发起方窗口；
 * - 系统「降低透明度」变化：`installReducedTransparencyWatcher`（nativeTheme 'updated'）。
 *
 * 所有 electron 访问都包 try——shell 单测的 electron mock 常缺 nativeTheme / BrowserWindow
 * 静态方法，材质是纯外观能力，任何失败只 warn、绝不打断偏好保存或窗口创建。
 */
import { app, BrowserWindow, nativeTheme } from 'electron';
import { isPackagedRuntime } from '@closure/shell-core/bootstrap/runtimePackaging';
import os from 'node:os';
import type {
  CustomThemePreference,
  UserPreferencesConfig,
  WindowMaterialState,
} from '@closure/shared-contracts';
import {
  TRANSPARENCY_EFFECTS_DEFAULT,
  computeCustomThemeRelativeLuminance,
  normalizeBooleanPreference,
  resolveCustomThemeEffectiveMode,
} from '@closure/shared-contracts';
import { getLogger } from '@closure/shell-core/logger';
import { sanitizeWallpaperUrl } from '@closure/shell-core/wallpaperUrl';
import {
  OPAQUE_WINDOW_BACKGROUND,
  TRANSPARENT_WINDOW_BACKGROUND,
  browserWindowMaterialOptions,
  buildWindowMaterialState,
  materialResolutionKey,
  parseForcedMaterial,
  parseWindowsBuild,
  resolveOpaqueWindowBackground,
  resolveWindowMaterial,
  type MaterialEnv,
  type WindowMaterialResolution,
  type WindowThemePolarity,
} from '@closure/shell-core/windowMaterial';

/** main → renderer 推送通道（载荷 WindowMaterialState）。 */
export const WINDOW_MATERIAL_CHANGED_CHANNEL = 'window:material-changed';

/**
 * 施加目标的最小形状（BrowserWindow 结构兼容）。方法全部可选——单测注入缝，
 * 与 configIpc 缩放分支 `sender?.setZoomFactor?.()` 同款姿态。
 */
export type MaterialWindowLike = {
  setBackgroundColor?: (color: string) => void;
  setBackgroundMaterial?: (material: 'none' | 'mica' | 'tabbed' | 'acrylic') => void;
  setVibrancy?: (type: 'under-window' | 'sidebar' | 'hud' | null) => void;
  isDestroyed?: () => boolean;
  webContents?: { send?: (channel: string, ...args: unknown[]) => void };
};

type AppliedRecord = { resolutionKey: string; backgroundColor: string; stateKey: string };

/** 每个窗口上一次施加 / 广播的身份（WeakMap——窗口销毁即随 GC 释放）。 */
const appliedByWindow = new WeakMap<object, AppliedRecord>();

function readSystemReducedTransparency(platform: string): boolean {
  // Linux 无系统级开关（design §2.0：视为 false）。
  if (platform !== 'win32' && platform !== 'darwin') return false;
  try {
    return nativeTheme.prefersReducedTransparency === true;
  } catch {
    return false;
  }
}

function readSystemDarkColors(): boolean {
  try {
    return nativeTheme.shouldUseDarkColors === true;
  } catch {
    return false;
  }
}

/** 按当前偏好（含 12A customTheme 0.25 亮度阈值）与系统主题解析最终亮/暗极性。 */
export function resolveEffectiveThemePolarity(
  prefs: Pick<Partial<UserPreferencesConfig>, 'theme' | 'customTheme'>,
): WindowThemePolarity {
  const source = resolveNativeThemeSource(prefs.theme, prefs.customTheme);
  if (source === 'dark') return 'dark';
  if (source === 'light') return 'light';
  return readSystemDarkColors() ? 'dark' : 'light';
}

/** 不透明窗口底色（启用自定义三色主题优先取其 `surface`，否则按暗色 `#1a1c1b` / 亮色 `#faf9f7` 对齐 `tokens.css`）。 */
export function resolveOpaqueBackgroundForPrefs(
  prefs: Pick<Partial<UserPreferencesConfig>, 'theme' | 'customTheme'>,
): string {
  return resolveOpaqueWindowBackground({
    theme: prefs.theme,
    customTheme: prefs.customTheme,
    systemShouldUseDarkColors: readSystemDarkColors(),
  });
}

function readOsRelease(): string | null {
  try {
    return os.release();
  } catch {
    return null;
  }
}

/** ORISON_FORCE_MATERIAL：仅开发/测试（未打包）生效，打包产物忽略。 */
function readForcedMaterial(): MaterialEnv['forced'] {
  if (isPackagedRuntime(app)) return undefined;
  return parseForcedMaterial(readNamespaceEnvironment('FORCE_MATERIAL'));
}

/** 偏好 → 解析环境（平台 / 构建号 / 系统降低透明度 / 透明效果开关 / 壁纸态 / dev 覆盖）。 */
export function readMaterialEnv(prefs: Partial<UserPreferencesConfig>): MaterialEnv {
  const platform = process.platform;
  const forced = readForcedMaterial();
  return {
    platform,
    osBuild: platform === 'win32' ? parseWindowsBuild(readOsRelease()) : null,
    reducedTransparency: readSystemReducedTransparency(platform),
    transparencyEffects: normalizeBooleanPreference(
      prefs.transparencyEffects,
      TRANSPARENCY_EFFECTS_DEFAULT,
    ),
    hasWallpaper: Boolean(sanitizeWallpaperUrl(prefs.wallpaperUrl)),
    ...(forced ? { forced } : {}),
  };
}

/** `window:get-material-state` 载荷（按盘上偏好 + 当前系统环境现算）。 */
export function computeWindowMaterialState(
  prefs: Partial<UserPreferencesConfig>,
): WindowMaterialState {
  return buildWindowMaterialState(prefs.windowMaterial, readMaterialEnv(prefs));
}

/**
 * createWindow 用：解析结果 + BrowserWindow 构造选项增量（原生材质透明底色；simulated / none
 * 显式设定按主题极性解析的不透明底色，消除 Linux/非原生材质暗色启动白闪与壁纸露白）。
 * 创建后须 `rememberAppliedMaterial` 登记，后续保存才能判等。
 */
export function resolveInitialWindowMaterial(prefs: Partial<UserPreferencesConfig>): {
  resolution: WindowMaterialResolution;
  state: WindowMaterialState;
  backgroundColor: string;
  opaqueBackgroundColor: string;
  options: ReturnType<typeof browserWindowMaterialOptions>;
} {
  const env = readMaterialEnv(prefs);
  const resolution = resolveWindowMaterial(prefs.windowMaterial, env);
  const opaqueBackground = resolveOpaqueBackgroundForPrefs(prefs);
  const options = browserWindowMaterialOptions(resolution, opaqueBackground);
  const backgroundColor = options.backgroundColor ?? opaqueBackground;
  return {
    resolution,
    state: buildWindowMaterialState(prefs.windowMaterial, env),
    backgroundColor,
    opaqueBackgroundColor: opaqueBackground,
    options,
  };
}

export function rememberAppliedMaterial(
  win: object,
  resolution: WindowMaterialResolution,
  state: WindowMaterialState,
  backgroundColor?: string,
): void {
  const isNative = resolution.kind === 'native-win' || resolution.kind === 'native-mac';
  const resolvedBackground = isNative
    ? TRANSPARENT_WINDOW_BACKGROUND
    : (backgroundColor ?? OPAQUE_WINDOW_BACKGROUND);
  appliedByWindow.set(win, {
    resolutionKey: materialResolutionKey(resolution),
    backgroundColor: resolvedBackground,
    stateKey: JSON.stringify(state),
  });
}

/** 对窗口施加解析结果（从原生切回时先撤原生材质，再恢复主题极性对应的不透明底）。 */
function applyResolution(
  win: MaterialWindowLike,
  resolution: WindowMaterialResolution,
  opaqueBackground: string,
  previousKey?: string,
): void {
  if (resolution.kind === 'native-win') {
    win.setBackgroundColor?.(TRANSPARENT_WINDOW_BACKGROUND);
    win.setBackgroundMaterial?.(resolution.value);
    return;
  }
  if (resolution.kind === 'native-mac') {
    win.setVibrancy?.(resolution.vibrancy);
    win.setBackgroundColor?.(TRANSPARENT_WINDOW_BACKGROUND);
    return;
  }
  // simulated / none：撤掉上一次的原生材质（只在确有施加过时调用——Win10 等不支持
  // 平台不碰 setBackgroundMaterial），再恢复主题极性不透明底色，杜绝透明黑底（R1.2）及暗色露白/macOS 暗色白闪。
  if (previousKey?.startsWith('native-win')) win.setBackgroundMaterial?.('none');
  if (previousKey?.startsWith('native-mac')) win.setVibrancy?.(null);
  win.setBackgroundColor?.(opaqueBackground);
}

/**
 * 按偏好重新解析并施加到窗口；解析结果与底色均未变则不重复调用（避免保存无关偏好时
 * 材质闪烁）；状态载荷变化才广播 `window:material-changed`。返回当前状态（失败 → null）。
 */
export function applyWindowMaterialFromPrefs(
  win: MaterialWindowLike,
  prefs: Partial<UserPreferencesConfig>,
): WindowMaterialState | null {
  try {
    if (win.isDestroyed?.()) return null;
    const env = readMaterialEnv(prefs);
    const resolution = resolveWindowMaterial(prefs.windowMaterial, env);
    const state = buildWindowMaterialState(prefs.windowMaterial, env);
    const opaqueBackground = resolveOpaqueBackgroundForPrefs(prefs);
    const targetBackground =
      resolution.kind === 'native-win' || resolution.kind === 'native-mac'
        ? TRANSPARENT_WINDOW_BACKGROUND
        : opaqueBackground;
    const resolutionKey = materialResolutionKey(resolution);
    const stateKey = JSON.stringify(state);
    const previous = appliedByWindow.get(win);
    if (previous?.resolutionKey !== resolutionKey) {
      applyResolution(win, resolution, opaqueBackground, previous?.resolutionKey);
    } else if (previous.backgroundColor !== targetBackground) {
      win.setBackgroundColor?.(targetBackground);
    }
    if (previous?.stateKey !== stateKey) {
      win.webContents?.send?.(WINDOW_MATERIAL_CHANGED_CHANNEL, state);
    }
    appliedByWindow.set(win, { resolutionKey, backgroundColor: targetBackground, stateKey });
    return state;
  } catch (err) {
    getLogger().warn(
      { err: err instanceof Error ? err.message : String(err) },
      'window material: runtime apply failed — window keeps its previous material',
    );
    return null;
  }
}

/** WCAG 2.1 relative luminance (`0` = black, `1` = white) for `#rrggbb` / `#rgb`; `null` if invalid. */
export function computeHexRelativeLuminance(hex: unknown): number | null {
  return computeCustomThemeRelativeLuminance(hex);
}

/**
 * Resolves the effective Electron `nativeTheme.themeSource`:
 * - When `customTheme?.enabled` is true, delegates to shared `resolveCustomThemeEffectiveMode`
 *   (WCAG relative luminance `< 0.25` -> `'dark'`, `>= 0.25` -> `'light'`, aligned with renderer).
 * - Otherwise follows the standard `theme` preference (`'light' | 'dark' | 'system'`).
 */
export function resolveNativeThemeSource(
  theme: unknown,
  customTheme?: CustomThemePreference,
): 'light' | 'dark' | 'system' {
  if (customTheme?.enabled === true) {
    return resolveCustomThemeEffectiveMode(customTheme.surface);
  }
  return theme === 'light' || theme === 'dark' ? theme : 'system';
}

/**
 * 应用主题偏好 → Electron nativeTheme.themeSource（W1 真机实证 + 12A 自定义三色主题）：
 * 系统材质（Mica / Acrylic / macOS vibrancy）按 nativeTheme 的亮暗渲染，不随网页 CSS 走。
 * 自定义三色主题启用时复用共享 `resolveCustomThemeEffectiveMode`（WCAG 相对亮度 `< 0.25` 为 `'dark'`，否则 `'light'`）同步；
 * 关闭时恢复按既有 `theme` 设置同步。
 */
export function applyNativeThemeSource(theme: unknown, customTheme?: CustomThemePreference): void {
  try {
    nativeTheme.themeSource = resolveNativeThemeSource(theme, customTheme);
  } catch (err) {
    getLogger().warn(
      { err: err instanceof Error ? err.message : String(err) },
      'window material: nativeTheme.themeSource unavailable — material follows the OS theme',
    );
  }
}

/** IPC 发起方 webContents → 所属窗口（electron 不可用 / 找不到 → null）。 */
export function resolveWindowFromSender(sender: unknown): MaterialWindowLike | null {
  if (!sender) return null;
  try {
    return BrowserWindow.fromWebContents(sender as Electron.WebContents) ?? null;
  } catch {
    return null;
  }
}

let watcherInstalled = false;

/**
 * 系统「降低透明度」或系统深浅色变化 → 重新解析、施加、广播（仅亮暗翻转且窗口为
 * `theme: 'system'` 的不透明态时同步更新不透明窗底色，原生透明材质下零多余调用）。
 * app 生命周期恰装一次。
 */
export function installReducedTransparencyWatcher(
  getWin: () => MaterialWindowLike | null,
  readPrefs: () => Partial<UserPreferencesConfig>,
): void {
  if (watcherInstalled) return;
  watcherInstalled = true;
  try {
    let lastReduced = readSystemReducedTransparency(process.platform);
    let lastDark = readSystemDarkColors();
    nativeTheme.on('updated', () => {
      const nowReduced = readSystemReducedTransparency(process.platform);
      const nowDark = readSystemDarkColors();
      if (nowReduced === lastReduced && nowDark === lastDark) return;
      const reducedChanged = nowReduced !== lastReduced;
      lastReduced = nowReduced;
      lastDark = nowDark;
      const win = getWin();
      if (!win) return;
      const prefs = readPrefs();
      if (!reducedChanged) {
        if (resolveNativeThemeSource(prefs.theme, prefs.customTheme) !== 'system') return;
        const resolution = resolveWindowMaterial(prefs.windowMaterial, readMaterialEnv(prefs));
        if (resolution.kind === 'native-win' || resolution.kind === 'native-mac') return;
      }
      applyWindowMaterialFromPrefs(win, prefs);
    });
  } catch (err) {
    getLogger().warn(
      { err: err instanceof Error ? err.message : String(err) },
      'window material: nativeTheme watcher unavailable — system transparency changes apply on next launch',
    );
  }
}

/** 测试专用：复位一次性装配守卫。 */
export function _resetWindowMaterialWatcherForTest(): void {
  watcherInstalled = false;
}
