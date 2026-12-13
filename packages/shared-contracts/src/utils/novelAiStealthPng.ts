/**
 * Pure TypeScript NovelAI metadata parser (zero Node built-in imports, zero Zod imports).
 * Safe to import from Electron main, sandboxed preload, and React renderer bundles.
 *
 * Implements:
 * - NovelAI Stealth PNG Alpha-LSB (`stealth_pnginfo` / `stealth_pngcomp`) and RGB-LSB fallback
 *   (protocol inspired by Nya-Foundation/NekoAI-JS [AGPL-3.0] & sd-webui stealth pnginfo)
 * - Binary PNG `tEXt` / `iTXt` chunk parser (zero re-encoding, optional `inflateSync` hook)
 * - NovelAI V4 / V4.5 / V5 Comment metadata normalizer (inspired by LBEILC/NovelAIPromptStudio)
 * - `.naiv4vibe` JSON reader, validator, and nearest-information-extracted selector
 *   (inspired by monineko/PromptCard-Studio & NekoAI-JS)
 */

import { crc32 as computeCrc32, isPlainRecord } from './pureHelpers';

export type InflateSyncHook = (compressed: Uint8Array) => Uint8Array;

export interface NovelAiPngDecodeOptions {
  /**
   * Optional decompression hook (e.g., `zlib.gunzipSync` for `stealth_pngcomp`
   * or `zlib.inflateSync` for compressed PNG `iTXt`).
   * Kept caller-supplied so this module never statically imports `node:zlib`.
   */
  inflateSync?: InflateSyncHook;
  /** Optional explicit gzip decompressor for `stealth_pngcomp` / `stealth_rgbcomp`; falls back to `inflateSync`. */
  gunzipSync?: InflateSyncHook;
}

export type StealthPngMode =
  | 'stealth_pnginfo'
  | 'stealth_pngcomp'
  | 'stealth_rgbinfo'
  | 'stealth_rgbcomp';

export interface ParsedNovelAiCharCaption {
  readonly caption: string;
  readonly centers: readonly { readonly x: number; readonly y: number }[];
}

export interface NormalizedNovelAiMetadata {
  readonly title?: string;
  readonly description?: string;
  readonly software?: string;
  readonly source?: string;
  readonly prompt?: string;
  readonly negativePrompt?: string;
  readonly steps?: number;
  readonly scale?: number;
  readonly cfgRescale?: number;
  readonly sampler?: string;
  readonly seed?: number;
  readonly width?: number;
  readonly height?: number;
  readonly noiseSchedule?: string;
  readonly v4Prompt?: {
    readonly baseCaption: string;
    readonly useCoords: boolean;
    readonly useOrder: boolean;
    readonly charCaptions: readonly ParsedNovelAiCharCaption[];
  };
  readonly v4NegativePrompt?: {
    readonly baseCaption: string;
    readonly charCaptions: readonly ParsedNovelAiCharCaption[];
  };
  readonly referenceImageMultiple?: readonly string[];
  readonly rawComment?: Record<string, unknown>;
}

export interface StealthPngExtractionResult {
  readonly found: boolean;
  readonly mode?: StealthPngMode;
  readonly rawText?: string;
  readonly rawJson?: Record<string, unknown>;
  readonly normalized?: NormalizedNovelAiMetadata;
  /** Set to true when a compressed stealth block was detected but no `gunzipSync`/`inflateSync` hook was supplied. */
  readonly needsInflate?: boolean;
  readonly compressedBytes?: Uint8Array;
  readonly error?: string;
}

export interface PngTextChunkEntry {
  readonly chunkType: 'tEXt' | 'iTXt';
  readonly keyword: string;
  readonly text: string;
  readonly compressed: boolean;
  readonly languageTag?: string;
  readonly translatedKeyword?: string;
}

export interface PngTextParseResult {
  readonly isPng: boolean;
  readonly width?: number;
  readonly height?: number;
  readonly chunks: readonly PngTextChunkEntry[];
  readonly fields: Readonly<Record<string, string>>;
  readonly normalized?: NormalizedNovelAiMetadata;
  readonly skippedCompressedITxtCount: number;
  readonly error?: string;
}

