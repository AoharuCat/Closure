/**
 * Lightweight cross-project Vitest port bootstrap (all 4 projects: integration,
 * heavy, vm-fast, unit).
 *
 * Strict Vitest 5 ordering invariant:
 * - Top level ONLY imports `vitest` and `node:path` — ZERO static imports of `'electron'`,
 *   `'node:fs'`, `'node:os'`, `@closure/*`, or Layer-6 `main/*` so EVERY test file's hoisted
 *   `vi.mock('electron' | 'node:os' | 'node:fs' | ...)` factories execute cleanly first.
 * - Inside `beforeAll`, dynamically registers `projectDocumentSyncReaders`,
 *   `AgyBridgeConsentStoreFactory`, and lazy bridges for unset Electron-backed ports.
 */

import path from 'node:path';
import { afterAll, beforeAll } from 'vitest';
import type {
  HostAppPathName,
  HostUtilityProcessFactory,
} from '@closure/shell-core/core/hostPathsPort';
import type { L3RuntimePorts } from '@closure/shell-core/core/l3RuntimePorts';
import type { L4DecodedImageInfo, L4MediaPorts } from '@closure/shell-core/core/l4MediaPorts';
import type {
  L5CreativePorts,
  L5TavernHostWindowPort,
} from '@closure/shell-core/core/l5CreativePorts';
import type { NotifyUiScopeFilter } from '@closure/shell-core/core/notifyUiPort';
import type { SecretStorageBackendPort } from '@closure/shell-core/platform/adapter';

const HOST_ADAPTER_SYM = Symbol.for('closure.hostPlatformAdapter');
const AGY_STORE_SYM = Symbol.for('closure.agyBridgeConsentStore');
const AGY_FACTORY_SYM = Symbol.for('closure.agyBridgeConsentStoreFactory');
const L3_SYM = Symbol.for('closure.l3RuntimePorts');
const L4_SYM = Symbol.for('closure.l4MediaPorts');
const L5_SYM = Symbol.for('closure.l5CreativePorts');

// biome-ignore lint/suspicious/noExplicitAny: dynamic test-mock Electron namespace
type MockElectron = Record<string, any>;

const ELECTRON_API_KEYS = [
  'safeStorage',
  'app',
  'BrowserWindow',
  'net',
  'session',
  'shell',
  'dialog',
  'nativeImage',
  'clipboard',
  'ipcMain',
] as const;

