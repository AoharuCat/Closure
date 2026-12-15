import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SceneGraph } from '@closure/shared-contracts';
import { commandForDeltas } from '../src/features/atlas/editorModel';
import { AtlasEditor } from '../src/features/atlas/AtlasEditor';
import { OutlineEditor } from '../src/features/editor/OutlineEditor';
import {
  OUTLINE_UNDO_SCOPE,
  resetActivePhaseTracking,
} from '../src/features/editor/outlinePanelModel';
import { sharedUiChain, sharedUiWorkspace } from './atlasSharedUiFixture';
import {
  formatPrimaryModLabel,
  formatReplaceShortcut,
  formatShortcut,
  formatShortcutTokens,
  isFindShortcut,
  isMacPlatform,
  isPrimaryMod,
  isReplaceShortcut,
  isTabCycleShortcut,
  isZoomWheelMod,
  matchesKeyCode,
} from '../src/shared/platform/macosShortcuts';
import { useGlobalShortcuts } from '../src/shared/hooks/useGlobalShortcuts';
import {
  __resetScopedHotkeysForTests,
  registerScopedHotkey,
} from '../src/shared/hooks/useScopedHotkey';
import { resetWindowMaterialStateForTests } from '../src/shared/hooks/useWindowMaterialState';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { WindowControls, detectIsMac } from '../src/shared/components/WindowControls';
import { ShortcutsDialog } from '../src/shared/components/ShortcutsDialog';
import { Toast } from '../src/shared/components/Toast';
import { TopBar } from '../src/features/top-bar/TopBar';
import { StatusBar } from '../src/features/status-bar/StatusBar';
import { buildCommandRegistry } from '../src/features/command-palette/commandRegistry';
import { atlasMessages } from '../src/features/atlas/messages';
import { TiptapEditor } from '../src/features/editor/TiptapEditor';
import { CodeEditor } from '../src/features/editor/file-editor/CodeEditor';
import { WritingPage } from '../src/features/writing/WritingPage';
import { StructurePage } from '../src/features/structure/StructurePage';
import { useAppStore } from '../src/shared/store/appStore';
import { useToastStore } from '../src/shared/store/toastStore';
import { useModalStackStore } from '../src/shared/store/modalStackStore';
import { useConfirmStore } from '../src/shared/store/confirmStore';
import { registerEditorHistoryHandler } from '../src/shared/store/editorCommandSlice';
import { translate } from '../src/shared/i18n/useI18n';
import type { FileTab } from '../src/shared/store/fileTabsSlice';

const HERE = dirname(fileURLToPath(import.meta.url));
const STYLES_ROOT = resolve(HERE, '../src/shared/styles');

type MenuAction = 'open-settings' | 'open-help' | 'undo' | 'redo';

interface MockDesktopHarness {
  emitFullScreen: (next: boolean) => void;
  emitMenuAction: (action: MenuAction) => void;
  setPlatform: (platform: string) => void;
}

function installMockDesktop(
  platform: 'darwin' | 'win32' | 'linux',
  options?: { initialFullScreen?: boolean; resolveMaterialLater?: boolean },
): MockDesktopHarness {
  let fullScreenCb: ((isFullScreen: boolean) => void) | null = null;
  let menuActionCb: ((action: MenuAction) => void) | null = null;
  let currentPlatform: string = platform;

  const system = {
    get platform() {
      return currentPlatform;
    },
    set platform(next: string) {
      currentPlatform = next;
    },
    getLocale: () => 'zh-CN',
    minimize: vi.fn(),
    maximize: vi.fn(),
    close: vi.fn(),
    isMaximized: vi.fn(async () => false),
    isFullScreen: vi.fn(async () => Boolean(options?.initialFullScreen)),
    onFullScreenChanged: vi.fn((cb: (next: boolean) => void) => {
      fullScreenCb = cb;
      return () => {
        if (fullScreenCb === cb) fullScreenCb = null;
      };
    }),
    onMenuAction: vi.fn((cb: (action: MenuAction) => void) => {
      menuActionCb = cb;
      return () => {
        if (menuActionCb === cb) menuActionCb = null;
      };
    }),
    getWindowMaterialState: options?.resolveMaterialLater
      ? vi.fn(() => new Promise(() => {}))
      : vi.fn(async () => ({
          platform: currentPlatform,
          effective: 'none',
          systemReducedTransparency: false,
          options: ['none'],
        })),
    onWindowMaterialChanged: vi.fn(() => () => {}),
    getAppVersion: vi.fn(async () => '0.5.0'),
  };

  (window as unknown as { closureDesktop: unknown }).closureDesktop = {
    system,
    fs: {
      readFile: vi.fn(async () => '# 第一章\n\n星光微明。'),
      writeFile: vi.fn(async () => true),
      wordCount: vi.fn(async () => 42),
    },
    git: {
      gitIsRepo: vi.fn(async () => false),
      gitCurrentBranch: vi.fn(async () => 'main'),
      gitStatusCount: vi.fn(async () => 0),
    },
    agent: {
      onToolEvent: vi.fn(() => () => {}),
    },
    chapter: {
      chapterDerivationStatus: vi.fn(async () => ({ chapters: [] })),
      listStaleChapters: vi.fn(async () => []),
      listEnhancedGoals: vi.fn(async () => []),
      onEnhancedGoalChanged: vi.fn(() => () => {}),
    },
    setting: {
      loadWritingRules: vi.fn(async () => ({})),
      loadProjectWritingRules: vi.fn(async () => ({})),
    },
    settings: {
      loadUserPreferences: vi.fn(async () => ({})),
      saveUserPreferences: vi.fn(async () => {}),
    },
  };

  return {
    emitFullScreen: (next) => fullScreenCb?.(next),
    emitMenuAction: (action) => menuActionCb?.(action),
    setPlatform: (next) => {
      currentPlatform = next;
    },
  };
}

