import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProjectTree } from '../src/features/project-tree/ProjectTree';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { useAppStore } from '../src/shared/store/appStore';

describe('ProjectTree empty-directory fix, Fluent context menu icons & WAI-ARIA treeitem focus', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.stubGlobal('matchMedia', () => ({
      matches: false,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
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
      currentProject: null,
      openFiles: [],
      activeFilePath: null,
      mainView: 'files',
    } as any);
  });

  afterEach(() => {
    cleanup();
    delete (window as any).closureDesktop;
    vi.unstubAllGlobals();
  });

  it('renders genuine empty project state when readDirectory returns [] instead of fake buildInitialTree mock files', async () => {
    const readDirectory = vi.fn(async () => []);
    (window as any).closureDesktop = {
      fs: { readDirectory },
      project: { watchProject: vi.fn(), unwatchProject: vi.fn() },
    };
    useAppStore.setState({
      currentProject: {
        projectId: 'empty-p',
        name: 'Empty Novel',
        path: '/empty-novel',
        type: 'novel',
      },
    } as any);

    render(
      <ClosureFluentProvider>
        <ProjectTree />
      </ClosureFluentProvider>,
    );

    await waitFor(() => expect(readDirectory).toHaveBeenCalledWith('/empty-novel', 1));
    expect(await screen.findByText('(empty)')).toBeInTheDocument();
    expect(screen.queryByText('第一章_觉醒.md')).toBeNull();
    expect(screen.queryByText(/chapters/i)).toBeNull();
  });

  it('updates tree to empty when refreshTree sees an externally emptied directory', async () => {
    const readDirectory = vi
      .fn()
      .mockResolvedValueOnce([{ name: 'draft.md', path: '/draft.md', isDir: false }])
      .mockResolvedValueOnce([]);
    (window as any).closureDesktop = {
      fs: { readDirectory },
      project: { watchProject: vi.fn(), unwatchProject: vi.fn() },
    };
    useAppStore.setState({
      currentProject: { projectId: 'p1', name: 'Project One', path: '/project-one', type: 'novel' },
    } as any);

    render(
      <ClosureFluentProvider>
        <ProjectTree />
      </ClosureFluentProvider>,
    );

    expect(await screen.findByText('draft.md')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /refresh/i }));
    await waitFor(() => expect(readDirectory).toHaveBeenCalledWith('/project-one', 3));
    await waitFor(() => expect(screen.queryByText('draft.md')).toBeNull());
    expect(screen.getByText('(empty)')).toBeInTheDocument();
  });

  it('keeps standalone dev preview fallback only when no desktop bridge / project path exists', async () => {
    delete (window as any).closureDesktop;
    useAppStore.setState({
      currentProject: { projectId: 'preview', name: 'Preview Novel', path: '', type: 'novel' },
    } as any);

    render(
      <ClosureFluentProvider>
        <ProjectTree />
      </ClosureFluentProvider>,
    );

    expect(await screen.findByText('Chapters')).toBeInTheDocument();
  });

  it('renders Fluent context menu icons instead of legacy Material ligature names', async () => {
    (window as any).closureDesktop = {
      fs: {
        readDirectory: vi.fn(async () => [{ name: 'notes.md', path: '/notes.md', isDir: false }]),
      },
      project: { watchProject: vi.fn(), unwatchProject: vi.fn() },
    };
    useAppStore.setState({
      currentProject: { projectId: 'p1', name: 'Project One', path: '/project-one', type: 'novel' },
    } as any);

    render(
      <ClosureFluentProvider>
        <ProjectTree />
      </ClosureFluentProvider>,
    );

    await screen.findByText('notes.md');
    fireEvent.contextMenu(screen.getByText('Project One'));

    expect(await screen.findByRole('menuitem', { name: /new file/i })).toBeInTheDocument();
    expect(document.body.querySelector('[data-menu-icon="newDocument"]')).not.toBeNull();
    expect(document.body.querySelector('[data-menu-icon="newFolder"]')).not.toBeNull();
    expect(document.body.querySelector('[data-menu-icon="openFolder"]')).not.toBeNull();
    expect(document.body.querySelector('[data-menu-icon="note_add"]')).toBeNull();
  });

  it('puts tabIndex and arrow/Enter keyboard navigation directly on role="treeitem"', async () => {
    const readFile = vi.fn(async () => '# Chapter 1');
    (window as any).closureDesktop = {
      fs: {
        readDirectory: vi.fn(async (dirPath: string) => {
          if (dirPath === '/project-one') {
            return [
              { name: 'chapters', path: '/chapters', isDir: true },
              { name: 'readme.md', path: '/readme.md', isDir: false },
            ];
          }
          if (dirPath === '/project-one/chapters') {
            return [{ name: 'ch1.md', path: '/chapters/ch1.md', isDir: false }];
          }
          return [];
        }),
        readFile,
      },
      project: { watchProject: vi.fn(), unwatchProject: vi.fn() },
    };
    useAppStore.setState({
      currentProject: { projectId: 'p1', name: 'Project One', path: '/project-one', type: 'novel' },
    } as any);

    const { container } = render(
      <ClosureFluentProvider>
        <ProjectTree />
      </ClosureFluentProvider>,
    );

    await screen.findByText('readme.md');

    const rootItem = container.querySelector<HTMLElement>('[role="treeitem"][data-tree-path="/"]')!;
    const chaptersItem = container.querySelector<HTMLElement>(
      '[role="treeitem"][data-tree-path="/chapters"]',
    )!;
    const readmeItem = container.querySelector<HTMLElement>(
      '[role="treeitem"][data-tree-path="/readme.md"]',
    )!;

    expect(rootItem).toHaveAttribute('tabindex', '0');
    expect(chaptersItem).toHaveAttribute('tabindex', '0');
    expect(chaptersItem.querySelector('.ptree-folder')).not.toHaveAttribute('tabindex');
    expect(readmeItem).toHaveAttribute('tabindex', '0');

    // ArrowDown moves focus from root -> chapters -> readme.md
    act(() => rootItem.focus());
    fireEvent.keyDown(rootItem, { key: 'ArrowDown' });
    expect(chaptersItem).toHaveFocus();

    fireEvent.keyDown(chaptersItem, { key: 'ArrowDown' });
    expect(readmeItem).toHaveFocus();

    // ArrowUp moves back to chapters, ArrowRight expands chapters, second ArrowRight focuses ch1.md
    fireEvent.keyDown(readmeItem, { key: 'ArrowUp' });
    expect(chaptersItem).toHaveFocus();
    expect(chaptersItem).toHaveAttribute('aria-expanded', 'false');

    fireEvent.keyDown(chaptersItem, { key: 'ArrowRight' });
    await waitFor(() => expect(chaptersItem).toHaveAttribute('aria-expanded', 'true'));
    const ch1Item = await waitFor(() => {
      const el = container.querySelector<HTMLElement>(
        '[role="treeitem"][data-tree-path="/chapters/ch1.md"]',
      );
      expect(el).not.toBeNull();
      return el!;
    });

    fireEvent.keyDown(chaptersItem, { key: 'ArrowRight' });
    expect(ch1Item).toHaveFocus();

    // Enter on file treeitem opens file; ArrowLeft returns focus to parent folder treeitem
    fireEvent.keyDown(ch1Item, { key: 'Enter' });
    await waitFor(() => expect(readFile).toHaveBeenCalledWith('/project-one/chapters/ch1.md'));

    fireEvent.keyDown(ch1Item, { key: 'ArrowLeft' });
    expect(chaptersItem).toHaveFocus();
  });

  it('localizes maps and settings top-level directories in Chinese locale', async () => {
    (window as any).closureDesktop = {
      fs: {
        readDirectory: vi.fn(async () => [
          { name: 'chapters', path: '/chapters', isDir: true },
          { name: 'maps', path: '/maps', isDir: true },
          { name: 'settings', path: '/settings', isDir: true },
        ]),
      },
      project: { watchProject: vi.fn(), unwatchProject: vi.fn() },
    };
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      currentProject: { projectId: 'p-zh', name: '示例书', path: '/demo', type: 'novel' },
    } as any);

    render(
      <ClosureFluentProvider>
        <ProjectTree />
      </ClosureFluentProvider>,
    );

    expect(await screen.findByText('世界图册')).toBeInTheDocument();
    expect(screen.getByText('写作规则')).toBeInTheDocument();
  });

  it('CR-waves-acd-1: OS drag-and-drop imports bounded buffers via importFileBuffers without touching pathForFile or bare importFiles', async () => {
    const readDirectory = vi.fn(async () => [
      { name: 'notes.md', path: '/notes.md', isDir: false },
    ]);
    const importFileBuffers = vi.fn(async () => ['/dropped.md']);
    const importFiles = vi.fn();
    const pathForFile = vi.fn(() => 'D:/secret/dropped.md');
    (window as any).closureDesktop = {
      fs: { readDirectory, importFileBuffers, importFiles, pathForFile },
      project: { watchProject: vi.fn(), unwatchProject: vi.fn() },
    };
    useAppStore.setState({
      currentProject: { projectId: 'p1', name: 'Project One', path: '/project-one', type: 'novel' },
    } as any);

    const { container } = render(
      <ClosureFluentProvider>
        <ProjectTree />
      </ClosureFluentProvider>,
    );

    await screen.findByText('notes.md');
    const dropTarget = screen.getByRole('tree');
    const file = new File(['# Dropped Manuscript'], 'dropped.md', { type: 'text/markdown' });
    fireEvent.drop(dropTarget, {
      dataTransfer: {
        files: [file],
        items: [],
      },
    });

    await waitFor(() => expect(importFileBuffers).toHaveBeenCalledTimes(1));
    const [projDir, relDir, entries] = importFileBuffers.mock.calls[0] as [
      string,
      string,
      Array<{ name: string; bytes: Uint8Array }>,
    ];
    expect(projDir).toBe('/project-one');
    expect(relDir).toBe('/');
    expect(entries).toHaveLength(1);
    expect(entries[0]!.name).toBe('dropped.md');
    expect(entries[0]!.bytes).toBeInstanceOf(Uint8Array);
    expect(entries[0]!.bytes.byteLength).toBeGreaterThan(0);
    expect(importFiles).not.toHaveBeenCalled();
    expect(pathForFile).not.toHaveBeenCalled();
  });
});
