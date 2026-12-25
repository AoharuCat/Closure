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
import { registerL4MediaPorts } from '@closure/shell-core/core/l4MediaPorts';
import {
  registerL5CreativePorts,
  type L5TavernSandboxManagerPort,
} from '@closure/shell-core/core/l5CreativePorts';
import {
  executeWithTavernCompatIfArmed,
  TavernRefusalInterceptedError,
} from '@closure/creative-domains/runtime/tavernCompat/carrier/index';
import { executeManagedCliTurnWithTavern } from '@closure/creative-domains/runtime/tavernCompat/carrier/cliTavernL1L2Bridge';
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
import {
  adaptElectronRenderWindow,
  copyPngToClipboard,
  createTavernSandboxViewAdapter,
  decodeImageBufferToBgra,
  decodeImageSync,
  encodeImageBufferToPng,
  inspectImageBuffer,
  resizeImageBufferToPng,
  resolveActiveHostWindow,
  resolveTavernHostWindowAdapter,
  safeOpt,
  sessionIdentityLabel,
} from './domainPortAdapters';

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
    decodeImageToBgra: decodeImageBufferToBgra,
    getNativeImageModule: () => safeOpt(() => electron.nativeImage),
    createOffscreenWebpWindow: (options) => {
      const BW = safeOpt(() => electron.BrowserWindow);
      if (typeof BW !== 'function') {
        throw new Error('electron.BrowserWindow unavailable');
      }
      return new BW(options as Electron.BrowserWindowConstructorOptions);
    },
    resizeImageBufferToPng,
    encodeImageBufferToPng,
    copyPngToClipboard,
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
    decodeImageSync,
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
    resolveTavernHostWindow: resolveTavernHostWindowAdapter,
    createTavernSandboxView: createTavernSandboxViewAdapter,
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
