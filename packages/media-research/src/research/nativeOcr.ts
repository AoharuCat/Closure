/**
 * Cross-platform native offline OCR thin orchestration facade.
 *
 * Delegates all OS-specific OCR probes and executions to `HostPlatformAdapter.computeBackend`
 * (and `platform/adapter/{win32,darwin,linux}` for injected-platform tests) with zero raw
 * OS shell invocations and zero Electron imports.
 */

import { existsSync } from 'node:fs';
import path from 'node:path';
import type { NativeOcrCapability } from '@closure/shared-contracts';
import {
  getMediaHostPort,
  type RasterizedPdfPageImage,
} from '@closure/shell-core/core/mediaHostPort';
import { getHostPlatformAdapter } from '@closure/shell-core/platform/adapter';
import {
  MACOS_OSASCRIPT_BIN,
  probeDarwinVisionOcrCapability,
  runDarwinVisionOcr,
  runDarwinVisionOcrBuffer,
} from '@closure/shell-core/platform/adapter/darwin/visionAndMetal';
import {
  probeLinuxTesseractCapability,
  runLinuxTesseractOcr,
  runLinuxTesseractOcrBuffer,
} from '@closure/shell-core/platform/adapter/linux/vulkanAndOcr';
import {
  isWindowsOcrSupportedImagePath,
  probeWindowsNativeOcrCapability,
  runWindowsNativeOcr,
  runWindowsNativeOcrBuffer,
} from '@closure/shell-core/platform/adapter/win32/aclAndOcr';
import { getL4MediaPorts } from '@closure/shell-core/core/l4MediaPorts';

export type NativeOcrVia = 'builtin-win-ocr' | 'builtin-macos-ocr' | 'builtin-linux-ocr';
export type NativeOcrImageExtension =
  '.png' | '.jpg' | '.jpeg' | '.webp' | '.bmp' | '.tif' | '.tiff' | '.heic';

const MACOS_SUPPORTED_EXTS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.bmp',
  '.tif',
  '.tiff',
  '.heic',
]);
const LINUX_SUPPORTED_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp', '.tif', '.tiff']);
const MACOS_DEFAULT_LANGUAGES = ['zh-Hans', 'zh-Hant', 'en-US', 'ja-JP', 'ko-KR'] as const;

export interface NativeOcrOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly platform?: NodeJS.Platform;
  readonly languages?: string;
}

export interface NativeOcrPdfOptions extends NativeOcrOptions {
  readonly maxPages?: number;
  readonly renderPages?: (
    pdfBytes: Buffer,
    maxPages: number,
    signal?: AbortSignal,
  ) => Promise<readonly RasterizedPdfPageImage[]>;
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
}

export interface NativeOcrPdfPagesResult {
  text: string;
  pagesRecognized: number;
  imagesInspected: number;
  pagesProcessed?: number;
}

const NATIVE_OCR_CAPABILITY_CACHE_TTL_MS = 5 * 60 * 1_000;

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
  if (typeof filePath !== 'string' || !filePath.trim()) return false;
  const ext = path.extname(filePath.trim()).toLowerCase();
  if (platform === 'darwin') return MACOS_SUPPORTED_EXTS.has(ext);
  if (platform === 'linux') return LINUX_SUPPORTED_EXTS.has(ext);
  if (platform === 'win32') return isWindowsOcrSupportedImagePath(filePath);
  return false;
}

export async function probePlatformNativeOcrCapability(
  options: ProbeNativeOcrCapabilityOptions = {},
): Promise<NativeOcrCapability> {
  const hasInjectedDeps = Boolean(options.platform !== undefined || options.fileExists);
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

  const adapter = getHostPlatformAdapter();
  let capability: NativeOcrCapability;
  if (!hasInjectedDeps || platform === adapter.platform) {
    capability = await adapter.computeBackend.probeNativeOcrCapability({
      force: options.force,
      signal: options.signal,
      timeoutMs: options.timeoutMs,
    });
  } else if (platform === 'win32') {
    capability = await probeWindowsNativeOcrCapability(options);
  } else if (platform === 'darwin') {
    capability = await probeDarwinVisionOcrCapability(options, {
      ...(options.fileExists ? { fileExistsFn: async (p) => options.fileExists!(p) } : {}),
    });
  } else if (platform === 'linux') {
    capability = await probeLinuxTesseractCapability(options);
  } else {
    capability = { status: 'unsupported', backend: 'none', platform };
  }

  if (!hasInjectedDeps) {
    cachedCapability = { platform, cachedAt: Date.now(), value: structuredClone(capability) };
  }
  return capability;
}

