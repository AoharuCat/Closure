/**
 * Zero-footprint Windows 10/11 native offline OCR via WinRT `Windows.Media.Ocr`.
 *
 * Security & runtime invariants:
 * - Non-Windows hosts immediately return `null` without spawning any child process.
 * - `powershell.exe` is invoked with fixed arguments (`-NoProfile -NonInteractive -WindowStyle Hidden`)
 *   and `windowsHide: true` so no console window ever flashes.
 * - The target image path is NEVER interpolated into the PowerShell command string;
 *   it is passed strictly through the `CLOSURE_OCR_IMAGE_PATH` environment variable
 *   to eliminate command-injection surfaces on arbitrary filenames.
 * - Bounded by a hard 15s timeout (and optional caller `AbortSignal`); any missing
 *   language pack, corrupt image, or WinRT error degrades cleanly to `null`.
 */

import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { inflateSync } from 'node:zlib';

export const WINDOWS_OCR_TIMEOUT_MS = 15_000;

export const WINDOWS_OCR_IMAGE_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.webp', '.bmp'] as const;
export type WindowsOcrImageExtension = (typeof WINDOWS_OCR_IMAGE_EXTENSIONS)[number];

const SUPPORTED_EXT_SET = new Set<string>(WINDOWS_OCR_IMAGE_EXTENSIONS);

/**
 * Fixed PowerShell WinRT OCR script. Reads the image path strictly from
 * `$env:CLOSURE_OCR_IMAGE_PATH` — zero dynamic string concatenation.
 */
export const WINDOWS_NATIVE_OCR_PS_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
  '$OutputEncoding = [System.Text.Encoding]::UTF8',
  '$imgPath = $env:CLOSURE_OCR_IMAGE_PATH',
  'if ([string]::IsNullOrWhiteSpace($imgPath) -or -not (Test-Path -LiteralPath $imgPath -PathType Leaf)) { exit 2 }',
  'Add-Type -AssemblyName System.Runtime.WindowsRuntime',
  '$null = [Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime]',
  '$null = [Windows.Storage.Streams.IRandomAccessStream, Windows.Storage.Streams, ContentType = WindowsRuntime]',
  '$null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType = WindowsRuntime]',
  '$null = [Windows.Graphics.Imaging.SoftwareBitmap, Windows.Graphics.Imaging, ContentType = WindowsRuntime]',
  '$null = [Windows.Globalization.Language, Windows.Globalization, ContentType = WindowsRuntime]',
  '$null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]',
  '$null = [Windows.Media.Ocr.OcrResult, Windows.Foundation, ContentType = WindowsRuntime]',
  "$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' })[0]",
  'function Await-WinRt($op, [Type]$resultType) {',
  '  $netTask = $asTaskGeneric.MakeGenericMethod($resultType).Invoke($null, @($op))',
  '  $netTask.Wait(-1) | Out-Null',
  '  return $netTask.Result',
  '}',
  '$engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()',
  'if ($null -eq $engine) {',
  "  foreach ($tag in @('zh-Hans-CN', 'zh-CN', 'en-US')) {",
  '    try {',
  '      $lang = New-Object Windows.Globalization.Language($tag)',
  '      if ([Windows.Media.Ocr.OcrEngine]::IsLanguageSupported($lang)) {',
  '        $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($lang)',
  '        if ($null -ne $engine) { break }',
  '      }',
  '    } catch {}',
  '  }',
  '}',
  'if ($null -eq $engine) { exit 3 }',
  '$fullPath = [System.IO.Path]::GetFullPath($imgPath)',
  '$file = Await-WinRt ([Windows.Storage.StorageFile]::GetFileFromPathAsync($fullPath)) ([Windows.Storage.StorageFile])',
  '$stream = Await-WinRt ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])',
  'try {',
  '  $decoder = Await-WinRt ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])',
  '  $bitmap = Await-WinRt ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])',
  '  try {',
  '    $ocrResult = Await-WinRt ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])',
  '    if ($null -ne $ocrResult -and $null -ne $ocrResult.Lines) {',
  '      $lines = @()',
  '      foreach ($line in $ocrResult.Lines) {',
  '        if (-not [string]::IsNullOrWhiteSpace($line.Text)) {',
  '          $lines += $line.Text.Trim()',
  '        }',
  '      }',
  '      [Console]::Out.Write(($lines -join "`n"))',
  '    }',
  '  } finally {',
  '    if ($null -ne $bitmap) { $bitmap.Dispose() }',
  '  }',
  '} finally {',
  '  if ($null -ne $stream) { $stream.Dispose() }',
  '}',
].join('\n');

export const WINDOWS_NATIVE_OCR_ARGS: readonly string[] = [
  '-NoProfile',
  '-NonInteractive',
  '-WindowStyle',
  'Hidden',
  '-Command',
  WINDOWS_NATIVE_OCR_PS_SCRIPT,
];

