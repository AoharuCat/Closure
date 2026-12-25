/**
 * Layer-6 Desktop Electron wiring for the cross-host dependency-inversion
 * port registries defined in `@closure/shell-core`:
 * - `registerL3RuntimePorts` (`@closure/pi-runtime-host`)
 * - `registerL4MediaPorts` (`@closure/media-research`)
 * - `registerL5CreativePorts` (`@closure/creative-domains`)
 *
 * Called once early inside `registerElectronHostPorts()` (in `app.whenReady()`).
 * Keeps `main/index.ts` free of new eager imports under Rule 19.
 */

import { createHash } from 'node:crypto';
import * as electron from 'electron';
import type { BrowserWindow, OpenDialogOptions, SaveDialogOptions } from 'electron';
import {
  registerL3RuntimePorts,
  type L3TavernCompatPort,
} from '@closure/shell-core/core/l3RuntimePorts';
import {
  registerL4MediaPorts,
  type L4DecodedImageInfo,
} from '@closure/shell-core/core/l4MediaPorts';
import {
  registerL5CreativePorts,
  type L5TavernSandboxManagerPort,
  type L5TavernSandboxViewPort,
} from '@closure/shell-core/core/l5CreativePorts';
import {
  executeWithTavernCompatIfArmed,
  TavernRefusalInterceptedError,
} from '@closure/creative-domains/runtime/tavernCompat/carrier/index';
import { executeManagedCliTurnWithTavern } from '@closure/creative-domains/runtime/tavernCompat/carrier/cliTavernL1L2Bridge';
import {
  buildTavernSandboxCsp,
  TAVERN_SANDBOX_ENTRY_URL,
  TAVERN_SANDBOX_PROTOCOL,
} from '@closure/creative-domains/runtime/tavernCompat/sandbox/tavernHelperShim';
import type {
  RenderDownloadItem,
  RenderSession,
  RenderWebContents,
  RenderWindow,
} from '@closure/media-research/research/renderCapture';
import { cancelAndDrainProject } from '../db/derivedIndexBus';
import { publishedVectorIntegrationOwner } from '../db/vectorIntegration';
import { registerSelfWrite } from '../fs/projectWatcher';
import { assertImageTargetKnown, resolveImageParts } from '../ipc/agentImageParts';
import { computeClientUserAgent } from '../ipc/clientIdentity';
import {
  canManageAuthorDualTrackProject,
  resolveCanonMemoryPolicyForTarget,
  resolveSessionTrackScope,
} from '../ipc/dualTrackShellHelpers';
import { handleGenerateText, handleGenerateTextStream } from '../ipc/modelGatewayIpc';
import { getActiveTavernCompatRuntime } from '../ipc/tavernCompatIpc';
import { readPackageBOrdinalDomainRegistrations } from '../narrativeTime/packageBOrdinalDomains';
import { extractEmbeddedPdfImages } from '../platform/electronPdfRenderer';
import { tryAutoParseWebPdf } from '../research/mineruAutoRoute';
import { evaluateResearchUrlSync, getResearchSession } from '../research/researchSession';
import { captureNativeOperationForAuthor } from '../runtime/piDurable/dialogueHostRegistry';
import { recordArcHttpInputInTx } from '../runtime/piDurable/nativeArcCompletion';
import { recordAtlasSyncHttpInputInTx } from '../runtime/piDurable/nativeAtlasSyncReview';

const sessionIdentityLabels = new WeakMap<object, string>();
let nextSessionIdentitySeq = 0;

function sessionIdentityLabel(sessionObj: object): string {
  let label = sessionIdentityLabels.get(sessionObj);
  if (label === undefined) {
    nextSessionIdentitySeq += 1;
    label = `session-${nextSessionIdentitySeq}`;
    sessionIdentityLabels.set(sessionObj, label);
  }
  return label;
}

const safeOpt = <V>(fn: () => V | undefined): V | undefined => {
  try {
    return fn();
  } catch {
    return undefined;
  }
};

