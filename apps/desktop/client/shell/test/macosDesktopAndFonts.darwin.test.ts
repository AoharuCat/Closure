import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { APP_MENU_SUPPORTED_LOCALES } from '../main/appMenu';
import {
  MAX_IMPORTED_FONT_BYTES,
  importFontFilesToDir,
  listImportedFontsFromDir,
  listSystemFonts,
  normalizeWallpaperFileName,
  resolveDefaultSystemFontDirs,
  validateImportableFontFile,
} from '@closure/shell-core/platform/systemFonts';
import {
  resolveDialogOwnerWindow,
  setDefaultDialogMainWindowGetter,
  showOpenDialogForEvent,
  showSaveDialogForEvent,
} from '../main/platform/macosDialog';
import {
  CONTEXT_MENU_EXTRA_LABELS,
  attachNativeContextMenu,
  buildNativeContextMenuTemplate,
} from '../main/platform/macosContextMenu';
import {
  APP_EXTERNAL_OPEN_CHANNEL,
  createMacosExternalOpenController,
  validateExternalDeepLinkUrl,
  validateExternalOpenFilePath,
} from '../main/platform/macosExternalOpen';
import {
  APP_POWER_EVENT_CHANNEL,
  FORWARDED_POWER_MONITOR_EVENTS,
  attachPowerMonitorBridge,
  bounceDock,
  clearDockBadge,
  setDockBadge,
  setWindowProgress,
  showDesktopNotification,
} from '../main/platform/macosDesktopIntegration';
import { rmBestEffort } from './rmBestEffort';

function makeDirent(name: string, kind: 'file' | 'dir' | 'symlink' = 'file') {
  return {
    name,
    isFile: () => kind === 'file',
    isDirectory: () => kind === 'dir',
    isSymbolicLink: () => kind === 'symlink',
  };
}

