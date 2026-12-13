import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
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
import { useAppStore } from '../src/shared/store/appStore';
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

beforeEach(() => {
  vi.clearAllMocks();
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
});
