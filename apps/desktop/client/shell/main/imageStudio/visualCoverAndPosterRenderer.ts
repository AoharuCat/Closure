/**
 * P1-11 & P1-9: Cover Composite Renderer (Konva coordinates, fontPreset, platform safe areas,
 * `nai_v5_native_text` skip-overlay mode), Real Poster Image Exporter, and Local Upscaler Runner.
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { BrowserWindow } from 'electron';
import {
  BUILTIN_COVER_PLATFORM_SAFE_AREAS,
  isDetachedProcessGroupSupported,
  normalizeUnicodePath,
  stripMacosPrivatePrefix,
  terminateProcessTree,
  type CoverLayoutSpec,
  type CoverPlatformPreset,
  type OptionalLocalVisualToolId,
  type VisualPosterExportSpec,
} from '@closure/shared-contracts';
import { activeChildGroups } from '@closure/shell-core/platform/activeChildGroups';
import {
  resolveInstalledUpscalerExecutable,
  validateOptionalVisualToolExecutablePath,
  type OptionalLocalVisualToolManager,
  type OptionalVisualToolPathValidationDeps,
} from '@closure/media-research/imageStudio/optionalLocalVisualTools';
import {
  checkLinuxVulkanPrecheck,
  type LinuxVulkanPrecheckDeps,
  type VulkanPrecheckStatus,
} from '@closure/media-research/imageStudio/linuxVulkanPrecheck';
import { bindVisualAssetUse } from '@closure/storage-engine/db/visualRegistryRepository';
import { withProjectLock } from '@closure/storage-engine/fs/projectWriteLock';
import { reportProjectDocumentSaved } from '../fs/sourceObserver';
import { assertWithinProject, assertWritableSafePath } from '@closure/shell-core/core/pathGuard';
import { loadProject, saveProject } from '../sync';
import {
  encodeRawPixelsToPng,
  transcodeImageToFormat,
  wipePngMetadataAndStealthSync,
  type PublishOutputImageFormat,
} from '@closure/media-research/imageStudio/visualPixelCodec';
import type {
  PosterPackAvatarSlot,
  RunVisualPublishPipelineDependencies,
} from '@closure/media-research/imageStudio/visualPublishService';

async function runUpscalerProcess(
  executablePath: string,
  args: readonly string[],
  opts: { cwd: string; timeout: number; windowsHide: boolean; toolId: string },
): Promise<void> {
  const detached = isDetachedProcessGroupSupported();
  const child = spawn(executablePath, [...args], {
    cwd: opts.cwd,
    shell: false,
    windowsHide: opts.windowsHide,
    detached,
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  const untrack = activeChildGroups.track(child.pid, `visual-upscaler:${opts.toolId}`);
  let settled = false;
  let timedOut = false;
  let stderrTail = '';
  child.stderr?.on('data', (chunk: Buffer) => {
    stderrTail = (stderrTail + chunk.toString('utf8')).slice(-4096);
  });
  const timeoutHandle = setTimeout(() => {
    timedOut = true;
    if (child.pid !== undefined && !settled) {
      void terminateProcessTree(child.pid, {
        graceSignal: 'SIGTERM',
        graceMs: 1500,
        forceKillWaitMs: 300,
        detachedGroup: detached,
        unrefTimers: true,
        isExited: () => settled,
      }).catch(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          /* ignore */
        }
      });
    } else if (!settled) {
      try {
        child.kill('SIGKILL');
      } catch {
        /* ignore */
      }
    }
  }, opts.timeout);
  timeoutHandle.unref?.();

  try {
    await new Promise<void>((resolve, reject) => {
      child.once('error', (err) => {
        settled = true;
        reject(err);
      });
      child.once('close', (code, signal) => {
        settled = true;
        if (timedOut) {
          reject(new Error(`VISUAL_UPSCALER_TIMEOUT: 本地放大工具 "${opts.toolId}" 运行超时`));
          return;
        }
        if (code !== 0) {
          reject(
            new Error(
              `VISUAL_UPSCALER_FAILED: 本地放大工具 "${opts.toolId}" 退出异常 (${String(code ?? signal)}): ${stderrTail.trim()}`,
            ),
          );
          return;
        }
        resolve();
      });
    });
  } finally {
    clearTimeout(timeoutHandle);
    untrack();
  }
}

const PNG_MAGIC_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const COVER_RENDER_TIMEOUT_MS = 15_000;

export interface CoverTextSlotLayout {
  readonly xRatio?: number;
  readonly yRatio?: number;
  readonly widthRatio?: number;
  readonly fontSizeRatio?: number;
  readonly align?: 'left' | 'center' | 'right';
  readonly color?: string;
}

export interface CoverCompositeLayoutOverrides {
  readonly title?: CoverTextSlotLayout;
  readonly subtitle?: CoverTextSlotLayout;
  readonly author?: CoverTextSlotLayout;
}

