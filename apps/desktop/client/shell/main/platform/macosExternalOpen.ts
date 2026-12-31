/**
 * macOS External File Association (`open-file`: `.vpack`, `.closure-map.zip`) &
 * Custom URL Scheme (`open-url`: `closure://`) Coordinator.
 *
 * Security & cold-start invariants:
 * - Registers early on Electron `app` BEFORE `app.whenReady()` so macOS LaunchServices
 *   events during cold start are queued and flushed once the main window finishes loading.
 * - Strictly restricts `open-file` to existing regular `.vpack` / `.closure-map.zip` files,
 *   resolving `realpathSync` and blocking dangerous macOS bundle paths and sensitive OS dirs.
 * - Strictly restricts `open-url` to `closure://` URLs with whitelisted actions & sanitized params.
 */

import { lstatSync, realpathSync, type Stats } from 'node:fs';
import {
  hasDangerousMacosBundleSegment,
  normalizeUnicodePath,
  type ExternalOpenPayload,
} from '@closure/shared-contracts';
import { isUnixSensitiveSystemDirPath } from '@closure/shell-core/platform/macosPath';

export const APP_EXTERNAL_OPEN_CHANNEL = 'app:external-open';

export const ALLOWED_EXTERNAL_OPEN_FILE_SUFFIXES = ['.vpack', '.closure-map.zip'] as const;
export const ALLOWED_DEEP_LINK_HOSTS = new Set([
  'open',
  'project',
  'chapter',
  'settings',
  'help',
  'vpack',
  'atlas',
]);
const ALLOWED_DEEP_LINK_QUERY_KEYS = new Set([
  'id',
  'projectId',
  'chapterId',
  'tab',
  'section',
  'view',
  'ref',
]);
const SAFE_QUERY_VALUE_RE = /^[a-zA-Z0-9._:/-]{1,256}$/;
const SAFE_PATH_SEGMENT_RE = /^[a-zA-Z0-9._-]{1,128}$/;
const MAX_EXTERNAL_URL_LENGTH = 2048;
const MAX_QUEUED_EVENTS = 16;

export interface ExternalOpenValidationDeps {
  readonly realpathSync?: (p: string) => string;
  readonly lstatSync?: (p: string) => Pick<Stats, 'isFile' | 'isSymbolicLink'>;
  readonly now?: () => number;
}

export interface ExternalOpenWindowLike {
  isDestroyed?(): boolean;
  isMinimized?(): boolean;
  restore?(): void;
  show?(): void;
  focus?(): void;
  webContents?: {
    isDestroyed?(): boolean;
    isLoading?(): boolean;
    getURL?(): string;
    once?(event: 'did-finish-load', listener: () => void): void;
    send?(channel: string, payload: ExternalOpenPayload): void;
  };
}

export interface AttachExternalOpenWindowOptions {
  readonly waitForFinishLoad?: boolean;
}

export interface ExternalOpenAppLike {
  on?(
    event: 'open-file',
    listener: (event: { preventDefault: () => void }, filePath: string) => void,
  ): void;
  on?(
    event: 'open-url',
    listener: (event: { preventDefault: () => void }, url: string) => void,
  ): void;
  removeListener?(event: string, listener: (...args: unknown[]) => void): void;
}

/**
 * Validates and canonicalizes an external `open-file` path (`.vpack` / `.closure-map.zip`).
 * Returns `null` (Fail-Closed) for unsupported extensions, missing/non-regular files,
 * macOS executable bundle paths, or OS sensitive system directories.
 */
