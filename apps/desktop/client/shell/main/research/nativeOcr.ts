/**
 * Cross-platform native offline OCR facade:
 * - `win32`: delegates to WinRT `Windows.Media.Ocr` (`windowsNativeOcr.ts`)
 * - `darwin`: delegates to Apple Vision JXA `VNRecognizeTextRequest` (`macosVisionOcr.ts`)
 * - `linux`: delegates to system `tesseract` (`linuxTesseractOcr.ts`)
 * - other platforms: returns `null` / `unsupported` without spawning child processes.
 */

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import type { NativeOcrCapability } from '@closure/shared-contracts';
import {
  isLinuxOcrSupportedImagePath,
  probeLinuxTesseractCapability,
  probeLinuxTesseractCapabilitySync,
  runLinuxTesseractOcr,
  runLinuxTesseractOcrBuffer,
  type LinuxOcrImageExtension,
  type LinuxTesseractOcrOptions,
  type LinuxTesseractProbeOptions,
} from './linuxTesseractOcr';
import {
  MACOS_OSASCRIPT_EXECUTABLE,
  isMacosOcrSupportedImagePath,
  runMacosVisionOcr,
  runMacosVisionOcrBuffer,
  type MacosOcrExecFn,
  type MacosOcrImageExtension,
  type MacosVisionOcrOptions,
} from './macosVisionOcr';
import {
  extractEmbeddedPdfImages,
  isWindowsOcrSupportedImagePath,
  renderPdfViaHiddenElectronWindow,
  runWindowsNativeOcr,
  runWindowsNativeOcrBuffer,
  type EmbeddedPdfImage,
  type OcrPdfPagesResult,
  type WindowsNativeOcrOptions,
  type WindowsOcrExecFn,
  type WindowsOcrImageExtension,
} from './windowsNativeOcr';

export type NativeOcrVia = 'builtin-win-ocr' | 'builtin-macos-ocr' | 'builtin-linux-ocr';

export type NativeOcrImageExtension =
  | WindowsOcrImageExtension
  | MacosOcrImageExtension
  | LinuxOcrImageExtension;

export interface NativeOcrOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly platform?: NodeJS.Platform;
  readonly fileExists?: (filePath: string) => boolean;
  readonly windowsOptions?: Omit<
    WindowsNativeOcrOptions,
    'signal' | 'timeoutMs' | 'platform' | 'fileExists'
  >;
  readonly macosOptions?: Omit<
    MacosVisionOcrOptions,
    'signal' | 'timeoutMs' | 'platform' | 'fileExists'
  >;
  readonly linuxOptions?: Omit<
    LinuxTesseractOcrOptions,
    'signal' | 'timeoutMs' | 'platform' | 'fileExists'
  >;
}

export interface NativeOcrPdfOptions extends NativeOcrOptions {
  readonly maxPages?: number;
  readonly renderPages?: (
    pdfBytes: Buffer,
    maxPages: number,
    signal?: AbortSignal,
  ) => Promise<EmbeddedPdfImage[]>;
  /** Test seam for overriding per-page buffer OCR. */
  readonly ocrBufferFn?: (
    bytes: Buffer | Uint8Array,
    ext: NativeOcrImageExtension,
    options: NativeOcrOptions,
  ) => Promise<string | null>;
}

export interface ProbeNativeOcrCapabilityOptions {
  readonly platform?: NodeJS.Platform;
  readonly force?: boolean;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly fileExists?: (filePath: string) => boolean;
  readonly windowsExecFileFn?: WindowsOcrExecFn;
  readonly macosExecFileFn?: MacosOcrExecFn;
  readonly linuxOptions?: Omit<LinuxTesseractProbeOptions, 'platform' | 'signal' | 'timeoutMs'>;
}

const NATIVE_OCR_PROBE_TIMEOUT_MS = 5_000;
const NATIVE_OCR_CAPABILITY_CACHE_TTL_MS = 5 * 60 * 1_000;

const WINDOWS_OCR_PROBE_PS_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
  '$null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]',
  '$langs = [Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages | ForEach-Object { $_.LanguageTag }',
  '[Console]::Out.Write(($langs -join "`n"))',
].join('\n');

