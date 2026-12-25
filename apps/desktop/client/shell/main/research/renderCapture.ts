import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
/**
 * Render-state page capture service (Story 3.6 WP5, R12 / design D10).
 *
 * `captureRenderedPage(url, opts)` loads a page inside a HIDDEN, fully
 * sandboxed BrowserWindow and returns the DUAL-CHANNEL capture the survey
 * (multimodal-parsing §5.2, MDN) motivates:
 *
 *   1. TEXT — `document.body.textContent`, NOT innerText: innerText honors the
 *      render state, so display:none collapsed blocks (wikidot `[[collapsible]]`
 *      etc.) are DROPPED, while textContent returns everything. Purely-textual
 *      hiding tricks are fully covered by this channel alone.
 *   2. IMAGES — segmented scroll captures via `webContents.capturePage()`
 *      (no fullPage exists — Electron #17834). Purely-visual tricks
 *      (opacity:0 / same-color text / animation reveals / layout storytelling)
 *      only this channel can express; visual analysis itself is the leader's
 *      job composing `analyze_image` (tools stay orthogonal, design D10).
 *
 * Sandbox hardening (survey §4.4 checklist): show:false + sandbox +
 * contextIsolation + nodeIntegration:false + webSecurity, will-navigate locked
 * to the initial URL (post-load auto-nav/redirect smuggling cancelled),
 * setWindowOpenHandler deny, permission requests denied, downloads cancelled.
 *
 * Proxy linkage (design D6; CR P2): the window rides the shared `research`
 * partition session (`webPreferences.partition`), the SAME session
 * `applyResearchProxy` (configIpc) steers and `netFetch` issues from — the
 * system/custom/off tier governs this window with zero extra wiring, and the
 * session's webRequest private-net filter covers the sandbox's subresources
 * (arbitrary page JS cannot reach literal-IP private hosts).
 *
 * NEVER throws — every failure (SSRF block, load failure, timeout, abort)
 * returns `{ ok:false, error }` with a friendly message (R8).
 *
 * Windows note (survey §4.1): hidden ≠ minimized — a minimized window captures
 * a 0-height image on Windows; the window is only ever hidden, never minimized.
 *
 * Testability: the BrowserWindow constructor, the filesystem, the sleep and
 * the clock are ALL injectable seams — unit tests run with ZERO real windows,
 * ZERO fs side effects, and instant waits.
 */
import { BrowserWindow } from 'electron';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { evaluateResearchUrlSync, getResearchSession, RESEARCH_PARTITION } from './researchSession';
import {
  assertPublicHttpUrl,
  SsrfBlockedError,
  type SsrfBlockReason,
} from '@closure/shell-core/research/netGuard';
import { preprocessPage } from './searchBoostPagePreprocess';
import { extractContentWithDefuddle } from './contentExtractors/defuddleExtractor';
import { assertWritableSafePath } from '@closure/shell-core/core/pathGuard';
import {
  assertNotShowcaseSandboxWrite,
  isShowcaseSandboxTarget,
} from '@closure/shell-core/core/showcaseExecutionPolicy';

// ── Constants (design D10 / WP5 scope) ──

export const RENDER_VIEWPORT_WIDTH = 1280;
export const RENDER_VIEWPORT_HEIGHT = 800;
/** Mutation sampling interval: two consecutive equal counts = DOM stable. */
export const RENDER_STABLE_INTERVAL_MS = 500;
/**
 * Per-stage budget for the LOAD phase only (CR P7): a hung page cannot hang
 * the tool call. The TRUE total budget for the whole capture (load + DOM
 * stability + text + screenshots) is {@link RENDER_CAPTURE_TOTAL_BUDGET_MS}.
 */
export const RENDER_LOAD_TIMEOUT_MS = 20_000;
/**
 * TRUE total budget (CR P7): the ENTIRE capture — load, DOM stability wait,
 * text extraction, segmented screenshots — races one 90s clock; exceeding it
 * fails the capture with a render-timeout message.
 */
export const RENDER_CAPTURE_TOTAL_BUDGET_MS = 90_000;
/** Scroll step per captured segment = viewport height. */
export const RENDER_SEGMENT_HEIGHT = RENDER_VIEWPORT_HEIGHT;
/** Taller than 3 viewports → switch to segmented capture. */
export const RENDER_SEGMENT_THRESHOLD = RENDER_VIEWPORT_HEIGHT * 3;
/** Max segments for over-long pages (generous cap for long wiki/reference pages). */
export const RENDER_MAX_SEGMENTS = 24;
/** Settle wait after each scroll before capturePage. */
export const RENDER_SCROLL_SETTLE_MS = 300;
/**
 * research-media retention: screenshots are research intermediates, NOT assets
 * (WP5 scope) — over this count the oldest files (by mtime) are evicted.
 */
export const RENDER_MEDIA_FILE_CAP = 50;
/** Temp directory name under `os.tmpdir()` for readonly/discussion evidence screenshots. */
export const RENDER_READONLY_CACHE_DIR_NAME = 'closure-render-readonly-cache';
/** Max manual redirect hops allowed during initial renderCapture loadURL. */
export const RENDER_MAX_REDIRECTS = 5;
/** Max wait time (ms) when handing a CAPTCHA window to the human user to solve manually. */
export const RENDER_CAPTCHA_WAIT_TIMEOUT_MS = 180_000;
/** Poll interval (ms) while waiting for the human user to finish CAPTCHA verification. */
export const RENDER_CAPTCHA_POLL_INTERVAL_MS = 1_000;

export function resolveReadonlyRenderCacheDir(): string {
  return path.join(os.tmpdir(), RENDER_READONLY_CACHE_DIR_NAME);
}

// ── Injected page scripts (exported so tests match them exactly) ──