export function validateExternalOpenFilePath(
  rawFilePath: string,
  deps?: ExternalOpenValidationDeps,
): ExternalOpenPayload | null {
  if (typeof rawFilePath !== 'string') return null;
  const trimmed = rawFilePath.trim();
  if (!trimmed || trimmed.includes('\0') || trimmed.length > 4096) return null;

  const nfcInput = normalizeUnicodePath(trimmed);
  const lowerInput = nfcInput.toLowerCase();
  if (!ALLOWED_EXTERNAL_OPEN_FILE_SUFFIXES.some((suffix) => lowerInput.endsWith(suffix))) {
    return null;
  }
  if (hasDangerousMacosBundleSegment(nfcInput)) return null;

  const realpathFn = deps?.realpathSync ?? ((p: string) => realpathSync(p));
  const lstatFn = deps?.lstatSync ?? ((p: string) => lstatSync(p));

  let realPath: string;
  try {
    realPath = normalizeUnicodePath(realpathFn(nfcInput));
  } catch {
    return null;
  }

  const lowerReal = realPath.toLowerCase();
  if (!ALLOWED_EXTERNAL_OPEN_FILE_SUFFIXES.some((suffix) => lowerReal.endsWith(suffix))) {
    return null;
  }
  if (hasDangerousMacosBundleSegment(realPath)) return null;
  if (isUnixSensitiveSystemDirPath(lowerReal.replace(/\\/g, '/'))) return null;

  try {
    const st = lstatFn(realPath);
    if (st.isSymbolicLink() || !st.isFile()) return null;
  } catch {
    return null;
  }

  return {
    kind: 'project-file',
    path: realPath,
    receivedAt: (deps?.now ?? Date.now)(),
  };
}

/**
 * Validates and sanitizes an external `closure://` deep-link URL.
 * Rejects non-`closure:` schemes, non-whitelisted hosts, traversal segments, control chars,
 * and strips any non-whitelisted or malformed query parameters.
 */
export function validateExternalDeepLinkUrl(
  rawUrl: string,
  deps?: Pick<ExternalOpenValidationDeps, 'now'>,
): ExternalOpenPayload | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (
    !trimmed ||
    trimmed.length > MAX_EXTERNAL_URL_LENGTH ||
    /[\u0000-\u001f\u007f]/.test(trimmed)
  ) {
    return null;
  }
  // Reject raw or percent-encoded dot-segment traversal BEFORE `new URL()` collapses `..`.
  const schemeEnd = trimmed.indexOf('://');
  if (schemeEnd === -1) return null;
  const rawAfterScheme = trimmed.slice(schemeEnd + 3).split(/[?#]/)[0] ?? '';
  if (/(?:^|[\\/])\.\.(?:[\\/]|$)/i.test(rawAfterScheme) || /%2e%2e/i.test(rawAfterScheme)) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'closure:') return null;
  if (parsed.username || parsed.password || parsed.port) return null;

  const host = parsed.hostname.toLowerCase();
  if (!ALLOWED_DEEP_LINK_HOSTS.has(host)) return null;

  const rawSegments = parsed.pathname.split('/').filter(Boolean);
  const safeSegments: string[] = [];
  for (const seg of rawSegments) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(seg);
    } catch {
      return null;
    }
    if (decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\')) {
      return null;
    }
    if (!SAFE_PATH_SEGMENT_RE.test(decoded)) return null;
    safeSegments.push(encodeURIComponent(decoded));
  }

  const sanitizedParams = new URLSearchParams();
  for (const [key, value] of parsed.searchParams.entries()) {
    if (!ALLOWED_DEEP_LINK_QUERY_KEYS.has(key)) continue;
    const cleanVal = value.trim();
    if (!SAFE_QUERY_VALUE_RE.test(cleanVal)) continue;
    if (cleanVal.includes('..')) continue;
    sanitizedParams.set(key, cleanVal);
  }

  const pathPart = safeSegments.length > 0 ? `/${safeSegments.join('/')}` : '';
  const queryStr = sanitizedParams.toString();
  const sanitizedUrl = `closure://${host}${pathPart}${queryStr ? `?${queryStr}` : ''}`;

  return {
    kind: 'deep-link',
    url: sanitizedUrl,
    receivedAt: (deps?.now ?? Date.now)(),
  };
}

export interface MacosExternalOpenController {
  handleOpenFile(filePath: string): ExternalOpenPayload | null;
  handleOpenUrl(rawUrl: string): ExternalOpenPayload | null;
  attachWindow(win: ExternalOpenWindowLike, options?: AttachExternalOpenWindowOptions): void;
  setWindowRequester(requester: (() => void) | null): void;
  getPendingCount(): number;
  registerAppListeners(appApi: ExternalOpenAppLike): () => void;
}

export interface CreateMacosExternalOpenOptions extends ExternalOpenValidationDeps {
  readonly onRequestWindow?: () => void;
}

