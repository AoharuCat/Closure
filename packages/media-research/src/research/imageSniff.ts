/**
 * Pure image magic-byte sniffing and original vision image validation leaf.
 * Extracted from `research/visionAnalysis.ts` (blueprint §2.2 G5 #38) so
 * `runtime/piDurable/nativeEnhancedMedia.ts` has zero cycle with `research/visionAnalysis.ts`.
 */
import { getL4MediaPorts } from '@closure/shell-core/core/l4MediaPorts';
import { NATIVE_ORIGINAL_IMAGE_BYTES } from '@closure/shell-core/research/imagePayloadLimits';

export type SniffedImageFormat = 'png' | 'jpeg' | 'gif' | 'webp';

/** Formats both the sniffer recognizes and the vision APIs accept. */
export const VISION_FORMAT_WHITELIST: readonly SniffedImageFormat[] = [
  'png',
  'jpeg',
  'gif',
  'webp',
];

export const MIME_BY_SNIFFED_FORMAT: Record<SniffedImageFormat, string> = {
  png: 'image/png',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
};

/** Sniff the real image format from magic bytes. Pure (no electron, no fs). */
export function sniffImageFormat(buffer: Buffer): SniffedImageFormat | null {
  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47
  ) {
    return 'png'; // 89 50 4E 47 0D 0A 1A 0A
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'jpeg'; // FF D8 FF
  }
  if (buffer.length >= 6 && buffer.toString('ascii', 0, 3) === 'GIF') {
    return 'gif'; // GIF87a / GIF89a
  }
  if (
    buffer.length >= 12 &&
    buffer.toString('ascii', 0, 4) === 'RIFF' &&
    buffer.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return 'webp'; // RIFF....WEBP
  }
  return null;
}

export type PreparedVisionImage =
  { ok: true; buffer: Buffer; mimeType: string; note?: string } | { ok: false; reason: string };

/** Validation only for an admitted native CLI vision target. Never rewrites pixels. */
export function prepareOriginalVisionImage(
  imageB64: string,
  declaredMimeType: string,
): PreparedVisionImage {
  const dataUrl = /^data:([^;,]+);base64,(.*)$/s.exec(imageB64);
  const b64 = dataUrl?.[2] ?? imageB64;
  if (
    b64.length > Math.ceil(NATIVE_ORIGINAL_IMAGE_BYTES / 3) * 4 ||
    b64.length === 0 ||
    b64.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]*={0,2}$/.test(b64)
  ) {
    return { ok: false, reason: 'native-original-image:invalid-base64-or-byte-limit' };
  }
  const buffer = Buffer.from(b64, 'base64');
  if (
    buffer.length === 0 ||
    buffer.length > NATIVE_ORIGINAL_IMAGE_BYTES ||
    buffer.toString('base64') !== b64
  ) {
    return { ok: false, reason: 'native-original-image:invalid-base64-or-byte-limit' };
  }
  const format = sniffImageFormat(buffer);
  if (
    format === null ||
    declaredMimeType.trim().toLowerCase() !== MIME_BY_SNIFFED_FORMAT[format] ||
    (dataUrl !== null && dataUrl[1].toLowerCase() !== MIME_BY_SNIFFED_FORMAT[format])
  ) {
    return { ok: false, reason: 'native-original-image:format-or-mime-mismatch' };
  }
  try {
    const inspect = getL4MediaPorts().inspectImageBuffer;
    if (inspect) {
      const info = inspect(buffer);
      if (
        info.empty ||
        !Number.isSafeInteger(info.width) ||
        !Number.isSafeInteger(info.height) ||
        info.width <= 0 ||
        info.height <= 0
      ) {
        return { ok: false, reason: 'native-original-image:undecodable-image' };
      }
    }
  } catch {
    return { ok: false, reason: 'native-original-image:undecodable-image' };
  }
  return { ok: true, buffer, mimeType: MIME_BY_SNIFFED_FORMAT[format] };
}
