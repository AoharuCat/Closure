import {
  BrowserWindow,
  session,
  type BrowserWindowConstructorOptions,
  type Session,
} from 'electron';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { normalizeScopePathForCompare } from '@closure/shell-core/platform/macosPath';
import { STUDIO_CSP, STUDIO_ORIGIN } from '../studioProtocol';

export interface HardenedWindowLogger {
  warn(objOrMsg: unknown, msg?: string): void;
}

export interface ResolvedMainRendererEntry {
  readonly kind: 'file' | 'url';
  readonly entryUrl: string;
  readonly filePath: string;
  readonly allowedDevOrigin: string | null;
  readonly ignoredPackagedEnvUrl: boolean;
}

export interface ResolveMainRendererEntryOptions {
  readonly isDev: boolean;
  readonly rendererHtmlPath: string;
  readonly devRendererUrl?: string;
  readonly logger?: HardenedWindowLogger;
}

export interface HardenedBrowserWindowOptions {
  readonly isDev: boolean;
  readonly rendererHtmlPath: string;
  readonly preloadPath: string;
  readonly devRendererUrl?: string;
  readonly windowOptions?: Omit<BrowserWindowConstructorOptions, 'webPreferences'>;
  readonly targetSession?: Session;
  readonly logger?: HardenedWindowLogger;
  readonly BrowserWindowCtor?: typeof BrowserWindow;
}

export interface HardenedBrowserWindowResult {
  readonly window: BrowserWindow;
  readonly entry: ResolvedMainRendererEntry;
  loadRenderer(): Promise<void>;
}

const LOOPBACK_DEV_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
const hardenedSessions = new WeakSet<object>();

function normalizeFilesystemPathForCompare(filePath: string): string {
  return normalizeScopePathForCompare(path.resolve(filePath));
}

/**
 * Resolve the main renderer entry document URL with strict packaged-mode isolation:
 * - Packaged builds (`!isDev`) NEVER honor `ELECTRON_RENDERER_URL` and always load the local HTML file.
 * - Development builds only accept loopback `http:`/`https:` URLs without embedded credentials;
 *   malformed or non-loopback URLs (e.g. `http://localhost.attacker.example`) are rejected.
 */
export function resolveMainRendererEntry(
  options: ResolveMainRendererEntryOptions,
): ResolvedMainRendererEntry {
  const filePath = path.resolve(options.rendererHtmlPath);
  const fileEntryUrl = pathToFileURL(filePath).href;
  const rawDevUrl = typeof options.devRendererUrl === 'string' ? options.devRendererUrl.trim() : '';

  if (!options.isDev) {
    if (rawDevUrl.length > 0) {
      options.logger?.warn(
        { ignoredEnv: 'ELECTRON_RENDERER_URL' },
        'ignored ELECTRON_RENDERER_URL in packaged build',
      );
    }
    return Object.freeze({
      kind: 'file',
      entryUrl: fileEntryUrl,
      filePath,
      allowedDevOrigin: null,
      ignoredPackagedEnvUrl: rawDevUrl.length > 0,
    });
  }

  if (rawDevUrl.length > 0) {
    try {
      const parsed = new URL(rawDevUrl);
      const isHttp = parsed.protocol === 'http:' || parsed.protocol === 'https:';
      const isLoopback = LOOPBACK_DEV_HOSTS.has(parsed.hostname.toLowerCase());
      const hasCredentials = parsed.username.length > 0 || parsed.password.length > 0;
      if (isHttp && isLoopback && !hasCredentials) {
        return Object.freeze({
          kind: 'url',
          entryUrl: parsed.href,
          filePath,
          allowedDevOrigin: parsed.origin,
          ignoredPackagedEnvUrl: false,
        });
      }
      options.logger?.warn(
        { url: rawDevUrl },
        'rejected non-loopback or credentialed ELECTRON_RENDERER_URL in dev mode',
      );
    } catch {
      options.logger?.warn(
        { url: rawDevUrl },
        'rejected malformed ELECTRON_RENDERER_URL in dev mode',
      );
    }
  }

  return Object.freeze({
    kind: 'file',
    entryUrl: fileEntryUrl,
    filePath,
    allowedDevOrigin: null,
    ignoredPackagedEnvUrl: false,
  });
}