function isWindowReadyToReceive(win: ExternalOpenWindowLike | null): win is ExternalOpenWindowLike {
  if (!win || (typeof win.isDestroyed === 'function' && win.isDestroyed())) return false;
  const wc = win.webContents;
  if (!wc || (typeof wc.isDestroyed === 'function' && wc.isDestroyed())) return false;
  if (typeof wc.isLoading === 'function' && wc.isLoading()) return false;
  return typeof wc.send === 'function';
}

export function createMacosExternalOpenController(
  options: CreateMacosExternalOpenOptions = {},
): MacosExternalOpenController {
  const queue: ExternalOpenPayload[] = [];
  let attachedWin: ExternalOpenWindowLike | null = null;
  let windowReady = false;
  let requestWindow: (() => void) | null = options.onRequestWindow ?? null;

  const flushToWindow = (): void => {
    if (!windowReady || !isWindowReadyToReceive(attachedWin)) return;
    while (queue.length > 0) {
      const next = queue.shift()!;
      attachedWin.webContents?.send?.(APP_EXTERNAL_OPEN_CHANNEL, next);
    }
  };

  const enqueueOrDeliver = (payload: ExternalOpenPayload): void => {
    if (windowReady && isWindowReadyToReceive(attachedWin)) {
      if (typeof attachedWin.isMinimized === 'function' && attachedWin.isMinimized())
        attachedWin.restore?.();
      attachedWin.show?.();
      attachedWin.focus?.();
      attachedWin.webContents?.send?.(APP_EXTERNAL_OPEN_CHANNEL, payload);
      return;
    }
    if (queue.length >= MAX_QUEUED_EVENTS) {
      queue.shift();
    }
    queue.push(payload);
    if (
      !attachedWin ||
      (typeof attachedWin.isDestroyed === 'function' && attachedWin.isDestroyed())
    ) {
      requestWindow?.();
    }
  };

  return {
    handleOpenFile(filePath: string): ExternalOpenPayload | null {
      const payload = validateExternalOpenFilePath(filePath, options);
      if (!payload) return null;
      enqueueOrDeliver(payload);
      return payload;
    },

    handleOpenUrl(rawUrl: string): ExternalOpenPayload | null {
      const payload = validateExternalDeepLinkUrl(rawUrl, options);
      if (!payload) return null;
      enqueueOrDeliver(payload);
      return payload;
    },

    attachWindow(win: ExternalOpenWindowLike, attachOpts?: AttachExternalOpenWindowOptions): void {
      attachedWin = win;
      const wc = win.webContents;
      const hasEmptyUrl = typeof wc?.getURL === 'function' ? !wc.getURL()?.trim() : false;
      const mustWait =
        attachOpts?.waitForFinishLoad === true ||
        (typeof wc?.isLoading === 'function' ? wc.isLoading() : true) ||
        hasEmptyUrl;
      if (wc && typeof wc.once === 'function' && mustWait) {
        windowReady = false;
        wc.once('did-finish-load', () => {
          if (attachedWin !== win) return;
          windowReady = true;
          flushToWindow();
        });
      } else if (!mustWait) {
        windowReady = true;
        flushToWindow();
      } else {
        windowReady = false;
      }
    },

    setWindowRequester(requester: (() => void) | null): void {
      requestWindow = requester;
    },

    getPendingCount(): number {
      return queue.length;
    },

    registerAppListeners(appApi: ExternalOpenAppLike): () => void {
      if (typeof appApi?.on !== 'function') return () => {};
      const onOpenFile = (event: { preventDefault: () => void }, filePath: string): void => {
        event.preventDefault();
        this.handleOpenFile(filePath);
      };
      const onOpenUrl = (event: { preventDefault: () => void }, rawUrl: string): void => {
        event.preventDefault();
        this.handleOpenUrl(rawUrl);
      };
      appApi.on('open-file', onOpenFile);
      appApi.on('open-url', onOpenUrl);
      return () => {
        appApi.removeListener?.('open-file', onOpenFile as (...args: unknown[]) => void);
        appApi.removeListener?.('open-url', onOpenUrl as (...args: unknown[]) => void);
      };
    },
  };
}
