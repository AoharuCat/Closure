import { createHash } from 'node:crypto';
import type { TavernSandboxPanelBounds, TavernScriptButtonItem } from '@closure/shared-contracts';
import type { TavernDomainAllowlistGuard } from './domainAllowlistGuard';
import {
  buildTavernSandboxCsp,
  TAVERN_SANDBOX_ENTRY_URL,
  TAVERN_SANDBOX_PROTOCOL,
} from './tavernHelperShim';
import type { TavernVirtualRequest, TavernVirtualResponse } from './blindFetchBridge';

/**
 * Dependency-injected Electron `WebContentsView` / `Session` abstraction, hardened
 * `webPreferences` builder, partition naming, zoom-factor scaling, and pre-load security locks.
 */

export const SAFE_SCRIPT_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export const SHARED_LANE_FALLBACK_SCRIPT_ID = 'shared-lane';

export interface TavernHardenedWebPreferences {
  readonly partition: string;
  readonly contextIsolation: true;
  readonly nodeIntegration: false;
  readonly nodeIntegrationInWorker: false;
  readonly nodeIntegrationInSubFrames: false;
  readonly sandbox: true;
  readonly webSecurity: true;
  readonly allowRunningInsecureContent: false;
  readonly webviewTag: false;
  readonly navigateOnDragDrop: false;
  readonly preload?: string;
}

export interface TavernSandboxSessionLike {
  readonly partition?: string;
  readonly protocol?: {
    handle?(scheme: string, handler: (request: Request) => Response | Promise<Response>): void;
    unhandle?(scheme: string): void;
  };
  readonly webRequest?: {
    onBeforeRequest(
      listener:
        | ((details: { url: string }, cb: (resp: { cancel: boolean }) => void) => void)
        | null,
    ): void;
    onHeadersReceived(
      listener:
        | ((
            details: { url: string; responseHeaders?: Record<string, string[]> },
            cb: (resp: { responseHeaders?: Record<string, string[]> }) => void,
          ) => void)
        | null,
    ): void;
  };
  setPermissionRequestHandler?(
    handler: ((wc: unknown, permission: string, cb: (allowed: boolean) => void) => void) | null,
  ): void;
  setPermissionCheckHandler?(handler: (() => boolean) | null): void;
  on?(event: string, listener: (...args: unknown[]) => void): void;
  removeListener?(event: string, listener: (...args: unknown[]) => void): void;
}

export interface TavernSandboxWebContentsLike {
  readonly session: TavernSandboxSessionLike;
  isDestroyed(): boolean;
  loadURL(url: string): Promise<void>;
  executeJavaScript?(code: string): Promise<unknown>;
  setWindowOpenHandler(handler: () => { action: 'deny' }): void;
  setWebRTCIPHandlingPolicy?(policy: string): void;
  on(event: string, listener: (...args: unknown[]) => void): void;
  sendMessageToSandbox?(msg: Record<string, unknown>): void;
  onSandboxMessage?(listener: (msg: Record<string, unknown>) => void): () => void;
  destroy(): void;
}

export interface TavernSandboxViewLike {
  /** Underlying native Electron `WebContentsView` instance (for `contentView.addChildView` / `removeChildView`). */
  readonly nativeView?: unknown;
  readonly webContents: TavernSandboxWebContentsLike;
  readonly webPreferences: TavernHardenedWebPreferences;
  setBounds(bounds: TavernSandboxPanelBounds): void;
  destroy(): void;
}

export interface TavernSandboxHostWindowLike {
  attachView(view: TavernSandboxViewLike, bounds: TavernSandboxPanelBounds): void;
  detachView(view: TavernSandboxViewLike): void;
}

export interface TavernSandboxScriptSpec {
  readonly scriptId: string;
  readonly name: string;
  readonly code: string;
  readonly enabled: boolean;
  readonly buttons?: readonly { readonly name: string; readonly visible?: boolean }[];
}

export interface TavernSandboxLaneSnapshot {
  readonly projectId: string;
  readonly laneId: string;
  readonly partition: string;
  readonly isIsolatedLane: boolean;
  readonly scriptIds: readonly string[];
  readonly health: 'healthy' | 'tripped' | 'destroyed';
  readonly failureCount: number;
  readonly lastFaultReason?: string;
}

export interface TavernPanelStatus {
  readonly open: boolean;
  readonly projectId: string;
  readonly scriptId: string | null;
  readonly laneId: string | null;
  readonly isolatedLane: boolean;
  readonly bounds: TavernSandboxPanelBounds | null;
}