export interface WindowsOcrExecOptions {
  env: NodeJS.ProcessEnv;
  timeout: number;
  windowsHide: true;
  maxBuffer: number;
  signal?: AbortSignal;
}

export type WindowsOcrExecFn = (
  file: string,
  args: readonly string[],
  options: WindowsOcrExecOptions,
) => Promise<{ stdout: string; stderr: string }>;

export interface WindowsNativeOcrOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Test seam for platform gating (defaults to `process.platform`). */
  platform?: NodeJS.Platform;
  /** Test seam for file existence check (defaults to `fs.existsSync`). */
  fileExists?: (filePath: string) => boolean;
  /** Test seam for subprocess execution (defaults to `child_process.execFile`). */
  execFileFn?: WindowsOcrExecFn;
}

export function isWindowsOcrSupportedImagePath(filePath: string): boolean {
  if (typeof filePath !== 'string' || !filePath.trim()) return false;
  const ext = path.extname(filePath.trim()).toLowerCase();
  return SUPPORTED_EXT_SET.has(ext);
}

/**
 * Windows.Media.Ocr inserts spaces between adjacent CJK characters in lines;
 * collapse CJK-to-CJK whitespace while keeping Latin word spacing intact.
 */
export function normalizeWindowsOcrText(raw: string): string {
  return raw
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .replace(
      /([\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uff00-\uffef])[ \t]+(?=[\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uff00-\uffef])/g,
      '$1',
    )
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join('\n')
    .trim();
}

const defaultExecFileFn: WindowsOcrExecFn = (file, args, options) =>
  new Promise((resolve, reject) => {
    execFile(
      file,
      [...args],
      {
        encoding: 'utf8',
        env: options.env,
        timeout: options.timeout,
        windowsHide: options.windowsHide,
        maxBuffer: options.maxBuffer,
        signal: options.signal,
      },
      (error, stdout, stderr) => {
        if (error) {
          reject(error);
          return;
        }
        resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
      },
    );
  });

/**
 * Extract text from a local `.png/.jpg/.jpeg/.webp/.bmp` image via Windows
 * native offline WinRT OCR. Returns `null` when not on Windows, when the
 * language pack is unavailable, when no text is recognized, or on any error.
 */
export async function runWindowsNativeOcr(
  imagePath: string,
  options: WindowsNativeOcrOptions = {},
): Promise<string | null> {
  const platform = options.platform ?? process.platform;
  if (platform !== 'win32') return null;
  if (options.signal?.aborted) return null;
  if (!isWindowsOcrSupportedImagePath(imagePath)) return null;

  const resolvedPath = path.resolve(imagePath);
  const exists = options.fileExists ?? existsSync;
  if (!exists(resolvedPath)) return null;

  const timeout = Math.max(1_000, Math.min(options.timeoutMs ?? WINDOWS_OCR_TIMEOUT_MS, 60_000));
  const execFn = options.execFileFn ?? defaultExecFileFn;

  try {
    const { stdout } = await execFn('powershell.exe', WINDOWS_NATIVE_OCR_ARGS, {
      env: {
        ...process.env,
        CLOSURE_OCR_IMAGE_PATH: resolvedPath,
      },
      timeout,
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
      signal: options.signal,
    });
    const normalized = normalizeWindowsOcrText(stdout);
    return normalized.length > 0 ? normalized : null;
  } catch {
    return null;
  }
}

/**
 * Convenience wrapper for in-memory image bytes (e.g. rendered PDF pages):
 * writes a temporary image file in `os.tmpdir()`, runs `runWindowsNativeOcr`,
 * and removes the temporary file unconditionally in `finally`.
 */
export async function runWindowsNativeOcrBuffer(
  bytes: Buffer | Uint8Array,
  extension: WindowsOcrImageExtension = '.png',
  options: WindowsNativeOcrOptions = {},
): Promise<string | null> {
  const platform = options.platform ?? process.platform;
  if (platform !== 'win32') return null;
  if (options.signal?.aborted) return null;
  if (!bytes || bytes.byteLength === 0) return null;
  const ext = SUPPORTED_EXT_SET.has(extension) ? extension : '.png';

  const tempPath = path.join(
    os.tmpdir(),
    `closure-win-ocr-${Date.now()}-${randomBytes(6).toString('hex')}${ext}`,
  );
  try {
    writeFileSync(tempPath, bytes);
    return await runWindowsNativeOcr(tempPath, options);
  } catch {
    return null;
  } finally {
    try {
      unlinkSync(tempPath);
    } catch {
      // Best-effort cleanup.
    }
  }
}

export interface EmbeddedPdfImage {
  bytes: Buffer;
  ext: WindowsOcrImageExtension;
}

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
 * Extract embedded raster scan streams (DCTDecode JPEG / PNG, direct or Flate-wrapped)
 * from a PDF buffer in document order without spawning external binaries.
 */