/**
 * Install Firecrawl-inspired lightweight NETWORK_TRACKER (active fetch/XHR counter)
 * alongside a MutationObserver so stability detection waits for BOTH pending
 * network requests AND DOM mutations to settle.
 */
export const RENDER_OBSERVER_SCRIPT = `(() => {
  window.__closureMutationCount = 0;
  window.__closurePendingRequests = 0;
  if (!window.__closureNetworkTrackerInstalled) {
    window.__closureNetworkTrackerInstalled = true;
    try {
      const origFetch = window.fetch;
      if (typeof origFetch === 'function') {
        window.fetch = function(...args) {
          window.__closurePendingRequests += 1;
          return Promise.resolve(origFetch.apply(this, args)).finally(() => {
            window.__closurePendingRequests = Math.max(0, (window.__closurePendingRequests || 1) - 1);
          });
        };
      }
      const origOpen = XMLHttpRequest && XMLHttpRequest.prototype && XMLHttpRequest.prototype.open;
      const origSend = XMLHttpRequest && XMLHttpRequest.prototype && XMLHttpRequest.prototype.send;
      if (typeof origOpen === 'function' && typeof origSend === 'function') {
        XMLHttpRequest.prototype.send = function(...args) {
          window.__closurePendingRequests += 1;
          let done = false;
          const finish = () => {
            if (done) return;
            done = true;
            window.__closurePendingRequests = Math.max(0, (window.__closurePendingRequests || 1) - 1);
          };
          this.addEventListener('loadend', finish, { once: true });
          this.addEventListener('error', finish, { once: true });
          this.addEventListener('abort', finish, { once: true });
          try { return origSend.apply(this, args); } catch (e) { finish(); throw e; }
        };
      }
    } catch {}
  }
  new MutationObserver(() => { window.__closureMutationCount += 1; })
    .observe(document.documentElement, {
      childList: true, subtree: true, attributes: true, characterData: true,
    });
  return window.__closureMutationCount;
})()`;

/**
 * Negative value while active fetch/XHR requests are still in-flight (Firecrawl
 * network-idle stability signal), non-negative mutation count once idle.
 */
export const RENDER_READ_MUTATIONS_SCRIPT =
  '(window.__closurePendingRequests > 0 ? -(window.__closurePendingRequests) : window.__closureMutationCount)';

/**
 * Text channel — clones `document.body`, flattens Open Shadow DOM trees,
 * restores lazy-loaded `data-src` / `data-srcset` attributes, and strips
 * non-content tags (`script, style, noscript, template, svg, iframe`) while
 * preserving `display:none` collapsed prose.
 */
export const RENDER_TEXT_CONTENT_SCRIPT = `(() => {
  if (!document.body) return { html: '', text: '', title: typeof document.title === 'string' ? document.title : '' };
  const clone = document.body.cloneNode(true);
  try {
    if (typeof document.body.querySelectorAll === 'function' && typeof clone.querySelectorAll === 'function') {
      const origAll = document.body.querySelectorAll('*');
      const cloneAll = clone.querySelectorAll('*');
      const limit = Math.min(origAll.length, cloneAll.length);
      for (let i = 0; i < limit; i += 1) {
        const sr = origAll[i] && origAll[i].shadowRoot;
        if (sr && typeof sr.innerHTML === 'string' && sr.innerHTML && cloneAll[i]) {
          try {
            const host = cloneAll[i];
            const wrap = document.createElement('div');
            wrap.setAttribute('data-closure-shadow-flattened', '1');
            wrap.innerHTML = sr.innerHTML;
            host.appendChild(wrap);
          } catch {}
        }
      }
    }
  } catch {}
  try {
    if (typeof clone.querySelectorAll === 'function') {
      clone.querySelectorAll('img').forEach((img) => {
        if (!img || typeof img.getAttribute !== 'function' || typeof img.setAttribute !== 'function') return;
        const src = (img.getAttribute('src') || '').trim();
        const lazy = (img.getAttribute('data-src') || img.getAttribute('data-original') || img.getAttribute('data-lazy-src') || '').trim();
        if (lazy && (!src || src.startsWith('data:image/'))) img.setAttribute('src', lazy);
        const lazySrcset = (img.getAttribute('data-srcset') || '').trim();
        if (lazySrcset && !img.getAttribute('srcset')) img.setAttribute('srcset', lazySrcset);
      });
    }
  } catch {}
  clone.querySelectorAll('script, style, noscript, template, svg, iframe').forEach((el) => el.remove());
  return {
    html: clone.innerHTML || '',
    text: clone.textContent || '',
    title: typeof document.title === 'string' ? document.title : '',
  };
})()`;

// ── CAPTCHA / human-verification detection (NEVER auto-click or bypass!) ──

export interface CaptchaDetectionResult {
  detected: boolean;
  kind?: 'cloudflare-turnstile' | 'recaptcha' | 'hcaptcha' | 'human-verification';
  reason?: string;
}

/**
 * Detect whether a loaded page is a human-verification / CAPTCHA gate
 * (Cloudflare Turnstile / cf-challenge, reCAPTCHA, hCaptcha, or explicit
 * Chinese/English verification walls). Only inspects page text/markup; NEVER
 * attempts to click, compute, or bypass any challenge.
 */