export interface TavernSandboxElectronFactory {
  createView(options: {
    projectId: string;
    laneId: string;
    partition: string;
    webPreferences: TavernHardenedWebPreferences;
    bootstrapJs: string;
    html: string;
    hostChannelNonce: string;
    /** Invoked synchronously BEFORE `loadURL` / script execution so CSP, `webRequest`, WebRTC & nav locks are armed first. */
    beforeLoad?: (view: TavernSandboxViewLike) => void;
  }): Promise<TavernSandboxViewLike>;
}

export interface ActiveDispatchSlot {
  readonly dispatchId: string;
  readonly resolveHead: (resp: TavernVirtualResponse) => void;
  readonly rejectHead: (err: Error) => void;
  streamController: ReadableStreamDefaultController<Uint8Array> | null;
  headResolved: boolean;
  closed: boolean;
  /** Hard single-use consumption lock preventing plugins from looping upstream blind-injection fetches. */
  upstreamConsumed: boolean;
  upstreamCallId?: string;
  cleanupAbort?: () => void;
  readonly nextHop: (
    req: TavernVirtualRequest,
    signal?: AbortSignal,
  ) => Promise<TavernVirtualResponse>;
  readonly signal?: AbortSignal;
}

export interface ActiveLaneRecord {
  readonly projectId: string;
  readonly laneId: string;
  readonly partition: string;
  readonly isIsolatedLane: boolean;
  readonly isolatedScriptId?: string;
  readonly view: TavernSandboxViewLike;
  readonly scriptNames: Map<string, string>;
  readonly loadedScriptHashes: Map<string, string>;
  readonly faultedScriptHashes: Map<string, string>;
  readonly buttonsByScript: Map<string, TavernScriptButtonItem[]>;
  variables: Record<string, unknown>;
  readonly pendingRpcs: Map<
    string,
    {
      resolve: (v: Record<string, unknown>) => void;
      reject: (e: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >;
  readonly activeDispatches: Map<string, ActiveDispatchSlot>;
  readonly activeUpstreamCancels: Map<string, AbortController>;
  unsubscribeMessage?: () => void;
  willDownloadHandler?: (...args: unknown[]) => void;
  health: 'healthy' | 'tripped' | 'destroyed';
  failureCount: number;
  lastFaultReason?: string;
}

/**
 * Host-authoritative `scriptId` resolution per lane (prevents cross-plugin allowlist/storage spoofing):
 * - Isolated lanes are hard-locked to their sole `isolatedScriptId`.
 * - Shared lanes accept only currently loaded safe `scriptId`s, falling back to `'shared-lane'`.
 */
export function resolveAuthoritativeScriptId(
  lane: Pick<ActiveLaneRecord, 'isIsolatedLane' | 'isolatedScriptId' | 'loadedScriptHashes'>,
  claimedScriptId: unknown,
): string {
  if (
    lane.isIsolatedLane &&
    lane.isolatedScriptId &&
    SAFE_SCRIPT_SEGMENT_RE.test(lane.isolatedScriptId)
  ) {
    return lane.isolatedScriptId;
  }
  if (
    typeof claimedScriptId === 'string' &&
    SAFE_SCRIPT_SEGMENT_RE.test(claimedScriptId) &&
    lane.loadedScriptHashes.has(claimedScriptId)
  ) {
    return claimedScriptId;
  }
  return SHARED_LANE_FALLBACK_SCRIPT_ID;
}

function sanitizePartitionSegment(raw: string): string {
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9_-]/g, '_');
  if (cleaned.length >= 1 && cleaned.length <= 48 && cleaned === raw.trim()) {
    return cleaned;
  }
  const digest = createHash('sha256').update(raw).digest('hex').slice(0, 16);
  return `${cleaned.slice(0, 20) || 'id'}_${digest}`;
}

export function buildSandboxPartitionName(
  projectId: string,
  scriptId?: string,
  ephemeral = false,
): string {
  const prefix = ephemeral ? '' : 'persist:';
  const safeProj = sanitizePartitionSegment(projectId);
  if (!scriptId) return `${prefix}tavern-proj-${safeProj}`;
  return `${prefix}tavern-proj-${safeProj}-lane-${sanitizePartitionSegment(scriptId)}`;
}

