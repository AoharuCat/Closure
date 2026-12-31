/**
 * Tier-0 Cross-Host L4 Media & Research Inversion Ports (`L4MediaPorts`) — ZERO Electron imports.
 *
 * Decouples `@closure/media-research` (Layer 4) from Layer 6 desktop singletons and Electron
 * desktop APIs (`BrowserWindow`, `dialog`, `nativeImage`, `clipboard`, `researchSession`,
 * `fs/projectWatcher.registerSelfWrite`, `research/mineruAutoRoute.tryAutoParseWebPdf`, and
 * `platform/electronPdfRenderer.extractEmbeddedPdfImages`):
 * - Desktop Electron (`apps/desktop/client/shell`) registers real implementations at bootstrap.
 * - BS Mode 2 headless servers (`apps/server`) and pure-Node tests omit desktop-only bindings
 *   and receive fail-closed / typed unavailable defaults without crashing.
 */

import type {
  PiNativeGlobalMaterialParserOriginal,
  PiNativeGlobalMaterialPublication,
} from '@closure/shared-contracts';
import type { RasterizedPdfPageImage } from './mediaHostPort';

/** Minimal structural port for L6 `GlobalMaterialOwnerRuntime.captureParserOriginal`. */
export interface L4DocumentParsePublicationOwner {
  captureParserOriginal(input: {
    readonly sourcePath: string;
    readonly registeredMaterialRevision: string;
    readonly derivedContentProof?: string;
    readonly rawSourceWitness: string;
    readonly publication?: PiNativeGlobalMaterialPublication;
  }): PiNativeGlobalMaterialParserOriginal;
}

export interface L4OpenDialogFilter {
  readonly name: string;
  readonly extensions: string[];
}

export interface L4OpenDialogOptions {
  readonly title?: string;
  readonly properties?: Array<'openFile' | 'openDirectory' | 'multiSelections' | 'showHiddenFiles'>;
  readonly filters?: L4OpenDialogFilter[];
}

export interface L4OpenDialogResult {
  readonly canceled: boolean;
  readonly filePaths: string[];
}

export interface L4DecodedImageInfo {
  readonly empty: boolean;
  readonly width: number;
  readonly height: number;
}

export type L4ResearchUrlSyncDecision =
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      readonly reason: 'invalid-url' | 'scheme' | 'private-ip';
      readonly message: string;
    };

/**
 * Synchronous protocol-only URL guard shared by `researchSession` and `renderCapture`.
 * Pure (zero Electron imports) so L4 can enforce it even before L6 registers custom rules.
 */
export function defaultEvaluateResearchUrlSync(
  rawUrl: string,
  options: {
    isMainFrame?: boolean;
    allowlist?: readonly string[];
    useSessionAllowlist?: boolean;
  } = {},
): L4ResearchUrlSyncDecision {
  const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (trimmed.toLowerCase() === 'about:blank') return { allowed: true };

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { allowed: false, reason: 'invalid-url', message: `URL 格式非法：${rawUrl}` };
  }

  const isMainFrame = options.isMainFrame === true;
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    if (!isMainFrame && (parsed.protocol === 'data:' || parsed.protocol === 'blob:')) {
      return { allowed: true };
    }
    return {
      allowed: false,
      reason: 'scheme',
      message: `非 http/https 协议已拦截（${parsed.protocol}）：${rawUrl}`,
    };
  }

  return { allowed: true };
}

