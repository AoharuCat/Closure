import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@closure/storage-engine/db', () => ({ closeDb: vi.fn() }));
vi.mock('electron', () => ({
  BrowserWindow: class {},
  session: { defaultSession: {} },
}));

import {
  buildMainRendererCsp,
  createHardenedBrowserWindow,
  installHardenedSessionGuards,
  isAllowedMainWindowNavigation,
  isAllowedSessionDownloadUrl,
  isAllowedSubframeNavigation,
  resolveMainRendererEntry,
} from '../main/security/hardenedWindow';
import { STUDIO_CSP } from '../main/studioProtocol';

const RENDERER_HTML = path.resolve('/app/dist/renderer/index.html');
const RENDERER_FILE_URL = pathToFileURL(RENDERER_HTML).href;

describe('resolveMainRendererEntry (M-P1-01 packaged env isolation)', () => {
  it('strictly ignores ELECTRON_RENDERER_URL in packaged builds and logs a warning', () => {
    const warn = vi.fn();
    const entry = resolveMainRendererEntry({
      isDev: false,
      rendererHtmlPath: RENDERER_HTML,
      devRendererUrl: 'http://localhost:5173',
      logger: { warn },
    });
    expect(entry.kind).toBe('file');
    expect(entry.entryUrl).toBe(RENDERER_FILE_URL);
    expect(entry.allowedDevOrigin).toBeNull();
    expect(entry.ignoredPackagedEnvUrl).toBe(true);
    expect(warn).toHaveBeenCalledOnce();
  });

  it('accepts loopback dev server URLs in dev mode', () => {
    for (const devUrl of ['http://localhost:5173', 'http://127.0.0.1:4173/', 'http://[::1]:5173']) {
      const entry = resolveMainRendererEntry({
        isDev: true,
        rendererHtmlPath: RENDERER_HTML,
        devRendererUrl: devUrl,
      });
      expect(entry.kind).toBe('url');
      expect(entry.allowedDevOrigin).toBe(new URL(devUrl).origin);
    }
  });

  it('rejects non-loopback, spoofed-prefix, credentialed, and malformed dev URLs', () => {
    const badUrls = [
      'http://localhost.attacker.example:5173',
      'https://evil.example/app',
      'http://user:pass@localhost:5173',
      'file:///C:/evil.html',
      'not a url',
    ];
    for (const bad of badUrls) {
      const warn = vi.fn();
      const entry = resolveMainRendererEntry({
        isDev: true,
        rendererHtmlPath: RENDERER_HTML,
        devRendererUrl: bad,
        logger: { warn },
      });
      expect(entry.kind, `expected fallback for ${bad}`).toBe('file');
      expect(entry.allowedDevOrigin).toBeNull();
      expect(warn).toHaveBeenCalledOnce();
    }
  });
});

describe('exact will-navigate & subframe navigation guards', () => {
  it('packaged mode allows only exact renderer index.html and blocks arbitrary file:// or http:// URLs', () => {
    const entry = resolveMainRendererEntry({ isDev: false, rendererHtmlPath: RENDERER_HTML });
    expect(isAllowedMainWindowNavigation(RENDERER_FILE_URL, entry)).toBe(true);
    expect(isAllowedMainWindowNavigation(`${RENDERER_FILE_URL}#/projects`, entry)).toBe(true);
    expect(isAllowedMainWindowNavigation(`${RENDERER_FILE_URL}?tab=writing`, entry)).toBe(true);

    const siblingHtml = pathToFileURL(path.resolve('/app/dist/renderer/evil.html')).href;
    const downloadedHtml = pathToFileURL(path.resolve('/Users/me/Downloads/phish.html')).href;
    expect(isAllowedMainWindowNavigation(siblingHtml, entry)).toBe(false);
    expect(isAllowedMainWindowNavigation(downloadedHtml, entry)).toBe(false);
    expect(isAllowedMainWindowNavigation('http://localhost:5173', entry)).toBe(false);
    expect(isAllowedMainWindowNavigation('https://example.com', entry)).toBe(false);
    expect(isAllowedMainWindowNavigation('javascript:alert(1)', entry)).toBe(false);
  });

  it('dev mode enforces exact origin match and blocks localhost.attacker.example, other ports, and file://', () => {
    const entry = resolveMainRendererEntry({
      isDev: true,
      rendererHtmlPath: RENDERER_HTML,
      devRendererUrl: 'http://localhost:5173',
    });
    expect(isAllowedMainWindowNavigation('http://localhost:5173/', entry)).toBe(true);
    expect(isAllowedMainWindowNavigation('http://localhost:5173/editor?id=1#top', entry)).toBe(
      true,
    );
    expect(isAllowedMainWindowNavigation('http://localhost.attacker.example:5173/', entry)).toBe(
      false,
    );
    expect(isAllowedMainWindowNavigation('http://localhost:9999/', entry)).toBe(false);
    expect(isAllowedMainWindowNavigation('http://127.0.0.1:5173/', entry)).toBe(false);
    expect(isAllowedMainWindowNavigation(RENDERER_FILE_URL, entry)).toBe(false);
  });

  it('subframe allowlist permits closure-studio://local and about:blank while blocking untrusted origins', () => {
    const entry = resolveMainRendererEntry({ isDev: false, rendererHtmlPath: RENDERER_HTML });
    expect(isAllowedSubframeNavigation('closure-studio://local/index.html', entry)).toBe(true);
    expect(isAllowedSubframeNavigation('about:blank', entry)).toBe(true);
    expect(isAllowedSubframeNavigation('closure-studio://evil/index.html', entry)).toBe(false);
    expect(isAllowedSubframeNavigation('closure-studio://user@local/index.html', entry)).toBe(
      false,
    );
    expect(isAllowedSubframeNavigation('closure-studio://local:8080/index.html', entry)).toBe(
      false,
    );
    expect(isAllowedSubframeNavigation('https://evil.example/embed', entry)).toBe(false);
    expect(
      isAllowedSubframeNavigation(pathToFileURL(path.resolve('/tmp/evil.html')).href, entry),
    ).toBe(false);
  });
});

