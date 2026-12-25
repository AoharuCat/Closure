/**
 * Electron API adapters used by `registerElectronDomainPorts()` when wiring
 * Layer 3 / Layer 4 / Layer 5 cross-host port registries.
 *
 * Kept free of domain port registrations so `registerDomainPorts.ts` remains a
 * concise composition root with zero circular dependencies.
 */

import * as electron from 'electron';
import type { BrowserWindow } from 'electron';
import {
  buildTavernSandboxCsp,
  TAVERN_SANDBOX_ENTRY_URL,
  TAVERN_SANDBOX_PROTOCOL,
} from '@closure/creative-domains/runtime/tavernCompat/sandbox/tavernHelperShim';
import type { L4DecodedImageInfo } from '@closure/shell-core/core/l4MediaPorts';
import type {
  L5TavernHostWindowPort,
  L5TavernSandboxViewCreateOptions,
  L5TavernSandboxViewPort,
} from '@closure/shell-core/core/l5CreativePorts';
import type {
  RenderDownloadItem,
  RenderSession,
  RenderWebContents,
  RenderWindow,
} from '@closure/media-research/research/renderCapture';

const sessionIdentityLabels = new WeakMap<object, string>();
let nextSessionIdentitySeq = 0;

export function sessionIdentityLabel(sessionObj: object): string {
  let label = sessionIdentityLabels.get(sessionObj);
  if (label === undefined) {
    nextSessionIdentitySeq += 1;
    label = `session-${nextSessionIdentitySeq}`;
    sessionIdentityLabels.set(sessionObj, label);
  }
  return label;
}

export const safeOpt = <V>(fn: () => V | undefined): V | undefined => {
  try {
    return fn();
  } catch {
    return undefined;
  }
};

export function resolveActiveHostWindow(): BrowserWindow | undefined {
  const BW = safeOpt(() => electron.BrowserWindow);
  if (typeof BW?.getAllWindows !== 'function') return undefined;
  return BW.getFocusedWindow() ?? BW.getAllWindows().find((w) => !w.isDestroyed());
}