export interface L4MediaPorts {
  /** Registers an internal self-write path with Layer 6's project file watcher (no-op headless). */
  registerSelfWrite?(filePath: string): void;
  /** Opens a native file/directory picker dialog (headless returns canceled). */
  pickOpenDialog?(opts: L4OpenDialogOptions, ownerWindow?: unknown): Promise<L4OpenDialogResult>;
  /** Decodes image bytes to inspect emptiness and pixel dimensions (Electron `nativeImage`). */
  inspectImageBuffer?(buffer: Buffer): L4DecodedImageInfo;
  /** Decodes image bytes into raw BGRA bitmap pixels (Electron `nativeImage.toBitmap()`). */
  decodeImageToBgra?(buffer: Buffer): { width: number; height: number; bgra: Buffer } | null;
  /** Optional host `nativeImage`-compatible module for pixel transcode fallbacks. */
  getNativeImageModule?(): unknown;
  /** Optional factory creating a hardened offscreen window for WebP canvas transcoding. */
  createOffscreenWebpWindow?(options: Record<string, unknown>): unknown;
  /** Decodes, downscales to `maxEdge`, and encodes as PNG bytes (Electron `nativeImage`). */
  resizeImageBufferToPng?(
    buffer: Buffer,
    maxEdge: number,
    width: number,
    height: number,
  ): Buffer | null;
  /** Encodes an image buffer to PNG bytes without resizing (Electron `nativeImage`). */
  encodeImageBufferToPng?(buffer: Buffer): Buffer | null;
  /** Best-effort copy of PNG bytes to the system clipboard. */
  copyPngToClipboard?(pngBytes: Buffer): Promise<boolean> | boolean;
  /** Optional override for synchronous URL protocol guard (defaults to `defaultEvaluateResearchUrlSync`). */
  evaluateResearchUrlSync?(
    rawUrl: string,
    options?: {
      isMainFrame?: boolean;
      allowlist?: readonly string[];
      useSessionAllowlist?: boolean;
    },
  ): L4ResearchUrlSyncDecision;
  /** Computes opaque sha256 context token for the active research session + proxy route (fail-closed `null`). */
  resolveResearchSessionContextToken?(url: string): Promise<string | null>;
  /** Checks whether the active research session holds cookies for `url` (fail-closed `true`). */
  researchSessionHasCookies?(url: string): Promise<boolean>;
  /** Creates a sandboxed offscreen render window adapted to L4's `RenderWindow` contract. */
  createResearchRenderWindow?(options: Record<string, unknown>): unknown;
  /** Auto-parses fetched web PDFs via MinerU (Layer 6 `research/mineruAutoRoute.tryAutoParseWebPdf`). */
  tryAutoParseWebPdf?(
    pathname: string,
    bytes: Uint8Array,
    signal: AbortSignal,
    projectDir?: string,
  ): Promise<string | null>;
  /** Extracts embedded raster images from PDFs (Layer 6 `platform/electronPdfRenderer.extractEmbeddedPdfImages`). */
  extractEmbeddedPdfImages?(pdfBytes: Buffer, maxPages: number): readonly RasterizedPdfPageImage[];
}

const SYM = Symbol.for('closure.l4MediaPorts');

export function registerL4MediaPorts(ports: L4MediaPorts): L4MediaPorts {
  const existing = getL4MediaPorts();
  const merged: L4MediaPorts = { ...existing, ...ports };
  (globalThis as Record<symbol, unknown>)[SYM] = merged;
  return merged;
}

export function getL4MediaPorts(): L4MediaPorts {
  return ((globalThis as Record<symbol, unknown>)[SYM] as L4MediaPorts | undefined) ?? {};
}

export function registerSelfWriteViaPort(filePath: string): void {
  try {
    getL4MediaPorts().registerSelfWrite?.(filePath);
  } catch {
    // Best-effort watcher suppression
  }
}

export function evaluateResearchUrlSyncViaPort(
  rawUrl: string,
  options?: { isMainFrame?: boolean; allowlist?: readonly string[]; useSessionAllowlist?: boolean },
): L4ResearchUrlSyncDecision {
  const custom = getL4MediaPorts().evaluateResearchUrlSync;
  return custom ? custom(rawUrl, options) : defaultEvaluateResearchUrlSync(rawUrl, options);
}

export function resetL4MediaPortsForTest(): void {
  delete (globalThis as Record<symbol, unknown>)[SYM];
}