function makeTab(id: string, path: string, content: string): FileTab {
  return {
    id,
    path,
    name: path.split('/').pop() ?? path,
    content,
    savedContent: content,
    kind: 'text',
  };
}

describe('macOS shortcut system, traffic-light chrome & 10-locale parameterization', () => {
  const origAppState = useAppStore.getState();

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    window.localStorage.clear();
    resetWindowMaterialStateForTests();
    __resetScopedHotkeysForTests();
    useToastStore.setState({ toasts: [] });
    useModalStackStore.setState({ entries: [] } as never);
    useConfirmStore.setState({ confirmOpen: false } as never);
    useAppStore.setState(origAppState, true);
    delete document.documentElement.dataset.platform;
    delete document.documentElement.dataset.windowFullscreen;

    if (typeof Element !== 'undefined' && !Element.prototype.scrollIntoView) {
      Element.prototype.scrollIntoView = vi.fn();
    }
    if (typeof Range !== 'undefined') {
      Range.prototype.getClientRects = () =>
        [
          { top: 10, left: 10, right: 110, bottom: 28, width: 100, height: 18, x: 10, y: 10 },
        ] as unknown as DOMRectList;
      Range.prototype.getBoundingClientRect = () =>
        ({
          top: 10,
          left: 10,
          right: 110,
          bottom: 28,
          width: 100,
          height: 18,
          x: 10,
          y: 10,
          toJSON: () => ({}),
        }) as DOMRect;
    }
  });

  afterEach(() => {
    cleanup();
    __resetScopedHotkeysForTests();
    resetWindowMaterialStateForTests();
    delete (window as unknown as { closureDesktop?: unknown }).closureDesktop;
    delete document.documentElement.dataset.platform;
    delete document.documentElement.dataset.windowFullscreen;
  });

  it('evaluates macosShortcuts pure helpers dynamically without top-level caching', () => {
    const harness = installMockDesktop('darwin');
    expect(isMacPlatform()).toBe(true);
    expect(detectIsMac()).toBe(true);
    expect(formatPrimaryModLabel()).toBe('⌘');

    // Primary mod rejects simultaneous Ctrl+Cmd and rejects bare Ctrl on darwin
    expect(isPrimaryMod({ metaKey: true, ctrlKey: false })).toBe(true);
    expect(isPrimaryMod({ metaKey: false, ctrlKey: true })).toBe(false);
    expect(isPrimaryMod({ metaKey: true, ctrlKey: true })).toBe(false);

    // Zoom wheel mod accepts both trackpad pinch (ctrlKey) and mouse Cmd+wheel (metaKey)
    expect(isZoomWheelMod({ ctrlKey: true, metaKey: false })).toBe(true);
    expect(isZoomWheelMod({ ctrlKey: false, metaKey: true })).toBe(true);
    expect(isZoomWheelMod({ ctrlKey: false, metaKey: false })).toBe(false);

    // macOS Option dead-key/symbol outputs, Cyrillic & IME fall back to physical event.code
    expect(matchesKeyCode({ key: '®', code: 'KeyR' }, 'R')).toBe(true);
    expect(matchesKeyCode({ key: 'ƒ', code: 'KeyF' }, 'F')).toBe(true);
    expect(matchesKeyCode({ key: 'Dead', code: 'KeyE' }, 'E')).toBe(true);
    expect(matchesKeyCode({ key: 'я', code: 'KeyZ' }, 'Z')).toBe(true);
    expect(matchesKeyCode({ key: 'а', code: 'KeyF' }, 'F')).toBe(true);
    expect(matchesKeyCode({ key: 'Process', code: 'KeyS' }, 'S')).toBe(true);
    expect(matchesKeyCode({ key: 'F', code: '' }, 'f')).toBe(true);
    expect(matchesKeyCode({ key: 'x', code: 'KeyX' }, 'F')).toBe(false);

    // Non-QWERTY Latin layouts honor printed ASCII letter e.key (never misfiring via physical e.code)
    // German QWERTZ (de-DE): printed Z sits on physical KeyY, printed Y sits on physical KeyZ
    expect(matchesKeyCode({ key: 'z', code: 'KeyY' }, 'Z')).toBe(true);
    expect(matchesKeyCode({ key: 'z', code: 'KeyY' }, 'Y')).toBe(false);
    expect(matchesKeyCode({ key: 'y', code: 'KeyZ' }, 'Y')).toBe(true);
    expect(matchesKeyCode({ key: 'y', code: 'KeyZ' }, 'Z')).toBe(false);
    // French AZERTY (fr-FR): printed Z sits on physical KeyW, printed W sits on physical KeyZ
    expect(matchesKeyCode({ key: 'z', code: 'KeyW' }, 'Z')).toBe(true);
    expect(matchesKeyCode({ key: 'z', code: 'KeyW' }, 'W')).toBe(false);
    expect(matchesKeyCode({ key: 'w', code: 'KeyZ' }, 'W')).toBe(true);
    expect(matchesKeyCode({ key: 'w', code: 'KeyZ' }, 'Z')).toBe(false);

    // Find & Replace on darwin: Cmd+F and Option+Cmd+F (not Cmd+H!)
    expect(
      isFindShortcut({
        metaKey: true,
        ctrlKey: false,
        altKey: false,
        shiftKey: false,
        key: 'f',
        code: 'KeyF',
      }),
    ).toBe(true);
    expect(
      isReplaceShortcut({
        metaKey: true,
        ctrlKey: false,
        altKey: true,
        shiftKey: false,
        key: 'ƒ',
        code: 'KeyF',
      }),
    ).toBe(true);
    expect(
      isReplaceShortcut({
        metaKey: true,
        ctrlKey: false,
        altKey: false,
        shiftKey: false,
        key: 'h',
        code: 'KeyH',
      }),
    ).toBe(false);

    // Tab cycling is strictly Ctrl+Tab on all platforms (never Cmd+Tab)
    expect(isTabCycleShortcut({ ctrlKey: true, metaKey: false, altKey: false, key: 'Tab' })).toBe(
      true,
    );
    expect(isTabCycleShortcut({ ctrlKey: false, metaKey: true, altKey: false, key: 'Tab' })).toBe(
      false,
    );

    // Apple-style tight formatting on darwin
    expect(formatShortcut({ mod: true, key: 'S' })).toBe('⌘S');
    expect(formatShortcut({ mod: true, shift: true, key: 'S' })).toBe('⌘⇧S');
    expect(formatShortcut({ mod: true, alt: true, key: 'F' })).toBe('⌥⌘F');
    expect(formatReplaceShortcut()).toBe('⌥⌘F');
    expect(formatShortcut({ ctrl: true, key: 'Tab' })).toBe('⌃Tab');
    expect(formatShortcut({ ctrl: true, shift: true, key: 'Tab' })).toBe('⌃⇧Tab');
    expect(formatShortcut({ mod: true, shift: true, key: 'P' })).toBe('⌘⇧P');
    expect(formatShortcut({ alt: true, key: 'R' })).toBe('⌥R');
    expect(formatShortcutTokens({ mod: true, shift: true, key: 'P' })).toEqual(['⌘', '⇧', 'P']);

    // Dynamically switch to win32 in the exact same module instance
    harness.setPlatform('win32');
    expect(isMacPlatform()).toBe(false);
    expect(detectIsMac()).toBe(false);
    expect(formatPrimaryModLabel()).toBe('Ctrl');
    expect(isPrimaryMod({ ctrlKey: true, metaKey: false })).toBe(true);
    expect(isPrimaryMod({ ctrlKey: false, metaKey: true })).toBe(false);
    expect(
      isReplaceShortcut({
        ctrlKey: true,
        metaKey: false,
        altKey: false,
        shiftKey: false,
        key: 'h',
        code: 'KeyH',
      }),
    ).toBe(true);
    expect(
      isReplaceShortcut({
        ctrlKey: false,
        metaKey: true,
        altKey: true,
        shiftKey: false,
        key: 'ƒ',
        code: 'KeyF',
      }),
    ).toBe(false);
    expect(formatShortcut({ mod: true, key: 'S' })).toBe('Ctrl+S');
    expect(formatShortcut({ mod: true, shift: true, key: 'S' })).toBe('Ctrl+Shift+S');
    expect(formatReplaceShortcut()).toBe('Ctrl+H');
    expect(formatShortcut({ ctrl: true, key: 'Tab' })).toBe('Ctrl+Tab');
    expect(formatShortcut({ ctrl: true, shift: true, key: 'Tab' })).toBe('Ctrl+Shift+Tab');
    expect(formatShortcut({ mod: true, shift: true, key: 'P' })).toBe('Ctrl+Shift+P');
    expect(formatShortcut({ alt: true, key: 'R' })).toBe('Alt+R');
    expect(formatShortcutTokens({ mod: true, shift: true, key: 'P' })).toEqual([
      'Ctrl',
      'Shift',
      'P',
    ]);
  });

  it('renders TopBar + WindowControls accurately on darwin vs win32 and locks traffic-light CSS contracts', async () => {
    const harness = installMockDesktop('darwin');
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      currentProject: {
        projectId: 'p-mac',
        name: 'Mac测试书',
        path: '/tmp/mac-book',
        type: 'novel',
      } as never,
      activeFilePath: '/tmp/mac-book/ch1.md',
    });

    const { container, rerender } = render(
      <ClosureFluentProvider>
        <TopBar />
      </ClosureFluentProvider>,
    );

    // On darwin: Windows three-button controls are completely absent, traffic-light spacer is present
    expect(container.querySelector('.window-controls')).toBeNull();
    expect(container.querySelector('.topbar-traffic-light-spacer')).not.toBeNull();

    // Verify File & Edit menu shortcuts on darwin (zero ⌘Shift+S, zero ⌘H)
    fireEvent.click(screen.getByRole('button', { name: translate('zh-CN', 'topbar.menuFile') }));
    const saveAllItem = await screen.findByRole('menuitem', {
      name: new RegExp(translate('zh-CN', 'topbar.saveAll')),
    });
    expect(saveAllItem.textContent).toContain('⌘⇧S');
    expect(saveAllItem.textContent).not.toContain('⌘Shift+S');

    fireEvent.click(screen.getByRole('button', { name: translate('zh-CN', 'topbar.menuEdit') }));
    const replaceItem = await screen.findByRole('menuitem', {
      name: new RegExp(translate('zh-CN', 'topbar.replace')),
    });
    expect(replaceItem.textContent).toContain('⌥⌘F');
    expect(replaceItem.textContent).not.toContain('⌘H');

    // Switch dynamically to win32 and re-render
    harness.setPlatform('win32');
    rerender(
      <ClosureFluentProvider>
        <TopBar />
      </ClosureFluentProvider>,
    );
    expect(container.querySelector('.window-controls')).not.toBeNull();
    expect(container.querySelectorAll('.window-control')).toHaveLength(3);
    expect(container.querySelector('.topbar-traffic-light-spacer')).toBeNull();

    // Direct standalone WindowControls check
    const { container: winCtrlContainer } = render(<WindowControls />);
    expect(winCtrlContainer.querySelectorAll('.window-control')).toHaveLength(3);
    harness.setPlatform('darwin');
    const { container: macCtrlContainer } = render(<WindowControls />);
    expect(macCtrlContainer.firstChild).toBeNull();

    // Lock traffic-light spacer, fullscreen collapse, drawer & skip-link avoidance CSS rules
    const topbarCss = readFileSync(resolve(STYLES_ROOT, 'layout/topbar.css'), 'utf8');
    const sidebarCss = readFileSync(resolve(STYLES_ROOT, 'layout/sidebar.css'), 'utf8');
    const globalCss = readFileSync(resolve(STYLES_ROOT, 'global.css'), 'utf8');
    expect(topbarCss).toMatch(/\.topbar-traffic-light-spacer\s*\{[^}]*width:\s*42px/);
    expect(topbarCss).toMatch(
      /html\[data-window-fullscreen="true"\]\s+\.topbar-traffic-light-spacer\s*\{[^}]*display:\s*none/,
    );
    expect(sidebarCss).toContain(
      'html[data-platform="darwin"]:not([data-window-fullscreen="true"]) .workspace-nav-drawer',
    );
    expect(sidebarCss).toContain('top: 38px;');
    expect(globalCss).toContain(
      'html[data-platform="darwin"]:not([data-window-fullscreen="true"]) .skip-link:focus',
    );
  });

  it('syncs data-platform synchronously on first frame, tracks fullscreen, and routes native onMenuAction in ClosureFluentProvider', async () => {
    const harness = installMockDesktop('darwin', {
      initialFullScreen: false,
      resolveMaterialLater: true,
    });

    render(
      <ClosureFluentProvider>
        <div data-testid="child-ok">ok</div>
      </ClosureFluentProvider>,
    );

    // Synchronous first-frame data-platform even though getWindowMaterialState() never resolved yet
    expect(document.documentElement.dataset.platform).toBe('darwin');
    expect(document.documentElement.dataset.windowFullscreen).toBe('false');

    // Live fullscreen transition updates data-window-fullscreen
    act(() => {
      harness.emitFullScreen(true);
    });
    expect(document.documentElement.dataset.windowFullscreen).toBe('true');

    act(() => {
      harness.emitFullScreen(false);
    });
    expect(document.documentElement.dataset.windowFullscreen).toBe('false');

    // Menu action: open-settings & open-help
    expect(useAppStore.getState().settingsDialogOpen).toBe(false);
    act(() => {
      harness.emitMenuAction('open-settings');
    });
    expect(useAppStore.getState().settingsDialogOpen).toBe(true);

    // Close settings before testing undo/redo (modal stack guard)
    act(() => {
      useAppStore.getState().setSettingsDialogOpen(false);
    });

    expect(useAppStore.getState().guideOpen).toBe(false);
    act(() => {
      harness.emitMenuAction('open-help');
    });
    expect(useAppStore.getState().guideOpen).toBe(true);

    // Menu action: undo / redo routes to registered editor handler
    const undoSpy = vi.fn(() => true);
    const redoSpy = vi.fn(() => true);
    const editorHost = document.createElement('div');
    document.body.appendChild(editorHost);
    const unregister = registerEditorHistoryHandler({
      getContainer: () => editorHost,
      undo: undoSpy,
      redo: redoSpy,
    });

    act(() => {
      harness.emitMenuAction('undo');
      harness.emitMenuAction('redo');
    });
    expect(undoSpy).toHaveBeenCalledTimes(1);
    expect(redoSpy).toHaveBeenCalledTimes(1);

    // When focus is inside an unowned native <input>, native execCommand runs and registered editor is NOT hijacked
    const nativeInput = document.createElement('input');
    document.body.appendChild(nativeInput);
    nativeInput.focus();
    const origExec = (document as unknown as { execCommand?: unknown }).execCommand;
    const execSpy = vi.fn(() => true);
    (document as unknown as { execCommand: typeof execSpy }).execCommand = execSpy;
    try {
      act(() => {
        harness.emitMenuAction('undo');
      });
      expect(execSpy).toHaveBeenCalledWith('undo');
      expect(undoSpy).toHaveBeenCalledTimes(1);
    } finally {
      if (origExec !== undefined) {
        (document as unknown as { execCommand: unknown }).execCommand = origExec;
      } else {
        delete (document as unknown as { execCommand?: unknown }).execCommand;
      }
      unregister();
      nativeInput.remove();
      editorHost.remove();
    }
  });

  it('keeps ShortcutsDialog, StatusBar, commandRegistry & atlasMessages dynamic without import-time freeze or malformed symbols', () => {
    const harness = installMockDesktop('darwin');

    // ShortcutsDialog on darwin
    const { unmount: unmountDialog } = render(
      <ClosureFluentProvider>
        <ShortcutsDialog onClose={() => {}} />
      </ClosureFluentProvider>,
    );
    const dialogTextMac = document.body.textContent ?? '';
    expect(dialogTextMac).toContain('⌥⌘F');
    expect(dialogTextMac).toContain('⌃Tab');
    expect(dialogTextMac).toContain('⌃⇧Tab');
    expect(dialogTextMac).toContain('⌘⇧P / ⌘K');
    expect(dialogTextMac).not.toContain('⌘H');
    expect(dialogTextMac).not.toContain('⌘Tab');
    expect(dialogTextMac).not.toContain('⌘Shift+');
    unmountDialog();

    // StatusBar on darwin: no ⌘+⇧+P malformed join!
    const { container: statusMac, unmount: unmountStatusMac } = render(
      <ClosureFluentProvider>
        <StatusBar />
      </ClosureFluentProvider>,
    );
    const paletteBtnMac = statusMac.querySelector('.status-bar-palette') as HTMLElement;
    expect(paletteBtnMac.getAttribute('aria-label')).toContain('⌘⇧P');
    expect(paletteBtnMac.getAttribute('aria-label')).not.toContain('⌘+⇧+P');
    const macKbds = Array.from(statusMac.querySelectorAll('.status-bar-kbd')).map(
      (el) => el.textContent,
    );
    expect(macKbds).toEqual(['⌘', '⇧', 'P']);
    unmountStatusMac();

    // commandRegistry & atlasMessages on darwin
    const noop = () => {};
    const macCmds = buildCommandRegistry({
      t: (k) => k,
      openSettings: noop,
      openAbout: noop,
      checkForUpdate: noop,
      toggleProjectTree: noop,
      toggleBottomPanel: noop,
      newProject: noop,
      openProject: noop,
      saveFile: noop,
      closeFile: noop,
      reopenClosed: noop,
    });
    expect(macCmds.find((c) => c.id === 'save')?.shortcut).toBe('⌘S');
    expect(macCmds.find((c) => c.id === 'reopenClosed')?.shortcut).toBe('⌘⇧T');
    expect(macCmds.find((c) => c.id === 'toggleTree')?.shortcut).toBe('⌘B');
    expect(atlasMessages['zh-CN'].help).toContain('⌘Z');
    expect(atlasMessages['zh-CN'].help).not.toContain('{shortcut}');
    expect(atlasMessages['en-US'].help).toContain('⌘Z');

    // Switch dynamically to win32 in same process — zero import-time freeze!
    harness.setPlatform('win32');

    const { unmount: unmountDialogWin } = render(
      <ClosureFluentProvider>
        <ShortcutsDialog onClose={() => {}} />
      </ClosureFluentProvider>,
    );
    const dialogTextWin = document.body.textContent ?? '';
    expect(dialogTextWin).toContain('Ctrl+H');
    expect(dialogTextWin).toContain('Ctrl+Tab');
    expect(dialogTextWin).toContain('Ctrl+Shift+Tab');
    unmountDialogWin();

    const { container: statusWin } = render(
      <ClosureFluentProvider>
        <StatusBar />
      </ClosureFluentProvider>,
    );
    const paletteBtnWin = statusWin.querySelector('.status-bar-palette') as HTMLElement;
    expect(paletteBtnWin.getAttribute('aria-label')).toContain('Ctrl+Shift+P');
    const winKbds = Array.from(statusWin.querySelectorAll('.status-bar-kbd')).map(
      (el) => el.textContent,
    );
    expect(winKbds).toEqual(['Ctrl', 'Shift', 'P']);

    const winCmds = buildCommandRegistry({
      t: (k) => k,
      openSettings: noop,
      openAbout: noop,
      checkForUpdate: noop,
      toggleProjectTree: noop,
      toggleBottomPanel: noop,
      newProject: noop,
      openProject: noop,
      saveFile: noop,
      closeFile: noop,
      reopenClosed: noop,
    });
    expect(winCmds.find((c) => c.id === 'save')?.shortcut).toBe('Ctrl+S');
    expect(winCmds.find((c) => c.id === 'reopenClosed')?.shortcut).toBe('Ctrl+Shift+T');
    expect(atlasMessages['zh-CN'].help).toContain('Ctrl+Z');
  });

  it('routes useGlobalShortcuts, useScopedHotkey & Toast focus correctly on darwin', () => {
    installMockDesktop('darwin');

    const onSave = vi.fn();
    const onReopen = vi.fn();
    const onNextTab = vi.fn();
    const onPrevTab = vi.fn();
    const onCloseTab = vi.fn();
    const onUndo = vi.fn();

    renderHook(() =>
      useGlobalShortcuts({
        s: onSave,
        w: onCloseTab,
        z: onUndo,
        'Shift+t': onReopen,
        tab: onNextTab,
        'Shift+tab': onPrevTab,
      }),
    );

    // French AZERTY Cmd+Z (key: 'z', code: 'KeyW') fires Undo, NEVER Close Tab (Cmd+W)
    fireEvent.keyDown(window, { key: 'z', code: 'KeyW', metaKey: true });
    expect(onUndo).toHaveBeenCalledTimes(1);
    expect(onCloseTab).not.toHaveBeenCalled();

    // German QWERTZ Cmd+Z (key: 'z', code: 'KeyY') fires Undo
    fireEvent.keyDown(window, { key: 'z', code: 'KeyY', metaKey: true });
    expect(onUndo).toHaveBeenCalledTimes(2);

    // Cmd+S fires; Ctrl+S does NOT fire on darwin
    fireEvent.keyDown(window, { key: 's', code: 'KeyS', ctrlKey: true });
    expect(onSave).not.toHaveBeenCalled();
    fireEvent.keyDown(window, { key: 's', code: 'KeyS', metaKey: true });
    expect(onSave).toHaveBeenCalledTimes(1);

    // Cmd+Shift+T (uppercase T) fires reopen
    fireEvent.keyDown(window, { key: 'T', code: 'KeyT', metaKey: true, shiftKey: true });
    expect(onReopen).toHaveBeenCalledTimes(1);

    // Ctrl+Tab / Ctrl+Shift+Tab cycle tabs; Cmd+Tab is NEVER hijacked
    fireEvent.keyDown(window, { key: 'Tab', code: 'Tab', metaKey: true });
    expect(onNextTab).not.toHaveBeenCalled();
    fireEvent.keyDown(window, { key: 'Tab', code: 'Tab', ctrlKey: true });
    expect(onNextTab).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(window, { key: 'Tab', code: 'Tab', ctrlKey: true, shiftKey: true });
    expect(onPrevTab).toHaveBeenCalledTimes(1);

    // useScopedHotkey supports macOS Option+Letter producing non-ASCII character
    const onAltR = vi.fn();
    const unreg = registerScopedHotkey('Alt+R', onAltR);
    fireEvent.keyDown(window, { key: '®', code: 'KeyR', altKey: true });
    expect(onAltR).toHaveBeenCalledTimes(1);
    unreg();

    // Toast focus shortcut responds to Cmd+Shift+M on darwin
    render(
      <ClosureFluentProvider>
        <Toast />
      </ClosureFluentProvider>,
    );
    act(() => {
      useToastStore.getState().showToast('保存成功', 'success');
    });
    const toastPortal = document.querySelector('[data-closure-toast-portal]') as HTMLElement;
    expect(toastPortal).not.toBeNull();
    fireEvent.keyDown(document.body, { key: 'M', code: 'KeyM', metaKey: true, shiftKey: true });
    expect(toastPortal.textContent).toContain('保存成功');
  });

  it('routes TiptapEditor & CodeEditor Cmd+F / Option+Cmd+F (ignoring Cmd+H) and WritingPage Option+R + tooltips on darwin', async () => {
    installMockDesktop('darwin');

    const projectPath = '/tmp/mac-writing-book';
    const chapterPath = `${projectPath}/chapters/ch_1.md`;
    // Two-step seeding: set currentProject first so projectSubscription resets, then populate project-scoped state.
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      currentProject: {
        projectId: 'p-writing-mac',
        name: '测试小说',
        path: projectPath,
        type: 'novel',
      } as never,
    });
    useAppStore.setState({
      creativeFields: {
        ...useAppStore.getState().creativeFields,
        asset_cards: [{ id: 'loc-1', type: 'location', name: '古钟楼', summary: '城北高塔' }],
      } as never,
      novelChapters: [
        {
          id: 'ch-1',
          title: '第一章 钟声',
          sortOrder: 0,
          status: 'draft',
          sections: [{ id: 'sec-1', sortOrder: 0, contentFile: 'chapters/ch_1.md' }],
        },
      ] as never,
      writingChapterId: 'ch-1',
      writingView: 'manuscript',
      openFiles: [makeTab('tab-ch-1', chapterPath, '# 第一章\n\n古钟楼在雾中矗立。')],
    });

    const codeFile = makeTab('code-mac', `${projectPath}/notes.yaml`, 'hero: lin\n');

    render(
      <ClosureFluentProvider>
        <div data-testid="mac-code">
          <CodeEditor file={codeFile} />
        </div>
        <div data-testid="mac-tiptap">
          <TiptapEditor content="古钟楼正文" format="markdown" editable />
        </div>
      </ClosureFluentProvider>,
    );

    const codePane = screen.getByTestId('mac-code');
    const tiptapPane = screen.getByTestId('mac-tiptap');
    const ta = codePane.querySelector('textarea.code-editor-textarea') as HTMLTextAreaElement;
    await waitFor(() => {
      expect(tiptapPane.querySelector('.tiptap')?.textContent).toContain('古钟楼正文');
    });
    const tiptapWrapper = tiptapPane.querySelector('.tiptap-wrapper') as HTMLElement;

    // Location hints toggle button interpolates ⌘+点击 on darwin
    const hintsBtn = within(tiptapPane).getByTestId('tiptap-location-hints-toggle');
    expect(hintsBtn.getAttribute('title')).toContain('⌘+点击');
    expect(hintsBtn.getAttribute('title')).not.toContain('{mod}');

    // Cmd+H must NOT hijack macOS Hide App in either editor
    fireEvent.keyDown(ta, { key: 'h', code: 'KeyH', metaKey: true });
    fireEvent.keyDown(tiptapWrapper, { key: 'h', code: 'KeyH', metaKey: true });
    expect(within(codePane).queryByRole('search')).toBeNull();
    expect(within(tiptapPane).queryByRole('search')).toBeNull();

    // Cmd+F opens Find bar
    fireEvent.keyDown(ta, { key: 'f', code: 'KeyF', metaKey: true });
    expect(within(codePane).getByRole('search')).toBeInTheDocument();
    expect(within(codePane).queryByPlaceholderText('替换为…')).toBeNull();
    fireEvent.keyDown(within(codePane).getByPlaceholderText('查找…'), { key: 'Escape' });

    // Option+Cmd+F (producing 'ƒ' + code 'KeyF') opens Replace bar in both editors
    fireEvent.keyDown(ta, { key: 'ƒ', code: 'KeyF', metaKey: true, altKey: true });
    expect(within(codePane).getByPlaceholderText('替换为…')).toBeInTheDocument();

    fireEvent.keyDown(tiptapWrapper, { key: 'ƒ', code: 'KeyF', metaKey: true, altKey: true });
    expect(within(tiptapPane).getByPlaceholderText('替换为…')).toBeInTheDocument();

    cleanup();

    // WritingPage: Option+R producing '®' with code 'KeyR' toggles reference drawer
    render(
      <ClosureFluentProvider>
        <WritingPage />
      </ClosureFluentProvider>,
    );
    expect(screen.queryByTestId('writing-reference-drawer')).toBeNull();
    fireEvent.keyDown(window, { key: '®', code: 'KeyR', altKey: true });
    await waitFor(() => {
      expect(screen.getByTestId('writing-reference-drawer')).toBeInTheDocument();
    });
  });

  it('zooms StructurePage canvas on both Cmd+wheel and trackpad Ctrl+wheel on darwin', () => {
    installMockDesktop('darwin');
    const graph: SceneGraph = {
      version: 2,
      lines: [{ id: 'line-main', name: '主线', isMainThread: true }],
      nodes: [
        {
          id: 'node-1',
          title: '雨夜序幕',
          lineTags: ['line-main'],
          presentationOrder: { chapter: 0, slot: 0 },
        } as SceneGraph['nodes'][number],
      ],
      edges: [],
    };
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      currentProject: {
        projectId: 'p-struct-mac',
        name: '结构测试',
        path: '/tmp/struct-mac',
        type: 'novel',
      } as never,
    });
    useAppStore.setState({
      creativeFields: {
        ...useAppStore.getState().creativeFields,
        scene_graph: graph,
      } as never,
      structureOrder: 'chapter',
      canvasZoom: 1,
    });

    const { container } = render(
      <ClosureFluentProvider>
        <StructurePage />
      </ClosureFluentProvider>,
    );
    const scrollEl = container.querySelector('.structure-page') as HTMLElement;
    expect(scrollEl).not.toBeNull();

    // External mouse Cmd+wheel zooms in
    fireEvent.wheel(scrollEl, { deltaY: -100, metaKey: true });
    const afterCmdZoom = useAppStore.getState().canvasZoom;
    expect(afterCmdZoom).toBeGreaterThan(1);

    // Trackpad pinch (ctrlKey+wheel) zooms back out
    fireEvent.wheel(scrollEl, { deltaY: 100, ctrlKey: true });
    expect(useAppStore.getState().canvasZoom).toBeLessThan(afterCmdZoom);
  });

  it('routes macOS native menu onMenuAction("undo" | "redo") to OutlineEditor (flush + OUTLINE_UNDO_SCOPE) while isolating modals, sandbox, native <textarea>, and nested TiptapEditor', async () => {
    const harness = installMockDesktop('darwin');
    resetActivePhaseTracking();

    const undoFieldMock = vi.fn();
    const redoFieldMock = vi.fn();
    const updateFieldMock = vi.fn((field: string, data: unknown) => {
      useAppStore.setState(
        (s) => ({ creativeFields: { ...s.creativeFields, [field]: data } }) as never,
      );
    });

    const projectPath = '/tmp/mac-outline-undo';
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      currentProject: {
        projectId: 'p-outline-mac',
        name: '大纲撤销测试',
        path: projectPath,
        type: 'novel',
      } as never,
    });
    useAppStore.setState({
      projectDocumentHydrated: true,
      creativeFields: {
        outline: {
          story_type: '悬疑',
          phases: [{ id: 'p1', title: '第一卷' }],
          characters: '主角初始草稿',
        },
        episode_outlines: [],
      },
      fieldMetadata: {},
      fieldUndoStack: [{ field: 'outline', data: { story_type: '旧类型', phases: [] } }],
      fieldRedoStack: [{ field: 'outline', data: { story_type: '新类型', phases: [] } }],
      outlineView: {
        selectedPhaseId: null,
        detailOpen: false,
        draftsOpen: { characters: true, arc: false, pacing: false },
        viewMode: 'grid',
      },
      outlineViewHydratedPath: projectPath,
      viewMode: 'grid',
      inspectorTarget: null,
      outlineFocusTarget: null,
      outlineJumpTarget: null,
      updateField: updateFieldMock,
      undoField: undoFieldMock,
      redoField: redoFieldMock,
    } as never);

    const { container } = render(
      <ClosureFluentProvider>
        <OutlineEditor />
      </ClosureFluentProvider>,
    );

    const storyTypeTextarea = container.querySelector(
      '#outline-core-story-type',
    ) as HTMLTextAreaElement;
    expect(storyTypeTextarea).not.toBeNull();

    // 1. Debounced edit + blur -> macOS native Cmd+Z flushes pending draft AND invokes scoped undoField(OUTLINE_UNDO_SCOPE)
    fireEvent.change(storyTypeTextarea, { target: { value: '悬疑·未落盘草稿' } });
    storyTypeTextarea.blur();
    expect(updateFieldMock).not.toHaveBeenCalled();

    act(() => {
      harness.emitMenuAction('undo');
    });
    expect(updateFieldMock).toHaveBeenCalledWith(
      'outline',
      expect.objectContaining({ story_type: '悬疑·未落盘草稿' }),
    );
    expect(undoFieldMock).toHaveBeenCalledTimes(1);
    expect(undoFieldMock).toHaveBeenCalledWith(OUTLINE_UNDO_SCOPE);

    // 2. macOS native Shift+Cmd+Z invokes scoped redoField(OUTLINE_UNDO_SCOPE)
    act(() => {
      harness.emitMenuAction('redo');
    });
    expect(redoFieldMock).toHaveBeenCalledTimes(1);
    expect(redoFieldMock).toHaveBeenCalledWith(OUTLINE_UNDO_SCOPE);

    // 3. When a modal is open, macOS native undo/redo is blocked and neither flushes nor mutates outline
    updateFieldMock.mockClear();
    undoFieldMock.mockClear();
    redoFieldMock.mockClear();
    act(() => {
      useModalStackStore.getState().pushModal({ id: 'mac-outline-modal', priority: 'dialog' });
    });
    act(() => {
      harness.emitMenuAction('undo');
      harness.emitMenuAction('redo');
    });
    expect(updateFieldMock).not.toHaveBeenCalled();
    expect(undoFieldMock).not.toHaveBeenCalled();
    expect(redoFieldMock).not.toHaveBeenCalled();
    act(() => {
      useModalStackStore.getState().removeModal('mac-outline-modal');
    });

    // 4. Native <textarea> focus inside OutlineEditor yields to native execCommand (never triggers scoped outline undo)
    const origExec = (document as unknown as { execCommand?: unknown }).execCommand;
    const execSpy = vi.fn(() => true);
    (document as unknown as { execCommand: typeof execSpy }).execCommand = execSpy;
    try {
      storyTypeTextarea.focus();
      act(() => {
        harness.emitMenuAction('undo');
      });
      expect(execSpy).toHaveBeenCalledWith('undo');
      expect(undoFieldMock).not.toHaveBeenCalled();
      storyTypeTextarea.blur();

      // 5. Focused nested TiptapEditor inside OutlineEditor owns undo (innermost handler wins over outer OutlineEditor)
      const nestedTiptap = await waitFor(() => {
        const el = container.querySelector('.outline-drafts .tiptap') as HTMLElement | null;
        expect(el).not.toBeNull();
        return el!;
      });
      execSpy.mockClear();
      nestedTiptap.focus();
      act(() => {
        harness.emitMenuAction('undo');
      });
      expect(undoFieldMock).not.toHaveBeenCalled();
      expect(execSpy).not.toHaveBeenCalled();
      nestedTiptap.blur();

      // 6. Empty outline undo stack (with unrelated field entry on stack) must NOT leak to unscoped global undoField()
      act(() => {
        useAppStore.setState({
          fieldUndoStack: [{ field: 'characters', data: [] }],
        } as never);
      });
      act(() => {
        harness.emitMenuAction('undo');
      });
      expect(undoFieldMock).not.toHaveBeenCalled();

      // 7. Sandbox showcase blocks outline undo without falling through to global undoField()
      act(() => {
        useAppStore.setState({
          currentProject: {
            projectId: 'p-outline-mac',
            name: '大纲撤销测试',
            path: projectPath,
            type: 'novel',
            isSandboxShowcase: true,
          } as never,
          fieldUndoStack: [{ field: 'outline', data: { phases: [] } }],
        } as never);
      });
      act(() => {
        harness.emitMenuAction('undo');
      });
      expect(undoFieldMock).not.toHaveBeenCalled();
    } finally {
      if (origExec !== undefined) {
        (document as unknown as { execCommand: unknown }).execCommand = origExec;
      } else {
        delete (document as unknown as { execCommand?: unknown }).execCommand;
      }
    }
  });

  it('routes macOS native menu onMenuAction("undo" | "redo") to AtlasEditor canvas history while isolating modals, empty-stack leakage, native inputs, and clean unmount', async () => {
    const harness = installMockDesktop('darwin');
    const canvasContextDescriptor = Object.getOwnPropertyDescriptor(
      HTMLCanvasElement.prototype,
      'getContext',
    )!;
    Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', {
      configurable: true,
      value: () => null,
    });

    const origExec = (document as unknown as { execCommand?: unknown }).execCommand;
    const execSpy = vi.fn(() => true);
    (document as unknown as { execCommand: typeof execSpy }).execCommand = execSpy;

    try {
      const projectId = 'p-atlas-mac-undo';
      const initialWorkspace = sharedUiWorkspace(projectId);
      const chain = sharedUiChain(initialWorkspace);
      const movedHall = {
        ...initialWorkspace.objects.hall!,
        geometry: { type: 'point' as const, point: { x: 42, y: 24 } },
      };
      const editOutcome = await chain.port.edit(
        commandForDeltas(
          initialWorkspace,
          [{ op: 'put', collection: 'objects', id: 'hall', value: movedHall }],
          'op-mac-atlas-move-1',
          'author-mac',
          'design_revision',
        ),
        new AbortController().signal,
      );
      expect(editOutcome.status).toBe('settled');

      const portUndoSpy = vi.spyOn(chain.port, 'undo');
      const portRedoSpy = vi.spyOn(chain.port, 'redo');
      const storeUndoSpy = vi.fn();
      const storeRedoSpy = vi.fn();

      useAppStore.setState({
        resolvedLocale: 'zh-CN',
        currentProject: {
          projectId,
          name: '地图撤销测试',
          path: '/tmp/mac-atlas-undo',
          type: 'novel',
        } as never,
      });
      useAppStore.setState({
        fieldUndoStack: [{ field: 'characters', data: [] }],
        fieldRedoStack: [{ field: 'characters', data: [] }],
        undoField: storeUndoSpy,
        redoField: storeRedoSpy,
      } as never);

      const { container, unmount } = render(
        <ClosureFluentProvider>
          <AtlasEditor
            projectId={projectId}
            projectEpoch={1}
            actorId="author-mac"
            port={chain.port}
            locale="zh-CN"
          />
        </ClosureFluentProvider>,
      );

      await waitFor(() => {
        expect(container.querySelector('.atlas-editor')).not.toBeNull();
      });

      // 1. With modal open, native menu undo must NOT fire Atlas undo or global store undo
      act(() => {
        useModalStackStore.getState().pushModal({ id: 'mac-atlas-modal', priority: 'dialog' });
      });
      act(() => {
        harness.emitMenuAction('undo');
      });
      expect(portUndoSpy).not.toHaveBeenCalled();
      expect(storeUndoSpy).not.toHaveBeenCalled();
      act(() => {
        useModalStackStore.getState().removeModal('mac-atlas-modal');
      });

      // 2. Native <input> focused inside AtlasEditor yields to execCommand without triggering Atlas undo
      const atlasInput = document.createElement('input');
      container.querySelector('.atlas-editor')!.appendChild(atlasInput);
      atlasInput.focus();
      act(() => {
        harness.emitMenuAction('undo');
      });
      expect(execSpy).toHaveBeenCalledWith('undo');
      expect(portUndoSpy).not.toHaveBeenCalled();
      atlasInput.blur();
      atlasInput.remove();

      // 3. macOS native Cmd+Z invokes AtlasEditor port.undo with exact operationId (never touches unrelated store.undoField)
      act(() => {
        harness.emitMenuAction('undo');
      });
      await waitFor(() => {
        expect(portUndoSpy).toHaveBeenCalledTimes(1);
      });
      expect(portUndoSpy.mock.calls[0]?.[0]).toBe('op-mac-atlas-move-1');
      expect(storeUndoSpy).not.toHaveBeenCalled();

      // Wait until undo settles and workspace has no more undoTarget (only redoTarget)
      await waitFor(() => {
        const undoBtn = screen.getByRole('button', { name: atlasMessages['zh-CN'].undo });
        expect(undoBtn).toBeDisabled();
      });

      // 4. With empty Atlas undo stack, native Cmd+Z must NOT leak into unrelated store.undoField()
      act(() => {
        harness.emitMenuAction('undo');
      });
      expect(portUndoSpy).toHaveBeenCalledTimes(1);
      expect(storeUndoSpy).not.toHaveBeenCalled();

      // 5. macOS native Shift+Cmd+Z invokes AtlasEditor port.redo (never touches store.redoField)
      act(() => {
        harness.emitMenuAction('redo');
      });
      await waitFor(() => {
        expect(portRedoSpy).toHaveBeenCalledTimes(1);
      });
      expect(storeRedoSpy).not.toHaveBeenCalled();

      // 6. After AtlasEditor unmounts, handler is unregistered cleanly and global store undo resumes
      unmount();
      render(
        <ClosureFluentProvider>
          <div data-testid="post-atlas-host" />
        </ClosureFluentProvider>,
      );
      act(() => {
        harness.emitMenuAction('undo');
      });
      expect(storeUndoSpy).toHaveBeenCalledTimes(1);
    } finally {
      Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', canvasContextDescriptor);
      if (origExec !== undefined) {
        (document as unknown as { execCommand: unknown }).execCommand = origExec;
      } else {
        delete (document as unknown as { execCommand?: unknown }).execCommand;
      }
    }
  });
});