/**
 * Defense-in-depth CSP for the main renderer window:
 * - Adds `object-src 'none'`, `base-uri 'none'`, `form-action 'none'`, and `frame-ancestors 'none'`.
 * - Removes broad `https:` from `connect-src` (all external network calls happen in the main process).
 * - Keeps `frame-src closure-studio://local` for the isolated Studio iframe.
 */
export function buildMainRendererCsp(options: { isDev: boolean }): string {
  const { isDev } = options;
  return [
    "default-src 'self'",
    `frame-src ${STUDIO_ORIGIN}`,
    "frame-ancestors 'none'",
    isDev ? "script-src 'self' 'unsafe-eval'" : "script-src 'self'",
    // Google Sans, Noto Sans SC and Google Sans Code are bundled locally.
    // 'self' covers Vite's fingerprinted WOFF2; data: supports user-imported fonts.
    "style-src 'self' 'unsafe-inline'",
    "font-src 'self' data:",
    "img-src 'self' data: blob: closure-file: orison-file: https:",
    "worker-src 'self' blob:",
    isDev
      ? "connect-src 'self' blob: data: ws://localhost:* ws://127.0.0.1:* http://localhost:* http://127.0.0.1:*"
      : "connect-src 'self' blob: data:",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ');
}

/**
 * Exact main-frame navigation allowlist:
 * - When loaded from a validated dev server origin, only exact same-origin URLs are permitted
 *   (blocks `http://localhost.attacker.example`, different ports, and arbitrary `file://` URLs).
 * - When loaded from local `file://` (always in packaged mode), only the exact canonical renderer
 *   `index.html` path is permitted (blocks arbitrary local `.html` files dropped/opened via `file://`).
 */
export function isAllowedMainWindowNavigation(
  targetUrl: string,
  entry: ResolvedMainRendererEntry,
): boolean {
  let parsed: URL;
  try {
    parsed = new URL(targetUrl);
  } catch {
    return false;
  }

  if (parsed.username.length > 0 || parsed.password.length > 0) {
    return false;
  }

  if (entry.allowedDevOrigin !== null) {
    return parsed.origin === entry.allowedDevOrigin;
  }

  if (parsed.protocol !== 'file:') {
    return false;
  }

  try {
    const targetPath = fileURLToPath(parsed);
    return (
      normalizeFilesystemPathForCompare(targetPath) ===
      normalizeFilesystemPathForCompare(entry.filePath)
    );
  } catch {
    return false;
  }
}

/**
 * Subframe navigation allowlist:
 * permits only the main renderer entry, the isolated `closure-studio://local` origin,
 * and inert `about:blank` / `about:srcdoc` frames.
 */
export function isAllowedSubframeNavigation(
  targetUrl: string,
  entry: ResolvedMainRendererEntry,
): boolean {
  if (targetUrl === 'about:blank' || targetUrl === 'about:srcdoc') {
    return true;
  }
  try {
    const parsed = new URL(targetUrl);
    if (
      parsed.protocol === 'closure-studio:' &&
      parsed.hostname === 'local' &&
      parsed.username.length === 0 &&
      parsed.password.length === 0 &&
      parsed.port.length === 0
    ) {
      return true;
    }
  } catch {
    return false;
  }
  return isAllowedMainWindowNavigation(targetUrl, entry);
}

/**
 * Only local in-memory exports (`blob:` / `data:`) triggered by renderer UI actions are allowed
 * on the main window session; all external drive-by downloads (`http:`, `https:`, `file:`, etc.)
 * are cancelled at the Session level.
 */
export function isAllowedSessionDownloadUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'blob:' || parsed.protocol === 'data:';
  } catch {
    return false;
  }
}

/**
 * Install idempotent session-level Electron security guards once per `Session` instance:
 * - Production CSP + isolated `STUDIO_CSP` on `closure-studio://`
 * - Default-deny `setPermissionRequestHandler` (correct 4-argument Electron signature)
 * - Default-deny `setPermissionCheckHandler`
 * - Session-level `will-download` guard cancelling unexpected external downloads
 */