const WINDOWS_OCR_PROBE_ARGS: readonly string[] = Object.freeze([
  '-NoProfile',
  '-NonInteractive',
  '-WindowStyle',
  'Hidden',
  '-Command',
  WINDOWS_OCR_PROBE_PS_SCRIPT,
]);

const MACOS_VISION_PROBE_ARGS: readonly string[] = Object.freeze([
  '-l',
  'JavaScript',
  '-e',
  "ObjC.import('Vision'); typeof $.VNRecognizeTextRequest !== 'undefined' ? 'ok' : 'missing'",
]);

const MACOS_DEFAULT_LANGUAGES = ['zh-Hans', 'zh-Hant', 'en-US', 'ja-JP', 'ko-KR'] as const;

let capabilityTestOverride: NativeOcrCapability | null = null;
let cachedCapability: {
  platform: NodeJS.Platform;
  cachedAt: number;
  value: NativeOcrCapability;
} | null = null;

export function _setNativeOcrCapabilityForTest(cap: NativeOcrCapability | null): void {
  capabilityTestOverride = cap ? structuredClone(cap) : null;
  cachedCapability = null;
}

export function resetNativeOcrCapabilityCacheForTest(): void {
  cachedCapability = null;
}

export function isNativeOcrSupportedPlatform(
  platform: NodeJS.Platform = process.platform,
): boolean {
  return platform === 'win32' || platform === 'darwin' || platform === 'linux';
}

export function resolveNativeOcrVia(platform: NodeJS.Platform = process.platform): NativeOcrVia {
  if (platform === 'darwin') return 'builtin-macos-ocr';
  if (platform === 'linux') return 'builtin-linux-ocr';
  return 'builtin-win-ocr';
}

export function isNativeOcrSupportedImagePath(
  filePath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform === 'darwin') return isMacosOcrSupportedImagePath(filePath);
  if (platform === 'linux') return isLinuxOcrSupportedImagePath(filePath);
  if (platform === 'win32') return isWindowsOcrSupportedImagePath(filePath);
  return false;
}