describe('macOS systemFonts enumeration, .ttc OOM protection & wallpaper NFC normalization', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmBestEffort(tempDirs.pop()!);
    }
    setDefaultDialogMainWindowGetter(null);
  });

  it('scans macOS 3-tier font directories, filters ._* / .DS_Store, deduplicates, annotates .ttc/cjk/monospace, and respects bounds', () => {
    const dirs = resolveDefaultSystemFontDirs('darwin', '/Users/alice');
    expect(dirs).toEqual(['/System/Library/Fonts', '/Library/Fonts', '/Users/alice/Library/Fonts']);

    const mockTree: Record<string, ReturnType<typeof makeDirent>[]> = {
      '/System/Library/Fonts': [
        makeDirent('PingFang.ttc'),
        makeDirent('Menlo.ttc'),
        makeDirent('.DS_Store'),
        makeDirent('._PingFang.ttc'),
        makeDirent('Supplemental', 'dir'),
      ],
      '/System/Library/Fonts/Supplemental': [makeDirent('Songti.ttc'), makeDirent('README.txt')],
      '/Library/Fonts': [
        makeDirent('SFMono-Regular.otf'),
        makeDirent('SFMono-Bold.otf'),
        makeDirent('symlink-font.ttf', 'symlink'),
      ],
      '/Users/alice/Library/Fonts': [
        makeDirent(`${'ヒラギノ角ゴ'.normalize('NFD')}.otf`),
        makeDirent('._Hidden.ttf'),
      ],
    };

    const fonts = listSystemFonts({
      platform: 'darwin',
      homeDir: '/Users/alice',
      existsSync: (p) => p in mockTree,
      readdirSync: (p) => mockTree[p] ?? [],
    });

    const byFamily = new Map(fonts.map((f) => [f.family, f]));
    expect(byFamily.has('PingFang')).toBe(true);
    expect(byFamily.get('PingFang')).toMatchObject({
      family: 'PingFang',
      styles: ['collection'],
      cjk: true,
      monospace: false,
    });
    expect(byFamily.get('Menlo')).toMatchObject({
      family: 'Menlo',
      styles: ['collection'],
      monospace: true,
    });
    expect(byFamily.get('Songti')).toMatchObject({
      family: 'Songti',
      styles: ['collection'],
      cjk: true,
    });
    expect(byFamily.get('SFMono')).toMatchObject({
      family: 'SFMono',
      styles: ['Bold', 'Regular'],
      monospace: true,
    });
    expect(byFamily.has('ヒラギノ角ゴ'.normalize('NFC'))).toBe(true);
    expect(
      fonts.some(
        (f) => f.family.startsWith('._') || f.family.includes('DS_Store') || f.family === 'README',
      ),
    ).toBe(false);

    // Bounded maxEntries cap
    const capped = listSystemFonts({
      platform: 'darwin',
      homeDir: '/Users/alice',
      maxEntries: 2,
      existsSync: (p) => p in mockTree,
      readdirSync: (p) => mockTree[p] ?? [],
    });
    expect(capped).toHaveLength(2);
  });

  it('rejects .ttc collections and >16 MiB font files on import, filters ._* junk in listImportedFontsFromDir, and NFC-normalizes wallpaper names', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'closure-fonts-darwin-'));
    tempDirs.push(tmp);
    const fontsDir = path.join(tmp, 'fonts');
    const srcDir = path.join(tmp, 'src');
    fs.mkdirSync(fontsDir, { recursive: true });
    fs.mkdirSync(srcDir, { recursive: true });

    // Reject .ttc collection
    const ttcCheck = validateImportableFontFile(path.join(srcDir, 'PingFang.ttc'), {
      statSync: () => ({ isFile: () => true, size: 55 * 1024 * 1024 }),
    });
    expect(ttcCheck.ok).toBe(false);
    if (!ttcCheck.ok) expect(ttcCheck.code).toBe('FONT_IMPORT_TTC_UNSUPPORTED');

    // Reject oversized .ttf (> 16 MiB)
    const bigCheck = validateImportableFontFile(path.join(srcDir, 'HugeCJK.ttf'), {
      statSync: () => ({ isFile: () => true, size: MAX_IMPORTED_FONT_BYTES + 1 }),
    });
    expect(bigCheck.ok).toBe(false);
    if (!bigCheck.ok) expect(bigCheck.code).toBe('FONT_IMPORT_TOO_LARGE');

    // importFontFilesToDir throws explicit error for .ttc
    expect(() =>
      importFontFilesToDir([path.join(srcDir, 'PingFang.ttc')], fontsDir, {
        statSync: () => ({ isFile: () => true, size: 1024 }),
      }),
    ).toThrow(/FONT_IMPORT_TTC_UNSUPPORTED/);

    // Valid import copies file and normalizes NFD -> NFC; junk ._* and .ttc already in dir are filtered
    const validSrc = path.join(srcDir, `${'が'.normalize('NFD')}.woff2`);
    fs.writeFileSync(validSrc, Buffer.from('wOF2-demo-bytes'));
    fs.writeFileSync(path.join(fontsDir, '._AppleDouble.ttf'), Buffer.from('junk'));
    fs.writeFileSync(path.join(fontsDir, '.DS_Store'), Buffer.from('junk'));
    fs.writeFileSync(path.join(fontsDir, 'Legacy.ttc'), Buffer.from('ttc-collection'));

    const imported = importFontFilesToDir([validSrc], fontsDir);
    expect(imported).toHaveLength(1);
    expect(imported[0]!.family).toBe('が'.normalize('NFC'));
    expect(imported[0]!.dataUrl).toMatch(/^data:font\/woff2;base64,/);

    const listed = listImportedFontsFromDir(fontsDir);
    expect(listed.map((f) => f.family)).toEqual(['が'.normalize('NFC')]);

    // Wallpaper filename NFC normalization
    const nfdWallpaper = `/Users/alice/Pictures/${'壁紙が.png'.normalize('NFD')}`;
    expect(normalizeWallpaperFileName(nfdWallpaper)).toBe('壁紙が.png'.normalize('NFC'));
  });
});

