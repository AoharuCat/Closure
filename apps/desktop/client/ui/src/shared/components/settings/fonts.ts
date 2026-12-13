import type { ImportedFont, SystemFontEntry } from '@closure/shared-contracts';
import { isMacPlatform } from '../../platform/macosShortcuts';

/**
 * Common Chinese / CJK fonts shipped with Windows, Linux, and macOS. `value` is the
 * CSS font-family (with a sensible fallback); `family` is the bare name used to probe
 * whether the font is installed or match `settings.listSystemFonts()`; `label` is
 * the display name shown in the font picker.
 */
export type FontPreset = { family: string; value: string; label: string };

export const WINDOWS_CHINESE_FONT_PRESETS: FontPreset[] = [
  { family: 'Microsoft YaHei', value: '"Microsoft YaHei", sans-serif', label: '微软雅黑' },
  { family: 'SimSun', value: 'SimSun, serif', label: '宋体' },
  { family: 'SimHei', value: 'SimHei, sans-serif', label: '黑体' },
  { family: 'KaiTi', value: 'KaiTi, serif', label: '楷体' },
  { family: 'FangSong', value: 'FangSong, serif', label: '仿宋' },
  { family: 'DengXian', value: 'DengXian, sans-serif', label: '等线' },
  { family: 'NSimSun', value: 'NSimSun, serif', label: '新宋体' },
  { family: 'LiSu', value: 'LiSu, serif', label: '隶书' },
  { family: 'YouYuan', value: 'YouYuan, sans-serif', label: '幼圆' },
  { family: 'STKaiti', value: 'STKaiti, serif', label: '华文楷体' },
  { family: 'STSong', value: 'STSong, serif', label: '华文宋体' },
  { family: 'STZhongsong', value: 'STZhongsong, serif', label: '华文中宋' },
  { family: 'STFangsong', value: 'STFangsong, serif', label: '华文仿宋' },
  {
    family: 'Noto Sans CJK SC',
    value: '"Noto Sans CJK SC", sans-serif',
    label: 'Noto Sans CJK SC',
  },
  { family: 'Noto Serif CJK SC', value: '"Noto Serif CJK SC", serif', label: 'Noto Serif CJK SC' },
  { family: 'Source Han Sans SC', value: '"Source Han Sans SC", sans-serif', label: '思源黑体' },
  { family: 'Source Han Serif SC', value: '"Source Han Serif SC", serif', label: '思源宋体' },
  {
    family: 'WenQuanYi Micro Hei',
    value: '"WenQuanYi Micro Hei", sans-serif',
    label: '文泉驿微米黑',
  },
  { family: 'WenQuanYi Zen Hei', value: '"WenQuanYi Zen Hei", sans-serif', label: '文泉驿正黑' },
  { family: 'Noto Sans SC', value: '"Noto Sans SC", sans-serif', label: 'Noto Sans SC' },
  { family: 'Noto Serif SC', value: '"Noto Serif SC", serif', label: 'Noto Serif SC' },
  { family: 'LXGW WenKai', value: '"LXGW WenKai", serif', label: '霞鹜文楷' },
  { family: 'Sarasa Gothic SC', value: '"Sarasa Gothic SC", sans-serif', label: '更纱黑体' },
  { family: 'AR PL UMing CN', value: '"AR PL UMing CN", serif', label: '文鼎明体' },
];

export const MACOS_CHINESE_FONT_PRESETS: FontPreset[] = [
  { family: 'PingFang SC', value: '"PingFang SC", "Hiragino Sans GB", sans-serif', label: '苹方' },
  { family: 'PingFang TC', value: '"PingFang TC", "PingFang SC", sans-serif', label: '苹方-繁' },
  {
    family: 'Hiragino Sans GB',
    value: '"Hiragino Sans GB", "PingFang SC", sans-serif',
    label: '冬青黑体',
  },
  { family: 'Songti SC', value: '"Songti SC", "STSong", serif', label: '宋体-简' },
  { family: 'Songti TC', value: '"Songti TC", "Songti SC", serif', label: '宋体-繁' },
  { family: 'Kaiti SC', value: '"Kaiti SC", "STKaiti", serif', label: '楷体-简' },
  { family: 'Heiti SC', value: '"Heiti SC", "STHeiti", sans-serif', label: '黑体-简' },
  { family: 'Baoli SC', value: '"Baoli SC", serif', label: '报隶-简' },
  { family: 'Yuanti SC', value: '"Yuanti SC", sans-serif', label: '圆体-简' },
  {
    family: 'Hiragino Mincho ProN',
    value: '"Hiragino Mincho ProN", "Songti SC", serif',
    label: 'ヒラギノ明朝 ProN',
  },
  {
    family: 'Apple SD Gothic Neo',
    value: '"Apple SD Gothic Neo", sans-serif',
    label: 'Apple SD Gothic Neo',
  },
];

