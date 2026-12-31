import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FindReplaceBar, type FindReplaceAdapter } from '../src/features/editor/FindReplaceBar';
import { FileTabBar } from '../src/features/editor/FileTabBar';
import { EditorStatusBar } from '../src/features/editor/file-editor/EditorStatusBar';
import { MarkdownEditor } from '../src/features/editor/file-editor/MarkdownEditor';
import { useAppStore } from '../src/shared/store/appStore';

afterEach(() => {
  cleanup();
});

beforeEach(() => {
  useAppStore.setState({
    resolvedLocale: 'zh-CN',
    openFiles: [],
    activeFilePath: null,
    splitDirection: 'none',
    pinnedPaths: new Set(),
    recentlyClosed: [],
    pendingCloseConfirm: null,
    dailyWordGoal: 0,
  });
});

describe('WP-4 FindReplaceBar, FileTabBar, EditorStatusBar & MarkdownEditor Overhaul', () => {
  it('renders FindReplaceBar with localized labels, zero raw findReplace.* keys, and Fluent controls', () => {
    const adapter: FindReplaceAdapter = {
      getText: () => '雨夜追凶，残烛映雪；雨夜再临。',
      highlight: vi.fn(),
      replaceOne: vi.fn(),
      replaceAll: vi.fn(),
    };
    const onClose = vi.fn();

    const { container, rerender } = render(
      <FindReplaceBar adapter={adapter} onClose={onClose} initialMode="find" />,
    );

    // Must NEVER leak raw key `findReplace.toggleReplace`
    expect(container.innerHTML).not.toContain('findReplace.');
    const toggleBtn = screen.getByTestId('find-replace-toggle-expand');
    expect(toggleBtn.getAttribute('aria-label')).toBe('展开或收起替换栏');
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('false');

    const findInput = screen.getByPlaceholderText('查找…');
    expect(findInput.closest('.fui-Input')).not.toBeNull();
    fireEvent.change(findInput, { target: { value: '雨夜' } });
    expect(screen.getByText('1/2')).toBeInTheDocument();

    fireEvent.click(screen.getByLabelText('下一个匹配 (Enter)'));
    expect(screen.getByText('2/2')).toBeInTheDocument();

    // Expand replace row
    fireEvent.click(toggleBtn);
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('true');
    const replaceInput = screen.getByPlaceholderText('替换为…');
    fireEvent.change(replaceInput, { target: { value: '晴夜' } });
    fireEvent.click(screen.getByRole('button', { name: '全部替换' }));
    expect(adapter.replaceAll).toHaveBeenCalledTimes(1);

    // Switch locale to en-US and verify zero raw keys
    useAppStore.setState({ resolvedLocale: 'en-US' });
    rerender(<FindReplaceBar adapter={adapter} onClose={onClose} initialMode="replace" />);
    expect(container.innerHTML).not.toContain('findReplace.');
    expect(screen.getByTestId('find-replace-toggle-expand').getAttribute('aria-label')).toBe(
      'Toggle replace row',
    );
    expect(screen.getByPlaceholderText('Find…')).toBeInTheDocument();
    expect(screen.getByPlaceholderText('Replace with…')).toBeInTheDocument();
  });

  it('renders FileTabBar with localized split actions and 3 distinct icons instead of duplicate sidebar icons', () => {
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      openFiles: [
        {
          id: 'tab-1',
          path: '/proj/chapters/ch-01.md',
          name: '第1章.md',
          content: '# 第一章\n正文',
          savedContent: '# 第一章\n正文',
          kind: 'text',
        },
      ],
      activeFilePath: '/proj/chapters/ch-01.md',
      splitDirection: 'none',
    });

    const { container, rerender } = render(<FileTabBar />);
    const splitRight = container.querySelector('[data-split-action="split-right"]')!;
    const splitDown = container.querySelector('[data-split-action="split-down"]')!;
    const splitOutline = container.querySelector('[data-split-action="split-outline"]')!;

    expect(splitRight.getAttribute('aria-label')).toBe('向右分屏');
    expect(splitDown.getAttribute('aria-label')).toBe('向下分屏');
    expect(splitOutline.getAttribute('aria-label')).toBe('分屏对照大纲');

    // Distinct icon names AND distinct SVG paths
    const iconNames = [
      splitRight.getAttribute('data-icon-name'),
      splitDown.getAttribute('data-icon-name'),
      splitOutline.getAttribute('data-icon-name'),
    ];
    expect(new Set(iconNames).size).toBe(3);
    expect(iconNames).toEqual(['splitVertical', 'splitHorizontal', 'book']);

    const svgMarkups = [
      splitRight.querySelector('svg')?.innerHTML,
      splitDown.querySelector('svg')?.innerHTML,
      splitOutline.querySelector('svg')?.innerHTML,
    ];
    expect(new Set(svgMarkups).size).toBe(3);

    // Switch to en-US and outline split state
    useAppStore.setState({ resolvedLocale: 'en-US', splitDirection: 'outline' });
    rerender(<FileTabBar />);
    const closeOutline = container.querySelector('[data-split-action="close-outline"]')!;
    expect(closeOutline.getAttribute('aria-label')).toBe('Close Outline Split');
    expect(closeOutline.getAttribute('data-icon-name')).toBe('sidebar');

    useAppStore.setState({ splitDirection: 'horizontal' });
    rerender(<FileTabBar />);
    const closeSplit = container.querySelector('[data-split-action="close-split"]')!;
    expect(closeSplit.getAttribute('aria-label')).toBe('Close Editor Split');
    expect(closeSplit.getAttribute('data-icon-name')).toBe('close');
  });

  it('localizes EditorStatusBar word count / reading time in zh-CN & en-US and sets aria-expanded', () => {
    useAppStore.setState({ resolvedLocale: 'zh-CN', showWordCount: true, wordCountGoal: 2000 });
    const { rerender } = render(
      <EditorStatusBar content={'第一段文字。\n\n第二段文字。'} fileType="Markdown" />,
    );

    const wordBtn = screen.getByRole('button', { name: '切换字数统计详情' });
    expect(wordBtn.getAttribute('aria-expanded')).toBe('false');
    expect(wordBtn.textContent).toContain('/ 2000 字');

    fireEvent.click(wordBtn);
    expect(wordBtn.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText(/字符$/)).toBeInTheDocument();
    expect(screen.getByText(/段落$/)).toBeInTheDocument();
    expect(screen.getByText(/分钟阅读$/)).toBeInTheDocument();

    useAppStore.setState({ resolvedLocale: 'en-US', showWordCount: true, wordCountGoal: 0 });
    rerender(<EditorStatusBar content={'Hello world.\n\nSecond paragraph.'} fileType="Markdown" />);
    const enBtn = screen.getByRole('button', { name: 'Toggle word count details' });
    expect(enBtn.getAttribute('aria-expanded')).toBe('true');
    expect(enBtn.textContent).toContain('words');
    expect(screen.getByText(/min read$/)).toBeInTheDocument();
  });

  it('localizes MarkdownEditor placeholder instead of hardcoded English when locale is zh-CN', () => {
    useAppStore.setState({ resolvedLocale: 'zh-CN' });
    const emptyFile = {
      id: 'md-1',
      path: '/proj/chapters/empty.md',
      name: 'empty.md',
      content: '',
      savedContent: '',
      kind: 'text' as const,
    };
    const { container } = render(<MarkdownEditor file={emptyFile} />);
    const emptyNode = container.querySelector('[data-placeholder]');
    expect(emptyNode?.getAttribute('data-placeholder')).toBe('开始写作…');
  });

  it('deduplicates, reveals, saves, and closes tabs across Windows and POSIX path variants', async () => {
    const writeFile = vi.fn(async () => true);
    Object.defineProperty(window, 'closureDesktop', {
      configurable: true,
      value: { fs: { writeFile } },
    });
    const store = useAppStore.getState();
    store.closeAllFiles();
    store.openFile('C:/work/chapters/第01章.md', '第01章.md', 'body');
    store.openFile('c:\\work\\chapters\\第01章.md', '第01章.md', 'IGNORED', {
      reveal: { line: 4, column: 2 },
    });
    expect(useAppStore.getState().openFiles).toHaveLength(1);
    expect(useAppStore.getState().activeFilePath).toBe('C:/work/chapters/第01章.md');
    expect(useAppStore.getState().openFiles[0]).toMatchObject({
      content: 'body',
      reveal: { line: 4, column: 2 },
    });

    store.updateFileContent('C:\\work\\chapters\\第01章.md', 'edited');
    expect(await store.saveFile('c:\\work\\chapters\\第01章.md')).toBe(true);
    expect(writeFile).toHaveBeenCalledWith('C:/work/chapters/第01章.md', 'edited', 'body');
    store.closeFile('c:\\work\\chapters\\第01章.md');
    expect(useAppStore.getState().openFiles).toHaveLength(0);

    store.openFile('chapters/第01章.md', '第01章.md', 'rel');
    store.openFile('./chapters\\第01章.md', '第01章.md', 'IGNORED');
    expect(useAppStore.getState().openFiles).toHaveLength(1);
    store.closeAllFiles();
    // renameOpenFile must normalize leading ./ and collapsed // before prefix rebasing.
    store.openFile('./chapters//arc1/ch1.md', 'ch1.md', 'body');
    store.renameOpenFile('chapters/arc1', 'chapters/arc2', 'arc2');
    expect(useAppStore.getState().openFiles[0]?.path).toBe('chapters/arc2/ch1.md');
    store.closeAllFiles();
    Reflect.deleteProperty(window, 'closureDesktop');
  });
});