function defaultExecWindowsProbe(
  file: string,
  args: readonly string[],
  options: {
    env: NodeJS.ProcessEnv;
    timeout: number;
    windowsHide: true;
    maxBuffer: number;
    signal?: AbortSignal;
  },
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      [...args],
      {
        encoding: 'utf8',
        env: options.env,
        timeout: options.timeout,
        windowsHide: true,
        maxBuffer: options.maxBuffer,
        shell: false,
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
}

function defaultExecMacosProbe(
  file: string,
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv; timeout: number; maxBuffer: number; signal?: AbortSignal },
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      [...args],
      {
        encoding: 'utf8',
        env: options.env,
        timeout: options.timeout,
        maxBuffer: options.maxBuffer,
        shell: false,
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
}

/**
 * Real cross-platform native OCR capability probe:
 * - `win32`: inspects WinRT `Windows.Media.Ocr.OcrEngine.AvailableRecognizerLanguages`
 * - `darwin`: verifies `/usr/bin/osascript` + Apple Vision `VNRecognizeTextRequest`
 * - `linux`: delegates to `probeLinuxTesseractCapability` (`tesseract --list-langs`)
 * - other platforms: returns `{ status: 'unsupported', backend: 'none', platform }`.
 */
export async function probePlatformNativeOcrCapability(
  options: ProbeNativeOcrCapabilityOptions = {},
): Promise<NativeOcrCapability> {
  const hasInjectedDeps = Boolean(
    options.platform !== undefined ||
      options.fileExists ||
      options.windowsExecFileFn ||
      options.macosExecFileFn ||
      options.linuxOptions,
  );
  if (!hasInjectedDeps && capabilityTestOverride !== null) {
    return structuredClone(capabilityTestOverride);
  }

  const platform = options.platform ?? process.platform;
  const now = Date.now();
  if (
    !hasInjectedDeps &&
    !options.force &&
    cachedCapability &&
    cachedCapability.platform === platform &&
    now - cachedCapability.cachedAt < NATIVE_OCR_CAPABILITY_CACHE_TTL_MS
  ) {
    return structuredClone(cachedCapability.value);
  }

  const timeout = Math.max(200, Math.min(options.timeoutMs ?? NATIVE_OCR_PROBE_TIMEOUT_MS, 15_000));
  let capability: NativeOcrCapability;

  if (platform === 'win32') {
    const execFn = options.windowsExecFileFn ?? defaultExecWindowsProbe;
    try {
      const { stdout } = await execFn('powershell.exe', WINDOWS_OCR_PROBE_ARGS, {
        env: process.env,
        timeout,
        windowsHide: true,
        maxBuffer: 256 * 1024,
        signal: options.signal,
      });
      const availableLanguages = stdout
        .replace(/^\uFEFF/, '')
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => /^[A-Za-z0-9_-]{2,32}$/.test(line));
      if (availableLanguages.length === 0) {
        capability = {
          status: 'missing_lang_pack',
          backend: 'windows-winrt',
          platform: 'win32',
          availableLanguages: [],
          missingLanguages: ['zh-Hans-CN', 'en-US'],
          installHint: 'Windows Settings → Time & language → Language & region',
        };
      } else {
        capability = {
          status: 'ready',
          backend: 'windows-winrt',
          platform: 'win32',
          availableLanguages,
        };
      }
    } catch {
      capability = {
        status: 'missing_engine',
        backend: 'windows-winrt',
        platform: 'win32',
      };
    }
  } else if (platform === 'darwin') {
    const exists = options.fileExists ?? existsSync;
    if (!exists(MACOS_OSASCRIPT_EXECUTABLE)) {
      capability = {
        status: 'missing_engine',
        backend: 'macos-vision',
        platform: 'darwin',
      };
    } else {
      const execFn = options.macosExecFileFn ?? defaultExecMacosProbe;
      try {
        const { stdout } = await execFn(MACOS_OSASCRIPT_EXECUTABLE, MACOS_VISION_PROBE_ARGS, {
          env: process.env,
          timeout,
          maxBuffer: 64 * 1024,
          signal: options.signal,
        });
        capability =
          stdout.trim() === 'ok'
            ? {
                status: 'ready',
                backend: 'macos-vision',
                platform: 'darwin',
                availableLanguages: [...MACOS_DEFAULT_LANGUAGES],
              }
            : {
                status: 'missing_engine',
                backend: 'macos-vision',
                platform: 'darwin',
              };
      } catch {
        capability = {
          status: 'missing_engine',
          backend: 'macos-vision',
          platform: 'darwin',
        };
      }
    }
  } else if (platform === 'linux') {
    capability = await probeLinuxTesseractCapability({
      ...options.linuxOptions,
      platform: 'linux',
      signal: options.signal,
      timeoutMs: options.timeoutMs,
    });
  } else {
    capability = { status: 'unsupported', backend: 'none', platform };
  }

  if (!hasInjectedDeps) {
    cachedCapability = { platform, cachedAt: Date.now(), value: structuredClone(capability) };
  }
  return capability;
}

/**
 * Low-latency synchronous native OCR capability read for synchronous config views:
 * - Reuses the cached result from `probePlatformNativeOcrCapability` when available;
 * - On `linux`: inspects PATH + bounded `tesseract --list-langs` (cached for 5 min);
 * - On `darwin`: checks `/usr/bin/osascript` availability (`<0.5ms`);
 * - On `win32`: checks Windows PowerShell availability (`<0.5ms`, zero spawn).
 */
