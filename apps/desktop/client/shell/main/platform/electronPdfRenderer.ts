/**
 * Electron hidden-window PDF page rasterizer & pure embedded-image extractor (Layer 6 desktop shell).
 *
 * Extracted from legacy `research/windowsNativeOcr.ts` so `MediaHostPort.renderPdfPagesToImages`
 * supplies real scanned-PDF page images without coupling `research/nativeOcr.ts` to Electron.
 */

import { createHash, randomBytes } from 'node:crypto';
import { unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { inflateSync } from 'node:zlib';
import type { RasterizedPdfPageImage } from '@closure/shell-core/core/mediaHostPort';

export type { RasterizedPdfPageImage };

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_IEND = Buffer.from([0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
const JPEG_SOI = Buffer.from([0xff, 0xd8, 0xff]);
const JPEG_EOI = Buffer.from([0xff, 0xd9]);

function trimPdfStreamSlice(raw: Buffer): Buffer {
  let start = 0;
  if (raw[0] === 0x0d && raw[1] === 0x0a) start = 2;
  else if (raw[0] === 0x0a || raw[0] === 0x0d) start = 1;
  let end = raw.length;
  if (end > start && raw[end - 1] === 0x0a) {
    end -= 1;
    if (end > start && raw[end - 1] === 0x0d) end -= 1;
  } else if (end > start && raw[end - 1] === 0x0d) {
    end -= 1;
  }
  return raw.subarray(start, end);
}

/**
 * Extracts embedded raster scan streams (JPEG / PNG, direct or Flate-wrapped)
 * from a PDF buffer in document order without spawning external binaries.
 */
export function extractEmbeddedPdfImages(
  pdfInput: Buffer | Uint8Array,
  maxImages = 8,
): RasterizedPdfPageImage[] {
  const buf = Buffer.isBuffer(pdfInput) ? pdfInput : Buffer.from(pdfInput);
  const limit = Math.max(1, Math.min(maxImages, 20));
  const found: RasterizedPdfPageImage[] = [];
  const streamToken = Buffer.from('stream', 'ascii');
  const endstreamToken = Buffer.from('endstream', 'ascii');

  let cursor = 0;
  while (cursor < buf.length && found.length < limit) {
    const sIdx = buf.indexOf(streamToken, cursor);
    if (sIdx < 0) break;
    if (sIdx >= 3 && buf.subarray(sIdx - 3, sIdx).equals(Buffer.from('end', 'ascii'))) {
      cursor = sIdx + streamToken.length;
      continue;
    }
    const bodyStart = sIdx + streamToken.length;
    const eIdx = buf.indexOf(endstreamToken, bodyStart);
    if (eIdx < 0) break;

    let slice = trimPdfStreamSlice(buf.subarray(bodyStart, eIdx));
    cursor = eIdx + endstreamToken.length;
    if (slice.length < 32 || slice.length > 25 * 1024 * 1024) continue;

    if (!slice.subarray(0, 3).equals(JPEG_SOI) && !slice.subarray(0, 8).equals(PNG_SIG)) {
      if (slice[0] === 0x78 && slice.length <= 10 * 1024 * 1024) {
        try {
          slice = inflateSync(slice, { maxOutputLength: 20 * 1024 * 1024 });
        } catch {
          continue;
        }
      } else {
        continue;
      }
    }

    if (slice.length >= 32 && slice.subarray(0, 3).equals(JPEG_SOI)) {
      const eoi = slice.lastIndexOf(JPEG_EOI);
      const jpeg = eoi > 0 ? slice.subarray(0, eoi + 2) : slice;
      found.push({ bytes: Buffer.from(jpeg), ext: '.jpg' });
      continue;
    }
    if (slice.length >= 32 && slice.subarray(0, 8).equals(PNG_SIG)) {
      const iend = slice.indexOf(PNG_IEND);
      const png = iend > 0 ? slice.subarray(0, iend + PNG_IEND.length) : slice;
      found.push({ bytes: Buffer.from(png), ext: '.png' });
    }
  }
  return found;
}

export interface HiddenPdfRenderDeps {
  readonly electronMod?: Partial<typeof import('electron')>;
  readonly isElectronRuntime?: boolean;
  readonly detectPageCount?: (pdfBytes: Buffer, signal?: AbortSignal) => Promise<number | null>;
  readonly pageLoadTimeoutMs?: number;
  readonly settleDelayMs?: number;
}

async function detectPdfPageCountViaPdfjs(
  pdfBytes: Buffer,
  signal?: AbortSignal,
): Promise<number | null> {
  if (signal?.aborted) return null;
  try {
    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const task = pdfjs.getDocument({ data: new Uint8Array(pdfBytes), useSystemFonts: false });
    if (signal?.aborted) {
      await task.destroy().catch(() => {});
      return null;
    }
    const doc = await task.promise;
    const pages =
      typeof doc.numPages === 'number' && Number.isInteger(doc.numPages) && doc.numPages > 0
        ? doc.numPages
        : null;
    await doc.cleanup().catch(() => {});
    await task.destroy().catch(() => {});
    return pages;
  } catch {
    return null;
  }
}

async function raceWithTimeoutAndAbort<T>(
  operation: Promise<T>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) throw new Error('pdf-ocr-aborted');
  let timer: ReturnType<typeof setTimeout> | null = null;
  let onAbort: (() => void) | null = null;
  const guard = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('pdf-load-timeout')), timeoutMs);
    if (signal) {
      onAbort = () => reject(new Error('pdf-ocr-aborted'));
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
  try {
    return await Promise.race([operation, guard]);
  } finally {
    if (timer) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
  }
}

export async function renderPdfViaHiddenElectronWindow(
  pdfBytes: Buffer,
  maxPages: number,
  signal?: AbortSignal,
  deps?: HiddenPdfRenderDeps,
): Promise<RasterizedPdfPageImage[]> {
  const isElectron = deps?.isElectronRuntime ?? Boolean(process.versions?.electron);
  if (!isElectron || signal?.aborted) return [];
  let tempPdfPath: string | null = null;
  let win: Electron.BrowserWindow | null = null;
  try {
    const electronMod = deps?.electronMod ?? (await import('electron'));
    if (typeof electronMod.BrowserWindow !== 'function' || !electronMod.app?.isReady?.()) {
      return [];
    }
    tempPdfPath = path.join(
      os.tmpdir(),
      `closure-pdf-ocr-${Date.now()}-${randomBytes(6).toString('hex')}.pdf`,
    );
    await writeFile(tempPdfPath, pdfBytes);
    const ocrPartition = `closure-pdf-ocr-${Date.now()}-${randomBytes(4).toString('hex')}`;
    const ocrSession = electronMod.session?.fromPartition?.(ocrPartition, { cache: false });
    if (ocrSession) {
      ocrSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
      ocrSession.setPermissionCheckHandler(() => false);
      ocrSession.on('will-download', (event, item) => {
        event.preventDefault();
        try {
          item.cancel();
        } catch {
          // Best-effort cancel.
        }
      });
    }

    win = new electronMod.BrowserWindow({
      show: false,
      width: 1240,
      height: 1754,
      paintWhenInitiallyHidden: true,
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true,
        plugins: true,
        partition: ocrPartition,
      },
    });
    if (!win) return [];
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (event) => event.preventDefault());
    win.webContents.on('will-attach-webview', (event) => event.preventDefault());
    if (!ocrSession) {
      win.webContents.session.setPermissionRequestHandler((_wc, _permission, callback) =>
        callback(false),
      );
      win.webContents.session.setPermissionCheckHandler(() => false);
      win.webContents.session.on('will-download', (event, item) => {
        event.preventDefault();
        try {
          item.cancel();
        } catch {
          // Best-effort cancel.
        }
      });
    }

    const detectedPages = await (deps?.detectPageCount ?? detectPdfPageCountViaPdfjs)(
      pdfBytes,
      signal,
    );
    if (signal?.aborted) return [];
    const clampedMax = Math.max(1, Math.min(maxPages, 20));
    const targetPages = detectedPages
      ? Math.max(1, Math.min(clampedMax, detectedPages))
      : Math.max(1, Math.min(clampedMax, 8));
    const pageLoadTimeoutMs = Math.max(500, deps?.pageLoadTimeoutMs ?? 6_000);
    const settleDelayMs = Math.max(0, deps?.settleDelayMs ?? 350);
    const baseFileUrl = pathToFileURL(tempPdfPath).toString();

    const out: RasterizedPdfPageImage[] = [];
    const seenDigests = new Set<string>();
    let previousDigest: string | null = null;

    for (let pageNumber = 1; pageNumber <= targetPages; pageNumber += 1) {
      if (signal?.aborted) break;
      if (pageNumber > 1) {
        await raceWithTimeoutAndAbort(
          win.webContents.loadURL('about:blank'),
          pageLoadTimeoutMs,
          signal,
        );
        if (signal?.aborted) break;
      }
      const pageUrl = `${baseFileUrl}#page=${pageNumber}&view=FitH`;
      await raceWithTimeoutAndAbort(win.webContents.loadURL(pageUrl), pageLoadTimeoutMs, signal);
      if (signal?.aborted) break;
      if (settleDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, settleDelayMs));
        if (signal?.aborted) break;
      }
      const png = (await win.webContents.capturePage()).toPNG();
      if (!png || png.length === 0) continue;
      const digest = createHash('sha256').update(png).digest('hex');
      if (pageNumber > 1 && (digest === previousDigest || seenDigests.has(digest))) break;
      previousDigest = digest;
      seenDigests.add(digest);
      out.push({ bytes: png, ext: '.png' });
    }
    return out;
  } catch {
    return [];
  } finally {
    try {
      if (win && (typeof win.isDestroyed !== 'function' || !win.isDestroyed())) win.destroy();
    } catch {
      // Ignore teardown errors.
    }
    if (tempPdfPath) await unlink(tempPdfPath).catch(() => undefined);
  }
}