export function buildHardenedSandboxWebPreferences(
  partition: string,
  bridgePreloadPath?: string,
): TavernHardenedWebPreferences {
  return Object.freeze({
    partition,
    contextIsolation: true,
    nodeIntegration: false,
    nodeIntegrationInWorker: false,
    nodeIntegrationInSubFrames: false,
    sandbox: true,
    webSecurity: true,
    allowRunningInsecureContent: false,
    webviewTag: false,
    navigateOnDragDrop: false,
    ...(bridgePreloadPath ? { preload: bridgePreloadPath } : {}),
  });
}

/**
 * Scales renderer CSS-pixel bounds by `event.sender.getZoomFactor()` before calling
 * `WebContentsView.setBounds` so the plugin panel aligns cleanly under non-100% `interfaceScale`.
 */
export function scalePanelBoundsForZoom(
  bounds: TavernSandboxPanelBounds,
  zoomFactor?: number,
): TavernSandboxPanelBounds {
  const zoom =
    typeof zoomFactor === 'number' && Number.isFinite(zoomFactor) && zoomFactor > 0
      ? zoomFactor
      : 1;
  return {
    x: Math.round(bounds.x * zoom),
    y: Math.round(bounds.y * zoom),
    width: Math.max(1, Math.round(bounds.width * zoom)),
    height: Math.max(1, Math.round(bounds.height * zoom)),
  };
}

/**
 * Installs ALL Chromium/Electron security barriers on a sandbox view BEFORE any document loads:
 * - `webRequest.onBeforeRequest` & `onHeadersReceived` (CSP)
 * - Default-deny permissions & downloads
 * - Navigation/window/webview lockdown
 * - WebRTC non-proxied UDP restriction (`disable_non_proxied_udp`)
 * - Per-lane `render-process-gone` crash handler.
 */
export function installViewSecurityLocks(
  view: TavernSandboxViewLike,
  allowlistGuard: TavernDomainAllowlistGuard,
  onCrash: (reason: string) => void,
): { willDownloadHandler: (...args: unknown[]) => void } {
  const wc = view.webContents;
  const sess = wc.session;
  const csp = buildTavernSandboxCsp();

  wc.setWindowOpenHandler(() => ({ action: 'deny' }));
  wc.setWebRTCIPHandlingPolicy?.('disable_non_proxied_udp');
  wc.on('will-attach-webview', (ev) => {
    (ev as { preventDefault?: () => void })?.preventDefault?.();
  });
  wc.on('will-navigate', (ev, url) => {
    if (url !== TAVERN_SANDBOX_ENTRY_URL && url !== 'about:blank') {
      (ev as { preventDefault?: () => void })?.preventDefault?.();
    }
  });
  wc.on('will-frame-navigate', (details) => {
    const d = details as { url?: string; isMainFrame?: boolean; preventDefault?: () => void };
    if (d?.isMainFrame && (d.url === TAVERN_SANDBOX_ENTRY_URL || d.url === 'about:blank')) return;
    d?.preventDefault?.();
  });
  wc.on('render-process-gone', (_ev, details) => {
    const reason =
      typeof details === 'object' && details && 'reason' in details
        ? String((details as { reason?: unknown }).reason ?? 'crashed')
        : 'crashed';
    onCrash(`render-process-gone:${reason}`);
  });

  sess.setPermissionRequestHandler?.((_wc, _perm, cb) => cb(false));
  sess.setPermissionCheckHandler?.(() => false);
  const willDownloadHandler = (ev: unknown, item: unknown): void => {
    (ev as { preventDefault?: () => void })?.preventDefault?.();
    (item as { cancel?: () => void })?.cancel?.();
  };
  sess.on?.('will-download', willDownloadHandler);

  sess.webRequest?.onBeforeRequest((details, cb) => {
    cb({ cancel: allowlistGuard.evaluateWebRequest(details.url).cancel });
  });
  sess.webRequest?.onHeadersReceived((details, cb) => {
    cb({ responseHeaders: { ...details.responseHeaders, 'Content-Security-Policy': [csp] } });
  });

  return { willDownloadHandler };
}

function extractConsoleMessageText(args: unknown[]): string {
  // Electron 45+ single event object `{ message: string }` OR legacy `(event, level, message)` signature.
  const first = args[0];
  if (
    first &&
    typeof first === 'object' &&
    'message' in first &&
    typeof (first as { message?: unknown }).message === 'string'
  ) {
    return (first as { message: string }).message;
  }
  return typeof args[2] === 'string' ? args[2] : '';
}