export const CHINESE_FONT_PRESETS: FontPreset[] = [
  ...WINDOWS_CHINESE_FONT_PRESETS,
  ...MACOS_CHINESE_FONT_PRESETS,
];

/**
 * Returns CJK presets ordered for the active runtime platform (macOS native faces
 * first on `darwin`, Windows/Linux faces first elsewhere), evaluated dynamically at call time.
 */
export function getPlatformChineseFontPresets(platformOverride?: string): FontPreset[] {
  return isMacPlatform(platformOverride)
    ? [...MACOS_CHINESE_FONT_PRESETS, ...WINDOWS_CHINESE_FONT_PRESETS]
    : [...WINDOWS_CHINESE_FONT_PRESETS, ...MACOS_CHINESE_FONT_PRESETS];
}

const FONT_PROBE = 'mmmmmmmmmmlli永国体字汉';
const GENERIC_FAMILIES = ['monospace', 'sans-serif', 'serif'] as const;
const baselineWidthCache = new WeakMap<
  CanvasRenderingContext2D['measureText'],
  readonly number[]
>();
const IMPORTED_FONTS_STYLE_ID = 'orison-imported-fonts';
const SAFE_IMPORTED_FONT_DATA_URL_RE = /^data:font\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+$/;
// eslint-disable-next-line no-control-regex
const FONT_FAMILY_CONTROL_RE = /[\u0000-\u001f\u007f\u2028\u2029]/;

export function isSafeImportedFontDataUrl(dataUrl: unknown): dataUrl is string {
  return typeof dataUrl === 'string' && SAFE_IMPORTED_FONT_DATA_URL_RE.test(dataUrl);
}

/**
 * Detect TrueType Collection (`.ttc` / `data:font/collection;`) entries that Chromium
 * `@font-face` cannot load directly.
 */
export function hasTtcFontDataUrl(
  font: Pick<ImportedFont, 'family' | 'dataUrl'> | null | undefined,
): boolean {
  if (!font) return false;
  const dataUrl = typeof font.dataUrl === 'string' ? font.dataUrl.toLowerCase() : '';
  const family = typeof font.family === 'string' ? font.family.toLowerCase() : '';
  return dataUrl.startsWith('data:font/collection;') || /\.(?:ttc|otc)$/i.test(family);
}

/**
 * Detect `.ttc`/`.otc` collection rejection errors surfaced by main-process font import IPC.
 */
export function isTtcFontError(err: unknown): boolean {
  if (!err) return false;
  if (typeof err === 'object') {
    const rec = err as { code?: unknown; reason?: unknown; message?: unknown };
    const code = typeof rec.code === 'string' ? rec.code.toLowerCase() : '';
    const reason = typeof rec.reason === 'string' ? rec.reason.toLowerCase() : '';
    if (code.includes('ttc') || reason.includes('ttc')) return true;
  }
  const msg = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
  return /(?:\.(?:ttc|otc)\b|ttc[_-]|font\/collection|truetype\s+collection)/i.test(msg);
}

/**
 * Escape a CSS double-quoted `font-family` string, rejecting empty names or
 * control/newline characters to block `@font-face` CSS breakout injections.
 */
