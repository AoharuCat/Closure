/**
 * 窗口材质解析（09-29 UI 美化 W1-A，design §2.0 / §2.2）——**纯函数**，零 electron 依赖，
 * 平台矩阵由单测穷举。运行时施加（BrowserWindow 调用 / nativeTheme / 广播）在
 * `windowMaterialRuntime.ts`，本文件只回答「这个平台 + 这组偏好该用什么材质」。
 *
 * 平台矩阵（design §2.0）：
 * | 平台                       | 可选项                                             | auto 解析为   |
 * | Windows 11 ≥ 22621         | auto / mica / mica-alt / acrylic / simulated / none | mica          |
 * | Windows 10 / Win11 < 22621 | auto / simulated / none                             | simulated     |
 * | macOS                      | auto / vibrancy-window|sidebar|hud / simulated / none | under-window |
 * | Linux 及其他               | auto / simulated / none                             | simulated     |
 *
 * 门控：透明效果关闭（偏好）或系统「降低透明度」开启 → none（不透明），先于一切偏好。
 * 当前平台不支持的偏好值（跨平台同步的配置）不报错，降级为 auto 的结果。
 */
import type {
  CustomThemePreference,
  EffectiveWindowMaterial,
  WindowMaterialPreference,
  WindowMaterialState,
} from '@closure/shared-contracts';
import { WINDOW_MATERIAL_PREFERENCES } from '@closure/shared-contracts';

/** Windows 原生 Mica / Acrylic（backgroundMaterial）最低构建号（Win11 22H2）。 */
export const WIN_NATIVE_MATERIAL_MIN_BUILD = 22621;

/** 原生材质下窗口背景须全透明，系统材质才能透出。 */
export const TRANSPARENT_WINDOW_BACKGROUND = '#00000000';
/** 不透明窗口底色（亮色模式 / 暗色模式），对齐 `tokens.css` 画布基色（亮 `#faf9f7` / 暗 `#1a1c1b`），避免暗色启动白闪与低不透明度壁纸露白。 */
export const OPAQUE_WINDOW_BACKGROUND_LIGHT = '#faf9f7';
export const OPAQUE_WINDOW_BACKGROUND_DARK = '#1a1c1b';
/**
 * 运行时从原生材质切回模拟/无时的缺省不透明底（亮色基色 `#faf9f7`；调用方按当前主题/自定义主题传入
 * `resolveOpaqueWindowBackground(...)` 区分亮/暗/自定义 surface）。
 */
export const OPAQUE_WINDOW_BACKGROUND = OPAQUE_WINDOW_BACKGROUND_LIGHT;
/** 亮色主题不透明窗口底色（与 `OPAQUE_WINDOW_BACKGROUND_LIGHT` 同源 `#faf9f7`）。 */
export const LIGHT_OPAQUE_WINDOW_BACKGROUND = OPAQUE_WINDOW_BACKGROUND_LIGHT;
/** 暗色主题不透明窗口底色（与 `OPAQUE_WINDOW_BACKGROUND_DARK` 同源 `#1a1c1b`，消除 Linux/非原生材质暗色启动白闪）。 */
export const DARK_OPAQUE_WINDOW_BACKGROUND = OPAQUE_WINDOW_BACKGROUND_DARK;

export type WindowThemePolarity = 'light' | 'dark';

export type OpaqueWindowBackgroundInput = {
  theme?: unknown;
  customTheme?: CustomThemePreference;
  systemShouldUseDarkColors?: boolean;
};

const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

function normalizeHexBackground(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!HEX_COLOR_RE.test(trimmed)) return null;
  if (trimmed.length === 4) {
    const r = trimmed[1]!;
    const g = trimmed[2]!;
    const b = trimmed[3]!;
    return `#${r}${r}${g}${g}${b}${b}`.toLowerCase();
  }
  return trimmed.toLowerCase();
}

/**
 * 解析不透明窗口底色（单源对齐 `tokens.css` 亮 `#faf9f7` / 暗 `#1a1c1b` + 自定义主题 `surface`）：
 * - 传入极性（`'light' | 'dark'`）：返回对应画布基色（亮 `#faf9f7` / 暗 `#1a1c1b`）；
 * - 传入主题对象（含 `theme` / `customTheme` / `systemShouldUseDarkColors`）：启用自定义主题时优先使用归一化的 `customTheme.surface`，否则按亮/暗/系统深浅色返回 `#faf9f7` / `#1a1c1b`，消除 Linux 等非原生透明材质平台启动白闪与壁纸露白。
 */