function adaptElectronRenderWindow(win: BrowserWindow): RenderWindow {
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

function inspectImageBuffer(buffer: Buffer): L4DecodedImageInfo {
  const nativeImage = safeOpt(() => electron.nativeImage);
  if (typeof nativeImage?.createFromBuffer !== 'function') {
    return { empty: true, width: 0, height: 0 };
  }
  const img = nativeImage.createFromBuffer(buffer);
  if (img.isEmpty()) return { empty: true, width: 0, height: 0 };
  const size = img.getSize();
  return { empty: false, width: size.width, height: size.height };
}

function resolveActiveHostWindow(): BrowserWindow | undefined {
  const BW = safeOpt(() => electron.BrowserWindow);
  if (typeof BW?.getAllWindows !== 'function') return undefined;
  return BW.getFocusedWindow() ?? BW.getAllWindows().find((w) => !w.isDestroyed());
}

/**
 * Registers all Layer 3 / Layer 4 / Layer 5 host ports backed by Electron desktop APIs
 * and Layer 6 singletons. Safe to call in partial-mock unit test environments.
 */
export function registerElectronDomainPorts(): void {
  registerL3RuntimePorts({
    computeClientUserAgent,
    imageParts: {
      assertImageTargetKnown: (model, directVisionModel) =>
        assertImageTargetKnown(model as never, directVisionModel),
      resolveImageParts: (messages, resolvedModel, deps) =>
        resolveImageParts(messages as never, resolvedModel as never, deps as never) as Promise<
          unknown[]
        >,
    },
    tavernCompat: {
      executeWithTavernCompatIfArmed:
        executeWithTavernCompatIfArmed as unknown as L3TavernCompatPort['executeWithTavernCompatIfArmed'],
      executeManagedCliTurnWithTavern:
        executeManagedCliTurnWithTavern as unknown as L3TavernCompatPort['executeManagedCliTurnWithTavern'],
      createRefusalInterceptedError: (message, decision, cause) =>
        new TavernRefusalInterceptedError(message, decision as never, cause),
    },
    readPackageBOrdinalDomainRegistrations: (projectPath, signal) =>
      readPackageBOrdinalDomainRegistrations(projectPath, signal) as never,
    piDurableHttpInputObservers: {
      recordArcHttpInputInTx: (tx, witness, protocol, body, prepared) =>
        recordArcHttpInputInTx(tx as never, witness, protocol, body, prepared as never),
      recordAtlasSyncHttpInputInTx: (tx, witness, protocol, body, prepared) =>
        recordAtlasSyncHttpInputInTx(tx as never, witness, protocol, body, prepared as never),
    },
    publishedVectorIntegrationDescriptor: () =>
      publishedVectorIntegrationOwner()?.provider.descriptor,
    captureNativeOperationForAuthor: (input) => captureNativeOperationForAuthor(input as never),
    handleGenerateText: (payload, signal, onFallback, _unused, tavern, options) =>
      handleGenerateText(payload, signal, onFallback as never, undefined, tavern as never, options),
    openExternalUrl: async (url) => {
      const shell = safeOpt(() => electron.shell);
      if (typeof shell?.openExternal !== 'function') {
        throw new Error('electron.shell.openExternal unavailable');
      }
      await shell.openExternal(url);
    },
    showOpenDialog: async (parentWindow, options) => {
      const dialog = safeOpt(() => electron.dialog);
      if (typeof dialog?.showOpenDialog !== 'function') return null;
      const win = (parentWindow as BrowserWindow | null | undefined) ?? resolveActiveHostWindow();
      const res = win
        ? await dialog.showOpenDialog(win, options as OpenDialogOptions)
        : await dialog.showOpenDialog(options as OpenDialogOptions);
      return res.canceled ? null : res.filePaths;
    },
  });

  registerL4MediaPorts({
    registerSelfWrite,
    pickOpenDialog: async (opts, ownerWindow) => {
      const dialog = safeOpt(() => electron.dialog);
      if (typeof dialog?.showOpenDialog !== 'function') {
        return { canceled: true, filePaths: [] };
      }
      const win = (ownerWindow as BrowserWindow | undefined) ?? resolveActiveHostWindow();
      return win
        ? dialog.showOpenDialog(win, opts as OpenDialogOptions)
        : dialog.showOpenDialog(opts as OpenDialogOptions);
    },
    inspectImageBuffer,
    decodeImageToBgra: (buffer) => {
      const nativeImage = safeOpt(() => electron.nativeImage);
      if (typeof nativeImage?.createFromBuffer !== 'function') return null;
      const img = nativeImage.createFromBuffer(buffer);
      if (img.isEmpty()) return null;
      const size = img.getSize();
      if (size.width <= 0 || size.height <= 0) return null;
      return { width: size.width, height: size.height, bgra: img.toBitmap() };
    },
    getNativeImageModule: () => safeOpt(() => electron.nativeImage),
    createOffscreenWebpWindow: (options) => {
      const BW = safeOpt(() => electron.BrowserWindow);
      if (typeof BW !== 'function') {
        throw new Error('electron.BrowserWindow unavailable');
      }
      return new BW(options as Electron.BrowserWindowConstructorOptions);
    },
    resizeImageBufferToPng: (buffer, maxEdge, width, height) => {
      const nativeImage = safeOpt(() => electron.nativeImage);
      if (typeof nativeImage?.createFromBuffer !== 'function') return null;
      const img = nativeImage.createFromBuffer(buffer);
      if (img.isEmpty()) return null;
      const resized =
        width >= height
          ? img.resize({ width: maxEdge, quality: 'good' })
          : img.resize({ height: maxEdge, quality: 'good' });
      return resized.toPNG();
    },
    encodeImageBufferToPng: (buffer) => {
      const nativeImage = safeOpt(() => electron.nativeImage);
      if (typeof nativeImage?.createFromBuffer !== 'function') return null;
      const img = nativeImage.createFromBuffer(buffer);
      if (img.isEmpty()) return null;
      return img.toPNG();
    },
    copyPngToClipboard: (pngBytes) => {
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
    },
    evaluateResearchUrlSync: (rawUrl, options) =>
      evaluateResearchUrlSync(rawUrl, options) as ReturnType<typeof evaluateResearchUrlSync> & {
        readonly allowed: boolean;
      },
    resolveResearchSessionContextToken: async (url) => {
      try {
        const session = getResearchSession() as Electron.Session & {
          resolveProxy?: (u: string) => Promise<string>;
        };
        if (!session?.resolveProxy || typeof session.resolveProxy !== 'function') return null;
        const route = await session.resolveProxy(url);
        if (typeof route !== 'string' || !route) return null;
        return createHash('sha256')
          .update(`research|${sessionIdentityLabel(session)}|${route}`)
          .digest('hex')
          .slice(0, 24);
      } catch {
        return null;
      }
    },
    researchSessionHasCookies: async (url) => {
      try {
        const session = getResearchSession() as Electron.Session & {
          cookies?: { get: (filter: { url: string }) => Promise<unknown[]> };
        };
        if (!session?.cookies || typeof session.cookies.get !== 'function') return true;
        const cookies = await session.cookies.get({ url });
        return Array.isArray(cookies) && cookies.length > 0;
      } catch {
        return true;
      }
    },
    createResearchRenderWindow: (options) => {
      const BW = safeOpt(() => electron.BrowserWindow);
      if (typeof BW !== 'function') {
        throw new Error('electron.BrowserWindow unavailable');
      }
      try {
        getResearchSession();
      } catch {
        // Partial Electron stub in tests.
      }
      return adaptElectronRenderWindow(new BW(options as Electron.BrowserWindowConstructorOptions));
    },
    tryAutoParseWebPdf,
    extractEmbeddedPdfImages,
  });

  registerL5CreativePorts({
    registerSelfWrite,
    cancelAndDrainDerivedIndexProject: cancelAndDrainProject,
    canManageAuthorDualTrackProject,
    resolveSessionTrackScope: (projectDir, sessionId) =>
      resolveSessionTrackScope(projectDir, sessionId),
    resolveCanonMemoryPolicyForTarget,
    decodeImageSync: (bytes) => {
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
    },
    openAtlasFileDialog: async (parentWindow, options) => {
      const dialog = safeOpt(() => electron.dialog);
      if (typeof dialog?.showOpenDialog !== 'function') {
        return { canceled: true, filePaths: [] };
      }
      const win = (parentWindow as BrowserWindow | null | undefined) ?? resolveActiveHostWindow();
      const opts = {
        properties: [...options.properties],
        filters: options.filters.map((f) => ({ name: f.name, extensions: [...f.extensions] })),
      } as OpenDialogOptions;
      return win ? dialog.showOpenDialog(win, opts) : dialog.showOpenDialog(opts);
    },
    saveAtlasFileDialog: async (parentWindow, options) => {
      const dialog = safeOpt(() => electron.dialog);
      if (typeof dialog?.showSaveDialog !== 'function') {
        return { canceled: true };
      }
      const win = (parentWindow as BrowserWindow | null | undefined) ?? resolveActiveHostWindow();
      const opts = {
        defaultPath: options.defaultPath,
        properties: [...options.properties],
        filters: options.filters.map((f) => ({ name: f.name, extensions: [...f.extensions] })),
      } as SaveDialogOptions;
      return win ? dialog.showSaveDialog(win, opts) : dialog.showSaveDialog(opts);
    },
    getTavernSandboxManager: () =>
      (getActiveTavernCompatRuntime()?.sandboxManager as L5TavernSandboxManagerPort | null) ?? null,
    resolveTavernHostWindow: () => {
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
    },
    createTavernSandboxView: async (options) => {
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
    generateText: (payload, signal, onFallback, native, tavern, options) =>
      handleGenerateText(
        payload,
        signal,
        onFallback as never,
        native as never,
        tavern as never,
        options,
      ),
    generateTextStream: (payload, signal, onDelta, onFallback, native, tavern, options) =>
      handleGenerateTextStream(
        payload,
        signal,
        onDelta,
        onFallback as never,
        native as never,
        tavern as never,
        options,
      ),
  });
}
