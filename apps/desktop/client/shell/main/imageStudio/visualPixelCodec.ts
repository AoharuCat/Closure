/**
 * Visual Pixel Codec & Steganography Wiper (P0-6 & P1-9).
 *
 * Responsibilities:
 * 1. Wipe NovelAI Stealth PNG (`stealth_pngcomp`/`stealth_pnginfo`/`stealth_rgbcomp`/`stealth_rgbinfo`)
 *    alpha-LSB and RGB-LSB steganography payloads + ALL PNG metadata chunks (`tEXt`/`zTXt`/`iTXt`/`eXIf`).
 * 2. Strip WebP `EXIF`/`XMP ` chunks and clear `VP8X` metadata flags.
 * 3. Real image transcoding to PNG / JPEG / WebP using packaged `sharp` (when available) or
 *    Electron `nativeImage` fallback for JPEG, with strict output magic-byte verification (never fakes format).
 */

import { createRequire } from 'node:module';
import { deflateSync, gunzipSync, inflateSync } from 'node:zlib';
import { extractNovelAiStealthPng } from '@closure/shared-contracts/server';
import { resolveSharpRuntimeCandidatesSync } from '../model/localEmbedding/owner/runtimeRootResolver';
import {
  transcodeToJpegWithNativeImage,
  transcodeToPngWithNativeImage,
  transcodeToWebpViaOffscreenCanvas,
  type PixelTranscodeFallbackDeps,
} from './pixelTranscodeFallback';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_METADATA_CHUNK_TYPES = new Set(['tEXt', 'zTXt', 'iTXt', 'eXIf']);
export const MAX_PNG_DECODE_PIXELS = 24_000_000;

export function isValidPngIhdrDimensions(width: number, height: number): boolean {
  return (
    width > 0 &&
    height > 0 &&
    Number.isSafeInteger(width * height) &&
    width * height <= MAX_PNG_DECODE_PIXELS
  );
}

let crcTable: Uint32Array | null = null;
function getCrcTable(): Uint32Array {
  if (crcTable) return crcTable;
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  crcTable = table;
  return table;
}