describe('macOS dialog parent window Sheet binding', () => {
  afterEach(() => {
    setDefaultDialogMainWindowGetter(null);
  });

  it('prefers sender window, falls back to registered mainWindow, and attaches owner to open/save dialogs', async () => {
    const senderWin = {
      id: 'sender',
      isDestroyed: () => false,
    } as unknown as Electron.BrowserWindow;
    const mainWin = { id: 'main', isDestroyed: () => false } as unknown as Electron.BrowserWindow;
    const destroyedWin = {
      id: 'dead',
      isDestroyed: () => true,
    } as unknown as Electron.BrowserWindow;

    setDefaultDialogMainWindowGetter(() => mainWin);
    const fakeEvent = { sender: { id: 1 } } as unknown as Electron.IpcMainInvokeEvent;

    expect(
      resolveDialogOwnerWindow(fakeEvent, undefined, {
        fromWebContents: () => senderWin,
        getFocusedWindow: () => null,
      }),
    ).toBe(senderWin);

    expect(
      resolveDialogOwnerWindow(fakeEvent, undefined, {
        fromWebContents: () => destroyedWin,
        getFocusedWindow: () => null,
      }),
    ).toBe(mainWin);

    const showOpen = vi.fn(async () => ({ canceled: true, filePaths: [] }));
    const showSave = vi.fn(async () => ({ canceled: true, filePath: undefined }));

    await showOpenDialogForEvent(
      fakeEvent,
      { properties: ['openFile'] },
      {
        dialogApi: { showOpenDialog: showOpen as never },
        resolveOwner: () => senderWin,
      },
    );
    expect(showOpen).toHaveBeenCalledWith(senderWin, { properties: ['openFile'] });

    await showSaveDialogForEvent(
      fakeEvent,
      { defaultPath: 'a.pdf' },
      {
        dialogApi: { showSaveDialog: showSave as never },
        resolveOwner: () => undefined,
      },
    );
    expect(showSave).toHaveBeenCalledWith({ defaultPath: 'a.pdf' });
  });
});

describe('macOS 10-locale native context menu (spellcheck + Look Up + empty guard)', () => {
  it('provides localized Look Up and Add to Dictionary labels for all 10 Closure locales', () => {
    expect(Object.keys(CONTEXT_MENU_EXTRA_LABELS).sort()).toEqual(
      [...APP_MENU_SUPPORTED_LOCALES].sort(),
    );
    for (const locale of APP_MENU_SUPPORTED_LOCALES) {
      expect(CONTEXT_MENU_EXTRA_LABELS[locale].lookUp).toContain('{word}');
      expect(CONTEXT_MENU_EXTRA_LABELS[locale].addToDictionary.length).toBeGreaterThan(1);
    }
  });

  it('builds spellcheck suggestions + macOS Look Up + edit items on darwin and suppresses empty menus', () => {
    const replaceMisspelling = vi.fn();
    const addWord = vi.fn(() => true);
    const showDef = vi.fn();
    const wc = {
      isDestroyed: () => false,
      replaceMisspelling,
      showDefinitionForSelection: showDef,
      session: { addWordToSpellCheckerDictionary: addWord },
    };

    const darwinTemplate = buildNativeContextMenuTemplate(
      {
        isEditable: true,
        selectionText: 'teh',
        misspelledWord: 'teh',
        dictionarySuggestions: ['the', 'tea'],
        editFlags: {
          canCut: true,
          canCopy: true,
          canPaste: true,
          canSelectAll: true,
          canUndo: true,
          canRedo: true,
          canDelete: true,
          canEditRichly: false,
        },
      },
      { locale: 'zh-CN', platform: 'darwin', webContents: wc },
    );

    const labels = darwinTemplate.map((item) => item.label).filter(Boolean);
    expect(labels).toContain('the');
    expect(labels).toContain('tea');
    expect(labels).toContain('添加到词典');
    expect(labels).toContain('查询“teh”');
    expect(labels).toContain('剪切');
    expect(labels).toContain('粘贴并匹配样式');

    // Trigger suggestion, add-to-dict, and Look Up callbacks
    darwinTemplate.find((i) => i.label === 'the')?.click?.({} as never, undefined, {} as never);
    darwinTemplate
      .find((i) => i.label === '添加到词典')
      ?.click?.({} as never, undefined, {} as never);
    darwinTemplate
      .find((i) => i.label === '查询“teh”')
      ?.click?.({} as never, undefined, {} as never);
    expect(replaceMisspelling).toHaveBeenCalledWith('the');
    expect(addWord).toHaveBeenCalledWith('teh');
    expect(showDef).toHaveBeenCalledOnce();

    // Non-darwin omits macOS Look Up & pasteAndMatchStyle
    const winTemplate = buildNativeContextMenuTemplate(
      {
        isEditable: true,
        selectionText: 'hello',
        editFlags: {
          canCut: true,
          canCopy: true,
          canPaste: true,
          canSelectAll: true,
          canUndo: false,
          canRedo: false,
          canDelete: false,
          canEditRichly: false,
        },
      },
      { locale: 'en-US', platform: 'win32', webContents: wc },
    );
    expect(winTemplate.some((i) => i.label?.includes('Look Up'))).toBe(false);
    expect(winTemplate.some((i) => i.role === 'pasteAndMatchStyle')).toBe(false);

    // Empty non-editable click MUST NOT popup an empty menu
    const popupSpy = vi.fn();
    const capturedListeners: Array<(ev: unknown, params: Record<string, unknown>) => void> = [];
    const detach = attachNativeContextMenu(
      {
        isDestroyed: () => false,
        webContents: {
          ...wc,
          on: (_ev, listener) => {
            capturedListeners.push(
              listener as (ev: unknown, params: Record<string, unknown>) => void,
            );
          },
          removeListener: vi.fn(),
        },
      },
      {
        getLocale: () => 'en-US',
        platform: 'darwin',
        menuApi: { buildFromTemplate: () => ({ popup: popupSpy }) as unknown as Electron.Menu },
      },
    );
    capturedListeners[0]?.({}, { isEditable: false, selectionText: '   ' });
    expect(popupSpy).not.toHaveBeenCalled();

    capturedListeners[0]?.({}, { isEditable: false, selectionText: 'Selected phrase' });
    expect(popupSpy).toHaveBeenCalledOnce();
    detach();
  });
});