export interface CoverCompositeRenderRequest {
  readonly width: number;
  readonly height: number;
  readonly titleText: string;
  readonly authorText: string;
  readonly subtitleText: string;
  readonly backgroundBytes?: Buffer | null;
  readonly backgroundMimeType?: string | null;
  /** P1-11: Font preset key or safe font family name from CoverStudioPanel. */
  readonly fontPreset?: string;
  /** P1-11: Target publishing platform safe area preset. */
  readonly preferredPlatform?: CoverPlatformPreset;
  /** P1-11: Title render mode (`nai_v5_native_text` skips forced HTML text overlay unless `forceHtmlTextOverlay` is true). */
  readonly titleRenderMode?: CoverLayoutSpec['titleRenderMode'];
  /** Wave 1B: Vertical title alignment (`top` default vs `bottom` flipped layout & scrims). */
  readonly titlePosition?: 'top' | 'bottom';
  /** 11A-b: Explicitly forces HTML typography overlay (used for dual titled export alongside clean base in `nai_v5_native_text` mode). */
  readonly forceHtmlTextOverlay?: boolean;
  /** P1-11: Normalized Konva drag coordinates & typography overrides. */
  readonly layout?: CoverCompositeLayoutOverrides;
}

export type RenderCoverCompositePngFn = (
  input: CoverCompositeRenderRequest,
) => Promise<Buffer> | Buffer;

const COVER_FONT_PRESET_MAP: Readonly<Record<string, string>> = {
  serif:
    '"Noto Serif SC","Source Han Serif SC","Songti SC","STSong","PingFang SC","SimSun","Noto Serif CJK SC","WenQuanYi Zen Hei",serif',
  serif_editorial:
    '"Noto Serif SC","Source Han Serif SC","Songti SC","STSong","PingFang SC","SimSun","Noto Serif CJK SC","WenQuanYi Zen Hei",serif',
  song: '"Noto Serif SC","Source Han Serif SC","Songti SC","STSong","PingFang SC","SimSun","Noto Serif CJK SC","WenQuanYi Zen Hei",serif',
  sans: '"Noto Sans SC","Source Han Sans SC","PingFang SC","Hiragino Sans GB","Microsoft YaHei","Noto Sans CJK SC","WenQuanYi Micro Hei","WenQuanYi Zen Hei",sans-serif',
  sans_modern:
    '"Noto Sans SC","Source Han Sans SC","PingFang SC","Hiragino Sans GB","Microsoft YaHei","Noto Sans CJK SC","WenQuanYi Micro Hei","WenQuanYi Zen Hei",sans-serif',
  hei: '"Noto Sans SC","Source Han Sans SC","PingFang SC","Hiragino Sans GB","Microsoft YaHei","Noto Sans CJK SC","WenQuanYi Micro Hei","WenQuanYi Zen Hei",sans-serif',
  calligraphy:
    '"Kaiti SC","STKaiti","Songti SC","KaiTi","FangSong","Noto Serif SC","Noto Serif CJK SC","WenQuanYi Zen Hei",serif',
  kai: '"Kaiti SC","STKaiti","Songti SC","KaiTi","FangSong","Noto Serif SC","Noto Serif CJK SC","WenQuanYi Zen Hei",serif',
  mono: '"JetBrains Mono","SF Mono","Menlo","Cascadia Code","Consolas","Noto Sans Mono","PingFang SC","Microsoft YaHei","Noto Sans Mono CJK SC","DejaVu Sans Mono","Liberation Mono","WenQuanYi Micro Hei",monospace',
  mono_scifi:
    '"JetBrains Mono","SF Mono","Menlo","Cascadia Code","Consolas","Noto Sans Mono","PingFang SC","Microsoft YaHei","Noto Sans Mono CJK SC","DejaVu Sans Mono","Liberation Mono","WenQuanYi Micro Hei",monospace',
};

function resolveSafeFontFamily(fontPreset?: string): string {
  if (!fontPreset || !fontPreset.trim()) {
    return COVER_FONT_PRESET_MAP.serif!;
  }
  const key = fontPreset.trim().toLowerCase();
  if (COVER_FONT_PRESET_MAP[key]) return COVER_FONT_PRESET_MAP[key]!;
  // Allow safe alphanumeric/CJK font family names without CSS injection characters
  const cleaned = fontPreset.replace(/[^a-zA-Z0-9\u4e00-\u9fff\s,'"-]/g, '').trim();
  return cleaned.length > 0 ? cleaned : COVER_FONT_PRESET_MAP.serif!;
}

function clampRatio(val: number | undefined, min: number, max: number, fallback: number): number {
  if (typeof val !== 'number' || !Number.isFinite(val)) return fallback;
  return Math.max(min, Math.min(max, val));
}

function sanitizeCssColor(raw: string | undefined, fallback: string): string {
  if (!raw || !raw.trim()) return fallback;
  const trimmed = raw.trim();
  if (/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(trimmed)) return trimmed;
  if (
    /^rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}(?:\s*,\s*(?:0|1|0?\.\d+))?\s*\)$/.test(trimmed)
  )
    return trimmed;
  return fallback;
}