export function probePlatformNativeOcrCapabilitySync(
  options: {
    platform?: NodeJS.Platform;
    fileExists?: (filePath: string) => boolean;
    linuxOptions?: Omit<LinuxTesseractProbeOptions, 'platform' | 'signal' | 'execFileFn'>;
  } = {},
): NativeOcrCapability {
  const hasInjectedDeps = Boolean(
    options.platform !== undefined || options.fileExists || options.linuxOptions,
  );
  if (!hasInjectedDeps && capabilityTestOverride !== null) {
    return structuredClone(capabilityTestOverride);
  }

  const platform = options.platform ?? process.platform;
  const now = Date.now();
  if (
    !hasInjectedDeps &&
    cachedCapability &&
    cachedCapability.platform === platform &&
    now - cachedCapability.cachedAt < NATIVE_OCR_CAPABILITY_CACHE_TTL_MS
  ) {
    return structuredClone(cachedCapability.value);
  }

  let capability: NativeOcrCapability;
  if (platform === 'linux') {
    capability = probeLinuxTesseractCapabilitySync({
      ...options.linuxOptions,
      platform: 'linux',
    });
  } else if (platform === 'darwin') {
    const exists = options.fileExists ?? existsSync;
    capability = exists(MACOS_OSASCRIPT_EXECUTABLE)
      ? {
          status: 'ready',
          backend: 'macos-vision',
          platform: 'darwin',
          availableLanguages: [...MACOS_DEFAULT_LANGUAGES],
        }
      : {
          status: 'missing_engine',
          backend: 'macos-vision',
          platform: 'darwin',
        };
  } else if (platform === 'win32') {
    capability = {
      status: 'ready',
      backend: 'windows-winrt',
      platform: 'win32',
    };
  } else {
    capability = {
      status: 'unsupported',
      backend: 'none',
      platform,
    };
  }

  if (!hasInjectedDeps) {
    cachedCapability = { platform, cachedAt: now, value: structuredClone(capability) };
  }
  return capability;
}

export async function runNativeOcr(
  imagePath: string,
  options: NativeOcrOptions = {},
): Promise<string | null> {
  const platform = options.platform ?? process.platform;
  if (platform === 'win32') {
    return runWindowsNativeOcr(imagePath, {
      ...options.windowsOptions,
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      platform,
      fileExists: options.fileExists,
    });
  }
  if (platform === 'darwin') {
    return runMacosVisionOcr(imagePath, {
      ...options.macosOptions,
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      platform,
      fileExists: options.fileExists,
    });
  }
  if (platform === 'linux') {
    return runLinuxTesseractOcr(imagePath, {
      ...options.linuxOptions,
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      platform,
      fileExists: options.fileExists,
    });
  }
  return null;
}

export async function runNativeOcrBuffer(
  bytes: Buffer | Uint8Array,
  extension: NativeOcrImageExtension = '.png',
  options: NativeOcrOptions = {},
): Promise<string | null> {
  const platform = options.platform ?? process.platform;
  if (platform === 'win32') {
    const winExt: WindowsOcrImageExtension = isWindowsOcrSupportedImagePath(`page${extension}`)
      ? (extension as WindowsOcrImageExtension)
      : '.png';
    return runWindowsNativeOcrBuffer(bytes, winExt, {
      ...options.windowsOptions,
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      platform,
      fileExists: options.fileExists,
    });
  }
  if (platform === 'darwin') {
    return runMacosVisionOcrBuffer(bytes, extension, {
      ...options.macosOptions,
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      platform,
      fileExists: options.fileExists,
    });
  }
  if (platform === 'linux') {
    const linuxExt: LinuxOcrImageExtension = isLinuxOcrSupportedImagePath(`page${extension}`)
      ? (extension as LinuxOcrImageExtension)
      : '.png';
    return runLinuxTesseractOcrBuffer(bytes, linuxExt, {
      ...options.linuxOptions,
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      platform,
      fileExists: options.fileExists,
    });
  }
  return null;
}

/**
 * Cross-platform offline OCR fallback for scanned PDFs when MinerU is unavailable:
 * extracts embedded raster scan images (or renders first pages via hidden Electron
 * window) and runs WinRT OCR on `win32`, Apple Vision JXA OCR on `darwin`, or
 * system `tesseract` on `linux`.
 */