export function detectCaptchaChallenge(args: {
  html?: string;
  text?: string;
  title?: string;
  url?: string;
}): CaptchaDetectionResult {
  const html = String(args.html ?? '');
  const text = String(args.text ?? '');
  const title = String(args.title ?? '');
  const url = String(args.url ?? '');
  const lowerHtml = html.toLowerCase();
  const lowerTitle = title.toLowerCase();
  const lowerText = text.toLowerCase();
  const meaningfulChars = text.replace(/\s+/g, '').length;

  // Cloudflare Turnstile / cf-challenge
  if (
    lowerTitle.includes('just a moment') ||
    lowerTitle.includes('attention required! | cloudflare') ||
    (lowerTitle.includes('请稍候') && lowerHtml.includes('cloudflare')) ||
    lowerHtml.includes('/cdn-cgi/challenge-platform') ||
    lowerHtml.includes('cf-turnstile') ||
    lowerHtml.includes('challenges.cloudflare.com/turnstile') ||
    (lowerHtml.includes('cf-challenge') && meaningfulChars < 1200) ||
    url.includes('/cdn-cgi/l/chk_jschl')
  ) {
    return {
      detected: true,
      kind: 'cloudflare-turnstile',
      reason: 'Cloudflare 人机验证 / Turnstile',
    };
  }

  // Only treat reCAPTCHA/hCaptcha/generic text markers as blocking gates when the
  // page lacks substantial article body (normal pages often embed a footer recaptcha).
  if (meaningfulChars < 1500) {
    if (
      lowerHtml.includes('g-recaptcha') ||
      lowerHtml.includes('recaptcha/api.js') ||
      lowerHtml.includes('www.google.com/recaptcha')
    ) {
      return { detected: true, kind: 'recaptcha', reason: 'reCAPTCHA 人机验证' };
    }
    if (lowerHtml.includes('h-captcha') || lowerHtml.includes('js.hcaptcha.com')) {
      return { detected: true, kind: 'hcaptcha', reason: 'hCaptcha 人机验证' };
    }
    if (
      /verify\s+you\s+are\s+human|verifying\s+you\s+are\s+human|are\s+you\s+a\s+robot|checking\s+if\s+the\s+site\s+connection\s+is\s+secure|complete\s+the\s+security\s+check/i.test(
        lowerText,
      ) ||
      /验证您是真人|请完成安全验证|请进行人机验证|安全验证|拖动滑块完成拼图|百度安全验证/.test(text)
    ) {
      return { detected: true, kind: 'human-verification', reason: '网站安全/人机验证页' };
    }
  }

  return { detected: false };
}

/** True in background/hidden-window or automated test environments where interactive windows must never pop up. */
export function isHeadlessOrBackgroundRenderMode(env: NodeJS.ProcessEnv = process.env): boolean {
  return (
    env.CLOSURE_BACKGROUND_WINDOW === '1' ||
    env.VITEST === 'true' ||
    env.NODE_ENV === 'test' ||
    env.CI === 'true'
  );
}

/**
 * Convert the raw value returned by {@link RENDER_TEXT_CONTENT_SCRIPT} into
 * clean Markdown/text (synchronous helper preserved for existing callers/tests).
 */