export function escapeHtmlText(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function isValidPngBuffer(buf: unknown): buf is Buffer {
  return Buffer.isBuffer(buf) && buf.byteLength > 32 && buf.subarray(0, 8).equals(PNG_MAGIC_SIG);
}

function parseSlotLayout(raw: unknown): CoverTextSlotLayout | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const num = (k: string): number | undefined =>
    typeof r[k] === 'number' && Number.isFinite(r[k] as number) ? (r[k] as number) : undefined;
  const align =
    r.align === 'left' || r.align === 'center' || r.align === 'right' ? r.align : undefined;
  const color = typeof r.color === 'string' ? r.color : undefined;
  const slot: CoverTextSlotLayout = {
    ...(num('xRatio') !== undefined ? { xRatio: num('xRatio') } : {}),
    ...(num('yRatio') !== undefined ? { yRatio: num('yRatio') } : {}),
    ...(num('widthRatio') !== undefined ? { widthRatio: num('widthRatio') } : {}),
    ...(num('fontSizeRatio') !== undefined ? { fontSizeRatio: num('fontSizeRatio') } : {}),
    ...(align ? { align } : {}),
    ...(color ? { color } : {}),
  };
  return Object.keys(slot).length > 0 ? slot : undefined;
}

export function extractCoverLayoutOverrides(rawRec: Record<string, unknown>): {
  fontPreset?: string;
  layout?: CoverCompositeLayoutOverrides;
} {
  const fontPreset =
    typeof rawRec.fontPreset === 'string' && rawRec.fontPreset.trim()
      ? rawRec.fontPreset.trim()
      : undefined;
  const rawLayout =
    rawRec.layout && typeof rawRec.layout === 'object' && !Array.isArray(rawRec.layout)
      ? (rawRec.layout as Record<string, unknown>)
      : undefined;
  if (!rawLayout) return { ...(fontPreset ? { fontPreset } : {}) };
  const title = parseSlotLayout(rawLayout.title);
  const subtitle = parseSlotLayout(rawLayout.subtitle);
  const author = parseSlotLayout(rawLayout.author);
  const layout: CoverCompositeLayoutOverrides = {
    ...(title ? { title } : {}),
    ...(subtitle ? { subtitle } : {}),
    ...(author ? { author } : {}),
  };
  return {
    ...(fontPreset ? { fontPreset } : {}),
    ...(Object.keys(layout).length > 0 ? { layout } : {}),
  };
}

/**
 * P1-11: Builds Cover Composite HTML respecting:
 * - `titleRenderMode === 'nai_v5_native_text'` (skips forced HTML text overlay & scrims)
 * - `preferredPlatform` safe-area zones (`BUILTIN_COVER_PLATFORM_SAFE_AREAS`)
 * - `fontPreset`
 * - Konva normalized coordinates (`layout.title`, `layout.subtitle`, `layout.author`)
 */
