import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useRef, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * F2 审查修复片 A（09-27 closure-code-review）回归锁：
 *
 * - CR-2：命令面板文件模式的加载失败残留（旧 fileError）在切回命令模式时
 *   遮蔽整个命令列表——列表加载失败的 early-return 漏清理错误态。修复后两
 *   类失败分轨（listError 遮蔽列表 / openError 不遮蔽），且模式切换/关闭时
 *   必须清空，命令模式永远可见命令。
 * - CR-13：面板打开文件失败（readPaletteFile 空返回 = 文件已失效）曾是静默
 *   no-op。按总方案 §9 失败契约给出内联 role=alert 反馈，面板保持打开、
 *   其余条目仍可继续选择；陈旧竞态（请求已被取代）仍静默丢弃。
 * - CR-18：listbox 补 roving focus 语义——焦点保持在输入框（combobox 模式），
 *   aria-activedescendant 随方向键指向活跃项，选项 id 与 aria-controls 配套。
 */

const api = vi.hoisted(() => ({
  readDirectory: vi.fn(),
  readFile: vi.fn(),
  readFileBinary: vi.fn(),
}));
vi.mock('../src/shared/api/filesystem', () => api);

import { CommandPalette } from '../src/features/command-palette/CommandPalette';
import {
  PALETTE_MOTION_FALLBACK_MS,
  useCommandPaletteLifecycle,
} from '../src/features/command-palette/useCommandPaletteLifecycle';
import { useGlobalShortcuts } from '../src/shared/hooks/useGlobalShortcuts';
import { useAppStore } from '../src/shared/store/appStore';
import { closeSourceUpdatesIfOpen } from '../src/shared/store/domainActiveRunRegistry';
import { openSourceUpdatesLazy } from '../src/shared/store/openSourceUpdatesLazy';
import { useSourceUpdatesStore } from '../src/shared/store/sourceUpdatesStore';
import { useModalStackStore } from '../src/shared/store/modalStackStore';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';

const openFile = vi.fn();

function pending<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function renderPalette() {
  return render(
    <ClosureFluentProvider>
      <CommandPalette />
    </ClosureFluentProvider>,
  );
}

function PaletteLifecycleHarness({ onOpen }: { onOpen?: () => void }) {
  const [open, setOpen] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  useCommandPaletteLifecycle({
    open,
    mode: 'commands',
    onClose: () => setOpen(false),
    inputRef,
  });
  useGlobalShortcuts({
    'Shift+p': () => {
      if (open) setOpen(false);
      else {
        onOpen?.();
        setOpen(true);
      }
    },
  });
  return (
    <div>
      <button type="button" data-testid="palette-trigger" onClick={() => setOpen(true)}>
        Open
      </button>
      <button type="button" data-testid="outside-btn">
        Outside
      </button>
      {open && (
        <div className="cmd-palette" role="dialog" aria-modal="true" data-testid="palette-surface">
          <input ref={inputRef} data-testid="palette-input" />
        </div>
      )}
    </div>
  );
}