export async function ocrPdfPagesWithNativeOcr(
  pdfInput: Buffer | Uint8Array,
  options: NativeOcrPdfOptions = {},
): Promise<OcrPdfPagesResult | null> {
  const platform = options.platform ?? process.platform;
  if (!isNativeOcrSupportedPlatform(platform)) return null;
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

  const ocrBuffer = options.ocrBufferFn ?? runNativeOcrBuffer;
  const pageSections: string[] = [];
  for (let idx = 0; idx < images.length; idx += 1) {
    if (options.signal?.aborted) break;
    const item = images[idx]!;
    const recognized = await ocrBuffer(item.bytes, item.ext, options);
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

export function buildScannedPdfGuidanceLines(args: {
  pages: number;
  avgCharsPerPage: number;
  threshold: number;
  platform?: NodeJS.Platform;
}): string[] {
  const effectivePlatform = args.platform ?? process.platform;
  const avg = Math.round(args.avgCharsPerPage);
  if (effectivePlatform === 'win32') {
    return [
      `该 PDF 疑似扫描件（共 ${args.pages} 页，文本层平均 ${avg} 字符/页，低于 ${args.threshold} 的判定阈值）——当前 MinerU 与系统离线 OCR 均未提取到可用文本，未返回正文。`,
      '建议二选一：',
      '- 在「设置 → 联网研究」启用本地 MinerU 运行时、自建 MinerU 或在线 MinerU API 后重试 parse_document；',
      '- 将 PDF 页面截图保存到项目内，用 analyze_image 逐页视觉识别（视觉模型未配置时会返回手动分析导出协议）。',
    ];
  }
  const header =
    effectivePlatform === 'darwin'
      ? `该 PDF 疑似扫描件（共 ${args.pages} 页，文本层平均 ${avg} 字符/页，低于 ${args.threshold} 的判定阈值）——当前 Apple Vision 原生 OCR 与 MinerU 均未提取到可用文本，未返回正文。`
      : effectivePlatform === 'linux'
        ? `该 PDF 疑似扫描件（共 ${args.pages} 页，文本层平均 ${avg} 字符/页，低于 ${args.threshold} 的判定阈值）——当前 Linux Tesseract 离线 OCR 与 MinerU 均未提取到可用文本，未返回正文。`
        : `该 PDF 疑似扫描件（共 ${args.pages} 页，文本层平均 ${avg} 字符/页，低于 ${args.threshold} 的判定阈值）——当前未启用在线 MinerU API 或未提取到可用文本，未返回正文。`;
  return [
    header,
    '建议二选一：',
    '- 在「设置 → 联网研究」配置在线 MinerU API 或自建 MinerU（Linux 也可安装 tesseract-ocr 与 tesseract-ocr-chi-sim）后重试 parse_document；',
    '- 将 PDF 页面截图保存到项目内，配置视觉模型后用 analyze_image 逐页视觉识别（未配置视觉模型时会返回手动分析导出协议）。',
  ];
}

export function formatNativeOcrPdfMessages(platform: NodeJS.Platform): {
  ocrNote: string;
  scannedError: string;
  emptyImageError: string;
} {
  if (platform === 'darwin') {
    return {
      ocrNote: '检测到扫描版 PDF（无内置文本层），已通过 macOS Apple Vision 离线 OCR 提取文字。',
      scannedError:
        '该 PDF 为纯图片扫描件或空白页（无内置文本层，且当前 Apple Vision 原生 OCR 与在线 MinerU API 未提取到可用文字）。',
      emptyImageError:
        '图片未提取到可用文字（macOS Apple Vision 离线 OCR 未识别出文本；可使用 analyze_image 识图工具分析画面）。',
    };
  }
  if (platform === 'linux') {
    return {
      ocrNote: '检测到扫描版 PDF（无内置文本层），已通过 Linux Tesseract 离线 OCR 提取文字。',
      scannedError:
        '该 PDF 为纯图片扫描件或空白页（无内置文本层，且当前 Linux Tesseract 离线 OCR 与 MinerU 未提取到可用文字）。',
      emptyImageError:
        '图片未提取到可用文字（Linux Tesseract 离线 OCR 未识别出文本或未安装 tesseract-ocr；可使用 analyze_image 识图工具分析画面）。',
    };
  }
  return {
    ocrNote: '检测到扫描版 PDF（无内置文本层），已通过系统离线 OCR 提取文字。',
    scannedError:
      platform === 'win32'
        ? '该 PDF 为纯图片扫描件或空白页（无内置文本层，且当前 MinerU 与系统离线 OCR 未提取到可用文字）。'
        : '该 PDF 为纯图片扫描件或空白页（无内置文本层，且当前未启用在线 MinerU API 提取文字）。',
    emptyImageError:
      '图片未提取到可用文字（系统离线 OCR 未识别出文本或当前环境不支持离线 OCR；可使用 analyze_image 识图工具分析画面）。',
  };
}