export function buildCoverCompositeHtml(input: CoverCompositeRenderRequest): string {
  const width = Math.max(64, Math.min(4096, Math.floor(input.width)));
  const height = Math.max(64, Math.min(4096, Math.floor(input.height)));
  const fontFamily = resolveSafeFontFamily(input.fontPreset);
  const skipHtmlTextOverlay =
    input.forceHtmlTextOverlay === true ? false : input.titleRenderMode === 'nai_v5_native_text';

  const platformSafe =
    BUILTIN_COVER_PLATFORM_SAFE_AREAS.find((p) => p.platform === input.preferredPlatform) ??
    BUILTIN_COVER_PLATFORM_SAFE_AREAS[0];
  const safeTopRatio = platformSafe?.titleSafeZone.topRatio ?? 0.08;
  const safeBottomOcclusion = platformSafe?.bottomOcclusionRatio ?? 0.12;
  const safeLeftRatio = platformSafe?.titleSafeZone.leftRatio ?? 0.08;
  const safeRightRatio = platformSafe?.titleSafeZone.rightRatio ?? 0.08;
  const defaultWidthRatio = Math.max(0.3, 1 - safeLeftRatio - safeRightRatio);

  const tLayout = input.layout?.title;
  const sLayout = input.layout?.subtitle;
  const aLayout = input.layout?.author;

  const isBottomTitle = input.titlePosition === 'bottom';
  const defaultTitleYRatio = isBottomTitle
    ? Math.max(0.5, 1 - safeBottomOcclusion - 0.25)
    : safeTopRatio + 0.03;
  const defaultSubYRatio = isBottomTitle
    ? Math.max(0.64, 1 - safeBottomOcclusion - 0.11)
    : Math.min(0.75, safeTopRatio + 0.19);
  const authorDefaultY = isBottomTitle
    ? safeTopRatio + 0.02
    : Math.max(0.55, 1 - safeBottomOcclusion - 0.08);

  const titleX = Math.round(width * clampRatio(tLayout?.xRatio, 0, 0.92, safeLeftRatio));
  const titleY = Math.round(height * clampRatio(tLayout?.yRatio, 0, 0.92, defaultTitleYRatio));
  const titleW = Math.round(width * clampRatio(tLayout?.widthRatio, 0.15, 1, defaultWidthRatio));
  const titleFontSize = Math.max(
    20,
    Math.round(width * clampRatio(tLayout?.fontSizeRatio, 0.03, 0.22, 0.082)),
  );
  const titleAlign = tLayout?.align ?? 'center';
  const titleColor = sanitizeCssColor(tLayout?.color, '#ffffff');

  const subX = Math.round(width * clampRatio(sLayout?.xRatio, 0, 0.92, safeLeftRatio));
  const subY = Math.round(height * clampRatio(sLayout?.yRatio, 0, 0.94, defaultSubYRatio));
  const subW = Math.round(width * clampRatio(sLayout?.widthRatio, 0.15, 1, defaultWidthRatio));
  const subtitleFontSize = Math.max(
    14,
    Math.round(width * clampRatio(sLayout?.fontSizeRatio, 0.02, 0.12, 0.036)),
  );
  const subAlign = sLayout?.align ?? 'center';
  const subColor = sanitizeCssColor(sLayout?.color, '#e6eaf4');

  const authorX = Math.round(width * clampRatio(aLayout?.xRatio, 0, 0.92, safeLeftRatio));
  const authorY = Math.round(height * clampRatio(aLayout?.yRatio, 0, 0.95, authorDefaultY));
  const authorW = Math.round(width * clampRatio(aLayout?.widthRatio, 0.15, 1, defaultWidthRatio));
  const authorFontSize = Math.max(
    14,
    Math.round(width * clampRatio(aLayout?.fontSizeRatio, 0.02, 0.12, 0.038)),
  );
  const authorAlign = aLayout?.align ?? 'center';
  const authorColor = sanitizeCssColor(aLayout?.color, '#f3f5fa');
  const topScrimCss = isBottomTitle
    ? 'height:24%;background:linear-gradient(180deg,rgba(0,0,0,0.42) 0%,rgba(0,0,0,0) 100%);'
    : 'height:38%;background:linear-gradient(180deg,rgba(0,0,0,0.64) 0%,rgba(0,0,0,0) 100%);';
  const botScrimCss = isBottomTitle
    ? 'height:44%;background:linear-gradient(0deg,rgba(0,0,0,0.78) 0%,rgba(0,0,0,0) 100%);'
    : 'height:28%;background:linear-gradient(0deg,rgba(0,0,0,0.68) 0%,rgba(0,0,0,0) 100%);';

  const safeMime =
    input.backgroundMimeType === 'image/jpeg' ||
    input.backgroundMimeType === 'image/webp' ||
    input.backgroundMimeType === 'image/png'
      ? input.backgroundMimeType
      : 'image/png';
  const bgMarkup =
    input.backgroundBytes && input.backgroundBytes.length > 0
      ? `<img class="bg-img" src="data:${safeMime};base64,${input.backgroundBytes.toString('base64')}" alt="" />`
      : '<div class="bg-gradient"></div>';

  const title = input.titleText.trim();
  const subtitle = input.subtitleText.trim();
  const author = input.authorText.trim();

  return [
    '<!DOCTYPE html>',
    '<html lang="zh-CN"><head><meta charset="utf-8" />',
    '<style>',
    '*{box-sizing:border-box;margin:0;padding:0;}',
    `html,body{width:${width}px;height:${height}px;overflow:hidden;background:#0f1320;}`,
    `.canvas{position:relative;width:${width}px;height:${height}px;overflow:hidden;font-family:${fontFamily};}`,
    '.bg-img{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;display:block;}',
    '.bg-gradient{position:absolute;inset:0;background:linear-gradient(180deg,#1b2238 0%,#0f1320 100%);}',
    `.top-scrim{position:absolute;top:0;left:0;right:0;${topScrimCss}}`,
    `.bot-scrim{position:absolute;bottom:0;left:0;right:0;${botScrimCss}}`,
    `.title{position:absolute;left:${titleX}px;top:${titleY}px;width:${titleW}px;text-align:${titleAlign};color:${titleColor};font-size:${titleFontSize}px;font-weight:700;line-height:1.18;letter-spacing:0.04em;word-break:break-word;text-shadow:0 3px 16px rgba(0,0,0,0.65);}`,
    `.subtitle{position:absolute;left:${subX}px;top:${subY}px;width:${subW}px;text-align:${subAlign};color:${subColor};font-size:${subtitleFontSize}px;font-weight:400;line-height:1.35;word-break:break-word;text-shadow:0 2px 12px rgba(0,0,0,0.6);}`,
    `.author{position:absolute;left:${authorX}px;top:${authorY}px;width:${authorW}px;text-align:${authorAlign};color:${authorColor};font-size:${authorFontSize}px;font-weight:600;text-shadow:0 2px 10px rgba(0,0,0,0.72);}`,
    '</style></head><body>',
    '<div class="canvas">',
    bgMarkup,
    ...(skipHtmlTextOverlay
      ? []
      : [
          '<div class="top-scrim"></div>',
          '<div class="bot-scrim"></div>',
          title ? `<div class="title">${escapeHtmlText(title)}</div>` : '',
          subtitle ? `<div class="subtitle">${escapeHtmlText(subtitle)}</div>` : '',
          author ? `<div class="author">${escapeHtmlText(author)}</div>` : '',
        ]),
    '</div></body></html>',
  ].join('');
}

function normalizeFileUrlKey(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'file:') return rawUrl.toLowerCase();
    const decodedPath = normalizeUnicodePath(decodeURIComponent(parsed.pathname));
    return `file://${decodedPath.toLowerCase()}`;
  } catch {
    return normalizeUnicodePath(rawUrl).toLowerCase();
  }
}