function RealCommandPaletteHarness() {
  useGlobalShortcuts({
    'Shift+p': () => {
      const s = useAppStore.getState();
      if (s.paletteOpen && s.paletteMode === 'commands') s.closePalette();
      else s.openPalette('commands');
    },
  });
  return (
    <ClosureFluentProvider>
      <button type="button" data-testid="real-palette-trigger">
        Open Palette Trigger
      </button>
      <CommandPalette />
    </ClosureFluentProvider>
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  useModalStackStore.setState({ entries: [] });
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  useAppStore.setState({
    resolvedLocale: 'en-US',
    currentProject: { projectId: 'p1', name: 'Novel', path: '/novel', type: 'novel' },
    paletteOpen: true,
    paletteMode: 'files',
    openFile,
  } as never);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('command palette file mode failures and listbox semantics', () => {
  it('CR-2: a files-mode load failure must not mask the command list after switching to command mode', async () => {
    api.readDirectory.mockRejectedValue(new Error('boom'));
    renderPalette();
    expect(await screen.findByRole('alert')).toHaveTextContent('boom');
    expect(screen.queryByRole('option', { name: 'Settings' })).toBeNull();

    act(() => useAppStore.setState({ paletteMode: 'commands' }));

    await waitFor(() =>
      expect(screen.getByRole('option', { name: 'Settings' })).toBeInTheDocument(),
    );
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('CR-13: opening a file that reads back null shows inline feedback, keeps the palette and the list usable', async () => {
    api.readDirectory.mockResolvedValue([
      { name: 'one.md', path: '/chapters/one.md', isDir: false },
      { name: 'two.md', path: '/chapters/two.md', isDir: false },
    ]);
    api.readFile.mockResolvedValue(null);
    renderPalette();
    fireEvent.click(await screen.findByRole('option', { name: /chapters\/one\.md/ }));

    expect(await screen.findByRole('alert')).toHaveTextContent(/Could not open this file/);
    expect(openFile).not.toHaveBeenCalled();
    // 失败不留死局：列表仍可浏览，换一个文件仍可打开
    expect(screen.getByRole('option', { name: /chapters\/two\.md/ })).toBeInTheDocument();
  });

  it('CR-13: a superseded open request stays silent (stale async resolves are dropped)', async () => {
    api.readDirectory.mockResolvedValue([
      { name: 'one.md', path: '/chapters/one.md', isDir: false },
    ]);
    const read = pending<string | null>();
    api.readFile.mockReturnValue(read.promise);
    renderPalette();
    const option = await screen.findByRole('option', { name: /chapters\/one\.md/ });
    fireEvent.click(option);
    // 打开在途时项目被切换：陈旧请求不得把失败投影到新项目面板
    act(() =>
      useAppStore.setState({
        currentProject: { projectId: 'p2', name: 'Other', path: '/other', type: 'novel' },
      } as never),
    );
    await act(async () => read.resolve(null));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(openFile).not.toHaveBeenCalled();
  });

  it('CR-18: the input is a combobox whose aria-activedescendant follows arrow-key selection', async () => {
    api.readDirectory.mockResolvedValue([
      { name: 'one.md', path: '/chapters/one.md', isDir: false },
      { name: 'two.md', path: '/chapters/two.md', isDir: false },
    ]);
    renderPalette();
    const combobox = await screen.findByRole('combobox');
    expect(combobox).toHaveAttribute('aria-controls', 'cmd-palette-listbox');

    // The input is present while the asynchronous file list is still loading.
    const optionIds = (await screen.findAllByRole('option')).map((option) => option.id);
    expect(optionIds).toEqual(['cmd-palette-option-0', 'cmd-palette-option-1']);
    expect(combobox).toHaveAttribute('aria-activedescendant', 'cmd-palette-option-0');

    // 等被动 effect 结算（entries.length 变化会触发 selectedIdx 归零的 reset effect），
    // 否则按键后的归零 effect 会覆盖方向键的选择——真实使用中人手按键远晚于此。
    await act(async () => {});
    // 真实应用中输入框带 autoFocus 持有焦点；测试里显式 focus 等价复现。
    (combobox as HTMLElement).focus();
    fireEvent.keyDown(combobox, { key: 'ArrowDown' });
    await waitFor(() =>
      expect(combobox).toHaveAttribute('aria-activedescendant', 'cmd-palette-option-1'),
    );
    fireEvent.keyDown(combobox, { key: 'ArrowUp' });
    await waitFor(() =>
      expect(combobox).toHaveAttribute('aria-activedescendant', 'cmd-palette-option-0'),
    );
  });

  it('WP-9: renders localized wizard & showcase tour commands without raw dot-keys, keeps focus on combobox (options tabIndex=-1), and switches modes via header toggle or > prefix', async () => {
    api.readDirectory.mockResolvedValue([
      { name: 'one.md', path: '/chapters/one.md', isDir: false },
    ]);
    useAppStore.setState({ resolvedLocale: 'zh-CN', paletteMode: 'commands' } as never);
    renderPalette();

    const combobox = await screen.findByRole('combobox');
    (combobox as HTMLElement).focus();

    expect(await screen.findByRole('option', { name: '重新打开首启配置向导' })).toBeInTheDocument();
    expect(
      screen.getByRole('option', { name: '打开《魔法少女米浴》实景导览' }),
    ).toBeInTheDocument();
    expect(screen.queryByText('guide.v2.reopenWizard')).toBeNull();
    expect(screen.queryByText('guide.v2.openShowcaseTour')).toBeNull();

    const options = screen.getAllByRole('option');
    expect(options.length).toBeGreaterThan(2);
    for (const option of options) {
      expect(option).toHaveAttribute('tabindex', '-1');
    }
    const mouseDownEvt = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    options[0]!.dispatchEvent(mouseDownEvt);
    expect(mouseDownEvt.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(combobox);

    // Switch to en-US and verify English labels without raw dot-keys
    act(() => useAppStore.setState({ resolvedLocale: 'en-US' } as never));
    expect(
      await screen.findByRole('option', { name: 'Reopen first-launch setup wizard' }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('option', { name: 'Open Magical Girl Rice Shower Live Tour' }),
    ).toBeInTheDocument();

    // One-click header mode switch: Commands -> Files -> >prefix back to Commands
    fireEvent.click(screen.getByTestId('cmd-palette-mode-files'));
    expect(useAppStore.getState().paletteMode).toBe('files');
    expect(await screen.findByRole('option', { name: /chapters\/one\.md/ })).toBeInTheDocument();

    fireEvent.change(combobox, { target: { value: '>settings' } });
    await waitFor(() => expect(useAppStore.getState().paletteMode).toBe('commands'));
    expect(await screen.findByRole('option', { name: 'Settings' })).toBeInTheDocument();
  });

  // Migrated from wave1ShellChromeFixes.test.tsx (P0-5): Escape outside input, focus restore, ModalStack clear, 3x Ctrl+Shift+P loops.
  it('P0-5: CommandPalette closes on Escape outside input, restores focus, and toggles on 3x Ctrl+Shift+P', () => {
    render(<PaletteLifecycleHarness />);
    const trigger = screen.getByTestId('palette-trigger');
    const outside = screen.getByTestId('outside-btn');
    trigger.focus();
    fireEvent.click(trigger);
    expect(screen.getByTestId('palette-surface')).toBeInTheDocument();

    outside.focus();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('palette-surface')).not.toBeInTheDocument();
    expect(document.activeElement).toBe(trigger);

    fireEvent.keyDown(window, { key: 'P', ctrlKey: true, shiftKey: true });
    expect(screen.getByTestId('palette-surface')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'P', ctrlKey: true, shiftKey: true });
    expect(screen.queryByTestId('palette-surface')).not.toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'P', ctrlKey: true, shiftKey: true });
    expect(screen.getByTestId('palette-surface')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('palette-surface')).not.toBeInTheDocument();
    expect(useModalStackStore.getState().entries).toHaveLength(0);
  });

  it('P0-5: real <CommandPalette /> unmounts surface & backdrop across 3x Ctrl+Shift+P -> Escape loops in hidden document and restores trigger focus', () => {
    const hiddenDesc = Object.getOwnPropertyDescriptor(document, 'hidden');
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      currentProject: null,
      paletteOpen: false,
      paletteMode: 'commands',
      settingsDialogOpen: false,
      newProjectDialogOpen: false,
      exportDialogOpen: false,
      guideOpen: false,
    });
    try {
      render(<RealCommandPaletteHarness />);
      const trigger = screen.getByTestId('real-palette-trigger');
      trigger.focus();
      expect(document.activeElement).toBe(trigger);

      for (let round = 0; round < 3; round++) {
        fireEvent.keyDown(window, { key: 'P', ctrlKey: true, shiftKey: true });
        expect(document.querySelectorAll('.cmd-palette')).toHaveLength(1);
        expect(document.querySelectorAll('.cmd-palette-backdrop')).toHaveLength(1);
        expect(document.querySelector<HTMLElement>('.cmd-palette')?.style.opacity).not.toBe('0');

        fireEvent.keyDown(window, { key: 'Escape' });
        expect(document.querySelectorAll('.cmd-palette')).toHaveLength(0);
        expect(document.querySelectorAll('.cmd-palette-backdrop')).toHaveLength(0);
        expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(0);
        expect(document.activeElement).toBe(trigger);
        expect(useModalStackStore.getState().entries).toHaveLength(0);
      }
    } finally {
      if (hiddenDesc) Object.defineProperty(document, 'hidden', hiddenDesc);
      else delete (document as unknown as { hidden?: boolean }).hidden;
    }
  });

  it('P0-5: real <CommandPalette /> forces stalled WAAPI enter/exit animations to finish in visible document across 3x Ctrl+Shift+P -> Escape loops', async () => {
    vi.useFakeTimers();
    const hiddenDesc = Object.getOwnPropertyDescriptor(document, 'hidden');
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
    const activeAnims = new WeakMap<Element, Set<Animation>>();
    const origAnimate = Element.prototype.animate;
    const origGetAnimations = Element.prototype.getAnimations;
    const finishSpy = vi.fn();

    Element.prototype.animate = function mockStalledAnimate() {
      let set = activeAnims.get(this);
      if (!set) {
        set = new Set();
        activeAnims.set(this, set);
      }
      const anim: Partial<Animation> = {
        playState: 'running',
        pending: false,
        onfinish: null,
        oncancel: null,
        persist() {},
        finish() {
          finishSpy();
          if (this.playState === 'finished') return;
          (this as { playState: AnimationPlayState }).playState = 'finished';
          set?.delete(this as Animation);
          this.onfinish?.call(this as Animation, {} as AnimationPlaybackEvent);
        },
        cancel() {
          (this as { playState: AnimationPlayState }).playState = 'idle';
          set?.delete(this as Animation);
          this.oncancel?.call(this as Animation, {} as AnimationPlaybackEvent);
        },
      };
      set.add(anim as Animation);
      return anim as Animation;
    };
    Element.prototype.getAnimations = function mockGetAnimations() {
      return [...(activeAnims.get(this) ?? [])];
    };

    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      currentProject: null,
      paletteOpen: false,
      paletteMode: 'commands',
      settingsDialogOpen: false,
      newProjectDialogOpen: false,
      exportDialogOpen: false,
      guideOpen: false,
    });

    try {
      render(<RealCommandPaletteHarness />);
      const trigger = screen.getByTestId('real-palette-trigger');
      trigger.focus();

      for (let round = 0; round < 3; round++) {
        act(() => {
          fireEvent.keyDown(window, { key: 'P', ctrlKey: true, shiftKey: true });
        });
        expect(document.querySelectorAll('.cmd-palette')).toHaveLength(1);
        await act(async () => {
          vi.advanceTimersByTime(PALETTE_MOTION_FALLBACK_MS + 10);
          await Promise.resolve();
        });
        expect(document.querySelectorAll('.cmd-palette')).toHaveLength(1);

        act(() => {
          fireEvent.keyDown(window, { key: 'Escape' });
        });
        await act(async () => {
          vi.advanceTimersByTime(PALETTE_MOTION_FALLBACK_MS + 10);
          await Promise.resolve();
          await Promise.resolve();
        });
        expect(document.querySelectorAll('.cmd-palette')).toHaveLength(0);
        expect(document.querySelectorAll('.cmd-palette-backdrop')).toHaveLength(0);
        expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(0);
        expect(document.activeElement).toBe(trigger);
        expect(useModalStackStore.getState().entries).toHaveLength(0);
      }
      expect(finishSpy).toHaveBeenCalled();
    } finally {
      Element.prototype.animate = origAnimate;
      Element.prototype.getAnimations = origGetAnimations;
      if (hiddenDesc) Object.defineProperty(document, 'hidden', hiddenDesc);
      else delete (document as unknown as { hidden?: boolean }).hidden;
      vi.useRealTimers();
    }
  });

  it('registers sourceUpdates command only when a project is open and opens batch source updates on writing page', async () => {
    const showSpy = vi.spyOn(useSourceUpdatesStore.getState(), 'showSourceUpdates');
    const prevPage = useAppStore.getState().activePage;
    const prevProject = useAppStore.getState().currentProject;
    const prevGuard = useAppStore.getState().guardStaleChapterLeave;
    const prevMode = useSourceUpdatesStore.getState().sourceUpdatesMode;

    try {
      // Closed when no project
      useAppStore.setState({
        resolvedLocale: 'zh-CN',
        currentProject: null,
        paletteOpen: true,
        paletteMode: 'commands',
      });
      const noProj = renderPalette();
      fireEvent.change(screen.getByRole('combobox'), { target: { value: '作品资料' } });
      expect(screen.queryByRole('option', { name: '作品资料' })).toBeNull();
      noProj.unmount();

      // Open when project active
      useAppStore.setState({
        resolvedLocale: 'zh-CN',
        currentProject: {
          id: 'proj-1',
          name: 'Demo',
          path: '/tmp/demo',
          createdAt: 0,
          updatedAt: 0,
        } as ReturnType<typeof useAppStore.getState>['currentProject'],
        activePage: 'outline',
        paletteOpen: true,
        paletteMode: 'commands',
        guardStaleChapterLeave: undefined as unknown as typeof prevGuard,
      });
      renderPalette();
      fireEvent.change(screen.getByRole('combobox'), { target: { value: '作品资料' } });
      const opt = screen.getByRole('option', { name: '作品资料' });
      fireEvent.click(opt);

      expect(useAppStore.getState().activePage).toBe('writing');
      await waitFor(() => {
        expect(showSpy).toHaveBeenCalledWith('batch', undefined);
        expect(useSourceUpdatesStore.getState().sourceUpdatesMode).toBe('batch');
      });
    } finally {
      showSpy.mockRestore();
      useSourceUpdatesStore.setState({ sourceUpdatesMode: prevMode });
      useAppStore.setState({
        activePage: prevPage,
        currentProject: prevProject,
        guardStaleChapterLeave: prevGuard,
        paletteOpen: false,
      });
    }
  });

  it('cancels an in-flight lazy sourceUpdates open when closed or projectOpenEpoch advances', async () => {
    const showSpy = vi.spyOn(useSourceUpdatesStore.getState(), 'showSourceUpdates');
    const prevPage = useAppStore.getState().activePage;
    const prevProject = useAppStore.getState().currentProject;
    const prevEpoch = useAppStore.getState().projectOpenEpoch;
    const prevMode = useSourceUpdatesStore.getState().sourceUpdatesMode;

    try {
      useSourceUpdatesStore.setState({ sourceUpdatesMode: 'closed' });
      useAppStore.setState({
        currentProject: {
          id: 'proj-1',
          name: 'Demo',
          path: '/tmp/demo',
          createdAt: 0,
          updatedAt: 0,
        } as ReturnType<typeof useAppStore.getState>['currentProject'],
        activePage: 'writing',
        mainView: 'page',
        projectOpenEpoch: 10,
      });

      openSourceUpdatesLazy('batch');
      closeSourceUpdatesIfOpen();
      await new Promise((r) => setTimeout(r, 0));
      expect(showSpy).not.toHaveBeenCalled();
      expect(useSourceUpdatesStore.getState().sourceUpdatesMode).toBe('closed');

      openSourceUpdatesLazy('batch');
      useAppStore.setState({ projectOpenEpoch: 11 });
      await new Promise((r) => setTimeout(r, 0));
      expect(showSpy).not.toHaveBeenCalled();
      expect(useSourceUpdatesStore.getState().sourceUpdatesMode).toBe('closed');
    } finally {
      showSpy.mockRestore();
      useSourceUpdatesStore.setState({ sourceUpdatesMode: prevMode });
      useAppStore.setState({
        activePage: prevPage,
        currentProject: prevProject,
        projectOpenEpoch: prevEpoch,
      });
    }
  });
});