export function extractCleanRenderedText(raw: unknown, pageUrl: string): string {
  if (typeof raw === 'string') return raw;
  if (raw && typeof raw === 'object') {
    const payload = raw as { html?: unknown; text?: unknown };
    const html = typeof payload.html === 'string' ? payload.html : '';
    const plainText = typeof payload.text === 'string' ? payload.text : '';
    if (html.trim()) {
      const cleaned = preprocessPage(html, pageUrl, { format: 'html' });
      if (cleaned.trim()) return cleaned;
    }
    return plainText
      .replace(/\r\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }
  return String(raw ?? '');
}

/**
 * Async L2 extraction for live rendered DOM HTML — feeds rendered HTML into
 * Defuddle + Trafilatura + Crawl4AI Pruning with safety fallback to `extractCleanRenderedText`.
 */
export async function extractCleanRenderedTextWithL2(
  raw: unknown,
  pageUrl: string,
  signal?: AbortSignal,
): Promise<string> {
  if (typeof raw === 'string') return raw;
  if (raw && typeof raw === 'object') {
    const payload = raw as { html?: unknown; text?: unknown; title?: unknown };
    const html = typeof payload.html === 'string' ? payload.html : '';
    if (html.trim()) {
      try {
        const titleTag =
          typeof payload.title === 'string' && payload.title.trim()
            ? `<title>${payload.title.replace(/</g, '&lt;').replace(/>/g, '&gt;')}</title>`
            : '';
        const fullHtml = `<!doctype html><html><head>${titleTag}</head><body>${html}</body></html>`;
        const extracted = await extractContentWithDefuddle(fullHtml, pageUrl, {
          enableTrafilatura: !isHeadlessOrBackgroundRenderMode(),
          signal,
        });
        if (extracted.markdown.trim()) return extracted.markdown;
      } catch {
        // Fall through to synchronous preprocessPage extractor
      }
    }
  }
  return extractCleanRenderedText(raw, pageUrl);
}

export const RENDER_SCROLL_HEIGHT_SCRIPT = 'document.documentElement.scrollHeight';

/**
 * Force-expand collapsible regions (optional channel): common wiki collapse
 * classes un-hidden via CSS + native `<details>` opened via the `open`
 * attribute (CSS alone cannot reveal a closed details' content — the browser
 * hides it natively).
 */
export const RENDER_EXPAND_SCRIPT = `(() => {
  const css = document.createElement('style');
  css.textContent = '.collapsible-block,.collapsible,.collapsible-block-folded,' +
    '.collapsible-block-unfolded,.collapsible-content{display:block !important;}';
  document.head.appendChild(css);
  document.querySelectorAll('details:not([open])').forEach((d) => { d.open = true; });
  return true;
})()`;

export function renderScrollScript(offset: number): string {
  return `window.scrollTo(0, ${offset})`;
}

// ── Window seam (structural subset of Electron BrowserWindow) ──

export interface CapturedImage {
  toPNG(): Buffer;
}

export interface RenderDownloadItem {
  cancel(): void;
}

export interface RenderSession {
  setPermissionRequestHandler(
    handler: (
      webContents: unknown,
      permission: string,
      callback: (granted: boolean) => void,
    ) => void,
  ): void;
  setPermissionCheckHandler?(handler: () => boolean): void;
  on?(
    event: 'will-download',
    listener: (event: { preventDefault(): void }, item?: RenderDownloadItem) => void,
  ): void;
  removeListener?(
    event: 'will-download',
    listener: (event: { preventDefault(): void }, item?: RenderDownloadItem) => void,
  ): void;
}

export interface RenderWebContents {
  /** Resolves on did-finish-load, rejects on did-fail-load. */
  loadURL(url: string): Promise<void>;
  /** The URL of the loaded page (final URL after redirects) — re-guarded per hop. */
  getURL(): string;
  executeJavaScript(code: string): Promise<unknown>;
  capturePage(): Promise<CapturedImage>;
  stop(): void;
  setWindowOpenHandler(handler: () => { action: 'deny' }): void;
  session: RenderSession;
  on(
    event: 'will-navigate',
    listener: (event: { preventDefault(): void }, url: string) => void,
  ): void;
  on(
    event: 'will-redirect',
    listener: (
      event: { preventDefault(): void },
      url: string,
      isInPlace?: boolean,
      isMainFrame?: boolean,
    ) => void,
  ): void;
  on(event: 'will-attach-webview', listener: (event: { preventDefault(): void }) => void): void;
}

export interface RenderWindow {
  webContents: RenderWebContents;
  destroy(): void;
  /** Optional interactive window controls used ONLY when handing a CAPTCHA page to the user. */
  show?(): void;
  hide?(): void;
  focus?(): void;
  setTitle?(title: string): void;
  isDestroyed?(): boolean;
  on?(event: 'closed', listener: () => void): void;
}

export interface RenderWindowOptions {
  show: false;
  width: number;
  height: number;
  webPreferences: {
    sandbox: boolean;
    contextIsolation: boolean;
    nodeIntegration: boolean;
    webSecurity: boolean;
    javascript: boolean;
    /**
     * Shared research partition (CR P2): the window rides the same session as
     * netFetch — proxy tier applies, and the session's webRequest private-net
     * filter covers sandbox subresources.
     */
    partition: string;
  };
}

export type RenderWindowFactory = (options: RenderWindowOptions) => RenderWindow;

/**
 * Explicitly adapt a real Electron BrowserWindow to {@link RenderWindow} with
 * zero `as unknown as` weak casts, so TypeScript enforces real Electron event
 * names and 4-parameter permission handler signatures at compile time (M-P1-04).
 */
function adaptElectronRenderWindow(win: BrowserWindow): RenderWindow {
  const wc = win.webContents;
  const ses = wc.session;
  // Track exact Electron wrapper references so removeListener detaches cleanly without leaks.
  const willDownloadWrappers = new WeakMap<
    (event: { preventDefault(): void }, item?: RenderDownloadItem) => void,
    (event: Electron.Event, item: Electron.DownloadItem) => void
  >();
  const sessionAdapter: RenderSession = {
    setPermissionRequestHandler: (handler) => {
      ses.setPermissionRequestHandler((webContents, permission, callback) => {
        handler(webContents, permission, callback);
      });
    },
    setPermissionCheckHandler: (handler) => {
      ses.setPermissionCheckHandler(() => handler());
    },
    on: (event, listener) => {
      const wrapped = (e: Electron.Event, item: Electron.DownloadItem) => {
        listener(e, item);
      };
      willDownloadWrappers.set(listener, wrapped);
      ses.on(event, wrapped);
    },
    removeListener: (event, listener) => {
      const wrapped = willDownloadWrappers.get(listener);
      if (wrapped) {
        ses.removeListener(event, wrapped);
        willDownloadWrappers.delete(listener);
      }
    },
  };

  const webContentsAdapter: RenderWebContents = {
    loadURL: (targetUrl) => wc.loadURL(targetUrl),
    getURL: () => wc.getURL(),
    executeJavaScript: (code) => wc.executeJavaScript(code),
    capturePage: () => wc.capturePage(),
    stop: () => wc.stop(),
    setWindowOpenHandler: (handler) => {
      wc.setWindowOpenHandler(() => handler());
    },
    session: sessionAdapter,
    on: ((
      event: 'will-navigate' | 'will-redirect' | 'will-attach-webview',
      listener: (...args: any[]) => void,
    ) => {
      if (event === 'will-navigate') {
        wc.on('will-navigate', (e, targetUrl) => listener(e, targetUrl));
      } else if (event === 'will-redirect') {
        wc.on('will-redirect', (e, targetUrl, isInPlace, isMainFrame) => {
          const ev = e as Electron.Event & { url?: string; isMainFrame?: boolean };
          listener(e, targetUrl ?? ev.url ?? '', isInPlace, isMainFrame ?? ev.isMainFrame);
        });
      } else {
        wc.on('will-attach-webview', (e) => listener(e));
      }
    }) as RenderWebContents['on'],
  };

  return {
    webContents: webContentsAdapter,
    destroy: () => win.destroy(),
    show: () => win.show(),
    hide: () => win.hide(),
    focus: () => win.focus(),
    setTitle: (title: string) => win.setTitle(title),
    isDestroyed: () => win.isDestroyed(),
    on: (event, listener) => {
      if (event === 'closed') win.on('closed', listener);
    },
  };
}

/**
 * Default factory: real Electron BrowserWindow wrapped via explicit typed adapter.
 * Ensures the shared research partition's `webRequest.onBeforeRequest` guard is
 * installed before the window ever issues a navigation request.
 */
const defaultWindowFactory: RenderWindowFactory = (options) => {
  try {
    getResearchSession();
  } catch {
    // Partial Electron stub in tests.
  }
  return adaptElectronRenderWindow(new BrowserWindow(options));
};

// ── Filesystem seam ──

export interface RenderCaptureFs {
  ensureDir(dir: string): void;
  writeFile(filePath: string, data: Buffer): void;
  listFiles(dir: string): string[];
  mtimeMs(filePath: string): number;
  removeFile(filePath: string): void;
}

const defaultFs: RenderCaptureFs = {
  ensureDir: (dir) => mkdirSync(dir, { recursive: true }),
  writeFile: (file, data) => writeFileSync(file, data),
  listFiles: (dir) =>
    readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => e.name),
  mtimeMs: (file) => statSync(file).mtimeMs,
  removeFile: (file) => unlinkSync(file),
};

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Retention sweep: keep the newest {@link RENDER_MEDIA_FILE_CAP} files in the
 * research-media dir, evict the oldest by mtime. Shared with the vision
 * manual-export files that live in the same dir — the cap is directory-wide
 * by design. Best-effort: never throws.
 */