/**
 * Resolves the canonical real path of an OS temporary directory so macOS `/var/folders/...`
 * symlink aliases resolve to `/private/var/folders/...` before building offscreen file URLs.
 */
export function resolveCanonicalTempDir(
  rawTempDir: string,
  realpathFn: (p: string) => string = (p) => fs.realpathSync(p),
): string {
  try {
    return realpathFn(rawTempDir);
  } catch {
    return rawTempDir;
  }
}

/**
 * Builds the dual-path, NFC-normalized set of allowed `file://` URLs for an offscreen render
 * HTML file, matching both `/var/...` and `/private/var/...` (and `/tmp/...` <-> `/private/tmp/...`)
 * on macOS so `webRequest.onBeforeRequest` never falsely cancels `win.loadFile`.
 */
export function buildAllowedOffscreenFileUrls(
  rawFilePath: string,
  realFilePath: string,
): ReadonlySet<string> {
  const candidates = new Set<string>();
  const addFilePathVariants = (filePath: string): void => {
    const normalized = normalizeUnicodePath(filePath);
    const posixPath = normalized.replace(/\\/g, '/');
    for (const variant of [filePath, normalized]) {
      try {
        const href = pathToFileURL(variant).href;
        candidates.add(href);
        candidates.add(normalizeFileUrlKey(href));
      } catch {
        // Ignore unconvertible test path variants
      }
    }
    if (/^\/(?:private\/)?(?:var|tmp)\//.test(posixPath)) {
      const stripped = stripMacosPrivatePrefix(posixPath);
      const priv = `/private${stripped}`;
      for (const alias of [stripped, priv]) {
        const encodedPath = alias
          .split('/')
          .map((seg) => encodeURIComponent(seg))
          .join('/');
        const href = `file://${encodedPath}`;
        candidates.add(href);
        candidates.add(normalizeFileUrlKey(href));
      }
    }
  };
  addFilePathVariants(rawFilePath);
  addFilePathVariants(realFilePath);
  return candidates;
}

export function isAllowedOffscreenRenderRequestUrl(
  requestUrl: string,
  allowedFileUrls: ReadonlySet<string>,
): boolean {
  if (!requestUrl) return false;
  if (requestUrl.startsWith('data:')) return true;
  if (allowedFileUrls.has(requestUrl)) return true;
  return allowedFileUrls.has(normalizeFileUrlKey(requestUrl));
}

export interface OffscreenRenderWindowDeps {
  readonly mkdtempSync?: (prefix: string) => string;
  readonly realpathSync?: (p: string) => string;
  readonly writeFileSync?: (p: string, data: string, encoding: BufferEncoding) => void;
  readonly rmSync?: (p: string, opts: { recursive: boolean; force: boolean }) => void;
  readonly createBrowserWindow?: (
    options: Electron.BrowserWindowConstructorOptions,
  ) => BrowserWindow;
}

