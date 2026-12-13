import type { SavedImageFile } from '@closure/shared-contracts';
import { normalizePath } from '../utils/paths';
import { callDesktop, callDesktopOptional } from './callDesktop';

export const CHAT_IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif)$/i;
const CHAT_IMAGE_MIME = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
export const CHAT_IMAGE_ACCEPT = '.png,.jpg,.jpeg,.webp,.gif';
export const CHAT_IMAGE_MAX_BYTES = 10 * 1024 * 1024;
export const CHAT_IMAGE_JPEG_QUALITIES = [0.85, 0.6] as const;

export type ChatImageCompressResult =
  | {
      ok: true;
      bytes: Uint8Array;
      b64: string;
      mimeType: string;
      dataUrl: string;
      width: number;
      height: number;
    }
  | { ok: false; reason: 'not-image' | 'too-large' | 'decode-failed' };

export const isChatImageFile = (file: File): boolean =>
  CHAT_IMAGE_MIME.has(file.type) || CHAT_IMAGE_EXT_RE.test(file.name);

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

function extMime(name: string): string {
  const ext = CHAT_IMAGE_EXT_RE.exec(name)?.[1]?.toLowerCase();
  if (!ext) return '';
  if (ext === 'png') return 'image/png';
  if (ext === 'gif') return 'image/gif';
  if (ext === 'webp') return 'image/webp';
  return 'image/jpeg';
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(new Error('file read failed'));
    reader.onabort = () => reject(new Error('file read aborted'));
    reader.readAsDataURL(file);
  });
}

function splitDataUrl(dataUrl: string): { b64: string; bytes: Uint8Array } | null {
  const match = /^data:[^;,]*(?:;base64)?,([\s\S]*)$/.exec(dataUrl);
  if (!match) return null;
  const b64 = match[1];
  return { b64, bytes: base64ToBytes(b64) };
}

type DecodableImage = HTMLImageElement & { decode?: () => Promise<void> };

function loadImageElement(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image() as DecodableImage;
    img.onload = () => {
      const dec = img.decode;
      if (typeof dec === 'function')
        dec.call(img).then(
          () => resolve(img),
          () => resolve(img),
        );
      else resolve(img);
    };
    img.onerror = () => reject(new Error('image decode failed'));
    img.src = src;
  });
}

function reencodeJpeg(
  img: HTMLImageElement,
  width: number,
  height: number,
  quality: number,
): { b64: string; bytes: Uint8Array } | null {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, width, height);
  ctx.drawImage(img, 0, 0, width, height);
  const dataUrl = canvas.toDataURL('image/jpeg', quality);
  const idx = dataUrl.indexOf('base64,');
  if (idx === -1 || !dataUrl.startsWith('data:image/jpeg')) return null;
  const b64 = dataUrl.slice(idx + 7);
  return { b64, bytes: base64ToBytes(b64) };
}

export async function compressChatImage(file: File): Promise<ChatImageCompressResult> {
  if (!isChatImageFile(file)) return { ok: false, reason: 'not-image' };
  let bytes: Uint8Array;
  let fileB64: string;
  try {
    const split = splitDataUrl(await readFileAsDataUrl(file));
    if (!split) return { ok: false, reason: 'decode-failed' };
    ({ b64: fileB64, bytes } = split);
  } catch {
    return { ok: false, reason: 'decode-failed' };
  }
  const mimeType = file.type || extMime(file.name) || 'image/png';
  let img: HTMLImageElement;
  try {
    img = await loadImageElement(`data:${mimeType};base64,${fileB64}`);
  } catch {
    return { ok: false, reason: 'decode-failed' };
  }
  const width = img.naturalWidth || img.width;
  const height = img.naturalHeight || img.height;
  if (bytes.length <= CHAT_IMAGE_MAX_BYTES) {
    return {
      ok: true,
      bytes,
      b64: fileB64,
      mimeType,
      dataUrl: `data:${mimeType};base64,${fileB64}`,
      width,
      height,
    };
  }
  for (const quality of CHAT_IMAGE_JPEG_QUALITIES) {
    const reencoded = reencodeJpeg(img, width, height, quality);
    if (reencoded && reencoded.bytes.length <= CHAT_IMAGE_MAX_BYTES) {
      return {
        ok: true,
        bytes: reencoded.bytes,
        b64: reencoded.b64,
        mimeType: 'image/jpeg',
        dataUrl: `data:image/jpeg;base64,${reencoded.b64}`,
        width,
        height,
      };
    }
  }
  return { ok: false, reason: 'too-large' };
}

/** Lowercase hex SHA-256 matching shell `agentImageParts.resolveImageBytes`. */
export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error('crypto.subtle unavailable');
  const digest = await subtle.digest('SHA-256', bytes as unknown as ArrayBuffer);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

export const imageFileStem = (name: string): string =>
  name.replace(/\.[^.]+$/, '').trim() || `image-${Date.now()}`;

export const saveChatImage = (
  projectPath: string,
  b64Json: string,
  mimeType: string,
  fileNameStem: string,
): Promise<SavedImageFile> =>
  callDesktop('fs', 'saveBase64Image', projectPath, {
    b64Json,
    mimeType,
    directory: 'inbox/images',
    notify: true,
    fileName: fileNameStem,
  });

export const chatImageAbsolutePath = (projectPath: string, imageRelPath: string): string =>
  normalizePath(`${projectPath}/${imageRelPath.replace(/^\/+/, '')}`);

export function subscribeImageRelayProgress(
  onProgress: (progress: { current: number; total: number }) => void,
): (() => void) | null {
  const off = callDesktopOptional('agent', 'onImageRelayProgress', onProgress);
  return typeof off === 'function' ? off : null;
}