function crc32(bytes: Uint8Array): number {
  const table = getCrcTable();
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c = table[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

export function buildRawPngChunk(chunkType: string, data: Uint8Array): Buffer {
  const out = Buffer.allocUnsafe(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(chunkType, 4, 4, 'ascii');
  Buffer.from(data).copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

interface ParsedPngChunk {
  type: string;
  raw: Buffer;
  data: Buffer;
}

function parsePngChunksSafe(bytes: Buffer): ParsedPngChunk[] | null {
  if (bytes.length < 16 || !bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return null;
  const chunks: ParsedPngChunk[] = [];
  let offset = 8;
  while (offset + 12 <= bytes.length) {
    const len = bytes.readUInt32BE(offset);
    const type = bytes.subarray(offset + 4, offset + 8).toString('ascii');
    const next = offset + 12 + len;
    if (next <= offset || next > bytes.length) return null;
    chunks.push({
      type,
      raw: bytes.subarray(offset, next),
      data: bytes.subarray(offset + 8, offset + 8 + len),
    });
    offset = next;
    if (type === 'IEND') break;
  }
  return chunks;
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function decodePngScanlines(
  width: number,
  height: number,
  channels: number,
  compressed: Buffer,
): Buffer | null {
  if (!isValidPngIhdrDimensions(width, height)) return null;
  let raw: Buffer;
  try {
    raw = inflateSync(compressed, { maxOutputLength: 256 * 1024 * 1024 });
  } catch {
    return null;
  }
  const stride = width * channels;
  const expected = height * (stride + 1);
  if (raw.length < expected) return null;
  const pixels = Buffer.allocUnsafe(height * stride);

  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    const filter = raw[rowStart]!;
    const outRow = y * stride;
    const prevRow = (y - 1) * stride;
    for (let x = 0; x < stride; x++) {
      const val = raw[rowStart + 1 + x]!;
      const left = x >= channels ? pixels[outRow + x - channels]! : 0;
      const up = y > 0 ? pixels[prevRow + x]! : 0;
      const upLeft = y > 0 && x >= channels ? pixels[prevRow + x - channels]! : 0;
      let recon = val;
      if (filter === 1) recon = (val + left) & 0xff;
      else if (filter === 2) recon = (val + up) & 0xff;
      else if (filter === 3) recon = (val + ((left + up) >> 1)) & 0xff;
      else if (filter === 4) recon = (val + paethPredictor(left, up, upLeft)) & 0xff;
      else if (filter !== 0) return null;
      pixels[outRow + x] = recon;
    }
  }
  return pixels;
}

export function encodeRawPixelsToPng(
  pixels: Buffer,
  width: number,
  height: number,
  colorType: 0 | 2 | 4 | 6,
  options?: { writeNullComment?: boolean },
): Buffer {
  const channels = colorType === 6 ? 4 : colorType === 4 ? 2 : colorType === 2 ? 3 : 1;
  const stride = width * channels;
  const filtered = Buffer.allocUnsafe(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const dst = y * (stride + 1);
    filtered[dst] = 0; // None filter
    pixels.copy(filtered, dst + 1, y * stride, (y + 1) * stride);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth 8
  ihdr[9] = colorType;
  const parts: Buffer[] = [
    PNG_SIGNATURE,
    buildRawPngChunk('IHDR', ihdr),
    buildRawPngChunk('IDAT', deflateSync(filtered)),
  ];
  if (options?.writeNullComment) {
    parts.push(buildRawPngChunk('tEXt', Buffer.from('Comment\0', 'latin1')));
  }
  parts.push(buildRawPngChunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}

/**
 * Checks synchronously whether a real PNG contains NovelAI Stealth PNG steganography
 * in its Alpha-LSB or RGB-LSB pixel channels.
 */
export function hasPngStealthPayloadSync(bytes: Uint8Array): boolean {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  const chunks = parsePngChunksSafe(buf);
  if (!chunks) return false;
  const ihdr = chunks.find((c) => c.type === 'IHDR');
  if (!ihdr || ihdr.data.length < 13) return false;
  const width = ihdr.data.readUInt32BE(0);
  const height = ihdr.data.readUInt32BE(4);
  const bitDepth = ihdr.data[8]!;
  const colorType = ihdr.data[9]!;
  const interlace = ihdr.data[12]!;
  if (bitDepth !== 8 || interlace !== 0 || (colorType !== 6 && colorType !== 2)) return false;
  if (!isValidPngIhdrDimensions(width, height)) return false;
  const idats = chunks.filter((c) => c.type === 'IDAT').map((c) => c.data);
  if (idats.length === 0) return false;
  const channels = colorType === 6 ? 4 : 3;
  const decoded = decodePngScanlines(width, height, channels, Buffer.concat(idats));
  if (!decoded) return false;
  let rgba = decoded;
  if (channels === 3) {
    rgba = Buffer.allocUnsafe(width * height * 4);
    for (let i = 0, j = 0; i < decoded.length; i += 3, j += 4) {
      rgba[j] = decoded[i]!;
      rgba[j + 1] = decoded[i + 1]!;
      rgba[j + 2] = decoded[i + 2]!;
      rgba[j + 3] = 255;
    }
  }
  try {
    const res = extractNovelAiStealthPng(rgba, width, height, {
      inflateSync: (d) => new Uint8Array(inflateSync(d, { maxOutputLength: 4 * 1024 * 1024 })),
      gunzipSync: (d) => new Uint8Array(gunzipSync(d, { maxOutputLength: 4 * 1024 * 1024 })),
    });
    return res.found;
  } catch {
    return false;
  }
}

/**
 * P0-6: Wipes ALL PNG text/EXIF chunks (`tEXt`/`zTXt`/`iTXt`/`eXIf`) AND destroys
 * NovelAI Stealth PNG Alpha-LSB / RGB-LSB steganography by re-encoding pixel data.
 * Synthetic test PNGs without `IDAT` degrade cleanly to chunk stripping.
 */
export function wipePngMetadataAndStealthSync(
  pngBytes: Uint8Array,
  options?: { writeNullComment?: boolean },
): { bytes: Buffer; wiped: boolean; stealthCleared: boolean } {
  const buf = Buffer.isBuffer(pngBytes) ? pngBytes : Buffer.from(pngBytes);
  const chunks = parsePngChunksSafe(buf);
  if (!chunks) {
    throw new Error('Invalid PNG signature or truncated PNG chunk');
  }

  const ihdr = chunks.find((c) => c.type === 'IHDR');
  const idats = chunks.filter((c) => c.type === 'IDAT').map((c) => c.data);
  const hadMetaChunks = chunks.some((c) => PNG_METADATA_CHUNK_TYPES.has(c.type));

  if (ihdr) {
    if (ihdr.data.length < 13) {
      throw new Error('VISUAL_PNG_IHDR_INVALID: PNG IHDR chunk is truncated or malformed');
    }
    const width = ihdr.data.readUInt32BE(0);
    const height = ihdr.data.readUInt32BE(4);
    if (!isValidPngIhdrDimensions(width, height)) {
      throw new Error(
        `VISUAL_PNG_IHDR_LIMIT_EXCEEDED: PNG IHDR dimensions (${width}x${height}) are invalid or exceed the ${MAX_PNG_DECODE_PIXELS} pixel limit`,
      );
    }
    const bitDepth = ihdr.data[8]!;
    const colorType = ihdr.data[9]!;
    const interlace = ihdr.data[12]!;

    if (
      idats.length > 0 &&
      bitDepth === 8 &&
      interlace === 0 &&
      (colorType === 6 || colorType === 4 || colorType === 2 || colorType === 0)
    ) {
      const channels = colorType === 6 ? 4 : colorType === 4 ? 2 : colorType === 2 ? 3 : 1;
      const pixels = decodePngScanlines(width, height, channels, Buffer.concat(idats));
      if (pixels) {
        let stealthCleared = false;
        if (colorType === 6) {
          // Wipe Alpha-LSB steganography: near-opaque stealth pixels (254/255) -> 255; translucent -> alpha | 1
          let allNearOpaque = true;
          for (let i = 3; i < pixels.length; i += 4) {
            const a = pixels[i]!;
            if (a < 254) {
              allNearOpaque = false;
              break;
            }
          }
          if (allNearOpaque) {
            // Flatten completely opaque PNG to RGB (colorType=2) OR force alpha=255.
            // Keeping RGBA with alpha=255 preserves alpha channel compatibility while 100% wiping stealth_pngcomp!
            for (let i = 3; i < pixels.length; i += 4) {
              if (pixels[i] !== 255) {
                pixels[i] = 255;
                stealthCleared = true;
              }
            }
          } else {
            for (let i = 3; i < pixels.length; i += 4) {
              const a = pixels[i]!;
              if (a > 0 && (a & 1) === 0) {
                pixels[i] = a | 1;
                stealthCleared = true;
              }
            }
          }
          // Also check and clear RGB-LSB stealth if present
          try {
            const rgbStealth = extractNovelAiStealthPng(pixels, width, height, {
              inflateSync: (d) =>
                new Uint8Array(inflateSync(d, { maxOutputLength: 4 * 1024 * 1024 })),
              gunzipSync: (d) =>
                new Uint8Array(gunzipSync(d, { maxOutputLength: 4 * 1024 * 1024 })),
            });
            if (rgbStealth.found) {
              for (let i = 0; i < pixels.length; i += 4) {
                pixels[i] = pixels[i]! & 0xfe;
                pixels[i + 1] = pixels[i + 1]! & 0xfe;
                pixels[i + 2] = pixels[i + 2]! & 0xfe;
              }
              stealthCleared = true;
            }
          } catch {
            // Best-effort RGB stealth check
          }
        } else if (colorType === 4) {
          for (let i = 1; i < pixels.length; i += 2) {
            const a = pixels[i]!;
            if (a > 0 && (a & 1) === 0) {
              pixels[i] = a >= 254 ? 255 : a | 1;
              stealthCleared = true;
            }
          }
        } else if (colorType === 2) {
          // Check RGB-LSB stealth on 3-channel RGB PNG
          const rgba = Buffer.allocUnsafe(width * height * 4);
          for (let i = 0, j = 0; i < pixels.length; i += 3, j += 4) {
            rgba[j] = pixels[i]!;
            rgba[j + 1] = pixels[i + 1]!;
            rgba[j + 2] = pixels[i + 2]!;
            rgba[j + 3] = 255;
          }
          try {
            const rgbStealth = extractNovelAiStealthPng(rgba, width, height, {
              inflateSync: (d) =>
                new Uint8Array(inflateSync(d, { maxOutputLength: 4 * 1024 * 1024 })),
              gunzipSync: (d) =>
                new Uint8Array(gunzipSync(d, { maxOutputLength: 4 * 1024 * 1024 })),
            });
            if (rgbStealth.found) {
              for (let i = 0; i < pixels.length; i++) {
                pixels[i] = pixels[i]! & 0xfe;
              }
              stealthCleared = true;
            }
          } catch {
            // Ignore
          }
        }
        const reencoded = encodeRawPixelsToPng(pixels, width, height, colorType, {
          writeNullComment: options?.writeNullComment === true,
        });
        return {
          bytes: reencoded,
          wiped: hadMetaChunks || stealthCleared || options?.writeNullComment === true,
          stealthCleared,
        };
      }
    }
  }

  // Fallback for synthetic test PNGs (e.g. buildSyntheticPngWithTextChunks without IDAT) or exotic color types:
  const kept: Buffer[] = [PNG_SIGNATURE];
  let iendChunk: Buffer | null = null;
  for (const chunk of chunks) {
    if (chunk.type === 'IEND') {
      iendChunk = chunk.raw;
      break;
    }
    if (PNG_METADATA_CHUNK_TYPES.has(chunk.type)) continue;
    kept.push(chunk.raw);
  }
  if (options?.writeNullComment) {
    kept.push(buildRawPngChunk('tEXt', Buffer.from('Comment\0', 'latin1')));
  }
  kept.push(iendChunk ?? buildRawPngChunk('IEND', Buffer.alloc(0)));
  return { bytes: Buffer.concat(kept), wiped: hadMetaChunks, stealthCleared: false };
}

export interface StripWebpMetadataResult {
  bytes: Buffer;
  /** True when EXIF/XMP metadata chunks or VP8X metadata flags were actually stripped. */
  wiped: boolean;
  /** True when the entire RIFF/WEBP container was parsed safely without corruption or truncation. */
  valid: boolean;
}

/**
 * P0-6: Strips WebP `EXIF` and `XMP ` chunks and clears `VP8X` EXIF/XMP feature flags.
 * Allows an odd-length final chunk whose trailing 1-byte RIFF padding was omitted by the
 * encoder (`offset + 8 + len === bytes.length`), padding the emitted chunk with `0x00` and
 * updating the RIFF container size. Returns `{ bytes, wiped: false, valid: false }` on
 * corrupted or truncated WebP containers so callers can fail closed.
 */
export function stripWebpMetadataChunks(webpBytes: Uint8Array): StripWebpMetadataResult {
  const bytes = Buffer.isBuffer(webpBytes) ? webpBytes : Buffer.from(webpBytes);
  if (
    bytes.length < 20 ||
    bytes.subarray(0, 4).toString('ascii') !== 'RIFF' ||
    bytes.subarray(8, 12).toString('ascii') !== 'WEBP'
  ) {
    return { bytes, wiped: false, valid: false };
  }
  const chunks: Buffer[] = [];
  let offset = 12;
  let wiped = false;
  let normalizedOddPadding = false;
  while (offset + 8 <= bytes.length) {
    const tag = bytes.subarray(offset, offset + 4).toString('ascii');
    const len = bytes.readUInt32LE(offset + 4);
    const padByte = len % 2;
    const payloadEnd = offset + 8 + len;
    const paddedNext = payloadEnd + padByte;
    if (payloadEnd < offset + 8 || payloadEnd > bytes.length) {
      return { bytes, wiped: false, valid: false };
    }
    const omittedFinalPad = padByte === 1 && payloadEnd === bytes.length;
    if (!omittedFinalPad && (paddedNext <= offset || paddedNext > bytes.length)) {
      return { bytes, wiped: false, valid: false };
    }
    const sliceEnd = omittedFinalPad ? payloadEnd : paddedNext;
    if (tag === 'EXIF' || tag === 'XMP ') {
      wiped = true;
    } else if (tag === 'VP8X') {
      if (len < 10) {
        return { bytes, wiped: false, valid: false };
      }
      const copy = omittedFinalPad
        ? Buffer.concat([bytes.subarray(offset, sliceEnd), Buffer.from([0x00])])
        : Buffer.from(bytes.subarray(offset, sliceEnd));
      const clearedFlags = copy[8]! & ~(0x08 | 0x04);
      if (clearedFlags !== copy[8]!) {
        copy[8] = clearedFlags;
        wiped = true;
      }
      if (omittedFinalPad) {
        normalizedOddPadding = true;
      }
      chunks.push(copy);
    } else {
      if (omittedFinalPad) {
        chunks.push(Buffer.concat([bytes.subarray(offset, sliceEnd), Buffer.from([0x00])]));
        normalizedOddPadding = true;
      } else {
        chunks.push(bytes.subarray(offset, sliceEnd));
      }
    }
    offset = sliceEnd;
  }
  if (offset !== bytes.length || chunks.length === 0) {
    return { bytes, wiped: false, valid: false };
  }
  if (!wiped && !normalizedOddPadding) {
    return { bytes, wiped: false, valid: true };
  }
  const payload = Buffer.concat(chunks);
  const header = Buffer.alloc(12);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(4 + payload.length, 4);
  header.write('WEBP', 8, 'ascii');
  return { bytes: Buffer.concat([header, payload]), wiped, valid: true };
}

export type PublishOutputImageFormat = 'png' | 'jpeg' | 'webp';

export function detectImageFormatFromMagic(bytes: Uint8Array): PublishOutputImageFormat | null {
  if (bytes.length >= 8 && Buffer.from(bytes.subarray(0, 8)).equals(PNG_SIGNATURE)) return 'png';
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xd8) return 'jpeg';
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'webp';
  }
  return null;
}

export function assertOutputFormatMatchesMagic(
  bytes: Uint8Array,
  expected: PublishOutputImageFormat,
): void {
  const actual = detectImageFormatFromMagic(bytes);
  if (actual !== expected) {
    throw new Error(
      `VISUAL_PUBLISH_FORMAT_MISMATCH: 输出图像实际格式 (${actual ?? 'unknown'}) 与目标格式 (${expected}) 不一致，已拒绝写入伪造扩展名文件。`,
    );
  }
}

interface OptionalSharpInstance {
  resize?(width?: number | null, height?: number | null): OptionalSharpInstance;
  flatten(opts: { background: string }): OptionalSharpInstance;
  png(opts?: { compressionLevel?: number }): OptionalSharpInstance;
  jpeg(opts?: { quality?: number }): OptionalSharpInstance;
  webp(opts?: { quality?: number }): OptionalSharpInstance;
  ensureAlpha(): OptionalSharpInstance;
  raw(): OptionalSharpInstance;
  metadata(): Promise<{ width?: number; height?: number }>;
  toBuffer(): Promise<Buffer>;
  toBuffer(opts: {
    resolveWithObject: true;
  }): Promise<{ data: Buffer; info: { width: number; height: number; channels: number } }>;
}

type OptionalSharpFn = (
  input: Buffer,
  options?: { raw?: { width: number; height: number; channels: 1 | 2 | 3 | 4 } },
) => OptionalSharpInstance;

export interface TryLoadOptionalSharpOptions {
  readonly resourcesPath?: string;
  readonly userDataRoot?: string;
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
  readonly bypassCache?: boolean;
  readonly requireSharpFromCandidate?: (
    anchorPackageJson: string,
    sharpDir: string,
  ) => OptionalSharpFn;
  readonly requireDevSharp?: () => OptionalSharpFn;
}

let cachedSharp: OptionalSharpFn | undefined;

export function resetOptionalSharpCacheForTest(): void {
  cachedSharp = undefined;
}

function resolveDefaultElectronUserDataPath(): string | undefined {
  try {
    const req = createRequire(import.meta.url);
    const electron = req('electron') as
      | { app?: { getPath?: (name: string) => string } }
      | undefined;
    const candidate = electron?.app?.getPath?.('userData');
    return typeof candidate === 'string' && candidate.length > 0 ? candidate : undefined;
  } catch {
    return undefined;
  }
}

export function tryLoadOptionalSharp(
  resourcesPathOrOptions?: string | TryLoadOptionalSharpOptions,
): OptionalSharpFn | null {
  const isOptionsObject =
    typeof resourcesPathOrOptions === 'object' && resourcesPathOrOptions !== null;
  const opts: TryLoadOptionalSharpOptions = isOptionsObject
    ? resourcesPathOrOptions
    : { resourcesPath: resourcesPathOrOptions };
  const useCache = !isOptionsObject && opts.bypassCache !== true;

  if (useCache && cachedSharp !== undefined) return cachedSharp;

  const resourcesPath =
    opts.resourcesPath ?? (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  const userDataRoot = opts.userDataRoot ?? resolveDefaultElectronUserDataPath();
  const candidates = resolveSharpRuntimeCandidatesSync({
    resourcesPath,
    userDataRoot,
    platform: opts.platform,
    arch: opts.arch,
  });

  const loadFromCandidate =
    opts.requireSharpFromCandidate ??
    ((anchorPackageJson: string, sharpDir: string) =>
      createRequire(anchorPackageJson)(sharpDir) as OptionalSharpFn);

  for (const candidate of candidates) {
    try {
      const loaded = loadFromCandidate(candidate.anchorPackageJson, candidate.sharpDir);
      if (typeof loaded === 'function') {
        if (useCache) cachedSharp = loaded;
        return loaded;
      }
    } catch {
      // Fall through to next candidate (`userData` or dev `node_modules`)
    }
  }

  try {
    const loaded = opts.requireDevSharp
      ? opts.requireDevSharp()
      : (createRequire(import.meta.url)('sharp') as OptionalSharpFn);
    if (typeof loaded === 'function') {
      if (useCache) cachedSharp = loaded;
      return loaded;
    }
  } catch {
    // Fall through to null so callers use nativeImage / offscreen Canvas fallbacks
  }
  return null;
}

/**
 * P1-9: Real format transcoding (`png` | `jpeg` | `webp`) using `sharp` (primary) or
 * Electron `nativeImage` (PNG/JPEG fallback) & hidden offscreen Canvas (WebP fallback,
 * never `/usr/bin/sips`), strictly verifying output magic bytes.
 */
export async function transcodeImageToFormat(
  bytes: Buffer,
  targetFormat: PublishOutputImageFormat,
  options?: {
    quality?: number;
    width?: number;
    height?: number;
    sharpImpl?: OptionalSharpFn | null;
    nativeImageToJpeg?: (buf: Buffer, quality: number) => Buffer | null;
    nativeImageToPng?: (buf: Buffer, target?: { width?: number; height?: number }) => Buffer | null;
    webpTranscodeFallback?: (
      buf: Buffer,
      quality: number,
      target?: { width?: number; height?: number },
    ) => Promise<{ bytes: Buffer; width?: number; height?: number } | null>;
    fallbackDeps?: PixelTranscodeFallbackDeps;
  },
): Promise<{ bytes: Buffer; width?: number; height?: number }> {
  const sourceFormat = detectImageFormatFromMagic(bytes);
  const quality = Math.max(50, Math.min(100, Math.round(options?.quality ?? 92)));
  const hasResize =
    (typeof options?.width === 'number' && Number.isFinite(options.width) && options.width > 0) ||
    (typeof options?.height === 'number' && Number.isFinite(options.height) && options.height > 0);
  const resizeTarget = hasResize
    ? {
        ...(options?.width ? { width: options.width } : {}),
        ...(options?.height ? { height: options.height } : {}),
      }
    : undefined;
  const sharp = options?.sharpImpl !== undefined ? options.sharpImpl : tryLoadOptionalSharp();

  if (sharp) {
    let pipeline = sharp(bytes);
    if (resizeTarget && typeof pipeline.resize === 'function') {
      pipeline = pipeline.resize(resizeTarget.width ?? null, resizeTarget.height ?? null);
    }
    let out: Buffer;
    let info: { width?: number; height?: number } = {};
    if (targetFormat === 'jpeg') {
      const res = await pipeline
        .flatten({ background: '#ffffff' })
        .jpeg({ quality })
        .toBuffer({ resolveWithObject: true });
      out = res.data;
      info = { width: res.info.width, height: res.info.height };
    } else if (targetFormat === 'webp') {
      const res = await pipeline.webp({ quality }).toBuffer({ resolveWithObject: true });
      out = res.data;
      info = { width: res.info.width, height: res.info.height };
    } else {
      const res = await pipeline.png().toBuffer({ resolveWithObject: true });
      out = res.data;
      info = { width: res.info.width, height: res.info.height };
    }
    assertOutputFormatMatchesMagic(out, targetFormat);
    return { bytes: out, ...info };
  }

  if (sourceFormat === targetFormat && !hasResize) {
    return { bytes };
  }

  if (targetFormat === 'png') {
    if (options?.nativeImageToPng) {
      const pngBuf = options.nativeImageToPng(bytes, resizeTarget);
      if (pngBuf && detectImageFormatFromMagic(pngBuf) === 'png') {
        return { bytes: pngBuf };
      }
    } else {
      const fallback = transcodeToPngWithNativeImage(bytes, {
        ...resizeTarget,
        nativeImageImpl: options?.fallbackDeps?.nativeImageImpl,
      });
      if (fallback && detectImageFormatFromMagic(fallback.bytes) === 'png') {
        return fallback;
      }
    }
  }

  if (targetFormat === 'jpeg') {
    if (options?.nativeImageToJpeg && !hasResize) {
      const jpegBuf = options.nativeImageToJpeg(bytes, quality);
      if (jpegBuf && detectImageFormatFromMagic(jpegBuf) === 'jpeg') {
        return { bytes: jpegBuf };
      }
    } else {
      const fallback = transcodeToJpegWithNativeImage(bytes, quality, {
        ...resizeTarget,
        nativeImageImpl: options?.fallbackDeps?.nativeImageImpl,
      });
      if (fallback && detectImageFormatFromMagic(fallback.bytes) === 'jpeg') {
        return fallback;
      }
    }
  }

  if (targetFormat === 'webp') {
    const fallback = options?.webpTranscodeFallback
      ? await options.webpTranscodeFallback(bytes, quality, resizeTarget)
      : await transcodeToWebpViaOffscreenCanvas(bytes, quality, {
          ...resizeTarget,
          ...options?.fallbackDeps,
        });
    if (fallback && detectImageFormatFromMagic(fallback.bytes) === 'webp') {
      return fallback;
    }
  }

  throw new Error(
    `VISUAL_PUBLISH_TRANSCODE_UNAVAILABLE: 当前运行环境缺少 sharp 图像转码引擎，无法将 ${sourceFormat ?? 'unknown'} 真实转码为 ${targetFormat}（已拒绝写入伪造格式文件）。`,
  );
}