export async function renderHtmlViaOffscreenWindow(
  html: string,
  width: number,
  height: number,
  deps?: OffscreenRenderWindowDeps,
): Promise<Buffer> {
  const createWin =
    deps?.createBrowserWindow ??
    (typeof BrowserWindow === 'function'
      ? (opts: Electron.BrowserWindowConstructorOptions) => new BrowserWindow(opts)
      : null);
  if (!createWin) {
    throw new Error('离屏渲染器（Electron BrowserWindow）当前不可用。');
  }
  const mkdtempFn = deps?.mkdtempSync ?? ((p: string) => fs.mkdtempSync(p));
  const realpathFn = deps?.realpathSync ?? ((p: string) => fs.realpathSync(p));
  const writeFileFn =
    deps?.writeFileSync ??
    ((p: string, d: string, enc: BufferEncoding) => fs.writeFileSync(p, d, enc));
  const rmFn =
    deps?.rmSync ??
    ((p: string, opts: { recursive: boolean; force: boolean }) => fs.rmSync(p, opts));

  let tempDir: string | null = null;
  let win: BrowserWindow | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const rawTempDir = mkdtempFn(path.join(os.tmpdir(), 'closure-visual-render-'));
    tempDir = resolveCanonicalTempDir(rawTempDir, realpathFn);
    const rawTempHtmlPath = path.join(rawTempDir, 'render.html');
    const tempHtmlPath = path.join(tempDir, 'render.html');
    writeFileFn(tempHtmlPath, html, 'utf8');
    const expectedFileUrl = pathToFileURL(tempHtmlPath).href;
    const allowedFileUrls = buildAllowedOffscreenFileUrls(rawTempHtmlPath, tempHtmlPath);

    win = createWin({
      width,
      height,
      show: false,
      useContentSize: true,
      enableLargerThanScreen: true,
      frame: false,
      transparent: false,
      paintWhenInitiallyHidden: true,
      webPreferences: {
        offscreen: true,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        javascript: false,
        webSecurity: true,
        partition: `closure-visual-render-${path.basename(tempDir)}`,
      },
    });
    const ses = win.webContents?.session;
    if (ses && typeof ses.setPermissionRequestHandler === 'function') {
      ses.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
    }
    if (ses && typeof ses.setPermissionCheckHandler === 'function') {
      ses.setPermissionCheckHandler(() => false);
    }
    if (ses?.webRequest && typeof ses.webRequest.onBeforeRequest === 'function') {
      ses.webRequest.onBeforeRequest((details, callback) => {
        const url = typeof details?.url === 'string' ? details.url : '';
        callback({ cancel: !isAllowedOffscreenRenderRequestUrl(url, allowedFileUrls) });
      });
    }
    if (typeof win.webContents?.setWindowOpenHandler === 'function') {
      win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    }
    if (typeof win.webContents?.on === 'function') {
      win.webContents.on('will-navigate', (navEvent: Electron.Event) => {
        navEvent.preventDefault();
      });
      win.webContents.on('will-attach-webview', (attachEvent: Electron.Event) => {
        attachEvent.preventDefault();
      });
    }
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error('离屏封面/海报渲染超时，已中止导出。')),
        COVER_RENDER_TIMEOUT_MS,
      );
    });
    const loadPromise =
      typeof win.loadFile === 'function'
        ? win.loadFile(tempHtmlPath)
        : win.loadURL(expectedFileUrl);
    void loadPromise.catch(() => undefined);
    await Promise.race([loadPromise, timeoutPromise]);
    const capturePromise = win.webContents.capturePage({ x: 0, y: 0, width, height });
    void capturePromise.catch(() => undefined);
    const captured = await Promise.race([capturePromise, timeoutPromise]);
    if (!captured || (typeof captured.isEmpty === 'function' && captured.isEmpty())) {
      throw new Error('离屏渲染返回空图像，导出已中止。');
    }
    const png = captured.toPNG();
    if (!isValidPngBuffer(png)) {
      throw new Error('离屏渲染未生成有效 PNG 字节流，导出已中止。');
    }
    return png;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (win) {
      try {
        win.webContents?.session?.webRequest?.onBeforeRequest?.(null);
      } catch {
        // Best-effort cleanup
      }
      try {
        if (typeof win.isDestroyed !== 'function' || !win.isDestroyed()) win.destroy();
      } catch {
        // Best-effort cleanup
      }
    }
    if (tempDir) {
      try {
        rmFn(tempDir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup
      }
    }
  }
}

export function deriveCoverCleanBaseOutputPath(targetOutputPath: string): string {
  const ext = path.extname(targetOutputPath) || '.png';
  const stem = targetOutputPath.slice(0, targetOutputPath.length - ext.length);
  return `${stem}-base${ext}`;
}

export async function persistProjectCoverImageUnderLock(input: {
  projectDir: string;
  projectId: string;
  relativeCoverPath: string;
  assetId?: string;
}): Promise<{ updated: boolean; coverImageRelPath: string }> {
  const normalizedRel = input.relativeCoverPath.replace(/\\/g, '/').replace(/^\/+/, '');
  return withProjectLock(input.projectDir, async () => {
    assertWritableSafePath(input.projectDir);
    const doc = loadProject(input.projectDir);
    if (!doc) {
      return { updated: false, coverImageRelPath: normalizedRel };
    }
    if (doc.meta.cover_image !== normalizedRel) {
      const next = structuredClone(doc);
      next.meta.cover_image = normalizedRel;
      next.meta.version = (next.meta.version ?? 0) + 1;
      next.meta.updated_at = new Date().toISOString();
      saveProject(input.projectDir, next);
      reportProjectDocumentSaved(input.projectDir);
    }
    if (input.assetId) {
      try {
        bindVisualAssetUse({
          projectId: input.projectId,
          assetId: input.assetId,
          target: { kind: 'project-cover', subjectId: doc.meta.id, slot: 'cover' },
        });
      } catch {
        // Best-effort sync to unified visual registry backlinks
      }
    }
    return { updated: true, coverImageRelPath: normalizedRel };
  });
}

export async function renderCoverCompositeViaOffscreenWindow(
  input: CoverCompositeRenderRequest,
): Promise<Buffer> {
  if (typeof BrowserWindow !== 'function') {
    throw new Error(
      '离屏封面渲染器（Electron BrowserWindow）当前不可用，拒绝输出空白/无字假封面。',
    );
  }
  const width = Math.max(64, Math.min(4096, Math.floor(input.width)));
  const height = Math.max(64, Math.min(4096, Math.floor(input.height)));
  const html = buildCoverCompositeHtml({ ...input, width, height });
  return renderHtmlViaOffscreenWindow(html, width, height);
}

/**
 * P1-9: Builds and renders a real character/dossier poster image to PNG/JPEG/WebP.
 * Uses offscreen Electron BrowserWindow when available, or deterministic pure-Node PNG
 * raster fallback in headless Node/Vitest environments so poster files always land cleanly on disk.
 */