export function sanitizeCssFontFamily(family: unknown): string | null {
  if (typeof family !== 'string') return null;
  if (!family.trim() || FONT_FAMILY_CONTROL_RE.test(family)) return null;
  return family.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/**
 * Format a `SystemFontEntry` into a safe CSS `font-family` stack.
 */
export function formatSystemFontCssValue(
  entry: Pick<SystemFontEntry, 'family' | 'monospace'>,
): string | null {
  const safe = sanitizeCssFontFamily(entry.family);
  if (!safe) return null;
  return `"${safe}", ${entry.monospace ? 'monospace' : 'sans-serif'}`;
}

export interface FontOptionEntry {
  value: string;
  label: string;
}

export interface MergedFontOptionGroups {
  presetOptions: FontOptionEntry[];
  systemOptions: FontOptionEntry[];
  importedOptions: FontOptionEntry[];
  allOptions: FontOptionEntry[];
}

/**
 * Merge platform CJK presets, OS-enumerated `SystemFontEntry[]`, and user-imported
 * fonts with case-insensitive family deduplication and `.ttc` filtering.
 */
export function buildMergedFontOptions(params: {
  presets: readonly FontPreset[];
  systemFonts: readonly SystemFontEntry[];
  importedFonts: readonly ImportedFont[];
  probeInstalled?: (family: string) => boolean;
}): MergedFontOptionGroups {
  const probe = params.probeInstalled ?? isFontInstalled;
  const systemFamiliesLower = new Set<string>();
  for (const entry of params.systemFonts) {
    if (entry && typeof entry.family === 'string' && entry.family.trim()) {
      systemFamiliesLower.add(entry.family.trim().toLowerCase());
    }
  }

  const seenFamilies = new Set<string>();
  const seenValues = new Set<string>();

  const presetOptions: FontOptionEntry[] = [];
  for (const p of params.presets) {
    const key = p.family.trim().toLowerCase();
    if (!key || seenFamilies.has(key)) continue;
    const available = systemFamiliesLower.has(key) || probe(p.family);
    if (!available) continue;
    seenFamilies.add(key);
    seenValues.add(p.value);
    presetOptions.push({ value: p.value, label: p.label });
  }

  // Sort CJK system fonts ahead of Latin/other system fonts while preserving relative order.
  const orderedSystem = [
    ...params.systemFonts.filter((entry) => entry?.cjk),
    ...params.systemFonts.filter((entry) => entry && !entry.cjk),
  ];
  const systemOptions: FontOptionEntry[] = [];
  for (const entry of orderedSystem) {
    if (!entry || typeof entry.family !== 'string') continue;
    const trimmed = entry.family.trim();
    const key = trimmed.toLowerCase();
    if (!key || seenFamilies.has(key)) continue;
    const cssValue = formatSystemFontCssValue(entry);
    if (!cssValue || seenValues.has(cssValue)) continue;
    seenFamilies.add(key);
    seenValues.add(cssValue);
    systemOptions.push({
      value: cssValue,
      label: entry.displayName?.trim() || trimmed,
    });
  }

  const importedOptions: FontOptionEntry[] = [];
  for (const f of params.importedFonts) {
    if (!f || typeof f.family !== 'string' || hasTtcFontDataUrl(f)) continue;
    const safeFamily = sanitizeCssFontFamily(f.family);
    if (!safeFamily) continue;
    const key = f.family.trim().toLowerCase();
    if (seenFamilies.has(key) || seenValues.has(f.family)) continue;
    seenFamilies.add(key);
    seenValues.add(f.family);
    importedOptions.push({ value: f.family, label: f.family });
  }

  return {
    presetOptions,
    systemOptions,
    importedOptions,
    allOptions: [...presetOptions, ...systemOptions, ...importedOptions],
  };
}

/** True if `family` differs >= 0.5px from at least one cached generic baseline (monospace/sans-serif/serif). */
export function isFontInstalled(family: string): boolean {
  if (typeof document === 'undefined') return true;
  const escaped = sanitizeCssFontFamily(family);
  if (!escaped) return false;
  const ctx = document.createElement('canvas').getContext('2d');
  if (!ctx) return true;
  let baselines = baselineWidthCache.get(ctx.measureText);
  if (!baselines) {
    baselines = GENERIC_FAMILIES.map((g) => {
      ctx.font = `40px ${g}`;
      return ctx.measureText(FONT_PROBE).width;
    });
    baselineWidthCache.set(ctx.measureText, baselines);
  }
  const quoted = `"${escaped.replace(/'/g, "\\'")}"`;
  return GENERIC_FAMILIES.some((g, i) => {
    ctx.font = `40px ${quoted}, ${g}`;
    return Math.abs(ctx.measureText(FONT_PROBE).width - (baselines[i] ?? 0)) >= 0.5;
  });
}

/** Inject @font-face rules for user-imported fonts into the document head. */
export function injectImportedFonts(fonts: ImportedFont[]): void {
  if (typeof document === 'undefined') return;
  let style = document.getElementById(IMPORTED_FONTS_STYLE_ID) as HTMLStyleElement | null;
  if (!style) {
    style = document.createElement('style');
    style.id = IMPORTED_FONTS_STYLE_ID;
    document.head.appendChild(style);
  }
  const rules: string[] = [];
  for (const f of fonts) {
    if (!f || typeof f !== 'object' || hasTtcFontDataUrl(f)) continue;
    const safeFamily = sanitizeCssFontFamily(f.family);
    if (!safeFamily || !isSafeImportedFontDataUrl(f.dataUrl)) continue;
    rules.push(
      `@font-face { font-family: "${safeFamily}"; src: url("${f.dataUrl}"); font-display: swap; }`,
    );
  }
  style.textContent = rules.join('\n');
}