export function extractEmbeddedPdfImages(
  pdfInput: Buffer | Uint8Array,
  maxImages = 8,
): EmbeddedPdfImage[] {
  const buf = Buffer.isBuffer(pdfInput) ? pdfInput : Buffer.from(pdfInput);
  const limit = Math.max(1, Math.min(maxImages, 20));
  const found: EmbeddedPdfImage[] = [];
  const streamToken = Buffer.from('stream', 'ascii');
  const endstreamToken = Buffer.from('endstream', 'ascii');

  let cursor = 0;
  while (cursor < buf.length && found.length < limit) {
    const sIdx = buf.indexOf(streamToken, cursor);
    if (sIdx < 0) break;
    // Avoid matching 'endstream' as 'stream'.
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

    // Try inflating small/medium zlib-wrapped streams if not already JPEG/PNG.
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
  if (signal?.aborted) {
    throw new Error('pdf-ocr-aborted');
  }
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
): Promise<EmbeddedPdfImage[]> {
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
    writeFileSync(tempPdfPath, pdfBytes);
    // Use a dedicated ephemeral in-memory partition (never defaultSession) so PDF rendering
    // gets isolated permission & session-level will-download locks (M-P1-04).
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
          // Best-effort cancel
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
          // Best-effort cancel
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

    const out: EmbeddedPdfImage[] = [];
    const seenDigests = new Set<string>();
    let previousDigest: string | null = null;

    for (let pageNumber = 1; pageNumber <= targetPages; pageNumber += 1) {
      if (signal?.aborted) break;
      // Chromium's built-in PDF viewer runs in an isolated guest embed where `window.scrollTo`
      // is a no-op, and direct fragment changes (`#page=1` -> `#page=2`) can be treated as
      // same-document navigations without reloading the viewer. Reset via `about:blank` first
      // so every `#page=${pageNumber}&view=FitH` mount lands cleanly on the requested page.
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
      if (pageNumber > 1 && (digest === previousDigest || seenDigests.has(digest))) {
        // Stop early when Chromium PDF viewer clamps to the last page or repeats an earlier page.
        break;
      }
      previousDigest = digest;
      seenDigests.add(digest);
      out.push({ bytes: png, ext: '.png' });
    }
    return out;
  } catch {
    return [];
  } finally {
    try {
      if (win && (typeof win.isDestroyed !== 'function' || !win.isDestroyed())) {
        win.destroy();
      }
    } catch {
      // Ignore teardown errors.
    }
    if (tempPdfPath) {
      try {
        unlinkSync(tempPdfPath);
      } catch {
        // Ignore cleanup errors.
      }
    }
  }
}

export interface OcrPdfPagesOptions extends WindowsNativeOcrOptions {
  maxPages?: number;
  renderPages?: (
    pdfBytes: Buffer,
    maxPages: number,
    signal?: AbortSignal,
  ) => Promise<EmbeddedPdfImage[]>;
}

export interface OcrPdfPagesResult {
  text: string;
  pagesRecognized: number;
  imagesInspected: number;
}

/**
 * Offline Windows OCR fallback for scanned PDFs when MinerU is unavailable:
 * extracts embedded page scan images (or renders first pages in hidden Electron
 * window when running in the desktop shell) and runs WinRT OCR per page.
 */
export async function ocrPdfPagesWithWindowsNative(
  pdfInput: Buffer | Uint8Array,
  options: OcrPdfPagesOptions = {},
): Promise<OcrPdfPagesResult | null> {
  const platform = options.platform ?? process.platform;
  if (platform !== 'win32') return null;
  if (options.signal?.aborted) return null;
  if (!pdfInput || pdfInput.byteLength === 0) return null;

  const pdfBytes = Buffer.isBuffer(pdfInput) ? pdfInput : Buffer.from(pdfInput);
  const maxPages = Math.max(1, Math.min(options.maxPages ?? 8, 20));

  let images = extractEmbeddedPdfImages(pdfBytes, maxPages);
  if (images.length === 0) {
    const renderer = options.renderPages ?? renderPdfViaHiddenElectronWindow;
    images = await renderer(pdfBytes, maxPages, options.signal);
  }
  if (images.length === 0) return null;

  const pageSections: string[] = [];
  for (let idx = 0; idx < images.length; idx += 1) {
    if (options.signal?.aborted) break;
    const item = images[idx]!;
    const recognized = await runWindowsNativeOcrBuffer(item.bytes, item.ext, options);
    if (recognized && recognized.trim()) {
      pageSections.push(images.length > 1 ? `## 第 ${idx + 1} 页\n\n${recognized}` : recognized);
    }
  }

  if (pageSections.length === 0) return null;
  return {
    text: pageSections.join('\n\n'),
    pagesRecognized: pageSections.length,
    imagesInspected: images.length,
  };
}