/**
 * Default lazy Electron factory; dynamically loads `electron` only at runtime in main process.
 * Arms security locks via `beforeLoad` BEFORE loading `buildTavernSandboxHtml` over the isolated
 * `closure-tavern-sandbox://` session protocol (enforcing both HTTP CSP header & `<meta>` CSP).
 */
export function createElectronSandboxFactory(): TavernSandboxElectronFactory {
  return {
    async createView(options) {
      const electron = await import('electron');
      const { WebContentsView } = electron;
      const view = new WebContentsView({ webPreferences: options.webPreferences });
      const listeners = new Set<(msg: Record<string, unknown>) => void>();
      const noncePrefix = `__CLOSURE_TAVERN_MSG_${options.hostChannelNonce}__:`;

      const wrappedWc: TavernSandboxWebContentsLike = {
        session: view.webContents.session as unknown as TavernSandboxSessionLike,
        isDestroyed: () => view.webContents.isDestroyed(),
        loadURL: (url) => view.webContents.loadURL(url),
        executeJavaScript: (code) => view.webContents.executeJavaScript(code),
        setWindowOpenHandler: (fn) => view.webContents.setWindowOpenHandler(fn),
        setWebRTCIPHandlingPolicy: (policy) => {
          (
            view.webContents as unknown as { setWebRTCIPHandlingPolicy?: (p: string) => void }
          ).setWebRTCIPHandlingPolicy?.(policy);
        },
        on: (ev, fn) => {
          (view.webContents as unknown as { on(e: string, l: (...a: unknown[]) => void): void }).on(
            ev,
            fn,
          );
        },
        sendMessageToSandbox: (msg) => {
          if (!view.webContents.isDestroyed()) {
            void view.webContents
              .executeJavaScript(
                `globalThis.__closureHostReceive && globalThis.__closureHostReceive(${JSON.stringify(msg)});`,
              )
              .catch(() => undefined);
          }
        },
        onSandboxMessage: (listener) => {
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
          };
        },
        destroy: () => {
          if (!view.webContents.isDestroyed()) {
            (view.webContents as unknown as { close?: () => void }).close?.();
          }
        },
      };

      const wrappedView: TavernSandboxViewLike = {
        nativeView: view,
        webContents: wrappedWc,
        webPreferences: options.webPreferences,
        setBounds: (b) => view.setBounds(b),
        destroy: () => wrappedWc.destroy(),
      };

      // Arm ALL security locks (webRequest, CSP headers, permissions, nav, WebRTC) BEFORE loading any HTML/JS.
      options.beforeLoad?.(wrappedView);

      // Private 192-bit nonce-authenticated message channel (unforgeable by user scripts).
      (view.webContents as unknown as { on(e: string, l: (...a: unknown[]) => void): void }).on(
        'console-message',
        (...args: unknown[]) => {
          const message = extractConsoleMessageText(args);
          if (message.startsWith(noncePrefix)) {
            try {
              const parsed = JSON.parse(message.slice(noncePrefix.length)) as Record<
                string,
                unknown
              >;
              for (const l of listeners) l(parsed);
            } catch {
              /* ignore malformed frame */
            }
          }
        },
      );

      // Serve isolated shell HTML via per-session protocol with enforced HTTP CSP header,
      // then execute `bootstrapJs` out-of-band so `hostChannelNonce` never appears in DOM text.
      const sessProto = wrappedWc.session.protocol;
      if (sessProto && typeof sessProto.handle === 'function') {
        const csp = buildTavernSandboxCsp();
        try {
          sessProto.unhandle?.(TAVERN_SANDBOX_PROTOCOL);
        } catch {
          /* ignore if not yet registered */
        }
        sessProto.handle(TAVERN_SANDBOX_PROTOCOL, (req) => {
          if (req.url !== TAVERN_SANDBOX_ENTRY_URL) {
            return new Response('Forbidden', { status: 403 });
          }
          return new Response(options.html, {
            status: 200,
            headers: {
              'Content-Type': 'text/html; charset=utf-8',
              'Content-Security-Policy': csp,
            },
          });
        });
        await view.webContents.loadURL(TAVERN_SANDBOX_ENTRY_URL);
        await view.webContents.executeJavaScript(options.bootstrapJs);
      } else {
        await view.webContents.loadURL('about:blank');
        await view.webContents.executeJavaScript(options.bootstrapJs);
      }

      return wrappedView;
    },
  };
}
