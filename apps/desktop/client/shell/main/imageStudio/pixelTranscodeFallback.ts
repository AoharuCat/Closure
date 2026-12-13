/**
 * Cross-platform image pixel transcode fallback when optional `sharp` is unavailable
 * (notably macOS builds where native `sharp` is omitted).
 *
 * - PNG / JPEG: Electron `nativeImage.createFromBuffer(...)[.resize(...)] -> toPNG() / toJPEG(q)`.
 * - WebP: hidden hardened offscreen `BrowserWindow` + HTML5 Canvas `toDataURL('image/webp', q)`.
 *   NEVER uses `/usr/bin/sips -s format webp` because Apple ImageIO cannot encode WebP.
 */

import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';

export const DEFAULT_OFFSCREEN_WEBP_TIMEOUT_MS = 15_000;
export const DEFAULT_OFFSCREEN_WEBP_MAX_CONCURRENT = 2;

export interface PixelResizeTarget {
  readonly width?: number;
  readonly height?: number;
}

export interface NativeImageLike {
  isEmpty(): boolean;
  getSize?(): { width: number; height: number };
  resize?(options: {
    width?: number;
    height?: number;
    quality?: 'good' | 'better' | 'best';
  }): NativeImageLike;
  toPNG?(): Buffer;
  toJPEG?(quality: number): Buffer;
}

export interface NativeImageModuleLike {
  createFromBuffer(buffer: Buffer): NativeImageLike;
}

export interface OffscreenWebpWindowLike {
  loadURL(url: string): Promise<void>;
  isDestroyed?(): boolean;
  destroy(): void;
  webContents: {
    executeJavaScript(code: string, userGesture?: boolean): Promise<unknown>;
    setWindowOpenHandler?(handler: () => { action: 'deny' }): void;
    on?(event: string, listener: (e: { preventDefault: () => void }) => void): void;
    session?: {
      setPermissionRequestHandler?(
        handler: (_wc: unknown, _perm: string, cb: (allowed: boolean) => void) => void,
      ): void;
      setPermissionCheckHandler?(handler: () => boolean): void;
      webRequest?: {
        onBeforeRequest?(
          listener:
            | ((details: { url?: string }, cb: (resp: { cancel: boolean }) => void) => void)
            | null,
        ): void;
      };
    };
  };
}

export interface PixelTranscodeFallbackDeps {
  readonly nativeImageImpl?: NativeImageModuleLike | null;
  readonly createBrowserWindow?: (options: Record<string, unknown>) => OffscreenWebpWindowLike;
  readonly timeoutMs?: number;
  readonly maxConcurrent?: number;
}

export interface FallbackTranscodeResult {
  readonly bytes: Buffer;
  readonly width?: number;
  readonly height?: number;
}

function loadElectronModule(): {
  nativeImage?: NativeImageModuleLike;
  BrowserWindow?: new (options: Record<string, unknown>) => OffscreenWebpWindowLike;
} | null {
  try {
    return createRequire(import.meta.url)('electron') as {
      nativeImage?: NativeImageModuleLike;
      BrowserWindow?: new (options: Record<string, unknown>) => OffscreenWebpWindowLike;
    };
  } catch {
    return null;
  }
}

function normalizeResizeTarget(
  target?: PixelResizeTarget,
): { width?: number; height?: number } | null {
  const width =
    typeof target?.width === 'number' && Number.isFinite(target.width) && target.width > 0
      ? Math.max(1, Math.min(8192, Math.round(target.width)))
      : undefined;
  const height =
    typeof target?.height === 'number' && Number.isFinite(target.height) && target.height > 0
      ? Math.max(1, Math.min(8192, Math.round(target.height)))
      : undefined;
  if (width === undefined && height === undefined) return null;
  return { ...(width !== undefined ? { width } : {}), ...(height !== undefined ? { height } : {}) };
}

function sniffSourceMime(
  bytes: Buffer,
): 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif' | null {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    return 'image/png';
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    return 'image/jpeg';
  }
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
    bytes.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  if (bytes.length >= 6 && bytes.subarray(0, 3).toString('ascii') === 'GIF') {
    return 'image/gif';
  }
  return null;
}

/**
 * Transcodes (and optionally resizes) an image buffer to PNG using Electron `nativeImage`.
 * Returns `null` if Electron `nativeImage` is unavailable or fails to decode/encode.
 */