// ── Internal UTF-8 / Latin-1 / Bit Helpers (Zero Node Built-ins) ──

const PNG_SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const STEALTH_MAGIC_LENGTH = 15;
const ALPHA_MAGICS: Readonly<Record<string, 'stealth_pnginfo' | 'stealth_pngcomp'>> = {
  stealth_pnginfo: 'stealth_pnginfo',
  stealth_pngcomp: 'stealth_pngcomp',
};
const RGB_MAGICS: Readonly<Record<string, 'stealth_rgbinfo' | 'stealth_rgbcomp'>> = {
  stealth_rgbinfo: 'stealth_rgbinfo',
  stealth_rgbcomp: 'stealth_rgbcomp',
};

const utf8DecoderStrict = new TextDecoder('utf-8', { fatal: true });
const utf8DecoderLoose = new TextDecoder('utf-8', { fatal: false });
const utf8Encoder = new TextEncoder();

function decodeAscii(bytes: Uint8Array, start = 0, end = bytes.length): string {
  let out = '';
  for (let i = start; i < end; i++) {
    out += String.fromCharCode(bytes[i]);
  }
  return out;
}

function decodeLatin1(bytes: Uint8Array, start = 0, end = bytes.length): string {
  let out = '';
  for (let i = start; i < end; i++) {
    out += String.fromCharCode(bytes[i]);
  }
  return out;
}

function decodeUtf8WithLatin1Fallback(bytes: Uint8Array): string {
  try {
    return utf8DecoderStrict.decode(bytes);
  } catch {
    return decodeLatin1(bytes);
  }
}

function indexOfZero(bytes: Uint8Array, start: number, end: number): number {
  for (let i = start; i < end; i++) {
    if (bytes[i] === 0) return i;
  }
  return -1;
}

function readUint32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] << 24) |
      (bytes[offset + 1] << 16) |
      (bytes[offset + 2] << 8) |
      bytes[offset + 3]) >>>
    0
  );
}

function writeUint32BE(target: Uint8Array, offset: number, value: number): void {
  target[offset] = (value >>> 24) & 0xff;
  target[offset + 1] = (value >>> 16) & 0xff;
  target[offset + 2] = (value >>> 8) & 0xff;
  target[offset + 3] = value & 0xff;
}

const isRecord = isPlainRecord;

function parseCharCaptions(raw: unknown): ParsedNovelAiCharCaption[] {
  if (!Array.isArray(raw)) return [];
  const results: ParsedNovelAiCharCaption[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const caption =
      typeof item.char_caption === 'string'
        ? item.char_caption
        : typeof item.caption === 'string'
          ? item.caption
          : '';
    const rawCenters = Array.isArray(item.centers) ? item.centers : [];
    const centers: { x: number; y: number }[] = [];
    for (const c of rawCenters) {
      if (isRecord(c) && typeof c.x === 'number' && typeof c.y === 'number') {
        centers.push({ x: c.x, y: c.y });
      }
    }
    results.push({ caption, centers });
  }
  return results;
}

/**
 * Normalizes NovelAI metadata from either a PNG text-chunk field map or a Stealth PNG JSON object.
 */
