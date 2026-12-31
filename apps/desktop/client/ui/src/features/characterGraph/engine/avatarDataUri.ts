import { registerProjectReset } from '../../../shared/store/resetRegistry';
import { isTestEnvironment } from '../../../widgets/layout/pagePreloader';

/**
 * Async circular avatar Data-URI loader & cache for 2x HiDPI SVG node cards.
 * Draws onto an 80x80 circular <canvas> (`data:image/png;base64,...`), yielding
 * across animation frames (batch 3/frame in browser) to avoid multi-portrait UI stalls.
 */
const AVATAR_PX = 80;
const MAX_CACHE = 200;
const AVATARS_PER_FRAME = 3;

export type ResolvedAvatarImage =
  | { readonly status: 'data-uri'; readonly dataUri: string }
  | { readonly status: 'tainted'; readonly naturalWidth: number; readonly naturalHeight: number }
  | { readonly status: 'failed' };

const settled = new Map<string, ResolvedAvatarImage>();
const inflight = new Map<string, Set<() => void>>();
const pendingEncodeQueue: Array<{ url: string; img: HTMLImageElement; epoch: number }> = [];
let encodeRafId: number | null = null;
let cacheEpoch = 0;

function remember(url: string, res: ResolvedAvatarImage): void {
  if (settled.size >= MAX_CACHE && !settled.has(url)) {
    const oldest = settled.keys().next().value;
    if (oldest !== undefined) settled.delete(oldest);
  }
  settled.set(url, res);
}

function finish(url: string, res: ResolvedAvatarImage, epoch: number): void {
  if (epoch !== cacheEpoch) return;
  remember(url, res);
  const cbs = inflight.get(url);
  inflight.delete(url);
  if (!cbs) return;
  for (const cb of cbs) {
    try {
      cb();
    } catch {
      // Ignore disposed callers
    }
  }
}

function encodeCircularAvatar(url: string, img: HTMLImageElement, epoch: number): void {
  if (epoch !== cacheEpoch || settled.has(url)) return;
  const nw = img.naturalWidth || img.width;
  const nh = img.naturalHeight || img.height;
  if (nw <= 0 || nh <= 0) return finish(url, { status: 'failed' }, epoch);
  try {
    const canvas = document.createElement('canvas');
    canvas.width = AVATAR_PX;
    canvas.height = AVATAR_PX;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      const res: ResolvedAvatarImage = url.startsWith('data:image/')
        ? { status: 'data-uri', dataUri: url }
        : { status: 'failed' };
      return finish(url, res, epoch);
    }
    const side = Math.min(nw, nh);
    const sx = (nw - side) / 2;
    const sy = nh > nw ? (nh - side) * 0.25 : 0;
    ctx.beginPath();
    ctx.arc(AVATAR_PX / 2, AVATAR_PX / 2, AVATAR_PX / 2, 0, Math.PI * 2);
    ctx.clip();
    ctx.drawImage(img, sx, sy, side, side, 0, 0, AVATAR_PX, AVATAR_PX);
    const dataUri = canvas.toDataURL('image/png');
    finish(
      url,
      dataUri.startsWith('data:image/png;base64,')
        ? { status: 'data-uri', dataUri }
        : { status: 'tainted', naturalWidth: nw, naturalHeight: nh },
      epoch,
    );
  } catch {
    finish(url, { status: 'tainted', naturalWidth: nw, naturalHeight: nh }, epoch);
  }
}

function drainEncodeQueue(): void {
  encodeRafId = null;
  const batch = pendingEncodeQueue.splice(0, AVATARS_PER_FRAME);
  for (const item of batch) {
    encodeCircularAvatar(item.url, item.img, item.epoch);
  }
  if (pendingEncodeQueue.length > 0 && typeof window !== 'undefined') {
    encodeRafId = window.requestAnimationFrame(drainEncodeQueue);
  }
}

function enqueueCircularEncode(url: string, img: HTMLImageElement, epoch: number): void {
  if (epoch !== cacheEpoch) return;
  if (
    isTestEnvironment() ||
    typeof window === 'undefined' ||
    typeof window.requestAnimationFrame !== 'function'
  ) {
    encodeCircularAvatar(url, img, epoch);
    return;
  }
  pendingEncodeQueue.push({ url, img, epoch });
  if (encodeRafId === null) {
    encodeRafId = window.requestAnimationFrame(drainEncodeQueue);
  }
}

export function getCachedCircularAvatar(url: string | undefined): ResolvedAvatarImage | undefined {
  return url ? settled.get(url) : undefined;
}

export function resolveCircularAvatar(
  url: string | undefined,
  onReady: () => void,
): ResolvedAvatarImage | null {
  if (!url) return null;
  const hit = settled.get(url);
  if (hit) return hit;

  if (typeof document === 'undefined' || typeof Image === 'undefined') {
    const res: ResolvedAvatarImage = url.startsWith('data:image/')
      ? { status: 'data-uri', dataUri: url }
      : { status: 'failed' };
    remember(url, res);
    return res;
  }

  const pending = inflight.get(url);
  if (pending) {
    pending.add(onReady);
    return null;
  }

  const epoch = cacheEpoch;
  inflight.set(url, new Set([onReady]));
  const img = new Image();
  img.decoding = 'async';
  img.onload = () => {
    if (epoch !== cacheEpoch) return;
    enqueueCircularEncode(url, img, epoch);
  };
  img.onerror = () => {
    if (epoch !== cacheEpoch) return;
    finish(url, { status: 'failed' }, epoch);
  };
  img.src = url;
  return null;
}

export function clearAvatarDataUriCache(): void {
  cacheEpoch += 1;
  settled.clear();
  inflight.clear();
  pendingEncodeQueue.length = 0;
  if (encodeRafId !== null && typeof window !== 'undefined') {
    window.cancelAnimationFrame(encodeRafId);
    encodeRafId = null;
  }
}

registerProjectReset(clearAvatarDataUriCache);