export function transcodeToPngWithNativeImage(
  bytes: Buffer,
  options?: PixelResizeTarget & Pick<PixelTranscodeFallbackDeps, 'nativeImageImpl'>,
): FallbackTranscodeResult | null {
  const nativeImageApi =
    options?.nativeImageImpl !== undefined
      ? options.nativeImageImpl
      : loadElectronModule()?.nativeImage;
  if (!nativeImageApi || typeof nativeImageApi.createFromBuffer !== 'function') {
    return null;
  }
  try {
    let img = nativeImageApi.createFromBuffer(bytes);
    if (!img || img.isEmpty()) return null;
    const resizeTarget = normalizeResizeTarget(options);
    if (resizeTarget && typeof img.resize === 'function') {
      img = img.resize({ ...resizeTarget, quality: 'best' });
      if (!img || img.isEmpty()) return null;
    }
    if (typeof img.toPNG !== 'function') return null;
    const out = img.toPNG();
    if (!Buffer.isBuffer(out) || out.length < 8) return null;
    const size = typeof img.getSize === 'function' ? img.getSize() : undefined;
    return {
      bytes: out,
      ...(size && size.width > 0 && size.height > 0
        ? { width: size.width, height: size.height }
        : {}),
    };
  } catch {
    return null;
  }
}

/**
 * Transcodes (and optionally resizes) an image buffer to JPEG using Electron `nativeImage`.
 */
export function transcodeToJpegWithNativeImage(
  bytes: Buffer,
  quality: number,
  options?: PixelResizeTarget & Pick<PixelTranscodeFallbackDeps, 'nativeImageImpl'>,
): FallbackTranscodeResult | null {
  const nativeImageApi =
    options?.nativeImageImpl !== undefined
      ? options.nativeImageImpl
      : loadElectronModule()?.nativeImage;
  if (!nativeImageApi || typeof nativeImageApi.createFromBuffer !== 'function') {
    return null;
  }
  try {
    let img = nativeImageApi.createFromBuffer(bytes);
    if (!img || img.isEmpty()) return null;
    const resizeTarget = normalizeResizeTarget(options);
    if (resizeTarget && typeof img.resize === 'function') {
      img = img.resize({ ...resizeTarget, quality: 'best' });
      if (!img || img.isEmpty()) return null;
    }
    if (typeof img.toJPEG !== 'function') return null;
    const clampedQuality = Math.max(50, Math.min(100, Math.round(quality)));
    const out = img.toJPEG(clampedQuality);
    if (!Buffer.isBuffer(out) || out.length < 2) return null;
    const size = typeof img.getSize === 'function' ? img.getSize() : undefined;
    return {
      bytes: out,
      ...(size && size.width > 0 && size.height > 0
        ? { width: size.width, height: size.height }
        : {}),
    };
  } catch {
    return null;
  }
}

// ── Bounded concurrency semaphore for offscreen WebP Canvas BrowserWindows ──

let activeWebpJobs = 0;
const webpWaitQueue: Array<() => void> = [];

async function withBoundedWebpConcurrency<T>(
  maxConcurrent: number,
  fn: () => Promise<T>,
): Promise<T> {
  const cap = Math.max(1, Math.min(4, Math.floor(maxConcurrent)));
  while (activeWebpJobs >= cap) {
    await new Promise<void>((resolve) => webpWaitQueue.push(resolve));
  }
  activeWebpJobs += 1;
  try {
    return await fn();
  } finally {
    activeWebpJobs = Math.max(0, activeWebpJobs - 1);
    const next = webpWaitQueue.shift();
    if (next) next();
  }
}

const OFFSCREEN_CANVAS_HOST_HTML =
  'data:text/html;charset=utf-8,' +
  encodeURIComponent(
    '<!DOCTYPE html><html><head><meta charset="utf-8">' +
      '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src data:; script-src \'unsafe-inline\';">' +
      '</head><body></body></html>',
  );

function buildCanvasWebpEncodeScript(
  dataUrl: string,
  qualityFloat: number,
  resizeTarget: { width?: number; height?: number } | null,
): string {
  const payloadJson = JSON.stringify({
    dataUrl,
    quality: qualityFloat,
    targetWidth: resizeTarget?.width ?? null,
    targetHeight: resizeTarget?.height ?? null,
  });
  return `(async () => {
    const cfg = ${payloadJson};
    const img = new Image();
    await new Promise((resolve, reject) => {
      img.onload = () => resolve(undefined);
      img.onerror = () => reject(new Error('CANVAS_IMAGE_DECODE_FAILED'));
      img.src = cfg.dataUrl;
    });
    const srcW = img.naturalWidth || img.width;
    const srcH = img.naturalHeight || img.height;
    if (!srcW || !srcH) throw new Error('CANVAS_EMPTY_IMAGE');
    let outW = srcW;
    let outH = srcH;
    if (cfg.targetWidth && cfg.targetHeight) {
      outW = cfg.targetWidth;
      outH = cfg.targetHeight;
    } else if (cfg.targetWidth) {
      outW = cfg.targetWidth;
      outH = Math.max(1, Math.round((srcH * cfg.targetWidth) / srcW));
    } else if (cfg.targetHeight) {
      outH = cfg.targetHeight;
      outW = Math.max(1, Math.round((srcW * cfg.targetHeight) / srcH));
    }
    const canvas = document.createElement('canvas');
    canvas.width = outW;
    canvas.height = outH;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('CANVAS_CONTEXT_UNAVAILABLE');
    ctx.drawImage(img, 0, 0, outW, outH);
    const encoded = canvas.toDataURL('image/webp', cfg.quality);
    return { dataUrl: encoded, width: outW, height: outH };
  })()`;
}

