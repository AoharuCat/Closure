/**
 * Pure TypeScript PKZIP reader & writer for Unified Visual Assets Center batch import/export.
 * Zero extra npm dependencies: uses standard Store (method 0) for export and supports both
 * Store (method 0) and Deflate (method 8 via browser `DecompressionStream('deflate-raw')`) on import.
 */

const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif)$/i;

/** Safety ceilings against ZIP bomb OOM decompression attacks. */
export const MAX_ZIP_ENTRIES = 500;
export const MAX_ZIP_SINGLE_FILE_BYTES = 25 * 1024 * 1024;
export const MAX_ZIP_TOTAL_BYTES = 200 * 1024 * 1024;

export interface ZipExtractLimits {
  readonly maxEntries?: number;
  readonly maxSingleFileBytes?: number;
  readonly maxTotalBytes?: number;
}

export interface ZipEntryInput {
  readonly fileName: string;
  readonly bytes: Uint8Array;
}

export interface ExtractedZipImage {
  readonly fileName: string;
  readonly mimeType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';
  readonly bytes: Uint8Array;
  readonly base64: string;
  readonly width?: number;
  readonly height?: number;
}

/**
 * Pure binary image header dimension reader (PNG / JPEG / WebP / GIF).
 * Works synchronously in Electron, browsers, and headless jsdom tests without DOM Image decoding.
 */
export function readImageDimensionsFromBytes(
  bytes: Uint8Array,
  mimeType?: string,
): { width: number; height: number } | null {
  if (bytes.byteLength < 10) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  // PNG: 8-byte signature + IHDR chunk (width @ 16, height @ 20, big-endian)
  if (
    bytes.byteLength >= 24 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    const width = view.getUint32(16, false);
    const height = view.getUint32(20, false);
    if (width > 0 && height > 0 && width <= 65535 && height <= 65535) return { width, height };
  }

  // GIF: "GIF87a" / "GIF89a" (width @ 6, height @ 8, little-endian)
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) {
    const width = view.getUint16(6, true);
    const height = view.getUint16(8, true);
    if (width > 0 && height > 0) return { width, height };
  }

  // WebP: RIFF....WEBP + VP8 / VP8L / VP8X
  if (
    bytes.byteLength >= 30 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    const chunk = String.fromCharCode(bytes[12]!, bytes[13]!, bytes[14]!, bytes[15]!);
    if (chunk === 'VP8X' && bytes.byteLength >= 30) {
      const width = 1 + (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16));
      const height = 1 + (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16));
      if (width > 0 && height > 0) return { width, height };
    } else if (chunk === 'VP8 ' && bytes.byteLength >= 30) {
      const width = view.getUint16(26, true) & 0x3fff;
      const height = view.getUint16(28, true) & 0x3fff;
      if (width > 0 && height > 0) return { width, height };
    } else if (chunk === 'VP8L' && bytes.byteLength >= 25) {
      const b0 = bytes[21]!;
      const b1 = bytes[22]!;
      const b2 = bytes[23]!;
      const b3 = bytes[24]!;
      const width = 1 + (b0 | ((b1 & 0x3f) << 8));
      const height = 1 + (((b1 & 0xc0) >> 6) | (b2 << 2) | ((b3 & 0x0f) << 10));
      if (width > 0 && height > 0) return { width, height };
    }
  }

  // JPEG: 0xFF 0xD8 followed by SOF markers (0xC0..0xC3, 0xC5..0xC7, 0xC9..0xCB, 0xCD..0xCF)
  if ((bytes[0] === 0xff && bytes[1] === 0xd8) || mimeType === 'image/jpeg') {
    let offset = 2;
    while (offset + 4 < bytes.byteLength) {
      if (bytes[offset] !== 0xff) {
        offset += 1;
        continue;
      }
      while (offset < bytes.byteLength && bytes[offset] === 0xff) offset += 1;
      if (offset >= bytes.byteLength) break;
      const marker = bytes[offset]!;
      offset += 1;
      if (
        marker === 0xd8 ||
        marker === 0xd9 ||
        marker === 0x01 ||
        (marker >= 0xd0 && marker <= 0xd7)
      )
        continue;
      if (offset + 2 > bytes.byteLength) break;
      const segLen = view.getUint16(offset, false);
      if (segLen < 2 || offset + segLen > bytes.byteLength) break;
      const isSof =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf);
      if (isSof && segLen >= 7 && offset + 7 <= bytes.byteLength) {
        const height = view.getUint16(offset + 3, false);
        const width = view.getUint16(offset + 5, false);
        if (width > 0 && height > 0) return { width, height };
      }
      offset += segLen;
    }
  }
  return null;
}

let crcTableCache: Uint32Array | null = null;

function getCrcTable(): Uint32Array {
  if (crcTableCache) return crcTableCache;
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  crcTableCache = table;
  return table;
}