export function pruneMediaDir(dir: string, fs: RenderCaptureFs): void {
  try {
    const names = fs.listFiles(dir);
    if (names.length <= RENDER_MEDIA_FILE_CAP) return;
    const full = names.map((name) => path.join(dir, name));
    full.sort((a, b) => fs.mtimeMs(a) - fs.mtimeMs(b));
    const excess = full.length - RENDER_MEDIA_FILE_CAP;
    for (let i = 0; i < excess; i += 1) {
      try {
        fs.removeFile(full[i]);
      } catch {
        // Race with another writer — skip; the next sweep catches it.
      }
    }
  } catch {
    // Retention is best-effort — never fails the capture.
  }
}

/**
 * Prune with the REAL fs (CR P12): shared by the vision manual-export files
 * that live in the same `research-media` dir — the retention cap is
 * directory-wide by design, so EVERY writer to that dir sweeps it.
 */
export function pruneMediaDirBestEffort(dir: string): void {
  try {
    assertNotShowcaseSandboxWrite(dir);
    assertWritableSafePath(dir);
  } catch {
    return;
  }
  pruneMediaDir(dir, defaultFs);
}

// ── Capture kernel ──

export type RenderCaptureOutcome =
  | { ok: true; text: string; images: string[]; notes: string[] }
  | {
      ok: false;
      error: string;
      blocked?: boolean;
      blockReason?: SsrfBlockReason;
      captchaRequired?: boolean;
      captchaKind?: CaptchaDetectionResult['kind'];
    };

export interface CaptureRenderedPageOptions {
  projectDir: string;
  /** Inject the collapsible-expansion script before extract/capture. */
  expandCollapsibles?: boolean;
  /** Include the text channel (default true). */
  includeText?: boolean;
  /** Capture segmented PNG screenshots into research-media (default true). */
  captureImages?: boolean;
  /** Allow writing screenshots into `<project>/.closure/research-media/` (false in readonly/discussion/showcase). */
  allowDiskWrite?: boolean;
  /**
   * When true (readonly/discussion evidence capture), write screenshots to the
   * OS temp cache dir (`os.tmpdir()/closure-render-readonly-cache`) instead of
   * modifying `<project>/.closure/research-media/`. Ignored in `00000` sandbox.
   */
  readonlyTempCache?: boolean;
  /** External abort (tool run aborts). */
  signal?: AbortSignal;
  /** SSRF allowlist — exact hostnames exempt from the private-address check. */
  allowlist?: readonly string[];
  /**
   * Allow showing the Electron window for manual human CAPTCHA completion when
   * running in interactive desktop mode (never shows in background/test mode).
   * Default true.
   */
  allowInteractiveCaptcha?: boolean;
}

export interface RenderCaptureDeps {
  createWindow?: RenderWindowFactory;
  sleep?: (ms: number) => Promise<void>;
  fs?: RenderCaptureFs;
  now?: () => number;
  guard?: (url: string, allowlist: readonly string[]) => Promise<void>;
  /** Override headless/background check in tests. */
  isHeadless?: () => boolean;
  /** Override CAPTCHA wait timeout in tests (default 120s). */
  captchaTimeoutMs?: number;
}