/**
 * Transcodes an image buffer to WebP using a hidden, hardened offscreen Electron
 * `BrowserWindow` + HTML5 `<canvas>` `toDataURL('image/webp', quality)`.
 *
 * Strictly enforces:
 * - Bounded concurrency (`maxConcurrent`, default 2)
 * - Hard timeout (`timeoutMs`, default 15s)
 * - Guaranteed `win.destroy()` + `onBeforeRequest(null)` cleanup in `finally`
 * - Output `data:image/webp;base64,` + RIFF/WEBP header verification
 */
export async function transcodeToWebpViaOffscreenCanvas(
  bytes: Buffer,
  quality: number,
  options?: PixelResizeTarget & PixelTranscodeFallbackDeps,
): Promise<FallbackTranscodeResult | null> {
  const sourceMime = sniffSourceMime(bytes);
  if (!sourceMime) return null;

  const createWin =
    options?.createBrowserWindow ??
    (() => {
      const Ctor = loadElectronModule()?.BrowserWindow;
      return typeof Ctor === 'function' ? (opts: Record<string, unknown>) => new Ctor(opts) : null;
    })();
  if (!createWin) return null;

  const timeoutMs = Math.max(
    100,
    Math.floor(options?.timeoutMs ?? DEFAULT_OFFSCREEN_WEBP_TIMEOUT_MS),
  );
  const maxConcurrent = options?.maxConcurrent ?? DEFAULT_OFFSCREEN_WEBP_MAX_CONCURRENT;
  const qualityFloat = Math.max(0.5, Math.min(1, Math.round(quality) / 100));
  const resizeTarget = normalizeResizeTarget(options);
  const inputDataUrl = `data:${sourceMime};base64,${bytes.toString('base64')}`;

  return withBoundedWebpConcurrency(maxConcurrent, async () => {
    let win: OffscreenWebpWindowLike | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      win = createWin({
        width: 64,
        height: 64,
        show: false,
        frame: false,
        paintWhenInitiallyHidden: true,
        webPreferences: {
          offscreen: true,
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          webSecurity: true,
          partition: `closure-webp-transcode-${randomUUID()}`,
        },
      });
      const ses = win.webContents?.session;
      ses?.setPermissionRequestHandler?.((_wc, _perm, cb) => cb(false));
      ses?.setPermissionCheckHandler?.(() => false);
      ses?.webRequest?.onBeforeRequest?.((details, callback) => {
        const url = typeof details?.url === 'string' ? details.url : '';
        const allowed = url.startsWith('data:') || url === 'about:blank';
        callback({ cancel: !allowed });
      });
      win.webContents?.setWindowOpenHandler?.(() => ({ action: 'deny' }));
      win.webContents?.on?.('will-navigate', (navEvent) => navEvent.preventDefault());
      win.webContents?.on?.('will-attach-webview', (attachEvent) => attachEvent.preventDefault());

      const timeoutPromise = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(
            new Error(
              `VISUAL_WEBP_FALLBACK_TIMEOUT: 离屏 Canvas WebP 转码超过 ${timeoutMs}ms 已中止`,
            ),
          );
        }, timeoutMs);
        (timer as { unref?: () => void }).unref?.();
      });

      const loadPromise = win.loadURL(OFFSCREEN_CANVAS_HOST_HTML);
      void loadPromise.catch(() => undefined);
      await Promise.race([loadPromise, timeoutPromise]);
      const script = buildCanvasWebpEncodeScript(inputDataUrl, qualityFloat, resizeTarget);
      const execPromise = win.webContents.executeJavaScript(script, false);
      void execPromise.catch(() => undefined);
      const result = (await Promise.race([execPromise, timeoutPromise])) as {
        dataUrl?: unknown;
        width?: unknown;
        height?: unknown;
      } | null;

      if (!result || typeof result.dataUrl !== 'string') return null;
      const prefix = 'data:image/webp;base64,';
      if (!result.dataUrl.startsWith(prefix)) return null;
      const outBuf = Buffer.from(result.dataUrl.slice(prefix.length), 'base64');
      if (
        outBuf.length < 12 ||
        outBuf.subarray(0, 4).toString('ascii') !== 'RIFF' ||
        outBuf.subarray(8, 12).toString('ascii') !== 'WEBP'
      ) {
        return null;
      }
      return {
        bytes: outBuf,
        ...(typeof result.width === 'number' && result.width > 0 ? { width: result.width } : {}),
        ...(typeof result.height === 'number' && result.height > 0
          ? { height: result.height }
          : {}),
      };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (win) {
        try {
          win.webContents?.session?.webRequest?.onBeforeRequest?.(null);
        } catch {
          // Best-effort cleanup
        }
        try {
          if (typeof win.isDestroyed !== 'function' || !win.isDestroyed()) {
            win.destroy();
          }
        } catch {
          // Best-effort cleanup
        }
      }
    }
  });
}
