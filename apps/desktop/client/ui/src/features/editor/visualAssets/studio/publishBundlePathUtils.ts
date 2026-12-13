import type { BookDistributionProfile } from '@closure/shared-contracts';
import {
  canonicalProjectPath,
  stripPathPrefix,
} from '../../../../shared/store/canonicalProjectPath';

export function toProjectRelativeVisualPath(projectPath: string, rawPath: string): string {
  const stripped = stripPathPrefix(rawPath, projectPath);
  if (stripped !== null) return stripped;
  return rawPath.replace(/\\/g, '/');
}

export function inferMimeTypeFromPath(filePath: string): 'image/png' | 'image/jpeg' | 'image/webp' {
  const lower = filePath.toLowerCase();
  return lower.endsWith('.jpg') || lower.endsWith('.jpeg')
    ? 'image/jpeg'
    : lower.endsWith('.webp')
      ? 'image/webp'
      : 'image/png';
}

export function joinProjectFilePath(root: string, relPath: string): string {
  const sep = root.includes('\\') ? '\\' : '/';
  return `${root.replace(/[\\/]+$/, '')}${sep}${relPath.replace(/^[\\/]+/, '').replace(/[\\/]+/g, sep)}`;
}

export function normalizeComparePath(raw: string): string {
  return canonicalProjectPath(raw);
}

export function decodeBase64ToBytes(rawBase64: string): Uint8Array<ArrayBuffer> | null {
  try {
    if (typeof atob === 'function') {
      const bin = atob(rawBase64);
      if (!bin.length) return null;
      const out = new Uint8Array(new ArrayBuffer(bin.length));
      for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
      return out;
    }
    if (typeof Buffer !== 'undefined') {
      const buf = Buffer.from(rawBase64, 'base64');
      if (!buf.byteLength) return null;
      const out = new Uint8Array(new ArrayBuffer(buf.byteLength));
      out.set(buf);
      return out;
    }
  } catch {
    /* invalid base64 */
  }
  return null;
}

export function coerceBinaryPayload(raw: unknown): Uint8Array<ArrayBuffer> | null {
  if (!raw) return null;
  if (raw instanceof Uint8Array || raw instanceof ArrayBuffer || ArrayBuffer.isView(raw)) {
    const view =
      raw instanceof Uint8Array
        ? raw
        : raw instanceof ArrayBuffer
          ? new Uint8Array(raw)
          : new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
    if (!view.byteLength) return null;
    const copy = new Uint8Array(new ArrayBuffer(view.byteLength));
    copy.set(view);
    return copy;
  }
  if (
    typeof raw === 'object' &&
    (raw as { type?: unknown }).type === 'Buffer' &&
    Array.isArray((raw as { data?: unknown }).data)
  ) {
    const arr = (raw as { data: number[] }).data;
    if (!arr.length) return null;
    const copy = new Uint8Array(new ArrayBuffer(arr.length));
    copy.set(arr);
    return copy;
  }
  return typeof raw === 'string' && raw.trim().length > 0 ? decodeBase64ToBytes(raw.trim()) : null;
}

export function readExplicitDistributionProfile(obj: unknown): BookDistributionProfile | null {
  if (!obj || typeof obj !== 'object') return null;
  const v =
    (obj as Record<string, unknown>).bookDistributionProfile ??
    (obj as Record<string, unknown>).book_distribution_profile;
  return v === 'public_serialized' || v === 'dual_track_hybrid' || v === 'adult_native_r18'
    ? v
    : null;
}

export function triggerBlobDownload(blob: Blob, filename: string): boolean {
  if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return false;
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  if (typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(url);
  return true;
}

export function escapeRegExp(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