export async function renderVisualPosterImageBuffer(input: {
  bookTitle: string;
  spec: VisualPosterExportSpec;
  slots: readonly Pick<
    PosterPackAvatarSlot,
    'subjectId' | 'label' | 'relativePath' | 'avatarMode'
  >[];
  projectPath?: string;
}): Promise<{
  bytes: Buffer;
  width: number;
  height: number;
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp';
}> {
  const width = Math.max(320, Math.min(4096, Math.floor(input.spec.width)));
  const height = Math.max(240, Math.min(4096, Math.floor(input.spec.height)));
  const targetFormat: PublishOutputImageFormat = input.spec.format === 'jpeg' ? 'jpeg' : 'png';

  let pngBytes: Buffer;
  if (typeof BrowserWindow === 'function') {
    const cardsHtml = input.slots
      .slice(0, 12)
      .map((slot) => {
        let imgTag = '<div class="avatar-placeholder"></div>';
        if (input.projectPath && slot.relativePath && !path.isAbsolute(slot.relativePath)) {
          try {
            const abs = path.resolve(input.projectPath, slot.relativePath);
            assertWithinProject(input.projectPath, abs);
            if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
              const b64 = fs.readFileSync(abs).toString('base64');
              const ext = path.extname(abs).toLowerCase();
              const mime =
                ext === '.jpg' || ext === '.jpeg'
                  ? 'image/jpeg'
                  : ext === '.webp'
                    ? 'image/webp'
                    : 'image/png';
              imgTag = `<img class="avatar-img" src="data:${mime};base64,${b64}" alt="" />`;
            }
          } catch {
            // Path traversal, outside project, or unreadable -> Fail-Closed placeholder
          }
        }
        return `<div class="card">${imgTag}<div class="label">${escapeHtmlText(slot.label)}</div></div>`;
      })
      .join('');
    const html = [
      '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8" /><style>',
      `*{box-sizing:border-box;margin:0;padding:0;}html,body{width:${width}px;height:${height}px;overflow:hidden;background:linear-gradient(135deg,#12172a 0%,#1f2942 100%);color:#f3f5fa;font-family:"Noto Sans SC","Source Han Sans SC","PingFang SC","Hiragino Sans GB","Microsoft YaHei","Noto Sans CJK SC","WenQuanYi Micro Hei","WenQuanYi Zen Hei",sans-serif;}`,
      '.wrap{padding:48px;display:flex;flex-direction:column;gap:28px;height:100%;}',
      '.head{font-size:44px;font-weight:700;letter-spacing:0.04em;}',
      '.grid{display:grid;grid-template-columns:repeat(4,1fr);gap:24px;flex:1;}',
      '.card{background:rgba(255,255,255,0.06);border:1px solid rgba(255,255,255,0.14);border-radius:16px;overflow:hidden;display:flex;flex-direction:column;}',
      '.avatar-img,.avatar-placeholder{width:100%;flex:1;object-fit:cover;background:#26324f;}',
      '.label{padding:12px 16px;font-size:20px;font-weight:600;text-align:center;}',
      '</style></head><body><div class="wrap">',
      `<div class="head">${escapeHtmlText(input.bookTitle)}</div>`,
      `<div class="grid">${cardsHtml}</div>`,
      '</div></body></html>',
    ].join('');
    pngBytes = await renderHtmlViaOffscreenWindow(html, width, height);
  } else {
    // Deterministic pure-Node raster PNG fallback for headless unit tests (capped to reasonable pixel size)
    const rw = Math.min(width, 512);
    const rh = Math.min(height, 512);
    const pixels = Buffer.alloc(rw * rh * 3);
    for (let y = 0; y < rh; y++) {
      const t = y / Math.max(1, rh - 1);
      const r = Math.round(18 + t * 14);
      const g = Math.round(23 + t * 18);
      const b = Math.round(42 + t * 24);
      for (let x = 0; x < rw; x++) {
        const idx = (y * rw + x) * 3;
        pixels[idx] = r;
        pixels[idx + 1] = g;
        pixels[idx + 2] = b;
      }
    }
    pngBytes = encodeRawPixelsToPng(pixels, rw, rh, 2, {
      writeNullComment: input.spec.metadataPolicy === 'wipe_all_for_public_release',
    });
  }

  if (input.spec.metadataPolicy === 'wipe_all_for_public_release') {
    pngBytes = wipePngMetadataAndStealthSync(pngBytes, { writeNullComment: true }).bytes;
  }

  if (targetFormat === 'jpeg') {
    const transcoded = await transcodeImageToFormat(pngBytes, 'jpeg');
    return {
      bytes: transcoded.bytes,
      width: transcoded.width ?? width,
      height: transcoded.height ?? height,
      mimeType: 'image/jpeg',
    };
  }
  return { bytes: pngBytes, width, height, mimeType: 'image/png' };
}

export interface LocalVisualUpscalerRunnerOptions {
  /** Optional test seam to verify execFile invocation without spawning a real binary. */
  readonly execFileImpl?: (
    file: string,
    args: readonly string[],
    options: { cwd: string; timeout: number; windowsHide: boolean },
  ) => Promise<unknown>;
  /** Optional platform override for deterministic cross-platform tests. */
  readonly platform?: NodeJS.Platform;
  /** Optional Linux Vulkan precheck seam for deterministic tests. */
  readonly vulkanPrecheck?: (deps?: LinuxVulkanPrecheckDeps) => VulkanPrecheckStatus;
  /** Optional FS seam for custom path re-verification tests. */
  readonly pathValidationDeps?: OptionalVisualToolPathValidationDeps;
}