export function normalizeNovelAiMetadata(
  input: Record<string, unknown>,
): NormalizedNovelAiMetadata {
  const title = typeof input.Title === 'string' ? input.Title : undefined;
  const description = typeof input.Description === 'string' ? input.Description : undefined;
  const software = typeof input.Software === 'string' ? input.Software : undefined;
  const source = typeof input.Source === 'string' ? input.Source : undefined;

  let commentObj: Record<string, unknown> | undefined;
  if (typeof input.Comment === 'string') {
    try {
      const parsed = JSON.parse(input.Comment);
      if (isRecord(parsed)) commentObj = parsed;
    } catch {
      // Leave commentObj undefined if Comment is not valid JSON.
    }
  } else if (isRecord(input.Comment)) {
    commentObj = input.Comment;
  } else if (
    typeof input.prompt === 'string' ||
    typeof input.uc === 'string' ||
    isRecord(input.v4_prompt)
  ) {
    commentObj = input;
  }

  const prompt =
    (commentObj && typeof commentObj.prompt === 'string' ? commentObj.prompt : undefined) ??
    description;
  const negativePrompt =
    commentObj && typeof commentObj.uc === 'string' ? commentObj.uc : undefined;
  const steps = commentObj && typeof commentObj.steps === 'number' ? commentObj.steps : undefined;
  const scale = commentObj && typeof commentObj.scale === 'number' ? commentObj.scale : undefined;
  const cfgRescale =
    commentObj && typeof commentObj.cfg_rescale === 'number' ? commentObj.cfg_rescale : undefined;
  const sampler =
    commentObj && typeof commentObj.sampler === 'string' ? commentObj.sampler : undefined;
  const seed = commentObj && typeof commentObj.seed === 'number' ? commentObj.seed : undefined;
  const width = commentObj && typeof commentObj.width === 'number' ? commentObj.width : undefined;
  const height =
    commentObj && typeof commentObj.height === 'number' ? commentObj.height : undefined;
  const noiseSchedule =
    commentObj && typeof commentObj.noise_schedule === 'string'
      ? commentObj.noise_schedule
      : undefined;

  let v4Prompt: NormalizedNovelAiMetadata['v4Prompt'];
  if (commentObj && isRecord(commentObj.v4_prompt)) {
    const cap = isRecord(commentObj.v4_prompt.caption) ? commentObj.v4_prompt.caption : undefined;
    v4Prompt = {
      baseCaption: cap && typeof cap.base_caption === 'string' ? cap.base_caption : (prompt ?? ''),
      useCoords: Boolean(commentObj.v4_prompt.use_coords),
      useOrder: commentObj.v4_prompt.use_order !== false,
      charCaptions: parseCharCaptions(cap?.char_captions),
    };
  }

  let v4NegativePrompt: NormalizedNovelAiMetadata['v4NegativePrompt'];
  if (commentObj && isRecord(commentObj.v4_negative_prompt)) {
    const cap = isRecord(commentObj.v4_negative_prompt.caption)
      ? commentObj.v4_negative_prompt.caption
      : undefined;
    v4NegativePrompt = {
      baseCaption:
        cap && typeof cap.base_caption === 'string' ? cap.base_caption : (negativePrompt ?? ''),
      charCaptions: parseCharCaptions(cap?.char_captions),
    };
  }

  let referenceImageMultiple: string[] | undefined;
  if (commentObj && Array.isArray(commentObj.reference_image_multiple)) {
    referenceImageMultiple = commentObj.reference_image_multiple.filter(
      (item): item is string => typeof item === 'string' && item.length > 0,
    );
  }

  return {
    title,
    description,
    software,
    source,
    prompt,
    negativePrompt,
    steps,
    scale,
    cfgRescale,
    sampler,
    seed,
    width,
    height,
    noiseSchedule,
    v4Prompt,
    v4NegativePrompt,
    referenceImageMultiple,
    rawComment: commentObj,
  };
}

// ── 1. NovelAI Stealth PNG Alpha-LSB (+ RGB-LSB Fallback) Extractor & Encoder ──

