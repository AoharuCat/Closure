import type { GuideSectionId, ModelConfig, OnboardingModalMode } from '@closure/shared-contracts';
import { DEFAULT_USER_PREFERENCES } from '@closure/shared-contracts';
import type { LocaleSetting } from './types';
import { availableLocales, detectSystemLocale } from '../i18n/useI18n';
import { sanitizeWallpaperUrl } from '../utils/wallpaperUrl';

export type WallpaperLoadStatus = 'idle' | 'loading' | 'ok' | 'error';

export const GUIDE_OPENED_EVENT = 'closure:guide-opened';

type GuideOpenListener = (mode: OnboardingModalMode) => void;
const guideOpenListeners = new Set<GuideOpenListener>();

/**
 * Register a zero-circular-dependency callback invoked synchronously before the onboarding
 * modal opens (e.g. `tourStore` can dismiss an active SpotlightTourOverlay to prevent
 * double-backdrop layering). Returns an unsubscribe function.
 */
export function registerGuideOpenListener(listener: GuideOpenListener): () => void {
  guideOpenListeners.add(listener);
  return () => {
    guideOpenListeners.delete(listener);
  };
}

export function notifyGuideOpened(mode: OnboardingModalMode): void {
  for (const listener of guideOpenListeners) {
    try {
      listener(mode);
    } catch {
      // Never block opening the guide modal due to an external listener error.
    }
  }
  if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
    window.dispatchEvent(
      new CustomEvent<{ mode: OnboardingModalMode }>(GUIDE_OPENED_EVENT, { detail: { mode } }),
    );
  }
}

export function isOnboardingModalMode(
  value: GuideSectionId | OnboardingModalMode | undefined,
): value is OnboardingModalMode {
  return value === 'full' || value === 'whats-new';
}

export function isRealUserProject(project: unknown): boolean {
  if (!project || typeof project !== 'object') return false;
  const rec = project as { id?: string; projectId?: string; isSandboxShowcase?: boolean };
  if (rec.isSandboxShowcase) return false;
  if (rec.id === '00000' || rec.projectId === '00000') return false;
  return true;
}

export const DEFAULT_MODEL_CONFIG: ModelConfig = { keys: [] };

/** Empty string = follow the built-in default (--font-display). */
export const DEFAULT_READING_FONT_FAMILY = '';
export const DEFAULT_READING_FONT_WEIGHT = 400;
export const DEFAULT_READING_FONT_SCALE = 1;

/** 压缩红线默认 95（≈「顶满即压」，给回复留余量）——契约单源 DEFAULT_USER_PREFERENCES。 */
export const DEFAULT_REDLINE_PERCENT =
  DEFAULT_USER_PREFERENCES.contextCompaction?.redlinePercent ?? 95;

/** 50–100 之外的值（手改盘文件等）钳回界内；非法值回默认。 */
export function clampRedlinePercent(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_REDLINE_PERCENT;
  return Math.min(100, Math.max(50, Math.round(value)));
}

/** 全窗口壁纸：空串 = 无壁纸（契约单源缺省 1）。 */
export const DEFAULT_WALLPAPER_URL = '';
export const DEFAULT_WALLPAPER_OPACITY = DEFAULT_USER_PREFERENCES.wallpaperOpacity ?? 1;
export const DEFAULT_WALLPAPER_FROST_BLUR = DEFAULT_USER_PREFERENCES.wallpaperFrostBlur ?? 0;

/**
 * R8 全局界面缩放（structure-rebuild）：本 slice 只负责「持久化 + 展示当前档」，
 * 实际施加在 shell——webContents.setZoomFactor（Chromium 页面级缩放；机制选型注释
 * 在 shared-contracts clampInterfaceScale 处）。渲染层零 DOM 施加 → 无坐标分裂面，
 * 非法值经契约钳制回默认 1，不存在白屏向量。
 */
export const DEFAULT_INTERFACE_SCALE = DEFAULT_USER_PREFERENCES.interfaceScale ?? 1;