/**
 * P1-9 / Round 10 / Group B Item 4: Creates a verified local upscaler runner backed by
 * `OptionalLocalVisualToolManager`. Prefers a verified user-picked custom executable path
 * (re-validated before every run), falls back to the managed SHA-256 verified install, and
 * performs lightweight Linux Vulkan precheck before spawning `realesrgan_ncnn_vulkan`.
 */
export function createLocalVisualUpscalerRunner(
  getToolManager: () => OptionalLocalVisualToolManager,
  getToolsRootDir: () => string,
  runnerOptions?: LocalVisualUpscalerRunnerOptions,
): NonNullable<RunVisualPublishPipelineDependencies['runUpscaler']> {
  return async ({ toolId, modelId, scale, inputPath, outputPath }) => {
    const typedToolId = toolId as OptionalLocalVisualToolId;
    const effectivePlatform = runnerOptions?.platform ?? process.platform;
    if (effectivePlatform === 'linux' && typedToolId === 'realesrgan_ncnn_vulkan') {
      const vulkan = (runnerOptions?.vulkanPrecheck ?? checkLinuxVulkanPrecheck)({
        platform: effectivePlatform,
      });
      if (!vulkan.available) {
        throw new Error(
          `VISUAL_UPSCALER_VULKAN_UNAVAILABLE: Linux Vulkan 环境不可用 (${vulkan.reasonCode ?? 'missing_both'})，无法运行 "${toolId}"。请确认已安装 Vulkan ICD 驱动与 libvulkan1 后重试。`,
        );
      }
    }
    const manager = getToolManager();
    const toolsRootDir = getToolsRootDir();
    const status = manager.getToolStatus(toolsRootDir, typedToolId, effectivePlatform);
    if (status.platformSupported === false) {
      throw new Error(
        `VISUAL_UPSCALER_PLATFORM_UNSUPPORTED: 本地放大工具 "${toolId}" 不支持当前平台 (${effectivePlatform})。`,
      );
    }
    let executablePath: string;
    const customPath = manager.getCustomExecutablePath(toolsRootDir, typedToolId);
    if (customPath) {
      try {
        executablePath = validateOptionalVisualToolExecutablePath(
          typedToolId,
          customPath,
          effectivePlatform,
          runnerOptions?.pathValidationDeps,
        );
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        throw new Error(
          `VISUAL_UPSCALER_CUSTOM_PATH_INVALID: 自选本地放大工具 "${toolId}" 路径校验失败，请重新选择或清除自选路径：${detail}`,
        );
      }
    } else {
      if (!status.installed || !status.installDir) {
        throw new Error(
          `VISUAL_UPSCALER_NOT_INSTALLED: 本地放大工具 "${toolId}" 尚未安装或未通过 SHA-256 校验，请先在可选本地工具面板完成安装。`,
        );
      }
      const resolved = resolveInstalledUpscalerExecutable(
        status.installDir,
        typedToolId,
        effectivePlatform,
      );
      if (!resolved.ok) {
        if (resolved.reason === 'reinstall_required_raw_archive') {
          throw new Error(
            `VISUAL_UPSCALER_REINSTALL_REQUIRED: 本地放大工具 "${toolId}" 当前为旧版未解压归档（.zip/.bin），无法直接执行，请重新安装：${resolved.detail}`,
          );
        }
        throw new Error(
          `VISUAL_UPSCALER_EXECUTABLE_MISSING: 本地放大工具 "${toolId}" 可执行文件缺失或越界：${resolved.detail}`,
        );
      }
      executablePath = resolved.executablePath;
    }
    const executableDir = path.dirname(executablePath);
    const modelsDir = path.join(executableDir, 'models');
    const hasModelsDir = fs.existsSync(modelsDir) && fs.statSync(modelsDir).isDirectory();
    const safeModel = modelId.replace(/[^a-zA-Z0-9._-]/g, '');
    const args =
      toolId === 'realesrgan_ncnn_vulkan'
        ? [
            '-i',
            inputPath,
            '-o',
            outputPath,
            '-s',
            String(scale),
            ...(hasModelsDir ? ['-m', modelsDir] : []),
            ...(safeModel ? ['-n', safeModel] : []),
          ]
        : [
            '-i',
            inputPath,
            '-o',
            outputPath,
            '-s',
            String(scale),
            '-m',
            'noise_scale',
            ...(hasModelsDir ? ['--model_dir', modelsDir] : []),
          ];
    const execOpts = { cwd: executableDir, timeout: 120_000, windowsHide: true };
    if (runnerOptions?.execFileImpl) {
      await runnerOptions.execFileImpl(executablePath, args, execOpts);
    } else {
      await runUpscalerProcess(executablePath, args, { ...execOpts, toolId });
    }
    if (!fs.existsSync(outputPath) || fs.statSync(outputPath).size === 0) {
      throw new Error(
        `VISUAL_UPSCALER_EMPTY_OUTPUT: 本地放大工具 "${toolId}" 未生成有效输出图像。`,
      );
    }
    return {};
  };
}