/**
 * Low-latency synchronous native OCR capability read for synchronous config views.
 * Never spawns subprocesses; returns cached async probe result when fresh.
 */
export function probePlatformNativeOcrCapabilitySync(
  options: { platform?: NodeJS.Platform; fileExists?: (filePath: string) => boolean } = {},
): NativeOcrCapability {
  const hasInjectedDeps = Boolean(options.platform !== undefined || options.fileExists);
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
  if (platform === 'darwin') {
    // sync-fs-allow: fast non-spawning existence check for synchronous OCR status read
    const exists = options.fileExists ?? existsSync;
    capability = exists(MACOS_OSASCRIPT_BIN)
      ? {
          status: 'ready',
          backend: 'macos-vision',
          platform: 'darwin',
          availableLanguages: [...MACOS_DEFAULT_LANGUAGES],
        }
      : { status: 'missing_engine', backend: 'macos-vision', platform: 'darwin' };
  } else if (platform === 'win32') {
    capability = { status: 'ready', backend: 'windows-winrt', platform: 'win32' };
  } else if (platform === 'linux') {
    capability = { status: 'ready', backend: 'linux-tesseract', platform: 'linux' };
  } else {
    capability = { status: 'unsupported', backend: 'none', platform };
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
  const adapter = getHostPlatformAdapter();
  const platform = options.platform ?? adapter.platform;
  if (platform === adapter.platform) {
    return adapter.computeBackend.runNativeOcr(imagePath, options);
  }
  if (platform === 'win32') return runWindowsNativeOcr(imagePath, options);
  if (platform === 'darwin') return runDarwinVisionOcr(imagePath, options);
  if (platform === 'linux') return runLinuxTesseractOcr(imagePath, options);
  return null;
}

export async function runNativeOcrBuffer(
  bytes: Buffer | Uint8Array,
  extension: NativeOcrImageExtension = '.png',
  options: NativeOcrOptions = {},
): Promise<string | null> {
  const adapter = getHostPlatformAdapter();
  const platform = options.platform ?? adapter.platform;
  if (platform === adapter.platform) {
    return adapter.computeBackend.runNativeOcrBuffer(bytes, extension, options);
  }
  if (platform === 'win32') return runWindowsNativeOcrBuffer(bytes, extension, options);
  if (platform === 'darwin') return runDarwinVisionOcrBuffer(bytes, extension, options);
  if (platform === 'linux') return runLinuxTesseractOcrBuffer(bytes, extension, options);
  return null;
}

export async function ocrPdfPagesWithNativeOcr(
  pdfInput: Buffer | Uint8Array,
  options: NativeOcrPdfOptions = {},
): Promise<NativeOcrPdfPagesResult | null> {
  const platform = options.platform ?? process.platform;
  if (!isNativeOcrSupportedPlatform(platform) || options.signal?.aborted) return null;
  if (!pdfInput || pdfInput.byteLength === 0) return null;

  const pdfBytes = Buffer.isBuffer(pdfInput) ? pdfInput : Buffer.from(pdfInput);
  const maxPages = Math.max(1, Math.min(options.maxPages ?? 8, 20));

  let images: readonly RasterizedPdfPageImage[] =
    getL4MediaPorts().extractEmbeddedPdfImages?.(pdfBytes, maxPages) ?? [];
  if (images.length === 0) {
    const renderer =
      options.renderPages ??
      (async (bytes: Buffer, pages: number, signal?: AbortSignal) => {
        const port = getMediaHostPort();
        return port?.renderPdfPagesToImages
          ? port.renderPdfPagesToImages(bytes, pages, signal)
          : [];
      });
    images = await renderer(pdfBytes, maxPages, options.signal);
  }
  if (images.length === 0) return null;

  const ocrBuffer = options.ocrBufferFn ?? runNativeOcrBuffer;
  const pageSections: string[] = [];
  let pagesProcessed = 0;
  for (let idx = 0; idx < images.length; idx += 1) {
    if (options.signal?.aborted) break;
    pagesProcessed += 1;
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
    pagesProcessed,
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