/** 0.1–1 之外的值（手改盘文件等）钳回界内；非法值回默认。 */
export function clampWallpaperOpacity(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_WALLPAPER_OPACITY;
  return Math.min(1, Math.max(0.1, value));
}

/** 磨砂半径 0–50 整数之外的值（手改盘文件等）钳回界内；非法值回默认 0（= 关）。 */
export function clampWallpaperFrostBlur(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_WALLPAPER_FROST_BLUR;
  return Math.min(50, Math.max(0, Math.round(value)));
}

export function resolveLocale(locale: LocaleSetting): string {
  if (locale === 'system') return detectSystemLocale();
  if (availableLocales.includes(locale)) return locale;
  return 'en-US';
}

/**
 * Reading typography only affects editor + agent panel body text. These CSS vars
 * are consumed by `.tiptap-content .tiptap`, `.agent-msg-md`, `.agent-message-content`.
 * Defaults leave the built-in look untouched (zero visual shift).
 */
export function applyReadingFont(family: string, weight: number, scale: number): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement.style;
  if (family && family.trim()) {
    root.setProperty('--reading-font-family', family.trim());
  } else {
    root.removeProperty('--reading-font-family');
  }
  root.setProperty('--reading-font-weight', String(weight || DEFAULT_READING_FONT_WEIGHT));
  root.setProperty('--reading-font-scale', String(scale || DEFAULT_READING_FONT_SCALE));
}

export function applyEditorLineHeight(lineHeight: number): void {
  if (typeof document === 'undefined') return;
  document.documentElement.style.setProperty('--editor-line-height', String(lineHeight));
}

export function applyParagraphIndent(indent: boolean): void {
  if (typeof document === 'undefined') return;
  // Consumed by the editor paragraph rule (tiptap.css / file.css) as a text-indent.
  document.documentElement.style.setProperty('--editor-paragraph-indent', indent ? '2em' : '0');
}

/**
 * Wallpaper on/off flag on <html> (same dataset pattern as applyTheme's
 * data-theme): CSS uses `html[data-wallpaper="on"]` to drop opaque page-base
 * backgrounds and derive translucent panel tiers. Strictly gated through
 * `sanitizeWallpaperUrl` and runtime `loadStatus !== 'error'` so invalid or
 * broken/deleted wallpapers never leave translucent panels floating over empty space.
 */
export function applyWallpaper(
  url: string,
  frostBlur = 0,
  loadStatus: WallpaperLoadStatus = 'ok',
): void {
  if (typeof document === 'undefined') return;
  const safeUrl = sanitizeWallpaperUrl(url);
  if (safeUrl && loadStatus !== 'error') {
    document.documentElement.dataset.wallpaper = 'on';
    if (frostBlur > 0) document.documentElement.dataset.wallpaperFrost = 'on';
    else delete document.documentElement.dataset.wallpaperFrost;
  } else {
    delete document.documentElement.dataset.wallpaper;
    delete document.documentElement.dataset.wallpaperFrost;
  }
}

export function readInitialBoolDataAttr(
  readRaw: () => string | null | undefined,
  datasetKey: 'streamCaret' | 'typingReveal',
): boolean {
  let initial = true;
  try {
    const raw = readRaw();
    if (raw === 'false' || raw === '0') initial = false;
    if (typeof document !== 'undefined') {
      document.documentElement.dataset[datasetKey] = initial ? 'on' : 'off';
    }
  } catch {
    /* Ignore storage access errors */
  }
  return initial;
}

export function writeBoolDataAttr(
  writeRaw: (val: string) => void,
  datasetKey: 'streamCaret' | 'typingReveal',
  value: boolean,
  effective: boolean = value,
): void {
  try {
    if (typeof document !== 'undefined') {
      document.documentElement.dataset[datasetKey] = effective ? 'on' : 'off';
    }
    writeRaw(String(value));
  } catch {
    /* Ignore storage write errors */
  }
}