function safeReadExport(obj: Record<string, unknown>, key: string): unknown {
  try {
    return Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

function unwrapElectronMock(mod: unknown): MockElectron | null {
  if (!mod || typeof mod !== 'object') return null;
  const ns = mod as Record<string, unknown>;
  const plain: MockElectron = {};
  const def = safeReadExport(ns, 'default');
  if (def && typeof def === 'object' && !Array.isArray(def)) Object.assign(plain, def);
  for (const key of Object.keys(ns)) {
    if (key === 'default' || key === '__esModule') continue;
    const val = safeReadExport(ns, key);
    if (val !== undefined) plain[key] = val;
  }
  return ELECTRON_API_KEYS.some((key) => plain[key] !== undefined) ? plain : null;
}

const normPath = (p: string) => path.resolve(p).replace(/\\/g, '/').toLowerCase();

function createLazySecretBackend(getMock: () => MockElectron): SecretStorageBackendPort {
  return {
    isEncryptionAvailable: () => Boolean(getMock().safeStorage?.isEncryptionAvailable?.()),
    encryptString: (t) => getMock().safeStorage.encryptString(t),
    decryptString: (b) => getMock().safeStorage.decryptString(b),
    getSelectedStorageBackend: () => getMock().safeStorage?.getSelectedStorageBackend?.() ?? '',
    encryptStringAsync: async (t) => {
      const api = getMock().safeStorage;
      return typeof api.encryptStringAsync === 'function'
        ? api.encryptStringAsync(t)
        : api.encryptString(t);
    },
    decryptStringAsync: async (b) => {
      const api = getMock().safeStorage;
      if (typeof api.decryptStringAsync !== 'function') return api.decryptString(b);
      const out = await api.decryptStringAsync(b);
      return typeof out === 'string' ? out : out.result;
    },
  };
}

let cleanupPorts: (() => void) | undefined;

beforeAll(async () => {
  const g = globalThis as Record<symbol, unknown>;
  const cleanups: Array<() => void> = [];
  const trackKeys = (sym: symbol, keys: string[]) => {
    cleanups.push(() => {
      const store = g[sym] as Record<string, unknown> | undefined;
      if (store) for (const k of keys) delete store[k];
    });
  };

  try {
    await import('@closure/storage-engine/sync/projectShardedReader');
  } catch {
    // Partial fs/yaml mocks in isolated suites may skip sharded reader registration.
  }

  if (g[AGY_STORE_SYM] === undefined && g[AGY_FACTORY_SYM] === undefined) {
    try {
      const [storeMod, consentMod] = await Promise.all([
        import('@closure/shell-core/core/agyBridgeConsentStore'),
        import('@closure/shell-core/ipc/agyBridgeConsent'),
      ]);
      storeMod.registerAgyBridgeConsentStoreFactory(() => consentMod.createAgyBridgeConsentStore());
      cleanups.push(() => {
        storeMod.registerAgyBridgeConsentStoreFactory(null);
        storeMod.setProductionAgyBridgeConsentStore(undefined);
      });
    } catch {
      // Skip when test mocks transitive dependencies.
    }
  }

  let rawElectron: unknown = null;
  try {
    rawElectron = await import('electron');
  } catch {
    cleanupPorts = () => {
      for (const fn of cleanups) fn();
    };
    return;
  }
  const m = unwrapElectronMock(rawElectron);
  if (!m) {
    cleanupPorts = () => {
      for (const fn of cleanups) fn();
    };
    return;
  }
  const getMock = () => m;

  if (
    g[HOST_ADAPTER_SYM] === undefined &&
    typeof m.safeStorage?.isEncryptionAvailable === 'function'
  ) {
    const adapterMod = await import('@closure/shell-core/platform/adapter');
    const resolveSessionProxy =
      typeof m.session?.defaultSession?.resolveProxy === 'function'
        ? async (url: string) =>
            getMock()
              .session?.defaultSession?.resolveProxy?.(url)
              .catch(() => undefined)
        : undefined;
    adapterMod.registerHostPlatformAdapter(
      adapterMod.createHostPlatformAdapter({
        secretStorageBackend: createLazySecretBackend(getMock),
        ...(resolveSessionProxy ? { resolveSessionProxy } : {}),
      }),
    );
    cleanups.push(() => adapterMod.resetHostPlatformAdapterForTest());
  }

  if (m.app && typeof m.app === 'object') {
    const pathsMod = await import('@closure/shell-core/core/hostPathsPort');
    if (!pathsMod.getHostPathsPort()) {
      const fb = () => pathsMod.createNodeFallbackHostPathsPort({ appName: 'Closure' });
      const forkUtilityProcess: HostUtilityProcessFactory | undefined =
        typeof m.utilityProcess?.fork === 'function'
          ? (modPath, args, opts) =>
              getMock().utilityProcess.fork(modPath, args ? [...args] : undefined, opts)
          : undefined;
      pathsMod.registerHostPathsPort({
        getPath: (name: HostAppPathName) =>
          typeof getMock().app?.getPath === 'function'
            ? getMock().app.getPath(name)
            : fb().getPath(name),
        getUserDataDir: () =>
          typeof getMock().app?.getPath === 'function'
            ? getMock().app.getPath('userData')
            : fb().getUserDataDir(),
        getAppPath: () =>
          typeof getMock().app?.getAppPath === 'function'
            ? getMock().app.getAppPath()
            : fb().getAppPath(),
        getResourcesPath: () => {
          const rp = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
          return typeof rp === 'string' && rp.length > 0 ? rp : fb().getResourcesPath();
        },
        isPackaged: () => Boolean(getMock().app?.isPackaged),
        getAppVersion: () =>
          typeof getMock().app?.getVersion === 'function'
            ? getMock().app.getVersion()
            : '0.0.0-test',
        ...(forkUtilityProcess ? { forkUtilityProcess } : {}),
      });
      cleanups.push(() => pathsMod.resetHostPathsPortForTest());
    }
  }

  if (typeof m.BrowserWindow?.getAllWindows === 'function') {
    const [notifyMod, scopeMod] = await Promise.all([
      import('@closure/shell-core/core/notifyUiPort'),
      import('@closure/shell-core/core/showcaseExecutionPolicy'),
    ]);
    if (!notifyMod.getNotifyUiPort()) {
      notifyMod.registerNotifyUiPort({
        broadcast(channel: string, payload: unknown, filter?: NotifyUiScopeFilter) {
          let sent = 0;
          let failed = 0;
          const bw = getMock().BrowserWindow;
          if (typeof bw?.getAllWindows !== 'function') return { sent, failed };
          for (const win of bw.getAllWindows()) {
            try {
              const wc = win?.webContents;
              if (!win || win.isDestroyed?.() || !wc || wc.isDestroyed?.()) continue;
              if (wc.mainFrame?.isDestroyed?.()) continue;
              if (filter && filter.scope !== 'global' && typeof wc.id === 'number') {
                const tid = filter.projectId?.trim() ?? '';
                const tp = filter.projectPath?.trim() ?? '';
                const active = tid || tp ? scopeMod.resolveSenderActiveProjectScope(wc.id) : null;
                if (active) {
                  if (tid && (!active.projectId || active.projectId !== tid)) continue;
                  if (tp && normPath(active.watchedDir) !== normPath(tp)) continue;
                }
              }
              wc.send?.(channel, payload);
              sent += 1;
            } catch {
              failed += 1;
            }
          }
          return { sent, failed };
        },
      });
      cleanups.push(() => notifyMod.registerNotifyUiPort(null));
    }
  }

  if (m.net || m.session || m.app) {
    const netMod = await import('@closure/shell-core/core/hostNetPort');
    if (!netMod.getHostElectronNetApis()) {
      netMod.registerHostElectronNetApis(() => ({
        app: getMock().app,
        session: getMock().session,
        net: getMock().net,
      }));
      cleanups.push(() => netMod.registerHostElectronNetApis(null));
    }
  }

  if (
    typeof m.net?.fetch === 'function' ||
    typeof m.session?.defaultSession?.resolveProxy === 'function' ||
    typeof m.nativeImage?.createFromBuffer === 'function'
  ) {
    const mediaMod = await import('@closure/shell-core/core/mediaHostPort');
    if (!mediaMod.getMediaHostPort()) {
      mediaMod.registerMediaHostPort({
        systemFetch: (url, init) =>
          typeof getMock().net?.fetch === 'function'
            ? getMock().net.fetch(url, init)
            : globalThis.fetch(url, init),
        resolveSessionProxy: async (url) =>
          getMock()
            .session?.defaultSession?.resolveProxy?.(url)
            .catch(() => undefined),
        decodeAndResizeImage: async (req) => {
          const create = getMock().nativeImage?.createFromBuffer;
          if (typeof create !== 'function')
            return { supported: false as const, reason: 'native-image-unavailable' };
          try {
            let img = create(Buffer.isBuffer(req.bytes) ? req.bytes : Buffer.from(req.bytes));
            if (img.isEmpty()) return { supported: false as const, reason: 'native-image-empty' };
            if (req.width !== undefined || req.height !== undefined) {
              img = img.resize({
                ...(req.width !== undefined ? { width: req.width } : {}),
                ...(req.height !== undefined ? { height: req.height } : {}),
                ...(req.quality ? { quality: req.quality } : {}),
              });
            }
            return { supported: true as const, pngBytes: img.toPNG(), ...img.getSize() };
          } catch {
            return { supported: false as const, reason: 'native-image-decode-failed' };
          }
        },
      });
      cleanups.push(() => mediaMod.resetMediaHostPortForTest());
    }
  }

  if (
    typeof m.shell?.openExternal === 'function' ||
    typeof m.dialog?.showOpenDialog === 'function'
  ) {
    const l3Mod = await import('@closure/shell-core/core/l3RuntimePorts');
    const cur = l3Mod.getL3RuntimePorts();
    const patch: Partial<L3RuntimePorts> = {};
    const keys: Array<keyof L3RuntimePorts> = [];
    if (!cur.openExternalUrl && typeof m.shell?.openExternal === 'function') {
      patch.openExternalUrl = async (url) => {
        await getMock().shell.openExternal(url);
      };
      keys.push('openExternalUrl');
    }
    if (!cur.showOpenDialog && typeof m.dialog?.showOpenDialog === 'function') {
      patch.showOpenDialog = async (win, opts) => {
        const res = win
          ? await getMock().dialog.showOpenDialog(win, opts)
          : await getMock().dialog.showOpenDialog(opts);
        return res.canceled ? null : res.filePaths;
      };
      keys.push('showOpenDialog');
    }
    if (keys.length > 0) {
      l3Mod.registerL3RuntimePorts(patch);
      trackKeys(L3_SYM, keys);
    }
  }

  if (m.dialog || m.nativeImage || m.clipboard || typeof m.BrowserWindow === 'function') {
    const l4Mod = await import('@closure/shell-core/core/l4MediaPorts');
    const cur = l4Mod.getL4MediaPorts();
    const patch: Partial<L4MediaPorts> = {};
    const keys: Array<keyof L4MediaPorts> = [];
    const set = <K extends keyof L4MediaPorts>(k: K, v: L4MediaPorts[K]) => {
      if (!cur[k]) {
        patch[k] = v;
        keys.push(k);
      }
    };
    if (typeof m.dialog?.showOpenDialog === 'function') {
      set('pickOpenDialog', async (opts, owner) =>
        owner
          ? getMock().dialog.showOpenDialog(owner, opts)
          : getMock().dialog.showOpenDialog(opts),
      );
    }
    if (typeof m.nativeImage?.createFromBuffer === 'function') {
      set('inspectImageBuffer', (buf): L4DecodedImageInfo => {
        const img = getMock().nativeImage.createFromBuffer(buf);
        return img.isEmpty()
          ? { empty: true, width: 0, height: 0 }
          : { empty: false, ...img.getSize() };
      });
      set('decodeImageToBgra', (buf) => {
        const img = getMock().nativeImage.createFromBuffer(buf);
        if (img.isEmpty()) return null;
        const size = img.getSize();
        return size.width > 0 && size.height > 0 ? { ...size, bgra: img.toBitmap() } : null;
      });
      set('getNativeImageModule', () => getMock().nativeImage);
      set('resizeImageBufferToPng', (buf, maxEdge, w, h) => {
        const img = getMock().nativeImage.createFromBuffer(buf);
        if (img.isEmpty()) return null;
        const opts =
          w >= h ? { width: maxEdge, quality: 'good' } : { height: maxEdge, quality: 'good' };
        return img.resize(opts).toPNG();
      });
      set('encodeImageBufferToPng', (buf) => {
        const img = getMock().nativeImage.createFromBuffer(buf);
        return img.isEmpty() ? null : img.toPNG();
      });
    }
    if (m.clipboard || m.nativeImage) {
      set('copyPngToClipboard', (png) => {
        const cb = getMock().clipboard;
        const ni = getMock().nativeImage;
        if (typeof cb?.writeImage !== 'function' || typeof ni?.createFromBuffer !== 'function')
          return false;
        const img = ni.createFromBuffer(png);
        if (img.isEmpty()) return false;
        cb.writeImage(img);
        return true;
      });
    }
    if (typeof m.BrowserWindow === 'function') {
      set('createOffscreenWebpWindow', (opts) => new (getMock().BrowserWindow)(opts));
    }
    if (keys.length > 0) {
      l4Mod.registerL4MediaPorts(patch);
      trackKeys(L4_SYM, keys);
    }
  }

  if (m.nativeImage || m.dialog || typeof m.BrowserWindow?.getAllWindows === 'function') {
    const l5Mod = await import('@closure/shell-core/core/l5CreativePorts');
    const cur = l5Mod.getL5CreativePorts() ?? {};
    const patch: Partial<L5CreativePorts> = {};
    const keys: Array<keyof L5CreativePorts> = [];
    const set = <K extends keyof L5CreativePorts>(k: K, v: L5CreativePorts[K]) => {
      if (!cur[k]) {
        patch[k] = v;
        keys.push(k);
      }
    };
    if (typeof m.nativeImage?.createFromBuffer === 'function') {
      set('decodeImageSync', (bytes) => {
        const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
        const isPng =
          buf.length >= 8 &&
          buf[0] === 0x89 &&
          buf[1] === 0x50 &&
          buf[2] === 0x4e &&
          buf[3] === 0x47;
        const img = getMock().nativeImage.createFromBuffer(buf);
        if (img.isEmpty()) throw new Error('atlas-image-decode-failed');
        return { mediaType: isPng ? 'image/png' : 'image/jpeg', ...img.getSize() };
      });
    }
    if (typeof m.dialog?.showOpenDialog === 'function') {
      set('openAtlasFileDialog', async (win, options) => {
        const opts = {
          properties: [...options.properties],
          filters: options.filters.map((f) => ({ name: f.name, extensions: [...f.extensions] })),
        };
        return win
          ? getMock().dialog.showOpenDialog(win, opts)
          : getMock().dialog.showOpenDialog(opts);
      });
    }
    if (typeof m.dialog?.showSaveDialog === 'function') {
      set('saveAtlasFileDialog', async (win, options) => {
        const opts = {
          defaultPath: options.defaultPath,
          properties: [...options.properties],
          filters: options.filters.map((f) => ({ name: f.name, extensions: [...f.extensions] })),
        };
        return win
          ? getMock().dialog.showSaveDialog(win, opts)
          : getMock().dialog.showSaveDialog(opts);
      });
    }
    if (typeof m.BrowserWindow?.getAllWindows === 'function') {
      set('resolveTavernHostWindow', (): L5TavernHostWindowPort | null => {
        const bw = getMock().BrowserWindow;
        const win =
          bw?.getFocusedWindow?.() ??
          bw?.getAllWindows?.().find((w: MockElectron) => !w.isDestroyed?.());
        const cv = win && !win.isDestroyed?.() ? win.contentView : undefined;
        return cv?.addChildView && cv?.removeChildView
          ? { attachView: (v) => cv.addChildView(v), detachView: (v) => cv.removeChildView(v) }
          : null;
      });
    }
    if (keys.length > 0) {
      l5Mod.registerL5CreativePorts(patch);
      trackKeys(L5_SYM, keys);
    }
  }

  cleanupPorts = () => {
    for (const fn of cleanups) fn();
  };
});

afterAll(() => {
  try {
    cleanupPorts?.();
  } catch {
    // Best-effort cleanup when test mocks reset globals.
  } finally {
    cleanupPorts = undefined;
  }
});
