/**
 * Tier-0 Cross-Host Media & Offscreen Render Port (`MediaHostPort`) — ZERO Electron imports.
 *
 * Decouples Layer 4 (`media-research`: `renderCapture`, `visualCoverAndPosterRenderer`,
 * `netFetch`, `researchSession`, `windowsNativeOcr` PDF page rasterizer) from Electron's
 * `BrowserWindow`, `nativeImage`, `net.fetch`, and `session`:
 * - Desktop Electron injects hidden sandboxed `BrowserWindow`, `nativeImage`, and `net.fetch`.
 * - BS Mode 2 headless server injects `undici` / `globalThis.fetch` and optional Playwright/sharp,
 *   or returns typed `{ supported: false }` without crashing.
 */

export interface OffscreenHtmlRenderRequest {
  readonly html: string;
  readonly width: number;
  readonly height: number;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export type OffscreenHtmlRenderResult =
  | { readonly supported: true; readonly pngBytes: Buffer }
  | { readonly supported: false; readonly reason: string };

export interface RenderedPageCaptureRequest {
  readonly url: string;
  readonly width?: number;
  readonly height?: number;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export type RenderedPageCaptureResult =
  | {
      readonly supported: true;
      readonly ok: true;
      readonly text: string;
      readonly screenshotPngs: readonly Buffer[];
    }
  | { readonly supported: true; readonly ok: false; readonly error: string }
  | { readonly supported: false; readonly reason: string };

export interface RasterizedPdfPageImage {
  readonly bytes: Buffer;
  readonly ext: '.png' | '.jpg';
}

export interface ImageResizeRequest {
  readonly bytes: Buffer | Uint8Array;
  readonly width?: number;
  readonly height?: number;
  readonly quality?: 'good' | 'better' | 'best';
}

export type ImageResizeResult =
  | {
      readonly supported: true;
      readonly pngBytes: Buffer;
      readonly width: number;
      readonly height: number;
    }
  | { readonly supported: false; readonly reason: string };

export interface MediaHostPort {
  /** System proxy & OS CA-aware HTTP fetch (Electron `net.fetch` or Node `undici`/`fetch`). */
  systemFetch(url: string, init?: RequestInit): Promise<Response>;
  /** Resolves proxy directive for `targetUrl` from host network session, if available. */
  resolveSessionProxy?(targetUrl: string): Promise<string | undefined>;
  /** Renders self-contained HTML into a PNG buffer (covers/posters). */
  renderOffscreenHtmlToPng?(req: OffscreenHtmlRenderRequest): Promise<OffscreenHtmlRenderResult>;
  /** Captures a sandboxed rendered webpage (dual-channel text + segmented screenshots). */
  captureRenderedWebPage?(req: RenderedPageCaptureRequest): Promise<RenderedPageCaptureResult>;
  /** Rasterizes scanned PDF pages into images for offline OCR fallback. */
  renderPdfPagesToImages?(
    pdfBytes: Buffer,
    maxPages: number,
    signal?: AbortSignal,
  ): Promise<readonly RasterizedPdfPageImage[]>;
  /** Decodes/resizes an image buffer into PNG bytes. */
  decodeAndResizeImage?(req: ImageResizeRequest): Promise<ImageResizeResult>;
}

export interface HeadlessMediaHostPortOptions {
  readonly fetchFn?: (url: string, init?: RequestInit) => Promise<Response>;
  readonly resolveSessionProxy?: (targetUrl: string) => Promise<string | undefined>;
  readonly renderOffscreenHtmlToPng?: MediaHostPort['renderOffscreenHtmlToPng'];
  readonly captureRenderedWebPage?: MediaHostPort['captureRenderedWebPage'];
  readonly renderPdfPagesToImages?: MediaHostPort['renderPdfPagesToImages'];
  readonly decodeAndResizeImage?: MediaHostPort['decodeAndResizeImage'];
}

const SYM = Symbol.for('closure.mediaHostPort');

/**
 * Creates a BS Mode 2 headless-safe `MediaHostPort` backed by standard `fetch` and graceful
 * `{ supported: false }` responses whenever optional Playwright/sharp renderers are absent.
 */
export function createHeadlessMediaHostPort(
  options: HeadlessMediaHostPortOptions = {},
): MediaHostPort {
  const fetchFn =
    options.fetchFn ?? ((url: string, init?: RequestInit) => globalThis.fetch(url, init));
  return {
    systemFetch: (url, init) => fetchFn(url, init),
    ...(options.resolveSessionProxy ? { resolveSessionProxy: options.resolveSessionProxy } : {}),
    renderOffscreenHtmlToPng:
      options.renderOffscreenHtmlToPng ??
      (async () => ({ supported: false, reason: 'headless-offscreen-renderer-unavailable' })),
    captureRenderedWebPage:
      options.captureRenderedWebPage ??
      (async () => ({ supported: false, reason: 'headless-page-capture-unavailable' })),
    renderPdfPagesToImages: options.renderPdfPagesToImages ?? (async () => []),
    decodeAndResizeImage:
      options.decodeAndResizeImage ??
      (async () => ({ supported: false, reason: 'headless-native-image-unavailable' })),
  };
}

export function registerMediaHostPort(port: MediaHostPort): MediaHostPort {
  (globalThis as Record<symbol, unknown>)[SYM] = port;
  return port;
}

export function getMediaHostPort(): MediaHostPort | undefined {
  return (globalThis as Record<symbol, unknown>)[SYM] as MediaHostPort | undefined;
}

/** Returns registered `MediaHostPort`, or falls back to headless-safe standard fetch port. */
export function resolveMediaHostPort(): MediaHostPort {
  return getMediaHostPort() ?? createHeadlessMediaHostPort();
}

/** Fail-Closed lookup requiring an explicitly registered `MediaHostPort`. */
export function requireMediaHostPort(): MediaHostPort {
  const port = getMediaHostPort();
  if (!port) {
    throw new Error('core-port-unregistered:mediaHostPort');
  }
  return port;
}

export function resetMediaHostPortForTest(): void {
  delete (globalThis as Record<symbol, unknown>)[SYM];
}