describe('macOS external open (.vpack / .closure-map.zip / closure://) & powerMonitor/Dock integration', () => {
  it('validates .vpack/.closure-map.zip and closure:// deep links, queues cold-start events, and flushes on did-finish-load', () => {
    const validFile = validateExternalOpenFilePath('/Users/alice/Packs/style.vpack', {
      realpathSync: (p) => p,
      lstatSync: () => ({ isFile: () => true, isSymbolicLink: () => false }),
      now: () => 1000,
    });
    expect(validFile).toEqual({
      kind: 'project-file',
      path: '/Users/alice/Packs/style.vpack',
      receivedAt: 1000,
    });

    const validMap = validateExternalOpenFilePath('/Users/alice/Maps/world.closure-map.zip', {
      realpathSync: (p) => p,
      lstatSync: () => ({ isFile: () => true, isSymbolicLink: () => false }),
      now: () => 1001,
    });
    expect(validMap?.kind).toBe('project-file');

    // Reject disallowed extensions, bundle segments, sensitive system dirs, and non-files
    expect(
      validateExternalOpenFilePath('/Users/alice/evil.sh', {
        realpathSync: (p) => p,
        lstatSync: () => ({ isFile: () => true, isSymbolicLink: () => false }),
      }),
    ).toBeNull();
    expect(
      validateExternalOpenFilePath('/Applications/Evil.app/Contents/style.vpack', {
        realpathSync: (p) => p,
        lstatSync: () => ({ isFile: () => true, isSymbolicLink: () => false }),
      }),
    ).toBeNull();
    expect(
      validateExternalOpenFilePath('/etc/style.vpack', {
        realpathSync: (p) => p,
        lstatSync: () => ({ isFile: () => true, isSymbolicLink: () => false }),
      }),
    ).toBeNull();

    // Deep link sanitization & rejection
    const deep = validateExternalDeepLinkUrl(
      'closure://open/book-1?projectId=00001&evil=<script>&tab=writing',
      { now: () => 2000 },
    );
    expect(deep).toEqual({
      kind: 'deep-link',
      url: 'closure://open/book-1?projectId=00001&tab=writing',
      receivedAt: 2000,
    });
    expect(validateExternalDeepLinkUrl('javascript:alert(1)')).toBeNull();
    expect(validateExternalDeepLinkUrl('closure://unknown-host/x')).toBeNull();
    expect(validateExternalDeepLinkUrl('closure://open/../etc/passwd')).toBeNull();

    // Cold-start queueing -> flush on did-finish-load
    const requestWinSpy = vi.fn();
    const controller = createMacosExternalOpenController({
      realpathSync: (p) => p,
      lstatSync: () => ({ isFile: () => true, isSymbolicLink: () => false }),
      now: () => 3000,
      onRequestWindow: requestWinSpy,
    });

    const openFileHandlers: Array<(ev: { preventDefault: () => void }, fp: string) => void> = [];
    const openUrlHandlers: Array<(ev: { preventDefault: () => void }, u: string) => void> = [];
    const detachApp = controller.registerAppListeners({
      on: (event: string, listener: (...args: never[]) => void) => {
        if (event === 'open-file') openFileHandlers.push(listener as never);
        if (event === 'open-url') openUrlHandlers.push(listener as never);
      },
      removeListener: vi.fn(),
    });

    const prevent1 = vi.fn();
    const prevent2 = vi.fn();
    openFileHandlers[0]!({ preventDefault: prevent1 }, '/Users/alice/a.vpack');
    openUrlHandlers[0]!({ preventDefault: prevent2 }, 'closure://settings?section=fonts');
    expect(prevent1).toHaveBeenCalledOnce();
    expect(prevent2).toHaveBeenCalledOnce();
    expect(controller.getPendingCount()).toBe(2);
    expect(requestWinSpy).toHaveBeenCalledTimes(2);

    const sent: Array<{ channel: string; payload: unknown }> = [];
    const didFinishLoadCbs: Array<() => void> = [];
    let loading = true;
    controller.attachWindow({
      isDestroyed: () => false,
      webContents: {
        isDestroyed: () => false,
        isLoading: () => loading,
        once: (_ev, cb) => {
          didFinishLoadCbs.push(cb);
        },
        send: (channel, payload) => sent.push({ channel, payload }),
      },
    });
    expect(sent).toHaveLength(0);

    loading = false;
    didFinishLoadCbs[0]?.();
    expect(sent).toHaveLength(2);
    expect(sent[0]).toEqual({
      channel: APP_EXTERNAL_OPEN_CHANNEL,
      payload: { kind: 'project-file', path: '/Users/alice/a.vpack', receivedAt: 3000 },
    });
    expect(sent[1]).toEqual({
      channel: APP_EXTERNAL_OPEN_CHANNEL,
      payload: { kind: 'deep-link', url: 'closure://settings?section=fonts', receivedAt: 3000 },
    });
    expect(controller.getPendingCount()).toBe(0);
    detachApp();
  });

  it('does NOT flush queued cold-start external-open events on an unnavigated window (isLoading=false, getURL="") until did-finish-load fires once', () => {
    const controller = createMacosExternalOpenController({
      realpathSync: (p) => p,
      lstatSync: () => ({ isFile: () => true, isSymbolicLink: () => false }),
      now: () => 4000,
    });

    controller.handleOpenFile('/Users/alice/cold-start.vpack');
    expect(controller.getPendingCount()).toBe(1);

    const sent: Array<{ channel: string; payload: unknown }> = [];
    const didFinishLoadCbs: Array<() => void> = [];
    let currentUrl = '';

    // Newly constructed BrowserWindow before loadRenderer(): isLoading() === false && getURL() === ''
    controller.attachWindow({
      isDestroyed: () => false,
      webContents: {
        isDestroyed: () => false,
        isLoading: () => false,
        getURL: () => currentUrl,
        once: (_ev, cb) => {
          didFinishLoadCbs.push(cb);
        },
        send: (channel, payload) => sent.push({ channel, payload }),
      },
    });

    expect(sent).toHaveLength(0);
    expect(controller.getPendingCount()).toBe(1);
    expect(didFinishLoadCbs).toHaveLength(1);

    // Explicit waitForFinishLoad also holds flush even when URL is already populated
    const controllerExplicit = createMacosExternalOpenController({
      realpathSync: (p) => p,
      lstatSync: () => ({ isFile: () => true, isSymbolicLink: () => false }),
      now: () => 4001,
    });
    controllerExplicit.handleOpenUrl('closure://open/book-9');
    const sent2: Array<{ channel: string; payload: unknown }> = [];
    const cbs2: Array<() => void> = [];
    controllerExplicit.attachWindow(
      {
        isDestroyed: () => false,
        webContents: {
          isDestroyed: () => false,
          isLoading: () => false,
          getURL: () => 'file:///app/index.html',
          once: (_ev, cb) => cbs2.push(cb),
          send: (channel, payload) => sent2.push({ channel, payload }),
        },
      },
      { waitForFinishLoad: true },
    );
    expect(sent2).toHaveLength(0);
    cbs2[0]?.();
    expect(sent2).toHaveLength(1);

    // Fire did-finish-load on first window -> flushes exactly once
    currentUrl = 'file:///app/index.html';
    didFinishLoadCbs[0]?.();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toEqual({
      channel: APP_EXTERNAL_OPEN_CHANNEL,
      payload: { kind: 'project-file', path: '/Users/alice/cold-start.vpack', receivedAt: 4000 },
    });
    expect(controller.getPendingCount()).toBe(0);
  });

  it('forwards powerMonitor events on app:power-event and safely degrades Dock/Notification helpers off darwin', () => {
    const listeners = new Map<string, () => void>();
    const removed: string[] = [];
    const sent: Array<[string, string]> = [];

    const detach = attachPowerMonitorBridge({
      getMainWindow: () => ({
        isDestroyed: () => false,
        webContents: {
          isDestroyed: () => false,
          send: (ch, ev) => sent.push([ch, ev]),
        },
      }),
      powerMonitorApi: {
        on: (ev, fn) => listeners.set(ev, fn),
        removeListener: (ev) => removed.push(ev),
      },
    });

    for (const ev of FORWARDED_POWER_MONITOR_EVENTS) {
      listeners.get(ev)?.();
    }
    expect(sent).toEqual(FORWARDED_POWER_MONITOR_EVENTS.map((ev) => [APP_POWER_EVENT_CHANNEL, ev]));

    detach();
    expect(removed).toEqual([...FORWARDED_POWER_MONITOR_EVENTS]);

    // Dock helpers: work on darwin, no-op on win32
    const setBadgeSpy = vi.fn();
    const bounceSpy = vi.fn(() => 42);
    expect(setDockBadge('3', { platform: 'darwin', dock: { setBadge: setBadgeSpy } })).toBe(true);
    expect(setBadgeSpy).toHaveBeenCalledWith('3');
    expect(clearDockBadge({ platform: 'darwin', dock: { setBadge: setBadgeSpy } })).toBe(true);
    expect(setBadgeSpy).toHaveBeenLastCalledWith('');
    expect(bounceDock('informational', { platform: 'darwin', dock: { bounce: bounceSpy } })).toBe(
      42,
    );

    expect(setDockBadge('3', { platform: 'win32', dock: { setBadge: setBadgeSpy } })).toBe(false);
    expect(bounceDock('critical', { platform: 'win32', dock: { bounce: bounceSpy } })).toBeNull();

    // Window progress clamping
    const setProgressSpy = vi.fn();
    const winLike = { isDestroyed: () => false, setProgressBar: setProgressSpy };
    expect(setWindowProgress(winLike, 1.5)).toBe(true);
    expect(setProgressSpy).toHaveBeenLastCalledWith(1);
    expect(setWindowProgress(winLike, -0.5)).toBe(true);
    expect(setProgressSpy).toHaveBeenLastCalledWith(-1);

    // Safe Notification wrapper
    const showSpy = vi.fn();
    class FakeNotification {
      static isSupported() {
        return true;
      }
      constructor(public opts: { title: string; body: string }) {}
      show() {
        showSpy(this.opts);
      }
    }
    expect(
      showDesktopNotification(
        { title: 'Export done', body: 'Saved PDF' },
        { notificationCtor: FakeNotification },
      ),
    ).toBe(true);
    expect(showSpy).toHaveBeenCalledWith({ title: 'Export done', body: 'Saved PDF' });
    expect(
      showDesktopNotification(
        { title: '   ', body: 'empty' },
        { notificationCtor: FakeNotification },
      ),
    ).toBe(false);
  });
});