export function resolveOpaqueWindowBackground(polarity: WindowThemePolarity): string;
export function resolveOpaqueWindowBackground(input: OpaqueWindowBackgroundInput): string;
export function resolveOpaqueWindowBackground(
  input: WindowThemePolarity | OpaqueWindowBackgroundInput,
): string {
  if (typeof input === 'string') {
    return input === 'dark' ? OPAQUE_WINDOW_BACKGROUND_DARK : OPAQUE_WINDOW_BACKGROUND_LIGHT;
  }
  if (input.customTheme?.enabled === true) {
    const customSurface = normalizeHexBackground(input.customTheme.surface);
    if (customSurface) return customSurface;
  }
  if (input.theme === 'dark') return DARK_OPAQUE_WINDOW_BACKGROUND;
  if (input.theme === 'light') return LIGHT_OPAQUE_WINDOW_BACKGROUND;
  return input.systemShouldUseDarkColors === true
    ? DARK_OPAQUE_WINDOW_BACKGROUND
    : LIGHT_OPAQUE_WINDOW_BACKGROUND;
}

export type MaterialEnv = {
  /** process.platform */
  platform: string;
  /** Windows 构建号（os.release() 第三段）；非 Windows / 解析失败为 null。 */
  osBuild: number | null;
  /** 系统「降低透明度」（Windows / macOS nativeTheme.prefersReducedTransparency；Linux 恒 false）。 */
  reducedTransparency: boolean;
  /** 用户偏好「透明效果」开关。 */
  transparencyEffects: boolean;
  /** 已配置有效应用壁纸时暂停原生透明材质（避免低不透明度透出桌面双层混叠并恢复浮层 backdrop-filter）。 */
  hasWallpaper?: boolean;
  /** 开发/测试覆盖（ORISON_FORCE_MATERIAL）：取代用户偏好作为解析输入，透明门控仍优先。 */
  forced?: WindowMaterialPreference;
};

export type WindowMaterialResolution =
  | { kind: 'native-win'; value: 'mica' | 'tabbed' | 'acrylic' }
  | { kind: 'native-mac'; vibrancy: 'under-window' | 'sidebar' | 'hud' }
  | { kind: 'simulated' }
  | { kind: 'none' };

/** 从 os.release()（如 `10.0.26200`）取 Windows 构建号；格式不符 → null。 */
export function parseWindowsBuild(release: string | undefined | null): number | null {
  if (typeof release !== 'string') return null;
  const third = release.split('.')[2];
  if (third === undefined || !/^\d+$/.test(third)) return null;
  const build = Number(third);
  return Number.isSafeInteger(build) ? build : null;
}

/** ORISON_FORCE_MATERIAL 取值归一：合法偏好字面量才采纳，其余（缺省/垃圾）→ undefined。 */
export function parseForcedMaterial(
  raw: string | undefined | null,
): WindowMaterialPreference | undefined {
  if (typeof raw !== 'string') return undefined;
  const value = raw.trim();
  return (WINDOW_MATERIAL_PREFERENCES as readonly string[]).includes(value)
    ? (value as WindowMaterialPreference)
    : undefined;
}

function isWin11Native(env: Pick<MaterialEnv, 'platform' | 'osBuild'>): boolean {
  return (
    env.platform === 'win32' && env.osBuild !== null && env.osBuild >= WIN_NATIVE_MATERIAL_MIN_BUILD
  );
}

/** 当前平台可选项（设置页只显示这些；恒含 auto / simulated / none）。 */
export function materialOptions(
  env: Pick<MaterialEnv, 'platform' | 'osBuild'>,
): WindowMaterialPreference[] {
  if (isWin11Native(env)) return ['auto', 'mica', 'mica-alt', 'acrylic', 'simulated', 'none'];
  if (env.platform === 'darwin') {
    return ['auto', 'vibrancy-window', 'vibrancy-sidebar', 'vibrancy-hud', 'simulated', 'none'];
  }
  return ['auto', 'simulated', 'none'];
}