export function adaptElectronRenderWindow(win: BrowserWindow): RenderWindow {
  const wc = win.webContents;
  const ses = wc.session;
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
      listener: (...args: unknown[]) => void,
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

function extractConsoleMessageText(args: unknown[]): string {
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

export function inspectImageBuffer(buffer: Buffer): L4DecodedImageInfo {
  const nativeImage = safeOpt(() => electron.nativeImage);
  if (typeof nativeImage?.createFromBuffer !== 'function') {
    return { empty: true, width: 0, height: 0 };
  }
  const img = nativeImage.createFromBuffer(buffer);
  if (img.isEmpty()) return { empty: true, width: 0, height: 0 };
  const size = img.getSize();
  return { empty: false, width: size.width, height: size.height };
}

export function decodeImageBufferToBgra(
  buffer: Buffer,
): { width: number; height: number; bgra: Buffer } | null {
  const nativeImage = safeOpt(() => electron.nativeImage);
  if (typeof nativeImage?.createFromBuffer !== 'function') return null;
  const img = nativeImage.createFromBuffer(buffer);
  if (img.isEmpty()) return null;
  const size = img.getSize();
  if (size.width <= 0 || size.height <= 0) return null;
  return { width: size.width, height: size.height, bgra: img.toBitmap() };
}

export function resizeImageBufferToPng(
  buffer: Buffer,
  maxEdge: number,
  width: number,
  height: number,
): Buffer | null {
  const nativeImage = safeOpt(() => electron.nativeImage);
  if (typeof nativeImage?.createFromBuffer !== 'function') return null;
  const img = nativeImage.createFromBuffer(buffer);
  if (img.isEmpty()) return null;
  const resized =
    width >= height
      ? img.resize({ width: maxEdge, quality: 'good' })
      : img.resize({ height: maxEdge, quality: 'good' });
  return resized.toPNG();
}

export function encodeImageBufferToPng(buffer: Buffer): Buffer | null {
  const nativeImage = safeOpt(() => electron.nativeImage);
  if (typeof nativeImage?.createFromBuffer !== 'function') return null;
  const img = nativeImage.createFromBuffer(buffer);
  if (img.isEmpty()) return null;
  return img.toPNG();
}

export function copyPngToClipboard(pngBytes: Buffer): boolean {
  const clipboard = safeOpt(() => electron.clipboard) as
    | {
        write?: (items: ClipboardItem[]) => Promise<void>;
        writeImage?: (image: Electron.NativeImage) => void;
      }
    | undefined;
  if (typeof clipboard?.write === 'function' && typeof ClipboardItem === 'function') {
    const item = new ClipboardItem({ 'image/png': new Blob([new Uint8Array(pngBytes)]) });
    void Promise.resolve(clipboard.write([item])).catch(() => undefined);
    return true;
  }
  const nativeImage = safeOpt(() => electron.nativeImage);
  if (
    typeof clipboard?.writeImage !== 'function' ||
    typeof nativeImage?.createFromBuffer !== 'function'
  ) {
    return false;
  }
  const img = nativeImage.createFromBuffer(pngBytes);
  if (img.isEmpty()) return false;
  clipboard.writeImage(img);
  return true;
}

export function decodeImageSync(bytes: Uint8Array | Buffer): {
  mediaType: 'image/png' | 'image/jpeg';
  width: number;
  height: number;
} {
  const nativeImage = safeOpt(() => electron.nativeImage);
  if (typeof nativeImage?.createFromBuffer !== 'function') {
    throw new Error('l5-native-image-unavailable');
  }
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  const isPng =
    buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
  const img = nativeImage.createFromBuffer(buf);
  if (img.isEmpty()) throw new Error('l5-image-decode-empty');
  const size = img.getSize();
  return {
    mediaType: isPng ? 'image/png' : 'image/jpeg',
    width: size.width,
    height: size.height,
  };
}

export function resolveTavernHostWindowAdapter(): L5TavernHostWindowPort | null {
  const win = resolveActiveHostWindow();
  const cv =
    win && !win.isDestroyed()
      ? (
          win as unknown as {
            contentView?: {
              addChildView?: (v: unknown) => void;
              removeChildView?: (v: unknown) => void;
            };
          }
        ).contentView
      : undefined;
  if (!cv?.addChildView || !cv?.removeChildView) return null;
  const unwrap = (view: unknown): unknown =>
    view &&
    typeof view === 'object' &&
    'nativeView' in view &&
    (view as { nativeView?: unknown }).nativeView
      ? (view as { nativeView: unknown }).nativeView
      : view;
  return {
    attachView: (view) => cv.addChildView!(unwrap(view)),
    detachView: (view) => cv.removeChildView!(unwrap(view)),
  };
}

export async function createTavernSandboxViewAdapter(
  options: L5TavernSandboxViewCreateOptions,
): Promise<L5TavernSandboxViewPort> {
  const { WebContentsView } = electron;
  const view = new WebContentsView({ webPreferences: options.webPreferences });
  const listeners = new Set<(msg: Record<string, unknown>) => void>();
  const noncePrefix = `__CLOSURE_TAVERN_MSG_${options.hostChannelNonce}__:`;

  const wrappedWc: L5TavernSandboxViewPort['webContents'] = {
    session: view.webContents
      .session as unknown as L5TavernSandboxViewPort['webContents']['session'],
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

  const wrappedView: L5TavernSandboxViewPort = {
    nativeView: view,
    webContents: wrappedWc,
    webPreferences: options.webPreferences,
    setBounds: (b) => view.setBounds(b),
    destroy: () => wrappedWc.destroy(),
  };

  options.beforeLoad?.(wrappedView);

  (view.webContents as unknown as { on(e: string, l: (...a: unknown[]) => void): void }).on(
    'console-message',
    (...args: unknown[]) => {
      const message = extractConsoleMessageText(args);
      if (message.startsWith(noncePrefix)) {
        try {
          const parsed = JSON.parse(message.slice(noncePrefix.length)) as Record<string, unknown>;
          for (const l of listeners) l(parsed);
        } catch {
          /* ignore malformed frame */
        }
      }
    },
  );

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
}