function readStealthChannel(
  rgba: Uint8Array,
  width: number,
  height: number,
  channelMode: 'alpha' | 'rgb',
  options?: NovelAiPngDecodeOptions,
): StealthPngExtractionResult {
  const totalPixels = width * height;
  const bitsPerPixel = channelMode === 'alpha' ? 1 : 3;
  const totalBits = totalPixels * bitsPerPixel;
  const headerBits = (STEALTH_MAGIC_LENGTH + 4) * 8;
  if (totalBits < headerBits) {
    return { found: false };
  }

  const magicMap = channelMode === 'alpha' ? ALPHA_MAGICS : RGB_MAGICS;

  let bitPos = 0;
  let curByte = 0;
  let bitsInByte = 0;
  let stage: 'magic' | 'length' | 'payload' = 'magic';

  const magicBuf = new Uint8Array(STEALTH_MAGIC_LENGTH);
  let magicIdx = 0;
  const lenBuf = new Uint8Array(4);
  let lenIdx = 0;

  let mode: StealthPngMode | undefined;
  let payloadBuf: Uint8Array | undefined;
  let payloadIdx = 0;
  let expectedPayloadBytes = 0;

  const pushBit = (bit: number): 'continue' | 'done' | 'abort' => {
    curByte = (curByte << 1) | (bit & 1);
    bitsInByte += 1;
    bitPos += 1;
    if (bitsInByte < 8) return 'continue';

    const byteVal = curByte;
    curByte = 0;
    bitsInByte = 0;

    if (stage === 'magic') {
      magicBuf[magicIdx++] = byteVal;
      if (magicIdx === STEALTH_MAGIC_LENGTH) {
        const magicStr = decodeAscii(magicBuf);
        mode = magicMap[magicStr];
        if (!mode) return 'abort';
        stage = 'length';
      }
      return 'continue';
    }

    if (stage === 'length') {
      lenBuf[lenIdx++] = byteVal;
      if (lenIdx === 4) {
        const paramLenBits = readUint32BE(lenBuf, 0);
        expectedPayloadBytes = Math.floor(paramLenBits / 8);
        const remainingBits = totalBits - bitPos;
        if (
          paramLenBits === 0 ||
          expectedPayloadBytes === 0 ||
          expectedPayloadBytes * 8 > remainingBits
        ) {
          return 'abort';
        }
        payloadBuf = new Uint8Array(expectedPayloadBytes);
        stage = 'payload';
      }
      return 'continue';
    }

    payloadBuf![payloadIdx++] = byteVal;
    if (payloadIdx >= expectedPayloadBytes) {
      return 'done';
    }
    return 'continue';
  };

  let status: 'continue' | 'done' | 'abort' = 'continue';
  outer: for (let x = 0; x < width; x++) {
    for (let y = 0; y < height; y++) {
      const base = (y * width + x) * 4;
      if (channelMode === 'alpha') {
        status = pushBit(rgba[base + 3] & 1);
        if (status !== 'continue') break outer;
      } else {
        for (let c = 0; c < 3; c++) {
          status = pushBit(rgba[base + c] & 1);
          if (status !== 'continue') break outer;
        }
      }
    }
  }

  if (status !== 'done' || !mode || !payloadBuf) {
    return { found: false };
  }

  const isCompressed = mode === 'stealth_pngcomp' || mode === 'stealth_rgbcomp';
  let textBytes: Uint8Array;
  if (isCompressed) {
    const decompressor = options?.gunzipSync ?? options?.inflateSync;
    if (!decompressor) {
      return {
        found: true,
        mode,
        needsInflate: true,
        compressedBytes: payloadBuf,
      };
    }
    try {
      textBytes = decompressor(payloadBuf);
    } catch (err) {
      return {
        found: true,
        mode,
        compressedBytes: payloadBuf,
        error: `Failed to decompress ${mode} payload: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  } else {
    textBytes = payloadBuf;
  }

  const rawText = utf8DecoderLoose.decode(textBytes);
  try {
    const parsed = JSON.parse(rawText);
    if (isRecord(parsed)) {
      return {
        found: true,
        mode,
        rawText,
        rawJson: parsed,
        normalized: normalizeNovelAiMetadata(parsed),
      };
    }
    return { found: true, mode, rawText };
  } catch (err) {
    return {
      found: true,
      mode,
      rawText,
      error: `Stealth PNG payload is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/**
 * Extracts NovelAI Stealth PNG metadata from decoded RGBA pixels (`width * height * 4` bytes).
 * Checks Alpha-LSB (`stealth_pnginfo` / `stealth_pngcomp`) first, then RGB-LSB fallback.
 */
export function extractNovelAiStealthPng(
  rgba: Uint8Array,
  width: number,
  height: number,
  options?: NovelAiPngDecodeOptions,
): StealthPngExtractionResult {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    return { found: false, error: 'Invalid image dimensions' };
  }
  const requiredLength = width * height * 4;
  if (rgba.byteLength < requiredLength) {
    return {
      found: false,
      error: `RGBA buffer too short: expected at least ${requiredLength} bytes, got ${rgba.byteLength}`,
    };
  }

  const alphaResult = readStealthChannel(rgba, width, height, 'alpha', options);
  if (alphaResult.found) return alphaResult;
  return readStealthChannel(rgba, width, height, 'rgb', options);
}

/**
 * Pure TS helper to embed a NovelAI Stealth PNG Alpha-LSB payload (`stealth_pnginfo` or `stealth_pngcomp`)
 * into a copy of an RGBA buffer (useful for lossless metadata round-trips and synthetic tests).
 */
export function embedNovelAiStealthPngAlpha(
  rgba: Uint8Array,
  width: number,
  height: number,
  payload: string | Uint8Array,
  mode: 'stealth_pnginfo' | 'stealth_pngcomp' = 'stealth_pnginfo',
): Uint8Array {
  const requiredLength = width * height * 4;
  if (rgba.byteLength < requiredLength) {
    throw new Error(`RGBA buffer too short: expected ${requiredLength}, got ${rgba.byteLength}`);
  }
  const payloadBytes = typeof payload === 'string' ? utf8Encoder.encode(payload) : payload;
  const magicBytes = utf8Encoder.encode(mode);
  const totalBytes = magicBytes.length + 4 + payloadBytes.length;
  const totalBitsNeeded = totalBytes * 8;
  const availableBits = width * height;
  if (totalBitsNeeded > availableBits) {
    throw new Error(
      `Stealth payload (${totalBitsNeeded} bits) exceeds alpha capacity (${availableBits} pixels)`,
    );
  }

  const stream = new Uint8Array(totalBytes);
  stream.set(magicBytes, 0);
  writeUint32BE(stream, magicBytes.length, payloadBytes.length * 8);
  stream.set(payloadBytes, magicBytes.length + 4);

  const output = new Uint8Array(rgba);
  let bitIndex = 0;
  for (let x = 0; x < width && bitIndex < totalBitsNeeded; x++) {
    for (let y = 0; y < height && bitIndex < totalBitsNeeded; y++) {
      const byteIdx = bitIndex >> 3;
      const bitShift = 7 - (bitIndex & 7);
      const bit = (stream[byteIdx] >> bitShift) & 1;
      const alphaPos = (y * width + x) * 4 + 3;
      output[alphaPos] = (output[alphaPos] & 0xfe) | bit;
      bitIndex += 1;
    }
  }
  return output;
}

// ── 2. Pure TS Binary PNG `tEXt` / `iTXt` Chunk Parser ──

/**
 * Parses binary PNG chunks (`IHDR`, `tEXt`, `iTXt`) directly from raw PNG bytes without decoding pixels.
 * Supports optional `inflateSync` hook for compressed `iTXt` chunks; never imports Node built-ins.
 */
export function parsePngTextChunks(
  pngBytes: Uint8Array,
  options?: NovelAiPngDecodeOptions,
): PngTextParseResult {
  if (pngBytes.byteLength < PNG_SIGNATURE.length) {
    return {
      isPng: false,
      chunks: [],
      fields: {},
      skippedCompressedITxtCount: 0,
      error: 'Input shorter than PNG signature',
    };
  }
  for (let i = 0; i < PNG_SIGNATURE.length; i++) {
    if (pngBytes[i] !== PNG_SIGNATURE[i]) {
      return {
        isPng: false,
        chunks: [],
        fields: {},
        skippedCompressedITxtCount: 0,
        error: 'Invalid PNG signature',
      };
    }
  }

  let offset = PNG_SIGNATURE.length;
  let width: number | undefined;
  let height: number | undefined;
  const chunks: PngTextChunkEntry[] = [];
  const fields: Record<string, string> = {};
  let skippedCompressedITxtCount = 0;

  while (offset + 12 <= pngBytes.byteLength) {
    const dataLength = readUint32BE(pngBytes, offset);
    const chunkType = decodeAscii(pngBytes, offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + dataLength;
    const nextOffset = dataEnd + 4; // + 4-byte CRC

    if (dataEnd > pngBytes.byteLength || nextOffset > pngBytes.byteLength) {
      return {
        isPng: true,
        width,
        height,
        chunks,
        fields,
        normalized: Object.keys(fields).length > 0 ? normalizeNovelAiMetadata(fields) : undefined,
        skippedCompressedITxtCount,
        error: `Truncated PNG chunk "${chunkType}" at offset ${offset}`,
      };
    }

    if (chunkType === 'IHDR' && dataLength >= 8) {
      width = readUint32BE(pngBytes, dataStart);
      height = readUint32BE(pngBytes, dataStart + 4);
    } else if (chunkType === 'tEXt') {
      const nul = indexOfZero(pngBytes, dataStart, dataEnd);
      if (nul !== -1) {
        const keyword = decodeLatin1(pngBytes, dataStart, nul);
        const textBytes = pngBytes.subarray(nul + 1, dataEnd);
        const text = decodeUtf8WithLatin1Fallback(textBytes);
        chunks.push({ chunkType: 'tEXt', keyword, text, compressed: false });
        fields[keyword] = text;
      }
    } else if (chunkType === 'iTXt') {
      const kwNul = indexOfZero(pngBytes, dataStart, dataEnd);
      if (kwNul !== -1 && kwNul + 3 <= dataEnd) {
        const keyword = decodeLatin1(pngBytes, dataStart, kwNul);
        const compressionFlag = pngBytes[kwNul + 1];
        const langStart = kwNul + 3; // skip compressionFlag & compressionMethod
        const langNul = indexOfZero(pngBytes, langStart, dataEnd);
        if (langNul !== -1) {
          const languageTag = decodeAscii(pngBytes, langStart, langNul);
          const transStart = langNul + 1;
          const transNul = indexOfZero(pngBytes, transStart, dataEnd);
          if (transNul !== -1) {
            const translatedKeyword = utf8DecoderLoose.decode(
              pngBytes.subarray(transStart, transNul),
            );
            const rawTextBytes = pngBytes.subarray(transNul + 1, dataEnd);
            if (compressionFlag === 0) {
              const text = utf8DecoderLoose.decode(rawTextBytes);
              chunks.push({
                chunkType: 'iTXt',
                keyword,
                text,
                compressed: false,
                languageTag,
                translatedKeyword,
              });
              fields[keyword] = text;
            } else if (options?.inflateSync) {
              try {
                const inflated = options.inflateSync(rawTextBytes);
                const text = utf8DecoderLoose.decode(inflated);
                chunks.push({
                  chunkType: 'iTXt',
                  keyword,
                  text,
                  compressed: true,
                  languageTag,
                  translatedKeyword,
                });
                fields[keyword] = text;
              } catch {
                skippedCompressedITxtCount += 1;
              }
            } else {
              skippedCompressedITxtCount += 1;
            }
          }
        }
      }
    } else if (chunkType === 'IEND') {
      break;
    }

    offset = nextOffset;
  }

  return {
    isPng: true,
    width,
    height,
    chunks,
    fields,
    normalized: Object.keys(fields).length > 0 ? normalizeNovelAiMetadata(fields) : undefined,
    skippedCompressedITxtCount,
  };
}

// ── Pure TS Synthetic PNG Builder (reuses shared-contracts crc32) ──

function makePngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  writeUint32BE(out, 0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i) & 0xff;
  out.set(data, 8);
  const crcVal = computeCrc32(out.subarray(4, 8 + data.length));
  writeUint32BE(out, 8 + data.length, crcVal);
  return out;
}

/**
 * Pure TS helper to construct a minimal valid PNG binary container with `IHDR`, custom `tEXt`/`iTXt`
 * metadata chunks, and `IEND` (no Node built-ins).
 */
export function buildSyntheticPngWithTextChunks(
  width: number,
  height: number,
  textEntries: readonly (
    | { readonly kind: 'tEXt'; readonly keyword: string; readonly text: string }
    | {
        readonly kind: 'iTXt';
        readonly keyword: string;
        readonly text: string;
        readonly languageTag?: string;
        readonly translatedKeyword?: string;
      }
  )[],
): Uint8Array {
  const ihdrData = new Uint8Array(13);
  writeUint32BE(ihdrData, 0, width);
  writeUint32BE(ihdrData, 4, height);
  ihdrData[8] = 8; // bit depth
  ihdrData[9] = 6; // RGBA
  const parts: Uint8Array[] = [PNG_SIGNATURE, makePngChunk('IHDR', ihdrData)];

  for (const entry of textEntries) {
    const kwBytes = utf8Encoder.encode(entry.keyword);
    const textBytes = utf8Encoder.encode(entry.text);
    if (entry.kind === 'tEXt') {
      const buf = new Uint8Array(kwBytes.length + 1 + textBytes.length);
      buf.set(kwBytes, 0);
      buf[kwBytes.length] = 0;
      buf.set(textBytes, kwBytes.length + 1);
      parts.push(makePngChunk('tEXt', buf));
    } else {
      const langBytes = utf8Encoder.encode(entry.languageTag ?? '');
      const transBytes = utf8Encoder.encode(entry.translatedKeyword ?? '');
      const buf = new Uint8Array(
        kwBytes.length + 1 + 2 + langBytes.length + 1 + transBytes.length + 1 + textBytes.length,
      );
      let pos = 0;
      buf.set(kwBytes, pos);
      pos += kwBytes.length;
      buf[pos++] = 0; // NUL after keyword
      buf[pos++] = 0; // compressionFlag = 0 (uncompressed)
      buf[pos++] = 0; // compressionMethod = 0
      buf.set(langBytes, pos);
      pos += langBytes.length;
      buf[pos++] = 0; // NUL after languageTag
      buf.set(transBytes, pos);
      pos += transBytes.length;
      buf[pos++] = 0; // NUL after translatedKeyword
      buf.set(textBytes, pos);
      parts.push(makePngChunk('iTXt', buf));
    }
  }

  parts.push(makePngChunk('IEND', new Uint8Array(0)));
  const totalLen = parts.reduce((sum, p) => sum + p.length, 0);
  const merged = new Uint8Array(totalLen);
  let cursor = 0;
  for (const part of parts) {
    merged.set(part, cursor);
    cursor += part.length;
  }
  return merged;
}

// ── 3. `.naiv4vibe` JSON Reader, Validator & Nearest-IE Selector ──

export interface NaiV4VibeEncodingEntry {
  readonly encoding: string;
  readonly informationExtracted: number;
}

export interface ParsedNaiV4VibeDocument {
  readonly identifier: 'novelai-vibe-transfer';
  readonly version: 1;
  readonly type: 'encoding' | 'image';
  readonly id: string;
  readonly name: string;
  readonly createdAt?: number;
  readonly thumbnail?: string;
  readonly encodings: Readonly<Record<string, Readonly<Record<string, NaiV4VibeEncodingEntry>>>>;
  readonly defaultInformationExtracted?: number;
  readonly defaultStrength?: number;
}

export type ParseNaiV4VibeResult =
  | { readonly ok: true; readonly vibe: ParsedNaiV4VibeDocument }
  | { readonly ok: false; readonly error: string };

/**
 * Pure TS reader & validator for NovelAI `.naiv4vibe` JSON files.
 * Zero Zod / Node dependencies so renderer, preload, and main can share the exact parser.
 */
export function parseNaiV4VibeJson(input: string | unknown): ParseNaiV4VibeResult {
  let raw: unknown;
  if (typeof input === 'string') {
    try {
      raw = JSON.parse(input);
    } catch (err) {
      return {
        ok: false,
        error: `Invalid .naiv4vibe JSON: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  } else {
    raw = input;
  }

  if (!isRecord(raw)) {
    return { ok: false, error: '.naiv4vibe root must be a JSON object' };
  }
  if (raw.identifier !== 'novelai-vibe-transfer') {
    return {
      ok: false,
      error: `Invalid .naiv4vibe identifier: expected "novelai-vibe-transfer", got ${JSON.stringify(raw.identifier)}`,
    };
  }
  if (raw.version !== 1) {
    return { ok: false, error: `Unsupported .naiv4vibe version: ${JSON.stringify(raw.version)}` };
  }
  const vibeType = raw.type;
  if (vibeType !== 'encoding' && vibeType !== 'image') {
    return { ok: false, error: `Invalid .naiv4vibe type: ${JSON.stringify(vibeType)}` };
  }
  if (typeof raw.id !== 'string' || raw.id.trim().length === 0) {
    return { ok: false, error: '.naiv4vibe requires a non-empty string "id"' };
  }
  if (typeof raw.name !== 'string' || raw.name.trim().length === 0) {
    return { ok: false, error: '.naiv4vibe requires a non-empty string "name"' };
  }
  if (!isRecord(raw.encodings)) {
    return { ok: false, error: '.naiv4vibe requires an "encodings" object map' };
  }

  const normalizedEncodings: Record<string, Record<string, NaiV4VibeEncodingEntry>> = {};
  let totalValidEntries = 0;

  for (const [modelKey, rawBucket] of Object.entries(raw.encodings)) {
    if (!isRecord(rawBucket)) {
      return { ok: false, error: `.naiv4vibe encodings["${modelKey}"] must be an object` };
    }
    const bucket: Record<string, NaiV4VibeEncodingEntry> = {};
    for (const [entryKey, rawEntry] of Object.entries(rawBucket)) {
      if (!isRecord(rawEntry)) {
        return {
          ok: false,
          error: `.naiv4vibe encodings["${modelKey}"]["${entryKey}"] must be an object`,
        };
      }
      if (typeof rawEntry.encoding !== 'string' || rawEntry.encoding.trim().length === 0) {
        return {
          ok: false,
          error: `.naiv4vibe encodings["${modelKey}"]["${entryKey}"].encoding must be a non-empty string`,
        };
      }
      const params = isRecord(rawEntry.params) ? rawEntry.params : undefined;
      const ie =
        params && typeof params.information_extracted === 'number'
          ? params.information_extracted
          : typeof rawEntry.information_extracted === 'number'
            ? rawEntry.information_extracted
            : 1.0;
      if (!Number.isFinite(ie) || ie < 0 || ie > 1) {
        return {
          ok: false,
          error: `.naiv4vibe encodings["${modelKey}"]["${entryKey}"] information_extracted must be in [0, 1]`,
        };
      }
      bucket[entryKey] = {
        encoding: rawEntry.encoding,
        informationExtracted: ie,
      };
      totalValidEntries += 1;
    }
    normalizedEncodings[modelKey] = bucket;
  }

  if (totalValidEntries === 0) {
    return { ok: false, error: '.naiv4vibe must contain at least one valid encoding entry' };
  }

  const importInfo = isRecord(raw.importInfo) ? raw.importInfo : undefined;
  const defaultInformationExtracted =
    importInfo && typeof importInfo.information_extracted === 'number'
      ? importInfo.information_extracted
      : undefined;
  const defaultStrength =
    importInfo && typeof importInfo.strength === 'number' ? importInfo.strength : undefined;

  return {
    ok: true,
    vibe: {
      identifier: 'novelai-vibe-transfer',
      version: 1,
      type: vibeType,
      id: raw.id,
      name: raw.name,
      createdAt: typeof raw.createdAt === 'number' ? raw.createdAt : undefined,
      thumbnail: typeof raw.thumbnail === 'string' ? raw.thumbnail : undefined,
      encodings: normalizedEncodings,
      defaultInformationExtracted,
      defaultStrength,
    },
  };
}

/**
 * Picks the pre-encoded vibe vector for `modelKey` whose `informationExtracted` is closest to
 * `requestedInformationExtracted`, avoiding redundant paid Vibe encoding calls.
 */
export function selectNearestVibeEncoding(
  vibe: ParsedNaiV4VibeDocument,
  modelKey: string,
  requestedInformationExtracted = 1.0,
): (NaiV4VibeEncodingEntry & { readonly entryKey: string }) | null {
  const bucket = vibe.encodings[modelKey];
  if (!bucket) return null;
  let best: (NaiV4VibeEncodingEntry & { readonly entryKey: string }) | null = null;
  let bestDelta = Infinity;
  for (const [entryKey, entry] of Object.entries(bucket)) {
    const delta = Math.abs(entry.informationExtracted - requestedInformationExtracted);
    if (delta < bestDelta) {
      bestDelta = delta;
      best = { entryKey, ...entry };
    }
  }
  return best;
}