export async function captureRenderedPage(
  url: string,
  options: CaptureRenderedPageOptions,
  deps: RenderCaptureDeps = {},
): Promise<RenderCaptureOutcome> {
  const createWindow = deps.createWindow ?? defaultWindowFactory;
  const sleep = deps.sleep ?? defaultSleep;
  const fs = deps.fs ?? defaultFs;
  const now = deps.now ?? Date.now;
  const guard = deps.guard ?? assertPublicHttpUrl;
  const allowlist = options.allowlist ?? [];

  if (options.signal?.aborted) {
    return { ok: false, error: `渲染捕获已被取消：${url}` };
  }
  try {
    await guard(url, allowlist);
  } catch (err) {
    return buildFailureOutcome(err, url);
  }

  let win: RenderWindow | null = null;
  let onWillDownload:
    | ((event: { preventDefault(): void }, item?: RenderDownloadItem) => void)
    | null = null;
  let destroyed = false;
  const destroyWindow = (): void => {
    if (destroyed) return;
    destroyed = true;
    try {
      if (onWillDownload) {
        win?.webContents.session.removeListener?.('will-download', onWillDownload);
        onWillDownload = null;
      }
    } catch {
      // Best-effort listener cleanup on shared research session.
    }
    try {
      win?.destroy();
    } catch {
      // Already gone — idempotent teardown.
    }
  };
  const onAbort = (): void => {
    try {
      win?.webContents.stop();
    } catch {
      // Already gone.
    }
    destroyWindow();
  };
  if (options.signal) options.signal.addEventListener('abort', onAbort, { once: true });

  try {
    win = createWindow({
      show: false,
      width: RENDER_VIEWPORT_WIDTH,
      height: RENDER_VIEWPORT_HEIGHT,
      // Locked-down sandbox: research pages run ARBITRARY third-party JS inside
      // these walls — every capability beyond rendering is denied (R12). The
      // shared research partition puts the subresource traffic behind the
      // session's private-net filter + proxy tier (CR P2).
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true,
        javascript: true,
        partition: RESEARCH_PARTITION,
      },
    });
    const wc = win.webContents;

    // Navigation, redirect & webview lock:
    // - `will-navigate` cancels any unsolicited navigation away from the currently vetted URL.
    // - `will-redirect` intercepts EVERY HTTP 3xx redirect BEFORE Chromium sends the next
    //   request: private/loopback/metadata/local-domain/illegal-scheme targets are rejected
    //   synchronously, and mainFrame redirects are cancelled and re-issued ONLY after full
    //   async DNS + SSRF `guard(target, allowlist)` passes (blocks DNS-rebind & double-hop SSRF).
    let currentAllowedUrl = url;
    let loadStageActive = true;
    let captchaInteractionActive = false;
    let userClosedWindow = false;
    let pendingRedirectUrl: string | null = null;
    let blockedRedirectError: SsrfBlockedError | null = null;

    win.on?.('closed', () => {
      userClosedWindow = true;
      destroyed = true;
    });

    wc.on('will-navigate', (event, target) => {
      if (captchaInteractionActive) {
        // While the user is manually completing a CAPTCHA challenge, allow
        // normal HTTP(S) challenge/post-challenge navigation while blocking non-HTTP schemes.
        if (target && !/^https?:\/\//i.test(target)) event.preventDefault();
        return;
      }
      if (target !== undefined && target !== currentAllowedUrl) event.preventDefault();
    });
    wc.on('will-redirect', (event, target, _isInPlace, isMainFrame) => {
      const mainFrame = isMainFrame !== false;
      const syncDecision = evaluateResearchUrlSync(target ?? '', {
        isMainFrame: mainFrame,
        allowlist,
        useSessionAllowlist: false,
      });
      if (!syncDecision.allowed) {
        event.preventDefault();
        if (mainFrame && !blockedRedirectError) {
          blockedRedirectError = new SsrfBlockedError(
            target ?? '',
            syncDecision.reason,
            `重定向目标被安全策略拦截：${syncDecision.message}`,
          );
          try {
            wc.stop();
          } catch {
            /* best-effort stop */
          }
        }
        return;
      }
      if (!mainFrame) return;
      // Always cancel automatic mainFrame redirect so async DNS guard vets every hop
      // BEFORE any HTTP packet can reach the redirect target (blocks double-hop SSRF).
      event.preventDefault();
      if (loadStageActive && !blockedRedirectError && pendingRedirectUrl === null) {
        pendingRedirectUrl = target;
      }
    });
    wc.on('will-attach-webview', (event) => event.preventDefault());
    wc.setWindowOpenHandler(() => ({ action: 'deny' }));

    // Session-level download & permission locks (M-P1-04):
    // `will-download` is a Session event (never fires on WebContents), and
    // `setPermissionRequestHandler` receives `(webContents, permission, callback)`.
    onWillDownload = (event, item) => {
      event.preventDefault();
      try {
        item?.cancel();
      } catch {
        // Best-effort cancel
      }
    };
    wc.session.on?.('will-download', onWillDownload);
    wc.session.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
    wc.session.setPermissionCheckHandler?.(() => false);

    // Silent render budget (20s); cancelled automatically if a CAPTCHA window is
    // handed off to the user (which carries its own 120s human-interaction timeout).
    let silentDeadlineCancelled = false;
    let resolveSilentCancel: (() => void) | null = null;
    const clearSilentDeadline = (): void => {
      silentDeadlineCancelled = true;
      resolveSilentCancel?.();
      resolveSilentCancel = null;
    };

    // The whole capture (load → stability → text → screenshots) races the TRUE
    // total budget (CR P7) — one 20s clock for the entire flow, not per-stage
    // budgets that can sum past it.
    const flow = async (): Promise<RenderCaptureOutcome> => {
      // Load stage carries its own tighter budget: a hung page fails FAST
      // instead of eating the whole 20s before anyone notices. Any mainFrame
      // HTTP 3xx redirect is intercepted in `will-redirect`, vetted by `guard`
      // (including DNS resolution), and only then loaded as the next hop.
      let currentUrl = url;
      let redirectHops = 0;
      for (;;) {
        if (options.signal?.aborted) {
          return { ok: false, error: `渲染捕获已被取消：${url}` };
        }
        pendingRedirectUrl = null;
        let loadErr: unknown;
        try {
          await Promise.race([
            wc.loadURL(currentUrl),
            sleep(RENDER_LOAD_TIMEOUT_MS).then(() => {
              throw new Error(`页面加载超时（${RENDER_LOAD_TIMEOUT_MS}ms）：${currentUrl}`);
            }),
          ]);
        } catch (err) {
          loadErr = err;
        }
        if (blockedRedirectError) {
          loadStageActive = false;
          return buildFailureOutcome(blockedRedirectError, blockedRedirectError.url || currentUrl);
        }
        if (pendingRedirectUrl !== null) {
          const nextUrl = pendingRedirectUrl;
          pendingRedirectUrl = null;
          if (options.signal?.aborted) {
            loadStageActive = false;
            return { ok: false, error: `渲染捕获已被取消：${url}` };
          }
          redirectHops += 1;
          if (redirectHops > RENDER_MAX_REDIRECTS) {
            loadStageActive = false;
            return buildFailureOutcome(
              new SsrfBlockedError(
                nextUrl,
                'invalid-url',
                `页面重定向次数超过上限（${RENDER_MAX_REDIRECTS} 次），已拦截：${nextUrl}`,
              ),
              nextUrl,
            );
          }
          try {
            await guard(nextUrl, allowlist);
          } catch (err) {
            loadStageActive = false;
            return buildFailureOutcome(err, nextUrl);
          }
          currentUrl = nextUrl;
          currentAllowedUrl = nextUrl;
          continue;
        }
        if (loadErr !== undefined) {
          loadStageActive = false;
          throw loadErr;
        }
        break;
      }
      loadStageActive = false;

      // Belt-and-suspenders post-load final URL check (covers stubbed windows
      // that report a redirected finalUrl without emitting will-redirect).
      const finalUrl = wc.getURL();
      if (finalUrl && finalUrl !== currentUrl) {
        try {
          await guard(finalUrl, allowlist);
        } catch (err) {
          return buildFailureOutcome(err, finalUrl);
        }
      }

      // DOM + network-idle stability: sample mutation/pending counter every 500ms;
      // negative count means active fetch/XHR in flight; two consecutive equal
      // non-negative counts = stable.
      await wc.executeJavaScript(RENDER_OBSERVER_SCRIPT);
      const maxSamples = Math.max(
        1,
        Math.floor(RENDER_CAPTURE_TOTAL_BUDGET_MS / RENDER_STABLE_INTERVAL_MS),
      );
      let lastCount = -1;
      for (let sample = 0; sample < maxSamples; sample += 1) {
        await sleep(RENDER_STABLE_INTERVAL_MS);
        const count = Number(await wc.executeJavaScript(RENDER_READ_MUTATIONS_SCRIPT)) || 0;
        if (count >= 0 && count === lastCount) break;
        lastCount = count >= 0 ? count : -1;
      }

      const notes: string[] = [];
      if (options.expandCollapsibles === true) {
        await wc.executeJavaScript(RENDER_EXPAND_SCRIPT);
        notes.push('已注入 CSS 强制展开折叠块后提取/截图。');
      }

      let rawText =
        options.includeText === false ? '' : await wc.executeJavaScript(RENDER_TEXT_CONTENT_SCRIPT);

      // Human-in-the-loop CAPTCHA detection (NEVER auto-click or bypass!)
      if (rawText && typeof rawText === 'object') {
        const snap = rawText as { html?: unknown; text?: unknown; title?: unknown };
        const captcha = detectCaptchaChallenge({
          html: typeof snap.html === 'string' ? snap.html : '',
          text: typeof snap.text === 'string' ? snap.text : '',
          title: typeof snap.title === 'string' ? snap.title : '',
          url: wc.getURL() || finalUrl || currentUrl,
        });
        if (captcha.detected) {
          const isHeadless = (deps.isHeadless ?? isHeadlessOrBackgroundRenderMode)();
          const canShowInteractive =
            !isHeadless &&
            options.allowInteractiveCaptcha !== false &&
            typeof win?.show === 'function';
          if (!canShowInteractive) {
            return {
              ok: false,
              error: `该网站触发了人机验证（${captcha.reason ?? 'CAPTCHA'}），当前处于后台/无头模式无法弹出验证窗口；请在交互桌面模式下重试或手动在浏览器中打开：${url}`,
              captchaRequired: true,
              captchaKind: captcha.kind,
            };
          }
          // Hand off directly to the human user: show & focus the RESEARCH_PARTITION window.
          // Once solved, cf_clearance/session cookies stay in RESEARCH_PARTITION automatically.
          captchaInteractionActive = true;
          clearSilentDeadline();
          try {
            win!.setTitle?.('Closure — 请完成网站人机验证，完成后自动继续');
            win!.show?.();
            win!.focus?.();
          } catch {
            // Best-effort show/focus
          }
          const captchaDeadline = now() + (deps.captchaTimeoutMs ?? RENDER_CAPTCHA_WAIT_TIMEOUT_MS);
          let solved = false;
          while (now() < captchaDeadline) {
            if (options.signal?.aborted) {
              return { ok: false, error: `渲染捕获已被取消：${url}` };
            }
            if (userClosedWindow || win?.isDestroyed?.()) {
              return {
                ok: false,
                error: `用户已关闭人机验证窗口，抓取已取消：${url}`,
                captchaRequired: true,
                captchaKind: captcha.kind,
              };
            }
            await sleep(RENDER_CAPTCHA_POLL_INTERVAL_MS);
            if (userClosedWindow || win?.isDestroyed?.()) {
              return {
                ok: false,
                error: `用户已关闭人机验证窗口，抓取已取消：${url}`,
                captchaRequired: true,
                captchaKind: captcha.kind,
              };
            }
            try {
              const latest = await wc.executeJavaScript(RENDER_TEXT_CONTENT_SCRIPT);
              if (latest && typeof latest === 'object') {
                const latestSnap = latest as { html?: unknown; text?: unknown; title?: unknown };
                const recheck = detectCaptchaChallenge({
                  html: typeof latestSnap.html === 'string' ? latestSnap.html : '',
                  text: typeof latestSnap.text === 'string' ? latestSnap.text : '',
                  title: typeof latestSnap.title === 'string' ? latestSnap.title : '',
                  url: wc.getURL() || finalUrl || currentUrl,
                });
                const latestChars = (
                  typeof latestSnap.text === 'string' ? latestSnap.text : ''
                ).replace(/\s+/g, '').length;
                if (!recheck.detected && latestChars >= 40) {
                  rawText = latest;
                  solved = true;
                  break;
                }
              }
            } catch {
              // Page may be mid-navigation right after human verification; keep polling
            }
          }
          captchaInteractionActive = false;
          try {
            win?.hide?.();
          } catch {
            /* ignore */
          }
          if (!solved) {
            return {
              ok: false,
              error: `等待人机验证超时（${Math.round((deps.captchaTimeoutMs ?? RENDER_CAPTCHA_WAIT_TIMEOUT_MS) / 1000)} 秒），已中止抓取：${url}`,
              captchaRequired: true,
              captchaKind: captcha.kind,
            };
          }
          notes.push('已完成人工人机验证，验证 Cookie 已保留在研究会话中供后续请求复用。');
        }
      }

      const resolvedFinalUrl = wc.getURL() || finalUrl || currentUrl;
      const text =
        options.includeText === false
          ? ''
          : await extractCleanRenderedTextWithL2(rawText, resolvedFinalUrl, options.signal);

      const images: string[] = [];
      if (options.captureImages !== false) {
        const isShowcase = isShowcaseSandboxTarget({ projectDir: options.projectDir });
        const useReadonlyTempCache = options.readonlyTempCache === true && !isShowcase;
        if (isShowcase || (options.allowDiskWrite === false && !useReadonlyTempCache)) {
          notes.push(
            '当前会话处于只读/讨论模式或示范书沙盒，已禁用截图写盘（未写入 .closure/research-media/，仅返回内存文本）。',
          );
        } else {
          const mediaDir = useReadonlyTempCache
            ? resolveReadonlyRenderCacheDir()
            : path.join(options.projectDir, WORKSPACE_DIRECTORY_NAME, 'research-media');
          try {
            if (useReadonlyTempCache) {
              notes.push(`只读取证截图已写入临时缓存目录（${mediaDir}），未修改项目目录。`);
            } else {
              assertNotShowcaseSandboxWrite(options.projectDir);
              assertWritableSafePath(options.projectDir);
            }
            fs.ensureDir(mediaDir);
            const scrollHeight =
              Number(await wc.executeJavaScript(RENDER_SCROLL_HEIGHT_SCRIPT)) || 0;
            const neededSegments = Math.ceil(scrollHeight / RENDER_SEGMENT_HEIGHT);
            const segments =
              scrollHeight > RENDER_SEGMENT_THRESHOLD
                ? Math.min(RENDER_MAX_SEGMENTS, neededSegments)
                : 1;
            const ts = now();
            for (let i = 0; i < segments; i += 1) {
              if (segments > 1) {
                await wc.executeJavaScript(renderScrollScript(i * RENDER_SEGMENT_HEIGHT));
                await sleep(RENDER_SCROLL_SETTLE_MS);
              }
              const png = (await wc.capturePage()).toPNG();
              if (png.length === 0) {
                notes.push(`第 ${i + 1} 段截图为空，已跳过（隐藏窗口可能尚未完成绘制）。`);
                continue;
              }
              // CR P12: a random suffix keeps PARALLEL captures in the same
              // millisecond from overwriting each other (and the image from ever
              // pairing with the wrong prompt downstream).
              const file = path.join(mediaDir, `render-${ts}-${randomUUID().slice(0, 8)}-${i}.png`);
              fs.writeFile(file, png);
              images.push(file);
            }
            if (scrollHeight > RENDER_SEGMENT_THRESHOLD && neededSegments > RENDER_MAX_SEGMENTS) {
              notes.push(
                `页面超长（约 ${scrollHeight}px，需 ${neededSegments} 段），仅截取前 ${RENDER_MAX_SEGMENTS} 段。`,
              );
              // CR P19: lazy-loading pages keep growing DURING the scroll —
              // re-measure once the segments are done; growth beyond a viewport
              // while already capped means the bottom was silently missed.
              const finalScrollHeight =
                Number(await wc.executeJavaScript(RENDER_SCROLL_HEIGHT_SCRIPT)) || 0;
              if (finalScrollHeight > scrollHeight + RENDER_VIEWPORT_HEIGHT) {
                notes.push(
                  `页面在滚动截图过程中继续增长（约 ${finalScrollHeight}px），底部内容未完整捕获。`,
                );
              }
            }
            pruneMediaDir(mediaDir, fs);
          } catch (err) {
            // Screenshots are the SECOND channel — a capture failure never fails the
            // run when the text channel already carries the content.
            notes.push(
              `截图失败（${err instanceof Error ? err.message : String(err)}），本次仅返回文本。`,
            );
          }
        }
      }

      return { ok: true, text, images, notes };
    };

    const silentDeadline = new Promise<never>((_resolve, reject) => {
      const cancelPromise = new Promise<void>((res) => {
        resolveSilentCancel = res;
      });
      void Promise.race([
        sleep(RENDER_CAPTURE_TOTAL_BUDGET_MS).then(() => {
          if (!silentDeadlineCancelled) {
            reject(
              new Error(
                `页面渲染超时（总预算 ${RENDER_CAPTURE_TOTAL_BUDGET_MS}ms，含加载/稳定等待/截图）：${url}`,
              ),
            );
          }
        }),
        cancelPromise,
      ]);
    });

    return await Promise.race([flow(), silentDeadline]);
  } catch (err) {
    return buildFailureOutcome(err, url, options.signal?.aborted === true);
  } finally {
    if (options.signal) options.signal.removeEventListener('abort', onAbort);
    destroyWindow();
  }
}

function buildFailureOutcome(
  err: unknown,
  url: string,
  aborted = false,
): Extract<RenderCaptureOutcome, { ok: false }> {
  const error = captureFailureMessage(err, url, aborted);
  return err instanceof SsrfBlockedError
    ? { ok: false, error, blocked: true, blockReason: err.blockReason }
    : { ok: false, error };
}

function captureFailureMessage(err: unknown, url: string, aborted = false): string {
  if (err instanceof SsrfBlockedError) return err.message;
  const message = err instanceof Error ? err.message : String(err);
  // CR P21: aborting during the DOM-stability window surfaces as Electron's
  // "Object has been destroyed" once onAbort tears the window down — with the
  // abort flag set that IS a cancellation, never a render failure.
  if (aborted && /destroyed/i.test(message)) return `渲染捕获已被取消：${url}`;
  const cancelled = /abort|cancel|取消/i.test(message);
  if (cancelled) return `渲染捕获已被取消：${url}`;
  return `渲染捕获失败（${url}）：${message}`;
}