function crc32(bytes: Uint8Array): number {
  const table = getCrcTable();
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc = table[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function uint8ToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    const slice = bytes.subarray(i, i + chunk);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

export function base64ToUint8(base64: string): Uint8Array {
  const binary = atob(base64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export function inferImageMimeType(fileName: string): ExtractedZipImage['mimeType'] {
  const ext = fileName.split('.').pop()?.toLowerCase() ?? 'png';
  if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg';
  if (ext === 'webp') return 'image/webp';
  if (ext === 'gif') return 'image/gif';
  return 'image/png';
}

export async function sha256HexBrowser(bytes: Uint8Array): Promise<string> {
  if (
    typeof crypto !== 'undefined' &&
    crypto.subtle &&
    typeof crypto.subtle.digest === 'function'
  ) {
    try {
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      const digest = await crypto.subtle.digest('SHA-256', copy.buffer);
      return Array.from(new Uint8Array(digest))
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');
    } catch {
      // Fall through to deterministic fallback hash when subtle crypto is unavailable in test env.
    }
  }
  // Deterministic 64-hex fallback digest for environments lacking WebCrypto subtle.
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < bytes.length; i += 1) {
    h1 = Math.imul(h1 ^ bytes[i]!, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ ((bytes[i]! + i) & 0xff), 0x85ebca6b) >>> 0;
  }
  const part = `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
  return part.repeat(4).slice(0, 64);
}

/**
 * Builds a standards-compliant Store (uncompressed) PKZIP archive.
 */
export function buildZipArchive(entries: readonly ZipEntryInput[]): Uint8Array {
  const encoder = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;

  for (const entry of entries) {
    const cleanName = entry.fileName.replace(/\\/g, '/').replace(/^\/+/, '');
    const nameBytes = encoder.encode(cleanName);
    const data = entry.bytes;
    const checksum = crc32(data);

    const localHeader = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(localHeader.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true); // version needed
    lv.setUint16(6, 0x0800, true); // UTF-8 filename flag
    lv.setUint16(8, 0, true); // Store method
    lv.setUint16(10, 0, true);
    lv.setUint16(12, 0, true);
    lv.setUint32(14, checksum, true);
    lv.setUint32(18, data.length, true);
    lv.setUint32(22, data.length, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);
    localHeader.set(nameBytes, 30);

    localParts.push(localHeader, data);

    const centralHeader = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(centralHeader.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, 0, true);
    cv.setUint16(12, 0, true);
    cv.setUint16(14, 0, true);
    cv.setUint32(16, checksum, true);
    cv.setUint32(20, data.length, true);
    cv.setUint32(24, data.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, 0, true);
    cv.setUint32(38, 0, true);
    cv.setUint32(42, offset, true);
    centralHeader.set(nameBytes, 46);
    centralParts.push(centralHeader);

    offset += localHeader.length + data.length;
  }

  const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, 0, true);

  const totalBytes = offset + centralSize + eocd.length;
  const result = new Uint8Array(totalBytes);
  let cursor = 0;
  for (const part of localParts) {
    result.set(part, cursor);
    cursor += part.length;
  }
  for (const part of centralParts) {
    result.set(part, cursor);
    cursor += part.length;
  }
  result.set(eocd, cursor);
  return result;
}

async function inflateRawBytes(
  compressed: Uint8Array,
  maxBytes: number,
): Promise<
  { ok: true; bytes: Uint8Array } | { ok: false; reason: 'unsupported' | 'limit' | 'error' }
> {
  if (typeof DecompressionStream === 'undefined') return { ok: false, reason: 'unsupported' };
  const stream = new DecompressionStream('deflate-raw');
  const writer = stream.writable.getWriter();
  const reader = stream.readable.getReader();
  const copy = new Uint8Array(compressed.byteLength);
  copy.set(compressed);
  const writePromise = writer
    .write(copy)
    .then(() => writer.close())
    .catch(() => undefined);
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        total += value.length;
        if (total > maxBytes) {
          await reader.cancel('zip-decompression-limit-exceeded').catch(() => undefined);
          await writer.abort('zip-decompression-limit-exceeded').catch(() => undefined);
          return { ok: false, reason: 'limit' };
        }
        chunks.push(value);
      }
    }
    await writePromise;
    const merged = new Uint8Array(total);
    let pos = 0;
    for (const c of chunks) {
      merged.set(c, pos);
      pos += c.length;
    }
    return { ok: true, bytes: merged };
  } catch {
    await reader.cancel().catch(() => undefined);
    return { ok: false, reason: 'error' };
  }
}

/**
 * Extracts supported image files (`png`, `jpg`, `jpeg`, `webp`, `gif`) from a ZIP archive
 * with strict entry-count, per-file, and total decompressed byte ceilings (ZIP bomb guard).
 */
export async function extractImagesFromZipBuffer(
  buffer: ArrayBuffer,
  limits?: ZipExtractLimits,
): Promise<{ images: ExtractedZipImage[]; skipped: number }> {
  const maxEntries = Math.max(1, Math.floor(limits?.maxEntries ?? MAX_ZIP_ENTRIES));
  const maxSingleFileBytes = Math.max(
    1,
    Math.floor(limits?.maxSingleFileBytes ?? MAX_ZIP_SINGLE_FILE_BYTES),
  );
  const maxTotalBytes = Math.max(1, Math.floor(limits?.maxTotalBytes ?? MAX_ZIP_TOTAL_BYTES));

  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  const decoder = new TextDecoder('utf-8');
  const images: ExtractedZipImage[] = [];
  let skipped = 0;
  let totalExtractedBytes = 0;

  // Locate End of Central Directory (EOCD) signature from tail.
  let eocdOffset = -1;
  const minOffset = Math.max(0, bytes.length - 65557);
  for (let i = bytes.length - 22; i >= minOffset; i -= 1) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error('Invalid ZIP archive header');
  }

  const entryCount = view.getUint16(eocdOffset + 10, true);
  if (entryCount > maxEntries) {
    throw new Error(`ZIP archive exceeds maximum entry limit (${entryCount} > ${maxEntries})`);
  }
  let cdOffset = view.getUint32(eocdOffset + 16, true);

  for (let idx = 0; idx < entryCount && cdOffset + 46 <= bytes.length; idx += 1) {
    if (view.getUint32(cdOffset, true) !== 0x02014b50) break;
    const compressionMethod = view.getUint16(cdOffset + 10, true);
    const compressedSize = view.getUint32(cdOffset + 20, true);
    const uncompressedSize = view.getUint32(cdOffset + 24, true);
    const nameLen = view.getUint16(cdOffset + 28, true);
    const extraLen = view.getUint16(cdOffset + 30, true);
    const commentLen = view.getUint16(cdOffset + 32, true);
    const localHeaderOffset = view.getUint32(cdOffset + 42, true);

    const rawName = decoder.decode(bytes.subarray(cdOffset + 46, cdOffset + 46 + nameLen));
    cdOffset += 46 + nameLen + extraLen + commentLen;

    // Normalize Windows backslash separators before path checks & basename extraction.
    const normalizedName = rawName.replace(/\\/g, '/');
    const segments = normalizedName.split('/').filter(Boolean);
    if (
      normalizedName.endsWith('/') ||
      normalizedName.startsWith('__MACOSX/') ||
      segments.includes('..') ||
      !IMAGE_EXT_RE.test(normalizedName)
    ) {
      skipped += 1;
      continue;
    }
    const baseName = segments[segments.length - 1]?.trim() ?? '';
    if (!baseName || baseName.startsWith('.')) {
      skipped += 1;
      continue;
    }

    if (uncompressedSize > maxSingleFileBytes) {
      throw new Error(
        `ZIP entry "${baseName}" exceeds single-file byte limit (${uncompressedSize} > ${maxSingleFileBytes})`,
      );
    }
    if (totalExtractedBytes + uncompressedSize > maxTotalBytes) {
      throw new Error(`ZIP archive exceeds total decompressed byte limit (${maxTotalBytes} bytes)`);
    }

    if (
      localHeaderOffset + 30 > bytes.length ||
      view.getUint32(localHeaderOffset, true) !== 0x04034b50
    ) {
      skipped += 1;
      continue;
    }
    const localNameLen = view.getUint16(localHeaderOffset + 26, true);
    const localExtraLen = view.getUint16(localHeaderOffset + 28, true);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > bytes.length || compressedSize === 0) {
      skipped += 1;
      continue;
    }

    const rawSlice = bytes.subarray(dataStart, dataEnd);
    const remainingBudget = Math.max(0, maxTotalBytes - totalExtractedBytes);
    const entryBudget = Math.min(maxSingleFileBytes, remainingBudget);
    let imageBytes: Uint8Array | null = null;
    if (compressionMethod === 0) {
      if (rawSlice.byteLength > entryBudget) {
        throw new Error(
          `ZIP entry "${baseName}" exceeds byte limit (${rawSlice.byteLength} > ${entryBudget})`,
        );
      }
      imageBytes = rawSlice.slice();
    } else if (compressionMethod === 8) {
      const inflated = await inflateRawBytes(rawSlice, entryBudget);
      if (!inflated.ok) {
        if (inflated.reason === 'limit') {
          throw new Error(
            `ZIP entry "${baseName}" exceeded decompression byte limit (${entryBudget} bytes)`,
          );
        }
        skipped += 1;
        continue;
      }
      imageBytes = inflated.bytes;
    }

    if (!imageBytes || imageBytes.length === 0) {
      skipped += 1;
      continue;
    }
    totalExtractedBytes += imageBytes.byteLength;
    if (totalExtractedBytes > maxTotalBytes) {
      throw new Error(`ZIP archive exceeds total decompressed byte limit (${maxTotalBytes} bytes)`);
    }

    const mimeType = inferImageMimeType(baseName);
    const dims = readImageDimensionsFromBytes(imageBytes, mimeType);
    images.push({
      fileName: baseName,
      mimeType,
      bytes: imageBytes,
      base64: uint8ToBase64(imageBytes),
      ...(dims ? { width: dims.width, height: dims.height } : {}),
    });
  }

  return { images, skipped };
}