function resolveAuto(env: MaterialEnv): WindowMaterialResolution {
  if (isWin11Native(env)) return { kind: 'native-win', value: 'mica' };
  if (env.platform === 'darwin') return { kind: 'native-mac', vibrancy: 'under-window' };
  return { kind: 'simulated' };
}

/** 偏好 × 环境 → 材质解析结果（design §2.2）。 */
export function resolveWindowMaterial(pref: unknown, env: MaterialEnv): WindowMaterialResolution {
  if (!env.transparencyEffects || env.reducedTransparency || env.hasWallpaper)
    return { kind: 'none' };
  const requested = env.forced ?? pref;
  const options = materialOptions(env);
  // 非法值 / 当前平台不支持的值 → 按 auto 解析（跨平台同步的配置不报错）。
  const effectivePref: WindowMaterialPreference =
    typeof requested === 'string' && (options as string[]).includes(requested)
      ? (requested as WindowMaterialPreference)
      : 'auto';
  switch (effectivePref) {
    case 'mica':
      return { kind: 'native-win', value: 'mica' };
    case 'mica-alt':
      return { kind: 'native-win', value: 'tabbed' };
    case 'acrylic':
      return { kind: 'native-win', value: 'acrylic' };
    case 'vibrancy-window':
      return { kind: 'native-mac', vibrancy: 'under-window' };
    case 'vibrancy-sidebar':
      return { kind: 'native-mac', vibrancy: 'sidebar' };
    case 'vibrancy-hud':
      return { kind: 'native-mac', vibrancy: 'hud' };
    case 'simulated':
      return { kind: 'simulated' };
    case 'none':
      return { kind: 'none' };
    case 'auto':
    default:
      return resolveAuto(env);
  }
}

/** 解析结果 → renderer 可见的实际生效值（html[data-material] 取值）。 */
export function effectiveMaterialOf(resolution: WindowMaterialResolution): EffectiveWindowMaterial {
  switch (resolution.kind) {
    case 'native-win':
      return resolution.value === 'tabbed' ? 'mica-alt' : resolution.value;
    case 'native-mac':
      return 'vibrancy';
    case 'simulated':
      return 'simulated';
    case 'none':
    default:
      return 'none';
  }
}

/**
 * 解析结果 → BrowserWindow 构造选项增量。原生材质使用全透明底色；simulated / none
 * 显式设定按主题/自定义主题解析的不透明底色（默认亮 `#faf9f7` / 暗 `#1a1c1b`，亦可由调用方传入自定义 `surface`），
 * 杜绝暗色模式、Linux 非原生材质启动白闪或低不透明度壁纸下露出 Electron 缺省纯白底。
 */
export function browserWindowMaterialOptions(
  resolution: WindowMaterialResolution,
  opaqueBackground: string = OPAQUE_WINDOW_BACKGROUND,
): {
  backgroundMaterial?: 'mica' | 'tabbed' | 'acrylic';
  vibrancy?: 'under-window' | 'sidebar' | 'hud';
  visualEffectState?: 'followWindow';
  backgroundColor?: string;
} {
  if (resolution.kind === 'native-win') {
    return { backgroundMaterial: resolution.value, backgroundColor: TRANSPARENT_WINDOW_BACKGROUND };
  }
  if (resolution.kind === 'native-mac') {
    return {
      vibrancy: resolution.vibrancy,
      visualEffectState: 'followWindow',
      backgroundColor: TRANSPARENT_WINDOW_BACKGROUND,
    };
  }
  return { backgroundColor: opaqueBackground };
}

/** 解析结果的稳定身份键（运行时「与上次施加是否相同」判等用）。 */
export function materialResolutionKey(resolution: WindowMaterialResolution): string {
  switch (resolution.kind) {
    case 'native-win':
      return `native-win:${resolution.value}`;
    case 'native-mac':
      return `native-mac:${resolution.vibrancy}`;
    default:
      return resolution.kind;
  }
}

/** 偏好 × 环境 → `window:get-material-state` / `window:material-changed` 载荷。 */
export function buildWindowMaterialState(pref: unknown, env: MaterialEnv): WindowMaterialState {
  return {
    platform: env.platform,
    options: materialOptions(env),
    effective: effectiveMaterialOf(resolveWindowMaterial(pref, env)),
    systemReducedTransparency: env.reducedTransparency,
  };
}
