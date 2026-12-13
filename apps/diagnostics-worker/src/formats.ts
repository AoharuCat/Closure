import {
  attachmentItemSchema,
  observationEnvironmentSchema,
  safeLogPackageSchema,
} from '../../../packages/shared-contracts/src/contracts/observability';
import { fail } from './platform';

export function validateFileDeclaration(kind: string, mime: string, size: number): void {
  if (
    !attachmentItemSchema.safeParse({
      attachmentId: '00000000-0000-4000-8000-000000000000',
      kind,
      mediaType: mime,
      bytes: size,
      sha256: '0'.repeat(64),
    }).success
  )
    fail(415, 'unsupported_attachment');
}
function text(bytes: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return fail(422, 'attachment_invalid_utf8');
  }
}
function dimensions(w: number, h: number): void {
  if (!w || !h || w > 16384 || h > 16384 || w * h > 40_000_000) fail(422, 'image_dimensions');
}
export function verifyFormat(kind: string, mime: string, bytes: Uint8Array): void {
  validateFileDeclaration(kind, mime, bytes.length);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (kind === 'screenshot' && mime === 'image/png') {
    const signature = [137, 80, 78, 71, 13, 10, 26, 10];
    if (bytes.length < 45 || signature.some((v, i) => bytes[i] !== v)) fail(422, 'invalid_png');
    let offset = 8,
      seenIHDR = false,
      seenIDAT = false,
      seenEnd = false;
    while (offset + 12 <= bytes.length) {
      const size = view.getUint32(offset),
        type = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8));
      if (offset + 12 + size > bytes.length) fail(422, 'invalid_png');
      if (!seenIHDR && (type !== 'IHDR' || size !== 13)) fail(422, 'invalid_png');
      if (type === 'IHDR') {
        if (seenIHDR) fail(422, 'invalid_png');
        dimensions(view.getUint32(offset + 8), view.getUint32(offset + 12));
        seenIHDR = true;
      }
      if (type === 'IDAT') seenIDAT = true;
      offset += size + 12;
      if (type === 'IEND') {
        if (size || offset !== bytes.length) fail(422, 'invalid_png');
        seenEnd = true;
        break;
      }
    }
    if (!seenIDAT || !seenEnd) fail(422, 'invalid_png');
    return;
  }
  if (kind === 'screenshot' && mime === 'image/jpeg') {
    if (
      bytes.length < 12 ||
      view.getUint16(0) !== 0xffd8 ||
      view.getUint16(bytes.length - 2) !== 0xffd9
    )
      fail(422, 'invalid_jpeg');
    let offset = 2,
      found = false;
    while (offset + 4 < bytes.length) {
      if (bytes[offset++] !== 0xff) fail(422, 'invalid_jpeg');
      while (offset < bytes.length && bytes[offset] === 0xff) offset++;
      if (offset >= bytes.length) fail(422, 'invalid_jpeg');
      const marker = bytes[offset++];
      if (marker === 0xd9 || marker === 0xd8 || marker === 0x00) fail(422, 'invalid_jpeg');
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      if (offset + 2 > bytes.length - 2) fail(422, 'invalid_jpeg');
      const size = view.getUint16(offset);
      if (size < 2 || offset + size > bytes.length - 2) fail(422, 'invalid_jpeg');
      if (marker === 0xda) break;
      if ([0xc0, 0xc1, 0xc2].includes(marker)) {
        if (size < 8) fail(422, 'invalid_jpeg');
        dimensions(view.getUint16(offset + 5), view.getUint16(offset + 3));
        found = true;
      }
      offset += size;
    }
    if (!found) fail(422, 'invalid_jpeg');
    return;
  }
  if (kind === 'native_dump') {
    // Windows MINIDUMP only. Inspect its directory and bounded stream locations;
    // no execution, decompression, symbol analysis or claim of sanitization.
    if (
      bytes.length < 32 ||
      view.getUint32(0, true) !== 0x504d444d ||
      (view.getUint32(4, true) & 0xffff) !== 0xa793
    )
      fail(422, 'invalid_minidump');
    const streams = view.getUint32(8, true),
      rva = view.getUint32(12, true);
    if (!streams || streams > 4096 || rva < 32 || rva + streams * 12 > bytes.length)
      fail(422, 'invalid_minidump');
    for (let i = 0; i < streams; i++) {
      const size = view.getUint32(rva + i * 12 + 4, true),
        start = view.getUint32(rva + i * 12 + 8, true);
      if (start + size > bytes.length) fail(422, 'invalid_minidump');
    }
    return;
  }
  const value = text(bytes);
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 32 && code !== 9 && code !== 10 && code !== 13)
      fail(422, 'attachment_control_bytes');
  }
  if (kind === 'text') return; // Intentional user-selected reproduction text, never automatic collection.
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    fail(422, 'attachment_invalid_json');
  }
  if (kind === 'safe_logs') {
    if (!safeLogPackageSchema.safeParse(parsed).success) fail(422, 'unsafe_log_shape');
    return;
  }
  if (kind === 'environment') {
    if (!observationEnvironmentSchema.safeParse(parsed).success) fail(422, 'unsafe_environment');
    return;
  }
  fail(415, 'unsupported_attachment');
}