describe('production CSP & session permission/download hardening', () => {
  it('production CSP includes object-src none, base-uri none, form-action none, frame-ancestors none and drops https: from connect-src', () => {
    const csp = buildMainRendererCsp({ isDev: false });
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("base-uri 'none'");
    expect(csp).toContain("form-action 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("script-src 'self'");
    expect(csp).not.toContain("'unsafe-eval'");
    const connectDirective = csp
      .split(';')
      .map((s) => s.trim())
      .find((s) => s.startsWith('connect-src'));
    expect(connectDirective).toBeDefined();
    expect(connectDirective).not.toContain('https:');
  });

  it('installs 4-arg permission request denial, permission check denial, CSP headers, and external download cancellation idempotently', () => {
    type HeaderCb = (
      details: { url: string; responseHeaders: Record<string, string[]> },
      cb: (res: { responseHeaders: Record<string, string[]> }) => void,
    ) => void;
    type PermReqCb = (
      wc: unknown,
      perm: string,
      cb: (allow: boolean) => void,
      details: unknown,
    ) => void;
    type DownloadCb = (
      event: { preventDefault: () => void },
      item: { getURL: () => string; cancel: () => void },
    ) => void;

    let headersHandler: HeaderCb | undefined;
    let permReqHandler: PermReqCb | undefined;
    let permCheckHandler: (() => boolean) | undefined;
    let downloadHandler: DownloadCb | undefined;

    const mockSession = {
      webRequest: {
        onHeadersReceived: vi.fn((fn: HeaderCb) => {
          headersHandler = fn;
        }),
      },
      setPermissionRequestHandler: vi.fn((fn: PermReqCb) => {
        permReqHandler = fn;
      }),
      setPermissionCheckHandler: vi.fn((fn: () => boolean) => {
        permCheckHandler = fn;
      }),
      on: vi.fn((event: string, fn: DownloadCb) => {
        if (event === 'will-download') downloadHandler = fn;
      }),
    };

    const warn = vi.fn();
    installHardenedSessionGuards(mockSession as never, { isDev: false, logger: { warn } });
    // Second call must be a no-op (idempotent per session instance).
    installHardenedSessionGuards(mockSession as never, { isDev: false, logger: { warn } });
    expect(mockSession.webRequest.onHeadersReceived).toHaveBeenCalledTimes(1);
    expect(mockSession.setPermissionRequestHandler).toHaveBeenCalledTimes(1);
    expect(mockSession.setPermissionCheckHandler).toHaveBeenCalledTimes(1);

    // Verify 4-arg Electron permission request signature does NOT treat webContents as callback
    const denyCb = vi.fn();
    permReqHandler!({ id: 1 }, 'notifications', denyCb, { isMainFrame: true });
    expect(denyCb).toHaveBeenCalledExactlyOnceWith(false);
    expect(permCheckHandler!()).toBe(false);

    // Verify CSP headers for studio vs main production document
    const studioOut = vi.fn();
    headersHandler!({ url: 'closure-studio://local/index.html', responseHeaders: {} }, studioOut);
    expect(studioOut.mock.calls[0]![0].responseHeaders['Content-Security-Policy']).toEqual([
      STUDIO_CSP,
    ]);

    const mainOut = vi.fn();
    headersHandler!({ url: RENDERER_FILE_URL, responseHeaders: {} }, mainOut);
    expect(mainOut.mock.calls[0]![0].responseHeaders['Content-Security-Policy']).toEqual([
      buildMainRendererCsp({ isDev: false }),
    ]);

    // Verify will-download blocks external drive-by downloads and permits blob:/data: exports
    expect(isAllowedSessionDownloadUrl('blob:null/1234')).toBe(true);
    expect(isAllowedSessionDownloadUrl('data:application/json;base64,e30=')).toBe(true);
    expect(isAllowedSessionDownloadUrl('https://evil.example/dropper.exe')).toBe(false);
    expect(isAllowedSessionDownloadUrl('file:///C:/Windows/win.ini')).toBe(false);

    const preventExternal = vi.fn();
    const cancelExternal = vi.fn();
    downloadHandler!(
      { preventDefault: preventExternal },
      { getURL: () => 'https://evil.example/dropper.exe', cancel: cancelExternal },
    );
    expect(preventExternal).toHaveBeenCalledOnce();
    expect(cancelExternal).toHaveBeenCalledOnce();

    const preventBlob = vi.fn();
    const cancelBlob = vi.fn();
    downloadHandler!(
      { preventDefault: preventBlob },
      { getURL: () => 'blob:null/export.zip', cancel: cancelBlob },
    );
    expect(preventBlob).not.toHaveBeenCalled();
    expect(cancelBlob).not.toHaveBeenCalled();
  });
});

describe('createHardenedBrowserWindow factory', () => {
  it('forces hardened webPreferences, blocks webview/popups/evil navigations, preserves show:false background CDP mode, and ignores packaged ELECTRON_RENDERER_URL', async () => {
    let capturedOpts: Record<string, unknown> | undefined;
    const listeners = new Map<string, (...args: unknown[]) => void>();
    const setWindowOpenHandler = vi.fn();
    const loadFile = vi.fn(async () => {});
    const loadURL = vi.fn(async () => {});

    class FakeBrowserWindow {
      webContents = {
        session: {
          webRequest: { onHeadersReceived: vi.fn() },
          setPermissionRequestHandler: vi.fn(),
          setPermissionCheckHandler: vi.fn(),
          on: vi.fn(),
        },
        setWindowOpenHandler,
        on: vi.fn((event: string, fn: (...args: unknown[]) => void) => {
          listeners.set(event, fn);
        }),
      };
      loadFile = loadFile;
      loadURL = loadURL;
      constructor(opts: Record<string, unknown>) {
        capturedOpts = opts;
      }
    }

    const result = createHardenedBrowserWindow({
      isDev: false,
      rendererHtmlPath: RENDERER_HTML,
      preloadPath: '/app/dist/preload/index.cjs',
      devRendererUrl: 'https://attacker.example/injected',
      windowOptions: { width: 1440, height: 960, show: false },
      BrowserWindowCtor: FakeBrowserWindow as never,
    });

    expect(capturedOpts?.show).toBe(false);
    expect(capturedOpts?.webPreferences).toEqual({
      preload: '/app/dist/preload/index.cjs',
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      nodeIntegrationInSubFrames: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      navigateOnDragDrop: false,
    });

    // Window open handler must deny
    const openHandler = setWindowOpenHandler.mock.calls[0]![0] as () => { action: string };
    expect(openHandler()).toEqual({ action: 'deny' });

    // will-attach-webview must preventDefault
    const webviewPrevent = vi.fn();
    listeners.get('will-attach-webview')!({ preventDefault: webviewPrevent });
    expect(webviewPrevent).toHaveBeenCalledOnce();

    // will-navigate must block arbitrary file:// and allow exact renderer index.html
    const navEvilPrevent = vi.fn();
    listeners.get('will-navigate')!(
      { preventDefault: navEvilPrevent },
      pathToFileURL(path.resolve('/tmp/evil.html')).href,
    );
    expect(navEvilPrevent).toHaveBeenCalledOnce();

    const navGoodPrevent = vi.fn();
    listeners.get('will-navigate')!(
      { preventDefault: navGoodPrevent },
      `${RENDERER_FILE_URL}#/overview`,
    );
    expect(navGoodPrevent).not.toHaveBeenCalled();

    // loadRenderer in packaged mode MUST call loadFile, never loadURL
    await result.loadRenderer();
    expect(loadFile).toHaveBeenCalledExactlyOnceWith(RENDERER_HTML);
    expect(loadURL).not.toHaveBeenCalled();
  });
});