export function installHardenedSessionGuards(
  targetSession: Session,
  options: { isDev: boolean; logger?: HardenedWindowLogger },
): void {
  if (!targetSession || typeof targetSession !== 'object') return;
  if (hardenedSessions.has(targetSession)) return;
  hardenedSessions.add(targetSession);

  const prodCsp = buildMainRendererCsp({ isDev: false });

  if (typeof targetSession.webRequest?.onHeadersReceived === 'function') {
    targetSession.webRequest.onHeadersReceived((details, callback) => {
      const isStudio =
        details.url.startsWith(`${STUDIO_ORIGIN}/`) ||
        details.url === STUDIO_ORIGIN ||
        details.url.startsWith('closure-studio://');
      const policy = isStudio ? STUDIO_CSP : options.isDev ? undefined : prodCsp;
      callback({
        responseHeaders: {
          ...details.responseHeaders,
          ...(policy === undefined ? {} : { 'Content-Security-Policy': [policy] }),
        },
      });
    });
  }

  if (typeof targetSession.setPermissionRequestHandler === 'function') {
    targetSession.setPermissionRequestHandler((_webContents, permission, callback, _details) => {
      options.logger?.warn({ permission }, 'denied renderer permission request');
      callback(false);
    });
  }

  if (typeof targetSession.setPermissionCheckHandler === 'function') {
    targetSession.setPermissionCheckHandler(() => false);
  }

  if (typeof targetSession.on === 'function') {
    targetSession.on('will-download', (event, item) => {
      const url = typeof item?.getURL === 'function' ? item.getURL() : '';
      if (!isAllowedSessionDownloadUrl(url)) {
        event.preventDefault();
        if (typeof item?.cancel === 'function') {
          item.cancel();
        }
        options.logger?.warn({ url }, 'cancelled unexpected main session download');
      }
    });
  }
}

/**
 * Unified defense-in-depth main BrowserWindow factory (Wave A1 · M-P1-01).
 * Forces hardened Electron `webPreferences`, exact navigation/webview/popup barriers,
 * default-deny session permissions, and packaged-safe renderer loading while preserving
 * `show: false` for `ORISON_SMOKE=1` and `CLOSURE_BACKGROUND_WINDOW=1` hidden-window CDP.
 */
export function createHardenedBrowserWindow(
  options: HardenedBrowserWindowOptions,
): HardenedBrowserWindowResult {
  const entry = resolveMainRendererEntry({
    isDev: options.isDev,
    rendererHtmlPath: options.rendererHtmlPath,
    devRendererUrl: options.devRendererUrl,
    logger: options.logger,
  });

  const WindowCtor = options.BrowserWindowCtor ?? BrowserWindow;
  const win = new WindowCtor({
    ...options.windowOptions,
    webPreferences: {
      preload: options.preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      nodeIntegrationInSubFrames: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      navigateOnDragDrop: false,
    },
  });

  const targetSession = options.targetSession ?? win.webContents?.session ?? session.defaultSession;
  if (targetSession) {
    installHardenedSessionGuards(targetSession, {
      isDev: options.isDev,
      logger: options.logger,
    });
  }

  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

  win.webContents.on('will-attach-webview', (event) => {
    event.preventDefault();
    options.logger?.warn('blocked renderer webview attachment');
  });

  win.webContents.on('will-navigate', (event, url) => {
    if (!isAllowedMainWindowNavigation(url, entry)) {
      event.preventDefault();
      options.logger?.warn({ url }, 'blocked renderer navigation');
    }
  });

  win.webContents.on('will-frame-navigate', (details) => {
    const targetUrl =
      typeof details === 'object' && details !== null && 'url' in details
        ? String((details as { url?: unknown }).url ?? '')
        : '';
    if (!isAllowedSubframeNavigation(targetUrl, entry)) {
      if (typeof (details as { preventDefault?: unknown }).preventDefault === 'function') {
        (details as { preventDefault: () => void }).preventDefault();
      }
      options.logger?.warn({ url: targetUrl }, 'blocked renderer subframe navigation');
    }
  });

  const loadRenderer = async (): Promise<void> => {
    if (entry.kind === 'url') {
      await win.loadURL(entry.entryUrl);
    } else {
      await win.loadFile(entry.filePath);
    }
  };

  return {
    window: win,
    entry,
    loadRenderer,
  };
}
